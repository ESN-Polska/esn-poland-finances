import test from 'node:test';
import assert from 'node:assert/strict';
import { DocumentRecord } from '../src/models/accounting-document.model';
import {
  applySectionExecutionForYear,
  getMatchedSectionIssuedDocuments
} from '../src/models/section-execution.util';
import {
  SectionProfileRecord,
  SectionSubAccount,
  computeSectionOverdueSummary
} from '../src/models/subledgers.model';
import {
  Configurations,
  DEFAULT_OVERDUE_REMINDER_GRACE_DAYS,
  DEFAULT_OVERDUE_REMINDER_SNIPPETS,
  DEFAULT_OVERDUE_REMINDER_TEMPLATE,
  resolveLocalizedAppTitles
} from '../src/models/configurations.model';
import { buildOverduePaymentReminder } from '../src/models/overdue-reminder.util';
import { loadOrComputeSectionsAcrossYearsCached } from '../src/services/budgetExecutionCache';

test('applySectionExecutionForYear tracks issuedDocsCount, pending deadlines, and EUR/partial PLN remaining', () => {
  const secAgh = new SectionSubAccount({
    id: 'sec_agh',
    year: 2026,
    sectionCode: 'sAGH',
    sectionName: 'ESN AGH Cracow',
    sectionNips: ['6772438768'],
    universityNips: ['6750001923']
  });

  const secOther = new SectionSubAccount({
    id: 'sec_pw',
    year: 2026,
    sectionCode: 'sPW',
    sectionName: 'ESN PW',
    sectionNips: ['5250005834']
  });

  const docs: DocumentRecord[] = [
    // Paid revenue matched to section NIP -> counts toward totalCount, NOT pending
    new DocumentRecord({
      id: 'doc_paid',
      year: 2026,
      documentType: 'REVENUE',
      issuedOn: '2026-03-01',
      paymentDeadline: '2026-03-15',
      issuedToTaxId: '677-243-87-68',
      currency: 'PLN',
      grossAmount: 500,
      netAmount: 500,
      paidAmount: 500,
      linkedTransactions: [{ txId: 'tx_1', amount: 500 }]
    }),
    // Partially paid EUR revenue matched to university NIP via thirdParties -> pending remaining in PLN
    new DocumentRecord({
      id: 'doc_partial_eur',
      year: 2026,
      documentType: 'REVENUE',
      issuedOn: '2026-11-10',
      paymentDeadline: '2026-11-24',
      issuedToTaxId: '0000000000',
      thirdParties: [{ taxId: '675-000-19-23', name: 'AGH', role: 1 }],
      currency: 'EUR',
      exchangeRate: 4.2,
      grossAmount: 200,
      netAmount: 200,
      paidAmount: 50,
      linkedTransactions: [{ txId: 'tx_2', amount: 50 }]
    }),
    // Unpaid revenue with deadline strictly after 2026-12-09 (2026-12-10)
    new DocumentRecord({
      id: 'doc_due_today',
      year: 2026,
      documentType: 'REVENUE',
      issuedOn: '2026-11-25',
      paymentDeadline: '2026-12-10',
      issuedToTaxId: '6772438768',
      currency: 'PLN',
      grossAmount: 300,
      netAmount: 300,
      paidAmount: 0
    }),
    // Ignored: COST document, CANCELLED document, and 2025 document
    new DocumentRecord({
      id: 'doc_cost_ignored',
      year: 2026,
      documentType: 'COST',
      issuedOn: '2026-10-01',
      paymentDeadline: '2026-10-15',
      issuedToTaxId: '6772438768',
      currency: 'PLN',
      grossAmount: 999,
      netAmount: 999
    }),
    new DocumentRecord({
      id: 'doc_cancelled_ignored',
      year: 2026,
      documentType: 'REVENUE',
      status: 'CANCELLED',
      issuedOn: '2026-10-01',
      paymentDeadline: '2026-10-15',
      issuedToTaxId: '6772438768',
      currency: 'PLN',
      grossAmount: 400,
      netAmount: 400
    }),
    new DocumentRecord({
      id: 'doc_prev_year_ignored',
      year: 2025,
      documentType: 'REVENUE',
      issuedOn: '2025-12-01',
      paymentDeadline: '2025-12-15',
      issuedToTaxId: '6772438768',
      currency: 'PLN',
      grossAmount: 250,
      netAmount: 250
    })
  ];

  const matched = getMatchedSectionIssuedDocuments(secAgh, docs, 2026);
  assert.deepEqual(
    matched.map((d) => d.id),
    ['doc_paid', 'doc_partial_eur', 'doc_due_today']
  );

  const { computedSections } = applySectionExecutionForYear(
    {
      year: 2026,
      sections: [secAgh, secOther],
      documents: docs,
      transactions: [],
      transfers: [],
      delegations: [],
      todayIso: '2026-12-10'
    },
    new Map()
  );

  const aghOut = computedSections.find((s) => s.sectionCode === 'sAGH')!;
  const pwOut = computedSections.find((s) => s.sectionCode === 'sPW')!;

  assert.equal(aghOut.issuedDocsCount, 3);
  assert.deepEqual(aghOut.issuedDocsPendingDeadlines, [
    { paymentDeadline: '2026-11-24', remainingPln: 630 }, // (200 - 50) * 4.2
    { paymentDeadline: '2026-12-10', remainingPln: 300 }
  ]);
  // On 2026-12-10: only 2026-11-24 is strictly overdue; 2026-12-10 is due today
  assert.equal(aghOut.overdueIssuedDocsCount, 1);
  assert.equal(aghOut.overdueIssuedDocsAmountPln, 630);

  // Simulate midnight rollover to 2026-12-11 using cached pending deadlines
  const nextDay = computeSectionOverdueSummary(aghOut.issuedDocsPendingDeadlines, '2026-12-11');
  assert.equal(nextDay.overdueCount, 2);
  assert.equal(nextDay.overdueAmountPln, 930);

  assert.equal(pwOut.issuedDocsCount, 0);
  assert.equal(pwOut.overdueIssuedDocsCount, 0);
  assert.equal(pwOut.overdueIssuedDocsAmountPln, 0);
});

