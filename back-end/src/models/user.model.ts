import { Resource } from 'idea-toolbox';
import {
  ALL_APP_PERMISSIONS,
  AppPermission,
  BASE_AUDITOR_PERMISSIONS,
  Configurations,
  DEFAULT_DISABLED_EMAIL_NOTIFICATIONS,
  LocalizedText,
  normalizeLegacyFinancePermission,
  UsersOriginDisplayOptions,
  WRITE_APP_PERMISSIONS
} from './configurations.model';

let cachedNonConfigPermissionsSet: Set<string> | null = null;
function getNonConfigAppPermissionsSet(): Set<string> {
  if (!cachedNonConfigPermissionsSet) {
    cachedNonConfigPermissionsSet = new Set<string>(
      ALL_APP_PERMISSIONS.filter(
        p => p !== AppPermission.CONFIGURATIONS.PARENT && !p.startsWith(`${AppPermission.CONFIGURATIONS.PARENT}.`)
      )
    );
  }
  return cachedNonConfigPermissionsSet;
}

export interface RoleAssignmentSource {
  roleId: string;
  roleName: string;
  matchedExtendedRole: string;
}

export interface UserMembershipGroup {
  code: string;
  name: string;
}

export type BankAccountCurrency = 'PLN' | 'EUR';
export type BankAccountType = 'DOMESTIC' | 'INTERNATIONAL';

export interface UserDefaultBankAccount {
  accountHolderName?: string;
  accountHolderAddress?: string;
  iban?: string;
  swiftBic?: string;
  accountType?: BankAccountType;
}

export interface UserSavedBankAccount extends UserDefaultBankAccount {
  id: string;
  currency: BankAccountCurrency;
  label?: string;
  isDefault?: boolean;
}

export interface UserDefaultBankDetails {
  pln?: UserDefaultBankAccount;
  eur?: UserDefaultBankAccount;
  accounts?: UserSavedBankAccount[];
}

export const MAX_SAVED_BANK_ACCOUNTS = 20;

const detectBankAccountType = (iban?: string, swiftBic?: string, explicit?: any): BankAccountType => {
  if (explicit === 'DOMESTIC' || explicit === 'INTERNATIONAL') {
    return explicit;
  }
  const cleanIban = String(iban || '').replace(/\s+/g, '').toUpperCase();
  const cleanSwift = String(swiftBic || '').trim();
  if (cleanSwift || (/^[A-Z]{2}/.test(cleanIban) && !cleanIban.startsWith('PL'))) {
    return 'INTERNATIONAL';
  }
  return 'DOMESTIC';
};

const cleanBaseBankAccount = (acc: any): UserDefaultBankAccount | undefined => {
  if (!acc || typeof acc !== 'object') return undefined;
  const cleaned: UserDefaultBankAccount = {};
  const holder = acc.accountHolderName !== undefined ? String(acc.accountHolderName || '').trim().slice(0, 150) : '';
  const address = acc.accountHolderAddress !== undefined ? String(acc.accountHolderAddress || '').trim().slice(0, 250) : '';
  const iban = acc.iban !== undefined ? String(acc.iban || '').replace(/\s+/g, '').toUpperCase().slice(0, 50) : '';
  const swift = acc.swiftBic !== undefined ? String(acc.swiftBic || '').trim().toUpperCase().slice(0, 11) : '';

  if (holder) cleaned.accountHolderName = holder;
  if (address) cleaned.accountHolderAddress = address;
  if (iban) cleaned.iban = iban;
  if (swift) cleaned.swiftBic = swift;

  if (acc.accountType === 'DOMESTIC' || acc.accountType === 'INTERNATIONAL' || iban || swift) {
    cleaned.accountType = detectBankAccountType(iban, swift, acc.accountType);
  }
  if (cleaned.accountType === 'DOMESTIC') {
    delete cleaned.swiftBic;
  }

  return cleaned.accountHolderName || cleaned.accountHolderAddress || cleaned.iban || cleaned.swiftBic
    ? cleaned
    : undefined;
};

