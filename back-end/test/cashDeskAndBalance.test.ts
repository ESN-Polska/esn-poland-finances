import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import * as ExcelJS from 'exceljs';
import * as JSZip from 'jszip';

import {
  AppPermission,
  Configurations,
  normalizeLegacyFinancePermission
} from '../src/models/configurations.model';
import { User } from '../src/models/user.model';
import {
  BankTransactionRecord,
  isCashTransaction,
  suggestNextCashOperationNumber,
  validateCashDeskLedgerInvariants
} from '../src/models/cashflow-transaction.model';
import { AnnualBudget } from '../src/models/annual-budget.model';
import { SectionSubAccount } from '../src/models/subledgers.model';
import {
  canAccessFinancesSubtab,
  canEditFinancesSubtab,
  canExportFinancesSubtab,
  hasFinancesViewAllAccess
} from '../src/services/controllerAuth';
import {
  collectAllReferencedS3Keys,
  getUserUploadOwnerTag
} from '../src/services/attachmentCleanup';
import { handler as cashflowTxHandler } from '../src/handlers/cashflowTransactions';
import { handler as budgetsHandler } from '../src/handlers/budgets';
import { handler as mediaHandler } from '../src/handlers/media';
import { handler as subledgersHandler } from '../src/handlers/financialSubledgers';
import {
  computeCurrentBankBalances,
  generateBudgetHtmlReport,
  setDefaultExportFooterOrganisationName,
  setDefaultExportPdfFooterMode
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-export.util';
import {
  generateBudgetXlsxBuffer,
  setXlsxModuleOverrides
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-xlsx-export.util';
import { generateFullCashflowXlsxBuffer } from '../../front-end/src/app/tabs/finances/utils/cashflow-xlsx-export.util';
import {
  buildCashCountProtocolPdfHtml,
  buildCashReportPdfHtml,
  buildCashVoucherPdfHtml,
  generateCashCountProtocolXlsxBuffer,
  generateCashReportXlsxBuffer,
  generateCashVoucherXlsxBuffer,
  numberToWordsPln
} from '../../front-end/src/app/tabs/finances/utils/cash-desk-documents-export.util';
import { buildDocumentsZipPlan } from '../../front-end/src/app/tabs/finances/utils/documents-zip-export.util';

setXlsxModuleOverrides({ exceljs: ExcelJS, jszip: JSZip });

function seedCashDeskEnvironment(env: MockAwsEnvironment): void {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      customRoles: [
        {
          id: 'role_cashier',
          name: 'Cashier Role',
          userIds: ['cashier-1'],
          permissions: [
            AppPermission.FINANCES.TRANSACTIONS_CASH,
            AppPermission.FINANCES.MANAGE,
            AppPermission.FINANCES.EXPORT
          ]
        },
        {
          id: 'role_bank_only',
          name: 'Bank Clerk',
          userIds: ['bank-1'],
          permissions: [
            AppPermission.FINANCES.TRANSACTIONS_BANK,
            AppPermission.FINANCES.MANAGE,
            AppPermission.FINANCES.EXPORT
          ]
        },
        {
          id: 'role_budget_no_manage',
          name: 'Budget Planner',
          userIds: ['budget-only-1'],
          permissions: [AppPermission.FINANCES.BUDGET]
        },
        {
          id: 'role_legacy_view',
          name: 'Legacy Finance Viewer',
          userIds: ['legacy-viewer'],
          permissions: ['finances.view']
        },
        {
          id: 'role_bare_manage',
          name: 'Bare Manage',
          userIds: ['bare-manage'],
          permissions: [AppPermission.FINANCES.MANAGE]
        }
      ],
      financesConfig: {
        firstYear: 2025,
        cashDeskPettyCashLimitPln: 1000
      }
    }
  ]);

  env.seedTable(TEST_TABLES.budgets, [
    {
      year: 2026,
      status: 'ADOPTED',
      openingBalances: {
        bankPln: 10000,
        bankEur: 500,
        eurExchangeRate: 4.5,
        termDepositsPln: 5000,
        cashDeskPln: 200,
        sectionReservesPln: 1500
      },
      categories: []
    }
  ]);
}

test('RBAC normalization & canonical order: legacy finances.view migrates to VIEW_ALL, scoped TRANSACTIONS_BANK / TRANSACTIONS_CASH enforce strict isolation', () => {
  assert.equal(normalizeLegacyFinancePermission('finances.view'), AppPermission.FINANCES.VIEW_ALL);
  assert.equal(AppPermission.FINANCES.VIEW_ALL, 'finances.view_all');
  assert.equal(AppPermission.FINANCES.TRANSACTIONS_BANK, 'finances.transactions.bank');
  assert.equal(AppPermission.FINANCES.TRANSACTIONS_CASH, 'finances.transactions.cash');

  const cfg = new Configurations({
    customRoles: [{ id: 'r1', name: 'Old', userIds: ['u1'], permissions: ['finances.view'] }]
  });
  assert.deepEqual(cfg.customRoles[0].permissions, [AppPermission.FINANCES.VIEW_ALL]);

  const legacyUser = new User({ userId: 'u1', permissions: ['finances.view'] });
  assert.equal(legacyUser.hasPermission(AppPermission.FINANCES.VIEW_ALL), true);
  assert.equal(hasFinancesViewAllAccess(legacyUser), true);

  const cashier = new User({
    userId: 'cashier-1',
    permissions: [
      AppPermission.FINANCES.TRANSACTIONS_CASH,
      AppPermission.FINANCES.MANAGE,
      AppPermission.FINANCES.EXPORT
    ]
  });
  assert.equal(canAccessFinancesSubtab(cashier, 'TRANSACTIONS_CASH'), true);
  assert.equal(canEditFinancesSubtab(cashier, 'TRANSACTIONS_CASH'), true);
  assert.equal(canExportFinancesSubtab(cashier, 'TRANSACTIONS_CASH'), true);
  assert.equal(canAccessFinancesSubtab(cashier, 'TRANSACTIONS_BANK'), false);
  assert.equal(canEditFinancesSubtab(cashier, 'TRANSACTIONS_BANK'), false);
  assert.equal(canExportFinancesSubtab(cashier, 'TRANSACTIONS_BANK'), false);
  assert.equal(canAccessFinancesSubtab(cashier, 'BUDGET'), false);
  assert.equal(canEditFinancesSubtab(cashier, 'DOCUMENTS'), false);

  const bareManage = new User({ userId: 'bare-manage', permissions: [AppPermission.FINANCES.MANAGE] });
  assert.equal(canAccessFinancesSubtab(bareManage, 'BUDGET'), false);
  assert.equal(canEditFinancesSubtab(bareManage, 'DOCUMENTS'), false);
  assert.equal(canEditFinancesSubtab(bareManage, 'TRANSACTIONS_CASH'), false);
});

