export type GrantCalculationMode = 'GROSS' | 'NET';
export type GrantStatus = 'OPEN' | 'SETTLED';
export type GrantCurrency = 'PLN' | 'EUR';

export interface GrantBudgetItem {
  id: string;
  code?: string;
  name: string;
  description?: string;
  grantPlannedAmount: number;
  ownFundsPlannedAmount: number;
  // Computed execution fields (populated dynamically)
  fromGrantExecuted?: number;
  ownFundsExecuted?: number;
  totalExecuted?: number;
  remainingGrantPlanned?: number;
}

export interface GrantLinkedTransaction {
  txId: string;
  amount: number; // Amount recognized in grant's native currency
  txAmount?: number; // Original amount in transaction currency (signed)
  txCurrency?: GrantCurrency;
  exchangeRate?: number; // EUR/PLN rate resolved strictly before tx bookingDate
  exchangeDate?: string;
  manualExchangeRate?: boolean;
  note?: string;
}

export interface GrantCostAllocation {
  id: string;
  grantId: string;
  grantCode?: string;
  grantName?: string;
  grantCurrency?: GrantCurrency;
  grantCalculationMode?: GrantCalculationMode;
  grantBudgetItemId: string;
  grantBudgetItemName?: string;
  docCurrency: string;
  docFromGrantAmount: number;
  docOwnFundsAmount: number;
  exchangeRate?: number;
  exchangeDate?: string;
  grantFromGrantAmount: number;
  grantOwnFundsAmount: number;
  notes?: string;
}

export interface GrantLinkedCostSummary {
  sourceKind: 'DOCUMENT' | 'DELEGATION';
  sourceId: string;
  year: number;
  date: string;
  number: string;
  counterpartyOrPerson: string;
  grantBudgetItemId: string;
  grantBudgetItemName?: string;
  docCurrency: string;
  baseAmount: number;
  docFromGrantAmount: number;
  docOwnFundsAmount: number;
  exchangeRate?: number;
  exchangeDate?: string;
  grantFromGrantAmount: number;
  grantOwnFundsAmount: number;
  notes?: string;
}

export interface GrantExecutionResult {
  items: GrantBudgetItem[];
  totalGrantPlanned: number;
  totalOwnFundsPlanned: number;
  totalFromGrantExecuted: number;
  totalOwnFundsExecuted: number;
  totalReceivedPayouts: number;
  linkedDocumentsCount: number;
  linkedDelegationsCount: number;
  linkedCosts: GrantLinkedCostSummary[];
}

export interface GrantValidationError {
  code:
    | 'INVALID_ALLOCATION'
    | 'REVENUE_NOT_ALLOWED'
    | 'PER_GRANT_EXCEEDED'
    | 'CROSS_GRANT_EXCEEDED'
    | 'SIGN_MISMATCH';
  grantId?: string;
  message: string;
}

export function roundGrant2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function extractIsoYearFromDate(raw?: string | null): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(\d{4})-\d{2}-\d{2}/.exec(raw.trim());
  return m ? Number(m[1]) : undefined;
}

export function normalizeGrantCostAllocations(raw: any[]): GrantCostAllocation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object' && String(item.grantId || '').trim())
    .map((item, idx) => {
      const calcMode: GrantCalculationMode =
        String(item.grantCalculationMode || '').toUpperCase() === 'NET' ? 'NET' : 'GROSS';
      const grantCurr: GrantCurrency =
        String(item.grantCurrency || '').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
      const docCurr = String(item.docCurrency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
      const rateNum = Number(item.exchangeRate);
      return {
        id: String(item.id || `ga_${idx + 1}`).trim(),
        grantId: String(item.grantId || '').trim(),
        grantCode: String(item.grantCode || '').trim() || undefined,
        grantName: String(item.grantName || '').trim() || undefined,
        grantCurrency: item.grantCurrency ? grantCurr : undefined,
        grantCalculationMode: item.grantCalculationMode ? calcMode : undefined,
        grantBudgetItemId: String(item.grantBudgetItemId || '').trim(),
        grantBudgetItemName: String(item.grantBudgetItemName || '').trim() || undefined,
        docCurrency: docCurr,
        docFromGrantAmount: roundGrant2(Number(item.docFromGrantAmount ?? item.fromGrantAmount) || 0),
        docOwnFundsAmount: roundGrant2(Number(item.docOwnFundsAmount ?? item.ownFundsAmount) || 0),
        exchangeRate: Number.isFinite(rateNum) && rateNum > 0 ? rateNum : undefined,
        exchangeDate: String(item.exchangeDate || '').trim().substring(0, 10) || undefined,
        grantFromGrantAmount: roundGrant2(Number(item.grantFromGrantAmount) || 0),
        grantOwnFundsAmount: roundGrant2(Number(item.grantOwnFundsAmount) || 0),
        notes: String(item.notes || '').trim() || undefined
      };
    });
}

