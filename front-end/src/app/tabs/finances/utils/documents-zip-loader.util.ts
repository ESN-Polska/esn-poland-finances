import { FinancesService } from '../../../services/finances.service';
import { FinancesStateService } from '../../../services/finances-state.service';
import { MediaService } from '../../../common/media.service';
import { CsvExportSettings, ExportPdfFooterMode } from '@models/configurations.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AdvanceRecord, DelegationRecord, GrantRecord, extractIsoYearFromDate } from '@models/subledgers.model';
import {
  DocumentsZipCategory,
  DocumentsZipExportLanguage,
  DocumentsZipFileEntry,
  DocumentsZipFolderStructure,
  DocumentsZipIndexRowResult,
  DocumentsZipPlan,
  DocumentsZipPlannerInputs,
  buildDocumentsZipIndexCsv,
  buildDocumentsZipPlan,
  sanitizeZipSegment
} from './documents-zip-export.util';
import { retryAsync, runWithConcurrencyLimit } from './async-queue.util';
import { loadGrantPdfContext } from './grant-summary-pdf-loader.util';
import { buildGrantSummaryPdfHtml } from './grant-summary-pdf.util';
import { buildAdvanceSummaryPdfHtml } from './advance-summary-pdf.util';
import { resolveMissingDocumentEurRates } from './advance-summary-pdf-loader.util';
import { ExportOrganisationName, resolveExportAssetUrl } from '../subtabs/budget/budget-export.util';
import {
  computeCashDeskLedgerRowsForPeriod,
  generateCashCountProtocolXlsxBuffer,
  generateCashReportXlsxBuffer,
  suggestCashDenominationsForAmount
} from './cash-desk-documents-export.util';
import { generateSingleGrantXlsxBuffer } from './cashflow-xlsx-export.util';

async function tryResolveLogoDataUri(logoUrl?: string): Promise<string> {
  const resolved = resolveExportAssetUrl(logoUrl);
  if (!resolved || resolved.startsWith('data:')) return resolved;
  try {
    if (typeof fetch !== 'function' || typeof FileReader === 'undefined') return resolved;
    const resp = await fetch(resolved);
    if (!resp.ok) return resolved;
    const blob = await resp.blob();
    return await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : resolved);
      reader.onerror = () => resolve(resolved);
      reader.readAsDataURL(blob);
    });
  } catch {
    return resolved;
  }
}

async function loadAdvanceLinkedRecords(params: {
  financesService: FinancesService;
  advances: AdvanceRecord[];
  baseYear: number;
  existingDocs?: DocumentRecord[];
  existingDels?: DelegationRecord[];
  skipSign: boolean;
  forceRefresh?: boolean;
}): Promise<{ advanceDocuments: DocumentRecord[]; advanceDelegations: DelegationRecord[] }> {
  const { financesService, advances, baseYear, existingDocs, existingDels, skipSign, forceRefresh } = params;
  if (!advances || advances.length === 0) {
    return { advanceDocuments: [], advanceDelegations: [] };
  }

  const neededDocIds = new Set<string>();
  const neededDelIds = new Set<string>();
  const candidateYears = new Set<number>([baseYear, baseYear - 1, baseYear + 1].filter((y) => y > 1990));

  for (const adv of advances) {
    for (const id of adv.settledDocumentIds || []) if (id) neededDocIds.add(id);
    for (const s of adv.settledDocumentSummaries || []) if (s?.id) neededDocIds.add(s.id);
    for (const id of adv.settledDelegationIds || []) if (id) neededDelIds.add(id);
    for (const s of adv.settledDelegationSummaries || []) if (s?.id) neededDelIds.add(s.id);
    if (adv.year && Number.isFinite(adv.year)) {
      candidateYears.add(adv.year);
      if (adv.year - 1 > 1990) candidateYears.add(adv.year - 1);
      candidateYears.add(adv.year + 1);
    }
  }

  const yearsArr = Array.from(candidateYears);
  const docsToFetch = neededDocIds.size > 0 ? yearsArr.filter((y) => !(existingDocs !== undefined && y === baseYear)) : [];
  const delsToFetch = neededDelIds.size > 0 ? yearsArr.filter((y) => !(existingDels !== undefined && y === baseYear)) : [];

  const [fetchedDocs, fetchedDels] = await Promise.all([
    Promise.all(docsToFetch.map((y) => financesService.getDocuments(y, { skipSign, forceRefresh }).catch(() => [] as DocumentRecord[]))),
    Promise.all(delsToFetch.map((y) => financesService.getDelegations(y, { skipSign, forceRefresh }).catch(() => [] as DelegationRecord[])))
  ]);

  return {
    advanceDocuments: fetchedDocs.flat(),
    advanceDelegations: fetchedDels.flat()
  };
}

