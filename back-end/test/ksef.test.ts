import test from 'node:test';
import * as assert from 'node:assert';
import * as crypto from 'crypto';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SignedXml } from 'xml-crypto';

import { DocumentRecord } from '../src/models/accounting-document.model';
import {
  cleanKsefModuleConfiguration,
  Configurations,
  DEFAULT_KSEF_CONFIGURATION
} from '../src/models/configurations.model';
import { isValidPolishNip, normalizeNip, formatNip } from '../src/models/nip.util';
import {
  buildAuthTokenRequestXml,
  parseAndValidateKsefCredentials,
  signAuthTokenRequestXades
} from '../src/services/ksefXadesSigner';
import {
  mapKsefInvoiceToDocumentRecord,
  parseKsefInvoiceXml
} from '../src/services/ksefXmlParser';
import {
  buildKsefVerificationQrUrl,
  renderKsefInvoicePdfBuffer
} from '../src/services/ksefPdfRenderer';
import {
  KsefApiClient,
  KsefBatchDeadlineError,
  KsefRateLimitError,
  clearWarmKsefTokenCache
} from '../src/services/ksefClient';
import {
  buildNextIgnoredKsefNumbers,
  computeKsefSyncWindowFrom,
  isKsefNumberIgnored,
  resolveSyncSubjectTypes
} from '../src/services/ksefSyncService';

const SAMPLE_FA3_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Naglowek>
    <KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza>
    <WariantFormularza>3</WariantFormularza>
  </Naglowek>
  <Podmiot1>
    <DaneIdentyfikacyjne>
      <NIP>5250007738</NIP>
      <Nazwa>Związek Stowarzyszeń ESN Polska</Nazwa>
    </DaneIdentyfikacyjne>
    <Adres>
      <KodKraju>PL</KodKraju>
      <AdresL1>ul. Przykładowa 10</AdresL1>
      <AdresL2>00-001 Warszawa</AdresL2>
    </Adres>
  </Podmiot1>
  <Podmiot2>
    <DaneIdentyfikacyjne>
      <NIP>6770001234</NIP>
      <Nazwa>Akademia Górniczo-Hutnicza w Krakowie</Nazwa>
    </DaneIdentyfikacyjne>
    <Adres>
      <KodKraju>PL</KodKraju>
      <AdresL1>al. Mickiewicza 30</AdresL1>
      <AdresL2>30-059 Kraków</AdresL2>
    </Adres>
  </Podmiot2>
  <Podmiot3>
    <DaneIdentyfikacyjne>
      <NIP>6772345678</NIP>
      <Nazwa>Stowarzyszenie ESN AGH</Nazwa>
    </DaneIdentyfikacyjne>
    <Rola>2</Rola>
  </Podmiot3>
  <Fa>
    <KodWaluty>PLN</KodWaluty>
    <P_1>2026-11-28</P_1>
    <P_2>FV/2026/11/042</P_2>
    <P_6>2026-11-25</P_6>
    <P_13_1>1000.00</P_13_1>
    <P_14_1>230.00</P_14_1>
    <P_15>1230.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
    <FaWiersz>
      <NrWierszaFa>1</NrWierszaFa>
      <P_7>Karty ESNcard oraz materiały promocyjne</P_7>
      <P_8A>szt.</P_8A>
      <P_8B>50</P_8B>
      <P_11>1000.00</P_11>
      <P_12>23</P_12>
    </FaWiersz>
    <Platnosc>
      <TerminPlatnosci>
        <Termin>2026-12-12</Termin>
      </TerminPlatnosci>
      <RachunekBankowy>
        <NrRB>PL61109010140000071219812874</NrRB>
      </RachunekBankowy>
    </Platnosc>
  </Fa>
