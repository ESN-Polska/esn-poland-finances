import {
  DocumentRecord,
  evaluateDocumentReconciliation,
  isDocumentUsingGrossMode,
  resolveCodeAllocationAmount,
  round2
} from './accounting-document.model';
import { BankTransactionRecord } from './cashflow-transaction.model';
import { normalizeNip } from './nip.util';
import {
  DelegationRecord,
  InternalTransfer,
  SectionPendingIssuedDocSummary,
  SectionProfileRecord,
  SectionSubAccount,
  computeSectionOverdueSummary,
  getDelegationCostsAmount,
  getSectionOriginYear,
  isSectionVisibleInYear
} from './subledgers.model';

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
  todayIso?: string;
}

/**
 * Extracts deduplicated normalized NIPs from a document's buyer and third-party fields.
 */
export function getDocumentTargetNips(doc: Partial<DocumentRecord>): string[] {
  const nips: string[] = [];
  const buyerNip = normalizeNip(doc.issuedToTaxId);
  if (buyerNip) nips.push(buyerNip);
  for (const tp of doc.thirdParties || []) {
    const tpNip = normalizeNip(tp.taxId);
    if (tpNip && !nips.includes(tpNip)) nips.push(tpNip);
  }
  return nips;
}

/**
 * Returns active REVENUE documents in `year` whose target NIP matches any NIP of `section`.
 */
export function getMatchedSectionIssuedDocuments(
  section: Pick<SectionSubAccount, 'sectionNips' | 'universityNips'> & { getAllNips?: () => string[] },
  documents: DocumentRecord[],
  year: number
): DocumentRecord[] {
  const nips =
    typeof section.getAllNips === 'function'
      ? section.getAllNips()
      : [...(section.sectionNips || []), ...(section.universityNips || [])];
  const allNips = new Set(nips);
  if (allNips.size === 0) return [];
  return (documents || []).filter((doc) => {
    if (doc.documentType !== 'REVENUE') return false;
    if (!isDocumentInSectionYear(doc, year)) return false;
    const docNips = getDocumentTargetNips(doc);
    return docNips.some((n) => allNips.has(n));
  });
}

export interface RemainingDocumentNativeBreakdown {
  nativeRemaining: number;
  effectiveGross: number;
  effectivePaid: number;
  isPartiallyPaid: boolean;
  currency: 'PLN' | 'EUR';
  exchangeRate: number;
}

/**
 * Computes the remaining unpaid payable amount and breakdown in native document currency.
 */
