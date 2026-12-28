import { Resource } from 'idea-toolbox';
import {
  DEFAULT_LOGS_CONFIGURATIONS,
  LogsModuleConfigurations,
  normalizeLogsConfig
} from './audit-log.model';
import { FinancialRequestType } from './financial-request.model';
import { formatNip, isValidPolishNip, normalizeNip } from './nip.util';
export { FinancialRequestType, LogsModuleConfigurations, DEFAULT_LOGS_CONFIGURATIONS };

export const DEFAULT_TIMEZONE = 'Europe/Warsaw';

const GUEST_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONFIG_IBAN_REGEX = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const CONFIG_SWIFT_REGEX = /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

function computeConfigIbanMod97(iban: string): number {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const ch = rearranged.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      remainder = (remainder * 10 + (ch - 48)) % 97;
    } else if (ch >= 65 && ch <= 90) {
      const val = ch - 55;
      remainder = (remainder * 100 + val) % 97;
    } else {
      return -1;
    }
  }
  return remainder;
}

export function isValidConfiguredIban(raw: unknown): boolean {
  const clean = String(raw || '').replace(/\s+/g, '').toUpperCase();
  if (!clean) return true;
  const candidate = /^\d{26}$/.test(clean) ? `PL${clean}` : clean;
  return CONFIG_IBAN_REGEX.test(candidate) && computeConfigIbanMod97(candidate) === 1;
}

export function isValidGuestEmail(email: unknown): boolean {
  const trimmed = String(email || '').trim().toLowerCase();
  return trimmed.length > 0 && trimmed.length <= 254 && GUEST_EMAIL_REGEX.test(trimmed);
}

/** Parses an ISO-like date string and returns canonical UTC ISO-8601 string, or null if invalid. */
export function normalizeIsoUtcTimestamp(value: unknown): string | null {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Fail-closed guest invitation expiration check using UTC epoch timestamps. */
export function isGuestInvitationExpired(
  invitation: { status?: string; expiresAt?: string; tokenHash?: string } | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!invitation) return true;
  if (invitation.status === 'EXPIRED') return true;
  const rawExpires = String(invitation.expiresAt || '').trim();
  if (!rawExpires) {
    // Fail-closed: guest invitations must carry a valid expiration timestamp
    return true;
  }
  const ms = Date.parse(rawExpires);
  if (!Number.isFinite(ms)) return true;
  return ms < nowMs;
}

export const FISCAL_YEAR_MIN = 1900;
export const FISCAL_YEAR_MAX = 2100;
export const AMOUNT_TOLERANCE = 0.01;
export const ZERO_AMOUNT_TOLERANCE = 0.005;
export const ALLOCATION_NET_GROSS_DIFF_THRESHOLD = 0.05;
export const DEFAULT_MAX_FILE_UPLOAD_SIZE_MB = 50;
export const MAX_FILE_UPLOAD_SIZE_MB_MIN = 1;
export const MAX_FILE_UPLOAD_SIZE_MB_MAX = 500;

export const SUPPORTED_LANGUAGES = ['en', 'pl'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const NUMBER_FORMAT_MODES = ['MATCH_LANGUAGE', 'pl', 'en'] as const;
export type NumberFormatMode = (typeof NUMBER_FORMAT_MODES)[number];

export const DATE_FORMAT_OPTIONS = ['DD.MM.YYYY', 'YYYY-MM-DD', 'DD/MM/YYYY'] as const;
export type DateFormatOption = (typeof DATE_FORMAT_OPTIONS)[number];
export const DEFAULT_DATE_FORMAT: DateFormatOption = 'DD.MM.YYYY';

export const DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER = [
  'GUESTS',
  'USERS',
  'ROLES',
  'RESOURCES',
  'TEMPLATES',
  'EXPORTS',
  'REQUESTS',
  'FINANCES',
  'SECTION_PORTAL',
  'BUDGET_PORTAL',
  'OPTIONS',
  'LOGS'
] as const;

export type ConfigurationPageSection = (typeof DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER)[number];

export const DEFAULT_FINANCES_PAGE_SECTIONS_ORDER = [
  'SUMMARY',
  'BUDGET',
  'LINKS',
  'DOCUMENTS',
  'TRANSACTIONS',
  'FISCAL',
  'SUB_BUDGETS',
  'GRANTS',
  'DELEGATIONS',
  'ADVANCES',
  'INTERNAL',
  'DEPOSITS',
  'SECTIONS'
] as const;

export type FinancesPageSection = (typeof DEFAULT_FINANCES_PAGE_SECTIONS_ORDER)[number];

export type CsvImportScheme = 'ERSTE_BANK_POLSKA';

export type NumberDisplayFormat = 'STANDARD' | 'ACCOUNTING';

export type KsefEnvironment = 'PROD' | 'DEMO' | 'TEST';

export interface KsefModuleConfiguration {
  enabled: boolean;
  environment: KsefEnvironment;
  esnPolandNip: string;
  autoSyncEnabled: boolean;
  syncIntervalMinutes?: number;
  generatePdfOnSync: boolean;
  syncSubject3?: boolean;
  initialSyncFromDate?: string;
}

export const DEFAULT_KSEF_CONFIGURATION: KsefModuleConfiguration = {
  enabled: false,
  environment: 'TEST',
  esnPolandNip: '',
  autoSyncEnabled: false,
  syncIntervalMinutes: 30,
  generatePdfOnSync: true,
  syncSubject3: false,
  initialSyncFromDate: ''
};

export function cleanKsefModuleConfiguration(raw: any): KsefModuleConfiguration {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawNip = typeof src.esnPolandNip === 'string' ? src.esnPolandNip.trim() : '';
  const intervalRaw = Number(src.syncIntervalMinutes);
  const syncIntervalMinutes =
    Number.isFinite(intervalRaw) && intervalRaw >= 1
      ? Math.floor(intervalRaw)
      : DEFAULT_KSEF_CONFIGURATION.syncIntervalMinutes || 30;
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_KSEF_CONFIGURATION.enabled,
    environment: (['PROD', 'DEMO', 'TEST'].includes(src.environment)
      ? src.environment
      : DEFAULT_KSEF_CONFIGURATION.environment) as KsefEnvironment,
    esnPolandNip: rawNip ? normalizeNip(rawNip) || rawNip : '',
    autoSyncEnabled:
      src.autoSyncEnabled !== undefined
        ? Boolean(src.autoSyncEnabled)
        : DEFAULT_KSEF_CONFIGURATION.autoSyncEnabled,
    syncIntervalMinutes,
    generatePdfOnSync:
      src.generatePdfOnSync !== undefined
        ? Boolean(src.generatePdfOnSync)
        : DEFAULT_KSEF_CONFIGURATION.generatePdfOnSync,
    syncSubject3:
      src.syncSubject3 !== undefined
        ? Boolean(src.syncSubject3)
        : Boolean(DEFAULT_KSEF_CONFIGURATION.syncSubject3),
    initialSyncFromDate: typeof src.initialSyncFromDate === 'string' ? src.initialSyncFromDate.trim() : ''
  };
}

export interface ClosedYearAttachment {
  fileId?: string;
  fileName?: string;
  name?: string;
  fileSize?: number;
  contentType?: string;
  s3Key?: string;
  url?: string;
  uploadedAt?: string;
}

export interface ClosedYearRecord {
  year: number;
  isClosed: boolean;
  closedAt?: string;
  closedBy?: string;
  financialStatementAttachments?: ClosedYearAttachment[];
  resolutionAttachments?: ClosedYearAttachment[];
  auditArchiveAttachments?: ClosedYearAttachment[];
}

export const DEFAULT_OVERDUE_REMINDER_GRACE_DAYS = 5;

export const DEFAULT_OVERDUE_REMINDER_TEMPLATE = [
  'Dear {{sectionName}},',
  '',
  'I am writing to formally notify you that our records show an overdue balance of {{overdueAmount}} on your account, pertaining to {{invoicesDetails}}.',
  '',
  'I kindly request that you settle the outstanding amount within {{graceDays}} days from the date of this message, no later than {{deadlineDate}}.',
  '',
  'Please be advised that if we do not receive full payment by {{deadlineDate}}, we will be forced to take further action.',
  '',
  'If payment has already been dispatched, please disregard this notice and provide us with the confirmation of transfer.',
  '',
  'You can also check the current status of your overdue balances and download invoice copies in {{appTitleEN}} at {{mySectionUrl}}.',
  '',
  'Should you have any questions regarding {{invoiceReference}} or wish to discuss payment arrangements, please contact me immediately.',
  '',
  'Best regards,'
].join('\n');

export interface OverdueReminderSnippets {
  singleInvoiceFormat: string;
  multiInvoicesHeader: string;
  multiInvoiceItemFormat: string;
  universityMatchNote: string;
  partialPaymentNote: string;
  invoiceReferenceSingular: string;
  invoiceReferencePlural: string;
}

export const DEFAULT_OVERDUE_REMINDER_SNIPPETS: OverdueReminderSnippets = {
  singleInvoiceFormat:
    'Invoice No. {{invoiceNumber}} issued on {{issuedDate}}, which was due on {{dueDate}}{{partialNote}}{{universityNote}}',
  multiInvoicesHeader: 'the following {{overdueCount}} overdue invoices:',
  multiInvoiceItemFormat:
    '• {{invoiceNumber}} – issued on {{issuedDate}}, due on {{dueDate}} – {{remainingAmount}}{{partialNote}}{{universityNote}}',
  universityMatchNote: '(issued to your University)',
  partialPaymentNote: '(remaining of {{grossAmount}})',
  invoiceReferenceSingular: 'this invoice',
  invoiceReferencePlural: 'these invoices'
};

export function normalizeOverdueReminderSnippets(
  raw?: Partial<OverdueReminderSnippets> | null
): OverdueReminderSnippets {
  const src = raw && typeof raw === 'object' ? raw : {};
  const required = (val: any, fallback: string): string =>
    typeof val === 'string' && val.trim().length > 0 ? val : fallback;
  const optional = (val: any, fallback: string): string =>
    val === undefined || val === null ? fallback : String(val);

  return {
    singleInvoiceFormat: required(src.singleInvoiceFormat, DEFAULT_OVERDUE_REMINDER_SNIPPETS.singleInvoiceFormat),
    multiInvoicesHeader: required(src.multiInvoicesHeader, DEFAULT_OVERDUE_REMINDER_SNIPPETS.multiInvoicesHeader),
    multiInvoiceItemFormat: required(src.multiInvoiceItemFormat, DEFAULT_OVERDUE_REMINDER_SNIPPETS.multiInvoiceItemFormat),
    universityMatchNote: optional(src.universityMatchNote, DEFAULT_OVERDUE_REMINDER_SNIPPETS.universityMatchNote),
    partialPaymentNote: optional(src.partialPaymentNote, DEFAULT_OVERDUE_REMINDER_SNIPPETS.partialPaymentNote),
    invoiceReferenceSingular: required(src.invoiceReferenceSingular, DEFAULT_OVERDUE_REMINDER_SNIPPETS.invoiceReferenceSingular),
    invoiceReferencePlural: required(src.invoiceReferencePlural, DEFAULT_OVERDUE_REMINDER_SNIPPETS.invoiceReferencePlural)
  };
}

export interface FinancialModuleConfigurations {
  budgetExecutionCalculationMode: 'NET' | 'GROSS';
  numberDisplayFormat?: NumberDisplayFormat;
  defaultDiemsBudgetLineCode?: string;
  firstYear?: number;
  csvImportScheme?: CsvImportScheme | string;
  bankAccounts?: {
    primaryPlnIban?: string;
    primaryEurIban?: string;
    swiftBic?: string;
  };
  budgetOrganisationName?: LocalizedText;
  defaultDocumentEntityName?: string;
  defaultDocumentEntityNip?: string;
  hideAndProtectDefaultDocumentEntity?: boolean;
  overdueReminderGraceDays?: number;
  overdueReminderTemplate?: string;
  overdueReminderSnippets?: OverdueReminderSnippets;
  cashDeskPettyCashLimitPln?: number;
  ksefConfig?: KsefModuleConfiguration;
  closedYears?: Record<string, ClosedYearRecord>;
}

export const DEFAULT_FINANCES_CONFIGURATIONS: FinancialModuleConfigurations = {
  budgetExecutionCalculationMode: 'NET',
  numberDisplayFormat: 'STANDARD',
  defaultDiemsBudgetLineCode: undefined,
  firstYear: new Date().getFullYear(),
  csvImportScheme: 'ERSTE_BANK_POLSKA',
  defaultDocumentEntityName: '',
  defaultDocumentEntityNip: '',
  hideAndProtectDefaultDocumentEntity: true,
  overdueReminderGraceDays: DEFAULT_OVERDUE_REMINDER_GRACE_DAYS,
  overdueReminderTemplate: DEFAULT_OVERDUE_REMINDER_TEMPLATE,
  overdueReminderSnippets: { ...DEFAULT_OVERDUE_REMINDER_SNIPPETS },
  cashDeskPettyCashLimitPln: 1000,
  budgetOrganisationName: {
    en: 'ESN Poland',
    pl: 'ESN Polska'
  },
  closedYears: {}
};

export type FieldPresetVisibility = 'PUBLIC' | 'RESTRICTED';

export const MAX_FIELD_PRESETS_PER_LIST = 200;
export const FIELD_PRESET_LABEL_MAX_LENGTH = 100;

export interface FieldPresetOption {
  id: string;
  /** Localized display/stored name (PL / EN; at least one non-empty, each <= 100 chars) */
  label: LocalizedText;
  /** Whether this option is active and shown in dropdowns */
  enabled: boolean;
  /** PUBLIC = signed-in users + guests (when unlocked); RESTRICTED = rolePatterns OR usernames */
  visibility: FieldPresetVisibility;
  /** ESN Accounts role patterns (wildcard * supported), matched against extendedRoles/roles */
  rolePatterns?: string[];
  /** ESN Accounts handles (preferredUsername / nickname, lowercase) */
  usernames?: string[];
  /** Only on sourceOfFundingPresets: inherit access from any enabled linked position preset (OR logic) */
  positionPresetIds?: string[];
}

