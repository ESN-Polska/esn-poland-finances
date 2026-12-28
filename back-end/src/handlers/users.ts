import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import { AppPermission, Configurations, EmailTemplates, formatSenderName } from '../models/configurations.model';
import { buildAccessStatisticsResponse } from '../models/access-statistics.util';
import { normalizeUserBankDetails, resolveUserNotificationEmail, User, validateUserBankDetails } from '../models/user.model';
import { getDdbRecordOrNull } from '../utils/ddbHelpers';
import { findCountryMatch, getCountriesLibrary } from '../services/esnCountries';
import { ensureSesTemplateExists, getSESTemplateName, resolveEmailLogoUrl } from '../services/sesTemplates';
import {
  checkAndComputeRateLimit,
  computeNotificationEmailChangeNoticeRecipients,
  generateVerificationChallenge,
  matchesUserSearchQuery,
  normalizeAndValidateEmail,
  NOTIFICATION_EMAIL_OTP_TTL_MINUTES,
  projectPendingVerificationForClient,
  verifyChallengeCode
} from '../services/notificationEmailVerification';
import {
  EmailBlockListStatus,
  getEmailBlockListEntry,
  isEmailInBlockList,
  removeEmailFromBlockList
} from './sesNotifications';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';
import { logSesEmailSent } from '../services/sesEmailLogger';
import { maskEmailAddress } from '../models/audit-log.model';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const APP_DOMAIN = process.env.APP_DOMAIN || 'finances.esn-poland.link';
const BASE_URL = `https://${APP_DOMAIN}`;
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;
const S3_ASSETS_FOLDER = process.env.S3_ASSETS_FOLDER || `assets/${STAGE}`;
const SES_CONFIG = {
  source: process.env.SES_SOURCE_ADDRESS || 'no-reply@esn-poland.link',
  sourceArn: process.env.SES_IDENTITY_ARN,
  region: process.env.SES_REGION
};

const DDB_TABLES = {
  users: process.env.DDB_TABLE_users,
  configurations: process.env.DDB_TABLE_configurations
};
const ddb = new DynamoDB();
const s3 = new S3();
const ses = new SES();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new UsersRC(ev, cb).handleRequest();

