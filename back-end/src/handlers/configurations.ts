import { randomUUID } from 'crypto';
import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import {
  AppPermission,
  Configurations,
  DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER,
  EmailTemplates,
  FinancialRequestType,
  formatSenderName,
  GuestInvitation
} from '../models/configurations.model';
import { resolveUserNotificationEmail, User } from '../models/user.model';
import { verifyAppJwt } from '../services/jwtAuth';
import { cleanupRemovedAttachmentsFromS3 } from '../services/attachmentCleanup';
import {
  hasAnyFinancesReadPermission,
  isUserBlocked,
  isUserLockedOut
} from '../services/controllerAuth';
import { generateGuestToken, verifyGuestTokenHash } from '../services/guestToken';
import { invalidateBudgetExecutionCacheForAllYears } from '../services/budgetExecutionCache';
import { toPlainObject } from '../utils/ddbHelpers';
import { clearFlagsForYear } from '../utils/flagUpdate';
import {
  ensureSesTemplateExists,
  getSESTemplateName,
  readDefaultSesTemplateFromS3,
  resolveEmailLogoUrl
} from '../services/sesTemplates';
import { isEmailInBlockList } from './sesNotifications';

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
      if (verified) {
        const candidateUser = verified.user;
        User.applyConfigurationPermissions(candidateUser, this.configurations);
        const isBlocked = isUserBlocked(candidateUser, this.configurations);
        const isLockedOut = isUserLockedOut(candidateUser, this.configurations, verified.iat);
        if (!isBlocked && !isLockedOut) {
          this.user = candidateUser;
        }
      }
    } else {
      User.applyConfigurationPermissions(this.user, this.configurations);
    }
  }

  private sanitizeConfigurationsForResponse(configs?: Configurations): Configurations {
    // Redact operational KSeF configuration from GET/PUT /configurations responses;
    // authorized admins/finance users read and update it exclusively via /ksef/status.
    const sanitized = toPlainObject<any>(configs || {});
    if (sanitized.financesConfig?.ksefConfig !== undefined) {
      delete sanitized.financesConfig.ksefConfig;
    }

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
        'guestAccessRequirePurpose',
        'requestsConfig'
      ];
      const publicSubset: Record<string, any> = {};
      for (const field of publicFields) {
        if (sanitized[field] !== undefined) {
          publicSubset[field] = sanitized[field];
        }
      }
      return publicSubset as Configurations;
    }

    // Always strip server-side guest token hashes from any API response
    if (Array.isArray(sanitized.guestInvitations)) {
      sanitized.guestInvitations = sanitized.guestInvitations.map((inv: any) => {
        if (!inv || typeof inv !== 'object') return inv;
        const { tokenHash: _omit, ...rest } = inv;
        return rest;
      });
    }

    const canViewGuestInvitations =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS);

    if (!canViewGuestInvitations) {
      delete sanitized.guestInvitations;
    }

    const canViewBankingDetails =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);

    if (!canViewBankingDetails) {
      if (sanitized.financesConfig?.bankAccounts !== undefined) {
        delete sanitized.financesConfig.bankAccounts;
      }
      delete sanitized.bankExportSettings;
    }

    const canViewRoleAndUserConfig =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.USERS);

    if (!canViewRoleAndUserConfig) {
      delete sanitized.administratorsIds;
      delete sanitized.managersIds;
      delete sanitized.auditorsIds;
      delete sanitized.blockedUserIds;
      delete sanitized.customRoles;
      delete sanitized.automaticRoleAssignments;
    }

    const canViewClosedYears =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      hasAnyFinancesReadPermission(this.user) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);

    if (!canViewClosedYears && sanitized.financesConfig?.closedYears !== undefined) {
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

    this.checkConfigurationUpdatePermissions();

    const existingUpdatedAt = this.configurations?.updatedAt;
    const clientUpdatedAt = this.body?.updatedAt;

    // Optimistic Concurrency Control (OCC):
    // If the database already has an updatedAt, ensure client has provided matching updatedAt.
    if (existingUpdatedAt && (!clientUpdatedAt || clientUpdatedAt !== existingUpdatedAt)) {
      this.returnStatusCode = 409;
      throw new HandledError('CONFIGURATIONS_CONFLICT');
    }

    const incomingBody: any = { ...(this.body || {}) };
    // Never allow PUT /configurations to overwrite or inject server-managed guest token hashes;
    // preserve existing tokenHash per invitation ID (new invitations must use PATCH CREATE_GUEST_INVITATION).
    if (Array.isArray(incomingBody.guestInvitations)) {
      const existingHashById = new Map<string, string>();
      for (const inv of this.configurations?.guestInvitations || []) {
        if (inv?.id && inv?.tokenHash) {
          existingHashById.set(inv.id, inv.tokenHash);
        }
      }
      incomingBody.guestInvitations = incomingBody.guestInvitations.map((inv: any) => {
        if (!inv || typeof inv !== 'object') return inv;
        const existingHash = existingHashById.get(inv.id);
        const { tokenHash: _ignored, ...rest } = inv;
        return existingHash ? { ...rest, tokenHash: existingHash } : rest;
      });
    }
    // Never allow PUT /configurations to overwrite or reset KSeF configuration;
    // KSeF settings are redacted from GET /configurations and managed exclusively via PUT /ksef/status.
    if (this.configurations?.financesConfig?.ksefConfig) {
      incomingBody.financesConfig = {
        ...(incomingBody.financesConfig || {}),
        ksefConfig: this.configurations.financesConfig.ksefConfig
      };
    } else if (incomingBody.financesConfig?.ksefConfig !== undefined) {
      const cleanedIncomingFinances = { ...incomingBody.financesConfig };
      delete cleanedIncomingFinances.ksefConfig;
      incomingBody.financesConfig = cleanedIncomingFinances;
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

    const errors = newConfigurations.validate();
    if (errors.length) {
      this.returnStatusCode = 400;
      throw new HandledError(`Invalid fields: ${errors.join(', ')}`);
    }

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
        throw new HandledError('Forbidden');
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
        throw new HandledError('Forbidden');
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
      throw new HandledError('Forbidden');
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
        title: 'Example Purpose',
        detail: '150.00 PLN',
        url: BASE_URL,
        portalUrl: BASE_URL,
        message: 'Example Message',
        requestId: '1/2026',
        status: 'SUBMITTED',
        hasPaymentConfirmation: true,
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
    const templateData = {
      user: this.user ? this.user.getDisplayName() : 'User',
      submitterName: isReviewer ? 'Anna Nowak' : undefined,
      submitterEmail: isReviewer ? 'anna.nowak@esn.pl' : undefined,
      code: isVerification ? '482915' : undefined,
      expiresInMinutes: isVerification ? '15' : undefined,
      targetEmail: isVerification ? toEmail : undefined,
      previousEmail: isEmailChanged ? (this.user?.email || 'jan.kowalski@esn.pl') : undefined,
      newEmail: isEmailChanged ? toEmail : undefined,
      adminActor: isEmailChanged ? '' : undefined,
      title: isGuest ? (isEnglish ? 'National Assembly 2026' : 'Zjazd Krajowy 2026') : (isEnglish ? 'Travel Reimbursement' : 'Zwrot kosztów podróży'),
      detail: isGuest ? '31.12.2026' : '250.00 PLN',
      section: isReviewer ? 'ESN SGH Warsaw' : undefined,
      url: isGuest
        ? `${BASE_URL}/auth?guestToken=sample-token`
        : isReviewer
        ? `${BASE_URL}/t/requests/review/2026/1`
        : `${BASE_URL}/t/requests/view/2026/1`,
      portalUrl: BASE_URL,
      message: isEnglish ? 'This is an example notification message or reviewer comment.' : 'To jest przykładowa treść wiadomości lub uwagi weryfikującego.',
      requestId: '1/2026',
      status: 'SUBMITTED',
      hasPaymentConfirmation: true,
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
    } catch (error: any) {
      this.logger.error('Sending test email failed', error, { template: `${templateName}-${STAGE}` });
      throw new HandledError(`Sending failed: ${error?.message || 'SES error'}`);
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
    const expiresAt = String(payload.expiresAt || '').trim();
    if (!guestName || !guestEmail || !expiresAt) {
      this.returnStatusCode = 400;
      throw new HandledError('Missing required guest invitation fields');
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
      position: payload.position ? String(payload.position).trim() : undefined,
      allowedRequestTypes: Array.isArray(payload.allowedRequestTypes)
        ? (payload.allowedRequestTypes.map(String).filter(Boolean) as FinancialRequestType[])
        : [],
      defaultSourceOfFunding: payload.defaultSourceOfFunding
        ? String(payload.defaultSourceOfFunding).trim()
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
    if (current.status === 'REVOKED' || current.status === 'EXPIRED') {
      this.returnStatusCode = 400;
      throw new HandledError('Cannot regenerate token for revoked or expired invitation');
    }

    const { rawToken, tokenHash } = generateGuestToken();
    const now = new Date().toISOString();
    const updatedInvite: GuestInvitation = { ...current, tokenHash };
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

    this.configurations = nextConfigs;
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
  }): Promise<{ success: boolean; message?: string; guestToken?: string; configurations?: Configurations }> {
    const { inviteId, lang = 'pl', subject, content } = params;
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

    if (subject && content) {
      // Send customized email (rendered HTML or direct text)
      await ses.sendEmail({
        toAddresses: [invite.guestEmail],
        subject,
        html: content
      }, sesParams);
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
        if (key && (key.startsWith('documents/') || key.startsWith('public-documents/') || key.startsWith('images/'))) {
          await s3.deleteObject({ bucket: S3_BUCKET_MEDIA, key });
        }
      }
    } catch {
      // Ignore URL parsing or S3 errors to prevent blocking configuration updates
    }
  }

  private serializeFieldForComparison(source: any, field: string): string {
    const value = source?.[field];
    if (field === 'financesConfig' && value && typeof value === 'object') {
      const copy = { ...value };
      delete copy.ksefConfig;
      return JSON.stringify(copy);
    }
    return JSON.stringify(value);
  }

  private checkConfigurationUpdatePermissions(): void {
    if (!this.user) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }
    if (this.user.isAdministrator) return;

    if (this.user.isGuest || this.user.isAuditorOnly) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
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
      'organisationLogoURL',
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
      'bankExportSettings'
    ].filter(
      field =>
        this.serializeFieldForComparison(this.body, field) !==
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
        return false;
      });

    // Tab ordering is restricted to administrators or users with full configuration rights
    if (changedFields.includes('configurationPageSectionsOrder') && !hasFullConfigurationsRights) {
      this.returnStatusCode = 403;
      throw new HandledError('Unauthorized: only users with full configuration rights can reorder configuration tabs');
    }

    // Privilege-escalation guard: non-administrators cannot edit administratorsIds or ADMINISTRATOR auto-assignments
    if (changedFields.includes('administratorsIds')) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: only administrators can modify administratorsIds');
    }
    if (changedFields.includes('automaticRoleAssignments')) {
      const prevAdminAuto = (this.configurations?.automaticRoleAssignments || []).filter(
        a => a.roleId === 'ADMINISTRATOR'
      );
      const nextAdminAuto = ((this.body?.automaticRoleAssignments || []) as any[]).filter(
        a => a?.roleId === 'ADMINISTRATOR'
      );
      if (JSON.stringify(prevAdminAuto) !== JSON.stringify(nextAdminAuto)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: only administrators can modify ADMINISTRATOR automatic assignments');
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
      'organisationLogoURL',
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
      'bankExportSettings'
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
      'termsOfServiceURL',
      'privacyPolicyURL'
    ];

    const roleFields = [
      'managersIds',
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
