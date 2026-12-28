import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeExpiresAtEpoch,
  computeFieldDiff,
  DEFAULT_LOGS_CONFIGURATIONS,
  escapeCsvFormulaCell,
  isSensitiveFieldName,
  listMonthsInRange,
  maskEmailAddress,
  maskIban,
  maskSensitiveValue,
  normalizeLogsConfig,
  simplifyUserAgent
} from '../src/models/audit-log.model';
import {
  AppPermission,
  BASE_AUDITOR_PERMISSIONS,
  Configurations,
  DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER,
  WRITE_APP_PERMISSIONS
} from '../src/models/configurations.model';
import { User } from '../src/models/user.model';

test('isSensitiveFieldName detects secrets and bank fields without masking budget codes', () => {
  assert.equal(isSensitiveFieldName('defaultBankDetails.pln.iban'), true);
  assert.equal(isSensitiveFieldName('swiftBic'), true);
  assert.equal(isSensitiveFieldName('ksefToken'), true);
  assert.equal(isSensitiveFieldName('guestInvitations[0].tokenHash'), true);
  assert.equal(isSensitiveFieldName('clientIp'), true);
  assert.equal(isSensitiveFieldName('notificationEmailVerification.otp'), true);
  assert.equal(isSensitiveFieldName('privateKeyPem'), true);

  assert.equal(isSensitiveFieldName('budgetCode'), false);
  assert.equal(isSensitiveFieldName('revenueBudgetCode'), false);
  assert.equal(isSensitiveFieldName('expenseBudgetCode'), false);
  assert.equal(isSensitiveFieldName('sectionCode'), false);
  assert.equal(isSensitiveFieldName('hasToken'), false);
});

test('maskIban, maskEmailAddress, and maskSensitiveValue redact sensitive values', () => {
  assert.equal(maskIban('PL61 1090 1014 0000 0712 1981 2874'), 'PL••••2874');
  assert.equal(maskEmailAddress('jan.kowalski@esn.pl'), 'ja***@esn.pl');
  assert.equal(maskEmailAddress('a@esn.pl'), 'a***@esn.pl');

  const masked = maskSensitiveValue({
    iban: 'PL61109010140000071219812874',
    token: 'super-secret-token',
    title: 'Invoice 1'
  }) as Record<string, unknown>;
  assert.equal(masked.iban, 'PL••••2874');
  assert.equal(masked.token, '[REDACTED]');
  assert.equal(masked.title, 'Invoice 1');
});

test('computeFieldDiff ignores noise fields, tracks changes, and masks sensitive values', () => {
  const before = {
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastAccessedAt: '2026-01-01T00:00:00.000Z',
    status: 'SUBMITTED',
    amount: 100,
    iban: 'PL61109010140000071219812874',
    nested: { a: 1, secret: 'old-secret' }
  };
  const after = {
    updatedAt: '2026-01-02T00:00:00.000Z',
    lastAccessedAt: '2026-01-02T00:00:00.000Z',
    status: 'APPROVED',
    amount: 100,
    iban: 'PL12109010140000071219819999',
    nested: { a: 2, secret: 'new-secret' }
  };

  const diff = computeFieldDiff(before, after);
  assert.deepEqual(
    diff.map(d => d.field).sort(),
    ['iban', 'nested.a', 'nested.secret', 'status']
  );

  const ibanDiff = diff.find(d => d.field === 'iban');
  assert.equal(ibanDiff?.masked, true);
  assert.equal(ibanDiff?.before, 'PL••••2874');
  assert.equal(ibanDiff?.after, 'PL••••9999');

  const secretDiff = diff.find(d => d.field === 'nested.secret');
  assert.equal(secretDiff?.masked, true);
  assert.equal(secretDiff?.before, '[REDACTED]');
  assert.equal(secretDiff?.after, '[REDACTED]');
});

test('simplifyUserAgent returns compact browser/OS label', () => {
  assert.equal(
    simplifyUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36'),
    'Chrome / Linux'
  );
  assert.equal(
    simplifyUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/122.0'),
    'Firefox / Windows'
  );
  assert.equal(simplifyUserAgent('curl/8.4.0'), 'API Client');
  assert.equal(simplifyUserAgent(''), undefined);
});

