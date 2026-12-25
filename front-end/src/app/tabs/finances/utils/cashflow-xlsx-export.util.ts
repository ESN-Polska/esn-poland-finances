import type * as ExcelJS from 'exceljs';
import { AnnualBudget } from '@models/annual-budget.model';
import {
  DocumentRecord,
  evaluateDocumentReconciliation,
  getDocumentAllocationDisplayAmount,
  resolveCodeAllocationAmount,
  round2
} from '@models/accounting-document.model';
import { BankTransactionRecord, TransactionSettlement } from '@models/cashflow-transaction.model';
import {
  FiscalDailyReport,
  FiscalMonthlyReport,
  evaluateFiscalDailyReconciliation
} from '@models/fiscal-report.model';
import { DateFormatOption, DEFAULT_DATE_FORMAT } from '@models/configurations.model';
import {
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  GrantRecord,
  InternalTransfer,
  MeetingFolderRecord,
  MeetingRecord,
  SectionSubAccount,
  TermDeposit,
  computeGrantExecution,
  extractIsoYearFromDate,
  formatDelegationPurpose,
  getCompensationEffectiveDate,
  getDelegationCostsAmount,
  getMeetingFolderDisplayName,
  getTermDepositEffectiveStatus,
  getTermDepositYearAmounts,
  isGrantVisibleInYear,
  isTermDepositVisibleInYear
} from '@models/subledgers.model';
import { applySectionExecutionForYear } from '@models/section-execution.util';
import { formatDateOption } from '../../../utils/date-utils';
import {
  BudgetExportLanguage,
  CurrentBankBalances,
  ExportOrganisationName,
  UnbudgetedCashFlowsSummary,
  computeCurrentBankBalances,
  computeSectionReservesBalance,
  computeSectionReservesStartingBalance,
  computeUnbudgetedCashFlows,
  resolveAppOrganisationLabel
} from '../subtabs/budget/budget-export.util';
import {
  ACCOUNTING_PLN_FORMAT,
  BORDER_MEDIUM,
  BORDER_THIN,
  EUR_FORMAT,
  EXCEL_FILL,
  FONT_COLOR,
  PERCENT_FORMAT,
  SIGNED_ACCOUNTING_PLN_FORMAT,
  SIGNED_STANDARD_PLN_FORMAT,
  STANDARD_PLN_FORMAT,
  WorksheetFormulaVerifier,
  applyColumnWidths,
  applyWorksheetPrintSetup,
  buildSumFormula,
  colLetter,
  finalizeWorkbookBuffer,
  loadExcelJs,
  makeUniqueSheetName,
  registerSheetBoundsAndRowHeights,
  renderBalanceSheet,
  renderBudgetSheet,
  renderUnbudgetedCashFlowsSheet,
  setFormulaOrZero,
  styleRowCells
} from '../subtabs/budget/budget-xlsx-export.util';

export type CashflowSheetId =
  | 'BUDGET'
  | 'TECHNICAL_CODES'
  | 'CASH_POSITION'
  | 'UNBUDGETED_FLOWS'
  | 'REVENUE_DOCS'
  | 'COST_DOCS'
  | 'COMPENSATIONS'
  | 'FISCAL_REPORTS'
  | 'PLN_INFLOWS'
  | 'PLN_OUTFLOWS'
  | 'EUR_INFLOWS'
  | 'EUR_OUTFLOWS'
  | 'MEETINGS'
  | 'OPERATIONAL_BUDGETS'
  | 'DELEGATIONS'
  | 'ADVANCES'
  | 'INTERNAL_TRANSFERS'
  | 'TERM_DEPOSITS'
  | 'SECTIONS'
  | 'GRANTS';

export type CashflowSheetGroupId =
  | 'BUDGET_AND_BALANCES'
  | 'DOCUMENTS_AND_FISCAL'
  | 'BANK_TRANSACTIONS'
  | 'SUBLEDGERS';

export interface CashflowSheetOptionDef {
  id: CashflowSheetId;
  subtab:
    | 'BUDGET'
    | 'DOCUMENTS'
    | 'TRANSACTIONS'
    | 'FISCAL'
    | 'SUB_BUDGETS'
    | 'ADVANCES'
    | 'DELEGATIONS'
    | 'SECTIONS'
    | 'INTERNAL'
    | 'DEPOSITS'
    | 'GRANTS';
  labelKey: string;
}

export interface CashflowSheetGroupDef {
  id: CashflowSheetGroupId;
  icon: string;
  labelKey: string;
  sheets: CashflowSheetOptionDef[];
}

export interface FullCashflowXlsxInput {
  year: number;
  asOfDate?: string;
  lang?: BudgetExportLanguage;
  selectedSheets?: CashflowSheetId[];
  calculationMode?: 'NET' | 'GROSS';
  numberDisplayFormat?: 'STANDARD' | 'ACCOUNTING';
  dateFormat?: DateFormatOption;
  budgetOrgName?: ExportOrganisationName;
  appOrgName?: ExportOrganisationName;
  fallbackEurRate?: number;
  budget?: AnnualBudget | null;
  currentBalances?: CurrentBankBalances;
  unbudgetedCashFlows?: UnbudgetedCashFlowsSummary;
  documents?: DocumentRecord[];
  /** Extra cross-year documents (e.g. year - 1 / year + 1) used solely to resolve link labels. */
  lookupDocuments?: DocumentRecord[];
  compensations?: DocumentCompensationRecord[];
  fiscalReports?: FiscalMonthlyReport[];
  transactions?: BankTransactionRecord[];
  /** Extra cross-year transactions (e.g. year - 1 / year + 1) used solely to resolve document settlement links. */
  lookupTransactions?: BankTransactionRecord[];
  meetings?: MeetingRecord[];
  meetingFolders?: MeetingFolderRecord[];
  advances?: AdvanceRecord[];
  delegations?: DelegationRecord[];
  /** Extra cross-year delegations used for multi-year Grants execution calculation. */
  lookupDelegations?: DelegationRecord[];
  sections?: SectionSubAccount[];
  transfers?: InternalTransfer[];
  deposits?: TermDeposit[];
  grants?: GrantRecord[];
}

const FULL_CASHFLOW_SHEET_NAME_DEFS: ReadonlyArray<{ id: CashflowSheetId; pl: string; en: string; both: string }> = [
  { id: 'BUDGET', pl: 'Budżet', en: 'Budget', both: 'Budżet - Budget' },
  { id: 'TECHNICAL_CODES', pl: 'Kody techniczne', en: 'Technical Codes', both: 'Kody techn. - Technical Codes' },
  { id: 'CASH_POSITION', pl: 'Stan środków', en: 'Cash Position', both: 'Stan środków - Cash Position' },
  { id: 'UNBUDGETED_FLOWS', pl: 'Niezabudżetowane przepływy', en: 'Unbudgeted Flows', both: 'Niezabudżetowane - Unbudgeted' },
  { id: 'REVENUE_DOCS', pl: 'Dokumenty przychodów', en: 'Revenue Documents', both: 'Przychody dok. - Revenue Docs' },
  { id: 'COST_DOCS', pl: 'Dokumenty kosztów', en: 'Cost Documents', both: 'Koszty dok. - Cost Docs' },
  { id: 'COMPENSATIONS', pl: 'Kompensaty', en: 'Compensations', both: 'Kompensaty - Compensations' },
  { id: 'FISCAL_REPORTS', pl: 'Raporty fiskalne', en: 'Fiscal Reports', both: 'Raporty fisk. - Fiscal Rep.' },
  { id: 'PLN_INFLOWS', pl: 'Wpływy PLN', en: 'PLN Inflows', both: 'Wpływy PLN - PLN Inflows' },
  { id: 'PLN_OUTFLOWS', pl: 'Wydatki PLN', en: 'PLN Outflows', both: 'Wydatki PLN - PLN Outflows' },
  { id: 'EUR_INFLOWS', pl: 'Wpływy EUR', en: 'EUR Inflows', both: 'Wpływy EUR - EUR Inflows' },
  { id: 'EUR_OUTFLOWS', pl: 'Wydatki EUR', en: 'EUR Outflows', both: 'Wydatki EUR - EUR Outflows' },
  { id: 'MEETINGS', pl: 'Spotkania i projekty', en: 'Meetings & Projects', both: 'Spotkania - Meetings & Proj.' },
  { id: 'OPERATIONAL_BUDGETS', pl: 'Budżety operacyjne', en: 'Operational Budgets', both: 'Budż. oper. - Operat. Budgets' },
  { id: 'GRANTS', pl: 'Granty', en: 'Grants', both: 'Granty - Grants' },
  { id: 'DELEGATIONS', pl: 'Delegacje', en: 'Delegations', both: 'Delegacje - Delegations' },
  { id: 'ADVANCES', pl: 'Zaliczki', en: 'Advances', both: 'Zaliczki - Advances' },
  { id: 'INTERNAL_TRANSFERS', pl: 'Wewnętrzne', en: 'Internal Transfers', both: 'Wewnętrzne - Internal Transf.' },
  { id: 'TERM_DEPOSITS', pl: 'Lokaty', en: 'Term Deposits', both: 'Lokaty - Term Deposits' },
  { id: 'SECTIONS', pl: 'Sekcje', en: 'Sections', both: 'Sekcje - Sections' }
];

export const ALL_CASHFLOW_SHEET_IDS: readonly CashflowSheetId[] = FULL_CASHFLOW_SHEET_NAME_DEFS.map((d) => d.id);

