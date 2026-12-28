import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as configHandler } from '../src/handlers/configurations';
import {
  AppPermission,
  Configurations,
  matchesFieldPreset,
  matchesLocalizedPresetLabel,
  resolveAllPresetEntries,
  resolveAllPresetLabels,
  resolveFieldPresetLabel,
  resolvePresetDisplayText
} from '../src/models/configurations.model';
import { signAppJwt } from '../src/services/jwtAuth';
import { hashGuestToken, verifyGuestTokenHash } from '../src/services/guestToken';

function seedStandardConfigs(env: MockAwsEnvironment, overrides: Record<string, any> = {}) {
  const activeHash = hashGuestToken('raw-guest-token-1');
  const base = {
    PK: '1',
    updatedAt: '2026-06-01T10:00:00.000Z',
    appTitle: { pl: 'Finanse', en: 'Finances' },
    homeWelcomeTitle: { pl: 'Witaj', en: 'Welcome' },
    rulesWarningText: { pl: 'Stary tekst', en: 'Old text' },
    administratorsIds: ['admin-1'],
    managersIds: ['manager-1'],
    auditorsIds: ['auditor-1'],
    blockedUserIds: ['blocked-1'],
    automaticRoleAssignments: [
      { roleId: 'ADMINISTRATOR', extendedRolePatterns: ['PL:admin-auto*'] },
      { roleId: 'MANAGER', extendedRolePatterns: ['PL:mgr-auto*'] },
      { roleId: 'AUDITOR', extendedRolePatterns: ['PL:aud-auto*'] }
    ],
    customRoles: [
      {
        id: 'role_rules',
        name: 'Rules Editor',
        userIds: ['rules-user'],
        permissions: [AppPermission.RULES.TEXT],
        extendedRolePatterns: []
      },
      {
        id: 'role_roles_editor',
        name: 'Roles Editor',
        userIds: ['roles-user'],
        permissions: [AppPermission.CONFIGURATIONS.ROLES, AppPermission.REQUESTS.VIEW_ALL],
        extendedRolePatterns: []
      },
      {
        id: 'role_guests_editor',
        name: 'Guests Editor',
        userIds: ['guests-user'],
        permissions: [AppPermission.CONFIGURATIONS.GUESTS],
        extendedRolePatterns: []
      },
      {
        id: 'role_finances_cfg',
        name: 'Finances Config',
        userIds: ['fin-cfg-user'],
        permissions: [AppPermission.CONFIGURATIONS.FINANCES],
        extendedRolePatterns: []
      },
      {
        id: 'role_viewer',
        name: 'Plain Viewer',
        userIds: ['plain-user'],
        permissions: [AppPermission.REQUESTS.VIEW_ALL],
        extendedRolePatterns: []
      }
    ],
    guestAccessEnabled: true,
    guestInvitations: [
      {
        id: 'inv-1',
        guestName: 'Guest One',
        guestEmail: 'guest1@example.com',
        purpose: 'Event',
        status: 'ACTIVE',
        expiresAt: '2099-01-01T00:00:00.000Z',
        tokenHash: activeHash,
        tokenRotatedAt: '2026-06-01T09:00:00.000Z'
      },
      {
        id: 'inv-used',
        guestName: 'Guest Used',
        guestEmail: 'used@example.com',
        purpose: 'Used Event',
        status: 'USED',
        isMultiUse: false,
        expiresAt: '2099-01-01T00:00:00.000Z',
        tokenHash: hashGuestToken('raw-used-token')
      },
      {
        id: 'inv-revoked',
        guestName: 'Guest Revoked',
        guestEmail: 'revoked@example.com',
        purpose: 'Revoked Event',
        status: 'REVOKED',
        expiresAt: '2099-01-01T00:00:00.000Z',
        tokenHash: hashGuestToken('raw-revoked-token')
      }
    ],
    bankExportSettings: { delimiter: ';' },
    financesConfig: {
      budgetExecutionCalculationMode: 'NET',
      bankAccounts: { primaryPlnIban: 'PL61109010140000071219812874', primaryEurIban: '', swiftBic: '' },
      closedYears: {
        '2025': {
          year: 2025,
          isClosed: true,
          financialStatementAttachments: [{ fileId: 'fs1', fileName: 'sprawozdanie.pdf', s3Key: 'documents/dev/fs_2025.pdf' }],
          resolutionAttachments: [{ fileId: 'res1', fileName: 'uchwala.pdf', s3Key: 'documents/dev/res_2025.pdf' }]
        }
      },
      ksefConfig: { enabled: true, environment: 'PROD', esnPolandNip: '5250005834' }
    },
    ...overrides
  };
  env.seedTable(TEST_TABLES.configurations, [base]);
  return base;
}

test('GET /configurations enforces public subset, live JWT revocation/role refresh ([NEW-05]), and role-based redactions', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedStandardConfigs(env);
    env.seedTable(TEST_TABLES.users, [
      { userId: 'admin-1', roles: [], tokensValidAfter: '2026-06-01T12:00:00.000Z' },
      { userId: 'rules-user', roles: [] },
      { userId: 'guests-user', roles: [] }
    ]);

    // 1. Unauthenticated returns public subset only
    const anonRes = await invokeHttpHandler(configHandler, makeV2Event({ method: 'GET', path: '/configurations' }));
    assert.equal(anonRes.statusCode, 200);
    assert.ok(anonRes.body.appTitle);
    assert.equal(anonRes.body.administratorsIds, undefined);
    assert.equal(anonRes.body.guestInvitations, undefined);
    assert.equal(anonRes.body.financesConfig, undefined);

    // 2. [NEW-05] Revoked JWT (including Admin) falls back to public subset only
    const revokedEpoch = Math.floor(new Date('2026-06-01T12:00:00.000Z').getTime() / 1000);
    const staleAdminJwt = await signAppJwt({ userId: 'admin-1', iat: revokedEpoch }, '24h');
    const staleRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${staleAdminJwt}` } })
    );
    assert.equal(staleRes.statusCode, 200);
    assert.equal(staleRes.body.administratorsIds, undefined);

    // 3. [NEW-05] Missing dbUser fails closed -> public subset only
    const ghostJwt = await signAppJwt({ userId: 'rules-ghost' }, '24h');
    const ghostRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${ghostJwt}` } })
    );
    assert.equal(ghostRes.body.administratorsIds, undefined);

    // 4. [NEW-05] Live role refresh from DB grants Admin full view (still stripping ksefConfig and tokenHash)
    const freshAdminJwt = await signAppJwt({ userId: 'admin-1' }, '24h', { minIatEpoch: revokedEpoch });
    const adminRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${freshAdminJwt}` } })
    );
    assert.equal(adminRes.statusCode, 200);
    assert.deepEqual(adminRes.body.administratorsIds, ['admin-1']);
    assert.equal(adminRes.body.financesConfig.ksefConfig, undefined);
    assert.equal(adminRes.body.guestInvitations[0].tokenHash, undefined);

    // 5. Partial role redaction: rules-user cannot see role lists, guests, banking, or closedYears
    const rulesJwt = await signAppJwt({ userId: 'rules-user' }, '24h');
    const rulesRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${rulesJwt}` } })
    );
    assert.equal(rulesRes.statusCode, 200);
    assert.equal(rulesRes.body.administratorsIds, undefined);
    assert.equal(rulesRes.body.guestInvitations, undefined);
    assert.equal(rulesRes.body.bankExportSettings, undefined);
    assert.equal(rulesRes.body.financesConfig.bankAccounts, undefined);
    assert.equal(rulesRes.body.financesConfig.closedYears, undefined);
  } finally {
    env.restore();
  }
});

