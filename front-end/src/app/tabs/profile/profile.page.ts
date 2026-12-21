import { Component, OnDestroy, OnInit } from '@angular/core';
import { ActionSheetController, AlertController, ModalController, ToastController, ViewWillEnter } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { EmailTemplateTypes } from '@models/configurations.model';
import {
  EMAIL_NOTIFICATION_PREFERENCE_ITEMS,
  EmailNotificationPreferenceConfig
} from '../../utils/email-notification-utils';
import {
  BankAccountCurrency,
  getUserBankAccounts,
  MAX_SAVED_BANK_ACCOUNTS,
  User,
  UserSavedBankAccount
} from '@models/user.model';
import { AppService } from '../../app.service';
import { UsersService } from '../../common/users.service';
import { copyTextToClipboard } from '../../utils/clipboard-utils';
import {
  formatIban,
  getAccountIbanSuffix
} from '../../utils/bank-utils';
import { BankAccountModalComponent } from './bankAccountModal.component';

@Component({
  selector: 'app-profile-tab',
  templateUrl: './profile.page.html',
  styleUrls: ['./profile.page.scss']
})
export class ProfilePage implements OnInit, OnDestroy, ViewWillEnter {
  public get user(): User | null {
    return this.app.currentUser;
  }
  public avatarError = false;

  public get userRoles(): Array<{ key: string; name: string; title?: string }> {
    return this.app.getUserRoles(this.user, false);
  }

  public get profileDetailsCount(): number {
    if (!this.user) return 0;
    let count = 0;
    if (this.user.email) count++;
    if (this.user.country && !this.user.isGuest) count++;
    if (
      !this.user.isGuest &&
      (this.user.section || (this.user.availableSections && this.user.availableSections.length > 0))
    ) {
      count++;
    }
    return count;
  }

  public get hasProfileDetails(): boolean {
    return this.profileDetailsCount > 0;
  }

  public activeCurrencyTab: BankAccountCurrency = 'PLN';
  public savedAccounts: UserSavedBankAccount[] = [];
  public readonly maxSavedBankAccounts = MAX_SAVED_BANK_ACCOUNTS;

  public isSaving = false;

  public get plnAccounts(): UserSavedBankAccount[] {
    return this.savedAccounts.filter(a => a.currency === 'PLN');
  }

  public get eurAccounts(): UserSavedBankAccount[] {
    return this.savedAccounts.filter(a => a.currency === 'EUR');
  }

  public get activeAccounts(): UserSavedBankAccount[] {
    return this.activeCurrencyTab === 'PLN' ? this.plnAccounts : this.eurAccounts;
  }

  public get canAddMoreAccounts(): boolean {
    return this.savedAccounts.length < this.maxSavedBankAccounts;
  }

  public disabledEmailNotifications: string[] = [];
  public enabledEmailNotifications: string[] = [];
  public isSavingNotifications = false;

  // Custom notification email override & OTP verification state
  public isEditingNotificationEmail = false;
  public notificationEmailInput = '';
  public verificationCodeInput = '';
  public isProcessingNotificationEmail = false;
  public notificationEmailError = '';
  public resendCooldownSeconds = 0;
  private resendTimerId: ReturnType<typeof setInterval> | null = null;

  public get canOverrideNotificationEmail(): boolean {
    return Boolean(this.user && !this.user.isGuest);
  }

  public get hasCustomNotificationEmail(): boolean {
    return Boolean(this.user && !this.user.isGuest && this.user.notificationEmail);
  }

  public get effectiveNotificationEmail(): string {
    if (!this.user) return '';
    return this.user.getNotificationEmail();
  }

  public get isActiveNotificationEmailBlocked(): boolean {
    return Boolean(this.user?.isActiveNotificationEmailBlocked());
  }

  public get activeNotificationEmailBlockedUntilLabel(): string {
    const ts = this.user?.getActiveNotificationEmailBlockedUntil();
    if (!ts) return '';
    return this.app.formatDate(ts, { includeTime: false });
  }

