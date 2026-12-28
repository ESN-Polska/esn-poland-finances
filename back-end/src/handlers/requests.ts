import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import { SESv2Client, SendEmailCommand as SESv2SendEmailCommand } from '@aws-sdk/client-sesv2';
import { randomUUID } from 'crypto';
import { FinancialRequest } from '../models/financial-request.model';
import {
  DEFAULT_REQUESTS_CONFIGURATIONS,
  AppPermission,
  Configurations,
  EmailTemplates,
  EmailTemplateTypes,
  FIELD_PRESET_LABEL_MAX_LENGTH,
  FieldPresetOption,
  formatSenderName,
  GuestInvitation,
  isGuestInvitationExpired,
  matchesFieldPreset
} from '../models/configurations.model';
import { resolveUserNotificationEmail, User } from '../models/user.model';
import { isEmailInBlockList } from './sesNotifications';
import { findCountryMatch, getCountriesLibrary } from '../services/esnCountries';
import { parseSesRenderedTemplate, ParsedSesRenderedTemplate } from '../services/sesRenderedTemplateParser';
import { resolveRequestEmailLanguage, resolveRequestThreadSubject } from '../services/requestEmailLanguage';
import {
  cleanupRemovedAttachmentsFromS3,
  isS3KeyUploadedByUser,
  requestContainsS3Key
} from '../services/attachmentCleanup';
import { getAuthenticatedUser } from '../services/controllerAuth';
import { getDdbRecordOrNull, isDdbNotFoundError, toPlainObject } from '../utils/ddbHelpers';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';
import { logSesEmailSent } from '../services/sesEmailLogger';
import { getWarsawTodayIso, resolveNbpEurRatesForDates } from '../services/nbpExchangeRate';
import { signS3GetUrl } from '../services/s3SignedUrls';
import {
  DEFAULT_SES_TEMPLATE_SUBJECTS,
  ensureSesTemplateExists,
  getSESTemplateName,
  resolveEmailLogoUrl
} from '../services/sesTemplates';

const STAGE = process.env.STAGE || 'dev';
const APP_DOMAIN = process.env.APP_DOMAIN || 'finances.esn-poland.link';
const BASE_URL = `https://${APP_DOMAIN}`;
const SES_CONFIG = {
  source: process.env.SES_SOURCE_ADDRESS || 'no-reply@esn-poland.link',
  sourceArn: process.env.SES_IDENTITY_ARN,
  region: process.env.SES_REGION
};
const DDB_TABLES = {
  requests: process.env.DDB_TABLE_financial_requests || 'esn-poland-finances-dev-financial_requests',
  documents: process.env.DDB_TABLE_accounting_documents,
  documentInbox: process.env.DDB_TABLE_document_inbox,
  subledgers: process.env.DDB_TABLE_financial_subledgers,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports,
  transactions: process.env.DDB_TABLE_cashflow_transactions,
  configurations: process.env.DDB_TABLE_configurations,
  users: process.env.DDB_TABLE_users
};
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || 'esn-poland-finances-media';
const S3_ASSETS_FOLDER = process.env.S3_ASSETS_FOLDER || `assets/${STAGE}`;

const ddb = new DynamoDB();
const ses = new SES();
const sesv2 = new SESv2Client({ region: SES_CONFIG.region });
const s3 = new S3();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new RequestsHandler(ev, cb).handleRequest();

