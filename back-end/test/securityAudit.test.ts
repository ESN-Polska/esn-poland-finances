import test from 'node:test';
import * as assert from 'node:assert';
import { sign } from 'jsonwebtoken';
import { FinancialRequest } from '../src/models/financial-request.model';
import { verifyAppJwt, signAppJwt } from '../src/services/jwtAuth';
import { mapKsefInvoiceToDocumentRecord, parseKsefInvoiceXml } from '../src/services/ksefXmlParser';
import { SIGNED_URL_GET_EXPIRES_SEC, signS3GetUrl } from '../src/services/s3SignedUrls';
import {
  ACCESS_STATISTICS_DEFAULT_LIMIT,
  ACCESS_STATISTICS_MAX_LIMIT,
  buildAccessStatisticsResponse,
  parseAccessStatisticsLimit
} from '../src/models/access-statistics.util';

test('signAppJwt and verifyAppJwt enforce HS256, issuer, and stage audience', async () => {
  process.env.JWT_SECRET = 'unit-test-secret-key-32-chars-minimum';
  const token = await signAppJwt({ userId: 'alice', email: 'alice@esn.pl' }, '1h');
  const verified = await verifyAppJwt(`Bearer ${token}`);
  assert.ok(verified);
  assert.strictEqual(verified!.user.userId, 'alice');

  // Token signed for a different stage audience must be rejected
  const crossStageToken = sign(
    { userId: 'alice' },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', issuer: 'esn-poland-finances', audience: 'prod' }
  );
  const crossStageVerified = await verifyAppJwt(`Bearer ${crossStageToken}`);
  assert.strictEqual(crossStageVerified, null);
});

test('FinancialRequest recomputes invoice totals from documents and isolates guest ownership from email matching', () => {
  const req = new FinancialRequest({
    requestType: 'INVOICE_REIMBURSEMENT',
    totalGrossAmount: 1,
    totalVatAmount: 0,
    documents: [
      { id: 'd1', grossAmount: 250.5, vatAmount: 50.5 },
      { id: 'd2', grossAmount: 300, vatAmount: 60 }
    ]
  });
  assert.strictEqual(req.totalGrossAmount, 550.5);
  assert.strictEqual(req.totalVatAmount, 110.5);

  const guestReq = new FinancialRequest({
    userId: 'guest_abc123',
    userNickname: 'guest_abc123',
    userPreferredUsername: 'guest_abc123',
    userEmail: 'shared@esn.pl',
    isGuest: true
  });
  // An ESN user sharing the same email must not own the guest request
  assert.strictEqual(
    guestReq.isOwnedBy({ userId: 'esn-uuid-1', nickname: 'jkowalski', preferredUsername: 'jkowalski', email: 'shared@esn.pl' }),
    false
  );
  // The guest themselves still owns it via userId
  assert.strictEqual(guestReq.isOwnedBy({ userId: 'guest_abc123' }), true);
});

test('KSeF foreign non-EUR invoice mapping populates originalGrossAmount/originalVatAmount/originalNetAmount', () => {
  const usdXml = `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Podmiot1><DaneIdentyfikacyjne><NIP>1111111111</NIP><Nazwa>Vendor US</Nazwa></DaneIdentyfikacyjne></Podmiot1>
  <Podmiot2><DaneIdentyfikacyjne><NIP>5250007738</NIP><Nazwa>ESN Polska</Nazwa></DaneIdentyfikacyjne></Podmiot2>
  <Fa>
    <KodWaluty>USD</KodWaluty>
    <P_1>2026-11-30</P_1>
    <P_2>INV/US/01</P_2>
    <P_13_1>100.00</P_13_1>
    <P_14_1>23.00</P_14_1>
    <P_15>123.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
  </Fa>
</Faktura>`;
  const parsed = parseKsefInvoiceXml(usdXml, '1111111111-20261130-XYZ987654321-02');
  const mapped = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: '5250007738',
    subjectHint: 'Subject2'
  });
  assert.strictEqual(mapped.originalCurrency, 'USD');
  assert.strictEqual(mapped.originalGrossAmount, 123);
  assert.strictEqual(mapped.originalVatAmount, 23);
  assert.strictEqual(mapped.originalNetAmount, 100);
});

test('signS3GetUrl passes 3600s default expiration and normalizes leading slashes', async () => {
  const calls: Array<{ bucket: string; key: string; options: any }> = [];
  const fakeS3 = {
    signedURLGet: async (bucket: string, key: string, options: any) => {
      calls.push({ bucket, key, options });
      return { url: `https://example.s3.amazonaws.com/${key}?X-Amz-Expires=${options.secToExp}` };
    }
  } as any;

  const url = await signS3GetUrl(fakeS3, 'esn-poland-finances-media', '/documents/prod/test.pdf');
  assert.strictEqual(SIGNED_URL_GET_EXPIRES_SEC, 3600);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].bucket, 'esn-poland-finances-media');
  assert.strictEqual(calls[0].key, 'documents/prod/test.pdf');
  assert.strictEqual(calls[0].options?.secToExp, 3600);
  assert.ok(url.includes('X-Amz-Expires=3600'));
});

test('buildAccessStatisticsResponse caps, sorts, filters, and strips sensitive user fields', () => {
  assert.strictEqual(parseAccessStatisticsLimit(undefined), ACCESS_STATISTICS_DEFAULT_LIMIT);
  assert.strictEqual(parseAccessStatisticsLimit(-5), ACCESS_STATISTICS_DEFAULT_LIMIT);
  assert.strictEqual(parseAccessStatisticsLimit(999), ACCESS_STATISTICS_MAX_LIMIT);
  assert.strictEqual(parseAccessStatisticsLimit(25), 25);

  const sampleUsers = Array.from({ length: 120 }, (_, i) => ({
    userId: `user_${i}`,
    name: `User ${i}`,
    email: `user${i}@esn.pl`,
    section: i === 5 ? 'ESN Gdańsk' : 'ESN Warsaw',
    lastAccessedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    defaultBankDetails: { plnAccount: 'PL1234567890' },
    disabledEmailNotifications: ['REQUEST_APPROVED']
  }));
  // Include a user who has never logged in (must be excluded)
  sampleUsers.push({
    userId: 'never_logged_in',
    name: 'No Access',
    email: 'noaccess@esn.pl',
    section: 'ESN None',
    lastAccessedAt: '',
    defaultBankDetails: { plnAccount: 'PL000' },
    disabledEmailNotifications: []
  });

  const defaultRes = buildAccessStatisticsResponse(sampleUsers);
  assert.strictEqual(defaultRes.length, ACCESS_STATISTICS_DEFAULT_LIMIT);
  // Newest accessed user (i = 119) appears first
  assert.strictEqual(defaultRes[0].userId, 'user_119');
  // Heavy / private fields are stripped
  assert.strictEqual(defaultRes[0].defaultBankDetails, undefined);
  assert.strictEqual(defaultRes[0].disabledEmailNotifications, undefined);
  assert.ok(!defaultRes.some((u) => u.userId === 'never_logged_in'));

  // Searching finds even an older user outside the top-100 slice (i = 5)
  const searchRes = buildAccessStatisticsResponse(sampleUsers, { search: 'gdańsk' });
  assert.strictEqual(searchRes.length, 1);
  assert.strictEqual(searchRes[0].userId, 'user_5');
});
