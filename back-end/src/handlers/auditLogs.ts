import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import {
  AUDIT_LOG_CATEGORIES,
  AUDIT_LOG_DEFAULT_PAGE_LIMIT,
  AUDIT_LOG_LEVELS,
  AUDIT_LOG_MAX_EXPORT_ROWS,
  AUDIT_LOG_MAX_PAGE_LIMIT,
  AuditLogCategory,
  AuditLogLevel,
  AuditLogRecord,
  AuditLogsPageResponse,
  escapeCsvFormulaCell,
  listMonthsInRange
} from '../models/audit-log.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import {
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { writeAuditLog } from '../services/auditLogService';

const DDB_TABLES = {
  auditLogs: process.env.DDB_TABLE_audit_logs,
  configurations: process.env.DDB_TABLE_configurations,
  users: process.env.DDB_TABLE_users
};

interface UserDirectoryEntry {
  userId: string;
  nickname?: string;
  preferredUsername?: string;
  displayName?: string;
}

const ddb = new DynamoDB();

const USERS_DIR_CACHE_TTL_MS = 60_000;
let cachedUsersDirectory: { map: Map<string, UserDirectoryEntry>; expiresAtMs: number } | null = null;

async function loadUsersDirectory(): Promise<Map<string, UserDirectoryEntry>> {
  const tableName = DDB_TABLES.users;
  if (!tableName) return new Map();

  const now = Date.now();
  if (cachedUsersDirectory && cachedUsersDirectory.expiresAtMs > now) {
    return cachedUsersDirectory.map;
  }

  try {
    const rawUsers = await ddb.scan({
      TableName: tableName,
      ProjectionExpression: 'userId, nickname, preferredUsername, firstName, lastName, #n',
      ExpressionAttributeNames: { '#n': 'name' }
    });
    const map = new Map<string, UserDirectoryEntry>();
    for (const u of rawUsers || []) {
      const uid = String(u?.userId || '').trim();
      if (!uid) continue;
      const fullName = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim();
      map.set(uid.toLowerCase(), {
        userId: uid,
        ...(u?.nickname ? { nickname: String(u.nickname).trim().toLowerCase() } : {}),
        ...(u?.preferredUsername ? { preferredUsername: String(u.preferredUsername).trim().toLowerCase() } : {}),
        ...(fullName || u?.name ? { displayName: String(fullName || u.name).trim() } : {})
      });
    }
    cachedUsersDirectory = { map, expiresAtMs: now + USERS_DIR_CACHE_TTL_MS };
    return map;
  } catch (err) {
    console.warn('Failed to load users directory for audit log actor lookup', { err });
    return new Map();
  }
}

export function invalidateUsersDirectoryCache(): void {
  cachedUsersDirectory = null;
}

function normalizeHandleNeedle(raw: string): string {
  return String(raw || '').trim().replace(/^@+/, '').toLowerCase();
}

function findMatchingUserIds(
  usersDir: Map<string, UserDirectoryEntry>,
  rawNeedle: string
): Set<string> {
  const needle = normalizeHandleNeedle(rawNeedle);
  const matched = new Set<string>();
  if (!needle) return matched;
  for (const [uidLower, entry] of usersDir.entries()) {
    const fields = [uidLower, entry.nickname, entry.preferredUsername, entry.displayName];
    if (fields.some((f) => f && String(f).toLowerCase().includes(needle))) {
      matched.add(uidLower);
    }
  }
  return matched;
}

function enrichLogActor(
  item: AuditLogRecord,
  usersDir: Map<string, UserDirectoryEntry>
): AuditLogRecord {
  if (!item?.actor?.userId) return item;
  const entry = usersDir.get(String(item.actor.userId).toLowerCase());
  if (!entry) return item;
  const needsNick = !item.actor.nickname && Boolean(entry.nickname);
  const needsPref = !item.actor.preferredUsername && Boolean(entry.preferredUsername);
  if (!needsNick && !needsPref) return item;
  return {
    ...item,
    actor: {
      ...item.actor,
      ...(needsNick ? { nickname: entry.nickname } : {}),
      ...(needsPref ? { preferredUsername: entry.preferredUsername } : {})
    }
  };
}

