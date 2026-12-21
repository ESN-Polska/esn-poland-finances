import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeCsvCell } from '../src/utils/csv';
import {
  computeDocumentPaymentSummary,
  getDocumentAllocationDisplayAmount,
  resolveCodeAllocationAmount
} from '../src/models/accounting-document.model';
import { getFiscalDailyAllocationDisplayAmount, FiscalMonthlyReport } from '../src/models/fiscal-report.model';
import { MonthlyReconciliationRecord } from '../src/models/subledgers.model';
import { Configurations, EmailTemplates } from '../src/models/configurations.model';
import { User } from '../src/models/user.model';
import {
  getAuthenticatedUser,
  isUserBlocked,
  isUserLockedOut,
  loadConfigurationsAndApplyPermissions
} from '../src/services/controllerAuth';
import {
  DEFAULT_SES_TEMPLATE_SUBJECTS,
  getSESTemplateName,
  resolveEmailLogoUrl
} from '../src/services/sesTemplates';
import { getDdbRecordOrNull, isDdbNotFoundError } from '../src/utils/ddbHelpers';

test('escapeCsvCell normalizes CR/LF line breaks and escapes double quotes', () => {
  assert.equal(escapeCsvCell('Line1\r\nLine2\n"Quoted"'), '"Line1 Line2 ""Quoted"""');
  assert.equal(escapeCsvCell(null), '""');
});

test('[NEW-13] escapeCsvCell neutralizes CSV formula injection prefixes (=, +, -, @, \\t, \\r)', () => {
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), '"\'=SUM(A1:A2)"');
  assert.equal(escapeCsvCell('+cmd|"/C calc"!A0'), '"\'+cmd|""/C calc""!A0"');
  assert.equal(escapeCsvCell('-10+5'), '"\'-10+5"');
  assert.equal(escapeCsvCell('@SUM(1,2)'), '"\'@SUM(1,2)"');
  assert.equal(escapeCsvCell('\t=1+1'), '"\'\t=1+1"');
  assert.equal(escapeCsvCell('\tplain'), '"\'\tplain"');
  assert.equal(escapeCsvCell('\r=1+1'), '"\' =1+1"');
  assert.equal(escapeCsvCell('  =HYPERLINK("https://evil.test")'), '"\'  =HYPERLINK(""https://evil.test"")"');
  assert.equal(escapeCsvCell('Normal text 123'), '"Normal text 123"');
});

test('resolveCodeAllocationAmount and fiscal allocation preserve negative credit-note net values', () => {
  const negAlloc = { allocatedNetAmount: -200, allocatedGrossAmount: -246, amount: -246 };
  assert.equal(
    resolveCodeAllocationAmount(-246, -200, [negAlloc], negAlloc, false),
    -200
  );
  assert.equal(
    resolveCodeAllocationAmount(-246, -200, [negAlloc], negAlloc, true),
    -246
  );
  assert.equal(
    getDocumentAllocationDisplayAmount(
      { netAmount: -200, grossAmount: -246, documentType: 'COST', isVatDeductible: false, codeAllocations: [negAlloc] as any } as any,
      negAlloc as any,
      false
    ),
    -246
  );
  assert.equal(
    getDocumentAllocationDisplayAmount(
      { netAmount: -200, grossAmount: -246, codeAllocations: [negAlloc] as any } as any,
      negAlloc as any,
      false
    ),
    -200
  );
  assert.equal(
    getFiscalDailyAllocationDisplayAmount(
      { netAmount: -150, grossAmount: -184.5 },
      { allocatedNetAmount: -150, allocatedGrossAmount: -184.5 },
      false
    ),
    -150
  );
});

test('controllerAuth enforces blocked users, app lock timestamps, and 401 extraction', () => {
  const configs = new Configurations({
    blockedUserIds: ['Blocked.User', 'nick_ban'],
    appLocked: false,
    appLockedAt: '2026-06-01T12:00:00.000Z'
  });

  const blockedById = new User({ userId: 'Blocked.User', nickname: 'other_nick' });
  assert.equal(isUserBlocked(blockedById, configs), true);

  // [SEC-04] Mutable nickname must NOT trigger or bypass blocklist checks
  const spoofedByNick = new User({ userId: 'u-1', nickname: 'NICK_BAN' });
  assert.equal(isUserBlocked(spoofedByNick, configs), false);

  const regularUser = new User({ userId: 'u-2', isAdministrator: false });
  const staleIat = Math.floor(new Date('2026-06-01T11:00:00.000Z').getTime() / 1000);
  const freshIat = Math.floor(new Date('2026-06-01T13:00:00.000Z').getTime() / 1000);
  assert.equal(isUserLockedOut(regularUser, configs, staleIat), true);
  assert.equal(isUserLockedOut(regularUser, configs, freshIat), false);

  const adminUser = new User({ userId: 'u-admin', isAdministrator: true });
  assert.equal(
    isUserLockedOut(adminUser, new Configurations({ appLocked: true }), staleIat),
    false
  );

  const ctrlOk: any = {
    event: {
      requestContext: { authorizer: { lambda: { user: JSON.stringify({ userId: 'u-99', name: 'Tester' }) } } }
    }
  };
  assert.equal(getAuthenticatedUser(ctrlOk).userId, 'u-99');

  const ctrlMissing: any = { event: {} };
  assert.throws(() => getAuthenticatedUser(ctrlMissing), /Unauthorized/);
  assert.equal(ctrlMissing.returnStatusCode, 401);
});

