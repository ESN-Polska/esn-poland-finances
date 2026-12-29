import { Resource } from 'idea-toolbox';
import { Currency } from './financial-request.model';
import { matchesSearch, normalizeSearchText } from './search.util';
import { matchesAmountRange } from './amount-filter.util';
import { DocumentAttachmentItem } from './accounting-document.model';

export type TransactionAccountType = 'BANK' | 'CASH';
export type TransactionRecordSource = 'CSV_IMPORT' | 'MANUAL' | 'CASH_DESK';
export type BankTransactionDirection = 'INFLOW' | 'OUTFLOW';
export type TransactionReconciliationStatus = 'UNLINKED' | 'MATCHED' | 'DISCREPANCY' | 'DIRECT_CODED';
export type TransactionSettlementTargetType =
  | 'DOCUMENT'
  | 'FISCAL_DAILY_REPORT'
  | 'ADVANCE'
  | 'DELEGATION'
  | 'DIRECT_BUDGET_LINE'
  | 'BANK_TRANSACTION';

export interface DirectCodeSplitItem {
  id: string;
  code: string;
  codeType: 'BUDGET_CODE' | 'MEETING_CODE' | 'SECTION_CODE' | 'OUT_OF_BUDGET_CODE';
  amount: number;
  description?: string;
}

export interface TransactionSettlement {
  settlementId: string;
  targetType: TransactionSettlementTargetType;
  /** Target entity ID (documentId, dailyReportId, advanceId, or budgetCode) */
  targetId: string;
  /** Identifier label (invoice number, report code, or budget line code) */
  targetLabel: string;
  /** Amount allocated from this transaction to the target entity (in tx.currency) */
  allocatedAmount: number;
  /** Optional target-currency coverage amount when target currency differs from tx.currency */
  targetAllocatedAmount?: number;
  /** Target entity currency when different from tx.currency */
  targetCurrency?: string;
  notes?: string;
}

export function getRemainingUnallocatedTransactionAmount(
  tx: Partial<BankTransactionRecord> | undefined | null
): number {
  if (!tx) return 0;
  const absAmount = Math.abs(Number(tx.amount) || 0);
  if (typeof (tx as any).getTotalAllocatedAmount === 'function') {
    return Math.max(0, Math.round((absAmount - (tx as any).getTotalAllocatedAmount()) * 100) / 100);
  }
  const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0);
  const hasDirectSplits = Boolean(tx.directCodeSplits && tx.directCodeSplits.length > 0);
  const totalSettlements = (tx.settlements || []).reduce((acc, s) => acc + (Number(s.allocatedAmount) || 0), 0);
  const totalDirectSplits = hasDirectSplits
    ? (tx.directCodeSplits || []).reduce((acc, sp) => acc + (Number(sp.amount) || 0), 0)
    : !hasSettlements && tx.directBudgetCode
    ? absAmount
    : 0;
  return Math.max(0, Math.round((absAmount - totalSettlements - totalDirectSplits) * 100) / 100);
}

export class BankTransactionRecord extends Resource {
  id: string; // Deterministic hash
  year: number;
  accountType: TransactionAccountType;
  accountIban: string;
  currency: Currency;
  exchangeRate?: number;
  exchangeDate?: string;

  bookingDate: string; // ISO YYYY-MM-DD
  operationDate: string; // ISO YYYY-MM-DD
  transferTitle: string;
  partyName: string;
  partyAccount: string;

  /** Cash desk sequential voucher number (e.g. 'KP 1/2026', 'KW 2/2026') when accountType === 'CASH' */
  cashOperationNumber?: string;
  /** Optional preparer display name stored on the voucher */
  issuedByName?: string;
  /** Optional approver display name stored on the voucher */
  approvedByName?: string;
  source?: TransactionRecordSource;
  /** Supporting attachments stored in S3 (e.g. signed KW scan or fiscal proof) */
  attachments?: DocumentAttachmentItem[];

  /** Signed amount: positive = Inflow, negative = Outflow */
  amount: number;
  direction: BankTransactionDirection;
  balanceAfter?: number;
  statementSequenceNumber: number;

  reconciliationStatus: TransactionReconciliationStatus;
  settlements: TransactionSettlement[];

