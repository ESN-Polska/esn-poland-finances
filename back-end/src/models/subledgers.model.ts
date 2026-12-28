import { Resource } from 'idea-toolbox';
import { FISCAL_YEAR_MIN } from './configurations.model';
import { Currency } from './financial-request.model';
import { AccountingDocumentType, DocumentAttachmentItem } from './accounting-document.model';
import { FiscalMonthlyReport } from './fiscal-report.model';
import { normalizeNipList, normalizeTaxId } from './nip.util';
import {
  GrantBudgetItem,
  GrantCalculationMode,
  GrantCostAllocation,
  GrantCurrency,
  GrantLinkedCostSummary,
  GrantLinkedTransaction,
  GrantStatus,
  extractIsoYearFromDate,
  normalizeGrantCostAllocations,
  roundGrant2
} from './grant-execution.util';
export * from './grant-execution.util';

// ==========================================
// 1. MONTHLY RECONCILIATION (SUMMARY SUBTAB)
// ==========================================

export type ReconciliationStatus = 'MATCHED' | 'DISCREPANCY' | 'NO_DATA';

export interface MonthlyReconciliationRow {
  month: number; // 1..12
  monthName: {
    pl: string;
    en: string;
  };

  // PLN Account
  plnStartingBalance: number;
  plnInflows: number;
  plnOutflows: number;
  plnNetBalance: number;
  plnExpectedClosing: number;
  plnActualClosing?: number;
  plnStatus: ReconciliationStatus;
  plnStatementAttachment?: DocumentAttachmentItem;

  // EUR Account
  eurStartingBalance: number;
  eurInflows: number;
  eurOutflows: number;
  eurNetBalance: number;
  eurExpectedClosing: number;
  eurActualClosing?: number;
  eurStatus: ReconciliationStatus;
  eurStatementAttachment?: DocumentAttachmentItem;

  comment?: string;
}

export class MonthlyReconciliationRecord extends Resource {
  id: string;
  subledgerType: string = 'reconciliation';
  year: number;
  lastImportedBookingDate?: string; // "YYYY-MM-DD"
  months: MonthlyReconciliationRow[];
  notes?: string;
  updatedAt: string;
  updatedBy?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String, x.year ? `reconciliation_${x.year}` : '');
    this.subledgerType = this.clean(x.subledgerType, String, 'reconciliation');
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.lastImportedBookingDate = this.clean(x.lastImportedBookingDate, String, '');

    this.months = Array.from({ length: 12 }, (_, i) => {
      const existing = (x.months || []).find((m: any) => m.month === i + 1) || {};
      const plnIn = this.clean(existing.plnInflows, Number, 0);
      const plnOut = this.clean(existing.plnOutflows, Number, 0);
      const plnStart = this.clean(existing.plnStartingBalance, Number, 0);
      const plnNet = existing.plnNetBalance !== undefined && existing.plnNetBalance !== null
        ? Number(existing.plnNetBalance)
        : Math.round((plnIn - plnOut) * 100) / 100;
      const plnExp = existing.plnExpectedClosing !== undefined && existing.plnExpectedClosing !== null
        ? Number(existing.plnExpectedClosing)
        : Math.round((plnStart + plnNet) * 100) / 100;

      const eurIn = this.clean(existing.eurInflows, Number, 0);
      const eurOut = this.clean(existing.eurOutflows, Number, 0);
      const eurStart = this.clean(existing.eurStartingBalance, Number, 0);
      const eurNet = existing.eurNetBalance !== undefined && existing.eurNetBalance !== null
        ? Number(existing.eurNetBalance)
        : Math.round((eurIn - eurOut) * 100) / 100;
      const eurExp = existing.eurExpectedClosing !== undefined && existing.eurExpectedClosing !== null
        ? Number(existing.eurExpectedClosing)
        : Math.round((eurStart + eurNet) * 100) / 100;

      return {
        month: i + 1,
        monthName: {
          pl: FiscalMonthlyReport.MONTH_NAMES.pl[i],
          en: FiscalMonthlyReport.MONTH_NAMES.en[i]
        },
        plnStartingBalance: plnStart,
        plnInflows: plnIn,
        plnOutflows: plnOut,
        plnNetBalance: plnNet,
        plnExpectedClosing: plnExp,
        plnActualClosing: existing.plnActualClosing !== undefined && existing.plnActualClosing !== null ? Number(existing.plnActualClosing) : undefined,
        plnStatus: (existing.plnStatus || 'NO_DATA') as ReconciliationStatus,
        plnStatementAttachment: existing.plnStatementAttachment,

        eurStartingBalance: eurStart,
        eurInflows: eurIn,
        eurOutflows: eurOut,
        eurNetBalance: eurNet,
        eurExpectedClosing: eurExp,
        eurActualClosing: existing.eurActualClosing !== undefined && existing.eurActualClosing !== null ? Number(existing.eurActualClosing) : undefined,
        eurStatus: (existing.eurStatus || 'NO_DATA') as ReconciliationStatus,
        eurStatementAttachment: existing.eurStatementAttachment,

        comment: this.clean(existing.comment, String, '')
      };
    });

    this.notes = this.clean(x.notes, String, '');
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
    this.updatedBy = this.clean(x.updatedBy, String, '');
  }
}

// ==========================================
// 2. MEETINGS & SUB-BUDGETS SUB-LEDGER
// ==========================================

export type SubBudgetKind = 'EVENT' | 'GROUP';
export type SubBudgetTermPeriod = 'H1' | 'H2' | 'FULL_YEAR' | 'CUSTOM';

export interface SubBudgetLineItem {
  id: string;
  code: string;
  name: string;
  plannedAmount: number;
  actualAmount?: number;
  expenseBudgetCode?: string;
  notes?: string;
  displayOrder?: number;
}

export class MeetingFolderRecord extends Resource {
  id: string;
  year: number;
  subledgerType: 'meeting_folders' = 'meeting_folders';
  folderKind: SubBudgetKind; // 'EVENT' (Meetings & Projects) | 'GROUP' (Operational)
  name: string;
  namePl?: string;
  nameEn?: string;
  description?: string;
  displayOrder?: number;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.subledgerType = 'meeting_folders';
    this.folderKind = x.folderKind === 'GROUP' ? 'GROUP' : 'EVENT';
    const legacyName = this.clean(x.name, String, '').trim();
    const pl = this.clean(x.namePl, String, '').trim();
    const en = this.clean(x.nameEn, String, '').trim();
    this.namePl = pl || undefined;
    this.nameEn = en || undefined;
    this.name = this.namePl || this.nameEn || legacyName;
    this.description = this.clean(x.description, String, '').trim();
    this.displayOrder =
      x.displayOrder !== undefined && x.displayOrder !== null
        ? this.clean(x.displayOrder, Number)
        : undefined;
  }
}

export function getMeetingFolderDisplayName(
  folder: Pick<MeetingFolderRecord, 'name' | 'namePl' | 'nameEn'> | null | undefined,
  lang?: string
): string {
  if (!folder) return '';
  if (lang === 'en') {
    return (folder.nameEn || folder.namePl || folder.name || '').trim();
  }
  return (folder.namePl || folder.nameEn || folder.name || '').trim();
}

export class MeetingRecord extends Resource {
  id: string;
  year: number;
  subBudgetKind: SubBudgetKind; // 'EVENT' (Meetings & Projects) | 'GROUP' (Operational / Coordinator expense budgets)
  folderId?: string; // Optional organizational folder ID for 'EVENT' sub-budgets
  code: string; // "NA1", "kopik1", "CM1" (used for 'EVENT'; empty for 'GROUP' where child lines carry codes)
  name: string; // "National Assembly Warszawa" or "PR Coordinator (H1)"
  meetingType: 'STATUTORY' | 'FUNCTIONAL';
  isActive: boolean; // False hides codes from new document/tx suggestions while keeping historical execution
  termPeriod?: SubBudgetTermPeriod; // 'H1' | 'H2' | 'FULL_YEAR' | 'CUSTOM'
  ownerName?: string; // Coordinator / committee / holder name
  budgetCode: string; // Legacy linked budget code (e.g. "NA")
  revenueBudgetCode?: string; // Parent REVENUE budget line code ('EVENT' only)
  expenseBudgetCode?: string; // Parent EXPENSE budget line code (default for 'GROUP' lines)
  plannedAmount: number; // Aggregated PLN plan for 'GROUP'
  lines: SubBudgetLineItem[]; // Planned expense child lines for 'GROUP'
  budgetUrl?: string; // Link to Google Spreadsheets budget
  city?: string;
  startDate?: string;
  endDate?: string;
  totalRevenue: number;
  totalCost: number;
  federationGrant: number;
  actualResult: number;
  status: 'OPEN' | 'SETTLED' | 'PLANNED' | 'COMPLETED';
  displayOrder?: number;
  notes?: string;
  /** ESN Accounts usernames/handles granted read-only access in My Budget tab */
  viewerUsernames?: string[];
  /** ESN Accounts scoped role patterns (e.g. PL:country-auditor) granted read-only access in My Budget tab */
  viewerRolePatterns?: string[];

  // Legacy property aliases preserved for backwards compatibility with older DynamoDB records and UI callers.
  get meetingCode(): string {
    return this.code;
  }
  set meetingCode(v: string) {
    this.code = v;
  }

  get meetingName(): string {
    return this.name;
  }
  set meetingName(v: string) {
    this.name = v;
  }

  get linkedBudgetLineCode(): string {
    return this.budgetCode;
  }
  set linkedBudgetLineCode(v: string) {
    this.budgetCode = v;
  }

  get totalRevenues(): number {
    return this.totalRevenue;
  }
  set totalRevenues(v: number) {
    this.totalRevenue = v;
  }

  get totalExpenses(): number {
    return this.totalCost;
  }
  set totalExpenses(v: number) {
    this.totalCost = v;
  }

