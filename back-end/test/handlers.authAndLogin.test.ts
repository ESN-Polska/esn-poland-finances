import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as authHandler } from '../src/handlers/auth';
import { handler as loginHandler } from '../src/handlers/login';
import { signAppJwt, verifyAppJwt } from '../src/services/jwtAuth';
import { hashGuestToken } from '../src/services/guestToken';

function makeBaseConfigs(overrides: Record<string, any> = {}) {
  return {
    PK: '1',
    updatedAt: '2026-06-01T10:00:00.000Z',
    administratorsIds: ['admin-1'],
    managersIds: ['manager-1'],
    auditorsIds: [],
    blockedUserIds: [],
    customRoles: [],
    automaticRoleAssignments: [
      { roleId: 'MANAGER', extendedRolePatterns: ['*manager*'] }
    ],
    guestAccessEnabled: true,
    guestInvitations: [],
    ...overrides
  };
}

test('auth.ts refreshes live roles from users table and enforces tokensValidAfter, missing dbUser, blockedUserIds, appLocked, and guest rotation', async () => {
  const env: MockAwsEnvironment = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        blockedUserIds: ['blocked-id', 'spoof-nick'],
        guestInvitations: [
          {
            id: 'inv-active',
            guestName: 'Guest Active',
            guestEmail: 'guest@example.com',
            status: 'ACTIVE',
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken('tok-active'),
            tokenRotatedAt: '2026-06-01T10:00:00.000Z'
          },
          {
            id: 'inv-revoked',
            guestName: 'Guest Revoked',
            guestEmail: 'revoked@example.com',
            status: 'REVOKED',
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken('tok-revoked')
          }
        ]
      })
    ]);

    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'user-1',
        nickname: 'user1',
        email: 'user1@esn.pl',
        roles: ['board-manager'],
        extendedRoles: ['board-manager']
      },
      {
        userId: 'admin-1',
        nickname: 'admin1',
        email: 'admin1@esn.pl',
        roles: [],
        tokensValidAfter: '2026-06-01T12:00:00.000Z'
      },
      {
        userId: 'user-spoof',
        nickname: 'spoof-nick',
        email: 'spoof@esn.pl',
        roles: []
      },
      {
        userId: 'blocked-id',
        nickname: 'normal-nick',
        email: 'blocked@esn.pl',
        roles: []
      },
      {
        userId: 'guest_invactive',
        isGuest: true,
        guestInvitationId: 'inv-active',
        roles: ['GUEST']
      },
      {
        userId: 'guest_invrevoked',
        isGuest: true,
        guestInvitationId: 'inv-revoked',
        roles: ['GUEST']
      }
    ]);

    // 1. Live role refresh from DB even when JWT had empty roles
    const userJwt = await signAppJwt({ userId: 'user-1', nickname: 'user1', roles: [] }, '24h');
    const resOk = await authHandler({ headers: { authorization: `Bearer ${userJwt}` } } as any);
    assert.equal(resOk.isAuthorized, true);
    const ctxUser = JSON.parse(resOk.context!.user);
    assert.equal(ctxUser.isManager, true);
    assert.deepEqual(ctxUser.roles, ['board-manager']);

    // 2. [NEW-12] tokensValidAfter revokes Admin in same-second boundary (iat === validAfterEpoch)
    const adminSameSecondEpoch = Math.floor(new Date('2026-06-01T12:00:00.000Z').getTime() / 1000);
    const staleAdminJwt = await signAppJwt(
      { userId: 'admin-1', roles: [], iat: adminSameSecondEpoch },
      '24h'
    );
    const resAdminStale = await authHandler({ headers: { authorization: `Bearer ${staleAdminJwt}` } } as any);
    assert.equal(resAdminStale.isAuthorized, false);

    const freshAdminJwt = await signAppJwt(
      { userId: 'admin-1', roles: [] },
      '24h',
      { minIatEpoch: adminSameSecondEpoch }
    );
    const resAdminFresh = await authHandler({ headers: { authorization: `Bearer ${freshAdminJwt}` } } as any);
    assert.equal(resAdminFresh.isAuthorized, true);
    assert.equal(JSON.parse(resAdminFresh.context!.user).isAdministrator, true);

    // 3. [NEW-12] Missing dbUser fails closed
    const ghostJwt = await signAppJwt({ userId: 'nonexistent-user', roles: [] }, '24h');
    const resGhost = await authHandler({ headers: { authorization: `Bearer ${ghostJwt}` } } as any);
    assert.equal(resGhost.isAuthorized, false);

    // 4. [SEC-04 / A3] blockedUserIds matches strictly by userId, never nickname
    const spoofJwt = await signAppJwt({ userId: 'user-spoof', nickname: 'spoof-nick', roles: [] }, '24h');
    const resSpoof = await authHandler({ headers: { authorization: `Bearer ${spoofJwt}` } } as any);
    assert.equal(resSpoof.isAuthorized, true);

    const blockedJwt = await signAppJwt({ userId: 'blocked-id', nickname: 'normal-nick', roles: [] }, '24h');
    const resBlocked = await authHandler({ headers: { authorization: `Bearer ${blockedJwt}` } } as any);
    assert.equal(resBlocked.isAuthorized, false);

    // 5. appLocked / appLockedAt: non-admin denied, admin exempt
    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        appLocked: true,
        appLockedAt: '2026-06-01T11:00:00.000Z'
      })
    ]);
    assert.equal((await authHandler({ headers: { authorization: `Bearer ${userJwt}` } } as any)).isAuthorized, false);
    assert.equal((await authHandler({ headers: { authorization: `Bearer ${freshAdminJwt}` } } as any)).isAuthorized, true);

    // Stale token issued before appLockedAt is denied even after appLocked becomes false
    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        appLocked: false,
        appLockedAt: '2099-01-01T00:00:00.000Z'
      })
    ]);
    assert.equal((await authHandler({ headers: { authorization: `Bearer ${userJwt}` } } as any)).isAuthorized, false);

    // 6. Guest invitation status & tokenRotatedAt checks
    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        guestInvitations: [
          {
            id: 'inv-active',
            guestName: 'Guest Active',
            guestEmail: 'guest@example.com',
            status: 'ACTIVE',
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken('tok-active'),
            tokenRotatedAt: '2026-06-01T10:00:00.000Z'
          },
          {
            id: 'inv-revoked',
            guestName: 'Guest Revoked',
            guestEmail: 'revoked@example.com',
            status: 'REVOKED',
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken('tok-revoked')
          }
        ]
      })
    ]);
    const rotatedEpoch = Math.floor(new Date('2026-06-01T10:00:00.000Z').getTime() / 1000);
    const staleGuestJwt = await signAppJwt(
      { userId: 'guest_invactive', isGuest: true, guestInvitationId: 'inv-active', iat: rotatedEpoch },
      '24h'
    );
    assert.equal((await authHandler({ headers: { authorization: `Bearer ${staleGuestJwt}` } } as any)).isAuthorized, false);

    const freshGuestJwt = await signAppJwt(
      { userId: 'guest_invactive', isGuest: true, guestInvitationId: 'inv-active' },
      '24h',
      { minIatEpoch: rotatedEpoch }
    );
    assert.equal((await authHandler({ headers: { authorization: `Bearer ${freshGuestJwt}` } } as any)).isAuthorized, true);

    const revokedGuestJwt = await signAppJwt(
      { userId: 'guest_invrevoked', isGuest: true, guestInvitationId: 'inv-revoked' },
      '24h'
    );
    assert.equal((await authHandler({ headers: { authorization: `Bearer ${revokedGuestJwt}` } } as any)).isAuthorized, false);
  } finally {
    env.restore();
  }
});

