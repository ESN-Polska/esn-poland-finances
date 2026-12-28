import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { handler as subledgersHandler } from '../src/handlers/financialSubledgers';
import { handler as budgetsHandler } from '../src/handlers/budgets';

import {
  AppPermission,
  Configurations,
  CustomRole,
  isGuestInvitationExpired,
  isValidConfiguredIban,
  normalizeIsoUtcTimestamp
} from '../src/models/configurations.model';
import { User } from '../src/models/user.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { MeetingRecord } from '../src/models/subledgers.model';
import { sanitizeAccessStatisticsUser } from '../src/models/access-statistics.util';
import {
  canReadSubledgerType,
  isTokenRevokedByTimestamp,
  isUserBlocked
} from '../src/services/controllerAuth';
import {
  isSubBudgetVisibleInPortal,
  replacePendingNicknameWithUserId,
  resolveViewerHandlesToUserIds,
  userHasSectionAccess,
  userHasSubBudgetAccess
} from '../src/services/assignedBudgetsAccess';
import {
  doesDelegationBelongToSection,
  doesDelegationBelongToSubBudget,
  doesDocumentBelongToSection,
  doesDocumentBelongToSubBudget
} from '../src/services/linkedContextItems';
import {
  generateGuestToken,
  hashGuestToken,
  verifyGuestTokenHash
} from '../src/services/guestToken';
import {
  closedYearsContainS3Key,
  getUserUploadOwnerTag,
  isS3KeyUploadedByUser
} from '../src/services/attachmentCleanup';
import {
  signOcrJobToken,
  verifyOcrJobToken
} from '../src/services/documentOcrService';
import { DEFAULT_JWT_EXPIRE_TIME } from '../src/services/jwtAuth';

test('[SEC-04] Role assignment and blocklist match strictly by immutable userId, never nickname/preferredUsername', () => {
  const configs = new Configurations({
    administratorsIds: ['real-admin-sub'],
    managersIds: ['real-manager-sub'],
    auditorsIds: ['real-auditor-sub'],
    blockedUserIds: ['blocked-sub'],
    customRoles: [
      {
        id: 'role-1',
        name: 'Finance Viewer',
        userIds: ['real-custom-sub'],
        permissions: [AppPermission.FINANCES.VIEW_ALL],
        extendedRolePatterns: []
      } as CustomRole
    ]
  });

  // Attacker changes nickname/preferredUsername to match admin/manager/auditor/custom IDs
  const spoofedUser = new User({
    userId: 'attacker-sub',
    nickname: 'real-admin-sub',
    preferredUsername: 'real-custom-sub'
  });
  User.applyConfigurationPermissions(spoofedUser, configs);
  assert.strictEqual(spoofedUser.isAdministrator, false);
  assert.strictEqual(spoofedUser.isManager, false);
  assert.strictEqual(spoofedUser.isAuditor, false);
  assert.deepStrictEqual(spoofedUser.customRoleIds, []);
  assert.deepStrictEqual(spoofedUser.permissions, []);

  // Legitimate admin matched by userId
  const realAdmin = new User({
    userId: 'real-admin-sub',
    nickname: 'changed-nick'
  });
  User.applyConfigurationPermissions(realAdmin, configs);
  assert.strictEqual(realAdmin.isAdministrator, true);

  // Blocked user cannot evade block by changing nickname, and innocent user with matching nickname is not blocked
  assert.strictEqual(
    isUserBlocked({ userId: 'blocked-sub' }, configs),
    true
  );
  assert.strictEqual(
    isUserBlocked({ userId: 'other-sub' }, configs),
    false
  );
});