const IBAN_REGEX = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const SWIFT_BIC_REGEX = /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

function computeIbanMod97(iban: string): number {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      remainder = (remainder * 100 + (code - 55)) % 97;
    } else {
      return -1;
    }
  }
  return remainder;
}

export const validateUserBankDetails = (details: any): string[] => {
  if (!details || typeof details !== 'object') return [];

  const entries: any[] = [];
  if (Array.isArray(details.accounts)) {
    for (const item of details.accounts) {
      if (item && typeof item === 'object') entries.push(item);
    }
  } else {
    if (details.pln && typeof details.pln === 'object') entries.push(details.pln);
    if (details.eur && typeof details.eur === 'object') entries.push(details.eur);
    if (!details.pln && !details.eur) {
      entries.push(details);
    }
  }

  const errors: string[] = [];
  for (const acc of entries) {
    const rawIban = acc.iban !== undefined && acc.iban !== null ? String(acc.iban).replace(/\s+/g, '').toUpperCase() : '';
    const rawSwift = acc.swiftBic !== undefined && acc.swiftBic !== null ? String(acc.swiftBic).replace(/\s+/g, '').toUpperCase() : '';
    const accountType = detectBankAccountType(rawIban, rawSwift, acc.accountType);

    if (rawIban) {
      const ibanForValidation = accountType !== 'INTERNATIONAL' && /^\d{26}$/.test(rawIban) ? `PL${rawIban}` : rawIban;
      if (!IBAN_REGEX.test(ibanForValidation) || computeIbanMod97(ibanForValidation) !== 1) {
        errors.push('defaultBankDetails.iban');
      }
    }

    if (accountType === 'INTERNATIONAL' && rawSwift) {
      if (!SWIFT_BIC_REGEX.test(rawSwift)) {
        errors.push('defaultBankDetails.swiftBic');
      }
    }
  }

  return Array.from(new Set(errors));
};

const toLegacyDefaultAccount = (acc: UserSavedBankAccount): UserDefaultBankAccount => {
  const result: UserDefaultBankAccount = {};
  if (acc.accountHolderName) result.accountHolderName = acc.accountHolderName;
  if (acc.accountHolderAddress) result.accountHolderAddress = acc.accountHolderAddress;
  if (acc.iban) result.iban = acc.iban;
  if (acc.accountType) result.accountType = acc.accountType;
  if (acc.accountType === 'INTERNATIONAL' && acc.swiftBic) result.swiftBic = acc.swiftBic;
  return result;
};

