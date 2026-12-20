import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as usersHandler } from '../src/handlers/users';
import { AppPermission } from '../src/models/configurations.model';
import { generateVerificationChallenge } from '../src/services/notificationEmailVerification';

function seedUsersFixture(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1', 'unseen-admin'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      blockedUserIds: ['unseen-blocked'],
      customRoles: [
        {
          id: 'role_req_view',
          name: 'Requests Viewer',
          userIds: ['req-viewer', 'unseen-custom'],
          permissions: [AppPermission.REQUESTS.VIEW_ALL]
        },
        {
          id: 'role_users_mgr',
          name: 'Users Manager',
          userIds: ['users-mgr'],
          permissions: [AppPermission.CONFIGURATIONS.USERS]
        }
      ]
    }
  ]);

  env.seedTable(TEST_TABLES.users, [
    {
      userId: 'admin-1',
      nickname: 'admin1',
      email: 'admin1@esn.pl',
      name: 'Admin One',
      roles: []
    },
    {
      userId: 'req-viewer',
      nickname: 'reqview',
      email: 'reqview@esn.pl',
      name: 'Req Viewer',
      roles: [],
      tokensValidAfter: '2026-05-01T00:00:00.000Z',
      defaultBankDetails: {
        accounts: [{ id: 'a1', label: 'Main', currency: 'PLN', iban: 'PL61109010140000071219812874', isDefault: true }]
      }
    },
    {
      userId: 'users-mgr',
      nickname: 'usersmgr',
      email: 'usersmgr@esn.pl',
      name: 'Users Mgr',
      roles: []
    },
    {
      userId: 'guest_inv1',
      nickname: 'guest_inv1',
      email: 'guest@example.com',
      isGuest: true,
      guestInvitationId: 'inv-1',
      roles: ['GUEST']
    }
  ]);
}

test('GET /users redacts knownConfigUserIds for partial directory callers ([NEW-17])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedUsersFixture(env);

    // 1. REQUESTS.VIEW_ALL directory caller must NOT see unseen configured IDs (unseen-admin, unseen-blocked, unseen-custom)
    const dirRes = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'GET',
        path: '/users',
        user: { userId: 'req-viewer' }
      })
    );
    assert.equal(dirRes.statusCode, 200);
    const dirIds = dirRes.body.map((u: any) => u.userId);
    assert.equal(dirIds.includes('unseen-admin'), false);
    assert.equal(dirIds.includes('unseen-blocked'), false);
    assert.equal(dirIds.includes('unseen-custom'), false);

    // 2. CONFIGURATIONS.USERS caller DOES receive knownConfigUserIds
    const mgrRes = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'GET',
        path: '/users',
        user: { userId: 'users-mgr' }
      })
    );
    assert.equal(mgrRes.statusCode, 200);
    const mgrIds = mgrRes.body.map((u: any) => u.userId);
    assert.equal(mgrIds.includes('unseen-admin'), true);
    assert.equal(mgrIds.includes('unseen-blocked'), true);
    assert.equal(mgrIds.includes('unseen-custom'), true);
  } finally {
    env.restore();
  }
});