  public get hasPendingNotificationEmail(): boolean {
    if (!this.user || this.user.isGuest || !this.user.pendingNotificationEmail) {
      return false;
    }
    if (this.user.pendingNotificationEmailExpiresAt) {
      const expMs = new Date(this.user.pendingNotificationEmailExpiresAt).getTime();
      if (!Number.isNaN(expMs) && Date.now() > expMs) {
        return false;
      }
    }
    return true;
  }

  public readonly allNotificationTypes: ReadonlyArray<EmailNotificationPreferenceConfig> =
    EMAIL_NOTIFICATION_PREFERENCE_ITEMS;

  public get notificationTypes(): EmailNotificationPreferenceConfig[] {
    return this.allNotificationTypes.filter(item => {
      if (!item.requiredPermission) return true;
      return this.user?.hasPermission(item.requiredPermission) ?? false;
    });
  }

  constructor(
    public app: AppService,
    private usersService: UsersService,
    private actionSheetCtrl: ActionSheetController,
    private alertCtrl: AlertController,
    private toastCtrl: ToastController,
    private modalCtrl: ModalController,
    private translate: TranslateService
  ) {}

  public get supportEmail(): string {
    return this.app.configurations?.supportEmail?.trim() || '';
  }

  public async openSupportContact(): Promise<void> {
    const email = this.supportEmail;
    if (!email) return;

    const actionSheet = await this.actionSheetCtrl.create({
      header: this.translate.instant('SUPPORT.TITLE'),
      subHeader: email,
      buttons: [
        {
          text: this.translate.instant('SUPPORT.ACTION_SEND'),
          icon: 'mail-outline',
          handler: () => {
            const appTitle =
              this.app.configurations?.getAppTitle(this.app.currentLanguage) || 'ESN Poland Finances';
            const handle = this.user?.nickname || this.user?.preferredUsername || this.user?.userId;
            const userIdentifier = this.user ? `${this.user.getDisplayName()}${handle ? ` (${handle})` : ''}` : 'User';
            const subject = encodeURIComponent(`[${appTitle}] Support Request - ${userIdentifier}`);
            window.location.href = `mailto:${email}?subject=${subject}`;
          }
        },
        {
          text: this.translate.instant('SUPPORT.ACTION_COPY'),
          icon: 'copy-outline',
          handler: () => {
            void copyTextToClipboard(email).then(() => {
              this.showToast('SUPPORT.EMAIL_COPIED', 'success');
            });
          }
        },
        {
          text: this.translate.instant('COMMON.CANCEL'),
          icon: 'close-outline',
          role: 'cancel'
        }
      ]
    });
    await actionSheet.present();
  }

  public async openCredits(): Promise<void> {
    const { CreditsPage } = await import('../credits/credits.page');
    const modal = await this.modalCtrl.create({ component: CreditsPage, cssClass: 'creditsModal' });
    await modal.present();
  }

  public openAccountsProfile(identifier?: string | User): void {
    this.app.openAccountsProfile(identifier || this.user);
  }

  private populateBankDetails(saved: any): void {
    this.savedAccounts = getUserBankAccounts(saved);
  }

  public async ngOnInit(): Promise<void> {
    await this.loadProfileData();
  }

  public ngOnDestroy(): void {
    this.stopResendCooldownTimer();
  }

  public async ionViewWillEnter(): Promise<void> {
    await this.loadProfileData();
  }

