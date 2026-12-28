import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as accountingDocsHandler } from '../src/handlers/accountingDocuments';
import { handler as financialSubledgersHandler } from '../src/handlers/financialSubledgers';
import { handler as budgetsHandler } from '../src/handlers/budgets';
import { handler as cashflowTxHandler } from '../src/handlers/cashflowTransactions';
import { AppPermission } from '../src/models/configurations.model';
import { getUserUploadOwnerTag } from '../src/services/attachmentCleanup';
import { buildOcrCacheKey } from '../src/services/documentOcrService';

function seedDocsFixture(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      customRoles: [
        {
          id: 'role_fin_mgr',
          name: 'Finances Manage Only',
          userIds: ['fin-user'],
          permissions: [AppPermission.FINANCES.VIEW_ALL, AppPermission.FINANCES.MANAGE]
        }
      ],
      financesConfig: {
        closedYears: { '2025': { isClosed: true } }
      }
    }
  ]);
}

test('PUT /accounting-documents validates s3Key/ocrS3Key ownership ([NEW-03]), inbox promotion, legacy preservation, and closed-year 403 ([NEW-21])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedDocsFixture(env);
    const finTag = getUserUploadOwnerTag('fin-user');
    const otherTag = getUserUploadOwnerTag('other-user');
    const colleagueInboxKey = `documents/dev/u_${otherTag}/colleague_inbox.pdf`;
    const ownKey = `documents/dev/u_${finTag}/own_invoice.pdf`;

    env.seedTable(TEST_TABLES.documentInbox, [
      {
        id: 'inbox-1',
        attachment: { fileId: 'f-inbox', fileName: 'colleague.pdf', s3Key: colleagueInboxKey }
      }
    ]);
    env.seedTable(TEST_TABLES.documents, [
      {
        id: 'doc-legacy-receipt',
        year: 2026,
        documentType: 'COST',
        invoiceNumber: 'FV/2026/LEG',
        issuedOn: '2026-03-01',
        grossAmount: 100,
        attachments: [{ fileId: 'f-leg', fileName: 'leg.pdf', s3Key: 'receipts/dev/legacy_1.pdf' }]
      }
    ]);

    // 1. [NEW-03] Non-admin/non-manager FINANCES.MANAGE cannot attach foreign receipts/... or other-user documents/...
    const foreignReceipt = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-bad-1',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/BAD1',
          issuedOn: '2026-06-01',
          grossAmount: 100,
          attachments: [{ fileId: 'f1', s3Key: 'receipts/dev/foreign.pdf' }]
        }
      })
    );
    assert.equal(foreignReceipt.statusCode, 403);

    const foreignDocKey = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-bad-2',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/BAD2',
          issuedOn: '2026-06-01',
          grossAmount: 100,
          attachments: [{ fileId: 'f1', s3Key: `documents/dev/u_${otherTag}/not_in_inbox.pdf` }]
        }
      })
    );
    assert.equal(foreignDocKey.statusCode, 403);

    // Mismatched ocrS3Key rejected (403)
    const badOcrKey = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-bad-3',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/BAD3',
          issuedOn: '2026-06-01',
          grossAmount: 100,
          attachments: [
            {
              fileId: 'f1',
              s3Key: ownKey,
              ocrS3Key: `ocr-cache/documents/dev/u_${otherTag}/wrong.ocr.json`
            }
          ]
        }
      })
    );
    assert.equal(badOcrKey.statusCode, 403);

    // 2. [NEW-03] Own upload + valid matching ocrS3Key succeeds (200)
    const ownOk = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-own-ok',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/OWN',
          issuedOn: '2026-06-01',
          grossAmount: 123,
          netAmount: 100,
          vatAmount: 23,
          attachments: [
            {
              fileId: 'f-own',
              fileName: 'own.pdf',
              s3Key: ownKey,
              ocrS3Key: buildOcrCacheKey(ownKey)
            }
          ]
        }
      })
    );
    assert.equal(ownOk.statusCode, 200);

    // 3. [NEW-03] Promoting colleague's document_inbox key succeeds (200)
    const inboxOk = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-inbox-ok',
          inboxId: 'inbox-1',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/INB',
          issuedOn: '2026-06-02',
          grossAmount: 200,
          netAmount: 200,
          vatAmount: 0,
          attachments: [{ fileId: 'f-inbox', fileName: 'colleague.pdf', s3Key: colleagueInboxKey }]
        }
      })
    );
    assert.equal(inboxOk.statusCode, 200);

    // 4. Legacy receipts/... key already on existingDoc is preserved (200)
    const legacyOk = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-legacy-receipt',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/LEG',
          issuedOn: '2026-03-01',
          grossAmount: 150,
          netAmount: 150,
          vatAmount: 0,
          attachments: [{ fileId: 'f-leg', fileName: 'leg.pdf', s3Key: 'receipts/dev/legacy_1.pdf' }]
        }
      })
    );
    assert.equal(legacyOk.statusCode, 200);

    // 5. [NEW-21] Closed year mutation returns 403
    const closedYearPut = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'admin-1' },
        body: {
          id: 'doc-closed-2025',
          year: 2025,
          documentType: 'COST',
          invoiceNumber: 'FV/2025/99',
          issuedOn: '2025-12-01',
          grossAmount: 100
        }
      })
    );
    assert.equal(closedYearPut.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('POST /accounting-documents/ocr rejects fileId/s3Key mismatch ([NEW-03]), checks closedYearGuard BEFORE Textract/S3 ([NEW-16], [NEW-21]), and caches OCR on open year', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedDocsFixture(env);
    const key1 = 'documents/dev/u_abc/att1.png';
    const key2 = 'documents/dev/u_abc/att2.png';

    env.seedTable(TEST_TABLES.documents, [
      {
        id: 'doc-closed-ocr',
        year: 2025,
        documentType: 'COST',
        invoiceNumber: 'FV/2025/OCR',
        issuedOn: '2025-11-01',
        grossAmount: 100,
        attachments: [
          { fileId: 'file-1', fileName: 'att1.png', s3Key: key1 },
          { fileId: 'file-2', fileName: 'att2.png', s3Key: key2 }
        ]
      },
      {
        id: 'doc-open-ocr',
        year: 2026,
        documentType: 'COST',
        invoiceNumber: 'FV/2026/OCR',
        issuedOn: '2026-06-01',
        grossAmount: 100,
        attachments: [
          { fileId: 'file-1', fileName: 'att1.png', s3Key: key1 }
        ]
      }
    ]);

    // 1. [NEW-03] fileId vs s3Key mismatch returns 403 without calling Textract
    const mismatchRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'fin-user' },
        body: {
          docId: 'doc-closed-ocr',
          s3Key: key1,
          fileId: 'file-2'
        }
      })
    );
    assert.equal(mismatchRes.statusCode, 403);
    assert.equal(env.textractCalls.length, 0);

    // 2. [NEW-16 / NEW-21] Closed year OCR check runs BEFORE Textract & S3 cache write (returns 403, 0 Textract calls)
    const closedOcrRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'fin-user' },
        body: {
          docId: 'doc-closed-ocr',
          s3Key: key1,
          fileId: 'file-1'
        }
      })
    );
    assert.equal(closedOcrRes.statusCode, 403);
    assert.equal(env.textractCalls.length, 0);
    assert.equal(env.s3Objects.has(buildOcrCacheKey(key1)), false);

    // 3. Open year OCR runs Textract, caches JSON in S3, and persists ocrS3Key on the document
    const openOcrRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'fin-user' },
        body: {
          docId: 'doc-open-ocr',
          s3Key: key1,
          fileId: 'file-1'
        }
      })
    );
    assert.equal(openOcrRes.statusCode, 200);
    assert.equal(env.textractCalls.length, 1);
    const expectedCacheKey = buildOcrCacheKey(key1);
    assert.equal(openOcrRes.body.ocrS3Key, expectedCacheKey);
    assert.equal(env.s3Objects.has(expectedCacheKey), true);
    const updatedDoc = env.getItem(TEST_TABLES.documents, 'doc-open-ocr');
    assert.equal(updatedDoc.attachments[0].ocrS3Key, expectedCacheKey);
  } finally {
    env.restore();
  }
});

