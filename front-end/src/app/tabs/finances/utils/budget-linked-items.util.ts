import { AnnualBudget, BudgetLineType, buildCodeLabelMap, resolveCodeLabel } from '@models/annual-budget.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FiscalDailyReport, FiscalMonthlyReport } from '@models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  InternalTransfer,
  MeetingRecord,
  SectionSubAccount,
  TermDeposit
} from '@models/subledgers.model';

export type LinkedBudgetObjectKind =
  | 'DOCUMENT'
  | 'FISCAL_DAILY'
  | 'TRANSACTION'
  | 'DELEGATION'
  | 'ADVANCE'
  | 'SUB_BUDGET'
  | 'TRANSFER'
  | 'DEPOSIT';

export interface BudgetLinkedCodeTarget {
  code: string;
  lineType?: BudgetLineType;
}

export interface LinkedBudgetObjectItem {
  key: string;
  id: string;
  kind: LinkedBudgetObjectKind;
  includedInExecution: boolean;
  flowType: 'REVENUE' | 'EXPENSE' | 'INFO';
  date: string;
  title: string;
  subtitle: string;
  matchedCode: string;
  viaSubBudgetCode?: string;
  /** Contribution to execution (respects NET/GROSS and EUR/PLN, and transfer sign rules) */
  executionAmountPln: number;
  /** Absolute display amount in native currency */
  displayAmount: number;
  currency: 'PLN' | 'EUR';
  /** Helpful badge key or note (e.g. direct/split, settlement info, advance, via sub-budget) */
  infoNote?: string;
  rawRef: any;
  /** Needed for fiscal daily reports to open modal / jump directly to month::daily */
  parentFiscalMonth?: FiscalMonthlyReport;
  dailyIndex?: number;
}

export interface BudgetLinkedItemsResult {
  executionItems: LinkedBudgetObjectItem[];
  subBudgets: LinkedBudgetObjectItem[];
  infoItems: LinkedBudgetObjectItem[];
  executionTotalPln: number;
}

export interface BuildBudgetLinkedItemsParams {
  year: number;
  targets: BudgetLinkedCodeTarget[];
  isGrossMode: boolean;
  fallbackEurRate?: number;
  diemsBudgetLineCode?: string;
  depositsInterestBudgetLineCode?: string;
  budget?: AnnualBudget | null;
  documents?: DocumentRecord[];
  transactions?: BankTransactionRecord[];
  delegations?: DelegationRecord[];
  advances?: AdvanceRecord[];
  fiscalReports?: FiscalMonthlyReport[];
  meetings?: MeetingRecord[];
  sections?: SectionSubAccount[];
  transfers?: InternalTransfer[];
  deposits?: TermDeposit[];
  language?: 'pl' | 'en';
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function resolveCodeAllocationAmount(
  totalGross: number,
  totalNet: number,
  allAllocs: any[],
  alloc: any,
  useGross: boolean
): number {
  const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
  if (useGross) {
    return gross;
  }

  const net = Number(alloc?.allocatedNetAmount);
  const totalAllocNet = allAllocs.reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
  const totalAllocGross = allAllocs.reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
  const looksLikeLegacyGrossCopy =
    totalGross > 0 &&
    Math.abs(totalGross - (totalNet || 0)) > 0.05 &&
    Math.abs(totalAllocNet - totalAllocGross) <= 0.05 &&
    totalAllocNet > 0;

  if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net > 0 || (totalNet || 0) === 0)) {
    return net;
  }
  if (totalGross > 0 && gross > 0) {
    return round2((gross / totalGross) * (totalNet || 0));
  }
  return 0;
}

