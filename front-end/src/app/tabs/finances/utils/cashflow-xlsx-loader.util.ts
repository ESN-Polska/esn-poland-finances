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
import {
  ALL_CASHFLOW_SHEET_IDS,
  CashflowSheetId,
  FullCashflowXlsxInput,
  generateFullCashflowXlsxBuffer
} from './cashflow-xlsx-export.util';
import { retryAsync, runWithConcurrencyLimit } from './async-queue.util';

export type CashflowXlsxProgressDomain =
  | 'nbpRate'
  | 'budget'
  | 'documents'
  | 'compensations'
  | 'fiscalReports'
  | 'transactions'
  | 'meetings'
  | 'meetingFolders'
  | 'advances'
  | 'delegations'
  | 'sections'
  | 'transfers'
  | 'deposits';

export interface CashflowXlsxProgress {
  phase: 'LOADING_DATA' | 'GENERATING_XLSX';
  current: number;
  total: number;
  currentDomain?: CashflowXlsxProgressDomain;
  currentLabel?: string;
}

export interface LoadAndGenerateCashflowXlsxParams {
  financesService: FinancesService;
  stateService: FinancesStateService;
  year: number;
  asOfDate: string;
  lang: BudgetExportLanguage;
  selectedSheets?: CashflowSheetId[];
  calculationMode: 'NET' | 'GROSS';
  numberDisplayFormat: 'STANDARD' | 'ACCOUNTING';
  dateFormat?: DateFormatOption;
  budgetOrgName?: { en?: string; pl?: string };
  onProgress?: (progress: CashflowXlsxProgress) => void;
}

async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
  try {
    return await retryAsync(fn, { attempts, baseDelayMs: 250, maxDelayMs: 1200 });
  } catch (lastErr: any) {
    const msg = lastErr?.message || String(lastErr || 'Unknown error');
    console.error(`[cashflow-xlsx-loader] Failed loading "${label}":`, lastErr);
    throw new Error(`Nie udało się pobrać danych (${label}): ${msg}`);
  }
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

