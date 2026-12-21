import test from 'node:test';
import * as assert from 'node:assert';
import { resolveUserNotificationEmail, User } from '../src/models/user.model';
import {
  checkAndComputeRateLimit,
  computeNotificationEmailChangeNoticeRecipients,
  generateVerificationChallenge,
  matchesUserSearchQuery,
  normalizeAndValidateEmail,
  NOTIFICATION_EMAIL_MAX_ATTEMPTS,
  NOTIFICATION_EMAIL_MAX_SENDS_PER_WINDOW,
  NOTIFICATION_EMAIL_OTP_LENGTH,
  NOTIFICATION_EMAIL_OTP_TTL_MS,
  NOTIFICATION_EMAIL_RATE_WINDOW_MS,
  NOTIFICATION_EMAIL_RESEND_COOLDOWN_MS,
  projectPendingVerificationForClient,
  verifyChallengeCode
} from '../src/services/notificationEmailVerification';

test('resolveUserNotificationEmail prefers verified notificationEmail for non-guests and falls back appropriately', () => {
  const regularUser = new User({
    userId: 'jan.kowalski',
    email: 'jan@esn.pl',
    notificationEmail: 'jan.private@gmail.com',
    isGuest: false
  });
  assert.strictEqual(regularUser.getNotificationEmail(), 'jan.private@gmail.com');
  assert.strictEqual(resolveUserNotificationEmail(regularUser, 'fallback@esn.pl'), 'jan.private@gmail.com');

  const userWithoutOverride = new User({
    userId: 'anna.nowak',
    email: 'anna@esn.pl',
    isGuest: false
  });
  assert.strictEqual(userWithoutOverride.getNotificationEmail(), 'anna@esn.pl');

  // Guests must always ignore notificationEmail override
  const guestUser = new User({
    userId: 'guest_123',
    email: 'guest@example.org',
    notificationEmail: 'override@gmail.com',
    isGuest: true
  });
  assert.strictEqual(guestUser.getNotificationEmail(), 'guest@example.org');
  assert.strictEqual(resolveUserNotificationEmail(guestUser, 'fallback@example.org'), 'guest@example.org');

  // Fallback when user record is missing or lacks email
  assert.strictEqual(resolveUserNotificationEmail(null, 'legacy@esn.pl'), 'legacy@esn.pl');
  assert.strictEqual(resolveUserNotificationEmail({ email: '' }, 'legacy@esn.pl'), 'legacy@esn.pl');
  assert.strictEqual(resolveUserNotificationEmail(null, ''), '');
});

test('normalizeAndValidateEmail trims, lowercases, and rejects invalid addresses', () => {
  assert.strictEqual(normalizeAndValidateEmail('  Jan.Kowalski+fin@Gmail.COM  '), 'jan.kowalski+fin@gmail.com');
  assert.strictEqual(normalizeAndValidateEmail('not-an-email'), null);
  assert.strictEqual(normalizeAndValidateEmail('a@b'), null);
  assert.strictEqual(normalizeAndValidateEmail('a@b..com'), null);
  assert.strictEqual(normalizeAndValidateEmail('a@.example.com'), null);
  assert.strictEqual(normalizeAndValidateEmail('a@example.com\nBcc:evil@x.com'), null);
  assert.strictEqual(normalizeAndValidateEmail(''), null);
  assert.strictEqual(normalizeAndValidateEmail(null), null);
  assert.strictEqual(normalizeAndValidateEmail(`${'a'.repeat(65)}@example.com`), null);
});

