import { DynamoDB, HandledError } from 'idea-aws';
import {
  CorrectionGroupMemberSummary,
  DocumentCompensationLink,
  DocumentRecord,
  DocumentRelationItem,
  DocumentRelationRole,
  computeDocumentAdvancePaid,
  computeDocumentPaymentSummary,
  getSignedDocumentCashPaid,
  round2,
  sanitizeDocumentRecordForDynamo
} from '../models/accounting-document.model';
import { Configurations } from '../models/configurations.model';
import { BankTransactionRecord, TransactionSettlement } from '../models/cashflow-transaction.model';
import { FiscalDailyReport, FiscalMonthlyReport } from '../models/fiscal-report.model';
import {
  AdvanceDelegationSummary,
  AdvanceDocumentSummary,
  AdvanceRecord,
  DelegationDocumentSummary,
  DelegationRecord,
  DocumentCompensationRecord,
  GrantRecord,
  getCompensationEffectiveDate
} from '../models/subledgers.model';
import { GrantCurrency } from '../models/grant-execution.util';
import { querySubledgersByType } from '../utils/ddbHelpers';
import { assertYearOpenForMutation } from './closedYearGuard';

export interface FinancesSyncTables {
  documents: string;
  transactions: string;
  subledgers: string;
  budgets?: string;
  fiscalReports?: string;
}

export type FinancesSyncConfigurationsInput =
  | Configurations
  | { isYearClosed?: (yr: number) => boolean }
  | { configurations?: Configurations | { isYearClosed?: (yr: number) => boolean } };

function resolveSyncConfigurations(
  input?: FinancesSyncConfigurationsInput
): { isYearClosed?: (yr: number) => boolean } | undefined {
  if (!input) return undefined;
  if (typeof input === 'object' && 'configurations' in input) {
    return input.configurations;
  }
  return input as { isYearClosed?: (yr: number) => boolean };
}

export function recomputeDocumentPaymentState(doc: DocumentRecord): DocumentRecord {
  const summary = computeDocumentPaymentSummary(doc);
  doc.compensatedAmount = summary.compensatedAmount;
  doc.paidAmount = summary.paidAmount;
  doc.effectiveGrossAmount = summary.effectiveGrossAmount;
  doc.correctionAdjustmentAmount = summary.correctionAdjustmentAmount;
  doc.isPaid = summary.isPaid;
  doc.status = summary.status;
  return doc;
}

/**
 * Synchronizes a saved or deleted DocumentRecord's linkedTransactions into each referenced BankTransactionRecord.settlements.
 */