test('loadOrComputeSectionsAcrossYearsCached invalidates legacy schema and hydrates overdue counts dynamically across midnight', async () => {
  const stored: Record<string, any> = {
    // Legacy cache record missing schemaVersion === 2
    sections_exec_cache_NET: {
      id: 'sections_exec_cache_NET',
      subledgerType: 'sections_exec_cache',
      year: 0,
      mode: 'NET',
      years: [2026],
      profilesFingerprint: JSON.stringify([['sagh', '', '', 'ESN AGH', '', ['6772438768'], []]]),
      sections: [
        {
          id: 'sec_agh',
          year: 2026,
          sectionCode: 'sAGH',
          sectionName: 'ESN AGH',
          sectionNips: ['6772438768']
        }
      ]
    }
  };

  let queryCount = 0;
  let putCount = 0;
  const mockDdb: any = {
    get: async ({ Key }: any) => stored[Key.id] || null,
    put: async ({ Item }: any) => {
      putCount++;
      stored[Item.id] = JSON.parse(JSON.stringify(Item));
      return {};
    },
    query: async ({ IndexName, ExpressionAttributeValues }: any) => {
      queryCount++;
      if (IndexName === 'byYearType' && ExpressionAttributeValues[':type'] === 'sections') {
        return [
          {
            id: 'sec_agh',
            subledgerType: 'sections',
            year: 2026,
            sectionCode: 'sAGH',
            sectionName: 'ESN AGH',
            sectionNips: ['6772438768']
          }
        ];
      }
      if (IndexName === 'byYear' && ExpressionAttributeValues[':year'] === 2026) {
        return [
          {
            id: 'doc_inv_1',
            year: 2026,
            documentType: 'REVENUE',
            issuedOn: '2026-12-01',
            paymentDeadline: '2026-12-10',
            issuedToTaxId: '6772438768',
            currency: 'PLN',
            grossAmount: 450,
            netAmount: 450
          }
        ];
      }
      return [];
    }
  };

  const profileMap = new Map<string, SectionProfileRecord>([
    [
      'sagh',
      new SectionProfileRecord({
        sectionCode: 'sAGH',
        sectionName: 'ESN AGH',
        sectionNips: ['6772438768']
      })
    ]
  ]);

  // 0. [NEW-11] Default GET read on legacy cache performs 0 ddb.put calls
  const day0 = await loadOrComputeSectionsAcrossYearsCached(
    mockDdb,
    {
      subledgers: 'subledgers',
      transactions: 'transactions',
      documents: 'documents',
      budgets: 'budgets'
    },
    {
      years: [2026],
      profileMap,
      isGrossMode: false,
      todayIso: '2026-12-10'
    }
  );
  assert.equal(putCount, 0);
  assert.equal(day0[0].issuedDocsCount, 1);

  // 1st call with persistCache: true: legacy cache without schemaVersion recomputes on 2026-12-10 -> not overdue yet
  const day1 = await loadOrComputeSectionsAcrossYearsCached(
    mockDdb,
    {
      subledgers: 'subledgers',
      transactions: 'transactions',
      documents: 'documents',
      budgets: 'budgets'
    },
    {
      years: [2026],
      profileMap,
      isGrossMode: false,
      todayIso: '2026-12-10',
      persistCache: true
    }
  );
  assert.ok(queryCount > 0);
  assert.equal(putCount, 1);
  assert.equal(day1[0].issuedDocsCount, 1);
  assert.equal(day1[0].overdueIssuedDocsCount, 0);
  assert.equal(stored.sections_exec_cache_NET.schemaVersion, 2);
  assert.equal(stored.sections_exec_cache_NET.sections[0].overdueIssuedDocsCount, undefined);

  // 2nd call on 2026-12-11: cache hit (no extra DDB queries or writes) -> now 1 overdue for 450 PLN
  const queriesBeforeHit = queryCount;
  const day2 = await loadOrComputeSectionsAcrossYearsCached(
    mockDdb,
    {
      subledgers: 'subledgers',
      transactions: 'transactions',
      documents: 'documents',
      budgets: 'budgets'
    },
    {
      years: [2026],
      profileMap,
      isGrossMode: false,
      todayIso: '2026-12-11'
    }
  );
  assert.equal(queryCount, queriesBeforeHit);
  assert.equal(putCount, 1);
  assert.equal(day2[0].issuedDocsCount, 1);
  assert.equal(day2[0].overdueIssuedDocsCount, 1);
  assert.equal(day2[0].overdueIssuedDocsAmountPln, 450);
});

