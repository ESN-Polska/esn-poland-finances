import { Component, Input, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { AlertController, IonicModule, ModalController, ToastController } from '@ionic/angular';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AppPermission, EmailTemplateTypes } from '@models/configurations.model';
import { FinancialRequest, RequestStatus } from '@models/financial-request.model';
import { getUserBankAccounts, User, UserDefaultBankAccount, UserSavedBankAccount } from '@models/user.model';
import { AppService } from '@app/app.service';
import { UsersService } from '@app/common/users.service';
import { RequestsService } from '@app/services/requests.service';
import { AppDatePipe } from '@app/pipes/app-date.pipe';
import { formatIbanDisplay } from '@app/utils/bank-utils';
import { copyTextToClipboard } from '@app/utils/clipboard-utils';
import { EMAIL_NOTIFICATION_PREFERENCE_ITEMS } from '@app/utils/email-notification-utils';

export interface UserNotificationPreferenceItem {
  type: EmailTemplateTypes;
  titleKey: string;
  icon: string;
  colorClass: string;
  enabled: boolean;
  defaultEnabled: boolean;
  isCustomized: boolean;
}

export interface RequestUsedBankAccount {
  key: string;
  currency: 'PLN' | 'EUR';
  accountType: 'DOMESTIC' | 'INTERNATIONAL';
  accountHolderName?: string;
  accountHolderAddress?: string;
  iban: string;
  swiftBic?: string;
  requestsCount: number;
  matchesProfileDefault: boolean;
}

@Component({
  standalone: true,
  imports: [CommonModule, IonicModule, TranslateModule, AppDatePipe],
  selector: 'app-user-details-modal',
  templateUrl: './userDetailsModal.component.html',
  styleUrls: ['./userDetailsModal.component.scss']
})
export class UserDetailsModalComponent implements OnInit {
  @Input() user!: User;
  @Input() isSuspended = false;
  @Input() canSuspend = false;
  @Input() canRestore = false;
  @Input() roleSources: User['roleAssignmentSources'] = [];

  public displayUser!: User;
  public avatarError = false;
  public isLoadingDetails = false;
  public isResettingNotificationEmail = false;
  public isUnblockingEmail = false;
  public isLoadingRequests = false;
  public requestsAccessDenied = false;
  public requestsLoadError = false;
  public submittedRequests: FinancialRequest[] = [];
  public selectedRequestStatus: 'ALL' | RequestStatus = 'ALL';

  public readonly statusOrder: RequestStatus[] = [
    'SUBMITTED',
    'IN_REVIEW',
    'CHANGES_REQUESTED',
    'APPROVED',
    'PAID',
    'REJECTED'
  ];

  constructor(
    private modalCtrl: ModalController,
    private alertCtrl: AlertController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private usersService: UsersService,
    private requestsService: RequestsService,
    public app: AppService
  ) {}

  public async ngOnInit(): Promise<void> {
    this.displayUser = new User(this.user);
    if ((this.user as any)?.isUnregistered) {
      (this.displayUser as any).isUnregistered = true;
    }
    if (!this.displayUser.roleAssignmentSources?.length && this.roleSources?.length) {
      this.displayUser.roleAssignmentSources = [...this.roleSources];
    }
    if (this.app.configurations && ((this.app.configurations as any)?._hasRoleDefinitions || this.displayUser.isGuest)) {
      User.applyConfigurationPermissions(this.displayUser, this.app.configurations);
    }

    await this.loadData();
  }

