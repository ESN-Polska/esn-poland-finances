import { CsvExportSettings, DEFAULT_CSV_EXPORT_SETTINGS } from '@models/configurations.model';
import { formatFinanceAmount } from '../../../utils/number-utils';
import { downloadCsvFile, openPrintablePdf, resolveExportAssetUrl } from '../subtabs/budget/budget-export.util';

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

  const filtersHtml = activeFilters.length
    ? `<div class="filters-bar">
        <span class="filters-title">${isEn ? 'Active filters:' : 'Aktywne filtry:'}</span>
        ${activeFilters
          .map((f) => `<span class="filter-chip"><strong>${escapeHtml(f.label)}:</strong> ${escapeHtml(f.value)}</span>`)
          .join('')}
      </div>`
    : `<div class="filters-bar muted">${isEn ? 'Filters: None (all records in view)' : 'Filtry: Brak (wszystkie rekordy w widoku)'}</div>`;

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
      : `<tr><td colspan="${options.columns.length}" style="text-align:center; padding:18px; color:#64748b;">${
          isEn ? 'No matching records.' : 'Brak pasujących rekordów.'
        }</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'pl'}">
<head>
  <meta charset="utf-8" />
  ${baseHref ? `<base href="${escapeHtml(baseHref)}" />` : ''}
  <title>${escapeHtml(options.title)}</title>
  <style>
    @page { size: ${orientationCss}; margin: 12mm 11mm 15mm 11mm; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      margin: 0;
      padding: 18px 22px 56px;
      font-size: 11px;
      line-height: 1.38;
      background: #ffffff;
    }
    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 12px;
      margin-bottom: 14px;
    }
    .header-titles h1 {
      margin: 0 0 4px 0;
      font-size: 20px;
      font-weight: 700;
      color: #0f172a;
    }
    .header-titles .subtitle {
      font-size: 12px;
      color: #64748b;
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
    .filters-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 7px 10px;
      border-radius: 6px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      margin-bottom: 10px;
      font-size: 10px;
    }
    .filters-bar.muted { color: #64748b; }
    .filters-title { font-weight: 700; color: #334155; }
    .filter-chip {
      background: #e0f2fe;
      color: #0369a1;
      padding: 2px 7px;
      border-radius: 4px;
    }
    .kpis-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 12px;
    }
    .kpi-card {
      padding: 8px 12px;
      border-radius: 8px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      min-width: 120px;
    }
    .kpi-lbl {
      font-size: 9.5px;
      text-transform: uppercase;
      letter-spacing: 0.4px;
      font-weight: 600;
      color: #64748b;
      margin-bottom: 3px;
    }
    .kpi-val {
      font-size: 14px;
      font-weight: 700;
      color: #0f172a;
      font-variant-numeric: tabular-nums;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 4px;
      margin-bottom: 24px;
      font-size: 10.5px;
    }
    th {
      background: #f1f5f9;
      color: #334155;
      font-weight: 600;
      text-transform: uppercase;
      font-size: 9.5px;
      letter-spacing: 0.03em;
      padding: 6px 8px;
      border-bottom: 2px solid #cbd5e1;
    }
    td {
      padding: 5px 8px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: middle;
      word-break: normal;
      overflow-wrap: break-word;
    }
    tbody tr:nth-child(even) td {
      background: #f8fafc;
    }
    td.num {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    td.nowrap {
      white-space: nowrap;
    }
    .cell-sub {
      font-style: italic;
      font-size: 9px;
      color: #64748b;
      margin-top: 2px;
      line-height: 1.25;
    }
    .cell-item + .cell-item {
      margin-top: 4px;
    }
    .cell-item-sub {
      display: block;
      font-style: italic;
      font-size: 9px;
      color: #64748b;
      white-space: nowrap;
      line-height: 1.25;
    }
    .rainbow-footer {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      height: 5px;
      background: linear-gradient(to right, #F15A24 0%, #F15A24 20%, #7AC143 20%, #7AC143 40%, #00AEEF 40%, #00AEEF 60%, #EC008C 60%, #EC008C 80%, #2E3192 80%, #2E3192 100%);
    }
    .print-toolbar {
      position: fixed;
      bottom: 18px;
      right: 22px;
      display: flex;
      gap: 8px;
      background: rgba(15, 23, 42, 0.92);
      padding: 8px 12px;
      border-radius: 28px;
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.25);
    }
    .print-toolbar button {
      padding: 7px 14px;
      border: none;
      border-radius: 20px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-print { background: #00aeef; color: #ffffff; }
    .btn-close { background: #334155; color: #e2e8f0; }
    @media print {
      * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
      body { padding: 0 !important; }
      .no-print { display: none !important; }
      tr { page-break-inside: avoid !important; }
    }
  </style>
</head>
<body>
  <div class="header-row">
    <div class="header-titles">
      <h1>${escapeHtml(options.title)}</h1>
      <div class="subtitle">${
        [
          options.subtitle ? escapeHtml(options.subtitle) : '',
          `${isEn ? 'Records' : 'Rekordów'}: ${rows.length}`,
          `${isEn ? 'Generated' : 'Wygenerowano'}: ${escapeHtml(generatedAt)}`
        ]
          .filter(Boolean)
          .join(' &nbsp;|&nbsp; ')
      }</div>
    </div>
    ${resolvedLogoUrl ? `
    <div class="header-logo">
      <img src="${escapeHtml(resolvedLogoUrl)}" alt="Logo" class="doc-logo" />
    </div>` : ''}
  </div>

  ${filtersHtml}
  ${kpisHtml}

  <table>
    <thead>${theadHtml}</thead>
    <tbody>${tbodyHtml}</tbody>
  </table>

  <div class="rainbow-footer"></div>

  <div class="no-print print-toolbar">
    <button type="button" class="btn-print" onclick="window.print()">${isEn ? 'Print / Save as PDF' : 'Drukuj / Zapisz jako PDF'}</button>
    <button type="button" class="btn-close" onclick="window.close()">${isEn ? 'Close tab' : 'Zamknij kartę'}</button>
  </div>

  <script>
    window.addEventListener('load', function() {
      setTimeout(function() { try { window.print(); } catch (e) {} }, 250);
    });
  </script>
</body>
</html>`;

  return openPrintablePdf(html);
}
