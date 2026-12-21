import test from 'node:test';
import * as assert from 'node:assert';

import { BankTransactionRecord } from '../src/models/cashflow-transaction.model';
import { marshall } from '@aws-sdk/util-dynamodb';
import {
  computeDocumentAdvancePaid,
  computeDocumentPaymentSummary,
  DocumentRecord,
  evaluateDocumentReconciliation,
  NBP_TABLE_A_OTHER_CURRENCIES,
  sanitizeDocumentRecordForDynamo
} from '../src/models/accounting-document.model';
import {
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  getCompensationEffectiveDate,
  getMeetingFolderDisplayName,
  InternalTransfer,
  MeetingFolderRecord,
  MeetingRecord,
  scaleCompensationSideToTarget,
  SectionSubAccount
} from '../src/models/subledgers.model';
import {
  evaluateFiscalDailyReconciliation,
  FiscalMonthlyReport
} from '../src/models/fiscal-report.model';
import {
  extractRecordAttachmentItems,
  fiscalReportContainsS3Key
} from '../src/services/attachmentCleanup';
import { AnnualBudget, BudgetLineItem } from '../src/models/annual-budget.model';
import { Configurations } from '../src/models/configurations.model';
import { User } from '../src/models/user.model';
import {
  recomputeDocumentPaymentState,
  syncAdvanceToTransactions,
  syncCompensationToDocuments,
  syncDelegationToTransaction,
  syncDocumentRelations,
  syncDocumentToCompensations,
  syncDocumentToAdvances,
  syncDocumentToDelegations,
  syncDocumentToTransactions,
  syncTransactionToTargets,
  syncFiscalToTransactions,
  unlinkDeletedDelegationFromDocuments,
  validateTransactionSyncTargetYears
} from '../src/services/financesSync';
import { importCashflowTransactions } from '../src/services/cashflowImport';
import { applyLiveBudgetExecution } from '../src/services/budgetExecution';
import { findBudgetCodeCollision, findSubledgerCodeCollision } from '../src/services/codeUniqueness';
import {
  resolveAccessibleSections,
  userHasSectionAccess,
  userHasSubBudgetAccess
} from '../src/services/assignedBudgetsAccess';
import { applySectionExecutionForYear } from '../src/services/sectionExecution';
import { buildScopedSectionItems, buildScopedSubBudgetItems } from '../src/services/linkedContextItems';
import { assertYearOpenForMutation } from '../src/services/closedYearGuard';
import { applyCodeRenamesToBudgetRecord, cascadeYearCodeRenames } from '../src/services/codeRenameCascade';

function createMockDb(seed?: {
  docs?: any[];
  txs?: any[];
  subledgers?: any[];
  fiscal?: any[];
  budgets?: any[];
}) {
  const docs = new Map<string, any>((seed?.docs || []).map((d) => [d.id, d]));
  const txs = new Map<string, any>((seed?.txs || []).map((t) => [t.id, t]));
  const subs = new Map<string, any>((seed?.subledgers || []).map((s) => [s.id, s]));
  const fiscal = new Map<string, any>((seed?.fiscal || []).map((f) => [f.id, f]));
  const budgets = new Map<number, any>((seed?.budgets || []).map((b) => [Number(b.year), b]));

  const tables = {
    documents: 'docs',
    transactions: 'txs',
    subledgers: 'sub',
    fiscalReports: 'fiscal',
    budgets: 'budgets'
  };

  const ddb = {
    docs,
    txs,
    subs,
    fiscal,
    budgets,
    get: async ({ TableName, Key }: any) => {
      if (TableName === tables.documents) return docs.get(Key.id) || null;
      if (TableName === tables.transactions) return txs.get(Key.id) || null;
      if (TableName === tables.subledgers) return subs.get(Key.id) || null;
      if (TableName === tables.fiscalReports) return fiscal.get(Key.id) || null;
      if (TableName === tables.budgets) return budgets.get(Number(Key.year)) || null;
      return null;
    },
    put: async ({ TableName, Item }: any) => {
      const cloned = JSON.parse(JSON.stringify(Item));
      if (TableName === tables.documents) docs.set(cloned.id, cloned);
      if (TableName === tables.transactions) txs.set(cloned.id, cloned);
      if (TableName === tables.subledgers) subs.set(cloned.id, cloned);
      if (TableName === tables.fiscalReports) fiscal.set(cloned.id, cloned);
      if (TableName === tables.budgets) budgets.set(Number(cloned.year), cloned);
      return {};
    },
    query: async ({ TableName, ExpressionAttributeValues }: any) => {
      const yr = ExpressionAttributeValues?.[':year'];
      const tp = ExpressionAttributeValues?.[':type'];
      if (TableName === tables.documents) {
        return Array.from(docs.values()).filter((d) => d.year === yr);
      }
      if (TableName === tables.transactions) {
        return Array.from(txs.values()).filter((t) => t.year === yr);
      }
      if (TableName === tables.subledgers) {
        return Array.from(subs.values()).filter((s) => s.year === yr && (!tp || s.subledgerType === tp));
      }
      if (TableName === tables.fiscalReports) {
        return Array.from(fiscal.values()).filter((f) => f.year === yr);
      }
      return [];
    }
  } as any;

  return { ddb, tables };
}

test('BankTransactionRecord resets reconciliationStatus to UNLINKED when unlinking the last settlement', async () => {
  const docPrev = new DocumentRecord({
    id: 'doc_1',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/1',
    grossAmount: 100,
    netAmount: 100,
    vatAmount: 0,
    linkedTransactions: [{ txId: 'tx_1', amount: 100 }]
  });
  const docNext = new DocumentRecord({
    ...docPrev,
    linkedTransactions: []
  });

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(docNext))],
    txs: [
      {
        id: 'tx_1',
        year: 2026,
        amount: -100,
        currency: 'PLN',
        reconciliationStatus: 'MATCHED',
        settlements: [
          {
            settlementId: 'set_doc_doc_1',
            targetType: 'DOCUMENT',
            targetId: 'doc_1',
            targetLabel: 'FV/1',
            allocatedAmount: 100
          }
        ]
      }
    ]
  });

  await syncDocumentToTransactions(ddb, tables, docPrev, docNext);
  const updatedTx = new BankTransactionRecord(ddb.txs.get('tx_1'));
  assert.strictEqual(updatedTx.settlements.length, 0);
  assert.strictEqual(updatedTx.reconciliationStatus, 'UNLINKED');
  assert.strictEqual(updatedTx.settlementStatus, 'UNSETTLED');
});

test('Combined settlement + directCodeSplits preserves splits across two-way sync and avoids double-counting in budgetExecution', async () => {
  const doc = new DocumentRecord({
    id: 'doc_fee_combo',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/COMBO/1',
    saleDate: '2026-05-10',
    grossAmount: 100,
    netAmount: 100,
    vatAmount: 0,
    codeAllocations: [
      { id: 'al1', linkedCode: 'software', code: 'software', allocatedGrossAmount: 100, allocatedNetAmount: 100 }
    ]
  });

  const prevTx = new BankTransactionRecord({
    id: 'tx_combo',
    year: 2026,
    bookingDate: '2026-05-11',
    amount: -105,
    currency: 'PLN',
    settlements: [],
    directCodeSplits: []
  });

  const nextTx = new BankTransactionRecord({
    id: 'tx_combo',
    year: 2026,
    bookingDate: '2026-05-11',
    amount: -105,
    currency: 'PLN',
    settlements: [
      {
        settlementId: 'set_doc_doc_fee_combo',
        targetType: 'DOCUMENT',
        targetId: 'doc_fee_combo',
        targetLabel: 'FV/COMBO/1',
        allocatedAmount: 100
      }
    ],
    directCodeSplits: [
      { id: 'sp1', code: 'bank', codeType: 'BUDGET_CODE', amount: 5, description: 'SWIFT fee' }
    ]
  });

  assert.strictEqual(nextTx.reconciliationStatus, 'MATCHED');
  assert.strictEqual(nextTx.settlementStatus, 'SETTLED');

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(doc))],
    txs: [JSON.parse(JSON.stringify(nextTx))]
  });

  await syncTransactionToTargets(ddb, tables, prevTx, nextTx);
  const syncedDoc = new DocumentRecord(ddb.docs.get('doc_fee_combo'));
  assert.strictEqual(syncedDoc.linkedTransactions.length, 1);
  assert.strictEqual(syncedDoc.isPaid, true);

  // Now re-save document: transaction's directCodeSplits must survive
  const reSavedDoc = new DocumentRecord({ ...syncedDoc, notes: 'edited note' });
  await syncDocumentToTransactions(ddb, tables, syncedDoc, reSavedDoc);
  const txAfterDocSave = new BankTransactionRecord(ddb.txs.get('tx_combo'));
  assert.strictEqual(txAfterDocSave.directCodeSplits?.length, 1);
  assert.strictEqual(txAfterDocSave.directCodeSplits?.[0].code, 'bank');
  assert.strictEqual(txAfterDocSave.reconciliationStatus, 'MATCHED');

  // Verify live budget execution applies 100 to software (from doc) and 5 to bank (from directCodeSplits)
  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'c1',
        name: { pl: 'Koszty', en: 'Costs' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'l1', code: 'software', name: { pl: 'Oprogramowanie', en: 'Software' }, type: 'EXPENSE', plannedAmount: 500, actualAmount: 0 },
            { id: 'l2', code: 'bank', name: { pl: 'Bank', en: 'Bank' }, type: 'EXPENSE', plannedAmount: 500, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  await applyLiveBudgetExecution(ddb, tables, budget, new Configurations());
  const lines = budget.getAllLines();
  assert.strictEqual(lines.find((l) => l.code === 'software')?.actualAmount, 100);
  assert.strictEqual(lines.find((l) => l.code === 'bank')?.actualAmount, 5);
});

test('Advance TOP_UP outflow settlement sets settlementTxId without overwriting payoutTxId and Advance-doc conversion updates advance', async () => {
  const adv = new AdvanceRecord({
    id: 'adv_1',
    year: 2026,
    advanceNumber: '01/2026',
    recipientName: 'Jan Kowalski',
    payoutGrossAmount: 200,
    payoutTxId: 'tx_payout',
    usedGrossAmount: 250,
    remainingBalance: -50,
    operationType: 'TOP_UP',
    settledDocumentIds: ['doc_adv']
  });

  const docAdv = new DocumentRecord({
    id: 'doc_adv',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/ADV/1',
    grossAmount: 250,
    netAmount: 250,
    vatAmount: 0,
    paymentOrigin: 'ADVANCE',
    advanceId: 'adv_1',
    linkedAdvanceId: 'adv_1',
    linkedAdvanceAmount: 250
  });

  const txTopUp = new BankTransactionRecord({
    id: 'tx_topup',
    year: 2026,
    bookingDate: '2026-05-15',
    amount: -50,
    currency: 'PLN',
    settlements: [
      {
        settlementId: 'set_adv_set_adv_1',
        targetType: 'ADVANCE',
        targetId: 'adv_1',
        targetLabel: 'Zaliczka 01/2026',
        allocatedAmount: 50
      }
    ]
  });

  const { ddb, tables } = createMockDb({
    subledgers: [{ ...JSON.parse(JSON.stringify(adv)), subledgerType: 'advances' }],
    docs: [JSON.parse(JSON.stringify(docAdv))],
    txs: [JSON.parse(JSON.stringify(txTopUp))]
  });

  await syncTransactionToTargets(ddb, tables, null, txTopUp);
  const updatedAdv = new AdvanceRecord(ddb.subs.get('adv_1'));
  assert.strictEqual(updatedAdv.payoutTxId, 'tx_payout');
  assert.strictEqual(updatedAdv.settlementTxId, 'tx_topup');
  assert.strictEqual(updatedAdv.isSettled, true);

  // Now convert doc_adv to bank transfer from transaction side
  const txDirectDoc = new BankTransactionRecord({
    id: 'tx_direct_doc',
    year: 2026,
    bookingDate: '2026-05-18',
    amount: -250,
    currency: 'PLN',
    settlements: [
      {
        settlementId: 'set_doc_doc_adv',
        targetType: 'DOCUMENT',
        targetId: 'doc_adv',
        targetLabel: 'FV/ADV/1',
        allocatedAmount: 250
      }
    ]
  });
  ddb.txs.set('tx_direct_doc', JSON.parse(JSON.stringify(txDirectDoc)));

  await syncTransactionToTargets(ddb, tables, null, txDirectDoc);
  const convertedDoc = new DocumentRecord(ddb.docs.get('doc_adv'));
  assert.strictEqual(convertedDoc.paymentOrigin, 'TRANSACTIONS');
  assert.strictEqual(convertedDoc.linkedAdvanceId, '');
  assert.strictEqual(convertedDoc.isPaid, true);

  const advAfterConvert = new AdvanceRecord(ddb.subs.get('adv_1'));
  assert.strictEqual(advAfterConvert.settledDocumentIds?.length, 0);
  assert.strictEqual(advAfterConvert.usedGrossAmount, 0);
  assert.strictEqual(advAfterConvert.remainingBalance, 200);
});

test('Fiscal Daily Report <-> Bank Transaction synchronization works in both directions', async () => {
  const report = new FiscalMonthlyReport({
    id: 'fisc_2026_5',
    year: 2026,
    monthKey: '2026-05',
    dailyReports: [
      { id: 'dr1', printDate: '2026-05-20', saleDate: '2026-05-20', dailyReportNumber: '01/05', grossAmount: 300, vatAmount: 56.1 },
      { id: 'dr2', printDate: '2026-05-21', saleDate: '2026-05-21', dailyReportNumber: '02/05', grossAmount: 200, vatAmount: 37.4 }
    ]
  });

  const tx = new BankTransactionRecord({
    id: 'tx_fisc',
    year: 2026,
    bookingDate: '2026-05-22',
    amount: 500,
    currency: 'PLN',
    partyName: 'POS Terminal',
    transferTitle: 'Zestawienie maja',
    settlements: [
      {
        settlementId: 'set_fisc_dr1',
        targetType: 'FISCAL_DAILY_REPORT',
        targetId: 'fisc_2026_5::dr1',
        targetLabel: 'Raport 01/05',
        allocatedAmount: 300
      },
      {
        settlementId: 'set_fisc_dr2',
        targetType: 'FISCAL_DAILY_REPORT',
        targetId: 'fisc_2026_5::dr2',
        targetLabel: 'Raport 02/05',
        allocatedAmount: 200
      }
    ]
  });

  const { ddb, tables } = createMockDb({
    fiscal: [JSON.parse(JSON.stringify(report))],
    txs: [JSON.parse(JSON.stringify(tx))]
  });

  // Direction 1: Transaction -> Daily Fiscal Reports (batch payment to 2 daily reports)
  await syncTransactionToTargets(ddb, tables, null, tx);
  const syncedReport = new FiscalMonthlyReport(ddb.fiscal.get('fisc_2026_5'));
  assert.strictEqual(syncedReport.dailyReports[0].linkedTransactions?.length, 1);
  assert.strictEqual(syncedReport.dailyReports[0].linkedTransactions![0].txId, 'tx_fisc');
  assert.strictEqual(syncedReport.dailyReports[0].linkedTransactions![0].amount, 300);
  assert.strictEqual(syncedReport.dailyReports[0].paidAmount, 300);
  assert.strictEqual(syncedReport.dailyReports[1].linkedTransactions?.length, 1);
  assert.strictEqual(syncedReport.dailyReports[1].paidAmount, 200);
  assert.strictEqual(syncedReport.paidAmount, 500);

  // Direction 2: Fiscal unlinks dr1 -> Transaction removes only dr1 settlement and stays DISCREPANCY (partial)
  const partiallyUnlinkedReport = new FiscalMonthlyReport({
    ...syncedReport,
    dailyReports: [
      { ...syncedReport.dailyReports[0], linkedTransactions: [] },
      syncedReport.dailyReports[1]
    ]
  });
  await syncFiscalToTransactions(ddb, tables, syncedReport, partiallyUnlinkedReport);
  let syncedTx = new BankTransactionRecord(ddb.txs.get('tx_fisc'));
  assert.strictEqual(syncedTx.settlements.length, 1);
  assert.strictEqual(syncedTx.settlements[0].targetId, 'fisc_2026_5::dr2');
  assert.strictEqual(syncedTx.reconciliationStatus, 'DISCREPANCY');
  assert.strictEqual(syncedTx.settlementStatus, 'UNSETTLED');

  // Removing dr2 as well resets Transaction to UNLINKED
  const fullyUnlinkedReport = new FiscalMonthlyReport({
    ...partiallyUnlinkedReport,
    dailyReports: [
      partiallyUnlinkedReport.dailyReports[0],
      { ...partiallyUnlinkedReport.dailyReports[1], linkedTransactions: [] }
    ]
  });
  await syncFiscalToTransactions(ddb, tables, partiallyUnlinkedReport, fullyUnlinkedReport);
  syncedTx = new BankTransactionRecord(ddb.txs.get('tx_fisc'));
  assert.strictEqual(syncedTx.settlements.length, 0);
  assert.strictEqual(syncedTx.reconciliationStatus, 'UNLINKED');
});