class UsersRC extends ResourceController {
  callerUser: User;
  configurations: Configurations = new Configurations({ PK: Configurations.PK });
  targetUser: any;
  targetUserFromDb = false;
  isSelfRequest = false;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'userId' });
    this.callerUser = event.requestContext?.authorizer?.lambda?.user
      ? new User(event.requestContext.authorizer.lambda.user)
      : (null as any);
  }

  private isCallerSelf(identifier?: string): boolean {
    if (!identifier || !this.callerUser?.userId) return false;
    const clean = String(identifier).replace(/^@+/, '').trim().toLowerCase();
    return Boolean(clean && this.callerUser.userId.toLowerCase() === clean);
  }

  private async touchUserLastAccessed(userRecord: any, force = false): Promise<void> {
    if (!DDB_TABLES.users || !userRecord?.userId) return;
    const nowMs = Date.now();
    const prevMs = userRecord.lastAccessedAt ? new Date(userRecord.lastAccessedAt).getTime() : 0;
    if (!force && prevMs && !Number.isNaN(prevMs) && nowMs - prevMs < 60_000) {
      return;
    }

    const nowIso = new Date(nowMs).toISOString();
    try {
      await ddb.update({
        TableName: DDB_TABLES.users,
        Key: { userId: userRecord.userId },
        UpdateExpression: 'SET lastAccessedAt = :now',
        ConditionExpression: 'attribute_exists(userId)',
        ExpressionAttributeValues: { ':now': nowIso }
      });
      userRecord.lastAccessedAt = nowIso;
    } catch (err) {
      this.logger?.warn?.('Failed to update user lastAccessedAt', { userId: userRecord.userId, err });
    }

    if (userRecord.isGuest && userRecord.guestInvitationId && DDB_TABLES.configurations) {
      try {
        const configData = await ddb.get({
          TableName: DDB_TABLES.configurations,
          Key: { PK: Configurations.PK }
        });
        if (configData) {
          const expectedUpdatedAt = configData.updatedAt;
          const configurations = new Configurations(configData);
          const invTarget = (configurations.guestInvitations || []).find(
            i => i.id === userRecord.guestInvitationId
          );
          if (invTarget) {
            const prevInvMs = invTarget.lastAccessedAt ? new Date(invTarget.lastAccessedAt).getTime() : 0;
            if (force || !prevInvMs || Number.isNaN(prevInvMs) || nowMs - prevInvMs >= 60_000) {
              invTarget.lastAccessedAt = nowIso;
              const putParams: any = {
                TableName: DDB_TABLES.configurations,
                Item: JSON.parse(JSON.stringify(configurations)),
                ExpressionAttributeNames: { '#u': 'updatedAt' }
              };
              if (expectedUpdatedAt) {
                putParams.ConditionExpression = '#u = :expectedUpdatedAt';
                putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': expectedUpdatedAt };
              } else {
                putParams.ConditionExpression = 'attribute_not_exists(#u)';
              }
              await ddb.put(putParams);
            }
          }
        }
      } catch (err) {
        this.logger?.warn?.('Failed to update guest invitation lastAccessedAt', {
          invitationId: userRecord.guestInvitationId,
          err
        });
      }
    }
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    if (!this.callerUser) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }

    if (!DDB_TABLES.configurations) {
      this.returnStatusCode = 503;
      throw new HandledError('Configuration store unavailable');
    }

    try {
      const configData = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      });
      this.configurations = new Configurations(configData || {});
      User.applyConfigurationPermissions(this.callerUser, this.configurations);
    } catch (err) {
      this.logger?.error?.('Failed to load configurations in UsersRC', err);
      this.returnStatusCode = 503;
      throw new HandledError('Unable to verify user permissions');
    }

    if (!this.resourceId) {
      if (this.callerUser.isGuest || !this.canListUsers()) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient permissions to list users');
      }
      return;
    }

    const userId = this.resourceId.toLowerCase();
    const isSelf = this.isCallerSelf(userId);
    this.targetUserFromDb = false;
    this.isSelfRequest = isSelf;
    try {
      if (DDB_TABLES.users) {
        this.targetUser = await getDdbRecordOrNull(ddb, { TableName: DDB_TABLES.users, Key: { userId } });
      }
      if (this.targetUser) {
        this.targetUserFromDb = true;
        this.isSelfRequest = isSelf || this.isCallerSelf(this.targetUser.userId);
      } else if (isSelf) {
        this.targetUser = { ...this.callerUser, userId: this.callerUser.userId };
      } else {
        this.returnStatusCode = 404;
        throw new HandledError('User not found');
      }
    } catch (err) {
      if (err instanceof HandledError) {
        throw err;
      }
      this.logger?.error?.('Failed to look up user profile from DynamoDB', { userId, isSelf, err });
      this.returnStatusCode = 503;
      throw new HandledError('Unable to load user profile');
    }
  }

  private canListUsers(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.isManager ||
        this.callerUser.isAuditor ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.GUESTS) ||
        this.callerUser.hasPermission(AppPermission.HOME.STATISTICS) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.PARENT) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.MANAGE) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.SUB_BUDGETS)
    );
  }

  private canReadOtherUserDetails(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.isManager ||
        this.callerUser.isAuditor ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ||
        this.callerUser.hasPermission(AppPermission.HOME.STATISTICS) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.PARENT) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.MANAGE)
    );
  }

  private canManageUsers(): boolean {
    if (!this.callerUser || this.callerUser.isGuest || this.callerUser.isAuditorOnly) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS)
    );
  }

  private canViewNotificationEmail(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS)
    );
  }

  private canViewGuestInvitationMeta(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.GUESTS)
    );
  }

  private canViewRoleAssignments(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.isAuditor ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.ROLES)
    );
  }

  private sanitizeUserForOutput(
    rawUser: any,
    options: {
      includeBankDetails: boolean;
      includeNotificationEmail?: boolean;
      includePendingVerification?: boolean;
      includeGuestInvitationId?: boolean;
      includeResolvedPermissions?: boolean;
    }
  ): any {
    if (!rawUser || typeof rawUser !== 'object') return rawUser;
    const cloned = { ...rawUser };
    const pendingChallenge = cloned.notificationEmailVerification;

    if (options.includeResolvedPermissions) {
      const evaluated = new User(cloned);
      const cfg = this.configurations || new Configurations({ PK: Configurations.PK });
      User.applyConfigurationPermissions(evaluated, cfg);
      cloned.isAdministrator = evaluated.isAdministrator;
      cloned.isManager = evaluated.isManager;
      cloned.isAuditor = evaluated.isAuditor;
      cloned.canManageFinances = evaluated.canManageFinances;
      cloned.permissions = evaluated.permissions;
      cloned.customRoleIds = evaluated.customRoleIds;
    }

    // Never expose internal OTP hashes, salts, attempt counts, or rate-limit counters
    delete cloned.notificationEmailVerification;
    delete cloned.notificationEmailRateWindowStartAt;
    delete cloned.notificationEmailRateCount;

    if (!options.includeGuestInvitationId && !this.canViewGuestInvitationMeta()) {
      delete cloned.guestInvitationId;
    }

    if (!options.includeBankDetails) {
      delete cloned.defaultBankDetails;
    }

    if (!options.includeNotificationEmail) {
      delete cloned.notificationEmail;
      delete cloned.notificationEmailVerifiedAt;
    }

    if (options.includePendingVerification && !cloned.isGuest) {
      const projected = projectPendingVerificationForClient(pendingChallenge);
      if (projected.pendingNotificationEmail) {
        cloned.pendingNotificationEmail = projected.pendingNotificationEmail;
        cloned.pendingNotificationEmailExpiresAt = projected.pendingNotificationEmailExpiresAt;
        if (projected.pendingNotificationEmailResendAvailableAt) {
          cloned.pendingNotificationEmailResendAvailableAt = projected.pendingNotificationEmailResendAvailableAt;
        }
      } else {
        delete cloned.pendingNotificationEmail;
        delete cloned.pendingNotificationEmailExpiresAt;
        delete cloned.pendingNotificationEmailResendAvailableAt;
      }
    } else {
      delete cloned.pendingNotificationEmail;
      delete cloned.pendingNotificationEmailExpiresAt;
      delete cloned.pendingNotificationEmailResendAvailableAt;
    }

    return cloned;
  }

  private resolveVerificationEmailLanguage(userRecord: any, requestedLanguage?: string): 'pl' | 'en' {
    if (this.configurations?.forcedLanguage && this.configurations.forcedLanguage !== 'ALL') {
      return this.configurations.forcedLanguage === 'en' ? 'en' : 'pl';
    }
    const reqLang = String(requestedLanguage || '').trim().toLowerCase();
    if (reqLang === 'en' || reqLang === 'pl') {
      return reqLang;
    }
    const userLang = String(userRecord?.language || userRecord?.preferredLanguage || '').trim().toLowerCase();
    if (userLang === 'en' || userLang === 'pl') {
      return userLang;
    }
    if (userRecord?.country && String(userRecord.country).trim().toLowerCase() !== 'poland') {
      return 'en';
    }
    return 'pl';
  }

  private async sendNotificationEmailVerificationCode(
    userRecord: any,
    targetEmail: string,
    code: string,
    requestedLanguage?: string
  ): Promise<void> {
    const lang = this.resolveVerificationEmailLanguage(userRecord, requestedLanguage);
    const templateEnum =
      lang === 'en'
        ? EmailTemplates.NOTIFICATION_EMAIL_VERIFICATION_EN
        : EmailTemplates.NOTIFICATION_EMAIL_VERIFICATION_PL;
    const templateName = getSESTemplateName(templateEnum);
    const fullTemplateName = `${templateName}-${STAGE}`;

    const appTitle = this.configurations?.getAppTitle(lang) || 'ESN Poland Finances';
    const appOrganisation = this.configurations?.getAppOrganisation(lang) || 'ESN Poland';
    const appLogo = resolveEmailLogoUrl(this.configurations, APP_DOMAIN);
    const senderName = formatSenderName(appTitle);
    const replyTo = this.configurations?.supportEmail?.trim()
      ? [this.configurations.supportEmail.trim()]
      : undefined;

    const userObj = new User(userRecord);
    const templateData = {
      user: userObj.getDisplayName() || userObj.userId || '',
      code,
      expiresInMinutes: String(NOTIFICATION_EMAIL_OTP_TTL_MINUTES),
      targetEmail,
      portalUrl: BASE_URL,
      appTitle,
      appOrganisation,
      appLogo
    };

    try {
      await ses.sendTemplatedEmail(
        {
          toAddresses: [targetEmail],
          replyToAddresses: replyTo,
          template: fullTemplateName,
          templateData
        },
        {
          ...SES_CONFIG,
          sourceName: senderName
        }
      );
    } catch (err: any) {
      if (err?.name === 'NotFoundException' || err?.message?.includes('does not exist')) {
        this.logger.warn(`Template ${fullTemplateName} not found in SES, initializing from S3`, { templateName });
        await ensureSesTemplateExists(ses, s3, {
          templateName,
          stage: STAGE,
          bucket: S3_BUCKET_MEDIA,
          assetsFolder: S3_ASSETS_FOLDER
        });
        await ses.sendTemplatedEmail(
          {
            toAddresses: [targetEmail],
            replyToAddresses: replyTo,
            template: fullTemplateName,
            templateData
          },
          {
            ...SES_CONFIG,
            sourceName: senderName
          }
        );
      } else {
        throw err;
      }
    }
    await logSesEmailSent({
      ddb,
      ses,
      stage: STAGE,
      toAddresses: [targetEmail],
      replyToAddresses: replyTo,
      templateName,
      templateData,
      actor: this.callerUser,
      entityType: 'USER',
      entityId: userObj.userId,
      entityLabel: userObj.getDisplayName() || userObj.userId,
      action: 'SES_VERIFICATION_EMAIL_SENT',
      status: 'SENT',
      event: this.event,
      logsConfig: this.configurations?.logsConfig
    });
  }

  private async attachBlocklistStatus(sanitizedUser: any): Promise<any> {
    if (!sanitizedUser || typeof sanitizedUser !== 'object') return sanitizedUser;
    const [primaryStatus, customStatus]: [EmailBlockListStatus, EmailBlockListStatus] = await Promise.all([
      sanitizedUser.email
        ? getEmailBlockListEntry(sanitizedUser.email)
        : Promise.resolve<EmailBlockListStatus>({ blocked: false }),
      sanitizedUser.notificationEmail && !sanitizedUser.isGuest
        ? getEmailBlockListEntry(sanitizedUser.notificationEmail)
        : Promise.resolve<EmailBlockListStatus>({ blocked: false })
    ]);

    sanitizedUser.emailBlocked = Boolean(primaryStatus.blocked);
    if (primaryStatus.blocked && primaryStatus.expiresAt) {
      sanitizedUser.emailBlockedUntil = primaryStatus.expiresAt;
    } else {
      delete sanitizedUser.emailBlockedUntil;
    }

    if (sanitizedUser.notificationEmail && !sanitizedUser.isGuest) {
      sanitizedUser.notificationEmailBlocked = Boolean(customStatus.blocked);
      if (customStatus.blocked && customStatus.expiresAt) {
        sanitizedUser.notificationEmailBlockedUntil = customStatus.expiresAt;
      } else {
        delete sanitizedUser.notificationEmailBlockedUntil;
      }
    } else {
      delete sanitizedUser.notificationEmailBlocked;
      delete sanitizedUser.notificationEmailBlockedUntil;
    }

    return sanitizedUser;
  }

  private async sendNotificationEmailChangedNotice(params: {
    userRecord: any;
    recipients: string[];
    previousEmail?: string;
    newEmail: string;
    adminActor?: string;
    requestedLanguage?: string;
  }): Promise<void> {
    if (!params.recipients || params.recipients.length === 0) return;

    try {
      const lang = this.resolveVerificationEmailLanguage(params.userRecord, params.requestedLanguage);
      const templateEnum =
        lang === 'en'
          ? EmailTemplates.NOTIFICATION_EMAIL_CHANGED_EN
          : EmailTemplates.NOTIFICATION_EMAIL_CHANGED_PL;
      const templateName = getSESTemplateName(templateEnum);
      const fullTemplateName = `${templateName}-${STAGE}`;

      const appTitle = this.configurations?.getAppTitle(lang) || 'ESN Poland Finances';
      const appOrganisation = this.configurations?.getAppOrganisation(lang) || 'ESN Poland';
      const appLogo = resolveEmailLogoUrl(this.configurations, APP_DOMAIN);
      const senderName = formatSenderName(appTitle);
      const replyTo = this.configurations?.supportEmail?.trim()
        ? [this.configurations.supportEmail.trim()]
        : undefined;

      const userObj = new User(params.userRecord);
      const templateData = {
        user: userObj.getDisplayName() || userObj.userId || '',
        previousEmail: params.previousEmail || '',
        newEmail: params.newEmail,
        adminActor: params.adminActor || '',
        portalUrl: BASE_URL,
        appTitle,
        appOrganisation,
        appLogo
      };

      for (const recipient of params.recipients) {
        if (await isEmailInBlockList(recipient)) {
          this.logger?.warn?.('Skipping notification email change notice, recipient is in blocklist', {
            recipient,
            userId: params.userRecord?.userId
          });
          continue;
        }
        try {
          await ses.sendTemplatedEmail(
            {
              toAddresses: [recipient],
              replyToAddresses: replyTo,
              template: fullTemplateName,
              templateData
            },
            {
              ...SES_CONFIG,
              sourceName: senderName
            }
          );
        } catch (err: any) {
          if (err?.name === 'NotFoundException' || err?.message?.includes('does not exist')) {
            this.logger?.warn?.(`Template ${fullTemplateName} not found in SES, initializing from S3`, {
              templateName
            });
            await ensureSesTemplateExists(ses, s3, {
              templateName,
              stage: STAGE,
              bucket: S3_BUCKET_MEDIA,
              assetsFolder: S3_ASSETS_FOLDER
            });
            await ses.sendTemplatedEmail(
              {
                toAddresses: [recipient],
                replyToAddresses: replyTo,
                template: fullTemplateName,
                templateData
              },
              {
                ...SES_CONFIG,
                sourceName: senderName
              }
            );
          } else {
            this.logger?.error?.('Failed to send notification email change security notice', err, {
              recipient,
              userId: params.userRecord?.userId
            });
            continue;
          }
        }
        await logSesEmailSent({
          ddb,
          ses,
          stage: STAGE,
          toAddresses: [recipient],
          replyToAddresses: replyTo,
          templateName,
          templateData,
          actor: this.callerUser,
          entityType: 'USER',
          entityId: userObj.userId,
          entityLabel: userObj.getDisplayName() || userObj.userId,
          action: 'SES_EMAIL_CHANGED_NOTICE_SENT',
          status: 'SENT',
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
      }
    } catch (err) {
      this.logger?.error?.('Failed to dispatch notification email change security notices', err, {
        userId: params.userRecord?.userId
      });
    }
  }

  private async handleNotificationEmailAction(
    userRecord: any,
    isSelf: boolean,
    canManageUsers: boolean
  ): Promise<any> {
    const action = String(this.body?.notificationEmailAction || '').trim().toUpperCase();
    const isGuestUser = Boolean(this.callerUser?.isGuest || userRecord?.isGuest);

    if (action === 'REQUEST_VERIFICATION') {
      if (!isSelf || isGuestUser) {
        this.returnStatusCode = 403;
        throw new HandledError('NOTIFICATION_EMAIL_GUEST_NOT_ALLOWED');
      }

      const targetEmail = normalizeAndValidateEmail(this.body?.notificationEmail);
      if (!targetEmail) {
        this.returnStatusCode = 400;
        throw new HandledError('NOTIFICATION_EMAIL_INVALID');
      }

      const primaryEmail = String(userRecord.email || '').trim().toLowerCase();
      // If user enters their ESN Accounts email, simply reset override without sending a code
      if (primaryEmail && targetEmail === primaryEmail) {
        delete userRecord.notificationEmail;
        delete userRecord.notificationEmailVerifiedAt;
        delete userRecord.notificationEmailVerification;
        userRecord.lastAccessedAt = new Date().toISOString();
        const itemToSave = JSON.parse(JSON.stringify(userRecord));
        await ddb.put({ TableName: DDB_TABLES.users!, Item: itemToSave });
        this.targetUser = itemToSave;
        return await this.attachBlocklistStatus(
          this.sanitizeUserForOutput(itemToSave, {
            includeBankDetails: true,
            includeNotificationEmail: true,
            includePendingVerification: true
          })
        );
      }

      // If already verified with this exact address, clear any stale pending challenge
      const currentVerified = String(userRecord.notificationEmail || '').trim().toLowerCase();
      if (currentVerified && targetEmail === currentVerified) {
        delete userRecord.notificationEmailVerification;
        userRecord.lastAccessedAt = new Date().toISOString();
        const itemToSave = JSON.parse(JSON.stringify(userRecord));
        await ddb.put({ TableName: DDB_TABLES.users!, Item: itemToSave });
        this.targetUser = itemToSave;
        return await this.attachBlocklistStatus(
          this.sanitizeUserForOutput(itemToSave, {
            includeBankDetails: true,
            includeNotificationEmail: true,
            includePendingVerification: true
          })
        );
      }

      if (await isEmailInBlockList(targetEmail)) {
        this.returnStatusCode = 400;
        throw new HandledError('NOTIFICATION_EMAIL_BLOCKLISTED');
      }

      const nowMs = Date.now();
      const rateCheck = checkAndComputeRateLimit(userRecord, nowMs);
      if (!rateCheck.allowed) {
        this.returnStatusCode = 429;
        const codePrefix =
          rateCheck.reason === 'COOLDOWN'
            ? 'NOTIFICATION_EMAIL_COOLDOWN'
            : 'NOTIFICATION_EMAIL_RATE_LIMIT';
        throw new HandledError(`${codePrefix}:${rateCheck.retryAfterSeconds || 60}`);
      }

      const { code, record } = generateVerificationChallenge(targetEmail, nowMs);
      const prevRateCount = userRecord.notificationEmailRateCount;
      const prevWindowStart = userRecord.notificationEmailRateWindowStartAt;
      const prevChallengeCreatedAt = userRecord.notificationEmailVerification?.createdAt;

      // Atomically reserve the rate-limit slot and challenge BEFORE sending SES email to prevent concurrent bypass
      const conditionParts: string[] = [];
      const exprAttrNames: Record<string, string> = {};
      const exprAttrValues: Record<string, any> = {
        ':challenge': record,
        ':winStart': rateCheck.nextWindowStartAt,
        ':rateCount': rateCheck.nextCount,
        ':nowIso': new Date(nowMs).toISOString()
      };
      if (prevRateCount === undefined) {
        conditionParts.push('attribute_not_exists(notificationEmailRateCount)');
      } else {
        conditionParts.push('notificationEmailRateCount = :prevRateCount');
        exprAttrValues[':prevRateCount'] = prevRateCount;
      }
      if (prevWindowStart === undefined) {
        conditionParts.push('attribute_not_exists(notificationEmailRateWindowStartAt)');
      } else {
        conditionParts.push('notificationEmailRateWindowStartAt = :prevWindowStart');
        exprAttrValues[':prevWindowStart'] = prevWindowStart;
      }
      if (prevChallengeCreatedAt === undefined) {
        conditionParts.push('attribute_not_exists(notificationEmailVerification)');
      } else {
        exprAttrNames['#ver'] = 'notificationEmailVerification';
        exprAttrNames['#ca'] = 'createdAt';
        conditionParts.push('#ver.#ca = :prevChallengeCreatedAt');
        exprAttrValues[':prevChallengeCreatedAt'] = prevChallengeCreatedAt;
      }

      try {
        await ddb.update({
          TableName: DDB_TABLES.users!,
          Key: { userId: userRecord.userId },
          UpdateExpression:
            'SET notificationEmailVerification = :challenge, notificationEmailRateWindowStartAt = :winStart, notificationEmailRateCount = :rateCount, lastAccessedAt = :nowIso',
          ConditionExpression: conditionParts.join(' AND '),
          ...(Object.keys(exprAttrNames).length > 0 ? { ExpressionAttributeNames: exprAttrNames } : {}),
          ExpressionAttributeValues: exprAttrValues
        });
      } catch (condErr: any) {
        if (condErr?.name === 'ConditionalCheckFailedException' || String(condErr).includes('ConditionalCheckFailed')) {
          this.returnStatusCode = 429;
          throw new HandledError('NOTIFICATION_EMAIL_COOLDOWN:60');
        }
        throw condErr;
      }

      try {
        await this.sendNotificationEmailVerificationCode(userRecord, targetEmail, code, this.body?.language);
      } catch (sendErr) {
        this.logger?.error?.('Failed to send notification email verification code', sendErr, {
          userId: userRecord.userId,
          targetEmail
        });
        this.returnStatusCode = 500;
        throw new HandledError('NOTIFICATION_EMAIL_SEND_FAILED');
      }

      userRecord.notificationEmailVerification = record;
      userRecord.notificationEmailRateWindowStartAt = rateCheck.nextWindowStartAt;
      userRecord.notificationEmailRateCount = rateCheck.nextCount;
      userRecord.lastAccessedAt = new Date(nowMs).toISOString();
      const itemToSave = JSON.parse(JSON.stringify(userRecord));
      this.targetUser = itemToSave;
      return await this.attachBlocklistStatus(
        this.sanitizeUserForOutput(itemToSave, {
          includeBankDetails: true,
          includeNotificationEmail: true,
          includePendingVerification: true,
          includeResolvedPermissions: isSelf || this.canViewRoleAssignments()
        })
      );
    }

    if (action === 'CONFIRM_VERIFICATION') {
      if (!isSelf || isGuestUser) {
        this.returnStatusCode = 403;
        throw new HandledError('NOTIFICATION_EMAIL_GUEST_NOT_ALLOWED');
      }

      const nowMs = Date.now();
      const expectedChallenge = userRecord.notificationEmailVerification;
      const expectedAttempts = Number(expectedChallenge?.attempts || 0);
      const expectedCreatedAt = expectedChallenge?.createdAt;
      const verification = verifyChallengeCode(expectedChallenge, this.body?.code, nowMs);

      if (verification.status === 'NO_PENDING') {
        this.returnStatusCode = 400;
        throw new HandledError('NOTIFICATION_EMAIL_NO_PENDING');
      }
      if (verification.status === 'INVALID_FORMAT') {
        this.returnStatusCode = 400;
        throw new HandledError('NOTIFICATION_EMAIL_CODE_INVALID_FORMAT');
      }
      if (verification.status === 'EXPIRED') {
        if (expectedCreatedAt) {
          await ddb.update({
            TableName: DDB_TABLES.users!,
            Key: { userId: userRecord.userId },
            UpdateExpression: 'REMOVE notificationEmailVerification',
            ConditionExpression: '#ver.#ca = :expectedCreatedAt',
            ExpressionAttributeNames: { '#ver': 'notificationEmailVerification', '#ca': 'createdAt' },
            ExpressionAttributeValues: { ':expectedCreatedAt': expectedCreatedAt }
          }).catch(() => undefined);
        }
        delete userRecord.notificationEmailVerification;
        this.targetUser = userRecord;
        this.returnStatusCode = 400;
        throw new HandledError('NOTIFICATION_EMAIL_CODE_EXPIRED');
      }
      if (verification.status === 'TOO_MANY_ATTEMPTS') {
        if (expectedCreatedAt) {
          await ddb.update({
            TableName: DDB_TABLES.users!,
            Key: { userId: userRecord.userId },
            UpdateExpression: 'REMOVE notificationEmailVerification',
            ConditionExpression: '#ver.#ca = :expectedCreatedAt',
            ExpressionAttributeNames: { '#ver': 'notificationEmailVerification', '#ca': 'createdAt' },
            ExpressionAttributeValues: { ':expectedCreatedAt': expectedCreatedAt }
          }).catch(() => undefined);
        }
        delete userRecord.notificationEmailVerification;
        this.targetUser = userRecord;
        this.returnStatusCode = 400;
        throw new HandledError('NOTIFICATION_EMAIL_TOO_MANY_ATTEMPTS');
      }
      if (verification.status === 'INVALID_CODE') {
        // Atomically increment attempt count guarded by previous attempts & createdAt to prevent parallel brute force
        try {
          await ddb.update({
            TableName: DDB_TABLES.users!,
            Key: { userId: userRecord.userId },
            UpdateExpression: 'SET notificationEmailVerification = :updated',
            ConditionExpression:
              'attribute_exists(notificationEmailVerification) AND notificationEmailVerification.createdAt = :createdAt AND notificationEmailVerification.attempts = :prevAttempts',
            ExpressionAttributeValues: {
              ':updated': verification.updatedRecord,
              ':createdAt': expectedCreatedAt,
              ':prevAttempts': expectedAttempts
            }
          });
        } catch (condErr: any) {
          if (condErr?.name === 'ConditionalCheckFailedException' || String(condErr).includes('ConditionalCheckFailed')) {
            this.returnStatusCode = 429;
            throw new HandledError('NOTIFICATION_EMAIL_TOO_MANY_ATTEMPTS');
          }
          throw condErr;
        }
        userRecord.notificationEmailVerification = verification.updatedRecord;
        this.targetUser = userRecord;
        this.returnStatusCode = 400;
        throw new HandledError(`NOTIFICATION_EMAIL_CODE_INVALID:${verification.remainingAttempts}`);
      }

      // Verified! Atomically consume the challenge so concurrent replay/race cannot succeed after exhaustion
      const previousActiveEmail = resolveUserNotificationEmail(userRecord);
      const primaryEmail = String(userRecord.email || '').trim().toLowerCase();
      let didSetCustomEmail = false;
      const nowIso = new Date(nowMs).toISOString();
      try {
        if (primaryEmail && verification.email === primaryEmail) {
          await ddb.update({
            TableName: DDB_TABLES.users!,
            Key: { userId: userRecord.userId },
            UpdateExpression:
              'SET lastAccessedAt = :nowIso REMOVE notificationEmail, notificationEmailVerifiedAt, notificationEmailVerification',
            ConditionExpression:
              'attribute_exists(notificationEmailVerification) AND notificationEmailVerification.createdAt = :createdAt AND notificationEmailVerification.attempts = :prevAttempts',
            ExpressionAttributeValues: {
              ':nowIso': nowIso,
              ':createdAt': expectedCreatedAt,
              ':prevAttempts': expectedAttempts
            }
          });
          delete userRecord.notificationEmail;
          delete userRecord.notificationEmailVerifiedAt;
        } else {
          await ddb.update({
            TableName: DDB_TABLES.users!,
            Key: { userId: userRecord.userId },
            UpdateExpression:
              'SET notificationEmail = :email, notificationEmailVerifiedAt = :nowIso, lastAccessedAt = :nowIso REMOVE notificationEmailVerification',
            ConditionExpression:
              'attribute_exists(notificationEmailVerification) AND notificationEmailVerification.createdAt = :createdAt AND notificationEmailVerification.attempts = :prevAttempts',
            ExpressionAttributeValues: {
              ':email': verification.email,
              ':nowIso': nowIso,
              ':createdAt': expectedCreatedAt,
              ':prevAttempts': expectedAttempts
            }
          });
          userRecord.notificationEmail = verification.email;
          userRecord.notificationEmailVerifiedAt = nowIso;
          didSetCustomEmail = true;
        }
        await writeAuditLog(ddb, {
          level: 'INFO',
          category: 'USERS',
          action: 'USER_NOTIFICATION_EMAIL_CHANGED',
          summary: `Notification email verified for ${userRecord.userId}`,
          actor: this.callerUser,
          entityType: 'USER',
          entityId: userRecord.userId,
          entityLabel: userRecord.name || userRecord.nickname || userRecord.userId,
          event: this.event,
          logsConfig: this.configurations?.logsConfig,
          metadata: {
            didSetCustomEmail,
            email: maskEmailAddress(verification.email)
          }
        });
      } catch (condErr: any) {
        if (condErr?.name === 'ConditionalCheckFailedException' || String(condErr).includes('ConditionalCheckFailed')) {
          this.returnStatusCode = 409;
          throw new HandledError('NOTIFICATION_EMAIL_CODE_EXPIRED');
        }
        throw condErr;
      }
      delete userRecord.notificationEmailVerification;
      userRecord.lastAccessedAt = nowIso;

      const itemToSave = JSON.parse(JSON.stringify(userRecord));
      this.targetUser = itemToSave;

      if (didSetCustomEmail && userRecord.notificationEmail) {
        const noticeRecipients = computeNotificationEmailChangeNoticeRecipients({
          trigger: 'USER_VERIFIED_CUSTOM',
          previousActiveEmail,
          primaryAccountEmail: userRecord.email,
          newActiveEmail: userRecord.notificationEmail
        });
        await this.sendNotificationEmailChangedNotice({
          userRecord: itemToSave,
          recipients: noticeRecipients,
          previousEmail: previousActiveEmail,
          newEmail: userRecord.notificationEmail,
          requestedLanguage: this.body?.language
        });
      }

      return await this.attachBlocklistStatus(
        this.sanitizeUserForOutput(itemToSave, {
          includeBankDetails: true,
          includeNotificationEmail: true,
          includePendingVerification: true,
          includeResolvedPermissions: isSelf || this.canViewRoleAssignments()
        })
      );
    }

    if (action === 'CANCEL_VERIFICATION') {
      if (!(isSelf && !this.callerUser.isGuest) && !canManageUsers) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient permissions to cancel notification email verification');
      }
      delete userRecord.notificationEmailVerification;
      if (isSelf) {
        userRecord.lastAccessedAt = new Date().toISOString();
      }
      const itemToSave = JSON.parse(JSON.stringify(userRecord));
      await ddb.put({ TableName: DDB_TABLES.users!, Item: itemToSave });
      this.targetUser = itemToSave;
      return await this.attachBlocklistStatus(
        this.sanitizeUserForOutput(itemToSave, {
          includeBankDetails: isSelf || canManageUsers,
          includeNotificationEmail: isSelf || canManageUsers,
          includePendingVerification: isSelf,
          includeResolvedPermissions: isSelf || this.canViewRoleAssignments()
        })
      );
    }

    if (action === 'RESET') {
      if (!(isSelf && !this.callerUser.isGuest) && !canManageUsers) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient permissions to reset notification email');
      }
      const previousCustomEmail =
        typeof userRecord.notificationEmail === 'string' ? userRecord.notificationEmail.trim().toLowerCase() : '';

      delete userRecord.notificationEmail;
      delete userRecord.notificationEmailVerifiedAt;
      delete userRecord.notificationEmailVerification;
      if (isSelf) {
        userRecord.lastAccessedAt = new Date().toISOString();
      }
      const itemToSave = JSON.parse(JSON.stringify(userRecord));
      await ddb.put({ TableName: DDB_TABLES.users!, Item: itemToSave });
      this.targetUser = itemToSave;

      // Send security notice when an administrator resets another user's custom notification email
      if (!isSelf && previousCustomEmail && userRecord.email) {
        const noticeRecipients = computeNotificationEmailChangeNoticeRecipients({
          trigger: 'ADMIN_RESET',
          previousActiveEmail: previousCustomEmail,
          primaryAccountEmail: userRecord.email,
          newActiveEmail: userRecord.email
        });
        await this.sendNotificationEmailChangedNotice({
          userRecord: itemToSave,
          recipients: noticeRecipients,
          previousEmail: previousCustomEmail,
          newEmail: userRecord.email,
          adminActor: this.callerUser.getDisplayName() || this.callerUser.userId,
          requestedLanguage: this.body?.language
        });
      }

      return await this.attachBlocklistStatus(
        this.sanitizeUserForOutput(itemToSave, {
          includeBankDetails: isSelf || canManageUsers,
          includeNotificationEmail: isSelf || canManageUsers,
          includePendingVerification: isSelf,
          includeResolvedPermissions: isSelf || this.canViewRoleAssignments()
        })
      );
    }

    if (action === 'UNBLOCK_EMAIL') {
      if (!canManageUsers) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient permissions to unblock email address');
      }
      const target = String(this.body?.unblockTarget || '').trim().toUpperCase();
      let emailToUnblock = '';
      if (target === 'NOTIFICATION') {
        emailToUnblock = typeof userRecord.notificationEmail === 'string' ? userRecord.notificationEmail.trim() : '';
      } else if (target === 'PRIMARY') {
        emailToUnblock = typeof userRecord.email === 'string' ? userRecord.email.trim() : '';
      } else {
        this.returnStatusCode = 400;
        throw new HandledError('Invalid unblockTarget (expected PRIMARY or NOTIFICATION)');
      }
      if (!emailToUnblock) {
        this.returnStatusCode = 400;
        throw new HandledError('Target email address is not configured for this user');
      }
      await removeEmailFromBlockList(emailToUnblock);
      return await this.attachBlocklistStatus(
        this.sanitizeUserForOutput(userRecord, {
          includeBankDetails: isSelf || canManageUsers,
          includeNotificationEmail: true,
          includePendingVerification: isSelf,
          includeResolvedPermissions: isSelf || this.canViewRoleAssignments()
        })
      );
    }

    this.returnStatusCode = 400;
    throw new HandledError('Unsupported notificationEmailAction');
  }

  protected async getResource(): Promise<any> {
    if (!this.isSelfRequest && !this.canReadOtherUserDetails()) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: you can only view your own profile');
    }
    if (this.isSelfRequest && this.targetUserFromDb) {
      await this.touchUserLastAccessed(this.targetUser);
    }
    const includeBankDetails = Boolean(
      this.isSelfRequest ||
        this.callerUser.isAdministrator ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.PAYOUTS)
    );
    const includeNotificationEmail = this.isSelfRequest || this.canViewNotificationEmail();
    const sanitized = this.sanitizeUserForOutput(this.targetUser, {
      includeBankDetails,
      includeNotificationEmail,
      includePendingVerification: this.isSelfRequest,
      includeResolvedPermissions: this.isSelfRequest || this.canViewRoleAssignments()
    });
    if (includeNotificationEmail) {
      return await this.attachBlocklistStatus(sanitized);
    }
    return sanitized;
  }

  protected async patchResource(): Promise<any> {
    const userId = this.resourceId?.toLowerCase();
    if (!userId) throw new HandledError('Missing userId parameter');

    const isSelf = this.isSelfRequest || this.isCallerSelf(userId);
    const isAdmin = this.callerUser.isAdministrator;
    const canManageUsers = this.canManageUsers();

    if (!DDB_TABLES.users) {
      throw new HandledError('Users database table is not configured');
    }

    let userRecord = this.targetUser;
    if (!userRecord) {
      try {
        userRecord = await getDdbRecordOrNull(ddb, { TableName: DDB_TABLES.users, Key: { userId } });
      } catch (err) {
        this.logger?.error?.('Failed to look up user profile in patchResource', { userId, err });
        this.returnStatusCode = 503;
        throw new HandledError('Unable to load user profile');
      }
    }
    if (!userRecord) {
      if (!isSelf) {
        this.returnStatusCode = 404;
        throw new HandledError('User not found');
      }
      userRecord = { ...this.callerUser, userId };
    }
    const beforeUserSnapshot = JSON.parse(JSON.stringify(userRecord));

    // Dedicated flow for emergency session revocation (works for all users including administrators)
    if (String(this.body?.action || '').trim().toUpperCase() === 'REVOKE_SESSIONS') {
      if (!isSelf && !isAdmin) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: only the user or an administrator can revoke active sessions');
      }
      const revokedAt = new Date().toISOString();
      await ddb.update({
        TableName: DDB_TABLES.users,
        Key: { userId: userRecord.userId },
        UpdateExpression: 'SET tokensValidAfter = :revokedAt, lastAccessedAt = :revokedAt',
        ExpressionAttributeValues: { ':revokedAt': revokedAt }
      });
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'USERS',
        action: 'USER_SESSIONS_REVOKED',
        summary: `Active sessions revoked for ${userRecord.userId}`,
        actor: this.callerUser,
        entityType: 'USER',
        entityId: userRecord.userId,
        entityLabel: userRecord.name || userRecord.nickname || userRecord.userId,
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
      return { success: true, userId: userRecord.userId, tokensValidAfter: revokedAt };
    }

    // Dedicated flow for notification email override & OTP verification
    if (this.body?.notificationEmailAction !== undefined) {
      return await this.handleNotificationEmailAction(userRecord, isSelf, canManageUsers);
    }

    if (!isSelf && !isAdmin) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: you can only update your own profile');
    }

    for (const notifField of ['disabledEmailNotifications', 'enabledEmailNotifications'] as const) {
      if (this.body?.[notifField] !== undefined) {
        const rawList = this.body[notifField];
        if (!Array.isArray(rawList)) {
          throw new HandledError(`${notifField} must be an array of strings`);
        }
        userRecord[notifField] = Array.from(
          new Set(
            rawList
              .filter((item: any) => typeof item === 'string' && item.trim().length > 0)
              .map((item: string) => item.trim())
          )
        );
      }
    }

    const isGuestUser = Boolean(this.callerUser?.isGuest || userRecord?.isGuest);
    if (
      isGuestUser &&
      (this.body?.sectionCode !== undefined ||
        this.body?.section !== undefined ||
        this.body?.country !== undefined ||
        this.body?.primarySectionChosen !== undefined)
    ) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: guest users cannot modify section or country preferences');
    }

    if (!isGuestUser) {
      // Update primary section
      if (this.body?.sectionCode !== undefined || this.body?.section !== undefined) {
        userRecord.primarySectionChosen = true;
        const targetCode = String(this.body.sectionCode || '').trim();
        const targetName = String(this.body.section || '').trim();
        const availableSections: any[] = userRecord.availableSections || [];

        if (availableSections.length > 0) {
          const match = availableSections.find(
            (s: any) =>
              (targetCode && String(s.code || '').toLowerCase() === targetCode.toLowerCase()) ||
              (targetName && String(s.name || '').toLowerCase() === targetName.toLowerCase())
          );
          if (!match && !isAdmin) {
            throw new HandledError('Selected section is not among your available sections');
          }
          if (match) {
            userRecord.sectionCode = match.code || '';
            userRecord.section = match.name || '';
          } else if (isAdmin) {
            userRecord.sectionCode = targetCode;
            userRecord.section = targetName;
          }
        } else if (isAdmin) {
          userRecord.sectionCode = targetCode;
          userRecord.section = targetName;
        }

        // If country not explicitly passed, align country with this section's prefix
        if (this.body?.country === undefined && userRecord.sectionCode) {
          const prefix = String(userRecord.sectionCode).split('-')[0]?.toUpperCase().trim();
          let availableCountries: any[] = userRecord.availableCountries || [];
          if (prefix) {
            let matchedCountry = findCountryMatch(prefix, availableCountries);
            if (!matchedCountry) {
              const library = await getCountriesLibrary();
              matchedCountry = findCountryMatch(prefix, library);
              if (matchedCountry) {
                if (!availableCountries.some((c: any) => c.code === matchedCountry?.code)) {
                  availableCountries.push(matchedCountry);
                  userRecord.availableCountries = availableCountries;
                }
              }
            }
            if (matchedCountry) {
              userRecord.country = matchedCountry.name || matchedCountry.code;
            }
          }
        }
      }

      // Update primary country
      if (this.body?.country !== undefined) {
        const targetCountry = String(this.body.country || '').trim();
        const availableCountries: any[] = userRecord.availableCountries || [];

        if (availableCountries.length > 0) {
          const match = availableCountries.find(
            (c: any) =>
              (c.name && String(c.name || '').toLowerCase() === targetCountry.toLowerCase()) ||
              (c.code && String(c.code || '').toLowerCase() === targetCountry.toLowerCase())
          );
          if (!match && !isAdmin) {
            throw new HandledError('Selected country is not among your available countries');
          }
          if (match) {
            userRecord.country = match.name || match.code || targetCountry;
          } else if (isAdmin) {
            userRecord.country = targetCountry;
          }
        } else if (isAdmin) {
          userRecord.country = targetCountry;
        }
      }

      if (this.body?.primarySectionChosen !== undefined) {
        userRecord.primarySectionChosen = !!this.body.primarySectionChosen;
      }
    }

    if (this.body?.defaultBankDetails !== undefined) {
      if (this.body.defaultBankDetails === null) {
        delete userRecord.defaultBankDetails;
      } else if (typeof this.body.defaultBankDetails === 'object') {
        const normalized = normalizeUserBankDetails(this.body.defaultBankDetails);
        if (normalized) {
          const bankErrors = validateUserBankDetails(normalized);
          if (bankErrors.length > 0) {
            this.returnStatusCode = 400;
            throw new HandledError(`Invalid bank details: ${bankErrors.join(', ')}`);
          }
          userRecord.defaultBankDetails = normalized;
        } else {
          delete userRecord.defaultBankDetails;
        }
      }
    }

    if (isSelf) {
      userRecord.lastAccessedAt = new Date().toISOString();
    }

    const itemToSave = JSON.parse(JSON.stringify(userRecord));
    await ddb.put({
      TableName: DDB_TABLES.users,
      Item: itemToSave
    });

    const bankUpdated = this.body?.defaultBankDetails !== undefined;
    await logEntityChange(ddb, {
      level: 'INFO',
      category: 'USERS',
      action: bankUpdated ? 'USER_BANK_ACCOUNT_UPDATED' : 'USER_PROFILE_UPDATED',
      summary: bankUpdated
        ? `User bank details updated (${itemToSave.userId})`
        : `User profile updated (${itemToSave.userId})`,
      actor: this.callerUser,
      entityType: 'USER',
      entityId: itemToSave.userId,
      entityLabel: itemToSave.name || itemToSave.nickname || itemToSave.userId,
      before: beforeUserSnapshot,
      after: itemToSave,
      skipIfNoChanges: true,
      event: this.event,
      logsConfig: this.configurations?.logsConfig
    });

    this.targetUser = itemToSave;
    const includeNotificationEmail = isSelf || this.canViewNotificationEmail();
    const sanitized = this.sanitizeUserForOutput(itemToSave, {
      includeBankDetails: true,
      includeNotificationEmail,
      includePendingVerification: isSelf,
      includeResolvedPermissions: isSelf || this.canViewRoleAssignments()
    });
    if (includeNotificationEmail) {
      return await this.attachBlocklistStatus(sanitized);
    }
    return sanitized;
  }

  protected async getResources(): Promise<any[]> {
    if (!DDB_TABLES.users) return [];

    const search = this.queryParams?.search ? String(this.queryParams.search).toLowerCase() : '';
    const includeRoleAssignments = this.queryParams?.roleAssignments === 'true';
    const canViewRoleAssignments =
      this.callerUser?.isAdministrator ||
      this.callerUser?.isAuditor ||
      this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
      this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.ROLES);

    const configurations = this.configurations || new Configurations({ PK: Configurations.PK });

    const canIncludeGuests = Boolean(
      this.callerUser?.isAdministrator ||
        this.callerUser?.isManager ||
        this.callerUser?.isAuditor ||
        this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.GUESTS) ||
        this.callerUser?.hasPermission(AppPermission.HOME.STATISTICS)
    );
    const includeGuests = canIncludeGuests && this.queryParams?.includeGuests === 'true';
    let rawUsers: any[] = (await ddb.scan({ TableName: DDB_TABLES.users })) || [];

    // Skip guest users unless specifically requested with ?includeGuests=true
    if (!includeGuests) {
      rawUsers = rawUsers.filter(
        u => !u.isGuest && !String(u.userId || '').toLowerCase().startsWith('guest_') && !(u.roles || []).includes('GUEST')
      );
    }

    // Merge any known configured users who might not have logged in yet (only for privileged role/user viewers)
    const canViewConfiguredUserIds = Boolean(
      this.callerUser?.isAdministrator ||
        this.callerUser?.isManager ||
        this.callerUser?.isAuditor ||
        this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.ROLES)
    );
    if (canViewConfiguredUserIds) {
      const existingIds = new Set(
        rawUsers.reduce((acc, u) => {
          if (u.userId) acc.push(String(u.userId).toLowerCase().trim());
          return acc;
        }, [] as string[])
      );
      const knownConfigUserIds = Array.from(new Set([
        ...(configurations.administratorsIds || []),
        ...(configurations.managersIds || []),
        ...(configurations.auditorsIds || []),
        ...(configurations.blockedUserIds || []),
        ...(configurations.customRoles || []).reduce((acc, r) => [...acc, ...(r.userIds || [])], [] as string[])
      ].map(id => String(id || '').toLowerCase().trim()).filter(Boolean)));

      for (const configUserId of knownConfigUserIds) {
        if (!existingIds.has(configUserId) && !configUserId.startsWith('guest_')) {
          rawUsers.push({
            userId: configUserId,
            nickname: configUserId,
            preferredUsername: configUserId,
            firstName: '',
            lastName: '',
            name: '',
            email: '',
            section: '',
            sectionCode: '',
            country: '',
            roles: [],
            extendedRoles: [],
            lastLoginAt: '',
            lastAccessedAt: ''
          });
          existingIds.add(configUserId);
        }
      }
    }

    const isAccessStatistics = this.queryParams?.accessStatistics === 'true';
    const canViewAccessStatistics =
      this.callerUser?.isAdministrator ||
      this.callerUser?.isAuditor ||
      this.callerUser?.hasPermission(AppPermission.HOME.STATISTICS);

    if (isAccessStatistics && canViewAccessStatistics) {
      return buildAccessStatisticsResponse(rawUsers, {
        limit: this.queryParams?.limit,
        search
      });
    }

    const includeNotificationEmailInList = this.canViewNotificationEmail();
    if (search) {
      rawUsers = rawUsers.filter(u => matchesUserSearchQuery(u, search, includeNotificationEmailInList));
    }
    rawUsers.sort((a, b): number => (a.name || a.nickname || a.preferredUsername || a.userId || '').localeCompare(b.name || b.nickname || b.preferredUsername || b.userId || ''));

    if (!canViewRoleAssignments || !includeRoleAssignments) {
      return rawUsers.slice(0, 50).map(u =>
        this.sanitizeUserForOutput(u, {
          includeBankDetails: false,
          includeNotificationEmail: includeNotificationEmailInList,
          includePendingVerification: false
        })
      );
    }

    return rawUsers.map(rawUser => {
      const user = new User(rawUser);
      User.applyConfigurationPermissions(user, configurations);

      const matchesConfigList = (list?: string[]) => {
        if (!list || !Array.isArray(list)) return false;
        const targetUserId = String(user.userId || '').replace(/^@+/, '').toLowerCase().trim();
        if (!targetUserId) return false;
        return list.some(id => {
          const cleanId = String(id || '').replace(/^@+/, '').toLowerCase().trim();
          return Boolean(cleanId && targetUserId === cleanId);
        });
      };

      const manualSources = [
        ...(matchesConfigList(configurations.administratorsIds)
          ? [{ roleId: 'ADMINISTRATOR', roleName: 'ADMINISTRATOR', matchedExtendedRole: 'manual' }]
          : []),
        ...(matchesConfigList(configurations.managersIds)
          ? [{ roleId: 'MANAGER', roleName: 'MANAGER', matchedExtendedRole: 'manual' }]
          : []),
        ...(matchesConfigList(configurations.auditorsIds)
          ? [{ roleId: 'AUDITOR', roleName: 'AUDITOR', matchedExtendedRole: 'manual' }]
          : [])
      ];

      const customSources: Array<{ roleId: string; roleName: string; matchedExtendedRole: string }> = [];
      const seenCustomKeys = new Set<string>();

      for (const role of configurations.customRoles || []) {
        if (!user.customRoleIds.includes(role.id)) continue;

        if (matchesConfigList(role.userIds)) {
          customSources.push({ roleId: role.id, roleName: role.name, matchedExtendedRole: 'manual' });
        }

        for (const pattern of role.extendedRolePatterns || []) {
          if (User.matchesRolePattern(user, pattern)) {
            const key = `${role.id}:::${pattern}`;
            if (!seenCustomKeys.has(key)) {
              seenCustomKeys.add(key);
              customSources.push({ roleId: role.id, roleName: role.name, matchedExtendedRole: pattern });
            }
          }
        }
      }

      const builtInSources: Array<{ roleId: string; roleName: string; matchedExtendedRole: string }> = [];
      const seenBuiltInKeys = new Set<string>();
      const builtInOrder = ['ADMINISTRATOR', 'MANAGER', 'AUDITOR'];

      for (const targetRoleId of builtInOrder) {
        const matchingAssignments = (configurations.automaticRoleAssignments || []).filter(
          assignment => assignment.roleId === targetRoleId
        );

        for (const assignment of matchingAssignments) {
          for (const pattern of assignment.extendedRolePatterns || []) {
            if (User.matchesRolePattern(user, pattern)) {
              const key = `${assignment.roleId}:::${pattern}`;
              if (!seenBuiltInKeys.has(key)) {
                seenBuiltInKeys.add(key);
                builtInSources.push({
                  roleId: assignment.roleId,
                  roleName: assignment.roleId.replace(/_/g, ' '),
                  matchedExtendedRole: pattern
                });
              }
            }
          }
        }
      }

      return {
        ...this.sanitizeUserForOutput(rawUser, {
          includeBankDetails: false,
          includeNotificationEmail: includeNotificationEmailInList,
          includePendingVerification: false,
          includeResolvedPermissions: true
        }),
        roleAssignmentSources: [...manualSources, ...builtInSources, ...customSources]
      };
    });
  }
}
