import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import { SESv2Client, SendEmailCommand as SESv2SendEmailCommand } from '@aws-sdk/client-sesv2';
import { randomUUID } from 'crypto';
import { FinancialRequest } from '../models/financial-request.model';
import { AppPermission, Configurations, EmailTemplates, EmailTemplateTypes, formatSenderName } from '../models/configurations.model';
import { User } from '../models/user.model';
import { isEmailInBlockList } from './sesNotifications';
import { findCountryMatch, getCountriesLibrary } from '../services/esnCountries';
import { parseSesRenderedTemplate, ParsedSesRenderedTemplate } from '../services/sesRenderedTemplateParser';
import { resolveRequestEmailLanguage, resolveRequestThreadSubject } from '../services/requestEmailLanguage';
import { signS3GetUrl } from '../services/s3SignedUrls';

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
    const user = this.getAuthenticatedUser();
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
      const raw = await ddb.get({
        TableName: DDB_TABLES.requests,
        Key: { requestId: decodedId }
      }).catch(() => null);

      if (!raw) {
        throw new HandledError('Request not found');
      }

      const request = new FinancialRequest(raw);
      const isOwner = request.isOwnedBy(user);
      if (!canViewAll && !isOwner) {
        throw new HandledError('Access denied');
      }

      await this.signRequestAttachments(request);
      return request;
    }

    // List all requests if requested and user has view_all permissions
    if (this.queryParams?.all === 'true') {
      if (!canViewAll) {
        throw new HandledError('Access denied');
      }
      const items: any[] = await ddb.scan({
        TableName: DDB_TABLES.requests
      });
      return items
        .filter((x: any) => x.status !== 'DRAFT')
        .map((x: any) => new FinancialRequest(x))
        .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }

    // List requests for a specific user (requires view_all permissions or self)
    if (this.queryParams?.userId) {
      const targetParam = decodeURIComponent(String(this.queryParams.userId)).trim().toLowerCase();
      if (!targetParam) {
        return [];
      }

      let targetUserRecord: any = null;
      if (DDB_TABLES.users) {
        targetUserRecord = await ddb.get({ TableName: DDB_TABLES.users, Key: { userId: targetParam } }).catch(() => null);
        if (!targetUserRecord) {
          const nickItems = await ddb.scan({
            TableName: DDB_TABLES.users,
            FilterExpression: '#nick = :n OR #pref = :n',
            ExpressionAttributeNames: { '#nick': 'nickname', '#pref': 'preferredUsername' },
            ExpressionAttributeValues: { ':n': targetParam }
          }).catch(() => null);
          if (nickItems && nickItems.length > 0) {
            targetUserRecord = nickItems[0];
          }
        }
      }

      const targetIdsToCheck = [
        targetParam,
        targetUserRecord?.userId?.toLowerCase(),
        targetUserRecord?.nickname?.toLowerCase(),
        targetUserRecord?.preferredUsername?.toLowerCase(),
        targetUserRecord?.email?.toLowerCase()
      ].filter(Boolean) as string[];

      const callerIds = new Set(
        [
          user.userId?.toLowerCase(),
          user.nickname?.toLowerCase(),
          user.preferredUsername?.toLowerCase(),
          user.email?.toLowerCase()
        ].filter(Boolean)
      );
      const isTargetSelf = targetIdsToCheck.some(id => callerIds.has(id));

      if (!canViewAll && !isTargetSelf) {
        this.returnStatusCode = 403;
        throw new HandledError('Access denied');
      }

      const includeDrafts = this.queryParams?.includeDrafts === 'true' && isTargetSelf;
      const candidateUserIds = Array.from(new Set(targetIdsToCheck));

      try {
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
            this.logger.warn(`Failed to query requests by index for target user ID ${uid}`, err);
            return [] as any[];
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

        return Array.from(itemsMap.values())
          .filter((x: any) => includeDrafts || x.status !== 'DRAFT')
          .map((x: any) => new FinancialRequest(x))
          .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      } catch (err) {
        this.logger.error('Failed to query target user requests by index', err);
        const targetOwner = {
          userId: targetUserRecord?.userId || targetParam,
          nickname: targetUserRecord?.nickname || targetParam,
          preferredUsername: targetUserRecord?.preferredUsername || targetParam,
          email: targetUserRecord?.email
        };
        const items: any[] = await ddb.scan({
          TableName: DDB_TABLES.requests
        });
        return items
          .filter((x: any) => includeDrafts || x.status !== 'DRAFT')
          .map((x: any) => new FinancialRequest(x))
          .filter((r: FinancialRequest) => r.isOwnedBy(targetOwner))
          .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      }
    }

    // List current user's requests using GSI across canonical and legacy user IDs
    const candidateUserIds = Array.from(new Set([
      user.userId?.toLowerCase(),
      user.nickname?.toLowerCase(),
      user.preferredUsername?.toLowerCase(),
      ...(!user.isGuest ? [user.email?.toLowerCase()] : [])
    ].filter(Boolean))) as string[];

    try {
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
          this.logger.warn(`Failed to query user requests by index for user ID ${uid}`, err);
          return [] as any[];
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

      return Array.from(itemsMap.values())
        .map((x: any) => new FinancialRequest(x))
        .filter((r: FinancialRequest) => r.isOwnedBy(user))
        .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    } catch (err) {
      this.logger.error('Failed to query user requests by index', err);
      // Fallback scan with ownership filter
      const items: any[] = await ddb.scan({
        TableName: DDB_TABLES.requests
      });
      return items
        .map((x: any) => new FinancialRequest(x))
        .filter((r: FinancialRequest) => r.isOwnedBy(user))
        .sort((a: FinancialRequest, b: FinancialRequest) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }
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
    delete body.adminRemarks;
    delete body.paymentConfirmationAttachment;
    delete body.paymentConfirmationAttachments;
    delete body.statusHistory;
    delete body.submittedAt;
    delete body.threadEmailSubject;
    const year = new Date().getFullYear();

    const previewRequest = new FinancialRequest(body);
    if (user.isGuest) {
      await this.assertActiveGuestSubmission(user, previewRequest, status === 'SUBMITTED');
    }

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
    let sCode = user.sectionCode;
    if (section && Array.isArray(user.availableSections)) {
      const matchedSection = user.availableSections.find(
        (s: any) => s.name === section || s.code === section
      );
      if (matchedSection?.code) sCode = matchedSection.code;
    }
    const prefix = sCode ? sCode.split('-')[0]?.toUpperCase().trim() : '';
    const countryMatches = country && prefix ? findCountryMatch(prefix, [{ name: country, code: country }]) : undefined;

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
      country = user.country || '';
    }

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
      await this.putNumberedRequestWithRetry(request, year);
    } else {
      await ddb.put({
        TableName: DDB_TABLES.requests,
        Item: JSON.parse(JSON.stringify(request))
      });
    }

    if (request.status === 'SUBMITTED') {
      if (user.isGuest && user.guestInvitationId) {
        await this.markGuestInvitationUsed(user.guestInvitationId, request.requestId);
      }
      await this.sendRequestNotificationEmail(request, 'SUBMITTED', 'Initial submission');
      await this.sendManagerNewRequestNotifications(request);
    }

    return request;
  }

  /**
   * PATCH /requests/{id}
   * Updates an existing request (only if DRAFT or CHANGES_REQUESTED)
   */
  protected async patchResource(): Promise<any> {
    const user = this.getAuthenticatedUser();
    const requestId = this.getRequestId();
    if (!requestId) throw new HandledError('Missing requestId parameter');

    const decodedId = requestId;
    const raw = await ddb.get({
      TableName: DDB_TABLES.requests,
      Key: { requestId: decodedId }
    }).catch(() => null);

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
    await this.validateRequestPayload(rawUpdates);
    const updatedStatus = rawUpdates.status || existing.status;

    // Permission check: either owner modifying an editable request, a manager, or payout officer marking as paid / partial payout
    const isAuthorizedPayout = canPayouts && (updatedStatus === 'PAID' || (existing.status === 'APPROVED' && rawUpdates.documents));
    if (!isOwner && !canManage && !isAuthorizedPayout) {
      throw new HandledError('Access denied');
    }

    if (isOwner && !canManage && !isAuthorizedPayout && !existing.canEdit()) {
      throw new HandledError('This request cannot be modified in its current status');
    }

    // Security check: non-managers cannot mutate administrative fields or perform unauthorized status transitions
    if (!canManage && !isAuthorizedPayout) {
      const isAllowedStatus =
        updatedStatus === 'DRAFT' ||
        updatedStatus === 'SUBMITTED' ||
        (existing.canEdit() && updatedStatus === existing.status);
      if (!isAllowedStatus) {
        throw new HandledError('Requesters can only transition requests to DRAFT or SUBMITTED');
      }
    }

    // Build sanitized update object to prevent Mass Assignment
    const updates: Record<string, any> = {};
    if (!canManage && isAuthorizedPayout) {
      if (rawUpdates.status === 'PAID' || rawUpdates.status === existing.status) {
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
        protectedFields.add('paymentConfirmationAttachment');
        protectedFields.add('paymentConfirmationAttachments');
      }
      for (const [key, val] of Object.entries(rawUpdates)) {
        if (!protectedFields.has(key)) {
          updates[key] = val;
        }
      }
    }

    if (user.isGuest) {
      const guestPreview = new FinancialRequest({
        ...existing,
        ...updates
      });
      const isNewDraftSubmission = existing.status === 'DRAFT' && updatedStatus === 'SUBMITTED';
      await this.assertActiveGuestSubmission(user, guestPreview, isNewDraftSubmission);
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
      let country = updates.country || existing.country;
      let sCode = freshUser.sectionCode;
      if (section && Array.isArray(freshUser.availableSections)) {
        const matchedSection = freshUser.availableSections.find(
          (s: any) => s.name === section || s.code === section
        );
        if (matchedSection?.code) sCode = matchedSection.code;
      }
      const prefix = sCode ? sCode.split('-')[0]?.toUpperCase().trim() : '';
      const countryMatches = country && prefix ? findCountryMatch(prefix, [{ name: country, code: country }]) : undefined;

      if (!countryMatches && prefix) {
        let matchedCountry = findCountryMatch(prefix, freshUser.availableCountries || []);
        if (!matchedCountry) {
          const library = await getCountriesLibrary();
          matchedCountry = findCountryMatch(prefix, library);
        }
        if (matchedCountry) {
          country = matchedCountry.name || matchedCountry.code;
        }
      }
      if (!country) {
        country = freshUser.country || existing.country || '';
      }
      updates.section = section;
      updates.country = country;
    }

    const isAdvanceOrDelegation =
      existing.requestType === 'ADVANCE_PAYMENT' ||
      existing.requestType === 'DELEGATION_SETTLEMENT';

    // Auto-transition to PAID if all documents are paid
    let finalStatus = updatedStatus;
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

    const skipStatusHistory = Boolean(rawUpdates.skipStatusHistory);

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
      await this.putNumberedRequestWithRetry(updated, targetYear, async (u) => {
        if (configsCacheForThread) {
          u.threadEmailSubject = resolveRequestThreadSubject(u, u.preferredLanguage || 'pl', configsCacheForThread);
        }
      });
    } else {
      await ddb.put({
        TableName: DDB_TABLES.requests,
        Item: JSON.parse(JSON.stringify(updated))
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

      if (user.isGuest && (user.guestInvitationId || existing.guestInvitationId)) {
        await this.markGuestInvitationUsed(user.guestInvitationId || existing.guestInvitationId!, updated.requestId);
      }
    }

    // Send email notification on status transition
    if (existing.status !== finalStatus) {
      const emailComment = newHistoryEntries[newHistoryEntries.length - 1]?.comment || updates.historyNote || defaultComment;
      await this.sendRequestNotificationEmail(
        updated,
        finalStatus,
        emailComment
      );
      if (finalStatus === 'SUBMITTED') {
        await this.sendManagerNewRequestNotifications(updated);
      }
    }

    return updated;
  }

  /**
   * DELETE /requests/{id}
   * Only allowed for DRAFT requests
   */
  protected async deleteResource(): Promise<any> {
    const user = this.getAuthenticatedUser();
    const requestId = this.getRequestId();
    if (!requestId) throw new HandledError('Missing requestId parameter');

    const decodedId = requestId;
    const raw = await ddb.get({
      TableName: DDB_TABLES.requests,
      Key: { requestId: decodedId }
    }).catch(() => null);

    if (!raw) throw new HandledError('Request not found');
    const existing = new FinancialRequest(raw);

    const isOwner = existing.isOwnedBy(user);
    if (!user.isAdministrator && !isOwner) {
      throw new HandledError('Access denied');
    }

    if (existing.status !== 'DRAFT') {
      throw new HandledError('Only draft requests can be deleted');
    }

    await ddb.delete({
      TableName: DDB_TABLES.requests,
      Key: { requestId: decodedId }
    });

    await this.cleanupDraftAttachmentsFromS3(existing).catch(err => {
      this.logger.warn('Failed to cleanup S3 attachments for deleted draft', { requestId: decodedId, err });
    });

    return { success: true, deletedId: decodedId };
  }

  private getAuthenticatedUser(): User {
    let userRaw = (this.event as any)?.requestContext?.authorizer?.lambda?.user || (this.event as any)?.user;
    if (typeof userRaw === 'string') {
      try {
        userRaw = JSON.parse(userRaw);
      } catch {
        userRaw = null;
      }
    }
    if (!userRaw || typeof userRaw !== 'object' || !userRaw.userId) {
      throw new HandledError('Unauthorized');
    }
    return new User(userRaw);
  }

  private async getFreshAuthenticatedUser(): Promise<User> {
    const tokenUser = this.getAuthenticatedUser();
    if (DDB_TABLES.users && tokenUser?.userId) {
      try {
        const dbUser = await ddb.get({
          TableName: DDB_TABLES.users,
          Key: { userId: tokenUser.userId.toLowerCase() }
        });
        if (dbUser) {
          return new User({ ...tokenUser, ...dbUser });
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
          Item: JSON.parse(JSON.stringify(request)),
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

  private async assertActiveGuestSubmission(
    user: User,
    requestPreview: FinancialRequest,
    enforceSingleUse: boolean
  ): Promise<void> {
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
    if (invitation.status === 'EXPIRED' || (invitation.expiresAt && invitation.expiresAt < new Date().toISOString())) {
      throw new HandledError('This guest invitation has expired');
    }
    if (enforceSingleUse && invitation.status === 'USED' && !invitation.isMultiUse) {
      throw new HandledError('This guest invitation link has already been used');
    }

    const allowedTypes = invitation.allowedRequestTypes || configs.guestAccessAllowedRequestTypes;
    if (allowedTypes?.length && requestPreview.requestType && !allowedTypes.includes(requestPreview.requestType)) {
      throw new HandledError('Request type not allowed for this guest invitation');
    }

    const maxAmount = invitation.maxAmount ?? user.guestMaxAmount;
    const effectiveGross = Number(requestPreview.totalGrossAmount || 0);
    if (maxAmount && effectiveGross > maxAmount) {
      throw new HandledError(`Total gross amount exceeds guest limit of ${maxAmount} PLN`);
    }
  }

  private async cleanupDraftAttachmentsFromS3(request: FinancialRequest): Promise<void> {
    const allowedPrefix = `documents/${STAGE}/`;
    const keys = new Set<string>();
    const addKey = (k?: string) => {
      if (k && typeof k === 'string' && k.startsWith(allowedPrefix)) {
        keys.add(k);
      }
    };
    for (const doc of request.documents || []) {
      addKey(doc.attachment?.s3Key);
      addKey(doc.proofOfPaymentAttachment?.s3Key);
      for (const att of doc.proofOfPaymentAttachments || []) addKey(att?.s3Key);
    }
    addKey(request.delegationFormAttachment?.s3Key);
    for (const att of request.ticketAttachments || []) addKey(att?.s3Key);
    for (const att of request.otherReceipts || []) addKey(att?.s3Key);
    addKey(request.paymentConfirmationAttachment?.s3Key);
    for (const att of request.paymentConfirmationAttachments || []) addKey(att?.s3Key);

    await Promise.all(
      Array.from(keys).map(key => s3.deleteObject({ bucket: S3_BUCKET_MEDIA, key }).catch(() => {}))
    );
  }

  private async markGuestInvitationUsed(guestInvitationId: string, requestId: string): Promise<void> {
    if (!DDB_TABLES.configurations || !guestInvitationId) return;
    try {
      const data = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      });
      if (!data) return;
      const configurations = new Configurations(data);
      const invite = (configurations.guestInvitations || []).find(inv => inv.id === guestInvitationId);
      if (invite) {
        if (!invite.isMultiUse) {
          invite.status = 'USED';
        }
        invite.submittedRequestId = requestId;
        invite.submittedAt = new Date().toISOString();
        await ddb.put({
          TableName: DDB_TABLES.configurations,
          Item: JSON.parse(JSON.stringify(configurations))
        });
      }
    } catch (err) {
      this.logger.error('Failed to update guest invitation status', err);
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

  private getSESTemplateName(emailTemplate: EmailTemplates): string {
    switch (emailTemplate) {
      case EmailTemplates.REQUEST_SUBMITTED_PL:
        return 'notify-request-submitted-pl';
      case EmailTemplates.REQUEST_SUBMITTED_EN:
        return 'notify-request-submitted-en';
      case EmailTemplates.REQUEST_CHANGES_REQUESTED_PL:
        return 'notify-request-changes-requested-pl';
      case EmailTemplates.REQUEST_CHANGES_REQUESTED_EN:
        return 'notify-request-changes-requested-en';
      case EmailTemplates.REQUEST_APPROVED_PL:
        return 'notify-request-approved-pl';
      case EmailTemplates.REQUEST_APPROVED_EN:
        return 'notify-request-approved-en';
      case EmailTemplates.REQUEST_PAID_PL:
        return 'notify-request-paid-pl';
      case EmailTemplates.REQUEST_PAID_EN:
        return 'notify-request-paid-en';
      case EmailTemplates.REQUEST_REJECTED_PL:
        return 'notify-request-rejected-pl';
      case EmailTemplates.REQUEST_REJECTED_EN:
        return 'notify-request-rejected-en';
      default:
        throw new HandledError("Template doesn't exist");
    }
  }

  private async validateRequestPayload(body: any): Promise<void> {
    if (!body) return;
    const configs = await this.getConfigurations();
    const maxDocs = configs.requestsConfig?.maxDocumentsPerRequest ?? 30;
    const maxFinancialAmount = configs.requestsConfig?.maxFinancialAmount ?? 10000000;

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
      }
    }

    const totalGross = parseOptionalFiniteNumber(body.totalGrossAmount, 'totalGrossAmount');
    parseOptionalFiniteNumber(body.totalVatAmount, 'totalVatAmount');
    const reqPLN = parseOptionalFiniteNumber(body.requestedAmountPLN, 'requestedAmountPLN');
    const delAmount = parseOptionalFiniteNumber(body.delegationTotalAmount, 'delegationTotalAmount');

    if (totalGross !== undefined && totalGross > maxFinancialAmount) {
      throw new HandledError(`Total gross amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (reqPLN !== undefined && reqPLN > maxFinancialAmount) {
      throw new HandledError(`Requested amount exceeds maximum allowed limit (${maxFinancialAmount})`);
    }
    if (delAmount !== undefined && delAmount > maxFinancialAmount) {
      throw new HandledError(`Delegation total amount exceeds maximum allowed limit (${maxFinancialAmount})`);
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
    comment?: string
  ): Promise<void> {
    if (!request.userEmail || targetStatus === 'DRAFT' || targetStatus === 'IN_REVIEW') return;

    try {
      if (await isEmailInBlockList(request.userEmail)) {
        this.logger.warn('Skipping email notification, recipient is in blocklist', { email: request.userEmail });
        return;
      }

      const templateType = this.getTemplateTypeForStatus(targetStatus);
      if (!templateType) return;

      if (request.userId && DDB_TABLES.users) {
        try {
          const userRecord = await ddb.get({
            TableName: DDB_TABLES.users,
            Key: { userId: request.userId.toLowerCase() }
          });
          if (userRecord && Array.isArray(userRecord.disabledEmailNotifications)) {
            if (userRecord.disabledEmailNotifications.includes(templateType)) {
              this.logger.info(`Skipping email notification (${templateType}), disabled by user preferences`, {
                userId: request.userId,
                email: request.userEmail,
                templateType
              });
              return;
            }
          }
        } catch (dbErr) {
          this.logger.warn('Failed to check user email notification preferences, proceeding with email', { err: dbErr });
        }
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

      const templateName = this.getSESTemplateName(templateEnum);
      const totalAmount = `${Number(request.totalGrossAmount || 0).toFixed(2)} ${request.currency || 'PLN'}`;
      let formattedPath = encodeURIComponent(request.requestId);
      if (request.requestId.includes('/')) {
        const parts = request.requestId.split('/');
        if (parts.length === 2) {
          const [first, second] = parts;
          if (/^\d{4}$/.test(first)) {
            formattedPath = `${encodeURIComponent(first)}/${encodeURIComponent(second)}`;
          } else {
            formattedPath = `${encodeURIComponent(second)}/${encodeURIComponent(first)}`;
          }
        } else {
          formattedPath = parts.map(p => encodeURIComponent(p)).join('/');
        }
      }
      const requestUrl = `${BASE_URL}/t/requests/view/${formattedPath}`;

      const appTitle = configurations.getAppTitle(lang) || 'ESN Poland Finances';
      const appOrganisation = configurations.getAppOrganisation(lang) || 'ESN Poland';
      const defaultLogoUrl = `https://${APP_DOMAIN}/assets/icons/icon.png`;
      const appLogo =
        configurations.appLogoURLEmail ||
        (!configurations.appLogoURL?.toLowerCase().endsWith('.svg') && configurations.appLogoURL) ||
        defaultLogoUrl;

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

      const templateData = {
        user: request.userDisplayName || request.userId,
        requestId: request.requestId,
        title: this.resolveRequestTypeTitle(request.requestType, lang),
        detail: totalAmount,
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
              ToAddresses: [request.userEmail]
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
            let subjectTemplate = this.getDefaultSubject(templateName);
            try {
              const tmpl = await ses.getTemplate(`${templateName}-${STAGE}`);
              if (tmpl?.Subject) subjectTemplate = tmpl.Subject;
            } catch (_) {}
            renderedSubject = subjectTemplate.replace(/\{\{\s*requestId\s*\}\}/g, request.requestId);
          }

          await ses.sendEmail({
            toAddresses: [request.userEmail],
            replyToAddresses: replyTo,
            subject: renderedSubject,
            html: renderedHtml,
            attachments: emailAttachments
          }, {
            ...SES_CONFIG,
            sourceName: senderName
          });
          return;
        } catch (rawErr) {
          this.logger.error('Failed to send email with payment confirmation attachment, falling back to templated email', rawErr);
        }
      }

      try {
        await ses.sendTemplatedEmail({
          toAddresses: [request.userEmail],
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
            toAddresses: [request.userEmail],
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
    } catch (err) {
      // Non-blocking error handling: log error but don't fail the request operation
      this.logger.error('Failed to send request update email notification', err, {
        requestId: request.requestId,
        targetStatus,
        email: request.userEmail
      });
    }
  }

  private async sendManagerNewRequestNotifications(request: FinancialRequest): Promise<void> {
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

        const userEmail = (user.email || rawUser.email || '').trim();
        if (!userEmail || !userEmail.includes('@')) {
          continue;
        }

        // Exclude submitter from reviewer notification
        if (
          (user.userId && user.userId.toLowerCase() === requestUserId) ||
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
      let formattedPath = encodeURIComponent(request.requestId);
      if (request.requestId.includes('/')) {
        const parts = request.requestId.split('/');
        if (parts.length === 2) {
          const [first, second] = parts;
          if (/^\d{4}$/.test(first)) {
            formattedPath = `${encodeURIComponent(first)}/${encodeURIComponent(second)}`;
          } else {
            formattedPath = `${encodeURIComponent(second)}/${encodeURIComponent(first)}`;
          }
        } else {
          formattedPath = parts.map(p => encodeURIComponent(p)).join('/');
        }
      }
      const reviewUrl = `${BASE_URL}/t/requests/review/${formattedPath}`;
      const defaultLogoUrl = `https://${APP_DOMAIN}/assets/icons/icon.png`;
      const appLogo =
        configurations.appLogoURLEmail ||
        (!configurations.appLogoURL?.toLowerCase().endsWith('.svg') && configurations.appLogoURL) ||
        defaultLogoUrl;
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

  private getDefaultSubject(templateName: string): string {
    const defaultSubjects: { [key: string]: string } = {
      'notify-guest-invitation-pl': 'Zaproszenie do złożenia wniosku finansowego',
      'notify-guest-invitation-en': 'Invitation to submit financial request',
      'notify-request-submitted-pl': 'Potwierdzenie złożenia wniosku finansowego {{requestId}}',
      'notify-request-submitted-en': 'Financial request submitted {{requestId}}',
      'notify-request-submitted-reviewer-pl': 'Nowy wniosek finansowy do weryfikacji {{requestId}}',
      'notify-request-submitted-reviewer-en': 'New financial request awaiting review {{requestId}}',
      'notify-request-changes-requested-pl': 'Wymagane poprawki do wniosku finansowego {{requestId}}',
      'notify-request-changes-requested-en': 'Changes requested for financial request {{requestId}}',
      'notify-request-approved-pl': 'Wniosek finansowy {{requestId}} został zatwierdzony',
      'notify-request-approved-en': 'Financial request {{requestId}} approved',
      'notify-request-paid-pl': 'Wypłata środków dla wniosku finansowego {{requestId}}',
      'notify-request-paid-en': 'Payment processed for financial request {{requestId}}',
      'notify-request-rejected-pl': 'Wniosek finansowy {{requestId}} został odrzucony',
      'notify-request-rejected-en': 'Financial request {{requestId}} rejected'
    };
    return defaultSubjects[templateName] || templateName;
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
    const subject = this.getDefaultSubject(templateName);
    const content = await s3.getObjectAsText({
      bucket: S3_BUCKET_MEDIA,
      key: `${S3_ASSETS_FOLDER}/${templateName}.hbs`
    });
    await ses.setTemplate(`${templateName}-${STAGE}`, subject, content, true);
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

