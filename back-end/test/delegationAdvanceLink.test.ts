import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDB } from 'idea-aws';
import { handler as subledgersHandler } from '../src/handlers/financialSubledgers';
import { AdvanceRecord, DelegationRecord } from '../src/models/subledgers.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import {
  applyDocsSummaryToAdvance,
  syncDelegationToAdvances,
  syncDocumentToAdvances,
  unlinkDeletedAdvanceFromDelegations
} from '../src/services/financesSync';
import { applyLiveBudgetExecution } from '../src/services/budgetExecution';
import { AnnualBudget } from '../src/models/annual-budget.model';

const SYNC_TABLES = {
  documents: TEST_TABLES.documents,
  transactions: TEST_TABLES.transactions,
  subledgers: TEST_TABLES.subledgers,
  budgets: TEST_TABLES.budgets,
  fiscalReports: TEST_TABLES.fiscalReports
};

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

function ownerUser() {
  return {
    userId: 'owner-1',
    email: 'owner1@esn.pl',
    roles: [],
    permissions: [],
    isAdministrator: false,
    isManager: false,
    isAuditor: false,
    isGuest: false
  };
}

function seedBase(env: MockAwsEnvironment, closedYears: number[] = []) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      closedYears,
      appTitlePL: 'ESN Poland Finances',
      appTitleEN: 'ESN Poland Finances'
    }
  ]);

  env.seedTable(TEST_TABLES.users, [
    { userId: 'manager-1', nickname: 'mgr1', email: 'mgr1@esn.pl', section: 'ESN Poland', country: 'Poland' },
    { userId: 'owner-1', nickname: 'owner1', email: 'owner1@esn.pl', section: 'ESN SGH', country: 'Poland' }
  ]);

  env.seedTable(TEST_TABLES.budgets, [
    {
      year: 2026,
      isGrossMode: true,
      diemsBudgetLineCode: 'DIEMS-1',
      openingBalances: { pln: 0, eur: 0, eurExchangeRate: 4.3 },
      categories: [
        {
          id: 'cat1',
          name: { pl: 'Koszty', en: 'Costs' },
          expenses: {
            items: [
              { id: 'l1', code: 'TRV-1', name: { pl: 'Podróże', en: 'Travel' }, planned: 1000 },
              { id: 'l2', code: 'DIEMS-1', name: { pl: 'Diety', en: 'Diems' }, planned: 500 }
            ]
          },
          revenues: { items: [] }
        }
      ]
    }
  ]);
}

test('applyDocsSummaryToAdvance combines documents and PLN delegations, ignores delegations on EUR advance', () => {
  const doc = new DocumentRecord({
    id: 'doc_1',
    year: 2026,
    invoiceNumber: 'FV/1/2026',
    issuedBy: 'PKP',
    issuedOn: '2026-12-01',
    grossAmount: 200,
    netAmount: 162.6,
    currency: 'PLN',
    status: 'UNPAID',
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_1'
  });
  const delFull = new DelegationRecord({
    id: 'del_1',
    year: 2026,
    sequenceNumber: '01/12/2026',
    recipientName: 'Jan Kowalski',
    purpose: 'Warszawa',
    receivedDate: '2026-12-05',
    costsAmount: 200,
    diemAmount: 100,
    totalSettledAmount: 300,
    requestedTotalAmount: 300,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_1'
  });

  const advPln = new AdvanceRecord({
    id: 'adv_1',
    year: 2026,
    advanceNumber: '01/2026',
    recipientName: 'Jan Kowalski',
    payoutGrossAmount: 500,
    currency: 'PLN',
    isSettled: false
  });
  applyDocsSummaryToAdvance(advPln, [doc], 4.3, [delFull]);
  assert.equal(advPln.usedGrossAmount, 500);
  assert.equal(advPln.usedNetAmount, 462.6); // 162.6 + 300 (no VAT on delegation)
  assert.equal(advPln.remainingBalance, 0);
  assert.equal(advPln.operationType, 'ZERO');
  assert.equal(advPln.isSettled, true);
  assert.deepEqual(advPln.settledDocumentIds, ['doc_1']);
  assert.deepEqual(advPln.settledDelegationIds, ['del_1']);
  assert.equal(advPln.settledDelegationSummaries?.length, 1);
  assert.equal(advPln.settledDelegationSummaries?.[0].allocatedAmount, 300);

  const advEur = new AdvanceRecord({
    id: 'adv_eur',
    year: 2026,
    advanceNumber: '02/2026',
    recipientName: 'Jan Kowalski',
    payoutGrossAmount: 100,
    currency: 'EUR',
    isSettled: false
  });
  applyDocsSummaryToAdvance(advEur, [], 4.3, [delFull]);
  assert.equal(advEur.usedGrossAmount, 0);
  assert.deepEqual(advEur.settledDelegationIds, []);
  assert.deepEqual(advEur.settledDelegationSummaries, []);
});