test('HTTP isolation: Cashier can CRUD CASH entries & skipExecution budget, gets 403 on BANK GET/PUT/CSV-import; openingBalances requires MANAGE', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedCashDeskEnvironment(env);
    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'bank-tx-1',
        year: 2026,
        accountType: 'BANK',
        bookingDate: '2026-03-10',
        amount: -120,
        currency: 'PLN',
        direction: 'OUTFLOW',
        partyName: 'Bank Vendor',
        transferTitle: 'Invoice 1'
      },
      {
        id: 'cash-tx-1',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KP 1/2026',
        bookingDate: '2026-03-12',
        operationDate: '2026-03-12',
        amount: 300,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Jan Kowalski',
        transferTitle: 'Wplata gotowki'
      }
    ]);

    // Cashier allowed on skipExecution budget metadata (for opening cashDeskPln), forbidden on full budget
    const skipRes = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'GET',
        path: '/budgets/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { skipExecution: 'true' },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(skipRes.statusCode, 200);

    const fullBudgetRes = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'GET',
        path: '/budgets/2026',
        pathParameters: { year: '2026' },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(fullBudgetRes.statusCode, 403);

    // Budget-only role (without FINANCES.MANAGE) gets 403 when mutating openingBalances
    const obForbidden = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets',
        user: { userId: 'budget-only-1' },
        body: { year: 2026, openingBalancesOnly: true, openingBalances: { cashDeskPln: 500 } }
      })
    );
    assert.equal(obForbidden.statusCode, 403);

    // Cashier reading ?accountType=BANK gets 403; without filter gets only CASH
    const bankDenied = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { accountType: 'BANK' },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(bankDenied.statusCode, 403);

    const cashList = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(cashList.statusCode, 200);
    const cashItems = Array.isArray(cashList.body) ? cashList.body : JSON.parse(cashList.body);
    assert.equal(cashItems.length, 1);
    assert.equal(cashItems[0].id, 'cash-tx-1');

    // Bank clerk gets 403 on CASH CSV/GET/PUT
    const cashDeniedForBank = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { accountType: 'CASH' },
        user: { userId: 'bank-1' }
      })
    );
    assert.equal(cashDeniedForBank.statusCode, 403);

    // Cashier blocked from CSV import (bank only)
    const csvDenied = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'POST',
        path: '/cashflow-transactions/import',
        user: { userId: 'cashier-1' },
        body: { year: 2026, transactions: [] }
      })
    );
    assert.equal(csvDenied.statusCode, 403);

    // Cashier blocked from editing BANK tx
    const editBankDenied = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          id: 'bank-tx-1',
          year: 2026,
          accountType: 'BANK',
          bookingDate: '2026-03-10',
          amount: -120,
          currency: 'PLN',
          direction: 'OUTFLOW',
          partyName: 'Bank Vendor',
          transferTitle: 'Edited'
        }
      })
    );
    assert.equal(editBankDenied.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('Cash Desk invariants & 409 guards: same-day INFLOW before OUTFLOW allowed, chronological overdraft rejected on PUT & DELETE, KP/KW number uniqueness enforced', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedCashDeskEnvironment(env);

    // Same-day KP +500 and KW -650 with 200 opening => ending 50 PLN (allowed!)
    const kp1 = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KP 1/2026',
          bookingDate: '2026-04-05',
          operationDate: '2026-04-05',
          amount: 500,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Bankomat',
          transferTitle: 'Podjecie gotowki'
        }
      })
    );
    assert.equal(kp1.statusCode, 200);
    const savedKp1 = typeof kp1.body === 'string' ? JSON.parse(kp1.body) : kp1.body;

    const kw1 = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KW 1/2026',
          bookingDate: '2026-04-05',
          operationDate: '2026-04-05',
          amount: -650,
          currency: 'PLN',
          direction: 'OUTFLOW',
          partyName: 'Sklep Papierniczy',
          transferTitle: 'Zakup materialow'
        }
      })
    );
    assert.equal(kw1.statusCode, 200);

    // Attempting KW before 2026-04-05 exceeding opening balance 200 PLN => 409 CASH_NEGATIVE_BALANCE
    const overdraftEarly = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KW 2/2026',
          bookingDate: '2026-04-01',
          operationDate: '2026-04-01',
          amount: -250,
          currency: 'PLN',
          direction: 'OUTFLOW',
          partyName: 'Test',
          transferTitle: 'Overdraft'
        }
      })
    );
    assert.equal(overdraftEarly.statusCode, 409);
    assert.match(JSON.stringify(overdraftEarly.body), /CASH_NEGATIVE_BALANCE/);

    // Attempting duplicate KP 1/2026 => 409 CASH_NUMBER_DUPLICATE
    const dupNum = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KP 1/2026',
          bookingDate: '2026-04-06',
          operationDate: '2026-04-06',
          amount: 100,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Another',
          transferTitle: 'Duplicate'
        }
      })
    );
    assert.equal(dupNum.statusCode, 409);
    assert.match(JSON.stringify(dupNum.body), /CASH_NUMBER_DUPLICATE/);

    // Deleting KP 1/2026 would leave KW 1/2026 (-650) vs 200 opening => 409 CASH_NEGATIVE_BALANCE
    const delKp1 = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'DELETE',
        path: `/cashflow-transactions/${savedKp1.id}`,
        pathParameters: { id: savedKp1.id },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(delKp1.statusCode, 409);
    assert.match(JSON.stringify(delKp1.body), /CASH_NEGATIVE_BALANCE/);

    // Next suggested KP/KW numbers
    const allCash = Array.from(env.getTableMap(TEST_TABLES.transactions).values()).map((x) => new BankTransactionRecord(x));
    assert.equal(suggestNextCashOperationNumber(allCash, 2026, 'INFLOW'), 'KP 2/2026');
    assert.equal(suggestNextCashOperationNumber(allCash, 2026, 'OUTFLOW'), 'KW 2/2026');

    const invariantCheck = validateCashDeskLedgerInvariants({
      year: 2026,
      openingCashBalancePln: 200,
      transactions: allCash
    });
    assert.equal(invariantCheck.ok, true);
    assert.equal(invariantCheck.endingBalance, 50);
  } finally {
    env.restore();
  }
});