test('PATCH /users/{userId} enforces REVOKE_SESSIONS, transient DDB 503 ([NEW-06]), bank validation ([NEW-17]), and guest section guard ([NEW-22])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedUsersFixture(env);

    // 1. REVOKE_SESSIONS: self allowed (including Admin), other non-admin denied 403, admin on other allowed
    const selfRevoke = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/admin-1',
        pathParameters: { userId: 'admin-1' },
        user: { userId: 'admin-1' },
        body: { action: 'REVOKE_SESSIONS' }
      })
    );
    assert.equal(selfRevoke.statusCode, 200);
    assert.ok(selfRevoke.body.tokensValidAfter);
    assert.equal(env.getItem(TEST_TABLES.users, 'admin-1').tokensValidAfter, selfRevoke.body.tokensValidAfter);

    const forbiddenRevoke = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/admin-1',
        pathParameters: { userId: 'admin-1' },
        user: { userId: 'req-viewer' },
        body: { action: 'REVOKE_SESSIONS' }
      })
    );
    assert.equal(forbiddenRevoke.statusCode, 403);

    const adminRevokeOther = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'admin-1' },
        body: { action: 'REVOKE_SESSIONS' }
      })
    );
    assert.equal(adminRevokeOther.statusCode, 200);
    const prevTokensValidAfter = env.getItem(TEST_TABLES.users, 'req-viewer').tokensValidAfter;

    // 2. [NEW-06] Transient DDB get error on isSelf returns 503 and does NOT overwrite tokensValidAfter or defaultBankDetails
    let putCalled = false;
    env.hooks.onDdbGet = async (params: any) => {
      if (params.TableName === TEST_TABLES.users) {
        throw new Error('ProvisionedThroughputExceededException');
      }
      return undefined;
    };
    env.hooks.onDdbPut = async (params: any) => {
      if (params.TableName === TEST_TABLES.users) putCalled = true;
      return undefined;
    };
    const transientErrRes = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { disabledEmailNotifications: ['SOME_TYPE'] }
      })
    );
    assert.equal(transientErrRes.statusCode, 503);
    assert.equal(putCalled, false);
    assert.equal(env.getItem(TEST_TABLES.users, 'req-viewer').tokensValidAfter, prevTokensValidAfter);
    assert.ok(env.getItem(TEST_TABLES.users, 'req-viewer').defaultBankDetails);

    env.hooks.onDdbGet = undefined;
    env.hooks.onDdbPut = undefined;

    // 3. [NEW-17] Bank details validation rejects invalid IBAN and invalid BIC with 400
    const badIban = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: {
          defaultBankDetails: {
            accounts: [{ id: 'a1', label: 'Bad', currency: 'PLN', iban: 'PL00123456', isDefault: true }]
          }
        }
      })
    );
    assert.equal(badIban.statusCode, 400);

    const badBic = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: {
          defaultBankDetails: {
            accounts: [
              {
                id: 'a1',
                label: 'Intl',
                currency: 'EUR',
                transferScope: 'INTERNATIONAL',
                iban: 'DE89370400440532013000',
                swiftBic: 'BADBIC',
                isDefault: true
              }
            ]
          }
        }
      })
    );
    assert.equal(badBic.statusCode, 400);

    const goodBank = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: {
          defaultBankDetails: {
            accounts: [
              {
                id: 'a1',
                label: 'Intl OK',
                currency: 'EUR',
                transferScope: 'INTERNATIONAL',
                iban: 'DE89 3704 0044 0532 0130 00',
                swiftBic: 'COBADEFFXXX',
                isDefault: true
              }
            ]
          }
        }
      })
    );
    assert.equal(goodBank.statusCode, 200);

    // 4. [NEW-22] Guest cannot set primarySectionChosen = true or sectionCode/country
    const guestSectionAttempt = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/guest_inv1',
        pathParameters: { userId: 'guest_inv1' },
        user: { userId: 'guest_inv1', isGuest: true, guestInvitationId: 'inv-1' },
        body: { primarySectionChosen: true }
      })
    );
    assert.equal(guestSectionAttempt.statusCode, 403);
    assert.equal(env.getItem(TEST_TABLES.users, 'guest_inv1').primarySectionChosen, undefined);
  } finally {
    env.restore();
  }
});