export interface FieldPresetLabelEntry {
  id: string;
  label: LocalizedText;
}

export interface RequestsModuleConfigurations {
  maxDocumentsPerRequest: number;
  maxFinancialAmount: number;
  /** Full preset definitions with access rules (persisted in DB; redacted from unauthorized responses) */
  positionPresets?: FieldPresetOption[];
  sourceOfFundingPresets?: FieldPresetOption[];
  /** Computed response-only fields (never persisted to DB) */
  availablePositionPresets?: FieldPresetLabelEntry[];
  availableSourceOfFundingPresets?: FieldPresetLabelEntry[];
  guestInvitePositionPresets?: FieldPresetLabelEntry[];
  guestInviteSourceOfFundingPresets?: FieldPresetLabelEntry[];
  /** All defined preset labels (including restricted & hidden) for reviewers/admins/exports */
  allPositionPresetLabels?: FieldPresetLabelEntry[];
  allSourceOfFundingPresetLabels?: FieldPresetLabelEntry[];
}

export const DEFAULT_REQUESTS_CONFIGURATIONS: RequestsModuleConfigurations = {
  maxDocumentsPerRequest: 30,
  maxFinancialAmount: 10000000
};

export const COMPUTED_REQUESTS_CONFIG_FIELDS = [
  'availablePositionPresets',
  'availableSourceOfFundingPresets',
  'guestInvitePositionPresets',
  'guestInviteSourceOfFundingPresets',
  'allPositionPresetLabels',
  'allSourceOfFundingPresetLabels'
] as const;

export function stripComputedRequestsConfigFields(
  requestsConfig?: RequestsModuleConfigurations | Record<string, any> | null
): void {
  if (!requestsConfig || typeof requestsConfig !== 'object') return;
  for (const key of COMPUTED_REQUESTS_CONFIG_FIELDS) {
    delete (requestsConfig as any)[key];
  }
}

export function cleanLocalizedPresetLabel(raw: any): LocalizedText {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return { pl: trimmed, en: '' };
  }
  return {
    pl: typeof raw?.pl === 'string' ? raw.pl.trim() : '',
    en: typeof raw?.en === 'string' ? raw.en.trim() : ''
  };
}

export function resolveFieldPresetLabel(
  label: LocalizedText | string | undefined | null,
  lang: string = 'pl'
): string {
  if (!label) return '';
  if (typeof label === 'string') return label.trim();
  const pl = typeof label.pl === 'string' ? label.pl.trim() : '';
  const en = typeof label.en === 'string' ? label.en.trim() : '';
  return String(lang || 'pl').toLowerCase().startsWith('en') ? (en || pl) : (pl || en);
}

export function cleanFieldPresetOption(
  raw: any,
  options?: { allowPositionPresetIds?: boolean }
): FieldPresetOption {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = typeof src.id === 'string' ? src.id.trim() : '';
  const label = cleanLocalizedPresetLabel(src.label);
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : true;
  const visibility: FieldPresetVisibility = src.visibility === 'RESTRICTED' ? 'RESTRICTED' : 'PUBLIC';

  const rawRoles = Array.isArray(src.rolePatterns) ? src.rolePatterns : [];
  const rolePatterns: string[] = [];
  const seenRoles = new Set<string>();
  for (const entry of rawRoles) {
    const val = String(entry ?? '').trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (!seenRoles.has(key)) {
      seenRoles.add(key);
      rolePatterns.push(val);
    }
  }

  const rawUsers = Array.isArray(src.usernames) ? src.usernames : [];
  const usernames: string[] = [];
  const seenUsers = new Set<string>();
  for (const entry of rawUsers) {
    const val = String(entry ?? '').trim().toLowerCase().replace(/^@+/, '');
    if (!val) continue;
    if (!seenUsers.has(val)) {
      seenUsers.add(val);
      usernames.push(val);
    }
  }

  const positionPresetIds: string[] = [];
  if (options?.allowPositionPresetIds && Array.isArray(src.positionPresetIds)) {
    const seenPosIds = new Set<string>();
    for (const entry of src.positionPresetIds) {
      const val = String(entry ?? '').trim();
      if (!val || seenPosIds.has(val)) continue;
      seenPosIds.add(val);
      positionPresetIds.push(val);
    }
  }

  const out: FieldPresetOption = { id, label, enabled, visibility };
  if (visibility === 'RESTRICTED') {
    out.rolePatterns = rolePatterns;
    out.usernames = usernames;
    if (options?.allowPositionPresetIds) {
      out.positionPresetIds = positionPresetIds;
    }
  } else {
    if (rolePatterns.length) out.rolePatterns = rolePatterns;
    if (usernames.length) out.usernames = usernames;
    if (options?.allowPositionPresetIds && positionPresetIds.length) {
      out.positionPresetIds = positionPresetIds;
    }
  }
  return out;
}

function matchesPresetRolePattern(roles: string[], pattern: string): boolean {
  const normalizedPattern = String(pattern || '').toLowerCase().trim().replace(/\*+/g, '*');
  if (!normalizedPattern) return false;
  const regex = new RegExp(`^${normalizedPattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return roles.some(userRole => regex.test(String(userRole || '').toLowerCase().trim()));
}

export interface FieldPresetMatchUser {
  isGuest?: boolean;
  roles?: string[];
  extendedRoles?: string[];
  preferredUsername?: string;
  nickname?: string;
}

export function matchesFieldPreset(
  user: FieldPresetMatchUser | null | undefined,
  preset: FieldPresetOption,
  positionPresets?: FieldPresetOption[] | null
): boolean {
  if (!preset || !preset.enabled) return false;
  if (preset.visibility === 'PUBLIC') return true;
  if (!user || user.isGuest) return false;

  const userRoles =
    Array.isArray(user.extendedRoles) && user.extendedRoles.length > 0
      ? user.extendedRoles
      : Array.isArray(user.roles)
        ? user.roles
        : [];
  const rolePatterns = Array.isArray(preset.rolePatterns) ? preset.rolePatterns : [];
  if (rolePatterns.some(pattern => matchesPresetRolePattern(userRoles, pattern))) {
    return true;
  }

  const usernames = Array.isArray(preset.usernames) ? preset.usernames : [];
  if (usernames.length > 0) {
    const normalizedSet = new Set(usernames.map(u => String(u || '').trim().toLowerCase().replace(/^@+/, '')).filter(Boolean));
    const pref = String(user.preferredUsername || '').trim().toLowerCase();
    const nick = String(user.nickname || '').trim().toLowerCase();
    if ((pref && normalizedSet.has(pref)) || (nick && normalizedSet.has(nick))) {
      return true;
    }
  }

  const linkedPosIds = Array.isArray(preset.positionPresetIds) ? preset.positionPresetIds : [];
  if (linkedPosIds.length > 0 && Array.isArray(positionPresets) && positionPresets.length > 0) {
    const posById = new Map(positionPresets.filter(p => p && p.id).map(p => [p.id, p]));
    if (
      linkedPosIds.some(posId => {
        const pos = posById.get(posId);
        // Intentionally omit 3rd argument to prevent any recursive chaining
        return Boolean(pos && pos.enabled && matchesFieldPreset(user, pos));
      })
    ) {
      return true;
    }
  }

  return false;
}

function dedupeFieldPresetEntries(items: any[]): FieldPresetLabelEntry[] {
  const result: FieldPresetLabelEntry[] = [];
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  for (const raw of items || []) {
    if (!raw || typeof raw !== 'object') continue;
    const isEntry = 'label' in raw && typeof raw.label === 'object';
    const id = isEntry && typeof raw.id === 'string' ? raw.id.trim() : '';
    const label = cleanLocalizedPresetLabel(isEntry ? raw.label : raw);
    if (!label.pl && !label.en) continue;
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      result.push({ id, label });
    } else {
      const key = `${label.pl.toLowerCase()}|${label.en.toLowerCase()}`;
      if (seenLabels.has(key)) continue;
      seenLabels.add(key);
      result.push({ id: '', label });
    }
  }
  return result;
}

export function resolveFieldPresetEntries(
  presets: FieldPresetOption[] | undefined | null,
  user: FieldPresetMatchUser | null | undefined,
  extraIncludeIds?: string[],
  positionPresets?: FieldPresetOption[] | null
): FieldPresetLabelEntry[] {
  if (!Array.isArray(presets) || presets.length === 0) return [];
  const extraSet = new Set((extraIncludeIds || []).map(id => String(id || '').trim()).filter(Boolean));
  const matched = presets
    .filter(
      preset =>
        preset &&
        (matchesFieldPreset(user, preset, positionPresets) || (preset.id && extraSet.has(preset.id)))
    )
    .map(preset => ({ id: preset.id, label: preset.label }));
  return dedupeFieldPresetEntries(matched);
}

export function resolveActivePresetEntries(
  presets: FieldPresetOption[] | undefined | null
): FieldPresetLabelEntry[] {
  if (!Array.isArray(presets) || presets.length === 0) return [];
  const active = presets
    .filter(preset => preset && preset.enabled)
    .map(preset => ({ id: preset.id, label: preset.label }));
  return dedupeFieldPresetEntries(active);
}

export function resolveAllPresetEntries(
  presets: FieldPresetOption[] | undefined | null
): FieldPresetLabelEntry[] {
  if (!Array.isArray(presets) || presets.length === 0) return [];
  return dedupeFieldPresetEntries(
    presets.filter(Boolean).map(preset => ({ id: preset.id, label: preset.label }))
  );
}

export function resolvePresetDisplayText(
  entries: FieldPresetLabelEntry[] | undefined | null,
  presetId: string | undefined | null,
  fallbackText: string | undefined | null,
  lang: string = 'pl'
): string {
  const list = Array.isArray(entries) ? entries : [];
  const cleanId = String(presetId || '').trim();
  if (cleanId) {
    const byId = list.find(e => e && e.id === cleanId);
    if (byId) {
      return resolveFieldPresetLabel(byId.label, lang);
    }
  }
  const fallback = String(fallbackText || '').trim();
  if (fallback) {
    const byLabel = list.find(e => e && matchesLocalizedPresetLabel(fallback, e.label));
    if (byLabel) {
      return resolveFieldPresetLabel(byLabel.label, lang);
    }
  }
  return fallback;
}

function dedupeLocalizedPresetLabels(items: LocalizedText[]): LocalizedText[] {
  const result: LocalizedText[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const label = cleanLocalizedPresetLabel(raw);
    if (!label.pl && !label.en) continue;
    const key = `${label.pl.toLowerCase()}|${label.en.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(label);
    }
  }
  return result;
}

export function resolveFieldPresetLabels(
  presets: FieldPresetOption[] | undefined | null,
  user: FieldPresetMatchUser | null | undefined
): LocalizedText[] {
  return dedupeLocalizedPresetLabels(resolveFieldPresetEntries(presets, user).map(e => e.label));
}

export function resolveActivePresetLabels(
  presets: FieldPresetOption[] | undefined | null
): LocalizedText[] {
  return dedupeLocalizedPresetLabels(resolveActivePresetEntries(presets).map(e => e.label));
}

export function resolveAllPresetLabels(
  presets: FieldPresetOption[] | undefined | null
): LocalizedText[] {
  return dedupeLocalizedPresetLabels(resolveAllPresetEntries(presets).map(e => e.label));
}

export function matchesLocalizedPresetLabel(
  rawValue: string | undefined | null,
  label: LocalizedText | undefined | null
): boolean {
  const normalized = String(rawValue || '').trim().toLowerCase();
  if (!normalized || !label) return false;
  const pl = typeof label.pl === 'string' ? label.pl.trim().toLowerCase() : '';
  const en = typeof label.en === 'string' ? label.en.trim().toLowerCase() : '';
  return (Boolean(pl) && normalized === pl) || (Boolean(en) && normalized === en);
}

export type ExportPdfFooterMode = 'PAGE_NUMBERS' | 'ORGANISATION_NAME';

export type CsvDelimiter = ';' | ',' | '\t';
export type CsvDateFormat = 'YYYY-MM-DD' | 'DD.MM.YYYY' | 'DD/MM/YYYY';
export type CsvDecimalSeparator = ',' | '.';
export type CsvBooleanFormat = 'TRUE_FALSE' | '1_0';

export type CsvColumnCategory = 'METADATA' | 'APPLICANT' | 'FINANCIAL' | 'BANKING' | 'REMARKS';

export interface CsvExportColumnConfig {
  id: string;
  enabled: boolean;
  category: CsvColumnCategory;
  defaultHeader: {
    en: string;
    pl: string;
  };
  customHeader?: {
    en?: string;
    pl?: string;
  };
}

export interface CsvExportSettings {
  delimiter: CsvDelimiter;
  includeBom: boolean;
  dateFormat: CsvDateFormat;
  decimalSeparator: CsvDecimalSeparator;
  booleanFormat: CsvBooleanFormat;
  columns: CsvExportColumnConfig[];
}

export enum EmailTemplateTypes {
  GUEST_INVITATION = 'GUEST_INVITATION',
  NOTIFICATION_EMAIL_VERIFICATION = 'NOTIFICATION_EMAIL_VERIFICATION',
  NOTIFICATION_EMAIL_CHANGED = 'NOTIFICATION_EMAIL_CHANGED',
  REQUEST_SUBMITTED = 'REQUEST_SUBMITTED',
  REQUEST_SUBMITTED_REVIEWER = 'REQUEST_SUBMITTED_REVIEWER',
  REQUEST_CHANGES_REQUESTED = 'REQUEST_CHANGES_REQUESTED',
  REQUEST_APPROVED = 'REQUEST_APPROVED',
  REQUEST_PAID = 'REQUEST_PAID',
  REQUEST_REJECTED = 'REQUEST_REJECTED',
  ADVANCE_SETTLEMENT_REQUESTED = 'ADVANCE_SETTLEMENT_REQUESTED',
  ADVANCE_SETTLEMENT_CHANGES_REQUESTED = 'ADVANCE_SETTLEMENT_CHANGES_REQUESTED',
  ADVANCE_SETTLEMENT_ACCEPTED = 'ADVANCE_SETTLEMENT_ACCEPTED',
  ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER = 'ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER'
}

