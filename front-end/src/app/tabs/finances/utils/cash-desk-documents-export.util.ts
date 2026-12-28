import type * as ExcelJS from 'exceljs';
import { ExportPdfFooterMode } from '@models/configurations.model';
import { round2 } from '@models/accounting-document.model';
import {
  BankTransactionRecord,
  compareCashTransactionsChronologically,
  getCashTransactionEffectiveDate,
  isCashTransaction,
  parseCashOperationNumber
} from '@models/cashflow-transaction.model';
import { formatExportAmount } from './finances-table-export.util';
import { POPPINS_EMBED_FONT_FACE_CSS, POPPINS_EXPORT_FONT_FAMILY } from './poppins-font-embed.util';
import {
  ESN_PDF_PAGE_MARGIN,
  ExportOrganisationName,
  buildPagedFooterMarginCss,
  buildPrintToolbarHtml,
  buildScreenFooterBarCss,
  openPrintablePdf,
  resolveDocumentExportOrganisationLabel,
  resolveExportAssetUrl
} from '../subtabs/budget/budget-export.util';
import {
  ACCOUNTING_PLN_FORMAT,
  BORDER_MEDIUM,
  BORDER_THIN,
  EXCEL_FILL,
  FONT_COLOR,
  STANDARD_PLN_FORMAT,
  WorksheetFormulaVerifier,
  applyColumnWidths,
  applyWorksheetPrintSetup,
  downloadXlsxFile,
  finalizeWorkbookBuffer,
  loadExcelJs,
  registerSheetBoundsAndRowHeights,
  styleRowCells
} from '../subtabs/budget/budget-xlsx-export.util';

export const CASH_DENOMINATIONS_PLN = [
  500, 200, 100, 50, 20, 10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01
] as const;

export interface CashDenominationCountItem {
  nominal: number;
  quantity: number;
}

export interface CashLedgerPeriodRow {
  lp: number;
  tx: BankTransactionRecord;
  date: string;
  docNumber: string;
  description: string;
  costKind: string;
  inflow: number;
  outflow: number;
  balanceAfter: number;
}

export interface CashDeskPeriodComputation {
  year: number;
  carryoverBalance: number;
  rows: CashLedgerPeriodRow[];
  totalInflows: number;
  totalOutflows: number;
  endingBalance: number;
  razemLeft: number;
  razemRight: number;
  hasOperations: boolean;
}

function esc(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatIsoDatePl(raw?: string): string {
  const s = String(raw || '').trim().substring(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : s || '—';
}

function formatProtocolLongDate(dateIso: string, isEn: boolean): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateIso || '').trim().substring(0, 10));
  if (!m) return dateIso || '—';
  const y = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const plMonths = [
    'stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca',
    'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'
  ];
  const enMonths = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  if (isEn) {
    return `${enMonths[monthIdx] || m[2]} ${day}, ${y}`;
  }
  return `${day} ${plMonths[monthIdx] || m[2]} ${y}`;
}

export function suggestCashDenominationsForAmount(amountPln: number): CashDenominationCountItem[] {
  let remainingGrosze = Math.max(0, Math.round((Number(amountPln) || 0) * 100));
  return CASH_DENOMINATIONS_PLN.map((nom) => {
    const nomGrosze = Math.round(nom * 100);
    const quantity = nomGrosze > 0 ? Math.floor(remainingGrosze / nomGrosze) : 0;
    remainingGrosze -= quantity * nomGrosze;
    return { nominal: nom, quantity };
  });
}

export function numberToWordsPln(amount: number, isEn: boolean = false): string {
  const totalGrosze = Math.max(0, Math.round(Math.abs(Number(amount) || 0) * 100));
  const zlote = Math.floor(totalGrosze / 100);
  const grosze = totalGrosze % 100;
  const grStr = String(grosze).padStart(2, '0');

  if (isEn) {
    const ones = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const teens = [
      'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
      'sixteen', 'seventeen', 'eighteen', 'nineteen'
    ];
    const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
    const scales = ['', 'thousand', 'million', 'billion'];
    const convertChunkEn = (n: number): string => {
      const parts: string[] = [];
      const h = Math.floor(n / 100);
      const rem = n % 100;
      if (h > 0) parts.push(`${ones[h]} hundred`);
      if (rem >= 10 && rem < 20) parts.push(teens[rem - 10]);
      else {
        const t = Math.floor(rem / 10);
        const o = rem % 10;
        if (t > 0) parts.push(o > 0 ? `${tens[t]}-${ones[o]}` : tens[t]);
        else if (o > 0) parts.push(ones[o]);
      }
      return parts.join(' ');
    };
    if (zlote === 0) return `zero PLN ${grStr}/100`;
    let rem = zlote;
    let scaleIdx = 0;
    const chunks: string[] = [];
    while (rem > 0) {
      const chunk = rem % 1000;
      if (chunk > 0) {
        const word = convertChunkEn(chunk);
        chunks.unshift(scales[scaleIdx] ? `${word} ${scales[scaleIdx]}` : word);
      }
      rem = Math.floor(rem / 1000);
      scaleIdx++;
    }
    return `${chunks.join(' ')} PLN ${grStr}/100`;
  }

  const jednosci = ['', 'jeden', 'dwa', 'trzy', 'cztery', 'pięć', 'sześć', 'siedem', 'osiem', 'dziewięć'];
  const nascie = [
    'dziesięć', 'jedenaście', 'dwanaście', 'trzynaście', 'czternaście',
    'piętnaście', 'szesnaście', 'siedemnaście', 'osiemnaście', 'dziewiętnaście'
  ];
  const dziesiatki = [
    '', '', 'dwadzieścia', 'trzydzieści', 'czterdzieści',
    'pięćdziesiąt', 'sześćdziesiąt', 'siedemdziesiąt', 'osiemdziesiąt', 'dziewięćdziesiąt'
  ];
  const setki = [
    '', 'sto', 'dwieście', 'trzysta', 'czterysta',
    'pięćset', 'sześćset', 'siedemset', 'osiemset', 'dziewięćset'
  ];
  const grupy: [string, string, string][] = [
    ['', '', ''],
    ['tysiąc', 'tysiące', 'tysięcy'],
    ['milion', 'miliony', 'milionów'],
    ['miliard', 'miliardy', 'miliardów']
  ];

  const odmiana = (n: number, forms: [string, string, string]): string => {
    if (n === 1) return forms[0];
    const mod100 = n % 100;
    const mod10 = n % 10;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
    return forms[2];
  };

  if (zlote === 0) return `zero złotych ${grStr}/100`;

  let rem = zlote;
  let grIdx = 0;
  const parts: string[] = [];
  while (rem > 0) {
    const k = rem % 1000;
    if (k > 0) {
      const s = Math.floor(k / 100);
      const d = Math.floor((k % 100) / 10);
      const j = k % 10;
      const chunkParts: string[] = [];
      if (s > 0) chunkParts.push(setki[s]);
      if (d === 1) {
        chunkParts.push(nascie[j]);
      } else {
        if (d > 1) chunkParts.push(dziesiatki[d]);
        if (j > 0) chunkParts.push(jednosci[j]);
      }
      if (grIdx > 0) {
        chunkParts.push(odmiana(k, grupy[grIdx]));
      }
      parts.unshift(chunkParts.join(' '));
    }
    rem = Math.floor(rem / 1000);
    grIdx++;
  }

  const currencyWord = odmiana(zlote, ['złoty', 'złote', 'złotych']);
  return `${parts.join(' ')} ${currencyWord} ${grStr}/100`;
}