test('Configurations sanitizes overdue reminder grace days and template with defaults', () => {
  const defaultCfg = new Configurations({});
  assert.equal(defaultCfg.financesConfig?.overdueReminderGraceDays, DEFAULT_OVERDUE_REMINDER_GRACE_DAYS);
  assert.equal(defaultCfg.financesConfig?.overdueReminderTemplate, DEFAULT_OVERDUE_REMINDER_TEMPLATE);

  const blankCfg = new Configurations({
    financesConfig: {
      budgetExecutionCalculationMode: 'NET',
      overdueReminderGraceDays: -3,
      overdueReminderTemplate: '   '
    }
  });
  assert.equal(blankCfg.financesConfig?.overdueReminderGraceDays, DEFAULT_OVERDUE_REMINDER_GRACE_DAYS);
  assert.equal(blankCfg.financesConfig?.overdueReminderTemplate, DEFAULT_OVERDUE_REMINDER_TEMPLATE);

  const customCfg = new Configurations({
    financesConfig: {
      budgetExecutionCalculationMode: 'GROSS',
      overdueReminderGraceDays: 7.9,
      overdueReminderTemplate: 'Hi {{sectionName}}, pay {{overdueAmount}} by {{deadlineDate}}.'
    }
  });
  assert.equal(customCfg.financesConfig?.overdueReminderGraceDays, 7);
  assert.equal(
    customCfg.financesConfig?.overdueReminderTemplate,
    'Hi {{sectionName}}, pay {{overdueAmount}} by {{deadlineDate}}.'
  );
});