  get netResult(): number {
    return this.actualResult;
  }
  set netResult(v: number) {
    this.actualResult = v;
  }

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.subBudgetKind = x.subBudgetKind === 'GROUP' ? 'GROUP' : 'EVENT';
    const rawFolderId = this.clean(x.folderId, String, '').trim();
    this.folderId = rawFolderId || undefined;
    this.code = this.clean(x.code || x.meetingCode, String, '').trim();
    this.name = this.clean(x.name || x.meetingName, String, '');
    this.meetingType = this.clean(x.meetingType, String, 'STATUTORY') as 'STATUTORY' | 'FUNCTIONAL';
    this.isActive = x.isActive !== false;
    const rawTerm = String(x.termPeriod || '').trim();
    this.termPeriod =
      rawTerm === 'H1' || rawTerm === 'H2' || rawTerm === 'FULL_YEAR' || rawTerm === 'CUSTOM'
        ? rawTerm
        : undefined;
    const rawOwner = this.clean(x.ownerName, String, '').trim();
    this.ownerName = rawOwner || undefined;

    this.revenueBudgetCode =
      this.subBudgetKind === 'GROUP' ? '' : this.clean(x.revenueBudgetCode, String, '').trim();
    this.expenseBudgetCode = this.clean(x.expenseBudgetCode, String, '').trim();
    this.budgetCode =
      this.subBudgetKind === 'GROUP'
        ? this.expenseBudgetCode
        : this.clean(x.budgetCode || x.linkedBudgetLineCode, String, '').trim() ||
          this.expenseBudgetCode ||
          this.revenueBudgetCode;

    this.lines = Array.isArray(x.lines)
      ? x.lines.map((ln: any, idx: number) => ({
          id: String(ln?.id || `sbl_${idx}_${Date.now()}`),
          code: String(ln?.code || '').trim(),
          name: String(ln?.name || '').trim(),
          plannedAmount: Math.round((Number(ln?.plannedAmount) || 0) * 100) / 100,
          actualAmount:
            ln?.actualAmount !== undefined && ln?.actualAmount !== null
              ? Math.round((Number(ln.actualAmount) || 0) * 100) / 100
              : undefined,
          expenseBudgetCode: String(ln?.expenseBudgetCode || '').trim() || undefined,
          notes: String(ln?.notes || '').trim() || undefined,
          displayOrder:
            ln?.displayOrder !== undefined && ln?.displayOrder !== null
              ? Number(ln.displayOrder)
              : idx
        }))
      : [];

    this.plannedAmount =
      this.subBudgetKind === 'GROUP' && this.lines.length > 0
        ? Math.round(this.lines.reduce((s, l) => s + (Number(l.plannedAmount) || 0), 0) * 100) / 100
        : Math.round((Number(x.plannedAmount) || 0) * 100) / 100;

    this.budgetUrl = this.clean(x.budgetUrl || x.sheetUrl, String, '');
    this.city = this.clean(x.city, String, '');
    this.startDate = this.clean(x.startDate, String, '');
    this.endDate = this.clean(x.endDate, String, '');
    this.totalRevenue =
      this.subBudgetKind === 'GROUP'
        ? 0
        : this.clean(x.totalRevenue !== undefined ? x.totalRevenue : x.totalRevenues, Number, 0);
    this.totalCost = this.clean(x.totalCost !== undefined ? x.totalCost : x.totalExpenses, Number, 0);
    this.federationGrant = this.subBudgetKind === 'GROUP' ? 0 : this.clean(x.federationGrant, Number, 0);
    this.actualResult = Math.round((this.totalRevenue - this.totalCost + this.federationGrant) * 100) / 100;
    this.status = this.clean(x.status, String, 'OPEN') as 'OPEN' | 'SETTLED' | 'PLANNED' | 'COMPLETED';
    this.displayOrder =
      x.displayOrder !== undefined && x.displayOrder !== null
        ? this.clean(x.displayOrder, Number)
        : undefined;
    this.notes = this.clean(x.notes, String, '');

    const normalizeHandle = (val: any) => String(val || '').replace(/^@+/, '').trim().toLowerCase();
    const rawViewers: any[] = Array.isArray(x.viewerUsernames) ? x.viewerUsernames : [];
    const dedupedViewers: string[] = Array.from(new Set<string>(rawViewers.map(normalizeHandle).filter(Boolean)));
    this.viewerUsernames = dedupedViewers.length > 0 ? dedupedViewers : undefined;

    const rawPatterns: any[] = Array.isArray(x.viewerRolePatterns) ? x.viewerRolePatterns : [];
    const dedupedPatterns: string[] = Array.from(
      new Set<string>(rawPatterns.map((p: any) => String(p || '').trim()).filter(Boolean))
    );
    this.viewerRolePatterns = dedupedPatterns.length > 0 ? dedupedPatterns : undefined;
  }
}

// ==========================================
// 3. ADVANCE PAYMENTS REGISTRY
// ==========================================

export interface SubledgerLinkedTxSummary {
  id: string;
  bookingDate?: string;
  operationDate?: string;
  transferTitle?: string;
  partyName?: string;
  amount?: number;
  currency?: string;
}

export interface SummaryMonthlyTxAggregate {
  month: number;
  plnInflows: number;
  plnOutflows: number;
  plnFirstTxOpeningFallback?: number;
  eurInflows: number;
  eurOutflows: number;
  eurFirstTxOpeningFallback?: number;
}

export interface SummaryCountersResponse {
  year: number;
  needsCodingDocsCount: number;
  overdueDocsCount: number;
  flaggedDocsCount: number;
  unsettledTxCount: number;
  discrepancyTxCount: number;
  flaggedTxCount: number;
  openAdvancesCount: number;
  lastImportedBookingDate: string | null;
  monthlyTxSummary: SummaryMonthlyTxAggregate[];
}

export interface AdvanceDocumentSummary {
  id: string;
  invoiceNumber: string;
  ksefNumber?: string;
  issuedBy?: string;
  issuedByTaxId?: string;
  issuedOn?: string;
  grossAmount: number;
  netAmount: number;
  currency: string;
  allocatedAmount: number;
  exchangeRate?: number;
  exchangeDate?: string;
}

export interface AdvanceDelegationSummary {
  id: string;
  sequenceNumber: string;
  recipientName?: string;
  purpose?: string;
  date?: string;
  receivedDate?: string;
  costsAmount: number;
  diemAmount: number;
  totalAmount: number;
  currency: 'PLN';
  allocatedAmount: number;
}

export interface DelegationAdvanceSummary {
  id: string;
  advanceNumber: string;
  recipientName?: string;
  year?: number;
  currency: string;
}

export type DelegationPaymentOrigin = 'TRANSACTIONS' | 'ADVANCE';

export type DelegationDocumentSummary = AdvanceDocumentSummary;

export type AdvanceSettlementRequestStatus =
  | 'NONE'
  | 'REQUESTED'
  | 'DRAFT'
  | 'SUBMITTED'
  | 'CHANGES_REQUESTED'
  | 'ACCEPTED';

export interface AdvanceSettlementExpenseItem {
  id: string;
  description: string;
  amount: number;
  currency: Currency;
  documentNumber?: string;
  documentDate?: string;
  attachments: DocumentAttachmentItem[];
}

export interface AdvanceSettlementSubmission {
  explanation?: string;
  items: AdvanceSettlementExpenseItem[];
  returnConfirmationAttachments: DocumentAttachmentItem[];
  savedAt?: string;
  submittedAt?: string;
}

export interface AdvanceSettlementHistoryEntry {
  status: AdvanceSettlementRequestStatus;
  timestamp: string;
  updatedBy: string;
  comment?: string;
}

export interface AdvanceSettlementRequest {
  status: AdvanceSettlementRequestStatus;
  requestedAt?: string;
  requestedBy?: string;
  dueDate?: string; // YYYY-MM-DD
  managerMessage?: string;
  returnTransferTitle?: string;
  lastReminderAt?: string;
  reminderCount?: number;
  preferredLanguage?: 'pl' | 'en';
  threadEmailSubject?: string;
  submittedAt?: string;
  reviewedAt?: string;
  reviewedBy?: string;
  reviewerComment?: string;
  submission?: AdvanceSettlementSubmission;
  history?: AdvanceSettlementHistoryEntry[];
}

const VALID_SETTLEMENT_REQUEST_STATUSES: AdvanceSettlementRequestStatus[] = [
  'NONE',
  'REQUESTED',
  'DRAFT',
  'SUBMITTED',
  'CHANGES_REQUESTED',
  'ACCEPTED'
];

export function canUserSubmitAdvanceSettlement(
  adv: Pick<AdvanceRecord, 'isSettled' | 'settlementRequest'> | null | undefined
): boolean {
  if (!adv || adv.isSettled) return false;
  const st = adv.settlementRequest?.status || 'NONE';
  return st === 'NONE' || st === 'REQUESTED' || st === 'DRAFT' || st === 'CHANGES_REQUESTED';
}

export function isAdvanceOwnedByUser(
  adv: { recipientUserId?: string; recipientEmail?: string } | null | undefined,
  user: { userId?: string; email?: string; notificationEmail?: string; isGuest?: boolean } | null | undefined
): boolean {
  if (!adv || !user || user.isGuest) return false;
  const uid = String(user.userId || '').trim().toLowerCase();
  const advUid = String(adv.recipientUserId || '').trim().toLowerCase();
  if (uid && advUid && uid === advUid) return true;

  const advEmail = String(adv.recipientEmail || '').trim().toLowerCase();
  if (advEmail) {
    const userEmails = [user.email, user.notificationEmail]
      .map((e) => String(e || '').trim().toLowerCase())
      .filter(Boolean);
    if (userEmails.includes(advEmail)) return true;
  }
  return false;
}

export function isDelegationOwnedByUser(
  del: { recipientUserId?: string; recipientEmail?: string } | null | undefined,
  user: { userId?: string; email?: string; notificationEmail?: string; isGuest?: boolean } | null | undefined
): boolean {
  return isAdvanceOwnedByUser(del, user);
}

