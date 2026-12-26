import { CsvExportSettings, DEFAULT_CSV_EXPORT_SETTINGS, ExportPdfFooterMode } from '@models/configurations.model';
import { formatFinanceAmount } from '../../../utils/number-utils';
import {
  ESN_PDF_PAGE_MARGIN,
  ExportOrganisationName,
  buildPagedFooterMarginCss,
  buildPrintToolbarHtml,
  buildScreenFooterBarCss,
  downloadCsvFile,
  openPrintablePdf,
  resolveDocumentExportOrganisationLabel,
  resolveExportAssetUrl
} from '../subtabs/budget/budget-export.util';
import { POPPINS_EMBED_FONT_FACE_CSS, POPPINS_EXPORT_FONT_FAMILY } from './poppins-font-embed.util';

export interface FinancesExportCellItem {
  label: string;
  sub?: string;
}

export interface FinancesExportColumn<T> {
  header: string;
  value: (row: T, index?: number) => string | number | boolean | null | undefined;
  subValue?: (row: T, index?: number) => string | null | undefined;
  items?: (row: T, index?: number) => FinancesExportCellItem[];
  currency?: string | ((row: T) => string | undefined);
  forceSign?: boolean;
  align?: 'left' | 'right' | 'center';
  isNumeric?: boolean;
  decimals?: number;
  nowrap?: boolean;
}

export interface FinancesExportFilterChip {
  label: string;
  value: string;
}

export interface FinancesExportKpi {
  label: string;
  value: string;
}

export interface FinancesTableExportOptions<T> {
  title: string;
  subtitle?: string;
  filenameBase: string;
  columns: FinancesExportColumn<T>[];
  rows: T[];
  activeFilters?: FinancesExportFilterChip[];
  kpis?: FinancesExportKpi[];
  csvSettings?: CsvExportSettings;
  isEn?: boolean;
  numberFormatMode?: 'STANDARD' | 'ACCOUNTING';
  numberLocale?: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
  landscape?: boolean;
}

/**
 * Formats an amount using app finance display rules for export KPIs and secondary FX hints.
 */
export function formatExportAmount(
  val: number | null | undefined,
  currency: string = 'PLN',
  locale: 'pl' | 'en' = 'pl',
  mode: 'STANDARD' | 'ACCOUNTING' = 'STANDARD',
  forceSign: boolean = false
): string {
  const formatted = formatFinanceAmount(val, mode, { currency, locale, forceSign });
  return currency ? formatted.replace(` ${currency}`, `\u00a0${currency}`) : formatted;
}

