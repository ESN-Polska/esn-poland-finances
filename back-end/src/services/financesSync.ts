import { DynamoDB } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { BankTransactionRecord, TransactionSettlement } from '../models/cashflow-transaction.model';
import { DelegationRecord } from '../models/subledgers.model';

export interface FinancesSyncTables {
  documents: string;
  transactions: string;
  subledgers: string;
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function recomputeDocumentPaymentState(doc: DocumentRecord): DocumentRecord {
  const txPaidSum = (doc.linkedTransactions || []).reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
  const advancePaid =
    doc.paymentOrigin === 'ADVANCE' && (doc.linkedAdvanceId || doc.advanceId)
      ? Number(doc.linkedAdvanceAmount) || doc.grossAmount
      : 0;
  doc.paidAmount = round2(txPaidSum + advancePaid);
  doc.isPaid =
    ((doc.linkedTransactions || []).length > 0 || Boolean(doc.linkedAdvanceId || doc.advanceId)) &&
    doc.paidAmount >= doc.grossAmount &&
    doc.grossAmount > 0;

  if (doc.status !== 'CANCELLED' && doc.status !== 'DRAFT') {
    doc.status = doc.isPaid ? 'PAID' : doc.paidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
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

      // Linking a document supersedes direct budget-line coding on this transaction
      tx.directBudgetCode = undefined;
      tx.directCodeSplits = [];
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

      tx.directBudgetCode = undefined;
      tx.directCodeSplits = [];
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

    const doc = new DocumentRecord(rawDoc);
    const nextLinked = (doc.linkedTransactions || []).filter((lt) => lt.txId !== txId);
    const allocAmount = nextDocAllocations.get(docId) || 0;

    if (allocAmount > 0 && nextTx) {
      nextLinked.push({
        txId,
        amount: allocAmount,
        date: nextTx.bookingDate || nextTx.operationDate || '',
        counterparty: nextTx.partyName || '',
        transferTitle: nextTx.transferTitle || ''
      });
      if (!doc.linkedAdvanceId && !doc.advanceId) {
        doc.paymentOrigin = 'TRANSACTIONS';
      }
    }

    doc.linkedTransactions = nextLinked;
    recomputeDocumentPaymentState(doc);
    doc.updatedAt = new Date().toISOString();

    await ddb.put({
      TableName: tables.documents,
      Item: JSON.parse(JSON.stringify(doc))
    });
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
}