export const normalizeUserBankDetails = (raw: any): UserDefaultBankDetails | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;

  const accounts: UserSavedBankAccount[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(raw.accounts)) {
    for (let i = 0; i < raw.accounts.length && accounts.length < MAX_SAVED_BANK_ACCOUNTS; i++) {
      const item = raw.accounts[i];
      const base = cleanBaseBankAccount(item);
      if (!base) continue;

      const currency: BankAccountCurrency = String(item?.currency || '').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
      let id = String(item?.id || '').trim().slice(0, 64);
      if (!id || seenIds.has(id)) {
        id = `acc_${currency.toLowerCase()}_${accounts.length + 1}`;
        while (seenIds.has(id)) {
          id = `${id}_${Math.random().toString(36).slice(2, 6)}`;
        }
      }
      seenIds.add(id);

      const label = item?.label !== undefined ? String(item.label || '').trim().slice(0, 80) : '';
      accounts.push({
        id,
        currency,
        ...(label ? { label } : {}),
        isDefault: Boolean(item?.isDefault),
        ...base
      });
    }
  } else {
    const legacyPln = cleanBaseBankAccount(raw.pln);
    const legacyEur = cleanBaseBankAccount(raw.eur);
    if (legacyPln) {
      accounts.push({
        id: 'legacy-pln',
        currency: 'PLN',
        isDefault: true,
        ...legacyPln
      });
    }
    if (legacyEur) {
      accounts.push({
        id: 'legacy-eur',
        currency: 'EUR',
        isDefault: true,
        ...legacyEur
      });
    }
    if (!legacyPln && !legacyEur) {
      const flatLegacy = cleanBaseBankAccount(raw);
      if (flatLegacy) {
        accounts.push({
          id: 'legacy-pln',
          currency: 'PLN',
          isDefault: true,
          ...flatLegacy
        });
      }
    }
  }

  if (accounts.length === 0) {
    return undefined;
  }

  // Enforce exactly one default account per currency that has at least one account
  for (const curr of ['PLN', 'EUR'] as BankAccountCurrency[]) {
    const currAccounts = accounts.filter(a => a.currency === curr);
    if (currAccounts.length === 0) continue;
    let foundDefault = false;
    for (const acc of currAccounts) {
      if (acc.isDefault && !foundDefault) {
        foundDefault = true;
      } else {
        acc.isDefault = false;
      }
    }
    if (!foundDefault) {
      currAccounts[0].isDefault = true;
    }
  }

  const defaultPln = accounts.find(a => a.currency === 'PLN' && a.isDefault) || accounts.find(a => a.currency === 'PLN');
  const defaultEur = accounts.find(a => a.currency === 'EUR' && a.isDefault) || accounts.find(a => a.currency === 'EUR');

  return {
    ...(defaultPln ? { pln: toLegacyDefaultAccount(defaultPln) } : {}),
    ...(defaultEur ? { eur: toLegacyDefaultAccount(defaultEur) } : {}),
    accounts
  };
};

export const getUserBankAccounts = (
  details?: UserDefaultBankDetails | null,
  currency?: BankAccountCurrency
): UserSavedBankAccount[] => {
  const normalized = normalizeUserBankDetails(details);
  if (!normalized?.accounts?.length) return [];
  const list = currency
    ? normalized.accounts.filter(a => a.currency === currency)
    : [...normalized.accounts];
  return list.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
};

export const getDefaultBankAccount = (
  details?: UserDefaultBankDetails | null,
  currency: BankAccountCurrency = 'PLN'
): UserSavedBankAccount | undefined => {
  const list = getUserBankAccounts(details, currency);
  return list.find(a => a.isDefault) || list[0];
};

export const buildUserBankDetailsFromAccounts = (
  accounts: UserSavedBankAccount[]
): UserDefaultBankDetails | null => {
  const normalized = normalizeUserBankDetails({ accounts });
  return normalized || null;
};