test('PUT delegation validates PLN-only advances, updates advance summary, and preserves delegations when saving a document', async () => {
  const env = createMockAwsEnvironment();
  seedBase(env);

  env.seedTable(TEST_TABLES.subledgers, [
    {
      id: 'adv_pln',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '01/2026',
      recipientName: 'Owner User',
      recipientUserId: 'owner-1',
      recipientEmail: 'owner1@esn.pl',
      payoutGrossAmount: 600,
      usedGrossAmount: 0,
      currency: 'PLN',
      payoutDate: '2026-12-01',
      isSettled: false
    },
    {
      id: 'adv_eur',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '02/2026',
      recipientName: 'Owner User',
      payoutGrossAmount: 200,
      usedGrossAmount: 0,
      currency: 'EUR',
      payoutDate: '2026-12-01',
      isSettled: false
    }
  ]);

  // 1. Linking delegation to EUR advance must fail with 400
  const eurRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'PUT',
      path: '/finances/subledgers/del_bad',
      pathParameters: { id: 'del_bad' },
      body: {
        id: 'del_bad',
        year: 2026,
        subledgerType: 'delegations',
        sequenceNumber: '01/12/2026',
        recipientName: 'Owner User',
        expensesBudgetCode: 'TRV-1',
        costsAmount: 100,
        diemAmount: 50,
        paymentOrigin: 'ADVANCE',
        linkedAdvanceId: 'adv_eur'
      },
      user: managerUser()
    })
  );
  assert.equal(eurRes.statusCode, 400);
  const eurAdvAfter = env.tables.get(TEST_TABLES.subledgers)?.get('adv_eur');
  assert.equal(eurAdvAfter?.usedGrossAmount, 0);

  // 2. Link delegation (partial 250 of 300) to PLN advance
  const plnRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'PUT',
      path: '/finances/subledgers/del_1',
      pathParameters: { id: 'del_1' },
      body: {
        id: 'del_1',
        year: 2026,
        subledgerType: 'delegations',
        sequenceNumber: '01/12/2026',
        recipientName: 'Owner User',
        expensesBudgetCode: 'TRV-1',
        costsAmount: 200,
        diemAmount: 100,
        receivedDate: '2026-12-05',
        settledDate: '2026-12-06',
        paymentOrigin: 'ADVANCE',
        linkedAdvanceId: 'adv_pln',
        linkedAdvanceAmount: 250
      },
      user: managerUser()
    })
  );
  assert.equal(plnRes.statusCode, 200);
  assert.equal(plnRes.body?.linkedAdvanceSummary?.advanceNumber, '01/2026');

  let advPln = env.tables.get(TEST_TABLES.subledgers)?.get('adv_pln');
  assert.equal(advPln?.usedGrossAmount, 250);
  assert.equal(advPln?.remainingBalance, 350);
  assert.deepEqual(advPln?.settledDelegationIds, ['del_1']);
  assert.equal(advPln?.settledDelegationSummaries?.[0].allocatedAmount, 250);
  assert.equal(advPln?.isSettled, false);

  // 3. Regression guard: syncDocumentToAdvances preserves linked delegation
  const ddb = new DynamoDB();
  const doc = new DocumentRecord({
    id: 'doc_1',
    year: 2026,
    invoiceNumber: 'FV/10/2026',
    issuedBy: 'Hotel',
    issuedOn: '2026-12-07',
    grossAmount: 350,
    netAmount: 350,
    currency: 'PLN',
    status: 'UNPAID',
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_pln'
  });
  await ddb.put({ TableName: TEST_TABLES.documents, Item: JSON.parse(JSON.stringify(doc)) });
  await syncDocumentToAdvances(ddb, SYNC_TABLES, null, doc, { isYearClosed: () => false });

  advPln = env.tables.get(TEST_TABLES.subledgers)?.get('adv_pln');
  assert.equal(advPln?.usedGrossAmount, 600);
  assert.equal(advPln?.remainingBalance, 0);
  assert.equal(advPln?.isSettled, true);
  assert.deepEqual(advPln?.settledDocumentIds, ['doc_1']);
  assert.deepEqual(advPln?.settledDelegationIds, ['del_1']);

  // 4. GET advances enriches both documents and delegations
  const listRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'GET',
      path: '/finances/subledgers',
      queryStringParameters: { type: 'advances', year: '2026' },
      user: managerUser()
    })
  );
  assert.equal(listRes.statusCode, 200);
  const fetchedAdv = listRes.body.find((a: any) => a.id === 'adv_pln');
  assert.equal(fetchedAdv?.usedGrossAmount, 600);
  assert.equal(fetchedAdv?.settledDelegationSummaries?.length, 1);

  // 5. sanitizeAdvanceForOwner exposes settledDelegationSummaries
  const myAdvRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'GET',
      path: '/finances/subledgers',
      queryStringParameters: { type: 'my_advances' },
      user: ownerUser()
    })
  );
  assert.equal(myAdvRes.statusCode, 200);
  const myAdv = myAdvRes.body.find((a: any) => a.id === 'adv_pln');
  assert.equal(myAdv?.settledDelegationSummaries?.length, 1);
  assert.equal(myAdv?.settledDelegationSummaries?.[0].sequenceNumber, '01/12/2026');

  // 6. Budget execution counts delegation once (no double counting with advance)
  const rawBudget = await ddb.get({ TableName: TEST_TABLES.budgets, Key: { year: 2026 } });
  const budgetExec = await applyLiveBudgetExecution(
    ddb,
    SYNC_TABLES,
    new AnnualBudget(rawBudget),
    undefined,
    undefined,
    async () => new Map()
  );
  const trvLine: any = budgetExec.categories[0].expenses.items.find((i: any) => i.code === 'TRV-1');
  const diemLine: any = budgetExec.categories[0].expenses.items.find((i: any) => i.code === 'DIEMS-1');
  assert.equal(trvLine?.actualAmount, 200);
  assert.equal(diemLine?.actualAmount, 100);
});