  public async loadProfileData(): Promise<void> {
    this.savedAccounts = [];
    this.disabledEmailNotifications = [];
    this.enabledEmailNotifications = [];

    if (this.user?.defaultBankDetails) {
      this.populateBankDetails(this.user.defaultBankDetails);
    } else {
      const saved = await this.app.getDefaultBankDetails();
      if (saved) {
        this.populateBankDetails(saved);
      }
    }

    if (this.user) {
      if (this.user.disabledEmailNotifications) {
        this.disabledEmailNotifications = [...this.user.disabledEmailNotifications];
      }
      if (this.user.enabledEmailNotifications) {
        this.enabledEmailNotifications = [...this.user.enabledEmailNotifications];
      }
      if (this.user.userId) {
        this.syncResendCooldown();
        this.usersService.getById(this.user.userId).then(freshUser => {
          if (freshUser) {
            if (freshUser.disabledEmailNotifications) {
              this.disabledEmailNotifications = [...freshUser.disabledEmailNotifications];
            }
            if (freshUser.enabledEmailNotifications) {
              this.enabledEmailNotifications = [...freshUser.enabledEmailNotifications];
            }
            this.populateBankDetails(freshUser.defaultBankDetails);
            void this.app.updateCurrentUserRecord(freshUser).then(() => {
              this.syncResendCooldown();
            });
          }
        }).catch(() => {});
      }
    }
  }

  public isNotificationEnabled(type: EmailTemplateTypes): boolean {
    const item = this.allNotificationTypes.find(n => n.type === type);
    if (item?.defaultDisabled) {
      return this.enabledEmailNotifications.includes(type);
    }
    return !this.disabledEmailNotifications.includes(type);
  }

  public async onNotificationToggle(type: EmailTemplateTypes, enabled: boolean): Promise<void> {
    const item = this.allNotificationTypes.find(n => n.type === type);
    if (item?.defaultDisabled) {
      let nextEnabled: string[];
      if (enabled) {
        nextEnabled = Array.from(new Set([...this.enabledEmailNotifications, type]));
      } else {
        nextEnabled = this.enabledEmailNotifications.filter(t => t !== type);
      }

      if (JSON.stringify(nextEnabled.slice().sort()) === JSON.stringify(this.enabledEmailNotifications.slice().sort())) {
        return;
      }

      await this.persistNotificationPreferences(this.disabledEmailNotifications, nextEnabled);
    } else {
      const currentlyDisabled = [...this.disabledEmailNotifications];
      let nextDisabled: string[];
      if (enabled) {
        nextDisabled = currentlyDisabled.filter(t => t !== type);
      } else {
        if (!currentlyDisabled.includes(type)) {
          nextDisabled = [...currentlyDisabled, type];
        } else {
          nextDisabled = currentlyDisabled;
        }
      }

      if (JSON.stringify(nextDisabled.slice().sort()) === JSON.stringify(currentlyDisabled.slice().sort())) {
        return;
      }

      await this.persistNotificationPreferences(nextDisabled, this.enabledEmailNotifications);
    }
  }

  public async setAllNotifications(enabled: boolean): Promise<void> {
    if (this.isSavingNotifications) return;
    const visibleTypes = this.notificationTypes;
    const visibleDefaultEnabled = visibleTypes.filter(n => !n.defaultDisabled).map(n => n.type);
    const visibleDefaultDisabled = visibleTypes.filter(n => n.defaultDisabled).map(n => n.type);

    let nextDisabled: string[];
    let nextEnabled: string[];

    if (enabled) {
      nextDisabled = this.disabledEmailNotifications.filter(t => !visibleDefaultEnabled.includes(t as any));
      nextEnabled = Array.from(new Set([...this.enabledEmailNotifications, ...visibleDefaultDisabled]));
    } else {
      nextDisabled = Array.from(new Set([...this.disabledEmailNotifications, ...visibleDefaultEnabled]));
      nextEnabled = this.enabledEmailNotifications.filter(t => !visibleDefaultDisabled.includes(t as any));
    }

    if (
      JSON.stringify(nextDisabled.slice().sort()) === JSON.stringify(this.disabledEmailNotifications.slice().sort()) &&
      JSON.stringify(nextEnabled.slice().sort()) === JSON.stringify(this.enabledEmailNotifications.slice().sort())
    ) {
      return;
    }

    await this.persistNotificationPreferences(nextDisabled, nextEnabled);
  }

