import { ApplicationRef, Injectable } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { Storage } from '@ionic/storage-angular';
import { BehaviorSubject, Observable } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { ActivatedRouteSnapshot, NavigationEnd, NavigationExtras, Router } from '@angular/router';
import { AlertController, ToastController } from '@ionic/angular';
import { IDEAApiService } from '@idea-ionic/common';

import { environment as env } from '@env';
import {
  buildUserBankDetailsFromAccounts,
  normalizeUserBankDetails,
  User,
  UserDefaultBankDetails,
  UserSavedBankAccount
} from '@models/user.model';
import {
  ALL_APP_PERMISSIONS,
  BASE_AUDITOR_PERMISSIONS,
  Configurations,
  CustomRole,
  AppPermission,
  DateFormatOption,
  ExportPdfFooterMode,
  DEFAULT_MAX_FILE_UPLOAD_SIZE_MB,
  MAX_FILE_UPLOAD_SIZE_MB_MIN,
  MAX_FILE_UPLOAD_SIZE_MB_MAX
} from '@models/configurations.model';
import { formatDateOption, FormatDateOptions, clearDateFormatCache } from './utils/date-utils';
import { ConfigurationsService } from './tabs/configurations/configurations.service';

const TOKEN_KEY = 'auth_token';
const USER_KEY = 'auth_user';
const LANG_KEY = 'app_lang';
const THEME_PREFERENCE_STORAGE_KEY = 'themePreference';
const DEFAULT_BANK_KEY = 'user_default_bank';
const IMPERSONATION_ROLE_STORAGE_KEY = 'app_impersonation_role';
const IMPERSONATION_IGNORE_ASSIGNED_CONTEXTS_KEY = 'app_impersonation_ignore_assigned_contexts';
export const REQUESTS_STORAGE_KEY = 'financial_requests_list';
export const ALL_REQUESTS_STORAGE_KEY = 'financial_requests_all_list';
export const SEQUENCE_STORAGE_KEY = 'financial_requests_seq_';

const RETURN_URL_KEY = 'auth_return_url';

const APP_ICON_DEFAULT = 'assets/icons/icon.svg';
const ORGANISATION_LOGO_DEFAULT = 'assets/images/esn-poland-logo.png';

export type ThemePreference = 'auto' | 'dark' | 'light';
export type AccentColor = 'default' | 'cyan' | 'pink' | 'green' | 'orange' | 'darkBlue';
const ACCENT_COLOR_STORAGE_KEY = 'accentColor';

@Injectable({
  providedIn: 'root'
})
export class AppService {
  private _storage: Storage | null = null;
  private _ready = false;

  public get isReady(): boolean {
    return this._ready;
  }

  public configurations: Configurations = new Configurations({ PK: Configurations.PK });

  // Preview / Impersonation State
  public originalUser: User | null = null;
  public isImpersonating = false;
  public impersonatedRole = 'STANDARD_USER';
  public impersonatedPersonaTitle = '';
  public impersonationSessionId = 0;
  public ignoreAssignedContextsInPreview = false;

  public themePreference: ThemePreference = 'auto';
  public accentColor: AccentColor = 'default';
  private darkMode = false;
  private lastAccessTouchAt = 0;
  private readonly accessTouchThrottleMs = 5 * 60 * 1000;
  private pageTitleContext: {
    source: string;
    routePrefix?: string;
    labelKey?: string;
    rawLabel?: string;
    sectionKey?: string;
    year?: number;
  } | null = null;

  private userSubject = new BehaviorSubject<User | null>(null);
  public user$: Observable<User | null> = this.userSubject.asObservable();

  private tokenSubject = new BehaviorSubject<string | null>(null);
  public token$: Observable<string | null> = this.tokenSubject.asObservable();