export const CASHFLOW_SHEET_GROUPS: readonly CashflowSheetGroupDef[] = [
  {
    id: 'BUDGET_AND_BALANCES',
    icon: 'analytics-outline',
    labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.GROUP_BUDGET',
    sheets: [
      { id: 'BUDGET', subtab: 'BUDGET', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_BUDGET' },
      { id: 'TECHNICAL_CODES', subtab: 'BUDGET', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_TECHNICAL_CODES' },
      { id: 'CASH_POSITION', subtab: 'BUDGET', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_CASH_POSITION' },
      { id: 'UNBUDGETED_FLOWS', subtab: 'TRANSACTIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_UNBUDGETED_FLOWS' }
    ]
  },
  {
    id: 'DOCUMENTS_AND_FISCAL',
    icon: 'document-text-outline',
    labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.GROUP_DOCUMENTS',
    sheets: [
      { id: 'REVENUE_DOCS', subtab: 'DOCUMENTS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_REVENUE_DOCS' },
      { id: 'COST_DOCS', subtab: 'DOCUMENTS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_COST_DOCS' },
      { id: 'COMPENSATIONS', subtab: 'DOCUMENTS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_COMPENSATIONS' },
      { id: 'FISCAL_REPORTS', subtab: 'FISCAL', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_FISCAL_REPORTS' }
    ]
  },
  {
    id: 'BANK_TRANSACTIONS',
    icon: 'swap-horizontal-outline',
    labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.GROUP_TRANSACTIONS',
    sheets: [
      { id: 'PLN_INFLOWS', subtab: 'TRANSACTIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_PLN_INFLOWS' },
      { id: 'PLN_OUTFLOWS', subtab: 'TRANSACTIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_PLN_OUTFLOWS' },
      { id: 'EUR_INFLOWS', subtab: 'TRANSACTIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_EUR_INFLOWS' },
      { id: 'EUR_OUTFLOWS', subtab: 'TRANSACTIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_EUR_OUTFLOWS' }
    ]
  },
  {
    id: 'SUBLEDGERS',
    icon: 'albums-outline',
    labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.GROUP_SUBLEDGERS',
    sheets: [
      { id: 'MEETINGS', subtab: 'SUB_BUDGETS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_MEETINGS' },
      { id: 'OPERATIONAL_BUDGETS', subtab: 'SUB_BUDGETS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_OPERATIONAL_BUDGETS' },
      { id: 'GRANTS', subtab: 'GRANTS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_GRANTS' },
      { id: 'DELEGATIONS', subtab: 'DELEGATIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_DELEGATIONS' },
      { id: 'ADVANCES', subtab: 'ADVANCES', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_ADVANCES' },
      { id: 'INTERNAL_TRANSFERS', subtab: 'INTERNAL', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_INTERNAL_TRANSFERS' },
      { id: 'TERM_DEPOSITS', subtab: 'DEPOSITS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_TERM_DEPOSITS' },
      { id: 'SECTIONS', subtab: 'SECTIONS', labelKey: 'FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.SHEET_SECTIONS' }
    ]
  }
];

/** Returns localized display name for a single cashflow XLSX tab id. */
export function getCashflowSheetNameById(id: CashflowSheetId, lang: BudgetExportLanguage = 'pl'): string {
  const key = lang === 'en' ? 'en' : lang === 'both' ? 'both' : 'pl';
  const def = FULL_CASHFLOW_SHEET_NAME_DEFS.find((d) => d.id === id);
  return def ? def[key] : id;
}

/** Returns the 19 ordered XLSX tab names localized for `'pl'`, `'en'`, or `'both'`. */
export function getFullCashflowSheetNames(lang: BudgetExportLanguage = 'pl'): string[] {
  const key = lang === 'en' ? 'en' : lang === 'both' ? 'both' : 'pl';
  return FULL_CASHFLOW_SHEET_NAME_DEFS.map((d) => d[key]);
}

export const FULL_CASHFLOW_SHEET_NAMES = FULL_CASHFLOW_SHEET_NAME_DEFS.map((d) => d.pl) as readonly string[];

function txL(lang: BudgetExportLanguage, pl: string, en: string): string {
  if (lang === 'en') return en;
  if (lang === 'both') return pl === en ? pl : `${pl} / ${en}`;
  return pl;
}

function localizeHeaders(lang: BudgetExportLanguage, pairs: ReadonlyArray<readonly [string, string]>): string[] {
  return pairs.map(([pl, en]) => txL(lang, pl, en));
}

let activeCashflowAppOrgName: ExportOrganisationName | undefined;

function formatAsOfSubtitle(
  lang: BudgetExportLanguage,
  dateStr: string,
  countPl: string,
  countEn: string,
  count: number
): string {
  const orgFullName = resolveAppOrganisationLabel(lang, activeCashflowAppOrgName);
  const countLine = `${txL(lang, countPl, countEn)}: ${count} | ${txL(lang, 'Stan na dzień', 'As of')}: ${dateStr}`;
  return orgFullName ? `${orgFullName} | ${countLine}` : countLine;
}

const FX_RATE_FORMAT = '0.0000';
const DATE_DISPLAY_FORMAT: DateFormatOption = 'DD.MM.YYYY';

function formatIsoDate(raw: string | undefined | null, fmt: DateFormatOption = DATE_DISPLAY_FORMAT): string {
  const iso = String(raw || '').trim().substring(0, 10);
  if (!iso) return '';
  return formatDateOption(iso, fmt);
}

function isOnOrBeforeCutoff(rawDate: string | undefined | null, cutoffIso?: string): boolean {
  if (!cutoffIso) return true;
  const iso = String(rawDate || '').trim().substring(0, 10);
  if (!iso) return true;
  return iso <= cutoffIso;
}

function compareTxsOldestFirst(a: Partial<BankTransactionRecord>, b: Partial<BankTransactionRecord>): number {
  const bA = String(a?.bookingDate || a?.operationDate || '').substring(0, 10);
  const bB = String(b?.bookingDate || b?.operationDate || '').substring(0, 10);
  const cmp = bA.localeCompare(bB);
  if (cmp !== 0) return cmp;
  const oA = String(a?.operationDate || a?.bookingDate || '').substring(0, 10);
  const oB = String(b?.operationDate || b?.bookingDate || '').substring(0, 10);
  const opCmp = oA.localeCompare(oB);
  if (opCmp !== 0) return opCmp;
  // Bank statements assign statementSequenceNumber=1 to the newest operation of the day.
  const seqCmp = (Number(b?.statementSequenceNumber) || 0) - (Number(a?.statementSequenceNumber) || 0);
  if (seqCmp !== 0) return seqCmp;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function getTxCurrency(tx: Partial<BankTransactionRecord>): 'PLN' | 'EUR' {
  return String(tx?.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
}

function isTxInflow(tx: Partial<BankTransactionRecord>): boolean {
  const amt = Number(tx?.amount) || 0;
  if (amt !== 0) return amt > 0;
  return tx?.direction === 'INFLOW';
}

function formatSettlementTargetLabelPlain(
  targetType: string | undefined,
  targetLabel: string | undefined,
  lang: BudgetExportLanguage
): string {
  const raw = String(targetLabel || '').trim();
  if (!raw) return '';
  if (targetType === 'ADVANCE') {
    return raw.replace(/^(?:Zaliczka|Advance)\b/i, txL(lang, 'Zaliczka', 'Advance'));
  }
  if (targetType === 'DELEGATION') {
    return raw.replace(/^(?:Delegacja|Delegation)\b/i, txL(lang, 'Delegacja', 'Delegation'));
  }
  if (targetType === 'FISCAL_DAILY_REPORT') {
    return raw.replace(/^(?:Raport|Report)\b/i, txL(lang, 'Raport', 'Report'));
  }
  if (targetType === 'BANK_TRANSACTION') {
    return raw.replace(/^(?:Transakcja|Transaction)\b/i, txL(lang, 'Transakcja', 'Transaction'));
  }
  return raw;
}

interface CashflowLinkLookups {
  docMap: Map<string, DocumentRecord>;
  txMap: Map<string, BankTransactionRecord>;
  advanceMap: Map<string, AdvanceRecord>;
  delegationMap: Map<string, DelegationRecord>;
  compMap: Map<string, DocumentCompensationRecord>;
  txSettlementsByDocId: Map<string, Array<{ tx: BankTransactionRecord; allocatedAmount: number }>>;
  delegationsByPayoutTxId: Map<string, DelegationRecord[]>;
  advancesByTxId: Map<string, AdvanceRecord[]>;
}

function buildCashflowLinkLookups(params: {
  docs: DocumentRecord[];
  txs: BankTransactionRecord[];
  advances: AdvanceRecord[];
  delegations: DelegationRecord[];
  compensations: DocumentCompensationRecord[];
}): CashflowLinkLookups {
  const docMap = new Map<string, DocumentRecord>();
  for (const d of params.docs) {
    if (d?.id) docMap.set(d.id, d);
  }
  const txMap = new Map<string, BankTransactionRecord>();
  const txSettlementsByDocId = new Map<string, Array<{ tx: BankTransactionRecord; allocatedAmount: number }>>();
  for (const tx of params.txs) {
    if (!tx?.id) continue;
    txMap.set(tx.id, tx);
    for (const s of (tx.settlements || []) as TransactionSettlement[]) {
      if (s.targetType === 'DOCUMENT' && s.targetId) {
        const list = txSettlementsByDocId.get(s.targetId) || [];
        list.push({ tx, allocatedAmount: Number(s.allocatedAmount) || 0 });
        txSettlementsByDocId.set(s.targetId, list);
      }
    }
  }
  const advanceMap = new Map<string, AdvanceRecord>();
  const advancesByTxId = new Map<string, AdvanceRecord[]>();
  for (const adv of params.advances) {
    if (!adv?.id) continue;
    advanceMap.set(adv.id, adv);
    for (const txId of [adv.payoutTxId, adv.settlementTxId].filter(Boolean) as string[]) {
      const list = advancesByTxId.get(txId) || [];
      if (!list.some((a) => a.id === adv.id)) list.push(adv);
      advancesByTxId.set(txId, list);
    }
  }
  const delegationMap = new Map<string, DelegationRecord>();
  const delegationsByPayoutTxId = new Map<string, DelegationRecord[]>();
  for (const del of params.delegations) {
    if (!del?.id) continue;
    delegationMap.set(del.id, del);
    if (del.payoutTxId) {
      const list = delegationsByPayoutTxId.get(del.payoutTxId) || [];
      list.push(del);
      delegationsByPayoutTxId.set(del.payoutTxId, list);
    }
  }
  const compMap = new Map<string, DocumentCompensationRecord>();
  for (const c of params.compensations) {
    if (c?.id) compMap.set(c.id, c);
  }
  return {
    docMap,
    txMap,
    advanceMap,
    delegationMap,
    compMap,
    txSettlementsByDocId,
    delegationsByPayoutTxId,
    advancesByTxId
  };
}

function formatDocumentSettlementLinks(
  doc: DocumentRecord,
  lookups: CashflowLinkLookups,
  lang: BudgetExportLanguage
): string {
  const parts: string[] = [];
  const seenTxIds = new Set<string>();
  const docCurr = (doc.originalCurrency || doc.currency || 'PLN').toUpperCase();
  const transferLbl = txL(lang, 'Przelew', 'Transfer');
  const advLbl = txL(lang, 'Zaliczka', 'Advance');
  const delLbl = txL(lang, 'Delegacja', 'Delegation');
  const compLbl = txL(lang, 'Kompensata', 'Compensation');
  const withWord = lang === 'en' ? 'with' : lang === 'both' ? 'z / with' : 'z';

  for (const lt of doc.linkedTransactions || []) {
    if (lt?.txId) seenTxIds.add(lt.txId);
    const tx = lt?.txId ? lookups.txMap.get(lt.txId) : undefined;
    const dateStr = formatIsoDate(lt?.date || tx?.bookingDate || tx?.operationDate);
    const titleOrParty = (lt?.transferTitle || tx?.transferTitle || lt?.counterparty || tx?.partyName || '').trim();
    const amt = round2(Number(lt?.amount) || 0).toFixed(2);
    const txCurr = (tx?.currency || doc.currency || 'PLN').toUpperCase();
    const meta = [dateStr, titleOrParty ? `"${titleOrParty}"` : ''].filter(Boolean).join(' ');
    parts.push(`${transferLbl}${meta ? ' ' + meta : ''} (${amt} ${txCurr})`);
  }

  for (const entry of lookups.txSettlementsByDocId.get(doc.id) || []) {
    if (seenTxIds.has(entry.tx.id)) continue;
    seenTxIds.add(entry.tx.id);
    const dateStr = formatIsoDate(entry.tx.bookingDate || entry.tx.operationDate);
    const titleOrParty = (entry.tx.transferTitle || entry.tx.partyName || '').trim();
    const amt = round2(entry.allocatedAmount).toFixed(2);
    const txCurr = (entry.tx.currency || doc.currency || 'PLN').toUpperCase();
    const meta = [dateStr, titleOrParty ? `"${titleOrParty}"` : ''].filter(Boolean).join(' ');
    parts.push(`${transferLbl}${meta ? ' ' + meta : ''} (${amt} ${txCurr})`);
  }

  const advId = doc.linkedAdvanceId || doc.advanceId;
  if (advId) {
    const adv = lookups.advanceMap.get(advId);
    const advLabel = adv?.advanceNumber ? `${advLbl} ${adv.advanceNumber}` : `${advLbl} ${advId}`;
    const recipient = adv?.recipientName ? ` (${adv.recipientName})` : '';
    const advAmt = round2(Number(doc.linkedAdvanceAmount) || 0);
    const amtText = advAmt > 0 ? `: ${advAmt.toFixed(2)} ${(adv?.currency || docCurr).toUpperCase()}` : '';
    parts.push(`${advLabel}${recipient}${amtText}`);
  } else if (doc.paymentOrigin === 'ADVANCE') {
    parts.push(advLbl);
  }

  const delId = doc.linkedDelegationId || doc.delegationId;
  if (delId) {
    const del = lookups.delegationMap.get(delId);
    const delLabel = del?.sequenceNumber ? `${delLbl} ${del.sequenceNumber}` : `${delLbl} ${delId}`;
    const recipient = del?.recipientName ? ` (${del.recipientName})` : '';
    parts.push(`${delLabel}${recipient}`);
  } else if (doc.paymentOrigin === 'DELEGATION') {
    parts.push(delLbl);
  }

  for (const lc of doc.linkedCompensations || []) {
    const comp = lc?.compensationId ? lookups.compMap.get(lc.compensationId) : undefined;
    const compDate = formatIsoDate(lc?.compensationDate || (comp ? getCompensationEffectiveDate(comp) : ''));
    const otherDocs = (lc?.counterpartyDocNumbers || []).filter(Boolean).join(', ');
    const amt = round2(Number(lc?.amount) || 0).toFixed(2);
    const numPart = lc?.compensationNumber || comp?.compensationNumber ? ` ${lc?.compensationNumber || comp?.compensationNumber}` : '';
    const withDocs = otherDocs ? ` ${withWord} ${otherDocs}` : '';
    const datePart = compDate ? ` [${compDate}]` : '';
    parts.push(`${compLbl}${numPart}${withDocs}${datePart} (${amt} ${docCurr})`);
  }

  return parts.join('; ');
}

function formatTxLinksSummary(
  tx: BankTransactionRecord,
  lang: BudgetExportLanguage,
  lookups?: CashflowLinkLookups
): string {
  const parts: string[] = [];
  const linkedDelIds = new Set<string>();
  const linkedAdvIds = new Set<string>();
  const txCurr = getTxCurrency(tx);
  const delLbl = txL(lang, 'Delegacja', 'Delegation');
  const advLbl = txL(lang, 'Zaliczka', 'Advance');

  for (const s of (tx.settlements || []) as TransactionSettlement[]) {
    let lbl = formatSettlementTargetLabelPlain(s.targetType, s.targetLabel, lang) || s.targetId;
    let codes: string[] = [];
    if (s.targetType === 'DOCUMENT' && lookups) {
      const doc = lookups.docMap.get(s.targetId);
      if (doc) {
        if (doc.invoiceNumber) lbl = doc.invoiceNumber;
        codes = Array.from(new Set((doc.codeAllocations || []).map((a) => a.code || a.linkedCode || '').filter(Boolean)));
      }
    } else if (s.targetType === 'DELEGATION' && lookups) {
      linkedDelIds.add(s.targetId);
      const del = lookups.delegationMap.get(s.targetId);
      if (del) {
        lbl = `${delLbl} ${del.sequenceNumber || s.targetId}`;
        codes = [del.expensesBudgetCode || del.budgetCode || '', del.diemsBudgetCode || ''].filter(Boolean);
      }
    } else if (s.targetType === 'ADVANCE' && lookups) {
      linkedAdvIds.add(s.targetId);
      const adv = lookups.advanceMap.get(s.targetId);
      if (adv) {
        lbl = `${advLbl} ${adv.advanceNumber || s.targetId}`;
        if (adv.budgetCode) codes = [adv.budgetCode];
      }
    } else if (s.targetType === 'BANK_TRANSACTION' && lookups) {
      const otherTx = lookups.txMap.get(s.targetId);
      if (otherTx) {
        const dStr = formatIsoDate(otherTx.bookingDate || otherTx.operationDate);
        const party = (otherTx.partyName || otherTx.transferTitle || '').trim();
        const txWord = txL(lang, 'Transakcja', 'Transaction');
        lbl = [`${txWord}${dStr ? ' ' + dStr : ''}`, party].filter(Boolean).join(' · ');
      }
    }
    const amt = (Number(s.allocatedAmount) || 0).toFixed(2);
    const codeTag = codes.length > 0 ? ` [${codes.join(', ')}]` : '';
    parts.push(`${lbl}${codeTag} (${amt} ${txCurr})`);
  }

  if (lookups) {
    for (const del of lookups.delegationsByPayoutTxId.get(tx.id) || []) {
      if (linkedDelIds.has(del.id)) continue;
      const codes = [del.expensesBudgetCode || del.budgetCode || '', del.diemsBudgetCode || ''].filter(Boolean);
      const codeTag = codes.length > 0 ? ` [${codes.join(', ')}]` : '';
      parts.push(`${delLbl} ${del.sequenceNumber || del.id}${codeTag}`);
    }
    for (const adv of lookups.advancesByTxId.get(tx.id) || []) {
      if (linkedAdvIds.has(adv.id)) continue;
      const codeTag = adv.budgetCode ? ` [${adv.budgetCode}]` : '';
      parts.push(`${advLbl} ${adv.advanceNumber || adv.id}${codeTag}`);
    }
  }

  if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
    for (const sp of tx.directCodeSplits) {
      parts.push(`${sp.code} (${(Number(sp.amount) || 0).toFixed(2)} ${txCurr})`);
    }
  } else if (tx.directBudgetCode || tx.directBudgetLineCode) {
    parts.push(tx.directBudgetCode || tx.directBudgetLineCode || '');
  }
  return parts.join('; ');
}

function initStandardSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  title: string,
  subtitle: string,
  headers: string[],
  alignments: Array<'left' | 'right' | 'center'>,
  lang: BudgetExportLanguage
): { ws: ExcelJS.Worksheet; verifier: WorksheetFormulaVerifier; totalCols: number } {
  const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 3 }] });
  applyWorksheetPrintSetup(ws, title, lang);
  const verifier = new WorksheetFormulaVerifier(sheetName);
  const totalCols = headers.length;
  const lastCol = colLetter(totalCols);

  const r1 = ws.getRow(1);
  r1.getCell(1).value = title;
  ws.mergeCells(`A1:${lastCol}1`);
  r1.height = 24;
  styleRowCells(r1, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  r1.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };
  r1.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const r2 = ws.getRow(2);
  r2.getCell(1).value = subtitle;
  ws.mergeCells(`A2:${lastCol}2`);
  r2.height = 18;
  styleRowCells(r2, totalCols, { fill: EXCEL_FILL.HEADER_BG, fontColor: FONT_COLOR.MUTED });
  r2.getCell(1).font = { name: 'Calibri', size: 10, italic: false, color: { argb: FONT_COLOR.MUTED } };
  r2.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const r3 = ws.getRow(3);
  headers.forEach((h, idx) => {
    const cell = r3.getCell(idx + 1);
    cell.value = h;
    cell.alignment = { horizontal: alignments[idx] || 'left', vertical: 'middle', wrapText: true };
  });
  r3.height = 24;
  styleRowCells(r3, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });

  return { ws, verifier, totalCols };
}

function finalizeEmptyOrTotalFooter(params: {
  ws: ExcelJS.Worksheet;
  verifier: WorksheetFormulaVerifier;
  totalCols: number;
  dataRowCount: number;
  firstDataRow: number;
  colWidths: { min: number; max: number; wrap?: boolean }[];
  emptyMessage: string;
  lang?: BudgetExportLanguage;
  sumConfig?: {
    label: string;
    labelMergeEndCol: number;
    sumColumns: Array<{ colIdx: number; expected: number; numFmt: string }>;
  };
}): void {
  const { ws, verifier, totalCols, dataRowCount, firstDataRow, colWidths, emptyMessage, lang, sumConfig } = params;
  const lastCol = colLetter(totalCols);
  const effectiveWidths =
    lang === 'both'
      ? colWidths.map((w) => ({ ...w, max: Math.max(w.max + 10, w.min + 14) }))
      : colWidths;

  if (dataRowCount === 0) {
    const r = ws.getRow(firstDataRow);
    r.getCell(1).value = emptyMessage;
    ws.mergeCells(`A${firstDataRow}:${lastCol}${firstDataRow}`);
    styleRowCells(r, totalCols, { fontColor: FONT_COLOR.MUTED });
    r.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    r.height = 22;
    ws.autoFilter = { from: `A${firstDataRow - 1}`, to: `${lastCol}${firstDataRow}` };
    applyColumnWidths(ws, effectiveWidths);
    registerSheetBoundsAndRowHeights(ws, totalCols, firstDataRow);
    verifier.verifyAll();
    return;
  }

  const lastDataRow = firstDataRow + dataRowCount - 1;
  ws.autoFilter = { from: `A${firstDataRow - 1}`, to: `${lastCol}${lastDataRow}` };

  let lastSheetRow = lastDataRow;
  if (sumConfig) {
    const sumRowIdx = lastDataRow + 1;
    lastSheetRow = sumRowIdx;
    const sumRow = ws.getRow(sumRowIdx);
    sumRow.getCell(1).value = sumConfig.label;
    if (sumConfig.labelMergeEndCol > 1) {
      ws.mergeCells(`A${sumRowIdx}:${colLetter(sumConfig.labelMergeEndCol)}${sumRowIdx}`);
    }
    sumRow.height = 22;
    styleRowCells(sumRow, totalCols, {
      fill: EXCEL_FILL.GRAND_TOTAL,
      bold: true,
      topBorder: BORDER_MEDIUM,
      bottomBorder: BORDER_MEDIUM
    });
    sumRow.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' };

    const dataRowIndices = Array.from({ length: dataRowCount }, (_, i) => firstDataRow + i);
    for (const sc of sumConfig.sumColumns) {
      const colChar = colLetter(sc.colIdx);
      const formula = buildSumFormula(colChar, dataRowIndices);
      const roundedExpected = round2(sc.expected);
      setFormulaOrZero(sumRow.getCell(sc.colIdx), formula, roundedExpected, sc.numFmt);
      if (formula) verifier.addSumCheck(sc.colIdx, sumRowIdx, dataRowIndices, roundedExpected, formula);
    }
  }

  applyColumnWidths(ws, effectiveWidths);
  registerSheetBoundsAndRowHeights(ws, totalCols, lastSheetRow);
  verifier.verifyAll();
}

function getDocPlnAmounts(doc: DocumentRecord, fallbackEurRate: number): {
  origCurrency: string;
  origNet: number;
  origVat: number;
  origGross: number;
  rate: number;
  netPln: number;
  vatPln: number;
  grossPln: number;
  paidPln: number;
  compPln: number;
} {
  const origCurr = (doc.originalCurrency || doc.currency || 'PLN').toUpperCase();
  const isForeignOther = Boolean(doc.originalCurrency);
  const isEur = !isForeignOther && (doc.currency || 'PLN').toUpperCase() === 'EUR';
  const effectiveEurRate = Number(doc.exchangeRate) || fallbackEurRate || 1;
  const displayRate = isForeignOther ? (Number(doc.exchangeRate) || 0) : isEur ? effectiveEurRate : 1;

  // When originalCurrency is set, grossAmount/vatAmount/netAmount are already stored in PLN.
  const netPln = round2(isForeignOther ? Number(doc.netAmount) || 0 : isEur ? (Number(doc.netAmount) || 0) * effectiveEurRate : Number(doc.netAmount) || 0);
  const vatPln = round2(isForeignOther ? Number(doc.vatAmount) || 0 : isEur ? (Number(doc.vatAmount) || 0) * effectiveEurRate : Number(doc.vatAmount) || 0);
  const grossPln = round2(isForeignOther ? Number(doc.grossAmount) || 0 : isEur ? (Number(doc.grossAmount) || 0) * effectiveEurRate : Number(doc.grossAmount) || 0);

  const origNet = round2(isForeignOther ? Number(doc.originalNetAmount ?? doc.netAmount) || 0 : Number(doc.netAmount) || 0);
  const origVat = round2(isForeignOther ? Number(doc.originalVatAmount ?? 0) || 0 : Number(doc.vatAmount) || 0);
  const origGross = round2(isForeignOther ? Number(doc.originalGrossAmount ?? doc.grossAmount) || 0 : Number(doc.grossAmount) || 0);

  const recon = evaluateDocumentReconciliation(doc, false);
  const cashMul = isEur ? effectiveEurRate : 1;
  const paidPln = round2((Number(recon.paidAmount) || 0) * cashMul);
  const compPln = round2((Number(recon.compensatedAmount) || 0) * cashMul);

  return {
    origCurrency: origCurr,
    origNet,
    origVat,
    origGross,
    rate: displayRate,
    netPln,
    vatPln,
    grossPln,
    paidPln,
    compPln
  };
}

function renderDocumentsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    kind: 'REVENUE' | 'COST';
    year: number;
    docs: DocumentRecord[];
    lookups: CashflowLinkLookups;
    isGlobalGrossMode: boolean;
    fallbackEurRate: number;
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { kind, year, docs, lookups, isGlobalGrossMode, fallbackEurRate, plnFmt, dateStr, lang } = params;
  const isCost = kind === 'COST';
  const filtered = docs
    .filter((d) =>
      isCost ? (d.documentType || 'COST') === 'COST' || d.documentType === 'COMMISSION' : d.documentType === 'REVENUE'
    )
    .sort((a, b) => {
      const dA = (a.issuedOn || a.saleDate || '').substring(0, 10);
      const dB = (b.issuedOn || b.saleDate || '').substring(0, 10);
      const dCmp = dA.localeCompare(dB);
      if (dCmp !== 0) return dCmp;
      const nCmp = String(a.invoiceNumber || '').localeCompare(String(b.invoiceNumber || ''), lang === 'en' ? 'en' : 'pl', { numeric: true });
      if (nCmp !== 0) return nCmp;
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });

  const title = `${isCost ? txL(lang, 'DOKUMENTY KOSZTÓW', 'COST DOCUMENTS') : txL(lang, 'DOKUMENTY PRZYCHODÓW', 'REVENUE DOCUMENTS')} ${year}`;
  const subtitle = formatAsOfSubtitle(lang, dateStr, 'Liczba dokumentów', 'Documents count', filtered.length);

  const headers = isCost
    ? localizeHeaders(lang, [
        ['Lp.', 'No.'], ['Data wyst.', 'Issue Date'], ['Data sprzed.', 'Sale Date'], ['Termin płat.', 'Payment Due'],
        ['Rodzaj', 'Type'], ['Źródło', 'Source'], ['Nr dokumentu', 'Document No.'], ['Nr KSeF', 'KSeF No.'],
        ['Wystawca', 'Issuer'], ['NIP wystawcy', 'Issuer Tax ID'], ['Wal.', 'Curr.'], ['Netto (oryg.)', 'Net (Orig.)'],
        ['VAT (oryg.)', 'VAT (Orig.)'], ['Brutto (oryg.)', 'Gross (Orig.)'], ['Kurs', 'FX Rate'], ['Netto (PLN)', 'Net (PLN)'],
        ['VAT (PLN)', 'VAT (PLN)'], ['Brutto (PLN)', 'Gross (PLN)'], ['VAT odlicz.', 'VAT Deduct.'], ['Opłacono (PLN)', 'Paid (PLN)'],
        ['Skompens. (PLN)', 'Compensated (PLN)'], ['Pochodzenie płatności', 'Payment Origin'],
        ['Powiązane transakcje / rozliczenia', 'Linked Transactions / Settlements'], ['Kody alokacji', 'Allocation Codes'],
        ['Status', 'Status'], ['Opis', 'Description'], ['Uwagi robocze', 'Working Notes']
      ])
    : localizeHeaders(lang, [
        ['Lp.', 'No.'], ['Data wyst.', 'Issue Date'], ['Data sprzed.', 'Sale Date'], ['Źródło', 'Source'],
        ['Nr dokumentu', 'Document No.'], ['Nr KSeF', 'KSeF No.'], ['Nabywca', 'Buyer'], ['NIP nabywcy', 'Buyer Tax ID'],
        ['Wal.', 'Curr.'], ['Netto (oryg.)', 'Net (Orig.)'], ['VAT (oryg.)', 'VAT (Orig.)'], ['Brutto (oryg.)', 'Gross (Orig.)'],
        ['Kurs', 'FX Rate'], ['Netto (PLN)', 'Net (PLN)'], ['VAT (PLN)', 'VAT (PLN)'], ['Brutto (PLN)', 'Gross (PLN)'],
        ['Opłacono (PLN)', 'Paid (PLN)'], ['Skompens. (PLN)', 'Compensated (PLN)'],
        ['Powiązane transakcje / rozliczenia', 'Linked Transactions / Settlements'], ['Kody alokacji', 'Allocation Codes'],
        ['Status', 'Status'], ['Opis', 'Description'], ['Uwagi robocze', 'Working Notes']
      ]);

  const alignments: Array<'left' | 'right' | 'center'> = isCost
    ? [
        'center', 'center', 'center', 'center', 'center', 'center', 'left', 'left',
        'left', 'left', 'center', 'right', 'right', 'right', 'right',
        'right', 'right', 'right', 'center', 'right', 'right',
        'center', 'left', 'left', 'center', 'left', 'left'
      ]
    : [
        'center', 'center', 'center', 'center', 'left', 'left',
        'left', 'left', 'center', 'right', 'right', 'right', 'right',
        'right', 'right', 'right', 'right', 'right',
        'left', 'left', 'center', 'left', 'left'
      ];

  const { ws, verifier, totalCols } = initStandardSheet(wb, sheetName, title, subtitle, headers, alignments, lang);

  const statusLabels: Record<string, string> = {
    PAID: txL(lang, 'OPŁACONA', 'PAID'),
    PARTIALLY_PAID: txL(lang, 'CZĘŚCIOWO OPŁACONA', 'PARTIALLY PAID'),
    UNPAID: txL(lang, 'NIEOPŁACONA', 'UNPAID'),
    DISCREPANCY: txL(lang, 'ROZBIEŻNOŚĆ', 'DISCREPANCY')
  };
  const sourceLabels: Record<string, string> = {
    KSEF: 'KSeF',
    REQUEST: txL(lang, 'Wniosek', 'Request'),
    MANUAL: txL(lang, 'Ręczny', 'Manual')
  };
  const originLabels: Record<string, string> = {
    TRANSACTIONS: txL(lang, 'Przelew', 'Transfer'),
    ADVANCE: txL(lang, 'Zaliczka', 'Advance'),
    DELEGATION: txL(lang, 'Delegacja', 'Delegation')
  };

  let sumNetPln = 0;
  let sumVatPln = 0;
  let sumGrossPln = 0;
  let sumPaidPln = 0;
  let sumCompPln = 0;

  filtered.forEach((doc, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const fx = getDocPlnAmounts(doc, fallbackEurRate);
    const recon = evaluateDocumentReconciliation(doc, isGlobalGrossMode);
    const currFmt = fx.origCurrency === 'EUR' ? EUR_FORMAT : fx.origCurrency === 'PLN' ? plnFmt : `#,##0.00" ${fx.origCurrency}"`;
    const allocText =
      !doc.codeAllocations?.length && doc.paymentOrigin === 'DELEGATION' && (doc.delegationId || doc.linkedDelegationId)
        ? txL(lang, 'Rozliczone przez delegację', 'Settled via delegation')
        : (doc.codeAllocations || [])
            .map((a) => `${a.code || a.linkedCode || ''} (${getDocumentAllocationDisplayAmount(doc, a, isGlobalGrossMode).toFixed(2)} PLN)`)
            .join('; ');

    const settlementLinksText = formatDocumentSettlementLinks(doc, lookups, lang);
    const rowVals: any[] = isCost
      ? [
          idx + 1,
          formatIsoDate(doc.issuedOn),
          formatIsoDate(doc.saleDate),
          formatIsoDate(doc.paymentDeadline),
          doc.documentType === 'COMMISSION' ? txL(lang, 'Prowizja', 'Commission') : txL(lang, 'Koszt', 'Cost'),
          sourceLabels[doc.source || 'MANUAL'] || doc.source || txL(lang, 'Ręczny', 'Manual'),
          doc.invoiceNumber || '',
          doc.ksefNumber || '',
          doc.issuedBy || '',
          doc.issuedByTaxId || '',
          fx.origCurrency,
          fx.origNet,
          fx.origVat,
          fx.origGross,
          fx.rate || '',
          fx.netPln,
          fx.vatPln,
          fx.grossPln,
          doc.isVatDeductible === false ? txL(lang, 'Nie', 'No') : txL(lang, 'Tak', 'Yes'),
          fx.paidPln,
          fx.compPln,
          originLabels[doc.paymentOrigin || 'TRANSACTIONS'] || doc.paymentOrigin || '',
          settlementLinksText,
          allocText,
          statusLabels[recon.status] || recon.status,
          doc.notes || '',
          doc.workingNotes || ''
        ]
      : [
          idx + 1,
          formatIsoDate(doc.issuedOn),
          formatIsoDate(doc.saleDate),
          sourceLabels[doc.source || 'MANUAL'] || doc.source || txL(lang, 'Ręczny', 'Manual'),
          doc.invoiceNumber || '',
          doc.ksefNumber || '',
          doc.issuedTo || doc.issuedBy || '',
          doc.issuedToTaxId || doc.issuedByTaxId || '',
          fx.origCurrency,
          fx.origNet,
          fx.origVat,
          fx.origGross,
          fx.rate || '',
          fx.netPln,
          fx.vatPln,
          fx.grossPln,
          fx.paidPln,
          fx.compPln,
          settlementLinksText,
          allocText,
          statusLabels[recon.status] || recon.status,
          doc.notes || '',
          doc.workingNotes || ''
        ];

    rowVals.forEach((v, cIdx) => {
      const cell = row.getCell(cIdx + 1);
      cell.value = v;
      cell.alignment = {
        horizontal: alignments[cIdx] || 'left',
        vertical: 'middle',
        wrapText: cIdx === totalCols - 5 || cIdx === totalCols - 4 || cIdx >= totalCols - 2
      };
    });

    const origStart = isCost ? 12 : 10;
    row.getCell(origStart).numFmt = currFmt;
    row.getCell(origStart + 1).numFmt = currFmt;
    row.getCell(origStart + 2).numFmt = currFmt;
    if (typeof row.getCell(origStart + 3).value === 'number') {
      row.getCell(origStart + 3).numFmt = FX_RATE_FORMAT;
    }

    const netPlnCol = isCost ? 16 : 14;
    const vatPlnCol = isCost ? 17 : 15;
    const grossPlnCol = isCost ? 18 : 16;
    const paidPlnCol = isCost ? 20 : 17;
    const compPlnCol = isCost ? 21 : 18;

    [netPlnCol, vatPlnCol, grossPlnCol, paidPlnCol, compPlnCol].forEach((c) => {
      row.getCell(c).numFmt = plnFmt;
    });
    verifier.recordValue(netPlnCol, rIdx, fx.netPln);
    verifier.recordValue(vatPlnCol, rIdx, fx.vatPln);
    verifier.recordValue(grossPlnCol, rIdx, fx.grossPln);
    verifier.recordValue(paidPlnCol, rIdx, fx.paidPln);
    verifier.recordValue(compPlnCol, rIdx, fx.compPln);

    sumNetPln += fx.netPln;
    sumVatPln += fx.vatPln;
    sumGrossPln += fx.grossPln;
    sumPaidPln += fx.paidPln;
    sumCompPln += fx.compPln;

    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  const netPlnCol = isCost ? 16 : 14;
  const vatPlnCol = isCost ? 17 : 15;
  const grossPlnCol = isCost ? 18 : 16;
  const paidPlnCol = isCost ? 20 : 17;
  const compPlnCol = isCost ? 21 : 18;

  const colWidths = isCost
    ? [
        { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 10, max: 12 }, { min: 10, max: 12 },
        { min: 18, max: 28 }, { min: 22, max: 32 }, { min: 24, max: 38 }, { min: 14, max: 16 }, { min: 7, max: 8 },
        { min: 15, max: 18 }, { min: 14, max: 17 }, { min: 15, max: 18 }, { min: 10, max: 12 },
        { min: 16, max: 20 }, { min: 15, max: 18 }, { min: 16, max: 20 }, { min: 11, max: 12 },
        { min: 16, max: 20 }, { min: 15, max: 18 }, { min: 14, max: 18 }, { min: 26, max: 46 }, { min: 22, max: 38 },
        { min: 18, max: 22 }, { min: 22, max: 40 }, { min: 20, max: 38 }
      ]
    : [
        { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 10, max: 12 },
        { min: 18, max: 28 }, { min: 22, max: 32 }, { min: 24, max: 38 }, { min: 14, max: 16 }, { min: 7, max: 8 },
        { min: 15, max: 18 }, { min: 14, max: 17 }, { min: 15, max: 18 }, { min: 10, max: 12 },
        { min: 16, max: 20 }, { min: 15, max: 18 }, { min: 16, max: 20 },
        { min: 16, max: 20 }, { min: 15, max: 18 }, { min: 26, max: 46 }, { min: 22, max: 38 },
        { min: 18, max: 22 }, { min: 22, max: 40 }, { min: 20, max: 38 }
      ];

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: filtered.length,
    firstDataRow: 4,
    colWidths,
    lang,
    emptyMessage: txL(lang, 'Brak dokumentów w wybranym okresie', 'No documents in selected period'),
    sumConfig: {
      label: isCost
        ? txL(lang, 'SUMA DOKUMENTÓW KOSZTÓW (PLN)', 'TOTAL COST DOCUMENTS (PLN)')
        : txL(lang, 'SUMA DOKUMENTÓW PRZYCHODÓW (PLN)', 'TOTAL REVENUE DOCUMENTS (PLN)'),
      labelMergeEndCol: isCost ? 15 : 13,
      sumColumns: [
        { colIdx: netPlnCol, expected: sumNetPln, numFmt: plnFmt },
        { colIdx: vatPlnCol, expected: sumVatPln, numFmt: plnFmt },
        { colIdx: grossPlnCol, expected: sumGrossPln, numFmt: plnFmt },
        { colIdx: paidPlnCol, expected: sumPaidPln, numFmt: plnFmt },
        { colIdx: compPlnCol, expected: sumCompPln, numFmt: plnFmt }
      ]
    }
  });
}

function renderCompensationsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    compensations: DocumentCompensationRecord[];
    lookups: CashflowLinkLookups;
    fallbackEurRate: number;
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, compensations, lookups, fallbackEurRate, plnFmt, dateStr, lang } = params;
  const resolveDate = (c: DocumentCompensationRecord) =>
    getCompensationEffectiveDate(c) || String(c.createdAt || '').substring(0, 10);
  const sorted = [...compensations].sort((a, b) => {
    const dA = resolveDate(a);
    const dB = resolveDate(b);
    const dCmp = dA.localeCompare(dB);
    if (dCmp !== 0) return dCmp;
    return String(a.compensationNumber || a.counterpartyName || '').localeCompare(
      String(b.compensationNumber || b.counterpartyName || ''),
      lang === 'en' ? 'en' : 'pl',
      { numeric: true }
    );
  });

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Data efektywna', 'Effective Date'], ['Nr kompensaty', 'Compensation No.'], ['Kontrahent', 'Counterparty'],
    ['NIP', 'Tax ID'], ['Waluta', 'Currency'], ['Faktury kosztowe', 'Cost Invoices'], ['Faktury przychodowe', 'Revenue Invoices'],
    ['Kwota kompensaty (wal.)', 'Compensation (Curr.)'], ['Kwota kompensaty (PLN)', 'Compensation (PLN)'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'center', 'left', 'left', 'left', 'center',
    'left', 'left', 'right', 'right', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'KOMPENSATY WZAJEMNE', 'MUTUAL COMPENSATIONS')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba kompensat', 'Compensations count', sorted.length),
    headers,
    alignments,
    lang
  );

  let sumPln = 0;
  sorted.forEach((c, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const curr = (c.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
    const costItemsSum = round2((c.costItems || []).reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0));
    const amt = round2(Number(c.totalCompensatedAmount) || costItemsSum || 0);
    const amtPln = round2(curr === 'EUR' ? amt * (fallbackEurRate || 1) : amt);
    sumPln += amtPln;

    const formatSide = (items: DocumentCompensationRecord['costItems']) =>
      (items || [])
        .map((it) => {
          const doc = it.docId ? lookups.docMap.get(it.docId) : undefined;
          const inv = it.invoiceNumber || doc?.invoiceNumber || it.docId;
          return `${inv} (${(Number(it.compensatedAmount) || 0).toFixed(2)} ${it.currency || curr})`;
        })
        .join('; ');

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = formatIsoDate(resolveDate(c));
    row.getCell(3).value = c.compensationNumber || '';
    row.getCell(4).value = c.counterpartyName || '';
    row.getCell(5).value = c.counterpartyTaxId || '';
    row.getCell(6).value = curr;
    row.getCell(7).value = formatSide(c.costItems);
    row.getCell(8).value = formatSide(c.revenueItems);
    row.getCell(9).value = amt;
    row.getCell(9).numFmt = curr === 'EUR' ? EUR_FORMAT : plnFmt;
    row.getCell(10).value = amtPln;
    row.getCell(10).numFmt = plnFmt;
    verifier.recordValue(10, rIdx, amtPln);
    row.getCell(11).value = c.notes || '';

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 6 || cIdx === 7 || cIdx === 10 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: sorted.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 13, max: 15 }, { min: 16, max: 22 }, { min: 22, max: 36 }, { min: 14, max: 16 }, { min: 8, max: 10 },
      { min: 26, max: 44 }, { min: 26, max: 44 }, { min: 18, max: 22 }, { min: 18, max: 22 }, { min: 20, max: 38 }
    ],
    lang,
    emptyMessage: txL(lang, 'Brak kompensat w wybranym roku', 'No compensations in selected year'),
    sumConfig: {
      label: txL(lang, 'SUMA KOMPENSAT (PLN)', 'TOTAL COMPENSATIONS (PLN)'),
      labelMergeEndCol: 9,
      sumColumns: [{ colIdx: 10, expected: sumPln, numFmt: plnFmt }]
    }
  });
}

function renderFiscalReportsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    fiscalReports: FiscalMonthlyReport[];
    lookups: CashflowLinkLookups;
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, fiscalReports, lookups, plnFmt, dateStr, lang } = params;
  const sortedMonths = [...fiscalReports].sort((a, b) => (a.monthNumber || 0) - (b.monthNumber || 0));

  const formatFiscalLinkedTxs = (linked: FiscalMonthlyReport['linkedTransactions'] | undefined): string => {
    const transferLbl = txL(lang, 'Przelew', 'Transfer');
    return (linked || [])
      .map((lt) => {
        const tx = lt.txId ? lookups.txMap.get(lt.txId) : undefined;
        const dStr = formatIsoDate(lt.date || tx?.bookingDate || tx?.operationDate);
        const titleOrParty = (lt.transferTitle || tx?.transferTitle || lt.counterparty || tx?.partyName || '').trim();
        const amt = round2(Number(lt.amount) || 0).toFixed(2);
        const meta = [dStr, titleOrParty ? `"${titleOrParty}"` : ''].filter(Boolean).join(' ');
        return `${transferLbl}${meta ? ' ' + meta : ''} (${amt} PLN)`;
      })
      .join('; ');
  };

  interface FiscalExportRow {
    monthKey: string;
    saleDate: string;
    printDate: string;
    reportNumber: string;
    gross: number;
    vat: number;
    net: number;
    paid: number;
    linkedTxsText: string;
    allocations: string;
    status: string;
    notes: string;
  }

  const flatRows: FiscalExportRow[] = [];
  for (const m of sortedMonths) {
    const daily = [...(m.dailyReports || [])].sort((a, b) => {
      const dA = (a.saleDate || a.printDate || '').substring(0, 10);
      const dB = (b.saleDate || b.printDate || '').substring(0, 10);
      const cmp = dA.localeCompare(dB);
      if (cmp !== 0) return cmp;
      return String(a.reportNumber || a.dailyReportNumber || '').localeCompare(
        String(b.reportNumber || b.dailyReportNumber || ''),
        lang === 'en' ? 'en' : 'pl',
        { numeric: true }
      );
    });

    for (const dr of daily as FiscalDailyReport[]) {
      const recon = evaluateFiscalDailyReconciliation(dr, false);
      const allocsText = (dr.codeAllocations || []).length > 0
        ? (dr.codeAllocations || []).map((a) => `${a.code || a.linkedCode || ''} (${(Number(a.allocatedNetAmount ?? a.amount) || 0).toFixed(2)})`).join('; ')
        : '';
      const statusText =
        recon.status === 'PAID'
          ? txL(lang, 'OPŁACONY', 'PAID')
          : recon.status === 'PARTIALLY_PAID'
          ? txL(lang, 'CZĘŚCIOWO', 'PARTIAL')
          : recon.status === 'DISCREPANCY'
          ? txL(lang, 'ROZBIEŻNOŚĆ', 'DISCREPANCY')
          : txL(lang, 'NIEOPŁACONY', 'UNPAID');
      flatRows.push({
        monthKey: m.monthKey || `${m.year}-${String(m.monthNumber).padStart(2, '0')}`,
        saleDate: dr.saleDate || '',
        printDate: dr.printDate || '',
        reportNumber: dr.reportNumber || dr.dailyReportNumber || '',
        gross: round2(Number(dr.grossAmount) || 0),
        vat: round2(Number(dr.vatAmount) || 0),
        net: round2(Number(dr.netAmount) || 0),
        paid: round2(Number(recon.paidAmount) || 0),
        linkedTxsText: formatFiscalLinkedTxs(dr.linkedTransactions),
        allocations: allocsText,
        status: statusText,
        notes: dr.notes || ''
      });
    }

    const legacyPaid = round2((m.linkedTransactions || []).reduce((acc, lt) => acc + (Number(lt.amount) || 0), 0));
    if (legacyPaid > 0) {
      const mLabel =
        lang === 'en'
          ? m.getMonthName('en')
          : lang === 'both'
          ? `${m.getMonthName('pl')} / ${m.getMonthName('en')}`
          : m.getMonthName('pl');
      flatRows.push({
        monthKey: m.monthKey || `${m.year}-${String(m.monthNumber).padStart(2, '0')}`,
        saleDate: `${m.monthKey || year}-28`,
        printDate: '',
        reportNumber: `${txL(lang, 'Miesięczne rozliczenie', 'Monthly settlement')} (${mLabel})`,
        gross: 0,
        vat: 0,
        net: 0,
        paid: legacyPaid,
        linkedTxsText: formatFiscalLinkedTxs(m.linkedTransactions),
        allocations: '',
        status: txL(lang, 'PRZELEW MIESIĘCZNY', 'MONTHLY TRANSFER'),
        notes: ''
      });
    }
  }

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Miesiąc', 'Month'], ['Data sprzedaży', 'Sale Date'], ['Data wydruku', 'Print Date'],
    ['Nr raportu dobowego', 'Daily Report No.'], ['Brutto (PLN)', 'Gross (PLN)'], ['VAT (PLN)', 'VAT (PLN)'],
    ['Netto (PLN)', 'Net (PLN)'], ['Rozliczono z banku (PLN)', 'Settled via Bank (PLN)'],
    ['Powiązane transakcje', 'Linked Transactions'], ['Kody alokacji', 'Allocation Codes'],
    ['Status', 'Status'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'center', 'center', 'center', 'left',
    'right', 'right', 'right', 'right', 'left', 'left', 'center', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'RAPORTY FISKALNE DOBOWE', 'DAILY FISCAL REPORTS')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba pozycji', 'Items count', flatRows.length),
    headers,
    alignments,
    lang
  );

  let sumGross = 0;
  let sumVat = 0;
  let sumNet = 0;
  let sumPaid = 0;

  flatRows.forEach((r, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    row.getCell(1).value = idx + 1;
    row.getCell(2).value = r.monthKey;
    row.getCell(3).value = formatIsoDate(r.saleDate);
    row.getCell(4).value = formatIsoDate(r.printDate);
    row.getCell(5).value = r.reportNumber;
    row.getCell(6).value = r.gross;
    row.getCell(7).value = r.vat;
    row.getCell(8).value = r.net;
    row.getCell(9).value = r.paid;
    row.getCell(10).value = r.linkedTxsText;
    row.getCell(11).value = r.allocations;
    row.getCell(12).value = r.status;
    row.getCell(13).value = r.notes;

    [6, 7, 8, 9].forEach((c) => {
      row.getCell(c).numFmt = plnFmt;
    });
    verifier.recordValue(6, rIdx, r.gross);
    verifier.recordValue(7, rIdx, r.vat);
    verifier.recordValue(8, rIdx, r.net);
    verifier.recordValue(9, rIdx, r.paid);
    sumGross += r.gross;
    sumVat += r.vat;
    sumNet += r.net;
    sumPaid += r.paid;

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 9 || cIdx === 10 || cIdx === 12 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: flatRows.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 10, max: 12 }, { min: 13, max: 15 }, { min: 13, max: 15 }, { min: 18, max: 26 },
      { min: 16, max: 20 }, { min: 14, max: 18 }, { min: 16, max: 20 }, { min: 18, max: 22 }, { min: 24, max: 44 },
      { min: 22, max: 36 }, { min: 15, max: 18 }, { min: 20, max: 38 }
    ],
    lang,
    emptyMessage: txL(lang, 'Brak raportów fiskalnych w wybranym roku', 'No fiscal reports in selected year'),
    sumConfig: {
      label: txL(lang, 'SUMA RAPORTÓW FISKALNYCH (PLN)', 'TOTAL FISCAL REPORTS (PLN)'),
      labelMergeEndCol: 5,
      sumColumns: [
        { colIdx: 6, expected: sumGross, numFmt: plnFmt },
        { colIdx: 7, expected: sumVat, numFmt: plnFmt },
        { colIdx: 8, expected: sumNet, numFmt: plnFmt },
        { colIdx: 9, expected: sumPaid, numFmt: plnFmt }
      ]
    }
  });
}

function renderBankTransactionsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    currency: 'PLN' | 'EUR';
    direction: 'INFLOW' | 'OUTFLOW';
    txs: BankTransactionRecord[];
    lookups: CashflowLinkLookups;
    fallbackEurRate: number;
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, currency, direction, txs, lookups, fallbackEurRate, plnFmt, dateStr, lang } = params;
  const isEur = currency === 'EUR';
  const isInflow = direction === 'INFLOW';
  const filtered = txs
    .filter((t) => getTxCurrency(t) === currency && isTxInflow(t) === isInflow)
    .sort(compareTxsOldestFirst);

  const dirPl = isInflow ? 'WPŁYWY' : 'WYDATKI';
  const dirEn = isInflow ? 'INFLOWS' : 'OUTFLOWS';
  const partyPair: readonly [string, string] = isInflow ? ['Nadawca', 'Sender'] : ['Odbiorca', 'Recipient'];

  const headers = isEur
    ? localizeHeaders(lang, [
        ['Lp.', 'No.'], ['Data księg.', 'Booking Date'], ['Data op.', 'Operation Date'], partyPair,
        ['Rachunek kontrahenta', 'Counterparty Account'], ['Tytuł operacji', 'Transfer Title'],
        [`Kwota (${currency})`, `Amount (${currency})`], ['Kurs', 'FX Rate'], ['Data kursu', 'FX Date'],
        ['Wartość (PLN)', 'Value (PLN)'], ['Saldo po op. (EUR)', 'Balance After (EUR)'],
        ['Status', 'Status'], ['Powiązania / Kody budżetowe', 'Links / Budget Codes'], ['Uwagi', 'Notes']
      ])
    : localizeHeaders(lang, [
        ['Lp.', 'No.'], ['Data księg.', 'Booking Date'], ['Data op.', 'Operation Date'], partyPair,
        ['Rachunek kontrahenta', 'Counterparty Account'], ['Tytuł operacji', 'Transfer Title'],
        ['Kwota (PLN)', 'Amount (PLN)'], ['Saldo po op. (PLN)', 'Balance After (PLN)'],
        ['Status', 'Status'], ['Powiązania / Kody budżetowe', 'Links / Budget Codes'], ['Uwagi', 'Notes']
      ]);

  const alignments: Array<'left' | 'right' | 'center'> = isEur
    ? [
        'center', 'center', 'center', 'left', 'left',
        'left', 'right', 'right', 'center', 'right', 'right',
        'center', 'left', 'left'
      ]
    : [
        'center', 'center', 'center', 'left', 'left',
        'left', 'right', 'right',
        'center', 'left', 'left'
      ];

  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, `${dirPl} BANKOWE ${currency}`, `BANK ${dirEn} ${currency}`)} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba operacji', 'Transactions count', filtered.length),
    headers,
    alignments,
    lang
  );

  const statusLabels: Record<string, string> = {
    MATCHED: txL(lang, 'DOPASOWANA', 'MATCHED'),
    DIRECT_CODED: txL(lang, 'BEZPOŚR. KOD', 'DIRECT CODE'),
    DISCREPANCY: txL(lang, 'ROZBIEŻNOŚĆ', 'DISCREPANCY'),
    UNLINKED: txL(lang, 'NIEROZLICZONA', 'UNLINKED')
  };

  let sumOrig = 0;
  let sumPln = 0;

  filtered.forEach((tx, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const absAmt = round2(Math.abs(Number(tx.amount) || 0));
    const rate = isEur ? (Number(tx.exchangeRate) || fallbackEurRate || 1) : 1;
    const plnVal = round2(absAmt * rate);
    sumOrig += absAmt;
    sumPln += plnVal;

    const links = formatTxLinksSummary(tx, lang, lookups);
    const statusText = statusLabels[tx.reconciliationStatus || 'UNLINKED'] || tx.reconciliationStatus || '';
    const hasBalanceAfter =
      tx.balanceAfter !== undefined && tx.balanceAfter !== null && Number.isFinite(Number(tx.balanceAfter));
    const balAfterVal = hasBalanceAfter ? round2(Number(tx.balanceAfter)) : '';

    const vals = isEur
      ? [
          idx + 1,
          formatIsoDate(tx.bookingDate),
          formatIsoDate(tx.operationDate),
          tx.partyName || '',
          tx.partyAccount || '',
          tx.transferTitle || '',
          absAmt,
          rate,
          formatIsoDate(tx.exchangeDate),
          plnVal,
          balAfterVal,
          statusText,
          links,
          tx.notes || ''
        ]
      : [
          idx + 1,
          formatIsoDate(tx.bookingDate),
          formatIsoDate(tx.operationDate),
          tx.partyName || '',
          tx.partyAccount || '',
          tx.transferTitle || '',
          absAmt,
          balAfterVal,
          statusText,
          links,
          tx.notes || ''
        ];

    vals.forEach((v, cIdx) => {
      const cell = row.getCell(cIdx + 1);
      cell.value = v;
      cell.alignment = {
        horizontal: alignments[cIdx] || 'left',
        vertical: 'middle',
        wrapText: cIdx === 3 || cIdx === 5 || cIdx === (isEur ? 12 : 9) || cIdx === totalCols - 1
      };
    });

    if (isEur) {
      row.getCell(7).numFmt = EUR_FORMAT;
      row.getCell(8).numFmt = FX_RATE_FORMAT;
      row.getCell(10).value = { formula: `ROUND(G${rIdx}*H${rIdx},2)`, result: plnVal };
      row.getCell(10).numFmt = plnFmt;
      if (hasBalanceAfter) row.getCell(11).numFmt = EUR_FORMAT;
      verifier.recordValue(7, rIdx, absAmt);
      verifier.recordValue(8, rIdx, rate);
      verifier.addCustomCheck(10, rIdx, plnVal, `ROUND(G${rIdx}*H${rIdx},2)`, (map) =>
        round2((map.get(`G${rIdx}`) ?? 0) * (map.get(`H${rIdx}`) ?? 0))
      );
    } else {
      row.getCell(7).numFmt = plnFmt;
      if (hasBalanceAfter) row.getCell(8).numFmt = plnFmt;
      verifier.recordValue(7, rIdx, absAmt);
    }

    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  const colWidths = isEur
    ? [
        { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 22, max: 36 }, { min: 20, max: 30 },
        { min: 26, max: 46 }, { min: 16, max: 20 }, { min: 10, max: 12 }, { min: 12, max: 14 }, { min: 16, max: 20 }, { min: 17, max: 21 },
        { min: 15, max: 18 }, { min: 24, max: 42 }, { min: 20, max: 36 }
      ]
    : [
        { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 22, max: 36 }, { min: 20, max: 30 },
        { min: 26, max: 46 }, { min: 16, max: 20 }, { min: 17, max: 21 },
        { min: 15, max: 18 }, { min: 24, max: 42 }, { min: 20, max: 36 }
      ];

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: filtered.length,
    firstDataRow: 4,
    colWidths,
    lang,
    emptyMessage: txL(
      lang,
      `Brak operacji (${dirPl.toLowerCase()} ${currency}) w wybranym okresie`,
      `No transactions (${dirEn.toLowerCase()} ${currency}) in selected period`
    ),
    sumConfig: {
      label: txL(lang, `SUMA ${dirPl} ${currency}`, `TOTAL ${dirEn} ${currency}`),
      labelMergeEndCol: 6,
      sumColumns: isEur
        ? [
            { colIdx: 7, expected: sumOrig, numFmt: EUR_FORMAT },
            { colIdx: 10, expected: sumPln, numFmt: plnFmt }
          ]
        : [{ colIdx: 7, expected: sumPln, numFmt: plnFmt }]
    }
  });
}

function renderEventsSubBudgetsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    meetings: MeetingRecord[];
    folders: MeetingFolderRecord[];
    lang: BudgetExportLanguage;
    plnFmt: string;
    signedPlnFmt: string;
    dateStr: string;
  }
): void {
  const { year, meetings, folders, lang, plnFmt, signedPlnFmt, dateStr } = params;
  const folderMap = new Map(folders.map((f) => [f.id, getMeetingFolderDisplayName(f, lang === 'en' ? 'en' : 'pl')]));
  const events = meetings
    .filter((m) => (m.subBudgetKind || 'EVENT') === 'EVENT')
    .sort((a, b) => {
      const sA = (a.startDate || '').substring(0, 10) || '9999-12-31';
      const sB = (b.startDate || '').substring(0, 10) || '9999-12-31';
      const dCmp = sA.localeCompare(sB);
      if (dCmp !== 0) return dCmp;
      const oA = a.displayOrder ?? Number.MAX_SAFE_INTEGER;
      const oB = b.displayOrder ?? Number.MAX_SAFE_INTEGER;
      if (oA !== oB) return oA - oB;
      return String(a.code || '').localeCompare(String(b.code || ''));
    });

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Folder', 'Folder'], ['Kod', 'Code'], ['Nazwa spotkania / projektu', 'Meeting / Project Name'],
    ['Linia przychodów', 'Revenue Budget Code'], ['Linia kosztów', 'Expense Budget Code'], ['Przychody (PLN)', 'Revenue (PLN)'],
    ['Koszty (PLN)', 'Costs (PLN)'], ['Wynik netto (PLN)', 'Net Result (PLN)'], ['Status', 'Status'],
    ['Aktywne', 'Active'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'left', 'left', 'left',
    'left', 'left', 'right', 'right',
    'right', 'center', 'center', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'SPOTKANIA I PROJEKTY', 'MEETINGS & PROJECTS')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba wydarzeń', 'Events count', events.length),
    headers,
    alignments,
    lang
  );

  let sumRev = 0;
  let sumCost = 0;
  let sumRes = 0;

  events.forEach((ev, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const rev = round2(Number(ev.totalRevenue) || 0);
    const cost = round2(Number(ev.totalCost) || 0);
    const res = round2(rev - cost);
    sumRev += rev;
    sumCost += cost;
    sumRes += res;

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = ev.folderId ? (folderMap.get(ev.folderId) || '') : '';
    row.getCell(3).value = ev.code || '';
    row.getCell(4).value = ev.name || '';
    row.getCell(5).value = ev.revenueBudgetCode || '';
    row.getCell(6).value = ev.expenseBudgetCode || ev.budgetCode || '';
    row.getCell(7).value = rev;
    row.getCell(8).value = cost;
    row.getCell(9).value = { formula: `G${rIdx}-H${rIdx}`, result: res };
    row.getCell(10).value = ev.status === 'SETTLED' ? txL(lang, 'ROZLICZONY', 'SETTLED') : txL(lang, 'OTWARTY', 'OPEN');
    row.getCell(11).value = ev.isActive !== false ? txL(lang, 'Tak', 'Yes') : txL(lang, 'Nie', 'No');
    row.getCell(12).value = ev.notes || '';

    [7, 8].forEach((c) => { row.getCell(c).numFmt = plnFmt; });
    row.getCell(9).numFmt = signedPlnFmt;
    verifier.recordValue(7, rIdx, rev);
    verifier.recordValue(8, rIdx, cost);
    verifier.addDiffCheck(9, rIdx, `G${rIdx}`, `H${rIdx}`, res, `G${rIdx}-H${rIdx}`);

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 3 || cIdx === 11 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: events.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 16, max: 24 }, { min: 12, max: 18 }, { min: 24, max: 40 },
      { min: 14, max: 20 }, { min: 14, max: 20 }, { min: 16, max: 20 }, { min: 16, max: 20 },
      { min: 16, max: 20 }, { min: 12, max: 15 }, { min: 9, max: 11 }, { min: 20, max: 38 }
    ],
    emptyMessage: txL(lang, 'Brak spotkań i projektów w wybranym roku', 'No meetings or projects in selected year'),
    lang,
    sumConfig: {
      label: txL(lang, 'SUMA SPOTKAŃ I PROJEKTÓW (PLN)', 'TOTAL MEETINGS & PROJECTS (PLN)'),
      labelMergeEndCol: 6,
      sumColumns: [
        { colIdx: 7, expected: sumRev, numFmt: plnFmt },
        { colIdx: 8, expected: sumCost, numFmt: plnFmt },
        { colIdx: 9, expected: sumRes, numFmt: signedPlnFmt }
      ]
    }
  });
}

function renderOperationalBudgetsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    meetings: MeetingRecord[];
    folders: MeetingFolderRecord[];
    lang: BudgetExportLanguage;
    plnFmt: string;
    signedPlnFmt: string;
    dateStr: string;
  }
): void {
  const { year, meetings, folders, lang, plnFmt, signedPlnFmt, dateStr } = params;
  const folderMap = new Map(folders.map((f) => [f.id, getMeetingFolderDisplayName(f, lang === 'en' ? 'en' : 'pl')]));
  const termRank: Record<string, number> = { H1: 1, H2: 2, FULL_YEAR: 3, CUSTOM: 4 };

  const groups = meetings
    .filter((m) => m.subBudgetKind === 'GROUP')
    .sort((a, b) => {
      const rA = termRank[a.termPeriod || 'FULL_YEAR'] ?? 9;
      const rB = termRank[b.termPeriod || 'FULL_YEAR'] ?? 9;
      if (rA !== rB) return rA - rB;
      const oA = a.displayOrder ?? Number.MAX_SAFE_INTEGER;
      const oB = b.displayOrder ?? Number.MAX_SAFE_INTEGER;
      if (oA !== oB) return oA - oB;
      return String(a.name || '').localeCompare(String(b.name || ''), 'pl');
    });

  interface OpRow {
    term: string;
    folder: string;
    groupName: string;
    code: string;
    name: string;
    parentLine: string;
    planned: number;
    actual: number;
    active: boolean;
    notes: string;
  }

  const termLabels: Record<string, string> = {
    H1: txL(lang, 'H1 (I półrocze)', 'H1 (1st Half)'),
    H2: txL(lang, 'H2 (II półrocze)', 'H2 (2nd Half)'),
    FULL_YEAR: txL(lang, 'Cały rok', 'Full Year'),
    CUSTOM: txL(lang, 'Niestandardowy', 'Custom')
  };
  const rows: OpRow[] = [];

  for (const g of groups) {
    const fName = g.folderId ? (folderMap.get(g.folderId) || '') : '';
    const term = g.termPeriod ? (termLabels[g.termPeriod] || g.termPeriod) : '';
    if (g.lines && g.lines.length > 0) {
      const sortedLines = [...g.lines].sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));
      for (const ln of sortedLines) {
        rows.push({
          term,
          folder: fName,
          groupName: g.name || '',
          code: ln.code || '',
          name: ln.name || '',
          parentLine: ln.expenseBudgetCode || g.expenseBudgetCode || '',
          planned: round2(Number(ln.plannedAmount) || 0),
          actual: round2(Number(ln.actualAmount) || 0),
          active: g.isActive !== false,
          notes: ln.notes || ''
        });
      }
    } else {
      rows.push({
        term,
        folder: fName,
        groupName: g.name || '',
        code: g.code || '',
        name: g.name || '',
        parentLine: g.expenseBudgetCode || '',
        planned: round2(Number(g.plannedAmount) || 0),
        actual: round2(Number(g.totalCost) || 0),
        active: g.isActive !== false,
        notes: g.notes || ''
      });
    }
  }

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Okres', 'Term'], ['Folder', 'Folder'], ['Grupa / Budżet', 'Group / Budget'],
    ['Kod linii', 'Line Code'], ['Nazwa linii', 'Line Name'],
    ['Kod główny budżetu', 'Main Budget Code'], ['Plan (PLN)', 'Plan (PLN)'], ['Wykonanie (PLN)', 'Actual (PLN)'],
    ['Pozostało (PLN)', 'Remaining (PLN)'], ['Realizacja %', 'Execution %'], ['Aktywny', 'Active'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'center', 'left', 'left', 'left', 'left',
    'left', 'right', 'right', 'right', 'right', 'center', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'BUDŻETY OPERACYJNE', 'OPERATIONAL BUDGETS')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba pozycji', 'Items count', rows.length),
    headers,
    alignments,
    lang
  );

  let sumPlanned = 0;
  let sumActual = 0;
  let sumRem = 0;

  rows.forEach((r, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const rem = round2(r.planned - r.actual);
    const pct = r.planned > 0 ? r.actual / r.planned : 0;
    sumPlanned += r.planned;
    sumActual += r.actual;
    sumRem += rem;

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = r.term;
    row.getCell(3).value = r.folder;
    row.getCell(4).value = r.groupName;
    row.getCell(5).value = r.code;
    row.getCell(6).value = r.name;
    row.getCell(7).value = r.parentLine;
    row.getCell(8).value = r.planned;
    row.getCell(9).value = r.actual;
    row.getCell(10).value = { formula: `H${rIdx}-I${rIdx}`, result: rem };
    row.getCell(11).value = { formula: `IF(H${rIdx}=0,0,I${rIdx}/H${rIdx})`, result: pct };
    row.getCell(12).value = r.active ? txL(lang, 'Tak', 'Yes') : txL(lang, 'Nie', 'No');
    row.getCell(13).value = r.notes;

    row.getCell(8).numFmt = plnFmt;
    row.getCell(9).numFmt = plnFmt;
    row.getCell(10).numFmt = signedPlnFmt;
    row.getCell(11).numFmt = PERCENT_FORMAT;
    verifier.recordValue(8, rIdx, r.planned);
    verifier.recordValue(9, rIdx, r.actual);
    verifier.addDiffCheck(10, rIdx, `H${rIdx}`, `I${rIdx}`, rem, `H${rIdx}-I${rIdx}`);

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 5 || cIdx === 12 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: rows.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 14, max: 18 }, { min: 16, max: 24 }, { min: 20, max: 30 }, { min: 14, max: 20 }, { min: 22, max: 36 },
      { min: 16, max: 22 }, { min: 16, max: 20 }, { min: 16, max: 20 }, { min: 16, max: 20 }, { min: 12, max: 14 }, { min: 9, max: 11 }, { min: 20, max: 36 }
    ],
    emptyMessage: txL(lang, 'Brak budżetów operacyjnych w wybranym roku', 'No operational budgets in selected year'),
    lang,
    sumConfig: {
      label: txL(lang, 'SUMA BUDŻETÓW OPERACYJNYCH (PLN)', 'TOTAL OPERATIONAL BUDGETS (PLN)'),
      labelMergeEndCol: 7,
      sumColumns: [
        { colIdx: 8, expected: sumPlanned, numFmt: plnFmt },
        { colIdx: 9, expected: sumActual, numFmt: plnFmt },
        { colIdx: 10, expected: sumRem, numFmt: signedPlnFmt }
      ]
    }
  });
}

function renderAdvancesSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    advances: AdvanceRecord[];
    fallbackEurRate: number;
    currentEurRate: number;
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, advances, fallbackEurRate, currentEurRate, plnFmt, dateStr, lang } = params;
  const sorted = [...advances].sort((a, b) => {
    const dA = (a.payoutDate || a.issuedDate || '').substring(0, 10);
    const dB = (b.payoutDate || b.issuedDate || '').substring(0, 10);
    const dCmp = dA.localeCompare(dB);
    if (dCmp !== 0) return dCmp;
    return String(a.advanceNumber || '').localeCompare(String(b.advanceNumber || ''), lang === 'en' ? 'en' : 'pl', { numeric: true });
  });

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Data wypłaty', 'Payout Date'], ['Data rozlicz.', 'Settlement Date'], ['Nr zaliczki', 'Advance No.'],
    ['Odbiorca', 'Recipient'], ['Cel i budżet', 'Purpose & Budget'], ['Kod budż.', 'Budget Code'], ['Wal.', 'Curr.'],
    ['Wypłacono (wal.)', 'Paid Out (Curr.)'], ['Rozliczono (wal.)', 'Settled (Curr.)'], ['Pozostało (wal.)', 'Remaining (Curr.)'],
    ['Kurs wypł.', 'Payout FX'], ['Wypłacono (PLN)', 'Paid Out (PLN)'], ['Rozliczono (PLN)', 'Settled (PLN)'],
    ['Pozostało (PLN)', 'Remaining (PLN)'], ['Typ op.', 'Op. Type'], ['Status', 'Status'],
    ['Rozliczone dokumenty', 'Settled Documents'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'center', 'center', 'left', 'left', 'left', 'left', 'center',
    'right', 'right', 'right', 'right',
    'right', 'right', 'right', 'center', 'center', 'left', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'REJESTR ZALICZEK', 'ADVANCES REGISTER')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba zaliczek', 'Advances count', sorted.length),
    headers,
    alignments,
    lang
  );

  let sumPayoutPln = 0;
  let sumUsedPln = 0;
  let sumRemPln = 0;

  const opLabels: Record<string, string> = {
    RETURN: txL(lang, 'Zwrot', 'Return'),
    TOP_UP: txL(lang, 'Dopłata', 'Top-up'),
    ZERO: 'Zero'
  };

  sorted.forEach((a, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const curr = (a.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
    const currFmt = curr === 'EUR' ? EUR_FORMAT : plnFmt;
    const payout = round2(Number(a.payoutGrossAmount) || 0);
    const used = round2(Number(a.usedGrossAmount) || 0);
    const rem = round2(payout - used);

    // Match advances-subtab.component.ts FX calculation rules
    const payoutRate = curr === 'EUR' ? (Number(a.payoutExchangeRate) || fallbackEurRate || 1) : 1;
    const settlementRate = curr === 'EUR' ? (Number(a.settlementExchangeRate) || payoutRate || currentEurRate || 1) : 1;
    const remRate = curr === 'EUR' ? (a.isSettled ? settlementRate : (currentEurRate || fallbackEurRate || 1)) : 1;

    const payoutPln = round2(payout * payoutRate);
    const usedPln = round2(used * settlementRate);
    const remPln = round2(rem * remRate);
    sumPayoutPln += payoutPln;
    sumUsedPln += usedPln;
    sumRemPln += remPln;

    const docsParts = [
      ...(a.settledDocumentSummaries || []).map(
        (d) => `${d.invoiceNumber || d.id} (${(Number(d.allocatedAmount) || 0).toFixed(2)} ${d.currency || curr})`
      ),
      ...(a.settledDelegationSummaries || []).map(
        (del) => `${txL(lang, 'Delegacja', 'Delegation')} ${del.sequenceNumber || del.id} (${(Number(del.allocatedAmount) || 0).toFixed(2)} PLN)`
      )
    ];
    const docsText = docsParts.join('; ');
    const statusText =
      a.status === 'SETTLED'
        ? txL(lang, 'ROZLICZONA', 'SETTLED')
        : a.status === 'PARTIALLY_SETTLED'
        ? txL(lang, 'CZĘŚCIOWO', 'PARTIAL')
        : txL(lang, 'OTWARTA', 'OPEN');

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = formatIsoDate(a.payoutDate || a.issuedDate);
    row.getCell(3).value = formatIsoDate(a.settledDate);
    row.getCell(4).value = a.advanceNumber || '';
    row.getCell(5).value = a.recipientName || '';
    row.getCell(6).value = a.explanationAndBudget || a.purpose || '';
    row.getCell(7).value = a.budgetCode || '';
    row.getCell(8).value = curr;
    row.getCell(9).value = payout;
    row.getCell(10).value = used;
    row.getCell(11).value = { formula: `I${rIdx}-J${rIdx}`, result: rem };
    row.getCell(12).value = payoutRate;
    row.getCell(13).value = payoutPln;
    row.getCell(14).value = usedPln;
    row.getCell(15).value = remPln;
    row.getCell(16).value = opLabels[a.operationType || 'ZERO'] || '';
    row.getCell(17).value = statusText;
    row.getCell(18).value = docsText;
    row.getCell(19).value = a.notes || '';

    [9, 10, 11].forEach((c) => { row.getCell(c).numFmt = currFmt; });
    row.getCell(12).numFmt = FX_RATE_FORMAT;
    [13, 14, 15].forEach((c) => { row.getCell(c).numFmt = plnFmt; });
    verifier.recordValue(9, rIdx, payout);
    verifier.recordValue(10, rIdx, used);
    verifier.addDiffCheck(11, rIdx, `I${rIdx}`, `J${rIdx}`, rem, `I${rIdx}-J${rIdx}`);
    verifier.recordValue(13, rIdx, payoutPln);
    verifier.recordValue(14, rIdx, usedPln);
    verifier.recordValue(15, rIdx, remPln);

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 5 || cIdx >= 17 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: sorted.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 13, max: 16 }, { min: 20, max: 30 },
      { min: 24, max: 38 }, { min: 14, max: 18 }, { min: 7, max: 8 }, { min: 15, max: 18 }, { min: 15, max: 18 },
      { min: 15, max: 18 }, { min: 10, max: 12 }, { min: 16, max: 20 }, { min: 16, max: 20 }, { min: 16, max: 20 },
      { min: 10, max: 12 }, { min: 14, max: 16 }, { min: 24, max: 38 }, { min: 18, max: 34 }
    ],
    emptyMessage: txL(lang, 'Brak zaliczek w wybranym roku', 'No advances in selected year'),
    lang,
    sumConfig: {
      label: txL(lang, 'SUMA ZALICZEK (PLN)', 'TOTAL ADVANCES (PLN)'),
      labelMergeEndCol: 12,
      sumColumns: [
        { colIdx: 13, expected: sumPayoutPln, numFmt: plnFmt },
        { colIdx: 14, expected: sumUsedPln, numFmt: plnFmt },
        { colIdx: 15, expected: sumRemPln, numFmt: plnFmt }
      ]
    }
  });
}

function renderGrantsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    grants: GrantRecord[];
    docs: DocumentRecord[];
    lookupDocs: DocumentRecord[];
    delegations: DelegationRecord[];
    lookupDelegations: DelegationRecord[];
    allTxs: BankTransactionRecord[];
    plnFmt: string;
    signedPlnFmt: string;
    dateStr: string;
    cutoffIso?: string;
    lang: BudgetExportLanguage;
    ignoreYearFilter?: boolean;
  }
): void {
  const {
    year,
    grants,
    docs,
    lookupDocs,
    delegations,
    lookupDelegations,
    allTxs,
    plnFmt,
    signedPlnFmt,
    dateStr,
    cutoffIso,
    lang,
    ignoreYearFilter = false
  } = params;

  const visibleGrants = [...(grants || [])]
    .filter((g) => {
      if (ignoreYearFilter) return Boolean(g?.id);
      if (!isGrantVisibleInYear(g, year)) return false;
      if (cutoffIso && g.startDate && !isOnOrBeforeCutoff(g.startDate, cutoffIso)) return false;
      return true;
    })
    .sort((a, b) => {
      const sCmp = String(a.startDate || '').localeCompare(String(b.startDate || ''));
      if (sCmp !== 0) return sCmp;
      return String(a.code || a.name || '').localeCompare(String(b.code || b.name || ''), 'pl');
    });

  // Deduplicate documents across current and cross-year lookup pools, respecting cutoff date
  const combinedDocsMap = new Map<string, DocumentRecord>();
  for (const d of [...(docs || []), ...(lookupDocs || [])]) {
    if (!d?.id) continue;
    if (!isOnOrBeforeCutoff(d.issuedOn || d.saleDate, cutoffIso)) continue;
    if (!combinedDocsMap.has(d.id)) {
      combinedDocsMap.set(d.id, d);
    }
  }
  const combinedDocs = Array.from(combinedDocsMap.values());

  const combinedDelsMap = new Map<string, DelegationRecord>();
  for (const d of [...(delegations || []), ...(lookupDelegations || [])]) {
    if (!d?.id) continue;
    if (!isOnOrBeforeCutoff(d.receivedDate, cutoffIso)) continue;
    if (!combinedDelsMap.has(d.id)) {
      combinedDelsMap.set(d.id, d);
    }
  }
  const combinedDels = Array.from(combinedDelsMap.values());

  const txById = new Map<string, BankTransactionRecord>();
  for (const t of allTxs || []) {
    if (t?.id) txById.set(t.id, t);
  }

  const totalCols = 14;
  const lastCol = colLetter(totalCols);
  const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 3 }] });
  const title = `${txL(lang, 'GRANTY', 'GRANTS')} ${year}`;
  applyWorksheetPrintSetup(ws, title, lang);
  const verifier = new WorksheetFormulaVerifier(sheetName);

  const r1 = ws.getRow(1);
  r1.getCell(1).value = title;
  ws.mergeCells(`A1:${lastCol}1`);
  r1.height = 24;
  styleRowCells(r1, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  r1.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };
  r1.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const r2 = ws.getRow(2);
  r2.getCell(1).value = formatAsOfSubtitle(lang, dateStr, 'Liczba grantów', 'Grants count', visibleGrants.length);
  ws.mergeCells(`A2:${lastCol}2`);
  r2.height = 18;
  styleRowCells(r2, totalCols, { fill: EXCEL_FILL.HEADER_BG, fontColor: FONT_COLOR.MUTED });
  r2.getCell(1).font = { name: 'Calibri', size: 10, color: { argb: FONT_COLOR.MUTED } };
  r2.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const writeSectionBanner = (rowIdx: number, text: string): void => {
    const row = ws.getRow(rowIdx);
    row.getCell(1).value = text;
    ws.mergeCells(`A${rowIdx}:${lastCol}${rowIdx}`);
    row.height = 20;
    styleRowCells(row, totalCols, { fill: EXCEL_FILL.TOP_GROUP, bold: true, bottomBorder: BORDER_THIN });
    row.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
  };

  let curRow = 3;
  writeSectionBanner(curRow++, `1. ${txL(lang, 'ZESTAWIENIE GRANTÓW', 'GRANTS SUMMARY')}`);

  const s1Headers = localizeHeaders(lang, [
    ['Lp.', 'No.'],
    ['Kod grantu', 'Grant Code'],
    ['Nazwa grantu', 'Grant Name'],
    ['Grantodawca', 'Grantor'],
    ['Nr umowy', 'Agreement No.'],
    ['Okres', 'Period'],
    ['Wal.', 'Curr.'],
    ['Podstawa', 'Basis'],
    ['Status', 'Status'],
    ['Wypłaty (wal.)', 'Payouts (Curr.)'],
    ['Plan z grantu', 'Grant Plan'],
    ['Wykon. z grantu', 'Grant Exec.'],
    ['Pozostało z grantu', 'Remaining Grant'],
    ['Wykon. śr. własne', 'Own Funds Exec.']
  ]);
  const s1Align: Array<'left' | 'right' | 'center'> = [
    'center', 'left', 'left', 'left', 'left', 'center', 'center', 'center', 'center',
    'right', 'right', 'right', 'right', 'right'
  ];

  const h1Row = ws.getRow(curRow);
  s1Headers.forEach((h, i) => {
    const cell = h1Row.getCell(i + 1);
    cell.value = h;
    cell.alignment = { horizontal: s1Align[i], vertical: 'middle', wrapText: true };
  });
  h1Row.height = 24;
  styleRowCells(h1Row, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });
  curRow++;

  interface GrantBudgetItemRow {
    grantCode: string;
    grantName: string;
    grantCurr: 'PLN' | 'EUR';
    itemCode: string;
    itemName: string;
    grantPlanned: number;
    grantExec: number;
    ownPlanned: number;
    ownExec: number;
    description: string;
  }
  interface GrantCostExportRow {
    grantCode: string;
    itemName: string;
    sourceKind: string;
    date: string;
    year: number;
    number: string;
    counterparty: string;
    docCurr: string;
    docFromGrant: number;
    docOwnFunds: number;
    rate?: number;
    grantCurr: 'PLN' | 'EUR';
    grantFromGrant: number;
    grantOwnFunds: number;
  }

  const budgetItemRows: GrantBudgetItemRow[] = [];
  const linkedCostRows: GrantCostExportRow[] = [];

  if (visibleGrants.length === 0) {
    const emptyR = ws.getRow(curRow);
    emptyR.getCell(1).value = txL(lang, 'Brak grantów aktywnych w wybranym roku', 'No grants active in selected year');
    ws.mergeCells(`A${curRow}:${lastCol}${curRow}`);
    styleRowCells(emptyR, totalCols, { fontColor: FONT_COLOR.MUTED });
    emptyR.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    emptyR.height = 22;
    curRow++;
  } else {
    visibleGrants.forEach((g, idx) => {
      const txSummaryById = new Map((g.payoutTxSummaries || []).map((s) => [s.id, s]));
      const effectivePayouts = (g.payoutTxLinks || []).filter((l) => {
        const tx = l?.txId ? txById.get(l.txId) : undefined;
        if (tx) return isOnOrBeforeCutoff(tx.bookingDate || tx.operationDate, cutoffIso);
        const sumTx = l?.txId ? txSummaryById.get(l.txId) : undefined;
        if (sumTx) return isOnOrBeforeCutoff(sumTx.bookingDate || sumTx.operationDate, cutoffIso);
        if (l?.exchangeDate) return isOnOrBeforeCutoff(l.exchangeDate, cutoffIso);
        return true;
      });
      const grantForExec = new GrantRecord({ ...g, payoutTxLinks: effectivePayouts });
      const exec = computeGrantExecution({
        grant: grantForExec,
        documents: combinedDocs,
        delegations: combinedDels,
        cutoffIso
      });
      const gCurr: 'PLN' | 'EUR' = g.currency === 'EUR' ? 'EUR' : 'PLN';
      const amtFmt = gCurr === 'EUR' ? EUR_FORMAT : plnFmt;
      const signedFmt = gCurr === 'EUR' ? EUR_FORMAT : signedPlnFmt;

      const rIdx = curRow++;
      const row = ws.getRow(rIdx);
      const payouts = round2(exec.totalReceivedPayouts);
      const gPlan = round2(exec.totalGrantPlanned);
      const gExec = round2(exec.totalFromGrantExecuted);
      const gRem = round2(gPlan - gExec);
      const ownExec = round2(exec.totalOwnFundsExecuted);

      const periodStr = [formatIsoDate(g.startDate), formatIsoDate(g.endDate)].filter(Boolean).join(' – ');
      const basisLbl = g.calculationMode === 'NET' ? txL(lang, 'Netto', 'Net') : txL(lang, 'Brutto', 'Gross');
      const statusLbl = g.status === 'SETTLED' ? txL(lang, 'Rozliczony', 'Settled') : txL(lang, 'Otwarty', 'Open');

      row.getCell(1).value = idx + 1;
      row.getCell(2).value = g.code || '';
      row.getCell(3).value = g.name || '';
      row.getCell(4).value = g.grantor || '';
      row.getCell(5).value = g.agreementNumber || '';
      row.getCell(6).value = periodStr;
      row.getCell(7).value = gCurr;
      row.getCell(8).value = basisLbl;
      row.getCell(9).value = statusLbl;
      row.getCell(10).value = payouts;
      row.getCell(11).value = gPlan;
      row.getCell(12).value = gExec;
      row.getCell(13).value = { formula: `K${rIdx}-L${rIdx}`, result: gRem };
      row.getCell(14).value = ownExec;

      row.getCell(10).numFmt = amtFmt;
      row.getCell(11).numFmt = amtFmt;
      row.getCell(12).numFmt = amtFmt;
      row.getCell(13).numFmt = signedFmt;
      row.getCell(14).numFmt = amtFmt;
      verifier.recordValue(11, rIdx, gPlan);
      verifier.recordValue(12, rIdx, gExec);
      verifier.addDiffCheck(13, rIdx, `K${rIdx}`, `L${rIdx}`, gRem, `K${rIdx}-L${rIdx}`);

      s1Align.forEach((al, cIdx) => {
        row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 2 || cIdx === 3 };
      });
      styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });

      for (const bi of exec.items || []) {
        budgetItemRows.push({
          grantCode: g.code || '',
          grantName: g.name || '',
          grantCurr: gCurr,
          itemCode: bi.code || '',
          itemName: bi.name || '',
          grantPlanned: round2(bi.grantPlannedAmount),
          grantExec: round2(bi.fromGrantExecuted || 0),
          ownPlanned: round2(bi.ownFundsPlannedAmount),
          ownExec: round2(bi.ownFundsExecuted || 0),
          description: bi.description || ''
        });
      }

      for (const lc of exec.linkedCosts || []) {
        linkedCostRows.push({
          grantCode: g.code || '',
          itemName: lc.grantBudgetItemName || lc.grantBudgetItemId || '',
          sourceKind:
            lc.sourceKind === 'DELEGATION'
              ? txL(lang, 'Delegacja', 'Delegation')
              : txL(lang, 'Dokument', 'Document'),
          date: formatIsoDate(lc.date),
          year: lc.year,
          number: lc.number || '',
          counterparty: lc.counterpartyOrPerson || '',
          docCurr: lc.docCurrency || 'PLN',
          docFromGrant: round2(lc.docFromGrantAmount),
          docOwnFunds: round2(lc.docOwnFundsAmount),
          rate: lc.exchangeRate,
          grantCurr: gCurr,
          grantFromGrant: round2(lc.grantFromGrantAmount),
          grantOwnFunds: round2(lc.grantOwnFundsAmount)
        });
      }
    });
  }

  // Blank separator row + Section 2: Grant Budget Items
  curRow++;
  writeSectionBanner(curRow++, `2. ${txL(lang, 'POZYCJE BUDŻETOWE GRANTÓW', 'GRANT BUDGET ITEMS')}`);

  const s2Headers = localizeHeaders(lang, [
    ['Lp.', 'No.'],
    ['Kod grantu', 'Grant Code'],
    ['Nazwa grantu', 'Grant Name'],
    ['Kod pozycji', 'Item Code'],
    ['Nazwa pozycji', 'Item Name'],
    ['Wal.', 'Curr.'],
    ['Plan z grantu', 'Grant Plan'],
    ['Wykon. z grantu', 'Grant Exec.'],
    ['Pozostało (grant)', 'Remaining (Grant)'],
    ['Realizacja %', 'Exec. %'],
    ['Plan śr. własne', 'Own Plan'],
    ['Wykon. śr. własne', 'Own Exec.'],
    ['Razem wykonanie', 'Total Exec.'],
    ['Opis', 'Description']
  ]);
  const s2Align: Array<'left' | 'right' | 'center'> = [
    'center', 'left', 'left', 'left', 'left', 'center',
    'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left'
  ];

  const h2Row = ws.getRow(curRow);
  s2Headers.forEach((h, i) => {
    const cell = h2Row.getCell(i + 1);
    cell.value = h;
    cell.alignment = { horizontal: s2Align[i], vertical: 'middle', wrapText: true };
  });
  h2Row.height = 24;
  styleRowCells(h2Row, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });
  curRow++;

  if (budgetItemRows.length === 0) {
    const emptyR = ws.getRow(curRow);
    emptyR.getCell(1).value = txL(lang, 'Brak pozycji budżetowych grantów', 'No grant budget items');
    ws.mergeCells(`A${curRow}:${lastCol}${curRow}`);
    styleRowCells(emptyR, totalCols, { fontColor: FONT_COLOR.MUTED });
    emptyR.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    emptyR.height = 22;
    curRow++;
  } else {
    budgetItemRows.forEach((bi, idx) => {
      const rIdx = curRow++;
      const row = ws.getRow(rIdx);
      const amtFmt = bi.grantCurr === 'EUR' ? EUR_FORMAT : plnFmt;
      const signedFmt = bi.grantCurr === 'EUR' ? EUR_FORMAT : signedPlnFmt;
      const rem = round2(bi.grantPlanned - bi.grantExec);
      const pct = bi.grantPlanned > 0 ? bi.grantExec / bi.grantPlanned : 0;
      const totalExec = round2(bi.grantExec + bi.ownExec);

      row.getCell(1).value = idx + 1;
      row.getCell(2).value = bi.grantCode;
      row.getCell(3).value = bi.grantName;
      row.getCell(4).value = bi.itemCode;
      row.getCell(5).value = bi.itemName;
      row.getCell(6).value = bi.grantCurr;
      row.getCell(7).value = bi.grantPlanned;
      row.getCell(8).value = bi.grantExec;
      row.getCell(9).value = { formula: `G${rIdx}-H${rIdx}`, result: rem };
      row.getCell(10).value = { formula: `IF(G${rIdx}=0,0,H${rIdx}/G${rIdx})`, result: pct };
      row.getCell(11).value = bi.ownPlanned;
      row.getCell(12).value = bi.ownExec;
      row.getCell(13).value = { formula: `H${rIdx}+L${rIdx}`, result: totalExec };
      row.getCell(14).value = bi.description;

      [7, 8, 11, 12, 13].forEach((c) => { row.getCell(c).numFmt = amtFmt; });
      row.getCell(9).numFmt = signedFmt;
      row.getCell(10).numFmt = PERCENT_FORMAT;
      verifier.recordValue(7, rIdx, bi.grantPlanned);
      verifier.recordValue(8, rIdx, bi.grantExec);
      verifier.addDiffCheck(9, rIdx, `G${rIdx}`, `H${rIdx}`, rem, `G${rIdx}-H${rIdx}`);
      verifier.recordValue(12, rIdx, bi.ownExec);
      verifier.addSumPairCheck(13, rIdx, `H${rIdx}`, `L${rIdx}`, totalExec, `H${rIdx}+L${rIdx}`);

      s2Align.forEach((al, cIdx) => {
        row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 4 || cIdx === 13 };
      });
      styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
    });
  }

  // Blank separator row + Section 3: Linked Cost Documents & Delegations
  curRow++;
  writeSectionBanner(curRow++, `3. ${txL(lang, 'POWIĄZANE DOKUMENTY KOSZTÓW I DELEGACJE', 'LINKED COST DOCUMENTS & DELEGATIONS')}`);

  const s3Headers = localizeHeaders(lang, [
    ['Lp.', 'No.'],
    ['Kod grantu', 'Grant Code'],
    ['Pozycja budżetowa', 'Budget Item'],
    ['Źródło', 'Source'],
    ['Data', 'Date'],
    ['Rok', 'Year'],
    ['Numer / ID', 'Number / ID'],
    ['Kontrahent / Osoba', 'Counterparty / Person'],
    ['Wal. źr.', 'Src Curr.'],
    ['Z grantu (źr.)', 'Grant (Src)'],
    ['Śr. własne (źr.)', 'Own (Src)'],
    ['Kurs', 'FX Rate'],
    ['Z grantu (grant)', 'Grant (Grant Curr.)'],
    ['Śr. własne (grant)', 'Own (Grant Curr.)']
  ]);
  const s3Align: Array<'left' | 'right' | 'center'> = [
    'center', 'left', 'left', 'center', 'center', 'center', 'left', 'left',
    'center', 'right', 'right', 'right', 'right', 'right'
  ];

  const h3Row = ws.getRow(curRow);
  s3Headers.forEach((h, i) => {
    const cell = h3Row.getCell(i + 1);
    cell.value = h;
    cell.alignment = { horizontal: s3Align[i], vertical: 'middle', wrapText: true };
  });
  h3Row.height = 24;
  styleRowCells(h3Row, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });
  curRow++;

  if (linkedCostRows.length === 0) {
    const emptyR = ws.getRow(curRow);
    emptyR.getCell(1).value = txL(lang, 'Brak dokumentów lub delegacji przypisanych do grantów', 'No documents or delegations assigned to grants');
    ws.mergeCells(`A${curRow}:${lastCol}${curRow}`);
    styleRowCells(emptyR, totalCols, { fontColor: FONT_COLOR.MUTED });
    emptyR.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    emptyR.height = 22;
    curRow++;
  } else {
    linkedCostRows.forEach((lc, idx) => {
      const rIdx = curRow++;
      const row = ws.getRow(rIdx);
      const srcFmt = lc.docCurr === 'EUR' ? EUR_FORMAT : plnFmt;
      const grantFmt = lc.grantCurr === 'EUR' ? EUR_FORMAT : plnFmt;

      row.getCell(1).value = idx + 1;
      row.getCell(2).value = lc.grantCode;
      row.getCell(3).value = lc.itemName;
      row.getCell(4).value = lc.sourceKind;
      row.getCell(5).value = lc.date;
      row.getCell(6).value = lc.year;
      row.getCell(7).value = lc.number;
      row.getCell(8).value = lc.counterparty;
      row.getCell(9).value = lc.docCurr;
      row.getCell(10).value = lc.docFromGrant;
      row.getCell(11).value = lc.docOwnFunds;
      row.getCell(12).value = lc.rate !== undefined && lc.rate > 0 ? lc.rate : '';
      row.getCell(13).value = lc.grantFromGrant;
      row.getCell(14).value = lc.grantOwnFunds;

      row.getCell(10).numFmt = srcFmt;
      row.getCell(11).numFmt = srcFmt;
      if (lc.rate !== undefined && lc.rate > 0) {
        row.getCell(12).numFmt = FX_RATE_FORMAT;
      }
      row.getCell(13).numFmt = grantFmt;
      row.getCell(14).numFmt = grantFmt;

      s3Align.forEach((al, cIdx) => {
        row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 2 || cIdx === 7 };
      });
      styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
    });
  }

  const colWidths = [
    { min: 6, max: 8 },
    { min: 14, max: 20 },
    { min: 22, max: 32 },
    { min: 16, max: 24 },
    { min: 14, max: 22 },
    { min: 18, max: 24 },
    { min: 14, max: 20 },
    { min: 16, max: 26 },
    { min: 14, max: 18 },
    { min: 15, max: 19 },
    { min: 15, max: 19 },
    { min: 14, max: 18 },
    { min: 16, max: 20 },
    { min: 16, max: 22 }
  ];
  const effectiveWidths =
    lang === 'both'
      ? colWidths.map((w) => ({ ...w, max: Math.max(w.max + 10, w.min + 14) }))
      : colWidths;
  applyColumnWidths(ws, effectiveWidths);
  registerSheetBoundsAndRowHeights(ws, totalCols, curRow - 1);
  verifier.verifyAll();
}

function renderDelegationsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    delegations: DelegationRecord[];
    advances: AdvanceRecord[];
    txs: BankTransactionRecord[];
    defaultDiemsCode: string;
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, delegations, advances, txs, defaultDiemsCode, plnFmt, dateStr, lang } = params;
  const advanceMap = new Map<string, AdvanceRecord>();
  for (const adv of advances) {
    if (adv?.id) advanceMap.set(adv.id, adv);
  }
  const txMap = new Map<string, BankTransactionRecord>();
  for (const tx of txs) {
    if (tx?.id) txMap.set(tx.id, tx);
  }
  // Match delegations-subtab.component.ts sorting (receivedDate), ascending oldest-first
  const sorted = [...delegations].sort((a, b) => {
    const dA = (a.receivedDate || '').substring(0, 10);
    const dB = (b.receivedDate || '').substring(0, 10);
    const dCmp = dA.localeCompare(dB);
    if (dCmp !== 0) return dCmp;
    return String(a.sequenceNumber || '').localeCompare(String(b.sequenceNumber || ''), lang === 'en' ? 'en' : 'pl', { numeric: true });
  });

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Data wpływu', 'Received Date'], ['Data rozliczenia', 'Settled Date'], ['Nr delegacji', 'Delegation No.'],
    ['Osoba delegowana', 'Delegate'], ['Funkcja', 'Role'], ['Cel i miejsce', 'Purpose & Destination'],
    ['Kod kosztów', 'Costs Code'], ['Kod diet', 'Per Diems Code'], ['Koszty (PLN)', 'Costs (PLN)'],
    ['Diety (PLN)', 'Per Diems (PLN)'], ['Razem (PLN)', 'Total (PLN)'], ['Rozliczenie', 'Settlement'],
    ['Powiązane dokumenty', 'Linked Documents'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'center', 'center', 'left', 'left',
    'left', 'left', 'left', 'left',
    'right', 'right', 'right', 'left', 'left', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'REJESTR DELEGACJI', 'DELEGATIONS REGISTER')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba delegacji', 'Delegations count', sorted.length),
    headers,
    alignments,
    lang
  );

  let sumCosts = 0;
  let sumDiems = 0;
  let sumTotal = 0;

  sorted.forEach((d, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const costs = getDelegationCostsAmount(d);
    const diems = round2(Number(d.diemAmount) || 0);
    const total = round2(costs + diems);
    sumCosts += costs;
    sumDiems += diems;
    sumTotal += total;

    const docsText = (d.linkedDocumentSummaries || []).map((ds) => `${ds.invoiceNumber || ds.id} (${(Number(ds.grossAmount) || 0).toFixed(2)})`).join('; ');
    const roleSection = [d.recipientSection, d.recipientRole].filter(Boolean).join(' • ');
    const destPurpose = formatDelegationPurpose(d);

    const settlementParts: string[] = [];
    if (d.paymentOrigin === 'ADVANCE' && d.linkedAdvanceId) {
      const adv = advanceMap.get(d.linkedAdvanceId);
      const advNum = d.linkedAdvanceSummary?.advanceNumber || adv?.advanceNumber || d.linkedAdvanceId.slice(0, 8);
      const advAmt = round2(Number(d.linkedAdvanceAmount) || 0);
      const showAdvAmt = advAmt > 0 && Math.abs(advAmt - total) > 0.01;
      settlementParts.push(
        `${txL(lang, 'Zaliczka', 'Advance')} ${advNum}${showAdvAmt ? ` (${advAmt.toFixed(2)} PLN)` : ''}`
      );
    }
    if (d.payoutTxId) {
      const ltx = txMap.get(d.payoutTxId);
      const txDate = formatIsoDate(ltx?.bookingDate || d.payoutTxSummary?.bookingDate);
      const txAmt = ltx ? round2(Math.abs(Number(ltx.amount) || 0)) : round2(Math.abs(Number(d.payoutTxSummary?.amount) || 0));
      const txCurr = (ltx?.currency || d.payoutTxSummary?.currency || 'PLN').toUpperCase();
      const showTxAmt = txAmt > 0 && (txCurr !== 'PLN' || Math.abs(txAmt - total) > 0.01);
      settlementParts.push(
        `${txL(lang, 'Przelew', 'Bank transfer')}${txDate ? ' ' + txDate : ''}${showTxAmt ? ` (${txAmt.toFixed(2)} ${txCurr})` : ''}`
      );
    }
    const settlementText = settlementParts.join('; ');

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = formatIsoDate(d.receivedDate);
    row.getCell(3).value = formatIsoDate(d.settledDate);
    row.getCell(4).value = d.sequenceNumber || '';
    row.getCell(5).value = d.recipientName || '';
    row.getCell(6).value = roleSection;
    row.getCell(7).value = destPurpose;
    row.getCell(8).value = d.expensesBudgetCode || d.budgetCode || '';
    row.getCell(9).value = d.diemsBudgetCode || defaultDiemsCode || '';
    row.getCell(10).value = costs;
    row.getCell(11).value = diems;
    row.getCell(12).value = { formula: `J${rIdx}+K${rIdx}`, result: total };
    row.getCell(13).value = settlementText;
    row.getCell(14).value = docsText;
    row.getCell(15).value = d.notes || '';

    [10, 11, 12].forEach((c) => { row.getCell(c).numFmt = plnFmt; });
    verifier.recordValue(10, rIdx, costs);
    verifier.recordValue(11, rIdx, diems);
    verifier.addSumPairCheck(12, rIdx, `J${rIdx}`, `K${rIdx}`, total, `J${rIdx}+K${rIdx}`);

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 6 || cIdx >= 12 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: sorted.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 13, max: 15 }, { min: 14, max: 16 },
      { min: 13, max: 16 }, { min: 20, max: 30 }, { min: 16, max: 24 }, { min: 24, max: 40 },
      { min: 14, max: 18 }, { min: 14, max: 18 },
      { min: 15, max: 18 }, { min: 15, max: 18 }, { min: 16, max: 20 },
      { min: 18, max: 32 }, { min: 22, max: 38 }, { min: 18, max: 34 }
    ],
    emptyMessage: txL(lang, 'Brak delegacji w wybranym roku', 'No delegations in selected year'),
    lang,
    sumConfig: {
      label: txL(lang, 'SUMA DELEGACJI (PLN)', 'TOTAL DELEGATIONS (PLN)'),
      labelMergeEndCol: 9,
      sumColumns: [
        { colIdx: 10, expected: sumCosts, numFmt: plnFmt },
        { colIdx: 11, expected: sumDiems, numFmt: plnFmt },
        { colIdx: 12, expected: sumTotal, numFmt: plnFmt }
      ]
    }
  });
}

function renderSectionsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    sections: SectionSubAccount[];
    plnFmt: string;
    signedPlnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, sections, plnFmt, signedPlnFmt, dateStr, lang } = params;
  // Match sections-subtab.component.ts visibility rule
  const visible = sections
    .filter((s) => !(s.deactivatedAtYear && s.deactivatedAtYear < year && !s.isActive))
    .sort((a, b) =>
      String(a.sectionName || a.sectionCode || '').localeCompare(
        String(b.sectionName || b.sectionCode || ''),
        lang === 'en' ? 'en' : 'pl'
      )
    );

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Kod sekcji', 'Section Code'], ['Nazwa sekcji', 'Section Name'], ['Kod ESN Accounts', 'ESN Accounts Code'],
    ['Stan początkowy (PLN)', 'Opening Balance (PLN)'], ['Wpływy (PLN)', 'Inflows (PLN)'], ['Wydatki (PLN)', 'Outflows (PLN)'],
    ['Bilans operacji (PLN)', 'Operations Net (PLN)'], ['Saldo (PLN)', 'Balance (PLN)'], ['Status', 'Status'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'left', 'left', 'left',
    'right', 'right', 'right', 'right', 'right',
    'center', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'SUBKONTA SEKCJI (ŚRODKI POWIERZONE)', 'SECTION SUB-ACCOUNTS (TRUST FUNDS)')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba sekcji', 'Sections count', visible.length),
    headers,
    alignments,
    lang
  );

  let sumBo = 0;
  let sumOpIn = 0;
  let sumOpOut = 0;
  let sumOpBal = 0;
  let sumSaldo = 0;

  visible.forEach((s, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const bo = round2(Number(s.startingBalance) || 0);
    const opIn = round2(
      s.operationsInflows !== undefined
        ? Number(s.operationsInflows) || 0
        : (Number(s.txRevenues) || 0) + (Number(s.internalTransfersIn) || 0)
    );
    const opOut = round2(
      s.operationsOutflows !== undefined
        ? Number(s.operationsOutflows) || 0
        : (Number(s.txCosts) || 0) + (Number(s.internalTransfersOut) || 0) + (Number(s.delegationsTotal) || 0)
    );
    const opBal = round2(opIn - opOut);
    const saldo = round2(bo + opBal);

    sumBo += bo;
    sumOpIn += opIn;
    sumOpOut += opOut;
    sumOpBal += opBal;
    sumSaldo += saldo;

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = s.sectionCode || '';
    row.getCell(3).value = s.sectionName || '';
    row.getCell(4).value = s.esnAccountsSectionCode || '';
    row.getCell(5).value = bo;
    row.getCell(6).value = opIn;
    row.getCell(7).value = opOut;
    row.getCell(8).value = { formula: `F${rIdx}-G${rIdx}`, result: opBal };
    row.getCell(9).value = { formula: `E${rIdx}+H${rIdx}`, result: saldo };
    row.getCell(10).value = s.isActive !== false ? txL(lang, 'AKTYWNA', 'ACTIVE') : txL(lang, 'NIEAKTYWNA', 'INACTIVE');
    row.getCell(11).value = s.notes || '';

    [5, 6, 7, 9].forEach((c) => { row.getCell(c).numFmt = plnFmt; });
    row.getCell(8).numFmt = signedPlnFmt;
    verifier.recordValue(5, rIdx, bo);
    verifier.recordValue(6, rIdx, opIn);
    verifier.recordValue(7, rIdx, opOut);
    verifier.addDiffCheck(8, rIdx, `F${rIdx}`, `G${rIdx}`, opBal, `F${rIdx}-G${rIdx}`);
    verifier.addSumPairCheck(9, rIdx, `E${rIdx}`, `H${rIdx}`, saldo, `E${rIdx}+H${rIdx}`);

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 10 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: visible.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 14, max: 18 }, { min: 22, max: 32 }, { min: 16, max: 20 },
      { min: 18, max: 22 }, { min: 16, max: 20 }, { min: 16, max: 20 }, { min: 18, max: 22 }, { min: 17, max: 21 },
      { min: 13, max: 15 }, { min: 20, max: 36 }
    ],
    emptyMessage: txL(lang, 'Brak subkont sekcji w wybranym roku', 'No section sub-accounts in selected year'),
    lang,
    sumConfig: {
      label: txL(lang, 'SUMA ŚRODKÓW SEKCJI (PLN)', 'TOTAL SECTION BALANCES (PLN)'),
      labelMergeEndCol: 4,
      sumColumns: [
        { colIdx: 5, expected: sumBo, numFmt: plnFmt },
        { colIdx: 6, expected: sumOpIn, numFmt: plnFmt },
        { colIdx: 7, expected: sumOpOut, numFmt: plnFmt },
        { colIdx: 8, expected: sumOpBal, numFmt: signedPlnFmt },
        { colIdx: 9, expected: sumSaldo, numFmt: plnFmt }
      ]
    }
  });
}

function renderInternalTransfersSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    transfers: InternalTransfer[];
    plnFmt: string;
    dateStr: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, transfers, plnFmt, dateStr, lang } = params;
  const sorted = [...transfers].sort((a, b) => {
    const dCmp = (a.date || '').substring(0, 10).localeCompare((b.date || '').substring(0, 10));
    if (dCmp !== 0) return dCmp;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  const codeTypeLabels: Record<string, string> = {
    BUDGET_LINE: txL(lang, 'Budżet', 'Budget'),
    SUB_BUDGET: txL(lang, 'Sub-budżet', 'Sub-budget'),
    SECTION: txL(lang, 'Sekcja', 'Section'),
    OUT_OF_BUDGET: txL(lang, 'Poza budżetem', 'Out of budget')
  };

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Data', 'Date'], ['Z kodu', 'From Code'], ['Typ źródła', 'Source Type'],
    ['Na kod', 'To Code'], ['Typ celu', 'Target Type'], ['Kwota (PLN)', 'Amount (PLN)'], ['Uzasadnienie', 'Justification']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = ['center', 'center', 'left', 'center', 'left', 'center', 'right', 'left'];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'PRZESUNIĘCIA WEWNĘTRZNE', 'INTERNAL TRANSFERS')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba operacji', 'Transfers count', sorted.length),
    headers,
    alignments,
    lang
  );

  let sumAmt = 0;
  sorted.forEach((t, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const amt = round2(Number(t.amount) || 0);
    sumAmt += amt;

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = formatIsoDate(t.date);
    row.getCell(3).value = t.fromBudgetCode || '';
    row.getCell(4).value = codeTypeLabels[t.fromCodeType || 'BUDGET_LINE'] || t.fromCodeType || '';
    row.getCell(5).value = t.toBudgetCode || '';
    row.getCell(6).value = codeTypeLabels[t.toCodeType || 'BUDGET_LINE'] || t.toCodeType || '';
    row.getCell(7).value = amt;
    row.getCell(7).numFmt = plnFmt;
    verifier.recordValue(7, rIdx, amt);
    row.getCell(8).value = t.justification || '';

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 7 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: sorted.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 15, max: 22 }, { min: 13, max: 16 },
      { min: 15, max: 22 }, { min: 13, max: 16 }, { min: 16, max: 20 }, { min: 28, max: 54 }
    ],
    emptyMessage: txL(lang, 'Brak przesunięć wewnętrznych w wybranym roku', 'No internal transfers in selected year'),
    lang,
    sumConfig: {
      label: txL(lang, 'SUMA PRZESUNIĘĆ WEWNĘTRZNYCH (PLN)', 'TOTAL INTERNAL TRANSFERS (PLN)'),
      labelMergeEndCol: 6,
      sumColumns: [{ colIdx: 7, expected: sumAmt, numFmt: plnFmt }]
    }
  });
}

function renderDepositsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    year: number;
    deposits: TermDeposit[];
    defaultInterestCode: string;
    effectiveEurRate: number;
    plnFmt: string;
    dateStr: string;
    cutoffIso: string;
    lang: BudgetExportLanguage;
  }
): void {
  const { year, deposits, defaultInterestCode, effectiveEurRate, plnFmt, dateStr, cutoffIso, lang } = params;
  const visible = deposits
    .filter((d) => isTermDepositVisibleInYear(d, year))
    .sort((a, b) => {
      const sCmp = (a.startDate || '').substring(0, 10).localeCompare((b.startDate || '').substring(0, 10));
      if (sCmp !== 0) return sCmp;
      return (a.maturityDate || '').substring(0, 10).localeCompare((b.maturityDate || '').substring(0, 10));
    });

  const formatDepositCapitalization = (d: TermDeposit): string => {
    const unit = d.capitalizationIntervalUnit;
    if (unit === 'AT_MATURITY') return txL(lang, 'Na zapadalność', 'At maturity');
    const count = Math.max(1, Math.round(Number(d.capitalizationIntervalValue) || 1));
    switch (unit) {
      case 'DAYS':
        return count === 1 ? txL(lang, 'Codziennie', 'Daily') : txL(lang, `Co ${count} dni`, `Every ${count} days`);
      case 'WEEKS':
        return count === 1 ? txL(lang, 'Co tydzień', 'Weekly') : txL(lang, `Co ${count} tyg.`, `Every ${count} wks`);
      case 'MONTHS':
        return count === 1 ? txL(lang, 'Co miesiąc', 'Monthly') : txL(lang, `Co ${count} mies.`, `Every ${count} mos`);
      case 'YEARS':
        return count === 1 ? txL(lang, 'Co rok', 'Yearly') : txL(lang, `Co ${count} l.`, `Every ${count} yrs`);
      default:
        return unit ? `${unit} (${count})` : txL(lang, 'Na zapadalność', 'At maturity');
    }
  };
  const statusLabels: Record<string, string> = {
    ACTIVE: txL(lang, 'AKTYWNA', 'ACTIVE'),
    MATURED: txL(lang, 'ZAPADŁA', 'MATURED'),
    CLOSED: txL(lang, 'ZAMKNIĘTA', 'CLOSED'),
    BROKEN: txL(lang, 'ZERWANA', 'BROKEN')
  };

  const headers = localizeHeaders(lang, [
    ['Lp.', 'No.'], ['Data zał.', 'Start Date'], ['Data zapad.', 'Maturity Date'], ['Nazwa lokaty', 'Deposit Name'],
    ['Wal.', 'Curr.'], ['Oproc. (%)', 'Rate (%)'], ['Kapitalizacja', 'Capitalization'], ['Kapitał (wal.)', 'Principal (Curr.)'],
    ['Naliczone odsetki (wal.)', 'Accrued Interest (Curr.)'], ['Stan obecny (wal.)', 'Current Balance (Curr.)'],
    ['Kapitał (PLN)', 'Principal (PLN)'], ['Naliczone odsetki (PLN)', 'Accrued Interest (PLN)'],
    ['Stan obecny (PLN)', 'Current Balance (PLN)'], ['Linia odsetek', 'Interest Code'], ['Status', 'Status'], ['Uwagi', 'Notes']
  ]);
  const alignments: Array<'left' | 'right' | 'center'> = [
    'center', 'center', 'center', 'left', 'center', 'right', 'center', 'right',
    'right', 'right', 'right', 'right', 'right', 'left', 'center', 'left'
  ];
  const { ws, verifier, totalCols } = initStandardSheet(
    wb,
    sheetName,
    `${txL(lang, 'LOKATY TERMINOWE', 'TERM DEPOSITS')} ${year}`,
    formatAsOfSubtitle(lang, dateStr, 'Liczba lokat', 'Deposits count', visible.length),
    headers,
    alignments,
    lang
  );

  let sumPrincipalPln = 0;
  let sumYearIntPln = 0;
  let sumBalPln = 0;

  visible.forEach((d, idx) => {
    const rIdx = 4 + idx;
    const row = ws.getRow(rIdx);
    const curr = (d.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
    const currFmt = curr === 'EUR' ? EUR_FORMAT : plnFmt;
    const rateMul = curr === 'EUR' ? (effectiveEurRate || 1) : 1;
    const amts = getTermDepositYearAmounts(d, year, cutoffIso);
    const effStatus = getTermDepositEffectiveStatus(d, cutoffIso);
    const principalPln = round2(amts.openingPrincipal * rateMul);
    const yearIntPln = round2(amts.yearInterest * rateMul);
    const curBalPln = round2(amts.currentBalance * rateMul);
    sumPrincipalPln += principalPln;
    sumYearIntPln += yearIntPln;
    sumBalPln += curBalPln;

    row.getCell(1).value = idx + 1;
    row.getCell(2).value = formatIsoDate(d.startDate);
    row.getCell(3).value = formatIsoDate(d.maturityDate);
    row.getCell(4).value = d.bankName || d.name || '';
    row.getCell(5).value = curr;
    row.getCell(6).value = (Number(d.interestRate) || 0) / 100;
    row.getCell(6).numFmt = PERCENT_FORMAT;
    row.getCell(7).value = formatDepositCapitalization(d);
    row.getCell(8).value = amts.openingPrincipal;
    row.getCell(9).value = amts.yearInterest;
    row.getCell(10).value = amts.currentBalance;
    row.getCell(11).value = principalPln;
    row.getCell(12).value = yearIntPln;
    row.getCell(13).value = curBalPln;
    row.getCell(14).value = d.interestBudgetLineCode || defaultInterestCode || '';
    row.getCell(15).value = statusLabels[effStatus] || effStatus || statusLabels['ACTIVE'];
    row.getCell(16).value = d.notes || '';

    [8, 9, 10].forEach((c) => { row.getCell(c).numFmt = currFmt; });
    [11, 12, 13].forEach((c) => { row.getCell(c).numFmt = plnFmt; });
    verifier.recordValue(11, rIdx, principalPln);
    verifier.recordValue(12, rIdx, yearIntPln);
    verifier.recordValue(13, rIdx, curBalPln);

    alignments.forEach((al, cIdx) => {
      row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 15 };
    });
    styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
  });

  finalizeEmptyOrTotalFooter({
    ws,
    verifier,
    totalCols,
    dataRowCount: visible.length,
    firstDataRow: 4,
    colWidths: [
      { min: 6, max: 8 }, { min: 12, max: 14 }, { min: 12, max: 14 }, { min: 22, max: 32 }, { min: 7, max: 8 },
      { min: 10, max: 12 }, { min: 16, max: 20 }, { min: 16, max: 20 }, { min: 20, max: 24 }, { min: 17, max: 21 },
      { min: 16, max: 20 }, { min: 20, max: 24 }, { min: 17, max: 21 }, { min: 14, max: 18 }, { min: 12, max: 15 },
      { min: 20, max: 36 }
    ],
    lang,
    emptyMessage: txL(lang, 'Brak lokat terminowych w wybranym roku', 'No term deposits in selected year'),
    sumConfig: {
      label: txL(lang, 'SUMA LOKAT TERMINOWYCH (PLN)', 'TOTAL TERM DEPOSITS (PLN)'),
      labelMergeEndCol: 10,
      sumColumns: [
        { colIdx: 11, expected: sumPrincipalPln, numFmt: plnFmt },
        { colIdx: 12, expected: sumYearIntPln, numFmt: plnFmt },
        { colIdx: 13, expected: sumBalPln, numFmt: plnFmt }
      ]
    }
  });
}

interface CodeFlowAggregates {
  revByCode: Map<string, number>;
  costByCode: Map<string, number>;
}

function aggregateCodeFlowsForCutoff(params: {
  year: number;
  cutoffIso: string;
  docs: DocumentRecord[];
  fiscalReports: FiscalMonthlyReport[];
  delegations: DelegationRecord[];
  txs: BankTransactionRecord[];
  transfers: InternalTransfer[];
  deposits?: TermDeposit[];
  defaultDiemsCode?: string;
  defaultDepositInterestCode?: string;
  isGrossMode: boolean;
  fallbackEurRate: number;
}): CodeFlowAggregates {
  const {
    year,
    cutoffIso,
    docs,
    fiscalReports,
    delegations,
    txs,
    transfers,
    deposits = [],
    defaultDiemsCode,
    defaultDepositInterestCode,
    isGrossMode,
    fallbackEurRate
  } = params;
  const yearPrefix = `${year}-`;
  const revByCode = new Map<string, number>();
  const costByCode = new Map<string, number>();

  const addRev = (rawCode: string | undefined, amount: number) => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key || !amount) return;
    revByCode.set(key, round2((revByCode.get(key) || 0) + amount));
  };
  const addCost = (rawCode: string | undefined, amount: number) => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key || !amount) return;
    costByCode.set(key, round2((costByCode.get(key) || 0) + amount));
  };

  for (const doc of docs) {
    if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
    const recDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
    if (recDate && !recDate.startsWith(yearPrefix)) continue;
    if (cutoffIso && recDate && recDate > cutoffIso) continue;
    const rate = (doc.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(doc.exchangeRate) || fallbackEurRate || 1) : 1;
    const isRev = doc.documentType === 'REVENUE';
    for (const alloc of doc.codeAllocations || []) {
      const code = alloc.linkedCode || alloc.code;
      if (!code) continue;
      const baseAmount = getDocumentAllocationDisplayAmount(doc, alloc, isGrossMode);
      if (!baseAmount) continue;
      if (isRev) addRev(code, round2(baseAmount * rate));
      else addCost(code, round2(baseAmount * rate));
    }
  }

  for (const rep of fiscalReports) {
    for (const dr of rep.dailyReports || []) {
      const drDate = (dr.saleDate || dr.printDate || '').substring(0, 10);
      if (drDate && !drDate.startsWith(yearPrefix)) continue;
      if (cutoffIso && drDate && drDate > cutoffIso) continue;
      const allocs = dr.codeAllocations || [];
      for (const alloc of allocs) {
        const code = alloc.linkedCode || alloc.code;
        if (!code) continue;
        const baseAmount = resolveCodeAllocationAmount(dr.grossAmount, dr.netAmount || 0, allocs, alloc, isGrossMode);
        if (baseAmount) addRev(code, round2(baseAmount));
      }
    }
  }

  const delegationPayoutTxIds = new Set<string>();
  for (const del of delegations) {
    if (del.payoutTxId) delegationPayoutTxIds.add(del.payoutTxId);
    const delDate = (del.settledDate || del.receivedDate || '').substring(0, 10);
    if (cutoffIso && delDate && delDate > cutoffIso) continue;
    const expAmt = getDelegationCostsAmount(del);
    const expCode = del.expensesBudgetCode || del.travelBudgetCode;
    if (expCode && expAmt !== 0) addCost(expCode, expAmt);
    const diemAmt = round2(Number(del.diemAmount) || 0);
    const diemCode = del.diemsBudgetCode || del.diemBudgetCode || defaultDiemsCode;
    if (diemCode && diemAmt !== 0) addCost(diemCode, diemAmt);
  }

  for (const tx of txs) {
    const txDate = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
    if (cutoffIso && txDate && txDate > cutoffIso) continue;
    const rate = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(tx.exchangeRate) || fallbackEurRate || 1) : 1;
    const isRev = (Number(tx.amount) || 0) >= 0;
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);
    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        const spAmt = Math.abs(Number(sp.amount) || 0);
        if (sp.code && spAmt > 0) {
          if (isRev) addRev(sp.code, round2(spAmt * rate));
          else addCost(sp.code, round2(spAmt * rate));
        }
      }
    } else if (!hasSettlements && tx.directBudgetCode) {
      const txAmt = Math.abs(Number(tx.amount) || 0);
      if (txAmt > 0) {
        if (isRev) addRev(tx.directBudgetCode, round2(txAmt * rate));
        else addCost(tx.directBudgetCode, round2(txAmt * rate));
      }
    }
  }

  for (const tr of transfers) {
    const trDate = (tr.date || tr.transferDate || '').substring(0, 10);
    if (cutoffIso && trDate && trDate > cutoffIso) continue;
    const amt = round2(Number(tr.amount) || 0);
    if (!amt) continue;
    addCost(tr.fromBudgetCode, amt);
    addRev(tr.toBudgetCode, amt);
  }

  for (const dep of deposits) {
    const targetCode = dep.interestBudgetLineCode || defaultDepositInterestCode;
    if (!targetCode) continue;
    const amts = getTermDepositYearAmounts(dep, year, cutoffIso);
    if (!amts.yearInterest) continue;
    const rate = (dep.currency || 'PLN').toUpperCase() === 'EUR' ? (fallbackEurRate || 1) : 1;
    addRev(targetCode, round2(amts.yearInterest * rate));
  }

  return { revByCode, costByCode };
}