test('[REG-02 / REG-03 / REG-04 / REM-03 / REM-10.1] Scoped FINANCES.EXPORT & VIEW_ALL + partial subtabs work, bare EXPORT blocked, OCR accepts inboxId/fiscalReportId, subledger validates s3Key, empty s3Key+ocrS3Key rejected', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedDocsFixture(env);
    const cfg = env.getItem(TEST_TABLES.configurations, '1');
    cfg.customRoles.push(
      {
        id: 'role_fin_export',
        name: 'Finances View All + Export',
        userIds: ['export-user'],
        permissions: [AppPermission.FINANCES.VIEW_ALL, AppPermission.FINANCES.EXPORT]
      },
      {
        id: 'role_fin_bare_export',
        name: 'Finances Bare Export Only',
        userIds: ['bare-export-user'],
        permissions: [AppPermission.FINANCES.EXPORT]
      },
      {
        id: 'role_fin_links',
        name: 'Finances Links Only',
        userIds: ['links-user'],
        permissions: [AppPermission.FINANCES.LINKS]
      },
      {
        id: 'role_fin_summary',
        name: 'Finances Summary Only',
        userIds: ['summary-user'],
        permissions: [AppPermission.FINANCES.SUMMARY]
      }
    );
    env.seedTable(TEST_TABLES.configurations, [cfg]);
    env.seedTable(TEST_TABLES.budgets, [{ year: 2026, lines: [] }]);
    env.seedTable(TEST_TABLES.transactions, [{ id: 'tx-1', year: 2026, amount: 100, currency: 'PLN' }]);

    const otherTag = getUserUploadOwnerTag('other-user');
    const inboxKey = `documents/dev/u_${otherTag}/inbox_doc.png`;
    const fiscalKey = `documents/dev/u_${otherTag}/fiscal_daily.png`;
    env.s3Objects.set(inboxKey, 'img');
    env.s3Objects.set(fiscalKey, 'img');
    env.seedTable(TEST_TABLES.documentInbox, [
      { id: 'inbox-42', status: 'PENDING', attachment: { fileId: 'f-in', fileName: 'inbox_doc.png', s3Key: inboxKey } }
    ]);
    env.seedTable(TEST_TABLES.fiscalReports, [
      { id: 'fisc_2026_6', year: 2026, month: 6, reportAttachment: { fileId: 'f-fi', fileName: 'fiscal_daily.png', s3Key: fiscalKey } }
    ]);

    // 1. [REG-02] FINANCES.EXPORT succeeds on GET /accounting-documents?exportAll=1 and GET /financial-subledgers?type=delegations, blocked on PUT
    const exportDocs = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'GET',
        path: '/accounting-documents',
        queryStringParameters: { year: '2026', exportAll: '1', skipSign: '1' },
        user: { userId: 'export-user' }
      })
    );
    assert.equal(exportDocs.statusCode, 200);

    const exportSubledger = await invokeHttpHandler(
      financialSubledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers',
        queryStringParameters: { year: '2026', type: 'delegations', skipSign: '1' },
        user: { userId: 'export-user' }
      })
    );
    assert.equal(exportSubledger.statusCode, 200);

    const bareExportBlockedDocs = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'GET',
        path: '/accounting-documents',
        queryStringParameters: { year: '2026', exportAll: '1', skipSign: '1' },
        user: { userId: 'bare-export-user' }
      })
    );
    assert.equal(bareExportBlockedDocs.statusCode, 403);

    const exportWriteBlocked = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'export-user' },
        body: { invoiceNumber: 'X', issuedOn: '2026-06-01', grossAmount: 10 }
      })
    );
    assert.equal(exportWriteBlocked.statusCode, 403);

    // 2. [REG-03] Partial roles: FINANCES.LINKS reads /budgets/2026 & /cashflow-transactions; FINANCES.SUMMARY reads /budgets/2026?skipExecution=true
    const linksBudget = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'GET',
        path: '/budgets/2026',
        pathParameters: { year: '2026' },
        user: { userId: 'links-user' }
      })
    );
    assert.equal(linksBudget.statusCode, 200);

    const linksTx = await invokeHttpHandler(
      cashflowTxHandler,
      makeV2Event({
        method: 'GET',
        path: '/cashflow-transactions',
        queryStringParameters: { year: '2026' },
        user: { userId: 'links-user' }
      })
    );
    assert.equal(linksTx.statusCode, 200);

    const summaryBudgetMeta = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'GET',
        path: '/budgets/2026',
        pathParameters: { year: '2026' },
        queryStringParameters: { skipExecution: 'true' },
        user: { userId: 'summary-user' }
      })
    );
    assert.equal(summaryBudgetMeta.statusCode, 200);

    // 3. [REG-04] FINANCES.MANAGE OCR succeeds with inboxId and fiscalReportId for another user's uploads
    const inboxOcr = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'fin-user' },
        body: { inboxId: 'inbox-42', s3Key: inboxKey }
      })
    );
    assert.equal(inboxOcr.statusCode, 200);

    const fiscalOcr = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'fin-user' },
        body: { fiscalReportId: 'fisc_2026_6', s3Key: fiscalKey }
      })
    );
    assert.equal(fiscalOcr.statusCode, 200);

    // 4. [REM-10.1] Empty s3Key with non-empty ocrS3Key is rejected (403)
    const emptyKeyOcr = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc-empty-ocr',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/EMPTYOCR',
          issuedOn: '2026-06-01',
          grossAmount: 50,
          attachments: [
            { fileId: 'f1', fileName: 'ghost.pdf', s3Key: '', ocrS3Key: 'ocr-cache/documents/dev/foreign.json' }
          ]
        }
      })
    );
    assert.equal(emptyKeyOcr.statusCode, 403);

    // 5. [REM-03] PUT /financial-subledgers rejects foreign s3Key on delegations
    const subledgerForeignKey = await invokeHttpHandler(
      financialSubledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: { userId: 'fin-user' },
        body: {
          id: 'del-evil-1',
          subledgerType: 'delegations',
          year: 2026,
          sequenceNumber: '01/06/2026',
          recipientName: 'Jan Kowalski',
          delegationFormAttachment: { fileId: 'f1', fileName: 'secret.pdf', s3Key: inboxKey }
        }
      })
    );
    assert.equal(subledgerForeignKey.statusCode, 403);

    // 6. Non-admin Manager cannot OCR an unbound foreign DRAFT key, and traversal / closed-year fiscal OCR are blocked
    const foreignDraftKey = `documents/dev/u_${otherTag}/foreign_draft.png`;
    env.s3Objects.set(foreignDraftKey, 'img');
    const managerUnboundOcr = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'manager-1' },
        body: { s3Key: foreignDraftKey }
      })
    );
    assert.equal(managerUnboundOcr.statusCode, 403);

    const traversalOcr = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'admin-1' },
        body: { s3Key: 'documents/dev/../prod/secret.pdf' }
      })
    );
    assert.equal(traversalOcr.statusCode, 403);

    const closedFiscalKey = `documents/dev/u_${otherTag}/closed_fiscal_2025.png`;
    env.s3Objects.set(closedFiscalKey, 'img');
    env.seedTable(TEST_TABLES.fiscalReports, [
      { id: 'fisc_2025_12', year: 2025, month: 12, reportAttachment: { fileId: 'f-cl', fileName: 'closed.png', s3Key: closedFiscalKey } }
    ]);
    const textractCallsBefore = env.textractCalls.length;
    const closedFiscalOcr = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'POST',
        path: '/accounting-documents/ocr',
        pathParameters: { id: 'ocr' },
        user: { userId: 'fin-user' },
        body: { fiscalReportId: 'fisc_2025_12', s3Key: closedFiscalKey, forceRefresh: true }
      })
    );
    assert.equal(closedFiscalOcr.statusCode, 403);
    assert.equal(env.textractCalls.length, textractCallsBefore);
  } finally {
    env.restore();
  }
});

