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
import {
  AdvanceRecord,
  canUserSubmitAdvanceSettlement,
  isAdvanceOwnedByUser
} from '../src/models/subledgers.model';
import {
  extractRecordAttachmentItems,
  getUserUploadOwnerTag,
  subledgerContainsS3Key
} from '../src/services/attachmentCleanup';
import { applyDocsSummaryToAdvance } from '../src/services/financesSync';
import { DocumentRecord } from '../src/models/accounting-document.model';

function seedAdvanceFixture(env: MockAwsEnvironment) {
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
      id: 'adv_open_1',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '04/2026',
      recipientName: 'Owner User',
      recipientUserId: 'owner-1',
      recipientEmail: 'owner1@esn.pl',
      payoutGrossAmount: 800,
      usedGrossAmount: 0,
      currency: 'PLN',
      payoutDate: '2026-12-10',
      isSettled: false,
      notes: 'Internal finance note'
    },
    {
      id: 'adv_settled_1',
      year: 2026,
      subledgerType: 'advances',
      advanceNumber: '02/2026',
      recipientName: 'Owner User',
      recipientUserId: 'owner-1',
      recipientEmail: 'owner1@esn.pl',
      payoutGrossAmount: 350,
      usedGrossAmount: 350,
      currency: 'PLN',
      payoutDate: '2026-11-01',
      isSettled: true
    }
  ]);
}

function ownerUser(id = 'owner-1', email = 'owner1@esn.pl') {
  return { userId: id, email, roles: [], permissions: [], isAdministrator: false, isManager: false, isAuditor: false, isGuest: false };
}

function managerUser() {
  return { userId: 'manager-1', email: 'mgr1@esn.pl', roles: ['MANAGER'], permissions: [], isAdministrator: false, isManager: true, isAuditor: false, isGuest: false };
}

test('model helpers: ownership, submit eligibility, and S3 key traversal', () => {
  assert.equal(isAdvanceOwnedByUser({ recipientUserId: 'OWNER-1' }, { userId: 'owner-1', isGuest: false }), true);
  assert.equal(isAdvanceOwnedByUser({ recipientEmail: 'a@b.pl' }, { userId: 'x', notificationEmail: 'A@B.PL', isGuest: false }), true);
  assert.equal(isAdvanceOwnedByUser({ recipientUserId: 'owner-1' }, { userId: 'owner-1', isGuest: true }), false);
  assert.equal(isAdvanceOwnedByUser({ recipientUserId: 'owner-1' }, { userId: 'other-1', isGuest: false }), false);

  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: false })), true);
  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: true })), false);
  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: false, settlementRequest: { status: 'REQUESTED' } })), true);
  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: false, settlementRequest: { status: 'DRAFT' } })), true);
  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: false, settlementRequest: { status: 'CHANGES_REQUESTED' } })), true);
  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: false, settlementRequest: { status: 'SUBMITTED' } })), false);
  assert.equal(canUserSubmitAdvanceSettlement(new AdvanceRecord({ isSettled: false, settlementRequest: { status: 'ACCEPTED' } })), false);

  const sample = {
    settlementRequest: {
      submission: {
        items: [{ attachments: [{ s3Key: 'documents/dev/abc/invoice.pdf' }] }],
        returnConfirmationAttachments: [{ s3Key: 'documents/dev/abc/return.pdf' }]
      }
    }
  };
  assert.equal(subledgerContainsS3Key(sample, 'documents/dev/abc/invoice.pdf'), true);
  assert.equal(subledgerContainsS3Key(sample, 'documents/dev/abc/return.pdf'), true);
  assert.equal(subledgerContainsS3Key(sample, 'documents/dev/abc/other.pdf'), false);
});

