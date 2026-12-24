import { Resource } from 'idea-toolbox';
import {
  ALLOCATION_NET_GROSS_DIFF_THRESHOLD,
  AMOUNT_TOLERANCE,
  ZERO_AMOUNT_TOLERANCE
} from './configurations.model';
import { Currency } from './financial-request.model';
import { normalizeTaxId } from './nip.util';
import {
  GrantCostAllocation,
  normalizeGrantCostAllocations
} from './grant-execution.util';
import { matchesSearch, normalizeSearchText } from './search.util';
import { matchesAmountRange } from './amount-filter.util';

export const NBP_TABLE_A_OTHER_CURRENCIES = [
  'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'CZK', 'DKK', 'GBP', 'HKD',
  'HUF', 'IDR', 'ILS', 'INR', 'ISK', 'JPY', 'KRW', 'MXN', 'MYR', 'NOK',
  'NZD', 'PHP', 'RON', 'SEK', 'SGD', 'THB', 'TRY', 'UAH', 'USD', 'XDR', 'ZAR'
] as const;

export type LinkedCodeType = 'BUDGET_CODE' | 'MEETING_CODE' | 'SECTION_CODE' | 'OUT_OF_BUDGET_CODE';

export interface DocumentCodeAllocation {
  id: string;
  linkedCodeType: LinkedCodeType;
  /** Linked code string (e.g. 'card', 'NA1', 'sAGH', 'VAT') */
  linkedCode: string;
  code?: string;
  allocatedGrossAmount: number;
  allocatedVatAmount: number;
  allocatedNetAmount: number;
  amount?: number;
  description?: string;
}

export type AccountingDocumentType = 'COST' | 'REVENUE' | 'COMMISSION';
export type DocumentPaymentOrigin = 'TRANSACTIONS' | 'ADVANCE' | 'DELEGATION';
export type DocumentRecordStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY' | 'DRAFT' | 'APPROVED' | 'SETTLED' | 'CANCELLED';
export type DocumentSource = 'MANUAL' | 'KSEF' | 'REQUEST';
export type EvaluatedDocumentStatus = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'DISCREPANCY';
export type DocumentRelationRole = 'CORRECTION_OF' | 'CORRECTED_BY' | 'REFERENCE';

export interface DocumentRelationItem {
  relationId: string;
  role: DocumentRelationRole;
  targetDocId: string;
  targetInvoiceNumber?: string;
  targetKsefNumber?: string;
  targetYear?: number;
  targetIssuedOn?: string;
  targetGrossAmount?: number;
  affectsPayableBalance: boolean;
  notes?: string;
}

export interface CorrectionGroupMemberSummary {
  docId: string;
  invoiceNumber: string;
  ksefNumber?: string;
  issuedOn?: string;
  year?: number;
  grossAmount: number;
  currency: string;
  role: 'ROOT' | 'CORRECTION';
  documentType: AccountingDocumentType;
}

export interface DocumentCompensationLink {
  compensationId: string;
  compensationNumber?: string;
  compensationDate?: string;
  amount: number;
  counterpartyDocNumbers?: string[];
  counterpartyDocIds?: string[];
}

export interface DocumentReconciliationSummary {
  status: EvaluatedDocumentStatus;
  paymentDiscrepancy: boolean;
  allocationDiscrepancy: boolean;
  missingAllocationOnSettledPayment: boolean;
  paidAmount: number;
  grossAmount: number;
  effectiveGrossAmount: number;
  paymentDelta: number;
  targetAllocationTotal: number;
  allocatedTotal: number;
  allocationDelta: number;
  isGroupSettled: boolean;
  compensatedAmount: number;
}

export function round2(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100;
}

export function isDocumentUsingGrossMode(doc: Partial<DocumentRecord>, isGlobalGrossMode: boolean): boolean {
  // Non-deductible VAT is treated as a real cost even when global execution uses NET amounts.
  return Boolean(isGlobalGrossMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false));
}

export function resolveCodeAllocationAmount(
  totalGross: number,
  totalNet: number,
  allAllocs: Array<{ allocatedGrossAmount?: number; amount?: number; allocatedNetAmount?: number }>,
  alloc: { allocatedGrossAmount?: number; amount?: number; allocatedNetAmount?: number } | null | undefined,
  useGross: boolean
): number {
  const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
  if (useGross) {
    return round2(gross);
  }
  const docGross = Number(totalGross) || 0;
  const docNet = Number(totalNet) || 0;
  const net = Number(alloc?.allocatedNetAmount);
  const totalAllocNet = (allAllocs || []).reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
  const totalAllocGross = (allAllocs || []).reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
  // Historical records sometimes copied gross amounts into allocatedNetAmount; rescale from net/gross ratio when detected.
  const looksLikeLegacyGrossCopy =
    Math.abs(docGross) > 0 &&
    Math.abs(docGross - docNet) > ALLOCATION_NET_GROSS_DIFF_THRESHOLD &&
    Math.abs(totalAllocNet - totalAllocGross) <= ALLOCATION_NET_GROSS_DIFF_THRESHOLD &&
    Math.abs(totalAllocNet) > 0;
  if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net !== 0 || docNet === 0)) {
    return round2(net);
  }
  if (Math.abs(docGross) > 0 && Math.abs(gross) > 0) {
    return round2((gross / docGross) * docNet);
  }
  return 0;
}

export function getDocumentAllocationDisplayAmount(
  doc: Partial<DocumentRecord>,
  alloc: Partial<DocumentCodeAllocation>,
  isGlobalGrossMode: boolean
): number {
  return resolveCodeAllocationAmount(
    Number(doc.grossAmount) || 0,
    Number(doc.netAmount) || 0,
    doc.codeAllocations || [],
    alloc,
    isDocumentUsingGrossMode(doc, isGlobalGrossMode)
  );
}

