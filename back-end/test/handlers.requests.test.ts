import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as requestsHandler } from '../src/handlers/requests';
import { handler as mediaHandler } from '../src/handlers/media';
import { AppPermission } from '../src/models/configurations.model';
import { FinancialRequest } from '../src/models/financial-request.model';
import { getUserUploadOwnerTag, requestContainsS3Key } from '../src/services/attachmentCleanup';

function seedRequestsFixture(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      customRoles: [
        {
          id: 'role_req_manage',
          name: 'Requests Manager',
          userIds: ['req-manager'],
          permissions: [AppPermission.REQUESTS.MANAGE, AppPermission.REQUESTS.VIEW_ALL]
        },
        {
          id: 'role_req_payout',
          name: 'Payout Officer',
          userIds: ['payout-user'],
          permissions: [AppPermission.REQUESTS.PAYOUTS, AppPermission.REQUESTS.VIEW_ALL]
        }
      ],
      guestAccessEnabled: true,
      guestInvitations: [
        {
          id: 'inv-guest-1',
          guestName: 'Guest User',
          guestEmail: 'guest@example.com',
          purpose: 'Speaker',
          status: 'ACTIVE',
          isMultiUse: true,
          maxAmount: 600,
          allowedRequestTypes: ['INVOICE_REIMBURSEMENT', 'INVOICE_TO_PAY'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          tokenHash: 'hash'
        }
      ]
    }
  ]);

  env.seedTable(TEST_TABLES.users, [
    { userId: 'applicant-1', nickname: 'app1', email: 'app1@esn.pl', section: 'ESN SGH', sectionCode: 'PL-WAW-SGH', country: 'Poland' },
    { userId: 'req-manager', nickname: 'reqmgr', email: 'reqmgr@esn.pl', section: 'ESN SGH', sectionCode: 'PL-WAW-SGH', country: 'Poland' },
    { userId: 'payout-user', nickname: 'payout1', email: 'payout1@esn.pl', section: 'ESN SGH', sectionCode: 'PL-WAW-SGH', country: 'Poland' },
    { userId: 'admin-1', nickname: 'admin1', email: 'admin1@esn.pl', section: 'ESN SGH', sectionCode: 'PL-WAW-SGH', country: 'Poland' },
    { userId: 'guest_inv1', isGuest: true, guestInvitationId: 'inv-guest-1', guestMaxAmount: 600, email: 'guest@example.com', roles: ['GUEST'] }
  ]);
}

