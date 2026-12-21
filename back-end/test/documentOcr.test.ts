import test from 'node:test';
import * as assert from 'node:assert';
import { DetectDocumentTextCommand, GetDocumentTextDetectionCommand, StartDocumentTextDetectionCommand } from '@aws-sdk/client-textract';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { DocumentInboxItem } from '../src/models/document-inbox.model';
import {
  buildContextAwareOcrTokens,
  doesEntityPartyMatchDefault,
  extractDocumentDraftFromOcrTokens,
  extractOcrAmount,
  extractOcrIsoDate,
  extractOcrTaxId,
  isDefaultDocumentEntityProtected,
  isOcrTokenRelevantForFieldKind,
  mergeOcrTextValue
} from '../src/models/ocr-field-parser.util';
import {
  extractFiscalIsoDate,
  extractFiscalReportsFromOcrTokens,
  normalizeFiscalReportNumberKey,
  parseThermalDecimalAmount
} from '../src/models/fiscal-ocr-parser.util';
import {
  OcrFieldUndoTracker,
  areOcrFieldValuesEqual,
  buildOcrFieldId
} from '../../front-end/src/app/tabs/finances/utils/ocr-undo.util';
import { Configurations } from '../src/models/configurations.model';
import {
  cleanupOrphanedStageObjectsFromS3,
  cleanupRemovedAttachmentsFromS3,
  cleanupUnreferencedAttachmentsFromS3
} from '../src/services/attachmentCleanup';
import {
  buildOcrCacheKey,
  clampUnit,
  extractTextractTokens,
  runDocumentAttachmentOcr,
  validateOcrS3Key
} from '../src/services/documentOcrService';

test('DocumentRecord preserves attachment ocrS3Key across load()', () => {
  const doc = new DocumentRecord({
    id: 'doc_1',
    year: 2026,
    invoiceNumber: 'FV/1/2026',
    grossAmount: 100,
    attachments: [
      {
        fileId: 'f1',
        fileName: 'scan.pdf',
        s3Key: 'documents/dev/scan.pdf',
        ocrS3Key: 'ocr-cache/documents/dev/scan.pdf.ocr.json'
      }
    ]
  });
  assert.strictEqual(doc.attachments[0].ocrS3Key, 'ocr-cache/documents/dev/scan.pdf.ocr.json');
});

test('documentOcrService helpers normalize Textract bounding boxes and validate S3 keys', () => {
  assert.strictEqual(clampUnit(-0.2), 0);
  assert.strictEqual(clampUnit(1.4), 1);
  assert.strictEqual(clampUnit(0.123456), 0.1235);
  assert.strictEqual(buildOcrCacheKey('documents/dev/inv.pdf'), 'ocr-cache/documents/dev/inv.pdf.ocr.json');
  assert.throws(() => validateOcrS3Key('../secrets.txt'));
  assert.throws(() => validateOcrS3Key('/etc/passwd'));

  const tokens = extractTextractTokens([
    { BlockType: 'PAGE', Page: 1 },
    {
      BlockType: 'LINE',
      Page: 1,
      Text: 'PKP Intercity S.A.',
      Confidence: 99.45,
      Geometry: { BoundingBox: { Left: 0.1, Top: 0.2, Width: 0.35, Height: 0.02 } }
    },
    {
      BlockType: 'WORD',
      Page: 2,
      Text: '490,65',
      Confidence: 98.1,
      Geometry: { BoundingBox: { Left: 0.8, Top: 0.7, Width: 0.1, Height: 0.015 } }
    }
  ]);

  assert.strictEqual(tokens.length, 2);
  assert.strictEqual(tokens[0].kind, 'LINE');
  assert.strictEqual(tokens[0].page, 1);
  assert.strictEqual(tokens[1].kind, 'WORD');
  assert.strictEqual(tokens[1].page, 2);
  assert.deepStrictEqual(tokens[1].bbox, { left: 0.8, top: 0.7, width: 0.1, height: 0.015 });
});

test('runDocumentAttachmentOcr returns cached S3 result without calling Textract', async () => {
  const cachedPayload = {
    source: 'TEXTRACT',
    s3Key: 'documents/dev/inv.png',
    pageCount: 1,
    generatedAt: '2026-12-05T10:00:00.000Z',
    tokens: [
      { page: 1, text: '123,45', kind: 'WORD', bbox: { left: 0.5, top: 0.5, width: 0.1, height: 0.03 } }
    ]
  };

  let textractCalled = false;
  const mockS3 = {
    send: async (cmd: any) => {
      if (cmd instanceof GetObjectCommand) {
        return { Body: { transformToString: async () => JSON.stringify(cachedPayload) } };
      }
      throw new Error('Unexpected S3 write on cache hit');
    }
  } as any;

  const mockTextract = {
    send: async () => {
      textractCalled = true;
      return {};
    }
  } as any;

  const res = await runDocumentAttachmentOcr({
    bucket: 'test-bucket',
    s3Key: 'documents/dev/inv.png',
    fileName: 'inv.png',
    contentType: 'image/png',
    s3Client: mockS3,
    textractClient: mockTextract
  });

  assert.strictEqual(textractCalled, false);
  assert.strictEqual(res.fromCache, true);
  assert.strictEqual(res.tokens.length, 1);
  assert.strictEqual(res.tokens[0].text, '123,45');
});

test('runDocumentAttachmentOcr runs sync Textract on cache miss and writes S3 JSON cache', async () => {
  let writtenKey = '';
  let writtenBody = '';
  const mockS3 = {
    send: async (cmd: any) => {
      if (cmd instanceof GetObjectCommand) {
        throw new Error('NoSuchKey');
      }
      if (cmd instanceof PutObjectCommand) {
        writtenKey = cmd.input.Key!;
        writtenBody = String(cmd.input.Body);
        return {};
      }
      throw new Error('Unexpected S3 cmd');
    }
  } as any;

  const mockTextract = {
    send: async (cmd: any) => {
      assert.ok(cmd instanceof DetectDocumentTextCommand);
      return {
        Blocks: [
          {
            BlockType: 'WORD',
            Page: 1,
            Text: 'FV/2026/09',
            Confidence: 99.2,
            Geometry: { BoundingBox: { Left: 0.2, Top: 0.1, Width: 0.18, Height: 0.02 } }
          }
        ]
      };
    }
  } as any;

  const res = await runDocumentAttachmentOcr({
    bucket: 'test-bucket',
    s3Key: 'documents/dev/receipt.jpg',
    fileId: 'att_1',
    fileName: 'receipt.jpg',
    contentType: 'image/jpeg',
    s3Client: mockS3,
    textractClient: mockTextract
  });

  assert.strictEqual(res.fromCache, false);
  assert.strictEqual(res.fileId, 'att_1');
  assert.strictEqual(res.tokens.length, 1);
  assert.strictEqual(writtenKey, 'ocr-cache/documents/dev/receipt.jpg.ocr.json');
  assert.ok(writtenBody.includes('FV/2026/09'));
});

test('runDocumentAttachmentOcr falls back to async multi-page Textract when PDF raises UnsupportedDocumentException', async () => {
  const cmds: string[] = [];
  let putCalled = false;
  const mockS3 = {
    send: async (cmd: any) => {
      if (cmd instanceof GetObjectCommand) throw new Error('NoSuchKey');
      if (cmd instanceof PutObjectCommand) {
        putCalled = true;
        return {};
      }
      throw new Error('Unexpected S3 cmd');
    }
  } as any;

  const mockTextract = {
    send: async (cmd: any) => {
      if (cmd instanceof DetectDocumentTextCommand) {
        cmds.push('DetectDocumentText');
        const err: any = new Error('Unsupported document format');
        err.name = 'UnsupportedDocumentException';
        throw err;
      }
      if (cmd instanceof StartDocumentTextDetectionCommand) {
        cmds.push('StartDocumentTextDetection');
        return { JobId: 'job_123' };
      }
      if (cmd instanceof GetDocumentTextDetectionCommand) {
        cmds.push('GetDocumentTextDetection');
        if (!cmd.input.NextToken) {
          return {
            JobStatus: 'SUCCEEDED',
            NextToken: 'page_2_tok',
            Blocks: [
              {
                BlockType: 'LINE',
                Page: 1,
                Text: 'Page 1 Line',
                Geometry: { BoundingBox: { Left: 0.1, Top: 0.1, Width: 0.4, Height: 0.02 } }
              }
            ]
          };
        }
        return {
          JobStatus: 'SUCCEEDED',
          Blocks: [
            {
              BlockType: 'LINE',
              Page: 2,
              Text: 'Page 2 Line',
              Geometry: { BoundingBox: { Left: 0.1, Top: 0.2, Width: 0.4, Height: 0.02 } }
            }
          ]
        };
      }
      throw new Error('Unexpected Textract cmd');
    }
  } as any;

  const res = await runDocumentAttachmentOcr({
    bucket: 'test-bucket',
    s3Key: 'documents/dev/multipage.pdf',
    fileName: 'multipage.pdf',
    contentType: 'application/pdf',
    s3Client: mockS3,
    textractClient: mockTextract
  });

  assert.deepStrictEqual(cmds, [
    'DetectDocumentText',
    'StartDocumentTextDetection',
    'GetDocumentTextDetection',
    'GetDocumentTextDetection'
  ]);
  assert.strictEqual(putCalled, true);
  assert.strictEqual(res.pageCount, 2);
  assert.strictEqual(res.tokens.length, 2);
  assert.strictEqual(res.tokens[1].page, 2);
});

test('OCR Click-to-Fill parsers normalize dates, amounts, NIPs, and text appends', () => {
  assert.strictEqual(extractOcrIsoDate('Data wystawienia: 05.12.2026'), '2026-12-05');
  assert.strictEqual(extractOcrIsoDate('2026/02/09'), '2026-02-09');
  assert.strictEqual(extractOcrIsoDate('brak daty'), null);

  assert.strictEqual(extractOcrAmount('1 234,56 PLN'), 1234.56);
  assert.strictEqual(extractOcrAmount('Razem: -490,65 zł'), -490.65);
  assert.strictEqual(extractOcrAmount('−50,00 PLN'), -50);
  assert.strictEqual(extractOcrAmount('12,454.32'), 12454.32);
  assert.strictEqual(extractOcrAmount('abc'), null);

  assert.strictEqual(extractOcrTaxId('NIP: 526-254-42-58'), '5262544258');
  assert.strictEqual(extractOcrTaxId('PL 118-222-92-16'), '1182229216');
  assert.strictEqual(extractOcrTaxId('DE123456789'), 'DE123456789');

  assert.strictEqual(mergeOcrTextValue('PKP', 'Intercity S.A.', true), 'PKP Intercity S.A.');
  assert.strictEqual(mergeOcrTextValue('PKP', 'Orlen S.A.', false), 'Orlen S.A.');
});

