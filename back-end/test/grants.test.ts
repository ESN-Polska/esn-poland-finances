import test from 'node:test';
import assert from 'node:assert/strict';
import * as vm from 'node:vm';
import * as ExcelJS from 'exceljs';
import * as JSZip from 'jszip';
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';
import { handler as subledgersHandler } from '../src/handlers/financialSubledgers';
import { handler as accountingDocsHandler } from '../src/handlers/accountingDocuments';
import { handler as cashflowTxHandler } from '../src/handlers/cashflowTransactions';
import { AppPermission, Configurations } from '../src/models/configurations.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { BankTransactionRecord } from '../src/models/cashflow-transaction.model';
import { AnnualBudget } from '../src/models/annual-budget.model';
import { DelegationRecord, GrantRecord } from '../src/models/subledgers.model';
import {
  computeGrantConvertedAmounts,
  computeGrantExecution,
  isGrantVisibleInYear,
  recomputeGrantAllocations,
  resolveDelegationGrantBaseAmount,
  resolveDelegationPayoutBaseDate,
  resolveGrantDocumentBaseAmount,
  summarizeGrantAllocationsByGrant,
  validateCrossGrantAllocations
} from '../src/models/grant-execution.util';
import {
  cleanupOrphanedStageObjectsFromS3,
  closedYearsContainS3Key,
  extractRecordAttachmentItems,
  findRemovedFrozenAuditArchiveKeys
} from '../src/services/attachmentCleanup';
import { setXlsxModuleOverrides } from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-xlsx-export.util';
import {
  generateFullCashflowXlsxBuffer,
  generateSingleGrantXlsxBuffer,
  getCashflowSheetNameById,
  getFullCashflowSheetNames
} from '../../front-end/src/app/tabs/finances/utils/cashflow-xlsx-export.util';
import {
  buildDocumentsZipIndexCsv,
  buildDocumentsZipPlan
} from '../../front-end/src/app/tabs/finances/utils/documents-zip-export.util';
import {
  buildGrantSummaryPdfHtml
} from '../../front-end/src/app/tabs/finances/utils/grant-summary-pdf.util';

setXlsxModuleOverrides({ exceljs: ExcelJS, jszip: JSZip });

function seedGrantsEnv(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      customRoles: [
        {
          id: 'role_grants_reader',
          name: 'Grants Only Reader',
          userIds: ['grant-viewer'],
          permissions: [AppPermission.FINANCES.GRANTS]
        }
      ],
      financesConfig: {
        closedYears: {}
      }
    }
  ]);

  env.seedTable(TEST_TABLES.transactions, [
    {
      id: 'tx_payout_pln',
      year: 2026,
      bookingDate: '2026-02-10',
      operationDate: '2026-02-10',
      currency: 'PLN',
      amount: 10000,
      direction: 'INFLOW',
      partyName: 'NAWA',
      transferTitle: 'Transza 1 grant'
    },
    {
      id: 'tx_del_payout',
      year: 2026,
      bookingDate: '2026-04-15',
      operationDate: '2026-04-14',
      currency: 'PLN',
      amount: -800,
      direction: 'OUTFLOW',
      partyName: 'Jan Kowalski',
      transferTitle: 'Rozliczenie delegacji DEL/01/2026'
    }
  ]);

  env.seedTable(TEST_TABLES.documents, [
    {
      id: 'doc_pln_cost',
      year: 2026,
      documentType: 'COST',
      source: 'MANUAL',
      status: 'APPROVED',
      invoiceNumber: 'FK/10/2026',
      issuedBy: 'Drukarnia Alfa',
      issuedOn: '2026-03-12',
      saleDate: '2026-03-11',
      currency: 'PLN',
      grossAmount: 1230,
      netAmount: 1000,
      vatAmount: 230
    },
    {
      id: 'doc_eur_cost',
      year: 2027,
      documentType: 'COST',
      source: 'MANUAL',
      status: 'APPROVED',
      invoiceNumber: 'INV/EUR/2027',
      issuedBy: 'Hotel Brussels',
      issuedOn: '2027-02-05',
      saleDate: '2027-02-04',
      currency: 'EUR',
      grossAmount: 200,
      netAmount: 180,
      exchangeRate: 4.5,
      exchangeDate: '2027-02-03'
    },
    {
      id: 'doc_rev',
      year: 2026,
      documentType: 'REVENUE',
      source: 'MANUAL',
      status: 'APPROVED',
      invoiceNumber: 'FS/01/2026',
      issuedBy: 'ESN Poland',
      issuedOn: '2026-03-01',
      currency: 'PLN',
      grossAmount: 500,
      netAmount: 500
    }
  ]);

  env.seedTable(TEST_TABLES.subledgers, [
    {
      id: 'del_2026',
      year: 2026,
      subledgerType: 'delegations',
      sequenceNumber: '01/04/2026',
      recipientName: 'Jan Kowalski',
      receivedDate: '2026-04-02',
      settledDate: '2026-04-10',
      endDate: '2026-04-01',
      costsAmount: 600,
      diemAmount: 200,
      totalSettledAmount: 800,
      payoutTxId: 'tx_del_payout',
      payoutTxSummary: {
        id: 'tx_del_payout',
        bookingDate: '2026-04-15',
        amount: -800,
        currency: 'PLN'
      }
    }
  ]);
}

function managerUser() {
  return {
    userId: 'manager-1',
    email: 'mgr1@esn.pl',
    roles: ['MANAGER'],
    permissions: [],
    isAdministrator: false,
    isManager: true,
    isAuditor: false,
    isGuest: false
  };
}

function grantViewerUser() {
  return {
    userId: 'grant-viewer',
    email: 'viewer@esn.pl',
    roles: [],
    permissions: [AppPermission.FINANCES.GRANTS],
    isAdministrator: false,
    isManager: false,
    isAuditor: false,
    isGuest: false
  };
}