test('generateVerificationChallenge & verifyChallengeCode verify valid OTP, track attempts, and enforce expiry', () => {
  const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
  const { code, record } = generateVerificationChallenge('Test.User@Example.COM', t0);

  assert.strictEqual(code.length, NOTIFICATION_EMAIL_OTP_LENGTH);
  assert.match(code, /^\d{6}$/);
  assert.strictEqual(record.email, 'test.user@example.com');
  assert.notStrictEqual(record.codeHash, code);
  assert.strictEqual(record.attempts, 0);

  // Invalid format does not consume attempts
  const fmtRes = verifyChallengeCode(record, '12ab', t0 + 1000);
  assert.strictEqual(fmtRes.status, 'INVALID_FORMAT');

  // Wrong code increments attempts until max
  const wrongCode = code === '000000' ? '111111' : '000000';
  let current = record;
  for (let i = 1; i < NOTIFICATION_EMAIL_MAX_ATTEMPTS; i++) {
    const res = verifyChallengeCode(current, wrongCode, t0 + i * 1000);
    assert.strictEqual(res.status, 'INVALID_CODE');
    if (res.status === 'INVALID_CODE') {
      assert.strictEqual(res.remainingAttempts, NOTIFICATION_EMAIL_MAX_ATTEMPTS - i);
      current = res.updatedRecord;
    }
  }

  // Final wrong attempt triggers TOO_MANY_ATTEMPTS
  const lockedRes = verifyChallengeCode(current, wrongCode, t0 + 10_000);
  assert.strictEqual(lockedRes.status, 'TOO_MANY_ATTEMPTS');

  // Correct code on fresh challenge succeeds (even with spaces)
  const spacedCode = `${code.slice(0, 3)} ${code.slice(3)}`;
  const okRes = verifyChallengeCode(record, spacedCode, t0 + 60_000);
  assert.deepStrictEqual(okRes, { status: 'VERIFIED', email: 'test.user@example.com' });

  // Expired challenge returns EXPIRED
  const expRes = verifyChallengeCode(record, code, t0 + NOTIFICATION_EMAIL_OTP_TTL_MS + 1);
  assert.strictEqual(expRes.status, 'EXPIRED');
});

test('checkAndComputeRateLimit enforces 60s cooldown and hourly send cap', () => {
  const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);

  // First send allowed
  const first = checkAndComputeRateLimit({}, t0);
  assert.strictEqual(first.allowed, true);
  assert.strictEqual(first.nextCount, 1);

  // Cooldown active 30s after previous send
  const { record } = generateVerificationChallenge('a@example.com', t0);
  const duringCooldown = checkAndComputeRateLimit(
    {
      notificationEmailVerification: record,
      notificationEmailRateWindowStartAt: first.nextWindowStartAt,
      notificationEmailRateCount: 1
    },
    t0 + NOTIFICATION_EMAIL_RESEND_COOLDOWN_MS - 15_000
  );
  assert.strictEqual(duringCooldown.allowed, false);
  assert.strictEqual(duringCooldown.reason, 'COOLDOWN');
  assert.strictEqual(duringCooldown.retryAfterSeconds, 15);

  // After cooldown, allowed up to MAX_SENDS_PER_WINDOW
  const atCap = checkAndComputeRateLimit(
    {
      notificationEmailRateWindowStartAt: new Date(t0).toISOString(),
      notificationEmailRateCount: NOTIFICATION_EMAIL_MAX_SENDS_PER_WINDOW
    },
    t0 + 10 * 60 * 1000
  );
  assert.strictEqual(atCap.allowed, false);
  assert.strictEqual(atCap.reason, 'RATE_LIMIT_EXCEEDED');
  assert.ok((atCap.retryAfterSeconds || 0) > 0);

  // Window resets after 1 hour
  const afterWindow = checkAndComputeRateLimit(
    {
      notificationEmailRateWindowStartAt: new Date(t0).toISOString(),
      notificationEmailRateCount: NOTIFICATION_EMAIL_MAX_SENDS_PER_WINDOW
    },
    t0 + NOTIFICATION_EMAIL_RATE_WINDOW_MS + 1000
  );
  assert.strictEqual(afterWindow.allowed, true);
  assert.strictEqual(afterWindow.nextCount, 1);
});

test('projectPendingVerificationForClient strips secrets and omits expired records', () => {
  const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
  const { record } = generateVerificationChallenge('pending@example.com', t0);

  const active = projectPendingVerificationForClient(record, t0 + 1000);
  assert.strictEqual(active.pendingNotificationEmail, 'pending@example.com');
  assert.strictEqual(active.pendingNotificationEmailExpiresAt, record.expiresAt);
  assert.strictEqual(active.pendingNotificationEmailResendAvailableAt, record.resendAvailableAt);
  assert.strictEqual((active as any).codeHash, undefined);
  assert.strictEqual((active as any).salt, undefined);

  const expired = projectPendingVerificationForClient(record, t0 + NOTIFICATION_EMAIL_OTP_TTL_MS + 1);
  assert.deepStrictEqual(expired, {});
});

