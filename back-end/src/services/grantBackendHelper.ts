import { DynamoDB, HandledError } from 'idea-aws';
import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import { Configurations } from '../models/configurations.model';
import { DocumentRecord } from '../models/accounting-document.model';
import {
  GrantCalculationMode,
  GrantCostAllocation,
  GrantCurrency,
  GrantLinkedTransaction,
  computeGrantExecution,
  normalizeGrantCostAllocations,
  recomputeGrantAllocations,
  resolveDelegationGrantBaseAmount,
  resolveGrantDocumentBaseAmount,
  roundGrant2,
  validateCrossGrantAllocations
} from '../models/grant-execution.util';
import {
  DelegationRecord,
  GrantRecord,
  SubledgerLinkedTxSummary
} from '../models/subledgers.model';
import { querySubledgersByType } from '../utils/ddbHelpers';
import { assertYearOpenForMutation } from './closedYearGuard';
import { resolveNbpEurRateBeforeDate } from './nbpExchangeRate';

export interface GrantTablesConfig {
  subledgers: string;
  documents: string;
  transactions: string;
}

export async function loadAllGrantRecords(
  ddb: DynamoDB,
  subledgersTable: string
): Promise<GrantRecord[]> {
  const raw = await querySubledgersByType(ddb, subledgersTable, 'grants').catch(() => []);
  return (raw || []).map((item: any) => new GrantRecord(item));
}

export async function loadAllGrantsMap(
  ddb: DynamoDB,
  subledgersTable: string
): Promise<Map<string, GrantRecord>> {
  const list = await loadAllGrantRecords(ddb, subledgersTable);
  return new Map(list.map((g) => [g.id, g]));
}

