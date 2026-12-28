import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as mediaHandler } from '../src/handlers/media';
import { AppPermission } from '../src/models/configurations.model';
import { getUserUploadOwnerTag } from '../src/services/attachmentCleanup';

function seedMediaFixture(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-06-01T10:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      customRoles: [
        {
          id: 'role_req_mgr',
          name: 'Requests Manager',
          userIds: ['req-mgr'],
          permissions: [AppPermission.REQUESTS.MANAGE, AppPermission.REQUESTS.VIEW_ALL]
        },
        {
          id: 'role_exports_mgr',
          name: 'Exports Manager',
          userIds: ['exports-mgr'],
          permissions: [AppPermission.CONFIGURATIONS.EXPORTS]
        }
      ],
      sectionPortalConfig: {
        enabled: true,
        allowedSectionRoles: ['Local.treasurer']
      },
      budgetPortalConfig: {
        enabled: true,
        showInactiveSubBudgets: false
      }
    }
  ]);
}

test('GET /media blocks foreign DRAFT ([NEW-18]), matches ownership strictly by userId ([NEW-10]), and enforces assigned_context linkage ([SEC-01])', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedMediaFixture(env);
    const ownerTag = getUserUploadOwnerTag('real-owner');
    const draftKey = `documents/dev/u_${ownerTag}/draft_receipt.pdf`;
    const submittedKey = `documents/dev/u_${ownerTag}/submitted_receipt.pdf`;
    const sectionDocKey = 'documents/dev/section_doc.pdf';
    const otherSectionDocKey = 'documents/dev/other_section_doc.pdf';

    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: 'draft_owner_1',
        userId: 'real-owner',
        userNickname: 'attacker_nick',
        userEmail: 'owner@esn.pl',
        status: 'DRAFT',
        documents: [{ id: 'd1', attachment: { s3Key: draftKey } }]
      },
      {
        requestId: '10/2026',
        userId: 'real-owner',
        userNickname: 'attacker_nick',
        userEmail: 'owner@esn.pl',
        status: 'SUBMITTED',
        documents: [{ id: 'd2', attachment: { s3Key: submittedKey } }]
      }
    ]);

    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'prof_krk',
        subledgerType: 'section_profile',
        year: 0,
        sectionCode: 'krakow-pk',
        esnAccountsSectionCode: 'PL-KRK-PK',
        sectionNips: ['6772438768'],
        universityNips: []
      },
      {
        id: 'prof_waw',
        subledgerType: 'section_profile',
        year: 0,
        sectionCode: 'warsaw-sgh',
        esnAccountsSectionCode: 'PL-WAW-SGH',
        sectionNips: ['5250005834'],
        universityNips: []
      }
    ]);

    env.seedTable(TEST_TABLES.documents, [
      {
        id: 'doc_krk',
        year: 2026,
        documentType: 'REVENUE',
        issuedToTaxId: '6772438768',
        attachments: [{ fileId: 'f1', s3Key: sectionDocKey }]
      },
      {
        id: 'doc_waw',
        year: 2026,
        documentType: 'REVENUE',
        issuedToTaxId: '5250005834',
        attachments: [{ fileId: 'f2', s3Key: otherSectionDocKey }]
      }
    ]);

    // 1. [NEW-18] Foreign DRAFT blocked for Manager, Auditor, and REQUESTS.MANAGE
    for (const actor of ['manager-1', 'auditor-1', 'req-mgr']) {
      const res = await invokeHttpHandler(
        mediaHandler,
        makeV2Event({
          method: 'GET',
          path: '/media',
          queryStringParameters: { s3Key: draftKey, contextType: 'request', contextId: 'draft_owner_1' },
          user: { userId: actor }
        })
      );
      assert.equal(res.statusCode, 403, `Expected 403 for ${actor} reading foreign DRAFT`);
    }

    // Owner and Admin CAN read DRAFT request media
    const ownerDraftRes = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: draftKey, contextType: 'request', contextId: 'draft_owner_1' },
        user: { userId: 'real-owner', email: 'owner@esn.pl' }
      })
    );
    assert.equal(ownerDraftRes.statusCode, 200);
    assert.ok(ownerDraftRes.body.url.includes(draftKey));

    const adminDraftRes = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: draftKey, contextType: 'request', contextId: 'draft_owner_1' },
        user: { userId: 'admin-1' }
      })
    );
    assert.equal(adminDraftRes.statusCode, 200);

    // 2. [NEW-10] Fallback ownership check (no contextType) must NOT match by nickname!
    const attackerNickFallback = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: submittedKey },
        user: { userId: 'attacker-id', nickname: 'attacker_nick', email: 'attacker@esn.pl' }
      })
    );
    assert.equal(attackerNickFallback.statusCode, 403);

    const ownerFallback = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: submittedKey },
        user: { userId: 'real-owner', email: 'owner@esn.pl' }
      })
    );
    assert.equal(ownerFallback.statusCode, 200);

    // 3. [SEC-01] assigned_context enforces section access AND item-to-context linkage
    const assignedOk = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: {
          s3Key: sectionDocKey,
          contextType: 'assigned_context',
          contextId: 'SECTION:krakow-pk',
          itemKind: 'DOCUMENT',
          itemId: 'doc_krk'
        },
        user: { userId: 'sec-user', roles: ['PL-KRK-PK:Local.treasurer'] }
      })
    );
    assert.equal(assignedOk.statusCode, 200);

    // Unlinked item from another section fails (403)
    const assignedWrongDoc = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: {
          s3Key: otherSectionDocKey,
          contextType: 'assigned_context',
          contextId: 'SECTION:krakow-pk',
          itemKind: 'DOCUMENT',
          itemId: 'doc_waw'
        },
        user: { userId: 'sec-user', roles: ['PL-KRK-PK:Local.treasurer'] }
      })
    );
    assert.equal(assignedWrongDoc.statusCode, 403);

    // Unauthorized section fails (403)
    const assignedWrongSec = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: {
          s3Key: otherSectionDocKey,
          contextType: 'assigned_context',
          contextId: 'SECTION:warsaw-sgh',
          itemKind: 'DOCUMENT',
          itemId: 'doc_waw'
        },
        user: { userId: 'sec-user', roles: ['PL-KRK-PK:Local.treasurer'] }
      })
    );
    assert.equal(assignedWrongSec.statusCode, 403);
  } finally {
    env.restore();
  }
});

