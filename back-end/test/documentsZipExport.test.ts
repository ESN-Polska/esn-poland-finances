import test from 'node:test';
import assert from 'node:assert/strict';

import { DocumentRecord } from '../src/models/accounting-document.model';
import { FiscalMonthlyReport } from '../src/models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  MonthlyReconciliationRecord
} from '../src/models/subledgers.model';
import {
  buildDocumentsZipIndexCsv,
  buildDocumentsZipPlan,
  isKsefDocument,
  isKsefXmlAttachment,
  sanitizeZipSegment
} from '../../front-end/src/app/tabs/finances/utils/documents-zip-export.util';

test('sanitizeZipSegment normalizes Polish diacritics and unsafe filename characters', () => {
  assert.equal(sanitizeZipSegment('FV 12/2026 — Łódź sp. z o.o.'), 'FV_12_2026_-_Lodz_sp._z_o.o');
  assert.equal(sanitizeZipSegment('***///'), 'plik');
});

test('buildDocumentsZipPlan organizes files by month first, filters by date range & category, and skips cancelled/draft docs', () => {
  const docs = [
    new DocumentRecord({
      id: 'doc_manual_jan',
      year: 2026,
      documentType: 'COST',
      source: 'MANUAL',
      invoiceNumber: 'FV/01/2026',
      issuedBy: 'PKP Intercity S.A.',
      issuedOn: '2026-01-15',
      grossAmount: 120,
      attachments: [
        {
          fileId: 'f1',
          fileName: 'bilet_pkp.pdf',
          contentType: 'application/pdf',
          s3Key: 'documents/dev/2026/bilet_pkp.pdf'
        }
      ]
    }),
    new DocumentRecord({
      id: 'doc_ksef_jan',
      year: 2026,
      documentType: 'COST',
      source: 'KSEF',
      ksefNumber: '111-20260110-AAA',
      invoiceNumber: 'FS 10/2026',
      issuedBy: 'Allegro Sp. z o.o.',
      issuedOn: '2026-01-10',
      grossAmount: 200,
      attachments: [
        {
          fileId: 'ksef_pdf_1',
          fileName: 'FS_10_2026.pdf',
          contentType: 'application/pdf',
          s3Key: 'documents/dev/ksef/2026/FS_10_2026.pdf'
        },
        {
          fileId: 'ksef_xml_1',
          fileName: '111-20260110-AAA.xml',
          contentType: 'application/xml',
          s3Key: 'documents/dev/ksef/2026/111-20260110-AAA.xml'
        }
      ]
    }),
    new DocumentRecord({
      id: 'doc_cancelled',
      year: 2026,
      status: 'CANCELLED',
      source: 'MANUAL',
      invoiceNumber: 'ANN/2026',
      issuedOn: '2026-01-20',
      attachments: [{ fileId: 'fc', fileName: 'cancelled.pdf', s3Key: 'documents/dev/c.pdf' }]
    }),
    new DocumentRecord({
      id: 'doc_feb',
      year: 2026,
      source: 'MANUAL',
      invoiceNumber: 'FV/02/2026',
      issuedBy: 'Hotel Warszawa',
      issuedOn: '2026-02-05',
      attachments: []
    })
  ];

  const delegations = [
    new DelegationRecord({
      id: 'del_1',
      year: 2026,
      sequenceNumber: 'DEL 01/2026',
      recipientName: 'Jan Kowalski',
      startDate: '2026-01-18',
      receivedDate: '2026-01-18',
      delegationFormAttachment: {
        fileId: 'df1',
        fileName: 'wniosek.pdf',
        contentType: 'application/pdf',
        s3Key: 'documents/dev/2026/del_1_form.pdf'
      },
      ticketAttachments: [
        {
          fileId: 'dt1',
          fileName: 'pociag.pdf',
          contentType: 'application/pdf',
          s3Key: 'documents/dev/2026/del_1_ticket.pdf'
        }
      ]
    })
  ];

  const fiscalReports = [
    new FiscalMonthlyReport({
      id: 'fiscal_2026_01',
      year: 2026,
      monthKey: '2026-01',
      monthNumber: 1,
      reportAttachment: {
        fileId: 'fm1',
        fileName: 'raport_styczen.pdf',
        s3Key: 'documents/dev/fiscal/2026-01.pdf'
      },
      dailyReports: [
        {
          id: 'dr_1',
          saleDate: '2026-01-22',
          printDate: '2026-01-22',
          reportNumber: '0042',
          grossAmount: 100,
          vatAmount: 18,
          netAmount: 82,
          reportAttachment: {
            fileId: 'fd1',
            fileName: 'dobowy_42.pdf',
            s3Key: 'documents/dev/fiscal/dr_42.pdf'
          }
        }
      ]
    })
  ];

  const compensations = [
    new DocumentCompensationRecord({
      id: 'comp_1',
      year: 2026,
      compensationNumber: 'KOMP 01/2026',
      compensationDate: '2026-01-28',
      counterpartyName: 'ESN UKSW',
      attachments: [
        {
          fileId: 'ca1',
          fileName: 'porozumienie.pdf',
          s3Key: 'documents/dev/comp_1.pdf'
        }
      ]
    })
  ];

  const reconciliations = [
    new MonthlyReconciliationRecord({
      id: 'rec_2026',
      year: 2026,
      months: [
        {
          month: 1,
          plnStatementAttachment: {
            fileId: 'st_pln_1',
            fileName: 'wyciag_pln_01.pdf',
            s3Key: 'documents/dev/stmt_pln_01.pdf'
          }
        },
        {
          month: 2,
          eurStatementAttachment: {
            fileId: 'st_eur_2',
            fileName: 'wyciag_eur_02.pdf',
            s3Key: 'documents/dev/stmt_eur_02.pdf'
          }
        }
      ]
    })
  ];

  assert.equal(isKsefDocument(docs[1]), true);
  assert.equal(isKsefDocument(docs[0]), false);
  assert.equal(isKsefXmlAttachment(docs[1].attachments[1]), true);
  assert.equal(isKsefXmlAttachment(docs[1].attachments[0]), false);

  // 1. January only, all categories, XML excluded by default
  const janPlan = buildDocumentsZipPlan(
    { documents: docs, delegations, fiscalReports, compensations, reconciliations },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-01-31',
      categories: ['NON_KSEF_DOCS', 'KSEF_DOCS', 'DELEGATIONS', 'FISCAL_REPORTS', 'COMPENSATIONS', 'BANK_STATEMENTS'],
      includeKsefXml: false,
      includeIndexCsv: true,
      lang: 'pl'
    }
  );

  const janPaths = janPlan.files.map((f) => f.zipPath);
  assert.equal(janPaths.some((p) => p.startsWith('2026-01/Dokumenty_spoza_KSeF/') && p.endsWith('.pdf')), true);
  assert.equal(janPaths.some((p) => p.startsWith('2026-01/Dokumenty_KSeF/') && p.endsWith('.pdf')), true);
  assert.equal(janPaths.some((p) => p.endsWith('.xml')), false);
  assert.deepEqual(
    janPaths.filter((p) => p.startsWith('2026-01/Delegacje/DEL_01_2026__Jan_Kowalski/')),
    [
      '2026-01/Delegacje/DEL_01_2026__Jan_Kowalski/wniosek.pdf',
      '2026-01/Delegacje/DEL_01_2026__Jan_Kowalski/pociag.pdf'
    ]
  );
  assert.equal(janPaths.filter((p) => p.startsWith('2026-01/Raporty_fiskalne/')).length, 2);
  assert.equal(janPaths.some((p) => p.startsWith('2026-01/Kompensaty/')), true);
  assert.equal(janPaths.some((p) => p.startsWith('2026-01/Wyciagi_bankowe/')), true);
  // February statement & doc excluded by January range
  assert.equal(janPaths.some((p) => p.startsWith('2026-02/')), false);
  assert.equal(janPlan.files.length, 8);

  // 2. Non-KSeF documents only across Q1 (captures Feb doc without file in missingAttachmentRecords)
  const nonKsefOnly = buildDocumentsZipPlan(
    { documents: docs, delegations, fiscalReports, compensations, reconciliations },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-03-31',
      categories: ['NON_KSEF_DOCS'],
      includeKsefXml: true,
      includeIndexCsv: true,
      lang: 'en'
    }
  );
  assert.deepEqual(
    nonKsefOnly.files.map((f) => f.zipPath),
    ['2026-01/Documents_Non_KSeF/2026-01-15__FV_01_2026__PKP_Intercity_S.A__bilet_pkp.pdf']
  );
  assert.equal(nonKsefOnly.missingAttachmentRecords.length, 1);
  assert.equal(nonKsefOnly.missingAttachmentRecords[0].recordNumber, 'FV/02/2026');

  // 3. Including KSeF XML adds the .xml alongside the .pdf
  const ksefWithXml = buildDocumentsZipPlan(
    { documents: docs },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-01-31',
      categories: ['KSEF_DOCS'],
      includeKsefXml: true,
      includeIndexCsv: true,
      lang: 'pl'
    }
  );
  assert.equal(ksefWithXml.files.length, 2);
  assert.equal(ksefWithXml.files.some((f) => f.zipPath.endsWith('.xml')), true);

  // 4. CSV manifest generation includes BOM, OK rows, and missing-file rows
  const csv = buildDocumentsZipIndexCsv({
    fileResults: nonKsefOnly.files.map((entry) => ({ entry, status: 'OK' as const })),
    missingAttachmentRecords: nonKsefOnly.missingAttachmentRecords,
    lang: 'pl'
  });
  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.equal(csv.includes('FV/01/2026'), true);
  assert.equal(csv.includes('FV/02/2026'), true);
  assert.equal(csv.includes('BRAK_PLIKU'), true);

  // 5. Compensations and bank statements can be selected independently
  const compOnly = buildDocumentsZipPlan(
    { compensations, reconciliations },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      categories: ['COMPENSATIONS'],
      includeKsefXml: false,
      includeIndexCsv: true,
      lang: 'pl'
    }
  );
  assert.equal(compOnly.files.length, 1);
  assert.equal(compOnly.files[0].category, 'COMPENSATIONS');
  assert.equal(compOnly.statsByCategory.COMPENSATIONS.filesCount, 1);
  assert.equal(compOnly.statsByCategory.BANK_STATEMENTS.filesCount, 0);

  const stmtOnly = buildDocumentsZipPlan(
    { compensations, reconciliations },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      categories: ['BANK_STATEMENTS'],
      includeKsefXml: false,
      includeIndexCsv: true,
      lang: 'pl'
    }
  );
  assert.equal(stmtOnly.files.length, 2);
  assert.equal(stmtOnly.files.every((f) => f.category === 'BANK_STATEMENTS'), true);
  assert.equal(stmtOnly.statsByCategory.BANK_STATEMENTS.filesCount, 2);
  assert.equal(stmtOnly.statsByCategory.COMPENSATIONS.filesCount, 0);
});