class RequestsHandler extends ResourceController {
  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
  }

  protected async getResource(): Promise<any> {
    return this.getResources();
  }

  protected async postResources(): Promise<any> {
    return this.postResource();
  }

  protected async patchResources(): Promise<any> {
    return this.patchResource();
  }

  protected async deleteResources(): Promise<any> {
    return this.deleteResource();
  }

  private getRequestId(): string | undefined {
    if (this.pathParameters?.year && this.pathParameters?.id) {
      return `${decodeURIComponent(this.pathParameters.id)}/${decodeURIComponent(this.pathParameters.year)}`;
    }
    const id = this.pathParameters?.id || this.queryParams?.id || this.body?.requestId;
    if (id) {
      return decodeURIComponent(id);
    }
    return undefined;
  }

  /**
   * GET /requests or GET /requests/{id}
   */
  protected async getResources(): Promise<any> {
    const user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    const canViewAll =
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
      user.hasPermission(AppPermission.REQUESTS.EXPORT) ||
      user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
      user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
      user.hasPermission(AppPermission.REQUESTS.PARENT);

    const requestId = this.getRequestId();

    if (requestId) {
      const decodedId = requestId;
      const raw = await getDdbRecordOrNull(ddb, {
        TableName: DDB_TABLES.requests,
        Key: { requestId: decodedId }
      });

      if (!raw) {
        throw new HandledError('Request not found');
      }

      const request = new FinancialRequest(raw);
      const isOwner = request.isOwnedBy(user);
      // Do not allow reading another user's DRAFT request even with canViewAll
      if (request.status === 'DRAFT' && !isOwner && !user.isAdministrator) {
        this.returnStatusCode = 403;
        throw new HandledError('Access denied');
      }
      if (!canViewAll && !isOwner) {
        this.returnStatusCode = 403;
        throw new HandledError('Access denied');
      }

      await this.signRequestAttachments(request);
      const sanitized = this.sanitizeRequestForUser(request, user);
      if (isOwner || this.canViewNotificationEmail(user)) {
        await this.attachResolvedNotificationEmails([sanitized]);
      }
      return sanitized;
    }

    // List all requests if requested and user has view_all permissions
    if (this.queryParams?.all === 'true') {
      if (!canViewAll) {
        this.returnStatusCode = 403;
        throw new HandledError('Access denied');
      }
      const items: any[] = await ddb.scan({
        TableName: DDB_TABLES.requests
      });
      const list = items
        .filter((x: any) => x.status !== 'DRAFT')
        .map((x: any) => this.sanitizeRequestForUser(new FinancialRequest(x), user))
        .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      if (this.canViewNotificationEmail(user)) {
        await this.attachResolvedNotificationEmails(list);
      }
      return list;
    }

    // List requests for a specific user (requires view_all permissions or self)
    if (this.queryParams?.userId) {
      const targetParam = decodeURIComponent(String(this.queryParams.userId)).trim().toLowerCase();
      if (!targetParam) {
        return [];
      }

      // Guests may only query their own userId (strict guest isolation)
      if (user.isGuest) {
        if (targetParam !== String(user.userId || '').toLowerCase()) {
          this.returnStatusCode = 403;
          throw new HandledError('Access denied');
        }
        const rawGuestItems = await this.queryRequestsByCandidateUserIds([user.userId.toLowerCase()]);
        const includeDrafts = this.queryParams?.includeDrafts === 'true';
        return rawGuestItems
          .map((x: any) => new FinancialRequest(x))
          .filter((r: FinancialRequest) => r.isOwnedBy(user) && (includeDrafts || r.status !== 'DRAFT'))
          .map((r: FinancialRequest) => this.sanitizeRequestForUser(r, user))
          .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      }

      let targetUserRecord: any = null;
      if (DDB_TABLES.users) {
        targetUserRecord = await getDdbRecordOrNull(ddb, {
          TableName: DDB_TABLES.users,
          Key: { userId: targetParam }
        });
      }

      const isGuestBoundary = Boolean(user.isGuest || targetUserRecord?.isGuest || targetParam.startsWith('guest_'));
      const targetIdsToCheck = [
        targetParam,
        targetUserRecord?.userId?.toLowerCase(),
        ...(!isGuestBoundary ? [targetUserRecord?.email?.toLowerCase()] : [])
      ].filter(Boolean) as string[];

      const callerIds = new Set(
        [
          user.userId?.toLowerCase(),
          ...(!isGuestBoundary ? [user.email?.toLowerCase()] : [])
        ].filter(Boolean)
      );
      const isTargetSelf = targetIdsToCheck.some(id => callerIds.has(id));

      if (!canViewAll && !isTargetSelf) {
        this.returnStatusCode = 403;
        throw new HandledError('Access denied');
      }

      const includeDrafts = this.queryParams?.includeDrafts === 'true' && isTargetSelf;
      const candidateUserIds = Array.from(new Set(targetIdsToCheck));

      const rawItems = await this.queryRequestsByCandidateUserIds(candidateUserIds);
      const list = rawItems
        .map((x: any) => new FinancialRequest(x))
        .filter((r: FinancialRequest) => {
          if (!includeDrafts && r.status === 'DRAFT') return false;
          if (!canViewAll) return r.isOwnedBy(user);
          if (isGuestBoundary) return Boolean(r.isGuest);
          return !r.isGuest;
        })
        .map((r: FinancialRequest) => this.sanitizeRequestForUser(r, user))
        .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      if (isTargetSelf || this.canViewNotificationEmail(user)) {
        await this.attachResolvedNotificationEmails(list);
      }
      return list;
    }

    // List current user's requests using GSI across canonical user ID (no cross-guest email bleed)
    const candidateUserIds = Array.from(new Set([
      user.userId?.toLowerCase(),
      ...(!user.isGuest ? [user.email?.toLowerCase()] : [])
    ].filter(Boolean))) as string[];

    const rawItems = await this.queryRequestsByCandidateUserIds(candidateUserIds);
    const list = rawItems
      .map((x: any) => new FinancialRequest(x))
      .filter((r: FinancialRequest) => r.isOwnedBy(user))
      .map((r: FinancialRequest) => this.sanitizeRequestForUser(r, user))
      .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    await this.attachResolvedNotificationEmails(list);
    return list;
  }

  private sanitizeRequestForUser(request: FinancialRequest, user: User): FinancialRequest {
    request.userNotificationEmail = undefined;
    const canSeeGuestInvitationMeta =
      user.isAdministrator ||
      user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS);
    if (!canSeeGuestInvitationMeta) {
      request.guestInvitationId = undefined;
    }
    return request;
  }

  private canViewNotificationEmail(user: User): boolean {
    if (!user || user.isGuest) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        user.hasPermission(AppPermission.FINANCES.MANAGE) ||
        user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
        user.hasPermission(AppPermission.FINANCES.DELEGATIONS)
    );
  }

  private async attachResolvedNotificationEmails(requests: FinancialRequest[]): Promise<void> {
    if (!DDB_TABLES.users || !requests.length) return;
    const uniqueUserIds = Array.from(
      new Set(
        requests
          .filter((r) => !r.isGuest && typeof r.userId === 'string' && r.userId.trim().length > 0)
          .map((r) => r.userId.trim().toLowerCase())
      )
    );
    if (uniqueUserIds.length === 0) return;

    const usersById = new Map<string, any>();
    try {
      if (uniqueUserIds.length <= 10) {
        const fetched = await Promise.all(
          uniqueUserIds.map((uid) =>
            getDdbRecordOrNull(ddb, {
              TableName: DDB_TABLES.users,
              Key: { userId: uid }
            })
          )
        );
        for (const rec of fetched) {
          if (rec?.userId) {
            usersById.set(String(rec.userId).toLowerCase(), rec);
          }
        }
      } else {
        const allUsers: any[] =
          (await ddb.scan({
            TableName: DDB_TABLES.users,
            ProjectionExpression: 'userId, email, notificationEmail, isGuest'
          })) || [];
        for (const rec of allUsers) {
          if (rec?.userId) {
            usersById.set(String(rec.userId).toLowerCase(), rec);
          }
        }
      }
    } catch (err) {
      this.logger.warn('Failed to resolve notification emails for requests', { err });
      return;
    }

    for (const r of requests) {
      if (r.isGuest || !r.userId) continue;
      const rec = usersById.get(r.userId.trim().toLowerCase());
      const resolved = resolveUserNotificationEmail(
        rec ? { ...rec, isGuest: Boolean(r.isGuest || rec.isGuest) } : null,
        r.userEmail
      );
      if (resolved) {
        r.userNotificationEmail = resolved.toLowerCase();
      }
    }
  }

  private stripDocumentPayoutFields(documents: any): any {
    if (!Array.isArray(documents)) return documents;
    return documents.map((doc: any) => {
      if (!doc || typeof doc !== 'object') return doc;
      const cleaned = { ...doc };
      delete cleaned.payoutPaidOn;
      return cleaned;
    });
  }

  private extractAllS3KeysFromPayload(payload: any): string[] {
    const keys = new Set<string>();
    const add = (k: unknown) => {
      if (typeof k === 'string' && k.trim()) {
        keys.add(k.trim().replace(/^\/+/, ''));
      }
    };
    if (!payload || typeof payload !== 'object') return [];
    for (const doc of payload.documents || []) {
      add(doc?.attachment?.s3Key);
      add(doc?.proofOfPaymentAttachment?.s3Key);
      for (const att of doc?.proofOfPaymentAttachments || []) add(att?.s3Key);
    }
    add(payload.delegationFormAttachment?.s3Key);
    for (const att of payload.ticketAttachments || []) add(att?.s3Key);
    for (const att of payload.advanceAttachments || []) add(att?.s3Key);
    for (const att of payload.otherReceipts || []) add(att?.s3Key);
    add(payload.paymentConfirmationAttachment?.s3Key);
    for (const att of payload.paymentConfirmationAttachments || []) add(att?.s3Key);
    return Array.from(keys);
  }

  private assertValidIncomingS3Keys(
    payload: any,
    user: User,
    existingRaw?: any,
    allowAnyManagedKey = false
  ): void {
    const incomingKeys = this.extractAllS3KeysFromPayload(payload);
    for (const key of incomingKeys) {
      if (key.includes('..') || key.includes('\\')) {
        this.returnStatusCode = 403;
        throw new HandledError('Invalid or unauthorized attachment key');
      }
      if (existingRaw && requestContainsS3Key(existingRaw, key)) {
        continue;
      }
      if (!key.startsWith(`documents/${STAGE}/`)) {
        this.returnStatusCode = 403;
        throw new HandledError('Invalid or unauthorized attachment key');
      }
      if (!allowAnyManagedKey && !isS3KeyUploadedByUser(key, STAGE, user.userId)) {
        this.returnStatusCode = 403;
        throw new HandledError('Attachment key does not belong to the authenticated user');
      }
    }
  }

  private async queryRequestsByCandidateUserIds(candidateUserIds: string[]): Promise<any[]> {
    const queryPromises = candidateUserIds.map(uid =>
      ddb.query({
        TableName: DDB_TABLES.requests,
        IndexName: 'byUser',
        KeyConditionExpression: 'userId = :uid',
        ExpressionAttributeValues: {
          ':uid': uid
        },
        ScanIndexForward: false
      }).catch(err => {
        if (isDdbNotFoundError(err)) {
          return [] as any[];
        }
        this.logger.warn(`Failed to query requests by index for user ID ${uid}`, err);
        throw err;
      })
    );

    const queryResults = await Promise.all(queryPromises);
    const itemsMap = new Map<string, any>();
    for (const res of queryResults) {
      if (Array.isArray(res)) {
        for (const item of res) {
          if (item?.requestId && !itemsMap.has(item.requestId)) {
            itemsMap.set(item.requestId, item);
          }
        }
      }
    }
    return Array.from(itemsMap.values());
  }

  /**
   * POST /requests
   * Creates or submits a new request
   */
  protected async postResource(): Promise<any> {
    const user = await this.getFreshAuthenticatedUser();
    const body = { ...(this.body || {}) };
    await this.validateRequestPayload(body);
    const status = body.status === 'SUBMITTED' ? 'SUBMITTED' : 'DRAFT';
    if (status === 'SUBMITTED' && (body.requestType || 'INVOICE_TO_PAY') === 'ADVANCE_PAYMENT') {
      const firstDate = String(body.expectedFirstExpenseDate || '').trim();
      const lastDate = String(body.expectedLastExpenseDate || '').trim();
      if (!firstDate || !lastDate) {
        this.returnStatusCode = 400;
        throw new HandledError('Expected dates of first and last expense are required for advance requests');
      }
      if (lastDate < firstDate) {
        this.returnStatusCode = 400;
        throw new HandledError('Expected last expense date cannot be earlier than first expense date');
      }
    }
    delete body.adminRemarks;
    delete body.corrected;
    delete body.correctedAmount;
    delete body.correctedAmountEUR;
    delete body.correctionNote;
    delete body.correctedAt;
    delete body.delegationCorrected;
    delete body.delegationCorrectedAmount;
    delete body.delegationCorrectionNote;
    delete body.delegationCorrectedAt;
    delete body.paymentConfirmationAttachment;
    delete body.paymentConfirmationAttachments;
    delete body.statusHistory;
    delete body.submittedAt;
    delete body.threadEmailSubject;
    delete body.userNotificationEmail;
    if (Array.isArray(body.documents)) {
      body.documents = this.stripDocumentPayoutFields(body.documents);
    }
    this.assertValidIncomingS3Keys(body, user, null, false);
    const year = new Date().getFullYear();

    const previewRequest = new FinancialRequest(body);
    if (user.isGuest) {
      const invitation = await this.assertActiveGuestSubmission(user, previewRequest, true);
      this.enforceGuestLockedFields(body, invitation);
      if (status === 'DRAFT') {
        await this.assertGuestDraftLimit(user);
      }
    }
    await this.assertAllowedPresetIds(user, body, null);

    let sequenceNumber: number | undefined;
    let requestId: string;

    if (status === 'SUBMITTED') {
      sequenceNumber = await this.getNextSequenceNumber(year);
      requestId = `${sequenceNumber}/${year}`;
    } else {
      requestId = `draft_${randomUUID().replace(/-/g, '')}`;
    }

    // Always prefer user's current primary section from DynamoDB, falling back to body.section
    const section = user.section || user.sectionCode || body.section || '';
    let country = body.country;

    // Resolve country matching the section
    country = await this.resolveCountryFromSection(user, section, country);

    const request = new FinancialRequest({
      ...body,
      requestId,
      year,
      sequenceNumber,
      userId: user.userId.toLowerCase(),
      userNickname: (user.nickname || user.preferredUsername || user.userId).toLowerCase(),
      userPreferredUsername: (user.preferredUsername || user.nickname || user.userId).toLowerCase(),
      userDisplayName: user.getDisplayName(),
      userEmail: user.email,
      userAvatarURL: user.avatarURL || '',
      section,
      country,
      extendedRoles: user.extendedRoles || [],
      isGuest: !!user.isGuest,
      guestInvitationId: user.guestInvitationId,
      guestPurpose: user.guestPurpose,
      status,
      statusHistory: [
        {
          status,
          timestamp: new Date().toISOString(),
          updatedBy: user.getDisplayName() || user.userId,
          comment: status === 'SUBMITTED' ? 'Initial submission' : 'Draft created'
        }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    if (request.status === 'SUBMITTED') {
      request.submittedAt = request.createdAt;
      const configs = await this.getConfigurations();
      request.preferredLanguage = resolveRequestEmailLanguage(request, configs, {
        respectExistingPreferredLanguage: false
      });
      if (configs.threadRequestEmails) {
        request.threadEmailSubject = resolveRequestThreadSubject(request, request.preferredLanguage, configs);
      }
    } else {
      request.threadEmailSubject = undefined;
    }

    this.clearUnusedEurBankFields(request);

    if (status === 'SUBMITTED') {
      const initialRequestId = request.requestId;
      if (user.isGuest && user.guestInvitationId) {
        await this.markGuestInvitationUsed(user.guestInvitationId, initialRequestId);
      }
      await this.putNumberedRequestWithRetry(request, year);
      if (user.isGuest && user.guestInvitationId && request.requestId !== initialRequestId) {
        await this.syncGuestInvitationSubmittedRequestId(user.guestInvitationId, request.requestId);
      }
    } else {
      await ddb.put({
        TableName: DDB_TABLES.requests,
        Item: toPlainObject(request)
      });
    }

    if (request.status === 'SUBMITTED') {
      await this.sendRequestNotificationEmail(request, 'SUBMITTED', 'Initial submission', user);
      await this.sendManagerNewRequestNotifications(request, user);
    }

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'REQUESTS',
      action: request.status === 'SUBMITTED' ? 'REQUEST_SUBMITTED' : 'REQUEST_CREATED',
      summary: request.status === 'SUBMITTED'
        ? `Financial request ${request.requestId} submitted`
        : `Financial request draft ${request.requestId} created`,
      actor: user,
      entityType: 'REQUEST',
      entityId: request.requestId,
      entityLabel: `${request.requestId} (${request.requestType})`,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: {
        requestType: request.requestType,
        status: request.status,
        year: request.year,
        totalGrossAmount: request.totalGrossAmount
      }
    });

    return this.sanitizeRequestForUser(request, user);
  }

  /**
   * PATCH /requests/{id}
   * Updates an existing request (only if DRAFT or CHANGES_REQUESTED)
   */
  protected async patchResource(): Promise<any> {
    const user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    const requestId = this.getRequestId();
    if (!requestId) throw new HandledError('Missing requestId parameter');

    const decodedId = requestId;
    const raw = await getDdbRecordOrNull(ddb, {
      TableName: DDB_TABLES.requests,
      Key: { requestId: decodedId }
    });

    if (!raw) throw new HandledError('Request not found');
    const existing = new FinancialRequest(raw);

    const isOwner = existing.isOwnedBy(user);
    const canManage =
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.REQUESTS.PARENT) ||
      user.hasPermission(AppPermission.REQUESTS.MANAGE);
    const canPayouts =
      canManage ||
      user.hasPermission(AppPermission.REQUESTS.PAYOUTS);

    const rawUpdates = { ...(this.body || {}) };
    await this.validateRequestPayload(rawUpdates, existing.requestType);
    const updatedStatus = rawUpdates.status || existing.status;

    const effectiveReqType = rawUpdates.requestType || existing.requestType;
    const isSubmittingNow = isOwner && existing.status !== 'SUBMITTED' && updatedStatus === 'SUBMITTED';
    const nextFirstExpectedDate =
      rawUpdates.expectedFirstExpenseDate !== undefined
        ? String(rawUpdates.expectedFirstExpenseDate || '').trim()
        : String(existing.expectedFirstExpenseDate || '').trim();
    const nextExpectedDate =
      rawUpdates.expectedLastExpenseDate !== undefined
        ? String(rawUpdates.expectedLastExpenseDate || '').trim()
        : String(existing.expectedLastExpenseDate || '').trim();
    if (effectiveReqType === 'ADVANCE_PAYMENT') {
      if (isSubmittingNow && (!nextFirstExpectedDate || !nextExpectedDate)) {
        this.returnStatusCode = 400;
        throw new HandledError('Expected dates of first and last expense are required for advance requests');
      }
      if (nextFirstExpectedDate && nextExpectedDate && nextExpectedDate < nextFirstExpectedDate) {
        this.returnStatusCode = 400;
        throw new HandledError('Expected last expense date cannot be earlier than first expense date');
      }
    }

    if (existing.status === 'DRAFT' && !isOwner && !user.isAdministrator) {
      this.returnStatusCode = 403;
      throw new HandledError('Access denied');
    }

    // Permission check: either owner modifying an editable request, a manager, or payout officer marking an APPROVED request as paid / partial payout
    const isPayoutOnlyActor = !canManage && canPayouts;
    const isAuthorizedPayout =
      canPayouts &&
      existing.status === 'APPROVED' &&
      (updatedStatus === 'PAID' || (updatedStatus === 'APPROVED' && Array.isArray(rawUpdates.documents)));
    if (!isOwner && !canManage && !isAuthorizedPayout) {
      this.returnStatusCode = 403;
      throw new HandledError('Access denied');
    }

    if (isPayoutOnlyActor && !isAuthorizedPayout && !(isOwner && existing.canEdit())) {
      this.returnStatusCode = 403;
      throw new HandledError('Payout role can only update payout status on APPROVED requests');
    }

    if (isOwner && !canManage && !isAuthorizedPayout && !existing.canEdit()) {
      this.returnStatusCode = 403;
      throw new HandledError('This request cannot be modified in its current status');
    }

    // Security check: non-managers cannot mutate administrative fields or perform unauthorized status transitions
    if (!canManage && !isAuthorizedPayout) {
      const canStayOrBecomeDraft =
        existing.status === 'DRAFT' && !existing.sequenceNumber && !existing.submittedAt;
      const isAllowedStatus =
        (updatedStatus === 'DRAFT' && canStayOrBecomeDraft) ||
        updatedStatus === 'SUBMITTED' ||
        (existing.canEdit() && updatedStatus === existing.status);
      if (!isAllowedStatus) {
        this.returnStatusCode = 403;
        throw new HandledError('Unauthorized status transition');
      }
    }

    // Build sanitized update object to prevent Mass Assignment
    const updates: Record<string, any> = {};
    if (!canManage && isAuthorizedPayout) {
      if (rawUpdates.status !== undefined && rawUpdates.status !== 'PAID' && rawUpdates.status !== 'APPROVED') {
        this.returnStatusCode = 403;
        throw new HandledError('Payout role can only keep APPROVED or transition APPROVED requests to PAID');
      }
      if (rawUpdates.status === 'PAID' || rawUpdates.status === 'APPROVED') {
        updates.status = rawUpdates.status;
      }
      if (rawUpdates.historyNote !== undefined) updates.historyNote = rawUpdates.historyNote;
      if (rawUpdates.paymentConfirmationAttachment !== undefined) {
        updates.paymentConfirmationAttachment = rawUpdates.paymentConfirmationAttachment;
      }
      if (rawUpdates.paymentConfirmationAttachments !== undefined) {
        updates.paymentConfirmationAttachments = rawUpdates.paymentConfirmationAttachments;
      }
      if (Array.isArray(rawUpdates.documents) && Array.isArray(existing.documents)) {
        updates.documents = existing.documents.map((origDoc: any, idx: number) => {
          const incomingDoc =
            rawUpdates.documents.find((d: any) => d?.id && origDoc?.id && d.id === origDoc.id) ||
            rawUpdates.documents[idx];
          if (!incomingDoc) return origDoc;
          return {
            ...origDoc,
            ...(incomingDoc.payoutPaidOn !== undefined ? { payoutPaidOn: incomingDoc.payoutPaidOn } : {}),
            ...(incomingDoc.proofOfPaymentAttachment !== undefined
              ? { proofOfPaymentAttachment: incomingDoc.proofOfPaymentAttachment }
              : {}),
            ...(incomingDoc.proofOfPaymentAttachments !== undefined
              ? { proofOfPaymentAttachments: incomingDoc.proofOfPaymentAttachments }
              : {})
          };
        });
      }
    } else {
      const protectedFields = new Set([
        'requestId',
        'year',
        'sequenceNumber',
        'userId',
        'userNickname',
        'userPreferredUsername',
        'userDisplayName',
        'userEmail',
        'userNotificationEmail',
        'userAvatarURL',
        'extendedRoles',
        'isGuest',
        'guestInvitationId',
        'guestPurpose',
        'statusHistory',
        'createdAt',
        'submittedAt',
        'threadEmailSubject',
        'skipStatusHistory'
      ]);
      if (!canManage) {
        protectedFields.add('adminRemarks');
        protectedFields.add('corrected');
        protectedFields.add('correctedAmount');
        protectedFields.add('correctedAmountEUR');
        protectedFields.add('correctionNote');
        protectedFields.add('correctedAt');
        protectedFields.add('delegationCorrected');
        protectedFields.add('delegationCorrectedAmount');
        protectedFields.add('delegationCorrectionNote');
        protectedFields.add('delegationCorrectedAt');
        protectedFields.add('paymentConfirmationAttachment');
        protectedFields.add('paymentConfirmationAttachments');
      }
      for (const [key, val] of Object.entries(rawUpdates)) {
        if (!protectedFields.has(key)) {
          updates[key] = val;
        }
      }
      if (!canManage && Array.isArray(updates.documents)) {
        updates.documents = this.stripDocumentPayoutFields(updates.documents);
      }
    }

    this.assertValidIncomingS3Keys(updates, user, raw, user.isAdministrator || user.isManager);

    if (user.isGuest) {
      const guestPreview = new FinancialRequest({
        ...existing,
        ...updates
      });
      const isNewDraftSubmission = existing.status === 'DRAFT' && updatedStatus === 'SUBMITTED';
      const invitation = await this.assertActiveGuestSubmission(user, guestPreview, isNewDraftSubmission);
      this.enforceGuestLockedFields(updates, invitation);
    }

    if (canManage || !isAuthorizedPayout) {
      await this.assertAllowedPresetIds(user, updates, existing);
    }

    let targetRequestId = existing.requestId;
    let targetYear = existing.year;
    let targetSeqNumber = existing.sequenceNumber;
    let isTransitioningFromDraftToSubmitted = false;

    if (existing.status === 'DRAFT' && updatedStatus === 'SUBMITTED') {
      isTransitioningFromDraftToSubmitted = true;
      targetYear = new Date().getFullYear();
      targetSeqNumber = await this.getNextSequenceNumber(targetYear);
      targetRequestId = `${targetSeqNumber}/${targetYear}`;
    }

    if (isOwner && existing.canEdit()) {
      const freshUser = await this.getFreshAuthenticatedUser();
      const section = updates.section || freshUser.section || freshUser.sectionCode || existing.section;
      const country = await this.resolveCountryFromSection(
        freshUser,
        section,
        updates.country || existing.country,
        existing.country
      );
      updates.section = section;
      updates.country = country;
    }

    const isAdvanceOrDelegation =
      existing.requestType === 'ADVANCE_PAYMENT' ||
      existing.requestType === 'DELEGATION_SETTLEMENT';

    // Auto-transition to PAID if all documents are paid
    let finalStatus = updates.status ?? existing.status;
    const isApprovedWithDocs =
      !isAdvanceOrDelegation &&
      existing.status === 'APPROVED' &&
      Array.isArray(updates.documents) &&
      updates.documents.length > 0;
    const isLastDocumentPaid = isApprovedWithDocs && updates.documents.every((d: any) => Boolean(d.payoutPaidOn));
    if (isLastDocumentPaid) {
      finalStatus = 'PAID';
    }

    if (!isAdvanceOrDelegation && finalStatus === 'PAID') {
      const docsToUpdate = updates.documents || existing.documents;
      if (Array.isArray(docsToUpdate)) {
        updates.documents = docsToUpdate.map((d: any) => ({
          ...d,
          payoutPaidOn: d.payoutPaidOn || new Date().toISOString()
        }));
      }
    }

    if (Array.isArray(updates.paymentConfirmationAttachments)) {
      updates.paymentConfirmationAttachment = updates.paymentConfirmationAttachments[0] || null;
    }

    const skipStatusHistory = canManage && Boolean(rawUpdates.skipStatusHistory);

    const defaultComment =
      isTransitioningFromDraftToSubmitted
        ? 'Initial submission'
        : updatedStatus === 'SUBMITTED'
        ? 'Resubmitted after corrections'
        : canManage && existing.status !== finalStatus
        ? `Status changed to ${finalStatus}`
        : 'Updated';

    const shouldAddHistory = !skipStatusHistory && (existing.status !== finalStatus || Boolean(updates.historyNote));

    const now = new Date();
    const newHistoryEntries: any[] = [];

    if (shouldAddHistory) {
      const isDocumentPayoutSplit =
        !isAdvanceOrDelegation &&
        existing.status === 'APPROVED' &&
        finalStatus === 'PAID' &&
        isApprovedWithDocs &&
        updates.historyNote &&
        updates.historyNote !== 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED';

      if (isDocumentPayoutSplit) {
        // Record the document(s) marked as paid under APPROVED status
        newHistoryEntries.push({
          status: 'APPROVED',
          timestamp: now.toISOString(),
          updatedBy: user.getDisplayName() || user.userId,
          comment: updates.historyNote
        });
        // Follow up with request transition to PAID (Payout completed)
        newHistoryEntries.push({
          status: 'PAID',
          timestamp: new Date(now.getTime() + 100).toISOString(),
          updatedBy: user.getDisplayName() || user.userId,
          comment: 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED'
        });
      } else {
        let finalComment = updates.historyNote || defaultComment;
        if (isAdvanceOrDelegation && finalStatus === 'PAID') {
          if (finalComment) {
            const docPaidMatch = finalComment.match(/^Document(?:s)? marked as paid(?:\s*\((.*)\))?$/i);
            if (docPaidMatch) {
              finalComment = docPaidMatch[1]?.trim() || 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED';
            }
          } else {
            finalComment = 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED';
          }
        }
        newHistoryEntries.push({
          status: finalStatus,
          timestamp: now.toISOString(),
          updatedBy: user.getDisplayName() || user.userId,
          comment: finalComment
        });
      }
    }

    const wasAlreadySubmitted = existing.status !== 'DRAFT' || Boolean(existing.submittedAt);
    if (wasAlreadySubmitted) {
      delete updates.preferredLanguage;
    }
    delete updates.threadEmailSubject;
    delete updates.userNotificationEmail;
    delete updates.correctedAt;
    delete updates.delegationCorrectedAt;

    if (canManage) {
      const requestedCorrected =
        updates.corrected !== undefined ? updates.corrected : updates.delegationCorrected;
      if (requestedCorrected === true) {
        const incomingNote =
          updates.correctionNote !== undefined
            ? updates.correctionNote
            : updates.delegationCorrectionNote;
        const note = String(
          incomingNote !== undefined ? incomingNote : existing.correctionNote || ''
        ).trim();
        if (!note) {
          this.returnStatusCode = 400;
          throw new HandledError('Correction description is required when marking a request as corrected');
        }
        updates.corrected = true;
        updates.correctionNote = note;
        if (updates.correctedAmount === undefined && updates.delegationCorrectedAmount !== undefined) {
          updates.correctedAmount = updates.delegationCorrectedAmount;
        }
        updates.correctedAt =
          existing.corrected && existing.correctedAt
            ? existing.correctedAt
            : now.toISOString().substring(0, 10);
        // Clear legacy fields so they don't linger or conflict
        updates.delegationCorrected = undefined;
        updates.delegationCorrectedAmount = undefined;
        updates.delegationCorrectionNote = undefined;
      } else if (requestedCorrected === false) {
        updates.corrected = undefined;
        updates.correctedAmount = undefined;
        updates.correctedAmountEUR = undefined;
        updates.correctionNote = undefined;
        updates.correctedAt = undefined;
        updates.delegationCorrected = undefined;
        updates.delegationCorrectedAmount = undefined;
        updates.delegationCorrectionNote = undefined;
      }
    }

    const updated = new FinancialRequest({
      ...existing,
      ...updates,
      requestId: targetRequestId,
      year: targetYear,
      sequenceNumber: targetSeqNumber,
      userId: isOwner && user.userId ? user.userId.toLowerCase() : existing.userId,
      userNickname: isOwner
        ? (user.nickname?.toLowerCase() || user.preferredUsername?.toLowerCase() || existing.userNickname || user.userId.toLowerCase())
        : (existing.userNickname || existing.userId),
      userPreferredUsername: isOwner
        ? (user.preferredUsername?.toLowerCase() || user.nickname?.toLowerCase() || existing.userPreferredUsername || user.userId.toLowerCase())
        : (existing.userPreferredUsername || existing.userId),
      userDisplayName: isOwner ? (user.getDisplayName() || existing.userDisplayName) : existing.userDisplayName,
      userEmail: isOwner ? (user.email || existing.userEmail) : existing.userEmail,
      status: finalStatus,
      adminRemarks: typeof updates.adminRemarks !== 'undefined' ? updates.adminRemarks : existing.adminRemarks,
      statusHistory: [...(existing.statusHistory || []), ...newHistoryEntries],
      updatedAt: now.toISOString()
    });

    if (updatedStatus === 'SUBMITTED' && !updated.submittedAt) {
      updated.submittedAt = updated.updatedAt;
    }
    if (finalStatus === 'SUBMITTED' && (!wasAlreadySubmitted || !updated.preferredLanguage)) {
      const configs = await this.getConfigurations();
      updated.preferredLanguage = resolveRequestEmailLanguage(updated, configs, {
        respectExistingPreferredLanguage: wasAlreadySubmitted
      });
      if (configs.threadRequestEmails && !updated.threadEmailSubject) {
        updated.threadEmailSubject = resolveRequestThreadSubject(updated, updated.preferredLanguage, configs);
      }
    }
    const configsCacheForThread =
      isTransitioningFromDraftToSubmitted && updated.threadEmailSubject
        ? await this.getConfigurations()
        : null;

    if (existing.canEdit()) {
      this.clearUnusedEurBankFields(updated);
    }

    if (isTransitioningFromDraftToSubmitted) {
      const guestInvId = user.guestInvitationId || existing.guestInvitationId;
      const initialRequestId = updated.requestId;
      if (user.isGuest && guestInvId) {
        await this.markGuestInvitationUsed(guestInvId, initialRequestId);
      }
      await this.putNumberedRequestWithRetry(updated, targetYear, async (u) => {
        if (configsCacheForThread) {
          u.threadEmailSubject = resolveRequestThreadSubject(u, u.preferredLanguage || 'pl', configsCacheForThread);
        }
      });
      if (user.isGuest && guestInvId && updated.requestId !== initialRequestId) {
        await this.syncGuestInvitationSubmittedRequestId(guestInvId, updated.requestId);
      }
    } else {
      await ddb.put({
        TableName: DDB_TABLES.requests,
        Item: toPlainObject(updated)
      });
    }

    // If migrating from draft to submitted, delete old unnumbered draft item
    if (isTransitioningFromDraftToSubmitted) {
      await ddb.delete({
        TableName: DDB_TABLES.requests,
        Key: { requestId: existing.requestId }
      }).catch(err => {
        this.logger.error('Failed to cleanup old draft item after submission', err);
      });
    }

    await cleanupRemovedAttachmentsFromS3({
      ddb,
      s3,
      bucket: S3_BUCKET_MEDIA,
      stage: STAGE,
      tables: DDB_TABLES,
      prevRecord: existing,
      nextRecord: updated,
      excludeRequestId: updated.requestId
    }).catch((err) => {
      this.logger.warn('Failed to cleanup removed request attachments from S3', { requestId: updated.requestId, err });
    });

    // Send email notification on status transition
    if (existing.status !== finalStatus) {
      await logEntityChange(ddb, {
        level: finalStatus === 'REJECTED' ? 'WARN' : 'INFO',
        category: 'REQUESTS',
        action: `REQUEST_${finalStatus}`,
        summary: `Request ${updated.requestId} status changed: ${existing.status} → ${finalStatus}`,
        actor: user,
        entityType: 'REQUEST',
        entityId: updated.requestId,
        entityLabel: `${updated.requestId} (${updated.requestType})`,
        before: toPlainObject(existing),
        after: toPlainObject(updated),
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
    } else {
      await logEntityChange(ddb, {
        level: 'INFO',
        category: 'REQUESTS',
        action: 'REQUEST_UPDATED',
        summary: `Request ${updated.requestId} updated`,
        actor: user,
        entityType: 'REQUEST',
        entityId: updated.requestId,
        entityLabel: `${updated.requestId} (${updated.requestType})`,
        before: toPlainObject(existing),
        after: toPlainObject(updated),
        skipIfNoChanges: true,
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
    }
    if (existing.status !== finalStatus) {
      const emailComment = newHistoryEntries[newHistoryEntries.length - 1]?.comment || updates.historyNote || defaultComment;
      await this.sendRequestNotificationEmail(
        updated,
        finalStatus,
        emailComment,
        user
      );
      if (finalStatus === 'SUBMITTED') {
        await this.sendManagerNewRequestNotifications(updated, user);
      }
    }

    const sanitized = this.sanitizeRequestForUser(updated, user);
    if (isOwner || this.canViewNotificationEmail(user)) {
      await this.attachResolvedNotificationEmails([sanitized]);
    }
    return sanitized;
  }

  /**
   * DELETE /requests/{id}
   * Only allowed for DRAFT requests
   */
  protected async deleteResource(): Promise<any> {
    const user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    const requestId = this.getRequestId();
    if (!requestId) throw new HandledError('Missing requestId parameter');

    const decodedId = requestId;
    const raw = await getDdbRecordOrNull(ddb, {
      TableName: DDB_TABLES.requests,
      Key: { requestId: decodedId }
    });

    if (!raw) throw new HandledError('Request not found');
    const existing = new FinancialRequest(raw);

    const isOwner = existing.isOwnedBy(user);
    if (!user.isAdministrator && !isOwner) {
      this.returnStatusCode = 403;
      throw new HandledError('Access denied');
    }

    if (existing.status !== 'DRAFT') {
      this.returnStatusCode = 403;
      throw new HandledError('Only draft requests can be deleted');
    }

    await ddb.delete({
      TableName: DDB_TABLES.requests,
      Key: { requestId: decodedId }
    });

    await writeAuditLog(ddb, {
      level: 'WARN',
      category: 'REQUESTS',
      action: 'REQUEST_DELETED',
      summary: `Draft request ${decodedId} deleted`,
      actor: user,
      entityType: 'REQUEST',
      entityId: decodedId,
      entityLabel: `${decodedId} (${existing.requestType})`,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { requestType: existing.requestType, status: existing.status, year: existing.year }
    });

    await cleanupRemovedAttachmentsFromS3({
      ddb,
      s3,
      bucket: S3_BUCKET_MEDIA,
      stage: STAGE,
      tables: DDB_TABLES,
      prevRecord: existing,
      nextRecord: null,
      excludeRequestId: decodedId
    }).catch(err => {
      this.logger.warn('Failed to cleanup S3 attachments for deleted draft', { requestId: decodedId, err });
    });

    return { success: true, deletedId: decodedId };
  }

  private async resolveCountryFromSection(
    user: User,
    section: string | undefined,
    currentCountry?: string,
    fallbackCountry?: string
  ): Promise<string> {
    let country = currentCountry || '';
    let sCode = user.sectionCode;
    if (section && Array.isArray(user.availableSections)) {
      const matchedSection = user.availableSections.find(
        (s: any) => s.name === section || s.code === section
      );
      if (matchedSection?.code) sCode = matchedSection.code;
    }
    const prefix = sCode ? sCode.split('-')[0]?.toUpperCase().trim() : '';
    const countryMatches =
      country && prefix ? findCountryMatch(prefix, [{ name: country, code: country }]) : undefined;

    if (!countryMatches && prefix) {
      let matchedCountry = findCountryMatch(prefix, user.availableCountries || []);
      if (!matchedCountry) {
        const library = await getCountriesLibrary();
        matchedCountry = findCountryMatch(prefix, library);
      }
      if (matchedCountry) {
        country = matchedCountry.name || matchedCountry.code;
      }
    }
    if (!country) {
      country = user.country || fallbackCountry || '';
    }
    return country;
  }

  private async getFreshAuthenticatedUser(): Promise<User> {
    const tokenUser = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    if (DDB_TABLES.users && tokenUser?.userId) {
      try {
        const dbUser = await ddb.get({
          TableName: DDB_TABLES.users,
          Key: { userId: tokenUser.userId.toLowerCase() }
        });
        if (dbUser) {
          return new User({
            ...tokenUser,
            ...dbUser,
            ...(tokenUser.guestPositionPresetId !== undefined
              ? { guestPositionPresetId: tokenUser.guestPositionPresetId }
              : {}),
            ...(tokenUser.guestDefaultSourceOfFundingPresetId !== undefined
              ? { guestDefaultSourceOfFundingPresetId: tokenUser.guestDefaultSourceOfFundingPresetId }
              : {})
          });
        }
      } catch (err) {
        this.logger.warn('Failed to load user record from DB in requests handler', err);
      }
    }
    return tokenUser;
  }

  private async getNextSequenceNumber(year: number): Promise<number> {
    const items: any[] = await ddb.scan({
      TableName: DDB_TABLES.requests,
      FilterExpression: '#yr = :yr',
      ExpressionAttributeNames: { '#yr': 'year' },
      ExpressionAttributeValues: { ':yr': year },
      ProjectionExpression: 'sequenceNumber'
    });

    const maxSeq = items.reduce((max: number, item: any) => {
      const num = Number(item.sequenceNumber) || 0;
      return num > max ? num : max;
    }, 0);

    return maxSeq + 1;
  }

  private async putNumberedRequestWithRetry(
    request: FinancialRequest,
    year: number,
    onSequenceAdvance?: (req: FinancialRequest) => Promise<void>
  ): Promise<void> {
    const maxAttempts = 10;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await ddb.put({
          TableName: DDB_TABLES.requests,
          Item: toPlainObject(request),
          ConditionExpression: 'attribute_not_exists(requestId)'
        });
        return;
      } catch (err: any) {
        const isConflict =
          err?.name === 'ConditionalCheckFailedException' ||
          String(err).includes('ConditionalCheckFailed');
        if (!isConflict || attempt + 1 >= maxAttempts) {
          throw err;
        }
        request.sequenceNumber = (request.sequenceNumber || 0) + 1;
        request.requestId = `${request.sequenceNumber}/${year}`;
        if (onSequenceAdvance) {
          await onSequenceAdvance(request);
        }
      }
    }
  }

  private async assertAllowedPresetIds(
    user: User,
    payload: Record<string, any>,
    existing: FinancialRequest | null
  ): Promise<void> {
    const posIdRaw = payload?.positionPresetId;
    const fundIdRaw = payload?.sourceOfFundingPresetId;
    const posId = typeof posIdRaw === 'string' ? posIdRaw.trim() : '';
    const fundId = typeof fundIdRaw === 'string' ? fundIdRaw.trim() : '';
    if (!posId && !fundId) return;
    // Administrators and request managers may assign any configured preset when reviewing/editing requests
    if (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.REQUESTS.MANAGE)
    ) {
      return;
    }

    const configs = await this.getConfigurations();
    const checkOne = (
      kind: 'position' | 'sourceOfFunding',
      incomingId: string,
      existingId: string | undefined,
      presets: FieldPresetOption[] | undefined,
      guestLockedId: string | undefined,
      positionPresets?: FieldPresetOption[]
    ) => {
      if (!incomingId) return;
      if (existingId && incomingId === existingId.trim()) return;
      if (user.isGuest && guestLockedId && incomingId === guestLockedId.trim()) return;
      const preset = (presets || []).find(p => p && p.id === incomingId);
      if (!preset) return;
      if (!matchesFieldPreset(user, preset, positionPresets)) {
        this.returnStatusCode = 403;
        throw new HandledError(`Forbidden: ${kind} preset is not available for this user`);
      }
    };

    checkOne(
      'position',
      posId,
      existing?.positionPresetId,
      configs?.requestsConfig?.positionPresets,
      user.guestPositionPresetId
    );
    checkOne(
      'sourceOfFunding',
      fundId,
      existing?.sourceOfFundingPresetId,
      configs?.requestsConfig?.sourceOfFundingPresets,
      user.guestDefaultSourceOfFundingPresetId,
      configs?.requestsConfig?.positionPresets
    );
  }

  private enforceGuestLockedFields(
    target: Record<string, any>,
    invitation: GuestInvitation
  ): void {
    const lockedPos = String(invitation.position || '').trim().slice(0, FIELD_PRESET_LABEL_MAX_LENGTH);
    const lockedPosPresetId = String(invitation.positionPresetId || '').trim().slice(0, 100);
    if (lockedPos || lockedPosPresetId) {
      target.position = lockedPos || target.position || '';
      target.positionPresetId = lockedPosPresetId || undefined;
    }

    const lockedFund = String(invitation.defaultSourceOfFunding || '').trim().slice(0, FIELD_PRESET_LABEL_MAX_LENGTH);
    const lockedFundPresetId = String(invitation.defaultSourceOfFundingPresetId || '').trim().slice(0, 100);
    if (lockedFund || lockedFundPresetId) {
      target.sourceOfFunding = lockedFund || target.sourceOfFunding || '';
      target.sourceOfFundingPresetId = lockedFundPresetId || undefined;
    }
  }

  private async assertActiveGuestSubmission(
    user: User,
    requestPreview: FinancialRequest,
    enforceSingleUse: boolean
  ): Promise<GuestInvitation> {
    const configs = await this.getConfigurations();
    if (!configs.guestAccessEnabled) {
      throw new HandledError('Guest access is currently disabled');
    }
    const invitation = (configs.guestInvitations || []).find(
      inv => inv.id === user.guestInvitationId
    );
    if (!invitation) {
      throw new HandledError('Invalid guest invitation link');
    }
    if (invitation.status === 'REVOKED') {
      throw new HandledError('This guest invitation has been revoked');
    }
    if (isGuestInvitationExpired(invitation)) {
      throw new HandledError('This guest invitation has expired');
    }
    if (enforceSingleUse && invitation.status === 'USED' && !invitation.isMultiUse) {
      throw new HandledError('This guest invitation link has already been used');
    }

    const allowedTypes =
      invitation.allowedRequestTypes && invitation.allowedRequestTypes.length > 0
        ? invitation.allowedRequestTypes
        : configs.guestAccessAllowedRequestTypes;
    if (allowedTypes?.length && requestPreview.requestType && !allowedTypes.includes(requestPreview.requestType)) {
      this.returnStatusCode = 403;
      throw new HandledError('Request type not allowed for this guest invitation');
    }

    const maxAmount = invitation.maxAmount ?? user.guestMaxAmount;
    if (maxAmount) {
      const plnPart = requestPreview.getGrossAmountPLN();
      const eurPart = requestPreview.getGrossAmountEUR();
      let effectiveGrossPln = plnPart;
      if (eurPart > 0) {
        const todayIso = getWarsawTodayIso();
        const rateMap = await resolveNbpEurRatesForDates([todayIso]).catch(() => new Map());
        const eurRate = Number(rateMap.get(todayIso)?.rate) || 4.5;
        effectiveGrossPln = Math.round((plnPart + eurPart * eurRate) * 100) / 100;
      }
      if (effectiveGrossPln > maxAmount) {
        this.returnStatusCode = 400;
        throw new HandledError(`Total gross amount exceeds guest limit of ${maxAmount} PLN`);
      }
    }

    return invitation;
  }

  private async assertGuestDraftLimit(user: User): Promise<void> {
    const configs = await this.getConfigurations();
    const invitation = (configs.guestInvitations || []).find(inv => inv.id === user.guestInvitationId);
    const maxDrafts = invitation?.isMultiUse ? 5 : 1;
    const existingRequests = await this.queryRequestsByCandidateUserIds([user.userId.toLowerCase()]);
    const draftCount = existingRequests.filter((r: any) => r?.status === 'DRAFT').length;
    if (draftCount >= maxDrafts) {
      this.returnStatusCode = 400;
      throw new HandledError(`Maximum number of open guest drafts (${maxDrafts}) reached`);
    }
  }

  private async markGuestInvitationUsed(guestInvitationId: string, requestId: string): Promise<void> {
    if (!DDB_TABLES.configurations || !guestInvitationId) return;
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const data = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      });
      if (!data) return;
      const configurations = new Configurations(data);
      const expectedUpdatedAt = configurations.updatedAt;
      const invite = (configurations.guestInvitations || []).find(inv => inv.id === guestInvitationId);
      if (!invite) {
        this.returnStatusCode = 403;
        throw new HandledError('Invalid guest invitation link');
      }
      if (invite.status === 'REVOKED' || isGuestInvitationExpired(invite)) {
        this.returnStatusCode = 403;
        throw new HandledError('Guest invitation is no longer active');
      }
      if (!invite.isMultiUse && invite.status === 'USED') {
        this.returnStatusCode = 409;
        throw new HandledError('This guest invitation link has already been used');
      }
      if (!invite.isMultiUse) {
        invite.status = 'USED';
      }
      const nowIso = new Date().toISOString();
      invite.submittedRequestId = requestId;
      invite.submittedAt = nowIso;
      configurations.updatedAt = nowIso;

      const putParams: any = {
        TableName: DDB_TABLES.configurations,
        Item: toPlainObject(configurations)
      };
      if (expectedUpdatedAt) {
        putParams.ConditionExpression = '#u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': expectedUpdatedAt };
      }

      try {
        await ddb.put(putParams);
        return;
      } catch (err: any) {
        const isConflict =
          err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed');
        if (isConflict && attempt < MAX_ATTEMPTS - 1) {
          continue;
        }
        if (isConflict) {
          this.returnStatusCode = 409;
          throw new HandledError('Concurrent guest invitation update detected, please retry');
        }
        throw err;
      }
    }
  }

  private async syncGuestInvitationSubmittedRequestId(guestInvitationId: string, finalRequestId: string): Promise<void> {
    if (!DDB_TABLES.configurations || !guestInvitationId || !finalRequestId) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const data = await ddb.get({ TableName: DDB_TABLES.configurations, Key: { PK: Configurations.PK } }).catch(() => null);
      if (!data) return;
      const configurations = new Configurations(data);
      const expectedUpdatedAt = configurations.updatedAt;
      const invite = (configurations.guestInvitations || []).find(inv => inv.id === guestInvitationId);
      if (!invite || invite.submittedRequestId === finalRequestId) return;
      invite.submittedRequestId = finalRequestId;
      configurations.updatedAt = new Date().toISOString();
      const putParams: any = {
        TableName: DDB_TABLES.configurations,
        Item: toPlainObject(configurations)
      };
      if (expectedUpdatedAt) {
        putParams.ConditionExpression = '#u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': expectedUpdatedAt };
      }
      try {
        await ddb.put(putParams);
        return;
      } catch (err: any) {
        const isConflict =
          err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed');
        if (!isConflict) return;
      }
    }
  }

  private getTemplateForStatus(status: string, lang: 'pl' | 'en' = 'pl'): EmailTemplates | null {
    if (lang === 'en') {
      switch (status) {
        case 'SUBMITTED':
          return EmailTemplates.REQUEST_SUBMITTED_EN;
        case 'CHANGES_REQUESTED':
          return EmailTemplates.REQUEST_CHANGES_REQUESTED_EN;
        case 'APPROVED':
          return EmailTemplates.REQUEST_APPROVED_EN;
        case 'PAID':
          return EmailTemplates.REQUEST_PAID_EN;
        case 'REJECTED':
          return EmailTemplates.REQUEST_REJECTED_EN;
        default:
          return null;
      }
    } else {
      switch (status) {
        case 'SUBMITTED':
          return EmailTemplates.REQUEST_SUBMITTED_PL;
        case 'CHANGES_REQUESTED':
          return EmailTemplates.REQUEST_CHANGES_REQUESTED_PL;
        case 'APPROVED':
          return EmailTemplates.REQUEST_APPROVED_PL;
        case 'PAID':
          return EmailTemplates.REQUEST_PAID_PL;
        case 'REJECTED':
          return EmailTemplates.REQUEST_REJECTED_PL;
        default:
          return null;
      }
    }
  }

  private getTemplateTypeForStatus(status: string): EmailTemplateTypes | null {
    switch (status) {
      case 'SUBMITTED':
        return EmailTemplateTypes.REQUEST_SUBMITTED;
      case 'CHANGES_REQUESTED':
        return EmailTemplateTypes.REQUEST_CHANGES_REQUESTED;
      case 'APPROVED':
        return EmailTemplateTypes.REQUEST_APPROVED;
      case 'PAID':
        return EmailTemplateTypes.REQUEST_PAID;
      case 'REJECTED':
        return EmailTemplateTypes.REQUEST_REJECTED;
      default:
        return null;
    }
  }

  private clearUnusedEurBankFields(request: FinancialRequest): void {
    if (request.requestType === 'INVOICE_TO_PAY' || !request.isMixedCurrency()) {
      request.accountHolderNameEUR = undefined;
      request.accountHolderAddressEUR = undefined;
      request.ibanEUR = undefined;
      request.swiftBicEUR = undefined;
    }
  }

  private async signRequestAttachments(request: FinancialRequest): Promise<void> {
    const signKey = (key: string) => signS3GetUrl(s3, S3_BUCKET_MEDIA, key);
    if (request.documents) {
      for (const doc of request.documents) {
        if (doc.attachment?.s3Key) {
          doc.attachment.url = await signKey(doc.attachment.s3Key);
        }
        if (doc.proofOfPaymentAttachment?.s3Key) {
          doc.proofOfPaymentAttachment.url = await signKey(doc.proofOfPaymentAttachment.s3Key);
        }
        if (Array.isArray(doc.proofOfPaymentAttachments)) {
          for (const att of doc.proofOfPaymentAttachments) {
            if (att.s3Key) {
              att.url = await signKey(att.s3Key);
            }
          }
        }
      }
    }
    if (request.delegationFormAttachment?.s3Key) {
      request.delegationFormAttachment.url = await signKey(request.delegationFormAttachment.s3Key);
    }
    if (request.ticketAttachments) {
      for (const ticket of request.ticketAttachments) {
        if (ticket.s3Key) {
          ticket.url = await signKey(ticket.s3Key);
        }
      }
    }
    if (request.advanceAttachments) {
      for (const att of request.advanceAttachments) {
        if (att.s3Key) {
          att.url = await signKey(att.s3Key);
        }
      }
    }
    if (request.otherReceipts) {
      for (const receipt of request.otherReceipts) {
        if (receipt.s3Key) {
          receipt.url = await signKey(receipt.s3Key);
        }
      }
    }
    if (request.paymentConfirmationAttachment?.s3Key) {
      request.paymentConfirmationAttachment.url = await signKey(request.paymentConfirmationAttachment.s3Key);
    }
    if (Array.isArray(request.paymentConfirmationAttachments)) {
      for (const att of request.paymentConfirmationAttachments) {
        if (att.s3Key) {
          att.url = await signKey(att.s3Key);
        }
      }
    }
  }

  private formatRequestRoutePath(requestId: string): string {
    if (!requestId.includes('/')) {
      return encodeURIComponent(requestId);
    }
    const parts = requestId.split('/');
    if (parts.length === 2) {
      const [first, second] = parts;
      return /^\d{4}$/.test(first)
        ? `${encodeURIComponent(first)}/${encodeURIComponent(second)}`
        : `${encodeURIComponent(second)}/${encodeURIComponent(first)}`;
    }
    return parts.map(p => encodeURIComponent(p)).join('/');
  }

  private async validateRequestPayload(body: any, existingRequestType?: string): Promise<void> {
    if (!body) return;
    const configs = await this.getConfigurations();
    const maxDocs = configs.requestsConfig?.maxDocumentsPerRequest ?? DEFAULT_REQUESTS_CONFIGURATIONS.maxDocumentsPerRequest;
    const maxFinancialAmount = configs.requestsConfig?.maxFinancialAmount ?? DEFAULT_REQUESTS_CONFIGURATIONS.maxFinancialAmount;

    if (body.currency !== undefined && body.currency !== null && body.currency !== '') {
      if (body.currency !== 'PLN' && body.currency !== 'EUR') {
        this.returnStatusCode = 400;
        throw new HandledError('Invalid request currency (expected PLN or EUR)');
      }
    }

    const effectiveRequestType = body.requestType || existingRequestType;

    const validateOptionalIsoDate = (field: 'expectedFirstExpenseDate' | 'expectedLastExpenseDate') => {
      const rawVal = body[field];
      if (rawVal === undefined || rawVal === null || rawVal === '') return;
      const dateStr = String(rawVal).trim().substring(0, 10);
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
      let isValidCalendarDate = false;
      if (match) {
        const y = Number(match[1]);
        const m = Number(match[2]);
        const d = Number(match[3]);
        const parsed = new Date(Date.UTC(y, m - 1, d));
        isValidCalendarDate =
          parsed.getUTCFullYear() === y &&
          parsed.getUTCMonth() === m - 1 &&
          parsed.getUTCDate() === d;
      }
      if (!isValidCalendarDate) {
        this.returnStatusCode = 400;
        throw new HandledError(`Invalid ${field} (expected YYYY-MM-DD)`);
      }
      body[field] = dateStr;
    };

    validateOptionalIsoDate('expectedFirstExpenseDate');
    validateOptionalIsoDate('expectedLastExpenseDate');
    if (
      body.expectedFirstExpenseDate &&
      body.expectedLastExpenseDate &&
      body.expectedLastExpenseDate < body.expectedFirstExpenseDate
    ) {
      this.returnStatusCode = 400;
      throw new HandledError('Expected last expense date cannot be earlier than first expense date');
    }

    const parseOptionalFiniteNumber = (val: unknown, label: string): number | undefined => {
      if (val === undefined || val === null || val === '') return undefined;
      const num = Number(val);
      if (!Number.isFinite(num)) {
        throw new HandledError(`Invalid numeric value for ${label}`);
      }
      if (num < 0) {
        throw new HandledError('Financial amounts cannot be negative');
      }
      return num;
    };

    if (Array.isArray(body.documents)) {
      if (body.documents.length > maxDocs) {
        throw new HandledError(`Maximum number of documents (${maxDocs}) exceeded`);
      }
      for (const doc of body.documents) {
        if (doc?.currency !== undefined && doc.currency !== null && doc.currency !== '') {
          const docCurr = String(doc.currency);
          const isPlnOrEur = docCurr === 'PLN' || docCurr === 'EUR';
          const isValidForeignReimbursement =
            effectiveRequestType === 'INVOICE_REIMBURSEMENT' &&
            /^[A-Z]{3}$/.test(docCurr) &&
            typeof doc?.originalCurrency === 'string' &&
            doc.originalCurrency.trim().length > 0 &&
            Number(doc?.exchangeRate) > 0;
          if (!isPlnOrEur && !isValidForeignReimbursement) {
            this.returnStatusCode = 400;
            throw new HandledError('Invalid document currency');
          }
        }
        const gross = parseOptionalFiniteNumber(doc?.grossAmount, 'document.grossAmount');
        const vat = parseOptionalFiniteNumber(doc?.vatAmount, 'document.vatAmount');
        const origGross = parseOptionalFiniteNumber(doc?.originalAmount, 'document.originalAmount');
        const origVat = parseOptionalFiniteNumber(doc?.originalVatAmount, 'document.originalVatAmount');

        if (
          (gross !== undefined && gross > maxFinancialAmount) ||
          (origGross !== undefined && origGross > maxFinancialAmount)
        ) {
          throw new HandledError(`Document gross amount exceeds maximum allowed limit (${maxFinancialAmount})`);
        }

        if (gross !== undefined && vat !== undefined && vat > gross) {
          throw new HandledError('VAT amount cannot exceed gross amount');
        }
        if (origGross !== undefined && origVat !== undefined && origVat > origGross) {
          throw new HandledError('VAT amount cannot exceed gross amount');
        }
        const exchangeRate = parseOptionalFiniteNumber(doc?.exchangeRate, 'document.exchangeRate');
        if (
          effectiveRequestType === 'INVOICE_REIMBURSEMENT' &&
          origGross !== undefined &&
          exchangeRate !== undefined &&
          exchangeRate > 0 &&
          gross !== undefined
        ) {
          const expectedGross = Math.round(origGross * exchangeRate * 100) / 100;
          const tolerance = Math.max(0.05, expectedGross * 0.01);
          if (Math.abs(gross - expectedGross) > tolerance) {
            this.returnStatusCode = 400;
            throw new HandledError('Document gross amount does not match originalAmount * exchangeRate');
          }
        }
      }
    }

    const totalGross = parseOptionalFiniteNumber(body.totalGrossAmount, 'totalGrossAmount');
    parseOptionalFiniteNumber(body.totalVatAmount, 'totalVatAmount');
    const reqPLN = parseOptionalFiniteNumber(body.requestedAmountPLN, 'requestedAmountPLN');
    const delAmount = parseOptionalFiniteNumber(body.delegationTotalAmount, 'delegationTotalAmount');
    const correctedAmt =
      body.correctedAmount === '' || body.correctedAmount === null
        ? undefined
        : parseOptionalFiniteNumber(body.correctedAmount, 'correctedAmount');
    const correctedAmtEur =
      body.correctedAmountEUR === '' || body.correctedAmountEUR === null
        ? undefined
        : parseOptionalFiniteNumber(body.correctedAmountEUR, 'correctedAmountEUR');
    const delCorrectedAmount =
      body.delegationCorrectedAmount === '' || body.delegationCorrectedAmount === null
        ? undefined
        : parseOptionalFiniteNumber(body.delegationCorrectedAmount, 'delegationCorrectedAmount');

    if (totalGross !== undefined && totalGross > maxFinancialAmount) {
      throw new HandledError(`Total gross amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (reqPLN !== undefined && reqPLN > maxFinancialAmount) {
      throw new HandledError(`Requested amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (delAmount !== undefined && delAmount > maxFinancialAmount) {
      throw new HandledError(`Delegation total amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (correctedAmt !== undefined && correctedAmt > maxFinancialAmount) {
      throw new HandledError(`Corrected amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (correctedAmtEur !== undefined && correctedAmtEur > maxFinancialAmount) {
      throw new HandledError(`Corrected EUR amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (delCorrectedAmount !== undefined && delCorrectedAmount > maxFinancialAmount) {
      throw new HandledError(`Delegation corrected amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
  }

  private configurations: Configurations | null = null;

  private async getConfigurations(): Promise<Configurations> {
    if (this.configurations) return this.configurations;
    if (!DDB_TABLES.configurations) {
      this.configurations = new Configurations({ PK: Configurations.PK });
      return this.configurations;
    }
    try {
      const data = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      });
      this.configurations = new Configurations(data || { PK: Configurations.PK });
    } catch (err) {
      this.configurations = new Configurations({ PK: Configurations.PK });
    }
    return this.configurations;
  }

  private async sendRequestNotificationEmail(
    request: FinancialRequest,
    targetStatus: string,
    comment?: string,
    actor?: User
  ): Promise<void> {
    if (targetStatus === 'DRAFT' || targetStatus === 'IN_REVIEW') return;

    let recipientEmail = (request.userEmail || '').trim();
    try {
      const templateType = this.getTemplateTypeForStatus(targetStatus);
      if (!templateType) return;

      let userRecord: any = null;
      if (request.userId && DDB_TABLES.users) {
        try {
          userRecord = await ddb.get({
            TableName: DDB_TABLES.users,
            Key: { userId: request.userId.toLowerCase() }
          });
          if (userRecord && Array.isArray(userRecord.disabledEmailNotifications)) {
            if (userRecord.disabledEmailNotifications.includes(templateType)) {
              this.logger.info(`Skipping email notification (${templateType}), disabled by user preferences`, {
                userId: request.userId,
                email: resolveUserNotificationEmail(userRecord, request.userEmail),
                templateType
              });
              return;
            }
          }
        } catch (dbErr) {
          this.logger.warn('Failed to check user email notification preferences, proceeding with email', { err: dbErr });
        }
      }

      recipientEmail = resolveUserNotificationEmail(
        userRecord ? { ...userRecord, isGuest: Boolean(request.isGuest || userRecord.isGuest) } : null,
        request.userEmail
      );
      if (!recipientEmail) return;

      if (await isEmailInBlockList(recipientEmail)) {
        this.logger.warn('Skipping email notification, recipient is in blocklist', { email: recipientEmail });
        return;
      }

      const configurations = await this.getConfigurations();
      const lang = resolveRequestEmailLanguage(request, configurations);
      const isThreaded = !!configurations.threadRequestEmails;
      const lockedThreadSubject = isThreaded
        ? resolveRequestThreadSubject(request, lang, configurations)
        : undefined;

      // Persist thread language / subject on the first email for legacy or un-locked requests
      const shouldPersistLang = !request.preferredLanguage;
      const shouldPersistThreadSubject = Boolean(isThreaded && !request.threadEmailSubject && lockedThreadSubject);
      if (shouldPersistLang || shouldPersistThreadSubject) {
        request.preferredLanguage = request.preferredLanguage || lang;
        if (shouldPersistThreadSubject && lockedThreadSubject) {
          request.threadEmailSubject = lockedThreadSubject;
        }
        try {
          const updateClauses: string[] = [];
          const exprValues: Record<string, any> = {};
          if (shouldPersistLang) {
            updateClauses.push('preferredLanguage = if_not_exists(preferredLanguage, :lang)');
            exprValues[':lang'] = request.preferredLanguage;
          }
          if (shouldPersistThreadSubject && lockedThreadSubject) {
            updateClauses.push('threadEmailSubject = if_not_exists(threadEmailSubject, :subj)');
            exprValues[':subj'] = lockedThreadSubject;
          }
          if (updateClauses.length > 0 && DDB_TABLES.requests && request.requestId) {
            await ddb.update({
              TableName: DDB_TABLES.requests,
              Key: { requestId: request.requestId },
              UpdateExpression: `SET ${updateClauses.join(', ')}`,
              ConditionExpression: 'attribute_exists(requestId)',
              ExpressionAttributeValues: exprValues
            });
          }
        } catch (persistErr) {
          this.logger.warn('Failed to persist locked email language/subject on request', {
            requestId: request.requestId,
            err: persistErr
          });
        }
      }

      const templateEnum = this.getTemplateForStatus(targetStatus, lang);
      if (!templateEnum) return;

      const templateName = getSESTemplateName(templateEnum);
      const totalAmount = `${Number(request.totalGrossAmount || 0).toFixed(2)} ${request.currency || 'PLN'}`;
      const requestUrl = `${BASE_URL}/t/requests/view/${this.formatRequestRoutePath(request.requestId)}`;

      const appTitle = configurations.getAppTitle(lang) || 'ESN Poland Finances';
      const appOrganisation = configurations.getAppOrganisation(lang) || 'ESN Poland';
      const appLogo = resolveEmailLogoUrl(configurations, APP_DOMAIN);

      let emailMessage = this.resolveCommentForEmail(comment, lang);
      if (this.isDefaultSystemComment(comment)) {
        const isResubmission =
          comment === 'Resubmitted after corrections' ||
          comment === 'REQUESTS.HISTORY_COMMENTS.RESUBMITTED_AFTER_CORRECTIONS' ||
          comment === 'Ponownie przesłano po poprawkach';
        if (targetStatus === 'SUBMITTED' && isResubmission) {
          emailMessage = this.resolveCommentForEmail(comment, lang);
        } else {
          emailMessage = '';
        }
      }

      const isApprovedCorrected =
        targetStatus === 'APPROVED' && Boolean(request.corrected);
      const isMixed = request.isMixedCurrency();
      const effectiveDetail = isMixed
        ? `${request.getGrossAmountPLN().toFixed(2)} PLN + ${request.getGrossAmountEUR().toFixed(2)} EUR`
        : totalAmount;
      const originalDetail =
        isApprovedCorrected && request.hasAnyAmountCorrection()
          ? isMixed
            ? `${request.getOriginalGrossAmountPLN().toFixed(2)} PLN + ${request.getOriginalGrossAmountEUR().toFixed(2)} EUR`
            : `${request.getOriginalGrossAmount().toFixed(2)} ${request.currency || 'PLN'}`
          : '';
      const correctionNote = isApprovedCorrected
        ? String(request.correctionNote || '').trim()
        : '';
      const hasCorrection = Boolean(isApprovedCorrected && correctionNote);

      const templateData = {
        user: request.userDisplayName || request.userId,
        requestId: request.requestId,
        title: this.resolveRequestTypeTitle(request.requestType, lang),
        detail: effectiveDetail,
        originalDetail,
        correctionNote,
        hasCorrection,
        hasDelegationCorrection: hasCorrection,
        url: requestUrl,
        portalUrl: BASE_URL,
        message: emailMessage,
        status: targetStatus,
        hasPaymentConfirmation: (Array.isArray(request.paymentConfirmationAttachments) && request.paymentConfirmationAttachments.length > 0) || !!request.paymentConfirmationAttachment,
        appTitle,
        appOrganisation,
        appLogo
      };

      const senderName = formatSenderName(appTitle);
      const replyTo = configurations.supportEmail?.trim() ? [configurations.supportEmail.trim()] : undefined;

      // Handle payment confirmation attachments for PAID status
      let emailAttachments: any[] | undefined = undefined;
      const confirmations: any[] = Array.isArray(request.paymentConfirmationAttachments) && request.paymentConfirmationAttachments.length > 0
        ? request.paymentConfirmationAttachments
        : (request.paymentConfirmationAttachment ? [request.paymentConfirmationAttachment] : []);

      if (targetStatus === 'PAID' && confirmations.length > 0) {
        const attList: any[] = [];
        for (const att of confirmations) {
          if (att.s3Key) {
            try {
              const s3Obj = await s3.getObject({
                bucket: S3_BUCKET_MEDIA,
                key: att.s3Key
              });
              if (s3Obj?.Body) {
                const fileBuffer = Buffer.from(await (s3Obj.Body as any).transformToByteArray());
                attList.push({
                  filename: att.fileName || 'payment-confirmation.pdf',
                  content: fileBuffer,
                  contentType: att.contentType || 'application/pdf'
                });
              }
            } catch (attErr) {
              this.logger.warn('Failed to retrieve payment confirmation attachment from S3 for email', { err: attErr, key: att.s3Key });
            }
          }
        }
        if (attList.length > 0) {
          emailAttachments = attList;
        }
      }

      const cleanRequestId = request.requestId.replace(/[\/\s]/g, '-');
      const emailDomain = (SES_CONFIG.source || '').split('@')[1] || APP_DOMAIN;
      const stageSuffix = STAGE && STAGE !== 'prod' ? `-${STAGE}` : '';
      const rootMessageId = `<financial-request-${cleanRequestId}${stageSuffix}@${emailDomain}>`;

      if (isThreaded) {
        try {
          const { html: renderedHtml } = await this.renderSESTemplate(templateName, templateData);

          const emailSubject = lockedThreadSubject || resolveRequestThreadSubject(request, lang, configurations);

          const threadHeaders = [
            ...(targetStatus !== 'SUBMITTED' ? [
              { Name: 'In-Reply-To', Value: rootMessageId },
              { Name: 'References', Value: rootMessageId }
            ] : [
              { Name: 'References', Value: rootMessageId }
            ])
          ];

          const sesv2Attachments = emailAttachments && emailAttachments.length > 0
            ? emailAttachments.map(att => ({
                FileName: att.filename,
                ContentType: att.contentType || 'application/pdf',
                ContentDisposition: 'ATTACHMENT' as const,
                ContentTransferEncoding: 'BASE64' as const,
                RawContent: att.content instanceof Uint8Array ? att.content : new Uint8Array(att.content)
              }))
            : undefined;

          await sesv2.send(new SESv2SendEmailCommand({
            FromEmailAddress: senderName ? `${senderName} <${SES_CONFIG.source}>` : SES_CONFIG.source,
            FromEmailAddressIdentityArn: SES_CONFIG.sourceArn,
            Destination: {
              ToAddresses: [recipientEmail]
            },
            ReplyToAddresses: replyTo,
            Content: {
              Simple: {
                Subject: {
                  Data: emailSubject,
                  Charset: 'UTF-8'
                },
                Body: {
                  Html: {
                    Data: renderedHtml,
                    Charset: 'UTF-8'
                  }
                },
                Headers: threadHeaders,
                Attachments: sesv2Attachments
              }
            }
          }));
          await logSesEmailSent({
            ddb,
            stage: STAGE,
            toAddresses: [recipientEmail],
            replyToAddresses: replyTo,
            templateName,
            subject: emailSubject,
            html: renderedHtml,
            attachments: emailAttachments?.map((a) => a.filename),
            actor,
            entityType: 'REQUEST',
            entityId: request.requestId,
            entityLabel: `${request.requestId} (${request.requestType})`,
            action: `SES_REQUEST_${targetStatus}`,
            status: 'SENT',
            event: this.event,
            logsConfig: this.configurations?.logsConfig
          });
          return;
        } catch (threadSendErr) {
          this.logger.error('Failed to send threaded email via SESv2, falling back to standard template send', threadSendErr);
        }
      }

      if (emailAttachments && emailAttachments.length > 0) {
        try {
          const { html: renderedHtml, subject: parsedSubject } = await this.renderSESTemplate(templateName, templateData);
          let renderedSubject = parsedSubject;

          if (!renderedSubject) {
            let subjectTemplate = DEFAULT_SES_TEMPLATE_SUBJECTS[templateName] || templateName;
            try {
              const tmpl = await ses.getTemplate(`${templateName}-${STAGE}`);
              if (tmpl?.Subject) subjectTemplate = tmpl.Subject;
            } catch (_) {}
            renderedSubject = subjectTemplate.replace(/\{\{\s*requestId\s*\}\}/g, request.requestId);
          }

          await ses.sendEmail({
            toAddresses: [recipientEmail],
            replyToAddresses: replyTo,
            subject: renderedSubject,
            html: renderedHtml,
            attachments: emailAttachments
          }, {
            ...SES_CONFIG,
            sourceName: senderName
          });
          await logSesEmailSent({
            ddb,
            stage: STAGE,
            toAddresses: [recipientEmail],
            replyToAddresses: replyTo,
            templateName,
            subject: renderedSubject,
            html: renderedHtml,
            attachments: emailAttachments?.map((a) => a.filename),
            actor,
            entityType: 'REQUEST',
            entityId: request.requestId,
            entityLabel: `${request.requestId} (${request.requestType})`,
            action: `SES_REQUEST_${targetStatus}`,
            status: 'SENT',
            event: this.event,
            logsConfig: this.configurations?.logsConfig
          });
          return;
        } catch (rawErr) {
          this.logger.error('Failed to send email with payment confirmation attachment, falling back to templated email', rawErr);
        }
      }

      try {
        await ses.sendTemplatedEmail({
          toAddresses: [recipientEmail],
          replyToAddresses: replyTo,
          template: `${templateName}-${STAGE}`,
          templateData
        }, {
          ...SES_CONFIG,
          sourceName: senderName
        });
      } catch (err: any) {
        if (err?.name === 'NotFoundException' || err?.message?.includes('does not exist')) {
          this.logger.warn(`Template ${templateName}-${STAGE} not found in SES, initializing from S3`, { templateName });
          await this.ensureSESTemplateExists(templateName);
          await ses.sendTemplatedEmail({
            toAddresses: [recipientEmail],
            replyToAddresses: replyTo,
            template: `${templateName}-${STAGE}`,
            templateData
          }, {
            ...SES_CONFIG,
            sourceName: senderName
          });
          this.logger.info(`Successfully initialized ${templateName}-${STAGE} from S3 and sent email`);
        } else {
          throw err;
        }
      }
      await logSesEmailSent({
        ddb,
        ses,
        stage: STAGE,
        toAddresses: [recipientEmail],
        replyToAddresses: replyTo,
        templateName,
        templateData,
        actor,
        entityType: 'REQUEST',
        entityId: request.requestId,
        entityLabel: `${request.requestId} (${request.requestType})`,
        action: `SES_REQUEST_${targetStatus}`,
        status: 'SENT',
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
    } catch (err) {
      // Non-blocking error handling: log error but don't fail the request operation
      this.logger.error('Failed to send request update email notification', err, {
        requestId: request.requestId,
        targetStatus,
        email: recipientEmail
      });
    }
  }

  private async sendManagerNewRequestNotifications(request: FinancialRequest, actor?: User): Promise<void> {
    if (!DDB_TABLES.users) return;

    try {
      const configurations = await this.getConfigurations();
      const rawUsers: any[] = (await ddb.scan({ TableName: DDB_TABLES.users })) || [];
      if (!rawUsers || rawUsers.length === 0) return;

      const requestUserEmail = (request.userEmail || '').trim().toLowerCase();
      const requestUserId = (request.userId || '').trim().toLowerCase();

      const eligibleReviewers: Array<{ user: User; email: string; lang: 'pl' | 'en' }> = [];

      for (const rawUser of rawUsers) {
        const user = new User(rawUser);
        User.applyConfigurationPermissions(user, configurations);

        if (!user.hasPermission(AppPermission.REQUESTS.MANAGE)) {
          continue;
        }

        if (!user.isEmailNotificationEnabled(EmailTemplateTypes.REQUEST_SUBMITTED_REVIEWER)) {
          continue;
        }

        const userEmail = resolveUserNotificationEmail(user, rawUser.email);
        if (!userEmail || !userEmail.includes('@')) {
          continue;
        }

        // Exclude submitter from reviewer notification
        const primaryReviewerEmail = (user.email || rawUser.email || '').trim().toLowerCase();
        if (
          (user.userId && user.userId.toLowerCase() === requestUserId) ||
          (primaryReviewerEmail && primaryReviewerEmail === requestUserEmail) ||
          (userEmail.toLowerCase() === requestUserEmail)
        ) {
          continue;
        }

        if (await isEmailInBlockList(userEmail)) {
          this.logger.warn('Skipping reviewer notification, recipient in blocklist', { email: userEmail });
          continue;
        }

        const userLang = ((rawUser as any).language || (rawUser as any).preferredLanguage || '').toLowerCase();
        let lang: 'pl' | 'en' = userLang === 'en' || (rawUser.country && rawUser.country.toLowerCase() !== 'poland') ? 'en' : 'pl';
        if (configurations?.forcedLanguage && configurations.forcedLanguage !== 'ALL') {
          lang = configurations.forcedLanguage === 'pl' ? 'pl' : 'en';
        }

        eligibleReviewers.push({ user, email: userEmail, lang });
      }

      if (eligibleReviewers.length === 0) {
        this.logger.info('No reviewers with requests.manage opted in for new request notification', { requestId: request.requestId });
        return;
      }

      const totalAmount = `${Number(request.totalGrossAmount || 0).toFixed(2)} ${request.currency || 'PLN'}`;
      const reviewUrl = `${BASE_URL}/t/requests/review/${this.formatRequestRoutePath(request.requestId)}`;
      const appLogo = resolveEmailLogoUrl(configurations, APP_DOMAIN);
      const replyTo = configurations.supportEmail?.trim() ? [configurations.supportEmail.trim()] : undefined;

      for (const reviewer of eligibleReviewers) {
        const lang = reviewer.lang;
        const appTitle = configurations.getAppTitle(lang) || 'ESN Poland Finances';
        const appOrganisation = configurations.getAppOrganisation(lang) || 'ESN Poland';
        const senderName = formatSenderName(appTitle);
        const templateName = lang === 'pl'
          ? 'notify-request-submitted-reviewer-pl'
          : 'notify-request-submitted-reviewer-en';

        const templateData = {
          user: reviewer.user.getDisplayName() || reviewer.user.userId,
          submitterName: request.userDisplayName || request.userId,
          submitterEmail: request.userEmail,
          requestId: request.requestId,
          title: this.resolveRequestTypeTitle(request.requestType, lang),
          detail: totalAmount,
          section: request.section || '',
          url: reviewUrl,
          portalUrl: BASE_URL,
          message: '',
          status: 'SUBMITTED',
          appTitle,
          appOrganisation,
          appLogo
        };

        try {
          await ses.sendTemplatedEmail({
            toAddresses: [reviewer.email],
            replyToAddresses: replyTo,
            template: `${templateName}-${STAGE}`,
            templateData
          }, {
            ...SES_CONFIG,
            sourceName: senderName
          });
          this.logger.info('Sent new request reviewer notification', {
            requestId: request.requestId,
            reviewerEmail: reviewer.email,
            templateName
          });
          await logSesEmailSent({
            ddb,
            ses,
            stage: STAGE,
            toAddresses: [reviewer.email],
            replyToAddresses: replyTo,
            templateName,
            templateData,
            actor,
            entityType: 'REQUEST',
            entityId: request.requestId,
            entityLabel: `${request.requestId} (${request.requestType})`,
            action: 'SES_REQUEST_SUBMITTED_REVIEWER',
            status: 'SENT',
            event: this.event,
            logsConfig: this.configurations?.logsConfig
          });
        } catch (err: any) {
          if (err?.name === 'NotFoundException' || err?.message?.includes('does not exist')) {
            this.logger.warn(`Template ${templateName}-${STAGE} not found in SES, initializing from S3`, { templateName });
            await this.ensureSESTemplateExists(templateName);
            await ses.sendTemplatedEmail({
              toAddresses: [reviewer.email],
              replyToAddresses: replyTo,
              template: `${templateName}-${STAGE}`,
              templateData
            }, {
              ...SES_CONFIG,
              sourceName: senderName
            });
            this.logger.info(`Successfully initialized ${templateName}-${STAGE} from S3 and sent email`);
            await logSesEmailSent({
              ddb,
              ses,
              stage: STAGE,
              toAddresses: [reviewer.email],
              replyToAddresses: replyTo,
              templateName,
              templateData,
              actor,
              entityType: 'REQUEST',
              entityId: request.requestId,
              entityLabel: `${request.requestId} (${request.requestType})`,
              action: 'SES_REQUEST_SUBMITTED_REVIEWER',
              status: 'SENT',
              event: this.event,
              logsConfig: this.configurations?.logsConfig
            });
          } else {
            this.logger.error('Failed to send reviewer email to user', err, {
              reviewerEmail: reviewer.email,
              requestId: request.requestId
            });
          }
        }
      }
    } catch (err) {
      this.logger.error('Failed to dispatch manager new request notifications', err, {
        requestId: request.requestId
      });
    }
  }

  private async renderSESTemplate(templateName: string, templateData: Record<string, any>): Promise<ParsedSesRenderedTemplate> {
    let rawRendered = '';
    try {
      rawRendered = await ses.testTemplate(`${templateName}-${STAGE}`, templateData);
    } catch (tplErr: any) {
      if (tplErr?.name === 'NotFoundException' || tplErr?.message?.includes('does not exist')) {
        await this.ensureSESTemplateExists(templateName);
        rawRendered = await ses.testTemplate(`${templateName}-${STAGE}`, templateData);
      } else {
        throw tplErr;
      }
    }
    return parseSesRenderedTemplate(rawRendered);
  }

  private async ensureSESTemplateExists(templateName: string): Promise<void> {
    await ensureSesTemplateExists(ses, s3, {
      templateName,
      stage: STAGE,
      bucket: S3_BUCKET_MEDIA,
      assetsFolder: S3_ASSETS_FOLDER
    });
    this.logger.info(`Successfully initialized ${templateName}-${STAGE} from S3`);
  }

  private resolveCommentForEmail(comment?: string, lang: 'pl' | 'en' = 'pl'): string {
    if (!comment) return '';
    const keyMap: { [key: string]: { pl: string; en: string } } = {
      'REQUESTS.HISTORY_COMMENTS.IN_REVIEW': {
        pl: 'Weryfikacja rozpoczęta',
        en: 'Review started'
      },
      'REQUESTS.HISTORY_COMMENTS.REQUEST_APPROVED': {
        pl: 'Wniosek został zatwierdzony',
        en: 'Financial request approved'
      },
      'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED': {
        pl: 'Wypłata została zrealizowana',
        en: 'Payment has been processed'
      },
      'Resubmitted after corrections': {
        pl: 'Ponownie przesłano po poprawkach',
        en: 'Resubmitted after corrections'
      },
      'REQUESTS.HISTORY_COMMENTS.RESUBMITTED_AFTER_CORRECTIONS': {
        pl: 'Ponownie przesłano po poprawkach',
        en: 'Resubmitted after corrections'
      },
      'REQUESTS.HISTORY_COMMENTS.INITIAL_SUBMISSION': {
        pl: 'Wniosek został złożony',
        en: 'Request submitted'
      },
      'REQUESTS.HISTORY_COMMENTS.SUBMITTED_BY_APPLICANT': {
        pl: 'Wniosek złożony przez wnioskodawcę',
        en: 'Submitted by applicant'
      }
    };
    if (keyMap[comment]) {
      return keyMap[comment][lang];
    }
    return comment;
  }

  private resolveRequestTypeTitle(type?: string, lang: 'pl' | 'en' = 'pl'): string {
    if (!type) {
      return lang === 'en' ? 'Financial Request' : 'Wniosek finansowy';
    }
    const normalizedType = type.trim();
    const typeMap: { [key: string]: { pl: string; en: string } } = {
      INVOICE_REIMBURSEMENT: {
        pl: 'Wniosek o zwrot',
        en: 'Reimbursement request'
      },
      INVOICE_TO_PAY: {
        pl: 'Wniosek o płatność',
        en: 'Payment request'
      },
      ADVANCE_PAYMENT: {
        pl: 'Wniosek o zaliczkę',
        en: 'Advance request'
      },
      DELEGATION_SETTLEMENT: {
        pl: 'Rozliczenie delegacji',
        en: 'Delegation settlement'
      }
    };
    if (typeMap[normalizedType]) {
      return typeMap[normalizedType][lang];
    }
    return type;
  }

  private isDefaultSystemComment(comment?: string): boolean {
    if (!comment) return true;
    const trimmed = comment.trim();
    if (!trimmed) return true;

    const defaultKeys = [
      'REQUESTS.HISTORY_COMMENTS.REQUEST_APPROVED',
      'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED',
      'REQUESTS.HISTORY_COMMENTS.IN_REVIEW',
      'REQUESTS.HISTORY_COMMENTS.INITIAL_SUBMISSION',
      'REQUESTS.HISTORY_COMMENTS.SUBMITTED_BY_APPLICANT',
      'REQUESTS.HISTORY_COMMENTS.DRAFT_CREATED',
      'REQUESTS.HISTORY_COMMENTS.DRAFT_SAVED',
      'REQUESTS.HISTORY_COMMENTS.UPDATED'
    ];
    if (defaultKeys.includes(trimmed)) return true;

    const defaultTexts = [
      'initial submission',
      'request submitted',
      'submitted by applicant',
      'wniosek został złożony',
      'złożenie wniosku',
      'złożono przez wnioskodawcę',
      'review started',
      'weryfikacja rozpoczęta',
      'request approved',
      'financial request approved',
      'wniosek został zatwierdzony',
      'wniosek zatwierdzony',
      'payout completed',
      'payment has been processed',
      'payment processed',
      'wypłata została zrealizowana',
      'wypłata zrealizowana',
      'updated',
      'zaktualizowano',
      'draft created',
      'utworzono wersję roboczą',
      'draft saved',
      'zapisano wersję roboczą'
    ];
    const lower = trimmed.toLowerCase();
    if (defaultTexts.includes(lower)) return true;

    if (lower.startsWith('status changed to') || lower.startsWith('status zmieniony na')) {
      return true;
    }

    return false;
  }
}