function extractDepositInterestEventsForYear(
  dep: TermDeposit,
  yr: number
): { date: string; amount: number }[] {
  const yearPrefix = String(yr);
  const caps = Array.isArray(dep.capitalizations) ? dep.capitalizations : [];

  if (caps.length > 0) {
    const events: { date: string; amount: number }[] = [];
    for (const cap of caps) {
      if (cap.isSettled === false) continue;
      const amt = Number(cap.amount) || 0;
      if (!amt) continue;
      const capDate = (cap.date || '').substring(0, 10);
      if (capDate) {
        if (!capDate.startsWith(yearPrefix)) continue;
      } else if ((Number(dep.year) || yr) !== yr) {
        continue;
      }
      events.push({ date: capDate || `${yearPrefix}-01-01`, amount: amt });
    }
    return events;
  }

  const singleAmt = Number(dep.capitalizedInterest) || 0;
  if (!singleAmt) return [];

  const maturityDate = (dep.maturityDate || '').substring(0, 10);
  const startDate = (dep.startDate || '').substring(0, 10);

  if (dep.status && dep.status !== 'ACTIVE' && dep.endedAtYear) {
    if (Number(dep.endedAtYear) !== yr) return [];
    const updatedDate = typeof (dep as any).updatedAt === 'string' ? (dep as any).updatedAt.substring(0, 10) : '';
    const recognitionDate =
      maturityDate && maturityDate.startsWith(yearPrefix)
        ? maturityDate
        : updatedDate && updatedDate.startsWith(yearPrefix)
          ? updatedDate
          : startDate && startDate.startsWith(yearPrefix)
            ? startDate
            : `${yearPrefix}-01-01`;
    return [{ date: recognitionDate, amount: singleAmt }];
  }

  if (maturityDate) {
    if (!maturityDate.startsWith(yearPrefix)) return [];
    return [{ date: maturityDate, amount: singleAmt }];
  }

  if ((Number(dep.year) || yr) !== yr) return [];
  return [{ date: startDate || `${yearPrefix}-01-01`, amount: singleAmt }];
}

/**
 * Collects all financial objects linked to the given budget code(s), partitioned into:
 * - executionItems: exact contributors to `actualAmount` (matching backend budgetExecution rules)
 * - subBudgets: linked MeetingRecord sub-budgets routed to the target code(s)
 * - infoItems: related records that do not add directly to execution (Advances, settlement bank txs)
 */