test('[SEC-07 / CON-10] isAuditorOnly remains true with read-only custom roles and false with write permissions; Manager fallback rejects unknown strings', () => {
  const configs = new Configurations({
    administratorsIds: ['admin-sub'],
    managersIds: ['manager-sub'],
    auditorsIds: ['auditor-ro', 'auditor-rw'],
    customRoles: [
      {
        id: 'ro-role',
        name: 'Extra Read Only',
        userIds: ['auditor-ro'],
        permissions: [AppPermission.FINANCES.SUMMARY, AppPermission.HOME.STATISTICS],
        extendedRolePatterns: []
      } as CustomRole,
      {
        id: 'rw-role',
        name: 'Requests Manager',
        userIds: ['auditor-rw'],
        permissions: [AppPermission.REQUESTS.MANAGE],
        extendedRolePatterns: []
      } as CustomRole
    ]
  });

  const auditorWithReadOnlyCustom = new User({ userId: 'auditor-ro' });
  User.applyConfigurationPermissions(auditorWithReadOnlyCustom, configs);
  assert.strictEqual(auditorWithReadOnlyCustom.isAuditor, true);
  assert.strictEqual(auditorWithReadOnlyCustom.isAuditorOnly, true);

  const auditorWithWriteCustom = new User({ userId: 'auditor-rw' });
  User.applyConfigurationPermissions(auditorWithWriteCustom, configs);
  assert.strictEqual(auditorWithWriteCustom.isAuditor, true);
  assert.strictEqual(auditorWithWriteCustom.isAuditorOnly, false);

  const manager = new User({ userId: 'manager-sub' });
  User.applyConfigurationPermissions(manager, configs);
  assert.strictEqual(manager.isManager, true);
  assert.strictEqual(manager.hasPermission(AppPermission.FINANCES.MANAGE), true);
  assert.strictEqual(manager.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS), false);
  assert.strictEqual(manager.hasPermission('nonexistent.arbitrary.permission'), false);
});

test('[SEC-06] userHasSectionAccess prevents cross-section bypass via wildcard customSectionRolePatterns', () => {
  const configs = new Configurations({
    sectionPortalConfig: {
      enabled: true,
      allowedSectionRoles: ['section-president'],
      customSectionRolePatterns: ['PL-*:section-custom', 'PL*:section-wildcard', 'PL:country-auditor']
    }
  });

  const warsawUser = new User({
    userId: 'u1',
    extendedRoles: ['PL-WAR-SGH:section-custom']
  });
  // Allowed for own section PL-WAR-SGH
  assert.strictEqual(userHasSectionAccess(warsawUser, 'PL-WAR-SGH', configs), true);
  // Blocked for another Polish section PL-WROC-PWR!
  assert.strictEqual(userHasSectionAccess(warsawUser, 'PL-WROC-PWR', configs), false);

  const wildcardUser = new User({
    userId: 'u2',
    extendedRoles: ['PL-WAR-SGH:section-wildcard']
  });
  assert.strictEqual(userHasSectionAccess(wildcardUser, 'PL-WROC-PWR', configs), false);

  const countryAuditor = new User({
    userId: 'u3',
    extendedRoles: ['PL:country-auditor']
  });
  assert.strictEqual(userHasSectionAccess(countryAuditor, 'PL-WROC-PWR', configs), true);
  assert.strictEqual(userHasSectionAccess(countryAuditor, 'DE-BER-HUB', configs), false);
});

test('[SEC-01] assigned_context predicates enforce strict item-to-context ownership', () => {
  const sectionDoc = new DocumentRecord({
    id: 'doc-1',
    year: 2026,
    documentType: 'COST',
    status: 'BOOKED',
    issuedOn: '2026-03-10',
    codeAllocations: [{ code: 'PL-WAR-SGH', linkedCode: 'PL-WAR-SGH', amount: 100 }]
  });
  assert.strictEqual(doesDocumentBelongToSection(sectionDoc, 'PL-WAR-SGH'), true);
  assert.strictEqual(doesDocumentBelongToSection(sectionDoc, 'PL-WROC-PWR'), false);

  const delegation = {
    id: 'del-1',
    year: 2026,
    subledgerType: 'delegations',
    expensesBudgetCode: 'PL-WAR-SGH',
    costsAmount: 250
  };
  assert.strictEqual(doesDelegationBelongToSection(delegation, 'PL-WAR-SGH'), true);
  assert.strictEqual(doesDelegationBelongToSection(delegation, 'PL-WROC-PWR'), false);
  // Non-delegation subledger record must be rejected
  assert.strictEqual(
    doesDelegationBelongToSection({ ...delegation, subledgerType: 'advances' }, 'PL-WAR-SGH'),
    false
  );

  const meeting = new MeetingRecord({
    id: 'mtg-1',
    year: 2026,
    subBudgetKind: 'EVENT',
    code: 'NP-2026',
    status: 'OPEN'
  });
  const matchingDoc = new DocumentRecord({
    id: 'doc-2',
    year: 2026,
    documentType: 'COST',
    status: 'BOOKED',
    issuedOn: '2026-04-01',
    codeAllocations: [{ code: 'NP-2026', linkedCode: 'NP-2026', amount: 500 }]
  });
  assert.strictEqual(doesDocumentBelongToSubBudget(matchingDoc, meeting), true);
  assert.strictEqual(doesDocumentBelongToSubBudget(sectionDoc, meeting), false);

  const matchingDel = {
    id: 'del-2',
    year: 2026,
    subledgerType: 'delegations',
    expensesBudgetCode: 'NP-2026',
    expensesAmount: 100
  };
  assert.strictEqual(doesDelegationBelongToSubBudget(matchingDel, meeting), true);
  assert.strictEqual(doesDelegationBelongToSubBudget(delegation, meeting), false);
});