  constructor(
    private storage: Storage,
    private translate: TranslateService,
    private titleService: Title,
    private router: Router,
    private alertCtrl: AlertController,
    private toastCtrl: ToastController,
    private api: IDEAApiService,
    private configurationsService: ConfigurationsService,
    private appRef: ApplicationRef
  ) {
    this.themePreference = this.loadStoredThemePreference();
    this.updateDarkMode();
    this.listenToSystemColorScheme();
    this.accentColor = this.loadStoredAccentColor();
    this.updateAccentColor();
    this.setupLockMonitoring();
    this.setupAccessTracking();

    this.translate.onLangChange.subscribe(() => {
      this.updateTitle();
      setTimeout(() => this.appRef.tick(), 0);
    });

    this.router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) {
        this.syncRouteTitleFromRouter();
      }
    });
  }

  public notifyNumberFormatChanged(): void {
    setTimeout(() => this.appRef.tick(), 0);
  }

  public notifyDateFormatChanged(): void {
    clearDateFormatCache();
    setTimeout(() => this.appRef.tick(), 0);
  }

  public get dateFormat(): DateFormatOption {
    return this.configurations?.dateFormat || 'DD.MM.YYYY';
  }

  public formatDate(
    date: string | Date | number | null | undefined,
    options?: FormatDateOptions
  ): string {
    return formatDateOption(date, this.dateFormat, options);
  }

  public async init(): Promise<void> {
    if (this._ready) return;

    this._storage = await this.storage.create();

    // Initialize translations
    this.translate.addLangs(['en', 'pl']);
    this.translate.setDefaultLang('en');

    const savedLang = await this._storage.get(LANG_KEY);
    const browserLang = this.translate.getBrowserLang();
    const langToUse = savedLang || (browserLang && ['en', 'pl'].includes(browserLang) ? browserLang : 'en');
    await this.setLanguage(langToUse);

    // Load saved auth token first so initial configurations request carries auth when available
    const savedToken = await this._storage.get(TOKEN_KEY);
    const savedUser = await this._storage.get(USER_KEY);
    if (savedToken && this.isTokenValid(savedToken)) {
      this.api.authToken = savedToken;
      this.tokenSubject.next(savedToken);
    }

    // Load configurations from backend
    await this.loadConfigurations();

    if (savedToken && this.isTokenValid(savedToken)) {
      let u: User | null = null;
      if (savedUser) {
        u = new User(savedUser);
        if ((this.configurations as any)?._hasRoleDefinitions || u.isGuest) {
          User.applyConfigurationPermissions(u, this.configurations);
        }
        this.userSubject.next(u);
      } else {
        const parsed = this.parseTokenPayload(savedToken);
        if (parsed) {
          u = new User(parsed);
          if ((this.configurations as any)?._hasRoleDefinitions || u.isGuest) {
            User.applyConfigurationPermissions(u, this.configurations);
          }
          this.userSubject.next(u);
          await this._storage.set(USER_KEY, parsed);
        }
      }

      if (u?.userId) {
        this.lastAccessTouchAt = Date.now();
        try {
          await Promise.race([
            u.isGuest ? this.touchLastAccess(u.userId) : this.refreshUserProfile(u.userId),
            new Promise(resolve => setTimeout(resolve, 2500))
          ]);
        } catch (err) {
          console.warn('Failed to refresh user profile from backend during init', err);
        }
      }

      if (u?.isAdministrator && typeof window !== 'undefined' && window.sessionStorage) {
        this.ignoreAssignedContextsInPreview =
          window.sessionStorage.getItem(IMPERSONATION_IGNORE_ASSIGNED_CONTEXTS_KEY) === '1';
        const savedImpersonationRole = window.sessionStorage.getItem(IMPERSONATION_ROLE_STORAGE_KEY);
        if (savedImpersonationRole) {
          this.changeImpersonatedRole(savedImpersonationRole);
        }
      }
    } else {
      this.clearPersistedImpersonationRole();
      await this.clearAuth();
    }

    this._ready = true;
  }

  public async loadConfigurations(): Promise<Configurations> {
    try {
      this.configurations = await this.configurationsService.get();
      const hasRoleDefinitions = Boolean((this.configurations as any)?._hasRoleDefinitions);
      if (this.currentUser && (hasRoleDefinitions || this.currentUser.isGuest)) {
        if (this.isImpersonating) {
          if (this.originalUser) {
            User.applyConfigurationPermissions(this.originalUser, this.configurations);
          }
          this.changeImpersonatedRole(this.impersonatedRole);
        } else {
          User.applyConfigurationPermissions(this.currentUser, this.configurations);
        }
      }
      await this.checkAppLockForCurrentUser();
      if (this.isLanguageForced() && this.translate.currentLang !== this.getForcedLanguage()) {
        await this.setLanguage(this.getForcedLanguage()!);
      }
    } catch {
      // Keep existing/default configurations if backend is unreachable
    }
    this.updateTitle();
    return this.configurations;
  }

  public getTokenUserSummary(token?: string | null): { userId: string; isGuest: boolean } | null {
    const rawToken = token ?? this.currentToken;
    if (!rawToken || !this.isTokenValid(rawToken)) return null;
    const payload = this.parseTokenPayload(rawToken);
    const userId = String(payload?.userId || payload?.nickname || '').trim();
    if (!userId) return null;
    return {
      userId,
      isGuest: Boolean(payload?.isGuest)
    };
  }

  public get currentUser(): User | null {
    return this.userSubject.value;
  }

  public get realUser(): User | null {
    return this.originalUser || this.currentUser;
  }

  public get currentToken(): string | null {
    return this.tokenSubject.value;
  }

  public get isAuthenticated(): boolean {
    const token = this.currentToken;
    return !!token && this.isTokenValid(token);
  }

  public async setToken(token: string): Promise<User | null> {
    if (!this._storage) {
      await this.init();
    }

    this.api.authToken = token;
    this.tokenSubject.next(token);
    const payload = this.parseTokenPayload(token);
    await this._storage?.set(TOKEN_KEY, token);

    let user: User | null = null;
    if (payload) {
      user = new User(payload);
      if ((this.configurations as any)?._hasRoleDefinitions || user.isGuest) {
        User.applyConfigurationPermissions(user, this.configurations);
      }
      await this._storage?.set(USER_KEY, JSON.parse(JSON.stringify(user)));
      this.userSubject.next(user);
      this.lastAccessTouchAt = Date.now();
    }

    // Clean up legacy global bank details & legacy draft on login
    if (this._storage) {
      await this._storage.remove(DEFAULT_BANK_KEY);
    }
    try {
      localStorage.removeItem('esn_finances_request_draft');
    } catch (_) {}

    await Promise.all([
      this.loadConfigurations().catch(() => {}),
      user?.userId && !user.isGuest ? this.refreshUserProfile(user.userId).catch(() => {}) : Promise.resolve()
    ]);
    if (this.currentUser) {
      await this._storage?.set(USER_KEY, JSON.parse(JSON.stringify(this.currentUser)));
    }
    return this.currentUser || user;
  }

  public async updateCurrentUserRecord(userRecord: any): Promise<void> {
    if (!this.currentUser) return;
    const isImpersonatedSelf = this.isImpersonating && userRecord === this.currentUser;
    const targetUser = this.isImpersonating && this.originalUser ? this.originalUser : this.currentUser;

    const shouldPreserveEvaluatedRoles =
      isImpersonatedSelf ||
      (userRecord?.permissions === undefined &&
        !(this.configurations as any)?._hasRoleDefinitions &&
        !targetUser.isGuest);

    const preservedRoles = shouldPreserveEvaluatedRoles
      ? {
          isAdministrator: targetUser.isAdministrator,
          isManager: targetUser.isManager,
          isAuditor: targetUser.isAuditor,
          canManageFinances: targetUser.canManageFinances,
          permissions: [...(targetUser.permissions || [])],
          customRoleIds: [...(targetUser.customRoleIds || [])],
          roleAssignmentSources: [...(targetUser.roleAssignmentSources || [])]
        }
      : null;

    targetUser.load(userRecord);
    if (userRecord?.primarySectionChosen !== undefined) {
      targetUser.primarySectionChosen = Boolean(userRecord.primarySectionChosen);
    }
    if (preservedRoles) {
      targetUser.isAdministrator = preservedRoles.isAdministrator;
      targetUser.isManager = preservedRoles.isManager;
      targetUser.isAuditor = preservedRoles.isAuditor;
      targetUser.canManageFinances = preservedRoles.canManageFinances;
      targetUser.permissions = preservedRoles.permissions;
      targetUser.customRoleIds = preservedRoles.customRoleIds;
      targetUser.roleAssignmentSources = preservedRoles.roleAssignmentSources;
    }
    if ((this.configurations as any)?._hasRoleDefinitions || targetUser.isGuest) {
      User.applyConfigurationPermissions(targetUser, this.configurations);
    }

    const userId = targetUser.userId?.toLowerCase();
    if (targetUser.defaultBankDetails && this._storage) {
      if (userId) {
        await this._storage.set(`${DEFAULT_BANK_KEY}_${userId}`, targetUser.defaultBankDetails);
        await this._storage.remove(DEFAULT_BANK_KEY);
      } else {
        await this._storage.set(DEFAULT_BANK_KEY, targetUser.defaultBankDetails);
      }
    } else if (!targetUser.defaultBankDetails && this._storage) {
      if (userId) {
        await this._storage.remove(`${DEFAULT_BANK_KEY}_${userId}`);
      }
      await this._storage.remove(DEFAULT_BANK_KEY);
    }

    await this._storage?.set(USER_KEY, JSON.parse(JSON.stringify(targetUser)));

    if (!this.currentUser) return;

    if (this.isImpersonating && this.originalUser) {
      const activeImpersonated = this.currentUser;
      const impersonated = new User(this.originalUser);
      impersonated.isAdministrator = false;
      impersonated.isManager = activeImpersonated.isManager;
      impersonated.isAuditor = activeImpersonated.isAuditor;
      impersonated.canManageFinances = activeImpersonated.canManageFinances;
      impersonated.permissions = [...(activeImpersonated.permissions || [])];
      impersonated.customRoleIds = [...(activeImpersonated.customRoleIds || [])];
      this.userSubject.next(impersonated);
    } else {
      this.userSubject.next(targetUser);
    }
  }

  public async refreshUserProfile(userId?: string): Promise<User | null> {
    const id = userId || this.currentUser?.userId;
    if (!id || this.currentUser?.isGuest) return null;
    try {
      const raw = await this.api.getResource(['users', encodeURIComponent(id.toLowerCase())]);
      if (raw) {
        await this.updateCurrentUserRecord(raw);
        return this.currentUser;
      }
    } catch (err) {
      console.warn('Failed to refresh user profile from backend', err);
    }
    return null;
  }

  public async logout(reason?: 'lock' | 'suspended' | boolean): Promise<void> {
    if (this.isImpersonating) {
      this.exitPreview(false);
    }
    this.clearPersistedImpersonationRole();
    await this.clearAuth();

    let queryParams: any = {};
    if (reason === 'lock' || reason === true) {
      const returnUrl = this.getValidReturnUrl(this.router.url);
      if (returnUrl) {
        this.setReturnUrl(returnUrl);
        queryParams = { returnUrl };
      }
    } else {
      this.clearReturnUrl();
    }

    await this.router.navigate(['/auth'], { replaceUrl: true, queryParams });
    if (reason === 'suspended') {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('AUTH.USER_SUSPENDED_ERROR'),
        duration: 7000,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    } else if (reason === true || reason === 'lock') {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('AUTH.APP_LOCKED_NON_ADMIN_ERROR'),
        duration: 5000,
        color: 'warning',
        position: 'bottom'
      });
      await toast.present();
    }
  }

  public isUserBlocked(
    user: Pick<User, 'userId'> | null | undefined = this.realUser,
    configs: Configurations | null | undefined = this.configurations
  ): boolean {
    const blocked = configs?.blockedUserIds;
    if (!blocked?.length || !user?.userId) return false;
    const target = String(user.userId).replace(/^@+/, '').trim().toLowerCase();
    if (!target) return false;
    return blocked.some((id: string) => String(id || '').replace(/^@+/, '').trim().toLowerCase() === target);
  }

  public async checkAppLockForCurrentUser(): Promise<boolean> {
    if (!this.isAuthenticated || !this.realUser) {
      return false;
    }

    const isSuspended = this.isUserBlocked(this.realUser, this.configurations);
    if (isSuspended) {
      await this.logout('suspended');
      return true;
    }

    if (this.realUser.isAdministrator) {
      return false;
    }

    const isLocked = Boolean(this.configurations?.appLocked);
    let isSessionRevoked = false;

    if (this.configurations?.appLockedAt && this.currentToken) {
      const payload = this.parseTokenPayload(this.currentToken);
      if (payload?.iat) {
        const lockedAtEpoch = Math.floor(new Date(this.configurations.appLockedAt).getTime() / 1000);
        if (payload.iat <= lockedAtEpoch) {
          isSessionRevoked = true;
        }
      }
    }

    if (isLocked || isSessionRevoked) {
      await this.logout(isLocked ? 'lock' : false);
      return true;
    }

    return false;
  }

  private setupLockMonitoring(): void {
    if (typeof window === 'undefined') return;

    window.addEventListener('focus', () => {
      if (this.isAuthenticated) {
        if (!this.realUser?.isAdministrator) {
          this.loadConfigurations();
        }
        this.maybeTouchLastAccess();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.isAuthenticated) {
        if (!this.realUser?.isAdministrator) {
          this.loadConfigurations();
        }
        this.maybeTouchLastAccess();
      }
    });

    setInterval(() => {
      if (this.isAuthenticated && !this.realUser?.isAdministrator) {
        this.loadConfigurations();
      }
    }, 15000);
  }

  private setupAccessTracking(): void {
    this.router.events.subscribe(event => {
      if (event instanceof NavigationEnd && this._ready && this.isAuthenticated) {
        this.maybeTouchLastAccess();
      }
    });
  }

  private maybeTouchLastAccess(): void {
    const userId = this.realUser?.userId;
    if (!this.isAuthenticated || !userId) return;
    const now = Date.now();
    if (now - this.lastAccessTouchAt < this.accessTouchThrottleMs) return;
    this.lastAccessTouchAt = now;
    void this.touchLastAccess(userId);
  }

  private async touchLastAccess(userId: string): Promise<void> {
    if (!userId) return;
    try {
      if (!this.isImpersonating && !this.realUser?.isGuest) {
        await this.refreshUserProfile(userId);
      } else {
        await this.api.getResource(['users', encodeURIComponent(userId.toLowerCase())]);
      }
    } catch {
      // Non-fatal background access tracking
    }
  }

  public goTo(route: string | any[], extras?: NavigationExtras): void {
    if (Array.isArray(route)) {
      this.router.navigate(route, extras);
    } else {
      this.router.navigate([route], extras);
    }
  }

  public isInMobileMode(): boolean {
    return typeof window !== 'undefined' && window.innerWidth < 768;
  }

  /**
   * Get the active app logo based on theme and configuration.
   */
  public getIcon(white = false): string {
    if (white) {
      return this.configurations?.appLogoURLDarkMode || this.configurations?.appLogoURL || APP_ICON_DEFAULT;
    }
    return this.configurations?.appLogoURL || APP_ICON_DEFAULT;
  }

  /**
   * Get the active organisation logo.
   */
  public getOrganisationLogo(): string {
    return this.configurations?.organisationLogoURL || ORGANISATION_LOGO_DEFAULT;
  }

  /**
   * Resolve an image URI into an absolute CDN URL.
   */
  public getImageURLByURI(imageURI: string): string {
    const stage = env.idea?.api?.stage || 'dev';
    return `https://${env.parameters.mediaDomain}/images/${stage}/${imageURI}.png`;
  }

  /**
   * Centralized method to open an ESN Accounts user profile in a new tab.
   * Ensures that:
   * - Guests are never opened.
   * - Leading '@' is stripped.
   * - If a User or Request object is provided, extracts their nickname.
   * - If a UUID is provided, resolves it to a nickname via currentUser or API.
   * - NEVER opens a UUID path (prevents 404s on ESN Accounts).
   */
  public async openAccountsProfile(target?: User | { isGuest?: boolean; userNickname?: string; userId?: string; nickname?: string; preferredUsername?: string; userPreferredUsername?: string } | string): Promise<void> {
    if (!target) return;

    let handle: string | undefined;

    if (typeof target === 'object') {
      if (target.isGuest) return;
      handle = (target as any).preferredUsername || (target as any).userPreferredUsername;
      if (!handle) {
        const targetUserId = (target as any).userId;
        const targetNickname = target.nickname || (target as any).userNickname;
        if (this.currentUser && (
          (targetUserId && this.currentUser.userId?.toLowerCase() === String(targetUserId).toLowerCase()) ||
          (targetNickname && (
            this.currentUser.nickname?.toLowerCase() === String(targetNickname).toLowerCase() ||
            this.currentUser.userId?.toLowerCase() === String(targetNickname).toLowerCase() ||
            this.currentUser.preferredUsername?.toLowerCase() === String(targetNickname).toLowerCase()
          ))
        )) {
          handle = this.currentUser.preferredUsername;
        }
        if (!handle && (targetUserId || targetNickname)) {
          const lookupKey = (targetUserId || targetNickname).replace(/^@/, '').trim();
          try {
            const raw = await this.api.getResource(['users', encodeURIComponent(lookupKey.toLowerCase())]);
            if (raw && raw.preferredUsername) {
              handle = raw.preferredUsername;
            } else if (raw && raw.nickname) {
              handle = raw.nickname;
            }
          } catch {}
        }
        if (!handle) {
          handle = targetNickname;
        }
      }
      if (!handle && (target as any).userId) {
        target = (target as any).userId;
      }
    }

    if (!handle && typeof target === 'string') {
      const clean = target.replace(/^@/, '').trim();
      if (!clean || clean.startsWith('guest_')) return;

      const urlMatch = clean.match(/accounts\.esn\.org\/user\/([^/?#]+)/i);
      if (urlMatch) {
        handle = decodeURIComponent(urlMatch[1]);
      } else if (this.currentUser && (
        this.currentUser.userId?.toLowerCase() === clean.toLowerCase() ||
        this.currentUser.nickname?.toLowerCase() === clean.toLowerCase() ||
        this.currentUser.preferredUsername?.toLowerCase() === clean.toLowerCase()
      )) {
        handle = this.currentUser.preferredUsername || this.currentUser.nickname;
      } else {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean);
        try {
          const raw = await this.api.getResource(['users', encodeURIComponent(clean.toLowerCase())]);
          if (raw && (raw.preferredUsername || raw.nickname)) {
            handle = raw.preferredUsername || raw.nickname;
          } else if (!isUuid) {
            handle = clean;
          }
        } catch {
          if (!isUuid) {
            handle = clean;
          }
        }
      }
    }

    if (handle && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(handle)) {
      window.open(User.formatAccountsUrl(handle), '_blank', 'noopener,noreferrer');
    }
  }

  //
  // PREVIEW / IMPERSONATION SYSTEM
  //

  private persistImpersonationRole(role: string): void {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(IMPERSONATION_ROLE_STORAGE_KEY, role);
    }
  }

  private clearPersistedImpersonationRole(): void {
    this.ignoreAssignedContextsInPreview = false;
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(IMPERSONATION_ROLE_STORAGE_KEY);
      window.sessionStorage.removeItem(IMPERSONATION_IGNORE_ASSIGNED_CONTEXTS_KEY);
    }
  }

  public setIgnoreAssignedContextsInPreview(ignore: boolean): void {
    this.ignoreAssignedContextsInPreview = Boolean(ignore);
    if (typeof window !== 'undefined' && window.sessionStorage) {
      if (this.ignoreAssignedContextsInPreview) {
        window.sessionStorage.setItem(IMPERSONATION_IGNORE_ASSIGNED_CONTEXTS_KEY, '1');
      } else {
        window.sessionStorage.removeItem(IMPERSONATION_IGNORE_ASSIGNED_CONTEXTS_KEY);
      }
    }
    this.impersonationSessionId++;
    if (
      this.isImpersonating &&
      this.ignoreAssignedContextsInPreview &&
      (this.router.url.startsWith('/t/my-section') || this.router.url.startsWith('/t/my-budget'))
    ) {
      const user = this.currentUser;
      const hasPreviewAllRights = Boolean(
        user &&
          (user.isAdministrator || user.isManager || user.hasPermission(AppPermission.FINANCES.PARENT))
      );
      if (!hasPreviewAllRights) {
        this.goTo(['/t/home']);
      }
    }
  }

  private applyImpersonationPersona(options: {
    role: string;
    personaTitle: string;
    isManager?: boolean;
    isAuditor?: boolean;
    canManageFinances?: boolean;
    permissions: User['permissions'];
    customRoleIds?: string[];
    navigate?: boolean;
  }): void {
    const current = this.realUser;
    if (!current || !current.isAdministrator) return;

    if (!this.isImpersonating) {
      this.originalUser = new User(current);
    }
    this.isImpersonating = true;
    this.impersonatedRole = options.role;
    this.impersonatedPersonaTitle = options.personaTitle;
    this.impersonationSessionId++;
    this.persistImpersonationRole(this.impersonatedRole);

    const impersonated = new User(this.originalUser!);
    impersonated.isAdministrator = false;
    impersonated.isManager = Boolean(options.isManager);
    impersonated.isAuditor = Boolean(options.isAuditor);
    impersonated.canManageFinances = Boolean(options.canManageFinances);
    impersonated.permissions = options.permissions;
    impersonated.customRoleIds = options.customRoleIds ?? [];
    this.userSubject.next(impersonated);

    if (options.navigate !== false) {
      this.goTo(['/t/home']);
    }
  }

  public seeAsStandardUser(navigate = true): void {
    this.applyImpersonationPersona({
      role: 'STANDARD_USER',
      personaTitle: this.translate.instant('CONFIGURATIONS.STANDARD_USER'),
      permissions: [],
      customRoleIds: [],
      navigate
    });
  }

  public seeAsManager(navigate = true): void {
    // All current and future permissions except configurations
    const configurationsPrefix = AppPermission.CONFIGURATIONS.PARENT;
    this.applyImpersonationPersona({
      role: 'MANAGER',
      personaTitle: this.translate.instant('CONFIGURATIONS.MANAGER'),
      isManager: true,
      canManageFinances: true,
      permissions: ALL_APP_PERMISSIONS.filter(
        perm => perm !== configurationsPrefix && !perm.startsWith(`${configurationsPrefix}.`)
      ),
      navigate
    });
  }

  public seeAsAuditor(navigate = true): void {
    this.applyImpersonationPersona({
      role: 'AUDITOR',
      personaTitle: this.translate.instant('CONFIGURATIONS.AUDITOR'),
      isAuditor: true,
      permissions: [...BASE_AUDITOR_PERMISSIONS],
      customRoleIds: [],
      navigate
    });
  }

  public seeAsCustomRole(customRole: CustomRole, navigate = true): void {
    if (!customRole) return;
    this.applyImpersonationPersona({
      role: `CUSTOM_ROLE:${customRole.id}`,
      personaTitle: customRole.name,
      permissions: [...(customRole.permissions || [])],
      customRoleIds: [customRole.id],
      navigate
    });
  }

  /**
   * Switch the persona directly while remaining on the current view.
   */
  public changeImpersonatedRole(role: string): void {
    if (!role) return;
    if (role === 'STANDARD_USER') {
      this.seeAsStandardUser(false);
    } else if (role === 'MANAGER') {
      this.seeAsManager(false);
    } else if (role === 'AUDITOR') {
      this.seeAsAuditor(false);
    } else if (role.startsWith('CUSTOM_ROLE:')) {
      const roleId = role.replace('CUSTOM_ROLE:', '');
      const customRole = this.configurations?.customRoles?.find(x => x.id === roleId);
      if (customRole) {
        this.seeAsCustomRole(customRole, false);
      }
    }
  }

  public exitPreview(navigate = true): void {
    this.clearPersistedImpersonationRole();
    this.impersonationSessionId++;
    if (this.originalUser) {
      const restoredUser = new User(this.originalUser);
      if ((this.configurations as any)?._hasRoleDefinitions || restoredUser.isGuest) {
        User.applyConfigurationPermissions(restoredUser, this.configurations);
      }
      this.userSubject.next(restoredUser);
      this.originalUser = null;
    }
    this.isImpersonating = false;
    this.impersonatedRole = 'STANDARD_USER';
    this.impersonatedPersonaTitle = '';

    if (navigate) {
      this.goTo(['/t/configurations'], { queryParams: { section: 'ROLES' } });
    }
  }

  public async getDefaultBankDetails(): Promise<UserDefaultBankDetails | null> {
    if (!this._storage) await this.init();

    // 1. If currentUser already has defaultBankDetails from backend, prefer it
    const fromUser = normalizeUserBankDetails(this.currentUser?.defaultBankDetails);
    if (fromUser) {
      return fromUser;
    }

    const userId = this.currentUser?.userId;
    let stored: any = null;

    // 2. Try user-scoped storage key
    if (userId) {
      stored = await this._storage?.get(`${DEFAULT_BANK_KEY}_${userId.toLowerCase()}`);
      if (!stored) {
        stored = await this._storage?.get(`${DEFAULT_BANK_KEY}_${userId}`);
      }
    } else {
      // 3. Fallback to global storage key ONLY for non-authenticated / guest users
      stored = await this._storage?.get(DEFAULT_BANK_KEY);
    }

    if (!stored) return null;

    // 4. Normalize legacy or multi-account format
    return normalizeUserBankDetails(stored) || null;
  }

  public async saveDefaultBankDetails(details: UserDefaultBankDetails | null): Promise<UserDefaultBankDetails | null> {
    if (!this._storage) await this.init();

    const normalized = details ? normalizeUserBankDetails(details) || null : null;
    const userId = this.currentUser?.userId;

    // 1. Persist directly to backend first (server-authoritative)
    if (userId && !this.currentUser?.isGuest) {
      const updatedRaw = await this.api.patchResource(['users', encodeURIComponent(userId.toLowerCase())], {
        body: { defaultBankDetails: normalized }
      });
      if (updatedRaw) {
        await this.updateCurrentUserRecord(updatedRaw);
        return this.currentUser?.defaultBankDetails || null;
      }
    }

    // 2. Fallback for guest or offline mode
    if (this.currentUser) {
      this.currentUser.defaultBankDetails = normalized || undefined;
      await this.updateCurrentUserRecord(this.currentUser);
    } else {
      await this.syncStoredDefaultBankDetails(normalized);
    }
    return normalized;
  }

  public async saveBankAccounts(accounts: UserSavedBankAccount[]): Promise<UserDefaultBankDetails | null> {
    const payload = buildUserBankDetailsFromAccounts(accounts);
    return this.saveDefaultBankDetails(payload);
  }

  public async syncStoredDefaultBankDetails(details: UserDefaultBankDetails | null): Promise<void> {
    if (!this._storage) await this.init();
    const normalized = details ? normalizeUserBankDetails(details) || null : null;
    const userId = this.currentUser?.userId?.toLowerCase();
    if (normalized) {
      if (userId) {
        await this._storage?.set(`${DEFAULT_BANK_KEY}_${userId}`, normalized);
        await this._storage?.remove(DEFAULT_BANK_KEY);
      } else {
        await this._storage?.set(DEFAULT_BANK_KEY, normalized);
      }
    } else {
      if (userId) {
        await this._storage?.remove(`${DEFAULT_BANK_KEY}_${userId}`);
      }
      await this._storage?.remove(DEFAULT_BANK_KEY);
    }
  }

  public async clearAuth(): Promise<void> {
    this.api.authToken = null as any;
    const userId = this.currentUser?.userId?.toLowerCase();
    const tabAccessIds = new Set(
      [
        this.currentUser?.userId,
        this.currentUser?.nickname,
        this.originalUser?.userId,
        this.originalUser?.nickname
      ]
        .map((id) => String(id || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (this._storage) {
      await this._storage.remove(TOKEN_KEY);
      await this._storage.remove(USER_KEY);
      await this._storage.remove(DEFAULT_BANK_KEY);
      await this._storage.remove(REQUESTS_STORAGE_KEY);
      await this._storage.remove(ALL_REQUESTS_STORAGE_KEY);
      try {
        const keys = await this._storage.keys();
        for (const key of keys) {
          if (key.startsWith(SEQUENCE_STORAGE_KEY)) {
            await this._storage.remove(key);
          }
        }
      } catch (_) {}
    }
    try {
      localStorage.removeItem('esn_finances_request_draft');
      if (userId) {
        localStorage.removeItem(`esn_finances_request_draft_${userId}`);
      }
      for (const id of tabAccessIds) {
        localStorage.removeItem(`portal_tab_access_${id}`);
      }
    } catch (_) {}
    this.tokenSubject.next(null);
    this.userSubject.next(null);
  }

  public isLanguageForced(): boolean {
    return !!this.configurations?.forcedLanguage && this.configurations.forcedLanguage !== 'ALL';
  }

  public getForcedLanguage(): string | null {
    return this.isLanguageForced() ? this.configurations.forcedLanguage : null;
  }

  public isLanguageAvailable(lang: string): boolean {
    if (!this.isLanguageForced()) return true;
    return this.getForcedLanguage() === lang;
  }

  public async setLanguage(lang: string): Promise<void> {
    const targetLang = this.isLanguageForced() ? this.getForcedLanguage()! : lang;
    await this.translate.use(targetLang).toPromise();
    this.updateTitle();
    if (this._storage) {
      await this._storage.set(LANG_KEY, targetLang);
    }
  }

  public async toggleLanguage(): Promise<void> {
    if (this.isLanguageForced()) return;
    const nextLang = this.currentLanguage === 'pl' ? 'en' : 'pl';
    await this.setLanguage(nextLang);
  }

  public getAppTitle(): string {
    return this.configurations?.getAppTitle(this.currentLanguage) || '';
  }

  public getAppOrganisation(): string {
    return this.configurations?.getAppOrganisation(this.currentLanguage) || '';
  }

  public getMaxFileUploadSizeMB(): number {
    const envDefault = env.idea?.app?.maxFileUploadSizeMB ?? DEFAULT_MAX_FILE_UPLOAD_SIZE_MB;
    if (this.configurations?.getMaxFileUploadSizeMB) {
      return this.configurations.getMaxFileUploadSizeMB(envDefault);
    }
    const configured = Number((this.configurations as any)?.maxFileUploadSizeMB);
    if (
      Number.isFinite(configured) &&
      configured >= MAX_FILE_UPLOAD_SIZE_MB_MIN &&
      configured <= MAX_FILE_UPLOAD_SIZE_MB_MAX
    ) {
      return Math.floor(configured);
    }
    return envDefault;
  }

  public getBudgetOrganisation(lang?: string): string {
    const l = lang || this.currentLanguage;
    return this.configurations?.getBudgetOrganisation(l) || (l === 'pl' ? 'ESN Polska' : 'ESN Poland');
  }

  public getExportOrganisation(lang?: string): string {
    const l = lang || this.currentLanguage;
    return this.configurations?.getExportOrganisation(l) || '';
  }

  public getExportOrganisationWithNip(lang?: string): string {
    const l = lang || this.currentLanguage;
    return this.configurations?.getExportOrganisationWithNip(l) || '';
  }

  public getExportPdfFooterMode(): ExportPdfFooterMode {
    return this.configurations?.getExportPdfFooterMode() || 'PAGE_NUMBERS';
  }

  public getExportFooterOrganisation(lang?: string): string {
    const l = lang || this.currentLanguage;
    return this.configurations?.getExportFooterOrganisation(l) || '';
  }

  public getMissingDocumentExportFields(lang?: string): Array<'NAME' | 'NIP'> {
    const l = lang || this.currentLanguage;
    if (!this.configurations?.getMissingDocumentExportFields) {
      return ['NAME', 'NIP'];
    }
    return this.configurations.getMissingDocumentExportFields(l);
  }

  public isDocumentExportConfigured(lang?: string): boolean {
    return this.getMissingDocumentExportFields(lang).length === 0;
  }

  /**
   * Validates that required document export identity fields are set for `lang`,
   * displaying a blocking IonAlert if anything is missing.
   */
  public async ensureDocumentExportConfigured(lang?: string): Promise<boolean> {
    const targetLang = String(
      (this.configurations?.forcedLanguage && this.configurations.forcedLanguage !== 'ALL'
        ? this.configurations.forcedLanguage
        : lang || this.currentLanguage) || 'pl'
    )
      .toLowerCase()
      .startsWith('en')
      ? 'en'
      : 'pl';

    const missing = this.getMissingDocumentExportFields(targetLang);
    if (missing.length === 0) {
      return true;
    }

    const isPl = (this.currentLanguage || 'pl').toLowerCase().startsWith('pl');
    const langTag = targetLang.toUpperCase();
    const missingLines: string[] = [];
    if (missing.includes('NAME')) {
      missingLines.push(
        isPl
          ? `• Nazwa organizacji na dokumentach (${langTag})`
          : `• Organisation name on documents (${langTag})`
      );
    }
    if (missing.includes('NIP')) {
      missingLines.push(isPl ? '• NIP organizacji na dokumentach' : '• Organisation NIP on documents');
    }

    const canOpenSettings = Boolean(
      this.currentUser &&
        !this.currentUser.isAuditorOnly &&
        (this.currentUser.isAdministrator || this.currentUser.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS))
    );

    const intro = isPl
      ? 'Nie można wygenerować eksportu, ponieważ nie uzupełniono wymaganych danych podmiotu na dokumentach.'
      : 'Cannot generate this export because required organisation details for documents are not configured.';
    const missingHeader = isPl ? 'Brakujące pola:' : 'Missing fields:';
    const hint = canOpenSettings
      ? (isPl
          ? 'Uzupełnij brakujące pola w zakładce Konfiguracja → Eksporty → Dokumenty.'
          : 'Configure these fields in Configuration → Exports → Documents.')
      : (isPl
          ? 'Skontaktuj się z administratorem, aby uzupełnić ustawienia w Konfiguracja → Eksporty → Dokumenty.'
          : 'Please ask an administrator to fill in Configuration → Exports → Documents.');

    const buttons: any[] = [];
    if (canOpenSettings) {
      buttons.push({
        text: isPl ? 'Zamknij' : 'Close',
        role: 'cancel'
      });
      buttons.push({
        text: isPl ? 'Przejdź do ustawień' : 'Open settings',
        handler: () => {
          this.goTo(['/t/configurations'], {
            queryParams: { section: 'EXPORTS', subtab: 'DOCUMENTS' }
          });
        }
      });
    } else {
      buttons.push({
        text: isPl ? 'Zamknij' : 'Close',
        role: 'cancel'
      });
    }

    const alert = await this.alertCtrl.create({
      header: isPl ? 'Brak wymaganych ustawień eksportu' : 'Missing document export settings',
      subHeader: isPl ? 'Generowanie dokumentu zostało wstrzymane' : 'Document export has been stopped',
      message: `${intro}\n\n${missingHeader}\n${missingLines.join('\n')}\n\n${hint}`,
      buttons
    });
    await alert.present();
    return false;
  }

  private doesRoutePrefixMatchCurrentUrl(routePrefix?: string): boolean {
    if (!routePrefix) return true;
    const currentPath = (this.router.url || '').split('?')[0].split('#')[0];
    return currentPath === routePrefix || currentPath.startsWith(`${routePrefix}/`);
  }

  private getActiveRouteTitleKeys(): string[] {
    const keys: string[] = [];
    let route: ActivatedRouteSnapshot | null = this.router.routerState?.snapshot?.root || null;
    while (route) {
      const titleKey = route.data?.['titleKey'];
      if (typeof titleKey === 'string' && titleKey.trim()) {
        if (keys[keys.length - 1] !== titleKey) {
          keys.push(titleKey);
        }
      }
      route = route.firstChild;
    }
    return keys;
  }

  private syncRouteTitleFromRouter(): void {
    if (this.pageTitleContext?.routePrefix && !this.doesRoutePrefixMatchCurrentUrl(this.pageTitleContext.routePrefix)) {
      this.pageTitleContext = null;
    }
    this.updateTitle();
  }

  public setPageTitleContext(
    ctx: {
      source: string;
      routePrefix?: string;
      labelKey?: string;
      rawLabel?: string;
      sectionKey?: string;
      year?: number;
    } | null
  ): void {
    if (ctx?.routePrefix && !this.doesRoutePrefixMatchCurrentUrl(ctx.routePrefix)) {
      return;
    }
    this.pageTitleContext = ctx;
    this.updateTitle();
  }

  public clearPageTitleContext(source: string): void {
    if (this.pageTitleContext?.source !== source) return;
    this.pageTitleContext = null;
    this.updateTitle();
  }

  private translateTitleKey(key?: string): string {
    if (!key) return '';
    const translated = this.translate.instant(key);
    if (!translated || translated === key) return '';
    return String(translated).trim();
  }

  public updateTitle(): void {
    const appTitle = this.getAppTitle().trim();
    const segments: string[] = [];
    const pushUnique = (val: string) => {
      const clean = (val || '').trim();
      if (!clean) return;
      if (!segments.includes(clean)) {
        segments.push(clean);
      }
    };

    const ctx =
      this.pageTitleContext && this.doesRoutePrefixMatchCurrentUrl(this.pageTitleContext.routePrefix)
        ? this.pageTitleContext
        : null;

    if (ctx) {
      const primaryLabel = this.translateTitleKey(ctx.labelKey) || (ctx.rawLabel || '').trim();
      if (primaryLabel) {
        const yearPart = ctx.year && Number.isFinite(ctx.year) ? ` (${ctx.year})` : '';
        pushUnique(`${primaryLabel}${yearPart}`);
      }
      const sectionLabel = this.translateTitleKey(ctx.sectionKey);
      if (sectionLabel && sectionLabel !== primaryLabel) {
        pushUnique(sectionLabel);
      }
    } else {
      const routeKeys = this.getActiveRouteTitleKeys();
      for (let i = routeKeys.length - 1; i >= 0; i--) {
        pushUnique(this.translateTitleKey(routeKeys[i]));
      }
    }

    if (appTitle) {
      pushUnique(appTitle);
    }

    if (segments.length > 0) {
      this.titleService.setTitle(segments.join(' – '));
    }
  }

  public get currentLanguage(): string {
    if (this.isLanguageForced()) {
      return this.getForcedLanguage()!;
    }
    return this.translate.currentLang || this.translate.defaultLang || 'en';
  }

  public get numberFormatLocale(): 'pl' | 'en' {
    const mode = this.configurations?.numberFormatMode || 'MATCH_LANGUAGE';
    if (mode === 'pl') return 'pl';
    if (mode === 'en') return 'en';
    return this.currentLanguage === 'pl' ? 'pl' : 'en';
  }

  private loadStoredThemePreference(): ThemePreference {
    try {
      const saved = localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY) as ThemePreference;
      if (saved === 'auto' || saved === 'dark' || saved === 'light') {
        return saved;
      }
    } catch (_) {}
    return 'auto';
  }

  private listenToSystemColorScheme(): void {
    if (typeof window !== 'undefined' && window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (this.themePreference === 'auto') {
          this.updateDarkMode();
        }
      });
    }
  }

  private updateDarkMode(): void {
    const prefersDark =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;

    if (this.themePreference === 'dark') {
      this.darkMode = true;
    } else if (this.themePreference === 'light') {
      this.darkMode = false;
    } else {
      this.darkMode = prefersDark;
    }

    if (typeof document !== 'undefined') {
      document.body.classList.toggle('dark', this.darkMode);
      try {
        document.documentElement.style.colorScheme = this.darkMode ? 'dark' : 'light';
      } catch (_) {}
    }
  }

  public setThemePreference(theme: ThemePreference): void {
    if (this.themePreference === theme) return;
    this.themePreference = theme;
    try {
      localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, theme);
    } catch (_) {}
    this.updateDarkMode();
  }

  public getThemePreference(): ThemePreference {
    return this.themePreference;
  }

  public cycleThemePreference(): void {
    const systemIsDark =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;

    if (this.themePreference === 'auto') {
      this.setThemePreference(systemIsDark ? 'light' : 'dark');
    } else if (this.themePreference === (systemIsDark ? 'light' : 'dark')) {
      this.setThemePreference(systemIsDark ? 'dark' : 'light');
    } else {
      this.setThemePreference('auto');
    }
  }

  public getThemeIcon(): string {
    if (this.themePreference === 'dark') return 'moon-outline';
    if (this.themePreference === 'light') return 'sunny-outline';
    return 'contrast-outline';
  }

  public getThemeLabel(): string {
    if (this.themePreference === 'dark') return this.translate.instant('COMMON.THEME_DARK');
    if (this.themePreference === 'light') return this.translate.instant('COMMON.THEME_LIGHT');
    return this.translate.instant('COMMON.THEME_AUTO');
  }

  public isInDarkMode(): boolean {
    return this.darkMode;
  }

  private loadStoredAccentColor(): AccentColor {
    try {
      const saved = localStorage.getItem(ACCENT_COLOR_STORAGE_KEY) as AccentColor;
      if (['default', 'cyan', 'pink', 'green', 'orange', 'darkBlue'].includes(saved)) {
        return saved;
      }
    } catch (_) {}
    return 'default';
  }

  public setAccentColor(color: AccentColor): void {
    if (this.accentColor === color) return;
    this.accentColor = color;
    try {
      localStorage.setItem(ACCENT_COLOR_STORAGE_KEY, color);
    } catch (_) {}
    this.updateAccentColor();
  }

  private updateAccentColor(): void {
    if (typeof document === 'undefined') return;
    const classList = document.body.classList;
    ['accent-cyan', 'accent-pink', 'accent-green', 'accent-orange', 'accent-darkBlue'].forEach(c =>
      classList.remove(c)
    );
    if (this.accentColor && this.accentColor !== 'default') {
      classList.add(`accent-${this.accentColor}`);
    }
  }


  public isLocalHost(hostname: string = typeof window !== 'undefined' ? window.location.hostname : ''): boolean {
    if (!hostname) return false;
    const h = hostname.trim().toLowerCase();
    const octet = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      new RegExp(`^192\\.168\\.${octet}\\.${octet}$`).test(h) ||
      new RegExp(`^10\\.${octet}\\.${octet}\\.${octet}$`).test(h) ||
      new RegExp(`^172\\.(1[6-9]|2\\d|3[0-1])\\.${octet}\\.${octet}$`).test(h)
    );
  }

  public isLocalUrl(url?: string | null): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url.trim());
      return this.isLocalHost(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  public getPublicRedirectUri(): string {
    if (typeof window !== 'undefined' && window.location?.origin && !this.isLocalHost(window.location.hostname)) {
      return `${window.location.origin.replace(/\/+$/, '')}/auth`;
    }
    const stage = env.stage || env.idea?.api?.stage || 'dev';
    const domain = stage === 'prod' ? (env.parameters?.frontEndCertificateARN ? 'finances.esn.pl' : 'finances.esn-poland.link') : 'dev.finances.esn-poland.link';
    return `https://${domain}/auth`;
  }

  public getValidReturnUrl(candidateUrl?: string | null): string | null {
    let raw: string | null = null;
    if (candidateUrl && typeof candidateUrl === 'string' && candidateUrl.trim().length > 0) {
      raw = candidateUrl.trim();
    } else {
      raw = this.getReturnUrl();
    }
    if (!raw || typeof raw !== 'string') return null;

    let trimmed = raw.trim();
    // Must start with '/' but not '//' or '/\'
    if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return null;
    }

    // Must not be root, home, or an auth route
    const lower = trimmed.toLowerCase();
    if (
      lower === '/' ||
      lower === '/home' ||
      lower === '/t/home' ||
      lower === '/t' ||
      lower === '/t/' ||
      lower.startsWith('/auth')
    ) {
      return null;
    }

    // Normalize known routes without '/t/' prefix (e.g. /requests/view/1/2026 -> /t/requests/view/1/2026)
    const cleanLeading = trimmed.replace(/^\/+/, '');
    const firstSegment = cleanLeading.split('/')[0].split('?')[0];
    const knownTabs = ['requests', 'finances', 'my-section', 'my-budget', 'rules', 'profile', 'configurations', 'credits'];
    if (knownTabs.includes(firstSegment)) {
      trimmed = `/t/${cleanLeading}`;
    }

    return trimmed;
  }

  public setReturnUrl(url: string | null | undefined): void {
    if (!url) {
      this.clearReturnUrl();
      return;
    }
    const valid = this.getValidReturnUrl(url);
    if (!valid) {
      this.clearReturnUrl();
      return;
    }
    const payload = JSON.stringify({
      url: valid,
      timestamp: Date.now()
    });
    try {
      sessionStorage.setItem(RETURN_URL_KEY, payload);
    } catch {}
    try {
      localStorage.setItem(RETURN_URL_KEY, payload);
    } catch {}
  }

  public getReturnUrl(): string | null {
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(RETURN_URL_KEY);
    } catch {}
    if (!raw) {
      try {
        raw = localStorage.getItem(RETURN_URL_KEY);
      } catch {}
    }
    if (!raw) return null;

    try {
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed?.url && typeof parsed.url === 'string') {
          const age = Date.now() - (parsed.timestamp || 0);
          if (age >= 0 && age < 24 * 60 * 60 * 1000) {
            return parsed.url;
          }
          this.clearReturnUrl();
          return null;
        }
      }
    } catch {}

    return raw;
  }

  public clearReturnUrl(): void {
    try {
      sessionStorage.removeItem(RETURN_URL_KEY);
    } catch {}
    try {
      localStorage.removeItem(RETURN_URL_KEY);
    } catch {}
  }

  public getReturnUrlFromState(state?: string | null): string | null {
    if (!state || typeof state !== 'string') return null;
    try {
      if (state.startsWith('ret:')) {
        const parts = state.split(':');
        if (parts.length >= 2 && parts[1]) {
          let rawB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
          while (rawB64.length % 4 !== 0) {
            rawB64 += '=';
          }
          let decoded: string;
          try {
            decoded = decodeURIComponent(escape(atob(rawB64)));
          } catch {
            decoded = atob(rawB64);
          }
          return this.getValidReturnUrl(decoded);
        }
      } else if (state.startsWith('local:')) {
        const parts = state.split(':');
        if (parts.length >= 5 && parts[4]) {
          const rawUrl = decodeURIComponent(parts.slice(4).join(':'));
          return this.getValidReturnUrl(rawUrl);
        }
      }
    } catch {}
    return null;
  }

  public async startLoginFlow(returnUrl?: string): Promise<void> {
    const effectiveReturnUrl = this.getValidReturnUrl(returnUrl);
    if (effectiveReturnUrl) {
      this.setReturnUrl(effectiveReturnUrl);
    }
    // Dynamically retrieve OAuth config from backend (which securely loads clientId from SSM)
    let oauthConfig: any;
    try {
      oauthConfig = await this.api.getResource('login');
    } catch (err) {
      console.error('Failed to load OAuth config from server', err);
      throw err;
    }

    const clientId = oauthConfig?.clientId;
    if (!clientId) {
      throw new Error('OAuth Client ID not configured on server');
    }

    const hostname = window.location.hostname;
    const isLocal = this.isLocalHost(hostname);

    // If local, the redirect_uri sent to accounts.esn.org MUST be the deployed dev callback URL,
    // NEVER a local IP or localhost, because accounts.esn.org only allows registered public domains.
    let redirectUri: string;
    if (isLocal) {
      if (oauthConfig?.redirectUri && !this.isLocalUrl(oauthConfig.redirectUri)) {
        redirectUri = oauthConfig.redirectUri;
      } else {
        redirectUri = this.getPublicRedirectUri();
      }
    } else {
      redirectUri = oauthConfig?.redirectUri || `${window.location.origin}/auth`;
    }

    const authorizeUrl = oauthConfig?.authorizeUrl || 'https://accounts.esn.org/oauth/authorize';
    const scope = oauthConfig?.scope || 'oauth2_access_to_profile_information';

    const port = window.location.port || '8100';
    const localHost = window.location.port ? window.location.host : `${hostname}:${port}`;

    const codeVerifier = this.generateCodeVerifier();
    const codeChallenge = await this.generateCodeChallenge(codeVerifier);

    sessionStorage.setItem('oauth_verifier', codeVerifier);
    sessionStorage.setItem('oauth_redirect_uri', redirectUri);

    let state = this.generateRandomString(32);
    if (effectiveReturnUrl) {
      const b64Return = btoa(unescape(encodeURIComponent(effectiveReturnUrl)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      state = `ret:${b64Return}:${state}`;
    }
    const stage = env.stage || env.idea?.api?.stage || 'dev';
    if (isLocal && stage !== 'prod' && (hostname === 'localhost' || hostname === '127.0.0.1')) {
      state = `local:${localHost}:${this.generateRandomString(16)}`;
      if (effectiveReturnUrl) {
        state += `:${encodeURIComponent(effectiveReturnUrl)}`;
      }
      sessionStorage.setItem('oauth_localhost', localHost);
    }
    sessionStorage.setItem('oauth_state', state);

    const authUrl = `${authorizeUrl}?` +
      `response_type=code` +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(scope)}` +
      `&code_challenge=${encodeURIComponent(codeChallenge)}` +
      `&code_challenge_method=S256` +
      `&state=${encodeURIComponent(state)}`;

    window.location.href = authUrl;
  }

  public async loginWithOAuthCode(code: string, codeVerifier?: string, redirectUri?: string): Promise<User | null> {
    const effectiveRedirectUri =
      redirectUri && !this.isLocalUrl(redirectUri)
        ? redirectUri
        : (this.isLocalHost() ? this.getPublicRedirectUri() : redirectUri);

    const res: any = await this.api.postResource('login', {
      body: {
        code,
        codeVerifier,
        redirectUri: effectiveRedirectUri
      }
    });
    if (res?.token) {
      return await this.setToken(res.token);
    }
    throw new Error('Authentication failed: no token returned');
  }

  private generateRandomString(length = 64): string {
    const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    if (typeof window === 'undefined' || !window.crypto || typeof window.crypto.getRandomValues !== 'function') {
      throw new Error('Cryptographically secure random number generator is unavailable');
    }
    const randomValues = new Uint8Array(length);
    window.crypto.getRandomValues(randomValues);
    let result = '';
    for (let i = 0; i < length; i++) {
      result += charset[randomValues[i] % charset.length];
    }
    return result;
  }

  private generateCodeVerifier(): string {
    return this.generateRandomString(64);
  }

  private async generateCodeChallenge(verifier: string): Promise<string> {
    if (typeof window !== 'undefined' && window.crypto?.subtle?.digest) {
      const encoder = new TextEncoder();
      const data = encoder.encode(verifier);
      const digest = await window.crypto.subtle.digest('SHA-256', data);
      return this.base64UrlEncode(digest);
    }
    // Fallback for non-secure contexts (e.g. HTTP over LAN IP like 192.168.*.* where window.crypto.subtle is undefined)
    const digest = this.fallbackSha256(verifier);
    return this.base64UrlEncode(digest);
  }

  private fallbackSha256(ascii: string): Uint8Array {
    function rightRotate(value: number, amount: number): number {
      return (value >>> amount) | (value << (32 - amount));
    }
    const mathPow = Math.pow;
    const maxWord = mathPow(2, 32);
    let i: number;
    let j: number;
    const words: number[] = [];
    const asciiBitLength = ascii.length * 8;
    let hash: number[] = [];
    const k: number[] = [];
    let primeCounter = 0;
    const isComposite: { [key: number]: number } = {};
    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (i = 0; i < 313; i += candidate) {
          isComposite[i] = candidate;
        }
        hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    hash = hash.slice(0, 8);
    ascii += '\x80';
    while ((ascii.length % 64) - 56) ascii += '\x00';
    for (i = 0; i < ascii.length; i++) {
      j = ascii.charCodeAt(i);
      if (j >> 8) return new Uint8Array(32);
      words[i >> 2] |= j << ((3 - (i % 4)) * 8);
    }
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength | 0;
    for (j = 0; j < words.length; ) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash;
      hash = hash.slice(0, 8);
      for (i = 0; i < 64; i++) {
        const w15 = w[i - 15];
        const w2 = w[i - 2];
        const a = hash[0];
        const e = hash[4];
        const temp1 =
          hash[7] +
          (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & hash[5]) ^ (~e & hash[6])) +
          k[i] +
          (w[i] =
            i < 16
              ? w[i]
              : (w[i - 16] +
                  (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
                  w[i - 7] +
                  (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) |
                0);
        const temp2 =
          (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
          ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(temp1 + temp2) | 0].concat(hash);
        hash[4] = (hash[4] + temp1) | 0;
      }
      for (i = 0; i < 8; i++) {
        hash[i] = (hash[i] + oldHash[i]) | 0;
      }
    }
    const buffer = new Uint8Array(32);
    for (i = 0; i < 8; i++) {
      for (j = 3; j >= 0; j--) {
        buffer[i * 4 + (3 - j)] = (hash[i] >> (j * 8)) & 255;
      }
    }
    return buffer;
  }

  private base64UrlEncode(buffer: ArrayBuffer | Uint8Array): string {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  private parseTokenPayload(token: string): any {
    try {
      const parts = token.split('.');
      if (parts.length < 2) return null;
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const jsonPayload = decodeURIComponent(
        atob(base64)
          .split('')
          .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
          .join('')
      );
      return JSON.parse(jsonPayload);
    } catch {
      return null;
    }
  }

  private isTokenValid(token: string): boolean {
    try {
      const parts = token.split('.');
      if (parts.length < 2) return false;
      const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (!payload.exp) return true;
      return Date.now() < payload.exp * 1000;
    } catch {
      return false;
    }
  }

  public async loginWithGuestToken(guestToken: string): Promise<User | null> {
    const res: any = await this.api.postResource('login', {
      body: { guestToken },
      headers: { Accept: 'application/json' }
    });
    if (res?.token) {
      return await this.setToken(res.token);
    }
    throw new Error('Login failed: no token returned');
  }

  public getUserRoleKey(user?: User | null): string {
    const targetUser =
      this.isImpersonating && (!user || user.userId === this.originalUser?.userId)
        ? this.currentUser
        : (user || this.currentUser);

    if (!targetUser) return 'STANDARD_USER';
    if (targetUser.isGuest) return 'GUEST';
    if (targetUser.isAdministrator) return 'ADMINISTRATOR';
    if (targetUser.isManager) return 'MANAGER';
    if (targetUser.isAuditor) return 'AUDITOR';
    if (targetUser.customRoleIds && targetUser.customRoleIds.length > 0) return 'CUSTOM';
    return 'STANDARD_USER';
  }

  public getUserRoleName(user?: User | null): string {
    const targetUser =
      this.isImpersonating && (!user || user.userId === this.originalUser?.userId)
        ? this.currentUser
        : (user || this.currentUser);

    if (!targetUser) return '';
    if (targetUser.isGuest) return this.translate.instant('CONFIGURATIONS.GUEST_BADGE');
    if (targetUser.isAdministrator) return this.translate.instant('COMMON.ADMINISTRATOR');
    if (targetUser.isManager) return this.translate.instant('CONFIGURATIONS.MANAGER');
    if (targetUser.isAuditor) return this.translate.instant('CONFIGURATIONS.AUDITOR');
    if (targetUser.customRoleIds && targetUser.customRoleIds.length > 0) {
      return this.translate.instant('CONFIGURATIONS.CUSTOM_ROLE');
    }
    return this.translate.instant('CONFIGURATIONS.STANDARD_USER');
  }

  public hasElevatedRole(user?: User | null): boolean {
    const roleKey = this.getUserRoleKey(user);
    return roleKey !== 'STANDARD_USER';
  }

  public getUserRoles(
    user?: User | null,
    includeStandardIfEmpty = false
  ): Array<{ key: string; name: string; title?: string }> {
    const isTargetCurrentUser =
      !user ||
      user.userId === this.originalUser?.userId ||
      user.userId === this.currentUser?.userId;

    const targetUser =
      this.isImpersonating && isTargetCurrentUser
        ? this.currentUser
        : (user || this.currentUser);

    if (!targetUser) return [];

    if (targetUser.isGuest) {
      return [
        {
          key: 'role-guest',
          name: this.translate.instant('CONFIGURATIONS.GUEST_BADGE')
        }
      ];
    }

    const isCurrentImpersonated = this.isImpersonating && isTargetCurrentUser;

    // Apply configuration permissions ONLY for external users (e.g. in Configurations user list)
    // Never mutate the currently impersonated user object in place.
    if (
      this.configurations &&
      (this.configurations as any)?._hasRoleDefinitions &&
      !isCurrentImpersonated &&
      user &&
      user !== this.currentUser &&
      user.userId !== this.originalUser?.userId
    ) {
      User.applyConfigurationPermissions(targetUser, this.configurations);
    }

    const roles: Array<{ key: string; name: string; title?: string }> = [];

    if (targetUser.isAdministrator) {
      roles.push({
        key: 'role-administrator',
        name: this.translate.instant('COMMON.ADMINISTRATOR')
      });
    }

    if (targetUser.isManager) {
      roles.push({
        key: 'role-manager',
        name: this.translate.instant('CONFIGURATIONS.MANAGER')
      });
    }

    if (targetUser.isAuditor) {
      roles.push({
        key: 'role-auditor',
        name: this.translate.instant('CONFIGURATIONS.AUDITOR')
      });
    }

    // Custom roles with specific names
    const seenCustomRoleIds = new Set<string>();
    const customRoles = this.configurations?.customRoles || [];
    const userIdLower = (targetUser.userId || '').replace(/^@+/, '').toLowerCase().trim();

    for (const cr of customRoles) {
      if (seenCustomRoleIds.has(cr.id)) continue;
      const isExplicit =
        !isCurrentImpersonated &&
        (cr.userIds || []).some(id => {
          const cleanId = (id || '').replace(/^@+/, '').toLowerCase().trim();
          return Boolean(userIdLower && cleanId === userIdLower);
        });
      const matchedPattern =
        !isCurrentImpersonated &&
        (cr.extendedRolePatterns || []).find(p => User.matchesRolePattern(targetUser, p));
      const hasId = (targetUser.customRoleIds || []).includes(cr.id);

      if (isExplicit || matchedPattern || hasId) {
        seenCustomRoleIds.add(cr.id);
        roles.push({
          key: 'role-custom',
          name: cr.name,
          title: matchedPattern ? `${cr.name} (${matchedPattern})` : cr.name
        });
      }
    }

    if (!isCurrentImpersonated) {
      for (const src of targetUser.roleAssignmentSources || []) {
        if (src.roleId && !['ADMINISTRATOR', 'MANAGER', 'AUDITOR'].includes(src.roleId)) {
          if (!seenCustomRoleIds.has(src.roleId)) {
            seenCustomRoleIds.add(src.roleId);
            roles.push({
              key: 'role-custom',
              name: src.roleName || src.roleId,
              title:
                src.matchedExtendedRole && src.matchedExtendedRole !== 'manual'
                  ? `${src.roleName || src.roleId} (${src.matchedExtendedRole})`
                  : src.roleName || src.roleId
            });
          }
        }
      }
    }

    if (roles.length === 0 && includeStandardIfEmpty) {
      roles.push({
        key: 'role-standard',
        name: this.translate.instant('CONFIGURATIONS.STANDARD_USER')
      });
    }

    return roles;
  }
}
