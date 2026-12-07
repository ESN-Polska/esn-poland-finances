import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import {
  DocumentRecord,
  evaluateDocumentReconciliation,
  isDocumentNeedingCoding,
  isDocumentOverdue
} from '../models/accounting-document.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { syncDocumentRelations, syncDocumentToAdvances, syncDocumentToDelegations, syncDocumentToTransactions } from '../services/financesSync';
import { getWarsawTodayIso, resolveNbpEurRateBeforeDate, resolveNbpRateBeforeDate } from '../services/nbpExchangeRate';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { addIgnoredKsefNumber, hydrateLegacyKsefDocumentFromS3 } from '../services/ksefSyncService';
import { runDocumentAttachmentOcr } from '../services/documentOcrService';
import { cleanupRemovedAttachmentsFromS3, cleanupUnreferencedAttachmentsFromS3 } from '../services/attachmentCleanup';
import { matchesSearch, normalizeSearchText } from '../models/search.util';
import { paginateItems, parsePaginationParams } from '../utils/pagination';
import { signS3GetUrl } from '../services/s3SignedUrls';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox,
  requests: process.env.DDB_TABLE_financial_requests,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports,
  budgets: process.env.DDB_TABLE_annual_budgets || `${PROJECT}-${STAGE}-annual_budgets`,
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

    const httpMethod = String(
      this.httpMethod ||
        (this.event as any)?.requestContext?.http?.method ||
        (this.event as any)?.httpMethod ||
        (this.event as any)?.requestContext?.httpMethod ||
        ''
    ).toUpperCase();
    const isReadMethod = httpMethod === 'GET';

    const canViewFullDocs =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
      this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      this.user.hasPermission(AppPermission.FINANCES.ADVANCES);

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
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.DOCUMENTS)
    );
  }

  private async signDocumentAttachments(doc: DocumentRecord): Promise<DocumentRecord> {
    if (!Array.isArray(doc.attachments) || doc.attachments.length === 0) return doc;
    await Promise.all(
      doc.attachments.map(async (att) => {
        if (att?.s3Key) {
          try {
            att.url = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.s3Key);
          } catch {
            // Preserve existing url if presigning fails
          }
        }
        if (att?.ocrS3Key) {
          try {
            att.ocrUrl = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.ocrS3Key);
          } catch {
            // Ignore presign failure for cached OCR JSON
          }
        }
      })
    );
    return doc;
  }

  private isGrossCalculationMode(): boolean {
    return this.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  private getDocStatus(d: DocumentRecord): 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'DISCREPANCY' {
    return evaluateDocumentReconciliation(d, this.isGrossCalculationMode()).status;
  }

  private filterDocuments(records: DocumentRecord[], search: string): DocumentRecord[] {
    const q = this.queryParams || {};
    const typeFilter = String(q.type || 'ALL').toUpperCase();
    const statusFilter = String(q.status || 'ALL').toUpperCase();
    const extraFilter = String(q.extra || 'ALL').toUpperCase();
    const currencyFilter = String(q.currency || 'ALL').toUpperCase();
    const dateFrom = String(q.dateFrom || '').trim().substring(0, 10);
    const dateTo = String(q.dateTo || '').trim().substring(0, 10);

    let list = records;
    if (typeFilter === 'COST') {
      list = list.filter((d) => (d.documentType || 'COST') === 'COST');
    } else if (typeFilter === 'REVENUE') {
      list = list.filter((d) => d.documentType === 'REVENUE');
    }

    if (currencyFilter !== 'ALL') {
      list = list.filter((d) => (d.currency || 'PLN').toUpperCase() === currencyFilter);
    }

    if (statusFilter === 'PAID') {
      list = list.filter((d) => this.getDocStatus(d) === 'PAID');
    } else if (statusFilter === 'PARTIALLY_PAID') {
      list = list.filter((d) => this.getDocStatus(d) === 'PARTIALLY_PAID');
    } else if (statusFilter === 'DISCREPANCY') {
      list = list.filter((d) => this.getDocStatus(d) === 'DISCREPANCY');
    } else if (statusFilter === 'UNPAID') {
      list = list.filter((d) => this.getDocStatus(d) === 'UNPAID');
    } else if (statusFilter === 'UNPAID_WITH_DEADLINE') {
      list = list.filter((d) => {
        const st = this.getDocStatus(d);
        return (st === 'UNPAID' || st === 'PARTIALLY_PAID') && Boolean((d.paymentDeadline || '').trim());
      });
    } else if (statusFilter === 'OVERDUE') {
      const todayIso = getWarsawTodayIso();
      const isGross = this.isGrossCalculationMode();
      list = list.filter((d) => isDocumentOverdue(d, isGross, todayIso));
    }

    if (extraFilter === 'NEEDS_CODING') {
      list = list.filter((d) => isDocumentNeedingCoding(d));
    } else if (extraFilter === 'KSEF') {
      list = list.filter((d) => d.source === 'KSEF' || Boolean(d.ksefNumber));
    } else if (extraFilter === 'MANUAL') {
      list = list.filter((d) => d.source !== 'KSEF' && !d.ksefNumber);
    }

    if (dateFrom) {
      list = list.filter((d) => {
        const docDate = (d.issuedOn || d.saleDate || '').substring(0, 10);
        return Boolean(docDate) && docDate >= dateFrom;
      });
    }

    if (dateTo) {
      list = list.filter((d) => {
        const docDate = (d.issuedOn || d.saleDate || '').substring(0, 10);
        return Boolean(docDate) && docDate <= dateTo;
      });
    }

    const normalizedSearch = normalizeSearchText(search);
    if (!normalizedSearch) return list;

    return list.filter(
      (d) =>
        matchesSearch(d.invoiceNumber, normalizedSearch) ||
        matchesSearch(d.ksefNumber, normalizedSearch) ||
        matchesSearch(d.issuedBy, normalizedSearch) ||
        matchesSearch(d.issuedByTaxId, normalizedSearch) ||
        matchesSearch(d.issuedTo, normalizedSearch) ||
        matchesSearch(d.issuedToTaxId, normalizedSearch) ||
        matchesSearch(d.notes, normalizedSearch) ||
        matchesSearch(d.workingNotes, normalizedSearch) ||
        d.codeAllocations?.some(
          (a) =>
            matchesSearch(a.code || a.linkedCode, normalizedSearch) ||
            matchesSearch(a.description, normalizedSearch)
        )
    );
  }

  protected async getResources(forcedYear?: number): Promise<any> {
    const yearParam = forcedYear || (this.pathParameters as any)?.year || (this.queryParams as any)?.year || (this.pathParameters as any)?.id;
    const year = typeof yearParam === 'number' ? yearParam : parseInt(yearParam, 10);
    const fullView = this.hasFullDocumentView();
    const pagination = parsePaginationParams(this.queryParams);
    const exportAll = this.queryParams?.exportAll === '1' || this.queryParams?.exportAll === 'true';
    const skipSign = this.queryParams?.skipSign === 'true' || this.queryParams?.skipSign === '1';

    let records: DocumentRecord[];
    if (year && !isNaN(year)) {
      const items: any[] = await ddb.query({
        TableName: DDB_TABLES.documents,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': year },
        ScanIndexForward: false
      }).catch(() => []);
      records = (items || []).map((d: any) => new DocumentRecord(d));
    } else {
      const all = await ddb.scan({ TableName: DDB_TABLES.documents }).catch(() => []);
      records = (all || []).map((d: any) => new DocumentRecord(d));
    }

    if (!fullView) {
      records = records.filter((d) => d.documentType === 'REVENUE');
    }

    // One-time lazy recalculation of already-synced open-year KSeF XML docs for Rozliczenie charges/deposits
    const pendingHydration = records.filter(
      (r) =>
        Boolean(r.ksefXmlS3Key) &&
        !r.ksefSettlementChecked &&
        r.status !== 'CANCELLED' &&
        !this.configurations?.isYearClosed?.(r.year)
    );
    if (pendingHydration.length > 0) {
      const BATCH_SIZE = 10;
      for (let i = 0; i < pendingHydration.length; i += BATCH_SIZE) {
        const batch = pendingHydration.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map((r) =>
            hydrateLegacyKsefDocumentFromS3(r, { configurations: this.configurations }).catch(() => null)
          )
        );
      }
    }

    const sortDir = String(this.queryParams?.sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const mult = sortDir === 'asc' ? 1 : -1;

    records.sort((a, b) => {
      const dateA = (a.issuedOn || '').substring(0, 10);
      const dateB = (b.issuedOn || '').substring(0, 10);
      const dateCmp = dateA.localeCompare(dateB) * mult;
      if (dateCmp !== 0) return dateCmp;

      const nameA = (a.invoiceNumber || a.ksefNumber || '').trim();
      const nameB = (b.invoiceNumber || b.ksefNumber || '').trim();
      return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' }) * mult;
    });

    if (exportAll) {
      const filtered = this.filterDocuments(records, pagination.search || String(this.queryParams?.search || ''));
      if (skipSign) {
        return filtered;
      }
      return Promise.all(filtered.map((r) => this.signDocumentAttachments(r)));
    }

    if (pagination.enabled) {
      const filtered = this.filterDocuments(records, pagination.search);
      const result = paginateItems(filtered, pagination);
      if (!skipSign) {
        result.items = await Promise.all(result.items.map((r) => this.signDocumentAttachments(r)));
      }
      return result;
    }

    if (skipSign) {
      return records;
    }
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

    const forceRefresh = this.queryParams?.refreshXml === '1' || this.queryParams?.refreshXml === 'true';
    await hydrateLegacyKsefDocumentFromS3(record, {
      configurations: this.configurations,
      forceRefresh
    }).catch(() => {});

    return this.signDocumentAttachments(record);
  }

  protected async postResources(): Promise<any> {
    return this.postResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async postResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const routeKey = (this.event as any)?.routeKey || '';
    const pathParamId = (this.pathParameters as any)?.id;
    const isOcr = rawPath.endsWith('/ocr') || routeKey.endsWith('/ocr') || pathParamId === 'ocr';

    if (isOcr) {
      return this.handleOcrRequest();
    }
    return this.putResource();
  }

  private async handleOcrRequest(): Promise<any> {
    const docId = String(this.body?.docId || '').trim();
    const s3Key = String(this.body?.s3Key || '').trim();
    const fileId = this.body?.fileId ? String(this.body.fileId).trim() : undefined;
    const fileName = this.body?.fileName ? String(this.body.fileName).trim() : undefined;
    const contentType = this.body?.contentType ? String(this.body.contentType).trim() : undefined;
    const forceRefresh = Boolean(this.body?.forceRefresh);
    const jobId = this.body?.jobId ? String(this.body.jobId).trim() : undefined;

    let existingDoc: DocumentRecord | null = null;
    if (docId) {
      const rawDoc = await ddb.get({ TableName: DDB_TABLES.documents, Key: { id: docId } }).catch(() => null);
      if (rawDoc) {
        existingDoc = new DocumentRecord(rawDoc);
      }
    }

    const matchedAtt = existingDoc?.attachments?.find(
      (a) => (s3Key && a.s3Key === s3Key) || (fileId && a.fileId === fileId)
    );
    const resolvedS3Key = s3Key || matchedAtt?.s3Key || '';
    if (!resolvedS3Key) {
      this.returnStatusCode = 400;
      throw new HandledError('s3Key is required for OCR');
    }
    const allowedPrefix = `documents/${STAGE}/`;
    const allowedReceiptsPrefix = `receipts/${STAGE}/`;
    const matchesExistingAttachment = Boolean(matchedAtt && matchedAtt.s3Key === resolvedS3Key);
    if (
      !matchesExistingAttachment &&
      !resolvedS3Key.startsWith(allowedPrefix) &&
      !resolvedS3Key.startsWith(allowedReceiptsPrefix)
    ) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - OCR key outside allowed stage folder');
    }

    const ocrResult = await runDocumentAttachmentOcr({
      bucket: S3_BUCKET_MEDIA,
      s3Key: resolvedS3Key,
      fileId: fileId || matchedAtt?.fileId,
      fileName: fileName || matchedAtt?.fileName || matchedAtt?.name,
      contentType: contentType || matchedAtt?.contentType,
      existingOcrS3Key: matchedAtt?.ocrS3Key,
      forceRefresh,
      jobId,
      // Keep well below API Gateway HTTP API's 30s integration timeout; client resumes with jobId
      maxAsyncWaitMs: 12000
    });

    if (
      !ocrResult.inProgress &&
      existingDoc &&
      matchedAtt &&
      ocrResult.ocrS3Key &&
      matchedAtt.ocrS3Key !== ocrResult.ocrS3Key
    ) {
      matchedAtt.ocrS3Key = ocrResult.ocrS3Key;
      existingDoc.updatedAt = new Date().toISOString();
      await ddb.put({ TableName: DDB_TABLES.documents, Item: existingDoc }).catch(() => {});
    }

    return ocrResult;
  }

  protected async putResource(): Promise<any> {
    const rawInvoiceNum = String(this.body?.invoiceNumber || '').trim();
    const rawIssuedOn = String(this.body?.issuedOn || '').trim();
    const rawGross = this.body?.grossAmount;
    const bodyErrors: string[] = [];
    if (!rawInvoiceNum) {
      bodyErrors.push('invoiceNumber is required');
    }
    if (!rawIssuedOn || !/^\d{4}-\d{2}-\d{2}/.test(rawIssuedOn)) {
      bodyErrors.push('issuedOn is required (YYYY-MM-DD)');
    }
    if (
      rawGross === undefined ||
      rawGross === null ||
      String(rawGross).trim() === '' ||
      !Number.isFinite(Number(rawGross))
    ) {
      bodyErrors.push('grossAmount is required');
    }
    if (bodyErrors.length > 0) {
      this.returnStatusCode = 400;
      throw new HandledError(`Validation errors: ${bodyErrors.join('; ')}`);
    }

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

    assertYearOpenForMutation(this.configurations, doc.year);

    const existing = await ddb.get({
      TableName: DDB_TABLES.documents,
      Key: { id: doc.id }
    }).catch(() => null);
    const existingDoc = existing ? new DocumentRecord(existing) : null;
    if (existingDoc?.year && existingDoc.year !== doc.year) {
      assertYearOpenForMutation(this.configurations, existingDoc.year);
    }

    const manualRateOverride =
      Boolean(this.body?.manualExchangeRate) ||
      (doc.exchangeRate !== undefined &&
        existingDoc?.exchangeRate !== undefined &&
        Math.abs(doc.exchangeRate - existingDoc.exchangeRate) > 1e-6);

    if (doc.originalCurrency) {
      doc.currency = 'PLN';
      const baseDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
      const prevBaseDate = existingDoc ? (existingDoc.saleDate || existingDoc.issuedOn || '').substring(0, 10) : '';
      const needsResolve =
        !manualRateOverride &&
        (!doc.exchangeRate ||
          !doc.exchangeDate ||
          (existingDoc &&
            (existingDoc.originalCurrency !== doc.originalCurrency ||
              (prevBaseDate !== baseDate && doc.exchangeDate === existingDoc.exchangeDate))));

      if (needsResolve && baseDate) {
        const nbp = await resolveNbpRateBeforeDate(doc.originalCurrency, baseDate);
        if (nbp) {
          doc.exchangeRate = nbp.rate;
          doc.exchangeDate = nbp.date;
        }
      }

      if (doc.exchangeRate && doc.exchangeRate > 0 && doc.originalGrossAmount !== undefined) {
        doc.grossAmount = Math.round(doc.originalGrossAmount * doc.exchangeRate * 100) / 100;
        doc.vatAmount = Math.round((doc.originalVatAmount || 0) * doc.exchangeRate * 100) / 100;
        doc.netAmount = Math.round((doc.grossAmount - doc.vatAmount) * 100) / 100;
      }
    } else if ((doc.currency || 'PLN').toUpperCase() === 'EUR') {
      const baseDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
      const prevBaseDate = existingDoc ? (existingDoc.saleDate || existingDoc.issuedOn || '').substring(0, 10) : '';
      const needsResolve =
        !manualRateOverride &&
        (!doc.exchangeRate ||
          !doc.exchangeDate ||
          (existingDoc &&
            (existingDoc.currency !== 'EUR' ||
              (prevBaseDate !== baseDate && doc.exchangeDate === existingDoc.exchangeDate))));

      if (needsResolve && baseDate) {
        const nbp = await resolveNbpEurRateBeforeDate(baseDate);
        if (nbp) {
          doc.exchangeRate = nbp.rate;
          doc.exchangeDate = nbp.date;
        }
      }
    } else {
      doc.exchangeRate = undefined;
      doc.exchangeDate = undefined;
      doc.originalCurrency = '';
      doc.originalGrossAmount = undefined;
      doc.originalVatAmount = undefined;
      doc.originalNetAmount = undefined;
    }

    if (existingDoc) {
      doc.linkedCompensations = existingDoc.linkedCompensations || [];
      doc.compensatedAmount = existingDoc.compensatedAmount || 0;
    }

    const hasRelationChanges =
      JSON.stringify(existingDoc?.documentRelations || []) !== JSON.stringify(doc.documentRelations || []) ||
      Boolean(existingDoc?.correctionGroupId) ||
      (existingDoc?.correctionGroupMembers?.length || 0) > 0 ||
      (doc.documentRelations || []).length > 0;

    if (hasRelationChanges) {
      try {
        const updatedSelf = await syncDocumentRelations(ddb, DDB_TABLES, existingDoc, doc, {
          configurations: this.configurations
        });
        if (updatedSelf) {
          Object.assign(doc, updatedSelf);
        }
      } catch (err: any) {
        if (err instanceof HandledError) {
          this.returnStatusCode = err.message.startsWith('Forbidden') ? 403 : 400;
        }
        throw err;
      }
    } else {
      await ddb.put({
        TableName: DDB_TABLES.documents,
        Item: doc
      });
    }

    await Promise.all([
      syncDocumentToTransactions(ddb, DDB_TABLES, existingDoc, doc),
      syncDocumentToAdvances(ddb, DDB_TABLES, existingDoc, doc),
      syncDocumentToDelegations(ddb, DDB_TABLES, existingDoc, doc)
    ]);

    if (existingDoc) {
      await cleanupRemovedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        prevRecord: existingDoc,
        nextRecord: doc,
        configurations: this.configurations,
        excludeDocumentId: doc.id
      }).catch((err) => {
        console.warn('Failed to cleanup removed document attachments from S3', { id: doc.id, err });
      });
    }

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

    if (existing?.year) {
      assertYearOpenForMutation(this.configurations, existing.year);
    }

    if (existing) {
      const existingRecord = new DocumentRecord(existing);
      if ((existingRecord.linkedCompensations || []).length > 0) {
        this.returnStatusCode = 400;
        throw new HandledError('Cannot delete document linked to active compensations. Edit or delete the compensation first.');
      }
      if ((existingRecord.documentRelations || []).length > 0) {
        try {
          await syncDocumentRelations(ddb, DDB_TABLES, existingRecord, null, {
            configurations: this.configurations
          });
        } catch (err: any) {
          if (err instanceof HandledError) {
            this.returnStatusCode = err.message.startsWith('Forbidden') ? 403 : 400;
          }
          throw err;
        }
      }
    }

    await ddb.delete({
      TableName: DDB_TABLES.documents,
      Key: { id }
    });

    if (existing) {
      const deletedDoc = new DocumentRecord(existing);
      await Promise.all([
        syncDocumentToTransactions(ddb, DDB_TABLES, deletedDoc, null),
        syncDocumentToAdvances(ddb, DDB_TABLES, deletedDoc, null),
        syncDocumentToDelegations(ddb, DDB_TABLES, deletedDoc, null)
      ]);
    }

    if (existing?.ksefNumber) {
      await addIgnoredKsefNumber(existing.ksefNumber).catch((err) => {
        console.error('Failed to add deleted KSeF number to ignore list', err);
      });
    }

    if (existing?.attachments?.length) {
      await cleanupUnreferencedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        attachments: existing.attachments,
        configurations: this.configurations,
        excludeDocumentId: id
      }).catch((err) => {
        console.warn('Failed to cleanup deleted document attachments from S3', { id, err });
      });
    }

    return { success: true, deletedId: id };
  }
}