/**
 * Loads only the cashflow data domains required for `selectedSheets` (and their
 * calculation/link dependencies) with bounded concurrency, retries, paginated fallbacks,
 * and progress notifications, then builds the XLSX workbook buffer.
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
    selectedSheets,
    calculationMode,
    numberDisplayFormat,
    dateFormat,
    budgetOrgName,
    onProgress
  } = params;

  const todayIso = new Date().toISOString().split('T')[0];
  const cutoffIso = (asOfDate || todayIso).substring(0, 10);
  const needsHistoricalCutoff = cutoffIso < todayIso;

  const selected = new Set<CashflowSheetId>(
    selectedSheets !== undefined ? selectedSheets : ALL_CASHFLOW_SHEET_IDS
  );
  if (selected.size === 0) {
    throw new Error('At least one XLSX sheet must be selected for export.');
  }
  const hasAny = (...ids: CashflowSheetId[]): boolean => ids.some((id) => selected.has(id));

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

  const isDocsSelected = hasAny('REVENUE_DOCS', 'COST_DOCS');
  const isTxSheetSelected = hasAny('PLN_INFLOWS', 'PLN_OUTFLOWS', 'EUR_INFLOWS', 'EUR_OUTFLOWS');
  const isMeetingsSelected = hasAny('MEETINGS', 'OPERATIONAL_BUDGETS');
  const isSectionsOrCashPosSelected = hasAny('SECTIONS', 'CASH_POSITION');

  const needNbpRate = hasAny(
    'BUDGET',
    'TECHNICAL_CODES',
    'CASH_POSITION',
    'UNBUDGETED_FLOWS',
    'REVENUE_DOCS',
    'COST_DOCS',
    'COMPENSATIONS',
    'PLN_INFLOWS',
    'PLN_OUTFLOWS',
    'EUR_INFLOWS',
    'EUR_OUTFLOWS',
    'MEETINGS',
    'OPERATIONAL_BUDGETS',
    'ADVANCES',
    'DELEGATIONS',
    'SECTIONS',
    'TERM_DEPOSITS'
  );
  const needBudget =
    canBudget &&
    hasAny(
      'BUDGET',
      'TECHNICAL_CODES',
      'CASH_POSITION',
      'UNBUDGETED_FLOWS',
      'MEETINGS',
      'OPERATIONAL_BUDGETS',
      'ADVANCES',
      'DELEGATIONS',
      'TERM_DEPOSITS'
    );
  const needDocsCurrent =
    canDocs &&
    (isDocsSelected ||
      hasAny('COMPENSATIONS', 'FISCAL_REPORTS', 'TECHNICAL_CODES') ||
      isTxSheetSelected ||
      (needsHistoricalCutoff && (isMeetingsSelected || isSectionsOrCashPosSelected)));
  const needDocsCrossYear =
    canDocs &&
    (isDocsSelected ||
      hasAny('COMPENSATIONS') ||
      isTxSheetSelected ||
      (needsHistoricalCutoff && isSectionsOrCashPosSelected));
  const needCompensationsCurrent = canDocs && (isDocsSelected || hasAny('COMPENSATIONS'));
  const needCompensationsCrossYear = needCompensationsCurrent;
  const needFiscalReports =
    canFiscal &&
    (hasAny('FISCAL_REPORTS', 'TECHNICAL_CODES') || (needsHistoricalCutoff && isMeetingsSelected));
  const needTxsCurrent =
    canTx &&
    (isTxSheetSelected ||
      hasAny('UNBUDGETED_FLOWS', 'CASH_POSITION', 'TECHNICAL_CODES') ||
      isDocsSelected ||
      (needsHistoricalCutoff && (isMeetingsSelected || hasAny('SECTIONS'))));
  const needTxsCrossYear = canTx && (isDocsSelected || isTxSheetSelected);
  const needMeetingsAndFolders = canSubBudgets && isMeetingsSelected;
  const needAdvances = canAdvances && (hasAny('ADVANCES') || isDocsSelected || isTxSheetSelected);
  const needDelegations =
    canDelegations &&
    (hasAny('DELEGATIONS', 'TECHNICAL_CODES') ||
      isDocsSelected ||
      isTxSheetSelected ||
      (needsHistoricalCutoff && (isMeetingsSelected || isSectionsOrCashPosSelected)));
  const needSections = canSections && isSectionsOrCashPosSelected;
  const needTransfers =
    canInternal &&
    (hasAny('INTERNAL_TRANSFERS', 'TECHNICAL_CODES') ||
      (needsHistoricalCutoff && (isMeetingsSelected || isSectionsOrCashPosSelected)));
  const needDeposits =
    canDeposits &&
    (hasAny('TERM_DEPOSITS', 'CASH_POSITION', 'TECHNICAL_CODES') ||
      (needsHistoricalCutoff && isMeetingsSelected));

  let nbpRate: any = null;
  let budget: any = null;
  let documents: DocumentRecord[] = [];
  let docsPrev: DocumentRecord[] = [];
  let docsNext: DocumentRecord[] = [];
  let compensationsRaw: DocumentCompensationRecord[] = [];
  let compensationsPrev: DocumentCompensationRecord[] = [];
  let compensationsNext: DocumentCompensationRecord[] = [];
  let fiscalReports: any[] = [];
  let transactions: BankTransactionRecord[] = [];
  let txsPrev: BankTransactionRecord[] = [];
  let txsNext: BankTransactionRecord[] = [];
  let meetings: any[] = [];
  let meetingFolders: any[] = [];
  let advances: any[] = [];
  let delegations: any[] = [];
  let sections: any[] = [];
  let transfers: any[] = [];
  let deposits: any[] = [];

  interface LoaderTask {
    domain: CashflowXlsxProgressDomain;
    label: string;
    run: () => Promise<void>;
  }

  const tasks: LoaderTask[] = [];
  if (needNbpRate) {
    tasks.push({
      domain: 'nbpRate',
      label: `EUR/PLN (${cutoffIso})`,
      run: async () => {
        nbpRate = await fetchNbpEurRateBeforeDate(cutoffIso).catch(() => null);
      }
    });
  }
  if (needBudget) {
    tasks.push({
      domain: 'budget',
      label: `budget:${year}`,
      run: async () => {
        budget = await withRetry(`budget:${year}`, () =>
          financesService
            .getBudget(year, needsHistoricalCutoff ? { asOfDate: cutoffIso } : undefined)
            .catch(() => null)
        );
      }
    });
  }
  if (needDocsCurrent) {
    tasks.push({
      domain: 'documents',
      label: `documents:${year}`,
      run: async () => {
        documents = await loadAllDocumentsWithFallback(financesService, year);
      }
    });
  }
  if (needDocsCrossYear) {
    tasks.push({
      domain: 'documents',
      label: `documents:${year - 1}`,
      run: async () => {
        docsPrev = await withRetry(`documents:${year - 1}`, () =>
          financesService.getDocuments(year - 1, { skipSign: true })
        ).catch(() => []);
      }
    });
    tasks.push({
      domain: 'documents',
      label: `documents:${year + 1}`,
      run: async () => {
        docsNext = await withRetry(`documents:${year + 1}`, () =>
          financesService.getDocuments(year + 1, { skipSign: true })
        ).catch(() => []);
      }
    });
  }
  if (needCompensationsCurrent) {
    tasks.push({
      domain: 'compensations',
      label: `compensations:${year}`,
      run: async () => {
        compensationsRaw = await withRetry(`compensations:${year}`, () =>
          financesService.getCompensations(year)
        );
      }
    });
  }
  if (needCompensationsCrossYear) {
    tasks.push({
      domain: 'compensations',
      label: `compensations:${year - 1}`,
      run: async () => {
        compensationsPrev = await withRetry(`compensations:${year - 1}`, () =>
          financesService.getCompensations(year - 1)
        ).catch(() => []);
      }
    });
    tasks.push({
      domain: 'compensations',
      label: `compensations:${year + 1}`,
      run: async () => {
        compensationsNext = await withRetry(`compensations:${year + 1}`, () =>
          financesService.getCompensations(year + 1)
        ).catch(() => []);
      }
    });
  }
  if (needFiscalReports) {
    tasks.push({
      domain: 'fiscalReports',
      label: `fiscalReports:${year}`,
      run: async () => {
        fiscalReports = await withRetry(`fiscalReports:${year}`, () =>
          financesService.getFiscalReports(year)
        );
      }
    });
  }
  if (needTxsCurrent) {
    tasks.push({
      domain: 'transactions',
      label: `transactions:${year}`,
      run: async () => {
        transactions = await loadAllTransactionsWithFallback(financesService, year);
      }
    });
  }
  if (needTxsCrossYear) {
    tasks.push({
      domain: 'transactions',
      label: `transactions:${year - 1}`,
      run: async () => {
        txsPrev = await loadAllTransactionsWithFallback(financesService, year - 1).catch(() => []);
      }
    });
    tasks.push({
      domain: 'transactions',
      label: `transactions:${year + 1}`,
      run: async () => {
        txsNext = await loadAllTransactionsWithFallback(financesService, year + 1).catch(() => []);
      }
    });
  }
  if (needMeetingsAndFolders) {
    tasks.push({
      domain: 'meetings',
      label: `meetings:${year}`,
      run: async () => {
        meetings = await withRetry(`meetings:${year}`, () => financesService.getMeetings(year));
      }
    });
    tasks.push({
      domain: 'meetingFolders',
      label: `meetingFolders:${year}`,
      run: async () => {
        meetingFolders = await withRetry(`meetingFolders:${year}`, () =>
          financesService.getMeetingFolders(year)
        );
      }
    });
  }
  if (needAdvances) {
    tasks.push({
      domain: 'advances',
      label: `advances:${year}`,
      run: async () => {
        advances = await withRetry(`advances:${year}`, () => financesService.getAdvances(year));
      }
    });
  }
  if (needDelegations) {
    tasks.push({
      domain: 'delegations',
      label: `delegations:${year}`,
      run: async () => {
        delegations = await withRetry(`delegations:${year}`, () =>
          financesService.getDelegations(year, { skipSign: true })
        );
      }
    });
  }
  if (needSections) {
    tasks.push({
      domain: 'sections',
      label: `sections:${year}`,
      run: async () => {
        sections = await withRetry(`sections:${year}`, () => financesService.getSections(year));
      }
    });
  }
  if (needTransfers) {
    tasks.push({
      domain: 'transfers',
      label: `transfers:${year}`,
      run: async () => {
        transfers = await withRetry(`transfers:${year}`, () => financesService.getTransfers(year));
      }
    });
  }
  if (needDeposits) {
    tasks.push({
      domain: 'deposits',
      label: `deposits:${year}`,
      run: async () => {
        deposits = await withRetry(`deposits:${year}`, () => financesService.getDeposits(year));
      }
    });
  }

  const totalTasks = Math.max(1, tasks.length);
  let completedTasks = 0;
  onProgress?.({ phase: 'LOADING_DATA', current: 0, total: totalTasks });

  await runWithConcurrencyLimit(
    tasks.map((task) => async () => {
      onProgress?.({
        phase: 'LOADING_DATA',
        current: completedTasks,
        total: totalTasks,
        currentDomain: task.domain,
        currentLabel: task.label
      });
      await task.run();
      completedTasks++;
      onProgress?.({
        phase: 'LOADING_DATA',
        current: completedTasks,
        total: totalTasks,
        currentDomain: task.domain,
        currentLabel: task.label
      });
    }),
    3
  );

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
    if (needsHistoricalCutoff) {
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

  const currentBalances = selected.has('CASH_POSITION')
    ? computeCurrentBankBalances(
        budget,
        transactions,
        deposits,
        nbpRate,
        cutoffIso,
        sectionReservesPln,
        sectionReservesOpeningPln
      )
    : undefined;

  const unbudgetedCashFlows = selected.has('UNBUDGETED_FLOWS')
    ? computeUnbudgetedCashFlows(transactions, effectiveEurRate, cutoffIso)
    : undefined;

  onProgress?.({ phase: 'GENERATING_XLSX', current: totalTasks, total: totalTasks });

  const input: FullCashflowXlsxInput = {
    year,
    asOfDate: cutoffIso,
    lang,
    selectedSheets: Array.from(selected),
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
