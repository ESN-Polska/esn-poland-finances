import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, NgZone, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { IonContent, IonPopover } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../services/finances-state.service';
import { FinancesService } from '../../services/finances.service';
import { AppService } from '../../app.service';
import {
  ClosedYearAttachment,
  DEFAULT_FINANCES_PAGE_SECTIONS_ORDER,
  FinancesPageSection
} from '@models/configurations.model';

@Component({
  selector: 'app-finances',
  templateUrl: './finances.page.html',
  styleUrls: ['./finances.page.scss']
})
export class FinancesPage implements OnInit, AfterViewInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  private financesService = inject(FinancesService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private hostElRef = inject(ElementRef<HTMLElement>);
  private translate = inject(TranslateService);
  private cdr = inject(ChangeDetectorRef);
  private ngZone = inject(NgZone);
  public app = inject(AppService);

  @ViewChild(IonContent) private content?: IonContent;
  @ViewChild('subtabsNavWrapper') private subtabsNavWrapperRef?: ElementRef<HTMLElement>;
  @ViewChild('measureTabsBar') private measureTabsBarRef?: ElementRef<HTMLElement>;
  @ViewChild('measureMoreBtn') private measureMoreBtnRef?: ElementRef<HTMLElement>;
  @ViewChild('moreTabsPopover') private moreTabsPopoverRef?: IonPopover;

  visibleDesktopSubtabs: FinancesPageSection[] = [];
  overflowDesktopSubtabs: FinancesPageSection[] = [];
  private tabsResizeObserver?: ResizeObserver;
  private tabsMeasureFrameId?: number;
  private lastMeasuredTabsKey = '';

  activeYear: number = new Date().getFullYear();
  activeSubtab: string = 'SUMMARY';
  availableYears: number[] = [];
  closedYearStatements: ClosedYearAttachment[] = [];
  closedYearResolutions: ClosedYearAttachment[] = [];
  closedYearAuditArchives: ClosedYearAttachment[] = [];
  private readonly visitedSubtabs = new Set<string>();

  private scrollEl: HTMLElement | null = null;
  private scrollElListenersAttached = false;
  private userScrolledSinceSwitch = false;
  private isProgrammaticScroll = false;
  private awaitingRestoreFor: { year: number; subtab: string } | null = null;
  private restoreFrameId?: number;
  private restoreFrameId2?: number;
  private isViewActive = false;
  private subs: Subscription[] = [];

  private readonly onGestureScroll = () => this.onUserScrollActivity();
  private readonly onElementScroll = () => {
    if (!this.isProgrammaticScroll) {
      this.onUserScrollActivity();
      if (this.hasScrollableOuterContent()) {
        this.stateService.setLiveOuterScrollTop(
          this.activeSubtab,
          this.activeYear,
          Math.max(0, Math.round(this.scrollEl?.scrollTop || 0))
        );
      }
    }
  };

  ngOnInit(): void {
    this.stateService.refreshAvailableYears(this.app.configurations?.financesConfig?.firstYear);
    this.stateService.refreshArchivedStatus();
    let hasInitialYear = false;
    let hasInitialSubtab = false;

    this.subs.push(
      this.app.user$.subscribe((user) => {
        if (!user) return;
        this.ensureAccessibleSubtabOrRedirect();
        this.scheduleDesktopTabsMeasure();
      })
    );
    this.subs.push(
      this.translate.onLangChange.subscribe(() => {
        this.scheduleDesktopTabsMeasure();
      })
    );
    this.subs.push(
      this.stateService.activeYear$.subscribe((y) => {
        if (hasInitialYear && y !== this.activeYear) {
          this.persistCurrentScrollState(this.activeYear, this.activeSubtab);
          this.activeYear = y;
          this.prepareScrollRestore(this.activeYear, this.activeSubtab, false);
        } else {
          hasInitialYear = true;
          this.activeYear = y;
        }
        this.syncBrowserTitle();
        void this.loadClosedYearAttachments(y);
      })
    );
    this.subs.push(
      this.stateService.isArchived$.subscribe(() => {
        void this.loadClosedYearAttachments(this.activeYear);
        this.scheduleDesktopTabsMeasure();
      })
    );
    this.subs.push(
      this.stateService.activeSubtab$.subscribe((tab) => {
        const subtabChanged = hasInitialSubtab && tab !== this.activeSubtab;
        if (subtabChanged) {
          this.persistCurrentScrollState(this.activeYear, this.activeSubtab);
        }
        const initialMount = !hasInitialSubtab;
        hasInitialSubtab = true;
        this.activeSubtab = tab;
        if (tab) {
          this.visitedSubtabs.add(tab);
        }

        if (!this.ensureAccessibleSubtabOrRedirect()) {
          return;
        }

        this.syncBrowserTitle();
        this.scheduleDesktopTabsMeasure();

        const qp = this.route.snapshot.queryParams;
        const hasInitialDeepLink = initialMount && Boolean(qp['code'] || qp['targetId']);
        if (subtabChanged || initialMount) {
          this.prepareScrollRestore(this.activeYear, this.activeSubtab, hasInitialDeepLink, subtabChanged);
        }
      })
    );
    this.subs.push(
      this.stateService.availableYears$.subscribe((years) => (this.availableYears = years))
    );
    this.subs.push(
      this.stateService.contentRendered$.subscribe(({ subtab, year }) => {
        if (
          this.awaitingRestoreFor &&
          this.awaitingRestoreFor.subtab === subtab &&
          this.awaitingRestoreFor.year === year &&
          !this.userScrolledSinceSwitch
        ) {
          void this.scheduleScrollRestore(year, subtab);
        }
      })
    );
    this.subs.push(
      this.stateService.cancelScrollRestore$.subscribe((subtab) => {
        if (this.awaitingRestoreFor?.subtab === subtab) {
          this.awaitingRestoreFor = null;
          this.cancelScheduledRestoreFrames();
        }
      })
    );
    this.subs.push(
      this.stateService.postWorkspaceScrollRestore$.subscribe((req) => {
        if (req.year !== this.activeYear || req.subtab !== this.activeSubtab) {
          return;
        }
        void this.restoreScrollAfterWorkspaceClose(req);
      })
    );
  }

  ionViewWillEnter(): void {
    this.isViewActive = true;
    if (this.ensureAccessibleSubtabOrRedirect()) {
      this.syncBrowserTitle();
      this.stateService.notifyViewEntered();
    }
  }

  ionViewWillLeave(): void {
    this.isViewActive = false;
    this.app.clearPageTitleContext('FINANCES');
  }

  private syncBrowserTitle(): void {
    if (!this.isViewActive || !this.activeSubtab) return;
    this.app.setPageTitleContext({
      source: 'FINANCES',
      routePrefix: '/t/finances',
      labelKey: `FINANCES.PAGE_SECTIONS.${this.activeSubtab}`,
      sectionKey: 'COMMON.FINANCES',
      year: this.activeYear
    });
  }

  private isOnFinancesRoute(): boolean {
    const path = String(this.router?.url || '').split('?')[0];
    return path === '/t/finances' || path.startsWith('/t/finances/');
  }

  private ensureAccessibleSubtabOrRedirect(): boolean {
    if (!this.isOnFinancesRoute() || !this.app.currentUser) return true;
    const accessible = this.configuredSubtabs;
    if (accessible.length === 0) {
      this.app.goTo(['/t/home']);
      return false;
    }
    if (!this.canAccessSubtab(this.activeSubtab as FinancesPageSection)) {
      const fallback = accessible[0];
      this.activeSubtab = fallback;
      this.visitedSubtabs.add(fallback);
      this.stateService.setSubtab(fallback, Boolean(this.route.snapshot.queryParams['subtab']));
      return false;
    }
    this.visitedSubtabs.add(this.activeSubtab);
    return true;
  }

  hasVisitedSubtab(subtab: string): boolean {
    return this.visitedSubtabs.has(subtab) || this.activeSubtab === subtab;
  }

  async ngAfterViewInit(): Promise<void> {
    await this.ensureScrollElement();
    this.initDesktopTabsObserver();
    this.scheduleDesktopTabsMeasure();
  }

  ngOnDestroy(): void {
    this.isViewActive = false;
    this.app.clearPageTitleContext('FINANCES');
    this.persistCurrentScrollState(this.activeYear, this.activeSubtab);
    this.cancelScheduledRestoreFrames();
    if (this.tabsMeasureFrameId !== undefined) {
      cancelAnimationFrame(this.tabsMeasureFrameId);
      this.tabsMeasureFrameId = undefined;
    }
    this.tabsResizeObserver?.disconnect();
    this.tabsResizeObserver = undefined;
    if (this.scrollEl && this.scrollElListenersAttached) {
      this.scrollEl.removeEventListener('wheel', this.onGestureScroll);
      this.scrollEl.removeEventListener('touchmove', this.onGestureScroll);
      this.scrollEl.removeEventListener('scroll', this.onElementScroll);
      this.scrollElListenersAttached = false;
    }
    this.subs.forEach((s) => s.unsubscribe());
  }

  public onUserScrollActivity(): void {
    if (this.isProgrammaticScroll) return;
    this.userScrolledSinceSwitch = true;
    this.awaitingRestoreFor = null;
    this.cancelScheduledRestoreFrames();
  }

  private async ensureScrollElement(): Promise<HTMLElement | null> {
    if (this.scrollEl) return this.scrollEl;
    if (!this.content) return null;
    try {
      const el = await this.content.getScrollElement();
      this.scrollEl = el;
      if (el && !this.scrollElListenersAttached) {
        el.addEventListener('wheel', this.onGestureScroll, { passive: true });
        el.addEventListener('touchmove', this.onGestureScroll, { passive: true });
        el.addEventListener('scroll', this.onElementScroll, { passive: true });
        this.scrollElListenersAttached = true;
      }
      return el;
    } catch {
      return null;
    }
  }

  private cancelScheduledRestoreFrames(): void {
    if (this.restoreFrameId !== undefined) {
      cancelAnimationFrame(this.restoreFrameId);
      this.restoreFrameId = undefined;
    }
    if (this.restoreFrameId2 !== undefined) {
      cancelAnimationFrame(this.restoreFrameId2);
      this.restoreFrameId2 = undefined;
    }
  }

  private isSplitWorkspaceOpenInDom(): boolean {
    const activePanel = this.hostElRef.nativeElement?.querySelector?.('.subtabPanel:not([hidden])');
    return Boolean(activePanel?.querySelector?.('app-finances-split-workspace'));
  }

  private hasScrollableOuterContent(): boolean {
    return Boolean(
      this.scrollEl &&
        !this.isSplitWorkspaceOpenInDom() &&
        this.scrollEl.scrollHeight > this.scrollEl.clientHeight + 2
    );
  }

  private async restoreScrollAfterWorkspaceClose(req: {
    year: number;
    subtab: string;
    scrollTop: number;
    anchorDomId?: string;
    anchorOffsetTop?: number;
    focusActiveRowDomId?: string;
  }): Promise<void> {
    const { year, subtab, scrollTop, anchorDomId, anchorOffsetTop, focusActiveRowDomId } = req;
    this.cancelScheduledRestoreFrames();
    const el = await this.ensureScrollElement();
    if (!el) return;

    this.restoreFrameId = requestAnimationFrame(() => {
      this.restoreFrameId2 = requestAnimationFrame(() => {
        this.restoreFrameId = undefined;
        this.restoreFrameId2 = undefined;
        if (year !== this.activeYear || subtab !== this.activeSubtab || this.isSplitWorkspaceOpenInDom()) {
          return;
        }

        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        const clampedTop = Math.min(Math.max(0, scrollTop), maxScroll);
        this.isProgrammaticScroll = true;
        el.scrollTo({ top: clampedTop, behavior: 'auto' });

        if (focusActiveRowDomId) {
          const rowEl = document.getElementById(focusActiveRowDomId);
          if (rowEl) {
            const contRect = el.getBoundingClientRect();
            const rowRect = rowEl.getBoundingClientRect();
            const isVisible = rowRect.top >= contRect.top && rowRect.bottom <= contRect.bottom;
            if (!isVisible) {
              rowEl.scrollIntoView({ block: 'center', behavior: 'auto' });
            }
          }
        } else if (anchorDomId && anchorOffsetTop !== undefined) {
          const anchorEl = document.getElementById(anchorDomId);
          if (anchorEl) {
            const contRect = el.getBoundingClientRect();
            const anchorRect = anchorEl.getBoundingClientRect();
            const delta = (anchorRect.top - contRect.top) - anchorOffsetTop;
            if (Math.abs(delta) > 2) {
              const adjusted = Math.min(Math.max(0, Math.round(el.scrollTop + delta)), maxScroll);
              el.scrollTo({ top: adjusted, behavior: 'auto' });
            }
          }
        }

        this.stateService.setLiveOuterScrollTop(subtab, year, Math.max(0, Math.round(el.scrollTop || 0)));
        requestAnimationFrame(() => {
          this.isProgrammaticScroll = false;
        });
      });
    });
  }

  private persistCurrentScrollState(year: number, subtab: string): void {
    if (!subtab || !this.scrollEl) return;
    // Do not overwrite a saved position with 0 if the subtab had not finished restoring yet
    if (
      this.awaitingRestoreFor &&
      this.awaitingRestoreFor.year === year &&
      this.awaitingRestoreFor.subtab === subtab &&
      !this.userScrolledSinceSwitch
    ) {
      return;
    }
    const scrollTop = this.hasScrollableOuterContent()
      ? Math.max(0, Math.round(this.scrollEl.scrollTop || 0))
      : this.stateService.getLiveOuterScrollTop(subtab, year);
    this.stateService.saveSubtabViewState(subtab, { scrollTop }, year);
  }

  private prepareScrollRestore(
    year: number,
    subtab: string,
    hasDeepLink: boolean,
    resetToTopFirst: boolean = true
  ): void {
    this.cancelScheduledRestoreFrames();
    this.userScrolledSinceSwitch = false;

    if (resetToTopFirst) {
      this.isProgrammaticScroll = true;
      if (this.scrollEl) {
        this.scrollEl.scrollTo({ top: 0, behavior: 'auto' });
      } else {
        this.content?.scrollToTop(0);
      }
      requestAnimationFrame(() => {
        this.isProgrammaticScroll = false;
      });
    }

    if (hasDeepLink) {
      this.awaitingRestoreFor = null;
      return;
    }

    const saved = this.stateService.getSubtabViewState(subtab, year);
    const savedTop = Number(saved?.scrollTop) || 0;
    this.awaitingRestoreFor = savedTop > 0 ? { year, subtab } : null;
  }

  private async scheduleScrollRestore(year: number, subtab: string): Promise<void> {
    this.cancelScheduledRestoreFrames();
    const el = await this.ensureScrollElement();
    if (!el) return;

    this.restoreFrameId = requestAnimationFrame(() => {
      this.restoreFrameId2 = requestAnimationFrame(() => {
        this.restoreFrameId = undefined;
        this.restoreFrameId2 = undefined;
        if (
          this.userScrolledSinceSwitch ||
          !this.awaitingRestoreFor ||
          this.awaitingRestoreFor.year !== year ||
          this.awaitingRestoreFor.subtab !== subtab
        ) {
          return;
        }
        const targetTop = Number(this.stateService.getSubtabViewState(subtab, year)?.scrollTop) || 0;
        this.awaitingRestoreFor = null;
        if (targetTop <= 0) return;

        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        const clampedTop = Math.min(targetTop, maxScroll);
        this.isProgrammaticScroll = true;
        el.scrollTo({ top: clampedTop, behavior: 'auto' });
        requestAnimationFrame(() => {
          this.isProgrammaticScroll = false;
        });
      });
    });
  }

  onYearChange(year: number): void {
    this.stateService.setYear(year);
  }

  private async loadClosedYearAttachments(year: number): Promise<void> {
    if (!this.stateService.isArchived || this.configuredSubtabs.length === 0) {
      this.closedYearStatements = [];
      this.closedYearResolutions = [];
      this.closedYearAuditArchives = [];
      return;
    }
    try {
      const res = await this.financesService.getClosedYearAttachments(year);
      this.closedYearStatements = res?.financialStatementAttachments || [];
      this.closedYearResolutions = res?.resolutionAttachments || [];
      this.closedYearAuditArchives = res?.auditArchiveAttachments || [];
    } catch {
      this.closedYearStatements = [];
      this.closedYearResolutions = [];
      this.closedYearAuditArchives = [];
    }
  }

  onSubtabChange(subtab: string): void {
    this.stateService.setSubtab(subtab);
  }

  get isOverflowTabActive(): boolean {
    return this.overflowDesktopSubtabs.includes(this.activeSubtab as FinancesPageSection);
  }

  openMoreTabsPopover(ev: Event): void {
    ev.stopPropagation();
    const anchorTarget = (ev.currentTarget as HTMLElement | null) || ev.target;
    const anchorEvent = { target: anchorTarget } as unknown as MouseEvent;
    void this.moreTabsPopoverRef?.present(anchorEvent);
  }

  selectOverflowTab(tab: string): void {
    void this.moreTabsPopoverRef?.dismiss();
    this.onSubtabChange(tab);
  }

  private initDesktopTabsObserver(): void {
    const wrapper = this.subtabsNavWrapperRef?.nativeElement;
    if (!wrapper || typeof ResizeObserver === 'undefined') return;
    this.tabsResizeObserver?.disconnect();
    this.tabsResizeObserver = new ResizeObserver(() => {
      this.scheduleDesktopTabsMeasure();
    });
    this.tabsResizeObserver.observe(wrapper);
  }

  private scheduleDesktopTabsMeasure(): void {
    const tabs = this.configuredSubtabs;
    if (this.visibleDesktopSubtabs.length === 0 && this.overflowDesktopSubtabs.length === 0 && tabs.length > 0) {
      this.visibleDesktopSubtabs = [...tabs];
    }
    if (this.tabsMeasureFrameId !== undefined) {
      cancelAnimationFrame(this.tabsMeasureFrameId);
    }
    this.tabsMeasureFrameId = requestAnimationFrame(() => {
      this.tabsMeasureFrameId = undefined;
      this.recalculateDesktopTabsOverflow();
    });
  }

  private recalculateDesktopTabsOverflow(): void {
    const tabs = this.configuredSubtabs;
    const wrapper = this.subtabsNavWrapperRef?.nativeElement;
    const measureBar = this.measureTabsBarRef?.nativeElement;
    const measureMore = this.measureMoreBtnRef?.nativeElement;

    if (!wrapper || !measureBar || tabs.length === 0) {
      this.visibleDesktopSubtabs = [...tabs];
      this.overflowDesktopSubtabs = [];
      this.lastMeasuredTabsKey = '';
      return;
    }

    const availableWidth = wrapper.clientWidth;
    if (availableWidth <= 0) {
      this.visibleDesktopSubtabs = [...tabs];
      this.overflowDesktopSubtabs = [];
      this.lastMeasuredTabsKey = '';
      return;
    }

    const tabButtons = Array.from(
      measureBar.querySelectorAll<HTMLElement>('.desktopSubtabBtn:not(.moreBtn)')
    );
    if (tabButtons.length !== tabs.length) {
      this.visibleDesktopSubtabs = [...tabs];
      this.overflowDesktopSubtabs = [];
      this.lastMeasuredTabsKey = '';
      return;
    }

    const gapPx = 4;
    const widths = tabButtons.map((el) => el.getBoundingClientRect().width);
    const totalAllWidth = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, widths.length - 1) * gapPx;

    let visibleCount = tabs.length;
    if (totalAllWidth > availableWidth - 2) {
      const moreBtnWidth = (measureMore?.getBoundingClientRect().width || 82) + gapPx + 4;
      const budget = Math.max(0, availableWidth - moreBtnWidth);
      let used = 0;
      let count = 0;
      for (const w of widths) {
        const nextUsed = count === 0 ? w : used + gapPx + w;
        if (nextUsed <= budget) {
          used = nextUsed;
          count++;
        } else {
          break;
        }
      }
      visibleCount = Math.max(1, Math.min(count, tabs.length - 1));
    }

    const nextVisible = tabs.slice(0, visibleCount);
    const nextOverflow = tabs.slice(visibleCount);
    const langKey = this.translate.currentLang || '';
    const nextKey = `${langKey}|${nextVisible.join(',')}|${nextOverflow.join(',')}`;
    if (nextKey !== this.lastMeasuredTabsKey) {
      this.ngZone.run(() => {
        this.lastMeasuredTabsKey = nextKey;
        this.visibleDesktopSubtabs = nextVisible;
        this.overflowDesktopSubtabs = nextOverflow;
        this.cdr.detectChanges();
      });
    }
  }

  get configuredSubtabs(): FinancesPageSection[] {
    const list = this.app.configurations?.financesPageSectionsOrder?.length
      ? this.app.configurations.financesPageSectionsOrder
      : DEFAULT_FINANCES_PAGE_SECTIONS_ORDER;

    return list.filter((tab) => this.canAccessSubtab(tab));
  }

  canAccessSubtab(subtab: FinancesPageSection): boolean {
    return this.stateService.canAccessSubtab(subtab);
  }

  getSubtabLabelKey(subtab: FinancesPageSection | string): string {
    if (
      String(subtab || '').toUpperCase() === 'TRANSACTIONS' &&
      this.stateService.canAccessCashDesk &&
      !this.stateService.canAccessBankTransactions
    ) {
      return 'FINANCES.PAGE_SECTIONS.CASH_DESK';
    }
    return `FINANCES.PAGE_SECTIONS.${subtab}`;
  }
}