test('self-service flow: list own advances, strip internal notes, block other users & guests', async () => {
  const env = createMockAwsEnvironment();
  seedAdvanceFixture(env);
  try {
    const listRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({ method: 'GET', path: '/financial-subledgers/my_advances', pathParameters: { type: 'my_advances' }, user: ownerUser() })
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.length, 2);
    assert.equal(listRes.body[0].notes, undefined);

    const otherListRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({ method: 'GET', path: '/financial-subledgers/my_advances', pathParameters: { type: 'my_advances' }, user: ownerUser('other-1', 'other1@esn.pl') })
    );
    assert.equal(otherListRes.statusCode, 200);
    assert.equal(otherListRes.body.length, 0);

    const forbiddenGet = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/my_advances/adv_open_1',
        pathParameters: { type: 'my_advances', id: 'adv_open_1' },
        user: ownerUser('other-1', 'other1@esn.pl')
      })
    );
    assert.equal(forbiddenGet.statusCode, 403);

    const guestRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/my_advances',
        pathParameters: { type: 'my_advances' },
        user: { userId: 'owner-1', isGuest: true, roles: ['GUEST'], permissions: [] }
      })
    );
    assert.equal(guestRes.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('self-initiated submit, S3 key isolation, settled lock, finance actions, and PUT preservation', async () => {
  const env = createMockAwsEnvironment();
  seedAdvanceFixture(env);
  try {
    const ownerTag = getUserUploadOwnerTag('owner-1');
    const otherTag = getUserUploadOwnerTag('other-1');
    const ownKey = `documents/dev/u_${ownerTag}/receipt.pdf`;
    const otherKey = `documents/dev/u_${otherTag}/secret.pdf`;

    // Reject foreign S3 key
    const badKeyRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/my_advances_settlement',
        pathParameters: { type: 'my_advances_settlement' },
        user: ownerUser(),
        body: {
          advanceId: 'adv_open_1',
          mode: 'SUBMITTED',
          explanation: 'Test',
          items: [{ description: 'Item', amount: 100, currency: 'PLN', attachments: [{ fileName: 'x.pdf', s3Key: otherKey }] }]
        }
      })
    );
    assert.equal(badKeyRes.statusCode, 403);

    // Reject submitting against an already settled advance
    const settledRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/my_advances_settlement',
        pathParameters: { type: 'my_advances_settlement' },
        user: ownerUser(),
        body: {
          advanceId: 'adv_settled_1',
          mode: 'SUBMITTED',
          explanation: 'Trying anyway'
        }
      })
    );
    assert.equal(settledRes.statusCode, 409);

    // Save DRAFT without finance having sent an email first
    const draftRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/my_advances_settlement',
        pathParameters: { type: 'my_advances_settlement' },
        user: ownerUser(),
        body: {
          advanceId: 'adv_open_1',
          mode: 'DRAFT',
          explanation: 'Work in progress',
          items: [{ description: 'Catering', amount: 500, currency: 'PLN', attachments: [{ fileName: 'receipt.pdf', s3Key: ownKey }] }]
        }
      })
    );
    assert.equal(draftRes.statusCode, 200);
    assert.equal(draftRes.body.settlementRequest.status, 'DRAFT');

    // Submit settlement
    const submitRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/my_advances_settlement',
        pathParameters: { type: 'my_advances_settlement' },
        user: ownerUser(),
        body: {
          advanceId: 'adv_open_1',
          mode: 'SUBMITTED',
          explanation: 'Final explanation',
          items: [{ description: 'Catering', amount: 500, currency: 'PLN', attachments: [{ fileName: 'receipt.pdf', s3Key: ownKey }] }]
        }
      })
    );
    assert.equal(submitRes.statusCode, 200);
    assert.equal(submitRes.body.settlementRequest.status, 'SUBMITTED');

    // Ordinary finance PUT on advance MUST preserve settlementRequest
    const putRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: managerUser(),
        body: {
          id: 'adv_open_1',
          year: 2026,
          subledgerType: 'advances',
          advanceNumber: '04/2026',
          recipientName: 'Owner User',
          recipientUserId: 'owner-1',
          recipientEmail: 'owner1@esn.pl',
          payoutGrossAmount: 800,
          currency: 'PLN',
          payoutDate: '2026-12-10',
          isSettled: false,
          notes: 'Updated internal note'
        }
      })
    );
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.body.settlementRequest.status, 'SUBMITTED');

    // Finance requests changes -> user can resubmit -> finance accepts
    const changesRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/advance_settlement_action',
        pathParameters: { type: 'advance_settlement_action' },
        user: managerUser(),
        body: {
          advanceId: 'adv_open_1',
          action: 'REQUEST_CHANGES',
          reviewerComment: 'Please attach return confirmation'
        }
      })
    );
    assert.equal(changesRes.statusCode, 200);
    assert.equal(changesRes.body.settlementRequest.status, 'CHANGES_REQUESTED');

    const resubmitRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/my_advances_settlement',
        pathParameters: { type: 'my_advances_settlement' },
        user: ownerUser(),
        body: {
          advanceId: 'adv_open_1',
          mode: 'SUBMITTED',
          explanation: 'Updated explanation',
          items: [{ description: 'Catering', amount: 500, currency: 'PLN', attachments: [{ fileName: 'receipt.pdf', s3Key: ownKey }] }]
        }
      })
    );
    assert.equal(resubmitRes.statusCode, 200);
    assert.equal(resubmitRes.body.settlementRequest.status, 'SUBMITTED');

    const acceptRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/advance_settlement_action',
        pathParameters: { type: 'advance_settlement_action' },
        user: managerUser(),
        body: { advanceId: 'adv_open_1', action: 'ACCEPT' }
      })
    );
    assert.equal(acceptRes.statusCode, 200);
    assert.equal(acceptRes.body.settlementRequest.status, 'ACCEPTED');
    assert.equal(acceptRes.body.isSettled, false);

    // Return transfer title is persisted on REQUEST and returned in owner view
    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'adv_ret_1',
        year: 2026,
        subledgerType: 'advances',
        advanceNumber: '09/2026',
        recipientName: 'Owner User',
        recipientUserId: 'owner-1',
        recipientEmail: 'owner1@esn.pl',
        payoutGrossAmount: 500,
        usedGrossAmount: 200,
        currency: 'PLN',
        payoutDate: '2026-12-12',
        isSettled: false
      }
    ]);
    const reqWithTitle = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/advance_settlement_action',
        pathParameters: { type: 'advance_settlement_action' },
        user: managerUser(),
        body: {
          advanceId: 'adv_ret_1',
          action: 'REQUEST',
          recipientEmail: 'owner1@esn.pl',
          returnTransferTitle: 'Zwrot zaliczki 09/2026'
        }
      })
    );
    assert.equal(reqWithTitle.statusCode, 200);
    assert.equal(reqWithTitle.body.settlementRequest.returnTransferTitle, 'Zwrot zaliczki 09/2026');

    const ownerView = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers/my_advances/adv_ret_1',
        pathParameters: { type: 'my_advances', id: 'adv_ret_1' },
        user: ownerUser()
      })
    );
    assert.equal(ownerView.statusCode, 200);
    assert.equal(ownerView.body.settlementRequest.returnTransferTitle, 'Zwrot zaliczki 09/2026');
  } finally {
    env.restore();
  }
});

