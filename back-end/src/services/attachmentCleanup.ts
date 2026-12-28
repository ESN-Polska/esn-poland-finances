import * as crypto from 'crypto';
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { Configurations } from '../models/configurations.model';
import { buildOcrCacheKey } from './documentOcrService';

/** Deterministic, opaque 12-hex-char owner tag embedded in private document upload prefixes. */
export function getUserUploadOwnerTag(userId: string): string {
  const clean = String(userId || '').trim().toLowerCase();
  return crypto.createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 12);
}

/** Checks whether a private document S3 key was uploaded into `userId`'s owner-tagged folder. */
export function isS3KeyUploadedByUser(s3Key: string, stage: string, userId: string): boolean {
  const cleanKey = String(s3Key || '').replace(/^\/+/, '').trim();
  const cleanUser = String(userId || '').trim();
  if (!cleanKey || !cleanUser) return false;
  const prefix = `documents/${stage}/u_${getUserUploadOwnerTag(cleanUser)}/`;
  return cleanKey.startsWith(prefix);
}

export interface AttachmentCleanupTables {
  documents?: string;
  documentInbox?: string;
  requests?: string;
  subledgers?: string;
  fiscalReports?: string;
  transactions?: string;
  configurations?: string;
}

export function transactionContainsS3Key(tx: any, s3Key: string): boolean {
  if (!tx || !s3Key) return false;
  if (tx.attachment?.s3Key === s3Key || tx.attachment?.ocrS3Key === s3Key) return true;
  if (!Array.isArray(tx.attachments)) return false;
  return tx.attachments.some((att: any) => att?.s3Key === s3Key || att?.ocrS3Key === s3Key);
}

export function requestContainsS3Key(raw: any, s3Key: string): boolean {
  if (!raw || !s3Key) return false;
  for (const doc of raw.documents || []) {
    if (doc?.attachment?.s3Key === s3Key) return true;
    if (doc?.proofOfPaymentAttachment?.s3Key === s3Key) return true;
    for (const att of doc?.proofOfPaymentAttachments || []) {
      if (att?.s3Key === s3Key) return true;
    }
  }
  if (raw.delegationFormAttachment?.s3Key === s3Key) return true;
  for (const att of raw.ticketAttachments || []) {
    if (att?.s3Key === s3Key) return true;
  }
  for (const att of raw.advanceAttachments || []) {
    if (att?.s3Key === s3Key) return true;
  }
  for (const att of raw.otherReceipts || []) {
    if (att?.s3Key === s3Key) return true;
  }
  if (raw.paymentConfirmationAttachment?.s3Key === s3Key) return true;
  for (const att of raw.paymentConfirmationAttachments || []) {
    if (att?.s3Key === s3Key) return true;
  }
  return false;
}

export function documentContainsS3Key(doc: any, s3Key: string): boolean {
  if (!doc || !s3Key) return false;
  if (doc.ksefXmlS3Key === s3Key) return true;
  if (!Array.isArray(doc.attachments)) return false;
  return doc.attachments.some((att: any) => att?.s3Key === s3Key || att?.ocrS3Key === s3Key);
}

export function inboxItemContainsS3Key(item: any, s3Key: string): boolean {
  if (!item || !s3Key || !item.attachment) return false;
  return item.attachment.s3Key === s3Key || item.attachment.ocrS3Key === s3Key;
}

export function subledgerContainsS3Key(item: any, s3Key: string): boolean {
  if (!item || !s3Key) return false;
  if (item.delegationFormAttachment?.s3Key === s3Key || item.delegationFormAttachment?.ocrS3Key === s3Key) return true;
  for (const att of item.ticketAttachments || []) {
    if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
  }
  for (const att of item.otherReceipts || []) {
    if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
  }
  for (const att of item.attachments || []) {
    if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
  }
  for (const att of item.offerAttachments || []) {
    if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
  }
  for (const att of item.contractAttachments || []) {
    if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
  }
  for (const att of item.reportAttachments || []) {
    if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
  }
  for (const m of item.months || []) {
    if (m?.plnStatementAttachment?.s3Key === s3Key || m?.plnStatementAttachment?.ocrS3Key === s3Key) return true;
    if (m?.eurStatementAttachment?.s3Key === s3Key || m?.eurStatementAttachment?.ocrS3Key === s3Key) return true;
  }
  const submission = item.settlementRequest?.submission;
  if (submission && typeof submission === 'object') {
    for (const entry of submission.items || []) {
      for (const att of entry?.attachments || []) {
        if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
      }
    }
    for (const att of submission.returnConfirmationAttachments || []) {
      if (att?.s3Key === s3Key || att?.ocrS3Key === s3Key) return true;
    }
  }
  return false;
}