/**
 * Signed bank cash coverage for a document.
 * For COST/COMMISSION docs: OUTFLOW payments increase covered amount (+), INFLOW refunds reduce it (-).
 * For REVENUE docs: INFLOW receipts increase covered amount (+), OUTFLOW refunds reduce it (-).
 */
export function getSignedDocumentCashPaid(
  docType: AccountingDocumentType | undefined,
  linkedTransactions: DocumentLinkedTransaction[] | undefined
): number {
  const isRevenue = docType === 'REVENUE';
  const expectedDir = isRevenue ? 'INFLOW' : 'OUTFLOW';
  let sum = 0;
  for (const lt of linkedTransactions || []) {
    const amt = Number(lt?.amount) || 0;
    if (!amt) continue;
    if (lt?.txDirection && lt.txDirection !== expectedDir) {
      sum -= amt;
    } else {
      sum += amt;
    }
  }
  return round2(sum);
}

/**
 * Evaluates payment coverage and budget-code allocation consistency for a document.
 * When a document belongs to a correction group, payment status is assessed against the
 * combined group payable (`groupTargetGrossAmount` vs `groupNetPaidAmount`) using 0.01 PLN tolerance.
 */
export function evaluateDocumentReconciliation(
  doc: Partial<DocumentRecord>,
  isGlobalGrossMode: boolean
): DocumentReconciliationSummary {
  const grossAmount = round2(Number(doc.grossAmount) || 0);
  const netAmount = round2(Number(doc.netAmount) || 0);
  const compensatedAmount = round2(Number(doc.compensatedAmount) || 0);

  const isAdvance = doc.paymentOrigin === 'ADVANCE' && Boolean(doc.linkedAdvanceId || doc.advanceId);
  const isDelegation = doc.paymentOrigin === 'DELEGATION' && Boolean(doc.linkedDelegationId || doc.delegationId);

  const hasCorrectionGroup =
    Boolean(doc.correctionGroupId) && (doc.correctionGroupMembers?.length || 0) > 1;
  const effectiveGrossAmount =
    hasCorrectionGroup && doc.groupTargetGrossAmount !== undefined
      ? round2(Number(doc.groupTargetGrossAmount) || 0)
      : grossAmount;
  const fallbackPaidAmount = round2(
    getSignedDocumentCashPaid(doc.documentType, doc.linkedTransactions) +
      computeDocumentAdvancePaid(doc, compensatedAmount) +
      (isDelegation ? Math.max(0, round2(grossAmount - compensatedAmount)) : 0) +
      compensatedAmount
  );
  const paidAmount =
    hasCorrectionGroup && doc.groupNetPaidAmount !== undefined
      ? round2(Number(doc.groupNetPaidAmount) || 0)
      : doc.paidAmount !== undefined && doc.paidAmount !== null && !isNaN(Number(doc.paidAmount))
      ? round2(Number(doc.paidAmount) || 0)
      : fallbackPaidAmount;
  const paymentDelta = round2(effectiveGrossAmount - paidAmount);

  let paymentDiscrepancy = false;
  let isPaymentMatched = false;
  let isPaymentPartial = false;

  if (isDelegation) {
    isPaymentMatched = Math.abs(grossAmount) > 0;
  } else if (Math.abs(effectiveGrossAmount) <= ZERO_AMOUNT_TOLERANCE) {
    paymentDiscrepancy = Math.abs(paidAmount) > AMOUNT_TOLERANCE;
    isPaymentMatched = !paymentDiscrepancy;
  } else if (effectiveGrossAmount > 0) {
    paymentDiscrepancy = paidAmount > effectiveGrossAmount + AMOUNT_TOLERANCE;
    isPaymentMatched = Math.abs(paymentDelta) <= AMOUNT_TOLERANCE;
    isPaymentPartial = paidAmount > ZERO_AMOUNT_TOLERANCE && paidAmount < effectiveGrossAmount - AMOUNT_TOLERANCE;
  } else {
    // Negative net payable (e.g. standalone credit note waiting for counterparty refund)
    paymentDiscrepancy = paidAmount < effectiveGrossAmount - AMOUNT_TOLERANCE;
    isPaymentMatched = Math.abs(paymentDelta) <= AMOUNT_TOLERANCE;
    isPaymentPartial = paidAmount < -ZERO_AMOUNT_TOLERANCE && paidAmount > effectiveGrossAmount + AMOUNT_TOLERANCE;
  }

  const allocs = Array.isArray(doc.codeAllocations) ? doc.codeAllocations : [];
  const hasAllocations = allocs.length > 0;
  const targetAllocationTotal = isDocumentUsingGrossMode(doc, isGlobalGrossMode) ? grossAmount : netAmount;
  const allocatedTotal = hasAllocations
    ? round2(allocs.reduce((sum, a) => sum + getDocumentAllocationDisplayAmount(doc, a, isGlobalGrossMode), 0))
    : 0;
  const allocationDelta = round2(targetAllocationTotal - allocatedTotal);
  const allocationDiscrepancy = hasAllocations && Math.abs(allocationDelta) > AMOUNT_TOLERANCE;
  const missingAllocationOnSettledPayment =
    !isDelegation && isPaymentMatched && !hasAllocations && Math.abs(targetAllocationTotal) > AMOUNT_TOLERANCE;

  let status: EvaluatedDocumentStatus;
  if (paymentDiscrepancy || allocationDiscrepancy || missingAllocationOnSettledPayment) {
    status = 'DISCREPANCY';
  } else if (isPaymentMatched) {
    status = 'PAID';
  } else if (isPaymentPartial) {
    status = 'PARTIALLY_PAID';
  } else {
    status = 'UNPAID';
  }

  return {
    status,
    paymentDiscrepancy,
    allocationDiscrepancy,
    missingAllocationOnSettledPayment,
    paidAmount,
    grossAmount,
    effectiveGrossAmount,
    paymentDelta,
    targetAllocationTotal,
    allocatedTotal,
    allocationDelta,
    isGroupSettled: hasCorrectionGroup,
    compensatedAmount
  };
}

