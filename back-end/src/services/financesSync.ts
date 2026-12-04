import { DynamoDB } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { BankTransactionRecord, TransactionSettlement } from '../models/cashflow-transaction.model';
import { FiscalDailyReport, FiscalMonthlyReport } from '../models/fiscal-report.model';
import { AdvanceDocumentSummary, AdvanceRecord, DelegationRecord } from '../models/subledgers.model';

export interface FinancesSyncTables {
  documents: string;
  transactions: string;
  subledgers: string;
  budgets?: string;
  fiscalReports?: string;
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function recomputeDocumentPaymentState(doc: DocumentRecord): DocumentRecord {
  const txPaidSum = (doc.linkedTransactions || []).reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
  const isAdvanceSettled =
    doc.paymentOrigin === 'ADVANCE' && Boolean(doc.linkedAdvanceId || doc.advanceId);
  const advancePaid = isAdvanceSettled
    ? Number(doc.linkedAdvanceAmount) || doc.grossAmount
    : 0;
  doc.paidAmount = round2(txPaidSum + advancePaid);
  const paidMatchesGross = doc.grossAmount > 0 && Math.abs(doc.paidAmount - doc.grossAmount) <= 0.01;
  const isOverpaid = !isAdvanceSettled && doc.grossAmount > 0 && doc.paidAmount > doc.grossAmount + 0.01;
  doc.isPaid =
    ((doc.linkedTransactions || []).length > 0 && paidMatchesGross) ||
    (isAdvanceSettled && doc.grossAmount > 0);

  if (doc.status !== 'CANCELLED' && doc.status !== 'DRAFT') {
    doc.status = isOverpaid
      ? 'DISCREPANCY'
      : doc.isPaid
      ? 'PAID'
      : doc.paidAmount > 0
      ? 'PARTIALLY_PAID'
      : 'UNPAID';
  }
  return doc;
}

/**
 * Synchronizes a saved or deleted DocumentRecord's linkedTransactions into each referenced BankTransactionRecord.settlements.
 */
export async function syncDocumentToTransactions(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null
): Promise<void> {
  const docId = nextDoc?.id || prevDoc?.id;
  if (!docId) return;

  const affectedTxIds = new Set<string>();
  for (const lt of prevDoc?.linkedTransactions || []) {
    if (lt?.txId) affectedTxIds.add(lt.txId);
  }
  for (const lt of nextDoc?.linkedTransactions || []) {
    if (lt?.txId) affectedTxIds.add(lt.txId);
  }
  if (affectedTxIds.size === 0) return;

  const isDocActive = Boolean(nextDoc && nextDoc.status !== 'CANCELLED' && nextDoc.status !== 'DRAFT');
  const nextLinksByTx = new Map<string, number>();
  if (isDocActive && nextDoc) {
    for (const lt of nextDoc.linkedTransactions || []) {
      if (lt?.txId && (Number(lt.amount) || 0) > 0) {
        nextLinksByTx.set(lt.txId, round2((nextLinksByTx.get(lt.txId) || 0) + Number(lt.amount)));
      }
    }
  }

  for (const txId of Array.from(affectedTxIds)) {
    const rawTx = await ddb.get({ TableName: tables.transactions, Key: { id: txId } }).catch(() => null);
    if (!rawTx) continue;

    const tx = new BankTransactionRecord(rawTx);
    const filtered = (tx.settlements || []).filter(
      (s) => !(s.targetType === 'DOCUMENT' && s.targetId === docId)
    );

    const linkedAmt = nextLinksByTx.get(txId) || 0;
    if (linkedAmt > 0 && nextDoc) {
      const partyNote =
        nextDoc.documentType === 'REVENUE'
          ? nextDoc.issuedTo || nextDoc.issuedBy
          : nextDoc.issuedBy;
      const newSettlement: TransactionSettlement = {
        settlementId: `set_doc_${docId}`,
        targetType: 'DOCUMENT',
        targetId: docId,
        targetLabel: nextDoc.invoiceNumber || nextDoc.ksefNumber || docId,
        allocatedAmount: linkedAmt,
        notes: partyNote || ''
      };
      filtered.push(newSettlement);

      // Clear legacy single directBudgetCode if no explicit multi-split breakdown exists
      if (!tx.directCodeSplits || tx.directCodeSplits.length === 0) {
        tx.directBudgetCode = undefined;
      }
      tx.isBankFeeOrInterest = false;
    }

    const updatedTx = new BankTransactionRecord({
      ...tx,
      settlements: filtered,
      directBudgetCode: tx.directBudgetCode || '',
      directCodeSplits: tx.directCodeSplits || [],
      updatedAt: new Date().toISOString()
    });

    await ddb.put({
      TableName: tables.transactions,
      Item: JSON.parse(JSON.stringify(updatedTx))
    });
  }
}

/**
 * Synchronizes a saved or deleted DelegationRecord's payoutTxId into the linked BankTransactionRecord.settlements.
 */
export async function syncDelegationToTransaction(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDel: DelegationRecord | null,
  nextDel: DelegationRecord | null
): Promise<void> {
  const delId = nextDel?.id || prevDel?.id;
  if (!delId) return;

  const affectedTxIds = new Set<string>();
  if (prevDel?.payoutTxId) affectedTxIds.add(prevDel.payoutTxId);
  if (nextDel?.payoutTxId) affectedTxIds.add(nextDel.payoutTxId);
  if (affectedTxIds.size === 0) return;

  for (const txId of Array.from(affectedTxIds)) {
    const rawTx = await ddb.get({ TableName: tables.transactions, Key: { id: txId } }).catch(() => null);
    if (!rawTx) continue;

    const tx = new BankTransactionRecord(rawTx);
    const filtered = (tx.settlements || []).filter(
      (s) => !(s.targetType === 'DELEGATION' && s.targetId === delId)
    );

    if (nextDel && nextDel.payoutTxId === txId) {
      const delAmount = round2(
        Number(nextDel.totalSettledAmount || nextDel.requestedTotalAmount) || Math.abs(tx.amount) || 0
      );
      const label = nextDel.sequenceNumber
        ? `Delegacja ${nextDel.sequenceNumber}`
        : nextDel.recipientName || 'Delegacja';
      const note = [nextDel.recipientName, nextDel.destination].filter(Boolean).join(' • ');

      filtered.push({
        settlementId: `set_del_${delId}`,
        targetType: 'DELEGATION',
        targetId: delId,
        targetLabel: label,
        allocatedAmount: delAmount,
        notes: note
      });

      if (!tx.directCodeSplits || tx.directCodeSplits.length === 0) {
        tx.directBudgetCode = undefined;
      }
      tx.isBankFeeOrInterest = false;
    }

    const updatedTx = new BankTransactionRecord({
      ...tx,
      settlements: filtered,
      directBudgetCode: tx.directBudgetCode || '',
      directCodeSplits: tx.directCodeSplits || [],
      updatedAt: new Date().toISOString()
    });

    await ddb.put({
      TableName: tables.transactions,
      Item: JSON.parse(JSON.stringify(updatedTx))
    });
  }
}

/**
 * Synchronizes a saved or cleared BankTransactionRecord back to referenced Documents and Delegations.
 */
export async function syncTransactionToTargets(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevTx: BankTransactionRecord | null,
  nextTx: BankTransactionRecord | null
): Promise<void> {
  const txId = nextTx?.id || prevTx?.id;
  if (!txId) return;

  // 1. Sync Documents
  const affectedDocIds = new Set<string>();
  for (const s of prevTx?.settlements || []) {
    if (s.targetType === 'DOCUMENT' && s.targetId) affectedDocIds.add(s.targetId);
  }
  for (const s of nextTx?.settlements || []) {
    if (s.targetType === 'DOCUMENT' && s.targetId) affectedDocIds.add(s.targetId);
  }

  const nextDocAllocations = new Map<string, number>();
  if (nextTx) {
    for (const s of nextTx.settlements || []) {
      if (s.targetType === 'DOCUMENT' && s.targetId && (Number(s.allocatedAmount) || 0) > 0) {
        nextDocAllocations.set(
          s.targetId,
          round2((nextDocAllocations.get(s.targetId) || 0) + Number(s.allocatedAmount))
        );
      }
    }
  }

  for (const docId of Array.from(affectedDocIds)) {
    const rawDoc = await ddb.get({ TableName: tables.documents, Key: { id: docId } }).catch(() => null);
    if (!rawDoc) continue;

    const prevDocSnapshot = new DocumentRecord(rawDoc);
    const doc = new DocumentRecord(rawDoc);
    const nextLinked = (doc.linkedTransactions || []).filter((lt) => lt.txId !== txId);
    const allocAmount = nextDocAllocations.get(docId) || 0;
    let convertedFromAdvance = false;

    if (allocAmount > 0 && nextTx) {
      nextLinked.push({
        txId,
        amount: allocAmount,
        date: nextTx.bookingDate || nextTx.operationDate || '',
        counterparty: nextTx.partyName || '',
        transferTitle: nextTx.transferTitle || ''
      });
      if (doc.paymentOrigin === 'ADVANCE') {
        doc.paymentOrigin = 'TRANSACTIONS';
        doc.advanceId = '';
        doc.linkedAdvanceId = '';
        doc.linkedAdvanceAmount = 0;
        convertedFromAdvance = true;
      }
    }

    doc.linkedTransactions = nextLinked;
    recomputeDocumentPaymentState(doc);
    doc.updatedAt = new Date().toISOString();

    await ddb.put({
      TableName: tables.documents,
      Item: JSON.parse(JSON.stringify(doc))
    });

    if (convertedFromAdvance) {
      await syncDocumentToAdvances(ddb, tables, prevDocSnapshot, doc);
    }
  }

  // 2. Sync Delegations
  const affectedDelIds = new Set<string>();
  for (const s of prevTx?.settlements || []) {
    if (s.targetType === 'DELEGATION' && s.targetId) affectedDelIds.add(s.targetId);
  }
  for (const s of nextTx?.settlements || []) {
    if (s.targetType === 'DELEGATION' && s.targetId) affectedDelIds.add(s.targetId);
  }

  const nextDelIds = new Set<string>();
  if (nextTx) {
    for (const s of nextTx.settlements || []) {
      if (s.targetType === 'DELEGATION' && s.targetId) nextDelIds.add(s.targetId);
    }
  }

  for (const delId of Array.from(affectedDelIds)) {
    const rawDel = await ddb.get({ TableName: tables.subledgers, Key: { id: delId } }).catch(() => null);
    if (!rawDel || rawDel.subledgerType !== 'delegations') continue;

    const previousPayoutTxId = rawDel.payoutTxId || '';
    if (nextDelIds.has(delId)) {
      rawDel.payoutTxId = txId;
      // If this delegation previously pointed to another transaction, clean that old tx too
      if (previousPayoutTxId && previousPayoutTxId !== txId) {
        const oldTxRaw = await ddb
          .get({ TableName: tables.transactions, Key: { id: previousPayoutTxId } })
          .catch(() => null);
        if (oldTxRaw) {
          const oldTx = new BankTransactionRecord(oldTxRaw);
          oldTx.settlements = (oldTx.settlements || []).filter(
            (s) => !(s.targetType === 'DELEGATION' && s.targetId === delId)
          );
          const refreshedOldTx = new BankTransactionRecord({
            ...oldTx,
            updatedAt: new Date().toISOString()
          });
          await ddb.put({
            TableName: tables.transactions,
            Item: JSON.parse(JSON.stringify(refreshedOldTx))
          });
        }
      }
    } else if (previousPayoutTxId === txId) {
      rawDel.payoutTxId = '';
    }

    rawDel.updatedAt = new Date().toISOString();
    await ddb.put({
      TableName: tables.subledgers,
      Item: rawDel
    });
  }

  // 3. Sync Advances
  const affectedAdvIds = new Set<string>();
  for (const s of prevTx?.settlements || []) {
    if (s.targetType === 'ADVANCE' && s.targetId) affectedAdvIds.add(s.targetId);
  }
  for (const s of nextTx?.settlements || []) {
    if (s.targetType === 'ADVANCE' && s.targetId) affectedAdvIds.add(s.targetId);
  }

  const nextAdvSettlements = new Map<string, TransactionSettlement>();
  if (nextTx) {
    for (const s of nextTx.settlements || []) {
      if (s.targetType === 'ADVANCE' && s.targetId) {
        nextAdvSettlements.set(s.targetId, s);
      }
    }
  }

  for (const advId of Array.from(affectedAdvIds)) {
    const rawAdv = await ddb.get({ TableName: tables.subledgers, Key: { id: advId } }).catch(() => null);
    if (!rawAdv || rawAdv.subledgerType !== 'advances') continue;

    const adv = new AdvanceRecord(rawAdv);
    const activeSettlement = nextAdvSettlements.get(advId);
    const txBookingDate = (nextTx?.bookingDate || nextTx?.operationDate || '').substring(0, 10);

    if (activeSettlement && nextTx) {
      const sid = activeSettlement.settlementId || '';
      const isReturnInflow = (Number(nextTx.amount) || 0) > 0;
      const isExplicitSettlement = sid.startsWith('set_adv_set_');
      const isExplicitPayout = sid.startsWith('set_adv_out_');

      const assignAsSettlement =
        isExplicitSettlement ||
        (!isExplicitPayout &&
          (isReturnInflow ||
            (Boolean(adv.payoutTxId) && adv.payoutTxId !== txId) ||
            adv.remainingBalance < -0.005));

      const prevTxToClear = assignAsSettlement ? adv.settlementTxId : adv.payoutTxId;
      if (prevTxToClear && prevTxToClear !== txId) {
        await removeAdvanceSettlementFromTx(ddb, tables.transactions, prevTxToClear, advId, assignAsSettlement ? 'set_adv_set_' : 'set_adv_out_');
      }

      if (assignAsSettlement) {
        adv.settlementTxId = txId;
        if (!adv.settledDate && txBookingDate) {
          adv.settledDate = txBookingDate;
        }
        adv.isSettled = true;
      } else {
        adv.payoutTxId = txId;
      }
    } else {
      if (adv.payoutTxId === txId) {
        adv.payoutTxId = '';
      }
      if (adv.settlementTxId === txId) {
        adv.settlementTxId = '';
        const isExactZero =
          adv.payoutGrossAmount > 0 &&
          adv.usedGrossAmount > 0 &&
          Math.abs(adv.remainingBalance) <= 0.005;
        if (!isExactZero) {
          adv.isSettled = false;
        }
      }
    }

    const updatedAdv = {
      ...rawAdv,
      ...JSON.parse(JSON.stringify(adv)),
      subledgerType: 'advances',
      updatedAt: new Date().toISOString()
    };
    await ddb.put({
      TableName: tables.subledgers,
      Item: updatedAdv
    });
  }

  // 4. Sync Fiscal Daily Reports (with fallback for legacy monthly targetIds)
  if (tables.fiscalReports) {
    const affectedFiscalTargets = new Set<string>();
    for (const s of prevTx?.settlements || []) {
      if (s.targetType === 'FISCAL_DAILY_REPORT' && s.targetId) affectedFiscalTargets.add(s.targetId);
    }
    for (const s of nextTx?.settlements || []) {
      if (s.targetType === 'FISCAL_DAILY_REPORT' && s.targetId) affectedFiscalTargets.add(s.targetId);
    }

    if (affectedFiscalTargets.size > 0) {
      const nextFiscalAllocations = new Map<string, number>();
      if (nextTx) {
        for (const s of nextTx.settlements || []) {
          if (s.targetType === 'FISCAL_DAILY_REPORT' && s.targetId && (Number(s.allocatedAmount) || 0) > 0) {
            nextFiscalAllocations.set(
              s.targetId,
              round2((nextFiscalAllocations.get(s.targetId) || 0) + Number(s.allocatedAmount))
            );
          }
        }
      }

      // Group affected targetIds by monthly report ID so each monthly document is fetched/written once
      const targetsByMonth = new Map<string, string[]>();
      const bareDailyTargets: string[] = [];

      for (const targetId of Array.from(affectedFiscalTargets)) {
        const sepIdx = targetId.indexOf('::');
        if (sepIdx > 0) {
          const monthId = targetId.substring(0, sepIdx);
          const list = targetsByMonth.get(monthId) || [];
          list.push(targetId);
          targetsByMonth.set(monthId, list);
        } else {
          const rawMonth = await ddb.get({ TableName: tables.fiscalReports, Key: { id: targetId } }).catch(() => null);
          if (rawMonth) {
            const list = targetsByMonth.get(targetId) || [];
            list.push(targetId);
            targetsByMonth.set(targetId, list);
          } else {
            bareDailyTargets.push(targetId);
          }
        }
      }

      if (bareDailyTargets.length > 0 && typeof (ddb as any).scan === 'function') {
        const allFiscal: any[] = await (ddb as any).scan({ TableName: tables.fiscalReports }).catch(() => []);
        for (const bareId of bareDailyTargets) {
          const owner = (allFiscal || []).find(
            (r: any) => Array.isArray(r?.dailyReports) && r.dailyReports.some((dr: any) => dr?.id === bareId)
          );
          if (owner?.id) {
            const list = targetsByMonth.get(owner.id) || [];
            list.push(`${owner.id}::${bareId}`);
            // Preserve allocation amount lookup under the bare targetId too
            if (nextFiscalAllocations.has(bareId) && !nextFiscalAllocations.has(`${owner.id}::${bareId}`)) {
              nextFiscalAllocations.set(`${owner.id}::${bareId}`, nextFiscalAllocations.get(bareId)!);
            }
            targetsByMonth.set(owner.id, list);
          }
        }
      }

      for (const [monthId, targetIds] of Array.from(targetsByMonth.entries())) {
        const rawReport = await ddb.get({ TableName: tables.fiscalReports, Key: { id: monthId } }).catch(() => null);
        if (!rawReport) continue;

        const report = new FiscalMonthlyReport(rawReport);
        let monthlyLinked = [...(report.linkedTransactions || [])];

        for (const targetId of targetIds) {
          const sepIdx = targetId.indexOf('::');
          const dailyId = sepIdx > 0 ? targetId.substring(sepIdx + 2) : '';
          const allocAmount = nextFiscalAllocations.get(targetId) || 0;

          if (dailyId) {
            const dr = (report.dailyReports || []).find((item) => item.id === dailyId);
            if (!dr) continue;
            const nextDrLinked = (dr.linkedTransactions || []).filter((lt) => lt.txId !== txId);
            if (allocAmount > 0 && nextTx) {
              nextDrLinked.push({
                txId,
                amount: allocAmount,
                date: nextTx.bookingDate || nextTx.operationDate || '',
                counterparty: nextTx.partyName || '',
                transferTitle: nextTx.transferTitle || '',
                dailyReportId: dr.id
              });
            }
            dr.linkedTransactions = nextDrLinked;
            // Remove any stale monthly entry for this transaction if linked at daily level
            monthlyLinked = monthlyLinked.filter((lt) => lt.txId !== txId);
          } else {
            // Legacy monthly report link target
            monthlyLinked = monthlyLinked.filter((lt) => lt.txId !== txId);
            if (allocAmount > 0 && nextTx) {
              monthlyLinked.push({
                txId,
                amount: allocAmount,
                date: nextTx.bookingDate || nextTx.operationDate || '',
                counterparty: nextTx.partyName || '',
                transferTitle: nextTx.transferTitle || ''
              });
            }
          }
        }

        const refreshed = new FiscalMonthlyReport({
          ...rawReport,
          ...JSON.parse(JSON.stringify(report)),
          linkedTransactions: monthlyLinked,
          updatedAt: new Date().toISOString()
        });

        await ddb.put({
          TableName: tables.fiscalReports,
          Item: JSON.parse(JSON.stringify(refreshed))
        });
      }
    }
  }
}

async function removeAdvanceSettlementFromTx(
  ddb: DynamoDB,
  transactionsTable: string,
  txId: string,
  advId: string,
  sidPrefix: string
): Promise<void> {
  const oldTxRaw = await ddb.get({ TableName: transactionsTable, Key: { id: txId } }).catch(() => null);
  if (!oldTxRaw) return;
  const oldTx = new BankTransactionRecord(oldTxRaw);
  const filtered = (oldTx.settlements || []).filter(
    (s) => !(s.targetType === 'ADVANCE' && s.targetId === advId && (!sidPrefix || (s.settlementId || '').startsWith(sidPrefix) || !(s.settlementId || '').startsWith('set_adv_')))
  );
  if (filtered.length === (oldTx.settlements || []).length) return;
  const refreshed = new BankTransactionRecord({
    ...oldTx,
    settlements: filtered,
    updatedAt: new Date().toISOString()
  });
  await ddb.put({
    TableName: transactionsTable,
    Item: JSON.parse(JSON.stringify(refreshed))
  });
}

/**
 * Synchronizes a saved or deleted AdvanceRecord's payoutTxId and settlementTxId
 * into the referenced BankTransactionRecord.settlements.
 */
export async function syncAdvanceToTransactions(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevAdv: AdvanceRecord | null,
  nextAdv: AdvanceRecord | null
): Promise<void> {
  const advId = nextAdv?.id || prevAdv?.id;
  if (!advId) return;

  const affectedTxIds = new Set<string>();
  if (prevAdv?.payoutTxId) affectedTxIds.add(prevAdv.payoutTxId);
  if (prevAdv?.settlementTxId) affectedTxIds.add(prevAdv.settlementTxId);
  if (nextAdv?.payoutTxId) affectedTxIds.add(nextAdv.payoutTxId);
  if (nextAdv?.settlementTxId) affectedTxIds.add(nextAdv.settlementTxId);
  if (affectedTxIds.size === 0) return;

  for (const txId of Array.from(affectedTxIds)) {
    const rawTx = await ddb.get({ TableName: tables.transactions, Key: { id: txId } }).catch(() => null);
    if (!rawTx) continue;

    const tx = new BankTransactionRecord(rawTx);
    const filtered = (tx.settlements || []).filter(
      (s) => !(s.targetType === 'ADVANCE' && s.targetId === advId)
    );

    if (nextAdv) {
      const advLabel = nextAdv.advanceNumber
        ? `Zaliczka ${nextAdv.advanceNumber}`
        : nextAdv.recipientName || 'Zaliczka';

      if (nextAdv.payoutTxId === txId) {
        const payoutAmt = round2(Number(nextAdv.payoutGrossAmount) || Math.abs(tx.amount) || 0);
        filtered.push({
          settlementId: `set_adv_out_${advId}`,
          targetType: 'ADVANCE',
          targetId: advId,
          targetLabel: advLabel,
          allocatedAmount: payoutAmt,
          notes: ['Wypłata', nextAdv.recipientName, nextAdv.purpose].filter(Boolean).join(' • ')
        });
        if (!tx.directCodeSplits || tx.directCodeSplits.length === 0) {
          tx.directBudgetCode = undefined;
        }
        tx.isBankFeeOrInterest = false;
      }

      if (nextAdv.settlementTxId === txId) {
        const setAmt = round2(Math.abs(Number(nextAdv.remainingBalance) || 0) || Math.abs(tx.amount) || 0);
        const opPrefix = nextAdv.operationType === 'TOP_UP' ? 'Dopłata' : 'Zwrot';
        filtered.push({
          settlementId: `set_adv_set_${advId}`,
          targetType: 'ADVANCE',
          targetId: advId,
          targetLabel: advLabel,
          allocatedAmount: setAmt,
          notes: [opPrefix, nextAdv.recipientName].filter(Boolean).join(' • ')
        });
        if (!tx.directCodeSplits || tx.directCodeSplits.length === 0) {
          tx.directBudgetCode = undefined;
        }
        tx.isBankFeeOrInterest = false;
      }
    }

    const updatedTx = new BankTransactionRecord({
      ...tx,
      settlements: filtered,
      directBudgetCode: tx.directBudgetCode || '',
      directCodeSplits: tx.directCodeSplits || [],
      updatedAt: new Date().toISOString()
    });

    await ddb.put({
      TableName: tables.transactions,
      Item: JSON.parse(JSON.stringify(updatedTx))
    });
  }
}

/**
 * Synchronizes a saved FiscalMonthlyReport's daily report links (and legacy monthly links)
 * into each referenced BankTransactionRecord.settlements.
 */
export async function syncFiscalToTransactions(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevReport: FiscalMonthlyReport | null,
  nextReport: FiscalMonthlyReport | null
): Promise<void> {
  const reportId = nextReport?.id || prevReport?.id;
  if (!reportId) return;

  const affectedTxIds = new Set<string>();
  const knownDailyIds = new Set<string>();

  for (const lt of prevReport?.linkedTransactions || []) {
    if (lt?.txId) affectedTxIds.add(lt.txId);
  }
  for (const lt of nextReport?.linkedTransactions || []) {
    if (lt?.txId) affectedTxIds.add(lt.txId);
  }
  for (const dr of prevReport?.dailyReports || []) {
    if (dr?.id) knownDailyIds.add(dr.id);
    for (const lt of dr?.linkedTransactions || []) {
      if (lt?.txId) affectedTxIds.add(lt.txId);
    }
  }
  for (const dr of nextReport?.dailyReports || []) {
    if (dr?.id) knownDailyIds.add(dr.id);
    for (const lt of dr?.linkedTransactions || []) {
      if (lt?.txId) affectedTxIds.add(lt.txId);
    }
  }
  if (affectedTxIds.size === 0) return;

  const nextDailyLinksByTx = new Map<string, Array<{ dr: FiscalDailyReport; amount: number }>>();
  if (nextReport) {
    for (const dr of nextReport.dailyReports || []) {
      if (!dr?.id) continue;
      const amtByTx = new Map<string, number>();
      for (const lt of dr.linkedTransactions || []) {
        if (lt?.txId && (Number(lt.amount) || 0) > 0) {
          amtByTx.set(lt.txId, round2((amtByTx.get(lt.txId) || 0) + Number(lt.amount)));
        }
      }
      for (const [txId, amount] of Array.from(amtByTx.entries())) {
        const list = nextDailyLinksByTx.get(txId) || [];
        list.push({ dr, amount });
        nextDailyLinksByTx.set(txId, list);
      }
    }
  }

  const nextLegacyMonthlyByTx = new Map<string, number>();
  if (nextReport) {
    for (const lt of nextReport.linkedTransactions || []) {
      if (lt?.txId && (Number(lt.amount) || 0) > 0) {
        nextLegacyMonthlyByTx.set(lt.txId, round2((nextLegacyMonthlyByTx.get(lt.txId) || 0) + Number(lt.amount)));
      }
    }
  }

  const monthPrefix = `${reportId}::`;
  for (const txId of Array.from(affectedTxIds)) {
    const rawTx = await ddb.get({ TableName: tables.transactions, Key: { id: txId } }).catch(() => null);
    if (!rawTx) continue;

    const tx = new BankTransactionRecord(rawTx);
    const filtered = (tx.settlements || []).filter((s) => {
      if (s.targetType !== 'FISCAL_DAILY_REPORT') return true;
      if (s.targetId === reportId) return false;
      if (s.targetId?.startsWith(monthPrefix)) return false;
      if (s.targetId && knownDailyIds.has(s.targetId)) return false;
      return true;
    });

    let addedAny = false;
    const dailyLinks = nextDailyLinksByTx.get(txId) || [];
    if (nextReport && dailyLinks.length > 0) {
      for (const { dr, amount } of dailyLinks) {
        const drNum = dr.reportNumber || dr.dailyReportNumber;
        const targetLabel = drNum
          ? `Raport ${drNum}`
          : dr.saleDate || dr.printDate || `${nextReport.getMonthName('pl')} ${nextReport.year}`;
        filtered.push({
          settlementId: `set_fisc_${dr.id}`,
          targetType: 'FISCAL_DAILY_REPORT',
          targetId: `${reportId}::${dr.id}`,
          targetLabel,
          allocatedAmount: amount,
          notes: [dr.saleDate || dr.printDate, dr.notes].filter(Boolean).join(' • ')
        });
        addedAny = true;
      }
    }

    const legacyAmt = nextLegacyMonthlyByTx.get(txId) || 0;
    if (legacyAmt > 0 && nextReport) {
      filtered.push({
        settlementId: `set_fisc_${reportId}`,
        targetType: 'FISCAL_DAILY_REPORT',
        targetId: reportId,
        targetLabel: `${nextReport.getMonthName('pl')} ${nextReport.year}`,
        allocatedAmount: legacyAmt
      });
      addedAny = true;
    }

    if (addedAny) {
      if (!tx.directCodeSplits || tx.directCodeSplits.length === 0) {
        tx.directBudgetCode = undefined;
      }
      tx.isBankFeeOrInterest = false;
    }

    const updatedTx = new BankTransactionRecord({
      ...tx,
      settlements: filtered,
      directBudgetCode: tx.directBudgetCode || '',
      directCodeSplits: tx.directCodeSplits || [],
      updatedAt: new Date().toISOString()
    });

    await ddb.put({
      TableName: tables.transactions,
      Item: JSON.parse(JSON.stringify(updatedTx))
    });
  }
}

/**
 * Recomputes settledDocumentIds, settledDocumentSummaries, usedGrossAmount, usedNetAmount,
 * remainingBalance, operationType, and isSettled on any AdvanceRecord referenced by prevDoc or nextDoc.
 */
export async function syncDocumentToAdvances(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null
): Promise<void> {
  const affectedAdvIds = new Set<string>();
  const prevAdvId = prevDoc?.paymentOrigin === 'ADVANCE' ? (prevDoc.linkedAdvanceId || prevDoc.advanceId) : '';
  const nextAdvId = nextDoc?.paymentOrigin === 'ADVANCE' ? (nextDoc.linkedAdvanceId || nextDoc.advanceId) : '';
  if (prevAdvId) affectedAdvIds.add(prevAdvId);
  if (nextAdvId) affectedAdvIds.add(nextAdvId);
  if (affectedAdvIds.size === 0) return;

  for (const advId of Array.from(affectedAdvIds)) {
    const rawAdv = await ddb.get({ TableName: tables.subledgers, Key: { id: advId } }).catch(() => null);
    if (!rawAdv || rawAdv.subledgerType !== 'advances') continue;

    const adv = new AdvanceRecord(rawAdv);
    const yearsToQuery = Array.from(
      new Set(
        [adv.year - 1, adv.year, adv.year + 1, prevDoc?.year, nextDoc?.year].filter(
          (y): y is number => typeof y === 'number' && !isNaN(y) && y > 1990
        )
      )
    );

    let fallbackRate = 1;
    if (tables.budgets && adv.year) {
      const budgetRaw = await ddb.get({ TableName: tables.budgets, Key: { year: adv.year } }).catch(() => null);
      fallbackRate = Number(budgetRaw?.openingBalances?.eurExchangeRate) || 1;
    }

    const yearQueries = await Promise.all(
      yearsToQuery.map((yr) =>
        ddb
          .query({
            TableName: tables.documents,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': yr }
          })
          .catch(() => [])
      )
    );

    const docMap = new Map<string, DocumentRecord>();
    for (const rawList of yearQueries) {
      for (const rawD of rawList || []) {
        if (!rawD?.id || docMap.has(rawD.id)) continue;
        docMap.set(rawD.id, new DocumentRecord(rawD));
      }
    }

    const matchedDocs = Array.from(docMap.values())
      .filter(
        (d) =>
          d.status !== 'CANCELLED' &&
          d.status !== 'DRAFT' &&
          d.paymentOrigin === 'ADVANCE' &&
          (d.linkedAdvanceId === advId || d.advanceId === advId)
      )
      .sort((a, b) => (b.issuedOn || '').localeCompare(a.issuedOn || ''));

    const recomputed = applyDocsSummaryToAdvance(adv, matchedDocs, fallbackRate);
    const updatedAdv = {
      ...rawAdv,
      ...JSON.parse(JSON.stringify(recomputed)),
      subledgerType: 'advances',
      updatedAt: new Date().toISOString()
    };

    await ddb.put({
      TableName: tables.subledgers,
      Item: updatedAdv
    });
  }
}

export function applyDocsSummaryToAdvance(
  adv: AdvanceRecord,
  matchedDocs: DocumentRecord[],
  fallbackEurRate: number = 1
): AdvanceRecord {
  let usedGross = 0;
  let usedNet = 0;
  const summaries: AdvanceDocumentSummary[] = [];

  for (const d of matchedDocs) {
    const rate = (d.currency || 'PLN').toUpperCase() === 'EUR' ? (Number(d.exchangeRate) || fallbackEurRate) : 1;
    const allocOrig = Number(d.linkedAdvanceAmount) || Number(d.grossAmount) || 0;
    const netOrig =
      d.grossAmount > 0 ? round2((allocOrig / d.grossAmount) * (Number(d.netAmount) || 0)) : Number(d.netAmount) || 0;

    usedGross = round2(usedGross + round2(allocOrig * rate));
    usedNet = round2(usedNet + round2(netOrig * rate));

    summaries.push({
      id: d.id,
      invoiceNumber: d.invoiceNumber || d.ksefNumber || d.id,
      issuedBy: d.issuedBy || '',
      issuedOn: d.issuedOn || '',
      grossAmount: Number(d.grossAmount) || 0,
      netAmount: Number(d.netAmount) || 0,
      currency: d.currency || 'PLN',
      allocatedAmount: round2(allocOrig)
    });
  }

  const remaining = round2((Number(adv.payoutGrossAmount) || 0) - usedGross);
  const isExactZero = (Number(adv.payoutGrossAmount) || 0) > 0 && usedGross > 0 && Math.abs(remaining) <= 0.005;
  const hasSettlementTx = Boolean(adv.settlementTxId);

  adv.settledDocumentIds = matchedDocs.map((d) => d.id);
  adv.settledDocumentSummaries = summaries;
  adv.usedGrossAmount = usedGross;
  adv.usedNetAmount = usedNet;
  adv.remainingBalance = remaining;
  adv.operationType = remaining > 0.005 ? 'RETURN' : remaining < -0.005 ? 'TOP_UP' : 'ZERO';

  if (isExactZero || hasSettlementTx) {
    adv.isSettled = true;
  } else if (!hasSettlementTx && adv.isSettled && Math.abs(remaining) > 0.005) {
    // Re-open if an exact-zero advance had its documents edited and has no manual settlement tx
    adv.isSettled = Boolean(adv.settledDate);
  } else {
    adv.isSettled = Boolean(adv.isSettled);
  }

  return adv;
}