  private async persistNotificationPreferences(nextDisabled: string[], nextEnabled: string[]): Promise<void> {
    const userId = this.user?.userId;
    if (!userId) return;

    const previousDisabled = [...this.disabledEmailNotifications];
    const previousEnabled = [...this.enabledEmailNotifications];
    this.disabledEmailNotifications = nextDisabled;
    this.enabledEmailNotifications = nextEnabled;
    this.isSavingNotifications = true;

    try {
      await this.usersService.updateNotificationPreferences(userId, nextDisabled, nextEnabled);
      if (this.user) {
        this.user.disabledEmailNotifications = nextDisabled;
        this.user.enabledEmailNotifications = nextEnabled;
      }
      await this.showToast('PROFILE.NOTIFICATIONS_SAVED', 'success');
    } catch (err) {
      console.error('Failed to update email notification preferences', err);
      this.disabledEmailNotifications = previousDisabled;
      this.enabledEmailNotifications = previousEnabled;
      await this.showToast('PROFILE.NOTIFICATIONS_SAVE_FAILED', 'danger');
    } finally {
      this.isSavingNotifications = false;
    }
  }

  public getAccountType(account: UserSavedBankAccount): 'DOMESTIC' | 'INTERNATIONAL' {
    if (account.accountType === 'DOMESTIC' || account.accountType === 'INTERNATIONAL') {
      return account.accountType;
    }
    const cleanIban = (account.iban || '').replace(/\s+/g, '').toUpperCase();
    return account.swiftBic || (/^[A-Z]{2}/.test(cleanIban) && !cleanIban.startsWith('PL'))
      ? 'INTERNATIONAL'
      : 'DOMESTIC';
  }

  public formatAccountIban(account: UserSavedBankAccount): string {
    return formatIban(account.iban || '', this.getAccountType(account));
  }

  public getAccountDisplayTitle(account: UserSavedBankAccount): string {
    if (account.label?.trim()) {
      return account.label.trim();
    }
    if (account.accountHolderName?.trim()) {
      return account.accountHolderName.trim();
    }
    const base = this.translate.instant(account.currency === 'EUR' ? 'PROFILE.EUR_ACCOUNT' : 'PROFILE.PLN_ACCOUNT');
    const suffix = getAccountIbanSuffix(account.iban);
    return suffix ? `${base} (${suffix})` : base;
  }

  public async openAddAccountModal(currency?: BankAccountCurrency): Promise<void> {
    if (this.isSaving) return;
    if (!this.canAddMoreAccounts) {
      await this.showToast('PROFILE.BANK_ACCOUNTS_LIMIT_REACHED', 'warning');
      return;
    }

    const targetCurrency = currency || this.activeCurrencyTab;
    const modal = await this.modalCtrl.create({
      component: BankAccountModalComponent,
      componentProps: {
        currency: targetCurrency,
        defaultHolderName: this.user?.getDisplayName() || '',
        isFirstForCurrency: (targetCurrency === 'PLN' ? this.plnAccounts.length : this.eurAccounts.length) === 0,
        existingCountByCurrency: {
          PLN: this.plnAccounts.length,
          EUR: this.eurAccounts.length
        }
      }
    });
    await modal.present();

    const { data, role } = await modal.onDidDismiss();
    if (role !== 'save' || !data?.account) return;

    const newAccount: UserSavedBankAccount = data.account;
    const nextAccounts = this.savedAccounts.map(acc =>
      newAccount.isDefault && acc.currency === newAccount.currency
        ? { ...acc, isDefault: false }
        : { ...acc }
    );
    nextAccounts.push(newAccount);

    this.activeCurrencyTab = newAccount.currency;
    await this.persistBankAccounts(nextAccounts, 'PROFILE.BANK_ACCOUNT_ADDED');
  }