test('POST / PATCH /requests preserves proofOfPaymentAttachment* ([NEW-09]), strips payoutPaidOn, and validates S3 key ownership', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    const appTag = getUserUploadOwnerTag('applicant-1');
    const otherTag = getUserUploadOwnerTag('other-user');

    // 1. [NEW-09] Applicant POST /requests with INVOICE_REIMBURSEMENT preserves proofOfPaymentAttachment(s) while stripping payoutPaidOn
    const createRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'applicant-1', email: 'app1@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          title: 'Hotel Reimbursement',
          currency: 'PLN',
          status: 'DRAFT',
          documents: [
            {
              id: 'doc-1',
              grossAmount: 250,
              currency: 'PLN',
              payoutPaidOn: '2026-06-01T00:00:00.000Z',
              attachment: { fileId: 'f1', fileName: 'inv.pdf', s3Key: `documents/dev/u_${appTag}/inv.pdf` },
              proofOfPaymentAttachment: { fileId: 'p1', fileName: 'proof1.pdf', s3Key: `documents/dev/u_${appTag}/proof1.pdf` },
              proofOfPaymentAttachments: [
                { fileId: 'p1', fileName: 'proof1.pdf', s3Key: `documents/dev/u_${appTag}/proof1.pdf` },
                { fileId: 'p2', fileName: 'proof2.pdf', s3Key: `documents/dev/u_${appTag}/proof2.pdf` }
              ]
            }
          ]
        }
      })
    );
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.body.documents[0].payoutPaidOn, undefined);
    assert.equal(createRes.body.documents[0].proofOfPaymentAttachment.s3Key, `documents/dev/u_${appTag}/proof1.pdf`);
    assert.equal(createRes.body.documents[0].proofOfPaymentAttachments.length, 2);

    // 2. [NEW-09] Applicant PATCH /requests/{id} also preserves proofOfPaymentAttachment* while stripping payoutPaidOn
    const patchRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${createRes.body.requestId}`,
        pathParameters: { id: createRes.body.requestId },
        user: { userId: 'applicant-1', email: 'app1@esn.pl' },
        body: {
          documents: [
            {
              id: 'doc-1',
              grossAmount: 250,
              currency: 'PLN',
              payoutPaidOn: '2026-06-02T00:00:00.000Z',
              attachment: { fileId: 'f1', fileName: 'inv.pdf', s3Key: `documents/dev/u_${appTag}/inv.pdf` },
              proofOfPaymentAttachment: { fileId: 'p1', fileName: 'proof1.pdf', s3Key: `documents/dev/u_${appTag}/proof1.pdf` },
              proofOfPaymentAttachments: [
                { fileId: 'p1', fileName: 'proof1.pdf', s3Key: `documents/dev/u_${appTag}/proof1.pdf` }
              ]
            }
          ]
        }
      })
    );
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.body.documents[0].payoutPaidOn, undefined);
    assert.equal(patchRes.body.documents[0].proofOfPaymentAttachment.s3Key, `documents/dev/u_${appTag}/proof1.pdf`);
    assert.equal(patchRes.body.documents[0].proofOfPaymentAttachments.length, 1);

    // 3. Rejects foreign upload S3 key on applicant POST
    const foreignKeyRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'applicant-1', email: 'app1@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          title: 'Stolen Key',
          currency: 'PLN',
          status: 'DRAFT',
          documents: [
            {
              id: 'doc-2',
              grossAmount: 100,
              currency: 'PLN',
              proofOfPaymentAttachment: { fileId: 'p9', fileName: 'stolen.pdf', s3Key: `documents/dev/u_${otherTag}/stolen.pdf` }
            }
          ]
        }
      })
    );
    assert.equal(foreignKeyRes.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('PATCH /requests enforces SEC-02 state-machine, A2 self-approval/self-payout, [NEW-18] foreign DRAFT protection, and DELETE DRAFT only', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);

    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: 'draft_app_1',
        year: 2026,
        userId: 'applicant-1',
        userEmail: 'app1@esn.pl',
        requestType: 'INVOICE_TO_PAY',
        title: 'Foreign Draft',
        currency: 'PLN',
        status: 'DRAFT',
        documents: [{ id: 'd1', grossAmount: 100, currency: 'PLN' }]
      },
      {
        requestId: 'draft_payout_own',
        year: 2026,
        userId: 'payout-user',
        userEmail: 'payout1@esn.pl',
        requestType: 'INVOICE_TO_PAY',
        title: 'Payout Own Draft',
        currency: 'PLN',
        status: 'DRAFT',
        documents: [{ id: 'd1', grossAmount: 100, currency: 'PLN' }]
      },
      {
        requestId: '1/2026',
        year: 2026,
        sequenceNumber: 1,
        userId: 'applicant-1',
        userEmail: 'app1@esn.pl',
        requestType: 'INVOICE_TO_PAY',
        title: 'Submitted Request',
        currency: 'PLN',
        status: 'SUBMITTED',
        documents: [{ id: 'd1', grossAmount: 100, currency: 'PLN' }]
      },
      {
        requestId: '2/2026',
        year: 2026,
        sequenceNumber: 2,
        userId: 'req-manager',
        userEmail: 'reqmgr@esn.pl',
        requestType: 'INVOICE_TO_PAY',
        title: 'Manager Own Submitted',
        currency: 'PLN',
        status: 'SUBMITTED',
        documents: [{ id: 'd1', grossAmount: 100, currency: 'PLN' }]
      }
    ]);

    const reqMgrUser = {
      userId: 'req-manager',
      email: 'reqmgr@esn.pl',
      permissions: [AppPermission.REQUESTS.MANAGE, AppPermission.REQUESTS.VIEW_ALL]
    };
    const payoutUser = {
      userId: 'payout-user',
      email: 'payout1@esn.pl',
      permissions: [AppPermission.REQUESTS.PAYOUTS, AppPermission.REQUESTS.VIEW_ALL]
    };
    const adminUser = {
      userId: 'admin-1',
      email: 'admin1@esn.pl',
      isAdministrator: true
    };

    // 1. [NEW-18] Non-admin REQUESTS.MANAGE cannot GET or PATCH another user's DRAFT
    const getForeignDraft = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests/draft_app_1',
        pathParameters: { id: 'draft_app_1' },
        user: reqMgrUser
      })
    );
    assert.equal(getForeignDraft.statusCode, 403);

    const patchForeignDraft = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/draft_app_1',
        pathParameters: { id: 'draft_app_1' },
        user: reqMgrUser,
        body: { title: 'Tampered' }
      })
    );
    assert.equal(patchForeignDraft.statusCode, 403);

    // Admin CAN read foreign DRAFT
    const adminGetDraft = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests/draft_app_1',
        pathParameters: { id: 'draft_app_1' },
        user: adminUser
      })
    );
    assert.equal(adminGetDraft.statusCode, 200);

    // 2. [SEC-02] Payout-only user cannot mutate SUBMITTED -> APPROVED or own DRAFT -> PAID
    const payoutOnSubmitted = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/1/2026',
        pathParameters: { id: '1/2026' },
        user: payoutUser,
        body: { status: 'APPROVED' }
      })
    );
    assert.equal(payoutOnSubmitted.statusCode, 403);

    const payoutSelfDraftPaid = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/draft_payout_own',
        pathParameters: { id: 'draft_payout_own' },
        user: payoutUser,
        body: { status: 'PAID' }
      })
    );
    assert.equal(payoutSelfDraftPaid.statusCode, 403);

    // 3. [A2] REQUESTS.MANAGE can approve & pay own request (self-approval / self-payout allowed)
    const selfApprove = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/2/2026',
        pathParameters: { id: '2/2026' },
        user: reqMgrUser,
        body: { status: 'APPROVED' }
      })
    );
    assert.equal(selfApprove.statusCode, 200);
    assert.equal(selfApprove.body.status, 'APPROVED');

    // Payout officer can transition APPROVED -> PAID
    const payoutApproved = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/2/2026',
        pathParameters: { id: '2/2026' },
        user: payoutUser,
        body: { status: 'PAID' }
      })
    );
    assert.equal(payoutApproved.statusCode, 200);
    assert.equal(payoutApproved.body.status, 'PAID');

    // 4. DELETE /requests/{id}: DRAFT only & owner/admin only
    const delNonOwner = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/requests/draft_app_1',
        pathParameters: { id: 'draft_app_1' },
        user: reqMgrUser
      })
    );
    assert.equal(delNonOwner.statusCode, 403);

    const delSubmitted = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/requests/1/2026',
        pathParameters: { id: '1/2026' },
        user: { userId: 'applicant-1', email: 'app1@esn.pl' }
      })
    );
    assert.equal(delSubmitted.statusCode, 403);

    const delOwnDraft = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/requests/draft_app_1',
        pathParameters: { id: 'draft_app_1' },
        user: { userId: 'applicant-1', email: 'app1@esn.pl' }
      })
    );
    assert.equal(delOwnDraft.statusCode, 200);
    assert.equal(env.getItem(TEST_TABLES.requests, 'draft_app_1'), null);
  } finally {
    env.restore();
  }
});

test('POST /requests enforces mixed-currency (PLN + EUR) guest limit regardless of spoofed body.currency ([NEW-04])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    env.hooks.onAxiosGet = async (url: string) => {
      if (url.includes('nbp.pl')) {
        return { data: { rates: [{ effectiveDate: '2026-06-01', mid: 4.25 }] } };
      }
      return { data: [{ code: 'PL', name: 'Poland' }] };
    };

    // 1. Mixed currency: 1 PLN + 500 EUR with spoofed body.currency='PLN' (naive sum 501 <= 600, real PLN = 2126 > 600) -> 400
    const mixedBypass = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'guest_inv1', isGuest: true, guestInvitationId: 'inv-guest-1', guestMaxAmount: 600, email: 'guest@example.com' },
        body: {
          requestType: 'INVOICE_TO_PAY',
          title: 'Mixed Currency Bypass',
          currency: 'PLN',
          status: 'SUBMITTED',
          documents: [
            { id: 'd1', grossAmount: 1, currency: 'PLN' },
            { id: 'd2', grossAmount: 500, currency: 'EUR' }
          ]
        }
      })
    );
    assert.equal(mixedBypass.statusCode, 400);
    assert.ok(mixedBypass.body.message.includes('exceeds guest limit of 600 PLN'));

    // 2. Foreign document currency without originalCurrency/exchangeRate is rejected (400)
    const badCurrency = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'guest_inv1', isGuest: true, guestInvitationId: 'inv-guest-1', guestMaxAmount: 600, email: 'guest@example.com' },
        body: {
          requestType: 'INVOICE_TO_PAY',
          title: 'Bad Currency',
          currency: 'PLN',
          status: 'DRAFT',
          documents: [{ id: 'd1', grossAmount: 50, currency: 'USD' }]
        }
      })
    );
    assert.equal(badCurrency.statusCode, 400);

    // 3. Within limit (100 PLN + 100 EUR = 525 PLN <= 600 PLN) succeeds!
    const withinLimit = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'guest_inv1', isGuest: true, guestInvitationId: 'inv-guest-1', guestMaxAmount: 600, email: 'guest@example.com' },
        body: {
          requestType: 'INVOICE_TO_PAY',
          title: 'Valid Mixed Request',
          currency: 'PLN',
          status: 'SUBMITTED',
          documents: [
            { id: 'd1', grossAmount: 100, currency: 'PLN' },
            { id: 'd2', grossAmount: 100, currency: 'EUR' }
          ]
        }
      })
    );
    assert.equal(withinLimit.statusCode, 200);
  } finally {
    env.restore();
  }
});

test('[REG-05 / REM-04 / REM-10] Legacy receipts/ preserved on PATCH, PAYOUTS cannot attach foreign s3Key, USED guest blocked on DRAFT, and FX gross validated', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    const foreignTag = getUserUploadOwnerTag('someone-else');
    const payoutTag = getUserUploadOwnerTag('payout-user');
    const legacyReceiptKey = 'receipts/dev/legacy_receipt_2024.pdf';
    const foreignKey = `documents/dev/u_${foreignTag}/secret_draft.pdf`;
    const ownPayoutKey = `documents/dev/u_${payoutTag}/confirmation.pdf`;

    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: '50/2026',
        year: 2026,
        sequenceNumber: 50,
        requestType: 'INVOICE_REIMBURSEMENT',
        status: 'APPROVED',
        userId: 'requester-1',
        userEmail: 'req@esn.pl',
        title: 'Legacy Receipt Request',
        currency: 'PLN',
        documents: [
          {
            id: 'doc-legacy',
            grossAmount: 100,
            currency: 'PLN',
            attachment: { fileId: 'f1', fileName: 'old.pdf', s3Key: legacyReceiptKey }
          }
        ]
      }
    ]);

    // 1. [REM-04] Non-admin/non-manager PAYOUTS user cannot attach foreign S3 key (403)
    const payoutActor = {
      userId: 'payout-user',
      email: 'payout1@esn.pl',
      permissions: [AppPermission.REQUESTS.PAYOUTS, AppPermission.REQUESTS.VIEW_ALL]
    };
    const foreignAttach = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/50%2F2026',
        pathParameters: { id: '50/2026' },
        user: payoutActor,
        body: {
          status: 'PAID',
          paymentConfirmationAttachment: { fileId: 'f-evil', fileName: 'evil.pdf', s3Key: foreignKey }
        }
      })
    );
    assert.equal(foreignAttach.statusCode, 403);
    assert.ok(String(foreignAttach.body.message || '').includes('does not belong'));

    // 2. [REG-05] PATCH preserving existing legacy receipts/ key + own uploaded payout confirmation succeeds (200)
    const legacyPatchOk = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/50%2F2026',
        pathParameters: { id: '50/2026' },
        user: payoutActor,
        body: {
          status: 'PAID',
          documents: [
            {
              id: 'doc-legacy',
              grossAmount: 100,
              currency: 'PLN',
              attachment: { fileId: 'f1', fileName: 'old.pdf', s3Key: legacyReceiptKey },
              payoutPaidOn: '2026-06-10'
            }
          ],
          paymentConfirmationAttachment: { fileId: 'f-ok', fileName: 'conf.pdf', s3Key: ownPayoutKey }
        }
      })
    );
    assert.equal(legacyPatchOk.statusCode, 200);

    // 3. [REM-10.2] Single-use USED guest cannot create a new DRAFT
    const cfg = env.getItem(TEST_TABLES.configurations, '1');
    cfg.guestInvitations = [
      {
        id: 'inv-used-single',
        guestName: 'Used Guest',
        guestEmail: 'used@example.com',
        status: 'USED',
        isMultiUse: false,
        expiresAt: '2099-01-01T00:00:00.000Z'
      }
    ];
    env.seedTable(TEST_TABLES.configurations, [cfg]);

    const usedGuestDraft = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'guest_used', isGuest: true, guestInvitationId: 'inv-used-single', email: 'used@example.com' },
        body: {
          requestType: 'INVOICE_TO_PAY',
          title: 'Sneaky Draft',
          currency: 'PLN',
          status: 'DRAFT',
          documents: [{ id: 'd1', grossAmount: 10, currency: 'PLN' }]
        }
      })
    );
    assert.equal(usedGuestDraft.statusCode, 400);

    // 4. [REM-10.3] Foreign currency INVOICE_REIMBURSEMENT rejects mismatched grossAmount vs originalAmount * exchangeRate
    const fxMismatch = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'requester-1', email: 'req@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          title: 'Forged FX Amount',
          currency: 'PLN',
          status: 'DRAFT',
          documents: [
            {
              id: 'd-fx',
              currency: 'USD',
              originalCurrency: 'USD',
              originalAmount: 1000,
              exchangeRate: 4.0,
              grossAmount: 10
            }
          ]
        }
      })
    );
    assert.equal(fxMismatch.statusCode, 400);
  } finally {
    env.restore();
  }
});

test('POST / PATCH /requests enforces preset visibility rules for newly chosen preset IDs', async () => {
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-06-01T10:00:00.000Z',
        guestAccessEnabled: true,
        requestsConfig: {
          maxDocumentsPerRequest: 30,
          maxFinancialAmount: 10000000,
          positionPresets: [
            {
              id: 'pos-public',
              label: { pl: 'Członek', en: 'Member' },
              enabled: true,
              visibility: 'PUBLIC'
            }
          ],
          sourceOfFundingPresets: [
            {
              id: 'fund-restricted',
              label: { pl: 'Fundusz ZK', en: 'NB Fund' },
              enabled: true,
              visibility: 'RESTRICTED',
              rolePatterns: ['PL:country-treasurer'],
              usernames: []
            }
          ]
        },
        guestInvitations: [
          {
            id: 'inv-locked',
            guestName: 'Locked Guest',
            guestEmail: 'locked@example.com',
            purpose: 'Event',
            defaultSourceOfFunding: 'Fundusz ZK',
            defaultSourceOfFundingPresetId: 'fund-restricted',
            allowedRequestTypes: ['INVOICE_REIMBURSEMENT'],
            status: 'ACTIVE',
            isMultiUse: true,
            createdAt: '2026-06-01T10:00:00.000Z',
            expiresAt: '2099-01-01T00:00:00.000Z',
            createdBy: 'admin-1'
          }
        ]
      }
    ]);
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'regular-user',
        email: 'regular@esn.pl',
        firstName: 'Regular',
        lastName: 'User',
        roles: ['section-active_member'],
        extendedRoles: ['PL-WAR-SGH:section-active_member']
      },
      {
        userId: 'guest-locked',
        email: 'locked@example.com',
        firstName: 'Locked',
        lastName: 'Guest',
        isGuest: true,
        guestInvitationId: 'inv-locked',
        guestDefaultSourceOfFunding: 'Fundusz ZK',
        guestDefaultSourceOfFundingPresetId: 'fund-restricted',
        guestAllowedRequestTypes: ['INVOICE_REIMBURSEMENT'],
        roles: ['GUEST']
      }
    ]);

    // Regular user trying to spoof RESTRICTED funding preset ID gets 403
    const spoofed = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'regular-user', email: 'regular@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Członek',
          positionPresetId: 'pos-public',
          sourceOfFunding: 'Fundusz ZK',
          sourceOfFundingPresetId: 'fund-restricted',
          documents: []
        }
      })
    );
    assert.equal(spoofed.statusCode, 403);
    assert.ok(String(spoofed.body.message || '').includes('sourceOfFunding preset'));

    // Guest with that exact locked preset ID on their invitation succeeds,
    // and spoofed sourceOfFunding / sourceOfFundingPresetId is overwritten with the locked invite value
    const guestAllowed = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: {
          userId: 'guest-locked',
          email: 'locked@example.com',
          isGuest: true,
          guestInvitationId: 'inv-locked',
          guestDefaultSourceOfFundingPresetId: 'fund-restricted'
        },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Trainer',
          sourceOfFunding: 'SPOOFED FUNDING',
          sourceOfFundingPresetId: 'pos-public',
          documents: []
        }
      })
    );
    assert.ok(guestAllowed.statusCode === 200 || guestAllowed.statusCode === 201);
    assert.equal(guestAllowed.body.sourceOfFunding, 'Fundusz ZK');
    assert.equal(guestAllowed.body.sourceOfFundingPresetId, 'fund-restricted');
  } finally {
    env.restore();
  }
});

test('ADVANCE_PAYMENT supports optional advanceAttachments with S3 ownership check, presigning, and cleanup protection', async () => {
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-06-01T10:00:00.000Z',
        administratorsIds: ['admin-1']
      }
    ]);
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'adv-user',
        email: 'adv@esn.pl',
        firstName: 'Advance',
        lastName: 'User',
        roles: ['section-active_member'],
        extendedRoles: ['PL-WAR-SGH:section-active_member']
      }
    ]);

    const ownerTag = getUserUploadOwnerTag('adv-user');
    const foreignTag = getUserUploadOwnerTag('other-user');
    const ownKey = `documents/dev/u_${ownerTag}/kosztorys.xlsx`;
    const foreignKey = `documents/dev/u_${foreignTag}/stolen.pdf`;

    // Reject foreign S3 key in advanceAttachments
    const rejected = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'adv-user', email: 'adv@esn.pl' },
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'DRAFT',
          requestedAmountPLN: 500,
          explanationAndBudget: 'Training materials',
          advanceAttachments: [
            {
              fileId: 'f-foreign',
              fileName: 'stolen.pdf',
              fileSize: 1234,
              contentType: 'application/pdf',
              s3Key: foreignKey
            }
          ]
        }
      })
    );
    assert.equal(rejected.statusCode, 403);

    // Accept owner S3 key in advanceAttachments
    const created = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'adv-user', email: 'adv@esn.pl' },
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'DRAFT',
          requestedAmountPLN: 500,
          explanationAndBudget: 'Training materials',
          advanceAttachments: [
            {
              fileId: 'f-own',
              fileName: 'kosztorys.xlsx',
              fileSize: 4096,
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              s3Key: ownKey
            }
          ]
        }
      })
    );
    assert.ok(created.statusCode === 200 || created.statusCode === 201);
    assert.equal(created.body.advanceAttachments.length, 1);
    assert.equal(created.body.advanceAttachments[0].s3Key, ownKey);
    assert.equal(requestContainsS3Key(created.body, ownKey), true);
    assert.equal(requestContainsS3Key(created.body, foreignKey), false);

    // GET refreshes signed URL for advanceAttachments
    const fetched = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: `/requests/${encodeURIComponent(created.body.requestId)}`,
        pathParameters: { id: created.body.requestId },
        user: { userId: 'adv-user', email: 'adv@esn.pl' }
      })
    );
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.body.advanceAttachments.length, 1);
    assert.ok(typeof fetched.body.advanceAttachments[0].url === 'string' && fetched.body.advanceAttachments[0].url.length > 0);
  } finally {
    env.restore();
  }
});

test('GET /requests resolves userNotificationEmail from user profile without persisting it', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'u-custom-email',
        email: 'primary@esn.pl',
        notificationEmail: 'Private.Alerts@Gmail.com',
        roles: ['section-active_member']
      },
      {
        userId: 'u-default-email',
        email: 'default@esn.pl',
        roles: ['section-active_member']
      },
      {
        userId: 'guest_notif_test',
        email: 'guest@example.com',
        notificationEmail: 'should-ignore@example.com',
        isGuest: true,
        roles: ['GUEST']
      },
      {
        userId: 'req-mgr',
        email: 'reqmgr@esn.pl',
        roles: [],
        permissions: [AppPermission.REQUESTS.VIEW_ALL, AppPermission.REQUESTS.MANAGE]
      }
    ]);
    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: '1/2026',
        year: 2026,
        sequenceNumber: 1,
        requestType: 'ADVANCE_PAYMENT',
        status: 'APPROVED',
        userId: 'u-custom-email',
        userEmail: 'primary@esn.pl',
        userNotificationEmail: 'stale@old.example',
        currency: 'PLN',
        requestedAmountPLN: 100,
        createdAt: '2026-06-01T10:00:00.000Z'
      },
      {
        requestId: '2/2026',
        year: 2026,
        sequenceNumber: 2,
        requestType: 'DELEGATION_SETTLEMENT',
        status: 'APPROVED',
        userId: 'u-default-email',
        userEmail: 'default@esn.pl',
        currency: 'PLN',
        delegationTotalAmount: 200,
        createdAt: '2026-06-02T10:00:00.000Z'
      },
      {
        requestId: '3/2026',
        year: 2026,
        sequenceNumber: 3,
        requestType: 'INVOICE_REIMBURSEMENT',
        status: 'APPROVED',
        userId: 'guest_notif_test',
        userEmail: 'guest@example.com',
        isGuest: true,
        currency: 'PLN',
        documents: [],
        createdAt: '2026-06-03T10:00:00.000Z'
      }
    ]);

    const managerActor = {
      userId: 'req-mgr',
      email: 'reqmgr@esn.pl',
      permissions: [AppPermission.REQUESTS.VIEW_ALL, AppPermission.REQUESTS.MANAGE]
    };

    const allRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests',
        queryStringParameters: { all: 'true' },
        user: managerActor
      })
    );
    assert.equal(allRes.statusCode, 200);
    const byId = new Map<string, any>((allRes.body as any[]).map((r) => [r.requestId, r]));
    assert.equal(byId.get('1/2026').userNotificationEmail, 'private.alerts@gmail.com');
    assert.equal(byId.get('2/2026').userNotificationEmail, 'default@esn.pl');
    assert.equal(byId.get('3/2026').userNotificationEmail, undefined);

    const singleRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests/1%2F2026',
        pathParameters: { id: '1/2026' },
        user: managerActor
      })
    );
    assert.equal(singleRes.statusCode, 200);
    assert.equal(singleRes.body.userNotificationEmail, 'private.alerts@gmail.com');

    // VIEW_ALL-only / auditor users do NOT receive userNotificationEmail
    const viewerOnlyActor = {
      userId: 'req-viewer',
      email: 'viewer@esn.pl',
      permissions: [AppPermission.REQUESTS.VIEW_ALL, AppPermission.REQUESTS.EXPORT]
    };
    const viewerAllRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests',
        queryStringParameters: { all: 'true' },
        user: viewerOnlyActor
      })
    );
    assert.equal(viewerAllRes.statusCode, 200);
    const viewerById = new Map<string, any>((viewerAllRes.body as any[]).map((r) => [r.requestId, r]));
    assert.equal(viewerById.get('1/2026').userNotificationEmail, undefined);

    const viewerSingleRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests/1%2F2026',
        pathParameters: { id: '1/2026' },
        user: viewerOnlyActor
      })
    );
    assert.equal(viewerSingleRes.statusCode, 200);
    assert.equal(viewerSingleRes.body.userNotificationEmail, undefined);

    // Owner still receives own resolved userNotificationEmail
    const ownerSingleRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests/1%2F2026',
        pathParameters: { id: '1/2026' },
        user: { userId: 'u-custom-email', email: 'primary@esn.pl' }
      })
    );
    assert.equal(ownerSingleRes.statusCode, 200);
    assert.equal(ownerSingleRes.body.userNotificationEmail, 'private.alerts@gmail.com');

    // Spoofed userNotificationEmail in POST body is not persisted
    const created = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'u-custom-email', email: 'primary@esn.pl' },
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'DRAFT',
          requestedAmountPLN: 50,
          userNotificationEmail: 'spoofed@evil.example'
        }
      })
    );
    assert.ok(created.statusCode === 200 || created.statusCode === 201);
    const stored = env.getItem(TEST_TABLES.requests, created.body.requestId);
    assert.equal(stored.userNotificationEmail, undefined);

    // Default GET /requests (own list) resolves userNotificationEmail
    const defaultListRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests',
        user: { userId: 'u-custom-email', email: 'primary@esn.pl' }
      })
    );
    assert.equal(defaultListRes.statusCode, 200);
    const listedOwn = (defaultListRes.body as any[]).find((r) => r.requestId === '1/2026');
    assert.ok(listedOwn);
    assert.equal(listedOwn.userNotificationEmail, 'private.alerts@gmail.com');

    // PATCH /requests/{id} resolves userNotificationEmail in response
    const patchNotifRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/1%2F2026',
        pathParameters: { id: '1/2026' },
        user: managerActor,
        body: { adminRemarks: 'Checked email resolution' }
      })
    );
    assert.equal(patchNotifRes.statusCode, 200);
    assert.equal(patchNotifRes.body.userNotificationEmail, 'private.alerts@gmail.com');
  } finally {
    env.restore();
  }
});

test('GET /requests/{id} signs otherReceipts S3 keys and getFreshAuthenticatedUser preserves live guest preset IDs over stale DB user values', async () => {
  const env = createMockAwsEnvironment();
  try {
    const appTag = getUserUploadOwnerTag('del-owner');
    const receiptKey = `documents/dev/u_${appTag}/other_taxi.pdf`;
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-06-01T10:00:00.000Z',
        guestAccessEnabled: true,
        requestsConfig: {
          maxDocumentsPerRequest: 30,
          maxFinancialAmount: 10000000,
          positionPresets: [
            {
              id: 'pos-live',
              label: { pl: 'Prelegent', en: 'Speaker' },
              enabled: true,
              visibility: 'RESTRICTED',
              rolePatterns: ['PL:country-treasurer'],
              usernames: []
            }
          ],
          sourceOfFundingPresets: [
            {
              id: 'fund-live',
              label: { pl: 'Grant', en: 'Grant' },
              enabled: true,
              visibility: 'RESTRICTED',
              rolePatterns: ['PL:country-treasurer'],
              usernames: []
            }
          ]
        },
        guestInvitations: [
          {
            id: 'inv-preset-live',
            guestName: 'Preset Guest',
            guestEmail: 'presetguest@example.com',
            purpose: 'Event',
            position: 'Prelegent',
            positionPresetId: 'pos-live',
            defaultSourceOfFunding: 'Grant',
            defaultSourceOfFundingPresetId: 'fund-live',
            allowedRequestTypes: ['INVOICE_REIMBURSEMENT'],
            status: 'ACTIVE',
            isMultiUse: true,
            expiresAt: '2099-01-01T00:00:00.000Z'
          }
        ]
      }
    ]);
    env.seedTable(TEST_TABLES.users, [
      { userId: 'del-owner', email: 'del@esn.pl', roles: ['section-active_member'] },
      {
        userId: 'guest-preset-live',
        email: 'presetguest@example.com',
        isGuest: true,
        guestInvitationId: 'inv-preset-live',
        // Stale older preset IDs stored in DB user record
        guestPositionPresetId: 'pos-stale',
        guestDefaultSourceOfFundingPresetId: 'fund-stale',
        roles: ['GUEST']
      }
    ]);
    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: '77/2026',
        year: 2026,
        sequenceNumber: 77,
        requestType: 'DELEGATION_SETTLEMENT',
        status: 'SUBMITTED',
        userId: 'del-owner',
        userEmail: 'del@esn.pl',
        currency: 'PLN',
        otherReceipts: [{ fileId: 'or1', fileName: 'other_taxi.pdf', s3Key: receiptKey }],
        createdAt: '2026-06-01T10:00:00.000Z'
      }
    ]);

    // 1. otherReceipts S3 keys are signed on GET /requests/{id}
    const fetched = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'GET',
        path: '/requests/77%2F2026',
        pathParameters: { id: '77/2026' },
        user: { userId: 'del-owner', email: 'del@esn.pl' }
      })
    );
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.body.otherReceipts.length, 1);
    assert.equal(fetched.body.otherReceipts[0].url, `https://signed.example.test/get/${receiptKey}`);

    // 2. getFreshAuthenticatedUser preserves live guestPositionPresetId / guestDefaultSourceOfFundingPresetId over DB stale IDs
    const guestPost = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: {
          userId: 'guest-preset-live',
          email: 'presetguest@example.com',
          isGuest: true,
          guestInvitationId: 'inv-preset-live',
          guestPositionPresetId: 'pos-live',
          guestDefaultSourceOfFundingPresetId: 'fund-live',
          roles: ['GUEST']
        },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Prelegent',
          positionPresetId: 'pos-live',
          sourceOfFunding: 'Grant',
          sourceOfFundingPresetId: 'fund-live',
          documents: []
        }
      })
    );
    assert.equal(guestPost.statusCode, 200);
    assert.equal(guestPost.body.positionPresetId, 'pos-live');
    assert.equal(guestPost.body.sourceOfFundingPresetId, 'fund-live');
  } finally {
    env.restore();
  }
});