function escapeHtml(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function neutralizeCsvFormula(str: string): string {
  return /^[\t\r ]*[=+\-@]|^[\t\r]/.test(str) ? `'${str}` : str;
}

function formatCsvValue(
  raw: string | number | boolean | null | undefined,
  col: FinancesExportColumn<unknown>,
  settings: CsvExportSettings
): string {
  if (raw === null || raw === undefined) return '""';
  if (typeof raw === 'boolean') {
    const str = settings.booleanFormat === '1_0' ? (raw ? '1' : '0') : raw ? 'TRUE' : 'FALSE';
    return `"${str}"`;
  }
  if (typeof raw === 'number' && !isNaN(raw)) {
    const decimals = col.decimals ?? 2;
    let numStr = raw.toFixed(decimals);
    if (settings.decimalSeparator === ',') {
      numStr = numStr.replace('.', ',');
    }
    return `"${numStr}"`;
  }
  const normalized = String(raw).replace(/\r?\n/g, ' ');
  const neutralized = neutralizeCsvFormula(normalized);
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function formatPdfCell<T>(
  raw: string | number | boolean | null | undefined,
  row: T,
  col: FinancesExportColumn<T>,
  isEn: boolean,
  locale: 'pl' | 'en',
  mode: 'STANDARD' | 'ACCOUNTING'
): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  if (typeof raw === 'boolean') {
    if (isEn) return raw ? 'Yes' : 'No';
    return raw ? 'Tak' : 'Nie';
  }
  if (typeof raw === 'number' && !isNaN(raw)) {
    const decimals = col.decimals ?? 2;
    const curr = typeof col.currency === 'function' ? col.currency(row) : col.currency;
    return formatFinanceAmount(raw, mode, {
      currency: curr,
      locale,
      forceSign: Boolean(col.forceSign),
      minDecimals: decimals,
      maxDecimals: decimals
    });
  }
  return escapeHtml(raw).replace(/\r?\n/g, '<br />');
}

/**
 * Exports any Finances table dataset to a UTF-8 CSV file respecting user delimiter/decimal settings.
 */
export function exportFinancesTableToCsv<T>(options: FinancesTableExportOptions<T>): void {
  const settings = options.csvSettings || DEFAULT_CSV_EXPORT_SETTINGS;
  const delimiter = settings.delimiter || ',';
  const rows = options.rows || [];

  const headerLine = options.columns
    .map((c) => {
      const normalized = String(c.header).replace(/\r?\n/g, ' ');
      const neutralized = neutralizeCsvFormula(normalized);
      return `"${neutralized.replace(/"/g, '""')}"`;
    })
    .join(delimiter);

  const dataLines = rows.map((row, rowIndex) =>
    options.columns
      .map((col) => {
        const mainVal = col.value(row, rowIndex);
        const subVal = col.subValue ? col.subValue(row, rowIndex) : '';
        const combined =
          typeof mainVal !== 'number' && subVal && String(subVal).trim()
            ? [mainVal ?? '', String(subVal).trim()].filter((v) => String(v).trim() !== '').join(' ')
            : mainVal;
        return formatCsvValue(combined, col as FinancesExportColumn<unknown>, settings);
      })
      .join(delimiter)
  );

  const rawCsv = [headerLine, ...dataLines].join('\r\n');
  const bom = settings.includeBom !== false ? '\uFEFF' : '';
  const todayStr = new Date().toISOString().substring(0, 10);
  downloadCsvFile(`${bom}${rawCsv}`, `${options.filenameBase}_${todayStr}.csv`);
}

/**
 * Generates an ESN-branded printable A4 HTML table report and opens it for Save as PDF / Print.
 */
export function exportFinancesTableToPdf<T>(options: FinancesTableExportOptions<T>): boolean {
  const isEn = Boolean(options.isEn);
  const numberLocale: 'pl' | 'en' = options.numberLocale || (isEn ? 'en' : 'pl');
  const numberFormatMode: 'STANDARD' | 'ACCOUNTING' = options.numberFormatMode || 'STANDARD';
  const rows = options.rows || [];
  const activeFilters = (options.activeFilters || []).filter((f) => f && f.value);
  const kpis = options.kpis || [];
  const generatedAt = new Date().toLocaleString(isEn ? 'en-GB' : 'pl-PL');
  const orientationCss = options.landscape !== false ? 'A4 landscape' : 'A4 portrait';
  const baseHref = typeof document !== 'undefined' && document.baseURI
    ? document.baseURI
    : (typeof window !== 'undefined' && window.location?.origin ? `${window.location.origin}/` : '');
  const resolvedLogoUrl = resolveExportAssetUrl(options.logoUrl);
  const resolvedSubtitle =
    (options.subtitle || '').trim() ||
    resolveDocumentExportOrganisationLabel(isEn ? 'en' : 'pl', options.appOrgName, options.exportOrgNip);

  const filtersHtml = activeFilters.length
    ? `<div class="filters-bar${kpis.length ? '' : ' filters-only'}">
        <span class="filters-title">${isEn ? 'Filters:' : 'Filtry:'}</span>
        ${activeFilters
          .map((f) => `<span class="filter-chip"><strong>${escapeHtml(f.label)}:</strong> ${escapeHtml(f.value)}</span>`)
          .join('')}
      </div>`
    : '';

  const kpisHtml = kpis.length
    ? `<div class="kpis-grid">
        ${kpis
          .map(
            (k) => `<div class="kpi-card">
              <div class="kpi-lbl">${escapeHtml(k.label)}</div>
              <div class="kpi-val">${escapeHtml(k.value)}</div>
            </div>`
          )
          .join('')}
      </div>`
    : '';

  const overviewHtml =
    kpisHtml || filtersHtml
      ? `<div class="report-overview-bar">${kpisHtml}${filtersHtml}</div>`
      : '';

  const theadHtml = `<tr>${options.columns
    .map((c) => {
      const align = c.align || (c.isNumeric ? 'right' : 'left');
      return `<th style="text-align: ${align};">${escapeHtml(c.header)}</th>`;
    })
    .join('')}</tr>`;

  const tbodyHtml =
    rows.length > 0
      ? rows
          .map(
            (row, rowIndex) =>
              `<tr>${options.columns
                .map((c) => {
                  const align = c.align || (c.isNumeric ? 'right' : 'left');
                  if (c.items) {
                    const list = c.items(row, rowIndex) || [];
                    if (list.length === 0) {
                      return `<td style="text-align: ${align};">—</td>`;
                    }
                    const itemsHtml = list
                      .map(
                        (it) =>
                          `<div class="cell-item"><span>${escapeHtml(it.label)}</span>${
                            it.sub ? `<span class="cell-item-sub">${escapeHtml(it.sub)}</span>` : ''
                          }</div>`
                      )
                      .join('');
                    return `<td style="text-align: ${align};">${itemsHtml}</td>`;
                  }
                  const val = c.value(row, rowIndex);
                  const subVal = c.subValue ? (c.subValue(row, rowIndex) || '').trim() : '';
                  const isShortToken =
                    !subVal &&
                    c.nowrap !== false &&
                    typeof val === 'string' &&
                    (/^[\d]{4}-[\d]{2}-[\d]{2}(?:\s*-\s*[\d]{4}-[\d]{2}-[\d]{2})?$/.test(val.trim()) ||
                      /^[A-Z0-9_./-]{1,22}$/.test(val.trim()));
                  const classes = [
                    c.isNumeric ? 'num' : '',
                    c.nowrap || isShortToken ? 'nowrap' : ''
                  ]
                    .filter(Boolean)
                    .join(' ');
                  const subHtml = subVal ? `<div class="cell-sub">${escapeHtml(subVal)}</div>` : '';
                  return `<td class="${classes}" style="text-align: ${align};">${formatPdfCell(
                    val,
                    row,
                    c,
                    isEn,
                    numberLocale,
                    numberFormatMode
                  )}${subHtml}</td>`;
                })
                .join('')}</tr>`
          )
          .join('')
      : `<tr><td colspan="${options.columns.length}" style="text-align:center; padding:18px; color:#737373;">${
          isEn ? 'No matching records.' : 'Brak pasujących rekordów.'
        }</td></tr>`;

  const metaLine = [
    `${isEn ? 'Records' : 'Rekordów'}: <strong>${rows.length}</strong>`,
    `${isEn ? 'Generated' : 'Wygenerowano'}: <strong>${escapeHtml(generatedAt)}</strong>`
  ].join(' &nbsp;|&nbsp; ');

  const html = `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'pl'}">
<head>
  <meta charset="utf-8" />
  ${baseHref ? `<base href="${escapeHtml(baseHref)}" />` : ''}
  <title>${escapeHtml(options.title)}</title>
  <style>
${POPPINS_EMBED_FONT_FACE_CSS}
    @page {
      size: ${orientationCss};
      margin: ${ESN_PDF_PAGE_MARGIN};${buildPagedFooterMarginCss(options.title, isEn ? 'en' : 'pl', options.footerMode)}
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    body {
      font-family: ${POPPINS_EXPORT_FONT_FAMILY};
      color: #1a1a1a;
      margin: 0;
      padding: 20px 20px 36px 20px;
      font-size: 11px;
      line-height: 1.35;
      background: #ffffff;
    }
    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      border-bottom: 1.5px solid #262626;
      padding-bottom: 12px;
      margin-bottom: 12px;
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
    .report-overview-bar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 8px 24px;
      margin-bottom: 12px;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .filters-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-end;
      margin-left: auto;
      gap: 4px 8px;
      font-size: 9.5px;
      color: #525252;
    }
    .filters-bar.filters-only {
      justify-content: flex-start;
      margin-left: 0;
    }
    .filters-title {
      font-weight: 600;
      color: #262626;
    }
    .filter-chip {
      background: #f5f5f5;
      border: 1px solid #e5e5e5;
      border-radius: 3px;
      padding: 1.5px 6px;
      color: #525252;
    }
    .filter-chip strong {
      color: #1a1a1a;
      font-weight: 600;
    }
    .kpis-grid {
      display: flex;
      flex-wrap: wrap;
      align-items: stretch;
      gap: 8px 0;
    }
    .kpi-card {
      padding: 0 16px;
      min-width: 110px;
      border-right: 1px solid #e2e2e2;
    }
    .kpi-card:first-child {
      padding-left: 0;
    }
    .kpi-card:last-child {
      padding-right: 0;
      border-right: none;
    }
    .kpi-lbl {
      font-size: 8.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      font-weight: 600;
      color: #737373;
      margin-bottom: 2px;
    }
    .kpi-val {
      font-size: 13px;
      font-weight: 700;
      color: #1a1a1a;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 4px;
      margin-bottom: 24px;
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
      padding: 5px 7px;
      border-top: 1px solid #d9d9d9;
      border-bottom: 1.5px solid #262626;
    }
    td {
      padding: 4.5px 7px;
      border-bottom: 1px solid #e5e5e5;
      vertical-align: middle;
      word-break: normal;
      overflow-wrap: break-word;
    }
    tbody tr:nth-child(even) td {
      background: #fafafa;
    }
    td.num {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    td.nowrap {
      white-space: nowrap;
    }
    .cell-sub {
      font-size: 9px;
      color: #525252;
      margin-top: 2px;
      line-height: 1.25;
    }
    .cell-item + .cell-item {
      margin-top: 4px;
    }
    .cell-item-sub {
      display: block;
      font-size: 9px;
      color: #525252;
      white-space: nowrap;
      line-height: 1.25;
    }
${buildScreenFooterBarCss()}
    @media print {
      * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
      body { padding: 0 !important; margin: 0 !important; }
      .no-print { display: none !important; }
      .rainbow-footer { display: none !important; }
      tr { page-break-inside: avoid !important; }
    }
  </style>
</head>
<body>
  <div class="header-row">
    <div class="header-titles">
      <h1>${escapeHtml(options.title)}</h1>
      ${resolvedSubtitle ? `<div class="subtitle">${escapeHtml(resolvedSubtitle)}</div>` : ''}
      <div class="subtitle-meta">${metaLine}</div>
    </div>
    ${resolvedLogoUrl ? `
    <div class="header-logo">
      <img src="${escapeHtml(resolvedLogoUrl)}" alt="Logo" class="doc-logo" />
    </div>` : ''}
  </div>

  ${overviewHtml}

  <table>
    <thead>${theadHtml}</thead>
    <tbody>${tbodyHtml}</tbody>
  </table>

  <div class="rainbow-footer"></div>
${buildPrintToolbarHtml(isEn ? 'en' : 'pl', options.title, options.footerOrgName, options.footerMode)}
</body>
</html>`;

  return openPrintablePdf(html);
}