test('PATCH /users/{userId} OTP REQUEST_VERIFICATION and CONFIRM_VERIFICATION enforce atomic guards ([NEW-22])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedUsersFixture(env);

    // 1. REQUEST_VERIFICATION stores OTP challenge atomically and strips secrets in response
    const reqOtp = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { notificationEmailAction: 'REQUEST_VERIFICATION', notificationEmail: 'custom.alert@example.com', language: 'en' }
      })
    );
    assert.equal(reqOtp.statusCode, 200);
    assert.equal(reqOtp.body.pendingNotificationEmail, 'custom.alert@example.com');
    assert.equal(reqOtp.body.notificationEmailVerification, undefined);
    assert.equal(env.sentEmails.length, 1);
    const sentCode = env.sentEmails[0].templateData?.code;
    assert.ok(/^\d{6}$/.test(sentCode));

    // 2. Immediate second REQUEST_VERIFICATION hits cooldown (429)
    const cooldownRes = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { notificationEmailAction: 'REQUEST_VERIFICATION', notificationEmail: 'other@example.com' }
      })
    );
    assert.equal(cooldownRes.statusCode, 429);

    // 3. Wrong code increments attempts atomically (400)
    const wrongOtp = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { notificationEmailAction: 'CONFIRM_VERIFICATION', code: '000000' }
      })
    );
    assert.equal(wrongOtp.statusCode, 400);
    assert.equal(env.getItem(TEST_TABLES.users, 'req-viewer').notificationEmailVerification.attempts, 1);

    // 4. Correct code verifies, removes pending challenge, and sends security notice
    const confirmOk = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { notificationEmailAction: 'CONFIRM_VERIFICATION', code: sentCode }
      })
    );
    assert.equal(confirmOk.statusCode, 200);
    assert.equal(confirmOk.body.notificationEmail, 'custom.alert@example.com');
    assert.equal(env.getItem(TEST_TABLES.users, 'req-viewer').notificationEmailVerification, undefined);

    // 5. [NEW-22] Expired challenge cleanup uses ConditionExpression #ver.#ca = :expectedCreatedAt
    const userRec = env.getItem(TEST_TABLES.users, 'req-viewer');
    userRec.notificationEmailVerification = generateVerificationChallenge(
      'expired@example.com',
      Date.now() - 30 * 60 * 1000
    ).record;
    env.seedTable(TEST_TABLES.users, [userRec]);

    const expiredRes = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { notificationEmailAction: 'CONFIRM_VERIFICATION', code: '123456' }
      })
    );
    assert.equal(expiredRes.statusCode, 400);
    assert.ok(expiredRes.body.message.includes('NOTIFICATION_EMAIL_CODE_EXPIRED'));
    const cleanupUpdate = env.ddbCallLog.find(
      c => c.op === 'update' && c.tableName === TEST_TABLES.users && c.params.UpdateExpression === 'REMOVE notificationEmailVerification'
    );
    assert.ok(cleanupUpdate);
    assert.equal(cleanupUpdate!.params.ConditionExpression, '#ver.#ca = :expectedCreatedAt');
    assert.equal(env.getItem(TEST_TABLES.users, 'req-viewer').notificationEmailVerification, undefined);
  } finally {
    env.restore();
  }
});

test('[REG-01 / REM-07 / REM-10] GET/PATCH /users/{userId} returns server-evaluated permissions, blocklist status, and uses OCC on guest lastAccessedAt', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedUsersFixture(env);
    const cfg = env.getItem(TEST_TABLES.configurations, '1');
    cfg.guestInvitations = [
      {
        id: 'inv-guest-occ',
        guestName: 'Guest OCC',
        guestEmail: 'guest@example.com',
        status: 'ACTIVE',
        expiresAt: '2099-01-01T00:00:00.000Z'
      }
    ];
    env.seedTable(TEST_TABLES.configurations, [cfg]);
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'guest_invguestoc',
        isGuest: true,
        guestInvitationId: 'inv-guest-occ',
        email: 'guest@example.com'
      }
    ]);

    // 1. [REG-01] GET /users/{me} for a custom-role user includes evaluated permissions & customRoleIds
    const selfGet = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'GET',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' }
      })
    );
    assert.equal(selfGet.statusCode, 200);
    assert.ok(Array.isArray(selfGet.body.permissions));
    assert.ok(selfGet.body.permissions.includes(AppPermission.REQUESTS.VIEW_ALL));
    assert.ok(selfGet.body.customRoleIds.includes('role_req_view'));

    // 2. [REG-01 / REM-10] PATCH /users/{me} returns evaluated permissions and blocklist status
    const selfPatch = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/users/req-viewer',
        pathParameters: { userId: 'req-viewer' },
        user: { userId: 'req-viewer' },
        body: { disabledEmailNotifications: ['TEST_NOTICE'] }
      })
    );
    assert.equal(selfPatch.statusCode, 200);
    assert.ok(selfPatch.body.permissions.includes(AppPermission.REQUESTS.VIEW_ALL));
    assert.equal(typeof selfPatch.body.emailBlocked, 'boolean');

    // 3. [REM-07] GET /users/{guestId} updates guest invitation lastAccessedAt WITH OCC ConditionExpression
    const guestGet = await invokeHttpHandler(
      usersHandler,
      makeV2Event({
        method: 'GET',
        path: '/users/guest_invguestoc',
        pathParameters: { userId: 'guest_invguestoc' },
        user: { userId: 'guest_invguestoc', isGuest: true, guestInvitationId: 'inv-guest-occ' }
      })
    );
    assert.equal(guestGet.statusCode, 200);
    const configPut = env.ddbCallLog.find(
      c => c.op === 'put' && c.tableName === TEST_TABLES.configurations
    );
    assert.ok(configPut);
    assert.equal(configPut!.params.ConditionExpression, '#u = :expectedUpdatedAt');
  } finally {
    env.restore();
  }
});