test('Code uniqueness prevents duplicates across budget lines, OOB codes, sub-budgets, and sections', () => {
  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Kat 1', en: 'Cat 1' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            {
              kind: 'LINE',
              id: 'l_rev',
              code: 'na-rev',
              name: { pl: 'Przychód NA', en: 'NA Rev' },
              type: 'REVENUE',
              plannedAmount: 100
            } as any
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              kind: 'LINE',
              id: 'l_exp',
              code: 'koszt',
              name: { pl: 'Koszt', en: 'Cost' },
              type: 'EXPENSE',
              plannedAmount: 50
            } as any
          ]
        }
      } as any
    ],
    outOfBudgetCodes: [{ code: 'tech-vat', name: 'Rozliczenie VAT' }]
  });

  const sections = [{ id: 'sec_1', sectionCode: 'sAGH', sectionName: 'ESN AGH' }];
  const meetings = [{ id: 'mtg_1', code: 'NP-2026', name: 'NP Warszawa' }];

  // Sub-budget / section cannot reuse a budget line or OOB code (case-insensitive)
  assert.ok(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'KOSZT',
      kind: 'SUB_BUDGET',
      budget,
      sections,
      meetings
    })
  );
  assert.ok(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'Tech-Vat',
      kind: 'SECTION',
      budget,
      sections,
      meetings
    })
  );
  // Sub-budget vs section collision and editing same record exclusion
  assert.ok(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'sagh',
      kind: 'SUB_BUDGET',
      budget,
      sections,
      meetings
    })
  );
  assert.strictEqual(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'sAGH',
      kind: 'SECTION',
      excludeId: 'sec_1',
      budget,
      sections,
      meetings
    }),
    null
  );
  assert.strictEqual(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'NP-2026',
      kind: 'SUB_BUDGET',
      excludeId: 'mtg_1',
      budget,
      sections,
      meetings
    }),
    null
  );

  // Budget cannot introduce a code used by sub-budget or section
  const collidingBudget = new AnnualBudget({
    ...budget,
    outOfBudgetCodes: [{ code: 'np-2026', name: 'Kolizja' }]
  });
  assert.ok(
    findBudgetCodeCollision({
      year: 2026,
      budget: collidingBudget,
      sections,
      meetings
    })
  );

  // AnnualBudget.validate catches OOB colliding with line code
  const invalidOobBudget = new AnnualBudget({
    ...budget,
    outOfBudgetCodes: [{ code: 'NA-REV', name: 'Duplikat linii' }]
  });
  assert.ok(invalidOobBudget.validate().some((e) => e.includes('conflicts with an existing budget line')));

  // GROUP sub-budget child line codes participate in cross-module uniqueness and self-dedup checks
  const groupMeeting = {
    id: 'm_grp_1',
    subBudgetKind: 'GROUP' as const,
    name: 'PR Coordinator H1',
    lines: [
      { id: 'ln_1', code: 'pr-ads', name: 'Ads' },
      { id: 'ln_2', code: 'pr-print', name: 'Print' }
    ]
  };
  assert.ok(
    findBudgetCodeCollision({
      year: 2026,
      budget: new AnnualBudget({
        ...budget,
        outOfBudgetCodes: [{ code: 'PR-ADS', name: 'Clash' }]
      }),
      sections,
      meetings: [...meetings, groupMeeting]
    })
  );
  assert.ok(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'pr-print',
      kind: 'SECTION',
      budget,
      sections,
      meetings: [...meetings, groupMeeting]
    })
  );
  assert.ok(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'pr-ads',
      kind: 'SUB_BUDGET',
      excludeId: 'm_grp_other',
      budget,
      sections,
      meetings: [...meetings, groupMeeting]
    })
  );
  // Same GROUP sub-budget editing its own codes must succeed
  assert.strictEqual(
    findSubledgerCodeCollision({
      year: 2026,
      code: 'pr-ads',
      kind: 'SUB_BUDGET',
      excludeId: 'm_grp_1',
      budget,
      sections,
      meetings: [...meetings, groupMeeting]
    }),
    null
  );
});

test('Assigned section & sub-budget access respects ESN Accounts section codes, role suffixes, usernames, and blocks guests', () => {
  const cfg = new Configurations({
    sectionPortalConfig: {
      enabled: true,
      allowedSectionRoles: ['section-treasurer', 'section-president'],
      customSectionRolePatterns: ['*:section-board_support', 'PL:country-auditor']
    }
  });

  const wrocTreasurer = new User({
    userId: 'jan.kowalski',
    nickname: 'jkowalski',
    preferredUsername: 'jan.kowalski',
    extendedRoles: ['PL-WROC-PWR:section-treasurer'],
    isGuest: false
  });
  const krkSupport = new User({
    userId: 'anna.nowak',
    extendedRoles: ['PL-KRAK-AGH:section-board_support'],
    isGuest: false
  });
  const guestUser = new User({
    userId: 'guest_1',
    extendedRoles: ['PL-WROC-PWR:section-treasurer'],
    isGuest: true
  });

  assert.strictEqual(userHasSectionAccess(wrocTreasurer, 'PL-WROC-PWR', cfg), true);
  assert.strictEqual(userHasSectionAccess(wrocTreasurer, 'PL-KRAK-AGH', cfg), false);
  // Wildcard scope *:section-board_support must stay strictly bound to user's own section
  assert.strictEqual(userHasSectionAccess(krkSupport, 'PL-KRAK-AGH', cfg), true);
  assert.strictEqual(userHasSectionAccess(krkSupport, 'PL-WROC-PWR', cfg), false);
  assert.strictEqual(userHasSectionAccess(guestUser, 'PL-WROC-PWR', cfg), false);

  const sec2025 = new SectionSubAccount({
    id: 'sec_wroc_2025',
    year: 2025,
    sectionCode: 'sPWR',
    sectionName: 'ESN PWr',
    esnAccountsSectionCode: 'PL-WROC-PWR',
    isActive: true
  });
  const sec2026 = new SectionSubAccount({
    id: 'sec_wroc_2026',
    year: 2026,
    sectionCode: 'sPWR',
    sectionName: 'ESN PWr',
    esnAccountsSectionCode: 'PL-WROC-PWR',
    isActive: false
  });
  const secOther = new SectionSubAccount({
    id: 'sec_agh_2026',
    year: 2026,
    sectionCode: 'sAGH',
    sectionName: 'ESN AGH',
    esnAccountsSectionCode: 'PL-KRAK-AGH',
    isActive: true
  });

  const resolved = resolveAccessibleSections({
    user: wrocTreasurer,
    allSections: [sec2025, sec2026, secOther],
    configurations: cfg
  });
  assert.strictEqual(resolved.length, 1);
  assert.deepStrictEqual(resolved[0].availableYears, [2026, 2025]);
  assert.strictEqual(resolved[0].isActiveLatest, false);

  const eventSubBudget = new MeetingRecord({
    id: 'm_ev_1',
    year: 2026,
    subBudgetKind: 'EVENT',
    code: 'NA1',
    name: 'National Assembly',
    viewerUsernames: ['@Jan.Kowalski'],
    viewerRolePatterns: ['PL:country-auditor']
  });
  const auditor = new User({
    userId: 'auditor1',
    extendedRoles: ['PL:country-auditor'],
    isGuest: false
  });

  assert.strictEqual(userHasSubBudgetAccess(wrocTreasurer, eventSubBudget, cfg), true);
  assert.strictEqual(userHasSubBudgetAccess(auditor, eventSubBudget, cfg), true);
  assert.strictEqual(userHasSubBudgetAccess(krkSupport, eventSubBudget, cfg), false);
  assert.strictEqual(userHasSubBudgetAccess(guestUser, eventSubBudget, cfg), false);

  const disabledBudgetPortalCfg = new Configurations({
    budgetPortalConfig: {
      enabled: false,
      showInactiveSubBudgets: false,
      globalViewerRolePatterns: ['PL:country-board_support']
    }
  });
  assert.strictEqual(userHasSubBudgetAccess(wrocTreasurer, eventSubBudget, disabledBudgetPortalCfg), false);

  const globalBudgetPortalCfg = new Configurations({
    budgetPortalConfig: {
      enabled: true,
      showInactiveSubBudgets: false,
      globalViewerRolePatterns: ['PL-KRAK-AGH:section-board_support']
    }
  });
  assert.strictEqual(userHasSubBudgetAccess(krkSupport, eventSubBudget, globalBudgetPortalCfg), true);
  assert.strictEqual(globalBudgetPortalCfg.budgetPortalConfig.showInactiveSubBudgets, false);
});

test('Section chained balance calculation, NIP invoice matching, split allocations, and PDF signing', async () => {
  const sec2025 = new SectionSubAccount({
    id: 'sec_2025',
    year: 2025,
    sectionCode: 'sPWR',
    sectionName: 'ESN PWr',
    esnAccountsSectionCode: 'PL-WROC-PWR',
    startingBalance: 100,
    sectionNips: ['8991234567'],
    universityNips: ['8960005851']
  });

  const { computedSections: res2025, nextPrevSaldoMap } = applySectionExecutionForYear(
    {
      year: 2025,
      sections: [sec2025],
      transactions: [
        new BankTransactionRecord({
          id: 'tx_rev',
          year: 2025,
          amount: 500,
          directCodeSplits: [
            { code: 'sPWR', amount: 300 },
            { code: 'OTHER', amount: 200 }
          ]
        })
      ],
      transfers: [
        new InternalTransfer({ id: 'tr1', year: 2025, fromBudgetCode: 'sPWR', toBudgetCode: 'NA1', amount: 50 })
      ],
      delegations: [
        new DelegationRecord({
          id: 'del1',
          year: 2025,
          sequenceNumber: '01/03/2025',
          recipientName: 'Jan',
          expensesBudgetCode: 'sPWR',
          ticketsAmount: 40,
          otherExpensesAmount: 10
        })
      ]
    },
    new Map()
  );

  assert.strictEqual(res2025[0].txRevenues, 300);
  assert.strictEqual(res2025[0].internalTransfersNet, -50);
  assert.strictEqual(res2025[0].delegationsTotal, 50);
  assert.strictEqual(res2025[0].saldo, 300); // 100 + 300 - 50 - 50

  const sec2026 = new SectionSubAccount({
    id: 'sec_2026',
    year: 2026,
    sectionCode: 'sPWR',
    sectionName: 'ESN PWr',
    esnAccountsSectionCode: 'PL-WROC-PWR',
    startingBalance: 0,
    sectionNips: ['8991234567'],
    universityNips: ['8960005851']
  });
  const { computedSections: res2026 } = applySectionExecutionForYear(
    { year: 2026, sections: [sec2026], transactions: [], transfers: [], delegations: [] },
    nextPrevSaldoMap
  );
  assert.strictEqual(res2026[0].startingBalance, 300);
  assert.strictEqual(res2026[0].saldo, 300);

  const uniInvoice = new DocumentRecord({
    id: 'doc_uni',
    year: 2026,
    documentType: 'REVENUE',
    status: 'UNPAID',
    invoiceNumber: 'FV/1/2026',
    issuedOn: '2026-04-01',
    issuedToTaxId: '8960005851',
    grossAmount: 1230,
    netAmount: 1000,
    paidAmount: 0,
    attachments: [{ id: 'a1', fileName: 'fv1.pdf', contentType: 'application/pdf', s3Key: 'docs/fv1.pdf', url: '' }]
  });
  const splitCostDoc = new DocumentRecord({
    id: 'doc_split',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/2/2026',
    issuedOn: '2026-04-10',
    grossAmount: 500,
    netAmount: 400,
    codeAllocations: [
      { code: 'sPWR', allocatedNetAmount: 120, allocatedGrossAmount: 150 },
      { code: 'OTHER', allocatedNetAmount: 280, allocatedGrossAmount: 350 }
    ],
    attachments: [{ id: 'a2', fileName: 'fv2.pdf', contentType: 'application/pdf', s3Key: 'docs/fv2.pdf', url: '' }]
  });
  const nonDeductibleEurDoc = new DocumentRecord({
    id: 'doc_eur_nd',
    year: 2026,
    documentType: 'COST',
    currency: 'EUR',
    exchangeRate: 4,
    isVatDeductible: false,
    invoiceNumber: 'FV/EUR/2026',
    saleDate: '2026-05-05',
    grossAmount: 25,
    netAmount: 20,
    codeAllocations: [{ code: 'sPWR', allocatedNetAmount: 20, allocatedGrossAmount: 25 }]
  });
  const hybridTx = new BankTransactionRecord({
    id: 'tx_hybrid_sec',
    year: 2026,
    bookingDate: '2026-04-12',
    amount: -165,
    currency: 'PLN',
    partyName: 'Drukarnia',
    directBudgetCode: 'sPWR',
    settlements: [
      {
        settlementId: 'st_sec_1',
        targetType: 'DOCUMENT',
        targetId: 'doc_split',
        targetLabel: 'FV/2/2026',
        allocatedAmount: 150
      }
    ],
    directCodeSplits: [{ id: 'sp_sec_1', code: 'sPWR', codeType: 'SECTION_CODE', amount: 15, description: 'Extra fee' }]
  });
  const settledOnlyIgnoredTx = new BankTransactionRecord({
    id: 'tx_settled_only',
    year: 2026,
    bookingDate: '2026-04-15',
    amount: 400,
    currency: 'PLN',
    partyName: 'Uczelnia X',
    directBudgetCode: 'sPWR',
    settlements: [
      {
        settlementId: 'st_uni_1',
        targetType: 'DOCUMENT',
        targetId: 'doc_uni',
        targetLabel: 'FV/1/2026',
        allocatedAmount: 400
      }
    ]
  });

  const delPayoutTx = new BankTransactionRecord({
    id: 'tx_del_payout_2026',
    year: 2026,
    bookingDate: '2026-04-20',
    amount: -80,
    currency: 'PLN',
    partyName: 'Jan Kowalski',
    transferTitle: 'Zwrot delegacji DEL/1/2026',
    directBudgetCode: 'sPWR',
    settlements: [
      {
        settlementId: 'st_del_1',
        targetType: 'DELEGATION',
        targetId: 'del_2026',
        targetLabel: 'DEL/1/2026',
        allocatedAmount: 80
      }
    ]
  });

  const del2026 = new DelegationRecord({
    id: 'del_2026',
    year: 2026,
    delegationNumber: 'DEL/1/2026',
    recipientName: 'Jan Kowalski',
    expensesBudgetCode: 'sPWR',
    ticketsAmount: 80,
    payoutTxId: 'tx_del_payout_2026',
    delegationFormAttachment: {
      fileName: 'delegacja.pdf',
      contentType: 'application/pdf',
      s3Key: 'delegations/del_2026.pdf',
      url: ''
    },
    ticketAttachments: [
      {
        fileName: 'bilet.pdf',
        contentType: 'application/pdf',
        s3Key: 'delegations/bilet_2026.pdf',
        url: ''
      }
    ]
  });

  // Verify section balance execution combines coded docs (NET with isVatDeductible override & EUR) + direct splits without double-counting settled tx
  const { computedSections: res2026WithDocs } = applySectionExecutionForYear(
    {
      year: 2026,
      sections: [sec2026],
      documents: [uniInvoice, splitCostDoc, nonDeductibleEurDoc],
      transactions: [hybridTx, settledOnlyIgnoredTx, delPayoutTx],
      transfers: [],
      delegations: [del2026],
      isGrossMode: false
    },
    nextPrevSaldoMap
  );
  // Costs: 120 (doc_split net) + 100 (doc_eur_nd 25 EUR gross * 4) + 15 (hybridTx direct split) = 235; Delegations: 80; Saldo: 300 - 235 - 80 = -15
  assert.strictEqual(res2026WithDocs[0].txCosts, 235);
  assert.strictEqual(res2026WithDocs[0].txRevenues, 0);
  assert.strictEqual(res2026WithDocs[0].delegationsTotal, 80);
  assert.strictEqual(res2026WithDocs[0].saldo, -15);

  const secItems = await buildScopedSectionItems({
    year: 2026,
    section: res2026WithDocs[0],
    isGrossMode: false,
    transactions: [hybridTx, settledOnlyIgnoredTx, delPayoutTx],
    transfers: [],
    delegations: [del2026],
    documents: [uniInvoice, splitCostDoc],
    signUrlFn: async (k) => `https://signed.example/${k}`
  });

  // balanceItems has: del2026 + doc_split + hybridTx direct split = 3 items (settledOnlyIgnoredTx & delPayoutTx excluded!)
  assert.strictEqual(secItems.balanceItems.length, 3);
  const secDelItem = secItems.balanceItems.find((it) => it.kind === 'DELEGATION');
  const secDocItem = secItems.balanceItems.find((it) => it.kind === 'DOCUMENT');
  const secDirectTxItem = secItems.balanceItems.find((it) => it.kind === 'TRANSACTION');
  assert.strictEqual(secDelItem?.attachments?.length, 2);
  assert.strictEqual(secDelItem?.attachments?.[0]?.url, 'https://signed.example/delegations/del_2026.pdf');
  assert.strictEqual(secDelItem?.attachments?.[1]?.url, 'https://signed.example/delegations/bilet_2026.pdf');
  assert.strictEqual(secDelItem?.linkedTransactions?.length, 1);
  assert.strictEqual(secDelItem?.linkedTransactions?.[0]?.id, 'tx_del_payout_2026');
  assert.strictEqual(secDelItem?.linkedTransactions?.[0]?.allocatedAmount, 80);
  assert.strictEqual(secDocItem?.id, 'doc_split');
  assert.strictEqual(secDocItem?.displayAmount, 120);
  assert.strictEqual(secDocItem?.attachments?.[0]?.url, 'https://signed.example/docs/fv2.pdf');
  assert.strictEqual(secDocItem?.linkedTransactions?.length, 1);
  assert.strictEqual(secDocItem?.linkedTransactions?.[0]?.id, 'tx_hybrid_sec');
  assert.strictEqual(secDocItem?.linkedTransactions?.[0]?.allocatedAmount, 150);
  assert.strictEqual(secDirectTxItem?.id, 'tx_hybrid_sec');
  assert.strictEqual(secDirectTxItem?.displayAmount, 15);

  // documentItems keeps ONLY NIP-matched revenue invoice without codeAllocations, with its linked payment transaction
  assert.strictEqual(secItems.documentItems.length, 1);
  const uniItem = secItems.documentItems.find((d) => d.id === 'doc_uni');
  assert.strictEqual(uniItem?.linkSource, 'UNIVERSITY_NIP');
  assert.strictEqual(uniItem?.paymentStatus, 'UNPAID');
  assert.strictEqual(uniItem?.attachments?.[0]?.url, 'https://signed.example/docs/fv1.pdf');
  assert.strictEqual(uniItem?.linkedTransactions?.length, 1);
  assert.strictEqual(uniItem?.linkedTransactions?.[0]?.id, 'tx_settled_only');
  assert.strictEqual(uniItem?.linkedTransactions?.[0]?.allocatedAmount, 400);

  const groupMeeting = new MeetingRecord({
    id: 'm_op_1',
    year: 2026,
    subBudgetKind: 'GROUP',
    name: 'PR H1',
    expenseBudgetCode: 'promo',
    lines: [{ id: 'l1', code: 'sPWR', name: 'Local promo', plannedAmount: 500 }]
  });
  const subItems = await buildScopedSubBudgetItems({
    year: 2026,
    meeting: groupMeeting,
    isGrossMode: false,
    documents: [splitCostDoc],
    transactions: [delPayoutTx],
    delegations: [del2026],
    advances: [],
    fiscalReports: [],
    transfers: [],
    signUrlFn: async (k) => `https://signed.example/${k}`
  });
  assert.strictEqual(subItems.executionTotalPln, 200);
  const subDocItem = subItems.executionItems.find((it) => it.kind === 'DOCUMENT');
  const subDelItem = subItems.executionItems.find((it) => it.kind === 'DELEGATION');
  assert.strictEqual(subDocItem?.attachments?.[0]?.url, 'https://signed.example/docs/fv2.pdf');
  assert.strictEqual(subDelItem?.attachments?.[0]?.url, 'https://signed.example/delegations/del_2026.pdf');
  assert.strictEqual(subDelItem?.linkedTransactions?.[0]?.id, 'tx_del_payout_2026');
});

