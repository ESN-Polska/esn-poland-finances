import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
  DocumentRecord,
  filterDocumentRecords,
  isDocumentNeedingCoding,
  isDocumentOverdue
} from '../src/models/accounting-document.model';
import {
  BankTransactionRecord,
  filterBankTransactionRecords
} from '../src/models/cashflow-transaction.model';
import { clearFlagsForYear } from '../src/utils/flagUpdate';
import {
  matchesAmountRange,
  normalizeAmountFilterParam,
  parseAmountFilterBound
} from '../src/models/amount-filter.util';
import {
  doesPartyNameMatchEnhanced,
  doesTransactionMatchDocumentTaxId,
  extractTaxIdsFromText,
  getDocumentRemainingForTx,
  scoreOppositeTransactionMatch,
  scoreTransactionDocumentMatch
} from '../../front-end/src/app/tabs/finances/utils/transaction-document-match.util';
import { findRegistryDuplicateMatch } from '../../front-end/src/app/tabs/finances/utils/document-duplicate-match.util';

test('isDocumentOverdue detects unpaid and partially paid invoices strictly before todayIso', () => {
  const unpaidOverdue = new DocumentRecord({
    id: 'd1',
    documentType: 'COST',
    grossAmount: 100,
    netAmount: 80,
    paymentDeadline: '2026-12-06',
    status: 'UNPAID'
  });
  assert.equal(isDocumentOverdue(unpaidOverdue, false, '2026-12-07'), true);
  assert.equal(isDocumentOverdue(unpaidOverdue, false, '2026-12-06'), false);

  const partialOverdue = new DocumentRecord({
    id: 'd2',
    documentType: 'COST',
    grossAmount: 100,
    netAmount: 80,
    paymentDeadline: '2026-12-01',
    linkedTransactions: [{ txId: 't1', amount: 40, txDirection: 'OUTFLOW' }],
    paidAmount: 40
  });
  assert.equal(isDocumentOverdue(partialOverdue, false, '2026-12-07'), true);

  const paidDoc = new DocumentRecord({
    id: 'd3',
    documentType: 'COST',
    grossAmount: 100,
    netAmount: 80,
    paymentDeadline: '2026-12-01',
    linkedTransactions: [{ txId: 't1', amount: 100, txDirection: 'OUTFLOW' }],
    paidAmount: 100,
    codeAllocations: [{ id: 'a1', linkedCodeType: 'BUDGET_CODE', linkedCode: 'B1', allocatedGrossAmount: 100, allocatedVatAmount: 20, allocatedNetAmount: 80 }]
  });
  assert.equal(isDocumentOverdue(paidDoc, false, '2026-12-07'), false);

  const cancelledDoc = new DocumentRecord({
    id: 'd4',
    documentType: 'COST',
    grossAmount: 100,
    netAmount: 80,
    paymentDeadline: '2026-12-01',
    status: 'CANCELLED'
  });
  assert.equal(isDocumentOverdue(cancelledDoc, false, '2026-12-07'), false);
});

test('isDocumentNeedingCoding skips delegation-origin, cancelled, and draft documents', () => {
  assert.equal(isDocumentNeedingCoding({ status: 'UNPAID', codeAllocations: [] }), true);
  assert.equal(
    isDocumentNeedingCoding({ status: 'UNPAID', paymentOrigin: 'DELEGATION', linkedDelegationId: 'del_1', codeAllocations: [] }),
    false
  );
  assert.equal(isDocumentNeedingCoding({ status: 'CANCELLED', codeAllocations: [] }), false);
  assert.equal(isDocumentNeedingCoding({ status: 'DRAFT', codeAllocations: [] }), false);
});