function normalizeSettlementAttachments(raw: any): DocumentAttachmentItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a: any) => a && typeof a === 'object' && typeof a.s3Key === 'string' && a.s3Key.trim())
    .map((a: any) => ({
      fileId: String(a.fileId || '').trim() || undefined,
      fileName: String(a.fileName || '').trim() || 'attachment',
      fileSize: Number.isFinite(Number(a.fileSize)) ? Number(a.fileSize) : undefined,
      contentType: String(a.contentType || '').trim() || undefined,
      s3Key: String(a.s3Key).trim(),
      url: typeof a.url === 'string' && a.url.trim() ? a.url.trim() : undefined,
      uploadedAt: typeof a.uploadedAt === 'string' && a.uploadedAt.trim() ? a.uploadedAt.trim() : undefined
    }));
}

export function normalizeAdvanceSettlementRequest(raw: any): AdvanceSettlementRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rawStatus = String(raw.status || 'NONE').toUpperCase() as AdvanceSettlementRequestStatus;
  const status: AdvanceSettlementRequestStatus = VALID_SETTLEMENT_REQUEST_STATUSES.includes(rawStatus)
    ? rawStatus
    : 'NONE';

  const result: AdvanceSettlementRequest = {
    status
  };
  if (raw.requestedAt) result.requestedAt = String(raw.requestedAt);
  if (raw.requestedBy) result.requestedBy = String(raw.requestedBy);
  if (raw.dueDate) result.dueDate = String(raw.dueDate).substring(0, 10);
  if (raw.managerMessage !== undefined && raw.managerMessage !== null) {
    result.managerMessage = String(raw.managerMessage).trim();
  }
  if (raw.returnTransferTitle !== undefined && raw.returnTransferTitle !== null) {
    const cleanTitle = String(raw.returnTransferTitle).trim();
    if (cleanTitle) result.returnTransferTitle = cleanTitle;
  }
  if (raw.lastReminderAt) result.lastReminderAt = String(raw.lastReminderAt);
  if (Number.isFinite(Number(raw.reminderCount)) && Number(raw.reminderCount) >= 0) {
    result.reminderCount = Math.floor(Number(raw.reminderCount));
  }
  if (raw.preferredLanguage === 'pl' || raw.preferredLanguage === 'en') {
    result.preferredLanguage = raw.preferredLanguage;
  }
  if (raw.threadEmailSubject) result.threadEmailSubject = String(raw.threadEmailSubject);
  if (raw.submittedAt) result.submittedAt = String(raw.submittedAt);
  if (raw.reviewedAt) result.reviewedAt = String(raw.reviewedAt);
  if (raw.reviewedBy) result.reviewedBy = String(raw.reviewedBy);
  if (raw.reviewerComment !== undefined && raw.reviewerComment !== null) {
    result.reviewerComment = String(raw.reviewerComment).trim();
  }

  if (raw.submission && typeof raw.submission === 'object') {
    const items: AdvanceSettlementExpenseItem[] = Array.isArray(raw.submission.items)
      ? raw.submission.items
          .filter((it: any) => it && typeof it === 'object')
          .map((it: any, idx: number) => ({
            id: String(it.id || `item_${idx + 1}`).trim(),
            description: String(it.description || '').trim(),
            amount: Number.isFinite(Number(it.amount)) ? Math.round(Number(it.amount) * 100) / 100 : 0,
            currency: (String(it.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN') as Currency,
            documentNumber: it.documentNumber ? String(it.documentNumber).trim() : undefined,
            documentDate: it.documentDate ? String(it.documentDate).substring(0, 10) : undefined,
            attachments: normalizeSettlementAttachments(it.attachments)
          }))
      : [];
    result.submission = {
      explanation: raw.submission.explanation ? String(raw.submission.explanation).trim() : '',
      items,
      returnConfirmationAttachments: normalizeSettlementAttachments(raw.submission.returnConfirmationAttachments),
      savedAt: raw.submission.savedAt ? String(raw.submission.savedAt) : undefined,
      submittedAt: raw.submission.submittedAt ? String(raw.submission.submittedAt) : undefined
    };
  }

  if (Array.isArray(raw.history)) {
    result.history = raw.history
      .filter((h: any) => h && typeof h === 'object' && h.status && h.timestamp)
      .map((h: any) => ({
        status: String(h.status).toUpperCase() as AdvanceSettlementRequestStatus,
        timestamp: String(h.timestamp),
        updatedBy: String(h.updatedBy || ''),
        comment: h.comment ? String(h.comment) : undefined
      }));
  }

  return result;
}

export class AdvanceRecord extends Resource {
  id: string;
  year: number;
  advanceNumber: string; // e.g. "01/2026"
  recipientName: string;
  recipientAddress?: string;
  recipientUserId?: string;
  recipientEmail?: string;
  sourceRequestId?: string;
  settlementRequest?: AdvanceSettlementRequest;
  iban: string;
  swiftBic?: string;
  budgetCode: string; // Optional suggested budget code
  payoutGrossAmount: number;
  usedGrossAmount: number;
  usedNetAmount: number;
  remainingBalance: number;
  isSettled: boolean;
  explanationAndBudget?: string;
  payoutDate: string;
  settledDate?: string;
  currency: string;
  payoutExchangeRate?: number;
  payoutExchangeDate?: string;
  settlementExchangeRate?: number;
  settlementExchangeDate?: string;
  settledDocumentIds?: string[];
  settledDocumentSummaries?: AdvanceDocumentSummary[];
  settledDelegationIds?: string[];
  settledDelegationSummaries?: AdvanceDelegationSummary[];
  payoutTxId?: string; // Linked bank outflow transaction
  settlementTxId?: string; // Linked bank return/top-up transaction
  payoutTxSummary?: SubledgerLinkedTxSummary;
  settlementTxSummary?: SubledgerLinkedTxSummary;
  operationType?: 'RETURN' | 'TOP_UP' | 'ZERO';
  notes?: string;

  // Legacy property aliases preserved for backwards compatibility with older DynamoDB records and UI callers.
  get purpose(): string {
    return this.explanationAndBudget || '';
  }
  set purpose(v: string) {
    this.explanationAndBudget = v;
  }

  get issuedDate(): string {
    return this.payoutDate;
  }
  set issuedDate(v: string) {
    this.payoutDate = v;
  }

  get amount(): number {
    return this.payoutGrossAmount;
  }
  set amount(v: number) {
    this.payoutGrossAmount = v;
  }

  get settledAmount(): number {
    return this.usedGrossAmount;
  }
  set settledAmount(v: number) {
    this.usedGrossAmount = v;
  }

  get status(): 'SETTLED' | 'PARTIALLY_SETTLED' | 'OPEN' {
    if (this.isSettled) return 'SETTLED';
    if (this.usedGrossAmount > 0) return 'PARTIALLY_SETTLED';
    return 'OPEN';
  }

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.advanceNumber = this.clean(x.advanceNumber, String, '');
    this.recipientName = this.clean(x.recipientName, String, '');
    this.recipientAddress = this.clean(x.recipientAddress, String, '');
    this.recipientUserId = this.clean(x.recipientUserId, String, '');
    this.recipientEmail = this.clean(x.recipientEmail, String, '').trim().toLowerCase() || undefined;
    this.sourceRequestId = this.clean(x.sourceRequestId, String, '').trim() || undefined;
    this.settlementRequest = normalizeAdvanceSettlementRequest(x.settlementRequest);
    this.iban = this.clean(x.iban, String, '').trim();
    this.swiftBic = this.clean(x.swiftBic, String, '');
    this.budgetCode = this.clean(x.budgetCode, String, '').trim();
    this.payoutGrossAmount = this.clean(x.payoutGrossAmount ?? x.amount, Number, 0);
    this.usedGrossAmount = this.clean(x.usedGrossAmount ?? x.settledAmount, Number, 0);
    this.usedNetAmount = this.clean(x.usedNetAmount, Number, 0);
    this.remainingBalance = Math.round((this.payoutGrossAmount - this.usedGrossAmount) * 100) / 100;

    const isExactZero =
      this.payoutGrossAmount > 0 &&
      this.usedGrossAmount > 0 &&
      Math.abs(this.remainingBalance) <= 0.005;
    this.isSettled = isExactZero || Boolean(x.isSettled) || x.status === 'SETTLED';

    this.explanationAndBudget = this.clean(x.explanationAndBudget || x.purpose, String, '');
    this.payoutDate = this.clean(x.payoutDate || x.issuedDate, String, new Date().toISOString().substring(0, 10));
    this.settledDate = this.clean(x.settledDate, String, '');
    this.currency = this.clean(x.currency, String, 'PLN');
    if ((this.currency || 'PLN').toUpperCase() === 'EUR') {
      const pr = this.clean(x.payoutExchangeRate, Number, 0);
      const pd = this.clean(x.payoutExchangeDate, String, '').substring(0, 10);
      this.payoutExchangeRate = pr > 0 ? pr : undefined;
      this.payoutExchangeDate = pd || undefined;

      const sr = this.clean(x.settlementExchangeRate, Number, 0);
      const sd = this.clean(x.settlementExchangeDate, String, '').substring(0, 10);
      this.settlementExchangeRate = sr > 0 ? sr : undefined;
      this.settlementExchangeDate = sd || undefined;
    } else {
      this.payoutExchangeRate = undefined;
      this.payoutExchangeDate = undefined;
      this.settlementExchangeRate = undefined;
      this.settlementExchangeDate = undefined;
    }
    this.settledDocumentIds = Array.isArray(x.settledDocumentIds) ? x.settledDocumentIds.map((id: any) => String(id)) : [];
    this.settledDocumentSummaries = Array.isArray(x.settledDocumentSummaries)
      ? x.settledDocumentSummaries.map((d: any) => ({
          id: this.clean(d.id, String, ''),
          invoiceNumber: this.clean(d.invoiceNumber, String, ''),
          ...(d.ksefNumber ? { ksefNumber: this.clean(d.ksefNumber, String, '') } : {}),
          issuedBy: this.clean(d.issuedBy, String, ''),
          ...(d.issuedByTaxId ? { issuedByTaxId: this.clean(d.issuedByTaxId, String, '') } : {}),
          issuedOn: this.clean(d.issuedOn, String, ''),
          grossAmount: this.clean(d.grossAmount, Number, 0),
          netAmount: this.clean(d.netAmount, Number, 0),
          currency: this.clean(d.currency, String, 'PLN'),
          allocatedAmount: this.clean(d.allocatedAmount, Number, 0),
          ...(Number(d.exchangeRate) > 0 ? { exchangeRate: Number(d.exchangeRate) } : {}),
          ...(d.exchangeDate ? { exchangeDate: this.clean(d.exchangeDate, String, '').substring(0, 10) } : {})
        }))
      : [];
    this.settledDelegationIds = Array.isArray(x.settledDelegationIds)
      ? x.settledDelegationIds.map((id: any) => String(id)).filter(Boolean)
      : [];
    this.settledDelegationSummaries = Array.isArray(x.settledDelegationSummaries)
      ? x.settledDelegationSummaries.map((d: any) => ({
          id: this.clean(d.id, String, ''),
          sequenceNumber: this.clean(d.sequenceNumber, String, ''),
          recipientName: this.clean(d.recipientName, String, ''),
          purpose: this.clean(d.purpose, String, ''),
          date: this.clean(d.date, String, ''),
          ...(d.receivedDate ? { receivedDate: this.clean(d.receivedDate, String, '').substring(0, 10) } : {}),
          costsAmount: this.clean(d.costsAmount, Number, 0),
          diemAmount: this.clean(d.diemAmount, Number, 0),
          totalAmount: this.clean(d.totalAmount, Number, 0),
          currency: 'PLN' as const,
          allocatedAmount: this.clean(d.allocatedAmount, Number, 0)
        }))
      : [];
    this.payoutTxId = this.clean(x.payoutTxId, String, '');
    this.settlementTxId = this.clean(x.settlementTxId, String, '');
    this.payoutTxSummary = x.payoutTxSummary && typeof x.payoutTxSummary === 'object' ? { ...x.payoutTxSummary } : undefined;
    this.settlementTxSummary =
      x.settlementTxSummary && typeof x.settlementTxSummary === 'object' ? { ...x.settlementTxSummary } : undefined;
    this.operationType = (
      this.remainingBalance > 0.005 ? 'RETURN' : this.remainingBalance < -0.005 ? 'TOP_UP' : 'ZERO'
    ) as 'RETURN' | 'TOP_UP' | 'ZERO';
    this.notes = this.clean(x.notes, String, '');
  }
}