  /** Direct budget line code for uninvoiced movements (e.g. 'admin-bank', 'przychody-finansowe') */
  directBudgetCode?: string;
  /** Direct multi-code split allocations for un-invoiced transactions */
  directCodeSplits?: DirectCodeSplitItem[];
  /** Computed badges for grants referencing this transaction as a payout tranche */
  linkedGrantSummaries?: Array<{
    grantId: string;
    grantCode: string;
    grantName: string;
    grantCurrency: string;
    amount: number;
    status: string;
    year: number;
  }>;

  /** Batch reference of the CSV file import */
  importBatchId: string;
  createdAt: string;
  updatedAt: string;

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
    const rawAccountType = String(x.accountType || '').trim().toUpperCase();
    const rawSource = String(x.source || '').trim().toUpperCase();
    this.accountType = rawAccountType === 'CASH' || rawSource === 'CASH_DESK' ? 'CASH' : 'BANK';
    this.accountIban = this.accountType === 'CASH' ? 'CASH_PLN' : this.clean(x.accountIban, String, '').trim();
    this.currency = (
      this.accountType === 'CASH'
        ? 'PLN'
        : this.clean(x.currency, String, 'PLN') === 'EUR'
        ? 'EUR'
        : 'PLN'
    ) as Currency;
    if (this.currency === 'EUR') {
      const rate = this.clean(x.exchangeRate, Number, 0);
      const rateDate = this.clean(x.exchangeDate, String, '').substring(0, 10);
      this.exchangeRate = rate > 0 ? rate : undefined;
      this.exchangeDate = rateDate || undefined;
    } else {
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
    }

    if (rawSource === 'CSV_IMPORT' || rawSource === 'MANUAL' || rawSource === 'CASH_DESK') {
      this.source = rawSource as TransactionRecordSource;
    } else {
      this.source = this.accountType === 'CASH' ? 'CASH_DESK' : undefined;
    }
    const rawOpNo = this.clean(x.cashOperationNumber, String, '').trim();
    this.cashOperationNumber = rawOpNo || undefined;
    const rawIssuedBy = this.clean(x.issuedByName, String, '').trim();
    this.issuedByName = rawIssuedBy || undefined;
    const rawApprovedBy = this.clean(x.approvedByName, String, '').trim();
    this.approvedByName = rawApprovedBy || undefined;
    this.attachments = Array.isArray(x.attachments)
      ? x.attachments
          .filter((att: any) => att && typeof att === 'object')
          .map((att: any) => ({
            fileId: this.clean(att.fileId, String, undefined),
            fileName: this.clean(att.fileName || att.name, String, undefined),
            name: this.clean(att.name || att.fileName, String, undefined),
            fileSize: att.fileSize !== undefined ? this.clean(att.fileSize, Number, undefined) : undefined,
            contentType: this.clean(att.contentType, String, undefined),
            s3Key: this.clean(att.s3Key, String, undefined),
            url: this.clean(att.url, String, undefined),
            uploadedAt: this.clean(att.uploadedAt, String, undefined),
            ocrS3Key: this.clean(att.ocrS3Key, String, undefined),
            ocrUrl: this.clean(att.ocrUrl, String, undefined)
          }))
      : undefined;

    this.bookingDate = this.clean(x.bookingDate, String, '');
    this.operationDate = this.clean(x.operationDate, String, this.bookingDate);
    this.transferTitle = BankTransactionRecord.fixPolishMojibake(this.clean(x.transferTitle, String, ''));
    this.partyName = BankTransactionRecord.fixPolishMojibake(this.clean(x.partyName, String, ''));
    this.partyAccount = this.clean(x.partyAccount, String, '');

    this.amount = this.clean(x.amount, Number, 0);
    this.direction = this.amount >= 0 ? 'INFLOW' : 'OUTFLOW';
    if (x.balanceAfter !== undefined && x.balanceAfter !== null && x.balanceAfter !== '' && !isNaN(Number(x.balanceAfter))) {
      this.balanceAfter = Number(x.balanceAfter);
    } else {
      this.balanceAfter = undefined;
    }
    this.statementSequenceNumber = this.clean(x.statementSequenceNumber, Number, 0);