/**
 * Computes the effective portion of a document covered by an advance,
 * supporting partial advance splits alongside bank transactions and compensations.
 */
export function computeDocumentAdvancePaid(
  doc: Partial<DocumentRecord>,
  compensatedAmount?: number
): number {
  const isAdvanceOrigin =
    doc.paymentOrigin === 'ADVANCE' && Boolean(doc.linkedAdvanceId || doc.advanceId);
  if (!isAdvanceOrigin) return 0;
  const grossAmount = round2(Number(doc.grossAmount) || 0);
  const comp =
    compensatedAmount !== undefined
      ? round2(compensatedAmount)
      : round2((doc.linkedCompensations || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0));
  const remainingAfterComp = Math.max(0, round2(grossAmount - comp));
  const rawAdvanceAmount = Number(doc.linkedAdvanceAmount) || 0;
  if (rawAdvanceAmount > 0) {
    return comp > 0 ? Math.min(rawAdvanceAmount, remainingAfterComp) : round2(rawAdvanceAmount);
  }
  return comp > 0 ? remainingAfterComp : grossAmount;
}

export interface DocumentPaymentSummary {
  compensatedAmount: number;
  paidAmount: number;
  effectiveGrossAmount: number;
  correctionAdjustmentAmount: number;
  isPaid: boolean;
  status: DocumentRecordStatus;
}

/**
 * Computes compensated/paid totals, correction adjustments, and payment status from a document's
 * linked cash transactions, sub-ledger settlements, and correction group state.
 */
export function computeDocumentPaymentSummary(
  doc: Partial<DocumentRecord>,
  options?: { preservedPaidAmount?: number; preserveApproved?: boolean }
): DocumentPaymentSummary {
  const grossAmount = Number(doc.grossAmount) || 0;
  const compensatedAmount = round2(
    (doc.linkedCompensations || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0)
  );
  const txPaidSum = getSignedDocumentCashPaid(doc.documentType, doc.linkedTransactions);
  const isAdvanceOrigin =
    doc.paymentOrigin === 'ADVANCE' && Boolean(doc.linkedAdvanceId || doc.advanceId);
  const isDelegationOrigin =
    doc.paymentOrigin === 'DELEGATION' && Boolean(doc.linkedDelegationId || doc.delegationId);
  const remainingAfterComp = Math.max(0, round2(grossAmount - compensatedAmount));
  const advancePaid = computeDocumentAdvancePaid(doc, compensatedAmount);
  const delegationPaid = isDelegationOrigin
    ? compensatedAmount > 0
      ? remainingAfterComp
      : grossAmount
    : 0;
  const computedPaidAmount = round2(txPaidSum + advancePaid + delegationPaid + compensatedAmount);
  const paidAmount =
    options?.preservedPaidAmount !== undefined ? options.preservedPaidAmount : computedPaidAmount;

  const hasGroup = Boolean(doc.correctionGroupId) && (doc.correctionGroupMembers?.length || 0) > 1;
  const effectiveGrossAmount =
    hasGroup && doc.groupTargetGrossAmount !== undefined
      ? Number(doc.groupTargetGrossAmount) || 0
      : grossAmount;
  const effectivePaid =
    hasGroup && doc.groupNetPaidAmount !== undefined
      ? Number(doc.groupNetPaidAmount) || 0
      : paidAmount;
  const correctionAdjustmentAmount = hasGroup ? round2(effectiveGrossAmount - grossAmount) : 0;

  const paidMatchesTarget = Math.abs(effectivePaid - effectiveGrossAmount) <= AMOUNT_TOLERANCE;
  const isOverpaid =
    !isDelegationOrigin &&
    ((effectiveGrossAmount > 0 && effectivePaid > effectiveGrossAmount + AMOUNT_TOLERANCE) ||
      (effectiveGrossAmount < 0 && effectivePaid < effectiveGrossAmount - AMOUNT_TOLERANCE) ||
      (Math.abs(effectiveGrossAmount) <= ZERO_AMOUNT_TOLERANCE && Math.abs(effectivePaid) > AMOUNT_TOLERANCE));
  const isDelegationSettled = isDelegationOrigin && Math.abs(grossAmount) > 0;
  const isZeroSettled =
    !isDelegationOrigin &&
    Math.abs(effectiveGrossAmount) <= ZERO_AMOUNT_TOLERANCE &&
    Math.abs(effectivePaid) <= AMOUNT_TOLERANCE;

  const hasSettlementEvidence =
    (doc.linkedTransactions || []).length > 0 ||
    compensatedAmount > 0 ||
    hasGroup ||
    (isAdvanceOrigin && Math.abs(advancePaid) > ZERO_AMOUNT_TOLERANCE);
  const isPaid =
    (Math.abs(effectiveGrossAmount) > 0 && paidMatchesTarget && hasSettlementEvidence) ||
    isZeroSettled ||
    isDelegationSettled;

  let status: DocumentRecordStatus;
  if (
    doc.status === 'CANCELLED' ||
    doc.status === 'DRAFT' ||
    (options?.preserveApproved && doc.status === 'APPROVED')
  ) {
    status = doc.status;
  } else if (isOverpaid) {
    status = 'DISCREPANCY';
  } else if (isPaid) {
    status = 'PAID';
  } else if (
    (effectiveGrossAmount > 0 && effectivePaid > ZERO_AMOUNT_TOLERANCE) ||
    (effectiveGrossAmount < 0 && effectivePaid < -ZERO_AMOUNT_TOLERANCE)
  ) {
    status = 'PARTIALLY_PAID';
  } else {
    status = 'UNPAID';
  }

  return {
    compensatedAmount,
    paidAmount,
    effectiveGrossAmount,
    correctionAdjustmentAmount,
    isPaid,
    status
  };
}