test('Configurations.closedYears validates multi-file attachments and assertYearOpenForMutation blocks closed years', () => {
  const missingResolution = new Configurations({
    administratorsIds: ['admin-group'],
    financesConfig: {
      closedYears: {
        '2025': {
          isClosed: true,
          financialStatementAttachments: [
            { s3Key: 'closed-years/2025/bilans.xlsx', fileName: 'bilans.xlsx' },
            { s3Key: 'closed-years/2025/rzis.pdf', fileName: 'rzis.pdf' }
          ],
          resolutionAttachments: []
        }
      }
    } as any
  });
  const errors = missingResolution.validate();
  assert.ok(errors.includes('financesConfig.closedYears.2025.resolutionAttachments'));
  assert.ok(!errors.includes('financesConfig.closedYears.2025.financialStatementAttachments'));

  const validClosed = new Configurations({
    administratorsIds: ['admin-group'],
    financesConfig: {
      closedYears: {
        '2025': {
          isClosed: true,
          financialStatementAttachments: [
            { s3Key: 'closed-years/2025/bilans.xlsx', fileName: 'bilans.xlsx' },
            { s3Key: 'closed-years/2025/rzis.docx', fileName: 'rzis.docx' },
            { s3Key: 'closed-years/2025/notes.pdf', fileName: 'notes.pdf' }
          ],
          resolutionAttachments: [
            { s3Key: 'closed-years/2025/uchwala.png', fileName: 'uchwala.png' }
          ]
        },
        '2026': {
          isClosed: false,
          financialStatementAttachments: [],
          resolutionAttachments: []
        }
      }
    } as any
  });
  assert.strictEqual(
    validClosed.validate().filter((e) => e.includes('closedYears')).length,
    0
  );
  assert.strictEqual(validClosed.isYearClosed(2025), true);
  assert.strictEqual(validClosed.isYearClosed(2026), false);

  assert.doesNotThrow(() => assertYearOpenForMutation(validClosed, 2026));
  assert.throws(
    () => assertYearOpenForMutation(validClosed, 2025),
    /year 2025 is closed and archived/
  );
});

test('DocumentRecord and AdvanceRecord preserve multi-currency FX fields', () => {
  assert.ok(NBP_TABLE_A_OTHER_CURRENCIES.includes('USD'));
  assert.ok(NBP_TABLE_A_OTHER_CURRENCIES.includes('CHF'));

  const usdDoc = new DocumentRecord({
    id: 'doc_usd',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'US-1/2026',
    currency: 'PLN',
    originalCurrency: 'USD',
    originalGrossAmount: 100,
    originalVatAmount: 0,
    originalNetAmount: 100,
    exchangeRate: 4.1234,
    exchangeDate: '2026-03-02',
    grossAmount: 412.34,
    vatAmount: 0,
    netAmount: 412.34
  });
  assert.strictEqual(usdDoc.originalCurrency, 'USD');
  assert.strictEqual(usdDoc.originalGrossAmount, 100);
  assert.strictEqual(usdDoc.grossAmount, 412.34);
  assert.strictEqual(usdDoc.exchangeRate, 4.1234);

  const eurAdv = new AdvanceRecord({
    id: 'adv_eur',
    year: 2026,
    advanceNumber: '02/2026',
    currency: 'EUR',
    payoutGrossAmount: 200,
    payoutExchangeRate: 4.3001,
    payoutExchangeDate: '2026-04-01',
    settlementExchangeRate: 4.3502,
    settlementExchangeDate: '2026-04-10',
    isSettled: true
  });
  assert.strictEqual(eurAdv.currency, 'EUR');
  assert.strictEqual(eurAdv.payoutExchangeRate, 4.3001);
  assert.strictEqual(eurAdv.settlementExchangeRate, 4.3502);
});

test('cascadeYearCodeRenames updates live references across documents, transactions, subledgers, and fiscal reports', async () => {
  const { ddb, tables } = createMockDb({
    docs: [
      {
        id: 'doc_r1',
        year: 2026,
        codeAllocations: [
          { code: 'OLD-CODE', linkedCode: 'old-code', linkedCodeType: 'BUDGET_CODE', amount: 120 },
          { code: 'OTHER', linkedCode: 'OTHER', linkedCodeType: 'BUDGET_CODE', amount: 30 }
        ]
      }
    ],
    txs: [
      {
        id: 'tx_r1',
        year: 2026,
        directBudgetCode: 'OLD-CODE',
        directCodeType: 'BUDGET_CODE',
        directCodeSplits: [{ code: 'old-code', codeType: 'BUDGET_CODE', amount: 50 }]
      }
    ],
    subledgers: [
      {
        id: 'tr_r1',
        year: 2026,
        subledgerType: 'transfers',
        fromBudgetCode: 'OLD-CODE',
        fromCode: 'OLD-CODE',
        toBudgetCode: 'OTHER',
        toCode: 'OTHER'
      },
      {
        id: 'mtg_r1',
        year: 2026,
        subledgerType: 'meetings',
        subBudgetKind: 'GROUP',
        expenseBudgetCode: 'OLD-CODE',
        lines: [{ id: 'l1', code: 'CHILD-1', expenseBudgetCode: 'OLD-CODE', plannedAmount: 100 }]
      },
      {
        id: 'adv_r1',
        year: 2026,
        subledgerType: 'advances',
        budgetCode: 'OLD-CODE'
      }
    ],
    fiscal: [
      {
        id: 'fis_r1',
        year: 2026,
        dailyReports: [
          {
            id: 'd1',
            linkedBudgetCode: 'OLD-CODE',
            codeAllocations: [{ code: 'OLD-CODE', linkedCode: 'OLD-CODE', amount: 75 }]
          }
        ]
      }
    ]
  });

  await cascadeYearCodeRenames({
    ddb,
    tables,
    year: 2026,
    renames: [{ oldCode: 'OLD-CODE', newCode: 'NEW-CODE', codeType: 'BUDGET_CODE' }]
  });

  const updatedDoc = await ddb.get({ TableName: tables.documents, Key: { id: 'doc_r1' } });
  assert.strictEqual(updatedDoc.codeAllocations[0].code, 'NEW-CODE');
  assert.strictEqual(updatedDoc.codeAllocations[0].linkedCode, 'NEW-CODE');
  assert.strictEqual(updatedDoc.codeAllocations[1].code, 'OTHER');

  const updatedTx = await ddb.get({ TableName: tables.transactions, Key: { id: 'tx_r1' } });
  assert.strictEqual(updatedTx.directBudgetCode, 'NEW-CODE');
  assert.strictEqual(updatedTx.directCodeSplits[0].code, 'NEW-CODE');

  const updatedTr = await ddb.get({ TableName: tables.subledgers, Key: { id: 'tr_r1' } });
  assert.strictEqual(updatedTr.fromBudgetCode, 'NEW-CODE');
  assert.strictEqual(updatedTr.fromCode, 'NEW-CODE');
  assert.strictEqual(updatedTr.toBudgetCode, 'OTHER');

  const updatedMtg = await ddb.get({ TableName: tables.subledgers, Key: { id: 'mtg_r1' } });
  assert.strictEqual(updatedMtg.expenseBudgetCode, 'NEW-CODE');
  assert.strictEqual(updatedMtg.lines[0].expenseBudgetCode, 'NEW-CODE');

  const updatedAdv = await ddb.get({ TableName: tables.subledgers, Key: { id: 'adv_r1' } });
  assert.strictEqual(updatedAdv.budgetCode, 'NEW-CODE');

  const updatedFis = await ddb.get({ TableName: tables.fiscalReports, Key: { id: 'fis_r1' } });
  assert.strictEqual(updatedFis.dailyReports[0].linkedBudgetCode, 'NEW-CODE');
  assert.strictEqual(updatedFis.dailyReports[0].codeAllocations[0].code, 'NEW-CODE');
  assert.strictEqual(updatedFis.dailyReports[0].codeAllocations[0].linkedCode, 'NEW-CODE');
});

