import { FinancesService } from '../../../services/finances.service';
import { FinancesStateService } from '../../../services/finances-state.service';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { DateFormatOption } from '@models/configurations.model';
import { applySectionExecutionForYear } from '@models/section-execution.util';
import { DocumentCompensationRecord, getCompensationEffectiveDate } from '@models/subledgers.model';
import {
  BudgetExportLanguage,
  computeCurrentBankBalances,
  computeSectionReservesBalance,
  computeSectionReservesStartingBalance,
  computeUnbudgetedCashFlows,
  fetchNbpEurRateBeforeDate
} from '../subtabs/budget/budget-export.util';
import { FullCashflowXlsxInput, generateFullCashflowXlsxBuffer } from './cashflow-xlsx-export.util';

export interface LoadAndGenerateCashflowXlsxParams {
  financesService: FinancesService;
  stateService: FinancesStateService;
  year: number;
  asOfDate: string;
  lang: BudgetExportLanguage;
  calculationMode: 'NET' | 'GROSS';
  numberDisplayFormat: 'STANDARD' | 'ACCOUNTING';
  dateFormat?: DateFormatOption;
  budgetOrgName?: { en?: string; pl?: string };
}

async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await new Promise((res) => setTimeout(res, 250 * (i + 1)));
      }
    }
  }
  const msg = lastErr?.message || String(lastErr || 'Unknown error');
  console.error(`[cashflow-xlsx-loader] Failed loading "${label}":`, lastErr);
  throw new Error(`Nie udało się pobrać danych (${label}): ${msg}`);
}

async function loadAllTransactionsWithFallback(
  financesService: FinancesService,
  year: number
): Promise<BankTransactionRecord[]> {
  try {
    return await withRetry(`transactions:${year}`, () => financesService.getTransactions(year), 2);
  } catch (primaryErr) {
    console.warn(`[cashflow-xlsx-loader] Falling back to paginated transactions fetch for ${year}`, primaryErr);
    const byId = new Map<string, BankTransactionRecord>();
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const res = await withRetry(`transactionsPage:${year}:${page}`, () =>
        financesService.getTransactionsPage(year, { page, pageSize: 200, sortOrder: 'asc' })
      );
      for (const tx of res.items || []) {
        if (tx?.id) byId.set(tx.id, tx);
      }
      totalPages = Math.max(1, Number(res.totalPages) || 1);
      page++;
    }
    return Array.from(byId.values());
  }
}

async function loadAllDocumentsWithFallback(
  financesService: FinancesService,
  year: number
): Promise<DocumentRecord[]> {
  try {
    return await withRetry(
      `documents:${year}`,
      () => financesService.getDocuments(year, { skipSign: true }),
      2
    );
  } catch (primaryErr) {
    console.warn(`[cashflow-xlsx-loader] Falling back to paginated documents fetch for ${year}`, primaryErr);
    const byId = new Map<string, DocumentRecord>();
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const res = await withRetry(`documentsPage:${year}:${page}`, () =>
        financesService.getDocumentsPage(year, { page, pageSize: 200, sortOrder: 'asc' })
      );
      for (const doc of res.items || []) {
        if (doc?.id) byId.set(doc.id, doc);
      }
      totalPages = Math.max(1, Number(res.totalPages) || 1);
      page++;
    }
    return Array.from(byId.values());
  }
}

async function runWithConcurrencyLimit<T>(tasks: Array<() => Promise<T>>, concurrency = 3): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++;
      results[idx] = await tasks[idx]();
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Loads all cashflow data domains for `year` with bounded concurrency, retries, and
 * paginated fallbacks, computes point-in-time balances as of `asOfDate`, and builds
 * the 19-sheet XLSX workbook buffer.
 */