export enum EmailTemplates {
  GUEST_INVITATION_PL = 'GUEST_INVITATION_PL',
  GUEST_INVITATION_EN = 'GUEST_INVITATION_EN',
  NOTIFICATION_EMAIL_VERIFICATION_PL = 'NOTIFICATION_EMAIL_VERIFICATION_PL',
  NOTIFICATION_EMAIL_VERIFICATION_EN = 'NOTIFICATION_EMAIL_VERIFICATION_EN',
  NOTIFICATION_EMAIL_CHANGED_PL = 'NOTIFICATION_EMAIL_CHANGED_PL',
  NOTIFICATION_EMAIL_CHANGED_EN = 'NOTIFICATION_EMAIL_CHANGED_EN',
  REQUEST_SUBMITTED_PL = 'REQUEST_SUBMITTED_PL',
  REQUEST_SUBMITTED_EN = 'REQUEST_SUBMITTED_EN',
  REQUEST_SUBMITTED_REVIEWER_PL = 'REQUEST_SUBMITTED_REVIEWER_PL',
  REQUEST_SUBMITTED_REVIEWER_EN = 'REQUEST_SUBMITTED_REVIEWER_EN',
  REQUEST_CHANGES_REQUESTED_PL = 'REQUEST_CHANGES_REQUESTED_PL',
  REQUEST_CHANGES_REQUESTED_EN = 'REQUEST_CHANGES_REQUESTED_EN',
  REQUEST_APPROVED_PL = 'REQUEST_APPROVED_PL',
  REQUEST_APPROVED_EN = 'REQUEST_APPROVED_EN',
  REQUEST_PAID_PL = 'REQUEST_PAID_PL',
  REQUEST_PAID_EN = 'REQUEST_PAID_EN',
  REQUEST_REJECTED_PL = 'REQUEST_REJECTED_PL',
  REQUEST_REJECTED_EN = 'REQUEST_REJECTED_EN',
  ADVANCE_SETTLEMENT_REQUESTED_PL = 'ADVANCE_SETTLEMENT_REQUESTED_PL',
  ADVANCE_SETTLEMENT_REQUESTED_EN = 'ADVANCE_SETTLEMENT_REQUESTED_EN',
  ADVANCE_SETTLEMENT_CHANGES_REQUESTED_PL = 'ADVANCE_SETTLEMENT_CHANGES_REQUESTED_PL',
  ADVANCE_SETTLEMENT_CHANGES_REQUESTED_EN = 'ADVANCE_SETTLEMENT_CHANGES_REQUESTED_EN',
  ADVANCE_SETTLEMENT_ACCEPTED_PL = 'ADVANCE_SETTLEMENT_ACCEPTED_PL',
  ADVANCE_SETTLEMENT_ACCEPTED_EN = 'ADVANCE_SETTLEMENT_ACCEPTED_EN',
  ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER_PL = 'ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER_PL',
  ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER_EN = 'ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER_EN'
}

export const DEFAULT_DISABLED_EMAIL_NOTIFICATIONS: string[] = [
  EmailTemplateTypes.REQUEST_SUBMITTED_REVIEWER
];

export const getEmailTemplateKey = (type: EmailTemplateTypes, lang: 'pl' | 'en'): EmailTemplates => {
  return `${type}_${lang.toUpperCase()}` as EmailTemplates;
};

