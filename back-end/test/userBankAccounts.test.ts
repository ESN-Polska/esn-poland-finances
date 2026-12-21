import test from 'node:test';
import * as assert from 'node:assert';
import {
  buildUserBankDetailsFromAccounts,
  getDefaultBankAccount,
  getUserBankAccounts,
  MAX_SAVED_BANK_ACCOUNTS,
  normalizeUserBankDetails,
  User,
  UserSavedBankAccount
} from '../src/models/user.model';

test('normalizeUserBankDetails upgrades legacy pln/eur format to multi-account list with defaults', () => {
  const user = new User({
    userId: 'jan.kowalski',
    defaultBankDetails: {
      pln: {
        accountHolderName: 'Jan Kowalski',
        accountHolderAddress: 'ul. Testowa 1, Warszawa',
        iban: '52 1140 2004 0000 3702 7811 3216',
        accountType: 'DOMESTIC'
      },
      eur: {
        accountHolderName: 'Jan Kowalski',
        iban: 'de89 3704 0044 0532 0130 00',
        swiftBic: 'cobadeffxxx',
        accountType: 'INTERNATIONAL'
      }
    }
  });

  const plnAccounts = getUserBankAccounts(user.defaultBankDetails, 'PLN');
  const eurAccounts = getUserBankAccounts(user.defaultBankDetails, 'EUR');

  assert.strictEqual(plnAccounts.length, 1);
  assert.strictEqual(plnAccounts[0].isDefault, true);
  assert.strictEqual(plnAccounts[0].iban, '52114020040000370278113216');
  assert.strictEqual(plnAccounts[0].accountType, 'DOMESTIC');

  assert.strictEqual(eurAccounts.length, 1);
  assert.strictEqual(eurAccounts[0].isDefault, true);
  assert.strictEqual(eurAccounts[0].iban, 'DE89370400440532013000');
  assert.strictEqual(eurAccounts[0].swiftBic, 'COBADEFFXXX');
  assert.strictEqual(eurAccounts[0].accountType, 'INTERNATIONAL');

  assert.strictEqual(user.defaultBankDetails?.pln?.iban, '52114020040000370278113216');
  assert.strictEqual(user.defaultBankDetails?.eur?.iban, 'DE89370400440532013000');
});

test('normalizeUserBankDetails enforces single default per currency and syncs legacy pln/eur mirrors', () => {
  const accounts: UserSavedBankAccount[] = [
    {
      id: 'pln-1',
      currency: 'PLN',
      label: 'Prywatne',
      isDefault: false,
      accountHolderName: 'Anna Nowak',
      iban: '11 1140 2004 0000 3702 7811 1111',
      swiftBic: 'SHOULDBESTRIPPED',
      accountType: 'DOMESTIC'
    },
    {
      id: 'pln-2',
      currency: 'PLN',
      label: 'Sekcyjne ESN',
      isDefault: true,
      accountHolderName: 'ESN SGH',
      iban: '22 1140 2004 0000 3702 7811 2222',
      accountType: 'DOMESTIC'
    },
    {
      id: 'eur-1',
      currency: 'EUR',
      label: 'Revolut EUR',
      isDefault: true,
      accountHolderName: 'Anna Nowak',
      iban: 'LT12 3250 0987 6543 2109',
      swiftBic: 'REVOLT21',
      accountType: 'INTERNATIONAL'
    },
    {
      id: 'eur-2',
      currency: 'EUR',
      label: 'Second EUR',
      isDefault: true, // duplicate default flag should be normalized to false
      accountHolderName: 'Anna Nowak',
      iban: 'DE89 3704 0044 0532 0130 00',
      swiftBic: 'COBADEFFXXX',
      accountType: 'INTERNATIONAL'
    }
  ];

  const details = buildUserBankDetailsFromAccounts(accounts);
  assert.ok(details);

  const plnDefault = getDefaultBankAccount(details, 'PLN');
  assert.strictEqual(plnDefault?.id, 'pln-2');
  assert.strictEqual(details.pln?.iban, '22114020040000370278112222');

  const plnList = getUserBankAccounts(details, 'PLN');
  assert.strictEqual(plnList[0].id, 'pln-2'); // default sorted first
  assert.strictEqual(plnList[1].swiftBic, undefined); // domestic strips swiftBic

  const eurList = getUserBankAccounts(details, 'EUR');
  assert.strictEqual(eurList.filter(a => a.isDefault).length, 1);
  assert.strictEqual(eurList[0].id, 'eur-1');
  assert.strictEqual(details.eur?.iban, 'LT123250098765432109');
});

test('deleting default account promotes next remaining account and empty list returns null', () => {
  const remaining = buildUserBankDetailsFromAccounts([
    {
      id: 'pln-remaining',
      currency: 'PLN',
      isDefault: false,
      accountHolderName: 'Jan Kowalski',
      iban: '52114020040000370278113216',
      accountType: 'DOMESTIC'
    }
  ]);

  assert.ok(remaining);
  assert.strictEqual(remaining.accounts?.[0].isDefault, true);
  assert.strictEqual(remaining.pln?.iban, '52114020040000370278113216');

  assert.strictEqual(buildUserBankDetailsFromAccounts([]), null);
  assert.strictEqual(normalizeUserBankDetails({ accounts: [] }), undefined);
});

test('normalizeUserBankDetails caps accounts at MAX_SAVED_BANK_ACCOUNTS', () => {
  const tooMany: UserSavedBankAccount[] = Array.from({ length: MAX_SAVED_BANK_ACCOUNTS + 5 }, (_, idx) => ({
    id: `acc-${idx}`,
    currency: idx % 2 === 0 ? 'PLN' : 'EUR',
    accountHolderName: `User ${idx}`,
    iban: `5211402004000037027811${String(1000 + idx)}`
  }));

  const normalized = normalizeUserBankDetails({ accounts: tooMany });
  assert.ok(normalized);
  assert.strictEqual(normalized.accounts?.length, MAX_SAVED_BANK_ACCOUNTS);
});