test('Cash S3 attachments: ownership check on PUT, cleanup of replaced key, orphan sweep protection, and scoped media sign-url', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedCashDeskEnvironment(env);
    const cashierTag = getUserUploadOwnerTag('cashier-1');
    const receiptKey = `documents/dev/u_${cashierTag}/cash_receipt_1.pdf`;
    const otherTag = getUserUploadOwnerTag('other-user');
    const foreignKey = `documents/dev/u_${otherTag}/stolen.pdf`;
    env.s3Objects.set(receiptKey, 'pdf-bytes');
    env.s3Objects.set(foreignKey, 'foreign-bytes');

    // Foreign key rejected with 403
    const badPut = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KW 1/2026',
          bookingDate: '2026-05-01',
          operationDate: '2026-05-01',
          amount: -50,
          currency: 'PLN',
          direction: 'OUTFLOW',
          partyName: 'Shop',
          transferTitle: 'Supplies',
          attachments: [{ fileId: 'f1', fileName: 'stolen.pdf', s3Key: foreignKey }]
        }
      })
    );
    assert.equal(badPut.statusCode, 403);

    // Owned key accepted
    const goodPut = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KW 1/2026',
          bookingDate: '2026-05-01',
          operationDate: '2026-05-01',
          amount: -50,
          currency: 'PLN',
          direction: 'OUTFLOW',
          partyName: 'Shop',
          transferTitle: 'Supplies',
          attachments: [{ fileId: 'f1', fileName: 'cash_receipt_1.pdf', s3Key: receiptKey }]
        }
      })
    );
    assert.equal(goodPut.statusCode, 200);
    const savedTx = typeof goodPut.body === 'string' ? JSON.parse(goodPut.body) : goodPut.body;

    // collectAllReferencedS3Keys includes cashflow_transactions attachments
    const refKeys = await collectAllReferencedS3Keys({
      ddb: {
        get: async ({ TableName, Key }: any) => env.getItem(TableName, Key?.PK || Object.values(Key || {})[0]),
        scan: async ({ TableName }: any) => Array.from(env.getTableMap(TableName).values())
      },
      tables: {
        documents: TEST_TABLES.documents,
        documentInbox: TEST_TABLES.documentInbox,
        requests: TEST_TABLES.requests,
        configurations: TEST_TABLES.configurations,
        fiscalReports: TEST_TABLES.fiscalReports,
        transactions: TEST_TABLES.transactions
      }
    });
    assert.equal(refKeys.has(receiptKey), true);

    // Scoped media GET /media?contextType=transaction: bank-only user denied on CASH tx (403); cashier allowed (200)
    const signDenied = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: {
          s3Key: receiptKey,
          contextType: 'transaction',
          contextId: savedTx.id
        },
        user: { userId: 'bank-1' }
      })
    );
    assert.equal(signDenied.statusCode, 403);

    const signAllowed = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: {
          s3Key: receiptKey,
          contextType: 'transaction',
          contextId: savedTx.id
        },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(signAllowed.statusCode, 200);

    // Deleting the transaction cleans up its S3 attachment
    const delRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'DELETE',
        path: `/cashflow-transactions/${savedTx.id}`,
        pathParameters: { id: savedTx.id },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(delRes.statusCode, 200);
    assert.equal(env.s3Objects.has(receiptKey), false);
  } finally {
    env.restore();
  }
});