test('listMonthsInRange, normalizeLogsConfig, and computeExpiresAtEpoch work correctly', () => {
  assert.deepEqual(
    listMonthsInRange('2026-10-05T00:00:00.000Z', '2026-12-20T00:00:00.000Z'),
    ['2026-12', '2026-11', '2026-10']
  );

  assert.deepEqual(normalizeLogsConfig(undefined), DEFAULT_LOGS_CONFIGURATIONS);
  assert.deepEqual(
    normalizeLogsConfig({ auditRetentionDays: 5, securityRetentionDays: 99999, systemRetentionDays: 30 }),
    { auditRetentionDays: 30, securityRetentionDays: 3650, systemRetentionDays: 30 }
  );

  const baseIso = '2026-12-20T10:00:00.000Z';
  const baseEpoch = Math.floor(new Date(baseIso).getTime() / 1000);
  assert.equal(
    computeExpiresAtEpoch(baseIso, 'AUTH', { securityRetentionDays: 60 }),
    baseEpoch + 60 * 86400
  );
  assert.equal(
    computeExpiresAtEpoch(baseIso, 'REQUESTS', { auditRetentionDays: 365 }),
    baseEpoch + 365 * 86400
  );
  assert.equal(
    computeExpiresAtEpoch(baseIso, 'KSEF', { systemRetentionDays: 45 }),
    baseEpoch + 45 * 86400
  );
});

test('escapeCsvFormulaCell neutralizes formula injection and quotes delimiters', () => {
  assert.equal(escapeCsvFormulaCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(escapeCsvFormulaCell('+cmd'), "'+cmd");
  assert.equal(escapeCsvFormulaCell('  =1+1'), "'  =1+1");
  assert.equal(escapeCsvFormulaCell('\t+cmd'), "'\t+cmd");
  assert.equal(escapeCsvFormulaCell('\r-1'), '"\'\r-1"');
  assert.equal(escapeCsvFormulaCell('  @SUM(1,2)'), '"\'  @SUM(1,2)"');
  assert.equal(escapeCsvFormulaCell('  @SUM'), "'  @SUM");
  assert.equal(escapeCsvFormulaCell('a;b'), '"a;b"');
  assert.equal(escapeCsvFormulaCell('simple'), 'simple');
});

test('Configurations auto-inserts LOGS section and grants read-only access to Auditor', () => {
  assert.ok(DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER.includes('LOGS'));
  assert.ok(BASE_AUDITOR_PERMISSIONS.includes(AppPermission.CONFIGURATIONS.LOGS));
  assert.equal(WRITE_APP_PERMISSIONS.includes(AppPermission.CONFIGURATIONS.LOGS), false);

  const legacyCfg = new Configurations({
    PK: '1',
    configurationPageSectionsOrder: ['GUESTS', 'USERS', 'ROLES', 'OPTIONS'],
    auditorsIds: ['aud-1'],
    managersIds: ['mgr-1'],
    administratorsIds: ['adm-1']
  });
  const logsIdx = legacyCfg.configurationPageSectionsOrder.indexOf('LOGS');
  const optionsIdx = legacyCfg.configurationPageSectionsOrder.indexOf('OPTIONS');
  assert.ok(logsIdx !== -1 && logsIdx > optionsIdx);
  assert.equal(logsIdx, legacyCfg.configurationPageSectionsOrder.length - 1);
  assert.deepEqual(legacyCfg.logsConfig, DEFAULT_LOGS_CONFIGURATIONS);

  const auditor = new User({ userId: 'aud-1', firstName: 'Jan', lastName: 'Audytor' });
  User.applyConfigurationPermissions(auditor, legacyCfg);
  assert.equal(auditor.hasPermission(AppPermission.CONFIGURATIONS.LOGS), true);
  assert.equal(auditor.isAuditorOnly, true);

  const manager = new User({ userId: 'mgr-1', firstName: 'Anna', lastName: 'Manager' });
  User.applyConfigurationPermissions(manager, legacyCfg);
  assert.equal(manager.hasPermission(AppPermission.CONFIGURATIONS.LOGS), false);
});
