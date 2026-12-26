import test from 'node:test';
import assert from 'node:assert/strict';
import { AdvanceRecord, DelegationRecord } from '../src/models/subledgers.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { BankTransactionRecord } from '../src/models/cashflow-transaction.model';
import { buildAdvanceSummaryPdfHtml } from '../../front-end/src/app/tabs/finances/utils/advance-summary-pdf.util';

test('buildAdvanceSummaryPdfHtml: PLN domestic advance (NRB, no SWIFT, accounting format, exclusions, dynamic numbering)', () => {
  const adv = new AdvanceRecord({
    id: 'adv_1',
    year: 2026,
    advanceNumber: '04/2026',
    recipientName: 'Jan <script>alert(1)</script> Kowalski',
    recipientEmail: 'secret-email@esn.pl',
    recipientAddress: 'ul. Tajna 99, Warszawa',
    budgetCode: 'SECRET-CODE-99',
    sourceRequestId: 'REQ-HIDDEN-123',
    explanationAndBudget: 'SECRET-EXPLANATION',
    notes: 'INTERNAL-ACCOUNTING-NOTE',
    iban: '61109010140000071219812874',
    swiftBic: '',
    payoutDate: '2026-12-01',
    settledDate: '2026-12-12',
    payoutGrossAmount: 1000,
    usedGrossAmount: 1150,
    usedNetAmount: 987.65,
    remainingBalance: -150,
    currency: 'PLN',
    isSettled: true,
    payoutTxId: 'tx_out',
    settlementTxId: 'tx_topup',
    settlementRequest: {
      status: 'SUBMITTED',
      managerMessage: 'HIDDEN-SR-MSG',
      submission: { explanation: 'HIDDEN-SUBMISSION-TEXT', items: [], returnConfirmations: [] }
    },
    settledDocumentSummaries: [
      {
        id: 'doc_1',
        invoiceNumber: 'FV/1/2026',
        issuedBy: 'Hotel Centrum',
        issuedOn: '2026-12-04',
        grossAmount: 850,
        netAmount: 700,
        currency: 'PLN',
        allocatedAmount: 850
      }
    ],
    settledDelegationSummaries: [
      {
        id: 'del_1',
        sequenceNumber: '03/12/2026',
        recipientName: 'Jan Kowalski',
        purpose: 'Szkolenie',
        date: '2026-12-06',
        costsAmount: 200,
        diemAmount: 100,
        totalAmount: 300,
        currency: 'PLN',
        allocatedAmount: 300
      }
    ]
  });

  const docs = [
    new DocumentRecord({
      id: 'doc_1',
      year: 2026,
      invoiceNumber: 'FV/1/2026',
      ksefNumber: '5250001122-20261204-AB12CD',
      issuedBy: 'Hotel Centrum',
      issuedByTaxId: '5250001122',
      issuedOn: '2026-12-04',
      grossAmount: 850,
      netAmount: 700,
      vatAmount: 150,
      currency: 'PLN',
      codeAllocations: [{ code: 'DOC-SECRET-CODE', amount: 850 }]
    })
  ];

  const dels = [
    new DelegationRecord({
      id: 'del_1',
      year: 2026,
      sequenceNumber: '03/12/2026',
      recipientName: 'Jan Kowalski',
      purpose: 'Szkolenie delegatów',
      receivedDate: '2026-12-05',
      settledDate: '2026-12-10',
      costsAmount: 200,
      diemAmount: 100,
      totalSettledAmount: 300
    })
  ];

  const txs = [
    new BankTransactionRecord({
      id: 'tx_out',
      year: 2026,
      bookingDate: '2026-12-01',
      operationDate: '2026-12-01',
      partyName: 'Jan Kowalski',
      transferTitle: 'Wypłata zaliczki',
      amount: -1000,
      currency: 'PLN'
    }),
    new BankTransactionRecord({
      id: 'tx_topup',
      year: 2026,
      bookingDate: '2026-12-12',
      operationDate: '2026-12-11',
      partyName: 'Jan Kowalski',
      transferTitle: 'Dopłata do zaliczki',
      amount: -150,
      currency: 'PLN'
    })
  ];

  const html = buildAdvanceSummaryPdfHtml({
    advance: adv,
    documents: docs,
    delegations: dels,
    transactions: txs,
    isEn: false,
    numberFormatMode: 'ACCOUNTING',
    numberLocale: 'pl',
    appOrgName: { pl: 'Związek stowarzyszeń ESN Polska', en: 'ESN Poland Federation' },
    exportOrgNip: '1182229216',
    footerOrgName: { pl: 'ESN Polska', en: 'ESN Poland' },
    generatedAt: new Date('2026-12-23T21:15:00.000Z')
  });

  // Clean filename title without slash, original number in H1 + full organisation subtitle with NIP
  assert.match(html, /<title>Rozliczenie zaliczki 04_2026<\/title>/);
  assert.match(html, /<h1>Rozliczenie zaliczki 04\/2026<\/h1>/);
  assert.match(html, /<div class="subtitle">Związek stowarzyszeń ESN Polska \(NIP: 118-222-92-16\)<\/div>/);
  assert.match(html, /class="fallback-footer-right">ESN Polska<\/span>/);

  // Zero silent fallback when org name / NIP or footer is empty
  const htmlNoConfig = buildAdvanceSummaryPdfHtml({
    advance: adv,
    documents: docs,
    delegations: dels,
    transactions: txs,
    isEn: false,
    numberFormatMode: 'ACCOUNTING',
    numberLocale: 'pl',
    appOrgName: { pl: '', en: 'ESN Poland Federation' },
    exportOrgNip: '',
    footerOrgName: { pl: '', en: 'ESN Poland' },
    generatedAt: new Date('2026-12-23T21:15:00.000Z')
  });
  assert.doesNotMatch(htmlNoConfig, /<div class="subtitle">/);
  assert.match(htmlNoConfig, /class="fallback-footer-right"><\/span>/);

  // XSS escaping
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  // Excluded sensitive / unwanted fields
  for (const forbidden of [
    'secret-email@esn.pl',
    'ul. Tajna 99',
    'SECRET-CODE-99',
    'REQ-HIDDEN-123',
    'SECRET-EXPLANATION',
    'INTERNAL-ACCOUNTING-NOTE',
    'HIDDEN-SR-MSG',
    'HIDDEN-SUBMISSION-TEXT',
    'DOC-SECRET-CODE',
    '987,65', // no net in Rozliczono KPI
    '150,00&nbsp;PLN</td>', // no VAT column
    'SWIFT / BIC'
  ]) {
    assert.ok(!html.includes(forbidden), `Expected HTML NOT to contain: ${forbidden}`);
  }

  // NRB label & formatting
  assert.ok(html.includes('Rachunek bankowy (NRB)'));
  assert.ok(html.includes('61 1090 1014 0000 0712 1981 2874'));

  // Accounting parentheses for negative amounts (balance -150, tx -1000, tx -150)
  assert.ok(html.includes('(150,00)\u00a0PLN'));
  assert.ok(html.includes('(1\u00a0000,00)\u00a0PLN'));
  assert.ok(html.includes('Dopłata'));
  assert.ok(html.includes('Do dopłaty'));

  // Duplicate booking/operation date collapsed on tx_out, shown on tx_topup
  assert.ok(html.includes('11.12.2026'));

  // Document & delegation dates and labels
  assert.ok(html.includes('Data wystawienia'));
  assert.ok(html.includes('Data złożenia'));
  assert.ok(html.includes('05.12.2026')); // receivedDate, NOT settledDate 10.12.2026
  assert.ok(html.includes('5250001122-20261204-AB12CD'));
  assert.ok(html.includes('NIP: 5250001122'));
  assert.ok(html.includes('Razem rozliczono (dokumenty + delegacje)'));
  assert.ok(html.includes('1. Dane podstawowe'));
  assert.ok(html.includes('4. Powiązane delegacje'));
  assert.ok(!html.includes('Powiązane delegacje (PLN)'));
});