export async function loadAndGenerateFullCashflowXlsx(
  params: LoadAndGenerateCashflowXlsxParams
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const {
    financesService,
    stateService,
    year,
    asOfDate,
    lang,
    calculationMode,
    numberDisplayFormat,
    dateFormat,
    budgetOrgName
  } = params;

  const todayIso = new Date().toISOString().split('T')[0];
  const cutoffIso = (asOfDate || todayIso).substring(0, 10);
  const needsHistoricalSections = cutoffIso < todayIso;

  const canBudget = stateService.canAccessSubtab('BUDGET');
  const canDocs = stateService.canAccessSubtab('DOCUMENTS');
  const canTx = stateService.canAccessSubtab('TRANSACTIONS');
  const canFiscal = stateService.canAccessSubtab('FISCAL');
  const canSubBudgets = stateService.canAccessSubtab('SUB_BUDGETS');
  const canAdvances = stateService.canAccessSubtab('ADVANCES');
  const canDelegations = stateService.canAccessSubtab('DELEGATIONS');
  const canSections = stateService.canAccessSubtab('SECTIONS');
  const canInternal = stateService.canAccessSubtab('INTERNAL');
  const canDeposits = stateService.canAccessSubtab('DEPOSITS');

  const [
    nbpRate,
    budget,
    documents,
    docsPrev,
    docsNext,
    compensationsRaw,
    compensationsPrev,
    compensationsNext,
    fiscalReports,
    transactions,
    txsPrev,
    txsNext,
    meetings,
    meetingFolders,
    advances,
    delegations,
    sections,
    transfers,
    deposits
  ] = (await runWithConcurrencyLimit<any>(
    [
      () => fetchNbpEurRateBeforeDate(cutoffIso).catch(() => null),
      () =>
        canBudget
          ? withRetry(`budget:${year}`, () =>
              financesService
                .getBudget(year, needsHistoricalSections ? { asOfDate: cutoffIso } : undefined)
                .catch(() => null)
            )
          : Promise.resolve(null),
      () => (canDocs ? loadAllDocumentsWithFallback(financesService, year) : Promise.resolve([])),
      () =>
        canDocs
          ? withRetry(`documents:${year - 1}`, () => financesService.getDocuments(year - 1, { skipSign: true })).catch(() => [])
          : Promise.resolve([]),
      () =>
        canDocs
          ? withRetry(`documents:${year + 1}`, () => financesService.getDocuments(year + 1, { skipSign: true })).catch(() => [])
          : Promise.resolve([]),
      () => (canDocs ? withRetry(`compensations:${year}`, () => financesService.getCompensations(year)) : Promise.resolve([])),
      () =>
        canDocs
          ? withRetry(`compensations:${year - 1}`, () => financesService.getCompensations(year - 1)).catch(() => [])
          : Promise.resolve([]),
      () =>
        canDocs
          ? withRetry(`compensations:${year + 1}`, () => financesService.getCompensations(year + 1)).catch(() => [])
          : Promise.resolve([]),
      () => (canFiscal ? withRetry(`fiscalReports:${year}`, () => financesService.getFiscalReports(year)) : Promise.resolve([])),
      () => (canTx ? loadAllTransactionsWithFallback(financesService, year) : Promise.resolve([])),
      () => (canTx ? loadAllTransactionsWithFallback(financesService, year - 1).catch(() => []) : Promise.resolve([])),
      () => (canTx ? loadAllTransactionsWithFallback(financesService, year + 1).catch(() => []) : Promise.resolve([])),
      () => (canSubBudgets ? withRetry(`meetings:${year}`, () => financesService.getMeetings(year)) : Promise.resolve([])),
      () => (canSubBudgets ? withRetry(`meetingFolders:${year}`, () => financesService.getMeetingFolders(year)) : Promise.resolve([])),
      () => (canAdvances ? withRetry(`advances:${year}`, () => financesService.getAdvances(year)) : Promise.resolve([])),
      () =>
        canDelegations
          ? withRetry(`delegations:${year}`, () => financesService.getDelegations(year, { skipSign: true }))
          : Promise.resolve([]),
      () => (canSections ? withRetry(`sections:${year}`, () => financesService.getSections(year)) : Promise.resolve([])),
      () => (canInternal ? withRetry(`transfers:${year}`, () => financesService.getTransfers(year)) : Promise.resolve([])),
      () => (canDeposits ? withRetry(`deposits:${year}`, () => financesService.getDeposits(year)) : Promise.resolve([]))
    ],
    3
  )) as [
    any,
    any,
    DocumentRecord[],
    DocumentRecord[],
    DocumentRecord[],
    DocumentCompensationRecord[],
    DocumentCompensationRecord[],
    DocumentCompensationRecord[],
    any[],
    BankTransactionRecord[],
    BankTransactionRecord[],
    BankTransactionRecord[],
    any[],
    any[],
    any[],
    any[],
    any[],
    any[],
    any[]
  ];

  const fallbackEurRate = Number(budget?.openingBalances?.eurExchangeRate) || 1;
  const effectiveEurRate = Number(nbpRate?.rate) || fallbackEurRate;
  const isGrossMode = calculationMode === 'GROSS';

  const yearPrefix = `${year}-`;
  const compMap = new Map<string, DocumentCompensationRecord>();
  for (const c of [...(compensationsRaw || []), ...(compensationsPrev || []), ...(compensationsNext || [])]) {
    if (!c?.id || compMap.has(c.id)) continue;
    const touchesYear =
      c.year === year ||
      (c.costItems || []).some((i) => i.year === year) ||
      (c.revenueItems || []).some((i) => i.year === year) ||
      getCompensationEffectiveDate(c).startsWith(yearPrefix);
    if (touchesYear) compMap.set(c.id, c);
  }
  const compensations = Array.from(compMap.values());

  let computedSections = sections || [];
  let sectionReservesPln: number | undefined;
  let sectionReservesOpeningPln: number | undefined;
  if (sections && sections.length > 0) {
    sectionReservesOpeningPln = computeSectionReservesStartingBalance(year, sections);
    if (needsHistoricalSections) {
      const combinedDocs = [...(documents || []), ...(docsPrev || []), ...(docsNext || [])];
      const filteredDocs = combinedDocs.filter((d) => {
        const dt = (d.saleDate || d.issuedOn || '').substring(0, 10);
        return !dt || dt <= cutoffIso;
      });
      const filteredTxs = (transactions || []).filter((t) => {
        const dt = (t.bookingDate || t.operationDate || '').substring(0, 10);
        return !dt || dt <= cutoffIso;
      });
      const filteredTransfers = (transfers || []).filter((tr) => {
        const dt = (tr.date || tr.transferDate || '').substring(0, 10);
        return !dt || dt <= cutoffIso;
      });
      const filteredDelegations = (delegations || []).filter((del) => {
        const dt = (del.receivedDate || del.startDate || '').substring(0, 10);
        return !dt || dt <= cutoffIso;
      });
      const visibleRaw = sections.filter(
        (s) => !(s?.deactivatedAtYear && s.deactivatedAtYear < year && !s.isActive)
      );
      if (visibleRaw.length > 0) {
        computedSections = applySectionExecutionForYear(
          {
            year,
            sections: visibleRaw,
            documents: filteredDocs,
            transactions: filteredTxs,
            transfers: filteredTransfers,
            delegations: filteredDelegations,
            isGrossMode,
            fallbackEurRate: effectiveEurRate
          },
          new Map()
        ).computedSections;
      }
      sectionReservesPln = computeSectionReservesBalance(year, computedSections);
    } else {
      sectionReservesPln = computeSectionReservesBalance(year, sections);
    }
  }

  const currentBalances = computeCurrentBankBalances(
    budget,
    transactions,
    deposits,
    nbpRate,
    cutoffIso,
    sectionReservesPln,
    sectionReservesOpeningPln
  );

  const unbudgetedCashFlows = computeUnbudgetedCashFlows(transactions, effectiveEurRate, cutoffIso);

  const input: FullCashflowXlsxInput = {
    year,
    asOfDate: cutoffIso,
    lang,
    calculationMode,
    numberDisplayFormat,
    dateFormat,
    budgetOrgName,
    fallbackEurRate,
    budget,
    currentBalances,
    unbudgetedCashFlows,
    documents,
    lookupDocuments: [...(docsPrev || []), ...(docsNext || [])],
    compensations,
    fiscalReports,
    transactions,
    lookupTransactions: [...(txsPrev || []), ...(txsNext || [])],
    meetings,
    meetingFolders,
    advances,
    delegations,
    sections: computedSections,
    transfers,
    deposits
  };

  return await generateFullCashflowXlsxBuffer(input);
}