test('extractTaxIdsFromText parses Polish MPP /NIP/ and /IDC/ tags and validates standalone NIPs', () => {
  // 5260250995 is a valid Polish NIP (checksum passes)
  const mpp = extractTaxIdsFromText('/VAT/23,00/IDC/5260250995/INV/FV 12/2026/TXT/Opłata');
  assert.deepEqual(mpp, ['5260250995']);

  const labeled = extractTaxIdsFromText('Przelew dla kontrahenta NIP: PL 526-025-09-95 za usługę');
  assert.deepEqual(labeled, ['5260250995']);

  // Invalid checksum standalone 10 digits should be ignored so account/invoice IDs don't false-match
  const invalidStandalone = extractTaxIdsFromText('Nr zamówienia 1234567890 z dnia 2026-12-01');
  assert.deepEqual(invalidStandalone, []);

  assert.equal(doesTransactionMatchDocumentTaxId('526-025-09-95', '/IDC/5260250995/INV/FV1'), true);
  assert.equal(doesTransactionMatchDocumentTaxId('1111111111', '/IDC/5260250995/INV/FV1'), false);
});

test('doesPartyNameMatchEnhanced matches company names despite legal suffixes', () => {
  assert.equal(
    doesPartyNameMatchEnhanced('ACME POLSKA SP. Z O.O.', 'Spółka Acme Polska'),
    true
  );
  assert.equal(
    doesPartyNameMatchEnhanced('PKP Intercity S.A.', 'Hotel Marriott Sp. z o.o.'),
    false
  );
});

test('scoreTransactionDocumentMatch produces HIGH/MEDIUM/LOW confidence accurately', () => {
  // 1. Exact amount + invoice number in transfer title -> HIGH
  const highTitleAndAmt = scoreTransactionDocumentMatch({
    txAmount: -1230,
    txCurrency: 'PLN',
    txRemaining: 1230,
    txBookingDate: '2026-12-05',
    txTransferTitle: 'Zapłata za fakturę FV/12/2026',
    txPartyName: 'Inny Nazwa',
    docType: 'COST',
    docGrossAmount: 1230,
    docRemaining: 1230,
    docCurrency: 'PLN',
    docIssuedOn: '2026-12-01',
    docInvoiceNumber: 'FV/12/2026',
    docPartyName: 'Drukarnia XYZ Sp. z o.o.'
  });
  assert.equal(highTitleAndAmt.confidence, 'HIGH');
  assert.equal(highTitleAndAmt.isSuggested, true);
  assert.equal(highTitleAndAmt.exactAmountMatch, true);
  assert.equal(highTitleAndAmt.titleMatch, true);
  assert.equal(highTitleAndAmt.suggestedAllocationAmount, 1230);

  // 2. Exact amount + NIP in MPP + party match (no invoice number in title) -> HIGH
  const highNipAndAmt = scoreTransactionDocumentMatch({
    txAmount: -500,
    txCurrency: 'PLN',
    txRemaining: 500,
    txBookingDate: '2026-12-05',
    txTransferTitle: '/VAT/93,50/IDC/5260250995/INV/BRAK',
    txPartyName: 'ORANGE POLSKA S A',
    docType: 'COST',
    docGrossAmount: 500,
    docRemaining: 500,
    docCurrency: 'PLN',
    docIssuedOn: '2026-12-02',
    docInvoiceNumber: 'F-999/12/26',
    docPartyName: 'Orange Polska Spółka Akcyjna',
    docTaxId: 'PL5260250995'
  });
  assert.equal(highNipAndAmt.nipMatch, true);
  assert.equal(highNipAndAmt.partyMatch, true);
  assert.equal(highNipAndAmt.exactAmountMatch, true);
  assert.equal(highNipAndAmt.confidence, 'HIGH');

  // 3. Direction mismatch -> never suggested
  const wrongDirection = scoreTransactionDocumentMatch({
    txAmount: 1230,
    txCurrency: 'PLN',
    txRemaining: 1230,
    txTransferTitle: 'FV/12/2026',
    docType: 'COST',
    docGrossAmount: 1230,
    docRemaining: 1230,
    docCurrency: 'PLN',
    docInvoiceNumber: 'FV/12/2026'
  });
  assert.equal(wrongDirection.matchesDirection, false);
  assert.equal(wrongDirection.isSuggested, false);
  assert.equal(wrongDirection.score, 0);

  // 4. Cross-currency EUR document paid by PLN transaction using NBP rate
  const crossCurrency = scoreTransactionDocumentMatch({
    txAmount: -430,
    txCurrency: 'PLN',
    txRemaining: 430,
    txTransferTitle: 'Invoice EU-2026-08',
    docType: 'COST',
    docGrossAmount: 100,
    docRemaining: 100,
    docCurrency: 'EUR',
    docExchangeRate: 4.3,
    docInvoiceNumber: 'EU-2026-08'
  });
  assert.equal(crossCurrency.exactAmountMatch, true);
  assert.equal(crossCurrency.titleMatch, true);
  assert.equal(crossCurrency.confidence, 'HIGH');
  assert.equal(crossCurrency.suggestedAllocationAmount, 430);
});

