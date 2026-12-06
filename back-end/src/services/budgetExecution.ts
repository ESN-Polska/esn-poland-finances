import { DynamoDB } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { AnnualBudget, DynamicBudgetGroup, BudgetLineItem, isBudgetGroup, isBudgetLine } from '../models/annual-budget.model';
import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import { Configurations } from '../models/configurations.model';
import { DelegationRecord, InternalTransfer, MeetingRecord, TermDeposit } from '../models/subledgers.model';
import { FiscalDailyReport, FiscalMonthlyReport } from '../models/fiscal-report.model';
import { NbpRateResult, resolveNbpEurRatesForDates } from './nbpExchangeRate';

export interface BudgetExecutionTables {
  documents: string;
  transactions: string;
  subledgers: string;
  fiscalReports?: string;
}

interface LoadedExecutionInputs {
  isGrossMode: boolean;
  fallbackEurRate: number;
  activeDocs: DocumentRecord[];
  activeDailyFiscalReports: FiscalDailyReport[];
  parsedDelegations: DelegationRecord[];
  rawMeetings: any[];
  parsedTransfers: InternalTransfer[];
  directCodedTxs: BankTransactionRecord[];
  delegationPayoutTxIds: Set<string>;
  parsedDeposits: TermDeposit[];
  resolvedDepositRates: Map<string, number>;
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
  // Historical records sometimes stored gross amounts inside allocatedNetAmount; rescale proportionally when detected.
  const looksLikeLegacyGrossCopy =
    Math.abs(totalGross) > 0 &&
    Math.abs(totalGross - (totalNet || 0)) > 0.05 &&
    Math.abs(totalAllocNet - totalAllocGross) <= 0.05 &&
    Math.abs(totalAllocNet) > 0;

  if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net !== 0 || (totalNet || 0) === 0)) {
    return net;
  }
  if (Math.abs(totalGross) > 0 && Math.abs(gross) > 0) {
    return round2((gross / totalGross) * (totalNet || 0));
  }
  return 0;
}

function getDocumentAllocationAmount(doc: DocumentRecord, alloc: any, isGrossMode: boolean): number {
  // Non-deductible VAT on cost/commission documents is an effective budget cost even in global NET mode.
  const useGross = isGrossMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false);
  return resolveCodeAllocationAmount(doc.grossAmount, doc.netAmount || 0, doc.codeAllocations || [], alloc, useGross);
}

function extractDepositInterestEventsForYear(
  dep: TermDeposit,
  yr: number,
  asOfDate?: string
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
        if (asOfDate && capDate > asOfDate) continue;
      } else if ((Number(dep.year) || yr) !== yr) {
        continue;
      }
      events.push({ date: capDate, amount: amt });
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
    if (asOfDate && recognitionDate > asOfDate) return [];
    return [{ date: recognitionDate, amount: singleAmt }];
  }

  if (maturityDate) {
    if (!maturityDate.startsWith(yearPrefix)) return [];
    if (asOfDate && maturityDate > asOfDate) return [];
    return [{ date: maturityDate, amount: singleAmt }];
  }

  if ((Number(dep.year) || yr) !== yr) return [];
  if (asOfDate && startDate && startDate > asOfDate) return [];
  return [{ date: startDate || `${yearPrefix}-01-01`, amount: singleAmt }];
}

