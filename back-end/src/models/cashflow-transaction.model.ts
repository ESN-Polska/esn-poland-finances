import { Resource } from 'idea-toolbox';
import { Currency } from './financial-request.model';
import { matchesSearch, normalizeSearchText } from './search.util';
import { matchesAmountRange } from './amount-filter.util';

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
  accountIban: string;
  currency: Currency;
  exchangeRate?: number;
  exchangeDate?: string;

  bookingDate: string; // ISO YYYY-MM-DD
  operationDate: string; // ISO YYYY-MM-DD
  transferTitle: string;
  partyName: string;
  partyAccount: string;

  /** Signed amount: positive = Inflow, negative = Outflow */
  amount: number;
  direction: BankTransactionDirection;
  balanceAfter: number;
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
    this.accountIban = this.clean(x.accountIban, String, '').trim();
    this.currency = (this.clean(x.currency, String, 'PLN') === 'EUR' ? 'EUR' : 'PLN') as Currency;
    if (this.currency === 'EUR') {
      const rate = this.clean(x.exchangeRate, Number, 0);
      const rateDate = this.clean(x.exchangeDate, String, '').substring(0, 10);
      this.exchangeRate = rate > 0 ? rate : undefined;
      this.exchangeDate = rateDate || undefined;
    } else {
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
    }

    this.bookingDate = this.clean(x.bookingDate, String, '');
    this.operationDate = this.clean(x.operationDate, String, this.bookingDate);
    this.transferTitle = BankTransactionRecord.fixPolishMojibake(this.clean(x.transferTitle, String, ''));
    this.partyName = BankTransactionRecord.fixPolishMojibake(this.clean(x.partyName, String, ''));
    this.partyAccount = this.clean(x.partyAccount, String, '');

    this.amount = this.clean(x.amount, Number, 0);
    this.direction = this.amount >= 0 ? 'INFLOW' : 'OUTFLOW';
    this.balanceAfter = this.clean(x.balanceAfter, Number, 0);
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

export interface TransactionFilterParams {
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
  const currencyFilter = String(params.currency || 'ALL').toUpperCase();
  const directionFilter = String(params.direction || 'ALL').toUpperCase();
  const settlementFilter = String(params.settlement || 'ALL').toUpperCase();
  const dateFrom = String(params.dateFrom || '').trim().substring(0, 10);
  const dateTo = String(params.dateTo || '').trim().substring(0, 10);

  let list = records;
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