test('computeNotificationEmailChangeNoticeRecipients deduplicates and routes security notices properly', () => {
  // First custom email override: notifies ESN Accounts email (previous === primary)
  assert.deepStrictEqual(
    computeNotificationEmailChangeNoticeRecipients({
      trigger: 'USER_VERIFIED_CUSTOM',
      previousActiveEmail: 'jan@esn.pl',
      primaryAccountEmail: 'jan@esn.pl',
      newActiveEmail: 'jan@gmail.com'
    }),
    ['jan@esn.pl']
  );

  // Switching from custom A to custom B: notifies both custom A and primary ESN email, excluding custom B
  assert.deepStrictEqual(
    computeNotificationEmailChangeNoticeRecipients({
      trigger: 'USER_VERIFIED_CUSTOM',
      previousActiveEmail: 'old@gmail.com',
      primaryAccountEmail: 'jan@esn.pl',
      newActiveEmail: 'new@gmail.com'
    }),
    ['old@gmail.com', 'jan@esn.pl']
  );

  // Admin reset: notifies both removed custom email and primary ESN email
  assert.deepStrictEqual(
    computeNotificationEmailChangeNoticeRecipients({
      trigger: 'ADMIN_RESET',
      previousActiveEmail: 'custom@gmail.com',
      primaryAccountEmail: 'jan@esn.pl',
      newActiveEmail: 'jan@esn.pl'
    }),
    ['custom@gmail.com', 'jan@esn.pl']
  );
});

test('User active blocklist status tracks whichever delivery email is currently active', () => {
  // Primary blocked, no custom override -> active is blocked
  const primaryBlocked = new User({
    userId: 'jan',
    email: 'jan@esn.pl',
    emailBlocked: true,
    emailBlockedUntil: '2026-07-01T00:00:00.000Z'
  });
  assert.strictEqual(primaryBlocked.isActiveNotificationEmailBlocked(), true);
  assert.strictEqual(primaryBlocked.getActiveNotificationEmailBlockedUntil(), '2026-07-01T00:00:00.000Z');

  // Primary blocked, healthy custom override -> active is NOT blocked
  const primaryBlockedHealthyCustom = new User({
    userId: 'jan',
    email: 'jan@esn.pl',
    emailBlocked: true,
    emailBlockedUntil: '2026-07-01T00:00:00.000Z',
    notificationEmail: 'jan@gmail.com',
    notificationEmailBlocked: false
  });
  assert.strictEqual(primaryBlockedHealthyCustom.isActiveNotificationEmailBlocked(), false);

  // Custom override blocked -> active IS blocked
  const customBlocked = new User({
    userId: 'jan',
    email: 'jan@esn.pl',
    emailBlocked: false,
    notificationEmail: 'jan@gmail.com',
    notificationEmailBlocked: true,
    notificationEmailBlockedUntil: '2026-07-05T00:00:00.000Z'
  });
  assert.strictEqual(customBlocked.isActiveNotificationEmailBlocked(), true);
  assert.strictEqual(customBlocked.getActiveNotificationEmailBlockedUntil(), '2026-07-05T00:00:00.000Z');
});

test('matchesUserSearchQuery matches email and gates notificationEmail by permission', () => {
  const user = {
    userId: 'uuid-123',
    nickname: 'jkowalski',
    firstName: 'Jan',
    lastName: 'Kowalski',
    email: 'jan@esn.pl',
    notificationEmail: 'private.inbox@gmail.com'
  };

  assert.strictEqual(matchesUserSearchQuery(user, 'jan@esn', false), true);
  assert.strictEqual(matchesUserSearchQuery(user, 'private.inbox', false), false);
  assert.strictEqual(matchesUserSearchQuery(user, 'private.inbox', true), true);
});