test('POST /requests validates sourceOfFundingPresetId inherited from linked positionPresets', async () => {
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-06-01T10:00:00.000Z',
        guestAccessEnabled: true,
        requestsConfig: {
          maxDocumentsPerRequest: 30,
          maxFinancialAmount: 10000000,
          positionPresets: [
            {
              id: 'pos-tr',
              label: { pl: 'Skarbnik', en: 'Treasurer' },
              enabled: true,
              visibility: 'RESTRICTED',
              rolePatterns: ['*:section-treasurer'],
              usernames: []
            },
            {
              id: 'pos-disabled',
              label: { pl: 'Nieaktywne', en: 'Disabled' },
              enabled: false,
              visibility: 'RESTRICTED',
              rolePatterns: ['*:section-active_member'],
              usernames: []
            }
          ],
          sourceOfFundingPresets: [
            {
              id: 'fund-via-tr',
              label: { pl: 'Budżet skarbnika', en: 'Treasurer Budget' },
              enabled: true,
              visibility: 'RESTRICTED',
              rolePatterns: [],
              usernames: [],
              positionPresetIds: ['pos-tr']
            },
            {
              id: 'fund-via-disabled',
              label: { pl: 'Budżet nieaktywny', en: 'Disabled Budget' },
              enabled: true,
              visibility: 'RESTRICTED',
              rolePatterns: [],
              usernames: [],
              positionPresetIds: ['pos-disabled']
            }
          ]
        },
        guestInvitations: [
          {
            id: 'inv-pos-only',
            guestName: 'Guest Pos',
            guestEmail: 'gpos@example.com',
            purpose: 'Event',
            position: 'Skarbnik',
            positionPresetId: 'pos-tr',
            allowedRequestTypes: ['INVOICE_REIMBURSEMENT'],
            status: 'ACTIVE',
            isMultiUse: true,
            expiresAt: '2099-01-01T00:00:00.000Z'
          }
        ]
      }
    ]);
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'tr-user',
        email: 'tr@esn.pl',
        roles: ['section-treasurer'],
        extendedRoles: ['PL-WAW:section-treasurer']
      },
      {
        userId: 'mem-user',
        email: 'mem@esn.pl',
        roles: ['section-active_member'],
        extendedRoles: ['PL-WAW:section-active_member']
      },
      {
        userId: 'guest-pos-only',
        email: 'gpos@example.com',
        isGuest: true,
        guestInvitationId: 'inv-pos-only',
        guestPositionPresetId: 'pos-tr',
        roles: ['GUEST']
      }
    ]);

    // Treasurer inherits fund-via-tr even when using custom position text
    const allowed = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'tr-user', email: 'tr@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Inne stanowisko',
          sourceOfFunding: 'Budżet skarbnika',
          sourceOfFundingPresetId: 'fund-via-tr',
          documents: []
        }
      })
    );
    assert.ok(allowed.statusCode === 200 || allowed.statusCode === 201);

    // Regular member cannot spoof fund-via-tr (403)
    const deniedMember = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'mem-user', email: 'mem@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Member',
          sourceOfFunding: 'Budżet skarbnika',
          sourceOfFundingPresetId: 'fund-via-tr',
          documents: []
        }
      })
    );
    assert.equal(deniedMember.statusCode, 403);

    // Disabled linked position denies access (403)
    const deniedDisabled = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: { userId: 'mem-user', email: 'mem@esn.pl' },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Member',
          sourceOfFunding: 'Budżet nieaktywny',
          sourceOfFundingPresetId: 'fund-via-disabled',
          documents: []
        }
      })
    );
    assert.equal(deniedDisabled.statusCode, 403);

    // Guest with locked pos-tr does NOT inherit RESTRICTED fund-via-tr (403)
    const deniedGuest = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: {
          userId: 'guest-pos-only',
          email: 'gpos@example.com',
          isGuest: true,
          guestInvitationId: 'inv-pos-only',
          guestPositionPresetId: 'pos-tr',
          roles: ['GUEST']
        },
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          position: 'Skarbnik',
          positionPresetId: 'pos-tr',
          sourceOfFunding: 'Budżet skarbnika',
          sourceOfFundingPresetId: 'fund-via-tr',
          documents: []
        }
      })
    );
    assert.equal(deniedGuest.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('ADVANCE_PAYMENT requires valid expectedFirstExpenseDate & expectedLastExpenseDate (ordered) on SUBMITTED while allowing DRAFT without them', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    const actor = { userId: 'adv-date-user', email: 'advdate@esn.pl' };

    // Missing dates on SUBMITTED -> 400
    const missingOnSubmit = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: actor,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'SUBMITTED',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Event supplies'
        }
      })
    );
    assert.equal(missingOnSubmit.statusCode, 400);

    // Only last date on SUBMITTED (missing first) -> 400
    const missingFirstOnSubmit = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: actor,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'SUBMITTED',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Event supplies',
          expectedLastExpenseDate: '2027-01-20'
        }
      })
    );
    assert.equal(missingFirstOnSubmit.statusCode, 400);

    // Reversed order (last < first) -> 400
    const reversedDates = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: actor,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'SUBMITTED',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Event supplies',
          expectedFirstExpenseDate: '2027-01-25',
          expectedLastExpenseDate: '2027-01-20'
        }
      })
    );
    assert.equal(reversedDates.statusCode, 400);

    // Invalid calendar date -> 400
    const invalidDate = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: actor,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'DRAFT',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Event supplies',
          expectedFirstExpenseDate: '2026-02-31'
        }
      })
    );
    assert.equal(invalidDate.statusCode, 400);

    // DRAFT without dates -> allowed
    const draftOk = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: actor,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'DRAFT',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Event supplies'
        }
      })
    );
    assert.ok(draftOk.statusCode === 200 || draftOk.statusCode === 201);

    // SUBMITTED with valid ordered dates -> allowed and persisted
    const submitOk = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: actor,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'PLN',
          status: 'SUBMITTED',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Event supplies',
          expectedFirstExpenseDate: '2027-01-18',
          expectedLastExpenseDate: '2027-01-20'
        }
      })
    );
    assert.ok(submitOk.statusCode === 200 || submitOk.statusCode === 201);
    assert.equal(submitOk.body.expectedFirstExpenseDate, '2027-01-18');
    assert.equal(submitOk.body.expectedLastExpenseDate, '2027-01-20');
  } finally {
    env.restore();
  }
});

