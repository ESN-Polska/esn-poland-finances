import { ExportPdfFooterMode } from '@models/configurations.model';
import { AdvanceDelegationSummary, AdvanceDocumentSummary, AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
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
import { formatExportAmount } from './finances-table-export.util';
import { POPPINS_EMBED_FONT_FACE_CSS, POPPINS_EXPORT_FONT_FAMILY } from './poppins-font-embed.util';

export interface AdvancePdfDocumentRateInfo {
  rate: number;
  date?: string;
}

export interface AdvancePdfSummaryInput {
  advance: AdvanceRecord;
  documents?: DocumentRecord[];
  delegations?: DelegationRecord[];
  transactions?: BankTransactionRecord[];
  /** Optional NBP EUR/PLN rate lookup keyed by document ID when a document currency differs from the advance currency. */
  documentEurRates?: Record<string, AdvancePdfDocumentRateInfo>;
  isEn: boolean;
  numberFormatMode: 'STANDARD' | 'ACCOUNTING';
  numberLocale: 'pl' | 'en';
  logoUrl?: string;
  budgetOrgName?: ExportOrganisationName | null;
  appOrgName?: ExportOrganisationName | null;
  exportOrgNip?: string | null;
  footerOrgName?: ExportOrganisationName | null;
  footerMode?: ExportPdfFooterMode;
  generatedAt?: Date;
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

function formatDateDisplay(raw?: string | null): string {
  const iso = String(raw || '').trim().substring(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso || '—';
  return `${m[3]}.${m[2]}.${m[1]}`;
}

function formatDateTimeDisplay(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy} ${hh}:${min}`;
}

function formatBankAccount(rawAccount?: string | null, swiftBic?: string | null): { labelKind: 'NRB' | 'IBAN'; formatted: string } {
  const compact = String(rawAccount || '').replace(/[\s-]+/g, '').toUpperCase();
  const hasSwift = Boolean(String(swiftBic || '').trim());
  const hasCountryPrefix = /^[A-Z]{2}/.test(compact);

  if (!hasCountryPrefix && !hasSwift) {
    // Polish domestic NRB (26 digits: 2 + 6x4)
    const formatted = /^\d{26}$/.test(compact)
      ? `${compact.slice(0, 2)} ${compact.slice(2).replace(/(\d{4})(?=\d)/g, '$1 ')}`
      : compact.replace(/(.{4})(?=.)/g, '$1 ');
    return { labelKind: 'NRB', formatted };
  }

  return {
    labelKind: 'IBAN',
    formatted: compact.replace(/(.{4})(?=.)/g, '$1 ')
  };
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function formatRate(rate: number, locale: 'pl' | 'en'): string {
  const fixed = rate.toFixed(4);
  return locale === 'en' ? fixed : fixed.replace('.', ',');
}

function resolveDocAmountInAdvanceCurrency(
  amount: number,
  docCurrency: string,
  advCurrency: string,
  rateInfo?: AdvancePdfDocumentRateInfo
): { converted: number | null; rateUsed?: number; rateDate?: string } {
  const dc = (docCurrency || advCurrency || 'PLN').toUpperCase();
  const ac = (advCurrency || 'PLN').toUpperCase();
  if (dc === ac) {
    return { converted: round2(amount) };
  }
  const rate = Number(rateInfo?.rate) || 0;
  if (rate <= 0) {
    return { converted: null };
  }
  // NBP Table A EUR/PLN rate: 1 EUR = `rate` PLN
  if (dc === 'EUR' && ac === 'PLN') {
    return { converted: round2(amount * rate), rateUsed: rate, rateDate: rateInfo?.date };
  }
  if (dc === 'PLN' && ac === 'EUR') {
    return { converted: round2(amount / rate), rateUsed: rate, rateDate: rateInfo?.date };
  }
  return { converted: null };
}

/**
 * Generates an ESN-branded printable A4 portrait HTML summary for a single AdvanceRecord
 * intended for accounting handoff. Strictly omits notes, recipient settlement submissions,
 * explanation/budget code, source request ID, recipient email/address, and invoice tax/code splits.
 */
export function buildAdvanceSummaryPdfHtml(input: AdvancePdfSummaryInput): string {
  const {
    advance,
    documents = [],
    delegations = [],
    transactions = [],
    documentEurRates = {},
    isEn,
    numberFormatMode,
    numberLocale,
    logoUrl,
    appOrgName,
    exportOrgNip,
    footerOrgName,
    footerMode,
    generatedAt = new Date()
  } = input;

  const lang = isEn ? 'en' : 'pl';
  const orgFullName = resolveDocumentExportOrganisationLabel(lang, appOrgName, exportOrgNip);
  const advCurr = (advance.currency || 'PLN').toUpperCase();
  const advNum = (advance.advanceNumber || advance.id || '').trim();
  const safeFileNum = advNum.replace(/[/\\:*?"<>|]+/g, '_');
  const displayTitle = isEn ? `Advance Settlement ${advNum}` : `Rozliczenie zaliczki ${advNum}`;
  const docTitleAttr = isEn ? `Advance Settlement ${safeFileNum}` : `Rozliczenie zaliczki ${safeFileNum}`;

  const fmt = (val: number | null | undefined, curr: string = advCurr): string =>
    formatExportAmount(val, curr, numberLocale, numberFormatMode);

  const payoutAmt = Number(advance.payoutGrossAmount ?? advance.amount) || 0;
  const usedAmt = Number(advance.usedGrossAmount ?? advance.settledAmount) || 0;
  const remainingAmt = round2(payoutAmt - usedAmt);

  const statusLabel =
    advance.status === 'SETTLED' || advance.isSettled
      ? (isEn ? 'Settled' : 'Rozliczona')
      : advance.status === 'PARTIALLY_SETTLED' || usedAmt > 0
      ? (isEn ? 'Partial' : 'Częściowo')
      : (isEn ? 'Open' : 'Otwarta');

  const balanceSubLabel =
    remainingAmt > 0.005
      ? (isEn ? 'To return' : 'Do zwrotu')
      : remainingAmt < -0.005
      ? (isEn ? 'Top-up due' : 'Do dopłaty')
      : (isEn ? 'Balanced' : 'Na zero');

  const resolvedLogoUrl = logoUrl ? resolveExportAssetUrl(logoUrl) : '';
  const baseHref =
    resolvedLogoUrl && !resolvedLogoUrl.startsWith('data:') && typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/`
      : '';

  // Dynamic section numbering (1, 2, 3, 4 without gaps)
  let sectionIdx = 0;
  const nextSecTitle = (label: string): string => `${++sectionIdx}. ${label}`;
  const sec1Heading = nextSecTitle(isEn ? 'Basic details' : 'Dane podstawowe');
  const sec2Heading = nextSecTitle(isEn ? 'Linked bank transactions' : 'Powiązane transakcje bankowe');

  // Section 1: Basic details (ordered: recipient/number, payout/settled dates, account, swift)
  const settledDateIso = String(advance.settledDate || '').trim().substring(0, 10);
  const ibanRaw = String(advance.iban || '').trim();
  const swiftRaw = String(advance.swiftBic || '').trim().toUpperCase();
  const accountInfo = ibanRaw ? formatBankAccount(ibanRaw, swiftRaw) : null;

  const metaRowsHtml = `
    <div class="meta-grid">
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Recipient' : 'Osoba pobierająca'}</span>
        <span class="meta-val">${escapeHtml(advance.recipientName || '—')}</span>
      </div>
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Advance number' : 'Numer zaliczki'}</span>
        <span class="meta-val">${escapeHtml(advNum || '—')}</span>
      </div>
      <div class="meta-row${settledDateIso ? '' : ' full'}">
        <span class="meta-lbl">${isEn ? 'Payout date' : 'Data wypłaty'}</span>
        <span class="meta-val">${escapeHtml(formatDateDisplay(advance.payoutDate || advance.issuedDate))}</span>
      </div>
      ${settledDateIso ? `
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Settlement date' : 'Data rozliczenia'}</span>
        <span class="meta-val">${escapeHtml(formatDateDisplay(settledDateIso))}</span>
      </div>` : ''}
      ${accountInfo ? `
      <div class="meta-row full">
        <span class="meta-lbl">${isEn ? `Bank account (${accountInfo.labelKind})` : `Rachunek bankowy (${accountInfo.labelKind})`}</span>
        <span class="meta-val">${escapeHtml(accountInfo.formatted)}</span>
      </div>` : ''}
      ${swiftRaw ? `
      <div class="meta-row full">
        <span class="meta-lbl">SWIFT / BIC</span>
        <span class="meta-val">${escapeHtml(swiftRaw)}</span>
      </div>` : ''}
    </div>`;

  // Section 2: Linked bank transactions
  const txMap = new Map<string, BankTransactionRecord>();
  for (const t of transactions) {
    if (t?.id) txMap.set(t.id, t);
  }

  interface TxDisplayRow {
    kindLabel: string;
    bookingDate: string;
    operationDate: string;
    party: string;
    title: string;
    amount: number;
    currency: string;
  }

  const txRows: TxDisplayRow[] = [];
  if (advance.payoutTxId || advance.payoutTxSummary) {
    const fullTx = advance.payoutTxId ? txMap.get(advance.payoutTxId) : undefined;
    const sumTx = advance.payoutTxSummary;
    txRows.push({
      kindLabel: isEn ? 'Payout' : 'Wypłata',
      bookingDate: String(fullTx?.bookingDate || sumTx?.bookingDate || advance.payoutDate || '').substring(0, 10),
      operationDate: String(fullTx?.operationDate || sumTx?.operationDate || '').substring(0, 10),
      party: fullTx?.partyName || sumTx?.partyName || advance.recipientName || '—',
      title: fullTx?.transferTitle || sumTx?.transferTitle || '—',
      amount: Number(fullTx?.amount ?? sumTx?.amount ?? -payoutAmt),
      currency: String(fullTx?.currency || sumTx?.currency || advCurr).toUpperCase()
    });
  }
  if (advance.settlementTxId || advance.settlementTxSummary) {
    const fullTx = advance.settlementTxId ? txMap.get(advance.settlementTxId) : undefined;
    const sumTx = advance.settlementTxSummary;
    const sAmt = Number(fullTx?.amount ?? sumTx?.amount ?? remainingAmt);
    txRows.push({
      kindLabel: sAmt < -0.005 ? (isEn ? 'Top-up' : 'Dopłata') : (isEn ? 'Return' : 'Zwrot'),
      bookingDate: String(fullTx?.bookingDate || sumTx?.bookingDate || advance.settledDate || '').substring(0, 10),
      operationDate: String(fullTx?.operationDate || sumTx?.operationDate || '').substring(0, 10),
      party: fullTx?.partyName || sumTx?.partyName || advance.recipientName || '—',
      title: fullTx?.transferTitle || sumTx?.transferTitle || '—',
      amount: sAmt,
      currency: String(fullTx?.currency || sumTx?.currency || advCurr).toUpperCase()
    });
  }

  const txSectionHtml = txRows.length > 0
    ? `
      <table>
        <thead>
          <tr>
            <th>${isEn ? 'Type' : 'Typ'}</th>
            <th>${isEn ? 'Booking / op. date' : 'Data księg. / op.'}</th>
            <th>${isEn ? 'Counterparty' : 'Kontrahent'}</th>
            <th>${isEn ? 'Transfer title' : 'Tytuł przelewu'}</th>
            <th class="num">${isEn ? 'Amount' : 'Kwota'}</th>
          </tr>
        </thead>
        <tbody>
          ${txRows
            .map((r) => {
              const showOpSub = Boolean(r.operationDate) && r.operationDate !== r.bookingDate;
              return `
          <tr>
            <td class="nowrap" style="font-weight: 600;">${escapeHtml(r.kindLabel)}</td>
            <td class="nowrap num-plain">
              ${escapeHtml(formatDateDisplay(r.bookingDate || r.operationDate))}
              ${showOpSub ? `<div class="cell-sub">${escapeHtml(formatDateDisplay(r.operationDate))}</div>` : ''}
            </td>
            <td>${escapeHtml(r.party)}</td>
            <td>${escapeHtml(r.title)}</td>
            <td class="num" style="font-weight: 600;">${escapeHtml(fmt(r.amount, r.currency))}</td>
          </tr>`;
            })
            .join('')}
        </tbody>
      </table>`
    : `<div class="empty-line">${isEn ? 'No linked bank transactions.' : 'Brak powiązanych transakcji bankowych.'}</div>`;

  // Section 3: Linked documents (allocation only, no codes/net/vat/gross)
  const docMap = new Map<string, DocumentRecord>();
  for (const d of documents) {
    if (d?.id) docMap.set(d.id, d);
  }
  const docSummaries: AdvanceDocumentSummary[] = Array.isArray(advance.settledDocumentSummaries)
    ? advance.settledDocumentSummaries
    : [];

  let docsTotalInAdvCurr = 0;
  let allDocsConvertible = true;

  const docRowsHtml = docSummaries
    .map((sum) => {
      const fullDoc = docMap.get(sum.id);
      const docNum = fullDoc?.invoiceNumber || sum.invoiceNumber || sum.id;
      const ksefNum = (fullDoc?.ksefNumber || sum.ksefNumber || '').trim();
      const issuer = fullDoc?.issuedBy || sum.issuedBy || '—';
      const nip = (fullDoc?.issuedByTaxId || sum.issuedByTaxId || '').trim();
      const issuedOn = fullDoc?.issuedOn || sum.issuedOn || '';
      const docCurr = String(fullDoc?.currency || sum.currency || advCurr).toUpperCase();
      const allocOrig = Number(sum.allocatedAmount) || 0;

      const rateInfo: AdvancePdfDocumentRateInfo | undefined =
        documentEurRates[sum.id] ||
        (Number(fullDoc?.exchangeRate) > 0
          ? { rate: Number(fullDoc!.exchangeRate), date: fullDoc!.exchangeDate }
          : Number(sum.exchangeRate) > 0
          ? { rate: Number(sum.exchangeRate), date: sum.exchangeDate }
          : undefined);

      const conv = resolveDocAmountInAdvanceCurrency(allocOrig, docCurr, advCurr, rateInfo);
      if (conv.converted !== null) {
        docsTotalInAdvCurr = round2(docsTotalInAdvCurr + conv.converted);
      } else {
        allDocsConvertible = false;
      }

      const showConversionSub = docCurr !== advCurr && conv.converted !== null;
      const convSubHtml = showConversionSub
        ? `<div class="cell-sub">≈ ${escapeHtml(fmt(conv.converted, advCurr))}${
            conv.rateUsed
              ? ` (NBP ${escapeHtml(formatRate(conv.rateUsed, numberLocale))}${
                  conv.rateDate ? `, ${escapeHtml(formatDateDisplay(conv.rateDate))}` : ''
                })`
              : ''
          }</div>`
        : docCurr !== advCurr && conv.converted === null
        ? `<div class="cell-sub">${isEn ? 'No NBP rate' : 'Brak kursu NBP'}</div>`
        : '';

      return `
          <tr>
            <td>
              <div style="font-weight: 600;">${escapeHtml(docNum)}</div>
              ${ksefNum ? `<div class="cell-sub">${escapeHtml(ksefNum)}</div>` : ''}
            </td>
            <td>
              <div>${escapeHtml(issuer)}</div>
              ${nip ? `<div class="cell-sub">NIP: ${escapeHtml(nip)}</div>` : ''}
            </td>
            <td class="nowrap num-plain">${escapeHtml(formatDateDisplay(issuedOn))}</td>
            <td class="num" style="font-weight: 600;">
              ${escapeHtml(fmt(allocOrig, docCurr))}
              ${convSubHtml}
            </td>
          </tr>`;
    })
    .join('');

  const docsSectionHtml = docSummaries.length > 0
    ? `
      <table>
        <thead>
          <tr>
            <th>${isEn ? 'Document No. / KSeF' : 'Nr dokumentu / KSeF'}</th>
            <th>${isEn ? 'Issuer / Tax ID' : 'Wystawca / NIP'}</th>
            <th>${isEn ? 'Issue date' : 'Data wystawienia'}</th>
            <th class="num">${isEn ? 'Allocated' : 'Alokacja'}</th>
          </tr>
        </thead>
        <tbody>${docRowsHtml}</tbody>
        <tfoot>
          <tr>
            <td colspan="3" style="text-align: right;">${isEn ? 'Documents total' : 'Suma dokumentów'}</td>
            <td class="num">${
              allDocsConvertible
                ? escapeHtml(fmt(docsTotalInAdvCurr, advCurr))
                : '—'
            }</td>
          </tr>
        </tfoot>
      </table>`
    : `<div class="empty-line">${isEn ? 'No linked documents.' : 'Brak powiązanych dokumentów.'}</div>`;

  // Section 4: Linked delegations (PLN only, shown only when non-empty)
  const delMap = new Map<string, DelegationRecord>();
  for (const d of delegations) {
    if (d?.id) delMap.set(d.id, d);
  }
  const delSummaries: AdvanceDelegationSummary[] = Array.isArray(advance.settledDelegationSummaries)
    ? advance.settledDelegationSummaries
    : [];

  let delsTotalPln = 0;
  const delRowsHtml = delSummaries
    .map((sum) => {
      const fullDel = delMap.get(sum.id);
      const seq = fullDel?.sequenceNumber || sum.sequenceNumber || sum.id;
      const person = fullDel?.recipientName || sum.recipientName || '—';
      const purpose = fullDel?.purpose || fullDel?.destination || sum.purpose || '';
      const submissionDate = fullDel?.receivedDate || sum.receivedDate || sum.date || '';
      const alloc = Number(sum.allocatedAmount) || 0;
      delsTotalPln = round2(delsTotalPln + alloc);

      return `
          <tr>
            <td class="nowrap" style="font-weight: 600;">${escapeHtml(seq)}</td>
            <td>
              <div>${escapeHtml(person)}</div>
              ${purpose ? `<div class="cell-sub">${escapeHtml(purpose)}</div>` : ''}
            </td>
            <td class="nowrap num-plain">${escapeHtml(formatDateDisplay(submissionDate))}</td>
            <td class="num" style="font-weight: 600;">${escapeHtml(fmt(alloc, 'PLN'))}</td>
          </tr>`;
    })
    .join('');

  const showCombinedTotal = docSummaries.length > 0 && delSummaries.length > 0 && allDocsConvertible && advCurr === 'PLN';
  const combinedTotalAmt = round2(docsTotalInAdvCurr + delsTotalPln);

  const showDocsSection = docSummaries.length > 0 || delSummaries.length === 0;
  const docsBlockHtml = showDocsSection
    ? `
      <h2 class="section-heading">${escapeHtml(nextSecTitle(isEn ? 'Linked documents' : 'Powiązane dokumenty'))}</h2>
      ${docsSectionHtml}`
    : '';

  const delegationsBlockHtml = delSummaries.length > 0
    ? `
      <h2 class="section-heading">${escapeHtml(nextSecTitle(isEn ? 'Linked delegations' : 'Powiązane delegacje'))}</h2>
      <table>
        <thead>
          <tr>
            <th>${isEn ? 'Delegation No.' : 'Nr delegacji'}</th>
            <th>${isEn ? 'Person / purpose' : 'Osoba / cel'}</th>
            <th>${isEn ? 'Submission date' : 'Data złożenia'}</th>
            <th class="num">${isEn ? 'Allocated' : 'Alokacja'}</th>
          </tr>
        </thead>
        <tbody>${delRowsHtml}</tbody>
        <tfoot>
          <tr>
            <td colspan="3" style="text-align: right;">${isEn ? 'Delegations total' : 'Suma delegacji'}</td>
            <td class="num">${escapeHtml(fmt(delsTotalPln, 'PLN'))}</td>
          </tr>
        </tfoot>
      </table>
      ${
        showCombinedTotal
          ? `<div class="combined-total">
               <span>${isEn ? 'Total settled (documents + delegations)' : 'Razem rozliczono (dokumenty + delegacje)'}:</span>
               <strong>${escapeHtml(fmt(combinedTotalAmt, advCurr))}</strong>
             </div>`
          : ''
      }`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  ${baseHref ? `<base href="${escapeHtml(baseHref)}" />` : ''}
  <title>${escapeHtml(docTitleAttr)}</title>
  <style>
${POPPINS_EMBED_FONT_FACE_CSS}
    @page {
      size: A4 portrait;
      margin: ${ESN_PDF_PAGE_MARGIN};${buildPagedFooterMarginCss(displayTitle, lang, footerMode)}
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
    .kpis-grid {
      display: flex;
      flex-wrap: wrap;
      align-items: stretch;
      gap: 8px 0;
      margin-bottom: 18px;
      padding-bottom: 12px;
      border-bottom: 1px solid #e5e5e5;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .kpi-card {
      padding: 0 18px;
      min-width: 110px;
      border-right: 1px solid #e2e2e2;
    }
    .kpi-card:first-child { padding-left: 0; }
    .kpi-card:last-child { padding-right: 0; border-right: none; }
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
    .kpi-sub {
      font-size: 9px;
      color: #525252;
      margin-top: 1px;
      font-variant-numeric: tabular-nums;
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
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0 28px;
      margin-bottom: 18px;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .meta-row {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      padding: 4.5px 0;
      border-bottom: 1px solid #e5e5e5;
      font-size: 10px;
    }
    .meta-row.full {
      grid-column: 1 / -1;
    }
    .meta-lbl {
      color: #737373;
      flex-shrink: 0;
    }
    .meta-val {
      color: #1a1a1a;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      text-align: right;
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
      padding: 5px 7px;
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
    td.num-plain {
      font-variant-numeric: tabular-nums;
    }
    td {
      padding: 5px 7px;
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
      padding: 5.5px 7px;
      border-top: 1.5px solid #262626;
      border-bottom: 1px solid #d9d9d9;
      background: #f5f5f5;
      font-weight: 700;
      color: #1a1a1a;
    }
    td.nowrap {
      white-space: nowrap;
    }
    .cell-sub {
      font-size: 9px;
      color: #525252;
      margin-top: 1px;
      line-height: 1.25;
      font-variant-numeric: tabular-nums;
    }
    .combined-total {
      display: flex;
      justify-content: flex-end;
      align-items: baseline;
      gap: 12px;
      padding: 6px 7px 14px 7px;
      font-size: 10.5px;
      color: #262626;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .combined-total strong {
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      color: #1a1a1a;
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
      <h1>${escapeHtml(displayTitle)}</h1>
      ${orgFullName ? `<div class="subtitle">${escapeHtml(orgFullName)}</div>` : ''}
      <div class="subtitle-meta">${isEn ? 'Generated' : 'Wygenerowano'}: ${escapeHtml(formatDateTimeDisplay(generatedAt))}</div>
    </div>
    ${resolvedLogoUrl ? `
    <div class="header-logo">
      <img src="${escapeHtml(resolvedLogoUrl)}" alt="Logo" class="doc-logo" />
    </div>` : ''}
  </div>

  <div class="kpis-grid">
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Paid out' : 'Wypłacono'}</div>
      <div class="kpi-val">${escapeHtml(fmt(payoutAmt, advCurr))}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Settled' : 'Rozliczono'}</div>
      <div class="kpi-val">${escapeHtml(fmt(usedAmt, advCurr))}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Balance' : 'Saldo'}</div>
      <div class="kpi-val">${escapeHtml(fmt(remainingAmt, advCurr))}</div>
      <div class="kpi-sub">${escapeHtml(balanceSubLabel)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Status' : 'Status'}</div>
      <div class="kpi-val">${escapeHtml(statusLabel)}</div>
    </div>
  </div>

  <h2 class="section-heading">${escapeHtml(sec1Heading)}</h2>
  ${metaRowsHtml}

  <h2 class="section-heading">${escapeHtml(sec2Heading)}</h2>
  ${txSectionHtml}

  ${docsBlockHtml}

  ${delegationsBlockHtml}

  <div class="rainbow-footer"></div>
${buildPrintToolbarHtml(lang, displayTitle, footerOrgName, footerMode)}
</body>
</html>`;
}

export function exportAdvanceSummaryToPdf(input: AdvancePdfSummaryInput): boolean {
  const html = buildAdvanceSummaryPdfHtml(input);
  return openPrintablePdf(html);
}