test('[SEC-08 / SEC-14] Cryptographic guest tokens use SHA-256 constant-time verification and access statistics omit guestInvitationId', () => {
  const { rawToken, tokenHash } = generateGuestToken();
  assert.ok(rawToken.length >= 40);
  assert.strictEqual(tokenHash, hashGuestToken(rawToken));
  assert.strictEqual(verifyGuestTokenHash(rawToken, tokenHash), true);
  assert.strictEqual(verifyGuestTokenHash(`${rawToken}x`, tokenHash), false);
  assert.strictEqual(verifyGuestTokenHash(rawToken, 'not-a-valid-sha256'), false);

  const sanitized = sanitizeAccessStatisticsUser({
    userId: 'guest_12345',
    isGuest: true,
    guestInvitationId: 'secret-id-should-not-leak',
    guestPurpose: 'Conference'
  });
  assert.strictEqual('guestInvitationId' in sanitized, false);
  assert.strictEqual(sanitized.guestPurpose, 'Conference');
});

test('[SEC-10] JWT default TTL is 24h and tokensValidAfter revokes prior sessions including admins', () => {
  assert.strictEqual(DEFAULT_JWT_EXPIRE_TIME, '24h');
  const revokedAt = '2026-12-18T12:00:00.000Z';
  const beforeIat = Math.floor(new Date('2026-12-18T11:59:00.000Z').getTime() / 1000);
  const afterIat = Math.floor(new Date('2026-12-18T12:01:00.000Z').getTime() / 1000);

  assert.strictEqual(isTokenRevokedByTimestamp(revokedAt, beforeIat), true);
  assert.strictEqual(isTokenRevokedByTimestamp(revokedAt, afterIat), false);
  assert.strictEqual(isTokenRevokedByTimestamp(undefined, beforeIat), false);
});

test('[SEC-19 / SEC-21] Private upload owner prefixes and HMAC-bound OCR job tokens prevent key hijacking', () => {
  const tag = getUserUploadOwnerTag('user-sub-1');
  const key = `documents/dev/u_${tag}/invoice_1234.pdf`;
  assert.strictEqual(isS3KeyUploadedByUser(key, 'dev', 'user-sub-1'), true);
  assert.strictEqual(isS3KeyUploadedByUser(key, 'dev', 'user-sub-2'), false);
  assert.strictEqual(isS3KeyUploadedByUser(key, 'prod', 'user-sub-1'), false);

  const secret = 'test-hmac-secret';
  const token = signOcrJobToken('job-abc-123', key, secret);
  assert.strictEqual(verifyOcrJobToken(token, key, secret), 'job-abc-123');
  assert.strictEqual(verifyOcrJobToken(token, 'documents/dev/other.pdf', secret), null);
  assert.strictEqual(verifyOcrJobToken(`${token}tampered`, key, secret), null);
});