async function loadExecutionInputs(
  ddb: DynamoDB,
  tables: BudgetExecutionTables,
  yr: number,
  fallbackEurRate: number,
  configurations?: Configurations,
  asOfDate?: string,
  rateResolver: (dates: string[]) => Promise<Map<string, NbpRateResult | null>> = resolveNbpEurRatesForDates
): Promise<LoadedExecutionInputs> {
  const isGrossMode = configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  const yearPrefix = String(yr);

  const [docsPrev, docsCurr, docsNext, rawDelegations, rawMeetings, rawTransfers, rawTxs, rawDeposits, rawFiscal] = await Promise.all([
    ddb
      .query({
        TableName: tables.documents,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': yr - 1 }
      })
      .catch(() => []),
    ddb
      .query({
        TableName: tables.documents,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': yr }
      })
      .catch(() => []),
    ddb
      .query({
        TableName: tables.documents,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': yr + 1 }
      })
      .catch(() => []),
    ddb
      .query({
        TableName: tables.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': yr, ':type': 'delegations' }
      })
      .catch(() => []),
    ddb
      .query({
        TableName: tables.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': yr, ':type': 'meetings' }
      })
      .catch(() => []),
    ddb
      .query({
        TableName: tables.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': yr, ':type': 'transfers' }
      })
      .catch(() => []),
    ddb
      .query({
        TableName: tables.transactions,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': yr }
      })
      .catch(() => []),
    typeof (ddb as any).scan === 'function'
      ? (ddb as any)
          .scan({
            TableName: tables.subledgers,
            FilterExpression: '#tp = :type',
            ExpressionAttributeNames: { '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':type': 'deposits' }
          })
          .catch(() => [])
      : ddb
          .query({
            TableName: tables.subledgers,
            IndexName: 'byYearType',
            KeyConditionExpression: '#yr = :year AND #tp = :type',
            ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':year': yr, ':type': 'deposits' }
          })
          .catch(() => []),
    tables.fiscalReports
      ? ddb
          .query({
            TableName: tables.fiscalReports,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': yr }
          })
          .catch(() => [])
      : Promise.resolve([])
  ]);

  // Deduplicate documents queried across [yr - 1, yr, yr + 1]
  const docMap = new Map<string, DocumentRecord>();
  for (const raw of [...(docsPrev || []), ...(docsCurr || []), ...(docsNext || [])]) {
    if (!raw?.id || docMap.has(raw.id)) continue;
    docMap.set(raw.id, new DocumentRecord(raw));
  }

  const activeDocs: DocumentRecord[] = [];
  for (const doc of Array.from(docMap.values())) {
    if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
    const recognitionDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
    if (!recognitionDate.startsWith(yearPrefix)) continue;
    if (asOfDate && recognitionDate > asOfDate) continue;
    activeDocs.push(doc);
  }

  const delegationPayoutTxIds = new Set<string>();
  const parsedDelegations: DelegationRecord[] = [];
  for (const rawDel of rawDelegations || []) {
    const del = new DelegationRecord(rawDel);
    if (del.payoutTxId) delegationPayoutTxIds.add(del.payoutTxId);
    parsedDelegations.push(del);
  }

  const parsedTransfers: InternalTransfer[] = [];
  for (const rawTr of rawTransfers || []) {
    const tr = new InternalTransfer(rawTr);
    const trDate = (tr.date || '').substring(0, 10);
    if (asOfDate && trDate && trDate > asOfDate) continue;
    parsedTransfers.push(tr);
  }

  const directCodedTxs: BankTransactionRecord[] = [];
  for (const rawTx of rawTxs || []) {
    const tx = new BankTransactionRecord(rawTx);
    if (asOfDate) {
      const txDate = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
      if (txDate && txDate > asOfDate) continue;
    }
    const hasExplicitSplits = Boolean(tx.directCodeSplits && tx.directCodeSplits.length > 0);
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);
    if (hasExplicitSplits || (!hasSettlements && tx.directBudgetCode)) {
      directCodedTxs.push(tx);
    }
  }

  const parsedDeposits: TermDeposit[] = [];
  const depositEurDates: string[] = [];
  for (const rawDep of rawDeposits || []) {
    const dep = new TermDeposit(rawDep);
    parsedDeposits.push(dep);
    if ((dep.currency || 'PLN').toUpperCase() === 'EUR') {
      for (const ev of extractDepositInterestEventsForYear(dep, yr, asOfDate)) {
        if (ev.date) depositEurDates.push(ev.date);
      }
    }
  }

  const missingRateDates: string[] = [...depositEurDates];
  const docsNeedingFx: { doc: DocumentRecord; date: string }[] = [];
  for (const doc of activeDocs) {
    if ((doc.currency || 'PLN').toUpperCase() === 'EUR' && !(Number(doc.exchangeRate) > 0) && (doc.codeAllocations?.length || 0) > 0) {
      const date = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
      if (date) {
        missingRateDates.push(date);
        docsNeedingFx.push({ doc, date });
      }
    }
  }

  const txsNeedingFx: { tx: BankTransactionRecord; date: string }[] = [];
  for (const tx of directCodedTxs) {
    if ((tx.currency || 'PLN').toUpperCase() === 'EUR' && !(Number(tx.exchangeRate) > 0)) {
      const date = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
      if (date) {
        missingRateDates.push(date);
        txsNeedingFx.push({ tx, date });
      }
    }
  }

  const resolvedDepositRates = new Map<string, number>();

  if (missingRateDates.length > 0) {
    const resolvedRates = await rateResolver(missingRateDates).catch(() => new Map<string, NbpRateResult | null>());
    const backfillWrites: Promise<unknown>[] = [];

    for (const dDate of depositEurDates) {
      const resolved = resolvedRates.get(dDate);
      if (resolved && resolved.rate > 0) {
        resolvedDepositRates.set(dDate, resolved.rate);
      }
    }

    for (const { doc, date } of docsNeedingFx) {
      const resolved = resolvedRates.get(date);
      if (resolved && resolved.rate > 0) {
        doc.exchangeRate = resolved.rate;
        doc.exchangeDate = resolved.date;
        backfillWrites.push(
          ddb.put({ TableName: tables.documents, Item: JSON.parse(JSON.stringify(doc)) }).catch(() => {})
        );
      }
    }

    for (const { tx, date } of txsNeedingFx) {
      const resolved = resolvedRates.get(date);
      if (resolved && resolved.rate > 0) {
        tx.exchangeRate = resolved.rate;
        tx.exchangeDate = resolved.date;
        backfillWrites.push(
          ddb.put({ TableName: tables.transactions, Item: JSON.parse(JSON.stringify(tx)) }).catch(() => {})
        );
      }
    }

    if (backfillWrites.length > 0) {
      await Promise.all(backfillWrites);
    }
  }

  const activeDailyFiscalReports: FiscalDailyReport[] = [];
  for (const rawRep of rawFiscal || []) {
    const rep = new FiscalMonthlyReport(rawRep);
    for (const dr of rep.dailyReports || []) {
      const drDate = (dr.saleDate || dr.printDate || '').substring(0, 10);
      if (drDate && !drDate.startsWith(yearPrefix)) continue;
      if (asOfDate && drDate && drDate > asOfDate) continue;
      if ((dr.codeAllocations?.length || 0) > 0) {
        activeDailyFiscalReports.push(dr);
      }
    }
  }

  return {
    isGrossMode,
    fallbackEurRate,
    activeDocs,
    activeDailyFiscalReports,
    parsedDelegations,
    rawMeetings: rawMeetings || [],
    parsedTransfers,
    directCodedTxs,
    delegationPayoutTxIds,
    parsedDeposits,
    resolvedDepositRates
  };
}

