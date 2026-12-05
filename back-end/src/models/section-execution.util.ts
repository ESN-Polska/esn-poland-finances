import { DocumentRecord } from './accounting-document.model';
import { BankTransactionRecord } from './cashflow-transaction.model';
import { DelegationRecord, InternalTransfer, SectionSubAccount } from './subledgers.model';

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export interface LinkedTransactionSummary {
  id: string;
  date: string;
  title: string;
  /** Signed bank transaction amount in tx currency */
  txAmount: number;
  /** Settled/allocated amount for the target document in tx currency */
  allocatedAmount: number;
  currency: 'PLN' | 'EUR';
}

export interface YearSectionInputs {
  year: number;
  sections: SectionSubAccount[];
  documents?: DocumentRecord[];
  transactions: BankTransactionRecord[];
  transfers: InternalTransfer[];
  delegations: DelegationRecord[];
  isGrossMode?: boolean;
  fallbackEurRate?: number;
}

export function getSectionDelegationAmount(d: DelegationRecord, sectionCode: string): number {
  const codeLower = (sectionCode || '').trim().toLowerCase();
  if (!codeLower) return 0;
  let total = 0;
  if ((d.expensesBudgetCode || d.budgetCode || '').trim().toLowerCase() === codeLower) {
    total += (Number(d.ticketsAmount) || 0) + (Number(d.otherExpensesAmount) || 0);
  }
  if ((d.diemsBudgetCode || d.diemBudgetCode || '').trim().toLowerCase() === codeLower) {
    total += Number(d.diemAmount) || 0;
  }
  return round2(total);
}

/**
 * Resolves a document allocation amount in native document currency according to global budget NET/GROSS
 * calculation mode and `isVatDeductible === false` gross override.
 */
export function resolveSectionDocAllocationAmount(
  doc: DocumentRecord,
  alloc: any,
  isGrossMode: boolean
): number {
  const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
  const useGross = isGrossMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false);
  if (useGross) {
    return gross;
  }

  const totalGross = Number(doc.grossAmount) || 0;
  const totalNet = Number(doc.netAmount) || 0;
  const allAllocs = doc.codeAllocations || [];
  const net = Number(alloc?.allocatedNetAmount);
  const totalAllocNet = allAllocs.reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
  const totalAllocGross = allAllocs.reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
  const looksLikeLegacyGrossCopy =
    Math.abs(totalGross) > 0 &&
    Math.abs(totalGross - totalNet) > 0.05 &&
    Math.abs(totalAllocNet - totalAllocGross) <= 0.05 &&
    Math.abs(totalAllocNet) > 0;

  if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net !== 0 || totalNet === 0)) {
    return net;
  }
  if (Math.abs(totalGross) > 0 && Math.abs(gross) > 0) {
    return round2((gross / totalGross) * totalNet);
  }
  return 0;
}

/**
 * Checks whether an active document belongs to `year` based on `saleDate || issuedOn` (falling back to `doc.year`).
 */
export function isDocumentInSectionYear(doc: DocumentRecord, year: number): boolean {
  if (!doc || doc.status === 'CANCELLED' || doc.status === 'DRAFT') return false;
  const recognitionDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
  if (recognitionDate) {
    return recognitionDate.startsWith(String(year));
  }
  return Number(doc.year) === year;
}

/**
 * Extracts linked settlement transactions for a DocumentRecord using both `doc.linkedTransactions`
 * and bidirectional `tx.settlements` links.
 */