export const formatSenderName = (name: string): string => {
  if (!name) return '';
  const trimmed = name.trim();
  // If contains non-ASCII characters, encode using RFC 2047 MIME encoded-word syntax
  if (/[^\x00-\x7F]/.test(trimmed)) {
    const base64 = typeof (globalThis as any).Buffer !== 'undefined'
      ? (globalThis as any).Buffer.from(trimmed, 'utf-8').toString('base64')
      : btoa(unescape(encodeURIComponent(trimmed)));
    return `=?UTF-8?B?${base64}?=`;
  }
  if (/[,;"]/.test(trimmed) && !trimmed.startsWith('"')) {
    return `"${trimmed.replace(/"/g, '\\"')}"`;
  }
  return trimmed;
};

export const AppPermission = {
  HOME: {
    PARENT: 'home',
    TEXT: 'home.text',
    NOTICE: 'home.notice',
    STATISTICS: 'home.statistics'
  },
  RULES: {
    PARENT: 'rules',
    TEXT: 'rules.text',
    UPDATE: 'rules.update'
  },
  REQUESTS: {
    PARENT: 'requests',
    VIEW_ALL: 'requests.view_all',
    EXPORT: 'requests.export',
    MANAGE: 'requests.manage',
    PAYOUTS: 'requests.payouts'
  },
  FINANCES: {
    PARENT: 'finances',
    VIEW_ALL: 'finances.view_all',
    EXPORT: 'finances.export',
    MANAGE: 'finances.manage',
    SUMMARY: 'finances.summary',
    BUDGET: 'finances.budget',
    LINKS: 'finances.links',
    DOCUMENTS: 'finances.documents',
    TRANSACTIONS: 'finances.transactions',
    TRANSACTIONS_BANK: 'finances.transactions.bank',
    TRANSACTIONS_CASH: 'finances.transactions.cash',
    FISCAL: 'finances.fiscal',
    SUB_BUDGETS: 'finances.sub_budgets',
    GRANTS: 'finances.grants',
    DELEGATIONS: 'finances.delegations',
    ADVANCES: 'finances.advances',
    INTERNAL: 'finances.internal',
    DEPOSITS: 'finances.deposits',
    SECTIONS: 'finances.sections'
  },
  CONFIGURATIONS: {
    PARENT: 'configurations',
    GUESTS: 'configurations.guests',
    USERS: 'configurations.users',
    ROLES: 'configurations.roles',
    RESOURCES: 'configurations.resources',
    TEMPLATES: 'configurations.templates',
    EXPORTS: 'configurations.exports',
    REQUESTS: 'configurations.requests',
    FINANCES: 'configurations.finances',
    OPTIONS: 'configurations.options',
    LOGS: 'configurations.logs'
  }
} as const;

type PermissionValues<T> = T extends string
  ? T
  : T extends Record<string, unknown>
  ? PermissionValues<T[keyof T]>
  : never;

export type AppPermission = PermissionValues<typeof AppPermission>;

export interface AppPermissionNode {
  permission: AppPermission;
  children: AppPermission[];
}

const permissionDefinitions = Object.values(AppPermission) as (string | Record<string, string>)[];

export const APP_PERMISSION_TREE: AppPermissionNode[] = permissionDefinitions.map(definition => {
  if (typeof definition === 'string') return { permission: definition as AppPermission, children: [] };

  const { PARENT, ...children } = definition;
  return { permission: PARENT as AppPermission, children: Object.values(children) as AppPermission[] };
});

export const ALL_APP_PERMISSIONS: AppPermission[] = APP_PERMISSION_TREE.reduce(
  (permissions, node) => [...permissions, node.permission, ...node.children],
  [] as AppPermission[]
);

export const BASE_AUDITOR_PERMISSIONS: AppPermission[] = [
  AppPermission.REQUESTS.VIEW_ALL,
  AppPermission.REQUESTS.EXPORT,
  AppPermission.HOME.STATISTICS,
  AppPermission.FINANCES.VIEW_ALL,
  AppPermission.FINANCES.EXPORT,
  AppPermission.FINANCES.SUMMARY,
  AppPermission.FINANCES.BUDGET,
  AppPermission.FINANCES.LINKS,
  AppPermission.FINANCES.DOCUMENTS,
  AppPermission.FINANCES.TRANSACTIONS,
  AppPermission.FINANCES.TRANSACTIONS_BANK,
  AppPermission.FINANCES.TRANSACTIONS_CASH,
  AppPermission.FINANCES.FISCAL,
  AppPermission.FINANCES.SUB_BUDGETS,
  AppPermission.FINANCES.GRANTS,
  AppPermission.FINANCES.DELEGATIONS,
  AppPermission.FINANCES.ADVANCES,
  AppPermission.FINANCES.INTERNAL,
  AppPermission.FINANCES.DEPOSITS,
  AppPermission.FINANCES.SECTIONS,
  AppPermission.CONFIGURATIONS.LOGS
];

/** Normalizes legacy permission identifiers persisted before RBAC expansions. */
export function normalizeLegacyFinancePermission(permission: string): AppPermission | string {
  if (permission === 'finances.meetings') return AppPermission.FINANCES.SUB_BUDGETS;
  if (permission === 'finances.code_links') return AppPermission.FINANCES.LINKS;
  if (permission === 'finances.view') return AppPermission.FINANCES.VIEW_ALL;
  return permission;
}

/**
 * Explicit set of application permissions that grant mutation / write capabilities.
 * Used to determine whether an Auditor with custom roles still holds read-only access (`isAuditorOnly`).
 */
export const WRITE_APP_PERMISSIONS: AppPermission[] = [
  AppPermission.HOME.PARENT,
  AppPermission.HOME.TEXT,
  AppPermission.HOME.NOTICE,
  AppPermission.RULES.PARENT,
  AppPermission.RULES.TEXT,
  AppPermission.RULES.UPDATE,
  AppPermission.REQUESTS.PARENT,
  AppPermission.REQUESTS.MANAGE,
  AppPermission.REQUESTS.PAYOUTS,
  AppPermission.FINANCES.PARENT,
  AppPermission.FINANCES.MANAGE,
  AppPermission.CONFIGURATIONS.PARENT,
  AppPermission.CONFIGURATIONS.GUESTS,
  AppPermission.CONFIGURATIONS.USERS,
  AppPermission.CONFIGURATIONS.ROLES,
  AppPermission.CONFIGURATIONS.RESOURCES,
  AppPermission.CONFIGURATIONS.TEMPLATES,
  AppPermission.CONFIGURATIONS.EXPORTS,
  AppPermission.CONFIGURATIONS.REQUESTS,
  AppPermission.CONFIGURATIONS.FINANCES,
  AppPermission.CONFIGURATIONS.OPTIONS
];

/** Validation regex for ESN Accounts extended role patterns (e.g. PL:country-*, PL-WAR-SGH:section-treasurer). */
export const VALID_EXTENDED_ROLE_PATTERN = /^[A-Za-z0-9*_-]+(?:\.[A-Za-z0-9*_-]+)*:[A-Za-z0-9*_-]+$/;
/** Validation regex for section portal custom patterns (supports plain suffix or scoped scope:suffix). */
export const VALID_SECTION_ROLE_PATTERN = /^(?:[A-Za-z0-9*_-]+(?:\.[A-Za-z0-9*_-]+)*:)?[A-Za-z0-9*_-]+$/;

/** Country and local scoped OAuth roles published by ESN Accounts. */
export const OAUTH_ROLE_OPTIONS = [
  'PL:country-president',
  'PL:country-vice_president',
  'PL:country-treasurer',
  'PL:country-communication',
  'PL:country-regular_board_member',
  'PL:country-secretary',
  'PL:country-staff',
  'PL:country-board_support',
  'PL:country-webmaster',
  'PL:country-project_coordinator',
  'PL:country-auditor',
  'PL:country-education',
  'PL:country-activity_coordinator',
  'PL:country-event_coordinator',
  'PL:country-esncard',
  'PL:country-alumnus'
];

/** Local section role suffixes published by ESN Accounts (scoped as [SECTION-CODE]:<suffix>). */
export const SECTION_OAUTH_ROLE_SUFFIXES = [
  'section-president',
  'section-vice_president',
  'section-treasurer',
  'section-communication',
  'section-regular_board_member',
  'section-secretary',
  'section-board_support',
  'section-webmaster',
  'section-project_coordinator',
  'section-activity_coordinator',
  'section-event_coordinator',
  'section-esncard',
  'section-active_member',
  'section-alumnus'
] as const;

export interface SectionPortalConfiguration {
  enabled: boolean;
  allowedSectionRoles: string[];
  customSectionRolePatterns: string[];
}

export const DEFAULT_SECTION_PORTAL_CONFIGURATION: SectionPortalConfiguration = {
  enabled: true,
  allowedSectionRoles: ['section-president', 'section-treasurer'],
  customSectionRolePatterns: []
};

export interface BudgetPortalConfiguration {
  enabled: boolean;
  showInactiveSubBudgets: boolean;
  globalViewerRolePatterns: string[];
}

export const DEFAULT_BUDGET_PORTAL_CONFIGURATION: BudgetPortalConfiguration = {
  enabled: true,
  showInactiveSubBudgets: true,
  globalViewerRolePatterns: []
};

export interface CustomRole {
  id: string;
  name: string;
  userIds: string[];
  permissions: AppPermission[];
  extendedRolePatterns: string[];
}

export type BuiltInRole = 'ADMINISTRATOR' | 'MANAGER' | 'AUDITOR';

export interface AutomaticRoleAssignment {
  roleId: BuiltInRole | string;
  extendedRolePatterns: string[];
}

export type GuestInvitationStatus = 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED';

export interface GuestInvitation {
  id: string;
  /** SHA-256 hex digest of the secret guest login token (stored in DDB only; never returned by API) */
  tokenHash?: string;
  guestName: string;
  guestEmail: string;
  purpose: string;
  position?: string;
  positionPresetId?: string;
  allowedRequestTypes?: FinancialRequestType[];
  defaultSourceOfFunding?: string;
  defaultSourceOfFundingPresetId?: string;
  maxAmount?: number;
  instructions?: LocalizedText;
  createdAt: string;
  expiresAt: string;
  createdBy: string;
  status: GuestInvitationStatus;
  isMultiUse?: boolean;
  submittedRequestId?: string;
  submittedAt?: string;
  lastAccessedAt?: string;
  tokenRotatedAt?: string;
  lastEmailSentAt?: string;
}

/**
 * The possible options in displaying information about a user.
 */
export enum UsersOriginDisplayOptions {
  COUNTRY = 'country',
  SECTION = 'section',
  BOTH = 'both'
}

export interface LocalizedText {
  en: string;
  pl: string;
}

export interface HomeNotice {
  active: boolean;
  type: 'info' | 'warning' | 'success';
  text: LocalizedText;
}

export const DEFAULT_CSV_EXPORT_COLUMNS: CsvExportColumnConfig[] = [
  { id: 'displayId', enabled: true, category: 'METADATA', defaultHeader: { en: 'ID', pl: 'Nr wniosku' } },
  { id: 'createdAt', enabled: true, category: 'METADATA', defaultHeader: { en: 'Date Created', pl: 'Data utworzenia' } },
  { id: 'submittedAt', enabled: true, category: 'METADATA', defaultHeader: { en: 'Date Submitted', pl: 'Data złożenia' } },
  { id: 'status', enabled: true, category: 'METADATA', defaultHeader: { en: 'Status', pl: 'Status' } },
  { id: 'requestType', enabled: true, category: 'METADATA', defaultHeader: { en: 'Type', pl: 'Typ' } },
  { id: 'applicantName', enabled: true, category: 'APPLICANT', defaultHeader: { en: 'Applicant Name', pl: 'Wnioskodawca' } },
  { id: 'applicantEmail', enabled: true, category: 'APPLICANT', defaultHeader: { en: 'Applicant Email', pl: 'E-mail wnioskodawcy' } },
  { id: 'sectionOrCountry', enabled: true, category: 'APPLICANT', defaultHeader: { en: 'Section / Country', pl: 'Sekcja / Kraj' } },
  { id: 'isGuest', enabled: true, category: 'APPLICANT', defaultHeader: { en: 'Guest', pl: 'Gość' } },
  { id: 'position', enabled: true, category: 'APPLICANT', defaultHeader: { en: 'Position', pl: 'Pozycja' } },
  { id: 'sourceOfFunding', enabled: true, category: 'FINANCIAL', defaultHeader: { en: 'Funding Source', pl: 'Źródło finansowania' } },
  { id: 'grossPLN', enabled: true, category: 'FINANCIAL', defaultHeader: { en: 'PLN Gross Amount', pl: 'Kwota brutto PLN' } },
  { id: 'vatPLN', enabled: true, category: 'FINANCIAL', defaultHeader: { en: 'PLN VAT Amount', pl: 'Kwota VAT PLN' } },
  { id: 'plnIban', enabled: true, category: 'BANKING', defaultHeader: { en: 'PLN IBAN', pl: 'IBAN PLN' } },
  { id: 'plnSwift', enabled: true, category: 'BANKING', defaultHeader: { en: 'PLN SWIFT/BIC', pl: 'SWIFT/BIC PLN' } },
  { id: 'plnAccountHolder', enabled: true, category: 'BANKING', defaultHeader: { en: 'PLN Account Holder', pl: 'Właściciel konta PLN' } },
  { id: 'grossEUR', enabled: true, category: 'FINANCIAL', defaultHeader: { en: 'EUR Gross Amount', pl: 'Kwota brutto EUR' } },
  { id: 'vatEUR', enabled: true, category: 'FINANCIAL', defaultHeader: { en: 'EUR VAT Amount', pl: 'Kwota VAT EUR' } },
  { id: 'eurIban', enabled: true, category: 'BANKING', defaultHeader: { en: 'EUR IBAN', pl: 'IBAN EUR' } },
  { id: 'eurSwift', enabled: true, category: 'BANKING', defaultHeader: { en: 'EUR SWIFT/BIC', pl: 'SWIFT/BIC EUR' } },
  { id: 'eurAccountHolder', enabled: true, category: 'BANKING', defaultHeader: { en: 'EUR Account Holder', pl: 'Właściciel konta EUR' } },
  { id: 'adminRemarks', enabled: true, category: 'REMARKS', defaultHeader: { en: 'Reviewer Remarks', pl: 'Uwagi weryfikatora' } },
  // Optional columns (disabled by default)
  { id: 'currency', enabled: false, category: 'FINANCIAL', defaultHeader: { en: 'Request Currency', pl: 'Waluta wniosku' } },
  { id: 'totalGrossAmount', enabled: false, category: 'FINANCIAL', defaultHeader: { en: 'Total Gross (Original)', pl: 'Łączna kwota brutto' } },
  { id: 'totalVatAmount', enabled: false, category: 'FINANCIAL', defaultHeader: { en: 'Total VAT (Original)', pl: 'Łączna kwota VAT' } },
  { id: 'generalExplanation', enabled: false, category: 'REMARKS', defaultHeader: { en: 'Explanation / Budget', pl: 'Uzasadnienie / Kosztorys' } },
  { id: 'accountHolderAddress', enabled: false, category: 'BANKING', defaultHeader: { en: 'PLN Holder Address', pl: 'Adres właściciela konta PLN' } },
  { id: 'accountHolderAddressEUR', enabled: false, category: 'BANKING', defaultHeader: { en: 'EUR Holder Address', pl: 'Adres właściciela konta EUR' } },
  { id: 'guestPurpose', enabled: false, category: 'APPLICANT', defaultHeader: { en: 'Guest Purpose', pl: 'Cel zaproszenia gościa' } }
];

export const DEFAULT_CSV_EXPORT_SETTINGS: CsvExportSettings = {
  delimiter: ';',
  includeBom: true,
  dateFormat: 'YYYY-MM-DD',
  decimalSeparator: ',',
  booleanFormat: 'TRUE_FALSE',
  columns: DEFAULT_CSV_EXPORT_COLUMNS
};

export function cleanCsvExportSettings(raw: any): CsvExportSettings {
  if (!raw || typeof raw !== 'object') {
    return JSON.parse(JSON.stringify(DEFAULT_CSV_EXPORT_SETTINGS));
  }
  const validDelimiters: CsvDelimiter[] = [';', ',', '\t'];
  const validDateFormats: CsvDateFormat[] = ['YYYY-MM-DD', 'DD.MM.YYYY', 'DD/MM/YYYY'];
  const validDecimalSeparators: CsvDecimalSeparator[] = [',', '.'];
  const validBooleanFormats: CsvBooleanFormat[] = ['TRUE_FALSE', '1_0'];

  const delimiter: CsvDelimiter = validDelimiters.includes(raw.delimiter)
    ? raw.delimiter
    : DEFAULT_CSV_EXPORT_SETTINGS.delimiter;
  const includeBom =
    raw.includeBom !== undefined ? Boolean(raw.includeBom) : DEFAULT_CSV_EXPORT_SETTINGS.includeBom;
  const dateFormat: CsvDateFormat = validDateFormats.includes(raw.dateFormat)
    ? raw.dateFormat
    : DEFAULT_CSV_EXPORT_SETTINGS.dateFormat;
  const decimalSeparator: CsvDecimalSeparator = validDecimalSeparators.includes(raw.decimalSeparator)
    ? raw.decimalSeparator
    : DEFAULT_CSV_EXPORT_SETTINGS.decimalSeparator;
  const booleanFormat: CsvBooleanFormat = validBooleanFormats.includes(raw.booleanFormat)
    ? raw.booleanFormat
    : DEFAULT_CSV_EXPORT_SETTINGS.booleanFormat;

  const defaultColsMap = new Map(DEFAULT_CSV_EXPORT_COLUMNS.map(c => [c.id, c]));
  const seenIds = new Set<string>();
  const resolvedCols: CsvExportColumnConfig[] = [];

  if (Array.isArray(raw.columns)) {
    for (const c of raw.columns) {
      if (
        c &&
        typeof c === 'object' &&
        typeof c.id === 'string' &&
        defaultColsMap.has(c.id) &&
        !seenIds.has(c.id)
      ) {
        seenIds.add(c.id);
        const def = defaultColsMap.get(c.id)!;
        resolvedCols.push({
          id: c.id,
          enabled: Boolean(c.enabled),
          category: def.category,
          defaultHeader: { ...def.defaultHeader },
          customHeader:
            c.customHeader && typeof c.customHeader === 'object'
              ? {
                  en: typeof c.customHeader.en === 'string' ? c.customHeader.en.trim() : undefined,
                  pl: typeof c.customHeader.pl === 'string' ? c.customHeader.pl.trim() : undefined
                }
              : undefined
        });
      }
    }
  }

  for (const def of DEFAULT_CSV_EXPORT_COLUMNS) {
    if (!seenIds.has(def.id)) {
      resolvedCols.push(JSON.parse(JSON.stringify(def)));
    }
  }

  return {
    delimiter,
    includeBom,
    dateFormat,
    decimalSeparator,
    booleanFormat,
    columns: resolvedCols
  };
}

export type BankExportElixirType = '1' | '6' | '8';
export type BankExportGrouping = 'PER_DOCUMENT' | 'PER_REQUEST';

export interface BankExportSettings {
  senderAccountNumber: string;
  templateVersion: string;
  packageType: string;
  transferType: BankExportElixirType;
  grouping: BankExportGrouping;
  includeAddress: boolean;
  includeExecutionDate: boolean;
  reimbursementTitleTemplate: string;
  reimbursementMultipleTitleTemplate: string;
  invoiceToPayTitleTemplate: string;
  advanceTitleTemplate: string;
  delegationTitleTemplate: string;
  detectUnresolvedPlaceholders?: boolean;
  unresolvedPlaceholderTag?: string;
}

export const DEFAULT_BANK_EXPORT_SETTINGS: BankExportSettings = {
  senderAccountNumber: '',
  templateVersion: '4120414',
  packageType: '1',
  transferType: '1',
  grouping: 'PER_DOCUMENT',
  includeAddress: false,
  includeExecutionDate: true,
  reimbursementTitleTemplate: 'Zwrot za opłaconą fakturę numer {invoiceNumber}',
  reimbursementMultipleTitleTemplate: 'Zwrot za opłacone faktury numer {invoiceNumbers}',
  invoiceToPayTitleTemplate: 'Faktura numer {invoiceNumber}',
  advanceTitleTemplate: 'Zaliczka numer {advanceNumber}',
  delegationTitleTemplate: 'Delegacja numer {delegationNumber}',
  detectUnresolvedPlaceholders: true,
  unresolvedPlaceholderTag: 'XX'
};

export function cleanBankExportSettings(raw: any): BankExportSettings {
  if (!raw || typeof raw !== 'object') {
    return JSON.parse(JSON.stringify(DEFAULT_BANK_EXPORT_SETTINGS));
  }
  const validTransferTypes: BankExportElixirType[] = ['1', '6', '8'];
  const validGroupings: BankExportGrouping[] = ['PER_DOCUMENT', 'PER_REQUEST'];

  return {
    senderAccountNumber: typeof raw.senderAccountNumber === 'string' ? raw.senderAccountNumber.replace(/\s+/g, '') : '',
    templateVersion: typeof raw.templateVersion === 'string' && raw.templateVersion.trim() ? raw.templateVersion.trim() : DEFAULT_BANK_EXPORT_SETTINGS.templateVersion,
    packageType: typeof raw.packageType === 'string' && raw.packageType.trim() ? raw.packageType.trim() : DEFAULT_BANK_EXPORT_SETTINGS.packageType,
    transferType: validTransferTypes.includes(raw.transferType) ? raw.transferType : DEFAULT_BANK_EXPORT_SETTINGS.transferType,
    grouping: validGroupings.includes(raw.grouping) ? raw.grouping : DEFAULT_BANK_EXPORT_SETTINGS.grouping,
    includeAddress: raw.includeAddress !== undefined ? Boolean(raw.includeAddress) : DEFAULT_BANK_EXPORT_SETTINGS.includeAddress,
    includeExecutionDate: raw.includeExecutionDate !== undefined ? Boolean(raw.includeExecutionDate) : DEFAULT_BANK_EXPORT_SETTINGS.includeExecutionDate,
    reimbursementTitleTemplate: typeof raw.reimbursementTitleTemplate === 'string' && raw.reimbursementTitleTemplate.trim() ? raw.reimbursementTitleTemplate : DEFAULT_BANK_EXPORT_SETTINGS.reimbursementTitleTemplate,
    reimbursementMultipleTitleTemplate: typeof raw.reimbursementMultipleTitleTemplate === 'string' && raw.reimbursementMultipleTitleTemplate.trim() ? raw.reimbursementMultipleTitleTemplate : DEFAULT_BANK_EXPORT_SETTINGS.reimbursementMultipleTitleTemplate,
    invoiceToPayTitleTemplate: typeof raw.invoiceToPayTitleTemplate === 'string' && raw.invoiceToPayTitleTemplate.trim() ? raw.invoiceToPayTitleTemplate : DEFAULT_BANK_EXPORT_SETTINGS.invoiceToPayTitleTemplate,
    advanceTitleTemplate: typeof raw.advanceTitleTemplate === 'string' && raw.advanceTitleTemplate.trim() ? raw.advanceTitleTemplate : DEFAULT_BANK_EXPORT_SETTINGS.advanceTitleTemplate,
    delegationTitleTemplate: typeof raw.delegationTitleTemplate === 'string' && raw.delegationTitleTemplate.trim() ? raw.delegationTitleTemplate : DEFAULT_BANK_EXPORT_SETTINGS.delegationTitleTemplate,
    detectUnresolvedPlaceholders: raw.detectUnresolvedPlaceholders !== undefined ? Boolean(raw.detectUnresolvedPlaceholders) : DEFAULT_BANK_EXPORT_SETTINGS.detectUnresolvedPlaceholders,
    unresolvedPlaceholderTag: typeof raw.unresolvedPlaceholderTag === 'string' ? raw.unresolvedPlaceholderTag.trim() : DEFAULT_BANK_EXPORT_SETTINGS.unresolvedPlaceholderTag
  };
}

export const DEFAULT_CONFIGURATIONS = {
  appTitle: {
    en: 'ESN Poland Finances app',
    pl: 'ESN Poland Finances app'
  },
  appOrganisation: {
    en: 'ESN Poland Federation',
    pl: 'Związek stowarzyszeń ESN Polska'
  },
  homeWelcomeTitle: {
    en: 'Welcome to the Online Financial System',
    pl: 'Witaj w Internetowym Systemie Finansowym'
  },
  homeWelcomeSubtitle: {
    en: 'This is the Online Financial System of the ESN Poland Federation.',
    pl: 'To jest Internetowy System Finansowy Związku stowarzyszeń ESN Polska.'
  },
  homeNotice: {
    active: false,
    type: 'info' as const,
    text: {
      en: '',
      pl: ''
    }
  },
  supportEmail: '',
  appLogoURL: '',
  appLogoURLDarkMode: '',
  appLogoURLEmail: '',
  organisationLogoURL: '',
  timezone: DEFAULT_TIMEZONE,
  usersOriginDisplay: UsersOriginDisplayOptions.BOTH,
  configurationPageSectionsOrder: DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER,
  administratorsIds: [] as string[],
  managersIds: [] as string[],
  auditorsIds: [] as string[],
  customRoles: [] as CustomRole[],
  automaticRoleAssignments: [] as AutomaticRoleAssignment[],
  blockedUserIds: [] as string[],
  rulesWarningText: {
    en: 'Please, make sure you have read and understood them before submitting a request. Not complying with the defined deadlines in the rules document might cause your submission being rejected.',
    pl: 'Prosimy o zapoznanie się z zasadami przed złożeniem wniosku. Niedopełnienie terminów określonych w dokumencie może skutkować odrzuceniem wniosku.'
  },
  rulesFileURL: {
    en: '',
    pl: ''
  },
  rulesResolutionNumber: 'XX/XX',
  rulesRevisionDate: '',
  delegationSettlementSheetURL: '',
  delegationInstructionsURL: '',
  oauthRolesSpreadsheetURL:
    'https://docs.google.com/spreadsheets/d/e/2PACX-1vRdzqFX1zRyOoAZxsrAWYxEuE0xs_0hX-8Jk10yAwEeC-WE81W2orTtkYjCPH-lrBsGu_lB-bbzlaKf/pubhtml?urp=gmail_link#',
  guestAccessEnabled: true,
  guestAccessAllowedRequestTypes: ['INVOICE_REIMBURSEMENT', 'DELEGATION_SETTLEMENT'] as FinancialRequestType[],
  guestAccessDefaultExpirationDays: 14,
  guestAccessInstructions: {
    en: 'Please provide all necessary invoice attachments, travel tickets, and proof of payment. Ensure that the bank account details match the invoice or attendee name.',
    pl: 'Prosimy o dołączenie wszystkich faktur, biletów podróżnych oraz potwierdzeń płatności. Upewnij się, że dane konta bankowego są poprawne.'
  },
  guestAccessRequirePurpose: true,
  guestInvitations: [] as GuestInvitation[],
  appLocked: false,
  appLockedAt: undefined as string | undefined,
  appLockMessage: {
    en: 'The application is temporarily locked for maintenance. Please check back later.',
    pl: 'Aplikacja jest tymczasowo zablokowana z powodu prac konserwacyjnych. Prosimy spróbować później.'
  },
  oauthRoleOptions: [...OAUTH_ROLE_OPTIONS] as string[],
  forcedLanguage: 'ALL',
  numberFormatMode: 'MATCH_LANGUAGE' as NumberFormatMode,
  dateFormat: DEFAULT_DATE_FORMAT,
  maxFileUploadSizeMB: undefined as number | undefined,
  threadRequestEmails: false,
  threadRequestEmailsSubject: {
    en: 'Financial request {{requestId}}',
    pl: 'Wniosek finansowy {{requestId}}'
  },
  termsOfServiceURL: '',
  privacyPolicyURL: '',
  csvExportSettings: DEFAULT_CSV_EXPORT_SETTINGS,
  bankExportSettings: DEFAULT_BANK_EXPORT_SETTINGS,
  exportOrganisationName: {
    en: 'ESN Poland Federation',
    pl: 'Związek stowarzyszeń ESN Polska'
  },
  exportOrganisationNip: '1182229216',
  exportPdfFooterMode: 'PAGE_NUMBERS' as ExportPdfFooterMode,
  exportFooterOrganisationName: {
    en: 'ESN Poland',
    pl: 'ESN Polska'
  },
  financesPageSectionsOrder: [...DEFAULT_FINANCES_PAGE_SECTIONS_ORDER],
  requestsConfig: DEFAULT_REQUESTS_CONFIGURATIONS,
  financesConfig: DEFAULT_FINANCES_CONFIGURATIONS,
  sectionPortalConfig: DEFAULT_SECTION_PORTAL_CONFIGURATION,
  budgetPortalConfig: DEFAULT_BUDGET_PORTAL_CONFIGURATION,
  logsConfig: DEFAULT_LOGS_CONFIGURATIONS
};

/**
 * Resolves both English and Polish application titles independently of `forcedLanguage`.
 */
export function resolveLocalizedAppTitles(cfg?: { appTitle?: any } | null): { en: string; pl: string } {
  const raw = cfg?.appTitle;
  const fallbackEn = DEFAULT_CONFIGURATIONS.appTitle.en;
  const fallbackPl = DEFAULT_CONFIGURATIONS.appTitle.pl;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return {
      en: trimmed || fallbackEn,
      pl: trimmed || fallbackPl
    };
  }
  const enVal = typeof raw?.en === 'string' ? raw.en.trim() : '';
  const plVal = typeof raw?.pl === 'string' ? raw.pl.trim() : '';
  return {
    en: enVal || plVal || fallbackEn,
    pl: plVal || enVal || fallbackPl
  };
}