interface AuditCursor {
  mode: 'month' | 'category' | 'entity';
  monthIdx?: number;
  lastEvaluatedKey?: Record<string, any>;
}

const VALID_CATEGORIES = new Set<string>(AUDIT_LOG_CATEGORIES);
const VALID_LEVELS = new Set<string>(AUDIT_LOG_LEVELS);

function parseIsoOrDefault(raw: unknown, fallbackMs: number): string {
  const str = String(raw || '').trim();
  if (!str) return new Date(fallbackMs).toISOString();
  // Support date-only YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return `${str}T00:00:00.000Z`;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? new Date(fallbackMs).toISOString() : d.toISOString();
}

function parseEndIsoOrDefault(raw: unknown, fallbackMs: number): string {
  const str = String(raw || '').trim();
  if (!str) return new Date(fallbackMs).toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return `${str}T23:59:59.999Z`;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? new Date(fallbackMs).toISOString() : d.toISOString();
}

function parseLimit(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

function encodeCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: unknown): AuditCursor | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (parsed && typeof parsed === 'object' && ['month', 'category', 'entity'].includes(parsed.mode)) {
      return parsed as AuditCursor;
    }
  } catch {
    return null;
  }
  return null;
}

function matchesSearch(
  item: AuditLogRecord,
  searchLower: string,
  searchMatchedUserIds?: Set<string>
): boolean {
  if (!searchLower) return true;
  const handleNeedle = normalizeHandleNeedle(searchLower);
  const haystacks = [
    item.summary,
    item.action,
    item.category,
    item.level,
    item.entityType,
    item.entityId,
    item.entityLabel,
    item.actor?.displayName,
    item.actor?.userId,
    item.actor?.nickname,
    item.actor?.preferredUsername,
    item.actor?.sectionCode,
    item.clientSummary,
    item.requestId
  ];
  if (
    haystacks.some((h) => {
      if (!h) return false;
      const lower = String(h).toLowerCase();
      return lower.includes(searchLower) || (Boolean(handleNeedle) && lower.includes(handleNeedle));
    })
  ) {
    return true;
  }
  if (searchMatchedUserIds?.size && item.actor?.userId) {
    if (searchMatchedUserIds.has(String(item.actor.userId).toLowerCase())) {
      return true;
    }
  }
  if (item.changes?.some((c) => String(c.field || '').toLowerCase().includes(searchLower))) {
    return true;
  }
  return false;
}

interface QueryFilters {
  fromIso: string;
  toIso: string;
  category?: AuditLogCategory;
  level?: AuditLogLevel;
  action?: string;
  actorId?: string;
  actorMatchedUserIds?: Set<string>;
  entityType?: string;
  entityId?: string;
  searchLower: string;
  searchMatchedUserIds?: Set<string>;
}

function matchesInMemoryFilters(item: AuditLogRecord, filters: QueryFilters): boolean {
  if (item.timestamp < filters.fromIso || item.timestamp > filters.toIso) return false;
  if (filters.category && item.category !== filters.category) return false;
  if (filters.level && item.level !== filters.level) return false;
  if (filters.action && !String(item.action || '').toUpperCase().includes(filters.action)) return false;
  if (filters.actorId) {
    const needle = normalizeHandleNeedle(filters.actorId);
    const uidLower = String(item.actor?.userId || '').toLowerCase();
    const actorMatch =
      uidLower.includes(needle) ||
      String(item.actor?.displayName || '').toLowerCase().includes(needle) ||
      String(item.actor?.nickname || '').toLowerCase().includes(needle) ||
      String(item.actor?.preferredUsername || '').toLowerCase().includes(needle) ||
      Boolean(filters.actorMatchedUserIds?.has(uidLower));
    if (!actorMatch) return false;
  }
  return matchesSearch(item, filters.searchLower, filters.searchMatchedUserIds);
}

