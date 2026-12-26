import { Component, HostBinding, HostListener, OnInit, OnDestroy } from '@angular/core';
import { Router } from '@angular/router';
import { MenuController, ModalController } from '@ionic/angular';
import { Subscription } from 'rxjs';
import { AppPermission } from '@models/configurations.model';
import { User } from '@models/user.model';
import { AppService } from '../app.service';
import { AssignedContextsService } from '../services/assigned-contexts.service';
import { RequestsService } from '../services/requests.service';

@Component({
  selector: 'app-tabs',
  templateUrl: 'tabs.component.html',
  styleUrls: ['tabs.component.scss']
})
export class TabsComponent implements OnInit, OnDestroy {
  public avatarError = false;
  public isMenuOpen = false;
  public actionRequiredCount = 0;
  private userSub?: Subscription;
  private actionSummarySub?: Subscription;
  private hasPromptedPrimarySection = false;

  @HostBinding('class.has-impersonation')
  public get hasImpersonation(): boolean {
    return this.app.isImpersonating;
  }

  constructor(
    public app: AppService,
    private assignedContextsService: AssignedContextsService,
    private requestsService: RequestsService,
    private menuCtrl: MenuController,
    private modalCtrl: ModalController,
    private router: Router
  ) {}

  public ngOnInit(): void {
    this.actionSummarySub = this.requestsService.actionRequiredSummary$.subscribe(summary => {
      this.actionRequiredCount = summary.totalCount;
    });

    this.userSub = this.app.user$.subscribe(user => {
      this.checkAndPromptPrimarySection(user);
      if (user && !user.isGuest) {
        void this.assignedContextsService
          .ensureTabAccessLoaded()
          .then(() => {
            if (
              this.assignedContextsService.canAccessMySectionTab ||
              this.assignedContextsService.canAccessMyBudgetTab
            ) {
              void this.assignedContextsService.ensureLoaded().catch(() => {});
            }
          })
          .catch(() => {});
      } else {
        this.assignedContextsService.clear();
      }

      if (user && this.requestsService.canActOnRequests(user)) {
        void this.requestsService.refreshAllRequestsIfStale(0).catch(() => {});
      } else {
        this.requestsService.clearAllRequestsState();
      }
    });
  }

  public ngOnDestroy(): void {
    if (this.userSub) {
      this.userSub.unsubscribe();
    }
    if (this.actionSummarySub) {
      this.actionSummarySub.unsubscribe();
    }
  }

  private async checkAndPromptPrimarySection(user: User | null): Promise<void> {
    if (!this.app.isReady || this.hasPromptedPrimarySection || this.app.isImpersonating) return;
    if (!user || user.isGuest) return;

    const availableSections = user.availableSections || [];
    const currentCode = user.sectionCode || user.section;
    const isCurrentSectionValid =
      availableSections.length === 0 ||
      availableSections.some(s => s.code === currentCode || s.name === currentCode);

    if (availableSections.length === 1 && !isCurrentSectionValid) {
      const only = availableSections[0];
      user.sectionCode = only.code;
      user.section = only.name;
      user.primarySectionChosen = true;
      this.app.updateCurrentUserRecord(user).catch(() => {});
      return;
    }

    if (
      (!user.primarySectionChosen || !isCurrentSectionValid) &&
      availableSections.length > 1
    ) {
      this.hasPromptedPrimarySection = true;
      try {
        const { SelectPrimarySectionModalComponent } = await import(
          './select-primary-section-modal/select-primary-section-modal.component'
        );
        const modal = await this.modalCtrl.create({
          component: SelectPrimarySectionModalComponent,
          componentProps: { user },
          cssClass: 'selectPrimarySectionModal',
          backdropDismiss: false
        });
        await modal.present();
      } catch (err) {
        console.error('Failed to open select primary section modal', err);
      }
    }
  }

  @HostListener('window:resize')
  public onResize(): void {
    // Triggers change detection on resize to smoothly adapt mode
  }

  @HostListener('document:visibilitychange')
  public onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      if (this.requestsService.canActOnRequests()) {
        void this.requestsService.refreshAllRequestsIfStale(60_000).catch(() => {});
      }
    }
  }

  @HostListener('window:keydown.escape', ['$event'])
  public onEscapeKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || !this.isMenuOpen) {
      return;
    }
    const overlays = Array.from(
      document.querySelectorAll('ion-modal, ion-alert, ion-popover, ion-action-sheet, ion-loading, ion-picker')
    );
    if (overlays.some((el) => !el.classList.contains('overlay-hidden'))) {
      return;
    }
    event.preventDefault();
    void this.closeMenu();
  }

  public async toggleMenu(): Promise<void> {
    const isOpen = await this.menuCtrl.isOpen('mainMenu');
    if (isOpen || this.isMenuOpen) {
      await this.closeMenu();
    } else {
      await this.openMenu();
    }
  }

  public async openMenu(): Promise<void> {
    this.isMenuOpen = true;
    await this.menuCtrl.open('mainMenu');
  }

  public async closeMenu(): Promise<void> {
    this.isMenuOpen = false;
    await this.menuCtrl.close('mainMenu');
  }

  public async toggleLanguage(): Promise<void> {
    await this.app.toggleLanguage();
  }

  public async navigateAndClose(route: string | any[]): Promise<void> {
    await this.closeMenu();
    this.app.goTo(route);
  }

  public isCurrentRoute(path: string): boolean {
    return this.router.url.startsWith(path);
  }

  public openAccountsProfile(identifier?: string | User): void {
    this.app.openAccountsProfile(identifier || this.app.currentUser || undefined);
  }

  public canAccessFinances(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
      user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
      user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      user.hasPermission(AppPermission.FINANCES.LINKS) ||
      user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
      user.hasPermission(AppPermission.FINANCES.FISCAL) ||
      user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
      user.hasPermission(AppPermission.FINANCES.TRANSACTIONS_BANK) ||
      user.hasPermission(AppPermission.FINANCES.TRANSACTIONS_CASH) ||
      user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
      user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      user.hasPermission(AppPermission.FINANCES.GRANTS) ||
      user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
      user.hasPermission(AppPermission.FINANCES.DELEGATIONS) ||
      user.hasPermission(AppPermission.FINANCES.INTERNAL) ||
      user.hasPermission(AppPermission.FINANCES.DEPOSITS)
    );
  }

  public canAccessMySection(): boolean {
    return this.assignedContextsService.canAccessMySectionTab;
  }

  public canAccessMyBudget(): boolean {
    return this.assignedContextsService.canAccessMyBudgetTab;
  }

  public canAccessConfigurations(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isAuditor ||
      Object.values(AppPermission.CONFIGURATIONS).some(perm => user.hasPermission(perm))
    );
  }

  public async logout(): Promise<void> {
    await this.closeMenu();
    this.app.clearReturnUrl();
    await this.app.logout();
  }
}