  public async loadData(): Promise<void> {
    const targetId = this.displayUser?.userId || this.displayUser?.nickname || this.displayUser?.preferredUsername;
    if (!targetId) return;

    this.isLoadingDetails = !this.isUnregistered;
    this.isLoadingRequests = true;
    this.requestsAccessDenied = false;
    this.requestsLoadError = false;

    const userPromise = !this.isUnregistered
      ? this.usersService.getById(targetId).catch(() => null)
      : Promise.resolve(null);

    const requestsPromise = this.requestsService.getRequestsByUser(targetId).catch(err => {
      console.error('Failed to load user requests', err);
      return { requests: [] as FinancialRequest[], error: true };
    });

    const [freshUser, requestsResult] = await Promise.all([userPromise, requestsPromise]);

    if (freshUser) {
      const existingSources = this.displayUser.roleAssignmentSources || this.roleSources || [];
      if (!freshUser.roleAssignmentSources?.length && existingSources.length) {
        freshUser.roleAssignmentSources = [...existingSources];
      }
      if (this.app.configurations && ((this.app.configurations as any)?._hasRoleDefinitions || freshUser.isGuest)) {
        User.applyConfigurationPermissions(freshUser, this.app.configurations);
      }
      this.displayUser = freshUser;
    }
    this.isLoadingDetails = false;

    if ((requestsResult as any)?.error) {
      this.requestsLoadError = true;
      this.submittedRequests = [];
    } else if ((requestsResult as any)?.accessDenied) {
      this.requestsAccessDenied = true;
      this.submittedRequests = [];
    } else {
      this.submittedRequests = (requestsResult as { requests: FinancialRequest[] })?.requests || [];
    }
    this.isLoadingRequests = false;
  }

  public get isUnregistered(): boolean {
    return Boolean((this.displayUser as any)?.isUnregistered);
  }

  public get displayName(): string {
    if (!this.displayUser) return '';
    const name = this.displayUser.getDisplayName();
    if (name && name !== this.displayUser.userId) return name;
    return this.displayUser.nickname || this.displayUser.preferredUsername || this.displayUser.userId || '';
  }

  public get initials(): string {
    if (!this.displayUser) return '?';
    const first = (
      this.displayUser.firstName?.[0] ||
      this.displayUser.nickname?.[0] ||
      this.displayUser.preferredUsername?.[0] ||
      this.displayUser.userId?.[0] ||
      ''
    ).toUpperCase();
    const last = (this.displayUser.lastName?.[0] || '').toUpperCase();
    return `${first}${last}`.trim() || first || '?';
  }

  public get userRoles(): Array<{ key: string; name: string; title?: string }> {
    return this.app.getUserRoles(this.displayUser, false);
  }

  public get effectiveRoleSources(): User['roleAssignmentSources'] {
    return (this.displayUser?.roleAssignmentSources?.length
      ? this.displayUser.roleAssignmentSources
      : this.roleSources) || [];
  }

  public get esnRoles(): string[] {
    if (!this.displayUser) return [];
    const ext = this.displayUser.extendedRoles || [];
    const base = this.displayUser.roles || [];
    return ext.length > 0 ? ext : base;
  }

  public get notificationPreferences(): UserNotificationPreferenceItem[] {
    if (!this.displayUser || this.isUnregistered) return [];
    return EMAIL_NOTIFICATION_PREFERENCE_ITEMS.filter(item => {
      if (!item.requiredPermission) return true;
      return this.displayUser.hasPermission(item.requiredPermission);
    }).map(item => {
      const enabled = this.displayUser.isEmailNotificationEnabled(item.type);
      const defaultEnabled = !item.defaultDisabled;
      return {
        type: item.type,
        titleKey: item.titleKey,
        icon: item.icon,
        colorClass: item.colorClass,
        enabled,
        defaultEnabled,
        isCustomized: enabled !== defaultEnabled
      };
    });
  }

  public get enabledNotificationPreferencesCount(): number {
    return this.notificationPreferences.filter(item => item.enabled).length;
  }

  public get profileBankAccounts(): UserSavedBankAccount[] {
    return getUserBankAccounts(this.displayUser?.defaultBankDetails);
  }

