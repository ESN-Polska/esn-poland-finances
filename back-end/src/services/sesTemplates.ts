import { HandledError, S3, SES } from 'idea-aws';
import { Configurations, EmailTemplates } from '../models/configurations.model';

export const SES_TEMPLATE_NAMES: Record<EmailTemplates, string> = {
  [EmailTemplates.GUEST_INVITATION_PL]: 'notify-guest-invitation-pl',
  [EmailTemplates.GUEST_INVITATION_EN]: 'notify-guest-invitation-en',
  [EmailTemplates.NOTIFICATION_EMAIL_VERIFICATION_PL]: 'notify-notification-email-verification-pl',
  [EmailTemplates.NOTIFICATION_EMAIL_VERIFICATION_EN]: 'notify-notification-email-verification-en',
  [EmailTemplates.NOTIFICATION_EMAIL_CHANGED_PL]: 'notify-notification-email-changed-pl',
  [EmailTemplates.NOTIFICATION_EMAIL_CHANGED_EN]: 'notify-notification-email-changed-en',
  [EmailTemplates.REQUEST_SUBMITTED_PL]: 'notify-request-submitted-pl',
  [EmailTemplates.REQUEST_SUBMITTED_EN]: 'notify-request-submitted-en',
  [EmailTemplates.REQUEST_SUBMITTED_REVIEWER_PL]: 'notify-request-submitted-reviewer-pl',
  [EmailTemplates.REQUEST_SUBMITTED_REVIEWER_EN]: 'notify-request-submitted-reviewer-en',
  [EmailTemplates.REQUEST_CHANGES_REQUESTED_PL]: 'notify-request-changes-requested-pl',
  [EmailTemplates.REQUEST_CHANGES_REQUESTED_EN]: 'notify-request-changes-requested-en',
  [EmailTemplates.REQUEST_APPROVED_PL]: 'notify-request-approved-pl',
  [EmailTemplates.REQUEST_APPROVED_EN]: 'notify-request-approved-en',
  [EmailTemplates.REQUEST_PAID_PL]: 'notify-request-paid-pl',
  [EmailTemplates.REQUEST_PAID_EN]: 'notify-request-paid-en',
  [EmailTemplates.REQUEST_REJECTED_PL]: 'notify-request-rejected-pl',
  [EmailTemplates.REQUEST_REJECTED_EN]: 'notify-request-rejected-en',
  [EmailTemplates.ADVANCE_SETTLEMENT_REQUESTED_PL]: 'notify-advance-settlement-requested-pl',
  [EmailTemplates.ADVANCE_SETTLEMENT_REQUESTED_EN]: 'notify-advance-settlement-requested-en',
  [EmailTemplates.ADVANCE_SETTLEMENT_CHANGES_REQUESTED_PL]: 'notify-advance-settlement-changes-requested-pl',
  [EmailTemplates.ADVANCE_SETTLEMENT_CHANGES_REQUESTED_EN]: 'notify-advance-settlement-changes-requested-en',
  [EmailTemplates.ADVANCE_SETTLEMENT_ACCEPTED_PL]: 'notify-advance-settlement-accepted-pl',
  [EmailTemplates.ADVANCE_SETTLEMENT_ACCEPTED_EN]: 'notify-advance-settlement-accepted-en',
  [EmailTemplates.ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER_PL]: 'notify-advance-settlement-submitted-reviewer-pl',
  [EmailTemplates.ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER_EN]: 'notify-advance-settlement-submitted-reviewer-en'
};

