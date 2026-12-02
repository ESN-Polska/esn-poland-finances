import { DynamoDB } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { AnnualBudget, DynamicBudgetGroup, BudgetLineItem, isBudgetGroup, isBudgetLine } from '../models/annual-budget.model';
import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import { Configurations } from '../models/configurations.model';
import { DelegationRecord, MeetingRecord } from '../models/subledgers.model';
import { NbpRateResult, resolveNbpEurRatesForDates } from './nbpExchangeRate';

export interface BudgetExecutionTables {
  documents: string;
  transactions: string;
  subledgers: string;
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function getDocumentAllocationAmount(doc: DocumentRecord, alloc: any, isGrossMode: boolean): number {
  const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
  if (isGrossMode) {
    return gross;
  }

  const net = Number(alloc?.allocatedNetAmount);
  const allAllocs = doc.codeAllocations || [];
  const totalAllocNet = allAllocs.reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
  const totalAllocGross = allAllocs.reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
  const looksLikeLegacyGrossCopy =
    doc.grossAmount > 0 &&
    Math.abs(doc.grossAmount - (doc.netAmount || 0)) > 0.05 &&
    Math.abs(totalAllocNet - totalAllocGross) <= 0.05 &&
    totalAllocNet > 0;

  if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net > 0 || (doc.netAmount || 0) === 0)) {
    return net;
  }
  if (doc.grossAmount > 0 && gross > 0) {
    return round2((gross / doc.grossAmount) * (doc.netAmount || 0));
  }
  return 0;
}

/**
 * Computes live budget execution (`actualAmount`) per budget line from:
 * 1. Active Documents for `budget.year` by saleDate (all active statuses: PAID & UNPAID) using NET or GROSS mode
 * 2. Delegations split assignments (`expensesBudgetCode` & `diemsBudgetCode`)
 * 3. Direct-coded Bank Transactions ONLY when not linked via settlements to any document/delegation/report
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

  const isGrossMode = configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  const fallbackEurRate = Number(budget.openingBalances?.eurExchangeRate) || 1;
  const yearPrefix = String(yr);

  const [docsPrev, docsCurr, docsNext, rawDelegations, rawMeetings, rawTxs] = await Promise.all([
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
        TableName: tables.transactions,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': yr }
      })
      .catch(() => [])
  ]);

  // Deduplicate documents queried across [yr - 1, yr, yr + 1]
  const docMap = new Map<string, DocumentRecord>();
  for (const raw of [...(docsPrev || []), ...(docsCurr || []), ...(docsNext || [])]) {
    if (!raw?.id || docMap.has(raw.id)) continue;
    docMap.set(raw.id, new DocumentRecord(raw));
  }

  // Index budget lines and meeting sub-budget parent links
  const canonicalLineCodes = new Set<string>();
  const registerLines = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined) => {
    for (const node of items || []) {
      if (isBudgetLine(node) && node.code) {
        canonicalLineCodes.add(node.code.trim().toLowerCase());
      } else if (isBudgetGroup(node)) {
        registerLines(node.items);
      }
    }
  };
  for (const cat of budget.categories || []) {
    registerLines(cat.revenues?.items);
    registerLines(cat.expenses?.items);
  }

  const meetingToBudgetLine = new Map<string, string>();
  for (const rawM of rawMeetings || []) {
    const m = new MeetingRecord(rawM);
    if (m.code && m.budgetCode) {
      meetingToBudgetLine.set(m.code.trim().toLowerCase(), m.budgetCode.trim().toLowerCase());
    }
  }

  const resolveLineKey = (rawCode: string | undefined): string | null => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key) return null;
    if (canonicalLineCodes.has(key)) return key;
    const parentLineKey = meetingToBudgetLine.get(key);
    if (parentLineKey && canonicalLineCodes.has(parentLineKey)) return parentLineKey;
    return null;
  };

  const actualByKey = new Map<string, number>();
  const addActual = (rawCode: string | undefined, amount: number) => {
    const lineKey = resolveLineKey(rawCode);
    if (!lineKey || !amount) return;
    actualByKey.set(lineKey, round2((actualByKey.get(lineKey) || 0) + amount));
  };

  // Pre-collect active documents and direct-coded transactions to batch-resolve any missing EUR -> PLN NBP rates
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

  const directCodedTxs: BankTransactionRecord[] = [];
  for (const rawTx of rawTxs || []) {
    const tx = new BankTransactionRecord(rawTx);
    if (asOfDate) {
      const txDate = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
      if (txDate && txDate > asOfDate) continue;
    }
    if ((tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id)) {
      continue;
    }
    if ((tx.directCodeSplits && tx.directCodeSplits.length > 0) || tx.directBudgetCode) {
      directCodedTxs.push(tx);
    }
  }

  const missingRateDates: string[] = [];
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

  if (missingRateDates.length > 0) {
    const resolvedRates = await rateResolver(missingRateDates).catch(() => new Map<string, NbpRateResult | null>());
    const backfillWrites: Promise<unknown>[] = [];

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

  // 1. Documents (all active statuses: PAID & UNPAID), matched by saleDate (fallback issuedOn)
  for (const doc of activeDocs) {
    const rate = (doc.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(doc.exchangeRate) || fallbackEurRate) : 1;
    for (const alloc of doc.codeAllocations || []) {
      const code = alloc.linkedCode || alloc.code;
      if (!code) continue;
      const baseAmount = getDocumentAllocationAmount(doc, alloc, isGrossMode);
      if (!baseAmount) continue;
      addActual(code, round2(baseAmount * rate));
    }
  }

  // 2. Delegations (expenses + diems split codes)
  for (const del of parsedDelegations) {
    const delDate = (del.settledDate || del.startDate || del.receivedDate || '').substring(0, 10);
    if (asOfDate && delDate && delDate > asOfDate) continue;

    const expAmount = round2((Number(del.ticketsAmount) || 0) + (Number(del.otherExpensesAmount) || 0));
    const expCode = del.expensesBudgetCode || del.travelBudgetCode;
    if (expCode && expAmount !== 0) {
      addActual(expCode, expAmount);
    }

    const diemAmount = round2(Number(del.diemAmount) || 0);
    const diemCode = del.diemsBudgetCode || del.diemBudgetCode || budget.diemsBudgetLineCode;
    if (diemCode && diemAmount !== 0) {
      addActual(diemCode, diemAmount);
    }
  }

  // 3. Direct-coded Bank Transactions (ONLY when no documents/delegations/settlements are linked)
  for (const tx of directCodedTxs) {
    const rate = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(tx.exchangeRate) || fallbackEurRate) : 1;
    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        const spAmt = Math.abs(Number(sp.amount) || 0);
        if (sp.code && spAmt > 0) {
          addActual(sp.code, round2(spAmt * rate));
        }
      }
    } else if (tx.directBudgetCode) {
      const txAmt = Math.abs(Number(tx.amount) || 0);
      if (txAmt > 0) {
        addActual(tx.directBudgetCode, round2(txAmt * rate));
      }
    }
  }

  // Apply actuals onto budget tree
  const applyToNodes = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined) => {
    for (const node of items || []) {
      if (isBudgetLine(node)) {
        const key = (node.code || '').trim().toLowerCase();
        node.actualAmount = key ? round2(actualByKey.get(key) || 0) : 0;
      } else if (isBudgetGroup(node)) {
        applyToNodes(node.items);
      }
    }
  };
  for (const cat of budget.categories || []) {
    applyToNodes(cat.revenues?.items);
    applyToNodes(cat.expenses?.items);
  }

  budget.recalculateTotals();
  return budget;
}