  public get profileBankAccountColumns(): Array<{ currency: 'PLN' | 'EUR'; accounts: UserSavedBankAccount[] }> {
    const cols: Array<{ currency: 'PLN' | 'EUR'; accounts: UserSavedBankAccount[] }> = [];
    const pln = getUserBankAccounts(this.displayUser?.defaultBankDetails, 'PLN');
    const eur = getUserBankAccounts(this.displayUser?.defaultBankDetails, 'EUR');
    if (pln.length > 0) cols.push({ currency: 'PLN', accounts: pln });
    if (eur.length > 0) cols.push({ currency: 'EUR', accounts: eur });
    return cols;
  }

  public get hasProfileBankAccounts(): boolean {
    return this.profileBankAccounts.length > 0;
  }

  public get requestUsedBankAccounts(): RequestUsedBankAccount[] {
    if (!this.submittedRequests.length) return [];

    const normalizeIban = (val?: string) => (val || '').replace(/\s+/g, '').toUpperCase();
    const profileSavedKeys = new Set(
      this.profileBankAccounts
        .map(a => {
          const norm = normalizeIban(a.iban);
          return norm ? `${a.currency}::${norm}` : '';
        })
        .filter(Boolean)
    );

    const map = new Map<string, RequestUsedBankAccount>();

    const addAccount = (
      currency: 'PLN' | 'EUR',
      iban?: string,
      holder?: string,
      address?: string,
      swift?: string
    ) => {
      const norm = normalizeIban(iban);
      if (!norm) return;
      const key = `${currency}::${norm}`;
      if (profileSavedKeys.has(key)) return;
      const existing = map.get(key);
      if (existing) {
        existing.requestsCount += 1;
        if (!existing.accountHolderName && holder) existing.accountHolderName = holder;
        if (!existing.accountHolderAddress && address) existing.accountHolderAddress = address;
        if (!existing.swiftBic && swift) existing.swiftBic = swift;
        return;
      }

      const accountType: 'DOMESTIC' | 'INTERNATIONAL' =
        swift || (/^[A-Z]{2}/.test(norm) && !norm.startsWith('PL')) ? 'INTERNATIONAL' : 'DOMESTIC';

      map.set(key, {
        key,
        currency,
        accountType,
        accountHolderName: holder || undefined,
        accountHolderAddress: address || undefined,
        iban: iban || norm,
        swiftBic: swift || undefined,
        requestsCount: 1,
        matchesProfileDefault: false
      });
    };

    for (const req of this.submittedRequests) {
      if (req.requestType === 'INVOICE_TO_PAY') continue;
      if (req.iban) {
        const primaryCurrency: 'PLN' | 'EUR' =
          !req.isMixedCurrency?.() && (req.currency || '').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
        addAccount(
          primaryCurrency,
          req.iban,
          req.accountHolderName,
          req.accountHolderAddress,
          req.swiftBic
        );
      }
      if (req.ibanEUR && req.isMixedCurrency?.()) {
        addAccount(
          'EUR',
          req.ibanEUR,
          req.accountHolderNameEUR,
          req.accountHolderAddressEUR,
          req.swiftBicEUR
        );
      }
    }

    return Array.from(map.values());
  }

  public get availableStatusFilters(): Array<{ status: 'ALL' | RequestStatus; count: number }> {
    const items: Array<{ status: 'ALL' | RequestStatus; count: number }> = [
      { status: 'ALL', count: this.submittedRequests.length }
    ];
    for (const st of this.statusOrder) {
      const count = this.submittedRequests.filter(r => r.status === st).length;
      if (count > 0) {
        items.push({ status: st, count });
      }
    }
    return items;
  }

  public get filteredRequests(): FinancialRequest[] {
    if (this.selectedRequestStatus === 'ALL') {
      return this.submittedRequests;
    }
    return this.submittedRequests.filter(r => r.status === this.selectedRequestStatus);
  }

  public get totalSubmittedPln(): number {
    return this.submittedRequests
      .filter(r => r.status !== 'REJECTED')
      .reduce((sum, r) => sum + r.getGrossAmountPLN(), 0);
  }

