import { AccountingDocumentType, DocumentRecord } from '@models/accounting-document.model';
import { normalizeTaxId } from '@models/nip.util';
import { normalizeSearchText } from '@models/search.util';
import { doesPartyNameMatchEnhanced } from './transaction-document-match.util';

export type DuplicateMatchReason =
  | 'KSEF'
  | 'INVOICE_NIP_AMOUNT'
  | 'INVOICE_PARTY'
  | 'PARTY_DATE_AMOUNT';

export interface InboxDuplicateMatch {
  docId: string;
  year: number;
  invoiceNumber: string;
  matchReason: DuplicateMatchReason;
  issuedOn?: string;
  grossAmount?: number;
  currency?: string;
  counterparty?: string;
}

export interface DocumentDuplicateCandidate {
  docId?: string;
  documentType?: AccountingDocumentType;
  ksefNumber?: string;
  invoiceNumber?: string;
  issuedBy?: string;
  issuedByTaxId?: string;
  issuedTo?: string;
  issuedToTaxId?: string;
  issuedOn?: string;
  grossAmount?: number | null;
  originalGrossAmount?: number | null;
}

const GENERIC_INVOICE_TOKENS = new Set([
  'paragon',
  'receipt',
  'brak',
  'none',
  'invoice',
  'faktura',
  'rachunek'
]);

function normalizeInvoiceToken(raw?: string): string {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return GENERIC_INVOICE_TOKENS.has(clean) ? '' : clean;
}

function collectFiniteAmounts(values: Array<number | null | undefined>): number[] {
  const out: number[] = [];
  for (const val of values) {
    if (val === null || val === undefined || (val as any) === '') continue;
    const num = Number(val);
    if (Number.isFinite(num)) {
      out.push(num);
    }
  }
  return out;
}

function buildDuplicateResult(d: DocumentRecord, matchReason: DuplicateMatchReason): InboxDuplicateMatch {
  return {
    docId: d.id,
    year: d.year,
    invoiceNumber: d.invoiceNumber || d.ksefNumber || d.id,
    matchReason,
    issuedOn: d.issuedOn,
    grossAmount: d.grossAmount,
    currency: d.currency || 'PLN',
    counterparty:
      d.documentType === 'REVENUE'
        ? d.issuedTo || d.issuedBy || undefined
        : d.issuedBy || undefined
  };
}

/**
 * Finds the best potential duplicate in `pool` for an inbox draft or live form candidate.
 * Matches by:
 * 1) KSeF number,
 * 2) Normalized invoice number + gross amount (respecting NIP / party name),
 * 3) Normalized invoice number + counterparty match (by NIP or enhanced party name),
 * 4) Counterparty match + exact issue date + exact non-zero gross amount (when invoice number is absent/matches).
 */
export function findRegistryDuplicateMatch(
  candidate: DocumentDuplicateCandidate | null | undefined,
  pool: DocumentRecord[]
): InboxDuplicateMatch | null {
  if (!candidate || !Array.isArray(pool) || pool.length === 0) return null;

  const isExcluded = (d: DocumentRecord) =>
    !d?.id || d.status === 'CANCELLED' || (Boolean(candidate.docId) && d.id === candidate.docId);

  const cleanKsef = String(candidate.ksefNumber || '').trim().toUpperCase();
  if (cleanKsef) {
    const ksefHit = pool.find(
      (d) => !isExcluded(d) && String(d.ksefNumber || '').trim().toUpperCase() === cleanKsef
    );
    if (ksefHit) {
      return buildDuplicateResult(ksefHit, 'KSEF');
    }
  }

  const candType = candidate.documentType;
  const candPartyName = candType === 'REVENUE'
    ? String(candidate.issuedTo || '').trim()
    : String(candidate.issuedBy || '').trim();
  const candPartyNip = normalizeTaxId(
    candType === 'REVENUE' ? candidate.issuedToTaxId || '' : candidate.issuedByTaxId || ''
  );
  const candNormName = normalizeSearchText(candPartyName);
  const normInv = normalizeInvoiceToken(candidate.invoiceNumber);
  const candAmounts = collectFiniteAmounts([candidate.grossAmount, candidate.originalGrossAmount]);
  const candNonZeroAmounts = candAmounts.filter((a) => Math.abs(a) > 0.01);
  const candIssuedOn = String(candidate.issuedOn || '').trim().substring(0, 10);

  const hasInv = normInv.length >= 3;
  const hasStrongInv = normInv.length >= 4;
  const hasAmount = candAmounts.length > 0;
  const hasNonZeroAmount = candNonZeroAmounts.length > 0;
  const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(candIssuedOn);

  const evaluateCounterparty = (d: DocumentRecord) => {
    const docPartyName =
      d.documentType === 'REVENUE'
        ? String(d.issuedTo || d.issuedBy || '').trim()
        : String(d.issuedBy || d.issuedTo || '').trim();
    const docPartyNip = normalizeTaxId(
      d.documentType === 'REVENUE' ? d.issuedToTaxId || '' : d.issuedByTaxId || ''
    );
    const docNormName = normalizeSearchText(docPartyName);

    const hasBothNips = Boolean(candPartyNip && docPartyNip);
    const nipMatches = hasBothNips && candPartyNip === docPartyNip;
    const nipConflicts = hasBothNips && candPartyNip !== docPartyNip;

    const hasBothNames = candNormName.length >= 3 && docNormName.length >= 3;
    const nameMatches = hasBothNames && doesPartyNameMatchEnhanced(candPartyName, docPartyName);
    const nameConflicts = hasBothNames && !nameMatches;

    return {
      nipMatches,
      nipConflicts,
      nameMatches,
      nameConflicts,
      strongPartyMatch: nipMatches || (!nipConflicts && nameMatches),
      noPartyConflict: !nipConflicts && !nameConflicts
    };
  };

  let fallbackPartyMatch: InboxDuplicateMatch | null = null;
  let fallbackDateAmountMatch: InboxDuplicateMatch | null = null;

  for (const d of pool) {
    if (isExcluded(d)) continue;
    if (candType && d.documentType && d.documentType !== candType) continue;

    const docInv = normalizeInvoiceToken(d.invoiceNumber);
    const docAmounts = collectFiniteAmounts([d.grossAmount, d.originalGrossAmount]);
    const party = evaluateCounterparty(d);

    const invExactMatch = hasInv && Boolean(docInv) && docInv === normInv;
    const amountMatch =
      hasAmount &&
      docAmounts.some((da) => candAmounts.some((ca) => Math.abs(da - ca) <= 0.05));

    if (invExactMatch && amountMatch && party.noPartyConflict) {
      return buildDuplicateResult(d, 'INVOICE_NIP_AMOUNT');
    }

    if (!fallbackPartyMatch && hasStrongInv && invExactMatch && party.strongPartyMatch) {
      fallbackPartyMatch = buildDuplicateResult(d, 'INVOICE_PARTY');
    }

    if (
      !fallbackDateAmountMatch &&
      hasDate &&
      hasNonZeroAmount &&
      party.strongPartyMatch &&
      (!hasInv || !docInv || docInv === normInv)
    ) {
      const docIssuedOn = String(d.issuedOn || '').trim().substring(0, 10);
      const exactNonZeroAmt = docAmounts.some((da) =>
        candNonZeroAmounts.some((ca) => Math.abs(da - ca) <= 0.01)
      );
      if (docIssuedOn === candIssuedOn && exactNonZeroAmt) {
        fallbackDateAmountMatch = buildDuplicateResult(d, 'PARTY_DATE_AMOUNT');
      }
    }
  }

  return fallbackPartyMatch || fallbackDateAmountMatch;
}
