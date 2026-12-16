import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { isValidPolishNip, normalizeNip, normalizeTaxId } from '@models/nip.util';
import { normalizeSearchText } from '@models/search.util';

export type AutoMatchConfidence = 'HIGH' | 'MEDIUM' | 'LOW';

export interface TxDocMatchInput {
  txAmount: number;
  txCurrency?: string;
  txRemaining?: number;
  txExchangeRate?: number;
  txBookingDate?: string;
  txTransferTitle?: string;
  txPartyName?: string;

  docType?: string;
  docGrossAmount: number;
  docRemaining: number;
  docGroupOverpaidRefund?: number;
  docCurrency?: string;
  docExchangeRate?: number;
  docIssuedOn?: string;
  docPaymentDeadline?: string;
  docInvoiceNumber?: string;
  docKsefNumber?: string;
  docPartyName?: string;
  docTaxId?: string;
}

export interface TxDocMatchEvaluation {
  score: number;
  confidence: AutoMatchConfidence;
  isSuggested: boolean;
  matchesDirection: boolean;
  exactAmountMatch: boolean;
  partialAmountMatch: boolean;
  titleMatch: boolean;
  nipMatch: boolean;
  partyMatch: boolean;
  dateProximityMatch: boolean;
  suggestedAllocationAmount: number;
}