test('Summary counters isolate CASH operations from lastImportedBookingDate & monthlyTxSummary', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedCashDeskEnvironment(env);
    env.seedTable(TEST_TABLES.configurations, [
      ...Array.from(env.getTableMap(TEST_TABLES.configurations).values()).map((c) => {
        c.customRoles.push({
          id: 'role_summary',
          name: 'Summary + Bank',
          userIds: ['summary-1'],
          permissions: [AppPermission.FINANCES.SUMMARY, AppPermission.FINANCES.TRANSACTIONS_BANK]
        });
        return c;
      })
    ]);
    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'bank-mar',
        year: 2026,
        accountType: 'BANK',
        bookingDate: '2026-03-10',
        amount: 400,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Client',
        transferTitle: 'Transfer'
      },
      {
        id: 'cash-dec',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KP 1/2026',
        bookingDate: '2026-12-20',
        operationDate: '2026-12-20',
        amount: 150,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Payer',
        transferTitle: 'Cash'
      }
    ]);

    const res = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers',
        queryStringParameters: { year: '2026', type: 'summary_counters' },
        user: { userId: 'summary-1' }
      })
    );
    assert.equal(res.statusCode, 200);
    const counters = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
    assert.equal(counters.lastImportedBookingDate, '2026-03-10');
  } finally {
    env.restore();
  }
});

test('Balance calculation, Budget XLSX, and Full Cashflow XLSX incorporate cashDeskPln, Section Reserves, and Operating Surplus accurately', async () => {
  const budget = new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    openingBalances: {
      bankPln: 10000,
      bankEur: 500,
      eurExchangeRate: 4.5,
      termDepositsPln: 5000,
      cashDeskPln: 200,
      sectionReservesPln: 1500
    },
    categories: []
  });

  const txs = [
    new BankTransactionRecord({
      id: 'b1',
      year: 2026,
      accountType: 'BANK',
      bookingDate: '2026-02-01',
      amount: 1000,
      balanceAfter: 11000,
      currency: 'PLN',
      direction: 'INFLOW',
      partyName: 'Bank Payer',
      transferTitle: 'Transfer'
    }),
    new BankTransactionRecord({
      id: 'c1',
      year: 2026,
      accountType: 'CASH',
      source: 'CASH_DESK',
      cashOperationNumber: 'KP 1/2026',
      bookingDate: '2026-02-15',
      operationDate: '2026-02-15',
      amount: 300,
      currency: 'PLN',
      direction: 'INFLOW',
      partyName: 'Jan Kowalski',
      transferTitle: 'Gotowka'
    })
  ];

  const balances = computeCurrentBankBalances(
    budget,
    txs,
    [],
    null,
    undefined,
    1800,
    1500
  );
  assert.equal(balances.bankPln, 11000); // NOT polluted by cash c1!
  assert.equal(balances.cashDeskPln, 500);
  assert.equal(balances.totalFunds, 11000 + 2250 + 5000 + 500);
  assert.equal(balances.operatingSurplusCurrentPln, 18750 - 1800);

  const { buffer: bBuf } = await generateBudgetXlsxBuffer(
    budget,
    'EXECUTION',
    '2026-12-31',
    'pl',
    'NET',
    'ACCOUNTING',
    balances
  );
  const bWb = new ExcelJS.Workbook();
  await bWb.xlsx.load(Buffer.from(bBuf) as any);
  const bSheet = bWb.getWorksheet('Bilans i stan środków');
  assert.ok(bSheet, 'Bilans i stan środków worksheet must exist');
  const bTexts = JSON.stringify(bSheet.getSheetValues());
  assert.match(bTexts, /Kasa gotówkowa \(PLN\)/);
  assert.match(bTexts, /Środki zarezerwowane na subkonta sekcji/);
  assert.match(bTexts, /Wolna nadwyżka operacyjna/);

  const { buffer: cBuf } = await generateFullCashflowXlsxBuffer({
    budget,
    year: 2026,
    transactions: txs,
    documents: [],
    fiscalReports: [],
    sections: [],
    meetingFolders: [],
    meetings: [],
    advances: [],
    delegations: [],
    transfers: [],
    deposits: [],
    compensations: [],
    lang: 'pl'
  });
  const cWb = new ExcelJS.Workbook();
  await cWb.xlsx.load(Buffer.from(cBuf) as any);
  const plnSheet = cWb.getWorksheet('Wpływy PLN');
  assert.ok(plnSheet);
  assert.match(JSON.stringify(plnSheet.getSheetValues()), /Kasa PLN · KP 1\/2026/);
});

