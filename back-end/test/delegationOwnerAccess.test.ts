import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as subledgersHandler } from '../src/handlers/financialSubledgers';
import { handler as mediaHandler } from '../src/handlers/media';
import { isDelegationOwnedByUser } from '../src/models/subledgers.model';

function seedFixture(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      appTitlePL: 'ESN Poland Finances',
      appTitleEN: 'ESN Poland Finances'
    }
  ]);

  env.seedTable(TEST_TABLES.users, [
    { userId: 'owner-1', nickname: 'owner1', email: 'owner1@esn.pl', section: 'ESN SGH', country: 'Poland' },
    { userId: 'other-1', nickname: 'other1', email: 'other1@esn.pl', section: 'ESN SGH', country: 'Poland' },
    { userId: 'manager-1', nickname: 'mgr1', email: 'mgr1@esn.pl', section: 'ESN Poland', country: 'Poland' }
  ]);

  env.seedTable(TEST_TABLES.subledgers, [
    {
      id: 'del_owner_old',
      year: 2026,
      subledgerType: 'delegations',
      sequenceNumber: '01/11/2026',
      recipientName: 'Owner User',
      recipientUserId: 'owner-1',
      recipientEmail: 'owner1@esn.pl',
      sourceRequestId: 'REQ-10',
      iban: '61109010140000071219812874',
      expensesBudgetCode: 'TRV-1',
      diemsBudgetCode: 'DIEMS-1',
      costsAmount: 100,
      diemAmount: 50,
      totalSettledAmount: 150,
      receivedDate: '2026-11-01',
      settledDate: '2026-11-05',
      notes: 'Secret accounting note',
      payoutTxId: 'tx_secret',
      delegationFormAttachment: {
        fileId: 'f1',
        fileName: 'delegacja.pdf',
        s3Key: 'documents/dev/del_owner_old/delegacja.pdf',
        contentType: 'application/pdf'
      },
      paymentOrigin: 'ADVANCE',
      linkedAdvanceId: 'adv_owned',
      linkedAdvanceAmount: 100,
      linkedAdvanceSummary: {
        id: 'adv_owned',
        advanceNumber: '01/2026',
        recipientName: 'Owner User',
        year: 2026,
        currency: 'PLN'
      },
      ticketAttachments: [
        {
          fileId: 'f2',
          fileName: 'bilet.pdf',
          s3Key: 'documents/dev/del_owner_old/bilet.pdf',
          contentType: 'application/pdf'
        }
      ]
    },
    {
      id: 'del_owner_new',
      year: 2026,
      subledgerType: 'delegations',
      sequenceNumber: '02/12/2026',
      recipientName: 'Owner User',
      recipientEmail: 'OWNER1@ESN.PL',
      costsAmount: 200,
      diemAmount: 100,
      totalSettledAmount: 300,
      receivedDate: '2026-12-01',
      settledDate: '2026-12-10',
      paymentOrigin: 'ADVANCE',
      linkedAdvanceId: 'adv_foreign',
      linkedAdvanceAmount: 300,
      linkedAdvanceSummary: {
        id: 'adv_foreign',
        advanceNumber: '05/2026',
        recipientName: 'Other User',
        year: 2026,
        currency: 'PLN'
      }
    },
    {
      id: 'adv_owned',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '01/2026',
      recipientName: 'Owner User',
      recipientUserId: 'owner-1',
      recipientEmail: 'owner1@esn.pl'
    },
    {
      id: 'adv_foreign',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '05/2026',
      recipientName: 'Other User',
      recipientUserId: 'other-1',
      recipientEmail: 'other1@esn.pl'
    },
    {
      id: 'del_owner_stale_tx',
      year: 2026,
      subledgerType: 'delegations',
      sequenceNumber: '04/12/2026',
      recipientName: 'Owner User',
      recipientUserId: 'owner-1',
      costsAmount: 40,
      diemAmount: 0,
      totalSettledAmount: 40,
      receivedDate: '2026-11-01',
      settledDate: '2026-11-02',
      paymentOrigin: 'TRANSACTIONS',
      linkedAdvanceId: 'adv_owned',
      linkedAdvanceSummary: {
        id: 'adv_owned',
        advanceNumber: '01/2026',
        year: 2026,
        currency: 'PLN'
      }
    },
    {
      id: 'del_other',
      year: 2026,
      subledgerType: 'delegations',
      sequenceNumber: '03/12/2026',
      recipientName: 'Other User',
      recipientUserId: 'other-1',
      recipientEmail: 'other1@esn.pl',
      costsAmount: 50,
      diemAmount: 0,
      totalSettledAmount: 50,
      receivedDate: '2026-12-02',
      settledDate: '2026-12-04',
      delegationFormAttachment: {
        fileId: 'f3',
        fileName: 'other.pdf',
        s3Key: 'documents/dev/del_other/other.pdf',
        contentType: 'application/pdf'
      }
    }
  ]);
}