test('POST / DELETE /media allows own private attachments for isAuditorOnly while blocking public media and foreign deletes', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedMediaFixture(env);
    const userTag = getUserUploadOwnerTag('regular-user');
    const auditorTag = getUserUploadOwnerTag('auditor-1');
    const otherTag = getUserUploadOwnerTag('other-user');

    // 1. Auditor-only CAN upload private document attachments for their own requests/advances, scoped to their own tag
    const auditorDocPost = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: { userId: 'auditor-1' },
        body: { type: 'document', filename: 'wlasna_faktura.pdf', extension: 'pdf' }
      })
    );
    assert.equal(auditorDocPost.statusCode, 200);
    assert.ok(auditorDocPost.body.key.startsWith(`documents/dev/u_${auditorTag}/`));

    // Auditor-only CAN delete their own unreferenced private upload (e.g. when removing a file before submit)
    env.s3Objects.set(auditorDocPost.body.key, 'pdf-bytes');
    const auditorOwnDel = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/media',
        queryStringParameters: { s3Key: auditorDocPost.body.key },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(auditorOwnDel.statusCode, 200);
    assert.ok(auditorOwnDel.body.deletedKeys.includes(auditorDocPost.body.key));

    // Auditor-only stays blocked on public media (image / public_document) and foreign keys (403)
    const auditorImgPost = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: { userId: 'auditor-1' },
        body: { type: 'image', filename: 'logo.png', extension: 'png' }
      })
    );
    assert.equal(auditorImgPost.statusCode, 403);

    const auditorPublicDocPost = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: { userId: 'auditor-1' },
        body: { type: 'public_document', filename: 'rules.pdf', extension: 'pdf' }
      })
    );
    assert.equal(auditorPublicDocPost.statusCode, 403);

    const auditorForeignDelete = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/media',
        queryStringParameters: { s3Key: `documents/dev/u_${userTag}/a.pdf` },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(auditorForeignDelete.statusCode, 403);

    // 2. Regular user POST /media { type: 'document' } gets owner-tagged S3 key
    const userPost = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: { userId: 'regular-user' },
        body: { type: 'document', filename: 'Faktura 1.pdf', extension: 'pdf' }
      })
    );
    assert.equal(userPost.statusCode, 200);
    assert.ok(userPost.body.key.startsWith(`documents/dev/u_${userTag}/`));
    assert.ok(userPost.body.getUrl);

    // 3. Regular user cannot DELETE another user's key (403), CAN delete own unreferenced key (200)
    const otherDel = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/media',
        queryStringParameters: { s3Key: `documents/dev/u_${otherTag}/secret.pdf` },
        user: { userId: 'regular-user' }
      })
    );
    assert.equal(otherDel.statusCode, 403);

    env.s3Objects.set(userPost.body.key, 'pdf-bytes');
    const ownDel = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'DELETE',
        path: '/media',
        queryStringParameters: { s3Key: userPost.body.key },
        user: { userId: 'regular-user' }
      })
    );
    assert.equal(ownDel.statusCode, 200);
    assert.ok(ownDel.body.deletedKeys.includes(userPost.body.key));
    assert.equal(env.s3Objects.has(userPost.body.key), false);
  } finally {
    env.restore();
  }
});