</Faktura>`;

test('Polish NIP normalization and checksum validation', () => {
  assert.strictEqual(normalizeNip('PL 525-000-77-38'), '5250007738');
  assert.strictEqual(isValidPolishNip('525-000-77-38'), true);
  assert.strictEqual(isValidPolishNip('1234567890'), false);
  assert.strictEqual(isValidPolishNip('0000000000'), false);
  assert.strictEqual(formatNip('5250007738'), '525-000-77-38');
});

test('XAdES-BES signing & XMLDSig verification (RSA-2048, ECDSA P-256, passphrase, guards)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksef-test-'));
  try {
    // 1. RSA-2048
    const rsaKey = path.join(tmpDir, 'rsa.key');
    const rsaCert = path.join(tmpDir, 'rsa.crt');
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout "${rsaKey}" -out "${rsaCert}" -days 1 -nodes -subj "/CN=ESN Poland/O=ESN/C=PL"`,
      { stdio: 'pipe' }
    );
    const rsaCertPem = fs.readFileSync(rsaCert, 'utf8');
    const rsaKeyPem = fs.readFileSync(rsaKey, 'utf8');
    const rsaMeta = parseAndValidateKsefCredentials(rsaCertPem, rsaKeyPem);
    assert.strictEqual(rsaMeta.info.keyType, 'rsa');
    assert.strictEqual(rsaMeta.info.isExpired, false);

    const authXml = buildAuthTokenRequestXml({ challenge: '20261201-CR-TEST', nip: '5250007738' });
    const signedRsaXml = signAuthTokenRequestXades({
      authTokenRequestXml: authXml,
      certificatePem: rsaCertPem,
      privateKeyPem: rsaKeyPem
    });
    assert.ok(signedRsaXml.includes('SignedProperties'));
    assert.ok(signedRsaXml.includes('SignatureValue'));

    const verifierRsa = new SignedXml({ publicCert: rsaCertPem });
    verifierRsa.loadSignature(signedRsaXml.match(/<ds:Signature[\s\S]*<\/ds:Signature>/)![0]);
    assert.strictEqual(verifierRsa.checkSignature(signedRsaXml), true);

    // 2. ECDSA P-256
    const ecKey = path.join(tmpDir, 'ec.key');
    const ecCert = path.join(tmpDir, 'ec.crt');
    execSync(
      `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -keyout "${ecKey}" -out "${ecCert}" -days 1 -nodes -subj "/CN=ESN Poland EC/C=PL"`,
      { stdio: 'pipe' }
    );
    const ecCertPem = fs.readFileSync(ecCert, 'utf8');
    const ecKeyPem = fs.readFileSync(ecKey, 'utf8');
    const ecMeta = parseAndValidateKsefCredentials(ecCertPem, ecKeyPem);
    assert.strictEqual(ecMeta.info.keyType, 'ec');

    const signedEcXml = signAuthTokenRequestXades({
      authTokenRequestXml: authXml,
      certificatePem: ecCertPem,
      privateKeyPem: ecKeyPem
    });
    assert.ok(signedEcXml.includes('ecdsa-sha256'));

    const verifierEc = new SignedXml({ publicCert: ecCertPem });
    (verifierEc as any).SignatureAlgorithms['http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256'] = class {
      verifySignature = (material: string | Buffer, key: crypto.KeyLike, signatureValue: string) =>
        crypto.verify(
          'sha256',
          Buffer.from(material),
          { key: crypto.createPublicKey(key as any), dsaEncoding: 'ieee-p1363' },
          Buffer.from(signatureValue, 'base64')
        );
      getAlgorithmName = () => 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256';
    };
    verifierEc.loadSignature(signedEcXml.match(/<ds:Signature[\s\S]*<\/ds:Signature>/)![0]);
    assert.strictEqual(verifierEc.checkSignature(signedEcXml), true);

    // 3. Mismatched key rejection
    assert.throws(() => parseAndValidateKsefCredentials(rsaCertPem, ecKeyPem), /does not match/);

    // 4. Passphrase-encrypted RSA key & wrong passphrase rejection
    const encKey = path.join(tmpDir, 'rsa-enc.key');
    const encCert = path.join(tmpDir, 'rsa-enc.crt');
    execSync(
      `openssl genrsa -aes256 -passout pass:secret123 -out "${encKey}" 2048 && openssl req -new -x509 -key "${encKey}" -passin pass:secret123 -out "${encCert}" -days 1 -subj "/CN=ESN Poland Enc/C=PL"`,
      { stdio: 'pipe', shell: '/bin/bash' }
    );
    const encCertPem = fs.readFileSync(encCert, 'utf8');
    const encKeyPem = fs.readFileSync(encKey, 'utf8');
    const encSigned = signAuthTokenRequestXades({
      authTokenRequestXml: authXml,
      certificatePem: encCertPem,
      privateKeyPem: encKeyPem,
      passphrase: 'secret123'
    });
    const verifierEnc = new SignedXml({ publicCert: encCertPem });
    verifierEnc.loadSignature(encSigned.match(/<ds:Signature[\s\S]*<\/ds:Signature>/)![0]);
    assert.strictEqual(verifierEnc.checkSignature(encSigned), true);
    assert.throws(() => parseAndValidateKsefCredentials(encCertPem, encKeyPem, 'wrongpass'), /Invalid private key/);

    // 5. Oversized PEM input rejection (>32KB)
    const oversized = 'A'.repeat(33 * 1024);
    assert.throws(() => parseAndValidateKsefCredentials(oversized, rsaKeyPem), /maximum allowed size/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FA(3) XML parsing, DocumentRecord mapping, foreign currency & zero-amount guards', () => {
  const parsed = parseKsefInvoiceXml(SAMPLE_FA3_XML, '5250007738-20261128-ABCDEF123456-01');
  assert.strictEqual(parsed.invoiceNumber, 'FV/2026/11/042');
  assert.strictEqual(parsed.sellerNip, '5250007738');
  assert.strictEqual(parsed.buyerNip, '6770001234');
  assert.strictEqual(parsed.thirdParties.length, 1);
  assert.strictEqual(parsed.thirdParties[0].taxId, '6772345678');
  assert.strictEqual(parsed.netAmount, 1000);
  assert.strictEqual(parsed.vatAmount, 230);
  assert.strictEqual(parsed.grossAmount, 1230);
  assert.strictEqual(parsed.paymentDeadline, '2026-12-12');

  const docRecord = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: '5250007738',
    subjectHint: 'Subject1'
  });
  assert.strictEqual(docRecord.documentType, 'REVENUE');
  assert.strictEqual(docRecord.codeAllocations.length, 0);
  assert.strictEqual(docRecord.issuedToTaxId, '6770001234');
  assert.strictEqual(docRecord.originalCurrency, '');

  // Foreign non-EUR/PLN currency & 0-amount correction invoice handling
  const usdZeroKorXml = `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Podmiot1><DaneIdentyfikacyjne><NIP>1111111111</NIP><Nazwa>Vendor US</Nazwa></DaneIdentyfikacyjne></Podmiot1>
  <Podmiot2><DaneIdentyfikacyjne><NIP>5250007738</NIP><Nazwa>ESN Polska</Nazwa></DaneIdentyfikacyjne></Podmiot2>
  <Fa>
    <KodWaluty>USD</KodWaluty>
    <P_1>2026-11-30</P_1>
    <P_2>KOR/2026/11/01</P_2>
    <P_13_1>0.00</P_13_1>
    <P_14_1>0.00</P_14_1>
    <P_15>0.00</P_15>
    <RodzajFaktury>KOR</RodzajFaktury>
    <FaWiersz><NrWierszaFa>1</NrWierszaFa><P_7>SaaS License</P_7></FaWiersz>
  </Fa>
</Faktura>`;

  const parsedUsd = parseKsefInvoiceXml(usdZeroKorXml, '1111111111-20261130-XYZ987654321-01');
  assert.strictEqual(parsedUsd.originalCurrency, 'USD');
  assert.ok(parsedUsd.notesSummary.includes('[0.00 USD]'));

  const mappedZero = mapKsefInvoiceToDocumentRecord({
    parsed: parsedUsd,
    esnPolandNip: '5250007738',
    subjectHint: 'Subject2',
    existing: Object.assign(Object.create(null), {
      id: 'ksef_existing_zero',
      grossAmount: 0,
      netAmount: 0,
      vatAmount: 0,
      notes: ''
    })
  });
  assert.strictEqual(mappedZero.documentType, 'COST');
  assert.strictEqual(mappedZero.originalCurrency, 'USD');
  assert.strictEqual(mappedZero.grossAmount, 0);
  assert.strictEqual(mappedZero.netAmount, 0);
  assert.strictEqual(mappedZero.vatAmount, 0);
});