/**
 * Returns true when an active document still requires budget/sub-budget/section coding.
 */
export function isDocumentNeedingCoding(doc: Partial<DocumentRecord>): boolean {
  if (!doc || doc.status === 'CANCELLED' || doc.status === 'DRAFT') return false;
  const isDelegationOrigin =
    doc.paymentOrigin === 'DELEGATION' && Boolean(doc.linkedDelegationId || doc.delegationId);
  return (!doc.codeAllocations || doc.codeAllocations.length === 0) && !isDelegationOrigin;
}

/**
 * Returns true when an active unpaid/partially-paid document has a paymentDeadline strictly before `todayIso`.
 */
export function isDocumentOverdue(
  doc: Partial<DocumentRecord>,
  isGlobalGrossMode: boolean,
  todayIso: string
): boolean {
  if (!doc || doc.status === 'CANCELLED' || doc.status === 'DRAFT') return false;
  const status = evaluateDocumentReconciliation(doc, isGlobalGrossMode).status;
  if (status !== 'UNPAID' && status !== 'PARTIALLY_PAID') return false;
  const deadline = (doc.paymentDeadline || '').trim().substring(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(deadline) && deadline < todayIso;
}

export interface DocumentFilterParams {
  type?: string;
  status?: string;
  extra?: string;
  currency?: string;
  flaggedOnly?: boolean;
  dateFrom?: string;
  dateTo?: string;
  amountFrom?: string | number;
  amountTo?: string | number;
  search?: string;
  isGrossMode?: boolean;
  todayIso?: string;
}

/**
 * Pure filter predicate used by both paginated document endpoints and exports.
 */
export function filterDocumentRecords(records: DocumentRecord[], params: DocumentFilterParams): DocumentRecord[] {
  const typeFilter = String(params.type || 'ALL').toUpperCase();
  const statusFilter = String(params.status || 'ALL').toUpperCase();
  const extraFilter = String(params.extra || 'ALL').toUpperCase();
  const currencyFilter = String(params.currency || 'ALL').toUpperCase();
  const dateFrom = String(params.dateFrom || '').trim().substring(0, 10);
  const dateTo = String(params.dateTo || '').trim().substring(0, 10);
  const isGross = Boolean(params.isGrossMode);
  const getDocStatus = (d: DocumentRecord) => evaluateDocumentReconciliation(d, isGross).status;

  let list = records;
  if (typeFilter === 'COST') {
    list = list.filter((d) => (d.documentType || 'COST') === 'COST');
  } else if (typeFilter === 'REVENUE') {
    list = list.filter((d) => d.documentType === 'REVENUE');
  }

  if (currencyFilter !== 'ALL') {
    list = list.filter((d) => (d.currency || 'PLN').toUpperCase() === currencyFilter);
  }

  if (params.flaggedOnly) {
    list = list.filter((d) => Boolean(d.isFlagged));
  }

  if (statusFilter === 'PAID') {
    list = list.filter((d) => getDocStatus(d) === 'PAID');
  } else if (statusFilter === 'PARTIALLY_PAID') {
    list = list.filter((d) => getDocStatus(d) === 'PARTIALLY_PAID');
  } else if (statusFilter === 'DISCREPANCY') {
    list = list.filter((d) => getDocStatus(d) === 'DISCREPANCY');
  } else if (statusFilter === 'UNPAID') {
    list = list.filter((d) => getDocStatus(d) === 'UNPAID');
  } else if (statusFilter === 'UNPAID_WITH_DEADLINE') {
    list = list.filter((d) => {
      const st = getDocStatus(d);
      return (st === 'UNPAID' || st === 'PARTIALLY_PAID') && Boolean((d.paymentDeadline || '').trim());
    });
  } else if (statusFilter === 'OVERDUE') {
    const todayIso = params.todayIso || new Date().toISOString().substring(0, 10);
    list = list.filter((d) => isDocumentOverdue(d, isGross, todayIso));
  }

  if (extraFilter === 'NEEDS_CODING') {
    list = list.filter((d) => isDocumentNeedingCoding(d));
  } else if (extraFilter === 'KSEF') {
    list = list.filter((d) => d.source === 'KSEF' || Boolean(d.ksefNumber));
  } else if (extraFilter === 'MANUAL') {
    list = list.filter((d) => d.source !== 'KSEF' && !d.ksefNumber);
  }

  if (dateFrom) {
    list = list.filter((d) => {
      const docDate = (d.issuedOn || d.saleDate || '').substring(0, 10);
      return Boolean(docDate) && docDate >= dateFrom;
    });
  }

  if (dateTo) {
    list = list.filter((d) => {
      const docDate = (d.issuedOn || d.saleDate || '').substring(0, 10);
      return Boolean(docDate) && docDate <= dateTo;
    });
  }

  if (params.amountFrom !== undefined || params.amountTo !== undefined) {
    list = list.filter((d) => {
      const displayedGross = d.originalCurrency
        ? (d.originalGrossAmount ?? d.grossAmount)
        : d.grossAmount;
      return matchesAmountRange(displayedGross, params.amountFrom, params.amountTo);
    });
  }

  const normalizedSearch = normalizeSearchText(params.search || '');
  if (!normalizedSearch) return list;

  return list.filter(
    (d) =>
      matchesSearch(d.invoiceNumber, normalizedSearch) ||
      matchesSearch(d.ksefNumber, normalizedSearch) ||
      matchesSearch(d.issuedBy, normalizedSearch) ||
      matchesSearch(d.issuedByTaxId, normalizedSearch) ||
      matchesSearch(d.issuedTo, normalizedSearch) ||
      matchesSearch(d.issuedToTaxId, normalizedSearch) ||
      matchesSearch(d.notes, normalizedSearch) ||
      matchesSearch(d.workingNotes, normalizedSearch) ||
      d.codeAllocations?.some(
        (a) =>
          matchesSearch(a.code || a.linkedCode, normalizedSearch) ||
          matchesSearch(a.description, normalizedSearch)
      )
  );
}

export interface DocumentThirdParty {
  name?: string;
  taxId?: string;
  role?: string;
}

export interface DocumentLinkedTransaction {
  txId: string;
  amount: number;
  txDirection?: 'INFLOW' | 'OUTFLOW';
  date?: string;
  transferTitle?: string;
  counterparty?: string;
}

export interface DocumentOcrBoundingBox {
  left: number;   // 0..1 normalized
  top: number;    // 0..1 normalized
  width: number;  // 0..1
  height: number; // 0..1
}

export type DocumentOcrTokenKind = 'LINE' | 'WORD';
export type DocumentOcrSource = 'PDF_TEXT' | 'TEXTRACT';

export interface DocumentOcrToken {
  page: number;   // 1-based
  text: string;
  kind: DocumentOcrTokenKind;
  bbox: DocumentOcrBoundingBox;
  confidence?: number;
}

export interface DocumentOcrResult {
  source: DocumentOcrSource;
  fileId?: string;
  s3Key?: string;
  ocrS3Key?: string;
  fromCache?: boolean;
  inProgress?: boolean;
  jobId?: string;
  pageCount: number;
  tokens: DocumentOcrToken[];
  generatedAt: string;
}

export interface DocumentAttachmentItem {
  fileId?: string;
  fileName?: string;
  name?: string;
  fileSize?: number;
  contentType?: string;
  s3Key?: string;
  url?: string;
  uploadedAt?: string;
  ocrS3Key?: string;
  ocrUrl?: string;
}

export type DocumentSettlementChargeKind = 'CHARGE' | 'DEDUCTION';

export interface DocumentSettlementChargeItem {
  id: string;
  kind: DocumentSettlementChargeKind;
  amount: number;
  reason: string;
  source: 'KSEF' | 'MANUAL';
}

/**
 * Removes empty GSI key attributes before writing raw document items to DynamoDB
 * (`idea-aws` uses `convertEmptyValues: true`, which converts `""` to `NULL` and fails GSI type checks).
 */
export function sanitizeDocumentRecordForDynamo<T extends Record<string, any>>(doc: T): T {
  if (doc && typeof doc === 'object') {
    const record = doc as Record<string, any>;
    const kn = String(record.ksefNumber ?? '').trim();
    if (!kn) {
      delete record.ksefNumber;
    } else {
      record.ksefNumber = kn;
    }
  }
  return doc;
}

export class DocumentRecord extends Resource {
  id: string;
  year: number;
  documentType: AccountingDocumentType;
  invoiceNumber: string;
  ksefNumber?: string;
  issuedBy: string;
  issuedByTaxId?: string;
  issuedTo?: string;
  issuedToTaxId?: string;
  thirdParties?: DocumentThirdParty[];
  source?: DocumentSource;
  ksefSyncedAt?: string;
  ksefInvoiceType?: string;
  ksefXmlS3Key?: string;
  ksefCorrectedInvoiceNumbers?: string[];
  ksefCorrectedKsefNumbers?: string[];
  ksefSettlementChecked?: boolean;
  sellerBankAccount?: string;
  issuedOn: string; // ISO Date YYYY-MM-DD
  saleDate: string; // ISO Date YYYY-MM-DD
  paymentDeadline?: string;
  paidOn?: string;

  currency: Currency;
  originalCurrency?: string;
  originalGrossAmount?: number;
  originalVatAmount?: number;
  originalNetAmount?: number;
  exchangeRate?: number;
  exchangeDate?: string;
  grossAmount: number;
  vatAmount: number;
  netAmount: number;
  invoiceSubtotalGrossAmount?: number;
  additionalChargesAmount: number;
  settlementCharges: DocumentSettlementChargeItem[];
  isVatDeductible?: boolean;

  paymentOrigin: DocumentPaymentOrigin;
  /** Linked advance record ID if settled from an advance */
  advanceId?: string;
  linkedAdvanceId?: string;
  linkedAdvanceAmount?: number;
  /** Linked delegation record ID if settled from a delegation */
  delegationId?: string;
  linkedDelegationId?: string;

  /** Multi-transaction allocations for partial/installment payments */
  linkedTransactions: DocumentLinkedTransaction[];
  paidAmount: number;
  isPaid: boolean;

  /** Correction chains / informational references & mutual compensations */
  documentRelations: DocumentRelationItem[];
  correctionGroupId?: string;
  correctionGroupMembers?: CorrectionGroupMemberSummary[];
  groupTargetGrossAmount?: number;
  groupNetPaidAmount?: number;
  correctionAdjustmentAmount?: number;
  effectiveGrossAmount?: number;
  linkedCompensations: DocumentCompensationLink[];
  compensatedAmount: number;

  /** Multi-code splits across budget lines, meetings, and sections */
  codeAllocations: DocumentCodeAllocation[];
  /** Parallel grant allocations (cost documents can be split differently across multiple grants) */
  grantAllocations?: GrantCostAllocation[];
  /** Twin NBP EUR/PLN rate for PLN->EUR conversion when allocating to EUR grants */
  grantEurExchangeRate?: number;
  grantEurExchangeDate?: string;
  manualGrantEurExchangeRate?: boolean;
  attachments: DocumentAttachmentItem[];
  status: DocumentRecordStatus;

  /** Document / invoice line details */
  notes?: string;
  /** Separate working remarks / notes displayed in the table column */
  workingNotes?: string;
  /** Operational flag marker for items needing follow-up or review */
  isFlagged?: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.documentType = this.clean(x.documentType, String, 'COST') as AccountingDocumentType;
    this.invoiceNumber = this.clean(x.invoiceNumber, String, '');
    const ksefNumber = this.clean(x.ksefNumber, String, '').trim();
    this.ksefNumber = ksefNumber || undefined;
    this.issuedBy = this.clean(x.issuedBy, String, '');
    this.issuedByTaxId = normalizeTaxId(this.clean(x.issuedByTaxId, String, ''));
    this.issuedTo = this.clean(x.issuedTo, String, '');
    this.issuedToTaxId = normalizeTaxId(this.clean(x.issuedToTaxId, String, ''));
    this.thirdParties = Array.isArray(x.thirdParties)
      ? x.thirdParties
          .filter((tp: any) => tp && typeof tp === 'object')
          .map((tp: any) => ({
            name: this.clean(tp.name, String, ''),
            taxId: normalizeTaxId(this.clean(tp.taxId, String, '')),
            role: this.clean(tp.role, String, '')
          }))
      : [];
    const src = this.clean(x.source, String, 'MANUAL');
    this.source = (['MANUAL', 'KSEF', 'REQUEST'].includes(src) ? src : 'MANUAL') as DocumentSource;
    this.ksefSyncedAt = this.clean(x.ksefSyncedAt, String, '');
    this.ksefInvoiceType = this.clean(x.ksefInvoiceType, String, '');
    this.ksefXmlS3Key = this.clean(x.ksefXmlS3Key, String, '');
    this.ksefCorrectedInvoiceNumbers = Array.isArray(x.ksefCorrectedInvoiceNumbers)
      ? Array.from(new Set(x.ksefCorrectedInvoiceNumbers.map((v: any) => String(v || '').trim()).filter(Boolean)))
      : [];
    this.ksefCorrectedKsefNumbers = Array.isArray(x.ksefCorrectedKsefNumbers)
      ? Array.from(new Set(x.ksefCorrectedKsefNumbers.map((v: any) => String(v || '').trim()).filter(Boolean)))
      : [];
    this.ksefSettlementChecked = Boolean(x.ksefSettlementChecked);
    this.sellerBankAccount = this.clean(x.sellerBankAccount, String, '');
    const issuedOn = this.clean(x.issuedOn, String, '').trim();
    this.issuedOn = issuedOn || new Date().toISOString().substring(0, 10);
    this.saleDate = this.clean(x.saleDate, String, this.issuedOn);
    this.paymentDeadline = this.clean(x.paymentDeadline, String, '');
    this.paidOn = this.clean(x.paidOn, String, '');

    this.currency = (this.clean(x.currency, String, 'PLN') === 'EUR' ? 'EUR' : 'PLN') as Currency;
    const origCur = this.clean(x.originalCurrency, String, '').toUpperCase().trim();
    this.originalCurrency = origCur && origCur !== 'PLN' && origCur !== 'EUR' ? origCur : '';
    const hasForeignRateContext = this.currency === 'EUR' || Boolean(this.originalCurrency);
    if (hasForeignRateContext) {
      const rate = this.clean(x.exchangeRate, Number, 0);
      const rateDate = this.clean(x.exchangeDate, String, '').substring(0, 10);
      this.exchangeRate = rate > 0 ? rate : undefined;
      this.exchangeDate = rateDate || undefined;
    } else {
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
    }
    this.grossAmount = this.clean(x.grossAmount, Number, 0);
    this.vatAmount = this.clean(x.vatAmount, Number, 0);
    this.netAmount = this.clean(x.netAmount, Number, Math.round((this.grossAmount - this.vatAmount) * 100) / 100);
    this.settlementCharges = Array.isArray(x.settlementCharges)
      ? x.settlementCharges
          .filter((sc: any) => sc && typeof sc === 'object')
          .map((sc: any, idx: number) => {
            const rawAmt = round2(this.clean(sc.amount, Number, 0));
            // Backward compatibility: legacy DEDUCTION items stored positive magnitude
            const signedAmt = sc.kind === 'DEDUCTION' && rawAmt > 0 ? -rawAmt : rawAmt;
            return {
              id: this.clean(sc.id, String, `sc_${idx + 1}`),
              kind: (signedAmt < 0 ? 'DEDUCTION' : 'CHARGE') as DocumentSettlementChargeKind,
              amount: signedAmt,
              reason: this.clean(sc.reason, String, ''),
              source: (sc.source === 'KSEF' ? 'KSEF' : 'MANUAL') as 'KSEF' | 'MANUAL'
            };
          })
          .filter((sc: DocumentSettlementChargeItem) => Math.abs(sc.amount) > 0)
      : [];
    const computedAdditionalCharges = round2(
      this.settlementCharges.reduce((sum, sc) => sum + (Number(sc.amount) || 0), 0)
    );
    this.additionalChargesAmount = Array.isArray(x.settlementCharges)
      ? computedAdditionalCharges
      : round2(this.clean(x.additionalChargesAmount, Number, 0));
    this.invoiceSubtotalGrossAmount =
      x.invoiceSubtotalGrossAmount !== undefined && x.invoiceSubtotalGrossAmount !== null
        ? round2(this.clean(x.invoiceSubtotalGrossAmount, Number, 0))
        : this.additionalChargesAmount !== 0
        ? round2(this.grossAmount - this.additionalChargesAmount)
        : undefined;
    if (this.originalCurrency) {
      const origGross = this.clean(
        x.originalGrossAmount !== undefined ? x.originalGrossAmount : x.originalAmount,
        Number,
        0
      );
      const origVat = this.clean(
        x.originalVatAmount !== undefined ? x.originalVatAmount : 0,
        Number,
        0
      );
      this.originalGrossAmount = origGross;
      this.originalVatAmount = origVat;
      this.originalNetAmount = this.clean(
        x.originalNetAmount,
        Number,
        Math.round((origGross - origVat) * 100) / 100
      );
    } else {
      this.originalGrossAmount = undefined;
      this.originalVatAmount = undefined;
      this.originalNetAmount = undefined;
    }
    this.isVatDeductible = x.isVatDeductible !== false;

    this.paymentOrigin = this.clean(x.paymentOrigin, String, 'TRANSACTIONS') as DocumentPaymentOrigin;
    this.advanceId = this.clean(x.advanceId || x.linkedAdvanceId, String, '');
    this.linkedAdvanceId = this.advanceId;
    this.linkedAdvanceAmount = this.clean(x.linkedAdvanceAmount, Number, 0);
    this.delegationId = this.clean(x.delegationId || x.linkedDelegationId, String, '');
    this.linkedDelegationId = this.delegationId;
    if (this.paymentOrigin !== 'ADVANCE') {
      this.advanceId = '';
      this.linkedAdvanceId = '';
      this.linkedAdvanceAmount = 0;
    }
    if (this.paymentOrigin !== 'DELEGATION') {
      this.delegationId = '';
      this.linkedDelegationId = '';
    }

    this.linkedTransactions = Array.isArray(x.linkedTransactions)
      ? x.linkedTransactions.map((lt: any) => ({
          txId: this.clean(lt.txId, String),
          amount: this.clean(lt.amount, Number, 0),
          ...(lt.txDirection === 'INFLOW' || lt.txDirection === 'OUTFLOW' ? { txDirection: lt.txDirection } : {}),
          date: this.clean(lt.date, String, ''),
          transferTitle: this.clean(lt.transferTitle, String, ''),
          counterparty: this.clean(lt.counterparty, String, '')
        }))
      : [];

    this.documentRelations = Array.isArray(x.documentRelations)
      ? x.documentRelations
          .filter((r: any) => r && r.targetDocId)
          .map((r: any, idx: number) => ({
            relationId: this.clean(r.relationId, String, `rel_${idx + 1}`),
            role: (['CORRECTION_OF', 'CORRECTED_BY', 'REFERENCE'].includes(r.role)
              ? r.role
              : 'REFERENCE') as DocumentRelationRole,
            targetDocId: this.clean(r.targetDocId, String, '').trim(),
            targetInvoiceNumber: this.clean(r.targetInvoiceNumber, String, ''),
            targetKsefNumber: this.clean(r.targetKsefNumber, String, ''),
            ...(r.targetYear !== undefined ? { targetYear: this.clean(r.targetYear, Number, 0) } : {}),
            targetIssuedOn: this.clean(r.targetIssuedOn, String, ''),
            ...(r.targetGrossAmount !== undefined
              ? { targetGrossAmount: this.clean(r.targetGrossAmount, Number, 0) }
              : {}),
            affectsPayableBalance:
              r.role === 'REFERENCE'
                ? false
                : r.affectsPayableBalance !== undefined
                ? Boolean(r.affectsPayableBalance)
                : true,
            notes: this.clean(r.notes, String, '')
          }))
      : [];

    this.correctionGroupId = this.clean(x.correctionGroupId, String, '');
    this.correctionGroupMembers = Array.isArray(x.correctionGroupMembers)
      ? x.correctionGroupMembers
          .filter((m: any) => m && m.docId)
          .map((m: any) => ({
            docId: this.clean(m.docId, String, ''),
            invoiceNumber: this.clean(m.invoiceNumber, String, ''),
            ksefNumber: this.clean(m.ksefNumber, String, ''),
            issuedOn: this.clean(m.issuedOn, String, ''),
            ...(m.year !== undefined ? { year: this.clean(m.year, Number, 0) } : {}),
            grossAmount: this.clean(m.grossAmount, Number, 0),
            currency: this.clean(m.currency, String, 'PLN'),
            role: (m.role === 'ROOT' ? 'ROOT' : 'CORRECTION') as 'ROOT' | 'CORRECTION',
            documentType: (m.documentType || this.documentType) as AccountingDocumentType
          }))
      : [];
    this.groupTargetGrossAmount =
      x.groupTargetGrossAmount !== undefined ? this.clean(x.groupTargetGrossAmount, Number, 0) : undefined;
    this.groupNetPaidAmount =
      x.groupNetPaidAmount !== undefined ? this.clean(x.groupNetPaidAmount, Number, 0) : undefined;

    this.linkedCompensations = Array.isArray(x.linkedCompensations)
      ? x.linkedCompensations
          .filter((c: any) => c && c.compensationId)
          .map((c: any) => ({
            compensationId: this.clean(c.compensationId, String, ''),
            compensationNumber: this.clean(c.compensationNumber, String, ''),
            compensationDate: this.clean(c.compensationDate, String, ''),
            amount: this.clean(c.amount, Number, 0),
            counterpartyDocNumbers: Array.isArray(c.counterpartyDocNumbers) ? c.counterpartyDocNumbers : [],
            counterpartyDocIds: Array.isArray(c.counterpartyDocIds) ? c.counterpartyDocIds : []
          }))
      : [];
    const preservedPaidAmount =
      x && typeof x === 'object' && x.paidAmount !== undefined && x.paidAmount !== null && !isNaN(Number(x.paidAmount))
        ? this.clean(x.paidAmount, Number, 0)
        : undefined;
    const paymentState = computeDocumentPaymentSummary(
      {
        documentType: this.documentType,
        grossAmount: this.grossAmount,
        linkedTransactions: this.linkedTransactions,
        linkedCompensations: this.linkedCompensations,
        paymentOrigin: this.paymentOrigin,
        linkedAdvanceId: this.linkedAdvanceId,
        advanceId: this.advanceId,
        linkedAdvanceAmount: this.linkedAdvanceAmount,
        linkedDelegationId: this.linkedDelegationId,
        delegationId: this.delegationId,
        correctionGroupId: this.correctionGroupId,
        correctionGroupMembers: this.correctionGroupMembers,
        groupTargetGrossAmount: this.groupTargetGrossAmount,
        groupNetPaidAmount: this.groupNetPaidAmount,
        status: x.status
      },
      {
        preservedPaidAmount,
        preserveApproved: true
      }
    );
    this.compensatedAmount = paymentState.compensatedAmount;
    this.paidAmount = paymentState.paidAmount;
    this.effectiveGrossAmount = paymentState.effectiveGrossAmount;
    this.correctionAdjustmentAmount = paymentState.correctionAdjustmentAmount;
    this.isPaid = paymentState.isPaid;
    this.status = paymentState.status;

    this.codeAllocations = Array.isArray(x.codeAllocations)
      ? x.codeAllocations.map((ca: any, idx: number) => {
          const lCode = this.clean(ca.linkedCode || ca.code, String, '').trim();
          return {
            id: this.clean(ca.id, String, `alloc_${idx + 1}`),
            linkedCodeType: (ca.linkedCodeType === 'MEETING_CODE'
              ? 'MEETING_CODE'
              : ca.linkedCodeType === 'SECTION_CODE'
              ? 'SECTION_CODE'
              : ca.linkedCodeType === 'OUT_OF_BUDGET_CODE'
              ? 'OUT_OF_BUDGET_CODE'
              : 'BUDGET_CODE') as LinkedCodeType,
            linkedCode: lCode,
            code: lCode,
            allocatedGrossAmount: this.clean(ca.allocatedGrossAmount || ca.amount, Number, 0),
            allocatedVatAmount: this.clean(ca.allocatedVatAmount, Number, 0),
            allocatedNetAmount: this.clean(ca.allocatedNetAmount, Number, 0),
            amount: this.clean(ca.allocatedGrossAmount || ca.amount, Number, 0),
            description: this.clean(ca.description, String, '')
          };
        })
      : [];

    this.grantAllocations = normalizeGrantCostAllocations(x.grantAllocations);
    const grantRate = Number(x.grantEurExchangeRate);
    const grantRateDate = this.clean(x.grantEurExchangeDate, String, '').trim().substring(0, 10);
    if (Number.isFinite(grantRate) && grantRate > 0) {
      this.grantEurExchangeRate = grantRate;
      this.grantEurExchangeDate = grantRateDate || undefined;
    } else {
      this.grantEurExchangeRate = undefined;
      this.grantEurExchangeDate = undefined;
    }
    this.manualGrantEurExchangeRate = Boolean(x.manualGrantEurExchangeRate);

    this.attachments = Array.isArray(x.attachments)
      ? x.attachments.map((att: any) => {
          const fName = this.clean(att.fileName || att.name, String, 'attachment.pdf');
          const ocrS3Key = this.clean(att.ocrS3Key, String, '') || undefined;
          const ocrUrl = this.clean(att.ocrUrl, String, '') || undefined;
          return {
            fileId: this.clean(att.fileId, String, `file_${Date.now()}`),
            fileName: fName,
            name: fName,
            fileSize: this.clean(att.fileSize, Number, 0),
            contentType: this.clean(att.contentType, String, 'application/pdf'),
            s3Key: this.clean(att.s3Key, String, ''),
            url: this.clean(att.url, String, ''),
            uploadedAt: this.clean(att.uploadedAt, String, new Date().toISOString()),
            ...(ocrS3Key ? { ocrS3Key } : {}),
            ...(ocrUrl ? { ocrUrl } : {})
          };
        })
      : [];

    this.notes = this.clean(x.notes, String, '');
    this.workingNotes = this.clean(x.workingNotes, String, '');
    this.isFlagged = Boolean(x.isFlagged);
    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
    this.createdBy = this.clean(x.createdBy, String, '');
    this.updatedBy = this.clean(x.updatedBy, String, '');
  }

  /**
   * Validates required document fields.
   */
  validate(): string[] {
    const errors = super.validate();
    if (!String(this.invoiceNumber || '').trim()) {
      errors.push('invoiceNumber is required.');
    }
    if (!String(this.issuedOn || '').trim()) {
      errors.push('issuedOn is required.');
    }
    if (!Number.isFinite(Number(this.grossAmount))) {
      errors.push('grossAmount must be a finite number.');
    }
    return errors;
  }

  /**
   * Validates multi-code allocation sums against document totals
   */
  validateAllocations(): string[] {
    const errors: string[] = [];
    if (!this.codeAllocations || this.codeAllocations.length === 0) {
      errors.push('Document must have at least one code allocation.');
      return errors;
    }

    const totalAllocatedGross = this.codeAllocations.reduce((acc, a) => acc + (Number(a.allocatedGrossAmount) || 0), 0);
    const totalAllocatedNet = this.codeAllocations.reduce((acc, a) => acc + (Number(a.allocatedNetAmount) || 0), 0);

    const grossDiff = Math.abs(totalAllocatedGross - this.grossAmount);
    const netDiff = Math.abs(totalAllocatedNet - this.netAmount);

    if (grossDiff > 0.05) {
      errors.push(
        `Sum of allocated gross amounts (${totalAllocatedGross.toFixed(2)}) must equal document gross amount (${this.grossAmount.toFixed(2)}).`
      );
    }

    if (netDiff > 0.05) {
      errors.push(
        `Sum of allocated net amounts (${totalAllocatedNet.toFixed(2)}) must equal document net amount (${this.netAmount.toFixed(2)}).`
      );
    }

    for (const alloc of this.codeAllocations) {
      if (!alloc.linkedCode) {
        errors.push('Each allocation must specify a linked code.');
      }
    }

    return errors;
  }
}