    this.settlements = Array.isArray(x.settlements)
      ? x.settlements.map((st: any, idx: number) => ({
          settlementId: this.clean(st.settlementId, String, `st_${idx + 1}`),
          targetType: this.clean(st.targetType, String, 'DOCUMENT') as TransactionSettlementTargetType,
          targetId: this.clean(st.targetId, String),
          targetLabel: this.clean(st.targetLabel, String, ''),
          allocatedAmount: this.clean(st.allocatedAmount, Number, 0),
          ...(st.targetAllocatedAmount !== undefined
            ? { targetAllocatedAmount: this.clean(st.targetAllocatedAmount, Number, 0) }
            : {}),
          ...(st.targetCurrency
            ? { targetCurrency: this.clean(st.targetCurrency, String, '').toUpperCase() }
            : {}),
          notes: this.clean(st.notes, String, '')
        }))
      : [];

    this.directBudgetCode = this.clean(x.directBudgetCode, String, '').trim();

    this.directCodeSplits = Array.isArray(x.directCodeSplits)
      ? x.directCodeSplits.map((sp: any, idx: number) => ({
          id: this.clean(sp.id, String, `sp_${idx + 1}`),
          code: this.clean(sp.code, String, '').trim(),
          codeType: (sp.codeType === 'MEETING_CODE'
            ? 'MEETING_CODE'
            : sp.codeType === 'SECTION_CODE'
            ? 'SECTION_CODE'
            : sp.codeType === 'OUT_OF_BUDGET_CODE'
            ? 'OUT_OF_BUDGET_CODE'
            : 'BUDGET_CODE') as any,
          amount: this.clean(sp.amount, Number, 0),
          description: this.clean(sp.description, String, '')
        }))
      : [];

    this.recomputeReconciliationStatus();

