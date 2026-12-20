import { randomUUID } from 'crypto';
import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { DocumentInboxItem } from '../models/document-inbox.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import {
  cleanupUnreferencedAttachmentsFromS3,
  isS3KeyUploadedByUser
} from '../services/attachmentCleanup';
import { buildOcrCacheKey } from '../services/documentOcrService';
import {
  assertFinancesWriteAccess,
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { signS3GetUrl } from '../services/s3SignedUrls';
import { toPlainObject } from '../utils/ddbHelpers';
import { writeAuditLog } from '../services/auditLogService';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  documentInbox: process.env.DDB_TABLE_document_inbox || `${PROJECT}-${STAGE}-document_inbox`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  requests: process.env.DDB_TABLE_financial_requests,
  subledgers: process.env.DDB_TABLE_financial_subledgers,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();
const s3 = new S3();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new DocumentInboxRC(ev, cb).handleRequest();

class DocumentInboxRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';

    const canViewDocs =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.DOCUMENTS);

    if (!canViewDocs) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient documents permissions');
    }

    if (!isReadMethod) {
      assertFinancesWriteAccess(this.user, {
        onStatusCode: status => {
          this.returnStatusCode = status;
        }
      });
    }
  }

  private async signInboxAttachment(item: DocumentInboxItem): Promise<DocumentInboxItem> {
    if (item.attachment?.s3Key) {
      try {
        item.attachment.url = await signS3GetUrl(s3, S3_BUCKET_MEDIA, item.attachment.s3Key);
      } catch {
        // Preserve existing URL if presigning fails
      }
    }
    if (item.attachment?.ocrS3Key) {
      try {
        item.attachment.ocrUrl = await signS3GetUrl(s3, S3_BUCKET_MEDIA, item.attachment.ocrS3Key);
      } catch {
        // Ignore OCR cache URL signing failure
      }
    }
    return item;
  }

  protected async getResources(): Promise<DocumentInboxItem[]> {
    const rawItems: any[] = await ddb
      .scan({ TableName: DDB_TABLES.documentInbox })
      .catch(() => []);

    const items = (rawItems || []).map((raw) => new DocumentInboxItem(raw));
    items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const skipSign = this.queryParams?.skipSign === 'true' || this.queryParams?.skipSign === '1';
    if (skipSign) {
      return items;
    }
    return Promise.all(items.map((item) => this.signInboxAttachment(item)));
  }

  protected async getResource(): Promise<DocumentInboxItem> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      const list = await this.getResources();
      return list as any;
    }

    const raw = await ddb
      .get({ TableName: DDB_TABLES.documentInbox, Key: { id } })
      .catch(() => null);

    if (!raw) {
      this.returnStatusCode = 404;
      throw new HandledError('Document inbox item not found');
    }

    const item = new DocumentInboxItem(raw);
    return this.signInboxAttachment(item);
  }

  protected async postResources(): Promise<DocumentInboxItem> {
    return this.putResource();
  }

  protected async postResource(): Promise<DocumentInboxItem> {
    return this.putResource();
  }

  protected async putResources(): Promise<DocumentInboxItem> {
    return this.putResource();
  }

  protected async putResource(): Promise<DocumentInboxItem> {
    const pathId = String((this.pathParameters as any)?.id || '').trim();
    const item = new DocumentInboxItem(this.body || {});
    if (pathId) {
      item.id = pathId;
    }
    if (!item.id) {
      item.id = `inbox_${Date.now()}_${randomUUID().slice(0, 8)}`;
    }

    const errors = item.validate();
    if (errors.length > 0) {
      this.returnStatusCode = 400;
      throw new HandledError(`Validation errors: ${errors.join('; ')}`);
    }

    const existing = await ddb
      .get({ TableName: DDB_TABLES.documentInbox, Key: { id: item.id } })
      .catch(() => null);

    // Validate attachment S3 key ownership & stage prefix to prevent forging presigned URLs for foreign keys
    const incomingKey = String(item.attachment?.s3Key || '').trim().replace(/^\/+/, '');
    if (incomingKey) {
      const existingKey = String(existing?.attachment?.s3Key || '').trim().replace(/^\/+/, '');
      if (incomingKey.includes('..') || incomingKey.includes('\\') || !incomingKey.startsWith(`documents/${STAGE}/`)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid attachment s3Key');
      }
      const isSameAsExisting = Boolean(existingKey && existingKey === incomingKey);
      const uploadedByCaller = Boolean(this.user?.userId && isS3KeyUploadedByUser(incomingKey, STAGE, this.user.userId));
      const canAttachAnyStageKey = Boolean(this.user?.isAdministrator || this.user?.isManager);
      if (!isSameAsExisting && !uploadedByCaller && !canAttachAnyStageKey) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - attachment key does not belong to the authenticated user');
      }
    }
    const incomingOcrKey = String(item.attachment?.ocrS3Key || '').trim().replace(/^\/+/, '');
    if (incomingOcrKey) {
      const existingOcrKey = String(existing?.attachment?.ocrS3Key || '').trim().replace(/^\/+/, '');
      if (
        incomingOcrKey.includes('..') ||
        incomingOcrKey.includes('\\') ||
        (!incomingOcrKey.startsWith(`ocr-cache/documents/${STAGE}/`) &&
          !incomingOcrKey.startsWith(`ocr-cache/receipts/${STAGE}/`))
      ) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid OCR cache s3Key');
      }
      const isSameOcrAsExisting = Boolean(existingOcrKey && existingOcrKey === incomingOcrKey);
      if (!isSameOcrAsExisting && (!incomingKey || incomingOcrKey !== buildOcrCacheKey(incomingKey))) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - OCR cache s3Key does not match attachment s3Key');
      }
    }

    const nowIso = new Date().toISOString();
    item.createdAt = existing?.createdAt || item.createdAt || nowIso;
    item.updatedAt = nowIso;
    if (!item.uploadedBy) {
      item.uploadedBy =
        existing?.uploadedBy ||
        this.user?.preferredUsername ||
        this.user?.nickname ||
        this.user?.email ||
        this.user?.userId ||
        '';
    }

    const serialized = toPlainObject(item);
    if (serialized.attachment) {
      delete serialized.attachment.ocrUrl;
    }

    await ddb.put({
      TableName: DDB_TABLES.documentInbox,
      Item: serialized
    });

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'DOCUMENT_INBOX',
      action: existing ? 'DOCUMENT_INBOX_UPDATED' : 'DOCUMENT_INBOX_CREATED',
      summary: existing
        ? `Document inbox item updated (${item.attachment?.fileName || item.id})`
        : `Document inbox item created (${item.attachment?.fileName || item.id})`,
      actor: this.user,
      entityType: 'DOCUMENT_INBOX_ITEM',
      entityId: item.id,
      entityLabel: item.attachment?.fileName || item.id,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { status: item.status }
    });

    return this.signInboxAttachment(item);
  }

  protected async deleteResource(): Promise<{ success: boolean; deletedId: string }> {
    const id = String((this.pathParameters as any)?.id || '').trim();
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Document inbox item ID is required');
    }

    const deleteAttParam = String(this.queryParams?.deleteAttachment ?? '').toLowerCase();
    const shouldDeleteAttachment = deleteAttParam === 'true' || deleteAttParam === '1';

    const existing = shouldDeleteAttachment
      ? await ddb.get({ TableName: DDB_TABLES.documentInbox, Key: { id } }).catch(() => null)
      : null;

    await ddb.delete({
      TableName: DDB_TABLES.documentInbox,
      Key: { id }
    });

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'DOCUMENT_INBOX',
      action: shouldDeleteAttachment ? 'DOCUMENT_INBOX_DELETED' : 'DOCUMENT_INBOX_PROMOTED',
      summary: shouldDeleteAttachment
        ? `Document inbox item deleted (${id})`
        : `Document inbox item removed after promotion (${id})`,
      actor: this.user,
      entityType: 'DOCUMENT_INBOX_ITEM',
      entityId: id,
      entityLabel: existing?.attachment?.fileName || id,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { deletedAttachment: shouldDeleteAttachment }
    });

    if (shouldDeleteAttachment && existing?.attachment?.s3Key) {
      await cleanupUnreferencedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        attachments: [existing.attachment],
        configurations: this.configurations,
        excludeInboxItemId: id
      }).catch((err) => {
        console.warn('Failed to cleanup rejected inbox attachment from S3', { id, err });
      });
    }

    return { success: true, deletedId: id };
  }
}