test('buildAdvanceSummaryPdfHtml: EUR advance keeps EUR without PLN conversion, converts only cross-currency document via NBP rate', () => {
  const adv = new AdvanceRecord({
    id: 'adv_eur',
    year: 2026,
    advanceNumber: '02/2026',
    recipientName: 'Anna Nowak',
    iban: 'PL61109010140000071219812874',
    swiftBic: 'WBKPPLPP',
    payoutDate: '2026-12-01',
    payoutGrossAmount: 300,
    usedGrossAmount: 250,
    currency: 'EUR',
    isSettled: false,
    settledDocumentSummaries: [
      {
        id: 'doc_eur',
        invoiceNumber: 'INV/EUR/1',
        issuedBy: 'EuroHotel',
        issuedOn: '2026-12-02',
        grossAmount: 200,
        netAmount: 200,
        currency: 'EUR',
        allocatedAmount: 200
      },
      {
        id: 'doc_pln',
        invoiceNumber: 'FV/PLN/2',
        issuedBy: 'PKP',
        issuedOn: '2026-12-03',
        grossAmount: 215,
        netAmount: 215,
        currency: 'PLN',
        allocatedAmount: 215
      }
    ],
    settledDelegationSummaries: []
  });

  const html = buildAdvanceSummaryPdfHtml({
    advance: adv,
    documents: [],
    documentEurRates: {
      doc_pln: { rate: 4.3, date: '2026-12-02' }
    },
    isEn: true,
    numberFormatMode: 'STANDARD',
    numberLocale: 'en',
    generatedAt: new Date('2026-12-23T21:15:00.000Z')
  });

  assert.ok(html.includes('Bank account (IBAN)'));
  assert.ok(html.includes('SWIFT / BIC'));
  assert.ok(html.includes('WBKPPLPP'));

  // Cross-currency doc conversion present (215 PLN / 4.3 = 50.00 EUR)
  assert.ok(html.includes('≈ 50.00\u00a0EUR'));
  assert.ok(html.includes('NBP 4.3000, 02.12.2026'));

  // Documents total sums in EUR (200 + 50 = 250.00 EUR)
  assert.ok(html.includes('250.00\u00a0EUR'));

  // No delegations section & no empty NBP rate box for the advance itself
  assert.ok(!html.includes('Linked delegations'));
  assert.ok(html.includes('No linked bank transactions.'));
  assert.ok(!html.includes('≈ 1,')); // no EUR->PLN conversion on advance KPIs
});