/**
 * The platform's configurations.
 */
export class Configurations extends Resource {
  static PK = '1';
  PK = Configurations.PK;

  /** The IDs of the platform's administrators. */
  administratorsIds: string[];
  /** The IDs of the platform's managers. */
  managersIds: string[];
  /** The IDs of the platform's auditors. */
  auditorsIds: string[];
  /** Configured custom roles with arbitrary permissions. */
  customRoles: CustomRole[];
  /** Automatic role assignments matched against ESN Accounts OAuth extended roles. */
  automaticRoleAssignments: AutomaticRoleAssignment[];
  /** Blocked/suspended user IDs who are prevented from logging in or submitting requests. */
  blockedUserIds: string[];

  /** The name/title of the platform in supported languages. */
  appTitle: LocalizedText;
  /** The organisation name in supported languages. */
  appOrganisation: LocalizedText;
  /** Home page welcome title in supported languages. */
  homeWelcomeTitle: LocalizedText;
  /** Home page welcome subtitle in supported languages. */
  homeWelcomeSubtitle: LocalizedText;
  /** Home page announcement notice banner. */
  homeNotice: HomeNotice;
  /** Contact email for support. */
  supportEmail: string;
  /** The logo of the platform in light mode (CDN URL). */
  appLogoURL: string;
  /** The logo of the platform in dark mode (CDN URL). */
  appLogoURLDarkMode: string;
  /** Rasterized PNG companion logo used for email clients when appLogoURL is SVG (CDN URL). */
  appLogoURLEmail: string;
  /** The logo of the organisation used across exported documents (CDN URL). */
  organisationLogoURL: string;
  /** The timezone to use for dates and deadlines. */
  timezone: string;
  /** Origin information to show when presenting users. */
  usersOriginDisplay: UsersOriginDisplayOptions;
  /** Order of configuration subtabs. */
  configurationPageSectionsOrder: ConfigurationPageSection[];
  /** Order of finances subtabs in /t/finances. */
  financesPageSectionsOrder: FinancesPageSection[];
  /** Dedicated settings for requests module. */
  requestsConfig: RequestsModuleConfigurations;
  /** Dedicated settings for finances module. */
  financesConfig: FinancialModuleConfigurations;
  /** Settings controlling read-only access to the My Section portal tab. */
  sectionPortalConfig: SectionPortalConfiguration;
  /** Settings controlling read-only access to the My Budget portal tab. */
  budgetPortalConfig: BudgetPortalConfiguration;
  /** Settings controlling audit/security/system log retention periods (days). */
  logsConfig: LogsModuleConfigurations;
  /** Last update timestamp (ISO string), used for optimistic concurrency control. */
  updatedAt?: string;

  /** Rules warning notice text in supported languages. */
  rulesWarningText: LocalizedText;
  /** Rules document URLs in supported languages (English and Polish). */
  rulesFileURL: LocalizedText;
  /** Delegation settlement blank template sheet URL to download (XLSX). */
  delegationSettlementSheetURL: string;
  /** Delegation instructions guide URL to download or view (e.g. PDF or wiki). */
  delegationInstructionsURL: string;
  /** External ESN Accounts OAuth roles permissions spreadsheet URL. */
  oauthRolesSpreadsheetURL: string;
  /** Resolution number governing this rules revision (e.g. "XX/XX" or "04/2026"). */
  /** Rules resolution number. */
  rulesResolutionNumber: string;
  /** Date of the rules revision (YYYY-MM-DD). */
  rulesRevisionDate: string;

  /** Master switch for guest reimbursements without ESN Accounts. */
  guestAccessEnabled: boolean;
  /** Allowed request types for guests. */
  guestAccessAllowedRequestTypes: FinancialRequestType[];
  /** Default expiration days for generated guest links. */
  guestAccessDefaultExpirationDays: number;
  /** Localized instructions shown to guests. */
  guestAccessInstructions: LocalizedText;
  /** Whether purpose is required when creating an invite. */
  guestAccessRequirePurpose: boolean;
  /** Active and historical guest invitations. */
  guestInvitations: GuestInvitation[];

  /** Master switch to temporarily lock the application and disable logins. */
  appLocked: boolean;
  /** ISO timestamp when the application was locked. */
  appLockedAt?: string;
  /** Message displayed on the sign-in page when the application is locked. */
  appLockMessage: LocalizedText;
  /** Configured ESN Accounts OAuth role options offered as checkboxes in modals. */
  oauthRoleOptions: string[];
  /** When set to a specific language code ('en', 'pl', etc.), forces that language everywhere and disables multi-language switches. 'ALL' enables all supported languages. */
  forcedLanguage: string;
  /** Whether number formatting corresponds to selected language ('MATCH_LANGUAGE') or is forced to Polish ('pl') or English ('en'). */
  numberFormatMode: NumberFormatMode;
  /** Global date display format across the platform ('DD.MM.YYYY', 'YYYY-MM-DD', or 'DD/MM/YYYY'). Default is 'DD.MM.YYYY'. */
  dateFormat: DateFormatOption;
  /** Maximum attachment upload size in MB (falls back to environment.idea.app.maxFileUploadSizeMB when unset). */
  maxFileUploadSizeMB?: number;
  /** Whether financial request email notifications are grouped into a single unified thread. */
  threadRequestEmails: boolean;
  /** Configured unified email subject for financial requests in supported languages. */
  threadRequestEmailsSubject: LocalizedText;
  /** Terms of Service document PDF / web URL. */
  termsOfServiceURL: string;
  /** Privacy Policy document PDF / web URL. */
  privacyPolicyURL: string;
  /** Configured CSV export settings including delimiter, encoding BOM, date format, and column customizations. */
  csvExportSettings: CsvExportSettings;
  /** Configured bank transfer export settings (.txt / Erste Bank Polska format). */
  bankExportSettings: BankExportSettings;
  /** Full legal organisation name printed on document exports (EN / PL). */
  exportOrganisationName: LocalizedText;
  /** Polish NIP printed on document exports (normalized 10 digits). */
  exportOrganisationNip: string;
  /** Right PDF footer mode ('PAGE_NUMBERS' default, or 'ORGANISATION_NAME' everywhere). */
  exportPdfFooterMode: ExportPdfFooterMode;
  /** Optional organisation label shown in the right PDF footer when PAGE_NUMBERS is unsupported or disabled. */
  exportFooterOrganisationName: LocalizedText;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.updatedAt = this.clean(x.updatedAt, String);
    const normalizeHandle = (id: string) => String(id || '').replace(/^@+/, '').trim().toLowerCase();
    const dedupeList = (arr: any[]) => Array.from(new Set(this.cleanArray(arr, String).map(normalizeHandle).filter(Boolean)));
    this.administratorsIds = dedupeList(x.administratorsIds);
    this.managersIds = dedupeList(x.managersIds);
    this.auditorsIds = dedupeList(x.auditorsIds);
    this.customRoles = this.cleanArray(x.customRoles, Object).map((role: any) => ({
      id: this.clean(role.id, String),
      name: this.clean(role.name, String),
      userIds: dedupeList(role.userIds),
      permissions: Array.from(
        new Set(
          this.cleanArray(role.permissions, String).map(permission =>
            normalizeLegacyFinancePermission(permission)
          )
        )
      ) as AppPermission[],
      extendedRolePatterns: this.cleanArray(role.extendedRolePatterns, String)
    }));
    this.automaticRoleAssignments = this.cleanArray(x.automaticRoleAssignments, Object).map((assignment: any) => ({
      roleId: this.clean(assignment.roleId, String),
      extendedRolePatterns: this.cleanArray(assignment.extendedRolePatterns, String)
    }));
    this.blockedUserIds = dedupeList(x.blockedUserIds);

    this.appTitle = this.parseLocalizedText(x.appTitle, DEFAULT_CONFIGURATIONS.appTitle);
    this.appOrganisation = this.parseLocalizedText(x.appOrganisation, DEFAULT_CONFIGURATIONS.appOrganisation);
    this.homeWelcomeTitle = this.parseLocalizedText(x.homeWelcomeTitle, DEFAULT_CONFIGURATIONS.homeWelcomeTitle);
    this.homeWelcomeSubtitle = this.parseLocalizedText(x.homeWelcomeSubtitle, DEFAULT_CONFIGURATIONS.homeWelcomeSubtitle);

    const defaultNotice = DEFAULT_CONFIGURATIONS.homeNotice;
    const noticeType = ['info', 'warning', 'success'].includes(x.homeNotice?.type) ? x.homeNotice.type : 'info';
    this.homeNotice = {
      active:
        x.homeNotice?.active !== undefined
          ? Boolean(x.homeNotice.active)
          : defaultNotice.active,
      type: noticeType,
      text: {
        en: this.clean(x.homeNotice?.text?.en, String, defaultNotice.text.en),
        pl: this.clean(x.homeNotice?.text?.pl, String, defaultNotice.text.pl)
      }
    };