test('buildDocumentsZipPlan supports bilingual (both) mode and BY_CATEGORY folder structure', () => {
  const docs = [
    new DocumentRecord({
      id: 'doc_manual_1',
      year: 2026,
      source: 'MANUAL',
      invoiceNumber: 'FV/10/2026',
      issuedBy: 'Test Vendor',
      issuedOn: '2026-03-05',
      attachments: [{ fileId: 'f1', fileName: 'inv.pdf', contentType: 'application/pdf', s3Key: 'docs/inv.pdf' }]
    }),
    new DocumentRecord({
      id: 'doc_ksef_1',
      year: 2026,
      source: 'KSEF',
      ksefNumber: 'KSEF-123',
      invoiceNumber: 'FS/11/2026',
      issuedBy: 'Seller',
      issuedOn: '2026-03-06',
      attachments: [{ fileId: 'f2', fileName: 'ksef.pdf', contentType: 'application/pdf', s3Key: 'docs/ksef.pdf' }]
    }),
    new DocumentRecord({
      id: 'doc_missing',
      year: 2026,
      source: 'MANUAL',
      invoiceNumber: 'FV/NOFILE/2026',
      issuedOn: '2026-03-07',
      attachments: []
    })
  ];
  const delegations = [
    new DelegationRecord({
      id: 'del_bi',
      year: 2026,
      sequenceNumber: 'DEL 02/2026',
      recipientName: 'Anna Nowak',
      receivedDate: '2026-03-10',
      delegationFormAttachment: { fileId: 'df', fileName: 'form.pdf', s3Key: 'docs/form.pdf' }
    })
  ];
  const fiscalReports = [
    new FiscalMonthlyReport({
      id: 'fisc_03',
      year: 2026,
      monthKey: '2026-03',
      monthNumber: 3,
      reportAttachment: { fileId: 'fm', fileName: 'm.pdf', s3Key: 'docs/m.pdf' },
      dailyReports: [
        {
          id: 'dr_3',
          saleDate: '2026-03-14',
          printDate: '2026-03-14',
          reportNumber: '0012',
          grossAmount: 50,
          vatAmount: 9,
          netAmount: 41,
          reportAttachment: { fileId: 'fd', fileName: 'd.pdf', s3Key: 'docs/d.pdf' }
        }
      ]
    })
  ];
  const compensations = [
    new DocumentCompensationRecord({
      id: 'comp_bi',
      year: 2026,
      compensationNumber: 'KOMP 02/2026',
      compensationDate: '2026-03-18',
      counterpartyName: 'ESN AGH',
      attachments: [{ fileId: 'ca', fileName: 'comp.pdf', s3Key: 'docs/comp.pdf' }]
    })
  ];
  const reconciliations = [
    new MonthlyReconciliationRecord({
      id: 'rec_bi',
      year: 2026,
      months: [
        {
          month: 3,
          plnStatementAttachment: { fileId: 'st1', fileName: 'stmt.pdf', s3Key: 'docs/stmt.pdf' }
        }
      ]
    })
  ];

  const plan = buildDocumentsZipPlan(
    { documents: docs, delegations, fiscalReports, compensations, reconciliations },
    {
      year: 2026,
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      categories: ['NON_KSEF_DOCS', 'KSEF_DOCS', 'DELEGATIONS', 'FISCAL_REPORTS', 'COMPENSATIONS', 'BANK_STATEMENTS'],
      includeKsefXml: false,
      includeIndexCsv: true,
      lang: 'both',
      folderStructure: 'BY_CATEGORY'
    }
  );

  const paths = plan.files.map((f) => f.zipPath);
  assert.ok(paths.some((p) => p.startsWith('Dokumenty_spoza_KSeF_-_Documents_Non_KSeF/2026-03/')));
  assert.ok(paths.some((p) => p.startsWith('Dokumenty_KSeF_-_Documents_KSeF/2026-03/')));
  assert.ok(paths.some((p) => p.startsWith('Delegacje_-_Delegations/2026-03/DEL_02_2026__Anna_Nowak/form.pdf')));
  assert.ok(paths.includes('Raporty_fiskalne_-_Fiscal_Reports/2026-03/2026-03_raport_miesieczny_monthly_report.pdf'));
  assert.ok(paths.includes('Raporty_fiskalne_-_Fiscal_Reports/2026-03/dobowy_daily_0012_2026-03-14.pdf'));
  assert.ok(paths.some((p) => p.startsWith('Kompensaty_-_Compensations/2026-03/')));
  assert.ok(paths.includes('Wyciagi_bankowe_-_Bank_Statements/2026-03/2026-03_wyciag_bank_statement_PLN.pdf'));

  const docEntry = plan.files.find((f) => f.category === 'NON_KSEF_DOCS')!;
  assert.equal(docEntry.attachmentRole, 'Dokument / Document');

  const csv = buildDocumentsZipIndexCsv({
    fileResults: plan.files.map((entry) => ({ entry, status: 'OK' as const })),
    missingAttachmentRecords: plan.missingAttachmentRecords,
    lang: 'both'
  });
  assert.equal(csv.includes('Miesiąc / Month'), true);
  assert.equal(csv.includes('Kategoria / Category'), true);
  assert.equal(csv.includes('Dokumenty spoza KSeF / Financial documents (non-KSeF)'), true);
  assert.equal(csv.includes('BRAK_PLIKU / NO_FILE'), true);
});