test('buildAdvanceSummaryPdfHtml: hides empty documents section when only delegations are linked', () => {
  const adv = new AdvanceRecord({
    id: 'adv_del_only',
    year: 2026,
    advanceNumber: '09/2026',
    recipientName: 'Marek Test',
    payoutDate: '2026-12-01',
    payoutGrossAmount: 300,
    usedGrossAmount: 300,
    currency: 'PLN',
    isSettled: true,
    settledDocumentSummaries: [],
    settledDelegationSummaries: [
      {
        id: 'del_only',
        sequenceNumber: '05/12/2026',
        recipientName: 'Marek Test',
        purpose: 'Konferencja',
        date: '2026-12-05',
        costsAmount: 200,
        diemAmount: 100,
        totalAmount: 300,
        currency: 'PLN',
        allocatedAmount: 300
      }
    ]
  });

  const html = buildAdvanceSummaryPdfHtml({
    advance: adv,
    isEn: false,
    numberFormatMode: 'ACCOUNTING',
    numberLocale: 'pl',
    generatedAt: new Date('2026-12-23T21:30:00.000Z')
  });

  assert.ok(!html.includes('Powiązane dokumenty'));
  assert.ok(!html.includes('Brak powiązanych dokumentów'));
  assert.ok(html.includes('3. Powiązane delegacje'));
  assert.ok(!html.includes('Razem rozliczono (dokumenty + delegacje)'));
});

test('buildAdvanceSummaryPdfHtml: renders full PDF from owner-sanitized AdvanceRecord summaries without raw records', () => {
  const adv = new AdvanceRecord({
    id: 'adv_owner',
    year: 2026,
    advanceNumber: '11/2026',
    recipientName: 'Katarzyna Nowak',
    iban: '61109010140000071219812874',
    payoutDate: '2026-12-01',
    settledDate: '2026-12-10',
    payoutGrossAmount: 500,
    usedGrossAmount: 500,
    currency: 'PLN',
    isSettled: true,
    payoutTxSummary: {
      bookingDate: '2026-12-01',
      operationDate: '2026-12-01',
      partyName: 'Katarzyna Nowak',
      transferTitle: 'Zaliczka 11/2026',
      amount: -500,
      currency: 'PLN'
    },
    settledDocumentSummaries: [
      {
        id: 'doc_owner_1',
        invoiceNumber: 'FV/99/2026',
        ksefNumber: '5250001122-20261202-OWNER1',
        issuedBy: 'Drukarnia ABC',
        issuedByTaxId: '5250001122',
        issuedOn: '2026-12-02',
        grossAmount: 200,
        netAmount: 162.6,
        currency: 'PLN',
        allocatedAmount: 200
      }
    ],
    settledDelegationSummaries: [
      {
        id: 'del_owner_1',
        sequenceNumber: '07/12/2026',
        recipientName: 'Katarzyna Nowak',
        purpose: 'Zjazd',
        date: '2026-12-10',
        receivedDate: '2026-12-04',
        costsAmount: 200,
        diemAmount: 100,
        totalAmount: 300,
        currency: 'PLN',
        allocatedAmount: 300
      }
    ]
  });

  const html = buildAdvanceSummaryPdfHtml({
    advance: adv,
    isEn: false,
    numberFormatMode: 'ACCOUNTING',
    numberLocale: 'pl',
    generatedAt: new Date('2026-12-23T23:00:00.000Z')
  });

  assert.ok(html.includes('Zaliczka 11/2026'));
  assert.ok(html.includes('5250001122-20261202-OWNER1'));
  assert.ok(html.includes('NIP: 5250001122'));
  assert.ok(html.includes('04.12.2026')); // receivedDate from summary, not settled date 10.12.2026
  assert.ok(html.includes('61 1090 1014 0000 0712 1981 2874'));
  assert.ok(html.includes('(500,00)\u00a0PLN'));
});