/**
 * Computes live budget execution (`actualAmount`) per budget line from:
 * 1. Active Documents for `budget.year` by saleDate (all active statuses: PAID & UNPAID) using NET or GROSS mode
 * 2. Delegations split assignments (`expensesBudgetCode` & `diemsBudgetCode`)
 * 3. Direct-coded Bank Transactions ONLY when not linked via settlements to any document/delegation/report
 * 4. Internal Transfers between budget lines, sub-budgets, and sections
 */
export async function applyLiveBudgetExecution(
  ddb: DynamoDB,
  tables: BudgetExecutionTables,
  budget: AnnualBudget,
  configurations?: Configurations,
  asOfDate?: string,
  rateResolver: (dates: string[]) => Promise<Map<string, NbpRateResult | null>> = resolveNbpEurRatesForDates
): Promise<AnnualBudget> {
  const yr = budget.year;
  if (!yr) {
    budget.recalculateTotals();
    return budget;
  }

  const {
    isGrossMode,
    fallbackEurRate,
    activeDocs,
    activeDailyFiscalReports,
    parsedDelegations,
    rawMeetings,
    parsedTransfers,
    directCodedTxs,
    delegationPayoutTxIds,
    parsedDeposits,
    resolvedDepositRates
  } = await loadExecutionInputs(
    ddb,
    tables,
    yr,
    Number(budget.openingBalances?.eurExchangeRate) || 1,
    configurations,
    asOfDate,
    rateResolver
  );

  // Index budget lines by type and meeting sub-budget parent links
  const revenueLineCodes = new Set<string>();
  const expenseLineCodes = new Set<string>();
  const canonicalLineCodes = new Set<string>();
  const registerLines = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, lineType: 'REVENUE' | 'EXPENSE') => {
    for (const node of items || []) {
      if (isBudgetLine(node) && node.code) {
        const codeKey = node.code.trim().toLowerCase();
        canonicalLineCodes.add(codeKey);
        if (lineType === 'REVENUE') revenueLineCodes.add(codeKey);
        else expenseLineCodes.add(codeKey);
      } else if (isBudgetGroup(node)) {
        registerLines(node.items, lineType);
      }
    }
  };
  for (const cat of budget.categories || []) {
    registerLines(cat.revenues?.items, 'REVENUE');
    registerLines(cat.expenses?.items, 'EXPENSE');
  }

  const meetingLinks = new Map<string, { revenueCode: string; expenseCode: string }>();
  for (const rawM of rawMeetings) {
    const m = new MeetingRecord(rawM);
    if (m.subBudgetKind === 'GROUP') {
      const groupExp = (m.expenseBudgetCode || m.budgetCode || '').trim().toLowerCase();
      for (const ln of m.lines || []) {
        const lnKey = (ln.code || '').trim().toLowerCase();
        const targetExp = (ln.expenseBudgetCode || '').trim().toLowerCase() || groupExp;
        if (lnKey && targetExp) {
          meetingLinks.set(lnKey, { revenueCode: '', expenseCode: targetExp });
        }
      }
      continue;
    }

    const mKey = (m.code || '').trim().toLowerCase();
    if (!mKey) continue;
    const explicitRev = (m.revenueBudgetCode || '').trim().toLowerCase();
    const explicitExp = (m.expenseBudgetCode || '').trim().toLowerCase();
    const hasExplicitLink = Boolean(explicitRev || explicitExp);
    const legacyCode = (m.budgetCode || '').trim().toLowerCase();
    const revenueCode = hasExplicitLink ? explicitRev : legacyCode;
    const expenseCode = hasExplicitLink ? explicitExp : legacyCode;
    if (revenueCode || expenseCode) {
      meetingLinks.set(mKey, { revenueCode, expenseCode });
    }
  }

  const resolveLineTarget = (
    rawCode: string | undefined,
    flowType: 'REVENUE' | 'EXPENSE'
  ): { key: string; lineType: 'REVENUE' | 'EXPENSE' } | null => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key) return null;
    if (canonicalLineCodes.has(key)) {
      if (flowType === 'REVENUE' && revenueLineCodes.has(key)) return { key, lineType: 'REVENUE' };
      if (flowType === 'EXPENSE' && expenseLineCodes.has(key)) return { key, lineType: 'EXPENSE' };
      return { key, lineType: revenueLineCodes.has(key) ? 'REVENUE' : 'EXPENSE' };
    }
    const parentLinks = meetingLinks.get(key);
    if (parentLinks) {
      const targetKey = flowType === 'REVENUE' ? parentLinks.revenueCode : parentLinks.expenseCode;
      if (targetKey && canonicalLineCodes.has(targetKey)) {
        if (flowType === 'REVENUE' && revenueLineCodes.has(targetKey)) return { key: targetKey, lineType: 'REVENUE' };
        if (flowType === 'EXPENSE' && expenseLineCodes.has(targetKey)) return { key: targetKey, lineType: 'EXPENSE' };
        return { key: targetKey, lineType: revenueLineCodes.has(targetKey) ? 'REVENUE' : 'EXPENSE' };
      }
    }
    return null;
  };

  const oobCodeSet = new Set<string>(
    (budget.outOfBudgetCodes || [])
      .map((c) => (c.code || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const oobNetByCode = new Map<string, number>();

  const resolveOobTargetKey = (
    rawCode: string | undefined,
    flowType: 'REVENUE' | 'EXPENSE'
  ): string | null => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key) return null;
    if (oobCodeSet.has(key)) return key;
    const parentLinks = meetingLinks.get(key);
    if (parentLinks) {
      const targetKey = flowType === 'REVENUE' ? parentLinks.revenueCode : parentLinks.expenseCode;
      if (targetKey && oobCodeSet.has(targetKey)) return targetKey;
    }
    return null;
  };

  const actualByTypedKey = new Map<string, number>();
  const addToBucket = (lineKey: string, lineType: 'REVENUE' | 'EXPENSE', delta: number) => {
    if (!lineKey || !delta) return;
    const bucketKey = `${lineType}:${lineKey}`;
    actualByTypedKey.set(bucketKey, round2((actualByTypedKey.get(bucketKey) || 0) + delta));
  };

  const addToOobBucket = (oobKey: string | null, delta: number) => {
    if (!oobKey || !delta) return;
    oobNetByCode.set(oobKey, round2((oobNetByCode.get(oobKey) || 0) + delta));
  };

  const addActual = (rawCode: string | undefined, amount: number, flowType: 'REVENUE' | 'EXPENSE') => {
    if (!amount) return;
    const resolved = resolveLineTarget(rawCode, flowType);
    if (resolved) {
      addToBucket(resolved.key, resolved.lineType, amount);
    }
    const oobKey = resolveOobTargetKey(rawCode, flowType);
    if (oobKey) {
      addToOobBucket(oobKey, flowType === 'REVENUE' ? amount : -amount);
    }
  };

  // 1. Documents (all active statuses: PAID & UNPAID), matched by saleDate (fallback issuedOn)
  for (const doc of activeDocs) {
    const rate = (doc.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(doc.exchangeRate) || fallbackEurRate) : 1;
    const docFlow: 'REVENUE' | 'EXPENSE' = doc.documentType === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
    for (const alloc of doc.codeAllocations || []) {
      const code = alloc.linkedCode || alloc.code;
      if (!code) continue;
      const baseAmount = getDocumentAllocationAmount(doc, alloc, isGrossMode);
      if (!baseAmount) continue;
      addActual(code, round2(baseAmount * rate), docFlow);
    }
  }

  // 1b. Fiscal Daily Reports (cash-register sales -> REVENUE)
  for (const dr of activeDailyFiscalReports) {
    const allocs = dr.codeAllocations || [];
    for (const alloc of allocs) {
      const code = alloc.linkedCode || alloc.code;
      if (!code) continue;
      const baseAmount = resolveCodeAllocationAmount(dr.grossAmount, dr.netAmount || 0, allocs, alloc, isGrossMode);
      if (!baseAmount) continue;
      addActual(code, round2(baseAmount), 'REVENUE');
    }
  }

  // 2. Delegations (expenses + diems split codes)
  for (const del of parsedDelegations) {
    const delDate = (del.settledDate || del.startDate || del.receivedDate || '').substring(0, 10);
    if (asOfDate && delDate && delDate > asOfDate) continue;

    const expAmount = round2((Number(del.ticketsAmount) || 0) + (Number(del.otherExpensesAmount) || 0));
    const expCode = del.expensesBudgetCode || del.travelBudgetCode;
    if (expCode && expAmount !== 0) {
      addActual(expCode, expAmount, 'EXPENSE');
    }

    const diemAmount = round2(Number(del.diemAmount) || 0);
    const diemCode = del.diemsBudgetCode || del.diemBudgetCode || budget.diemsBudgetLineCode;
    if (diemCode && diemAmount !== 0) {
      addActual(diemCode, diemAmount, 'EXPENSE');
    }
  }

  // 3. Direct-coded Bank Transactions (explicit directCodeSplits always apply; single legacy directBudgetCode only when no settlements are linked)
  for (const tx of directCodedTxs) {
    const rate = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(tx.exchangeRate) || fallbackEurRate) : 1;
    const txFlow: 'REVENUE' | 'EXPENSE' = (Number(tx.amount) || 0) >= 0 ? 'REVENUE' : 'EXPENSE';
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);
    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        const spAmt = Math.abs(Number(sp.amount) || 0);
        if (sp.code && spAmt > 0) {
          addActual(sp.code, round2(spAmt * rate), txFlow);
        }
      }
    } else if (!hasSettlements && tx.directBudgetCode) {
      const txAmt = Math.abs(Number(tx.amount) || 0);
      if (txAmt > 0) {
        addActual(tx.directBudgetCode, round2(txAmt * rate), txFlow);
      }
    }
  }

  // 4. Internal Transfers (money leaves fromBudgetCode [-amt] and enters toBudgetCode [+amt])
  for (const tr of parsedTransfers) {
    const amt = round2(Number(tr.amount) || 0);
    if (!amt) continue;

    // Outflow (-amt cashflow): reduces REVENUE line actuals, increases EXPENSE line actuals
    const fromResolved = resolveLineTarget(tr.fromBudgetCode, 'EXPENSE');
    if (fromResolved) {
      const delta = fromResolved.lineType === 'REVENUE' ? -amt : amt;
      addToBucket(fromResolved.key, fromResolved.lineType, delta);
    }
    addToOobBucket(resolveOobTargetKey(tr.fromBudgetCode, 'EXPENSE'), -amt);

    // Inflow (+amt cashflow): increases REVENUE line actuals, reduces EXPENSE line actuals
    const toResolved = resolveLineTarget(tr.toBudgetCode, 'REVENUE');
    if (toResolved) {
      const delta = toResolved.lineType === 'REVENUE' ? amt : -amt;
      addToBucket(toResolved.key, toResolved.lineType, delta);
    }
    addToOobBucket(resolveOobTargetKey(tr.toBudgetCode, 'REVENUE'), amt);
  }

  // 5. Term Deposit Interest Capitalizations
  for (const dep of parsedDeposits) {
    const targetCode = dep.interestBudgetLineCode || budget.depositsInterestBudgetLineCode;
    if (!targetCode) continue;
    const isEur = (dep.currency || 'PLN').toUpperCase() === 'EUR';
    for (const ev of extractDepositInterestEventsForYear(dep, yr, asOfDate)) {
      const rate = isEur ? (resolvedDepositRates.get(ev.date) || fallbackEurRate) : 1;
      addActual(targetCode, round2(ev.amount * rate), 'REVENUE');
    }
  }

  // Apply actuals onto budget tree
  const applyToNodes = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, lineType: 'REVENUE' | 'EXPENSE') => {
    for (const node of items || []) {
      if (isBudgetLine(node)) {
        const key = (node.code || '').trim().toLowerCase();
        node.actualAmount = key ? round2(actualByTypedKey.get(`${lineType}:${key}`) || 0) : 0;
      } else if (isBudgetGroup(node)) {
        applyToNodes(node.items, lineType);
      }
    }
  };
  for (const cat of budget.categories || []) {
    applyToNodes(cat.revenues?.items, 'REVENUE');
    applyToNodes(cat.expenses?.items, 'EXPENSE');
  }
  for (const oob of budget.outOfBudgetCodes || []) {
    const oobKey = (oob.code || '').trim().toLowerCase();
    oob.actualAmount = oobKey ? round2(oobNetByCode.get(oobKey) || 0) : 0;
  }

  budget.recalculateTotals();
  return budget;
}