export interface DocumentsZipProgress {
  phase: 'LOADING_METADATA' | 'DOWNLOADING_FILES' | 'BUILDING_ZIP';
  current: number;
  total: number;
  currentLabel?: string;
}

export interface DocumentsZipExecutionResult {
  filename: string;
  exportedCount: number;
  failedCount: number;
  missingAttachmentCount: number;
  totalPlannedFiles: number;
}

/**
 * Resolves all cross-year documents and delegations referenced by the loaded grants.
 */
async function loadGrantLinkedRecords(params: {
  financesService: FinancesService;
  grants: GrantRecord[];
  baseYear: number;
  existingDocs?: DocumentRecord[];
  existingDels?: DelegationRecord[];
  skipSign: boolean;
  forceRefresh?: boolean;
}): Promise<{ grantDocuments: DocumentRecord[]; grantDelegations: DelegationRecord[] }> {
  const { financesService, grants, baseYear, existingDocs, existingDels, skipSign, forceRefresh } = params;
  if (!grants || grants.length === 0) {
    return { grantDocuments: [], grantDelegations: [] };
  }

  const docYears = new Set<number>();
  const delYears = new Set<number>();
  for (const g of grants) {
    const sy = extractIsoYearFromDate(g.startDate);
    const ey = extractIsoYearFromDate(g.endDate);
    if (sy && ey && sy <= ey && ey - sy <= 10) {
      for (let y = sy; y <= ey; y++) {
        docYears.add(y);
        delYears.add(y);
      }
    } else {
      docYears.add(baseYear);
      delYears.add(baseYear);
    }
    for (const lc of g.linkedCosts || []) {
      if (lc?.year && Number.isFinite(lc.year)) {
        if (lc.sourceKind === 'DOCUMENT') docYears.add(lc.year);
        if (lc.sourceKind === 'DELEGATION') delYears.add(lc.year);
      }
    }
  }

  // Only skip baseYear if it was already fetched with matching signing/refresh requirements
  const hasBaseDocs = existingDocs !== undefined;
  const hasBaseDels = existingDels !== undefined;
  const docsToFetch = Array.from(docYears).filter((y) => !(hasBaseDocs && y === baseYear));
  const delsToFetch = Array.from(delYears).filter((y) => !(hasBaseDels && y === baseYear));

  const [fetchedDocs, fetchedDels] = await Promise.all([
    Promise.all(
      docsToFetch.map((y) =>
        financesService.getDocuments(y, { skipSign, forceRefresh }).catch(() => [] as DocumentRecord[])
      )
    ),
    Promise.all(
      delsToFetch.map((y) =>
        financesService.getDelegations(y, { skipSign, forceRefresh }).catch(() => [] as DelegationRecord[])
      )
    )
  ]);

  return {
    grantDocuments: fetchedDocs.flat(),
    grantDelegations: fetchedDels.flat()
  };
}

/**
 * Loads raw metadata records for the requested categories with `skipSign: true` so the
 * modal can show live matched record/file counts without presigning overhead.
 */
