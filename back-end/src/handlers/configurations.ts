import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import {
  AppPermission,
  Configurations,
  DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER,
  EmailTemplates,
  formatSenderName
} from '../models/configurations.model';
import { User } from '../models/user.model';
import { verifyAppJwt } from '../services/jwtAuth';
import { cleanupRemovedAttachmentsFromS3 } from '../services/attachmentCleanup';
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
  documents: process.env.DDB_TABLE_accounting_documents,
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
        const isBlocked = (this.configurations.blockedUserIds || []).some((b: string) => {
          const clean = b.toLowerCase();
          return (
            (candidateUser.userId && candidateUser.userId.toLowerCase() === clean) ||
            (candidateUser.nickname && candidateUser.nickname.toLowerCase() === clean) ||
            (candidateUser.preferredUsername && candidateUser.preferredUsername.toLowerCase() === clean)
          );
        });
        const isAppLockedOut = Boolean(this.configurations.appLocked && !candidateUser.isAdministrator);
        let isRevokedByLock = false;
        if (this.configurations.appLockedAt && !candidateUser.isAdministrator && verified.iat) {
          const lockedAtEpoch = Math.floor(new Date(this.configurations.appLockedAt).getTime() / 1000);
          if (verified.iat < lockedAtEpoch) {
            isRevokedByLock = true;
          }
        }
        if (!isBlocked && !isAppLockedOut && !isRevokedByLock) {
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
    const sanitized = JSON.parse(JSON.stringify(configs || {}));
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

    const canViewGuestInvitations =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS) ||
      this.user.hasPermission(AppPermission.HOME.STATISTICS);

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
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS);

    if (!canViewBankingDetails) {
      if (sanitized.financesConfig?.bankAccounts !== undefined) {
        delete sanitized.financesConfig.bankAccounts;
      }
      delete sanitized.bankExportSettings;
    }

    return sanitized;
  }

  protected async getResources(): Promise<Configurations> {
    return this.sanitizeConfigurationsForResponse(this.configurations);
  }

  protected async putResources(): Promise<Configurations> {
    if (!this.user) {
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
        Item: JSON.parse(JSON.stringify(newConfigurations))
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
      const oldRulesPl = typeof this.configurations?.rulesFileURL === 'string'
        ? this.configurations.rulesFileURL
        : this.configurations?.rulesFileURL?.pl;
      const oldRulesEn = typeof this.configurations?.rulesFileURL === 'string'
        ? this.configurations.rulesFileURL
        : this.configurations?.rulesFileURL?.en;

      const newRulesPl = typeof newConfigurations.rulesFileURL === 'string'
        ? newConfigurations.rulesFileURL
        : newConfigurations.rulesFileURL?.pl;
      const newRulesEn = typeof newConfigurations.rulesFileURL === 'string'
        ? newConfigurations.rulesFileURL
        : newConfigurations.rulesFileURL?.en;

      if (oldRulesPl && newRulesPl !== oldRulesPl && newRulesEn !== oldRulesPl) {
        await this.deleteOldS3File(oldRulesPl);
      }
      if (oldRulesEn && newRulesEn !== oldRulesEn && newRulesPl !== oldRulesEn) {
        await this.deleteOldS3File(oldRulesEn);
      }
      if (this.configurations?.delegationSettlementSheetURL && newConfigurations.delegationSettlementSheetURL !== this.configurations.delegationSettlementSheetURL) {
        await this.deleteOldS3File(this.configurations.delegationSettlementSheetURL);
      }
      if (this.configurations?.delegationInstructionsURL && newConfigurations.delegationInstructionsURL !== this.configurations.delegationInstructionsURL) {
        await this.deleteOldS3File(this.configurations.delegationInstructionsURL);
      }
      if (this.configurations?.termsOfServiceURL && newConfigurations.termsOfServiceURL !== this.configurations.termsOfServiceURL) {
        await this.deleteOldS3File(this.configurations.termsOfServiceURL);
      }
      if (this.configurations?.privacyPolicyURL && newConfigurations.privacyPolicyURL !== this.configurations.privacyPolicyURL) {
        await this.deleteOldS3File(this.configurations.privacyPolicyURL);
      }
      if (this.configurations?.appLogoURL && newConfigurations.appLogoURL !== this.configurations.appLogoURL) {
        await this.deleteOldS3File(this.configurations.appLogoURL);
      }
      if (this.configurations?.appLogoURLDarkMode && newConfigurations.appLogoURLDarkMode !== this.configurations.appLogoURLDarkMode) {
        await this.deleteOldS3File(this.configurations.appLogoURLDarkMode);
      }
      if (this.configurations?.appLogoURLEmail && newConfigurations.appLogoURLEmail !== this.configurations.appLogoURLEmail) {
        await this.deleteOldS3File(this.configurations.appLogoURLEmail);
      }
      if (this.configurations?.organisationLogoURL && newConfigurations.organisationLogoURL !== this.configurations.organisationLogoURL) {
        await this.deleteOldS3File(this.configurations.organisationLogoURL);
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
      throw new HandledError('Unauthorized');
    }

    const action = this.body?.action;

    // Guest invitation sending can be performed by users with GUESTS permission
    if (action === 'SEND_GUEST_INVITATION_EMAIL') {
      if (!this.user.isAdministrator && !this.user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS)) {
        throw new HandledError('Unauthorized');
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
        throw new HandledError('Unauthorized');
      }
      return await this.getEmailTemplate(this.body.template);
    }

    // All template modifications and tests require TEMPLATES permission and cannot be performed by auditors
    if (
      this.user.isAuditorOnly ||
      (!this.user.isAdministrator && !this.user.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES))
    ) {
      throw new HandledError('Unauthorized');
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
        throw new HandledError('Unsupported action');
    }
  }

  private getSESTemplateName(emailTemplate: EmailTemplates): string {
    switch (emailTemplate) {
      case EmailTemplates.GUEST_INVITATION_PL:
        return 'notify-guest-invitation-pl';
      case EmailTemplates.GUEST_INVITATION_EN:
        return 'notify-guest-invitation-en';
      case EmailTemplates.REQUEST_SUBMITTED_PL:
        return 'notify-request-submitted-pl';
      case EmailTemplates.REQUEST_SUBMITTED_EN:
        return 'notify-request-submitted-en';
      case EmailTemplates.REQUEST_SUBMITTED_REVIEWER_PL:
        return 'notify-request-submitted-reviewer-pl';
      case EmailTemplates.REQUEST_SUBMITTED_REVIEWER_EN:
        return 'notify-request-submitted-reviewer-en';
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

  private async getEmailTemplate(emailTemplate: EmailTemplates): Promise<{ subject: string; content: string }> {
    const templateName = this.getSESTemplateName(emailTemplate);
    try {
      const template = await ses.getTemplate(`${templateName}-${STAGE}`);
      return { subject: template.Subject || '', content: template.Html || '' };
    } catch (error) {
      // If not yet present in SES, load default .hbs from S3 assets and initialize
      await this.resetEmailTemplate(emailTemplate);
      const template = await ses.getTemplate(`${templateName}-${STAGE}`);
      return { subject: template.Subject || '', content: template.Html || '' };
    }
  }

  private async setEmailTemplate(emailTemplate: EmailTemplates, subject: string, content: string): Promise<void> {
    if (!subject || !subject.trim()) throw new HandledError('Missing subject');
    if (!content || !content.trim()) throw new HandledError('Missing content');

    const templateName = this.getSESTemplateName(emailTemplate);

    // Validate template syntax using SES testTemplate before saving
    try {
      await ses.testTemplate(`${templateName}-${STAGE}`, {
        user: 'Jan Kowalski',
        title: 'Example Purpose',
        detail: '150.00 PLN',
        url: BASE_URL,
        portalUrl: BASE_URL,
        message: 'Example Message',
        requestId: '1/2026',
        status: 'SUBMITTED',
        hasPaymentConfirmation: true,
        appTitle: this.configurations?.getAppTitle('pl') || 'ESN Poland Finances',
        appOrganisation: this.configurations?.getAppOrganisation('pl') || 'ESN Poland',
        appLogo: this.getEmailLogoUrl()
      });
    } catch (err: any) {
      this.logger.warn('Syntax test warning for template', err);
    }

    await ses.setTemplate(`${templateName}-${STAGE}`, subject, content, true);
  }

  private async testEmailTemplate(emailTemplate: EmailTemplates): Promise<void> {
    const toEmail = this.user?.email;
    if (!toEmail) throw new HandledError('User email not found');

    const templateName = this.getSESTemplateName(emailTemplate);
    const isEnglish = emailTemplate.endsWith('_EN');
    const lang = isEnglish ? 'en' : 'pl';
    const appTitle = this.configurations?.getAppTitle(lang) || 'ESN Poland Finances';
    const appOrganisation = this.configurations?.getAppOrganisation(lang) || 'ESN Poland';
    const appLogo = this.getEmailLogoUrl();
    const senderName = formatSenderName(appTitle);

    const isGuest = emailTemplate.startsWith('GUEST_INVITATION');
    const isReviewer = emailTemplate.startsWith('REQUEST_SUBMITTED_REVIEWER');
    const templateData = {
      user: this.user ? this.user.getDisplayName() : 'User',
      submitterName: isReviewer ? 'Anna Nowak' : undefined,
      submitterEmail: isReviewer ? 'anna.nowak@esn.pl' : undefined,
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
    const templateName = this.getSESTemplateName(emailTemplate);
    const defaultSubjects: Record<EmailTemplates, string> = {
      [EmailTemplates.GUEST_INVITATION_PL]: 'Zaproszenie do złożenia wniosku finansowego',
      [EmailTemplates.GUEST_INVITATION_EN]: 'Invitation to submit financial request',
      [EmailTemplates.REQUEST_SUBMITTED_PL]: 'Potwierdzenie złożenia wniosku finansowego {{requestId}}',
      [EmailTemplates.REQUEST_SUBMITTED_EN]: 'Financial request {{requestId}} submitted',
      [EmailTemplates.REQUEST_SUBMITTED_REVIEWER_PL]: 'Nowy wniosek finansowy do weryfikacji {{requestId}}',
      [EmailTemplates.REQUEST_SUBMITTED_REVIEWER_EN]: 'New financial request awaiting review {{requestId}}',
      [EmailTemplates.REQUEST_CHANGES_REQUESTED_PL]: 'Wymagane poprawki do wniosku finansowego {{requestId}}',
      [EmailTemplates.REQUEST_CHANGES_REQUESTED_EN]: 'Changes requested for financial request {{requestId}}',
      [EmailTemplates.REQUEST_APPROVED_PL]: 'Wniosek finansowy {{requestId}} został zatwierdzony',
      [EmailTemplates.REQUEST_APPROVED_EN]: 'Financial request {{requestId}} approved',
      [EmailTemplates.REQUEST_PAID_PL]: 'Wypłata środków dla wniosku finansowego {{requestId}}',
      [EmailTemplates.REQUEST_PAID_EN]: 'Payment processed for financial request {{requestId}}',
      [EmailTemplates.REQUEST_REJECTED_PL]: 'Wniosek finansowy {{requestId}} został odrzucony',
      [EmailTemplates.REQUEST_REJECTED_EN]: 'Financial request {{requestId}} rejected'
    };

    const subject = defaultSubjects[emailTemplate] || templateName;
    const content = await s3.getObjectAsText({
      bucket: S3_BUCKET_MEDIA,
      key: `${S3_ASSETS_FOLDER}/${templateName}.hbs`
    });

    await ses.setTemplate(`${templateName}-${STAGE}`, subject, content, true);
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

  private getEmailLogoUrl(): string {
    const defaultLogoUrl = `https://${APP_DOMAIN}/assets/icons/icon.png`;
    if (this.configurations?.appLogoURLEmail) {
      return this.configurations.appLogoURLEmail;
    }
    const lightLogo = this.configurations?.appLogoURL;
    if (lightLogo && !lightLogo.toLowerCase().endsWith('.svg')) {
      return lightLogo;
    }
    return defaultLogoUrl;
  }

  private async sendGuestInvitationEmail(params: {
    inviteId: string;
    lang?: 'pl' | 'en';
    subject?: string;
    content?: string;
  }): Promise<{ success: boolean; message?: string }> {
    const { inviteId, lang = 'pl', subject, content } = params;
    if (!inviteId) throw new HandledError('Missing inviteId');

    const invite = (this.configurations?.guestInvitations || []).find(i => i.id === inviteId);
    if (!invite) throw new HandledError('Guest invitation not found');
    if (!invite.guestEmail) throw new HandledError('Guest invitation has no email');

    if (await isEmailInBlockList(invite.guestEmail)) {
      throw new HandledError('Recipient email is blocked due to previous bounces');
    }

    let effectiveLang: 'pl' | 'en' = lang;
    if (this.configurations?.forcedLanguage && this.configurations.forcedLanguage !== 'ALL') {
      effectiveLang = this.configurations.forcedLanguage === 'pl' ? 'pl' : 'en';
    }

    const guestLink = `${BASE_URL}/auth?guestToken=${encodeURIComponent(invite.id)}`;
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
      const templateName = this.getSESTemplateName(templateEnum);
      const appTitle = this.configurations?.getAppTitle(effectiveLang) || 'ESN Poland Finances';
      const appOrganisation = this.configurations?.getAppOrganisation(effectiveLang) || 'ESN Poland';
      const appLogo = this.getEmailLogoUrl();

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

    return { success: true };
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
    if (!this.user) throw new HandledError('Unauthorized');
    if (this.user.isAdministrator) return;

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

    if (this.user.isAuditorOnly) {
      throw new HandledError('Unauthorized');
    }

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
      throw new HandledError('Unauthorized: only users with full configuration rights can reorder configuration tabs');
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
      'requestsConfig'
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
      'administratorsIds',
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
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS) || this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) ? exportFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS) || this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) ? requestsFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) || this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) ? financesFields : []),
      ...(this.user.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES) || this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) ? resourceFields : []),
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
      throw new HandledError('Unauthorized: insufficient permissions for updated fields');
    }
  }
}
