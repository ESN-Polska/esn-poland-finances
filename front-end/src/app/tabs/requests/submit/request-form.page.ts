import { Component, OnInit, ViewChild, AfterViewInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { NgForm } from '@angular/forms';
import { Subscription } from 'rxjs';
import { debounceTime } from 'rxjs/operators';
import { ToastController, LoadingController, AlertController, ViewWillEnter, ViewWillLeave } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  FieldPresetLabelEntry,
  matchesLocalizedPresetLabel,
  resolveFieldPresetEntries,
  resolveFieldPresetLabel
} from '@models/configurations.model';
import {
  AttachmentFile,
  Currency,
  FinancialRequest,
  FinancialRequestType,
  InvoiceDocumentItem
} from '@models/financial-request.model';
import {
  BankAccountCurrency,
  getDefaultBankAccount,
  getUserBankAccounts,
  MAX_SAVED_BANK_ACCOUNTS,
  UserDefaultBankDetails,
  UserSavedBankAccount
} from '@models/user.model';
import { NBP_TABLE_A_OTHER_CURRENCIES } from '@models/accounting-document.model';
import { AppService } from '../../../app.service';
import { RequestsService } from '../../../services/requests.service';
import { MediaService } from '../../../common/media.service';
import { parseLocaleNumber } from '../../../utils/number-utils';
import { fetchNbpRateBeforeDate } from '../../../utils/nbp-currency.util';
import { buildRequestRouteCommands, resolveRequestIdFromRoute } from '../utils/request-route.util';
import {
  formatDomesticAccount,
  formatInternationalIban,
  formatIban,
  formatPastedBankAccount,
  formatSwift,
  generateBankAccountId,
  getAccountIbanSuffix,
  getBankAccountInputMaxLength,
  guardBankAccountBeforeInput,
  isValidAccountHolderName,
  isValidBankAccountNumber,
  isValidDomesticAccount,
  isValidInternationalIban,
  isValidSwift,
  normalizeIbanForComparison
} from '../../../utils/bank-utils';

@Component({
  selector: 'app-request-form',
  templateUrl: './request-form.page.html',
  styleUrls: ['./request-form.page.scss']
})
export class RequestFormPage implements OnInit, AfterViewInit, OnDestroy, ViewWillEnter, ViewWillLeave {
  @ViewChild('requestForm') requestForm?: NgForm;
  private formSub?: Subscription;
  private langSub?: Subscription;
  public readonly PRESET_CUSTOM_OPTION = '__CUSTOM__';
  public positionMode: 'preset' | 'custom' = 'preset';
  public fundingMode: 'preset' | 'custom' = 'preset';
  private readonly LEGACY_DRAFT_KEY = 'esn_finances_request_draft';
  private currentFormUserId: string | null = null;
  private uploadTracker = this.mediaService.createSessionUploadTracker({ autoCleanupOnUnload: false });

  private get draftKey(): string {
    const userId = this.appService.currentUser?.userId?.toLowerCase();
    return userId ? `esn_finances_request_draft_${userId}` : this.LEGACY_DRAFT_KEY;
  }

  public editId: string | null = null;
  public isEditMode = false;
  public isChangesRequested = false;
  public isSubmitting = false;
  public totalNetAmount = 0;
  public bankAccountType: 'DOMESTIC' | 'INTERNATIONAL' = 'DOMESTIC';
  public eurBankAccountType: 'DOMESTIC' | 'INTERNATIONAL' = 'DOMESTIC';
  public readonly CUSTOM_ACCOUNT_VALUE = '__custom__';
  public savedBankAccounts: UserSavedBankAccount[] = [];
  public selectedPrimaryAccountId = '__custom__';
  public selectedEurAccountId = '__custom__';
  public savePrimaryAccountToProfile = false;
  public savePrimaryAccountLabel = '';
  public savePrimaryAccountAsDefault = false;
  public saveEurAccountToProfile = false;
  public saveEurAccountLabel = '';
  public saveEurAccountAsDefault = false;
  public hasAttemptedSubmit: boolean = false;
  public get MAX_FILE_SIZE_MB(): number {
    return this.appService.getMaxFileUploadSizeMB();
  }
  private get MAX_FILE_SIZE(): number {
    return this.MAX_FILE_SIZE_MB * 1024 * 1024;
  }

  public isMixedCurrency = false;
  private lastResolvedCurrency: Currency = 'PLN';
  private lastWasMixedCurrency = false;
  public totalGrossPLN = 0;
  public totalVatPLN = 0;
  public totalNetPLN = 0;
  public totalGrossEUR = 0;
  public totalVatEUR = 0;
  public totalNetEUR = 0;
  public availableCurrencies = [...NBP_TABLE_A_OTHER_CURRENCIES];