export async function syncDocumentToTransactions(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null,
  configurations?: { isYearClosed?: (yr: number) => boolean }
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
    if (rawTx.year && configurations?.isYearClosed?.(Number(rawTx.year))) {
      // Never mutate bank transactions belonging to a closed financial year
      continue;
    }

    const tx = new BankTransactionRecord(rawTx);
    const prevSettlement = (tx.settlements || []).find(
      (s) => s.targetType === 'DOCUMENT' && s.targetId === docId
    );
    const filtered = (tx.settlements || []).filter(
      (s) => !(s.targetType === 'DOCUMENT' && s.targetId === docId)
    );

    const linkedAmt = nextLinksByTx.get(txId) || 0;
    if (linkedAmt > 0 && nextDoc) {
      const partyNote =
        nextDoc.documentType === 'REVENUE'
          ? nextDoc.issuedTo || nextDoc.issuedBy
          : nextDoc.issuedBy;
      const txCurr = (tx.currency || 'PLN').toUpperCase();
      const docCurr = (nextDoc.currency || 'PLN').toUpperCase();
      const isCrossCurrency = txCurr !== docCurr;

      let txAllocatedAmt = linkedAmt;
      let targetAllocatedAmt: number | undefined;
      let targetCurr: string | undefined;

      if (isCrossCurrency) {
        targetAllocatedAmt = linkedAmt;
        targetCurr = docCurr;
        if (prevSettlement && (Number(prevSettlement.allocatedAmount) || 0) > 0) {
          txAllocatedAmt = round2(prevSettlement.allocatedAmount);
        } else {
          const fxRate = Number(tx.exchangeRate) || Number(nextDoc.exchangeRate) || 0;
          if (fxRate > 0) {
            txAllocatedAmt =
              docCurr === 'PLN' && txCurr === 'EUR'
                ? round2(linkedAmt / fxRate)
                : docCurr === 'EUR' && txCurr === 'PLN'
                ? round2(linkedAmt * fxRate)
                : linkedAmt;
          }
        }
      }

      const newSettlement: TransactionSettlement = {
        settlementId: `set_doc_${docId}`,
        targetType: 'DOCUMENT',
        targetId: docId,
        targetLabel: nextDoc.invoiceNumber || nextDoc.ksefNumber || docId,
        allocatedAmount: txAllocatedAmt,
        ...(targetAllocatedAmt !== undefined ? { targetAllocatedAmount: targetAllocatedAmt } : {}),
        ...(targetCurr ? { targetCurrency: targetCurr } : {}),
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
  nextDel: DelegationRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  const delId = nextDel?.id || prevDel?.id;
  if (!delId) return;

  const affectedTxIds = new Set<string>();
  if (prevDel?.payoutTxId) affectedTxIds.add(prevDel.payoutTxId);
  if (nextDel?.payoutTxId) affectedTxIds.add(nextDel.payoutTxId);
  if (affectedTxIds.size === 0) return;

  for (const txId of Array.from(affectedTxIds)) {
    const rawTx = await ddb.get({ TableName: tables.transactions, Key: { id: txId } }).catch(() => null);
    if (!rawTx) continue;
    if (rawTx.year && configs?.isYearClosed?.(Number(rawTx.year))) continue;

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

function formatPairedTxLabel(tx: BankTransactionRecord): string {
  const rawDate = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
  const formattedDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? `${rawDate.slice(8, 10)}.${rawDate.slice(5, 7)}.${rawDate.slice(0, 4)}`
    : rawDate;
  const primary = (tx.cashOperationNumber || '').trim() || formattedDate;
  const details = (tx.partyName || tx.transferTitle || '').trim();
  return [primary, details].filter(Boolean).join(' • ') || tx.id || 'Transakcja';
}

function getPairedTransactionTargets(
  prevTx: BankTransactionRecord | null,
  nextTx: BankTransactionRecord | null
): {
  txId: string;
  affectedTxIds: Set<string>;
  nextLinks: Map<string, { allocatedAmount: number; targetAllocatedAmount?: number; targetCurrency?: string; notes: string }>;
} {
  const txId = nextTx?.id || prevTx?.id || '';
  const affectedTxIds = new Set<string>();
  const nextLinks = new Map<
    string,
    { allocatedAmount: number; targetAllocatedAmount?: number; targetCurrency?: string; notes: string }
  >();
  if (!txId) {
    return { txId, affectedTxIds, nextLinks };
  }

  for (const s of prevTx?.settlements || []) {
    if (s.targetType === 'BANK_TRANSACTION' && s.targetId && s.targetId !== txId) {
      affectedTxIds.add(s.targetId);
    }
  }
  for (const s of nextTx?.settlements || []) {
    if (s.targetType === 'BANK_TRANSACTION' && s.targetId && s.targetId !== txId) {
      affectedTxIds.add(s.targetId);
    }
  }

  if (nextTx) {
    for (const s of nextTx.settlements || []) {
      const allocAmt = round2(Number(s.allocatedAmount) || 0);
      if (s.targetType === 'BANK_TRANSACTION' && s.targetId && s.targetId !== txId && allocAmt > 0) {
        const existing = nextLinks.get(s.targetId);
        const targetAmt = round2(Number(s.targetAllocatedAmount) || 0);
        const cleanNotes = (s.notes || '').trim();
        nextLinks.set(s.targetId, {
          allocatedAmount: round2((existing?.allocatedAmount || 0) + allocAmt),
          ...(existing?.targetAllocatedAmount || targetAmt > 0
            ? { targetAllocatedAmount: round2((existing?.targetAllocatedAmount || 0) + targetAmt) }
            : {}),
          targetCurrency: s.targetCurrency || existing?.targetCurrency,
          notes: existing?.notes || cleanNotes
        });
      }
    }
  }

  return { txId, affectedTxIds, nextLinks };
}

/**
 * Validates before persistence that all counterpart bank transactions touched by a transaction
 * save/delete belong to open (non-archived) years.
 */
export async function validateTransactionSyncTargetYears(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevTx: BankTransactionRecord | null,
  nextTx: BankTransactionRecord | null,
  configurations?: FinancesSyncConfigurationsInput,
  onStatusCode?: (status: number) => void
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  if (!configs) return;
  const { affectedTxIds } = getPairedTransactionTargets(prevTx, nextTx);
  for (const otherId of Array.from(affectedTxIds)) {
    const rawOther = await ddb.get({ TableName: tables.transactions, Key: { id: otherId } }).catch(() => null);
    if (!rawOther) continue;
    const otherTx = new BankTransactionRecord(rawOther);
    assertYearOpenForMutation(configs, otherTx.year, onStatusCode);
  }
}

/**
 * Synchronizes a saved or cleared BankTransactionRecord back to referenced Documents, Delegations,
 * Advances, Fiscal Reports, and paired opposite Bank Transactions.
 */
export async function syncTransactionToTargets(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevTx: BankTransactionRecord | null,
  nextTx: BankTransactionRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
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
      const effectiveTargetAmt =
        Number(s.targetAllocatedAmount) > 0 ? Number(s.targetAllocatedAmount) : Number(s.allocatedAmount);
      if (s.targetType === 'DOCUMENT' && s.targetId && effectiveTargetAmt > 0) {
        nextDocAllocations.set(
          s.targetId,
          round2((nextDocAllocations.get(s.targetId) || 0) + effectiveTargetAmt)
        );
      }
    }
  }

  const affectedGroupSeeds = new Set<string>();
  for (const docId of Array.from(affectedDocIds)) {
    const rawDoc = await ddb.get({ TableName: tables.documents, Key: { id: docId } }).catch(() => null);
    if (!rawDoc) continue;
    if (rawDoc.year && configs?.isYearClosed?.(Number(rawDoc.year))) continue;

    const prevDocSnapshot = new DocumentRecord(rawDoc);
    const doc = new DocumentRecord(rawDoc);
    const nextLinked = (doc.linkedTransactions || []).filter((lt) => lt.txId !== txId);
    const allocAmount = nextDocAllocations.get(docId) || 0;
    let convertedFromAdvance = false;
    let convertedFromDelegation = false;

    if (allocAmount > 0 && nextTx) {
      nextLinked.push({
        txId,
        amount: allocAmount,
        txDirection: nextTx.direction,
        date: nextTx.bookingDate || nextTx.operationDate || '',
        counterparty: nextTx.partyName || '',
        transferTitle: nextTx.transferTitle || ''
      });
      if (doc.paymentOrigin === 'ADVANCE') {
        const remainingAfterComp = Math.max(
          0,
          round2((Number(doc.grossAmount) || 0) - (Number(doc.compensatedAmount) || 0))
        );
        const advPaid = computeDocumentAdvancePaid(doc);
        const isPartialAdvance =
          Boolean(doc.linkedAdvanceId || doc.advanceId) &&
          advPaid > 0 &&
          advPaid < remainingAfterComp - 0.01;
        if (!isPartialAdvance) {
          doc.paymentOrigin = 'TRANSACTIONS';
          doc.advanceId = '';
          doc.linkedAdvanceId = '';
          doc.linkedAdvanceAmount = 0;
          convertedFromAdvance = true;
        }
      } else if (doc.paymentOrigin === 'DELEGATION') {
        doc.paymentOrigin = 'TRANSACTIONS';
        doc.delegationId = '';
        doc.linkedDelegationId = '';
        convertedFromDelegation = true;
      }
    }

    doc.linkedTransactions = nextLinked;
    recomputeDocumentPaymentState(doc);
    doc.updatedAt = new Date().toISOString();

    await ddb.put({
      TableName: tables.documents,
      Item: JSON.parse(JSON.stringify(doc))
    });

    if (doc.correctionGroupId || (doc.documentRelations || []).some((r) => r.role !== 'REFERENCE')) {
      affectedGroupSeeds.add(doc.id);
    }

    if (convertedFromAdvance) {
      await syncDocumentToAdvances(ddb, tables, prevDocSnapshot, doc, configs);
    }
    if (convertedFromDelegation) {
      await syncDocumentToDelegations(ddb, tables, prevDocSnapshot, doc, configs);
    }
  }

  if (affectedGroupSeeds.size > 0) {
    await recomputeCorrectionGroupsForSeeds(
      ddb,
      tables,
      Array.from(affectedGroupSeeds),
      undefined,
      configs as Configurations | undefined
    );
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
    if (rawDel.year && configs?.isYearClosed?.(Number(rawDel.year))) continue;

    const previousPayoutTxId = rawDel.payoutTxId || '';
    if (nextDelIds.has(delId)) {
      rawDel.payoutTxId = txId;
      // If this delegation previously pointed to another transaction, clean that old tx too
      if (previousPayoutTxId && previousPayoutTxId !== txId) {
        const oldTxRaw = await ddb
          .get({ TableName: tables.transactions, Key: { id: previousPayoutTxId } })
          .catch(() => null);
        if (oldTxRaw && !(oldTxRaw.year && configs?.isYearClosed?.(Number(oldTxRaw.year)))) {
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
    if (rawAdv.year && configs?.isYearClosed?.(Number(rawAdv.year))) continue;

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
        await removeAdvanceSettlementFromTx(
          ddb,
          tables.transactions,
          prevTxToClear,
          advId,
          assignAsSettlement ? 'set_adv_set_' : 'set_adv_out_',
          configs
        );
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
          adv.settledDate = '';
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
          const effectiveTargetAmt =
            Number(s.targetAllocatedAmount) > 0 ? Number(s.targetAllocatedAmount) : Number(s.allocatedAmount);
          if (s.targetType === 'FISCAL_DAILY_REPORT' && s.targetId && effectiveTargetAmt > 0) {
            nextFiscalAllocations.set(
              s.targetId,
              round2((nextFiscalAllocations.get(s.targetId) || 0) + effectiveTargetAmt)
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
        if (rawReport.year && configs?.isYearClosed?.(Number(rawReport.year))) continue;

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

  // 5. Sync Paired Bank Transactions (e.g. refunds, mistaken transfers, own-account FX transfers)
  const { affectedTxIds: affectedPairedTxIds, nextLinks: nextPairedTxLinks } =
    getPairedTransactionTargets(prevTx, nextTx);
  for (const otherId of Array.from(affectedPairedTxIds)) {
    const rawOther = await ddb.get({ TableName: tables.transactions, Key: { id: otherId } }).catch(() => null);
    if (!rawOther) continue;

    const otherTx = new BankTransactionRecord(rawOther);
    const prevReciprocal = (otherTx.settlements || []).find(
      (s) => s.targetType === 'BANK_TRANSACTION' && s.targetId === txId
    );
    const filteredOtherSettlements = (otherTx.settlements || []).filter(
      (s) => !(s.targetType === 'BANK_TRANSACTION' && s.targetId === txId)
    );

    const link = nextPairedTxLinks.get(otherId);
    if (link && link.allocatedAmount > 0 && nextTx) {
      if (configs) {
        assertYearOpenForMutation(configs, otherTx.year);
      }
      const nextCurr = (nextTx.currency || 'PLN').toUpperCase();
      const otherCurr = (otherTx.currency || 'PLN').toUpperCase();
      const isCross = nextCurr !== otherCurr;

      const reciprocalAlloc = isCross
        ? round2(
            Number(link.targetAllocatedAmount) > 0
              ? Number(link.targetAllocatedAmount)
              : Number(prevReciprocal?.allocatedAmount) > 0
              ? Number(prevReciprocal!.allocatedAmount)
              : link.allocatedAmount
          )
        : link.allocatedAmount;

      const reciprocalNotes =
        (link.notes || '').trim() ||
        (prevReciprocal?.notes || '').trim() ||
        (nextTx.transferTitle || '').trim();

      filteredOtherSettlements.push({
        settlementId: `set_tx_${txId}`,
        targetType: 'BANK_TRANSACTION',
        targetId: txId,
        targetLabel: formatPairedTxLabel(nextTx),
        allocatedAmount: reciprocalAlloc,
        ...(isCross ? { targetAllocatedAmount: link.allocatedAmount, targetCurrency: nextCurr } : {}),
        notes: reciprocalNotes
      });

      if (!otherTx.directCodeSplits || otherTx.directCodeSplits.length === 0) {
        otherTx.directBudgetCode = undefined;
      }
      otherTx.isBankFeeOrInterest = false;
    }

    const hadReciprocalBefore = (otherTx.settlements || []).length !== filteredOtherSettlements.length || Boolean(link);
    if (!hadReciprocalBefore) continue;
    if (otherTx.year && configs?.isYearClosed?.(Number(otherTx.year))) continue;

    const refreshedOther = new BankTransactionRecord({
      ...otherTx,
      settlements: filteredOtherSettlements,
      directBudgetCode: otherTx.directBudgetCode || '',
      directCodeSplits: otherTx.directCodeSplits || [],
      updatedAt: new Date().toISOString()
    });
    await ddb.put({
      TableName: tables.transactions,
      Item: JSON.parse(JSON.stringify(refreshedOther))
    });
  }

  // 6. Sync Open Grants (payoutTxLinks): prune deleted transaction links or keep txAmount/currency fresh
  const txRemoved = Boolean(prevTx && !nextTx);
  const txFinancialsChanged = Boolean(
    prevTx &&
      nextTx &&
      (Math.abs((Number(prevTx.amount) || 0) - (Number(nextTx.amount) || 0)) > 0.005 ||
        String(prevTx.currency || 'PLN').toUpperCase() !== String(nextTx.currency || 'PLN').toUpperCase() ||
        Math.abs((Number(prevTx.exchangeRate) || 0) - (Number(nextTx.exchangeRate) || 0)) > 0.00005)
  );
  if ((txRemoved || txFinancialsChanged) && tables.subledgers && typeof (ddb as any).query === 'function') {
    const rawGrants = await querySubledgersByType(ddb, tables.subledgers, 'grants').catch(() => []);
    for (const rawGrant of rawGrants || []) {
      const links = Array.isArray(rawGrant?.payoutTxLinks) ? rawGrant.payoutTxLinks : [];
      if (!links.some((l: any) => l?.txId === txId)) continue;
      const grant = new GrantRecord(rawGrant);
      if (grant.status === 'SETTLED') continue;
      const grantEndYr = Number(String(grant.endDate || '').substring(0, 4)) || grant.year;
      const maxGrantYr = Math.max(Number(grant.year) || 0, grantEndYr || 0);
      if (maxGrantYr > 0 && configs?.isYearClosed?.(maxGrantYr)) continue;

      let nextLinks = grant.payoutTxLinks;
      if (!nextTx) {
        nextLinks = grant.payoutTxLinks.filter((l) => l.txId !== txId);
      } else {
        const nextTxCurr: GrantCurrency = String(nextTx.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
        const nextTxAmt = round2(Number(nextTx.amount) || 0);
        nextLinks = grant.payoutTxLinks.map((l) => {
          if (l.txId !== txId) return l;
          const prevTxAmt = round2(Number(l.txAmount ?? prevTx?.amount) || 0);
          const nextLink = {
            ...l,
            txAmount: nextTxAmt,
            txCurrency: nextTxCurr
          };
          if (nextTxCurr === grant.currency) {
            delete nextLink.exchangeRate;
            delete nextLink.exchangeDate;
            delete nextLink.manualExchangeRate;
            if (Math.abs((Number(l.amount) || 0) - prevTxAmt) <= 0.01) {
              nextLink.amount = nextTxAmt;
            }
          } else if (nextLink.exchangeRate && nextLink.exchangeRate > 0) {
            if (!nextLink.manualExchangeRate && nextTx.exchangeRate && nextTx.exchangeRate > 0) {
              nextLink.exchangeRate = nextTx.exchangeRate;
              nextLink.exchangeDate = nextTx.exchangeDate;
            }
            nextLink.amount =
              nextTxCurr === 'EUR' && grant.currency === 'PLN'
                ? round2(nextTxAmt * nextLink.exchangeRate)
                : round2(nextTxAmt / nextLink.exchangeRate);
          }
          return nextLink;
        });
      }

      const plainGrant: any = {
        ...JSON.parse(JSON.stringify(grant)),
        payoutTxLinks: nextLinks,
        subledgerType: 'grants',
        updatedAt: new Date().toISOString()
      };
      delete plainGrant.payoutTxSummaries;
      delete plainGrant.linkedCosts;
      delete plainGrant.linkedDocumentsCount;
      delete plainGrant.linkedDelegationsCount;
      delete plainGrant.totalFromGrantExecuted;
      delete plainGrant.totalOwnFundsExecuted;
      delete plainGrant.totalReceivedPayouts;
      for (const bi of plainGrant.budgetItems || []) {
        delete bi.fromGrantExecuted;
        delete bi.ownFundsExecuted;
        delete bi.totalExecuted;
        delete bi.remainingGrantPlanned;
      }
      await ddb.put({ TableName: tables.subledgers, Item: plainGrant });
    }
  }
}

async function removeAdvanceSettlementFromTx(
  ddb: DynamoDB,
  transactionsTable: string,
  txId: string,
  advId: string,
  sidPrefix: string,
  configs?: { isYearClosed?: (yr: number) => boolean }
): Promise<void> {
  const oldTxRaw = await ddb.get({ TableName: transactionsTable, Key: { id: txId } }).catch(() => null);
  if (!oldTxRaw) return;
  if (oldTxRaw.year && configs?.isYearClosed?.(Number(oldTxRaw.year))) return;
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
  nextAdv: AdvanceRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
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
    if (rawTx.year && configs?.isYearClosed?.(Number(rawTx.year))) continue;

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
  nextReport: FiscalMonthlyReport | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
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
    if (rawTx.year && configs?.isYearClosed?.(Number(rawTx.year))) continue;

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

async function queryDocumentsMapForYears(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  years: Array<number | undefined>
): Promise<Map<string, DocumentRecord>> {
  const uniqueYears = Array.from(
    new Set(years.filter((y): y is number => typeof y === 'number' && !isNaN(y) && y > 1990))
  );
  const yearQueries = await Promise.all(
    uniqueYears.map((yr) =>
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
  return docMap;
}

async function queryDelegationsMapForYears(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  years: Array<number | undefined>
): Promise<Map<string, DelegationRecord>> {
  const uniqueYears = Array.from(
    new Set(years.filter((y): y is number => typeof y === 'number' && !isNaN(y) && y > 1990))
  );
  const yearQueries = await Promise.all(
    uniqueYears.map((yr) =>
      ddb
        .query({
          TableName: tables.subledgers,
          IndexName: 'byYearType',
          KeyConditionExpression: '#yr = :year AND #tp = :type',
          ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
          ExpressionAttributeValues: { ':year': yr, ':type': 'delegations' }
        })
        .catch(() => [])
    )
  );

  const delMap = new Map<string, DelegationRecord>();
  for (const rawList of yearQueries) {
    for (const rawDel of rawList || []) {
      if (!rawDel?.id || delMap.has(rawDel.id)) continue;
      delMap.set(rawDel.id, new DelegationRecord(rawDel));
    }
  }
  return delMap;
}

function getDelegationEffectiveDate(d: DelegationRecord): string {
  return (d.settledDate || d.receivedDate || '').substring(0, 10);
}

function getDelegationTotalAmount(d: DelegationRecord): number {
  return round2(Number(d.totalSettledAmount || d.requestedTotalAmount) || 0);
}

function buildAdvanceDelegationSummary(
  d: DelegationRecord,
  allocatedAmount: number
): AdvanceDelegationSummary {
  const receivedDate = (d.receivedDate || '').substring(0, 10);
  return {
    id: d.id,
    sequenceNumber: d.sequenceNumber || d.id,
    recipientName: d.recipientName || '',
    purpose: d.purpose || d.destination || '',
    date: getDelegationEffectiveDate(d),
    ...(receivedDate ? { receivedDate } : {}),
    costsAmount: round2(Number(d.costsAmount) || 0),
    diemAmount: round2(Number(d.diemAmount) || 0),
    totalAmount: getDelegationTotalAmount(d),
    currency: 'PLN',
    allocatedAmount: round2(allocatedAmount)
  };
}

function buildSubledgerDocumentSummary(
  d: DocumentRecord,
  allocatedAmount: number = Number(d.grossAmount) || 0
): AdvanceDocumentSummary {
  return {
    id: d.id,
    invoiceNumber: d.invoiceNumber || d.ksefNumber || d.id,
    ...(d.ksefNumber ? { ksefNumber: d.ksefNumber } : {}),
    issuedBy: d.issuedBy || '',
    ...(d.issuedByTaxId ? { issuedByTaxId: d.issuedByTaxId } : {}),
    issuedOn: d.issuedOn || '',
    grossAmount: Number(d.grossAmount) || 0,
    netAmount: Number(d.netAmount) || 0,
    currency: d.currency || 'PLN',
    allocatedAmount: round2(allocatedAmount),
    ...(Number(d.exchangeRate) > 0 ? { exchangeRate: Number(d.exchangeRate) } : {}),
    ...(d.exchangeDate ? { exchangeDate: String(d.exchangeDate).substring(0, 10) } : {})
  };
}

async function recomputeAdvanceById(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  advId: string,
  extraYears: Array<number | undefined>,
  configs?: { isYearClosed?: (yr: number) => boolean }
): Promise<void> {
  const rawAdv = await ddb.get({ TableName: tables.subledgers, Key: { id: advId } }).catch(() => null);
  if (!rawAdv || rawAdv.subledgerType !== 'advances') return;
  if (rawAdv.year && configs?.isYearClosed?.(Number(rawAdv.year))) return;

  const adv = new AdvanceRecord(rawAdv);
  let fallbackRate = 1;
  if (tables.budgets && adv.year) {
    const budgetRaw = await ddb.get({ TableName: tables.budgets, Key: { year: adv.year } }).catch(() => null);
    fallbackRate = Number(budgetRaw?.openingBalances?.eurExchangeRate) || 1;
  }

  const years = [adv.year - 1, adv.year, adv.year + 1, ...extraYears];
  const [docMap, delMap] = await Promise.all([
    queryDocumentsMapForYears(ddb, tables, years),
    queryDelegationsMapForYears(ddb, tables, years)
  ]);

  const matchedDocs = Array.from(docMap.values())
    .filter(
      (d) =>
        d.status !== 'CANCELLED' &&
        d.status !== 'DRAFT' &&
        d.paymentOrigin === 'ADVANCE' &&
        (d.linkedAdvanceId === advId || d.advanceId === advId)
    )
    .sort((a, b) => (b.issuedOn || '').localeCompare(a.issuedOn || ''));

  const matchedDelegations = Array.from(delMap.values())
    .filter((d) => d.paymentOrigin === 'ADVANCE' && d.linkedAdvanceId === advId)
    .sort((a, b) => getDelegationEffectiveDate(b).localeCompare(getDelegationEffectiveDate(a)));

  const recomputed = applyDocsSummaryToAdvance(adv, matchedDocs, fallbackRate, matchedDelegations);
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

/**
 * Recomputes settledDocumentIds, settledDocumentSummaries, settledDelegationIds,
 * settledDelegationSummaries, usedGrossAmount, usedNetAmount, remainingBalance,
 * operationType, and isSettled on any AdvanceRecord referenced by prevDoc or nextDoc.
 */
export async function syncDocumentToAdvances(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  const affectedAdvIds = new Set<string>();
  const prevAdvId = prevDoc?.paymentOrigin === 'ADVANCE' ? (prevDoc.linkedAdvanceId || prevDoc.advanceId) : '';
  const nextAdvId = nextDoc?.paymentOrigin === 'ADVANCE' ? (nextDoc.linkedAdvanceId || nextDoc.advanceId) : '';
  if (prevAdvId) affectedAdvIds.add(prevAdvId);
  if (nextAdvId) affectedAdvIds.add(nextAdvId);
  if (affectedAdvIds.size === 0) return;

  for (const advId of Array.from(affectedAdvIds)) {
    await recomputeAdvanceById(ddb, tables, advId, [prevDoc?.year, nextDoc?.year], configs);
  }
}

/**
 * Recomputes settledDelegationIds, settledDelegationSummaries, settledDocumentIds,
 * settledDocumentSummaries, usedGrossAmount, usedNetAmount, remainingBalance,
 * operationType, and isSettled on any AdvanceRecord referenced by prevDel or nextDel.
 */
export async function syncDelegationToAdvances(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDel: DelegationRecord | null,
  nextDel: DelegationRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  const affectedAdvIds = new Set<string>();
  const prevAdvId = prevDel?.paymentOrigin === 'ADVANCE' ? (prevDel.linkedAdvanceId || '') : '';
  const nextAdvId = nextDel?.paymentOrigin === 'ADVANCE' ? (nextDel.linkedAdvanceId || '') : '';
  if (prevAdvId) affectedAdvIds.add(prevAdvId);
  if (nextAdvId) affectedAdvIds.add(nextAdvId);
  if (affectedAdvIds.size === 0) return;

  for (const advId of Array.from(affectedAdvIds)) {
    await recomputeAdvanceById(ddb, tables, advId, [prevDel?.year, nextDel?.year], configs);
  }
}

/**
 * When an AdvanceRecord is deleted, resets any DelegationRecord referencing it
 * back to TRANSACTIONS payment origin.
 */
export async function unlinkDeletedAdvanceFromDelegations(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  deletedAdv: AdvanceRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  if (!deletedAdv?.id) return;
  const advId = deletedAdv.id;
  const delMap = await queryDelegationsMapForYears(ddb, tables, [
    deletedAdv.year - 1,
    deletedAdv.year,
    deletedAdv.year + 1
  ]);

  const affectedDels = new Map<string, DelegationRecord>();
  for (const id of deletedAdv.settledDelegationIds || []) {
    const fromMap = delMap.get(id);
    if (fromMap) {
      affectedDels.set(id, fromMap);
    } else {
      const rawDel = await ddb.get({ TableName: tables.subledgers, Key: { id } }).catch(() => null);
      if (rawDel && rawDel.subledgerType === 'delegations') {
        affectedDels.set(id, new DelegationRecord(rawDel));
      }
    }
  }
  for (const d of Array.from(delMap.values())) {
    if (d.paymentOrigin === 'ADVANCE' && d.linkedAdvanceId === advId) {
      affectedDels.set(d.id, d);
    }
  }

  for (const del of Array.from(affectedDels.values())) {
    if (del.year && configs?.isYearClosed?.(Number(del.year))) continue;
    if (del.paymentOrigin === 'ADVANCE' && del.linkedAdvanceId === advId) {
      del.paymentOrigin = 'TRANSACTIONS';
      del.linkedAdvanceId = '';
      del.linkedAdvanceAmount = 0;
      const rawExisting = await ddb.get({ TableName: tables.subledgers, Key: { id: del.id } }).catch(() => null);
      if (!rawExisting || rawExisting.subledgerType !== 'delegations') continue;
      const updatedDel: any = {
        ...rawExisting,
        paymentOrigin: 'TRANSACTIONS',
        linkedAdvanceId: '',
        linkedAdvanceAmount: 0,
        subledgerType: 'delegations',
        updatedAt: new Date().toISOString()
      };
      delete updatedDel.linkedAdvanceSummary;
      await ddb.put({
        TableName: tables.subledgers,
        Item: updatedDel
      });
    }
  }
}

/**
 * When an AdvanceRecord is deleted, resets any DocumentRecord referencing it
 * back to TRANSACTIONS payment origin and recomputes its payment state.
 */
export async function unlinkDeletedAdvanceFromDocuments(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  deletedAdv: AdvanceRecord | null,
  configurations?: FinancesSyncConfigurationsInput,
  extraYears: Array<number | undefined> = []
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  if (!deletedAdv?.id) return;
  const advId = deletedAdv.id;
  const summaryYears = (deletedAdv.settledDocumentSummaries || [])
    .map((s) => {
      const m = String(s?.issuedOn || '').match(/^(\d{4})-/);
      return m ? parseInt(m[1], 10) : undefined;
    });
  const docMap = await queryDocumentsMapForYears(ddb, tables, [
    deletedAdv.year - 1,
    deletedAdv.year,
    deletedAdv.year + 1,
    ...summaryYears,
    ...extraYears
  ]);

  const affectedDocs = new Map<string, DocumentRecord>();
  for (const id of deletedAdv.settledDocumentIds || []) {
    const fromMap = docMap.get(id);
    if (fromMap) {
      affectedDocs.set(id, fromMap);
    } else {
      const rawDoc = await ddb.get({ TableName: tables.documents, Key: { id } }).catch(() => null);
      if (rawDoc) affectedDocs.set(id, new DocumentRecord(rawDoc));
    }
  }
  for (const d of Array.from(docMap.values())) {
    if (
      d.paymentOrigin === 'ADVANCE' &&
      (d.linkedAdvanceId === advId || d.advanceId === advId)
    ) {
      affectedDocs.set(d.id, d);
    }
  }

  const affectedGroupSeeds = new Set<string>();
  const nowIso = new Date().toISOString();
  for (const doc of Array.from(affectedDocs.values())) {
    if (doc.year && configs?.isYearClosed?.(Number(doc.year))) continue;
    if (
      doc.paymentOrigin === 'ADVANCE' &&
      (doc.linkedAdvanceId === advId || doc.advanceId === advId)
    ) {
      doc.paymentOrigin = 'TRANSACTIONS';
      doc.advanceId = '';
      doc.linkedAdvanceId = '';
      doc.linkedAdvanceAmount = 0;
      recomputeDocumentPaymentState(doc);
      doc.updatedAt = nowIso;
      await ddb.put({
        TableName: tables.documents,
        Item: sanitizeDocumentRecordForDynamo(JSON.parse(JSON.stringify(doc)))
      });
      if (doc.correctionGroupId || (doc.documentRelations || []).some((r) => r.role !== 'REFERENCE')) {
        affectedGroupSeeds.add(doc.id);
      }
    }
  }

  if (affectedGroupSeeds.size > 0) {
    await recomputeCorrectionGroupsForSeeds(
      ddb,
      tables,
      Array.from(affectedGroupSeeds),
      undefined,
      configs as Configurations | undefined
    );
  }
}

export function applyDocsSummaryToAdvance(
  adv: AdvanceRecord,
  matchedDocs: DocumentRecord[],
  fallbackEurRate: number = 1,
  matchedDelegations: DelegationRecord[] = []
): AdvanceRecord {
  let usedGross = 0;
  let usedNet = 0;
  const summaries: AdvanceDocumentSummary[] = [];

  const advCurr = (adv.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  const safeFallbackRate = Number(fallbackEurRate) > 0 ? Number(fallbackEurRate) : 1;

  for (const d of matchedDocs) {
    const docCurr = (d.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
    const docRate = Number(d.exchangeRate) > 0 ? Number(d.exchangeRate) : safeFallbackRate;
    // Express allocated document amounts in the advance's own currency:
    // - PLN advance: PLN docs 1:1, EUR docs multiplied by PLN/EUR rate
    // - EUR advance: EUR docs 1:1, PLN docs divided by PLN/EUR rate
    const factor =
      advCurr === docCurr
        ? 1
        : advCurr === 'PLN'
          ? docRate
          : docRate > 0
            ? 1 / docRate
            : 1;
    const compAmt = Number(d.compensatedAmount) || 0;
    const remainingAfterComp = Math.max(0, round2((Number(d.grossAmount) || 0) - compAmt));
    const explicitAlloc = Number(d.linkedAdvanceAmount) || 0;
    const rawAlloc =
      explicitAlloc > 0
        ? Math.min(round2(explicitAlloc), remainingAfterComp)
        : remainingAfterComp;
    const allocOrig = rawAlloc;
    const netOrig =
      d.grossAmount > 0 ? round2((allocOrig / d.grossAmount) * (Number(d.netAmount) || 0)) : Number(d.netAmount) || 0;

    usedGross = round2(usedGross + round2(allocOrig * factor));
    usedNet = round2(usedNet + round2(netOrig * factor));

    summaries.push(buildSubledgerDocumentSummary(d, allocOrig));
  }

  // Delegations are PLN-only and may only link to PLN advances (no VAT: gross === net).
  const isPlnAdvance = (adv.currency || 'PLN').toUpperCase() === 'PLN';
  const delSummaries: AdvanceDelegationSummary[] = [];
  if (isPlnAdvance) {
    for (const del of matchedDelegations || []) {
      const delTotal = getDelegationTotalAmount(del);
      const rawAlloc = Number(del.linkedAdvanceAmount) || 0;
      const allocPln = rawAlloc > 0 ? Math.min(round2(rawAlloc), delTotal) : delTotal;
      usedGross = round2(usedGross + allocPln);
      usedNet = round2(usedNet + allocPln);
      delSummaries.push(buildAdvanceDelegationSummary(del, allocPln));
    }
  }

  const remaining = round2((Number(adv.payoutGrossAmount) || 0) - usedGross);
  const isExactZero = (Number(adv.payoutGrossAmount) || 0) > 0 && usedGross > 0 && Math.abs(remaining) <= 0.005;
  const hasSettlementTx = Boolean(adv.settlementTxId);

  adv.settledDocumentIds = matchedDocs.map((d) => d.id);
  adv.settledDocumentSummaries = summaries;
  adv.settledDelegationIds = isPlnAdvance ? (matchedDelegations || []).map((d) => d.id) : [];
  adv.settledDelegationSummaries = delSummaries;
  adv.usedGrossAmount = usedGross;
  adv.usedNetAmount = usedNet;
  adv.remainingBalance = remaining;
  adv.operationType = remaining > 0.005 ? 'RETURN' : remaining < -0.005 ? 'TOP_UP' : 'ZERO';

  if (isExactZero || hasSettlementTx) {
    adv.isSettled = true;
  } else if (!hasSettlementTx && adv.isSettled && Math.abs(remaining) > 0.005) {
    // Re-open if an exact-zero advance had its documents/delegations edited and has no manual settlement tx
    adv.isSettled = Boolean(adv.settledDate);
  } else {
    adv.isSettled = Boolean(adv.isSettled);
  }

  return adv;
}

/**
 * Recomputes derived linkedDocumentIds and linkedDocumentSummaries on any DelegationRecord
 * referenced by prevDoc or nextDoc (one-way source of truth: Document -> Delegation).
 */
export async function syncDocumentToDelegations(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  const affectedDelIds = new Set<string>();
  const prevDelId = prevDoc?.paymentOrigin === 'DELEGATION' ? (prevDoc.linkedDelegationId || prevDoc.delegationId) : '';
  const nextDelId = nextDoc?.paymentOrigin === 'DELEGATION' ? (nextDoc.linkedDelegationId || nextDoc.delegationId) : '';
  if (prevDelId) affectedDelIds.add(prevDelId);
  if (nextDelId) affectedDelIds.add(nextDelId);
  if (affectedDelIds.size === 0) return;

  for (const delId of Array.from(affectedDelIds)) {
    const rawDel = await ddb.get({ TableName: tables.subledgers, Key: { id: delId } }).catch(() => null);
    if (!rawDel || rawDel.subledgerType !== 'delegations') continue;
    if (rawDel.year && configs?.isYearClosed?.(Number(rawDel.year))) continue;

    const del = new DelegationRecord(rawDel);
    const docMap = await queryDocumentsMapForYears(ddb, tables, [
      del.year - 1,
      del.year,
      del.year + 1,
      prevDoc?.year,
      nextDoc?.year
    ]);
    if (nextDoc?.id) {
      docMap.set(nextDoc.id, nextDoc);
    }

    const matchedDocs = Array.from(docMap.values())
      .filter(
        (d) =>
          d.status !== 'CANCELLED' &&
          d.status !== 'DRAFT' &&
          d.paymentOrigin === 'DELEGATION' &&
          (d.linkedDelegationId === delId || d.delegationId === delId)
      )
      .sort((a, b) => (b.issuedOn || '').localeCompare(a.issuedOn || ''));

    const summaries: DelegationDocumentSummary[] = matchedDocs.map((d) =>
      buildSubledgerDocumentSummary(d, Number(d.grossAmount) || 0)
    );

    const updatedDel = {
      ...rawDel,
      linkedDocumentIds: matchedDocs.map((d) => d.id),
      linkedDocumentSummaries: summaries,
      subledgerType: 'delegations',
      updatedAt: new Date().toISOString()
    };

    await ddb.put({
      TableName: tables.subledgers,
      Item: updatedDel
    });
  }
}

/**
 * When a DelegationRecord is deleted, resets any DocumentRecord referencing it
 * back to TRANSACTIONS payment origin and recomputes its payment state.
 */
export async function unlinkDeletedDelegationFromDocuments(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  deletedDel: DelegationRecord | null,
  configurations?: FinancesSyncConfigurationsInput
): Promise<void> {
  const configs = resolveSyncConfigurations(configurations);
  if (!deletedDel?.id) return;
  const delId = deletedDel.id;
  const docMap = await queryDocumentsMapForYears(ddb, tables, [
    deletedDel.year - 1,
    deletedDel.year,
    deletedDel.year + 1
  ]);

  const affectedDocs = new Map<string, DocumentRecord>();
  for (const id of deletedDel.linkedDocumentIds || []) {
    const fromMap = docMap.get(id);
    if (fromMap) {
      affectedDocs.set(id, fromMap);
    } else {
      const rawDoc = await ddb.get({ TableName: tables.documents, Key: { id } }).catch(() => null);
      if (rawDoc) affectedDocs.set(id, new DocumentRecord(rawDoc));
    }
  }
  for (const d of Array.from(docMap.values())) {
    if (d.paymentOrigin === 'DELEGATION' && (d.linkedDelegationId === delId || d.delegationId === delId)) {
      affectedDocs.set(d.id, d);
    }
  }

  for (const doc of Array.from(affectedDocs.values())) {
    if (doc.year && configs?.isYearClosed?.(Number(doc.year))) continue;
    if (doc.paymentOrigin === 'DELEGATION' && (doc.linkedDelegationId === delId || doc.delegationId === delId)) {
      doc.paymentOrigin = 'TRANSACTIONS';
      doc.delegationId = '';
      doc.linkedDelegationId = '';
      recomputeDocumentPaymentState(doc);
      doc.updatedAt = new Date().toISOString();
      await ddb.put({
        TableName: tables.documents,
        Item: JSON.parse(JSON.stringify(doc))
      });
    }
  }
}

// ==========================================
// 8. DOCUMENT RELATIONS (CORRECTIONS / CHAINS) & COMPENSATIONS
// ==========================================

function reciprocalRoleFor(role: DocumentRelationRole): DocumentRelationRole {
  if (role === 'CORRECTION_OF') return 'CORRECTED_BY';
  if (role === 'CORRECTED_BY') return 'CORRECTION_OF';
  return 'REFERENCE';
}

function buildRelationSummaryItem(
  role: DocumentRelationRole,
  target: DocumentRecord,
  affectsPayableBalance: boolean,
  relationId?: string,
  notes?: string
): DocumentRelationItem {
  return {
    relationId: relationId || `rel_${target.id}_${role}`,
    role,
    targetDocId: target.id,
    targetInvoiceNumber: target.invoiceNumber || target.ksefNumber || target.id,
    targetKsefNumber: target.ksefNumber || '',
    targetYear: target.year,
    targetIssuedOn: target.issuedOn || '',
    targetGrossAmount: Number(target.grossAmount) || 0,
    affectsPayableBalance: role === 'REFERENCE' ? false : affectsPayableBalance,
    ...(notes ? { notes } : {})
  };
}

function computeDocIndividualNetPaid(doc: DocumentRecord): number {
  const txSum = getSignedDocumentCashPaid(doc.documentType, doc.linkedTransactions);
  const isDelegationSettled =
    doc.paymentOrigin === 'DELEGATION' && Boolean(doc.linkedDelegationId || doc.delegationId);
  const advPaid = computeDocumentAdvancePaid(doc);
  const delPaid = isDelegationSettled ? Number(doc.grossAmount) || 0 : 0;
  const compPaid = round2(
    (doc.linkedCompensations || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0)
  );
  return round2(txSum + advPaid + delPaid + compPaid);
}

async function wouldCreateCorrectionCycle(
  fromId: string,
  toId: string,
  loadDoc: (id: string) => Promise<DocumentRecord | null>
): Promise<boolean> {
  if (!fromId || !toId || fromId === toId) return true;
  const visited = new Set<string>();
  const queue = [toId];
  while (queue.length > 0) {
    const currId = queue.shift()!;
    if (currId === fromId) return true;
    if (visited.has(currId)) continue;
    visited.add(currId);
    const doc = await loadDoc(currId);
    if (!doc) continue;
    for (const rel of doc.documentRelations || []) {
      if (rel.role === 'CORRECTION_OF' && rel.targetDocId) {
        queue.push(rel.targetDocId);
      }
    }
  }
  return false;
}

/**
 * Recomputes connected components across active CORRECTION_OF / CORRECTED_BY edges starting
 * from `seedIds`, assigns shared correctionGroupId, correctionGroupMembers, groupTargetGrossAmount,
 * groupNetPaidAmount, and persists updated states across all component members.
 */
export async function recomputeCorrectionGroupsForSeeds(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  seedIds: string[],
  preloaded?: Map<string, DocumentRecord>,
  configurations?: Configurations,
  onStatusCode?: (status: number) => void
): Promise<Map<string, DocumentRecord>> {
  const cache = new Map<string, DocumentRecord>(preloaded || []);
  const loadDoc = async (id: string): Promise<DocumentRecord | null> => {
    if (!id) return null;
    if (cache.has(id)) return cache.get(id)!;
    const raw = await ddb.get({ TableName: tables.documents, Key: { id } }).catch(() => null);
    if (!raw) return null;
    const doc = new DocumentRecord(raw);
    cache.set(id, doc);
    return doc;
  };

  const processed = new Set<string>();

  for (const seedId of seedIds) {
    if (!seedId || processed.has(seedId)) continue;
    const startDoc = await loadDoc(seedId);
    if (!startDoc || startDoc.status === 'CANCELLED' || startDoc.status === 'DRAFT') {
      processed.add(seedId);
      continue;
    }

    const componentDocs = new Map<string, DocumentRecord>();
    const queue = [seedId];

    while (queue.length > 0) {
      const currId = queue.shift()!;
      if (componentDocs.has(currId)) continue;
      const curr = await loadDoc(currId);
      if (!curr || curr.status === 'CANCELLED' || curr.status === 'DRAFT') continue;
      componentDocs.set(currId, curr);
      processed.add(currId);

      for (const rel of curr.documentRelations || []) {
        if (
          (rel.role === 'CORRECTION_OF' || rel.role === 'CORRECTED_BY') &&
          rel.affectsPayableBalance !== false &&
          rel.targetDocId &&
          !componentDocs.has(rel.targetDocId)
        ) {
          queue.push(rel.targetDocId);
        }
      }
    }

    const membersList = Array.from(componentDocs.values());
    if (membersList.length <= 1) {
      for (const singleton of membersList) {
        if (singleton.correctionGroupId || (singleton.correctionGroupMembers?.length || 0) > 0) {
          if (configurations) assertYearOpenForMutation(configurations, singleton.year, onStatusCode);
          singleton.correctionGroupId = '';
          singleton.correctionGroupMembers = [];
          singleton.groupTargetGrossAmount = undefined;
          singleton.groupNetPaidAmount = undefined;
          recomputeDocumentPaymentState(singleton);
          singleton.updatedAt = new Date().toISOString();
          await ddb.put({
            TableName: tables.documents,
            Item: JSON.parse(JSON.stringify(singleton))
          });
        }
      }
      continue;
    }

    if (configurations) {
      for (const m of membersList) {
        assertYearOpenForMutation(configurations, m.year, onStatusCode);
      }
    }

    const rootCandidates = membersList
      .filter(
        (m) =>
          !(m.documentRelations || []).some(
            (r) => r.role === 'CORRECTION_OF' && r.affectsPayableBalance !== false && componentDocs.has(r.targetDocId)
          )
      )
      .sort((a, b) => (a.issuedOn || '').localeCompare(b.issuedOn || '') || a.id.localeCompare(b.id));

    const sortedAll = [...membersList].sort(
      (a, b) => (a.issuedOn || '').localeCompare(b.issuedOn || '') || a.id.localeCompare(b.id)
    );
    const rootDoc = rootCandidates[0] || sortedAll[0];
    const rootId = rootDoc.id;

    const orderedMembers = [rootDoc, ...sortedAll.filter((m) => m.id !== rootId)];
    const groupMembersSummary: CorrectionGroupMemberSummary[] = orderedMembers.map((m) => ({
      docId: m.id,
      invoiceNumber: m.invoiceNumber || m.ksefNumber || m.id,
      ksefNumber: m.ksefNumber || '',
      issuedOn: m.issuedOn || '',
      year: m.year,
      grossAmount: Number(m.grossAmount) || 0,
      currency: m.currency || 'PLN',
      role: m.id === rootId ? 'ROOT' : 'CORRECTION',
      documentType: m.documentType
    }));

    const groupTargetGrossAmount = round2(
      orderedMembers.reduce((sum, m) => sum + (Number(m.grossAmount) || 0), 0)
    );
    const groupNetPaidAmount = round2(
      orderedMembers.reduce((sum, m) => sum + computeDocIndividualNetPaid(m), 0)
    );

    const nowIso = new Date().toISOString();
    for (const member of orderedMembers) {
      member.correctionGroupId = rootId;
      member.correctionGroupMembers = groupMembersSummary;
      member.groupTargetGrossAmount = groupTargetGrossAmount;
      member.groupNetPaidAmount = groupNetPaidAmount;
      recomputeDocumentPaymentState(member);
      member.updatedAt = nowIso;
      await ddb.put({
        TableName: tables.documents,
        Item: JSON.parse(JSON.stringify(member))
      });
    }
  }

  return cache;
}

/**
 * Validates relation invariants (no self-link, closedYears check, DAG cycle check) BEFORE persistence,
 * maintains reciprocal edges on referenced documents, and recomputes connected correction groups.
 */
export async function syncDocumentRelations(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null,
  options?: { configurations?: Configurations; onStatusCode?: (status: number) => void }
): Promise<DocumentRecord | null> {
  const docId = nextDoc?.id || prevDoc?.id;
  if (!docId) return nextDoc;

  const configs = options?.configurations;
  const onStatusCode = options?.onStatusCode;
  const cache = new Map<string, DocumentRecord>();
  if (nextDoc) {
    cache.set(nextDoc.id, nextDoc);
  }

  const loadDoc = async (id: string): Promise<DocumentRecord | null> => {
    if (!id) return null;
    if (!nextDoc && id === docId) return null;
    if (cache.has(id)) return cache.get(id)!;
    const raw = await ddb.get({ TableName: tables.documents, Key: { id } }).catch(() => null);
    if (!raw) return null;
    const d = new DocumentRecord(raw);
    cache.set(id, d);
    return d;
  };

  if (nextDoc) {
    const dedup = new Map<string, DocumentRelationItem>();
    for (const rel of nextDoc.documentRelations || []) {
      const tid = String(rel.targetDocId || '').trim();
      if (!tid) continue;
      if (tid === nextDoc.id) {
        throw new HandledError('A document cannot be linked to itself.');
      }
      const targetDoc = await loadDoc(tid);
      if (!targetDoc) continue;
      if (configs) {
        assertYearOpenForMutation(configs, nextDoc.year, onStatusCode);
        assertYearOpenForMutation(configs, targetDoc.year, onStatusCode);
      }
      if (rel.role === 'CORRECTION_OF') {
        const hasCycle = await wouldCreateCorrectionCycle(nextDoc.id, tid, loadDoc);
        if (hasCycle) {
          throw new HandledError('Cyclic correction relation detected between documents.');
        }
      }
      const key = `${rel.role}:${tid}`;
      dedup.set(
        key,
        buildRelationSummaryItem(
          rel.role,
          targetDoc,
          rel.role === 'REFERENCE' ? false : rel.affectsPayableBalance !== false,
          rel.relationId,
          rel.notes
        )
      );
    }
    nextDoc.documentRelations = Array.from(dedup.values());
  }

  const affectedNeighborIds = new Set<string>();
  for (const r of prevDoc?.documentRelations || []) {
    if (r?.targetDocId) affectedNeighborIds.add(r.targetDocId);
  }
  for (const r of nextDoc?.documentRelations || []) {
    if (r?.targetDocId) affectedNeighborIds.add(r.targetDocId);
  }

  const nextEdgesByKey = new Map<string, DocumentRelationItem>();
  if (nextDoc && nextDoc.status !== 'CANCELLED' && nextDoc.status !== 'DRAFT') {
    for (const r of nextDoc.documentRelations || []) {
      if (r.targetDocId) nextEdgesByKey.set(`${r.role}:${r.targetDocId}`, r);
    }
  }

  const nowIso = new Date().toISOString();
  for (const neighborId of Array.from(affectedNeighborIds)) {
    const neighbor = await loadDoc(neighborId);
    if (!neighbor) continue;

    if (configs) {
      assertYearOpenForMutation(configs, neighbor.year, onStatusCode);
    }

    const filtered = (neighbor.documentRelations || []).filter((r) => r.targetDocId !== docId);
    if (nextDoc && nextDoc.status !== 'CANCELLED' && nextDoc.status !== 'DRAFT') {
      for (const edge of Array.from(nextEdgesByKey.values())) {
        if (edge.targetDocId !== neighborId) continue;
        const recRole = reciprocalRoleFor(edge.role);
        filtered.push(
          buildRelationSummaryItem(
            recRole,
            nextDoc,
            recRole === 'REFERENCE' ? false : edge.affectsPayableBalance !== false,
            edge.relationId ? `${edge.relationId}_rec` : undefined,
            edge.notes
          )
        );
      }
    }

    if (JSON.stringify(neighbor.documentRelations || []) !== JSON.stringify(filtered)) {
      neighbor.documentRelations = filtered;
      neighbor.updatedAt = nowIso;
      await ddb.put({
        TableName: tables.documents,
        Item: JSON.parse(JSON.stringify(neighbor))
      });
    }
  }

  if (nextDoc) {
    await ddb.put({
      TableName: tables.documents,
      Item: JSON.parse(JSON.stringify(nextDoc))
    });
  }

  const groupSeeds = Array.from(new Set([docId, ...Array.from(affectedNeighborIds)]));
  const updatedCache = await recomputeCorrectionGroupsForSeeds(ddb, tables, groupSeeds, cache, configs, onStatusCode);
  return nextDoc ? updatedCache.get(nextDoc.id) || nextDoc : null;
}

/**
 * Validates open years and currency compatibility, then synchronizes a DocumentCompensationRecord
 * across all participating COST and REVENUE documents (and their correction groups).
 */
export async function syncCompensationToDocuments(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevComp: DocumentCompensationRecord | null,
  nextComp: DocumentCompensationRecord | null,
  options?: { configurations?: Configurations; onStatusCode?: (status: number) => void }
): Promise<void> {
  const compId = nextComp?.id || prevComp?.id;
  if (!compId) return;

  const configs = options?.configurations;
  const onStatusCode = options?.onStatusCode;
  if (configs) {
    if (prevComp?.year) assertYearOpenForMutation(configs, prevComp.year, onStatusCode);
    if (nextComp?.year) assertYearOpenForMutation(configs, nextComp.year, onStatusCode);
  }

  const affectedDocIds = new Set<string>();
  for (const item of prevComp?.costItems || []) {
    if (item?.docId) affectedDocIds.add(item.docId);
  }
  for (const item of prevComp?.revenueItems || []) {
    if (item?.docId) affectedDocIds.add(item.docId);
  }
  for (const item of nextComp?.costItems || []) {
    if (item?.docId) affectedDocIds.add(item.docId);
  }
  for (const item of nextComp?.revenueItems || []) {
    if (item?.docId) affectedDocIds.add(item.docId);
  }

  const nextCostMap = new Map<string, number>();
  const nextRevMap = new Map<string, number>();

  if (nextComp) {
    for (const ci of nextComp.costItems || []) {
      if (ci.docId && ci.compensatedAmount > 0) {
        nextCostMap.set(ci.docId, round2((nextCostMap.get(ci.docId) || 0) + ci.compensatedAmount));
      }
    }
    for (const ri of nextComp.revenueItems || []) {
      if (ri.docId && ri.compensatedAmount > 0) {
        nextRevMap.set(ri.docId, round2((nextRevMap.get(ri.docId) || 0) + ri.compensatedAmount));
      }
    }
  }

  const loadedDocs = new Map<string, DocumentRecord>();
  for (const docId of Array.from(affectedDocIds)) {
    const rawDoc = await ddb.get({ TableName: tables.documents, Key: { id: docId } }).catch(() => null);
    if (!rawDoc) continue;
    const doc = new DocumentRecord(rawDoc);
    if (configs) {
      assertYearOpenForMutation(configs, doc.year, onStatusCode);
    }
    if (nextComp && (nextCostMap.has(docId) || nextRevMap.has(docId))) {
      if (doc.originalCurrency || (doc.currency || 'PLN').toUpperCase() !== (nextComp.currency || 'PLN').toUpperCase()) {
        const effectiveDocCurrency = doc.originalCurrency || doc.currency || 'PLN';
        throw new HandledError(
          `Compensation currency mismatch: ${doc.invoiceNumber || doc.id} is ${effectiveDocCurrency}, expected ${nextComp.currency}.`
        );
      }
    }
    loadedDocs.set(docId, doc);
  }

  const costDocLabels: string[] = [];
  const costDocIds: string[] = [];
  const revDocLabels: string[] = [];
  const revDocIds: string[] = [];

  if (nextComp) {
    for (const ci of nextComp.costItems || []) {
      const liveDoc = ci.docId ? loadedDocs.get(ci.docId) : undefined;
      if (liveDoc) {
        ci.invoiceNumber = liveDoc.invoiceNumber || liveDoc.ksefNumber || ci.invoiceNumber || liveDoc.id;
        ci.issuedOn = (liveDoc.issuedOn || '').substring(0, 10) || ci.issuedOn || '';
        ci.year = liveDoc.year || ci.year;
      }
      if (ci.docId && ci.compensatedAmount > 0) {
        costDocLabels.push(ci.invoiceNumber || ci.docId);
        costDocIds.push(ci.docId);
      }
    }
    for (const ri of nextComp.revenueItems || []) {
      const liveDoc = ri.docId ? loadedDocs.get(ri.docId) : undefined;
      if (liveDoc) {
        ri.invoiceNumber = liveDoc.invoiceNumber || liveDoc.ksefNumber || ri.invoiceNumber || liveDoc.id;
        ri.issuedOn = (liveDoc.issuedOn || '').substring(0, 10) || ri.issuedOn || '';
        ri.year = liveDoc.year || ri.year;
      }
      if (ri.docId && ri.compensatedAmount > 0) {
        revDocLabels.push(ri.invoiceNumber || ri.docId);
        revDocIds.push(ri.docId);
      }
    }
    nextComp.compensationDate = getCompensationEffectiveDate(nextComp) || nextComp.compensationDate;
  }

  const groupSeeds = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const [docId, doc] of Array.from(loadedDocs.entries())) {
    const filtered = (doc.linkedCompensations || []).filter((c) => c.compensationId !== compId);
    const nextAmt =
      doc.documentType === 'REVENUE' ? nextRevMap.get(docId) || 0 : nextCostMap.get(docId) || 0;

    if (nextComp && nextAmt > 0) {
      const link: DocumentCompensationLink = {
        compensationId: compId,
        ...(nextComp.compensationNumber ? { compensationNumber: nextComp.compensationNumber } : {}),
        compensationDate: getCompensationEffectiveDate(nextComp),
        amount: round2(nextAmt),
        counterpartyDocNumbers: doc.documentType === 'REVENUE' ? costDocLabels : revDocLabels,
        counterpartyDocIds: doc.documentType === 'REVENUE' ? costDocIds : revDocIds
      };
      filtered.push(link);
    }

    doc.linkedCompensations = filtered;
    recomputeDocumentPaymentState(doc);
    doc.updatedAt = nowIso;

    await ddb.put({
      TableName: tables.documents,
      Item: sanitizeDocumentRecordForDynamo(JSON.parse(JSON.stringify(doc)))
    });

    if (doc.correctionGroupId || (doc.correctionGroupMembers?.length || 0) > 0) {
      groupSeeds.add(doc.id);
    }
  }

  if (groupSeeds.size > 0) {
    await recomputeCorrectionGroupsForSeeds(ddb, tables, Array.from(groupSeeds), loadedDocs, configs);
  }
}

/**
 * Synchronizes changes on a saved DocumentRecord (such as `issuedOn`, `invoiceNumber`, or `year`)
 * back into every linked DocumentCompensationRecord, recalculates `compensationDate`, and propagates
 * the refreshed metadata to all participating documents' `linkedCompensations` summaries.
 */
export async function syncDocumentToCompensations(
  ddb: DynamoDB,
  tables: FinancesSyncTables,
  prevDoc: DocumentRecord | null,
  nextDoc: DocumentRecord | null,
  options?: { configurations?: Configurations }
): Promise<DocumentRecord | null> {
  if (!nextDoc?.id) return nextDoc;

  const compIds = new Set<string>();
  for (const c of prevDoc?.linkedCompensations || []) {
    if (c?.compensationId) compIds.add(c.compensationId);
  }
  for (const c of nextDoc.linkedCompensations || []) {
    if (c?.compensationId) compIds.add(c.compensationId);
  }
  if (compIds.size === 0) return nextDoc;

  const configs = options?.configurations;
  const nowIso = new Date().toISOString();
  const nextIssuedOn = (nextDoc.issuedOn || '').substring(0, 10);
  const nextInvoiceNum = nextDoc.invoiceNumber || nextDoc.ksefNumber || nextDoc.id;
  const nextYear = nextDoc.year;
  let selfModified = false;

  for (const compId of Array.from(compIds)) {
    const rawComp = await ddb.get({ TableName: tables.subledgers, Key: { id: compId } }).catch(() => null);
    if (!rawComp || rawComp.subledgerType !== 'compensations') continue;

    const comp = new DocumentCompensationRecord(rawComp);
    if (configs?.isYearClosed?.(comp.year)) continue;

    let compChanged = false;
    const refreshItem = (item: { docId: string; year: number; invoiceNumber: string; issuedOn?: string }) => {
      if (item.docId !== nextDoc.id) return;
      if ((item.issuedOn || '').substring(0, 10) !== nextIssuedOn) {
        item.issuedOn = nextIssuedOn;
        compChanged = true;
      }
      if (item.invoiceNumber !== nextInvoiceNum) {
        item.invoiceNumber = nextInvoiceNum;
        compChanged = true;
      }
      if (item.year !== nextYear) {
        item.year = nextYear;
        compChanged = true;
      }
    };

    for (const ci of comp.costItems || []) refreshItem(ci);
    for (const ri of comp.revenueItems || []) refreshItem(ri);

    const nextCompDate = getCompensationEffectiveDate(comp);
    if ((comp.compensationDate || '') !== nextCompDate) {
      comp.compensationDate = nextCompDate;
      compChanged = true;
    }

    if (compChanged) {
      const plainComp = {
        ...rawComp,
        ...JSON.parse(JSON.stringify(comp)),
        subledgerType: 'compensations',
        updatedAt: nowIso
      };
      await ddb.put({
        TableName: tables.subledgers,
        Item: plainComp
      });
    }

    const costDocLabels = (comp.costItems || [])
      .filter((ci) => ci.docId && ci.compensatedAmount > 0)
      .map((ci) => ci.invoiceNumber || ci.docId);
    const costDocIds = (comp.costItems || [])
      .filter((ci) => ci.docId && ci.compensatedAmount > 0)
      .map((ci) => ci.docId);
    const revDocLabels = (comp.revenueItems || [])
      .filter((ri) => ri.docId && ri.compensatedAmount > 0)
      .map((ri) => ri.invoiceNumber || ri.docId);
    const revDocIds = (comp.revenueItems || [])
      .filter((ri) => ri.docId && ri.compensatedAmount > 0)
      .map((ri) => ri.docId);

    const updateDocLink = (targetDoc: DocumentRecord): boolean => {
      let changed = false;
      const expectedNumbers = targetDoc.documentType === 'REVENUE' ? costDocLabels : revDocLabels;
      const expectedIds = targetDoc.documentType === 'REVENUE' ? costDocIds : revDocIds;
      for (const link of targetDoc.linkedCompensations || []) {
        if (link.compensationId !== compId) continue;
        if ((link.compensationDate || '') !== nextCompDate) {
          link.compensationDate = nextCompDate;
          changed = true;
        }
        if (JSON.stringify(link.counterpartyDocNumbers || []) !== JSON.stringify(expectedNumbers)) {
          link.counterpartyDocNumbers = expectedNumbers;
          changed = true;
        }
        if (JSON.stringify(link.counterpartyDocIds || []) !== JSON.stringify(expectedIds)) {
          link.counterpartyDocIds = expectedIds;
          changed = true;
        }
      }
      return changed;
    };

    if (updateDocLink(nextDoc)) {
      selfModified = true;
    }

    if (compChanged) {
      const otherDocIds = new Set<string>([...costDocIds, ...revDocIds]);
      otherDocIds.delete(nextDoc.id);
      for (const otherDocId of Array.from(otherDocIds)) {
        const rawOther = await ddb.get({ TableName: tables.documents, Key: { id: otherDocId } }).catch(() => null);
        if (!rawOther) continue;
        const otherDoc = new DocumentRecord(rawOther);
        if (configs?.isYearClosed?.(otherDoc.year)) continue;
        if (updateDocLink(otherDoc)) {
          otherDoc.updatedAt = nowIso;
          await ddb.put({
            TableName: tables.documents,
            Item: sanitizeDocumentRecordForDynamo(JSON.parse(JSON.stringify(otherDoc)))
          });
        }
      }
    }
  }

  if (selfModified) {
    nextDoc.updatedAt = nowIso;
    await ddb.put({
      TableName: tables.documents,
      Item: sanitizeDocumentRecordForDynamo(JSON.parse(JSON.stringify(nextDoc)))
    });
  }

  return nextDoc;
}