export function computeRemainingDocumentNativeAmount(
  doc: Partial<DocumentRecord>,
  isGrossMode: boolean,
  fallbackEurRate: number = 1
): RemainingDocumentNativeBreakdown {
  const recon = evaluateDocumentReconciliation(doc, isGrossMode);
  const hasGroup = Boolean(doc.correctionGroupId) && (doc.correctionGroupMembers?.length || 0) > 1;
  const effectiveGross = Math.max(0, round2(Number(recon.effectiveGrossAmount) || 0));
  const effectivePaid = Math.max(
    0,
    round2(
      hasGroup && doc.groupNetPaidAmount !== undefined
        ? Number(doc.groupNetPaidAmount) || 0
        : Number(recon.paidAmount) || 0
    )
  );
  const nativeRemaining = Math.max(0, round2(effectiveGross - effectivePaid));
  const currency: 'PLN' | 'EUR' = (doc.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  const exchangeRate = currency === 'EUR' ? Number(doc.exchangeRate) || fallbackEurRate : 1;
  return {
    nativeRemaining,
    effectiveGross,
    effectivePaid,
    isPartiallyPaid: effectivePaid > 0.005 && nativeRemaining > 0.005,
    currency,
    exchangeRate
  };
}

/**
 * Computes the remaining unpaid payable amount in PLN for a document.
 */
export function computeRemainingDocumentAmountPln(
  doc: Partial<DocumentRecord>,
  isGrossMode: boolean,
  fallbackEurRate: number = 1
): number {
  const breakdown = computeRemainingDocumentNativeAmount(doc, isGrossMode, fallbackEurRate);
  const rate = breakdown.currency === 'EUR' ? breakdown.exchangeRate : 1;
  return round2(breakdown.nativeRemaining * rate);
}

export function getSectionDelegationAmount(d: DelegationRecord, sectionCode: string): number {
  const codeLower = (sectionCode || '').trim().toLowerCase();
  if (!codeLower) return 0;
  let total = 0;
  if ((d.expensesBudgetCode || d.budgetCode || '').trim().toLowerCase() === codeLower) {
    total += getDelegationCostsAmount(d);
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
  return resolveCodeAllocationAmount(
    Number(doc.grossAmount) || 0,
    Number(doc.netAmount) || 0,
    doc.codeAllocations || [],
    alloc,
    isDocumentUsingGrossMode(doc, isGrossMode)
  );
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

    const matchedIssuedDocs = getMatchedSectionIssuedDocuments(s, yearDocs, inputs.year);
    s.issuedDocsCount = matchedIssuedDocs.length;
    const pendingDeadlines: SectionPendingIssuedDocSummary[] = [];
    for (const doc of matchedIssuedDocs) {
      const recon = evaluateDocumentReconciliation(doc, isGrossMode);
      if (recon.status !== 'UNPAID' && recon.status !== 'PARTIALLY_PAID') continue;
      const deadline = (doc.paymentDeadline || '').trim().substring(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) continue;
      pendingDeadlines.push({
        paymentDeadline: deadline,
        remainingPln: computeRemainingDocumentAmountPln(doc, isGrossMode, fallbackEurRate)
      });
    }
    s.issuedDocsPendingDeadlines = pendingDeadlines;
    if (inputs.todayIso) {
      const summary = computeSectionOverdueSummary(pendingDeadlines, inputs.todayIso);
      s.overdueIssuedDocsCount = summary.overdueCount;
      s.overdueIssuedDocsAmountPln = summary.overdueAmountPln;
    }

    nextPrevSaldoMap.set(codeLower, s.saldo);
    computedSections.push(s);
  }

  return { computedSections, nextPrevSaldoMap };
}

/**
 * Projects a multi-year list of `SectionSubAccount` definitions onto `targetYear`.
 * Preserves legacy per-year DB rows when present for `targetYear` and otherwise projects
 * the latest active/matching section definition from earlier years (`originYear <= targetYear`)
 * subject to `isSectionVisibleInYear()`.
 */
export function projectSectionsForYear(
  rawSections: SectionSubAccount[],
  targetYear: number,
  profileMap?: Map<string, SectionProfileRecord>
): SectionSubAccount[] {
  const byCode = new Map<string, SectionSubAccount[]>();
  for (const raw of rawSections || []) {
    const sec = raw instanceof SectionSubAccount ? raw : new SectionSubAccount(raw);
    const codeLower = (sec.sectionCode || '').trim().toLowerCase();
    if (!codeLower) continue;
    const list = byCode.get(codeLower) || [];
    list.push(sec);
    byCode.set(codeLower, list);
  }

  const projected: SectionSubAccount[] = [];
  for (const [codeLower, items] of byCode.entries()) {
    // Prefer an explicit record persisted specifically for `targetYear`; otherwise take the latest <= targetYear
    const sorted = [...items].sort((a, b) => {
      const yrDiff = Number(a.year || 0) - Number(b.year || 0);
      if (yrDiff !== 0) return yrDiff;
      return String((a as any).updatedAt || '').localeCompare(String((b as any).updatedAt || ''));
    });

    const exact = sorted.filter((s) => Number(s.year) === targetYear);
    let chosen: SectionSubAccount | undefined = exact.length > 0 ? exact[exact.length - 1] : undefined;

    if (!chosen) {
      const candidates = sorted.filter((s) => getSectionOriginYear(s) <= targetYear);
      const latestCandidate = candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
      if (latestCandidate && isSectionVisibleInYear(latestCandidate, targetYear)) {
        chosen = new SectionSubAccount({
          ...JSON.parse(JSON.stringify(latestCandidate)),
          originYear: getSectionOriginYear(latestCandidate),
          year: targetYear
        });
      }
    } else if (!isSectionVisibleInYear(chosen, targetYear)) {
      chosen = undefined;
    }

    if (!chosen) continue;

    if (chosen.originYear === undefined) {
      chosen.originYear = getSectionOriginYear(chosen);
    }

    const profile = profileMap?.get(codeLower);
    if (profile) {
      if (profile.esnAccountsSectionCode) chosen.esnAccountsSectionCode = profile.esnAccountsSectionCode;
      if (profile.sectionNips?.length) chosen.sectionNips = [...profile.sectionNips];
      if (profile.universityName) chosen.universityName = profile.universityName;
      if (profile.universityNips?.length) chosen.universityNips = [...profile.universityNips];
      if (profile.sectionName) chosen.sectionName = profile.sectionName;
    }

    projected.push(chosen);
  }

  projected.sort((a, b) => (a.sectionName || a.sectionCode || '').localeCompare(b.sectionName || b.sectionCode || '', 'pl'));
  return projected;
}
