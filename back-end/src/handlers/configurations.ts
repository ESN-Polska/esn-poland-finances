import { randomUUID } from 'crypto';
import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import {
  AppPermission,
  Configurations,
  DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER,
  EmailTemplates,
  FIELD_PRESET_LABEL_MAX_LENGTH,
  FinancialRequestType,
  formatSenderName,
  GuestInvitation,
  isGuestInvitationExpired,
  isValidGuestEmail,
  normalizeIsoUtcTimestamp,
  resolveActivePresetEntries,
  resolveAllPresetEntries,
  resolveFieldPresetEntries,
  stripComputedRequestsConfigFields
} from '../models/configurations.model';
import { resolveUserNotificationEmail, User } from '../models/user.model';
import { verifyAppJwt } from '../services/jwtAuth';
import {
  cleanupRemovedAttachmentsFromS3,
  closedYearsContainS3Key,
  findRemovedFrozenAuditArchiveKeys,
  isS3KeyUploadedByUser
} from '../services/attachmentCleanup';
import {
  hasAnyFinancesReadPermission,
  isTokenRevokedByTimestamp,
  isUserBlocked,
  isUserLockedOut
} from '../services/controllerAuth';
import { generateGuestToken, verifyGuestTokenHash } from '../services/guestToken';
import { isUuidHandle, resolveViewerHandlesToUserIds } from '../services/assignedBudgetsAccess';
import { invalidateBudgetExecutionCacheForAllYears } from '../services/budgetExecutionCache';
import { getDdbRecordOrNull, toPlainObject } from '../utils/ddbHelpers';
import { clearFlagsForYear } from '../utils/flagUpdate';
import {
  ensureSesTemplateExists,
  getSESTemplateName,
  readDefaultSesTemplateFromS3,
  resolveEmailLogoUrl
} from '../services/sesTemplates';
import { isEmailInBlockList } from './sesNotifications';
import { invalidateLogsConfigCache, logEntityChange, writeAuditLog } from '../services/auditLogService';
import { logSesEmailSent } from '../services/sesEmailLogger';
import { normalizeLogsConfig } from '../models/audit-log.model';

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
  configurations: process.env.DDB_TABLE_configurations,
  users: process.env.DDB_TABLE_users,
  documents: process.env.DDB_TABLE_accounting_documents,
  transactions: process.env.DDB_TABLE_cashflow_transactions,
  documentInbox: process.env.DDB_TABLE_document_inbox,
  requests: process.env.DDB_TABLE_financial_requests,
  subledgers: process.env.DDB_TABLE_financial_subledgers,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports
};

const ddb = new DynamoDB();
const s3 = new S3();
const ses = new SES();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new ConfigurationsRC(ev, cb).handleRequest();

class ConfigurationsRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback);
    // GET /configurations is public; PUT/PATCH are protected by authorizer
    this.user = event.requestContext?.authorizer?.lambda?.user
      ? new User(event.requestContext.authorizer.lambda.user)
      : null;
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    if (!DDB_TABLES.configurations) {
      this.configurations = new Configurations({ PK: Configurations.PK });
      return;
    }

    try {
      const data = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      });
      this.configurations = new Configurations(data);
    } catch (err) {
      if (String(err).includes('Not found') || (err as any)?.name === 'ResourceNotFoundException') {
        this.configurations = new Configurations({ PK: Configurations.PK });
      } else {
        throw new HandledError('Error loading configuration');
      }
    }

    if (!this.user) {
      const authHeader =
        (this.event as any)?.headers?.authorization ||
        (this.event as any)?.headers?.Authorization;
      const verified = await verifyAppJwt(authHeader);
      if (verified && DDB_TABLES.users) {
        let dbUser: any = null;
        try {
          dbUser = await getDdbRecordOrNull(ddb, {
            TableName: DDB_TABLES.users,
            Key: { userId: verified.user.userId }
          });
        } catch {
          dbUser = null;
        }
        if (dbUser && !isTokenRevokedByTimestamp(dbUser.tokensValidAfter, verified.iat)) {
          const candidateUser = verified.user;
          let guestAllowed = true;
          if (candidateUser.isGuest) {
            const invitation = (this.configurations.guestInvitations || []).find(
              inv => inv.id === candidateUser.guestInvitationId
            );
            const isInviteActive = Boolean(
              invitation &&
              this.configurations.guestAccessEnabled &&
              invitation.status !== 'REVOKED' &&
              !isGuestInvitationExpired(invitation) &&
              (invitation.status === 'ACTIVE' || (invitation.status === 'USED' && Boolean(invitation.isMultiUse))) &&
              !isTokenRevokedByTimestamp(invitation.tokenRotatedAt, verified.iat)
            );
            if (!isInviteActive) {
              guestAllowed = false;
            } else if (invitation) {
              candidateUser.guestPurpose = invitation.purpose;
              candidateUser.guestPosition = invitation.position;
              candidateUser.guestPositionPresetId = invitation.positionPresetId;
              candidateUser.guestDefaultSourceOfFunding = invitation.defaultSourceOfFunding;
              candidateUser.guestDefaultSourceOfFundingPresetId = invitation.defaultSourceOfFundingPresetId;
            }
          } else {
            if (Array.isArray(dbUser.roles)) {
              candidateUser.roles = dbUser.roles.map((r: any) => String(r || '').trim()).filter(Boolean);
            }
            if (Array.isArray(dbUser.extendedRoles)) {
              candidateUser.extendedRoles = dbUser.extendedRoles.map((r: any) => String(r || '').trim()).filter(Boolean);
            }
          }
          if (guestAllowed) {
            User.applyConfigurationPermissions(candidateUser, this.configurations);
            const isBlocked = isUserBlocked(candidateUser, this.configurations);
            const isLockedOut = isUserLockedOut(candidateUser, this.configurations, verified.iat);
            if (!isBlocked && !isLockedOut) {
              this.user = candidateUser;
            }
          }
        }
      }
    } else {
      User.applyConfigurationPermissions(this.user, this.configurations);
    }
  }

  private canViewGuestInvitations(user: User | null): boolean {
    if (!user || user.isGuest) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS)
    );
  }

  private canViewBankingDetails(user: User | null): boolean {
    if (!user || user.isGuest) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
      user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS) ||
      user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES)
    );
  }

  private canViewRoleAndUserConfig(user: User | null): boolean {
    if (!user || user.isGuest) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ||
      user.hasPermission(AppPermission.CONFIGURATIONS.USERS)
    );
  }

  private canViewClosedYears(user: User | null): boolean {
    if (!user || user.isGuest) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      hasAnyFinancesReadPermission(user) ||
      user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES)
    );
  }

  private canViewRequestPresetRules(user: User | null): boolean {
    if (!user || user.isGuest) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS)
    );
  }

  private canViewGuestInvitePresets(user: User | null): boolean {
    return this.canViewRequestPresetRules(user) || this.canViewGuestInvitations(user);
  }

  private canViewAllPresetLabels(user: User | null): boolean {
    if (!user || user.isGuest) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.isAuditor ||
        user.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
        user.hasPermission(AppPermission.REQUESTS.EXPORT) ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        user.hasPermission(AppPermission.REQUESTS.PARENT) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS)
    );
  }

  private restoreRedactedFieldsForPut(rawBody: any): any {
    const incomingBody: any = toPlainObject(rawBody || {});
    const prev: any = toPlainObject(this.configurations || {});

    if (!this.canViewRoleAndUserConfig(this.user)) {
      const roleAndUserFields = [
        'administratorsIds',
        'managersIds',
        'auditorsIds',
        'blockedUserIds',
        'customRoles',
        'automaticRoleAssignments'
      ];
      for (const field of roleAndUserFields) {
        if (prev[field] !== undefined) {
          incomingBody[field] = toPlainObject(prev[field]);
        } else {
          delete incomingBody[field];
        }
      }
    }

    if (!this.canViewGuestInvitations(this.user)) {
      if (prev.guestInvitations !== undefined) {
        incomingBody.guestInvitations = toPlainObject(prev.guestInvitations);
      } else {
        delete incomingBody.guestInvitations;
      }
    } else if (Array.isArray(incomingBody.guestInvitations)) {
      // Never allow PUT /configurations to overwrite or inject server-managed guest token metadata;
      // preserve existing tokenHash, tokenRotatedAt, lastEmailSentAt (and server-managed usage fields if omitted) per invitation ID.
      const existingById = new Map<string, any>();
      for (const inv of prev.guestInvitations || []) {
        if (inv?.id) {
          existingById.set(inv.id, inv);
        }
      }
      incomingBody.guestInvitations = incomingBody.guestInvitations.map((inv: any) => {
        if (!inv || typeof inv !== 'object') return inv;
        const existingInv = inv.id ? existingById.get(inv.id) : undefined;
        const {
          tokenHash: _omitHash,
          tokenRotatedAt: _omitRotated,
          lastEmailSentAt: _omitSent,
          ...rest
        } = inv;
        if (!existingInv) {
          return rest;
        }
        if (!existingInv.isMultiUse && existingInv.status === 'USED' && rest.status === 'ACTIVE') {
          this.returnStatusCode = 400;
          throw new HandledError('Cannot reactivate a used single-use guest invitation');
        }
        return {
          ...rest,
          ...(existingInv.tokenHash !== undefined ? { tokenHash: existingInv.tokenHash } : {}),
          ...(existingInv.tokenRotatedAt !== undefined ? { tokenRotatedAt: existingInv.tokenRotatedAt } : {}),
          ...(existingInv.lastEmailSentAt !== undefined ? { lastEmailSentAt: existingInv.lastEmailSentAt } : {}),
          ...(rest.submittedRequestId === undefined && existingInv.submittedRequestId !== undefined
            ? { submittedRequestId: existingInv.submittedRequestId }
            : {}),
          ...(rest.submittedAt === undefined && existingInv.submittedAt !== undefined
            ? { submittedAt: existingInv.submittedAt }
            : {}),
          ...(rest.lastAccessedAt === undefined && existingInv.lastAccessedAt !== undefined
            ? { lastAccessedAt: existingInv.lastAccessedAt }
            : {})
        };
      });
    }

    if (!this.canViewBankingDetails(this.user)) {
      if (prev.bankExportSettings !== undefined) {
        incomingBody.bankExportSettings = toPlainObject(prev.bankExportSettings);
      } else {
        delete incomingBody.bankExportSettings;
      }
      if (prev.financesConfig?.bankAccounts !== undefined) {
        incomingBody.financesConfig = {
          ...(incomingBody.financesConfig || {}),
          bankAccounts: toPlainObject(prev.financesConfig.bankAccounts)
        };
      } else if (incomingBody.financesConfig && typeof incomingBody.financesConfig === 'object') {
        delete incomingBody.financesConfig.bankAccounts;
      }
    }

    if (!this.canViewClosedYears(this.user)) {
      if (prev.financesConfig?.closedYears !== undefined) {
        incomingBody.financesConfig = {
          ...(incomingBody.financesConfig || {}),
          closedYears: toPlainObject(prev.financesConfig.closedYears)
        };
      } else if (incomingBody.financesConfig && typeof incomingBody.financesConfig === 'object') {
        delete incomingBody.financesConfig.closedYears;
      }
    }

    // Never allow PUT /configurations to overwrite or reset KSeF configuration;
    // KSeF settings are redacted from GET /configurations and managed exclusively via PUT /ksef/status.
    if (prev.financesConfig?.ksefConfig !== undefined) {
      incomingBody.financesConfig = {
        ...(incomingBody.financesConfig || {}),
        ksefConfig: toPlainObject(prev.financesConfig.ksefConfig)
      };
    } else if (incomingBody.financesConfig && typeof incomingBody.financesConfig === 'object') {
      delete incomingBody.financesConfig.ksefConfig;
    }

    // Never persist computed preset projections, and preserve redacted/omitted preset rules.
    if (incomingBody.requestsConfig && typeof incomingBody.requestsConfig === 'object') {
      stripComputedRequestsConfigFields(incomingBody.requestsConfig);
    }
    if (!this.canViewRequestPresetRules(this.user)) {
      if (prev.requestsConfig?.positionPresets !== undefined || prev.requestsConfig?.sourceOfFundingPresets !== undefined) {
        const nextReqCfg: Record<string, any> =
          incomingBody.requestsConfig && typeof incomingBody.requestsConfig === 'object'
            ? { ...incomingBody.requestsConfig }
            : toPlainObject(prev.requestsConfig || {});
        stripComputedRequestsConfigFields(nextReqCfg);
        if (prev.requestsConfig?.positionPresets !== undefined) {
          nextReqCfg.positionPresets = toPlainObject(prev.requestsConfig.positionPresets);
        } else {
          delete nextReqCfg.positionPresets;
        }
        if (prev.requestsConfig?.sourceOfFundingPresets !== undefined) {
          nextReqCfg.sourceOfFundingPresets = toPlainObject(prev.requestsConfig.sourceOfFundingPresets);
        } else {
          delete nextReqCfg.sourceOfFundingPresets;
        }
        incomingBody.requestsConfig = nextReqCfg;
      } else if (incomingBody.requestsConfig && typeof incomingBody.requestsConfig === 'object') {
        delete incomingBody.requestsConfig.positionPresets;
        delete incomingBody.requestsConfig.sourceOfFundingPresets;
      }
    } else if (incomingBody.requestsConfig && typeof incomingBody.requestsConfig === 'object') {
      if (incomingBody.requestsConfig.positionPresets === undefined && prev.requestsConfig?.positionPresets !== undefined) {
        incomingBody.requestsConfig.positionPresets = toPlainObject(prev.requestsConfig.positionPresets);
      }
      if (
        incomingBody.requestsConfig.sourceOfFundingPresets === undefined &&
        prev.requestsConfig?.sourceOfFundingPresets !== undefined
      ) {
        incomingBody.requestsConfig.sourceOfFundingPresets = toPlainObject(prev.requestsConfig.sourceOfFundingPresets);
      }
    }

    return incomingBody;
  }

  private sanitizeConfigurationsForResponse(configs?: Configurations): Configurations {
    // Redact operational KSeF configuration from GET/PUT /configurations responses;
    // authorized admins/finance users read and update it exclusively via /ksef/status.
    const sanitized = toPlainObject<any>(configs || {});
    if (sanitized.financesConfig?.ksefConfig !== undefined) {
      delete sanitized.financesConfig.ksefConfig;
    }

    const rawPosPresets = sanitized.requestsConfig?.positionPresets;
    const rawFundPresets = sanitized.requestsConfig?.sourceOfFundingPresets;
    const guestExtraPosIds = this.user?.isGuest && this.user.guestPositionPresetId ? [this.user.guestPositionPresetId] : [];
    const guestExtraFundIds =
      this.user?.isGuest && this.user.guestDefaultSourceOfFundingPresetId
        ? [this.user.guestDefaultSourceOfFundingPresetId]
        : [];
    const availablePositionPresets = resolveFieldPresetEntries(rawPosPresets, this.user, guestExtraPosIds);
    const availableSourceOfFundingPresets = resolveFieldPresetEntries(
      rawFundPresets,
      this.user,
      guestExtraFundIds,
      rawPosPresets
    );

    if (!this.user || this.user.isGuest) {
      const publicFields = [
        'PK',
        'updatedAt',
        'appTitle',
        'appOrganisation',
        'homeWelcomeTitle',
        'homeWelcomeSubtitle',
        'homeNotice',
        'supportEmail',
        'appLogoURL',
        'appLogoURLDarkMode',
        'appLogoURLEmail',
        'organisationLogoURL',
        'exportOrganisationName',
        'exportOrganisationNip',
        'exportPdfFooterMode',
        'exportFooterOrganisationName',
        'timezone',
        'usersOriginDisplay',
        'forcedLanguage',
        'numberFormatMode',
        'dateFormat',
        'maxFileUploadSizeMB',
        'appLocked',
        'appLockedAt',
        'appLockMessage',
        'termsOfServiceURL',
        'privacyPolicyURL',
        'rulesWarningText',
        'rulesFileURL',
        'rulesResolutionNumber',
        'rulesRevisionDate',
        'delegationSettlementSheetURL',
        'delegationInstructionsURL',
        'guestAccessEnabled',
        'guestAccessAllowedRequestTypes',
        'guestAccessDefaultExpirationDays',
        'guestAccessInstructions',
        'guestAccessRequirePurpose'
      ];
      const publicSubset: Record<string, any> = {};
      for (const field of publicFields) {
        if (sanitized[field] !== undefined) {
          publicSubset[field] = sanitized[field];
        }
      }
      if (sanitized.requestsConfig && typeof sanitized.requestsConfig === 'object') {
        publicSubset.requestsConfig = {
          maxDocumentsPerRequest: sanitized.requestsConfig.maxDocumentsPerRequest,
          maxFinancialAmount: sanitized.requestsConfig.maxFinancialAmount,
          availablePositionPresets,
          availableSourceOfFundingPresets
        };
      }
      return publicSubset as Configurations;
    }

    if (sanitized.requestsConfig && typeof sanitized.requestsConfig === 'object') {
      sanitized.requestsConfig = {
        ...sanitized.requestsConfig,
        availablePositionPresets,
        availableSourceOfFundingPresets
      };
      if (this.canViewGuestInvitePresets(this.user)) {
        sanitized.requestsConfig.guestInvitePositionPresets = resolveActivePresetEntries(rawPosPresets);
        sanitized.requestsConfig.guestInviteSourceOfFundingPresets = resolveActivePresetEntries(rawFundPresets);
      } else {
        delete sanitized.requestsConfig.guestInvitePositionPresets;
        delete sanitized.requestsConfig.guestInviteSourceOfFundingPresets;
      }
      if (this.canViewAllPresetLabels(this.user)) {
        sanitized.requestsConfig.allPositionPresetLabels = resolveAllPresetEntries(rawPosPresets);
        sanitized.requestsConfig.allSourceOfFundingPresetLabels = resolveAllPresetEntries(rawFundPresets);
      } else {
        delete sanitized.requestsConfig.allPositionPresetLabels;
        delete sanitized.requestsConfig.allSourceOfFundingPresetLabels;
      }
      if (!this.canViewRequestPresetRules(this.user)) {
        delete sanitized.requestsConfig.positionPresets;
        delete sanitized.requestsConfig.sourceOfFundingPresets;
      }
    }

    // Always strip server-side guest token hashes from any API response
    if (Array.isArray(sanitized.guestInvitations)) {
      sanitized.guestInvitations = sanitized.guestInvitations.map((inv: any) => {
        if (!inv || typeof inv !== 'object') return inv;
        const { tokenHash: _omit, ...rest } = inv;
        return rest;
      });
    }

    if (!this.canViewGuestInvitations(this.user)) {
      delete sanitized.guestInvitations;
    }

    if (!this.canViewBankingDetails(this.user)) {
      if (sanitized.financesConfig?.bankAccounts !== undefined) {
        delete sanitized.financesConfig.bankAccounts;
      }
      delete sanitized.bankExportSettings;
    }

    if (!this.canViewRoleAndUserConfig(this.user)) {
      delete sanitized.administratorsIds;
      delete sanitized.managersIds;
      delete sanitized.auditorsIds;
      delete sanitized.blockedUserIds;
      delete sanitized.customRoles;
      delete sanitized.automaticRoleAssignments;
    }

    if (!this.canViewClosedYears(this.user) && sanitized.financesConfig?.closedYears !== undefined) {
      delete sanitized.financesConfig.closedYears;
    }

    return sanitized;
  }

  protected async getResources(): Promise<Configurations> {
    return this.sanitizeConfigurationsForResponse(this.configurations);
  }

  protected async putResources(): Promise<Configurations> {
    if (!this.user) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }

    const incomingBody = this.restoreRedactedFieldsForPut(this.body);
    this.checkConfigurationUpdatePermissions(incomingBody);

    const existingUpdatedAt = this.configurations?.updatedAt;
    const clientUpdatedAt = incomingBody?.updatedAt;

    // Optimistic Concurrency Control (OCC):
    // If the database already has an updatedAt, ensure client has provided matching updatedAt.
    if (existingUpdatedAt && (!clientUpdatedAt || clientUpdatedAt !== existingUpdatedAt)) {
      this.returnStatusCode = 409;
      throw new HandledError('CONFIGURATIONS_CONFLICT');
    }

    const newUpdatedAt = new Date().toISOString();
    const isLocking = Boolean(incomingBody?.appLocked && !this.configurations?.appLocked);
    let appLockedAt = this.configurations?.appLockedAt;
    if (isLocking || (incomingBody?.appLocked && !appLockedAt)) {
      appLockedAt = newUpdatedAt;
    }
    const newConfigurations = new Configurations({
      ...incomingBody,
      appLockedAt,
      PK: Configurations.PK,
      updatedAt: newUpdatedAt
    });

    await this.resolveConfigUserHandlesToUserIds(newConfigurations);

    const errors = newConfigurations.validate();
    if (errors.length) {
      this.returnStatusCode = 400;
      throw new HandledError(`Invalid fields: ${errors.join(', ')}`);
    }

    this.assertValidIncomingClosedYearS3Keys(newConfigurations, this.configurations);
    stripComputedRequestsConfigFields(newConfigurations.requestsConfig);

    if (DDB_TABLES.configurations) {
      const putParams: any = {
        TableName: DDB_TABLES.configurations,
        Item: toPlainObject(newConfigurations)
      };

      if (existingUpdatedAt) {
        putParams.ConditionExpression = '#u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': existingUpdatedAt };
      } else {
        putParams.ConditionExpression = 'attribute_not_exists(#u) OR #u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': clientUpdatedAt || '' };
      }

      try {
        await ddb.put(putParams);
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed')) {
          this.returnStatusCode = 409;
          throw new HandledError('CONFIGURATIONS_CONFLICT');
        }
        throw err;
      }

      // Clean up previous files from S3 if URLs were replaced
      const resolveRulesUrl = (cfg: any, lang: 'pl' | 'en'): string | undefined =>
        typeof cfg?.rulesFileURL === 'string' ? cfg.rulesFileURL : cfg?.rulesFileURL?.[lang];
      const oldRulesPl = resolveRulesUrl(this.configurations, 'pl');
      const oldRulesEn = resolveRulesUrl(this.configurations, 'en');
      const newRulesPl = resolveRulesUrl(newConfigurations, 'pl');
      const newRulesEn = resolveRulesUrl(newConfigurations, 'en');

      if (oldRulesPl && newRulesPl !== oldRulesPl && newRulesEn !== oldRulesPl) {
        await this.deleteOldS3File(oldRulesPl);
      }
      if (oldRulesEn && newRulesEn !== oldRulesEn && newRulesPl !== oldRulesEn) {
        await this.deleteOldS3File(oldRulesEn);
      }
      const singleFileUrlFields = [
        'delegationSettlementSheetURL',
        'delegationInstructionsURL',
        'termsOfServiceURL',
        'privacyPolicyURL',
        'appLogoURL',
        'appLogoURLDarkMode',
        'appLogoURLEmail',
        'organisationLogoURL'
      ] as const;
      for (const field of singleFileUrlFields) {
        const oldUrl = (this.configurations as any)?.[field];
        const newUrl = (newConfigurations as any)?.[field];
        if (oldUrl && newUrl !== oldUrl) {
          await this.deleteOldS3File(oldUrl);
        }
      }
      await cleanupRemovedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        prevRecord: this.configurations,
        nextRecord: newConfigurations,
        configurations: newConfigurations
      }).catch((err) => {
        console.warn('Failed to cleanup removed closed-year attachments from S3', err);
      });

      const prevPlain = toPlainObject(this.configurations);
      const nextPlain = toPlainObject(newConfigurations);
      const logsConfigChanged =
        JSON.stringify(prevPlain?.logsConfig) !== JSON.stringify(nextPlain?.logsConfig);
      if (logsConfigChanged) {
        invalidateLogsConfigCache();
      }
      const rolesChanged =
        this.serializeFieldForComparison(nextPlain, 'administratorsIds') !== this.serializeFieldForComparison(prevPlain, 'administratorsIds') ||
        this.serializeFieldForComparison(nextPlain, 'managersIds') !== this.serializeFieldForComparison(prevPlain, 'managersIds') ||
        this.serializeFieldForComparison(nextPlain, 'auditorsIds') !== this.serializeFieldForComparison(prevPlain, 'auditorsIds') ||
        this.serializeFieldForComparison(nextPlain, 'customRoles') !== this.serializeFieldForComparison(prevPlain, 'customRoles') ||
        this.serializeFieldForComparison(nextPlain, 'automaticRoleAssignments') !== this.serializeFieldForComparison(prevPlain, 'automaticRoleAssignments');
      const appLockChanged = Boolean(prevPlain?.appLocked) !== Boolean(nextPlain?.appLocked);
      const blockedChanged =
        this.serializeFieldForComparison(nextPlain, 'blockedUserIds') !== this.serializeFieldForComparison(prevPlain, 'blockedUserIds');
      const closedEntriesForLog = newConfigurations.financesConfig?.closedYears || {};
      const yearClosedChanged = Object.entries(closedEntriesForLog).some(([yrKey, rec]) => {
        const yrNum = Number(yrKey);
        return Boolean(rec?.isClosed) !== Boolean(this.configurations?.isYearClosed?.(yrNum));
      });
      const action = rolesChanged
        ? 'CONFIGURATIONS_ROLES_UPDATED'
        : appLockChanged
          ? 'CONFIGURATIONS_APP_LOCK_CHANGED'
          : blockedChanged
            ? 'CONFIGURATIONS_BLOCKED_USERS_CHANGED'
            : yearClosedChanged
              ? 'CONFIGURATIONS_YEAR_CLOSED_CHANGED'
              : logsConfigChanged
                ? 'LOGS_RETENTION_UPDATED'
                : 'CONFIGURATIONS_UPDATED';
      const level = rolesChanged || appLockChanged || blockedChanged || yearClosedChanged ? 'WARN' : 'INFO';
      await logEntityChange(ddb, {
        level,
        category: 'CONFIGURATIONS',
        action,
        summary: `Configurations updated (${action})`,
        actor: this.user,
        entityType: 'CONFIGURATION',
        entityId: Configurations.PK,
        entityLabel: 'Global Configurations',
        before: prevPlain,
        after: nextPlain,
        skipIfNoChanges: true,
        event: this.event,
        logsConfig: newConfigurations.logsConfig
      });

      const closedEntries = newConfigurations.financesConfig?.closedYears || {};
      const newlyClosedYears = Object.entries(closedEntries)
        .filter(([yrKey, rec]) => {
          const yrNum = Number(yrKey);
          return Boolean(rec?.isClosed) && Number.isFinite(yrNum) && !this.configurations?.isYearClosed?.(yrNum);
        })
        .map(([yrKey]) => Number(yrKey));

      if (newlyClosedYears.length > 0) {
        const flagClearedAt = new Date().toISOString();
        const tablesToClear = [DDB_TABLES.documents, DDB_TABLES.transactions].filter((t): t is string => Boolean(t));
        await Promise.all(
          newlyClosedYears.flatMap((yrNum) =>
            tablesToClear.map((tableName) =>
              clearFlagsForYear({
                ddb,
                tableName,
                year: yrNum,
                updatedAt: flagClearedAt
              }).catch((err) => {
                console.warn('Failed to clear flags on newly closed year', { year: yrNum, tableName, err });
                return 0;
              })
            )
          )
        );
      }
      const prevFinances = this.configurations?.financesConfig;
      const nextFinances = newConfigurations.financesConfig;
      const executionAffectingConfigChanged =
        prevFinances?.budgetExecutionCalculationMode !== nextFinances?.budgetExecutionCalculationMode ||
        prevFinances?.firstYear !== nextFinances?.firstYear ||
        JSON.stringify(prevFinances?.closedYears || {}) !== JSON.stringify(nextFinances?.closedYears || {});

      if (executionAffectingConfigChanged) {
        await invalidateBudgetExecutionCacheForAllYears(ddb, DDB_TABLES).catch((err) => {
          console.warn('Failed to invalidate budget execution cache after finances config update', err);
        });
      }
    }

    this.configurations = newConfigurations;
    return this.sanitizeConfigurationsForResponse(this.configurations);
  }

  /**
   * Resolves non-UUID nickname / preferredUsername handles in configuration user-ID lists
   * to immutable `userId` (OIDC `sub`) values when a unique existing non-guest user matches.
   * Never performs first-login TOFU binding for privileged roles or blocklists.
   */
  private async resolveConfigUserHandlesToUserIds(cfg: Configurations): Promise<void> {
    if (!DDB_TABLES.users) return;
    const allLists: string[][] = [
      cfg.administratorsIds || [],
      cfg.managersIds || [],
      cfg.auditorsIds || [],
      cfg.blockedUserIds || [],
      ...(cfg.customRoles || []).map(role => role.userIds || [])
    ];
    const hasNonUuidHandle = allLists.some(list => list.some(id => id && !isUuidHandle(id)));
    if (!hasNonUuidHandle) return;

    try {
      const rawUsers = await ddb.scan({
        TableName: DDB_TABLES.users,
        ProjectionExpression: 'userId, nickname, preferredUsername, isGuest'
      });
      if (!Array.isArray(rawUsers) || rawUsers.length === 0) return;

      cfg.administratorsIds = resolveViewerHandlesToUserIds(cfg.administratorsIds || [], rawUsers);
      cfg.managersIds = resolveViewerHandlesToUserIds(cfg.managersIds || [], rawUsers);
      cfg.auditorsIds = resolveViewerHandlesToUserIds(cfg.auditorsIds || [], rawUsers);
      cfg.blockedUserIds = resolveViewerHandlesToUserIds(cfg.blockedUserIds || [], rawUsers);
      if (Array.isArray(cfg.customRoles)) {
        cfg.customRoles = cfg.customRoles.map(role => ({
          ...role,
          userIds: resolveViewerHandlesToUserIds(role.userIds || [], rawUsers)
        }));
      }
    } catch (err) {
      this.logger?.warn?.('Failed to resolve configuration user handles to userIds, keeping provided values', err);
    }
  }

  private assertValidIncomingClosedYearS3Keys(
    nextConfigs: Configurations,
    prevConfigs?: Configurations
  ): void {
    const removedFrozenAuditKeys = findRemovedFrozenAuditArchiveKeys(prevConfigs, nextConfigs);
    if (removedFrozenAuditKeys.length > 0) {
      this.returnStatusCode = 403;
      throw new HandledError(
        'Forbidden: closed-year audit archive files are immutable while the year is closed'
      );
    }

    const closedYears = nextConfigs?.financesConfig?.closedYears;
    if (!closedYears || typeof closedYears !== 'object') return;
    const allowAnyManagedKey = Boolean(this.user?.isAdministrator || this.user?.isManager);
    const allowedPrefix = `documents/${STAGE}/`;

    for (const entry of Object.values(closedYears)) {
      if (!entry) continue;
      const attachments = [
        ...(entry.financialStatementAttachments || []),
        ...(entry.resolutionAttachments || []),
        ...(entry.auditArchiveAttachments || [])
      ];
      for (const att of attachments) {
        const rawKey = String(att?.s3Key || '').trim();
        if (!rawKey) continue;
        if (rawKey.includes('..') || rawKey.includes('\\')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden: invalid closed-year attachment s3Key');
        }
        const cleanKey = rawKey.replace(/^\/+/, '');
        if (closedYearsContainS3Key(prevConfigs, rawKey) || closedYearsContainS3Key(prevConfigs, cleanKey)) {
          continue;
        }
        if (!cleanKey.startsWith(allowedPrefix)) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden: invalid closed-year attachment s3Key prefix');
        }
        if (!allowAnyManagedKey && !isS3KeyUploadedByUser(cleanKey, STAGE, this.user?.userId || '')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden: closed-year attachment s3Key does not belong to caller');
        }
      }
    }
  }

  /**
   * PATCH /configurations
   * Handles SES templates management & sending guest invitation emails
   */
  protected async patchResources(): Promise<any> {
    if (!this.user) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }

    const action = this.body?.action;

    // Guest invitation management (creation, token rotation, email sending) requires GUESTS permission & non-auditor
    if (
      action === 'CREATE_GUEST_INVITATION' ||
      action === 'REGENERATE_GUEST_INVITATION_TOKEN' ||
      action === 'SEND_GUEST_INVITATION_EMAIL'
    ) {
      if (
        this.user.isGuest ||
        this.user.isAuditorOnly ||
        (!this.user.isAdministrator && !this.user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS))
      ) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient guest management permissions');
      }
      if (action === 'CREATE_GUEST_INVITATION') {
        return await this.createGuestInvitation(this.body);
      }
      if (action === 'REGENERATE_GUEST_INVITATION_TOKEN') {
        return await this.regenerateGuestInvitationToken(this.body);
      }
      return await this.sendGuestInvitationEmail(this.body);
    }

    // Viewing templates can be performed by administrators, auditors, or users with TEMPLATES permission
    if (action === 'GET_EMAIL_TEMPLATE') {
      if (
        !this.user.isAdministrator &&
        !this.user.isAuditor &&
        !this.user.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES)
      ) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient email template permissions');
      }
      return await this.getEmailTemplate(this.body.template);
    }

    // All template modifications and tests require TEMPLATES permission and cannot be performed by auditors
    if (
      this.user.isGuest ||
      this.user.isAuditorOnly ||
      (!this.user.isAdministrator && !this.user.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES))
    ) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: insufficient email template write permissions');
    }

    switch (action) {
      case 'SET_EMAIL_TEMPLATE':
        return await this.setEmailTemplate(this.body.template, this.body.subject, this.body.content);
      case 'RESET_EMAIL_TEMPLATE':
        return await this.resetEmailTemplate(this.body.template);
      case 'RESET_ALL_EMAIL_TEMPLATES':
        return await this.resetAllEmailTemplates();
      case 'TEST_EMAIL_TEMPLATE':
        return await this.testEmailTemplate(this.body.template);
      default:
        this.returnStatusCode = 400;
        throw new HandledError('Unsupported action');
    }
  }

  private async getEmailTemplate(emailTemplate: EmailTemplates): Promise<{ subject: string; content: string }> {
    const templateName = getSESTemplateName(emailTemplate);
    try {
      const template = await ses.getTemplate(`${templateName}-${STAGE}`);
      return { subject: template.Subject || '', content: template.Html || '' };
    } catch {
      // Read-only fallback: read stock .hbs from S3 without mutating SES (safe for Auditor & read-only viewers)
      return await readDefaultSesTemplateFromS3(s3, {
        templateName,
        bucket: S3_BUCKET_MEDIA,
        assetsFolder: S3_ASSETS_FOLDER
      });
    }
  }

  private async setEmailTemplate(emailTemplate: EmailTemplates, subject: string, content: string): Promise<void> {
    if (!subject || !subject.trim()) {
      this.returnStatusCode = 400;
      throw new HandledError('Missing subject');
    }
    if (!content || !content.trim()) {
      this.returnStatusCode = 400;
      throw new HandledError('Missing content');
    }

    const templateName = getSESTemplateName(emailTemplate);
    const fullTemplateName = `${templateName}-${STAGE}`;
    let previousTemplate: { Subject?: string; Html?: string } | null = null;
    try {
      previousTemplate = await ses.getTemplate(fullTemplateName);
    } catch (err: any) {
      const name = String(err?.name || err?.code || '');
      const msg = String(err?.message || '').toLowerCase();
      const isNotFound =
        name === 'NotFoundException' ||
        name === 'TemplateDoesNotExist' ||
        err?.$metadata?.httpStatusCode === 404 ||
        msg.includes('not found') ||
        msg.includes('does not exist');
      if (!isNotFound) throw err;
      previousTemplate = null;
    }

    await ses.setTemplate(fullTemplateName, subject, content, true);

    try {
      await ses.testTemplate(fullTemplateName, {
        user: 'Jan Kowalski',
        submitterName: 'Jan Kowalski',
        section: 'ESN Poland',
        title: 'Example Purpose',
        detail: '150.00 PLN',
        url: BASE_URL,
        portalUrl: BASE_URL,
        message: 'Example Message',
        requestId: '1/2026',
        status: 'SUBMITTED',
        hasPaymentConfirmation: true,
        hasCorrection: false,
        hasDelegationCorrection: false,
        originalDetail: '',
        correctionNote: '',
        advanceNumber: '01/2026',
        amount: '500.00 PLN',
        payoutDate: '2026-01-15',
        dueDate: '2026-02-15',
        returnTransferTitle: 'Zwrot zaliczki 01/2026',
        badgeText: 'Prośba o rozliczenie',
        headline: 'Rozlicz zaliczkę 01/2026',
        summary: '2 poz., 2 plik(ów)',
        code: '482915',
        expiresInMinutes: '15',
        targetEmail: 'jan.kowalski@example.com',
        previousEmail: 'jan.kowalski@esn.pl',
        newEmail: 'jan.private@example.com',
        adminActor: '',
        appTitle: this.configurations?.getAppTitle('pl') || 'ESN Poland Finances',
        appOrganisation: this.configurations?.getAppOrganisation('pl') || 'ESN Poland',
        appLogo: resolveEmailLogoUrl(this.configurations, APP_DOMAIN)
      });
    } catch (err: any) {
      this.logger.warn('Syntax test failed for template, rolling back', err, { template: fullTemplateName });
      if (previousTemplate?.Subject && previousTemplate?.Html) {
        await ses.setTemplate(fullTemplateName, previousTemplate.Subject, previousTemplate.Html, true).catch(() => {});
      } else {
        await ses.deleteTemplate(fullTemplateName).catch(() => {});
      }
      this.returnStatusCode = 400;
      throw new HandledError('Bad template syntax');
    }
  }

  private async testEmailTemplate(emailTemplate: EmailTemplates): Promise<void> {
    let userRecordForEmail: any = this.user;
    if (this.user?.userId && !this.user.isGuest && DDB_TABLES.users) {
      try {
        const fresh = await ddb.get({
          TableName: DDB_TABLES.users,
          Key: { userId: this.user.userId.toLowerCase() }
        });
        if (fresh) {
          userRecordForEmail = fresh;
        }
      } catch {
        // Fallback to JWT user record if lookup fails
      }
    }
    const toEmail = resolveUserNotificationEmail(userRecordForEmail, this.user?.email);
    if (!toEmail) throw new HandledError('User email not found');

    const templateName = getSESTemplateName(emailTemplate);
    const isEnglish = emailTemplate.endsWith('_EN');
    const lang = isEnglish ? 'en' : 'pl';
    const appTitle = this.configurations?.getAppTitle(lang) || 'ESN Poland Finances';
    const appOrganisation = this.configurations?.getAppOrganisation(lang) || 'ESN Poland';
    const appLogo = resolveEmailLogoUrl(this.configurations, APP_DOMAIN);
    const senderName = formatSenderName(appTitle);

    const isGuest = emailTemplate.startsWith('GUEST_INVITATION');
    const isReviewer = emailTemplate.startsWith('REQUEST_SUBMITTED_REVIEWER');
    const isVerification = emailTemplate.startsWith('NOTIFICATION_EMAIL_VERIFICATION');
    const isEmailChanged = emailTemplate.startsWith('NOTIFICATION_EMAIL_CHANGED');
    const isAdvanceSettlement = emailTemplate.startsWith('ADVANCE_SETTLEMENT_');
    const isAdvanceReviewer = emailTemplate.startsWith('ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER');
    const templateData = {
      user: this.user ? this.user.getDisplayName() : 'User',
      submitterName: isReviewer || isAdvanceReviewer ? 'Anna Nowak' : undefined,
      submitterEmail: isReviewer ? 'anna.nowak@esn.pl' : undefined,
      code: isVerification ? '482915' : undefined,
      expiresInMinutes: isVerification ? '15' : undefined,
      targetEmail: isVerification ? toEmail : undefined,
      previousEmail: isEmailChanged ? (this.user?.email || 'jan.kowalski@esn.pl') : undefined,
      newEmail: isEmailChanged ? toEmail : undefined,
      adminActor: isEmailChanged ? '' : undefined,
      advanceNumber: isAdvanceSettlement ? '04/2026' : undefined,
      amount: isAdvanceSettlement ? '800.00 PLN' : undefined,
      payoutDate: isAdvanceSettlement ? '2026-12-10' : undefined,
      dueDate: isAdvanceSettlement ? '2027-01-06' : undefined,
      returnTransferTitle: isAdvanceSettlement ? (isEnglish ? 'Advance return 04/2026' : 'Zwrot zaliczki 04/2026') : undefined,
      badgeText: isAdvanceSettlement ? (isEnglish ? 'Settlement requested' : 'Prośba o rozliczenie') : undefined,
      headline: isAdvanceSettlement ? (isEnglish ? 'Settle advance 04/2026' : 'Rozlicz zaliczkę 04/2026') : undefined,
      summary: isAdvanceReviewer ? (isEnglish ? '2 item(s), 3 file(s)' : '2 poz., 3 plik(ów)') : undefined,
      title: isGuest ? (isEnglish ? 'National Assembly 2026' : 'Zjazd Krajowy 2026') : (isEnglish ? 'Travel Reimbursement' : 'Zwrot kosztów podróży'),
      detail: isGuest ? '31.12.2026' : '250.00 PLN',
      section: isReviewer ? 'ESN SGH Warsaw' : undefined,
      url: isGuest
        ? `${BASE_URL}/auth?guestToken=sample-token`
        : isAdvanceReviewer
        ? `${BASE_URL}/t/finances?tab=ADVANCES&year=2026`
        : isAdvanceSettlement
        ? `${BASE_URL}/t/requests/settle-advance/sample-id`
        : isReviewer
        ? `${BASE_URL}/t/requests/review/2026/1`
        : `${BASE_URL}/t/requests/view/2026/1`,
      portalUrl: BASE_URL,
      message: isEnglish ? 'This is an example notification message or reviewer comment.' : 'To jest przykładowa treść wiadomości lub uwagi weryfikującego.',
      requestId: '1/2026',
      status: 'SUBMITTED',
      hasPaymentConfirmation: true,
      hasCorrection: false,
      hasDelegationCorrection: false,
      originalDetail: '',
      correctionNote: '',
      appTitle,
      appOrganisation,
      appLogo
    };

    try {
      await ses.testTemplate(`${templateName}-${STAGE}`, templateData);
    } catch (error) {
      this.logger.warn('Testing template syntax failed', error, { template: `${templateName}-${STAGE}` });
      throw new HandledError('Bad template syntax');
    }

    try {
      await ses.sendTemplatedEmail({
        toAddresses: [toEmail],
        template: `${templateName}-${STAGE}`,
        templateData
      }, {
        ...SES_CONFIG,
        sourceName: senderName
      });
      await logSesEmailSent({
        ddb,
        ses,
        stage: STAGE,
        toAddresses: [toEmail],
        templateName,
        templateData,
        actor: this.user,
        entityType: 'EMAIL_TEMPLATE',
        entityId: emailTemplate,
        entityLabel: templateName,
        action: 'SES_TEST_EMAIL_SENT',
        status: 'SENT',
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
    } catch (error: any) {
      this.logger.error('Sending test email failed', error, { template: `${templateName}-${STAGE}` });
      this.returnStatusCode = 500;
      throw new HandledError('Sending test email failed');
    }
  }

  private async resetEmailTemplate(emailTemplate: EmailTemplates): Promise<void> {
    const templateName = getSESTemplateName(emailTemplate);
    await ensureSesTemplateExists(ses, s3, {
      templateName,
      stage: STAGE,
      bucket: S3_BUCKET_MEDIA,
      assetsFolder: S3_ASSETS_FOLDER
    });
  }

  private async resetAllEmailTemplates(): Promise<{ count: number }> {
    const templates = Object.values(EmailTemplates);
    let count = 0;
    for (const template of templates) {
      await this.resetEmailTemplate(template);
      count++;
    }
    this.logger.info(`Successfully reset all ${count} email templates to stock defaults`);
    return { count };
  }

  private async createGuestInvitation(params: {
    invitation?: Partial<GuestInvitation>;
  }): Promise<{ invitation: GuestInvitation; guestToken: string; configurations: Configurations }> {
    const payload = params?.invitation || {};
    const guestName = String(payload.guestName || '').trim();
    const guestEmail = String(payload.guestEmail || '').trim().toLowerCase();
    const purpose = String(payload.purpose || '').trim();
    const rawExpiresAt = String(payload.expiresAt || '').trim();
    if (!guestName || !guestEmail || !rawExpiresAt) {
      this.returnStatusCode = 400;
      throw new HandledError('Missing required guest invitation fields');
    }
    if (!isValidGuestEmail(guestEmail)) {
      this.returnStatusCode = 400;
      throw new HandledError('Invalid guest email address');
    }
    const expiresAt = normalizeIsoUtcTimestamp(rawExpiresAt);
    if (!expiresAt) {
      this.returnStatusCode = 400;
      throw new HandledError('Invalid guest invitation expiration timestamp');
    }
    if (this.configurations?.guestAccessRequirePurpose && !purpose) {
      this.returnStatusCode = 400;
      throw new HandledError('Guest invitation purpose is required');
    }

    const { rawToken, tokenHash } = generateGuestToken();
    const now = new Date().toISOString();
    const newInvite: GuestInvitation = {
      id: randomUUID(),
      tokenHash,
      guestName,
      guestEmail,
      purpose,
      position: payload.position
        ? String(payload.position).trim().slice(0, FIELD_PRESET_LABEL_MAX_LENGTH)
        : undefined,
      positionPresetId: payload.positionPresetId ? String(payload.positionPresetId).trim().slice(0, 100) : undefined,
      allowedRequestTypes: Array.isArray(payload.allowedRequestTypes)
        ? (payload.allowedRequestTypes.map(String).filter(Boolean) as FinancialRequestType[])
        : [],
      defaultSourceOfFunding: payload.defaultSourceOfFunding
        ? String(payload.defaultSourceOfFunding).trim().slice(0, FIELD_PRESET_LABEL_MAX_LENGTH)
        : undefined,
      defaultSourceOfFundingPresetId: payload.defaultSourceOfFundingPresetId
        ? String(payload.defaultSourceOfFundingPresetId).trim().slice(0, 100)
        : undefined,
      maxAmount:
        payload.maxAmount !== undefined && Number(payload.maxAmount) > 0
          ? Number(payload.maxAmount)
          : undefined,
      instructions: payload.instructions
        ? {
            en: String(payload.instructions.en || '').trim(),
            pl: String(payload.instructions.pl || '').trim()
          }
        : undefined,
      createdAt: now,
      expiresAt,
      createdBy: this.user?.getDisplayName() || this.user?.userId || 'admin',
      status: 'ACTIVE',
      isMultiUse: Boolean(payload.isMultiUse)
    };

    const existingUpdatedAt = this.configurations?.updatedAt;
    const nextConfigs = new Configurations({
      ...toPlainObject(this.configurations),
      guestInvitations: [newInvite, ...(this.configurations?.guestInvitations || [])],
      updatedAt: now
    });

    if (DDB_TABLES.configurations) {
      const putParams: any = {
        TableName: DDB_TABLES.configurations,
        Item: toPlainObject(nextConfigs)
      };
      if (existingUpdatedAt) {
        putParams.ConditionExpression = '#u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': existingUpdatedAt };
      }
      try {
        await ddb.put(putParams);
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed')) {
          this.returnStatusCode = 409;
          throw new HandledError('CONFIGURATIONS_CONFLICT');
        }
        throw err;
      }
    }

    this.configurations = nextConfigs;
    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'CONFIGURATIONS',
      action: 'GUEST_INVITATION_CREATED',
      summary: `Guest invitation created (${newInvite.purpose || newInvite.id})`,
      actor: this.user,
      entityType: 'GUEST_INVITATION',
      entityId: newInvite.id,
      entityLabel: newInvite.purpose || newInvite.id,
      event: this.event,
      logsConfig: this.configurations.logsConfig,
      metadata: {
        isMultiUse: Boolean(newInvite.isMultiUse),
        expiresAt: newInvite.expiresAt
      }
    });
    const { tokenHash: _omit, ...publicInvite } = newInvite;
    return {
      invitation: publicInvite,
      guestToken: rawToken,
      configurations: this.sanitizeConfigurationsForResponse(this.configurations)
    };
  }

  private async regenerateGuestInvitationToken(params: {
    inviteId: string;
  }): Promise<{ invitation: GuestInvitation; guestToken: string; configurations: Configurations }> {
    const inviteId = String(params?.inviteId || '').trim();
    if (!inviteId) {
      this.returnStatusCode = 400;
      throw new HandledError('Missing inviteId');
    }
    const existingList = [...(this.configurations?.guestInvitations || [])];
    const idx = existingList.findIndex(i => i.id === inviteId);
    if (idx < 0) {
      this.returnStatusCode = 404;
      throw new HandledError('Guest invitation not found');
    }
    const current = existingList[idx];
    if (
      current.status === 'REVOKED' ||
      current.status === 'EXPIRED' ||
      (current.status === 'USED' && !current.isMultiUse)
    ) {
      this.returnStatusCode = 400;
      throw new HandledError('Cannot regenerate token for revoked, expired, or used invitation');
    }
    const now = new Date().toISOString();
    if (isGuestInvitationExpired(current)) {
      this.returnStatusCode = 400;
      throw new HandledError('Cannot regenerate token for expired invitation');
    }

    const { rawToken, tokenHash } = generateGuestToken();
    const updatedInvite: GuestInvitation = { ...current, tokenHash, tokenRotatedAt: now };
    existingList[idx] = updatedInvite;

    const existingUpdatedAt = this.configurations?.updatedAt;
    const nextConfigs = new Configurations({
      ...toPlainObject(this.configurations),
      guestInvitations: existingList,
      updatedAt: now
    });

    if (DDB_TABLES.configurations) {
      const putParams: any = {
        TableName: DDB_TABLES.configurations,
        Item: toPlainObject(nextConfigs)
      };
      if (existingUpdatedAt) {
        putParams.ConditionExpression = '#u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': existingUpdatedAt };
      }
      try {
        await ddb.put(putParams);
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed')) {
          this.returnStatusCode = 409;
          throw new HandledError('CONFIGURATIONS_CONFLICT');
        }
        throw err;
      }
    }

    if (DDB_TABLES.users) {
      const shortId = inviteId.replace(/-/g, '').slice(0, 10);
      const guestUserId = `guest_${shortId}`;
      try {
        await ddb.update({
          TableName: DDB_TABLES.users,
          Key: { userId: guestUserId },
          UpdateExpression: 'SET tokensValidAfter = :revokedAt',
          ConditionExpression: 'attribute_exists(userId)',
          ExpressionAttributeValues: { ':revokedAt': now }
        });
      } catch (err: any) {
        const isCondFail =
          err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed');
        if (!isCondFail) {
          throw err;
        }
      }
    }

    this.configurations = nextConfigs;
    await writeAuditLog(ddb, {
      level: 'WARN',
      category: 'CONFIGURATIONS',
      action: 'GUEST_INVITATION_TOKEN_ROTATED',
      summary: `Guest invitation token rotated (${current.purpose || inviteId})`,
      actor: this.user,
      entityType: 'GUEST_INVITATION',
      entityId: inviteId,
      entityLabel: current.purpose || inviteId,
      event: this.event,
      logsConfig: nextConfigs.logsConfig
    });
    const { tokenHash: _omit, ...publicInvite } = updatedInvite;
    return {
      invitation: publicInvite,
      guestToken: rawToken,
      configurations: this.sanitizeConfigurationsForResponse(this.configurations)
    };
  }

  private async sendGuestInvitationEmail(params: {
    inviteId: string;
    guestToken?: string;
    lang?: 'pl' | 'en';
    subject?: string;
    content?: string;
    message?: string;
  }): Promise<{ success: boolean; message?: string; guestToken?: string; configurations?: Configurations }> {
    const { inviteId, lang = 'pl', subject, content, message } = params;
    if (!inviteId) {
      this.returnStatusCode = 400;
      throw new HandledError('Missing inviteId');
    }

    const invite = (this.configurations?.guestInvitations || []).find(i => i.id === inviteId);
    if (!invite) {
      this.returnStatusCode = 404;
      throw new HandledError('Guest invitation not found');
    }
    if (!invite.guestEmail) {
      this.returnStatusCode = 400;
      throw new HandledError('Guest invitation has no email');
    }

    const nowMs = Date.now();
    const isInviteActive =
      invite.status === 'ACTIVE' || (invite.status === 'USED' && Boolean(invite.isMultiUse));
    if (!isInviteActive || isGuestInvitationExpired(invite, nowMs)) {
      this.returnStatusCode = 400;
      throw new HandledError('Cannot send email for inactive or expired guest invitation');
    }

    const GUEST_EMAIL_COOLDOWN_MS = 30_000;
    if (invite.lastEmailSentAt) {
      const lastSentMs = new Date(invite.lastEmailSentAt).getTime();
      if (!Number.isNaN(lastSentMs) && nowMs - lastSentMs < GUEST_EMAIL_COOLDOWN_MS) {
        this.returnStatusCode = 429;
        throw new HandledError('GUEST_EMAIL_COOLDOWN');
      }
    }

    if (await isEmailInBlockList(invite.guestEmail)) {
      throw new HandledError('Recipient email is blocked due to previous bounces');
    }

    let rawGuestToken = String(params.guestToken || '').trim();
    let rotatedConfigs: Configurations | undefined;
    if (!rawGuestToken || !verifyGuestTokenHash(rawGuestToken, invite.tokenHash)) {
      // Rotate token on resend when caller no longer holds the one-time raw token
      const rotated = await this.regenerateGuestInvitationToken({ inviteId });
      rawGuestToken = rotated.guestToken;
      rotatedConfigs = rotated.configurations;
    }

    const sentAtIso = new Date().toISOString();
    const updatedInvitesList = (this.configurations?.guestInvitations || []).map(i =>
      i.id === inviteId ? { ...i, lastEmailSentAt: sentAtIso } : i
    );
    const expectedUpdatedAt = this.configurations?.updatedAt;
    const nextConfigsWithSentAt = new Configurations({
      ...toPlainObject(this.configurations),
      guestInvitations: updatedInvitesList,
      updatedAt: sentAtIso
    });
    if (DDB_TABLES.configurations) {
      const putParams: any = {
        TableName: DDB_TABLES.configurations,
        Item: toPlainObject(nextConfigsWithSentAt)
      };
      if (expectedUpdatedAt) {
        putParams.ConditionExpression = '#u = :expectedUpdatedAt';
        putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
        putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': expectedUpdatedAt };
      }
      try {
        await ddb.put(putParams);
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed')) {
          this.returnStatusCode = 409;
          throw new HandledError('CONFIGURATIONS_CONFLICT');
        }
        throw err;
      }
    }
    this.configurations = nextConfigsWithSentAt;
    if (rotatedConfigs) {
      rotatedConfigs = this.sanitizeConfigurationsForResponse(this.configurations);
    }

    let effectiveLang: 'pl' | 'en' = lang;
    if (this.configurations?.forcedLanguage && this.configurations.forcedLanguage !== 'ALL') {
      effectiveLang = this.configurations.forcedLanguage === 'pl' ? 'pl' : 'en';
    }

    const guestLink = `${BASE_URL}/auth?guestToken=${encodeURIComponent(rawGuestToken)}`;
    const expiryDate = invite.expiresAt ? new Date(invite.expiresAt).toLocaleDateString(effectiveLang === 'pl' ? 'pl-PL' : 'en-US') : '';
    const senderName = formatSenderName(this.configurations?.getAppTitle(effectiveLang) || 'ESN Poland');
    const sesParams = {
      ...SES_CONFIG,
      sourceName: senderName
    };

    const customBodyRaw = content !== undefined && content !== null ? String(content) : (message !== undefined && message !== null ? String(message) : '');
    const customSubjectRaw = subject !== undefined && subject !== null ? String(subject) : '';
    const hasCustomEmail = Boolean(customSubjectRaw.trim() || customBodyRaw.trim());

    if (hasCustomEmail) {
      const appTitle = this.configurations?.getAppTitle(effectiveLang) || 'ESN Poland Finances';
      const defaultSubject =
        effectiveLang === 'en' ? `Guest Invitation - ${appTitle}` : `Zaproszenie dla gościa - ${appTitle}`;
      const safeSubject = (customSubjectRaw.trim() || defaultSubject)
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 200);

      let plainText = customBodyRaw
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#(?:39|x27);/gi, "'")
        .replace(/&amp;/gi, '&')
        .trim();

      const guestUrlRegex = /https?:\/\/[^\s<"]+\/auth\?guestToken=[^\s<"']+/gi;
      if (guestUrlRegex.test(plainText)) {
        plainText = plainText.replace(guestUrlRegex, guestLink);
      } else {
        plainText = plainText ? `${plainText}\n\n${guestLink}` : guestLink;
      }

      const escapeHtml = (str: string): string =>
        str
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');

      const safeBodyHtml = escapeHtml(plainText).replace(/\r?\n/g, '<br />');
      const safeHtml = `<div style="font-family: sans-serif; line-height: 1.5;">${safeBodyHtml}</div>`;

      await ses.sendEmail({
        toAddresses: [invite.guestEmail],
        subject: safeSubject,
        html: safeHtml
      }, sesParams);
      await logSesEmailSent({
        ddb,
        stage: STAGE,
        toAddresses: [invite.guestEmail],
        subject: safeSubject,
        html: safeHtml,
        actor: this.user,
        entityType: 'GUEST_INVITATION',
        entityId: invite.id,
        entityLabel: invite.guestName,
        action: 'SES_GUEST_INVITATION_SENT',
        status: 'SENT',
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
    } else {
      // Send templated email
      const templateEnum = effectiveLang === 'en' ? EmailTemplates.GUEST_INVITATION_EN : EmailTemplates.GUEST_INVITATION_PL;
      const templateName = getSESTemplateName(templateEnum);
      const appTitle = this.configurations?.getAppTitle(effectiveLang) || 'ESN Poland Finances';
      const appOrganisation = this.configurations?.getAppOrganisation(effectiveLang) || 'ESN Poland';
      const appLogo = resolveEmailLogoUrl(this.configurations, APP_DOMAIN);

      const templateData = {
        user: invite.guestName,
        title: invite.purpose || appTitle,
        detail: expiryDate,
        url: guestLink,
        portalUrl: BASE_URL,
        message: invite.instructions?.[effectiveLang] || '',
        appTitle,
        appOrganisation,
        appLogo
      };

      try {
        await ses.sendTemplatedEmail({
          toAddresses: [invite.guestEmail],
          template: `${templateName}-${STAGE}`,
          templateData
        }, sesParams);
      } catch (err: any) {
        if (String(err).includes('does not exist') || err?.name === 'NotFoundException') {
          await this.resetEmailTemplate(templateEnum);
          await ses.sendTemplatedEmail({
            toAddresses: [invite.guestEmail],
            template: `${templateName}-${STAGE}`,
            templateData
          }, sesParams);
        } else {
          throw err;
        }
      }
      await logSesEmailSent({
        ddb,
        ses,
        stage: STAGE,
        toAddresses: [invite.guestEmail],
        templateName,
        templateData,
        actor: this.user,
        entityType: 'GUEST_INVITATION',
        entityId: invite.id,
        entityLabel: invite.guestName,
        action: 'SES_GUEST_INVITATION_SENT',
        status: 'SENT',
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
    }

    return {
      success: true,
      ...(rotatedConfigs ? { guestToken: rawGuestToken, configurations: rotatedConfigs } : {})
    };
  }

  private async deleteOldS3File(fileUrl?: string): Promise<void> {
    if (!fileUrl) return;
    try {
      const url = new URL(fileUrl);
      const mediaDomain = process.env.MEDIA_DOMAIN || 'media.finances.esn-poland.link';
      if (url.hostname === mediaDomain) {
        const key = url.pathname.replace(/^\/+/, '');
        if (
          key &&
          !key.includes('..') &&
          !key.includes('\\') &&
          (key.startsWith(`public-documents/${STAGE}/`) ||
            key.startsWith(`images/${STAGE}/`))
        ) {
          await s3.deleteObject({ bucket: S3_BUCKET_MEDIA, key });
        }
      }
    } catch {
      // Ignore URL parsing or S3 errors to prevent blocking configuration updates
    }
  }

  private canonicalJson(value: any): string {
    const sortRec = (val: any): any => {
      if (val === null || val === undefined) return val;
      if (Array.isArray(val)) return val.map(sortRec);
      if (typeof val === 'object') {
        const sorted: Record<string, any> = {};
        for (const k of Object.keys(val).sort()) {
          if (val[k] !== undefined) {
            sorted[k] = sortRec(val[k]);
          }
        }
        return sorted;
      }
      return val;
    };
    return JSON.stringify(sortRec(value));
  }

  private serializeFieldForComparison(source: any, field: string): string {
    const value = source?.[field];
    if (field === 'financesConfig' && value && typeof value === 'object') {
      const copy = { ...value };
      delete copy.ksefConfig;
      return this.canonicalJson(copy);
    }
    return this.canonicalJson(value);
  }

  private checkConfigurationUpdatePermissions(candidateBody: any = this.body): void {
    if (!this.user) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }
    if (this.user.isAdministrator) return;

    if (this.user.isGuest || this.user.isAuditorOnly) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: insufficient permissions to update configurations');
    }

    const hasAnyConfigWritePermission =
      Object.values(AppPermission.CONFIGURATIONS).some(perm => this.user!.hasPermission(perm)) ||
      this.user.hasPermission(AppPermission.RULES.TEXT) ||
      this.user.hasPermission(AppPermission.RULES.UPDATE) ||
      this.user.hasPermission(AppPermission.HOME.TEXT) ||
      this.user.hasPermission(AppPermission.HOME.NOTICE);

    if (!hasAnyConfigWritePermission) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: insufficient permissions to update configurations');
    }

    const changedFields = [
      'appTitle',
      'appOrganisation',
      'homeWelcomeTitle',
      'homeWelcomeSubtitle',
      'homeNotice',
      'supportEmail',
      'appLogoURL',
      'appLogoURLDarkMode',
      'appLogoURLEmail',
      'timezone',
      'usersOriginDisplay',
      'forcedLanguage',
      'numberFormatMode',
      'dateFormat',
      'maxFileUploadSizeMB',
      'oauthRoleOptions',
      'blockedUserIds',
      'configurationPageSectionsOrder',
      'financesPageSectionsOrder',
      'requestsConfig',
      'financesConfig',
      'sectionPortalConfig',
      'budgetPortalConfig',
      'administratorsIds',
      'managersIds',
      'auditorsIds',
      'customRoles',
      'automaticRoleAssignments',
      'rulesWarningText',
      'rulesFileURL',
      'rulesResolutionNumber',
      'rulesRevisionDate',
      'delegationSettlementSheetURL',
      'delegationInstructionsURL',
      'oauthRolesSpreadsheetURL',
      'guestAccessEnabled',
      'guestAccessAllowedRequestTypes',
      'guestAccessDefaultExpirationDays',
      'guestAccessInstructions',
      'guestAccessRequirePurpose',
      'guestInvitations',
      'appLocked',
      'appLockedAt',
      'appLockMessage',
      'threadRequestEmails',
      'threadRequestEmailsSubject',
      'termsOfServiceURL',
      'privacyPolicyURL',
      'csvExportSettings',
      'bankExportSettings',
      'exportOrganisationName',
      'exportOrganisationNip',
      'exportPdfFooterMode',
      'exportFooterOrganisationName',
      'logsConfig'
    ].filter(
      field =>
        this.serializeFieldForComparison(candidateBody, field) !==
        this.serializeFieldForComparison(this.configurations, field)
    );

    if (!changedFields.length) return;

    const hasFullConfigurationsRights =
      this.user.isAdministrator ||
      DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER.every(section => {
        if (section === 'OPTIONS') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS);
        if (section === 'USERS') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.USERS);
        if (section === 'ROLES') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.ROLES);
        if (section === 'RESOURCES') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES);
        if (section === 'GUESTS') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.GUESTS);
        if (section === 'TEMPLATES') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES);
        if (section === 'EXPORTS') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS);
        if (section === 'REQUESTS') return this.user!.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS);
        if (section === 'FINANCES' || section === 'SECTION_PORTAL' || section === 'BUDGET_PORTAL') {
          return this.user!.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
        }
        if (section === 'LOGS') {
          return this.user!.hasPermission(AppPermission.CONFIGURATIONS.LOGS);
        }
        return false;
      });

    // Tab ordering is restricted to administrators or users with full configuration rights
    if (changedFields.includes('configurationPageSectionsOrder') && !hasFullConfigurationsRights) {
      this.returnStatusCode = 403;
      throw new HandledError('Unauthorized: only users with full configuration rights can reorder configuration tabs');
    }

    // Privilege-escalation / retention policy guard: only administrators can modify logsConfig
    if (changedFields.includes('logsConfig') && !this.user.isAdministrator) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: only administrators can modify log retention settings');
    }
    if (changedFields.includes('logsConfig') && candidateBody?.logsConfig !== undefined) {
      candidateBody.logsConfig = normalizeLogsConfig(candidateBody.logsConfig);
    }

    // Privilege-escalation guard: non-administrators cannot edit administratorsIds, managersIds,
    // ADMINISTRATOR/MANAGER auto-assignments, or grant permissions outside their own / configurations.*
    if (changedFields.includes('administratorsIds') || changedFields.includes('managersIds')) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: only administrators can modify administratorsIds or managersIds');
    }
    if (changedFields.includes('automaticRoleAssignments')) {
      const prevAuto = this.configurations?.automaticRoleAssignments || [];
      const nextAuto = Array.isArray(candidateBody?.automaticRoleAssignments)
        ? candidateBody.automaticRoleAssignments
        : [];
      const prevAdminAuto = prevAuto.filter(a => a?.roleId === 'ADMINISTRATOR');
      const nextAdminAuto = nextAuto.filter((a: any) => a?.roleId === 'ADMINISTRATOR');
      if (this.canonicalJson(prevAdminAuto) !== this.canonicalJson(nextAdminAuto)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: only administrators can modify ADMINISTRATOR automatic assignments');
      }
      const prevManagerAuto = prevAuto.filter(a => a?.roleId === 'MANAGER');
      const nextManagerAuto = nextAuto.filter((a: any) => a?.roleId === 'MANAGER');
      if (this.canonicalJson(prevManagerAuto) !== this.canonicalJson(nextManagerAuto)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: only administrators can modify MANAGER automatic assignments');
      }
      const prevOtherAuto = prevAuto.filter(a => a?.roleId !== 'ADMINISTRATOR' && a?.roleId !== 'MANAGER');
      const nextOtherAuto = nextAuto.filter((a: any) => a?.roleId !== 'ADMINISTRATOR' && a?.roleId !== 'MANAGER');
      if (this.canonicalJson(prevOtherAuto) !== this.canonicalJson(nextOtherAuto)) {
        const prevSerializedSet = new Set(prevOtherAuto.map(a => this.canonicalJson(a)));
        for (const entry of nextOtherAuto) {
          if (!prevSerializedSet.has(this.canonicalJson(entry)) && entry?.roleId !== 'AUDITOR') {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden: non-administrators can only modify AUDITOR automatic assignments');
          }
        }
      }
    }

    const isConfigurationsPermission = (perm: string): boolean =>
      perm === AppPermission.CONFIGURATIONS.PARENT ||
      perm.startsWith(`${AppPermission.CONFIGURATIONS.PARENT}.`);

    if (changedFields.includes('customRoles')) {
      const normalizeRole = (role: any) => ({
        id: String(role?.id || ''),
        name: String(role?.name || ''),
        userIds: Array.isArray(role?.userIds) ? role.userIds.map((u: any) => String(u || '')) : [],
        permissions: Array.isArray(role?.permissions) ? role.permissions.map((p: any) => String(p || '')) : [],
        extendedRolePatterns: Array.isArray(role?.extendedRolePatterns)
          ? role.extendedRolePatterns.map((p: any) => String(p || ''))
          : []
      });
      const prevRolesById = new Map<string, string>();
      for (const prevRole of this.configurations?.customRoles || []) {
        if (prevRole?.id) {
          prevRolesById.set(prevRole.id, this.canonicalJson(normalizeRole(prevRole)));
        }
      }
      for (const role of Array.isArray(candidateBody?.customRoles) ? candidateBody.customRoles : []) {
        const prevSerialized = role?.id ? prevRolesById.get(role.id) : undefined;
        const nextSerialized = this.canonicalJson(normalizeRole(role));
        const isNewOrModified = prevSerialized === undefined || prevSerialized !== nextSerialized;
        if (isNewOrModified) {
          const perms: string[] = Array.isArray(role?.permissions) ? role.permissions.map(String) : [];
          for (const perm of perms) {
            if (isConfigurationsPermission(perm) || !this.user.hasPermission(perm)) {
              this.returnStatusCode = 403;
              throw new HandledError(
                'Forbidden: cannot grant permissions exceeding your own or configurations permissions'
              );
            }
          }
        }
      }
    }

    const optionFields = [
      'appTitle',
      'appOrganisation',
      'homeWelcomeTitle',
      'homeWelcomeSubtitle',
      'homeNotice',
      'supportEmail',
      'appLogoURL',
      'appLogoURLDarkMode',
      'appLogoURLEmail',
      'timezone',
      'usersOriginDisplay',
      'forcedLanguage',
      'numberFormatMode',
      'dateFormat',
      'oauthRoleOptions',
      'appLocked',
      'appLockedAt',
      'appLockMessage'
    ];

    const templateFields = [
      'threadRequestEmails',
      'threadRequestEmailsSubject'
    ];

    const exportFields = [
      'csvExportSettings',
      'bankExportSettings',
      'organisationLogoURL',
      'exportOrganisationName',
      'exportOrganisationNip',
      'exportPdfFooterMode',
      'exportFooterOrganisationName'
    ];

    const requestsFields = [
      'requestsConfig',
      'maxFileUploadSizeMB'
    ];

    const financesFields = [
      'financesConfig',
      'financesPageSectionsOrder',
      'sectionPortalConfig',
      'budgetPortalConfig'
    ];

    const resourceFields = [
      'delegationSettlementSheetURL',
      'delegationInstructionsURL',
      'oauthRolesSpreadsheetURL',
      'termsOfServiceURL',
      'privacyPolicyURL'
    ];

    const roleFields = [
      'auditorsIds',
      'customRoles',
      'automaticRoleAssignments'
    ];

    const userFields = [
      'blockedUserIds'
    ];

    const guestFields = [
      'guestAccessEnabled',
      'guestAccessAllowedRequestTypes',
      'guestAccessDefaultExpirationDays',
      'guestAccessInstructions',
      'guestAccessRequirePurpose',
      'guestInvitations'
    ];

    const homeTextFields = ['homeWelcomeTitle', 'homeWelcomeSubtitle'];
    const homeNoticeFields = ['homeNotice'];
    const rulesTextFields = ['rulesWarningText'];
    const rulesDocumentFields = ['rulesFileURL', 'rulesResolutionNumber', 'rulesRevisionDate'];

    const allowedFields = [
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) ? optionFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES) ? templateFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS) ? exportFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS) ? requestsFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ? financesFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES) ? resourceFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ? roleFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.USERS) ? userFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS) ? guestFields : []),
      ...(this.user.isAdministrator ? ['logsConfig'] : []),
      ...(hasFullConfigurationsRights ? ['configurationPageSectionsOrder'] : []),
      ...(this.user.hasPermission(AppPermission.RULES.TEXT) ? rulesTextFields : []),
      ...(this.user.hasPermission(AppPermission.RULES.UPDATE) ? rulesDocumentFields : []),
      ...(this.user.hasPermission(AppPermission.HOME.TEXT) ? homeTextFields : []),
      ...(this.user.hasPermission(AppPermission.HOME.NOTICE) ? homeNoticeFields : [])
    ];

    if (changedFields.some(field => !allowedFields.includes(field))) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: insufficient permissions for updated fields');
    }
  }
}