const LEGAL_STOP_WORDS = new Set([
  'sp', 'zoo', 'z', 'o', 'spolka', 'ograniczona', 'odpowiedzialnoscia',
  'sa', 'sc', 'sj', 'sk', 'ska', 'stowarzyszenie', 'fundacja', 'firma',
  'phu', 'fhu', 'pphu', 'ul', 'al', 'pl', 'nip', 'vat', 'faktura', 'fv',
  'ltd', 'inc', 'gmbh', 'llc'
]);

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function parseIsoDayUtc(raw?: string): number | null {
  const clean = (raw || '').trim().substring(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!m) return null;
  const ts = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Checks whether a bank transfer title contains a document or subledger identifier
 * using normalized substring matching (ignoring punctuation/diacritics for 4+ char IDs).
 */
export function doesTransferTitleMatchIdentifier(
  transferTitle: string | undefined,
  ...identifiers: (string | undefined | null)[]
): boolean {
  const rawTitle = (transferTitle || '').trim();
  if (!rawTitle) return false;

  const titleNorm = normalizeSearchText(rawTitle);
  const titleCompact = titleNorm.replace(/[^a-z0-9]/g, '');

  for (const rawId of identifiers) {
    const trimmed = (rawId || '').trim();
    if (!trimmed) continue;

    const docNorm = normalizeSearchText(trimmed);
    if (docNorm.length >= 3 && titleNorm.includes(docNorm)) {
      return true;
    }
    const docCompact = docNorm.replace(/[^a-z0-9]/g, '');
    if (docCompact.length >= 4 && titleCompact.includes(docCompact)) {
      return true;
    }
  }
  return false;
}

/**
 * Bidirectional counterparty name similarity check using the leading normalized prefix.
 */
export function doesPartyNameMatch(partyA: string | undefined, partyB: string | undefined): boolean {
  const a = normalizeSearchText(partyA || '');
  const b = normalizeSearchText(partyB || '');
  if (a.length < 3 || b.length < 3) return false;
  return a.includes(b.slice(0, 8)) || b.includes(a.slice(0, 8));
}

function tokenizePartyName(raw?: string): string[] {
  const norm = normalizeSearchText(raw || '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  if (!norm) return [];
  return norm
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !LEGAL_STOP_WORDS.has(tok));
}

/**
 * Enhanced counterparty similarity check combining prefix matching with meaningful token overlap
 * after stripping Polish/English legal suffixes.
 */
export function doesPartyNameMatchEnhanced(partyA?: string, partyB?: string): boolean {
  if (doesPartyNameMatch(partyA, partyB)) return true;

  const tokensA = tokenizePartyName(partyA);
  const tokensB = tokenizePartyName(partyB);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  const setB = new Set(tokensB);
  const shared = tokensA.filter((t) => setB.has(t));
  if (shared.length >= 2) return true;
  if (shared.length === 1 && shared[0].length >= 6 && (tokensA.length <= 2 || tokensB.length <= 2)) {
    return true;
  }
  return false;
}

/**
 * Extracts normalized 10-digit Polish NIPs from transfer titles/party descriptions,
 * supporting MPP split-payment tags (`/NIP/.../`, `/IDC/.../`), explicit `NIP ...` labels,
 * and checksum-validated standalone 10-digit numbers.
 */
export function extractTaxIdsFromText(...texts: (string | undefined | null)[]): string[] {
  const found = new Set<string>();
  const combined = texts.filter(Boolean).join(' ');
  if (!combined.trim()) return [];

  // 1. Explicit Polish MPP tags (/NIP/1234567890/ or /IDC/1234567890/)
  const mppRegex = /\/(?:NIP|IDC)\/\s*([A-Za-z0-9-]{8,15})/gi;
  let m: RegExpExecArray | null;
  while ((m = mppRegex.exec(combined)) !== null) {
    const nip = normalizeNip(m[1]);
    if (nip) found.add(nip);
  }

  // 2. Explicit "NIP ..." mentions
  const labeledRegex = /\bNIP[:\s#-]*((?:PL)?[\d\s-]{10,15})/gi;
  while ((m = labeledRegex.exec(combined)) !== null) {
    const nip = normalizeNip(m[1]);
    if (nip) found.add(nip);
  }

  // 3. Standalone 10-digit candidates verified with Polish NIP checksum to avoid false positives
  const standaloneRegex = /(?:^|[^0-9])((?:PL)?\d{3}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}|\d{10})(?:[^0-9]|$)/gi;
  while ((m = standaloneRegex.exec(combined)) !== null) {
    const nip = normalizeNip(m[1]);
    if (nip && isValidPolishNip(nip)) {
      found.add(nip);
    }
  }

  return Array.from(found);
}

export function doesTransactionMatchDocumentTaxId(
  docTaxId: string | undefined | null,
  ...txTexts: (string | undefined | null)[]
): boolean {
  const normalizedDoc = normalizeTaxId(docTaxId);
  if (!normalizedDoc) return false;
  const docNip = normalizeNip(normalizedDoc) || normalizedDoc;
  if (!/^\d{10}$/.test(docNip)) return false;

  const txNips = extractTaxIdsFromText(...txTexts);
  return txNips.includes(docNip);
}

export function getTransactionRemainingUnsettled(
  tx: Pick<BankTransactionRecord, 'amount' | 'settlements' | 'directCodeSplits' | 'directBudgetCode'>
): number {
  if (tx.directBudgetCode && (!tx.settlements || tx.settlements.length === 0) && (!tx.directCodeSplits || tx.directCodeSplits.length === 0)) {
    return 0;
  }
  const settlementsSum = (tx.settlements || []).reduce((sum, s) => sum + (Number(s.allocatedAmount) || 0), 0);
  const splitsSum = (tx.directCodeSplits || []).reduce((sum, sp) => sum + (Number(sp.amount) || 0), 0);
  return Math.max(0, round2(Math.abs(Number(tx.amount) || 0) - settlementsSum - splitsSum));
}

export function getDocumentRemainingForTx(
  doc: Partial<DocumentRecord>,
  excludeTxId?: string
): {
  remaining: number;
  effectiveGross: number;
  isAdvanceOriginDoc: boolean;
  isPartialAdvanceDoc: boolean;
  isDelegationOriginDoc: boolean;
  isSubledgerOriginDoc: boolean;
  hasGroup: boolean;
  groupOverpaidRefund: number;
} {
  const isRevenue = doc.documentType === 'REVENUE';
  const isAdvanceOriginDoc = doc.paymentOrigin === 'ADVANCE' && Boolean(doc.linkedAdvanceId || doc.advanceId);
  const isDelegationOriginDoc = doc.paymentOrigin === 'DELEGATION' && Boolean(doc.linkedDelegationId || doc.delegationId);
  const isSubledgerOriginDoc = isAdvanceOriginDoc || isDelegationOriginDoc;

  const expectedDir = isRevenue ? 'INFLOW' : 'OUTFLOW';
  const paidByOtherTxs = (doc.linkedTransactions || [])
    .filter((lt) => !excludeTxId || lt.txId !== excludeTxId)
    .reduce((sum, lt) => {
      const amt = Number(lt.amount) || 0;
      return lt.txDirection && lt.txDirection !== expectedDir ? sum - amt : sum + amt;
    }, 0);
  const paidByThisTx = excludeTxId
    ? (doc.linkedTransactions || [])
        .filter((lt) => lt.txId === excludeTxId)
        .reduce((sum, lt) => {
          const amt = Number(lt.amount) || 0;
          return lt.txDirection && lt.txDirection !== expectedDir ? sum - amt : sum + amt;
        }, 0)
    : 0;

  const rawGross = Number(doc.grossAmount) || 0;
  const hasGroup = Boolean(doc.correctionGroupId) && (doc.correctionGroupMembers?.length || 0) > 1;
  const effectiveGross =
    hasGroup && doc.groupTargetGrossAmount !== undefined
      ? Number(doc.groupTargetGrossAmount) || 0
      : rawGross;
  const compensated = Number(doc.compensatedAmount) || 0;
  const remainingAfterComp = Math.max(0, round2(rawGross - compensated));
  const rawAdvanceAmount = Number(doc.linkedAdvanceAmount) || 0;
  const advPaid = isAdvanceOriginDoc
    ? rawAdvanceAmount > 0
      ? compensated > 0
        ? Math.min(rawAdvanceAmount, remainingAfterComp)
        : round2(rawAdvanceAmount)
      : compensated > 0
      ? remainingAfterComp
      : rawGross
    : 0;
  const isPartialAdvanceDoc =
    isAdvanceOriginDoc && advPaid > 0 && advPaid < remainingAfterComp - 0.01;
  const groupNetPaid =
    hasGroup && doc.groupNetPaidAmount !== undefined ? Number(doc.groupNetPaidAmount) || 0 : undefined;

  const groupOverpaidRefund =
    hasGroup && groupNetPaid !== undefined && groupNetPaid > effectiveGross + 0.01
      ? round2(groupNetPaid - effectiveGross)
      : 0;

  let remaining = 0;
  if (effectiveGross < -0.005) {
    remaining = Math.max(0, round2(Math.abs(effectiveGross) - Math.abs(paidByOtherTxs)));
  } else if (rawGross < -0.005 && groupOverpaidRefund > 0.01) {
    remaining = groupOverpaidRefund;
  } else if (isPartialAdvanceDoc) {
    if (hasGroup && groupNetPaid !== undefined) {
      remaining = Math.max(0, round2(effectiveGross - (groupNetPaid - paidByThisTx)));
    } else {
      remaining = Math.max(0, round2(effectiveGross - paidByOtherTxs - advPaid - compensated));
    }
  } else if (isSubledgerOriginDoc) {
    remaining = Math.max(0, round2(effectiveGross));
  } else if (hasGroup && groupNetPaid !== undefined) {
    remaining = Math.max(0, round2(effectiveGross - (groupNetPaid - paidByThisTx)));
  } else {
    remaining = Math.max(0, round2(effectiveGross - paidByOtherTxs - compensated));
  }

  return {
    remaining,
    effectiveGross,
    isAdvanceOriginDoc,
    isPartialAdvanceDoc,
    isDelegationOriginDoc,
    isSubledgerOriginDoc,
    hasGroup,
    groupOverpaidRefund
  };
}

export function doesDocumentMatchTransactionDirection(
  docType: string | undefined,
  docGrossAmount: number,
  txAmount: number,
  groupOverpaidRefund: number = 0
): boolean {
  const isOutflow = txAmount < 0;
  const isRevenue = docType === 'REVENUE';
  if (docGrossAmount < -0.005 || groupOverpaidRefund > 0.01) {
    return isOutflow ? isRevenue : !isRevenue;
  }
  return isOutflow ? !isRevenue : isRevenue;
}

/**
 * Scores how well a bank transaction and an accounting document match each other
 * across direction, amount (including cross-currency EUR/PLN), invoice/KSeF number
 * in transfer title, counterparty NIP, counterparty name, and date proximity.
 */
export function scoreTransactionDocumentMatch(input: TxDocMatchInput): TxDocMatchEvaluation {
  const txCurr = (input.txCurrency || 'PLN').toUpperCase();
  const docCurr = (input.docCurrency || 'PLN').toUpperCase();
  const txAbs = round2(Math.abs(Number(input.txAmount) || 0));
  const txRem = round2(input.txRemaining !== undefined ? Math.max(0, Number(input.txRemaining) || 0) : txAbs);
  const docRem = round2(Math.max(0, Number(input.docRemaining) || 0));

  const matchesDirection = doesDocumentMatchTransactionDirection(
    input.docType,
    Number(input.docGrossAmount) || 0,
    Number(input.txAmount) || 0,
    Number(input.docGroupOverpaidRefund) || 0
  );

  const titleMatch = doesTransferTitleMatchIdentifier(
    input.txTransferTitle,
    input.docInvoiceNumber,
    input.docKsefNumber
  );
  const nipMatch = doesTransactionMatchDocumentTaxId(
    input.docTaxId,
    input.txTransferTitle,
    input.txPartyName
  );
  const partyMatch = doesPartyNameMatchEnhanced(input.txPartyName, input.docPartyName);

  // Convert doc remaining to tx currency if cross-currency with a known EUR/PLN rate
  let docRemInTxCurr = docRem;
  let exactAmountMatch = false;
  let partialAmountMatch = false;

  if (matchesDirection && txRem > 0.01 && docRem > 0.01) {
    if (txCurr === docCurr) {
      exactAmountMatch =
        Math.abs(txRem - docRem) <= 0.01 ||
        (txAbs > 0 && Math.abs(txAbs - docRem) <= 0.01);
      partialAmountMatch = !exactAmountMatch;
    } else {
      const rate = Number(input.docExchangeRate) || Number(input.txExchangeRate) || 0;
      if (rate > 0) {
        if (docCurr === 'EUR' && txCurr === 'PLN') {
          docRemInTxCurr = round2(docRem * rate);
        } else if (docCurr === 'PLN' && txCurr === 'EUR') {
          docRemInTxCurr = round2(docRem / rate);
        }
        exactAmountMatch = Math.abs(txRem - docRemInTxCurr) <= 0.50;
        partialAmountMatch = !exactAmountMatch && docRemInTxCurr > 0.01;
      } else {
        docRemInTxCurr = txRem;
      }
    }
  }

  let dateProximityMatch = false;
  const txDay = parseIsoDayUtc(input.txBookingDate);
  const issuedDay = parseIsoDayUtc(input.docIssuedOn);
  const deadlineDay = parseIsoDayUtc(input.docPaymentDeadline);
  const MS_PER_DAY = 86_400_000;
  if (txDay !== null) {
    if (issuedDay !== null) {
      const diffDays = (txDay - issuedDay) / MS_PER_DAY;
      if (diffDays >= -7 && diffDays <= 45) {
        dateProximityMatch = true;
      }
    }
    if (!dateProximityMatch && deadlineDay !== null) {
      const deadlineDiff = Math.abs((txDay - deadlineDay) / MS_PER_DAY);
      if (deadlineDiff <= 14) {
        dateProximityMatch = true;
      }
    }
  }

  let score = 0;
  if (matchesDirection && txRem > 0.01 && docRem > 0.01) {
    if (titleMatch) score += 45;
    if (exactAmountMatch) score += 40;
    if (nipMatch) score += 25;
    if (partyMatch) score += 20;
    if (partialAmountMatch && (titleMatch || nipMatch || partyMatch)) score += 10;
    if (dateProximityMatch) score += 5;
  }

  const hasStrongSignal = titleMatch || exactAmountMatch || (nipMatch && partyMatch);
  const confidence: AutoMatchConfidence =
    score >= 75 ? 'HIGH' : score >= 45 && hasStrongSignal ? 'MEDIUM' : 'LOW';
  const isSuggested = confidence === 'HIGH' || confidence === 'MEDIUM';

  const suggestedAllocationAmount =
    txCurr === docCurr
      ? round2(Math.min(txRem, docRem || txRem))
      : round2(Math.min(txRem, docRemInTxCurr || txRem));

  return {
    score,
    confidence,
    isSuggested,
    matchesDirection,
    exactAmountMatch,
    partialAmountMatch,
    titleMatch,
    nipMatch,
    partyMatch,
    dateProximityMatch,
    suggestedAllocationAmount
  };
}

export interface TxPairMatchInput {
  txAmount: number;
  txCurrency?: string;
  txRemaining?: number;
  txExchangeRate?: number;
  txBookingDate?: string;
  txTransferTitle?: string;
  txPartyName?: string;
  txPartyAccount?: string;

  otherAmount: number;
  otherCurrency?: string;
  otherRemaining: number;
  otherExchangeRate?: number;
  otherBookingDate?: string;
  otherTransferTitle?: string;
  otherPartyName?: string;
  otherPartyAccount?: string;
}

export interface TxPairMatchEvaluation {
  score: number;
  confidence: AutoMatchConfidence;
  isSuggested: boolean;
  matchesDirection: boolean;
  exactAmountMatch: boolean;
  ibanMatch: boolean;
  partyMatch: boolean;
  keywordMatch: boolean;
  dateProximityMatch: boolean;
  suggestedAllocationAmount: number;
}

const TX_PAIR_KEYWORDS = [
  'zwrot',
  'odeslan',
  'omylk',
  'pomylk',
  'bledn',
  'korekta',
  'refund',
  'return',
  'reimburs',
  'reversal',
  'chargeback',
  'przelew wlasny',
  'wlasny',
  'przewalutowan'
];

function normalizeBankAccountForMatch(raw?: string): string {
  const clean = (raw || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (clean.length < 12) return '';
  return clean.replace(/^PL(?=\d{26}$)/, '');
}

/**
 * Scores how likely two opposite-direction bank transactions are to form a compensating pair
 * (e.g. mistaken transfer & refund, deposit return, or own-account/FX transfer).
 */
export function scoreOppositeTransactionMatch(input: TxPairMatchInput): TxPairMatchEvaluation {
  const txSigned = Number(input.txAmount) || 0;
  const otherSigned = Number(input.otherAmount) || 0;
  const matchesDirection = (txSigned > 0 && otherSigned < 0) || (txSigned < 0 && otherSigned > 0);

  const txAbs = round2(Math.abs(txSigned));
  const txRem = round2(
    input.txRemaining !== undefined && input.txRemaining !== null ? Number(input.txRemaining) : txAbs
  );
  const otherRem = round2(Math.max(0, Number(input.otherRemaining) || 0));
  const txCurr = (input.txCurrency || 'PLN').toUpperCase();
  const otherCurr = (input.otherCurrency || 'PLN').toUpperCase();

  const acctA = normalizeBankAccountForMatch(input.txPartyAccount);
  const acctB = normalizeBankAccountForMatch(input.otherPartyAccount);
  const ibanMatch = Boolean(acctA && acctB && acctA === acctB);
  const partyMatch = ibanMatch || doesPartyNameMatchEnhanced(input.txPartyName, input.otherPartyName);

  const combinedTitles = normalizeSearchText(`${input.txTransferTitle || ''} ${input.otherTransferTitle || ''}`);
  const keywordMatch = TX_PAIR_KEYWORDS.some((kw) => combinedTitles.includes(kw));

  let otherRemInTxCurr = otherRem;
  let exactAmountMatch = false;
  if (matchesDirection && txRem > 0.01 && otherRem > 0.01) {
    if (txCurr === otherCurr) {
      exactAmountMatch =
        Math.abs(txRem - otherRem) <= 0.01 ||
        (txAbs > 0 && Math.abs(txAbs - otherRem) <= 0.01);
    } else {
      const rate = Number(input.otherExchangeRate) || Number(input.txExchangeRate) || 0;
      if (rate > 0) {
        if (otherCurr === 'EUR' && txCurr === 'PLN') {
          otherRemInTxCurr = round2(otherRem * rate);
        } else if (otherCurr === 'PLN' && txCurr === 'EUR') {
          otherRemInTxCurr = round2(otherRem / rate);
        }
        const fxTolerance = Math.max(1.0, round2(txRem * 0.02));
        exactAmountMatch = Math.abs(txRem - otherRemInTxCurr) <= fxTolerance;
      } else {
        otherRemInTxCurr = txRem;
      }
    }
  }

  const txDay = parseIsoDayUtc(input.txBookingDate);
  const otherDay = parseIsoDayUtc(input.otherBookingDate);
  const MS_PER_DAY = 86_400_000;
  const dateDiffDays = txDay !== null && otherDay !== null ? Math.abs((txDay - otherDay) / MS_PER_DAY) : null;
  const dateProximityMatch = dateDiffDays !== null && dateDiffDays <= 14;

  let score = 0;
  if (matchesDirection && txRem > 0.01 && otherRem > 0.01) {
    if (exactAmountMatch) score += txCurr === otherCurr ? 45 : 35;
    if (ibanMatch) score += 35;
    else if (partyMatch) score += 25;
    if (dateDiffDays !== null) {
      if (dateDiffDays <= 7) score += 20;
      else if (dateDiffDays <= 30) score += 10;
    }
    if (keywordMatch) score += 15;
  }

  const isSuggested =
    matchesDirection &&
    txRem > 0.01 &&
    otherRem > 0.01 &&
    exactAmountMatch &&
    (partyMatch || keywordMatch || dateProximityMatch);

  const confidence: AutoMatchConfidence =
    score >= 80 ? 'HIGH' : isSuggested || score >= 60 ? 'MEDIUM' : 'LOW';

  const suggestedAllocationAmount =
    txCurr === otherCurr
      ? round2(Math.min(txRem, otherRem || txRem))
      : round2(Math.min(txRem, otherRemInTxCurr || txRem));

  return {
    score,
    confidence,
    isSuggested,
    matchesDirection,
    exactAmountMatch,
    ibanMatch,
    partyMatch,
    keywordMatch,
    dateProximityMatch,
    suggestedAllocationAmount
  };
}