  public request: Partial<FinancialRequest> = {
    position: '',
    sourceOfFunding: '',
    requestType: 'INVOICE_REIMBURSEMENT',
    currency: 'PLN',
    totalGrossAmount: undefined,
    totalVatAmount: undefined,
    documents: [],
    accountHolderName: '',
    accountHolderAddress: '',
    iban: '',
    swiftBic: '',
    additionalRemarks: '',
    ticketAttachments: [],
    advanceAttachments: []
  };

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private toastCtrl: ToastController,
    private loadingCtrl: LoadingController,
    private alertCtrl: AlertController,
    private translate: TranslateService,
    public appService: AppService,
    private requestsService: RequestsService,
    private mediaService: MediaService,
    private cdr: ChangeDetectorRef
  ) {}

  public get allowedRequestTypes(): FinancialRequestType[] {
    const user = this.appService.currentUser;
    if (user?.isGuest) {
      if (user.guestAllowedRequestTypes && user.guestAllowedRequestTypes.length > 0) {
        return user.guestAllowedRequestTypes as FinancialRequestType[];
      }
      const globalTypes = this.appService.configurations?.guestAccessAllowedRequestTypes;
      if (globalTypes && globalTypes.length > 0) {
        return globalTypes as FinancialRequestType[];
      }
      return ['INVOICE_REIMBURSEMENT', 'DELEGATION_SETTLEMENT'];
    }
    return ['INVOICE_REIMBURSEMENT', 'INVOICE_TO_PAY', 'ADVANCE_PAYMENT', 'DELEGATION_SETTLEMENT'];
  }

  public isTypeAllowed(type: FinancialRequestType): boolean {
    return this.allowedRequestTypes.includes(type);
  }

  public get isPositionLocked(): boolean {
    const user = this.appService.currentUser;
    return !!(user?.isGuest && (user?.guestPosition?.trim() || user?.guestPositionPresetId?.trim()));
  }

  public get isSourceOfFundingLocked(): boolean {
    const user = this.appService.currentUser;
    return !!(user?.isGuest && (user?.guestDefaultSourceOfFunding?.trim() || user?.guestDefaultSourceOfFundingPresetId?.trim()));
  }

  private resolvePresetEntries(field: 'position' | 'sourceOfFunding'): FieldPresetLabelEntry[] {
    const reqCfg = this.appService.configurations?.requestsConfig;
    if (!reqCfg) return [];
    const rawList =
      field === 'position'
        ? Array.isArray(reqCfg.availablePositionPresets)
          ? reqCfg.availablePositionPresets
          : resolveFieldPresetEntries(reqCfg.positionPresets, this.appService.currentUser)
        : Array.isArray(reqCfg.availableSourceOfFundingPresets)
          ? reqCfg.availableSourceOfFundingPresets
          : resolveFieldPresetEntries(
              reqCfg.sourceOfFundingPresets,
              this.appService.currentUser,
              undefined,
              reqCfg.positionPresets
            );
    return Array.isArray(rawList) ? rawList : [];
  }

  public get positionPresetEntries(): FieldPresetLabelEntry[] {
    return this.resolvePresetEntries('position');
  }

  public get fundingPresetEntries(): FieldPresetLabelEntry[] {
    return this.resolvePresetEntries('sourceOfFunding');
  }

  public getPresetOptionLabel(entry: FieldPresetLabelEntry): string {
    return resolveFieldPresetLabel(entry?.label, this.translate.currentLang || this.appService.currentLanguage || 'pl');
  }

  public get lockedPositionDisplay(): string {
    const user = this.appService.currentUser;
    if (!user?.isGuest) return '';
    return this.requestsService.resolvePresetText(
      'position',
      user.guestPositionPresetId,
      user.guestPosition,
      this.translate.currentLang || this.appService.currentLanguage || 'pl'
    );
  }

  public get lockedFundingDisplay(): string {
    const user = this.appService.currentUser;
    if (!user?.isGuest) return '';
    return this.requestsService.resolvePresetText(
      'sourceOfFunding',
      user.guestDefaultSourceOfFundingPresetId,
      user.guestDefaultSourceOfFunding,
      this.translate.currentLang || this.appService.currentLanguage || 'pl'
    );
  }

  private syncPresetModes(): void {
    if (this.isPositionLocked && this.appService.currentUser?.isGuest) {
      this.request.positionPresetId = this.appService.currentUser.guestPositionPresetId;
      this.request.position = this.lockedPositionDisplay;
    } else {
      const posEntries = this.positionPresetEntries;
      const currentPos = (this.request?.position || '').trim();
      if (posEntries.length === 0) {
        this.positionMode = 'custom';
      } else if (
        this.request.positionPresetId &&
        posEntries.some(e => e.id === this.request.positionPresetId)
      ) {
        const entry = posEntries.find(e => e.id === this.request.positionPresetId)!;
        this.request.position = this.getPresetOptionLabel(entry);
        this.positionMode = 'preset';
      } else if (currentPos) {
        const matched = posEntries.find(e => matchesLocalizedPresetLabel(currentPos, e.label));
        if (matched) {
          this.request.positionPresetId = matched.id;
          this.request.position = this.getPresetOptionLabel(matched);
          this.positionMode = 'preset';
        } else {
          this.positionMode = 'custom';
        }
      } else {
        this.positionMode = 'preset';
      }
    }

    if (this.isSourceOfFundingLocked && this.appService.currentUser?.isGuest) {
      this.request.sourceOfFundingPresetId = this.appService.currentUser.guestDefaultSourceOfFundingPresetId;
      this.request.sourceOfFunding = this.lockedFundingDisplay;
    } else {
      const fundEntries = this.fundingPresetEntries;
      const currentFund = (this.request?.sourceOfFunding || '').trim();
      if (fundEntries.length === 0) {
        this.fundingMode = 'custom';
      } else if (
        this.request.sourceOfFundingPresetId &&
        fundEntries.some(e => e.id === this.request.sourceOfFundingPresetId)
      ) {
        const entry = fundEntries.find(e => e.id === this.request.sourceOfFundingPresetId)!;
        this.request.sourceOfFunding = this.getPresetOptionLabel(entry);
        this.fundingMode = 'preset';
      } else if (currentFund) {
        const matched = fundEntries.find(e => matchesLocalizedPresetLabel(currentFund, e.label));
        if (matched) {
          this.request.sourceOfFundingPresetId = matched.id;
          this.request.sourceOfFunding = this.getPresetOptionLabel(matched);
          this.fundingMode = 'preset';
        } else {
          this.fundingMode = 'custom';
        }
      } else {
        this.fundingMode = 'preset';
      }
    }
  }

  public onPositionPresetChange(val: string): void {
    if (val === this.PRESET_CUSTOM_OPTION) {
      this.positionMode = 'custom';
      this.request.positionPresetId = undefined;
      this.request.position = '';
      setTimeout(() => {
        const el = document.getElementById('requestPositionCustomInput') as HTMLInputElement | null;
        el?.focus();
      }, 0);
      return;
    }
    if (!val) {
      this.request.positionPresetId = undefined;
      this.request.position = '';
      return;
    }
    const entry = this.positionPresetEntries.find(e => e.id === val);
    this.request.positionPresetId = entry?.id;
    this.request.position = entry ? this.getPresetOptionLabel(entry) : '';
  }

  public backToPositionPresets(): void {
    this.positionMode = 'preset';
    if (
      !this.request.positionPresetId ||
      !this.positionPresetEntries.some(e => e.id === this.request.positionPresetId)
    ) {
      this.request.positionPresetId = undefined;
      this.request.position = '';
    }
  }

  public onFundingPresetChange(val: string): void {
    if (val === this.PRESET_CUSTOM_OPTION) {
      this.fundingMode = 'custom';
      this.request.sourceOfFundingPresetId = undefined;
      this.request.sourceOfFunding = '';
      setTimeout(() => {
        const el = document.getElementById('requestFundingCustomInput') as HTMLInputElement | null;
        el?.focus();
      }, 0);
      return;
    }
    if (!val) {
      this.request.sourceOfFundingPresetId = undefined;
      this.request.sourceOfFunding = '';
      return;
    }
    const entry = this.fundingPresetEntries.find(e => e.id === val);
    this.request.sourceOfFundingPresetId = entry?.id;
    this.request.sourceOfFunding = entry ? this.getPresetOptionLabel(entry) : '';
  }

  public backToFundingPresets(): void {
    this.fundingMode = 'preset';
    if (
      !this.request.sourceOfFundingPresetId ||
      !this.fundingPresetEntries.some(e => e.id === this.request.sourceOfFundingPresetId)
    ) {
      this.request.sourceOfFundingPresetId = undefined;
      this.request.sourceOfFunding = '';
    }
  }

  public onCustomPositionChange(val: string): void {
    if (this.isPositionLocked) return;
    this.request.position = val;
    this.request.positionPresetId = undefined;
  }

  public onCustomFundingChange(val: string): void {
    if (this.isSourceOfFundingLocked) return;
    this.request.sourceOfFunding = val;
    this.request.sourceOfFundingPresetId = undefined;
  }

  public async ngOnInit(): Promise<void> {
    this.langSub = this.translate.onLangChange.subscribe(() => {
      this.syncPresetModes();
      this.cdr.markForCheck();
    });
    const editId = resolveRequestIdFromRoute(this.route);

    if (editId) {
      this.editId = editId;
      this.isEditMode = true;
      await this.loadExistingRequest(editId);
    } else {
      this.isEditMode = false;
      await this.initNewRequest();
    }
    this.syncPresetModes();
  }

  public async ionViewWillEnter(): Promise<void> {
    const editId = resolveRequestIdFromRoute(this.route);

    const currentUserId = this.appService.currentUser?.userId?.toLowerCase() || null;
    const userChanged = this.currentFormUserId !== currentUserId;

    if (editId) {
      if (editId !== this.editId || userChanged) {
        this.editId = editId;
        this.isEditMode = true;
        this.currentFormUserId = currentUserId;
        await this.loadExistingRequest(editId);
      } else {
        await this.refreshSavedBankAccounts();
        this.syncSelectedBankAccountIds();
        this.cdr.markForCheck();
      }
    } else {
      if (this.isEditMode || userChanged || !this.request || Object.keys(this.request).length <= 2) {
        this.editId = null;
        this.isEditMode = false;
        await this.initNewRequest();
      } else {
        await this.syncProfileBankDetailsIfNeeded();
      }
    }
  }

  public ngAfterViewInit(): void {
    setTimeout(() => {
      if (this.requestForm) {
        this.formSub = this.requestForm.valueChanges?.pipe(debounceTime(1000)).subscribe(() => {
          this.saveDraftLocally();
        });
      }
    }, 0);
  }

  public ionViewWillLeave(): void {
    if (!this.isEditMode && !this.hasAttemptedSubmit && this.requestForm?.dirty) {
      this.saveDraftLocally();
    }
  }

  public ngOnDestroy(): void {
    if (this.formSub) {
      this.formSub.unsubscribe();
    }
    if (this.langSub) {
      this.langSub.unsubscribe();
    }
    if (!this.isEditMode && !this.hasAttemptedSubmit && this.requestForm?.dirty) {
      this.saveDraftLocally();
    }
    this.uploadTracker.destroy({ skipCleanup: true });
  }

  public saveDraftLocally(): void {
    if (this.isEditMode || this.hasAttemptedSubmit) return;

    const user = this.appService.currentUser;
    if (user) {
      const activeSection = user.section || user.sectionCode;
      if (activeSection) {
        this.request.section = activeSection;
        this.updateCountryFromSection();
      }
    }

    const draft = {
      ...this.request,
      _draftUserId: user?.userId?.toLowerCase() || '',
      _bankAccountType: this.bankAccountType,
      _eurBankAccountType: this.eurBankAccountType,
      ticketAttachments: [], // Do not serialize files
      advanceAttachments: [] // Do not serialize files
    };

    if (draft.documents) {
      draft.documents = draft.documents.map(doc => {
        const { attachment, ...rest } = doc;
        return rest as any; // Do not serialize files
      });
    }

    try {
      localStorage.setItem(this.draftKey, JSON.stringify(draft));
    } catch (e) {
      console.warn('Failed to save draft to localStorage', e);
    }
  }

  private async loadExistingRequest(requestId: string): Promise<void> {
    this.editId = requestId;
    const existing = await this.requestsService.getRequestById(requestId);
    if (!existing) {
      await this.showToast('REQUESTS.NOT_FOUND', 'danger');
      this.router.navigate(['/t/requests']);
      return;
    }

    // Strict Permission check: Only DRAFT and CHANGES_REQUESTED can be edited by the owner!
    const currentUser = this.appService.currentUser;
    if (!currentUser || !existing.isEditableBy(currentUser)) {
      await this.showToast('REQUESTS.LOCKED_READONLY_NOTICE', 'warning');
      this.router.navigate(buildRequestRouteCommands('view', requestId), { replaceUrl: true });
      return;
    }

    this.isChangesRequested = existing.status === 'CHANGES_REQUESTED';
    this.request = {
      ...existing,
      section: existing.section || currentUser?.section || currentUser?.sectionCode || '',
      country: existing.country || currentUser?.country || '',
      documents: existing.documents ? existing.documents.map(doc => ({
        ...doc,
        currency: (doc.originalCurrency ? doc.originalCurrency : doc.currency) as any
      })) : [],
      ticketAttachments: existing.ticketAttachments ? [...existing.ticketAttachments] : [],
      advanceAttachments: existing.advanceAttachments ? [...existing.advanceAttachments] : []
    };

    if (!this.request.country) {
      this.updateCountryFromSection();
    }

    if (
      (this.request.requestType === 'INVOICE_TO_PAY' ||
        this.request.requestType === 'INVOICE_REIMBURSEMENT') &&
      (!this.request.documents || this.request.documents.length === 0)
    ) {
      this.addDocumentItem();
    }

    if (this.request.requestType === 'ADVANCE_PAYMENT') {
      if (this.request.requestedAmountPLN === undefined || this.request.requestedAmountPLN === null) {
        this.request.requestedAmountPLN = this.request.totalGrossAmount;
      }
    } else if (this.request.requestType === 'DELEGATION_SETTLEMENT') {
      if (this.request.delegationTotalAmount === undefined || this.request.delegationTotalAmount === null) {
        this.request.delegationTotalAmount = this.request.totalGrossAmount;
      }
    }

    this.recalculateTotals(true);
    this.lastResolvedCurrency = (this.request.currency || 'PLN') as Currency;
    this.lastWasMixedCurrency = this.isMixedCurrency;
    await this.refreshSavedBankAccounts();

    this.bankAccountType = this.resolveExistingBankAccountType(
      this.request.iban,
      this.request.swiftBic,
      undefined,
      this.primarySavedAccounts
    );
    this.eurBankAccountType = this.resolveExistingBankAccountType(
      this.request.ibanEUR,
      this.request.swiftBicEUR,
      undefined,
      this.eurSavedAccounts
    );
    if (this.request.iban) {
      this.request.iban = this.formatIban(this.request.iban, this.bankAccountType);
    }
    if (this.request.ibanEUR) {
      this.request.ibanEUR = this.formatIban(this.request.ibanEUR, this.eurBankAccountType);
    }

    this.syncSelectedBankAccountIds();
    this.syncPresetModes();
  }

  public get primaryBankCurrency(): BankAccountCurrency {
    return !this.isMixedCurrency && this.request.currency === 'EUR' ? 'EUR' : 'PLN';
  }

  public get primarySavedAccounts(): UserSavedBankAccount[] {
    return this.savedBankAccounts.filter(a => a.currency === this.primaryBankCurrency);
  }

  public get eurSavedAccounts(): UserSavedBankAccount[] {
    return this.savedBankAccounts.filter(a => a.currency === 'EUR');
  }

  public get isPrimaryIbanAlreadySaved(): boolean {
    const norm = normalizeIbanForComparison(this.request.iban);
    if (!norm) return false;
    return this.primarySavedAccounts.some(a => normalizeIbanForComparison(a.iban) === norm);
  }

  public get isEurIbanAlreadySaved(): boolean {
    const norm = normalizeIbanForComparison(this.request.ibanEUR);
    if (!norm) return false;
    return this.eurSavedAccounts.some(a => normalizeIbanForComparison(a.iban) === norm);
  }

  public get canSavePrimaryAccountToProfile(): boolean {
    const user = this.appService.currentUser;
    if (!user || user.isGuest) return false;
    if (this.savedBankAccounts.length >= MAX_SAVED_BANK_ACCOUNTS) return false;
    if (this.selectedPrimaryAccountId !== this.CUSTOM_ACCOUNT_VALUE) return false;
    return !this.isPrimaryIbanAlreadySaved;
  }

  public get canSaveEurAccountToProfile(): boolean {
    const user = this.appService.currentUser;
    if (!user || user.isGuest) return false;
    const projectedCount = this.savedBankAccounts.length + (this.savePrimaryAccountToProfile ? 1 : 0);
    if (projectedCount >= MAX_SAVED_BANK_ACCOUNTS) return false;
    if (this.selectedEurAccountId !== this.CUSTOM_ACCOUNT_VALUE) return false;
    return !this.isEurIbanAlreadySaved;
  }

  public get selectedPrimaryAccount(): UserSavedBankAccount | undefined {
    if (this.selectedPrimaryAccountId === this.CUSTOM_ACCOUNT_VALUE) return undefined;
    return this.primarySavedAccounts.find(a => a.id === this.selectedPrimaryAccountId);
  }

  public get selectedEurAccount(): UserSavedBankAccount | undefined {
    if (this.selectedEurAccountId === this.CUSTOM_ACCOUNT_VALUE) return undefined;
    return this.eurSavedAccounts.find(a => a.id === this.selectedEurAccountId);
  }

  public isAccountPreviewComplete(
    holder?: string,
    address?: string,
    iban?: string,
    swift?: string,
    type: 'DOMESTIC' | 'INTERNATIONAL' = 'DOMESTIC'
  ): boolean {
    if (!isValidAccountHolderName(holder)) return false;
    if (!address?.trim()) return false;
    if (!isValidBankAccountNumber(iban, type)) return false;
    return type === 'DOMESTIC' ? true : this.isValidSwift(swift);
  }

  public get isPrimarySavedPreviewActive(): boolean {
    if (!this.selectedPrimaryAccount) return false;
    return this.isAccountPreviewComplete(
      this.request.accountHolderName,
      this.request.accountHolderAddress,
      this.request.iban,
      this.request.swiftBic,
      this.bankAccountType
    );
  }

  public get isEurSavedPreviewActive(): boolean {
    if (!this.selectedEurAccount) return false;
    return this.isAccountPreviewComplete(
      this.request.accountHolderNameEUR,
      this.request.accountHolderAddressEUR,
      this.request.ibanEUR,
      this.request.swiftBicEUR,
      this.eurBankAccountType
    );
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

  public formatAccountIbanForPreview(account: UserSavedBankAccount): string {
    return formatIban(account.iban || '', this.resolveSavedAccountType(account));
  }

  public getResolvedAccountType(account: UserSavedBankAccount): 'DOMESTIC' | 'INTERNATIONAL' {
    return this.resolveSavedAccountType(account);
  }

  public editPrimaryAccountManually(): void {
    this.selectedPrimaryAccountId = this.CUSTOM_ACCOUNT_VALUE;
    this.savePrimaryAccountToProfile = false;
    this.cdr.markForCheck();
  }

  public editEurAccountManually(): void {
    this.selectedEurAccountId = this.CUSTOM_ACCOUNT_VALUE;
    this.saveEurAccountToProfile = false;
    this.cdr.markForCheck();
  }

  public formatSavedAccountOption(account: UserSavedBankAccount): string {
    const title =
      account.label?.trim() ||
      account.accountHolderName?.trim() ||
      this.translate.instant(account.currency === 'EUR' ? 'PROFILE.EUR_ACCOUNT' : 'PROFILE.PLN_ACCOUNT');
    const suffix = getAccountIbanSuffix(account.iban);
    const withSuffix = suffix && !title.includes(suffix) ? `${title} (${suffix})` : title;
    if (account.isDefault) {
      const defaultTag = this.translate.instant('PROFILE.DEFAULT_BADGE');
      return `${withSuffix} • ${defaultTag}`;
    }
    return withSuffix;
  }

  public get selectedPrimaryAccountText(): string {
    if (this.selectedPrimaryAccountId === this.CUSTOM_ACCOUNT_VALUE) {
      return this.translate.instant('REQUESTS.CUSTOM_BANK_ACCOUNT');
    }
    const found = this.primarySavedAccounts.find(a => a.id === this.selectedPrimaryAccountId);
    return found ? this.formatSavedAccountOption(found) : this.translate.instant('REQUESTS.CUSTOM_BANK_ACCOUNT');
  }

  public get selectedEurAccountText(): string {
    if (this.selectedEurAccountId === this.CUSTOM_ACCOUNT_VALUE) {
      return this.translate.instant('REQUESTS.CUSTOM_BANK_ACCOUNT');
    }
    const found = this.eurSavedAccounts.find(a => a.id === this.selectedEurAccountId);
    return found ? this.formatSavedAccountOption(found) : this.translate.instant('REQUESTS.CUSTOM_BANK_ACCOUNT');
  }

  private async refreshSavedBankAccounts(): Promise<UserDefaultBankDetails | null> {
    const defaultBank = await this.appService.getDefaultBankDetails();
    this.savedBankAccounts = getUserBankAccounts(defaultBank);
    return defaultBank;
  }

  private resolveSavedAccountType(account: UserSavedBankAccount): 'DOMESTIC' | 'INTERNATIONAL' {
    if (account.accountType === 'DOMESTIC' || account.accountType === 'INTERNATIONAL') {
      return account.accountType;
    }
    const clean = normalizeIbanForComparison(account.iban);
    return account.swiftBic || (/^[A-Z]{2}/.test(clean) && !clean.startsWith('PL'))
      ? 'INTERNATIONAL'
      : 'DOMESTIC';
  }

  private resolveExistingBankAccountType(
    iban?: string,
    swift?: string,
    preferredType?: any,
    candidateAccounts: UserSavedBankAccount[] = []
  ): 'DOMESTIC' | 'INTERNATIONAL' {
    if (preferredType === 'INTERNATIONAL') {
      return 'INTERNATIONAL';
    }
    const cleanSwift = String(swift || '').trim();
    const cleanIban = normalizeIbanForComparison(iban);
    if (cleanSwift || (/^[A-Z]{2}/.test(cleanIban) && !cleanIban.startsWith('PL'))) {
      return 'INTERNATIONAL';
    }
    if (cleanIban) {
      const matched = candidateAccounts.find(a => normalizeIbanForComparison(a.iban) === cleanIban);
      if (matched) {
        return this.resolveSavedAccountType(matched);
      }
    }
    return 'DOMESTIC';
  }

  private matchesAccountDetails(
    account: UserSavedBankAccount,
    holder?: string,
    address?: string,
    iban?: string,
    swift?: string,
    type?: 'DOMESTIC' | 'INTERNATIONAL'
  ): boolean {
    const normIban = normalizeIbanForComparison(iban);
    const accIban = normalizeIbanForComparison(account.iban);
    if (!normIban || normIban !== accIban) return false;
    const accType = this.resolveSavedAccountType(account);
    if (type && type !== accType) return false;
    if ((holder || '').trim() !== (account.accountHolderName || '').trim()) return false;
    if ((address || '').trim() !== (account.accountHolderAddress || '').trim()) return false;
    if (accType === 'INTERNATIONAL' && (swift || '').trim().toUpperCase() !== (account.swiftBic || '').trim().toUpperCase()) {
      return false;
    }
    return true;
  }

  public syncSelectedBankAccountIds(): void {
    const matchedPrimary = this.primarySavedAccounts.find(acc =>
      this.matchesAccountDetails(
        acc,
        this.request.accountHolderName,
        this.request.accountHolderAddress,
        this.request.iban,
        this.request.swiftBic,
        this.bankAccountType
      )
    );
    this.selectedPrimaryAccountId = matchedPrimary ? matchedPrimary.id : this.CUSTOM_ACCOUNT_VALUE;
    if (matchedPrimary) {
      this.savePrimaryAccountToProfile = false;
    }

    if (this.isMixedCurrency) {
      const matchedEur = this.eurSavedAccounts.find(acc =>
        this.matchesAccountDetails(
          acc,
          this.request.accountHolderNameEUR,
          this.request.accountHolderAddressEUR,
          this.request.ibanEUR,
          this.request.swiftBicEUR,
          this.eurBankAccountType
        )
      );
      this.selectedEurAccountId = matchedEur ? matchedEur.id : this.CUSTOM_ACCOUNT_VALUE;
      if (matchedEur) {
        this.saveEurAccountToProfile = false;
      }
    } else {
      this.selectedEurAccountId = this.CUSTOM_ACCOUNT_VALUE;
      this.saveEurAccountToProfile = false;
    }
  }

  private applyAccountToPrimaryFields(account: UserSavedBankAccount): void {
    const user = this.appService.currentUser;
    const type = this.resolveSavedAccountType(account);
    this.bankAccountType = type;
    this.request.accountHolderName = account.accountHolderName || user?.getDisplayName() || '';
    this.request.accountHolderAddress = account.accountHolderAddress || '';
    this.request.iban = this.formatIban(account.iban || '', type);
    this.request.swiftBic = type === 'INTERNATIONAL' ? (account.swiftBic || '') : '';
    this.selectedPrimaryAccountId = account.id;
    this.savePrimaryAccountToProfile = false;
    this.savePrimaryAccountLabel = '';
    this.savePrimaryAccountAsDefault = false;
  }

  private applyAccountToEurFields(account: UserSavedBankAccount): void {
    const user = this.appService.currentUser;
    const type = this.resolveSavedAccountType(account);
    this.eurBankAccountType = type;
    this.request.accountHolderNameEUR = account.accountHolderName || user?.getDisplayName() || '';
    this.request.accountHolderAddressEUR = account.accountHolderAddress || '';
    this.request.ibanEUR = this.formatIban(account.iban || '', type);
    this.request.swiftBicEUR = type === 'INTERNATIONAL' ? (account.swiftBic || '') : '';
    this.selectedEurAccountId = account.id;
    this.saveEurAccountToProfile = false;
    this.saveEurAccountLabel = '';
    this.saveEurAccountAsDefault = false;
  }

  public onPrimaryAccountSelected(accountId: string): void {
    if (!accountId || accountId === this.CUSTOM_ACCOUNT_VALUE) {
      const wasSavedAccount = this.selectedPrimaryAccountId !== this.CUSTOM_ACCOUNT_VALUE;
      this.selectedPrimaryAccountId = this.CUSTOM_ACCOUNT_VALUE;
      if (wasSavedAccount) {
        this.request.iban = '';
        this.request.swiftBic = '';
        this.bankAccountType = 'DOMESTIC';
      }
      this.savePrimaryAccountAsDefault = this.primarySavedAccounts.length === 0;
      this.saveDraftLocally();
      this.cdr.markForCheck();
      return;
    }

    const chosen = this.primarySavedAccounts.find(a => a.id === accountId);
    if (chosen) {
      this.applyAccountToPrimaryFields(chosen);
      this.requestForm?.form.markAsDirty();
      this.saveDraftLocally();
      this.cdr.markForCheck();
    }
  }

  public onEurAccountSelected(accountId: string): void {
    if (!accountId || accountId === this.CUSTOM_ACCOUNT_VALUE) {
      const wasSavedAccount = this.selectedEurAccountId !== this.CUSTOM_ACCOUNT_VALUE;
      this.selectedEurAccountId = this.CUSTOM_ACCOUNT_VALUE;
      if (wasSavedAccount) {
        this.request.ibanEUR = '';
        this.request.swiftBicEUR = '';
        this.eurBankAccountType = 'DOMESTIC';
      }
      this.saveEurAccountAsDefault = this.eurSavedAccounts.length === 0;
      this.saveDraftLocally();
      this.cdr.markForCheck();
      return;
    }

    const chosen = this.eurSavedAccounts.find(a => a.id === accountId);
    if (chosen) {
      this.applyAccountToEurFields(chosen);
      this.requestForm?.form.markAsDirty();
      this.saveDraftLocally();
      this.cdr.markForCheck();
    }
  }

  public onPrimaryBankFieldEdited(): void {
    this.syncSelectedBankAccountIds();
    if (this.isPrimaryIbanAlreadySaved) {
      this.savePrimaryAccountToProfile = false;
    }
    this.cdr.markForCheck();
  }

  public onEurBankFieldEdited(): void {
    this.syncSelectedBankAccountIds();
    if (this.isEurIbanAlreadySaved) {
      this.saveEurAccountToProfile = false;
    }
    this.cdr.markForCheck();
  }

  public onSavePrimaryAccountToggle(checked: boolean): void {
    this.savePrimaryAccountToProfile = checked;
    if (checked && this.primarySavedAccounts.length === 0) {
      this.savePrimaryAccountAsDefault = true;
    }
  }

  public onSaveEurAccountToggle(checked: boolean): void {
    this.saveEurAccountToProfile = checked;
    if (checked && this.eurSavedAccounts.length === 0) {
      this.saveEurAccountAsDefault = true;
    }
  }

  public toggleSavePrimaryAccountAsDefault(): void {
    if (this.primarySavedAccounts.length > 0) {
      this.savePrimaryAccountAsDefault = !this.savePrimaryAccountAsDefault;
    }
  }

  public toggleSaveEurAccountAsDefault(): void {
    if (this.eurSavedAccounts.length > 0) {
      this.saveEurAccountAsDefault = !this.saveEurAccountAsDefault;
    }
  }

  public applyProfileBankDefaults(defaultBank: UserDefaultBankDetails | null, overrideExisting = false): void {
    const user = this.appService.currentUser;
    this.savedBankAccounts = getUserBankAccounts(defaultBank);

    if (!defaultBank || this.savedBankAccounts.length === 0) {
      if (overrideExisting || !this.request.accountHolderName?.trim()) {
        this.request.accountHolderName = user?.getDisplayName() || '';
      }
      if (this.isMixedCurrency && (overrideExisting || !this.request.accountHolderNameEUR?.trim())) {
        this.request.accountHolderNameEUR = user?.getDisplayName() || '';
      }
      this.syncSelectedBankAccountIds();
      return;
    }

    const plnBank = getDefaultBankAccount(defaultBank, 'PLN');
    const eurBank = getDefaultBankAccount(defaultBank, 'EUR');
    const isEur = this.request.currency === 'EUR' && !this.isMixedCurrency;
    const primaryBank = isEur ? (eurBank || plnBank) : plnBank;

    if (primaryBank) {
      if (overrideExisting || !this.request.accountHolderName?.trim()) {
        this.request.accountHolderName = primaryBank.accountHolderName || user?.getDisplayName() || '';
      }
      if (overrideExisting || !this.request.accountHolderAddress?.trim()) {
        this.request.accountHolderAddress = primaryBank.accountHolderAddress || '';
      }
      if (overrideExisting || !this.request.iban?.trim()) {
        this.bankAccountType = this.resolveSavedAccountType(primaryBank);
        this.request.iban = this.formatIban(primaryBank.iban || '', this.bankAccountType);
      } else if (this.request.iban) {
        this.bankAccountType = this.resolveExistingBankAccountType(
          this.request.iban,
          this.request.swiftBic,
          this.bankAccountType,
          this.primarySavedAccounts
        );
        this.request.iban = this.formatIban(this.request.iban, this.bankAccountType);
      }
      if (overrideExisting || !this.request.swiftBic?.trim()) {
        this.request.swiftBic = this.bankAccountType === 'INTERNATIONAL' ? (primaryBank.swiftBic || '') : '';
      }
    } else if (overrideExisting || !this.request.accountHolderName?.trim()) {
      this.request.accountHolderName = user?.getDisplayName() || '';
    }

    if (this.isMixedCurrency) {
      if (eurBank) {
        if (overrideExisting || !this.request.accountHolderNameEUR?.trim()) {
          this.request.accountHolderNameEUR = eurBank.accountHolderName || plnBank?.accountHolderName || user?.getDisplayName() || '';
        }
        if (overrideExisting || !this.request.accountHolderAddressEUR?.trim()) {
          this.request.accountHolderAddressEUR = eurBank.accountHolderAddress || plnBank?.accountHolderAddress || '';
        }
        if (overrideExisting || !this.request.ibanEUR?.trim()) {
          this.eurBankAccountType = this.resolveSavedAccountType(eurBank);
          this.request.ibanEUR = this.formatIban(eurBank.iban || '', this.eurBankAccountType);
        } else if (this.request.ibanEUR) {
          this.eurBankAccountType = this.resolveExistingBankAccountType(
            this.request.ibanEUR,
            this.request.swiftBicEUR,
            this.eurBankAccountType,
            this.eurSavedAccounts
          );
          this.request.ibanEUR = this.formatIban(this.request.ibanEUR, this.eurBankAccountType);
        }
        if (overrideExisting || !this.request.swiftBicEUR?.trim()) {
          this.request.swiftBicEUR = this.eurBankAccountType === 'INTERNATIONAL' ? (eurBank.swiftBic || '') : '';
        }
      } else if (overrideExisting || !this.request.accountHolderNameEUR?.trim()) {
        this.request.accountHolderNameEUR = user?.getDisplayName() || '';
      }
    }

    this.syncSelectedBankAccountIds();
  }

  private async syncProfileBankDetailsIfNeeded(): Promise<void> {
    const defaultBank = await this.refreshSavedBankAccounts();
    if (!defaultBank) {
      this.syncSelectedBankAccountIds();
      this.cdr.markForCheck();
      return;
    }

    const hasNoIban = !this.request.iban?.trim();
    const hasNoAddress = !this.request.accountHolderAddress?.trim();
    if (hasNoIban || hasNoAddress) {
      this.applyProfileBankDefaults(defaultBank, false);
    } else {
      this.syncSelectedBankAccountIds();
    }
    this.cdr.markForCheck();
  }

  private async syncBankDetailsOnCurrencyChange(newCurrency: Currency, isMixed: boolean): Promise<void> {
    const defaultBank = await this.refreshSavedBankAccounts();
    if (!defaultBank && !isMixed) return;

    const plnAccounts = getUserBankAccounts(defaultBank, 'PLN');
    const eurAccounts = getUserBankAccounts(defaultBank, 'EUR');
    const defaultPln = getDefaultBankAccount(defaultBank, 'PLN');
    const defaultEur = getDefaultBankAccount(defaultBank, 'EUR');

    const currentIban = normalizeIbanForComparison(this.request.iban);
    const isCurrentFromPln = Boolean(currentIban && plnAccounts.some(a => normalizeIbanForComparison(a.iban) === currentIban));
    const isCurrentFromEur = Boolean(currentIban && eurAccounts.some(a => normalizeIbanForComparison(a.iban) === currentIban));

    if (!isMixed) {
      if (newCurrency === 'EUR') {
        if (defaultEur?.iban && (!currentIban || isCurrentFromPln)) {
          this.applyAccountToPrimaryFields(defaultEur);
        }
      } else if (newCurrency === 'PLN') {
        if (defaultPln?.iban && (!currentIban || isCurrentFromEur)) {
          this.applyAccountToPrimaryFields(defaultPln);
        }
      }
    } else {
      if (defaultPln?.iban && (!currentIban || isCurrentFromEur)) {
        this.applyAccountToPrimaryFields(defaultPln);
      }
      if (defaultEur?.iban && !this.request.ibanEUR?.trim()) {
        this.applyAccountToEurFields(defaultEur);
      }
      if (!this.request.accountHolderNameEUR?.trim()) {
        this.request.accountHolderNameEUR =
          defaultEur?.accountHolderName || defaultPln?.accountHolderName || this.appService.currentUser?.getDisplayName() || '';
      }
      if (!this.request.accountHolderAddressEUR?.trim() && (defaultEur?.accountHolderAddress || defaultPln?.accountHolderAddress)) {
        this.request.accountHolderAddressEUR = defaultEur?.accountHolderAddress || defaultPln?.accountHolderAddress || '';
      }
    }

    this.syncSelectedBankAccountIds();
    if (!this.isEditMode) {
      this.saveDraftLocally();
    }
    this.cdr.markForCheck();
  }

  private async persistSelectedNewBankAccountsToProfile(): Promise<void> {
    const user = this.appService.currentUser;
    if (!user || user.isGuest) return;
    if (!this.savePrimaryAccountToProfile && !(this.isMixedCurrency && this.saveEurAccountToProfile)) {
      return;
    }

    const currentBank = await this.appService.getDefaultBankDetails();
    let nextAccounts: UserSavedBankAccount[] = [...getUserBankAccounts(currentBank)];
    let addedAny = false;

    const tryAddAccount = (
      currency: BankAccountCurrency,
      type: 'DOMESTIC' | 'INTERNATIONAL',
      holder?: string,
      address?: string,
      iban?: string,
      swift?: string,
      label?: string,
      makeDefault?: boolean
    ) => {
      if (nextAccounts.length >= MAX_SAVED_BANK_ACCOUNTS) return;
      const cleanIban = normalizeIbanForComparison(iban);
      if (!cleanIban) return;
      const isValidIban =
        type === 'DOMESTIC' ? this.isValidDomesticAccount(cleanIban) : this.isValidInternationalIban(cleanIban);
      if (!isValidIban) return;
      if (type === 'INTERNATIONAL' && !this.isValidSwift(swift)) return;

      const alreadyExists = nextAccounts.some(
        a => a.currency === currency && normalizeIbanForComparison(a.iban) === cleanIban
      );
      if (alreadyExists) return;

      const hasCurrencyAccounts = nextAccounts.some(a => a.currency === currency);
      const isDefault = Boolean(makeDefault) || !hasCurrencyAccounts;
      if (isDefault) {
        nextAccounts = nextAccounts.map(a => (a.currency === currency ? { ...a, isDefault: false } : a));
      }

      nextAccounts.push({
        id: generateBankAccountId(),
        currency,
        ...(label?.trim() ? { label: label.trim().slice(0, 80) } : {}),
        isDefault,
        accountType: type,
        ...(holder?.trim() ? { accountHolderName: holder.trim().slice(0, 150) } : {}),
        ...(address?.trim() ? { accountHolderAddress: address.trim().slice(0, 250) } : {}),
        iban: cleanIban,
        ...(type === 'INTERNATIONAL' && swift?.trim() ? { swiftBic: swift.trim().toUpperCase() } : {})
      });
      addedAny = true;
    };

    if (this.savePrimaryAccountToProfile) {
      tryAddAccount(
        this.primaryBankCurrency,
        this.bankAccountType,
        this.request.accountHolderName,
        this.request.accountHolderAddress,
        this.request.iban,
        this.request.swiftBic,
        this.savePrimaryAccountLabel,
        this.savePrimaryAccountAsDefault
      );
    }

    if (this.isMixedCurrency && this.saveEurAccountToProfile) {
      tryAddAccount(
        'EUR',
        this.eurBankAccountType,
        this.request.accountHolderNameEUR,
        this.request.accountHolderAddressEUR,
        this.request.ibanEUR,
        this.request.swiftBicEUR,
        this.saveEurAccountLabel,
        this.saveEurAccountAsDefault
      );
    }

    if (!addedAny) return;

    try {
      const updated = await this.appService.saveBankAccounts(nextAccounts);
      this.savedBankAccounts = getUserBankAccounts(updated);
      this.savePrimaryAccountToProfile = false;
      this.savePrimaryAccountLabel = '';
      this.savePrimaryAccountAsDefault = false;
      this.saveEurAccountToProfile = false;
      this.saveEurAccountLabel = '';
      this.saveEurAccountAsDefault = false;
    } catch (err) {
      console.warn('Request saved, but failed to save new bank account to profile', err);
    }
  }

  private async initNewRequest(): Promise<void> {
    const user = this.appService.currentUser;
    const currentUserId = user?.userId?.toLowerCase() || null;
    this.currentFormUserId = currentUserId;
    this.savePrimaryAccountToProfile = false;
    this.savePrimaryAccountLabel = '';
    this.savePrimaryAccountAsDefault = false;
    this.saveEurAccountToProfile = false;
    this.saveEurAccountLabel = '';
    this.saveEurAccountAsDefault = false;

    const defaultBank = await this.refreshSavedBankAccounts();

    const allowed = this.allowedRequestTypes;
    const defaultType: FinancialRequestType = allowed.includes('INVOICE_REIMBURSEMENT')
      ? 'INVOICE_REIMBURSEMENT'
      : (allowed[0] || 'INVOICE_REIMBURSEMENT');

    let initialSection = user?.section || user?.sectionCode || '';
    if (user?.availableSections?.length) {
      const match = user.availableSections.find(
        s => (s.name && s.name === initialSection) || (s.code && s.code === initialSection)
      );
      if (match) {
        initialSection = match.name || match.code;
      }
    }

    // Always clear legacy unscoped draft to prevent cross-account leaks
    try {
      localStorage.removeItem(this.LEGACY_DRAFT_KEY);
    } catch (_) {}

    const savedDraft = localStorage.getItem(this.draftKey);
    if (savedDraft) {
      try {
        const parsed = JSON.parse(savedDraft);
        const isDraftOwner = currentUserId && parsed._draftUserId && parsed._draftUserId === currentUserId;
        if (parsed && Object.keys(parsed).length > 0 && isDraftOwner) {
          const savedPrimaryType = parsed._bankAccountType;
          const savedEurType = parsed._eurBankAccountType;
          delete parsed._draftUserId;
          delete parsed._bankAccountType;
          delete parsed._eurBankAccountType;

          this.request = parsed;
          this.request.section = initialSection;
          this.request.country = user?.country || '';
          this.updateCountryFromSection();
          this.request.ticketAttachments = [];
          this.request.advanceAttachments = [];
          if (this.request.documents) {
             this.request.documents.forEach(d => delete d.attachment);
          }
          if (this.request.requestType === 'INVOICE_REIMBURSEMENT' && this.request.documents) {
            const today = new Date().toISOString().split('T')[0];
            this.request.documents.forEach(d => {
              if (!d.paidOn) d.paidOn = today;
              if (!d.saleDate) d.saleDate = today;
            });
          }
          this.recalculateTotals(true);
          this.lastResolvedCurrency = (this.request.currency || 'PLN') as Currency;
          this.lastWasMixedCurrency = this.isMixedCurrency;

          this.bankAccountType = this.resolveExistingBankAccountType(
            this.request.iban,
            this.request.swiftBic,
            savedPrimaryType,
            this.primarySavedAccounts
          );
          this.eurBankAccountType = this.resolveExistingBankAccountType(
            this.request.ibanEUR,
            this.request.swiftBicEUR,
            savedEurType,
            this.eurSavedAccounts
          );

          // Intelligently backfill empty bank fields from defaultBank without overriding existing draft values
          this.applyProfileBankDefaults(defaultBank, false);

          if (this.request.iban) {
            this.request.iban = this.formatIban(this.request.iban, this.bankAccountType);
          }
          if (this.request.ibanEUR) {
            this.request.ibanEUR = this.formatIban(this.request.ibanEUR, this.eurBankAccountType);
          }
          this.syncSelectedBankAccountIds();
          this.syncPresetModes();
          return;
        } else {
          // If draft does not match current user, remove it
          try {
            localStorage.removeItem(this.draftKey);
          } catch (_) {}
        }
      } catch (e) {
        console.error('Failed to parse draft', e);
        try {
          localStorage.removeItem(this.draftKey);
        } catch (_) {}
      }
    }

    this.isMixedCurrency = false;
    this.lastResolvedCurrency = 'PLN';
    this.lastWasMixedCurrency = false;
    this.request = {
      section: initialSection,
      country: user?.country || '',
      position: user?.isGuest ? (user.guestPosition || '') : '',
      positionPresetId: user?.isGuest ? user.guestPositionPresetId : undefined,
      sourceOfFunding: user?.isGuest ? (user.guestDefaultSourceOfFunding || '') : '',
      sourceOfFundingPresetId: user?.isGuest ? user.guestDefaultSourceOfFundingPresetId : undefined,
      requestType: defaultType,
      currency: 'PLN',
      totalGrossAmount: undefined,
      totalVatAmount: undefined,
      documents: [],
      accountHolderName: user?.getDisplayName() || '',
      accountHolderAddress: '',
      iban: '',
      swiftBic: '',
      accountHolderNameEUR: '',
      accountHolderAddressEUR: '',
      ibanEUR: '',
      swiftBicEUR: '',
      additionalRemarks: '',
      ticketAttachments: [],
      advanceAttachments: []
    };

    this.applyProfileBankDefaults(defaultBank, true);
    this.updateCountryFromSection();

    if (this.request.requestType === 'INVOICE_TO_PAY' || this.request.requestType === 'INVOICE_REIMBURSEMENT') {
      this.addDocumentItem();
    }
    this.syncPresetModes();
  }

  private updateCountryFromSection(): void {
    const user = this.appService.currentUser;
    if (!user || !this.request) return;

    const sections = user.availableSections || [];
    const currentSection = this.request.section;
    const matchedSection = sections.find(
      s => s.name === currentSection || s.code === currentSection
    );

    const sectionCode = matchedSection?.code || user.sectionCode;
    if (!sectionCode) return;

    const prefix = sectionCode.split('-')[0]?.toUpperCase().trim();
    if (!prefix || prefix.length < 2) return;

    const countries = user.availableCountries || [];
    const matchedCountry = countries.find(c => {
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
      this.request.country = matchedCountry.name || matchedCountry.code;
    } else if (user.country) {
      const uCountry = user.country.toUpperCase().trim();
      if (
        uCountry === prefix ||
        uCountry === `ESN ${prefix}` ||
        uCountry.startsWith(prefix) ||
        uCountry.startsWith(`ESN ${prefix} `) ||
        uCountry.endsWith(` (${prefix})`)
      ) {
        this.request.country = user.country;
      }
    }
  }

  public get requestDisplayId(): string {
    if (this.request.status === 'DRAFT' || !this.request.sequenceNumber) {
      const y = this.request.year || new Date(this.request.createdAt || Date.now()).getFullYear();
      return `—/${y}`;
    }
    return this.request.requestId || '';
  }

  public get isDraft(): boolean {
    return this.request.status === 'DRAFT';
  }

  public selectType(type: FinancialRequestType): void {
    const previousType = this.request.requestType;
    this.request.requestType = type;

    if (type === 'DELEGATION_SETTLEMENT') {
      this.request.currency = 'PLN';
    } else if (
      (type === 'INVOICE_TO_PAY' || type === 'INVOICE_REIMBURSEMENT')
    ) {
      if (!this.request.documents || this.request.documents.length === 0) {
        this.addDocumentItem();
      } else {
        if (type === 'INVOICE_REIMBURSEMENT') {
          const today = new Date().toISOString().split('T')[0];
          this.request.documents.forEach(d => {
            if (!d.paidOn) d.paidOn = today;
            if (!d.saleDate) d.saleDate = today;
          });
        }
        if (previousType === 'ADVANCE_PAYMENT' && this.request.currency) {
          this.request.documents.forEach(d => {
            d.currency = this.request.currency;
            if (this.request.currency === 'PLN' || this.request.currency === 'EUR') {
              d.originalCurrency = undefined;
              d.originalAmount = undefined;
              d.originalVatAmount = undefined;
              d.exchangeRate = undefined;
              d.exchangeDate = undefined;
            }
          });
        }
      }
    }
    this.recalculateTotals();
  }

  /* Multi-document operations */
  public addDocumentItem(): void {
    if (!this.request.documents) this.request.documents = [];

    if (this.request.documents.length >= this.maxDocuments) {
      this.showToast('REQUESTS.MAX_DOCUMENTS_REACHED', 'warning', { max: this.maxDocuments });
      return;
    }

    const lastDoc = this.request.documents[this.request.documents.length - 1];
    const defaultCurrency = lastDoc?.currency || this.request.currency || 'PLN';
    const today = new Date().toISOString().split('T')[0];
    const isReimbursement = this.request.requestType === 'INVOICE_REIMBURSEMENT';

    const newItem: InvoiceDocumentItem = {
      id: 'doc_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      invoiceNumber: '',
      ksefNumber: '',
      issuedBy: '',
      issuedOn: today,
      paymentDeadline: '',
      paidOn: isReimbursement ? today : '',
      saleDate: isReimbursement ? today : '',
      bankAccountDetails: '',
      currency: defaultCurrency,
      grossAmount: undefined as any,
      vatAmount: undefined as any,
      explanation: ''
    };

    if (isReimbursement && defaultCurrency !== 'PLN' && defaultCurrency !== 'EUR') {
      newItem.originalCurrency = defaultCurrency;
      this.onForeignCurrencyAmountOrDateChange(newItem);
    }

    this.request.documents.push(newItem);
    this.recalculateTotals();
  }

  public removeDocumentItem(index: number): void {
    if (this.request.documents && this.request.documents.length > 1) {
      this.request.documents.splice(index, 1);
      this.recalculateTotals();
    }
  }

  public onAmountWheel(event: Event): void {
    (event.target as HTMLElement)?.blur();
  }

  public recalculateTotals(skipBankSync = false): void {
    if (
      this.request.requestType === 'INVOICE_TO_PAY' ||
      this.request.requestType === 'INVOICE_REIMBURSEMENT'
    ) {
      if (this.request.documents && this.request.documents.length > 0) {
        const plnDocs = this.request.documents.filter((d) => (d.currency || 'PLN').toUpperCase() === 'PLN' || ((d.currency || 'PLN').toUpperCase() !== 'EUR' && d.exchangeRate));
        const eurDocs = this.request.documents.filter((d) => (d.currency || '').toUpperCase() === 'EUR');

        const plnTotals = this.requestsService.calculateTotals(plnDocs);
        const eurTotals = this.requestsService.calculateTotals(eurDocs);

        this.totalGrossPLN = plnTotals.totalGrossAmount;
        this.totalVatPLN = plnTotals.totalVatAmount;
        this.totalNetPLN = Math.max(0, Math.round((this.totalGrossPLN - this.totalVatPLN) * 100) / 100);

        this.totalGrossEUR = eurTotals.totalGrossAmount;
        this.totalVatEUR = eurTotals.totalVatAmount;
        this.totalNetEUR = Math.max(0, Math.round((this.totalGrossEUR - this.totalVatEUR) * 100) / 100);

        if (plnDocs.length > 0 && eurDocs.length > 0) {
          this.isMixedCurrency = true;
          this.request.currency = 'PLN';
          this.request.totalGrossAmount = Math.round((this.totalGrossPLN + this.totalGrossEUR) * 100) / 100;
          this.request.totalVatAmount = Math.round((this.totalVatPLN + this.totalVatEUR) * 100) / 100;
          this.totalNetAmount = Math.max(0, Math.round((this.request.totalGrossAmount - this.request.totalVatAmount) * 100) / 100);
        } else if (eurDocs.length > 0) {
          this.isMixedCurrency = false;
          this.request.currency = 'EUR';
          this.request.totalGrossAmount = this.totalGrossEUR;
          this.request.totalVatAmount = this.totalVatEUR;
          this.totalNetAmount = this.totalNetEUR;
        } else {
          this.isMixedCurrency = false;
          this.request.currency = 'PLN';
          this.request.totalGrossAmount = this.totalGrossPLN;
          this.request.totalVatAmount = this.totalVatPLN;
          this.totalNetAmount = this.totalNetPLN;
        }
      } else {
        this.isMixedCurrency = false;
        this.totalGrossPLN = 0;
        this.totalVatPLN = 0;
        this.totalNetPLN = 0;
        this.totalGrossEUR = 0;
        this.totalVatEUR = 0;
        this.totalNetEUR = 0;
        this.request.totalGrossAmount = 0;
        this.request.totalVatAmount = 0;
        this.totalNetAmount = 0;
      }
    } else if (this.request.requestType === 'ADVANCE_PAYMENT') {
      this.isMixedCurrency = false;
      this.request.totalGrossAmount = parseLocaleNumber(this.request.requestedAmountPLN) || 0;
      this.request.totalVatAmount = 0;
      this.request.currency = this.request.currency || 'PLN';
      this.totalNetAmount = this.request.totalGrossAmount;
    } else if (this.request.requestType === 'DELEGATION_SETTLEMENT') {
      this.isMixedCurrency = false;
      this.request.currency = 'PLN';
      this.request.totalGrossAmount = parseLocaleNumber(this.request.delegationTotalAmount) || 0;
      this.request.totalVatAmount = 0;
      this.totalNetAmount = this.request.totalGrossAmount;
    } else {
      this.isMixedCurrency = false;
      const gross = parseLocaleNumber(this.request.totalGrossAmount) || 0;
      const vat = parseLocaleNumber(this.request.totalVatAmount) || 0;
      this.totalNetAmount = Math.max(0, Math.round((gross - vat) * 100) / 100);
    }

    const currentCurrency = (this.request.currency || 'PLN') as Currency;
    const isMixed = this.isMixedCurrency;

    if (
      !skipBankSync &&
      !this.isEditMode &&
      (currentCurrency !== this.lastResolvedCurrency || isMixed !== this.lastWasMixedCurrency)
    ) {
      this.syncBankDetailsOnCurrencyChange(currentCurrency, isMixed);
      this.lastResolvedCurrency = currentCurrency;
      this.lastWasMixedCurrency = isMixed;
    }
  }

  public getDocNet(doc: InvoiceDocumentItem): number {
    const gross = Math.max(0, parseLocaleNumber(doc.originalCurrency ? doc.originalAmount : doc.grossAmount) || 0);
    const rawVat = parseLocaleNumber(doc.originalCurrency ? doc.originalVatAmount : doc.vatAmount) || 0;
    const vat = Math.max(0, rawVat);
    return Math.min(gross, Math.max(0, Math.round((gross - vat) * 100) / 100));
  }

  public getDocNetPLN(doc: InvoiceDocumentItem): number {
    const gross = Math.max(0, parseLocaleNumber(doc.grossAmount) || 0);
    const rawVat = parseLocaleNumber(doc.vatAmount) || 0;
    const vat = Math.max(0, rawVat);
    return Math.min(gross, Math.max(0, Math.round((gross - vat) * 100) / 100));
  }

  public onCurrencyChange(doc?: InvoiceDocumentItem): void {
    if (doc) {
      if (doc.currency !== 'PLN' && doc.currency !== 'EUR') {
        if (!doc.originalCurrency && doc.grossAmount !== undefined) {
          // Switching from PLN/EUR to Foreign: transfer the typed amount
          doc.originalAmount = doc.grossAmount;
          doc.originalVatAmount = doc.vatAmount;
        }
        if (doc.originalCurrency !== doc.currency || !doc.exchangeRate) {
          doc.originalCurrency = doc.currency;
          doc.exchangeRate = undefined;
          doc.exchangeDate = undefined;
          this.onForeignCurrencyAmountOrDateChange(doc);
        }
      } else if (doc.currency === 'PLN' || doc.currency === 'EUR') {
        if (doc.originalCurrency && doc.originalAmount !== undefined) {
          // Switching from Foreign to PLN/EUR: transfer the typed amount
          doc.grossAmount = doc.originalAmount;
          doc.vatAmount = doc.originalVatAmount !== undefined ? doc.originalVatAmount : 0;
        }
        doc.originalCurrency = undefined;
        doc.originalAmount = undefined;
        doc.originalVatAmount = undefined;
        doc.exchangeRate = undefined;
        doc.exchangeDate = undefined;
      }
    } else {
      // Global/Advance Payment currency changed: sync with existing document(s)
      if (this.request.currency && this.request.documents && this.request.documents.length > 0) {
        this.request.documents.forEach(d => {
          d.currency = this.request.currency;
          if (this.request.currency === 'PLN' || this.request.currency === 'EUR') {
            d.originalCurrency = undefined;
            d.originalAmount = undefined;
            d.originalVatAmount = undefined;
            d.exchangeRate = undefined;
            d.exchangeDate = undefined;
          }
        });
      }
    }
    this.recalculateTotals();
  }

  public onForeignAmountChange(doc: InvoiceDocumentItem): void {
    if (doc.exchangeRate) {
      const originalAmount = parseLocaleNumber(doc.originalAmount) || 0;
      doc.grossAmount = Math.round((originalAmount * doc.exchangeRate) * 100) / 100;

      const originalVat = parseLocaleNumber(doc.originalVatAmount) || 0;
      doc.vatAmount = Math.round((originalVat * doc.exchangeRate) * 100) / 100;
    } else {
      this.onForeignCurrencyAmountOrDateChange(doc);
    }
    this.recalculateTotals();
  }

  public onForeignDateChange(doc: InvoiceDocumentItem): void {
    if (this.request.requestType === 'INVOICE_REIMBURSEMENT' && doc.hasDifferentSaleDate && !doc.saleDate) {
      doc.saleDate = new Date().toISOString().split('T')[0];
    }
    if (doc.originalCurrency && doc.originalCurrency !== 'PLN' && doc.originalCurrency !== 'EUR') {
      this.onForeignCurrencyAmountOrDateChange(doc);
    }
  }

  public async onForeignCurrencyAmountOrDateChange(doc: InvoiceDocumentItem): Promise<void> {
    if (this.request.requestType !== 'INVOICE_REIMBURSEMENT') return;
    const currencyToUse = doc.originalCurrency || doc.currency;
    if (!currencyToUse || currencyToUse === 'PLN' || currencyToUse === 'EUR') return;

    doc.originalCurrency = currencyToUse;

    const baseDate = doc.hasDifferentSaleDate ? doc.saleDate : doc.issuedOn;
    if (!baseDate) return;

    const rateRes = await fetchNbpRateBeforeDate(currencyToUse, baseDate);
    if (rateRes) {
      doc.exchangeRate = rateRes.rate;
      doc.exchangeDate = rateRes.date;
      const originalGross = parseLocaleNumber(doc.originalAmount) || 0;
      const originalVat = parseLocaleNumber(doc.originalVatAmount) || 0;
      doc.grossAmount = Math.round(originalGross * doc.exchangeRate * 100) / 100;
      doc.vatAmount = Math.round(originalVat * doc.exchangeRate * 100) / 100;
    }
    this.recalculateTotals();
  }

  public setBankAccountType(type: 'DOMESTIC' | 'INTERNATIONAL'): void {
    this.bankAccountType = type;
    if (type === 'DOMESTIC') {
      this.request.swiftBic = '';
    }
    if (this.request.iban) {
      this.request.iban = this.formatIban(this.request.iban, type);
    }
    this.onPrimaryBankFieldEdited();
  }

  public formatDomesticAccount(value: string): string {
    return formatDomesticAccount(value);
  }

  public formatInternationalIban(value: string): string {
    return formatInternationalIban(value);
  }

  public formatSwift(value: string): string {
    return formatSwift(value);
  }

  public formatIban(value: string, forceType?: 'DOMESTIC' | 'INTERNATIONAL'): string {
    return formatIban(value, forceType || this.bankAccountType);
  }

  public setEurBankAccountType(type: 'DOMESTIC' | 'INTERNATIONAL'): void {
    this.eurBankAccountType = type;
    if (type === 'DOMESTIC') {
      this.request.swiftBicEUR = '';
    }
    if (this.request.ibanEUR) {
      this.request.ibanEUR = this.formatIban(this.request.ibanEUR, type);
    }
    this.onEurBankFieldEdited();
  }

  public getBankAccountMaxLength(type: 'DOMESTIC' | 'INTERNATIONAL'): number {
    return getBankAccountInputMaxLength(type);
  }

  public onBankAccountBeforeInput(event: Event, type: 'DOMESTIC' | 'INTERNATIONAL'): void {
    guardBankAccountBeforeInput(event, type);
  }

  public onPayoutIbanPaste(event: ClipboardEvent): void {
    const formatted = formatPastedBankAccount(event, this.bankAccountType);
    if (formatted !== null) {
      this.request.iban = formatted;
      this.onPrimaryBankFieldEdited();
    }
  }

  public onEurPayoutIbanPaste(event: ClipboardEvent): void {
    const formatted = formatPastedBankAccount(event, this.eurBankAccountType);
    if (formatted !== null) {
      this.request.ibanEUR = formatted;
      this.onEurBankFieldEdited();
    }
  }

  public onPayoutIbanInput(event: any): void {
    const raw = event?.target?.value ?? '';
    const formatted = this.bankAccountType === 'DOMESTIC'
      ? this.formatDomesticAccount(raw)
      : this.formatInternationalIban(raw);
    this.request.iban = formatted;
    if (event?.target && event.target.value !== formatted) {
      event.target.value = formatted;
    }
    this.onPrimaryBankFieldEdited();
  }

  public onPayoutSwiftInput(event: any): void {
    const raw = event?.target?.value ?? '';
    const formatted = this.formatSwift(raw);
    this.request.swiftBic = formatted;
    if (event?.target && event.target.value !== formatted) {
      event.target.value = formatted;
    }
    this.onPrimaryBankFieldEdited();
  }

  public onEurPayoutIbanInput(event: any): void {
    const raw = event?.target?.value ?? '';
    const formatted = this.eurBankAccountType === 'DOMESTIC'
      ? this.formatDomesticAccount(raw)
      : this.formatInternationalIban(raw);
    this.request.ibanEUR = formatted;
    if (event?.target && event.target.value !== formatted) {
      event.target.value = formatted;
    }
    this.onEurBankFieldEdited();
  }

  public onEurPayoutSwiftInput(event: any): void {
    const raw = event?.target?.value ?? '';
    const formatted = this.formatSwift(raw);
    this.request.swiftBicEUR = formatted;
    if (event?.target && event.target.value !== formatted) {
      event.target.value = formatted;
    }
    this.onEurBankFieldEdited();
  }

  public onSellerIbanInput(event: any, doc: InvoiceDocumentItem): void {
    const raw = (event.target?.value || '').trim();
    if (/^[A-Za-z]/.test(raw)) {
      doc.bankAccountDetails = this.formatInternationalIban(raw);
    } else {
      doc.bankAccountDetails = this.formatDomesticAccount(raw);
    }
  }

  public isValidDomesticAccount(val: string | undefined): boolean {
    return isValidDomesticAccount(val);
  }

  public isValidInternationalIban(val: string | undefined): boolean {
    return isValidInternationalIban(val);
  }

  public isValidSwift(val: string | undefined): boolean {
    return isValidSwift(val);
  }

  public get maxDocuments(): number {
    return this.appService.configurations?.requestsConfig?.maxDocumentsPerRequest || 30;
  }

  public get maxFinancialAmount(): number {
    return this.appService.configurations?.requestsConfig?.maxFinancialAmount || 10000000;
  }

  public getVatValidationMessage(doc: InvoiceDocumentItem): string {
    const rawGross = doc.originalCurrency ? doc.originalAmount : doc.grossAmount;
    const rawVat = doc.originalCurrency ? doc.originalVatAmount : doc.vatAmount;
    if (rawVat !== undefined && rawVat !== null && String(rawVat).includes('-')) {
      return 'REQUESTS.VALIDATION.VAT_NEGATIVE';
    }
    const gross = parseLocaleNumber(rawGross) ?? 0;
    const vat = parseLocaleNumber(rawVat);
    if (vat !== undefined && vat > gross) {
      return 'REQUESTS.VALIDATION.VAT_EXCEEDS_GROSS';
    }
    if (rawVat !== undefined && rawVat !== null && String(rawVat).trim() !== '' && vat === undefined) {
      return 'REQUESTS.VALIDATION.MAX_DECIMALS';
    }
    return 'REQUESTS.VALIDATION.VAT_EXCEEDS_GROSS';
  }

  public isValidSellerBank(val: string | undefined): boolean {
    return this.isValidDomesticAccount(val) || this.isValidInternationalIban(val);
  }

  public get isExpectedDateOrderInvalid(): boolean {
    const first = String(this.request?.expectedFirstExpenseDate || '').trim();
    const last = String(this.request?.expectedLastExpenseDate || '').trim();
    return (
      /^\d{4}-\d{2}-\d{2}$/.test(first) &&
      /^\d{4}-\d{2}-\d{2}$/.test(last) &&
      last < first
    );
  }

  public isFieldInvalid(field: string): boolean {
    if (!this.hasAttemptedSubmit) return false;
    switch (field) {
      case 'position':
        return !this.request.position?.trim();
      case 'sourceOfFunding':
        return !this.request.sourceOfFunding?.trim();
      case 'accountHolderName':
        return (
          this.request.requestType !== 'INVOICE_TO_PAY' &&
          !isValidAccountHolderName(this.request.accountHolderName)
        );
      case 'accountHolderAddress':
        return this.request.requestType !== 'INVOICE_TO_PAY' && !this.request.accountHolderAddress?.trim();
      case 'iban':
        if (this.request.requestType === 'INVOICE_TO_PAY') return false;
        return !isValidBankAccountNumber(this.request.iban, this.bankAccountType);
      case 'swiftBic':
        return this.request.requestType !== 'INVOICE_TO_PAY' &&
          this.bankAccountType === 'INTERNATIONAL' &&
          !this.isValidSwift(this.request.swiftBic);
      case 'accountHolderNameEUR':
        return (
          this.request.requestType !== 'INVOICE_TO_PAY' &&
          this.isMixedCurrency &&
          !isValidAccountHolderName(this.request.accountHolderNameEUR)
        );
      case 'accountHolderAddressEUR':
        return this.request.requestType !== 'INVOICE_TO_PAY' &&
          this.isMixedCurrency &&
          !this.request.accountHolderAddressEUR?.trim();
      case 'ibanEUR':
        if (this.request.requestType === 'INVOICE_TO_PAY' || !this.isMixedCurrency) return false;
        return !isValidBankAccountNumber(this.request.ibanEUR, this.eurBankAccountType);
      case 'swiftBicEUR':
        return this.request.requestType !== 'INVOICE_TO_PAY' &&
          this.isMixedCurrency &&
          this.eurBankAccountType === 'INTERNATIONAL' &&
          !this.isValidSwift(this.request.swiftBicEUR);
      case 'requestedAmountPLN': {
        if (this.request.requestType !== 'ADVANCE_PAYMENT') return false;
        const raw = this.request.requestedAmountPLN;
        if (raw === undefined || raw === null || String(raw).trim() === '') return true;
        if (String(raw).includes('-')) return true;
        const amt = parseLocaleNumber(raw);
        if (amt === undefined) return true;
        return amt < 0 || (amt > 0 && amt < 0.01) || amt > this.maxFinancialAmount;
      }
      case 'explanationAndBudget':
        return this.request.requestType === 'ADVANCE_PAYMENT' && !this.request.explanationAndBudget?.trim();
      case 'expectedFirstExpenseDate':
        return (
          this.request.requestType === 'ADVANCE_PAYMENT' &&
          !/^\d{4}-\d{2}-\d{2}$/.test(String(this.request.expectedFirstExpenseDate || '').trim())
        );
      case 'expectedLastExpenseDate': {
        if (this.request.requestType !== 'ADVANCE_PAYMENT') return false;
        const last = String(this.request.expectedLastExpenseDate || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(last)) return true;
        return this.isExpectedDateOrderInvalid;
      }
      case 'delegationFormAttachment':
        return this.request.requestType === 'DELEGATION_SETTLEMENT' && !this.request.delegationFormAttachment;
      case 'ticketAttachments':
        return this.request.requestType === 'DELEGATION_SETTLEMENT' &&
          (!this.request.ticketAttachments || this.request.ticketAttachments.length === 0);
      case 'delegationTotalAmount': {
        if (this.request.requestType !== 'DELEGATION_SETTLEMENT') return false;
        const raw = this.request.delegationTotalAmount;
        if (raw === undefined || raw === null || String(raw).trim() === '') return true;
        if (String(raw).includes('-')) return true;
        const amt = parseLocaleNumber(raw);
        if (amt === undefined) return true;
        return amt < 0 || (amt > 0 && amt < 0.01) || amt > this.maxFinancialAmount;
      }
      default:
        return false;
    }
  }

  public isDocFieldInvalid(doc: InvoiceDocumentItem, field: string): boolean {
    if (!this.hasAttemptedSubmit) return false;
    switch (field) {
      case 'invoiceNumber':
        return !doc.invoiceNumber?.trim();
      case 'issuedBy':
        return !doc.issuedBy?.trim();
      case 'issuedOn':
        return !doc.issuedOn;
      case 'saleDate':
        return this.request.requestType === 'INVOICE_REIMBURSEMENT' && !!doc.hasDifferentSaleDate && !doc.saleDate;
      case 'paymentDeadline':
        return this.request.requestType === 'INVOICE_TO_PAY' && !doc.paymentDeadline;
      case 'paidOn':
        return this.request.requestType === 'INVOICE_REIMBURSEMENT' && !doc.paidOn;
      case 'bankAccountDetails':
        return this.request.requestType === 'INVOICE_TO_PAY' && !this.isValidSellerBank(doc.bankAccountDetails);
      case 'grossAmount': {
        const raw = doc.originalCurrency ? doc.originalAmount : doc.grossAmount;
        if (raw === undefined || raw === null || String(raw).trim() === '') return true;
        if (String(raw).includes('-')) return true;
        const g = parseLocaleNumber(raw);
        if (g === undefined) return true;
        return g < 0 || (g > 0 && g < 0.01) || g > this.maxFinancialAmount;
      }
      case 'vatAmount': {
        const rawGross = doc.originalCurrency ? doc.originalAmount : doc.grossAmount;
        const rawVat = doc.originalCurrency ? doc.originalVatAmount : doc.vatAmount;
        if (rawVat === undefined || rawVat === null || String(rawVat).trim() === '') return true;
        if (String(rawVat).includes('-')) return true;
        const g = parseLocaleNumber(rawGross) ?? 0;
        const v = parseLocaleNumber(rawVat);
        if (v === undefined) return true;
        return v < 0 || (v > 0 && v < 0.01) || v > g;
      }
      case 'attachment':
        return !doc.attachment;
      default:
        return false;
    }
  }

  public onAdvanceAmountChange(): void {
    this.recalculateTotals();
  }

  public onDelegationAmountChange(): void {
    this.request.totalGrossAmount = parseLocaleNumber(this.request.delegationTotalAmount) || 0;
    this.request.totalVatAmount = 0;
    this.request.currency = 'PLN';
    this.totalNetAmount = this.request.totalGrossAmount;
  }

  /* File upload handling */
  public async onFileSelected(
    event: any,
    targetDoc: InvoiceDocumentItem,
    field: 'attachment' | 'proofOfPaymentAttachment'
  ): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;

    if (file.size > this.MAX_FILE_SIZE) {
      this.showToast('REQUESTS.VALIDATION.FILE_TOO_LARGE', 'warning', { max: `${this.MAX_FILE_SIZE_MB}MB` });
      if (event.target) event.target.value = '';
      return;
    }

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.LOADING') || 'Uploading...' });
    await loading.present();

    try {
      const res = await this.mediaService.uploadDocument(file);
      this.uploadTracker.release(targetDoc[field]?.s3Key);
      this.uploadTracker.track(res.s3Key);
      targetDoc[field] = {
        fileId: res.id,
        fileName: file.name,
        fileSize: file.size,
        contentType: file.type,
        s3Key: res.s3Key,
        uploadedAt: new Date().toISOString()
      };
    } catch (e: any) {
      console.error(e);
      const msg = e?.error?.message || e?.message;
      this.showToast(msg || 'REQUESTS.VALIDATION.UPLOAD_FAILED', 'danger');
    } finally {
      loading.dismiss();
    }
  }

  public removeAttachment(
    targetDoc: InvoiceDocumentItem,
    field: 'attachment' | 'proofOfPaymentAttachment'
  ): void {
    const prevKey = targetDoc[field]?.s3Key;
    targetDoc[field] = undefined;
    this.uploadTracker.release(prevKey);
  }

  public async onSingleFileSelected(event: any, field: 'delegationFormAttachment'): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;

    if (file.size > this.MAX_FILE_SIZE) {
      this.showToast('REQUESTS.VALIDATION.FILE_TOO_LARGE', 'warning', { max: `${this.MAX_FILE_SIZE_MB}MB` });
      if (event.target) event.target.value = '';
      return;
    }

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.LOADING') || 'Uploading...' });
    await loading.present();

    try {
      const res = await this.mediaService.uploadDocument(file);
      this.uploadTracker.release(this.request[field]?.s3Key);
      this.uploadTracker.track(res.s3Key);
      this.request[field] = {
        fileId: res.id,
        fileName: file.name,
        fileSize: file.size,
        contentType: file.type,
        s3Key: res.s3Key,
        uploadedAt: new Date().toISOString()
      };
    } catch (e: any) {
      console.error(e);
      const msg = e?.error?.message || e?.message;
      this.showToast(msg || 'REQUESTS.VALIDATION.UPLOAD_FAILED', 'danger');
    } finally {
      loading.dismiss();
    }
  }

  public readonly ALLOWED_ADVANCE_EXTENSIONS = ['pdf', 'xlsx', 'xls', 'docx', 'doc', 'png', 'jpg', 'jpeg', 'csv'];

  public getAttachmentIcon(attachment?: Partial<AttachmentFile>): string {
    const mime = String(attachment?.contentType || '').toLowerCase();
    const name = String(attachment?.fileName || '').toLowerCase();
    if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/.test(name)) {
      return 'image-outline';
    }
    if (mime === 'application/pdf' || /\.(pdf|docx?|xlsx?|csv)$/.test(name)) {
      return 'document-text-outline';
    }
    return 'document-attach-outline';
  }

  public async onMultipleFilesSelected(event: any, field: 'ticketAttachments' | 'advanceAttachments'): Promise<void> {
    const files: FileList = event.target?.files;
    if (!files || files.length === 0) return;

    if (!this.request[field]) this.request[field] = [];

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.LOADING') || 'Uploading...' });
    await loading.present();

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (field === 'advanceAttachments') {
          const ext = (file.name.split('.').pop() || '').toLowerCase();
          if (!this.ALLOWED_ADVANCE_EXTENSIONS.includes(ext)) {
            this.showToast('REQUESTS.VALIDATION.UNSUPPORTED_FILE_TYPE', 'warning', {
              types: this.ALLOWED_ADVANCE_EXTENSIONS.map(e => `.${e}`).join(', ')
            });
            continue;
          }
        }
        if (file.size > this.MAX_FILE_SIZE) {
          this.showToast('REQUESTS.VALIDATION.FILE_TOO_LARGE', 'warning', { max: `${this.MAX_FILE_SIZE_MB}MB` });
          continue;
        }

        const res = await this.mediaService.uploadDocument(file);
        this.uploadTracker.track(res.s3Key);
        this.request[field]!.push({
          fileId: res.id,
          fileName: file.name,
          fileSize: file.size,
          contentType: file.type,
          s3Key: res.s3Key,
          uploadedAt: new Date().toISOString()
        });
      }
    } catch (e: any) {
      console.error(e);
      const msg = e?.error?.message || e?.message;
      this.showToast(msg || 'REQUESTS.VALIDATION.UPLOAD_FAILED', 'danger');
    } finally {
      if (event?.target) {
        event.target.value = '';
      }
      loading.dismiss();
    }
  }

  public removeMultipleFile(field: 'ticketAttachments' | 'advanceAttachments', index: number): void {
    if (this.request[field]) {
      const [removed] = this.request[field]!.splice(index, 1);
      this.uploadTracker.release(removed?.s3Key);
    }
  }

  /* Save as DRAFT or SUBMITTED */
  public async save(targetStatus: 'DRAFT' | 'SUBMITTED'): Promise<void> {
    if (targetStatus === 'SUBMITTED') {
      this.hasAttemptedSubmit = true;
      const isValid = this.validateForSubmission();
      if (!isValid) {
        await this.showToast('REQUESTS.VALIDATION.FILL_ALL_REQUIRED', 'warning');
        setTimeout(() => {
          const firstInvalid = document.querySelector('.is-invalid');
          if (firstInvalid) {
            firstInvalid.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 100);
        return;
      }

      const confirmed = await this.confirmSubmissionModal();
      if (!confirmed) {
        return;
      }
    }

    this.isSubmitting = true;
    try {
      this.recalculateTotals();

      if (!this.isEditMode && this.appService.currentUser) {
        const u = this.appService.currentUser;
        const activeSection = u.section || u.sectionCode;
        if (activeSection) {
          this.request.section = activeSection;
          this.request.country = u.country || this.request.country || '';
          this.updateCountryFromSection();
        }
      }

      const currentUiLang: 'pl' | 'en' = this.appService.currentLanguage === 'en' ? 'en' : 'pl';
      const shouldSetPreferredLanguage = !this.isChangesRequested && !this.request.submittedAt;

      const requestToSave: Partial<FinancialRequest> = {
        ...this.request,
        ...(shouldSetPreferredLanguage ? { preferredLanguage: currentUiLang } : {}),
        ...(this.isMixedCurrency && this.request.requestType !== 'INVOICE_TO_PAY'
          ? {}
          : {
              accountHolderNameEUR: '',
              accountHolderAddressEUR: '',
              ibanEUR: '',
              swiftBicEUR: ''
            }),
        requestedAmountPLN: parseLocaleNumber(this.request.requestedAmountPLN),
        delegationTotalAmount: parseLocaleNumber(this.request.delegationTotalAmount),
        documents: this.request.documents?.map(doc => {
          const parsedGross = parseLocaleNumber(doc.grossAmount);
          const parsedVat = parseLocaleNumber(doc.vatAmount);
          const parsedOrigGross = parseLocaleNumber(doc.originalAmount);
          const parsedOrigVat = parseLocaleNumber(doc.originalVatAmount);
          const updatedDoc = {
            ...doc,
            grossAmount: parsedGross !== undefined ? parsedGross : doc.grossAmount,
            vatAmount: parsedVat !== undefined ? parsedVat : doc.vatAmount,
            originalAmount: parsedOrigGross !== undefined ? parsedOrigGross : doc.originalAmount,
            originalVatAmount: parsedOrigVat !== undefined ? parsedOrigVat : doc.originalVatAmount
          };
          if (doc.currency !== 'PLN' && doc.currency !== 'EUR' && doc.originalCurrency && doc.exchangeRate) {
            return {
              ...updatedDoc,
              currency: 'PLN' as any
            };
          }
          return updatedDoc;
        })
      };

      const effectiveStatus =
        targetStatus === 'DRAFT' && this.isChangesRequested
          ? 'CHANGES_REQUESTED'
          : targetStatus;

      const saved = await this.requestsService.saveRequest(requestToSave, effectiveStatus);
      const savedKeys: Array<string | undefined> = [
        saved.delegationFormAttachment?.s3Key,
        ...(saved.ticketAttachments || []).map((a) => a?.s3Key),
        ...(saved.advanceAttachments || []).map((a) => a?.s3Key),
        ...(saved.otherReceipts || []).map((a) => a?.s3Key),
        saved.paymentConfirmationAttachment?.s3Key,
        ...(saved.paymentConfirmationAttachments || []).map((a) => a?.s3Key)
      ];
      for (const d of saved.documents || []) {
        savedKeys.push(d?.attachment?.s3Key, d?.proofOfPaymentAttachment?.s3Key);
        for (const a of d?.proofOfPaymentAttachments || []) {
          savedKeys.push(a?.s3Key);
        }
      }
      this.uploadTracker.markSaved(savedKeys);

      if (!this.isEditMode) {
        try {
          localStorage.removeItem(this.draftKey);
          localStorage.removeItem(this.LEGACY_DRAFT_KEY);
        } catch (_) {}
      }

      if (this.request.requestType !== 'INVOICE_TO_PAY') {
        await this.persistSelectedNewBankAccountsToProfile();
      }

      const msgKey =
        targetStatus === 'DRAFT'
          ? 'REQUESTS.DRAFT_SAVED_SUCCESS'
          : this.isChangesRequested
          ? 'REQUESTS.RESUBMITTED_SUCCESS'
          : 'REQUESTS.SUBMITTED_SUCCESS';

      await this.showToast(msgKey, 'success');
      this.router.navigate(['/t/requests'], { replaceUrl: true });
    } catch (err: any) {
      console.error('Failed to save request', err);
      const rawDetail = err?.error?.message || err?.message || err;
      const detailStr = typeof rawDetail === 'string' ? rawDetail : String(rawDetail);
      const translatedDetail = this.translate.instant(detailStr);
      const detail =
        translatedDetail && translatedDetail !== detailStr ? translatedDetail : detailStr;
      const prefix = this.translate.instant('REQUESTS.SAVE_FAILED');
      await this.showToast(`${prefix}: ${detail}`, 'danger');
    } finally {
      this.isSubmitting = false;
    }
  }

  private async confirmSubmissionModal(): Promise<boolean> {
    return new Promise(async (resolve) => {
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('REQUESTS.CONFIRM_SUBMIT_TITLE'),
        message: this.translate.instant('REQUESTS.CONFIRM_SUBMIT_MESSAGE'),
        buttons: [
          {
            text: this.translate.instant('COMMON.CANCEL'),
            role: 'cancel',
            handler: () => resolve(false)
          },
          {
            text: this.translate.instant('COMMON.SUBMIT_REQUEST'),
            role: 'confirm',
            handler: () => resolve(true)
          }
        ]
      });
      await alert.present();
    });
  }

  private computePlainGrossAmounts(): { plnAmount: number; eurAmount: number } {
    if (this.request.requestType === 'ADVANCE_PAYMENT') {
      const advAmount =
        parseLocaleNumber(this.request.requestedAmountPLN ?? this.request.totalGrossAmount) || 0;
      const curr = (this.request.currency || 'PLN').toUpperCase();
      return {
        plnAmount: curr === 'PLN' ? advAmount : 0,
        eurAmount: curr === 'EUR' ? advAmount : 0
      };
    }
    if (this.request.requestType === 'DELEGATION_SETTLEMENT') {
      return {
        plnAmount: parseLocaleNumber(this.request.delegationTotalAmount ?? this.request.totalGrossAmount) || 0,
        eurAmount: 0
      };
    }
    if (this.request.documents && this.request.documents.length > 0) {
      const plnSum = this.request.documents
        .filter((d) => (d.currency || 'PLN').toUpperCase() !== 'EUR')
        .reduce((acc, d) => acc + (parseLocaleNumber(d.grossAmount) || 0), 0);
      const eurSum = this.request.documents
        .filter((d) => (d.currency || '').toUpperCase() === 'EUR')
        .reduce((acc, d) => acc + (parseLocaleNumber(d.grossAmount) || 0), 0);
      return {
        plnAmount: Math.round(plnSum * 100) / 100,
        eurAmount: Math.round(eurSum * 100) / 100
      };
    }
    const fallbackAmount = parseLocaleNumber(this.request.totalGrossAmount) || 0;
    const curr = (this.request.currency || 'PLN').toUpperCase();
    return {
      plnAmount: curr === 'PLN' ? fallbackAmount : 0,
      eurAmount: curr === 'EUR' ? fallbackAmount : 0
    };
  }

  private validateForSubmission(): boolean {
    this.recalculateTotals(true);
    const user = this.appService.currentUser;
    if (user?.isGuest) {
      if (!this.isTypeAllowed(this.request.requestType as FinancialRequestType)) {
        this.showToast('CONFIGURATIONS.GUEST_TYPE_NOT_ALLOWED', 'danger');
        return false;
      }
      const { plnAmount, eurAmount } = this.computePlainGrossAmounts();
      const totalGross = parseLocaleNumber(this.request.totalGrossAmount) || 0;
      const exceedsPlnOrEstimatedEur =
        totalGross > (user.guestMaxAmount || Infinity) ||
        plnAmount > (user.guestMaxAmount || Infinity) ||
        (eurAmount > 0 && plnAmount + eurAmount * 4.0 > (user.guestMaxAmount || Infinity));
      if (user.guestMaxAmount && exceedsPlnOrEstimatedEur) {
        this.showToast('CONFIGURATIONS.GUEST_LIMIT_EXCEEDED', 'danger', { amount: user.guestMaxAmount });
        return false;
      }
    }

    if (!this.request.section?.trim()) {
      this.request.section = user?.section || user?.sectionCode || '';
    }

    if (!this.request.position?.trim()) return false;
    if (!this.request.sourceOfFunding?.trim()) return false;

    // Only require personal payout bank account when federation pays the applicant directly
    if (this.request.requestType !== 'INVOICE_TO_PAY') {
      if (
        !this.isAccountPreviewComplete(
          this.request.accountHolderName,
          this.request.accountHolderAddress,
          this.request.iban,
          this.request.swiftBic,
          this.bankAccountType
        )
      ) {
        return false;
      }

      if (
        this.isMixedCurrency &&
        !this.isAccountPreviewComplete(
          this.request.accountHolderNameEUR,
          this.request.accountHolderAddressEUR,
          this.request.ibanEUR,
          this.request.swiftBicEUR,
          this.eurBankAccountType
        )
      ) {
        return false;
      }
    }

    if (
      this.request.requestType === 'INVOICE_TO_PAY' ||
      this.request.requestType === 'INVOICE_REIMBURSEMENT'
    ) {
      if (!this.request.documents || this.request.documents.length === 0) {
        return false;
      }
      if (this.request.documents.length > this.maxDocuments) {
        return false;
      }

      for (let i = 0; i < this.request.documents.length; i++) {
        const doc = this.request.documents[i];
        if (!doc.invoiceNumber?.trim()) return false;
        if (!doc.issuedBy?.trim()) return false;
        if (!doc.issuedOn) return false;

        if (this.request.requestType === 'INVOICE_TO_PAY') {
          if (!doc.paymentDeadline) return false;
          if (!doc.bankAccountDetails?.trim() || !this.isValidSellerBank(doc.bankAccountDetails)) {
            return false;
          }
        }

        if (this.request.requestType === 'INVOICE_REIMBURSEMENT') {
          if (!doc.paidOn) return false;
          if (doc.hasDifferentSaleDate && !doc.saleDate) return false;
        }

        const rawGross = doc.originalCurrency ? doc.originalAmount : doc.grossAmount;
        const rawVat = doc.originalCurrency ? doc.originalVatAmount : doc.vatAmount;

        if (rawGross === undefined || rawGross === null || String(rawGross).trim() === '') return false;
        if (rawVat === undefined || rawVat === null || String(rawVat).trim() === '') return false;
        if (String(rawGross).includes('-') || String(rawVat).includes('-')) return false;

        const gross = parseLocaleNumber(rawGross);
        if (gross === undefined || gross < 0 || (gross > 0 && gross < 0.01) || gross > this.maxFinancialAmount) {
          return false;
        }
        const vat = parseLocaleNumber(rawVat);
        if (vat === undefined || vat < 0 || (vat > 0 && vat < 0.01) || vat > gross) {
          return false;
        }
        if (!doc.attachment) return false;
      }
    } else if (this.request.requestType === 'ADVANCE_PAYMENT') {
      const rawAdv = this.request.requestedAmountPLN;
      if (rawAdv === undefined || rawAdv === null || String(rawAdv).trim() === '') return false;
      if (String(rawAdv).includes('-')) return false;
      const advAmt = parseLocaleNumber(rawAdv);
      if (advAmt === undefined || advAmt < 0 || (advAmt > 0 && advAmt < 0.01) || advAmt > this.maxFinancialAmount) {
        return false;
      }
      if (!this.request.explanationAndBudget?.trim()) {
        return false;
      }
      const firstDate = String(this.request.expectedFirstExpenseDate || '').trim();
      const lastDate = String(this.request.expectedLastExpenseDate || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(firstDate) || !/^\d{4}-\d{2}-\d{2}$/.test(lastDate)) {
        return false;
      }
      if (lastDate < firstDate) {
        return false;
      }
    } else if (this.request.requestType === 'DELEGATION_SETTLEMENT') {
      const rawDel = this.request.delegationTotalAmount ?? this.request.totalGrossAmount;
      if (rawDel === undefined || rawDel === null || String(rawDel).trim() === '') return false;
      if (String(rawDel).includes('-')) return false;
      const amt = parseLocaleNumber(rawDel);
      if (amt === undefined || amt < 0 || (amt > 0 && amt < 0.01) || amt > this.maxFinancialAmount) {
        return false;
      }
      if (!this.request.delegationFormAttachment) {
        return false;
      }
      if (!this.request.ticketAttachments || this.request.ticketAttachments.length === 0) {
        return false;
      }
    }

    return true;
  }

  public get guestInstructionsText(): string {
    const userInst = this.appService.currentUser?.guestInstructions;
    const globalInst = this.appService.configurations?.guestAccessInstructions;
    const inst = (userInst && (userInst.pl || userInst.en)) ? userInst : globalInst;
    if (!inst) return '';
    return this.appService.currentLanguage === 'pl'
      ? (inst.pl || inst.en || '')
      : (inst.en || inst.pl || '');
  }

  public async resetForm(): Promise<void> {
    const confirm = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.RESET'),
      message: this.translate.instant('REQUESTS.CONFIRM_RESET'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          handler: async () => {
            this.hasAttemptedSubmit = false;
            const requestIdToReload = this.editId || this.request.requestId;
            if (this.isEditMode && requestIdToReload) {
              const loading = await this.loadingCtrl.create({
                message: this.translate.instant('COMMON.LOADING') || 'Loading...'
              });
              await loading.present();
              try {
                await this.loadExistingRequest(requestIdToReload);
                this.uploadTracker.cleanupAll();
                this.requestForm?.form.markAsPristine();
                this.requestForm?.form.markAsUntouched();
                this.requestForm?.form.updateValueAndValidity();
                this.cdr.markForCheck();
              } catch (err: any) {
                console.error('Failed to reset draft form', err);
                await this.showToast(err.message || 'Error reloading request', 'danger');
              } finally {
                await loading.dismiss();
              }
            } else if (!this.isEditMode) {
              this.uploadTracker.cleanupAll();
              try {
                localStorage.removeItem(this.draftKey);
                localStorage.removeItem(this.LEGACY_DRAFT_KEY);
              } catch (_) {}
              await this.initNewRequest();
              this.requestForm?.form.markAsPristine();
              this.requestForm?.form.markAsUntouched();
              this.requestForm?.form.updateValueAndValidity();
              this.cdr.markForCheck();
            }
          }
        }
      ]
    });
    await confirm.present();
  }

  public goBack(): void {
    this.router.navigate(['/t/requests']);
  }

  public get showSectionInfo(): boolean {
    const user = this.appService.currentUser;
    if (!user || user.isGuest) return false;
    if ((user.availableSections?.length || 0) <= 1) return false;
    return (
      !this.isEditMode ||
      !this.request.userId ||
      this.request.userId.toLowerCase() === user.userId.toLowerCase()
    );
  }

  public get activeFormSectionLabel(): string {
    if (this.isEditMode && this.request?.section?.trim()) {
      return this.request.section.trim();
    }
    const user = this.appService.currentUser;
    return (user?.section || user?.sectionCode || this.request?.section || '').trim();
  }

  public get canLinkSectionToProfile(): boolean {
    return !this.isEditMode;
  }

  public goToProfileSectionSettings(): void {
    if (!this.isEditMode && this.requestForm?.dirty) {
      this.saveDraftLocally();
    }
    this.router.navigate(['/t/profile']);
  }

  private async showToast(messageKey: string, color: string, interpolateParams?: any): Promise<void> {
    const msg = this.translate.instant(messageKey, interpolateParams);
    const toast = await this.toastCtrl.create({
      message: msg && msg !== messageKey ? msg : messageKey,
      duration: 3500,
      position: 'bottom',
      color
    });
    await toast.present();
  }
}