test('grant-execution.util enforces GROSS/NET bases, delegation payout date priority, twin NBP conversions, and cross-grant 100% cap', () => {
  assert.equal(resolveGrantDocumentBaseAmount({ grossAmount: 1230, netAmount: 1000 }, 'GROSS'), 1230);
  assert.equal(resolveGrantDocumentBaseAmount({ grossAmount: 1230, netAmount: 1000 }, 'NET'), 1000);
  assert.equal(resolveDelegationGrantBaseAmount({ costsAmount: 600, diemAmount: 200 }), 800);

  // Delegation NBP payout date priority: payoutTx -> settledDate -> receivedDate -> endDate
  assert.equal(
    resolveDelegationPayoutBaseDate(
      { settledDate: '2026-04-10', receivedDate: '2026-04-02', endDate: '2026-04-01' },
      { bookingDate: '2026-04-15', operationDate: '2026-04-14' }
    ),
    '2026-04-15'
  );
  assert.equal(
    resolveDelegationPayoutBaseDate(
      { settledDate: '2026-04-10', receivedDate: '2026-04-02', endDate: '2026-04-01' },
      null
    ),
    '2026-04-10'
  );
  assert.equal(
    resolveDelegationPayoutBaseDate({ receivedDate: '2026-04-02', endDate: '2026-04-01' }, null),
    '2026-04-02'
  );

  // Twin currency conversions: EUR doc -> PLN grant uses doc.exchangeRate; PLN doc/del -> EUR grant divides by NBP EUR rate
  const eurDocToPln = computeGrantConvertedAmounts({
    docCurrency: 'EUR',
    docFromGrantAmount: 100,
    docOwnFundsAmount: 50,
    grantCurrency: 'PLN',
    docEurExchangeRate: 4.5,
    docEurExchangeDate: '2027-02-03'
  });
  assert.equal(eurDocToPln.grantFromGrantAmount, 450);
  assert.equal(eurDocToPln.grantOwnFundsAmount, 225);
  assert.equal(eurDocToPln.exchangeRate, 4.5);

  const plnToEur = computeGrantConvertedAmounts({
    docCurrency: 'PLN',
    docFromGrantAmount: 430,
    docOwnFundsAmount: 86,
    grantCurrency: 'EUR',
    grantEurExchangeRate: 4.3,
    grantEurExchangeDate: '2026-04-14'
  });
  assert.equal(plnToEur.grantFromGrantAmount, 100);
  assert.equal(plnToEur.grantOwnFundsAmount, 20);
  assert.equal(plnToEur.exchangeRate, 4.3);

  // Revenue rejection
  const revErr = validateCrossGrantAllocations({
    allocations: [
      {
        id: 'a1',
        grantId: 'g1',
        grantBudgetItemId: 'b1',
        docCurrency: 'PLN',
        docFromGrantAmount: 100,
        docOwnFundsAmount: 0,
        grantFromGrantAmount: 100,
        grantOwnFundsAmount: 0
      }
    ],
    isRevenueDocument: true,
    getBaseForGrant: () => 500
  });
  assert.equal(revErr?.code, 'REVENUE_NOT_ALLOWED');

  // Cross-grant double-funding protection (60% of g1 NET + 50% of g2 GROSS = 110% > 100% -> rejected)
  const crossErr = validateCrossGrantAllocations({
    allocations: [
      {
        id: 'a1',
        grantId: 'g_net',
        grantBudgetItemId: 'b1',
        docCurrency: 'PLN',
        docFromGrantAmount: 600,
        docOwnFundsAmount: 0,
        grantFromGrantAmount: 600,
        grantOwnFundsAmount: 0
      },
      {
        id: 'a2',
        grantId: 'g_gross',
        grantBudgetItemId: 'b2',
        docCurrency: 'PLN',
        docFromGrantAmount: 615,
        docOwnFundsAmount: 0,
        grantFromGrantAmount: 615,
        grantOwnFundsAmount: 0
      }
    ],
    getBaseForGrant: (gid) => (gid === 'g_net' ? 1000 : 1230)
  });
  assert.equal(crossErr?.code, 'CROSS_GRANT_EXCEEDED');

  // Valid multi-grant split (50% NET + 50% GROSS + ownFunds <= base per grant)
  const okSplit = validateCrossGrantAllocations({
    allocations: [
      {
        id: 'a1',
        grantId: 'g_net',
        grantBudgetItemId: 'b1',
        docCurrency: 'PLN',
        docFromGrantAmount: 500,
        docOwnFundsAmount: 500,
        grantFromGrantAmount: 500,
        grantOwnFundsAmount: 500
      },
      {
        id: 'a2',
        grantId: 'g_gross',
        grantBudgetItemId: 'b2',
        docCurrency: 'PLN',
        docFromGrantAmount: 615,
        docOwnFundsAmount: 615,
        grantFromGrantAmount: 615,
        grantOwnFundsAmount: 615
      }
    ],
    getBaseForGrant: (gid) => (gid === 'g_net' ? 1000 : 1230)
  });
  assert.equal(okSplit, null);

  // Cross-year visibility
  assert.equal(isGrantVisibleInYear({ startDate: '2026-01-01', endDate: '2027-06-30', status: 'OPEN' }, 2025), false);
  assert.equal(isGrantVisibleInYear({ startDate: '2026-01-01', endDate: '2027-06-30', status: 'OPEN' }, 2026), true);
  assert.equal(isGrantVisibleInYear({ startDate: '2026-01-01', endDate: '2027-06-30', status: 'OPEN' }, 2028), true);
  assert.equal(
    isGrantVisibleInYear(
      { startDate: '2026-01-01', endDate: '2027-06-30', status: 'SETTLED', settledDate: '2027-07-15' },
      2028
    ),
    false
  );
  assert.equal(
    isGrantVisibleInYear(
      { startDate: '2026-01-01', endDate: '2027-06-30', status: 'SETTLED', settledDate: '2027-07-15' },
      2027
    ),
    true
  );
});

