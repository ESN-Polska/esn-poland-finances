import { DocumentAttachmentItem, DocumentRecord } from '@models/accounting-document.model';
import { CsvExportSettings, DEFAULT_CSV_EXPORT_SETTINGS } from '@models/configurations.model';
import { FiscalMonthlyReport } from '@models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  GrantRecord,
  MonthlyReconciliationRecord,
  getCompensationEffectiveDate,
  isGrantVisibleInYear
} from '@models/subledgers.model';

import {
  BankTransactionRecord,
  isCashTransaction
} from '@models/cashflow-transaction.model';

export type DocumentsZipCategory =
  | 'NON_KSEF_DOCS'
  | 'KSEF_DOCS'
  | 'ADVANCES'
  | 'DELEGATIONS'
  | 'FISCAL_REPORTS'
  | 'CASH_DESK'
  | 'COMPENSATIONS'
  | 'BANK_STATEMENTS'
  | 'GRANTS';

export type DocumentsZipExportLanguage = 'pl' | 'en' | 'both';
export type DocumentsZipFolderStructure = 'BY_MONTH' | 'BY_CATEGORY';

export interface DocumentsZipExportOptions {
  year: number;
  dateFrom: string;
  dateTo: string;
  categories: DocumentsZipCategory[];
  includeKsefXml: boolean;
  includeIndexCsv: boolean;
  lang: DocumentsZipExportLanguage;
  folderStructure?: DocumentsZipFolderStructure;
  /** When true, skips generating virtual printable `.html` summary entries in `plan.files`. */
  skipGeneratedHtml?: boolean;
}

export interface DocumentsZipPlannerInputs {
  documents?: DocumentRecord[];
  delegations?: DelegationRecord[];
  fiscalReports?: FiscalMonthlyReport[];
  compensations?: DocumentCompensationRecord[];
  reconciliations?: MonthlyReconciliationRecord[];
  advances?: AdvanceRecord[];
  grants?: GrantRecord[];
  /** Year cash desk opening balance (PLN) and cash desk transactions */
  openingCashBalancePln?: number;
  cashTransactions?: BankTransactionRecord[];
  /** Cross-year documents and delegations linked to advances */
  advanceDocuments?: DocumentRecord[];
  advanceDelegations?: DelegationRecord[];
  /** Cross-year documents and delegations linked to grants */
  grantDocuments?: DocumentRecord[];
  grantDelegations?: DelegationRecord[];
}

export interface DocumentsZipAttachmentContext {
  contextType: 'document' | 'fiscal' | 'subledger' | 'transaction';
  contextId: string;
}

export interface DocumentsZipInlineHtmlSpec {
  kind: 'GRANT_SUMMARY' | 'ADVANCE_SUMMARY' | 'CASH_RK_XLSX' | 'CASH_PROTOCOL_XLSX';
  recordId: string;
}

export interface DocumentsZipFileEntry {
  id: string;
  category: DocumentsZipCategory;
  monthKey: string;
  date: string;
  recordNumber: string;
  counterparty: string;
  recordTitle: string;
  attachmentRole: string;
  originalFileName: string;
  zipPath: string;
  attachment?: DocumentAttachmentItem;
  signContext?: DocumentsZipAttachmentContext;
  inlineHtmlSpec?: DocumentsZipInlineHtmlSpec;
}

export interface DocumentsZipSkippedEntry {
  category: DocumentsZipCategory;
  monthKey: string;
  date: string;
  recordNumber: string;
  counterparty: string;
  recordTitle: string;
  reason: 'NO_ATTACHMENT' | 'MISSING_URL' | 'FETCH_FAILED';
  originalFileName?: string;
  zipPath?: string;
  error?: string;
}

export interface DocumentsZipCategoryStats {
  matchedRecords: number;
  filesCount: number;
  recordsWithoutFiles: number;
}

export interface DocumentsZipPlan {
  files: DocumentsZipFileEntry[];
  missingAttachmentRecords: DocumentsZipSkippedEntry[];
  statsByCategory: Record<DocumentsZipCategory, DocumentsZipCategoryStats>;
  dateFrom: string;
  dateTo: string;
}

export const ALL_DOCUMENTS_ZIP_CATEGORIES: DocumentsZipCategory[] = [
  'KSEF_DOCS',
  'NON_KSEF_DOCS',
  'COMPENSATIONS',
  'FISCAL_REPORTS',
  'CASH_DESK',
  'ADVANCES',
  'DELEGATIONS',
  'BANK_STATEMENTS',
  'GRANTS'
];
const ALL_CATEGORIES: DocumentsZipCategory[] = ALL_DOCUMENTS_ZIP_CATEGORIES;

export function isKsefDocument(doc: Pick<DocumentRecord, 'source' | 'ksefNumber'> | null | undefined): boolean {
  if (!doc) return false;
  return doc.source === 'KSEF' || Boolean((doc.ksefNumber || '').trim());
}

export function isKsefXmlAttachment(att: Partial<DocumentAttachmentItem> | null | undefined): boolean {
  if (!att) return false;
  const ct = String(att.contentType || '').toLowerCase();
  const fileId = String(att.fileId || '').toLowerCase();
  const name = String(att.fileName || att.name || '').toLowerCase();
  const key = String(att.s3Key || '').toLowerCase();
  return (
    ct === 'application/xml' ||
    ct === 'text/xml' ||
    fileId.startsWith('ksef_xml_') ||
    name.endsWith('.xml') ||
    key.endsWith('.xml')
  );
}

const POLISH_CHAR_MAP: Record<string, string> = {
  ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z',
  Ą: 'A', Ć: 'C', Ę: 'E', Ł: 'L', Ń: 'N', Ó: 'O', Ś: 'S', Ź: 'Z', Ż: 'Z'
};

export function sanitizeZipSegment(raw: unknown, fallback = 'plik', maxLen = 80): string {
  let str = String(raw ?? '')
    .trim()
    .replace(/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/g, (ch) => POLISH_CHAR_MAP[ch] || ch)
    .replace(/[–—]/g, '-');
  str = str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  if (!str) return fallback;
  return str.slice(0, maxLen).replace(/[._]+$/g, '') || fallback;
}

function splitFileNameExt(rawName: unknown, contentType?: string): { stem: string; ext: string } {
  const clean = String(rawName || '').trim();
  const lastDot = clean.lastIndexOf('.');
  if (lastDot > 0 && lastDot < clean.length - 1 && clean.length - lastDot <= 8) {
    const extRaw = clean.slice(lastDot + 1).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const stemRaw = clean.slice(0, lastDot);
    if (extRaw) {
      return { stem: stemRaw, ext: `.${extRaw}` };
    }
  }
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('pdf')) return { stem: clean || 'dokument', ext: '.pdf' };
  if (ct.includes('png')) return { stem: clean || 'obraz', ext: '.png' };
  if (ct.includes('jpeg') || ct.includes('jpg')) return { stem: clean || 'obraz', ext: '.jpg' };
  if (ct.includes('xml')) return { stem: clean || 'faktura', ext: '.xml' };
  return { stem: clean || 'plik', ext: '' };
}

function allocateUniqueZipPath(rawPath: string, usedPathsLower: Set<string>): string {
  const clean = rawPath.replace(/^\/+/, '');
  if (!usedPathsLower.has(clean.toLowerCase())) {
    usedPathsLower.add(clean.toLowerCase());
    return clean;
  }
  const slashIdx = clean.lastIndexOf('/');
  const dir = slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : '';
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';

  let counter = 2;
  let candidate = `${dir}${stem}_${counter}${ext}`;
  while (usedPathsLower.has(candidate.toLowerCase())) {
    counter++;
    candidate = `${dir}${stem}_${counter}${ext}`;
  }
  usedPathsLower.add(candidate.toLowerCase());
  return candidate;
}