function ownerUser() {
  return { userId: 'owner-1', email: 'owner1@esn.pl', roles: [], permissions: [], isAdministrator: false, isManager: false, isAuditor: false, isGuest: false };
}

function otherUser() {
  return { userId: 'other-1', email: 'other1@esn.pl', roles: [], permissions: [], isAdministrator: false, isManager: false, isAuditor: false, isGuest: false };
}

function guestUser() {
  return { userId: 'guest-1', email: 'owner1@esn.pl', roles: ['GUEST'], permissions: [], isAdministrator: false, isManager: false, isAuditor: false, isGuest: true };
}

function managerUser() {
  return { userId: 'manager-1', email: 'mgr1@esn.pl', roles: ['MANAGER'], permissions: [], isAdministrator: false, isManager: true, isAuditor: false, isGuest: false };
}

test('isDelegationOwnedByUser matches userId and email and rejects guests/others', () => {
  assert.equal(isDelegationOwnedByUser({ recipientUserId: 'OWNER-1' }, ownerUser()), true);
  assert.equal(isDelegationOwnedByUser({ recipientEmail: 'OWNER1@ESN.PL' }, ownerUser()), true);
  assert.equal(isDelegationOwnedByUser({ recipientEmail: 'owner1@esn.pl' }, guestUser()), false);
  assert.equal(isDelegationOwnedByUser({ recipientUserId: 'owner-1' }, otherUser()), false);
});

test('GET my_delegations returns only owned sanitized delegations sorted newest-first and blocks guests', async () => {
  const env = createMockAwsEnvironment();
  seedFixture(env);

  const res = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'GET',
      path: '/financial-subledgers/my_delegations',
      pathParameters: { type: 'my_delegations' },
      user: ownerUser()
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 3);
  assert.equal(res.body[0].id, 'del_owner_new');
  // Foreign advance link: hides foreign advance ID and recipientName, keeps safe display number
  assert.equal(res.body[0].linkedAdvanceId, undefined);
  assert.equal(res.body[0].linkedAdvanceSummary?.id, undefined);
  assert.equal(res.body[0].linkedAdvanceSummary?.recipientName, undefined);
  assert.equal(res.body[0].linkedAdvanceSummary?.advanceNumber, '05/2026');
  assert.equal(res.body[1].id, 'del_owner_old');
  assert.equal(res.body[1].linkedAdvanceId, 'adv_owned');
  assert.equal(res.body[1].linkedAdvanceSummary?.id, 'adv_owned');
  assert.equal(res.body[1].linkedAdvanceSummary?.advanceNumber, '01/2026');
  assert.equal(res.body[1].sourceRequestId, 'REQ-10');
  assert.equal(res.body[2].id, 'del_owner_stale_tx');
  // Stale linkedAdvance* omitted when paymentOrigin is not ADVANCE
  assert.equal(res.body[2].linkedAdvanceId, undefined);
  assert.equal(res.body[2].linkedAdvanceSummary, undefined);
  assert.equal(res.body[1].notes, undefined);
  assert.equal(res.body[1].iban, undefined);
  assert.equal(res.body[1].payoutTxId, undefined);
  assert.equal(res.body[1].expensesBudgetCode, undefined);
  assert.equal(res.body[1].delegationFormAttachment?.fileName, 'delegacja.pdf');
  assert.equal(res.body[1].ticketAttachments?.length, 1);

  const guestRes = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'GET',
      path: '/financial-subledgers/my_delegations',
      pathParameters: { type: 'my_delegations' },
      user: guestUser()
    })
  );
  assert.equal(guestRes.statusCode, 403);
});