test('applyCodeRenamesToBudgetRecord updates historical snapshots, amendments, and draftAmendment while preserving deltas', () => {
  const rawBudget: any = {
    year: 2026,
    status: 'AMENDED',
    diemsBudgetLineCode: 'OLD-EXP',
    depositsInterestBudgetLineCode: 'OLD-EXP',
    categories: [
      {
        id: 'cat1',
        number: 1,
        name: { pl: 'Kat 1', en: 'Cat 1' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [{ id: 'rev1', code: 'OLD-EXP', type: 'REVENUE', name: { pl: 'P', en: 'R' }, budgetedAmount: 300, plannedAmount: 300 }]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'grp1',
              name: { pl: 'G', en: 'G' },
              displayOrder: 1,
              items: [
                {
                  id: 'exp1',
                  code: 'NEW-EXP',
                  type: 'EXPENSE',
                  name: { pl: 'W', en: 'E' },
                  budgetedAmount: 1000,
                  plannedAmount: 1500,
                  amendmentsDelta: 500
                }
              ]
            }
          ]
        }
      }
    ],
    versionHistory: [
      {
        id: 'snap_init',
        type: 'INITIAL_ADOPTION',
        resolutionNumber: 'U1/2026',
        adoptedDate: '2026-01-10',
        categories: [
          {
            id: 'cat1',
            number: 1,
            name: { pl: 'Kat 1', en: 'Cat 1' },
            revenues: {
              enabled: true,
              type: 'REVENUE',
              items: [{ id: 'rev1', code: 'OLD-EXP', type: 'REVENUE', name: { pl: 'P', en: 'R' }, budgetedAmount: 300, plannedAmount: 300 }]
            },
            expenses: {
              enabled: true,
              type: 'EXPENSE',
              items: [
                {
                  id: 'grp1',
                  name: { pl: 'G', en: 'G' },
                  displayOrder: 1,
                  items: [
                    {
                      id: 'exp1',
                      code: 'old-exp',
                      type: 'EXPENSE',
                      name: { pl: 'W', en: 'E' },
                      budgetedAmount: 1000,
                      plannedAmount: 1000
                    }
                  ]
                }
              ]
            }
          }
        ]
      },
      {
        id: 'snap_am1',
        type: 'AMENDMENT',
        resolutionNumber: 'U2/2026',
        adoptedDate: '2026-03-10',
        amendmentId: 'am1',
        categories: [
          {
            id: 'cat1',
            number: 1,
            name: { pl: 'Kat 1', en: 'Cat 1' },
            revenues: { enabled: true, type: 'REVENUE', items: [] },
            expenses: {
              enabled: true,
              type: 'EXPENSE',
              items: [
                {
                  id: 'grp1',
                  name: { pl: 'G', en: 'G' },
                  displayOrder: 1,
                  items: [
                    {
                      id: 'exp1',
                      code: 'OLD-EXP',
                      type: 'EXPENSE',
                      name: { pl: 'W', en: 'E' },
                      budgetedAmount: 1000,
                      plannedAmount: 1500,
                      amendmentsDelta: 500
                    }
                  ]
                }
              ]
            }
          }
        ]
      }
    ],
    amendments: [
      {
        id: 'am1',
        amendmentNumber: '1/2026',
        resolutionNumber: 'U2/2026',
        date: '2026-03-10',
        status: 'APPROVED',
        items: [
          {
            lineId: 'OLD-EXP',
            budgetCode: 'OLD-EXP',
            lineCode: 'old-exp',
            type: 'EXPENSE',
            changeType: 'MODIFY_LINE',
            currentAmount: 1000,
            proposedAmount: 1500,
            deltaAmount: 500,
            lineName: { pl: 'W', en: 'E' },
            explanation: 'Increase'
          },
          {
            lineId: 'OLD-EXP',
            budgetCode: 'OLD-EXP',
            lineCode: 'OLD-EXP',
            type: 'REVENUE',
            changeType: 'MODIFY_LINE',
            currentAmount: 300,
            proposedAmount: 350,
            deltaAmount: 50,
            lineName: { pl: 'P', en: 'R' },
            explanation: 'Rev'
          }
        ],
        totalRevenueDelta: 0,
        totalExpenseDelta: 500,
        netBudgetDelta: -500
      }
    ],
    draftAmendment: {
      id: 'draft1',
      updatedAt: '2026-04-01',
      draftCategories: [
        {
          id: 'cat1',
          number: 1,
          name: { pl: 'Kat 1', en: 'Cat 1' },
          revenues: { enabled: true, type: 'REVENUE', items: [] },
          expenses: {
            enabled: true,
            type: 'EXPENSE',
            items: [{ code: 'OLD-EXP', type: 'EXPENSE', name: { pl: 'W', en: 'E' }, budgetedAmount: 1000, plannedAmount: 1700 }]
          }
        }
      ],
      itemsDiff: [
        {
          lineId: 'OLD-EXP',
          budgetCode: 'OLD-EXP',
          lineCode: 'OLD-EXP',
          type: 'EXPENSE',
          changeType: 'MODIFY_LINE',
          currentAmount: 1500,
          proposedAmount: 1700,
          deltaAmount: 200,
          lineName: { pl: 'W', en: 'E' },
          explanation: 'Draft'
        }
      ],
      totalRevenueDelta: 0,
      totalExpenseDelta: 200,
      netBudgetDelta: -200
    }
  };

  const changed = applyCodeRenamesToBudgetRecord(rawBudget, [
    { oldCode: 'OLD-EXP', newCode: 'NEW-EXP', codeType: 'BUDGET_CODE', lineType: 'EXPENSE' }
  ]);
  assert.strictEqual(changed, true);

  const hydrated = new AnnualBudget(rawBudget);
  const expLine = hydrated.findLineByCode('NEW-EXP', 'EXPENSE');
  assert.ok(expLine);
  assert.strictEqual(expLine.budgetedAmount, 1000);
  assert.strictEqual(expLine.amendmentsDelta, 500);
  assert.strictEqual(expLine.plannedAmount, 1500);

  // Revenue line with the same old code must remain untouched when lineType is EXPENSE
  assert.ok(hydrated.findLineByCode('OLD-EXP', 'REVENUE'));
  assert.strictEqual(hydrated.diemsBudgetLineCode, 'NEW-EXP');
  assert.strictEqual(hydrated.depositsInterestBudgetLineCode, 'OLD-EXP');

  // Historical snapshots & amendments updated
  const initExp = (hydrated.versionHistory[0].categories[0].expenses!.items[0] as any).items[0];
  assert.strictEqual(initExp.code, 'NEW-EXP');
  const amSnapExp = (hydrated.versionHistory[1].categories[0].expenses!.items[0] as any).items[0];
  assert.strictEqual(amSnapExp.code, 'NEW-EXP');
  assert.strictEqual(hydrated.amendments[0].items[0].budgetCode, 'NEW-EXP');
  assert.strictEqual(hydrated.amendments[0].items[0].lineCode, 'NEW-EXP');
  assert.strictEqual(hydrated.amendments[0].items[0].lineId, 'NEW-EXP');
  assert.strictEqual(hydrated.amendments[0].items[1].budgetCode, 'OLD-EXP');
  assert.strictEqual((hydrated.draftAmendment!.draftCategories[0].expenses!.items[0] as any).code, 'NEW-EXP');
  assert.strictEqual(hydrated.draftAmendment!.itemsDiff[0].budgetCode, 'NEW-EXP');
});

test('cascadeYearCodeRenames updates assemblyMeetingCode in annual budget amendments for MEETING_CODE rename', async () => {
  const { ddb, tables } = createMockDb({
    budgets: [
      {
        year: 2026,
        status: 'AMENDED',
        categories: [],
        amendments: [
          {
            id: 'am1',
            amendmentNumber: '1/2026',
            assemblyMeetingCode: 'NA1-OLD',
            date: '2026-04-01',
            status: 'APPROVED',
            items: [],
            totalRevenueDelta: 0,
            totalExpenseDelta: 0,
            netBudgetDelta: 0
          }
        ]
      }
    ]
  });

  await cascadeYearCodeRenames({
    ddb,
    tables,
    year: 2026,
    renames: [{ oldCode: 'NA1-OLD', newCode: 'NA1-NEW', codeType: 'MEETING_CODE' }]
  });

  const updatedBudget = await ddb.get({ TableName: tables.budgets, Key: { year: 2026 } });
  assert.strictEqual(updatedBudget.amendments[0].assemblyMeetingCode, 'NA1-NEW');
});

test('MeetingFolderRecord supports bilingual PL/EN names with automatic fallback in both languages', () => {
  const plOnly = new MeetingFolderRecord({ year: 2026, folderKind: 'EVENT', namePl: 'Spotkania Statutowe' });
  assert.strictEqual(plOnly.name, 'Spotkania Statutowe');
  assert.strictEqual(plOnly.namePl, 'Spotkania Statutowe');
  assert.strictEqual(plOnly.nameEn, undefined);
  assert.strictEqual(getMeetingFolderDisplayName(plOnly, 'pl'), 'Spotkania Statutowe');
  assert.strictEqual(getMeetingFolderDisplayName(plOnly, 'en'), 'Spotkania Statutowe');

  const enOnly = new MeetingFolderRecord({ year: 2026, folderKind: 'GROUP', nameEn: 'Coordinators' });
  assert.strictEqual(enOnly.name, 'Coordinators');
  assert.strictEqual(getMeetingFolderDisplayName(enOnly, 'pl'), 'Coordinators');
  assert.strictEqual(getMeetingFolderDisplayName(enOnly, 'en'), 'Coordinators');

  const both = new MeetingFolderRecord({ year: 2026, folderKind: 'EVENT', namePl: 'Projekty', nameEn: 'Projects' });
  assert.strictEqual(getMeetingFolderDisplayName(both, 'pl'), 'Projekty');
  assert.strictEqual(getMeetingFolderDisplayName(both, 'en'), 'Projects');

  const legacy = new MeetingFolderRecord({ year: 2026, name: 'Legacy Folder' });
  assert.strictEqual(getMeetingFolderDisplayName(legacy, 'pl'), 'Legacy Folder');
  assert.strictEqual(getMeetingFolderDisplayName(legacy, 'en'), 'Legacy Folder');
});

test('evaluateDocumentReconciliation and evaluateFiscalDailyReconciliation flag unbalanced payments and allocations as DISCREPANCY', () => {
  // 1. Fully paid AND allocations sum to target -> PAID
  const balancedDoc = new DocumentRecord({
    id: 'd_ok',
    year: 2026,
    grossAmount: 123,
    vatAmount: 23,
    netAmount: 100,
    isVatDeductible: true,
    linkedTransactions: [{ txId: 't1', amount: 123 }],
    codeAllocations: [{ id: 'a1', linkedCode: 'C1', code: 'C1', allocatedGrossAmount: 123, allocatedNetAmount: 100 }]
  });
  assert.strictEqual(balancedDoc.status, 'PAID');
  assert.strictEqual(balancedDoc.isPaid, true);
  assert.strictEqual(evaluateDocumentReconciliation(balancedDoc, false).status, 'PAID');

  // 2. Overpaid -> DISCREPANCY (both model status and evaluation)
  const overpaidDoc = new DocumentRecord({
    id: 'd_over',
    year: 2026,
    grossAmount: 100,
    vatAmount: 0,
    netAmount: 100,
    status: 'SETTLED',
    linkedTransactions: [{ txId: 't1', amount: 120 }],
    codeAllocations: [{ id: 'a1', linkedCode: 'C1', code: 'C1', allocatedGrossAmount: 100, allocatedNetAmount: 100 }]
  });
  assert.strictEqual(overpaidDoc.status, 'DISCREPANCY');
  assert.strictEqual(overpaidDoc.isPaid, false);
  const overpaidEval = evaluateDocumentReconciliation(overpaidDoc, true);
  assert.strictEqual(overpaidEval.status, 'DISCREPANCY');
  assert.strictEqual(overpaidEval.paymentDiscrepancy, true);

  // 3. Settled payment with missing code allocations -> DISCREPANCY (not PAID)
  const settledNoAlloc = new DocumentRecord({
    id: 'd_noalloc',
    year: 2026,
    grossAmount: 110,
    vatAmount: 0,
    netAmount: 110,
    currency: 'EUR',
    linkedTransactions: [{ txId: 't1', amount: 110 }],
    codeAllocations: []
  });
  const noAllocEval = evaluateDocumentReconciliation(settledNoAlloc, true);
  assert.strictEqual(noAllocEval.status, 'DISCREPANCY');
  assert.strictEqual(noAllocEval.missingAllocationOnSettledPayment, true);

  // 4. Unbalanced code allocations (partial or over) -> DISCREPANCY
  const badAlloc = new DocumentRecord({
    id: 'd_badalloc',
    year: 2026,
    grossAmount: 100,
    vatAmount: 0,
    netAmount: 100,
    linkedTransactions: [{ txId: 't1', amount: 100 }],
    codeAllocations: [{ id: 'a1', linkedCode: 'C1', code: 'C1', allocatedGrossAmount: 80, allocatedNetAmount: 80 }]
  });
  const badAllocEval = evaluateDocumentReconciliation(badAlloc, true);
  assert.strictEqual(badAllocEval.status, 'DISCREPANCY');
  assert.strictEqual(badAllocEval.allocationDiscrepancy, true);
  assert.strictEqual(badAllocEval.allocationDelta, 20);

  // 5. Unpaid uncoded doc -> UNPAID; partially paid coded doc -> PARTIALLY_PAID
  const freshKsefDoc = new DocumentRecord({
    id: 'd_fresh',
    year: 2026,
    grossAmount: 100,
    netAmount: 100
  });
  assert.strictEqual(freshKsefDoc.status, 'UNPAID');
  assert.strictEqual(evaluateDocumentReconciliation(freshKsefDoc, true).status, 'UNPAID');

  const partialPaidDoc = new DocumentRecord({
    id: 'd_part',
    year: 2026,
    grossAmount: 100,
    netAmount: 100,
    linkedTransactions: [{ txId: 't1', amount: 50 }],
    codeAllocations: [{ id: 'a1', linkedCode: 'C1', code: 'C1', allocatedGrossAmount: 100, allocatedNetAmount: 100 }]
  });
  assert.strictEqual(evaluateDocumentReconciliation(partialPaidDoc, true).status, 'PARTIALLY_PAID');

  // 6. Fiscal daily report evaluation
  assert.strictEqual(
    evaluateFiscalDailyReconciliation(
      {
        grossAmount: 200,
        netAmount: 200,
        paidAmount: 250,
        codeAllocations: [{ id: 'a1', linkedCode: 'F1', linkedCodeType: 'BUDGET_CODE', allocatedGrossAmount: 200, allocatedVatAmount: 0, allocatedNetAmount: 200 }]
      },
      true
    ).status,
    'DISCREPANCY'
  );
  assert.strictEqual(
    evaluateFiscalDailyReconciliation(
      {
        grossAmount: 200,
        netAmount: 200,
        paidAmount: 200,
        codeAllocations: [{ id: 'a1', linkedCode: 'F1', linkedCodeType: 'BUDGET_CODE', allocatedGrossAmount: 200, allocatedVatAmount: 0, allocatedNetAmount: 200 }]
      },
      true
    ).status,
    'PAID'
  );
});

test('Cross-currency settlement syncs tx allocatedAmount in tx currency and targetAllocatedAmount in document currency', async () => {
  const plnDoc = new DocumentRecord({
    id: 'doc_pln_cross',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: 454.79,
    vatAmount: 0,
    netAmount: 454.79,
    issuedBy: 'Carrefour Polska',
    invoiceNumber: 'FV/628/189/2026',
    codeAllocations: [{ id: 'a1', linkedCode: 'OPS', code: 'OPS', allocatedGrossAmount: 454.79, allocatedNetAmount: 454.79 }]
  });
  const eurTx = new BankTransactionRecord({
    id: 'tx_eur_cross',
    year: 2026,
    bookingDate: '2026-04-20',
    amount: -107.4,
    currency: 'EUR',
    exchangeRate: 4.2346,
    exchangeDate: '2026-04-17',
    partyName: 'Carrefour Polska',
    settlements: [
      {
        settlementId: 'set_doc_doc_pln_cross',
        targetType: 'DOCUMENT',
        targetId: 'doc_pln_cross',
        targetLabel: 'FV/628/189/2026',
        allocatedAmount: 107.4,
        targetAllocatedAmount: 454.79,
        targetCurrency: 'PLN'
      }
    ]
  });

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(plnDoc))],
    txs: [JSON.parse(JSON.stringify(eurTx))]
  });

  assert.strictEqual(eurTx.reconciliationStatus, 'MATCHED');
  await syncTransactionToTargets(ddb, tables, null, eurTx);

  const syncedDoc = new DocumentRecord(ddb.docs.get('doc_pln_cross'));
  assert.strictEqual(syncedDoc.paidAmount, 454.79);
  assert.strictEqual(syncedDoc.isPaid, true);
  assert.strictEqual(syncedDoc.status, 'PAID');
  assert.strictEqual(syncedDoc.linkedTransactions[0].amount, 454.79);

  // Editing from doc side preserves EUR allocatedAmount on tx and updates PLN targetAllocatedAmount
  await syncDocumentToTransactions(ddb, tables, syncedDoc, syncedDoc);
  const syncedTx = new BankTransactionRecord(ddb.txs.get('tx_eur_cross'));
  assert.strictEqual(syncedTx.reconciliationStatus, 'MATCHED');
  assert.strictEqual(syncedTx.settlements[0].allocatedAmount, 107.4);
  assert.strictEqual(syncedTx.settlements[0].targetAllocatedAmount, 454.79);
  assert.strictEqual(syncedTx.settlements[0].targetCurrency, 'PLN');
});

