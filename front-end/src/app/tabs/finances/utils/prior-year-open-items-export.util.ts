import { ExportPdfFooterMode } from '@models/configurations.model';
import { PriorYearOpenItemsReport } from '@models/prior-year-open-items.util';
import { round2 } from '@models/accounting-document.model';
import { formatExportAmount } from './finances-table-export.util';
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
import { POPPINS_EMBED_FONT_FACE_CSS, POPPINS_EXPORT_FONT_FAMILY } from './poppins-font-embed.util';

function esc(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtIsoDate(raw?: string): string {
  const iso = String(raw || '').trim().substring(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : (iso || '—');
}

function fmtDateTimeDisplay(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy} ${hh}:${min}`;
}

function csvCell(raw: unknown): string {
  const s = String(raw ?? '').replace(/\r?\n/g, ' ');
  const safe = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

function sumByCurrency<T>(
  items: T[],
  getAmount: (item: T) => number,
  getCurrency: (item: T) => string
): Array<{ currency: string; amount: number }> {
  const map = new Map<string, number>();
  for (const item of items) {
    const curr = (getCurrency(item) || 'PLN').toUpperCase();
    map.set(curr, round2((map.get(curr) || 0) + (Number(getAmount(item)) || 0)));
  }
  return Array.from(map.entries())
    .map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => {
      if (a.currency === 'PLN') return -1;
      if (b.currency === 'PLN') return 1;
      if (a.currency === 'EUR') return -1;
      if (b.currency === 'EUR') return 1;
      return a.currency.localeCompare(b.currency);
    });
}

function formatMultiCurrencyLines(
  entries: Array<{ currency: string; amount: number }>,
  fmt: (val: number, curr: string) => string,
  emptyLabel: string
): string {
  if (!entries.length) return esc(emptyLabel);
  return entries.map((e) => esc(fmt(e.amount, e.currency))).join('<br />');
}

export function exportPriorYearOpenItemsToCsv(params: {
  report: PriorYearOpenItemsReport;
  isEn: boolean;
  yearFilter?: number | 'ALL';
}): void {
  const { report, isEn, yearFilter = 'ALL' } = params;
  const matchYear = (yr: number): boolean => yearFilter === 'ALL' || yr === yearFilter;

  const headers = isEn
    ? ['Source Year', 'Category', 'Number / Code', 'Person / Counterparty', 'Date / Deadline', 'Remaining / Amount', 'Currency', 'Status']
    : ['Rok źródłowy', 'Kategoria', 'Numer / Kod', 'Osoba / Kontrahent', 'Data / Termin', 'Pozostała kwota / Kapitał', 'Waluta', 'Status'];

  const rows: string[][] = [];

  for (const a of report.advances.filter((x) => matchYear(x.year))) {
    rows.push([
      String(a.year),
      isEn ? 'Advance' : 'Zaliczka',
      a.advanceNumber,
      a.recipientName,
      fmtIsoDate(a.payoutDate),
      a.remainingBalance.toFixed(2),
      a.currency,
      isEn ? 'Unsettled' : 'Nierozliczona'
    ]);
  }

  for (const inv of report.invoices.filter((x) => matchYear(x.year))) {
    rows.push([
      String(inv.year),
      inv.documentType === 'REVENUE' ? (isEn ? 'Revenue invoice' : 'Faktura przychodowa') : (isEn ? 'Cost invoice' : 'Faktura kosztowa'),
      inv.invoiceNumber,
      inv.counterpartyName,
      fmtIsoDate(inv.paymentDeadline || inv.issuedOn),
      inv.remainingAmount.toFixed(2),
      inv.currency,
      inv.status
    ]);
  }

  for (const g of report.grants.filter((x) => matchYear(x.originYear))) {
    rows.push([
      String(g.originYear),
      isEn ? 'Grant' : 'Grant',
      g.code,
      g.name,
      `${fmtIsoDate(g.startDate)} - ${fmtIsoDate(g.endDate)}`,
      (g.totalGrantPlanned - g.totalFromGrantExecuted).toFixed(2),
      g.currency,
      g.status
    ]);
  }

  for (const d of report.deposits.filter((x) => matchYear(x.originYear))) {
    rows.push([
      String(d.originYear),
      isEn ? 'Term deposit' : 'Lokata terminowa',
      d.bankName,
      '',
      fmtIsoDate(d.maturityDate),
      d.principalAmount.toFixed(2),
      d.currency,
      d.status
    ]);
  }

  const csv = '\uFEFF' + [headers.map(csvCell).join(';'), ...rows.map((r) => r.map(csvCell).join(';'))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = isEn
    ? `open_items_before_${report.activeYear}.csv`
    : `otwarte_sprawy_przed_${report.activeYear}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function buildPriorYearOpenItemsPdfHtml(params: {
  report: PriorYearOpenItemsReport;
  isEn: boolean;
  numberFormatMode: 'STANDARD' | 'ACCOUNTING';
  numberLocale: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
  yearFilter?: number | 'ALL';
  includeClosedYears?: boolean;
  generatedAt?: Date;
}): string {
  const {
    report,
    isEn,
    numberFormatMode,
    numberLocale,
    logoUrl,
    appOrgName,
    exportOrgNip,
    footerOrgName,
    footerMode,
    yearFilter = 'ALL',
    generatedAt = new Date()
  } = params;
  const lang = isEn ? 'en' : 'pl';
  const orgFullName = resolveDocumentExportOrganisationLabel(lang, appOrgName, exportOrgNip);
  const matchYear = (yr: number): boolean => yearFilter === 'ALL' || yr === yearFilter;
  const fmt = (val: number, curr: string): string => formatExportAmount(val, curr, numberLocale, numberFormatMode);

  const advances = report.advances.filter((x) => matchYear(x.year));
  const invoices = report.invoices.filter((x) => matchYear(x.year));
  const grants = report.grants.filter((x) => matchYear(x.originYear));
  const deposits = report.deposits.filter((x) => matchYear(x.originYear));

  const resolvedLogoUrl = logoUrl ? resolveExportAssetUrl(logoUrl) : '';
  const baseHref =
    typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : (typeof window !== 'undefined' && window.location?.origin ? `${window.location.origin}/` : '');

  const title = isEn
    ? `Open Items from Prior Years (${report.activeYear})`
    : `Otwarte sprawy z lat ubiegłych (${report.activeYear})`;

  const advRemainingTotals = sumByCurrency(advances, (a) => a.remainingBalance, (a) => a.currency);
  const advPayoutTotals = sumByCurrency(advances, (a) => a.payoutGrossAmount, (a) => a.currency);
  const advUsedTotals = sumByCurrency(advances, (a) => a.usedGrossAmount, (a) => a.currency);

  const costInvoices = invoices.filter((i) => i.documentType !== 'REVENUE');
  const revenueInvoices = invoices.filter((i) => i.documentType === 'REVENUE');

  const advTable = advances.length
    ? `<table>
        <thead>
          <tr>
            <th class="nowrap">${isEn ? 'Year' : 'Rok'}</th>
            <th class="nowrap">${isEn ? 'Advance No.' : 'Nr zaliczki'}</th>
            <th>${isEn ? 'Person' : 'Osoba'}</th>
            <th class="nowrap">${isEn ? 'Payout Date' : 'Data wypłaty'}</th>
            <th class="num">${isEn ? 'Paid out' : 'Wypłacono'}</th>
            <th class="num">${isEn ? 'Settled' : 'Rozliczono'}</th>
            <th class="num">${isEn ? 'Remaining' : 'Do rozliczenia'}</th>
          </tr>
        </thead>
        <tbody>
          ${advances
            .map(
              (a) => `<tr>
                <td class="nowrap">${a.year}</td>
                <td class="nowrap"><strong>${esc(a.advanceNumber)}</strong></td>
                <td>${esc(a.recipientName)}</td>
                <td class="nowrap">${esc(fmtIsoDate(a.payoutDate))}</td>
                <td class="num">${esc(fmt(a.payoutGrossAmount, a.currency))}</td>
                <td class="num">${esc(fmt(a.usedGrossAmount, a.currency))}</td>
                <td class="num"><strong>${esc(fmt(a.remainingBalance, a.currency))}</strong></td>
              </tr>`
            )
            .join('')}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="4">${isEn ? 'Total' : 'Razem'} (${advances.length})</td>
            <td class="num">${formatMultiCurrencyLines(advPayoutTotals, fmt, '—')}</td>
            <td class="num">${formatMultiCurrencyLines(advUsedTotals, fmt, '—')}</td>
            <td class="num">${formatMultiCurrencyLines(advRemainingTotals, fmt, '—')}</td>
          </tr>
        </tfoot>
      </table>`
    : `<div class="empty-line">${esc(isEn ? 'No unsettled advances from prior years.' : 'Brak nierozliczonych zaliczek z lat ubiegłych.')}</div>`;

  const buildInvoicesTableHtml = (
    list: PriorYearOpenItemsReport['invoices'],
    remainingHeaderLabel: string,
    emptyText: string
  ): string => {
    if (!list.length) {
      return `<div class="empty-line">${esc(emptyText)}</div>`;
    }
    const grossTotals = sumByCurrency(list, (i) => i.grossAmount, (i) => i.currency);
    const paidTotals = sumByCurrency(list, (i) => i.paidAmount, (i) => i.currency);
    const remainingTotals = sumByCurrency(list, (i) => i.remainingAmount, (i) => i.currency);

    return `<table>
        <thead>
          <tr>
            <th class="nowrap">${isEn ? 'Year' : 'Rok'}</th>
            <th>${isEn ? 'Invoice No.' : 'Nr dokumentu'}</th>
            <th>${isEn ? 'Counterparty' : 'Kontrahent'}</th>
            <th class="nowrap">${isEn ? 'Deadline' : 'Termin'}</th>
            <th class="num">${isEn ? 'Gross' : 'Brutto'}</th>
            <th class="num">${isEn ? 'Paid' : 'Opłacono'}</th>
            <th class="num">${esc(remainingHeaderLabel)}</th>
          </tr>
        </thead>
        <tbody>
          ${list
            .map((inv) => {
              const issuedSub = inv.issuedOn
                ? `${isEn ? 'Issued' : 'Wyst.'}: ${fmtIsoDate(inv.issuedOn)}`
                : '';
              const overdueSub =
                inv.isOverdue && inv.daysOverdue
                  ? `${inv.daysOverdue} ${isEn ? 'days overdue' : 'dni po terminie'}`
                  : inv.isOverdue
                  ? (isEn ? 'Overdue' : 'Po terminie')
                  : '';
              const dateSubs = [overdueSub, issuedSub].filter(Boolean).join(' · ');

              return `<tr>
                <td class="nowrap">${inv.year}</td>
                <td><strong>${esc(inv.invoiceNumber)}</strong></td>
                <td>${esc(inv.counterpartyName)}</td>
                <td class="nowrap">
                  ${inv.paymentDeadline ? esc(fmtIsoDate(inv.paymentDeadline)) : '—'}
                  ${dateSubs ? `<div class="cell-sub">${esc(dateSubs)}</div>` : ''}
                </td>
                <td class="num">${esc(fmt(inv.grossAmount, inv.currency))}</td>
                <td class="num">${esc(fmt(inv.paidAmount, inv.currency))}</td>
                <td class="num"><strong>${esc(fmt(inv.remainingAmount, inv.currency))}</strong></td>
              </tr>`;
            })
            .join('')}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="4">${isEn ? 'Total' : 'Razem'} (${list.length})</td>
            <td class="num">${formatMultiCurrencyLines(grossTotals, fmt, '—')}</td>
            <td class="num">${formatMultiCurrencyLines(paidTotals, fmt, '—')}</td>
            <td class="num">${formatMultiCurrencyLines(remainingTotals, fmt, '—')}</td>
          </tr>
        </tfoot>
      </table>`;
  };

  const costInvTable = buildInvoicesTableHtml(
    costInvoices,
    isEn ? 'Remaining' : 'Do zapłaty',
    isEn ? 'No unpaid cost invoices from prior years.' : 'Brak nieopłaconych faktur kosztowych z lat ubiegłych.'
  );

  const revenueInvTable = buildInvoicesTableHtml(
    revenueInvoices,
    isEn ? 'Remaining' : 'Do otrzymania',
    isEn ? 'No unpaid revenue invoices from prior years.' : 'Brak nieopłaconych faktur przychodowych z lat ubiegłych.'
  );

  const grantsTable = grants.length
    ? `<table>
        <thead>
          <tr>
            <th class="nowrap">${isEn ? 'Start' : 'Rok startu'}</th>
            <th>${isEn ? 'Grant Code & Name' : 'Kod i nazwa grantu'}</th>
            <th class="nowrap">${isEn ? 'Period' : 'Okres'}</th>
            <th class="num">${isEn ? 'Planned' : 'Plan z grantu'}</th>
            <th class="num">${isEn ? 'Executed' : 'Wykonano'}</th>
          </tr>
        </thead>
        <tbody>
          ${grants
            .map(
              (g) => `<tr>
                <td class="nowrap">${g.originYear}</td>
                <td><strong>${esc(g.code)}</strong> · ${esc(g.name)}</td>
                <td class="nowrap">${esc(fmtIsoDate(g.startDate))} – ${esc(fmtIsoDate(g.endDate))}</td>
                <td class="num">${esc(fmt(g.totalGrantPlanned, g.currency))}</td>
                <td class="num">${esc(fmt(g.totalFromGrantExecuted, g.currency))}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>`
    : '';

  const depositsTable = deposits.length
    ? `<table>
        <thead>
          <tr>
            <th class="nowrap">${isEn ? 'Start Year' : 'Rok startu'}</th>
            <th>${isEn ? 'Bank / Deposit' : 'Bank / Lokata'}</th>
            <th class="nowrap">${isEn ? 'Period' : 'Okres'}</th>
            <th class="num">${isEn ? 'Rate' : 'Oproc.'}</th>
            <th class="num">${isEn ? 'Principal' : 'Kapitał'}</th>
          </tr>
        </thead>
        <tbody>
          ${deposits
            .map(
              (d) => `<tr>
                <td class="nowrap">${d.originYear}</td>
                <td><strong>${esc(d.bankName)}</strong></td>
                <td class="nowrap">${esc(fmtIsoDate(d.startDate))} – ${esc(fmtIsoDate(d.maturityDate))}</td>
                <td class="num">${d.interestRate.toFixed(2)}%</td>
                <td class="num"><strong>${esc(fmt(d.principalAmount, d.currency))}</strong></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  ${baseHref ? `<base href="${esc(baseHref)}" />` : ''}
  <title>${esc(title)}</title>
  <style>
${POPPINS_EMBED_FONT_FACE_CSS}
    @page {
      size: A4 portrait;
      margin: ${ESN_PDF_PAGE_MARGIN};${buildPagedFooterMarginCss(title, lang, footerMode)}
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
      margin-bottom: 14px;
    }
    .header-titles h1 {
      margin: 0 0 3px 0;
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
    .section-heading {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #262626;
      margin: 0 0 6px 0;
      page-break-after: avoid;
      break-after: avoid;
    }
    .empty-line {
      font-size: 10px;
      color: #737373;
      font-style: italic;
      padding: 4px 0 16px 0;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 2px;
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
      padding: 5px 6px;
      border-top: 1px solid #d9d9d9;
      border-bottom: 1.5px solid #262626;
      text-align: left;
      white-space: nowrap;
    }
    th.num,
    td.num {
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    td {
      padding: 5px 6px;
      border-bottom: 1px solid #e5e5e5;
      vertical-align: top;
      color: #1a1a1a;
      word-break: normal;
      overflow-wrap: break-word;
    }
    tbody tr:nth-child(even) td {
      background: #fafafa;
    }
    tfoot td {
      padding: 5.5px 6px;
      border-top: 1.5px solid #262626;
      border-bottom: 1px solid #d9d9d9;
      background: #f5f5f5;
      font-weight: 700;
      color: #1a1a1a;
      vertical-align: top;
    }
    td.nowrap {
      white-space: nowrap;
    }
    .cell-sub {
      font-size: 8.5px;
      color: #525252;
      margin-top: 1px;
      line-height: 1.25;
      font-variant-numeric: tabular-nums;
    }
${buildScreenFooterBarCss()}
    @media print {
      * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
      body { padding: 0 !important; margin: 0 !important; }
      .no-print { display: none !important; }
      .rainbow-footer { display: none !important; }
      tfoot { display: table-row-group !important; page-break-inside: avoid !important; break-inside: avoid !important; }
      tr { page-break-inside: avoid !important; }
    }
  </style>
</head>
<body>
  <div class="header-row">
    <div class="header-titles">
      <h1>${esc(title)}</h1>
      ${orgFullName ? `<div class="subtitle">${esc(orgFullName)}</div>` : ''}
      <div class="subtitle-meta">${isEn ? 'Generated' : 'Wygenerowano'}: ${esc(fmtDateTimeDisplay(generatedAt))}</div>
    </div>
    ${resolvedLogoUrl ? `
    <div class="header-logo">
      <img src="${esc(resolvedLogoUrl)}" alt="Logo" class="doc-logo" />
    </div>` : ''}
  </div>

  <h2 class="section-heading">1. ${esc(isEn ? 'Unsettled advances' : 'Nierozliczone zaliczki')} (${advances.length})</h2>
  ${advTable}

  <h2 class="section-heading">2. ${esc(isEn ? 'Unpaid cost invoices' : 'Nieopłacone faktury kosztowe')} (${costInvoices.length})</h2>
  ${costInvTable}

  <h2 class="section-heading">3. ${esc(isEn ? 'Unpaid revenue invoices' : 'Nieopłacone faktury przychodowe')} (${revenueInvoices.length})</h2>
  ${revenueInvTable}

  ${grantsTable ? `<h2 class="section-heading">4. ${esc(isEn ? 'Open grants from prior years' : 'Otwarte granty z lat ubiegłych')} (${grants.length})</h2>${grantsTable}` : ''}
  ${depositsTable ? `<h2 class="section-heading">${grantsTable ? '5' : '4'}. ${esc(isEn ? 'Active deposits from prior years' : 'Aktywne lokaty z lat ubiegłych')} (${deposits.length})</h2>${depositsTable}` : ''}

  <div class="rainbow-footer"></div>
${buildPrintToolbarHtml(lang, title, footerOrgName, footerMode)}
</body>
</html>`;
}

export function exportPriorYearOpenItemsToPdf(params: {
  report: PriorYearOpenItemsReport;
  isEn: boolean;
  numberFormatMode: 'STANDARD' | 'ACCOUNTING';
  numberLocale: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
  yearFilter?: number | 'ALL';
  includeClosedYears?: boolean;
}): boolean {
  const html = buildPriorYearOpenItemsPdfHtml(params);
  return openPrintablePdf(html);
}