  public async openEditAccountModal(account: UserSavedBankAccount): Promise<void> {
    if (this.isSaving) return;

    const modal = await this.modalCtrl.create({
      component: BankAccountModalComponent,
      componentProps: {
        currency: account.currency,
        account: { ...account },
        defaultHolderName: this.user?.getDisplayName() || '',
        isFirstForCurrency: false,
        existingCountByCurrency: {
          PLN: this.plnAccounts.length,
          EUR: this.eurAccounts.length
        }
      }
    });
    await modal.present();

    const { data, role } = await modal.onDidDismiss();
    if (role !== 'save' || !data?.account) return;

    const updatedAccount: UserSavedBankAccount = data.account;
    const nextAccounts = this.savedAccounts.map(acc => {
      if (acc.id === updatedAccount.id) {
        return updatedAccount;
      }
      if (updatedAccount.isDefault && acc.currency === updatedAccount.currency) {
        return { ...acc, isDefault: false };
      }
      return { ...acc };
    });

    this.activeCurrencyTab = updatedAccount.currency;
    await this.persistBankAccounts(nextAccounts, 'PROFILE.BANK_SAVED_SUCCESS');
  }

  public async confirmDeleteAccount(account: UserSavedBankAccount): Promise<void> {
    if (this.isSaving) return;

    const title = this.getAccountDisplayTitle(account);
    const suffix = getAccountIbanSuffix(account.iban);
    const labelWithSuffix = suffix && !title.includes(suffix) ? `${title} (${suffix})` : title;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('PROFILE.BANK_DELETE_TITLE'),
      message: this.translate.instant('PROFILE.BANK_DELETE_CONFIRM', { account: labelWithSuffix }),
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: () => {
            const nextAccounts = this.savedAccounts.filter(a => a.id !== account.id);
            void this.persistBankAccounts(nextAccounts, 'PROFILE.BANK_ACCOUNT_DELETED');
          }
        }
      ]
    });
    await alert.present();
  }

  public async copyAccountIban(account: UserSavedBankAccount): Promise<void> {
    if (!account.iban) return;
    try {
      await copyTextToClipboard(account.iban.replace(/\s+/g, ''));
      await this.showToast('REQUESTS.PAYOUTS.COPIED', 'success');
    } catch {
      await this.showToast('REQUESTS.PAYOUTS.COPY_FAILED', 'danger');
    }
  }

  private async persistBankAccounts(nextAccounts: UserSavedBankAccount[], successToastKey: string): Promise<void> {
    const previousAccounts = [...this.savedAccounts];
    this.isSaving = true;
    try {
      const updatedDetails = await this.app.saveBankAccounts(nextAccounts);
      this.savedAccounts = getUserBankAccounts(updatedDetails);
      await this.showToast(successToastKey, 'success');
    } catch (err) {
      console.error('Failed to save bank accounts on server', err);
      this.savedAccounts = previousAccounts;
      await this.showToast('PROFILE.BANK_SAVE_FAILED', 'danger');
    } finally {
      this.isSaving = false;
    }
  }

  public isSavingOrigin = false;

  public async onSectionChange(event: any): Promise<void> {
    const selectedVal = event?.detail?.value;
    if (!selectedVal || !this.user) return;

    const currentCode = this.user.sectionCode || this.user.section;
    if (selectedVal === currentCode || selectedVal === this.user.section) return;

    const targetSection = (this.user.availableSections || []).find(
      s => s.code === selectedVal || s.name === selectedVal
    );
    const sectionCode = targetSection?.code || selectedVal;
    const section = targetSection?.name || selectedVal;

    let alignedCountry: string | undefined;
    if (sectionCode) {
      const prefix = sectionCode.split('-')[0]?.toUpperCase().trim();
      if (prefix && prefix.length >= 2) {
        const matchedCountry = (this.user.availableCountries || []).find(c => {
          const code = (c.code || '').toUpperCase().trim();
          const name = (c.name || '').toUpperCase().trim();
          return (
            code === prefix ||
            code === `ESN ${prefix}` ||
            code.startsWith(prefix) ||
            name === prefix ||
            name === `ESN ${prefix}` ||
            name.startsWith(`ESN ${prefix} `) ||
            name.endsWith(` (${prefix})`)
          );
        });
        if (matchedCountry) {
          alignedCountry = matchedCountry.name || matchedCountry.code;
        }
      }
    }

    const payload: { sectionCode: string; section: string; country?: string; primarySectionChosen: boolean } = {
      sectionCode,
      section,
      primarySectionChosen: true
    };
    if (alignedCountry && alignedCountry !== this.user.country) {
      payload.country = alignedCountry;
    }

    this.isSavingOrigin = true;
    try {
      const updatedUser = await this.usersService.updateOrigin(this.user.userId, payload);
      if (updatedUser) {
        await this.app.updateCurrentUserRecord(updatedUser);
      } else {
        this.user.sectionCode = sectionCode;
        this.user.section = section;
        if (payload.country) {
          this.user.country = payload.country;
        }
        this.user.primarySectionChosen = true;
        await this.app.updateCurrentUserRecord(this.user);
      }
      await this.showToast('USER.SECTION_UPDATED', 'success');
    } catch (err) {
      console.error('Failed to update primary section', err);
      await this.showToast('USER.ORIGIN_UPDATE_FAILED', 'danger');
    } finally {
      this.isSavingOrigin = false;
    }
  }

  public startEditNotificationEmail(): void {
    if (!this.canOverrideNotificationEmail || this.isProcessingNotificationEmail) return;
    this.notificationEmailError = '';
    this.notificationEmailInput = this.user?.pendingNotificationEmail || this.user?.notificationEmail || '';
    this.isEditingNotificationEmail = true;
  }

  public cancelEditNotificationEmail(): void {
    this.isEditingNotificationEmail = false;
    this.notificationEmailError = '';
    this.notificationEmailInput = '';
  }

  public onVerificationCodeInput(event: any): void {
    const raw = String(event?.target?.value ?? this.verificationCodeInput ?? '');
    this.verificationCodeInput = raw.replace(/\D/g, '').slice(0, 6);
    this.notificationEmailError = '';
  }

  public async submitNotificationEmailRequest(explicitEmail?: string): Promise<void> {
    const userId = this.user?.userId;
    if (!userId || !this.canOverrideNotificationEmail || this.isProcessingNotificationEmail) return;

    const targetEmail = (explicitEmail ?? this.notificationEmailInput).trim().toLowerCase();
    if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(targetEmail)) {
      this.notificationEmailError = this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_INVALID');
      return;
    }

    const prevCustomEmail = (this.user?.notificationEmail || '').trim().toLowerCase();
    const primaryEmail = (this.user?.email || '').trim().toLowerCase();
    const wasResettingToDefault = Boolean(primaryEmail && targetEmail === primaryEmail);
    const wasSameAsCurrentCustom = Boolean(prevCustomEmail && targetEmail === prevCustomEmail);

    this.isProcessingNotificationEmail = true;
    this.notificationEmailError = '';
    try {
      const lang: 'pl' | 'en' = this.app.currentLanguage === 'en' ? 'en' : 'pl';
      const updatedUser = await this.usersService.requestNotificationEmailVerification(userId, targetEmail, lang);
      if (updatedUser) {
        await this.app.updateCurrentUserRecord(updatedUser);
      }
      this.isEditingNotificationEmail = false;
      this.notificationEmailInput = '';
      this.verificationCodeInput = '';
      this.syncResendCooldown();

      if (wasResettingToDefault) {
        await this.showToast('PROFILE.NOTIFICATION_EMAIL_RESET_SUCCESS', 'success');
      } else if (wasSameAsCurrentCustom) {
        await this.showToast('PROFILE.NOTIFICATION_EMAIL_ALREADY_ACTIVE', 'success');
      } else {
        await this.showToast('PROFILE.NOTIFICATION_EMAIL_CODE_SENT', 'success');
      }
    } catch (err) {
      this.notificationEmailError = this.resolveNotificationEmailError(err);
    } finally {
      this.isProcessingNotificationEmail = false;
    }
  }

  public async resendNotificationEmailCode(): Promise<void> {
    const pendingEmail = this.user?.pendingNotificationEmail;
    if (!pendingEmail || this.resendCooldownSeconds > 0 || this.isProcessingNotificationEmail) return;
    await this.submitNotificationEmailRequest(pendingEmail);
  }

  public async confirmNotificationEmailCode(): Promise<void> {
    const userId = this.user?.userId;
    if (!userId || !this.canOverrideNotificationEmail || this.isProcessingNotificationEmail) return;

    const cleanCode = this.verificationCodeInput.replace(/\D/g, '').trim();
    if (cleanCode.length !== 6) {
      this.notificationEmailError = this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_CODE_FORMAT');
      return;
    }

    this.isProcessingNotificationEmail = true;
    this.notificationEmailError = '';
    try {
      const lang: 'pl' | 'en' = this.app.currentLanguage === 'en' ? 'en' : 'pl';
      const updatedUser = await this.usersService.confirmNotificationEmailVerification(userId, cleanCode, lang);
      if (updatedUser) {
        await this.app.updateCurrentUserRecord(updatedUser);
      }
      this.verificationCodeInput = '';
      this.isEditingNotificationEmail = false;
      this.stopResendCooldownTimer();
      await this.showToast('PROFILE.NOTIFICATION_EMAIL_VERIFIED_SUCCESS', 'success');
    } catch (err) {
      const rawCode = this.extractApiErrorMessage(err);
      this.notificationEmailError = this.resolveNotificationEmailError(err);
      if (
        rawCode.includes('NOTIFICATION_EMAIL_CODE_EXPIRED') ||
        rawCode.includes('NOTIFICATION_EMAIL_TOO_MANY_ATTEMPTS') ||
        rawCode.includes('NOTIFICATION_EMAIL_NO_PENDING')
      ) {
        const fresh = await this.usersService.getById(userId).catch(() => null);
        if (fresh) {
          await this.app.updateCurrentUserRecord(fresh);
        }
        this.verificationCodeInput = '';
        this.syncResendCooldown();
      }
    } finally {
      this.isProcessingNotificationEmail = false;
    }
  }

  public async cancelPendingNotificationEmail(): Promise<void> {
    const userId = this.user?.userId;
    if (!userId || !this.canOverrideNotificationEmail || this.isProcessingNotificationEmail) return;

    this.isProcessingNotificationEmail = true;
    this.notificationEmailError = '';
    try {
      const updatedUser = await this.usersService.cancelNotificationEmailVerification(userId);
      if (updatedUser) {
        await this.app.updateCurrentUserRecord(updatedUser);
      }
      this.verificationCodeInput = '';
      this.stopResendCooldownTimer();
      await this.showToast('PROFILE.NOTIFICATION_EMAIL_CANCELLED', 'success');
    } catch (err) {
      this.notificationEmailError = this.resolveNotificationEmailError(err);
    } finally {
      this.isProcessingNotificationEmail = false;
    }
  }

  public async confirmResetNotificationEmail(): Promise<void> {
    const userId = this.user?.userId;
    if (!userId || !this.hasCustomNotificationEmail || this.isProcessingNotificationEmail) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('PROFILE.NOTIFICATION_EMAIL_RESET_TITLE'),
      message: this.translate.instant('PROFILE.NOTIFICATION_EMAIL_RESET_CONFIRM', {
        email: this.user?.email || ''
      }),
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        },
        {
          text: this.translate.instant('PROFILE.NOTIFICATION_EMAIL_RESET_BTN'),
          handler: () => {
            void this.executeResetNotificationEmail(userId);
          }
        }
      ]
    });
    await alert.present();
  }

  private async executeResetNotificationEmail(userId: string): Promise<void> {
    this.isProcessingNotificationEmail = true;
    this.notificationEmailError = '';
    try {
      const updatedUser = await this.usersService.resetNotificationEmail(userId);
      if (updatedUser) {
        await this.app.updateCurrentUserRecord(updatedUser);
      }
      this.isEditingNotificationEmail = false;
      this.verificationCodeInput = '';
      this.stopResendCooldownTimer();
      await this.showToast('PROFILE.NOTIFICATION_EMAIL_RESET_SUCCESS', 'success');
    } catch (err) {
      this.notificationEmailError = this.resolveNotificationEmailError(err);
    } finally {
      this.isProcessingNotificationEmail = false;
    }
  }

  private syncResendCooldown(): void {
    this.stopResendCooldownTimer();
    const availableAt = this.user?.pendingNotificationEmailResendAvailableAt;
    if (!availableAt || !this.hasPendingNotificationEmail) {
      this.resendCooldownSeconds = 0;
      return;
    }

    const updateRemaining = () => {
      const targetMs = new Date(availableAt).getTime();
      const diffSec = Number.isNaN(targetMs) ? 0 : Math.ceil((targetMs - Date.now()) / 1000);
      if (diffSec <= 0) {
        this.resendCooldownSeconds = 0;
        this.stopResendCooldownTimer();
      } else {
        this.resendCooldownSeconds = diffSec;
      }
    };

    updateRemaining();
    if (this.resendCooldownSeconds > 0) {
      this.resendTimerId = setInterval(updateRemaining, 1000);
    }
  }

  private stopResendCooldownTimer(): void {
    if (this.resendTimerId !== null) {
      clearInterval(this.resendTimerId);
      this.resendTimerId = null;
    }
  }

  private extractApiErrorMessage(err: any): string {
    const candidates = [
      err?.error?.message,
      err?.error?.error,
      err?.body?.message,
      err?.message,
      typeof err === 'string' ? err : ''
    ];
    return candidates.find(c => typeof c === 'string' && c.trim().length > 0) || '';
  }

  private resolveNotificationEmailError(err: any): string {
    const msg = this.extractApiErrorMessage(err);
    if (msg.includes('NOTIFICATION_EMAIL_INVALID')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_INVALID');
    }
    if (msg.includes('NOTIFICATION_EMAIL_BLOCKLISTED')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_BLOCKLISTED');
    }
    if (msg.includes('NOTIFICATION_EMAIL_COOLDOWN:')) {
      const sec = Number(msg.split('NOTIFICATION_EMAIL_COOLDOWN:')[1]?.split(/\s/)[0]) || 60;
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_COOLDOWN', { seconds: sec });
    }
    if (msg.includes('NOTIFICATION_EMAIL_RATE_LIMIT:')) {
      const sec = Number(msg.split('NOTIFICATION_EMAIL_RATE_LIMIT:')[1]?.split(/\s/)[0]) || 60;
      const minutes = Math.max(1, Math.ceil(sec / 60));
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_RATE_LIMIT', { minutes });
    }
    if (msg.includes('NOTIFICATION_EMAIL_CODE_INVALID:')) {
      const remaining = Number(msg.split('NOTIFICATION_EMAIL_CODE_INVALID:')[1]?.split(/\s/)[0]) || 1;
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_CODE_INVALID', { remaining });
    }
    if (msg.includes('NOTIFICATION_EMAIL_CODE_INVALID_FORMAT')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_CODE_FORMAT');
    }
    if (msg.includes('NOTIFICATION_EMAIL_CODE_EXPIRED')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_CODE_EXPIRED');
    }
    if (msg.includes('NOTIFICATION_EMAIL_TOO_MANY_ATTEMPTS')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_TOO_MANY_ATTEMPTS');
    }
    if (msg.includes('NOTIFICATION_EMAIL_NO_PENDING')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_NO_PENDING');
    }
    if (msg.includes('NOTIFICATION_EMAIL_SEND_FAILED')) {
      return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_SEND_FAILED');
    }
    return this.translate.instant('PROFILE.NOTIFICATION_EMAIL_ERROR_GENERIC');
  }

  private async showToast(messageKey: string, color: string): Promise<void> {
    const msg = this.translate.instant(messageKey);
    const toast = await this.toastCtrl.create({
      message: msg && msg !== messageKey ? msg : messageKey,
      duration: 3000,
      position: 'bottom',
      color
    });
    await toast.present();
  }
}
