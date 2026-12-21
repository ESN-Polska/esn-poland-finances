import {
  AnnualBudget,
  BudgetLineType,
  CategorySection,
  DynamicBudgetCategory,
  DynamicBudgetGroup,
  BudgetLineItem,
  BudgetAmendmentItem,
  RemovedPrevYearLineOverride,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { DateFormatOption, DEFAULT_DATE_FORMAT } from '@models/configurations.model';
import { applySectionExecutionForYear } from '@models/section-execution.util';
import { SectionSubAccount } from '@models/subledgers.model';
import { formatFinanceAmount, formatLocaleNumber } from '../../../../utils/number-utils';
import { formatDateOption } from '../../../../utils/date-utils';
import { fetchNbpRateBeforeDate, fetchNbpRateBeforeToday, fetchNbpRateOnOrBefore } from '../../../../utils/nbp-currency.util';
import {
  DraftRemovedPrevYearCategory,
  DraftRemovedPrevYearGroup,
  DraftRemovedPrevYearLine,
  DraftRemovedPrevYearSection,
  computePrevYearRemovedDiff
} from './prev-year-diff.util';

export type BudgetExportType = 'BUDGET' | 'EXECUTION' | 'DOC_B' | 'DOC_A';
export type BudgetExportFormat = 'PDF' | 'EXCEL';
export type BudgetExportLanguage = 'pl' | 'en' | 'both';

export interface CurrentBankBalances {
  bankPln: number;
  bankEur: number;
  bankEurInPln: number;
  termDepositsPln: number;
  totalFunds: number;
  sectionReservesPln?: number;
  sectionReservesOpeningPln?: number;
  lastBookingDate?: string | null;
  eurExchangeRate?: number;
  eurExchangeDate?: string;
}

export interface UnbudgetedCashFlowEntry {
  tx: any;
  unallocatedAmount: number;
  unallocatedAmountPln: number;
  type: 'REVENUE' | 'EXPENSE';
}

export interface UnbudgetedCashFlowsSummary {
  items: UnbudgetedCashFlowEntry[];
  revenues: UnbudgetedCashFlowEntry[];
  expenses: UnbudgetedCashFlowEntry[];
  revenueTotalPln: number;
  expenseTotalPln: number;
  netResultPln: number;
}

/**
 * Computes bank transactions not allocated to any budget line (in full or partially),
 * optionally restricted to operations booked/dated on or before `asOfDate`.
 */
export function computeUnbudgetedCashFlows(
  txs: any[],
  eurRate: number = 1,
  asOfDate?: string
): UnbudgetedCashFlowsSummary {
  const items: UnbudgetedCashFlowEntry[] = [];
  const effectiveEurRate = Number(eurRate) || 1;

  for (const tx of Array.isArray(txs) ? txs : []) {
    if (!tx) continue;
    const txDate = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
    if (asOfDate && txDate && txDate > asOfDate) continue;
    const hasDirectSplits = Boolean(tx.directCodeSplits && tx.directCodeSplits.length > 0);
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0);
    if (!hasDirectSplits && !hasSettlements && (tx.directBudgetLineCode || tx.directBudgetCode)) continue;

    const settlementsAllocated = (tx.settlements || []).reduce((acc: number, s: any) => acc + (Number(s.allocatedAmount) || 0), 0);
    const splitsAllocated = (tx.directCodeSplits || []).reduce((acc: number, sp: any) => acc + (Number(sp.amount) || 0), 0);
    const allocated = Math.round((settlementsAllocated + splitsAllocated) * 100) / 100;
    const absAmount = Math.abs(tx.amount || 0);
    const remaining = Math.round((absAmount - allocated) * 100) / 100;
    if (remaining > 0.01) {
      const isRevenue = (tx.amount || 0) > 0 || tx.direction === 'INFLOW';
      const rate = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(tx.exchangeRate) || effectiveEurRate) : 1;
      const remainingPln = Math.round(remaining * rate * 100) / 100;
      items.push({
        tx,
        unallocatedAmount: remaining,
        unallocatedAmountPln: remainingPln,
        type: isRevenue ? 'REVENUE' : 'EXPENSE'
      });
    }
  }

  items.sort((a, b) => {
    const dateA = a.tx.bookingDate || a.tx.operationDate || '';
    const dateB = b.tx.bookingDate || b.tx.operationDate || '';
    return dateB.localeCompare(dateA);
  });

  const revenues = items.filter((f) => f.type === 'REVENUE');
  const expenses = items.filter((f) => f.type === 'EXPENSE');
  const revenueTotalPln = Math.round(revenues.reduce((acc, f) => acc + f.unallocatedAmountPln, 0) * 100) / 100;
  const expenseTotalPln = Math.round(expenses.reduce((acc, f) => acc + f.unallocatedAmountPln, 0) * 100) / 100;
  const netResultPln = Math.round((revenueTotalPln - expenseTotalPln) * 100) / 100;

  return {
    items,
    revenues,
    expenses,
    revenueTotalPln,
    expenseTotalPln,
    netResultPln
  };
}

/**
 * Fetches EUR/PLN average exchange rate from NBP for the given target date (e.g. last day of execution),
 * or the last possible working day before that day if not available (weekend, holiday, future, before publishing time).
 */
export async function fetchNbpEurRateOnOrBefore(targetDate?: string | Date): Promise<{ rate: number; date: string } | null> {
  return fetchNbpRateOnOrBefore('EUR', targetDate);
}

/**
 * Fetches EUR/PLN average exchange rate from NBP for the last working day strictly before `targetDate`.
 */
export async function fetchNbpEurRateBeforeDate(targetDate?: string): Promise<{ rate: number; date: string } | null> {
  if (!targetDate) return fetchNbpRateBeforeToday('EUR');
  return fetchNbpRateBeforeDate('EUR', targetDate);
}

/**
 * Fetches EUR/PLN average exchange rate from NBP for the last working day before today.
 */
export async function fetchNbpEurRateBeforeToday(): Promise<{ rate: number; date: string } | null> {
  return fetchNbpRateBeforeToday('EUR');
}

/**
 * Computes opening reserves reserved for section sub-accounts as the sum of
 * visible sections' `startingBalance` in `year`.
 */
export function computeSectionReservesStartingBalance(
  year: number,
  sections: SectionSubAccount[] | any[]
): number {
  const visibleSections = (sections || []).filter(
    (s: any) => !(s?.deactivatedAtYear && s.deactivatedAtYear < year && !s.isActive)
  );
  if (visibleSections.length === 0) return 0;

  const total = visibleSections.reduce(
    (sum: number, s: any) => sum + (Number(s?.startingBalance) || 0),
    0
  );
  return Math.round(total * 100) / 100;
}

export function computeSectionReservesBalance(
  year: number,
  sections: SectionSubAccount[] | any[],
  options?: {
    asOfDate?: string;
    txs?: any[];
    documents?: any[];
    transfers?: any[];
    delegations?: any[];
    isGrossMode?: boolean;
    fallbackEurRate?: number;
  }
): number {
  const visibleSections = (sections || []).filter(
    (s: any) => !(s?.deactivatedAtYear && s.deactivatedAtYear < year && !s.isActive)
  );
  if (visibleSections.length === 0) return 0;

  const todayIso = new Date().toISOString().split('T')[0];
  const cutoff = options?.asOfDate;
  const hasOpsData =
    options?.documents !== undefined ||
    options?.transfers !== undefined ||
    options?.delegations !== undefined;

  if (cutoff && cutoff < todayIso && hasOpsData) {
    const filteredDocs = (options?.documents || []).filter((doc: any) => {
      const d = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
      return !d || d <= cutoff;
    });
    const filteredTxs = (options?.txs || []).filter((t: any) => {
      const d = (t.bookingDate || t.operationDate || '').substring(0, 10);
      return !d || d <= cutoff;
    });
    const filteredTransfers = (options?.transfers || []).filter((tr: any) => {
      const d = (tr.date || tr.transferDate || '').substring(0, 10);
      return !d || d <= cutoff;
    });
    const filteredDelegations = (options?.delegations || []).filter((del: any) => {
      const d = (del.receivedDate || del.startDate || '').substring(0, 10);
      return !d || d <= cutoff;
    });

    const { computedSections } = applySectionExecutionForYear(
      {
        year,
        sections: visibleSections,
        documents: filteredDocs,
        transactions: filteredTxs,
        transfers: filteredTransfers,
        delegations: filteredDelegations,
        isGrossMode: options?.isGrossMode,
        fallbackEurRate: options?.fallbackEurRate
      },
      new Map()
    );
    const total = computedSections.reduce(
      (sum, s) => sum + (Number(s.saldo ?? s.currentBalance ?? 0) || 0),
      0
    );
    return Math.round(total * 100) / 100;
  }

  const total = visibleSections.reduce(
    (sum: number, s: any) => sum + (Number(s?.saldo ?? s?.currentBalance ?? s?.startingBalance) || 0),
    0
  );
  return Math.round(total * 100) / 100;
}

export function computeCurrentBankBalances(
  budget: AnnualBudget | null | undefined,
  txs?: any[],
  deposits?: any[],
  currentEurRate?: { rate: number; date: string } | null,
  asOfDate?: string,
  sectionReservesPln?: number,
  sectionReservesOpeningPln?: number
): CurrentBankBalances {
  const op = budget?.openingBalances || {};
  const startPln = op.bankPln || op.bankPlnStartingBalance || 0;
  const startEur = op.bankEurStartingBalance || 0;
  const eurRate = currentEurRate?.rate || op.eurExchangeRate || 1;
  const eurDate = currentEurRate?.date || op.eurExchangeDate || '';
  const startDeposits = op.termDepositsPln || op.termDepositsStartingBalance || 0;

  let txList = Array.isArray(txs) ? [...txs] : [];

  if (asOfDate) {
    txList = txList.filter((t) => {
      const d = t.bookingDate || t.operationDate || '';
      return !d || d <= asOfDate;
    });
  }

  const sortedTxs = txList.sort((a, b) => {
    const dateA = a.bookingDate || a.operationDate || '';
    const dateB = b.bookingDate || b.operationDate || '';
    const dateCmp = dateA.localeCompare(dateB);
    if (dateCmp !== 0) return dateCmp;
    return (b.statementSequenceNumber || 0) - (a.statementSequenceNumber || 0);
  });

  const plnTxs = sortedTxs.filter((t) => (t.currency || 'PLN').toUpperCase() === 'PLN');
  const eurTxs = sortedTxs.filter((t) => (t.currency || 'PLN').toUpperCase() === 'EUR');

  let currentBankPln = startPln;
  if (plnTxs.length > 0) {
    const lastPln = plnTxs[plnTxs.length - 1];
    if (lastPln.balanceAfter !== undefined && lastPln.balanceAfter !== null && !isNaN(Number(lastPln.balanceAfter))) {
      currentBankPln = Number(lastPln.balanceAfter);
    } else {
      const sum = plnTxs.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
      currentBankPln = Math.round((startPln + sum) * 100) / 100;
    }
  }

  let currentBankEur = startEur;
  if (eurTxs.length > 0) {
    const lastEur = eurTxs[eurTxs.length - 1];
    if (lastEur.balanceAfter !== undefined && lastEur.balanceAfter !== null && !isNaN(Number(lastEur.balanceAfter))) {
      currentBankEur = Number(lastEur.balanceAfter);
    } else {
      const sum = eurTxs.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
      currentBankEur = Math.round((startEur + sum) * 100) / 100;
    }
  }

  const currentBankEurInPln = Math.round(currentBankEur * eurRate * 100) / 100;

  let currentTermDeposits = startDeposits;
  if (Array.isArray(deposits) && deposits.length > 0) {
    currentTermDeposits = deposits
      .filter((d) => {
        const isActive = !d.status || d.status === 'ACTIVE';
        if (!isActive) return false;
        if (asOfDate && d.startDate && d.startDate > asOfDate) return false;
        return true;
      })
      .reduce((sum, d) => {
        const principal = Number(d.principalAmount) || 0;
        let interest = 0;
        if (asOfDate) {
          if (Array.isArray(d.capitalizations) && d.capitalizations.length > 0) {
            interest = d.capitalizations
              .filter((c: any) => (!c.date || c.date <= asOfDate) && c.isSettled !== false)
              .reduce((acc: number, c: any) => acc + (Number(c.amount) || 0), 0);
          } else if (!d.maturityDate || d.maturityDate <= asOfDate) {
            interest = Number(d.capitalizedInterest ?? d.accruedInterest) || 0;
          }
        } else {
          interest = Number(d.capitalizedInterest ?? d.accruedInterest) || 0;
        }
        const total = principal + interest;
        const curr = String(d.currency || 'PLN').toUpperCase();
        return sum + (curr === 'EUR' ? total * eurRate : total);
      }, 0);
    currentTermDeposits = Math.round(currentTermDeposits * 100) / 100;
  }

  const totalFunds = Math.round((currentBankPln + currentBankEurInPln + currentTermDeposits) * 100) / 100;

  let lastBookingDate: string | null = null;
  if (sortedTxs.length > 0) {
    const latestTx = [...sortedTxs].sort((a, b) => (b.bookingDate || '').localeCompare(a.bookingDate || ''))[0];
    lastBookingDate = latestTx.bookingDate || null;
  }

  return {
    bankPln: currentBankPln,
    bankEur: currentBankEur,
    bankEurInPln: currentBankEurInPln,
    termDepositsPln: currentTermDeposits,
    totalFunds,
    sectionReservesPln:
      sectionReservesPln !== undefined
        ? Math.round(sectionReservesPln * 100) / 100
        : (op.sectionReservesStartingBalance ?? 0),
    sectionReservesOpeningPln:
      sectionReservesOpeningPln !== undefined
        ? Math.round(sectionReservesOpeningPln * 100) / 100
        : (op.sectionReservesStartingBalance ?? 0),
    lastBookingDate,
    eurExchangeRate: eurRate,
    eurExchangeDate: eurDate
  };
}

/**
 * Escapes text for European Excel CSV (semicolon delimiter).
 */
function escapeCsv(val: any): string {
  if (val === null || val === undefined) return '""';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? `"${val}"` : '""';
  }
  const normalized = String(val).replace(/[\r\n]+/g, ' ');
  const neutralized = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(normalized) ? `'${normalized}` : normalized;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

/**
 * Escapes text for HTML content.
 */
function escapeHtml(val: any): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Formats a number with European comma separator (e.g. 1250,50) for Excel.
 */
function formatNumber(val: number | undefined | null): string {
  if (val === null || val === undefined || isNaN(val)) return '0,00';
  return val.toFixed(2).replace('.', ',');
}

/**
 * Retrieves localized text or string according to the selected language.
 */
export function getLangText(val: any, lang: BudgetExportLanguage = 'pl'): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (lang === 'en') {
    return val.en || val.pl || '';
  }
  if (lang === 'both') {
    const pl = val.pl || '';
    const en = val.en || '';
    if (pl && en && pl !== en) {
      return `${pl} / ${en}`;
    }
    return pl || en || '';
  }
  return val.pl || val.en || '';
}

export interface ResolvedAmendmentCategoryPath {
  fullPath: string;
  catName: string;
  catNum: string;
  sectionLabel: string;
  groupSubpath: string;
}

function findLineAncestorPathInCategories(
  categories: DynamicBudgetCategory[] | undefined,
  item: BudgetAmendmentItem
): { cat: DynamicBudgetCategory; lineType: BudgetLineType; groups: DynamicBudgetGroup[] } | null {
  if (!categories || categories.length === 0) return null;
  const targetCode = item.lineCode || item.budgetCode || '';
  const targetId = item.lineId || '';
  const targetType = item.type;

  const walkItems = (
    items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    cat: DynamicBudgetCategory,
    defaultType: BudgetLineType,
    groups: DynamicBudgetGroup[],
    matchByIdOnly: boolean
  ): { cat: DynamicBudgetCategory; lineType: BudgetLineType; groups: DynamicBudgetGroup[] } | null => {
    for (const node of items || []) {
      if (isBudgetGroup(node)) {
        const found = walkItems(node.items, cat, defaultType, [...groups, node], matchByIdOnly);
        if (found) return found;
      } else if (isBudgetLine(node)) {
        const lineType = node.type || defaultType;
        if (targetType && lineType !== targetType) continue;
        if (matchByIdOnly) {
          if (targetId && node.id === targetId) return { cat, lineType, groups };
        } else if (targetCode && node.code === targetCode) {
          return { cat, lineType, groups };
        }
      }
    }
    return null;
  };

  for (const matchByIdOnly of [true, false]) {
    if (matchByIdOnly && !targetId) continue;
    if (!matchByIdOnly && !targetCode) continue;
    for (const cat of categories) {
      if (cat.revenues?.items) {
        const found = walkItems(cat.revenues.items, cat, 'REVENUE', [], matchByIdOnly);
        if (found) return found;
      }
      if (cat.expenses?.items) {
        const found = walkItems(cat.expenses.items, cat, 'EXPENSE', [], matchByIdOnly);
        if (found) return found;
      }
    }
  }
  return null;
}

function findGroupByRawName(
  categories: DynamicBudgetCategory[],
  rawName: string
): DynamicBudgetGroup | null {
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const search = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined): DynamicBudgetGroup | null => {
    for (const node of items || []) {
      if (isBudgetGroup(node)) {
        if (node.name?.pl?.trim() === trimmed || node.name?.en?.trim() === trimmed || node.id === trimmed) {
          return node;
        }
        const nested = search(node.items);
        if (nested) return nested;
      }
    }
    return null;
  };
  for (const cat of categories) {
    const revHit = search(cat.revenues?.items);
    if (revHit) return revHit;
    const expHit = search(cat.expenses?.items);
    if (expHit) return expHit;
  }
  return null;
}

/**
 * Resolves localized category, section, and group path for an amendment diff item,
 * preventing Polish category/group labels from leaking into EN or bilingual exports
 * even when `item.categoryPath` was captured in another UI language.
 */
