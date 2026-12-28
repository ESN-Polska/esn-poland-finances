export type AuditLogLevel = 'INFO' | 'WARN' | 'ERROR';

export const AUDIT_LOG_LEVELS: readonly AuditLogLevel[] = ['INFO', 'WARN', 'ERROR'] as const;

export type AuditLogCategory =
  | 'AUTH'
  | 'USERS'
  | 'CONFIGURATIONS'
  | 'REQUESTS'
  | 'BUDGETS'
  | 'DOCUMENTS'
  | 'DOCUMENT_INBOX'
  | 'TRANSACTIONS'
  | 'FISCAL_REPORTS'
  | 'SUBLEDGERS'
  | 'KSEF'
  | 'OCR'
  | 'CLEANUP'
  | 'SES'
  | 'SYSTEM';

export const AUDIT_LOG_CATEGORIES: readonly AuditLogCategory[] = [
  'AUTH',
  'USERS',
  'CONFIGURATIONS',
  'REQUESTS',
  'BUDGETS',
  'DOCUMENTS',
  'DOCUMENT_INBOX',
  'TRANSACTIONS',
  'FISCAL_REPORTS',
  'SUBLEDGERS',
  'KSEF',
  'OCR',
  'CLEANUP',
  'SES',
  'SYSTEM'
] as const;

export type AuditLogRetentionGroup = 'AUDIT' | 'SECURITY' | 'SYSTEM';

export interface LogsModuleConfigurations {
  auditRetentionDays: number;
  securityRetentionDays: number;
  systemRetentionDays: number;
}

export const DEFAULT_LOGS_CONFIGURATIONS: LogsModuleConfigurations = {
  auditRetentionDays: 730,
  securityRetentionDays: 90,
  systemRetentionDays: 90
};

export interface AuditLogActor {
  userId: string;
  displayName: string;
  nickname?: string;
  preferredUsername?: string;
  role: string;
  isGuest?: boolean;
  sectionCode?: string;
}

export interface AuditLogFieldDiff {
  field: string;
  before?: unknown;
  after?: unknown;
  masked?: boolean;
}

export interface AuditLogEmailPreview {
  to: string[];
  replyTo?: string[];
  subject: string;
  templateName?: string;
  html?: string;
  truncated?: boolean;
  attachments?: string[];
}

export interface AuditLogRecord {
  /** Partition key: `MONTH#YYYY-MM` */
  PK: string;
  /** Sort key: `<isoTimestamp>#<id>` */
  SK: string;
  id: string;
  timestamp: string;
  month: string;
  level: AuditLogLevel;
  category: AuditLogCategory;
  action: string;
  summary: string;
  actor: AuditLogActor;
  entityType?: string;
  entityId?: string;
  entityLabel?: string;
  /** Sparse GSI partition key: `<entityType>#<entityId>` */
  entityKey?: string;
  changes?: AuditLogFieldDiff[];
  metadata?: Record<string, unknown>;
  emailPreview?: AuditLogEmailPreview;
  /** Simplified device/browser info without raw IP address */
  clientSummary?: string;
  requestId?: string;
  /** DynamoDB TTL (Unix epoch seconds) */
  expiresAt: number;
}

export interface AuditLogsQueryParams {
  from?: string;
  to?: string;
  category?: AuditLogCategory | '';
  action?: string;
  level?: AuditLogLevel | '';
  actorId?: string;
  entityType?: string;
  entityId?: string;
  search?: string;
  limit?: number;
  cursor?: string;
}

export interface AuditLogsPageResponse {
  items: AuditLogRecord[];
  nextCursor?: string | null;
  hasMore: boolean;
}

export const AUDIT_LOG_MAX_DIFF_ENTRIES = 50;
export const AUDIT_LOG_MAX_STRING_LENGTH = 300;
export const AUDIT_LOG_MAX_DEPTH = 4;
export const AUDIT_LOG_MAX_METADATA_BYTES = 8 * 1024;
export const AUDIT_LOG_MAX_EMAIL_HTML_BYTES = 64 * 1024;
export const AUDIT_LOG_DEFAULT_PAGE_LIMIT = 50;
export const AUDIT_LOG_MAX_PAGE_LIMIT = 100;
export const AUDIT_LOG_MAX_EXPORT_ROWS = 5000;
export const AUDIT_LOG_MAX_QUERY_MONTHS = 13;