    this.notes = this.clean(x.notes, String, '');
    this.isFlagged = Boolean(x.isFlagged);
    if (x.isBankFeeOrInterest !== undefined) {
      this.isBankFeeOrInterest = Boolean(x.isBankFeeOrInterest);
    }
    this.linkedGrantSummaries = Array.isArray(x.linkedGrantSummaries)
      ? x.linkedGrantSummaries.map((g: any) => ({ ...g }))
      : undefined;
    this.importBatchId = this.clean(x.importBatchId, String, '');
    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
  }

  getTotalAllocatedAmount(): number {
    const hasSettlements = Boolean(this.settlements && this.settlements.length > 0);
    const hasDirectSplits = Boolean(this.directCodeSplits && this.directCodeSplits.length > 0);
    const totalSettlements = (this.settlements || []).reduce(
      (acc, s) => acc + (Number(s.allocatedAmount) || 0),
      0
    );
    const totalDirectSplits = hasDirectSplits
      ? (this.directCodeSplits || []).reduce((acc, sp) => acc + (Number(sp.amount) || 0), 0)
      : (!hasSettlements && this.directBudgetCode ? Math.abs(Number(this.amount) || 0) : 0);
    return Math.round((totalSettlements + totalDirectSplits) * 100) / 100;
  }

  recomputeReconciliationStatus(): void {
    const hasSettlements = Boolean(this.settlements && this.settlements.length > 0);
    const hasDirectSplits = Boolean(this.directCodeSplits && this.directCodeSplits.length > 0);
    const hasDirectCode = Boolean(this.directBudgetCode);
    const absAmount = Math.abs(Number(this.amount) || 0);

    if (!hasSettlements && !hasDirectSplits && !hasDirectCode) {
      this.reconciliationStatus = 'UNLINKED';
    } else if (!hasSettlements && !hasDirectSplits && hasDirectCode) {
      this.reconciliationStatus = 'DIRECT_CODED';
    } else {
      const totalAllocated = this.getTotalAllocatedAmount();
      this.reconciliationStatus = Math.abs(totalAllocated - absAmount) <= 0.01 ? 'MATCHED' : 'DISCREPANCY';
    }
  }

  notes?: string;
  isBankFeeOrInterest?: boolean;
  /** Operational flag marker for transactions needing follow-up or review */
  isFlagged?: boolean;

  get counterparty(): string {
    return this.partyName;
  }
  set counterparty(v: string) {
    this.partyName = BankTransactionRecord.fixPolishMojibake(v);
  }

  get title(): string {
    return this.transferTitle;
  }
  set title(v: string) {
    this.transferTitle = BankTransactionRecord.fixPolishMojibake(v);
  }

  get valueDate(): string {
    return this.operationDate;
  }
  set valueDate(v: string) {
    this.operationDate = v;
  }

  get directBudgetLineCode(): string | undefined {
    return this.directBudgetCode;
  }
  set directBudgetLineCode(v: string | undefined) {
    this.directBudgetCode = v;
  }

  get flowType(): BankTransactionDirection {
    return this.direction;
  }
  set flowType(v: BankTransactionDirection) {
    this.direction = v;
  }

  get settlementStatus(): string {
    return this.reconciliationStatus === 'MATCHED' || this.reconciliationStatus === 'DIRECT_CODED'
      ? 'SETTLED'
      : 'UNSETTLED';
  }
  set settlementStatus(v: string) {
    this.reconciliationStatus = v === 'SETTLED' ? 'MATCHED' : 'UNLINKED';
  }

  /**
   * Cleans mojibake characters caused by decoding UTF-8 as Windows-1250 / Latin-1
   */
  static fixPolishMojibake(str: string): string {
    if (!str) return str;
    const replacements: [string, string][] = [
      // Windows-1250 misinterpretations of UTF-8
      ['Ä\u2026', 'ą'], ['Ä…', 'ą'],
      ['Ä\u201e', 'Ą'], ['Ä„', 'Ą'],
      ['Ä\u2021', 'ć'], ['Ä‡', 'ć'],
      ['Ä\u2020', 'Ć'], ['Ä†', 'Ć'],
      ['Ä\u2122', 'ę'], ['Ä™', 'ę'],
      ['Ä\u0098', 'Ę'], ['Ä˜', 'Ę'],
      ['\u0139\u201a', 'ł'], ['Ĺ‚', 'ł'],
      ['\u0139\u0081', 'Ł'], ['\u0139\u00A0', 'Ł'], ['Ĺ\u0081', 'Ł'], ['Ĺ ', 'Ł'], ['Ĺ\u0141', 'Ł'],
      ['\u0139\u201e', 'ń'], ['Ĺ„', 'ń'],
      ['\u0139\u0083', 'Ń'], ['Ĺƒ', 'Ń'],
      ['\u0102\u0142', 'ó'], ['Ăł', 'ó'],
      ['\u0102\u201c', 'Ó'], ['Ă“', 'Ó'],
      ['\u0139\u203a', 'ś'], ['Ĺ›', 'ś'],
      ['\u0139\u0161', 'Ś'], ['Ĺš', 'Ś'],
      ['\u0139\u015f', 'ź'], ['Ĺş', 'ź'],
      ['\u0139\u0105', 'Ź'], ['Ĺą', 'Ź'],
      ['\u0139\u013d', 'ż'], ['ĹĽ', 'ż'],
      ['\u0139\u00bb', 'Ż'], ['Ĺ»', 'Ż'],

      // ISO-8859-1 (Latin-1) misinterpretations of UTF-8
      ['Å‚', 'ł'], ['Å\u0081', 'Ł'], ['Å ', 'Ł'],
      ['Å„', 'ń'], ['Åƒ', 'Ń'],
      ['Ã³', 'ó'], ['Ã“', 'Ó'],
      ['Å›', 'ś'], ['Åš', 'Ś'],
      ['Åº', 'ź'], ['Å¹', 'Ź'],
      ['Å¼', 'ż'], ['Å»', 'Ż']
    ];

    let res = str;
    for (const [bad, good] of replacements) {
      res = res.split(bad).join(good);
    }
    return res;
  }

  /**
   * Generates a canonical deduplication key for bank transaction CSV imports.
   * Excludes statementSequenceNumber (row index within a specific export) while
   * keeping balanceAfter so identical same-day transfers remain distinct.
   */
  static generateImportDeduplicationKey(params: {
    accountIban?: string;
    bookingDate?: string;
    operationDate?: string;
    amount?: number;
    transferTitle?: string;
    partyAccount?: string;
    partyName?: string;
    balanceAfter?: number;
  }): string {
    const cleanIban = String(params.accountIban || '').replace(/\s+/g, '').trim().toUpperCase();
    const bookingDate = String(params.bookingDate || '').trim().substring(0, 10);
    const operationDate = String(params.operationDate || bookingDate || '').trim().substring(0, 10);
    const amountStr = (Number(params.amount) || 0).toFixed(2);
    const cleanTitle = BankTransactionRecord.fixPolishMojibake(String(params.transferTitle || '')).trim().toLowerCase();
    const cleanParty = BankTransactionRecord.fixPolishMojibake(String(params.partyAccount || params.partyName || ''))
      .trim()
      .toLowerCase();
    const hasBalance =
      params.balanceAfter !== undefined &&
      params.balanceAfter !== null &&
      Number.isFinite(Number(params.balanceAfter));
    const balStr = hasBalance ? Number(params.balanceAfter).toFixed(2) : '';
    return `${cleanIban}|${bookingDate}|${operationDate}|${amountStr}|${cleanTitle}|${cleanParty}|${balStr}`;
  }

  /**
   * Generates a deterministic deduplication hash for bank transaction imports
   */
  static generateDeduplicationHash(
    bookingDate: string,
    amount: number,
    counterparty: string = '',
    title: string = ''
  ): string {
    return BankTransactionRecord.generateHash('', bookingDate, bookingDate, amount, title, counterparty);
  }

  static generateHash(
    accountIban: string,
    bookingDate: string,
    operationDate: string,
    amount: number,
    title: string,
    partyAccount: string,
    balanceAfter?: number,
    _statementSequenceNumber?: number
  ): string {
    const raw = BankTransactionRecord.generateImportDeduplicationKey({
      accountIban,
      bookingDate,
      operationDate,
      amount,
      transferTitle: title,
      partyAccount,
      balanceAfter
    });
    // Simple deterministic hash
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      const char = raw.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash |= 0;
    }
    const datePart = String(bookingDate || '').trim().substring(0, 10).replace(/-/g, '');
    return `tx_${Math.abs(hash).toString(36)}_${datePart}_${Math.abs(Math.round((Number(amount) || 0) * 100))}`;
  }
}

