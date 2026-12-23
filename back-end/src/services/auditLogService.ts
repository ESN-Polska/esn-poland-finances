import { randomUUID } from 'crypto';
import { DynamoDB } from 'idea-aws';
import {
  AuditLogActor,
  AuditLogCategory,
  AuditLogEmailPreview,
  AuditLogFieldDiff,
  AuditLogLevel,
  AuditLogRecord,
  computeExpiresAtEpoch,
  computeFieldDiff,
  getAuditLogMonth,
  LogsModuleConfigurations,
  normalizeLogsConfig,
  sanitizeEmailPreview,
  sanitizeMetadata,
  simplifyUserAgent
} from '../models/audit-log.model';
import { Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { getDdbRecordOrNull } from '../utils/ddbHelpers';

const AUDIT_LOGS_CACHE_TTL_MS = 60_000;
let cachedLogsConfig: { value: LogsModuleConfigurations; expiresAtMs: number } | null = null;

export interface WriteAuditLogInput {
  level?: AuditLogLevel;
  category: AuditLogCategory;
  action: string;
  summary: string;
  actor?: AuditLogActor | User | null;
  entityType?: string;
  entityId?: string;
  entityLabel?: string;
  changes?: AuditLogFieldDiff[];
  metadata?: Record<string, unknown>;
  emailPreview?: AuditLogEmailPreview;
  event?: any;
  clientSummary?: string;
  requestId?: string;
  logsConfig?: Partial<LogsModuleConfigurations>;
  timestamp?: string;
}

export const SYSTEM_ACTOR: AuditLogActor = {
  userId: 'system',
  displayName: 'System',
  role: 'SYSTEM'
};

function resolveActorRole(user: User): string {
  if (user.isGuest) return 'GUEST';
  if (user.isAdministrator) return 'ADMINISTRATOR';
  if (user.isManager) return 'MANAGER';
  if (user.isAuditor) return 'AUDITOR';
  if (user.customRoleIds?.length) return 'CUSTOM';
  return 'USER';
}

export function buildActorFromUser(user?: User | AuditLogActor | null): AuditLogActor {
  if (!user) return SYSTEM_ACTOR;
  if (!(user instanceof User) && 'displayName' in user && 'role' in user && !('permissions' in user)) {
    return {
      userId: String(user.userId || 'system'),
      displayName: String(user.displayName || user.userId || 'System'),
      ...(user.nickname ? { nickname: String(user.nickname).trim().toLowerCase().slice(0, 80) } : {}),
      ...(user.preferredUsername
        ? { preferredUsername: String(user.preferredUsername).trim().toLowerCase().slice(0, 80) }
        : {}),
      role: String(user.role || 'USER'),
      ...(user.isGuest ? { isGuest: true } : {}),
      ...(user.sectionCode ? { sectionCode: String(user.sectionCode) } : {})
    };
  }
  const u = user as User;
  const displayName =
    typeof u.getDisplayName === 'function'
      ? u.getDisplayName()
      : [u.firstName, u.lastName].filter(Boolean).join(' ') || u.nickname || u.userId || 'User';
  const nickname = String(u.nickname || '').trim().toLowerCase().slice(0, 80);
  const preferredUsername = String(u.preferredUsername || '').trim().toLowerCase().slice(0, 80);
  return {
    userId: String(u.userId || 'unknown'),
    displayName: String(displayName || u.userId || 'User').slice(0, 120),
    ...(nickname ? { nickname } : {}),
    ...(preferredUsername ? { preferredUsername } : {}),
    role: resolveActorRole(u),
    ...(u.isGuest ? { isGuest: true } : {}),
    ...(u.sectionCode ? { sectionCode: String(u.sectionCode).slice(0, 40) } : {})
  };
}

function getHeaderCaseInsensitive(headers: Record<string, any> | undefined, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower && headers[key] !== undefined && headers[key] !== null) {
      return String(headers[key]);
    }
  }
  return undefined;
}

/**
 * Extracts only a simplified browser/OS label from User-Agent.
 * Explicitly NEVER reads or persists IP addresses (`sourceIp`, `x-forwarded-for`).
 */
export function buildClientSummaryFromEvent(event?: any): string | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const ua =
    getHeaderCaseInsensitive(event.headers, 'user-agent') ||
    event.requestContext?.http?.userAgent ||
    event.requestContext?.identity?.userAgent;
  return simplifyUserAgent(ua);
}

