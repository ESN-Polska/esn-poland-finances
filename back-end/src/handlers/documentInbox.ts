import { randomUUID } from 'crypto';
import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { DocumentInboxItem } from '../models/document-inbox.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { cleanupUnreferencedAttachmentsFromS3 } from '../services/attachmentCleanup';
import { signS3GetUrl } from '../services/s3SignedUrls';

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

  private getAuthenticatedUser(): User {
    const userRaw = (this.event as any)?.requestContext?.authorizer?.lambda?.user || (this.event as any)?.user;
    if (!userRaw) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }
    return new User(userRaw);
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = this.getAuthenticatedUser();

    if (DDB_TABLES.configurations) {
      const configsData = await ddb
        .get({
          TableName: DDB_TABLES.configurations,
          Key: { PK: Configurations.PK }
        })
        .catch(() => null);
      this.configurations = new Configurations(configsData || {});
      User.applyConfigurationPermissions(this.user, this.configurations);
    } else {
      this.configurations = new Configurations();
    }

    const httpMethod = String(
      this.httpMethod ||
        (this.event as any)?.requestContext?.http?.method ||
        (this.event as any)?.httpMethod ||
        (this.event as any)?.requestContext?.httpMethod ||
        ''
    ).toUpperCase();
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
      const canEdit =
        this.user.isAdministrator ||
        this.user.isManager ||
        this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
        this.user.hasPermission(AppPermission.FINANCES.PARENT);

      if (!canEdit) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required');
      }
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

    const serialized = JSON.parse(JSON.stringify(item));
    if (serialized.attachment) {
      delete serialized.attachment.ocrUrl;
    }

    await ddb.put({
      TableName: DDB_TABLES.documentInbox,
      Item: serialized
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