test('Request correction works for all request types, preserves originals, supports mixed currencies, and protects fields', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    const owner = {
      userId: 'del-owner',
      email: 'owner@esn.pl',
      firstName: 'Jan',
      lastName: 'Kowalski'
    };
    const manager = {
      userId: 'req-manager',
      email: 'reqmgr@esn.pl',
      permissions: [AppPermission.REQUESTS.VIEW_ALL, AppPermission.REQUESTS.MANAGE]
    };

    // POST strips both new and legacy correction fields from regular user
    const createRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: owner,
        body: {
          requestType: 'DELEGATION_SETTLEMENT',
          currency: 'PLN',
          status: 'SUBMITTED',
          delegationTotalAmount: 318.4,
          corrected: true,
          correctedAmount: 1,
          correctionNote: 'spoofed',
          delegationCorrected: true,
          delegationCorrectedAmount: 1,
          delegationCorrectionNote: 'spoofed'
        }
      })
    );
    assert.ok(createRes.statusCode === 200 || createRes.statusCode === 201);
    assert.equal(createRes.body.delegationTotalAmount, 318.4);
    assert.equal(createRes.body.totalGrossAmount, 318.4);
    assert.equal(createRes.body.corrected, undefined);
    const requestId = createRes.body.requestId;

    // Owner cannot spoof correction via PATCH
    const spoofPatch = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${requestId}`,
        pathParameters: { id: requestId },
        user: owner,
        body: {
          corrected: true,
          correctedAmount: 10,
          correctionNote: 'spoof',
          delegationCorrected: true
        }
      })
    );
    if (spoofPatch.statusCode === 200) {
      assert.equal(spoofPatch.body.corrected, undefined);
      assert.equal(spoofPatch.body.totalGrossAmount, 318.4);
    }

    // Manager cannot enable corrected without a correction description
    const emptyNoteRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${requestId}`,
        pathParameters: { id: requestId },
        user: manager,
        body: {
          status: 'APPROVED',
          corrected: true,
          correctedAmount: 298.4,
          correctionNote: '   '
        }
      })
    );
    assert.equal(emptyNoteRes.statusCode, 400);

    // Manager approves DELEGATION_SETTLEMENT with correction + new amount
    const approveRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${requestId}`,
        pathParameters: { id: requestId },
        user: manager,
        body: {
          status: 'APPROVED',
          corrected: true,
          correctedAmount: 298.4,
          correctionNote: 'Poprawiono stawkę diety',
          correctedAt: '1999-01-01'
        }
      })
    );
    assert.equal(approveRes.statusCode, 200, JSON.stringify(approveRes.body));
    assert.equal(approveRes.body.status, 'APPROVED');
    assert.equal(approveRes.body.corrected, true);
    assert.equal(approveRes.body.delegationTotalAmount, 318.4);
    assert.equal(approveRes.body.correctedAmount, 298.4);
    assert.equal(approveRes.body.totalGrossAmount, 298.4);
    assert.equal(approveRes.body.correctionNote, 'Poprawiono stawkę diety');
    assert.notEqual(approveRes.body.correctedAt, '1999-01-01');
    assert.match(String(approveRes.body.correctedAt), /^\d{4}-\d{2}-\d{2}$/);

    // Clearing correction restores original totalGrossAmount
    const clearRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${requestId}`,
        pathParameters: { id: requestId },
        user: manager,
        body: {
          corrected: false
        }
      })
    );
    assert.equal(clearRes.statusCode, 200);
    assert.equal(clearRes.body.corrected, undefined);
    assert.equal(clearRes.body.correctedAmount, undefined);
    assert.equal(clearRes.body.correctionNote, undefined);
    assert.equal(clearRes.body.correctedAt, undefined);
    assert.equal(clearRes.body.delegationTotalAmount, 318.4);
    assert.equal(clearRes.body.totalGrossAmount, 318.4);

    // ADVANCE_PAYMENT (EUR) correction preserves requestedAmountPLN and updates totalGrossAmount
    const advCreate = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: owner,
        body: {
          requestType: 'ADVANCE_PAYMENT',
          currency: 'EUR',
          status: 'SUBMITTED',
          requestedAmountPLN: 200,
          explanationAndBudget: 'Training trip',
          expectedFirstExpenseDate: '2027-02-01',
          expectedLastExpenseDate: '2027-02-05'
        }
      })
    );
    assert.ok(advCreate.statusCode === 200 || advCreate.statusCode === 201);
    const advApprove = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${advCreate.body.requestId}`,
        pathParameters: { id: advCreate.body.requestId },
        user: manager,
        body: {
          status: 'APPROVED',
          corrected: true,
          correctedAmount: 175.5,
          correctionNote: 'Obniżono kwotę zaliczki'
        }
      })
    );
    assert.equal(advApprove.statusCode, 200, JSON.stringify(advApprove.body));
    assert.equal(advApprove.body.requestedAmountPLN, 200);
    assert.equal(advApprove.body.correctedAmount, 175.5);
    assert.equal(advApprove.body.totalGrossAmount, 175.5);
    const advModel = new FinancialRequest(advApprove.body);
    assert.equal(advModel.getOriginalGrossAmountEUR(), 200);
    assert.equal(advModel.getGrossAmountEUR(), 175.5);
    assert.equal(advModel.hasAmountCorrection(), true);

    // INVOICE_REIMBURSEMENT (mixed PLN + EUR) supports independent PLN & EUR corrections
    const invCreate = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: owner,
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'SUBMITTED',
          documents: [
            { invoiceNumber: 'FV/1', currency: 'PLN', grossAmount: 120, vatAmount: 20 },
            { invoiceNumber: 'FV/2', currency: 'EUR', grossAmount: 50, vatAmount: 0 }
          ]
        }
      })
    );
    assert.ok(invCreate.statusCode === 200 || invCreate.statusCode === 201);
    const invApprove = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${invCreate.body.requestId}`,
        pathParameters: { id: invCreate.body.requestId },
        user: manager,
        body: {
          status: 'APPROVED',
          corrected: true,
          correctedAmount: 100,
          correctedAmountEUR: 45,
          correctionNote: 'Skorygowano obie waluty'
        }
      })
    );
    assert.equal(invApprove.statusCode, 200, JSON.stringify(invApprove.body));
    const invModel = new FinancialRequest(invApprove.body);
    assert.equal(invModel.isMixedCurrency(), true);
    assert.equal(invModel.getOriginalGrossAmountPLN(), 120);
    assert.equal(invModel.getOriginalGrossAmountEUR(), 50);
    assert.equal(invModel.getGrossAmountPLN(), 100);
    assert.equal(invModel.getGrossAmountEUR(), 45);
    assert.equal(invModel.hasAmountCorrectionPLN(), true);
    assert.equal(invModel.hasAmountCorrectionEUR(), true);

    // Legacy delegationCorrected* fields load cleanly into generic fields
    const legacy = new FinancialRequest({
      requestType: 'DELEGATION_SETTLEMENT',
      currency: 'PLN',
      delegationTotalAmount: 100,
      delegationCorrected: true,
      delegationCorrectedAmount: 80,
      delegationCorrectionNote: 'Legacy note',
      delegationCorrectedAt: '2026-12-28'
    });
    assert.equal(legacy.corrected, true);
    assert.equal(legacy.correctedAmount, 80);
    assert.equal(legacy.correctionNote, 'Legacy note');
    assert.equal(legacy.correctedAt, '2026-12-28');
    assert.equal(legacy.totalGrossAmount, 80);
    assert.equal(legacy.getOriginalGrossAmount(), 100);
    assert.equal(legacy.hasAmountCorrection(), true);
  } finally {
    env.restore();
  }
});

