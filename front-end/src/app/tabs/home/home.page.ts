import { Component, OnDestroy, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { LoadingController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { FinancialRequest } from '@models/financial-request.model';
import { AppPermission, Configurations, DEFAULT_CONFIGURATIONS } from '@models/configurations.model';
import { User } from '@models/user.model';
import { RequestsService } from '../../services/requests.service';
import { AppService } from '../../app.service';
import { ConfigurationsService } from '../configurations/configurations.service';
import { UsersService } from '../../common/users.service';
import { HomeTextModalComponent } from './homeTextModal.component';
import { HomeNoticeModalComponent } from './homeNoticeModal.component';

@Component({
  selector: 'app-home-tab',
  templateUrl: './home.page.html',
  styleUrls: ['./home.page.scss']
})
export class HomePage implements OnInit, OnDestroy {
  public readonly accessStatsFetchLimit = 100;
  public readonly accessStatsPageSize = 25;

  public latestRequest: FinancialRequest | null = null;
  public isLoading = true;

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
      window.open(url, '_blank', 'noopener');
    }
  }

  public openPrivacyPolicy(): void {
    const url = this.app.configurations?.privacyPolicyURL;
    if (url) {
      window.open(url, '_blank', 'noopener');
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

  public async ngOnInit(): Promise<void> {
    await this.loadData(true);
  }

  public ngOnDestroy(): void {
    if (this.statsSearchTimer) {
      clearTimeout(this.statsSearchTimer);
      this.statsSearchTimer = null;
    }
  }

  public async ionViewWillEnter(): Promise<void> {
    await this.loadData(false);
  }

  public async loadData(forceStats: boolean = false): Promise<void> {
    await Promise.all([
      this.loadRecentActivity(),
      this.loadAccessStatistics(forceStats)
    ]);
  }

  public async loadRecentActivity(): Promise<void> {
    this.isLoading = true;
    try {
      this.latestRequest = await this.requestsService.getLatestRequest();
    } catch (err) {
      console.error('Failed to load recent activity', err);
    } finally {
      this.isLoading = false;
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
          if (this.app.configurations) {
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
        (u.guestPosition || '').toLowerCase().includes(query) ||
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
      return user.guestPosition?.trim() || this.translate.instant('CONFIGURATIONS.GUEST_BADGE');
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
      if (this.app.currentUser && !this.app.isImpersonating) {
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

  public viewRequest(requestId: string): void {
    const [seq, year] = requestId.split('/');
    if (year && seq) {
      this.router.navigate(['/t/requests/view', year, seq]);
    } else {
      this.router.navigate(['/t/requests/view', encodeURIComponent(requestId)]);
    }
  }
}
