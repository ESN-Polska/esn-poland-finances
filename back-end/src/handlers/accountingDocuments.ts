import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { syncDocumentToTransactions } from '../services/financesSync';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();
const s3 = new S3();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new AccountingDocumentsRC(ev, cb).handleRequest();

class AccountingDocumentsRC extends ResourceController {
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
      const configsData = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      }).catch(() => null);
      this.configurations = new Configurations(configsData || {});
      User.applyConfigurationPermissions(this.user, this.configurations);
    } else {
      this.configurations = new Configurations();
    }

    const httpMethod = (this.event as any)?.httpMethod || (this.event as any)?.requestContext?.httpMethod || 'GET';
    const isReadMethod = httpMethod === 'GET';

    const canViewFullDocs =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.DOCUMENTS);

    const canViewSectionsOnly =
      !canViewFullDocs &&
      isReadMethod &&
      this.user.hasPermission(AppPermission.FINANCES.SECTIONS);

    if (!canViewFullDocs && !canViewSectionsOnly) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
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

  private hasFullDocumentView(): boolean {
    if (!this.user) return false;
    return (
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.DOCUMENTS)
    );
  }

  private async signDocumentAttachments(doc: DocumentRecord): Promise<DocumentRecord> {
    if (!Array.isArray(doc.attachments) || doc.attachments.length === 0) return doc;
    await Promise.all(
      doc.attachments.map(async (att) => {
        if (att?.s3Key) {
          try {
            att.url = (await s3.signedURLGet(S3_BUCKET_MEDIA, att.s3Key)).url;
          } catch {
            // Preserve existing url if presigning fails
          }
        }
      })
    );
    return doc;
  }

  protected async getResources(forcedYear?: number): Promise<any> {
    const yearParam = forcedYear || (this.pathParameters as any)?.year || (this.queryParams as any)?.year || (this.pathParameters as any)?.id;
    const year = typeof yearParam === 'number' ? yearParam : parseInt(yearParam, 10);
    const fullView = this.hasFullDocumentView();

    let records: DocumentRecord[];
    if (year && !isNaN(year)) {
      const items: any[] = await ddb.query({
        TableName: DDB_TABLES.documents,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': year }
      }).catch(() => []);
      records = (items || []).map((d: any) => new DocumentRecord(d));
    } else {
      const all = await ddb.scan({ TableName: DDB_TABLES.documents }).catch(() => []);
      records = (all || []).map((d: any) => new DocumentRecord(d));
    }

    if (!fullView) {
      records = records.filter((d) => d.documentType === 'REVENUE');
    }

    records.sort((a, b) => {
      const dateA = (a.issuedOn || '').substring(0, 10);
      const dateB = (b.issuedOn || '').substring(0, 10);
      const dateCmp = dateB.localeCompare(dateA);
      if (dateCmp !== 0) return dateCmp;

      const nameA = (a.invoiceNumber || a.ksefNumber || '').trim();
      const nameB = (b.invoiceNumber || b.ksefNumber || '').trim();
      return nameB.localeCompare(nameA, undefined, { numeric: true, sensitivity: 'base' });
    });

    return Promise.all(records.map((r) => this.signDocumentAttachments(r)));
  }

  protected async getResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      return this.getResources();
    }

    const year = parseInt(id, 10);
    if (!isNaN(year) && year >= 2000 && year <= 2100 && /^\d{4}$/.test(id)) {
      return this.getResources(year);
    }

    const doc = await ddb.get({
      TableName: DDB_TABLES.documents,
      Key: { id }
    }).catch(() => null);

    if (!doc) {
      this.returnStatusCode = 404;
      throw new HandledError('Document not found');
    }
    const record = new DocumentRecord(doc);
    if (!this.hasFullDocumentView() && record.documentType !== 'REVENUE') {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }
    return this.signDocumentAttachments(record);
  }

  protected async postResources(): Promise<any> {
    return this.putResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async postResource(): Promise<any> {
    return this.putResource();
  }

  protected async putResource(): Promise<any> {
    const doc = new DocumentRecord(this.body);
    if (!doc.id) {
      doc.id = `doc_${Date.now()}`;
    }
    doc.updatedAt = new Date().toISOString();

    const errors = doc.validate();
    if (errors.length > 0) {
      this.returnStatusCode = 400;
      throw new HandledError(`Validation errors: ${errors.join('; ')}`);
    }

    const existing = await ddb.get({
      TableName: DDB_TABLES.documents,
      Key: { id: doc.id }
    }).catch(() => null);

    await ddb.put({
      TableName: DDB_TABLES.documents,
      Item: doc
    });

    await syncDocumentToTransactions(
      ddb,
      DDB_TABLES,
      existing ? new DocumentRecord(existing) : null,
      doc
    );

    return doc;
  }

  protected async deleteResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Document ID required');
    }

    const existing = await ddb.get({
      TableName: DDB_TABLES.documents,
      Key: { id }
    }).catch(() => null);

    await ddb.delete({
      TableName: DDB_TABLES.documents,
      Key: { id }
    });

    if (existing) {
      await syncDocumentToTransactions(ddb, DDB_TABLES, new DocumentRecord(existing), null);
    }

    if (existing && (existing.ksefNumber || existing.source === 'KSEF')) {
      const syncState = await ddb.get({
        TableName: DDB_TABLES.subledgers,
        Key: { id: 'ksef_sync_state' }
      }).catch(() => null);

      if (syncState) {
        delete syncState.lastWatermarkSubject1;
        delete syncState.lastWatermarkSubject2;
        delete syncState.lastWatermarkSubject3;
        syncState.updatedAt = new Date().toISOString();
        await ddb.put({
          TableName: DDB_TABLES.subledgers,
          Item: syncState
        }).catch(() => {});
      }
    }

    return { success: true, deletedId: id };
  }
}