test('[SEC-27 / SEC-29 / CON-07 / CON-09] Closed-year S3 scope, ReDoS collapse, inactive sub-budget visibility, and pattern validation', () => {
  const configs = new Configurations({
    administratorsIds: ['admin-1'],
    appLogoURL: 'https://media.example.com/documents/prod/secret.pdf',
    financesConfig: {
      closedYears: {
        '2025': {
          isClosed: true,
          financialStatementAttachments: [{ s3Key: 'documents/prod/statement_2025.pdf' }]
        }
      }
    } as any,
    budgetPortalConfig: {
      enabled: true,
      globalViewerRolePatterns: ['PL:country-treasurer'],
      showInactiveSubBudgets: false
    },
    sectionPortalConfig: {
      enabled: true,
      allowedSectionRoles: ['section-treasurer'],
      customSectionRolePatterns: ['invalid pattern with spaces!']
    }
  });

  // SEC-27: closedYearsContainS3Key must not match unrelated config fields
  assert.strictEqual(closedYearsContainS3Key(configs, 'documents/prod/statement_2025.pdf'), true);
  assert.strictEqual(closedYearsContainS3Key(configs, 'documents/prod/secret.pdf'), false);

  // CON-07: settled sub-budget hidden when showInactiveSubBudgets === false
  const settledEvent = new MeetingRecord({ subBudgetKind: 'EVENT', status: 'SETTLED', isActive: true });
  const openEvent = new MeetingRecord({ subBudgetKind: 'EVENT', status: 'OPEN', isActive: true });
  assert.strictEqual(isSubBudgetVisibleInPortal(settledEvent, configs), false);
  assert.strictEqual(isSubBudgetVisibleInPortal(openEvent, configs), true);

  // CON-09: invalid customSectionRolePatterns flagged by Configurations.validate()
  const errors = configs.validate();
  assert.ok(errors.includes('sectionPortalConfig.customSectionRolePatterns'));

  // SEC-29: repeated wildcards do not cause catastrophic backtracking
  const user = new User({ userId: 'u', extendedRoles: ['a'.repeat(40) + ':section-member'] });
  const start = Date.now();
  assert.strictEqual(User.matchesRolePattern(user, '********a********:section-nonexistent'), false);
  assert.ok(Date.now() - start < 200);
});