export function buildBudgetLinkedItems(params: BuildBudgetLinkedItemsParams): BudgetLinkedItemsResult {
  const yr = params.year;
  const lang: 'pl' | 'en' = params.language === 'en' ? 'en' : 'pl';
  const isEn = lang === 'en';
  const yearPrefix = String(yr);
  const fallbackEurRate =
    Number(params.fallbackEurRate ?? params.budget?.openingBalances?.eurExchangeRate) || 1;
  const diemsCode = (
    params.diemsBudgetLineCode ??
    params.budget?.diemsBudgetLineCode ??
    ''
  )
    .trim()
    .toLowerCase();
  const depositsInterestCode = (
    params.depositsInterestBudgetLineCode ??
    params.budget?.depositsInterestBudgetLineCode ??
    ''
  )
    .trim()
    .toLowerCase();

  // Map normalized target code -> allowed line types (if specified)
  const targetMap = new Map<string, Set<BudgetLineType | 'ANY'>>();
  const rawDisplayCodeByLower = new Map<string, string>();
  for (const t of params.targets || []) {
    const clean = (t.code || '').trim();
    const key = clean.toLowerCase();
    if (!key) continue;
    rawDisplayCodeByLower.set(key, clean);
    const set = targetMap.get(key) || new Set<BudgetLineType | 'ANY'>();
    set.add(t.lineType || 'ANY');
    targetMap.set(key, set);
  }

  const getMatchedTarget = (
    rawCode: string | undefined,
    flowType: BudgetLineType
  ): { lineType: BudgetLineType; hasExplicitLineType: boolean } | null => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key) return null;
    const allowed = targetMap.get(key);
    if (!allowed) return null;
    if (allowed.has(flowType)) return { lineType: flowType, hasExplicitLineType: true };
    if (allowed.has('ANY')) return { lineType: flowType, hasExplicitLineType: false };
    if (allowed.size === 1) {
      return {
        lineType: Array.from(allowed)[0] === 'REVENUE' ? 'REVENUE' : 'EXPENSE',
        hasExplicitLineType: true
      };
    }
    return null;
  };

  const signForTarget = (
    resolved: { targetLineType: BudgetLineType; hasExplicitLineType: boolean },
    flowType: BudgetLineType,
    amountPln: number
  ): number => {
    if (resolved.hasExplicitLineType) return amountPln;
    return flowType === 'REVENUE' ? amountPln : -amountPln;
  };

  // Index sub-budgets whose revenueBudgetCode / expenseBudgetCode routes to our targets
  const viaMeetingRevTargets = new Map<string, string>(); // meetingCodeLower -> targetLineCodeLower
  const viaMeetingExpTargets = new Map<string, string>(); // meetingCodeLower -> targetLineCodeLower
  const subBudgets: LinkedBudgetObjectItem[] = [];

  for (const m of params.meetings || []) {
    if (m.subBudgetKind === 'GROUP') {
      const groupExpParent = (m.expenseBudgetCode || m.budgetCode || '').trim().toLowerCase();
      const matchedParentLines: string[] = [];
      let matchedGroupCost = 0;

      for (const ln of m.lines || []) {
        const lnKey = (ln.code || '').trim().toLowerCase();
        if (!lnKey) continue;
        const effExpParent = (ln.expenseBudgetCode || '').trim().toLowerCase() || groupExpParent;
        const matchesParent = Boolean(
          effExpParent && getMatchedTarget(effExpParent, 'EXPENSE')?.lineType === 'EXPENSE'
        );
        if (matchesParent) {
          viaMeetingExpTargets.set(lnKey, effExpParent);
          matchedParentLines.push(ln.code);
          matchedGroupCost += Number(ln.actualAmount) || 0;
        }
      }

      if (matchedParentLines.length > 0) {
        subBudgets.push({
          key: `SUB_BUDGET:${m.id}`,
          id: m.id,
          kind: 'SUB_BUDGET',
          includedInExecution: false,
          flowType: 'EXPENSE',
          date: (m.startDate || `${yr}-01-01`).substring(0, 10),
          title: m.name,
          subtitle: [
            m.ownerName,
            m.termPeriod,
            matchedParentLines.join(', '),
            m.expenseBudgetCode ? `Exp: ${m.expenseBudgetCode}` : ''
          ]
            .filter(Boolean)
            .join(' • '),
          matchedCode: matchedParentLines[0],
          executionAmountPln: 0,
          displayAmount: round2(matchedGroupCost),
          currency: 'PLN',
          infoNote: 'SUB_BUDGET_SUMMARY',
          rawRef: m
        });
      }
      continue;
    }

    const mKey = (m.code || '').trim().toLowerCase();
    if (!mKey) continue;
    const explicitRev = (m.revenueBudgetCode || '').trim().toLowerCase();
    const explicitExp = (m.expenseBudgetCode || '').trim().toLowerCase();
    const hasExplicit = Boolean(explicitRev || explicitExp);
    const legacyCode = (m.budgetCode || '').trim().toLowerCase();
    const revParent = hasExplicit ? explicitRev : legacyCode;
    const expParent = hasExplicit ? explicitExp : legacyCode;

    const matchesRevParent = Boolean(revParent && getMatchedTarget(revParent, 'REVENUE')?.lineType === 'REVENUE');
    const matchesExpParent = Boolean(expParent && getMatchedTarget(expParent, 'EXPENSE')?.lineType === 'EXPENSE');
    const matchesSelf = targetMap.has(mKey);

    if (matchesRevParent) viaMeetingRevTargets.set(mKey, revParent);
    if (matchesExpParent) viaMeetingExpTargets.set(mKey, expParent);

    if (matchesRevParent || matchesExpParent || matchesSelf) {
      const relevantAmt =
        matchesRevParent && !matchesExpParent
          ? Number(m.totalRevenue) || 0
          : matchesExpParent && !matchesRevParent
            ? Number(m.totalCost) || 0
            : Number(m.actualResult) || 0;

      subBudgets.push({
        key: `SUB_BUDGET:${m.id}`,
        id: m.id,
        kind: 'SUB_BUDGET',
        includedInExecution: false,
        flowType: matchesRevParent && !matchesExpParent ? 'REVENUE' : matchesExpParent && !matchesRevParent ? 'EXPENSE' : 'INFO',
        date: (m.startDate || `${yr}-01-01`).substring(0, 10),
        title: `${m.code} — ${m.name}`,
        subtitle: [
          m.city,
          m.revenueBudgetCode ? `Rev: ${m.revenueBudgetCode}` : '',
          m.expenseBudgetCode ? `Exp: ${m.expenseBudgetCode}` : ''
        ]
          .filter(Boolean)
          .join(' • '),
        matchedCode: m.code,
        executionAmountPln: 0,
        displayAmount: round2(relevantAmt),
        currency: 'PLN',
        infoNote: 'SUB_BUDGET_SUMMARY',
        rawRef: m
      });
    }
  }

  const resolveCode = (
    rawCode: string | undefined,
    flowType: BudgetLineType
  ): {
    targetLineType: BudgetLineType;
    hasExplicitLineType: boolean;
    matchedCode: string;
    viaSubBudgetCode?: string;
  } | null => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key) return null;

    const directMatch = getMatchedTarget(key, flowType);
    if (directMatch) {
      return {
        targetLineType: directMatch.lineType,
        hasExplicitLineType: directMatch.hasExplicitLineType,
        matchedCode: rawDisplayCodeByLower.get(key) || rawCode!.trim()
      };
    }

    const parentKey = flowType === 'REVENUE' ? viaMeetingRevTargets.get(key) : viaMeetingExpTargets.get(key);
    if (parentKey) {
      const parentMatch = getMatchedTarget(parentKey, flowType);
      return {
        targetLineType: parentMatch?.lineType || flowType,
        hasExplicitLineType: parentMatch?.hasExplicitLineType ?? true,
        matchedCode: rawDisplayCodeByLower.get(parentKey) || parentKey,
        viaSubBudgetCode: rawCode!.trim()
      };
    }

    return null;
  };

  const executionItems: LinkedBudgetObjectItem[] = [];
  const executionTxIds = new Set<string>();
  const settlementTxContexts = new Map<string, string[]>(); // txId -> descriptions of matched docs/reports/delegations

  const trackSettlementTx = (txId: string | undefined, contextLabel: string) => {
    if (!txId) return;
    const list = settlementTxContexts.get(txId) || [];
    if (contextLabel && !list.includes(contextLabel)) list.push(contextLabel);
    settlementTxContexts.set(txId, list);
  };

  // 1. Documents (deduplicated across yr-1/yr/yr+1)
  const docMap = new Map<string, DocumentRecord>();
  for (const d of params.documents || []) {
    if (!d?.id || docMap.has(d.id)) continue;
    docMap.set(d.id, d);
  }
  for (const doc of Array.from(docMap.values())) {
    if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
    const recognitionDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
    if (!recognitionDate.startsWith(yearPrefix)) continue;

    const docFlow: BudgetLineType = doc.documentType === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
    const isEur = (doc.currency || 'PLN').toUpperCase() === 'EUR';
    const rate = isEur ? (Number(doc.exchangeRate) || fallbackEurRate) : 1;
    const useGross = params.isGrossMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false);
    const allAllocs = doc.codeAllocations || [];

    // Aggregate multiple matching allocations inside the same document cleanly
    let docExecPln = 0;
    let docNativeAmt = 0;
    let matchedAny = false;
    let firstMatchedCode = '';
    let firstViaSubBudget: string | undefined;

    for (const alloc of allAllocs) {
      const code = alloc.linkedCode || alloc.code;
      const res = resolveCode(code, docFlow);
      if (!res) continue;
      const baseAmount = resolveCodeAllocationAmount(doc.grossAmount, doc.netAmount || 0, allAllocs, alloc, useGross);
      if (!baseAmount) continue;
      matchedAny = true;
      if (!firstMatchedCode) {
        firstMatchedCode = res.matchedCode;
        firstViaSubBudget = res.viaSubBudgetCode;
      }
      docNativeAmt = round2(docNativeAmt + baseAmount);
      docExecPln = round2(docExecPln + signForTarget(res, docFlow, baseAmount * rate));
    }

    if (!matchedAny) continue;

    const party = doc.documentType === 'REVENUE' ? (doc.issuedTo || doc.issuedBy) : doc.issuedBy;
    const docTitle = doc.invoiceNumber || doc.ksefNumber || doc.id;
    executionItems.push({
      key: `DOCUMENT:${doc.id}`,
      id: doc.id,
      kind: 'DOCUMENT',
      includedInExecution: true,
      flowType: docFlow,
      date: recognitionDate,
      title: docTitle,
      subtitle: [party, doc.notes].filter(Boolean).join(' • '),
      matchedCode: firstMatchedCode,
      viaSubBudgetCode: firstViaSubBudget,
      executionAmountPln: docExecPln,
      displayAmount: docNativeAmt,
      currency: isEur ? 'EUR' : 'PLN',
      rawRef: doc
    });

    for (const lt of doc.linkedTransactions || []) {
      trackSettlementTx(lt.txId, docTitle);
    }
  }

  // 2. Fiscal Daily Reports (REVENUE)
  for (const rep of params.fiscalReports || []) {
    const dailies = rep.dailyReports || [];
    for (let dIdx = 0; dIdx < dailies.length; dIdx++) {
      const dr = dailies[dIdx];
      const drDate = (dr.saleDate || dr.printDate || '').substring(0, 10);
      if (drDate && !drDate.startsWith(yearPrefix)) continue;

      const allocs = dr.codeAllocations || [];
      let drExecPln = 0;
      let matchedAny = false;
      let firstMatchedCode = '';
      let firstViaSubBudget: string | undefined;

      for (const alloc of allocs) {
        const code = alloc.linkedCode || alloc.code;
        const res = resolveCode(code, 'REVENUE');
        if (!res) continue;
        const baseAmount = resolveCodeAllocationAmount(
          dr.grossAmount,
          dr.netAmount || 0,
          allocs,
          alloc,
          params.isGrossMode
        );
        if (!baseAmount) continue;
        matchedAny = true;
        if (!firstMatchedCode) {
          firstMatchedCode = res.matchedCode;
          firstViaSubBudget = res.viaSubBudgetCode;
        }
        drExecPln = round2(drExecPln + signForTarget(res, 'REVENUE', baseAmount));
      }

      if (!matchedAny) continue;

      const drNum = dr.reportNumber || dr.dailyReportNumber || dr.id;
      const label = `${isEn ? 'Report' : 'Raport'} ${drNum}`;
      executionItems.push({
        key: `FISCAL_DAILY:${rep.id}::${dr.id}`,
        id: `${rep.id}::${dr.id}`,
        kind: 'FISCAL_DAILY',
        includedInExecution: true,
        flowType: 'REVENUE',
        date: drDate || `${rep.monthKey || `${yr}-01`}-01`,
        title: label,
        subtitle: [rep.getMonthName ? `${rep.getMonthName(lang)} ${rep.year}` : rep.monthKey, dr.notes]
          .filter(Boolean)
          .join(' • '),
        matchedCode: firstMatchedCode,
        viaSubBudgetCode: firstViaSubBudget,
        executionAmountPln: drExecPln,
        displayAmount: drExecPln,
        currency: 'PLN',
        rawRef: dr,
        parentFiscalMonth: rep,
        dailyIndex: dIdx
      });

      for (const lt of dr.linkedTransactions || []) {
        trackSettlementTx(lt.txId, label);
      }
    }
  }

  // 3. Delegations (expenses + diems split codes)
  const delegationPayoutTxIds = new Set<string>();
  for (const del of params.delegations || []) {
    if (del.payoutTxId) delegationPayoutTxIds.add(del.payoutTxId);

    const expAmount = round2((Number(del.ticketsAmount) || 0) + (Number(del.otherExpensesAmount) || 0));
    const expCode = del.expensesBudgetCode || del.travelBudgetCode;
    const expRes = expCode && expAmount !== 0 ? resolveCode(expCode, 'EXPENSE') : null;

    const diemAmount = round2(Number(del.diemAmount) || 0);
    const diemCode = del.diemsBudgetCode || del.diemBudgetCode || diemsCode;
    const diemRes = diemCode && diemAmount !== 0 ? resolveCode(diemCode, 'EXPENSE') : null;

    const matchedParts: string[] = [];
    let totalDelPln = 0;
    if (expRes) {
      totalDelPln = round2(totalDelPln + signForTarget(expRes, 'EXPENSE', expAmount));
      matchedParts.push(`${isEn ? 'Costs' : 'Koszty'}: ${expAmount.toFixed(2)} PLN`);
    }
    if (diemRes) {
      totalDelPln = round2(totalDelPln + signForTarget(diemRes, 'EXPENSE', diemAmount));
      matchedParts.push(`${isEn ? 'Diems' : 'Diety'}: ${diemAmount.toFixed(2)} PLN`);
    }

    if (!expRes && !diemRes) continue;

    const delTitle = [del.delegationNumber || del.sequenceNumber, del.recipientName].filter(Boolean).join(' • ') || del.id;
    executionItems.push({
      key: `DELEGATION:${del.id}`,
      id: del.id,
      kind: 'DELEGATION',
      includedInExecution: true,
      flowType: 'EXPENSE',
      date: (del.settledDate || del.startDate || del.receivedDate || '').substring(0, 10),
      title: delTitle,
      subtitle: [del.destination, ...matchedParts].filter(Boolean).join(' • '),
      matchedCode: (expRes || diemRes)!.matchedCode,
      viaSubBudgetCode: (expRes || diemRes)!.viaSubBudgetCode,
      executionAmountPln: totalDelPln,
      displayAmount: totalDelPln,
      currency: 'PLN',
      rawRef: del
    });

    if (del.payoutTxId) {
      trackSettlementTx(del.payoutTxId, delTitle);
    }
  }

  // 4. Direct-coded Bank Transactions
  for (const tx of params.transactions || []) {
    const txFlow: BudgetLineType = (Number(tx.amount) || 0) >= 0 ? 'REVENUE' : 'EXPENSE';
    const isEur = (tx.currency || 'PLN').toUpperCase() === 'EUR';
    const rate = isEur ? (Number(tx.exchangeRate) || fallbackEurRate) : 1;
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);

    let txNativeAmt = 0;
    let txExecPln = 0;
    let matchedAny = false;
    let firstMatchedCode = '';
    let firstViaSubBudget: string | undefined;

    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        const spAmt = Math.abs(Number(sp.amount) || 0);
        if (!sp.code || spAmt <= 0) continue;
        const res = resolveCode(sp.code, txFlow);
        if (!res) continue;
        matchedAny = true;
        if (!firstMatchedCode) {
          firstMatchedCode = res.matchedCode;
          firstViaSubBudget = res.viaSubBudgetCode;
        }
        txNativeAmt = round2(txNativeAmt + spAmt);
        txExecPln = round2(txExecPln + signForTarget(res, txFlow, spAmt * rate));
      }
    } else if (!hasSettlements && tx.directBudgetCode) {
      const txAmt = Math.abs(Number(tx.amount) || 0);
      const res = txAmt > 0 ? resolveCode(tx.directBudgetCode, txFlow) : null;
      if (res) {
        matchedAny = true;
        firstMatchedCode = res.matchedCode;
        firstViaSubBudget = res.viaSubBudgetCode;
        txNativeAmt = round2(txAmt);
        txExecPln = round2(signForTarget(res, txFlow, txAmt * rate));
      }
    }

    if (!matchedAny) continue;

    executionTxIds.add(tx.id);
    executionItems.push({
      key: `TRANSACTION:${tx.id}`,
      id: tx.id,
      kind: 'TRANSACTION',
      includedInExecution: true,
      flowType: txFlow,
      date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
      title: tx.partyName || tx.transferTitle || tx.id,
      subtitle: tx.partyName && tx.transferTitle && tx.transferTitle !== tx.partyName ? tx.transferTitle : (tx.notes || ''),
      matchedCode: firstMatchedCode,
      viaSubBudgetCode: firstViaSubBudget,
      executionAmountPln: txExecPln,
      displayAmount: txNativeAmt,
      currency: isEur ? 'EUR' : 'PLN',
      rawRef: tx
    });
  }

  // 5. Internal Transfers
  const codeLabelMap = buildCodeLabelMap({
    budget: params.budget,
    meetings: params.meetings,
    sections: params.sections
  });

  for (const tr of params.transfers || []) {
    const amt = round2(Number(tr.amount) || 0);
    if (!amt) continue;

    const fromRes = resolveCode(tr.fromBudgetCode, 'EXPENSE');
    const toRes = resolveCode(tr.toBudgetCode, 'REVENUE');
    if (!fromRes && !toRes) continue;

    let netDeltaPln = 0;
    if (fromRes) {
      const fromDelta = fromRes.hasExplicitLineType
        ? (fromRes.targetLineType === 'REVENUE' ? -amt : amt)
        : -amt;
      netDeltaPln = round2(netDeltaPln + fromDelta);
    }
    if (toRes) {
      const toDelta = toRes.hasExplicitLineType
        ? (toRes.targetLineType === 'REVENUE' ? amt : -amt)
        : amt;
      netDeltaPln = round2(netDeltaPln + toDelta);
    }

    const res = toRes || fromRes!;
    const fromLabel = resolveCodeLabel(codeLabelMap, tr.fromBudgetCode, lang);
    const toLabel = resolveCodeLabel(codeLabelMap, tr.toBudgetCode, lang);

    executionItems.push({
      key: `TRANSFER:${tr.id}`,
      id: tr.id,
      kind: 'TRANSFER',
      includedInExecution: true,
      flowType: netDeltaPln >= 0 ? res.targetLineType : (res.targetLineType === 'REVENUE' ? 'EXPENSE' : 'REVENUE'),
      date: (tr.date || '').substring(0, 10),
      title: `${fromLabel} → ${toLabel}`,
      subtitle: tr.justification || '',
      matchedCode: res.matchedCode,
      viaSubBudgetCode: res.viaSubBudgetCode,
      executionAmountPln: netDeltaPln,
      displayAmount: amt,
      currency: 'PLN',
      rawRef: tr
    });
  }

  // 6. Term Deposit Interest Capitalizations (REVENUE, only on interest lines)
  for (const dep of params.deposits || []) {
    const code = dep.interestBudgetLineCode || depositsInterestCode;
    if (!code) continue;
    const res = resolveCode(code, 'REVENUE');
    if (!res) continue;

    const isEur = (dep.currency || 'PLN').toUpperCase() === 'EUR';
    const events = extractDepositInterestEventsForYear(dep, yr);
    if (events.length === 0) continue;

    let depTotalPln = 0;
    let depNativeTotal = 0;
    for (const ev of events) {
      depNativeTotal = round2(depNativeTotal + ev.amount);
      depTotalPln = round2(depTotalPln + ev.amount * (isEur ? fallbackEurRate : 1));
    }

    executionItems.push({
      key: `DEPOSIT:${dep.id}`,
      id: dep.id,
      kind: 'DEPOSIT',
      includedInExecution: true,
      flowType: 'REVENUE',
      date: (events[events.length - 1].date || dep.maturityDate || dep.startDate || '').substring(0, 10),
      title: `${dep.bankName || (isEn ? 'Deposit' : 'Lokata')} ${dep.depositNumber ? '• ' + dep.depositNumber : ''}`.trim(),
      subtitle: dep.notes || '',
      matchedCode: res.matchedCode,
      viaSubBudgetCode: res.viaSubBudgetCode,
      executionAmountPln: depTotalPln,
      displayAmount: depNativeTotal,
      currency: isEur ? 'EUR' : 'PLN',
      rawRef: dep
    });
  }

  // 7. Informational items (not added directly to budget execution):
  //    - Advances assigned to the budget code
  //    - Settlement bank transactions paying linked docs / reports / delegations
  const infoItems: LinkedBudgetObjectItem[] = [];

  for (const adv of params.advances || []) {
    if (!adv.budgetCode) continue;
    const res = resolveCode(adv.budgetCode, 'EXPENSE') || resolveCode(adv.budgetCode, 'REVENUE');
    if (!res) continue;
    infoItems.push({
      key: `ADVANCE:${adv.id}`,
      id: adv.id,
      kind: 'ADVANCE',
      includedInExecution: false,
      flowType: 'INFO',
      date: (adv.payoutDate || adv.settledDate || '').substring(0, 10),
      title: `${isEn ? 'Advance' : 'Zaliczka'} ${adv.advanceNumber || adv.id} • ${adv.recipientName || ''}`.trim(),
      subtitle: adv.purpose || '',
      matchedCode: res.matchedCode,
      viaSubBudgetCode: res.viaSubBudgetCode,
      executionAmountPln: 0,
      displayAmount: round2(Number(adv.payoutGrossAmount) || 0),
      currency: (adv.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN',
      infoNote: 'ADVANCE_INFO',
      rawRef: adv
    });
  }

  for (const tx of params.transactions || []) {
    if (executionTxIds.has(tx.id)) continue;
    const contexts = settlementTxContexts.get(tx.id);
    if (!contexts || contexts.length === 0) continue;

    const isEur = (tx.currency || 'PLN').toUpperCase() === 'EUR';
    infoItems.push({
      key: `TRANSACTION_SETTLEMENT:${tx.id}`,
      id: tx.id,
      kind: 'TRANSACTION',
      includedInExecution: false,
      flowType: 'INFO',
      date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
      title: tx.partyName || tx.transferTitle || tx.id,
      subtitle: [tx.transferTitle && tx.transferTitle !== tx.partyName ? tx.transferTitle : '', contexts.join(', ')]
        .filter(Boolean)
        .join(' • '),
      matchedCode: rawDisplayCodeByLower.values().next().value || '',
      executionAmountPln: 0,
      displayAmount: round2(Math.abs(Number(tx.amount) || 0)),
      currency: isEur ? 'EUR' : 'PLN',
      infoNote: 'SETTLEMENT_TX_INFO',
      rawRef: tx
    });
  }

  const byDateDesc = (a: LinkedBudgetObjectItem, b: LinkedBudgetObjectItem) =>
    (b.date || '').localeCompare(a.date || '');

  executionItems.sort(byDateDesc);
  subBudgets.sort(byDateDesc);
  infoItems.sort(byDateDesc);

  const executionTotalPln = round2(
    executionItems.reduce((sum, item) => sum + (Number(item.executionAmountPln) || 0), 0)
  );

  return {
    executionItems,
    subBudgets,
    infoItems,
    executionTotalPln
  };
}