  public get totalSubmittedEur(): number {
    return this.submittedRequests
      .filter(r => r.status !== 'REJECTED')
      .reduce((sum, r) => sum + r.getGrossAmountEUR(), 0);
  }

  public get paidRequestsCount(): number {
    return this.submittedRequests.filter(r => r.status === 'PAID').length;
  }

  public getAccountType(acc: UserDefaultBankAccount): 'DOMESTIC' | 'INTERNATIONAL' {
    if (acc.accountType === 'DOMESTIC' || acc.accountType === 'INTERNATIONAL') {
      return acc.accountType;
    }
    const clean = (acc.iban || '').trim().toUpperCase();
    if (acc.swiftBic || (/^[A-Z]{2}/.test(clean) && !clean.startsWith('PL'))) {
      return 'INTERNATIONAL';
    }
    return 'DOMESTIC';
  }

  public formatAccount(iban?: string, accountType?: 'DOMESTIC' | 'INTERNATIONAL', swiftBic?: string): string {
    if (!iban) return '—';
    const isDomestic = accountType ? accountType === 'DOMESTIC' : !swiftBic;
    return formatIbanDisplay(iban, isDomestic);
  }

  public getLastLoginLabel(ts?: string): string {
    if (!ts) return this.translate.instant('CONFIGURATIONS.NEVER');
    return this.app.formatDate(ts, { includeTime: true });
  }