test('One-way sync Document -> Delegation (DELEGATION origin, bank tx conversion, and delegation delete cleanup)', async () => {
  const ksefDoc = new DocumentRecord({
    id: 'doc_ksef_1',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: 220,
    vatAmount: 16.3,
    netAmount: 203.7,
    issuedBy: 'PKP Intercity',
    invoiceNumber: 'FV/PKP/001/2026',
    ksefNumber: 'KSEF-123',
    issuedOn: '2026-05-10',
    paymentOrigin: 'DELEGATION',
    delegationId: 'del_1',
    linkedDelegationId: 'del_1',
    codeAllocations: []
  });
  recomputeDocumentPaymentState(ksefDoc);

  const del = new DelegationRecord({
    id: 'del_1',
    year: 2026,
    sequenceNumber: '03/05/2026',
    recipientName: 'Jan Kowalski',
    ticketsAmount: 220,
    diemAmount: 90
  });

  const plainDel = { ...JSON.parse(JSON.stringify(del)), subledgerType: 'delegations' };
  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(ksefDoc))],
    subledgers: [plainDel],
    txs: [
      JSON.parse(
        JSON.stringify(
          new BankTransactionRecord({
            id: 'tx_cover_1',
            year: 2026,
            bookingDate: '2026-05-20',
            amount: -220,
            currency: 'PLN',
            partyName: 'PKP Intercity'
          })
        )
      )
    ]
  });

  // 1. Linking from Document side marks invoice PAID by DELEGATION without needing budget code allocation (N/A)
  assert.strictEqual(ksefDoc.paidAmount, 220);
  assert.strictEqual(ksefDoc.isPaid, true);
  assert.strictEqual(ksefDoc.status, 'PAID');
  const recSummary = evaluateDocumentReconciliation(ksefDoc, true);
  assert.strictEqual(recSummary.status, 'PAID');
  assert.strictEqual(recSummary.missingAllocationOnSettledPayment, false);

  await syncDocumentToDelegations(ddb, tables, null, ksefDoc);
  const updatedDel = new DelegationRecord(ddb.subs.get('del_1'));
  assert.deepStrictEqual(updatedDel.linkedDocumentIds, ['doc_ksef_1']);
  assert.strictEqual(updatedDel.linkedDocumentSummaries?.length, 1);
  assert.strictEqual(updatedDel.ticketsAmount, 220);
  assert.strictEqual(updatedDel.diemAmount, 90);

  // 2. Assigning a bank transaction converts doc_ksef_1 to TRANSACTIONS and removes derived ref from Delegation
  const prevTx = new BankTransactionRecord(ddb.txs.get('tx_cover_1'));
  const nextTx = new BankTransactionRecord({
    ...JSON.parse(JSON.stringify(prevTx)),
    settlements: [
      {
        settlementId: 'set_doc_ksef_1',
        targetType: 'DOCUMENT',
        targetId: 'doc_ksef_1',
        targetLabel: 'FV/PKP/001/2026',
        allocatedAmount: 220
      }
    ]
  });
  await syncTransactionToTargets(ddb, tables, prevTx, nextTx);

  const convertedKsef = new DocumentRecord(ddb.docs.get('doc_ksef_1'));
  assert.strictEqual(convertedKsef.paymentOrigin, 'TRANSACTIONS');
  assert.strictEqual(convertedKsef.linkedDelegationId, '');
  assert.strictEqual(convertedKsef.linkedTransactions.length, 1);

  const delAfterTxConvert = new DelegationRecord(ddb.subs.get('del_1'));
  assert.deepStrictEqual(delAfterTxConvert.linkedDocumentIds, []);

  // 3. Re-linking from Document side and then deleting Delegation resets invoice cleanly
  const prevDoc3 = new DocumentRecord(ddb.docs.get('doc_ksef_1'));
  const nextDoc3 = new DocumentRecord({
    ...JSON.parse(JSON.stringify(prevDoc3)),
    linkedTransactions: [],
    paymentOrigin: 'DELEGATION',
    delegationId: 'del_1',
    linkedDelegationId: 'del_1'
  });
  recomputeDocumentPaymentState(nextDoc3);
  await ddb.put({ TableName: tables.documents, Item: JSON.parse(JSON.stringify(nextDoc3)) });
  await syncDocumentToDelegations(ddb, tables, prevDoc3, nextDoc3);

  const delRestored = new DelegationRecord(ddb.subs.get('del_1'));
  assert.deepStrictEqual(delRestored.linkedDocumentIds, ['doc_ksef_1']);

  await unlinkDeletedDelegationFromDocuments(ddb, tables, delRestored);
  const ksefAfterDelDelete = new DocumentRecord(ddb.docs.get('doc_ksef_1'));
  assert.strictEqual(ksefAfterDelDelete.paymentOrigin, 'TRANSACTIONS');
  assert.strictEqual(ksefAfterDelDelete.linkedDelegationId, '');
  assert.strictEqual(ksefAfterDelDelete.isPaid, false);
  assert.strictEqual(ksefAfterDelDelete.status, 'UNPAID');
});

test('Correction chains (F1 <- K1 <- K2), zero-out corrections, cash refunds, cycle guard, and closed year block', async () => {
  const f1 = new DocumentRecord({
    id: 'doc_f1',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: 1000,
    vatAmount: 187,
    netAmount: 813,
    invoiceNumber: 'FV/001/2026',
    issuedBy: 'Vendor Sp. z o.o.',
    issuedOn: '2026-06-01',
    codeAllocations: [{ id: 'a1', linkedCode: 'OPS', code: 'OPS', allocatedGrossAmount: 1000, allocatedNetAmount: 813 }]
  });
  const k1 = new DocumentRecord({
    id: 'doc_k1',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: -400,
    vatAmount: -74.8,
    netAmount: -325.2,
    invoiceNumber: 'KOR/001/2026',
    ksefInvoiceType: 'KOR',
    issuedBy: 'Vendor Sp. z o.o.',
    issuedOn: '2026-06-05',
    documentRelations: [
      { relationId: 'r1', role: 'CORRECTION_OF', targetDocId: 'doc_f1', affectsPayableBalance: true }
    ],
    codeAllocations: [{ id: 'ak1', linkedCode: 'OPS', code: 'OPS', allocatedGrossAmount: -400, allocatedNetAmount: -325.2 }]
  });
  const k2 = new DocumentRecord({
    id: 'doc_k2',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: 100,
    vatAmount: 18.7,
    netAmount: 81.3,
    invoiceNumber: 'KOR/002/2026',
    ksefInvoiceType: 'KOR',
    issuedBy: 'Vendor Sp. z o.o.',
    issuedOn: '2026-06-10',
    documentRelations: [
      { relationId: 'r2', role: 'CORRECTION_OF', targetDocId: 'doc_k1', affectsPayableBalance: true }
    ],
    codeAllocations: [{ id: 'ak2', linkedCode: 'OPS', code: 'OPS', allocatedGrossAmount: 100, allocatedNetAmount: 81.3 }]
  });

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(f1))],
    txs: [
      JSON.parse(
        JSON.stringify(
          new BankTransactionRecord({
            id: 'tx_pay_700',
            year: 2026,
            bookingDate: '2026-06-15',
            amount: -700,
            currency: 'PLN',
            partyName: 'Vendor Sp. z o.o.'
          })
        )
      ),
      JSON.parse(
        JSON.stringify(
          new BankTransactionRecord({
            id: 'tx_refund_300',
            year: 2026,
            bookingDate: '2026-06-20',
            amount: 300,
            currency: 'PLN',
            partyName: 'Vendor Sp. z o.o.'
          })
        )
      )
    ]
  });

  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });

  // 1. Link K1 -> F1 and then K2 -> K1 (multi-hop chain)
  await syncDocumentRelations(ddb, tables, null, k1, { configurations: openConfigs });
  const k2Synced = (await syncDocumentRelations(ddb, tables, null, k2, { configurations: openConfigs }))!;

  assert.strictEqual(k2Synced.correctionGroupId, 'doc_f1');
  assert.strictEqual(k2Synced.correctionGroupMembers?.length, 3);
  assert.strictEqual(k2Synced.groupTargetGrossAmount, 700);
  assert.strictEqual(k2Synced.status, 'UNPAID');

  const f1InGroup = new DocumentRecord(ddb.docs.get('doc_f1'));
  assert.strictEqual(f1InGroup.correctionGroupId, 'doc_f1');
  assert.strictEqual(f1InGroup.correctionGroupMembers?.length, 3);
  assert.strictEqual(f1InGroup.groupTargetGrossAmount, 700);
  assert.strictEqual(evaluateDocumentReconciliation(f1InGroup, true).status, 'UNPAID');

  // 2. Reject cycles: cannot make F1 CORRECTION_OF K2
  const f1CycleAttempt = new DocumentRecord({
    ...JSON.parse(JSON.stringify(f1InGroup)),
    documentRelations: [
      ...(f1InGroup.documentRelations || []),
      { relationId: 'cycle', role: 'CORRECTION_OF', targetDocId: 'doc_k2', affectsPayableBalance: true }
    ]
  });
  await assert.rejects(() => syncDocumentRelations(ddb, tables, f1InGroup, f1CycleAttempt, { configurations: openConfigs }), /Cyclic/);

  // 3. Reject cross-closed-year link (2025 closed)
  const closedConfigs = new Configurations({ financesConfig: { closedYears: { '2025': { isClosed: true } } } as any });
  const doc2025 = new DocumentRecord({
    id: 'doc_2025_closed',
    year: 2025,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: 200,
    invoiceNumber: 'FV/2025'
  });
  await ddb.put({ TableName: tables.documents, Item: JSON.parse(JSON.stringify(doc2025)) });
  const linkTo2025 = new DocumentRecord({
    ...JSON.parse(JSON.stringify(k2Synced)),
    documentRelations: [
      ...(k2Synced.documentRelations || []),
      { relationId: 'r_closed', role: 'REFERENCE', targetDocId: 'doc_2025_closed', affectsPayableBalance: false }
    ]
  });
  await assert.rejects(() => syncDocumentRelations(ddb, tables, k2Synced, linkTo2025, { configurations: closedConfigs }), /closed/);

  // 4. Settling group remaining 700 PLN via bank outflow marks all 3 documents PAID
  const txPayPrev = new BankTransactionRecord(ddb.txs.get('tx_pay_700'));
  const txPayNext = new BankTransactionRecord({
    ...JSON.parse(JSON.stringify(txPayPrev)),
    settlements: [
      { settlementId: 's1', targetType: 'DOCUMENT', targetId: 'doc_f1', targetLabel: 'FV/001/2026', allocatedAmount: 700 }
    ]
  });
  await syncTransactionToTargets(ddb, tables, txPayPrev, txPayNext);
  for (const id of ['doc_f1', 'doc_k1', 'doc_k2']) {
    const member = new DocumentRecord(ddb.docs.get(id));
    assert.strictEqual(member.status, 'PAID', `${id} should be PAID after 700 settlement`);
    assert.strictEqual(evaluateDocumentReconciliation(member, true).status, 'PAID');
  }

  // 5. Also verify cash refund scenario: F1 paid 1000 (-1000 outflow) -> DISCREPANCY (300 refund due) -> +300 INFLOW refund -> PAID
  const txPayOver = new BankTransactionRecord({
    ...JSON.parse(JSON.stringify(txPayNext)),
    amount: -1000,
    settlements: [
      { settlementId: 's1', targetType: 'DOCUMENT', targetId: 'doc_f1', targetLabel: 'FV/001/2026', allocatedAmount: 1000 }
    ]
  });
  await syncTransactionToTargets(ddb, tables, txPayNext, txPayOver);
  assert.strictEqual(new DocumentRecord(ddb.docs.get('doc_f1')).status, 'DISCREPANCY');

  const txRefundPrev = new BankTransactionRecord(ddb.txs.get('tx_refund_300'));
  const txRefundNext = new BankTransactionRecord({
    ...JSON.parse(JSON.stringify(txRefundPrev)),
    settlements: [
      { settlementId: 's_ref', targetType: 'DOCUMENT', targetId: 'doc_k1', targetLabel: 'KOR/001/2026', allocatedAmount: 300 }
    ]
  });
  await syncTransactionToTargets(ddb, tables, txRefundPrev, txRefundNext);
  assert.strictEqual(new DocumentRecord(ddb.docs.get('doc_f1')).groupNetPaidAmount, 700);
  assert.strictEqual(new DocumentRecord(ddb.docs.get('doc_f1')).status, 'PAID');
  assert.strictEqual(new DocumentRecord(ddb.docs.get('doc_k1')).status, 'PAID');
});

test('Mutual document compensations (partial offset + difference payment, currency guard, and cleanup)', async () => {
  const costDoc = new DocumentRecord({
    id: 'doc_comp_cost',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    grossAmount: 1000,
    vatAmount: 0,
    netAmount: 1000,
    invoiceNumber: 'FV/COST/1000',
    issuedBy: 'Partner Alpha',
    issuedByTaxId: '1111111111',
    codeAllocations: [{ id: 'ac', linkedCode: 'EV', code: 'EV', allocatedGrossAmount: 1000, allocatedNetAmount: 1000 }]
  });
  const revDoc = new DocumentRecord({
    id: 'doc_comp_rev',
    year: 2026,
    documentType: 'REVENUE',
    currency: 'PLN',
    grossAmount: 350,
    vatAmount: 0,
    netAmount: 350,
    invoiceNumber: 'FV/REV/350',
    issuedTo: 'Partner Alpha',
    issuedToTaxId: '1111111111',
    codeAllocations: [{ id: 'ar', linkedCode: 'PART', code: 'PART', allocatedGrossAmount: 350, allocatedNetAmount: 350 }]
  });
  const eurCost = new DocumentRecord({
    id: 'doc_eur_mismatch',
    year: 2026,
    documentType: 'COST',
    currency: 'EUR',
    grossAmount: 100,
    invoiceNumber: 'FV/EUR/100'
  });

  const { ddb, tables } = createMockDb({
    docs: [
      JSON.parse(JSON.stringify(costDoc)),
      JSON.parse(JSON.stringify(revDoc)),
      JSON.parse(JSON.stringify(eurCost))
    ],
    txs: [
      JSON.parse(
        JSON.stringify(
          new BankTransactionRecord({
            id: 'tx_diff_650',
            year: 2026,
            bookingDate: '2026-07-02',
            amount: -650,
            currency: 'PLN',
            partyName: 'Partner Alpha'
          })
        )
      )
    ]
  });

  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });

  // Currency mismatch must reject
  const badComp = new DocumentCompensationRecord({
    id: 'comp_bad',
    year: 2026,
    compensationNumber: 'KOMP/BAD',
    currency: 'PLN',
    costItems: [{ docId: 'doc_eur_mismatch', year: 2026, documentType: 'COST', invoiceNumber: 'FV/EUR/100', currency: 'EUR', compensatedAmount: 100 }],
    revenueItems: [{ docId: 'doc_comp_rev', year: 2026, documentType: 'REVENUE', invoiceNumber: 'FV/REV/350', currency: 'PLN', compensatedAmount: 100 }]
  });
  await assert.rejects(() => syncCompensationToDocuments(ddb, tables, null, badComp, { configurations: openConfigs }), /currency mismatch/i);

  // Valid partial compensation: 350 offset
  const comp = new DocumentCompensationRecord({
    id: 'comp_1',
    year: 2026,
    compensationNumber: 'KOMP/01/2026',
    compensationDate: '2026-07-01',
    counterpartyName: 'Partner Alpha',
    counterpartyTaxId: '1111111111',
    currency: 'PLN',
    costItems: [{ docId: 'doc_comp_cost', year: 2026, documentType: 'COST', invoiceNumber: 'FV/COST/1000', currency: 'PLN', compensatedAmount: 350 }],
    revenueItems: [{ docId: 'doc_comp_rev', year: 2026, documentType: 'REVENUE', invoiceNumber: 'FV/REV/350', currency: 'PLN', compensatedAmount: 350 }]
  });

  await syncCompensationToDocuments(ddb, tables, null, comp, { configurations: openConfigs });

  const revAfterComp = new DocumentRecord(ddb.docs.get('doc_comp_rev'));
  assert.strictEqual(revAfterComp.compensatedAmount, 350);
  assert.strictEqual(revAfterComp.paidAmount, 350);
  assert.strictEqual(revAfterComp.status, 'PAID');

  const costAfterComp = new DocumentRecord(ddb.docs.get('doc_comp_cost'));
  assert.strictEqual(costAfterComp.compensatedAmount, 350);
  assert.strictEqual(costAfterComp.paidAmount, 350);
  assert.strictEqual(costAfterComp.status, 'PARTIALLY_PAID');

  // Bank transfer of remaining 650 closes COST document to PAID
  const prevDiffTx = new BankTransactionRecord(ddb.txs.get('tx_diff_650'));
  const nextDiffTx = new BankTransactionRecord({
    ...JSON.parse(JSON.stringify(prevDiffTx)),
    settlements: [
      { settlementId: 'set_diff', targetType: 'DOCUMENT', targetId: 'doc_comp_cost', targetLabel: 'FV/COST/1000', allocatedAmount: 650 }
    ]
  });
  await syncTransactionToTargets(ddb, tables, prevDiffTx, nextDiffTx);
  const costFinal = new DocumentRecord(ddb.docs.get('doc_comp_cost'));
  assert.strictEqual(costFinal.paidAmount, 1000);
  assert.strictEqual(costFinal.status, 'PAID');

  // Deleting compensation drops REV back to UNPAID and COST back to PARTIALLY_PAID (650/1000)
  await syncCompensationToDocuments(ddb, tables, comp, null, { configurations: openConfigs });
  assert.strictEqual(new DocumentRecord(ddb.docs.get('doc_comp_rev')).status, 'UNPAID');
  assert.strictEqual(new DocumentRecord(ddb.docs.get('doc_comp_cost')).status, 'PARTIALLY_PAID');
});