test('Grants backend API supports creation, payout tx badges, cross-year execution, two-way cost assignment, and SETTLED locks', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedGrantsEnv(env);

    // 1. Create a cross-year PLN GRANT (NET mode) with a payout tranche
    const putGrantRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: managerUser(),
        body: {
          id: 'grant_nawa_26',
          code: 'NAWA-2026',
          name: 'Erasmus Welcome Days 2026-2027',
          grantor: 'NAWA',
          agreementNumber: 'UM/12/2026',
          startDate: '2026-01-01',
          endDate: '2027-06-30',
          currency: 'PLN',
          calculationMode: 'NET',
          status: 'OPEN',
          budgetItems: [
            { id: 'bi_print', code: 'PRN', name: 'Materiały drukowane', grantPlannedAmount: 2000, ownFundsPlannedAmount: 500 },
            { id: 'bi_travel', code: 'TRV', name: 'Podróże i delegacje', grantPlannedAmount: 1500, ownFundsPlannedAmount: 500 }
          ],
          payoutTxLinks: [
            { txId: 'tx_payout_pln', amount: 10000, txCurrency: 'PLN' }
          ]
        }
      })
    );
    assert.equal(putGrantRes.statusCode, 200);
    assert.equal(putGrantRes.body.code, 'NAWA-2026');

    // 2. Check transactions list decorates linkedGrantSummaries on payout transaction without blocking normal tx access
    const txListRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions',
        queryStringParameters: { year: '2026' },
        user: grantViewerUser()
      })
    );
    assert.equal(txListRes.statusCode, 200);
    const items = Array.isArray(txListRes.body) ? txListRes.body : txListRes.body.items;
    const payoutTx = items.find((t: any) => t.id === 'tx_payout_pln');
    assert.ok(payoutTx);
    assert.equal(payoutTx.linkedGrantSummaries?.length, 1);
    assert.equal(payoutTx.linkedGrantSummaries[0].grantCode, 'NAWA-2026');

    // 3. Reject revenue document assignment
    const revDocAssignRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grant_cost_assignment',
        pathParameters: { type: 'grant_cost_assignment' },
        user: managerUser(),
        body: {
          grantId: 'grant_nawa_26',
          sourceKind: 'DOCUMENT',
          sourceId: 'doc_rev',
          allocationsForGrant: [
            {
              id: 'a_rev',
              grantId: 'grant_nawa_26',
              grantBudgetItemId: 'bi_print',
              docCurrency: 'PLN',
              docFromGrantAmount: 100,
              docOwnFundsAmount: 0
            }
          ]
        }
      })
    );
    assert.equal(revDocAssignRes.statusCode, 400);

    // 4. Assign 2026 PLN cost doc (800 PLN grant + 200 PLN own on NET 1000) & 2027 EUR cost doc (100 EUR @ 4.5 = 450 PLN)
    const assignDoc1 = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grant_cost_assignment',
        pathParameters: { type: 'grant_cost_assignment' },
        user: managerUser(),
        body: {
          grantId: 'grant_nawa_26',
          sourceKind: 'DOCUMENT',
          sourceId: 'doc_pln_cost',
          allocationsForGrant: [
            {
              id: 'a_doc1',
              grantId: 'grant_nawa_26',
              grantBudgetItemId: 'bi_print',
              docCurrency: 'PLN',
              docFromGrantAmount: 800,
              docOwnFundsAmount: 200
            }
          ]
        }
      })
    );
    assert.equal(assignDoc1.statusCode, 200);

    const assignDocEur = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grant_cost_assignment',
        pathParameters: { type: 'grant_cost_assignment' },
        user: managerUser(),
        body: {
          grantId: 'grant_nawa_26',
          sourceKind: 'DOCUMENT',
          sourceId: 'doc_eur_cost',
          allocationsForGrant: [
            {
              id: 'a_doc_eur',
              grantId: 'grant_nawa_26',
              grantBudgetItemId: 'bi_travel',
              docCurrency: 'EUR',
              docFromGrantAmount: 100,
              docOwnFundsAmount: 50
            }
          ]
        }
      })
    );
    assert.equal(assignDocEur.statusCode, 200);

    // 5. Assign 2026 Delegation via two-way helper (600 grant + 200 own)
    const assignDel = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grant_cost_assignment',
        pathParameters: { type: 'grant_cost_assignment' },
        user: managerUser(),
        body: {
          grantId: 'grant_nawa_26',
          sourceKind: 'DELEGATION',
          sourceId: 'del_2026',
          allocationsForGrant: [
            {
              id: 'a_del1',
              grantId: 'grant_nawa_26',
              grantBudgetItemId: 'bi_travel',
              docCurrency: 'PLN',
              docFromGrantAmount: 600,
              docOwnFundsAmount: 200
            }
          ]
        }
      })
    );
    assert.equal(assignDel.statusCode, 200);

    // 6. GET grant verifies combined cross-year execution: print = 800 / 200, travel = 450 + 600 = 1050 / 225 + 200 = 425
    const getGrantRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/grants/grant_nawa_26',
        pathParameters: { type: 'grants', id: 'grant_nawa_26' },
        user: grantViewerUser()
      })
    );
    assert.equal(getGrantRes.statusCode, 200);
    assert.equal(getGrantRes.body.totalFromGrantExecuted, 1850);
    assert.equal(getGrantRes.body.totalOwnFundsExecuted, 625);
    assert.equal(getGrantRes.body.totalReceivedPayouts, 10000);
    assert.equal(getGrantRes.body.linkedDocumentsCount, 2);
    assert.equal(getGrantRes.body.linkedDelegationsCount, 1);

    // 7. Mark grant as SETTLED -> blocks new assignment, doc delete, payout tx delete, and grant delete with 409
    const settleRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: managerUser(),
        body: {
          ...putGrantRes.body,
          status: 'SETTLED',
          settledDate: '2027-07-01'
        }
      })
    );
    assert.equal(settleRes.statusCode, 200);
    assert.equal(settleRes.body.status, 'SETTLED');

    const assignAfterSettle = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grant_cost_assignment',
        pathParameters: { type: 'grant_cost_assignment' },
        user: managerUser(),
        body: {
          grantId: 'grant_nawa_26',
          sourceKind: 'DOCUMENT',
          sourceId: 'doc_pln_cost',
          allocationsForGrant: [
            {
              id: 'a_doc1',
              grantId: 'grant_nawa_26',
              grantBudgetItemId: 'bi_print',
              docCurrency: 'PLN',
              docFromGrantAmount: 700,
              docOwnFundsAmount: 200
            }
          ]
        }
      })
    );
    assert.equal(assignAfterSettle.statusCode, 409);

    const deleteDocAfterSettle = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/accounting-documents/doc_pln_cost',
        pathParameters: { id: 'doc_pln_cost' },
        user: managerUser()
      })
    );
    assert.equal(deleteDocAfterSettle.statusCode, 409);

    const deleteTxAfterSettle = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/cashflow-transactions/tx_payout_pln',
        pathParameters: { id: 'tx_payout_pln' },
        user: managerUser()
      })
    );
    assert.equal(deleteTxAfterSettle.statusCode, 409);

    const deleteGrantAfterSettle = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/financial-subledgers/grants/grant_nawa_26',
        pathParameters: { type: 'grants', id: 'grant_nawa_26' },
        user: managerUser()
      })
    );
    assert.equal(deleteGrantAfterSettle.statusCode, 409);

    // 8. Reopen grant -> allows editing again
    const reopenRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: managerUser(),
        body: {
          ...settleRes.body,
          status: 'OPEN',
          settledDate: undefined
        }
      })
    );
    assert.equal(reopenRes.statusCode, 200);
    assert.equal(reopenRes.body.status, 'OPEN');
  } finally {
    env.restore();
  }
});