/**
 * Returns the allocatable base amount of an accounting document in `doc.currency` (`PLN` or `EUR`)
 * according to the grant's `calculationMode` (`GROSS` vs `NET`). Revenue docs cannot be allocated.
 */
export function resolveGrantDocumentBaseAmount(
  doc: {
    documentType?: string;
    grossAmount?: number;
    netAmount?: number;
  } | null | undefined,
  calculationMode: GrantCalculationMode = 'GROSS'
): number {
  if (!doc || doc.documentType === 'REVENUE') return 0;
  return calculationMode === 'NET'
    ? roundGrant2(Number(doc.netAmount) || 0)
    : roundGrant2(Number(doc.grossAmount) || 0);
}

/**
 * Returns the allocatable base amount of a delegation (costs + diems, always in PLN).
 */
export function resolveDelegationGrantBaseAmount(
  del: {
    costsAmount?: number | null;
    ticketsAmount?: number | null;
    otherExpensesAmount?: number | null;
    travelCost?: number | null;
    diemAmount?: number | null;
  } | null | undefined
): number {
  if (!del) return 0;
  const costs =
    del.costsAmount !== undefined && del.costsAmount !== null
      ? Number(del.costsAmount) || 0
      : (Number(del.ticketsAmount ?? del.travelCost) || 0) + (Number(del.otherExpensesAmount) || 0);
  const diems = Number(del.diemAmount) || 0;
  return roundGrant2(costs + diems);
}

/**
 * Priority for resolving a delegation's NBP payout date:
 * 1. Linked bank payout transaction booking/operation date
 * 2. Settled date (`settledDate`)
 * 3. Received date / end date (`receivedDate` / `endDate`)
 */