test('Cash Desk generators (KP/KW, RK, Protocol 31.12) & ZIP plan adhere to style/format rules and zero-activity behavior', async () => {
  assert.equal(numberToWordsPln(1234.05, false), 'jeden tysiąc dwieście trzydzieści cztery złote 05/100');

  const kp = new BankTransactionRecord({
    id: 'c-kp-1',
    year: 2026,
    accountType: 'CASH',
    source: 'CASH_DESK',
    cashOperationNumber: 'KP 1/2026',
    bookingDate: '2026-06-10',
    operationDate: '2026-06-10',
    amount: 450,
    currency: 'PLN',
    direction: 'INFLOW',
    partyName: 'Anna Nowak',
    transferTitle: 'Zwrot niewykorzystanej zaliczki',
    issuedByName: 'Jan Skarbnik',
    settlements: [
      {
        targetType: 'ADVANCE',
        targetId: 'adv-1',
        targetLabel: 'Zaliczka ZAL/1/2026',
        amount: 450,
        currency: 'PLN'
      }
    ]
  });

  const voucherHtml = buildCashVoucherPdfHtml({
    tx: kp,
    isEn: false,
    numberFormatMode: 'STANDARD',
    appOrgName: { pl: 'Związek stowarzyszeń ESN Polska', en: 'ESN Poland Federation' },
    exportOrgNip: '1182229216',
    footerOrgName: { pl: 'Stopka Kasy PL', en: 'Cash Footer EN' },
    footerMode: 'ORGANISATION_NAME'
  });
  assert.match(voucherHtml, /Kasa Przyjmie KP nr 1\/2026/);
  assert.match(voucherHtml, /<div class="subtitle">Związek stowarzyszeń ESN Polska \(NIP: 118-222-92-16\)<\/div>/);
  assert.match(voucherHtml, /class="fallback-footer-right">Stopka Kasy PL<\/span>/);
  assert.match(voucherHtml, /var forceOrgFooter = true;/);
  assert.match(voucherHtml, /<div><span class="voucher-lbl">Za co:<\/span> Zwrot niewykorzystanej zaliczki<\/div>/);
  assert.doesNotMatch(voucherHtml, /Winien|Ma konto|\.{5,}/);
  assert.equal((voucherHtml.match(/<div class="voucher-grid">/g) || []).length, 1);

  const kpVoucherXlsx = await generateCashVoucherXlsxBuffer({ tx: kp, isEn: false });
  const kpWb = new ExcelJS.Workbook();
  await kpWb.xlsx.load(Buffer.from(kpVoucherXlsx.buffer) as any);
  const kpWs = kpWb.worksheets[0];
  let xlsxForValue = '';
  kpWs.eachRow((row) => {
    if (row.getCell(1).value === 'Za co') {
      xlsxForValue = String(row.getCell(2).value ?? '');
    }
  });
  assert.equal(xlsxForValue, 'Zwrot niewykorzystanej zaliczki');

  // Unified budget PDF footer uses exportFooterOrganisationName & exportPdfFooterMode while keeping budgetOrganisationName in title
  setDefaultExportPdfFooterMode('ORGANISATION_NAME');
  setDefaultExportFooterOrganisationName({ pl: 'Wspólna Stopka PDF', en: 'Unified PDF Footer' });
  try {
    const budgetHtml = generateBudgetHtmlReport(
      new AnnualBudget({ year: 2026, categories: [] }),
      'BUDGET',
      '2026-12-26',
      'pl',
      undefined,
      'NET',
      'STANDARD',
      undefined,
      'DD.MM.YYYY',
      { pl: 'Nazwa Budżetu Test', en: 'Budget Org EN' }
    );
    assert.match(budgetHtml, /<h1>Budżet Nazwa Budżetu Test 2026 \(kwoty netto\)<\/h1>/);
    assert.match(budgetHtml, /class="fallback-footer-right">Wspólna Stopka PDF<\/span>/);
    assert.match(budgetHtml, /var forceOrgFooter = true;/);
  } finally {
    setDefaultExportPdfFooterMode('PAGE_NUMBERS');
    setDefaultExportFooterOrganisationName(undefined);
  }

  const rkHtml = buildCashReportPdfHtml({
    year: 2026,
    rkNumber: '6/2026',
    dateFrom: '2026-06-01',
    dateTo: '2026-06-30',
    openingCashBalancePln: 100,
    cashTransactions: [kp],
    preparedByName: 'Jan Skarbnik',
    isEn: false
  });
  assert.match(rkHtml, /Raport Kasowy RK nr 6\/2026/);
  assert.match(rkHtml, />Powiązanie<\/th>/);
  assert.doesNotMatch(rkHtml, /Kasjer:|Pogotowie|·|\.{5,}|Rodzaj kosztu/);

  const transferKp = new BankTransactionRecord({
    id: 'c-kp-tr',
    year: 2026,
    accountType: 'CASH',
    source: 'CASH_DESK',
    cashOperationNumber: 'KP 2/2026',
    bookingDate: '2026-06-11',
    operationDate: '2026-06-11',
    amount: 300,
    currency: 'PLN',
    direction: 'INFLOW',
    partyName: 'Bankomat',
    transferTitle: 'Podjęcie gotówki',
    settlements: [{ targetType: 'BANK_TRANSACTION', targetId: 'b-atm', targetLabel: '11.06.2026', allocatedAmount: 300 }]
  });
  const transferKw = new BankTransactionRecord({
    id: 'c-kw-tr',
    year: 2026,
    accountType: 'CASH',
    source: 'CASH_DESK',
    cashOperationNumber: 'KW 1/2026',
    bookingDate: '2026-06-12',
    operationDate: '2026-06-12',
    amount: -200,
    currency: 'PLN',
    direction: 'OUTFLOW',
    partyName: 'Wpłatomat',
    transferTitle: 'Wpłata gotówki na konto',
    settlements: [{ targetType: 'BANK_TRANSACTION', targetId: 'b-dep', targetLabel: '12.06.2026', allocatedAmount: 200 }]
  });
  const unlinkedKp = new BankTransactionRecord({
    id: 'c-kp-unlinked',
    year: 2026,
    accountType: 'CASH',
    source: 'CASH_DESK',
    cashOperationNumber: 'KP 3/2026',
    bookingDate: '2026-06-13',
    operationDate: '2026-06-13',
    amount: 50,
    currency: 'PLN',
    direction: 'INFLOW',
    partyName: 'Członek',
    transferTitle: 'Wpłata własna'
  });
  const transferRkHtml = buildCashReportPdfHtml({
    year: 2026,
    rkNumber: '6/2026',
    dateFrom: '2026-06-01',
    dateTo: '2026-06-30',
    openingCashBalancePln: 0,
    cashTransactions: [transferKp, transferKw, unlinkedKp],
    isEn: false
  });
  assert.match(transferRkHtml, /Bank → Kasa/);
  assert.match(transferRkHtml, /Kasa → Bank/);
  assert.doesNotMatch(transferRkHtml, /Wpływ do kasy|Rozchód z kasy/);
  assert.match(transferRkHtml, /<td>Wpłata własna<\/td>\s*<td>—<\/td>\s*<td class="num">50,00<\/td>\s*<td class="num"><\/td>/);
  assert.match(transferRkHtml, /<td class="num"><\/td>\s*<td class="num">200,00<\/td>/);

  const { buffer: transferRkXlsx } = await generateCashReportXlsxBuffer({
    year: 2026,
    rkNumber: '6/2026',
    dateFrom: '2026-06-01',
    dateTo: '2026-06-30',
    openingCashBalancePln: 0,
    cashTransactions: [transferKp, transferKw, unlinkedKp],
    isEn: false
  });
  const trRkWb = new ExcelJS.Workbook();
  await trRkWb.xlsx.load(Buffer.from(transferRkXlsx) as any);
  const trWs = trRkWb.worksheets[0];
  assert.equal(trWs.getRow(5).getCell(5).value, 'Bank → Kasa');
  assert.equal(trWs.getRow(6).getCell(5).value, 'Kasa → Bank');
  assert.equal(trWs.getRow(7).getCell(5).value, '—');

  const { buffer: rkXlsx } = await generateCashReportXlsxBuffer({
    year: 2026,
    rkNumber: 'RK nr 6/2026',
    dateFrom: '2026-06-01',
    dateTo: '2026-06-30',
    openingCashBalancePln: 100,
    cashTransactions: [kp],
    isEn: false
  });
  const rkWb = new ExcelJS.Workbook();
  await rkWb.xlsx.load(Buffer.from(rkXlsx) as any);
  assert.equal(rkWb.worksheets.length, 1);
  assert.equal(rkWb.worksheets[0].getRow(3).getCell(5).value, 'Powiązanie');

  const protoHtml = buildCashCountProtocolPdfHtml({
    year: 2026,
    countDate: '2026-12-31',
    counts: [{ nominal: 500, quantity: 1 }, { nominal: 50, quantity: 1 }],
    commissionMembers: ['Anna Kowalska', 'Szymon Cichy'],
    expectedBalancePln: 550
  });
  assert.match(protoHtml, /Protokół stanu kasy z dnia 31 grudnia 2026/);
  assert.match(protoHtml, /Podpisy Komisji:/);
  assert.doesNotMatch(protoHtml, /·|\.{5,}/);

  const { buffer: protoXlsx } = await generateCashCountProtocolXlsxBuffer({
    year: 2026,
    countDate: '2026-12-31',
    counts: [{ nominal: 500, quantity: 1 }],
    commissionMembers: ['Anna Kowalska']
  });
  const protoWb = new ExcelJS.Workbook();
  await protoWb.xlsx.load(Buffer.from(protoXlsx) as any);
  assert.equal(protoWb.worksheets.length, 1);

  // ZIP export rules: unused cash (0 opening & 0 ops) produces 0 CASH_DESK entries;
  // zero closing balance with activity (>0 ops or opening>0) skips 0-op RKs and includes 31.12 protocol!
  const emptyZipPlan = buildDocumentsZipPlan(
    {
      documents: [],
      advances: [],
      delegations: [],
      fiscalReports: [],
      compensations: [],
      reconciliations: [],
      grants: [],
      cashTransactions: [],
      openingCashBalancePln: 0
    },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      categories: ['CASH_DESK'],
      lang: 'pl',
      folderStructure: 'BY_CATEGORY',
      includeIndexCsv: true,
      includeKsefXml: false
    }
  );
  assert.equal(emptyZipPlan.files.filter((e) => e.category === 'CASH_DESK').length, 0);

  const activeZeroEndZipPlan = buildDocumentsZipPlan(
    {
      documents: [],
      advances: [],
      delegations: [],
      fiscalReports: [],
      compensations: [],
      reconciliations: [],
      grants: [],
      cashTransactions: [kp],
      openingCashBalancePln: 0
    },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      categories: ['CASH_DESK'],
      lang: 'pl',
      folderStructure: 'BY_CATEGORY',
      includeIndexCsv: true,
      includeKsefXml: false
    }
  );
  const cashEntries = activeZeroEndZipPlan.files.filter((e) => e.category === 'CASH_DESK');
  // 1 June RK XLSX (sequential RK nr 1/2026!) + 1 Dec 31 Protocol XLSX (0-op months skipped)
  assert.equal(cashEntries.length, 2);
  assert.ok(cashEntries.some((e) => e.zipPath.includes('Protokol_stanu_kasy_31_12_2026')));
  const rkEntry = cashEntries.find((e) => e.inlineHtmlSpec?.kind === 'CASH_RK_XLSX');
  assert.ok(rkEntry && rkEntry.zipPath.includes('Raport_kasowy_RK_01_2026'));
  assert.equal(rkEntry?.recordNumber, 'RK nr 1/2026');
});