test('Cashflow XLSX GRANTS sheet and Documents ZIP GRANTS category export cross-year grant execution and folders', async () => {
  const grants: GrantRecord[] = [
    new GrantRecord({
      id: 'grant_eu_1',
      code: 'ERASMUS-2026',
      name: 'Mobility Grant',
      grantor: 'EU Agency',
      agreementNumber: 'AG/2026/01',
      startDate: '2026-01-01',
      endDate: '2027-12-31',
      currency: 'EUR',
      calculationMode: 'GROSS',
      status: 'OPEN',
      offerAttachments: [{ fileId: 'o1', fileName: 'offer.pdf', s3Key: 'subledgers/dev/g1/offer.pdf' }],
      contractAttachments: [{ fileId: 'c1', fileName: 'contract.pdf', s3Key: 'subledgers/dev/g1/contract.pdf' }],
      reportAttachments: [{ fileId: 'r1', fileName: 'report.pdf', s3Key: 'subledgers/dev/g1/report.pdf' }],
      budgetItems: [
        { id: 'bi1', code: 'M1', name: 'Travel Costs', grantPlannedAmount: 1000, ownFundsPlannedAmount: 200 }
      ],
      payoutTxLinks: [
        { txId: 'tx_eu_1', amount: 800, txAmount: 800, txCurrency: 'EUR' }
      ]
    })
  ];

  const doc2026 = new DocumentRecord({
    id: 'd_26',
    year: 2026,
    documentType: 'COST',
    source: 'MANUAL',
    status: 'APPROVED',
    invoiceNumber: 'FV/10/2026',
    issuedBy: 'PKP S.A.',
    issuedOn: '2026-05-10',
    currency: 'PLN',
    grossAmount: 860,
    grantEurExchangeRate: 4.3,
    grantEurExchangeDate: '2026-05-08',
    attachments: [{ fileId: 'df1', fileName: 'pkp_ticket.pdf', s3Key: 'documents/dev/2026/pkp.pdf' }],
    grantAllocations: [
      {
        id: 'ga1',
        grantId: 'grant_eu_1',
        grantBudgetItemId: 'bi1',
        docCurrency: 'PLN',
        docFromGrantAmount: 430,
        docOwnFundsAmount: 215,
        exchangeRate: 4.3,
        exchangeDate: '2026-05-08',
        grantFromGrantAmount: 100,
        grantOwnFundsAmount: 50
      }
    ]
  });

  const del2027 = new DelegationRecord({
    id: 'del_27',
    year: 2027,
    sequenceNumber: '01/02/2027',
    recipientName: 'Anna Nowak',
    receivedDate: '2027-02-01',
    settledDate: '2027-02-10',
    costsAmount: 440,
    diemAmount: 0,
    grantEurExchangeRate: 4.4,
    grantEurExchangeDate: '2027-02-09',
    delegationFormAttachment: { fileId: 'df2', fileName: 'del_form.pdf', s3Key: 'subledgers/dev/del_27/form.pdf' },
    grantAllocations: [
      {
        id: 'ga2',
        grantId: 'grant_eu_1',
        grantBudgetItemId: 'bi1',
        docCurrency: 'PLN',
        docFromGrantAmount: 440,
        docOwnFundsAmount: 0,
        exchangeRate: 4.4,
        exchangeDate: '2027-02-09',
        grantFromGrantAmount: 100,
        grantOwnFundsAmount: 0
      }
    ]
  });

  // 1. XLSX check (both full 20-sheet name list and focused GRANTS sheet export)
  assert.equal(getFullCashflowSheetNames('pl').length, 20);
  const { buffer } = await generateFullCashflowXlsxBuffer({
    year: 2026,
    asOfDate: '2027-12-31',
    lang: 'pl',
    selectedSheets: ['GRANTS'],
    budget: new AnnualBudget({ year: 2026 }),
    documents: [doc2026],
    lookupDelegations: [del2027],
    grants,
    transactions: [new BankTransactionRecord({ id: 'tx_eu_1', bookingDate: '2026-01-15', amount: 800, currency: 'EUR' })]
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(buffer) as any);
  const ws = wb.getWorksheet(getCashflowSheetNameById('GRANTS', 'pl'))!;
  assert.ok(ws);
  // Row 5 = first grant summary: ERASMUS-2026, executed = 200 EUR grant (100 doc + 100 del), 50 EUR own
  assert.equal(ws.getRow(5).getCell(2).value, 'ERASMUS-2026');
  assert.equal(ws.getRow(5).getCell(10).value, 800);
  assert.equal(ws.getRow(5).getCell(11).value, 1000);
  assert.equal(ws.getRow(5).getCell(12).value, 200);
  assert.equal(ws.getRow(5).getCell(14).value, 50);

  // 2. Documents ZIP check: includes formal folders + duplicated cost docs/delegations across years
  const plan = buildDocumentsZipPlan(
    {
      documents: [doc2026],
      delegations: [],
      grants,
      grantDocuments: [doc2026],
      grantDelegations: [del2027]
    },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      categories: ['NON_KSEF_DOCS', 'GRANTS'],
      includeKsefXml: false,
      includeIndexCsv: true,
      lang: 'pl',
      folderStructure: 'BY_CATEGORY'
    }
  );

  const zipPaths = plan.files.map((f) => f.zipPath);
  assert.ok(zipPaths.includes('Granty/ERASMUS-2026_Mobility_Grant/00_Rozliczenie_ERASMUS-2026.html'));
  assert.ok(zipPaths.some((p) => p.includes('Granty/ERASMUS-2026_Mobility_Grant/01_Oferta/offer.pdf')));
  assert.ok(zipPaths.some((p) => p.includes('Granty/ERASMUS-2026_Mobility_Grant/02_Umowa/contract.pdf')));
  assert.ok(zipPaths.some((p) => p.includes('Granty/ERASMUS-2026_Mobility_Grant/03_Sprawozdanie/report.pdf')));
  assert.ok(zipPaths.some((p) => p.includes('Granty/ERASMUS-2026_Mobility_Grant/04_Dokumenty_powiazane/2026-05-10__FV_10_2026')));
  assert.ok(zipPaths.some((p) => p.includes('Granty/ERASMUS-2026_Mobility_Grant/04_Dokumenty_powiazane/Delegacja__01_02_2027__Anna_Nowak/del_form.pdf')));
  // Duplicate check: doc2026 is ALSO present under regular NON_KSEF_DOCS
  assert.ok(zipPaths.some((p) => p.startsWith('Dokumenty_spoza_KSeF/2026-05/')));

  const csv = buildDocumentsZipIndexCsv({
    fileResults: plan.files.map((entry) => ({ entry, status: 'OK' as const })),
    missingAttachmentRecords: plan.missingAttachmentRecords,
    lang: 'pl'
  });
  assert.ok(csv.includes('Granty'));
});