export class User extends Resource {
  /** User identifier in ESN Accounts (UUID in OAuth v2, or legacy username) */
  userId: string;
  /** Username/nickname in ESN Accounts (lowercase) */
  nickname: string;
  /** Drupal account name from OAuth preferred_username (used for https://accounts.esn.org/user/{preferredUsername}) */
  preferredUsername: string;
  /** Email address */
  email: string;
  /** First name */
  firstName: string;
  /** Last name */
  lastName: string;
  /** Section code (e.g. PL-WAR-SGH) */
  sectionCode: string;
  /** Section name (e.g. ESN SGH Warsaw) */
  section: string;
  /** Country */
  country: string;
  /** Available sections from ESN Accounts OAuth */
  availableSections: UserMembershipGroup[];
  /** Available countries from ESN Accounts OAuth */
  availableCountries: UserMembershipGroup[];
  /** Avatar URL (stored media CDN URL or provider URL) */
  avatarURL: string;
  /** External original avatar URL from OAuth provider */
  externalAvatarURL?: string;
  /** ESN Accounts roles */
  roles: string[];
  /** Scoped extended roles (e.g. PL-WAR-SGH:section-treasurer, PL:country-president) */
  extendedRoles: string[];
  /** ISO timestamp of last login */
  lastLoginAt: string;
  /** ISO timestamp of last access */
  lastAccessedAt: string;
  /** ISO timestamp before which issued JWTs for this user are considered revoked */
  tokensValidAfter?: string;
  /** Administrator flag */
  isAdministrator: boolean;
  /** Manager flag */
  isManager: boolean;
  /** Auditor flag */
  isAuditor: boolean;
  /** Whether the user can manage finances (full rights except user management) */
  canManageFinances: boolean;
  /** Effective application permissions */
  permissions: AppPermission[];
  /** IDs of custom roles granted to this user */
  customRoleIds: string[];
  /** Source breakdown for inherited/automatic roles */
  roleAssignmentSources: RoleAssignmentSource[];
  /** Whether the user is an external guest without an ESN Account */
  isGuest: boolean;
  /** Guest invitation ID / token reference if authenticated as guest */
  guestInvitationId?: string;
  /** Purpose / event for the guest reimbursement */
  guestPurpose?: string;
  /** Optional prefilled position for the guest */
  guestPosition?: string;
  /** Optional preset ID for the guest's prefilled position */
  guestPositionPresetId?: string;
  /** Optional prefilled default source of funding for the guest */
  guestDefaultSourceOfFunding?: string;
  /** Optional preset ID for the guest's prefilled source of funding */
  guestDefaultSourceOfFundingPresetId?: string;
  /** Allowed request types for this guest */
  guestAllowedRequestTypes?: string[];
  /** Optional reimbursement amount limit for this guest */
  guestMaxAmount?: number;
  /** Optional custom localized instructions for this guest */
  guestInstructions?: LocalizedText;
  /** Types of automatic email notifications disabled by user */
  disabledEmailNotifications?: string[];
  /** Types of automatic email notifications enabled by user (for default-disabled items) */
  enabledEmailNotifications?: string[];
  /** Optional verified custom email address overriding ESN Accounts email for notifications */
  notificationEmail?: string;
  /** ISO timestamp when notificationEmail was verified */
  notificationEmailVerifiedAt?: string;
  /** Safe client projection: new notification email awaiting OTP verification (self only) */
  pendingNotificationEmail?: string;
  /** Safe client projection: ISO expiration timestamp of pending OTP verification */
  pendingNotificationEmailExpiresAt?: string;
  /** Safe client projection: ISO timestamp when OTP resend becomes available */
  pendingNotificationEmailResendAvailableAt?: string;
  /** Dynamic status: whether primary ESN Accounts email is currently in SES bounce blocklist */
  emailBlocked?: boolean;
  /** Dynamic status: ISO timestamp when primary email SES bounce block expires */
  emailBlockedUntil?: string;
  /** Dynamic status: whether custom notificationEmail is currently in SES bounce blocklist */
  notificationEmailBlocked?: boolean;
  /** Dynamic status: ISO timestamp when custom notificationEmail SES bounce block expires */
  notificationEmailBlockedUntil?: string;
  /** Whether the user has explicitly selected/confirmed their primary section */
  primarySectionChosen?: boolean;
  /** Default payout bank account details for PLN and EUR */
  defaultBankDetails?: UserDefaultBankDetails;