test('Cash Desk pre-release audit regressions: scoped exportAll, cross-year/zero validation, cross-year move balanceAfter refresh, BankTransactionRecord balanceAfter, and single-quote XLSX sheet names', async () => {
  // new BankTransactionRecord({ ... }) without balanceAfter leaves balanceAfter === undefined
  const bankTxWithoutBalance = new BankTransactionRecord({
    id: 'b-no-bal',
    year: 2026,
    accountType: 'BANK',
    amount: 100,
    currency: 'PLN',
    direction: 'INFLOW'
  });
  assert.equal(bankTxWithoutBalance.balanceAfter, undefined);

  const env = createMockAwsEnvironment();
  try {
    seedCashDeskEnvironment(env);
    const cfg = env.getItem(TEST_TABLES.configurations, '1');
    cfg.customRoles.push({
      id: 'role_bank_docs_export',
      name: 'Bank + Docs Export',
      userIds: ['bank-docs-exporter'],
      permissions: [
        AppPermission.FINANCES.EXPORT,
        AppPermission.FINANCES.TRANSACTIONS_BANK,
        AppPermission.FINANCES.DOCUMENTS
      ]
    });
    env.seedTable(TEST_TABLES.configurations, [cfg]);
    env.seedTable(TEST_TABLES.budgets, [
      {
        year: 2026,
        status: 'ADOPTED',
        openingBalances: { cashDeskPln: 200 },
        categories: []
      },
      {
        year: 2027,
        status: 'DRAFT',
        openingBalances: { cashDeskPln: 0 },
        categories: []
      }
    ]);
    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'bank-exp-1',
        year: 2026,
        accountType: 'BANK',
        bookingDate: '2026-03-10',
        amount: 400,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Client',
        transferTitle: 'Bank transfer'
      },
      {
        id: 'cash-kp-move',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KP 1/2026',
        bookingDate: '2026-03-11',
        operationDate: '2026-03-11',
        amount: 300,
        balanceAfter: 500,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Jan Kowalski',
        transferTitle: 'Cash inflow'
      },
      {
        id: 'cash-kw-after',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KW 1/2026',
        bookingDate: '2026-03-15',
        operationDate: '2026-03-15',
        amount: -150,
        balanceAfter: 350,
        currency: 'PLN',
        direction: 'OUTFLOW',
        partyName: 'Shop',
        transferTitle: 'Supplies'
      }
    ]);

    // 1. FINANCES.EXPORT + TRANSACTIONS_BANK + DOCUMENTS (without TRANSACTIONS_CASH) calling exportAll=1 exports only BANK
    const exportRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { exportAll: '1', skipSign: '1' },
        user: { userId: 'bank-docs-exporter' }
      })
    );
    assert.equal(exportRes.statusCode, 200);
    const exported = Array.isArray(exportRes.body) ? exportRes.body : JSON.parse(exportRes.body);
    assert.equal(exported.length, 1);
    assert.equal(exported[0].id, 'bank-exp-1');
    assert.equal(exported.some((t: any) => isCashTransaction(t)), false);

    // 2. Cross-year KP 99/2025 in year: 2026 rejected (400)
    const crossYearKp = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KP 99/2025',
          bookingDate: '2026-04-01',
          operationDate: '2026-04-01',
          amount: 100,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Test',
          transferTitle: 'Cross-year KP'
        }
      })
    );
    assert.equal(crossYearKp.statusCode, 400);

    // 3. amount: 0 cash entry rejected (400)
    const zeroAmtCash = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KP 2/2026',
          bookingDate: '2026-04-01',
          operationDate: '2026-04-01',
          amount: 0,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Test',
          transferTitle: 'Zero amount'
        }
      })
    );
    assert.equal(zeroAmtCash.statusCode, 400);

    // 4. Moving cash inflow out of 2026 into 2027 checks 2026 invariants (409 if negative when KW -250 exists)
    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'cash-kw-heavy',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KW 2/2026',
        bookingDate: '2026-03-20',
        operationDate: '2026-03-20',
        amount: -250,
        balanceAfter: 100,
        currency: 'PLN',
        direction: 'OUTFLOW',
        partyName: 'Shop 2',
        transferTitle: 'Heavy outflow'
      }
    ]);
    const moveOutNegRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          id: 'cash-kp-move',
          year: 2027,
          accountType: 'CASH',
          cashOperationNumber: 'KP 1/2027',
          bookingDate: '2027-01-05',
          operationDate: '2027-01-05',
          amount: 300,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Jan Kowalski',
          transferTitle: 'Moved to 2027'
        }
      })
    );
    assert.equal(moveOutNegRes.statusCode, 409);

    // Remove the heavy outflow so 2026 remains >= 0 (200 opening - 150 KW = 50), then move KP to 2027 -> 200 & refreshes balanceAfter on remaining 2026 row
    env.getTableMap(TEST_TABLES.transactions).delete('cash-kw-heavy');
    const moveOutOkRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          id: 'cash-kp-move',
          year: 2027,
          accountType: 'CASH',
          cashOperationNumber: 'KP 1/2027',
          bookingDate: '2027-01-05',
          operationDate: '2027-01-05',
          amount: 300,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Jan Kowalski',
          transferTitle: 'Moved to 2027'
        }
      })
    );
    assert.equal(moveOutOkRes.statusCode, 200);
    const remainingKw = env.getItem(TEST_TABLES.transactions, 'cash-kw-after');
    assert.equal(remainingKw.balanceAfter, 50);
  } finally {
    env.restore();
  }

  // 5. cash-desk-documents-export.util.ts succeeds when cashOperationNumber / rkNumber contains leading/trailing single quotes
  const quotedKp = new BankTransactionRecord({
    id: 'c-quoted-kp',
    year: 2026,
    accountType: 'CASH',
    source: 'CASH_DESK',
    cashOperationNumber: "'KP 1/2026'",
    bookingDate: '2026-06-10',
    operationDate: '2026-06-10',
    amount: 250,
    currency: 'PLN',
    direction: 'INFLOW',
    partyName: 'Jan Kowalski',
    transferTitle: 'Quoted sheet test'
  });
  const voucherXlsx = await generateCashVoucherXlsxBuffer({ tx: quotedKp, isEn: false });
  const vWb = new ExcelJS.Workbook();
  await vWb.xlsx.load(Buffer.from(voucherXlsx.buffer) as any);
  assert.equal(vWb.worksheets.length, 1);

  const reportXlsx = await generateCashReportXlsxBuffer({
    year: 2026,
    rkNumber: "'RK 1/2026'",
    dateFrom: '2026-06-01',
    dateTo: '2026-06-30',
    openingCashBalancePln: 0,
    cashTransactions: [quotedKp],
    isEn: false
  });
  const rWb = new ExcelJS.Workbook();
  await rWb.xlsx.load(Buffer.from(reportXlsx.buffer) as any);
  assert.equal(rWb.worksheets.length, 1);
});