  public async copyValue(value?: string): Promise<void> {
    if (!value) return;
    const copied = await copyTextToClipboard(value);
    if (!copied) return;
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('COMMON.COPY_SUCCESS'),
      duration: 1800,
      color: 'success',
      position: 'bottom'
    });
    await toast.present();
  }

  public openAccountsProfile(): void {
    this.app.openAccountsProfile(this.displayUser);
  }

  public async openRequest(req: FinancialRequest): Promise<void> {
    if (!req?.requestId) return;
    await this.modalCtrl.dismiss();
    const parts = req.requestId.split('/');
    if (parts.length === 2) {
      await this.app.goTo(['/t/requests/view', parts[1], parts[0]]);
    } else {
      await this.app.goTo(['/t/requests/view', encodeURIComponent(req.requestId)]);
    }
  }

  public get canManageNotificationEmailAdminActions(): boolean {
    const caller = this.app.currentUser;
    if (!caller || caller.isGuest || caller.isAuditorOnly || this.isUnregistered) return false;
    return Boolean(caller.isAdministrator || caller.hasPermission(AppPermission.CONFIGURATIONS.USERS));
  }

  public get canResetNotificationEmail(): boolean {
    return this.canManageNotificationEmailAdminActions && Boolean(this.displayUser?.notificationEmail);
  }

  public async confirmUnblockEmail(target: 'PRIMARY' | 'NOTIFICATION'): Promise<void> {
    if (!this.canManageNotificationEmailAdminActions || this.isUnblockingEmail) return;
    const targetId = this.displayUser?.userId;
    const email = target === 'NOTIFICATION' ? this.displayUser?.notificationEmail : this.displayUser?.email;
    if (!targetId || !email) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.USER_DETAILS.UNBLOCK_EMAIL_TITLE'),
      message: this.translate.instant('CONFIGURATIONS.USER_DETAILS.UNBLOCK_EMAIL_CONFIRM', { email }),
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        },
        {
          text: this.translate.instant('CONFIGURATIONS.USER_DETAILS.UNBLOCK_EMAIL_BTN'),
          handler: () => {
            void this.executeUnblockEmail(targetId, target);
          }
        }
      ]
    });
    await alert.present();
  }

  private async executeUnblockEmail(userId: string, target: 'PRIMARY' | 'NOTIFICATION'): Promise<void> {
    this.isUnblockingEmail = true;
    try {
      const updatedUser = await this.usersService.unblockUserEmail(userId, target);
      if (updatedUser) {
        const existingSources = this.displayUser.roleAssignmentSources || this.roleSources || [];
        if (!updatedUser.roleAssignmentSources?.length && existingSources.length) {
          updatedUser.roleAssignmentSources = [...existingSources];
        }
        if (this.app.configurations && ((this.app.configurations as any)?._hasRoleDefinitions || updatedUser.isGuest)) {
          User.applyConfigurationPermissions(updatedUser, this.app.configurations);
        }
        this.displayUser = updatedUser;
        if (this.app.currentUser?.userId?.toLowerCase() === updatedUser.userId?.toLowerCase()) {
          await this.app.updateCurrentUserRecord(updatedUser);
        }
      } else {
        if (target === 'NOTIFICATION') {
          this.displayUser.notificationEmailBlocked = false;
          this.displayUser.notificationEmailBlockedUntil = undefined;
        } else {
          this.displayUser.emailBlocked = false;
          this.displayUser.emailBlockedUntil = undefined;
        }
      }
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.USER_DETAILS.UNBLOCK_EMAIL_SUCCESS'),
        duration: 2500,
        color: 'success',
        position: 'bottom'
      });
      await toast.present();
    } catch (err) {
      console.error('Failed to unblock user email', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 2500,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    } finally {
      this.isUnblockingEmail = false;
    }
  }

  public async confirmResetNotificationEmail(): Promise<void> {
    if (!this.canResetNotificationEmail || this.isResettingNotificationEmail) return;
    const targetId = this.displayUser?.userId;
    if (!targetId) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.USER_DETAILS.RESET_NOTIFICATION_EMAIL_TITLE'),
      message: this.translate.instant('CONFIGURATIONS.USER_DETAILS.RESET_NOTIFICATION_EMAIL_CONFIRM', {
        user: this.displayName,
        email: this.displayUser.email || ''
      }),
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        },
        {
          text: this.translate.instant('PROFILE.NOTIFICATION_EMAIL_RESET_BTN'),
          role: 'destructive',
          handler: () => {
            void this.executeResetNotificationEmail(targetId);
          }
        }
      ]
    });
    await alert.present();
  }

  private async executeResetNotificationEmail(userId: string): Promise<void> {
    this.isResettingNotificationEmail = true;
    try {
      const lang: 'pl' | 'en' = this.app.currentLanguage === 'en' ? 'en' : 'pl';
      const updatedUser = await this.usersService.resetNotificationEmail(userId, lang);
      if (updatedUser) {
        const existingSources = this.displayUser.roleAssignmentSources || this.roleSources || [];
        if (!updatedUser.roleAssignmentSources?.length && existingSources.length) {
          updatedUser.roleAssignmentSources = [...existingSources];
        }
        if (this.app.configurations && ((this.app.configurations as any)?._hasRoleDefinitions || updatedUser.isGuest)) {
          User.applyConfigurationPermissions(updatedUser, this.app.configurations);
        }
        this.displayUser = updatedUser;
        if (this.app.currentUser?.userId?.toLowerCase() === updatedUser.userId?.toLowerCase()) {
          await this.app.updateCurrentUserRecord(updatedUser);
        }
      } else {
        this.displayUser.notificationEmail = undefined;
        this.displayUser.notificationEmailVerifiedAt = undefined;
      }
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.USER_DETAILS.RESET_NOTIFICATION_EMAIL_SUCCESS'),
        duration: 2500,
        color: 'success',
        position: 'bottom'
      });
      await toast.present();
    } catch (err) {
      console.error('Failed to reset user notification email', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 2500,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    } finally {
      this.isResettingNotificationEmail = false;
    }
  }

  public triggerAction(action: 'suspend' | 'restore'): void {
    this.modalCtrl.dismiss({ action, user: this.displayUser });
  }

  public close(): void {
    this.modalCtrl.dismiss();
  }
}