export function resolveCashEntryCostKind(tx: BankTransactionRecord, isEn: boolean = false): string {
  const parts: string[] = [];
  if (tx.directBudgetCode) {
    parts.push(tx.directBudgetCode);
  }
  for (const sp of tx.directCodeSplits || []) {
    if (sp?.code) {
      parts.push(sp.code);
    }
  }
  for (const st of tx.settlements || []) {
    if (!st) continue;
    if (st.targetType === 'BANK_TRANSACTION') {
      parts.push(isEn ? 'Bank <-> Cash transfer' : 'Transfer bank <-> kasa');
    } else if (st.targetLabel) {
      parts.push(st.targetLabel);
    }
  }
  const unique = Array.from(new Set(parts.map((p) => p.trim()).filter(Boolean)));
  if (unique.length > 0) return unique.join(', ');
  return isCashTransaction(tx) && Number(tx.amount) >= 0
    ? (isEn ? 'Cash receipt' : 'Wpływ do kasy')
    : (isEn ? 'Cash payout' : 'Rozchód z kasy');
}

export function resolveCashVoucherLabel(tx: BankTransactionRecord, yearFallback?: number): string {
  const parsed = parseCashOperationNumber(tx.cashOperationNumber);
  if (parsed) return parsed.normalized;
  if (tx.cashOperationNumber && tx.cashOperationNumber.trim()) return tx.cashOperationNumber.trim();
  const yr = tx.year || yearFallback || new Date().getFullYear();
  return Number(tx.amount) >= 0 ? `KP ${tx.id}/${yr}` : `KW ${tx.id}/${yr}`;
}

export function computeCashDeskLedgerRowsForPeriod(params: {
  year: number;
  openingCashBalancePln: number;
  cashTransactions: BankTransactionRecord[];
  dateFrom?: string;
  dateTo?: string;
  isEn?: boolean;
}): CashDeskPeriodComputation {
  const { year, openingCashBalancePln, cashTransactions, dateFrom, dateTo, isEn = false } = params;
  const startFrom = (dateFrom || `${year}-01-01`).substring(0, 10);
  const endTo = (dateTo || `${year}-12-31`).substring(0, 10);

  const yearCash = (cashTransactions || [])
    .filter((t) => isCashTransaction(t) && (!t.year || Number(t.year) === Number(year)))
    .sort(compareCashTransactionsChronologically);

  let running = round2(Number(openingCashBalancePln) || 0);
  let carryoverBalance = running;
  let carryoverFrozen = false;
  const periodRows: CashLedgerPeriodRow[] = [];
  let totalInflows = 0;
  let totalOutflows = 0;

  for (const tx of yearCash) {
    const dt = getCashTransactionEffectiveDate(tx) || `${year}-01-01`;
    const absAmt = round2(Math.abs(Number(tx.amount) || 0));
    const isInflow = tx.direction === 'INFLOW' || Number(tx.amount) >= 0;
    const signed = isInflow ? absAmt : -absAmt;

    if (dt < startFrom) {
      running = round2(running + signed);
      carryoverBalance = running;
      continue;
    }
    if (dt > endTo) {
      break;
    }

    if (!carryoverFrozen) {
      carryoverBalance = running;
      carryoverFrozen = true;
    }

    running = round2(running + signed);
    if (isInflow) totalInflows = round2(totalInflows + absAmt);
    else totalOutflows = round2(totalOutflows + absAmt);

    periodRows.push({
      lp: periodRows.length + 1,
      tx,
      date: dt,
      docNumber: resolveCashVoucherLabel(tx, year),
      description: tx.transferTitle || tx.partyName || '—',
      costKind: resolveCashEntryCostKind(tx, isEn),
      inflow: isInflow ? absAmt : 0,
      outflow: !isInflow ? absAmt : 0,
      balanceAfter: running
    });
  }

  const endingBalance = periodRows.length > 0 ? running : carryoverBalance;
  const razemLeft = round2(carryoverBalance + totalInflows);
  const razemRight = round2(totalOutflows + endingBalance);

  return {
    year,
    carryoverBalance,
    rows: periodRows,
    totalInflows,
    totalOutflows,
    endingBalance,
    razemLeft,
    razemRight,
    hasOperations: periodRows.length > 0
  };
}

function buildCanonicalExportStyles(orientationCss: 'A4 portrait' | 'A4 landscape', title: string, lang: 'pl' | 'en'): string {
  return `
${POPPINS_EMBED_FONT_FACE_CSS}
    @page {
      size: ${orientationCss};
      margin: ${ESN_PDF_PAGE_MARGIN};${buildPagedFooterMarginCss(title, lang)}
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    body {
      font-family: ${POPPINS_EXPORT_FONT_FAMILY};
      color: #1a1a1a;
      background: #ffffff;
      margin: 0;
      padding: 20px 20px 36px 20px;
      font-size: 11px;
      line-height: 1.4;
    }
    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      border-bottom: 1.5px solid #262626;
      padding-bottom: 12px;
      margin-bottom: 14px;
    }
    .header-titles h1 {
      margin: 0 0 4px 0;
      font-size: 18px;
      font-weight: 700;
      color: #1a1a1a;
    }
    .header-titles .subtitle {
      font-size: 11.5px;
      font-weight: 500;
      color: #262626;
    }
    .header-titles .subtitle-meta {
      font-size: 10px;
      color: #737373;
      margin-top: 2px;
    }
    .header-logo {
      text-align: right;
      flex-shrink: 0;
    }
    .doc-logo {
      max-height: 55px;
      max-width: 220px;
      width: auto;
      object-fit: contain;
      display: block;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 4px;
      margin-bottom: 18px;
      font-size: 10px;
    }
    thead {
      display: table-header-group;
    }
    th {
      background: #f5f5f5;
      color: #262626;
      font-weight: 600;
      font-size: 9.5px;
      padding: 6px 8px;
      border-top: 1px solid #d9d9d9;
      border-bottom: 1.5px solid #262626;
    }
    td {
      padding: 5px 8px;
      border-bottom: 1px solid #e5e5e5;
      vertical-align: middle;
      overflow-wrap: break-word;
    }
    tbody tr.zebra td {
      background: #fafafa;
    }
    tbody tr.carryover td,
    tr.summary-total td {
      background: #f5f5f5;
      font-weight: 600;
    }
    tr.summary-top td {
      border-top: 1.5px solid #262626;
      font-weight: 600;
    }
    tr.summary-grand td {
      background: #f5f5f5;
      font-weight: 700;
      border-bottom: 1.5px solid #262626;
    }
    .num {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      text-align: right;
    }
    .signature-block {
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid #e5e5e5;
      font-size: 10.5px;
      color: #262626;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .sign-grid-rk {
      display: grid;
      grid-template-columns: 5fr 7fr;
      gap: 24px;
    }
    .sign-grid-2 {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 16px 24px;
    }
    .sign-slot {
      min-height: 46px;
      padding-top: 4px;
    }
    .voucher-grid {
      display: grid;
      grid-template-columns: 8fr 4fr;
      gap: 20px;
      align-items: start;
      margin-bottom: 16px;
    }
    .voucher-lines {
      display: flex;
      flex-direction: column;
      gap: 9px;
      font-size: 11px;
    }
    .voucher-lbl {
      color: #737373;
    }
    .voucher-meta-row {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 16px;
      padding-top: 12px;
      border-top: 1px solid #e5e5e5;
      font-size: 10.5px;
      color: #525252;
    }
    .voucher-meta-row strong {
      color: #262626;
    }
    @media print {
      body { padding: 0 !important; margin: 0 !important; }
      .no-print { display: none !important; }
      .rainbow-footer { display: none !important; }
      tr { page-break-inside: avoid !important; }
    }
    ${buildScreenFooterBarCss()}
  `;
}