function buildStableAllocSignature(list: GrantCostAllocation[], grantId: string): string {
  const matching = (list || [])
    .filter((a) => a && a.grantId === grantId)
    .map((a) => ({
      id: a.id || '',
      grantBudgetItemId: a.grantBudgetItemId || '',
      docFromGrantAmount: roundGrant2(a.docFromGrantAmount),
      docOwnFundsAmount: roundGrant2(a.docOwnFundsAmount),
      exchangeRate: a.exchangeRate ? Number(a.exchangeRate) : null,
      notes: String(a.notes || '').trim()
    }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.grantBudgetItemId.localeCompare(b.grantBudgetItemId));
  return JSON.stringify(matching);
}

/**
 * Resolves twin PLN -> EUR NBP exchange rates, recomputes grant-currency amounts,
 * enforces settled-grant immutability locks, and validates per-grant & cross-grant caps.
 */
export async function validateAndPrepareEntityGrantAllocations(params: {
  ddb: DynamoDB;
  tables: GrantTablesConfig;
  prevAllocations?: GrantCostAllocation[];
  nextAllocations?: GrantCostAllocation[];
  prevStatusIsActive?: boolean;
  nextStatusIsActive?: boolean;
  isRevenueDocument?: boolean;
  prevDocCurrency?: string;
  docCurrency: string;
  prevDocEurExchangeRate?: number;
  prevDocEurExchangeDate?: string;
  docEurExchangeRate?: number;
  docEurExchangeDate?: string;
  prevGrantEurRate?: number;
  prevGrantEurDate?: string;
  prevManualGrantEurExchangeRate?: boolean;
  currentGrantEurRate?: number;
  currentGrantEurDate?: string;
  manualGrantEurExchangeRate?: boolean;
  nbpBaseDate: string;
  baseDateChanged?: boolean;
  getPrevBaseForGrant?: (grant: GrantRecord | undefined, fallbackMode?: GrantCalculationMode) => number;
  getBaseForGrant: (grant: GrantRecord | undefined, fallbackMode?: GrantCalculationMode) => number;
  onStatusCode?: (status: number) => void;
}): Promise<{
  grantAllocations: GrantCostAllocation[];
  grantEurExchangeRate?: number;
  grantEurExchangeDate?: string;
  manualGrantEurExchangeRate: boolean;
}> {
  const prevList = normalizeGrantCostAllocations(params.prevAllocations || []);
  const nextList = normalizeGrantCostAllocations(params.nextAllocations || []);

  if (prevList.length === 0 && nextList.length === 0) {
    return {
      grantAllocations: [],
      grantEurExchangeRate: undefined,
      grantEurExchangeDate: undefined,
      manualGrantEurExchangeRate: false
    };
  }

  if (params.isRevenueDocument && nextList.length > 0) {
    params.onStatusCode?.(400);
    throw new HandledError('Revenue documents cannot be allocated to grants.');
  }

  const grantsMap = await loadAllGrantsMap(params.ddb, params.tables.subledgers);

  // Enforce immutability of any allocations pointing to a SETTLED grant.
  const touchedGrantIds = new Set<string>();
  for (const a of prevList) touchedGrantIds.add(a.grantId);
  for (const a of nextList) touchedGrantIds.add(a.grantId);

  const settledTouchedGrants: GrantRecord[] = [];
  for (const grantId of Array.from(touchedGrantIds)) {
    const grant = grantsMap.get(grantId);
    if (!grant || grant.status !== 'SETTLED') continue;
    settledTouchedGrants.push(grant);
    const prevSig = buildStableAllocSignature(prevList, grantId);
    const nextSig = buildStableAllocSignature(nextList, grantId);
    if (prevSig !== nextSig) {
      params.onStatusCode?.(409);
      throw new HandledError(
        `Grant "${grant.code || grant.name || grant.id}" is settled and its cost allocations cannot be added, modified, or removed.`
      );
    }
    if (
      params.prevStatusIsActive !== undefined &&
      params.nextStatusIsActive !== undefined &&
      params.prevStatusIsActive !== params.nextStatusIsActive
    ) {
      params.onStatusCode?.(409);
      throw new HandledError(
        `Grant "${grant.code || grant.name || grant.id}" is settled and linked document status cannot be changed between active and draft/cancelled.`
      );
    }
  }

  // Ensure every referenced grant exists when adding new allocations.
  for (const alloc of nextList) {
    const grant = grantsMap.get(alloc.grantId);
    if (!grant) {
      params.onStatusCode?.(400);
      throw new HandledError(`Referenced grant "${alloc.grantId}" does not exist.`);
    }
    const itemExists = (grant.budgetItems || []).some((bi) => bi.id === alloc.grantBudgetItemId);
    if (!itemExists) {
      params.onStatusCode?.(400);
      throw new HandledError(
        `Selected budget item "${alloc.grantBudgetItemId}" does not exist in grant "${grant.code || grant.name}".`
      );
    }
  }

  const prevDocCurr = String(params.prevDocCurrency || params.docCurrency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  const docCurr = String(params.docCurrency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  const hasEurGrant = nextList.some((a) => grantsMap.get(a.grantId)?.currency === 'EUR');
  const hasSettledEurGrant = settledTouchedGrants.some((g) => g.currency === 'EUR');

  let resolvedRate = Number(params.currentGrantEurRate) > 0 ? Number(params.currentGrantEurRate) : undefined;
  let resolvedDate = String(params.currentGrantEurDate || '').trim().substring(0, 10) || undefined;
  let isManualRate = Boolean(params.manualGrantEurExchangeRate);

  if (docCurr !== 'EUR' && hasEurGrant) {
    if (hasSettledEurGrant && Number(params.prevGrantEurRate) > 0) {
      const prevRateNum = Number(params.prevGrantEurRate);
      if (resolvedRate !== undefined && Math.abs(resolvedRate - prevRateNum) > 0.00005) {
        const settledEurNames = settledTouchedGrants
          .filter((g) => g.currency === 'EUR')
          .map((g) => g.code || g.name || g.id)
          .join(', ');
        params.onStatusCode?.(409);
        throw new HandledError(
          `Grant "${settledEurNames}" is settled and the PLN/EUR grant exchange rate cannot be modified.`
        );
      }
      resolvedRate = prevRateNum;
      resolvedDate = params.prevGrantEurDate || resolvedDate;
      isManualRate = Boolean(params.prevManualGrantEurExchangeRate);
    } else {
      const needsAutoNbp =
        !isManualRate &&
        (!resolvedRate || !resolvedDate || Boolean(params.baseDateChanged));
      if (needsAutoNbp && params.nbpBaseDate) {
        const nbp = await resolveNbpEurRateBeforeDate(params.nbpBaseDate);
        if (nbp) {
          resolvedRate = nbp.rate;
          resolvedDate = nbp.date;
        }
      }
    }
  } else {
    resolvedRate = undefined;
    resolvedDate = undefined;
    isManualRate = false;
  }

  const computedList = recomputeGrantAllocations({
    allocations: nextList,
    docCurrency: docCurr,
    docEurExchangeRate: params.docEurExchangeRate,
    docEurExchangeDate: params.docEurExchangeDate,
    grantEurExchangeRate: resolvedRate,
    grantEurExchangeDate: resolvedDate,
    grantsById: grantsMap
  });

  if (settledTouchedGrants.length > 0 && prevList.length > 0) {
    const prevComputedList = recomputeGrantAllocations({
      allocations: prevList,
      docCurrency: prevDocCurr,
      docEurExchangeRate: params.prevDocEurExchangeRate ?? params.docEurExchangeRate,
      docEurExchangeDate: params.prevDocEurExchangeDate ?? params.docEurExchangeDate,
      grantEurExchangeRate: params.prevGrantEurRate ?? resolvedRate,
      grantEurExchangeDate: params.prevGrantEurDate ?? resolvedDate,
      grantsById: grantsMap
    });
    const toKey = (a: GrantCostAllocation) => `${a.grantId}::${a.grantBudgetItemId}::${a.id || ''}`;
    for (const grant of settledTouchedGrants) {
      const prevRows = prevComputedList.filter((a) => a.grantId === grant.id);
      const nextRows = computedList.filter((a) => a.grantId === grant.id);
      const nextByKey = new Map(nextRows.map((a) => [toKey(a), a]));
      for (const pRow of prevRows) {
        const nRow = nextByKey.get(toKey(pRow));
        if (
          !nRow ||
          Math.abs(roundGrant2(pRow.grantFromGrantAmount) - roundGrant2(nRow.grantFromGrantAmount)) > 0.005 ||
          Math.abs(roundGrant2(pRow.grantOwnFundsAmount) - roundGrant2(nRow.grantOwnFundsAmount)) > 0.005
        ) {
          params.onStatusCode?.(409);
          throw new HandledError(
            `Grant "${grant.code || grant.name || grant.id}" is settled and document/delegation amounts or FX rates affecting its execution cannot be changed.`
          );
        }
      }
      if (params.getPrevBaseForGrant) {
        const prevBase = roundGrant2(params.getPrevBaseForGrant(grant, grant.calculationMode));
        const nextBase = roundGrant2(params.getBaseForGrant(grant, grant.calculationMode));
        const requiredDocSum = roundGrant2(
          prevRows.reduce((s, r) => s + (Number(r.docFromGrantAmount) || 0) + (Number(r.docOwnFundsAmount) || 0), 0)
        );
        if (
          prevDocCurr !== docCurr ||
          Math.abs(nextBase) + 0.02 < Math.abs(requiredDocSum)
        ) {
          params.onStatusCode?.(409);
          throw new HandledError(
            `Grant "${grant.code || grant.name || grant.id}" is settled and the linked document currency/base cannot be reduced below its settled allocation (${prevBase.toFixed(2)}).`
          );
        }
      }
    }
  }

  const validationErr = validateCrossGrantAllocations({
    allocations: computedList,
    isRevenueDocument: params.isRevenueDocument,
    getBaseForGrant: (grantId, fallbackMode) => params.getBaseForGrant(grantsMap.get(grantId), fallbackMode)
  });

  if (validationErr) {
    params.onStatusCode?.(400);
    throw new HandledError(validationErr.message);
  }

  return {
    grantAllocations: computedList,
    grantEurExchangeRate: resolvedRate,
    grantEurExchangeDate: resolvedDate,
    manualGrantEurExchangeRate: isManualRate
  };
}

/**
 * Rejects deleting a document or delegation that is still linked to any SETTLED grant.
 */
export async function assertNoSettledGrantLinksOnDelete(
  ddb: DynamoDB,
  subledgersTable: string,
  allocations?: GrantCostAllocation[],
  onStatusCode?: (status: number) => void
): Promise<void> {
  const list = normalizeGrantCostAllocations(allocations || []);
  if (list.length === 0) return;

  const grantsMap = await loadAllGrantsMap(ddb, subledgersTable);
  for (const alloc of list) {
    const grant = grantsMap.get(alloc.grantId);
    if (grant?.status === 'SETTLED') {
      onStatusCode?.(409);
      throw new HandledError(
        `Cannot delete record linked to settled grant "${grant.code || grant.name || grant.id}". Reopen the grant first.`
      );
    }
  }
}

/**
 * Rejects deleting a bank transaction linked as a payout tranche on a SETTLED grant.
 */
export async function assertTransactionNotLinkedToSettledGrant(
  ddb: DynamoDB,
  subledgersTable: string,
  txId: string,
  onStatusCode?: (status: number) => void
): Promise<void> {
  if (!txId) return;
  const grants = await loadAllGrantRecords(ddb, subledgersTable);
  for (const g of grants) {
    if (g.status === 'SETTLED' && (g.payoutTxLinks || []).some((l) => l.txId === txId)) {
      onStatusCode?.(409);
      throw new HandledError(
        `Cannot delete transaction linked to settled grant "${g.code || g.name || g.id}".`
      );
    }
  }
}

/**
 * Resolves payout bank transaction summaries and NBP conversion rates (strictly before tx bookingDate)
 * when a grant's payout transaction currency differs from `grant.currency`.
 */
function toLinkedTxSummary(tx: BankTransactionRecord): SubledgerLinkedTxSummary {
  return {
    id: tx.id,
    bookingDate: tx.bookingDate || tx.operationDate || '',
    transferTitle: tx.transferTitle || '',
    partyName: tx.partyName || '',
    amount: roundGrant2(tx.amount),
    currency: tx.currency || 'PLN'
  };
}

export async function resolveGrantPayoutTransactionsAndRates(params: {
  ddb: DynamoDB;
  transactionsTable: string;
  payoutTxLinks: GrantLinkedTransaction[];
  grantCurrency: GrantCurrency;
  existingLinks?: GrantLinkedTransaction[];
  onStatusCode?: (status: number) => void;
}): Promise<{
  payoutTxLinks: GrantLinkedTransaction[];
  payoutTxSummaries: SubledgerLinkedTxSummary[];
}> {
  const links = Array.isArray(params.payoutTxLinks) ? params.payoutTxLinks : [];
  if (links.length === 0) {
    return { payoutTxLinks: [], payoutTxSummaries: [] };
  }

  const prevByTxId = new Map((params.existingLinks || []).map((l) => [l.txId, l]));
  const rawTxs = await Promise.all(
    Array.from(new Set(links.map((l) => l.txId).filter(Boolean))).map((txId) =>
      params.ddb.get({ TableName: params.transactionsTable, Key: { id: txId } }).catch(() => null)
    )
  );
  const txMap = new Map<string, BankTransactionRecord>();
  for (const raw of rawTxs) {
    if (raw?.id) txMap.set(String(raw.id), new BankTransactionRecord(raw));
  }

  const resolvedLinks: GrantLinkedTransaction[] = [];
  const summaries: SubledgerLinkedTxSummary[] = [];
  const allocatedByTxId = new Map<string, number>();

  for (const link of links) {
    const txId = String(link?.txId || '').trim();
    const tx = txId ? txMap.get(txId) : undefined;
    if (!tx) {
      params.onStatusCode?.(400);
      throw new HandledError(`Referenced payout transaction "${txId || '(empty)'}" does not exist.`);
    }
    const txCurr: GrantCurrency = ((tx.currency || link.txCurrency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN');
    const txAmt = Number(tx.amount) || 0;
    const absTxAmt = Math.abs(txAmt);
    const txDate = String(tx.bookingDate || tx.operationDate || '').trim().substring(0, 10);
    const prevLink = prevByTxId.get(tx.id);

    let exchangeRate = Number(link.exchangeRate) > 0 ? Number(link.exchangeRate) : undefined;
    let exchangeDate = String(link.exchangeDate || '').trim().substring(0, 10) || undefined;
    let manualRate = Boolean(link.manualExchangeRate);

    let grantAmt = Number(link.amount);
    if (txCurr === params.grantCurrency) {
      exchangeRate = undefined;
      exchangeDate = undefined;
      manualRate = false;
      if (!Number.isFinite(grantAmt) || (grantAmt === 0 && txAmt !== 0 && !prevLink)) {
        grantAmt = roundGrant2(absTxAmt);
      } else {
        grantAmt = roundGrant2(grantAmt);
      }
    } else {
      if (!manualRate && (!exchangeRate || !exchangeDate) && txDate) {
        if (tx.exchangeRate && tx.exchangeRate > 0 && tx.exchangeDate) {
          exchangeRate = tx.exchangeRate;
          exchangeDate = tx.exchangeDate;
        } else {
          const nbp = await resolveNbpEurRateBeforeDate(txDate);
          if (nbp) {
            exchangeRate = nbp.rate;
            exchangeDate = nbp.date;
          }
        }
      }

      if (exchangeRate && exchangeRate > 0) {
        const expectedFromTx =
          txCurr === 'EUR' && params.grantCurrency === 'PLN'
            ? roundGrant2(absTxAmt * exchangeRate)
            : roundGrant2(absTxAmt / exchangeRate);
        if (!Number.isFinite(grantAmt) || grantAmt === 0 || !prevLink) {
          grantAmt = expectedFromTx;
        } else {
          grantAmt = roundGrant2(grantAmt);
        }
      } else {
        grantAmt = Number.isFinite(grantAmt) ? roundGrant2(grantAmt) : 0;
      }
    }

    if (!Number.isFinite(grantAmt) || grantAmt <= 0) {
      params.onStatusCode?.(400);
      throw new HandledError(
        `Grant payout link amount for transaction "${tx.id}" must be greater than 0.`
      );
    }

    const maxGrantAmt =
      txCurr === params.grantCurrency
        ? roundGrant2(absTxAmt)
        : exchangeRate && exchangeRate > 0
          ? txCurr === 'EUR' && params.grantCurrency === 'PLN'
            ? roundGrant2(absTxAmt * exchangeRate)
            : roundGrant2(absTxAmt / exchangeRate)
          : null;

    const totalForTx = roundGrant2((allocatedByTxId.get(tx.id) || 0) + grantAmt);
    if (maxGrantAmt !== null && totalForTx > maxGrantAmt + 0.01) {
      params.onStatusCode?.(400);
      throw new HandledError(
        `Grant payout amount (${totalForTx.toFixed(2)} ${params.grantCurrency}) exceeds transaction amount (${maxGrantAmt.toFixed(2)} ${params.grantCurrency}).`
      );
    }
    allocatedByTxId.set(tx.id, totalForTx);

    resolvedLinks.push({
      txId: tx.id,
      amount: grantAmt,
      txAmount: roundGrant2(txAmt),
      txCurrency: txCurr,
      ...(exchangeRate ? { exchangeRate } : {}),
      ...(exchangeDate ? { exchangeDate } : {}),
      ...(manualRate ? { manualExchangeRate: true } : {}),
      ...(link.note ? { note: String(link.note).trim() } : {})
    });

    summaries.push(toLinkedTxSummary(tx));
  }

  return { payoutTxLinks: resolvedLinks, payoutTxSummaries: summaries };
}

/**
 * Hydrates one or more `GrantRecord`s with live execution totals and linked cost details
 * across all years.
 */
export async function hydrateGrantsWithExecution(params: {
  ddb: DynamoDB;
  tables: GrantTablesConfig;
  grants: GrantRecord[];
  includeLinkedCosts?: boolean;
}): Promise<GrantRecord[]> {
  const { ddb, tables, grants } = params;
  if (!grants || grants.length === 0) return [];

  const allTxIds = Array.from(
    new Set(grants.flatMap((g) => (g.payoutTxLinks || []).map((l) => l.txId).filter(Boolean)))
  );

  const [rawDocs, rawDelegations, rawTxs] = await Promise.all([
    ddb.scan({ TableName: tables.documents }).catch(() => []),
    querySubledgersByType(ddb, tables.subledgers, 'delegations').catch(() => []),
    Promise.all(
      allTxIds.map((txId) => ddb.get({ TableName: tables.transactions, Key: { id: txId } }).catch(() => null))
    )
  ]);

  const docs = (rawDocs || []).map((d: any) => new DocumentRecord(d));
  const delegations = (rawDelegations || []).map((d: any) => new DelegationRecord(d));
  const txMap = new Map<string, SubledgerLinkedTxSummary>();
  for (const rawTx of rawTxs || []) {
    if (rawTx?.id) {
      txMap.set(String(rawTx.id), toLinkedTxSummary(new BankTransactionRecord(rawTx)));
    }
  }

  return grants.map((g) => {
    const exec = computeGrantExecution({
      grant: g,
      documents: docs,
      delegations
    });
    const hydrated = new GrantRecord(g);
    hydrated.budgetItems = exec.items;
    hydrated.totalGrantPlanned = exec.totalGrantPlanned;
    hydrated.totalOwnFundsPlanned = exec.totalOwnFundsPlanned;
    hydrated.totalFromGrantExecuted = exec.totalFromGrantExecuted;
    hydrated.totalOwnFundsExecuted = exec.totalOwnFundsExecuted;
    hydrated.totalReceivedPayouts = exec.totalReceivedPayouts;
    hydrated.linkedDocumentsCount = exec.linkedDocumentsCount;
    hydrated.linkedDelegationsCount = exec.linkedDelegationsCount;
    if (params.includeLinkedCosts !== false) {
      hydrated.linkedCosts = exec.linkedCosts;
    }
    const resolvedSummaries = (hydrated.payoutTxLinks || [])
      .map((l) => txMap.get(l.txId))
      .filter((s): s is SubledgerLinkedTxSummary => Boolean(s));
    if (resolvedSummaries.length > 0 || hydrated.payoutTxLinks.length === 0) {
      hydrated.payoutTxSummaries = resolvedSummaries;
    }
    return hydrated;
  });
}

/**
 * Enriches bank transaction records with non-intrusive `linkedGrantSummaries` when any grant
 * references them as a payout tranche.
 */
export async function attachGrantSummariesToTransactions(
  ddb: DynamoDB,
  subledgersTable: string,
  transactions: BankTransactionRecord[]
): Promise<void> {
  if (!Array.isArray(transactions) || transactions.length === 0) return;
  const grants = await loadAllGrantRecords(ddb, subledgersTable);
  if (grants.length === 0) return;

  const byTxId = new Map<
    string,
    Array<{
      grantId: string;
      grantCode: string;
      grantName: string;
      grantCurrency: GrantCurrency;
      amount: number;
      status: string;
      year: number;
    }>
  >();

  for (const g of grants) {
    for (const link of g.payoutTxLinks || []) {
      if (!link?.txId) continue;
      const arr = byTxId.get(link.txId) || [];
      arr.push({
        grantId: g.id,
        grantCode: g.code,
        grantName: g.name,
        grantCurrency: g.currency,
        amount: roundGrant2(link.amount),
        status: g.status,
        year: g.year
      });
      byTxId.set(link.txId, arr);
    }
  }

  for (const tx of transactions) {
    const matched = byTxId.get(tx.id);
    if (matched && matched.length > 0) {
      (tx as any).linkedGrantSummaries = matched;
    }
  }
}

/**
 * Syncs a direct grant allocation mutation initiated from the Grant card onto the target Document or Delegation,
 * enforcing closed-year guards, settled-grant locks, NBP FX resolution, and cross-grant validation.
 */
export async function syncDirectGrantCostAssignment(params: {
  ddb: DynamoDB;
  tables: GrantTablesConfig;
  configurations?: Configurations;
  grantId: string;
  sourceKind: 'DOCUMENT' | 'DELEGATION';
  sourceId: string;
  allocationsForGrant: GrantCostAllocation[];
  grantEurExchangeRate?: number;
  grantEurExchangeDate?: string;
  manualGrantEurExchangeRate?: boolean;
  onStatusCode?: (status: number) => void;
}): Promise<any> {
  const { ddb, tables, grantId, sourceKind, sourceId } = params;
  const grantRaw = await ddb.get({ TableName: tables.subledgers, Key: { id: grantId } }).catch(() => null);
  if (!grantRaw || grantRaw.subledgerType !== 'grants') {
    params.onStatusCode?.(404);
    throw new HandledError('Grant not found');
  }
  const grant = new GrantRecord(grantRaw);
  if (grant.status === 'SETTLED') {
    params.onStatusCode?.(409);
    throw new HandledError(`Grant "${grant.code || grant.name}" is settled and cannot be modified.`);
  }

  if (sourceKind === 'DOCUMENT') {
    const rawDoc = await ddb.get({ TableName: tables.documents, Key: { id: sourceId } }).catch(() => null);
    if (!rawDoc) {
      params.onStatusCode?.(404);
      throw new HandledError('Document not found');
    }
    if (rawDoc.year) {
      assertYearOpenForMutation(params.configurations, Number(rawDoc.year), params.onStatusCode);
    }
    const existingDoc = new DocumentRecord(rawDoc);
    const otherAllocs = (existingDoc.grantAllocations || []).filter((a) => a.grantId !== grantId);
    const mergedNext = [
      ...otherAllocs,
      ...normalizeGrantCostAllocations(params.allocationsForGrant || []).map((a) => ({
        ...a,
        grantId
      }))
    ];

    const prepared = await validateAndPrepareEntityGrantAllocations({
      ddb,
      tables,
      prevAllocations: existingDoc.grantAllocations || [],
      nextAllocations: mergedNext,
      isRevenueDocument: existingDoc.documentType === 'REVENUE',
      docCurrency: existingDoc.currency || 'PLN',
      docEurExchangeRate: existingDoc.exchangeRate,
      docEurExchangeDate: existingDoc.exchangeDate,
      currentGrantEurRate: params.grantEurExchangeRate ?? existingDoc.grantEurExchangeRate,
      currentGrantEurDate: params.grantEurExchangeDate ?? existingDoc.grantEurExchangeDate,
      manualGrantEurExchangeRate:
        params.manualGrantEurExchangeRate !== undefined
          ? params.manualGrantEurExchangeRate
          : existingDoc.manualGrantEurExchangeRate,
      nbpBaseDate: String(existingDoc.saleDate || existingDoc.issuedOn || '').substring(0, 10),
      getBaseForGrant: (gr, fallbackMode) =>
        resolveGrantDocumentBaseAmount(existingDoc, gr?.calculationMode || fallbackMode || 'GROSS'),
      onStatusCode: params.onStatusCode
    });

    const updatedDoc = new DocumentRecord({
      ...rawDoc,
      grantAllocations: prepared.grantAllocations,
      grantEurExchangeRate: prepared.grantEurExchangeRate,
      grantEurExchangeDate: prepared.grantEurExchangeDate,
      manualGrantEurExchangeRate: prepared.manualGrantEurExchangeRate,
      updatedAt: new Date().toISOString()
    });
    await ddb.put({ TableName: tables.documents, Item: updatedDoc });
    return updatedDoc;
  }

  // DELEGATION
  const rawDel = await ddb.get({ TableName: tables.subledgers, Key: { id: sourceId } }).catch(() => null);
  if (!rawDel || rawDel.subledgerType !== 'delegations') {
    params.onStatusCode?.(404);
    throw new HandledError('Delegation not found');
  }
  if (rawDel.year) {
    assertYearOpenForMutation(params.configurations, Number(rawDel.year), params.onStatusCode);
  }
  const existingDel = new DelegationRecord(rawDel);
  const otherAllocs = (existingDel.grantAllocations || []).filter((a) => a.grantId !== grantId);
  const mergedNext = [
    ...otherAllocs,
    ...normalizeGrantCostAllocations(params.allocationsForGrant || []).map((a) => ({
      ...a,
      grantId
    }))
  ];

  let payoutTxDate = '';
  if (existingDel.payoutTxId) {
    const rawTx = await ddb.get({ TableName: tables.transactions, Key: { id: existingDel.payoutTxId } }).catch(() => null);
    payoutTxDate = String(rawTx?.bookingDate || rawTx?.operationDate || '').trim().substring(0, 10);
  }
  const delBaseDate =
    payoutTxDate ||
    String(existingDel.payoutTxSummary?.bookingDate || existingDel.settledDate || existingDel.receivedDate || existingDel.endDate || '')
      .trim()
      .substring(0, 10);

  const prepared = await validateAndPrepareEntityGrantAllocations({
    ddb,
    tables,
    prevAllocations: existingDel.grantAllocations || [],
    nextAllocations: mergedNext,
    isRevenueDocument: false,
    docCurrency: 'PLN',
    currentGrantEurRate: params.grantEurExchangeRate ?? existingDel.grantEurExchangeRate,
    currentGrantEurDate: params.grantEurExchangeDate ?? existingDel.grantEurExchangeDate,
    manualGrantEurExchangeRate:
      params.manualGrantEurExchangeRate !== undefined
        ? params.manualGrantEurExchangeRate
        : existingDel.manualGrantEurExchangeRate,
    nbpBaseDate: delBaseDate,
    getBaseForGrant: () => resolveDelegationGrantBaseAmount(existingDel),
    onStatusCode: params.onStatusCode
  });

  const plainDel: any = {
    ...rawDel,
    grantAllocations: prepared.grantAllocations,
    grantEurExchangeRate: prepared.grantEurExchangeRate,
    grantEurExchangeDate: prepared.grantEurExchangeDate,
    manualGrantEurExchangeRate: prepared.manualGrantEurExchangeRate,
    updatedAt: new Date().toISOString()
  };
  await ddb.put({ TableName: tables.subledgers, Item: plainDel });
  return plainDel;
}