test('buildGrantSummaryPdfHtml renders A4 grant settlement with formal filenames, Section 2/4 headings, chronological costs, NBP sub-lines, and excludes notes/description', () => {
  const grant = new GrantRecord({
    id: 'grant_pdf_1',
    code: 'ERASMUS-2026',
    name: 'Mobility Days 2026-2027',
    grantor: 'FRSE',
    agreementNumber: 'KA131/2026/01',
    startDate: '2026-03-01',
    endDate: '2027-05-31',
    currency: 'EUR',
    calculationMode: 'GROSS',
    status: 'OPEN',
    description: 'SECRET_INTERNAL_DESCRIPTION',
    offerAttachments: [{ fileId: 'o1', fileName: 'mobility_offer.pdf', s3Key: 'subledgers/dev/o1.pdf' }],
    contractAttachments: [{ fileId: 'c1', fileName: 'signed_contract.pdf', s3Key: 'subledgers/dev/c1.pdf' }],
    reportAttachments: [],
    budgetItems: [
      { id: 'bi1', code: 'M1', name: 'Travel & Delegations', grantPlannedAmount: 1000, ownFundsPlannedAmount: 200 }
    ],
    payoutTxLinks: [
      {
        txId: 'tx_pln_tranche',
        amount: 500,
        txAmount: 2150,
        txCurrency: 'PLN',
        exchangeRate: 4.3,
        exchangeDate: '2026-03-11',
        note: 'INTERNAL_TX_NOTE'
      }
    ]
  });

  const doc = new DocumentRecord({
    id: 'doc_pdf_1',
    year: 2026,
    documentType: 'COST',
    source: 'KSEF',
    ksefNumber: '111-20260410-ABC',
    invoiceNumber: 'FV/104/2026',
    issuedBy: 'PKP Intercity S.A.',
    issuedByTaxId: '525-000-11-22',
    issuedOn: '2026-04-10',
    currency: 'PLN',
    grossAmount: 645,
    grantEurExchangeRate: 4.3,
    grantEurExchangeDate: '2026-04-09',
    grantAllocations: [
      {
        id: 'ga_doc',
        grantId: 'grant_pdf_1',
        grantBudgetItemId: 'bi1',
        docCurrency: 'PLN',
        docFromGrantAmount: 430,
        docOwnFundsAmount: 215,
        exchangeRate: 4.3,
        exchangeDate: '2026-04-09',
        grantFromGrantAmount: 100,
        grantOwnFundsAmount: 50,
        notes: 'INTERNAL_ALLOC_NOTE_DOC'
      }
    ]
  });

  const del = new DelegationRecord({
    id: 'del_pdf_1',
    year: 2026,
    sequenceNumber: '04/05/2026',
    recipientName: 'Jan Kowalski',
    destination: 'Kraków',
    purpose: 'KA131 Workshop',
    receivedDate: '2026-05-01',
    settledDate: '2026-05-14',
    costsAmount: 860,
    diemAmount: 0,
    grantEurExchangeRate: 4.3,
    grantEurExchangeDate: '2026-05-13',
    grantAllocations: [
      {
        id: 'ga_del',
        grantId: 'grant_pdf_1',
        grantBudgetItemId: 'bi1',
        docCurrency: 'PLN',
        docFromGrantAmount: 860,
        docOwnFundsAmount: 0,
        exchangeRate: 4.3,
        exchangeDate: '2026-05-13',
        grantFromGrantAmount: 200,
        grantOwnFundsAmount: 0,
        notes: 'INTERNAL_ALLOC_NOTE_DEL'
      }
    ]
  });

  const tx = new BankTransactionRecord({
    id: 'tx_pln_tranche',
    year: 2026,
    bookingDate: '2026-03-12',
    operationDate: '2026-03-12',
    currency: 'PLN',
    amount: 2150,
    partyName: 'FRSE Warszawa',
    transferTitle: 'I transza KA131'
  });

  const htmlPl = buildGrantSummaryPdfHtml({
    grant,
    documents: [doc],
    delegations: [del],
    transactions: [tx],
    isEn: false,
    numberFormatMode: 'STANDARD',
    numberLocale: 'pl',
    generatedAt: new Date('2026-12-24T10:30:00Z')
  });

  assert.match(htmlPl, /Rozliczenie grantu ERASMUS-2026/);
  assert.match(htmlPl, /Otrzymane wypłaty/);
  assert.match(htmlPl, /1\. Dane podstawowe/);
  assert.match(htmlPl, /2\. Transakcje bankowe grantu/);
  assert.match(htmlPl, /3\. Wykonanie pozycji budżetowych grantu/);
  assert.match(htmlPl, /4\. Powiązane dokumenty kosztów/);
  assert.match(htmlPl, /Numer \/ Źródło/);
  assert.match(htmlPl, /<th>Kontrahent<\/th>/);
  assert.match(htmlPl, /NIP: 5250001122/);
  assert.match(htmlPl, /Oferta \(1\), Umowa \(1\), Sprawozdanie \(0\)/);
  assert.equal(htmlPl.includes('mobility_offer.pdf'), false);
  assert.equal(htmlPl.includes('signed_contract.pdf'), false);
  assert.match(htmlPl, />KSeF: 111-20260410-ABC</);
  assert.equal(htmlPl.includes('Dokument · KSeF'), false);
  assert.match(htmlPl, /04\/05\/2026/);
  assert.match(htmlPl, /300,00\s+EUR/);
  assert.match(htmlPl, /NBP 4,3000/);
  assert.equal(htmlPl.includes('SECRET_INTERNAL_DESCRIPTION'), false);
  assert.equal(htmlPl.includes('INTERNAL_ALLOC_NOTE_DOC'), false);
  assert.equal(htmlPl.includes('INTERNAL_ALLOC_NOTE_DEL'), false);
  assert.equal(htmlPl.includes('INTERNAL_TX_NOTE'), false);
  assert.match(htmlPl, /class="fallback-print-footer"/);
  assert.match(htmlPl, /class="fallback-footer-bar"/);
  assert.match(htmlPl, /fallback-print-shell-spacer/);
  assert.match(htmlPl, /tfoot\s*\{\s*display:\s*table-row-group/);
  const scriptMatches = [...htmlPl.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length > 0);
  for (const [, scriptBody] of scriptMatches) {
    assert.doesNotThrow(() => new vm.Script(scriptBody));
  }

  const htmlEn = buildGrantSummaryPdfHtml({
    grant,
    documents: [doc],
    delegations: [del],
    transactions: [tx],
    isEn: true,
    numberFormatMode: 'STANDARD',
    numberLocale: 'en',
    appOrgName: { pl: 'Pełna Organizacja Testowa PL', en: 'Full Test Organisation EN' },
    exportOrgNip: '1182229216',
    footerOrgName: { pl: 'Organizacja Stopka PL', en: 'Footer Org EN' },
    footerMode: 'PAGE_NUMBERS',
    generatedAt: new Date('2026-12-24T10:30:00Z')
  });
  assert.match(htmlEn, /Grant Settlement ERASMUS-2026/);
  assert.match(htmlEn, /<div class="subtitle">Full Test Organisation EN \(NIP: 118-222-92-16\)<\/div>/);
  assert.match(htmlEn, /Received payouts/);
  assert.match(htmlEn, /2\. Grant bank transactions/);
  assert.match(htmlEn, /4\. Linked cost documents/);
  assert.match(htmlEn, /Application \(1\), Contract \(1\), Report \(0\)/);
  assert.match(htmlEn, /class="fallback-footer-right">Footer Org EN<\/span>/);
  assert.match(htmlEn, /@bottom-right\s*\{/);
  assert.match(htmlEn, /var forceOrgFooter = false;/);

  const htmlCustomPl = buildGrantSummaryPdfHtml({
    grant,
    documents: [doc],
    delegations: [del],
    transactions: [tx],
    isEn: false,
    numberFormatMode: 'STANDARD',
    numberLocale: 'pl',
    appOrgName: { pl: 'Pełna Organizacja Testowa PL', en: 'Full Test Organisation EN' },
    exportOrgNip: '118-222-92-16',
    footerOrgName: { pl: 'Organizacja Stopka PL', en: 'Footer Org EN' },
    footerMode: 'ORGANISATION_NAME',
    generatedAt: new Date('2026-12-24T10:30:00Z')
  });
  assert.match(htmlCustomPl, /<div class="subtitle">Pełna Organizacja Testowa PL \(NIP: 118-222-92-16\)<\/div>/);
  assert.match(htmlCustomPl, /class="fallback-footer-right">Organizacja Stopka PL<\/span>/);
  assert.doesNotMatch(htmlCustomPl, /@bottom-right\s*\{/);
  assert.match(htmlCustomPl, /var forceOrgFooter = true;/);

  // Strict empty footer check (must stay empty without fallback to budget org or ESN Polska)
  const htmlEmptyFooter = buildGrantSummaryPdfHtml({
    grant,
    documents: [doc],
    delegations: [del],
    transactions: [tx],
    isEn: false,
    numberFormatMode: 'STANDARD',
    numberLocale: 'pl',
    appOrgName: { pl: 'Pełna Organizacja Testowa PL', en: 'Full Test Organisation EN' },
    exportOrgNip: '1182229216',
    footerOrgName: { pl: '', en: 'Footer Org EN' },
    footerMode: 'ORGANISATION_NAME',
    generatedAt: new Date('2026-12-24T10:30:00Z')
  });
  assert.match(htmlEmptyFooter, /class="fallback-footer-right"><\/span>/);
  assert.match(htmlEn, /Number \/ Source/);
  assert.match(htmlEn, /<th>Counterparty<\/th>/);
  assert.match(htmlEn, /NBP 4\.3000/);
});

test('Grant audit regressions: S3 attachment extraction, CSS injection escape, closed-year & SETTLED guards, and tx delete cascade', async () => {
  // 1. S3 attachmentCleanup must extract offer/contract/report attachments
  const extracted = extractRecordAttachmentItems({
    subledgerType: 'grants',
    offerAttachments: [{ s3Key: 'documents/dev/offer_1.pdf' }],
    contractAttachments: [{ s3Key: 'documents/dev/contract_1.pdf', ocrS3Key: 'ocr-cache/documents/dev/contract_1.json' }],
    reportAttachments: [{ s3Key: 'documents/dev/report_1.pdf' }]
  });
  assert.deepEqual(
    extracted.map((x) => x.s3Key),
    ['documents/dev/offer_1.pdf', 'documents/dev/contract_1.pdf', 'documents/dev/report_1.pdf']
  );
  assert.equal(extracted[1].ocrS3Key, 'ocr-cache/documents/dev/contract_1.json');

  // 2. Grant PDF summary CSS string escaping must neutralize </style>
  const xssGrant = new GrantRecord({
    id: 'grant_xss',
    year: 2026,
    code: 'BAD</style><script>alert(1)</script>',
    name: 'Safe Grant',
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    currency: 'PLN',
    calculationMode: 'GROSS',
    status: 'OPEN',
    budgetItems: [{ id: 'bi1', code: '1', name: 'Item 1', grantPlannedAmount: 100, ownFundsPlannedAmount: 0 }]
  });
  const xssHtml = buildGrantSummaryPdfHtml({
    grant: xssGrant,
    isEn: true,
    numberFormatMode: 'STANDARD',
    numberLocale: 'en'
  });
  const styleBlockMatch = xssHtml.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(styleBlockMatch, 'Style tag must remain intact without premature </style> closure');
  assert.equal(styleBlockMatch[1].includes('<script>'), false);

  // 3. Backend locks, RBAC, and delete cascades
  const env = createMockAwsEnvironment();
  try {
    seedGrantsEnv(env);
    // Mark 2024 closed
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-06-01T10:00:00.000Z',
        administratorsIds: ['admin-1'],
        managersIds: ['manager-1'],
        auditorsIds: ['auditor-1'],
        customRoles: [
          {
            id: 'role_grants_reader',
            name: 'Grants Only Reader',
            userIds: ['grant-viewer'],
            permissions: [AppPermission.FINANCES.GRANTS]
          }
        ],
        financesConfig: {
          closedYears: { '2024': { year: 2024, isClosed: true } }
        }
      }
    ]);

    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'tx_open_1',
        year: 2026,
        bookingDate: '2026-04-01',
        amount: 1000,
        currency: 'PLN',
        partyName: 'Grantor',
        transferTitle: 'Tranche 1'
      }
    ]);
    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'grant_2024_closed',
        subledgerType: 'grants',
        year: 2024,
        code: 'OLD-2024',
        name: 'Old Grant 2024',
        startDate: '2024-01-01',
        endDate: '2024-12-31',
        currency: 'PLN',
        calculationMode: 'GROSS',
        status: 'OPEN',
        budgetItems: [{ id: 'bi_old', code: '1', name: 'Old Item', grantPlannedAmount: 500, ownFundsPlannedAmount: 0 }]
      },
      {
        id: 'grant_2026_open',
        subledgerType: 'grants',
        year: 2026,
        code: 'OPEN-2026',
        name: 'Open Grant',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        currency: 'EUR',
        calculationMode: 'GROSS',
        status: 'OPEN',
        payoutTxLinks: [{ txId: 'tx_open_1', amount: 250, txAmount: 1000, txCurrency: 'PLN', exchangeRate: 4.0 }],
        budgetItems: [{ id: 'bi1', code: '1', name: 'Costs', grantPlannedAmount: 2000, ownFundsPlannedAmount: 500 }]
      }
    ]);
    env.seedTable(TEST_TABLES.documents, [
      {
        id: 'doc_cost_active',
        year: 2026,
        documentType: 'COST',
        status: 'PENDING',
        invoiceNumber: 'FV/1/2026',
        issuedOn: '2026-04-10',
        currency: 'PLN',
        grossAmount: 800,
        netAmount: 800,
        vatAmount: 0,
        grantEurExchangeRate: 4.0,
        grantEurExchangeDate: '2026-04-09',
        grantAllocations: [
          {
            id: 'ga1',
            grantId: 'grant_2026_open',
            grantBudgetItemId: 'bi1',
            docCurrency: 'PLN',
            docFromGrantAmount: 400,
            docOwnFundsAmount: 0,
            exchangeRate: 4.0,
            exchangeDate: '2026-04-09',
            grantFromGrantAmount: 100,
            grantOwnFundsAmount: 0
          }
        ]
      },
      {
        id: 'doc_rev_unlinked',
        year: 2026,
        documentType: 'REVENUE',
        status: 'PAID',
        invoiceNumber: 'FS/1/2026',
        issuedOn: '2026-04-10',
        currency: 'PLN',
        grossAmount: 500,
        netAmount: 500,
        vatAmount: 0
      },
      {
        id: 'doc_cost_draft',
        year: 2026,
        documentType: 'COST',
        status: 'DRAFT',
        invoiceNumber: 'DRAFT/1',
        issuedOn: '2026-04-11',
        currency: 'PLN',
        grossAmount: 100,
        grantAllocations: [
          {
            id: 'ga_draft',
            grantId: 'grant_2026_open',
            grantBudgetItemId: 'bi1',
            docCurrency: 'PLN',
            docFromGrantAmount: 100,
            docOwnFundsAmount: 0,
            grantFromGrantAmount: 25,
            grantOwnFundsAmount: 0
          }
        ]
      }
    ]);

    // 3a. Spoofing year: 2026 on closed-year 2024 grant must be blocked
    const spoofClosedRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: managerUser(),
        body: {
          subledgerType: 'grants',
          id: 'grant_2024_closed',
          year: 2026,
          code: 'OLD-2024',
          name: 'Tampered 2024',
          startDate: '2024-01-01',
          endDate: '2026-12-31',
          currency: 'PLN',
          calculationMode: 'GROSS',
          status: 'OPEN',
          budgetItems: [{ id: 'bi_old', code: '1', name: 'Old Item', grantPlannedAmount: 999, ownFundsPlannedAmount: 0 }]
        }
      })
    );
    assert.notEqual(spoofClosedRes.statusCode, 200);

    // 3b. RBAC: Grants-only reader sees linked COST doc and does NOT see unlinked REVENUE doc
    const grantsReaderDocsRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'GET',
        path: '/accounting-documents',
        user: grantViewerUser(),
        queryStringParameters: { year: '2026' }
      })
    );
    assert.equal(grantsReaderDocsRes.statusCode, 200);
    const viewerDocIds = (grantsReaderDocsRes.body || []).map((d: any) => d.id);
    assert.equal(viewerDocIds.includes('doc_cost_active'), true);
    assert.equal(viewerDocIds.includes('doc_rev_unlinked'), false);

    // 3c. Delete transaction linked to OPEN grant prunes payoutTxLinks
    const delTxRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/cashflow-transactions/tx_open_1',
        pathParameters: { id: 'tx_open_1' },
        user: managerUser()
      })
    );
    assert.equal(delTxRes.statusCode, 200);
    const grantAfterTxDel = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/grants/grant_2026_open',
        pathParameters: { type: 'grants', id: 'grant_2026_open' },
        user: managerUser()
      })
    );
    assert.equal(grantAfterTxDel.statusCode, 200);
    assert.equal((grantAfterTxDel.body.payoutTxLinks || []).length, 0);

    // 3d. Settle grant, then verify PUT mutating while SETTLED -> 409, and changing doc status to CANCELLED -> 409
    const settleRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: managerUser(),
        body: {
          ...grantAfterTxDel.body,
          subledgerType: 'grants',
          status: 'SETTLED'
        }
      })
    );
    assert.equal(settleRes.statusCode, 200);

    const mutateSettledRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: managerUser(),
        body: {
          ...settleRes.body,
          subledgerType: 'grants',
          name: 'Tampered While Settled'
        }
      })
    );
    assert.equal(mutateSettledRes.statusCode, 409);

    const activeDocGet = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'GET',
        path: '/accounting-documents/doc_cost_active',
        pathParameters: { id: 'doc_cost_active' },
        user: managerUser()
      })
    );
    const activeDocRaw = activeDocGet.body;
    const cancelDocRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: managerUser(),
        body: {
          ...activeDocRaw,
          status: 'CANCELLED'
        }
      })
    );
    assert.equal(cancelDocRes.statusCode, 409);

    const changeRateDocRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: managerUser(),
        body: {
          ...activeDocRaw,
          grantEurExchangeRate: 5.0
        }
      })
    );
    assert.equal(changeRateDocRes.statusCode, 409);

    // 3e. Reopen grant, unlink active doc, delete grant -> DRAFT doc dangling allocation is stripped cleanly
    const reopenRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: managerUser(),
        body: {
          ...settleRes.body,
          subledgerType: 'grants',
          status: 'OPEN'
        }
      })
    );
    assert.equal(reopenRes.statusCode, 200);

    const unlinkActiveDocRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: managerUser(),
        body: {
          ...activeDocRaw,
          grantAllocations: []
        }
      })
    );
    assert.equal(unlinkActiveDocRes.statusCode, 200);

    const delGrantRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/financial-subledgers/grant_2026_open',
        pathParameters: { id: 'grant_2026_open' },
        user: managerUser()
      })
    );
    assert.equal(delGrantRes.statusCode, 200);

    const draftAfterGet = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'GET',
        path: '/accounting-documents/doc_cost_draft',
        pathParameters: { id: 'doc_cost_draft' },
        user: managerUser()
      })
    );
    assert.equal((draftAfterGet.body?.grantAllocations || []).length, 0);
  } finally {
    env.restore();
  }
});