// ==========================================
// 4. DELEGATIONS SUB-LEDGER
// ==========================================

export class DelegationRecord extends Resource {
  id: string;
  year: number;
  sequenceNumber: string; // Manually entered e.g. "01/03/2026"
  recipientName: string;
  recipientRole?: string;
  recipientAddress?: string;
  recipientUserId?: string;
  recipientEmail?: string;
  sourceRequestId?: string;
  recipientSection?: string;
  destination?: string;
  purpose?: string;
  endDate?: string;
  receivedDate?: string;
  settledDate?: string;
  iban: string;
  swiftBic?: string;
  requestedTotalAmount: number;

  // Split assigned by Treasurer / Form
  expensesBudgetCode?: string;
  diemsBudgetCode?: string;
  costsAmount: number;
  diemAmount: number;
  totalSettledAmount: number;
  isSplitAssigned: boolean;
  paymentOrigin?: DelegationPaymentOrigin;
  linkedAdvanceId?: string;
  linkedAdvanceAmount?: number;
  linkedAdvanceSummary?: DelegationAdvanceSummary;
  payoutTxId?: string; // Linked bank payout transaction
  payoutTxSummary?: SubledgerLinkedTxSummary;
  linkedDocumentIds?: string[]; // Linked accounting documents (reference / settled by delegation)
  linkedDocumentSummaries?: DelegationDocumentSummary[];
  /** Parallel grant allocations (each row assigns a portion of costs+diems to a grant) */
  grantAllocations?: GrantCostAllocation[];
  /** Twin NBP EUR/PLN rate used when allocating this PLN delegation to EUR grants */
  grantEurExchangeRate?: number;
  grantEurExchangeDate?: string;
  manualGrantEurExchangeRate?: boolean;

  // Legacy property aliases preserved on the prototype for backwards compatibility with older callers.
  get ticketsAmount(): number {
    return this.costsAmount;
  }
  set ticketsAmount(v: number) {
    this.costsAmount = Number(v) || 0;
  }

  get otherExpensesAmount(): number {
    return 0;
  }
  set otherExpensesAmount(v: number) {
    const extra = Number(v) || 0;
    if (extra !== 0) {
      this.costsAmount = Math.round(((Number(this.costsAmount) || 0) + extra) * 100) / 100;
    }
  }

  get attendeeName(): string {
    return this.recipientName;
  }
  set attendeeName(v: string) {
    this.recipientName = v;
  }

  get personName(): string {
    return this.recipientName;
  }
  set personName(v: string) {
    this.recipientName = v;
  }

  get delegationNumber(): string {
    return this.sequenceNumber;
  }
  set delegationNumber(v: string) {
    this.sequenceNumber = v;
  }

  get totalAmount(): number {
    return this.totalSettledAmount || this.requestedTotalAmount;
  }
  set totalAmount(v: number) {
    this.requestedTotalAmount = v;
  }

  get travelCost(): number {
    return this.costsAmount;
  }
  set travelCost(v: number) {
    this.costsAmount = Number(v) || 0;
  }

  get travelBudgetCode(): string | undefined {
    return this.expensesBudgetCode;
  }
  set travelBudgetCode(v: string | undefined) {
    this.expensesBudgetCode = v;
  }

  get budgetCode(): string | undefined {
    return this.expensesBudgetCode;
  }
  set budgetCode(v: string | undefined) {
    this.expensesBudgetCode = v;
  }

  get diemBudgetCode(): string | undefined {
    return this.diemsBudgetCode;
  }
  set diemBudgetCode(v: string | undefined) {
    this.diemsBudgetCode = v;
  }

  delegationFormAttachment?: DocumentAttachmentItem;
  ticketAttachments?: DocumentAttachmentItem[];
  otherReceipts?: DocumentAttachmentItem[];
  notes?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.sequenceNumber = this.clean(x.sequenceNumber || x.delegationNumber, String, '');
    this.recipientName = this.clean(x.recipientName || x.attendeeName || x.personName, String, '');
    this.recipientRole = this.clean(x.recipientRole, String, '');
    this.recipientAddress = this.clean(x.recipientAddress, String, '');
    this.recipientUserId = this.clean(x.recipientUserId, String, '');
    this.recipientEmail = this.clean(x.recipientEmail, String, '').trim().toLowerCase() || undefined;
    this.sourceRequestId = this.clean(x.sourceRequestId, String, '').trim() || undefined;
    this.recipientSection = this.clean(x.recipientSection, String, '');
    const rawDest = this.clean(x.destination, String, '').trim();
    const rawPurpose = this.clean(x.purpose, String, '').trim();
    this.purpose = rawPurpose || rawDest;
    // Prevent duplicate "Opis • Opis" values when legacy records stored purpose in destination.
    this.destination = rawDest && rawDest.toLowerCase() !== this.purpose.toLowerCase() ? rawDest : '';
    this.endDate = this.clean(x.endDate, String, '');
    this.receivedDate = this.clean(x.receivedDate || x.startDate || x.date, String, '');
    this.settledDate = this.clean(x.settledDate, String, '');
    this.iban = this.clean(x.iban, String, '').trim();
    this.swiftBic = this.clean(x.swiftBic, String, '');

    this.expensesBudgetCode = this.clean(x.expensesBudgetCode || x.travelBudgetCode || x.budgetCode, String, '').trim();
    this.diemsBudgetCode = this.clean(x.diemsBudgetCode || x.diemBudgetCode, String, '').trim();

    if (x.costsAmount !== undefined) {
      this.costsAmount = Math.round((this.clean(x.costsAmount, Number, 0) || 0) * 100) / 100;
    } else {
      const legacyTickets = this.clean(x.ticketsAmount ?? x.travelCost, Number, 0);
      const legacyOther = this.clean(x.otherExpensesAmount, Number, 0);
      this.costsAmount = Math.round(((Number(legacyTickets) || 0) + (Number(legacyOther) || 0)) * 100) / 100;
    }
    this.diemAmount = this.clean(x.diemAmount, Number, 0);
    this.totalSettledAmount = Math.round((this.costsAmount + this.diemAmount) * 100) / 100;
    this.requestedTotalAmount = this.clean(x.requestedTotalAmount ?? x.totalAmount, Number, this.totalSettledAmount);
    this.isSplitAssigned = Boolean(x.isSplitAssigned) || Boolean(this.expensesBudgetCode);
    const rawOrigin = String(x.paymentOrigin || '').toUpperCase();
    const rawLinkedAdvId = this.clean(x.linkedAdvanceId, String, '').trim();
    this.paymentOrigin = rawOrigin === 'ADVANCE' ? 'ADVANCE' : 'TRANSACTIONS';
    this.linkedAdvanceId = this.paymentOrigin === 'ADVANCE' ? rawLinkedAdvId : '';
    const rawAdvAmt = this.clean(x.linkedAdvanceAmount, Number, 0);
    this.linkedAdvanceAmount =
      this.paymentOrigin === 'ADVANCE' && this.linkedAdvanceId && rawAdvAmt > 0
        ? Math.round(rawAdvAmt * 100) / 100
        : 0;
    this.linkedAdvanceSummary =
      x.linkedAdvanceSummary && typeof x.linkedAdvanceSummary === 'object'
        ? {
            id: this.clean(x.linkedAdvanceSummary.id, String, ''),
            advanceNumber: this.clean(x.linkedAdvanceSummary.advanceNumber, String, ''),
            recipientName: this.clean(x.linkedAdvanceSummary.recipientName, String, ''),
            year: x.linkedAdvanceSummary.year ? this.clean(x.linkedAdvanceSummary.year, Number, 0) : undefined,
            currency: this.clean(x.linkedAdvanceSummary.currency, String, 'PLN')
          }
        : undefined;
    this.payoutTxId = this.clean(x.payoutTxId, String, '');
    this.payoutTxSummary = x.payoutTxSummary && typeof x.payoutTxSummary === 'object' ? { ...x.payoutTxSummary } : undefined;
    this.linkedDocumentIds = Array.isArray(x.linkedDocumentIds)
      ? Array.from(new Set(x.linkedDocumentIds.map((id: any) => String(id || '').trim()).filter(Boolean)))
      : [];
    this.linkedDocumentSummaries = Array.isArray(x.linkedDocumentSummaries) ? x.linkedDocumentSummaries : [];
    this.grantAllocations = normalizeGrantCostAllocations(x.grantAllocations);
    const gEurRate = Number(x.grantEurExchangeRate);
    const gEurDate = this.clean(x.grantEurExchangeDate, String, '').trim().substring(0, 10);
    if (Number.isFinite(gEurRate) && gEurRate > 0) {
      this.grantEurExchangeRate = gEurRate;
      this.grantEurExchangeDate = gEurDate || undefined;
    } else {
      this.grantEurExchangeRate = undefined;
      this.grantEurExchangeDate = undefined;
    }
    this.manualGrantEurExchangeRate = Boolean(x.manualGrantEurExchangeRate);