test('Official CIRFMF/ksef-pdf-generator rendering & KSeF QR URL generation', async () => {
  const parsed = parseKsefInvoiceXml(SAMPLE_FA3_XML, '5250007738-20261128-ABCDEF123456-01');
  const qrUrl = buildKsefVerificationQrUrl({
    rawXml: SAMPLE_FA3_XML,
    sellerNip: parsed.sellerNip,
    issuedOn: parsed.issuedOn,
    environment: 'PROD'
  });
  assert.ok(qrUrl && qrUrl.startsWith('https://qr.ksef.mf.gov.pl/invoice/5250007738/28-11-2026/'));

  const pdfBuf = await renderKsefInvoicePdfBuffer({
    rawXml: SAMPLE_FA3_XML,
    parsed,
    environment: 'PROD',
    ksefAcquisitionDate: '2026-11-28T12:00:00Z'
  });
  assert.strictEqual(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(pdfBuf.byteLength > 5000);
});

test('KsefApiClient rate-limit backoff & fast-fail on short retry budget', async () => {
  clearWarmKsefTokenCache();
  const client = new KsefApiClient('TEST', { maxRetryWaitMs: 500, deadlineMs: Date.now() + 10000 });

  // Mock http instance for controlled 429 test
  let attempts = 0;
  (client as any).http = {
    get: async () => {
      attempts += 1;
      const err: any = new Error('Request failed with status code 429');
      err.response = {
        status: 429,
        headers: { 'retry-after': '50' },
        data: { status: { code: 429, description: 'Too Many Requests' } }
      };
      throw err;
    }
  };

  await assert.rejects(
    () => client.downloadInvoiceXml('dummy-token', '5250007738-20261128-ABCDEF123456-01'),
    (err: any) => err instanceof KsefRateLimitError && err.retryAfterSeconds === 50
  );
  assert.strictEqual(attempts, 1);
});

test('KSeF ignored numbers list adds, detects, deduplicates, and removes numbers safely', () => {
  let ignored = buildNextIgnoredKsefNumbers(undefined, '5250007738-20261128-ABCDEF123456-01', 'ADD');
  assert.deepStrictEqual(ignored, ['5250007738-20261128-ABCDEF123456-01']);
  assert.strictEqual(isKsefNumberIgnored(ignored, ' 5250007738-20261128-ABCDEF123456-01 '), true);

  // Adding the same number twice stays deduplicated
  ignored = buildNextIgnoredKsefNumbers(ignored, '5250007738-20261128-ABCDEF123456-01', 'ADD');
  assert.strictEqual(ignored.length, 1);

  ignored = buildNextIgnoredKsefNumbers(ignored, '5250007738-20261128-ABCDEF123456-02', 'ADD');
  assert.strictEqual(ignored.length, 2);
  assert.strictEqual(isKsefNumberIgnored(ignored, '5250007738-20261128-ABCDEF123456-02'), true);

  // Removing one restores it for sync without affecting others
  ignored = buildNextIgnoredKsefNumbers(ignored, '5250007738-20261128-ABCDEF123456-01', 'REMOVE');
  assert.strictEqual(isKsefNumberIgnored(ignored, '5250007738-20261128-ABCDEF123456-01'), false);
  assert.deepStrictEqual(ignored, ['5250007738-20261128-ABCDEF123456-02']);
});

test('KSeF parser extracts DaneFaKorygowanej references for KOR invoices with negative totals', () => {
  const korXml = `<?xml version="1.0" encoding="UTF-8"?>
  <Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
    <Podmiot1>
      <DaneIdentyfikacyjne><NIP>5260250995</NIP><Nazwa>Test Vendor</Nazwa></DaneIdentyfikacyjne>
    </Podmiot1>
    <Podmiot2>
      <DaneIdentyfikacyjne><NIP>5250007738</NIP><Nazwa>ESN Poland</Nazwa></DaneIdentyfikacyjne>
    </Podmiot2>
    <Fa>
      <KodWaluty>PLN</KodWaluty>
      <P_1>2026-06-15</P_1>
      <P_2>KOR/01/2026</P_2>
      <P_13_1>-813.01</P_13_1>
      <P_14_1>-186.99</P_14_1>
      <P_15>-1000.00</P_15>
      <RodzajFaktury>KOR</RodzajFaktury>
      <DaneFaKorygowanej>
        <DataWystFaKorygowanej>2026-06-01</DataWystFaKorygowanej>
        <NrFaKorygowanej>FV/001/2026</NrFaKorygowanej>
        <NrKSeFFaKorygowanej>5260250995-20260601-AAAAAA111111-01</NrKSeFFaKorygowanej>
      </DaneFaKorygowanej>
      <DaneFaKorygowanej>
        <DataWystFaKorygowanej>2026-06-05</DataWystFaKorygowanej>
        <NrFaKorygowanej>KOR/00/2026</NrFaKorygowanej>
      </DaneFaKorygowanej>
    </Fa>
  </Faktura>`;

  const ksefNum = '5260250995-20260615-BBBBBB222222-02';
  const parsed = parseKsefInvoiceXml(korXml, ksefNum);
  assert.strictEqual(parsed.invoiceType, 'KOR');
  assert.strictEqual(parsed.grossAmount, -1000);
  assert.strictEqual(parsed.netAmount, -813.01);
  assert.strictEqual(parsed.vatAmount, -186.99);
  assert.deepStrictEqual(parsed.correctedInvoiceNumbers, ['FV/001/2026', 'KOR/00/2026']);
  assert.deepStrictEqual(parsed.correctedKsefNumbers, ['5260250995-20260601-AAAAAA111111-01']);

  const doc = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: '5250007738',
    subjectHint: 'Subject2'
  });
  assert.strictEqual(doc.ksefInvoiceType, 'KOR');
  assert.strictEqual(doc.grossAmount, -1000);
  assert.deepStrictEqual(doc.ksefCorrectedInvoiceNumbers, ['FV/001/2026', 'KOR/00/2026']);
  assert.deepStrictEqual(doc.ksefCorrectedKsefNumbers, ['5260250995-20260601-AAAAAA111111-01']);
});

