import test from 'node:test';
import assert from 'node:assert/strict';

import { DocumentRecord } from '../src/models/accounting-document.model';
import { FiscalMonthlyReport } from '../src/models/fiscal-report.model';
import {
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
      categories: ['NON_KSEF_DOCS', 'KSEF_DOCS', 'DELEGATIONS', 'FISCAL_REPORTS', 'COMPENSATIONS_AND_STATEMENTS'],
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
});