function formatLogsAsCsv(items: AuditLogRecord[]): string {
  const header = [
    'Timestamp',
    'Level',
    'Category',
    'Action',
    'Summary',
    'Actor ID',
    'Actor Name',
    'Actor Role',
    'Entity Type',
    'Entity ID',
    'Entity Label',
    'Client',
    'Changes Count',
    'Changes JSON',
    'Metadata JSON',
    'Request ID'
  ].join(';');

  const lines = items.map((item) =>
    [
      item.timestamp,
      item.level,
      item.category,
      item.action,
      item.summary,
      item.actor?.userId || '',
      item.actor?.displayName || '',
      item.actor?.role || '',
      item.entityType || '',
      item.entityId || '',
      item.entityLabel || '',
      item.clientSummary || '',
      String(item.changes?.length || 0),
      item.changes?.length ? JSON.stringify(item.changes) : '',
      item.metadata ? JSON.stringify(item.metadata) : '',
      item.requestId || ''
    ]
      .map(escapeCsvFormulaCell)
      .join(';')
  );

  // UTF-8 BOM for proper Polish diacritics handling in Excel
  return `\uFEFF${[header, ...lines].join('\r\n')}`;
}

export const handler = (ev: any, _: any, cb: any): Promise<void> => new AuditLogsRC(ev, cb).handleRequest();

class AuditLogsRC extends ResourceController {
  user!: User;
  configurations!: Configurations;
  private rawEvent: any;

  constructor(event: any, callback: any) {
    super(event, callback);
    this.rawEvent = event;
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.rawEvent, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(
      ddb,
      DDB_TABLES.configurations,
      this.user
    );

    const method = getNormalizedHttpMethod(this.httpMethod, this.rawEvent);
    if (method !== 'GET') {
      this.returnStatusCode = 405;
      throw new HandledError('Audit logs are append-only and cannot be modified or deleted');
    }

    const canReadLogs =
      this.user.isAdministrator ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.LOGS);