test('KSeF parser includes Rozliczenie Obciazenia (deposits/kaucja) and Odliczenia in payable amounts and backfills legacy records', () => {
  const makroXml = `<?xml version="1.0" encoding="UTF-8"?>
  <ns0:Faktura xmlns:ns0="http://crd.gov.pl/wzor/2025/06/25/13775/">
    <ns0:Podmiot1>
      <ns0:DaneIdentyfikacyjne><ns0:NIP>5220002860</ns0:NIP><ns0:Nazwa>MAKRO CASH AND CARRY POLSKA S.A.</ns0:Nazwa></ns0:DaneIdentyfikacyjne>
    </ns0:Podmiot1>
    <ns0:Podmiot2>
      <ns0:DaneIdentyfikacyjne><ns0:NIP>1182229216</ns0:NIP><ns0:Nazwa>Związek Stowarzyszeń ESN Polska</ns0:Nazwa></ns0:DaneIdentyfikacyjne>
    </ns0:Podmiot2>
    <ns0:Fa>
      <ns0:KodWaluty>PLN</ns0:KodWaluty>
      <ns0:P_1>2026-03-18</ns0:P_1>
      <ns0:P_2>0/0(017)0007/077088</ns0:P_2>
      <ns0:P_6>2026-03-18</ns0:P_6>
      <ns0:P_13_1>336.32</ns0:P_13_1>
      <ns0:P_14_1>77.35</ns0:P_14_1>
      <ns0:P_13_3>49.98</ns0:P_13_3>
      <ns0:P_14_3>2.50</ns0:P_14_3>
      <ns0:P_15>466.15</ns0:P_15>
      <ns0:RodzajFaktury>VAT</ns0:RodzajFaktury>
      <ns0:Rozliczenie>
        <ns0:Obciazenia><ns0:Kwota>24.00</ns0:Kwota><ns0:Powod>22775 KAUCJA ALU 24X0,5ZŁ</ns0:Powod></ns0:Obciazenia>
        <ns0:Obciazenia><ns0:Kwota>0.50</ns0:Kwota><ns0:Powod>22775 KAUCJA ALU 1X0,5ZŁ</ns0:Powod></ns0:Obciazenia>
        <ns0:SumaObciazen>24.50</ns0:SumaObciazen>
        <ns0:DoZaplaty>490.65</ns0:DoZaplaty>
      </ns0:Rozliczenie>
    </ns0:Fa>
  </ns0:Faktura>`;

  const ksefNum = '5220002860-20260318-762618400007-C5';
  const parsed = parseKsefInvoiceXml(makroXml, ksefNum);
  assert.strictEqual(parsed.invoiceSubtotalGrossAmount, 466.15);
  assert.strictEqual(parsed.additionalChargesAmount, 24.5);
  assert.strictEqual(parsed.grossAmount, 490.65);
  assert.strictEqual(parsed.vatAmount, 79.85);
  assert.strictEqual(parsed.netAmount, 410.8);
  assert.strictEqual(parsed.settlementCharges.length, 2);
  assert.strictEqual(parsed.settlementCharges[0].kind, 'CHARGE');
  assert.strictEqual(parsed.settlementCharges[0].amount, 24);
  assert.strictEqual(parsed.settlementCharges[0].reason, '22775 KAUCJA ALU 24X0,5ZŁ');

  const freshDoc = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: '1182229216',
    subjectHint: 'Subject2'
  });
  assert.strictEqual(freshDoc.grossAmount, 490.65);
  assert.strictEqual(freshDoc.invoiceSubtotalGrossAmount, 466.15);
  assert.strictEqual(freshDoc.additionalChargesAmount, 24.5);
  assert.strictEqual(freshDoc.vatAmount, 79.85);
  assert.strictEqual(freshDoc.netAmount, 410.8);
  assert.strictEqual(freshDoc.ksefSettlementChecked, true);

  // Legacy doc saved earlier with P_15 = 466.15 gets upgraded automatically once
  const legacyDoc = new DocumentRecord({
    id: 'ksef_5220002860-20260318-762618400007-C5',
    year: 2026,
    documentType: 'COST',
    ksefNumber: ksefNum,
    grossAmount: 466.15,
    vatAmount: 79.85,
    netAmount: 386.3,
    ksefSettlementChecked: false
  });
  const backfilled = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: '1182229216',
    subjectHint: 'Subject2',
    existing: legacyDoc
  });
  assert.strictEqual(backfilled.grossAmount, 490.65);
  assert.strictEqual(backfilled.netAmount, 410.8);
  assert.strictEqual(backfilled.additionalChargesAmount, 24.5);
  assert.strictEqual(backfilled.ksefSettlementChecked, true);

  // If already checked (user manually customized), re-mapping does not overwrite manual grossAmount
  const customizedDoc = new DocumentRecord({
    ...backfilled,
    grossAmount: 480,
    netAmount: 400.15,
    ksefSettlementChecked: true
  });
  const preserved = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: '1182229216',
    subjectHint: 'Subject2',
    existing: customizedDoc
  });
  assert.strictEqual(preserved.grossAmount, 480);

  // Odliczenia (deposit return deduction) subtracts from gross & net while keeping VAT intact
  const deductionXml = `<?xml version="1.0" encoding="UTF-8"?>
  <Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
    <Podmiot1><DaneIdentyfikacyjne><NIP>5220002860</NIP><Nazwa>Vendor</Nazwa></DaneIdentyfikacyjne></Podmiot1>
    <Podmiot2><DaneIdentyfikacyjne><NIP>1182229216</NIP><Nazwa>ESN</Nazwa></DaneIdentyfikacyjne></Podmiot2>
    <Fa>
      <KodWaluty>PLN</KodWaluty>
      <P_1>2026-03-19</P_1>
      <P_2>FV/DED/1</P_2>
      <P_13_1>81.30</P_13_1>
      <P_14_1>18.70</P_14_1>
      <P_15>100.00</P_15>
      <RodzajFaktury>VAT</RodzajFaktury>
      <Rozliczenie>
        <Odliczenia><Kwota>10.00</Kwota><Powod>Zwrot kaucji</Powod></Odliczenia>
        <SumaOdliczen>10.00</SumaOdliczen>
      </Rozliczenie>
    </Fa>
  </Faktura>`;
  const dedParsed = parseKsefInvoiceXml(deductionXml, '5220002860-20260319-AAAAAA000001-01');
  assert.strictEqual(dedParsed.additionalChargesAmount, -10);
  assert.strictEqual(dedParsed.settlementCharges[0].amount, -10);
  assert.strictEqual(dedParsed.grossAmount, 90);
  assert.strictEqual(dedParsed.vatAmount, 18.7);
  assert.strictEqual(dedParsed.netAmount, 71.3);

  // Backward compatibility: legacy stored DEDUCTION item with positive magnitude normalizes to signed negative on load
  const legacyDedDoc = new DocumentRecord({
    id: 'legacy_ded',
    year: 2026,
    grossAmount: 90,
    vatAmount: 18.7,
    netAmount: 71.3,
    settlementCharges: [{ id: 'c_old', kind: 'DEDUCTION', amount: 10, reason: 'Zwrot', source: 'KSEF' }]
  });
  assert.strictEqual(legacyDedDoc.additionalChargesAmount, -10);
  assert.strictEqual(legacyDedDoc.settlementCharges[0].amount, -10);
});