test('buildOverduePaymentReminder formats single-invoice and multi-invoice reminders accurately', () => {
  const docSingle = new DocumentRecord({
    id: 'doc_uksw_1',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'FS 168/2026',
    issuedOn: '2026-09-28',
    paymentDeadline: '2026-10-28',
    issuedTo: 'Stowarzyszenie ESN UKSW',
    issuedToTaxId: '1182192259',
    currency: 'PLN',
    grossAmount: 397.41,
    netAmount: 397.41
  });

  const singleRes = buildOverduePaymentReminder({
    sectionName: 'ESN UKSW',
    docs: [docSingle],
    matchTypeResolver: () => 'SECTION',
    todayIso: '2026-11-12',
    graceDays: 5,
    appTitleEN: 'ESN Poland Finances',
    appTitlePL: 'Finanse ESN Polska',
    mySectionUrl: 'https://finances.esn.pl/t/my-section'
  });

  assert.equal(singleRes.overdueCount, 1);
  assert.equal(singleRes.deadlineDate, '17.11.2026');
  assert.ok(singleRes.message.includes('Dear ESN UKSW,'));
  assert.ok(
    singleRes.message.includes(
      'an overdue balance of 397,41 PLN on your account, pertaining to Invoice No. FS 168/2026 issued on 28.09.2026, which was due on 28.10.2026.'
    )
  );
  assert.ok(singleRes.message.includes('within 5 days from the date of this message, no later than 17.11.2026.'));
  assert.ok(
    singleRes.message.includes(
      'You can also check the current status of your overdue balances and download invoice copies in ESN Poland Finances at https://finances.esn.pl/t/my-section.'
    )
  );
  assert.ok(singleRes.message.includes('regarding this invoice or wish to discuss'));

  // Multi-invoice: partial payment + University NIP + EUR mixed currency + period absorption
  const docPartialUni = new DocumentRecord({
    id: 'doc_uksw_2',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'FS 190/2026',
    issuedOn: '2026-10-05',
    paymentDeadline: '2026-10-20',
    issuedTo: 'Uniwersytet Kardynała Stefana Wyszyńskiego',
    issuedToTaxId: '5250008389',
    currency: 'PLN',
    grossAmount: 1000,
    netAmount: 1000,
    paidAmount: 400
  });
  const docEur = new DocumentRecord({
    id: 'doc_uksw_3',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'FS 201/2026',
    issuedOn: '2026-11-01',
    paymentDeadline: '2026-11-10',
    issuedTo: 'Stowarzyszenie ESN UKSW',
    issuedToTaxId: '1182192259',
    currency: 'EUR',
    exchangeRate: 4.3,
    grossAmount: 50,
    netAmount: 50
  });

  const multiRes = buildOverduePaymentReminder({
    sectionName: 'ESN UKSW',
    docs: [docEur, docPartialUni],
    matchTypeResolver: (d) => (d.id === 'doc_uksw_2' ? 'UNIVERSITY' : 'SECTION'),
    todayIso: '2026-12-10',
    graceDays: 0
  });

  assert.equal(multiRes.overdueCount, 2);
  assert.equal(multiRes.deadlineDate, '10.12.2026');
  assert.ok(multiRes.message.includes('overdue balance of 600,00 PLN + 50,00 EUR on your account, pertaining to the following 2 overdue invoices:\n'));
  assert.ok(multiRes.message.includes('• FS 190/2026 – issued on 05.10.2026, due on 20.10.2026 – 600,00 PLN (remaining of 1 000,00 PLN) (issued to your University)'));
  assert.ok(multiRes.message.includes('• FS 201/2026 – issued on 01.11.2026, due on 10.11.2026 – 50,00 EUR'));
  assert.ok(!multiRes.message.includes('50,00 EUR.'));
  assert.ok(multiRes.message.includes('regarding these invoices or wish to discuss'));

  // Custom template with {{overdueCount}} and {{appTitlePL}} / {{appTitleEN}} / {{mySectionUrl}}
  const customRes = buildOverduePaymentReminder({
    sectionName: 'ESN AGH',
    docs: [docSingle],
    template:
      '{{sectionName}} owes {{overdueAmount}} ({{overdueCount}}) due {{deadlineDate}} | {{appTitlePL}} / {{appTitleEN}} -> {{mySectionUrl}}',
    todayIso: '2026-12-10',
    graceDays: 5,
    appTitleEN: 'Finances EN',
    appTitlePL: 'Finanse PL',
    mySectionUrl: 'https://dev.finances.esn-poland.link/t/my-section'
  });
  assert.equal(
    customRes.message,
    'ESN AGH owes 397,41 PLN (1) due 15.12.2026 | Finanse PL / Finances EN -> https://dev.finances.esn-poland.link/t/my-section'
  );
});