export async function loadDocumentsZipMetadata(params: {
  financesService: FinancesService;
  stateService: FinancesStateService;
  year: number;
}): Promise<DocumentsZipPlannerInputs> {
  const { financesService, stateService, year } = params;
  const canDocs = stateService.canAccessSubtab('DOCUMENTS');
  const canAdvances = stateService.canAccessSubtab('ADVANCES');
  const canDels = stateService.canAccessSubtab('DELEGATIONS');
  const canFiscal = stateService.canAccessSubtab('FISCAL');
  const canSummary = stateService.canAccessSubtab('SUMMARY');
  const canGrants = stateService.canAccessSubtab('GRANTS');
  const canCashDesk = stateService.canAccessCashDesk;

  const [documents, advances, delegations, fiscalReports, compensations, reconciliations, grants, cashTransactions, yearBudget] = await Promise.all([
    canDocs ? financesService.getDocuments(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canAdvances ? financesService.getAdvances(year).catch(() => []) : Promise.resolve([]),
    canDels ? financesService.getDelegations(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canFiscal ? financesService.getFiscalReports(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canDocs || canSummary ? financesService.getCompensations(year).catch(() => []) : Promise.resolve([]),
    canSummary ? financesService.getReconciliations(year).catch(() => []) : Promise.resolve([]),
    canGrants ? financesService.getGrants(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canCashDesk ? financesService.getTransactions(year, { accountType: 'CASH' }).catch(() => []) : Promise.resolve([]),
    canCashDesk ? financesService.getBudget(year, { skipExecution: true }).catch(() => null) : Promise.resolve(null)
  ]);

  const [{ grantDocuments, grantDelegations }, { advanceDocuments, advanceDelegations }] = await Promise.all([
    canGrants
      ? loadGrantLinkedRecords({
          financesService,
          grants,
          baseYear: year,
          existingDocs: canDocs ? documents : undefined,
          existingDels: canDels ? delegations : undefined,
          skipSign: true
        })
      : Promise.resolve({ grantDocuments: [], grantDelegations: [] }),
    canAdvances
      ? loadAdvanceLinkedRecords({
          financesService,
          advances,
          baseYear: year,
          existingDocs: canDocs ? documents : undefined,
          existingDels: canDels ? delegations : undefined,
          skipSign: true
        })
      : Promise.resolve({ advanceDocuments: [], advanceDelegations: [] })
  ]);

  return {
    documents,
    advances,
    delegations,
    fiscalReports,
    compensations,
    reconciliations,
    grants,
    openingCashBalancePln: Number(yearBudget?.openingBalances?.cashDeskPln) || 0,
    cashTransactions,
    advanceDocuments,
    advanceDelegations,
    grantDocuments,
    grantDelegations
  };
}

/**
 * Fetches freshly signed records for the selected categories, downloads every attachment
 * into a month-structured JSZip archive, and triggers browser download.
 */
export async function buildDocumentsZipArchive(params: {
  financesService: FinancesService;
  stateService: FinancesStateService;
  mediaService: MediaService;
  year: number;
  dateFrom: string;
  dateTo: string;
  categories: DocumentsZipCategory[];
  includeKsefXml: boolean;
  includeIndexCsv: boolean;
  lang: DocumentsZipExportLanguage;
  folderStructure?: DocumentsZipFolderStructure;
  csvSettings?: CsvExportSettings;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  numberLocale?: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
  onProgress?: (progress: DocumentsZipProgress) => void;
}): Promise<{ blob: Blob; result: DocumentsZipExecutionResult }> {
  const {
    financesService,
    stateService,
    mediaService,
    year,
    dateFrom,
    dateTo,
    categories,
    includeKsefXml,
    includeIndexCsv,
    lang,
    folderStructure,
    csvSettings,
    numberFormatMode = 'STANDARD',
    numberLocale = lang === 'en' ? 'en' : 'pl',
    logoUrl,
    budgetOrgName,
    appOrgName,
    exportOrgNip,
    footerOrgName,
    footerMode,
    onProgress
  } = params;

  onProgress?.({ phase: 'LOADING_METADATA', current: 0, total: 1 });

  const selected = new Set<DocumentsZipCategory>(categories || []);
  const canDocs = stateService.canAccessSubtab('DOCUMENTS');
  const canAdvances = stateService.canAccessSubtab('ADVANCES');
  const canSummary = stateService.canAccessSubtab('SUMMARY');
  const needDocs = canDocs && (selected.has('NON_KSEF_DOCS') || selected.has('KSEF_DOCS'));
  const needAdvances = canAdvances && selected.has('ADVANCES');
  const needDels = stateService.canAccessSubtab('DELEGATIONS') && selected.has('DELEGATIONS');
  const needFiscal = stateService.canAccessSubtab('FISCAL') && selected.has('FISCAL_REPORTS');
  const needCompensations = (canDocs || canSummary) && selected.has('COMPENSATIONS');
  const needBankStatements = canSummary && selected.has('BANK_STATEMENTS');
  const needCashDesk = stateService.canAccessCashDesk && selected.has('CASH_DESK');
  const needGrants = stateService.canAccessSubtab('GRANTS') && selected.has('GRANTS');

  const [documents, advances, delegations, fiscalReports, compensations, reconciliations, rawGrants, cashTransactions, yearBudget, inlineLogoUrl] =
    await Promise.all([
      needDocs ? financesService.getDocuments(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
      needAdvances ? financesService.getAdvances(year, { forceRefresh: true }) : Promise.resolve([]),
      needDels ? financesService.getDelegations(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
      needFiscal ? financesService.getFiscalReports(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
      needCompensations ? financesService.getCompensations(year, { forceRefresh: true }) : Promise.resolve([]),
      needBankStatements ? financesService.getReconciliations(year, { forceRefresh: true }) : Promise.resolve([]),
      needGrants ? financesService.getGrants(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
      needCashDesk ? financesService.getTransactions(year, { accountType: 'CASH', forceRefresh: true }) : Promise.resolve([]),
      needCashDesk ? financesService.getBudget(year, { skipExecution: true, forceRefresh: true }).catch(() => null) : Promise.resolve(null),
      needGrants || needAdvances ? tryResolveLogoDataUri(logoUrl) : Promise.resolve('')
    ]);
  const openingCashBalancePln = Number(yearBudget?.openingBalances?.cashDeskPln) || 0;

  // Hydrate grants lacking linkedCosts so HTML settlements include all chronological costs
  const grants = needGrants
    ? await Promise.all(
        (rawGrants || []).map((g) =>
          Array.isArray(g.linkedCosts) ? Promise.resolve(g) : financesService.getGrantById(g.id).catch(() => g)
        )
      )
    : [];

  const [{ grantDocuments, grantDelegations }, { advanceDocuments, advanceDelegations }] = await Promise.all([
    needGrants
      ? loadGrantLinkedRecords({
          financesService,
          grants,
          baseYear: year,
          existingDocs: needDocs ? documents : undefined,
          existingDels: needDels ? delegations : undefined,
          skipSign: false,
          forceRefresh: true
        })
      : Promise.resolve({ grantDocuments: [], grantDelegations: [] }),
    needAdvances
      ? loadAdvanceLinkedRecords({
          financesService,
          advances,
          baseYear: year,
          existingDocs: needDocs ? documents : undefined,
          existingDels: needDels ? delegations : undefined,
          skipSign: false,
          forceRefresh: true
        })
      : Promise.resolve({ advanceDocuments: [], advanceDelegations: [] })
  ]);

  // Load bank transactions across spanned years when printable Grant/Advance HTML reports need payout details
  let allSummaryTxs: BankTransactionRecord[] = [];
  if ((needGrants && grants.length > 0) || (needAdvances && advances.length > 0)) {
    const txYears = new Set<number>([year]);
    for (const g of grants) {
      const sy = extractIsoYearFromDate(g.startDate);
      const ey = extractIsoYearFromDate(g.endDate);
      if (sy && ey && sy <= ey && ey - sy <= 10) {
        for (let y = sy; y <= ey; y++) txYears.add(y);
      }
      if (g.year) txYears.add(g.year);
    }
    for (const adv of advances) {
      if (adv.year) {
        txYears.add(adv.year);
        if (adv.year - 1 > 1990) txYears.add(adv.year - 1);
      }
    }
    const txLists = await Promise.all(
      Array.from(txYears).map((yr) => financesService.getTransactions(yr).catch(() => [] as BankTransactionRecord[]))
    );
    allSummaryTxs = txLists.flat();
  }

  const allDocsPool = [...documents, ...grantDocuments, ...advanceDocuments];
  const allDelsPool = [...delegations, ...grantDelegations, ...advanceDelegations];
  const grantsById = new Map<string, GrantRecord>(grants.map((g) => [g.id, g]));
  const advancesById = new Map<string, AdvanceRecord>(advances.map((a) => [a.id, a]));
  const htmlIsEn = lang === 'en';

  const plan: DocumentsZipPlan = buildDocumentsZipPlan(
    {
      documents,
      advances,
      delegations,
      fiscalReports,
      compensations,
      reconciliations,
      grants,
      openingCashBalancePln,
      cashTransactions,
      advanceDocuments,
      advanceDelegations,
      grantDocuments,
      grantDelegations
    },
    { year, dateFrom, dateTo, categories, includeKsefXml, includeIndexCsv, lang, folderStructure }
  );

  const JSZipMod: any = await import('jszip');
  const JSZipCtor = JSZipMod?.default || JSZipMod;
  const zip = new JSZipCtor();

  const totalFiles = plan.files.length;
  let completed = 0;
  onProgress?.({ phase: 'DOWNLOADING_FILES', current: 0, total: totalFiles });

  const fileResults: DocumentsZipIndexRowResult[] = await runWithConcurrencyLimit(
    plan.files.map((entry: DocumentsZipFileEntry) => async () => {
      try {
        if (entry.inlineHtmlSpec?.kind === 'GRANT_SUMMARY') {
          const targetGrant = grantsById.get(entry.inlineHtmlSpec.recordId);
          if (!targetGrant) throw new Error('MISSING_GRANT');
          const html = buildGrantSummaryPdfHtml({
            grant: targetGrant,
            documents: allDocsPool,
            delegations: allDelsPool,
            transactions: allSummaryTxs,
            isEn: htmlIsEn,
            numberFormatMode,
            numberLocale,
            logoUrl: inlineLogoUrl,
            budgetOrgName,
            appOrgName,
            exportOrgNip,
            footerOrgName,
            footerMode
          });
          zip.file(entry.zipPath, html);
          return { entry, status: 'OK' as const };
        }
        if (entry.inlineHtmlSpec?.kind === 'ADVANCE_SUMMARY') {
          const targetAdv = advancesById.get(entry.inlineHtmlSpec.recordId);
          if (!targetAdv) throw new Error('MISSING_ADVANCE');
          const documentEurRates = await resolveMissingDocumentEurRates(targetAdv, allDocsPool);
          const html = buildAdvanceSummaryPdfHtml({
            advance: targetAdv,
            documents: allDocsPool,
            delegations: allDelsPool,
            transactions: allSummaryTxs,
            documentEurRates,
            isEn: htmlIsEn,
            numberFormatMode,
            numberLocale,
            logoUrl: inlineLogoUrl,
            budgetOrgName,
            appOrgName,
            exportOrgNip,
            footerOrgName,
            footerMode
          });
          zip.file(entry.zipPath, html);
          return { entry, status: 'OK' as const };
        }
        if (entry.inlineHtmlSpec?.kind === 'CASH_RK_XLSX') {
          const mKey = entry.inlineHtmlSpec.recordId;
          const [yrStr, mStr] = mKey.split('-');
          const mNum = Number(mStr);
          const lastDay = new Date(Date.UTC(Number(yrStr), mNum, 0)).getUTCDate();
          const mFrom = `${yrStr}-${mStr}-01`;
          const mTo = `${yrStr}-${mStr}-${String(lastDay).padStart(2, '0')}`;
          const { buffer } = await generateCashReportXlsxBuffer({
            year,
            rkNumber: entry.recordNumber || `RK nr ${mNum}/${year}`,
            dateFrom: mFrom,
            dateTo: mTo,
            openingCashBalancePln,
            cashTransactions,
            isEn: htmlIsEn,
            numberFormatMode,
            appOrgName,
            exportOrgNip
          });
          zip.file(entry.zipPath, buffer);
          return { entry, status: 'OK' as const };
        }
        if (entry.inlineHtmlSpec?.kind === 'CASH_PROTOCOL_XLSX') {
          const ledger = computeCashDeskLedgerRowsForPeriod({
            year,
            openingCashBalancePln,
            cashTransactions,
            dateFrom: `${year}-01-01`,
            dateTo: `${year}-12-31`
          });
          const counts = suggestCashDenominationsForAmount(ledger.endingBalance);
          const { buffer } = await generateCashCountProtocolXlsxBuffer({
            year,
            countDate: `${year}-12-31`,
            counts,
            expectedBalancePln: ledger.endingBalance,
            commissionMembers: [],
            isEn: htmlIsEn,
            numberFormatMode,
            appOrgName,
            exportOrgNip
          });
          zip.file(entry.zipPath, buffer);
          return { entry, status: 'OK' as const };
        }
        const buffer = await downloadAttachmentBytes(entry, mediaService);
        zip.file(entry.zipPath, buffer);
        return { entry, status: 'OK' as const };
      } catch (err: any) {
        const msg = err?.message || String(err || 'Download failed');
        const status = msg === 'MISSING_URL' ? ('MISSING_URL' as const) : ('FETCH_FAILED' as const);
        console.warn(`[documents-zip-loader] Failed downloading "${entry.zipPath}":`, err);
        return { entry, status, error: msg === 'MISSING_URL' ? 'Missing signed URL' : msg };
      } finally {
        completed++;
        onProgress?.({
          phase: 'DOWNLOADING_FILES',
          current: completed,
          total: totalFiles,
          currentLabel: entry.zipPath
        });
      }
    }),
    4
  );

  const exportedCount = fileResults.filter((r) => r.status === 'OK').length;
  const failedCount = fileResults.filter((r) => r.status !== 'OK').length;

  if (includeIndexCsv && (fileResults.length > 0 || plan.missingAttachmentRecords.length > 0)) {
    const csvContent = buildDocumentsZipIndexCsv({
      fileResults,
      missingAttachmentRecords: plan.missingAttachmentRecords,
      lang,
      csvSettings
    });
    const indexName =
      lang === 'en'
        ? '_file_index.csv'
        : lang === 'both'
        ? '_wykaz_plikow_file_index.csv'
        : '_wykaz_plikow.csv';
    zip.file(indexName, csvContent);
  }

  onProgress?.({ phase: 'BUILDING_ZIP', current: totalFiles, total: totalFiles });
  const zipBlob: Blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const basePrefix =
    lang === 'en'
      ? 'Finances_Documents'
      : lang === 'both'
      ? 'Finanse_Dokumenty_PL_EN'
      : 'Finanse_Dokumenty';
  const filename = `${basePrefix}_${year}_${plan.dateFrom}_${plan.dateTo}.zip`;

  return {
    blob: zipBlob,
    result: {
      filename,
      exportedCount,
      failedCount,
      missingAttachmentCount: plan.missingAttachmentRecords.length,
      totalPlannedFiles: totalFiles
    }
  };
}

/**
 * Fetches freshly signed records for the selected categories, downloads every attachment
 * into a month-structured JSZip archive, and triggers browser download.
 */
export async function loadAndGenerateDocumentsZip(params: {
  financesService: FinancesService;
  stateService: FinancesStateService;
  mediaService: MediaService;
  year: number;
  dateFrom: string;
  dateTo: string;
  categories: DocumentsZipCategory[];
  includeKsefXml: boolean;
  includeIndexCsv: boolean;
  lang: DocumentsZipExportLanguage;
  folderStructure?: DocumentsZipFolderStructure;
  csvSettings?: CsvExportSettings;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  numberLocale?: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
  onProgress?: (progress: DocumentsZipProgress) => void;
}): Promise<DocumentsZipExecutionResult> {
  const { blob, result } = await buildDocumentsZipArchive(params);
  downloadBlobFile(blob, result.filename);
  return result;
}

/**
 * Builds and downloads a self-contained reporting ZIP package for a single grant:
 * - 00_Rozliczenie_<CODE>.html (printable settlement report)
 * - 00_Zestawienie_<CODE>.xlsx (single-grant workbook)
 * - 01_Oferta / 02_Umowa / 03_Sprawozdanie / 04_Dokumenty_powiazane (attachments)
 */
export async function exportSingleGrantPackageZip(params: {
  financesService: FinancesService;
  mediaService: MediaService;
  grant: GrantRecord;
  isEn: boolean;
  numberFormatMode: 'STANDARD' | 'ACCOUNTING';
  numberLocale: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
}): Promise<DocumentsZipExecutionResult> {
  const { financesService, mediaService, grant, isEn, numberFormatMode, numberLocale, logoUrl, budgetOrgName, appOrgName, exportOrgNip, footerOrgName, footerMode } = params;
  const [ctx, inlineLogoUrl] = await Promise.all([
    loadGrantPdfContext(financesService, grant),
    tryResolveLogoDataUri(logoUrl)
  ]);
  const effectiveGrant = ctx.grant;
  const lang: DocumentsZipExportLanguage = isEn ? 'en' : 'pl';
  const safeCode = sanitizeZipSegment(effectiveGrant.code || effectiveGrant.id, 'grant', 36);
  const grantYr =
    extractIsoYearFromDate(effectiveGrant.startDate) ||
    Number(effectiveGrant.year) ||
    new Date().getFullYear();

  const html = buildGrantSummaryPdfHtml({
    grant: effectiveGrant,
    documents: ctx.documents,
    delegations: ctx.delegations,
    transactions: ctx.transactions,
    isEn,
    numberFormatMode,
    numberLocale,
    logoUrl: inlineLogoUrl,
    budgetOrgName,
    appOrgName,
    exportOrgNip,
    footerOrgName,
    footerMode
  });
  const htmlFileName = isEn
    ? `00_Settlement_${safeCode}.html`
    : `00_Rozliczenie_${safeCode}.html`;

  const xlsxRes = await generateSingleGrantXlsxBuffer({
    grant: effectiveGrant,
    documents: ctx.documents,
    delegations: ctx.delegations,
    transactions: ctx.transactions,
    lang,
    numberDisplayFormat: numberFormatMode,
    appOrgName
  });

  const plan = buildDocumentsZipPlan(
    {
      documents: [],
      delegations: [],
      fiscalReports: [],
      compensations: [],
      reconciliations: [],
      grants: [effectiveGrant],
      grantDocuments: ctx.documents,
      grantDelegations: ctx.delegations
    },
    {
      year: grantYr,
      dateFrom: `${grantYr}-01-01`,
      dateTo: `${grantYr}-12-31`,
      categories: ['GRANTS'],
      includeKsefXml: true,
      includeIndexCsv: false,
      lang,
      folderStructure: 'BY_CATEGORY',
      skipGeneratedHtml: true
    }
  );

  const JSZipMod: any = await import('jszip');
  const JSZipCtor = JSZipMod?.default || JSZipMod;
  const zip = new JSZipCtor();
  zip.file(htmlFileName, html);
  zip.file(xlsxRes.filename, xlsxRes.buffer);

  const fileResults = await runWithConcurrencyLimit(
    plan.files.map((entry: DocumentsZipFileEntry) => async () => {
      const strippedPath = entry.zipPath.split('/').slice(2).join('/') || entry.zipPath;
      try {
        const buffer = await downloadAttachmentBytes(entry, mediaService);
        zip.file(strippedPath, buffer);
        return { entry, status: 'OK' as const };
      } catch (err: any) {
        console.warn(`[documents-zip-loader] Failed downloading "${entry.zipPath}" for single grant ZIP:`, err);
        return { entry, status: 'FETCH_FAILED' as const };
      }
    }),
    4
  );

  const exportedCount = fileResults.filter((r) => r.status === 'OK').length;
  const failedCount = fileResults.filter((r) => r.status !== 'OK').length;

  const zipBlob: Blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const zipNamePart = sanitizeZipSegment(effectiveGrant.name, '', 42);
  const pkgName = [safeCode, zipNamePart].filter(Boolean).join('_');
  const filename = isEn ? `${pkgName}_package.zip` : `${pkgName}_paczka.zip`;
  downloadBlobFile(zipBlob, filename);

  return {
    filename,
    exportedCount: exportedCount + 2,
    failedCount,
    missingAttachmentCount: plan.missingAttachmentRecords.length,
    totalPlannedFiles: plan.files.length + 2
  };
}

async function downloadAttachmentBytes(
  entry: DocumentsZipFileEntry,
  mediaService: MediaService
): Promise<ArrayBuffer> {
  const att = entry.attachment;
  if (!att) {
    throw new Error('MISSING_URL');
  }
  let url = att.url;
  if (!url && att.s3Key && entry.signContext) {
    url = await mediaService.ensureFreshAttachmentUrl(att, entry.signContext, { forceRefresh: true });
  }
  if (!url) {
    throw new Error('MISSING_URL');
  }

  return retryAsync(
    async () => {
      let resp = await fetch(url!);
      if ((resp.status === 403 || resp.status === 401 || !resp.ok) && att.s3Key && entry.signContext) {
        const refreshed = await mediaService.ensureFreshAttachmentUrl(att, entry.signContext, {
          forceRefresh: true
        });
        if (refreshed) {
          url = refreshed;
          resp = await fetch(refreshed);
        }
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      return resp.arrayBuffer();
    },
    { attempts: 2, baseDelayMs: 300, maxDelayMs: 900 }
  );
}

function downloadBlobFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