export function isCashTransaction(
  tx: Partial<BankTransactionRecord> | undefined | null
): boolean {
  if (!tx) return false;
  return tx.accountType === 'CASH' || tx.source === 'CASH_DESK';
}

export function getCashTransactionEffectiveDate(
  tx: Partial<BankTransactionRecord> | undefined | null
): string {
  if (!tx) return '';
  return String(tx.operationDate || tx.bookingDate || (tx as any).valueDate || '')
    .trim()
    .substring(0, 10);
}

export interface ParsedCashOperationNumber {
  kind: 'KP' | 'KW';
  seq: number;
  year: number;
  normalized: string;
}

export function parseCashOperationNumber(raw: unknown): ParsedCashOperationNumber | null {
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  const m = /^(KP|KW)\s*(\d+)\s*\/\s*(\d{4})$/i.exec(s);
  if (!m) return null;
  const kind = m[1].toUpperCase() as 'KP' | 'KW';
  const seq = Number(m[2]);
  const year = Number(m[3]);
  if (!Number.isInteger(seq) || seq <= 0 || !Number.isInteger(year) || year < 2000) return null;
  return {
    kind,
    seq,
    year,
    normalized: `${kind} ${seq}/${year}`
  };
}

export function compareCashTransactionsChronologically(
  a: Partial<BankTransactionRecord>,
  b: Partial<BankTransactionRecord>
): number {
  const dateA = getCashTransactionEffectiveDate(a);
  const dateB = getCashTransactionEffectiveDate(b);
  if (dateA !== dateB) return dateA.localeCompare(dateB);

  const createdA = String(a.createdAt || '').trim();
  const createdB = String(b.createdAt || '').trim();
  if (createdA && createdB && createdA !== createdB) {
    return createdA.localeCompare(createdB);
  }

  const dirA = a.direction || (Number(a.amount) >= 0 ? 'INFLOW' : 'OUTFLOW');
  const dirB = b.direction || (Number(b.amount) >= 0 ? 'INFLOW' : 'OUTFLOW');
  if (dirA !== dirB) return dirA === 'INFLOW' ? -1 : 1;

  const parsedA = parseCashOperationNumber(a.cashOperationNumber);
  const parsedB = parseCashOperationNumber(b.cashOperationNumber);
  const seqA = parsedA?.seq ?? Number.MAX_SAFE_INTEGER;
  const seqB = parsedB?.seq ?? Number.MAX_SAFE_INTEGER;
  if (seqA !== seqB) return seqA - seqB;

  if (createdA !== createdB) return createdA.localeCompare(createdB);

  return String(a.id || '').localeCompare(String(b.id || ''));
}

export function suggestNextCashOperationNumber(
  records: Partial<BankTransactionRecord>[],
  year: number,
  direction: BankTransactionDirection
): string {
  const targetKind: 'KP' | 'KW' = direction === 'INFLOW' ? 'KP' : 'KW';
  let maxSeq = 0;
  for (const r of records || []) {
    if (!isCashTransaction(r) || Number(r.year) !== Number(year)) continue;
    const parsed = parseCashOperationNumber(r.cashOperationNumber);
    if (parsed && parsed.kind === targetKind && parsed.year === Number(year)) {
      if (parsed.seq > maxSeq) maxSeq = parsed.seq;
    }
  }
  return `${targetKind} ${maxSeq + 1}/${year}`;
}

