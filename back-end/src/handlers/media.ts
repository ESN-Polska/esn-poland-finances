import { randomUUID } from 'crypto';
import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { SignedURL } from 'idea-toolbox';
import { AppPermission, Configurations } from '../models/configurations.model';
import { FinancialRequest } from '../models/financial-request.model';
import { MeetingRecord, SectionProfileRecord } from '../models/subledgers.model';
import { User } from '../models/user.model';
import {
  canPreviewAllAssignedContexts,
  userHasSectionAccess,
  userHasSubBudgetAccess
} from '../services/assignedBudgetsAccess';
import { SIGNED_URL_GET_EXPIRES_SEC, signS3GetUrl } from '../services/s3SignedUrls';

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
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`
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

  private getHttpMethod(): string {
    return String(
      this.httpMethod ||
        (this.event as any)?.requestContext?.http?.method ||
        (this.event as any)?.httpMethod ||
        (this.event as any)?.requestContext?.httpMethod ||
        ''
    ).toUpperCase();
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    if (!this.user) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }

    if (this.getHttpMethod() === 'GET') {
      // Granular key/context authorization is enforced in getResources()
      return;
    }

    const isPrivateDocument = this.body?.type === 'document';
    const isPublicDocument = this.body?.type === 'public_document';
    if (
      !isPrivateDocument &&
      !this.user.isAdministrator &&
      !this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) &&
      !this.user.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES) &&
      !this.user.hasPermission(AppPermission.RULES.UPDATE)
    ) {
      throw new HandledError('Unauthorized');
    }
    if (isPublicDocument && this.user.isAuditorOnly) {
      throw new HandledError('Unauthorized');
    }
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
      'ocr-cache/'
    ];
    if (!protectedPrefixes.some((prefix) => s3Key.startsWith(prefix))) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }

    const configurations = await this.loadConfigurations();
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

  protected async postResources(): Promise<SignedURL> {
    const isPrivateDocument = this.body?.type === 'document';
    const isPublicDocument = this.body?.type === 'public_document';
    const isDocument = isPrivateDocument || isPublicDocument;
    const ext = this.body?.extension?.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || (isDocument ? 'pdf' : 'png');
    const ALLOWED_DOCUMENT_EXTENSIONS = ['pdf', 'xlsx', 'xls', 'docx', 'doc', 'png', 'jpg', 'jpeg', 'csv'];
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
      ? `documents/${STAGE}`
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

  private async loadConfigurations(): Promise<Configurations> {
    if (!DDB_TABLES.configurations) return new Configurations();
    const configData = await ddb
      .get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      })
      .catch(() => null);
    return new Configurations(configData || {});
  }

  private hasFullFinancesView(user: User): boolean {
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.VIEW) ||
      user.hasPermission(AppPermission.FINANCES.MANAGE)
    );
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

  private hasAnyFinancesReadPermission(user: User): boolean {
    return [
      AppPermission.FINANCES.PARENT,
      AppPermission.FINANCES.VIEW,
      AppPermission.FINANCES.MANAGE,
      AppPermission.FINANCES.SUMMARY,
      AppPermission.FINANCES.BUDGET,
      AppPermission.FINANCES.DOCUMENTS,
      AppPermission.FINANCES.FISCAL,
      AppPermission.FINANCES.TRANSACTIONS,
      AppPermission.FINANCES.SECTIONS,
      AppPermission.FINANCES.SUB_BUDGETS,
      AppPermission.FINANCES.ADVANCES,
      AppPermission.FINANCES.DELEGATIONS,
      AppPermission.FINANCES.INTERNAL,
      AppPermission.FINANCES.DEPOSITS
    ].some((p) => user.hasPermission(p));
  }

  private canReadSubledgerType(user: User, subledgerType?: string): boolean {
    const t = String(subledgerType || '').trim().toLowerCase();
    switch (t) {
      case 'reconciliation':
        return (
          user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
          user.hasPermission(AppPermission.FINANCES.BUDGET)
        );
      case 'delegations':
        return (
          user.hasPermission(AppPermission.FINANCES.DELEGATIONS) ||
          user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
          user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
          user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
          user.hasPermission(AppPermission.FINANCES.BUDGET)
        );
      case 'compensations':
        return (
          user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
          user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
          user.hasPermission(AppPermission.FINANCES.BUDGET)
        );
      default:
        return this.hasFullFinancesView(user);
    }
  }

  private async assertCanReadProtectedKey(
    user: User,
    configurations: Configurations,
    s3Key: string
  ): Promise<void> {
    if (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      (this.hasFullFinancesView(user) && this.hasFullRequestsView(user))
    ) {
      return;
    }

    const contextType = String(this.queryParams?.contextType || '').trim().toLowerCase();
    const contextId = String(this.queryParams?.contextId || '').trim();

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
      if (!this.hasFullRequestsView(user) && !req.isOwnedBy(user)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      if (!this.requestContainsS3Key(raw, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      return;
    }

    if (contextType === 'document') {
      const hasFullDocView =
        this.hasFullFinancesView(user) || user.hasPermission(AppPermission.FINANCES.DOCUMENTS);
      const canReadDocs =
        hasFullDocView ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
        user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
        user.hasPermission(AppPermission.FINANCES.SECTIONS);
      if (!canReadDocs || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      const doc = await ddb
        .get({ TableName: DDB_TABLES.documents, Key: { id: contextId } })
        .catch(() => null);
      if (!doc) {
        this.returnStatusCode = 404;
        throw new HandledError('Document not found');
      }
      if (!hasFullDocView && doc.documentType !== 'REVENUE') {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      if (!this.documentContainsS3Key(doc, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      return;
    }

    if (contextType === 'document_inbox') {
      const canViewInbox =
        this.hasFullFinancesView(user) || user.hasPermission(AppPermission.FINANCES.DOCUMENTS);
      if (!canViewInbox || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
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
        throw new HandledError('Forbidden');
      }
      return;
    }

    if (contextType === 'fiscal') {
      const canViewFiscal =
        this.hasFullFinancesView(user) ||
        user.hasPermission(AppPermission.FINANCES.FISCAL) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS);
      if (!canViewFiscal || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      const report = await ddb
        .get({ TableName: DDB_TABLES.fiscalReports, Key: { id: contextId } })
        .catch(() => null);
      if (!report) {
        this.returnStatusCode = 404;
        throw new HandledError('Fiscal report not found');
      }
      if (report.reportAttachment?.s3Key !== s3Key) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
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
      if (!this.hasFullFinancesView(user) && !this.canReadSubledgerType(user, item.subledgerType)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      if (!this.subledgerContainsS3Key(item, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      return;
    }

    if (contextType === 'closed_year') {
      const canReadClosedYears =
        this.hasFullFinancesView(user) ||
        this.hasAnyFinancesReadPermission(user) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS);
      if (!canReadClosedYears || !this.closedYearsContainS3Key(configurations, s3Key)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      return;
    }

    if (contextType === 'assigned_context') {
      if (user.isGuest || !contextId) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden');
      }
      const allowPreviewAll = canPreviewAllAssignedContexts(user);
      if (contextId.startsWith('SECTION:')) {
        const sectionCode = contextId.slice('SECTION:'.length).trim();
        if (!allowPreviewAll) {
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
          if (!userHasSectionAccess(user, esnCode, configurations)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden');
          }
        }
      } else if (contextId.startsWith('SUB_BUDGET:')) {
        const meetingId = contextId.slice('SUB_BUDGET:'.length).trim();
        const rawMeeting = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: meetingId } })
          .catch(() => null);
        if (!rawMeeting || rawMeeting.subledgerType !== 'meetings') {
          this.returnStatusCode = 404;
          throw new HandledError('Sub-budget not found');
        }
        if (!allowPreviewAll && !userHasSubBudgetAccess(user, new MeetingRecord(rawMeeting), configurations)) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden');
        }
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
        if (doc && this.documentContainsS3Key(doc, s3Key)) return;
      } else if (itemKind === 'DELEGATION' && itemId) {
        const del = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: itemId } })
          .catch(() => null);
        if (del && this.subledgerContainsS3Key(del, s3Key)) return;
      }
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }

    // Fallback when contextType is omitted
    if (this.hasFullFinancesView(user)) {
      if (s3Key.startsWith('ocr-cache/') || s3Key.startsWith(`receipts/${STAGE}/`)) {
        return;
      }
      if (this.closedYearsContainS3Key(configurations, s3Key)) {
        return;
      }
    }

    if (
      (this.hasAnyFinancesReadPermission(user) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS)) &&
      this.closedYearsContainS3Key(configurations, s3Key)
    ) {
      return;
    }

    // Allow users/guests to refresh attachments on their own financial requests
    const ownedMatch = await this.userOwnsRequestWithS3Key(user, s3Key);
    if (ownedMatch) {
      return;
    }

    this.returnStatusCode = 403;
    throw new HandledError('Forbidden');
  }

  private async userOwnsRequestWithS3Key(user: User, s3Key: string): Promise<boolean> {
    const candidateIds = Array.from(
      new Set(
        [
          user.userId,
          user.nickname,
          user.preferredUsername,
          ...(!user.isGuest ? [user.email] : [])
        ]
          .filter(Boolean)
          .map((x) => String(x).trim())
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
        if (req.isOwnedBy(user) && this.requestContainsS3Key(raw, s3Key)) {
          return true;
        }
      }
    }
    return false;
  }

  private requestContainsS3Key(raw: any, s3Key: string): boolean {
    if (!raw) return false;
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
    for (const att of raw.otherReceipts || []) {
      if (att?.s3Key === s3Key) return true;
    }
    if (raw.paymentConfirmationAttachment?.s3Key === s3Key) return true;
    for (const att of raw.paymentConfirmationAttachments || []) {
      if (att?.s3Key === s3Key) return true;
    }
    return false;
  }

  private documentContainsS3Key(doc: any, s3Key: string): boolean {
    if (!doc || !Array.isArray(doc.attachments)) return false;
    return doc.attachments.some((att: any) => att?.s3Key === s3Key || att?.ocrS3Key === s3Key);
  }

  private subledgerContainsS3Key(item: any, s3Key: string): boolean {
    if (!item) return false;
    if (item.delegationFormAttachment?.s3Key === s3Key) return true;
    for (const att of item.ticketAttachments || []) {
      if (att?.s3Key === s3Key) return true;
    }
    for (const att of item.otherReceipts || []) {
      if (att?.s3Key === s3Key) return true;
    }
    for (const att of item.attachments || []) {
      if (att?.s3Key === s3Key) return true;
    }
    for (const m of item.months || []) {
      if (m?.plnStatementAttachment?.s3Key === s3Key) return true;
      if (m?.eurStatementAttachment?.s3Key === s3Key) return true;
    }
    return false;
  }

  private closedYearsContainS3Key(configurations: Configurations, s3Key: string): boolean {
    const closedYears = configurations?.financesConfig?.closedYears;
    if (!closedYears || typeof closedYears !== 'object') return false;
    for (const entry of Object.values(closedYears)) {
      if (!entry) continue;
      for (const att of entry.financialStatementAttachments || []) {
        if (att?.s3Key === s3Key) return true;
      }
      for (const att of entry.resolutionAttachments || []) {
        if (att?.s3Key === s3Key) return true;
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