test('resolveLocalizedAppTitles returns explicit EN and PL titles independently of forcedLanguage', () => {
  const cfg = new Configurations({
    forcedLanguage: 'pl',
    appTitle: { en: 'ESN Finances EN', pl: 'Finanse ESN PL' }
  });
  assert.deepEqual(resolveLocalizedAppTitles(cfg), {
    en: 'ESN Finances EN',
    pl: 'Finanse ESN PL'
  });

  assert.deepEqual(resolveLocalizedAppTitles(null), {
    en: 'ESN Poland Finances app',
    pl: 'ESN Poland Finances app'
  });
});

test('Configurations and buildOverduePaymentReminder support custom snippets and explicit empty suffix toggles', () => {
  const cfg = new Configurations({
    financesConfig: {
      budgetExecutionCalculationMode: 'NET',
      overdueReminderSnippets: {
        singleInvoiceFormat: '',
        multiInvoicesHeader: 'następujących faktur ({{overdueCount}}):',
        multiInvoiceItemFormat: '- {{invoiceNumber}} ({{remainingAmount}}{{partialNote}}{{universityNote}})',
        universityMatchNote: '',
        partialPaymentNote: '',
        invoiceReferenceSingular: 'tę fakturę',
        invoiceReferencePlural: 'te faktury'
      }
    }
  });

  assert.equal(
    cfg.financesConfig?.overdueReminderSnippets?.singleInvoiceFormat,
    DEFAULT_OVERDUE_REMINDER_SNIPPETS.singleInvoiceFormat
  );
  assert.equal(cfg.financesConfig?.overdueReminderSnippets?.universityMatchNote, '');
  assert.equal(cfg.financesConfig?.overdueReminderSnippets?.partialPaymentNote, '');
  assert.equal(cfg.financesConfig?.overdueReminderSnippets?.invoiceReferencePlural, 'te faktury');

  const doc1 = new DocumentRecord({
    id: 'snip_1',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'FS 10/2026',
    issuedOn: '2026-10-01',
    paymentDeadline: '2026-10-15',
    issuedTo: 'Uczelnia Testowa',
    currency: 'PLN',
    grossAmount: 500,
    netAmount: 500,
    paidAmount: 100
  });
  const doc2 = new DocumentRecord({
    id: 'snip_2',
    year: 2026,
    documentType: 'REVENUE',
    invoiceNumber: 'FS 11/2026',
    issuedOn: '2026-10-05',
    paymentDeadline: '2026-10-19',
    issuedTo: 'ESN Test',
    currency: 'PLN',
    grossAmount: 200,
    netAmount: 200
  });

  // Disabled notes via empty strings should omit partial & university suffixes completely
  const disabledNotes = buildOverduePaymentReminder({
    sectionName: 'ESN Test',
    docs: [doc1, doc2],
    matchTypeResolver: (d) => (d.id === 'snip_1' ? 'UNIVERSITY' : 'SECTION'),
    template: 'Dotyczy {{invoicesDetails}} Sprawdź {{invoiceReference}}.',
    snippets: cfg.financesConfig?.overdueReminderSnippets,
    todayIso: '2026-12-10',
    graceDays: 5
  });
  assert.equal(
    disabledNotes.message,
    'Dotyczy następujących faktur (2):\n- FS 10/2026 (400,00 PLN)\n- FS 11/2026 (200,00 PLN) Sprawdź te faktury.'
  );

  // Custom Polish notes & singular reference
  const customPl = buildOverduePaymentReminder({
    sectionName: 'ESN Test',
    docs: [doc1],
    matchTypeResolver: () => 'UNIVERSITY',
    template: 'Faktura: {{invoicesDetails}}. Odniesienie: {{invoiceReference}}.',
    snippets: {
      singleInvoiceFormat: 'nr {{invoiceNumber}} z {{issuedDate}} (termin {{dueDate}}){{partialNote}}{{universityNote}}',
      universityMatchNote: '[uczelnia: {{issuedTo}}]',
      partialPaymentNote: '[do dopłaty z {{grossAmount}}]',
      invoiceReferenceSingular: 'tę fakturę'
    },
    todayIso: '2026-12-10',
    graceDays: 5
  });
  assert.equal(
    customPl.message,
    'Faktura: nr FS 10/2026 z 01.10.2026 (termin 15.10.2026) [do dopłaty z 500,00 PLN] [uczelnia: Uczelnia Testowa]. Odniesienie: tę fakturę.'
  );
});
