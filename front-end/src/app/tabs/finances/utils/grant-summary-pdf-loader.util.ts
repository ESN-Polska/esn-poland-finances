import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { extractIsoYearFromDate } from '@models/grant-execution.util';
import { DelegationRecord, GrantRecord } from '@models/subledgers.model';
import { FinancesService } from '../../../services/finances.service';

export interface GrantPdfLoadedContext {
  grant: GrantRecord;
  documents: DocumentRecord[];
  delegations: DelegationRecord[];
  transactions: BankTransactionRecord[];
}

/**
 * Fetches hydrated grant execution details plus full documents (KSeF numbers, NIP),
 * delegations (purpose, payout dates), and bank transactions across all years spanned by the grant.
 */
export async function loadGrantPdfContext(
  financesService: FinancesService,
  grant: GrantRecord,
  existingTransactions: BankTransactionRecord[] = []
): Promise<GrantPdfLoadedContext> {
  let effectiveGrant = grant;
  if (!Array.isArray(grant.linkedCosts)) {
    const fresh = await financesService.getGrantById(grant.id).catch(() => null);
    if (fresh) {
      effectiveGrant = fresh;
    }
  }

  const baseYear = Number(effectiveGrant.year) || new Date().getFullYear();
  const docYears = new Set<number>([baseYear]);
  const delYears = new Set<number>([baseYear]);
  const txYears = new Set<number>([baseYear]);

  const sy = extractIsoYearFromDate(effectiveGrant.startDate);
  const ey = extractIsoYearFromDate(effectiveGrant.endDate);
  if (sy && ey && sy <= ey && ey - sy <= 10) {
    for (let y = sy; y <= ey; y++) {
      txYears.add(y);
      docYears.add(y);
      delYears.add(y);
    }
  }

  const neededDocIds = new Set<string>();
  const neededDelIds = new Set<string>();
  for (const lc of effectiveGrant.linkedCosts || []) {
    if (!lc?.sourceId) continue;
    if (lc.sourceKind === 'DOCUMENT') {
      neededDocIds.add(lc.sourceId);
      if (lc.year && Number.isFinite(lc.year)) docYears.add(lc.year);
    } else if (lc.sourceKind === 'DELEGATION') {
      neededDelIds.add(lc.sourceId);
      if (lc.year && Number.isFinite(lc.year)) delYears.add(lc.year);
    }
  }

  const txMap = new Map<string, BankTransactionRecord>();
  for (const t of existingTransactions || []) {
    if (t?.id) txMap.set(t.id, t);
  }
  for (const sum of effectiveGrant.payoutTxSummaries || []) {
    const yr = extractIsoYearFromDate(sum?.bookingDate);
    if (yr) txYears.add(yr);
  }
  const neededTxIds = (effectiveGrant.payoutTxLinks || [])
    .map((l) => String(l?.txId || '').trim())
    .filter((id) => id && !txMap.has(id));

  const [docLists, delLists, txLists] = await Promise.all([
    neededDocIds.size > 0
      ? Promise.all(
          Array.from(docYears).map((yr) => financesService.getDocuments(yr, { skipSign: true }).catch(() => []))
        )
      : Promise.resolve([]),
    neededDelIds.size > 0
      ? Promise.all(
          Array.from(delYears).map((yr) => financesService.getDelegations(yr, { skipSign: true }).catch(() => []))
        )
      : Promise.resolve([]),
    neededTxIds.length > 0
      ? Promise.all(Array.from(txYears).map((yr) => financesService.getTransactions(yr).catch(() => [])))
      : Promise.resolve([])
  ]);

  const documents: DocumentRecord[] = [];
  const seenDocs = new Set<string>();
  for (const list of docLists) {
    for (const d of list || []) {
      if (d?.id && (neededDocIds.size === 0 || neededDocIds.has(d.id)) && !seenDocs.has(d.id)) {
        seenDocs.add(d.id);
        documents.push(d);
      }
    }
  }

  const delegations: DelegationRecord[] = [];
  const seenDels = new Set<string>();
  for (const list of delLists) {
    for (const del of list || []) {
      if (del?.id && (neededDelIds.size === 0 || neededDelIds.has(del.id)) && !seenDels.has(del.id)) {
        seenDels.add(del.id);
        delegations.push(del);
      }
    }
  }

  for (const list of txLists) {
    for (const tx of list || []) {
      if (tx?.id && !txMap.has(tx.id)) {
        txMap.set(tx.id, tx);
      }
    }
  }

  return {
    grant: effectiveGrant,
    documents,
    delegations,
    transactions: Array.from(txMap.values())
  };
}