test('PUT and DELETE on an open-year active document linked to a closed-year advance reject with 403', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedDocsFixture(env);
    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'adv_closed_2025',
        subledgerType: 'advances',
        year: 2025,
        advanceNumber: '03/2025',
        recipientName: 'Jan Kowalski',
        payoutGrossAmount: 500,
        currency: 'PLN',
        isSettled: false
      }
    ]);
    env.seedTable(TEST_TABLES.documents, [
      {
        id: 'doc_open_linked_closed_adv',
        year: 2026,
        documentType: 'COST',
        status: 'PAID',
        invoiceNumber: 'FV/2026/ADV25',
        issuedOn: '2026-02-10',
        grossAmount: 200,
        netAmount: 200,
        currency: 'PLN',
        paymentOrigin: 'ADVANCE',
        linkedAdvanceId: 'adv_closed_2025',
        linkedAdvanceAmount: 200
      }
    ]);

    const putRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/accounting-documents',
        user: { userId: 'fin-user' },
        body: {
          id: 'doc_open_linked_closed_adv',
          year: 2026,
          documentType: 'COST',
          status: 'PAID',
          invoiceNumber: 'FV/2026/ADV25',
          issuedOn: '2026-02-10',
          grossAmount: 250,
          netAmount: 250,
          currency: 'PLN',
          paymentOrigin: 'ADVANCE',
          linkedAdvanceId: 'adv_closed_2025',
          linkedAdvanceAmount: 250
        }
      })
    );
    assert.equal(putRes.statusCode, 403);

    const delRes = await invokeHttpHandler(
      accountingDocsHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/accounting-documents/doc_open_linked_closed_adv',
        pathParameters: { id: 'doc_open_linked_closed_adv' },
        user: { userId: 'fin-user' }
      })
    );
    assert.equal(delRes.statusCode, 403);
    assert.ok(env.getItem(TEST_TABLES.documents, 'doc_open_linked_closed_adv'));
  } finally {
    env.restore();
  }
});
