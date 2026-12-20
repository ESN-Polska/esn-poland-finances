import { DocumentAttachmentItem, DocumentRecord } from '@models/accounting-document.model';
import { CsvExportSettings, DEFAULT_CSV_EXPORT_SETTINGS } from '@models/configurations.model';
import { FiscalMonthlyReport } from '@models/fiscal-report.model';
import {
  DelegationRecord,
  DocumentCompensationRecord,
  MonthlyReconciliationRecord,
  getCompensationEffectiveDate
} from '@models/subledgers.model';

export type DocumentsZipCategory =
  | 'NON_KSEF_DOCS'
  | 'KSEF_DOCS'
  | 'DELEGATIONS'
  | 'FISCAL_REPORTS'
  | 'COMPENSATIONS_AND_STATEMENTS';

export type DocumentsZipExportLanguage = 'pl' | 'en';

export interface DocumentsZipExportOptions {
  year: number;
  dateFrom: string;
  dateTo: string;
  categories: DocumentsZipCategory[];
  includeKsefXml: boolean;
  includeIndexCsv: boolean;
  lang: DocumentsZipExportLanguage;
}

export interface DocumentsZipPlannerInputs {
  documents?: DocumentRecord[];
  delegations?: DelegationRecord[];
  fiscalReports?: FiscalMonthlyReport[];
  compensations?: DocumentCompensationRecord[];
  reconciliations?: MonthlyReconciliationRecord[];
}