  constructor(data?: any) {
    super();
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        data = null;
      }
    }
    if (data && typeof data === 'object') {
      this.load(data);
    }
  }

  /** Match role pattern (supporting * wildcard, e.g. PL:country-*, *:section-treasurer) against user's extendedRoles/roles */
  static matchesRolePattern(user: User, pattern: string): boolean {
    const roles = (user.extendedRoles && user.extendedRoles.length > 0) ? user.extendedRoles : (user.roles || []);
    const normalizedPattern = String(pattern || '').toLowerCase().trim().replace(/\*+/g, '*');
    if (!normalizedPattern) return false;
    const regex = new RegExp(`^${normalizedPattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    return roles.some(userRole => regex.test(String(userRole).toLowerCase().trim()));
  }

  static hasAnyRole(user: User, patterns: string[]): boolean {
    return (patterns || []).some(p => User.matchesRolePattern(user, p));
  }

  /**
   * Evaluates permissions based on current Configurations:
   * - First user / config admin gets Administrator role (ALL_APP_PERMISSIONS).
   * - Manager gets all permissions EXCEPT configurations.users.
   * - Auditor gets read-only access (view all requests, export).
   * - Custom roles add explicit permissions.
   * - Guest gets zero administrative permissions.
   */
  static applyConfigurationPermissions(user: User, configurations: Configurations): void {
    if (user.isGuest) {
      user.isAdministrator = false;
      user.isManager = false;
      user.isAuditor = false;
      user.canManageFinances = false;
      user.permissions = [];
      user.customRoleIds = [];
      user.roleAssignmentSources = [];
      return;
    }

    // Redacted frontend Configurations snapshots omit role definition lists (_hasRoleDefinitions === false).
    // Never overwrite server-evaluated permissions on non-guest users from a redacted snapshot.
    if ((configurations as any)?._hasRoleDefinitions === false) {
      return;
    }

    const autoRoleAssignments = configurations.automaticRoleAssignments || [];
    const automaticRoleIds = autoRoleAssignments
      .filter(assignment => User.hasAnyRole(user, assignment.extendedRolePatterns))
      .map(assignment => assignment.roleId);

    const matchesUser = (idList?: string[]) => {
      if (!idList || !Array.isArray(idList)) return false;
      const targetUserId = String(user.userId || '').replace(/^@+/, '').toLowerCase().trim();
      if (!targetUserId) return false;
      return idList.some(id => {
        const cleanId = String(id || '').replace(/^@+/, '').toLowerCase().trim();
        return Boolean(cleanId && targetUserId === cleanId);
      });
    };

    // 1. Evaluate Administrator status
    user.isAdministrator =
      matchesUser(configurations.administratorsIds) ||
      automaticRoleIds.includes('ADMINISTRATOR');

    // 2. Evaluate Manager status
    user.isManager =
      !user.isAdministrator &&
      (matchesUser(configurations.managersIds) ||
        automaticRoleIds.includes('MANAGER'));
    user.canManageFinances = user.isAdministrator || user.isManager;

    // 3. Evaluate Auditor status
    user.isAuditor =
      matchesUser(configurations.auditorsIds) ||
      automaticRoleIds.includes('AUDITOR');

    // 4. Evaluate Custom Roles
    user.customRoleIds = (configurations.customRoles || [])
      .filter(
        role =>
          matchesUser(role.userIds) ||
          User.hasAnyRole(user, role.extendedRolePatterns)
      )
      .map(role => role.id);

    const assignedCustomRoles = (configurations.customRoles || []).filter(r => user.customRoleIds.includes(r.id));
    const customPerms = assignedCustomRoles.reduce(
      (acc, role) => [...acc, ...(role.permissions || [])],
      [] as AppPermission[]
    );

    // 5. Calculate effective permissions (normalize legacy permissions such as 'finances.view')
    const normalizeList = (list: Array<AppPermission | string>): AppPermission[] =>
      Array.from(new Set(list.map(p => normalizeLegacyFinancePermission(String(p || ''))))) as AppPermission[];

    if (user.isAdministrator) {
      user.permissions = [...ALL_APP_PERMISSIONS];
    } else if (user.isManager) {
      // Manager has all permissions except configurations, plus any explicitly granted custom permissions
      const configurationsPrefix = AppPermission.CONFIGURATIONS.PARENT;
      const baseManagerPerms = ALL_APP_PERMISSIONS.filter(
        perm => perm !== configurationsPrefix && !perm.startsWith(`${configurationsPrefix}.`)
      );
      user.permissions = normalizeList([...baseManagerPerms, ...customPerms]);
    } else if (user.isAuditor) {
      // Auditor has read-only access across requests, finances, and home statistics, plus any custom permissions
      user.permissions = normalizeList([...BASE_AUDITOR_PERMISSIONS, ...customPerms]);
    } else {
      user.permissions = normalizeList(customPerms);
    }
  }

  get isAuditorOnly(): boolean {
    if (!this.isAuditor) return false;
    if (this.isAdministrator || this.isManager || this.canManageFinances) return false;
    if (WRITE_APP_PERMISSIONS.some(perm => this.hasPermission(perm))) return false;
    return true;
  }

  hasPermission(permission: AppPermission | string): boolean {
    if (this.isAdministrator) return true;

    const normalizedTarget = normalizeLegacyFinancePermission(String(permission || ''));

    // Check explicitly granted permissions first (including custom roles + normalized legacy 'finances.view')
    if (
      (this.permissions || []).some(rawGranted => {
        const granted = normalizeLegacyFinancePermission(String(rawGranted || ''));
        return normalizedTarget === granted || normalizedTarget.startsWith(`${granted}.`);
      })
    ) {
      return true;
    }

    // Manager default fallback: strictly bounded to known non-configurations permissions
    if (this.isManager) {
      return getNonConfigAppPermissionsSet().has(String(normalizedTarget));
    }

    return false;
  }

  load(x: any): void {
    if (typeof x === 'string') {
      try {
        x = JSON.parse(x);
      } catch {
        x = {};
      }
    }
    super.load(x);
    this.userId = this.clean(x.userId, String, '')?.toLowerCase();
    const rawNick = this.clean(x.nickname, String, '')?.toLowerCase();
    const rawPref = this.clean(x.preferredUsername, String, '')?.toLowerCase();
    this.nickname = rawNick || rawPref || this.userId || '';
    this.preferredUsername = rawPref || rawNick || this.userId || '';
    this.email = this.clean(x.email, String);
    this.firstName = this.clean(x.firstName, String);
    this.lastName = this.clean(x.lastName, String);
    if (!this.firstName && !this.lastName && x.name) {
      const parts = String(x.name).trim().split(/\s+/);
      this.firstName = parts[0] || '';
      this.lastName = parts.slice(1).join(' ') || '';
    }
    this.sectionCode = this.clean(x.sectionCode, String);
    this.section = this.clean(x.section, String);
    this.country = this.clean(x.country, String);
    this.availableSections = Array.isArray(x.availableSections)
      ? x.availableSections
          .map((s: any) => ({
            code: this.clean(s?.code, String),
            name: this.clean(s?.name || s?.label, String)
          }))
          .filter((s: any) => s.code || s.name)
      : [];
    this.availableCountries = Array.isArray(x.availableCountries)
      ? x.availableCountries
          .map((c: any) => ({
            code: this.clean(c?.code, String),
            name: this.clean(c?.name || c?.label, String)
          }))
          .filter((c: any) => c.code || c.name)
      : [];
    this.avatarURL = this.clean(x.avatarURL, String);
    this.externalAvatarURL = this.clean(x.externalAvatarURL, String);
    this.roles = this.cleanArray(x.roles, String);
    this.extendedRoles = this.cleanArray(x.extendedRoles, String);
    this.lastLoginAt = this.clean(x.lastLoginAt, String);
    this.lastAccessedAt = this.clean(x.lastAccessedAt, String);
    this.tokensValidAfter = this.clean(x.tokensValidAfter, String) || undefined;
    this.isAdministrator = this.clean(x.isAdministrator, Boolean, false);
    this.isManager = this.clean(x.isManager, Boolean, false);
    this.isAuditor = this.clean(x.isAuditor, Boolean, false);
    this.canManageFinances = this.clean(x.canManageFinances, Boolean, false);
    this.permissions = Array.from(
      new Set(this.cleanArray(x.permissions, String).map(p => normalizeLegacyFinancePermission(p)))
    ) as AppPermission[];
    this.customRoleIds = this.cleanArray(x.customRoleIds, String);
    this.roleAssignmentSources = this.cleanArray(x.roleAssignmentSources, Object) as RoleAssignmentSource[];
    this.isGuest = this.clean(x.isGuest, Boolean, false);
    this.guestInvitationId = this.clean(x.guestInvitationId, String);
    this.guestPurpose = this.clean(x.guestPurpose, String);
    this.guestPosition = this.clean(x.guestPosition, String);
    this.guestPositionPresetId = this.clean(x.guestPositionPresetId, String)?.trim().slice(0, 100) || undefined;
    this.guestDefaultSourceOfFunding = this.clean(x.guestDefaultSourceOfFunding, String);
    this.guestDefaultSourceOfFundingPresetId =
      this.clean(x.guestDefaultSourceOfFundingPresetId, String)?.trim().slice(0, 100) || undefined;
    this.guestAllowedRequestTypes = this.cleanArray(x.guestAllowedRequestTypes, String);
    this.guestMaxAmount =
      x.guestMaxAmount !== undefined && x.guestMaxAmount !== null && x.guestMaxAmount !== ''
        ? Number(x.guestMaxAmount)
        : undefined;
    if (x.guestInstructions && typeof x.guestInstructions === 'object') {
      this.guestInstructions = {
        en: this.clean(x.guestInstructions.en, String),
        pl: this.clean(x.guestInstructions.pl, String)
      };
    }
    this.disabledEmailNotifications = this.cleanArray(x.disabledEmailNotifications, String);
    this.enabledEmailNotifications = this.cleanArray(x.enabledEmailNotifications, String);
    const cleanedNotifEmail = this.clean(x.notificationEmail, String)?.trim().toLowerCase();
    this.notificationEmail = cleanedNotifEmail || undefined;
    this.notificationEmailVerifiedAt = this.clean(x.notificationEmailVerifiedAt, String) || undefined;
    const cleanedPendingEmail = this.clean(x.pendingNotificationEmail, String)?.trim().toLowerCase();
    this.pendingNotificationEmail = cleanedPendingEmail || undefined;
    this.pendingNotificationEmailExpiresAt = this.clean(x.pendingNotificationEmailExpiresAt, String) || undefined;
    this.pendingNotificationEmailResendAvailableAt = this.clean(x.pendingNotificationEmailResendAvailableAt, String) || undefined;
    this.emailBlocked = x.emailBlocked !== undefined ? Boolean(x.emailBlocked) : undefined;
    this.emailBlockedUntil = this.clean(x.emailBlockedUntil, String) || undefined;
    this.notificationEmailBlocked =
      x.notificationEmailBlocked !== undefined ? Boolean(x.notificationEmailBlocked) : undefined;
    this.notificationEmailBlockedUntil = this.clean(x.notificationEmailBlockedUntil, String) || undefined;
    const hasMultipleSections = (this.availableSections?.length || 0) > 1;
    this.primarySectionChosen = this.clean(
      x.primarySectionChosen !== undefined ? x.primarySectionChosen : !hasMultipleSections,
      Boolean,
      !hasMultipleSections
    );

    this.defaultBankDetails = normalizeUserBankDetails(x.defaultBankDetails);
  }

  isEmailNotificationEnabled(templateType: string): boolean {
    if (DEFAULT_DISABLED_EMAIL_NOTIFICATIONS.includes(templateType as any)) {
      return (this.enabledEmailNotifications || []).includes(templateType);
    }
    return !(this.disabledEmailNotifications || []).includes(templateType);
  }

  /**
   * Returns the effective email address for system notifications.
   * Non-guest users with a verified custom notificationEmail receive notifications there;
   * otherwise falls back to the ESN Accounts / invitation email.
   */
  getNotificationEmail(): string {
    return resolveUserNotificationEmail(this);
  }

  /**
   * Whether the currently active delivery email (custom notificationEmail if set for non-guests,
   * otherwise primary email) is currently flagged on the SES bounce blocklist.
   */
  isActiveNotificationEmailBlocked(): boolean {
    if (!this.isGuest && this.notificationEmail) {
      return Boolean(this.notificationEmailBlocked);
    }
    return Boolean(this.emailBlocked);
  }

  getActiveNotificationEmailBlockedUntil(): string | undefined {
    if (!this.isGuest && this.notificationEmail) {
      return this.notificationEmailBlockedUntil;
    }
    return this.emailBlockedUntil;
  }

  getDisplayName(): string {
    const parts = [this.firstName, this.lastName].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
    if ((this as any).name) return (this as any).name;
    return this.nickname || this.preferredUsername || this.userId || '';
  }

  /**
   * Formats an ESN Accounts profile URL from a handle, username, or existing URL.
   * Removes underscores (_) and dots (.) to match Drupal account profile routing
   * (e.g. aleksander_szaforski -> aleksanderszaforski, t.ossowski -> tossowski).
   */
  static formatAccountsUrl(handleOrUrl?: string): string {
    if (!handleOrUrl) return 'https://accounts.esn.org';
    let handle = String(handleOrUrl).replace(/^@/, '').trim();
    const urlMatch = handle.match(/accounts\.esn\.org\/user\/([^/?#]+)/i);
    if (urlMatch) {
      handle = decodeURIComponent(urlMatch[1]);
    }
    const cleanHandle = handle.replace(/[._]/g, '');
    return cleanHandle
      ? `https://accounts.esn.org/user/${encodeURIComponent(cleanHandle)}`
      : 'https://accounts.esn.org';
  }

  getAccountsProfileURL(): string {
    const handle = this.preferredUsername || this.nickname || this.userId;
    return User.formatAccountsUrl(handle);
  }

  getSectionOrCountry(): string {
    const section = (this.section || this.sectionCode || '').trim();
    if (section && section !== 'undefined') {
      return section;
    }
    const country = (this.country || '').trim();
    if (country && country !== 'undefined') {
      return country;
    }
    return '';
  }

  getOrigin(displayOption: UsersOriginDisplayOptions = UsersOriginDisplayOptions.BOTH): string | null {
    return getUserOrigin(this, displayOption);
  }
}