/**
 * Computes live `totalRevenue`, `totalCost`, and `actualResult` for each MeetingRecord (sub-budget)
 * from active Documents, Delegations, direct-coded Bank Transactions, and Internal Transfers.
 */
export async function applyLiveSubBudgetsExecution(
  ddb: DynamoDB,
  tables: BudgetExecutionTables,
  meetings: MeetingRecord[],
  year: number,
  fallbackEurRate: number = 1,
  configurations?: Configurations,
  asOfDate?: string,
  rateResolver: (dates: string[]) => Promise<Map<string, NbpRateResult | null>> = resolveNbpEurRatesForDates
): Promise<MeetingRecord[]> {
  if (!year || !meetings || meetings.length === 0) return meetings;

  const {
    isGrossMode,
    activeDocs,
    activeDailyFiscalReports,
    parsedDelegations,
    parsedTransfers,
    directCodedTxs,
    delegationPayoutTxIds
  } = await loadExecutionInputs(ddb, tables, year, fallbackEurRate, configurations, asOfDate, rateResolver);

  const revByCode = new Map<string, number>();
  const costByCode = new Map<string, number>();

  const addRev = (rawCode: string | undefined, amount: number) => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key || !amount) return;
    revByCode.set(key, round2((revByCode.get(key) || 0) + amount));
  };

  const addCost = (rawCode: string | undefined, amount: number) => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key || !amount) return;
    costByCode.set(key, round2((costByCode.get(key) || 0) + amount));
  };

  // 1. Documents
  for (const doc of activeDocs) {
    const rate = (doc.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(doc.exchangeRate) || fallbackEurRate) : 1;
    for (const alloc of doc.codeAllocations || []) {
      const code = alloc.linkedCode || alloc.code;
      if (!code) continue;
      const baseAmount = getDocumentAllocationAmount(doc, alloc, isGrossMode);
      if (!baseAmount) continue;
      const plnAmt = round2(baseAmount * rate);
      if (doc.documentType === 'REVENUE') addRev(code, plnAmt);
      else addCost(code, plnAmt);
    }
  }

  // 1b. Fiscal Daily Reports
  for (const dr of activeDailyFiscalReports) {
    const allocs = dr.codeAllocations || [];
    for (const alloc of allocs) {
      const code = alloc.linkedCode || alloc.code;
      if (!code) continue;
      const baseAmount = resolveCodeAllocationAmount(dr.grossAmount, dr.netAmount || 0, allocs, alloc, isGrossMode);
      if (!baseAmount) continue;
      addRev(code, round2(baseAmount));
    }
  }

  // 2. Delegations
  for (const del of parsedDelegations) {
    const delDate = (del.settledDate || del.startDate || del.receivedDate || '').substring(0, 10);
    if (asOfDate && delDate && delDate > asOfDate) continue;

    const expAmount = round2((Number(del.ticketsAmount) || 0) + (Number(del.otherExpensesAmount) || 0));
    const expCode = del.expensesBudgetCode || del.travelBudgetCode;
    if (expCode && expAmount !== 0) addCost(expCode, expAmount);

    const diemAmount = round2(Number(del.diemAmount) || 0);
    const diemCode = del.diemsBudgetCode || del.diemBudgetCode;
    if (diemCode && diemAmount !== 0) addCost(diemCode, diemAmount);
  }

  // 3. Direct-coded Bank Transactions
  for (const tx of directCodedTxs) {
    const rate = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(tx.exchangeRate) || fallbackEurRate) : 1;
    const isInflow = (Number(tx.amount) || 0) >= 0;
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);
    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        const spAmt = Math.abs(Number(sp.amount) || 0);
        if (sp.code && spAmt > 0) {
          const plnAmt = round2(spAmt * rate);
          if (isInflow) addRev(sp.code, plnAmt);
          else addCost(sp.code, plnAmt);
        }
      }
    } else if (!hasSettlements && tx.directBudgetCode) {
      const txAmt = Math.abs(Number(tx.amount) || 0);
      if (txAmt > 0) {
        const plnAmt = round2(txAmt * rate);
        if (isInflow) addRev(tx.directBudgetCode, plnAmt);
        else addCost(tx.directBudgetCode, plnAmt);
      }
    }
  }

  // 4. Internal Transfers
  for (const tr of parsedTransfers) {
    const amt = round2(Number(tr.amount) || 0);
    if (!amt) continue;
    addCost(tr.fromBudgetCode, amt);
    addRev(tr.toBudgetCode, amt);
  }

  for (const m of meetings) {
    if (m.subBudgetKind === 'GROUP') {
      let totalCost = 0;
      let totalPlanned = 0;
      for (const ln of m.lines || []) {
        const lnKey = (ln.code || '').trim().toLowerCase();
        const lnCost = lnKey ? round2(costByCode.get(lnKey) || 0) : 0;
        ln.actualAmount = lnCost;
        totalCost = round2(totalCost + lnCost);
        totalPlanned = round2(totalPlanned + (Number(ln.plannedAmount) || 0));
      }
      m.plannedAmount = totalPlanned;
      m.totalRevenue = 0;
      m.totalCost = totalCost;
      m.actualResult = round2(-totalCost);
      continue;
    }

    const key = (m.code || '').trim().toLowerCase();
    m.totalRevenue = key ? round2(revByCode.get(key) || 0) : 0;
    m.totalCost = key ? round2(costByCode.get(key) || 0) : 0;
    m.actualResult = round2(m.totalRevenue - m.totalCost + (Number(m.federationGrant) || 0));
  }

  return meetings;
}