test('Bank payment matching closes MAKRO invoice with Rozliczenie kaucja (490.65 vs P_15 466.15) to PAID', async () => {
  const makroDoc = new DocumentRecord({
    id: 'doc_makro_kaucja',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: '0/0(017)0007/077088',
    currency: 'PLN',
    invoiceSubtotalGrossAmount: 466.15,
    additionalChargesAmount: 24.5,
    settlementCharges: [
      { id: 'c1', kind: 'CHARGE', amount: 24.0, reason: 'KAUCJA ALU 24X0,5', source: 'KSEF' },
      { id: 'c2', kind: 'CHARGE', amount: 0.5, reason: 'KAUCJA ALU 1X0,5', source: 'KSEF' }
    ],
    grossAmount: 490.65,
    vatAmount: 79.85,
    netAmount: 410.8,
    codeAllocations: [
      { id: 'a1', linkedCodeType: 'BUDGET_CODE', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 466.15, allocatedVatAmount: 79.85, allocatedNetAmount: 386.3 },
      { id: 'a2', linkedCodeType: 'BUDGET_CODE', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 24.5, allocatedVatAmount: 0, allocatedNetAmount: 24.5, description: 'KAUCJA' }
    ]
  });

  const { ddb, tables } = createMockDb({ docs: [JSON.parse(JSON.stringify(makroDoc))] });
  const tx = new BankTransactionRecord({
    id: 'tx_makro_490',
    year: 2026,
    bookingDate: '2026-03-18',
    amount: -490.65,
    currency: 'PLN',
    partyName: 'MAKRO CASH AND CARRY',
    settlements: [
      { settlementId: 's_makro', targetType: 'DOCUMENT', targetId: 'doc_makro_kaucja', targetLabel: '0/0(017)0007/077088', allocatedAmount: 490.65 }
    ]
  });
  ddb.txs.set(tx.id, JSON.parse(JSON.stringify(tx)));

  await syncTransactionToTargets(ddb, tables, null, tx);
  const settled = new DocumentRecord(ddb.docs.get('doc_makro_kaucja'));
  assert.strictEqual(settled.paidAmount, 490.65);
  assert.strictEqual(settled.isPaid, true);
  assert.strictEqual(settled.status, 'PAID');
});

test('Zero-amount and standalone negative COST/REVENUE documents evaluate status, sync bank refunds, and link data-corrections', async () => {
  // 1. Standalone 0.00 manual COST / REVENUE doc without cash -> PAID (0/0), or DISCREPANCY if stray payment linked
  const zeroManual = new DocumentRecord({
    id: 'doc_zero_data',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'KOR-DANE/01/2026',
    currency: 'PLN',
    grossAmount: 0,
    vatAmount: 0,
    netAmount: 0,
    codeAllocations: []
  });
  assert.strictEqual(zeroManual.status, 'PAID');
  assert.strictEqual(evaluateDocumentReconciliation(zeroManual, false).status, 'PAID');

  const zeroWithStrayCash = new DocumentRecord({
    id: 'doc_zero_stray',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'KOR-DANE/01/2026',
    currency: 'PLN',
    grossAmount: 0,
    vatAmount: 0,
    netAmount: 0,
    linkedTransactions: [{ txId: 'tx_stray', amount: 10, txDirection: 'OUTFLOW' }]
  });
  assert.strictEqual(zeroWithStrayCash.status, 'DISCREPANCY');
  assert.strictEqual(evaluateDocumentReconciliation(zeroWithStrayCash, false).status, 'DISCREPANCY');

  // 2. Linking 0.00 data-correction to unpaid 1000 original preserves 1000 group payable balance
  const origDoc = new DocumentRecord({
    id: 'doc_orig_1000',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/1000/2026',
    currency: 'PLN',
    grossAmount: 1000,
    vatAmount: 0,
    netAmount: 1000,
    codeAllocations: [{ id: 'a1', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 1000, allocatedNetAmount: 1000 }]
  });

  // 3. Standalone negative COST (-200 refund for returned goods) + INFLOW +200 bank tx -> PAID
  const negCostDoc = new DocumentRecord({
    id: 'doc_neg_cost',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'KOR-ZWROT/COST/2026',
    currency: 'PLN',
    grossAmount: -200,
    vatAmount: 0,
    netAmount: -200,
    codeAllocations: [{ id: 'ac_neg', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: -200, allocatedNetAmount: -200 }]
  });
  assert.strictEqual(negCostDoc.status, 'UNPAID');

  // 4. Standalone negative REVENUE (-150 revenue refund) + OUTFLOW -150 bank tx -> PAID
  const negRevDoc = new DocumentRecord({
    id: 'doc_neg_rev',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'KOR-ZWROT/REV/2026',
    currency: 'PLN',
    grossAmount: -150,
    vatAmount: 0,
    netAmount: -150,
    codeAllocations: [{ id: 'ar_neg', linkedCode: 'R1', code: 'R1', allocatedGrossAmount: -150, allocatedNetAmount: -150 }]
  });
  assert.strictEqual(negRevDoc.status, 'UNPAID');

  const txCostRefundInflow = new BankTransactionRecord({
    id: 'tx_cost_refund_200',
    year: 2026,
    bookingDate: '2026-08-01',
    amount: 200,
    currency: 'PLN',
    partyName: 'Sklep Alfa',
    settlements: [{ settlementId: 's_cr', targetType: 'DOCUMENT', targetId: 'doc_neg_cost', targetLabel: 'KOR-ZWROT/COST/2026', allocatedAmount: 200 }]
  });
  const txRevRefundOutflow = new BankTransactionRecord({
    id: 'tx_rev_refund_150',
    year: 2026,
    bookingDate: '2026-08-02',
    amount: -150,
    currency: 'PLN',
    partyName: 'Klient Beta',
    settlements: [{ settlementId: 's_rr', targetType: 'DOCUMENT', targetId: 'doc_neg_rev', targetLabel: 'KOR-ZWROT/REV/2026', allocatedAmount: 150 }]
  });

  const { ddb, tables } = createMockDb({
    docs: [origDoc, zeroManual, negCostDoc, negRevDoc].map((d) => JSON.parse(JSON.stringify(d))),
    txs: [txCostRefundInflow, txRevRefundOutflow].map((t) => JSON.parse(JSON.stringify(t)))
  });

  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });
  const zeroLinked = new DocumentRecord({
    ...zeroManual,
    documentRelations: [{ relationId: 'rel_0', role: 'CORRECTION_OF', targetDocId: origDoc.id, affectsPayableBalance: true }]
  });
  await syncDocumentRelations(ddb, tables, zeroManual, zeroLinked, { configurations: openConfigs });
  assert.strictEqual(new DocumentRecord(ddb.docs.get(zeroManual.id)).groupTargetGrossAmount, 1000);
  assert.strictEqual(new DocumentRecord(ddb.docs.get(zeroManual.id)).status, 'UNPAID');

  await syncTransactionToTargets(ddb, tables, null, txCostRefundInflow);
  const settledNegCost = new DocumentRecord(ddb.docs.get(negCostDoc.id));
  assert.strictEqual(settledNegCost.paidAmount, -200);
  assert.strictEqual(settledNegCost.status, 'PAID');
  assert.strictEqual(evaluateDocumentReconciliation(settledNegCost, true).status, 'PAID');

  await syncTransactionToTargets(ddb, tables, null, txRevRefundOutflow);
  const settledNegRev = new DocumentRecord(ddb.docs.get(negRevDoc.id));
  assert.strictEqual(settledNegRev.paidAmount, -150);
  assert.strictEqual(settledNegRev.status, 'PAID');
  assert.strictEqual(evaluateDocumentReconciliation(settledNegRev, true).status, 'PAID');
});

test('Compensations support EUR, block originalCurrency FX docs in PLN, scale unequal sides, and combine cleanly with Advance remaining balance', async () => {
  // 1. Scale unequal sides: 1000 cost vs 350 revenue -> 350 on each side
  const scaledCost = scaleCompensationSideToTarget(
    [{ docId: 'd1', year: 2026, documentType: 'COST', invoiceNumber: 'FV/1', currency: 'PLN', compensatedAmount: 1000 }],
    350
  );
  assert.strictEqual(scaledCost[0].compensatedAmount, 350);

  // 2. Partial compensation + Advance covers only remaining (1000 - 350 = 650) without overpayment discrepancy
  const docPartialAdv = new DocumentRecord({
    id: 'doc_partial_comp_adv',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/ADV/1000',
    currency: 'PLN',
    grossAmount: 1000,
    vatAmount: 0,
    netAmount: 1000,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_1',
    linkedAdvanceAmount: 650,
    linkedCompensations: [
      {
        compensationId: 'comp_p',
        compensationNumber: 'KOMP/P/2026',
        compensationDate: '2026-08-05',
        amount: 350,
        counterpartyDocNumbers: ['FV/REV/350'],
        counterpartyDocIds: ['doc_rev_350']
      }
    ],
    codeAllocations: [{ id: 'a_adv', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 1000, allocatedNetAmount: 1000 }]
  });
  assert.strictEqual(docPartialAdv.compensatedAmount, 350);
  assert.strictEqual(docPartialAdv.paidAmount, 1000);
  assert.strictEqual(docPartialAdv.status, 'PAID');
  assert.strictEqual(evaluateDocumentReconciliation(docPartialAdv, true).status, 'PAID');

  // 3. EUR compensation works cleanly while originalCurrency=USD doc is rejected from PLN compensation
  const eurCost = new DocumentRecord({
    id: 'doc_comp_eur_cost',
    year: 2026,
    documentType: 'COST',
    currency: 'EUR',
    grossAmount: 500,
    vatAmount: 0,
    netAmount: 500,
    invoiceNumber: 'FV/EUR/C',
    codeAllocations: [{ id: 'ec1', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
  });
  const eurRev = new DocumentRecord({
    id: 'doc_comp_eur_rev',
    year: 2026,
    documentType: 'REVENUE',
    currency: 'EUR',
    grossAmount: 500,
    vatAmount: 0,
    netAmount: 500,
    invoiceNumber: 'FV/EUR/R',
    codeAllocations: [{ id: 'er1', linkedCode: 'R1', code: 'R1', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
  });
  const usdCost = new DocumentRecord({
    id: 'doc_comp_usd',
    year: 2026,
    documentType: 'COST',
    currency: 'PLN',
    originalCurrency: 'USD',
    originalGrossAmount: 100,
    exchangeRate: 4,
    grossAmount: 400,
    netAmount: 400,
    invoiceNumber: 'FV/USD/100'
  });
  const plnRev = new DocumentRecord({
    id: 'doc_comp_pln_r',
    year: 2026,
    documentType: 'REVENUE',
    currency: 'PLN',
    grossAmount: 400,
    netAmount: 400,
    invoiceNumber: 'FV/PLN/400'
  });

  const { ddb, tables } = createMockDb({
    docs: [eurCost, eurRev, usdCost, plnRev].map((d) => JSON.parse(JSON.stringify(d)))
  });
  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });

  const usdInPlnComp = new DocumentCompensationRecord({
    id: 'comp_usd_reject',
    year: 2026,
    compensationNumber: 'KOMP/USD',
    currency: 'PLN',
    costItems: [{ docId: usdCost.id, year: 2026, documentType: 'COST', invoiceNumber: usdCost.invoiceNumber, currency: 'PLN', compensatedAmount: 400 }],
    revenueItems: [{ docId: plnRev.id, year: 2026, documentType: 'REVENUE', invoiceNumber: plnRev.invoiceNumber, currency: 'PLN', compensatedAmount: 400 }]
  });
  await assert.rejects(
    () => syncCompensationToDocuments(ddb, tables, null, usdInPlnComp, { configurations: openConfigs }),
    /currency mismatch/i
  );

  const eurComp = new DocumentCompensationRecord({
    id: 'comp_eur_ok',
    year: 2026,
    compensationNumber: 'KOMP/EUR/01',
    compensationDate: '2026-08-10',
    counterpartyName: 'EU Partner',
    currency: 'EUR',
    costItems: [{ docId: eurCost.id, year: 2026, documentType: 'COST', invoiceNumber: eurCost.invoiceNumber, currency: 'EUR', compensatedAmount: 500 }],
    revenueItems: [{ docId: eurRev.id, year: 2026, documentType: 'REVENUE', invoiceNumber: eurRev.invoiceNumber, currency: 'EUR', compensatedAmount: 500 }]
  });
  await syncCompensationToDocuments(ddb, tables, null, eurComp, { configurations: openConfigs });
  assert.strictEqual(new DocumentRecord(ddb.docs.get(eurCost.id)).status, 'PAID');
  assert.strictEqual(new DocumentRecord(ddb.docs.get(eurRev.id)).status, 'PAID');

  // 4. Numberless/dateless compensation resolves effective date from latest invoice issuedOn
  const datelessComp = new DocumentCompensationRecord({
    id: 'comp_no_num',
    year: 2026,
    counterpartyName: 'Partner X',
    currency: 'PLN',
    costItems: [
      { docId: 'c1', year: 2026, documentType: 'COST', invoiceNumber: 'FV/1', issuedOn: '2026-04-10', currency: 'PLN', compensatedAmount: 100 }
    ],
    revenueItems: [
      { docId: 'r1', year: 2026, documentType: 'REVENUE', invoiceNumber: 'FS/2', issuedOn: '2026-05-22', currency: 'PLN', compensatedAmount: 100 }
    ]
  });
  assert.strictEqual(datelessComp.compensationNumber, '');
  assert.strictEqual(getCompensationEffectiveDate(datelessComp), '2026-05-22');
  assert.strictEqual(datelessComp.compensationDate, '2026-05-22');
});

test('importCashflowTransactions ignores shifted statementSequenceNumber, matches legacy seq IDs, and preserves identical same-day transfers via balanceAfter', async () => {
  const legacyExisting = {
    id: 'tx_legacy_20261013_121700_3',
    year: 2026,
    accountIban: '32 1090 1883 0000 0001 4919 3171',
    bookingDate: '2026-10-13',
    operationDate: '2026-10-13',
    amount: -1217,
    transferTitle: 'Rachunek do UZ numer 01/10/2026',
    partyName: 'MAŁGORZATA BOROWIECKA',
    partyAccount: '47 1160 2202 0000 0004 6724 6533',
    balanceAfter: 101334.86,
    statementSequenceNumber: 3,
    currency: 'PLN'
  };

  const { ddb, tables } = createMockDb({
    txs: [legacyExisting]
  });
  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });

  // 1. Overlapping export where legacy item now has seq=153, plus two identical same-day Revolut transfers with distinct balanceAfter
  const firstImport = await importCashflowTransactions(
    { ddb, transactionsTable: tables.transactions, configurations: openConfigs },
    {
      year: 2026,
      transactions: [
        {
          accountIban: '32 1090 1883 0000 0001 4919 3171',
          bookingDate: '2026-10-13',
          operationDate: '2026-10-13',
          amount: -1217,
          transferTitle: 'Rachunek do UZ numer 01/10/2026',
          partyName: 'MAŁGORZATA BOROWIECKA',
          partyAccount: '47 1160 2202 0000 0004 6724 6533',
          balanceAfter: 101334.86,
          statementSequenceNumber: 153,
          currency: 'PLN'
        },
        {
          accountIban: '32 1090 1883 0000 0001 4919 3171',
          bookingDate: '2026-03-30',
          operationDate: '2026-03-30',
          amount: 55,
          transferTitle: 'Zofia Stepa ESN UW Warsaw MERCH 2026',
          partyName: 'Revolut Bank UAB',
          partyAccount: 'PL68 2910 0006 2469 8002 1010 0758',
          balanceAfter: 174181.73,
          statementSequenceNumber: 414,
          currency: 'PLN'
        },
        {
          accountIban: '32 1090 1883 0000 0001 4919 3171',
          bookingDate: '2026-03-30',
          operationDate: '2026-03-30',
          amount: 55,
          transferTitle: 'Zofia Stepa ESN UW Warsaw MERCH 2026',
          partyName: 'Revolut Bank UAB',
          partyAccount: 'PL68 2910 0006 2469 8002 1010 0758',
          balanceAfter: 174236.73,
          statementSequenceNumber: 413,
          currency: 'PLN'
        }
      ]
    }
  );

  assert.strictEqual(firstImport.duplicates, 1);
  assert.strictEqual(firstImport.imported, 2);
  assert.strictEqual(ddb.txs.size, 3);

  // 2. Subsequent overlapping CSV export with shifted sequence numbers & IBAN spacing variation -> all detected as duplicates
  const secondImport = await importCashflowTransactions(
    { ddb, transactionsTable: tables.transactions, configurations: openConfigs },
    {
      year: 2026,
      transactions: [
        {
          accountIban: '32109018830000000149193171',
          bookingDate: '2026-03-30',
          operationDate: '2026-03-30',
          amount: 55,
          transferTitle: 'Zofia Stepa ESN UW Warsaw MERCH 2026',
          partyName: 'Revolut Bank UAB',
          partyAccount: 'PL68 2910 0006 2469 8002 1010 0758',
          balanceAfter: 174181.73,
          statementSequenceNumber: 500,
          currency: 'PLN'
        },
        {
          accountIban: '32 1090 1883 0000 0001 4919 3171',
          bookingDate: '2026-03-30',
          operationDate: '2026-03-30',
          amount: 55,
          transferTitle: 'Zofia Stepa ESN UW Warsaw MERCH 2026',
          partyName: 'Revolut Bank UAB',
          partyAccount: 'PL68 2910 0006 2469 8002 1010 0758',
          balanceAfter: 174236.73,
          statementSequenceNumber: 499,
          currency: 'PLN'
        }
      ]
    }
  );

  assert.strictEqual(secondImport.imported, 0);
  assert.strictEqual(secondImport.duplicates, 2);
  assert.strictEqual(ddb.txs.size, 3);
});