    this.supportEmail = this.clean(x.supportEmail, String, DEFAULT_CONFIGURATIONS.supportEmail);
    this.appLogoURL = this.clean(x.appLogoURL, String);
    this.appLogoURLDarkMode = this.clean(x.appLogoURLDarkMode, String);
    this.appLogoURLEmail = this.clean(x.appLogoURLEmail, String);
    this.organisationLogoURL = this.clean(x.organisationLogoURL, String);
    this.timezone = this.clean(x.timezone, String, DEFAULT_TIMEZONE);
    this.usersOriginDisplay = this.clean(
      x.usersOriginDisplay,
      String,
      DEFAULT_CONFIGURATIONS.usersOriginDisplay || UsersOriginDisplayOptions.BOTH
    );

    const configuredSections = this.cleanArray(x.configurationPageSectionsOrder, String) as ConfigurationPageSection[];
    let resolvedSections = [
      ...configuredSections.filter((section, index) =>
        DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER.includes(section) && configuredSections.indexOf(section) === index
      )
    ];
    if (resolvedSections.length > 0 && !resolvedSections.includes('ROLES')) {
      const usersIdx = resolvedSections.indexOf('USERS');
      if (usersIdx !== -1) {
        resolvedSections.splice(usersIdx + 1, 0, 'ROLES');
      } else {
        resolvedSections.push('ROLES');
      }
    }
    if (resolvedSections.length > 0 && !resolvedSections.includes('RESOURCES')) {
      const rolesIdx = resolvedSections.indexOf('ROLES');
      const usersIdx = resolvedSections.indexOf('USERS');
      if (rolesIdx !== -1) {
        resolvedSections.splice(rolesIdx + 1, 0, 'RESOURCES');
      } else if (usersIdx !== -1) {
        resolvedSections.splice(usersIdx + 1, 0, 'RESOURCES');
      } else {
        resolvedSections.push('RESOURCES');
      }
    }
    if (resolvedSections.length > 0 && !resolvedSections.includes('EXPORTS')) {
      const optionsIdx = resolvedSections.indexOf('OPTIONS');
      if (optionsIdx !== -1) {
        resolvedSections.splice(optionsIdx, 0, 'EXPORTS');
      } else {
        resolvedSections.push('EXPORTS');
      }
    }
    if (resolvedSections.length > 0 && !resolvedSections.includes('REQUESTS')) {
      const financesIdx = resolvedSections.indexOf('FINANCES');
      const exportsIdx = resolvedSections.indexOf('EXPORTS');
      if (financesIdx !== -1) {
        resolvedSections.splice(financesIdx, 0, 'REQUESTS');
      } else if (exportsIdx !== -1) {
        resolvedSections.splice(exportsIdx + 1, 0, 'REQUESTS');
      } else {
        resolvedSections.push('REQUESTS');
      }
    }
    if (resolvedSections.length > 0 && !resolvedSections.includes('SECTION_PORTAL')) {
      const financesIdx = resolvedSections.indexOf('FINANCES');
      if (financesIdx !== -1) {
        resolvedSections.splice(financesIdx + 1, 0, 'SECTION_PORTAL');
      } else {
        resolvedSections.push('SECTION_PORTAL');
      }
    }
    if (resolvedSections.length > 0 && !resolvedSections.includes('BUDGET_PORTAL')) {
      const sectionPortalIdx = resolvedSections.indexOf('SECTION_PORTAL');
      if (sectionPortalIdx !== -1) {
        resolvedSections.splice(sectionPortalIdx + 1, 0, 'BUDGET_PORTAL');
      } else {
        resolvedSections.push('BUDGET_PORTAL');
      }
    }
    for (const section of DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER) {
      if (!resolvedSections.includes(section)) {
        resolvedSections.push(section);
      }
    }
    this.configurationPageSectionsOrder = resolvedSections.length ? resolvedSections : [...DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER];

    const configuredFinancesSections = this.cleanArray(x.financesPageSectionsOrder, String).map(section =>
      section === 'MEETINGS' ? 'SUB_BUDGETS' : section === 'CODE_LINKS' ? 'LINKS' : section
    ) as FinancesPageSection[];
    let resolvedFinances = [
      ...configuredFinancesSections.filter((section, index) =>
        DEFAULT_FINANCES_PAGE_SECTIONS_ORDER.includes(section) && configuredFinancesSections.indexOf(section) === index
      )
    ];
    for (const section of DEFAULT_FINANCES_PAGE_SECTIONS_ORDER) {
      if (!resolvedFinances.includes(section)) {
        resolvedFinances.push(section);
      }
    }
    this.financesPageSectionsOrder = resolvedFinances.length ? resolvedFinances : [...DEFAULT_FINANCES_PAGE_SECTIONS_ORDER];

    this.requestsConfig = {
      maxDocumentsPerRequest: this.clean(
        x.requestsConfig?.maxDocumentsPerRequest,
        Number,
        DEFAULT_REQUESTS_CONFIGURATIONS.maxDocumentsPerRequest
      ),
      maxFinancialAmount: this.clean(
        x.requestsConfig?.maxFinancialAmount,
        Number,
        DEFAULT_REQUESTS_CONFIGURATIONS.maxFinancialAmount
      )
    };
    if (Array.isArray(x.requestsConfig?.positionPresets)) {
      this.requestsConfig.positionPresets = x.requestsConfig.positionPresets.map((item: any) =>
        cleanFieldPresetOption(item, { allowPositionPresetIds: false })
      );
    }
    if (Array.isArray(x.requestsConfig?.sourceOfFundingPresets)) {
      this.requestsConfig.sourceOfFundingPresets = x.requestsConfig.sourceOfFundingPresets.map((item: any) =>
        cleanFieldPresetOption(item, { allowPositionPresetIds: true })
      );
    }
    if (Array.isArray(x.requestsConfig?.availablePositionPresets)) {
      this.requestsConfig.availablePositionPresets = dedupeFieldPresetEntries(
        x.requestsConfig.availablePositionPresets
      );
    }
    if (Array.isArray(x.requestsConfig?.availableSourceOfFundingPresets)) {
      this.requestsConfig.availableSourceOfFundingPresets = dedupeFieldPresetEntries(
        x.requestsConfig.availableSourceOfFundingPresets
      );
    }
    if (Array.isArray(x.requestsConfig?.guestInvitePositionPresets)) {
      this.requestsConfig.guestInvitePositionPresets = dedupeFieldPresetEntries(
        x.requestsConfig.guestInvitePositionPresets
      );
    }
    if (Array.isArray(x.requestsConfig?.guestInviteSourceOfFundingPresets)) {
      this.requestsConfig.guestInviteSourceOfFundingPresets = dedupeFieldPresetEntries(
        x.requestsConfig.guestInviteSourceOfFundingPresets
      );
    }
    if (Array.isArray(x.requestsConfig?.allPositionPresetLabels)) {
      this.requestsConfig.allPositionPresetLabels = dedupeFieldPresetEntries(
        x.requestsConfig.allPositionPresetLabels
      );
    }
    if (Array.isArray(x.requestsConfig?.allSourceOfFundingPresetLabels)) {
      this.requestsConfig.allSourceOfFundingPresetLabels = dedupeFieldPresetEntries(
        x.requestsConfig.allSourceOfFundingPresetLabels
      );
    }

    this.financesConfig = {
      budgetExecutionCalculationMode: x.financesConfig?.budgetExecutionCalculationMode === 'GROSS' ? 'GROSS' : 'NET',
      numberDisplayFormat: x.financesConfig?.numberDisplayFormat === 'ACCOUNTING' ? 'ACCOUNTING' : 'STANDARD',
      defaultDiemsBudgetLineCode: this.clean(x.financesConfig?.defaultDiemsBudgetLineCode, String, ''),
      firstYear: this.clean(x.financesConfig?.firstYear, Number, DEFAULT_FINANCES_CONFIGURATIONS.firstYear || new Date().getFullYear()),
      csvImportScheme: this.clean(x.financesConfig?.csvImportScheme, String, DEFAULT_FINANCES_CONFIGURATIONS.csvImportScheme || 'ERSTE_BANK_POLSKA') || 'ERSTE_BANK_POLSKA',
      bankAccounts: x.financesConfig?.bankAccounts ? {
        primaryPlnIban: this.clean(x.financesConfig.bankAccounts.primaryPlnIban, String, ''),
        primaryEurIban: this.clean(x.financesConfig.bankAccounts.primaryEurIban, String, ''),
        swiftBic: this.clean(x.financesConfig.bankAccounts.swiftBic, String, '')
      } : undefined,
      budgetOrganisationName: {
        en: this.clean(x.financesConfig?.budgetOrganisationName?.en, String, 'ESN Poland'),
        pl: this.clean(x.financesConfig?.budgetOrganisationName?.pl, String, 'ESN Polska')
      },
      defaultDocumentEntityName: this.clean(x.financesConfig?.defaultDocumentEntityName, String, '').trim(),
      defaultDocumentEntityNip: normalizeNip(this.clean(x.financesConfig?.defaultDocumentEntityNip, String, '')) ||
        this.clean(x.financesConfig?.defaultDocumentEntityNip, String, '').trim(),
      hideAndProtectDefaultDocumentEntity:
        x.financesConfig?.hideAndProtectDefaultDocumentEntity !== undefined
          ? Boolean(x.financesConfig.hideAndProtectDefaultDocumentEntity)
          : true,
      overdueReminderGraceDays: (() => {
        const raw = Number(x.financesConfig?.overdueReminderGraceDays);
        return Number.isFinite(raw) && raw >= 0
          ? Math.floor(raw)
          : DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
      })(),
      overdueReminderTemplate:
        typeof x.financesConfig?.overdueReminderTemplate === 'string' &&
        x.financesConfig.overdueReminderTemplate.trim().length > 0
          ? x.financesConfig.overdueReminderTemplate
          : DEFAULT_OVERDUE_REMINDER_TEMPLATE,
      overdueReminderSnippets: normalizeOverdueReminderSnippets(
        x.financesConfig?.overdueReminderSnippets
      ),
      cashDeskPettyCashLimitPln: (() => {
        const raw = Number(x.financesConfig?.cashDeskPettyCashLimitPln);
        if (!Number.isFinite(raw)) {
          return DEFAULT_FINANCES_CONFIGURATIONS.cashDeskPettyCashLimitPln ?? 1000;
        }
        return raw >= 0 ? Math.round(raw * 100) / 100 : 1000;
      })(),
      ksefConfig: x.financesConfig?.ksefConfig
        ? cleanKsefModuleConfiguration(x.financesConfig.ksefConfig)
        : undefined,
      closedYears: this.parseClosedYears(x.financesConfig?.closedYears)
    };

    this.sectionPortalConfig = {
      enabled:
        x.sectionPortalConfig?.enabled !== undefined
          ? Boolean(x.sectionPortalConfig.enabled)
          : DEFAULT_SECTION_PORTAL_CONFIGURATION.enabled,
      allowedSectionRoles: Array.from(
        new Set(
          (x.sectionPortalConfig?.allowedSectionRoles !== undefined
            ? this.cleanArray(x.sectionPortalConfig.allowedSectionRoles, String)
            : DEFAULT_SECTION_PORTAL_CONFIGURATION.allowedSectionRoles
          )
            .map(r => String(r || '').trim().toLowerCase())
            .filter(Boolean)
        )
      ),
      customSectionRolePatterns: Array.from(
        new Set(
          this.cleanArray(x.sectionPortalConfig?.customSectionRolePatterns, String)
            .map(p => String(p || '').trim())
            .filter(Boolean)
        )
      )
    };

    this.budgetPortalConfig = {
      enabled:
        x.budgetPortalConfig?.enabled !== undefined
          ? Boolean(x.budgetPortalConfig.enabled)
          : DEFAULT_BUDGET_PORTAL_CONFIGURATION.enabled,
      showInactiveSubBudgets:
        x.budgetPortalConfig?.showInactiveSubBudgets !== undefined
          ? Boolean(x.budgetPortalConfig.showInactiveSubBudgets)
          : DEFAULT_BUDGET_PORTAL_CONFIGURATION.showInactiveSubBudgets,
      globalViewerRolePatterns: Array.from(
        new Set(
          (x.budgetPortalConfig?.globalViewerRolePatterns !== undefined
            ? this.cleanArray(x.budgetPortalConfig.globalViewerRolePatterns, String)
            : DEFAULT_BUDGET_PORTAL_CONFIGURATION.globalViewerRolePatterns
          )
            .map(p => String(p || '').trim())
            .filter(Boolean)
        )
      )
    };

    this.logsConfig = normalizeLogsConfig(x.logsConfig);

    this.rulesWarningText = this.parseLocalizedText(x.rulesWarningText, DEFAULT_CONFIGURATIONS.rulesWarningText);

    const defaultRulesFileURL = DEFAULT_CONFIGURATIONS.rulesFileURL;
    if (typeof x.rulesFileURL === 'string') {
      this.rulesFileURL = { en: x.rulesFileURL, pl: x.rulesFileURL };
    } else if (x.rulesFileURL && typeof x.rulesFileURL === 'object') {
      this.rulesFileURL = {
        en: typeof x.rulesFileURL.en === 'string' ? x.rulesFileURL.en : (defaultRulesFileURL?.en || ''),
        pl: typeof x.rulesFileURL.pl === 'string' ? x.rulesFileURL.pl : (defaultRulesFileURL?.pl || '')
      };
    } else {
      this.rulesFileURL = {
        en: defaultRulesFileURL?.en || '',
        pl: defaultRulesFileURL?.pl || ''
      };
    }
    this.delegationSettlementSheetURL = this.clean(
      x.delegationSettlementSheetURL,
      String,
      DEFAULT_CONFIGURATIONS.delegationSettlementSheetURL
    );
    this.delegationInstructionsURL = this.clean(
      x.delegationInstructionsURL,
      String,
      DEFAULT_CONFIGURATIONS.delegationInstructionsURL
    );
    const rawOAuthSheetUrl = this.clean(x.oauthRolesSpreadsheetURL, String, '')?.trim() || '';
    this.oauthRolesSpreadsheetURL =
      rawOAuthSheetUrl && /^https?:\/\//i.test(rawOAuthSheetUrl)
        ? rawOAuthSheetUrl
        : DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL;
    this.rulesResolutionNumber = this.clean(
      x.rulesResolutionNumber || (typeof x.rulesRevisionNotice === 'object' ? x.rulesRevisionNotice?.pl || x.rulesRevisionNotice?.en : x.rulesRevisionNotice),
      String,
      DEFAULT_CONFIGURATIONS.rulesResolutionNumber
    );
    this.rulesRevisionDate = this.clean(x.rulesRevisionDate, String, DEFAULT_CONFIGURATIONS.rulesRevisionDate);