export function resolveDelegationPayoutBaseDate(
  del: {
    settledDate?: string;
    receivedDate?: string;
    endDate?: string;
    payoutTxSummary?: { bookingDate?: string };
  } | null | undefined,
  payoutTx?: { bookingDate?: string; operationDate?: string } | null
): string {
  const candidates = [
    payoutTx?.bookingDate,
    payoutTx?.operationDate,
    del?.payoutTxSummary?.bookingDate,
    del?.settledDate,
    del?.receivedDate,
    del?.endDate
  ];
  for (const c of candidates) {
    const clean = String(c || '').trim().substring(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  }
  return '';
}

export function computeGrantConvertedAmounts(params: {
  docCurrency: string;
  docFromGrantAmount: number;
  docOwnFundsAmount: number;
  grantCurrency: GrantCurrency;
  docEurExchangeRate?: number;
  docEurExchangeDate?: string;
  grantEurExchangeRate?: number;
  grantEurExchangeDate?: string;
}): {
  grantFromGrantAmount: number;
  grantOwnFundsAmount: number;
  exchangeRate?: number;
  exchangeDate?: string;
} {
  const docCurr = String(params.docCurrency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  const grantCurr: GrantCurrency = params.grantCurrency === 'EUR' ? 'EUR' : 'PLN';
  const docGrant = roundGrant2(params.docFromGrantAmount);
  const docOwn = roundGrant2(params.docOwnFundsAmount);

  if (docCurr === grantCurr) {
    return {
      grantFromGrantAmount: docGrant,
      grantOwnFundsAmount: docOwn,
      exchangeRate: undefined,
      exchangeDate: undefined
    };
  }

  if (docCurr === 'EUR' && grantCurr === 'PLN') {
    const rate = Number(params.docEurExchangeRate);
    if (Number.isFinite(rate) && rate > 0) {
      return {
        grantFromGrantAmount: roundGrant2(docGrant * rate),
        grantOwnFundsAmount: roundGrant2(docOwn * rate),
        exchangeRate: rate,
        exchangeDate: params.docEurExchangeDate || undefined
      };
    }
    return {
      grantFromGrantAmount: 0,
      grantOwnFundsAmount: 0,
      exchangeRate: undefined,
      exchangeDate: params.docEurExchangeDate || undefined
    };
  }

  // docCurr === 'PLN' && grantCurr === 'EUR' (twin PLN -> EUR mechanism)
  const rate = Number(params.grantEurExchangeRate);
  if (Number.isFinite(rate) && rate > 0) {
    return {
      grantFromGrantAmount: roundGrant2(docGrant / rate),
      grantOwnFundsAmount: roundGrant2(docOwn / rate),
      exchangeRate: rate,
      exchangeDate: params.grantEurExchangeDate || undefined
    };
  }

  return {
    grantFromGrantAmount: 0,
    grantOwnFundsAmount: 0,
    exchangeRate: undefined,
    exchangeDate: params.grantEurExchangeDate || undefined
  };
}

/**
 * Recomputes denormalized metadata and converted `grantFromGrantAmount` / `grantOwnFundsAmount`
 * fields on a document's or delegation's `grantAllocations`.
 */
export function recomputeGrantAllocations(params: {
  allocations: GrantCostAllocation[];
  docCurrency: string;
  docEurExchangeRate?: number;
  docEurExchangeDate?: string;
  grantEurExchangeRate?: number;
  grantEurExchangeDate?: string;
  grantsById: ReadonlyMap<string, {
    id: string;
    code?: string;
    name?: string;
    currency?: GrantCurrency;
    calculationMode?: GrantCalculationMode;
    budgetItems?: GrantBudgetItem[];
  }>;
}): GrantCostAllocation[] {
  const { allocations, docCurrency, grantsById } = params;
  return (allocations || []).map((alloc) => {
    const grant = grantsById.get(alloc.grantId);
    const grantCurr: GrantCurrency = grant?.currency || alloc.grantCurrency || 'PLN';
    const calcMode: GrantCalculationMode = grant?.calculationMode || alloc.grantCalculationMode || 'GROSS';
    const item = (grant?.budgetItems || []).find((bi) => bi.id === alloc.grantBudgetItemId);
    const conv = computeGrantConvertedAmounts({
      docCurrency,
      docFromGrantAmount: alloc.docFromGrantAmount,
      docOwnFundsAmount: alloc.docOwnFundsAmount,
      grantCurrency: grantCurr,
      docEurExchangeRate: params.docEurExchangeRate,
      docEurExchangeDate: params.docEurExchangeDate,
      grantEurExchangeRate: params.grantEurExchangeRate ?? alloc.exchangeRate,
      grantEurExchangeDate: params.grantEurExchangeDate ?? alloc.exchangeDate
    });

    return {
      ...alloc,
      docCurrency,
      grantCode: grant?.code || alloc.grantCode,
      grantName: grant?.name || alloc.grantName,
      grantCurrency: grantCurr,
      grantCalculationMode: calcMode,
      grantBudgetItemName: item?.name || alloc.grantBudgetItemName,
      exchangeRate: conv.exchangeRate,
      exchangeDate: conv.exchangeDate,
      grantFromGrantAmount: conv.grantFromGrantAmount,
      grantOwnFundsAmount: conv.grantOwnFundsAmount
    };
  });
}

/**
 * Validates grant allocation caps:
 * - Each row references a grant and budget item.
 * - Sign matches the source document/delegation base amount.
 * - Within each individual grant: `|fromGrant + ownFunds| <= |baseForGrant| + 0.01`.
 * - Across ALL grants assigned to the same document/delegation: `sum(|fromGrant_i| / |base_i|) <= 1.0005`
 *   so total grant-funded portion never exceeds 100% of the document (no double funding).
 */
export function validateCrossGrantAllocations(params: {
  allocations: GrantCostAllocation[];
  isRevenueDocument?: boolean;
  getBaseForGrant: (grantId: string, fallbackMode?: GrantCalculationMode) => number;
}): GrantValidationError | null {
  const list = params.allocations || [];
  if (list.length === 0) return null;

  if (params.isRevenueDocument) {
    return {
      code: 'REVENUE_NOT_ALLOWED',
      message: 'Revenue documents cannot be allocated to grants.'
    };
  }

  const byGrant = new Map<string, { fromGrant: number; ownFunds: number; base: number }>();

  for (const alloc of list) {
    if (!alloc.grantId || !alloc.grantBudgetItemId) {
      return {
        code: 'INVALID_ALLOCATION',
        grantId: alloc.grantId,
        message: 'Each grant allocation must specify both a grant and a grant budget item.'
      };
    }

    const base = roundGrant2(params.getBaseForGrant(alloc.grantId, alloc.grantCalculationMode));
    const fg = roundGrant2(alloc.docFromGrantAmount);
    const own = roundGrant2(alloc.docOwnFundsAmount);

    if (Math.abs(fg) + Math.abs(own) <= 0.005) {
      return {
        code: 'INVALID_ALLOCATION',
        grantId: alloc.grantId,
        message: 'Each grant allocation must have a non-zero grant or own-funds amount.'
      };
    }

    if (base > 0 && (fg < -0.005 || own < -0.005)) {
      return {
        code: 'SIGN_MISMATCH',
        grantId: alloc.grantId,
        message: 'Allocation amounts must be non-negative for positive documents.'
      };
    }
    if (base < 0 && (fg > 0.005 || own > 0.005)) {
      return {
        code: 'SIGN_MISMATCH',
        grantId: alloc.grantId,
        message: 'Allocation amounts must be non-positive for credit notes / corrections.'
      };
    }

    const prev = byGrant.get(alloc.grantId) || { fromGrant: 0, ownFunds: 0, base };
    prev.fromGrant = roundGrant2(prev.fromGrant + fg);
    prev.ownFunds = roundGrant2(prev.ownFunds + own);
    prev.base = base;
    byGrant.set(alloc.grantId, prev);
  }

  let totalGrantShareRatio = 0;
  for (const [grantId, agg] of Array.from(byGrant.entries())) {
    const absBase = Math.abs(agg.base);
    const absTotalInGrant = Math.abs(agg.fromGrant + agg.ownFunds);
    if (absTotalInGrant > absBase + 0.02) {
      return {
        code: 'PER_GRANT_EXCEEDED',
        grantId,
        message: `Allocated sum (${absTotalInGrant.toFixed(2)}) exceeds document base (${absBase.toFixed(2)}) for grant ${grantId}.`
      };
    }

    if (absBase > 0.005 && Math.abs(agg.fromGrant) > 0.005) {
      // Signed share ratio allows negative credit notes to offset positive shares cleanly.
      totalGrantShareRatio += agg.fromGrant / agg.base;
    }
  }

  if (totalGrantShareRatio > 1.0005) {
    return {
      code: 'CROSS_GRANT_EXCEEDED',
      message: `Combined "from grant" share (${(totalGrantShareRatio * 100).toFixed(1)}%) exceeds 100% of the document.`
    };
  }

  return null;
}

/**
 * Determines whether a multi-year grant should appear under `targetYear`.
 * Open grants started on or before `targetYear` remain visible until settled.
 */
export function isGrantVisibleInYear(
  grant: { year?: number; startDate?: string; endDate?: string; status?: GrantStatus; settledDate?: string },
  targetYear: number
): boolean {
  if (!Number.isFinite(targetYear)) return true;
  const startYear = extractIsoYearFromDate(grant.startDate) || Number(grant.year) || targetYear;
  if (startYear > targetYear) return false;
  if (!grant.status || grant.status === 'OPEN') return true;
  const settledYear = extractIsoYearFromDate(grant.settledDate);
  const endYear = extractIsoYearFromDate(grant.endDate);
  const closingYear = Math.max(startYear, endYear || 0, settledYear || 0);
  return closingYear >= targetYear;
}

export function computeGrantExecution(params: {
  grant: {
    id: string;
    currency?: GrantCurrency;
    calculationMode?: GrantCalculationMode;
    budgetItems?: GrantBudgetItem[];
    payoutTxLinks?: GrantLinkedTransaction[];
  };
  documents: Array<{
    id: string;
    year: number;
    documentType?: string;
    status?: string;
    invoiceNumber?: string;
    issuedBy?: string;
    issuedOn?: string;
    saleDate?: string;
    currency?: string;
    grossAmount?: number;
    netAmount?: number;
    exchangeRate?: number;
    exchangeDate?: string;
    grantEurExchangeRate?: number;
    grantEurExchangeDate?: string;
    grantAllocations?: GrantCostAllocation[];
  }>;
  delegations: Array<{
    id: string;
    year: number;
    sequenceNumber?: string;
    recipientName?: string;
    receivedDate?: string;
    settledDate?: string;
    endDate?: string;
    costsAmount?: number;
    diemAmount?: number;
    grantEurExchangeRate?: number;
    grantEurExchangeDate?: string;
    grantAllocations?: GrantCostAllocation[];
  }>;
  cutoffIso?: string;
}): GrantExecutionResult {
  const { grant, documents, delegations, cutoffIso } = params;
  const grantCurr: GrantCurrency = grant.currency === 'EUR' ? 'EUR' : 'PLN';
  const calcMode: GrantCalculationMode = grant.calculationMode === 'NET' ? 'NET' : 'GROSS';

  const execByItem = new Map<string, { fg: number; own: number }>();
  const linkedCosts: GrantLinkedCostSummary[] = [];
  const docIds = new Set<string>();
  const delIds = new Set<string>();

  const itemNameById = new Map<string, string>();
  for (const bi of grant.budgetItems || []) {
    if (bi?.id) itemNameById.set(bi.id, bi.name || bi.id);
  }

  for (const doc of documents || []) {
    if (!doc || doc.status === 'CANCELLED' || doc.status === 'DRAFT' || doc.documentType === 'REVENUE') {
      continue;
    }
    const docDate = String(doc.issuedOn || doc.saleDate || '').substring(0, 10);
    if (cutoffIso && docDate && docDate > cutoffIso) continue;

    const matchingAllocs = (doc.grantAllocations || []).filter((a) => a && a.grantId === grant.id);
    if (matchingAllocs.length === 0) continue;

    docIds.add(doc.id);
    const baseAmt = resolveGrantDocumentBaseAmount(doc, calcMode);
    const docCurr = (doc.currency || 'PLN').toUpperCase();

    for (const alloc of matchingAllocs) {
      const conv = computeGrantConvertedAmounts({
        docCurrency: docCurr,
        docFromGrantAmount: alloc.docFromGrantAmount,
        docOwnFundsAmount: alloc.docOwnFundsAmount,
        grantCurrency: grantCurr,
        docEurExchangeRate: doc.exchangeRate,
        docEurExchangeDate: doc.exchangeDate,
        grantEurExchangeRate: doc.grantEurExchangeRate ?? alloc.exchangeRate,
        grantEurExchangeDate: doc.grantEurExchangeDate ?? alloc.exchangeDate
      });

      const prev = execByItem.get(alloc.grantBudgetItemId) || { fg: 0, own: 0 };
      prev.fg = roundGrant2(prev.fg + conv.grantFromGrantAmount);
      prev.own = roundGrant2(prev.own + conv.grantOwnFundsAmount);
      execByItem.set(alloc.grantBudgetItemId, prev);

      linkedCosts.push({
        sourceKind: 'DOCUMENT',
        sourceId: doc.id,
        year: Number(doc.year) || extractIsoYearFromDate(docDate) || new Date().getFullYear(),
        date: docDate,
        number: doc.invoiceNumber || doc.id,
        counterpartyOrPerson: doc.issuedBy || '',
        grantBudgetItemId: alloc.grantBudgetItemId,
        grantBudgetItemName: itemNameById.get(alloc.grantBudgetItemId) || alloc.grantBudgetItemName || '',
        docCurrency: docCurr,
        baseAmount: baseAmt,
        docFromGrantAmount: roundGrant2(alloc.docFromGrantAmount),
        docOwnFundsAmount: roundGrant2(alloc.docOwnFundsAmount),
        exchangeRate: conv.exchangeRate,
        exchangeDate: conv.exchangeDate,
        grantFromGrantAmount: conv.grantFromGrantAmount,
        grantOwnFundsAmount: conv.grantOwnFundsAmount,
        notes: alloc.notes
      });
    }
  }

  for (const del of delegations || []) {
    if (!del) continue;
    const delDate = String(del.settledDate || del.receivedDate || del.endDate || '').substring(0, 10);
    if (cutoffIso && delDate && delDate > cutoffIso) continue;

    const matchingAllocs = (del.grantAllocations || []).filter((a) => a && a.grantId === grant.id);
    if (matchingAllocs.length === 0) continue;

    delIds.add(del.id);
    const baseAmt = resolveDelegationGrantBaseAmount(del);

    for (const alloc of matchingAllocs) {
      const conv = computeGrantConvertedAmounts({
        docCurrency: 'PLN',
        docFromGrantAmount: alloc.docFromGrantAmount,
        docOwnFundsAmount: alloc.docOwnFundsAmount,
        grantCurrency: grantCurr,
        grantEurExchangeRate: del.grantEurExchangeRate ?? alloc.exchangeRate,
        grantEurExchangeDate: del.grantEurExchangeDate ?? alloc.exchangeDate
      });

      const prev = execByItem.get(alloc.grantBudgetItemId) || { fg: 0, own: 0 };
      prev.fg = roundGrant2(prev.fg + conv.grantFromGrantAmount);
      prev.own = roundGrant2(prev.own + conv.grantOwnFundsAmount);
      execByItem.set(alloc.grantBudgetItemId, prev);

      linkedCosts.push({
        sourceKind: 'DELEGATION',
        sourceId: del.id,
        year: Number(del.year) || extractIsoYearFromDate(delDate) || new Date().getFullYear(),
        date: delDate,
        number: del.sequenceNumber || del.id,
        counterpartyOrPerson: del.recipientName || '',
        grantBudgetItemId: alloc.grantBudgetItemId,
        grantBudgetItemName: itemNameById.get(alloc.grantBudgetItemId) || alloc.grantBudgetItemName || '',
        docCurrency: 'PLN',
        baseAmount: baseAmt,
        docFromGrantAmount: roundGrant2(alloc.docFromGrantAmount),
        docOwnFundsAmount: roundGrant2(alloc.docOwnFundsAmount),
        exchangeRate: conv.exchangeRate,
        exchangeDate: conv.exchangeDate,
        grantFromGrantAmount: conv.grantFromGrantAmount,
        grantOwnFundsAmount: conv.grantOwnFundsAmount,
        notes: alloc.notes
      });
    }
  }

  let totalGrantPlanned = 0;
  let totalOwnFundsPlanned = 0;
  let totalFromGrantExecuted = 0;
  let totalOwnFundsExecuted = 0;

  const items: GrantBudgetItem[] = (grant.budgetItems || []).map((bi) => {
    const gp = roundGrant2(bi.grantPlannedAmount);
    const op = roundGrant2(bi.ownFundsPlannedAmount);
    const ex = execByItem.get(bi.id) || { fg: 0, own: 0 };
    totalGrantPlanned = roundGrant2(totalGrantPlanned + gp);
    totalOwnFundsPlanned = roundGrant2(totalOwnFundsPlanned + op);
    totalFromGrantExecuted = roundGrant2(totalFromGrantExecuted + ex.fg);
    totalOwnFundsExecuted = roundGrant2(totalOwnFundsExecuted + ex.own);

    return {
      ...bi,
      grantPlannedAmount: gp,
      ownFundsPlannedAmount: op,
      fromGrantExecuted: ex.fg,
      ownFundsExecuted: ex.own,
      totalExecuted: roundGrant2(ex.fg + ex.own),
      remainingGrantPlanned: roundGrant2(gp - ex.fg)
    };
  });

  // Include any execution mapped to items no longer present on the grant list
  for (const [itemId, ex] of Array.from(execByItem.entries())) {
    if (!itemNameById.has(itemId)) {
      totalFromGrantExecuted = roundGrant2(totalFromGrantExecuted + ex.fg);
      totalOwnFundsExecuted = roundGrant2(totalOwnFundsExecuted + ex.own);
    }
  }

  const totalReceivedPayouts = roundGrant2(
    (grant.payoutTxLinks || []).reduce((sum, l) => sum + (Number(l?.amount) || 0), 0)
  );

  linkedCosts.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number, 'pl', { numeric: true }));

  return {
    items,
    totalGrantPlanned,
    totalOwnFundsPlanned,
    totalFromGrantExecuted,
    totalOwnFundsExecuted,
    totalReceivedPayouts,
    linkedDocumentsCount: docIds.size,
    linkedDelegationsCount: delIds.size,
    linkedCosts
  };
}