test('[REM-01 / REM-05 / REM-06 / REM-08 / REG-02] CDK IAM UpdateItem on users, redacted config guard, My Budget userId-only, UTC expiry & IBAN validation, FINANCES.EXPORT subledgers', () => {
  // [REM-01] Verify deploy/api-stack.ts grants configurations Lambda dynamodb:UpdateItem on users table
  const apiStackSource = fs.readFileSync(path.resolve(__dirname, '../deploy/api-stack.ts'), 'utf8');
  assert.match(
    apiStackSource,
    /functions\['configurations'\][\s\S]{0,250}dynamodb:UpdateItem[\s\S]{0,200}ddbTables\['users'\]/
  );

  // [REM-05] Redacted frontend Configurations (_hasRoleDefinitions === false) never wipes non-guest permissions
  const partialUser = new User({
    userId: 'partial-1',
    permissions: [AppPermission.HOME.TEXT],
    customRoleIds: ['role-home']
  });
  const redactedCfg = new Configurations({ PK: '1' }) as any;
  redactedCfg._hasRoleDefinitions = false;
  User.applyConfigurationPermissions(partialUser, redactedCfg);
  assert.deepStrictEqual(partialUser.permissions, [AppPermission.HOME.TEXT]);
  assert.deepStrictEqual(partialUser.customRoleIds, ['role-home']);

  // [REM-06] My Budget viewerUsernames matches strictly by userId, never nickname/preferredUsername
  const meeting = new MeetingRecord({
    id: 'm1',
    name: 'NP',
    viewerUsernames: ['victim_handle'],
    isActive: true
  });
  const imposter = new User({
    userId: 'imposter-sub-999',
    nickname: 'victim_handle',
    preferredUsername: 'victim_handle'
  });
  const realViewer = new User({
    userId: 'victim_handle',
    nickname: 'other_nick'
  });
  assert.strictEqual(userHasSubBudgetAccess(imposter, meeting, new Configurations({ PK: '1' })), false);
  assert.strictEqual(userHasSubBudgetAccess(realViewer, meeting, new Configurations({ PK: '1' })), true);

  // [REM-08] Guest expiration handles offsets and fails closed on garbage strings
  assert.strictEqual(isGuestInvitationExpired({ status: 'ACTIVE', expiresAt: 'never' }), true);
  assert.strictEqual(
    isGuestInvitationExpired(
      { status: 'ACTIVE', expiresAt: '2026-06-15T11:30:00+02:00' },
      Date.parse('2026-06-15T10:00:00.000Z')
    ),
    true
  );
  assert.strictEqual(normalizeIsoUtcTimestamp('2026-06-15T14:00:00+02:00'), '2026-06-15T12:00:00.000Z');
  assert.strictEqual(normalizeIsoUtcTimestamp('not-a-date'), null);

  // [REM-10.7] Configured bankAccounts IBAN/SWIFT validation
  assert.strictEqual(isValidConfiguredIban('PL61109010140000071219812874'), true);
  assert.strictEqual(isValidConfiguredIban('PL00109010140000071219812874'), false);
  const badBankCfg = new Configurations({
    financesConfig: {
      bankAccounts: {
        primaryPlnIban: 'PL001234',
        swiftBic: 'BAD'
      }
    }
  });
  const bankErrors = badBankCfg.validate();
  assert.ok(bankErrors.includes('financesConfig.bankAccounts.primaryPlnIban'));
  assert.ok(bankErrors.includes('financesConfig.bankAccounts.swiftBic'));

  // [REG-02 / Scoped RBAC] Bare FINANCES.EXPORT or Cash-only cannot read unpermitted subledgers; VIEW_ALL + EXPORT can read all
  const bareExportUser = new User({ userId: 'exp-bare', permissions: [AppPermission.FINANCES.EXPORT] });
  const cashierUser = new User({
    userId: 'cashier-1',
    permissions: [
      AppPermission.FINANCES.TRANSACTIONS_CASH,
      AppPermission.FINANCES.MANAGE,
      AppPermission.FINANCES.EXPORT
    ]
  });
  const exportUser = new User({
    userId: 'exp-1',
    permissions: [AppPermission.FINANCES.VIEW_ALL, AppPermission.FINANCES.EXPORT]
  });
  for (const st of [
    'reconciliation',
    'summary_counters',
    'sections',
    'meetings',
    'advances',
    'delegations',
    'transfers',
    'deposits',
    'compensations'
  ]) {
    assert.strictEqual(canReadSubledgerType(bareExportUser, st), false, `Expected bare FINANCES.EXPORT NOT to read ${st}`);
    assert.strictEqual(canReadSubledgerType(cashierUser, st), false, `Expected Cashier NOT to read ${st}`);
    assert.strictEqual(canReadSubledgerType(exportUser, st), true, `Expected VIEW_ALL + EXPORT to read ${st}`);
  }

  // Empty/missing guest expiresAt fails closed
  assert.strictEqual(isGuestInvitationExpired({ status: 'ACTIVE', expiresAt: '' }), true);
  assert.strictEqual(isGuestInvitationExpired({ status: 'ACTIVE' }), true);

  // login.ts downloadAvatar disables HTTP redirects (SSRF defense)
  const loginSource = fs.readFileSync(path.resolve(__dirname, '../src/handlers/login.ts'), 'utf8');
  assert.equal((loginSource.match(/maxRedirects:\s*0/g) || []).length >= 2, true);

  // configurations.ts deleteOldS3File enforces public stage prefixes only (never private documents/)
  const configSource = fs.readFileSync(path.resolve(__dirname, '../src/handlers/configurations.ts'), 'utf8');
  const deleteOldMatch = configSource.match(/private async deleteOldS3File[\s\S]*?\n  \}/);
  assert.ok(deleteOldMatch);
  assert.doesNotMatch(deleteOldMatch![0], /`documents\/\$\{STAGE\}\//);
  assert.match(deleteOldMatch![0], /public-documents\/\$\{STAGE\}\//);
  assert.match(deleteOldMatch![0], /images\/\$\{STAGE\}\//);

  // login.ts deleteS3Avatar scopes strictly to avatars/${stage}/ and blocks traversal characters
  const deleteAvatarMatch = loginSource.match(/private async deleteS3Avatar[\s\S]*?\n  \}/);
  assert.ok(deleteAvatarMatch);
  assert.match(deleteAvatarMatch![0], /avatars\/\$\{stage\}\//);
  assert.match(deleteAvatarMatch![0], /includes\('\.\.'\)/);
  assert.match(deleteAvatarMatch![0], /includes\('\\\\'\)/);

  // login.ts downloadAvatar caps response size and rejects unrecognized content types
  assert.equal((loginSource.match(/maxContentLength:\s*maxAvatarBytes/g) || []).length >= 2, true);
  assert.match(loginSource, /if \(!ext \|\| !mimeType\)/);

  // githubContributors.ts restricts Link pagination nextURL to https://api.github.com/
  const ghSource = fs.readFileSync(path.resolve(__dirname, '../src/services/githubContributors.ts'), 'utf8');
  assert.match(ghSource, /startsWith\('https:\/\/api\.github\.com\/'\)/);

  // configurations.ts testEmailTemplate does not leak raw SES error.message
  const testEmailMatch = configSource.match(/private async testEmailTemplate[\s\S]*?\n  \}/);
  assert.ok(testEmailMatch);
  assert.doesNotMatch(testEmailMatch![0], /Sending failed: \$\{error\?\.message/);
  assert.match(testEmailMatch![0], /throw new HandledError\('Sending test email failed'\)/);
});

test('Pending sub-budget viewer nicknames resolve to immutable userId on save and first login while preserving strict runtime A3 matching', () => {
  const uidA = '11111111-1111-4111-8111-111111111111';
  const uidB = '22222222-2222-4222-8222-222222222222';
  const uidC = '33333333-3333-4333-8333-333333333333';
  const existingUsers = [
    { userId: uidA, nickname: 'alice_nick', preferredUsername: 'alice.pref', isGuest: false },
    { userId: uidB, nickname: 'dup_nick', preferredUsername: 'bob_pref', isGuest: false },
    { userId: uidC, nickname: 'dup_nick', preferredUsername: 'carol_pref', isGuest: false },
    { userId: 'guest_abc', nickname: 'guest_nick', preferredUsername: 'guest_nick', isGuest: true }
  ];

  // Existing unique nickname/preferredUsername resolves immediately; unknown, ambiguous, and guest aliases stay untouched
  const resolved = resolveViewerHandlesToUserIds(
    ['@ALICE_NICK', 'dup_nick', 'future_user', 'guest_nick', uidA],
    existingUsers
  );
  assert.deepStrictEqual(resolved, [uidA, 'dup_nick', 'future_user', 'guest_nick']);

  // Runtime access still strictly rejects nickname matches (A3 intact)
  const pendingMeeting = new MeetingRecord({
    id: 'm-pending',
    name: 'Pending Sub-Budget',
    viewerUsernames: ['future_user'],
    isActive: true
  });
  const futureUserObj = new User({
    userId: '44444444-4444-4444-8444-444444444444',
    nickname: 'future_user',
    preferredUsername: 'future_user'
  });
  assert.strictEqual(userHasSubBudgetAccess(futureUserObj, pendingMeeting, new Configurations({ PK: '1' })), false);

  // First login replaces pending non-UUID nickname with immutable userId and deduplicates
  const firstLoginRes = replacePendingNicknameWithUserId(
    [uidA, 'future_user', '@Future_User', uidB],
    {
      userId: '44444444-4444-4444-8444-444444444444',
      isGuest: false,
      aliases: ['future_user']
    }
  );
  assert.strictEqual(firstLoginRes.changed, true);
  assert.deepStrictEqual(firstLoginRes.next, [uidA, '44444444-4444-4444-8444-444444444444', uidB]);

  // Existing UUID entries are never overwritten; guests never replace pending handles
  const noOverwrite = replacePendingNicknameWithUserId([uidA], {
    userId: '44444444-4444-4444-8444-444444444444',
    isGuest: false,
    aliases: [uidA]
  });
  assert.strictEqual(noOverwrite.changed, false);
  assert.deepStrictEqual(noOverwrite.next, [uidA]);

  const guestBlocked = replacePendingNicknameWithUserId(['future_user'], {
    userId: 'guest_999',
    isGuest: true,
    aliases: ['future_user']
  });
  assert.strictEqual(guestBlocked.changed, false);
  assert.deepStrictEqual(guestBlocked.next, ['future_user']);

  // Verify login.ts restricts resolution to first login (!existingUserRecord && !user.isGuest) with conditional update
  const loginSource = fs.readFileSync(path.resolve(__dirname, '../src/handlers/login.ts'), 'utf8');
  assert.match(loginSource, /if \(!existingUserRecord && !user\.isGuest\)/);
  assert.match(loginSource, /ConditionExpression:\s*'attribute_exists\(id\) AND viewerUsernames = :expected'/);

  // Verify api-stack.ts grants login -> financial_subledgers and financialSubledgers -> users read
  const apiStackSource = fs.readFileSync(path.resolve(__dirname, '../deploy/api-stack.ts'), 'utf8');
  assert.match(apiStackSource, /grantTables\('login', \[\], \['configurations', 'users', 'financial_subledgers'\]\)/);
  assert.match(apiStackSource, /grantTables\('financialSubledgers', \[[^\]]*'users'[^\]]*\]/);

  // Verify configurations.ts resolves existing non-UUID handles on PUT without enabling TOFU on privileged roles
  const configSource = fs.readFileSync(path.resolve(__dirname, '../src/handlers/configurations.ts'), 'utf8');
  assert.match(configSource, /await this\.resolveConfigUserHandlesToUserIds\(newConfigurations\)/);
  assert.match(configSource, /const hasNonUuidHandle = allLists\.some/);
  const resolveFnMatch = loginSource.match(/private async resolvePendingSubBudgetViewers[\s\S]*?\n  \}/);
  assert.ok(resolveFnMatch);
  assert.doesNotMatch(resolveFnMatch![0], /administratorsIds|managersIds|auditorsIds|blockedUserIds|customRoles/);
});

test('Pre-release audit regressions: cashflowTransactions IAM read tables, scoped financialSubledgers RBAC, budgets openingBalancesOnly DRAFT guard, and i18n en/pl parity', async () => {
  // 1. deploy/api-stack.ts includes document_inbox and financial_requests in cashflowTransactions read tables
  const apiStackSource = fs.readFileSync(path.resolve(__dirname, '../deploy/api-stack.ts'), 'utf8');
  const cashflowGrantMatch = apiStackSource.match(/grantTables\(\s*'cashflowTransactions'[\s\S]*?\)/);
  assert.ok(cashflowGrantMatch, 'cashflowTransactions grantTables call must exist in api-stack.ts');
  assert.match(cashflowGrantMatch![0], /'document_inbox'/);
  assert.match(cashflowGrantMatch![0], /'financial_requests'/);

  // 2 & 3. Scoped financialSubledgers writer & budgets openingBalancesOnly guard
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-06-01T10:00:00.000Z',
        administratorsIds: ['admin-1'],
        managersIds: [],
        auditorsIds: [],
        customRoles: [
          {
            id: 'role_grants_writer',
            name: 'Grants Scoped Writer',
            userIds: ['grants-writer'],
            permissions: [AppPermission.FINANCES.MANAGE, AppPermission.FINANCES.GRANTS],
            extendedRolePatterns: []
          },
          {
            id: 'role_finances_manage_only',
            name: 'Finances Manage Only',
            userIds: ['ob-manager'],
            permissions: [AppPermission.FINANCES.MANAGE],
            extendedRolePatterns: []
          }
        ],
        financesConfig: { closedYears: {} }
      }
    ]);
    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'adv_existing_1',
        subledgerType: 'advances',
        year: 2026,
        advanceNumber: '01/2026',
        recipientName: 'Jan Kowalski',
        payoutGrossAmount: 500,
        currency: 'PLN'
      }
    ]);

    // Scoped writer (FINANCES.MANAGE + FINANCES.GRANTS, no VIEW_ALL) succeeds (200) on PUT and DELETE /financial-subledgers/grants
    const putGrantRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: { userId: 'grants-writer' },
        body: {
          id: 'grant_scoped_1',
          year: 2026,
          code: 'SCOPED-2026',
          name: 'Scoped Grant',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
          currency: 'PLN',
          status: 'OPEN',
          budgetItems: [],
          payoutTxLinks: []
        }
      })
    );
    assert.equal(putGrantRes.statusCode, 200);
    assert.equal(putGrantRes.body.id, 'grant_scoped_1');

    // Cross-subledgerType overwrite rejected with 403
    const crossTypePut = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/grants',
        pathParameters: { type: 'grants' },
        user: { userId: 'grants-writer' },
        body: {
          id: 'adv_existing_1',
          year: 2026,
          code: 'HIJACK',
          name: 'Hijack Advance',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
          currency: 'PLN',
          status: 'OPEN'
        }
      })
    );
    assert.equal(crossTypePut.statusCode, 403);

    // Scoped grants writer gets 403 on other subledger types (advances)
    const otherTypePut = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers/advances',
        pathParameters: { type: 'advances' },
        user: { userId: 'grants-writer' },
        body: {
          id: 'adv_denied_1',
          year: 2026,
          advanceNumber: '99/2026',
          recipientName: 'Denied',
          payoutGrossAmount: 100
        }
      })
    );
    assert.equal(otherTypePut.statusCode, 403);

    // Unknown / internal subledgerType rejected with 400
    for (const badType of ['ksef_sync', 'budget_exec_cache']) {
      const badTypeRes = await invokeHttpHandler(
        subledgersHandler,
        makeV2Event({
          method: 'PUT',
          path: `/financial-subledgers/${badType}`,
          pathParameters: { type: badType },
          user: { userId: 'grants-writer' },
          body: { id: `bad_${badType}`, year: 2026, subledgerType: badType }
        })
      );
      assert.equal(badTypeRes.statusCode, 400, `Expected 400 for subledgerType=${badType}`);
    }

    const delGrantRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/financial-subledgers/grants/grant_scoped_1',
        pathParameters: { type: 'grants', id: 'grant_scoped_1' },
        user: { userId: 'grants-writer' }
      })
    );
    assert.equal(delGrantRes.statusCode, 200);

    // 3. budgets: FINANCES.MANAGE (without FINANCES.BUDGET) sending openingBalancesOnly when no budget exists
    // creates a DRAFT budget with empty categories and only openingBalances
    const obCreateRes = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2028',
        pathParameters: { year: '2028' },
        user: { userId: 'ob-manager' },
        body: {
          openingBalancesOnly: true,
          status: 'ADOPTED',
          categories: [{ id: 'c1', name: 'X' }],
          openingBalances: { bankPln: 1234.56, bankPlnStartingBalance: 1234.56, totalOpeningBalance: 1234.56 }
        }
      })
    );
    assert.equal(obCreateRes.statusCode, 200);
    assert.equal(obCreateRes.body.year, 2028);
    assert.equal(obCreateRes.body.status, 'DRAFT');
    assert.deepEqual(obCreateRes.body.categories, []);
    assert.equal(obCreateRes.body.openingBalances.bankPlnStartingBalance, 1234.56);
  } finally {
    env.restore();
  }

  // 4. en.json vs pl.json parity check (including CONFIGURATIONS.FINANCES_PAGE_SECTIONS.CASH_DESK)
  const enJson = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../front-end/src/assets/i18n/en.json'), 'utf8')
  );
  const plJson = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../front-end/src/assets/i18n/pl.json'), 'utf8')
  );
  const collectKeys = (obj: Record<string, any>, prefix = ''): string[] => {
    const keys: string[] = [];
    for (const [k, v] of Object.entries(obj || {})) {
      const fullKey = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        keys.push(...collectKeys(v, fullKey));
      } else {
        keys.push(fullKey);
      }
    }
    return keys;
  };
  const enKeys = collectKeys(enJson);
  const plKeys = collectKeys(plJson);
  const plSet = new Set(plKeys);
  const enSet = new Set(enKeys);
  const missingInPl = enKeys.filter((k) => !plSet.has(k));
  const missingInEn = plKeys.filter((k) => !enSet.has(k));
  assert.deepEqual(missingInPl, []);
  assert.deepEqual(missingInEn, []);
  assert.equal(plKeys.length, enKeys.length);
  assert.ok(enJson?.CONFIGURATIONS?.FINANCES_PAGE_SECTIONS?.CASH_DESK);
  assert.ok(plJson?.CONFIGURATIONS?.FINANCES_PAGE_SECTIONS?.CASH_DESK);
});
