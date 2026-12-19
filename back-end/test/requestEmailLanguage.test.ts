import test from 'node:test';
import * as assert from 'node:assert';
import { Configurations } from '../src/models/configurations.model';
import { FinancialRequest } from '../src/models/financial-request.model';
import {
  normalizeRequestLanguage,
  resolveRequestEmailLanguage,
  resolveRequestThreadSubject
} from '../src/services/requestEmailLanguage';

test('FinancialRequest normalizes preferredLanguage and preserves threadEmailSubject', () => {
  const plReq = new FinancialRequest({
    requestId: '1/2026',
    preferredLanguage: 'PL-pl',
    threadEmailSubject: 'Wniosek finansowy 1/2026'
  });
  assert.strictEqual(plReq.preferredLanguage, 'pl');
  assert.strictEqual(plReq.threadEmailSubject, 'Wniosek finansowy 1/2026');

  const enReq = new FinancialRequest({
    requestId: '2/2026',
    language: 'en-US'
  });
  assert.strictEqual(enReq.preferredLanguage, 'en');
  assert.strictEqual(enReq.threadEmailSubject, undefined);

  const invalidReq = new FinancialRequest({
    requestId: '3/2026',
    preferredLanguage: 'de'
  });
  assert.strictEqual(invalidReq.preferredLanguage, undefined);
});

test('normalizeRequestLanguage handles locale variants safely', () => {
  assert.strictEqual(normalizeRequestLanguage('pl'), 'pl');
  assert.strictEqual(normalizeRequestLanguage('pl-PL'), 'pl');
  assert.strictEqual(normalizeRequestLanguage(' EN '), 'en');
  assert.strictEqual(normalizeRequestLanguage('en-GB'), 'en');
  assert.strictEqual(normalizeRequestLanguage('fr'), undefined);
  assert.strictEqual(normalizeRequestLanguage(undefined), undefined);
});

test('resolveRequestEmailLanguage keeps locked submission language even if forcedLanguage or country changes', () => {
  const configsEnForced = new Configurations({ forcedLanguage: 'en' });
  const reqSubmittedInPl = new FinancialRequest({
    requestId: '10/2026',
    country: 'Germany',
    preferredLanguage: 'pl'
  });

  // Once locked at submission, subsequent emails in the thread stay in 'pl'
  assert.strictEqual(resolveRequestEmailLanguage(reqSubmittedInPl, configsEnForced), 'pl');

  // At initial submission time, forcedLanguage can still override if respectExistingPreferredLanguage=false
  assert.strictEqual(
    resolveRequestEmailLanguage(reqSubmittedInPl, configsEnForced, { respectExistingPreferredLanguage: false }),
    'en'
  );
});

test('resolveRequestEmailLanguage falls back to forcedLanguage and country for legacy requests without preferredLanguage', () => {
  const legacyPolandReq = new FinancialRequest({ requestId: '11/2026', country: 'Poland' });
  const legacyForeignReq = new FinancialRequest({ requestId: '12/2026', country: 'Spain' });

  const configsAll = new Configurations({ forcedLanguage: 'ALL' });
  assert.strictEqual(resolveRequestEmailLanguage(legacyPolandReq, configsAll), 'pl');
  assert.strictEqual(resolveRequestEmailLanguage(legacyForeignReq, configsAll), 'en');

  const configsPl = new Configurations({ forcedLanguage: 'pl' });
  assert.strictEqual(resolveRequestEmailLanguage(legacyForeignReq, configsPl), 'pl');
});

test('resolveRequestThreadSubject preserves locked subject even if config pattern or language changes', () => {
  const configs = new Configurations({
    threadRequestEmails: true,
    threadRequestEmailsSubject: {
      en: 'New EN subject {{requestId}}',
      pl: 'Nowy temat PL {{requestId}}'
    }
  });

  const lockedReq = new FinancialRequest({
    requestId: '15/2026',
    preferredLanguage: 'pl',
    threadEmailSubject: 'Wniosek finansowy 15/2026'
  });
  assert.strictEqual(resolveRequestThreadSubject(lockedReq, 'en', configs), 'Wniosek finansowy 15/2026');

  const newReq = new FinancialRequest({
    requestId: '16/2026',
    preferredLanguage: 'en'
  });
  assert.strictEqual(resolveRequestThreadSubject(newReq, 'en', configs), 'New EN subject 16/2026');
});