export interface EntityGrantBadgeSummary {
  grantId: string;
  grantCode: string;
  grantName: string;
  grantCurrency: GrantCurrency;
  docFromGrantAmount: number;
  docOwnFundsAmount: number;
  docTotalAmount: number;
  grantFromGrantAmount: number;
  grantOwnFundsAmount: number;
  grantTotalAmount: number;
}

/**
 * Groups persisted grant allocations on a document or delegation by `grantId`
 * so table pills show one concise badge per linked grant with summed amounts.
 */
export function summarizeGrantAllocationsByGrant(allocations?: GrantCostAllocation[]): EntityGrantBadgeSummary[] {
  const list = Array.isArray(allocations) ? allocations : [];
  if (list.length === 0) return [];

  const byGrant = new Map<string, EntityGrantBadgeSummary>();
  for (const alloc of list) {
    const grantId = String(alloc?.grantId || '').trim();
    if (!grantId) continue;

    const existing = byGrant.get(grantId);
    const docFg = roundGrant2(Number(alloc.docFromGrantAmount) || 0);
    const docOwn = roundGrant2(Number(alloc.docOwnFundsAmount) || 0);
    const grantFg = roundGrant2(Number(alloc.grantFromGrantAmount ?? alloc.docFromGrantAmount) || 0);
    const grantOwn = roundGrant2(Number(alloc.grantOwnFundsAmount ?? alloc.docOwnFundsAmount) || 0);
    const currency: GrantCurrency = alloc.grantCurrency === 'EUR' ? 'EUR' : 'PLN';

    if (existing) {
      existing.docFromGrantAmount = roundGrant2(existing.docFromGrantAmount + docFg);
      existing.docOwnFundsAmount = roundGrant2(existing.docOwnFundsAmount + docOwn);
      existing.docTotalAmount = roundGrant2(existing.docFromGrantAmount + existing.docOwnFundsAmount);
      existing.grantFromGrantAmount = roundGrant2(existing.grantFromGrantAmount + grantFg);
      existing.grantOwnFundsAmount = roundGrant2(existing.grantOwnFundsAmount + grantOwn);
      existing.grantTotalAmount = roundGrant2(existing.grantFromGrantAmount + existing.grantOwnFundsAmount);
      if (!existing.grantCode && alloc.grantCode) existing.grantCode = alloc.grantCode;
      if (!existing.grantName && alloc.grantName) existing.grantName = alloc.grantName;
    } else {
      byGrant.set(grantId, {
        grantId,
        grantCode: String(alloc.grantCode || '').trim() || grantId,
        grantName: String(alloc.grantName || '').trim(),
        grantCurrency: currency,
        docFromGrantAmount: docFg,
        docOwnFundsAmount: docOwn,
        docTotalAmount: roundGrant2(docFg + docOwn),
        grantFromGrantAmount: grantFg,
        grantOwnFundsAmount: grantOwn,
        grantTotalAmount: roundGrant2(grantFg + grantOwn)
      });
    }
  }

  return Array.from(byGrant.values());
}
