import { AppPermission, EmailTemplateTypes } from '@models/configurations.model';

export interface EmailNotificationPreferenceConfig {
  type: EmailTemplateTypes;
  titleKey: string;
  descKey: string;
  icon: string;
  colorClass: string;
  requiredPermission?: string;
  defaultDisabled?: boolean;
  dividerBefore?: boolean;
}

export const EMAIL_NOTIFICATION_PREFERENCE_ITEMS: ReadonlyArray<EmailNotificationPreferenceConfig> = [
  {
    type: EmailTemplateTypes.REQUEST_SUBMITTED,
    titleKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_SUBMITTED',
    descKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_SUBMITTED_I',
    icon: 'send-outline',
    colorClass: 'icon-submitted'
  },
  {
    type: EmailTemplateTypes.REQUEST_CHANGES_REQUESTED,
    titleKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_CHANGES_REQUESTED',
    descKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_CHANGES_REQUESTED_I',
    icon: 'alert-circle-outline',
    colorClass: 'icon-warning'
  },
  {
    type: EmailTemplateTypes.REQUEST_APPROVED,
    titleKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_APPROVED',
    descKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_APPROVED_I',
    icon: 'checkmark-circle-outline',
    colorClass: 'icon-success'
  },
  {
    type: EmailTemplateTypes.REQUEST_PAID,
    titleKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_PAID',
    descKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_PAID_I',
    icon: 'cash-outline',
    colorClass: 'icon-purple'
  },
  {
    type: EmailTemplateTypes.REQUEST_REJECTED,
    titleKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_REJECTED',
    descKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_REJECTED_I',
    icon: 'close-circle-outline',
    colorClass: 'icon-danger'
  },
  {
    type: EmailTemplateTypes.REQUEST_SUBMITTED_REVIEWER,
    titleKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_SUBMITTED_REVIEWER',
    descKey: 'CONFIGURATIONS.EMAIL_TEMPLATES_TYPES.REQUEST_SUBMITTED_REVIEWER_I',
    icon: 'clipboard-outline',
    colorClass: 'icon-primary',
    requiredPermission: AppPermission.REQUESTS.MANAGE,
    defaultDisabled: true,
    dividerBefore: true
  }
];
