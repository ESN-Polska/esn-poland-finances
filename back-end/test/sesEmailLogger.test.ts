import {
  createMockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDB } from 'idea-aws';
import {
  AUDIT_LOG_MAX_EMAIL_HTML_BYTES,
  sanitizeEmailPreview
} from '../src/models/audit-log.model';
import {
  logSesEmailSent,
  redactTemplateDataForPreview
} from '../src/services/sesEmailLogger';

test('redactTemplateDataForPreview masks OTP codes and guest tokens', () => {
  const redacted = redactTemplateDataForPreview({
    user: 'Jan',
    code: '482915',
    url: 'https://finances.esn-poland.link/auth?guestToken=superSecret123&lang=pl'
  });
  assert.equal(redacted.user, 'Jan');
  assert.equal(redacted.code, '••••••');
  assert.equal(redacted.url, 'https://finances.esn-poland.link/auth?guestToken=[REDACTED]&lang=pl');
});

test('sanitizeEmailPreview strips scripts, redacts guestToken, and truncates oversized HTML', () => {
  const bigHtml = '<div>' + 'a'.repeat(AUDIT_LOG_MAX_EMAIL_HTML_BYTES + 1024) + '</div>';
  const cleaned = sanitizeEmailPreview({
    to: ['jan@esn.pl'],
    subject: 'Invite https://example.com/auth?guestToken=abc123',
    html: `<script>alert(1)</script><a href="https://x.test?guestToken=secret99">link</a>${bigHtml}`,
    attachments: ['potwierdzenie.pdf']
  });
  assert.ok(cleaned);
  assert.equal(cleaned!.subject, 'Invite https://example.com/auth?guestToken=[REDACTED]');
  assert.equal(cleaned!.html!.includes('<script'), false);
  assert.equal(cleaned!.html!.includes('secret99'), false);
  assert.equal(cleaned!.html!.includes('guestToken=[REDACTED]'), true);
  assert.equal(cleaned!.truncated, true);
  assert.deepEqual(cleaned!.attachments, ['potwierdzenie.pdf']);
});

test('logSesEmailSent writes SES audit log with rendered emailPreview and redacted OTP', async () => {
  const env = createMockAwsEnvironment();
  try {
    const ddb = new DynamoDB();
    const fakeSes = {
      async testTemplate(_tpl: string, data: Record<string, any>) {
        return `Subject: Kod weryfikacyjny\n\n<html><body>Code: ${data.code}</body></html>`;
      }
    } as any;

    await logSesEmailSent({
      ddb,
      ses: fakeSes,
      stage: 'dev',
      toAddresses: ['user@esn.pl'],
      templateName: 'notify-notification-email-verification-pl',
      templateData: { user: 'Jan', code: '991122' },
      entityType: 'USER',
      entityId: 'user-1',
      action: 'SES_VERIFICATION_EMAIL_SENT'
    });

    const items = Array.from(env.tables.get(TEST_TABLES.auditLogs)?.values() || []);
    assert.equal(items.length, 1);
    const log = items[0];
    assert.equal(log.category, 'SES');
    assert.equal(log.action, 'SES_VERIFICATION_EMAIL_SENT');
    assert.equal(log.level, 'INFO');
    assert.equal(log.emailPreview.subject, 'Kod weryfikacyjny');
    assert.deepEqual(log.emailPreview.to, ['user@esn.pl']);
    assert.equal(log.emailPreview.html.includes('991122'), false);
    assert.equal(log.emailPreview.html.includes('••••••'), true);
  } finally {
    env.restore();
  }
});

test('sanitizeEmailPreview redacts HTML-escaped &amp;guestToken and truncates by UTF-8 byte length', () => {
  const escaped = sanitizeEmailPreview({
    to: ['guest@example.com'],
    subject: 'Invite',
    html: '<a href="https://app.esn.pl/auth?lang=pl&amp;guestToken=SECRET_TOKEN_123&amp;x=1">Open</a>'
  });
  assert.ok(escaped?.html?.includes('&amp;guestToken=[REDACTED]'));
  assert.equal(escaped?.html?.includes('SECRET_TOKEN_123'), false);

  const polishLarge = 'ąćęłńóśźż'.repeat(5000); // 45000 chars, 90000 UTF-8 bytes > 64KB
  const truncated = sanitizeEmailPreview({
    to: ['user@esn.pl'],
    subject: 'Large PL',
    html: polishLarge
  });
  assert.equal(truncated?.truncated, true);
  assert.ok(Buffer.byteLength(truncated?.html || '', 'utf8') <= AUDIT_LOG_MAX_EMAIL_HTML_BYTES);
});