test('summarizeGrantAllocationsByGrant groups multiple lines per grant and sums pill amounts', () => {
  const summaries = summarizeGrantAllocationsByGrant([
    {
      id: 'a1',
      grantId: 'g1',
      grantCode: 'NAWA-26',
      grantName: 'NAWA 2026',
      grantCurrency: 'PLN',
      grantBudgetItemId: 'bi1',
      docCurrency: 'PLN',
      docFromGrantAmount: 120.5,
      docOwnFundsAmount: 30,
      grantFromGrantAmount: 120.5,
      grantOwnFundsAmount: 30
    },
    {
      id: 'a2',
      grantId: 'g1',
      grantCode: 'NAWA-26',
      grantName: 'NAWA 2026',
      grantCurrency: 'PLN',
      grantBudgetItemId: 'bi2',
      docCurrency: 'PLN',
      docFromGrantAmount: 80,
      docOwnFundsAmount: 20,
      grantFromGrantAmount: 80,
      grantOwnFundsAmount: 20
    },
    {
      id: 'a3',
      grantId: 'g2',
      grantCode: 'EU-26',
      grantName: 'Erasmus',
      grantCurrency: 'EUR',
      grantBudgetItemId: 'bi_eu',
      docCurrency: 'PLN',
      docFromGrantAmount: 425,
      docOwnFundsAmount: 0,
      grantFromGrantAmount: 100,
      grantOwnFundsAmount: 0
    }
  ]);

  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].grantId, 'g1');
  assert.equal(summaries[0].grantCode, 'NAWA-26');
  assert.equal(summaries[0].grantFromGrantAmount, 200.5);
  assert.equal(summaries[0].grantOwnFundsAmount, 50);
  assert.equal(summaries[0].grantTotalAmount, 250.5);
  assert.equal(summaries[1].grantId, 'g2');
  assert.equal(summaries[1].grantCurrency, 'EUR');
  assert.equal(summaries[1].grantTotalAmount, 100);
});