const DEFAULT_IGNORED_DIFF_FIELDS = new Set<string>([
  'updatedAt',
  'createdAt',
  'lastAccessedAt',
  'lastLoginAt',
  '__v',
  'PK',
  'SK',
  'expiresAt',
  '_hasRoleDefinitions'
]);

const SENSITIVE_FIELD_PATTERNS: readonly RegExp[] = [
  /iban/i,
  /accountnumber/i,
  /bankaccount/i,
  /swift/i,
  /\bbic\b/i,
  /password/i,
  /passwd/i,
  /secret/i,
  /token/i,
  /otp/i,
  /challenge/i,
  /authorization/i,
  /cookie/i,
  /apikey/i,
  /api_key/i,
  /privatekey/i,
  /private_key/i,
  /certificate/i,
  /certpem/i,
  /ksefcert/i,
  /ksefkey/i,
  /signature/i,
  /hash/i,
  /verificationcode/i,
  /invitecode/i,
  /invitationcode/i,
  /guestcode/i,
  /(?:^|\.)(?:ip|clientip|sourceip|remoteaddr|xforwardedfor)$/i
];

export function getAuditLogRetentionGroup(category: AuditLogCategory): AuditLogRetentionGroup {
  if (category === 'AUTH') return 'SECURITY';
  if (
    category === 'KSEF' ||
    category === 'OCR' ||
    category === 'CLEANUP' ||
    category === 'SES' ||
    category === 'SYSTEM'
  ) {
    return 'SYSTEM';
  }
  return 'AUDIT';
}

function clampRetentionDays(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function normalizeLogsConfig(raw?: any): LogsModuleConfigurations {
  return {
    auditRetentionDays: clampRetentionDays(
      raw?.auditRetentionDays,
      DEFAULT_LOGS_CONFIGURATIONS.auditRetentionDays,
      30,
      3650
    ),
    securityRetentionDays: clampRetentionDays(
      raw?.securityRetentionDays,
      DEFAULT_LOGS_CONFIGURATIONS.securityRetentionDays,
      7,
      3650
    ),
    systemRetentionDays: clampRetentionDays(
      raw?.systemRetentionDays,
      DEFAULT_LOGS_CONFIGURATIONS.systemRetentionDays,
      7,
      3650
    )
  };
}

export function getRetentionDaysForCategory(
  category: AuditLogCategory,
  config?: Partial<LogsModuleConfigurations>
): number {
  const normalized = normalizeLogsConfig(config);
  const group = getAuditLogRetentionGroup(category);
  if (group === 'SECURITY') return normalized.securityRetentionDays;
  if (group === 'SYSTEM') return normalized.systemRetentionDays;
  return normalized.auditRetentionDays;
}

export function computeExpiresAtEpoch(
  timestampIso: string,
  category: AuditLogCategory,
  config?: Partial<LogsModuleConfigurations>
): number {
  const tsMs = new Date(timestampIso).getTime();
  const baseMs = Number.isFinite(tsMs) ? tsMs : Date.now();
  const days = getRetentionDaysForCategory(category, config);
  return Math.floor(baseMs / 1000) + days * 24 * 60 * 60;
}

export function getAuditLogMonth(timestampIso: string): string {
  const d = new Date(timestampIso);
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 7);
  }
  return d.toISOString().slice(0, 7);
}

export function listMonthsInRange(
  fromIso: string,
  toIso: string,
  maxMonths: number = AUDIT_LOG_MAX_QUERY_MONTHS
): string[] {
  const start = new Date(fromIso);
  const end = new Date(toIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [getAuditLogMonth(new Date().toISOString())];
  }

  const months: string[] = [];
  const cursor = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  const minCursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));

  while (cursor >= minCursor && months.length < maxMonths) {
    const year = cursor.getUTCFullYear();
    const month = String(cursor.getUTCMonth() + 1).padStart(2, '0');
    months.push(`${year}-${month}`);
    cursor.setUTCMonth(cursor.getUTCMonth() - 1);
  }

  return months;
}