test('PUT /configurations restores redacted fields for partial roles ([NEW-01]), enforces OCC 409, blocks empty-diff unprivileged ([NEW-17]), and closes CONFIGURATIONS.ROLES escalation ([NEW-02])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedStandardConfigs(env);

    env.seedTable(TEST_TABLES.users, [
      { userId: 'rules-user', roles: [] },
      { userId: 'guests-user', roles: [] },
      { userId: 'roles-user', roles: [] },
      { userId: 'plain-user', roles: [] }
    ]);
    const rulesJwt = await signAppJwt({ userId: 'rules-user' }, '24h');
    const getRulesView = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${rulesJwt}` } })
    );
    assert.equal(getRulesView.statusCode, 200);

    // 1. [NEW-01] Partial role RULES.TEXT submits sanitized GET payload (redacted fields defaulted/empty) -> 200 and preserves DB redacted fields!
    const putRules = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'rules-user' },
        body: {
          ...getRulesView.body,
          updatedAt: '2026-06-01T10:00:00.000Z',
          rulesWarningText: { pl: 'Nowy tekst', en: 'New text' },
          // Redacted fields arrive defaulted/empty as sent by UI `new Configurations(this.configurations)`
          administratorsIds: [],
          managersIds: [],
          auditorsIds: [],
          blockedUserIds: [],
          customRoles: [],
          automaticRoleAssignments: [],
          financesConfig: { ...getRulesView.body.financesConfig }
        }
      })
    );
    assert.equal(putRules.statusCode, 200, JSON.stringify(putRules.body));
    const savedAfterRules = env.getItem(TEST_TABLES.configurations, '1');
    assert.equal(savedAfterRules.rulesWarningText.pl, 'Nowy tekst');
    assert.deepEqual(savedAfterRules.administratorsIds, ['admin-1']);
    assert.deepEqual(savedAfterRules.managersIds, ['manager-1']);
    assert.equal(savedAfterRules.guestInvitations.length, 3);
    assert.equal(savedAfterRules.financesConfig.ksefConfig.enabled, true);
    assert.equal(savedAfterRules.financesConfig.ksefConfig.esnPolandNip, '5250005834');
    assert.equal(savedAfterRules.financesConfig.bankAccounts.primaryPlnIban, 'PL61109010140000071219812874');
    assert.equal(savedAfterRules.financesConfig.closedYears['2025'].isClosed, true);

    const guestsJwt = await signAppJwt({ userId: 'guests-user' }, '24h');
    const getGuestsView = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${guestsJwt}` } })
    );

    // 2. [NEW-01] Partial role CONFIGURATIONS.GUESTS preserves tokenHash & tokenRotatedAt on edited invitations
    const putGuests = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          ...getGuestsView.body,
          updatedAt: savedAfterRules.updatedAt,
          guestAccessEnabled: false,
          guestInvitations: [
            {
              id: 'inv-1',
              guestName: 'Guest One Renamed',
              guestEmail: 'guest1@example.com',
              purpose: 'Event',
              status: 'ACTIVE',
              expiresAt: '2099-01-01T00:00:00.000Z',
              tokenHash: 'attacker-forged-hash'
            }
          ]
        }
      })
    );
    assert.equal(putGuests.statusCode, 200);
    const savedAfterGuests = env.getItem(TEST_TABLES.configurations, '1');
    assert.equal(savedAfterGuests.guestAccessEnabled, false);
    assert.equal(savedAfterGuests.guestInvitations[0].guestName, 'Guest One Renamed');
    assert.equal(verifyGuestTokenHash('raw-guest-token-1', savedAfterGuests.guestInvitations[0].tokenHash), true);
    assert.equal(savedAfterGuests.guestInvitations[0].tokenRotatedAt, '2026-06-01T09:00:00.000Z');

    // 3. OCC 409 on stale updatedAt
    const getRulesViewAfterGuests = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${rulesJwt}` } })
    );
    const occRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'rules-user' },
        body: {
          ...getRulesViewAfterGuests.body,
          updatedAt: '2026-06-01T10:00:00.000Z',
          rulesWarningText: { pl: 'Stale', en: 'Stale' }
        }
      })
    );
    assert.equal(occRes.statusCode, 409, JSON.stringify(occRes.body));

    // 4. [NEW-17] Unprivileged user sending empty diff gets 403
    const emptyDiffRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'plain-user' },
        body: { updatedAt: savedAfterGuests.updatedAt }
      })
    );
    assert.equal(emptyDiffRes.statusCode, 403);

    // 5. [NEW-02] CONFIGURATIONS.ROLES escalation attempts must all fail with 403
    const rolesJwt = await signAppJwt({ userId: 'roles-user' }, '24h');
    const getRolesView = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', headers: { authorization: `Bearer ${rolesJwt}` } })
    );
    const baseRolePayload = {
      ...getRolesView.body,
      updatedAt: savedAfterGuests.updatedAt,
      administratorsIds: savedAfterGuests.administratorsIds,
      managersIds: savedAfterGuests.managersIds,
      auditorsIds: savedAfterGuests.auditorsIds,
      customRoles: savedAfterGuests.customRoles,
      automaticRoleAssignments: savedAfterGuests.automaticRoleAssignments
    };

    const escalations: Array<{ label: string; patch: Record<string, any> }> = [
      { label: 'edit administratorsIds', patch: { administratorsIds: ['admin-1', 'roles-user'] } },
      { label: 'edit managersIds', patch: { managersIds: ['manager-1', 'roles-user'] } },
      {
        label: 'add ADMINISTRATOR auto-assignment',
        patch: {
          automaticRoleAssignments: [
            ...savedAfterGuests.automaticRoleAssignments,
            { roleId: 'ADMINISTRATOR', extendedRolePatterns: ['PL:roles-user*'] }
          ]
        }
      },
      {
        label: 'add MANAGER auto-assignment',
        patch: {
          automaticRoleAssignments: [
            ...savedAfterGuests.automaticRoleAssignments,
            { roleId: 'MANAGER', extendedRolePatterns: ['PL:roles-user*'] }
          ]
        }
      },
      {
        label: 'grant CONFIGURATIONS.* in customRoles',
        patch: {
          customRoles: [
            ...savedAfterGuests.customRoles,
            { id: 'esc1', name: 'Esc', userIds: ['roles-user'], permissions: [AppPermission.CONFIGURATIONS.OPTIONS] }
          ]
        }
      },
      {
        label: 'grant permission outside own set (FINANCES.MANAGE)',
        patch: {
          customRoles: [
            ...savedAfterGuests.customRoles,
            { id: 'esc2', name: 'Esc2', userIds: ['roles-user'], permissions: [AppPermission.FINANCES.MANAGE] }
          ]
        }
      }
    ];

    for (const esc of escalations) {
      const res = await invokeHttpHandler(
        configHandler,
        makeV2Event({
          method: 'PUT',
          path: '/configurations',
          user: { userId: 'roles-user' },
          body: { ...baseRolePayload, ...esc.patch }
        })
      );
      assert.equal(res.statusCode, 403, `Expected 403 for escalation: ${esc.label}`);
    }

    // 6. [NEW-02] CONFIGURATIONS.ROLES CAN edit auditorsIds, AUDITOR auto-assignment, and safe customRoles within own permissions
    const safeRoleRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'roles-user' },
        body: {
          ...baseRolePayload,
          auditorsIds: ['auditor-1', 'auditor-2'],
          automaticRoleAssignments: [
            ...savedAfterGuests.automaticRoleAssignments,
            { roleId: 'AUDITOR', extendedRolePatterns: ['*:audit*'] }
          ],
          customRoles: [
            ...savedAfterGuests.customRoles,
            {
              id: 'safe_custom',
              name: 'Requests View Only',
              userIds: ['someone'],
              permissions: [AppPermission.REQUESTS.VIEW_ALL]
            }
          ]
        }
      })
    );
    assert.equal(safeRoleRes.statusCode, 200);
    const savedSafe = env.getItem(TEST_TABLES.configurations, '1');
    assert.deepEqual(savedSafe.auditorsIds, ['auditor-1', 'auditor-2']);
  } finally {
    env.restore();
  }
});

test('PATCH /configurations manages hashed guest tokens, rotation revocation, cooldown, HTML escaping, and rotated email links ([NEW-07], [NEW-12])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedStandardConfigs(env);
    env.seedTable(TEST_TABLES.users, [
      { userId: 'guest_inv1', isGuest: true, guestInvitationId: 'inv-1' }
    ]);

    // 1. CREATE_GUEST_INVITATION stores tokenHash only (never plaintext token)
    const createRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          action: 'CREATE_GUEST_INVITATION',
          invitation: {
            guestName: 'New Guest',
            guestEmail: 'newguest@example.com',
            purpose: 'Conference',
            expiresAt: '2099-01-01T00:00:00.000Z'
          }
        }
      })
    );
    assert.equal(createRes.statusCode, 200);
    assert.ok(createRes.body.guestToken);
    assert.equal(createRes.body.invitation.tokenHash, undefined);
    const createdInDb = env
      .getItem(TEST_TABLES.configurations, '1')
      .guestInvitations.find((i: any) => i.id === createRes.body.invitation.id);
    assert.ok(createdInDb.tokenHash);
    assert.equal((createdInDb as any).token, undefined);
    assert.equal(verifyGuestTokenHash(createRes.body.guestToken, createdInDb.tokenHash), true);

    // 2. REGENERATE_GUEST_INVITATION_TOKEN rejects USED single-use and REVOKED
    const regenUsed = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: { action: 'REGENERATE_GUEST_INVITATION_TOKEN', inviteId: 'inv-used' }
      })
    );
    assert.equal(regenUsed.statusCode, 400);

    const regenRevoked = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: { action: 'REGENERATE_GUEST_INVITATION_TOKEN', inviteId: 'inv-revoked' }
      })
    );
    assert.equal(regenRevoked.statusCode, 400);

    // 3. REGENERATE_GUEST_INVITATION_TOKEN on ACTIVE updates tokenRotatedAt & guest_<shortId> tokensValidAfter
    const regenOk = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: { action: 'REGENERATE_GUEST_INVITATION_TOKEN', inviteId: 'inv-1' }
      })
    );
    assert.equal(regenOk.statusCode, 200);
    assert.ok(regenOk.body.guestToken);
    assert.notEqual(regenOk.body.guestToken, 'raw-guest-token-1');
    const guestDb = env.getItem(TEST_TABLES.users, 'guest_inv1');
    assert.ok(guestDb.tokensValidAfter);

    // 4. SEND_GUEST_INVITATION_EMAIL rejects REVOKED & USED
    const sendRevoked = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: { action: 'SEND_GUEST_INVITATION_EMAIL', inviteId: 'inv-revoked' }
      })
    );
    assert.equal(sendRevoked.statusCode, 400);

    const sendUsed = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: { action: 'SEND_GUEST_INVITATION_EMAIL', inviteId: 'inv-used' }
      })
    );
    assert.equal(sendUsed.statusCode, 400);

    // 5. [NEW-07] SEND_GUEST_INVITATION_EMAIL with omitted/mismatched guestToken auto-rotates, escapes HTML, and injects rotated link
    const sendHtmlRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          action: 'SEND_GUEST_INVITATION_EMAIL',
          inviteId: 'inv-1',
          guestToken: 'stale-or-mismatched-token',
          subject: 'Invite\r\nBcc: evil@attacker.test',
          content: 'Hello <script>alert(1)</script><br/>Link: https://dev.finances.esn-poland.link/auth?guestToken=OLD_TOKEN'
        }
      })
    );
    assert.equal(sendHtmlRes.statusCode, 200);
    assert.ok(sendHtmlRes.body.guestToken);
    assert.equal(env.sentEmails.length, 1);
    const sent = env.sentEmails[0];
    assert.equal(sent.subject!.includes('\r'), false);
    assert.equal(sent.subject!.includes('\n'), false);
    assert.equal(sent.html!.includes('<script>'), false);
    assert.ok(sent.html!.includes('&lt;script&gt;') === false); // script tags stripped before HTML escaping
    assert.equal(sent.html!.includes('OLD_TOKEN'), false);
    assert.ok(sent.html!.includes(encodeURIComponent(sendHtmlRes.body.guestToken)));

    // 6. [NEW-07] Cooldown enforces 429 on immediate resend
    const resendCooldown = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: { action: 'SEND_GUEST_INVITATION_EMAIL', inviteId: 'inv-1' }
      })
    );
    assert.equal(resendCooldown.statusCode, 429);
  } finally {
    env.restore();
  }
});

test('[REM-08 / Bonus S3] Guest invitation validates email & normalizes UTC expiresAt, and closedYears rejects foreign s3Keys', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedStandardConfigs(env);

    // 1. Invalid email rejected (400)
    const badEmail = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          action: 'CREATE_GUEST_INVITATION',
          invitation: {
            guestName: 'Bad Email',
            guestEmail: 'not-an-email',
            purpose: 'Talk',
            expiresAt: '2099-01-01T12:00:00+02:00'
          }
        }
      })
    );
    assert.equal(badEmail.statusCode, 400);

    // 2. Non-date expiresAt ("never") rejected (400)
    const badExpiry = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          action: 'CREATE_GUEST_INVITATION',
          invitation: {
            guestName: 'Bad Expiry',
            guestEmail: 'ok@example.com',
            purpose: 'Talk',
            expiresAt: 'never'
          }
        }
      })
    );
    assert.equal(badExpiry.statusCode, 400);

    // 3. Timezone offset expiresAt normalized to canonical UTC ISO string
    const okInvite = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PATCH',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          action: 'CREATE_GUEST_INVITATION',
          invitation: {
            guestName: 'UTC Guest',
            guestEmail: 'utc@example.com',
            purpose: 'Talk',
            expiresAt: '2099-06-15T14:00:00+02:00'
          }
        }
      })
    );
    assert.equal(okInvite.statusCode, 200);
    assert.equal(okInvite.body.invitation.expiresAt, '2099-06-15T12:00:00.000Z');

    // 4. Non-admin CONFIGURATIONS.FINANCES user cannot inject foreign s3Key into closedYears
    const cfg = env.getItem(TEST_TABLES.configurations, '1');
    cfg.customRoles.push({
      id: 'role_cfg_fin',
      name: 'Config Finances',
      userIds: ['cfg-fin-user'],
      permissions: [AppPermission.CONFIGURATIONS.FINANCES]
    });
    env.seedTable(TEST_TABLES.configurations, [cfg]);

    const evilClosedYear = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'cfg-fin-user' },
        body: {
          updatedAt: cfg.updatedAt,
          financesConfig: {
            closedYears: {
              '2025': {
                year: 2025,
                isClosed: true,
                financialStatementAttachments: [{ fileId: 'f1', fileName: 's.pdf', s3Key: 'documents/dev/u_deadbeef1234/stolen.pdf' }],
                resolutionAttachments: [{ fileId: 'f2', fileName: 'r.pdf', s3Key: 'documents/dev/u_deadbeef1234/stolen2.pdf' }]
              }
            }
          }
        }
      })
    );
    assert.equal(evilClosedYear.statusCode, 403);

    // 5. Clearing guest invitation expiresAt via PUT /configurations is rejected (400)
    const guestsView = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'GET',
        path: '/configurations',
        user: { userId: 'guests-user' }
      })
    );
    const clearedExpiry = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          ...guestsView.body,
          updatedAt: cfg.updatedAt,
          guestInvitations: [
            {
              id: 'inv-1',
              guestName: 'No Expiry Guest',
              guestEmail: 'noexp@example.com',
              purpose: 'Talk',
              status: 'ACTIVE',
              expiresAt: ''
            }
          ]
        }
      })
    );
    assert.equal(clearedExpiry.statusCode, 400);
    assert.ok(String(clearedExpiry.body.message || '').includes('guestInvitations.expiresAt'));

    // 6. Reactivating a USED single-use guest invitation back to ACTIVE via PUT /configurations is rejected (400)
    const reactivateUsed = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'guests-user' },
        body: {
          ...guestsView.body,
          updatedAt: cfg.updatedAt,
          guestInvitations: [
            {
              id: 'inv-used',
              guestName: 'Guest Used',
              guestEmail: 'used@example.com',
              purpose: 'Used Event',
              status: 'ACTIVE',
              isMultiUse: false,
              expiresAt: '2099-01-01T00:00:00.000Z'
            }
          ]
        }
      })
    );
    assert.equal(reactivateUsed.statusCode, 400);
    assert.ok(String(reactivateUsed.body.message || '').includes('reactivate'));
  } finally {
    env.restore();
  }
});

test('predefined position and funding presets: matching, localization, validation, API redaction and PUT preservation', async () => {
  // 1. Localization + cross-language fallback + label matching
  assert.equal(resolveFieldPresetLabel({ pl: 'Skarbnik sekcji', en: 'Section Treasurer' }, 'pl'), 'Skarbnik sekcji');
  assert.equal(resolveFieldPresetLabel({ pl: 'Skarbnik sekcji', en: 'Section Treasurer' }, 'en'), 'Section Treasurer');
  assert.equal(resolveFieldPresetLabel({ pl: 'Tylko po polsku', en: '' }, 'en'), 'Tylko po polsku');
  assert.equal(resolveFieldPresetLabel({ pl: '', en: 'English only' }, 'pl'), 'English only');
  assert.equal(matchesLocalizedPresetLabel('  subkonto sekcji ', { pl: 'Subkonto sekcji', en: 'Section Subaccount' }), true);
  assert.equal(matchesLocalizedPresetLabel('SECTION SUBACCOUNT', { pl: 'Subkonto sekcji', en: 'Section Subaccount' }), true);
  assert.equal(matchesLocalizedPresetLabel('Inne źródło', { pl: 'Subkonto sekcji', en: 'Section Subaccount' }), false);
  assert.equal(matchesLocalizedPresetLabel('', { pl: 'Subkonto sekcji', en: '' }), false);
  assert.deepEqual(
    resolveAllPresetLabels([
      { id: '1', label: { pl: 'Publiczne', en: 'Public' }, enabled: true, visibility: 'PUBLIC' },
      { id: '2', label: { pl: 'Tajne', en: 'Secret' }, enabled: false, visibility: 'RESTRICTED', rolePatterns: ['PL:country-*'] },
      { id: '3', label: { pl: 'publiczne', en: 'public' }, enabled: true, visibility: 'PUBLIC' }
    ]),
    [
      { pl: 'Publiczne', en: 'Public' },
      { pl: 'Tajne', en: 'Secret' }
    ]
  );

  // resolvePresetDisplayText: by ID (even after rename), fallback by PL/EN label, fallback to stored text when deleted
  const currentEntries = resolveAllPresetEntries([
    { id: 'pos-1', label: { pl: 'Nowa nazwa PL', en: 'New Name EN' }, enabled: true, visibility: 'PUBLIC' },
    { id: 'fund-1', label: { pl: 'Subkonto sekcji', en: 'Section Subaccount' }, enabled: true, visibility: 'PUBLIC' }
  ]);
  assert.equal(resolvePresetDisplayText(currentEntries, 'pos-1', 'Stara nazwa', 'en'), 'New Name EN');
  assert.equal(resolvePresetDisplayText(currentEntries, 'pos-1', 'Stara nazwa', 'pl'), 'Nowa nazwa PL');
  assert.equal(resolvePresetDisplayText(currentEntries, undefined, 'Subkonto sekcji', 'en'), 'Section Subaccount');
  assert.equal(resolvePresetDisplayText(currentEntries, 'deleted-id', 'Usunięta pozycja', 'en'), 'Usunięta pozycja');

  // 2. Matching logic (OR, wildcard, case-insensitive handles, disabled, fail-closed)
  assert.equal(
    matchesFieldPreset(null, { id: 'p', label: { pl: 'A', en: '' }, enabled: true, visibility: 'PUBLIC' }),
    true
  );
  assert.equal(
    matchesFieldPreset({ isGuest: true }, { id: 'p', label: { pl: 'A', en: '' }, enabled: true, visibility: 'PUBLIC' }),
    true
  );
  assert.equal(
    matchesFieldPreset({ isGuest: true, roles: ['*:section-treasurer'] }, {
      id: 'r',
      label: { pl: 'R', en: '' },
      enabled: true,
      visibility: 'RESTRICTED',
      rolePatterns: ['*:section-treasurer']
    }),
    false
  );
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL-WAR-SGH:section-treasurer'], preferredUsername: 'someone' }, {
      id: 'r',
      label: { pl: 'R', en: '' },
      enabled: true,
      visibility: 'RESTRICTED',
      rolePatterns: ['*:section-treasurer'],
      usernames: ['other.user']
    }),
    true
  );
  assert.equal(
    matchesFieldPreset({ extendedRoles: [], preferredUsername: 'Anna.Nowak' }, {
      id: 'r',
      label: { pl: 'R', en: '' },
      enabled: true,
      visibility: 'RESTRICTED',
      rolePatterns: ['PL:country-treasurer'],
      usernames: ['anna.nowak']
    }),
    true
  );
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL:country-treasurer'] }, {
      id: 'd',
      label: { pl: 'Hidden', en: '' },
      enabled: false,
      visibility: 'PUBLIC'
    }),
    false
  );
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL:country-treasurer'] }, {
      id: 'empty',
      label: { pl: 'Empty', en: '' },
      enabled: true,
      visibility: 'RESTRICTED',
      rolePatterns: [],
      usernames: []
    }),
    false
  );

  // 3. Validation
  const invalidCfg = new Configurations({
    PK: '1',
    guestInvitations: [
      {
        id: 'inv-long',
        guestName: 'Long',
        guestEmail: 'long@example.com',
        purpose: 'Test',
        position: 'P'.repeat(140),
        defaultSourceOfFunding: 'F'.repeat(140),
        createdAt: '2026-06-01T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        createdBy: 'admin-1',
        status: 'ACTIVE'
      }
    ],
    requestsConfig: {
      maxDocumentsPerRequest: 30,
      maxFinancialAmount: 10000000,
      positionPresets: [
        { id: 'v1', label: { pl: '', en: '' }, enabled: true, visibility: 'PUBLIC' },
        { id: 'v2', label: { pl: 'A'.repeat(101), en: '' }, enabled: true, visibility: 'PUBLIC' },
        { id: 'v3', label: { pl: 'Restricted', en: '' }, enabled: true, visibility: 'RESTRICTED', rolePatterns: [], usernames: [] },
        { id: 'v4', label: { pl: 'BadRole', en: '' }, enabled: true, visibility: 'RESTRICTED', rolePatterns: ['bad role!'], usernames: [] }
      ]
    }
  });
  const errors = invalidCfg.validate();
  assert.equal(invalidCfg.guestInvitations[0].position?.length, 100);
  assert.equal(invalidCfg.guestInvitations[0].defaultSourceOfFunding?.length, 100);
  assert.ok(errors.includes('requestsConfig.positionPresets.label'));
  assert.ok(errors.includes('requestsConfig.positionPresets.rules'));
  assert.ok(errors.includes('requestsConfig.positionPresets.rolePatterns'));

  // 4. API privacy redaction + non-destructive PUT
  const env = createMockAwsEnvironment();
  try {
    const positionPresets = [
      { id: 'pos-pub', label: { pl: 'Członek', en: 'Member' }, enabled: true, visibility: 'PUBLIC' },
      {
        id: 'pos-sec',
        label: { pl: 'Skarbnik sekcji', en: 'Section Treasurer' },
        enabled: true,
        visibility: 'RESTRICTED',
        rolePatterns: ['*:section-treasurer'],
        usernames: []
      },
      {
        id: 'pos-user',
        label: { pl: 'Specjalne', en: 'Special' },
        enabled: true,
        visibility: 'RESTRICTED',
        rolePatterns: [],
        usernames: ['plain.handle']
      },
      { id: 'pos-off', label: { pl: 'Ukryte', en: 'Hidden' }, enabled: false, visibility: 'PUBLIC' }
    ];
    const sourceOfFundingPresets = [
      { id: 'fund-pub', label: { pl: 'Subkonto', en: 'Subaccount' }, enabled: true, visibility: 'PUBLIC' },
      {
        id: 'fund-secret',
        label: { pl: 'Fundusz ZK', en: 'NB Fund' },
        enabled: true,
        visibility: 'RESTRICTED',
        rolePatterns: ['PL:country-treasurer'],
        usernames: ['secret.user']
      }
    ];
    const cfg = seedStandardConfigs(env, {
      requestsConfig: {
        maxDocumentsPerRequest: 30,
        maxFinancialAmount: 10000000,
        positionPresets,
        sourceOfFundingPresets
      }
    });

    // Unauthenticated / public view
    const publicRes = await invokeHttpHandler(configHandler, makeV2Event({ method: 'GET', path: '/configurations' }));
    assert.equal(publicRes.statusCode, 200);
    assert.equal(publicRes.body.requestsConfig.positionPresets, undefined);
    assert.equal(publicRes.body.requestsConfig.sourceOfFundingPresets, undefined);
    assert.equal(publicRes.body.requestsConfig.guestInvitePositionPresets, undefined);
    assert.equal(publicRes.body.requestsConfig.allPositionPresetLabels, undefined);
    assert.equal(publicRes.body.requestsConfig.allSourceOfFundingPresetLabels, undefined);
    assert.deepEqual(publicRes.body.requestsConfig.availablePositionPresets, [
      { id: 'pos-pub', label: { pl: 'Członek', en: 'Member' } }
    ]);
    assert.deepEqual(publicRes.body.requestsConfig.availableSourceOfFundingPresets, [
      { id: 'fund-pub', label: { pl: 'Subkonto', en: 'Subaccount' } }
    ]);

    // Guest invited with a RESTRICTED funding preset ID receives ONLY that preset label (plus PUBLIC), without other RESTRICTED presets
    // Also verify live refresh from invitation record even when the JWT predates the invite update
    const cfgItem = env.tables.get(TEST_TABLES.configurations)!.get('1');
    cfgItem.guestInvitations[0].defaultSourceOfFundingPresetId = 'fund-secret';
    cfgItem.guestInvitations[0].defaultSourceOfFunding = 'Fundusz ZK';
    env.tables.get(TEST_TABLES.users)!.set('guest-preset-1', {
      userId: 'guest-preset-1',
      isGuest: true,
      guestInvitationId: 'inv-1',
      roles: ['GUEST']
    });
    const guestJwt = await signAppJwt({
      userId: 'guest-preset-1',
      isGuest: true,
      guestInvitationId: 'inv-1',
      roles: ['GUEST']
    });
    const guestRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'GET',
        path: '/configurations',
        headers: { authorization: `Bearer ${guestJwt}` }
      })
    );
    assert.equal(guestRes.statusCode, 200);
    assert.equal(guestRes.body.requestsConfig.sourceOfFundingPresets, undefined);
    assert.equal(guestRes.body.requestsConfig.allSourceOfFundingPresetLabels, undefined);
    assert.deepEqual(guestRes.body.requestsConfig.availablePositionPresets, [
      { id: 'pos-pub', label: { pl: 'Członek', en: 'Member' } }
    ]);
    assert.deepEqual(guestRes.body.requestsConfig.availableSourceOfFundingPresets, [
      { id: 'fund-pub', label: { pl: 'Subkonto', en: 'Subaccount' } },
      { id: 'fund-secret', label: { pl: 'Fundusz ZK', en: 'NB Fund' } }
    ]);

    // Plain signed-in user with REQUESTS.VIEW_ALL (role_viewer) gets allPositionPresetLabels and allSourceOfFundingPresetLabels (labels only) without rule arrays
    const plainRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'GET',
        path: '/configurations',
        user: {
          userId: 'plain-user',
          preferredUsername: 'plain.handle',
          extendedRoles: ['PL-WAR-SGH:section-treasurer']
        }
      })
    );
    assert.equal(plainRes.statusCode, 200);
    assert.equal(plainRes.body.requestsConfig.positionPresets, undefined);
    assert.equal(plainRes.body.requestsConfig.sourceOfFundingPresets, undefined);
    assert.equal(plainRes.body.requestsConfig.guestInvitePositionPresets, undefined);
    assert.equal(plainRes.body.requestsConfig.allPositionPresetLabels.length, 4);
    assert.deepEqual(plainRes.body.requestsConfig.allSourceOfFundingPresetLabels, [
      { id: 'fund-pub', label: { pl: 'Subkonto', en: 'Subaccount' } },
      { id: 'fund-secret', label: { pl: 'Fundusz ZK', en: 'NB Fund' } }
    ]);
    assert.deepEqual(plainRes.body.requestsConfig.availablePositionPresets, [
      { id: 'pos-pub', label: { pl: 'Członek', en: 'Member' } },
      { id: 'pos-sec', label: { pl: 'Skarbnik sekcji', en: 'Section Treasurer' } },
      { id: 'pos-user', label: { pl: 'Specjalne', en: 'Special' } }
    ]);
    assert.deepEqual(plainRes.body.requestsConfig.availableSourceOfFundingPresets, [
      { id: 'fund-pub', label: { pl: 'Subkonto', en: 'Subaccount' } }
    ]);

    // Signed-in user WITHOUT REQUESTS.* / CONFIGURATIONS.REQUESTS (rules-user) does NOT get all*PresetLabels
    const rulesOnlyView = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', user: { userId: 'rules-user' } })
    );
    assert.equal(rulesOnlyView.statusCode, 200);
    assert.equal(rulesOnlyView.body.requestsConfig.allPositionPresetLabels, undefined);
    assert.equal(rulesOnlyView.body.requestsConfig.allSourceOfFundingPresetLabels, undefined);

    // Guests manager sees guestInvite* (all enabled) without raw rule arrays
    const guestsMgrRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', user: { userId: 'guests-user' } })
    );
    assert.equal(guestsMgrRes.statusCode, 200);
    assert.equal(guestsMgrRes.body.requestsConfig.positionPresets, undefined);
    assert.equal(guestsMgrRes.body.requestsConfig.sourceOfFundingPresets, undefined);
    assert.equal(guestsMgrRes.body.requestsConfig.guestInvitePositionPresets.length, 3);
    assert.equal(guestsMgrRes.body.requestsConfig.guestInviteSourceOfFundingPresets.length, 2);

    // Admin sees full rule definitions + computed views
    const adminRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', user: { userId: 'admin-1' } })
    );
    assert.equal(adminRes.statusCode, 200);
    assert.equal(adminRes.body.requestsConfig.positionPresets.length, 4);
    assert.equal(adminRes.body.requestsConfig.sourceOfFundingPresets.length, 2);

    // Non-REQUESTS editor updates rulesWarningText without wiping hidden presets or persisting computed fields
    const rulesView = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', user: { userId: 'rules-user' } })
    );
    const putRules = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'rules-user' },
        body: {
          ...rulesView.body,
          updatedAt: cfg.updatedAt,
          rulesWarningText: { pl: 'Nowy tekst', en: 'New text' }
        }
      })
    );
    assert.equal(putRules.statusCode, 200);
    const stored = env.tables.get(TEST_TABLES.configurations)!.get('1');
    assert.equal(stored.requestsConfig.positionPresets.length, 4);
    assert.equal(stored.requestsConfig.sourceOfFundingPresets.length, 2);
    assert.equal(stored.requestsConfig.availablePositionPresets, undefined);
    assert.equal(stored.requestsConfig.availableSourceOfFundingPresets, undefined);
    assert.equal(stored.requestsConfig.guestInvitePositionPresets, undefined);
    assert.equal(stored.requestsConfig.guestInviteSourceOfFundingPresets, undefined);
    assert.equal(stored.requestsConfig.allPositionPresetLabels, undefined);
    assert.equal(stored.requestsConfig.allSourceOfFundingPresetLabels, undefined);
  } finally {
    env.restore();
  }
});

test('Document export defaults, strict empty preservation, NIP checksum validation & CONFIGURATIONS.EXPORTS RBAC', async () => {
  // 1. Defaults on legacy DB record without new fields
  const legacyCfg = new Configurations({ PK: '1', administratorsIds: ['admin-1'] });
  assert.equal(legacyCfg.getExportOrganisation('pl'), 'Związek stowarzyszeń ESN Polska');
  assert.equal(legacyCfg.getExportOrganisation('en'), 'ESN Poland Federation');
  assert.equal(legacyCfg.exportOrganisationNip, '1182229216');
  assert.equal(legacyCfg.getExportPdfFooterMode(), 'PAGE_NUMBERS');
  assert.equal(legacyCfg.getExportFooterOrganisation('pl'), 'ESN Polska');
  assert.equal(legacyCfg.getExportFooterOrganisation('en'), 'ESN Poland');
  assert.equal(legacyCfg.getExportOrganisationWithNip('pl'), 'Związek stowarzyszeń ESN Polska (NIP: 118-222-92-16)');
  assert.deepEqual(legacyCfg.validate(), []);

  // 2. Intentionally cleared strings stay empty (no fallback across PL<->EN, appOrganisation, or budgetOrganisationName)
  const clearedCfg = new Configurations({
    PK: '1',
    administratorsIds: ['admin-1'],
    appOrganisation: { pl: 'App Org PL', en: 'App Org EN' },
    financesConfig: { budgetOrganisationName: { pl: 'Budzet Org PL', en: 'Budget Org EN' } },
    exportOrganisationName: { pl: 'Moja PL', en: '' },
    exportOrganisationNip: '',
    exportPdfFooterMode: 'ORGANISATION_NAME',
    exportFooterOrganisationName: { pl: '', en: 'Footer EN' }
  });
  assert.equal(clearedCfg.getExportOrganisation('pl'), 'Moja PL');
  assert.equal(clearedCfg.getExportOrganisation('en'), '');
  assert.equal(clearedCfg.exportOrganisationNip, '');
  assert.equal(clearedCfg.getExportPdfFooterMode(), 'ORGANISATION_NAME');
  assert.equal(clearedCfg.getExportFooterOrganisation('pl'), '');
  assert.equal(clearedCfg.getExportFooterOrganisation('en'), 'Footer EN');
  assert.deepEqual(clearedCfg.getMissingDocumentExportFields('pl'), ['NIP']);
  assert.deepEqual(clearedCfg.getMissingDocumentExportFields('en'), ['NAME', 'NIP']);
  assert.equal(clearedCfg.getExportOrganisationWithNip('pl'), '');
  assert.deepEqual(clearedCfg.validate(), []);

  // 3. Invalid non-empty NIP fails validation
  const badNipCfg = new Configurations({ PK: '1', administratorsIds: ['admin-1'], exportOrganisationNip: '1182229219' });
  assert.ok(badNipCfg.validate().includes('exportOrganisationNip'));

  // 4. Handler RBAC: user with ONLY CONFIGURATIONS.EXPORTS can edit export fields & organisationLogoURL, cannot edit OPTIONS/FINANCES
  const env = createMockAwsEnvironment();
  try {
    seedStandardConfigs(env, {
      customRoles: [
        {
          id: 'role_exports_only',
          name: 'Exports Editor',
          userIds: ['exports-user'],
          permissions: [AppPermission.CONFIGURATIONS.EXPORTS]
        }
      ]
    });

    const getRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({ method: 'GET', path: '/configurations', user: { userId: 'exports-user' } })
    );
    assert.equal(getRes.statusCode, 200);

    const validPut = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'exports-user' },
        body: {
          ...getRes.body,
          exportOrganisationName: { pl: 'Nowa Nazwa PL', en: '' },
          exportOrganisationNip: '525-241-23-48',
          exportPdfFooterMode: 'ORGANISATION_NAME',
          exportFooterOrganisationName: { pl: '', en: 'ESN Footer' },
          organisationLogoURL: 'https://cdn.example.com/images/dev/new-logo.png'
        }
      })
    );
    assert.equal(validPut.statusCode, 200);
    assert.equal(validPut.body.exportOrganisationNip, '5252412348');
    assert.equal(validPut.body.exportPdfFooterMode, 'ORGANISATION_NAME');
    assert.deepEqual(validPut.body.exportFooterOrganisationName, { pl: '', en: 'ESN Footer' });
    assert.equal(validPut.body.organisationLogoURL, 'https://cdn.example.com/images/dev/new-logo.png');

    // Trying to edit appOrganisation (OPTIONS) with EXPORTS-only permission -> 403
    const forbiddenPut = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'exports-user' },
        body: {
          ...validPut.body,
          appOrganisation: { pl: 'Hacked App Org', en: 'Hacked App Org' }
        }
      })
    );
    assert.equal(forbiddenPut.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('sourceOfFundingPresets inherit access from linked positionPresets (OR, disabled, PUBLIC, guest isolation, validation, API resolution)', async () => {
  const positionPresets = [
    {
      id: 'pos-treasurer',
      label: { pl: 'Skarbnik sekcji', en: 'Section Treasurer' },
      enabled: true,
      visibility: 'RESTRICTED' as const,
      rolePatterns: ['*:section-treasurer'],
      usernames: ['explicit.pos']
    },
    {
      id: 'pos-hidden',
      label: { pl: 'Ukryte stanowisko', en: 'Hidden Position' },
      enabled: false,
      visibility: 'RESTRICTED' as const,
      rolePatterns: ['*:section-active_member'],
      usernames: []
    },
    {
      id: 'pos-public',
      label: { pl: 'Członek', en: 'Member' },
      enabled: true,
      visibility: 'PUBLIC' as const
    }
  ];

  const fundByPos = {
    id: 'fund-by-pos',
    label: { pl: 'Fundusz skarbników', en: 'Treasurers Fund' },
    enabled: true,
    visibility: 'RESTRICTED' as const,
    rolePatterns: [],
    usernames: [],
    positionPresetIds: ['pos-treasurer']
  };
  const fundOrDirect = {
    id: 'fund-or-direct',
    label: { pl: 'Fundusz OR', en: 'OR Fund' },
    enabled: true,
    visibility: 'RESTRICTED' as const,
    rolePatterns: ['PL:country-treasurer'],
    usernames: [],
    positionPresetIds: ['pos-treasurer']
  };
  const fundByHidden = {
    id: 'fund-by-hidden',
    label: { pl: 'Fundusz ukryty', en: 'Hidden Fund' },
    enabled: true,
    visibility: 'RESTRICTED' as const,
    rolePatterns: [],
    usernames: [],
    positionPresetIds: ['pos-hidden']
  };
  const fundByPublic = {
    id: 'fund-by-public',
    label: { pl: 'Fundusz z publicznego', en: 'Public-linked Fund' },
    enabled: true,
    visibility: 'RESTRICTED' as const,
    rolePatterns: [],
    usernames: [],
    positionPresetIds: ['pos-public']
  };

  // Role inherited from linked position
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL-WAW:section-treasurer'] }, fundByPos, positionPresets),
    true
  );
  // Username inherited from linked position
  assert.equal(
    matchesFieldPreset({ extendedRoles: [], preferredUsername: 'explicit.pos' }, fundByPos, positionPresets),
    true
  );
  // User without linked position access denied
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL-WAW:section-active_member'], preferredUsername: 'other' }, fundByPos, positionPresets),
    false
  );
  // OR with direct rule
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL:country-treasurer'] }, fundOrDirect, positionPresets),
    true
  );
  // Disabled linked position grants NO access
  assert.equal(
    matchesFieldPreset({ extendedRoles: ['PL-WAW:section-active_member'] }, fundByHidden, positionPresets),
    false
  );
  // PUBLIC linked position grants signed-in user, NOT guest
  assert.equal(
    matchesFieldPreset({ extendedRoles: [] }, fundByPublic, positionPresets),
    true
  );
  assert.equal(
    matchesFieldPreset({ isGuest: true }, fundByPublic, positionPresets),
    false
  );

  // cleanFieldPresetOption strips positionPresetIds on positionPresets
  const cleanedCfg = new Configurations({
    PK: '1',
    requestsConfig: {
      maxDocumentsPerRequest: 30,
      maxFinancialAmount: 10000000,
      positionPresets: [
        {
          id: 'pos-a',
          label: { pl: 'Pos A', en: '' },
          enabled: true,
          visibility: 'RESTRICTED',
          rolePatterns: ['*:section-treasurer'],
          positionPresetIds: ['pos-b']
        }
      ],
      sourceOfFundingPresets: [
        {
          id: 'fund-ok',
          label: { pl: 'OK', en: '' },
          enabled: true,
          visibility: 'RESTRICTED',
          rolePatterns: [],
          usernames: [],
          positionPresetIds: ['pos-a']
        },
        {
          id: 'fund-bad-ref',
          label: { pl: 'BadRef', en: '' },
          enabled: true,
          visibility: 'RESTRICTED',
          rolePatterns: [],
          usernames: [],
          positionPresetIds: ['does-not-exist']
        },
        {
          id: 'fund-empty',
          label: { pl: 'Empty', en: '' },
          enabled: true,
          visibility: 'RESTRICTED',
          rolePatterns: [],
          usernames: [],
          positionPresetIds: []
        }
      ]
    }
  });
  assert.equal(cleanedCfg.requestsConfig.positionPresets?.[0].positionPresetIds, undefined);
  const errs = cleanedCfg.validate();
  assert.ok(errs.includes('requestsConfig.sourceOfFundingPresets.positionPresetIds'));
  assert.ok(errs.includes('requestsConfig.sourceOfFundingPresets.rules'));

  // Valid config with funding preset using ONLY positionPresetIds passes validate()
  const validOnlyPos = new Configurations({
    PK: '1',
    requestsConfig: {
      maxDocumentsPerRequest: 30,
      maxFinancialAmount: 10000000,
      positionPresets,
      sourceOfFundingPresets: [fundByPos]
    }
  });
  assert.equal(
    validOnlyPos.validate().filter(e => e.startsWith('requestsConfig.sourceOfFundingPresets')).length,
    0
  );

  // Disabled RESTRICTED presets (e.g. vacant positions/sources) may have empty rules
  const vacantHiddenPos = {
    id: 'pos-vacant',
    label: { pl: 'Wakat', en: 'Vacant' },
    enabled: false,
    visibility: 'RESTRICTED' as const,
    rolePatterns: [],
    usernames: []
  };
  const vacantHiddenFund = {
    id: 'fund-vacant',
    label: { pl: 'Ukryte źródło', en: 'Hidden source' },
    enabled: false,
    visibility: 'RESTRICTED' as const,
    rolePatterns: [],
    usernames: [],
    positionPresetIds: []
  };
  const validHiddenEmpty = new Configurations({
    PK: '1',
    requestsConfig: {
      maxDocumentsPerRequest: 30,
      maxFinancialAmount: 10000000,
      positionPresets: [vacantHiddenPos],
      sourceOfFundingPresets: [vacantHiddenFund]
    }
  });
  assert.equal(
    validHiddenEmpty.validate().filter(e => e.includes('.rules')).length,
    0
  );
  assert.equal(matchesFieldPreset({ extendedRoles: ['PL:country-treasurer'] }, vacantHiddenPos), false);
  assert.equal(matchesFieldPreset({ extendedRoles: ['PL:country-treasurer'] }, vacantHiddenFund), false);

  // GET /configurations resolves availableSourceOfFundingPresets using positionPresets and hides raw rules
  const env = createMockAwsEnvironment();
  try {
    seedStandardConfigs(env, {
      requestsConfig: {
        maxDocumentsPerRequest: 30,
        maxFinancialAmount: 10000000,
        positionPresets,
        sourceOfFundingPresets: [fundByPos, fundByHidden]
      }
    });
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'treasurer-1',
        email: 'tr@esn.pl',
        preferredUsername: 'tr1',
        extendedRoles: ['PL-WAW:section-treasurer'],
        roles: ['section-treasurer']
      },
      {
        userId: 'member-1',
        email: 'mem@esn.pl',
        preferredUsername: 'mem1',
        extendedRoles: ['PL-WAW:section-active_member'],
        roles: ['section-active_member']
      }
    ]);

    const trRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'GET',
        path: '/configurations',
        user: {
          userId: 'treasurer-1',
          email: 'tr@esn.pl',
          preferredUsername: 'tr1',
          extendedRoles: ['PL-WAW:section-treasurer'],
          roles: ['section-treasurer']
        }
      })
    );
    assert.equal(trRes.statusCode, 200);
    assert.equal(trRes.body.requestsConfig.sourceOfFundingPresets, undefined);
    assert.deepEqual(
      (trRes.body.requestsConfig.availableSourceOfFundingPresets || []).map((e: any) => e.id),
      ['fund-by-pos']
    );

    const memRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'GET',
        path: '/configurations',
        user: {
          userId: 'member-1',
          email: 'mem@esn.pl',
          preferredUsername: 'mem1',
          extendedRoles: ['PL-WAW:section-active_member'],
          roles: ['section-active_member']
        }
      })
    );
    assert.equal(memRes.statusCode, 200);
    assert.deepEqual(memRes.body.requestsConfig.availableSourceOfFundingPresets || [], []);
  } finally {
    env.restore();
  }
});