test('generateSingleGrantXlsxBuffer generates a single-sheet Grants workbook', async () => {
  setXlsxModuleOverrides({ exceljs: ExcelJS, jszip: JSZip });
  const grant = new GrantRecord({
    id: 'g_single_1',
    year: 2026,
    code: 'GRANT-SINGLE',
    name: 'Test Single Grant Package',
    currency: 'PLN',
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    status: 'OPEN',
    budgetItems: [
      { id: 'bi_1', name: 'Materials', grantPlannedAmount: 1000, ownFundsPlannedAmount: 200 }
    ]
  });

  const { buffer, filename } = await generateSingleGrantXlsxBuffer({
    grant,
    documents: [],
    delegations: [],
    transactions: [],
    lang: 'pl'
  });

  assert.equal(filename, '00_Zestawienie_GRANT-SINGLE.xlsx');
  assert.ok(buffer.byteLength > 0);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  assert.equal(wb.worksheets.length, 1);
  assert.equal(wb.worksheets[0].name, getCashflowSheetNameById('GRANTS', 'pl'));
});

test('Closed-year auditArchiveAttachments are protected from S3 cleanup and immutable while year is closed', () => {
  const prevCfg = new Configurations({
    financesConfig: {
      closedYears: {
        '2025': {
          year: 2025,
          isClosed: true,
          financialStatementAttachments: [{ fileName: 'sprawozdanie.pdf', s3Key: 'documents/dev/u_1/stmt.pdf' }],
          resolutionAttachments: [{ fileName: 'uchwala.pdf', s3Key: 'documents/dev/u_1/res.pdf' }],
          auditArchiveAttachments: [
            { fileName: 'cashflow_2025_2025-12-31_pl.xlsx', s3Key: 'documents/dev/u_1/cf_2025.xlsx' },
            { fileName: 'Finanse_Dokumenty_2025.zip', s3Key: 'documents/dev/u_1/docs_2025.zip' }
          ]
        }
      }
    }
  });

  assert.equal(closedYearsContainS3Key(prevCfg, 'documents/dev/u_1/cf_2025.xlsx'), true);
  assert.equal(closedYearsContainS3Key(prevCfg, 'documents/dev/u_1/docs_2025.zip'), true);
  const extractedKeys = extractRecordAttachmentItems(prevCfg).map((a) => a.s3Key);
  assert.ok(extractedKeys.includes('documents/dev/u_1/cf_2025.xlsx'));
  assert.ok(extractedKeys.includes('documents/dev/u_1/docs_2025.zip'));

  const deletedWhileClosedCfg = new Configurations({
    financesConfig: {
      closedYears: {
        '2025': {
          year: 2025,
          isClosed: true,
          financialStatementAttachments: [{ fileName: 'sprawozdanie.pdf', s3Key: 'documents/dev/u_1/stmt.pdf' }],
          resolutionAttachments: [{ fileName: 'uchwala.pdf', s3Key: 'documents/dev/u_1/res.pdf' }],
          auditArchiveAttachments: [
            { fileName: 'cashflow_2025_2025-12-31_pl.xlsx', s3Key: 'documents/dev/u_1/cf_2025.xlsx' }
          ]
        }
      }
    }
  });
  assert.deepEqual(
    findRemovedFrozenAuditArchiveKeys(prevCfg, deletedWhileClosedCfg),
    ['documents/dev/u_1/docs_2025.zip']
  );

  const reopenedAndModifiedCfg = new Configurations({
    financesConfig: {
      closedYears: {
        '2025': {
          year: 2025,
          isClosed: false,
          financialStatementAttachments: [{ fileName: 'sprawozdanie.pdf', s3Key: 'documents/dev/u_1/stmt.pdf' }],
          resolutionAttachments: [{ fileName: 'uchwala.pdf', s3Key: 'documents/dev/u_1/res.pdf' }],
          auditArchiveAttachments: []
        }
      }
    }
  });
  assert.deepEqual(findRemovedFrozenAuditArchiveKeys(prevCfg, reopenedAndModifiedCfg), []);
});