export function extractRequestIdFromEvent(event?: any): string | undefined {
  const reqId = event?.requestContext?.requestId;
  return reqId ? String(reqId).slice(0, 80) : undefined;
}

async function resolveLogsConfig(
  ddb: DynamoDB,
  explicit?: Partial<LogsModuleConfigurations>
): Promise<LogsModuleConfigurations> {
  if (explicit) {
    return normalizeLogsConfig(explicit);
  }
  const now = Date.now();
  if (cachedLogsConfig && cachedLogsConfig.expiresAtMs > now) {
    return cachedLogsConfig.value;
  }
  const configTable = process.env.DDB_TABLE_configurations;
  if (!configTable) {
    return normalizeLogsConfig();
  }
  try {
    const raw = await getDdbRecordOrNull(ddb, {
      TableName: configTable,
      Key: { PK: Configurations.PK }
    });
    const normalized = normalizeLogsConfig(raw?.logsConfig);
    cachedLogsConfig = { value: normalized, expiresAtMs: now + AUDIT_LOGS_CACHE_TTL_MS };
    return normalized;
  } catch (err) {
    console.warn('Failed to load logsConfig for audit log TTL, using defaults', { err });
    return normalizeLogsConfig();
  }
}

export function invalidateLogsConfigCache(): void {
  cachedLogsConfig = null;
}

/**
 * Best-effort (fail-open) audit log writer.
 * Any DynamoDB error is logged via `console.warn` to CloudWatch and never blocks the caller's operation.
 */
export async function writeAuditLog(ddb: DynamoDB, input: WriteAuditLogInput): Promise<void> {
  const tableName = process.env.DDB_TABLE_audit_logs;
  if (!tableName) {
    return;
  }

  try {
    const timestamp = input.timestamp || new Date().toISOString();
    const month = getAuditLogMonth(timestamp);
    const id = randomUUID();
    const logsConfig = await resolveLogsConfig(ddb, input.logsConfig);

    const entityType = input.entityType ? String(input.entityType).trim().toUpperCase().slice(0, 64) : undefined;
    const entityId = input.entityId ? String(input.entityId).trim().slice(0, 128) : undefined;
    const entityKey = entityType && entityId ? `${entityType}#${entityId}` : undefined;
    const entityLabel = input.entityLabel ? String(input.entityLabel).trim().slice(0, 160) : undefined;

    const clientSummary = input.clientSummary ?? buildClientSummaryFromEvent(input.event);
    const requestId = input.requestId ?? extractRequestIdFromEvent(input.event);
    const metadata = sanitizeMetadata(input.metadata);
    const emailPreview = sanitizeEmailPreview(input.emailPreview);
    const changes = input.changes?.length ? input.changes.slice(0, 50) : undefined;

    const record: AuditLogRecord = {
      PK: `MONTH#${month}`,
      SK: `${timestamp}#${id}`,
      id,
      timestamp,
      month,
      level: input.level || 'INFO',
      category: input.category,
      action: String(input.action || 'UNKNOWN').trim().toUpperCase().slice(0, 80),
      summary: String(input.summary || '').trim().slice(0, 400),
      actor: buildActorFromUser(input.actor),
      ...(entityType ? { entityType } : {}),
      ...(entityId ? { entityId } : {}),
      ...(entityLabel ? { entityLabel } : {}),
      ...(entityKey ? { entityKey } : {}),
      ...(changes ? { changes } : {}),
      ...(metadata ? { metadata } : {}),
      ...(emailPreview ? { emailPreview } : {}),
      ...(clientSummary ? { clientSummary } : {}),
      ...(requestId ? { requestId } : {}),
      expiresAt: computeExpiresAtEpoch(timestamp, input.category, logsConfig)
    };

    await ddb.put({
      TableName: tableName,
      Item: record
    });
  } catch (err) {
    console.warn('Failed to write audit log entry', {
      category: input.category,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      err
    });
  }
}

export async function logEntityChange(
  ddb: DynamoDB,
  input: Omit<WriteAuditLogInput, 'changes'> & {
    before?: unknown;
    after?: unknown;
    ignoreFields?: string[];
    skipIfNoChanges?: boolean;
  }
): Promise<void> {
  const changes = computeFieldDiff(input.before, input.after, {
    ignoreFields: input.ignoreFields
  });
  if (input.skipIfNoChanges && changes.length === 0) {
    return;
  }
  await writeAuditLog(ddb, {
    ...input,
    changes: changes.length > 0 ? changes : undefined
  });
}