function buildHeaderHtml(params: {
  title: string;
  subtitle: string;
  metaHtml: string;
  logoUrl?: string;
}): string {
  const resolvedLogoUrl = resolveExportAssetUrl(params.logoUrl);
  return `
    <div class="header-row">
      <div class="header-titles">
        <h1>${esc(params.title)}</h1>
        <div class="subtitle">${esc(params.subtitle)}</div>
        <div class="subtitle-meta">${params.metaHtml}</div>
      </div>
      ${resolvedLogoUrl ? `<div class="header-logo"><img src="${esc(resolvedLogoUrl)}" alt="ESN" class="doc-logo" /></div>` : ''}
    </div>
  `;
}

// =============================================================================
// 1. VOUCHER KP / KW (SINGLE CLEAN INTERNAL DOCUMENT — NO DUPLICATE, NO ACCOUNTS)
// =============================================================================

export interface CashVoucherExportParams {
  tx: BankTransactionRecord;
  issuedByName?: string;
  approvedByName?: string;
  isEn?: boolean;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  logoUrl?: string;
  appOrgName?: ExportOrganisationName | string | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
}

function resolveOrgSubtitle(
  lang: 'pl' | 'en',
  raw?: ExportOrganisationName | string | null,
  exportOrgNip?: string | null
): string {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return resolveDocumentExportOrganisationLabel(lang, typeof raw === 'object' ? raw : null, exportOrgNip);
}

export function buildCashVoucherPdfHtml(params: CashVoucherExportParams): string {
  const { tx, issuedByName, approvedByName, isEn = false, numberFormatMode = 'STANDARD', logoUrl, appOrgName, exportOrgNip, footerOrgName, footerMode } = params;
  const lang: 'pl' | 'en' = isEn ? 'en' : 'pl';
  const isInflow = tx.direction === 'INFLOW' || Number(tx.amount) >= 0;
  const absAmt = round2(Math.abs(Number(tx.amount) || 0));
  const opNo = resolveCashVoucherLabel(tx);
  const parsed = parseCashOperationNumber(opNo);
  const numToken = parsed ? `${parsed.seq}/${parsed.year}` : opNo;
  const title = isInflow
    ? (isEn ? `Cash Receipt KP No. ${numToken}` : `Kasa Przyjmie KP nr ${numToken}`)
    : (isEn ? `Cash Payout KW No. ${numToken}` : `Kasa Wyda KW nr ${numToken}`);
  const subtitle = resolveOrgSubtitle(lang, appOrgName, exportOrgNip);
  const effectiveDate = formatIsoDatePl(getCashTransactionEffectiveDate(tx));
  const metaHtml = isEn
    ? `Cash desk (PLN) &nbsp;|&nbsp; Issue date: <strong>${esc(effectiveDate)}</strong>`
    : `Kasa gotówkowa (PLN) &nbsp;|&nbsp; Data wystawienia: <strong>${esc(effectiveDate)}</strong>`;

  const partyLbl = isInflow ? (isEn ? 'From:' : 'Od kogo:') : (isEn ? 'To:' : 'Dla kogo:');
  const reasonLbl = isEn ? 'For:' : 'Za co:';
  const wordsLbl = isEn ? 'In words:' : 'Słownie:';
  const amtHeader = isInflow
    ? (isEn ? 'Receipt amount (PLN)' : 'Kwota wpłaty (PLN)')
    : (isEn ? 'Payout amount (PLN)' : 'Kwota wypłaty (PLN)');
  const formattedAmt = formatExportAmount(absAmt, 'PLN', lang, numberFormatMode, false);
  const linkedDesc = resolveCashEntryCostKind(tx, isEn);
  const reasonFull = [tx.transferTitle || '', linkedDesc && linkedDesc !== tx.transferTitle ? linkedDesc : '']
    .filter(Boolean)
    .join(', ');
  const issuer = String(issuedByName || tx.issuedByName || '').trim() || '—';
  const approver = String(approvedByName || tx.approvedByName || '').trim();

  const html = `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <style>${buildCanonicalExportStyles('A4 portrait', title, lang)}</style>
</head>
<body>
  ${buildHeaderHtml({ title, subtitle, metaHtml, logoUrl })}

  <div class="voucher-grid">
    <div class="voucher-lines">
      <div><span class="voucher-lbl">${partyLbl}</span> <strong>${esc(tx.partyName || '—')}</strong></div>
      <div><span class="voucher-lbl">${reasonLbl}</span> ${esc(reasonFull || '—')}</div>
      <div><span class="voucher-lbl">${wordsLbl}</span> <em>${esc(numberToWordsPln(absAmt, isEn))}</em></div>
    </div>
    <div>
      <table>
        <thead>
          <tr><th style="text-align: right;">${esc(amtHeader)}</th></tr>
        </thead>
        <tbody>
          <tr><td class="num" style="font-weight: 600;">${esc(formattedAmt)}</td></tr>
          <tr class="summary-grand"><td class="num">${isEn ? 'TOTAL' : 'RAZEM'}: ${esc(formattedAmt)}</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div class="voucher-meta-row">
    <div><strong>${isEn ? 'Issued by:' : 'Wystawił:'}</strong> ${esc(issuer)}</div>
    <div><strong>${isEn ? 'Approved by:' : 'Zatwierdził:'}</strong> ${approver ? esc(approver) : `<em>${isEn ? '(optional / per RK approval)' : '(opcjonalnie / wg podpisu na RK)'}</em>`}</div>
  </div>

  <div class="rainbow-footer"></div>
  ${buildPrintToolbarHtml(lang, title, footerOrgName, footerMode)}
</body>
</html>`;
  return html;
}