    this.delegationFormAttachment = x.delegationFormAttachment;
    this.ticketAttachments = Array.isArray(x.ticketAttachments) ? x.ticketAttachments : [];
    this.otherReceipts = Array.isArray(x.otherReceipts) ? x.otherReceipts : [];
    this.notes = this.clean(x.notes, String, '');
  }
}

/**
 * Returns total non-diem delegation costs, falling back cleanly for legacy `ticketsAmount`/`otherExpensesAmount` records.
 */
export function getDelegationCostsAmount(
  del?: {
    costsAmount?: number | null;
    ticketsAmount?: number | null;
    otherExpensesAmount?: number | null;
    travelCost?: number | null;
  } | null
): number {
  if (!del) return 0;
  if (del.costsAmount !== undefined && del.costsAmount !== null) {
    return Math.round((Number(del.costsAmount) || 0) * 100) / 100;
  }
  const legacy = (Number(del.ticketsAmount ?? del.travelCost) || 0) + (Number(del.otherExpensesAmount) || 0);
  return Math.round(legacy * 100) / 100;
}

/**
 * Formats a delegation's description cleanly without duplicating identical `purpose` and `destination` text.
 */
export function formatDelegationPurpose(
  del?: { destination?: string | null; purpose?: string | null } | null
): string {
  if (!del) return '';
  const purpose = String(del.purpose || '').trim();
  const dest = String(del.destination || '').trim();
  if (purpose && dest) {
    return purpose.toLowerCase() === dest.toLowerCase() ? purpose : `${purpose} • ${dest}`;
  }
  return purpose || dest;
}

// ==========================================
// 5. SECTION SUB-ACCOUNTS (HELD IN TRUST)
// ==========================================

export interface SectionPendingIssuedDocSummary {
  paymentDeadline: string;
  remainingPln: number;
}

export interface SectionOverdueSummary {
  overdueCount: number;
  overdueAmountPln: number;
}

/**
 * Evaluates overdue count and remaining PLN total from cached unpaid/partially-paid issued document deadlines.
 */
export function computeSectionOverdueSummary(
  pending: SectionPendingIssuedDocSummary[] | undefined,
  todayIso: string
): SectionOverdueSummary {
  if (!Array.isArray(pending) || pending.length === 0 || !todayIso) {
    return { overdueCount: 0, overdueAmountPln: 0 };
  }
  let overdueCount = 0;
  let overdueAmountPln = 0;
  for (const item of pending) {
    const deadline = String(item?.paymentDeadline || '').trim().substring(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(deadline) && deadline < todayIso) {
      overdueCount++;
      overdueAmountPln += Number(item?.remainingPln) || 0;
    }
  }
  return {
    overdueCount,
    overdueAmountPln: Math.round(overdueAmountPln * 100) / 100
  };
}

export class SectionSubAccount extends Resource {
  id: string;
  year: number;
  originYear?: number;
  sectionCode: string; // e.g. "s3city", "sAGH"
  sectionName: string;
  startingBalance: number;
  inflows: number; // legacy alias
  outflows: number; // legacy alias
  currentBalance: number;

  // Accounting summary fields
  txRevenues: number;
  txCosts: number;
  txBalance: number; // txRevenues - txCosts
  internalTransfersIn: number;
  internalTransfersOut: number;
  internalTransfersNet: number;
  delegationsTotal: number;
  operationsInflows: number; // txRevenues + internalTransfersIn
  operationsOutflows: number; // txCosts + internalTransfersOut + delegationsTotal
  operationsBalance: number; // operationsInflows - operationsOutflows
  saldo: number; // startingBalance + operationsBalance
  isActive: boolean;
  deactivatedAtYear?: number;
  notes?: string;
  /** ESN Accounts section code mapped to this subaccount (e.g. "PL-WROC-PWR") */
  esnAccountsSectionCode?: string;
  sectionNips: string[];
  universityName?: string;
  universityNips: string[];

  // Computed issued documents & overdue metadata (populated by section execution / cache)
  issuedDocsCount?: number;
  issuedDocsPendingDeadlines?: SectionPendingIssuedDocSummary[];
  overdueIssuedDocsCount?: number;
  overdueIssuedDocsAmountPln?: number;

  // Legacy property aliases preserved for backwards compatibility with older DynamoDB records and UI callers.
  get openingBalance(): number {
    return this.startingBalance;
  }
  set openingBalance(v: number) {
    this.startingBalance = v;
  }

  get totalInflows(): number {
    return this.inflows;
  }
  set totalInflows(v: number) {
    this.inflows = v;
  }

  get totalOutflows(): number {
    return this.outflows;
  }
  set totalOutflows(v: number) {
    this.outflows = v;
  }

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    const parsedOrigin = x.originYear !== undefined ? this.clean(x.originYear, Number, this.year) : this.year;
    this.originYear = Number.isFinite(parsedOrigin) && parsedOrigin >= FISCAL_YEAR_MIN ? Math.floor(parsedOrigin) : this.year;
    this.sectionCode = this.clean(x.sectionCode, String, '').trim();
    this.sectionName = this.clean(x.sectionName, String, '');
    this.startingBalance = this.clean(x.startingBalance !== undefined ? x.startingBalance : x.openingBalance, Number, 0);

    this.txRevenues = this.clean(x.txRevenues !== undefined ? x.txRevenues : x.inflows, Number, 0);
    this.txCosts = this.clean(x.txCosts !== undefined ? x.txCosts : x.outflows, Number, 0);
    this.txBalance = Math.round((this.txRevenues - this.txCosts) * 100) / 100;
    this.internalTransfersIn = this.clean(x.internalTransfersIn, Number, 0);
    this.internalTransfersOut = this.clean(x.internalTransfersOut, Number, 0);
    this.internalTransfersNet =
      x.internalTransfersNet !== undefined
        ? this.clean(x.internalTransfersNet, Number, 0)
        : Math.round((this.internalTransfersIn - this.internalTransfersOut) * 100) / 100;
    this.delegationsTotal = this.clean(x.delegationsTotal, Number, 0);
    this.operationsInflows =
      x.operationsInflows !== undefined
        ? this.clean(x.operationsInflows, Number, 0)
        : Math.round((this.txRevenues + this.internalTransfersIn) * 100) / 100;
    this.operationsOutflows =
      x.operationsOutflows !== undefined
        ? this.clean(x.operationsOutflows, Number, 0)
        : Math.round((this.txCosts + this.internalTransfersOut + this.delegationsTotal) * 100) / 100;
    this.operationsBalance =
      x.operationsBalance !== undefined
        ? this.clean(x.operationsBalance, Number, 0)
        : Math.round((this.txBalance + this.internalTransfersNet - this.delegationsTotal) * 100) / 100;
    this.saldo = Math.round((this.startingBalance + this.operationsBalance) * 100) / 100;

    this.inflows = this.operationsInflows;
    this.outflows = this.operationsOutflows;
    this.currentBalance = this.saldo;

    this.isActive = x.isActive !== false;
    this.deactivatedAtYear = x.deactivatedAtYear ? Number(x.deactivatedAtYear) : undefined;
    this.notes = this.clean(x.notes, String, '');
    const rawEsnCode = this.clean(x.esnAccountsSectionCode, String, '').trim().toUpperCase();
    this.esnAccountsSectionCode = rawEsnCode || undefined;
    this.sectionNips = normalizeNipList(x.sectionNips).slice(0, 1);
    this.universityName = this.clean(x.universityName, String, '');
    this.universityNips = normalizeNipList(x.universityNips).slice(0, 1);

    if (x.issuedDocsCount !== undefined && Number.isFinite(Number(x.issuedDocsCount))) {
      this.issuedDocsCount = Math.max(0, Math.round(Number(x.issuedDocsCount)));
    }
    if (Array.isArray(x.issuedDocsPendingDeadlines)) {
      this.issuedDocsPendingDeadlines = x.issuedDocsPendingDeadlines
        .filter((item: any) => item && /^\d{4}-\d{2}-\d{2}$/.test(String(item.paymentDeadline || '').trim().substring(0, 10)))
        .map((item: any) => ({
          paymentDeadline: String(item.paymentDeadline).trim().substring(0, 10),
          remainingPln: Math.round((Number(item.remainingPln) || 0) * 100) / 100
        }));
    }
    if (x.overdueIssuedDocsCount !== undefined && Number.isFinite(Number(x.overdueIssuedDocsCount))) {
      this.overdueIssuedDocsCount = Math.max(0, Math.round(Number(x.overdueIssuedDocsCount)));
    }
    if (x.overdueIssuedDocsAmountPln !== undefined && Number.isFinite(Number(x.overdueIssuedDocsAmountPln))) {
      this.overdueIssuedDocsAmountPln = Math.round(Number(x.overdueIssuedDocsAmountPln) * 100) / 100;
    }
  }

  getAllNips(): string[] {
    return Array.from(new Set([...(this.sectionNips || []), ...(this.universityNips || [])]));
  }
}

