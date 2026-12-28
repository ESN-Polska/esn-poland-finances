import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { AnnualBudget } from '@models/annual-budget.model';
import {
  getMeetingFolderDisplayName,
  MeetingFolderRecord,
  MeetingRecord,
  SubBudgetKind,
  SubBudgetLineItem,
  SubBudgetTermPeriod
} from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppPermission } from '@models/configurations.model';
import { SubBudgetEditModalComponent } from '../../modals/sub-budget-edit-modal/sub-budget-edit-modal.component';
import { SubBudgetFolderModalComponent } from '../../modals/sub-budget-folder-modal/sub-budget-folder-modal.component';
import { BudgetLinkedItemsModalComponent } from '../../modals/budget-linked-items-modal/budget-linked-items-modal.component';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip } from '../../utils/finances-table-export.util';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  copyCodeWithToast,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';

export type SubBudgetActivityFilter = 'ALL' | 'ACTIVE' | 'INACTIVE';

export interface FolderBucket {
  folder: MeetingFolderRecord;
  items: MeetingRecord[];
  totalRevenue: number;
  totalCost: number;
  actualResult: number;
  plannedAmount: number;
  pct: number | null;
}

@Component({
  selector: 'app-sub-budgets-subtab',
  templateUrl: './sub-budgets-subtab.component.html',
  styleUrls: ['./sub-budgets-subtab.component.scss']
})
export class SubBudgetsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(SubBudgetEditModalComponent) drawerEditorRef?: SubBudgetEditModalComponent;
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  meetings: MeetingRecord[] = [];
  folders: MeetingFolderRecord[] = [];
  budget: AnnualBudget | null = null;

  private _eventMeetings: MeetingRecord[] = [];
  private _operationalBudgets: MeetingRecord[] = [];
  private _eventTotals = { revenue: 0, cost: 0, result: 0 };
  private _operationalTotals: { planned: number; actual: number; pct: number | null } = {
    planned: 0,
    actual: 0,
    pct: null
  };
  private _folderBuckets: FolderBucket[] = [];
  private _operationalFolderBuckets: FolderBucket[] = [];
  private _unassignedEventMeetings: MeetingRecord[] = [];
  private _unassignedOperationalBudgets: MeetingRecord[] = [];

  loading: boolean = true;
  readonly skeletonSections = Array.from({ length: 2 });
  readonly skeletonRows = Array.from({ length: 5 });
  searchQuery: string = '';
  activityFilter: SubBudgetActivityFilter = 'ALL';

  highlightedMeetingId: string | null = null;
  highlightedLineCode: string | null = null;

  collapsedGroupIds = new Set<string>();
  collapsedFolderIds = new Set<string>();
  isOperationalSectionCollapsed: boolean = false;
  isMeetingsSectionCollapsed: boolean = false;

  private activeLoadedYear: number | null = null;
  private pendingTargetKey: string | null = null;
  private pendingOpenTargetKey: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private loadSeq = 0;
  private lastSyncedMeetingsEpoch: number | null = null;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  // Desktop split-workspace drawer state
  desktopDrawerMode: 'EDIT' | 'LINKED_ITEMS' | null = null;
  desktopLinkedProps: any = null;
  desktopActiveMeeting?: MeetingRecord;
  desktopDuplicateFrom?: MeetingRecord;
  desktopNextDisplayOrder?: number;
  desktopDefaultKind: SubBudgetKind = 'EVENT';
  desktopDefaultFolderId?: string;

  get isDesktopWorkspaceOpen(): boolean {
    return Boolean(this.desktopDrawerMode);
  }

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'] || this.route.snapshot.queryParams['code'];
    if (snapTarget) {
      this.pendingTargetKey = snapTarget;
      this.stateService.cancelPendingScrollRestore('SUB_BUDGETS');
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'SUB_BUDGETS' && (target.targetId || target.code)) {
          this.stateService.cancelPendingScrollRestore('SUB_BUDGETS');
          this.pendingTargetKey = target.code || target.targetId || null;
          if (target.openEditor) {
            this.pendingOpenTargetKey = this.pendingTargetKey;
          } else if (this.isDesktopWorkspaceOpen && (this.desktopDrawerMode !== 'EDIT' || this.desktopActiveMeeting?.id !== target.targetId)) {
            const editor = this.desktopDrawerMode === 'EDIT' ? this.drawerEditorRef : undefined;
            if (!editor?.hasUnsavedChanges()) {
              this.pendingOpenTargetKey = this.pendingTargetKey;
            } else {
              this.desktopDrawerMode = null;
              this.desktopLinkedProps = null;
              this.desktopActiveMeeting = undefined;
              this.desktopDuplicateFrom = undefined;
            }
          }
          if (this.pendingTargetKey && !this.loading && this.meetings.length > 0) {
            this.resolveHighlightTarget(this.pendingTargetKey);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'SUB_BUDGETS',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      canSilentReload: () =>
        !this.isDesktopWorkspaceOpen ||
        this.desktopDrawerMode !== 'EDIT' ||
        !this.drawerEditorRef?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.closeDesktopWorkspace();
          this.restoreViewState(year, { resetIfUnset: true });
        }
        this.activeLoadedYear = year;
      },
      load: (year, opts) => this.loadData(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (ev.kind === 'SUBLEDGER' && ev.subledgerType === 'meetings') {
          if (this.desktopDrawerMode === 'EDIT' && this.desktopActiveMeeting?.id === ev.id) {
            this.closeDesktopWorkspace();
          }
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.saveViewState();
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('SUB_BUDGETS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    const f = saved.filters || {};
    if (f['activityFilter'] !== undefined) {
      this.activityFilter = f['activityFilter'] as SubBudgetActivityFilter;
    } else if (reset) {
      this.activityFilter = 'ALL';
    }

    if (typeof f['isOperationalSectionCollapsed'] === 'boolean') {
      this.isOperationalSectionCollapsed = f['isOperationalSectionCollapsed'];
    } else if (reset) {
      this.isOperationalSectionCollapsed = false;
    }

    if (typeof f['isMeetingsSectionCollapsed'] === 'boolean') {
      this.isMeetingsSectionCollapsed = f['isMeetingsSectionCollapsed'];
    } else if (reset) {
      this.isMeetingsSectionCollapsed = false;
    }

    if (Array.isArray(f['collapsedFolderIds'])) {
      this.collapsedFolderIds = new Set<string>(f['collapsedFolderIds']);
    } else if (reset) {
      this.collapsedFolderIds.clear();
    }

    if (Array.isArray(f['collapsedGroupIds'])) {
      this.collapsedGroupIds = new Set<string>(f['collapsedGroupIds']);
    } else if (reset) {
      this.collapsedGroupIds.clear();
    }
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'SUB_BUDGETS',
      {
        searchQuery: this.searchQuery,
        filters: {
          activityFilter: this.activityFilter,
          isOperationalSectionCollapsed: this.isOperationalSectionCollapsed,
          isMeetingsSectionCollapsed: this.isMeetingsSectionCollapsed,
          collapsedFolderIds: Array.from(this.collapsedFolderIds),
          collapsedGroupIds: Array.from(this.collapsedGroupIds)
        }
      },
      year
    );
  }

  private resolveHighlightTarget(targetKey: string): void {
    const clean = (targetKey || '').trim();
    const cleanLower = clean.toLowerCase();
    if (!cleanLower) return;

    let match = this.meetings.find(
      (m) => m.id === clean || (m.code && m.code.trim().toLowerCase() === cleanLower)
    );
    let matchedChildCode: string | null = null;

    if (!match) {
      for (const m of this.meetings) {
        if (m.subBudgetKind === 'GROUP') {
          const line = (m.lines || []).find((ln) => (ln.code || '').trim().toLowerCase() === cleanLower);
          if (line) {
            match = m;
            matchedChildCode = line.code;
            break;
          }
        }
      }
    }

    if (!match) return;

    if (this.searchQuery.trim()) {
      this.searchQuery = '';
    }
    const isAct = this.isItemActive(match);
    if ((this.activityFilter === 'ACTIVE' && !isAct) || (this.activityFilter === 'INACTIVE' && isAct)) {
      this.activityFilter = 'ALL';
    }

    if (match.subBudgetKind === 'GROUP') {
      this.isOperationalSectionCollapsed = false;
      if (match.folderId) {
        this.collapsedFolderIds.delete(match.folderId);
      }
      this.collapsedGroupIds.delete(match.id);
      this.highlightedMeetingId = matchedChildCode ? null : match.id;
      this.highlightedLineCode = matchedChildCode;
    } else {
      this.isMeetingsSectionCollapsed = false;
      if (match.folderId) {
        this.collapsedFolderIds.delete(match.folderId);
      }
      this.highlightedMeetingId = match.id;
      this.highlightedLineCode = null;
    }

    this.pendingTargetKey = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedMeetingId = null;
      this.highlightedLineCode = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);

    const domId = matchedChildCode ? `sub-line-${matchedChildCode}` : `meeting-${match.id}`;
    scrollActiveFinancesRowIntoView(domId, 'smooth', 120);
    if (this.pendingOpenTargetKey && this.canEdit && !this.isArchived) {
      this.pendingOpenTargetKey = null;
      void this.openEditSubBudgetModal(match, undefined, { skipUnsavedCheck: true });
    } else {
      this.pendingOpenTargetKey = null;
    }
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('SUB_BUDGETS');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get canReorder(): boolean {
    return this.canEdit && !this.isArchived && !this.searchQuery.trim() && this.activityFilter === 'ALL';
  }

  async loadData(year: number, options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('SUB_BUDGETS');
    const silent = Boolean(options?.silent);
    const forceRefresh = Boolean(options?.forceRefresh);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.pendingTargetKey || this.highlightedMeetingId || this.highlightedLineCode);
    try {
      const [meetings, folders, budget] = await Promise.all([
        this.financesService.getMeetings(year, forceRefresh ? { forceRefresh: true } : undefined),
        this.financesService.getMeetingFolders(year, forceRefresh ? { forceRefresh: true } : undefined).catch(() => []),
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null)
      ]);
      if (seq !== this.loadSeq) return;
      this.meetings = meetings || [];
      if (
        this.isDesktopWorkspaceOpen &&
        this.desktopDrawerMode === 'EDIT' &&
        this.desktopActiveMeeting?.id &&
        !this.drawerEditorRef?.hasUnsavedChanges()
      ) {
        const refreshed = this.meetings.find((m) => m.id === this.desktopActiveMeeting!.id);
        if (refreshed) {
          this.desktopActiveMeeting = refreshed;
        }
      }
      this.folders = folders || [];
      this.budget = budget;
      this.refreshViewModel();
      if (this.pendingTargetKey) {
        this.resolveHighlightTarget(this.pendingTargetKey);
      }
      this.saveViewState(year);
      this.lastSyncedMeetingsEpoch = epochSnapshot;
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load sub-budgets data', err);
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedMeetingId || this.highlightedLineCode) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('SUB_BUDGETS');
          }
        } else {
          this.stateService.notifyContentRendered('SUB_BUDGETS', year);
        }
      }
    }
  }

  public isItemActive(m: MeetingRecord): boolean {
    return m.isActive !== false && (m.subBudgetKind === 'GROUP' || m.status !== 'SETTLED');
  }

  public hasActiveItems(items: MeetingRecord[]): boolean {
    return items.some((m) => this.isItemActive(m));
  }

  private matchesFilters(m: MeetingRecord): boolean {
    const activeOk =
      this.activityFilter === 'ALL' ||
      (this.activityFilter === 'ACTIVE' ? this.isItemActive(m) : !this.isItemActive(m));
    if (!activeOk) return false;

    if (!this.searchQuery.trim()) return true;
    const q = normalizeSearchText(this.searchQuery.trim());
    const matchedFolder = m.folderId ? this.folders.find((f) => f.id === m.folderId) : undefined;
    const folderName = getMeetingFolderDisplayName(matchedFolder, this.app.currentLanguage);
    const lineMatch = (m.lines || []).some(
      (ln) =>
        matchesSearch(ln.code, q) ||
        matchesSearch(ln.name, q) ||
        matchesSearch(ln.expenseBudgetCode, q) ||
        matchesSearch(ln.notes, q)
    );
    return (
      lineMatch ||
      matchesSearch(m.code, q) ||
      matchesSearch(m.name, q) ||
      matchesSearch(m.ownerName, q) ||
      matchesSearch(m.termPeriod, q) ||
      matchesSearch(folderName, q) ||
      matchesSearch(matchedFolder?.namePl, q) ||
      matchesSearch(matchedFolder?.nameEn, q) ||
      matchesSearch(m.city, q) ||
      matchesSearch(m.budgetCode, q) ||
      matchesSearch(m.revenueBudgetCode, q) ||
      matchesSearch(m.expenseBudgetCode, q) ||
      matchesSearch(m.notes, q)
    );
  }

  public get hasActiveFilters(): boolean {
    return Boolean(this.searchQuery.trim() || this.activityFilter !== 'ALL');
  }

  public resetFilters(): void {
    this.searchQuery = '';
    this.activityFilter = 'ALL';
    this.refreshViewModel();
  }

  public refreshViewModel(): void {
    const operational: MeetingRecord[] = [];
    const events: MeetingRecord[] = [];
    for (const m of this.meetings) {
      if (!this.matchesFilters(m)) continue;
      if (m.subBudgetKind === 'GROUP') {
        operational.push(m);
      } else {
        events.push(m);
      }
    }

    this._operationalBudgets = operational;
    this._eventMeetings = events;

    const opPlanned = operational.reduce((s, m) => s + (Number(m.plannedAmount) || 0), 0);
    const opActual = operational.reduce((s, m) => s + (Number(m.totalCost) || 0), 0);
    this._operationalTotals = {
      planned: Math.round(opPlanned * 100) / 100,
      actual: Math.round(opActual * 100) / 100,
      pct: opPlanned > 0 ? Math.round((opActual / opPlanned) * 1000) / 10 : null
    };

    const evRev = events.reduce((s, m) => s + (Number(m.totalRevenue) || 0), 0);
    const evCost = events.reduce((s, m) => s + (Number(m.totalCost) || 0), 0);
    const evRes = events.reduce((s, m) => s + (Number(m.actualResult) || 0), 0);
    this._eventTotals = {
      revenue: Math.round(evRev * 100) / 100,
      cost: Math.round(evCost * 100) / 100,
      result: Math.round(evRes * 100) / 100
    };

    this._folderBuckets = this.buildFolderBuckets('EVENT', events);
    this._operationalFolderBuckets = this.buildFolderBuckets('GROUP', operational);

    const validEventFolderIds = new Set(
      this.folders.filter((f) => (f.folderKind || 'EVENT') === 'EVENT').map((f) => f.id)
    );
    this._unassignedEventMeetings = events.filter((m) => !m.folderId || !validEventFolderIds.has(m.folderId));

    const validGroupFolderIds = new Set(
      this.folders.filter((f) => f.folderKind === 'GROUP').map((f) => f.id)
    );
    this._unassignedOperationalBudgets = operational.filter((m) => !m.folderId || !validGroupFolderIds.has(m.folderId));
    if (!this.loading && this.activeLoadedYear !== null) {
      this.saveViewState(this.activeLoadedYear);
    }
  }

  get operationalBudgets(): MeetingRecord[] {
    return this._operationalBudgets;
  }

  get eventMeetings(): MeetingRecord[] {
    return this._eventMeetings;
  }

  get operationalTotals(): { planned: number; actual: number; pct: number | null } {
    return this._operationalTotals;
  }

  get eventTotals(): { revenue: number; cost: number; result: number } {
    return this._eventTotals;
  }

  public getFolderDisplayName(folder?: MeetingFolderRecord | null): string {
    return getMeetingFolderDisplayName(folder, this.app.currentLanguage);
  }

  public trackByBucketId(_index: number, bucket: FolderBucket): string {
    return bucket.folder.id;
  }

  public trackByMeetingId(_index: number, item: MeetingRecord): string {
    return item.id;
  }

  private buildFolderBuckets(folderKind: SubBudgetKind, sourceItems: MeetingRecord[]): FolderBucket[] {
    const q = this.searchQuery.trim() ? normalizeSearchText(this.searchQuery.trim()) : '';
    return this.folders
      .filter((f) => (f.folderKind || 'EVENT') === folderKind)
      .map((folder) => {
        const items = sourceItems.filter((m) => m.folderId === folder.id);
        const totalRevenue = Math.round(items.reduce((s, m) => s + (Number(m.totalRevenue) || 0), 0) * 100) / 100;
        const totalCost = Math.round(items.reduce((s, m) => s + (Number(m.totalCost) || 0), 0) * 100) / 100;
        const actualResult = Math.round(items.reduce((s, m) => s + (Number(m.actualResult) || 0), 0) * 100) / 100;
        const plannedAmount = Math.round(items.reduce((s, m) => s + (Number(m.plannedAmount) || 0), 0) * 100) / 100;
        return {
          folder,
          items,
          totalRevenue,
          totalCost,
          actualResult,
          plannedAmount,
          pct: plannedAmount > 0 ? Math.round((totalCost / plannedAmount) * 1000) / 10 : null
        };
      })
      .filter((bucket) => {
        if (!q && this.activityFilter === 'ALL') return true;
        return (
          bucket.items.length > 0 ||
          (q
            ? matchesSearch(this.getFolderDisplayName(bucket.folder), q) ||
              matchesSearch(bucket.folder.namePl, q) ||
              matchesSearch(bucket.folder.nameEn, q) ||
              matchesSearch(bucket.folder.name, q)
            : false)
        );
      });
  }

  get folderBuckets(): FolderBucket[] {
    return this._folderBuckets;
  }

  get operationalFolderBuckets(): FolderBucket[] {
    return this._operationalFolderBuckets;
  }

  get unassignedEventMeetings(): MeetingRecord[] {
    return this._unassignedEventMeetings;
  }

  get unassignedOperationalBudgets(): MeetingRecord[] {
    return this._unassignedOperationalBudgets;
  }

  getPct(actual: number | undefined, planned: number | undefined): number | null {
    const p = Number(planned) || 0;
    if (p <= 0) return null;
    return Math.round(((Number(actual) || 0) / p) * 1000) / 10;
  }

  getTermLabelKey(term?: SubBudgetTermPeriod): string {
    switch (term) {
      case 'H1':
        return 'FINANCES.MEETINGS.TERM_H1';
      case 'H2':
        return 'FINANCES.MEETINGS.TERM_H2';
      case 'FULL_YEAR':
        return 'FINANCES.MEETINGS.TERM_FULL_YEAR';
      case 'CUSTOM':
        return 'FINANCES.MEETINGS.TERM_CUSTOM';
      default:
        return '';
    }
  }

  toggleGroupCollapse(id: string): void {
    if (this.collapsedGroupIds.has(id)) {
      this.collapsedGroupIds.delete(id);
    } else {
      this.collapsedGroupIds.add(id);
    }
    this.saveViewState();
  }

  isGroupCollapsed(id: string): boolean {
    return this.collapsedGroupIds.has(id);
  }

  toggleFolderCollapse(id: string): void {
    if (this.collapsedFolderIds.has(id)) {
      this.collapsedFolderIds.delete(id);
    } else {
      this.collapsedFolderIds.add(id);
    }
    this.saveViewState();
  }

  isFolderCollapsed(id: string): boolean {
    return this.collapsedFolderIds.has(id);
  }

  get areAllMeetingFoldersCollapsed(): boolean {
    const folders = this.folderBuckets;
    if (folders.length === 0) return false;
    return folders.every((b) => this.collapsedFolderIds.has(b.folder.id));
  }

  toggleMeetingFoldersCollapse(event?: Event): void {
    if (event) event.stopPropagation();
    const shouldExpand = this.areAllMeetingFoldersCollapsed;
    if (shouldExpand) {
      this.isMeetingsSectionCollapsed = false;
      for (const b of this.folderBuckets) {
        this.collapsedFolderIds.delete(b.folder.id);
      }
    } else {
      for (const b of this.folderBuckets) {
        this.collapsedFolderIds.add(b.folder.id);
      }
    }
    this.saveViewState();
  }

  areFolderGroupsCollapsed(bucket: FolderBucket): boolean {
    if (!bucket.items.length) return false;
    return bucket.items.every((g) => this.collapsedGroupIds.has(g.id));
  }

  toggleOperationalFolderGroupsCollapse(bucket: FolderBucket, event?: Event): void {
    if (event) event.stopPropagation();
    if (!bucket.items.length) return;
    this.isOperationalSectionCollapsed = false;
    this.collapsedFolderIds.delete(bucket.folder.id);
    const shouldExpand = this.areFolderGroupsCollapsed(bucket);
    for (const g of bucket.items) {
      if (shouldExpand) {
        this.collapsedGroupIds.delete(g.id);
      } else {
        this.collapsedGroupIds.add(g.id);
      }
    }
    this.saveViewState();
  }

  get areAllOperationalChildrenCollapsed(): boolean {
    const folders = this.operationalFolderBuckets;
    const groups = this.operationalBudgets;
    if (folders.length === 0 && groups.length === 0) return false;
    const allFoldersCollapsed = folders.every((b) => this.collapsedFolderIds.has(b.folder.id));
    const allGroupsCollapsed = groups.every((g) => this.collapsedGroupIds.has(g.id));
    return allFoldersCollapsed && allGroupsCollapsed;
  }

  toggleOperationalChildrenCollapse(event?: Event): void {
    if (event) event.stopPropagation();
    const shouldExpand = this.areAllOperationalChildrenCollapsed;
    if (shouldExpand) {
      this.isOperationalSectionCollapsed = false;
      for (const b of this.operationalFolderBuckets) {
        this.collapsedFolderIds.delete(b.folder.id);
      }
      for (const g of this.operationalBudgets) {
        this.collapsedGroupIds.delete(g.id);
      }
    } else {
      for (const b of this.operationalFolderBuckets) {
        this.collapsedFolderIds.add(b.folder.id);
      }
      for (const g of this.operationalBudgets) {
        this.collapsedGroupIds.add(g.id);
      }
    }
    this.saveViewState();
  }

  jumpToBudgetLine(code: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async copyCode(code: string | undefined, event?: Event): Promise<void> {
    await copyCodeWithToast(code, this.toastCtrl, this.translate, event);
  }

  async openLinkedItemsForGroup(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const targets = (m.lines || [])
      .filter((ln) => Boolean(ln.code))
      .map((ln) => ({ code: ln.code, lineType: 'EXPENSE' as const }));
    await this.presentLinkedItemsModal({
      title: m.name,
      isGroup: true,
      lineType: 'EXPENSE',
      targets,
      plannedAmount: Number(m.plannedAmount) || 0
    });
  }

  async openLinkedItemsForGroupLine(m: MeetingRecord, ln: SubBudgetLineItem, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!ln.code) return;
    await this.presentLinkedItemsModal({
      title: `${ln.name} (${m.name})`,
      code: ln.code,
      lineType: 'EXPENSE',
      targets: [{ code: ln.code, lineType: 'EXPENSE' as const }],
      plannedAmount: Number(ln.plannedAmount) || 0
    });
  }

  async openLinkedItemsForEvent(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!m.code) return;
    await this.presentLinkedItemsModal({
      title: m.name,
      code: m.code,
      targets: [{ code: m.code }]
    });
  }

  private async presentLinkedItemsModal(props: Record<string, any>): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const editor = this.desktopDrawerMode === 'EDIT' ? this.drawerEditorRef : undefined;
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, editor);
        if (!canSwitch) return;
      }
      this.desktopActiveMeeting = undefined;
      this.desktopDuplicateFrom = undefined;
      this.desktopLinkedProps = { ...props };
      this.desktopDrawerMode = 'LINKED_ITEMS';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetLinkedItemsModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        budget: this.budget,
        canEdit: this.canEdit,
        isArchived: this.isArchived,
        onDataChanged: () => this.onLinkedItemsDataChanged(),
        ...props
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.needsReload && this.lastSyncedMeetingsEpoch !== this.financesService.getDomainEpoch('SUB_BUDGETS')) {
      await this.loadData(this.stateService.activeYear, { silent: true, forceRefresh: true });
    }
  }

  // ==========================================
  // FOLDERS (Meetings & Projects Categories)
  // ==========================================

  async openAddFolderAlert(folderKind: SubBudgetKind = 'EVENT', event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    const maxOrder = this.folders.reduce(
      (max, f, idx) => Math.max(max, f.displayOrder !== undefined ? f.displayOrder : idx),
      -1
    );
    const modal = await this.modalCtrl.create({
      component: SubBudgetFolderModalComponent,
      componentProps: {
        folderKind,
        year: this.stateService.activeYear,
        nextDisplayOrder: maxOrder + 1
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.folder) {
      this.folders.push(data.folder);
      this.refreshViewModel();
    }
  }

  async openEditFolderAlert(folder: MeetingFolderRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    const modal = await this.modalCtrl.create({
      component: SubBudgetFolderModalComponent,
      componentProps: {
        folder,
        folderKind: folder.folderKind || 'EVENT',
        year: folder.year || this.stateService.activeYear
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.folder) {
      const idx = this.folders.findIndex((f) => f.id === folder.id);
      if (idx >= 0) this.folders[idx] = data.folder;
      this.refreshViewModel();
    }
  }

  async deleteFolder(folder: MeetingFolderRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.DELETE_FOLDER'),
      message: this.translate.instant('FINANCES.MEETINGS.DELETE_FOLDER_CONFIRM_MSG', { name: this.getFolderDisplayName(folder) }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loading = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.DELETING')
            });
            await loading.present();
            try {
              await this.financesService.deleteSubledgerItem('meeting_folders', folder.id);
              this.folders = this.folders.filter((f) => f.id !== folder.id);
              this.meetings.forEach((m) => {
                if (m.folderId === folder.id) {
                  m.folderId = undefined;
                }
              });
              this.refreshViewModel();
            } catch (err: any) {
              console.error('Failed to delete folder', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
                color: 'danger'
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

  // ==========================================
  // SUB-BUDGETS CRUD & REORDERING
  // ==========================================

  async exportSubBudgets(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('SUB_BUDGETS')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    interface SubBudgetExportRow {
      kind: string;
      groupOrFolder: string;
      code: string;
      name: string;
      parentLine: string;
      planned: number;
      revenue: number;
      cost: number;
      result: number;
      status: string;
    }

    const folderMap = new Map(this.folders.map((f) => [f.id, this.getFolderDisplayName(f)]));
    const rows: SubBudgetExportRow[] = [];

    for (const grp of this.operationalBudgets) {
      const fName = grp.folderId ? (folderMap.get(grp.folderId) || '') : '';
      const groupLabel = [fName, grp.name].filter(Boolean).join(' / ');
      if (grp.lines && grp.lines.length > 0) {
        for (const ln of grp.lines) {
          rows.push({
            kind: 'GROUP',
            groupOrFolder: groupLabel,
            code: ln.code || '',
            name: ln.name || '',
            parentLine: ln.expenseBudgetCode || grp.expenseBudgetCode || '',
            planned: Number(ln.plannedAmount) || 0,
            revenue: 0,
            cost: Number(ln.actualAmount) || 0,
            result: Math.round(((Number(ln.plannedAmount) || 0) - (Number(ln.actualAmount) || 0)) * 100) / 100,
            status: grp.isActive !== false ? 'ACTIVE' : 'INACTIVE'
          });
        }
      } else {
        rows.push({
          kind: 'GROUP',
          groupOrFolder: fName,
          code: grp.code || '',
          name: grp.name || '',
          parentLine: grp.expenseBudgetCode || '',
          planned: Number(grp.plannedAmount) || 0,
          revenue: 0,
          cost: Number(grp.totalCost) || 0,
          result: Number(grp.actualResult) || 0,
          status: grp.isActive !== false ? 'ACTIVE' : 'INACTIVE'
        });
      }
    }

    for (const ev of this.eventMeetings) {
      const fName = ev.folderId ? (folderMap.get(ev.folderId) || '') : '';
      rows.push({
        kind: 'EVENT',
        groupOrFolder: fName,
        code: ev.code || '',
        name: ev.name || '',
        parentLine: [ev.revenueBudgetCode, ev.expenseBudgetCode].filter(Boolean).join(' / '),
        planned: Number(ev.plannedAmount) || 0,
        revenue: Number(ev.totalRevenue) || 0,
        cost: Number(ev.totalCost) || 0,
        result: Number(ev.actualResult) || 0,
        status: ev.status || ''
      });
    }

    const activeFilters: FinancesExportFilterChip[] = [];
    if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    if (this.activityFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.STATUS'), value: this.activityFilter });

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.SUB_BUDGETS')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `subbudgets_${year}`,
      rows,
      activeFilters,
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('COMMON.TYPE'), value: (r: SubBudgetExportRow) => r.kind },
        { header: this.translate.instant('FINANCES.MEETINGS.FOLDER_LABEL'), value: (r: SubBudgetExportRow) => r.groupOrFolder },
        { header: this.translate.instant('COMMON.CODE'), value: (r: SubBudgetExportRow) => r.code },
        { header: this.translate.instant('COMMON.NAME'), value: (r: SubBudgetExportRow) => r.name },
        { header: this.translate.instant('COMMON.BUDGET_LINE'), value: (r: SubBudgetExportRow) => r.parentLine },
        { header: this.translate.instant('COMMON.PLAN'), value: (r: SubBudgetExportRow) => r.planned, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('COMMON.REVENUE'), value: (r: SubBudgetExportRow) => r.revenue, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('COMMON.EXPENSES'), value: (r: SubBudgetExportRow) => r.cost, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.MEETINGS.COL_RESULT'), value: (r: SubBudgetExportRow) => r.result, currency: 'PLN', forceSign: true, isNumeric: true },
        { header: this.translate.instant('COMMON.STATUS'), value: (r: SubBudgetExportRow) => r.status }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get orderedMeetingsForDrawer(): MeetingRecord[] {
    return [...this.eventMeetings, ...this.operationalBudgets];
  }

  get activeDesktopIndex(): number {
    if (!this.desktopActiveMeeting?.id) return -1;
    return this.orderedMeetingsForDrawer.findIndex((m) => m.id === this.desktopActiveMeeting?.id);
  }

  get hasPrevDesktopMeeting(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopMeeting(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.orderedMeetingsForDrawer.length - 1;
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedMeetingId = null;
      this.highlightedLineCode = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedMeetingId = null;
    this.highlightedLineCode = null;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    const editor = this.desktopDrawerMode === 'EDIT' ? this.drawerEditorRef : undefined;
    if (!editor?.hasUnsavedChanges()) {
      this.desktopDrawerMode = null;
      this.desktopLinkedProps = null;
      this.desktopActiveMeeting = undefined;
      this.desktopDuplicateFrom = undefined;
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingMeeting(dir: 'PREV' | 'NEXT'): Promise<void> {
    const list = this.orderedMeetingsForDrawer;
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    await this.openEditSubBudgetModal(list[nextIdx], undefined, { scrollToRow: true });
  }

  async onDesktopMeetingSaved(ev: {
    meeting: MeetingRecord;
    replaceMeetingId?: string;
    expandFolderId?: string;
  }): Promise<void> {
    if (ev.replaceMeetingId) {
      const idx = this.meetings.findIndex((item) => item.id === ev.replaceMeetingId);
      if (idx >= 0) {
        this.meetings[idx] = ev.meeting;
      }
    } else {
      this.meetings.push(ev.meeting);
      if (ev.expandFolderId) {
        this.collapsedFolderIds.delete(ev.expandFolderId);
      }
    }
    this.desktopActiveMeeting = ev.meeting;
    this.desktopDuplicateFrom = undefined;
    this.highlightedMeetingId = ev.meeting.id;
    this.scheduleClearHighlight();
    this.refreshViewModel();
    await this.ensureOrderedMeetingsPersisted();
  }

  private closeDesktopWorkspace(): void {
    this.desktopDrawerMode = null;
    this.desktopLinkedProps = null;
    this.desktopActiveMeeting = undefined;
    this.desktopDuplicateFrom = undefined;
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const editor = this.desktopDrawerMode === 'EDIT' ? this.drawerEditorRef : undefined;
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, editor);
    if (!canClose) return;
    const wasLinkedItems = this.desktopDrawerMode === 'LINKED_ITEMS';
    this.closeDesktopWorkspace();
    if (
      ev?.externalChanges &&
      (!wasLinkedItems || this.lastSyncedMeetingsEpoch !== this.financesService.getDomainEpoch('SUB_BUDGETS'))
    ) {
      await this.loadData(this.stateService.activeYear, { silent: true, forceRefresh: true });
    }
  }

  onLinkedItemsDataChanged(): void {
    void this.loadData(this.stateService.activeYear, { silent: true, forceRefresh: true });
  }

  async openAddSubBudgetModal(
    kind: SubBudgetKind = 'EVENT',
    defaultFolderId?: string,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    await this.presentSubBudgetModal(
      {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        nextDisplayOrder: this.computeNextDisplayOrder(),
        defaultKind: kind,
        folders: this.folders,
        defaultFolderId
      },
      { expandFolderId: defaultFolderId }
    );
  }

  async openDuplicateSubBudgetModal(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    await this.presentSubBudgetModal(
      {
        duplicateFrom: m,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        nextDisplayOrder: this.computeNextDisplayOrder(),
        defaultKind: m.subBudgetKind || 'EVENT',
        folders: this.folders
      },
      { expandFolderId: m.folderId }
    );
  }

  async openEditSubBudgetModal(
    m: MeetingRecord,
    event?: Event,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    await this.presentSubBudgetModal(
      {
        meeting: m,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        folders: this.folders
      },
      {
        replaceMeetingId: m.id,
        skipUnsavedCheck: options?.skipUnsavedCheck,
        scrollToRow: options?.scrollToRow
      }
    );
  }

  private computeNextDisplayOrder(): number {
    const maxOrder = this.meetings.reduce(
      (max, m, idx) => Math.max(max, m.displayOrder !== undefined ? m.displayOrder : idx),
      -1
    );
    return maxOrder + 1;
  }

  private async presentSubBudgetModal(
    componentProps: Record<string, any>,
    opts?: {
      replaceMeetingId?: string;
      expandFolderId?: string;
      skipUnsavedCheck?: boolean;
      scrollToRow?: boolean;
    }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      const targetMeeting: MeetingRecord | undefined = componentProps['meeting'];
      const wasEditOpen = this.desktopDrawerMode === 'EDIT';
      if (this.isDesktopWorkspaceOpen) {
        if (wasEditOpen && targetMeeting && this.desktopActiveMeeting?.id === targetMeeting.id && !componentProps['duplicateFrom']) {
          return;
        }
        if (!opts?.skipUnsavedCheck) {
          const editor = wasEditOpen ? this.drawerEditorRef : undefined;
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, editor);
          if (!canSwitch) return;
        }
      }
      this.desktopLinkedProps = null;
      this.desktopActiveMeeting = targetMeeting;
      this.desktopDuplicateFrom = componentProps['duplicateFrom'];
      this.desktopNextDisplayOrder = componentProps['nextDisplayOrder'];
      this.desktopDefaultKind = componentProps['defaultKind'] || targetMeeting?.subBudgetKind || 'EVENT';
      this.desktopDefaultFolderId = componentProps['defaultFolderId'];
      this.highlightedMeetingId = targetMeeting?.id || null;
      this.scheduleClearHighlight();
      this.desktopDrawerMode = 'EDIT';
      if (targetMeeting?.id && (!wasEditOpen || opts?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`meeting-${targetMeeting.id}`, opts?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: SubBudgetEditModalComponent,
      componentProps,
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedMeeting) {
      if (opts?.replaceMeetingId) {
        const idx = this.meetings.findIndex((item) => item.id === opts.replaceMeetingId);
        if (idx >= 0) {
          this.meetings[idx] = data.savedMeeting;
        }
      } else {
        this.meetings.push(data.savedMeeting);
        if (opts?.expandFolderId) {
          this.collapsedFolderIds.delete(opts.expandFolderId);
        }
      }
      this.refreshViewModel();
      await this.ensureOrderedMeetingsPersisted();
    }
  }

  private async ensureOrderedMeetingsPersisted(): Promise<void> {
    const hasUnordered = this.meetings.some((item) => item.displayOrder === undefined);
    if (!hasUnordered) return;

    const toSave: MeetingRecord[] = [];
    this.meetings.forEach((item, idx) => {
      if (item.displayOrder !== idx) {
        item.displayOrder = idx;
        toSave.push(item);
      }
    });
    if (toSave.length > 0) {
      await Promise.all(toSave.map((item) => this.financesService.saveMeeting(item)));
    }
  }

  async onDropBucketMeetings(bucketList: MeetingRecord[], event: CdkDragDrop<MeetingRecord[]>): Promise<void> {
    if (!this.canReorder || event.previousIndex === event.currentIndex) return;

    const previousOrders = new Map<string, number | undefined>(
      this.meetings.map((m) => [m.id, m.displayOrder])
    );

    const moved = bucketList[event.previousIndex];
    const target = bucketList[event.currentIndex];
    if (!moved || !target) return;

    const globalFrom = this.meetings.findIndex((m) => m.id === moved.id);
    const globalTo = this.meetings.findIndex((m) => m.id === target.id);
    if (globalFrom < 0 || globalTo < 0) return;

    moveItemInArray(this.meetings, globalFrom, globalTo);
    this.meetings.forEach((m, idx) => {
      m.displayOrder = idx;
    });
    this.refreshViewModel();

    const changed = this.meetings.filter((m) => previousOrders.get(m.id) !== m.displayOrder);
    if (changed.length === 0) return;

    try {
      await Promise.all(changed.map((m) => this.financesService.saveMeeting(m)));
    } catch (err: any) {
      console.error('Failed to persist sub-budgets order', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
      await this.loadData(this.stateService.activeYear, { silent: true });
    }
  }

  async onDropFolders(buckets: FolderBucket[], event: CdkDragDrop<FolderBucket[]>): Promise<void> {
    if (!this.canReorder || event.previousIndex === event.currentIndex) return;

    const previousOrders = new Map<string, number | undefined>(
      this.folders.map((f) => [f.id, f.displayOrder])
    );

    const moved = buckets[event.previousIndex];
    const target = buckets[event.currentIndex];
    if (!moved || !target) return;

    const globalFrom = this.folders.findIndex((f) => f.id === moved.folder.id);
    const globalTo = this.folders.findIndex((f) => f.id === target.folder.id);
    if (globalFrom < 0 || globalTo < 0) return;

    moveItemInArray(this.folders, globalFrom, globalTo);
    this.folders.forEach((f, idx) => {
      f.displayOrder = idx;
    });
    this.refreshViewModel();

    const changed = this.folders.filter((f) => previousOrders.get(f.id) !== f.displayOrder);
    if (changed.length === 0) return;

    try {
      await Promise.all(changed.map((f) => this.financesService.saveMeetingFolder(f)));
    } catch (err: any) {
      console.error('Failed to persist folders order', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
      await this.loadData(this.stateService.activeYear, { silent: true });
    }
  }

  async toggleGroupActive(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    m.isActive = m.isActive === false;
    m.status = m.isActive ? 'OPEN' : 'SETTLED';
    try {
      const saved = await this.financesService.saveMeeting(m);
      const idx = this.meetings.findIndex((item) => item.id === m.id);
      if (idx >= 0) this.meetings[idx] = saved;
      this.refreshViewModel();
    } catch (err: any) {
      console.error('Failed to toggle group active status', err);
      await this.loadData(this.stateService.activeYear, { silent: true });
    }
  }

  async toggleFolderItemsActive(bucket: FolderBucket, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived || !bucket.items.length) return;

    const targetActive = !this.hasActiveItems(bucket.items);
    const toUpdate = bucket.items.filter((m) => this.isItemActive(m) !== targetActive);
    if (toUpdate.length === 0) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const savedList = await Promise.all(
        toUpdate.map((m) => {
          m.isActive = targetActive;
          m.status = targetActive ? 'OPEN' : 'SETTLED';
          return this.financesService.saveMeeting(m);
        })
      );
      savedList.forEach((saved) => {
        const idx = this.meetings.findIndex((item) => item.id === saved.id);
        if (idx >= 0) this.meetings[idx] = saved;
      });
      this.refreshViewModel();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          targetActive
            ? 'FINANCES.MEETINGS.FOLDER_ACTIVATED_MSG'
            : 'FINANCES.MEETINGS.FOLDER_DEACTIVATED_MSG',
          { name: this.getFolderDisplayName(bucket.folder), count: savedList.length }
        ),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      console.error('Failed to toggle folder items active status', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
      await this.loadData(this.stateService.activeYear, { silent: true });
    } finally {
      await loading.dismiss();
    }
  }

  async toggleStatus(m: MeetingRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    m.status = m.status === 'SETTLED' ? 'OPEN' : 'SETTLED';
    m.isActive = m.status !== 'SETTLED';
    try {
      await this.financesService.saveMeeting(m);
      this.refreshViewModel();
      await this.ensureOrderedMeetingsPersisted();
    } catch (err: any) {
      console.error('Failed to update sub-budget status', err);
    }
  }

  async deleteSubBudget(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.DELETE_CONFIRM_TITLE'),
      message: this.translate.instant('FINANCES.MEETINGS.DELETE_CONFIRM_MSG'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loading = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.DELETING')
            });
            await loading.present();
            try {
              await this.financesService.deleteSubledgerItem('meetings', m.id);
              if (
                this.desktopDrawerMode === 'EDIT' && this.desktopActiveMeeting?.id === m.id ||
                this.desktopDrawerMode === 'LINKED_ITEMS' && this.desktopLinkedProps?.code === m.code
              ) {
                this.closeDesktopWorkspace();
              }
              this.meetings = this.meetings.filter((item) => item.id !== m.id);
              this.refreshViewModel();
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.DELETE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              console.error('Failed to delete sub-budget', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
                color: 'danger'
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
}
