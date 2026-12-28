import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import {
  DocumentRecord,
  filterDocumentRecords
} from '../models/accounting-document.model';
import { resolveGrantDocumentBaseAmount } from '../models/grant-execution.util';
import { AppPermission, Configurations, FISCAL_YEAR_MAX, FISCAL_YEAR_MIN } from '../models/configurations.model';
import {
  assertNoSettledGrantLinksOnDelete,
  validateAndPrepareEntityGrantAllocations
} from '../services/grantBackendHelper';
import { User } from '../models/user.model';
import {
  syncDocumentRelations,
  syncDocumentToAdvances,
  syncDocumentToCompensations,
  syncDocumentToDelegations,
  syncDocumentToTransactions
} from '../services/financesSync';
import { getWarsawTodayIso, resolveNbpEurRateBeforeDate, resolveNbpRateBeforeDate } from '../services/nbpExchangeRate';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { invalidateBudgetExecutionCache } from '../services/budgetExecutionCache';
import { addIgnoredKsefNumber, hydrateLegacyKsefDocumentFromS3 } from '../services/ksefSyncService';
import {
  buildOcrCacheKey,
  runDocumentAttachmentOcr,
  signOcrJobToken,
  verifyOcrJobToken
} from '../services/documentOcrService';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';
import {
  cleanupRemovedAttachmentsFromS3,
  cleanupUnreferencedAttachmentsFromS3,
  documentContainsS3Key,
  fiscalReportContainsS3Key,
  inboxItemContainsS3Key,
  isS3KeyUploadedByUser,
  subledgerContainsS3Key
} from '../services/attachmentCleanup';
import {
  assertFinancesWriteAccess,
  canAccessFinancesSubtab,
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  hasFinancesViewAllAccess,
  hasFinancesWriteAccess,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { getJwtSecret } from '../services/jwtAuth';
import { paginateItems, parsePaginationParams } from '../utils/pagination';
import { handleSetEntityFlag } from '../utils/flagUpdate';
import { signS3GetUrl } from '../services/s3SignedUrls';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox || `${PROJECT}-${STAGE}-document_inbox`,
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

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';

    const canViewFullDocs =
      hasFinancesViewAllAccess(this.user) ||
      canAccessFinancesSubtab(this.user, 'DOCUMENTS') ||
      this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      this.user.hasPermission(AppPermission.FINANCES.LINKS) ||
      this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      this.user.hasPermission(AppPermission.FINANCES.GRANTS) ||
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
      assertFinancesWriteAccess(this.user, {
        scope: 'DOCUMENTS',
        onStatusCode: status => {
          this.returnStatusCode = status;
        }
      });
    }
  }

  private hasFullDocumentView(): boolean {
    if (!this.user) return false;
    return hasFinancesViewAllAccess(this.user) || canAccessFinancesSubtab(this.user, 'DOCUMENTS');
  }

  private canViewDocumentRecord(doc: DocumentRecord): boolean {
    if (this.hasFullDocumentView()) return true;
    const user = this.user;
    if (!user) return false;
    if (
      user.hasPermission(AppPermission.FINANCES.GRANTS) &&
      doc.documentType === 'COST' &&
      Array.isArray(doc.grantAllocations) &&
      doc.grantAllocations.length > 0
    ) {
      return true;
    }
    const canViewRevenue =
      user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      user.hasPermission(AppPermission.FINANCES.LINKS) ||
      user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
      user.hasPermission(AppPermission.FINANCES.SECTIONS);
    return canViewRevenue && doc.documentType === 'REVENUE';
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

  private filterDocuments(records: DocumentRecord[], search: string): DocumentRecord[] {
    const q = this.queryParams || {};
    return filterDocumentRecords(records, {
      type: q.type,
      status: q.status,
      extra: q.extra,
      currency: q.currency,
      flaggedOnly: q.flaggedOnly === '1' || q.flaggedOnly === 'true',
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      amountFrom: q.amountFrom,
      amountTo: q.amountTo,
      search,
      isGrossMode: this.isGrossCalculationMode(),
      todayIso: getWarsawTodayIso()
    });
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
      records = records.filter((d) => this.canViewDocumentRecord(d));
    }

    const hasExportCapability = Boolean(
      this.user?.isAdministrator ||
        this.user?.isManager ||
        this.user?.isAuditor ||
        this.user?.hasPermission(AppPermission.FINANCES.PARENT) ||
        this.user?.hasPermission(AppPermission.FINANCES.EXPORT)
    );

    if (exportAll && !hasExportCapability) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - FINANCES.EXPORT permission required');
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
      const result = paginateItems(filtered, pagination, records.length);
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
    if (!isNaN(year) && year >= FISCAL_YEAR_MIN && year <= FISCAL_YEAR_MAX && /^\d{4}$/.test(id)) {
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
    if (!this.canViewDocumentRecord(record)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    // Only permit explicit XML re-hydration writes when requested by a user with finances write access
    const forceRefresh = this.queryParams?.refreshXml === '1' || this.queryParams?.refreshXml === 'true';
    if (forceRefresh && this.user && hasFinancesWriteAccess(this.user) && !this.configurations?.isYearClosed?.(record.year)) {
      const hydration = await hydrateLegacyKsefDocumentFromS3(record, {
        configurations: this.configurations,
        forceRefresh: true
      }).catch(() => ({ record, updated: false }));
      if (hydration?.updated) {
        await invalidateBudgetExecutionCache(ddb, DDB_TABLES, this.getDocumentAffectedYears(record));
      }
    }

    return this.signDocumentAttachments(record);
  }

  private getDocumentAffectedYears(doc?: Pick<DocumentRecord, 'year' | 'saleDate'> | null): Array<number | undefined> {
    if (!doc) return [];
    const saleYearMatch = String(doc.saleDate || '').match(/^(\d{4})-/);
    const saleYear = saleYearMatch ? parseInt(saleYearMatch[1], 10) : undefined;
    return [
      doc.year - 1,
      doc.year,
      doc.year + 1,
      saleYear ? saleYear - 1 : undefined,
      saleYear,
      saleYear ? saleYear + 1 : undefined
    ];
  }

  protected async postResources(): Promise<any> {
    return this.postResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async patchResources(): Promise<any> {
    return this.patchResource();
  }

  protected async patchResource(): Promise<any> {
    return handleSetEntityFlag({
      ddb,
      tableName: DDB_TABLES.documents,
      configurations: this.configurations,
      id: (this.pathParameters as any)?.id,
      body: this.body,
      notFoundMessage: 'Document not found',
      setReturnStatusCode: (code) => {
        this.returnStatusCode = code;
      }
    });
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
    const inboxId = String(this.body?.inboxId || '').trim();
    const fiscalReportId = String(this.body?.fiscalReportId || '').trim();
    const subledgerId = String(this.body?.subledgerId || '').trim();
    const s3Key = String(this.body?.s3Key || '').trim();
    const fileId = this.body?.fileId ? String(this.body.fileId).trim() : undefined;
    const fileName = this.body?.fileName ? String(this.body.fileName).trim() : undefined;
    const contentType = this.body?.contentType ? String(this.body.contentType).trim() : undefined;
    const forceRefresh = Boolean(this.body?.forceRefresh);
    const rawJobToken = this.body?.jobId ? String(this.body.jobId).trim() : undefined;

    let existingDoc: DocumentRecord | null = null;
    if (docId) {
      const rawDoc = await ddb.get({ TableName: DDB_TABLES.documents, Key: { id: docId } }).catch(() => null);
      if (rawDoc) {
        existingDoc = new DocumentRecord(rawDoc);
      }
    }

    const attByS3Key = s3Key
      ? existingDoc?.attachments?.find((a) => a.s3Key === s3Key)
      : undefined;
    const attByFileId = fileId
      ? existingDoc?.attachments?.find((a) => a.fileId === fileId)
      : undefined;

    if (s3Key && fileId && attByFileId && attByFileId.s3Key && attByFileId.s3Key !== s3Key) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - fileId does not match the provided s3Key');
    }

    const matchedAtt = s3Key ? attByS3Key : attByFileId;
    const rawResolvedS3Key = String(s3Key || matchedAtt?.s3Key || '').trim();
    if (!rawResolvedS3Key) {
      this.returnStatusCode = 400;
      throw new HandledError('s3Key is required for OCR');
    }
    if (rawResolvedS3Key.includes('..') || rawResolvedS3Key.includes('\\')) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - invalid OCR s3Key');
    }
    const resolvedS3Key = rawResolvedS3Key.replace(/^\/+/, '');
    const allowedPrefix = `documents/${STAGE}/`;
    const allowedReceiptsPrefix = `receipts/${STAGE}/`;
    if (!resolvedS3Key.startsWith(allowedPrefix) && !resolvedS3Key.startsWith(allowedReceiptsPrefix)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - invalid OCR s3Key prefix');
    }
    const matchesExistingAttachment = Boolean(matchedAtt && matchedAtt.s3Key === resolvedS3Key);

    let matchesInboxAttachment = false;
    if (!matchesExistingAttachment && inboxId && DDB_TABLES.documentInbox) {
      const rawInbox = await ddb.get({ TableName: DDB_TABLES.documentInbox, Key: { id: inboxId } }).catch(() => null);
      if (rawInbox && inboxItemContainsS3Key(rawInbox, resolvedS3Key)) {
        matchesInboxAttachment = true;
      }
    }

    let matchesFiscalAttachment = false;
    let matchedFiscalYear: number | undefined;
    let matchedFiscalHasOcr = false;
    if (!matchesExistingAttachment && !matchesInboxAttachment && fiscalReportId && DDB_TABLES.fiscalReports) {
      const rawFiscal = await ddb
        .get({ TableName: DDB_TABLES.fiscalReports, Key: { id: fiscalReportId } })
        .catch(() => null);
      if (rawFiscal && fiscalReportContainsS3Key(rawFiscal, resolvedS3Key)) {
        matchesFiscalAttachment = true;
        matchedFiscalYear = Number(rawFiscal.year) || undefined;
        matchedFiscalHasOcr = Boolean(
          (rawFiscal.reportAttachment?.s3Key === resolvedS3Key && rawFiscal.reportAttachment?.ocrS3Key) ||
            (Array.isArray(rawFiscal.dailyReports) &&
              rawFiscal.dailyReports.some(
                (dr: any) => dr?.reportAttachment?.s3Key === resolvedS3Key && dr?.reportAttachment?.ocrS3Key
              ))
        );
      }
    }

    let matchesSubledgerAttachment = false;
    let matchedSubledgerYear: number | undefined;
    let matchedSubledgerHasOcr = false;
    if (
      !matchesExistingAttachment &&
      !matchesInboxAttachment &&
      !matchesFiscalAttachment &&
      subledgerId &&
      DDB_TABLES.subledgers
    ) {
      const rawSubledger = await ddb
        .get({ TableName: DDB_TABLES.subledgers, Key: { id: subledgerId } })
        .catch(() => null);
      if (rawSubledger && subledgerContainsS3Key(rawSubledger, resolvedS3Key)) {
        matchesSubledgerAttachment = true;
        matchedSubledgerYear = Number(rawSubledger.year) || undefined;
        const subAtts = [
          rawSubledger.delegationFormAttachment,
          ...(rawSubledger.ticketAttachments || []),
          ...(rawSubledger.otherReceipts || []),
          ...(rawSubledger.attachments || []),
          ...((rawSubledger.months || []).flatMap((m: any) => [
            m?.plnStatementAttachment,
            m?.eurStatementAttachment
          ]))
        ];
        matchedSubledgerHasOcr = subAtts.some((a: any) => a?.s3Key === resolvedS3Key && a?.ocrS3Key);
      }
    }

    const uploadedByCaller = Boolean(this.user?.userId && isS3KeyUploadedByUser(resolvedS3Key, STAGE, this.user.userId));
    const isAdmin = Boolean(this.user?.isAdministrator);

    if (
      !matchesExistingAttachment &&
      !matchesInboxAttachment &&
      !matchesFiscalAttachment &&
      !matchesSubledgerAttachment &&
      !uploadedByCaller &&
      !isAdmin
    ) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - OCR key must belong to a finance document, inbox item, fiscal report, subledger, or current user upload');
    }

    const hmacSecret = await getJwtSecret();
    let verifiedJobId: string | undefined;
    if (rawJobToken) {
      const extracted = verifyOcrJobToken(rawJobToken, resolvedS3Key, hmacSecret);
      if (!extracted) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - OCR jobId does not match the requested s3Key');
      }
      verifiedJobId = extracted;
    }

    if (existingDoc && matchedAtt && matchesExistingAttachment && (forceRefresh || !matchedAtt.ocrS3Key)) {
      assertYearOpenForMutation(this.configurations, existingDoc.year, (s) => {
        this.returnStatusCode = s;
      });
    } else if (matchesFiscalAttachment && matchedFiscalYear && (forceRefresh || !matchedFiscalHasOcr)) {
      assertYearOpenForMutation(this.configurations, matchedFiscalYear, (s) => {
        this.returnStatusCode = s;
      });
    } else if (matchesSubledgerAttachment && matchedSubledgerYear && (forceRefresh || !matchedSubledgerHasOcr)) {
      assertYearOpenForMutation(this.configurations, matchedSubledgerYear, (s) => {
        this.returnStatusCode = s;
      });
    }

    let ocrResult: any;
    try {
      ocrResult = await runDocumentAttachmentOcr({
        bucket: S3_BUCKET_MEDIA,
        s3Key: resolvedS3Key,
        fileId: fileId || matchedAtt?.fileId,
        fileName: fileName || matchedAtt?.fileName || matchedAtt?.name,
        contentType: contentType || matchedAtt?.contentType,
        existingOcrS3Key: matchesExistingAttachment ? matchedAtt?.ocrS3Key : undefined,
        forceRefresh,
        jobId: verifiedJobId,
        // Keep well below API Gateway HTTP API's 30s integration timeout; client resumes with signed jobId
        maxAsyncWaitMs: 12000
      });
    } catch (err: any) {
      await writeAuditLog(ddb, {
        level: 'ERROR',
        category: 'OCR',
        action: 'DOCUMENT_OCR_FAILED',
        summary: `OCR failed for ${fileName || matchedAtt?.fileName || resolvedS3Key}: ${String(err?.message || err).slice(0, 180)}`,
        actor: this.user,
        entityType: existingDoc ? 'DOCUMENT' : 'ATTACHMENT',
        entityId: existingDoc?.id || resolvedS3Key,
        event: this.event,
        logsConfig: this.configurations?.logsConfig,
        metadata: { forceRefresh }
      });
      throw err;
    }

    if (!ocrResult.inProgress && !ocrResult.fromCache) {
      await writeAuditLog(ddb, {
        level: 'INFO',
        category: 'OCR',
        action: 'DOCUMENT_OCR_COMPLETED',
        summary: `OCR completed for ${fileName || matchedAtt?.fileName || resolvedS3Key}`,
        actor: this.user,
        entityType: existingDoc ? 'DOCUMENT' : 'ATTACHMENT',
        entityId: existingDoc?.id || resolvedS3Key,
        event: this.event,
        logsConfig: this.configurations?.logsConfig,
        metadata: { forceRefresh, tokenCount: Array.isArray(ocrResult.tokens) ? ocrResult.tokens.length : undefined }
      });
    }

    if (ocrResult.inProgress && ocrResult.jobId) {
      ocrResult.jobId = signOcrJobToken(ocrResult.jobId, resolvedS3Key, hmacSecret);
    }

    if (
      !ocrResult.inProgress &&
      existingDoc &&
      matchedAtt &&
      matchesExistingAttachment &&
      ocrResult.ocrS3Key &&
      matchedAtt.ocrS3Key !== ocrResult.ocrS3Key
    ) {
      assertYearOpenForMutation(this.configurations, existingDoc.year, (s) => {
        this.returnStatusCode = s;
      });
      matchedAtt.ocrS3Key = ocrResult.ocrS3Key;
      existingDoc.updatedAt = new Date().toISOString();
      await ddb.put({ TableName: DDB_TABLES.documents, Item: existingDoc }).catch(() => {});
    }

    return ocrResult;
  }

  private async assertValidIncomingDocumentKeys(
    doc: DocumentRecord,
    existingDoc: DocumentRecord | null
  ): Promise<void> {
    const canAttachAnyStageKey = Boolean(this.user?.isAdministrator || this.user?.isManager);
    const callerUserId = this.user?.userId || '';
    let cachedInboxItems: any[] | null = null;
    const inboxContainsKey = async (key: string): Promise<boolean> => {
      if (!DDB_TABLES.documentInbox) return false;
      const hintInboxId = String((this.body as any)?.inboxId || (this.body as any)?.sourceInboxId || '').trim();
      if (hintInboxId) {
        const hinted = await ddb
          .get({ TableName: DDB_TABLES.documentInbox, Key: { id: hintInboxId } })
          .catch(() => null);
        if (hinted && inboxItemContainsS3Key(hinted, key)) return true;
      }
      if (!cachedInboxItems) {
        cachedInboxItems = await ddb
          .scan({ TableName: DDB_TABLES.documentInbox })
          .catch(() => []);
      }
      return (cachedInboxItems || []).some((item) => inboxItemContainsS3Key(item, key));
    };

    const assertPrimaryKey = async (rawKey: string | undefined): Promise<string> => {
      const trimmed = String(rawKey || '').trim();
      if (!trimmed) return '';
      if (trimmed.includes('..') || trimmed.includes('\\')) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid attachment s3Key');
      }
      const key = trimmed.replace(/^\/+/, '');
      if (existingDoc && (documentContainsS3Key(existingDoc, trimmed) || documentContainsS3Key(existingDoc, key))) {
        return key;
      }
      if (!key.startsWith(`documents/${STAGE}/`)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid attachment s3Key');
      }
      const uploadedByCaller = Boolean(callerUserId && isS3KeyUploadedByUser(key, STAGE, callerUserId));
      if (!canAttachAnyStageKey && !uploadedByCaller && !(await inboxContainsKey(key))) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - attachment key does not belong to the authenticated user or document inbox');
      }
      return key;
    };

    if (doc.ksefXmlS3Key) {
      await assertPrimaryKey(doc.ksefXmlS3Key);
    }

    for (const att of doc.attachments || []) {
      const cleanS3Key = await assertPrimaryKey(att?.s3Key);
      const rawOcrKey = String(att?.ocrS3Key || '').trim();
      if (!rawOcrKey) continue;
      if (rawOcrKey.includes('..') || rawOcrKey.includes('\\')) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid OCR cache s3Key');
      }
      const cleanOcrKey = rawOcrKey.replace(/^\/+/, '');
      if (
        existingDoc &&
        (documentContainsS3Key(existingDoc, rawOcrKey) || documentContainsS3Key(existingDoc, cleanOcrKey))
      ) {
        continue;
      }
      const isExistingReceiptS3Key = Boolean(
        cleanS3Key &&
          cleanS3Key.startsWith(`receipts/${STAGE}/`) &&
          existingDoc &&
          documentContainsS3Key(existingDoc, cleanS3Key)
      );
      const allowedOcrPrefix =
        cleanOcrKey.startsWith(`ocr-cache/documents/${STAGE}/`) ||
        (isExistingReceiptS3Key && cleanOcrKey.startsWith(`ocr-cache/receipts/${STAGE}/`));
      if (!allowedOcrPrefix) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid OCR cache s3Key');
      }
      if (!cleanS3Key || cleanOcrKey !== buildOcrCacheKey(cleanS3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - OCR cache s3Key does not match attachment s3Key');
      }
    }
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

    assertYearOpenForMutation(this.configurations, doc.year, (s) => {
      this.returnStatusCode = s;
    });

    const existing = await ddb.get({
      TableName: DDB_TABLES.documents,
      Key: { id: doc.id }
    }).catch(() => null);
    const existingDoc = existing ? new DocumentRecord(existing) : null;
    if (existingDoc?.year && existingDoc.year !== doc.year) {
      assertYearOpenForMutation(this.configurations, existingDoc.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    await this.assertValidIncomingDocumentKeys(doc, existingDoc);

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

    const isActiveStatus = (st?: string) => st !== 'CANCELLED' && st !== 'DRAFT';
    const prevAdvId = existingDoc?.paymentOrigin === 'ADVANCE'
      ? String(existingDoc.linkedAdvanceId || existingDoc.advanceId || '').trim()
      : '';
    const nextAdvId = doc.paymentOrigin === 'ADVANCE'
      ? String(doc.linkedAdvanceId || doc.advanceId || '').trim()
      : '';

    if (prevAdvId && prevAdvId !== nextAdvId) {
      const prevAdvRaw = await ddb
        .get({ TableName: DDB_TABLES.subledgers, Key: { id: prevAdvId } })
        .catch(() => null);
      if (prevAdvRaw?.year) {
        assertYearOpenForMutation(this.configurations, Number(prevAdvRaw.year), (s) => {
          this.returnStatusCode = s;
        });
      }
    }

    if (doc.paymentOrigin === 'ADVANCE') {
      if (!nextAdvId) {
        this.returnStatusCode = 400;
        throw new HandledError('Linked advance is required when payment origin is ADVANCE');
      }
      const advanceImpactChanged =
        !existingDoc ||
        prevAdvId !== nextAdvId ||
        isActiveStatus(existingDoc.status) !== isActiveStatus(doc.status) ||
        Math.abs((Number(existingDoc.linkedAdvanceAmount) || 0) - (Number(doc.linkedAdvanceAmount) || 0)) > 0.005 ||
        Math.abs((Number(existingDoc.grossAmount) || 0) - (Number(doc.grossAmount) || 0)) > 0.005 ||
        Math.abs((Number(existingDoc.netAmount) || 0) - (Number(doc.netAmount) || 0)) > 0.005 ||
        (existingDoc.currency || 'PLN').toUpperCase() !== (doc.currency || 'PLN').toUpperCase() ||
        Math.abs((Number(existingDoc.exchangeRate) || 0) - (Number(doc.exchangeRate) || 0)) > 1e-6;

      if (advanceImpactChanged) {
        const targetAdvRaw = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: nextAdvId } })
          .catch(() => null);
        if (prevAdvId !== nextAdvId && (!targetAdvRaw || targetAdvRaw.subledgerType !== 'advances')) {
          this.returnStatusCode = 400;
          throw new HandledError('Selected advance does not exist');
        }
        if (targetAdvRaw?.year) {
          assertYearOpenForMutation(this.configurations, Number(targetAdvRaw.year), (s) => {
            this.returnStatusCode = s;
          });
        }
      }
    }

    const prevGrantBaseDate = existingDoc
      ? String(existingDoc.saleDate || existingDoc.issuedOn || '').substring(0, 10)
      : '';
    const nextGrantBaseDate = String(doc.saleDate || doc.issuedOn || '').substring(0, 10);
    const grantPrepared = await validateAndPrepareEntityGrantAllocations({
      ddb,
      tables: {
        subledgers: DDB_TABLES.subledgers,
        documents: DDB_TABLES.documents,
        transactions: DDB_TABLES.transactions
      },
      prevAllocations: existingDoc?.grantAllocations || [],
      nextAllocations: doc.grantAllocations || [],
      prevStatusIsActive: existingDoc ? isActiveStatus(existingDoc.status) : isActiveStatus(doc.status),
      nextStatusIsActive: isActiveStatus(doc.status),
      isRevenueDocument: doc.documentType === 'REVENUE',
      prevDocCurrency: existingDoc?.currency || doc.currency || 'PLN',
      docCurrency: doc.currency || 'PLN',
      prevDocEurExchangeRate: existingDoc?.exchangeRate,
      prevDocEurExchangeDate: existingDoc?.exchangeDate,
      docEurExchangeRate: doc.exchangeRate,
      docEurExchangeDate: doc.exchangeDate,
      prevGrantEurRate: existingDoc?.grantEurExchangeRate,
      prevGrantEurDate: existingDoc?.grantEurExchangeDate,
      prevManualGrantEurExchangeRate: existingDoc?.manualGrantEurExchangeRate,
      currentGrantEurRate: doc.grantEurExchangeRate,
      currentGrantEurDate: doc.grantEurExchangeDate,
      manualGrantEurExchangeRate: doc.manualGrantEurExchangeRate,
      nbpBaseDate: nextGrantBaseDate,
      baseDateChanged: Boolean(existingDoc && prevGrantBaseDate && nextGrantBaseDate && prevGrantBaseDate !== nextGrantBaseDate),
      getPrevBaseForGrant: existingDoc
        ? (gr, fallbackMode) => resolveGrantDocumentBaseAmount(existingDoc, gr?.calculationMode || fallbackMode || 'GROSS')
        : undefined,
      getBaseForGrant: (gr, fallbackMode) =>
        resolveGrantDocumentBaseAmount(doc, gr?.calculationMode || fallbackMode || 'GROSS'),
      onStatusCode: (s) => {
        this.returnStatusCode = s;
      }
    });
    doc.grantAllocations = grantPrepared.grantAllocations;
    doc.grantEurExchangeRate = grantPrepared.grantEurExchangeRate;
    doc.grantEurExchangeDate = grantPrepared.grantEurExchangeDate;
    doc.manualGrantEurExchangeRate = grantPrepared.manualGrantEurExchangeRate;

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

    await logEntityChange(ddb, {
      level: 'INFO',
      category: 'DOCUMENTS',
      action: existingDoc ? 'DOCUMENT_UPDATED' : 'DOCUMENT_CREATED',
      summary: existingDoc
        ? `Accounting document updated (${doc.invoiceNumber || doc.id})`
        : `Accounting document created (${doc.invoiceNumber || doc.id})`,
      actor: this.user,
      entityType: 'DOCUMENT',
      entityId: doc.id,
      entityLabel: doc.invoiceNumber || doc.id,
      before: existingDoc ? JSON.parse(JSON.stringify(existingDoc)) : undefined,
      after: JSON.parse(JSON.stringify(doc)),
      event: this.event,
      logsConfig: this.configurations?.logsConfig
    });

    await Promise.all([
      syncDocumentToTransactions(ddb, DDB_TABLES, existingDoc, doc, this.configurations),
      syncDocumentToAdvances(ddb, DDB_TABLES, existingDoc, doc, this.configurations),
      syncDocumentToDelegations(ddb, DDB_TABLES, existingDoc, doc, this.configurations),
      syncDocumentToCompensations(ddb, DDB_TABLES, existingDoc, doc, {
        configurations: this.configurations
      })
    ]);
    await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [
      ...this.getDocumentAffectedYears(doc),
      ...this.getDocumentAffectedYears(existingDoc)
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
      assertYearOpenForMutation(this.configurations, existing.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    if (existing) {
      const existingRecord = new DocumentRecord(existing);
      await assertNoSettledGrantLinksOnDelete(
        ddb,
        DDB_TABLES.subledgers,
        existingRecord.grantAllocations,
        (s) => {
          this.returnStatusCode = s;
        }
      );
      if ((existingRecord.linkedCompensations || []).length > 0) {
        this.returnStatusCode = 400;
        throw new HandledError('Cannot delete document linked to active compensations. Edit or delete the compensation first.');
      }
      if (
        existingRecord.status !== 'CANCELLED' &&
        existingRecord.status !== 'DRAFT' &&
        existingRecord.paymentOrigin === 'ADVANCE'
      ) {
        const advId = String(existingRecord.linkedAdvanceId || existingRecord.advanceId || '').trim();
        if (advId) {
          const advRaw = await ddb
            .get({ TableName: DDB_TABLES.subledgers, Key: { id: advId } })
            .catch(() => null);
          if (advRaw?.year) {
            assertYearOpenForMutation(this.configurations, Number(advRaw.year), (s) => {
              this.returnStatusCode = s;
            });
          }
        }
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

    await writeAuditLog(ddb, {
      level: 'WARN',
      category: 'DOCUMENTS',
      action: 'DOCUMENT_DELETED',
      summary: `Accounting document deleted (${existing?.invoiceNumber || id})`,
      actor: this.user,
      entityType: 'DOCUMENT',
      entityId: id,
      entityLabel: existing?.invoiceNumber || id,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: {
        year: existing?.year,
        type: existing?.type,
        ksefNumber: existing?.ksefNumber
      }
    });

    if (existing) {
      const deletedDoc = new DocumentRecord(existing);
      await Promise.all([
        syncDocumentToTransactions(ddb, DDB_TABLES, deletedDoc, null, this.configurations),
        syncDocumentToAdvances(ddb, DDB_TABLES, deletedDoc, null, this.configurations),
        syncDocumentToDelegations(ddb, DDB_TABLES, deletedDoc, null, this.configurations)
      ]);
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, this.getDocumentAffectedYears(deletedDoc));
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