export function getSectionOriginYear(
  section: Pick<SectionSubAccount, 'year' | 'originYear'>
): number {
  const origin = Number(section?.originYear);
  if (Number.isFinite(origin) && origin >= FISCAL_YEAR_MIN) return Math.floor(origin);
  const yr = Number(section?.year);
  if (Number.isFinite(yr) && yr >= FISCAL_YEAR_MIN) return Math.floor(yr);
  return new Date().getFullYear();
}

export function isSectionVisibleInYear(
  section: Pick<SectionSubAccount, 'year' | 'originYear' | 'isActive' | 'deactivatedAtYear'>,
  targetYear: number
): boolean {
  if (!Number.isFinite(targetYear)) return true;
  const originYear = getSectionOriginYear(section);
  const recordYear = Number(section?.year) || originYear;

  if (originYear > targetYear && recordYear > targetYear) {
    return false;
  }

  const deactYear = Number(section?.deactivatedAtYear);
  if (
    section?.isActive === false &&
    Number.isFinite(deactYear) &&
    deactYear >= FISCAL_YEAR_MIN &&
    deactYear < targetYear
  ) {
    return false;
  }

  return true;
}

export class SectionProfileRecord extends Resource {
  id: string;
  subledgerType: string = 'section_profile';
  year: number = 0;
  sectionCode: string;
  sectionName: string;
  esnAccountsSectionCode?: string;
  sectionNips: string[];
  universityName?: string;
  universityNips: string[];

  // Computed issued documents & overdue metadata (populated by section execution / cache)
  issuedDocsCount?: number;
  issuedDocsPendingDeadlines?: SectionPendingIssuedDocSummary[];
  overdueIssuedDocsCount?: number;
  overdueIssuedDocsAmountPln?: number;
  updatedAt?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.sectionCode = this.clean(x.sectionCode, String, '').trim();
    const safeCode = this.sectionCode.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    this.id = this.clean(x.id, String, safeCode ? `profile_${safeCode}` : '');
    this.subledgerType = 'section_profile';
    this.year = 0;
    this.sectionName = this.clean(x.sectionName, String, '');
    const rawEsnCode = this.clean(x.esnAccountsSectionCode, String, '').trim().toUpperCase();
    this.esnAccountsSectionCode = rawEsnCode || undefined;
    this.sectionNips = normalizeNipList(x.sectionNips).slice(0, 1);
    this.universityName = this.clean(x.universityName, String, '');
    this.universityNips = normalizeNipList(x.universityNips).slice(0, 1);

    if (x.issuedDocsCount !== undefined && Number.isFinite(Number(x.issuedDocsCount))) {
      this.issuedDocsCount = Math.max(0, Math.round(Number(x.issuedDocsCount)));
    }
    if (Array.isArray(x.issuedDocsPendingDeadlines)) {
      this.issuedDocsPendingDeadlines = x.issuedDocsPendingDeadlines
        .filter((item: any) => item && /^\d{4}-\d{2}-\d{2}$/.test(String(item.paymentDeadline || '').trim().substring(0, 10)))
        .map((item: any) => ({
          paymentDeadline: String(item.paymentDeadline).trim().substring(0, 10),
          remainingPln: Math.round((Number(item.remainingPln) || 0) * 100) / 100
        }));
    }
    if (x.overdueIssuedDocsCount !== undefined && Number.isFinite(Number(x.overdueIssuedDocsCount))) {
      this.overdueIssuedDocsCount = Math.max(0, Math.round(Number(x.overdueIssuedDocsCount)));
    }
    if (x.overdueIssuedDocsAmountPln !== undefined && Number.isFinite(Number(x.overdueIssuedDocsAmountPln))) {
      this.overdueIssuedDocsAmountPln = Math.round(Number(x.overdueIssuedDocsAmountPln) * 100) / 100;
    }
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
  }
}

export interface KsefSyncRunSummary {
  runId?: string;
  runAt: string;
  trigger: 'SCHEDULE' | 'MANUAL';
  status: 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'ERROR';
  environment: string;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  skippedReason?: string;
  hasMore?: boolean;
  retryAfterSeconds?: number;
  error?: string;
}

export interface KsefSyncStateRecord {
  id: string;
  subledgerType: 'ksef_sync';
  year: 0;
  isRunning?: boolean;
  activeRunId?: string;
  activeTrigger?: 'SCHEDULE' | 'MANUAL';
  runningSince?: string;
  lockExpiresAt?: string;
  progressMessage?: string;
  lastSyncAt?: string;
  lastWatermarkSubject1?: string;
  lastWatermarkSubject2?: string;
  lastWatermarkSubject3?: string;
  ignoredKsefNumbers?: string[];
  lastStatus?: 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'ERROR';
  lastError?: string;
  recentRuns?: KsefSyncRunSummary[];
  updatedAt?: string;
}

// ==========================================
// 6. INTERNAL TRANSFERS
// ==========================================

export class InternalTransfer extends Resource {
  id: string;
  year: number;
  date: string;
  fromBudgetCode: string;
  toBudgetCode: string;
  fromCodeType?: 'BUDGET_LINE' | 'SUB_BUDGET' | 'SECTION' | 'OUT_OF_BUDGET';
  toCodeType?: 'BUDGET_LINE' | 'SUB_BUDGET' | 'SECTION' | 'OUT_OF_BUDGET';
  amount: number;
  justification: string;
  approvedBy: string;

  get title(): string {
    return this.justification;
  }
  set title(v: string) {
    this.justification = v;
  }

  get fromCode(): string {
    return this.fromBudgetCode;
  }
  set fromCode(v: string) {
    this.fromBudgetCode = v;
  }

  get toCode(): string {
    return this.toBudgetCode;
  }
  set toCode(v: string) {
    this.toBudgetCode = v;
  }

  get transferDate(): string {
    return this.date;
  }
  set transferDate(v: string) {
    this.date = v;
  }

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.date = this.clean(x.date, String, new Date().toISOString().substring(0, 10));
    this.fromBudgetCode = this.clean(x.fromBudgetCode, String, '');
    this.toBudgetCode = this.clean(x.toBudgetCode, String, '');
    this.fromCodeType = this.clean(x.fromCodeType, String, 'BUDGET_LINE') as any;
    this.toCodeType = this.clean(x.toCodeType, String, 'BUDGET_LINE') as any;
    this.amount = this.clean(x.amount, Number, 0);
    this.justification = this.clean(x.justification || x.title, String, '');
    this.approvedBy = this.clean(x.approvedBy, String, '');
  }
}

// ==========================================
// 7. TERM DEPOSITS
// ==========================================

export interface TermDepositCapitalization {
  date: string;
  ratePct?: number;
  amount: number;
  isSettled?: boolean;
}

export type TermDepositCapitalizationUnit = 'AT_MATURITY' | 'DAYS' | 'WEEKS' | 'MONTHS' | 'YEARS';

const CAPITALIZATION_UNITS: ReadonlySet<string> = new Set([
  'AT_MATURITY',
  'DAYS',
  'WEEKS',
  'MONTHS',
  'YEARS'
]);

export class TermDeposit extends Resource {
  id: string;
  year: number;
  endedAtYear?: number;
  bankName: string;
  principalAmount: number;
  currency: Currency;
  interestRate: number; // e.g. 5.25 (%)
  capitalizationIntervalUnit: TermDepositCapitalizationUnit;
  capitalizationIntervalValue?: number; // e.g. 3 when unit is MONTHS
  startDate: string;
  maturityDate: string;
  capitalizedInterest: number;
  capitalizations: TermDepositCapitalization[];
  interestBudgetLineCode?: string;
  status: 'ACTIVE' | 'CLOSED' | 'MATURED' | 'BROKEN';
  notes?: string;

  get name(): string {
    return this.bankName;
  }
  set name(v: string) {
    this.bankName = v;
  }

  get accruedInterest(): number {
    return this.capitalizedInterest;
  }
  set accruedInterest(v: number) {
    this.capitalizedInterest = v;
  }

  get currentBalance(): number {
    if (this.status && this.status !== 'ACTIVE') return 0;
    return Math.round(((Number(this.principalAmount) || 0) + (Number(this.capitalizedInterest) || 0)) * 100) / 100;
  }

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.bankName = this.clean(x.bankName || x.name, String, 'Erste Bank Polska');
    this.principalAmount = this.clean(x.principalAmount, Number, 0);
    this.currency = (this.clean(x.currency, String, 'PLN') === 'EUR' ? 'EUR' : 'PLN') as Currency;
    this.interestRate = this.clean(x.interestRate, Number, 0);
    this.startDate = this.clean(x.startDate, String, '');
    this.maturityDate = this.clean(x.maturityDate, String, '');

    this.capitalizations = Array.isArray(x.capitalizations)
      ? x.capitalizations.map((cap: any) => ({
          date: this.clean(cap.date, String, ''),
          ratePct: this.clean(cap.ratePct, Number, 0),
          amount: this.clean(cap.amount, Number, 0),
          isSettled: cap.isSettled !== false
        }))
      : [];

    const rawUnit = typeof x.capitalizationIntervalUnit === 'string' ? x.capitalizationIntervalUnit.trim() : '';
    if (CAPITALIZATION_UNITS.has(rawUnit)) {
      this.capitalizationIntervalUnit = rawUnit as TermDepositCapitalizationUnit;
    } else if (x.capitalizationPeriod === 'QUARTERLY' || this.capitalizations.length > 0) {
      this.capitalizationIntervalUnit = 'MONTHS';
    } else {
      this.capitalizationIntervalUnit = 'AT_MATURITY';
    }

    if (this.capitalizationIntervalUnit === 'AT_MATURITY') {
      this.capitalizationIntervalValue = undefined;
    } else {
      const parsedVal = Number(x.capitalizationIntervalValue);
      this.capitalizationIntervalValue =
        Number.isFinite(parsedVal) && parsedVal >= 1
          ? Math.round(parsedVal)
          : 3;
    }

