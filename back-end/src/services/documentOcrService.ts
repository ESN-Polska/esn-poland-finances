import * as crypto from 'crypto';
import {
  Block,
  DetectDocumentTextCommand,
  GetDocumentTextDetectionCommand,
  StartDocumentTextDetectionCommand,
  TextractClient
} from '@aws-sdk/client-textract';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { HandledError } from 'idea-aws';
import { DocumentOcrResult, DocumentOcrToken } from '../models/accounting-document.model';

/**
 * Cryptographically binds an AWS Textract JobId to the exact S3 key it was started for,
 * preventing OCR cache poisoning by replaying another job's JobId against a different s3Key.
 */
export function signOcrJobToken(rawJobId: string, s3Key: string, secret: string): string {
  const cleanJobId = String(rawJobId || '').trim();
  const cleanKey = validateOcrS3Key(s3Key);
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${cleanJobId}\n${cleanKey}`, 'utf8')
    .digest('base64url');
  return `${cleanJobId}.${mac}`;
}

/**
 * Verifies a signed OCR job token against the requested `s3Key` and returns the underlying Textract JobId.
 */
export function verifyOcrJobToken(jobToken: string, s3Key: string, secret: string): string | null {
  const clean = String(jobToken || '').trim();
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const rawJobId = clean.slice(0, dotIdx);
  const providedMac = clean.slice(dotIdx + 1);
  if (!rawJobId || !providedMac) return null;

  const expected = signOcrJobToken(rawJobId, s3Key, secret);
  const expectedMac = expected.slice(expected.lastIndexOf('.') + 1);
  const a = Buffer.from(providedMac, 'utf8');
  const b = Buffer.from(expectedMac, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return rawJobId;
}

export interface RunDocumentOcrParams {
  bucket: string;
  s3Key: string;
  fileId?: string;
  fileName?: string;
  contentType?: string;
  existingOcrS3Key?: string;
  forceRefresh?: boolean;
  jobId?: string;
  maxAsyncWaitMs?: number;
  throttleRetryBaseMs?: number;
  s3Client?: S3Client;
  textractClient?: TextractClient;
}

const POLL_INTERVAL_MS = 900;
const MAX_ASYNC_WAIT_MS = 45000;
const DEFAULT_THROTTLE_RETRY_BASE_MS = 400;
const MAX_THROTTLE_RETRIES = 3;

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function clampUnit(value: number | undefined): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return round4(Math.min(1, Math.max(0, num)));
}

export function validateOcrS3Key(rawKey: string | undefined): string {
  const key = String(rawKey || '').trim();
  if (!key || key.startsWith('/') || key.includes('..') || key.includes('\\')) {
    throw new HandledError('Invalid attachment s3Key for OCR');
  }
  return key;
}

export function isPdfAttachmentHint(fileName?: string, contentType?: string, s3Key?: string): boolean {
  const ct = String(contentType || '').toLowerCase();
  const name = String(fileName || s3Key || '').toLowerCase();
  return ct.includes('pdf') || name.endsWith('.pdf');
}

export function isSupportedTextractFormat(fileName?: string, contentType?: string, s3Key?: string): boolean {
  if (isPdfAttachmentHint(fileName, contentType, s3Key)) return true;
  const ct = String(contentType || '').toLowerCase();
  const name = String(fileName || s3Key || '').toLowerCase();
  return (
    ct === 'image/png' ||
    ct === 'image/jpeg' ||
    ct === 'image/jpg' ||
    ct === 'image/tiff' ||
    /\.(png|jpe?g|tiff?)$/i.test(name)
  );
}

export function buildOcrCacheKey(s3Key: string): string {
  const clean = s3Key.replace(/^\/+/, '');
  return clean.startsWith('ocr-cache/') ? clean : `ocr-cache/${clean}.ocr.json`;
}

/**
 * Converts raw AWS Textract Blocks into normalized 0..1 DocumentOcrToken entries.
 */
export function extractTextractTokens(blocks: Block[] | undefined, fallbackPage = 1): DocumentOcrToken[] {
  const tokens: DocumentOcrToken[] = [];
  for (const b of blocks || []) {
    if (b.BlockType !== 'LINE' && b.BlockType !== 'WORD') continue;
    const text = String(b.Text || '').trim();
    const box = b.Geometry?.BoundingBox;
    if (!text || !box) continue;

    tokens.push({
      page: Number(b.Page) > 0 ? Number(b.Page) : fallbackPage,
      text,
      kind: b.BlockType,
      bbox: {
        left: clampUnit(box.Left),
        top: clampUnit(box.Top),
        width: clampUnit(box.Width),
        height: clampUnit(box.Height)
      },
      ...(typeof b.Confidence === 'number' ? { confidence: Math.round(b.Confidence * 10) / 10 } : {})
    });
  }
  return tokens;
}

async function readCachedOcrJson(
  s3Client: S3Client,
  bucket: string,
  cacheKey: string
): Promise<DocumentOcrResult | null> {
  try {
    const out = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: cacheKey }));
    const raw = await out.Body?.transformToString('utf-8');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.tokens)) return null;
    return {
      source: 'TEXTRACT',
      fileId: parsed.fileId,
      s3Key: parsed.s3Key,
      ocrS3Key: cacheKey,
      fromCache: true,
      pageCount: Number(parsed.pageCount) > 0 ? Number(parsed.pageCount) : 1,
      tokens: parsed.tokens,
      generatedAt: parsed.generatedAt || new Date().toISOString()
    };
  } catch {
    return null;
  }
}

async function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableTextractThrottleError(err: any): boolean {
  const code = String(err?.name || err?.Code || err?.code || '');
  const httpStatus = Number(err?.$metadata?.httpStatusCode || err?.statusCode || 0);
  return (
    httpStatus === 429 ||
    code === 'ThrottlingException' ||
    code === 'ProvisionedThroughputExceededException' ||
    code === 'LimitExceededException' ||
    code === 'TooManyRequestsException'
  );
}

async function sendTextractWithRetry<T = any>(
  textract: TextractClient,
  cmd: any,
  retryBaseMs: number = DEFAULT_THROTTLE_RETRY_BASE_MS
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return (await textract.send(cmd)) as T;
    } catch (err: any) {
      if (!isRetryableTextractThrottleError(err) || attempt >= MAX_THROTTLE_RETRIES) {
        throw err;
      }
      const jitter = Math.round(Math.random() * Math.max(20, retryBaseMs * 0.35));
      const delayMs = retryBaseMs * Math.pow(2, attempt) + jitter;
      attempt++;
      if (delayMs > 0) {
        await sleepMs(delayMs);
      }
    }
  }
}

async function pollMultiPagePdfWithTextract(
  textract: TextractClient,
  jobId: string,
  maxWaitMs: number,
  retryBaseMs: number = DEFAULT_THROTTLE_RETRY_BASE_MS
): Promise<{ blocks?: Block[]; jobId: string }> {
  const deadline = Date.now() + maxWaitMs;
  const allBlocks: Block[] = [];

  do {
    await sleepMs(POLL_INTERVAL_MS);
    const firstPage = await sendTextractWithRetry(
      textract,
      new GetDocumentTextDetectionCommand({ JobId: jobId }),
      retryBaseMs
    );
    const status = firstPage.JobStatus;

    if (status === 'IN_PROGRESS') continue;
    if (status === 'FAILED') {
      throw new HandledError(firstPage.StatusMessage || 'AWS Textract document detection failed');
    }
    if (status !== 'SUCCEEDED' && status !== 'PARTIAL_SUCCESS') {
      throw new HandledError(`Unexpected AWS Textract status: ${status}`);
    }

    if (firstPage.Blocks?.length) {
      allBlocks.push(...firstPage.Blocks);
    }
    let nextToken = firstPage.NextToken;
    while (nextToken) {
      const nextPage = await sendTextractWithRetry(
        textract,
        new GetDocumentTextDetectionCommand({ JobId: jobId, NextToken: nextToken }),
        retryBaseMs
      );
      if (nextPage.Blocks?.length) {
        allBlocks.push(...nextPage.Blocks);
      }
      nextToken = nextPage.NextToken;
    }
    return { blocks: allBlocks, jobId };
  } while (Date.now() < deadline);

  return { jobId };
}

function buildInProgressOcrResult(s3Key: string, jobId: string, fileId?: string): DocumentOcrResult {
  return {
    source: 'TEXTRACT',
    ...(fileId ? { fileId } : {}),
    s3Key,
    inProgress: true,
    jobId,
    pageCount: 1,
    tokens: [],
    generatedAt: new Date().toISOString()
  };
}

/**
 * Runs (or returns S3-cached) AWS Textract OCR for a document attachment stored in S3.
 */
export async function runDocumentAttachmentOcr(params: RunDocumentOcrParams): Promise<DocumentOcrResult> {
  const s3Key = validateOcrS3Key(params.s3Key);
  if (!isSupportedTextractFormat(params.fileName, params.contentType, s3Key)) {
    throw new HandledError('OCR supports PDF, PNG, JPEG, and TIFF attachments only');
  }

  const s3Client = params.s3Client || new S3Client({});
  const textractClient = params.textractClient || new TextractClient({});
  const cacheKey = params.existingOcrS3Key ? validateOcrS3Key(params.existingOcrS3Key) : buildOcrCacheKey(s3Key);
  const maxWaitMs = params.maxAsyncWaitMs !== undefined ? Math.max(0, params.maxAsyncWaitMs) : MAX_ASYNC_WAIT_MS;
  const retryBaseMs =
    params.throttleRetryBaseMs !== undefined ? Math.max(0, params.throttleRetryBaseMs) : DEFAULT_THROTTLE_RETRY_BASE_MS;

  if (!params.forceRefresh && !params.jobId) {
    const cached = await readCachedOcrJson(s3Client, params.bucket, cacheKey);
    if (cached) return cached;
  }

  let blocks: Block[] = [];
  const isPdf = isPdfAttachmentHint(params.fileName, params.contentType, s3Key);

  if (params.jobId) {
    const polled = await pollMultiPagePdfWithTextract(textractClient, params.jobId, maxWaitMs, retryBaseMs);
    if (!polled.blocks) {
      return buildInProgressOcrResult(s3Key, polled.jobId, params.fileId);
    }
    blocks = polled.blocks;
  } else {
    try {
      const syncRes = await sendTextractWithRetry(
        textractClient,
        new DetectDocumentTextCommand({
          Document: { S3Object: { Bucket: params.bucket, Name: s3Key } }
        }),
        retryBaseMs
      );
      blocks = syncRes.Blocks || [];
    } catch (err: any) {
      const errName = String(err?.name || err?.Code || '');
      const shouldFallbackAsync =
        isPdf && (errName === 'UnsupportedDocumentException' || String(err?.message || '').toLowerCase().includes('unsupported'));
      if (!shouldFallbackAsync) {
        throw err;
      }
      const start = await sendTextractWithRetry(
        textractClient,
        new StartDocumentTextDetectionCommand({
          DocumentLocation: { S3Object: { Bucket: params.bucket, Name: s3Key } }
        }),
        retryBaseMs
      );
      const jobId = start.JobId;
      if (!jobId) {
        throw new HandledError('AWS Textract did not return a JobId');
      }
      const polled = await pollMultiPagePdfWithTextract(textractClient, jobId, maxWaitMs, retryBaseMs);
      if (!polled.blocks) {
        return buildInProgressOcrResult(s3Key, polled.jobId, params.fileId);
      }
      blocks = polled.blocks;
    }
  }

  const tokens = extractTextractTokens(blocks, 1);
  const pageCount = tokens.reduce((max, t) => Math.max(max, t.page), 1);

  const result: DocumentOcrResult = {
    source: 'TEXTRACT',
    ...(params.fileId ? { fileId: params.fileId } : {}),
    s3Key,
    ocrS3Key: cacheKey,
    fromCache: false,
    pageCount,
    tokens,
    generatedAt: new Date().toISOString()
  };

  await s3Client.send(
    new PutObjectCommand({
      Bucket: params.bucket,
      Key: cacheKey,
      Body: JSON.stringify(result),
      ContentType: 'application/json; charset=utf-8'
    })
  );

  return result;
}