test('buildDocumentsZipPlan includes printable HTML settlements and attachments for ADVANCES', () => {
  const doc = new DocumentRecord({
    id: 'adv_doc_1',
    year: 2026,
    documentType: 'COST',
    source: 'MANUAL',
    invoiceNumber: 'FV/55/2026',
    issuedBy: 'PKP S.A.',
    issuedOn: '2026-04-08',
    attachments: [
      { fileId: 'f_doc', fileName: 'bilet_zaliczka.pdf', contentType: 'application/pdf', s3Key: 'docs/bilet_zaliczka.pdf' }
    ]
  });
  const del = new DelegationRecord({
    id: 'adv_del_1',
    year: 2026,
    sequenceNumber: 'DEL 05/2026',
    recipientName: 'Marek Nowak',
    receivedDate: '2026-04-09',
    delegationFormAttachment: {
      fileId: 'f_del',
      fileName: 'del_form.pdf',
      contentType: 'application/pdf',
      s3Key: 'docs/del_form.pdf'
    }
  });
  const adv = new AdvanceRecord({
    id: 'adv_zip_1',
    year: 2026,
    advanceNumber: '03/2026',
    recipientName: 'Marek Nowak',
    payoutDate: '2026-04-05',
    payoutGrossAmount: 600,
    usedGrossAmount: 600,
    isSettled: true,
    settledDocumentIds: ['adv_doc_1'],
    settledDelegationIds: ['adv_del_1'],
    settlementRequest: {
      status: 'APPROVED',
      submission: {
        explanation: 'Wyjazd',
        items: [
          {
            id: 'i1',
            description: 'Paragon',
            amount: 100,
            currency: 'PLN',
            attachments: [
              { fileId: 'f_sub', fileName: 'paragon_kawa.jpg', contentType: 'image/jpeg', s3Key: 'docs/paragon_kawa.jpg' }
            ]
          }
        ],
        returnConfirmationAttachments: []
      }
    }
  });

  const plan = buildDocumentsZipPlan(
    { advances: [adv], advanceDocuments: [doc], advanceDelegations: [del] },
    {
      year: 2026,
      dateFrom: '2026-04-01',
      dateTo: '2026-04-30',
      categories: ['ADVANCES'],
      includeKsefXml: false,
      includeIndexCsv: true,
      lang: 'pl'
    }
  );

  const paths = plan.files.map((f) => f.zipPath);
  assert.ok(paths.includes('2026-04/Zaliczki/03_2026__Marek_Nowak/00_Rozliczenie_03_2026.html'));
  assert.ok(paths.includes('2026-04/Zaliczki/03_2026__Marek_Nowak/paragon_kawa.jpg'));
  assert.ok(paths.some((p) => p.includes('2026-04/Zaliczki/03_2026__Marek_Nowak/01_Dokumenty_powiazane/2026-04-08__FV_55_2026')));
  assert.ok(paths.some((p) => p.includes('2026-04/Zaliczki/03_2026__Marek_Nowak/01_Dokumenty_powiazane/Delegacja__DEL_05_2026__Marek_Nowak/del_form.pdf')));

  const htmlEntry = plan.files.find((f) => f.inlineHtmlSpec?.kind === 'ADVANCE_SUMMARY');
  assert.ok(htmlEntry);
  assert.equal(htmlEntry.inlineHtmlSpec?.recordId, 'adv_zip_1');

  const csv = buildDocumentsZipIndexCsv({
    fileResults: plan.files.map((entry) => ({ entry, status: 'OK' as const })),
    missingAttachmentRecords: plan.missingAttachmentRecords,
    lang: 'pl'
  });
  assert.ok(csv.includes('Zaliczki'));
  assert.ok(csv.includes('00_Rozliczenie_03_2026.html'));
});