export function extractDocumentLinkedTransactions(
  doc: DocumentRecord,
  txMap: Map<string, BankTransactionRecord>
): LinkedTransactionSummary[] {
  const byTxId = new Map<string, LinkedTransactionSummary>();

  for (const lt of doc.linkedTransactions || []) {
    if (!lt?.txId) continue;
    const tx = txMap.get(lt.txId);
    const allocatedAmount = round2(Number(lt.amount) || (tx ? Math.abs(Number(tx.amount) || 0) : 0));
    const txAmount = tx
      ? round2(Number(tx.amount) || 0)
      : doc.documentType === 'REVENUE'
        ? allocatedAmount
        : -allocatedAmount;
    const currency: 'PLN' | 'EUR' = (tx?.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
    const fallbackTitle = lt.counterparty || lt.transferTitle || lt.txId;
    byTxId.set(lt.txId, {
      id: lt.txId,
      date: (tx?.bookingDate || tx?.operationDate || lt.date || '').substring(0, 10),
      title: (tx ? tx.partyName || tx.transferTitle : '') || fallbackTitle,
      txAmount,
      allocatedAmount,
      currency
    });
  }

  for (const tx of txMap.values()) {
    for (const st of tx.settlements || []) {
      if (st.targetType !== 'DOCUMENT' || st.targetId !== doc.id) continue;
      if (byTxId.has(tx.id)) continue;
      const txAmount = round2(Number(tx.amount) || 0);
      byTxId.set(tx.id, {
        id: tx.id,
        date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
        title: tx.partyName || tx.transferTitle || tx.id,
        txAmount,
        allocatedAmount: round2(Number(st.allocatedAmount) || Math.abs(txAmount)),
        currency: (tx.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN'
      });
    }
  }

  return Array.from(byTxId.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

/**
 * Extracts linked bank transactions for a DelegationRecord via `del.payoutTxId` and bidirectional
 * `tx.settlements` (`targetType === 'DELEGATION'`).
 */
export function extractDelegationLinkedTransactions(
  del: DelegationRecord,
  txMap: Map<string, BankTransactionRecord>
): LinkedTransactionSummary[] {
  const byTxId = new Map<string, LinkedTransactionSummary>();
  const addFromTx = (tx: BankTransactionRecord, allocatedOverride?: number) => {
    const txAmount = round2(Number(tx.amount) || 0);
    const allocatedAmount = round2(
      allocatedOverride !== undefined && allocatedOverride > 0
        ? allocatedOverride
        : Number(del.totalSettledAmount) || Math.abs(txAmount)
    );
    byTxId.set(tx.id, {
      id: tx.id,
      date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
      title: tx.partyName || tx.transferTitle || tx.id,
      txAmount,
      allocatedAmount: allocatedAmount || Math.abs(txAmount),
      currency: (tx.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN'
    });
  };

  if (del.payoutTxId) {
    const tx = txMap.get(del.payoutTxId);
    if (tx) {
      const matchingSettlement = (tx.settlements || []).find(
        (st) => st.targetType === 'DELEGATION' && st.targetId === del.id
      );
      addFromTx(tx, matchingSettlement ? Number(matchingSettlement.allocatedAmount) : undefined);
    }
  }

  for (const tx of txMap.values()) {
    for (const st of tx.settlements || []) {
      if (st.targetType !== 'DELEGATION' || st.targetId !== del.id) continue;
      if (byTxId.has(tx.id)) continue;
      addFromTx(tx, Number(st.allocatedAmount));
    }
  }

  return Array.from(byTxId.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

/**
 * Pure calculation matching `SectionsSubtabComponent` 1:1 for a single year given previous year saldos.
 * Revenues and costs combine coded DocumentRecords (global NET/GROSS + isVatDeductible) and
 * direct un-settled transactions / `directCodeSplits` matching `sectionCode`.
 */
export function applySectionExecutionForYear(
  inputs: YearSectionInputs,
  prevSaldoMap: Map<string, number>
): { computedSections: SectionSubAccount[]; nextPrevSaldoMap: Map<string, number> } {
  const nextPrevSaldoMap = new Map<string, number>(prevSaldoMap);
  const computedSections: SectionSubAccount[] = [];
  const isGrossMode = Boolean(inputs.isGrossMode);
  const fallbackEurRate = Number(inputs.fallbackEurRate) || 1;

  const docMap = new Map<string, DocumentRecord>();
  for (const rawDoc of inputs.documents || []) {
    if (!rawDoc?.id || docMap.has(rawDoc.id)) continue;
    const doc = rawDoc instanceof DocumentRecord ? rawDoc : new DocumentRecord(rawDoc);
    if (isDocumentInSectionYear(doc, inputs.year)) {
      docMap.set(doc.id, doc);
    }
  }
  const yearDocs = Array.from(docMap.values());

  const delegationPayoutTxIds = new Set<string>();
  for (const d of inputs.delegations || []) {
    if (d.payoutTxId) delegationPayoutTxIds.add(d.payoutTxId);
  }

  for (const rawSection of inputs.sections || []) {
    const s = new SectionSubAccount(rawSection);
    const code = (s.sectionCode || '').trim();
    const codeLower = code.toLowerCase();
    if (!codeLower) continue;

    if (prevSaldoMap.has(codeLower)) {
      s.startingBalance = prevSaldoMap.get(codeLower)!;
    } else if (s.startingBalance === undefined) {
      s.startingBalance = 0;
    }

    let rev = 0;
    let cost = 0;

    // 1. Documents allocated directly to this section code
    for (const doc of yearDocs) {
      const isEur = (doc.currency || 'PLN').toUpperCase() === 'EUR';
      const rate = isEur ? Number(doc.exchangeRate) || fallbackEurRate : 1;
      for (const alloc of doc.codeAllocations || []) {
        const allocCode = (alloc.linkedCode || alloc.code || '').trim().toLowerCase();
        if (allocCode !== codeLower) continue;
        const baseAmount = resolveSectionDocAllocationAmount(doc, alloc, isGrossMode);
        if (!baseAmount) continue;
        const plnAmount = round2(baseAmount * rate);
        if (doc.documentType === 'REVENUE') {
          rev += plnAmount;
        } else {
          cost += plnAmount;
        }
      }
    }

    // 2. Direct uninvoiced bank transactions or explicit directCodeSplits on this section code
    for (const t of inputs.transactions || []) {
      const isEur = (t.currency || 'PLN').toUpperCase() === 'EUR';
      const rate = isEur ? Number(t.exchangeRate) || fallbackEurRate : 1;
      const isInflow = (Number(t.amount) || 0) >= 0;

      if (t.directCodeSplits && t.directCodeSplits.length > 0) {
        for (const sp of t.directCodeSplits) {
          if ((sp.code || '').trim().toLowerCase() === codeLower) {
            const spAmt = round2(Math.abs(Number(sp.amount) || 0) * rate);
            if (isInflow) rev += spAmt;
            else cost += spAmt;
          }
        }
      } else {
        const hasSettlements = Boolean(t.settlements && t.settlements.length > 0) || delegationPayoutTxIds.has(t.id);
        if (!hasSettlements && (t.directBudgetCode || '').trim().toLowerCase() === codeLower) {
          const amt = round2(Math.abs(Number(t.amount) || 0) * rate);
          if (isInflow) rev += amt;
          else cost += amt;
        }
      }
    }

    s.txRevenues = round2(rev);
    s.txCosts = round2(cost);
    s.txBalance = round2(s.txRevenues - s.txCosts);

    let trIn = 0;
    let trOut = 0;
    for (const tr of inputs.transfers || []) {
      const amt = Number(tr.amount) || 0;
      if ((tr.toBudgetCode || tr.toCode || '').trim().toLowerCase() === codeLower) trIn += amt;
      if ((tr.fromBudgetCode || tr.fromCode || '').trim().toLowerCase() === codeLower) trOut += amt;
    }
    s.internalTransfersIn = round2(trIn);
    s.internalTransfersOut = round2(trOut);
    s.internalTransfersNet = round2(s.internalTransfersIn - s.internalTransfersOut);

    let delCost = 0;
    for (const d of inputs.delegations || []) {
      delCost += getSectionDelegationAmount(d, code);
    }
    s.delegationsTotal = round2(delCost);

    s.operationsInflows = round2(s.txRevenues + s.internalTransfersIn);
    s.operationsOutflows = round2(s.txCosts + s.internalTransfersOut + s.delegationsTotal);
    s.operationsBalance = round2(s.operationsInflows - s.operationsOutflows);

    s.saldo = round2(s.startingBalance + s.operationsBalance);
    s.inflows = s.operationsInflows;
    s.outflows = s.operationsOutflows;
    s.currentBalance = s.saldo;

    nextPrevSaldoMap.set(codeLower, s.saldo);
    computedSections.push(s);
  }

  return { computedSections, nextPrevSaldoMap };
}
