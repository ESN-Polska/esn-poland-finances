import { AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FinancesService } from '../../../services/finances.service';
import { AdvancePdfDocumentRateInfo } from './advance-summary-pdf.util';
import { fetchNbpRateBeforeDate } from './nbp-currency.util';

export interface AdvancePdfLoadedContext {
  documents: DocumentRecord[];
  delegations: DelegationRecord[];
  transactions: BankTransactionRecord[];
  documentEurRates: Record<string, AdvancePdfDocumentRateInfo>;
}

/**
 * Fetches full records needed for a single advance PDF summary (KSeF numbers, NIP,
 * full bank transfer titles, delegation submission dates) plus NBP rates only for
 * documents whose currency differs from the advance currency.
 */
export async function loadAdvancePdfContext(
  financesService: FinancesService,
  advance: AdvanceRecord,
  existingTransactions: BankTransactionRecord[] = []
): Promise<AdvancePdfLoadedContext> {
  const advYear = Number(advance.year) || new Date().getFullYear();
  const years = Array.from(new Set([advYear, advYear - 1, advYear + 1].filter((y) => y > 1990)));
  const advCurr = (advance.currency || 'PLN').toUpperCase();

  const neededDocIds = new Set<string>([
    ...(advance.settledDocumentIds || []),
    ...(advance.settledDocumentSummaries || []).map((d) => d.id)
  ].filter(Boolean));

  const neededDelIds = new Set<string>([
    ...(advance.settledDelegationIds || []),
    ...(advance.settledDelegationSummaries || []).map((d) => d.id)
  ].filter(Boolean));

  const txMap = new Map<string, BankTransactionRecord>();
  for (const t of existingTransactions || []) {
    if (t?.id) txMap.set(t.id, t);
  }
  const neededTxIds = [advance.payoutTxId, advance.settlementTxId]
    .map((id) => String(id || '').trim())
    .filter((id) => id && !txMap.has(id));

  const [docLists, delLists, txLists] = await Promise.all([
    neededDocIds.size > 0
      ? Promise.all(years.map((yr) => financesService.getDocuments(yr, { skipSign: true }).catch(() => [])))
      : Promise.resolve([]),
    neededDelIds.size > 0
      ? Promise.all(years.map((yr) => financesService.getDelegations(yr, { skipSign: true }).catch(() => [])))
      : Promise.resolve([]),
    neededTxIds.length > 0
      ? Promise.all(years.map((yr) => financesService.getTransactions(yr).catch(() => [])))
      : Promise.resolve([])
  ]);

  const documents: DocumentRecord[] = [];
  const seenDocs = new Set<string>();
  for (const list of docLists) {
    for (const d of list || []) {
      if (d?.id && neededDocIds.has(d.id) && !seenDocs.has(d.id)) {
        seenDocs.add(d.id);
        documents.push(d);
      }
    }
  }

  const delegations: DelegationRecord[] = [];
  const seenDels = new Set<string>();
  for (const list of delLists) {
    for (const del of list || []) {
      if (del?.id && neededDelIds.has(del.id) && !seenDels.has(del.id)) {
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

  const documentEurRates = await resolveMissingDocumentEurRates(advance, documents);

  return {
    documents,
    delegations,
    transactions: Array.from(txMap.values()),
    documentEurRates
  };
}

/**
 * Resolves NBP EUR/PLN rates only for documents whose currency differs from the advance currency.
 * Safe to call for end users without finances permissions (uses public NBP API when needed).
 */
export async function resolveMissingDocumentEurRates(
  advance: AdvanceRecord,
  documents: DocumentRecord[] = []
): Promise<Record<string, AdvancePdfDocumentRateInfo>> {
  const advCurr = (advance.currency || 'PLN').toUpperCase();
  const documentEurRates: Record<string, AdvancePdfDocumentRateInfo> = {};
  const ratePromises: Promise<void>[] = [];

  for (const sum of advance.settledDocumentSummaries || []) {
    const fullDoc = documents.find((d) => d.id === sum.id);
    const docCurr = String(fullDoc?.currency || sum.currency || advCurr).toUpperCase();
    if (docCurr === advCurr) continue;

    const existingRate = Number(fullDoc?.exchangeRate ?? sum.exchangeRate) || 0;
    if (existingRate > 0) {
      documentEurRates[sum.id] = { rate: existingRate, date: fullDoc?.exchangeDate || sum.exchangeDate };
      continue;
    }

    const refDate = String(fullDoc?.saleDate || fullDoc?.issuedOn || sum.issuedOn || '').substring(0, 10);
    if (!refDate) continue;
    if ((docCurr === 'EUR' && advCurr === 'PLN') || (docCurr === 'PLN' && advCurr === 'EUR')) {
      ratePromises.push(
        fetchNbpRateBeforeDate('EUR', refDate)
          .then((res) => {
            if (res && res.rate > 0) {
              documentEurRates[sum.id] = { rate: res.rate, date: res.date };
            }
          })
          .catch(() => undefined)
      );
    }
  }

  if (ratePromises.length > 0) {
    await Promise.all(ratePromises);
  }

  return documentEurRates;
}