export interface CashLedgerValidationResult {
  ok: boolean;
  code?: 'CASH_NEGATIVE_BALANCE' | 'CASH_NUMBER_DUPLICATE' | 'CASH_INVALID_OPERATION';
  message?: string;
  failingTransactionId?: string;
  failingDate?: string;
  failingBalance?: number;
  balancesById: Record<string, number>;
  endingBalance: number;
}

/**
 * Validates cash desk ledger invariants: non-negative chronological balance (same-day entries ordered
 * by creation timestamp, falling back to INFLOW before OUTFLOW when timestamps tie), mandatory KP/KW
 * direction-matched number and uniqueness per year.
 */
export function validateCashDeskLedgerInvariants(params: {
  year: number;
  openingCashBalancePln: number;
  transactions: BankTransactionRecord[];
  candidate?: BankTransactionRecord;
  deleteId?: string;
}): CashLedgerValidationResult {
  const targetYear = Number(params.year);
  const opening = Math.round((Number(params.openingCashBalancePln) || 0) * 100) / 100;
  const yearCashList = (params.transactions || []).filter(
    (t) => isCashTransaction(t) && Number(t.year) === targetYear && t.id !== params.deleteId
  );

  if (params.candidate) {
    const c = params.candidate;
    if (!isCashTransaction(c)) {
      return {
        ok: false,
        code: 'CASH_INVALID_OPERATION',
        message: 'Candidate record must have accountType = CASH.',
        balancesById: {},
        endingBalance: opening
      };
    }
    if (Math.abs(Number(c.amount) || 0) <= 0.005) {
      return {
        ok: false,
        code: 'CASH_INVALID_OPERATION',
        message: 'Cash transaction amount must be non-zero.',
        balancesById: {},
        endingBalance: opening
      };
    }
    const parsed = parseCashOperationNumber(c.cashOperationNumber);
    const expectedKind: 'KP' | 'KW' = Number(c.amount) >= 0 ? 'KP' : 'KW';
    if (!parsed || parsed.kind !== expectedKind || parsed.year !== targetYear) {
      return {
        ok: false,
        code: 'CASH_INVALID_OPERATION',
        message: `Cash operation number must match "${expectedKind} <n>/${targetYear}".`,
        balancesById: {},
        endingBalance: opening
      };
    }
    c.cashOperationNumber = parsed.normalized;
    const dup = yearCashList.find(
      (existing) =>
        existing.id !== c.id &&
        String(existing.cashOperationNumber || '').trim().toUpperCase() === parsed.normalized.toUpperCase()
    );
    if (dup) {
      return {
        ok: false,
        code: 'CASH_NUMBER_DUPLICATE',
        message: `Cash operation number "${parsed.normalized}" already exists in ${targetYear}.`,
        failingTransactionId: dup.id,
        balancesById: {},
        endingBalance: opening
      };
    }
    const idx = yearCashList.findIndex((existing) => existing.id === c.id);
    if (idx >= 0) {
      yearCashList[idx] = c;
    } else {
      yearCashList.push(c);
    }
  }

  const balancesById: Record<string, number> = {};
  let running = opening;
  if (running < -0.005) {
    return {
      ok: false,
      code: 'CASH_NEGATIVE_BALANCE',
      message: `Cash desk balance cannot be negative (${running.toFixed(2)} PLN).`,
      failingDate: `${targetYear}-01-01`,
      failingBalance: running,
      balancesById,
      endingBalance: running
    };
  }

  const sorted = [...yearCashList].sort(compareCashTransactionsChronologically);
  for (const tx of sorted) {
    const abs = Math.abs(Number(tx.amount) || 0);
    const signed = tx.direction === 'OUTFLOW' || Number(tx.amount) < 0 ? -abs : abs;
    running = Math.round((running + signed) * 100) / 100;
    if (tx.id) {
      balancesById[tx.id] = running;
    }
    if (running < -0.005) {
      return {
        ok: false,
        code: 'CASH_NEGATIVE_BALANCE',
        message: `Cash desk balance cannot fall below 0.00 PLN (would reach ${running.toFixed(2)} PLN on ${getCashTransactionEffectiveDate(tx) || targetYear}).`,
        failingTransactionId: tx.id,
        failingDate: getCashTransactionEffectiveDate(tx),
        failingBalance: running,
        balancesById,
        endingBalance: running
      };
    }
  }

  return {
    ok: true,
    balancesById,
    endingBalance: running
  };
}