test('findRegistryDuplicateMatch detects duplicates by KSeF, invoice+name+amount, invoice+name without amount, and party+date+amount while excluding self', () => {
  const pool = [
    new DocumentRecord({
      id: 'doc_allegro',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/2026/05/120',
      ksefNumber: '1111111111-20260512-ABCDEF123456-01',
      issuedBy: 'Allegro Sp. z o.o.',
      issuedByTaxId: '5272525995',
      issuedOn: '2026-05-12',
      grossAmount: 249.99,
      currency: 'PLN'
    }),
    new DocumentRecord({
      id: 'doc_foreign',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'INV-9988',
      issuedBy: 'Figma Inc.',
      issuedOn: '2026-06-01',
      grossAmount: 45,
      currency: 'USD'
    })
  ];

  // 1. Party name + invoice number without NIP or amount (live typing / OCR missing amount)
  const byNameAndInvOnly = findRegistryDuplicateMatch(
    {
      documentType: 'COST',
      invoiceNumber: 'fv-2026-05-120',
      issuedBy: 'ALLEGRO'
    },
    pool
  );
  assert.equal(byNameAndInvOnly?.docId, 'doc_allegro');
  assert.equal(byNameAndInvOnly?.matchReason, 'INVOICE_PARTY');

  // 2. Party name + issue date + amount without invoice number yet
  const byPartyDateAmt = findRegistryDuplicateMatch(
    {
      documentType: 'COST',
      issuedBy: 'Figma',
      issuedOn: '2026-06-01',
      grossAmount: 45
    },
    pool
  );
  assert.equal(byPartyDateAmt?.docId, 'doc_foreign');
  assert.equal(byPartyDateAmt?.matchReason, 'PARTY_DATE_AMOUNT');

  // 3. Conflicting vendor name rejects match despite identical invoice number & amount
  const conflictVendor = findRegistryDuplicateMatch(
    {
      documentType: 'COST',
      invoiceNumber: 'INV-9988',
      issuedBy: 'Other Vendor SA',
      grossAmount: 45
    },
    pool
  );
  assert.equal(conflictVendor, null);

  // 4. Editing existing document ignores itself (docId exclusion)
  const selfEdit = findRegistryDuplicateMatch(
    {
      docId: 'doc_allegro',
      documentType: 'COST',
      invoiceNumber: 'FV/2026/05/120',
      ksefNumber: '1111111111-20260512-ABCDEF123456-01',
      issuedBy: 'Allegro Sp. z o.o.',
      issuedByTaxId: '5272525995',
      issuedOn: '2026-05-12',
      grossAmount: 249.99
    },
    pool
  );
  assert.equal(selfEdit, null);
});