test('Auditor account (isAuditorOnly) can upload private attachments and attach/submit them on own requests while remaining blocked on foreign requests', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedRequestsFixture(env);
    env.seedTable(TEST_TABLES.users, [
      { userId: 'auditor-1', email: 'auditor@esn.pl', section: 'ESN PK', country: 'Poland' },
      { userId: 'other-user', email: 'other@esn.pl', section: 'ESN SGH', country: 'Poland' }
    ]);
    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: '99/2026',
        year: 2026,
        sequenceNumber: 99,
        userId: 'other-user',
        userEmail: 'other@esn.pl',
        requestType: 'INVOICE_REIMBURSEMENT',
        status: 'CHANGES_REQUESTED',
        currency: 'PLN',
        documents: []
      }
    ]);

    const auditorActor = { userId: 'auditor-1', email: 'auditor@esn.pl' };

    // 1. Auditor requests private document upload URL
    const uploadRes = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: auditorActor,
        body: { type: 'document', filename: 'faktura_audytor.pdf', extension: 'pdf' }
      })
    );
    assert.equal(uploadRes.statusCode, 200);
    const attKey = uploadRes.body.key;
    assert.ok(attKey.startsWith(`documents/dev/u_${getUserUploadOwnerTag('auditor-1')}/`));

    // 2. Auditor creates own draft with the attachment and submits it
    const createRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'POST',
        path: '/requests',
        user: auditorActor,
        body: {
          requestType: 'INVOICE_REIMBURSEMENT',
          currency: 'PLN',
          status: 'DRAFT',
          documents: [
            {
              invoiceNumber: 'FV/AUD/1',
              currency: 'PLN',
              grossAmount: 85,
              vatAmount: 0,
              attachment: { fileId: uploadRes.body.id, fileName: 'faktura_audytor.pdf', s3Key: attKey }
            }
          ]
        }
      })
    );
    assert.ok(createRes.statusCode === 200 || createRes.statusCode === 201, JSON.stringify(createRes.body));
    assert.equal(createRes.body.documents[0].attachment.s3Key, attKey);

    const submitRes = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: `/requests/${encodeURIComponent(createRes.body.requestId)}`,
        pathParameters: { id: createRes.body.requestId },
        user: auditorActor,
        body: {
          status: 'SUBMITTED',
          documents: createRes.body.documents
        }
      })
    );
    assert.equal(submitRes.statusCode, 200, JSON.stringify(submitRes.body));
    assert.equal(submitRes.body.status, 'SUBMITTED');
    assert.equal(submitRes.body.documents[0].attachment.s3Key, attKey);

    // 3. Auditor still cannot read/attach to or modify another user's request
    const foreignPatch = await invokeHttpHandler(
      requestsHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/requests/99%2F2026',
        pathParameters: { id: '99/2026' },
        user: auditorActor,
        body: {
          status: 'SUBMITTED',
          documents: [
            {
              invoiceNumber: 'FV/FORGED',
              currency: 'PLN',
              grossAmount: 10,
              vatAmount: 0,
              attachment: { fileId: uploadRes.body.id, fileName: 'faktura_audytor.pdf', s3Key: attKey }
            }
          ]
        }
      })
    );
    assert.equal(foreignPatch.statusCode, 403);
  } finally {
    env.restore();
  }
});