    this.guestAccessEnabled =
      x.guestAccessEnabled !== undefined
        ? Boolean(x.guestAccessEnabled)
        : DEFAULT_CONFIGURATIONS.guestAccessEnabled;
    this.guestAccessAllowedRequestTypes = this.cleanArray(
      x.guestAccessAllowedRequestTypes,
      String,
      DEFAULT_CONFIGURATIONS.guestAccessAllowedRequestTypes
    ) as FinancialRequestType[];
    this.guestAccessDefaultExpirationDays = this.clean(
      x.guestAccessDefaultExpirationDays,
      Number,
      DEFAULT_CONFIGURATIONS.guestAccessDefaultExpirationDays
    );
    this.guestAccessInstructions = this.parseLocalizedText(
      x.guestAccessInstructions,
      DEFAULT_CONFIGURATIONS.guestAccessInstructions
    );
    this.guestAccessRequirePurpose =
      x.guestAccessRequirePurpose !== undefined
        ? Boolean(x.guestAccessRequirePurpose)
        : DEFAULT_CONFIGURATIONS.guestAccessRequirePurpose;
    this.guestInvitations = this.cleanArray(x.guestInvitations, Object).map((inv: any) => ({
      id: this.clean(inv.id, String),
      tokenHash: this.clean(inv.tokenHash, String) || undefined,
      guestName: this.clean(inv.guestName, String),
      guestEmail: this.clean(inv.guestEmail, String),
      purpose: this.clean(inv.purpose, String),
      position: this.clean(inv.position, String)?.trim().slice(0, FIELD_PRESET_LABEL_MAX_LENGTH) || undefined,
      positionPresetId: this.clean(inv.positionPresetId, String)?.trim().slice(0, 100) || undefined,
      allowedRequestTypes: this.cleanArray(inv.allowedRequestTypes, String) as FinancialRequestType[],
      defaultSourceOfFunding:
        this.clean(inv.defaultSourceOfFunding, String)?.trim().slice(0, FIELD_PRESET_LABEL_MAX_LENGTH) || undefined,
      defaultSourceOfFundingPresetId: this.clean(inv.defaultSourceOfFundingPresetId, String)?.trim().slice(0, 100) || undefined,
      maxAmount:
        inv.maxAmount !== undefined && inv.maxAmount !== null && inv.maxAmount !== ''
          ? Number(inv.maxAmount)
          : undefined,
      instructions: inv.instructions
        ? {
            en: this.clean(inv.instructions.en, String),
            pl: this.clean(inv.instructions.pl, String)
          }
        : undefined,
      createdAt: this.clean(inv.createdAt, String),
      expiresAt: this.clean(inv.expiresAt, String),
      createdBy: this.clean(inv.createdBy, String),
      status: (['ACTIVE', 'USED', 'EXPIRED', 'REVOKED'].includes(inv.status) ? inv.status : 'ACTIVE') as GuestInvitationStatus,
      isMultiUse: inv.isMultiUse !== undefined ? Boolean(inv.isMultiUse) : false,
      submittedRequestId: this.clean(inv.submittedRequestId, String),
      submittedAt: this.clean(inv.submittedAt, String),
      lastAccessedAt: this.clean(inv.lastAccessedAt, String),
      tokenRotatedAt: this.clean(inv.tokenRotatedAt, String) || undefined,
      lastEmailSentAt: this.clean(inv.lastEmailSentAt, String) || undefined
    }));