export function resolveAmendmentItemCategoryPathInfo(
  budget: AnnualBudget,
  item: BudgetAmendmentItem,
  lang: BudgetExportLanguage = 'pl',
  draftCategories?: DynamicBudgetCategory[]
): ResolvedAmendmentCategoryPath {
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const revLabel = isEn ? 'Revenue' : isBoth ? 'Przychody / Revenue' : 'Przychody';
  const expLabel = isEn ? 'Expense' : isBoth ? 'Koszty / Expense' : 'Koszty';

  const treeMatch =
    findLineAncestorPathInCategories(draftCategories, item) ||
    findLineAncestorPathInCategories(budget?.categories, item);

  if (treeMatch) {
    const { cat, lineType, groups } = treeMatch;
    const catName =
      getLangText(cat.name, lang) ||
      (isEn ? `Category ${cat.number}` : isBoth ? `Kategoria ${cat.number} / Category ${cat.number}` : `Kategoria ${cat.number}`);
    const catNum = cat.number ? String(cat.number) : '';
    const sectionLabel = lineType === 'REVENUE' ? revLabel : expLabel;
    const groupNames = groups.map((g) => getLangText(g.name, lang) || g.id).filter(Boolean);
    const groupSubpath = groupNames.join(' > ');
    return {
      fullPath: [catName, sectionLabel, ...groupNames].join(' > '),
      catName,
      catNum,
      sectionLabel,
      groupSubpath
    };
  }

  // Fallback: translate segments parsed from saved `item.categoryPath` against category trees
  const allCats = [...(draftCategories || []), ...(budget?.categories || [])];
  const parts = (item.categoryPath || '')
    .split(' > ')
    .map((p) => p.trim())
    .filter(Boolean);

  const rawCat = parts[0] || '';
  const matchedCat = rawCat
    ? allCats.find((c) => c.name?.pl?.trim() === rawCat || c.name?.en?.trim() === rawCat)
    : undefined;
  const catName = matchedCat
    ? getLangText(matchedCat.name, lang)
    : rawCat || (isEn ? 'Other' : isBoth ? 'Inne / Other' : 'Inne');
  const catNum = matchedCat?.number ? String(matchedCat.number) : '';

  const rawSec = parts[1] || '';
  let sectionLabel = rawSec;
  if (/^(przychody|revenue)$/i.test(rawSec)) {
    sectionLabel = revLabel;
  } else if (/^(koszty|expense)$/i.test(rawSec)) {
    sectionLabel = expLabel;
  } else if (!rawSec && item.type) {
    sectionLabel = item.type === 'REVENUE' ? revLabel : expLabel;
  }

  const groupPool = matchedCat ? [matchedCat] : allCats;
  const groupNames = parts.slice(2).map((seg) => {
    const matchedGrp = findGroupByRawName(groupPool, seg);
    return matchedGrp ? getLangText(matchedGrp.name, lang) || seg : seg;
  });
  const groupSubpath = groupNames.join(' > ');
  const fullPath = parts.length > 0 ? [catName, sectionLabel, ...groupNames].filter(Boolean).join(' > ') : '';

  return {
    fullPath,
    catName,
    catNum,
    sectionLabel,
    groupSubpath
  };
}

/**
 * Formats budget status with proper Polish / English translation.
 * DRAFT -> PROJEKT
 * ADOPTED / ACTIVE -> UCHWALONY
 * AMENDED / CHANGED / AMENDING -> ZMIENIONY
 */
export function formatBudgetStatus(status: string | undefined, lang: BudgetExportLanguage = 'pl'): string {
  const s = (status || 'DRAFT').toUpperCase();
  const plMap: Record<string, string> = {
    DRAFT: 'PROJEKT',
    ADOPTED: 'UCHWALONY',
    AMENDED: 'ZMIENIONY',
    ARCHIVED: 'ZARCHIWIZOWANY'
  };
  const enMap: Record<string, string> = {
    DRAFT: 'DRAFT',
    ADOPTED: 'ADOPTED',
    AMENDED: 'AMENDED',
    ARCHIVED: 'ARCHIVED'
  };

  const plText = plMap[s] || s;
  const enText = enMap[s] || s;

  if (lang === 'en') {
    return enText;
  }
  if (lang === 'both') {
    return `${plText} / ${enText}`;
  }
  return plText;
}

/**
 * Formats a date string into the chosen date format (default: DD.MM.YYYY)
 */
export function formatResolutionDate(dateStr?: string, dateFormat: DateFormatOption = DEFAULT_DATE_FORMAT): string {
  if (!dateStr) return '';
  return formatDateOption(dateStr, dateFormat);
}

/**
 * Formats resolution number and date for export and display according to language.
 * Examples:
 * pl: "Uchwała WZD 19/26 z dnia 21.09.2026"
 * en: "NA Resolution 19/26 of 21.09.2026"
 * both: "Uchwała WZD / NA Resolution 19/26 z dnia / of 21.09.2026"
 */
export function formatResolutionString(
  resolutionNumber?: string,
  adoptedDate?: string,
  lang: BudgetExportLanguage = 'pl',
  dateFormat: DateFormatOption = DEFAULT_DATE_FORMAT
): string {
  if (!resolutionNumber) return '';
  const formattedDate = formatResolutionDate(adoptedDate, dateFormat);
  const isEn = lang === 'en';
  const isBoth = lang === 'both';

  const prefix = isEn
    ? 'NA Resolution '
    : isBoth
    ? 'Uchwała WZD / NA Resolution '
    : 'Uchwała WZD ';

  let datePart = '';
  if (formattedDate) {
    if (isEn) {
      datePart = ` of ${formattedDate}`;
    } else if (isBoth) {
      datePart = ` z dnia / of ${formattedDate}`;
    } else {
      datePart = ` z dnia ${formattedDate}`;
    }
  }

  return `${prefix}${resolutionNumber}${datePart}`;
}

function getPrevLineMapKey(code: string, lineType: BudgetLineType): string {
  return `${lineType}:${code.toLowerCase().trim()}`;
}

/**
 * Indexes previous-year budget lines by `<REVENUE|EXPENSE>:<code>` so lines
 * sharing the same code across revenues and expenses do not overwrite each other.
 */
export function buildPrevLinesMap(previousYearBudget?: AnnualBudget | null): Map<string, BudgetLineItem> {
  const prevLinesMap = new Map<string, BudgetLineItem>();
  if (!previousYearBudget) return prevLinesMap;

  const collectSectionLines = (
    items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    sectionType: BudgetLineType
  ): void => {
    for (const it of items || []) {
      if (isBudgetLine(it)) {
        if (it.code) {
          const key = getPrevLineMapKey(it.code, sectionType);
          if (!prevLinesMap.has(key)) {
            prevLinesMap.set(key, it);
          }
        }
      } else if (isBudgetGroup(it)) {
        collectSectionLines(it.items, sectionType);
      }
    }
  };

  if (Array.isArray(previousYearBudget.categories) && previousYearBudget.categories.length > 0) {
    for (const cat of previousYearBudget.categories) {
      collectSectionLines(cat.revenues?.items, 'REVENUE');
      collectSectionLines(cat.expenses?.items, 'EXPENSE');
    }
  } else if (typeof previousYearBudget.getAllLines === 'function') {
    for (const pl of previousYearBudget.getAllLines()) {
      if (pl.code) {
        const key = getPrevLineMapKey(pl.code, pl.type || 'EXPENSE');
        if (!prevLinesMap.has(key)) {
          prevLinesMap.set(key, pl);
        }
      }
    }
  }

  return prevLinesMap;
}

export function findPrevLine(
  prevLinesMap: Map<string, BudgetLineItem>,
  item: BudgetLineItem,
  sectionType: BudgetLineType
): BudgetLineItem | undefined {
  if (!item.code) return undefined;
  return prevLinesMap.get(getPrevLineMapKey(item.code, sectionType));
}

/**
 * Generates CSV content and appropriate filename for the specified budget, export type, and language.
 */