export function fiscalReportContainsS3Key(report: any, s3Key: string): boolean {
  if (!report || !s3Key) return false;
  if (report.reportAttachment?.s3Key === s3Key || report.reportAttachment?.ocrS3Key === s3Key) {
    return true;
  }
  return (
    Array.isArray(report.dailyReports) &&
    report.dailyReports.some(
      (dr: any) => dr?.reportAttachment?.s3Key === s3Key || dr?.reportAttachment?.ocrS3Key === s3Key
    )
  );
}

export function closedYearsContainS3Key(configurations: Configurations | undefined, s3Key: string): boolean {
  const cleanKey = String(s3Key || '').replace(/^\/+/, '').trim();
  if (!configurations || !cleanKey) return false;
  const closedYears = configurations?.financesConfig?.closedYears;
  if (!closedYears || typeof closedYears !== 'object') return false;
  for (const entry of Object.values(closedYears)) {
    if (!entry) continue;
    for (const att of entry.financialStatementAttachments || []) {
      if (att?.s3Key === cleanKey) return true;
    }
    for (const att of entry.resolutionAttachments || []) {
      if (att?.s3Key === cleanKey) return true;
    }
    for (const att of entry.auditArchiveAttachments || []) {
      if (att?.s3Key === cleanKey) return true;
    }
  }
  return false;
}

/**
 * Returns any `auditArchiveAttachments` S3 keys that existed on a closed year in `prevConfigs`
 * and were removed while the year remains closed in `nextConfigs`.
 */
export function findRemovedFrozenAuditArchiveKeys(
  prevConfigs: Configurations | undefined,
  nextConfigs: Configurations | undefined
): string[] {
  const prevClosed = prevConfigs?.financesConfig?.closedYears;
  const nextClosed = nextConfigs?.financesConfig?.closedYears;
  if (!prevClosed || !nextClosed) return [];

  const removedKeys: string[] = [];
  for (const [yrKey, prevEntry] of Object.entries(prevClosed)) {
    if (!prevEntry?.isClosed) continue;
    const nextEntry = nextClosed[yrKey];
    if (!nextEntry?.isClosed) continue;
    const nextKeys = new Set(
      (nextEntry.auditArchiveAttachments || [])
        .map((a) => String(a?.s3Key || '').replace(/^\/+/, '').trim())
        .filter(Boolean)
    );
    for (const prevAtt of prevEntry.auditArchiveAttachments || []) {
      const prevKey = String(prevAtt?.s3Key || '').replace(/^\/+/, '').trim();
      if (prevKey && !nextKeys.has(prevKey)) {
        removedKeys.push(prevKey);
      }
    }
  }
  return removedKeys;
}

const S3_PATH_IN_STRING_RE = /(?:documents|receipts|public-documents|images|ocr-cache)\/[^\s"'<>?#)]+/g;

function extractManagedPathFromUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/^\/+/, '');
    if (/^(?:documents|receipts|public-documents|images|ocr-cache)\//.test(pathname)) {
      return pathname;
    }
  } catch {
    const clean = trimmed.replace(/^\/+/, '');
    if (/^(?:documents|receipts|public-documents|images|ocr-cache)\//.test(clean)) {
      return clean;
    }
  }
  return undefined;
}

