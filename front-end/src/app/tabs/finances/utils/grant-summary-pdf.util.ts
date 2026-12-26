import { ExportPdfFooterMode } from '@models/configurations.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import {
  GrantBudgetItem,
  GrantLinkedCostSummary,
  GrantLinkedTransaction,
  computeGrantExecution,
  roundGrant2
} from '@models/grant-execution.util';
import {
  DelegationRecord,
  GrantRecord,
  SubledgerLinkedTxSummary,
  formatDelegationPurpose
} from '@models/subledgers.model';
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

export interface GrantPdfSummaryInput {
  grant: GrantRecord;
  documents?: DocumentRecord[];
  delegations?: DelegationRecord[];
  transactions?: BankTransactionRecord[];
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

function formatRate(rate: number, locale: 'pl' | 'en'): string {
  const fixed = rate.toFixed(4);
  return locale === 'en' ? fixed : fixed.replace('.', ',');
}

function formatPercent(numerator: number, denominator: number, locale: 'pl' | 'en'): string {
  if (!denominator || denominator <= 0) return '—';
  const pct = ((numerator / denominator) * 100).toFixed(1);
  return `${locale === 'en' ? pct : pct.replace('.', ',')}%`;
}

/**
 * Generates an ESN-branded printable A4 portrait HTML settlement summary for a single GrantRecord.
 * Follows the Advance PDF styling pattern, excludes internal descriptions and allocation notes,
 * summarizes formal PDF slot counts in Section 1, and renders linked cost documents & delegations
 * chronologically in Section 4 ("Powiązane dokumenty kosztów").
 */
export function buildGrantSummaryPdfHtml(input: GrantPdfSummaryInput): string {
  const {
    grant,
    documents = [],
    delegations = [],
    transactions = [],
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
  const grantCurr = (grant.currency === 'EUR' ? 'EUR' : 'PLN') as 'PLN' | 'EUR';
  const grantCode = String(grant.code || grant.id || '').trim();
  const safeFileCode = grantCode.replace(/[/\\:*?"<>|]+/g, '_');
  const displayTitle = isEn ? `Grant Settlement ${grantCode}` : `Rozliczenie grantu ${grantCode}`;
  const docTitleAttr = isEn ? `Grant Settlement ${safeFileCode}` : `Rozliczenie grantu ${safeFileCode}`;

  const fmt = (val: number | null | undefined, curr: string = grantCurr): string =>
    formatExportAmount(val, curr, numberLocale, numberFormatMode);

  // Recompute live execution whenever linkedCosts aren't hydrated or full docs/dels are supplied
  const hasHydratedCosts = Array.isArray(grant.linkedCosts) && grant.linkedCosts.length > 0;
  const computedExec =
    !hasHydratedCosts && (documents.length > 0 || delegations.length > 0)
      ? computeGrantExecution({ grant, documents, delegations })
      : null;

  const items: GrantBudgetItem[] =
    computedExec?.items?.length
      ? computedExec.items
      : Array.isArray(grant.budgetItems)
      ? grant.budgetItems
      : [];

  const linkedCosts: GrantLinkedCostSummary[] =
    hasHydratedCosts
      ? [...grant.linkedCosts!]
      : [...(computedExec?.linkedCosts || [])];

  const totalGrantPlanned = roundGrant2(
    computedExec ? computedExec.totalGrantPlanned : Number(grant.totalGrantPlanned) || 0
  );
  const totalOwnPlanned = roundGrant2(
    computedExec ? computedExec.totalOwnFundsPlanned : Number(grant.totalOwnFundsPlanned) || 0
  );
  const totalGrantExecuted = roundGrant2(
    computedExec ? computedExec.totalFromGrantExecuted : Number(grant.totalFromGrantExecuted) || 0
  );
  const totalOwnExecuted = roundGrant2(
    computedExec ? computedExec.totalOwnFundsExecuted : Number(grant.totalOwnFundsExecuted) || 0
  );
  const totalPayouts = roundGrant2(
    computedExec ? computedExec.totalReceivedPayouts : Number(grant.totalReceivedPayouts) || 0
  );
  const remainingGrantPlan = roundGrant2(totalGrantPlanned - totalGrantExecuted);

  const basisLabel =
    grant.calculationMode === 'NET'
      ? (isEn ? 'Net' : 'Netto')
      : (isEn ? 'Gross' : 'Brutto');

  const isSettled = grant.status === 'SETTLED';
  const statusLabel = isSettled ? (isEn ? 'Settled' : 'Rozliczony') : (isEn ? 'Open' : 'Otwarty');
  const settledDateIso = String(grant.settledDate || '').trim().substring(0, 10);

  const resolvedLogoUrl = logoUrl ? resolveExportAssetUrl(logoUrl) : '';
  const baseHref =
    resolvedLogoUrl && !resolvedLogoUrl.startsWith('data:') && typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/`
      : '';

  const offerCount = Array.isArray(grant.offerAttachments) ? grant.offerAttachments.length : 0;
  const contractCount = Array.isArray(grant.contractAttachments) ? grant.contractAttachments.length : 0;
  const reportCount = Array.isArray(grant.reportAttachments) ? grant.reportAttachments.length : 0;
  const formalFilesDisplay = isEn
    ? `Application (${offerCount}), Contract (${contractCount}), Report (${reportCount})`
    : `Oferta (${offerCount}), Umowa (${contractCount}), Sprawozdanie (${reportCount})`;

  const periodDisplay = `${formatDateDisplay(grant.startDate)} – ${formatDateDisplay(grant.endDate)}`;

  // Section 1: Basic details
  const metaRowsHtml = `
    <div class="meta-grid">
      <div class="meta-row full">
        <span class="meta-lbl">${isEn ? 'Grant name' : 'Nazwa grantu'}</span>
        <span class="meta-val">${escapeHtml(grant.name || '—')}</span>
      </div>
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Grant code' : 'Kod grantu'}</span>
        <span class="meta-val">${escapeHtml(grantCode || '—')}</span>
      </div>
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Grantor' : 'Grantodawca'}</span>
        <span class="meta-val">${escapeHtml(grant.grantor || '—')}</span>
      </div>
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Agreement No.' : 'Numer umowy'}</span>
        <span class="meta-val">${escapeHtml(grant.agreementNumber || '—')}</span>
      </div>
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Period' : 'Okres realizacji'}</span>
        <span class="meta-val">${escapeHtml(periodDisplay)}</span>
      </div>
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Currency / Basis' : 'Waluta / Podstawa'}</span>
        <span class="meta-val">${escapeHtml(`${grantCurr} / ${basisLabel}`)}</span>
      </div>
      ${isSettled && settledDateIso ? `
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Settlement date' : 'Data rozliczenia'}</span>
        <span class="meta-val">${escapeHtml(formatDateDisplay(settledDateIso))}</span>
      </div>` : `
      <div class="meta-row">
        <span class="meta-lbl">${isEn ? 'Status' : 'Status'}</span>
        <span class="meta-val">${escapeHtml(statusLabel)}</span>
      </div>`}
      <div class="meta-row full">
        <span class="meta-lbl">${isEn ? 'Formal documents' : 'Dokumenty formalne'}</span>
        <span class="meta-val">${escapeHtml(formalFilesDisplay)}</span>
      </div>
    </div>`;

  // Section 2: Grant bank transactions
  const txMap = new Map<string, BankTransactionRecord>();
  for (const t of transactions) {
    if (t?.id) txMap.set(t.id, t);
  }
  const summaryByTxId = new Map<string, SubledgerLinkedTxSummary>();
  for (const s of grant.payoutTxSummaries || []) {
    if (s?.id) summaryByTxId.set(s.id, s);
  }

  const payoutLinks: GrantLinkedTransaction[] = Array.isArray(grant.payoutTxLinks) ? grant.payoutTxLinks : [];
  let sumPayoutsInGrant = 0;

  const txRowsHtml = payoutLinks
    .map((link) => {
      const fullTx = link.txId ? txMap.get(link.txId) : undefined;
      const sumTx = link.txId ? summaryByTxId.get(link.txId) : undefined;
      const bookingDate = String(fullTx?.bookingDate || sumTx?.bookingDate || '').substring(0, 10);
      const operationDate = String(fullTx?.operationDate || sumTx?.operationDate || '').substring(0, 10);
      const showOpSub = Boolean(operationDate) && operationDate !== bookingDate;
      const party = fullTx?.partyName || sumTx?.partyName || grant.grantor || '—';
      const title = fullTx?.transferTitle || sumTx?.transferTitle || '—';
      const txCurr = String(fullTx?.currency || sumTx?.currency || link.txCurrency || grantCurr).toUpperCase();
      const txAmt = Number(fullTx?.amount ?? sumTx?.amount ?? link.txAmount ?? link.amount ?? 0);
      const grantAmt = roundGrant2(link.amount);
      sumPayoutsInGrant = roundGrant2(sumPayoutsInGrant + grantAmt);

      const showConversionSub = txCurr !== grantCurr || Math.abs(txAmt - grantAmt) > 0.01;
      const rateSubPart =
        link.exchangeRate && link.exchangeRate > 0
          ? ` (${isEn ? 'NBP' : 'NBP'} ${formatRate(link.exchangeRate, numberLocale)}${
              link.exchangeDate ? `, ${formatDateDisplay(link.exchangeDate)}` : ''
            })`
          : '';
      const convSubHtml = showConversionSub
        ? `<div class="cell-sub">${escapeHtml(fmt(txAmt, txCurr))}${escapeHtml(rateSubPart)}</div>`
        : '';

      return `
        <tr>
          <td class="nowrap num-plain">
            ${escapeHtml(formatDateDisplay(bookingDate || operationDate))}
            ${showOpSub ? `<div class="cell-sub">${escapeHtml(formatDateDisplay(operationDate))}</div>` : ''}
          </td>
          <td>${escapeHtml(party)}</td>
          <td>${escapeHtml(title)}</td>
          <td class="num" style="font-weight: 600;">
            ${escapeHtml(fmt(grantAmt, grantCurr))}
            ${convSubHtml}
          </td>
        </tr>`;
    })
    .join('');

  const txSectionHtml = payoutLinks.length > 0
    ? `
      <table>
        <thead>
          <tr>
            <th>${isEn ? 'Booking / op. date' : 'Data księg. / op.'}</th>
            <th>${isEn ? 'Counterparty' : 'Kontrahent'}</th>
            <th>${isEn ? 'Transfer title' : 'Tytuł przelewu'}</th>
            <th class="num">${isEn ? 'Amount' : 'Kwota'}</th>
          </tr>
        </thead>
        <tbody>${txRowsHtml}</tbody>
        <tfoot>
          <tr>
            <td colspan="3" style="text-align: right;">${isEn ? 'Total received payouts' : 'Suma otrzymanych wypłat'}</td>
            <td class="num">${escapeHtml(fmt(sumPayoutsInGrant, grantCurr))}</td>
          </tr>
        </tfoot>
      </table>`
    : `<div class="empty-line">${isEn ? 'No linked bank transactions.' : 'Brak powiązanych transakcji bankowych.'}</div>`;

  // Section 3: Grant budget items execution
  const itemById = new Map<string, GrantBudgetItem>();
  for (const bi of items) {
    if (bi?.id) itemById.set(bi.id, bi);
  }

  let itemsPlanGrantSum = 0;
  let itemsExecGrantSum = 0;
  let itemsPlanOwnSum = 0;
  let itemsExecOwnSum = 0;

  const itemRowsHtml = items
    .map((bi) => {
      const gp = roundGrant2(bi.grantPlannedAmount);
      const ge = roundGrant2(bi.fromGrantExecuted || 0);
      const grem = roundGrant2(gp - ge);
      const op = roundGrant2(bi.ownFundsPlannedAmount);
      const oe = roundGrant2(bi.ownFundsExecuted || 0);
      itemsPlanGrantSum = roundGrant2(itemsPlanGrantSum + gp);
      itemsExecGrantSum = roundGrant2(itemsExecGrantSum + ge);
      itemsPlanOwnSum = roundGrant2(itemsPlanOwnSum + op);
      itemsExecOwnSum = roundGrant2(itemsExecOwnSum + oe);

      const codePrefix = bi.code ? `<strong>${escapeHtml(bi.code)}</strong> · ` : '';
      return `
        <tr>
          <td>${codePrefix}${escapeHtml(bi.name || '—')}</td>
          <td class="num">${escapeHtml(fmt(gp, grantCurr))}</td>
          <td class="num" style="font-weight: 600;">${escapeHtml(fmt(ge, grantCurr))}</td>
          <td class="num">${escapeHtml(fmt(grem, grantCurr))}</td>
          <td class="num">${escapeHtml(fmt(op, grantCurr))}</td>
          <td class="num">${escapeHtml(fmt(oe, grantCurr))}</td>
          <td class="num">${escapeHtml(formatPercent(ge, gp, numberLocale))}</td>
        </tr>`;
    })
    .join('');

  const itemsRemSum = roundGrant2(itemsPlanGrantSum - itemsExecGrantSum);

  const itemsSectionHtml = items.length > 0
    ? `
      <table>
        <thead>
          <tr>
            <th>${isEn ? 'Budget item' : 'Pozycja budżetowa'}</th>
            <th class="num">${isEn ? 'Grant plan' : 'Plan z grantu'}</th>
            <th class="num">${isEn ? 'Grant exec.' : 'Wyk. z grantu'}</th>
            <th class="num">${isEn ? 'Remaining' : 'Pozostało'}</th>
            <th class="num">${isEn ? 'Own plan' : 'Plan własne'}</th>
            <th class="num">${isEn ? 'Own exec.' : 'Wyk. własne'}</th>
            <th class="num">%</th>
          </tr>
        </thead>
        <tbody>${itemRowsHtml}</tbody>
        <tfoot>
          <tr>
            <td>${isEn ? 'Total budget items' : 'Razem pozycje budżetowe'}</td>
            <td class="num">${escapeHtml(fmt(itemsPlanGrantSum, grantCurr))}</td>
            <td class="num">${escapeHtml(fmt(itemsExecGrantSum, grantCurr))}</td>
            <td class="num">${escapeHtml(fmt(itemsRemSum, grantCurr))}</td>
            <td class="num">${escapeHtml(fmt(itemsPlanOwnSum, grantCurr))}</td>
            <td class="num">${escapeHtml(fmt(itemsExecOwnSum, grantCurr))}</td>
            <td class="num">${escapeHtml(formatPercent(itemsExecGrantSum, itemsPlanGrantSum, numberLocale))}</td>
          </tr>
        </tfoot>
      </table>`
    : `<div class="empty-line">${isEn ? 'No budget items defined.' : 'Brak pozycji budżetowych grantu.'}</div>`;

  // Section 4: Linked cost documents (chronological unified table for docs + delegations, without notes)
  const docMap = new Map<string, DocumentRecord>();
  for (const d of documents) {
    if (d?.id) docMap.set(d.id, d);
  }
  const delMap = new Map<string, DelegationRecord>();
  for (const del of delegations) {
    if (del?.id) delMap.set(del.id, del);
  }

  const sortedCosts = [...linkedCosts].sort(
    (a, b) => String(a.date || '').localeCompare(String(b.date || '')) ||
      String(a.number || '').localeCompare(String(b.number || ''), lang, { numeric: true })
  );

  let costsFromGrantTotal = 0;
  let costsOwnTotal = 0;

  const costRowsHtml = sortedCosts
    .map((lc) => {
      const bi = itemById.get(lc.grantBudgetItemId);
      const itemLabel = bi?.code ? `${bi.code} · ${bi.name}` : (lc.grantBudgetItemName || bi?.name || lc.grantBudgetItemId);
      const srcCurr = String(lc.docCurrency || grantCurr).toUpperCase();
      const gFrom = roundGrant2(lc.grantFromGrantAmount);
      const gOwn = roundGrant2(lc.grantOwnFundsAmount);
      costsFromGrantTotal = roundGrant2(costsFromGrantTotal + gFrom);
      costsOwnTotal = roundGrant2(costsOwnTotal + gOwn);

      const isDel = lc.sourceKind === 'DELEGATION';
      const fullDoc = !isDel ? docMap.get(lc.sourceId) : undefined;
      const fullDel = isDel ? delMap.get(lc.sourceId) : undefined;

      const sourceTitle = lc.number || lc.sourceId;
      let sourceSub = isDel ? (isEn ? 'Delegation' : 'Delegacja') : (isEn ? 'Document' : 'Dokument');
      let displayDate = lc.date || '';
      let partyMain = lc.counterpartyOrPerson || '—';
      let partySub = '';

      if (!isDel && fullDoc) {
        const ksef = String(fullDoc.ksefNumber || '').trim();
        if (ksef) sourceSub = `KSeF: ${ksef}`;
        const nip = String(fullDoc.issuedByTaxId || '').trim();
        if (nip) partySub = `NIP: ${nip}`;
        if (!displayDate) displayDate = fullDoc.issuedOn || fullDoc.saleDate || '';
        if (fullDoc.issuedBy) partyMain = fullDoc.issuedBy;
      } else if (isDel && fullDel) {
        const purpose = formatDelegationPurpose(fullDel);
        if (purpose) partySub = purpose;
        displayDate =
          fullDel.payoutTxSummary?.bookingDate ||
          fullDel.settledDate ||
          fullDel.receivedDate ||
          displayDate;
        if (fullDel.recipientName) partyMain = fullDel.recipientName;
      }

      const showConvSub = srcCurr !== grantCurr;
      const rateTag =
        lc.exchangeRate && lc.exchangeRate > 0
          ? ` (NBP ${formatRate(lc.exchangeRate, numberLocale)}${
              lc.exchangeDate ? `, ${formatDateDisplay(lc.exchangeDate)}` : ''
            })`
          : '';
      const fromSubHtml = showConvSub
        ? `<div class="cell-sub">${escapeHtml(fmt(lc.docFromGrantAmount, srcCurr))}${escapeHtml(rateTag)}</div>`
        : '';
      const ownSubHtml =
        showConvSub && Math.abs(Number(lc.docOwnFundsAmount) || 0) > 0.005
          ? `<div class="cell-sub">${escapeHtml(fmt(lc.docOwnFundsAmount, srcCurr))}</div>`
          : '';

      return `
        <tr>
          <td class="nowrap num-plain">${escapeHtml(formatDateDisplay(displayDate))}</td>
          <td>
            <div style="font-weight: 600;">${escapeHtml(sourceTitle)}</div>
            <div class="cell-sub">${escapeHtml(sourceSub)}</div>
          </td>
          <td>
            <div>${escapeHtml(partyMain)}</div>
            ${partySub ? `<div class="cell-sub">${escapeHtml(partySub)}</div>` : ''}
          </td>
          <td>${escapeHtml(itemLabel)}</td>
          <td class="num" style="font-weight: 600;">
            ${escapeHtml(fmt(gFrom, grantCurr))}
            ${fromSubHtml}
          </td>
          <td class="num">
            ${escapeHtml(fmt(gOwn, grantCurr))}
            ${ownSubHtml}
          </td>
        </tr>`;
    })
    .join('');

  const costsSectionHtml = sortedCosts.length > 0
    ? `
      <table>
        <thead>
          <tr>
            <th>${isEn ? 'Date' : 'Data'}</th>
            <th>${isEn ? 'Number / Source' : 'Numer / Źródło'}</th>
            <th>${isEn ? 'Counterparty' : 'Kontrahent'}</th>
            <th>${isEn ? 'Budget item' : 'Pozycja'}</th>
            <th class="num">${isEn ? 'From grant' : 'Z grantu'}</th>
            <th class="num">${isEn ? 'Own funds' : 'Śr. własne'}</th>
          </tr>
        </thead>
        <tbody>${costRowsHtml}</tbody>
        <tfoot>
          <tr>
            <td colspan="4" style="text-align: right;">${isEn ? 'Total settled costs' : 'Razem rozliczone koszty'}</td>
            <td class="num">${escapeHtml(fmt(costsFromGrantTotal, grantCurr))}</td>
            <td class="num">${escapeHtml(fmt(costsOwnTotal, grantCurr))}</td>
          </tr>
        </tfoot>
      </table>`
    : `<div class="empty-line">${isEn ? 'No cost documents or delegations assigned.' : 'Brak powiązanych dokumentów kosztów ani delegacji.'}</div>`;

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
      padding: 0 14px;
      min-width: 105px;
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
    td.num-plain {
      font-variant-numeric: tabular-nums;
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
      <div class="kpi-lbl">${isEn ? 'Grant budget' : 'Plan z grantu'}</div>
      <div class="kpi-val">${escapeHtml(fmt(totalGrantPlanned, grantCurr))}</div>
      <div class="kpi-sub">${isEn ? 'Own plan' : 'Plan własne'}: ${escapeHtml(fmt(totalOwnPlanned, grantCurr))}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Received payouts' : 'Otrzymane wypłaty'}</div>
      <div class="kpi-val">${escapeHtml(fmt(totalPayouts, grantCurr))}</div>
      <div class="kpi-sub">${escapeHtml(formatPercent(totalPayouts, totalGrantPlanned, numberLocale))} ${isEn ? 'of plan' : 'planu'}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Grant executed' : 'Wykonanie z grantu'}</div>
      <div class="kpi-val">${escapeHtml(fmt(totalGrantExecuted, grantCurr))}</div>
      <div class="kpi-sub">${isEn ? 'Remaining' : 'Pozostało'}: ${escapeHtml(fmt(remainingGrantPlan, grantCurr))}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Own funds used' : 'Śr. własne wykon.'}</div>
      <div class="kpi-val">${escapeHtml(fmt(totalOwnExecuted, grantCurr))}</div>
      <div class="kpi-sub">${escapeHtml(formatPercent(totalOwnExecuted, totalOwnPlanned, numberLocale))} ${isEn ? 'of own plan' : 'planu własnego'}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-lbl">${isEn ? 'Status' : 'Status'}</div>
      <div class="kpi-val">${escapeHtml(statusLabel)}</div>
      <div class="kpi-sub">${isEn ? 'Basis' : 'Podstawa'}: ${escapeHtml(basisLabel)}</div>
    </div>
  </div>

  <h2 class="section-heading">1. ${escapeHtml(isEn ? 'Basic details' : 'Dane podstawowe')}</h2>
  ${metaRowsHtml}

  <h2 class="section-heading">2. ${escapeHtml(isEn ? 'Grant bank transactions' : 'Transakcje bankowe grantu')}</h2>
  ${txSectionHtml}

  <h2 class="section-heading">3. ${escapeHtml(isEn ? 'Grant budget items execution' : 'Wykonanie pozycji budżetowych grantu')}</h2>
  ${itemsSectionHtml}

  <h2 class="section-heading">4. ${escapeHtml(isEn ? 'Linked cost documents' : 'Powiązane dokumenty kosztów')}</h2>
  ${costsSectionHtml}

  <div class="rainbow-footer"></div>
${buildPrintToolbarHtml(lang, displayTitle, footerOrgName, footerMode)}
</body>
</html>`;
}

export function exportGrantSummaryToPdf(input: GrantPdfSummaryInput): boolean {
  const html = buildGrantSummaryPdfHtml(input);
  return openPrintablePdf(html);
}