test('extractRecordAttachmentItems retains advanceAttachments and advance settlement submission attachments', () => {
  const reqItems = extractRecordAttachmentItems({
    advanceAttachments: [{ s3Key: 'documents/dev/adv-req-1.pdf' }]
  });
  assert.deepEqual(
    reqItems.map((i) => i.s3Key),
    ['documents/dev/adv-req-1.pdf']
  );

  const advItems = extractRecordAttachmentItems({
    subledgerType: 'advances',
    settlementRequest: {
      status: 'SUBMITTED',
      submission: {
        explanation: 'Settled',
        items: [
          {
            id: 'i1',
            description: 'Hotel',
            amount: 120,
            currency: 'PLN',
            attachments: [{ s3Key: 'documents/dev/item-1.pdf' }]
          }
        ],
        returnConfirmationAttachments: [{ s3Key: 'documents/dev/return-1.pdf' }]
      }
    }
  });
  assert.deepEqual(
    advItems.map((i) => i.s3Key),
    ['documents/dev/item-1.pdf', 'documents/dev/return-1.pdf']
  );
});

test('applyDocsSummaryToAdvance expresses EUR advance usedGrossAmount and remainingBalance in EUR', () => {
  const eurAdv = new AdvanceRecord({
    id: 'adv_eur_sync',
    year: 2026,
    advanceNumber: '02/2026',
    recipientName: 'Anna Nowak',
    payoutDate: '2026-12-01',
    payoutGrossAmount: 300,
    currency: 'EUR'
  });
  const docEur = new DocumentRecord({
    id: 'doc_eur',
    year: 2026,
    invoiceNumber: 'INV/1',
    issuedBy: 'EuroHotel',
    issuedOn: '2026-12-02',
    grossAmount: 200,
    netAmount: 200,
    currency: 'EUR',
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_eur_sync'
  });
  const docPln = new DocumentRecord({
    id: 'doc_pln',
    year: 2026,
    invoiceNumber: 'FV/2',
    issuedBy: 'PKP',
    issuedOn: '2026-12-03',
    grossAmount: 215,
    netAmount: 215,
    currency: 'PLN',
    exchangeRate: 4.3,
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_eur_sync'
  });

  const updated = applyDocsSummaryToAdvance(eurAdv, [docEur, docPln], 4.3, []);
  assert.equal(updated.usedGrossAmount, 250);
  assert.equal(updated.remainingBalance, 50);
  assert.equal(updated.operationType, 'RETURN');
});