export function exportCashVoucherToPdf(params: CashVoucherExportParams): boolean {
  const html = buildCashVoucherPdfHtml(params);
  return openPrintablePdf(html);
}

export async function generateCashVoucherXlsxBuffer(
  params: CashVoucherExportParams
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const { tx, issuedByName, approvedByName, isEn = false, numberFormatMode = 'STANDARD', appOrgName, exportOrgNip } = params;
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  const plnFmt = numberFormatMode === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const isInflow = tx.direction === 'INFLOW' || Number(tx.amount) >= 0;
  const absAmt = round2(Math.abs(Number(tx.amount) || 0));
  const opNo = resolveCashVoucherLabel(tx);
  const parsed = parseCashOperationNumber(opNo);
  const numToken = parsed ? `${parsed.seq}/${parsed.year}` : opNo;
  const title = isInflow
    ? (isEn ? `Cash Receipt KP No. ${numToken}` : `Kasa Przyjmie KP nr ${numToken}`)
    : (isEn ? `Cash Payout KW No. ${numToken}` : `Kasa Wyda KW nr ${numToken}`);

  const sanitizeWorksheetName = (raw: string, fallback: string): string => {
    const cleaned = String(raw || '')
      .replace(/[\\/:*?[\]]/g, '_')
      .replace(/^'+|'+$/g, '')
      .trim() || fallback;
    return cleaned.slice(0, 31).replace(/'+$/g, '').trim() || fallback;
  };
  const ws = wb.addWorksheet(sanitizeWorksheetName(opNo, 'Cash Voucher'));
  const verifier = new WorksheetFormulaVerifier(ws.name);
  applyWorksheetPrintSetup(ws, title, isEn ? 'en' : 'pl');

  ws.getRow(1).getCell(1).value = title;
  ws.mergeCells('A1:C1');
  ws.getRow(1).height = 24;
  styleRowCells(ws.getRow(1), 3, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  ws.getRow(1).getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };

  ws.getRow(2).getCell(1).value = resolveOrgSubtitle(isEn ? 'en' : 'pl', appOrgName, exportOrgNip);
  ws.mergeCells('A2:C2');

  const rowsData: Array<[string, string | number]> = [
    [isEn ? 'Issue date' : 'Data wystawienia', formatIsoDatePl(getCashTransactionEffectiveDate(tx))],
    [isInflow ? (isEn ? 'From' : 'Od kogo') : (isEn ? 'To' : 'Dla kogo'), tx.partyName || '—'],
    [isEn ? 'For' : 'Za co', [tx.transferTitle || '', resolveCashEntryCostKind(tx, isEn)].filter(Boolean).join(', ')],
    [isEn ? 'Amount (PLN)' : 'Kwota (PLN)', absAmt],
    [isEn ? 'In words' : 'Słownie', numberToWordsPln(absAmt, isEn)],
    [isEn ? 'Issued by' : 'Wystawił', String(issuedByName || tx.issuedByName || '').trim() || '—'],
    [
      isEn ? 'Approved by' : 'Zatwierdził',
      String(approvedByName || tx.approvedByName || '').trim() ||
        (isEn ? '(optional / per RK approval)' : '(opcjonalnie / wg podpisu na RK)')
    ]
  ];

  rowsData.forEach(([label, value], i) => {
    const rIdx = 4 + i;
    const row = ws.getRow(rIdx);
    row.getCell(1).value = label;
    row.getCell(1).font = { bold: true };
    row.getCell(2).value = value;
    ws.mergeCells(`B${rIdx}:C${rIdx}`);
    styleRowCells(row, 3, {
      fill: i % 2 === 1 ? 'FFF8FAFC' : undefined,
      topBorder: BORDER_THIN,
      bottomBorder: BORDER_THIN
    });
    if (typeof value === 'number') {
      row.getCell(2).numFmt = plnFmt;
      row.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.recordValue(2, rIdx, absAmt);
    }
  });

  applyColumnWidths(ws, [{ min: 22, max: 28 }, { min: 24, max: 32 }, { min: 24, max: 32 }]);
  registerSheetBoundsAndRowHeights(ws, 3, 4 + rowsData.length);
  verifier.verifyAll();

  const buffer = await finalizeWorkbookBuffer(wb);
  const safeOp = opNo.replace(/[^\w.-]+/g, '_');
  return { buffer, filename: `${safeOp}.xlsx` };
}

// =============================================================================
// 2. RAPORT KASOWY (RK NR) — PDF & XLSX
// =============================================================================

export interface CashReportExportParams {
  year: number;
  rkNumber: string;
  dateFrom: string;
  dateTo: string;
  openingCashBalancePln: number;
  cashTransactions: BankTransactionRecord[];
  preparedByName?: string;
  approvedByName?: string;
  isEn?: boolean;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  logoUrl?: string;
  appOrgName?: ExportOrganisationName | string | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
}

export function buildCashReportPdfHtml(params: CashReportExportParams): string {
  const {
    year,
    rkNumber,
    dateFrom,
    dateTo,
    openingCashBalancePln,
    cashTransactions,
    preparedByName,
    approvedByName,
    isEn = false,
    numberFormatMode = 'STANDARD',
    logoUrl,
    appOrgName,
    exportOrgNip,
    footerOrgName,
    footerMode
  } = params;
  const lang: 'pl' | 'en' = isEn ? 'en' : 'pl';
  const ledger = computeCashDeskLedgerRowsForPeriod({
    year,
    openingCashBalancePln,
    cashTransactions,
    dateFrom,
    dateTo,
    isEn
  });

  const rawRkNum = String(rkNumber || '').trim() || `RK nr 1/${year}`;
  const cleanRkNum =
    rawRkNum.toLowerCase().startsWith('raport') ||
    rawRkNum.toLowerCase().startsWith('cash report') ||
    /^rk\b/i.test(rawRkNum)
      ? rawRkNum
      : `RK nr ${rawRkNum}`;
  const title = cleanRkNum.toLowerCase().startsWith('raport') || cleanRkNum.toLowerCase().startsWith('cash report')
    ? cleanRkNum
    : (isEn ? `Cash Report ${cleanRkNum}` : `Raport Kasowy ${cleanRkNum}`);
  const subtitle = resolveOrgSubtitle(lang, appOrgName, exportOrgNip);
  const periodDisplay = `${formatIsoDatePl(dateFrom)} – ${formatIsoDatePl(dateTo)}`;
  const metaHtml = isEn
    ? `Cash desk (PLN) &nbsp;|&nbsp; Period: <strong>${esc(periodDisplay)}</strong> &nbsp;|&nbsp; Operations: <strong>${ledger.rows.length}</strong>`
    : `Kasa gotówkowa (PLN) &nbsp;|&nbsp; Za okres: <strong>${esc(periodDisplay)}</strong> &nbsp;|&nbsp; Operacji: <strong>${ledger.rows.length}</strong>`;

  const fmtAmt = (val: number) => formatExportAmount(val, 'PLN', lang, numberFormatMode, false).replace(/\u00a0PLN$/, '');
  const preparer = String(preparedByName || '').trim();
  const approver = String(approvedByName || '').trim();

  const rowsHtml = ledger.rows
    .map((r, idx) => {
      const cls = idx % 2 === 1 ? 'zebra' : '';
      return `<tr class="${cls}">
        <td style="text-align: center;">${r.lp}</td>
        <td style="white-space: nowrap;">${esc(formatIsoDatePl(r.date))}</td>
        <td style="font-weight: 600; white-space: nowrap;">${esc(r.docNumber)}</td>
        <td>${esc(r.description)}</td>
        <td>${esc(r.costKind)}</td>
        <td class="num">${r.inflow > 0 ? esc(fmtAmt(r.inflow)) : '—'}</td>
        <td class="num">${r.outflow > 0 ? esc(fmtAmt(r.outflow)) : '—'}</td>
        <td class="num" style="font-weight: 600;">${esc(fmtAmt(r.balanceAfter))}</td>
      </tr>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <style>${buildCanonicalExportStyles('A4 portrait', title, lang)}</style>
</head>
<body>
  ${buildHeaderHtml({ title, subtitle, metaHtml, logoUrl })}

  <table>
    <thead>
      <tr>
        <th style="text-align: center;">${isEn ? 'No.' : 'Lp.'}</th>
        <th style="text-align: left;">${isEn ? 'Doc date' : 'Data dok.'}</th>
        <th style="text-align: left;">${isEn ? 'Doc No.' : 'Nr dokumentu'}</th>
        <th style="text-align: left;">${isEn ? 'Description' : 'Opis'}</th>
        <th style="text-align: left;">${isEn ? 'Cost category' : 'Rodzaj kosztu'}</th>
        <th style="text-align: right;">${isEn ? 'Receipt' : 'Przychód'}</th>
        <th style="text-align: right;">${isEn ? 'Payout' : 'Rozchód'}</th>
        <th style="text-align: right;">${isEn ? 'Cash balance' : 'Stan kasy'}</th>
      </tr>
    </thead>
    <tbody>
      <tr class="carryover">
        <td></td><td></td><td></td>
        <td>${isEn ? 'Brought forward' : 'Z przeniesienia'}</td>
        <td></td><td></td><td></td>
        <td class="num">${esc(fmtAmt(ledger.carryoverBalance))}</td>
      </tr>
      ${rowsHtml || `<tr><td colspan="8" style="text-align: center; color: #737373;">${isEn ? 'No operations in period' : 'Brak operacji w wybranym okresie'}</td></tr>`}
      <tr class="summary-top">
        <td colspan="4"></td>
        <td style="text-align: right;">${isEn ? 'Total turnover' : 'Razem obroty'}</td>
        <td class="num">${esc(fmtAmt(ledger.totalInflows))}</td>
        <td class="num">${esc(fmtAmt(ledger.totalOutflows))}</td>
        <td></td>
      </tr>
      <tr>
        <td colspan="4"></td>
        <td style="text-align: right;">${isEn ? 'Previous cash balance' : 'Stan kasy poprzedni'}</td>
        <td class="num">${esc(fmtAmt(ledger.carryoverBalance))}</td>
        <td></td>
        <td></td>
      </tr>
      <tr>
        <td colspan="4"></td>
        <td style="text-align: right;">${isEn ? 'Closing cash balance' : 'Stan kasy obecny'}</td>
        <td></td>
        <td class="num">${esc(fmtAmt(ledger.endingBalance))}</td>
        <td></td>
      </tr>
      <tr class="summary-grand">
        <td colspan="4"></td>
        <td style="text-align: right;">${isEn ? 'TOTAL (=)' : 'RAZEM (=)'}</td>
        <td class="num">${esc(fmtAmt(ledger.razemLeft))}</td>
        <td class="num">${esc(fmtAmt(ledger.razemRight))}</td>
        <td></td>
      </tr>
    </tbody>
  </table>

  <div class="signature-block">
    <div class="sign-grid-rk">
      <div>
        <div><strong>${isEn ? 'Prepared by:' : 'Sporządził:'}</strong> ${esc(preparer)}</div>
        <div class="sign-slot"></div>
      </div>
      <div>
        <div><strong>${isEn ? 'Approved by:' : 'Zatwierdził:'}</strong> ${approver ? esc(approver) : ''}</div>
        <div class="sign-slot"></div>
      </div>
    </div>
  </div>

  <div class="rainbow-footer"></div>
  ${buildPrintToolbarHtml(lang, title, footerOrgName, footerMode)}
</body>
</html>`;
}

export function exportCashReportToPdf(params: CashReportExportParams): boolean {
  const html = buildCashReportPdfHtml(params);
  return openPrintablePdf(html);
}

export async function generateCashReportXlsxBuffer(
  params: CashReportExportParams
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const {
    year,
    rkNumber,
    dateFrom,
    dateTo,
    openingCashBalancePln,
    cashTransactions,
    preparedByName,
    approvedByName,
    isEn = false,
    numberFormatMode = 'STANDARD',
    appOrgName,
    exportOrgNip
  } = params;
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  const plnFmt = numberFormatMode === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const ledger = computeCashDeskLedgerRowsForPeriod({
    year,
    openingCashBalancePln,
    cashTransactions,
    dateFrom,
    dateTo,
    isEn
  });

  const rawRkNum = String(rkNumber || '').trim() || `RK nr 1/${year}`;
  const cleanRkNum =
    rawRkNum.toLowerCase().startsWith('raport') ||
    rawRkNum.toLowerCase().startsWith('cash report') ||
    /^rk\b/i.test(rawRkNum)
      ? rawRkNum
      : `RK nr ${rawRkNum}`;
  const title = cleanRkNum.toLowerCase().startsWith('raport') || cleanRkNum.toLowerCase().startsWith('cash report')
    ? cleanRkNum
    : (isEn ? `Cash Report ${cleanRkNum}` : `Raport Kasowy ${cleanRkNum}`);

  const sanitizeWorksheetName = (raw: string, fallback: string): string => {
    const cleaned = String(raw || '')
      .replace(/[\\/:*?[\]]/g, '_')
      .replace(/^'+|'+$/g, '')
      .trim() || fallback;
    return cleaned.slice(0, 31).replace(/'+$/g, '').trim() || fallback;
  };
  const ws = wb.addWorksheet(sanitizeWorksheetName(cleanRkNum, 'Cash Report'), {
    views: [{ state: 'frozen', ySplit: 3 }]
  });
  const verifier = new WorksheetFormulaVerifier(ws.name);
  applyWorksheetPrintSetup(ws, title, isEn ? 'en' : 'pl');

  ws.getRow(1).getCell(1).value = title;
  ws.mergeCells('A1:H1');
  ws.getRow(1).height = 24;
  styleRowCells(ws.getRow(1), 8, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  ws.getRow(1).getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };

  const subtitleOrg = resolveOrgSubtitle(isEn ? 'en' : 'pl', appOrgName, exportOrgNip);
  ws.getRow(2).getCell(1).value = subtitleOrg
    ? `${subtitleOrg} | ${formatIsoDatePl(dateFrom)} - ${formatIsoDatePl(dateTo)}`
    : `${formatIsoDatePl(dateFrom)} - ${formatIsoDatePl(dateTo)}`;
  ws.mergeCells('A2:H2');

  const headers = isEn
    ? ['No.', 'Doc date', 'Doc No.', 'Description', 'Cost category', 'Receipt', 'Payout', 'Cash balance']
    : ['Lp.', 'Data dok.', 'Nr dokumentu', 'Opis', 'Rodzaj kosztu', 'Przychód', 'Rozchód', 'Stan kasy'];
  const headerRow = ws.getRow(3);
  headers.forEach((h, i) => {
    headerRow.getCell(i + 1).value = h;
    headerRow.getCell(i + 1).alignment = { horizontal: i >= 5 ? 'right' : i === 0 ? 'center' : 'left', vertical: 'middle' };
  });
  styleRowCells(headerRow, 8, { fill: EXCEL_FILL.HEADER_BG, bold: true, topBorder: BORDER_THIN, bottomBorder: BORDER_MEDIUM });

  const carryoverRowIdx = 4;
  const carryRow = ws.getRow(carryoverRowIdx);
  carryRow.getCell(4).value = isEn ? 'Brought forward' : 'Z przeniesienia';
  carryRow.getCell(8).value = ledger.carryoverBalance;
  carryRow.getCell(8).numFmt = plnFmt;
  carryRow.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
  styleRowCells(carryRow, 8, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_THIN });
  verifier.recordValue(8, carryoverRowIdx, ledger.carryoverBalance);

  const firstDataIdx = 5;
  ledger.rows.forEach((entry, idx) => {
    const rIdx = firstDataIdx + idx;
    const row = ws.getRow(rIdx);
    row.getCell(1).value = entry.lp;
    row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    row.getCell(2).value = formatIsoDatePl(entry.date);
    row.getCell(3).value = entry.docNumber;
    row.getCell(4).value = entry.description;
    row.getCell(5).value = entry.costKind;
    if (entry.inflow > 0) {
      row.getCell(6).value = entry.inflow;
      row.getCell(6).numFmt = plnFmt;
      verifier.recordValue(6, rIdx, entry.inflow);
    }
    if (entry.outflow > 0) {
      row.getCell(7).value = entry.outflow;
      row.getCell(7).numFmt = plnFmt;
      verifier.recordValue(7, rIdx, entry.outflow);
    }
    const prevBalCell = idx === 0 ? `H${carryoverRowIdx}` : `H${rIdx - 1}`;
    const balFormula = `ROUND(${prevBalCell}+N(F${rIdx})-N(G${rIdx}),2)`;
    row.getCell(8).value = { formula: balFormula, result: entry.balanceAfter };
    row.getCell(8).numFmt = plnFmt;
    verifier.addCustomCheck(8, rIdx, entry.balanceAfter, balFormula, (m) =>
      round2((m.get(prevBalCell) ?? 0) + (m.get(`F${rIdx}`) ?? 0) - (m.get(`G${rIdx}`) ?? 0))
    );
    for (let c = 6; c <= 8; c++) {
      row.getCell(c).alignment = { horizontal: 'right', vertical: 'middle' };
    }
    styleRowCells(row, 8, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined, bottomBorder: BORDER_THIN });
  });

  const lastDataIdx = firstDataIdx + ledger.rows.length - 1;
  const obrotyRowIdx = firstDataIdx + ledger.rows.length;
  const prevRowIdx = obrotyRowIdx + 1;
  const curRowIdx = obrotyRowIdx + 2;
  const totalRowIdx = obrotyRowIdx + 3;

  const rObroty = ws.getRow(obrotyRowIdx);
  rObroty.getCell(5).value = isEn ? 'Total turnover' : 'Razem obroty';
  if (ledger.rows.length > 0) {
    const fIn = `SUM(F${firstDataIdx}:F${lastDataIdx})`;
    const fOut = `SUM(G${firstDataIdx}:G${lastDataIdx})`;
    rObroty.getCell(6).value = { formula: fIn, result: ledger.totalInflows };
    rObroty.getCell(7).value = { formula: fOut, result: ledger.totalOutflows };
    const inIndices = ledger.rows.map((_, i) => firstDataIdx + i);
    verifier.addSumCheck(6, obrotyRowIdx, inIndices, ledger.totalInflows, fIn);
    verifier.addSumCheck(7, obrotyRowIdx, inIndices, ledger.totalOutflows, fOut);
  } else {
    rObroty.getCell(6).value = 0;
    rObroty.getCell(7).value = 0;
    verifier.recordValue(6, obrotyRowIdx, 0);
    verifier.recordValue(7, obrotyRowIdx, 0);
  }
  rObroty.getCell(6).numFmt = plnFmt;
  rObroty.getCell(7).numFmt = plnFmt;
  styleRowCells(rObroty, 8, { bold: true, topBorder: BORDER_MEDIUM, bottomBorder: BORDER_THIN });

  const rPrev = ws.getRow(prevRowIdx);
  rPrev.getCell(5).value = isEn ? 'Previous cash balance' : 'Stan kasy poprzedni';
  const fPrev = `H${carryoverRowIdx}`;
  rPrev.getCell(6).value = { formula: fPrev, result: ledger.carryoverBalance };
  rPrev.getCell(6).numFmt = plnFmt;
  verifier.addCustomCheck(6, prevRowIdx, ledger.carryoverBalance, fPrev, (m) => m.get(fPrev) ?? 0);
  styleRowCells(rPrev, 8, { bottomBorder: BORDER_THIN });

  const rCur = ws.getRow(curRowIdx);
  rCur.getCell(5).value = isEn ? 'Closing cash balance' : 'Stan kasy obecny';
  const endRef = ledger.rows.length > 0 ? `H${lastDataIdx}` : `H${carryoverRowIdx}`;
  rCur.getCell(7).value = { formula: endRef, result: ledger.endingBalance };
  rCur.getCell(7).numFmt = plnFmt;
  verifier.addCustomCheck(7, curRowIdx, ledger.endingBalance, endRef, (m) => m.get(endRef) ?? 0);
  styleRowCells(rCur, 8, { bottomBorder: BORDER_THIN });

  const rTotal = ws.getRow(totalRowIdx);
  rTotal.getCell(5).value = isEn ? 'TOTAL (=)' : 'RAZEM (=)';
  const fTotLeft = `ROUND(F${obrotyRowIdx}+F${prevRowIdx},2)`;
  const fTotRight = `ROUND(G${obrotyRowIdx}+G${curRowIdx},2)`;
  rTotal.getCell(6).value = { formula: fTotLeft, result: ledger.razemLeft };
  rTotal.getCell(7).value = { formula: fTotRight, result: ledger.razemRight };
  rTotal.getCell(6).numFmt = plnFmt;
  rTotal.getCell(7).numFmt = plnFmt;
  verifier.addCustomCheck(6, totalRowIdx, ledger.razemLeft, fTotLeft, (m) =>
    round2((m.get(`F${obrotyRowIdx}`) ?? 0) + (m.get(`F${prevRowIdx}`) ?? 0))
  );
  verifier.addCustomCheck(7, totalRowIdx, ledger.razemRight, fTotRight, (m) =>
    round2((m.get(`G${obrotyRowIdx}`) ?? 0) + (m.get(`G${curRowIdx}`) ?? 0))
  );
  styleRowCells(rTotal, 8, { fill: EXCEL_FILL.HEADER_BG, bold: true, topBorder: BORDER_THIN, bottomBorder: BORDER_MEDIUM });

  for (const rIdx of [obrotyRowIdx, prevRowIdx, curRowIdx, totalRowIdx]) {
    ws.getRow(rIdx).getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
    ws.getRow(rIdx).getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
    ws.getRow(rIdx).getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
  }

  const signRowIdx = totalRowIdx + 2;
  const rSign = ws.getRow(signRowIdx);
  rSign.getCell(1).value = `${isEn ? 'Prepared by:' : 'Sporządził:'} ${String(preparedByName || '').trim()}`.trim();
  rSign.getCell(5).value = `${isEn ? 'Approved by:' : 'Zatwierdził:'} ${String(approvedByName || '').trim()}`.trim();

  applyColumnWidths(ws, [
    { min: 6, max: 8 },
    { min: 12, max: 14 },
    { min: 15, max: 20 },
    { min: 30, max: 46, wrap: true },
    { min: 20, max: 32, wrap: true },
    { min: 15, max: 18 },
    { min: 15, max: 18 },
    { min: 16, max: 19 }
  ]);
  registerSheetBoundsAndRowHeights(ws, 8, signRowIdx + 1);
  verifier.verifyAll();

  const buffer = await finalizeWorkbookBuffer(wb);
  const safeName = cleanRkNum.replace(/[^\w.-]+/g, '_');
  return { buffer, filename: `${safeName}.xlsx` };
}

// =============================================================================
// 3. PROTOKÓŁ STANU KASY 31.12 — PDF & XLSX
// =============================================================================

export interface CashCountProtocolExportParams {
  year: number;
  countDate: string;
  counts: CashDenominationCountItem[];
  expectedBalancePln?: number;
  commissionMembers?: string[];
  isEn?: boolean;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  logoUrl?: string;
  appOrgName?: ExportOrganisationName | string | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
}

export function buildCashCountProtocolPdfHtml(params: CashCountProtocolExportParams): string {
  const {
    year,
    countDate,
    counts,
    commissionMembers = [],
    isEn = false,
    numberFormatMode = 'STANDARD',
    logoUrl,
    appOrgName,
    exportOrgNip,
    footerOrgName,
    footerMode
  } = params;
  const lang: 'pl' | 'en' = isEn ? 'en' : 'pl';
  const cleanDate = (countDate || `${year}-12-31`).substring(0, 10);
  const longDate = formatProtocolLongDate(cleanDate, isEn);
  const title = isEn
    ? `Cash Count Protocol as of ${longDate}`
    : `Protokół stanu kasy z dnia ${longDate}`;
  const subtitle = resolveOrgSubtitle(lang, appOrgName, exportOrgNip);
  const isYearEndCount = cleanDate.endsWith('-12-31');
  const metaHtml = isYearEndCount
    ? isEn
      ? 'Annual cash count (PLN)'
      : 'Inwentaryzacja roczna kasy (PLN)'
    : isEn
    ? 'Cash count inventory (PLN)'
    : 'Inwentaryzacja stanu kasy (PLN)';

  const countMap = new Map<number, number>();
  for (const item of counts || []) {
    const k = Math.round(Number(item.nominal) * 100);
    const q = Math.max(0, Math.floor(Number(item.quantity) || 0));
    countMap.set(k, (countMap.get(k) || 0) + q);
  }

  let totalPln = 0;
  const rowsData = CASH_DENOMINATIONS_PLN.map((nom) => {
    const qty = countMap.get(Math.round(nom * 100)) || 0;
    const val = round2(nom * qty);
    totalPln = round2(totalPln + val);
    return { nom, qty, val };
  });

  const fmtPln = (v: number) => formatExportAmount(v, 'PLN', lang, numberFormatMode, false).replace(/\u00a0PLN$/, '');
  const fmtNom = (n: number) => n.toFixed(2).replace('.', isEn ? '.' : ',');
  const members = (commissionMembers || []).map((m) => String(m || '').trim()).filter(Boolean);

  const membersListHtml = members.length
    ? members.map((m, idx) => `<div>${idx + 1}. ${esc(m)}</div>`).join('')
    : `<div>1. —</div><div>2. —</div>`;

  const membersSignGridHtml = members.length
    ? members
        .map((m, idx) => `<div class="sign-slot">${idx + 1}. ${esc(m)}</div>`)
        .join('')
    : `<div class="sign-slot">1.</div><div class="sign-slot">2.</div>`;

  const bodyRowsHtml = rowsData
    .map(
      (r, idx) => `<tr class="${idx % 2 === 1 ? 'zebra' : ''}">
        <td class="num">${esc(fmtNom(r.nom))}</td>
        <td style="text-align: center;">${r.qty}</td>
        <td class="num">${r.val > 0 ? esc(fmtPln(r.val)) : '—'}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <style>${buildCanonicalExportStyles('A4 portrait', title, lang)}</style>
</head>
<body>
  ${buildHeaderHtml({ title, subtitle, metaHtml, logoUrl })}

  <div style="margin-bottom: 14px; font-size: 11px;">
    <div style="font-weight: 600; margin-bottom: 3px;">${isEn ? 'Inventory Commission:' : 'Komisja Inwentaryzacyjna:'}</div>
    ${membersListHtml}
    <div style="margin-top: 8px;">
      ${isEn
        ? `The Commission confirmed that cash on hand on ${esc(longDate)} amounts to <strong>${esc(formatExportAmount(totalPln, 'PLN', lang, numberFormatMode, false))}</strong> (in words: <em>${esc(numberToWordsPln(totalPln, true))}</em>) in the denominations below:`
        : `Komisja stwierdziła, iż stan gotówki w kasie w dniu ${esc(longDate)} wynosi <strong>${esc(formatExportAmount(totalPln, 'PLN', lang, numberFormatMode, false))}</strong> (słownie: <em>${esc(numberToWordsPln(totalPln, false))}</em>) w nominałach wg poniższego zestawienia:`}
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="text-align: right;">${isEn ? 'Denomination (PLN)' : 'Nominał (PLN)'}</th>
        <th style="text-align: center;">${isEn ? 'Quantity (pcs)' : 'Ilość (szt.)'}</th>
        <th style="text-align: right;">${isEn ? 'Value (PLN)' : 'Wartość (PLN)'}</th>
      </tr>
    </thead>
    <tbody>
      ${bodyRowsHtml}
      <tr class="summary-grand">
        <td colspan="2" style="text-align: right;">${isEn ? 'TOTAL' : 'RAZEM'}</td>
        <td class="num">${esc(fmtPln(totalPln))}</td>
      </tr>
    </tbody>
  </table>

  <div class="signature-block">
    <div style="font-weight: 700; margin-bottom: 6px;">${isEn ? 'Commission Signatures:' : 'Podpisy Komisji:'}</div>
    <div class="sign-grid-2">
      ${membersSignGridHtml}
    </div>
  </div>

  <div class="rainbow-footer"></div>
  ${buildPrintToolbarHtml(lang, title, footerOrgName, footerMode)}
</body>
</html>`;
}

export function exportCashCountProtocolToPdf(params: CashCountProtocolExportParams): boolean {
  const html = buildCashCountProtocolPdfHtml(params);
  return openPrintablePdf(html);
}

export async function generateCashCountProtocolXlsxBuffer(
  params: CashCountProtocolExportParams
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const {
    year,
    countDate,
    counts,
    commissionMembers = [],
    isEn = false,
    numberFormatMode = 'STANDARD',
    appOrgName,
    exportOrgNip
  } = params;
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  const plnFmt = numberFormatMode === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const cleanDate = (countDate || `${year}-12-31`).substring(0, 10);
  const longDate = formatProtocolLongDate(cleanDate, isEn);
  const title = isEn
    ? `Cash Count Protocol as of ${longDate}`
    : `Protokół stanu kasy z dnia ${longDate}`;

  const ws = wb.addWorksheet(`Protokol_${year}`);
  const verifier = new WorksheetFormulaVerifier(ws.name);
  applyWorksheetPrintSetup(ws, title, isEn ? 'en' : 'pl');

  ws.getRow(1).getCell(1).value = title;
  ws.mergeCells('A1:C1');
  ws.getRow(1).height = 24;
  styleRowCells(ws.getRow(1), 3, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  ws.getRow(1).getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };

  ws.getRow(2).getCell(1).value = resolveOrgSubtitle(isEn ? 'en' : 'pl', appOrgName, exportOrgNip);
  ws.mergeCells('A2:C2');

  const headerRow = ws.getRow(4);
  const headers = isEn
    ? ['Denomination (PLN)', 'Quantity (pcs)', 'Value (PLN)']
    : ['Nominał (PLN)', 'Ilość (szt.)', 'Wartość (PLN)'];
  headers.forEach((h, i) => {
    headerRow.getCell(i + 1).value = h;
    headerRow.getCell(i + 1).alignment = { horizontal: i === 1 ? 'center' : 'right', vertical: 'middle' };
  });
  styleRowCells(headerRow, 3, { fill: EXCEL_FILL.HEADER_BG, bold: true, topBorder: BORDER_THIN, bottomBorder: BORDER_MEDIUM });

  const countMap = new Map<number, number>();
  for (const item of counts || []) {
    const k = Math.round(Number(item.nominal) * 100);
    const q = Math.max(0, Math.floor(Number(item.quantity) || 0));
    countMap.set(k, (countMap.get(k) || 0) + q);
  }

  let totalPln = 0;
  const firstRowIdx = 5;
  const valueRowIndices: number[] = [];
  CASH_DENOMINATIONS_PLN.forEach((nom, idx) => {
    const rIdx = firstRowIdx + idx;
    const qty = countMap.get(Math.round(nom * 100)) || 0;
    const val = round2(nom * qty);
    totalPln = round2(totalPln + val);
    valueRowIndices.push(rIdx);

    const row = ws.getRow(rIdx);
    row.getCell(1).value = nom;
    row.getCell(1).numFmt = '#,##0.00';
    row.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' };
    row.getCell(2).value = qty;
    row.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
    const fVal = `ROUND(A${rIdx}*B${rIdx},2)`;
    row.getCell(3).value = { formula: fVal, result: val };
    row.getCell(3).numFmt = plnFmt;
    row.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };

    verifier.recordValue(1, rIdx, nom);
    verifier.recordValue(2, rIdx, qty);
    verifier.addCustomCheck(3, rIdx, val, fVal, (m) =>
      round2((m.get(`A${rIdx}`) ?? 0) * (m.get(`B${rIdx}`) ?? 0))
    );
    styleRowCells(row, 3, { fill: idx % 2 === 1 ? 'FFF8FAFC' : undefined, bottomBorder: BORDER_THIN });
  });

  const lastDenomIdx = firstRowIdx + CASH_DENOMINATIONS_PLN.length - 1;
  const totalRowIdx = lastDenomIdx + 1;
  const totalRow = ws.getRow(totalRowIdx);
  totalRow.getCell(1).value = isEn ? 'TOTAL' : 'RAZEM';
  ws.mergeCells(`A${totalRowIdx}:B${totalRowIdx}`);
  totalRow.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' };
  const fTotal = `SUM(C${firstRowIdx}:C${lastDenomIdx})`;
  totalRow.getCell(3).value = { formula: fTotal, result: totalPln };
  totalRow.getCell(3).numFmt = plnFmt;
  totalRow.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
  styleRowCells(totalRow, 3, { fill: EXCEL_FILL.HEADER_BG, bold: true, topBorder: BORDER_MEDIUM, bottomBorder: BORDER_MEDIUM });
  verifier.addSumCheck(3, totalRowIdx, valueRowIndices, totalPln, fTotal);

  const members = (commissionMembers || []).map((m) => String(m || '').trim()).filter(Boolean);
  const sigStart = totalRowIdx + 2;
  ws.getRow(sigStart).getCell(1).value = isEn ? 'Commission Signatures:' : 'Podpisy Komisji:';
  ws.getRow(sigStart).getCell(1).font = { bold: true };
  members.forEach((m, idx) => {
    ws.getRow(sigStart + 1 + idx).getCell(1).value = `${idx + 1}. ${m}`;
  });

  applyColumnWidths(ws, [{ min: 22, max: 28 }, { min: 16, max: 20 }, { min: 22, max: 26 }]);
  registerSheetBoundsAndRowHeights(ws, 3, sigStart + Math.max(2, members.length + 1));
  verifier.verifyAll();

  const buffer = await finalizeWorkbookBuffer(wb);
  return { buffer, filename: `Protokol_stanu_kasy_${cleanDate}.xlsx` };
}

export { downloadXlsxFile };
