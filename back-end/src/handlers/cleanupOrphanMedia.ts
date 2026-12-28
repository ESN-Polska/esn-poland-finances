import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDB } from 'idea-aws';
import { cleanupOrphanedStageObjectsFromS3 } from '../services/attachmentCleanup';
import { SYSTEM_ACTOR, writeAuditLog } from '../services/auditLogService';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations || `${PROJECT}-${STAGE}-configurations`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox || `${PROJECT}-${STAGE}-document_inbox`,
  requests: process.env.DDB_TABLE_financial_requests || `${PROJECT}-${STAGE}-financial_requests`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`
};

const ddb = new DynamoDB();
const s3Client = new S3Client({});

/**
 * Weekly scheduled EventBridge Lambda handler that cleans up orphaned private attachments
 * (documents/, receipts/, and ocr-cache/) older than 24h and unreferenced across all DynamoDB tables.
 */
export const handler = async (): Promise<{
  stage: string;
  scannedCount: number;
  skippedTooNewCount: number;
  deletedCount: number;
}> => {
  const result = await cleanupOrphanedStageObjectsFromS3({
    ddb,
    s3Client,
    bucket: S3_BUCKET_MEDIA,
    stage: STAGE,
    tables: DDB_TABLES,
    minAgeHours: 24
  }).catch(async (err) => {
    await writeAuditLog(ddb, {
      level: 'ERROR',
      category: 'CLEANUP',
      action: 'ORPHAN_MEDIA_CLEANUP_FAILED',
      summary: `Orphan media cleanup sweep failed: ${String(err?.message || err).slice(0, 200)}`,
      actor: SYSTEM_ACTOR,
      metadata: { stage: STAGE }
    });
    throw err;
  });

  await writeAuditLog(ddb, {
    level: 'INFO',
    category: 'CLEANUP',
    action: 'ORPHAN_MEDIA_CLEANUP_COMPLETED',
    summary: `Orphan media cleanup sweep completed (${result.deletedKeys.length} deleted)`,
    actor: SYSTEM_ACTOR,
    metadata: {
      stage: STAGE,
      scannedCount: result.scannedCount,
      skippedTooNewCount: result.skippedTooNewCount,
      deletedCount: result.deletedKeys.length
    }
  });

  console.log('Orphan media cleanup sweep completed', {
    stage: STAGE,
    scannedCount: result.scannedCount,
    skippedTooNewCount: result.skippedTooNewCount,
    deletedCount: result.deletedKeys.length
  });

  return {
    stage: STAGE,
    scannedCount: result.scannedCount,
    skippedTooNewCount: result.skippedTooNewCount,
    deletedCount: result.deletedKeys.length
  };
};
