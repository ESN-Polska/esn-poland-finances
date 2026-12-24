import { FinancesService } from '../../../services/finances.service';
import { FinancesStateService } from '../../../services/finances-state.service';
import { MediaService } from '../../../common/media.service';
import { CsvExportSettings } from '@models/configurations.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { DelegationRecord, GrantRecord, extractIsoYearFromDate } from '@models/subledgers.model';
import {
  DocumentsZipCategory,
  DocumentsZipExportLanguage,
  DocumentsZipFileEntry,
  DocumentsZipFolderStructure,
  DocumentsZipIndexRowResult,
  DocumentsZipPlan,
  DocumentsZipPlannerInputs,
  buildDocumentsZipIndexCsv,
  buildDocumentsZipPlan
} from './documents-zip-export.util';
import { retryAsync, runWithConcurrencyLimit } from './async-queue.util';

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
  const canDels = stateService.canAccessSubtab('DELEGATIONS');
  const canFiscal = stateService.canAccessSubtab('FISCAL');
  const canSummary = stateService.canAccessSubtab('SUMMARY') || stateService.canExport;
  const canGrants = stateService.canAccessSubtab('GRANTS');

  const [documents, delegations, fiscalReports, compensations, reconciliations, grants] = await Promise.all([
    canDocs ? financesService.getDocuments(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canDels ? financesService.getDelegations(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canFiscal ? financesService.getFiscalReports(year, { skipSign: true }).catch(() => []) : Promise.resolve([]),
    canDocs || canSummary ? financesService.getCompensations(year).catch(() => []) : Promise.resolve([]),
    canSummary ? financesService.getReconciliations(year).catch(() => []) : Promise.resolve([]),
    canGrants ? financesService.getGrants(year, { skipSign: true }).catch(() => []) : Promise.resolve([])
  ]);

  const { grantDocuments, grantDelegations } = canGrants
    ? await loadGrantLinkedRecords({
        financesService,
        grants,
        baseYear: year,
        existingDocs: canDocs ? documents : undefined,
        existingDels: canDels ? delegations : undefined,
        skipSign: true
      })
    : { grantDocuments: [], grantDelegations: [] };

  return {
    documents,
    delegations,
    fiscalReports,
    compensations,
    reconciliations,
    grants,
    grantDocuments,
    grantDelegations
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
  onProgress?: (progress: DocumentsZipProgress) => void;
}): Promise<DocumentsZipExecutionResult> {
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
    onProgress
  } = params;

  onProgress?.({ phase: 'LOADING_METADATA', current: 0, total: 1 });

  const selected = new Set<DocumentsZipCategory>(categories || []);
  const canDocs = stateService.canAccessSubtab('DOCUMENTS');
  const canSummary = stateService.canAccessSubtab('SUMMARY') || stateService.canExport;
  const needDocs = canDocs && (selected.has('NON_KSEF_DOCS') || selected.has('KSEF_DOCS'));
  const needDels = stateService.canAccessSubtab('DELEGATIONS') && selected.has('DELEGATIONS');
  const needFiscal = stateService.canAccessSubtab('FISCAL') && selected.has('FISCAL_REPORTS');
  const needCompensations = (canDocs || canSummary) && selected.has('COMPENSATIONS');
  const needBankStatements = canSummary && selected.has('BANK_STATEMENTS');
  const needGrants = stateService.canAccessSubtab('GRANTS') && selected.has('GRANTS');

  const [documents, delegations, fiscalReports, compensations, reconciliations, grants] = await Promise.all([
    needDocs ? financesService.getDocuments(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
    needDels ? financesService.getDelegations(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
    needFiscal ? financesService.getFiscalReports(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([]),
    needCompensations ? financesService.getCompensations(year, { forceRefresh: true }) : Promise.resolve([]),
    needBankStatements ? financesService.getReconciliations(year, { forceRefresh: true }) : Promise.resolve([]),
    needGrants ? financesService.getGrants(year, { skipSign: false, forceRefresh: true }) : Promise.resolve([])
  ]);

  const { grantDocuments, grantDelegations } = needGrants
    ? await loadGrantLinkedRecords({
        financesService,
        grants,
        baseYear: year,
        existingDocs: needDocs ? documents : undefined,
        existingDels: needDels ? delegations : undefined,
        skipSign: false,
        forceRefresh: true
      })
    : { grantDocuments: [], grantDelegations: [] };

  const plan: DocumentsZipPlan = buildDocumentsZipPlan(
    {
      documents,
      delegations,
      fiscalReports,
      compensations,
      reconciliations,
      grants,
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

  downloadBlobFile(zipBlob, filename);

  return {
    filename,
    exportedCount,
    failedCount,
    missingAttachmentCount: plan.missingAttachmentRecords.length,
    totalPlannedFiles: totalFiles
  };
}

async function downloadAttachmentBytes(
  entry: DocumentsZipFileEntry,
  mediaService: MediaService
): Promise<ArrayBuffer> {
  let url = entry.attachment.url;
  if (!url && entry.attachment.s3Key) {
    url = await mediaService.ensureFreshAttachmentUrl(entry.attachment, entry.signContext, { forceRefresh: true });
  }
  if (!url) {
    throw new Error('MISSING_URL');
  }

  return retryAsync(
    async () => {
      let resp = await fetch(url!);
      if ((resp.status === 403 || resp.status === 401 || !resp.ok) && entry.attachment.s3Key) {
        const refreshed = await mediaService.ensureFreshAttachmentUrl(entry.attachment, entry.signContext, {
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