test('DocumentRecord omits empty ksefNumber so DynamoDB convertEmptyValues does not write NULL to byKsefNumber GSI', () => {
  const manualDoc = new DocumentRecord({
    id: 'doc_manual_1',
    year: 2026,
    invoiceNumber: 'FV/1/2026',
    ksefNumber: '',
    issuedOn: '   ',
    issuedBy: 'Test Seller',
    grossAmount: 100
  });

  assert.strictEqual(manualDoc.ksefNumber, undefined);
  assert.match(manualDoc.issuedOn, /^\d{4}-\d{2}-\d{2}$/);

  const marshalledManual = marshall(manualDoc, {
    convertEmptyValues: true,
    removeUndefinedValues: true,
    convertClassInstanceToMap: true
  });
  assert.strictEqual('ksefNumber' in marshalledManual, false);
  assert.deepStrictEqual(marshalledManual.issuedOn, { S: manualDoc.issuedOn });

  const ksefDoc = new DocumentRecord({
    id: 'doc_ksef_1',
    year: 2026,
    invoiceNumber: 'FV/2/2026',
    ksefNumber: '  1234567890-20260401-ABCDEF-12  ',
    issuedOn: '2026-04-01'
  });
  assert.strictEqual(ksefDoc.ksefNumber, '1234567890-20260401-ABCDEF-12');

  const marshalledKsef = marshall(ksefDoc, {
    convertEmptyValues: true,
    removeUndefinedValues: true,
    convertClassInstanceToMap: true
  });
  assert.deepStrictEqual(marshalledKsef.ksefNumber, { S: '1234567890-20260401-ABCDEF-12' });

  const rawEmpty = sanitizeDocumentRecordForDynamo({ id: 'doc_raw_1', ksefNumber: '   ' });
  assert.strictEqual('ksefNumber' in rawEmpty, false);

  const rawNonEmpty = sanitizeDocumentRecordForDynamo({ id: 'doc_raw_2', ksefNumber: ' 999-KSEF ' });
  assert.strictEqual(rawNonEmpty.ksefNumber, '999-KSEF');

  const missingInvoiceErrs = new DocumentRecord({ id: 'doc_invalid_1', issuedOn: '2026-04-01', grossAmount: 10 }).validate();
  assert.ok(missingInvoiceErrs.some((e) => e.includes('invoiceNumber')));
  assert.deepStrictEqual(ksefDoc.validate(), []);
});

test('syncDocumentToCompensations recalculates compensationDate and propagates issuedOn/invoiceNumber updates across linked documents', async () => {
  const costDoc = new DocumentRecord({
    id: 'doc_sync_comp_cost',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: '0017/26/FVS',
    issuedOn: '2026-01-31',
    grossAmount: 366.39,
    vatAmount: 68.51,
    netAmount: 297.88,
    currency: 'PLN'
  });
  const revDoc = new DocumentRecord({
    id: 'doc_sync_comp_rev',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'ZEST/01/2026',
    issuedOn: '2026-01-24',
    grossAmount: 957.6,
    vatAmount: 21.99,
    netAmount: 935.61,
    currency: 'PLN'
  });

  const comp = new DocumentCompensationRecord({
    id: 'comp_sync_date',
    year: 2026,
    counterpartyName: 'Sindbad IT Sp. z o.o.',
    counterpartyTaxId: '9542334937',
    currency: 'PLN',
    costItems: [
      {
        docId: costDoc.id,
        year: 2026,
        documentType: 'COST',
        invoiceNumber: costDoc.invoiceNumber,
        issuedOn: costDoc.issuedOn,
        currency: 'PLN',
        compensatedAmount: 366.39
      }
    ],
    revenueItems: [
      {
        docId: revDoc.id,
        year: 2026,
        documentType: 'REVENUE',
        invoiceNumber: revDoc.invoiceNumber,
        issuedOn: revDoc.issuedOn,
        currency: 'PLN',
        compensatedAmount: 366.39
      }
    ]
  });

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(costDoc)), JSON.parse(JSON.stringify(revDoc))],
    subledgers: [{ ...JSON.parse(JSON.stringify(comp)), subledgerType: 'compensations' }]
  });
  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });

  await syncCompensationToDocuments(ddb, tables, null, comp, { configurations: openConfigs });
  assert.strictEqual(comp.compensationDate, '2026-01-31');

  // 1. Move REVENUE doc issuedOn later (2026-01-24 -> 2026-02-06) and rename invoiceNumber
  const prevRev = new DocumentRecord(ddb.docs.get(revDoc.id));
  const nextRev = new DocumentRecord({
    ...JSON.parse(JSON.stringify(prevRev)),
    issuedOn: '2026-02-06',
    invoiceNumber: 'ZEST/01/2026-KOR'
  });
  ddb.docs.set(nextRev.id, JSON.parse(JSON.stringify(nextRev)));

  await syncDocumentToCompensations(ddb, tables, prevRev, nextRev, { configurations: openConfigs });

  const compAfterForward = new DocumentCompensationRecord(ddb.subs.get(comp.id));
  assert.strictEqual(compAfterForward.compensationDate, '2026-02-06');
  assert.strictEqual(compAfterForward.revenueItems[0].issuedOn, '2026-02-06');
  assert.strictEqual(compAfterForward.revenueItems[0].invoiceNumber, 'ZEST/01/2026-KOR');

  const revAfterForward = new DocumentRecord(ddb.docs.get(revDoc.id));
  assert.strictEqual(revAfterForward.linkedCompensations[0].compensationDate, '2026-02-06');

  const costAfterForward = new DocumentRecord(ddb.docs.get(costDoc.id));
  assert.strictEqual(costAfterForward.linkedCompensations[0].compensationDate, '2026-02-06');
  assert.deepStrictEqual(costAfterForward.linkedCompensations[0].counterpartyDocNumbers, ['ZEST/01/2026-KOR']);

  // 2. Move REVENUE doc issuedOn back earlier than COST doc (2026-02-06 -> 2026-01-20) -> compensationDate falls back to 2026-01-31
  const prevRev2 = new DocumentRecord(ddb.docs.get(revDoc.id));
  const nextRev2 = new DocumentRecord({
    ...JSON.parse(JSON.stringify(prevRev2)),
    issuedOn: '2026-01-20'
  });
  ddb.docs.set(nextRev2.id, JSON.parse(JSON.stringify(nextRev2)));

  await syncDocumentToCompensations(ddb, tables, prevRev2, nextRev2, { configurations: openConfigs });

  const compAfterBackward = new DocumentCompensationRecord(ddb.subs.get(comp.id));
  assert.strictEqual(compAfterBackward.compensationDate, '2026-01-31');
  assert.strictEqual(compAfterBackward.revenueItems[0].issuedOn, '2026-01-20');
  assert.strictEqual(new DocumentRecord(ddb.docs.get(revDoc.id)).linkedCompensations[0].compensationDate, '2026-01-31');
  assert.strictEqual(new DocumentRecord(ddb.docs.get(costDoc.id)).linkedCompensations[0].compensationDate, '2026-01-31');

  // 3. syncCompensationToDocuments also hydrates stale line-item issuedOn from live documents
  const staleComp = new DocumentCompensationRecord({
    ...JSON.parse(JSON.stringify(compAfterBackward)),
    costItems: [{ ...compAfterBackward.costItems[0], issuedOn: '2026-01-01' }],
    revenueItems: [{ ...compAfterBackward.revenueItems[0], issuedOn: '2026-01-01' }],
    compensationDate: '2026-01-01'
  });
  await syncCompensationToDocuments(ddb, tables, compAfterBackward, staleComp, { configurations: openConfigs });
  assert.strictEqual(staleComp.costItems[0].issuedOn, '2026-01-31');
  assert.strictEqual(staleComp.revenueItems[0].issuedOn, '2026-01-20');
  assert.strictEqual(staleComp.compensationDate, '2026-01-31');
});