test('cleanKsefModuleConfiguration normalizes fields and Configurations preserves omitted vs valid ksefConfig', () => {
  const cleaned = cleanKsefModuleConfiguration({
    enabled: true,
    environment: 'PROD',
    esnPolandNip: 'PL 525-000-77-38',
    autoSyncEnabled: true,
    syncIntervalMinutes: 15.9,
    generatePdfOnSync: false,
    syncSubject3: true,
    initialSyncFromDate: ' 2026-01-01 '
  });
  assert.deepStrictEqual(cleaned, {
    enabled: true,
    environment: 'PROD',
    esnPolandNip: '5250007738',
    autoSyncEnabled: true,
    syncIntervalMinutes: 15,
    generatePdfOnSync: false,
    syncSubject3: true,
    initialSyncFromDate: '2026-01-01'
  });

  const fallback = cleanKsefModuleConfiguration({ environment: 'INVALID', syncIntervalMinutes: 0 });
  assert.deepStrictEqual(fallback, DEFAULT_KSEF_CONFIGURATION);
  assert.strictEqual(fallback.syncSubject3, false);

  const withoutKsef = new Configurations({
    PK: Configurations.PK,
    administratorsIds: ['admin1'],
    financesConfig: { budgetExecutionCalculationMode: 'NET' }
  });
  assert.strictEqual(withoutKsef.financesConfig.ksefConfig, undefined);
  assert.deepStrictEqual(withoutKsef.validate(), []);

  const invalidNipCfg = new Configurations({
    PK: Configurations.PK,
    administratorsIds: ['admin1'],
    financesConfig: {
      budgetExecutionCalculationMode: 'NET',
      ksefConfig: { ...cleaned, esnPolandNip: '1234567890' }
    }
  });
  assert.ok(invalidNipCfg.validate().includes('financesConfig.ksefConfig.esnPolandNip'));
});