export interface DocumentsZipAttachmentContext {
  contextType: 'document' | 'fiscal' | 'subledger';
  contextId: string;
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
  attachment: DocumentAttachmentItem;
  signContext: DocumentsZipAttachmentContext;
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

const ALL_CATEGORIES: DocumentsZipCategory[] = [
  'NON_KSEF_DOCS',
  'KSEF_DOCS',
  'DELEGATIONS',
  'FISCAL_REPORTS',
  'COMPENSATIONS_AND_STATEMENTS'
];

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

function getCategoryFolderName(category: DocumentsZipCategory, lang: DocumentsZipExportLanguage): string {
  const isEn = lang === 'en';
  switch (category) {
    case 'NON_KSEF_DOCS':
      return isEn ? 'Documents_Non_KSeF' : 'Dokumenty_spoza_KSeF';
    case 'KSEF_DOCS':
      return isEn ? 'Documents_KSeF' : 'Dokumenty_KSeF';
    case 'DELEGATIONS':
      return isEn ? 'Delegations' : 'Delegacje';
    case 'FISCAL_REPORTS':
      return isEn ? 'Fiscal_Reports' : 'Raporty_fiskalne';
    case 'COMPENSATIONS_AND_STATEMENTS':
      return isEn ? 'Compensations' : 'Kompensaty';
  }
}

function getStatementsFolderName(lang: DocumentsZipExportLanguage): string {
  return lang === 'en' ? 'Bank_Statements' : 'Wyciagi_bankowe';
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
  const lang: DocumentsZipExportLanguage = options.lang === 'en' ? 'en' : 'pl';
  const includeKsefXml = Boolean(options.includeKsefXml);

  const statsByCategory: Record<DocumentsZipCategory, DocumentsZipCategoryStats> = {
    NON_KSEF_DOCS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    KSEF_DOCS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    DELEGATIONS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    FISCAL_REPORTS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 },
    COMPENSATIONS_AND_STATEMENTS: { matchedRecords: 0, filesCount: 0, recordsWithoutFiles: 0 }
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
      const roleLabel = isXml ? 'KSeF_XML' : lang === 'en' ? 'Document' : 'Dokument';
      const multiSuffix = exportAtts.length > 1 && !isXml ? `_${idx + 1}` : '';
      const cleanStem = !isXml && stem && stem.toLowerCase() !== 'attachment'
        ? `__${sanitizeZipSegment(stem, 'zal', 32)}`
        : '';
      const rawFileName = `${basePrefix}${multiSuffix}${cleanStem}${ext}`;
      const zipPath = allocateUniqueZipPath(`${monthKey}/${catFolder}/${rawFileName}`, usedPathsLower);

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

  // 2. Delegations (sub-folder per delegation inside YYYY-MM/Delegacje/)
  if (selectedSet.has('DELEGATIONS')) {
    const delFolderName = getCategoryFolderName('DELEGATIONS', lang);
    const sortedDels = [...(inputs.delegations || [])].sort((a, b) => {
      const da = (a.receivedDate || a.startDate || a.settledDate || a.endDate || '').substring(0, 10);
      const db = (b.receivedDate || b.startDate || b.settledDate || b.endDate || '').substring(0, 10);
      const cmp = da.localeCompare(db);
      return cmp !== 0 ? cmp : String(a.sequenceNumber || a.id).localeCompare(String(b.sequenceNumber || b.id));
    });

    for (const del of sortedDels) {
      const delDate = (
        del.receivedDate ||
        del.startDate ||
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
          role: lang === 'en' ? 'Delegation_Form' : 'Formularz_delegacji',
          att: del.delegationFormAttachment
        });
      }
      for (const att of del.ticketAttachments || []) {
        if (hasAttachmentLocator(att)) {
          collected.push({
            role: lang === 'en' ? 'Ticket' : 'Bilet',
            att
          });
        }
      }
      for (const att of del.otherReceipts || []) {
        if (hasAttachmentLocator(att)) {
          collected.push({
            role: lang === 'en' ? 'Receipt' : 'Rachunek',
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
        const zipPath = allocateUniqueZipPath(
          `${monthKey}/${delFolderName}/${subFolder}/${rawFileName}`,
          usedPathsLower
        );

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
        const monthlyLabel = `${repMonthKey} (${lang === 'en' ? 'Monthly report' : 'Raport miesięczny'})`;
        if (hasAttachmentLocator(rep.reportAttachment)) {
          const origName = String(rep.reportAttachment.fileName || rep.reportAttachment.name || 'monthly.pdf').trim();
          const { ext } = splitFileNameExt(origName, rep.reportAttachment.contentType);
          const baseName = lang === 'en' ? `${repMonthKey}_monthly_report${ext}` : `${repMonthKey}_raport_miesieczny${ext}`;
          const zipPath = allocateUniqueZipPath(`${repMonthKey}/${fiscalFolderName}/${baseName}`, usedPathsLower);

          statsByCategory.FISCAL_REPORTS.filesCount++;
          files.push({
            id: `fisc_m:${rep.id}`,
            category: 'FISCAL_REPORTS',
            monthKey: repMonthKey,
            date: `${repMonthKey}-01`,
            recordNumber: monthlyLabel,
            counterparty: '',
            recordTitle: rep.notes || monthlyLabel,
            attachmentRole: lang === 'en' ? 'Monthly fiscal report' : 'Miesięczny raport fiskalny',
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
            recordNumber: `${lang === 'en' ? 'Daily' : 'Dobowy'} ${drNum}`,
            counterparty: '',
            recordTitle: dr.notes || '',
            reason: 'NO_ATTACHMENT'
          });
          continue;
        }

        const origName = String(dr.reportAttachment.fileName || dr.reportAttachment.name || 'daily.pdf').trim();
        const { ext } = splitFileNameExt(origName, dr.reportAttachment.contentType);
        const prefix = lang === 'en' ? 'daily' : 'dobowy';
        const rawFileName = `${prefix}_${sanitizeZipSegment(drNum, dr.id, 30)}_${drDate}${ext}`;
        const zipPath = allocateUniqueZipPath(`${drMonthKey}/${fiscalFolderName}/${rawFileName}`, usedPathsLower);

        statsByCategory.FISCAL_REPORTS.filesCount++;
        files.push({
          id: `fisc_d:${rep.id}:${dr.id}`,
          category: 'FISCAL_REPORTS',
          monthKey: drMonthKey,
          date: drDate,
          recordNumber: `${lang === 'en' ? 'Daily' : 'Dobowy'} ${drNum}`,
          counterparty: '',
          recordTitle: dr.notes || '',
          attachmentRole: lang === 'en' ? 'Daily fiscal report' : 'Dobowy raport fiskalny',
          originalFileName: origName,
          zipPath,
          attachment: dr.reportAttachment,
          signContext: { contextType: 'fiscal', contextId: rep.id }
        });
      }
    }
  }

  // 4. Compensations & Monthly Reconciliation Bank Statements
  if (selectedSet.has('COMPENSATIONS_AND_STATEMENTS')) {
    const compFolderName = getCategoryFolderName('COMPENSATIONS_AND_STATEMENTS', lang);
    const stmtFolderName = getStatementsFolderName(lang);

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
      statsByCategory.COMPENSATIONS_AND_STATEMENTS.matchedRecords++;

      if (atts.length === 0) {
        statsByCategory.COMPENSATIONS_AND_STATEMENTS.recordsWithoutFiles++;
        missingAttachmentRecords.push({
          category: 'COMPENSATIONS_AND_STATEMENTS',
          monthKey,
          date: compDate,
          recordNumber: compNum,
          counterparty: party,
          recordTitle: comp.notes || (lang === 'en' ? 'Compensation' : 'Kompensata'),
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
        const zipPath = allocateUniqueZipPath(`${monthKey}/${compFolderName}/${rawFileName}`, usedPathsLower);

        statsByCategory.COMPENSATIONS_AND_STATEMENTS.filesCount++;
        files.push({
          id: `comp:${comp.id}:${idx}`,
          category: 'COMPENSATIONS_AND_STATEMENTS',
          monthKey,
          date: compDate,
          recordNumber: compNum,
          counterparty: party,
          recordTitle: comp.notes || (lang === 'en' ? 'Compensation' : 'Kompensata'),
          attachmentRole: lang === 'en' ? 'Compensation' : 'Kompensata',
          originalFileName: origName,
          zipPath,
          attachment: att,
          signContext: { contextType: 'subledger', contextId: comp.id }
        });
      });
    }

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
          statsByCategory.COMPENSATIONS_AND_STATEMENTS.matchedRecords++;
          const origName = String(st.att.fileName || st.att.name || `statement_${st.currency}.pdf`).trim();
          const { ext } = splitFileNameExt(origName, st.att.contentType);
          const rawFileName =
            lang === 'en'
              ? `${mKey}_bank_statement_${st.currency}${ext}`
              : `${mKey}_wyciag_${st.currency}${ext}`;
          const zipPath = allocateUniqueZipPath(`${mKey}/${stmtFolderName}/${rawFileName}`, usedPathsLower);

          statsByCategory.COMPENSATIONS_AND_STATEMENTS.filesCount++;
          files.push({
            id: `stmt:${rec.id}:${mKey}:${st.currency}`,
            category: 'COMPENSATIONS_AND_STATEMENTS',
            monthKey: mKey,
            date: `${mKey}-01`,
            recordNumber: `${mKey} (${st.currency})`,
            counterparty: '',
            recordTitle: lang === 'en' ? `Bank statement ${st.currency}` : `Wyciąg bankowy ${st.currency}`,
            attachmentRole: lang === 'en' ? `Bank statement ${st.currency}` : `Wyciąg bankowy ${st.currency}`,
            originalFileName: origName,
            zipPath,
            attachment: st.att,
            signContext: { contextType: 'subledger', contextId: rec.id }
          });
        }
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
  const isEn = params.lang === 'en';
  const settings = params.csvSettings || DEFAULT_CSV_EXPORT_SETTINGS;
  const delimiter = settings.delimiter || ',';

  const categoryLabel = (cat: DocumentsZipCategory): string => {
    switch (cat) {
      case 'NON_KSEF_DOCS':
        return isEn ? 'Financial documents (non-KSeF)' : 'Dokumenty spoza KSeF';
      case 'KSEF_DOCS':
        return isEn ? 'Financial documents (KSeF)' : 'Dokumenty KSeF';
      case 'DELEGATIONS':
        return isEn ? 'Delegations' : 'Delegacje';
      case 'FISCAL_REPORTS':
        return isEn ? 'Fiscal reports' : 'Raporty fiskalne';
      case 'COMPENSATIONS_AND_STATEMENTS':
        return isEn ? 'Compensations & statements' : 'Kompensaty i wyciągi';
    }
  };

  const statusLabel = (st: DocumentsZipIndexRowResult['status'] | 'NO_ATTACHMENT'): string => {
    if (st === 'OK') return 'OK';
    if (st === 'NO_ATTACHMENT') return isEn ? 'NO_FILE' : 'BRAK_PLIKU';
    if (st === 'MISSING_URL') return isEn ? 'NO_URL' : 'BRAK_LINKU';
    return isEn ? 'DOWNLOAD_ERROR' : 'BLAD_POBIERANIA';
  };

  const headers = isEn
    ? ['Status', 'Month', 'Date', 'Category', 'Number / ID', 'Counterparty / Person', 'Role', 'Original File', 'Path in ZIP', 'Notes']
    : ['Status', 'Miesiąc', 'Data', 'Kategoria', 'Numer / ID', 'Kontrahent / Osoba', 'Typ pliku', 'Oryginalna nazwa', 'Ścieżka w ZIP', 'Uwagi'];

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