test('partial advance + bank transaction split computes status and syncs cleanly without dropping advance', async () => {
  const partialOnly = new DocumentRecord({
    id: 'doc_split_only_adv',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/SPLIT/1',
    currency: 'PLN',
    grossAmount: 500,
    vatAmount: 0,
    netAmount: 500,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_split',
    linkedAdvanceAmount: 200,
    codeAllocations: [{ id: 'a1', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
  });
  assert.strictEqual(computeDocumentAdvancePaid(partialOnly), 200);
  assert.strictEqual(partialOnly.paidAmount, 200);
  assert.strictEqual(partialOnly.isPaid, false);
  assert.strictEqual(partialOnly.status, 'PARTIALLY_PAID');
  assert.strictEqual(evaluateDocumentReconciliation(partialOnly, true).status, 'PARTIALLY_PAID');

  const splitSettled = new DocumentRecord({
    id: 'doc_split_settled',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/SPLIT/2',
    currency: 'PLN',
    grossAmount: 500,
    vatAmount: 0,
    netAmount: 500,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_split',
    linkedAdvanceAmount: 200,
    linkedTransactions: [
      {
        txId: 'tx_split_rem',
        amount: 300,
        txDirection: 'OUTFLOW',
        date: '2026-06-15',
        counterparty: 'Vendor',
        transferTitle: 'FV/SPLIT/2'
      }
    ],
    codeAllocations: [{ id: 'a2', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
  });
  assert.strictEqual(splitSettled.paidAmount, 500);
  assert.strictEqual(splitSettled.isPaid, true);
  assert.strictEqual(splitSettled.status, 'PAID');
  assert.strictEqual(evaluateDocumentReconciliation(splitSettled, true).status, 'PAID');

  const overpaidSplit = new DocumentRecord({
    ...JSON.parse(JSON.stringify(splitSettled)),
    paidAmount: undefined,
    linkedTransactions: [{ txId: 'tx_split_rem', amount: 350, txDirection: 'OUTFLOW' }]
  });
  assert.strictEqual(overpaidSplit.paidAmount, 550);
  assert.strictEqual(overpaidSplit.status, 'DISCREPANCY');
  assert.strictEqual(evaluateDocumentReconciliation(overpaidSplit, true).status, 'DISCREPANCY');

  const legacyFullAdv = new DocumentRecord({
    id: 'doc_legacy_full_adv',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/LEGACY/1',
    currency: 'PLN',
    grossAmount: 500,
    vatAmount: 0,
    netAmount: 500,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_split',
    linkedAdvanceAmount: 0,
    codeAllocations: [{ id: 'a3', linkedCode: 'E1', code: 'E1', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
  });
  assert.strictEqual(computeDocumentPaymentSummary(legacyFullAdv).paidAmount, 500);
  assert.strictEqual(legacyFullAdv.isPaid, true);
  assert.strictEqual(legacyFullAdv.status, 'PAID');

  const advRecord = new AdvanceRecord({
    id: 'adv_split',
    year: 2026,
    advanceNumber: 'ZAL/1/2026',
    recipientName: 'Jan Kowalski',
    payoutGrossAmount: 500,
    currency: 'PLN'
  });
  const txRem = new BankTransactionRecord({
    id: 'tx_split_rem',
    year: 2026,
    amount: -300,
    direction: 'OUTFLOW',
    currency: 'PLN',
    bookingDate: '2026-06-15',
    partyName: 'Vendor',
    transferTitle: 'FV/SPLIT/1',
    settlements: [
      {
        settlementId: 's_split',
        targetType: 'DOCUMENT',
        targetId: partialOnly.id,
        allocatedAmount: 300
      }
    ]
  });

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(partialOnly))],
    txs: [JSON.parse(JSON.stringify(txRem))],
    subledgers: [{ ...JSON.parse(JSON.stringify(advRecord)), subledgerType: 'advances' }]
  });
  const openConfigs = new Configurations({ financesConfig: { closedYears: {} } });

  await syncTransactionToTargets(ddb, tables, null, txRem, { configurations: openConfigs });
  const updatedDoc = new DocumentRecord(ddb.docs.get(partialOnly.id));
  assert.strictEqual(updatedDoc.paymentOrigin, 'ADVANCE');
  assert.strictEqual(updatedDoc.linkedAdvanceId, 'adv_split');
  assert.strictEqual(updatedDoc.linkedAdvanceAmount, 200);
  assert.strictEqual(updatedDoc.linkedTransactions.length, 1);
  assert.strictEqual(updatedDoc.linkedTransactions[0].txId, 'tx_split_rem');
  assert.strictEqual(updatedDoc.linkedTransactions[0].amount, 300);
  assert.strictEqual(updatedDoc.paidAmount, 500);
  assert.strictEqual(updatedDoc.status, 'PAID');

  await syncDocumentToAdvances(ddb, tables, null, updatedDoc, { configurations: openConfigs });
  const updatedAdv = new AdvanceRecord(ddb.subs.get(advRecord.id));
  assert.strictEqual(updatedAdv.usedGrossAmount, 200);
  assert.strictEqual(updatedAdv.remainingBalance, 300);
  assert.strictEqual(updatedAdv.settledDocumentSummaries?.length, 1);
  assert.strictEqual(updatedAdv.settledDocumentSummaries?.[0].allocatedAmount, 200);
});

test('FiscalMonthlyReport preserves daily reportAttachment & attachmentCleanup tracks monthly + daily keys', () => {
  const rep = new FiscalMonthlyReport({
    id: 'fisc_2026_05',
    year: 2026,
    monthKey: '2026-05',
    reportAttachment: {
      fileId: 'm1',
      fileName: 'month.pdf',
      s3Key: 'documents/dev/month.pdf',
      ocrS3Key: 'documents/dev/month.ocr.json'
    },
    dailyReports: [
      {
        id: 'dr_1',
        reportNumber: '0012',
        saleDate: '2026-05-04',
        printDate: '2026-05-04',
        grossAmount: 123,
        vatAmount: 23,
        reportAttachment: {
          fileId: 'd1',
          fileName: 'daily_0012.pdf',
          s3Key: 'documents/dev/daily_0012.pdf',
          ocrS3Key: 'documents/dev/daily_0012.ocr.json'
        }
      },
      {
        id: 'dr_2',
        reportNumber: '0013',
        saleDate: '2026-05-05',
        printDate: '2026-05-05',
        grossAmount: 50,
        vatAmount: 0
      }
    ]
  });

  assert.strictEqual(rep.reportAttachment?.ocrS3Key, 'documents/dev/month.ocr.json');
  assert.strictEqual(rep.dailyReports[0].reportAttachment?.s3Key, 'documents/dev/daily_0012.pdf');
  assert.strictEqual(rep.dailyReports[0].reportAttachment?.ocrS3Key, 'documents/dev/daily_0012.ocr.json');
  assert.strictEqual(rep.dailyReports[1].reportAttachment, undefined);

  assert.strictEqual(fiscalReportContainsS3Key(rep, 'documents/dev/month.pdf'), true);
  assert.strictEqual(fiscalReportContainsS3Key(rep, 'documents/dev/daily_0012.pdf'), true);
  assert.strictEqual(fiscalReportContainsS3Key(rep, 'documents/dev/daily_0012.ocr.json'), true);
  assert.strictEqual(fiscalReportContainsS3Key(rep, 'documents/dev/other.pdf'), false);

  const items = extractRecordAttachmentItems(rep);
  assert.deepStrictEqual(
    items.map((i) => i.s3Key),
    ['documents/dev/month.pdf', 'documents/dev/daily_0012.pdf']
  );
  assert.deepStrictEqual(
    items.map((i) => i.ocrS3Key),
    ['documents/dev/month.ocr.json', 'documents/dev/daily_0012.ocr.json']
  );
});

test('syncTransactionToTargets bidirectionally syncs paired transactions, supports 1:N & FX, clears on unlink/delete, and excludes pairs from budget execution', async () => {
  const txIn = new BankTransactionRecord({
    id: 'tx_in_mistake',
    year: 2026,
    bookingDate: '2026-10-10',
    partyName: 'Jan Kowalski',
    transferTitle: 'Wpłata omyłkowa',
    amount: 500,
    currency: 'PLN'
  });
  const txOut = new BankTransactionRecord({
    id: 'tx_out_refund',
    year: 2026,
    bookingDate: '2026-10-12',
    partyName: 'Jan Kowalski',
    transferTitle: 'Odesłanie omyłkowego przelewu',
    amount: -300,
    currency: 'PLN'
  });
  const txFxOut = new BankTransactionRecord({
    id: 'tx_fx_pln',
    year: 2026,
    bookingDate: '2026-10-14',
    partyName: 'ESN Poland',
    transferTitle: 'Przelew własny EUR',
    amount: -430,
    currency: 'PLN'
  });
  const txFxIn = new BankTransactionRecord({
    id: 'tx_fx_eur',
    year: 2026,
    bookingDate: '2026-10-14',
    partyName: 'ESN Poland',
    transferTitle: 'Przewalutowanie',
    amount: 100,
    currency: 'EUR',
    exchangeRate: 4.3
  });
  const docPart = new DocumentRecord({
    id: 'doc_partial_keep',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'FS/2026/01',
    grossAmount: 200,
    netAmount: 200,
    currency: 'PLN'
  });

  const { ddb, tables } = createMockDb({
    txs: [txIn, txOut, txFxOut, txFxIn],
    docs: [docPart],
    budgets: [
      {
        year: 2026,
        categories: [
          {
            id: 'cat_1',
            name: { pl: 'Przychody', en: 'Revenues' },
            revenues: { items: [{ code: 'rev-1', plannedAmount: 1000, actualAmount: 0 }] },
            expenses: { items: [] }
          }
        ]
      }
    ]
  });

  // 1. Pair 300 PLN of txIn with txOut AND allocate remaining 200 PLN of txIn to docPart (no budget code on txOut)
  const savedTxIn = new BankTransactionRecord({
    ...txIn,
    settlements: [
      {
        settlementId: 'set_tx_tx_out_refund',
        targetType: 'BANK_TRANSACTION',
        targetId: 'tx_out_refund',
        targetLabel: 'Transakcja 12.10.2026 • Jan Kowalski',
        allocatedAmount: 300,
        notes: 'Zwrot nadpłaty'
      },
      {
        settlementId: 'set_doc_doc_partial_keep',
        targetType: 'DOCUMENT',
        targetId: 'doc_partial_keep',
        targetLabel: 'FS/2026/01',
        allocatedAmount: 200
      }
    ]
  });
  ddb.txs.set(savedTxIn.id, JSON.parse(JSON.stringify(savedTxIn)));
  await syncTransactionToTargets(ddb as any, tables as any, txIn, savedTxIn);

  const updatedOut = new BankTransactionRecord(ddb.txs.get('tx_out_refund'));
  assert.strictEqual(updatedOut.reconciliationStatus, 'MATCHED');
  assert.strictEqual(updatedOut.settlements.length, 1);
  assert.strictEqual(updatedOut.settlements[0].targetType, 'BANK_TRANSACTION');
  assert.strictEqual(updatedOut.settlements[0].targetId, 'tx_in_mistake');
  assert.strictEqual(updatedOut.settlements[0].allocatedAmount, 300);
  assert.strictEqual(updatedOut.settlements[0].notes, 'Zwrot nadpłaty');

  // Verify live budget execution is unaffected by paired transactions (only 200 PLN from doc if coded; 0 from tx pair)
  const budgetRes = await applyLiveBudgetExecution(ddb as any, tables as any, new AnnualBudget(ddb.budgets.get(2026)));
  assert.strictEqual((budgetRes.categories[0].revenues.items[0] as BudgetLineItem).actualAmount, 0);

  // 2. Cross-currency pairing PLN -> EUR
  const savedFxOut = new BankTransactionRecord({
    ...txFxOut,
    settlements: [
      {
        settlementId: 'set_tx_tx_fx_eur',
        targetType: 'BANK_TRANSACTION',
        targetId: 'tx_fx_eur',
        targetLabel: 'Transakcja 14.10.2026 • ESN Poland',
        allocatedAmount: 430,
        targetAllocatedAmount: 100,
        targetCurrency: 'EUR',
        notes: 'Przewalutowanie własne'
      }
    ]
  });
  ddb.txs.set(savedFxOut.id, JSON.parse(JSON.stringify(savedFxOut)));
  await syncTransactionToTargets(ddb as any, tables as any, txFxOut, savedFxOut);

  const updatedFxIn = new BankTransactionRecord(ddb.txs.get('tx_fx_eur'));
  assert.strictEqual(updatedFxIn.reconciliationStatus, 'MATCHED');
  assert.strictEqual(updatedFxIn.settlements[0].allocatedAmount, 100);
  assert.strictEqual(updatedFxIn.settlements[0].targetAllocatedAmount, 430);
  assert.strictEqual(updatedFxIn.settlements[0].targetCurrency, 'PLN');

  // 3. Removing / deleting txIn clears reciprocal settlement on txOut
  await syncTransactionToTargets(ddb as any, tables as any, savedTxIn, null);
  const clearedOut = new BankTransactionRecord(ddb.txs.get('tx_out_refund'));
  assert.strictEqual(clearedOut.settlements.length, 0);
  assert.strictEqual(clearedOut.reconciliationStatus, 'UNLINKED');

  // 4. Closed year guard rejects pairing with a closed-year transaction before mutation
  const txClosed = new BankTransactionRecord({
    id: 'tx_2025_closed',
    year: 2025,
    bookingDate: '2025-12-30',
    amount: -300,
    currency: 'PLN'
  });
  ddb.txs.set(txClosed.id, JSON.parse(JSON.stringify(txClosed)));
  const attemptCrossClosed = new BankTransactionRecord({
    ...txIn,
    settlements: [
      {
        settlementId: 'set_tx_tx_2025_closed',
        targetType: 'BANK_TRANSACTION',
        targetId: 'tx_2025_closed',
        targetLabel: 'Transakcja 30.12.2025',
        allocatedAmount: 300
      }
    ]
  });
  const configs = new Configurations({ financesConfig: { closedYears: { '2025': { isClosed: true } } } });
  await assert.rejects(
    () => validateTransactionSyncTargetYears(ddb as any, tables as any, txIn, attemptCrossClosed, configs),
    /year 2025 is closed and archived/
  );
});

test('[NEW-11] closed-year records are never mutated by cross-year sync cascades', async () => {
  const closedConfigs = new Configurations({ financesConfig: { closedYears: { '2025': { isClosed: true } } } });

  const closedDoc = new DocumentRecord({
    id: 'doc_closed_2025',
    year: 2025,
    documentType: 'COST',
    invoiceNumber: 'FV/2025/CLOSED',
    issuedOn: '2025-12-01',
    currency: 'PLN',
    grossAmount: 500,
    netAmount: 500,
    status: 'UNPAID',
    linkedTransactions: []
  });
  const closedTx = new BankTransactionRecord({
    id: 'tx_closed_2025',
    year: 2025,
    bookingDate: '2025-12-10',
    amount: -500,
    direction: 'OUTFLOW',
    currency: 'PLN',
    settlements: []
  });
  const closedAdv = new AdvanceRecord({
    id: 'adv_closed_2025',
    year: 2025,
    advanceNumber: 'ZAL/2025/1',
    recipientName: 'Closed Advance',
    payoutGrossAmount: 500,
    currency: 'PLN',
    settledDocumentIds: []
  });
  const closedDel = new DelegationRecord({
    id: 'del_closed_2025',
    year: 2025,
    sequenceNumber: '01/2025',
    recipientName: 'Closed Delegation',
    linkedDocumentIds: []
  });
  const closedFiscal = new FiscalMonthlyReport({
    id: 'fisc_2025_12',
    year: 2025,
    monthKey: '2025-12',
    dailyReports: [
      {
        id: 'dr_closed_1',
        reportNumber: '0001',
        saleDate: '2025-12-01',
        printDate: '2025-12-01',
        grossAmount: 200,
        vatAmount: 0,
        linkedTransactions: []
      }
    ]
  });

  const openTx = new BankTransactionRecord({
    id: 'tx_open_2026',
    year: 2026,
    bookingDate: '2026-01-15',
    amount: -500,
    direction: 'OUTFLOW',
    currency: 'PLN',
    settlements: [
      { settlementId: 's1', targetType: 'DOCUMENT', targetId: closedDoc.id, allocatedAmount: 500 },
      { settlementId: 's2', targetType: 'ADVANCE', targetId: closedAdv.id, allocatedAmount: 500 },
      { settlementId: 's3', targetType: 'DELEGATION', targetId: closedDel.id, allocatedAmount: 500 },
      { settlementId: 's4', targetType: 'FISCAL_DAILY_REPORT', targetId: `${closedFiscal.id}::dr_closed_1`, allocatedAmount: 200 }
    ]
  });

  const openDoc = new DocumentRecord({
    id: 'doc_open_2026',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/2026/OPEN',
    issuedOn: '2026-01-10',
    currency: 'PLN',
    grossAmount: 500,
    netAmount: 500,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: closedAdv.id,
    linkedDelegationId: closedDel.id
  });

  const { ddb, tables } = createMockDb({
    docs: [JSON.parse(JSON.stringify(closedDoc)), JSON.parse(JSON.stringify(openDoc))],
    txs: [JSON.parse(JSON.stringify(closedTx)), JSON.parse(JSON.stringify(openTx))],
    subledgers: [
      { ...JSON.parse(JSON.stringify(closedAdv)), subledgerType: 'advances' },
      { ...JSON.parse(JSON.stringify(closedDel)), subledgerType: 'delegations' }
    ],
    fiscal: [JSON.parse(JSON.stringify(closedFiscal))]
  });

  // Track put calls on closed-year items
  const putTargets: string[] = [];
  const origPut = ddb.put.bind(ddb);
  ddb.put = async (params: any) => {
    putTargets.push(`${params.TableName}:${params.Item?.id}`);
    return origPut(params);
  };

  // 1. syncTransactionToTargets skips closed-year doc, adv, del, fiscal
  await syncTransactionToTargets(ddb as any, tables as any, null, openTx, closedConfigs);
  assert.strictEqual(ddb.docs.get(closedDoc.id).linkedTransactions.length, 0);
  assert.strictEqual(ddb.subs.get(closedDel.id).settledAmount || 0, 0);

  // 2. syncFiscalToTransactions skips closed-year tx
  const openFiscal = new FiscalMonthlyReport({
    id: 'fisc_2026_01',
    year: 2026,
    monthKey: '2026-01',
    dailyReports: [
      {
        id: 'dr_open_1',
        reportNumber: '0002',
        saleDate: '2026-01-05',
        printDate: '2026-01-05',
        grossAmount: 100,
        vatAmount: 0,
        linkedTransactions: [{ txId: closedTx.id, amount: 100 }]
      }
    ]
  });
  await syncFiscalToTransactions(ddb as any, tables as any, null, openFiscal, closedConfigs);
  assert.strictEqual(ddb.txs.get(closedTx.id).settlements.length, 0);

  // 3. syncDocumentToAdvances skips closed-year advance
  await syncDocumentToAdvances(ddb as any, tables as any, null, openDoc, closedConfigs);
  assert.strictEqual(ddb.subs.get(closedAdv.id).settledDocumentIds.length, 0);

  // 4. syncDocumentToDelegations skips closed-year delegation
  const openDocDel = new DocumentRecord({
    ...openDoc,
    paymentOrigin: 'DELEGATION',
    linkedDelegationId: closedDel.id
  });
  await syncDocumentToDelegations(ddb as any, tables as any, null, openDocDel, closedConfigs);
  assert.strictEqual(ddb.subs.get(closedDel.id).linkedDocumentIds.length, 0);

  // 5. syncAdvanceToTransactions skips closed-year tx
  const openAdv = new AdvanceRecord({
    id: 'adv_open_2026',
    year: 2026,
    advanceNumber: 'ZAL/2026/1',
    recipientName: 'Open Advance',
    payoutGrossAmount: 300,
    payoutTxId: closedTx.id
  });
  await syncAdvanceToTransactions(ddb as any, tables as any, null, openAdv, closedConfigs);
  assert.strictEqual(ddb.txs.get(closedTx.id).settlements.length, 0);

  // 6. syncDelegationToTransaction skips closed-year tx
  const openDel = new DelegationRecord({
    id: 'del_open_2026',
    year: 2026,
    sequenceNumber: '02/2026',
    recipientName: 'Open Delegation',
    payoutTxId: closedTx.id
  });
  await syncDelegationToTransaction(ddb as any, tables as any, null, openDel, closedConfigs);
  assert.strictEqual(ddb.txs.get(closedTx.id).settlements.length, 0);

  // None of the closed-year IDs were ever passed to ddb.put
  for (const closedId of [closedDoc.id, closedTx.id, closedAdv.id, closedDel.id, closedFiscal.id]) {
    assert.strictEqual(putTargets.some(t => t.endsWith(`:${closedId}`)), false, `Unexpected put to closed-year item ${closedId}`);
  }
});