test('OcrFieldUndoTracker undoes sequential OCR overwrites on Ctrl+Z and defers to native undo after manual edits', () => {
  const tracker = new OcrFieldUndoTracker();
  const state: Record<string, any> = {
    invoiceNumber: 'FV/OLD',
    'chargeAmount:1': 10
  };

  const makeEl = (key: string, idx?: number) => {
    let focused = false;
    return {
      get focused() {
        return focused;
      },
      focus() {
        focused = true;
      },
      getAttribute(attr: string) {
        if (attr === 'data-ocr-field') return key;
        if (attr === 'data-ocr-index') return idx !== undefined ? String(idx) : null;
        return null;
      },
      closest(sel: string) {
        if (sel === '[data-ocr-field]' || sel === 'input, textarea, select') return this;
        return null;
      }
    };
  };

  const invoiceEl = makeEl('invoiceNumber');
  const chargeAmtEl = makeEl('chargeAmount', 1);

  assert.strictEqual(buildOcrFieldId('chargeAmount', 1), 'chargeAmount:1');
  assert.strictEqual(buildOcrFieldId('invoiceNumber', null), 'invoiceNumber');

  // 1st OCR overwrite on invoiceNumber
  const prev1 = state.invoiceNumber;
  state.invoiceNumber = 'FV/OCR/1';
  tracker.push({
    fieldId: buildOcrFieldId('invoiceNumber'),
    targetEl: invoiceEl as any,
    isCurrentValueApplied: () => areOcrFieldValuesEqual(state.invoiceNumber, 'FV/OCR/1'),
    undo: () => {
      state.invoiceNumber = prev1;
    }
  });

  // 2nd OCR overwrite on invoiceNumber
  const prev2 = state.invoiceNumber;
  state.invoiceNumber = 'FV/OCR/2';
  tracker.push({
    fieldId: buildOcrFieldId('invoiceNumber'),
    targetEl: invoiceEl as any,
    isCurrentValueApplied: () => areOcrFieldValuesEqual(state.invoiceNumber, 'FV/OCR/2'),
    undo: () => {
      state.invoiceNumber = prev2;
    }
  });

  // Indexed chargeAmount:1 overwrite
  const prevCharge = state['chargeAmount:1'];
  state['chargeAmount:1'] = -25.5;
  tracker.push({
    fieldId: buildOcrFieldId('chargeAmount', 1),
    targetEl: chargeAmtEl as any,
    isCurrentValueApplied: () => areOcrFieldValuesEqual(state['chargeAmount:1'], -25.5),
    undo: () => {
      state['chargeAmount:1'] = prevCharge;
    }
  });

  const makeKeyEvent = (target: any, opts?: Partial<KeyboardEvent>) => {
    let prevented = false;
    return {
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      key: 'z',
      target,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
      get defaultPrevented() {
        return prevented;
      },
      ...opts
    } as any;
  };

  // Manual edit on invoiceNumber defers Ctrl+Z to browser native undo
  state.invoiceNumber = 'FV/OCR/2-EDITED';
  const manualEv = makeKeyEvent(invoiceEl);
  assert.strictEqual(tracker.handleKeydown(manualEv), false);
  assert.strictEqual(manualEv.defaultPrevented, false);

  // Non-OCR input never gets intercepted even though top stack has OCR entry
  const nonOcrInput = {
    getAttribute: () => null,
    closest: (sel: string) => (sel === 'input, textarea, select' ? nonOcrInput : null)
  };
  assert.strictEqual(tracker.handleKeydown(makeKeyEvent(nonOcrInput)), false);

  // Undoing indexed chargeAmount:1 succeeds cleanly even while invoiceNumber is modified
  const chargeEv = makeKeyEvent(chargeAmtEl);
  assert.strictEqual(tracker.handleKeydown(chargeEv), true);
  assert.strictEqual(chargeEv.defaultPrevented, true);
  assert.strictEqual(state['chargeAmount:1'], 10);
  assert.strictEqual(chargeAmtEl.focused, true);

  // Simulate native undo reverting manual edit back to 'FV/OCR/2', then Ctrl+Z twice steps back to 'FV/OLD'
  state.invoiceNumber = 'FV/OCR/2';
  assert.strictEqual(tracker.handleKeydown(makeKeyEvent(invoiceEl)), true);
  assert.strictEqual(state.invoiceNumber, 'FV/OCR/1');
  assert.strictEqual(tracker.handleKeydown(makeKeyEvent(invoiceEl)), true);
  assert.strictEqual(state.invoiceNumber, 'FV/OLD');
  assert.strictEqual(tracker.length, 0);
});