test('login.ts OAuth preserves existing user fields, fails closed on DDB errors ([NEW-06]), handles same-second re-login ([NEW-12]), and enforces guest token statuses ([NEW-21])', async () => {
  const env: MockAwsEnvironment = createMockAwsEnvironment();
  try {
    const rawActiveToken = 'guest-secret-active-1';
    const rawRevokedToken = 'guest-secret-revoked-1';
    const rawUsedToken = 'guest-secret-used-1';
    const rawExpiredToken = 'guest-secret-expired-1';

    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        guestInvitations: [
          {
            id: 'aaaa1111-2222-3333-4444-555566667777',
            guestName: 'Anna Guest',
            guestEmail: 'anna.guest@example.com',
            purpose: 'Workshop',
            status: 'ACTIVE',
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken(rawActiveToken)
          },
          {
            id: 'bbbb1111-2222-3333-4444-555566667777',
            guestName: 'Revoked Guest',
            guestEmail: 'rev@example.com',
            status: 'REVOKED',
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken(rawRevokedToken)
          },
          {
            id: 'cccc1111-2222-3333-4444-555566667777',
            guestName: 'Used Guest',
            guestEmail: 'used@example.com',
            status: 'USED',
            isMultiUse: false,
            expiresAt: '2099-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken(rawUsedToken)
          },
          {
            id: 'dddd1111-2222-3333-4444-555566667777',
            guestName: 'Expired Guest',
            guestEmail: 'exp@example.com',
            status: 'ACTIVE',
            expiresAt: '2020-01-01T00:00:00.000Z',
            tokenHash: hashGuestToken(rawExpiredToken)
          }
        ]
      })
    ]);

    const nowSecIso = new Date().toISOString();
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'oauth-user-1',
        nickname: 'oldnick',
        email: 'oauth1@esn.pl',
        tokensValidAfter: nowSecIso,
        notificationEmail: 'private@example.com',
        notificationEmailVerifiedAt: '2026-01-01T00:00:00.000Z',
        notificationEmailRateCount: 2,
        notificationEmailRateWindowStartAt: '2026-06-01T00:00:00.000Z',
        defaultBankDetails: {
          accounts: [
            { id: 'acc1', label: 'Main', currency: 'PLN', iban: 'PL61109010140000071219812874', isDefault: true }
          ]
        }
      }
    ]);

    env.hooks.onAxiosPost = async () => ({ data: { access_token: 'mock-access-token' } });
    env.hooks.onAxiosGet = async (url: string) => {
      if (url.includes('userinfo')) {
        return {
          data: {
            sub: 'oauth-user-1',
            nickname: 'oauth1',
            preferred_username: 'oauth1',
            email: 'oauth1@esn.pl',
            given_name: 'Jan',
            family_name: 'Kowalski',
            detailed_groups: [{ type: 'section', scope: 'PL-WAW-SGH', label: 'ESN SGH' }]
          }
        };
      }
      return { data: [{ code: 'PL', name: 'Poland' }] };
    };

    // 1. OAuth login preserves tokensValidAfter, notificationEmail, rate-limit, defaultBankDetails + [NEW-12] bumps iat past same-second tokensValidAfter
    const okRes = await invokeHttpHandler(
      loginHandler,
      makeV2Event({
        method: 'POST',
        path: '/login',
        body: { code: 'auth-code-123', redirectUri: 'https://dev.finances.esn-poland.link/auth' }
      })
    );
    assert.equal(okRes.statusCode, 200);
    assert.ok(okRes.body.token);

    const storedUser = env.getItem(TEST_TABLES.users, 'oauth-user-1');
    assert.equal(storedUser.tokensValidAfter, nowSecIso);
    assert.equal(storedUser.notificationEmail, 'private@example.com');
    assert.equal(storedUser.notificationEmailRateCount, 2);
    assert.equal(storedUser.defaultBankDetails.accounts[0].iban, 'PL61109010140000071219812874');

    const verified = await verifyAppJwt(okRes.body.token);
    assert.ok(verified);
    assert.ok((verified!.iat || 0) > Math.floor(new Date(nowSecIso).getTime() / 1000));
    const authRes = await authHandler({ headers: { authorization: `Bearer ${okRes.body.token}` } } as any);
    assert.equal(authRes.isAuthorized, true);

    // 2. [NEW-06] Transient DDB get error on users returns 503 and does NOT wipe existing user record
    let putCalledDuringErr = false;
    env.hooks.onDdbGet = async (params: any) => {
      if (params.TableName === TEST_TABLES.users) {
        throw new Error('ProvisionedThroughputExceededException');
      }
      return undefined;
    };
    env.hooks.onDdbPut = async (params: any) => {
      if (params.TableName === TEST_TABLES.users) putCalledDuringErr = true;
      return undefined;
    };
    const errGetRes = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { code: 'auth-code-123' } })
    );
    assert.equal(errGetRes.statusCode, 503);
    assert.equal(putCalledDuringErr, false);
    assert.equal(env.getItem(TEST_TABLES.users, 'oauth-user-1').tokensValidAfter, nowSecIso);

    // 3. [NEW-06] ddb.put failure on users returns 503 without issuing JWT
    env.hooks.onDdbGet = undefined;
    env.hooks.onDdbPut = async (params: any) => {
      if (params.TableName === TEST_TABLES.users) {
        throw new Error('InternalServerError');
      }
      return undefined;
    };
    const errPutRes = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { code: 'auth-code-123' } })
    );
    assert.equal(errPutRes.statusCode, 503);
    assert.equal(errPutRes.body.token, undefined);

    env.hooks.onDdbPut = undefined;

    // 4. [NEW-19 / NEW-21] Guest login via POST /login with hashed token
    const invalidGuest = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { guestToken: 'wrong-token' } })
    );
    assert.equal(invalidGuest.statusCode, 401);

    const revokedGuest = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { guestToken: rawRevokedToken } })
    );
    assert.equal(revokedGuest.statusCode, 403);

    const usedGuest = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { guestToken: rawUsedToken } })
    );
    assert.equal(usedGuest.statusCode, 403);

    const expiredGuest = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { guestToken: rawExpiredToken } })
    );
    assert.equal(expiredGuest.statusCode, 403);

    const validGuest = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { guestToken: rawActiveToken } })
    );
    assert.equal(validGuest.statusCode, 200);
    assert.ok(validGuest.body.token);
    assert.equal(validGuest.body.user.isGuest, true);
    const updatedConfigs = env.getItem(TEST_TABLES.configurations, '1');
    assert.ok(updatedConfigs.guestInvitations[0].lastAccessedAt);

    // 5. Historical appLockedAt with appLocked: false must NOT block new non-admin OAuth logins,
    // while active appLocked: true must still reject non-admin logins with 403.
    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        appLocked: false,
        appLockedAt: '2026-06-01T11:00:00.000Z'
      })
    ]);
    const unlockedLoginRes = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { code: 'auth-code-123' } })
    );
    assert.equal(unlockedLoginRes.statusCode, 200);
    assert.ok(unlockedLoginRes.body.token);

    env.seedTable(TEST_TABLES.configurations, [
      makeBaseConfigs({
        appLocked: true,
        appLockedAt: '2026-06-01T11:00:00.000Z'
      })
    ]);
    const lockedLoginRes = await invokeHttpHandler(
      loginHandler,
      makeV2Event({ method: 'POST', path: '/login', body: { code: 'auth-code-123' } })
    );
    assert.equal(lockedLoginRes.statusCode, 403);
  } finally {
    env.restore();
  }
});