test('[REM-02 / REG-05] Non-admin cannot bypass foreign DRAFT protection by omitting or spoofing contextType, and 403s are descriptive', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedMediaFixture(env);
    const ownerTag = getUserUploadOwnerTag('real-owner');
    const draftKey = `documents/dev/u_${ownerTag}/draft_receipt.pdf`;
    env.seedTable(TEST_TABLES.requests, [
      {
        requestId: 'draft_owner_1',
        userId: 'real-owner',
        userEmail: 'owner@esn.pl',
        status: 'DRAFT',
        documents: [{ id: 'd1', attachment: { s3Key: draftKey } }]
      }
    ]);

    // Manager omitting contextType -> 403 (NOT bypassed!)
    const managerNoCtx = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: draftKey },
        user: { userId: 'manager-1' }
      })
    );
    assert.equal(managerNoCtx.statusCode, 403);
    assert.notEqual(String(managerNoCtx.body.message || '').toLowerCase(), 'forbidden');

    // Auditor passing unknown contextType -> 403 (fail-closed)
    const auditorUnknownCtx = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: draftKey, contextType: 'other' },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(auditorUnknownCtx.statusCode, 403);
    assert.notEqual(String(auditorUnknownCtx.body.message || '').toLowerCase(), 'forbidden');

    // Administrator still allowed to read foreign DRAFT key
    const adminNoCtx = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: draftKey },
        user: { userId: 'admin-1' }
      })
    );
    assert.equal(adminNoCtx.statusCode, 200);

    // Non-admin with full finances view cannot fetch unbound ocr-cache/ or receipts/ without contextType
    const managerNoCtxOcr = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: 'ocr-cache/documents/dev/u_other/secret_draft.pdf.ocr.json' },
        user: { userId: 'manager-1' }
      })
    );
    assert.equal(managerNoCtxOcr.statusCode, 403);

    const managerNoCtxReceipt = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'GET',
        path: '/media',
        queryStringParameters: { s3Key: 'receipts/dev/legacy_draft.pdf' },
        user: { userId: 'manager-1' }
      })
    );
    assert.equal(managerNoCtxReceipt.statusCode, 403);

    // User with CONFIGURATIONS.EXPORTS can upload public logo image; req-mgr without EXPORTS/OPTIONS cannot
    const exportsImgRes = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: { userId: 'exports-mgr' },
        body: { type: 'image', filename: 'org-logo.png', extension: 'png' }
      })
    );
    assert.equal(exportsImgRes.statusCode, 200);

    const reqMgrImgRes = await invokeHttpHandler(
      mediaHandler,
      makeV2Event({
        method: 'POST',
        path: '/media',
        user: { userId: 'req-mgr' },
        body: { type: 'image', filename: 'org-logo.png', extension: 'png' }
      })
    );
    assert.equal(reqMgrImgRes.statusCode, 403);
  } finally {
    env.restore();
  }
});