    if (!canReadLogs) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - logs read access required');
    }
  }

  protected async getResources(): Promise<AuditLogsPageResponse | string> {
    const rawPath = String(this.rawEvent?.rawPath || this.rawEvent?.path || '').toLowerCase();
    const isExport = rawPath.endsWith('/logs/export');

    const params = this.rawEvent?.queryStringParameters || {};
    const nowMs = Date.now();
    const defaultFromMs = nowMs - 30 * 24 * 60 * 60 * 1000;

    const fromIso = parseIsoOrDefault(params.from, defaultFromMs);
    const toIso = parseEndIsoOrDefault(params.to, nowMs);
    if (fromIso > toIso) {
      this.returnStatusCode = 400;
      throw new HandledError('Invalid date range: "from" must be before or equal to "to"');
    }

    const rawCategory = String(params.category || '').trim().toUpperCase();
    const category = VALID_CATEGORIES.has(rawCategory) ? (rawCategory as AuditLogCategory) : undefined;
    const rawLevel = String(params.level || '').trim().toUpperCase();
    const level = VALID_LEVELS.has(rawLevel) ? (rawLevel as AuditLogLevel) : undefined;
    const action = String(params.action || '').trim().toUpperCase() || undefined;
    const actorId = String(params.actorId || '').trim() || undefined;
    const entityType = String(params.entityType || '').trim().toUpperCase() || undefined;
    const entityId = String(params.entityId || '').trim() || undefined;
    const searchLower = String(params.search || '').trim().toLowerCase();

    const usersDir = await loadUsersDirectory();
    const actorMatchedUserIds = actorId ? findMatchingUserIds(usersDir, actorId) : undefined;
    const searchMatchedUserIds = searchLower ? findMatchingUserIds(usersDir, searchLower) : undefined;

    const filters: QueryFilters = {
      fromIso,
      toIso,
      category,
      level,
      action,
      actorId,
      actorMatchedUserIds,
      entityType,
      entityId,
      searchLower,
      searchMatchedUserIds
    };

    if (isExport) {
      return this.handleExport(params, filters, usersDir);
    }

    const limit = parseLimit(params.limit, AUDIT_LOG_DEFAULT_PAGE_LIMIT, AUDIT_LOG_MAX_PAGE_LIMIT);
    const cursor = decodeCursor(params.cursor);
    const page = await this.queryPage(filters, limit, cursor);
    return {
      ...page,
      items: page.items.map((item) => enrichLogActor(item, usersDir))
    };
  }

  private async handleExport(
    params: Record<string, any>,
    filters: QueryFilters,
    usersDir: Map<string, UserDirectoryEntry>
  ): Promise<any> {
    const format = String(params.format || 'csv').trim().toLowerCase() === 'json' ? 'json' : 'csv';
    const collected: AuditLogRecord[] = [];
    let cursor: AuditCursor | null = null;
    let truncated = false;

    for (let page = 0; page < 100; page++) {
      const remaining = AUDIT_LOG_MAX_EXPORT_ROWS - collected.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const res = await this.queryPage(filters, Math.min(AUDIT_LOG_MAX_PAGE_LIMIT, remaining), cursor);
      collected.push(...res.items.map((item) => enrichLogActor(item, usersDir)));
      if (!res.hasMore || !res.nextCursor) {
        break;
      }
      if (collected.length >= AUDIT_LOG_MAX_EXPORT_ROWS) {
        truncated = true;
        break;
      }
      cursor = decodeCursor(res.nextCursor);
      if (!cursor) break;
    }

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'CONFIGURATIONS',
      action: 'AUDIT_LOGS_EXPORTED',
      summary: `Exported ${collected.length} audit log entries (${format.toUpperCase()})`,
      actor: this.user,
      event: this.rawEvent,
      logsConfig: this.configurations.logsConfig,
      metadata: {
        format,
        rowCount: collected.length,
        truncated,
        from: filters.fromIso,
        to: filters.toIso,
        ...(filters.category ? { category: filters.category } : {}),
        ...(filters.level ? { level: filters.level } : {}),
        ...(filters.action ? { action: filters.action } : {})
      }
    });

    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      return {
        format: 'json',
        filename: `audit-logs-${stamp}.json`,
        truncated,
        count: collected.length,
        content: JSON.stringify(collected, null, 2)
      };
    }

    return {
      format: 'csv',
      filename: `audit-logs-${stamp}.csv`,
      truncated,
      count: collected.length,
      content: formatLogsAsCsv(collected)
    };
  }

  private async queryPage(
    filters: QueryFilters,
    limit: number,
    cursor: AuditCursor | null
  ): Promise<AuditLogsPageResponse> {
    if (!DDB_TABLES.auditLogs) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const skStart = filters.fromIso;
    const skEnd = `${filters.toIso}\uffff`;

    // Mode 1: Sparse GSI lookup by exact entity (`entityType` + `entityId`)
    if (filters.entityType && filters.entityId) {
      return this.querySingleIndex(
        {
          indexName: 'byEntity',
          pkName: 'entityKey',
          pkValue: `${filters.entityType}#${filters.entityId}`,
          mode: 'entity',
          skStart,
          skEnd
        },
        filters,
        limit,
        cursor?.mode === 'entity' ? cursor.lastEvaluatedKey : undefined
      );
    }

    // Mode 2: GSI lookup by category
    if (filters.category) {
      return this.querySingleIndex(
        {
          indexName: 'byCategory',
          pkName: 'category',
          pkValue: filters.category,
          mode: 'category',
          skStart,
          skEnd
        },
        filters,
        limit,
        cursor?.mode === 'category' ? cursor.lastEvaluatedKey : undefined
      );
    }

    // Mode 3: Monthly partition queries in reverse chronological order (no full table scan!)
    const months = listMonthsInRange(filters.fromIso, filters.toIso);
    const startIdx = cursor?.mode === 'month' && typeof cursor.monthIdx === 'number'
      ? Math.max(0, Math.min(months.length, cursor.monthIdx))
      : 0;
    let lastKey = cursor?.mode === 'month' ? cursor.lastEvaluatedKey : undefined;

    const collected: AuditLogRecord[] = [];
    for (let idx = startIdx; idx < months.length; idx++) {
      const month = months[idx];
      const ddbPk = `MONTH#${month}`;

      while (collected.length < limit) {
        const queryLimit = Math.min(100, Math.max(limit - collected.length, 25));
        const res = await ddb.queryClassic({
          TableName: DDB_TABLES.auditLogs,
          KeyConditionExpression: 'PK = :pk AND SK BETWEEN :skStart AND :skEnd',
          ExpressionAttributeValues: {
            ':pk': ddbPk,
            ':skStart': skStart,
            ':skEnd': skEnd
          },
          ScanIndexForward: false,
          Limit: queryLimit,
          ...(lastKey ? { ExclusiveStartKey: lastKey } : {})
        });

        const pageItems = (res.Items || []) as AuditLogRecord[];
        for (let i = 0; i < pageItems.length; i++) {
          const item = pageItems[i];
          if (matchesInMemoryFilters(item, filters)) {
            collected.push(item);
            if (collected.length >= limit) {
              const hasMoreInBatch = pageItems.slice(i + 1).some((rest) => matchesInMemoryFilters(rest, filters));
              const hasMoreInMonth = hasMoreInBatch || Boolean(res.LastEvaluatedKey);
              const nextIdx = hasMoreInMonth ? idx : idx + 1;
              const nextKey = hasMoreInBatch
                ? { PK: item.PK, SK: item.SK }
                : res.LastEvaluatedKey;
              const hasMore = Boolean(nextKey) || nextIdx < months.length;
              return {
                items: collected,
                nextCursor: hasMore
                  ? encodeCursor({ mode: 'month', monthIdx: nextIdx, lastEvaluatedKey: nextKey })
                  : null,
                hasMore
              };
            }
          }
        }

        if (!res.LastEvaluatedKey) {
          lastKey = undefined;
          break;
        }
        lastKey = res.LastEvaluatedKey;
      }
    }

    return { items: collected, nextCursor: null, hasMore: false };
  }

  private async querySingleIndex(
    spec: {
      indexName: string;
      pkName: string;
      pkValue: string;
      mode: 'category' | 'entity';
      skStart: string;
      skEnd: string;
    },
    filters: QueryFilters,
    limit: number,
    initialLastKey?: Record<string, any>
  ): Promise<AuditLogsPageResponse> {
    const collected: AuditLogRecord[] = [];
    let lastKey = initialLastKey;

    while (collected.length < limit) {
      const queryLimit = Math.min(100, Math.max(limit - collected.length, 25));
      const res = await ddb.queryClassic({
        TableName: DDB_TABLES.auditLogs!,
        IndexName: spec.indexName,
        KeyConditionExpression: `${spec.pkName} = :pk AND SK BETWEEN :skStart AND :skEnd`,
        ExpressionAttributeValues: {
          ':pk': spec.pkValue,
          ':skStart': spec.skStart,
          ':skEnd': spec.skEnd
        },
        ScanIndexForward: false,
        Limit: queryLimit,
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {})
      });

      const pageItems = (res.Items || []) as AuditLogRecord[];
      for (let i = 0; i < pageItems.length; i++) {
        const item = pageItems[i];
        if (matchesInMemoryFilters(item, filters)) {
          collected.push(item);
          if (collected.length >= limit) {
            const hasMoreInBatch = pageItems.slice(i + 1).some((rest) => matchesInMemoryFilters(rest, filters));
            const hasMore = hasMoreInBatch || Boolean(res.LastEvaluatedKey);
            const nextKey = hasMoreInBatch
              ? {
                  PK: item.PK,
                  SK: item.SK,
                  ...(spec.mode === 'category' ? { category: item.category } : {}),
                  ...(spec.mode === 'entity' ? { entityKey: item.entityKey } : {})
                }
              : res.LastEvaluatedKey;
            return {
              items: collected,
              nextCursor: hasMore
                ? encodeCursor({ mode: spec.mode, lastEvaluatedKey: nextKey })
                : null,
              hasMore
            };
          }
        }
      }

      if (!res.LastEvaluatedKey) {
        break;
      }
      lastKey = res.LastEvaluatedKey;
    }

    return { items: collected, nextCursor: null, hasMore: false };
  }
}