export const resolveUserNotificationEmail = (
  user?: { email?: string; notificationEmail?: string; isGuest?: boolean } | null,
  fallbackEmail?: string
): string => {
  if (user && !user.isGuest) {
    const custom = typeof user.notificationEmail === 'string' ? user.notificationEmail.trim() : '';
    if (custom && custom.includes('@')) {
      return custom;
    }
  }
  const primary = typeof user?.email === 'string' ? user.email.trim() : '';
  if (primary && primary.includes('@')) {
    return primary;
  }
  const fallback = typeof fallbackEmail === 'string' ? fallbackEmail.trim() : '';
  return fallback && fallback.includes('@') ? fallback : '';
};

export const getUserOrigin = (
  user: { country?: string; section?: string },
  displayOption: UsersOriginDisplayOptions
): string | null => {
  const isUnknown = (val?: string) => !val || val.trim().toLowerCase() === 'unknown';
  const cleanCountry = isUnknown(user?.country) ? null : user.country?.trim();
  const cleanSection = isUnknown(user?.section) ? null : user.section?.trim();

  if (displayOption === UsersOriginDisplayOptions.COUNTRY) return cleanCountry || null;
  if (displayOption === UsersOriginDisplayOptions.SECTION) return cleanSection || null;
  if (displayOption === UsersOriginDisplayOptions.BOTH) {
    if (cleanCountry && cleanSection) {
      if (cleanCountry === cleanSection) return cleanSection;
      return `${cleanCountry} - ${cleanSection}`;
    }
    return cleanSection || cleanCountry || null;
  }
  return null;
};