test('closed-year guard and state machine rules on advance settlement endpoints', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedAdvanceFixture(env);
    // Mark 2025 as closed
    const cfgTable = env.tables.get(TEST_TABLES.configurations)!;
    const cfg = cfgTable.get('1');
    cfg.financesConfig = {
      ...(cfg.financesConfig || {}),
      closedYears: { '2025': { isClosed: true } }
    };
    cfgTable.set('1', cfg);

    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'adv_closed_2025',
        subledgerType: 'advances',
        year: 2025,
        advanceNumber: '01/2025',
        recipientName: 'Owner User',
        recipientUserId: 'owner-1',
        recipientEmail: 'owner1@esn.pl',
        payoutGrossAmount: 400,
        currency: 'PLN',
        payoutDate: '2025-11-10',
        isSettled: false
      },
      {
        id: 'adv_sm_2026',
        subledgerType: 'advances',
        year: 2026,
        advanceNumber: '12/2026',
        recipientName: 'Owner User',
        recipientUserId: 'owner-1',
        recipientEmail: 'owner1@esn.pl',
        payoutGrossAmount: 400,
        currency: 'PLN',
        payoutDate: '2026-12-10',
        isSettled: false,
        settlementRequest: { status: 'SUBMITTED' }
      }
    ]);

    const closedOwnerRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/my_advances_settlement',
        pathParameters: { type: 'my_advances_settlement' },
        user: ownerUser(),
        body: { advanceId: 'adv_closed_2025', mode: 'DRAFT', explanation: 'Late draft', items: [], returnConfirmationAttachments: [] }
      })
    );
    assert.equal(closedOwnerRes.statusCode, 403);

    const closedActionRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/advance_settlement_action',
        pathParameters: { type: 'advance_settlement_action' },
        user: managerUser(),
        body: { advanceId: 'adv_closed_2025', action: 'REQUEST', recipientEmail: 'owner1@esn.pl' }
      })
    );
    assert.equal(closedActionRes.statusCode, 403);

    // REQUEST must not overwrite SUBMITTED
    const overwriteSubmitted = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'POST',
        path: '/financial-subledgers/advance_settlement_action',
        pathParameters: { type: 'advance_settlement_action' },
        user: managerUser(),
        body: { advanceId: 'adv_sm_2026', action: 'REQUEST', recipientEmail: 'owner1@esn.pl' }
      })
    );
    assert.equal(overwriteSubmitted.statusCode, 409);
  } finally {
    env.restore();
  }
});