test('filterDocumentRecords and filterBankTransactionRecords support boolean isFlagged and flaggedOnly', () => {
  const docs = [
    new DocumentRecord({
      id: 'd_flagged',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/1',
      issuedBy: 'Vendor A',
      issuedOn: '2026-03-01',
      grossAmount: 100,
      currency: 'PLN',
      isFlagged: true
    }),
    new DocumentRecord({
      id: 'd_plain',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/2',
      issuedBy: 'Vendor B',
      issuedOn: '2026-03-02',
      grossAmount: 200,
      currency: 'PLN'
    }),
    new DocumentRecord({
      id: 'd_rev_flagged',
      year: 2026,
      documentType: 'REVENUE',
      invoiceNumber: 'FV/3',
      issuedBy: 'ESN',
      issuedOn: '2026-03-03',
      grossAmount: 300,
      currency: 'EUR',
      isFlagged: true
    })
  ];

  assert.equal(docs[0].isFlagged, true);
  assert.equal(docs[1].isFlagged, false);

  assert.deepEqual(
    filterDocumentRecords(docs, { flaggedOnly: true }).map((d) => d.id),
    ['d_flagged', 'd_rev_flagged']
  );
  assert.deepEqual(
    filterDocumentRecords(docs, { flaggedOnly: true, type: 'COST', currency: 'PLN' }).map((d) => d.id),
    ['d_flagged']
  );
  assert.deepEqual(
    filterDocumentRecords(docs, { flaggedOnly: false }).map((d) => d.id),
    ['d_flagged', 'd_plain', 'd_rev_flagged']
  );

  const txs = [
    new BankTransactionRecord({
      id: 'tx_1',
      year: 2026,
      bookingDate: '2026-03-01',
      partyName: 'Alpha',
      transferTitle: 'Payment 1',
      amount: -50,
      currency: 'PLN',
      isFlagged: true
    }),
    new BankTransactionRecord({
      id: 'tx_2',
      year: 2026,
      bookingDate: '2026-03-02',
      partyName: 'Beta',
      transferTitle: 'Payment 2',
      amount: -60,
      currency: 'PLN'
    }),
    new BankTransactionRecord({
      id: 'tx_3',
      year: 2026,
      bookingDate: '2026-03-03',
      partyName: 'Gamma',
      transferTitle: 'Payment 3',
      amount: 120,
      currency: 'EUR',
      isFlagged: true
    })
  ];

  assert.equal(txs[0].isFlagged, true);
  assert.equal(txs[1].isFlagged, false);

  assert.deepEqual(
    filterBankTransactionRecords(txs, { flaggedOnly: true }).map((t) => t.id),
    ['tx_1', 'tx_3']
  );
  assert.deepEqual(
    filterBankTransactionRecords(txs, { flaggedOnly: true, currency: 'EUR', search: 'Gamma' }).map((t) => t.id),
    ['tx_3']
  );
  assert.deepEqual(
    filterBankTransactionRecords(txs, { direction: 'INFLOW' }).map((t) => t.id),
    ['tx_3']
  );
  assert.deepEqual(
    filterBankTransactionRecords(txs, { direction: 'OUTFLOW' }).map((t) => t.id),
    ['tx_1', 'tx_2']
  );
  assert.deepEqual(
    filterBankTransactionRecords(txs, { direction: 'OUTFLOW', flaggedOnly: true }).map((t) => t.id),
    ['tx_1']
  );
});

test('clearFlagsForYear clears isFlagged on all flagged items in closed year via byYear GSI', async () => {
  const queries: any[] = [];
  const updates: any[] = [];
  const fakeDdb = {
    query: async (params: any) => {
      queries.push(params);
      return [{ id: 'rec_1' }, { id: 'rec_2' }];
    },
    update: async (params: any) => {
      updates.push(params);
      return {};
    }
  };

  const count = await clearFlagsForYear({
    ddb: fakeDdb as any,
    tableName: 'test-docs',
    year: 2025,
    updatedAt: '2026-12-08T10:00:00.000Z'
  });

  assert.equal(count, 2);
  assert.equal(queries.length, 1);
  assert.equal(queries[0].IndexName, 'byYear');
  assert.equal(queries[0].FilterExpression, 'isFlagged = :true');
  assert.equal(queries[0].ExpressionAttributeValues[':year'], 2025);
  assert.deepEqual(
    updates.map((u) => u.Key.id),
    ['rec_1', 'rec_2']
  );
  assert.equal(updates[0].ExpressionAttributeValues[':false'], false);
  assert.equal(updates[0].ExpressionAttributeValues[':now'], '2026-12-08T10:00:00.000Z');
});