function recomputeSubBudgetsExecutionForCutoff(
  meetings: MeetingRecord[],
  flows: CodeFlowAggregates
): MeetingRecord[] {
  const { revByCode, costByCode } = flows;

  return meetings.map((raw) => {
    const cloned = new MeetingRecord({
      ...raw,
      lines: Array.isArray(raw.lines) ? raw.lines.map((ln) => ({ ...ln })) : []
    });
    if (cloned.subBudgetKind === 'GROUP') {
      let totalCost = 0;
      let totalPlanned = 0;
      if (cloned.lines.length > 0) {
        for (const ln of cloned.lines) {
          const lnKey = (ln.code || '').trim().toLowerCase();
          const lnCost = lnKey ? round2(costByCode.get(lnKey) || 0) : 0;
          ln.actualAmount = lnCost;
          totalCost = round2(totalCost + lnCost);
          totalPlanned = round2(totalPlanned + (Number(ln.plannedAmount) || 0));
        }
        cloned.plannedAmount = totalPlanned;
      } else {
        const grpKey = (cloned.code || '').trim().toLowerCase();
        totalCost = grpKey ? round2(costByCode.get(grpKey) || 0) : 0;
      }
      cloned.totalRevenue = 0;
      cloned.totalCost = totalCost;
      cloned.actualResult = round2(-totalCost);
      return cloned;
    }

    const key = (cloned.code || '').trim().toLowerCase();
    cloned.totalRevenue = key ? round2(revByCode.get(key) || 0) : 0;
    cloned.totalCost = key ? round2(costByCode.get(key) || 0) : 0;
    cloned.actualResult = round2(cloned.totalRevenue - cloned.totalCost);
    return cloned;
  });
}

  function renderTechnicalCodesSheet(
    wb: ExcelJS.Workbook,
    sheetName: string,
    params: {
      year: number;
      budget: AnnualBudget;
      flows: CodeFlowAggregates;
      isHistoricalCutoff: boolean;
      plnFmt: string;
      signedPlnFmt: string;
      dateStr: string;
      lang: BudgetExportLanguage;
    }
  ): void {
    const { year, budget, flows, isHistoricalCutoff, plnFmt, signedPlnFmt, dateStr, lang } = params;
    const codes = Array.isArray(budget.outOfBudgetCodes) ? budget.outOfBudgetCodes : [];

    const headers = localizeHeaders(lang, [
      ['Lp.', 'No.'],
      ['Kod', 'Code'],
      ['Nazwa', 'Name'],
      ['Opis / Przeznaczenie', 'Description / Purpose'],
      ['Wpływy / Przychody (PLN)', 'Inflows / Revenue (PLN)'],
      ['Wydatki / Koszty (PLN)', 'Outflows / Costs (PLN)'],
      ['Przypisane środki (PLN)', 'Assigned Funds (PLN)'],
      ['Status', 'Status']
    ]);
    const alignments: Array<'left' | 'right' | 'center'> = [
      'center', 'left', 'left', 'left', 'right', 'right', 'right', 'center'
    ];
    const { ws, verifier, totalCols } = initStandardSheet(
      wb,
      sheetName,
      `${txL(lang, 'KODY TECHNICZNE I POZABUDŻETOWE', 'TECHNICAL & OUT-OF-BUDGET CODES')} ${year}`,
      formatAsOfSubtitle(lang, dateStr, 'Liczba kodów', 'Codes count', codes.length),
      headers,
      alignments,
      lang
    );

    let sumIn = 0;
    let sumOut = 0;
    let sumNet = 0;

    codes.forEach((oob, idx) => {
      const rIdx = 4 + idx;
      const row = ws.getRow(rIdx);
      const key = (oob.code || '').trim().toLowerCase();
      const flowIn = key ? round2(flows.revByCode.get(key) || 0) : 0;
      const flowOut = key ? round2(flows.costByCode.get(key) || 0) : 0;
      const hasFlowData = flowIn !== 0 || flowOut !== 0;

      let inflows = flowIn;
      let outflows = flowOut;
      if (!isHistoricalCutoff && !hasFlowData && oob.actualAmount) {
        const pre = round2(Number(oob.actualAmount) || 0);
        inflows = pre >= 0 ? pre : 0;
        outflows = pre < 0 ? round2(Math.abs(pre)) : 0;
      }
      const net = round2(inflows - outflows);
      sumIn += inflows;
      sumOut += outflows;
      sumNet += net;

      row.getCell(1).value = idx + 1;
      row.getCell(2).value = oob.code || '';
      row.getCell(3).value = oob.name || '';
      row.getCell(4).value = oob.description || '';
      row.getCell(5).value = inflows;
      row.getCell(6).value = outflows;
      row.getCell(7).value = { formula: `E${rIdx}-F${rIdx}`, result: net };
      row.getCell(8).value = oob.isActive !== false ? txL(lang, 'AKTYWNY', 'ACTIVE') : txL(lang, 'NIEAKTYWNY', 'INACTIVE');

      [5, 6].forEach((c) => { row.getCell(c).numFmt = plnFmt; });
      row.getCell(7).numFmt = signedPlnFmt;
      verifier.recordValue(5, rIdx, inflows);
      verifier.recordValue(6, rIdx, outflows);
      verifier.addDiffCheck(7, rIdx, `E${rIdx}`, `F${rIdx}`, net, `E${rIdx}-F${rIdx}`);

      alignments.forEach((al, cIdx) => {
        row.getCell(cIdx + 1).alignment = { horizontal: al, vertical: 'middle', wrapText: cIdx === 2 || cIdx === 3 };
      });
      styleRowCells(row, totalCols, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined });
    });

    finalizeEmptyOrTotalFooter({
      ws,
      verifier,
      totalCols,
      dataRowCount: codes.length,
      firstDataRow: 4,
      colWidths: [
        { min: 6, max: 8 },
        { min: 16, max: 24 },
        { min: 22, max: 36 },
        { min: 26, max: 46 },
        { min: 18, max: 24 },
        { min: 18, max: 24 },
        { min: 18, max: 24 },
        { min: 13, max: 16 }
      ],
      lang,
      emptyMessage: txL(lang, 'Brak zdefiniowanych kodów technicznych w wybranym roku', 'No technical / out-of-budget codes in selected year'),
      sumConfig: {
        label: txL(lang, 'SUMA KODÓW TECHNICZNYCH (PLN)', 'TOTAL TECHNICAL CODES (PLN)'),
        labelMergeEndCol: 4,
        sumColumns: [
          { colIdx: 5, expected: sumIn, numFmt: plnFmt },
          { colIdx: 6, expected: sumOut, numFmt: plnFmt },
          { colIdx: 7, expected: sumNet, numFmt: signedPlnFmt }
        ]
      }
    });
  }

  /**
   * Generates a 19-sheet `.xlsx` workbook containing the full cashflow export for a given year,
   * with chronological tabs ordered oldest-first at the top and newest at the bottom.
   */
  export async function generateFullCashflowXlsxBuffer(
  input: FullCashflowXlsxInput
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const ExcelJSModule = await loadExcelJs();
  const prevAppOrg = activeCashflowAppOrgName;
  activeCashflowAppOrgName = input.appOrgName;
  try {
  const wb = new ExcelJSModule.Workbook();
  const yr = input.year || new Date().getFullYear();
  const rawAsOfDate = (input.asOfDate || new Date().toISOString().split('T')[0]).substring(0, 10);
  const dateStr = formatDateOption(rawAsOfDate, DATE_DISPLAY_FORMAT);
  const lang: BudgetExportLanguage = input.lang || 'pl';
  const calculationMode = input.calculationMode || 'NET';
  const numberDisplayFormat = input.numberDisplayFormat || 'STANDARD';
  const plnFmt = numberDisplayFormat === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const signedPlnFmt = numberDisplayFormat === 'ACCOUNTING' ? SIGNED_ACCOUNTING_PLN_FORMAT : SIGNED_STANDARD_PLN_FORMAT;

  const budget = input.budget || new AnnualBudget({ year: yr, categories: [] });
  const cutoffIso = rawAsOfDate;
  const txs = (Array.isArray(input.transactions) ? input.transactions : []).filter((t) =>
    isOnOrBeforeCutoff(t.bookingDate || t.operationDate, cutoffIso)
  );
  const docs = (Array.isArray(input.documents) ? input.documents : []).filter((d) =>
    isOnOrBeforeCutoff(d.issuedOn || d.saleDate, cutoffIso)
  );
  const extraLookupDocs = (Array.isArray(input.lookupDocuments) ? input.lookupDocuments : []).filter((d) =>
    isOnOrBeforeCutoff(d.issuedOn || d.saleDate, cutoffIso)
  );
  const extraLookupTxs = (Array.isArray(input.lookupTransactions) ? input.lookupTransactions : []).filter((t) =>
    isOnOrBeforeCutoff(t.bookingDate || t.operationDate, cutoffIso)
  );
  const compensations = (Array.isArray(input.compensations) ? input.compensations : []).filter((c) =>
    isOnOrBeforeCutoff(getCompensationEffectiveDate(c), cutoffIso)
  );
  const fiscalReports = (Array.isArray(input.fiscalReports) ? input.fiscalReports : []).map((m) => {
    const filteredDaily = (m.dailyReports || []).filter((dr) =>
      isOnOrBeforeCutoff(dr.saleDate || dr.printDate, cutoffIso)
    );
    const cloned = new FiscalMonthlyReport({ ...m, dailyReports: filteredDaily });
    return cloned;
  });
  const advances = (Array.isArray(input.advances) ? input.advances : []).filter((a) =>
    isOnOrBeforeCutoff(a.payoutDate || a.issuedDate, cutoffIso)
  );
  const delegations = (Array.isArray(input.delegations) ? input.delegations : []).filter((d) =>
    isOnOrBeforeCutoff(d.receivedDate, cutoffIso)
  );
  const transfers = (Array.isArray(input.transfers) ? input.transfers : []).filter((tr) =>
    isOnOrBeforeCutoff(tr.date || tr.transferDate, cutoffIso)
  );
  const deposits = (Array.isArray(input.deposits) ? input.deposits : []).filter((dep) =>
    isOnOrBeforeCutoff(dep.startDate, cutoffIso)
  );
  const rawMeetings = Array.isArray(input.meetings) ? input.meetings : [];
  const rawSections = Array.isArray(input.sections) ? input.sections : [];
  const rawGrants = Array.isArray(input.grants) ? input.grants : [];
  const todayIso = new Date().toISOString().split('T')[0];
  const isHistoricalCutoff = cutoffIso < todayIso;
  const fallbackEurRate = Number(input.fallbackEurRate) || Number(budget?.openingBalances?.eurExchangeRate) || 1;
  const effectiveNbpRate = input.currentBalances?.eurExchangeRate || fallbackEurRate;

  const selectedSet = new Set<CashflowSheetId>(
    input.selectedSheets !== undefined ? input.selectedSheets : ALL_CASHFLOW_SHEET_IDS
  );
  if (selectedSet.size === 0) {
    throw new Error('At least one XLSX sheet must be selected for export.');
  }
  const hasSheet = (id: CashflowSheetId): boolean => selectedSet.has(id);

  const needCodeFlows =
    hasSheet('TECHNICAL_CODES') ||
    (isHistoricalCutoff && (hasSheet('MEETINGS') || hasSheet('OPERATIONAL_BUDGETS')));
  const needMeetings = hasSheet('MEETINGS') || hasSheet('OPERATIONAL_BUDGETS');
  const needSections = hasSheet('SECTIONS') || hasSheet('CASH_POSITION');
  const needBalances = hasSheet('CASH_POSITION');
  const needUnbudgeted = hasSheet('UNBUDGETED_FLOWS');
  const needLookups =
    hasSheet('REVENUE_DOCS') ||
    hasSheet('COST_DOCS') ||
    hasSheet('COMPENSATIONS') ||
    hasSheet('FISCAL_REPORTS') ||
    hasSheet('PLN_INFLOWS') ||
    hasSheet('PLN_OUTFLOWS') ||
    hasSheet('EUR_INFLOWS') ||
    hasSheet('EUR_OUTFLOWS');

  const codeFlows: CodeFlowAggregates | undefined = needCodeFlows
    ? aggregateCodeFlowsForCutoff({
        year: yr,
        cutoffIso,
        docs,
        fiscalReports,
        delegations,
        txs,
        transfers,
        deposits,
        defaultDiemsCode: budget.diemsBudgetLineCode || '',
        defaultDepositInterestCode: budget.depositsInterestBudgetLineCode || '',
        isGrossMode: calculationMode === 'GROSS',
        fallbackEurRate: effectiveNbpRate
      })
    : undefined;

  let meetings = needMeetings
    ? rawMeetings.filter((m) =>
        (m.subBudgetKind || 'EVENT') === 'GROUP' ? true : isOnOrBeforeCutoff(m.startDate, cutoffIso)
      )
    : [];
  if (needMeetings && isHistoricalCutoff && meetings.length > 0 && codeFlows) {
    meetings = recomputeSubBudgetsExecutionForCutoff(meetings, codeFlows);
  }

  let sections = needSections ? rawSections : [];
  if (needSections && isHistoricalCutoff && rawSections.length > 0) {
    const visibleRaw = rawSections.filter(
      (s) => !(s?.deactivatedAtYear && s.deactivatedAtYear < yr && !s.isActive)
    );
    if (visibleRaw.length > 0) {
      const { computedSections } = applySectionExecutionForYear(
        {
          year: yr,
          sections: visibleRaw,
          documents: docs,
          transactions: txs,
          transfers,
          delegations,
          isGrossMode: calculationMode === 'GROSS',
          fallbackEurRate: effectiveNbpRate
        },
        new Map()
      );
      sections = computedSections;
    }
  }

  let balances: CurrentBankBalances | undefined;
  if (needBalances) {
    const nbpRateObj = effectiveNbpRate ? { rate: effectiveNbpRate, date: input.currentBalances?.eurExchangeDate || '' } : null;
    const sectionReservesPln = computeSectionReservesBalance(yr, sections);
    const sectionReservesOpeningPln =
      rawSections.length > 0
        ? computeSectionReservesStartingBalance(yr, sections)
        : (budget.openingBalances?.sectionReservesStartingBalance ?? 0);

    balances = input.currentBalances
      ? {
          ...input.currentBalances,
          sectionReservesOpeningPln: input.currentBalances.sectionReservesOpeningPln ?? sectionReservesOpeningPln
        }
      : computeCurrentBankBalances(
          budget,
          txs,
          deposits,
          nbpRateObj,
          cutoffIso,
          sectionReservesPln,
          sectionReservesOpeningPln
        );
  }

  const unbudgetedSummary = needUnbudgeted
    ? input.unbudgetedCashFlows || computeUnbudgetedCashFlows(txs, effectiveNbpRate, cutoffIso)
    : undefined;

  const lookups = needLookups
    ? buildCashflowLinkLookups({
        docs: [...docs, ...extraLookupDocs],
        txs: [...txs, ...extraLookupTxs],
        advances,
        delegations,
        compensations
      })
    : undefined;

  const langKey = lang === 'en' ? 'en' : lang === 'both' ? 'both' : 'pl';
  const usedNames = new Set<string>();
  const sheetNameFor = (id: CashflowSheetId): string => {
    const def = FULL_CASHFLOW_SHEET_NAME_DEFS.find((d) => d.id === id);
    return makeUniqueSheetName(def ? def[langKey] : id, usedNames);
  };

  // 1. Budżet (identyczny układ jak eksport wykonania + kody budżetowe w dodatkowej kolumnie)
  if (hasSheet('BUDGET')) {
    renderBudgetSheet(wb, sheetNameFor('BUDGET'), {
      budget,
      categories: budget.categories || [],
      sheetMode: 'EXECUTION',
      lang,
      calculationMode,
      numberDisplayFormat,
      dateStr,
      dateFormat: DATE_DISPLAY_FORMAT,
      budgetOrgName: input.budgetOrgName,
      includeCodes: true
    });
  }

  // 2. Kody techniczne i pozabudżetowe (zaraz obok Budżet)
  if (hasSheet('TECHNICAL_CODES') && codeFlows) {
    renderTechnicalCodesSheet(wb, sheetNameFor('TECHNICAL_CODES'), {
      year: yr,
      budget,
      flows: codeFlows,
      isHistoricalCutoff,
      plnFmt,
      signedPlnFmt,
      dateStr,
      lang
    });
  }

  // 3. Stan środków (identyczny układ jak eksport wykonania budżetu)
  if (hasSheet('CASH_POSITION') && balances) {
    renderBalanceSheet(wb, sheetNameFor('CASH_POSITION'), {
      budget,
      isExecution: true,
      includeOpeningBalance: true,
      currentBalances: balances,
      lang,
      numberDisplayFormat,
      dateStr,
      dateFormat: DATE_DISPLAY_FORMAT
    });
  }

  // 4. Niezabudżetowane przepływy (górne podsumowanie jak w wykonaniu + wylistowane transakcje)
  if (hasSheet('UNBUDGETED_FLOWS') && unbudgetedSummary) {
    renderUnbudgetedCashFlowsSheet(wb, sheetNameFor('UNBUDGETED_FLOWS'), {
      budget,
      summary: unbudgetedSummary,
      lang,
      numberDisplayFormat,
      dateStr,
      dateFormat: DATE_DISPLAY_FORMAT,
      budgetOrgName: input.budgetOrgName,
      listTransactions: true,
      fallbackEurRate: effectiveNbpRate
    });
  }

  // 5. Dokumenty przychodów
  if (hasSheet('REVENUE_DOCS') && lookups) {
    renderDocumentsSheet(wb, sheetNameFor('REVENUE_DOCS'), {
      kind: 'REVENUE',
      year: yr,
      docs,
      lookups,
      isGlobalGrossMode: calculationMode === 'GROSS',
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 6. Dokumenty kosztów
  if (hasSheet('COST_DOCS') && lookups) {
    renderDocumentsSheet(wb, sheetNameFor('COST_DOCS'), {
      kind: 'COST',
      year: yr,
      docs,
      lookups,
      isGlobalGrossMode: calculationMode === 'GROSS',
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 7. Kompensaty
  if (hasSheet('COMPENSATIONS') && lookups) {
    renderCompensationsSheet(wb, sheetNameFor('COMPENSATIONS'), {
      year: yr,
      compensations,
      lookups,
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 8. Raporty fiskalne
  if (hasSheet('FISCAL_REPORTS') && lookups) {
    renderFiscalReportsSheet(wb, sheetNameFor('FISCAL_REPORTS'), {
      year: yr,
      fiscalReports,
      lookups,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 9-12. Wpływy PLN, Wydatki PLN, Wpływy EUR, Wydatki EUR
  if (hasSheet('PLN_INFLOWS') && lookups) {
    renderBankTransactionsSheet(wb, sheetNameFor('PLN_INFLOWS'), {
      year: yr,
      currency: 'PLN',
      direction: 'INFLOW',
      txs,
      lookups,
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }
  if (hasSheet('PLN_OUTFLOWS') && lookups) {
    renderBankTransactionsSheet(wb, sheetNameFor('PLN_OUTFLOWS'), {
      year: yr,
      currency: 'PLN',
      direction: 'OUTFLOW',
      txs,
      lookups,
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }
  if (hasSheet('EUR_INFLOWS') && lookups) {
    renderBankTransactionsSheet(wb, sheetNameFor('EUR_INFLOWS'), {
      year: yr,
      currency: 'EUR',
      direction: 'INFLOW',
      txs,
      lookups,
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }
  if (hasSheet('EUR_OUTFLOWS') && lookups) {
    renderBankTransactionsSheet(wb, sheetNameFor('EUR_OUTFLOWS'), {
      year: yr,
      currency: 'EUR',
      direction: 'OUTFLOW',
      txs,
      lookups,
      fallbackEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 13. Spotkania i projekty
  if (hasSheet('MEETINGS')) {
    renderEventsSubBudgetsSheet(wb, sheetNameFor('MEETINGS'), {
      year: yr,
      meetings,
      folders: input.meetingFolders || [],
      lang,
      plnFmt,
      signedPlnFmt,
      dateStr
    });
  }

  // 14. Budżety operacyjne
  if (hasSheet('OPERATIONAL_BUDGETS')) {
    renderOperationalBudgetsSheet(wb, sheetNameFor('OPERATIONAL_BUDGETS'), {
      year: yr,
      meetings,
      folders: input.meetingFolders || [],
      lang,
      plnFmt,
      signedPlnFmt,
      dateStr
    });
  }

  // 14b. Granty
  if (hasSheet('GRANTS')) {
    renderGrantsSheet(wb, sheetNameFor('GRANTS'), {
      year: yr,
      grants: rawGrants,
      docs,
      lookupDocs: Array.isArray(input.lookupDocuments) ? input.lookupDocuments : [],
      delegations,
      lookupDelegations: Array.isArray(input.lookupDelegations) ? input.lookupDelegations : [],
      allTxs: [...txs, ...(Array.isArray(input.lookupTransactions) ? input.lookupTransactions : [])],
      plnFmt,
      signedPlnFmt,
      dateStr,
      cutoffIso,
      lang
    });
  }

  // 15. Delegacje
  if (hasSheet('DELEGATIONS')) {
    renderDelegationsSheet(wb, sheetNameFor('DELEGATIONS'), {
      year: yr,
      delegations,
      advances,
      txs,
      defaultDiemsCode: budget.diemsBudgetLineCode || '',
      plnFmt,
      dateStr,
      lang
    });
  }

  // 16. Zaliczki
  if (hasSheet('ADVANCES')) {
    renderAdvancesSheet(wb, sheetNameFor('ADVANCES'), {
      year: yr,
      advances,
      fallbackEurRate,
      currentEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 17. Wewnętrzne
  if (hasSheet('INTERNAL_TRANSFERS')) {
    renderInternalTransfersSheet(wb, sheetNameFor('INTERNAL_TRANSFERS'), {
      year: yr,
      transfers,
      plnFmt,
      dateStr,
      lang
    });
  }

  // 18. Lokaty
  if (hasSheet('TERM_DEPOSITS')) {
    renderDepositsSheet(wb, sheetNameFor('TERM_DEPOSITS'), {
      year: yr,
      deposits,
      defaultInterestCode: budget.depositsInterestBudgetLineCode || '',
      effectiveEurRate: effectiveNbpRate,
      plnFmt,
      dateStr,
      cutoffIso,
      lang
    });
  }

  // 19. Sekcje
  if (hasSheet('SECTIONS')) {
    renderSectionsSheet(wb, sheetNameFor('SECTIONS'), {
      year: yr,
      sections,
      plnFmt,
      signedPlnFmt,
      dateStr,
      lang
    });
  }

  const buffer = await finalizeWorkbookBuffer(wb);
  const filename = `cashflow_${yr}_${rawAsOfDate}_${lang}.xlsx`;
  return { buffer, filename };
  } finally {
    activeCashflowAppOrgName = prevAppOrg;
  }
}

/**
 * Generates a single-sheet `.xlsx` workbook containing the Grants sheet scoped to one grant
 * for single-grant settlement ZIP packages ("paczka do sprawozdania").
 */
export async function generateSingleGrantXlsxBuffer(params: {
  grant: GrantRecord;
  documents?: DocumentRecord[];
  delegations?: DelegationRecord[];
  transactions?: BankTransactionRecord[];
  lang: BudgetExportLanguage;
  numberDisplayFormat?: 'STANDARD' | 'ACCOUNTING';
  appOrgName?: ExportOrganisationName | null;
}): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const ExcelJSModule = await loadExcelJs();
  const prevAppOrg = activeCashflowAppOrgName;
  activeCashflowAppOrgName = params.appOrgName || undefined;
  try {
  const wb = new ExcelJSModule.Workbook();
  const grant = params.grant;
  const yr =
    extractIsoYearFromDate(grant.startDate) ||
    Number(grant.year) ||
    new Date().getFullYear();
  const todayIso = new Date().toISOString().split('T')[0];
  const dateStr = formatDateOption(todayIso, DATE_DISPLAY_FORMAT);
  const lang: BudgetExportLanguage = params.lang || 'pl';
  const numberDisplayFormat = params.numberDisplayFormat || 'STANDARD';
  const plnFmt = numberDisplayFormat === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const signedPlnFmt =
    numberDisplayFormat === 'ACCOUNTING' ? SIGNED_ACCOUNTING_PLN_FORMAT : SIGNED_STANDARD_PLN_FORMAT;
  const sheetDef = FULL_CASHFLOW_SHEET_NAME_DEFS.find((d) => d.id === 'GRANTS');
  const langKey = lang === 'en' ? 'en' : lang === 'both' ? 'both' : 'pl';
  const sheetName = makeUniqueSheetName(sheetDef ? sheetDef[langKey] : 'GRANTS', new Set<string>());

  renderGrantsSheet(wb, sheetName, {
    year: yr,
    grants: [grant],
    docs: params.documents || [],
    lookupDocs: [],
    delegations: params.delegations || [],
    lookupDelegations: [],
    allTxs: params.transactions || [],
    plnFmt,
    signedPlnFmt,
    dateStr,
    cutoffIso: undefined,
    lang,
    ignoreYearFilter: true
  });

  const buffer = await finalizeWorkbookBuffer(wb);
  const safeCode = String(grant.code || grant.id || 'grant')
    .trim()
    .replace(/[/\\:*?"<>|]+/g, '_');
  const filename =
    lang === 'en'
      ? `00_Summary_${safeCode}.xlsx`
      : `00_Zestawienie_${safeCode}.xlsx`;
  return { buffer, filename };
  } finally {
    activeCashflowAppOrgName = prevAppOrg;
  }
}