export const DEFAULT_SES_TEMPLATE_SUBJECTS: Record<string, string> = {
  'notify-guest-invitation-pl': 'Zaproszenie do złożenia wniosku finansowego',
  'notify-guest-invitation-en': 'Invitation to submit financial request',
  'notify-notification-email-verification-pl': 'Kod potwierdzający adres e-mail do powiadomień',
  'notify-notification-email-verification-en': 'Verification code for your notification email',
  'notify-notification-email-changed-pl': 'Zmiana adresu e-mail do powiadomień',
  'notify-notification-email-changed-en': 'Notification email address updated',
  'notify-request-submitted-pl': 'Potwierdzenie złożenia wniosku finansowego {{requestId}}',
  'notify-request-submitted-en': 'Financial request {{requestId}} submitted',
  'notify-request-submitted-reviewer-pl': 'Nowy wniosek finansowy do weryfikacji {{requestId}}',
  'notify-request-submitted-reviewer-en': 'New financial request awaiting review {{requestId}}',
  'notify-request-changes-requested-pl': 'Wymagane poprawki do wniosku finansowego {{requestId}}',
  'notify-request-changes-requested-en': 'Changes requested for financial request {{requestId}}',
  'notify-request-approved-pl': 'Wniosek finansowy {{requestId}} został zatwierdzony',
  'notify-request-approved-en': 'Financial request {{requestId}} approved',
  'notify-request-paid-pl': 'Wypłata środków dla wniosku finansowego {{requestId}}',
  'notify-request-paid-en': 'Payment processed for financial request {{requestId}}',
  'notify-request-rejected-pl': 'Wniosek finansowy {{requestId}} został odrzucony',
  'notify-request-rejected-en': 'Financial request {{requestId}} rejected',
  'notify-advance-settlement-requested-pl': 'Prośba o rozliczenie zaliczki {{advanceNumber}}',
  'notify-advance-settlement-requested-en': 'Request to settle advance {{advanceNumber}}',
  'notify-advance-settlement-changes-requested-pl': 'Wymagane poprawki w rozliczeniu zaliczki {{advanceNumber}}',
  'notify-advance-settlement-changes-requested-en': 'Changes requested for advance settlement {{advanceNumber}}',
  'notify-advance-settlement-accepted-pl': 'Rozliczenie zaliczki {{advanceNumber}} zostało zaakceptowane',
  'notify-advance-settlement-accepted-en': 'Advance settlement {{advanceNumber}} accepted',
  'notify-advance-settlement-submitted-reviewer-pl': 'Przesłano rozliczenie zaliczki {{advanceNumber}}',
  'notify-advance-settlement-submitted-reviewer-en': 'Advance settlement {{advanceNumber}} submitted'
};

/** Maps an `EmailTemplates` enum key to its base SES template name (without stage suffix). */
export function getSESTemplateName(emailTemplate: EmailTemplates): string {
  const name = SES_TEMPLATE_NAMES[emailTemplate];
  if (!name) {
    throw new HandledError("Template doesn't exist");
  }
  return name;
}

/** Resolves an email-compatible (non-SVG) organisation logo URL with fallback to app icon. */
export function resolveEmailLogoUrl(configurations: Configurations | undefined, appDomain: string): string {
  if (configurations?.appLogoURLEmail) {
    return configurations.appLogoURLEmail;
  }
  const lightLogo = configurations?.appLogoURL;
  if (lightLogo && !lightLogo.toLowerCase().endsWith('.svg')) {
    return lightLogo;
  }
  return `https://${appDomain}/assets/icons/icon.png`;
}

/** Reads a stock SES template subject + HTML body from S3 without mutating SES. */
export async function readDefaultSesTemplateFromS3(
  s3: S3,
  options: { templateName: string; bucket: string; assetsFolder: string }
): Promise<{ subject: string; content: string }> {
  const { templateName, bucket, assetsFolder } = options;
  const subject = DEFAULT_SES_TEMPLATE_SUBJECTS[templateName] || templateName;
  const content = await s3.getObjectAsText({
    bucket,
    key: `${assetsFolder}/${templateName}.hbs`
  });
  return { subject, content };
}

/** Initializes an SES template from the `.hbs` asset in S3 using its default subject. */
export async function ensureSesTemplateExists(
  ses: SES,
  s3: S3,
  options: { templateName: string; stage: string; bucket: string; assetsFolder: string }
): Promise<void> {
  const { templateName, stage, bucket, assetsFolder } = options;
  const { subject, content } = await readDefaultSesTemplateFromS3(s3, { templateName, bucket, assetsFolder });
  await ses.setTemplate(`${templateName}-${stage}`, subject, content, true);
}