test('getDocumentRemainingForTx subtracts partial advance and matches remaining transfer amount', () => {
  const partialDoc = new DocumentRecord({
    id: 'doc_partial_adv_match',
    documentType: 'COST',
    grossAmount: 500,
    netAmount: 500,
    currency: 'PLN',
    invoiceNumber: 'FV/PARTIAL/2026',
    issuedBy: 'Test Supplier',
    issuedByTaxId: '5250001122',
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_1',
    linkedAdvanceAmount: 200
  });
  const remInfo = getDocumentRemainingForTx(partialDoc as any);
  assert.equal(remInfo.isAdvanceOriginDoc, true);
  assert.equal(remInfo.isPartialAdvanceDoc, true);
  assert.equal(remInfo.remaining, 300);

  const match = scoreTransactionDocumentMatch({
    txAmount: -300,
    txCurrency: 'PLN',
    txRemaining: 300,
    txBookingDate: '2026-06-15',
    txTransferTitle: 'Zapłata za FV/PARTIAL/2026',
    txPartyName: 'Test Supplier',
    docType: 'COST',
    docGrossAmount: 500,
    docRemaining: remInfo.remaining,
    docCurrency: 'PLN',
    docIssuedOn: '2026-06-10',
    docInvoiceNumber: 'FV/PARTIAL/2026',
    docPartyName: 'Test Supplier',
    docTaxId: '5250001122'
  });
  assert.equal(match.exactAmountMatch, true);
  assert.equal(match.confidence, 'HIGH');

  const fullDoc = new DocumentRecord({
    id: 'doc_full_adv_match',
    documentType: 'COST',
    grossAmount: 500,
    netAmount: 500,
    currency: 'PLN',
    paymentOrigin: 'ADVANCE',
    linkedAdvanceId: 'adv_1',
    linkedAdvanceAmount: 500
  });
  const fullInfo = getDocumentRemainingForTx(fullDoc as any);
  assert.equal(fullInfo.isPartialAdvanceDoc, false);
  assert.equal(fullInfo.remaining, 500);
});

test('amount-filter.util parses comma/dot bounds and matches absolute values', () => {
  assert.equal(parseAmountFilterBound('1 250,50'), 1250.5);
  assert.equal(parseAmountFilterBound(' 100.25 '), 100.25);
  assert.equal(parseAmountFilterBound('0'), 0);
  assert.equal(parseAmountFilterBound('-5'), null);
  assert.equal(parseAmountFilterBound('abc'), null);
  assert.equal(parseAmountFilterBound(''), null);

  assert.equal(normalizeAmountFilterParam(' 1\u00a0500,75 '), '1500.75');
  assert.equal(normalizeAmountFilterParam('bad'), '');

  assert.equal(matchesAmountRange(-250.5, '100', '500'), true);
  assert.equal(matchesAmountRange(100, '100', '500'), true);
  assert.equal(matchesAmountRange(500, '100', '500'), true);
  assert.equal(matchesAmountRange(99.99, '100', '500'), false);
  assert.equal(matchesAmountRange(-500.01, '100', '500'), false);
  assert.equal(matchesAmountRange(200, '300', '100'), false);
  assert.equal(matchesAmountRange(undefined, '10', ''), false);
  assert.equal(matchesAmountRange(undefined, '', ''), true);
});