    const sumCaps = this.capitalizations.reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
    const hasCustomTotal = x.capitalizedInterest !== undefined && x.capitalizedInterest !== null
      ? x.capitalizedInterest
      : x.accruedInterest;
    this.capitalizedInterest =
      this.capitalizationIntervalUnit !== 'AT_MATURITY' && this.capitalizations.length > 0
        ? Math.round(sumCaps * 100) / 100
        : this.clean(hasCustomTotal, Number, sumCaps);
    this.interestBudgetLineCode = this.clean(x.interestBudgetLineCode, String, '');
    this.status = this.clean(x.status, String, 'ACTIVE') as 'ACTIVE' | 'CLOSED' | 'MATURED' | 'BROKEN';
    const rawEndedYear = Number(x.endedAtYear);
    this.endedAtYear =
      this.status !== 'ACTIVE' && Number.isFinite(rawEndedYear) && rawEndedYear > 1900
        ? Math.round(rawEndedYear)
        : undefined;
    this.notes = this.clean(x.notes, String, '');
  }
}

export function extractIsoYear(dateStr: unknown): number | undefined {
  if (typeof dateStr !== 'string') return undefined;
  const match = /^(\d{4})-\d{2}-\d{2}/.exec(dateStr.trim());
  return match ? Number(match[1]) : undefined;
}

export function getTermDepositOriginYear(deposit: Pick<TermDeposit, 'year' | 'startDate'>): number {
  const startYear = extractIsoYear(deposit.startDate);
  if (startYear && Number.isFinite(startYear)) return startYear;
  return Number(deposit.year) || new Date().getFullYear();
}

export function isTermDepositVisibleInYear(
  deposit: Pick<TermDeposit, 'year' | 'startDate' | 'maturityDate' | 'status' | 'endedAtYear'>,
  targetYear: number
): boolean {
  if (!Number.isFinite(targetYear)) return true;
  const originYear = getTermDepositOriginYear(deposit);
  const recordYear = Number(deposit.year) || originYear;

  if (originYear > targetYear && recordYear > targetYear) {
    return false;
  }

  if (originYear === targetYear || recordYear === targetYear) {
    return true;
  }

  // Carried forward from an earlier year (< targetYear)
  if (!deposit.status || deposit.status === 'ACTIVE') {
    return true;
  }

  const endedYear =
    (Number.isFinite(Number(deposit.endedAtYear)) && Number(deposit.endedAtYear) > 1900
      ? Number(deposit.endedAtYear)
      : undefined) ||
    extractIsoYear(deposit.maturityDate) ||
    recordYear;

  return endedYear >= targetYear;
}

export interface TermDepositYearAmounts {
  openingPrincipal: number;
  yearInterest: number;
  currentBalance: number;
}

/**
 * Computes effective deposit status as of `asOfDate` (if provided). A deposit that matured
 * or ended after `asOfDate` is treated as still ACTIVE on that cutoff date.
 */
export function getTermDepositEffectiveStatus(
  deposit: Pick<TermDeposit, 'year' | 'status' | 'endedAtYear' | 'startDate' | 'maturityDate'>,
  asOfDate?: string
): TermDeposit['status'] {
  const rawStatus = deposit.status || 'ACTIVE';
  if (!asOfDate || rawStatus === 'ACTIVE') return rawStatus;
  const cutoff = asOfDate.substring(0, 10);
  if (!cutoff) return rawStatus;
  const cutoffYear = extractIsoYear(cutoff) || Number(deposit.year) || new Date().getFullYear();
  const matDate = (deposit.maturityDate || '').substring(0, 10);
  const endYear =
    Number(deposit.endedAtYear) || extractIsoYear(matDate) || Number(deposit.year) || cutoffYear;
  if (endYear > cutoffYear) return 'ACTIVE';
  if (rawStatus === 'MATURED' && matDate && matDate > cutoff) return 'ACTIVE';
  return rawStatus;
}

/**
 * Computes a deposit's opening principal for `targetYear` (initial principal plus settled
 * capitalizations from earlier years), interest recognized solely within `targetYear`, and
 * current balance for active deposits (optionally restricted to `asOfDate`).
 */
export function getTermDepositYearAmounts(
  deposit: Pick<
    TermDeposit,
    'year' | 'principalAmount' | 'capitalizedInterest' | 'capitalizations' | 'startDate' | 'maturityDate' | 'status' | 'endedAtYear'
  >,
  targetYear: number,
  asOfDate?: string
): TermDepositYearAmounts {
  const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
  const cutoff = asOfDate ? asOfDate.substring(0, 10) : '';
  const basePrincipal = Number(deposit.principalAmount) || 0;
  const caps = Array.isArray(deposit.capitalizations) ? deposit.capitalizations : [];

  let priorInterest = 0;
  let yearInterest = 0;

  if (caps.length > 0) {
    for (const cap of caps) {
      if (cap.isSettled === false) continue;
      const amt = Number(cap.amount) || 0;
      if (!amt) continue;
      const capDate = (cap.date || '').substring(0, 10);
      if (cutoff && capDate && capDate > cutoff) continue;
      const capYear = extractIsoYear(capDate) || Number(deposit.year) || targetYear;
      if (capYear < targetYear) {
        priorInterest += amt;
      } else if (capYear === targetYear) {
        yearInterest += amt;
      }
    }
  } else {
    const singleAmt = Number(deposit.capitalizedInterest) || 0;
    if (singleAmt) {
      const interestYear =
        deposit.status && deposit.status !== 'ACTIVE' && deposit.endedAtYear
          ? Number(deposit.endedAtYear)
          : extractIsoYear(deposit.maturityDate) || Number(deposit.year) || targetYear;
      const matDate = (deposit.maturityDate || '').substring(0, 10);
      const startDate = (deposit.startDate || '').substring(0, 10);
      const recognitionDate = matDate || startDate || `${interestYear}-01-01`;

      if (!cutoff || !recognitionDate || recognitionDate <= cutoff) {
        if (interestYear < targetYear) {
          priorInterest += singleAmt;
        } else if (interestYear === targetYear) {
          yearInterest += singleAmt;
        }
      }
    }
  }

  const openingPrincipal = round2(basePrincipal + priorInterest);
  const roundedYearInterest = round2(yearInterest);
  const effectiveStatus = cutoff ? getTermDepositEffectiveStatus(deposit, cutoff) : (deposit.status || 'ACTIVE');
  const endYear =
    effectiveStatus && effectiveStatus !== 'ACTIVE'
      ? Number(deposit.endedAtYear) || extractIsoYear(deposit.maturityDate) || Number(deposit.year) || targetYear
      : undefined;
  const isClosedInTargetYear = Boolean(effectiveStatus && effectiveStatus !== 'ACTIVE' && endYear !== undefined && targetYear >= endYear);
  const currentBalance = isClosedInTargetYear ? 0 : round2(openingPrincipal + roundedYearInterest);

  return {
    openingPrincipal,
    yearInterest: roundedYearInterest,
    currentBalance
  };
}

// ==========================================
// 7. DOCUMENT COMPENSATIONS (MUTUAL OFFSETTING)
// ==========================================

export interface CompensationLineItem {
  docId: string;
  year: number;
  documentType: AccountingDocumentType; // 'COST' | 'REVENUE'
  invoiceNumber: string;
  issuedOn?: string;
  currency: string;
  /** Positive offset amount in the document's currency */
  compensatedAmount: number;
}

export class DocumentCompensationRecord extends Resource {
  id: string;
  year: number;
  compensationNumber?: string;
  compensationDate?: string;
  counterpartyName: string;
  counterpartyTaxId?: string;
  currency: Currency;
  costItems: CompensationLineItem[];
  revenueItems: CompensationLineItem[];
  totalCompensatedAmount: number;
  attachments?: DocumentAttachmentItem[];
  notes?: string;
  createdAt?: string;
  updatedAt?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.compensationNumber = this.clean(x.compensationNumber, String, '').trim();
    this.compensationDate = this.clean(x.compensationDate, String, '').substring(0, 10);
    this.counterpartyName = this.clean(x.counterpartyName, String, '').trim();
    this.counterpartyTaxId = normalizeTaxId(this.clean(x.counterpartyTaxId, String, ''));
    this.currency = (this.clean(x.currency, String, 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN') as Currency;

    const cleanItems = (arr: any, fallbackType: AccountingDocumentType): CompensationLineItem[] =>
      Array.isArray(arr)
        ? arr
            .filter((item: any) => item && item.docId)
            .map((item: any) => ({
              docId: this.clean(item.docId, String, '').trim(),
              year: this.clean(item.year, Number, this.year),
              documentType: (item.documentType === 'REVENUE' ? 'REVENUE' : fallbackType) as AccountingDocumentType,
              invoiceNumber: this.clean(item.invoiceNumber, String, ''),
              issuedOn: this.clean(item.issuedOn, String, ''),
              currency: this.clean(item.currency, String, this.currency).toUpperCase(),
              compensatedAmount: Math.round((this.clean(item.compensatedAmount, Number, 0) || 0) * 100) / 100
            }))
        : [];

    this.costItems = cleanItems(x.costItems, 'COST');
    this.revenueItems = cleanItems(x.revenueItems, 'REVENUE');

    const costSum = Math.round(this.costItems.reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0) * 100) / 100;
    this.totalCompensatedAmount = this.clean(x.totalCompensatedAmount, Number, costSum);

    this.attachments = Array.isArray(x.attachments) ? x.attachments : [];
    this.notes = this.clean(x.notes, String, '');
    this.createdAt = x.createdAt ? String(x.createdAt) : undefined;
    this.updatedAt = x.updatedAt ? String(x.updatedAt) : undefined;

    if (!this.compensationDate) {
      this.compensationDate = getCompensationEffectiveDate(this);
    }
  }
}

/**
 * Resolves the effective sort/display date of a compensation from the latest
 * compensated invoice `issuedOn` date, falling back to `compensationDate` or `updatedAt`.
 */