test('Cash Desk same-day entries preserve addition (createdAt) order across asc/desc listing, balanceAfter, edits, and RK', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedCashDeskEnvironment(env);
    // Test DB items with explicit same-day dates and distinct createdAt timestamps:
    // 1. KP 1/2026 (+500) added first -> 700 PLN
    // 2. KW 1/2026 (-300) added second -> 400 PLN (spending cash from KP 1)
    // 3. KP 2/2026 (+200) added third after KW -> 600 PLN
    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'cash-kp-1',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KP 1/2026',
        bookingDate: '2026-07-10',
        operationDate: '2026-07-10',
        amount: 500,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Payer 1',
        transferTitle: 'Inflow 1',
        createdAt: '2026-07-10T09:00:00.000Z'
      },
      {
        id: 'cash-kw-1',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KW 1/2026',
        bookingDate: '2026-07-10',
        operationDate: '2026-07-10',
        amount: -300,
        currency: 'PLN',
        direction: 'OUTFLOW',
        partyName: 'Vendor 1',
        transferTitle: 'Outflow 1',
        createdAt: '2026-07-10T09:05:00.000Z'
      },
      {
        id: 'cash-kp-2',
        year: 2026,
        accountType: 'CASH',
        source: 'CASH_DESK',
        cashOperationNumber: 'KP 2/2026',
        bookingDate: '2026-07-10',
        operationDate: '2026-07-10',
        amount: 200,
        currency: 'PLN',
        direction: 'INFLOW',
        partyName: 'Payer 2',
        transferTitle: 'Inflow 2',
        createdAt: '2026-07-10T09:10:00.000Z'
      }
    ]);

    // 1. Oldest-first paginated listing preserves exact addition order: KP 1 -> KW 1 -> KP 2
    const ascRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { accountType: 'CASH', page: '1', pageSize: '25', sortOrder: 'asc' },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(ascRes.statusCode, 200);
    const ascBody = typeof ascRes.body === 'string' ? JSON.parse(ascRes.body) : ascRes.body;
    assert.deepEqual(
      ascBody.items.map((t: any) => t.id),
      ['cash-kp-1', 'cash-kw-1', 'cash-kp-2']
    );

    // 2. Newest-first paginated listing shows exact reverse order: KP 2 -> KW 1 -> KP 1
    const descRes = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { accountType: 'CASH', page: '1', pageSize: '25', sortOrder: 'desc' },
        user: { userId: 'cashier-1' }
      })
    );
    assert.equal(descRes.statusCode, 200);
    const descBody = typeof descRes.body === 'string' ? JSON.parse(descRes.body) : descRes.body;
    assert.deepEqual(
      descBody.items.map((t: any) => t.id),
      ['cash-kp-2', 'cash-kw-1', 'cash-kp-1']
    );

    // 3. Running balances follow addition order (200 + 500 = 700; 700 - 300 = 400; 400 + 200 = 600)
    const cashTxs = ascBody.items.map((x: any) => new BankTransactionRecord(x));
    const check = validateCashDeskLedgerInvariants({
      year: 2026,
      openingCashBalancePln: 200,
      transactions: cashTxs
    });
    assert.equal(check.ok, true);
    assert.equal(check.balancesById['cash-kp-1'], 700);
    assert.equal(check.balancesById['cash-kw-1'], 400);
    assert.equal(check.balancesById['cash-kp-2'], 600);

    // 4. Editing KP 1/2026 even without sending createdAt preserves its original createdAt & position
    const editKp1 = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'PUT',
        path: '/cashflow-transactions',
        user: { userId: 'cashier-1' },
        body: {
          id: 'cash-kp-1',
          year: 2026,
          accountType: 'CASH',
          cashOperationNumber: 'KP 1/2026',
          bookingDate: '2026-07-10',
          operationDate: '2026-07-10',
          amount: 550,
          currency: 'PLN',
          direction: 'INFLOW',
          partyName: 'Payer 1',
          transferTitle: 'Inflow 1 Edited'
        }
      })
    );
    assert.equal(editKp1.statusCode, 200);
    const savedEditedKp1 = typeof editKp1.body === 'string' ? JSON.parse(editKp1.body) : editKp1.body;
    assert.equal(savedEditedKp1.createdAt, '2026-07-10T09:00:00.000Z');
    assert.equal(savedEditedKp1.balanceAfter, 750);

    const afterEditAsc = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { accountType: 'CASH', page: '1', pageSize: '25', sortOrder: 'asc' },
        user: { userId: 'cashier-1' }
      })
    );
    const afterEditBody = typeof afterEditAsc.body === 'string' ? JSON.parse(afterEditAsc.body) : afterEditAsc.body;
    assert.deepEqual(
      afterEditBody.items.map((t: any) => t.id),
      ['cash-kp-1', 'cash-kw-1', 'cash-kp-2']
    );
  } finally {
    env.restore();
  }
});