export function isSensitiveFieldName(fieldPath: string): boolean {
  const normalized = String(fieldPath || '').trim();
  if (!normalized) return false;
  // Never mask financial/budget coding fields
  if (/(?:^|\.)(?:budget|revenue|expense|expenses|diems|meeting|section|outofbudget|frombudget|tobudget|interestbudgetline|printout|esn|country|currency)code$/i.test(normalized)) {
    return false;
  }
  // Never mask plain boolean flags like hasToken / isSecretEnabled
  if (/(?:^|\.)(?:has|is|can|allow|require)[A-Z]/.test(normalized)) {
    return false;
  }
  return SENSITIVE_FIELD_PATTERNS.some((re) => re.test(normalized));
}

export function maskIban(raw: string): string {
  const clean = raw.replace(/\s+/g, '').toUpperCase();
  if (clean.length <= 6) return '••••';
  const prefix = /^[A-Z]{2}/.test(clean) ? clean.slice(0, 2) : '';
  const tail = clean.slice(-4);
  return `${prefix}••••${tail}`;
}

export function maskEmailAddress(raw: string): string {
  const trimmed = String(raw || '').trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return '[REDACTED]';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function truncateString(value: string, maxLen: number = AUDIT_LOG_MAX_STRING_LENGTH): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}…`;
}

export function maskSensitiveValue(value: unknown, fieldPath: string = '', depth: number = 0): unknown {
  if (value === null || value === undefined) return value;

  if (fieldPath && isSensitiveFieldName(fieldPath)) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '';
      if (/iban|accountnumber/i.test(fieldPath) && trimmed.replace(/\s+/g, '').length >= 10) {
        return maskIban(trimmed);
      }
      return '[REDACTED]';
    }
    if (Array.isArray(value)) {
      return `[REDACTED:${value.length}]`;
    }
    if (typeof value === 'object') {
      return '[REDACTED]';
    }
    return '[REDACTED]';
  }

  if (typeof value === 'string') {
    return truncateString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (depth >= AUDIT_LOG_MAX_DEPTH) {
    if (Array.isArray(value)) return `[Array(${value.length})]`;
    return '[Object]';
  }

  if (Array.isArray(value)) {
    const sliced = value.slice(0, 20).map((item, idx) =>
      maskSensitiveValue(item, fieldPath ? `${fieldPath}[${idx}]` : `[${idx}]`, depth + 1)
    );
    if (value.length > 20) {
      sliced.push(`…(+${value.length - 20})`);
    }
    return sliced;
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).slice(0, 40);
    for (const key of keys) {
      const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
      out[key] = maskSensitiveValue((value as Record<string, unknown>)[key], nextPath, depth + 1);
    }
    return out;
  }

  return truncateString(String(value));
}

function stableEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) {
    return (a === undefined || a === null || a === '') && (b === undefined || b === null || b === '');
  }
  if (typeof a !== typeof b) return false;
  if (typeof a === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date));
}

function collectDiffs(
  before: unknown,
  after: unknown,
  prefix: string,
  ignoreFields: Set<string>,
  diffs: AuditLogFieldDiff[],
  maxChanges: number,
  depth: number
): void {
  if (diffs.length >= maxChanges) return;

  if (prefix && isSensitiveFieldName(prefix)) {
    if (!stableEquals(before, after)) {
      diffs.push({
        field: prefix,
        before: before !== undefined ? maskSensitiveValue(before, prefix) : undefined,
        after: after !== undefined ? maskSensitiveValue(after, prefix) : undefined,
        masked: true
      });
    }
    return;
  }

  if (isPlainObject(before) || isPlainObject(after)) {
    const bObj = isPlainObject(before) ? before : {};
    const aObj = isPlainObject(after) ? after : {};
    const keys = Array.from(new Set([...Object.keys(bObj), ...Object.keys(aObj)]));

    for (const key of keys) {
      if (diffs.length >= maxChanges) return;
      if (ignoreFields.has(key)) continue;
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (ignoreFields.has(nextPath)) continue;

      const bVal = bObj[key];
      const aVal = aObj[key];
      if (stableEquals(bVal, aVal)) continue;

      if (depth < 2 && (isPlainObject(bVal) || isPlainObject(aVal)) && !isSensitiveFieldName(nextPath)) {
        collectDiffs(bVal, aVal, nextPath, ignoreFields, diffs, maxChanges, depth + 1);
      } else {
        const masked = isSensitiveFieldName(nextPath);
        diffs.push({
          field: nextPath,
          before: bVal !== undefined ? maskSensitiveValue(bVal, nextPath) : undefined,
          after: aVal !== undefined ? maskSensitiveValue(aVal, nextPath) : undefined,
          ...(masked ? { masked: true } : {})
        });
      }
    }
    return;
  }

  if (!stableEquals(before, after) && prefix) {
    const masked = isSensitiveFieldName(prefix);
    diffs.push({
      field: prefix,
      before: before !== undefined ? maskSensitiveValue(before, prefix) : undefined,
      after: after !== undefined ? maskSensitiveValue(after, prefix) : undefined,
      ...(masked ? { masked: true } : {})
    });
  }
}

export function computeFieldDiff(
  before: unknown,
  after: unknown,
  options?: { ignoreFields?: string[]; maxChanges?: number }
): AuditLogFieldDiff[] {
  const ignoreFields = new Set<string>([
    ...DEFAULT_IGNORED_DIFF_FIELDS,
    ...(options?.ignoreFields || [])
  ]);
  const maxChanges = options?.maxChanges ?? AUDIT_LOG_MAX_DIFF_ENTRIES;
  const diffs: AuditLogFieldDiff[] = [];

  collectDiffs(before, after, '', ignoreFields, diffs, maxChanges, 0);

  if (diffs.length >= maxChanges) {
    return diffs.slice(0, maxChanges);
  }
  return diffs;
}

export function simplifyUserAgent(rawUserAgent?: string | null): string | undefined {
  const ua = String(rawUserAgent || '').trim();
  if (!ua) return undefined;

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
  else if (/curl|postman|insomnia|axios|node-fetch|undici|aws-sdk/i.test(ua)) return 'API Client';

  let os = '';
  if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return os ? `${browser} / ${os}` : browser;
}

export function sanitizeMetadata(
  raw?: Record<string, unknown>,
  maxBytes: number = AUDIT_LOG_MAX_METADATA_BYTES
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const masked = maskSensitiveValue(raw) as Record<string, unknown>;
  try {
    const serialized = JSON.stringify(masked);
    if (serialized.length <= maxBytes) {
      return masked;
    }
    return { _truncated: true, preview: serialized.slice(0, Math.max(128, maxBytes - 64)) };
  } catch {
    return { _truncated: true };
  }
}

export function sanitizeEmailPreview(
  raw?: AuditLogEmailPreview | null
): AuditLogEmailPreview | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const redactTokens = (str: string): string =>
    str
      .replace(/((?:[?&]|&amp;)guestToken=)[^&"'\s<>)]+/gi, '$1[REDACTED]')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

  const to = Array.isArray(raw.to)
    ? raw.to.map((e) => String(e || '').trim()).filter(Boolean).slice(0, 20)
    : [];
  const replyTo = Array.isArray(raw.replyTo)
    ? raw.replyTo.map((e) => String(e || '').trim()).filter(Boolean).slice(0, 10)
    : undefined;
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.map((n) => String(n || '').trim().slice(0, 160)).filter(Boolean).slice(0, 20)
    : undefined;
  const subject = truncateString(redactTokens(String(raw.subject || '').trim()), 300);
  const templateName = raw.templateName ? String(raw.templateName).trim().slice(0, 160) : undefined;

  let html = typeof raw.html === 'string' && raw.html.trim() ? redactTokens(raw.html) : undefined;
  let truncated = Boolean(raw.truncated);
  if (html && Buffer.byteLength(html, 'utf8') > AUDIT_LOG_MAX_EMAIL_HTML_BYTES) {
    html = Buffer.from(html, 'utf8')
      .subarray(0, AUDIT_LOG_MAX_EMAIL_HTML_BYTES)
      .toString('utf8')
      .replace(/\uFFFD+$/, '');
    truncated = true;
  }

  return {
    to,
    ...(replyTo?.length ? { replyTo } : {}),
    subject,
    ...(templateName ? { templateName } : {}),
    ...(html ? { html } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(attachments?.length ? { attachments } : {})
  };
}

export function escapeCsvFormulaCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = typeof value === 'string' ? value : JSON.stringify(value);
  if (/^[\t\r ]*[=+\-@]|^[\t\r]/.test(str)) {
    str = `'${str}`;
  }
  const escaped = str.replace(/"/g, '""');
  return /[",\n\r;]/.test(escaped) ? `"${escaped}"` : escaped;
}