export function getCompensationEffectiveDate(comp: {
  costItems?: CompensationLineItem[];
  revenueItems?: CompensationLineItem[];
  compensationDate?: string;
  updatedAt?: string;
}): string {
  const invoiceDates = [...(comp.costItems || []), ...(comp.revenueItems || [])]
    .map((item) => String(item?.issuedOn || '').trim().substring(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  if (invoiceDates.length > 0) {
    return invoiceDates[invoiceDates.length - 1];
  }
  const manual = String(comp.compensationDate || '').trim().substring(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(manual)) {
    return manual;
  }
  return String(comp.updatedAt || '').trim().substring(0, 10);
}

/**
 * Scales a compensation side's line items down sequentially so their total equals `targetTotal`
 * when the two sides of a mutual compensation differ.
 */
export function scaleCompensationSideToTarget(
  items: CompensationLineItem[],
  targetTotal: number
): CompensationLineItem[] {
  const target = Math.max(0, Math.round((Number(targetTotal) || 0) * 100) / 100);
  const currentSum = Math.round(items.reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0) * 100) / 100;
  if (currentSum <= target + 0.005 || items.length === 0) {
    return items.map((i) => ({ ...i }));
  }

  let remaining = target;
  return items.map((item, idx) => {
    const raw = Math.max(0, Math.round((Number(item.compensatedAmount) || 0) * 100) / 100);
    const nextAmt =
      idx === items.length - 1
        ? Math.max(0, Math.round(remaining * 100) / 100)
        : Math.max(0, Math.round(Math.min(raw, remaining) * 100) / 100);
    remaining = Math.max(0, Math.round((remaining - nextAmt) * 100) / 100);
    return { ...item, compensatedAmount: nextAmt };
  });
}

// ==========================================
// 9. GRANTS
// ==========================================

export class GrantRecord extends Resource {
  id: string;
  year: number;
  code: string;
  name: string;
  grantor?: string;
  agreementNumber?: string;
  startDate: string;
  endDate: string;
  currency: GrantCurrency;
  calculationMode: GrantCalculationMode;
  status: GrantStatus;
  settledDate?: string;
  description?: string;

  budgetItems: GrantBudgetItem[];
  offerAttachments: DocumentAttachmentItem[];
  contractAttachments: DocumentAttachmentItem[];
  reportAttachments: DocumentAttachmentItem[];

  payoutTxLinks: GrantLinkedTransaction[];
  payoutTxSummaries?: SubledgerLinkedTxSummary[];

  // Live / computed execution aggregates
  totalGrantPlanned: number;
  totalOwnFundsPlanned: number;
  totalFromGrantExecuted: number;
  totalOwnFundsExecuted: number;
  totalReceivedPayouts: number;
  linkedDocumentsCount?: number;
  linkedDelegationsCount?: number;
  linkedCosts?: GrantLinkedCostSummary[];

  updatedAt?: string;
  createdAt?: string;

  get isSettled(): boolean {
    return this.status === 'SETTLED';
  }

  get totalBudgetPlanned(): number {
    return roundGrant2((Number(this.totalGrantPlanned) || 0) + (Number(this.totalOwnFundsPlanned) || 0));
  }

  get totalExecuted(): number {
    return roundGrant2((Number(this.totalFromGrantExecuted) || 0) + (Number(this.totalOwnFundsExecuted) || 0));
  }

  get remainingGrantFunds(): number {
    return roundGrant2((Number(this.totalGrantPlanned) || 0) - (Number(this.totalFromGrantExecuted) || 0));
  }

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  private normalizeAttachments(list: any, fallbackPrefix: string): DocumentAttachmentItem[] {
    if (!Array.isArray(list)) return [];
    return list
      .filter((att) => att && typeof att === 'object' && (att.s3Key || att.url || att.fileName || att.name))
      .map((att, idx) => {
        const fName = this.clean(att.fileName || att.name, String, `${fallbackPrefix}_${idx + 1}.pdf`);
        return {
          fileId: this.clean(att.fileId, String, `${fallbackPrefix}_${Date.now()}_${idx}`),
          fileName: fName,
          name: fName,
          fileSize: this.clean(att.fileSize, Number, 0),
          contentType: this.clean(att.contentType, String, 'application/pdf'),
          s3Key: this.clean(att.s3Key, String, ''),
          url: this.clean(att.url, String, ''),
          uploadedAt: this.clean(att.uploadedAt, String, new Date().toISOString())
        };
      });
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.code = this.clean(x.code, String, '').trim();
    this.name = this.clean(x.name, String, '').trim();
    this.grantor = this.clean(x.grantor, String, '').trim();
    this.agreementNumber = this.clean(x.agreementNumber, String, '').trim();
    this.startDate = this.clean(x.startDate, String, '').trim().substring(0, 10);
    this.endDate = this.clean(x.endDate, String, '').trim().substring(0, 10);
    const derivedYear = extractIsoYearFromDate(this.startDate);
    this.year = this.clean(x.year, Number, derivedYear || new Date().getFullYear());

    this.currency = (String(x.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN') as GrantCurrency;
    this.calculationMode = (String(x.calculationMode || 'GROSS').toUpperCase() === 'NET' ? 'NET' : 'GROSS') as GrantCalculationMode;
    this.status = (String(x.status || 'OPEN').toUpperCase() === 'SETTLED' ? 'SETTLED' : 'OPEN') as GrantStatus;
    this.settledDate =
      this.status === 'SETTLED'
        ? this.clean(x.settledDate, String, '').trim().substring(0, 10) || undefined
        : undefined;
    this.description = this.clean(x.description, String, '').trim();

    this.budgetItems = Array.isArray(x.budgetItems)
      ? x.budgetItems
          .filter((bi: any) => bi && typeof bi === 'object')
          .map((bi: any, idx: number) => ({
            id: this.clean(bi.id, String, `gi_${idx + 1}`).trim(),
            code: this.clean(bi.code, String, '').trim() || undefined,
            name: this.clean(bi.name, String, '').trim(),
            description: this.clean(bi.description, String, '').trim() || undefined,
            grantPlannedAmount: roundGrant2(this.clean(bi.grantPlannedAmount, Number, 0)),
            ownFundsPlannedAmount: roundGrant2(this.clean(bi.ownFundsPlannedAmount, Number, 0)),
            ...(bi.fromGrantExecuted !== undefined ? { fromGrantExecuted: roundGrant2(Number(bi.fromGrantExecuted) || 0) } : {}),
            ...(bi.ownFundsExecuted !== undefined ? { ownFundsExecuted: roundGrant2(Number(bi.ownFundsExecuted) || 0) } : {}),
            ...(bi.totalExecuted !== undefined ? { totalExecuted: roundGrant2(Number(bi.totalExecuted) || 0) } : {}),
            ...(bi.remainingGrantPlanned !== undefined
              ? { remainingGrantPlanned: roundGrant2(Number(bi.remainingGrantPlanned) || 0) }
              : {})
          }))
      : [];

    this.offerAttachments = this.normalizeAttachments(x.offerAttachments, 'offer');
    this.contractAttachments = this.normalizeAttachments(x.contractAttachments, 'contract');
    this.reportAttachments = this.normalizeAttachments(x.reportAttachments, 'report');

    this.payoutTxLinks = Array.isArray(x.payoutTxLinks)
      ? x.payoutTxLinks
          .filter((l: any) => l && typeof l === 'object' && String(l.txId || '').trim())
          .map((l: any) => {
            const rateNum = Number(l.exchangeRate);
            const txCurr = l.txCurrency
              ? ((String(l.txCurrency).toUpperCase() === 'EUR' ? 'EUR' : 'PLN') as GrantCurrency)
              : undefined;
            return {
              txId: this.clean(l.txId, String, '').trim(),
              amount: roundGrant2(Number(l.amount) || 0),
              ...(l.txAmount !== undefined ? { txAmount: roundGrant2(Number(l.txAmount) || 0) } : {}),
              ...(txCurr ? { txCurrency: txCurr } : {}),
              ...(Number.isFinite(rateNum) && rateNum > 0 ? { exchangeRate: rateNum } : {}),
              ...(l.exchangeDate ? { exchangeDate: String(l.exchangeDate).trim().substring(0, 10) } : {}),
              ...(l.manualExchangeRate ? { manualExchangeRate: true } : {}),
              ...(l.note ? { note: String(l.note).trim() } : {})
            };
          })
      : [];

    this.payoutTxSummaries = Array.isArray(x.payoutTxSummaries)
      ? x.payoutTxSummaries.map((s: any) => ({ ...s }))
      : undefined;

    const sumGrantPlanned = this.budgetItems.reduce((s, bi) => s + (Number(bi.grantPlannedAmount) || 0), 0);
    const sumOwnPlanned = this.budgetItems.reduce((s, bi) => s + (Number(bi.ownFundsPlannedAmount) || 0), 0);
    this.totalGrantPlanned = roundGrant2(
      x.totalGrantPlanned !== undefined ? Number(x.totalGrantPlanned) || 0 : sumGrantPlanned
    );
    this.totalOwnFundsPlanned = roundGrant2(
      x.totalOwnFundsPlanned !== undefined ? Number(x.totalOwnFundsPlanned) || 0 : sumOwnPlanned
    );
    this.totalFromGrantExecuted = roundGrant2(Number(x.totalFromGrantExecuted) || 0);
    this.totalOwnFundsExecuted = roundGrant2(Number(x.totalOwnFundsExecuted) || 0);
    const sumPayouts = this.payoutTxLinks.reduce((s, l) => s + (Number(l.amount) || 0), 0);
    this.totalReceivedPayouts = roundGrant2(
      x.totalReceivedPayouts !== undefined ? Number(x.totalReceivedPayouts) || 0 : sumPayouts
    );
    this.linkedDocumentsCount = x.linkedDocumentsCount !== undefined ? Number(x.linkedDocumentsCount) || 0 : undefined;
    this.linkedDelegationsCount =
      x.linkedDelegationsCount !== undefined ? Number(x.linkedDelegationsCount) || 0 : undefined;
    this.linkedCosts = Array.isArray(x.linkedCosts) ? x.linkedCosts.map((c: any) => ({ ...c })) : undefined;
    this.updatedAt = this.clean(x.updatedAt, String, '') || undefined;
    this.createdAt = this.clean(x.createdAt, String, '') || undefined;
  }
}