test('cleanupOrphanedStageObjectsFromS3 preserves closed-year auditArchiveAttachments older than 24h', async () => {
  const now = new Date('2026-12-28T03:00:00Z');
  const oldDate = new Date('2026-12-01T10:00:00Z');
  const xlsxKey = 'documents/dev/u_1/cashflow_2025_2025-12-31_pl.xlsx';
  const zipKey = 'documents/dev/u_1/Finanse_Dokumenty_2025.zip';
  const orphanKey = 'documents/dev/u_1/abandoned_temp.pdf';
  const deletedKeys: string[] = [];

  const fakeS3Client = {
    send: async (cmd: any) => {
      if (cmd instanceof ListObjectsV2Command) {
        if ((cmd.input.Prefix || '') === 'documents/dev/') {
          return {
            IsTruncated: false,
            Contents: [
              { Key: xlsxKey, LastModified: oldDate },
              { Key: zipKey, LastModified: oldDate },
              { Key: orphanKey, LastModified: oldDate }
            ]
          };
        }
        return { IsTruncated: false, Contents: [] };
      }
      if (cmd instanceof DeleteObjectCommand) {
        deletedKeys.push(cmd.input.Key || '');
        return {};
      }
      throw new Error('Unexpected S3 command');
    }
  } as any;

  const res = await cleanupOrphanedStageObjectsFromS3({
    ddb: {
      get: async ({ TableName }: { TableName: string }) =>
        TableName === 'cfgs'
          ? {
              PK: Configurations.PK,
              financesConfig: {
                closedYears: {
                  '2025': {
                    year: 2025,
                    isClosed: true,
                    auditArchiveAttachments: [
                      { fileName: 'cashflow_2025.xlsx', s3Key: xlsxKey },
                      { fileName: 'Finanse_Dokumenty_2025.zip', s3Key: zipKey }
                    ]
                  }
                }
              }
            }
          : null,
      scan: async () => []
    },
    s3Client: fakeS3Client,
    bucket: 'test-media',
    stage: 'dev',
    tables: { configurations: 'cfgs' },
    minAgeHours: 24,
    now
  });

  assert.deepEqual(res.deletedKeys, [orphanKey]);
  assert.deepEqual(deletedKeys, [orphanKey]);
});

test('PUT /financial-subledgers/grants rejects non-existent payoutTxLinks[].txId (400) and payout amounts exceeding transaction amount (400)', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedGrantsEnv(env);

    // 1. Non-existent txId rejected with 400
    const missingTxRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: managerUser(),
        body: {
          id: 'grant_bad_tx',
          year: 2026,
          code: 'BAD-TX-2026',
          name: 'Bad Tx Grant',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
          currency: 'PLN',
          status: 'OPEN',
          budgetItems: [],
          payoutTxLinks: [{ txId: 'tx_does_not_exist', amount: 500, txCurrency: 'PLN' }]
        }
      })
    );
    assert.equal(missingTxRes.statusCode, 400);

    // 2. Payout amount exceeding referenced bank transaction amount (10000) rejected with 400
    const exceedSingleRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: managerUser(),
        body: {
          id: 'grant_exceed_tx',
          year: 2026,
          code: 'EXCEED-2026',
          name: 'Exceed Tx Grant',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
          currency: 'PLN',
          status: 'OPEN',
          budgetItems: [],
          payoutTxLinks: [{ txId: 'tx_payout_pln', amount: 12000, txCurrency: 'PLN' }]
        }
      })
    );
    assert.equal(exceedSingleRes.statusCode, 400);
  } finally {
    env.restore();
  }
});