export function generateBudgetCsvContent(
  budget: AnnualBudget,
  type: BudgetExportType,
  asOfDate?: string,
  lang: BudgetExportLanguage = 'pl',
  calculationMode: 'NET' | 'GROSS' = 'NET',
  numberDisplayFormat: 'STANDARD' | 'ACCOUNTING' = 'STANDARD',
  currentBalances?: CurrentBankBalances,
  dateFormat: DateFormatOption = DEFAULT_DATE_FORMAT,
  budgetOrgName?: { en?: string; pl?: string },
  previousYearBudget?: AnnualBudget | null,
  includeOpeningBalance: boolean = true,
  removedPrevYearOverrides?: RemovedPrevYearLineOverride[] | null
): { content: string; filename: string } {
  const yr = budget.year || new Date().getFullYear();
  const rawDateStr = asOfDate || new Date().toISOString().split('T')[0];
  const dateStr = formatDateOption(rawDateStr, dateFormat);
  const delim = ';';
  const lines: string[] = [];

  const formatVar = (val: number | undefined | null) => {
    return formatFinanceAmount(val || 0, numberDisplayFormat, { forceSign: true, locale: isEn ? 'en' : 'pl' });
  };

  const prefix = '\uFEFF'; // UTF-8 BOM for Microsoft Excel

  const isEn = lang === 'en';
  const isBoth = lang === 'both';

  const typeRev = isEn ? 'Revenue' : isBoth ? 'Przychody / Revenue' : 'Przychody';
  const typeExp = isEn ? 'Expense' : isBoth ? 'Koszty / Expense' : 'Koszty';
  const currencyLabel = isEn ? 'Currency: PLN' : isBoth ? 'Waluta / Currency: PLN' : 'Waluta: PLN';

  const isGross = calculationMode === 'GROSS';
  const modeSuffixPl = isGross ? '(kwoty brutto)' : '(kwoty netto)';
  const modeSuffixEn = isGross ? '(gross amounts)' : '(net amounts)';

  const orgPl = budgetOrgName?.pl?.trim() || 'ESN Polska';
  const orgEn = budgetOrgName?.en?.trim() || 'ESN Poland';

  if (type === 'EXECUTION') {
    const docTitle = isEn
      ? `${orgEn.toUpperCase()} BUDGET EXECUTION ${yr} ${modeSuffixEn.toUpperCase()}`
      : isBoth
      ? `WYKONANIE BUDŻETU ${orgPl.toUpperCase()} ${yr} ${modeSuffixPl.toUpperCase()} / ${orgEn.toUpperCase()} BUDGET EXECUTION`
      : `Wykonanie budżetu ${orgPl} ${yr} ${modeSuffixPl}`;
    const dateLabel = isEn ? `Execution date: ${dateStr}` : isBoth ? `Dzień wykonania / Execution date: ${dateStr}` : `Dzień wykonania: ${dateStr}`;
    const statusVal = formatBudgetStatus(budget.status, lang);
    const statusLabel = isEn ? `Budget status: ${statusVal}` : isBoth ? `Status budżetu / Budget status: ${statusVal}` : `Status budżetu: ${statusVal}`;

    lines.push(escapeCsv(docTitle));
    lines.push(escapeCsv(dateLabel));
    lines.push(escapeCsv(statusLabel));
    if (budget.resolutionNumber) {
      lines.push(escapeCsv(formatResolutionString(budget.resolutionNumber, budget.adoptedDate, lang, dateFormat)));
    }
    lines.push(escapeCsv(currencyLabel));
    lines.push('');

    // Headers
    if (isEn) {
      lines.push([
        escapeCsv('Type'),
        escapeCsv('Category'),
        escapeCsv('Group'),
        escapeCsv('No.'),
        escapeCsv('Code'),
        escapeCsv('Line'),
        escapeCsv('Budgeted amount [PLN]'),
        escapeCsv(`Execution as of ${dateStr} [PLN]`),
        escapeCsv('Variance [PLN]'),
        escapeCsv('% Executed'),
        escapeCsv('Description')
      ].join(delim));
    } else if (isBoth) {
      lines.push([
        escapeCsv('Typ / Type'),
        escapeCsv('Kategoria / Category'),
        escapeCsv('Grupa / Group'),
        escapeCsv('Nr / No.'),
        escapeCsv('Kod / Code'),
        escapeCsv('Linia / Line'),
        escapeCsv('Kwota zabudżetowana / Budgeted [PLN]'),
        escapeCsv(`Wykonanie na dzień ${dateStr} / Actual [PLN]`),
        escapeCsv('Odchylenie / Variance [PLN]'),
        escapeCsv('% Wykonania / % Executed'),
        escapeCsv('Opis / Description')
      ].join(delim));
    } else {
      lines.push([
        escapeCsv('Typ'),
        escapeCsv('Kategoria'),
        escapeCsv('Grupa'),
        escapeCsv('Nr'),
        escapeCsv('Kod'),
        escapeCsv('Linia'),
        escapeCsv('Kwota zabudżetowana [PLN]'),
        escapeCsv(`Wykonanie na dzień ${dateStr} [PLN]`),
        escapeCsv('Odchylenie [PLN]'),
        escapeCsv('% Wykonania'),
        escapeCsv('Opis')
      ].join(delim));
    }

    const categories = budget.categories || [];
    const processItems = (items: (DynamicBudgetGroup | BudgetLineItem)[], catNum: number, catName: string, secType: string, groupPath: string, prefix: string) => {
      for (let idx = 0; idx < (items || []).length; idx++) {
        const it = items[idx];
        const nodeNum = `${prefix}.${idx + 1}`;
        if (isBudgetLine(it)) {
          const budgeted = it.plannedAmount ?? it.budgetedAmount ?? 0;
          const actual = it.actualAmount || 0;
          const variance = it.variance ?? (actual - budgeted);
          const percent = budgeted !== 0 ? ((actual / budgeted) * 100).toFixed(1).replace('.', ',') + '%' : '0,0%';

          lines.push([
            escapeCsv(secType),
            escapeCsv(`${catNum} ${catName}`),
            escapeCsv(groupPath),
            escapeCsv(nodeNum),
            escapeCsv(it.code || ''),
            escapeCsv(getLangText(it.name, lang)),
            formatNumber(budgeted),
            formatNumber(actual),
            formatVar(variance),
            percent,
            escapeCsv(getLangText(it.description, lang))
          ].join(delim));
        } else if (isBudgetGroup(it)) {
          const grpLabel = `${nodeNum} ${getLangText(it.name, lang)}`;
          const currentPath = groupPath ? `${groupPath} > ${grpLabel}` : grpLabel;
          processItems(it.items || [], catNum, catName, secType, currentPath, nodeNum);
        }
      }
    };

    for (let cIdx = 0; cIdx < categories.length; cIdx++) {
      const cat = categories[cIdx];
      const catNum = cat.number || (cIdx + 1);
      const catName = getLangText(cat.name, lang);

      if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items)) {
        processItems(cat.revenues.items, catNum, catName, typeRev, '', `${catNum}.A`);
      }
      if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items)) {
        processItems(cat.expenses.items, catNum, catName, typeExp, '', `${catNum}.B`);
      }

      // Category Net Result row
      const catNetPlan = cat.plannedNetResult ?? ((cat.totalPlannedRevenue || 0) - (cat.totalPlannedExpense || 0));
      const catNetAct = cat.actualNetResult ?? ((cat.totalActualRevenue || 0) - (cat.totalActualExpense || 0));
      const catNetVar = catNetAct - catNetPlan;
      const catNetPct = catNetPlan !== 0 ? ((catNetAct / catNetPlan) * 100).toFixed(1).replace('.', ',') + '%' : '—';

      const sumLabel = isEn ? `RESULT: ${catNum} ${catName}` : isBoth ? `WYNIK / RESULT: ${catNum} ${catName}` : `WYNIK: ${catNum} ${catName}`;
      lines.push([
        escapeCsv(sumLabel),
        escapeCsv(`${catNum} ${catName}`),
        escapeCsv(''),
        escapeCsv(''),
        escapeCsv(''),
        escapeCsv(''),
        formatNumber(catNetPlan),
        formatNumber(catNetAct),
        formatVar(catNetVar),
        catNetPct,
        escapeCsv(getLangText(cat.categoryResultExplanation, lang))
      ].join(delim));
    }

    // Grand Totals
    lines.push('');
    const summaryTitle = isEn ? 'FINANCIAL SUMMARY' : isBoth ? 'PODSUMOWANIE FINANSOWE / FINANCIAL SUMMARY' : 'PODSUMOWANIE FINANSOWE';
    const totalRevLabel = isEn ? 'Total Revenue' : isBoth ? 'Łączne przychody / Total Revenue' : 'Łączne przychody';
    const totalExpLabel = isEn ? 'Total Expense' : isBoth ? 'Łączne koszty / Total Expense' : 'Łączne koszty';
    const netResultLabel = isEn
      ? (isGross ? 'Gross Financial Result (Revenue - Expense)' : 'Net Financial Result (Revenue - Expense)')
      : isBoth
      ? (isGross ? 'Wynik finansowy brutto / Gross Result' : 'Wynik finansowy netto / Net Result')
      : (isGross ? 'Wynik finansowy brutto (Przychody - Koszty)' : 'Wynik finansowy netto (Przychody - Koszty)');

    lines.push(escapeCsv(summaryTitle));
    lines.push([
      escapeCsv(totalRevLabel),
      '', '', '', '', '',
      formatNumber(budget.totalBudgetedRevenue || 0),
      formatNumber(budget.totalActualRevenue || 0),
      formatVar((budget.totalActualRevenue || 0) - (budget.totalBudgetedRevenue || 0)),
      (budget.totalBudgetedRevenue ? (((budget.totalActualRevenue || 0) / budget.totalBudgetedRevenue) * 100).toFixed(1).replace('.', ',') + '%' : '0,0%'),
      ''
    ].join(delim));

    lines.push([
      escapeCsv(totalExpLabel),
      '', '', '', '', '',
      formatNumber(budget.totalBudgetedExpense || 0),
      formatNumber(budget.totalActualExpense || 0),
      formatNumber((budget.totalActualExpense || 0) - (budget.totalBudgetedExpense || 0)),
      (budget.totalBudgetedExpense ? (((budget.totalActualExpense || 0) / budget.totalBudgetedExpense) * 100).toFixed(1).replace('.', ',') + '%' : '0,0%'),
      ''
    ].join(delim));

    lines.push([
      escapeCsv(netResultLabel),
      '', '', '', '', '',
      formatNumber(budget.budgetedNetResult || 0),
      formatNumber(budget.actualNetResult || 0),
      formatNumber((budget.actualNetResult || 0) - (budget.budgetedNetResult || 0)),
      (budget.budgetedNetResult ? (((budget.actualNetResult || 0) / budget.budgetedNetResult) * 100).toFixed(1).replace('.', ',') + '%' : '—'),
      ''
    ].join(delim));

    // Opening balance & current balances
    if (includeOpeningBalance && budget.openingBalances) {
      const actualCurrent = currentBalances || computeCurrentBankBalances(budget);
      lines.push('');
      const obTitle = isEn ? 'OPENING BALANCE' : isBoth ? 'BILANS OTWARCIA / OPENING BALANCE' : 'BILANS OTWARCIA';
      const cbColHeader = isEn ? `As of ${dateStr}` : isBoth ? `Stan na ${dateStr} / As of ${dateStr}` : `Stan na ${dateStr}`;
      const obColHeader = isEn ? 'Opening balance' : isBoth ? 'Bilans otwarcia / Opening' : 'Bilans otwarcia';
      lines.push([escapeCsv(obTitle), '', '', '', '', '', escapeCsv(obColHeader), escapeCsv(cbColHeader), '', '', ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN'), '', '', '', '', '', formatNumber(budget.openingBalances.bankPln || 0), formatNumber(actualCurrent.bankPln || 0), '', '', ''].join(delim));
      const obEurDetails = budget.openingBalances.bankEurStartingBalance
        ? `${formatLocaleNumber(budget.openingBalances.bankEurStartingBalance, 'pl', 2, 2)} EUR (${isEn ? 'rate' : 'kurs'} NBP: ${formatLocaleNumber(budget.openingBalances.eurExchangeRate, 'pl', 4, 4)}${budget.openingBalances.eurExchangeDate ? (isEn ? ' as of ' : ' z dn. ') + formatDateOption(budget.openingBalances.eurExchangeDate, dateFormat) : ''})`
        : '';
      const cbEurDetails = (actualCurrent.bankEur !== undefined && actualCurrent.bankEur !== null)
        ? `${formatLocaleNumber(actualCurrent.bankEur, 'pl', 2, 2)} EUR (${isEn ? 'rate' : 'kurs'} NBP: ${formatLocaleNumber(actualCurrent.eurExchangeRate, 'pl', 4, 4)}${actualCurrent.eurExchangeDate ? (isEn ? ' as of ' : ' z dn. ') + formatDateOption(actualCurrent.eurExchangeDate, dateFormat) : ''})`
        : '';
      const eurNotes = [
        obEurDetails ? `${isEn ? 'Opening balance' : 'Bilans otwarcia'}: ${obEurDetails}` : '',
        cbEurDetails ? `${isEn ? 'As of ' + dateStr : 'Stan na ' + dateStr}: ${cbEurDetails}` : ''
      ].filter(Boolean).join(' | ');

      lines.push([
        escapeCsv(isEn ? 'Bank account EUR (in PLN)' : 'Stan konta bankowego EUR (w PLN)'),
        '', '', '', '', '',
        formatNumber(budget.openingBalances.bankEurInPln || 0),
        formatNumber(actualCurrent.bankEurInPln || 0),
        '', '',
        escapeCsv(eurNotes)
      ].join(delim));
      lines.push([escapeCsv(isEn ? 'Term deposits' : 'Lokaty terminowe'), '', '', '', '', '', formatNumber(budget.openingBalances.termDepositsStartingBalance || 0), formatNumber(actualCurrent.termDepositsPln || 0), '', '', ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Total funds' : isBoth ? 'Łączne środki / Total funds' : 'Łączne środki'), '', '', '', '', '', formatNumber(budget.openingBalances.totalOpeningBalance || 0), formatNumber(actualCurrent.totalFunds || 0), '', '', ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Section sub-account reserves' : 'Środki zarezerwowane na subkonta sekcji'), '', '', '', '', '', formatNumber(actualCurrent.sectionReservesOpeningPln ?? budget.openingBalances.sectionReservesStartingBalance ?? 0), formatNumber(actualCurrent.sectionReservesPln ?? 0), '', '', escapeCsv(isEn ? 'Included in bank account balance' : 'Ujęte w stanie konta bankowego')].join(delim));
    } else if (!includeOpeningBalance && (currentBalances || budget.openingBalances)) {
      const actualCurrent = currentBalances || computeCurrentBankBalances(budget);
      lines.push('');
      const cbColHeader = isEn ? `As of ${dateStr}` : isBoth ? `Stan na ${dateStr} / As of ${dateStr}` : `Stan na ${dateStr}`;
      lines.push([escapeCsv(cbColHeader), '', '', '', '', '', escapeCsv(cbColHeader), '', '', '', ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN'), '', '', '', '', '', formatNumber(actualCurrent.bankPln || 0), '', '', '', ''].join(delim));
      const cbEurDetails = (actualCurrent.bankEur !== undefined && actualCurrent.bankEur !== null)
        ? `${formatLocaleNumber(actualCurrent.bankEur, 'pl', 2, 2)} EUR (${isEn ? 'rate' : 'kurs'} NBP: ${formatLocaleNumber(actualCurrent.eurExchangeRate, 'pl', 4, 4)}${actualCurrent.eurExchangeDate ? (isEn ? ' as of ' : ' z dn. ') + formatDateOption(actualCurrent.eurExchangeDate, dateFormat) : ''})`
        : '';
      lines.push([
        escapeCsv(isEn ? 'Bank account EUR (in PLN)' : 'Stan konta bankowego EUR (w PLN)'),
        '', '', '', '', '',
        formatNumber(actualCurrent.bankEurInPln || 0),
        '', '', '',
        escapeCsv(cbEurDetails)
      ].join(delim));
      lines.push([escapeCsv(isEn ? 'Term deposits' : 'Lokaty terminowe'), '', '', '', '', '', formatNumber(actualCurrent.termDepositsPln || 0), '', '', '', ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Total Current Cash Assets' : 'Łączny obecny stan środków'), '', '', '', '', '', formatNumber(actualCurrent.totalFunds || 0), '', '', '', ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Section sub-account reserves' : 'Środki zarezerwowane na subkonta sekcji'), '', '', '', '', '', formatNumber(actualCurrent.sectionReservesPln ?? 0), '', '', '', escapeCsv(isEn ? 'Included in bank account balance' : 'Ujęte w stanie konta bankowego')].join(delim));
    }

    const filename = isEn ? `budget_execution_${yr}_${rawDateStr}.csv` : `budzet_wykonanie_${yr}_${rawDateStr}.csv`;
    return {
      content: prefix + lines.join('\r\n'),
      filename
    };

  } else {
    // 2. PLAN BUDŻETU (BEZ DANYCH WYKONANIA)
    const hasPrevComp = !!previousYearBudget;
    const prevYr = previousYearBudget?.year || (yr - 1);

    const prevLinesMap = hasPrevComp ? buildPrevLinesMap(previousYearBudget) : new Map<string, BudgetLineItem>();
    const prevDiff = hasPrevComp
      ? computePrevYearRemovedDiff(
          budget.categories,
          previousYearBudget,
          removedPrevYearOverrides ?? budget.draftRemovedPrevYearLines
        )
      : null;
    const removedBadgeText = isEn ? 'REMOVED' : isBoth ? 'USUNIĘTO / REMOVED' : 'USUNIĘTO';

    const docTitle = isEn
      ? `${orgEn.toUpperCase()} BUDGET ${yr} ${modeSuffixEn.toUpperCase()}${hasPrevComp ? ` (VS ${prevYr})` : ''}`
      : isBoth
      ? `BUDŻET ${orgPl.toUpperCase()} ${yr} ${modeSuffixPl.toUpperCase()}${hasPrevComp ? ` (VS ${prevYr})` : ''} / ${orgEn.toUpperCase()} BUDGET`
      : `Budżet ${orgPl} ${yr} ${modeSuffixPl}${hasPrevComp ? ` (porównanie z ${prevYr})` : ''}`;

    lines.push(escapeCsv(docTitle));
    const statusVal = formatBudgetStatus(budget.status, lang);
    lines.push(escapeCsv(isEn ? `Status: ${statusVal}` : isBoth ? `Status: ${statusVal}` : `Status: ${statusVal}`));
    if (budget.resolutionNumber) {
      lines.push(escapeCsv(formatResolutionString(budget.resolutionNumber, budget.adoptedDate, lang, dateFormat)));
    }
    if (hasPrevComp) {
      lines.push(escapeCsv(isEn ? `Comparison baseline: ${prevYr} budget plan` : `Baza porównawcza: plan budżetu ${prevYr}`));
    }
    lines.push(escapeCsv(currencyLabel));
    lines.push('');

    if (hasPrevComp) {
      const colPrevHeader = isEn ? `Budget ${prevYr} [PLN]` : isBoth ? `Budżet ${prevYr} / Budget ${prevYr} [PLN]` : `Budżet ${prevYr} [PLN]`;
      const colCurrHeader = isEn ? `Budget ${yr} [PLN]` : isBoth ? `Budżet ${yr} / Budget ${yr} [PLN]` : `Budżet ${yr} [PLN]`;
      const colDiffHeader = isEn ? 'Difference (Delta) [PLN]' : isBoth ? 'Różnica / Diff [PLN]' : 'Różnica (Delta) [PLN]';
      const colPctHeader = isEn ? 'Change %' : isBoth ? 'Zmiana % / Change %' : 'Zmiana %';

      lines.push([
        escapeCsv(isEn ? 'Type' : isBoth ? 'Typ / Type' : 'Typ'),
        escapeCsv(isEn ? 'Category' : isBoth ? 'Kategoria / Category' : 'Kategoria'),
        escapeCsv(isEn ? 'Group' : isBoth ? 'Grupa / Group' : 'Grupa'),
        escapeCsv(isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr'),
        escapeCsv(isEn ? 'Code' : isBoth ? 'Kod / Code' : 'Kod'),
        escapeCsv(isEn ? 'Line' : isBoth ? 'Linia / Line' : 'Linia'),
        escapeCsv(colPrevHeader),
        escapeCsv(colCurrHeader),
        escapeCsv(colDiffHeader),
        escapeCsv(colPctHeader),
        escapeCsv(isEn ? 'Description' : isBoth ? 'Opis / Description' : 'Opis')
      ].join(delim));
    } else {
      if (isEn) {
        lines.push([
          escapeCsv('Type'),
          escapeCsv('Category'),
          escapeCsv('Group'),
          escapeCsv('No.'),
          escapeCsv('Code'),
          escapeCsv('Line'),
          escapeCsv('Budgeted amount [PLN]'),
          escapeCsv('Description')
        ].join(delim));
      } else if (isBoth) {
        lines.push([
          escapeCsv('Typ / Type'),
          escapeCsv('Kategoria / Category'),
          escapeCsv('Grupa / Group'),
          escapeCsv('Nr / No.'),
          escapeCsv('Kod / Code'),
          escapeCsv('Linia / Line'),
          escapeCsv('Kwota zabudżetowana / Budgeted [PLN]'),
          escapeCsv('Opis / Description')
        ].join(delim));
      } else {
        lines.push([
          escapeCsv('Typ'),
          escapeCsv('Kategoria'),
          escapeCsv('Grupa'),
          escapeCsv('Nr'),
          escapeCsv('Kod'),
          escapeCsv('Linia'),
          escapeCsv('Kwota zabudżetowana [PLN]'),
          escapeCsv('Opis')
        ].join(delim));
      }
    }

    const emitRemovedCsvLine = (
      entry: DraftRemovedPrevYearLine,
      secType: string,
      catLabel: string,
      groupPath: string,
      nodeNum: string
    ) => {
      const pctStr = entry.pct !== null ? `${entry.pct.toFixed(1).replace('.', ',')}%` : '-100,0%';
      const lineTitle = `${getLangText(entry.prevLine.name, lang)} (${removedBadgeText})`;
      lines.push([
        escapeCsv(secType),
        escapeCsv(catLabel),
        escapeCsv(groupPath),
        escapeCsv(nodeNum),
        escapeCsv(entry.prevLine.code || ''),
        escapeCsv(lineTitle),
        formatNumber(entry.prevPlanned),
        formatNumber(0),
        formatVar(entry.diff),
        escapeCsv(pctStr),
        escapeCsv(getLangText(entry.displayLine.description, lang))
      ].join(delim));
    };

    const emitRemovedCsvGroup = (
      vGrp: DraftRemovedPrevYearGroup,
      secType: string,
      catLabel: string,
      groupPath: string,
      prefixNum: string
    ) => {
      const grpLabel = `${prefixNum} ${getLangText(vGrp.name, lang)} (${removedBadgeText})`;
      const currentPath = groupPath ? `${groupPath} > ${grpLabel}` : grpLabel;
      for (let i = 0; i < vGrp.removedLines.length; i++) {
        emitRemovedCsvLine(
          vGrp.removedLines[i],
          secType,
          catLabel,
          currentPath,
          vGrp.removedLines[i].prevLine.number || `${prefixNum}.${i + 1}`
        );
      }
      for (let j = 0; j < vGrp.removedSubgroups.length; j++) {
        const sub = vGrp.removedSubgroups[j];
        emitRemovedCsvGroup(sub, secType, catLabel, currentPath, sub.number || `${prefixNum}.${vGrp.removedLines.length + j + 1}`);
      }
    };

    const processPlanItems = (
      items: (DynamicBudgetGroup | BudgetLineItem)[],
      catNum: number,
      catName: string,
      secType: string,
      groupPath: string,
      prefix: string,
      lineType: BudgetLineType,
      container?: CategorySection | DynamicBudgetGroup
    ) => {
      for (let idx = 0; idx < (items || []).length; idx++) {
        const it = items[idx];
        const nodeNum = `${prefix}.${idx + 1}`;
        if (isBudgetLine(it)) {
          const currAmount = it.plannedAmount ?? it.budgetedAmount ?? 0;
          if (hasPrevComp) {
            const prevLine = findPrevLine(prevLinesMap, it, lineType);
            const hasPrev = !!prevLine;
            const prevAmount = hasPrev ? (prevLine.plannedAmount ?? prevLine.budgetedAmount ?? 0) : 0;
            const diff = hasPrev ? (currAmount - prevAmount) : currAmount;
            const pctStr = hasPrev
              ? (prevAmount !== 0 ? (((currAmount - prevAmount) / Math.abs(prevAmount)) * 100).toFixed(1).replace('.', ',') + '%' : (diff === 0 ? '0,0%' : (diff > 0 ? '+100%' : '-100%')))
              : (isEn ? 'NEW' : 'NOWA');

            lines.push([
              escapeCsv(secType),
              escapeCsv(`${catNum} ${catName}`),
              escapeCsv(groupPath),
              escapeCsv(nodeNum),
              escapeCsv(it.code || ''),
              escapeCsv(getLangText(it.name, lang)),
              hasPrev ? formatNumber(prevAmount) : '',
              formatNumber(currAmount),
              formatVar(diff),
              escapeCsv(pctStr),
              escapeCsv(getLangText(it.description, lang))
            ].join(delim));
          } else {
            lines.push([
              escapeCsv(secType),
              escapeCsv(`${catNum} ${catName}`),
              escapeCsv(groupPath),
              escapeCsv(nodeNum),
              escapeCsv(it.code || ''),
              escapeCsv(getLangText(it.name, lang)),
              formatNumber(currAmount),
              escapeCsv(getLangText(it.description, lang))
            ].join(delim));
          }
        } else if (isBudgetGroup(it)) {
          const grpLabel = `${nodeNum} ${getLangText(it.name, lang)}`;
          const currentPath = groupPath ? `${groupPath} > ${grpLabel}` : grpLabel;
          processPlanItems(it.items || [], catNum, catName, secType, currentPath, nodeNum, lineType, it);
        }
      }

      if (hasPrevComp && prevDiff && container) {
        const directRemoved = prevDiff.removedDirectLinesByContainer.get(container) || [];
        for (const rLine of directRemoved) {
          emitRemovedCsvLine(rLine, secType, `${catNum} ${catName}`, groupPath, rLine.prevLine.number || '—');
        }
        const removedGroups = prevDiff.removedSubgroupsByContainer.get(container) || [];
        for (const rGrp of removedGroups) {
          emitRemovedCsvGroup(rGrp, secType, `${catNum} ${catName}`, groupPath, rGrp.number || '—');
        }
      }
    };

    const calcPrevPlanSum = (items: (DynamicBudgetGroup | BudgetLineItem)[], lineType: BudgetLineType, container?: CategorySection | DynamicBudgetGroup): number => {
      if (!hasPrevComp) return 0;
      let sum = 0;
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          const prevLine = findPrevLine(prevLinesMap, it, lineType);
          if (prevLine) sum += (prevLine.plannedAmount ?? prevLine.budgetedAmount ?? 0);
        } else if (isBudgetGroup(it)) {
          sum += calcPrevPlanSum(it.items || [], lineType, it);
        }
      }
      if (prevDiff && container) {
        sum += prevDiff.directExtraMetricsByContainer.get(container)?.prevPlanned || 0;
      }
      return sum;
    };

    for (let cIdx = 0; cIdx < (budget.categories || []).length; cIdx++) {
      const cat = budget.categories[cIdx];
      const catNum = cat.number || (cIdx + 1);
      const catName = getLangText(cat.name, lang);
      let catPrevRevSum = 0;
      let catPrevExpSum = 0;

      if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items)) {
        processPlanItems(cat.revenues.items, catNum, catName, typeRev, '', `${catNum}.A`, 'REVENUE', cat.revenues);
        if (hasPrevComp) {
          catPrevRevSum = calcPrevPlanSum(cat.revenues.items, 'REVENUE', cat.revenues);
        }
      }
      if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items)) {
        processPlanItems(cat.expenses.items, catNum, catName, typeExp, '', `${catNum}.B`, 'EXPENSE', cat.expenses);
        if (hasPrevComp) {
          catPrevExpSum = calcPrevPlanSum(cat.expenses.items, 'EXPENSE', cat.expenses);
        }
      }

      // Subtotal per category
      const catNetPlan = cat.plannedNetResult ?? ((cat.totalPlannedRevenue || 0) - (cat.totalPlannedExpense || 0));
      const sumLabel = isEn ? `RESULT: ${catNum} ${catName}` : isBoth ? `WYNIK / RESULT: ${catNum} ${catName}` : `WYNIK: ${catNum} ${catName}`;
      if (hasPrevComp) {
        const catPrevNet = catPrevRevSum - catPrevExpSum;
        const catNetDiff = catNetPlan - catPrevNet;
        const catNetPct = catPrevNet !== 0 ? (((catNetPlan - catPrevNet) / Math.abs(catPrevNet)) * 100).toFixed(1).replace('.', ',') + '%' : '—';
        lines.push([
          escapeCsv(sumLabel),
          escapeCsv(`${catNum} ${catName}`),
          '', '', '', '',
          formatNumber(catPrevNet),
          formatNumber(catNetPlan),
          formatVar(catNetDiff),
          escapeCsv(catNetPct),
          escapeCsv(getLangText(cat.categoryResultExplanation, lang))
        ].join(delim));
      } else {
        lines.push([
          escapeCsv(sumLabel),
          escapeCsv(`${catNum} ${catName}`),
          '', '', '', '',
          formatNumber(catNetPlan),
          escapeCsv(getLangText(cat.categoryResultExplanation, lang))
        ].join(delim));
      }
    }

    if (hasPrevComp && prevDiff && prevDiff.removedCategories.length > 0) {
      for (const vCat of prevDiff.removedCategories) {
        const catLabel = `${vCat.number || '—'} ${getLangText(vCat.name, lang)} (${removedBadgeText})`;
        const emitVirtualSec = (vSec: DraftRemovedPrevYearSection | undefined, secLabel: string) => {
          if (!vSec) return;
          for (const rl of vSec.directRemovedLines) {
            emitRemovedCsvLine(rl, secLabel, catLabel, '', rl.prevLine.number || '—');
          }
          for (const rg of vSec.removedGroups) {
            emitRemovedCsvGroup(rg, secLabel, catLabel, '', rg.number || '—');
          }
        };
        emitVirtualSec(vCat.revenues, typeRev);
        emitVirtualSec(vCat.expenses, typeExp);
        const sumLabel = isEn ? `RESULT: ${catLabel}` : isBoth ? `WYNIK / RESULT: ${catLabel}` : `WYNIK: ${catLabel}`;
        const pctStr = vCat.pct !== null ? `${vCat.pct.toFixed(1).replace('.', ',')}%` : '—';
        lines.push([
          escapeCsv(sumLabel),
          escapeCsv(catLabel),
          '', '', '', '',
          formatNumber(vCat.prevPlannedNet),
          formatNumber(0),
          formatVar(vCat.diff),
          escapeCsv(pctStr),
          ''
        ].join(delim));
      }
    }

    // Grand totals
    lines.push('');
    const summaryTitle = isEn ? 'BUDGET PLAN SUMMARY' : isBoth ? 'PODSUMOWANIE PLANU BUDŻETU / BUDGET PLAN SUMMARY' : 'PODSUMOWANIE PLANU BUDŻETU';
    const totalRevLabel = isEn ? 'Total Planned Revenue' : isBoth ? 'Zaplanowane przychody / Planned Revenue' : 'Zaplanowane przychody';
    const totalExpLabel = isEn ? 'Total Planned Expense' : isBoth ? 'Zaplanowane koszty / Planned Expense' : 'Zaplanowane koszty';
    const netResultLabel = isEn
      ? 'Planned Net Result (Revenue - Expense)'
      : isBoth
      ? 'Planowany wynik netto / Planned Net Result'
      : 'Planowany wynik netto (Przychody - Koszty)';

    lines.push(escapeCsv(summaryTitle));
    if (hasPrevComp) {
      const prevRev = previousYearBudget?.totalBudgetedRevenue || 0;
      const currRev = budget.totalBudgetedRevenue || 0;
      const diffRev = currRev - prevRev;
      const pctRev = prevRev !== 0 ? (((currRev - prevRev) / Math.abs(prevRev)) * 100).toFixed(1).replace('.', ',') + '%' : '—';

      const prevExp = previousYearBudget?.totalBudgetedExpense || 0;
      const currExp = budget.totalBudgetedExpense || 0;
      const diffExp = currExp - prevExp;
      const pctExp = prevExp !== 0 ? (((currExp - prevExp) / Math.abs(prevExp)) * 100).toFixed(1).replace('.', ',') + '%' : '—';

      const prevNet = previousYearBudget?.budgetedNetResult || 0;
      const currNet = budget.budgetedNetResult || 0;
      const diffNet = currNet - prevNet;

      lines.push([
        escapeCsv(totalRevLabel),
        '', '', '', '', '',
        formatNumber(prevRev),
        formatNumber(currRev),
        formatVar(diffRev),
        escapeCsv(pctRev),
        ''
      ].join(delim));

      lines.push([
        escapeCsv(totalExpLabel),
        '', '', '', '', '',
        formatNumber(prevExp),
        formatNumber(currExp),
        formatVar(diffExp),
        escapeCsv(pctExp),
        ''
      ].join(delim));

      lines.push([
        escapeCsv(netResultLabel),
        '', '', '', '', '',
        formatNumber(prevNet),
        formatNumber(currNet),
        formatVar(diffNet),
        '—',
        ''
      ].join(delim));
    } else {
      lines.push([
        escapeCsv(totalRevLabel),
        '', '', '', '', '',
        formatNumber(budget.totalBudgetedRevenue || 0),
        ''
      ].join(delim));

      lines.push([
        escapeCsv(totalExpLabel),
        '', '', '', '', '',
        formatNumber(budget.totalBudgetedExpense || 0),
        ''
      ].join(delim));

      lines.push([
        escapeCsv(netResultLabel),
        '', '', '', '', '',
        formatNumber(budget.budgetedNetResult || 0),
        ''
      ].join(delim));
    }

    if (includeOpeningBalance && budget.openingBalances) {
      lines.push('');
      const obTitle = isEn ? 'OPENING BALANCE' : isBoth ? 'BILANS OTWARCIA / OPENING BALANCE' : 'BILANS OTWARCIA';
      const obColHeader = isEn ? 'Opening balance' : isBoth ? 'Bilans otwarcia / Opening' : 'Bilans otwarcia';
      lines.push([escapeCsv(obTitle), '', '', '', '', '', escapeCsv(obColHeader), ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN'), '', '', '', '', '', formatNumber(budget.openingBalances.bankPln || 0), ''].join(delim));
      const obEurDetails = budget.openingBalances.bankEurStartingBalance
        ? `${formatLocaleNumber(budget.openingBalances.bankEurStartingBalance, 'pl', 2, 2)} EUR (${isEn ? 'rate' : 'kurs'} NBP: ${formatLocaleNumber(budget.openingBalances.eurExchangeRate, 'pl', 4, 4)}${budget.openingBalances.eurExchangeDate ? (isEn ? ' as of ' : ' z dn. ') + formatDateOption(budget.openingBalances.eurExchangeDate, dateFormat) : ''})`
        : '';
      lines.push([
        escapeCsv(isEn ? 'Bank account EUR (in PLN)' : 'Stan konta bankowego EUR (w PLN)'),
        '', '', '', '', '',
        formatNumber(budget.openingBalances.bankEurInPln || 0),
        escapeCsv(obEurDetails)
      ].join(delim));
      lines.push([escapeCsv(isEn ? 'Term deposits' : 'Lokaty terminowe'), '', '', '', '', '', formatNumber(budget.openingBalances.termDepositsStartingBalance || 0), ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Total Opening Balance' : isBoth ? 'Łączny bilans otwarcia / Total Opening Balance' : 'Łączny bilans otwarcia'), '', '', '', '', '', formatNumber(budget.openingBalances.totalOpeningBalance || 0), ''].join(delim));
      lines.push([escapeCsv(isEn ? 'Section sub-account reserves' : 'Środki zarezerwowane na subkonta sekcji'), '', '', '', '', '', formatNumber(currentBalances?.sectionReservesOpeningPln ?? budget.openingBalances.sectionReservesStartingBalance ?? 0), escapeCsv(isEn ? 'Included in bank account balance' : 'Ujęte w stanie konta bankowego')].join(delim));
    }

    const filename = isEn ? `budget_plan_${yr}.csv` : `budzet_plan_${yr}.csv`;
    return {
      content: prefix + lines.join('\r\n'),
      filename
    };
  }
}

/**
 * Triggers a direct browser file download for a generated CSV string.
 */
export function downloadCsvFile(content: string, filename: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Generates an official, printable HTML report with @media print styling.
 */
export function generateBudgetHtmlReport(
  budget: AnnualBudget,
  type: BudgetExportType,
  asOfDate?: string,
  lang: BudgetExportLanguage = 'pl',
  logoUrl?: string,
  calculationMode: 'NET' | 'GROSS' = 'NET',
  numberDisplayFormat: 'STANDARD' | 'ACCOUNTING' = 'STANDARD',
  currentBalances?: CurrentBankBalances,
  dateFormat: DateFormatOption = DEFAULT_DATE_FORMAT,
  budgetOrgName?: { en?: string; pl?: string },
  previousYearBudget?: AnnualBudget | null,
  includeOpeningBalance: boolean = true,
  removedPrevYearOverrides?: RemovedPrevYearLineOverride[] | null,
  options?: {
    includeUnbudgetedCashFlows?: boolean;
    unbudgetedCashFlows?: UnbudgetedCashFlowsSummary;
  }
): string {
  const yr = budget.year || new Date().getFullYear();
  const rawDateStr = asOfDate || new Date().toISOString().split('T')[0];
  const dateStr = formatDateOption(rawDateStr, dateFormat);

  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const isExecution = (type === 'EXECUTION');
  const statusFormatted = formatBudgetStatus(budget.status, lang);

  let title = '';
  let subtitle = '';

  const isGross = calculationMode === 'GROSS';
  const modeSuffixPl = isGross ? '(kwoty brutto)' : '(kwoty netto)';
  const modeSuffixEn = isGross ? '(gross amounts)' : '(net amounts)';

  const orgPl = budgetOrgName?.pl?.trim() || 'ESN Polska';
  const orgEn = budgetOrgName?.en?.trim() || 'ESN Poland';

  if (isExecution) {
    title = isEn
      ? `${orgEn} Budget Execution ${yr} ${modeSuffixEn}`
      : isBoth
      ? `Wykonanie budżetu ${orgPl} ${yr} ${modeSuffixPl} / ${orgEn} Budget Execution ${yr} ${modeSuffixEn}`
      : `Wykonanie budżetu ${orgPl} ${yr} ${modeSuffixPl}`;

    const dateLabel = isEn ? `Execution date: <strong>${dateStr}</strong>` : isBoth ? `Dzień wykonania / Execution date: <strong>${dateStr}</strong>` : `Dzień wykonania: <strong>${dateStr}</strong>`;
    const resString = budget.resolutionNumber ? ` | ${formatResolutionString(budget.resolutionNumber, budget.adoptedDate, lang, dateFormat)}` : '';
    subtitle = `${dateLabel} | Status: <strong>${statusFormatted}</strong>${resString}`;
  } else {
    const hasPrevComp = !!previousYearBudget;
    const prevYr = previousYearBudget?.year || (yr - 1);

    title = isEn
      ? `${orgEn} Budget ${yr} ${modeSuffixEn}${hasPrevComp ? ` (vs ${prevYr})` : ''}`
      : isBoth
      ? `Budżet ${orgPl} ${yr} ${modeSuffixPl}${hasPrevComp ? ` (vs ${prevYr})` : ''} / ${orgEn} Budget ${yr} ${modeSuffixEn}`
      : `Budżet ${orgPl} ${yr} ${modeSuffixPl}${hasPrevComp ? ` (porównanie z ${prevYr})` : ''}`;

    const resString = budget.resolutionNumber ? ` | ${formatResolutionString(budget.resolutionNumber, budget.adoptedDate, lang, dateFormat)}` : '';
    const compNote = hasPrevComp
      ? (isEn ? ` | Baseline: ${prevYr} budget plan` : ` | Baza porównawcza: plan ${prevYr}`)
      : '';
    subtitle = `Status: <strong>${statusFormatted}</strong>${resString}${compNote}`;
  }

  const formatPln = (num: number | undefined | null) => {
    if (numberDisplayFormat === 'ACCOUNTING' && (num || 0) < 0) {
      return formatFinanceAmount(num || 0, 'ACCOUNTING', {
        currency: 'PLN',
        locale: isEn ? 'en' : 'pl'
      });
    }
    return (num || 0).toLocaleString(isEn ? 'en-US' : 'pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' PLN';
  };

  const formatEur = (num: number | undefined | null) => {
    if (numberDisplayFormat === 'ACCOUNTING' && (num || 0) < 0) {
      return formatFinanceAmount(num || 0, 'ACCOUNTING', {
        currency: 'EUR',
        locale: isEn ? 'en' : 'pl'
      });
    }
    return (num || 0).toLocaleString(isEn ? 'en-US' : 'pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' EUR';
  };

  const formatPlnWithSign = (num: number | undefined | null) => {
    return formatFinanceAmount(num || 0, numberDisplayFormat, {
      currency: 'PLN',
      forceSign: true,
      locale: isEn ? 'en' : 'pl'
    });
  };

  const categories = budget.categories || [];
  const typeRev = isEn ? 'REVENUES' : isBoth ? 'PRZYCHODY / REVENUES' : 'PRZYCHODY';
  const typeExp = isEn ? 'EXPENSES' : isBoth ? 'KOSZTY / EXPENSES' : 'KOSZTY';

  const actualCurrent = currentBalances || computeCurrentBankBalances(budget);

  const totalBudRev = budget.totalBudgetedRevenue || 0;
  const totalActRev = budget.totalActualRevenue || 0;
  const revVar = totalActRev - totalBudRev;
  const revPctNum = totalBudRev !== 0 ? (totalActRev / totalBudRev) * 100 : 0;
  const revPct = totalBudRev !== 0 ? revPctNum.toFixed(1).replace('.', ',') + '%' : '0,0%';

  const totalBudExp = budget.totalBudgetedExpense || 0;
  const totalActExp = budget.totalActualExpense || 0;
  const expVar = totalActExp - totalBudExp;
  const expPctNum = totalBudExp !== 0 ? (totalActExp / totalBudExp) * 100 : 0;
  const expPct = totalBudExp !== 0 ? expPctNum.toFixed(1).replace('.', ',') + '%' : '0,0%';

  const budNet = budget.budgetedNetResult || 0;
  const actNet = budget.actualNetResult || 0;
  const varNet = actNet - budNet;
  const netPctNum = budNet !== 0 ? (actNet / budNet) * 100 : 0;
  const netPct = budNet !== 0 ? netPctNum.toFixed(1).replace('.', ',') + '%' : '—';

  const totalRevLabel = isEn ? 'TOTAL REVENUE' : isBoth ? 'PRZYCHODY RAZEM / TOTAL REVENUE' : 'PRZYCHODY RAZEM';
  const totalExpLabel = isEn ? 'TOTAL EXPENSE' : isBoth ? 'KOSZTY RAZEM / TOTAL EXPENSE' : 'KOSZTY RAZEM';
  const netResultLabel = isEn
    ? (isGross ? 'GROSS RESULT' : 'NET RESULT')
    : isBoth
    ? (isGross ? 'WYNIK BRUTTO / GROSS RESULT' : 'WYNIK NETTO / NET RESULT')
    : (isGross ? 'WYNIK BRUTTO' : 'WYNIK NETTO');

  let tableRows = '';

  if (isExecution) {
    // 1. Execution Table (7 columns)
    const colNum = isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr';
    const colItem = isEn ? 'Category / Group / Line' : isBoth ? 'Kategoria / Grupa / Linia (Category / Group / Line)' : 'Kategoria / Grupa / Linia';
    const colBud = isEn ? 'Budgeted' : isBoth ? 'Zabudżetowano / Budgeted' : 'Zabudżetowano';
    const colAct = isEn ? 'Execution' : isBoth ? 'Wykonanie / Execution' : 'Wykonanie';
    const colVar = isEn ? 'Variance' : isBoth ? 'Odchylenie / Variance' : 'Odchylenie';
    const colNotes = isEn ? 'Description' : isBoth ? 'Opis / Description' : 'Opis';

    const renderExecutionItems = (items: (DynamicBudgetGroup | BudgetLineItem)[], depth = 0, prefix = ''): string => {
      let html = '';
      for (let idx = 0; idx < (items || []).length; idx++) {
        const item = items[idx];
        const nodeNum = prefix ? `${prefix}.${idx + 1}` : `${idx + 1}`;
        if (isBudgetGroup(item)) {
          const indent = 8 + depth * 16;
          html += `
            <tr class="grp-header-row">
              <td class="num-cell" style="font-weight: 700;">${nodeNum}</td>
              <td colspan="6" style="padding-left: ${indent}px;">
                <span style="font-weight: 600; color: #475569;">${getLangText(item.name, lang)}</span>
              </td>
            </tr>
            ${renderExecutionItems(item.items || [], depth + 1, nodeNum)}
          `;
        } else if (isBudgetLine(item)) {
          const indent = 8 + depth * 16;
          const budgeted = item.plannedAmount ?? item.budgetedAmount ?? 0;
          const actual = item.actualAmount || 0;
          const variance = actual - budgeted;
          const percent = budgeted !== 0 ? ((actual / budgeted) * 100).toFixed(1) + '%' : '0.0%';
          const lineDesc = getLangText(item.description, lang);
          html += `
            <tr>
              <td class="num-cell" style="font-weight: 600;">${nodeNum}</td>
              <td style="padding-left: ${indent}px;">
                <div>${getLangText(item.name, lang)}</div>
              </td>
              <td style="text-align: right;">${formatPln(budgeted)}</td>
              <td style="text-align: right;">${formatPln(actual)}</td>
              <td style="text-align: right; color: ${variance < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(variance)}</td>
              <td style="text-align: center;">${percent}</td>
              <td style="font-size: 10px; color: #64748b;">${escapeHtml(lineDesc)}</td>
            </tr>
          `;
        }
      }
      return html;
    };

    tableRows = `
      <thead>
        <tr>
          <th style="width: 68px;">${colNum}</th>
          <th>${colItem}</th>
          <th style="text-align: right; width: 120px;">${colBud}</th>
          <th style="text-align: right; width: 120px;">${colAct}</th>
          <th style="text-align: right; width: 110px;">${colVar}</th>
          <th style="text-align: center; width: 80px;">%</th>
          <th>${colNotes}</th>
        </tr>
      </thead>
      <tbody>
        ${categories.map((cat, cIdx) => {
          const catNum = cat.number || (cIdx + 1);
          const catName = getLangText(cat.name, lang);
          const catNetPlan = cat.plannedNetResult ?? ((cat.totalPlannedRevenue || 0) - (cat.totalPlannedExpense || 0));
          const catNetAct = cat.actualNetResult ?? ((cat.totalActualRevenue || 0) - (cat.totalActualExpense || 0));
          const catNetVar = catNetAct - catNetPlan;
          const catNetPct = catNetPlan !== 0 ? ((catNetAct / catNetPlan) * 100).toFixed(1) + '%' : '—';
          const resultLabel = isEn ? 'RESULT' : isBoth ? 'WYNIK / RESULT' : 'WYNIK';

          let catHtml = `
            <tr class="cat-header-row">
              <td class="num-cell" style="font-weight: 700;">${catNum}</td>
              <td colspan="6">
                <strong>${catName}</strong>
              </td>
            </tr>
          `;

          // Revenues section
          if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items) && cat.revenues.items.length > 0) {
            const secPlan = cat.revenues.totalPlanned || 0;
            const secAct = cat.revenues.totalActual || 0;
            const secVar = secAct - secPlan;
            const secPct = secPlan !== 0 ? ((secAct / secPlan) * 100).toFixed(1) + '%' : '0.0%';
            catHtml += `
              <tr class="sec-header-row rev">
                <td class="num-cell" style="font-weight: 700;">${catNum}.A</td>
                <td>
                  <span class="badge badge-rev">${typeRev}</span>
                </td>
                <td style="text-align: right; font-weight: 700;">${formatPln(secPlan)}</td>
                <td style="text-align: right; font-weight: 700;">${formatPln(secAct)}</td>
                <td style="text-align: right; font-weight: 700; color: ${secVar < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(secVar)}</td>
                <td style="text-align: center; font-weight: 700;">${secPct}</td>
                <td></td>
              </tr>
              ${renderExecutionItems(cat.revenues.items, 0, `${catNum}.A`)}
            `;
          }

          // Expenses section
          if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items) && cat.expenses.items.length > 0) {
            const secPlan = cat.expenses.totalPlanned || 0;
            const secAct = cat.expenses.totalActual || 0;
            const secVar = secAct - secPlan;
            const secPct = secPlan !== 0 ? ((secAct / secPlan) * 100).toFixed(1) + '%' : '0.0%';
            catHtml += `
              <tr class="sec-header-row exp">
                <td class="num-cell" style="font-weight: 700;">${catNum}.B</td>
                <td>
                  <span class="badge badge-exp">${typeExp}</span>
                </td>
                <td style="text-align: right; font-weight: 700;">${formatPln(secPlan)}</td>
                <td style="text-align: right; font-weight: 700;">${formatPln(secAct)}</td>
                <td style="text-align: right; font-weight: 700; color: ${secVar > 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(secVar)}</td>
                <td style="text-align: center; font-weight: 700;">${secPct}</td>
                <td></td>
              </tr>
              ${renderExecutionItems(cat.expenses.items, 0, `${catNum}.B`)}
            `;
          }


          // Category Net Result row
          const catExplanation = getLangText(cat.categoryResultExplanation, lang);
          catHtml += `
            <tr class="cat-result-row">
              <td colspan="2" style="font-weight: 700; color: #1e293b;">
                ${resultLabel}
              </td>
              <td style="text-align: right; font-weight: 700;">${formatPlnWithSign(catNetPlan)}</td>
              <td style="text-align: right; font-weight: 700;">${formatPlnWithSign(catNetAct)}</td>
              <td style="text-align: right; font-weight: 700; color: ${catNetVar < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(catNetVar)}</td>
              <td style="text-align: center; font-weight: 700;">${catNetPct}</td>
              <td style="font-size: 10px; color: #475569; font-style: italic;">${catExplanation || ''}</td>
            </tr>
          `;

          return catHtml;
        }).join('')}
      </tbody>
      <tbody class="table-summary-tbody">
        <tr style="background: #f8fafc; border-top: 2px solid #cbd5e1; font-weight: 700;">
          <td colspan="2">${totalRevLabel}</td>
          <td style="text-align: right;">${formatPln(totalBudRev)}</td>
          <td style="text-align: right;">${formatPln(totalActRev)}</td>
          <td style="text-align: right; color: ${revVar < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(revVar)}</td>
          <td style="text-align: center;">${revPct}</td>
          <td></td>
        </tr>
        <tr style="background: #f8fafc; font-weight: 700;">
          <td colspan="2">${totalExpLabel}</td>
          <td style="text-align: right;">${formatPln(totalBudExp)}</td>
          <td style="text-align: right;">${formatPln(totalActExp)}</td>
          <td style="text-align: right; color: ${expVar > 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(expVar)}</td>
          <td style="text-align: center;">${expPct}</td>
          <td></td>
        </tr>
        <tr style="background: #e2e8f0; font-weight: 700; border-top: 1px solid #cbd5e1; border-bottom: 2px solid #94a3b8;">
          <td colspan="2">${netResultLabel}</td>
          <td style="text-align: right;">${formatPlnWithSign(budNet)}</td>
          <td style="text-align: right;">${formatPlnWithSign(actNet)}</td>
          <td style="text-align: right; color: ${varNet < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(varNet)}</td>
          <td style="text-align: center; font-weight: 700;">${netPct}</td>
          <td></td>
        </tr>
      </tbody>
    `;
  } else {
    // Budget Plan Table (4 columns without comparison, or 7 columns with previous year comparison)
    const hasPrevComp = !!previousYearBudget;
    const prevYr = previousYearBudget?.year || (yr - 1);

    const prevLinesMap = hasPrevComp ? buildPrevLinesMap(previousYearBudget) : new Map<string, BudgetLineItem>();
    const prevDiff = hasPrevComp
      ? computePrevYearRemovedDiff(
          budget.categories,
          previousYearBudget,
          removedPrevYearOverrides ?? budget.draftRemovedPrevYearLines
        )
      : null;
    const removedBadgeHtmlLabel = isEn ? 'REMOVED' : isBoth ? 'USUNIĘTO / REMOVED' : 'USUNIĘTO';

    const calcSectionPrevSum = (
      items: (DynamicBudgetGroup | BudgetLineItem)[],
      sectionType: BudgetLineType,
      container?: CategorySection | DynamicBudgetGroup
    ): number => {
      let sum = 0;
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          const pl = findPrevLine(prevLinesMap, it, sectionType);
          if (pl) {
            sum += (pl.plannedAmount ?? pl.budgetedAmount ?? 0);
          }
        } else if (isBudgetGroup(it)) {
          sum += calcSectionPrevSum(it.items || [], sectionType, it);
        }
      }
      if (prevDiff && container) {
        sum += prevDiff.directExtraMetricsByContainer.get(container)?.prevPlanned || 0;
      }
      return sum;
    };

    const colNum = isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr';
    const colItem = isEn ? 'Category / Group / Line' : isBoth ? 'Kategoria / Grupa / Linia (Category / Group / Line)' : 'Kategoria / Grupa / Linia';
    const colBud = hasPrevComp
      ? (isEn ? `Budget ${yr}` : isBoth ? `Budżet ${yr} / Budget ${yr}` : `Budżet ${yr}`)
      : (isEn ? 'Budgeted amount [PLN]' : isBoth ? 'Kwota zabudżetowana / Budgeted [PLN]' : 'Kwota zabudżetowana [PLN]');
    const colPrev = isEn ? `Budget ${prevYr}` : isBoth ? `Budżet ${prevYr} / Budget ${prevYr}` : `Budżet ${prevYr}`;
    const colDiff = isEn ? 'Difference (Delta)' : isBoth ? 'Różnica / Diff' : 'Różnica (Delta)';
    const colChange = isEn ? 'Change %' : isBoth ? 'Zmiana % / Change %' : 'Zmiana %';
    const colNotes = isEn ? 'Description' : isBoth ? 'Opis / Description' : 'Opis';

    const renderRemovedLineRowHtml = (entry: DraftRemovedPrevYearLine, depth: number, isRevSec: boolean): string => {
      const indent = 8 + depth * 16;
      const lineDesc = getLangText(entry.displayLine.description, lang);
      const diffColor = isRevSec ? '#dc2626' : (entry.diff < 0 ? '#16a34a' : '#64748b');
      const pctStr = entry.pct !== null ? `${entry.pct.toFixed(1).replace('.', ',')}%` : '-100,0%';
      return `
        <tr style="background: rgba(239, 68, 68, 0.04);">
          <td class="num-cell" style="color: #94a3b8; font-weight: 600;">${escapeHtml(entry.prevLine.number || '—')}</td>
          <td style="padding-left: ${indent}px;">
            <span style="text-decoration: line-through; color: #64748b;">${getLangText(entry.prevLine.name, lang)}</span>
            <span class="badge" style="margin-left: 6px; background: rgba(239, 68, 68, 0.14); color: #b91c1c; font-weight: 700; font-size: 9px;">${removedBadgeHtmlLabel}</span>
          </td>
          <td style="text-align: right; color: #64748b; text-decoration: line-through;">${formatPln(entry.prevPlanned)}</td>
          <td style="text-align: right; font-weight: 700; color: #64748b;">${formatPln(0)}</td>
          <td style="text-align: right; font-weight: 700; color: ${diffColor};">${formatPlnWithSign(entry.diff)}</td>
          <td style="text-align: center; font-size: 11px;">
            <span class="badge" style="background: ${diffColor === '#16a34a' ? 'rgba(22, 163, 74, 0.12)' : 'rgba(220, 38, 38, 0.12)'}; color: ${diffColor}; font-weight: 700;">
              ${pctStr}
            </span>
          </td>
          <td style="font-size: 10px; color: #64748b;">${escapeHtml(lineDesc)}</td>
        </tr>
      `;
    };

    const renderRemovedGroupHtml = (vGrp: DraftRemovedPrevYearGroup, depth: number, isRevSec: boolean): string => {
      const indent = 8 + depth * 16;
      const diffColor = isRevSec ? '#dc2626' : (vGrp.diff < 0 ? '#16a34a' : '#64748b');
      const pctStr = vGrp.pct !== null ? `${vGrp.pct.toFixed(1).replace('.', ',')}%` : '-100,0%';
      let html = `
        <tr class="grp-header-row" style="background: rgba(239, 68, 68, 0.06);">
          <td class="num-cell" style="color: #94a3b8; font-weight: 700;">${escapeHtml(vGrp.number || '—')}</td>
          <td style="padding-left: ${indent}px;">
            <span style="font-weight: 600; color: #64748b; text-decoration: line-through;">${getLangText(vGrp.name, lang)}</span>
            <span class="badge" style="margin-left: 6px; background: rgba(239, 68, 68, 0.14); color: #b91c1c; font-weight: 700; font-size: 9px;">${removedBadgeHtmlLabel}</span>
          </td>
          <td style="text-align: right; color: #64748b; text-decoration: line-through;">${formatPln(vGrp.prevPlanned)}</td>
          <td style="text-align: right; font-weight: 600; color: #64748b;">${formatPln(0)}</td>
          <td style="text-align: right; font-weight: 600; color: ${diffColor};">${formatPlnWithSign(vGrp.diff)}</td>
          <td style="text-align: center; font-size: 11px;">${pctStr}</td>
          <td></td>
        </tr>
      `;
      for (const rl of vGrp.removedLines) {
        html += renderRemovedLineRowHtml(rl, depth + 1, isRevSec);
      }
      for (const sub of vGrp.removedSubgroups) {
        html += renderRemovedGroupHtml(sub, depth + 1, isRevSec);
      }
      return html;
    };

    const renderPlanItems = (
      items: (DynamicBudgetGroup | BudgetLineItem)[],
      depth = 0,
      isRevSec = false,
      prefix = '',
      container?: CategorySection | DynamicBudgetGroup
    ): string => {
      let html = '';
      for (let idx = 0; idx < (items || []).length; idx++) {
        const item = items[idx];
        const nodeNum = prefix ? `${prefix}.${idx + 1}` : `${idx + 1}`;
        if (isBudgetGroup(item)) {
          const indent = 8 + depth * 16;
          const colspan = hasPrevComp ? 6 : 3;
          html += `
            <tr class="grp-header-row">
              <td class="num-cell" style="font-weight: 700;">${nodeNum}</td>
              <td colspan="${colspan}" style="padding-left: ${indent}px;">
                <span style="font-weight: 600; color: #475569;">${getLangText(item.name, lang)}</span>
              </td>
            </tr>
            ${renderPlanItems(item.items || [], depth + 1, isRevSec, nodeNum, item)}
          `;
        } else if (isBudgetLine(item)) {
          const indent = 8 + depth * 16;
          const budgeted = item.plannedAmount ?? item.budgetedAmount ?? 0;
          const lineDesc = getLangText(item.description, lang);

          if (hasPrevComp) {
            const prevLine = findPrevLine(prevLinesMap, item, isRevSec ? 'REVENUE' : 'EXPENSE');
            if (prevLine) {
              const prevAmount = prevLine.plannedAmount ?? prevLine.budgetedAmount ?? 0;
              const diff = budgeted - prevAmount;
              // For revenue: positive delta is green (#16a34a), negative is red (#dc2626)
              // For expense: positive delta is red (#dc2626, cost increased), negative is green (#16a34a, cost reduced)
              const diffColor = isRevSec
                ? (diff > 0 ? '#16a34a' : (diff < 0 ? '#dc2626' : '#64748b'))
                : (diff > 0 ? '#dc2626' : (diff < 0 ? '#16a34a' : '#64748b'));
              const pct = prevAmount !== 0
                ? (((budgeted - prevAmount) / Math.abs(prevAmount)) * 100).toFixed(1).replace('.', ',') + '%'
                : (diff === 0 ? '0,0%' : (diff > 0 ? '+100%' : '-100%'));

              html += `
                <tr>
                  <td class="num-cell" style="font-weight: 600;">${nodeNum}</td>
                  <td style="padding-left: ${indent}px;">
                    <div>${getLangText(item.name, lang)}</div>
                  </td>
                  <td style="text-align: right; color: #475569;">${formatPln(prevAmount)}</td>
                  <td style="text-align: right; font-weight: 700; color: #0f172a;">${formatPln(budgeted)}</td>
                  <td style="text-align: right; font-weight: 700; color: ${diffColor};">${formatPlnWithSign(diff)}</td>
                  <td style="text-align: center; font-size: 11px;">
                    <span class="badge" style="background: ${diffColor === '#16a34a' ? 'rgba(22, 163, 74, 0.12)' : (diffColor === '#dc2626' ? 'rgba(220, 38, 38, 0.12)' : '#f1f5f9')}; color: ${diffColor}; font-weight: 700;">
                      ${diff > 0 ? '+' : ''}${pct}
                    </span>
                  </td>
                  <td style="font-size: 10px; color: #64748b;">${escapeHtml(lineDesc)}</td>
                </tr>
              `;
            } else {
              // Line did not exist in previous year
              html += `
                <tr>
                  <td class="num-cell" style="font-weight: 600;">${nodeNum}</td>
                  <td style="padding-left: ${indent}px;">
                    <div>${getLangText(item.name, lang)}</div>
                  </td>
                  <td style="text-align: right; color: #94a3b8; font-style: italic;">—</td>
                  <td style="text-align: right; font-weight: 700; color: #0f172a;">${formatPln(budgeted)}</td>
                  <td style="text-align: right; font-weight: 600; color: #0284c7;">${formatPlnWithSign(budgeted)}</td>
                  <td style="text-align: center; font-size: 11px;">
                    <span class="badge" style="background: rgba(16, 185, 129, 0.15); color: #047857; font-weight: 700; font-size: 10px;">
                      ${isEn ? 'NEW' : 'NOWA'}
                    </span>
                  </td>
                  <td style="font-size: 10px; color: #64748b;">${escapeHtml(lineDesc)}</td>
                </tr>
              `;
            }
          } else {
            html += `
              <tr>
                <td class="num-cell" style="font-weight: 600;">${nodeNum}</td>
                <td style="padding-left: ${indent}px;">
                  <div>${getLangText(item.name, lang)}</div>
                </td>
                <td style="text-align: right; font-weight: 600;">${formatPln(budgeted)}</td>
                <td style="font-size: 10px; color: #64748b;">${escapeHtml(lineDesc)}</td>
              </tr>
            `;
          }
        }
      }
      if (hasPrevComp && prevDiff && container) {
        const directRemoved = prevDiff.removedDirectLinesByContainer.get(container) || [];
        for (const rLine of directRemoved) {
          html += renderRemovedLineRowHtml(rLine, depth, isRevSec);
        }
        const removedGroups = prevDiff.removedSubgroupsByContainer.get(container) || [];
        for (const rGrp of removedGroups) {
          html += renderRemovedGroupHtml(rGrp, depth, isRevSec);
        }
      }
      return html;
    };

    if (hasPrevComp) {
      tableRows = `
        <thead>
          <tr>
            <th style="width: 68px;">${colNum}</th>
            <th>${colItem}</th>
            <th style="text-align: right; width: 120px;">${colPrev}</th>
            <th style="text-align: right; width: 120px;">${colBud}</th>
            <th style="text-align: right; width: 120px;">${colDiff}</th>
            <th style="text-align: center; width: 80px;">${colChange}</th>
            <th>${colNotes}</th>
          </tr>
        </thead>
        <tbody>
          ${categories.map((cat, cIdx) => {
            const catNum = cat.number || (cIdx + 1);
            const catName = getLangText(cat.name, lang);
            const catNetPlan = cat.plannedNetResult ?? ((cat.totalPlannedRevenue || 0) - (cat.totalPlannedExpense || 0));
            const resultLabel = isEn ? 'RESULT' : isBoth ? 'WYNIK / RESULT' : 'WYNIK';

            let catHtml = `
              <tr class="cat-header-row">
                <td class="num-cell" style="font-weight: 700;">${catNum}</td>
                <td colspan="6">
                  <strong>${catName}</strong>
                </td>
              </tr>
            `;

            let prevRevSum = 0;
            let prevExpSum = 0;

            // Revenues section
            const hasRemovedRev = Boolean(
              prevDiff &&
                cat.revenues &&
                ((prevDiff.removedDirectLinesByContainer.get(cat.revenues)?.length || 0) > 0 ||
                  (prevDiff.removedSubgroupsByContainer.get(cat.revenues)?.length || 0) > 0)
            );
            if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items) && (cat.revenues.items.length > 0 || hasRemovedRev)) {
              const secPlan = cat.revenues.totalPlanned || 0;
              prevRevSum = calcSectionPrevSum(cat.revenues.items, 'REVENUE', cat.revenues);
              const secDiff = secPlan - prevRevSum;
              const secPct = prevRevSum !== 0 ? (((secPlan - prevRevSum) / Math.abs(prevRevSum)) * 100).toFixed(1).replace('.', ',') + '%' : '—';
              catHtml += `
                <tr class="sec-header-row rev">
                  <td class="num-cell" style="font-weight: 700;">${catNum}.A</td>
                  <td>
                    <span class="badge badge-rev">${typeRev}</span>
                  </td>
                  <td style="text-align: right; font-weight: 600; color: #475569;">${formatPln(prevRevSum)}</td>
                  <td style="text-align: right; font-weight: 700;">${formatPln(secPlan)}</td>
                  <td style="text-align: right; font-weight: 700; color: ${secDiff >= 0 ? '#16a34a' : '#dc2626'};">${formatPlnWithSign(secDiff)}</td>
                  <td style="text-align: center; font-size: 11px;">${secPct}</td>
                  <td></td>
                </tr>
                ${renderPlanItems(cat.revenues.items, 0, true, `${catNum}.A`, cat.revenues)}
              `;
            }

            // Expenses section
            const hasRemovedExp = Boolean(
              prevDiff &&
                cat.expenses &&
                ((prevDiff.removedDirectLinesByContainer.get(cat.expenses)?.length || 0) > 0 ||
                  (prevDiff.removedSubgroupsByContainer.get(cat.expenses)?.length || 0) > 0)
            );
            if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items) && (cat.expenses.items.length > 0 || hasRemovedExp)) {
              const secPlan = cat.expenses.totalPlanned || 0;
              prevExpSum = calcSectionPrevSum(cat.expenses.items, 'EXPENSE', cat.expenses);
              const secDiff = secPlan - prevExpSum;
              const secPct = prevExpSum !== 0 ? (((secPlan - prevExpSum) / Math.abs(prevExpSum)) * 100).toFixed(1).replace('.', ',') + '%' : '—';
              catHtml += `
                <tr class="sec-header-row exp">
                  <td class="num-cell" style="font-weight: 700;">${catNum}.B</td>
                  <td>
                    <span class="badge badge-exp">${typeExp}</span>
                  </td>
                  <td style="text-align: right; font-weight: 600; color: #475569;">${formatPln(prevExpSum)}</td>
                  <td style="text-align: right; font-weight: 700;">${formatPln(secPlan)}</td>
                  <td style="text-align: right; font-weight: 700; color: ${secDiff > 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(secDiff)}</td>
                  <td style="text-align: center; font-size: 11px;">${secPct}</td>
                  <td></td>
                </tr>
                ${renderPlanItems(cat.expenses.items, 0, false, `${catNum}.B`, cat.expenses)}
              `;
            }

            // Category Net Result row
            const catPrevNet = prevRevSum - prevExpSum;
            const catNetDiff = catNetPlan - catPrevNet;
            const catExplanation = getLangText(cat.categoryResultExplanation, lang);
            catHtml += `
              <tr class="cat-result-row">
                <td colspan="2" style="font-weight: 700; color: #1e293b;">
                  ${resultLabel}
                </td>
                <td style="text-align: right; font-weight: 600; color: #475569;">${formatPlnWithSign(catPrevNet)}</td>
                <td style="text-align: right; font-weight: 700;">${formatPlnWithSign(catNetPlan)}</td>
                <td style="text-align: right; font-weight: 700; color: ${catNetDiff >= 0 ? '#16a34a' : '#dc2626'};">${formatPlnWithSign(catNetDiff)}</td>
                <td style="text-align: center; font-size: 11px;">${catPrevNet !== 0 ? (((catNetPlan - catPrevNet) / Math.abs(catPrevNet)) * 100).toFixed(1).replace('.', ',') + '%' : '—'}</td>
                <td style="font-size: 10px; color: #475569; font-style: italic;">${catExplanation || ''}</td>
              </tr>
            `;

            return catHtml;
          }).join('')}
          ${(prevDiff?.removedCategories || []).map((vCat: DraftRemovedPrevYearCategory) => {
            const catNum = vCat.number || '—';
            const catName = getLangText(vCat.name, lang);
            const resultLabel = isEn ? 'RESULT' : isBoth ? 'WYNIK / RESULT' : 'WYNIK';
            const renderRemovedSecHtml = (vSec: DraftRemovedPrevYearSection | undefined, isRev: boolean): string => {
              if (!vSec) return '';
              const secCode = `${catNum}.${isRev ? 'A' : 'B'}`;
              const badgeCls = isRev ? 'badge-rev' : 'badge-exp';
              const secLbl = isRev ? typeRev : typeExp;
              const secPct = vSec.pct !== null ? `${vSec.pct.toFixed(1).replace('.', ',')}%` : '—';
              const diffColor = isRev ? '#dc2626' : '#16a34a';
              let sHtml = `
                <tr class="sec-header-row ${isRev ? 'rev' : 'exp'}">
                  <td class="num-cell" style="font-weight: 700;">${secCode}</td>
                  <td><span class="badge ${badgeCls}">${secLbl}</span></td>
                  <td style="text-align: right; font-weight: 600; color: #64748b; text-decoration: line-through;">${formatPln(vSec.prevPlanned)}</td>
                  <td style="text-align: right; font-weight: 700; color: #64748b;">${formatPln(0)}</td>
                  <td style="text-align: right; font-weight: 700; color: ${diffColor};">${formatPlnWithSign(vSec.diff)}</td>
                  <td style="text-align: center; font-size: 11px;">${secPct}</td>
                  <td></td>
                </tr>
              `;
              for (const rl of vSec.directRemovedLines) {
                sHtml += renderRemovedLineRowHtml(rl, 0, isRev);
              }
              for (const rg of vSec.removedGroups) {
                sHtml += renderRemovedGroupHtml(rg, 0, isRev);
              }
              return sHtml;
            };

            const netPct = vCat.pct !== null ? `${vCat.pct.toFixed(1).replace('.', ',')}%` : '—';
            return `
              <tr class="cat-header-row" style="background: rgba(239, 68, 68, 0.08);">
                <td class="num-cell" style="font-weight: 700; color: #64748b; text-decoration: line-through;">${catNum}</td>
                <td colspan="6">
                  <strong style="text-decoration: line-through; color: #64748b;">${catName}</strong>
                  <span class="badge" style="margin-left: 8px; background: rgba(239, 68, 68, 0.14); color: #b91c1c; font-weight: 700; font-size: 9px;">${removedBadgeHtmlLabel}</span>
                </td>
              </tr>
              ${renderRemovedSecHtml(vCat.revenues, true)}
              ${renderRemovedSecHtml(vCat.expenses, false)}
              <tr class="cat-result-row">
                <td colspan="2" style="font-weight: 700; color: #64748b;">${resultLabel}</td>
                <td style="text-align: right; font-weight: 600; color: #64748b; text-decoration: line-through;">${formatPlnWithSign(vCat.prevPlannedNet)}</td>
                <td style="text-align: right; font-weight: 700; color: #64748b;">${formatPlnWithSign(0)}</td>
                <td style="text-align: right; font-weight: 700; color: ${vCat.diff >= 0 ? '#16a34a' : '#dc2626'};">${formatPlnWithSign(vCat.diff)}</td>
                <td style="text-align: center; font-size: 11px;">${netPct}</td>
                <td></td>
              </tr>
            `;
          }).join('')}
        </tbody>
        <tbody class="table-summary-tbody">
          ${(() => {
            const prevRev = previousYearBudget?.totalBudgetedRevenue || 0;
            const currRev = budget.totalBudgetedRevenue || 0;
            const diffRev = currRev - prevRev;
            const pctRev = prevRev !== 0 ? (((currRev - prevRev) / Math.abs(prevRev)) * 100).toFixed(1).replace('.', ',') + '%' : '—';

            const prevExp = previousYearBudget?.totalBudgetedExpense || 0;
            const currExp = budget.totalBudgetedExpense || 0;
            const diffExp = currExp - prevExp;
            const pctExp = prevExp !== 0 ? (((currExp - prevExp) / Math.abs(prevExp)) * 100).toFixed(1).replace('.', ',') + '%' : '—';

            const prevNet = previousYearBudget?.budgetedNetResult || 0;
            const currNet = budget.budgetedNetResult || 0;
            const diffNet = currNet - prevNet;

            return `
              <tr style="background: #f8fafc; border-top: 2px solid #cbd5e1; font-weight: 700;">
                <td colspan="2">${totalRevLabel}</td>
                <td style="text-align: right; color: #475569;">${formatPln(prevRev)}</td>
                <td style="text-align: right;">${formatPln(currRev)}</td>
                <td style="text-align: right; color: ${diffRev >= 0 ? '#16a34a' : '#dc2626'};">${formatPlnWithSign(diffRev)}</td>
                <td style="text-align: center;">${pctRev}</td>
                <td></td>
              </tr>
              <tr style="background: #f8fafc; font-weight: 700;">
                <td colspan="2">${totalExpLabel}</td>
                <td style="text-align: right; color: #475569;">${formatPln(prevExp)}</td>
                <td style="text-align: right;">${formatPln(currExp)}</td>
                <td style="text-align: right; color: ${diffExp > 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(diffExp)}</td>
                <td style="text-align: center;">${pctExp}</td>
                <td></td>
              </tr>
              <tr style="background: #e2e8f0; font-weight: 700; border-top: 1px solid #cbd5e1; border-bottom: 2px solid #94a3b8;">
                <td colspan="2">${netResultLabel}</td>
                <td style="text-align: right; color: #475569;">${formatPlnWithSign(prevNet)}</td>
                <td style="text-align: right;">${formatPlnWithSign(currNet)}</td>
                <td style="text-align: right; color: ${diffNet >= 0 ? '#16a34a' : '#dc2626'};">${formatPlnWithSign(diffNet)}</td>
                <td style="text-align: center;">—</td>
                <td></td>
              </tr>
            `;
          })()}
        </tbody>
      `;
    } else {
      tableRows = `
        <thead>
          <tr>
            <th style="width: 68px;">${colNum}</th>
            <th>${colItem}</th>
            <th style="text-align: right; width: 160px;">${colBud}</th>
            <th>${colNotes}</th>
          </tr>
        </thead>
        <tbody>
          ${categories.map((cat, cIdx) => {
            const catNum = cat.number || (cIdx + 1);
            const catName = getLangText(cat.name, lang);
            const catNetPlan = cat.plannedNetResult ?? ((cat.totalPlannedRevenue || 0) - (cat.totalPlannedExpense || 0));
            const resultLabel = isEn ? 'RESULT' : isBoth ? 'WYNIK / RESULT' : 'WYNIK';

            let catHtml = `
              <tr class="cat-header-row">
                <td class="num-cell" style="font-weight: 700;">${catNum}</td>
                <td colspan="3">
                  <strong>${catName}</strong>
                </td>
              </tr>
            `;

            // Revenues section
            if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items) && cat.revenues.items.length > 0) {
              const secPlan = cat.revenues.totalPlanned || 0;
              catHtml += `
                <tr class="sec-header-row rev">
                  <td class="num-cell" style="font-weight: 700;">${catNum}.A</td>
                  <td>
                    <span class="badge badge-rev">${typeRev}</span>
                  </td>
                  <td style="text-align: right; font-weight: 700;">${formatPln(secPlan)}</td>
                  <td></td>
                </tr>
                ${renderPlanItems(cat.revenues.items, 0, true, `${catNum}.A`)}
              `;
            }

            // Expenses section
            if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items) && cat.expenses.items.length > 0) {
              const secPlan = cat.expenses.totalPlanned || 0;
              catHtml += `
                <tr class="sec-header-row exp">
                  <td class="num-cell" style="font-weight: 700;">${catNum}.B</td>
                  <td>
                    <span class="badge badge-exp">${typeExp}</span>
                  </td>
                  <td style="text-align: right; font-weight: 700;">${formatPln(secPlan)}</td>
                  <td></td>
                </tr>
                ${renderPlanItems(cat.expenses.items, 0, false, `${catNum}.B`)}
              `;
            }


            // Category Net Result row
            const catExplanation = getLangText(cat.categoryResultExplanation, lang);
            catHtml += `
              <tr class="cat-result-row">
                <td colspan="2" style="font-weight: 700; color: #1e293b;">
                  ${resultLabel}
                </td>
                <td style="text-align: right; font-weight: 700;">${formatPlnWithSign(catNetPlan)}</td>
                <td style="font-size: 10px; color: #475569; font-style: italic;">${catExplanation || ''}</td>
              </tr>
            `;

            return catHtml;
          }).join('')}
        </tbody>
        <tbody class="table-summary-tbody">
          <tr style="background: #f8fafc; border-top: 2px solid #cbd5e1; font-weight: 700;">
            <td colspan="2">${totalRevLabel}</td>
            <td style="text-align: right;">${formatPln(budget.totalBudgetedRevenue)}</td>
            <td></td>
          </tr>
          <tr style="background: #f8fafc; font-weight: 700;">
            <td colspan="2">${totalExpLabel}</td>
            <td style="text-align: right;">${formatPln(budget.totalBudgetedExpense)}</td>
            <td></td>
          </tr>
          <tr style="background: #e2e8f0; font-weight: 700; border-top: 1px solid #cbd5e1; border-bottom: 2px solid #94a3b8;">
            <td colspan="2">${netResultLabel}</td>
            <td style="text-align: right;">${formatPlnWithSign(budget.budgetedNetResult)}</td>
            <td></td>
          </tr>
        </tbody>
      `;
    }
  }

  // Opening balance table section & Current balances table section (side-by-side)
  let openingBalancesHtml = '';
  const hasOpeningBlock = includeOpeningBalance && !!budget.openingBalances;
  if (hasOpeningBlock || (isExecution && includeOpeningBalance)) {
    const obTitle = isEn
      ? 'Opening Balance'
      : isBoth
      ? 'Bilans otwarcia / Opening Balance'
      : 'Bilans otwarcia';

    const openingTableHtml = hasOpeningBlock ? `
      <table style="margin-bottom: 16px;">
        <tbody>
          <tr><td>${isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN'}</td><td style="text-align: right; font-weight: 500;">${formatPln(budget.openingBalances.bankPln)}</td></tr>
          <tr>
            <td>
              <div>${isEn ? 'Bank account EUR (in PLN)' : isBoth ? 'Stan konta bankowego EUR (w PLN) / Bank EUR' : 'Stan konta bankowego EUR (w PLN)'}</div>
              ${budget.openingBalances.bankEurStartingBalance ? `
                <div style="font-size: 10px; color: #64748b; margin-top: 2px;">
                  ${formatLocaleNumber(budget.openingBalances.bankEurStartingBalance, 'pl', 2, 2)} EUR
                  ${budget.openingBalances.eurExchangeRate ? ` (${isEn ? 'NBP rate' : isBoth ? 'kurs / rate NBP' : 'kurs NBP'}: ${formatLocaleNumber(budget.openingBalances.eurExchangeRate, 'pl', 4, 4)}${budget.openingBalances.eurExchangeDate ? (isEn ? ' as of ' : ' z dn. ') + formatDateOption(budget.openingBalances.eurExchangeDate, dateFormat) : ''})` : ''}
                </div>
              ` : ''}
            </td>
            <td style="text-align: right; font-weight: 500; vertical-align: top;">${formatPln(budget.openingBalances.bankEurInPln)}</td>
          </tr>
          <tr><td>${isEn ? 'Term deposits' : 'Lokaty terminowe'}</td><td style="text-align: right; font-weight: 500;">${formatPln(budget.openingBalances.termDepositsStartingBalance)}</td></tr>
          <tr style="background: #f1f5f9; font-weight: 700;"><td>${isEn ? 'Total Opening Balance' : 'Łączny bilans otwarcia'}</td><td style="text-align: right;">${formatPln(budget.openingBalances.totalOpeningBalance)}</td></tr>
          <tr style="color: #64748b; font-size: 11px;"><td>${isEn ? 'Section sub-account reserves (included in bank balance)' : 'Środki zarezerwowane na subkonta sekcji (ujęte w stanie konta bankowego)'}</td><td style="text-align: right; font-weight: 500;">${formatPln(currentBalances?.sectionReservesOpeningPln ?? budget.openingBalances.sectionReservesStartingBalance ?? 0)}</td></tr>
        </tbody>
      </table>
    ` : '';

    if (isExecution) {
      const cbTitle = isEn
        ? `As of ${dateStr}`
        : isBoth
        ? `Stan na ${dateStr} / As of ${dateStr}`
        : `Stan na ${dateStr}`;

      const currentBalancesBlock = `
          <div style="flex: 1; min-width: 320px; max-width: 520px;">
            <h3 style="margin: 0 0 8px 0; font-size: 13px; color: #334155;">${cbTitle}</h3>
            <table style="margin-bottom: 16px;">
              <tbody>
                <tr><td>${isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN'}</td><td style="text-align: right; font-weight: 500;">${formatPln(actualCurrent.bankPln)}</td></tr>
                <tr>
                  <td>
                    <div>${isEn ? 'Bank account EUR (in PLN)' : isBoth ? 'Stan konta bankowego EUR (w PLN) / Bank EUR' : 'Stan konta bankowego EUR (w PLN)'}</div>
                    ${actualCurrent.bankEur !== undefined && actualCurrent.bankEur !== null ? `
                      <div style="font-size: 10px; color: #64748b; margin-top: 2px;">
                        ${formatLocaleNumber(actualCurrent.bankEur, 'pl', 2, 2)} EUR
                        ${actualCurrent.eurExchangeRate ? ` (${isEn ? 'NBP rate' : isBoth ? 'kurs / rate NBP' : 'kurs NBP'}: ${formatLocaleNumber(actualCurrent.eurExchangeRate, 'pl', 4, 4)}${actualCurrent.eurExchangeDate ? (isEn ? ' as of ' : ' z dn. ') + formatDateOption(actualCurrent.eurExchangeDate, dateFormat) : ''})` : ''}
                      </div>
                    ` : ''}
                  </td>
                  <td style="text-align: right; font-weight: 500; vertical-align: top;">${formatPln(actualCurrent.bankEurInPln)}</td>
                </tr>
                <tr><td>${isEn ? 'Term deposits' : 'Lokaty terminowe'}</td><td style="text-align: right; font-weight: 500;">${formatPln(actualCurrent.termDepositsPln)}</td></tr>
                <tr style="background: #f1f5f9; font-weight: 700;"><td>${isEn ? 'Total Current Cash Assets' : 'Łączny obecny stan środków'}</td><td style="text-align: right;">${formatPln(actualCurrent.totalFunds)}</td></tr>
                <tr style="color: #64748b; font-size: 11px;"><td>${isEn ? 'Section sub-account reserves (included in bank balance)' : 'Środki zarezerwowane na subkonta sekcji (ujęte w stanie konta bankowego)'}</td><td style="text-align: right; font-weight: 500;">${formatPln(actualCurrent.sectionReservesPln ?? 0)}</td></tr>
              </tbody>
            </table>
          </div>
      `;

      openingBalancesHtml = hasOpeningBlock ? `
        <div style="margin-top: 24px; display: flex; gap: 24px; align-items: flex-start; flex-wrap: wrap;">
          <!-- Left: Opening Balance -->
          <div style="flex: 1; min-width: 320px; max-width: 520px;">
            <h3 style="margin: 0 0 8px 0; font-size: 13px; color: #334155;">${obTitle}</h3>
            ${openingTableHtml}
          </div>

          <!-- Right (OBOK): Current Bank Balances -->
          ${currentBalancesBlock}
        </div>
      ` : `
        <div style="margin-top: 24px; max-width: 520px;">
          ${currentBalancesBlock}
        </div>
      `;
    } else if (hasOpeningBlock) {
      // Plan budżetu (bez obecnego stanu)
      openingBalancesHtml = `
        <div style="margin-top: 24px; max-width: 520px;">
          <h3 style="margin: 0 0 8px 0; font-size: 13px; color: #334155;">${obTitle}</h3>
          ${openingTableHtml}
        </div>
      `;
    }
  }

  let unbudgetedHtml = '';
  if (isExecution && options?.includeUnbudgetedCashFlows) {
    const summary = options.unbudgetedCashFlows || computeUnbudgetedCashFlows([], 1, rawDateStr);
    const ubSectionTitle = isEn
      ? 'Unbudgeted Cash Flows'
      : isBoth
      ? 'Niezabudżetowane przepływy finansowe / Unbudgeted Cash Flows'
      : 'Niezabudżetowane przepływy finansowe';
    const ubRevLbl = isEn
      ? 'Total unbudgeted inflows'
      : isBoth
      ? 'Suma niezabudżetowanych wpływów / Inflows'
      : 'Suma niezabudżetowanych wpływów';
    const ubExpLbl = isEn
      ? 'Total unbudgeted outflows'
      : isBoth
      ? 'Suma niezabudżetowanych wydatków / Outflows'
      : 'Suma niezabudżetowanych wydatków';
    const ubNetLbl = isEn
      ? 'Net unbudgeted cash flows'
      : isBoth
      ? 'Saldo niezabudżetowanych przepływów / Net balance'
      : 'Saldo niezabudżetowanych przepływów';

    unbudgetedHtml = `
      <div style="margin-top: 24px; max-width: 520px; page-break-inside: avoid;">
        <h3 style="margin: 0 0 8px 0; font-size: 13px; color: #334155;">${ubSectionTitle} (${isEn ? 'as of' : 'stan na'} ${dateStr})</h3>
        <table style="margin-bottom: 16px;">
          <tbody>
            <tr><td>${ubRevLbl} (${summary.revenues.length})</td><td style="text-align: right; font-weight: 500; color: #166534;">${formatPln(summary.revenueTotalPln)}</td></tr>
            <tr><td>${ubExpLbl} (${summary.expenses.length})</td><td style="text-align: right; font-weight: 500; color: #991b1b;">${formatPln(summary.expenseTotalPln)}</td></tr>
            <tr style="background: #f1f5f9; font-weight: 700;">
              <td>${ubNetLbl}</td>
              <td style="text-align: right; color: ${summary.netResultPln >= 0 ? '#166534' : '#991b1b'};">
                ${summary.netResultPln >= 0 ? '+' : ''}${formatPln(summary.netResultPln)}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  }

  return `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'pl'}">
<head>
  <meta charset="UTF-8">
  <base href="${typeof window !== 'undefined' ? window.location.origin : ''}/">
  <title>${title}</title>
  <style>
    @page {
      size: A4 landscape;
      margin: 12mm 12mm 16mm 12mm;
    }
    * {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      background: #ffffff;
      margin: 0;
      padding: 20px 20px 30px 20px;
      font-size: 12px;
      line-height: 1.4;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .rainbow-footer {
      position: fixed !important;
      bottom: 0 !important;
      left: 0 !important;
      right: 0 !important;
      width: 100% !important;
      height: 5px !important;
      background: linear-gradient(
        to right,
        #F15A24 0%, #F15A24 20%,
        #7AC143 20%, #7AC143 40%,
        #00AEEF 40%, #00AEEF 60%,
        #EC008C 60%, #EC008C 80%,
        #2E3192 80%, #2E3192 100%
      ) !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      z-index: 9999 !important;
      margin: 0 !important;
      padding: 0 !important;
    }

    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 20px;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 12px;
    }
    .header-titles h1 {
      margin: 0 0 4px 0;
      font-size: 20px;
      color: #0f172a;
    }
    .header-titles .subtitle {
      font-size: 12px;
      color: #64748b;
    }
    .header-logo {
      text-align: right;
    }
    .doc-logo {
      max-height: 55px;
      max-width: 220px;
      object-fit: contain;
      display: block;
    }

    .kpi-row {
      display: flex;
      gap: 16px;
      margin-bottom: 20px;
    }
    .kpi-card {
      flex: 1;
      padding: 10px 14px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
    }
    .kpi-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #64748b;
      font-weight: 600;
    }
    .kpi-value {
      font-size: 15px;
      font-weight: 700;
      margin-top: 4px;
      color: #0f172a;
    }
    .kpi-value.pos { color: #16a34a; }
    .kpi-value.neg { color: #dc2626; }

    .kpi-card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 2px;
    }
    .kpi-badge {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
      line-height: 1.3;
    }
    .kpi-badge-rev {
      background: #dcfce7;
      color: #15803d;
    }
    .kpi-badge-exp-ok {
      background: #dcfce7;
      color: #15803d;
    }
    .kpi-badge-exp-warn {
      background: #fef9c3;
      color: #854d0e;
    }
    .kpi-badge-exp-over {
      background: #fee2e2;
      color: #b91c1c;
    }
    .kpi-meta-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 10px;
      color: #64748b;
      margin-top: 6px;
      padding-top: 5px;
      border-top: 1px dashed #e2e8f0;
    }
    .kpi-progress-bar {
      width: 100%;
      height: 4px;
      background: #e2e8f0;
      border-radius: 2px;
      overflow: hidden;
      margin-top: 6px;
    }
    .kpi-progress-fill {
      height: 100%;
      border-radius: 2px;
    }
    .kpi-progress-fill.rev {
      background: #22c55e;
    }
    .kpi-progress-fill.exp {
      background: #3b82f6;
    }
    .kpi-progress-fill.exp.over-limit {
      background: #ef4444;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 24px;
      font-size: 11px;
    }
    th {
      background: #f1f5f9;
      color: #334155;
      text-align: left;
      padding: 6px 8px;
      font-weight: 600;
      border-bottom: 2px solid #cbd5e1;
    }
    td {
      padding: 5px 8px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: middle;
    }
    tfoot td, .table-summary-tbody td {
      padding: 6px 8px;
    }
    tfoot, .table-summary-tbody {
      display: table-row-group;
    }
    .cat-header-row td {
      background: #f8fafc;
      font-size: 12px;
      font-weight: 600;
      padding-top: 8px;
      padding-bottom: 8px;
      border-top: 2px solid #e2e8f0;
    }
    .grp-header-row td {
      background: #ffffff;
      color: #475569;
      font-weight: 600;
      font-size: 11px;
    }
    .num-cell {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      color: #334155;
      font-size: 11px;
    }
    code {
      font-family: monospace;
      font-weight: 600;
      background: #f1f5f9;
      padding: 2px 4px;
      border-radius: 4px;
      font-size: 10px;
      white-space: nowrap;
    }
    .badge {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
      margin-right: 6px;
    }
    .badge-rev { background: #dcfce7; color: #166534; }
    .badge-exp { background: #fee2e2; color: #991b1b; }
    .badge-cat {
      background: #0f172a;
      color: #ffffff;
      font-weight: 800;
      border-radius: 4px;
      padding: 2px 7px;
      margin-right: 6px;
    }
    .sec-header-row td {
      background: #f8fafc;
      font-size: 11px;
      border-top: 1px solid #e2e8f0;
      border-bottom: 1px solid #e2e8f0;
      padding-top: 6px;
      padding-bottom: 6px;
    }
    .sec-header-row.rev td:first-child {
      box-shadow: inset 4px 0 0 #16a34a;
    }
    .sec-header-row.exp td:first-child {
      box-shadow: inset 4px 0 0 #dc2626;
    }
    .cat-result-row td {
      background: #f1f5f9;
      border-top: 1px dashed #cbd5e1;
      border-bottom: 2px solid #cbd5e1;
      font-size: 11px;
      padding-top: 6px;
      padding-bottom: 6px;
    }

    @media print {
      * {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      body {
        padding: 0 !important;
        margin: 0 !important;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      .no-print { display: none !important; }
      .rainbow-footer {
        position: fixed !important;
        bottom: 0 !important;
        left: 0 !important;
        right: 0 !important;
        width: 100% !important;
        height: 5px !important;
        background: linear-gradient(
          to right,
          #F15A24 0%, #F15A24 20%,
          #7AC143 20%, #7AC143 40%,
          #00AEEF 40%, #00AEEF 60%,
          #EC008C 60%, #EC008C 80%,
          #2E3192 80%, #2E3192 100%
        ) !important;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
        z-index: 9999 !important;
        margin: 0 !important;
        padding: 0 !important;
      }
      tr { page-break-inside: avoid !important; }
      .cat-header-row { page-break-after: avoid !important; }
      .grp-header-row { page-break-after: avoid !important; }
      tfoot, .table-summary-tbody {
        display: table-row-group !important;
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }
      .table-summary-tbody tr {
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }
    }
  </style>
</head>
<body>
  <div class="header-row">
    <div class="header-titles">
      <h1>${title}</h1>
      <div class="subtitle">${subtitle}</div>
    </div>
    ${resolveExportAssetUrl(logoUrl) ? `
    <div class="header-logo">
      <img src="${escapeHtml(resolveExportAssetUrl(logoUrl))}" alt="Logo" class="doc-logo" />
    </div>` : ''}
  </div>

  <table>
    ${tableRows}
  </table>

  ${openingBalancesHtml}

  ${unbudgetedHtml}

  <div class="rainbow-footer"></div>

  <div class="no-print print-toolbar">
    <button type="button" class="btn-print" onclick="window.print()">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align: -2px; margin-right: 6px;"><path d="M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
      ${isEn ? 'Print / Save as PDF' : 'Drukuj / Zapisz jako PDF'}
    </button>
    <button type="button" class="btn-close" onclick="window.close()">
      ${isEn ? 'Close tab' : 'Zamknij kartę'}
    </button>
  </div>

  <style>
    .print-toolbar {
      position: fixed;
      bottom: 20px;
      right: 24px;
      z-index: 9999;
      display: flex;
      gap: 10px;
      background: rgba(15, 23, 42, 0.92);
      backdrop-filter: blur(8px);
      padding: 8px 12px;
      border-radius: 30px;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.3);
    }
    .print-toolbar button {
      padding: 8px 16px;
      font-size: 12px;
      font-weight: 600;
      border: none;
      border-radius: 20px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      transition: all 0.2s;
    }
    .btn-print { background: #00AEEF; color: #ffffff; }
    .btn-print:hover { background: #0098d4; }
    .btn-close { background: #334155; color: #cbd5e1; }
    .btn-close:hover { background: #475569; color: #ffffff; }
  </style>

  <script>
    window.addEventListener('DOMContentLoaded', function() {
      setTimeout(function() {
        try { window.print(); } catch (e) {}
      }, 450);
    });
  </script>
</body>
</html>`;
}

/**
 * Resolves relative asset paths (e.g. `assets/images/...`) against the app origin/base URI
 * so printable `blob:` documents can load logos reliably.
 */
export function resolveExportAssetUrl(url?: string): string {
  const clean = (url || '').trim();
  if (!clean) return '';
  if (/^(data:|blob:|https?:\/\/)/i.test(clean)) return clean;
  try {
    if (typeof document !== 'undefined' && document.baseURI) {
      return new URL(clean, document.baseURI).href;
    }
    if (typeof window !== 'undefined' && window.location?.origin) {
      return new URL(clean.startsWith('/') ? clean : `/${clean}`, window.location.origin).href;
    }
  } catch {
    // Fallback below
  }
  return clean;
}

/**
 * Triggers opening a printable window for saving as PDF or printing.
 */
export function openPrintablePdf(htmlContent: string): boolean {
  try {
    const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return true;
  } catch (err) {
    console.error('Failed to open printable window:', err);
    return false;
  }
}

export interface AmendmentDraftExportOptions {
  language?: BudgetExportLanguage;
  asOfDate?: string;
  resolutionNumber?: string;
  description?: string;
  dateFormat?: DateFormatOption;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  calculationMode?: 'NET' | 'GROSS';
  includeExecution?: boolean;
  organisationNamePl?: string;
  organisationNameEn?: string;
  logoUrl?: string;
  draftCategories?: DynamicBudgetCategory[];
}

/**
 * Generates CSV content containing ONLY the modified / edited lines of an amendment draft.
 */
export function generateAmendmentDraftCsvContent(
  budget: AnnualBudget,
  itemsDiff: BudgetAmendmentItem[],
  options?: AmendmentDraftExportOptions
): string {
  const lang = options?.language || 'pl';
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const includeExecution = options?.includeExecution !== false;
  const delim = ';';
  const numberDisplayFormat = options?.numberFormatMode || 'STANDARD';

  const escapeCsv = (val: string | number | null | undefined): string => {
    if (val === null || val === undefined) return '""';
    if (typeof val === 'number') {
      return Number.isFinite(val) ? `"${val}"` : '""';
    }
    const normalized = String(val).replace(/[\r\n]+/g, ' ');
    const neutralized = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(normalized) ? `'${normalized}` : normalized;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };

  const formatNumber = (num?: number): string => {
    if (numberDisplayFormat === 'ACCOUNTING' && (num || 0) < 0) {
      return `"${formatFinanceAmount(num || 0, 'ACCOUNTING', { locale: isEn ? 'en' : 'pl' })}"`;
    }
    const n = num ?? 0;
    return `"${n.toFixed(2).replace('.', ',')}"`;
  };

  const formatVar = (num?: number): string => {
    return `"${formatFinanceAmount(num || 0, numberDisplayFormat, { forceSign: true, locale: isEn ? 'en' : 'pl' })}"`;
  };

  const getChangeTypeLabel = (type?: string): string => {
    switch (type) {
      case 'ADD_LINE':
        return isEn ? 'New line' : isBoth ? 'Nowa pozycja / New line' : 'Nowa pozycja';
      case 'REMOVE_LINE':
        return isEn ? 'Removed' : isBoth ? 'Wykreślenie / Removed' : 'Wykreślenie';
      case 'RENAME_LINE':
        return isEn ? 'Renamed' : isBoth ? 'Zmiana nazwy / Renamed' : 'Zmiana nazwy';
      case 'MODIFY_LINE':
      default:
        return isEn ? 'Amount change' : isBoth ? 'Zmiana kwoty / Amount change' : 'Zmiana kwoty';
    }
  };

  const lines: string[] = [];

  // Title info
  const title = isEn
    ? `BUDGET AMENDMENT DRAFT ${budget.year}`
    : isBoth
    ? `PROJEKT ZMIANY BUDŻETU / BUDGET AMENDMENT DRAFT ${budget.year}`
    : `PROJEKT ZMIANY BUDŻETU ${budget.year}`;

  lines.push([escapeCsv(title)].join(delim));
  if (options?.resolutionNumber) {
    lines.push([escapeCsv(isEn ? `Resolution: ${options.resolutionNumber}` : `Uchwała: ${options.resolutionNumber}`)].join(delim));
  }
  const dateVal = options?.asOfDate || new Date().toISOString().substring(0, 10);
  const statusLine = isEn
    ? 'Status: AMENDMENT PROPOSAL'
    : isBoth
    ? 'Status: PROJEKT ZMIANY / AMENDMENT PROPOSAL'
    : 'Status: PROJEKT ZMIANY';
  if (includeExecution) {
    const dateLine = isEn ? `As of: ${dateVal}` : isBoth ? `Stan na dzień / As of: ${dateVal}` : `Stan na dzień: ${dateVal}`;
    lines.push([escapeCsv(`${dateLine} | ${statusLine}`)].join(delim));
  } else {
    lines.push([escapeCsv(statusLine)].join(delim));
  }
  lines.push('');

  // Headers
  const colNum = isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr';
  const colCode = isEn ? 'Code' : isBoth ? 'Kod / Code' : 'Kod';
  const colPath = isEn ? 'Category / Group' : isBoth ? 'Kategoria / Grupa / Category' : 'Kategoria / Grupa';
  const colName = isEn ? 'Line Name' : isBoth ? 'Nazwa pozycji / Line Name' : 'Nazwa pozycji';
  const colType = isEn ? 'Change Type' : isBoth ? 'Typ zmiany / Change Type' : 'Typ zmiany';
  const colPrev = isEn ? 'Current Plan [PLN]' : isBoth ? 'Dotychczasowy plan [PLN] / Current' : 'Dotychczasowy plan [PLN]';
  const colProp = isEn ? 'Proposed Plan [PLN]' : isBoth ? 'Proponowany plan [PLN] / Proposed' : 'Proponowany plan [PLN]';
  const colDelta = isEn ? 'Difference [PLN]' : isBoth ? 'Różnica [PLN] / Difference' : 'Różnica [PLN]';
  const colAct = isEn ? 'Execution [PLN]' : isBoth ? 'Wykonanie [PLN] / Execution' : 'Wykonanie [PLN]';
  const colJust = isEn ? 'Justification' : isBoth ? 'Uzasadnienie / Justification' : 'Uzasadnienie';

  const headerCells = [
    escapeCsv(colNum),
    escapeCsv(colCode),
    escapeCsv(colPath),
    escapeCsv(colName),
    escapeCsv(colType),
    escapeCsv(colPrev),
    escapeCsv(colProp),
    escapeCsv(colDelta),
    ...(includeExecution ? [escapeCsv(colAct)] : []),
    escapeCsv(colJust)
  ];
  lines.push(headerCells.join(delim));

  let totPrev = 0;
  let totProp = 0;
  let totDelta = 0;
  let totAct = 0;

  for (const it of itemsDiff || []) {
    const code = it.budgetCode || it.lineCode || '—';
    const lineNum = it.lineNumber || '';
    const path = resolveAmendmentItemCategoryPathInfo(budget, it, lang, options?.draftCategories).fullPath;
    const name = getLangText(it.lineName, lang);
    const changeType = getChangeTypeLabel(it.changeType);
    const prev = it.previousAmount || it.currentAmount || 0;
    const prop = it.proposedAmount ?? (prev + (it.deltaAmount || 0));
    const delta = it.deltaAmount ?? (prop - prev);
    const act = it.actualAmountAtTime || 0;
    const just = it.explanation || it.justification || '';

    totPrev += prev;
    totProp += prop;
    totDelta += delta;
    totAct += act;

    lines.push([
      escapeCsv(lineNum),
      escapeCsv(code),
      escapeCsv(path),
      escapeCsv(name),
      escapeCsv(changeType),
      formatNumber(prev),
      formatNumber(prop),
      formatVar(delta),
      ...(includeExecution ? [formatNumber(act)] : []),
      escapeCsv(just)
    ].join(delim));
  }

  // Summary row
  lines.push('');
  lines.push([
    escapeCsv(isEn ? 'TOTAL DELTA' : isBoth ? 'PODSUMOWANIE ZMIAN / TOTAL DELTA' : 'PODSUMOWANIE ZMIAN'),
    '',
    '',
    '',
    '',
    formatNumber(totPrev),
    formatNumber(totProp),
    formatVar(totDelta),
    ...(includeExecution ? [formatNumber(totAct)] : []),
    ''
  ].join(delim));

  return lines.join('\r\n');
}

/**
 * Generates an official HTML/PDF report containing ONLY the modified lines of an amendment draft,
 * based strictly on the standard annual budget export formatting and styles.
 */
export function generateAmendmentDraftHtmlReport(
  budget: AnnualBudget,
  itemsDiff: BudgetAmendmentItem[],
  options?: AmendmentDraftExportOptions
): string {
  const yr = budget.year || new Date().getFullYear();
  const lang = options?.language || 'pl';
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const includeExecution = options?.includeExecution !== false;
  const dateFormat = options?.dateFormat || DEFAULT_DATE_FORMAT;
  const rawDateStr = options?.asOfDate || new Date().toISOString().substring(0, 10);
  const dateStr = formatDateOption(rawDateStr, dateFormat);
  const logoUrl = options?.logoUrl;

  const orgPl = options?.organisationNamePl || 'ESN Polska';
  const orgEn = options?.organisationNameEn || 'ESN Poland';

  const title = isEn
    ? `${orgEn} Budget Amendment Proposal ${yr}`
    : isBoth
    ? `Projekt Zmiany Budżetu ${orgPl} ${yr} / ${orgEn} Budget Amendment Proposal ${yr}`
    : `Projekt Zmiany Budżetu ${orgPl} ${yr}`;

  const statusLabel = isEn
    ? 'Status: <strong>AMENDMENT PROPOSAL</strong>'
    : isBoth
    ? 'Status: <strong>PROJEKT ZMIANY / AMENDMENT PROPOSAL</strong>'
    : 'Status: <strong>PROJEKT ZMIANY</strong>';

  const subtitleParts: string[] = [];
  if (includeExecution) {
    subtitleParts.push(
      isEn
        ? `As of: <strong>${dateStr}</strong>`
        : isBoth
        ? `Stan na dzień / As of: <strong>${dateStr}</strong>`
        : `Stan na dzień: <strong>${dateStr}</strong>`
    );
  }
  subtitleParts.push(statusLabel);
  if (options?.resolutionNumber) {
    subtitleParts.push(formatResolutionString(options.resolutionNumber, rawDateStr, lang, dateFormat));
  }

  const subtitle = subtitleParts.join(' | ');

  const numberDisplayFormat = options?.numberFormatMode || 'STANDARD';

  const formatPln = (num: number | undefined | null) => {
    if (numberDisplayFormat === 'ACCOUNTING' && (num || 0) < 0) {
      return formatFinanceAmount(num || 0, 'ACCOUNTING', {
        currency: 'PLN',
        locale: isEn ? 'en' : 'pl'
      });
    }
    return (num || 0).toLocaleString(isEn ? 'en-US' : 'pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' PLN';
  };

  const formatPlnWithSign = (num: number | undefined | null) => {
    return formatFinanceAmount(num || 0, numberDisplayFormat, {
      currency: 'PLN',
      forceSign: true,
      locale: isEn ? 'en' : 'pl'
    });
  };

  const escapeHtml = (str?: string): string => {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  };

  const typeRev = isEn ? 'REVENUES' : isBoth ? 'PRZYCHODY / REVENUES' : 'PRZYCHODY';
  const typeExp = isEn ? 'EXPENSES' : isBoth ? 'KOSZTY / EXPENSES' : 'KOSZTY';

  const totalRevLabel = isEn ? 'TOTAL REVENUE' : isBoth ? 'PRZYCHODY RAZEM / TOTAL REVENUE' : 'PRZYCHODY RAZEM';
  const totalExpLabel = isEn ? 'TOTAL EXPENSE' : isBoth ? 'KOSZTY RAZEM / TOTAL EXPENSE' : 'KOSZTY RAZEM';
  const netResultLabel = isEn
    ? 'NET RESULT'
    : isBoth
    ? 'WYNIK NETTO / NET RESULT'
    : 'WYNIK NETTO';

  const colNum = isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr';
  const colItem = isEn ? 'Category / Group / Line' : isBoth ? 'Kategoria / Grupa / Linia (Category / Group / Line)' : 'Kategoria / Grupa / Linia';
  const colCur = isEn ? 'Current Plan [PLN]' : isBoth ? 'Dotychczasowy plan / Current [PLN]' : 'Dotychczasowy plan [PLN]';
  const colProp = isEn ? 'Proposed Plan [PLN]' : isBoth ? 'Proponowany plan / Proposed [PLN]' : 'Proponowany plan [PLN]';
  const colDelta = isEn ? 'Difference [PLN]' : isBoth ? 'Różnica / Delta [PLN]' : 'Różnica [PLN]';
  const colAct = isEn ? 'Execution [PLN]' : isBoth ? 'Wykonanie / Execution [PLN]' : 'Wykonanie [PLN]';
  const colJust = isEn ? 'Justification' : isBoth ? 'Uzasadnienie / Justification' : 'Uzasadnienie';

  // Deltas
  const revItems = (itemsDiff || []).filter((it) => it.type === 'REVENUE');
  const expItems = (itemsDiff || []).filter((it) => it.type === 'EXPENSE');

  const revDelta = revItems.reduce((acc, it) => acc + (it.deltaAmount ?? it.difference ?? 0), 0);
  const expDelta = expItems.reduce((acc, it) => acc + (it.deltaAmount ?? it.difference ?? 0), 0);
  const netDelta = revDelta - expDelta;

  const baseBudRev = budget.totalBudgetedRevenue || 0;
  const propBudRev = baseBudRev + revDelta;
  const totalActRev = budget.totalActualRevenue || 0;

  const baseBudExp = budget.totalBudgetedExpense || 0;
  const propBudExp = baseBudExp + expDelta;
  const totalActExp = budget.totalActualExpense || 0;

  const baseNet = budget.budgetedNetResult || 0;
  const propNet = baseNet + netDelta;
  const totalActNet = budget.actualNetResult || 0;

  // Group itemsDiff by Category and Section
  interface CatGroup {
    catNum: string;
    catName: string;
    revenues: BudgetAmendmentItem[];
    expenses: BudgetAmendmentItem[];
  }

  const catMap = new Map<string, CatGroup>();

  for (const it of itemsDiff || []) {
    const resolvedPath = resolveAmendmentItemCategoryPathInfo(budget, it, lang, options?.draftCategories);
    const catName = resolvedPath.catName;

    let catNum = resolvedPath.catNum;
    if (it.lineNumber && /^\d+\./.test(it.lineNumber)) {
      catNum = it.lineNumber.split('.')[0];
    }

    if (!catMap.has(catName)) {
      catMap.set(catName, { catNum, catName, revenues: [], expenses: [] });
    } else if (catNum && !catMap.get(catName)!.catNum) {
      catMap.get(catName)!.catNum = catNum;
    }

    const grp = catMap.get(catName)!;
    if (it.type === 'REVENUE') {
      grp.revenues.push(it);
    } else {
      grp.expenses.push(it);
    }
  }

  const renderSectionRows = (items: BudgetAmendmentItem[], secType: 'REVENUE' | 'EXPENSE', catNum: string): string => {
    if (!items || items.length === 0) return '';
    const isRev = secType === 'REVENUE';
    const secCur = items.reduce((s, it) => s + (it.previousAmount || it.currentAmount || 0), 0);
    const secProp = items.reduce((s, it) => s + (it.proposedAmount ?? ((it.previousAmount || 0) + (it.deltaAmount || 0))), 0);
    const secDelta = items.reduce((s, it) => s + (it.deltaAmount ?? it.difference ?? 0), 0);
    const secAct = items.reduce((s, it) => s + (it.actualAmountAtTime || 0), 0);

    const deltaColor = isRev
      ? (secDelta < 0 ? '#dc2626' : '#16a34a')
      : (secDelta > 0 ? '#dc2626' : '#16a34a');

    const secNum = catNum ? `${catNum}.${isRev ? 'A' : 'B'}` : '';

    let html = `
      <tr class="sec-header-row ${isRev ? 'rev' : 'exp'}">
        <td class="num-cell" style="font-weight: 700;">${escapeHtml(secNum)}</td>
        <td>
          <span class="badge ${isRev ? 'badge-rev' : 'badge-exp'}">${isRev ? typeRev : typeExp}</span>
        </td>
        <td style="text-align: right; font-weight: 700;">${formatPln(secCur)}</td>
        <td style="text-align: right; font-weight: 700;">${formatPln(secProp)}</td>
        <td style="text-align: right; font-weight: 700; color: ${deltaColor};">${formatPlnWithSign(secDelta)}</td>
        ${includeExecution ? `<td style="text-align: right; font-weight: 700;">${formatPln(secAct)}</td>` : ''}
        <td></td>
      </tr>
    `;

    for (const it of items) {
      const lineNum = it.lineNumber || '—';
      const name = getLangText(it.lineName, lang);
      const prev = it.previousAmount ?? it.currentAmount ?? 0;
      const prop = it.proposedAmount ?? (prev + (it.deltaAmount || 0));
      const delta = it.deltaAmount ?? it.difference ?? (prop - prev);
      const act = it.actualAmountAtTime || 0;
      const just = it.explanation || it.justification || '';

      const groupSubpath = resolveAmendmentItemCategoryPathInfo(budget, it, lang, options?.draftCategories).groupSubpath;

      let changeBadge = '';
      if (it.changeType === 'ADD_LINE') {
        changeBadge = `<span class="badge badge-rev" style="margin-left: 6px; font-size: 8px;">${isEn ? 'NEW' : isBoth ? 'NOWA / NEW' : 'NOWA'}</span>`;
      } else if (it.changeType === 'REMOVE_LINE') {
        changeBadge = `<span class="badge badge-exp" style="margin-left: 6px; font-size: 8px;">${isEn ? 'REMOVED' : isBoth ? 'USUNIĘTO / REMOVED' : 'USUNIĘTO'}</span>`;
      } else if (it.changeType === 'RENAME_LINE') {
        changeBadge = `<span class="badge" style="background: #e0f2fe; color: #0369a1; margin-left: 6px; font-size: 8px;">${isEn ? 'RENAMED' : isBoth ? 'NAZWA / RENAMED' : 'NAZWA'}</span>`;
      }

      const lineDeltaColor = isRev
        ? (delta < 0 ? '#dc2626' : delta > 0 ? '#16a34a' : '#64748b')
        : (delta > 0 ? '#dc2626' : delta < 0 ? '#16a34a' : '#64748b');

      html += `
        <tr>
          <td class="num-cell" style="font-weight: 600;">${escapeHtml(lineNum)}</td>
          <td>
            ${groupSubpath ? `<div style="font-size: 10px; color: #64748b; margin-bottom: 1px;">${escapeHtml(groupSubpath)}</div>` : ''}
            <div>
              ${escapeHtml(name)}
              ${changeBadge}
            </div>
          </td>
          <td style="text-align: right;">${formatPln(prev)}</td>
          <td style="text-align: right; font-weight: 600;">${formatPln(prop)}</td>
          <td style="text-align: right; font-weight: 700; color: ${lineDeltaColor};">${formatPlnWithSign(delta)}</td>
          ${includeExecution ? `<td style="text-align: right; color: #64748b;">${formatPln(act)}</td>` : ''}
          <td style="font-size: 10px; color: #475569;">${escapeHtml(just)}</td>
        </tr>
      `;
    }

    return html;
  };

  let bodyRows = '';
  const totalTableCols = includeExecution ? 7 : 6;
  if (catMap.size === 0) {
    const emptyMsg = isEn
      ? 'No lines modified in this amendment draft.'
      : isBoth
      ? 'Brak zmodyfikowanych pozycji w projekcie zmiany / No lines modified in this amendment draft.'
      : 'Brak zmodyfikowanych pozycji w projekcie zmiany.';
    bodyRows = `<tr><td colspan="${totalTableCols}" style="text-align: center; padding: 24px; color: #94a3b8;">${emptyMsg}</td></tr>`;
  } else {
    for (const grp of catMap.values()) {
      bodyRows += `
        <tr class="cat-header-row">
          <td class="num-cell" style="font-weight: 700;">${escapeHtml(grp.catNum)}</td>
          <td colspan="${totalTableCols - 1}">
            <strong>${escapeHtml(grp.catName)}</strong>
          </td>
        </tr>
        ${renderSectionRows(grp.revenues, 'REVENUE', grp.catNum)}
        ${renderSectionRows(grp.expenses, 'EXPENSE', grp.catNum)}
      `;
    }
  }

  const tableHtml = `
    <thead>
      <tr>
        <th style="width: 68px;">${colNum}</th>
        <th>${colItem}</th>
        <th style="text-align: right; width: 130px;">${colCur}</th>
        <th style="text-align: right; width: 130px;">${colProp}</th>
        <th style="text-align: right; width: 120px;">${colDelta}</th>
        ${includeExecution ? `<th style="text-align: right; width: 120px;">${colAct}</th>` : ''}
        <th>${colJust}</th>
      </tr>
    </thead>
    <tbody>
      ${bodyRows}
    </tbody>
    <tbody class="table-summary-tbody">
      <tr style="background: #f8fafc; border-top: 2px solid #cbd5e1; font-weight: 700;">
        <td colspan="2">${totalRevLabel}</td>
        <td style="text-align: right;">${formatPln(baseBudRev)}</td>
        <td style="text-align: right;">${formatPln(propBudRev)}</td>
        <td style="text-align: right; color: ${revDelta < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(revDelta)}</td>
        ${includeExecution ? `<td style="text-align: right;">${formatPln(totalActRev)}</td>` : ''}
        <td></td>
      </tr>
      <tr style="background: #f8fafc; font-weight: 700;">
        <td colspan="2">${totalExpLabel}</td>
        <td style="text-align: right;">${formatPln(baseBudExp)}</td>
        <td style="text-align: right;">${formatPln(propBudExp)}</td>
        <td style="text-align: right; color: ${expDelta > 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(expDelta)}</td>
        ${includeExecution ? `<td style="text-align: right;">${formatPln(totalActExp)}</td>` : ''}
        <td></td>
      </tr>
      <tr style="background: #e2e8f0; font-weight: 700; border-top: 1px solid #cbd5e1; border-bottom: 2px solid #94a3b8;">
        <td colspan="2">${netResultLabel}</td>
        <td style="text-align: right;">${formatPlnWithSign(baseNet)}</td>
        <td style="text-align: right;">${formatPlnWithSign(propNet)}</td>
        <td style="text-align: right; color: ${netDelta < 0 ? '#dc2626' : '#16a34a'};">${formatPlnWithSign(netDelta)}</td>
        ${includeExecution ? `<td style="text-align: right;">${formatPlnWithSign(totalActNet)}</td>` : ''}
        <td></td>
      </tr>
    </tbody>
  `;

  return `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'pl'}">
<head>
  <meta charset="UTF-8">
  <base href="${typeof window !== 'undefined' ? window.location.origin : ''}/">
  <title>${escapeHtml(title)}</title>
  <style>
    @page {
      size: A4 landscape;
      margin: 12mm 12mm 16mm 12mm;
    }
    * {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      background: #ffffff;
      margin: 0;
      padding: 20px 20px 30px 20px;
      font-size: 12px;
      line-height: 1.4;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .rainbow-footer {
      position: fixed !important;
      bottom: 0 !important;
      left: 0 !important;
      right: 0 !important;
      width: 100% !important;
      height: 5px !important;
      background: linear-gradient(
        to right,
        #F15A24 0%, #F15A24 20%,
        #7AC143 20%, #7AC143 40%,
        #00AEEF 40%, #00AEEF 60%,
        #EC008C 60%, #EC008C 80%,
        #2E3192 80%, #2E3192 100%
      ) !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      z-index: 9999 !important;
      margin: 0 !important;
      padding: 0 !important;
    }

    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 20px;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 12px;
    }
    .header-titles h1 {
      margin: 0 0 4px 0;
      font-size: 20px;
      color: #0f172a;
    }
    .header-titles .subtitle {
      font-size: 12px;
      color: #64748b;
    }
    .header-logo {
      text-align: right;
    }
    .doc-logo {
      max-height: 55px;
      max-width: 220px;
      object-fit: contain;
      display: block;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 24px;
      font-size: 11px;
    }
    th {
      background: #f1f5f9;
      color: #334155;
      text-align: left;
      padding: 6px 8px;
      font-weight: 600;
      border-bottom: 2px solid #cbd5e1;
    }
    td {
      padding: 5px 8px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: middle;
    }
    tfoot td, .table-summary-tbody td {
      padding: 6px 8px;
    }
    tfoot, .table-summary-tbody {
      display: table-row-group;
    }
    .cat-header-row td {
      background: #f8fafc;
      font-size: 12px;
      font-weight: 600;
      padding-top: 8px;
      padding-bottom: 8px;
      border-top: 2px solid #e2e8f0;
    }
    .grp-header-row td {
      background: #ffffff;
      color: #475569;
      font-weight: 600;
      font-size: 11px;
    }
    .num-cell {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      color: #334155;
      font-size: 11px;
    }
    code {
      font-family: monospace;
      font-weight: 600;
      background: #f1f5f9;
      padding: 2px 4px;
      border-radius: 4px;
      font-size: 10px;
      white-space: nowrap;
    }
    .badge {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
      margin-right: 6px;
    }
    .badge-rev { background: #dcfce7; color: #166534; }
    .badge-exp { background: #fee2e2; color: #991b1b; }
    .badge-cat {
      background: #0f172a;
      color: #ffffff;
      font-weight: 800;
      border-radius: 4px;
      padding: 2px 7px;
      margin-right: 6px;
    }
    .sec-header-row td {
      background: #f8fafc;
      font-size: 11px;
      border-top: 1px solid #e2e8f0;
      border-bottom: 1px solid #e2e8f0;
      padding-top: 6px;
      padding-bottom: 6px;
    }
    .sec-header-row.rev td:first-child {
      box-shadow: inset 4px 0 0 #16a34a;
    }
    .sec-header-row.exp td:first-child {
      box-shadow: inset 4px 0 0 #dc2626;
    }

    @media print {
      * {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      body {
        padding: 0 !important;
        margin: 0 !important;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      .no-print { display: none !important; }
      .rainbow-footer {
        position: fixed !important;
        bottom: 0 !important;
        left: 0 !important;
        right: 0 !important;
        width: 100% !important;
        height: 5px !important;
        background: linear-gradient(
          to right,
          #F15A24 0%, #F15A24 20%,
          #7AC143 20%, #7AC143 40%,
          #00AEEF 40%, #00AEEF 60%,
          #EC008C 60%, #EC008C 80%,
          #2E3192 80%, #2E3192 100%
        ) !important;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
        z-index: 9999 !important;
        margin: 0 !important;
        padding: 0 !important;
      }
      tr { page-break-inside: avoid !important; }
      .cat-header-row { page-break-after: avoid !important; }
      .grp-header-row { page-break-after: avoid !important; }
      tfoot, .table-summary-tbody {
        display: table-row-group !important;
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }
      .table-summary-tbody tr {
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }
    }
  </style>
</head>
<body>
  <div class="header-row">
    <div class="header-titles">
      <h1>${title}</h1>
      <div class="subtitle">${subtitle}</div>
    </div>
    ${resolveExportAssetUrl(logoUrl) ? `
    <div class="header-logo">
      <img src="${escapeHtml(resolveExportAssetUrl(logoUrl))}" alt="Logo" class="doc-logo" />
    </div>` : ''}
  </div>

  <table>
    ${tableHtml}
  </table>

  ${options?.description ? `
  <div style="margin-top: 16px; padding: 10px 14px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; font-size: 11px;">
    <strong>${isEn ? 'Justification / Resolution notes:' : isBoth ? 'Uzasadnienie / Justification:' : 'Uzasadnienie / opis projektu zmiany:'}</strong>
    <p style="margin: 4px 0 0 0; color: #475569;">${escapeHtml(options.description)}</p>
  </div>
  ` : ''}

  <div class="rainbow-footer"></div>

  <div class="no-print print-toolbar">
    <button type="button" class="btn-print" onclick="window.print()">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align: -2px; margin-right: 6px;"><path d="M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
      ${isEn ? 'Print / Save as PDF' : isBoth ? 'Drukuj / Print PDF' : 'Drukuj / Zapisz jako PDF'}
    </button>
    <button type="button" class="btn-close" onclick="window.close()">
      ${isEn ? 'Close tab' : isBoth ? 'Zamknij / Close' : 'Zamknij kartę'}
    </button>
  </div>

  <style>
    .print-toolbar {
      position: fixed;
      bottom: 20px;
      right: 24px;
      z-index: 9999;
      display: flex;
      gap: 10px;
      background: rgba(15, 23, 42, 0.92);
      backdrop-filter: blur(8px);
      padding: 8px 12px;
      border-radius: 30px;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.3);
    }
    .print-toolbar button {
      padding: 8px 16px;
      font-size: 12px;
      font-weight: 600;
      border: none;
      border-radius: 20px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      transition: all 0.2s;
    }
    .btn-print { background: #00AEEF; color: #ffffff; }
    .btn-print:hover { background: #0098d4; }
    .btn-close { background: #334155; color: #cbd5e1; }
    .btn-close:hover { background: #475569; color: #ffffff; }
  </style>

  <script>
    window.addEventListener('DOMContentLoaded', function() {
      setTimeout(function() {
        try { window.print(); } catch (e) {}
      }, 450);
    });
  </script>
</body>
</html>`;
}
