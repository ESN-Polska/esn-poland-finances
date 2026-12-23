import { Component, OnDestroy, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { LoadingController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancialRequest } from '@models/financial-request.model';
import { AdvanceRecord } from '@models/subledgers.model';
import { AppPermission, Configurations, DEFAULT_CONFIGURATIONS } from '@models/configurations.model';
import { User } from '@models/user.model';
import {
  ActionRequiredSummary,
  EMPTY_ACTION_REQUIRED_SUMMARY,
  RequestsService
} from '../../services/requests.service';
import { FinancesService } from '../../services/finances.service';
import { AppService } from '../../app.service';
import { ConfigurationsService } from '../configurations/configurations.service';
import { UsersService } from '../../common/users.service';
import { HomeTextModalComponent } from './homeTextModal.component';
import { HomeNoticeModalComponent } from './homeNoticeModal.component';
import { buildRequestRouteCommands, getRequestOriginLabel } from '../requests/utils/request-route.util';

@Component({
  selector: 'app-home-tab',
  templateUrl: './home.page.html',
  styleUrls: ['./home.page.scss']
})
export class HomePage implements OnInit, OnDestroy {
  public readonly accessStatsFetchLimit = 100;
  public readonly accessStatsPageSize = 25;
  public readonly recentActivityLimit = 3;

  public recentRequests: FinancialRequest[] = [];
  public myRequestsCount = 0;
  public pendingAdvancesToSettle: AdvanceRecord[] = [];
  public failedAvatarKeys = new Set<string>();
  public actionSummary: ActionRequiredSummary = EMPTY_ACTION_REQUIRED_SUMMARY;
  private actionSummarySub?: Subscription;

  public accessedUsers: User[] = [];
  public filteredAccessedUsers: User[] = [];
  public displayedAccessedUsers: User[] = [];
  public accessStatsVisibleLimit = this.accessStatsPageSize;
  public accessStatsHitBackendCap = false;
  public usersSearchQuery = '';
  public isLoadingUsers = false;

  private lastStatsLoadedAt = 0;
  private lastBackendStatsSearch = '';
  private statsSearchTimer: any = null;
  private statsRequestSeq = 0;

  constructor(
    public app: AppService,
    private router: Router,
    private requestsService: RequestsService,
    private financesService: FinancesService,
    private configurationsService: ConfigurationsService,
    private usersService: UsersService,
    private modalCtrl: ModalController,
    private loadingCtrl: LoadingController,
    private translate: TranslateService
  ) {}

  public get welcomeTitle(): string {
    const lang = (this.translate.currentLang as 'en' | 'pl') || 'en';
    return (
      this.app.configurations?.getHomeWelcomeTitle(lang) ||
      DEFAULT_CONFIGURATIONS.homeWelcomeTitle[lang] ||
      DEFAULT_CONFIGURATIONS.homeWelcomeTitle.en
    );
  }

  public get welcomeSubtitle(): string {
    const lang = (this.translate.currentLang as 'en' | 'pl') || 'en';
    return (
      this.app.configurations?.getHomeWelcomeSubtitle(lang) ||
      DEFAULT_CONFIGURATIONS.homeWelcomeSubtitle[lang] ||
      DEFAULT_CONFIGURATIONS.homeWelcomeSubtitle.en
    );
  }

  public get isNoticeActive(): boolean {
    return this.app.configurations?.isHomeNoticeActive() || false;
  }

  public get noticeType(): string {
    return this.app.configurations?.homeNotice?.type || 'info';
  }

  public get noticeText(): string {
    return this.app.configurations?.getHomeNoticeText(this.translate.currentLang) || '';
  }

  public get hasTermsOfService(): boolean {
    return !!this.app.configurations?.hasTermsOfService();
  }

  public get hasPrivacyPolicy(): boolean {
    return !!this.app.configurations?.hasPrivacyPolicy();
  }

  public get hasAnyLegalDocument(): boolean {
    return this.hasTermsOfService || this.hasPrivacyPolicy;
  }

  public openTermsOfService(): void {
    const url = this.app.configurations?.termsOfServiceURL;
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  public openPrivacyPolicy(): void {
    const url = this.app.configurations?.privacyPolicyURL;
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  public canEditHomeText(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.HOME.TEXT);
  }

  public canEditHomeNotice(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator) return true;
    if (user.isAuditorOnly) return false;
    return user.hasPermission(AppPermission.HOME.NOTICE);
  }

  public canViewStatistics(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    if (user.isAdministrator || user.isAuditor) return true;
    return user.hasPermission(AppPermission.HOME.STATISTICS);
  }

  public get canManageRequests(): boolean {
    return this.requestsService.canManageRequests();
  }

  public get canAccessPayouts(): boolean {
    return this.requestsService.canAccessPayouts();
  }

  public get actionQueueTitleKey(): string {
    const count = this.actionSummary.totalCount;
    if (count === 1) return 'HOME.ACTION_QUEUE.TITLE_ONE';
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
      return 'HOME.ACTION_QUEUE.TITLE_FEW';
    }
    return 'HOME.ACTION_QUEUE.TITLE_MANY';
  }

  public async ngOnInit(): Promise<void> {
    this.actionSummarySub = this.requestsService.actionRequiredSummary$.subscribe(summary => {
      this.actionSummary = summary;
    });
    await this.loadData(true);
  }

  public ngOnDestroy(): void {
    if (this.statsSearchTimer) {
      clearTimeout(this.statsSearchTimer);
      this.statsSearchTimer = null;
    }
    if (this.actionSummarySub) {
      this.actionSummarySub.unsubscribe();
    }
  }

  public async ionViewWillEnter(): Promise<void> {
    await this.loadData(false);
  }

  public async doRefresh(event: any): Promise<void> {
    try {
      await this.loadData(true);
    } finally {
      if (event?.target?.complete) {
        event.target.complete();
      }
    }
  }

  public async loadData(forceStats: boolean = false): Promise<void> {
    const tasks: Promise<any>[] = [
      this.loadRecentActivity(),
      this.loadPendingAdvances(),
      this.loadAccessStatistics(forceStats, forceStats ? this.usersSearchQuery : undefined)
    ];
    if (this.requestsService.canActOnRequests()) {
      tasks.push(this.requestsService.refreshAllRequestsIfStale(forceStats ? 0 : 15_000).catch(() => {}));
    }
    await Promise.all(tasks);
  }

  public async loadPendingAdvances(): Promise<void> {
    if (!this.app.currentUser || this.app.currentUser.isGuest) {
      this.pendingAdvancesToSettle = [];
      return;
    }
    try {
      const list = await this.financesService.getMyAdvances();
      this.pendingAdvancesToSettle = (list || []).filter(
        (a) => !a.isSettled && ['REQUESTED', 'CHANGES_REQUESTED'].includes(a.settlementRequest?.status || '')
      );
    } catch {
      this.pendingAdvancesToSettle = [];
    }
  }

  public openAdvanceSettlement(adv: AdvanceRecord): void {
    this.router.navigate(['/t/requests/settle-advance', adv.id]);
  }

  public async loadRecentActivity(): Promise<void> {
    try {
      if (this.recentRequests.length === 0) {
        const cached = await this.requestsService.getCachedRecentRequests(this.recentActivityLimit);
        if (cached.totalCount > 0 && this.recentRequests.length === 0) {
          this.recentRequests = cached.items;
          this.myRequestsCount = cached.totalCount;
        }
      }
      const { items, totalCount } = await this.requestsService.getRecentRequests(this.recentActivityLimit);
      this.recentRequests = items;
      this.myRequestsCount = totalCount;
    } catch (err) {
      console.error('Failed to load recent activity', err);
    }
  }

  public async loadAccessStatistics(force: boolean = false, backendSearch?: string): Promise<void> {
    if (!this.canViewStatistics()) return;
    const cleanSearch = String(backendSearch ?? '').trim();
    const now = Date.now();
    if (!force && !cleanSearch && this.lastStatsLoadedAt > 0 && now - this.lastStatsLoadedAt < 30_000) {
      return;
    }

    const seq = ++this.statsRequestSeq;
    this.isLoadingUsers = true;
    try {
      const users = await this.usersService.getAll({
        accessStatistics: true,
        includeGuests: true,
        limit: this.accessStatsFetchLimit,
        search: cleanSearch || undefined
      });
      if (seq !== this.statsRequestSeq) return;

      this.lastStatsLoadedAt = Date.now();
      this.lastBackendStatsSearch = cleanSearch;
      if (!cleanSearch) {
        this.accessStatsHitBackendCap = (users || []).length >= this.accessStatsFetchLimit;
      }

      // Also include guest invitations that have accessed/submitted or have lastAccessedAt
      const guestUsersFromInvites: User[] = [];
      const usersById = new Map((users || []).map(u => [u.userId, u]));

      for (const inv of this.app.configurations?.guestInvitations || []) {
        const accessTime = inv.lastAccessedAt || inv.submittedAt;
        const guestUserId = `guest_${inv.id.replace(/-/g, '').slice(0, 10)}`;
        const existingGuest = usersById.get(guestUserId);
        if (existingGuest) {
          if (accessTime) {
            const existingTime = new Date(existingGuest.lastAccessedAt || existingGuest.lastLoginAt || 0).getTime() || 0;
            const invTime = new Date(accessTime).getTime() || 0;
            if (invTime > existingTime) {
              existingGuest.lastAccessedAt = accessTime;
            }
          }
          if (!existingGuest.guestPurpose && inv.purpose) existingGuest.guestPurpose = inv.purpose;
          if (!existingGuest.guestPosition && inv.position) existingGuest.guestPosition = inv.position;
          if (!existingGuest.guestPositionPresetId && inv.positionPresetId) {
            existingGuest.guestPositionPresetId = inv.positionPresetId;
          }
        } else if (accessTime) {
          guestUsersFromInvites.push(
            new User({
              userId: guestUserId,
              email: inv.guestEmail,
              firstName: inv.guestName,
              lastName: '',
              isGuest: true,
              guestInvitationId: inv.id,
              guestPurpose: inv.purpose,
              guestPosition: inv.position,
              guestPositionPresetId: inv.positionPresetId,
              lastLoginAt: accessTime,
              lastAccessedAt: accessTime
            })
          );
        }
      }

      const allUsers = [...(users || []), ...guestUsersFromInvites];
      this.accessedUsers = allUsers
        .filter(u => !!(u.lastAccessedAt || u.lastLoginAt))
        .map(u => {
          if (this.app.configurations && ((this.app.configurations as any)?._hasRoleDefinitions || u.isGuest)) {
            User.applyConfigurationPermissions(u, this.app.configurations);
          }
          return u;
        })
        .sort((a, b) => {
          const aTime = new Date(a.lastAccessedAt || a.lastLoginAt).getTime() || 0;
          const bTime = new Date(b.lastAccessedAt || b.lastLoginAt).getTime() || 0;
          return bTime - aTime;
        });
      this.applyUsersFilter(true);
    } catch (err) {
      console.error('Failed to load user access statistics', err);
    } finally {
      if (seq === this.statsRequestSeq) {
        this.isLoadingUsers = false;
      }
    }
  }

  public onUsersSearchInput(): void {
    this.applyUsersFilter(true);
    if (!this.accessStatsHitBackendCap) return;

    const query = this.usersSearchQuery.trim();
    if (this.statsSearchTimer) {
      clearTimeout(this.statsSearchTimer);
    }
    if (query === this.lastBackendStatsSearch) return;
    this.statsSearchTimer = setTimeout(() => {
      void this.loadAccessStatistics(true, query);
    }, 300);
  }

  public applyUsersFilter(resetPagination: boolean = false): void {
    if (resetPagination) {
      this.accessStatsVisibleLimit = this.accessStatsPageSize;
    }
    const query = this.usersSearchQuery.trim().toLowerCase();
    if (!query) {
      this.filteredAccessedUsers = [...this.accessedUsers];
    } else {
      this.filteredAccessedUsers = this.accessedUsers.filter(u =>
        u.getDisplayName().toLowerCase().includes(query) ||
        u.userId.toLowerCase().includes(query) ||
        (u.email || '').toLowerCase().includes(query) ||
        (u.section || '').toLowerCase().includes(query) ||
        (u.sectionCode || '').toLowerCase().includes(query) ||
        (u.country || '').toLowerCase().includes(query) ||
        (u.guestPurpose || '').toLowerCase().includes(query) ||
        this.requestsService
          .getPresetSearchTokens('position', u.guestPositionPresetId, u.guestPosition)
          .some(t => t.includes(query)) ||
        (u.isGuest && ('guest'.includes(query) || 'gość'.includes(query)))
      );
    }
    this.updateDisplayedAccessedUsers();
  }

  private updateDisplayedAccessedUsers(): void {
    this.displayedAccessedUsers = this.filteredAccessedUsers.slice(0, this.accessStatsVisibleLimit);
  }

  public showMoreAccessStatistics(): void {
    this.accessStatsVisibleLimit += this.accessStatsPageSize;
    this.updateDisplayedAccessedUsers();
  }

  public get nextAccessStatisticsBatchCount(): number {
    const remaining = Math.max(0, this.filteredAccessedUsers.length - this.displayedAccessedUsers.length);
    return Math.min(this.accessStatsPageSize, remaining);
  }

  public formatAccessDate(isoDate: string): string {
    if (!isoDate) return '';
    try {
      return this.app.formatDate(isoDate, { includeTime: true });
    } catch {
      return isoDate;
    }
  }

  public getUserOrigin(user: User): string {
    if (user.isGuest) {
      const translatedPos = this.requestsService.resolvePresetText(
        'position',
        user.guestPositionPresetId,
        user.guestPosition,
        this.translate.currentLang || this.app.currentLanguage || 'pl'
      );
      return translatedPos?.trim() || this.translate.instant('CONFIGURATIONS.GUEST_BADGE');
    }
    return user.getOrigin(this.app.configurations?.usersOriginDisplay) || '';
  }

  public async editHomeText(): Promise<void> {
    if (!this.canEditHomeText()) return;

    const modal = await this.modalCtrl.create({
      component: HomeTextModalComponent,
      componentProps: {
        currentTitle: this.app.configurations?.homeWelcomeTitle,
        currentSubtitle: this.app.configurations?.homeWelcomeSubtitle
      }
    });
    await modal.present();

    const { data } = await modal.onDidDismiss();
    if (data?.title && data?.subtitle) {
      const updated = new Configurations(this.app.configurations);
      updated.homeWelcomeTitle = data.title;
      updated.homeWelcomeSubtitle = data.subtitle;
      await this.saveConfigurations(updated);
    }
  }

  public async editHomeNotice(): Promise<void> {
    if (!this.canEditHomeNotice()) return;

    const modal = await this.modalCtrl.create({
      component: HomeNoticeModalComponent,
      componentProps: {
        currentNotice: this.app.configurations?.homeNotice
      }
    });
    await modal.present();

    const { data } = await modal.onDidDismiss();
    if (data?.notice) {
      const updated = new Configurations(this.app.configurations);
      updated.homeNotice = data.notice;
      await this.saveConfigurations(updated);
    }
  }

  private async saveConfigurations(updated: Configurations): Promise<void> {
    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      const saved = await this.configurationsService.update(updated);
      this.app.configurations = saved;
      if (
        this.app.currentUser &&
        !this.app.isImpersonating &&
        ((this.app.configurations as any)?._hasRoleDefinitions || this.app.currentUser.isGuest)
      ) {
        User.applyConfigurationPermissions(this.app.currentUser, this.app.configurations);
      }
    } catch (err) {
      console.error('Failed to save configurations', err);
    } finally {
      await loading.dismiss();
    }
  }

  public goToRules(): void {
    this.router.navigate(['/t/rules']);
  }

  public goToSubmit(): void {
    this.router.navigate(['/t/requests/submit']);
  }

  public goToMyRequests(): void {
    this.router.navigate(['/t/requests']);
  }

  public getRequestActivityDate(req: FinancialRequest): string {
    return req.updatedAt || req.submittedAt || req.createdAt;
  }

  private getAvatarErrorKey(u: User): string {
    return `${u.userId || u.nickname || u.preferredUsername || ''}|${u.avatarURL || ''}`;
  }

  public hasAvatarError(u: User): boolean {
    return this.failedAvatarKeys.has(this.getAvatarErrorKey(u));
  }

  public onAvatarError(u: User): void {
    this.failedAvatarKeys.add(this.getAvatarErrorKey(u));
  }

  public viewRequest(requestId: string): void {
    const [seq, year] = requestId.split('/');
    if (year && seq) {
      this.router.navigate(['/t/requests/view', year, seq]);
    } else {
      this.router.navigate(['/t/requests/view', encodeURIComponent(requestId)]);
    }
  }

  public goToManageRequests(
    status: 'ACTION_REQUIRED' | 'SUBMITTED' | 'IN_REVIEW' | 'APPROVED' = 'ACTION_REQUIRED'
  ): void {
    this.requestsService.setPendingManageFilter({
      status,
      year: this.actionSummary.hasItemsFromOtherYears ? 'ALL' : undefined,
      resetOtherFilters: true
    });
    this.router.navigate(['/t/requests/manage']);
  }

  public goToPayouts(): void {
    this.router.navigate(['/t/requests/payouts']);
  }

  public openActionableRequest(req: FinancialRequest): void {
    if (!req?.requestId) return;
    if (this.canManageRequests) {
      this.router.navigate(buildRequestRouteCommands('review', req.requestId));
    } else if (this.canAccessPayouts) {
      this.router.navigate(['/t/requests/payouts']);
    } else {
      this.viewRequest(req.requestId);
    }
  }

  public getRequestWaitingDays(req: FinancialRequest): number {
    const ts = req.submittedAt || req.createdAt;
    if (!ts) return 0;
    const ms = new Date(ts).getTime();
    if (Number.isNaN(ms)) return 0;
    return Math.max(0, Math.floor((Date.now() - ms) / 86_400_000));
  }

  public getActionRequestOrigin(req: FinancialRequest): string {
    return getRequestOriginLabel(req, this.app.configurations?.usersOriginDisplay);
  }
}