function collectStringS3Paths(root: unknown): Set<string> {
  const paths = new Set<string>();
  const visit = (val: unknown) => {
    if (!val) return;
    if (typeof val === 'string') {
      const direct = extractManagedPathFromUrl(val);
      if (direct) paths.add(direct);
      const matches = val.match(S3_PATH_IN_STRING_RE);
      if (matches) {
        for (const m of matches) {
          paths.add(m.replace(/^\/+/, ''));
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    if (typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        visit(v);
      }
    }
  };
  visit(root);
  return paths;
}

export function isManagedPrivateAttachmentKey(s3Key: string, stage: string): boolean {
  const clean = String(s3Key || '').replace(/^\/+/, '').trim();
  if (!clean) return false;
  return clean.startsWith(`documents/${stage}/`) || clean.startsWith(`receipts/${stage}/`);
}

/**
 * Extracts all attachment descriptor items ({ s3Key, ocrS3Key }) across any domain record
 * (DocumentRecord, DocumentInboxItem, FinancialRequest, Delegation/Compensation/Reconciliation subledgers,
 * FiscalMonthlyReport, or Configurations closedYears).
 */
export function extractRecordAttachmentItems(record: any): Array<{ s3Key?: string; ocrS3Key?: string }> {
  if (!record || typeof record !== 'object') return [];
  const items: Array<{ s3Key?: string; ocrS3Key?: string }> = [];
  const pushAtt = (att: any) => {
    if (att && typeof att === 'object') {
      const resolvedKey = att.s3Key || extractManagedPathFromUrl(att.url);
      if (resolvedKey || att.ocrS3Key) {
        items.push({ s3Key: resolvedKey, ocrS3Key: att.ocrS3Key });
      }
    }
  };

  if (typeof record.ksefXmlS3Key === 'string' && record.ksefXmlS3Key.trim()) {
    items.push({ s3Key: record.ksefXmlS3Key.trim() });
  }
  pushAtt(record.attachment);
  pushAtt(record.reportAttachment);
  pushAtt(record.delegationFormAttachment);
  pushAtt(record.paymentConfirmationAttachment);

  for (const att of record.attachments || []) pushAtt(att);
  for (const att of record.ticketAttachments || []) pushAtt(att);
  for (const att of record.advanceAttachments || []) pushAtt(att);
  for (const att of record.otherReceipts || []) pushAtt(att);
  for (const att of record.paymentConfirmationAttachments || []) pushAtt(att);
  for (const att of record.offerAttachments || []) pushAtt(att);
  for (const att of record.contractAttachments || []) pushAtt(att);
  for (const att of record.reportAttachments || []) pushAtt(att);

  const settlementSub = record.settlementRequest?.submission;
  if (settlementSub && typeof settlementSub === 'object') {
    for (const entry of settlementSub.items || []) {
      for (const att of entry?.attachments || []) pushAtt(att);
    }
    for (const att of settlementSub.returnConfirmationAttachments || []) pushAtt(att);
  }

  for (const doc of record.documents || []) {
    pushAtt(doc?.attachment);
    pushAtt(doc?.proofOfPaymentAttachment);
    for (const att of doc?.proofOfPaymentAttachments || []) pushAtt(att);
  }

  for (const m of record.months || []) {
    pushAtt(m?.plnStatementAttachment);
    pushAtt(m?.eurStatementAttachment);
  }

  for (const dr of record.dailyReports || []) {
    pushAtt(dr?.reportAttachment);
  }

  // Configuration records store both structured closedYears attachments and URL links
  // (e.g. Konfiguracja > Zasoby: rulesFileURL, delegationSettlementSheetURL, logos, notices)
  const isConfigRecord =
    record.PK === Configurations.PK ||
    record.financesConfig !== undefined ||
    record.rulesFileURL !== undefined ||
    record.delegationSettlementSheetURL !== undefined;
  if (isConfigRecord) {
    const closedYears = record.financesConfig?.closedYears;
    if (closedYears && typeof closedYears === 'object') {
      for (const entry of Object.values(closedYears) as any[]) {
        if (!entry || typeof entry !== 'object') continue;
        for (const att of entry.financialStatementAttachments || []) pushAtt(att);
        for (const att of entry.resolutionAttachments || []) pushAtt(att);
        for (const att of entry.auditArchiveAttachments || []) pushAtt(att);
      }
    }
    for (const s3Path of collectStringS3Paths(record)) {
      items.push({ s3Key: s3Path });
    }
  }

  return items;
}

interface CandidateAttachmentGroup {
  fileKey: string;
  ocrKeys: string[];
}

function collectCandidateAttachmentGroups(
  attachments: Array<{ s3Key?: string; ocrS3Key?: string } | null | undefined>,
  stage: string
): { groups: CandidateAttachmentGroup[]; allCandidateKeys: Set<string> } {
  const map = new Map<string, Set<string>>();
  const allCandidateKeys = new Set<string>();

  for (const att of attachments || []) {
    const fileKey = String(att?.s3Key || '').replace(/^\/+/, '').trim();
    if (!isManagedPrivateAttachmentKey(fileKey, stage)) {
      continue;
    }

    if (!map.has(fileKey)) {
      map.set(fileKey, new Set<string>());
    }
    allCandidateKeys.add(fileKey);

    const ocrSet = map.get(fileKey)!;
    const explicitOcr = String(att?.ocrS3Key || '').replace(/^\/+/, '').trim();
    if (explicitOcr.startsWith('ocr-cache/')) {
      ocrSet.add(explicitOcr);
      allCandidateKeys.add(explicitOcr);
    }

    const derivedOcr = buildOcrCacheKey(fileKey);
    if (derivedOcr.startsWith('ocr-cache/')) {
      ocrSet.add(derivedOcr);
      allCandidateKeys.add(derivedOcr);
    }
  }

  const groups: CandidateAttachmentGroup[] = Array.from(map.entries()).map(([fileKey, ocrSet]) => ({
    fileKey,
    ocrKeys: Array.from(ocrSet)
  }));

  return { groups, allCandidateKeys };
}

/**
 * Deletes private S3 attachment files (and their OCR cache JSON files) ONLY when no other
 * accounting document, inbox item, financial request, subledger, fiscal report, or closed-year
 * record still references the key.
 *
 * Fail-safe: if reading any configured reference table fails, deletion is aborted so live
 * attachments can never be deleted by mistake.
 */
export async function cleanupUnreferencedAttachmentsFromS3(params: {
  ddb: { get: (args: any) => Promise<any>; scan: (args: any) => Promise<any[]> };
  s3: { deleteObject: (args: { bucket: string; key: string }) => Promise<any> };
  bucket: string;
  stage: string;
  tables: AttachmentCleanupTables;
  attachments: Array<{ s3Key?: string; ocrS3Key?: string } | null | undefined>;
  configurations?: Configurations;
  excludeDocumentId?: string;
  excludeInboxItemId?: string;
  excludeRequestId?: string;
  excludeSubledgerId?: string;
  excludeFiscalReportId?: string;
  excludeTransactionId?: string;
}): Promise<string[]> {
  const { groups, allCandidateKeys } = collectCandidateAttachmentGroups(params.attachments, params.stage);
  if (groups.length === 0 || allCandidateKeys.size === 0) {
    return [];
  }

  let configs = params.configurations;
  if (!configs && params.tables.configurations) {
    const rawCfg = await params.ddb.get({
      TableName: params.tables.configurations,
      Key: { PK: Configurations.PK }
    });
    configs = new Configurations(rawCfg || {});
  }

  const scanTable = async (tableName?: string): Promise<any[]> => {
    if (!tableName) return [];
    const res = await params.ddb.scan({ TableName: tableName });
    return Array.isArray(res) ? res : [];
  };

  let docs: any[];
  let inboxItems: any[];
  let requests: any[];
  let subledgers: any[];
  let fiscalReports: any[];
  let transactions: any[];
  try {
    [docs, inboxItems, requests, subledgers, fiscalReports, transactions] = await Promise.all([
      scanTable(params.tables.documents),
      scanTable(params.tables.documentInbox),
      scanTable(params.tables.requests),
      scanTable(params.tables.subledgers),
      scanTable(params.tables.fiscalReports),
      scanTable(params.tables.transactions)
    ]);
  } catch (err) {
    console.warn('Aborting S3 attachment cleanup because reference check scan failed', err);
    return [];
  }

  const referencedKeys = new Set<string>();
  for (const key of allCandidateKeys) {
    if (configs && closedYearsContainS3Key(configs, key)) {
      referencedKeys.add(key);
      continue;
    }
    if (
      docs.some((d) => (!params.excludeDocumentId || d?.id !== params.excludeDocumentId) && documentContainsS3Key(d, key)) ||
      inboxItems.some(
        (i) => (!params.excludeInboxItemId || i?.id !== params.excludeInboxItemId) && inboxItemContainsS3Key(i, key)
      ) ||
      requests.some(
        (r) => (!params.excludeRequestId || r?.requestId !== params.excludeRequestId) && requestContainsS3Key(r, key)
      ) ||
      subledgers.some(
        (s) => (!params.excludeSubledgerId || s?.id !== params.excludeSubledgerId) && subledgerContainsS3Key(s, key)
      ) ||
      fiscalReports.some(
        (f) => (!params.excludeFiscalReportId || f?.id !== params.excludeFiscalReportId) && fiscalReportContainsS3Key(f, key)
      ) ||
      transactions.some(
        (t) => (!params.excludeTransactionId || t?.id !== params.excludeTransactionId) && transactionContainsS3Key(t, key)
      )
    ) {
      referencedKeys.add(key);
    }
  }

  const keysToDelete = new Set<string>();
  for (const group of groups) {
    if (referencedKeys.has(group.fileKey)) {
      continue;
    }
    keysToDelete.add(group.fileKey);
    for (const ocrKey of group.ocrKeys) {
      if (!referencedKeys.has(ocrKey)) {
        keysToDelete.add(ocrKey);
      }
    }
  }

  if (keysToDelete.size === 0) {
    return [];
  }

  const deletedKeys: string[] = [];
  await Promise.all(
    Array.from(keysToDelete).map(async (key) => {
      try {
        await params.s3.deleteObject({ bucket: params.bucket, key });
        deletedKeys.push(key);
      } catch (err) {
        console.warn('Failed to delete unreferenced S3 object during cleanup', { key, err });
      }
    })
  );

  return deletedKeys;
}

/**
 * Computes attachment keys that were removed or replaced between `prevRecord` and `nextRecord`
 * (or all keys when `nextRecord` is null on deletion) and deletes any that are unreferenced elsewhere.
 */
export async function cleanupRemovedAttachmentsFromS3(params: {
  ddb: { get: (args: any) => Promise<any>; scan: (args: any) => Promise<any[]> };
  s3: { deleteObject: (args: { bucket: string; key: string }) => Promise<any> };
  bucket: string;
  stage: string;
  tables: AttachmentCleanupTables;
  prevRecord: any;
  nextRecord: any | null;
  configurations?: Configurations;
  excludeDocumentId?: string;
  excludeInboxItemId?: string;
  excludeRequestId?: string;
  excludeSubledgerId?: string;
  excludeFiscalReportId?: string;
  excludeTransactionId?: string;
}): Promise<string[]> {
  if (!params.prevRecord) return [];
  const prevAttachments = extractRecordAttachmentItems(params.prevRecord);
  if (prevAttachments.length === 0) return [];

  const nextKeySet = new Set<string>();
  for (const att of extractRecordAttachmentItems(params.nextRecord)) {
    const sk = String(att.s3Key || '').replace(/^\/+/, '').trim();
    const ok = String(att.ocrS3Key || '').replace(/^\/+/, '').trim();
    if (sk) nextKeySet.add(sk);
    if (ok) nextKeySet.add(ok);
  }

  const removedAttachments = prevAttachments.filter((att) => {
    const sk = String(att.s3Key || '').replace(/^\/+/, '').trim();
    return Boolean(sk) && !nextKeySet.has(sk);
  });

  if (removedAttachments.length === 0) {
    return [];
  }

  return cleanupUnreferencedAttachmentsFromS3({
    ddb: params.ddb,
    s3: params.s3,
    bucket: params.bucket,
    stage: params.stage,
    tables: params.tables,
    attachments: removedAttachments,
    configurations: params.configurations,
    excludeDocumentId: params.excludeDocumentId,
    excludeInboxItemId: params.excludeInboxItemId,
    excludeRequestId: params.excludeRequestId,
    excludeSubledgerId: params.excludeSubledgerId,
    excludeFiscalReportId: params.excludeFiscalReportId,
    excludeTransactionId: params.excludeTransactionId
  });
}

/**
 * Collects every S3 attachment key (plus derived OCR cache keys) currently referenced across
 * all six DynamoDB tables storing attachment metadata. Throws if any table scan fails.
 */
export async function collectAllReferencedS3Keys(params: {
  ddb: { get: (args: any) => Promise<any>; scan: (args: any) => Promise<any[]> };
  tables: AttachmentCleanupTables;
  configurations?: Configurations;
}): Promise<Set<string>> {
  let configs = params.configurations;
  if (!configs && params.tables.configurations) {
    const rawCfg = await params.ddb.get({
      TableName: params.tables.configurations,
      Key: { PK: Configurations.PK }
    });
    configs = new Configurations(rawCfg || {});
  }

  const scanTable = async (tableName?: string): Promise<any[]> => {
    if (!tableName) return [];
    const res = await params.ddb.scan({ TableName: tableName });
    return Array.isArray(res) ? res : [];
  };

  const [docs, inboxItems, requests, subledgers, fiscalReports, transactions] = await Promise.all([
    scanTable(params.tables.documents),
    scanTable(params.tables.documentInbox),
    scanTable(params.tables.requests),
    scanTable(params.tables.subledgers),
    scanTable(params.tables.fiscalReports),
    scanTable(params.tables.transactions)
  ]);

  const referenced = new Set<string>();
  const addRecordKeys = (record: any) => {
    for (const att of extractRecordAttachmentItems(record)) {
      const sk = String(att.s3Key || '').replace(/^\/+/, '').trim();
      const ok = String(att.ocrS3Key || '').replace(/^\/+/, '').trim();
      if (sk) {
        referenced.add(sk);
        referenced.add(buildOcrCacheKey(sk));
      }
      if (ok) {
        referenced.add(ok);
      }
    }
  };

  if (configs) addRecordKeys(configs);
  for (const d of docs) addRecordKeys(d);
  for (const i of inboxItems) addRecordKeys(i);
  for (const r of requests) addRecordKeys(r);
  for (const s of subledgers) addRecordKeys(s);
  for (const f of fiscalReports) addRecordKeys(f);
  for (const t of transactions) addRecordKeys(t);

  return referenced;
}

/**
 * Weekly/periodic S3 sweep that deletes orphaned stage attachments (`documents/<stage>/`,
 * `receipts/<stage>/`) and their `ocr-cache/` entries when older than `minAgeHours` (default 24h)
 * and unreferenced across all DynamoDB tables.
 */
export async function cleanupOrphanedStageObjectsFromS3(params: {
  ddb: { get: (args: any) => Promise<any>; scan: (args: any) => Promise<any[]> };
  s3Client: S3Client;
  bucket: string;
  stage: string;
  tables: AttachmentCleanupTables;
  minAgeHours?: number;
  now?: Date;
}): Promise<{ scannedCount: number; deletedKeys: string[]; skippedTooNewCount: number }> {
  const minAgeMs = Math.max(1, Number(params.minAgeHours ?? 24)) * 3600 * 1000;
  const nowMs = (params.now || new Date()).getTime();
  const stage = params.stage;

  let referencedKeys: Set<string>;
  try {
    referencedKeys = await collectAllReferencedS3Keys({
      ddb: params.ddb,
      tables: params.tables
    });
  } catch (err) {
    console.warn('Aborting periodic S3 orphan sweep because DynamoDB reference scan failed', err);
    return { scannedCount: 0, deletedKeys: [], skippedTooNewCount: 0 };
  }

  const prefixes = [
    `documents/${stage}/`,
    `receipts/${stage}/`,
    `ocr-cache/documents/${stage}/`,
    `ocr-cache/receipts/${stage}/`
  ];

  let scannedCount = 0;
  let skippedTooNewCount = 0;
  const deletedKeys: string[] = [];

  for (const prefix of prefixes) {
    let continuationToken: string | undefined;
    do {
      const page = await params.s3Client.send(
        new ListObjectsV2Command({
          Bucket: params.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken
        })
      );

      for (const obj of page.Contents || []) {
        const key = String(obj.Key || '').replace(/^\/+/, '').trim();
        if (!key || key.endsWith('/')) continue;
        scannedCount++;

        const modifiedMs = obj.LastModified ? obj.LastModified.getTime() : NaN;
        if (!Number.isFinite(modifiedMs) || nowMs - modifiedMs < minAgeMs) {
          skippedTooNewCount++;
          continue;
        }

        if (referencedKeys.has(key)) {
          continue;
        }

        if (key.startsWith('ocr-cache/')) {
          const sourceKey = key.slice('ocr-cache/'.length).replace(/\.ocr\.json$/, '');
          if (referencedKeys.has(sourceKey)) {
            continue;
          }
        }

        try {
          await params.s3Client.send(
            new DeleteObjectCommand({
              Bucket: params.bucket,
              Key: key
            })
          );
          deletedKeys.push(key);
        } catch (err) {
          console.warn('Failed to delete orphaned S3 object during sweep', { key, err });
        }
      }

      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  return { scannedCount, deletedKeys, skippedTooNewCount };
}