export interface TransactionFilterParams {
  accountType?: 'ALL' | 'BANK' | 'CASH';
  currency?: string;
  direction?: string;
  settlement?: string;
  flaggedOnly?: boolean;
  dateFrom?: string;
  dateTo?: string;
  amountFrom?: string | number;
  amountTo?: string | number;
  search?: string;
}

/**
 * Pure filter predicate used by both paginated transaction endpoints and exports.
 */
export function filterBankTransactionRecords(
  records: BankTransactionRecord[],
  params: TransactionFilterParams
): BankTransactionRecord[] {
  const accountTypeFilter = String(params.accountType || 'ALL').toUpperCase();
  const currencyFilter = String(params.currency || 'ALL').toUpperCase();
  const directionFilter = String(params.direction || 'ALL').toUpperCase();
  const settlementFilter = String(params.settlement || 'ALL').toUpperCase();
  const dateFrom = String(params.dateFrom || '').trim().substring(0, 10);
  const dateTo = String(params.dateTo || '').trim().substring(0, 10);

  let list = records;
  if (accountTypeFilter === 'CASH') {
    list = list.filter((t) => isCashTransaction(t));
  } else if (accountTypeFilter === 'BANK') {
    list = list.filter((t) => !isCashTransaction(t));
  }
  if (currencyFilter !== 'ALL') {
    list = list.filter((t) => t.currency === currencyFilter);
  }

  if (directionFilter === 'INFLOW' || directionFilter === 'OUTFLOW') {
    list = list.filter((t) => {
      const dir = t.direction || (Number(t.amount) >= 0 ? 'INFLOW' : 'OUTFLOW');
      return dir === directionFilter;
    });
  }

  if (settlementFilter === 'SETTLED') {
    list = list.filter((t) => t.settlementStatus === 'SETTLED');
  } else if (settlementFilter === 'DISCREPANCY') {
    list = list.filter((t) => t.reconciliationStatus === 'DISCREPANCY');
  } else if (settlementFilter === 'UNSETTLED') {
    list = list.filter((t) => t.settlementStatus !== 'SETTLED');
  }

  if (params.flaggedOnly) {
    list = list.filter((t) => Boolean(t.isFlagged));
  }

  if (dateFrom) {
    list = list.filter((t) => {
      const txDate = (t.bookingDate || t.operationDate || t.valueDate || '').substring(0, 10);
      return Boolean(txDate) && txDate >= dateFrom;
    });
  }

  if (dateTo) {
    list = list.filter((t) => {
      const txDate = (t.bookingDate || t.operationDate || t.valueDate || '').substring(0, 10);
      return Boolean(txDate) && txDate <= dateTo;
    });
  }

  if (params.amountFrom !== undefined || params.amountTo !== undefined) {
    list = list.filter((t) => matchesAmountRange(t.amount, params.amountFrom, params.amountTo));
  }

  const normalizedSearch = normalizeSearchText(params.search || '');
  if (!normalizedSearch) return list;

  return list.filter(
    (t) =>
      matchesSearch(t.cashOperationNumber, normalizedSearch) ||
      matchesSearch(t.issuedByName, normalizedSearch) ||
      matchesSearch(t.approvedByName, normalizedSearch) ||
      matchesSearch(t.partyName, normalizedSearch) ||
      matchesSearch(t.counterparty, normalizedSearch) ||
      matchesSearch(t.transferTitle, normalizedSearch) ||
      matchesSearch(t.title, normalizedSearch) ||
      matchesSearch(t.directBudgetLineCode, normalizedSearch) ||
      matchesSearch(t.notes, normalizedSearch) ||
      Boolean(
        t.settlements?.some(
          (s) => matchesSearch(s.targetLabel, normalizedSearch) || matchesSearch(s.notes, normalizedSearch)
        )
      ) ||
      Boolean(
        t.directCodeSplits?.some(
          (sp) => matchesSearch(sp.code, normalizedSearch) || matchesSearch(sp.description, normalizedSearch)
        )
      )
  );
}