    this.appLocked =
      x.appLocked !== undefined
        ? Boolean(x.appLocked)
        : DEFAULT_CONFIGURATIONS.appLocked;
    this.appLockedAt = this.clean(x.appLockedAt, String);
    this.appLockMessage = this.parseLocalizedText(x.appLockMessage, DEFAULT_CONFIGURATIONS.appLockMessage);
    this.oauthRoleOptions = this.cleanArray(
      x.oauthRoleOptions,
      String,
      DEFAULT_CONFIGURATIONS.oauthRoleOptions
    );
    this.forcedLanguage = this.clean(x.forcedLanguage, String, DEFAULT_CONFIGURATIONS.forcedLanguage);
    const validNumberFormatModes: NumberFormatMode[] = ['MATCH_LANGUAGE', 'pl', 'en'];
    this.numberFormatMode = validNumberFormatModes.includes(x.numberFormatMode)
      ? x.numberFormatMode
      : DEFAULT_CONFIGURATIONS.numberFormatMode;
    const validDateFormats: DateFormatOption[] = ['DD.MM.YYYY', 'YYYY-MM-DD', 'DD/MM/YYYY'];
    this.dateFormat = validDateFormats.includes(x.dateFormat)
      ? x.dateFormat
      : DEFAULT_DATE_FORMAT;
    this.maxFileUploadSizeMB =
      x.maxFileUploadSizeMB !== undefined && x.maxFileUploadSizeMB !== null && x.maxFileUploadSizeMB !== ''
        ? Math.floor(Number(x.maxFileUploadSizeMB))
        : undefined;
    this.threadRequestEmails =
      x.threadRequestEmails !== undefined
        ? Boolean(x.threadRequestEmails)
        : DEFAULT_CONFIGURATIONS.threadRequestEmails;
    this.threadRequestEmailsSubject = this.parseLocalizedText(
      x.threadRequestEmailsSubject,
      DEFAULT_CONFIGURATIONS.threadRequestEmailsSubject
    );
    this.termsOfServiceURL = this.clean(
      x.termsOfServiceURL,
      String,
      DEFAULT_CONFIGURATIONS.termsOfServiceURL
    );
    this.privacyPolicyURL = this.clean(
      x.privacyPolicyURL,
      String,
      DEFAULT_CONFIGURATIONS.privacyPolicyURL
    );
    this.csvExportSettings = cleanCsvExportSettings(x.csvExportSettings);
    this.bankExportSettings = cleanBankExportSettings(x.bankExportSettings);
    this.exportOrganisationName = this.parseStrictOptionalLocalizedText(
      x.exportOrganisationName,
      DEFAULT_CONFIGURATIONS.exportOrganisationName
    );
    if (x.exportOrganisationNip === undefined || x.exportOrganisationNip === null) {
      this.exportOrganisationNip = DEFAULT_CONFIGURATIONS.exportOrganisationNip;
    } else {
      const rawExportNip = String(x.exportOrganisationNip).trim();
      this.exportOrganisationNip = rawExportNip ? (normalizeNip(rawExportNip) || rawExportNip) : '';
    }
    this.exportPdfFooterMode =
      x.exportPdfFooterMode === 'ORGANISATION_NAME' ? 'ORGANISATION_NAME' : 'PAGE_NUMBERS';
    this.exportFooterOrganisationName = this.parseStrictOptionalLocalizedText(
      x.exportFooterOrganisationName,
      DEFAULT_CONFIGURATIONS.exportFooterOrganisationName
    );
  }

  getTermsOfServiceURL(): string {
    return this.termsOfServiceURL || '';
  }

  getPrivacyPolicyURL(): string {
    return this.privacyPolicyURL || '';
  }

  hasTermsOfService(): boolean {
    return !!(this.termsOfServiceURL && this.termsOfServiceURL.trim().length > 0);
  }

  hasPrivacyPolicy(): boolean {
    return !!(this.privacyPolicyURL && this.privacyPolicyURL.trim().length > 0);
  }

  hasAnyLegalDocument(): boolean {
    return this.hasTermsOfService() || this.hasPrivacyPolicy();
  }

  private parseLocalizedText(raw: any, fallback?: LocalizedText): LocalizedText {
    if (typeof raw === 'string') {
      return { en: raw, pl: raw };
    }
    return {
      en: this.clean(raw?.en, String, fallback?.en ?? ''),
      pl: this.clean(raw?.pl, String, fallback?.pl ?? '')
    };
  }

  /**
   * Preserves intentionally cleared empty strings `''` while applying defaults only when keys are missing.
   */
  private parseStrictOptionalLocalizedText(raw: any, fallback: LocalizedText): LocalizedText {
    if (raw === undefined || raw === null) {
      return { en: fallback.en, pl: fallback.pl };
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return { en: trimmed, pl: trimmed };
    }
    return {
      en: typeof raw?.en === 'string' ? raw.en.trim() : fallback.en,
      pl: typeof raw?.pl === 'string' ? raw.pl.trim() : fallback.pl
    };
  }

  private resolveLocalized(
    value: any,
    lang: string = 'en',
    options?: { defaultValue?: string; crossLangFallback?: boolean }
  ): string {
    const effectiveLang = this.forcedLanguage && this.forcedLanguage !== 'ALL' ? this.forcedLanguage : lang;
    if (typeof value === 'string') return value;
    if (options?.crossLangFallback) {
      const alt = effectiveLang === 'en' ? value?.pl : value?.en;
      return value?.[effectiveLang] || alt || value?.pl || value?.en || options?.defaultValue || '';
    }
    return value?.[effectiveLang] || value?.en || value?.pl || options?.defaultValue || '';
  }

  getThreadRequestEmailsSubject(lang: string = 'en'): string {
    const effectiveLang = this.forcedLanguage && this.forcedLanguage !== 'ALL' ? this.forcedLanguage : lang;
    const defaultSubject =
      effectiveLang === 'en' ? 'Financial request {{requestId}}' : 'Wniosek finansowy {{requestId}}';
    return this.resolveLocalized(this.threadRequestEmailsSubject, lang, { defaultValue: defaultSubject });
  }

  getAppTitle(lang: string = 'en'): string {
    return this.resolveLocalized(this.appTitle, lang);
  }

  getAppOrganisation(lang: string = 'en'): string {
    return this.resolveLocalized(this.appOrganisation, lang);
  }

  getBudgetOrganisation(lang: string = 'en'): string {
    const effectiveLang = this.forcedLanguage && this.forcedLanguage !== 'ALL' ? this.forcedLanguage : lang;
    const resolved = this.resolveLocalized(this.financesConfig?.budgetOrganisationName, lang).trim();
    return resolved || (effectiveLang === 'pl' ? 'ESN Polska' : 'ESN Poland');
  }

  getOrganisationLogo(): string {
    return this.organisationLogoURL || '';
  }

  getExportOrganisation(lang: string = 'en'): string {
    const effectiveLang = this.forcedLanguage && this.forcedLanguage !== 'ALL' ? this.forcedLanguage : lang;
    const targetLang = String(effectiveLang || 'en').toLowerCase().startsWith('pl') ? 'pl' : 'en';
    const raw = (this.exportOrganisationName as any)?.[targetLang];
    return typeof raw === 'string' ? raw.trim() : '';
  }

  getExportPdfFooterMode(): ExportPdfFooterMode {
    return this.exportPdfFooterMode === 'ORGANISATION_NAME' ? 'ORGANISATION_NAME' : 'PAGE_NUMBERS';
  }

  getExportFooterOrganisation(lang: string = 'en'): string {
    const effectiveLang = this.forcedLanguage && this.forcedLanguage !== 'ALL' ? this.forcedLanguage : lang;
    const targetLang = String(effectiveLang || 'en').toLowerCase().startsWith('pl') ? 'pl' : 'en';
    const raw = (this.exportFooterOrganisationName as any)?.[targetLang];
    return typeof raw === 'string' ? raw.trim() : '';
  }

  getMissingDocumentExportFields(lang: string = 'en'): Array<'NAME' | 'NIP'> {
    const missing: Array<'NAME' | 'NIP'> = [];
    if (!this.getExportOrganisation(lang)) {
      missing.push('NAME');
    }
    if (!this.exportOrganisationNip || !isValidPolishNip(this.exportOrganisationNip)) {
      missing.push('NIP');
    }
    return missing;
  }

  hasCompleteDocumentExportSettings(lang: string = 'en'): boolean {
    return this.getMissingDocumentExportFields(lang).length === 0;
  }

  getExportOrganisationWithNip(lang: string = 'en'): string {
    if (this.getMissingDocumentExportFields(lang).length > 0) {
      return '';
    }
    return `${this.getExportOrganisation(lang)} (NIP: ${formatNip(this.exportOrganisationNip)})`;
  }

  getRulesWarningText(lang: string = 'en'): string {
    return this.resolveLocalized(this.rulesWarningText, lang);
  }

  getRulesFileURL(lang: string = 'en'): string {
    return this.resolveLocalized(this.rulesFileURL, lang, { crossLangFallback: true });
  }

  getHomeWelcomeTitle(lang: string = 'en'): string {
    return this.resolveLocalized(this.homeWelcomeTitle, lang);
  }

  getHomeWelcomeSubtitle(lang: string = 'en'): string {
    return this.resolveLocalized(this.homeWelcomeSubtitle, lang);
  }

  getHomeNoticeText(lang: string = 'en'): string {
    return this.resolveLocalized(this.homeNotice?.text, lang);
  }

  isHomeNoticeActive(): boolean {
    return !!this.homeNotice?.active && !!(this.homeNotice?.text?.en?.trim() || this.homeNotice?.text?.pl?.trim());
  }

  getAppLockMessage(lang: string = 'en'): string {
    return this.resolveLocalized(this.appLockMessage, lang);
  }

  getOAuthRoleOptions(): string[] {
    return (this.oauthRoleOptions && this.oauthRoleOptions.length > 0)
      ? this.oauthRoleOptions
      : OAUTH_ROLE_OPTIONS;
  }

  getMaxFileUploadSizeMB(defaultMb: number = DEFAULT_MAX_FILE_UPLOAD_SIZE_MB): number {
    const val = Number(this.maxFileUploadSizeMB);
    if (Number.isFinite(val) && val >= MAX_FILE_UPLOAD_SIZE_MB_MIN && val <= MAX_FILE_UPLOAD_SIZE_MB_MAX) {
      return Math.floor(val);
    }
    const fallback = Number(defaultMb);
    return Number.isFinite(fallback) && fallback >= MAX_FILE_UPLOAD_SIZE_MB_MIN
      ? Math.floor(fallback)
      : DEFAULT_MAX_FILE_UPLOAD_SIZE_MB;
  }

  hasAdminGroup(): boolean {
    const adminAssignment = (this.automaticRoleAssignments || []).find(a => a.roleId === 'ADMINISTRATOR');
    return !!adminAssignment && (adminAssignment.extendedRolePatterns || []).length > 0;
  }

  validate(): string[] {
    const errors = super.validate();
    if (this.iE(this.administratorsIds) && !this.hasAdminGroup()) errors.push('administratorsIds');
    const adminIds = new Set((this.administratorsIds || []).map(id => id.toLowerCase()));
    if ((this.blockedUserIds || []).some(id => adminIds.has(id.toLowerCase()))) {
      errors.push('blockedUserIds.cannotSuspendAdmin');
    }
    if (typeof this.appTitle === 'object') {
      if (!this.appTitle?.en?.trim() && !this.appTitle?.pl?.trim()) errors.push('appTitle');
    } else if (this.iE(this.appTitle)) {
      errors.push('appTitle');
    }

    if (
      this.configurationPageSectionsOrder.some(
        section => !DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER.includes(section)
      ) ||
      new Set(this.configurationPageSectionsOrder).size !== this.configurationPageSectionsOrder.length
    ) {
      errors.push('configurationPageSectionsOrder');
    }

    if (
      this.financesPageSectionsOrder.some(
        section => !DEFAULT_FINANCES_PAGE_SECTIONS_ORDER.includes(section)
      ) ||
      new Set(this.financesPageSectionsOrder).size !== this.financesPageSectionsOrder.length
    ) {
      errors.push('financesPageSectionsOrder');
    }

    const knownPermissions = new Set(ALL_APP_PERMISSIONS);
    const validExtendedRolePattern = VALID_EXTENDED_ROLE_PATTERN;
    for (const role of this.customRoles || []) {
      if (!role.name || !role.name.trim()) {
        errors.push('customRoles.name');
      }
      if ((role.permissions || []).some(permission => !knownPermissions.has(permission))) {
        errors.push('customRoles.permissions');
      }
      if ((role.extendedRolePatterns || []).some(pattern => !validExtendedRolePattern.test(pattern))) {
        errors.push('customRoles.extendedRolePatterns');
      }
    }
    const validBuiltInRoles = new Set(['ADMINISTRATOR', 'MANAGER', 'AUDITOR']);
    for (const assignment of this.automaticRoleAssignments || []) {
      if (!validBuiltInRoles.has(String(assignment.roleId || '').trim())) {
        errors.push('automaticRoleAssignments.roleId');
      }
      if ((assignment.extendedRolePatterns || []).some(pattern => !validExtendedRolePattern.test(pattern))) {
        errors.push('automaticRoleAssignments.extendedRolePatterns');
      }
    }
    for (const option of this.oauthRoleOptions || []) {
      if (!validExtendedRolePattern.test(option)) {
        errors.push('oauthRoleOptions');
      }
    }
    for (const pattern of this.sectionPortalConfig?.customSectionRolePatterns || []) {
      if (!VALID_SECTION_ROLE_PATTERN.test(pattern)) {
        errors.push('sectionPortalConfig.customSectionRolePatterns');
      }
    }
    for (const pattern of this.budgetPortalConfig?.globalViewerRolePatterns || []) {
      if (!validExtendedRolePattern.test(pattern)) {
        errors.push('budgetPortalConfig.globalViewerRolePatterns');
      }
    }
    const seenGuestInvitationIds = new Set<string>();
    for (const inv of this.guestInvitations || []) {
      const trimmedId = String(inv.id || '').trim();
      if (!trimmedId) {
        errors.push('guestInvitations.id');
      } else if (seenGuestInvitationIds.has(trimmedId)) {
        errors.push('guestInvitations.id.duplicate');
      } else {
        seenGuestInvitationIds.add(trimmedId);
      }
      if (!inv.guestName || !inv.guestName.trim()) errors.push('guestInvitations.guestName');
      if (!isValidGuestEmail(inv.guestEmail)) errors.push('guestInvitations.guestEmail');
      const normalizedExpiresAt = normalizeIsoUtcTimestamp(inv.expiresAt);
      if (!normalizedExpiresAt) {
        errors.push('guestInvitations.expiresAt');
      } else {
        inv.expiresAt = normalizedExpiresAt;
      }
      if (this.guestAccessRequirePurpose && (!inv.purpose || !inv.purpose.trim())) {
        errors.push('guestInvitations.purpose');
      }
    }

    if (this.csvExportSettings) {
      const validDelimiters = [';', ',', '\t'];
      if (!validDelimiters.includes(this.csvExportSettings.delimiter)) {
        errors.push('csvExportSettings.delimiter');
      }
      if (!Array.isArray(this.csvExportSettings.columns) || this.csvExportSettings.columns.length === 0) {
        errors.push('csvExportSettings.columns');
      }
    }

    if (this.requestsConfig) {
      if (
        isNaN(this.requestsConfig.maxDocumentsPerRequest) ||
        this.requestsConfig.maxDocumentsPerRequest < 1 ||
        this.requestsConfig.maxDocumentsPerRequest > 100
      ) {
        errors.push('requestsConfig.maxDocumentsPerRequest');
      }
      if (
        isNaN(this.requestsConfig.maxFinancialAmount) ||
        this.requestsConfig.maxFinancialAmount < 100 ||
        this.requestsConfig.maxFinancialAmount > 100000000
      ) {
        errors.push('requestsConfig.maxFinancialAmount');
      }

      const validPositionIds = new Set(
        (Array.isArray(this.requestsConfig.positionPresets) ? this.requestsConfig.positionPresets : [])
          .map(p => (typeof p?.id === 'string' ? p.id.trim() : ''))
          .filter(Boolean)
      );

      const validatePresetList = (
        list: FieldPresetOption[] | undefined,
        fieldPath: string,
        allowPositionRefs: boolean
      ) => {
        if (list === undefined) return;
        if (!Array.isArray(list)) {
          errors.push(fieldPath);
          return;
        }
        if (list.length > MAX_FIELD_PRESETS_PER_LIST) {
          errors.push(fieldPath);
          return;
        }
        const seenIds = new Set<string>();
        for (const preset of list) {
          if (!preset || typeof preset !== 'object') {
            errors.push(fieldPath);
            continue;
          }
          if (!preset.id || typeof preset.id !== 'string' || !preset.id.trim() || seenIds.has(preset.id.trim())) {
            errors.push(`${fieldPath}.id`);
          } else {
            seenIds.add(preset.id.trim());
          }
          const pl = typeof preset.label?.pl === 'string' ? preset.label.pl.trim() : '';
          const en = typeof preset.label?.en === 'string' ? preset.label.en.trim() : '';
          if ((!pl && !en) || pl.length > FIELD_PRESET_LABEL_MAX_LENGTH || en.length > FIELD_PRESET_LABEL_MAX_LENGTH) {
            errors.push(`${fieldPath}.label`);
          }
          if (preset.visibility !== 'PUBLIC' && preset.visibility !== 'RESTRICTED') {
            errors.push(`${fieldPath}.visibility`);
          }
          const rolePatterns = Array.isArray(preset.rolePatterns) ? preset.rolePatterns : [];
          const usernames = Array.isArray(preset.usernames) ? preset.usernames : [];
          const positionPresetIds = allowPositionRefs && Array.isArray(preset.positionPresetIds)
            ? preset.positionPresetIds
            : [];
          if (
            preset.visibility === 'RESTRICTED' &&
            preset.enabled !== false &&
            rolePatterns.length === 0 &&
            usernames.length === 0 &&
            positionPresetIds.length === 0
          ) {
            errors.push(`${fieldPath}.rules`);
          }
          for (const rp of rolePatterns) {
            if (!rp || !VALID_SECTION_ROLE_PATTERN.test(rp)) {
              errors.push(`${fieldPath}.rolePatterns`);
            }
          }
          if (allowPositionRefs) {
            for (const posId of positionPresetIds) {
              if (!posId || !validPositionIds.has(posId)) {
                errors.push(`${fieldPath}.positionPresetIds`);
              }
            }
          }
        }
      };

      validatePresetList(this.requestsConfig.positionPresets, 'requestsConfig.positionPresets', false);
      validatePresetList(this.requestsConfig.sourceOfFundingPresets, 'requestsConfig.sourceOfFundingPresets', true);
    }

    if (this.exportOrganisationNip && !isValidPolishNip(this.exportOrganisationNip)) {
      errors.push('exportOrganisationNip');
    }

    if (this.financesConfig?.firstYear !== undefined) {
      if (isNaN(this.financesConfig.firstYear) || this.financesConfig.firstYear < FISCAL_YEAR_MIN || this.financesConfig.firstYear > FISCAL_YEAR_MAX) {
        errors.push('financesConfig.firstYear');
      }
    }

    if (this.financesConfig?.ksefConfig?.esnPolandNip) {
      if (!isValidPolishNip(this.financesConfig.ksefConfig.esnPolandNip)) {
        errors.push('financesConfig.ksefConfig.esnPolandNip');
      }
    }

    if (this.financesConfig?.defaultDocumentEntityNip) {
      if (!isValidPolishNip(this.financesConfig.defaultDocumentEntityNip)) {
        errors.push('financesConfig.defaultDocumentEntityNip');
      }
    }

    if (this.financesConfig?.bankAccounts) {
      const { primaryPlnIban, primaryEurIban, swiftBic } = this.financesConfig.bankAccounts;
      if (primaryPlnIban && !isValidConfiguredIban(primaryPlnIban)) {
        errors.push('financesConfig.bankAccounts.primaryPlnIban');
      }
      if (primaryEurIban && !isValidConfiguredIban(primaryEurIban)) {
        errors.push('financesConfig.bankAccounts.primaryEurIban');
      }
      if (swiftBic) {
        const cleanSwift = String(swiftBic).replace(/\s+/g, '').toUpperCase();
        if (!CONFIG_SWIFT_REGEX.test(cleanSwift)) {
          errors.push('financesConfig.bankAccounts.swiftBic');
        }
      }
    }

    if (this.financesConfig?.closedYears) {
      for (const [yrKey, rec] of Object.entries(this.financesConfig.closedYears)) {
        if (!rec?.isClosed) continue;
        const hasStatement = (rec.financialStatementAttachments || []).some(
          (a) => Boolean(a && (a.s3Key || a.url))
        );
        const hasResolution = (rec.resolutionAttachments || []).some(
          (a) => Boolean(a && (a.s3Key || a.url))
        );
        if (!hasStatement) {
          errors.push(`financesConfig.closedYears.${yrKey}.financialStatementAttachments`);
        }
        if (!hasResolution) {
          errors.push(`financesConfig.closedYears.${yrKey}.resolutionAttachments`);
        }
      }
    }

    if (this.numberFormatMode && !['MATCH_LANGUAGE', 'pl', 'en'].includes(this.numberFormatMode)) {
      errors.push('numberFormatMode');
    }

    if (this.dateFormat && !['DD.MM.YYYY', 'YYYY-MM-DD', 'DD/MM/YYYY'].includes(this.dateFormat)) {
      errors.push('dateFormat');
    }

    if (this.maxFileUploadSizeMB !== undefined) {
      if (
        !Number.isFinite(this.maxFileUploadSizeMB) ||
        this.maxFileUploadSizeMB < MAX_FILE_UPLOAD_SIZE_MB_MIN ||
        this.maxFileUploadSizeMB > MAX_FILE_UPLOAD_SIZE_MB_MAX
      ) {
        errors.push('maxFileUploadSizeMB');
      }
    }

    return errors;
  }

  public isYearClosed(year: number): boolean {
    const yr = Number(year);
    if (!Number.isFinite(yr) || yr < FISCAL_YEAR_MIN) return false;
    return Boolean(this.financesConfig?.closedYears?.[String(Math.floor(yr))]?.isClosed);
  }

  private parseClosedYearAttachments(raw: any): ClosedYearAttachment[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((a: any) => a && typeof a === 'object' && (a.s3Key || a.url || a.fileName || a.name))
      .map((a: any) => ({
        fileId: this.clean(a.fileId, String, ''),
        fileName: this.clean(a.fileName || a.name, String, ''),
        name: this.clean(a.name || a.fileName, String, ''),
        fileSize: a.fileSize !== undefined ? this.clean(a.fileSize, Number, 0) : undefined,
        contentType: this.clean(a.contentType, String, ''),
        s3Key: this.clean(a.s3Key, String, ''),
        url: this.clean(a.url, String, ''),
        uploadedAt: this.clean(a.uploadedAt, String, '')
      }));
  }

  private parseClosedYears(raw: any): Record<string, ClosedYearRecord> {
    if (!raw || typeof raw !== 'object') return {};
    const result: Record<string, ClosedYearRecord> = {};
    for (const [k, val] of Object.entries(raw)) {
      const yrNum = Math.floor(Number((val as any)?.year ?? k));
      if (!Number.isFinite(yrNum) || yrNum < FISCAL_YEAR_MIN || yrNum > FISCAL_YEAR_MAX) continue;
      const entry = val as any;
      result[String(yrNum)] = {
        year: yrNum,
        isClosed: Boolean(entry?.isClosed),
        closedAt: entry?.closedAt ? this.clean(entry.closedAt, String, '') : undefined,
        closedBy: entry?.closedBy ? this.clean(entry.closedBy, String, '') : undefined,
        financialStatementAttachments: this.parseClosedYearAttachments(entry?.financialStatementAttachments),
        resolutionAttachments: this.parseClosedYearAttachments(entry?.resolutionAttachments),
        auditArchiveAttachments: this.parseClosedYearAttachments(entry?.auditArchiveAttachments)
      };
    }
    return result;
  }
}
