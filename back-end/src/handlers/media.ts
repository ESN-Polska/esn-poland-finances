import { randomUUID } from 'crypto';
import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { SignedURL } from 'idea-toolbox';
import { AppPermission, Configurations } from '../models/configurations.model';
import { DocumentRecord } from '../models/accounting-document.model';
import { isCashTransaction } from '../models/cashflow-transaction.model';
import { FinancialRequest } from '../models/financial-request.model';
import { isAdvanceOwnedByUser, isDelegationOwnedByUser, MeetingRecord, SectionProfileRecord } from '../models/subledgers.model';
import { User } from '../models/user.model';
import {
  canPreviewAllAssignedContexts,
  isSubBudgetVisibleInPortal,
  userHasSectionAccess,
  userHasSubBudgetAccess
} from '../services/assignedBudgetsAccess';
import {
  cleanupUnreferencedAttachmentsFromS3,
  closedYearsContainS3Key,
  documentContainsS3Key,
  getUserUploadOwnerTag,
  isManagedPrivateAttachmentKey,
  isS3KeyUploadedByUser,
  requestContainsS3Key,
  subledgerContainsS3Key,
  transactionContainsS3Key
} from '../services/attachmentCleanup';
import {
  doesDelegationBelongToSection,
  doesDelegationBelongToSubBudget,
  doesDocumentBelongToSection,
  doesDocumentBelongToSubBudget
} from '../services/linkedContextItems';
import { SIGNED_URL_GET_EXPIRES_SEC, signS3GetUrl } from '../services/s3SignedUrls';
import {
  canAccessFinancesSubtab,
  canReadSubledgerType as canReadSubledgerTypeForUser,
  getNormalizedHttpMethod,
  hasAnyFinancesReadPermission as userHasAnyFinancesReadPermission,
  hasFinancesViewAllAccess,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;
const S3_IMAGES_FOLDER = process.env.S3_IMAGES_FOLDER || `images/${STAGE}`;
const MEDIA_DOMAIN = process.env.MEDIA_DOMAIN || 'media.finances.esn-poland.link';

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations,
  requests: process.env.DDB_TABLE_financial_requests || `${PROJECT}-${STAGE}-financial_requests`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox || `${PROJECT}-${STAGE}-document_inbox`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`
};

const ddb = new DynamoDB();
const s3 = new S3();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new MediaRC(ev, cb).handleRequest();

class MediaRC extends ResourceController {
  user: User;

  constructor(event: any, callback: any) {
    super(event, callback);
    this.user = event.requestContext?.authorizer?.lambda?.user
      ? new User(event.requestContext.authorizer.lambda.user)
      : (null as any);
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    if (!this.user) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }

    const method = getNormalizedHttpMethod(this.httpMethod, this.event);
    if (method === 'GET') {
      // Granular key/context authorization is enforced in getResources()
      return;
    }

    const configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);
    const isPrivateDocument = method === 'POST' && this.body?.type === 'document';
    // Auditors may still submit/settle their own financial requests and upload/remove their own
    // unreferenced private attachments (scoped strictly to u_<ownerTag> and verified on DELETE),
    // while public media and non-owner mutations remain blocked.
    if (this.user.isAuditorOnly && !isPrivateDocument && method !== 'DELETE') {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: auditor accounts cannot modify public media');
    }

    if (method === 'DELETE') {
      return;
    }

    if (
      !isPrivateDocument &&
      !this.user.isAdministrator &&
      !this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) &&
      !this.user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS) &&
      !this.user.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES) &&
      !this.user.hasPermission(AppPermission.RULES.UPDATE)
    ) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: insufficient permissions to upload public media');
    }
    void configurations;
  }

  protected async getResources(): Promise<{ url: string; s3Key: string; expiresIn: number | null }> {
    const rawKey = String(this.queryParams?.s3Key || this.queryParams?.key || '').trim();
    const s3Key = rawKey.replace(/^\/+/, '');
    if (!s3Key || s3Key.includes('..') || s3Key.includes('\\')) {
      this.returnStatusCode = 400;
      throw new HandledError('Invalid s3Key');
    }

    const publicPrefixes = [
      `public-documents/${STAGE}/`,
      `images/${STAGE}/`,
      `assets/${STAGE}/`
    ];
    if (publicPrefixes.some((prefix) => s3Key.startsWith(prefix))) {
      return {
        url: `https://${MEDIA_DOMAIN}/${s3Key}`,
        s3Key,
        expiresIn: null
      };
    }

    const protectedPrefixes = [
      `documents/${STAGE}/`,
      `receipts/${STAGE}/`,
      `ocr-cache/documents/${STAGE}/`,
      `ocr-cache/receipts/${STAGE}/`
    ];
    if (!protectedPrefixes.some((prefix) => s3Key.startsWith(prefix))) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: unsupported protected media prefix');
    }

    const configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations);
    const user = new User(this.user);
    User.applyConfigurationPermissions(user, configurations);

    await this.assertCanReadProtectedKey(user, configurations, s3Key);

    const url = await signS3GetUrl(s3, S3_BUCKET_MEDIA, s3Key);
    return {
      url,
      s3Key,
      expiresIn: SIGNED_URL_GET_EXPIRES_SEC
    };
  }

  protected async deleteResources(): Promise<{ success: boolean; deletedKeys: string[] }> {
    return this.handleDeleteKeyRequest();
  }

  protected async deleteResource(): Promise<{ success: boolean; deletedKeys: string[] }> {
    return this.handleDeleteKeyRequest();
  }

  private async handleDeleteKeyRequest(): Promise<{ success: boolean; deletedKeys: string[] }> {
    const rawKey = String(this.queryParams?.s3Key || this.queryParams?.key || this.body?.s3Key || '').trim();
    const s3Key = rawKey.replace(/^\/+/, '');
    if (!s3Key || s3Key.includes('..') || s3Key.includes('\\')) {
      this.returnStatusCode = 400;
      throw new HandledError('Invalid s3Key');
    }
    if (!isManagedPrivateAttachmentKey(s3Key, STAGE)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: unmanaged attachment key');
    }

    const configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);
    const canDeleteAnyUnreferenced =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
      this.user.hasPermission(AppPermission.REQUESTS.PAYOUTS);

    if (!canDeleteAnyUnreferenced && !isS3KeyUploadedByUser(s3Key, STAGE, this.user.userId)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: attachment key does not belong to caller');
    }

    const deletedKeys = await cleanupUnreferencedAttachmentsFromS3({
      ddb,
      s3,
      bucket: S3_BUCKET_MEDIA,
      stage: STAGE,
      tables: DDB_TABLES,
      attachments: [{ s3Key }],
      configurations
    });

    return { success: true, deletedKeys };
  }

  protected async postResources(): Promise<SignedURL> {
    const isPrivateDocument = this.body?.type === 'document';
    const isPublicDocument = this.body?.type === 'public_document';
    const isDocument = isPrivateDocument || isPublicDocument;
    const ext = this.body?.extension?.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || (isDocument ? 'pdf' : 'png');
    const ALLOWED_DOCUMENT_EXTENSIONS = ['pdf', 'xlsx', 'xls', 'docx', 'doc', 'png', 'jpg', 'jpeg', 'csv', 'zip'];
    const ALLOWED_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
    if (isDocument && !ALLOWED_DOCUMENT_EXTENSIONS.includes(ext)) {
      throw new HandledError(`File type .${ext} is not allowed for documents. Allowed types: ${ALLOWED_DOCUMENT_EXTENSIONS.join(', ')}`);
    }
    if (!isDocument && !ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
      throw new HandledError(`File type .${ext} is not allowed for images. Allowed types: ${ALLOWED_IMAGE_EXTENSIONS.join(', ')}`);
    }
    const folder = isPublicDocument
      ? `public-documents/${STAGE}`
      : isPrivateDocument
      ? `documents/${STAGE}/u_${getUserUploadOwnerTag(this.user.userId)}`
      : S3_IMAGES_FOLDER;
    const sanitizedName = this.sanitizeFilename(this.body?.filename);
    const shortId = randomUUID().slice(0, 8);
    const mediaId = sanitizedName ? `${sanitizedName}_${shortId}` : randomUUID();
    const key = `${folder}/${mediaId}.${ext}`;
    const signedURL = await s3.signedURLPut(S3_BUCKET_MEDIA, key);
    signedURL.id = mediaId;
    (signedURL as any).key = key;
    (signedURL as any).cdnUrl = `https://${MEDIA_DOMAIN}/${key}`;
    if (isPrivateDocument) {
      (signedURL as any).getUrl = await signS3GetUrl(s3, S3_BUCKET_MEDIA, key);
    }
    return signedURL;
  }

  private hasFullFinancesView(user: User): boolean {
    return hasFinancesViewAllAccess(user);
  }

  private hasFullRequestsView(user: User): boolean {
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.REQUESTS.PARENT) ||
      user.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
      user.hasPermission(AppPermission.REQUESTS.EXPORT) ||
      user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
      user.hasPermission(AppPermission.REQUESTS.PAYOUTS)
    );
  }

  private canReadSubledgerType(user: User, subledgerType?: string): boolean {
    return canReadSubledgerTypeForUser(user, subledgerType, {
      defaultAllow: this.hasFullFinancesView(user)
    });
  }

  private async assertCanReadProtectedKey(
    user: User,
    configurations: Configurations,
    s3Key: string
  ): Promise<void> {
    const contextType = String(this.queryParams?.contextType || '').trim().toLowerCase();
    const contextId = String(this.queryParams?.contextId || '').trim();

    if (user.isAdministrator) {
      return;
    }

    if (contextType === 'request') {
      if (!contextId) {
        this.returnStatusCode = 400;
        throw new HandledError('contextId is required');
      }
      const raw = await ddb
        .get({ TableName: DDB_TABLES.requests, Key: { requestId: contextId } })
        .catch(() => null);
      if (!raw) {
        this.returnStatusCode = 404;
        throw new HandledError('Request not found');
      }
      const req = new FinancialRequest(raw);
      if (req.status === 'DRAFT' && !req.isOwnedBy(user) && !user.isAdministrator) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: draft request attachments are private');
      }
      if (!this.hasFullRequestsView(user) && !req.isOwnedBy(user)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient request permissions');
      }
      if (!requestContainsS3Key(raw, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: attachment does not belong to request');
      }
      return;
    }

    if (contextType === 'document') {
      const hasFullDocView =
        this.hasFullFinancesView(user) || user.hasPermission(AppPermission.FINANCES.DOCUMENTS);
      const canReadRevenueDocs =
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
        user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
        user.hasPermission(AppPermission.FINANCES.SECTIONS);
      const canReadViaGrants = user.hasPermission(AppPermission.FINANCES.GRANTS);
      if ((!hasFullDocView && !canReadRevenueDocs && !canReadViaGrants) || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient document permissions');
      }
      const doc = await ddb
        .get({ TableName: DDB_TABLES.documents, Key: { id: contextId } })
        .catch(() => null);
      if (!doc) {
        this.returnStatusCode = 404;
        throw new HandledError('Document not found');
      }
      const allowedViaGrants =
        canReadViaGrants &&
        doc.documentType === 'COST' &&
        Array.isArray(doc.grantAllocations) &&
        doc.grantAllocations.length > 0;
      const allowedViaRevenue = canReadRevenueDocs && doc.documentType === 'REVENUE';
      if (!hasFullDocView && !allowedViaGrants && !allowedViaRevenue) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient document permissions');
      }
      if (!documentContainsS3Key(doc, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: attachment does not belong to document');
      }
      return;
    }

    if (contextType === 'document_inbox') {
      const canViewInbox =
        this.hasFullFinancesView(user) || user.hasPermission(AppPermission.FINANCES.DOCUMENTS);
      if (!canViewInbox || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient document inbox permissions');
      }
      const inboxItem = await ddb
        .get({ TableName: DDB_TABLES.documentInbox, Key: { id: contextId } })
        .catch(() => null);
      if (!inboxItem) {
        this.returnStatusCode = 404;
        throw new HandledError('Document inbox item not found');
      }
      const att = inboxItem.attachment;
      if (!att || (att.s3Key !== s3Key && att.ocrS3Key !== s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: attachment does not belong to inbox item');
      }
      return;
    }

    if (contextType === 'fiscal') {
      const canViewFiscal =
        this.hasFullFinancesView(user) ||
        user.hasPermission(AppPermission.FINANCES.FISCAL) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS);
      if (!canViewFiscal || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient fiscal report permissions');
      }
      const report = await ddb
        .get({ TableName: DDB_TABLES.fiscalReports, Key: { id: contextId } })
        .catch(() => null);
      if (!report) {
        this.returnStatusCode = 404;
        throw new HandledError('Fiscal report not found');
      }
      const matchesMonthly =
        report.reportAttachment?.s3Key === s3Key || report.reportAttachment?.ocrS3Key === s3Key;
      const matchesDaily =
        Array.isArray(report.dailyReports) &&
        report.dailyReports.some(
          (dr: any) => dr?.reportAttachment?.s3Key === s3Key || dr?.reportAttachment?.ocrS3Key === s3Key
        );
      if (!matchesMonthly && !matchesDaily) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: attachment does not belong to fiscal report');
      }
      return;
    }

    if (contextType === 'transaction') {
      if (!contextId) {
        this.returnStatusCode = 400;
        throw new HandledError('contextId is required');
      }
      const tx = await ddb
        .get({ TableName: DDB_TABLES.transactions, Key: { id: contextId } })
        .catch(() => null);
      if (!tx) {
        this.returnStatusCode = 404;
        throw new HandledError('Transaction not found');
      }
      const isCash = isCashTransaction(tx);
      const canReadTx =
        this.hasFullFinancesView(user) ||
        (isCash
          ? canAccessFinancesSubtab(user, 'TRANSACTIONS_CASH')
          : canAccessFinancesSubtab(user, 'TRANSACTIONS_BANK'));
      if (!canReadTx) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient transaction attachment permissions');
      }
      if (!transactionContainsS3Key(tx, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: attachment does not belong to transaction');
      }
      return;
    }

    if (contextType === 'subledger') {
      if (!contextId) {
        this.returnStatusCode = 400;
        throw new HandledError('contextId is required');
      }
      const item = await ddb
        .get({ TableName: DDB_TABLES.subledgers, Key: { id: contextId } })
        .catch(() => null);
      if (!item) {
        this.returnStatusCode = 404;
        throw new HandledError('Record not found');
      }
      const isAdvanceOwner =
        item.subledgerType === 'advances' && !user.isGuest && isAdvanceOwnedByUser(item, user);
      const isDelegationOwner =
        item.subledgerType === 'delegations' && !user.isGuest && isDelegationOwnedByUser(item, user);
      if (
        !this.hasFullFinancesView(user) &&
        !this.canReadSubledgerType(user, item.subledgerType) &&
        !isAdvanceOwner &&
        !isDelegationOwner
      ) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient subledger permissions');
      }
      if (!subledgerContainsS3Key(item, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: attachment does not belong to subledger record');
      }
      return;
    }

    if (contextType === 'closed_year') {
      const canReadClosedYears =
        this.hasFullFinancesView(user) ||
        userHasAnyFinancesReadPermission(user) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
      if (!canReadClosedYears || !closedYearsContainS3Key(configurations, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient closed-year attachment permissions');
      }
      return;
    }

    if (contextType === 'assigned_context') {
      if (user.isGuest || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: assigned context access denied');
      }
      const allowPreviewAll = canPreviewAllAssignedContexts(user);
      let sectionContext: { sectionCode: string; sectionNips: string[]; universityNips: string[] } | null = null;
      let meetingContext: MeetingRecord | null = null;

      if (contextId.startsWith('SECTION:')) {
        const sectionCode = contextId.slice('SECTION:'.length).trim();
        const profiles: any[] = await ddb
          .query({
            TableName: DDB_TABLES.subledgers,
            IndexName: 'byYearType',
            KeyConditionExpression: '#yr = :year AND #tp = :type',
            ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':year': 0, ':type': 'section_profile' }
          })
          .catch(() => []);
        const matchedProfile = (profiles || [])
          .map((p) => new SectionProfileRecord(p))
          .find((p) => p.sectionCode?.toLowerCase() === sectionCode.toLowerCase());
        const esnCode = matchedProfile?.esnAccountsSectionCode || sectionCode;
        if (!allowPreviewAll && !userHasSectionAccess(user, esnCode, configurations)) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden: section portal access denied');
        }
        sectionContext = {
          sectionCode: matchedProfile?.sectionCode || sectionCode,
          sectionNips: matchedProfile?.sectionNips || [],
          universityNips: matchedProfile?.universityNips || []
        };
      } else if (contextId.startsWith('SUB_BUDGET:')) {
        const meetingId = contextId.slice('SUB_BUDGET:'.length).trim();
        const rawMeeting = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: meetingId } })
          .catch(() => null);
        if (!rawMeeting || rawMeeting.subledgerType !== 'meetings') {
          this.returnStatusCode = 404;
          throw new HandledError('Sub-budget not found');
        }
        const parsedMeeting = new MeetingRecord(rawMeeting);
        if (!allowPreviewAll) {
          if (
            !isSubBudgetVisibleInPortal(parsedMeeting, configurations) ||
            !userHasSubBudgetAccess(user, parsedMeeting, configurations)
          ) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden: sub-budget portal access denied');
          }
        }
        meetingContext = parsedMeeting;
      } else {
        this.returnStatusCode = 400;
        throw new HandledError('Invalid assigned context');
      }

      const itemKind = String(this.queryParams?.itemKind || '').trim().toUpperCase();
      const itemId = String(this.queryParams?.itemId || '').trim();
      if (itemKind === 'DOCUMENT' && itemId) {
        const doc = await ddb
          .get({ TableName: DDB_TABLES.documents, Key: { id: itemId } })
          .catch(() => null);
        if (doc && documentContainsS3Key(doc, s3Key)) {
          const parsedDoc = new DocumentRecord(doc);
          const belongs = sectionContext
            ? doesDocumentBelongToSection(
                parsedDoc,
                sectionContext.sectionCode,
                sectionContext.sectionNips,
                sectionContext.universityNips
              )
            : meetingContext
            ? doesDocumentBelongToSubBudget(parsedDoc, meetingContext)
            : false;
          if (belongs) return;
        }
      } else if (itemKind === 'DELEGATION' && itemId) {
        const del = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: itemId } })
          .catch(() => null);
        if (del && subledgerContainsS3Key(del, s3Key)) {
          const belongs = sectionContext
            ? doesDelegationBelongToSection(del, sectionContext.sectionCode)
            : meetingContext
            ? doesDelegationBelongToSubBudget(del, meetingContext)
            : false;
          if (belongs) return;
        }
      }
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: attachment does not belong to assigned context');
    }

    // Reject unknown explicit contextType values (fail closed)
    if (contextType) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: unsupported attachment contextType');
    }

    // Fallback when contextType is omitted
    if (isS3KeyUploadedByUser(s3Key, STAGE, user.userId)) {
      return;
    }

    if (
      (this.hasFullFinancesView(user) ||
        userHasAnyFinancesReadPermission(user) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES)) &&
      closedYearsContainS3Key(configurations, s3Key)
    ) {
      return;
    }

    // Allow users/guests to refresh attachments on their own financial requests
    const ownedMatch = await this.userOwnsRequestWithS3Key(user, s3Key);
    if (ownedMatch) {
      return;
    }

    this.returnStatusCode = 403;
    throw new HandledError('Forbidden: attachment access denied');
  }

  private async userOwnsRequestWithS3Key(user: User, s3Key: string): Promise<boolean> {
    const candidateIds = Array.from(
      new Set(
        [
          user.userId,
          ...(!user.isGuest ? [user.email] : [])
        ]
          .filter(Boolean)
          .map((x) => String(x).trim().toLowerCase())
      )
    );
    if (candidateIds.length === 0) return false;

    const lists = await Promise.all(
      candidateIds.map((uid) =>
        ddb
          .query({
            TableName: DDB_TABLES.requests,
            IndexName: 'byUser',
            KeyConditionExpression: 'userId = :uid',
            ExpressionAttributeValues: { ':uid': uid }
          })
          .catch(() => [])
      )
    );
    for (const list of lists) {
      for (const raw of list || []) {
        const req = new FinancialRequest(raw);
        if (req.isOwnedBy(user) && requestContainsS3Key(raw, s3Key)) {
          return true;
        }
      }
    }
    return false;
  }

  private sanitizeFilename(filename?: string): string {
    if (!filename || typeof filename !== 'string') return '';
    const base = filename.split(/[/\\]/).pop() || '';
    const nameWithoutExt = base.replace(/\.[^/.]+$/, '');
    const normalized = nameWithoutExt
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/ł/g, 'l')
      .replace(/Ł/g, 'L')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    return normalized.slice(0, 60);
  }
}