test('PUT delegation persists sourceRequestId, recipientUserId, and recipientEmail', async () => {
  const env = createMockAwsEnvironment();
  seedFixture(env);

  const res = await invokeHttpHandler(
    subledgersHandler,
    makeV2Event({
      method: 'PUT',
      path: '/financial-subledgers/del_linked',
      pathParameters: { id: 'del_linked' },
      user: managerUser(),
      body: {
        id: 'del_linked',
        year: 2026,
        subledgerType: 'delegations',
        sequenceNumber: '09/12/2026',
        recipientName: 'Owner User',
        recipientUserId: 'owner-1',
        recipientEmail: 'OWNER1@ESN.PL',
        sourceRequestId: '25/2026',
        expensesBudgetCode: 'TRV-1',
        costsAmount: 120,
        diemAmount: 30
      }
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.sourceRequestId, '25/2026');
  assert.equal(res.body?.recipientUserId, 'owner-1');
  assert.equal(res.body?.recipientEmail, 'owner1@esn.pl');
});

test('GET /media allows delegation owner to download attached files and denies foreign users/guests', async () => {
  const env = createMockAwsEnvironment();
  seedFixture(env);

  const allowed = await invokeHttpHandler(
    mediaHandler,
    makeV2Event({
      method: 'GET',
      path: '/media',
      queryStringParameters: {
        s3Key: 'documents/dev/del_owner_old/delegacja.pdf',
        contextType: 'subledger',
        contextId: 'del_owner_old'
      },
      user: ownerUser()
    })
  );
  assert.equal(allowed.statusCode, 200);

  const allowedTicket = await invokeHttpHandler(
    mediaHandler,
    makeV2Event({
      method: 'GET',
      path: '/media',
      queryStringParameters: {
        s3Key: 'documents/dev/del_owner_old/bilet.pdf',
        contextType: 'subledger',
        contextId: 'del_owner_old'
      },
      user: ownerUser()
    })
  );
  assert.equal(allowedTicket.statusCode, 200);

  const forbiddenForeign = await invokeHttpHandler(
    mediaHandler,
    makeV2Event({
      method: 'GET',
      path: '/media',
      queryStringParameters: {
        s3Key: 'documents/dev/del_other/other.pdf',
        contextType: 'subledger',
        contextId: 'del_other'
      },
      user: ownerUser()
    })
  );
  assert.equal(forbiddenForeign.statusCode, 403);

  const forbiddenGuest = await invokeHttpHandler(
    mediaHandler,
    makeV2Event({
      method: 'GET',
      path: '/media',
      queryStringParameters: {
        s3Key: 'documents/dev/del_owner_old/delegacja.pdf',
        contextType: 'subledger',
        contextId: 'del_owner_old'
      },
      user: guestUser()
    })
  );
  assert.equal(forbiddenGuest.statusCode, 403);
});

test('GET /financial-subledgers/my_delegations/{id} returns linkedAdvanceId for own advance and omits it for foreign advance', async () => {
  const env = createMockAwsEnvironment();
  seedFixture(env);
  try {
    const ownAdvDel = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/my_delegations/del_owner_old',
        pathParameters: { type: 'my_delegations', id: 'del_owner_old' },
        user: ownerUser()
      })
    );
    assert.equal(ownAdvDel.statusCode, 200);
    assert.equal(ownAdvDel.body.linkedAdvanceId, 'adv_owned');
    assert.equal(ownAdvDel.body.linkedAdvanceSummary?.id, 'adv_owned');
    assert.equal(ownAdvDel.body.linkedAdvanceSummary?.advanceNumber, '01/2026');

    const foreignAdvDel = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/my_delegations/del_owner_new',
        pathParameters: { type: 'my_delegations', id: 'del_owner_new' },
        user: ownerUser()
      })
    );
    assert.equal(foreignAdvDel.statusCode, 200);
    assert.equal(foreignAdvDel.body.linkedAdvanceId, undefined);
    assert.equal(foreignAdvDel.body.linkedAdvanceSummary?.id, undefined);
    assert.equal(foreignAdvDel.body.linkedAdvanceSummary?.recipientName, undefined);
    assert.equal(foreignAdvDel.body.linkedAdvanceSummary?.advanceNumber, '05/2026');
  } finally {
    env.restore();
  }
});