test('KSeF sync subject selection defaults to Subject1/Subject2 and watermark takes precedence over initialSyncFromDate', () => {
  assert.deepStrictEqual(resolveSyncSubjectTypes(false), ['Subject1', 'Subject2']);
  assert.deepStrictEqual(resolveSyncSubjectTypes(true), ['Subject1', 'Subject2', 'Subject3']);
  assert.deepStrictEqual(resolveSyncSubjectTypes(false, ['Subject3']), ['Subject3']);

  const fromWithWatermark = computeKsefSyncWindowFrom(undefined, '2026-12-01T12:00:00.000Z', '2026-01-01');
  assert.strictEqual(fromWithWatermark, '2026-12-01T11:45:00.000Z');

  const fromInitial = computeKsefSyncWindowFrom(undefined, undefined, '2026-01-01T00:00:00.000Z');
  assert.strictEqual(fromInitial, '2026-01-01T00:00:00.000Z');

  const fromOverride = computeKsefSyncWindowFrom('2026-06-01T00:00:00.000Z', '2026-12-01T12:00:00.000Z', '2026-01-01');
  assert.strictEqual(fromOverride, '2026-06-01T00:00:00.000Z');
});

test('KsefApiClient.iterateInvoicesMetadata streams pages, invokes onRateLimitWait, and enforces deadlineMs', async () => {
  const waitEvents: number[] = [];
  const client = new KsefApiClient('TEST', {
    maxRetryWaitMs: 3000,
    deadlineMs: Date.now() + 10000,
    onRateLimitWait: ({ retryAfterSeconds }) => {
      waitEvents.push(retryAfterSeconds);
    }
  });

  let callIdx = 0;
  (client as any).http = {
    post: async (_url: string, _body: any, cfg: any) => {
      callIdx += 1;
      if (callIdx === 1) {
        const err: any = new Error('429');
        err.response = { status: 429, headers: { 'retry-after': '0' }, data: 'po 1 sekundzie' };
        throw err;
      }
      if (cfg.params.pageOffset === 0) {
        return {
          data: {
            invoices: Array.from({ length: 10 }, (_, idx) => ({ ksefNumber: `KSEF-${idx}` })),
            hasMore: true,
            isTruncated: false
          }
        };
      }
      return {
        data: {
          invoices: [{ ksefNumber: 'KSEF-10' }, { ksefNumber: 'KSEF-0' }],
          hasMore: false,
          isTruncated: false
        }
      };
    }
  };

  const pages = [];
  for await (const page of client.iterateInvoicesMetadata({
    accessToken: 'tok',
    subjectType: 'Subject2',
    fromIso: '2026-12-01T00:00:00.000Z',
    toIso: '2026-12-02T00:00:00.000Z',
    pageSize: 10
  })) {
    pages.push(page);
  }

  assert.deepStrictEqual(waitEvents, [1]);
  assert.strictEqual(pages.length, 2);
  assert.strictEqual(pages[0].windowCompleted, false);
  assert.strictEqual(pages[0].invoices.length, 10);
  assert.strictEqual(pages[1].windowCompleted, true);
  assert.strictEqual(pages[1].invoices.length, 1);

  const expiredClient = new KsefApiClient('TEST', { deadlineMs: Date.now() - 10 });
  await assert.rejects(
    async () => {
      for await (const _ of expiredClient.iterateInvoicesMetadata({
        accessToken: 'tok',
        subjectType: 'Subject1',
        fromIso: '2026-12-01T00:00:00.000Z',
        toIso: '2026-12-02T00:00:00.000Z'
      })) {
        // should not yield
      }
    },
    (err: any) => err instanceof KsefBatchDeadlineError
  );
});