test('sesTemplates maps enum names, default subjects, and avoids SVG logos in emails', () => {
  const name = getSESTemplateName(EmailTemplates.REQUEST_SUBMITTED_EN);
  assert.equal(name, 'notify-request-submitted-en');
  assert.ok(DEFAULT_SES_TEMPLATE_SUBJECTS[name].includes('{{requestId}}'));

  const cfgSvgOnly = new Configurations({ appLogoURL: 'https://cdn.example.com/logo.svg' });
  assert.equal(
    resolveEmailLogoUrl(cfgSvgOnly, 'finances.example.org'),
    'https://finances.example.org/assets/icons/icon.png'
  );

  const cfgPngEmail = new Configurations({
    appLogoURL: 'https://cdn.example.com/logo.svg',
    appLogoURLEmail: 'https://cdn.example.com/email-logo.png'
  });
  assert.equal(resolveEmailLogoUrl(cfgPngEmail, 'finances.example.org'), 'https://cdn.example.com/email-logo.png');
});

test('getDdbRecordOrNull returns null only for Not found / ResourceNotFoundException errors', async () => {
  const notFoundErr = new Error('Not found');
  assert.equal(isDdbNotFoundError(notFoundErr), true);

  const missingResult = await getDdbRecordOrNull(
    { get: async () => { throw notFoundErr; } },
    { TableName: 't', Key: { id: '1' } }
  );
  assert.equal(missingResult, null);

  await assert.rejects(
    () =>
      getDdbRecordOrNull(
        { get: async () => { throw new Error('ProvisionedThroughputExceededException'); } },
        { TableName: 't', Key: { id: '1' } }
      ),
    /ProvisionedThroughputExceededException/
  );
});

test('computeDocumentPaymentSummary reconciles paid state and respects preserveApproved option', () => {
  const unpaidDoc: any = {
    documentType: 'COST',
    grossAmount: 100,
    linkedTransactions: [],
    linkedCompensations: [],
    status: 'APPROVED'
  };
  assert.equal(computeDocumentPaymentSummary(unpaidDoc, { preserveApproved: true }).status, 'APPROVED');
  assert.equal(computeDocumentPaymentSummary(unpaidDoc).status, 'UNPAID');

  const paidDoc: any = {
    documentType: 'COST',
    grossAmount: 100,
    linkedTransactions: [{ txId: 'tx1', amount: 100 }],
    linkedCompensations: [],
    status: 'UNPAID'
  };
  const summary = computeDocumentPaymentSummary(paidDoc);
  assert.equal(summary.paidAmount, 100);
  assert.equal(summary.isPaid, true);
  assert.equal(summary.status, 'PAID');
});

test('Configurations validates maxFileUploadSizeMB and falls back cleanly', () => {
  const defaultCfg = new Configurations({ administratorsIds: ['admin1'] });
  assert.equal(defaultCfg.maxFileUploadSizeMB, undefined);
  assert.equal(defaultCfg.getMaxFileUploadSizeMB(50), 50);
  assert.deepEqual(defaultCfg.validate(), []);

  const customCfg = new Configurations({ administratorsIds: ['admin1'], maxFileUploadSizeMB: 75 });
  assert.equal(customCfg.maxFileUploadSizeMB, 75);
  assert.equal(customCfg.getMaxFileUploadSizeMB(50), 75);
  assert.deepEqual(customCfg.validate(), []);

  const invalidZero = new Configurations({ administratorsIds: ['admin1'], maxFileUploadSizeMB: 0 });
  assert.ok(invalidZero.validate().includes('maxFileUploadSizeMB'));

  const invalidTooHigh = new Configurations({ administratorsIds: ['admin1'], maxFileUploadSizeMB: 501 });
  assert.ok(invalidTooHigh.validate().includes('maxFileUploadSizeMB'));
});

test('loadConfigurationsAndApplyPermissions handles Not found vs real DDB failures', async () => {
  const user = new User({ userId: 'u-1', name: 'User' });

  const notFoundCfg = await loadConfigurationsAndApplyPermissions(
    { get: async () => { throw new Error('Not found'); } } as any,
    'cfg-table',
    user
  );
  assert.equal(notFoundCfg.PK, '1');

  await assert.rejects(
    () =>
      loadConfigurationsAndApplyPermissions(
        { get: async () => { throw new Error('AccessDeniedException'); } } as any,
        'cfg-table',
        user
      ),
    /AccessDeniedException/
  );
});

test('MonthlyReconciliationRecord and FiscalMonthlyReport populate localized month names without undefined lookup', () => {
  const rec = new MonthlyReconciliationRecord({ year: 2026, id: 'reconciliation_2026' });
  assert.equal(rec.months.length, 12);
  assert.equal(rec.months[0].monthName.pl, 'Styczeń');
  assert.equal(rec.months[0].monthName.en, 'January');
  assert.equal(rec.months[11].monthName.pl, 'Grudzień');
  assert.equal(rec.months[11].monthName.en, 'December');
  assert.equal(FiscalMonthlyReport.MONTH_NAMES.pl[0], 'Styczeń');
});