function normalizeDateRange(year: number, rawFrom?: string, rawTo?: string): { dateFrom: string; dateTo: string } {
  const yr = Number.isFinite(year) && year > 1990 ? Math.floor(year) : new Date().getFullYear();
  let from = String(rawFrom || '').trim().substring(0, 10);
  let to = String(rawTo || '').trim().substring(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = `${yr}-01-01`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = `${yr}-12-31`;
  if (from > to) {
    const tmp = from;
    from = to;
    to = tmp;
  }
  return { dateFrom: from, dateTo: to };
}

function isIsoDateInRange(dateIso: string, dateFrom: string, dateTo: string): boolean {
  const clean = String(dateIso || '').trim().substring(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
  return clean >= dateFrom && clean <= dateTo;
}

function isMonthInRange(monthKey: string, dateFrom: string, dateTo: string): boolean {
  const clean = String(monthKey || '').trim().substring(0, 7);
  if (!/^\d{4}-\d{2}$/.test(clean)) return false;
  const fromMonth = dateFrom.substring(0, 7);
  const toMonth = dateTo.substring(0, 7);
  return clean >= fromMonth && clean <= toMonth;
}

function hasAttachmentLocator(att: Partial<DocumentAttachmentItem> | null | undefined): att is DocumentAttachmentItem {
  return Boolean(att && ((att.s3Key || '').trim() || (att.url || '').trim()));
}

function zipL(lang: DocumentsZipExportLanguage, pl: string, en: string): string {
  if (lang === 'en') return en;
  if (lang === 'both') return pl === en ? pl : `${pl} / ${en}`;
  return pl;
}

function buildZipCategoryMonthPrefix(
  monthKey: string,
  folderName: string,
  structure: DocumentsZipFolderStructure
): string {
  return structure === 'BY_CATEGORY' ? `${folderName}/${monthKey}` : `${monthKey}/${folderName}`;
}

function getCategoryFolderName(category: DocumentsZipCategory, lang: DocumentsZipExportLanguage): string {
  switch (category) {
    case 'NON_KSEF_DOCS':
      return lang === 'en'
        ? 'Documents_Non_KSeF'
        : lang === 'both'
        ? 'Dokumenty_spoza_KSeF_-_Documents_Non_KSeF'
        : 'Dokumenty_spoza_KSeF';
    case 'KSEF_DOCS':
      return lang === 'en'
        ? 'Documents_KSeF'
        : lang === 'both'
        ? 'Dokumenty_KSeF_-_Documents_KSeF'
        : 'Dokumenty_KSeF';
    case 'ADVANCES':
      return lang === 'en' ? 'Advances' : lang === 'both' ? 'Zaliczki_-_Advances' : 'Zaliczki';
    case 'DELEGATIONS':
      return lang === 'en' ? 'Delegations' : lang === 'both' ? 'Delegacje_-_Delegations' : 'Delegacje';
    case 'FISCAL_REPORTS':
      return lang === 'en'
        ? 'Fiscal_Reports'
        : lang === 'both'
        ? 'Raporty_fiskalne_-_Fiscal_Reports'
        : 'Raporty_fiskalne';
    case 'CASH_DESK':
      return lang === 'en'
        ? 'Cash_Desk'
        : lang === 'both'
        ? 'Kasa_gotowkowa_-_Cash_Desk'
        : 'Kasa_gotowkowa';
    case 'COMPENSATIONS':
      return lang === 'en' ? 'Compensations' : lang === 'both' ? 'Kompensaty_-_Compensations' : 'Kompensaty';
    case 'BANK_STATEMENTS':
      return lang === 'en'
        ? 'Bank_Statements'
        : lang === 'both'
        ? 'Wyciagi_bankowe_-_Bank_Statements'
        : 'Wyciagi_bankowe';
    case 'GRANTS':
      return lang === 'en' ? 'Grants' : lang === 'both' ? 'Granty_-_Grants' : 'Granty';
  }
}

function getMonthKeyFromDate(dateIso: string, fallbackYear: number): string {
  const clean = String(dateIso || '').trim().substring(0, 7);
  if (/^\d{4}-\d{2}$/.test(clean)) return clean;
  return `${fallbackYear}-00`;
}

/**
 * Builds the deterministic folder/file plan for the selected Finances ZIP export scope
 * without performing any network calls.
 */
export function buildDocumentsZipPlan(
  inputs: DocumentsZipPlannerInputs,
  options: DocumentsZipExportOptions
): DocumentsZipPlan {
  const { dateFrom, dateTo } = normalizeDateRange(options.year, options.dateFrom, options.dateTo);
  const selectedSet = new Set<DocumentsZipCategory>(options.categories || []);
  const lang: DocumentsZipExportLanguage =
    options.lang === 'en' ? 'en' : options.lang === 'both' ? 'both' : 'pl';
  const folderStructure: DocumentsZipFolderStructure =
    options.folderStructure === 'BY_CATEGORY' ? 'BY_CATEGORY' : 'BY_MONTH';
  const includeKsefXml = Boolean(options.includeKsefXml);

  const statsByCategory: Record<DocumentsZipCategory, DocumentsZipCategoryStats> = {
    NON_KSEF_DOCS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    KSEF_DOCS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    ADVANCES: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    DELEGATIONS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    FISCAL_REPORTS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    CASH_DESK: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    COMPENSATIONS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    BANK_STATEMENTS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    GRANTS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 }
  };

  const files: DocumentsZipFileEntry[] = [];
  const missingAttachmentRecords: DocumentsZipSkippedEntry[] = [];
  const usedPathsLower = new Set<string>();

  // 1. Accounting Documents (Non-KSeF and KSeF)
  const sortedDocs = [...(inputs.documents || [])]
    .filter((d) => d && d.status !== 'CANCELLED' && d.status !== 'DRAFT')
    .sort((a, b) => {
      const da = (a.issuedOn || a.saleDate || '').substring(0, 10);
      const db = (b.issuedOn || b.saleDate || '').substring(0, 10);
      const cmp = da.localeCompare(db);
      return cmp !== 0 ? cmp : String(a.invoiceNumber || a.id).localeCompare(String(b.invoiceNumber || b.id));
    });

  for (const doc of sortedDocs) {
    const docDate = (doc.issuedOn || doc.saleDate || '').substring(0, 10);
    if (!isIsoDateInRange(docDate, dateFrom, dateTo)) continue;

    const ksef = isKsefDocument(doc);
    const cat: DocumentsZipCategory = ksef ? 'KSEF_DOCS' : 'NON_KSEF_DOCS';
    if (!selectedSet.has(cat)) continue;

    const monthKey = getMonthKeyFromDate(docDate, options.year);
    const docNum = doc.invoiceNumber || doc.ksefNumber || doc.id;
    const counterparty =
      doc.documentType === 'REVENUE'
        ? doc.issuedTo || doc.issuedBy || ''
        : doc.issuedBy || doc.issuedTo || '';
    const catFolder = getCategoryFolderName(cat, lang);
    const allAtts = (doc.attachments || []).filter(hasAttachmentLocator);
    const exportAtts = ksef && !includeKsefXml
      ? allAtts.filter((att) => !isKsefXmlAttachment(att))
      : allAtts;

    statsByCategory[cat].matchedRecords++;

    if (exportAtts.length === 0) {
      statsByCategory[cat].recordsWithoutFiles++;
      missingAttachmentRecords.push({
        category: cat,
        monthKey,
        date: docDate,
        recordNumber: docNum,
        counterparty,
        recordTitle: doc.notes || doc.documentType,
        reason: 'NO_ATTACHMENT'
      });
      continue;
    }

    const basePrefix = [
      docDate || monthKey,
      sanitizeZipSegment(docNum, doc.id, 48),
      counterparty ? sanitizeZipSegment(counterparty, '', 40) : ''
    ]
      .filter(Boolean)
      .join('__');

    exportAtts.forEach((att, idx) => {
      const origName = String(att.fileName || att.name || 'attachment').trim();
      const { stem, ext } = splitFileNameExt(origName, att.contentType);
      const isXml = ksef && isKsefXmlAttachment(att);
      const roleLabel = isXml ? 'KSeF_XML' : zipL(lang, 'Dokument', 'Document');
      const multiSuffix = exportAtts.length > 1 && !isXml ? `_${idx + 1}` : '';
      const cleanStem = !isXml && stem && stem.toLowerCase() !== 'attachment'
        ? `__${sanitizeZipSegment(stem, 'zal', 32)}`
        : '';
      const rawFileName = `${basePrefix}${multiSuffix}${cleanStem}${ext}`;
      const prefixPath = buildZipCategoryMonthPrefix(monthKey, catFolder, folderStructure);
      const zipPath = allocateUniqueZipPath(`${prefixPath}/${rawFileName}`, usedPathsLower);

      statsByCategory[cat].filesCount++;
      files.push({
        id: `doc:${doc.id}:${idx}`,
        category: cat,
        monthKey,
        date: docDate,
        recordNumber: docNum,
        counterparty,
        recordTitle: doc.notes || doc.documentType,
        attachmentRole: roleLabel,
        originalFileName: origName,
        zipPath,
        attachment: att,
        signContext: { contextType: 'document', contextId: doc.id }
      });
    });
  }

  // 2a. Advances (printable HTML settlement + submission attachments + linked docs & delegations)
  if (selectedSet.has('ADVANCES')) {
    const advFolderName = getCategoryFolderName('ADVANCES', lang);
    const advDocPoolMap = new Map<string, DocumentRecord>();
    for (const d of [...(inputs.documents || []), ...(inputs.advanceDocuments || [])]) {
      if (d?.id && !advDocPoolMap.has(d.id)) advDocPoolMap.set(d.id, d);
    }
    const advDelPoolMap = new Map<string, DelegationRecord>();
    for (const del of [...(inputs.delegations || []), ...(inputs.advanceDelegations || [])]) {
      if (del?.id && !advDelPoolMap.has(del.id)) advDelPoolMap.set(del.id, del);
    }

    const sortedAdvs = [...(inputs.advances || [])].sort((a, b) => {
      const da = String(a.payoutDate || a.settledDate || '').substring(0, 10);
      const db = String(b.payoutDate || b.settledDate || '').substring(0, 10);
      const cmp = da.localeCompare(db);
      return cmp !== 0 ? cmp : String(a.advanceNumber || a.id).localeCompare(String(b.advanceNumber || b.id), 'pl');
    });

    for (const adv of sortedAdvs) {
      if (!adv?.id) continue;
      const advDate = String(adv.payoutDate || adv.settledDate || '').substring(0, 10);
      if (!isIsoDateInRange(advDate, dateFrom, dateTo)) continue;

      const monthKey = getMonthKeyFromDate(advDate, options.year);
      const advNum = adv.advanceNumber || adv.id;
      const person = adv.recipientName || '';
      const subFolder =
        [
          sanitizeZipSegment(advNum, adv.id, 36),
          person ? sanitizeZipSegment(person, '', 40) : ''
        ]
          .filter(Boolean)
          .join('__') || sanitizeZipSegment(adv.id, 'zaliczka', 40);
      const advBasePath = `${buildZipCategoryMonthPrefix(monthKey, advFolderName, folderStructure)}/${subFolder}`;

      statsByCategory.ADVANCES.matchedRecords++;
      let exportedAnyForAdvance = false;

      if (!options.skipGeneratedHtml) {
        exportedAnyForAdvance = true;
        const safeNum = sanitizeZipSegment(advNum, adv.id, 36);
        const htmlName =
          lang === 'en'
            ? `00_Settlement_${safeNum}.html`
            : lang === 'both'
            ? `00_Rozliczenie_Settlement_${safeNum}.html`
            : `00_Rozliczenie_${safeNum}.html`;
        const zipPath = allocateUniqueZipPath(`${advBasePath}/${htmlName}`, usedPathsLower);

        statsByCategory.ADVANCES.filesCount++;
        files.push({
          id: `advance_html:${adv.id}`,
          category: 'ADVANCES',
          monthKey,
          date: advDate,
          recordNumber: advNum,
          counterparty: person,
          recordTitle: adv.explanationAndBudget || zipL(lang, 'Rozliczenie zaliczki', 'Advance settlement'),
          attachmentRole: zipL(lang, 'Rozliczenie zaliczki (HTML)', 'Advance settlement (HTML)'),
          originalFileName: htmlName,
          zipPath,
          inlineHtmlSpec: { kind: 'ADVANCE_SUMMARY', recordId: adv.id }
        });
      }

      // Recipient settlement submission attachments
      const submission = adv.settlementRequest?.submission;
      if (submission && typeof submission === 'object') {
        const subAtts: Array<{ role: string; att: DocumentAttachmentItem }> = [];
        for (const item of submission.items || []) {
          for (const att of item?.attachments || []) {
            if (hasAttachmentLocator(att)) {
              subAtts.push({
                role: zipL(lang, 'Załącznik rozliczenia', 'Settlement attachment'),
                att
              });
            }
          }
        }
        for (const att of submission.returnConfirmationAttachments || []) {
          if (hasAttachmentLocator(att)) {
            subAtts.push({
              role: zipL(lang, 'Potwierdzenie zwrotu', 'Return confirmation'),
              att
            });
          }
        }

        subAtts.forEach((entry, idx) => {
          exportedAnyForAdvance = true;
          const origName = String(entry.att.fileName || entry.att.name || `zalacznik_${idx + 1}`).trim();
          const { stem, ext } = splitFileNameExt(origName, entry.att.contentType);
          const safeStem = sanitizeZipSegment(stem, `zalacznik_${idx + 1}`, 64);
          const zipPath = allocateUniqueZipPath(`${advBasePath}/${safeStem}${ext}`, usedPathsLower);
          statsByCategory.ADVANCES.filesCount++;
          files.push({
            id: `advance:${adv.id}:sub:${idx}`,
            category: 'ADVANCES',
            monthKey,
            date: advDate,
            recordNumber: advNum,
            counterparty: person,
            recordTitle: adv.explanationAndBudget || advNum,
            attachmentRole: entry.role,
            originalFileName: origName,
            zipPath,
            attachment: entry.att,
            signContext: { contextType: 'subledger', contextId: adv.id }
          });
        });
      }

      // Linked settled documents & delegations
      const advLinkedFolder = zipL(lang, '01_Dokumenty_powiazane', '01_Linked_Documents').replace(/\s+\/\s+/g, '_');
      const linkedDocIds = Array.from(
        new Set([
          ...(adv.settledDocumentIds || []),
          ...(adv.settledDocumentSummaries || []).map((d) => d.id)
        ].filter(Boolean))
      );
      for (const docId of linkedDocIds) {
        const doc = advDocPoolMap.get(docId);
        if (!doc || doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
        const docDate = (doc.issuedOn || doc.saleDate || advDate).substring(0, 10);
        const docNum = doc.invoiceNumber || doc.ksefNumber || doc.id;
        const counterparty = doc.issuedBy || doc.issuedTo || '';
        const rawAtts = (doc.attachments || []).filter(hasAttachmentLocator).filter((att) => {
          if (isKsefXmlAttachment(att)) return includeKsefXml;
          return true;
        });
        rawAtts.forEach((att, idx) => {
          exportedAnyForAdvance = true;
          const origName = String(att.fileName || att.name || 'document').trim();
          const { stem, ext } = splitFileNameExt(origName, att.contentType);
          const isXml = isKsefXmlAttachment(att);
          const basePrefix = [
            docDate || undefined,
            sanitizeZipSegment(docNum, doc.id, 36),
            counterparty ? sanitizeZipSegment(counterparty, '', 28) : undefined
          ]
            .filter(Boolean)
            .join('__');
          const cleanStem =
            !isXml && stem && stem.toLowerCase() !== 'attachment'
              ? `__${sanitizeZipSegment(stem, 'zal', 30)}`
              : '';
          const rawFileName = `${basePrefix}${rawAtts.length > 1 && !isXml ? `_${idx + 1}` : ''}${cleanStem}${ext}`;
          const zipPath = allocateUniqueZipPath(`${advBasePath}/${advLinkedFolder}/${rawFileName}`, usedPathsLower);
          statsByCategory.ADVANCES.filesCount++;
          files.push({
            id: `advance:${adv.id}:doc:${doc.id}:${idx}`,
            category: 'ADVANCES',
            monthKey,
            date: docDate,
            recordNumber: `${advNum} / ${docNum}`,
            counterparty: counterparty || person,
            recordTitle: doc.notes || doc.documentType,
            attachmentRole: isXml
              ? 'KSeF_XML'
              : zipL(lang, 'Dokument powiązany', 'Linked document'),
            originalFileName: origName,
            zipPath,
            attachment: att,
            signContext: { contextType: 'document', contextId: doc.id }
          });
        });
      }

      const linkedDelIds = Array.from(
        new Set([
          ...(adv.settledDelegationIds || []),
          ...(adv.settledDelegationSummaries || []).map((d) => d.id)
        ].filter(Boolean))
      );
      for (const delId of linkedDelIds) {
        const del = advDelPoolMap.get(delId);
        if (!del) continue;
        const seq = del.sequenceNumber || del.id;
        const delSubFolder = [
          zipL(lang, 'Delegacja', 'Delegation'),
          sanitizeZipSegment(seq, del.id, 30),
          del.recipientName ? sanitizeZipSegment(del.recipientName, '', 36) : ''
        ]
          .filter(Boolean)
          .join('__');

        const collected: Array<{ role: string; att: DocumentAttachmentItem }> = [];
        if (hasAttachmentLocator(del.delegationFormAttachment)) {
          collected.push({
            role: zipL(lang, 'Formularz_delegacji', 'Delegation_Form'),
            att: del.delegationFormAttachment
          });
        }
        for (const att of del.ticketAttachments || []) {
          if (hasAttachmentLocator(att)) {
            collected.push({ role: zipL(lang, 'Bilet', 'Ticket'), att });
          }
        }
        for (const att of del.otherReceipts || []) {
          if (hasAttachmentLocator(att)) {
            collected.push({ role: zipL(lang, 'Rachunek', 'Receipt'), att });
          }
        }
        collected.forEach((entry, idx) => {
          exportedAnyForAdvance = true;
          const origName = String(entry.att.fileName || entry.att.name || 'zalacznik').trim();
          const { stem, ext } = splitFileNameExt(origName, entry.att.contentType);
          const safeStem =
            stem
              .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
              .replace(/^\.+|\.+$/g, '')
              .trim() || `zalacznik_${idx + 1}`;
          const zipPath = allocateUniqueZipPath(
            `${advBasePath}/${advLinkedFolder}/${delSubFolder}/${safeStem}${ext}`,
            usedPathsLower
          );
          statsByCategory.ADVANCES.filesCount++;
          files.push({
            id: `advance:${adv.id}:del:${del.id}:${idx}`,
            category: 'ADVANCES',
            monthKey,
            date: advDate,
            recordNumber: `${advNum} / ${seq}`,
            counterparty: del.recipientName || person,
            recordTitle: [del.purpose, del.destination].filter(Boolean).join(' - '),
            attachmentRole: entry.role,
            originalFileName: origName,
            zipPath,
            attachment: entry.att,
            signContext: { contextType: 'subledger', contextId: del.id }
          });
        });
      }

      if (!exportedAnyForAdvance) {
        statsByCategory.ADVANCES.recordsWithoutFiles++;
        missingAttachmentRecords.push({
          category: 'ADVANCES',
          monthKey,
          date: advDate,
          recordNumber: advNum,
          counterparty: person,
          recordTitle: adv.explanationAndBudget || '',
          reason: 'NO_ATTACHMENT'
        });
      }
    }
  }

  // 2. Delegations (sub-folder per delegation inside YYYY-MM/Delegacje/)
  if (selectedSet.has('DELEGATIONS')) {
    const delFolderName = getCategoryFolderName('DELEGATIONS', lang);
    const sortedDels = [...(inputs.delegations || [])].sort((a, b) => {
      const da = (a.receivedDate || a.settledDate || a.endDate || '').substring(0, 10);
      const db = (b.receivedDate || b.settledDate || b.endDate || '').substring(0, 10);
      const cmp = da.localeCompare(db);
      return cmp !== 0 ? cmp : String(a.sequenceNumber || a.id).localeCompare(String(b.sequenceNumber || b.id));
    });

    for (const del of sortedDels) {
      const delDate = (
        del.receivedDate ||
        del.settledDate ||
        del.endDate ||
        ''
      ).substring(0, 10);
      if (!isIsoDateInRange(delDate, dateFrom, dateTo)) continue;

      const monthKey = getMonthKeyFromDate(delDate, options.year);
      const seq = del.sequenceNumber || del.id;
      const person = del.recipientName || '';
      const purpose = [del.purpose, del.destination].filter(Boolean).join(' - ');

      statsByCategory.DELEGATIONS.matchedRecords++;

      const collected: Array<{ role: string; att: DocumentAttachmentItem }> = [];
      if (hasAttachmentLocator(del.delegationFormAttachment)) {
        collected.push({
          role: zipL(lang, 'Formularz_delegacji', 'Delegation_Form'),
          att: del.delegationFormAttachment
        });
      }
      for (const att of del.ticketAttachments || []) {
        if (hasAttachmentLocator(att)) {
          collected.push({
            role: zipL(lang, 'Bilet', 'Ticket'),
            att
          });
        }
      }
      for (const att of del.otherReceipts || []) {
        if (hasAttachmentLocator(att)) {
          collected.push({
            role: zipL(lang, 'Rachunek', 'Receipt'),
            att
          });
        }
      }

      if (collected.length === 0) {
        statsByCategory.DELEGATIONS.recordsWithoutFiles++;
        missingAttachmentRecords.push({
          category: 'DELEGATIONS',
          monthKey,
          date: delDate,
          recordNumber: seq,
          counterparty: person,
          recordTitle: purpose,
          reason: 'NO_ATTACHMENT'
        });
        continue;
      }

      const subFolder = [
        sanitizeZipSegment(seq, del.id, 36),
        person ? sanitizeZipSegment(person, '', 40) : ''
      ]
        .filter(Boolean)
        .join('__');

      collected.forEach((entry, idx) => {
        const origName = String(entry.att.fileName || entry.att.name || '').trim();
        const { stem, ext } = splitFileNameExt(origName || 'zalacznik', entry.att.contentType);
        const safeOriginalStem =
          stem
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .replace(/^\.+|\.+$/g, '')
            .trim() || `zalacznik_${idx + 1}`;
        const rawFileName = `${safeOriginalStem}${ext}`;
        const prefixPath = buildZipCategoryMonthPrefix(monthKey, delFolderName, folderStructure);
        const zipPath = allocateUniqueZipPath(`${prefixPath}/${subFolder}/${rawFileName}`, usedPathsLower);

        statsByCategory.DELEGATIONS.filesCount++;
        files.push({
          id: `del:${del.id}:${idx}`,
          category: 'DELEGATIONS',
          monthKey,
          date: delDate,
          recordNumber: seq,
          counterparty: person,
          recordTitle: purpose,
          attachmentRole: entry.role,
          originalFileName: origName,
          zipPath,
          attachment: entry.att,
          signContext: { contextType: 'subledger', contextId: del.id }
        });
      });
    }
  }

  // 3. Fiscal Reports (Monthly + Daily)
  if (selectedSet.has('FISCAL_REPORTS')) {
    const fiscalFolderName = getCategoryFolderName('FISCAL_REPORTS', lang);
    const sortedReports = [...(inputs.fiscalReports || [])].sort((a, b) =>
      String(a.monthKey || '').localeCompare(String(b.monthKey || ''))
    );

    for (const rep of sortedReports) {
      const repMonthKey = /^\d{4}-\d{2}$/.test(String(rep.monthKey || ''))
        ? String(rep.monthKey).substring(0, 7)
        : `${rep.year || options.year}-${String(rep.monthNumber || 1).padStart(2, '0')}`;

      if (isMonthInRange(repMonthKey, dateFrom, dateTo)) {
        statsByCategory.FISCAL_REPORTS.matchedRecords++;
        const monthlyLabel = `${repMonthKey} (${zipL(lang, 'Raport miesięczny', 'Monthly report')})`;
        if (hasAttachmentLocator(rep.reportAttachment)) {
          const origName = String(rep.reportAttachment.fileName || rep.reportAttachment.name || 'monthly.pdf').trim();
          const { ext } = splitFileNameExt(origName, rep.reportAttachment.contentType);
          const baseName =
            lang === 'en'
              ? `${repMonthKey}_monthly_report${ext}`
              : lang === 'both'
              ? `${repMonthKey}_raport_miesieczny_monthly_report${ext}`
              : `${repMonthKey}_raport_miesieczny${ext}`;
          const prefixPath = buildZipCategoryMonthPrefix(repMonthKey, fiscalFolderName, folderStructure);
          const zipPath = allocateUniqueZipPath(`${prefixPath}/${baseName}`, usedPathsLower);

          statsByCategory.FISCAL_REPORTS.filesCount++;
          files.push({
            id: `fisc_m:${rep.id}`,
            category: 'FISCAL_REPORTS',
            monthKey: repMonthKey,
            date: `${repMonthKey}-01`,
            recordNumber: monthlyLabel,
            counterparty: '',
            recordTitle: rep.notes || monthlyLabel,
            attachmentRole: zipL(lang, 'Miesięczny raport fiskalny', 'Monthly fiscal report'),
            originalFileName: origName,
            zipPath,
            attachment: rep.reportAttachment,
            signContext: { contextType: 'fiscal', contextId: rep.id }
          });
        } else {
          statsByCategory.FISCAL_REPORTS.recordsWithoutFiles++;
          missingAttachmentRecords.push({
            category: 'FISCAL_REPORTS',
            monthKey: repMonthKey,
            date: `${repMonthKey}-01`,
            recordNumber: monthlyLabel,
            counterparty: '',
            recordTitle: rep.notes || monthlyLabel,
            reason: 'NO_ATTACHMENT'
          });
        }
      }

      const sortedDaily = [...(rep.dailyReports || [])].sort((a, b) =>
        (a.saleDate || a.printDate || '').localeCompare(b.saleDate || b.printDate || '')
      );
      for (const dr of sortedDaily) {
        const drDate = (dr.saleDate || dr.printDate || `${repMonthKey}-01`).substring(0, 10);
        if (!isIsoDateInRange(drDate, dateFrom, dateTo)) continue;

        const drMonthKey = getMonthKeyFromDate(drDate, options.year);
        const drNum = dr.reportNumber || dr.dailyReportNumber || dr.id;
        statsByCategory.FISCAL_REPORTS.matchedRecords++;

        if (!hasAttachmentLocator(dr.reportAttachment)) {
          statsByCategory.FISCAL_REPORTS.recordsWithoutFiles++;
          missingAttachmentRecords.push({
            category: 'FISCAL_REPORTS',
            monthKey: drMonthKey,
            date: drDate,
            recordNumber: `${zipL(lang, 'Dobowy', 'Daily')} ${drNum}`,
            counterparty: '',
            recordTitle: dr.notes || '',
            reason: 'NO_ATTACHMENT'
          });
          continue;
        }

        const origName = String(dr.reportAttachment.fileName || dr.reportAttachment.name || 'daily.pdf').trim();
        const { ext } = splitFileNameExt(origName, dr.reportAttachment.contentType);
        const prefix = lang === 'en' ? 'daily' : lang === 'both' ? 'dobowy_daily' : 'dobowy';
        const rawFileName = `${prefix}_${sanitizeZipSegment(drNum, dr.id, 30)}_${drDate}${ext}`;
        const prefixPath = buildZipCategoryMonthPrefix(drMonthKey, fiscalFolderName, folderStructure);
        const zipPath = allocateUniqueZipPath(`${prefixPath}/${rawFileName}`, usedPathsLower);

        statsByCategory.FISCAL_REPORTS.filesCount++;
        files.push({
          id: `fisc_d:${rep.id}:${dr.id}`,
          category: 'FISCAL_REPORTS',
          monthKey: drMonthKey,
          date: drDate,
          recordNumber: `${zipL(lang, 'Dobowy', 'Daily')} ${drNum}`,
          counterparty: '',
          recordTitle: dr.notes || '',
          attachmentRole: zipL(lang, 'Dobowy raport fiskalny', 'Daily fiscal report'),
          originalFileName: origName,
          zipPath,
          attachment: dr.reportAttachment,
          signContext: { contextType: 'fiscal', contextId: rep.id }
        });
      }
    }
  }

  // 4a. Compensations
  if (selectedSet.has('COMPENSATIONS')) {
    const compFolderName = getCategoryFolderName('COMPENSATIONS', lang);

    const sortedComps = [...(inputs.compensations || [])].sort((a, b) =>
      getCompensationEffectiveDate(a).localeCompare(getCompensationEffectiveDate(b))
    );
    for (const comp of sortedComps) {
      const compDate = getCompensationEffectiveDate(comp).substring(0, 10);
      if (!isIsoDateInRange(compDate, dateFrom, dateTo)) continue;

      const monthKey = getMonthKeyFromDate(compDate, options.year);
      const compNum = comp.compensationNumber || comp.id;
      const party = comp.counterpartyName || '';
      const atts = (comp.attachments || []).filter(hasAttachmentLocator);
      statsByCategory.COMPENSATIONS.matchedRecords++;

      if (atts.length === 0) {
        statsByCategory.COMPENSATIONS.recordsWithoutFiles++;
        missingAttachmentRecords.push({
          category: 'COMPENSATIONS',
          monthKey,
          date: compDate,
          recordNumber: compNum,
          counterparty: party,
          recordTitle: comp.notes || zipL(lang, 'Kompensata', 'Compensation'),
          reason: 'NO_ATTACHMENT'
        });
        continue;
      }

      const basePrefix = [
        compDate || monthKey,
        sanitizeZipSegment(compNum, comp.id, 36),
        party ? sanitizeZipSegment(party, '', 36) : ''
      ]
        .filter(Boolean)
        .join('__');

      atts.forEach((att, idx) => {
        const origName = String(att.fileName || att.name || 'compensation.pdf').trim();
        const { stem, ext } = splitFileNameExt(origName, att.contentType);
        const multiSuffix = atts.length > 1 ? `_${idx + 1}` : '';
        const cleanStem = stem && stem.toLowerCase() !== 'attachment'
          ? `__${sanitizeZipSegment(stem, 'zal', 30)}`
          : '';
        const rawFileName = `${basePrefix}${multiSuffix}${cleanStem}${ext}`;
        const prefixPath = buildZipCategoryMonthPrefix(monthKey, compFolderName, folderStructure);
        const zipPath = allocateUniqueZipPath(`${prefixPath}/${rawFileName}`, usedPathsLower);

        statsByCategory.COMPENSATIONS.filesCount++;
        files.push({
          id: `comp:${comp.id}:${idx}`,
          category: 'COMPENSATIONS',
          monthKey,
          date: compDate,
          recordNumber: compNum,
          counterparty: party,
          recordTitle: comp.notes || zipL(lang, 'Kompensata', 'Compensation'),
          attachmentRole: zipL(lang, 'Kompensata', 'Compensation'),
          originalFileName: origName,
          zipPath,
          attachment: att,
          signContext: { contextType: 'subledger', contextId: comp.id }
        });
      });
    }
  }

  // 4b. Monthly Reconciliation Bank Statements
  if (selectedSet.has('BANK_STATEMENTS')) {
    const stmtFolderName = getCategoryFolderName('BANK_STATEMENTS', lang);

    for (const rec of inputs.reconciliations || []) {
      const recYear = rec.year || options.year;
      for (const monthRow of rec.months || []) {
        const mNum = Number(monthRow?.month);
        if (!Number.isFinite(mNum) || mNum < 1 || mNum > 12) continue;
        const mKey = `${recYear}-${String(Math.floor(mNum)).padStart(2, '0')}`;
        if (!isMonthInRange(mKey, dateFrom, dateTo)) continue;

        const statements: Array<{ currency: 'PLN' | 'EUR'; att: DocumentAttachmentItem }> = [];
        if (hasAttachmentLocator(monthRow.plnStatementAttachment)) {
          statements.push({ currency: 'PLN', att: monthRow.plnStatementAttachment });
        }
        if (hasAttachmentLocator(monthRow.eurStatementAttachment)) {
          statements.push({ currency: 'EUR', att: monthRow.eurStatementAttachment });
        }
        if (statements.length === 0) continue;

        for (const st of statements) {
          statsByCategory.BANK_STATEMENTS.matchedRecords++;
          const origName = String(st.att.fileName || st.att.name || `statement_${st.currency}.pdf`).trim();
          const { ext } = splitFileNameExt(origName, st.att.contentType);
          const rawFileName =
            lang === 'en'
              ? `${mKey}_bank_statement_${st.currency}${ext}`
              : lang === 'both'
              ? `${mKey}_wyciag_bank_statement_${st.currency}${ext}`
              : `${mKey}_wyciag_${st.currency}${ext}`;
          const prefixPath = buildZipCategoryMonthPrefix(mKey, stmtFolderName, folderStructure);
          const zipPath = allocateUniqueZipPath(`${prefixPath}/${rawFileName}`, usedPathsLower);

          statsByCategory.BANK_STATEMENTS.filesCount++;
          files.push({
            id: `stmt:${rec.id}:${mKey}:${st.currency}`,
            category: 'BANK_STATEMENTS',
            monthKey: mKey,
            date: `${mKey}-01`,
            recordNumber: `${mKey} (${st.currency})`,
            counterparty: '',
            recordTitle: zipL(lang, `Wyciąg bankowy ${st.currency}`, `Bank statement ${st.currency}`),
            attachmentRole: zipL(lang, `Wyciąg bankowy ${st.currency}`, `Bank statement ${st.currency}`),
            originalFileName: origName,
            zipPath,
            attachment: st.att,
            signContext: { contextType: 'subledger', contextId: rec.id }
          });
        }
      }
    }
  }

  // 5. Cash Desk (PLN): RK per non-empty month, Annual Protocol (when cash desk active or opening != 0), plus S3 KP/KW attachments
  if (selectedSet.has('CASH_DESK')) {
    const cashFolderName = getCategoryFolderName('CASH_DESK', lang);
    const openingCash = Number(inputs.openingCashBalancePln) || 0;
    const allYearCashTxs = (inputs.cashTransactions || []).filter(
      (t) => t && isCashTransaction(t) && (!t.year || Number(t.year) === Number(options.year))
    );
    const cashUsedOrNonZero = Math.abs(openingCash) >= 0.005 || allYearCashTxs.length > 0;

    if (cashUsedOrNonZero) {
      const cashInRange = allYearCashTxs.filter((t) => {
        const d = (t.operationDate || t.bookingDate || '').substring(0, 10);
        return isIsoDateInRange(d, dateFrom, dateTo);
      });

      const allActiveMonthsSet = new Set<string>();
      for (const tx of allYearCashTxs) {
        const d = (tx.operationDate || tx.bookingDate || '').substring(0, 10);
        const mKey = getMonthKeyFromDate(d, options.year);
        if (/^\d{4}-\d{2}$/.test(mKey)) {
          allActiveMonthsSet.add(mKey);
        }
      }
      const allActiveMonthsSorted = Array.from(allActiveMonthsSet).sort();

      const activeMonthsSet = new Set<string>();
      for (const tx of cashInRange) {
        const d = (tx.operationDate || tx.bookingDate || '').substring(0, 10);
        const mKey = getMonthKeyFromDate(d, options.year);
        if (isMonthInRange(mKey, dateFrom, dateTo)) {
          activeMonthsSet.add(mKey);
        }
      }

      // Skip zero-operation RK months completely; number continuously (1, 2, 3...) across active months in the year
      for (const mKey of Array.from(activeMonthsSet).sort()) {
        statsByCategory.CASH_DESK.matchedRecords++;
        statsByCategory.CASH_DESK.filesCount++;
        const seqIdx = allActiveMonthsSorted.indexOf(mKey);
        const seqNum = seqIdx >= 0 ? seqIdx + 1 : 1;
        const seqStr = String(seqNum).padStart(2, '0');
        const rkFileName =
          lang === 'en'
            ? `Cash_Report_RK_${seqStr}_${options.year}.xlsx`
            : `Raport_kasowy_RK_${seqStr}_${options.year}.xlsx`;
        const prefixPath = buildZipCategoryMonthPrefix(mKey, cashFolderName, folderStructure);
        const zipPath = allocateUniqueZipPath(`${prefixPath}/${rkFileName}`, usedPathsLower);
        files.push({
          id: `cash_rk:${mKey}`,
          category: 'CASH_DESK',
          monthKey: mKey,
          date: `${mKey}-01`,
          recordNumber: `RK nr ${seqNum}/${options.year}`,
          counterparty: '',
          recordTitle: zipL(lang, `Raport Kasowy RK nr ${seqNum}/${options.year}`, `Cash Report RK ${seqNum}/${options.year}`),
          attachmentRole: zipL(lang, 'Raport Kasowy (XLSX)', 'Cash Report (XLSX)'),
          originalFileName: rkFileName,
          zipPath,
          inlineHtmlSpec: { kind: 'CASH_RK_XLSX', recordId: mKey }
        });
      }

      // Annual protocol on 31.12 whenever year had opening balance or >= 1 operation (even if ending balance is 0.00 PLN)
      const decKey = `${options.year}-12`;
      if (dateTo >= `${options.year}-12-31` || isMonthInRange(decKey, dateFrom, dateTo) || dateFrom === `${options.year}-01-01`) {
        statsByCategory.CASH_DESK.matchedRecords++;
        statsByCategory.CASH_DESK.filesCount++;
        const protoFileName =
          lang === 'en'
            ? `Cash_Count_Protocol_31_12_${options.year}.xlsx`
            : `Protokol_stanu_kasy_31_12_${options.year}.xlsx`;
        const prefixPath = buildZipCategoryMonthPrefix(decKey, cashFolderName, folderStructure);
        const zipPath = allocateUniqueZipPath(`${prefixPath}/${protoFileName}`, usedPathsLower);
        files.push({
          id: `cash_proto:${options.year}`,
          category: 'CASH_DESK',
          monthKey: decKey,
          date: `${options.year}-12-31`,
          recordNumber: `31.12.${options.year}`,
          counterparty: '',
          recordTitle: zipL(lang, `Protokół stanu kasy z dnia 31 grudnia ${options.year}`, `Cash Count Protocol 31.12.${options.year}`),
          attachmentRole: zipL(lang, 'Protokół stanu kasy (XLSX)', 'Cash Count Protocol (XLSX)'),
          originalFileName: protoFileName,
          zipPath,
          inlineHtmlSpec: { kind: 'CASH_PROTOCOL_XLSX', recordId: String(options.year) }
        });
      }

      // Cash desk KP/KW S3 attachments
      for (const tx of cashInRange) {
        const txDate = (tx.operationDate || tx.bookingDate || '').substring(0, 10);
        const mKey = getMonthKeyFromDate(txDate, options.year);
        const opNo = tx.cashOperationNumber || tx.id;
        const attList = (tx.attachments || []).filter((att) => hasAttachmentLocator(att) && !isKsefXmlAttachment(att));
        if (attList.length === 0) continue;

        statsByCategory.CASH_DESK.matchedRecords++;
        attList.forEach((att, idx) => {
          const origName = String(att.fileName || att.name || 'dowod_kasowy.pdf').trim();
          const { stem, ext } = splitFileNameExt(origName, att.contentType);
          const idxSuffix = attList.length > 1 ? `_${idx + 1}` : '';
          const safeFile = `${sanitizeZipSegment(opNo, tx.id, 30)}_${sanitizeZipSegment(txDate || mKey, mKey, 15)}_${sanitizeZipSegment(stem, 'zalacznik', 50)}${idxSuffix}${ext}`;
          const prefixPath = buildZipCategoryMonthPrefix(mKey, cashFolderName, folderStructure);
          const zipPath = allocateUniqueZipPath(`${prefixPath}/${safeFile}`, usedPathsLower);
          statsByCategory.CASH_DESK.filesCount++;
          files.push({
            id: `cash_att:${tx.id}:${idx}`,
            category: 'CASH_DESK',
            monthKey: mKey,
            date: txDate,
            recordNumber: opNo,
            counterparty: tx.partyName || '',
            recordTitle: tx.transferTitle || '',
            attachmentRole: zipL(lang, 'Załącznik KP/KW', 'Cash voucher attachment'),
            originalFileName: origName,
            zipPath,
            attachment: att,
            signContext: { contextType: 'transaction', contextId: tx.id }
          });
        });
      }
    }
  }

  // 6. Grants (formal offer/contract/report PDFs + linked cost documents & delegations, including duplicates)
  if (selectedSet.has('GRANTS')) {
    const grantsFolderName = getCategoryFolderName('GRANTS', lang);
    const grantDocPoolMap = new Map<string, DocumentRecord>();
    for (const d of [...(inputs.documents || []), ...(inputs.grantDocuments || [])]) {
      if (d?.id && !grantDocPoolMap.has(d.id)) grantDocPoolMap.set(d.id, d);
    }
    const grantDelPoolMap = new Map<string, DelegationRecord>();
    for (const del of [...(inputs.delegations || []), ...(inputs.grantDelegations || [])]) {
      if (del?.id && !grantDelPoolMap.has(del.id)) grantDelPoolMap.set(del.id, del);
    }
    const grantDocPool = Array.from(grantDocPoolMap.values());
    const grantDelPool = Array.from(grantDelPoolMap.values());

    const isCustomSubRange =
      dateFrom !== `${options.year}-01-01` || dateTo !== `${options.year}-12-31`;
    const matchesGrantLinkedDateRange = (dateIso: string): boolean =>
      !isCustomSubRange || isIsoDateInRange(dateIso, dateFrom, dateTo);

    const visibleGrants = [...(inputs.grants || [])]
      .filter((g) => {
        if (!g?.id) return false;
        const gStart = String(g.startDate || '').trim().substring(0, 10);
        const gEnd = String(g.endDate || '').trim().substring(0, 10);
        const overlapsRange =
          (gStart || gEnd) ? (!gStart || gStart <= dateTo) && (!gEnd || gEnd >= dateFrom) : isGrantVisibleInYear(g, options.year);
        if (overlapsRange) return true;
        if (g.status === 'OPEN' && isGrantVisibleInYear(g, options.year)) return true;
        const hasDocInRange = grantDocPool.some(
          (doc) =>
            doc.status !== 'CANCELLED' &&
            doc.status !== 'DRAFT' &&
            doc.documentType !== 'REVENUE' &&
            (doc.grantAllocations || []).some((a) => a && a.grantId === g.id) &&
            isIsoDateInRange((doc.issuedOn || doc.saleDate || '').substring(0, 10), dateFrom, dateTo)
        );
        if (hasDocInRange) return true;
        return grantDelPool.some(
          (del) =>
            (del.grantAllocations || []).some((a) => a && a.grantId === g.id) &&
            isIsoDateInRange((del.receivedDate || del.settledDate || del.endDate || '').substring(0, 10), dateFrom, dateTo)
        );
      })
      .sort((a, b) => String(a.code || a.name || '').localeCompare(String(b.code || b.name || ''), 'pl'));

    for (const grant of visibleGrants) {
      statsByCategory.GRANTS.matchedRecords++;
      const grantStart = String(grant.startDate || grant.settledDate || `${options.year}-01-01`).substring(0, 10);
      const monthKey = getMonthKeyFromDate(grantStart, options.year);
      const grantSubFolder =
        [
          sanitizeZipSegment(grant.code, '', 32),
          sanitizeZipSegment(grant.name, '', 48)
        ]
          .filter(Boolean)
          .join('_') || sanitizeZipSegment(grant.id, 'grant', 40);
      const grantBasePath =
        folderStructure === 'BY_MONTH'
          ? `${buildZipCategoryMonthPrefix(monthKey, grantsFolderName, folderStructure)}/${grantSubFolder}`
          : `${grantsFolderName}/${grantSubFolder}`;

      const formalSlots: Array<{
        subDir: string;
        role: string;
        atts: DocumentAttachmentItem[];
      }> = [
        {
          subDir: zipL(lang, '01_Oferta', '01_Offer').replace(/\s+\/\s+/g, '_'),
          role: zipL(lang, 'Oferta grantowa', 'Grant offer'),
          atts: (grant.offerAttachments || []).filter(hasAttachmentLocator)
        },
        {
          subDir: zipL(lang, '02_Umowa', '02_Contract').replace(/\s+\/\s+/g, '_'),
          role: zipL(lang, 'Umowa grantowa', 'Grant agreement'),
          atts: (grant.contractAttachments || []).filter(hasAttachmentLocator)
        },
        {
          subDir: zipL(lang, '03_Sprawozdanie', '03_Report').replace(/\s+\/\s+/g, '_'),
          role: zipL(lang, 'Sprawozdanie grantowe', 'Grant report'),
          atts: (grant.reportAttachments || []).filter(hasAttachmentLocator)
        }
      ];

      let exportedAnyForGrant = false;
      if (!options.skipGeneratedHtml) {
        exportedAnyForGrant = true;
        const safeCode = sanitizeZipSegment(grant.code || grant.id, 'grant', 36);
        const htmlName =
          lang === 'en'
            ? `00_Settlement_${safeCode}.html`
            : lang === 'both'
            ? `00_Rozliczenie_Settlement_${safeCode}.html`
            : `00_Rozliczenie_${safeCode}.html`;
        const zipPath = allocateUniqueZipPath(`${grantBasePath}/${htmlName}`, usedPathsLower);
        statsByCategory.GRANTS.filesCount++;
        files.push({
          id: `grant_html:${grant.id}`,
          category: 'GRANTS',
          monthKey,
          date: grantStart,
          recordNumber: grant.code || grant.id,
          counterparty: grant.grantor || grant.name,
          recordTitle: grant.name || '',
          attachmentRole: zipL(lang, 'Rozliczenie grantu (HTML)', 'Grant settlement (HTML)'),
          originalFileName: htmlName,
          zipPath,
          inlineHtmlSpec: { kind: 'GRANT_SUMMARY', recordId: grant.id }
        });
      }

      for (const slot of formalSlots) {
        slot.atts.forEach((att, idx) => {
          exportedAnyForGrant = true;
          const origName = String(att.fileName || att.name || `${slot.subDir}_${idx + 1}.pdf`).trim();
          const { stem, ext } = splitFileNameExt(origName, att.contentType);
          const safeStem = sanitizeZipSegment(stem, slot.subDir, 64);
          const zipPath = allocateUniqueZipPath(
            `${grantBasePath}/${slot.subDir}/${safeStem}${ext}`,
            usedPathsLower
          );
          statsByCategory.GRANTS.filesCount++;
          files.push({
            id: `grant:${grant.id}:${slot.subDir}:${idx}`,
            category: 'GRANTS',
            monthKey,
            date: grantStart,
            recordNumber: grant.code || grant.id,
            counterparty: grant.grantor || grant.name,
            recordTitle: `${grant.name || ''} (${slot.role})`.trim(),
            attachmentRole: slot.role,
            originalFileName: origName,
            zipPath,
            attachment: att,
            signContext: { contextType: 'subledger', contextId: grant.id }
          });
        });
      }

      const linkedFolder = zipL(lang, '04_Dokumenty_powiazane', '04_Linked_Documents').replace(/\s+\/\s+/g, '_');

      // Linked Cost Documents (intentionally duplicated per grant folder if shared across categories/grants)
      const linkedDocs = grantDocPool
        .filter(
          (doc) =>
            doc.status !== 'CANCELLED' &&
            doc.status !== 'DRAFT' &&
            doc.documentType !== 'REVENUE' &&
            (doc.grantAllocations || []).some((a) => a && a.grantId === grant.id) &&
            matchesGrantLinkedDateRange((doc.issuedOn || doc.saleDate || '').substring(0, 10))
        )
        .sort((a, b) =>
          String(a.issuedOn || a.saleDate || '').localeCompare(String(b.issuedOn || b.saleDate || ''))
        );

      for (const doc of linkedDocs) {
        const docDate = (doc.issuedOn || doc.saleDate || grantStart).substring(0, 10);
        const docMonthKey = getMonthKeyFromDate(docDate, options.year);
        const docGrantBasePath =
          folderStructure === 'BY_MONTH'
            ? `${buildZipCategoryMonthPrefix(docMonthKey, grantsFolderName, folderStructure)}/${grantSubFolder}`
            : grantBasePath;
        const docNum = doc.invoiceNumber || doc.id;
        const counterparty = doc.issuedBy || '';
        const rawAtts = (doc.attachments || []).filter(hasAttachmentLocator).filter((att) => {
          if (isKsefXmlAttachment(att)) return options.includeKsefXml;
          return true;
        });
        rawAtts.forEach((att, idx) => {
          exportedAnyForGrant = true;
          const origName = String(att.fileName || att.name || 'document').trim();
          const { stem, ext } = splitFileNameExt(origName, att.contentType);
          const isXml = isKsefXmlAttachment(att);
          const basePrefix = [
            docDate || undefined,
            sanitizeZipSegment(docNum, doc.id, 36),
            counterparty ? sanitizeZipSegment(counterparty, '', 28) : undefined
          ]
            .filter(Boolean)
            .join('__');
          const cleanStem =
            !isXml && stem && stem.toLowerCase() !== 'attachment'
              ? `__${sanitizeZipSegment(stem, 'zal', 30)}`
              : '';
          const rawFileName = `${basePrefix}${rawAtts.length > 1 && !isXml ? `_${idx + 1}` : ''}${cleanStem}${ext}`;
          const zipPath = allocateUniqueZipPath(
            `${docGrantBasePath}/${linkedFolder}/${rawFileName}`,
            usedPathsLower
          );
          statsByCategory.GRANTS.filesCount++;
          files.push({
            id: `grant:${grant.id}:doc:${doc.id}:${idx}`,
            category: 'GRANTS',
            monthKey: docMonthKey,
            date: docDate,
            recordNumber: `${grant.code} / ${docNum}`,
            counterparty,
            recordTitle: doc.notes || doc.documentType,
            attachmentRole: isXml
              ? 'KSeF_XML'
              : zipL(lang, 'Dokument powiązany', 'Linked document'),
            originalFileName: origName,
            zipPath,
            attachment: att,
            signContext: { contextType: 'document', contextId: doc.id }
          });
        });
      }

      // Linked Delegations
      const linkedDels = grantDelPool
        .filter(
          (del) =>
            (del.grantAllocations || []).some((a) => a && a.grantId === grant.id) &&
            matchesGrantLinkedDateRange((del.receivedDate || del.settledDate || del.endDate || '').substring(0, 10))
        )
        .sort((a, b) =>
          String(a.receivedDate || a.settledDate || '').localeCompare(
            String(b.receivedDate || b.settledDate || '')
          )
        );

      for (const del of linkedDels) {
        const delDate = (del.receivedDate || del.settledDate || del.endDate || grantStart).substring(0, 10);
        const delMonthKey = getMonthKeyFromDate(delDate, options.year);
        const delGrantBasePath =
          folderStructure === 'BY_MONTH'
            ? `${buildZipCategoryMonthPrefix(delMonthKey, grantsFolderName, folderStructure)}/${grantSubFolder}`
            : grantBasePath;
        const seq = del.sequenceNumber || del.id;
        const person = del.recipientName || '';
        const delSubFolder = [
          zipL(lang, 'Delegacja', 'Delegation'),
          sanitizeZipSegment(seq, del.id, 30),
          person ? sanitizeZipSegment(person, '', 36) : ''
        ]
          .filter(Boolean)
          .join('__');

        const collected: Array<{ role: string; att: DocumentAttachmentItem }> = [];
        if (hasAttachmentLocator(del.delegationFormAttachment)) {
          collected.push({
            role: zipL(lang, 'Formularz_delegacji', 'Delegation_Form'),
            att: del.delegationFormAttachment
          });
        }
        for (const att of del.ticketAttachments || []) {
          if (hasAttachmentLocator(att)) {
            collected.push({ role: zipL(lang, 'Bilet', 'Ticket'), att });
          }
        }
        for (const att of del.otherReceipts || []) {
          if (hasAttachmentLocator(att)) {
            collected.push({ role: zipL(lang, 'Rachunek', 'Receipt'), att });
          }
        }

        collected.forEach((entry, idx) => {
          exportedAnyForGrant = true;
          const origName = String(entry.att.fileName || entry.att.name || 'zalacznik').trim();
          const { stem, ext } = splitFileNameExt(origName, entry.att.contentType);
          const safeStem =
            stem
              .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
              .replace(/^\.+|\.+$/g, '')
              .trim() || `zalacznik_${idx + 1}`;
          const zipPath = allocateUniqueZipPath(
            `${delGrantBasePath}/${linkedFolder}/${delSubFolder}/${safeStem}${ext}`,
            usedPathsLower
          );
          statsByCategory.GRANTS.filesCount++;
          files.push({
            id: `grant:${grant.id}:del:${del.id}:${idx}`,
            category: 'GRANTS',
            monthKey: delMonthKey,
            date: delDate,
            recordNumber: `${grant.code} / ${seq}`,
            counterparty: person,
            recordTitle: [del.purpose, del.destination].filter(Boolean).join(' - '),
            attachmentRole: entry.role,
            originalFileName: origName,
            zipPath,
            attachment: entry.att,
            signContext: { contextType: 'subledger', contextId: del.id }
          });
        });
      }

      if (!exportedAnyForGrant) {
        statsByCategory.GRANTS.recordsWithoutFiles++;
        missingAttachmentRecords.push({
          category: 'GRANTS',
          monthKey,
          date: grantStart,
          recordNumber: grant.code || grant.id,
          counterparty: grant.grantor || grant.name,
          recordTitle: grant.name || '',
          reason: 'NO_ATTACHMENT'
        });
      }
    }
  }

  for (const cat of ALL_CATEGORIES) {
    if (!selectedSet.has(cat)) {
      statsByCategory[cat] = { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 };
    }
  }

  return {
    files,
    missingAttachmentRecords,
    statsByCategory,
    dateFrom,
    dateTo
  };
}

function csvCell(raw: unknown): string {
  const normalized = String(raw ?? '').replace(/\r?\n/g, ' ');
  const neutralized = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(normalized) ? `'${normalized}` : normalized;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export interface DocumentsZipIndexRowResult {
  entry: DocumentsZipFileEntry;
  status: 'OK' | 'MISSING_URL' | 'FETCH_FAILED';
  error?: string;
}

/**
 * Generates the UTF-8 CSV manifest placed at the root of the ZIP archive.
 */
export function buildDocumentsZipIndexCsv(params: {
  fileResults: DocumentsZipIndexRowResult[];
  missingAttachmentRecords: DocumentsZipSkippedEntry[];
  lang: DocumentsZipExportLanguage;
  csvSettings?: CsvExportSettings;
}): string {
  const lang: DocumentsZipExportLanguage =
    params.lang === 'en' ? 'en' : params.lang === 'both' ? 'both' : 'pl';
  const settings = params.csvSettings || DEFAULT_CSV_EXPORT_SETTINGS;
  const delimiter = settings.delimiter || ',';

  const categoryLabel = (cat: DocumentsZipCategory): string => {
    switch (cat) {
      case 'NON_KSEF_DOCS':
        return zipL(lang, 'Dokumenty spoza KSeF', 'Financial documents (non-KSeF)');
      case 'KSEF_DOCS':
        return zipL(lang, 'Dokumenty KSeF', 'Financial documents (KSeF)');
      case 'ADVANCES':
        return zipL(lang, 'Zaliczki', 'Advances');
      case 'DELEGATIONS':
        return zipL(lang, 'Delegacje', 'Delegations');
      case 'FISCAL_REPORTS':
        return zipL(lang, 'Raporty fiskalne', 'Fiscal reports');
      case 'COMPENSATIONS':
        return zipL(lang, 'Kompensaty', 'Compensations');
      case 'BANK_STATEMENTS':
        return zipL(lang, 'Wyciągi bankowe', 'Bank statements');
      case 'CASH_DESK':
        return zipL(lang, 'Kasa gotówkowa', 'Cash desk');
      case 'GRANTS':
        return zipL(lang, 'Granty', 'Grants');
    }
  };

  const statusLabel = (st: DocumentsZipIndexRowResult['status'] | 'NO_ATTACHMENT'): string => {
    if (st === 'OK') return 'OK';
    if (st === 'NO_ATTACHMENT') return zipL(lang, 'BRAK_PLIKU', 'NO_FILE');
    if (st === 'MISSING_URL') return zipL(lang, 'BRAK_LINKU', 'NO_URL');
    return zipL(lang, 'BLAD_POBIERANIA', 'DOWNLOAD_ERROR');
  };

  const headers = [
    zipL(lang, 'Status', 'Status'),
    zipL(lang, 'Miesiąc', 'Month'),
    zipL(lang, 'Data', 'Date'),
    zipL(lang, 'Kategoria', 'Category'),
    zipL(lang, 'Numer / ID', 'Number / ID'),
    zipL(lang, 'Kontrahent / Osoba', 'Counterparty / Person'),
    zipL(lang, 'Typ pliku', 'Role'),
    zipL(lang, 'Oryginalna nazwa', 'Original File'),
    zipL(lang, 'Ścieżka w ZIP', 'Path in ZIP'),
    zipL(lang, 'Uwagi', 'Notes')
  ];

  const lines: string[] = [headers.map(csvCell).join(delimiter)];

  for (const res of params.fileResults) {
    const e = res.entry;
    lines.push(
      [
        statusLabel(res.status),
        e.monthKey,
        e.date,
        categoryLabel(e.category),
        e.recordNumber,
        e.counterparty,
        e.attachmentRole,
        e.originalFileName,
        res.status === 'OK' ? e.zipPath : '',
        res.error || e.recordTitle
      ]
        .map(csvCell)
        .join(delimiter)
    );
  }

  for (const m of params.missingAttachmentRecords) {
    lines.push(
      [
        statusLabel(m.reason),
        m.monthKey,
        m.date,
        categoryLabel(m.category),
        m.recordNumber,
        m.counterparty,
        '',
        m.originalFileName || '',
        m.zipPath || '',
        m.error || m.recordTitle
      ]
        .map(csvCell)
        .join(delimiter)
    );
  }

  return (settings.includeBom !== false ? '\uFEFF' : '') + lines.join('\r\n');
}
