import { Component, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, IonContent, IonInput, IonSelect, LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';

import { environment as env } from '@env';
import { AppService } from '@app/app.service';
import { copyTextToClipboard } from '@app/utils/clipboard-utils';
import { ConfigurationsService } from './configurations.service';
import { MediaService } from '@app/common/media.service';
import { UsersService } from '@app/common/users.service';
import { RoleEditorComponent } from './roleEditor.component';
import { UserRoleMappingsComponent } from './userRoleMappings.component';
import { GuestInviteModalComponent } from './guestInviteModal.component';
import { GuestInstructionsModalComponent } from './guestInstructionsModal.component';
import { AppLockMessageModalComponent } from './appLockMessageModal.component';
import { EmailTemplateComponent } from './emailTemplate/emailTemplate.component';
import { OAuthRolesModalComponent } from './oauthRolesModal.component';
import { ThreadSubjectModalComponent } from './threadSubjectModal.component';
import { UserDetailsModalComponent } from './userDetailsModal.component';
import { FieldPresetEditorModalComponent } from './fieldPresetEditorModal.component';
import { FinancesStateService } from '@app/services/finances-state.service';
import { FinancesService } from '@app/services/finances.service';
import { KsefSyncService } from '@app/services/ksef-sync.service';
import { AssignedContextsService } from '@app/services/assigned-contexts.service';
import { AnnualBudget } from '@models/annual-budget.model';

import {
  AppPermission,
  Configurations,
  ConfigurationPageSection,
  CustomRole,
  DEFAULT_CONFIGURATIONS,
  DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER,
  BuiltInRole,
  GuestInvitation,
  FinancialRequestType,
  EmailTemplates,
  EmailTemplateTypes,
  OAUTH_ROLE_OPTIONS,
  SECTION_OAUTH_ROLE_SUFFIXES,
  DEFAULT_SECTION_PORTAL_CONFIGURATION,
  DEFAULT_BUDGET_PORTAL_CONFIGURATION,
  UsersOriginDisplayOptions,
  CsvColumnCategory,
  CsvExportColumnConfig,
  DEFAULT_CSV_EXPORT_SETTINGS,
  DEFAULT_BANK_EXPORT_SETTINGS,
  DEFAULT_FINANCES_PAGE_SECTIONS_ORDER,
  FinancesPageSection,
  NumberFormatMode,
  DateFormatOption,
  DEFAULT_FINANCES_CONFIGURATIONS,
  DEFAULT_MAX_FILE_UPLOAD_SIZE_MB,
  MAX_FILE_UPLOAD_SIZE_MB_MIN,
  MAX_FILE_UPLOAD_SIZE_MB_MAX,
  DEFAULT_KSEF_CONFIGURATION,
  cleanKsefModuleConfiguration,
  KsefModuleConfiguration,
  ClosedYearAttachment,
  ClosedYearRecord,
  DEFAULT_OVERDUE_REMINDER_GRACE_DAYS,
  DEFAULT_OVERDUE_REMINDER_TEMPLATE,
  DEFAULT_OVERDUE_REMINDER_SNIPPETS,
  OverdueReminderSnippets,
  normalizeOverdueReminderSnippets,
  resolveLocalizedAppTitles,
  FieldPresetOption,
  resolveFieldPresetLabel
} from '@models/configurations.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { buildOverduePaymentReminder } from '@models/overdue-reminder.util';
import { getWarsawTodayIso, fetchNbpRateBeforeDate } from '@app/utils/nbp-currency.util';
import { round2 } from '@models/accounting-document.model';
import {
  ClosingBalancesFromPrevYearResult,
  computeClosingBalancesFromPrevYear
} from '@app/tabs/finances/utils/opening-balances-closing.util';
import { resolveMySectionPortalUrl } from '@app/utils/app-url.util';
import { formatNip, isValidPolishNip, normalizeNip } from '@models/nip.util';
import { User } from '@models/user.model';
import {
  transliteratePolishToAscii,
  cleanPolishBankAccount,
  formatBankTransferTitle
} from '@app/services/requests.service';
import { normalizeSearchText } from '@models/search.util';
import { ALL_CASHFLOW_SHEET_IDS } from '@app/tabs/finances/utils/cashflow-xlsx-export.util';
import { loadAndGenerateFullCashflowXlsx } from '@app/tabs/finances/utils/cashflow-xlsx-loader.util';
import { ALL_DOCUMENTS_ZIP_CATEGORIES } from '@app/tabs/finances/utils/documents-zip-export.util';
import { buildDocumentsZipArchive } from '@app/tabs/finances/utils/documents-zip-loader.util';

export type ConfigurationViewSection = 'OVERVIEW' | ConfigurationPageSection;

export interface ConfigOverviewPill {
  text: string;
  tone: 'ok' | 'warn' | 'info' | 'neutral';
  dot?: boolean;
}

export interface ConfigOverviewShortcut {
  section: ConfigurationPageSection;
  labelKey: string;
  keywords: string;
  anchorId?: string;
  exportSubtab?: 'DOCUMENTS' | 'REQUESTS' | 'BANK';
}

export interface ConfigOverviewTile {
  section: ConfigurationPageSection;
  icon: string;
  color: 'cyan' | 'indigo' | 'amber' | 'emerald' | 'pink' | 'slate';
  titleKey: string;
  descKey: string;
  keywords: string;
  pills: ConfigOverviewPill[];
}

export interface ConfigOverviewGroup {
  id: 'ACCESS' | 'FINANCES_GROUP' | 'PORTALS_COMM' | 'MODULES' | 'SYSTEM';
  titleKey: string;
  tiles: ConfigOverviewTile[];
}

@Component({
  selector: 'app-configurations',
  templateUrl: './configurations.page.html',
  styleUrls: ['./configurations.page.scss']
})
export class ConfigurationsPage implements OnInit, OnDestroy {
  public EmailTemplates = EmailTemplates;
  public EmailTemplateTypes = EmailTemplateTypes;
  public UODP = UsersOriginDisplayOptions;
  public usersOriginDisplayOptions = [
    { key: 'BOTH', value: UsersOriginDisplayOptions.BOTH },
    { key: 'COUNTRY', value: UsersOriginDisplayOptions.COUNTRY },
    { key: 'SECTION', value: UsersOriginDisplayOptions.SECTION }
  ];

  configurations: Configurations =
    this.app?.configurations || new Configurations({ PK: Configurations.PK });

  @ViewChild(IonContent) content?: IonContent;
  @ViewChild('customRoleSelect') customRoleSelect?: IonSelect;
  @ViewChild('adminInput') adminInput?: IonInput;
  @ViewChild('managerInput') managerInput?: IonInput;
  @ViewChild('auditorInput') auditorInput?: IonInput;

  adminSearchInput: string = '';
  showAdminSuggestions: boolean = false;

  managerSearchInput: string = '';
  showManagerSuggestions: boolean = false;

  auditorSearchInput: string = '';
  showAuditorSuggestions: boolean = false;

  selectedCustomRoleId: string | null = null;

  private handledImpersonationSessionId = -1;
  private userSub?: Subscription;
  private queryParamsSub?: Subscription;

  pageSection: ConfigurationViewSection = 'OVERVIEW';
  pageSections: ConfigurationPageSection[] =
    this.configurations?.configurationPageSectionsOrder?.length
      ? [...this.configurations.configurationPageSectionsOrder]
      : [...DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER];
  overviewSearchQuery: string = '';
  highlightedConfigAnchorId: string | null = null;
  private highlightAnchorTimer?: ReturnType<typeof setTimeout>;

  timezones: string[] = (Intl as any).supportedValuesOf
    ? (Intl as any).supportedValuesOf('timeZone')
    : ['Europe/Warsaw', 'UTC'];

  guestFilterStatus: 'ALL' | 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED' = 'ALL';
  guestSearchQuery: string = '';
  oauthRoleOptions: string[] = [];

  usersList: User[] = [];
  loadingUsers: boolean = false;
  userSearchQuery: string = '';
  userFilterStatus: 'ALL' | 'ACTIVE' | 'SUSPENDED' = 'ALL';

  selectedExportCategory: CsvColumnCategory | 'ALL' = 'ALL';
  exportCategories: (CsvColumnCategory | 'ALL')[] = [
    'ALL',
    'METADATA',
    'APPLICANT',
    'FINANCIAL',
    'BANKING',
    'REMARKS'
  ];
  exportHeaderLangTab: 'en' | 'pl' = 'en';
  exportSubtab: 'DOCUMENTS' | 'REQUESTS' | 'BANK' = 'DOCUMENTS';

  selectedOpeningBalanceYear: number = new Date().getFullYear();
  openingBalanceBudgetMap: Record<number, AnnualBudget | null> = {};
  private openingBalanceLoadSeq: number = 0;
  private nbpOpeningRateCache: Record<string, { rate: number; date: string }> = {};
  isOpeningBalanceLoading: boolean = false;
  isUpdatingOpeningBalanceLock: boolean = false;
  isSavingOpeningBalances: boolean = false;
  isLoadingClosingDefaults: boolean = false;
  prevClosingDefaults: ClosingBalancesFromPrevYearResult | null = null;
  openingBalancesDraft = {
    bankPln: 0,
    bankEur: 0,
    eurExchangeRate: 0,
    eurExchangeDate: '',
    termDepositsPln: 0,
    sectionReservesPln: 0,
    cashDeskPln: 0,
    unspentSurplusPln: 0
  };
  uploadingClosedYearSlot: string | null = null;
  closedYearSignedUrlsMap: Record<
    number,
    {
      statement: ClosedYearAttachment[];
      resolution: ClosedYearAttachment[];
      auditArchive: ClosedYearAttachment[];
    }
  > = {};

  // KSeF Settings & Credentials state
  ksefStatusLoading: boolean = false;
  ksefConfigLoaded: boolean = false;
  ksefStatusLoadError: boolean = false;
  private isApplyingKsefConfig: boolean = false;
  private lastSavedKsefConfigJson: string | null = null;
  private updateConfigurationsQueue: Promise<boolean> = Promise.resolve(true);
  private pendingUpdateCount: number = 0;
  private savingLoading: HTMLIonLoadingElement | null = null;
  private bankTitleSnapshot = new Map<string, string>();
  private updatedAtTransitions = new Map<string, string>();
  private updateConflictEpoch: number = 0;
  ksefStatusData: any = null;
  ksefCertPemInput: string = '';
  ksefKeyPemInput: string = '';
  ksefPassphraseInput: string = '';
  ksefSubjectIdentifierType: 'certificateSubject' | 'certificateFingerprint' = 'certificateSubject';

  readonly sectionOAuthRoleSuffixes = SECTION_OAUTH_ROLE_SUFFIXES;
  readonly defaultMaxFileUploadSizeMB = env.idea?.app?.maxFileUploadSizeMB ?? DEFAULT_MAX_FILE_UPLOAD_SIZE_MB;
  customBudgetRolePatternsText: string = '';

  readonly overdueReminderPlaceholders: string[] = [
    '{{sectionName}}',
    '{{overdueAmount}}',
    '{{invoicesDetails}}',
    '{{graceDays}}',
    '{{deadlineDate}}',
    '{{invoiceReference}}',
    '{{overdueCount}}',
    '{{appTitleEN}}',
    '{{appTitlePL}}',
    '{{mySectionUrl}}'
  ];
  overdueReminderGraceDaysDraft: number = DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
  overdueReminderTemplateDraft: string = DEFAULT_OVERDUE_REMINDER_TEMPLATE;
  overdueReminderSnippetsDraft: OverdueReminderSnippets = { ...DEFAULT_OVERDUE_REMINDER_SNIPPETS };
  showOverdueReminderSnippets: boolean = false;
  overdueReminderPreviewMode: 'SINGLE' | 'MULTIPLE' = 'SINGLE';
  showOverdueReminderPreview: boolean = false;
  showKsefCredentialsForm: boolean = false;
  isSavingKsefCredentials: boolean = false;
  isTestingKsef: boolean = false;
  ksefSingleInvoiceNumber: string = '';
  isImportingKsefInvoice: boolean = false;

  get isSyncingKsef(): boolean {
    return this.ksefSyncService.isSyncing;
  }

  constructor(
    private modalCtrl: ModalController,
    private alertCtrl: AlertController,
    private loadingCtrl: LoadingController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private configurationsService: ConfigurationsService,
    private mediaService: MediaService,
    private usersService: UsersService,
    private route: ActivatedRoute,
    private router: Router,
    public app: AppService,
    private financesStateService: FinancesStateService,
    private financesService: FinancesService,
    public ksefSyncService: KsefSyncService,
    public assignedContextsService: AssignedContextsService
  ) {}

  private isOnConfigurationsRoute(): boolean {
    const path = String(this.router?.url || '').split('?')[0];
    return path === '/t/configurations' || path.startsWith('/t/configurations/');
  }

  ionViewWillEnter(): void {
    if (this.app.isImpersonating) {
      if (
        this.handledImpersonationSessionId !== this.app.impersonationSessionId ||
        !this.canAccessPageSection(this.pageSection)
      ) {
        this.handledImpersonationSessionId = this.app.impersonationSessionId;
        const firstAccessible = this.resolveDefaultSection();
        if (firstAccessible) {
          this.pageSection = firstAccessible;
          this.onPageSectionChange(firstAccessible);
        } else if (!this.canAccessPageSection(this.pageSection)) {
          this.app.goTo(['/t/home']);
          return;
        }
      }
      return;
    }

    this.handledImpersonationSessionId = this.app.impersonationSessionId;

    const targetSection = (
      this.route.snapshot.queryParamMap.get('section') || ''
    ).toUpperCase() as ConfigurationPageSection;
    if (
      targetSection &&
      this.pageSections.includes(targetSection) &&
      this.canAccessPageSection(targetSection)
    ) {
      this.pageSection = targetSection;
      this.onPageSectionChange(targetSection);
      this.app.goTo(['/t/configurations'], { replaceUrl: true, queryParams: {} });
      return;
    }

    if (!this.canAccessPageSection(this.pageSection)) {
      const accessible = this.resolveDefaultSection();
      if (accessible) {
        this.pageSection = accessible;
        this.onPageSectionChange(accessible);
      }
    } else if (this.pageSection === 'OVERVIEW') {
      this.maybeLoadKsefStatusForOverview();
    } else if (this.pageSection === 'FINANCES') {
      this.initFinancesOpeningBalanceSection();
      if (this.canReadKsef()) {
        this.loadKsefStatus();
      }
    }
  }

  async ngOnInit(): Promise<void> {
    this.userSub = this.app.user$.subscribe(user => {
      if (!user || !this.isOnConfigurationsRoute()) return;
      if (!this.canAccessPageSection(this.pageSection)) {
        const accessible = this.resolveDefaultSection();
        if (accessible) {
          this.pageSection = accessible;
          this.onPageSectionChange(accessible);
        } else {
          this.app.goTo(['/t/home']);
        }
      }
    });
    this.queryParamsSub = this.route.queryParams.subscribe(params => {
      if (this.app.isImpersonating || !this.isOnConfigurationsRoute()) return;
      const targetSection = (params?.['section'] || '').toUpperCase() as ConfigurationPageSection;
      const targetSubtab = (params?.['subtab'] || '').toUpperCase();
      if (targetSubtab === 'DOCUMENTS' || targetSubtab === 'BANK' || targetSubtab === 'REQUESTS') {
        this.exportSubtab = targetSubtab;
      }
      if (
        targetSection &&
        this.pageSections.includes(targetSection) &&
        this.canAccessPageSection(targetSection)
      ) {
        this.pageSection = targetSection;
        this.onPageSectionChange(targetSection);
        this.app.goTo(['/t/configurations'], { replaceUrl: true, queryParams: {} });
      }
    });

    if (this.app?.configurations) {
      this.configurations = this.app.configurations;
      if (this.configurations.configurationPageSectionsOrder?.length) {
        this.pageSections = this.configurations.configurationPageSectionsOrder;
      }
      this.oauthRoleOptions = this.getActiveOAuthRoleOptions();
      this.syncBudgetPortalPatternsText();
      this.syncOverdueReminderDrafts();
    }

    if (this.app.isImpersonating) {
      this.handledImpersonationSessionId = this.app.impersonationSessionId;
      const firstAccessible = this.resolveDefaultSection();
      if (firstAccessible) {
        this.pageSection = firstAccessible;
        this.onPageSectionChange(firstAccessible);
      } else {
        this.app.goTo(['/t/home']);
        return;
      }
    } else {
      const paramSection = (
        this.route.snapshot.queryParamMap.get('section') || ''
      ).toUpperCase() as ConfigurationPageSection;
      const requestedSection =
        paramSection &&
        this.pageSections.includes(paramSection) &&
        this.canAccessPageSection(paramSection)
          ? paramSection
          : null;

      const firstAccessible = requestedSection || this.resolveDefaultSection();
      if (firstAccessible) {
        this.pageSection = firstAccessible;
        this.onPageSectionChange(firstAccessible);
      } else {
        this.app.goTo(['/t/home']);
        return;
      }

      if (paramSection) {
        this.app.goTo(['/t/configurations'], { replaceUrl: true, queryParams: {} });
      }
    }

    await this.loadData();
  }

  ngOnDestroy(): void {
    this.userSub?.unsubscribe();
    this.queryParamsSub?.unsubscribe();
    if (this.highlightAnchorTimer) {
      clearTimeout(this.highlightAnchorTimer);
    }
  }

  async loadData(): Promise<void> {
    try {
      const loaded = await this.configurationsService.get();
      if (this.ksefConfigLoaded && this.ksefStatusData?.ksefConfig) {
        if (!loaded.financesConfig) {
          loaded.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
        }
        loaded.financesConfig.ksefConfig = cleanKsefModuleConfiguration(this.ksefStatusData.ksefConfig);
      }
      this.configurations = loaded;
      if (this.pendingUpdateCount === 0) {
        this.updatedAtTransitions.clear();
      }
      this.ensureSectionPortalConfig();
      this.ensureBudgetPortalConfig();
      this.syncBudgetPortalPatternsText();
      this.syncOverdueReminderDrafts();
      this.app.configurations = this.configurations;
      this.oauthRoleOptions = this.getActiveOAuthRoleOptions();
      if (this.app.currentUser && !this.app.isImpersonating && (this.configurations as any)?._hasRoleDefinitions) {
        User.applyConfigurationPermissions(this.app.currentUser, this.configurations);
      }

      if (this.configurations.configurationPageSectionsOrder?.length) {
        this.pageSections = this.configurations.configurationPageSectionsOrder;
      }

      if (this.isOnConfigurationsRoute() && !this.canAccessPageSection(this.pageSection)) {
        const accessible = this.resolveDefaultSection();
        if (accessible) {
          this.pageSection = accessible;
        } else {
          this.app.goTo(['/t/home']);
        }
      }

      if (this.pageSection === 'OVERVIEW') {
        this.maybeLoadKsefStatusForOverview();
      } else if (this.pageSection === 'USERS' || this.pageSection === 'ROLES') {
        this.loadUsers();
      } else if (this.pageSection === 'FINANCES' && !this.ksefConfigLoaded && !this.ksefStatusLoading) {
        this.initFinancesOpeningBalanceSection();
        if (this.canReadKsef()) {
          this.loadKsefStatus();
        }
      }
    } catch (e) {
      console.error('Failed to load configurations', e);
    }
  }

  trackByRole(_index: number, role: string): string {
    return role;
  }

  trackBySection(_index: number, section: ConfigurationPageSection): string {
    return section;
  }

  get accessiblePageSections(): ConfigurationPageSection[] {
    return (this.pageSections || []).filter(s => this.canAccessPageSection(s));
  }

  get showOverviewTab(): boolean {
    return this.accessiblePageSections.length >= 2;
  }

  private resolveDefaultSection(): ConfigurationViewSection | null {
    const accessible = this.accessiblePageSections;
    if (accessible.length === 0) return null;
    return accessible.length >= 2 ? 'OVERVIEW' : accessible[0];
  }

  private maybeLoadKsefStatusForOverview(): void {
    if (
      this.canAccessPageSection('FINANCES') &&
      this.canReadKsef() &&
      !this.ksefConfigLoaded &&
      !this.ksefStatusLoading
    ) {
      this.loadKsefStatus();
    }
  }

  canAccessPageSection(section: ConfigurationViewSection): boolean {
    if (section === 'OVERVIEW') {
      return this.showOverviewTab;
    }
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator || user.isAuditor) return true;

    if (section === 'OPTIONS') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS);
    }
    if (section === 'USERS') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.USERS);
    }
    if (section === 'ROLES') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.ROLES);
    }
    if (section === 'GUESTS') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS);
    }
    if (section === 'TEMPLATES') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES);
    }
    if (section === 'EXPORTS') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS);
    }
    if (section === 'RESOURCES') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES);
    }
    if (section === 'REQUESTS') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS);
    }
    if (section === 'FINANCES') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
    }
    if (section === 'SECTION_PORTAL' || section === 'BUDGET_PORTAL') {
      return user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
    }
    if (section === 'LOGS') {
      return user.isAdministrator || user.isAuditor || user.hasPermission(AppPermission.CONFIGURATIONS.LOGS);
    }
    return false;
  }

  canEditLogsRetention(): boolean {
    const user = this.app.currentUser;
    return Boolean(user && user.isAdministrator && !this.app.isImpersonating);
  }

  async onLogsRetentionSaved(logsConfig: { auditRetentionDays: number; securityRetentionDays: number; systemRetentionDays: number }): Promise<void> {
    if (!this.configurations || !this.canEditLogsRetention()) return;
    this.configurations.logsConfig = { ...logsConfig };
    await this.updateConfigurations();
  }

  canModifyRequestsConfig(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.REQUESTS);
  }

  canModifyFinances(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
  }

  private hasFinancesWriteAccess(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAuditorOnly) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  canManageOpeningBalances(): boolean {
    return this.hasFinancesWriteAccess();
  }

  canRevertBudgetToDraft(): boolean {
    return this.hasFinancesWriteAccess();
  }

  canModifyKsef(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (this.hasFinancesWriteAccess()) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
  }

  canReadKsef(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      this.hasFinancesWriteAccess() ||
      user.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
      user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES)
    );
  }

  canToggleOpeningBalanceLock(): boolean {
    return this.hasFinancesWriteAccess();
  }

  async changeFinancesFirstYear(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations?.financesConfig) return;
    const currentVal = this.configurations.financesConfig.firstYear || new Date().getFullYear();
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_FIRST_YEAR'),
      subHeader: this.translate.instant('CONFIGURATIONS.FINANCES_FIRST_YEAR_I'),
      inputs: [
        {
          name: 'firstYear',
          type: 'number',
          min: 2000,
          max: 2100,
          value: currentVal,
          placeholder: this.translate.instant('CONFIGURATIONS.FINANCES_FIRST_YEAR_PLACEHOLDER')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const val = Number(data.firstYear);
            if (!val || isNaN(val) || val < 1900 || val > 2100) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.FORM_HAS_ERROR_TO_CHECK'),
                duration: 2500,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.financesConfig.firstYear = Math.floor(val);
            this.configurations.financesConfig.firstYear = Math.floor(val);
            await this.updateConfigurations(updated);
            this.financesStateService.refreshAvailableYears(updated.financesConfig.firstYear);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async changeBudgetOrganisationName(lang: 'en' | 'pl' = 'en'): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations?.financesConfig) return;
    const isPl = lang === 'pl';
    const headerKey = isPl
      ? 'CONFIGURATIONS.FINANCES_BUDGET_ORGANISATION_PL'
      : 'CONFIGURATIONS.FINANCES_BUDGET_ORGANISATION_EN';
    const placeholderKey = isPl
      ? 'CONFIGURATIONS.FINANCES_BUDGET_ORGANISATION_PL_PH'
      : 'CONFIGURATIONS.FINANCES_BUDGET_ORGANISATION_EN_PH';
    const hintKey = isPl
      ? 'CONFIGURATIONS.FINANCES_BUDGET_ORGANISATION_PL_HINT'
      : 'CONFIGURATIONS.FINANCES_BUDGET_ORGANISATION_EN_I';

    const currentVal =
      (this.configurations.financesConfig.budgetOrganisationName as any)?.[lang] ||
      (isPl ? 'ESN Polska' : 'ESN Poland');

    const alert = await this.alertCtrl.create({
      header: this.translate.instant(headerKey),
      subHeader: this.translate.instant(hintKey),
      inputs: [
        {
          name: 'budgetOrgName',
          type: 'text',
          value: currentVal,
          placeholder: this.translate.instant(placeholderKey)
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const updated = new Configurations(this.configurations);
            if (!updated.financesConfig) {
              updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
            }
            if (!updated.financesConfig.budgetOrganisationName) {
              updated.financesConfig.budgetOrganisationName = { en: 'ESN Poland', pl: 'ESN Polska' };
            }
            const val = data.budgetOrgName?.trim() || (isPl ? 'ESN Polska' : 'ESN Poland');
            updated.financesConfig.budgetOrganisationName[lang] = val;
            if (!this.configurations.financesConfig.budgetOrganisationName) {
              this.configurations.financesConfig.budgetOrganisationName = { en: 'ESN Poland', pl: 'ESN Polska' };
            }
            this.configurations.financesConfig.budgetOrganisationName[lang] = val;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async changeCashDeskPettyCashLimit(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations?.financesConfig) return;
    const rawCurrent = Number(this.configurations.financesConfig.cashDeskPettyCashLimitPln);
    const currentLimit = Number.isFinite(rawCurrent) && rawCurrent >= 0 ? rawCurrent : 1000;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_CASH_DESK_PETTY_LIMIT'),
      subHeader: this.translate.instant('CONFIGURATIONS.FINANCES_CASH_DESK_PETTY_LIMIT_I'),
      inputs: [
        {
          name: 'limitPln',
          type: 'number',
          min: 0,
          value: String(currentLimit),
          placeholder: '1000'
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const parsed = Number(data.limitPln);
            const val = Number.isFinite(parsed) && parsed >= 0 ? round2(parsed) : 1000;
            const updated = new Configurations(this.configurations);
            if (!updated.financesConfig) {
              updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
            }
            updated.financesConfig.cashDeskPettyCashLimitPln = val;
            this.configurations.financesConfig!.cashDeskPettyCashLimitPln = val;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async changeDefaultDocumentEntityName(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations?.financesConfig) return;
    const currentVal = this.configurations.financesConfig.defaultDocumentEntityName || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_DEFAULT_DOC_ENTITY_NAME'),
      subHeader: this.translate.instant('CONFIGURATIONS.FINANCES_DEFAULT_DOC_ENTITY_NAME_I'),
      inputs: [
        {
          name: 'entityName',
          type: 'text',
          value: currentVal,
          placeholder: this.translate.instant('COMMON.NOT_SET_LEAVE_BLANK')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const val = String(data.entityName || '').trim();
            const updated = new Configurations(this.configurations);
            if (!updated.financesConfig) {
              updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
            }
            updated.financesConfig.defaultDocumentEntityName = val;
            this.configurations.financesConfig!.defaultDocumentEntityName = val;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async changeDefaultDocumentEntityNip(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations?.financesConfig) return;
    const currentNip = this.configurations.financesConfig.defaultDocumentEntityNip || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_DEFAULT_DOC_ENTITY_NIP'),
      subHeader: this.translate.instant('CONFIGURATIONS.FINANCES_DEFAULT_DOC_ENTITY_NIP_I'),
      inputs: [
        {
          name: 'entityNip',
          type: 'text',
          value: currentNip,
          placeholder: '5252412345'
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const raw = String(data.entityNip || '').trim();
            const normalized = normalizeNip(raw);
            if (raw && !isValidPolishNip(raw)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.SECTIONS.INVALID_NIP'),
                duration: 2800,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            if (!updated.financesConfig) {
              updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
            }
            updated.financesConfig.defaultDocumentEntityNip = normalized;
            this.configurations.financesConfig!.defaultDocumentEntityNip = normalized;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }


  canModifyExports(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS);
  }

  canModifyResources(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.RESOURCES);
  }

  canModifyOptions(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS);
  }

  canModifyRoles(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.ROLES);
  }

  canModifyAdministrators(): boolean {
    return Boolean(this.app.currentUser?.isAdministrator);
  }

  canModifyUsers(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.USERS);
  }

  canModifyGuests(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.GUESTS);
  }

  canModifyTemplates(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.CONFIGURATIONS.TEMPLATES);
  }

  canUsePreview(): boolean {
    return Boolean(this.app.realUser?.isAdministrator);
  }

  onPageSectionChange(section: ConfigurationViewSection): Promise<void> {
    if (section === 'OVERVIEW') {
      this.maybeLoadKsefStatusForOverview();
      return Promise.resolve();
    }
    const tasks: Promise<any>[] = [];
    if (section === 'USERS' || section === 'ROLES') {
      tasks.push(Promise.resolve(this.loadUsers()));
    }
    if (section === 'FINANCES') {
      tasks.push(this.initFinancesOpeningBalanceSection());
      if (this.canReadKsef()) {
        tasks.push(this.loadKsefStatus());
      }
    }
    if (section === 'SECTION_PORTAL') {
      this.ensureSectionPortalConfig();
    }
    if (section === 'BUDGET_PORTAL') {
      this.oauthRoleOptions = this.getActiveOAuthRoleOptions();
      this.ensureBudgetPortalConfig();
      this.syncBudgetPortalPatternsText();
    }
    return Promise.all(tasks).then(() => {});
  }

  isGuestUser(u: User | any): boolean {
    if (!u) return false;
    return Boolean(
      u.isGuest ||
      (u.userId && String(u.userId).toLowerCase().startsWith('guest_')) ||
      (Array.isArray(u.roles) && u.roles.includes('GUEST'))
    );
  }

  isUnregisteredUser(u: User | string | any): boolean {
    if (!u) return false;
    if (typeof u === 'string') {
      const clean = u.replace(/^@+/, '').trim().toLowerCase();
      const found = (this.allDirectoryUsers || []).find(
        user => (user.userId || '').toLowerCase() === clean
      );
      if (!found) return true;
      return Boolean((found as any)?.isUnregistered || !found.lastLoginAt);
    }
    return Boolean((u as any)?.isUnregistered || !u.lastLoginAt);
  }

  getRoleUserSuggestions(query: string, existingIds: string[] = []): User[] {
    const q = (query || '').trim().toLowerCase().replace(/^@+/, '');
    if (!q) return [];
    const existingSet = new Set(
      (existingIds || []).map(id => (id || '').replace(/^@+/, '').trim().toLowerCase())
    );
    return (this.allDirectoryUsers || [])
      .filter(u => {
        const uid = (u.userId || '').toLowerCase();
        const unick = (u.nickname || '').toLowerCase();
        const upref = (u.preferredUsername || '').toLowerCase();
        if (uid && existingSet.has(uid)) return false;
        return (
          (uid && uid.includes(q)) ||
          (unick && unick.includes(q)) ||
          (upref && upref.includes(q)) ||
          (u.firstName || '').toLowerCase().includes(q) ||
          (u.lastName || '').toLowerCase().includes(q) ||
          (typeof u.getDisplayName === 'function' && u.getDisplayName().toLowerCase().includes(q))
        );
      })
      .slice(0, 5);
  }

  get adminSuggestions(): User[] {
    return this.getRoleUserSuggestions(this.adminSearchInput, this.configurations?.administratorsIds);
  }

  get managerSuggestions(): User[] {
    return this.getRoleUserSuggestions(this.managerSearchInput, this.configurations?.managersIds);
  }

  get auditorSuggestions(): User[] {
    return this.getRoleUserSuggestions(this.auditorSearchInput, this.configurations?.auditorsIds);
  }

  onAdminSearchBlur(): void {
    setTimeout(() => {
      this.showAdminSuggestions = false;
    }, 200);
  }

  onManagerSearchBlur(): void {
    setTimeout(() => {
      this.showManagerSuggestions = false;
    }, 200);
  }

  onAuditorSearchBlur(): void {
    setTimeout(() => {
      this.showAuditorSuggestions = false;
    }, 200);
  }

  get nonGuestUsers(): User[] {
    return (this.usersList || []).filter(u => !this.isGuestUser(u));
  }

  get unregisteredBlockedUsers(): User[] {
    const registeredIds = new Set((this.usersList || []).map(u => (u.userId || '').replace(/^@+/, '').trim().toLowerCase()));
    return (this.configurations?.blockedUserIds || [])
      .map(id => (id || '').replace(/^@+/, '').trim())
      .filter(id => id && !registeredIds.has(id.toLowerCase()))
      .map(id => {
        const u = new User({
          userId: id,
          roles: [],
          extendedRoles: [],
          customRoleIds: []
        } as any);
        (u as any).isUnregistered = true;
        return u;
      });
  }

  get allDirectoryUsers(): User[] {
    return [...this.nonGuestUsers, ...this.unregisteredBlockedUsers];
  }

  get filteredUsers(): User[] {
    const rawQuery = this.userSearchQuery.trim().toLowerCase();
    const cleanQuery = rawQuery.replace(/^@+/, '');

    return this.allDirectoryUsers
      .filter(user => {
        const isSuspended = this.isUserSuspended(user.userId);
        if (this.userFilterStatus === 'ACTIVE' && isSuspended) return false;
        if (this.userFilterStatus === 'SUSPENDED' && !isSuspended) return false;
        return true;
      })
      .filter(user => {
        if (!rawQuery) return true;
        const displayName = this.getUserDisplayName(user).toLowerCase();
        const matchesName = displayName.includes(rawQuery) ||
          displayName.includes(cleanQuery) ||
          (user.firstName || '').toLowerCase().includes(rawQuery) ||
          (user.firstName || '').toLowerCase().includes(cleanQuery) ||
          (user.lastName || '').toLowerCase().includes(rawQuery) ||
          (user.lastName || '').toLowerCase().includes(cleanQuery);
        const matchesId =
          (user.nickname || '').toLowerCase().includes(cleanQuery) ||
          `@${user.nickname || ''}`.toLowerCase().includes(rawQuery) ||
          (user.userId || '').toLowerCase().includes(cleanQuery);
        const matchesCountry = (user.country || '').toLowerCase().includes(cleanQuery);
        const matchesSection = (user.section || '').toLowerCase().includes(cleanQuery) ||
          (user.sectionCode || '').toLowerCase().includes(cleanQuery);
        const matchesEmail =
          (user.email || '').toLowerCase().includes(cleanQuery) ||
          (user.notificationEmail || '').toLowerCase().includes(cleanQuery);
        return matchesName || matchesId || matchesCountry || matchesSection || matchesEmail;
      });
  }

  get totalUsersCount(): number {
    return this.allDirectoryUsers.length;
  }

  get suspendedUsersCount(): number {
    return this.allDirectoryUsers.filter(u => this.isUserSuspended(u.userId)).length;
  }

  get activeUsersCount(): number {
    return Math.max(0, this.totalUsersCount - this.suspendedUsersCount);
  }

  getUserDisplayName(user: User): string {
    if (!user) return '';
    if (typeof user.getDisplayName === 'function') {
      const name = user.getDisplayName();
      if (name && name !== user.userId) return name;
    }
    const parts = [user.firstName, user.lastName].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
    if ((user as any).name) return (user as any).name;
    return user.nickname ? user.nickname : '';
  }

  getUserIdentifier(userOrId: User | string): string {
    const raw = typeof userOrId === 'string' ? userOrId.replace(/^@/, '').trim().toLowerCase() : '';
    const user = typeof userOrId === 'string'
      ? this.allDirectoryUsers.find(
          u => (u.userId || '').toLowerCase() === raw ||
               (u.nickname || '').toLowerCase() === raw ||
               (u.preferredUsername || '').toLowerCase() === raw
        )
      : userOrId;
    if (user) {
      const parts = [user.firstName, user.lastName].filter(Boolean);
      if (parts.length > 0) {
        return user.nickname ? `${parts.join(' ')} (${user.nickname})` : parts.join(' ');
      }
      if (typeof user.getDisplayName === 'function') {
        const name = user.getDisplayName();
        if (name && name !== user.userId) {
          return user.nickname && !name.includes(user.nickname) ? `${name} (${user.nickname})` : name;
        }
      }
      return user.nickname ? user.nickname : '';
    }
    const cleanId = String(userOrId || '').replace(/^@/, '').trim();
    return cleanId ? (cleanId.length > 20 ? cleanId.slice(0, 8) + '...' : cleanId) : '';
  }

  getUserNickname(userOrId: User | string): string | undefined {
    if (!userOrId) return undefined;
    if (typeof userOrId === 'object') {
      return userOrId.nickname || userOrId.preferredUsername || undefined;
    }
    const raw = typeof userOrId === 'string' ? userOrId.replace(/^@/, '').trim().toLowerCase() : '';
    const user = this.allDirectoryUsers.find(
      u => (u.userId || '').toLowerCase() === raw || (u.nickname || '').toLowerCase() === raw || (u.preferredUsername || '').toLowerCase() === raw
    );
    if (user?.nickname) return user.nickname;
    if (user?.preferredUsername) return user.preferredUsername;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
    return isUuid ? undefined : (raw || undefined);
  }

  openAccountsProfile(userOrId: User | string): void {
    if (typeof userOrId === 'object' && userOrId !== null) {
      this.app.openAccountsProfile(userOrId);
      return;
    }
    const raw = typeof userOrId === 'string' ? userOrId.replace(/^@/, '').trim().toLowerCase() : '';
    const user = this.allDirectoryUsers.find(
      u => (u.userId || '').toLowerCase() === raw || (u.nickname || '').toLowerCase() === raw || (u.preferredUsername || '').toLowerCase() === raw
    );
    this.app.openAccountsProfile(user || userOrId);
  }

  async openUserDetails(user: User): Promise<void> {
    if (!user) return;
    const isSuspended = this.isUserSuspended(user.userId);
    const isAdmin = user.isAdministrator || this.isAdministratorId(user.userId);
    const canModify = this.canModifyUsers();

    const modal = await this.modalCtrl.create({
      component: UserDetailsModalComponent,
      cssClass: 'userDetailsModal',
      componentProps: {
        user,
        isSuspended,
        canSuspend: canModify && !isAdmin,
        canRestore: canModify,
        roleSources: user.roleAssignmentSources || []
      }
    });

    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (data?.action === 'suspend' && data?.user) {
      await this.suspendUser(data.user);
    } else if (data?.action === 'restore' && data?.user?.userId) {
      await this.restoreUser(data.user.userId);
    }
  }

  private failedAvatarKeys = new Set<string>();

  private getAvatarErrorKey(user: User): string {
    return `${user.userId || user.nickname || user.preferredUsername || ''}|${user.avatarURL || ''}`;
  }

  hasAvatarError(user: User): boolean {
    return this.failedAvatarKeys.has(this.getAvatarErrorKey(user));
  }

  onAvatarError(user: User): void {
    this.failedAvatarKeys.add(this.getAvatarErrorKey(user));
  }

  getUserInitials(user: User): string {
    if (!user) return '?';
    const first = (user.firstName?.[0] || user.nickname?.[0] || user.preferredUsername?.[0] || (user as any).name?.[0] || '').toUpperCase();
    const last = (user.lastName?.[0] || '').toUpperCase();
    return `${first}${last}`.trim() || first || '?';
  }

  getUserRoles(user: User): Array<{ key: string; name: string; title?: string }> {
    return this.app.getUserRoles(user, false);
  }

  async loadUsers(force = false): Promise<void> {
    if (this.loadingUsers || (this.usersList.length > 0 && !force)) return;
    this.loadingUsers = true;
    try {
      const allUsers = await this.usersService.getAll({ roleAssignments: true });
      let list = (allUsers || []).filter(u => !this.isGuestUser(u));

      // Ensure any configured users (administrators, managers, auditors, suspended users, custom role users) appear
      const existingUserIds = new Set(
        list.map(u => (u.userId || '').toLowerCase()).filter(Boolean)
      );
      const knownConfigUserIds = Array.from(new Set([
        ...(this.configurations?.administratorsIds || []),
        ...(this.configurations?.managersIds || []),
        ...(this.configurations?.auditorsIds || []),
        ...(this.configurations?.blockedUserIds || []),
        ...(this.configurations?.customRoles || []).reduce((acc, r) => [...acc, ...(r.userIds || [])], [] as string[])
      ].map(id => String(id || '').toLowerCase().trim()).filter(Boolean)));

      for (const id of knownConfigUserIds) {
        if (!existingUserIds.has(id) && !id.startsWith('guest_')) {
          const syntheticUser = new User({
            userId: id,
            nickname: id,
            preferredUsername: id,
            firstName: '',
            lastName: '',
            email: '',
            section: '',
            sectionCode: '',
            country: '',
            roles: [],
            extendedRoles: [],
            lastLoginAt: ''
          });
          (syntheticUser as any).isUnregistered = true;
          if (this.configurations && ((this.configurations as any)?._hasRoleDefinitions || syntheticUser.isGuest)) {
            User.applyConfigurationPermissions(syntheticUser, this.configurations);
          }
          list.push(syntheticUser);
          existingUserIds.add(id);
        }
      }
      this.usersList = list;
    } catch (err) {
      console.error('Failed to load users list', err);
      this.usersList = [];
    } finally {
      this.loadingUsers = false;
    }
  }

  isUserSuspended(userIdOrUser: string | User): boolean {
    if (!userIdOrUser || !this.configurations?.blockedUserIds) return false;
    let userId: string;

    if (typeof userIdOrUser === 'string') {
      const clean = userIdOrUser.replace(/^@+/, '').trim().toLowerCase();
      const found = (this.allDirectoryUsers || []).find(
        u => (u.userId || '').toLowerCase() === clean ||
             (u.nickname || '').toLowerCase() === clean ||
             (u.preferredUsername || '').toLowerCase() === clean
      );
      userId = found ? found.userId.toLowerCase() : clean;
    } else {
      userId = (userIdOrUser.userId || '').toLowerCase();
    }

    if (!userId) return false;
    return this.configurations.blockedUserIds.some(id => {
      const clean = (id || '').replace(/^@+/, '').trim().toLowerCase();
      return clean === userId;
    });
  }

  isUserBlocked(userId: string): boolean {
    return this.isUserSuspended(userId);
  }

  getUserInheritedSources(user: User): User['roleAssignmentSources'] {
    return (user.roleAssignmentSources || []).filter(source => source.matchedExtendedRole !== 'manual');
  }

  getLastLoginLabel(lastLoginAt: string): string {
    if (!lastLoginAt) return this.translate.instant('CONFIGURATIONS.NEVER');
    const elapsed = Math.max(0, Date.now() - new Date(lastLoginAt).getTime());
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 1) return this.translate.instant('CONFIGURATIONS.JUST_NOW');
    if (minutes < 60) return this.translate.instant('CONFIGURATIONS.MINUTES_AGO', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours <= 24) return this.translate.instant('CONFIGURATIONS.HOURS_AGO', { count: hours });
    const d = new Date(lastLoginAt);
    return this.app.formatDate(d);
  }

  isAdministratorId(userId: string): boolean {
    if (!userId || !this.configurations) return false;
    const cleanId = userId.replace(/^@+/, '').trim().toLowerCase();
    if (!cleanId) return false;
    const adminIds = new Set(
      (this.configurations.administratorsIds || []).map(id => (id || '').replace(/^@+/, '').trim().toLowerCase())
    );
    if (adminIds.has(cleanId)) return true;

    const user = (this.allDirectoryUsers || []).find(
      u => (u.userId || '').replace(/^@+/, '').trim().toLowerCase() === cleanId
    );
    if (user) {
      if (adminIds.has((user.userId || '').toLowerCase())) {
        return true;
      }
      if ((this.configurations as any)?._hasRoleDefinitions) {
        User.applyConfigurationPermissions(user, this.configurations);
      }
      if (user.isAdministrator) return true;
    }
    return false;
  }

  async suspendUser(user: User): Promise<void> {
    if (!this.canModifyUsers()) return;
    if (user.isAdministrator || this.isAdministratorId(user.userId)) {
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('COMMON.WARNING'),
        message: this.translate.instant('CONFIGURATIONS.CANNOT_SUSPEND_ADMIN'),
        buttons: [this.translate.instant('COMMON.OK')]
      });
      await alert.present();
      return;
    }

    const identifier = this.getUserIdentifier(user);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.SUSPEND_USER_CONFIRM_TITLE'),
      message: this.translate.instant('CONFIGURATIONS.SUSPEND_USER_CONFIRM_MSG', {
        name: identifier,
        userId: user.nickname ? user.nickname : user.userId
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.SUSPEND_BUTTON'),
          role: 'destructive',
          handler: async () => {
            const current = (this.configurations.blockedUserIds || []).map(id => id.replace(/^@+/, '').trim().toLowerCase());
            const targetId = user.userId.replace(/^@+/, '').trim().toLowerCase();
            if (!current.includes(targetId)) {
              this.configurations.blockedUserIds = [...current, targetId];
              await this.updateConfigurations();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async blockUser(user: User): Promise<void> {
    return this.suspendUser(user);
  }

  async restoreUser(userId: string): Promise<void> {
    if (!this.canModifyUsers()) return;
    const targetId = userId.replace(/^@+/, '').trim().toLowerCase();
    const identifier = this.getUserIdentifier(targetId);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.RESTORE_USER_CONFIRM_TITLE'),
      message: this.translate.instant('CONFIGURATIONS.RESTORE_USER_CONFIRM_MSG', {
        name: identifier,
        userId: targetId
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.RESTORE_BUTTON'),
          handler: async () => {
            this.configurations.blockedUserIds = (this.configurations.blockedUserIds || [])
              .filter(id => id.replace(/^@+/, '').trim().toLowerCase() !== targetId);
            await this.updateConfigurations();
          }
        }
      ]
    });
    await alert.present();
  }

  async unblockUser(userId: string): Promise<void> {
    return this.restoreUser(userId);
  }

  async promptSuspendUser(): Promise<void> {
    if (!this.canModifyUsers()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.SUSPEND_USER'),
      message: this.translate.instant('CONFIGURATIONS.SUSPEND_USER_MANUALLY_MSG'),
      inputs: [
        {
          name: 'userId',
          type: 'text',
          placeholder: this.translate.instant('CONFIGURATIONS.USERNAME_PLACEHOLDER')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.SUSPEND_BUTTON'),
          role: 'destructive',
          handler: async (data: any) => {
            const rawId = (data.userId || '').trim().replace(/^@+/, '').toLowerCase();
            if (!rawId) return false;

            const targetId = this.resolveDirectoryHandleToUserId(rawId);

            if (this.isAdministratorId(targetId)) {
              const warning = await this.alertCtrl.create({
                header: this.translate.instant('COMMON.WARNING'),
                message: this.translate.instant('CONFIGURATIONS.CANNOT_SUSPEND_ADMIN'),
                buttons: [this.translate.instant('COMMON.OK')]
              });
              await warning.present();
              return false;
            }

            const current = (this.configurations.blockedUserIds || []).map(id => id.replace(/^@+/, '').trim().toLowerCase());
            if (!current.includes(targetId)) {
              this.configurations.blockedUserIds = [...current, targetId];
              await this.updateConfigurations();
            }
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async promptAddBlockedUser(): Promise<void> {
    return this.promptSuspendUser();
  }

  canReorderPageSections(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;

    return (
      DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER.every(section => this.canAccessPageSection(section)) &&
      this.pageSections.every(section => this.canAccessPageSection(section))
    );
  }

  private resolveChainedUpdatedAt(updatedAt?: string): string | undefined {
    let current = updatedAt;
    const seen = new Set<string>();
    while (current && this.updatedAtTransitions.has(current) && !seen.has(current)) {
      seen.add(current);
      current = this.updatedAtTransitions.get(current);
    }
    return current;
  }

  async updateConfigurations(
    newConfigurations: Configurations = this.configurations,
    options: { silent?: boolean; noLoading?: boolean } | boolean = false
  ): Promise<boolean> {
    const callEpoch = this.updateConflictEpoch;
    this.pendingUpdateCount++;

    const run = async (): Promise<boolean> => {
      if (callEpoch !== this.updateConflictEpoch) {
        return false;
      }
      return this.performUpdateConfigurations(newConfigurations, options);
    };

    const task = this.updateConfigurationsQueue.then(run, run);
    this.updateConfigurationsQueue = task;
    try {
      return await task;
    } finally {
      this.pendingUpdateCount = Math.max(0, this.pendingUpdateCount - 1);
    }
  }

  private async performUpdateConfigurations(
    newConfigurations: Configurations,
    options: { silent?: boolean; noLoading?: boolean } | boolean = false
  ): Promise<boolean> {
    const silent = typeof options === 'boolean' ? options : !!options?.silent;
    const noLoading = typeof options === 'object' ? !!options?.noLoading : false;

    const loadedKsef =
      this.ksefConfigLoaded && this.configurations?.financesConfig?.ksefConfig
        ? { ...this.configurations.financesConfig.ksefConfig }
        : undefined;

    if (!noLoading && !this.savingLoading) {
      this.savingLoading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
      await this.savingLoading.present();
    }
    const prevFinances = this.app.configurations?.financesConfig;
    const prevCalcMode = prevFinances?.budgetExecutionCalculationMode;
    const prevFirstYear = prevFinances?.firstYear;
    const prevClosedYearsJson = JSON.stringify(prevFinances?.closedYears || {});
    const prevSectionPortalJson = JSON.stringify(this.app.configurations?.sectionPortalConfig || {});
    const prevBudgetPortalJson = JSON.stringify(this.app.configurations?.budgetPortalConfig || {});

    const expectedUpdatedAt = this.resolveChainedUpdatedAt(newConfigurations?.updatedAt);
    const payloadToSend =
      newConfigurations && expectedUpdatedAt !== newConfigurations.updatedAt
        ? ({ ...newConfigurations, updatedAt: expectedUpdatedAt } as Configurations)
        : newConfigurations;

    try {
      const saved = await this.configurationsService.update(payloadToSend);
      if (expectedUpdatedAt && saved?.updatedAt && expectedUpdatedAt !== saved.updatedAt) {
        this.updatedAtTransitions.set(expectedUpdatedAt, saved.updatedAt);
      }

      if (this.pendingUpdateCount > 1) {
        if (this.configurations && saved?.updatedAt) {
          this.configurations.updatedAt = saved.updatedAt;
        }
        return true;
      }

      this.configurations = saved;
      if (loadedKsef) {
        if (!this.configurations.financesConfig) {
          this.configurations.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
        }
        this.configurations.financesConfig.ksefConfig = loadedKsef;
      }
      this.oauthRoleOptions = this.getActiveOAuthRoleOptions();
      this.syncBudgetPortalPatternsText();
      this.syncOverdueReminderDrafts();
      this.app.configurations = this.configurations;
      const nextFinances = this.configurations.financesConfig;
      const executionAffectingConfigChanged =
        prevCalcMode !== nextFinances?.budgetExecutionCalculationMode ||
        prevFirstYear !== nextFinances?.firstYear ||
        prevClosedYearsJson !== JSON.stringify(nextFinances?.closedYears || {});
      if (executionAffectingConfigChanged) {
        this.financesService.invalidateAllExecutionCaches();
      }
      const portalConfigChanged =
        executionAffectingConfigChanged ||
        prevSectionPortalJson !== JSON.stringify(this.configurations.sectionPortalConfig || {}) ||
        prevBudgetPortalJson !== JSON.stringify(this.configurations.budgetPortalConfig || {});
      if (portalConfigChanged) {
        this.assignedContextsService.invalidateCachesFromFinancesMutation();
        void this.assignedContextsService.ensureTabAccessLoaded(true).catch(() => {});
      }
      if (this.app.isLanguageForced() && this.app.currentLanguage !== this.app.getForcedLanguage()) {
        await this.app.setLanguage(this.app.getForcedLanguage()!);
      }
      if (this.app.currentUser && !this.app.isImpersonating && (this.configurations as any)?._hasRoleDefinitions) {
        User.applyConfigurationPermissions(this.app.currentUser, this.configurations);
      }
      this.app.updateTitle();
      this.financesStateService.refreshAvailableYears(this.configurations.financesConfig?.firstYear);
      this.financesStateService.refreshArchivedStatus();
      if (!silent) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('COMMON.OPERATION_COMPLETED'),
          duration: 3000,
          color: 'success'
        });
        await toast.present();
      }
      return true;
    } catch (err: any) {
      const isConflict =
        err?.status === 409 ||
        err?.statusCode === 409 ||
        err?.error?.message?.includes('CONFIGURATIONS_CONFLICT') ||
        err?.message?.includes('CONFIGURATIONS_CONFLICT') ||
        String(err).includes('CONFIGURATIONS_CONFLICT');

      if (isConflict) {
        this.updateConflictEpoch++;
        this.updatedAtTransitions.clear();
      }

      await this.loadData();

      if (isConflict) {
        const alert = await this.alertCtrl.create({
          header: this.translate.instant('COMMON.OPERATION_FAILED'),
          message: this.translate.instant('CONFIGURATIONS.CONFLICT_ALERT'),
          buttons: [{ text: this.translate.instant('COMMON.CONFIRM'), role: 'cancel' }]
        });
        await alert.present();
      } else {
        const rawMessage =
          err?.error?.message ||
          (typeof err?.error === 'string' ? err.error : null) ||
          err?.message ||
          '';

        let displayMessage = rawMessage || this.translate.instant('COMMON.OPERATION_FAILED');
        if (displayMessage.includes('oauthRoleOptions') || displayMessage.includes('Invalid fields')) {
          displayMessage = `${this.translate.instant('CONFIGURATIONS.INVALID_ROLE_PATTERN')}\n\n(${displayMessage})`;
        }

        const alert = await this.alertCtrl.create({
          header: this.translate.instant('COMMON.OPERATION_FAILED'),
          message: displayMessage,
          buttons: [{ text: this.translate.instant('COMMON.CONFIRM'), role: 'cancel' }]
        });
        await alert.present();
      }
      return false;
    } finally {
      if (this.savingLoading && this.pendingUpdateCount <= 1) {
        const loadingToDismiss = this.savingLoading;
        this.savingLoading = null;
        await loadingToDismiss.dismiss().catch(() => {});
      }
    }
  }

  async openTemplateEmailModal(templateType: EmailTemplateTypes | EmailTemplates): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: EmailTemplateComponent,
      componentProps: {
        templateType,
        readOnly: !this.canModifyTemplates()
      }
    });
    await modal.present();
  }

  async openThreadSubjectModal(): Promise<void> {
    if (!this.canModifyTemplates()) return;
    const modal = await this.modalCtrl.create({
      component: ThreadSubjectModalComponent,
      componentProps: {
        subject: this.configurations.threadRequestEmailsSubject
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.subject) {
      const updated = new Configurations(this.configurations);
      updated.threadRequestEmailsSubject = data.subject;
      await this.updateConfigurations(updated);
    }
  }

  getThreadSubjectDisplay(): string {
    const lang = this.app.currentLanguage || 'pl';
    return this.configurations?.getThreadRequestEmailsSubject?.(lang) ||
      (lang === 'en' ? 'Financial request {{requestId}}' : 'Wniosek finansowy {{requestId}}');
  }

  async askAndResetAllTemplates(): Promise<void> {
    if (!this.canModifyTemplates()) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.RESET_ALL_TEMPLATES'),
      message: this.translate.instant('CONFIGURATIONS.RESET_ALL_TEMPLATES_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.RESET_ALL'),
          role: 'destructive',
          handler: async () => {
            const loading = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.RESETTING')
            });
            await loading.present();
            try {
              await this.configurationsService.resetAllEmailTemplates();
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.OPERATION_COMPLETED'),
                color: 'success',
                duration: 3000
              });
              await toast.present();
            } catch (err) {
              console.error('Failed to reset all email templates', err);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.OPERATION_FAILED'),
                color: 'danger',
                duration: 3000
              });
              await toast.present();
            } finally {
              await loading.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  //
  // OPTIONS SUBTAB
  //

  isLanguageAvailable(lang: string): boolean {
    if (!this.configurations?.forcedLanguage || this.configurations.forcedLanguage === 'ALL') {
      return true;
    }
    return this.configurations.forcedLanguage === lang;
  }

  async onForcedLanguageChange(newLang: string): Promise<void> {
    if (!this.canModifyOptions()) return;
    if (this.configurations.forcedLanguage === newLang) return;
    const updated = new Configurations(this.configurations);
    updated.forcedLanguage = newLang;
    const success = await this.updateConfigurations(updated);
    if (success && newLang !== 'ALL') {
      await this.app.setLanguage(newLang);
    }
  }

  async onNumberFormatModeChange(newMode: NumberFormatMode): Promise<void> {
    if (!this.canModifyOptions()) return;
    if (this.configurations.numberFormatMode === newMode) return;
    const updated = new Configurations(this.configurations);
    updated.numberFormatMode = newMode;
    await this.updateConfigurations(updated);
    this.app.notifyNumberFormatChanged();
  }

  async onDateFormatChange(newFormat: DateFormatOption): Promise<void> {
    if (!this.canModifyOptions()) return;
    if (this.configurations.dateFormat === newFormat) return;
    const updated = new Configurations(this.configurations);
    updated.dateFormat = newFormat;
    await this.updateConfigurations(updated);
    this.app.notifyDateFormatChanged();
  }

  async changeMaxFileUploadSizeMB(): Promise<void> {
    if (!this.canModifyRequestsConfig()) return;
    const currentVal = this.app.getMaxFileUploadSizeMB();
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.MAX_FILE_UPLOAD_SIZE_MB'),
      subHeader: this.translate.instant('CONFIGURATIONS.MAX_FILE_UPLOAD_SIZE_MB_I', {
        default: this.defaultMaxFileUploadSizeMB
      }),
      inputs: [
        {
          name: 'maxFileUploadSizeMB',
          type: 'number',
          min: MAX_FILE_UPLOAD_SIZE_MB_MIN,
          max: MAX_FILE_UPLOAD_SIZE_MB_MAX,
          value: currentVal,
          placeholder: String(this.defaultMaxFileUploadSizeMB)
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const val = Number(data?.maxFileUploadSizeMB);
            if (!Number.isFinite(val) || val < MAX_FILE_UPLOAD_SIZE_MB_MIN || val > MAX_FILE_UPLOAD_SIZE_MB_MAX) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.FORM_HAS_ERROR_TO_CHECK'),
                duration: 2500,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.maxFileUploadSizeMB = Math.floor(val);
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async resetMaxFileUploadSizeMB(): Promise<void> {
    if (!this.canModifyRequestsConfig() || this.configurations.maxFileUploadSizeMB === undefined) return;
    const updated = new Configurations(this.configurations);
    updated.maxFileUploadSizeMB = undefined;
    await this.updateConfigurations(updated);
  }

  testDelegationSheetURL(): void {
    if (this.configurations?.delegationSettlementSheetURL) {
      window.open(this.configurations.delegationSettlementSheetURL, '_blank', 'noopener,noreferrer');
    }
  }

  async changeDelegationSheetURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.EDIT_DELEGATION_SHEET_URL'),
      inputs: [
        {
          name: 'url',
          type: 'url',
          placeholder: this.translate.instant('COMMON.HTTPS_PLACEHOLDER'),
          value: this.configurations.delegationSettlementSheetURL || ''
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data: { url?: string }) => {
            const trimmed = (data?.url || '').trim();
            if (trimmed && !/^https?:\/\//i.test(trimmed)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.ENTER_VALID_URL'),
                duration: 3000,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.delegationSettlementSheetURL = trimmed;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async uploadDelegationSheetFile(event: any): Promise<void> {
    if (!this.canModifyResources()) return;
    const file = event?.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.UPLOADING')
    });
    await loading.present();

    try {
      const { url } = await this.mediaService.uploadPublicDocument(file);
      const updated = new Configurations(this.configurations);
      updated.delegationSettlementSheetURL = url;
      await this.updateConfigurations(updated);
    } catch (err: any) {
      console.error(err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
      if (event?.target) event.target.value = '';
    }
  }

  async clearDelegationSheetURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.CLEAR_DELEGATION_SHEET_URL_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.delegationSettlementSheetURL = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  testDelegationInstructionsURL(): void {
    if (this.configurations?.delegationInstructionsURL) {
      window.open(this.configurations.delegationInstructionsURL, '_blank', 'noopener,noreferrer');
    }
  }

  get oauthRolesSpreadsheetUrl(): string {
    return (
      (this.configurations?.oauthRolesSpreadsheetURL || '').trim() ||
      DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL
    );
  }

  get isOAuthRolesSpreadsheetDefault(): boolean {
    const current = (this.configurations?.oauthRolesSpreadsheetURL || '').trim();
    return !current || current === DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL;
  }

  testOAuthRolesSpreadsheetURL(): void {
    const url = this.oauthRolesSpreadsheetUrl;
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  async changeOAuthRolesSpreadsheetURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.EDIT_OAUTH_ROLES_SPREADSHEET_URL'),
      inputs: [
        {
          name: 'url',
          type: 'url',
          placeholder: this.translate.instant('COMMON.HTTPS_PLACEHOLDER'),
          value: this.oauthRolesSpreadsheetUrl
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data: { url?: string }) => {
            const trimmed = (data?.url || '').trim();
            if (trimmed && !/^https?:\/\//i.test(trimmed)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.ENTER_VALID_URL'),
                duration: 3000,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.oauthRolesSpreadsheetURL = trimmed || DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async resetOAuthRolesSpreadsheetURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.RESET_TO_DEFAULTS'),
      message: this.translate.instant('CONFIGURATIONS.RESET_OAUTH_ROLES_SPREADSHEET_URL_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.oauthRolesSpreadsheetURL = DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL;
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async changeDelegationInstructionsURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.EDIT_DELEGATION_INSTRUCTIONS_URL'),
      inputs: [
        {
          name: 'url',
          type: 'url',
          placeholder: this.translate.instant('COMMON.HTTPS_PLACEHOLDER'),
          value: this.configurations.delegationInstructionsURL || ''
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data: { url?: string }) => {
            const trimmed = (data?.url || '').trim();
            if (trimmed && !/^https?:\/\//i.test(trimmed)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.ENTER_VALID_URL'),
                duration: 3000,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.delegationInstructionsURL = trimmed;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async uploadDelegationInstructionsFile(event: any): Promise<void> {
    if (!this.canModifyResources()) return;
    const file = event?.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.UPLOADING')
    });
    await loading.present();

    try {
      const { url } = await this.mediaService.uploadPublicDocument(file);
      const updated = new Configurations(this.configurations);
      updated.delegationInstructionsURL = url;
      await this.updateConfigurations(updated);
    } catch (err: any) {
      console.error(err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
      if (event?.target) event.target.value = '';
    }
  }

  async clearDelegationInstructionsURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.CLEAR_DELEGATION_INSTRUCTIONS_URL_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.delegationInstructionsURL = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async changeAppTitle(lang: 'en' | 'pl' = 'en'): Promise<void> {
    if (!this.canModifyOptions()) return;
    const isPl = lang === 'pl';
    const headerKey = isPl ? 'CONFIGURATIONS.APP_TITLE_PL' : 'CONFIGURATIONS.APP_TITLE_EN';
    const placeholderKey = isPl ? 'CONFIGURATIONS.APP_TITLE_PL_PLACEHOLDER' : 'CONFIGURATIONS.APP_TITLE_EN_PLACEHOLDER';
    const currentVal = (this.configurations.appTitle as any)?.[lang] || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant(headerKey),
      inputs: [
        {
          name: 'appTitle',
          type: 'text',
          value: currentVal,
          placeholder: this.translate.instant(placeholderKey)
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          handler: async data => {
            if (!data.appTitle?.trim()) return;
            const updated = new Configurations(this.configurations);
            if (!updated.appTitle || typeof updated.appTitle === 'string') {
              updated.appTitle = { en: '', pl: '' };
            }
            updated.appTitle[lang] = data.appTitle.trim();
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async changeAppOrganisation(lang: 'en' | 'pl' = 'en'): Promise<void> {
    if (!this.canModifyOptions()) return;
    const isPl = lang === 'pl';
    const headerKey = isPl ? 'CONFIGURATIONS.APP_ORGANISATION_PL' : 'CONFIGURATIONS.APP_ORGANISATION_EN';
    const placeholderKey = isPl ? 'CONFIGURATIONS.APP_ORGANISATION_PL_PLACEHOLDER' : 'CONFIGURATIONS.APP_ORGANISATION_EN_PLACEHOLDER';
    const currentVal = (this.configurations.appOrganisation as any)?.[lang] || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant(headerKey),
      inputs: [
        {
          name: 'appOrganisation',
          type: 'text',
          value: currentVal,
          placeholder: this.translate.instant(placeholderKey)
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          handler: async data => {
            const updated = new Configurations(this.configurations);
            if (!updated.appOrganisation || typeof updated.appOrganisation === 'string') {
              updated.appOrganisation = { en: '', pl: '' };
            }
            updated.appOrganisation[lang] = data.appOrganisation?.trim() || '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async changeSupportEmail(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.SUPPORT_EMAIL'),
      inputs: [
        {
          name: 'supportEmail',
          type: 'email',
          value: this.configurations.supportEmail,
          placeholder: this.translate.instant('CONFIGURATIONS.SUPPORT_EMAIL_PLACEHOLDER')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          handler: async data => {
            const updated = new Configurations(this.configurations);
            updated.supportEmail = data.supportEmail?.trim() || '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async clearSupportEmail(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.CLEAR_SUPPORT_EMAIL'),
      message: this.translate.instant('CONFIGURATIONS.CLEAR_SUPPORT_EMAIL_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.REMOVE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.supportEmail = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async toggleAppLock(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const targetState = !this.configurations.appLocked;
    const confirmMessage = targetState
      ? this.translate.instant('CONFIGURATIONS.APP_LOCK_CONFIRM')
      : this.translate.instant('CONFIGURATIONS.APP_UNLOCK_CONFIRM');

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.APP_LOCK'),
      message: confirmMessage,
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.appLocked = targetState;
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async changeAppLockMessage(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const modal = await this.modalCtrl.create({
      component: AppLockMessageModalComponent,
      componentProps: {
        message: this.configurations.appLockMessage
      }
    });

    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.message) {
      const updated = new Configurations(this.configurations);
      updated.appLockMessage = data.message;
      await this.updateConfigurations(updated);
    }
  }

  testTermsOfServiceURL(): void {
    if (this.configurations?.termsOfServiceURL) {
      window.open(this.configurations.termsOfServiceURL, '_blank', 'noopener,noreferrer');
    }
  }

  async changeTermsOfServiceURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.EDIT_TERMS_OF_SERVICE_URL'),
      inputs: [
        {
          name: 'url',
          type: 'url',
          placeholder: this.translate.instant('COMMON.URL_OR_UPLOAD_PDF_PLACEHOLDER'),
          value: this.configurations.termsOfServiceURL || ''
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data: { url?: string }) => {
            const trimmed = (data?.url || '').trim();
            if (trimmed && !/^https?:\/\//i.test(trimmed)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.ENTER_VALID_URL'),
                duration: 3000,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.termsOfServiceURL = trimmed;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async uploadTermsOfServiceFile(event: any): Promise<void> {
    if (!this.canModifyResources()) return;
    const file = event.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.UPLOADING')
    });
    await loading.present();

    try {
      const { url } = await this.mediaService.uploadPublicDocument(file);
      const updated = new Configurations(this.configurations);
      updated.termsOfServiceURL = url;
      await this.updateConfigurations(updated);
    } catch (err: any) {
      console.error(err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
      if (event.target) event.target.value = '';
    }
  }

  async clearTermsOfServiceURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.CLEAR_TERMS_OF_SERVICE_URL_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.termsOfServiceURL = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  testPrivacyPolicyURL(): void {
    if (this.configurations?.privacyPolicyURL) {
      window.open(this.configurations.privacyPolicyURL, '_blank', 'noopener,noreferrer');
    }
  }

  async changePrivacyPolicyURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.EDIT_PRIVACY_POLICY_URL'),
      inputs: [
        {
          name: 'url',
          type: 'url',
          placeholder: this.translate.instant('COMMON.URL_OR_UPLOAD_PDF_PLACEHOLDER'),
          value: this.configurations.privacyPolicyURL || ''
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data: { url?: string }) => {
            const trimmed = (data?.url || '').trim();
            if (trimmed && !/^https?:\/\//i.test(trimmed)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.ENTER_VALID_URL'),
                duration: 3000,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.privacyPolicyURL = trimmed;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async uploadPrivacyPolicyFile(event: any): Promise<void> {
    if (!this.canModifyResources()) return;
    const file = event.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.UPLOADING')
    });
    await loading.present();

    try {
      const { url } = await this.mediaService.uploadPublicDocument(file);
      const updated = new Configurations(this.configurations);
      updated.privacyPolicyURL = url;
      await this.updateConfigurations(updated);
    } catch (err: any) {
      console.error(err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
      if (event.target) event.target.value = '';
    }
  }

  async clearPrivacyPolicyURL(): Promise<void> {
    if (!this.canModifyResources()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.CLEAR_PRIVACY_POLICY_URL_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.CONFIRM'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.privacyPolicyURL = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async uploadAppLogo(event: any, darkMode = false): Promise<void> {
    if (!this.canModifyOptions()) return;
    const file = event.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.UPLOADING') });
    await loading.present();
    try {
      const imageURI = await this.mediaService.uploadImage(file);
      const updated = new Configurations(this.configurations);
      const url = this.app.getImageURLByURI(imageURI);
      if (darkMode) {
        updated.appLogoURLDarkMode = url;
      } else {
        updated.appLogoURL = url;
      }
      await this.updateConfigurations(updated);
    } finally {
      await loading.dismiss();
      event.target.value = '';
    }
  }

  private async rasterizeSvgToPng(svgFile: File, size = 256): Promise<File> {
    const text = await svgFile.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (svgEl) {
      if (!svgEl.getAttribute('width') || !svgEl.getAttribute('height')) {
        const viewBox = svgEl.getAttribute('viewBox');
        if (viewBox) {
          const parts = viewBox.trim().split(/[\s,]+/).filter(Boolean);
          if (parts.length === 4) {
            svgEl.setAttribute('width', parts[2]);
            svgEl.setAttribute('height', parts[3]);
          }
        } else {
          svgEl.setAttribute('width', String(size));
          svgEl.setAttribute('height', String(size));
        }
      }
    }
    const serializedSvg = new XMLSerializer().serializeToString(doc);
    const svgBlob = new Blob([serializedSvg], { type: 'image/svg+xml;charset=utf-8' });
    const blobUrl = URL.createObjectURL(svgBlob);

    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            URL.revokeObjectURL(blobUrl);
            reject(new Error('Canvas 2D context not available'));
            return;
          }
          ctx.clearRect(0, 0, size, size);
          ctx.drawImage(img, 0, 0, size, size);
          URL.revokeObjectURL(blobUrl);

          canvas.toBlob(blob => {
            if (blob) {
              const fileName = svgFile.name.replace(/\.[^/.]+$/, '') + '-email.png';
              const pngFile = new File([blob], fileName, { type: 'image/png' });
              resolve(pngFile);
            } else {
              reject(new Error('Failed to generate PNG blob from canvas'));
            }
          }, 'image/png');
        } catch (err) {
          URL.revokeObjectURL(blobUrl);
          reject(err);
        }
      };
      img.onerror = err => {
        URL.revokeObjectURL(blobUrl);
        reject(err);
      };
      img.src = blobUrl;
    });
  }

  async resetAppLogo(darkMode = false): Promise<void> {
    if (!this.canModifyOptions()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.RESET_APP_LOGO'),
      message: this.translate.instant('CONFIGURATIONS.RESET_APP_LOGO_I'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          handler: async () => {
            const updated = new Configurations(this.configurations);
            if (darkMode) {
              updated.appLogoURLDarkMode = '';
            } else {
              updated.appLogoURL = '';
            }
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  getAppLogoEmailSrc(): string {
    if (this.configurations?.appLogoURLEmail) {
      return this.configurations.appLogoURLEmail;
    }
    const light = this.configurations?.appLogoURL;
    if (light && !light.toLowerCase().endsWith('.svg')) {
      return light;
    }
    return 'assets/icons/icon.png';
  }

  async uploadAppLogoEmail(event: any): Promise<void> {
    if (!this.canModifyOptions()) return;
    const file = event.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.UPLOADING') });
    await loading.present();
    try {
      const isSvg = file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');
      let uploadFile = file;
      if (isSvg) {
        try {
          uploadFile = await this.rasterizeSvgToPng(file);
        } catch (err) {
          console.warn('Failed to rasterize SVG logo for email:', err);
        }
      }
      const imageURI = await this.mediaService.uploadImage(uploadFile);
      const updated = new Configurations(this.configurations);
      updated.appLogoURLEmail = this.app.getImageURLByURI(imageURI);
      await this.updateConfigurations(updated);
    } finally {
      await loading.dismiss();
      event.target.value = '';
    }
  }

  async resetAppLogoEmail(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.RESET_APP_LOGO_EMAIL'),
      message: this.translate.instant('CONFIGURATIONS.RESET_APP_LOGO_EMAIL_I'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.appLogoURLEmail = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async uploadOrganisationLogo(event: any): Promise<void> {
    if (!this.canModifyExports()) return;
    const file = event.target?.files?.[0];
    if (!file) return;

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.UPLOADING') });
    await loading.present();
    try {
      const imageURI = await this.mediaService.uploadImage(file);
      const updated = new Configurations(this.configurations);
      updated.organisationLogoURL = this.app.getImageURLByURI(imageURI);
      await this.updateConfigurations(updated);
    } finally {
      await loading.dismiss();
      event.target.value = '';
    }
  }

  async resetOrganisationLogo(): Promise<void> {
    if (!this.canModifyExports()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.RESET_ORGANISATION_LOGO'),
      message: this.translate.instant('CONFIGURATIONS.RESET_ORGANISATION_LOGO_I'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.organisationLogoURL = '';
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  get formattedExportNip(): string {
    const raw = this.configurations?.exportOrganisationNip;
    return raw ? formatNip(raw) : '';
  }

  get isExportDocumentsMissingBannerVisible(): boolean {
    const cfg = this.configurations;
    if (!cfg) return false;
    const checkPl = this.isLanguageAvailable('pl') && !cfg.getExportOrganisation('pl');
    const checkEn = this.isLanguageAvailable('en') && !cfg.getExportOrganisation('en');
    const checkNip = !cfg.exportOrganisationNip || !isValidPolishNip(cfg.exportOrganisationNip);
    return checkPl || checkEn || checkNip;
  }

  async changeExportOrganisationName(lang: 'en' | 'pl' = 'en'): Promise<void> {
    if (!this.canModifyExports() || !this.configurations) return;
    const isPl = lang === 'pl';
    const headerKey = isPl
      ? 'CONFIGURATIONS.EXPORTS_DOC_ORG_NAME_PL'
      : 'CONFIGURATIONS.EXPORTS_DOC_ORG_NAME_EN';
    const subHeaderKey = isPl
      ? 'CONFIGURATIONS.EXPORTS_DOC_ORG_NAME_PL_I'
      : 'CONFIGURATIONS.EXPORTS_DOC_ORG_NAME_EN_I';
    const currentVal = (this.configurations.exportOrganisationName as any)?.[lang] || '';

    const alert = await this.alertCtrl.create({
      header: this.translate.instant(headerKey),
      subHeader: this.translate.instant(subHeaderKey),
      inputs: [
        {
          name: 'exportOrgName',
          type: 'text',
          value: currentVal,
          placeholder: isPl ? 'np. Związek stowarzyszeń ESN Polska' : 'e.g. ESN Poland Federation'
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const val = String(data.exportOrgName || '').trim();
            const updated = new Configurations(this.configurations);
            if (!updated.exportOrganisationName || typeof updated.exportOrganisationName !== 'object') {
              updated.exportOrganisationName = { en: '', pl: '' };
            }
            updated.exportOrganisationName[lang] = val;
            if (!this.configurations.exportOrganisationName || typeof this.configurations.exportOrganisationName !== 'object') {
              this.configurations.exportOrganisationName = { en: '', pl: '' };
            }
            this.configurations.exportOrganisationName[lang] = val;
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async changeExportOrganisationNip(): Promise<void> {
    if (!this.canModifyExports() || !this.configurations) return;
    const currentNip = this.configurations.exportOrganisationNip || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.EXPORTS_DOC_ORG_NIP'),
      subHeader: this.translate.instant('CONFIGURATIONS.EXPORTS_DOC_ORG_NIP_I'),
      inputs: [
        {
          name: 'exportNip',
          type: 'text',
          value: currentNip ? formatNip(currentNip) : '',
          placeholder: '118-222-92-16'
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const raw = String(data.exportNip || '').trim();
            const normalized = normalizeNip(raw);
            if (raw && !isValidPolishNip(raw)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.SECTIONS.INVALID_NIP'),
                duration: 2800,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const updated = new Configurations(this.configurations);
            updated.exportOrganisationNip = raw ? normalized : '';
            this.configurations.exportOrganisationNip = updated.exportOrganisationNip;
            await this.updateConfigurations(updated);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async toggleExportPdfFooterMode(alwaysOrganisationName: boolean): Promise<void> {
    if (!this.canModifyExports() || !this.configurations) return;
    const nextMode = alwaysOrganisationName ? 'ORGANISATION_NAME' : 'PAGE_NUMBERS';
    if (this.configurations.exportPdfFooterMode === nextMode) return;
    const updated = new Configurations(this.configurations);
    updated.exportPdfFooterMode = nextMode;
    this.configurations.exportPdfFooterMode = nextMode;
    await this.updateConfigurations(updated);
  }

  async changeExportFooterOrganisationName(lang: 'en' | 'pl' = 'en'): Promise<void> {
    if (!this.canModifyExports() || !this.configurations) return;
    const isPl = lang === 'pl';
    const headerKey = isPl
      ? 'CONFIGURATIONS.EXPORTS_DOC_FOOTER_NAME_PL'
      : 'CONFIGURATIONS.EXPORTS_DOC_FOOTER_NAME_EN';
    const currentVal = (this.configurations.exportFooterOrganisationName as any)?.[lang] || '';

    const alert = await this.alertCtrl.create({
      header: this.translate.instant(headerKey),
      subHeader: this.translate.instant('CONFIGURATIONS.EXPORTS_DOC_FOOTER_NAME_I'),
      inputs: [
        {
          name: 'footerOrgName',
          type: 'text',
          value: currentVal,
          placeholder: this.translate.instant('COMMON.NOT_SET_LEAVE_BLANK')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const val = String(data.footerOrgName || '').trim();
            const updated = new Configurations(this.configurations);
            if (!updated.exportFooterOrganisationName || typeof updated.exportFooterOrganisationName !== 'object') {
              updated.exportFooterOrganisationName = { en: '', pl: '' };
            }
            updated.exportFooterOrganisationName[lang] = val;
            if (!this.configurations.exportFooterOrganisationName || typeof this.configurations.exportFooterOrganisationName !== 'object') {
              this.configurations.exportFooterOrganisationName = { en: '', pl: '' };
            }
            this.configurations.exportFooterOrganisationName[lang] = val;
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async reorderPageSections(event: any): Promise<void> {
    if (!this.canReorderPageSections()) {
      event.detail.complete(false);
      return;
    }
    const reordered = event.detail.complete(this.pageSections);
    const updated = new Configurations(this.configurations);
    updated.configurationPageSectionsOrder = reordered;
    this.pageSections = reordered;
    await this.updateConfigurations(updated, { silent: true, noLoading: true });
  }

  isPageSectionsDefaultOrder(): boolean {
    return (
      this.pageSections.length === DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER.length &&
      this.pageSections.every((section, idx) => section === DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER[idx])
    );
  }

  async resetPageSectionsOrder(): Promise<void> {
    if (!this.canReorderPageSections()) return;
    const updated = new Configurations(this.configurations);
    updated.configurationPageSectionsOrder = [...DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER];
    this.configurations.configurationPageSectionsOrder = [...DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER];
    this.pageSections = [...DEFAULT_CONFIGURATION_PAGE_SECTIONS_ORDER];
    await this.updateConfigurations(updated);
  }

  trackByFinancesSection(_index: number, section: FinancesPageSection): string {
    return section;
  }

  get financesSubtabs(): FinancesPageSection[] {
    return this.configurations?.financesPageSectionsOrder?.length
      ? this.configurations.financesPageSectionsOrder
      : [...DEFAULT_FINANCES_PAGE_SECTIONS_ORDER];
  }

  async reorderFinancesSubtabs(event: any): Promise<void> {
    if (!this.canModifyFinances()) {
      event.detail.complete(false);
      return;
    }
    const currentList = [...this.financesSubtabs];
    const reordered = event.detail.complete(currentList);
    const updated = new Configurations(this.configurations);
    updated.financesPageSectionsOrder = reordered;
    this.configurations.financesPageSectionsOrder = reordered;
    await this.updateConfigurations(updated, { silent: true, noLoading: true });
  }

  isFinancesSubtabsDefaultOrder(): boolean {
    const current = this.financesSubtabs;
    return (
      current.length === DEFAULT_FINANCES_PAGE_SECTIONS_ORDER.length &&
      current.every((tab, idx) => tab === DEFAULT_FINANCES_PAGE_SECTIONS_ORDER[idx])
    );
  }

  async resetFinancesSubtabsOrder(): Promise<void> {
    if (!this.canModifyFinances()) return;
    const updated = new Configurations(this.configurations);
    updated.financesPageSectionsOrder = [...DEFAULT_FINANCES_PAGE_SECTIONS_ORDER];
    this.configurations.financesPageSectionsOrder = [...DEFAULT_FINANCES_PAGE_SECTIONS_ORDER];
    await this.updateConfigurations(updated);
  }

  // ==========================================
  // FINANCES: BUDGET OPENING BALANCES LOCK
  // ==========================================

  get availableFinancesYears(): number[] {
    const firstYear = this.configurations?.financesConfig?.firstYear || 2020;
    const nextYear = new Date().getFullYear() + 1;
    const years: number[] = [];
    for (let y = nextYear; y >= firstYear; y--) {
      years.push(y);
    }
    return years;
  }

  initFinancesOpeningBalanceSection(): Promise<void> {
    if (!this.selectedOpeningBalanceYear) {
      this.selectedOpeningBalanceYear = this.financesStateService.activeYear || new Date().getFullYear();
    }
    return this.loadOpeningBalanceForYear(this.selectedOpeningBalanceYear);
  }

  async loadOpeningBalanceForYear(year: number): Promise<void> {
    if (!year) return;
    const seq = ++this.openingBalanceLoadSeq;
    this.isOpeningBalanceLoading = true;
    this.prevClosingDefaults = null;

    // Immediately reflect already-loaded year data if present in memory so fields never linger on stale year values
    if (this.openingBalanceBudgetMap[year] !== undefined) {
      await this.syncOpeningBalancesDraft(year, seq);
      if (seq !== this.openingBalanceLoadSeq) return;
    }

    try {
      const cfgEntry = this.getClosedYearEntry(year);
      const hasClosedFiles = Boolean(
        cfgEntry &&
          ((cfgEntry.financialStatementAttachments?.length || 0) > 0 ||
            (cfgEntry.resolutionAttachments?.length || 0) > 0 ||
            (cfgEntry.auditArchiveAttachments?.length || 0) > 0)
      );

      const [budget, closedAtts] = await Promise.all([
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null),
        hasClosedFiles
          ? this.financesService.getClosedYearAttachments(year).catch(() => null)
          : Promise.resolve(null)
      ]);
      if (seq !== this.openingBalanceLoadSeq) return;

      this.openingBalanceBudgetMap[year] = budget;
      if (closedAtts) {
        this.closedYearSignedUrlsMap[year] = {
          statement: closedAtts.financialStatementAttachments || [],
          resolution: closedAtts.resolutionAttachments || [],
          auditArchive: closedAtts.auditArchiveAttachments || []
        };
      } else if (!hasClosedFiles) {
        this.closedYearSignedUrlsMap[year] = { statement: [], resolution: [], auditArchive: [] };
      }
      await this.syncOpeningBalancesDraft(year, seq);
    } finally {
      if (seq === this.openingBalanceLoadSeq) {
        this.isOpeningBalanceLoading = false;
      }
    }
  }

  private async syncOpeningBalancesDraft(year: number, expectedSeq?: number): Promise<void> {
    const budget = this.openingBalanceBudgetMap[year];
    const ob = budget?.openingBalances || {};
    let rate = Number(ob.eurExchangeRate) || 0;
    let date = ob.eurExchangeDate || '';
    if (!rate) {
      const targetIso = `${year}-01-01`;
      const cached = this.nbpOpeningRateCache[targetIso];
      if (cached) {
        rate = cached.rate;
        date = cached.date;
      } else {
        const nbp = await fetchNbpRateBeforeDate('EUR', targetIso).catch(() => null);
        if (nbp) {
          this.nbpOpeningRateCache[targetIso] = nbp;
          rate = nbp.rate;
          date = nbp.date;
        }
      }
    }
    if (expectedSeq !== undefined && expectedSeq !== this.openingBalanceLoadSeq) {
      return;
    }
    this.openingBalancesDraft = {
      bankPln: round2(Number(ob.bankPlnStartingBalance ?? ob.bankPln) || 0),
      bankEur: round2(Number(ob.bankEurStartingBalance ?? ob.bankEur) || 0),
      eurExchangeRate: rate,
      eurExchangeDate: date,
      termDepositsPln: round2(Number(ob.termDepositsStartingBalance ?? ob.termDepositsPln) || 0),
      sectionReservesPln: round2(Number(ob.sectionReservesStartingBalance) || 0),
      cashDeskPln: round2(Number(ob.cashDeskPln) || 0),
      unspentSurplusPln: round2(Number(ob.unspentOperatingSurplusCarryover) || 0)
    };
  }

  get isOpeningBalancesDraftEditable(): boolean {
    return (
      this.canManageOpeningBalances() &&
      !this.isOpeningBalanceLockedForYear(this.selectedOpeningBalanceYear) &&
      !this.isYearClosedInConfig(this.selectedOpeningBalanceYear)
    );
  }

  get draftBankEurInPln(): number {
    const bEur = Number(this.openingBalancesDraft.bankEur) || 0;
    const rate = Number(this.openingBalancesDraft.eurExchangeRate) || 0;
    return rate > 0 ? round2(bEur * rate) : 0;
  }

  get draftTotalOpeningBalance(): number {
    return round2(
      (Number(this.openingBalancesDraft.bankPln) || 0) +
      this.draftBankEurInPln +
      (Number(this.openingBalancesDraft.termDepositsPln) || 0) +
      (Number(this.openingBalancesDraft.cashDeskPln) || 0)
    );
  }

  get draftSurplusFormulaPln(): number {
    return round2(
      (Number(this.openingBalancesDraft.bankPln) || 0) +
      this.draftBankEurInPln +
      (Number(this.openingBalancesDraft.termDepositsPln) || 0) +
      (Number(this.openingBalancesDraft.cashDeskPln) || 0) -
      (Number(this.openingBalancesDraft.sectionReservesPln) || 0)
    );
  }

  canLoadClosingFromPrevYear(year: number): boolean {
    const firstYear = this.configurations?.financesConfig?.firstYear || 2020;
    return this.isOpeningBalancesDraftEditable && year > firstYear;
  }

  isDraftFieldDiffFromPrevClosing(field: 'bankPln' | 'bankEur' | 'deposits' | 'cashDesk' | 'sections' | 'surplus'): boolean {
    if (!this.prevClosingDefaults) return false;
    if (field === 'bankPln') {
      return Math.abs((Number(this.openingBalancesDraft.bankPln) || 0) - this.prevClosingDefaults.bankPlnStartingBalance) >= 0.01;
    }
    if (field === 'bankEur') {
      return (
        Math.abs((Number(this.openingBalancesDraft.bankEur) || 0) - this.prevClosingDefaults.bankEurStartingBalance) >= 0.01 ||
        Math.abs((Number(this.openingBalancesDraft.eurExchangeRate) || 0) - this.prevClosingDefaults.eurExchangeRate) >= 0.0001
      );
    }
    if (field === 'deposits') {
      return Math.abs((Number(this.openingBalancesDraft.termDepositsPln) || 0) - this.prevClosingDefaults.termDepositsStartingBalance) >= 0.01;
    }
    if (field === 'cashDesk') {
      return Math.abs((Number(this.openingBalancesDraft.cashDeskPln) || 0) - this.prevClosingDefaults.cashDeskStartingBalance) >= 0.01;
    }
    if (field === 'sections') {
      return Math.abs((Number(this.openingBalancesDraft.sectionReservesPln) || 0) - this.prevClosingDefaults.sectionReservesStartingBalance) >= 0.01;
    }
    return Math.abs((Number(this.openingBalancesDraft.unspentSurplusPln) || 0) - this.prevClosingDefaults.unspentOperatingSurplusCarryover) >= 0.01;
  }

  resetOpeningBalanceField(field: 'bankPln' | 'bankEur' | 'deposits' | 'cashDesk' | 'sections' | 'surplus'): void {
    if (!this.prevClosingDefaults || !this.isOpeningBalancesDraftEditable) return;
    if (field === 'bankPln') {
      this.openingBalancesDraft.bankPln = this.prevClosingDefaults.bankPlnStartingBalance;
    } else if (field === 'bankEur') {
      this.openingBalancesDraft.bankEur = this.prevClosingDefaults.bankEurStartingBalance;
      this.openingBalancesDraft.eurExchangeRate = this.prevClosingDefaults.eurExchangeRate;
      this.openingBalancesDraft.eurExchangeDate = this.prevClosingDefaults.eurExchangeDate;
    } else if (field === 'deposits') {
      this.openingBalancesDraft.termDepositsPln = this.prevClosingDefaults.termDepositsStartingBalance;
    } else if (field === 'cashDesk') {
      this.openingBalancesDraft.cashDeskPln = this.prevClosingDefaults.cashDeskStartingBalance;
    } else if (field === 'sections') {
      this.openingBalancesDraft.sectionReservesPln = this.prevClosingDefaults.sectionReservesStartingBalance;
    } else {
      this.openingBalancesDraft.unspentSurplusPln = this.draftSurplusFormulaPln;
    }
  }

  async refreshDraftNbpRate(year: number): Promise<void> {
    if (!this.isOpeningBalancesDraftEditable) return;
    this.isLoadingClosingDefaults = true;
    try {
      const targetIso = `${year}-01-01`;
      const nbp = await fetchNbpRateBeforeDate('EUR', targetIso).catch(() => null);
      if (nbp) {
        this.nbpOpeningRateCache[targetIso] = nbp;
        this.openingBalancesDraft.eurExchangeRate = nbp.rate;
        this.openingBalancesDraft.eurExchangeDate = nbp.date;
      }
    } finally {
      this.isLoadingClosingDefaults = false;
    }
  }

  async loadClosingBalancesFromPrevYear(year: number): Promise<void> {
    if (!this.canLoadClosingFromPrevYear(year) || this.isLoadingClosingDefaults) return;
    this.isLoadingClosingDefaults = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('CONFIGURATIONS.FINANCES_OB_LOADING_PREV_CLOSING', { prevYear: year - 1 })
    });
    await loading.present();
    try {
      const isGrossMode =
        this.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
      const defaults = await computeClosingBalancesFromPrevYear({
        financesService: this.financesService,
        targetYear: year,
        isGrossMode
      });
      this.prevClosingDefaults = defaults;
      this.openingBalancesDraft.bankPln = defaults.bankPlnStartingBalance;
      this.openingBalancesDraft.bankEur = defaults.bankEurStartingBalance;
      this.openingBalancesDraft.eurExchangeRate = defaults.eurExchangeRate;
      this.openingBalancesDraft.eurExchangeDate = defaults.eurExchangeDate;
      this.openingBalancesDraft.termDepositsPln = defaults.termDepositsStartingBalance;
      this.openingBalancesDraft.cashDeskPln = defaults.cashDeskStartingBalance;
      this.openingBalancesDraft.sectionReservesPln = defaults.sectionReservesStartingBalance;
      this.openingBalancesDraft.unspentSurplusPln = defaults.unspentOperatingSurplusCarryover;

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_OB_LOADED_PREV_SUCCESS', { prevYear: year - 1 }),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.LOAD_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isLoadingClosingDefaults = false;
      await loading.dismiss();
    }
  }

  async saveOpeningBalancesFromConfig(year: number, lockAfterSave: boolean = false): Promise<void> {
    if (!this.isOpeningBalancesDraftEditable || this.isSavingOpeningBalances) return;
    this.isSavingOpeningBalances = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();
    try {
      let targetBudget = this.openingBalanceBudgetMap[year];
      if (!targetBudget) {
        targetBudget = await this.financesService.getBudget(year, { skipExecution: true, forceRefresh: true }).catch(() => null);
      }
      if (!targetBudget) {
        const orgPl = this.app.getBudgetOrganisation('pl');
        const orgEn = this.app.getBudgetOrganisation('en');
        targetBudget = new AnnualBudget({
          year,
          title: {
            pl: `Budżet ${orgPl} ${year}`,
            en: `${orgEn} Budget ${year}`
          },
          status: 'DRAFT',
          categories: [],
          amendments: []
        });
      }

      const bPln = round2(Number(this.openingBalancesDraft.bankPln) || 0);
      const bEur = round2(Number(this.openingBalancesDraft.bankEur) || 0);
      const rate = Number(this.openingBalancesDraft.eurExchangeRate) || 0;
      const date = (this.openingBalancesDraft.eurExchangeDate || '').trim();
      const bEurInPln = this.draftBankEurInPln;
      const dep = round2(Number(this.openingBalancesDraft.termDepositsPln) || 0);
      const sec = round2(Number(this.openingBalancesDraft.sectionReservesPln) || 0);
      const cash = round2(Number(this.openingBalancesDraft.cashDeskPln) || 0);
      const surplus = round2(Number(this.openingBalancesDraft.unspentSurplusPln) || 0);
      const total = round2(bPln + bEurInPln + dep + cash);

      targetBudget.openingBalances = {
        ...(targetBudget.openingBalances || {}),
        bankPln: bPln,
        bankPlnStartingBalance: bPln,
        bankEur: bEur,
        bankEurStartingBalance: bEur,
        bankEurInPln: bEurInPln,
        eurExchangeRate: rate,
        eurExchangeDate: date,
        termDepositsPln: dep,
        termDepositsStartingBalance: dep,
        sectionReservesStartingBalance: sec,
        cashDeskPln: cash,
        unspentOperatingSurplusCarryover: surplus,
        notes: '',
        totalOpeningBalance: total,
        isLocked: lockAfterSave,
        lockedAt: lockAfterSave ? new Date().toISOString() : '',
        lockedBy: lockAfterSave ? (this.app.currentUser?.userId || '') : ''
      };
      targetBudget.recalculateTotals();

      const saved = await this.financesService.saveBudget(targetBudget, undefined, { openingBalancesOnly: true });
      this.openingBalanceBudgetMap[year] = saved;
      await this.syncOpeningBalancesDraft(year);

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_OB_SAVE_SUCCESS', { year }),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('FINANCES.BUDGET.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isSavingOpeningBalances = false;
      await loading.dismiss();
    }
  }

  getClosedYearEntry(year: number): ClosedYearRecord | undefined {
    return this.configurations?.financesConfig?.closedYears?.[String(year)];
  }

  isYearClosedInConfig(year: number): boolean {
    return Boolean(this.getClosedYearEntry(year)?.isClosed);
  }

  getClosedYearSlotFiles(
    year: number,
    slot: 'statement' | 'resolution' | 'auditArchive'
  ): ClosedYearAttachment[] {
    const signed = this.closedYearSignedUrlsMap[year]?.[slot];
    const entry = this.getClosedYearEntry(year);
    const raw =
      slot === 'statement'
        ? entry?.financialStatementAttachments || []
        : slot === 'resolution'
        ? entry?.resolutionAttachments || []
        : entry?.auditArchiveAttachments || [];
    if (!signed?.length) return raw;
    return raw.map((att, i) => ({
      ...att,
      url: signed[i]?.url || att.url
    }));
  }

  canGenerateAuditArchive(year: number): boolean {
    if (!this.canModifyFinances()) return false;
    return !this.isYearClosedInConfig(year) || this.getClosedYearSlotFiles(year, 'auditArchive').length === 0;
  }

  canRemoveClosedYearSlotFile(year: number, slot: 'statement' | 'resolution' | 'auditArchive'): boolean {
    if (!this.canModifyFinances()) return false;
    if (slot === 'auditArchive' && this.isYearClosedInConfig(year)) return false;
    return true;
  }

  async generateClosedYearAuditArchive(year: number): Promise<void> {
    if (!this.canGenerateAuditArchive(year) || this.uploadingClosedYearSlot) return;

    this.uploadingClosedYearSlot = `${year}:auditArchive`;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('CONFIGURATIONS.FINANCES_AUDIT_ARCHIVE_GENERATING', { year })
    });
    await loading.present();

    try {
      const todayIso = new Date().toISOString().split('T')[0];
      const currentYear = new Date().getFullYear();
      const asOfDate = year < currentYear ? `${year}-12-31` : todayIso;
      const lang: 'pl' | 'en' = this.app.currentLanguage === 'en' ? 'en' : 'pl';
      const financesConfig = this.app.configurations?.financesConfig;
      const calcMode = financesConfig?.budgetExecutionCalculationMode || 'NET';
      const numFormat = financesConfig?.numberDisplayFormat || 'STANDARD';
      const budgetOrgName = financesConfig?.budgetOrganisationName;

      const xlsxRes = await loadAndGenerateFullCashflowXlsx({
        financesService: this.financesService,
        stateService: this.financesStateService,
        year,
        asOfDate,
        lang,
        selectedSheets: [...ALL_CASHFLOW_SHEET_IDS],
        calculationMode: calcMode,
        numberDisplayFormat: numFormat,
        dateFormat: this.app.dateFormat,
        budgetOrgName
      });

      const zipRes = await buildDocumentsZipArchive({
        financesService: this.financesService,
        stateService: this.financesStateService,
        mediaService: this.mediaService,
        year,
        dateFrom: `${year}-01-01`,
        dateTo: `${year}-12-31`,
        categories: ALL_DOCUMENTS_ZIP_CATEGORIES,
        includeKsefXml: true,
        includeIndexCsv: true,
        lang,
        folderStructure: 'BY_MONTH',
        csvSettings: this.app.configurations?.csvExportSettings,
        numberFormatMode: numFormat,
        numberLocale: lang,
        logoUrl: this.app.getOrganisationLogo()
      });

      loading.message = this.translate.instant('COMMON.UPLOADING');

      const xlsxFile = new File([xlsxRes.buffer], xlsxRes.filename, {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
      const zipFile = new File([zipRes.blob], zipRes.result.filename, {
        type: 'application/zip'
      });

      const uploaded: ClosedYearAttachment[] = [];
      for (const file of [xlsxFile, zipFile]) {
        const res = await this.mediaService.uploadDocument(file);
        uploaded.push({
          fileId: res.id,
          fileName: file.name,
          name: file.name,
          fileSize: file.size,
          contentType: file.type || 'application/octet-stream',
          s3Key: res.s3Key,
          url: res.url,
          uploadedAt: new Date().toISOString()
        });
      }

      const updated = new Configurations(this.configurations);
      if (!updated.financesConfig) updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
      if (!updated.financesConfig.closedYears) updated.financesConfig.closedYears = {};
      const key = String(year);
      const existing: ClosedYearRecord = updated.financesConfig.closedYears[key]
        ? { ...updated.financesConfig.closedYears[key] }
        : {
            year,
            isClosed: false,
            financialStatementAttachments: [],
            resolutionAttachments: [],
            auditArchiveAttachments: []
          };
      existing.auditArchiveAttachments = uploaded;
      updated.financesConfig.closedYears[key] = existing;

      const ok = await this.updateConfigurations(updated, { noLoading: true });
      if (ok) {
        await this.loadOpeningBalanceForYear(year);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('CONFIGURATIONS.FINANCES_AUDIT_ARCHIVE_SUCCESS', { year }),
          duration: 3500,
          color: 'success'
        });
        await toast.present();
      }
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('CONFIGURATIONS.FINANCES_AUDIT_ARCHIVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.uploadingClosedYearSlot = null;
      await loading.dismiss();
    }
  }

  async onUploadClosedYearFiles(
    year: number,
    slot: 'statement' | 'resolution',
    event: Event
  ): Promise<void> {
    if (!this.canModifyFinances()) return;
    const input = event.target as HTMLInputElement;
    const files = input?.files ? Array.from(input.files) : [];
    if (files.length === 0) return;

    this.uploadingClosedYearSlot = `${year}:${slot}`;
    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.UPLOADING') });
    await loading.present();
    try {
      const uploaded: ClosedYearAttachment[] = [];
      for (const file of files) {
        const res = await this.mediaService.uploadDocument(file);
        uploaded.push({
          fileId: res.id,
          fileName: file.name,
          name: file.name,
          fileSize: file.size,
          contentType: file.type || 'application/octet-stream',
          s3Key: res.s3Key,
          url: res.url,
          uploadedAt: new Date().toISOString()
        });
      }

      const updated = new Configurations(this.configurations);
      if (!updated.financesConfig) updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
      if (!updated.financesConfig.closedYears) updated.financesConfig.closedYears = {};
      const key = String(year);
      const existing: ClosedYearRecord = updated.financesConfig.closedYears[key]
        ? { ...updated.financesConfig.closedYears[key] }
        : { year, isClosed: false, financialStatementAttachments: [], resolutionAttachments: [] };

      if (slot === 'statement') {
        existing.financialStatementAttachments = [
          ...(existing.financialStatementAttachments || []),
          ...uploaded
        ];
      } else {
        existing.resolutionAttachments = [
          ...(existing.resolutionAttachments || []),
          ...uploaded
        ];
      }
      updated.financesConfig.closedYears[key] = existing;
      const ok = await this.updateConfigurations(updated, { noLoading: true });
      if (ok) {
        await this.loadOpeningBalanceForYear(year);
      }
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('CONFIGURATIONS.FINANCES_YEAR_CLOSURE_UPLOAD_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.uploadingClosedYearSlot = null;
      if (input) input.value = '';
      await loading.dismiss();
    }
  }

  async removeClosedYearFile(
    year: number,
    slot: 'statement' | 'resolution' | 'auditArchive',
    index: number
  ): Promise<void> {
    if (!this.canRemoveClosedYearSlotFile(year, slot)) return;
    const entry = this.getClosedYearEntry(year);
    if (!entry) return;

    const currentList =
      slot === 'statement'
        ? entry.financialStatementAttachments || []
        : slot === 'resolution'
        ? entry.resolutionAttachments || []
        : entry.auditArchiveAttachments || [];
    if (entry.isClosed && (slot === 'statement' || slot === 'resolution') && currentList.length <= 1) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_YEAR_CLOSURE_FILES_REQUIRED', { year }),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const updated = new Configurations(this.configurations);
    if (!updated.financesConfig) updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
    if (!updated.financesConfig.closedYears) updated.financesConfig.closedYears = {};
    const key = String(year);
    const nextEntry: ClosedYearRecord = { ...(updated.financesConfig.closedYears[key] || { year, isClosed: false }) };
    if (slot === 'statement') {
      nextEntry.financialStatementAttachments = (nextEntry.financialStatementAttachments || []).filter((_, i) => i !== index);
    } else if (slot === 'resolution') {
      nextEntry.resolutionAttachments = (nextEntry.resolutionAttachments || []).filter((_, i) => i !== index);
    } else {
      nextEntry.auditArchiveAttachments = (nextEntry.auditArchiveAttachments || []).filter((_, i) => i !== index);
    }
    updated.financesConfig.closedYears[key] = nextEntry;
    const ok = await this.updateConfigurations(updated);
    if (ok) {
      await this.loadOpeningBalanceForYear(year);
    }
  }

  async onYearClosedToggleChange(year: number, event: any, toggle?: any): Promise<void> {
    const close = Boolean(event?.detail?.checked);
    const currentClosed = this.isYearClosedInConfig(year);
    if (close === currentClosed) return;
    await this.setYearClosedStatus(year, close, toggle);
  }

  async setYearClosedStatus(year: number, close: boolean, toggle?: any): Promise<void> {
    const currentClosed = this.isYearClosedInConfig(year);
    const revertToggle = () => {
      if (toggle) {
        toggle.checked = currentClosed;
      }
    };

    if (!this.canModifyFinances()) {
      revertToggle();
      return;
    }

    const entry = this.getClosedYearEntry(year);
    const stmtCount = (entry?.financialStatementAttachments || []).length;
    const resCount = (entry?.resolutionAttachments || []).length;
    if (close && (stmtCount === 0 || resCount === 0)) {
      revertToggle();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_YEAR_CLOSURE_FILES_REQUIRED', { year }),
        duration: 4000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const applyChange = async () => {
      const updated = new Configurations(this.configurations);
      if (!updated.financesConfig) updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
      if (!updated.financesConfig.closedYears) updated.financesConfig.closedYears = {};
      const key = String(year);
      const nextEntry: ClosedYearRecord = updated.financesConfig.closedYears[key]
        ? { ...updated.financesConfig.closedYears[key] }
        : { year, isClosed: false, financialStatementAttachments: [], resolutionAttachments: [] };
      nextEntry.isClosed = close;
      if (close) {
        nextEntry.closedAt = new Date().toISOString();
        nextEntry.closedBy = this.app.currentUser?.userId || '';
      }
      updated.financesConfig.closedYears[key] = nextEntry;
      const ok = await this.updateConfigurations(updated);
      if (!ok) {
        revertToggle();
        return;
      }
      if (close) {
        this.financesService.invalidateDocumentsCache(year);
        this.financesService.invalidateTransactionsCache(year);
      }
      this.financesStateService.refreshArchivedStatus();
    };

    if (!close) {
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('CONFIGURATIONS.FINANCES_REOPEN_YEAR_CONFIRM_TITLE', { year }),
        message: this.translate.instant('CONFIGURATIONS.FINANCES_REOPEN_YEAR_CONFIRM_MSG', { year }),
        buttons: [
          {
            text: this.translate.instant('COMMON.CANCEL'),
            role: 'cancel'
          },
          {
            text: this.translate.instant('CONFIGURATIONS.FINANCES_REOPEN_YEAR_BTN', { year }),
            role: 'confirm',
            handler: () => { void applyChange(); }
          }
        ]
      });
      await alert.present();
      const { role } = await alert.onDidDismiss();
      if (role !== 'confirm') {
        revertToggle();
      }
      return;
    }

    await applyChange();
  }

  isOpeningBalanceLockedForYear(year: number): boolean {
    const b = this.openingBalanceBudgetMap[year];
    if (!b || !b.openingBalances) return false;
    if (b.openingBalances.isLocked !== undefined) {
      return Boolean(b.openingBalances.isLocked);
    }
    return Boolean(b.openingBalances.totalOpeningBalance && b.openingBalances.totalOpeningBalance > 0);
  }

  async unlockOpeningBalance(year: number): Promise<void> {
    if (!this.canToggleOpeningBalanceLock()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_UNLOCK_OPENING_BALANCE_CONFIRM_TITLE'),
      message: this.translate.instant('CONFIGURATIONS.FINANCES_UNLOCK_OPENING_BALANCE_CONFIRM_MSG', { year }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.FINANCES_UNLOCK_OPENING_BALANCE_BTN', { year }),
          handler: async () => {
            await this.setOpeningBalanceLock(year, false);
          }
        }
      ]
    });
    await alert.present();
  }

  async lockOpeningBalance(year: number): Promise<void> {
    if (!this.canToggleOpeningBalanceLock()) return;
    await this.setOpeningBalanceLock(year, true);
  }

  private async setOpeningBalanceLock(year: number, locked: boolean): Promise<void> {
    this.isUpdatingOpeningBalanceLock = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();
    try {
      let budget = this.openingBalanceBudgetMap[year];
      if (!budget) {
        budget = await this.financesService.getBudget(year);
      }
      if (!budget.openingBalances) {
        budget.openingBalances = {};
      }
      budget.openingBalances.isLocked = locked;
      if (locked) {
        budget.openingBalances.lockedAt = new Date().toISOString();
        budget.openingBalances.lockedBy = this.app.currentUser?.userId || '';
      }
      const saved = await this.financesService.saveBudget(budget, undefined, { openingBalancesOnly: true });
      this.openingBalanceBudgetMap[year] = saved;

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          locked
            ? 'CONFIGURATIONS.FINANCES_LOCK_OPENING_BALANCE_SUCCESS'
            : 'CONFIGURATIONS.FINANCES_UNLOCK_OPENING_BALANCE_SUCCESS',
          { year }
        ),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.BUDGET.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isUpdatingOpeningBalanceLock = false;
      await loading.dismiss();
    }
  }

  formatMoney(val?: number): string {
    const amount = Number(val) || 0;
    return `${amount.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} PLN`;
  }

  // ==========================================
  // FINANCES: KSEF INTEGRATION & CREDENTIALS
  // ==========================================

  ensureKsefConfig(): void {
    if (!this.configurations.financesConfig) {
      this.configurations.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
    }
    if (!this.configurations.financesConfig.ksefConfig) {
      this.configurations.financesConfig.ksefConfig = { ...DEFAULT_KSEF_CONFIGURATION };
    }
  }

  get hasKsefCredentials(): boolean {
    return Boolean(
      this.ksefStatusData?.credentials?.hasCertificate ||
      this.ksefStatusData?.credentials?.hasPrivateKey
    );
  }

  async loadKsefStatus(): Promise<void> {
    if (!this.canReadKsef()) return;
    this.ksefStatusLoading = true;
    this.ksefStatusLoadError = false;
    try {
      const status = await this.ksefSyncService.refreshStatus();
      this.ksefStatusData = status;
      if (status?.ksefConfig) {
        this.isApplyingKsefConfig = true;
        try {
          this.ensureKsefConfig();
          const resolved = cleanKsefModuleConfiguration(status.ksefConfig);
          this.configurations.financesConfig!.ksefConfig = resolved;
          this.lastSavedKsefConfigJson = JSON.stringify(resolved);
          this.ksefConfigLoaded = true;
        } finally {
          setTimeout(() => {
            this.isApplyingKsefConfig = false;
          });
        }
      } else {
        this.ksefConfigLoaded = false;
        this.ksefStatusLoadError = true;
      }
      if (this.hasKsefCredentials) {
        this.showKsefCredentialsForm = false;
      }
      if (status?.credentials?.subjectIdentifierType) {
        this.ksefSubjectIdentifierType = status.credentials.subjectIdentifierType;
      }
    } catch {
      this.ksefStatusData = null;
      this.ksefConfigLoaded = false;
      this.ksefStatusLoadError = true;
      this.lastSavedKsefConfigJson = null;
      if (this.configurations?.financesConfig?.ksefConfig) {
        delete this.configurations.financesConfig.ksefConfig;
      }
    } finally {
      this.ksefStatusLoading = false;
    }
  }

  private async saveKsefConfigUpdate(nextKsefConfig: Partial<KsefModuleConfiguration>): Promise<boolean> {
    if (!this.canModifyKsef() || !this.ksefConfigLoaded) return false;
    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      const res = await this.financesService.saveKsefConfig(nextKsefConfig);
      const resolved = cleanKsefModuleConfiguration(res?.ksefConfig || nextKsefConfig);
      this.isApplyingKsefConfig = true;
      try {
        this.ensureKsefConfig();
        this.configurations.financesConfig!.ksefConfig = resolved;
        this.lastSavedKsefConfigJson = JSON.stringify(resolved);
        this.ksefStatusData = {
          ...(this.ksefStatusData || {}),
          ksefConfig: resolved
        };
        if (res?.updatedAt) {
          this.configurations.updatedAt = res.updatedAt;
          if (this.app.configurations) {
            this.app.configurations.updatedAt = res.updatedAt;
          }
        }
        this.ksefSyncService.setKsefConfig(resolved);
      } finally {
        setTimeout(() => {
          this.isApplyingKsefConfig = false;
        });
      }
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.OPERATION_COMPLETED'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
      return true;
    } catch (err: any) {
      await this.loadKsefStatus();
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      await loading.dismiss();
    }
  }

  async changeKsefNip(): Promise<void> {
    if (!this.canModifyKsef() || !this.ksefConfigLoaded) return;
    const currentNip = this.configurations.financesConfig?.ksefConfig?.esnPolandNip || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_NIP'),
      subHeader: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_NIP_I'),
      inputs: [
        {
          name: 'nip',
          type: 'text',
          value: currentNip,
          placeholder: '5252412345'
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async data => {
            const raw = String(data.nip || '').trim();
            const normalized = normalizeNip(raw);
            if (raw && !isValidPolishNip(raw)) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.SECTIONS.INVALID_NIP'),
                duration: 2800,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const current = this.configurations.financesConfig?.ksefConfig || { ...DEFAULT_KSEF_CONFIGURATION };
            await this.saveKsefConfigUpdate({ ...current, esnPolandNip: normalized });
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async onKsefSettingChange(): Promise<void> {
    if (!this.canModifyKsef() || !this.ksefConfigLoaded || this.isApplyingKsefConfig) return;
    const current = this.configurations?.financesConfig?.ksefConfig;
    if (!current) return;
    const cleaned = cleanKsefModuleConfiguration(current);
    if (JSON.stringify(cleaned) === this.lastSavedKsefConfigJson) return;
    await this.saveKsefConfigUpdate(cleaned);
  }

  onKsefFilePicked(event: any, target: 'cert' | 'key'): void {
    const file: File | undefined = event?.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      if (target === 'cert') {
        this.ksefCertPemInput = content;
      } else {
        this.ksefKeyPemInput = content;
      }
    };
    reader.readAsText(file);
    if (event?.target) {
      event.target.value = '';
    }
  }

  async saveKsefCredentials(): Promise<void> {
    if (!this.canModifyKsef()) return;
    if (this.hasKsefCredentials) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_ONE_CRED_LIMIT'),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return;
    }
    if (!this.ksefCertPemInput.trim() || !this.ksefKeyPemInput.trim()) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_CREDS_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    this.isSavingKsefCredentials = true;
    try {
      const res = await this.financesService.saveKsefCredentials({
        certificatePem: this.ksefCertPemInput.trim(),
        privateKeyPem: this.ksefKeyPemInput.trim(),
        passphrase: this.ksefPassphraseInput || undefined,
        subjectIdentifierType: this.ksefSubjectIdentifierType
      });
      this.ksefStatusData = {
        ...(this.ksefStatusData || {}),
        credentials: res?.credentials || this.ksefStatusData?.credentials
      };
      this.ksefCertPemInput = '';
      this.ksefKeyPemInput = '';
      this.ksefPassphraseInput = '';
      this.showKsefCredentialsForm = false;

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_CREDS_SAVED'),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
      await this.loadKsefStatus();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isSavingKsefCredentials = false;
    }
  }

  async deleteKsefCredentialsConfirm(): Promise<void> {
    if (!this.canModifyKsef()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_REMOVE_CREDS'),
      message: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_REMOVE_CREDS_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            try {
              await this.financesService.deleteKsefCredentials();
              await this.loadKsefStatus();
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.OPERATION_COMPLETED'),
                duration: 2500,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
                duration: 4000,
                color: 'danger'
              });
              await toast.present();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async testKsefConnection(): Promise<void> {
    if (!this.canModifyKsef()) return;
    this.isTestingKsef = true;
    try {
      const res = await this.financesService.testKsefConnection();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_TEST_SUCCESS', {
          env: res?.environment || '',
          nip: res?.nip || ''
        }),
        duration: 3500,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_TEST_ERROR'),
        duration: 4500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isTestingKsef = false;
    }
  }

  async triggerKsefSyncFromSettings(): Promise<void> {
    if (!this.canModifyKsef()) return;
    await this.ksefSyncService.syncNow();
    await this.loadKsefStatus();
  }

  async importSingleKsefInvoice(): Promise<void> {
    if (!this.canModifyKsef() || this.isImportingKsefInvoice) return;
    const ksefNumber = (this.ksefSingleInvoiceNumber || '').trim();
    if (!ksefNumber) return;

    this.isImportingKsefInvoice = true;
    try {
      const res = await this.financesService.importSingleKsefInvoice(ksefNumber);
      this.ksefSingleInvoiceNumber = '';
      await this.loadKsefStatus();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_IMPORT_SINGLE_SUCCESS', {
          num: res?.document?.invoiceNumber || ksefNumber,
          year: res?.document?.year || ''
        }),
        duration: 3500,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message:
          err?.error?.message ||
          err?.message ||
          this.translate.instant('CONFIGURATIONS.FINANCES_KSEF_IMPORT_SINGLE_ERROR'),
        duration: 4500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isImportingKsefInvoice = false;
    }
  }

  async revertBudgetToDraft(year: number): Promise<void> {
    if (!this.canRevertBudgetToDraft()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.REVERT_TO_DRAFT'),
      message: this.translate.instant('CONFIGURATIONS.FINANCES_REVERT_TO_DRAFT_CONFIRM_MSG', { year }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('FINANCES.BUDGET.REVERT_TO_DRAFT'),
          role: 'destructive',
          handler: async () => {
            this.isUpdatingOpeningBalanceLock = true;
            const loading = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.SAVING')
            });
            await loading.present();
            try {
              let budget = this.openingBalanceBudgetMap[year];
              if (!budget) {
                budget = await this.financesService.getBudget(year);
              }
              budget.revertToDraft();
              const saved = await this.financesService.saveBudget(budget);
              this.openingBalanceBudgetMap[year] = saved;

              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.FINANCES_REVERT_TO_DRAFT_SUCCESS', { year }),
                duration: 3500,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
                duration: 4000,
                color: 'danger'
              });
              await toast.present();
            } finally {
              this.isUpdatingOpeningBalanceLock = false;
              await loading.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  //
  // USERS SUBTAB
  //

  private resolveDirectoryHandleToUserId(raw: string): string {
    const clean = (raw || '').trim().replace(/^@+/, '').toLowerCase();
    if (!clean) return '';
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRe.test(clean)) return clean;
    const direct = (this.allDirectoryUsers || []).find(
      u => (u.userId || '').toLowerCase() === clean
    );
    if (direct?.userId) return direct.userId.replace(/^@+/, '').trim().toLowerCase();
    const aliasMatches = (this.allDirectoryUsers || []).filter(
      u => !u.isGuest && (
        (u.nickname || '').toLowerCase() === clean ||
        (u.preferredUsername || '').toLowerCase() === clean
      )
    );
    if (aliasMatches.length === 1 && aliasMatches[0].userId) {
      return aliasMatches[0].userId.replace(/^@+/, '').trim().toLowerCase();
    }
    return clean;
  }

  async addAdministrator(userOrString?: User | string): Promise<void> {
    if (!this.canModifyAdministrators()) return;
    if (!userOrString) {
      if (this.adminInput) {
        this.adminInput.setFocus();
      }
      this.showAdminSuggestions = true;
      return;
    }

    let targetId = '';
    if (typeof userOrString === 'object') {
      targetId = userOrString.userId || '';
    } else {
      const rawId = userOrString.trim().replace(/^@+/, '').toLowerCase();
      if (!rawId) return;
      targetId = this.resolveDirectoryHandleToUserId(rawId);
    }
    if (!targetId) return;

    const cleanTarget = targetId.trim().replace(/^@+/, '');
    const cleanTargetLower = cleanTarget.toLowerCase();
    const updated = new Configurations(this.configurations);

    updated.blockedUserIds = (updated.blockedUserIds || []).filter(
      id => id.replace(/^@+/, '').trim().toLowerCase() !== cleanTargetLower
    );

    const alreadyAdmin = (updated.administratorsIds || []).some(
      id => id.replace(/^@+/, '').trim().toLowerCase() === cleanTargetLower
    );

    if (!alreadyAdmin) {
      updated.administratorsIds = [...(updated.administratorsIds || []), cleanTarget];
      await this.updateConfigurations(updated);
    }
    this.adminSearchInput = '';
    this.showAdminSuggestions = false;
  }

  hasAdminGroup(): boolean {
    const assignment = (this.configurations?.automaticRoleAssignments || []).find(
      a => a.roleId === 'ADMINISTRATOR'
    );
    return !!assignment && (assignment.extendedRolePatterns?.length || 0) > 0;
  }

  canRemoveAdministrator(): boolean {
    if (!this.canModifyAdministrators()) return false;
    if (!this.configurations?.administratorsIds?.length) return false;
    if (this.configurations.administratorsIds.length > 1) return true;
    return this.configurations.administratorsIds.length === 1 && this.hasAdminGroup();
  }

  async removeAdministratorById(userId: string): Promise<void> {
    if (!this.canRemoveAdministrator()) return;
    const cleanId = (userId || '').replace(/^@+/, '').trim().toLowerCase();
    const identifier = this.getUserIdentifier(cleanId);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.REMOVE_ADMINISTRATOR_CONFIRM', {
        userId: identifier,
        name: identifier
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.administratorsIds = updated.administratorsIds.filter(
              id => id.replace(/^@+/, '').trim().toLowerCase() !== cleanId
            );
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async addManager(userOrString?: User | string): Promise<void> {
    if (!this.canModifyAdministrators()) return;
    if (!userOrString) {
      if (this.managerInput) {
        this.managerInput.setFocus();
      }
      this.showManagerSuggestions = true;
      return;
    }

    let targetId = '';
    if (typeof userOrString === 'object') {
      targetId = userOrString.userId || '';
    } else {
      const rawId = userOrString.trim().replace(/^@+/, '').toLowerCase();
      if (!rawId) return;
      targetId = this.resolveDirectoryHandleToUserId(rawId);
    }
    if (!targetId) return;

    const cleanTarget = targetId.trim().replace(/^@+/, '');
    const cleanTargetLower = cleanTarget.toLowerCase();
    const updated = new Configurations(this.configurations);

    const alreadyManager = (updated.managersIds || []).some(
      id => id.replace(/^@+/, '').trim().toLowerCase() === cleanTargetLower
    );

    if (!alreadyManager) {
      updated.managersIds = [...(updated.managersIds || []), cleanTarget];
      await this.updateConfigurations(updated);
    }
    this.managerSearchInput = '';
    this.showManagerSuggestions = false;
  }

  async removeManagerById(userId: string): Promise<void> {
    if (!this.canModifyAdministrators()) return;
    const cleanId = (userId || '').replace(/^@+/, '').trim().toLowerCase();
    const identifier = this.getUserIdentifier(cleanId);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.REMOVE_MANAGER_CONFIRM', {
        userId: identifier,
        name: identifier
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.managersIds = updated.managersIds.filter(
              id => id.replace(/^@+/, '').trim().toLowerCase() !== cleanId
            );
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async addAuditor(userOrString?: User | string): Promise<void> {
    if (!this.canModifyRoles()) return;
    if (!userOrString) {
      if (this.auditorInput) {
        this.auditorInput.setFocus();
      }
      this.showAuditorSuggestions = true;
      return;
    }

    let targetId = '';
    if (typeof userOrString === 'object') {
      targetId = userOrString.userId || '';
    } else {
      const rawId = userOrString.trim().replace(/^@+/, '').toLowerCase();
      if (!rawId) return;
      targetId = this.resolveDirectoryHandleToUserId(rawId);
    }
    if (!targetId) return;

    const cleanTarget = targetId.trim().replace(/^@+/, '');
    const cleanTargetLower = cleanTarget.toLowerCase();
    const updated = new Configurations(this.configurations);

    const alreadyAuditor = (updated.auditorsIds || []).some(
      id => id.replace(/^@+/, '').trim().toLowerCase() === cleanTargetLower
    );

    if (!alreadyAuditor) {
      updated.auditorsIds = [...(updated.auditorsIds || []), cleanTarget];
      await this.updateConfigurations(updated);
    }
    this.auditorSearchInput = '';
    this.showAuditorSuggestions = false;
  }

  async removeAuditorById(userId: string): Promise<void> {
    if (!this.canModifyRoles()) return;
    const cleanId = (userId || '').replace(/^@+/, '').trim().toLowerCase();
    const identifier = this.getUserIdentifier(cleanId);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.REMOVE_AUDITOR_CONFIRM', {
        userId: identifier,
        name: identifier
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.auditorsIds = updated.auditorsIds.filter(
              id => id.replace(/^@+/, '').trim().toLowerCase() !== cleanId
            );
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  getAutomaticRoleAssignmentCount(roleId: BuiltInRole): number {
    const assignment = (this.configurations?.automaticRoleAssignments || []).find(a => a.roleId === roleId);
    return assignment?.extendedRolePatterns?.length || 0;
  }

  async manageAutomaticRole(roleId: BuiltInRole): Promise<void> {
    const existing = (this.configurations?.automaticRoleAssignments || []).find(a => a.roleId === roleId);
    const requirePatterns =
      roleId === 'ADMINISTRATOR' &&
      (!this.configurations?.administratorsIds || !this.configurations.administratorsIds.length);
    const readOnly =
      roleId === 'ADMINISTRATOR' || roleId === 'MANAGER'
        ? !this.canModifyAdministrators()
        : !this.canModifyRoles();

    const modal = await this.modalCtrl.create({
      component: RoleEditorComponent,
      componentProps: {
        mode: 'automatic',
        roleId,
        assignment: existing || { roleId, extendedRolePatterns: [] },
        requirePatterns,
        readOnly,
        currentUser: this.app.currentUser,
        casPermissionOptions: this.configurations?.getOAuthRoleOptions()
      }
    });
    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (!data?.extendedRolePatterns || readOnly) return;

    if (
      roleId === 'ADMINISTRATOR' &&
      !data.extendedRolePatterns.length &&
      (!this.configurations?.administratorsIds || !this.configurations.administratorsIds.length)
    ) {
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('COMMON.OPERATION_FAILED'),
        message: this.translate.instant('CONFIGURATIONS.CANNOT_REMOVE_LAST_ADMIN_GROUP'),
        buttons: [{ text: this.translate.instant('COMMON.CONFIRM'), role: 'cancel' }]
      });
      await alert.present();
      return;
    }

    const updated = new Configurations(this.configurations);
    const filtered = (updated.automaticRoleAssignments || []).filter(a => a.roleId !== roleId);
    if (data.extendedRolePatterns.length) {
      filtered.push({ roleId, extendedRolePatterns: data.extendedRolePatterns });
    }
    updated.automaticRoleAssignments = filtered;
    await this.updateConfigurations(updated);
  }

  async addCustomRole(): Promise<void> {
    if (!this.canModifyRoles()) return;
    const modal = await this.modalCtrl.create({
      component: RoleEditorComponent,
      componentProps: {
        mode: 'custom',
        currentUser: this.app.currentUser,
        allUsers: this.allDirectoryUsers,
        casPermissionOptions: this.configurations?.getOAuthRoleOptions()
      }
    });
    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (!data?.role) return;

    const updated = new Configurations(this.configurations);
    updated.customRoles = [...(updated.customRoles || []), data.role];
    await this.updateConfigurations(updated);
  }

  async manageCustomRole(role: CustomRole): Promise<void> {
    const readOnly = !this.canModifyRoles();
    const modal = await this.modalCtrl.create({
      component: RoleEditorComponent,
      componentProps: {
        mode: 'custom',
        role,
        readOnly,
        currentUser: this.app.currentUser,
        allUsers: this.allDirectoryUsers,
        casPermissionOptions: this.configurations?.getOAuthRoleOptions()
      }
    });
    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (!data?.role || readOnly) return;

    const updated = new Configurations(this.configurations);
    updated.customRoles = (updated.customRoles || []).map(r => (r.id === role.id ? data.role : r));
    await this.updateConfigurations(updated);
  }

  async removeCustomRole(role: CustomRole): Promise<void> {
    if (!this.canModifyRoles()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: `Delete custom role "${role.name}"?`,
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.customRoles = (updated.customRoles || []).filter(r => r.id !== role.id);
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async openUserRoleMappings(): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: UserRoleMappingsComponent
    });
    await modal.present();
  }

  seeAsCustomRole(roleId: string): void {
    const role = this.configurations?.customRoles?.find(customRole => customRole.id === roleId);
    if (role) {
      this.app.seeAsCustomRole(role);
    }
    setTimeout(() => this.resetCustomRoleSelector());
  }

  private resetCustomRoleSelector(): void {
    this.selectedCustomRoleId = null;
    if (this.customRoleSelect) {
      this.customRoleSelect.value = null;
    }
  }

  get filteredGuestInvitations(): GuestInvitation[] {
    const invites = this.configurations?.guestInvitations || [];
    const query = this.guestSearchQuery.trim().toLowerCase();
    const now = new Date().toISOString();

    return invites.filter(inv => {
      let effectiveStatus = inv.status;
      if (inv.status === 'ACTIVE' && inv.expiresAt && inv.expiresAt < now) {
        effectiveStatus = 'EXPIRED';
      }

      const matchesStatus =
        this.guestFilterStatus === 'ALL' || effectiveStatus === this.guestFilterStatus;

      const matchesSearch =
        !query ||
        inv.guestName?.toLowerCase().includes(query) ||
        inv.guestEmail?.toLowerCase().includes(query) ||
        (inv.purpose && inv.purpose.toLowerCase().includes(query)) ||
        (inv.submittedRequestId && inv.submittedRequestId.toLowerCase().includes(query));

      return matchesStatus && matchesSearch;
    });
  }

  getGuestStatus(invite: GuestInvitation): string {
    const now = new Date().toISOString();
    if (invite.status === 'ACTIVE' && invite.expiresAt && invite.expiresAt < now) {
      return 'EXPIRED';
    }
    return invite.status;
  }

  async openCreateGuestInviteModal(existing?: GuestInvitation): Promise<void> {
    if (!this.canModifyGuests()) return;
    const modal = await this.modalCtrl.create({
      component: GuestInviteModalComponent,
      componentProps: {
        configurations: this.configurations,
        existingInvite: existing
      }
    });

    await modal.present();
    const { data } = await modal.onWillDismiss();

    if (data?.alreadySaved && data?.configurations) {
      this.configurations = data.configurations;
      this.app.configurations = data.configurations;
      if (!this.configurations.guestAccessEnabled) {
        const updated = new Configurations(this.configurations);
        updated.guestAccessEnabled = true;
        await this.updateConfigurations(updated);
      }
    } else if (data?.invitation && !existing) {
      const updated = new Configurations(this.configurations);
      updated.guestAccessEnabled = true;
      updated.guestInvitations = [data.invitation, ...(updated.guestInvitations || [])];
      await this.updateConfigurations(updated);
    }
  }

  async openEditGuestInviteModal(invite: GuestInvitation): Promise<void> {
    if (!this.canModifyGuests()) return;
    const modal = await this.modalCtrl.create({
      component: GuestInviteModalComponent,
      componentProps: {
        configurations: this.configurations,
        existingInvite: invite,
        isEditMode: true
      }
    });

    await modal.present();
    const { data } = await modal.onWillDismiss();

    if (data?.invitation && data?.isEdit) {
      const updated = new Configurations(this.configurations);
      const list = [...(updated.guestInvitations || [])];
      const idx = list.findIndex(i => i.id === invite.id);
      if (idx !== -1) {
        list[idx] = data.invitation;
        updated.guestInvitations = list;
        await this.updateConfigurations(updated);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('CONFIGURATIONS.INVITE_UPDATED'),
          duration: 2500,
          color: 'success',
          position: 'bottom'
        });
        await toast.present();
      }
    }
  }

  async copyGuestLink(invite: GuestInvitation): Promise<void> {
    const status = this.getGuestStatus(invite);
    if (
      !this.canModifyGuests() ||
      status === 'REVOKED' ||
      status === 'EXPIRED' ||
      (status === 'USED' && !invite.isMultiUse)
    ) {
      return;
    }
    try {
      const rotated = await this.configurationsService.regenerateGuestInvitationToken(invite.id);
      if (rotated?.configurations) {
        this.configurations = rotated.configurations;
        this.app.configurations = rotated.configurations;
      }
      const origin =
        typeof window !== 'undefined' && window.location?.origin
          ? window.location.origin
          : `https://${env.parameters.apiDomain.replace(/^api\./, '')}`;
      const link = `${origin}/auth?guestToken=${encodeURIComponent(rotated.guestToken)}`;

      if (await copyTextToClipboard(link)) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('CONFIGURATIONS.LINK_COPIED'),
          duration: 2500,
          color: 'success',
          position: 'bottom'
        });
        await toast.present();
      }
    } catch (err) {
      console.error('Failed to regenerate guest link', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    }
  }

  async changeGuestInviteValidity(invite: GuestInvitation): Promise<void> {
    if (!this.canModifyGuests()) return;
    const currentExpiry = invite.expiresAt ? new Date(invite.expiresAt) : new Date();
    const currentDateStr = currentExpiry.toISOString().substring(0, 10);

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.CHANGE_VALIDITY'),
      inputs: [
        {
          name: 'validityDate',
          type: 'date',
          value: currentDateStr
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data: { validityDate?: string }) => {
            if (!data?.validityDate) return;
            const updated = new Configurations(this.configurations);
            const target = (updated.guestInvitations || []).find(i => i.id === invite.id);
            if (!target) return;

            const newDate = new Date(data.validityDate);
            newDate.setHours(23, 59, 59, 999);
            target.expiresAt = newDate.toISOString();
            if (target.status === 'EXPIRED' && newDate.getTime() > Date.now()) {
              target.status = 'ACTIVE';
            }

            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async revokeGuestInvite(invite: GuestInvitation): Promise<void> {
    if (!this.canModifyGuests()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.REVOKE_INVITE_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.REVOKE_INVITE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            const target = (updated.guestInvitations || []).find(i => i.id === invite.id);
            if (target) {
              target.status = 'REVOKED';
              await this.updateConfigurations(updated);
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async unrevokeGuestInvite(invite: GuestInvitation): Promise<void> {
    if (!this.canModifyGuests()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.UNREVOKE_INVITE_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('CONFIGURATIONS.UNREVOKE_INVITE'),
          handler: async () => {
            const updated = new Configurations(this.configurations);
            const target = (updated.guestInvitations || []).find(i => i.id === invite.id);
            if (target) {
              target.status = 'ACTIVE';
              const now = new Date();
              if (target.expiresAt && new Date(target.expiresAt).getTime() <= now.getTime()) {
                const days = this.configurations?.guestAccessDefaultExpirationDays || 7;
                const newExp = new Date();
                newExp.setDate(newExp.getDate() + days);
                newExp.setHours(23, 59, 59, 999);
                target.expiresAt = newExp.toISOString();
              }
              await this.updateConfigurations(updated);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('CONFIGURATIONS.UNREVOKE_INVITE_SUCCESS'),
                duration: 2500,
                color: 'success',
                position: 'bottom'
              });
              await toast.present();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async deleteGuestInvite(invite: GuestInvitation): Promise<void> {
    if (!this.canModifyGuests()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.DELETE_INVITE_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.guestInvitations = (updated.guestInvitations || []).filter(i => i.id !== invite.id);
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  viewGuestRequest(requestId?: string): void {
    if (!requestId) return;
    const parts = requestId.split('/');
    if (parts.length === 2) {
      this.app.goTo(['/t/requests/view', parts[1], parts[0]]);
    } else {
      this.app.goTo(['/t/requests/view', encodeURIComponent(requestId)]);
    }
  }

  isGuestRequestTypeAllowed(type: FinancialRequestType): boolean {
    const allowed = this.configurations?.guestAccessAllowedRequestTypes || [];
    return allowed.includes(type);
  }

  async toggleGuestRequestType(type: FinancialRequestType): Promise<void> {
    if (!this.canModifyGuests()) return;
    const updated = new Configurations(this.configurations);
    const current = new Set(updated.guestAccessAllowedRequestTypes || []);
    if (current.has(type)) {
      current.delete(type);
    } else {
      current.add(type);
    }
    updated.guestAccessAllowedRequestTypes = Array.from(current);
    await this.updateConfigurations(updated);
  }

  async changeGuestInstructions(lang?: 'en' | 'pl'): Promise<void> {
    if (!this.canModifyGuests()) return;
    const modal = await this.modalCtrl.create({
      component: GuestInstructionsModalComponent,
      componentProps: {
        instructions: this.configurations.guestAccessInstructions,
        initialLang: lang || 'pl'
      }
    });

    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.instructions) {
      const updated = new Configurations(this.configurations);
      updated.guestAccessInstructions = data.instructions;
      await this.updateConfigurations(updated);
    }
  }

  getActiveOAuthRoleOptions(): string[] {
    return this.configurations?.getOAuthRoleOptions() || OAUTH_ROLE_OPTIONS;
  }

  async addOAuthRoleOption(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.ADD_OAUTH_ROLE'),
      inputs: [
        {
          name: 'rolePattern',
          type: 'text',
          placeholder: this.translate.instant('CONFIGURATIONS.ROLE_OPTION_PLACEHOLDER')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.ADD'),
          handler: async data => {
            const role = data.rolePattern?.trim();
            if (!role) return;
            const current = [...this.getActiveOAuthRoleOptions()];
            if (!current.includes(role)) {
              current.push(role);
              const updated = new Configurations(this.configurations);
              updated.oauthRoleOptions = current;
              await this.updateConfigurations(updated);
            }
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async editOAuthRoleOptions(rolesToEdit?: string[]): Promise<void> {
    if (!this.canModifyOptions()) return;
    const modal = await this.modalCtrl.create({
      component: OAuthRolesModalComponent,
      componentProps: {
        roles: rolesToEdit || this.getActiveOAuthRoleOptions()
      }
    });
    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (data?.roles) {
      const updated = new Configurations(this.configurations);
      updated.oauthRoleOptions = data.roles;
      const success = await this.updateConfigurations(updated);
      if (!success) {
        await this.editOAuthRoleOptions(data.roles);
      }
    }
  }

  async removeOAuthRoleOption(index: number): Promise<void> {
    if (!this.canModifyOptions()) return;
    const current = [...this.getActiveOAuthRoleOptions()];
    if (index >= 0 && index < current.length) {
      current.splice(index, 1);
      const updated = new Configurations(this.configurations);
      updated.oauthRoleOptions = current;
      await this.updateConfigurations(updated);
    }
  }

  async resetOAuthRoleOptionsToDefault(): Promise<void> {
    if (!this.canModifyOptions()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('CONFIGURATIONS.RESET_OAUTH_ROLES_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET_TO_DEFAULTS'),
          role: 'destructive',
          handler: async () => {
            const updated = new Configurations(this.configurations);
            updated.oauthRoleOptions = [...OAUTH_ROLE_OPTIONS];
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  async reorderOAuthRoleOptions(event: any): Promise<void> {
    if (!this.canModifyOptions()) {
      event.detail.complete(false);
      return;
    }
    const reordered = event.detail.complete(this.oauthRoleOptions);
    this.oauthRoleOptions = reordered;
    const updated = new Configurations(this.configurations);
    updated.oauthRoleOptions = reordered;
    await this.updateConfigurations(updated, { silent: true, noLoading: true });
  }

  //
  // EXPORTS SUBTAB
  //

  get filteredExportColumns(): CsvExportColumnConfig[] {
    const cols = this.configurations?.csvExportSettings?.columns || [];
    if (this.selectedExportCategory === 'ALL') return cols;
    return cols.filter(c => c.category === this.selectedExportCategory);
  }

  get isAllExportColumnsEnabled(): boolean {
    const target = this.filteredExportColumns;
    return target.length > 0 && target.every(c => c.enabled);
  }

  async toggleExportColumn(colId: string): Promise<void> {
    if (!this.canModifyExports() || !this.configurations?.csvExportSettings) return;
    const col = this.configurations.csvExportSettings.columns.find(c => c.id === colId);
    if (!col) return;
    col.enabled = !col.enabled;
    const updated = new Configurations(this.configurations);
    await this.updateConfigurations(updated, { silent: true, noLoading: true });
  }

  async setAllExportColumns(enabled: boolean): Promise<void> {
    if (!this.canModifyExports() || !this.configurations?.csvExportSettings) return;
    const target = this.filteredExportColumns;
    for (const c of target) {
      c.enabled = enabled;
    }
    const updated = new Configurations(this.configurations);
    await this.updateConfigurations(updated);
  }

  async reorderExportColumns(event: any): Promise<void> {
    if (!this.canModifyExports() || !this.configurations?.csvExportSettings) {
      event.detail.complete();
      return;
    }
    const allCols = [...this.configurations.csvExportSettings.columns];
    if (this.selectedExportCategory === 'ALL') {
      const reordered = event.detail.complete(allCols);
      this.configurations.csvExportSettings.columns = reordered;
    } else {
      const filtered = this.filteredExportColumns;
      const fromIdx = event.detail.from;
      const toIdx = event.detail.to;
      const movedItem = filtered[fromIdx];
      event.detail.complete();
      if (!movedItem) return;
      const currentGlobalIdx = allCols.indexOf(movedItem);
      allCols.splice(currentGlobalIdx, 1);
      const targetItem = filtered[toIdx];
      const targetGlobalIdx = allCols.indexOf(targetItem);
      if (toIdx > fromIdx) {
        allCols.splice(targetGlobalIdx + 1, 0, movedItem);
      } else {
        allCols.splice(targetGlobalIdx, 0, movedItem);
      }
      this.configurations.csvExportSettings.columns = allCols;
    }
    const updated = new Configurations(this.configurations);
    await this.updateConfigurations(updated, { silent: true, noLoading: true });
  }

  async onCustomHeaderChange(col: CsvExportColumnConfig, lang: 'en' | 'pl', value: any): Promise<void> {
    if (!this.canModifyExports()) return;
    const strVal = String(value || '').trim();
    if (!col.customHeader) {
      col.customHeader = {};
    }
    col.customHeader[lang] = strVal ? strVal : undefined;
    if (!col.customHeader.en && !col.customHeader.pl) {
      col.customHeader = undefined;
    }
    const updated = new Configurations(this.configurations);
    await this.updateConfigurations(updated, { silent: true, noLoading: true });
  }

  async resetExportSettingsConfirm(): Promise<void> {
    if (!this.canModifyExports()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.RESET_TO_DEFAULTS'),
      message: this.translate.instant('CONFIGURATIONS.EXPORTS_RESET_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          handler: async () => {
            if (!this.configurations) return;
            const updated = new Configurations(this.configurations);
            updated.csvExportSettings = JSON.parse(JSON.stringify(DEFAULT_CSV_EXPORT_SETTINGS));
            this.configurations = updated;
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  trackByColumnId(_: number, col: CsvExportColumnConfig): string {
    return col.id;
  }

  get exportCsvPreview(): string {
    const settings = this.configurations?.csvExportSettings || DEFAULT_CSV_EXPORT_SETTINGS;
    const previewLang: 'en' | 'pl' = this.exportHeaderLangTab || 'en';

    const enabledColumns = (settings.columns || []).filter(c => c.enabled);
    if (!enabledColumns.length) {
      return this.translate.instant('CONFIGURATIONS.EXPORTS_NO_COLUMNS');
    }

    const headers = enabledColumns.map(col => {
      const custom = col.customHeader
        ? col.customHeader[previewLang] ||
          (typeof col.customHeader === 'string' ? col.customHeader : '')
        : '';
      if (custom && custom.trim()) return custom.trim();
      return col.defaultHeader?.[previewLang] || col.defaultHeader?.['en'] || col.id;
    });

    const delimiter = settings.delimiter || ';';

    const sampleValues: Record<string, string> = {
      displayId: '"1/2026"',
      createdAt:
        settings.dateFormat === 'DD.MM.YYYY'
          ? '"15.03.2026"'
          : settings.dateFormat === 'DD/MM/YYYY'
          ? '"15/03/2026"'
          : '"2026-03-15"',
      submittedAt:
        settings.dateFormat === 'DD.MM.YYYY'
          ? '"16.03.2026"'
          : settings.dateFormat === 'DD/MM/YYYY'
          ? '"16/03/2026"'
          : '"2026-03-16"',
      status: '"APPROVED"',
      requestType: '"INVOICE_REIMBURSEMENT"',
      applicantName: '"Jan Kowalski"',
      applicantEmail: '"jan.kowalski@esn.pl"',
      sectionOrCountry: '"ESN Warsaw"',
      isGuest: settings.booleanFormat === '1_0' ? '"0"' : '"FALSE"',
      position: '"Treasurer"',
      sourceOfFunding: '"National Board Grant"',
      grossPLN: settings.decimalSeparator === ',' ? '"1250,50"' : '"1250.50"',
      vatPLN: settings.decimalSeparator === ',' ? '"287,62"' : '"287.62"',
      plnIban: '"PL61109010140000071219812874"',
      plnSwift: '"WBKPPLLPP"',
      plnAccountHolder: '"Jan Kowalski"',
      grossEUR: settings.decimalSeparator === ',' ? '"0,00"' : '"0.00"',
      vatEUR: settings.decimalSeparator === ',' ? '"0,00"' : '"0.00"',
      eurIban: '""',
      eurSwift: '""',
      eurAccountHolder: '""',
      adminRemarks: '"Approved for payment"',
      currency: '"PLN"',
      totalGrossAmount: settings.decimalSeparator === ',' ? '"1250,50"' : '"1250.50"',
      totalVatAmount: settings.decimalSeparator === ',' ? '"287,62"' : '"287.62"',
      generalExplanation: '"Reimbursement for printouts"',
      accountHolderAddress: '"ul. Krakowska 10, 00-001 Warszawa"',
      accountHolderAddressEUR: '""',
      guestPurpose: '""'
    };

    const sampleRow = enabledColumns.map(col => sampleValues[col.id] || '""').join(delimiter);
    const headerRow = headers.map(h => `"${h.replace(/"/g, '""')}"`).join(delimiter);
    return `${headerRow}\n${sampleRow}`;
  }

  isBankSenderAccountValid(): boolean {
    const raw = this.configurations?.bankExportSettings?.senderAccountNumber;
    if (!raw || !raw.trim()) return true; // empty by default is valid for storage until export
    const clean = cleanPolishBankAccount(raw);
    return clean.length === 26;
  }

  onBankSenderAccountInput(event: any): void {
    if (!this.canModifyExports() || !this.configurations?.bankExportSettings) return;
    const val = event?.target?.value || '';
    const digitsOnly = val.replace(/[^0-9]/g, '').slice(0, 26);
    this.configurations.bankExportSettings.senderAccountNumber = digitsOnly;
  }

  onBankTitleTemplateFocus(
    field: 'reimbursementTitleTemplate' | 'reimbursementMultipleTitleTemplate' | 'invoiceToPayTitleTemplate' | 'advanceTitleTemplate' | 'delegationTitleTemplate'
  ): void {
    if (!this.configurations?.bankExportSettings) return;
    this.bankTitleSnapshot.set(field, this.configurations.bankExportSettings[field] || '');
  }

  onBankTitleTemplateBlur(
    field: 'reimbursementTitleTemplate' | 'reimbursementMultipleTitleTemplate' | 'invoiceToPayTitleTemplate' | 'advanceTitleTemplate' | 'delegationTitleTemplate'
  ): void {
    if (!this.canModifyExports() || !this.configurations?.bankExportSettings) return;
    const current = this.configurations.bankExportSettings[field] || '';
    if (this.bankTitleSnapshot.has(field) && this.bankTitleSnapshot.get(field) === current) {
      return;
    }
    this.bankTitleSnapshot.set(field, current);
    this.updateConfigurations();
  }

  insertBankTitlePlaceholder(
    field: 'reimbursementTitleTemplate' | 'reimbursementMultipleTitleTemplate' | 'invoiceToPayTitleTemplate' | 'advanceTitleTemplate' | 'delegationTitleTemplate',
    token: string
  ): void {
    if (!this.canModifyExports() || !this.configurations?.bankExportSettings) return;
    const current = this.configurations.bankExportSettings[field] || '';
    if (!current.includes(token)) {
      const next = current ? `${current} ${token}` : token;
      this.configurations.bankExportSettings[field] = next;
      this.bankTitleSnapshot.set(field, next);
      this.updateConfigurations();
    }
  }

  async resetBankExportSettings(): Promise<void> {
    if (!this.canModifyExports()) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.BANK_EXPORT_RESET_DEFAULTS'),
      message: this.translate.instant('CONFIGURATIONS.BANK_EXPORT_RESET_CONFIRM'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          handler: async () => {
            if (!this.configurations) return;
            const updated = new Configurations(this.configurations);
            updated.bankExportSettings = JSON.parse(JSON.stringify(DEFAULT_BANK_EXPORT_SETTINGS));
            this.configurations = updated;
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  get exportBankPreview(): string {
    const s = this.configurations?.bankExportSettings || DEFAULT_BANK_EXPORT_SETTINGS;
    const sender = cleanPolishBankAccount(s.senderAccountNumber) || '27105012141000002345678901';
    const header = `${s.templateVersion || '4120414'}|${s.packageType || '1'}`;
    const execDate = s.includeExecutionDate ? '30-09-2026' : '';
    const type = s.transferType || '1';

    // Sample 1: Reimbursement
    const titleReimburse = transliteratePolishToAscii(
      formatBankTransferTitle(s.reimbursementTitleTemplate, {
        invoiceNumber: 'FV/2026/09/01',
        displayId: '12/2026',
        requestId: '12/2026',
        applicantName: 'Jan Kowalski',
        year: 2026
      })
    ).substring(0, 140);
    const addr1 = s.includeAddress ? transliteratePolishToAscii('ul. Krakowska 10, 00-001 Warszawa').substring(0, 105) : '';
    const line1 = `1|${sender}|61109010140000071219812874|Jan Kowalski|${addr1}|29,95|${type}|${titleReimburse}|${execDate}||`;

    // Sample 2: Invoice to pay
    const titlePay = transliteratePolishToAscii(
      formatBankTransferTitle(s.invoiceToPayTitleTemplate, {
        invoiceNumber: 'FV/552/2026',
        displayId: '13/2026',
        requestId: '13/2026',
        applicantName: 'Drukarnia ABC Sp. z o.o.',
        year: 2026
      })
    ).substring(0, 140);
    const line2 = `1|${sender}|12102030000000456789012345|Drukarnia ABC Sp. z o.o.||450,00|${type}|${titlePay}|${execDate}|1234567890|`;

    // Sample 3: Advance
    const titleAdv = transliteratePolishToAscii(
      formatBankTransferTitle(s.advanceTitleTemplate, {
        advanceNumber: '03/2026',
        placeholderTag: s.unresolvedPlaceholderTag !== undefined ? s.unresolvedPlaceholderTag : 'XX',
        requestType: 'ADVANCE_PAYMENT',
        displayId: '14/2026',
        requestId: '14/2026',
        applicantName: 'Anna Nowak',
        year: 2026
      })
    ).substring(0, 140);
    const line3 = `1|${sender}|98109010140000071219812999|Anna Nowak||1200,00|${type}|${titleAdv}|${execDate}||`;

    // Sample 4: Delegation
    const titleDel = transliteratePolishToAscii(
      formatBankTransferTitle(s.delegationTitleTemplate, {
        delegationNumber: '01/09/2026',
        placeholderTag: s.unresolvedPlaceholderTag !== undefined ? s.unresolvedPlaceholderTag : 'XX',
        requestType: 'DELEGATION_SETTLEMENT',
        displayId: '15/2026',
        requestId: '15/2026',
        applicantName: 'Piotr Zieliński',
        year: 2026
      })
    ).substring(0, 140);
    const line4 = `1|${sender}|74109010140000071219812888|Piotr Zielinski||318,40|${type}|${titleDel}|${execDate}||`;

    return `${header}\r\n${line1}\r\n${line2}\r\n${line3}\r\n${line4}`;
  }

  // ==========================================
  // SECTION PORTAL ACCESS CONFIGURATION
  // ==========================================

  ensureSectionPortalConfig(): void {
    if (!this.configurations) return;
    if (!this.configurations.sectionPortalConfig) {
      this.configurations.sectionPortalConfig = {
        enabled: DEFAULT_SECTION_PORTAL_CONFIGURATION.enabled,
        allowedSectionRoles: [...DEFAULT_SECTION_PORTAL_CONFIGURATION.allowedSectionRoles],
        customSectionRolePatterns: [...DEFAULT_SECTION_PORTAL_CONFIGURATION.customSectionRolePatterns]
      };
    }
  }

  isSectionPortalRoleSelected(suffix: string): boolean {
    const list = this.configurations?.sectionPortalConfig?.allowedSectionRoles || [];
    return list.includes(suffix.toLowerCase());
  }

  async toggleSectionPortalRole(suffix: string): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations) return;
    this.ensureSectionPortalConfig();
    const clean = suffix.toLowerCase();
    const list = [...(this.configurations.sectionPortalConfig.allowedSectionRoles || [])];
    const idx = list.indexOf(clean);
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      list.push(clean);
    }
    const updated = new Configurations(this.configurations);
    updated.sectionPortalConfig.allowedSectionRoles = list;
    this.configurations.sectionPortalConfig.allowedSectionRoles = list;
    await this.updateConfigurations(updated);
  }

  // ==========================================
  // BUDGET PORTAL ACCESS CONFIGURATION
  // ==========================================

  ensureBudgetPortalConfig(): void {
    if (!this.configurations) return;
    if (!this.configurations.budgetPortalConfig) {
      this.configurations.budgetPortalConfig = {
        enabled: DEFAULT_BUDGET_PORTAL_CONFIGURATION.enabled,
        showInactiveSubBudgets: DEFAULT_BUDGET_PORTAL_CONFIGURATION.showInactiveSubBudgets,
        globalViewerRolePatterns: [...DEFAULT_BUDGET_PORTAL_CONFIGURATION.globalViewerRolePatterns]
      };
    }
  }

  syncBudgetPortalPatternsText(): void {
    const allPatterns = this.configurations?.budgetPortalConfig?.globalViewerRolePatterns || [];
    const presetSet = new Set(this.oauthRoleOptions.map(o => o.toLowerCase()));
    const customOnly = allPatterns.filter(p => !presetSet.has(p.toLowerCase()));
    this.customBudgetRolePatternsText = customOnly.join('\n');
  }

  isBudgetPortalRoleSelected(rolePattern: string): boolean {
    const list = this.configurations?.budgetPortalConfig?.globalViewerRolePatterns || [];
    const target = rolePattern.toLowerCase();
    return list.some(p => p.toLowerCase() === target);
  }

  async toggleBudgetPortalRole(rolePattern: string): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations) return;
    this.ensureBudgetPortalConfig();
    const cleanTarget = rolePattern.trim();
    const list = [...(this.configurations.budgetPortalConfig.globalViewerRolePatterns || [])];
    const idx = list.findIndex(p => p.toLowerCase() === cleanTarget.toLowerCase());
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      list.push(cleanTarget);
    }
    const updated = new Configurations(this.configurations);
    updated.budgetPortalConfig.globalViewerRolePatterns = list;
    this.configurations.budgetPortalConfig.globalViewerRolePatterns = list;
    await this.updateConfigurations(updated);
  }

  async saveCustomBudgetRolePatterns(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations) return;
    this.ensureBudgetPortalConfig();
    const presetSelected = (this.configurations.budgetPortalConfig.globalViewerRolePatterns || []).filter(p =>
      this.oauthRoleOptions.some(opt => opt.toLowerCase() === p.toLowerCase())
    );
    const parsedCustom = Array.from(
      new Set(
        (this.customBudgetRolePatternsText || '')
          .split(/[\n,]+/)
          .map(s => s.trim())
          .filter(Boolean)
      )
    );
    const merged = Array.from(new Set([...presetSelected, ...parsedCustom]));
    const current = this.configurations.budgetPortalConfig.globalViewerRolePatterns || [];
    if (merged.length === current.length && merged.every((v, i) => v === current[i])) {
      return;
    }
    const updated = new Configurations(this.configurations);
    updated.budgetPortalConfig.globalViewerRolePatterns = merged;
    this.configurations.budgetPortalConfig.globalViewerRolePatterns = merged;
    this.syncBudgetPortalPatternsText();
    await this.updateConfigurations(updated);
  }

  // ==========================================
  // OVERDUE PAYMENT REMINDER TEMPLATE
  // ==========================================

  syncOverdueReminderDrafts(): void {
    const fc = this.configurations?.financesConfig;
    const rawDays = Number(fc?.overdueReminderGraceDays);
    this.overdueReminderGraceDaysDraft =
      Number.isFinite(rawDays) && rawDays >= 0
        ? Math.floor(rawDays)
        : DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
    this.overdueReminderTemplateDraft =
      typeof fc?.overdueReminderTemplate === 'string' && fc.overdueReminderTemplate.trim().length > 0
        ? fc.overdueReminderTemplate
        : DEFAULT_OVERDUE_REMINDER_TEMPLATE;
    this.overdueReminderSnippetsDraft = normalizeOverdueReminderSnippets(
      fc?.overdueReminderSnippets
    );
  }

  get hasOverdueReminderChanges(): boolean {
    const fc = this.configurations?.financesConfig;
    const savedDaysRaw = Number(fc?.overdueReminderGraceDays);
    const savedDays =
      Number.isFinite(savedDaysRaw) && savedDaysRaw >= 0
        ? Math.floor(savedDaysRaw)
        : DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
    const savedTemplate =
      typeof fc?.overdueReminderTemplate === 'string' && fc.overdueReminderTemplate.trim().length > 0
        ? fc.overdueReminderTemplate
        : DEFAULT_OVERDUE_REMINDER_TEMPLATE;
    const savedSnippets = normalizeOverdueReminderSnippets(fc?.overdueReminderSnippets);
    const draftSnippets = normalizeOverdueReminderSnippets(this.overdueReminderSnippetsDraft);

    const draftDaysRaw = Number(this.overdueReminderGraceDaysDraft);
    const draftDays = Number.isFinite(draftDaysRaw) && draftDaysRaw >= 0 ? Math.floor(draftDaysRaw) : -1;
    return (
      draftDays !== savedDays ||
      this.overdueReminderTemplateDraft !== savedTemplate ||
      JSON.stringify(draftSnippets) !== JSON.stringify(savedSnippets)
    );
  }

  get isOverdueReminderDefault(): boolean {
    const draftDaysRaw = Number(this.overdueReminderGraceDaysDraft);
    const draftDays =
      Number.isFinite(draftDaysRaw) && draftDaysRaw >= 0
        ? Math.floor(draftDaysRaw)
        : DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
    const draftSnippets = normalizeOverdueReminderSnippets(this.overdueReminderSnippetsDraft);
    return (
      draftDays === DEFAULT_OVERDUE_REMINDER_GRACE_DAYS &&
      this.overdueReminderTemplateDraft === DEFAULT_OVERDUE_REMINDER_TEMPLATE &&
      JSON.stringify(draftSnippets) === JSON.stringify(DEFAULT_OVERDUE_REMINDER_SNIPPETS)
    );
  }

  get overdueReminderPreviewText(): string {
    const sampleDoc1 = new DocumentRecord({
      id: 'preview_1',
      year: 2026,
      documentType: 'REVENUE',
      invoiceNumber: 'FS 168/2026',
      issuedOn: '2026-09-28',
      paymentDeadline: '2026-10-28',
      issuedTo: 'Stowarzyszenie ESN UKSW',
      issuedToTaxId: '1182192259',
      currency: 'PLN',
      grossAmount: 397.41,
      netAmount: 397.41
    });

    const sampleDocs: DocumentRecord[] = [sampleDoc1];
    if (this.overdueReminderPreviewMode === 'MULTIPLE') {
      sampleDocs.push(
        new DocumentRecord({
          id: 'preview_2',
          year: 2026,
          documentType: 'REVENUE',
          invoiceNumber: 'FS 194/2026',
          issuedOn: '2026-10-12',
          paymentDeadline: '2026-11-05',
          issuedTo: 'Uniwersytet Kardynała Stefana Wyszyńskiego',
          issuedToTaxId: '5250008389',
          currency: 'PLN',
          grossAmount: 1000,
          netAmount: 1000,
          paidAmount: 400
        })
      );
    }

    const titles = resolveLocalizedAppTitles(this.configurations);
    return buildOverduePaymentReminder({
      sectionName: 'ESN UKSW',
      docs: sampleDocs,
      matchTypeResolver: (doc) => (doc.id === 'preview_2' ? 'UNIVERSITY' : 'SECTION'),
      template: this.overdueReminderTemplateDraft,
      snippets: this.overdueReminderSnippetsDraft,
      graceDays: this.overdueReminderGraceDaysDraft,
      todayIso: getWarsawTodayIso(),
      appTitleEN: titles.en,
      appTitlePL: titles.pl,
      mySectionUrl: resolveMySectionPortalUrl()
    }).message;
  }

  async insertOverdueReminderPlaceholder(placeholder: string, textareaEl?: any): Promise<void> {
    if (!this.canModifyFinances()) return;
    const current = this.overdueReminderTemplateDraft || '';
    try {
      const nativeEl: HTMLTextAreaElement | undefined = textareaEl?.getInputElement
        ? await textareaEl.getInputElement()
        : undefined;
      if (nativeEl && typeof nativeEl.selectionStart === 'number') {
        const start = nativeEl.selectionStart;
        const end = typeof nativeEl.selectionEnd === 'number' ? nativeEl.selectionEnd : start;
        this.overdueReminderTemplateDraft =
          current.slice(0, start) + placeholder + current.slice(end);
        setTimeout(() => {
          nativeEl.focus();
          const nextPos = start + placeholder.length;
          nativeEl.setSelectionRange(nextPos, nextPos);
        }, 0);
        return;
      }
    } catch {
      // Fallback to append below
    }
    const needsSpace = current.length > 0 && !/\s$/.test(current);
    this.overdueReminderTemplateDraft = current + (needsSpace ? ' ' : '') + placeholder;
  }

  async saveOverdueReminderSettings(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations) return;
    const daysRaw = Number(this.overdueReminderGraceDaysDraft);
    const graceDays = Number.isFinite(daysRaw) && daysRaw >= 0 ? Math.floor(daysRaw) : -1;
    if (graceDays < 0 || graceDays > 365) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_REMINDER_INVALID_DAYS'),
        duration: 2800,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const template = this.overdueReminderTemplateDraft || '';
    if (!template.trim()) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.FINANCES_REMINDER_EMPTY_TEMPLATE'),
        duration: 2800,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const normalizedSnippets = normalizeOverdueReminderSnippets(this.overdueReminderSnippetsDraft);
    this.overdueReminderSnippetsDraft = normalizedSnippets;
    const updated = new Configurations(this.configurations);
    if (!updated.financesConfig) updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
    updated.financesConfig.overdueReminderGraceDays = graceDays;
    updated.financesConfig.overdueReminderTemplate = template;
    updated.financesConfig.overdueReminderSnippets = normalizedSnippets;
    this.configurations.financesConfig.overdueReminderGraceDays = graceDays;
    this.configurations.financesConfig.overdueReminderTemplate = template;
    this.configurations.financesConfig.overdueReminderSnippets = { ...normalizedSnippets };
    await this.updateConfigurations(updated);
  }

  async resetOverdueReminderSettings(): Promise<void> {
    if (!this.canModifyFinances() || !this.configurations) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.FINANCES_REMINDER_RESET_CONFIRM_TITLE'),
      message: this.translate.instant('CONFIGURATIONS.FINANCES_REMINDER_RESET_CONFIRM_MSG'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.RESET'),
          role: 'destructive',
          handler: async () => {
            this.overdueReminderGraceDaysDraft = DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
            this.overdueReminderTemplateDraft = DEFAULT_OVERDUE_REMINDER_TEMPLATE;
            this.overdueReminderSnippetsDraft = { ...DEFAULT_OVERDUE_REMINDER_SNIPPETS };
            const updated = new Configurations(this.configurations);
            if (!updated.financesConfig) {
              updated.financesConfig = { ...DEFAULT_FINANCES_CONFIGURATIONS };
            }
            updated.financesConfig.overdueReminderGraceDays = DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
            updated.financesConfig.overdueReminderTemplate = DEFAULT_OVERDUE_REMINDER_TEMPLATE;
            updated.financesConfig.overdueReminderSnippets = { ...DEFAULT_OVERDUE_REMINDER_SNIPPETS };
            this.configurations.financesConfig.overdueReminderGraceDays = DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;
            this.configurations.financesConfig.overdueReminderTemplate = DEFAULT_OVERDUE_REMINDER_TEMPLATE;
            this.configurations.financesConfig.overdueReminderSnippets = { ...DEFAULT_OVERDUE_REMINDER_SNIPPETS };
            await this.updateConfigurations(updated);
          }
        }
      ]
    });
    await alert.present();
  }

  // --- Predefined Position & Source of Funding Presets ---

  getFieldPresets(kind: 'position' | 'sourceOfFunding'): FieldPresetOption[] {
    const reqCfg = this.configurations?.requestsConfig;
    if (!reqCfg) return [];
    const list = kind === 'position' ? reqCfg.positionPresets : reqCfg.sourceOfFundingPresets;
    return Array.isArray(list) ? list : [];
  }

  trackByPresetId(_index: number, item: FieldPresetOption): string {
    return item.id;
  }

  getPresetPrimaryLabel(preset: FieldPresetOption): string {
    return resolveFieldPresetLabel(preset?.label, this.translate.currentLang || 'pl');
  }

  getPresetSecondaryLabel(preset: FieldPresetOption): string {
    const pl = (preset?.label?.pl || '').trim();
    const en = (preset?.label?.en || '').trim();
    const isEn = String(this.translate.currentLang || 'pl').toLowerCase().startsWith('en');
    if (isEn) {
      return pl ? `PL: ${pl}` : this.translate.instant('CONFIGURATIONS.PRESET_FALLBACK_PL_TO_EN');
    }
    return en ? `EN: ${en}` : this.translate.instant('CONFIGURATIONS.PRESET_FALLBACK_EN_TO_PL');
  }

  getPresetRulesSummary(preset: FieldPresetOption): string {
    const posPrefix = this.translate.instant('CONFIGURATIONS.PRESET_SUMMARY_POSITION_PREFIX');
    const posLabels = (preset?.positionPresetIds || [])
      .map(id => {
        const pos = this.getFieldPresets('position').find(p => p.id === id);
        return pos ? `${posPrefix}: ${this.getPresetPrimaryLabel(pos)}` : `${posPrefix}: ${id}`;
      })
      .filter(Boolean);
    const roles = (preset?.rolePatterns || []).map(r => r.trim()).filter(Boolean);
    const users = (preset?.usernames || []).map(u => u.trim()).filter(Boolean);
    const all = [...posLabels, ...roles, ...users];
    if (all.length === 0) {
      return this.translate.instant('CONFIGURATIONS.PRESET_NO_RULES');
    }
    if (all.length <= 4) {
      return all.join(' · ');
    }
    return `${all.slice(0, 4).join(' · ')} (+${all.length - 4})`;
  }

  getPresetLinkedPositionWarning(preset: FieldPresetOption): { key: string; color: 'warning' | 'danger' } | null {
    if (!preset || preset.visibility !== 'RESTRICTED') return null;
    const ids = preset.positionPresetIds || [];
    if (ids.length === 0) return null;
    const allPositions = this.getFieldPresets('position');
    const hasMissing = ids.some(id => !allPositions.some(p => p.id === id));
    if (hasMissing) {
      return { key: 'CONFIGURATIONS.PRESET_MISSING_POSITION_BADGE', color: 'danger' };
    }
    const hasHidden = ids.some(id => {
      const pos = allPositions.find(p => p.id === id);
      return Boolean(pos && !pos.enabled);
    });
    if (hasHidden) {
      return { key: 'CONFIGURATIONS.PRESET_LINKED_POSITION_HIDDEN_BADGE', color: 'warning' };
    }
    const hasPublic = ids.some(id => {
      const pos = allPositions.find(p => p.id === id);
      return Boolean(pos && pos.visibility === 'PUBLIC');
    });
    if (hasPublic) {
      return { key: 'CONFIGURATIONS.PRESET_LINKED_POSITION_PUBLIC_BADGE', color: 'warning' };
    }
    return null;
  }

  private canReadUsersDirectoryForPresets(): boolean {
    const user = this.app.currentUser;
    if (!user || user.isGuest) return false;
    return Boolean(
      user.isAdministrator ||
        user.isAuditor ||
        user.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.ROLES)
    );
  }

  async openFieldPresetModal(kind: 'position' | 'sourceOfFunding', existing?: FieldPresetOption): Promise<void> {
    if (!this.canModifyRequestsConfig()) return;

    if (this.canReadUsersDirectoryForPresets() && this.usersList.length === 0) {
      await this.loadUsers().catch(() => {});
    }

    const modal = await this.modalCtrl.create({
      component: FieldPresetEditorModalComponent,
      componentProps: {
        kind,
        preset: existing
          ? {
              ...existing,
              label: { ...(existing.label || { pl: '', en: '' }) },
              rolePatterns: existing.rolePatterns ? [...existing.rolePatterns] : undefined,
              usernames: existing.usernames ? [...existing.usernames] : undefined,
              positionPresetIds: existing.positionPresetIds ? [...existing.positionPresetIds] : undefined
            }
          : undefined,
        existingPresets: this.getFieldPresets(kind),
        positionPresets: kind === 'sourceOfFunding' ? this.getFieldPresets('position') : [],
        roleOptions: this.getActiveOAuthRoleOptions(),
        allUsers: this.canReadUsersDirectoryForPresets() ? this.allDirectoryUsers : []
      }
    });
    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (!data?.preset) return;

    const updated = new Configurations(this.configurations);
    const key = kind === 'position' ? 'positionPresets' : 'sourceOfFundingPresets';
    const current = Array.isArray(updated.requestsConfig[key]) ? [...updated.requestsConfig[key]!] : [];
    const idx = current.findIndex(item => item.id === data.preset.id);
    if (idx >= 0) {
      current[idx] = data.preset;
    } else {
      current.push(data.preset);
    }
    updated.requestsConfig[key] = current;
    this.configurations.requestsConfig[key] = [...current];
    await this.updateConfigurations(updated);
  }

  async toggleFieldPreset(
    kind: 'position' | 'sourceOfFunding',
    preset: FieldPresetOption,
    enabled: boolean,
    event?: any
  ): Promise<void> {
    if (!this.canModifyRequestsConfig()) return;
    if (preset.enabled === enabled) return;

    if (enabled && preset.visibility === 'RESTRICTED') {
      const hasRoles = (preset.rolePatterns || []).length > 0;
      const hasUsers = (preset.usernames || []).length > 0;
      const hasLinkedPos =
        kind === 'sourceOfFunding' && (preset.positionPresetIds || []).length > 0;
      if (!hasRoles && !hasUsers && !hasLinkedPos) {
        if (event?.target) {
          event.target.checked = false;
        }
        const toast = await this.toastCtrl.create({
          message: this.translate.instant(
            kind === 'sourceOfFunding'
              ? 'CONFIGURATIONS.PRESET_RULES_REQUIRED_FUNDING'
              : 'CONFIGURATIONS.PRESET_RULES_REQUIRED'
          ),
          duration: 3500,
          color: 'warning'
        });
        await toast.present();
        return;
      }
    }

    const updated = new Configurations(this.configurations);
    const key = kind === 'position' ? 'positionPresets' : 'sourceOfFundingPresets';
    const current = Array.isArray(updated.requestsConfig[key]) ? [...updated.requestsConfig[key]!] : [];
    const idx = current.findIndex(item => item.id === preset.id);
    if (idx < 0) return;

    current[idx] = { ...current[idx], enabled };
    updated.requestsConfig[key] = current;
    this.configurations.requestsConfig[key] = [...current];
    await this.updateConfigurations(updated);
  }

  async deleteFieldPreset(kind: 'position' | 'sourceOfFunding', preset: FieldPresetOption): Promise<void> {
    if (!this.canModifyRequestsConfig()) return;
    const label = this.getPresetPrimaryLabel(preset);

    const linkedFunding =
      kind === 'position'
        ? this.getFieldPresets('sourceOfFunding').filter(f =>
            (f.positionPresetIds || []).includes(preset.id)
          )
        : [];

    const blockingFunding = linkedFunding.filter(f => {
      if (f.visibility !== 'RESTRICTED' || !f.enabled) return false;
      const remainingRoles = (f.rolePatterns || []).length;
      const remainingUsers = (f.usernames || []).length;
      const remainingPositions = (f.positionPresetIds || []).filter(id => id !== preset.id).length;
      return remainingRoles === 0 && remainingUsers === 0 && remainingPositions === 0;
    });

    if (blockingFunding.length > 0) {
      const names = blockingFunding.map(f => this.getPresetPrimaryLabel(f)).join(', ');
      const buttons: any[] = [{ text: this.translate.instant('COMMON.OK'), role: 'cancel' }];
      if (preset.enabled) {
        buttons.unshift({
          text: this.translate.instant('CONFIGURATIONS.PRESET_HIDE_INSTEAD'),
          handler: async () => {
            await this.toggleFieldPreset(kind, preset, false);
          }
        });
      }
      const blockedAlert = await this.alertCtrl.create({
        header: this.translate.instant('CONFIGURATIONS.PRESET_DELETE_BLOCKED_TITLE'),
        message: this.translate.instant('CONFIGURATIONS.PRESET_DELETE_BLOCKED_MSG', {
          name: label,
          sources: names
        }),
        buttons
      });
      await blockedAlert.present();
      return;
    }

    const buttons: any[] = [{ text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' }];
    if (preset.enabled) {
      buttons.push({
        text: this.translate.instant('CONFIGURATIONS.PRESET_HIDE_INSTEAD'),
        handler: async () => {
          await this.toggleFieldPreset(kind, preset, false);
        }
      });
    }
    buttons.push({
      text: this.translate.instant('COMMON.DELETE'),
      role: 'destructive',
      handler: async () => {
        const updated = new Configurations(this.configurations);
        const key = kind === 'position' ? 'positionPresets' : 'sourceOfFundingPresets';
        const next = (updated.requestsConfig[key] || []).filter(item => item.id !== preset.id);
        updated.requestsConfig[key] = next;
        this.configurations.requestsConfig[key] = [...next];

        if (kind === 'position' && linkedFunding.length > 0 && Array.isArray(updated.requestsConfig.sourceOfFundingPresets)) {
          const nextFunding = updated.requestsConfig.sourceOfFundingPresets.map(f => {
            if (!(f.positionPresetIds || []).includes(preset.id)) return f;
            return {
              ...f,
              positionPresetIds: (f.positionPresetIds || []).filter(id => id !== preset.id)
            };
          });
          updated.requestsConfig.sourceOfFundingPresets = nextFunding;
          this.configurations.requestsConfig.sourceOfFundingPresets = [...nextFunding];
        }

        await this.updateConfigurations(updated);
      }
    });

    const confirmMessage =
      linkedFunding.length > 0
        ? this.translate.instant('CONFIGURATIONS.PRESET_DELETE_UNLINK_CONFIRM', {
            name: label,
            sources: linkedFunding.map(f => this.getPresetPrimaryLabel(f)).join(', ')
          })
        : this.translate.instant('CONFIGURATIONS.PRESET_DELETE_CONFIRM', { name: label });

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('CONFIGURATIONS.PRESET_DELETE_TITLE'),
      message: confirmMessage,
      buttons
    });
    await alert.present();
  }

  async reorderFieldPresets(kind: 'position' | 'sourceOfFunding', event: any): Promise<void> {
    const key = kind === 'position' ? 'positionPresets' : 'sourceOfFundingPresets';
    const current = [...this.getFieldPresets(kind)];
    const reordered = event.detail.complete(current) as FieldPresetOption[];
    if (!this.canModifyRequestsConfig()) return;

    const updated = new Configurations(this.configurations);
    updated.requestsConfig[key] = reordered;
    this.configurations.requestsConfig[key] = [...reordered];
    await this.updateConfigurations(updated);
  }

  // ===========================================================================
  // OVERVIEW HUB (MAIN MENU)
  // ===========================================================================

  private readonly overviewShortcutsCatalog: ConfigOverviewShortcut[] = [
    {
      section: 'GUESTS',
      anchorId: 'cfg-anchor-guests-policy',
      labelKey: 'CONFIGURATIONS.GUEST_ACCESS_TITLE',
      keywords: 'guest access goscinny gosc bez logowania wygasanie link'
    },
    {
      section: 'GUESTS',
      anchorId: 'cfg-anchor-guests-invitations',
      labelKey: 'CONFIGURATIONS.GUEST_INVITATIONS',
      keywords: 'guest invites linki zaproszenia goscinne token generator'
    },
    {
      section: 'USERS',
      anchorId: 'cfg-anchor-users-directory',
      labelKey: 'CONFIGURATIONS.USERS_DIRECTORY_TITLE',
      keywords: 'users uzytkownicy konta directory zawieszeni blokada konto bankowe iban'
    },
    {
      section: 'ROLES',
      anchorId: 'cfg-anchor-roles-admins',
      labelKey: 'CONFIGURATIONS.ADMINISTRATORS',
      keywords: 'roles role administratorzy menedzerowie audytorzy uprawnienia'
    },
    {
      section: 'ROLES',
      anchorId: 'cfg-anchor-roles-custom',
      labelKey: 'CONFIGURATIONS.CUSTOM_ROLES',
      keywords: 'custom roles wlasne uprawnienia'
    },
    {
      section: 'ROLES',
      anchorId: 'cfg-anchor-roles-auto',
      labelKey: 'CONFIGURATIONS.AUTOMATIC_ROLE_ASSIGNMENTS',
      keywords: 'oauth esn accounts mapowanie automatyczne role'
    },
    {
      section: 'RESOURCES',
      anchorId: 'cfg-anchor-resources-rules',
      labelKey: 'CONFIGURATIONS.RESOURCES_TITLE',
      keywords: 'zasoby regulamin uchwala delegacja wzor instrukcja pdf xlsx'
    },
    {
      section: 'TEMPLATES',
      anchorId: 'cfg-anchor-templates-ses',
      labelKey: 'CONFIGURATIONS.EMAIL_TEMPLATES',
      keywords: 'szablony email ses powiadomienia maile'
    },
    {
      section: 'EXPORTS',
      anchorId: 'cfg-anchor-exports-entity',
      exportSubtab: 'DOCUMENTS',
      labelKey: 'CONFIGURATIONS.EXPORTS_DOC_ENTITY_TITLE',
      keywords: 'eksport dokumentow podmiot nip stopka pdf'
    },
    {
      section: 'EXPORTS',
      anchorId: 'cfg-anchor-exports-csv',
      exportSubtab: 'REQUESTS',
      labelKey: 'CONFIGURATIONS.EXPORTS_FORMAT_TITLE',
      keywords: 'csv eksport separator kolumny kodowanie'
    },
    {
      section: 'EXPORTS',
      anchorId: 'cfg-anchor-exports-bank',
      exportSubtab: 'BANK',
      labelKey: 'CONFIGURATIONS.BANK_EXPORT_TITLE',
      keywords: 'przelewy bankowe paczka txt erste tytul przelewu'
    },
    {
      section: 'REQUESTS',
      anchorId: 'cfg-anchor-requests-general',
      labelKey: 'CONFIGURATIONS.REQUESTS_MODULE_SETTINGS_TITLE',
      keywords: 'wnioski limity dokumenty kwota presety stanowiska zrodlo finansowania'
    },
    {
      section: 'REQUESTS',
      anchorId: 'cfg-anchor-requests-positions',
      labelKey: 'CONFIGURATIONS.POSITION_PRESETS_TITLE',
      keywords: 'stanowiska presety role wnioski'
    },
    {
      section: 'REQUESTS',
      anchorId: 'cfg-anchor-requests-funding',
      labelKey: 'CONFIGURATIONS.FUNDING_PRESETS_TITLE',
      keywords: 'zrodlo finansowania presety wnioski'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-general',
      labelKey: 'CONFIGURATIONS.FINANCES_GENERAL_TITLE',
      keywords: 'finanse pierwszy rok netto brutto format liczb pogotowie kasa csv'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-year',
      labelKey: 'CONFIGURATIONS.FINANCES_YEAR_SCOPE_TITLE',
      keywords: 'rok obrachunkowy zmiana roku finanse'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-opening',
      labelKey: 'CONFIGURATIONS.FINANCES_OPENING_BALANCES_TITLE',
      keywords: 'bilans otwarcia saldo poczatkowe pln eur nbp lokaty kasa nadwyzka sekcje'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-closure',
      labelKey: 'CONFIGURATIONS.FINANCES_YEAR_CLOSURE_TITLE',
      keywords: 'zamkniecie roku archiwum sprawozdanie uchwala pakiet audytorski'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-ksef',
      labelKey: 'CONFIGURATIONS.FINANCES_KSEF_TITLE',
      keywords: 'ksef faktury certyfikat token nip synchronizacja mf'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-reminders',
      labelKey: 'CONFIGURATIONS.FINANCES_REMINDER_TITLE',
      keywords: 'przypomnienia zalegle faktury platnosci email'
    },
    {
      section: 'FINANCES',
      anchorId: 'cfg-anchor-finances-order',
      labelKey: 'CONFIGURATIONS.FINANCES_SUBTABS_ORDER_TITLE',
      keywords: 'kolejnosc zakladek finanse'
    },
    {
      section: 'SECTION_PORTAL',
      anchorId: 'cfg-anchor-section-portal',
      labelKey: 'CONFIGURATIONS.SECTION_PORTAL_TITLE',
      keywords: 'moja sekcja portal widocznosc role lokalne'
    },
    {
      section: 'BUDGET_PORTAL',
      anchorId: 'cfg-anchor-budget-portal',
      labelKey: 'CONFIGURATIONS.BUDGET_PORTAL_TITLE',
      keywords: 'moj budzet sub-budzety portal widocznosc role'
    },
    {
      section: 'OPTIONS',
      anchorId: 'cfg-anchor-options-display',
      labelKey: 'CONFIGURATIONS.DISPLAY_OPTIONS',
      keywords: 'jezyk format daty strefa czasowa branding logo nazwa aplikacji'
    },
    {
      section: 'OPTIONS',
      anchorId: 'cfg-anchor-options-lock',
      labelKey: 'CONFIGURATIONS.APP_LOCK_SECTION',
      keywords: 'blokada aplikacji serwisowa maintenance zamknij dostep'
    },
    {
      section: 'OPTIONS',
      anchorId: 'cfg-anchor-options-order',
      labelKey: 'CONFIGURATIONS.PAGE_SECTIONS_ORDER',
      keywords: 'kolejnosc zakladek konfiguracji'
    },
    {
      section: 'LOGS',
      anchorId: 'cfg-anchor-logs',
      labelKey: 'CONFIGURATIONS.PAGE_SECTIONS.LOGS',
      keywords: 'logi audyt bezpieczenstwo retencja dni zdarzenia'
    }
  ];

  clearOverviewSearch(): void {
    this.overviewSearchQuery = '';
  }

  async navigateFromOverview(
    section: ConfigurationPageSection,
    options?: { anchorId?: string; exportSubtab?: 'DOCUMENTS' | 'REQUESTS' | 'BANK' }
  ): Promise<void> {
    if (!this.canAccessPageSection(section)) return;
    if (section === 'EXPORTS' && options?.exportSubtab) {
      this.exportSubtab = options.exportSubtab;
    }
    this.pageSection = section;
    const sectionLoadPromise = this.onPageSectionChange(section);

    if (options?.anchorId) {
      const targetId = options.anchorId;
      if (this.highlightAnchorTimer) {
        clearTimeout(this.highlightAnchorTimer);
      }

      const scrollToAnchor = async (durationMs: number): Promise<boolean> => {
        const el = document.getElementById(targetId);
        if (!el) return false;
        if (this.content) {
          const scrollEl = await this.content.getScrollElement();
          const elRect = el.getBoundingClientRect();
          const scrollRect = scrollEl.getBoundingClientRect();
          const targetY = Math.max(0, elRect.top - scrollRect.top + scrollEl.scrollTop - 16);
          await this.content.scrollToPoint(0, targetY, durationMs);
        } else {
          el.scrollIntoView({ behavior: durationMs > 0 ? 'smooth' : 'auto', block: 'start' });
        }
        return true;
      };

      // Initial scroll once Angular renders the section
      await new Promise<void>(resolve => setTimeout(resolve, 60));
      if (this.pageSection !== section) return;
      await scrollToAnchor(220);

      // Re-align after async content above the anchor settles (e.g. Opening Balances / KSeF in Finances)
      await sectionLoadPromise.catch(() => {});
      if (this.pageSection !== section) return;
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      if (this.pageSection !== section) return;

      const aligned = await scrollToAnchor(240);
      if (aligned) {
        this.highlightedConfigAnchorId = targetId;
        this.highlightAnchorTimer = setTimeout(() => {
          if (this.highlightedConfigAnchorId === targetId) {
            this.highlightedConfigAnchorId = null;
          }
        }, 1800);
      }
    }
  }

  private getOverviewSectionMeta(section: ConfigurationPageSection): Omit<ConfigOverviewTile, 'pills'> {
    switch (section) {
      case 'GUESTS':
        return {
          section,
          icon: 'person-add-outline',
          color: 'cyan',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.GUESTS',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_GUESTS',
          keywords: 'guest gosc dostep goscinny linki zaproszenia wygasanie'
        };
      case 'USERS':
        return {
          section,
          icon: 'people-outline',
          color: 'indigo',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.USERS',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_USERS',
          keywords: 'users uzytkownicy katalog konta blokada iban'
        };
      case 'ROLES':
        return {
          section,
          icon: 'shield-checkmark-outline',
          color: 'amber',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.ROLES',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_ROLES',
          keywords: 'roles role administratorzy menedzerowie audytorzy uprawnienia oauth'
        };
      case 'FINANCES':
        return {
          section,
          icon: 'wallet-outline',
          color: 'emerald',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.FINANCES',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_FINANCES',
          keywords: 'finanse bilans zamkniecie roku sprawozdania ksef kasa przypomnienia'
        };
      case 'REQUESTS':
        return {
          section,
          icon: 'document-text-outline',
          color: 'cyan',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.REQUESTS',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_REQUESTS',
          keywords: 'wnioski limity dokumenty presety stanowiska zrodlo finansowania'
        };
      case 'EXPORTS':
        return {
          section,
          icon: 'download-outline',
          color: 'slate',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.EXPORTS',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_EXPORTS',
          keywords: 'eksporty csv pdf stopka nip przelewy bankowe erste txt'
        };
      case 'SECTION_PORTAL':
        return {
          section,
          icon: 'business-outline',
          color: 'indigo',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.SECTION_PORTAL',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_SECTION_PORTAL',
          keywords: 'moja sekcja portal widocznosc role lokalne'
        };
      case 'BUDGET_PORTAL':
        return {
          section,
          icon: 'pie-chart-outline',
          color: 'pink',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.BUDGET_PORTAL',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_BUDGET_PORTAL',
          keywords: 'moj budzet sub-budzety portal widocznosc role'
        };
      case 'TEMPLATES':
        return {
          section,
          icon: 'mail-outline',
          color: 'cyan',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.TEMPLATES',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_TEMPLATES',
          keywords: 'szablony ses email powiadomienia'
        };
      case 'RESOURCES':
        return {
          section,
          icon: 'folder-open-outline',
          color: 'amber',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.RESOURCES',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_RESOURCES',
          keywords: 'zasoby regulamin uchwala delegacja wzory pliki'
        };
      case 'OPTIONS':
        return {
          section,
          icon: 'options-outline',
          color: 'slate',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.OPTIONS',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_OPTIONS',
          keywords: 'opcje blokada aplikacji logo branding strefa czasowa kolejnosc'
        };
      case 'LOGS':
      default:
        return {
          section: 'LOGS',
          icon: 'terminal-outline',
          color: 'indigo',
          titleKey: 'CONFIGURATIONS.PAGE_SECTIONS.LOGS',
          descKey: 'CONFIGURATIONS.OVERVIEW.DESC_LOGS',
          keywords: 'logi audyt bezpieczenstwo retencja dni'
        };
    }
  }

  getOverviewStatusPills(section: ConfigurationPageSection): ConfigOverviewPill[] {
    const cfg = this.configurations;
    if (!cfg) return [];

    switch (section) {
      case 'GUESTS': {
        const enabled = Boolean(cfg.guestAccessEnabled);
        const activeCount = (cfg.guestInvitations || []).filter(inv => this.getGuestStatus(inv) === 'ACTIVE').length;
        return [
          {
            text: this.translate.instant(enabled ? 'CONFIGURATIONS.OVERVIEW.PILL_ENABLED' : 'CONFIGURATIONS.OVERVIEW.PILL_DISABLED'),
            tone: enabled ? 'ok' : 'neutral',
            dot: true
          },
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_ACTIVE_LINKS', { count: activeCount }),
            tone: 'info'
          }
        ];
      }
      case 'USERS': {
        const blockedCount = (cfg.blockedUserIds || []).length;
        const pills: ConfigOverviewPill[] = [];
        if (this.usersList.length > 0) {
          const activeUsers = this.usersList.filter(u => !this.isGuestUser(u) && !this.isUserSuspended(u)).length;
          pills.push({
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_USERS_COUNT', { count: activeUsers }),
            tone: 'info'
          });
        } else {
          pills.push({
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_DIRECTORY'),
            tone: 'neutral'
          });
        }
        if (blockedCount > 0) {
          pills.push({
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_BLOCKED_COUNT', { count: blockedCount }),
            tone: 'warn'
          });
        }
        return pills;
      }
      case 'ROLES': {
        const globalCount =
          (cfg.administratorsIds || []).length +
          (cfg.managersIds || []).length +
          (cfg.auditorsIds || []).length;
        const customCount = (cfg.customRoles || []).length;
        const autoCount = (cfg.automaticRoleAssignments || []).reduce(
          (sum, a) => sum + (a?.extendedRolePatterns?.length || 0),
          0
        );
        return [
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_GLOBAL_ROLES', { count: globalCount }),
            tone: 'info'
          },
          ...(autoCount > 0
            ? [{
                text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_AUTO_RULES', { count: autoCount }),
                tone: 'info' as const
              }]
            : []),
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_CUSTOM_ROLES', { count: customCount }),
            tone: 'info'
          }
        ];
      }
      case 'FINANCES': {
        const activeYr = this.selectedOpeningBalanceYear || this.financesStateService.activeYear || new Date().getFullYear();
        const isClosed = Boolean(cfg.financesConfig?.closedYears?.[String(activeYr)]?.isClosed);
        const calcMode = cfg.financesConfig?.budgetExecutionCalculationMode === 'GROSS'
          ? this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_MODE_GROSS')
          : this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_MODE_NET');
        const pills: ConfigOverviewPill[] = [
          {
            text: this.translate.instant(
              isClosed ? 'CONFIGURATIONS.OVERVIEW.PILL_YEAR_CLOSED' : 'CONFIGURATIONS.OVERVIEW.PILL_YEAR_OPEN',
              { year: activeYr }
            ),
            tone: isClosed ? 'warn' : 'ok',
            dot: true
          },
          { text: calcMode, tone: 'info' }
        ];
        if (this.canReadKsef()) {
          if (this.ksefConfigLoaded && cfg.financesConfig?.ksefConfig) {
            const ksef = cfg.financesConfig.ksefConfig;
            pills.push({
              text: ksef.enabled
                ? this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_KSEF_ON', { env: ksef.environment || 'PROD' })
                : this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_KSEF_OFF'),
              tone: ksef.enabled ? 'info' : 'neutral',
              dot: ksef.enabled
            });
          } else if (this.ksefStatusLoading) {
            pills.push({
              text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_KSEF_LOADING'),
              tone: 'neutral'
            });
          }
        }
        return pills;
      }
      case 'REQUESTS': {
        const posCount = (cfg.requestsConfig?.positionPresets || []).filter(p => p.enabled !== false).length;
        const fundCount = (cfg.requestsConfig?.sourceOfFundingPresets || []).filter(p => p.enabled !== false).length;
        return [
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_POSITIONS_COUNT', { count: posCount }),
            tone: 'info'
          },
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_FUNDING_COUNT', { count: fundCount }),
            tone: 'info'
          }
        ];
      }
      case 'EXPORTS': {
        const delim = cfg.csvExportSettings?.delimiter === ',' ? ',' : ';';
        const dateFmt = cfg.dateFormat || 'DD.MM.YYYY';
        return [
          { text: `CSV: "${delim}"`, tone: 'neutral' },
          { text: dateFmt, tone: 'neutral' }
        ];
      }
      case 'SECTION_PORTAL': {
        const enabled = Boolean(cfg.sectionPortalConfig?.enabled);
        return [
          {
            text: this.translate.instant(enabled ? 'CONFIGURATIONS.OVERVIEW.PILL_TAB_VISIBLE' : 'CONFIGURATIONS.OVERVIEW.PILL_TAB_HIDDEN'),
            tone: enabled ? 'ok' : 'neutral',
            dot: true
          }
        ];
      }
      case 'BUDGET_PORTAL': {
        const enabled = Boolean(cfg.budgetPortalConfig?.enabled);
        return [
          {
            text: this.translate.instant(enabled ? 'CONFIGURATIONS.OVERVIEW.PILL_TAB_VISIBLE' : 'CONFIGURATIONS.OVERVIEW.PILL_TAB_HIDDEN'),
            tone: enabled ? 'ok' : 'neutral',
            dot: true
          }
        ];
      }
      case 'TEMPLATES': {
        const count = Object.values(EmailTemplateTypes).length;
        return [
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_TEMPLATES_COUNT', { count }),
            tone: 'info'
          }
        ];
      }
      case 'RESOURCES': {
        const plRule = typeof cfg.rulesFileURL === 'string' ? cfg.rulesFileURL : cfg.rulesFileURL?.pl;
        const enRule = typeof cfg.rulesFileURL === 'string' ? cfg.rulesFileURL : cfg.rulesFileURL?.en;
        const ready = [
          plRule,
          enRule,
          cfg.delegationSettlementSheetURL,
          cfg.delegationInstructionsURL
        ].filter(u => Boolean(String(u || '').trim())).length;
        return [
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_RESOURCES_READY', { ready, total: 4 }),
            tone: ready === 4 ? 'ok' : 'warn'
          }
        ];
      }
      case 'OPTIONS': {
        const locked = Boolean(cfg.appLocked);
        return [
          {
            text: this.translate.instant(locked ? 'CONFIGURATIONS.OVERVIEW.PILL_APP_LOCKED' : 'CONFIGURATIONS.OVERVIEW.PILL_APP_ACTIVE'),
            tone: locked ? 'warn' : 'ok',
            dot: true
          },
          {
            text: cfg.timezone || 'Europe/Warsaw',
            tone: 'neutral'
          }
        ];
      }
      case 'LOGS': {
        const auditDays = cfg.logsConfig?.auditRetentionDays ?? 730;
        return [
          {
            text: this.translate.instant('CONFIGURATIONS.OVERVIEW.PILL_LOGS_RETENTION', { days: auditDays }),
            tone: 'neutral'
          }
        ];
      }
      default:
        return [];
    }
  }

  getOverviewGroups(): ConfigOverviewGroup[] {
    const queryNorm = normalizeSearchText(this.overviewSearchQuery || '');
    const groupDefs: Array<{
      id: ConfigOverviewGroup['id'];
      titleKey: string;
      sections: ConfigurationPageSection[];
    }> = [
      { id: 'ACCESS', titleKey: 'CONFIGURATIONS.OVERVIEW.GROUP_ACCESS', sections: ['USERS', 'ROLES', 'GUESTS'] },
      { id: 'FINANCES_GROUP', titleKey: 'CONFIGURATIONS.OVERVIEW.GROUP_FINANCES', sections: ['REQUESTS', 'FINANCES', 'EXPORTS'] },
      { id: 'PORTALS_COMM', titleKey: 'CONFIGURATIONS.OVERVIEW.GROUP_PORTALS', sections: ['TEMPLATES', 'RESOURCES'] },
      { id: 'MODULES', titleKey: 'CONFIGURATIONS.OVERVIEW.GROUP_MODULES', sections: ['SECTION_PORTAL', 'BUDGET_PORTAL'] },
      { id: 'SYSTEM', titleKey: 'CONFIGURATIONS.OVERVIEW.GROUP_SYSTEM', sections: ['OPTIONS', 'LOGS'] }
    ];

    const groups: ConfigOverviewGroup[] = [];
    for (const def of groupDefs) {
      const tiles: ConfigOverviewTile[] = [];
      for (const sec of def.sections) {
        if (!this.canAccessPageSection(sec)) continue;
        const meta = this.getOverviewSectionMeta(sec);
        const pills = this.getOverviewStatusPills(sec);

        if (queryNorm) {
          const titleText = this.translate.instant(meta.titleKey);
          const descText = this.translate.instant(meta.descKey);
          const shortcutsText = this.overviewShortcutsCatalog
            .filter(s => s.section === sec)
            .map(s => `${this.translate.instant(s.labelKey)} ${s.keywords}`)
            .join(' ');
          const haystack = normalizeSearchText(
            `${titleText} ${descText} ${meta.keywords} ${shortcutsText} ${pills.map(p => p.text).join(' ')}`
          );
          if (!haystack.includes(queryNorm)) continue;
        }

        tiles.push({ ...meta, pills });
      }
      if (tiles.length > 0) {
        groups.push({ id: def.id, titleKey: def.titleKey, tiles });
      }
    }
    return groups;
  }

  getOverviewMatchedShortcuts(): Array<{
    section: ConfigurationPageSection;
    sectionTitleKey: string;
    labelKey: string;
    anchorId?: string;
    exportSubtab?: 'DOCUMENTS' | 'REQUESTS' | 'BANK';
  }> {
    const queryNorm = normalizeSearchText(this.overviewSearchQuery || '');
    if (!queryNorm) return [];

    const results: Array<{
      section: ConfigurationPageSection;
      sectionTitleKey: string;
      labelKey: string;
      anchorId?: string;
      exportSubtab?: 'DOCUMENTS' | 'REQUESTS' | 'BANK';
    }> = [];

    for (const item of this.overviewShortcutsCatalog) {
      if (!this.canAccessPageSection(item.section)) continue;
      const secMeta = this.getOverviewSectionMeta(item.section);
      const labelText = this.translate.instant(item.labelKey);
      const secTitleText = this.translate.instant(secMeta.titleKey);
      const haystack = normalizeSearchText(`${labelText} ${secTitleText} ${item.keywords}`);
      if (haystack.includes(queryNorm)) {
        results.push({
          section: item.section,
          sectionTitleKey: secMeta.titleKey,
          labelKey: item.labelKey,
          anchorId: item.anchorId,
          exportSubtab: item.exportSubtab
        });
      }
      if (results.length >= 8) break;
    }
    return results;
  }
}