test('buildContextAwareOcrTokens merges company/product names and strips boilerplate labels', () => {
  const tokens = buildContextAwareOcrTokens([
    // Line 1: "Nazwa: ZWIĄZEK STOWARZYSZEŃ ESN POLSKA" + wide column gap + "NIP: 118-222-92-16"
    { page: 1, text: 'Nazwa:', kind: 'WORD', bbox: { left: 0.05, top: 0.1, width: 0.06, height: 0.015 } },
    { page: 1, text: 'ZWIĄZEK', kind: 'WORD', bbox: { left: 0.12, top: 0.1, width: 0.08, height: 0.015 } },
    { page: 1, text: 'STOWARZYSZEŃ', kind: 'WORD', bbox: { left: 0.21, top: 0.1, width: 0.12, height: 0.015 } },
    { page: 1, text: 'ESN', kind: 'WORD', bbox: { left: 0.34, top: 0.1, width: 0.03, height: 0.015 } },
    { page: 1, text: 'POLSKA', kind: 'WORD', bbox: { left: 0.38, top: 0.1, width: 0.06, height: 0.015 } },
    { page: 1, text: 'NIP:', kind: 'WORD', bbox: { left: 0.62, top: 0.1, width: 0.04, height: 0.015 } },
    { page: 1, text: '118-222-92-16', kind: 'WORD', bbox: { left: 0.67, top: 0.1, width: 0.12, height: 0.015 } },
    // Line 2: Service description column + quantity + amount separated by column gaps
    { page: 1, text: 'Zakup', kind: 'WORD', bbox: { left: 0.05, top: 0.3, width: 0.05, height: 0.015 } },
    { page: 1, text: 'biletów', kind: 'WORD', bbox: { left: 0.11, top: 0.3, width: 0.06, height: 0.015 } },
    { page: 1, text: 'kolejowych', kind: 'WORD', bbox: { left: 0.18, top: 0.3, width: 0.09, height: 0.015 } },
    { page: 1, text: '2', kind: 'WORD', bbox: { left: 0.5, top: 0.3, width: 0.015, height: 0.015 } },
    { page: 1, text: 'szt.', kind: 'WORD', bbox: { left: 0.52, top: 0.3, width: 0.03, height: 0.015 } },
    { page: 1, text: '490,65', kind: 'WORD', bbox: { left: 0.78, top: 0.3, width: 0.06, height: 0.015 } },
    { page: 1, text: 'PLN', kind: 'WORD', bbox: { left: 0.85, top: 0.3, width: 0.03, height: 0.015 } },
    // Line 3: Single digital PDF string with inline label prefix
    { page: 1, text: 'Sprzedawca: PKP Intercity S.A.', kind: 'WORD', bbox: { left: 0.05, top: 0.45, width: 0.3, height: 0.015 } }
  ]);

  assert.deepStrictEqual(
    tokens.map((t) => t.text),
    [
      'ZWIĄZEK STOWARZYSZEŃ ESN POLSKA',
      '118-222-92-16',
      'Zakup biletów kolejowych',
      '2 szt.',
      '490,65 PLN',
      'PKP Intercity S.A.'
    ]
  );

  assert.strictEqual(isOcrTokenRelevantForFieldKind('490,65 PLN', 'amount'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('Zakup biletów kolejowych', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('118-222-92-16', 'nip'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('05.12.2026', 'date'), true);
});

test('buildContextAwareOcrTokens handles real KSeF invoice labels and Nota Ksiegowa layout', () => {
  const tokens = buildContextAwareOcrTokens([
    // KSeF statutory 10-word label + date (WORD-split as Textract would output)
    { page: 1, text: 'Data', kind: 'WORD', bbox: { left: 0.05, top: 0.1, width: 0.03, height: 0.012 } },
    { page: 1, text: 'wystawienia,', kind: 'WORD', bbox: { left: 0.085, top: 0.1, width: 0.06, height: 0.012 } },
    { page: 1, text: 'z', kind: 'WORD', bbox: { left: 0.15, top: 0.1, width: 0.01, height: 0.012 } },
    { page: 1, text: 'zastrzeżeniem', kind: 'WORD', bbox: { left: 0.165, top: 0.1, width: 0.07, height: 0.012 } },
    { page: 1, text: 'art.', kind: 'WORD', bbox: { left: 0.24, top: 0.1, width: 0.02, height: 0.012 } },
    { page: 1, text: '106na', kind: 'WORD', bbox: { left: 0.265, top: 0.1, width: 0.03, height: 0.012 } },
    { page: 1, text: 'ust.', kind: 'WORD', bbox: { left: 0.3, top: 0.1, width: 0.02, height: 0.012 } },
    { page: 1, text: '1', kind: 'WORD', bbox: { left: 0.325, top: 0.1, width: 0.01, height: 0.012 } },
    { page: 1, text: 'ustawy:', kind: 'WORD', bbox: { left: 0.34, top: 0.1, width: 0.04, height: 0.012 } },
    { page: 1, text: '01.12.2026', kind: 'WORD', bbox: { left: 0.385, top: 0.1, width: 0.06, height: 0.012 } },
    // Single-string KSeF digital PDF line with long colon label
    { page: 1, text: 'Kwota należności ogółem: 20,07 PLN', kind: 'WORD', bbox: { left: 0.5, top: 0.2, width: 0.4, height: 0.014 } },
    // Nota Księgowa tokens: "NR 23/2026", "z dnia 20.11.2026", "Dotyczy: Opłacenie naliczonej..."
    { page: 1, text: 'NR', kind: 'WORD', bbox: { left: 0.43, top: 0.3, width: 0.03, height: 0.014 } },
    { page: 1, text: '23/2026', kind: 'WORD', bbox: { left: 0.465, top: 0.3, width: 0.08, height: 0.014 } },
    { page: 1, text: 'z', kind: 'WORD', bbox: { left: 0.42, top: 0.35, width: 0.01, height: 0.014 } },
    { page: 1, text: 'dnia', kind: 'WORD', bbox: { left: 0.435, top: 0.35, width: 0.03, height: 0.014 } },
    { page: 1, text: '20.11.2026', kind: 'WORD', bbox: { left: 0.47, top: 0.35, width: 0.08, height: 0.014 } },
    { page: 1, text: 'Dotyczy: Opłacenie naliczonej składki członkowskiej ESN PB', kind: 'WORD', bbox: { left: 0.12, top: 0.42, width: 0.5, height: 0.014 } }
  ]);

  assert.deepStrictEqual(
    tokens.map((t) => t.text),
    [
      '01.12.2026',
      '20,07 PLN',
      '23/2026',
      '20.11.2026',
      'Opłacenie naliczonej składki członkowskiej ESN PB'
    ]
  );

  // Verify amount classifier avoids false positives on NIP, postal codes, invoice numbers, KSeF numbers, IBANs
  assert.strictEqual(isOcrTokenRelevantForFieldKind('20,07 PLN', 'amount'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('500', 'amount'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('5420208721', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('02-305', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('23/2026', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('8%', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('32 1090 1883 0000 0001 4919 3171', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('5262544258-20261201-8C1089400001-67', 'nip'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('5420208721', 'nip'), true);
});

test('buildContextAwareOcrTokens and parsers handle foreign EU invoice (ESN AISBL)', () => {
  assert.strictEqual(extractOcrTaxId('VAT number: BE.0876.728.263'), 'BE0876728263');
  assert.strictEqual(extractOcrTaxId('PL-1182229216'), '1182229216');
  assert.strictEqual(isOcrTokenRelevantForFieldKind('BE.0876.728.263', 'nip'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('PL-1182229216', 'nip'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('8,675.00 EUR', 'amount'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('22026095', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('08/07/2026', 'amount'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('08/07/2026', 'date'), true);
  assert.strictEqual(extractOcrIsoDate('08/07/2026'), '2026-07-08');
  assert.strictEqual(extractOcrAmount('8,675.00 EUR'), 8675);

  const tokens = buildContextAwareOcrTokens([
    { page: 1, text: 'Invoice', kind: 'WORD', bbox: { left: 0.5, top: 0.06, width: 0.06, height: 0.015 } },
    { page: 1, text: 'n°', kind: 'WORD', bbox: { left: 0.565, top: 0.06, width: 0.02, height: 0.015 } },
    { page: 1, text: '22026095', kind: 'WORD', bbox: { left: 0.59, top: 0.06, width: 0.08, height: 0.015 } },
    { page: 1, text: 'VAT number: BE.0876.728.263', kind: 'WORD', bbox: { left: 0.05, top: 0.19, width: 0.25, height: 0.014 } },
    { page: 1, text: 'Erasmus', kind: 'WORD', bbox: { left: 0.05, top: 0.13, width: 0.06, height: 0.014 } },
    { page: 1, text: 'Student', kind: 'WORD', bbox: { left: 0.115, top: 0.13, width: 0.055, height: 0.014 } },
    { page: 1, text: 'Network', kind: 'WORD', bbox: { left: 0.175, top: 0.13, width: 0.06, height: 0.014 } },
    { page: 1, text: 'AISBL', kind: 'WORD', bbox: { left: 0.24, top: 0.13, width: 0.045, height: 0.014 } },
    { page: 1, text: 'ESN', kind: 'WORD', bbox: { left: 0.05, top: 0.4, width: 0.03, height: 0.014 } },
    { page: 1, text: 'membership', kind: 'WORD', bbox: { left: 0.085, top: 0.4, width: 0.08, height: 0.014 } },
    { page: 1, text: 'card', kind: 'WORD', bbox: { left: 0.17, top: 0.4, width: 0.035, height: 0.014 } },
    { page: 1, text: '8,675.00', kind: 'WORD', bbox: { left: 0.85, top: 0.4, width: 0.07, height: 0.014 } }
  ]);

  assert.deepStrictEqual(
    tokens.map((t) => t.text),
    [
      '22026095',
      'Erasmus Student Network AISBL',
      'BE.0876.728.263',
      'ESN membership card',
      '8,675.00'
    ]
  );

  // Verify highlighting for invoiceNumber, ksefNumber, and partyName
  assert.strictEqual(isOcrTokenRelevantForFieldKind('WH/1529959/2026', 'invoiceNumber'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('23/2026', 'invoiceNumber'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('22026095', 'invoiceNumber'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('08/07/2026', 'invoiceNumber'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('20,07 PLN', 'invoiceNumber'), false);
  assert.strictEqual(
    isOcrTokenRelevantForFieldKind('5262544258-20261201-8C1089400001-67', 'ksefNumber'),
    true
  );
  assert.strictEqual(isOcrTokenRelevantForFieldKind('WH/1529959/2026', 'ksefNumber'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('PKP Intercity S.A.', 'partyName'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('ZWIĄZEK STOWARZYSZEŃ ESN POLSKA', 'partyName'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('Politechnika Białostocka', 'partyName'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('Erasmus Student Network AISBL', 'partyName'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('Al. Reymonta 12A', 'partyName'), false);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('Polska', 'partyName'), false);
});

test('extractDocumentDraftFromOcrTokens parses Polish COST invoice with KSeF ID, dates, NIP, and totals', () => {
  const res = extractDocumentDraftFromOcrTokens(
    [
      { page: 1, text: 'Faktura VAT nr WH/1529959/2026', kind: 'WORD', bbox: { left: 0.1, top: 0.05, width: 0.3, height: 0.02 } },
      { page: 1, text: 'Nr KSeF: 5262544258-20261201-8C1089400001-67', kind: 'WORD', bbox: { left: 0.1, top: 0.08, width: 0.45, height: 0.015 } },
      { page: 1, text: 'Data wystawienia: 2026-03-14', kind: 'WORD', bbox: { left: 0.6, top: 0.05, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Termin płatności: 2026-03-28', kind: 'WORD', bbox: { left: 0.6, top: 0.08, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Sprzedawca:', kind: 'WORD', bbox: { left: 0.1, top: 0.14, width: 0.12, height: 0.015 } },
      { page: 1, text: 'PKP Intercity S.A.', kind: 'WORD', bbox: { left: 0.1, top: 0.16, width: 0.2, height: 0.015 } },
      { page: 1, text: 'NIP: 526-254-42-58', kind: 'WORD', bbox: { left: 0.1, top: 0.18, width: 0.18, height: 0.015 } },
      { page: 1, text: 'Nabywca:', kind: 'WORD', bbox: { left: 0.55, top: 0.14, width: 0.12, height: 0.015 } },
      { page: 1, text: 'ESN Poland', kind: 'WORD', bbox: { left: 0.55, top: 0.16, width: 0.16, height: 0.015 } },
      { page: 1, text: 'NIP: 525-248-11-99', kind: 'WORD', bbox: { left: 0.55, top: 0.18, width: 0.18, height: 0.015 } },
      { page: 1, text: 'Wartość netto: 400,00 PLN', kind: 'WORD', bbox: { left: 0.55, top: 0.72, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Kwota VAT: 92,00 PLN', kind: 'WORD', bbox: { left: 0.55, top: 0.74, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Razem do zapłaty: 492,00 PLN', kind: 'WORD', bbox: { left: 0.55, top: 0.78, width: 0.3, height: 0.018 } }
    ],
    { ownNips: ['5252481199'], fallbackYear: 2025 }
  );

  assert.strictEqual(res.draftFields.documentType, 'COST');
  assert.strictEqual(res.draftFields.invoiceNumber, 'WH/1529959/2026');
  assert.strictEqual(res.draftFields.ksefNumber, '5262544258-20261201-8C1089400001-67');
  assert.strictEqual(res.draftFields.issuedOn, '2026-03-14');
  assert.strictEqual(res.draftFields.paymentDeadline, '2026-03-28');
  assert.strictEqual(res.draftFields.year, 2026);
  assert.strictEqual(res.draftFields.issuedBy, 'PKP Intercity S.A.');
  assert.strictEqual(res.draftFields.issuedByTaxId, '5262544258');
  assert.strictEqual(res.draftFields.issuedToTaxId, '5252481199');
  assert.strictEqual(res.draftFields.currency, 'PLN');
  assert.strictEqual(res.draftFields.netAmount, 400);
  assert.strictEqual(res.draftFields.vatAmount, 92);
  assert.strictEqual(res.draftFields.grossAmount, 492);
  assert.strictEqual(res.warnings.length, 0);
});

test('extractDocumentDraftFromOcrTokens detects foreign EUR invoice and DocumentInboxItem normalizes payload', () => {
  const res = extractDocumentDraftFromOcrTokens(
    [
      { page: 1, text: 'Invoice No: 22026095', kind: 'WORD', bbox: { left: 0.1, top: 0.06, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Issue date: 15.02.2026', kind: 'WORD', bbox: { left: 0.1, top: 0.09, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Seller: Erasmus Student Network AISBL', kind: 'WORD', bbox: { left: 0.1, top: 0.14, width: 0.35, height: 0.015 } },
      { page: 1, text: 'VAT ID: BE.0876.728.263', kind: 'WORD', bbox: { left: 0.1, top: 0.17, width: 0.25, height: 0.015 } },
      { page: 1, text: 'Grand total: EUR 8,675.00', kind: 'WORD', bbox: { left: 0.6, top: 0.8, width: 0.3, height: 0.018 } }
    ],
    { ownNips: ['5252481199'], fallbackYear: 2026 }
  );

  assert.strictEqual(res.draftFields.invoiceNumber, '22026095');
  assert.strictEqual(res.draftFields.issuedOn, '2026-02-15');
  assert.strictEqual(res.draftFields.issuedByTaxId, 'BE0876728263');
  assert.strictEqual(res.draftFields.currency, 'EUR');
  assert.strictEqual(res.draftFields.grossAmount, 8675);
  assert.ok(res.warnings.includes('FOREIGN_CURRENCY'));

  const inbox = new DocumentInboxItem({
    id: 'inbox_1',
    status: 'READY',
    attachment: {
      fileId: 'f1',
      fileName: 'aisbl.pdf',
      s3Key: 'documents/dev/aisbl.pdf',
      ocrS3Key: 'ocr-cache/documents/dev/aisbl.pdf.ocr.json'
    },
    draftFields: res.draftFields,
    fieldConfidence: res.fieldConfidence
  });
  assert.strictEqual(inbox.status, 'READY');
  assert.strictEqual(inbox.attachment.ocrS3Key, 'ocr-cache/documents/dev/aisbl.pdf.ocr.json');
  assert.strictEqual(inbox.draftFields.grossAmount, 8675);
});

test('extractDocumentDraftFromOcrTokens extracts Nota Ksiegowa with headerless two-column parties, dates, zero VAT, and REVENUE vs COST polarity', () => {
  const notaTokens = [
    // Right logo near top
    { page: 1, text: 'Erasmus Student Network', kind: 'WORD' as const, bbox: { left: 0.72, top: 0.08, width: 0.18, height: 0.012 } },
    { page: 1, text: 'Poland', kind: 'WORD' as const, bbox: { left: 0.85, top: 0.095, width: 0.05, height: 0.01 } },
    // Left column: issuer (ESN Polska)
    { page: 1, text: 'Związek stowarzyszeń ESN Polska', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.14, width: 0.3, height: 0.015 } },
    { page: 1, text: 'Al. Reymonta 12A', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.165, width: 0.15, height: 0.013 } },
    { page: 1, text: '01-842 Warszawa', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.19, width: 0.15, height: 0.013 } },
    { page: 1, text: 'NIP: 1182229216', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.215, width: 0.15, height: 0.013 } },
    // Right column: buyer (ESN PB Bialystok) without "ul." prefix before street
    { page: 1, text: 'STOWARZYSZENIE ESN PB BIAŁYSTOK', kind: 'WORD' as const, bbox: { left: 0.54, top: 0.14, width: 0.35, height: 0.014 } },
    { page: 1, text: 'Zwierzyniecka 12 / 9, 15-333 Białystok', kind: 'WORD' as const, bbox: { left: 0.58, top: 0.165, width: 0.28, height: 0.013 } },
    { page: 1, text: 'NIP: 5423418040', kind: 'WORD' as const, bbox: { left: 0.76, top: 0.19, width: 0.14, height: 0.013 } },
    // Centered document header
    { page: 1, text: 'NOTA KSIĘGOWA', kind: 'WORD' as const, bbox: { left: 0.4, top: 0.28, width: 0.2, height: 0.018 } },
    { page: 1, text: 'NR 28/2026', kind: 'WORD' as const, bbox: { left: 0.43, top: 0.315, width: 0.14, height: 0.016 } },
    { page: 1, text: 'z dnia 20.11.2026', kind: 'WORD' as const, bbox: { left: 0.42, top: 0.35, width: 0.16, height: 0.014 } },
    // Body
    { page: 1, text: 'Dotyczy: Opłacenie naliczonej składki członkowskiej ESN PB', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.44, width: 0.55, height: 0.014 } },
    { page: 1, text: 'Termin płatności: 11.12.2026', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.48, width: 0.25, height: 0.014 } },
    { page: 1, text: 'Razem: 500,00 PLN', kind: 'WORD' as const, bbox: { left: 0.68, top: 0.6, width: 0.2, height: 0.015 } }
  ];

  // 1. Issuer perspective (ESN Polska NIP) -> REVENUE
  const asRevenue = extractDocumentDraftFromOcrTokens(notaTokens, { ownNips: ['1182229216'], fallbackYear: 2025 });
  assert.strictEqual(asRevenue.draftFields.documentType, 'REVENUE');
  assert.strictEqual(asRevenue.draftFields.invoiceNumber, 'Nota księgowa 28/2026');
  assert.strictEqual(asRevenue.draftFields.issuedBy, 'Związek stowarzyszeń ESN Polska');
  assert.strictEqual(asRevenue.draftFields.issuedByTaxId, '1182229216');
  assert.strictEqual(asRevenue.draftFields.issuedTo, 'STOWARZYSZENIE ESN PB BIAŁYSTOK');
  assert.strictEqual(asRevenue.draftFields.issuedToTaxId, '5423418040');
  assert.strictEqual(asRevenue.draftFields.issuedOn, '2026-11-20');
  assert.strictEqual(asRevenue.draftFields.saleDate, '2026-11-20');
  assert.strictEqual(asRevenue.draftFields.paymentDeadline, '2026-12-11');
  assert.strictEqual(asRevenue.draftFields.year, 2026);
  assert.strictEqual(asRevenue.draftFields.currency, 'PLN');
  assert.strictEqual(asRevenue.draftFields.grossAmount, 500);
  assert.strictEqual(asRevenue.draftFields.vatAmount, 0);
  assert.strictEqual(asRevenue.draftFields.netAmount, 500);
  assert.strictEqual(asRevenue.draftFields.notes, 'Opłacenie naliczonej składki członkowskiej ESN PB');
  assert.strictEqual(asRevenue.warnings.length, 0);

  // 2. Recipient perspective (ESN PB NIP) -> COST, keeping exact seller/buyer orientation
  const asCost = extractDocumentDraftFromOcrTokens(notaTokens, { ownNips: ['5423418040'], fallbackYear: 2025 });
  assert.strictEqual(asCost.draftFields.documentType, 'COST');
  assert.strictEqual(asCost.draftFields.invoiceNumber, 'Nota księgowa 28/2026');
  assert.strictEqual(asCost.draftFields.issuedBy, 'Związek stowarzyszeń ESN Polska');
  assert.strictEqual(asCost.draftFields.issuedByTaxId, '1182229216');
  assert.strictEqual(asCost.draftFields.issuedTo, 'STOWARZYSZENIE ESN PB BIAŁYSTOK');
  assert.strictEqual(asCost.draftFields.issuedToTaxId, '5423418040');
});

test('cleanupUnreferencedAttachmentsFromS3 deletes unreferenced files and OCR cache while keeping referenced or fail-safe files', async () => {
  const s3KeyUnref = 'documents/dev/orphan_1.pdf';
  const s3KeyRefDoc = 'documents/dev/shared_doc.pdf';
  const s3KeyRefReq = 'documents/dev/shared_req.pdf';
  const s3KeyRefClosed = 'documents/dev/closed_year.pdf';
  const publicKey = 'public-documents/dev/statute.pdf';

  const makeHarness = (overrides?: Partial<Record<string, any[] | Error>>) => {
    const deleted: string[] = [];
    const tableData: Record<string, any[] | Error> = {
      docs: [
        { id: 'doc_deleted', attachments: [{ s3Key: s3KeyUnref }] },
        { id: 'doc_other', attachments: [{ s3Key: s3KeyRefDoc }] }
      ],
      inbox: [],
      reqs: [{ requestId: 'req_1', documents: [{ attachment: { s3Key: s3KeyRefReq } }] }],
      subledgers: [],
      fiscal: [],
      ...overrides
    };

    return {
      deleted,
      ddb: {
        get: async () => null,
        scan: async ({ TableName }: { TableName: string }) => {
          const entry = tableData[TableName];
          if (entry instanceof Error) throw entry;
          return entry || [];
        }
      },
      s3: {
        deleteObject: async ({ key }: { bucket: string; key: string }) => {
          deleted.push(key);
        }
      },
      tables: {
        documents: 'docs',
        documentInbox: 'inbox',
        requests: 'reqs',
        subledgers: 'subledgers',
        fiscalReports: 'fiscal'
      }
    };
  };

  // 1. Deletes orphan PDF + OCR cache, skips doc/request/closedYear references and unmanaged prefix
  const h1 = makeHarness();
  const configs = new Configurations({
    financesConfig: {
      closedYears: {
        '2025': {
          year: 2025,
          isClosed: true,
          financialStatementAttachments: [{ s3Key: s3KeyRefClosed }]
        }
      }
    }
  });

  const removed1 = await cleanupUnreferencedAttachmentsFromS3({
    ddb: h1.ddb,
    s3: h1.s3,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: h1.tables,
    configurations: configs,
    excludeDocumentId: 'doc_deleted',
    attachments: [
      { s3Key: s3KeyUnref, ocrS3Key: buildOcrCacheKey(s3KeyUnref) },
      { s3Key: s3KeyRefDoc },
      { s3Key: s3KeyRefReq },
      { s3Key: s3KeyRefClosed },
      { s3Key: publicKey }
    ]
  });

  assert.deepStrictEqual(removed1.sort(), [buildOcrCacheKey(s3KeyUnref), s3KeyUnref].sort());
  assert.deepStrictEqual(h1.deleted.sort(), [buildOcrCacheKey(s3KeyUnref), s3KeyUnref].sort());

  // 2. Fail-safe: if any reference table scan fails, nothing is deleted
  const h2 = makeHarness({ reqs: new Error('DDB transient error') });
  const removed2 = await cleanupUnreferencedAttachmentsFromS3({
    ddb: h2.ddb,
    s3: h2.s3,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: h2.tables,
    configurations: configs,
    excludeDocumentId: 'doc_deleted',
    attachments: [{ s3Key: s3KeyUnref }]
  });

  assert.deepStrictEqual(removed2, []);
  assert.deepStrictEqual(h2.deleted, []);
});

test('cleanupRemovedAttachmentsFromS3 removes replaced/removed files from delegations, reconciliation statements, and fiscal reports only when unreferenced', async () => {
  const delFormOld = 'documents/dev/del_form_old.pdf';
  const delFormNew = 'documents/dev/del_form_new.pdf';
  const delTicketKept = 'documents/dev/del_ticket_kept.pdf';
  const delTicketRemoved = 'documents/dev/del_ticket_removed.pdf';
  const stmtOld = 'documents/dev/bank_jan_old.pdf';
  const stmtKept = 'documents/dev/bank_feb_kept.pdf';
  const fiscOld = 'documents/dev/fiscal_old.pdf';
  const fiscShared = 'documents/dev/fiscal_shared.pdf';

  const makeMock = () => {
    const deleted: string[] = [];
    return {
      deleted,
      ddb: {
        get: async () => null,
        scan: async ({ TableName }: { TableName: string }) => {
          if (TableName === 'docs') {
            return [{ id: 'doc_1', attachments: [{ s3Key: fiscShared }] }];
          }
          return [];
        }
      },
      s3: {
        deleteObject: async ({ key }: { bucket: string; key: string }) => {
          deleted.push(key);
        }
      },
      tables: {
        documents: 'docs',
        documentInbox: 'inbox',
        requests: 'reqs',
        subledgers: 'subledgers',
        fiscalReports: 'fiscal'
      }
    };
  };

  // 1. Delegation edit: replaced form + removed ticket deleted, kept ticket & new form untouched
  const m1 = makeMock();
  const res1 = await cleanupRemovedAttachmentsFromS3({
    ddb: m1.ddb,
    s3: m1.s3,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: m1.tables,
    excludeSubledgerId: 'sub_del_1',
    prevRecord: {
      id: 'sub_del_1',
      subledgerType: 'delegations',
      delegationFormAttachment: { s3Key: delFormOld },
      ticketAttachments: [{ s3Key: delTicketKept }, { s3Key: delTicketRemoved }]
    },
    nextRecord: {
      id: 'sub_del_1',
      subledgerType: 'delegations',
      delegationFormAttachment: { s3Key: delFormNew },
      ticketAttachments: [{ s3Key: delTicketKept }]
    }
  });
  assert.deepStrictEqual(
    res1.sort(),
    [buildOcrCacheKey(delFormOld), buildOcrCacheKey(delTicketRemoved), delFormOld, delTicketRemoved].sort()
  );

  // 2. Reconciliation monthly bank statement removal: removes deleted month statement, keeps remaining month
  const m2 = makeMock();
  const res2 = await cleanupRemovedAttachmentsFromS3({
    ddb: m2.ddb,
    s3: m2.s3,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: m2.tables,
    excludeSubledgerId: 'reconciliation_2026',
    prevRecord: {
      id: 'reconciliation_2026',
      subledgerType: 'reconciliation',
      months: [
        { month: 1, plnStatementAttachment: { s3Key: stmtOld } },
        { month: 2, eurStatementAttachment: { s3Key: stmtKept } }
      ]
    },
    nextRecord: {
      id: 'reconciliation_2026',
      subledgerType: 'reconciliation',
      months: [{ month: 1 }, { month: 2, eurStatementAttachment: { s3Key: stmtKept } }]
    }
  });
  assert.deepStrictEqual(res2.sort(), [buildOcrCacheKey(stmtOld), stmtOld].sort());

  // 3. Fiscal report deletion: deletes unreferenced attachment, preserves file referenced in accounting_documents
  const m3 = makeMock();
  const res3 = await cleanupRemovedAttachmentsFromS3({
    ddb: m3.ddb,
    s3: m3.s3,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: m3.tables,
    excludeFiscalReportId: 'fisc_2026_1',
    prevRecord: {
      id: 'fisc_2026_1',
      reportAttachment: { s3Key: fiscShared }
    },
    nextRecord: null
  });
  assert.deepStrictEqual(res3, []);

  const m4 = makeMock();
  const res4 = await cleanupRemovedAttachmentsFromS3({
    ddb: m4.ddb,
    s3: m4.s3,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: m4.tables,
    excludeFiscalReportId: 'fisc_2026_2',
    prevRecord: {
      id: 'fisc_2026_2',
      reportAttachment: { s3Key: fiscOld }
    },
    nextRecord: null
  });
  assert.deepStrictEqual(res4.sort(), [buildOcrCacheKey(fiscOld), fiscOld].sort());
});

test('cleanupOrphanedStageObjectsFromS3 deletes unreferenced S3 objects older than 24h and skips recent or referenced objects', async () => {
  const now = new Date('2026-12-06T03:00:00Z');
  const oldDate = new Date('2026-12-04T00:00:00Z');
  const recentDate = new Date('2026-12-06T01:00:00Z');

  const oldOrphanKey = 'documents/dev/abandoned_old.pdf';
  const oldOrphanOcrKey = buildOcrCacheKey(oldOrphanKey);
  const recentOrphanKey = 'documents/dev/in_progress_form.pdf';
  const activeDocKey = 'documents/dev/active_invoice.pdf';
  const activeDocOcrKey = buildOcrCacheKey(activeDocKey);
  const ksefXmlKey = 'documents/dev/ksef/2026/1111111111-20261201-AAA-01.xml';
  const legacyConfigRulesKey = 'documents/dev/Regulamin_2025.pdf';

  const s3Deleted: string[] = [];
  const fakeS3Client = {
    send: async (cmd: any) => {
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix || '';
        if (prefix === 'documents/dev/') {
          return {
            IsTruncated: false,
            Contents: [
              { Key: oldOrphanKey, LastModified: oldDate },
              { Key: recentOrphanKey, LastModified: recentDate },
              { Key: activeDocKey, LastModified: oldDate },
              { Key: ksefXmlKey, LastModified: oldDate },
              { Key: legacyConfigRulesKey, LastModified: oldDate }
            ]
          };
        }
        if (prefix === 'ocr-cache/documents/dev/') {
          return {
            IsTruncated: false,
            Contents: [
              { Key: oldOrphanOcrKey, LastModified: oldDate },
              { Key: activeDocOcrKey, LastModified: oldDate }
            ]
          };
        }
        return { IsTruncated: false, Contents: [] };
      }
      if (cmd instanceof DeleteObjectCommand) {
        s3Deleted.push(cmd.input.Key || '');
        return {};
      }
      throw new Error('Unexpected S3 command');
    }
  } as any;

  const res = await cleanupOrphanedStageObjectsFromS3({
    ddb: {
      get: async ({ TableName }: { TableName: string }) =>
        TableName === 'cfgs'
          ? {
              PK: 'CONFIGURATION',
              rulesFileURL: {
                pl: `https://media.finances.esn-poland.link/${legacyConfigRulesKey}`,
                en: 'https://media.finances.esn-poland.link/public-documents/dev/rules_en.pdf'
              }
            }
          : null,
      scan: async ({ TableName }: { TableName: string }) =>
        TableName === 'docs' ? [{ id: 'doc_1', ksefXmlS3Key: ksefXmlKey, attachments: [{ s3Key: activeDocKey }] }] : []
    },
    s3Client: fakeS3Client,
    bucket: 'esn-poland-finances-media',
    stage: 'dev',
    tables: {
      configurations: 'cfgs',
      documents: 'docs',
      documentInbox: 'inbox',
      requests: 'reqs',
      subledgers: 'subs',
      fiscalReports: 'fiscal'
    },
    minAgeHours: 24,
    now
  });

  assert.strictEqual(res.scannedCount, 7);
  assert.strictEqual(res.skippedTooNewCount, 1);
  assert.deepStrictEqual(res.deletedKeys.sort(), [oldOrphanKey, oldOrphanOcrKey].sort());
  assert.deepStrictEqual(s3Deleted.sort(), [oldOrphanKey, oldOrphanOcrKey].sort());
});

test('Subiekt 123 invoice format: splits Lp ordinal from item name and extracts VAT amount, payment deadline, and notes', () => {
  const subiektWordTokens = [
    // Metadata table (top right)
    { page: 1, text: 'Miejsce', kind: 'WORD' as const, bbox: { left: 0.56, top: 0.04, width: 0.05, height: 0.011 } },
    { page: 1, text: 'wystawienia', kind: 'WORD' as const, bbox: { left: 0.615, top: 0.04, width: 0.075, height: 0.011 } },
    { page: 1, text: 'Warszawa', kind: 'WORD' as const, bbox: { left: 0.81, top: 0.04, width: 0.06, height: 0.011 } },
    { page: 1, text: 'Data', kind: 'WORD' as const, bbox: { left: 0.57, top: 0.06, width: 0.03, height: 0.011 } },
    { page: 1, text: 'sprzedaży', kind: 'WORD' as const, bbox: { left: 0.605, top: 0.06, width: 0.065, height: 0.011 } },
    { page: 1, text: '22-01-2026', kind: 'WORD' as const, bbox: { left: 0.805, top: 0.06, width: 0.07, height: 0.011 } },
    { page: 1, text: 'Data', kind: 'WORD' as const, bbox: { left: 0.565, top: 0.08, width: 0.03, height: 0.011 } },
    { page: 1, text: 'wystawienia', kind: 'WORD' as const, bbox: { left: 0.6, top: 0.08, width: 0.075, height: 0.011 } },
    { page: 1, text: '22-01-2026', kind: 'WORD' as const, bbox: { left: 0.805, top: 0.08, width: 0.07, height: 0.011 } },
    // Seller & Buyer
    { page: 1, text: 'Sprzedawca', kind: 'WORD' as const, bbox: { left: 0.24, top: 0.11, width: 0.07, height: 0.011 } },
    { page: 1, text: 'ZWIĄZEK', kind: 'WORD' as const, bbox: { left: 0.05, top: 0.132, width: 0.055, height: 0.011 } },
    { page: 1, text: 'STOWARZYSZEŃ', kind: 'WORD' as const, bbox: { left: 0.11, top: 0.132, width: 0.095, height: 0.011 } },
    { page: 1, text: 'ESN', kind: 'WORD' as const, bbox: { left: 0.21, top: 0.132, width: 0.025, height: 0.011 } },
    { page: 1, text: 'POLSKA', kind: 'WORD' as const, bbox: { left: 0.24, top: 0.132, width: 0.045, height: 0.011 } },
    { page: 1, text: 'Aleja', kind: 'WORD' as const, bbox: { left: 0.05, top: 0.146, width: 0.03, height: 0.011 } },
    { page: 1, text: 'Władysława', kind: 'WORD' as const, bbox: { left: 0.085, top: 0.146, width: 0.065, height: 0.011 } },
    { page: 1, text: 'Reymonta', kind: 'WORD' as const, bbox: { left: 0.155, top: 0.146, width: 0.055, height: 0.011 } },
    { page: 1, text: '12A,', kind: 'WORD' as const, bbox: { left: 0.215, top: 0.146, width: 0.025, height: 0.011 } },
    { page: 1, text: '01-842', kind: 'WORD' as const, bbox: { left: 0.245, top: 0.146, width: 0.04, height: 0.011 } },
    { page: 1, text: 'Warszawa', kind: 'WORD' as const, bbox: { left: 0.29, top: 0.146, width: 0.055, height: 0.011 } },
    { page: 1, text: 'NIP:', kind: 'WORD' as const, bbox: { left: 0.05, top: 0.16, width: 0.025, height: 0.011 } },
    { page: 1, text: '1182229216', kind: 'WORD' as const, bbox: { left: 0.08, top: 0.16, width: 0.07, height: 0.011 } },

    { page: 1, text: 'Nabywca', kind: 'WORD' as const, bbox: { left: 0.7, top: 0.11, width: 0.055, height: 0.011 } },
    { page: 1, text: 'STOWARZYSZENIE', kind: 'WORD' as const, bbox: { left: 0.51, top: 0.132, width: 0.11, height: 0.011 } },
    { page: 1, text: 'ESN', kind: 'WORD' as const, bbox: { left: 0.625, top: 0.132, width: 0.025, height: 0.011 } },
    { page: 1, text: 'PW', kind: 'WORD' as const, bbox: { left: 0.655, top: 0.132, width: 0.02, height: 0.011 } },
    { page: 1, text: 'WARSZAWA', kind: 'WORD' as const, bbox: { left: 0.68, top: 0.132, width: 0.075, height: 0.011 } },
    { page: 1, text: 'ul.', kind: 'WORD' as const, bbox: { left: 0.51, top: 0.146, width: 0.015, height: 0.011 } },
    { page: 1, text: 'Ludwika', kind: 'WORD' as const, bbox: { left: 0.53, top: 0.146, width: 0.045, height: 0.011 } },
    { page: 1, text: 'Waryńskiego', kind: 'WORD' as const, bbox: { left: 0.58, top: 0.146, width: 0.07, height: 0.011 } },
    { page: 1, text: 'NIP:', kind: 'WORD' as const, bbox: { left: 0.51, top: 0.16, width: 0.025, height: 0.011 } },
    { page: 1, text: '7010913289', kind: 'WORD' as const, bbox: { left: 0.54, top: 0.16, width: 0.07, height: 0.011 } },

    // Title
    { page: 1, text: 'Faktura', kind: 'WORD' as const, bbox: { left: 0.39, top: 0.2, width: 0.09, height: 0.02 } },
    { page: 1, text: 'FS', kind: 'WORD' as const, bbox: { left: 0.485, top: 0.2, width: 0.03, height: 0.02 } },
    { page: 1, text: '4/2026', kind: 'WORD' as const, bbox: { left: 0.52, top: 0.2, width: 0.09, height: 0.02 } },

    // Line-item table header
    { page: 1, text: 'Lp.', kind: 'WORD' as const, bbox: { left: 0.06, top: 0.245, width: 0.02, height: 0.011 } },
    { page: 1, text: 'Nazwa', kind: 'WORD' as const, bbox: { left: 0.19, top: 0.245, width: 0.04, height: 0.011 } },
    { page: 1, text: 'Ilość', kind: 'WORD' as const, bbox: { left: 0.36, top: 0.245, width: 0.03, height: 0.011 } },
    { page: 1, text: 'Wartość', kind: 'WORD' as const, bbox: { left: 0.67, top: 0.245, width: 0.05, height: 0.011 } },
    { page: 1, text: 'VAT', kind: 'WORD' as const, bbox: { left: 0.725, top: 0.245, width: 0.025, height: 0.011 } },

    // Line-item row with narrow gap (0.013) between Lp. "1" and "Karty"
    { page: 1, text: '1', kind: 'WORD' as const, bbox: { left: 0.064, top: 0.266, width: 0.008, height: 0.011 } },
    { page: 1, text: 'Karty', kind: 'WORD' as const, bbox: { left: 0.085, top: 0.266, width: 0.035, height: 0.011 } },
    { page: 1, text: 'członkowskie', kind: 'WORD' as const, bbox: { left: 0.124, top: 0.266, width: 0.075, height: 0.011 } },
    { page: 1, text: '90', kind: 'WORD' as const, bbox: { left: 0.365, top: 0.266, width: 0.015, height: 0.011 } },
    { page: 1, text: 'szt', kind: 'WORD' as const, bbox: { left: 0.384, top: 0.266, width: 0.018, height: 0.011 } },
    { page: 1, text: '23%', kind: 'WORD' as const, bbox: { left: 0.615, top: 0.266, width: 0.025, height: 0.011 } },
    { page: 1, text: '947,56', kind: 'WORD' as const, bbox: { left: 0.695, top: 0.266, width: 0.04, height: 0.011 } },
    { page: 1, text: '217,94', kind: 'WORD' as const, bbox: { left: 0.785, top: 0.266, width: 0.04, height: 0.011 } },
    { page: 1, text: '1', kind: 'WORD' as const, bbox: { left: 0.895, top: 0.266, width: 0.008, height: 0.011 } },
    { page: 1, text: '165,50', kind: 'WORD' as const, bbox: { left: 0.907, top: 0.266, width: 0.04, height: 0.011 } },

    // Tabela VAT - PLN
    { page: 1, text: 'Tabela', kind: 'WORD' as const, bbox: { left: 0.31, top: 0.292, width: 0.04, height: 0.011 } },
    { page: 1, text: 'VAT', kind: 'WORD' as const, bbox: { left: 0.354, top: 0.292, width: 0.022, height: 0.011 } },
    { page: 1, text: '-', kind: 'WORD' as const, bbox: { left: 0.379, top: 0.292, width: 0.006, height: 0.011 } },
    { page: 1, text: 'PLN', kind: 'WORD' as const, bbox: { left: 0.388, top: 0.292, width: 0.025, height: 0.011 } },

    { page: 1, text: 'Nazwa', kind: 'WORD' as const, bbox: { left: 0.375, top: 0.308, width: 0.04, height: 0.011 } },
    { page: 1, text: 'stawki', kind: 'WORD' as const, bbox: { left: 0.419, top: 0.308, width: 0.038, height: 0.011 } },
    { page: 1, text: 'VAT', kind: 'WORD' as const, bbox: { left: 0.461, top: 0.308, width: 0.024, height: 0.011 } },
    { page: 1, text: 'Wartość', kind: 'WORD' as const, bbox: { left: 0.575, top: 0.308, width: 0.045, height: 0.011 } },
    { page: 1, text: 'netto', kind: 'WORD' as const, bbox: { left: 0.624, top: 0.308, width: 0.032, height: 0.011 } },
    { page: 1, text: 'Kwota', kind: 'WORD' as const, bbox: { left: 0.72, top: 0.308, width: 0.035, height: 0.011 } },
    { page: 1, text: 'VAT', kind: 'WORD' as const, bbox: { left: 0.759, top: 0.308, width: 0.024, height: 0.011 } },
    { page: 1, text: 'Wartość', kind: 'WORD' as const, bbox: { left: 0.84, top: 0.308, width: 0.045, height: 0.011 } },
    { page: 1, text: 'brutto', kind: 'WORD' as const, bbox: { left: 0.889, top: 0.308, width: 0.035, height: 0.011 } },

    { page: 1, text: '23%', kind: 'WORD' as const, bbox: { left: 0.315, top: 0.323, width: 0.025, height: 0.011 } },
    { page: 1, text: '947,56', kind: 'WORD' as const, bbox: { left: 0.635, top: 0.323, width: 0.04, height: 0.011 } },
    { page: 1, text: '217,94', kind: 'WORD' as const, bbox: { left: 0.77, top: 0.323, width: 0.04, height: 0.011 } },
    { page: 1, text: '1', kind: 'WORD' as const, bbox: { left: 0.895, top: 0.323, width: 0.008, height: 0.011 } },
    { page: 1, text: '165,50', kind: 'WORD' as const, bbox: { left: 0.907, top: 0.323, width: 0.04, height: 0.011 } },

    { page: 1, text: 'Razem', kind: 'WORD' as const, bbox: { left: 0.505, top: 0.338, width: 0.04, height: 0.011 } },
    { page: 1, text: '947,56', kind: 'WORD' as const, bbox: { left: 0.635, top: 0.338, width: 0.04, height: 0.011 } },
    { page: 1, text: '217,94', kind: 'WORD' as const, bbox: { left: 0.77, top: 0.338, width: 0.04, height: 0.011 } },
    { page: 1, text: '1', kind: 'WORD' as const, bbox: { left: 0.895, top: 0.338, width: 0.008, height: 0.011 } },
    { page: 1, text: '165,50', kind: 'WORD' as const, bbox: { left: 0.907, top: 0.338, width: 0.04, height: 0.011 } },

    // Razem do zapłaty & Przelew / do dnia
    { page: 1, text: 'Razem', kind: 'WORD' as const, bbox: { left: 0.355, top: 0.368, width: 0.045, height: 0.012 } },
    { page: 1, text: 'do', kind: 'WORD' as const, bbox: { left: 0.405, top: 0.368, width: 0.018, height: 0.012 } },
    { page: 1, text: 'zapłaty', kind: 'WORD' as const, bbox: { left: 0.427, top: 0.368, width: 0.05, height: 0.012 } },
    { page: 1, text: '1', kind: 'WORD' as const, bbox: { left: 0.86, top: 0.368, width: 0.008, height: 0.012 } },
    { page: 1, text: '165,50', kind: 'WORD' as const, bbox: { left: 0.872, top: 0.368, width: 0.045, height: 0.012 } },
    { page: 1, text: 'PLN', kind: 'WORD' as const, bbox: { left: 0.922, top: 0.368, width: 0.028, height: 0.012 } },

    { page: 1, text: 'Przelew', kind: 'WORD' as const, bbox: { left: 0.365, top: 0.4, width: 0.045, height: 0.011 } },
    { page: 1, text: 'do', kind: 'WORD' as const, bbox: { left: 0.53, top: 0.4, width: 0.015, height: 0.011 } },
    { page: 1, text: 'dnia', kind: 'WORD' as const, bbox: { left: 0.549, top: 0.4, width: 0.025, height: 0.011 } },
    { page: 1, text: '12-02-2026', kind: 'WORD' as const, bbox: { left: 0.578, top: 0.4, width: 0.065, height: 0.011 } },

    // Software footer
    { page: 1, text: 'Subiekt', kind: 'WORD' as const, bbox: { left: 0.05, top: 0.97, width: 0.045, height: 0.011 } },
    { page: 1, text: '123,', kind: 'WORD' as const, bbox: { left: 0.098, top: 0.97, width: 0.025, height: 0.011 } },
    { page: 1, text: 'InsERT', kind: 'WORD' as const, bbox: { left: 0.128, top: 0.97, width: 0.04, height: 0.011 } },
    { page: 1, text: 'S.A.', kind: 'WORD' as const, bbox: { left: 0.172, top: 0.97, width: 0.022, height: 0.011 } },
    { page: 1, text: 'Wrocław', kind: 'WORD' as const, bbox: { left: 0.198, top: 0.97, width: 0.05, height: 0.011 } }
  ];

  // Context-aware UI tokens must separate "1" from "Karty członkowskie", "90 szt", and strip "Faktura" & "do dnia"
  const contextTokens = buildContextAwareOcrTokens(subiektWordTokens);
  const texts = contextTokens.map((t) => t.text);
  assert.ok(texts.includes('Karty członkowskie'), `Expected "Karty członkowskie" in ${JSON.stringify(texts)}`);
  assert.ok(!texts.includes('1 Karty członkowskie'), 'Must not merge Lp ordinal "1" into item description');
  assert.ok(texts.includes('90 szt'), 'Quantity "90 szt" should stay merged');
  assert.ok(texts.includes('FS 4/2026'), `Expected "FS 4/2026" in ${JSON.stringify(texts)}`);
  assert.ok(texts.includes('12-02-2026'), `Expected stripped date "12-02-2026" in ${JSON.stringify(texts)}`);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('FS 4/2026', 'invoiceNumber'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('Subiekt 123, InsERT S.A. Wrocław', 'partyName'), false);

  // Full document extraction for Buyer (COST) & Seller (REVENUE)
  const costDraft = extractDocumentDraftFromOcrTokens(subiektWordTokens, { ownNips: ['7010913289'], fallbackYear: 2026 });
  assert.strictEqual(costDraft.draftFields.documentType, 'COST');
  assert.strictEqual(costDraft.draftFields.invoiceNumber, 'FS 4/2026');
  assert.strictEqual(costDraft.draftFields.issuedOn, '2026-01-22');
  assert.strictEqual(costDraft.draftFields.saleDate, '2026-01-22');
  assert.strictEqual(costDraft.draftFields.paymentDeadline, '2026-02-12');
  assert.strictEqual(costDraft.draftFields.issuedByTaxId, '1182229216');
  assert.strictEqual(costDraft.draftFields.issuedBy, 'ZWIĄZEK STOWARZYSZEŃ ESN POLSKA');
  assert.strictEqual(costDraft.draftFields.netAmount, 947.56);
  assert.strictEqual(costDraft.draftFields.vatAmount, 217.94);
  assert.strictEqual(costDraft.draftFields.grossAmount, 1165.5);
  assert.strictEqual(costDraft.draftFields.notes, 'Karty członkowskie');
  assert.strictEqual(costDraft.warnings.length, 0);

  const revenueDraft = extractDocumentDraftFromOcrTokens(subiektWordTokens, { ownNips: ['1182229216'], fallbackYear: 2026 });
  assert.strictEqual(revenueDraft.draftFields.documentType, 'REVENUE');
  assert.strictEqual(revenueDraft.draftFields.issuedToTaxId, '7010913289');
  assert.strictEqual(revenueDraft.draftFields.issuedTo, 'STOWARZYSZENIE ESN PW WARSZAWA');
  assert.strictEqual(revenueDraft.draftFields.vatAmount, 217.94);
  assert.strictEqual(revenueDraft.draftFields.paymentDeadline, '2026-02-12');
});

test('Subiekt 123 EUR reverse-charge invoice skips PLN VAT summary conversion table and falls back to Nabywca name', () => {
  const eurTokens = [
    { page: 1, text: 'Data wystawienia', kind: 'WORD' as const, bbox: { left: 0.56, top: 0.08, width: 0.1, height: 0.01 } },
    { page: 1, text: '22-01-2026', kind: 'WORD' as const, bbox: { left: 0.8, top: 0.08, width: 0.07, height: 0.01 } },
    { page: 1, text: 'Sprzedawca', kind: 'WORD' as const, bbox: { left: 0.24, top: 0.11, width: 0.07, height: 0.01 } },
    { page: 1, text: 'ZWIĄZEK STOWARZYSZEŃ ESN POLSKA', kind: 'WORD' as const, bbox: { left: 0.05, top: 0.13, width: 0.25, height: 0.01 } },
    { page: 1, text: 'VATIN: PL1182229216', kind: 'WORD' as const, bbox: { left: 0.05, top: 0.16, width: 0.15, height: 0.01 } },
    { page: 1, text: 'Nabywca', kind: 'WORD' as const, bbox: { left: 0.7, top: 0.11, width: 0.06, height: 0.01 } },
    { page: 1, text: 'Erasmus Student Network Finland', kind: 'WORD' as const, bbox: { left: 0.51, top: 0.13, width: 0.25, height: 0.01 } },
    { page: 1, text: 'Mechelininkatu 10 A 4, 00100 Helsinki', kind: 'WORD' as const, bbox: { left: 0.51, top: 0.15, width: 0.25, height: 0.01 } },
    { page: 1, text: 'Faktura FS 20/2026', kind: 'WORD' as const, bbox: { left: 0.39, top: 0.2, width: 0.22, height: 0.018 } },
    { page: 1, text: 'Nazwa', kind: 'WORD' as const, bbox: { left: 0.18, top: 0.25, width: 0.05, height: 0.01 } },
    { page: 1, text: 'Wartość netto (R)', kind: 'WORD' as const, bbox: { left: 0.65, top: 0.25, width: 0.08, height: 0.01 } },
    { page: 1, text: 'Wartość VAT', kind: 'WORD' as const, bbox: { left: 0.76, top: 0.25, width: 0.06, height: 0.01 } },
    { page: 1, text: 'Wartość brutto (R)', kind: 'WORD' as const, bbox: { left: 0.86, top: 0.25, width: 0.08, height: 0.01 } },
    { page: 1, text: 'Marketing', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.27, width: 0.08, height: 0.01 } },
    { page: 1, text: '14,00', kind: 'WORD' as const, bbox: { left: 0.69, top: 0.27, width: 0.04, height: 0.01 } },
    { page: 1, text: '0,00', kind: 'WORD' as const, bbox: { left: 0.79, top: 0.27, width: 0.04, height: 0.01 } },
    { page: 1, text: '14,00', kind: 'WORD' as const, bbox: { left: 0.89, top: 0.27, width: 0.04, height: 0.01 } },
    { page: 1, text: 'Tabela VAT PLN', kind: 'WORD' as const, bbox: { left: 0.31, top: 0.3, width: 0.12, height: 0.01 } },
    { page: 1, text: 'Wartość netto', kind: 'WORD' as const, bbox: { left: 0.58, top: 0.315, width: 0.08, height: 0.01 } },
    { page: 1, text: 'Kwota VAT', kind: 'WORD' as const, bbox: { left: 0.72, top: 0.315, width: 0.06, height: 0.01 } },
    { page: 1, text: 'Wartość brutto', kind: 'WORD' as const, bbox: { left: 0.84, top: 0.315, width: 0.08, height: 0.01 } },
    { page: 1, text: 'Razem', kind: 'WORD' as const, bbox: { left: 0.5, top: 0.34, width: 0.05, height: 0.01 } },
    { page: 1, text: '59,18', kind: 'WORD' as const, bbox: { left: 0.63, top: 0.34, width: 0.04, height: 0.01 } },
    { page: 1, text: '0,00', kind: 'WORD' as const, bbox: { left: 0.77, top: 0.34, width: 0.04, height: 0.01 } },
    { page: 1, text: '59,18', kind: 'WORD' as const, bbox: { left: 0.89, top: 0.34, width: 0.04, height: 0.01 } },
    { page: 1, text: 'Razem do zapłaty', kind: 'WORD' as const, bbox: { left: 0.35, top: 0.37, width: 0.12, height: 0.01 } },
    { page: 1, text: '14,00 EUR', kind: 'WORD' as const, bbox: { left: 0.85, top: 0.37, width: 0.08, height: 0.01 } },
    { page: 1, text: 'Przelew', kind: 'WORD' as const, bbox: { left: 0.36, top: 0.4, width: 0.05, height: 0.01 } },
    { page: 1, text: 'do dnia 12-02-2026', kind: 'WORD' as const, bbox: { left: 0.53, top: 0.4, width: 0.12, height: 0.01 } }
  ];

  const res = extractDocumentDraftFromOcrTokens(eurTokens, { ownNips: ['1182229216'], fallbackYear: 2026 });
  assert.strictEqual(res.draftFields.currency, 'EUR');
  assert.strictEqual(res.draftFields.grossAmount, 14);
  assert.strictEqual(res.draftFields.netAmount, 14);
  assert.strictEqual(res.draftFields.vatAmount, 0);
  assert.strictEqual(res.draftFields.issuedTo, 'Erasmus Student Network Finland');
  assert.strictEqual(res.draftFields.notes, 'Marketing');
  assert.strictEqual(res.draftFields.paymentDeadline, '2026-02-12');
  assert.deepStrictEqual(res.warnings, ['FOREIGN_CURRENCY']);
});

test('Default document entity protection & Configurations toggle guard OCR own-party overwrites and UI matching', () => {
  const defaultCfg = new Configurations({});
  assert.strictEqual(defaultCfg.financesConfig?.hideAndProtectDefaultDocumentEntity, true);

  const disabledCfg = new Configurations({ financesConfig: { hideAndProtectDefaultDocumentEntity: false } });
  assert.strictEqual(disabledCfg.financesConfig?.hideAndProtectDefaultDocumentEntity, false);

  const fullPolicy = {
    name: 'ZWIĄZEK STOWARZYSZEŃ ESN POLSKA',
    nip: '1182229216',
    hideAndProtect: true
  };
  assert.strictEqual(isDefaultDocumentEntityProtected(fullPolicy), true);
  assert.strictEqual(isDefaultDocumentEntityProtected({ ...fullPolicy, hideAndProtect: false }), false);
  assert.strictEqual(isDefaultDocumentEntityProtected({ name: 'ESN Polska', nip: '', hideAndProtect: true }), false);

  // Case-insensitive name matching & NIP tolerance (including PL prefix / blank own values)
  assert.strictEqual(doesEntityPartyMatchDefault('związek stowarzyszeń esn polska', 'PL 118-222-92-16', fullPolicy), true);
  assert.strictEqual(doesEntityPartyMatchDefault('', '', fullPolicy), true);
  assert.strictEqual(doesEntityPartyMatchDefault('Stowarzyszenie ESN PW', '1182229216', fullPolicy), false);
  assert.strictEqual(doesEntityPartyMatchDefault('Związek Stowarzyszeń ESN Polska', '7010913289', fullPolicy), false);

  const noisyCostTokens = [
    { page: 1, text: 'Faktura nr 1/2026', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.05, width: 0.2, height: 0.015 } },
    { page: 1, text: 'Data wystawienia: 2026-04-12', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.08, width: 0.25, height: 0.015 } },
    { page: 1, text: 'Sprzedawca: Sklep Testowy Sp. z o.o.', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.14, width: 0.35, height: 0.015 } },
    { page: 1, text: 'NIP: 5262544258', kind: 'WORD' as const, bbox: { left: 0.1, top: 0.17, width: 0.2, height: 0.015 } },
    { page: 1, text: 'Nabywca:', kind: 'WORD' as const, bbox: { left: 0.55, top: 0.125, width: 0.12, height: 0.015 } },
    { page: 1, text: 'SUMA PLN', kind: 'WORD' as const, bbox: { left: 0.55, top: 0.145, width: 0.18, height: 0.015 } },
    { page: 1, text: 'NIP: 1182229216', kind: 'WORD' as const, bbox: { left: 0.55, top: 0.17, width: 0.2, height: 0.015 } },
    { page: 1, text: 'Razem do zapłaty: 100,00 PLN', kind: 'WORD' as const, bbox: { left: 0.55, top: 0.5, width: 0.3, height: 0.015 } }
  ];

  // Protected: ignores scanned noise ("Nabywca: SUMA PLN") and uses exact default entity
  const protectedCost = extractDocumentDraftFromOcrTokens(noisyCostTokens, {
    ownNips: ['1182229216'],
    defaultEntity: fullPolicy
  });
  assert.strictEqual(protectedCost.draftFields.documentType, 'COST');
  assert.strictEqual(protectedCost.draftFields.issuedTo, 'ZWIĄZEK STOWARZYSZEŃ ESN POLSKA');
  assert.strictEqual(protectedCost.draftFields.issuedToTaxId, '1182229216');

  // Protection disabled: OCR may write scanned buyer value into issuedTo
  const unprotectedCost = extractDocumentDraftFromOcrTokens(noisyCostTokens, {
    ownNips: ['1182229216'],
    defaultEntity: { ...fullPolicy, hideAndProtect: false }
  });
  assert.strictEqual(unprotectedCost.draftFields.issuedTo, 'SUMA PLN');
});

test('runDocumentAttachmentOcr retries transient Textract throttling errors with backoff', async () => {
  let detectCalls = 0;
  const mockS3 = {
    send: async (cmd: any) => {
      if (cmd instanceof GetObjectCommand) throw new Error('NoSuchKey');
      if (cmd instanceof PutObjectCommand) return {};
      throw new Error('Unexpected S3 cmd');
    }
  } as any;

  const mockTextract = {
    send: async (cmd: any) => {
      assert.ok(cmd instanceof DetectDocumentTextCommand);
      detectCalls++;
      if (detectCalls <= 2) {
        const err: any = new Error('Rate exceeded');
        err.name = 'ThrottlingException';
        throw err;
      }
      return {
        Blocks: [
          {
            BlockType: 'WORD',
            Page: 1,
            Text: 'FV/THROTTLE/1',
            Confidence: 99.0,
            Geometry: { BoundingBox: { Left: 0.1, Top: 0.1, Width: 0.2, Height: 0.02 } }
          }
        ]
      };
    }
  } as any;

  const res = await runDocumentAttachmentOcr({
    bucket: 'test-bucket',
    s3Key: 'documents/dev/throttle.jpg',
    fileName: 'throttle.jpg',
    contentType: 'image/jpeg',
    throttleRetryBaseMs: 1,
    s3Client: mockS3,
    textractClient: mockTextract
  });

  assert.strictEqual(detectCalls, 3);
  assert.strictEqual(res.tokens.length, 1);
  assert.strictEqual(res.tokens[0].text, 'FV/THROTTLE/1');
});

test('extractFiscalReportsFromOcrTokens accurately parses all 4 ESN fiscal monthly reports including degraded thermal OCR and tilted scans', () => {
  assert.strictEqual(parseThermalDecimalAmount('203 25'), 203.25);
  assert.strictEqual(parseThermalDecimalAmount('46 75'), 46.75);
  assert.strictEqual(parseThermalDecimalAmount('29747.97'), 29747.97);
  assert.strictEqual(parseThermalDecimalAmount('1 162,60 PLN'), 1162.6);
  assert.strictEqual(extractFiscalIsoDate('27 03 2026 16 38'), '2026-03-27');
  assert.strictEqual(normalizeFiscalReportNumberKey('0059'), '59');

  const mkRow = (rowIdx: number, leftText: string, rightText?: string, skewTopDelta = 0) => {
    const top = 0.05 + rowIdx * 0.015;
    const arr: any[] = [
      { page: 1, text: leftText, kind: 'LINE' as const, bbox: { left: 0.1, top, width: 0.45, height: 0.01 } }
    ];
    if (rightText !== undefined) {
      arr.push({
        page: 1,
        text: rightText,
        kind: 'LINE' as const,
        bbox: { left: 0.65, top: top + skewTopDelta, width: 0.2, height: 0.01 }
      });
    }
    return arr;
  };

  // Report 1: 04-2026 (0059: 715.00 gross / 133.70 VAT, 0060: 36590.00 gross / 6842.03 VAT)
  const aprTokens = [
    ...mkRow(0, 'RAPORT'),
    ...mkRow(1, 'FISKALNY MIESIĘCZNY'),
    ...mkRow(2, 'Podany za miesiąc:', '04-2026'),
    ...mkRow(3, 'Obejmuje numery:', '59 60'),
    ...mkRow(4, '02-03-2022 14:34', 'STAWKI PTU'),
    ...mkRow(5, 'PTU A', '23.00%'),
    ...mkRow(6, '03-04-2026 19:35', 'Nr raportu: 0059'),
    ...mkRow(7, 'Rozpoczęcie sprzedaży:', '03-04-2026 17:43'),
    ...mkRow(8, 'Zakończenie sprzedaży:', '03-04-2026 17:50'),
    ...mkRow(9, 'Sprzedaż netto w stawce A', '581.30'),
    ...mkRow(10, 'Kwota PTU A', '133.70'),
    ...mkRow(11, 'SUMA PTU', '133.70'),
    ...mkRow(12, 'Sprzedaż brutto:', '715.00'),
    ...mkRow(13, '30-04-2026 22:26', 'Nr raportu: 0060'),
    ...mkRow(14, 'Rozpoczęcie sprzedaży:', '30-04-2026 17:18'),
    ...mkRow(15, 'Sprzedaż netto w stawce A', '29747.97'),
    ...mkRow(16, 'Kwota PTU A', '6842.03'),
    ...mkRow(17, 'SUMA PTU', '6842.03'),
    ...mkRow(18, 'Sprzedaż brutto:', '36590.00'),
    ...mkRow(19, 'PODSUMOWANIE'),
    ...mkRow(20, 'Sprzedaż netto w stawce A', '30329.27'),
    ...mkRow(21, 'SUMA PTU', '6975.73'),
    ...mkRow(22, 'Sprzedaż brutto:', '37305.00'),
    ...mkRow(23, 'ZDARZENIA'),
    ...mkRow(24, 'Waluta PLN'),
    ...mkRow(25, 'Sprzedaż netto w stawce A', '30329.27')
  ];
  const apr = extractFiscalReportsFromOcrTokens(aprTokens, { fallbackYear: 2026 });
  assert.strictEqual(apr.reportKind, 'MONTHLY');
  assert.strictEqual(apr.periodYear, 2026);
  assert.strictEqual(apr.periodMonth, 4);
  assert.strictEqual(apr.dailyEntries.length, 2);
  assert.strictEqual(apr.dailyEntries[0].reportNumber, '0059');
  assert.strictEqual(apr.dailyEntries[0].printDate, '2026-04-03');
  assert.strictEqual(apr.dailyEntries[0].saleDate, '2026-04-03');
  assert.strictEqual(apr.dailyEntries[0].grossAmount, 715);
  assert.strictEqual(apr.dailyEntries[0].vatAmount, 133.7);
  assert.strictEqual(apr.dailyEntries[0].netAmount, 581.3);
  assert.strictEqual(apr.dailyEntries[1].reportNumber, '0060');
  assert.strictEqual(apr.dailyEntries[1].grossAmount, 36590);
  assert.strictEqual(apr.dailyEntries[1].vatAmount, 6842.03);
  assert.strictEqual(apr.summary?.grossAmount, 37305);
  assert.strictEqual(apr.warnings.length, 0);

  // Report 2 & 3 combined challenge: faded 03-2026 (spaces in decimals/dates, prior-year saleDate, *Kwota typo)
  const marTokens = [
    ...mkRow(0, 'RAPORT FISKALNY MIESIĘCZNY'),
    ...mkRow(1, 'Podany za miesiąc:', '03 2026'),
    ...mkRow(2, '27 03 2026 16 38', 'Nr raportu: 0056'),
    ...mkRow(3, 'Rozpoczęcie sprzedaży:', '30 06 2025 19 34'),
    ...mkRow(4, 'Sprzedaż nello w sławce A', '203 25'),
    ...mkRow(5, '*Kwota PIU A', '46 75'),
    ...mkRow(6, 'SUMA PIU', '46 75'),
    ...mkRow(7, 'Sprzedaż brutto:', '250 00'),
    ...mkRow(8, '27 03 2026 23 14', 'Nr raportu: 0057'),
    ...mkRow(9, 'Rozpoczęcie sprzedaży:', '27-03-2026 16 40'),
    ...mkRow(10, 'Sprzedaż netto w stawce A', '650 41'),
    ...mkRow(11, 'SUMA PTU', '149 59'),
    ...mkRow(12, 'Sprzedaż brutto:', '800 00'),
    ...mkRow(13, '31-03-2026 16.01', 'Nr raportu: 0058'),
    ...mkRow(14, 'Rozpoczęcie sprzedaży:', '31-03-2026 14 45'),
    ...mkRow(15, 'Sprzedaż netto w stawce A', '2386.18'),
    ...mkRow(16, 'SUMA PTU', '548.82'),
    ...mkRow(17, 'Sprzedaż brutto:', '2935.00'),
    ...mkRow(18, 'PODSUMOWANIE'),
    ...mkRow(19, 'SUMA PTU', '745.16'),
    ...mkRow(20, 'Sprzedaż brutto:', '3985.00')
  ];
  const mar = extractFiscalReportsFromOcrTokens(marTokens, { fallbackYear: 2026 });
  assert.strictEqual(mar.periodYear, 2026);
  assert.strictEqual(mar.periodMonth, 3);
  assert.strictEqual(mar.dailyEntries.length, 3);
  assert.strictEqual(mar.dailyEntries[0].reportNumber, '0056');
  assert.strictEqual(mar.dailyEntries[0].printDate, '2026-03-27');
  assert.strictEqual(mar.dailyEntries[0].saleDate, '2025-06-30');
  assert.strictEqual(mar.dailyEntries[0].grossAmount, 250);
  assert.strictEqual(mar.dailyEntries[0].vatAmount, 46.75);
  assert.strictEqual(mar.dailyEntries[0].netAmount, 203.25);
  assert.strictEqual(mar.dailyEntries[1].reportNumber, '0057');
  assert.strictEqual(mar.dailyEntries[1].grossAmount, 800);
  assert.strictEqual(mar.dailyEntries[1].vatAmount, 149.59);
  assert.strictEqual(mar.dailyEntries[2].reportNumber, '0058');
  assert.strictEqual(mar.dailyEntries[2].grossAmount, 2935);
  assert.strictEqual(mar.summary?.grossAmount, 3985);
  assert.strictEqual(mar.warnings.length, 0);

  // Report 4: 10-2026 slightly skewed photo (right column vertically offset by +0.012 across rows)
  const octTokens = [
    ...mkRow(0, 'RAPORT FISKALNY MIESIĘCZNY'),
    ...mkRow(1, 'Podany za miesiąc:', '10-2026'),
    ...mkRow(2, '31-10-2026 21:42', 'Nr raportu: 0063', 0.009),
    ...mkRow(3, 'Rozpoczęcie sprzedaży: 31-10-2026 21:40'),
    ...mkRow(4, 'Sprzedaż netto w stawce A', '1829.27', 0.011),
    ...mkRow(5, 'SUMA PTU', '420.73', 0.011),
    ...mkRow(6, 'Sprzedaż brutto:', '2250.00', 0.011),
    ...mkRow(7, 'PODSUMOWANIE'),
    ...mkRow(8, 'Sprzedaż brutto:', '2250.00')
  ];
  const oct = extractFiscalReportsFromOcrTokens(octTokens, { fallbackYear: 2026 });
  assert.strictEqual(oct.dailyEntries.length, 1);
  assert.strictEqual(oct.dailyEntries[0].reportNumber, '0063');
  assert.strictEqual(oct.dailyEntries[0].printDate, '2026-10-31');
  assert.strictEqual(oct.dailyEntries[0].grossAmount, 2250);
  assert.strictEqual(oct.dailyEntries[0].vatAmount, 420.73);
  assert.strictEqual(oct.dailyEntries[0].netAmount, 1829.27);
  assert.strictEqual(oct.warnings.length, 0);
});

test('extractFiscalReportsFromOcrTokens accurately parses standalone RAPORT FISKALNY DOBOWY printouts (0056-0064) with footer print dates and ZDARZENIA isolation', () => {
  const mkDailyTokens = (params: {
    page?: number;
    nrLabel?: string;
    reportNo: string;
    saleStart: string;
    saleEnd: string;
    netA: string;
    vatA: string;
    sumaPtu: string;
    gross: string;
    cancelled?: string;
    footerLine: string;
    footerDate: string;
    splitNrRow?: boolean;
  }) => {
    const p = params.page || 1;
    const rows: any[] = [];
    const add = (idx: number, left: string, right?: string, dy = 0) => {
      const top = 0.05 + idx * 0.02;
      rows.push({ page: p, text: left, kind: 'LINE' as const, bbox: { left: 0.08, top, width: 0.45, height: 0.012 } });
      if (right !== undefined) {
        rows.push({
          page: p,
          text: right,
          kind: 'LINE' as const,
          bbox: { left: 0.68, top: top + dy, width: 0.2, height: 0.012 }
        });
      }
    };
    add(0, 'ZWIĄZEK STOWARZYSZEŃ ESN POLSKA');
    add(1, 'NIP: 1182229216', 'W000314');
    add(2, 'RAPORT');
    add(3, 'FISKALNY DOBOWY');
    add(4, params.nrLabel || 'Nr raportu:', params.reportNo, params.splitNrRow ? 0.012 : 0);
    add(5, 'Rozpoczęcie sprzedaży:', params.saleStart);
    add(6, 'Zakończenie sprzedaży:', params.saleEnd);
    add(7, 'PTU A', '23.00%');
    add(8, '*PTU D', '0.00%');
    add(9, 'Sprzedaż netto w stawce A', params.netA);
    add(10, 'Sprzedaż netto w stawce B', '0.00');
    add(11, 'Kwota PTU A', params.vatA);
    add(12, 'SUMA PTU', params.sumaPtu);
    add(13, 'Sprzedaż brutto:', params.gross);
    add(14, 'Waluta ewidencyjna:', 'PLN');
    add(15, 'ZDARZENIA');
    if (params.cancelled) {
      add(16, 'PARAGONY ANULOWANE (2)', params.cancelled);
    }
    add(17, params.footerLine, params.footerDate);
    add(18, 'EBN 2101430054');
    return rows;
  };

  // 0056: sale started in 2025-06-30, printed at bottom footer #1 K0 on 27-03-2026
  const d56 = extractFiscalReportsFromOcrTokens(
    mkDailyTokens({
      reportNo: '0056',
      saleStart: '30-06-2025 19:34',
      saleEnd: '30-06-2025 19:34',
      netA: '203.25',
      vatA: '46.75',
      sumaPtu: '46.75',
      gross: '250.00',
      footerLine: '#1 K0',
      footerDate: '27-03-2026 16:38'
    })
  );
  assert.strictEqual(d56.reportKind, 'DAILY');
  assert.strictEqual(d56.dailyEntries.length, 1);
  assert.strictEqual(d56.dailyEntries[0].reportNumber, '0056');
  assert.strictEqual(d56.dailyEntries[0].saleDate, '2025-06-30');
  assert.strictEqual(d56.dailyEntries[0].printDate, '2026-03-27');
  assert.strictEqual(d56.dailyEntries[0].grossAmount, 250);
  assert.strictEqual(d56.dailyEntries[0].vatAmount, 46.75);
  assert.strictEqual(d56.dailyEntries[0].netAmount, 203.25);

  // 0058: green highlighter obscures #1 in footer ("KO"), cancelled slips "110.00" ignored
  const d58 = extractFiscalReportsFromOcrTokens(
    mkDailyTokens({
      nrLabel: 'Nr raportu;',
      reportNo: '0058',
      saleStart: '31-03-2026 14:45',
      saleEnd: '31-03-2026 15:54',
      netA: '2386.18',
      vatA: '548.82',
      sumaPtu: '548.82',
      gross: '2935.00',
      cancelled: '110.00',
      footerLine: 'KO',
      footerDate: '31-03-2026 16:01'
    })
  );
  assert.strictEqual(d58.dailyEntries[0].reportNumber, '0058');
  assert.strictEqual(d58.dailyEntries[0].printDate, '2026-03-31');
  assert.strictEqual(d58.dailyEntries[0].grossAmount, 2935);
  assert.strictEqual(d58.dailyEntries[0].vatAmount, 548.82);

  // 0064 + 0060 + 0061 combined multi-page daily scan (e.g. phone scanner PDF of multiple Z-reports)
  const multiPageDaily = [
    ...mkDailyTokens({
      page: 1,
      reportNo: '0060',
      saleStart: '30-04-2026 17:18',
      saleEnd: '30-04-2026 18:24',
      netA: '29747.97',
      vatA: '6842.03',
      sumaPtu: '6842.03',
      gross: '36590.00',
      cancelled: '281.00',
      footerLine: '#1 KO',
      footerDate: '30-04-2026 22:26'
    }),
    ...mkDailyTokens({
      page: 2,
      reportNo: '0061',
      saleStart: '22-05-2026 01:09',
      saleEnd: '22-05-2026 16:55',
      netA: '3.00',
      vatA: '0.69',
      sumaPtu: '0.69',
      gross: '3.69',
      cancelled: '1.00',
      footerLine: '#1 KO',
      footerDate: '22-05-2026 18:59'
    }),
    ...mkDailyTokens({
      page: 3,
      reportNo: '0064',
      saleStart: '09-12-2026 20:40',
      saleEnd: '09-12-2026 21:00',
      netA: '5666.67',
      vatA: '1303.33',
      sumaPtu: '1303.33',
      gross: '6970.00',
      footerLine: '#1 KO',
      footerDate: '09-12-2026 21:01',
      splitNrRow: true
    })
  ];
  const mp = extractFiscalReportsFromOcrTokens(multiPageDaily);
  assert.strictEqual(mp.dailyEntries.length, 3);
  assert.deepStrictEqual(
    mp.dailyEntries.map((e) => ({
      no: e.reportNumber,
      sale: e.saleDate,
      print: e.printDate,
      gross: e.grossAmount,
      vat: e.vatAmount,
      net: e.netAmount
    })),
    [
      { no: '0060', sale: '2026-04-30', print: '2026-04-30', gross: 36590, vat: 6842.03, net: 29747.97 },
      { no: '0061', sale: '2026-05-22', print: '2026-05-22', gross: 3.69, vat: 0.69, net: 3 },
      { no: '0064', sale: '2026-12-09', print: '2026-12-09', gross: 6970, vat: 1303.33, net: 5666.67 }
    ]
  );

  // Also verify SUMA PTU -> vatAmount mapping & zero-padded report number highlighting in general document OCR helpers
  const ctx = buildContextAwareOcrTokens(
    mkDailyTokens({
      reportNo: '0056',
      saleStart: '30-06-2025 19:34',
      saleEnd: '30-06-2025 19:34',
      netA: '203.25',
      vatA: '46.75',
      sumaPtu: '46.75',
      gross: '250.00',
      footerLine: '#1 KO',
      footerDate: '27-03-2026 16:38'
    })
  );
  assert.ok(ctx.some((t) => t.text === '0056'));
  assert.strictEqual(isOcrTokenRelevantForFieldKind('0056', 'invoiceNumber'), true);
  assert.strictEqual(isOcrTokenRelevantForFieldKind('2026', 'invoiceNumber'), false);
  const docFromFiscal = extractDocumentDraftFromOcrTokens(
    mkDailyTokens({
      reportNo: '0056',
      saleStart: '30-06-2025 19:34',
      saleEnd: '30-06-2025 19:34',
      netA: '203.25',
      vatA: '46.75',
      sumaPtu: '46.75',
      gross: '250.00',
      footerLine: '#1 KO',
      footerDate: '27-03-2026 16:38'
    }),
    { ownNips: ['1182229216'] }
  );
  assert.strictEqual(docFromFiscal.draftFields.vatAmount, 46.75);
  assert.strictEqual(docFromFiscal.draftFields.grossAmount, 250);
});