test('delete delegation re-opens exact-zero advance; delete advance unlinks delegations; closed year is protected', async () => {
  const env = createMockAwsEnvironment();
  seedBase(env);

  env.seedTable(TEST_TABLES.subledgers, [
    {
      id: 'adv_1',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '01/2026',
      recipientName: 'Owner User',
      payoutGrossAmount: 300,
      usedGrossAmount: 300,
      remainingBalance: 0,
      currency: 'PLN',
      payoutDate: '2026-12-01',
      isSettled: true,
      settledDelegationIds: ['del_1']
    },
    {
      id: 'del_1',
      year: 2026,
      subledgerType: 'delegations',
      sequenceNumber: '01/12/2026',
      recipientName: 'Owner User',
      expensesBudgetCode: 'TRV-1',
      costsAmount: 200,
      diemAmount: 100,
      totalSettledAmount: 300,
      requestedTotalAmount: 300,
      paymentOrigin: 'ADVANCE',
      linkedAdvanceId: 'adv_1'
    }
  ]);

  // Delete delegation -> advance re-opens
  const delDelRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'DELETE',
      path: '/finances/subledgers/del_1',
      pathParameters: { id: 'del_1' },
      user: managerUser()
    })
  );
  assert.equal(delDelRes.statusCode, 200);
  const advAfterDel = env.tables.get(TEST_TABLES.subledgers)?.get('adv_1');
  assert.equal(advAfterDel?.usedGrossAmount, 0);
  assert.equal(advAfterDel?.remainingBalance, 300);
  assert.equal(advAfterDel?.isSettled, false);
  assert.deepEqual(advAfterDel?.settledDelegationIds, []);

  // Re-seed delegation linked to adv_1, then delete advance -> delegation reset to TRANSACTIONS
  env.tables.get(TEST_TABLES.subledgers)?.set('del_2', {
    id: 'del_2',
    year: 2026,
    subledgerType: 'delegations',
    sequenceNumber: '02/12/2026',
    recipientName: 'Owner User',
    expensesBudgetCode: 'TRV-1',
    costsAmount: 150,
    diemAmount: 0,
    totalSettledAmount: 150,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_1',
    linkedAdvanceAmount: 150
  });
  const delAdvRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'DELETE',
      path: '/finances/subledgers/adv_1',
      pathParameters: { id: 'adv_1' },
      user: managerUser()
    })
  );
  assert.equal(delAdvRes.statusCode, 200);
  const del2After = env.tables.get(TEST_TABLES.subledgers)?.get('del_2');
  assert.equal(del2After?.paymentOrigin, 'TRANSACTIONS');
  assert.equal(del2After?.linkedAdvanceId, '');
  assert.equal(del2After?.linkedAdvanceAmount, 0);

  // Closed-year guard: sync helpers skip closed years
  const ddb = new DynamoDB();
  env.tables.get(TEST_TABLES.subledgers)?.set('adv_closed', {
    id: 'adv_closed',
    year: 2025,
    subledgerType: 'advances',
    advanceNumber: '01/2025',
    payoutGrossAmount: 100,
    usedGrossAmount: 0,
    currency: 'PLN',
    isSettled: false
  });
  env.tables.get(TEST_TABLES.subledgers)?.set('del_closed', {
    id: 'del_closed',
    year: 2025,
    subledgerType: 'delegations',
    sequenceNumber: '01/05/2025',
    costsAmount: 100,
    diemAmount: 0,
    totalSettledAmount: 100,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_closed'
  });
  const closedConfig = { isYearClosed: (yr: number) => yr === 2025 };
  await syncDelegationToAdvances(
    ddb,
    SYNC_TABLES,
    null,
    new DelegationRecord(env.tables.get(TEST_TABLES.subledgers)?.get('del_closed')),
    closedConfig
  );
  assert.equal(env.tables.get(TEST_TABLES.subledgers)?.get('adv_closed')?.usedGrossAmount, 0);

  await unlinkDeletedAdvanceFromDelegations(
    ddb,
    SYNC_TABLES,
    new AdvanceRecord(env.tables.get(TEST_TABLES.subledgers)?.get('adv_closed')),
    closedConfig
  );
  assert.equal(env.tables.get(TEST_TABLES.subledgers)?.get('del_closed')?.linkedAdvanceId, 'adv_closed');
});