test('filterDocumentRecords filters by displayed native gross amount (absolute) including FX originalGrossAmount and negative credit notes', () => {
  const docs = [
    new DocumentRecord({ id: 'd_small', documentType: 'COST', grossAmount: 50, currency: 'PLN' }),
    new DocumentRecord({ id: 'd_mid', documentType: 'COST', grossAmount: 250, currency: 'PLN' }),
    new DocumentRecord({ id: 'd_corr', documentType: 'COST', grossAmount: -200, currency: 'PLN' }),
    new DocumentRecord({
      id: 'd_fx',
      documentType: 'COST',
      grossAmount: 430,
      currency: 'PLN',
      originalCurrency: 'USD',
      originalGrossAmount: 100
    }),
    new DocumentRecord({
      id: 'd_eur',
      documentType: 'COST',
      grossAmount: 150,
      currency: 'EUR'
    })
  ];

  const idsBetween100And300 = filterDocumentRecords(docs, { amountFrom: '100', amountTo: '300' }).map((d) => d.id);
  assert.deepEqual(idsBetween100And300, ['d_mid', 'd_corr', 'd_fx', 'd_eur']);

  const idsMin300 = filterDocumentRecords(docs, { amountFrom: '300' }).map((d) => d.id);
  assert.deepEqual(idsMin300, []);
});

test('filterBankTransactionRecords filters by absolute transaction amount across inflows and outflows', () => {
  const txs = [
    new BankTransactionRecord({ id: 't_small', amount: -40, currency: 'PLN' }),
    new BankTransactionRecord({ id: 't_out', amount: -250.5, currency: 'PLN' }),
    new BankTransactionRecord({ id: 't_in', amount: 300, currency: 'EUR' }),
    new BankTransactionRecord({ id: 't_big', amount: 1200, currency: 'PLN' })
  ];

  const ids = filterBankTransactionRecords(txs, { amountFrom: '100,00', amountTo: '500' }).map((t) => t.id);
  assert.deepEqual(ids, ['t_out', 't_in']);
});

test('scoreOppositeTransactionMatch detects refund/return pairs by direction, amount, IBAN/party, keywords, and rejects same-direction txs', () => {
  const highRefund = scoreOppositeTransactionMatch({
    txAmount: 350,
    txCurrency: 'PLN',
    txRemaining: 350,
    txBookingDate: '2026-10-10',
    txPartyName: 'Jan Kowalski',
    txPartyAccount: 'PL12102010260000042270201111',
    txTransferTitle: 'Wpłata własna omyłkowa',
    otherAmount: -350,
    otherCurrency: 'PLN',
    otherRemaining: 350,
    otherBookingDate: '2026-10-12',
    otherPartyName: 'KOWALSKI JAN',
    otherPartyAccount: '12 1020 1026 0000 0422 7020 1111',
    otherTransferTitle: 'Zwrot omyłkowego przelewu'
  });
  assert.equal(highRefund.matchesDirection, true);
  assert.equal(highRefund.exactAmountMatch, true);
  assert.equal(highRefund.ibanMatch, true);
  assert.equal(highRefund.keywordMatch, true);
  assert.equal(highRefund.confidence, 'HIGH');
  assert.equal(highRefund.isSuggested, true);

  const sameDirection = scoreOppositeTransactionMatch({
    txAmount: 350,
    txCurrency: 'PLN',
    txRemaining: 350,
    otherAmount: 350,
    otherCurrency: 'PLN',
    otherRemaining: 350,
    otherPartyName: 'Jan Kowalski'
  });
  assert.equal(sameDirection.matchesDirection, false);
  assert.equal(sameDirection.isSuggested, false);
  assert.equal(sameDirection.score, 0);

  const ownFx = scoreOppositeTransactionMatch({
    txAmount: -430,
    txCurrency: 'PLN',
    txRemaining: 430,
    txExchangeRate: 4.3,
    txBookingDate: '2026-10-15',
    txTransferTitle: 'Przelew własny EUR',
    otherAmount: 100,
    otherCurrency: 'EUR',
    otherRemaining: 100,
    otherExchangeRate: 4.3,
    otherBookingDate: '2026-10-15',
    otherTransferTitle: 'Zasilenie rachunku EUR'
  });
  assert.equal(ownFx.exactAmountMatch, true);
  assert.equal(ownFx.isSuggested, true);
});
