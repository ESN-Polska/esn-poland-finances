import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ModalController, ToastController, LoadingController, AlertController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { fetchNbpRateBeforeDate } from '../../../../utils/nbp-currency.util';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import {
  AnnualBudget,
  DynamicBudgetCategory,
  CategorySection,
  DynamicBudgetGroup,
  BudgetLineItem,
  BudgetLineType,
  BudgetVersionSnapshot,
  BudgetAmendmentDraft,
  BudgetAmendmentItem,
  OutOfBudgetCode,
  RemovedPrevYearLineOverride,
  isBudgetGroup,
  isBudgetLine,
  isBudgetDeltaFavorable,
  isBudgetDeltaUnfavorable,
  assignBudgetHierarchicalNumbers
} from '@models/annual-budget.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { MeetingRecord, SectionSubAccount, TermDeposit } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppPermission } from '@models/configurations.model';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { BudgetExportModalComponent } from '../../modals/budget-export-modal/budget-export-modal.component';
import { AmendmentModalComponent } from '../../modals/amendment-modal/amendment-modal.component';
import { AmendmentRemovalModalComponent } from '../../modals/amendment-removal-modal/amendment-removal-modal.component';
import { BudgetLineModalComponent } from '../../modals/budget-line-modal/budget-line-modal.component';
import { BudgetCategoryModalComponent } from '../../modals/budget-category-modal/budget-category-modal.component';
import { BudgetGroupModalComponent } from '../../modals/budget-group-modal/budget-group-modal.component';
import { BudgetHistoryModalComponent } from '../../modals/budget-history-modal/budget-history-modal.component';
import { BudgetLinkedItemsModalComponent } from '../../modals/budget-linked-items-modal/budget-linked-items-modal.component';
import { BudgetLineDetailsModalComponent } from '../../modals/budget-line-details-modal/budget-line-details-modal.component';
import { BudgetLinkedCodeTarget } from '../../utils/budget-linked-items.util';
import { findCrossModuleCodeConflict, formatCodeConflictMessage } from '../../utils/code-uniqueness.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  FinancesDrawerEditor,
  confirmFinancesDrawerContinue,
  copyCodeWithToast,
  isFinancesDesktopViewport
} from '../../utils/finances-drawer.util';
import {
  CurrentBankBalances,
  computeCurrentBankBalances,
  computeUnbudgetedCashFlows,
  fetchNbpEurRateBeforeToday
} from './budget-export.util';
import {
  DraftRemovedPrevYearCategory,
  DraftRemovedPrevYearGroup,
  DraftRemovedPrevYearLine,
  DraftRemovedPrevYearSection,
  PrevYearDiffResult,
  computePrevYearRemovedDiff,
  normalizePrevYearLineKey,
  restoreRemovedPrevYearCategoryIntoBudget,
  restoreRemovedPrevYearGroupIntoBudget,
  restoreRemovedPrevYearLineIntoBudget
} from './prev-year-diff.util';

@Component({
  selector: 'app-budget-subtab',
  templateUrl: './budget-subtab.component.html',
  styleUrls: ['./budget-subtab.component.scss']
})
export class BudgetSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(BudgetLineModalComponent) lineEditorRef?: BudgetLineModalComponent;
  @ViewChild(BudgetGroupModalComponent) groupEditorRef?: BudgetGroupModalComponent;
  @ViewChild(AmendmentRemovalModalComponent) removalEditorRef?: AmendmentRemovalModalComponent;
  @ViewChild(BudgetLineDetailsModalComponent) lineDetailsEditorRef?: BudgetLineDetailsModalComponent;

  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private translate = inject(TranslateService);

  budget: AnnualBudget | null = null;
  loading: boolean = true;
  readonly skeletonKpis = Array.from({ length: 4 });
  readonly skeletonCategories = Array.from({ length: 3 });
  readonly skeletonCategoryRows = Array.from({ length: 4 });
  searchQuery: string = '';
  selectedTypeFilter: 'ALL' | 'REVENUE' | 'EXPENSE' = 'ALL';
  highlightedLineCode: string | null = null;
  highlightedLineType: BudgetLineType | null = null;

  isEditingOpeningBalances: boolean = false;
  isLoadingNbpRate: boolean = false;
  editingOpeningBalances = {
    bankPln: 0,
    bankEur: 0,
    bankEurInPln: 0,
    eurExchangeRate: 0,
    eurExchangeDate: '',
    termDepositsPln: 0
  };

  cachedTxs: BankTransactionRecord[] = [];
  cachedDeposits: TermDeposit[] = [];
  cachedSections: SectionSubAccount[] = [];
  cachedMeetings: MeetingRecord[] = [];
  cachedCurrentNbpRate: { rate: number; date: string } | null = null;
  currentBalances: CurrentBankBalances | null = null;

  previousYearBudget: AnnualBudget | null = null;
  private previousYearLinesMap = new Map<string, BudgetLineItem>();
  prevYearDiff: PrevYearDiffResult = computePrevYearRemovedDiff(null, null, null);
  private collapsedCategoryKeys = new Set<string>();
  private collapsedSectionKeys = new Set<string>();
  private collapsedGroupKeys = new Set<string>();

  // Desktop split-workspace drawer state
  desktopDrawerMode: 'LINKED_ITEMS' | 'LINE_EDIT' | 'GROUP_EDIT' | 'REMOVAL_EDIT' | 'LINE_DETAILS' | 'VERSION_HISTORY' | null = null;
  desktopLinkedProps: any = null;
  desktopLineDetailsProps: any = null;
  desktopLineEditProps: any = null;
  desktopGroupEditProps: any = null;
  desktopRemovalProps: any = null;

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get isDesktopWorkspaceOpen(): boolean {
    return Boolean(this.desktopDrawerMode);
  }

  isLineHighlighted(code: string | undefined, lineType?: BudgetLineType): boolean {
    if (!code || !this.highlightedLineCode) return false;
    if (this.highlightedLineCode !== code) return false;
    if (this.highlightedLineType && lineType) {
      return this.highlightedLineType === lineType;
    }
    return true;
  }

  isDesktopLineRowActive(
    code: string | undefined,
    lineType: BudgetLineType,
    isRemovedPrevYear: boolean = false
  ): boolean {
    if (!this.isDesktopWorkspaceOpen || !code) return false;
    if (this.desktopDrawerMode === 'LINKED_ITEMS') {
      if (this.desktopLinkedProps?.isGroup) return false;
      if (this.desktopLinkedProps?.code !== code) return false;
      return !this.desktopLinkedProps?.lineType || this.desktopLinkedProps.lineType === lineType;
    }
    if (this.desktopDrawerMode === 'LINE_DETAILS') {
      if (!this.desktopLineDetailsProps?.line) return false;
      if (this.desktopLineDetailsProps.line.code !== code) return false;
      if (Boolean(this.desktopLineDetailsProps.isRemovedPrevYear) !== isRemovedPrevYear) return false;
      const activeType = this.desktopLineDetailsProps.lineType || this.desktopLineDetailsProps.defaultType;
      return !activeType || activeType === lineType;
    }
    if (this.desktopDrawerMode === 'LINE_EDIT') {
      if (isRemovedPrevYear || !this.desktopLineEditProps?.lineItem) return false;
      if (this.desktopLineEditProps.lineItem.code !== code) return false;
      const activeType = this.desktopLineEditProps.lineType || this.desktopLineEditProps.defaultType;
      return !activeType || activeType === lineType;
    }
    if (this.desktopDrawerMode === 'REMOVAL_EDIT') {
      if (isRemovedPrevYear || this.desktopRemovalProps?.targetKind !== 'LINE') return false;
      if (this.desktopRemovalProps?.code !== code) return false;
      const activeType = this.desktopRemovalProps?.lineItem?.type || this.desktopRemovalProps?.defaultType;
      return !activeType || activeType === lineType;
    }
    return false;
  }

  private get activeBudgetDrawerEditor(): FinancesDrawerEditor | undefined {
    if (this.desktopDrawerMode === 'LINE_EDIT') return this.lineEditorRef;
    if (this.desktopDrawerMode === 'GROUP_EDIT') return this.groupEditorRef;
    if (this.desktopDrawerMode === 'REMOVAL_EDIT') return this.removalEditorRef;
    if (this.desktopDrawerMode === 'LINE_DETAILS') return this.lineDetailsEditorRef;
    return undefined;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.activeBudgetDrawerEditor?.hasUnsavedChanges()) {
      this.closeDesktopDrawerState();
    }
  }

  private collectSubtreeTargets(items: Array<DynamicBudgetGroup | BudgetLineItem> = []): {
    groups: Set<DynamicBudgetGroup>;
    codes: Set<string>;
  } {
    const groups = new Set<DynamicBudgetGroup>();
    const codes = new Set<string>();
    const visit = (list: Array<DynamicBudgetGroup | BudgetLineItem>) => {
      for (const item of list || []) {
        if (isBudgetGroup(item)) {
          groups.add(item);
          visit(item.items || []);
        } else if (isBudgetLine(item) && item.code) {
          codes.add(item.code);
        }
      }
    };
    visit(items);
    return { groups, codes };
  }

  private closeDrawerIfTargetingSubtree(
    targets: { groups: Set<DynamicBudgetGroup>; codes: Set<string> },
    category?: DynamicBudgetCategory
  ): void {
    if (!this.desktopDrawerMode) return;
    if (
      (this.desktopDrawerMode === 'GROUP_EDIT' && this.desktopGroupEditProps?.group && targets.groups.has(this.desktopGroupEditProps.group)) ||
      (this.desktopDrawerMode === 'LINE_EDIT' && this.desktopLineEditProps?.lineItem?.code && targets.codes.has(this.desktopLineEditProps.lineItem.code)) ||
      (this.desktopDrawerMode === 'LINE_DETAILS' &&
        ((this.desktopLineDetailsProps?.group && targets.groups.has(this.desktopLineDetailsProps.group)) ||
          (this.desktopLineDetailsProps?.line?.code && targets.codes.has(this.desktopLineDetailsProps.line.code)))) ||
      (this.desktopDrawerMode === 'LINKED_ITEMS' &&
        ((this.desktopLinkedProps?.code && targets.codes.has(this.desktopLinkedProps.code)) ||
          (this.desktopLinkedProps?.targets || []).some((t: any) => t?.code && targets.codes.has(t.code)))) ||
      (this.desktopDrawerMode === 'REMOVAL_EDIT' &&
        ((category && this.desktopRemovalProps?.category === category) ||
          (this.desktopRemovalProps?.group && targets.groups.has(this.desktopRemovalProps.group)) ||
          (this.desktopRemovalProps?.code && targets.codes.has(this.desktopRemovalProps.code))))
    ) {
      this.closeDesktopDrawerState();
    }
  }

  private closeDesktopDrawerState(): void {
    this.desktopDrawerMode = null;
    this.desktopLinkedProps = null;
    this.desktopLineDetailsProps = null;
    this.desktopLineEditProps = null;
    this.desktopGroupEditProps = null;
    this.desktopRemovalProps = null;
    this.highlightedLineCode = null;
    this.highlightedLineType = null;
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
    if (!canClose) return;
    const wasLinkedItems = this.desktopDrawerMode === 'LINKED_ITEMS';
    this.closeDesktopDrawerState();
    if (
      ev?.externalChanges &&
      (!wasLinkedItems || this.lastSyncedBudgetEpoch !== this.financesService.getDomainEpoch('BUDGET'))
    ) {
      await this.loadBudget(this.stateService.activeYear, { silent: true, forceRefresh: true });
    }
  }

  onLinkedItemsDataChanged(): void {
    void this.loadBudget(this.stateService.activeYear, { silent: true, forceRefresh: true });
  }

  async onDesktopLineEditSaved(ev: { line: BudgetLineItem; justification: string }): Promise<void> {
    if (!this.canModifyStructure || !this.budget) return;
    const props = this.desktopLineEditProps;
    if (!props || !ev?.line) return;
    await this.persistLineModalResult(
      props.targetContainer,
      props.defaultType,
      props.lineItem,
      ev
    );
    this.closeDesktopDrawerState();
  }

  async onDesktopGroupEditSaved(savedGroup: DynamicBudgetGroup): Promise<void> {
    if (!this.canModifyStructure || !this.budget) return;
    const props = this.desktopGroupEditProps;
    if (!props || !savedGroup) return;
    await this.persistGroupModalResult(props.targetContainer, props.group, savedGroup);
    this.closeDesktopDrawerState();
  }

  onDesktopRemovalSaved(ev: { justification: string }): void {
    if (!this.canModifyStructure || !this.budget) return;
    const props = this.desktopRemovalProps;
    if (!props) return;
    this.applyRemovalModalResult(props, ev?.justification || '');
    this.closeDesktopDrawerState();
  }

  async onDesktopDetailsOpenLinkedItems(): Promise<void> {
    const props = this.desktopLineDetailsProps;
    if (!props) return;
    if (props.line) {
      await this.openLineLinkedItemsModal(props.line, props.defaultType || 'EXPENSE');
    } else if (props.group) {
      await this.openGroupLinkedItemsModal(props.group, props.defaultType || 'EXPENSE');
    }
  }

  // ==========================================
  // AMENDMENT DRAFT & VERSION HISTORY STATE
  // ==========================================
  isAmending: boolean = false;
  isSavingAmendmentDraft: boolean = false;
  activeSnapshotView: BudgetVersionSnapshot | null = null;
  amendmentWorkingCategories: DynamicBudgetCategory[] = [];
  amendmentItemsDiff: BudgetAmendmentItem[] = [];
  amendmentJustifications: Record<string, string> = {};
  private amendmentSavedSnapshot: string = '';
  amendmentOriginalLinesMap = new Map<string, {
    lineId?: string;
    lineNumber?: string;
    code: string;
    plannedAmount: number;
    name: { pl: string; en: string };
    type: BudgetLineType;
    categoryPath: string;
    actualAmountAtTime: number;
  }>();

  formatDate(date: string | Date | number | null | undefined): string {
    return this.app.formatDate(date);
  }

  isGroup(item: any): boolean {
    return isBudgetGroup(item);
  }

  isLine(item: any): boolean {
    return isBudgetLine(item);
  }

  asGroup(item: any): DynamicBudgetGroup {
    return item as DynamicBudgetGroup;
  }

  asLine(item: any): BudgetLineItem {
    return item as BudgetLineItem;
  }

  private activeLoadedYear: number | null = null;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapCode = this.route.snapshot.queryParams['code'];
    if (snapCode) {
      this.pendingJumpCode = String(snapCode);
      this.stateService.cancelPendingScrollRestore('BUDGET');
    }

    // Listen to year & subtab lifecycle changes cleanly
    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'BUDGET',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      canSilentReload: () =>
        !this.isEditingOpeningBalances &&
        (!this.isDesktopWorkspaceOpen || !this.activeBudgetDrawerEditor?.hasUnsavedChanges()),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.closeDesktopDrawerState();
          this.restoreViewState(year, { resetIfUnset: true });
        }
        this.activeLoadedYear = year;
      },
      load: (year, opts) => this.loadBudget(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    // Listen to jump target
    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'BUDGET' && target.code) {
          this.stateService.cancelPendingScrollRestore('BUDGET');
          this.pendingJumpCode = target.code;
          if (!this.loading && this.budget) {
            this.resolveAndScrollToTarget(target.code);
          }
        }
      })
    );
  }

  private pendingJumpCode: string | null = null;
  private loadSeq = 0;
  private lastSyncedBudgetEpoch: number | null = null;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private scrollTargetTimer?: ReturnType<typeof setTimeout>;

  private resolveAndScrollToTarget(rawCode: string): void {
    const codeLower = (rawCode || '').trim().toLowerCase();
    if (!codeLower || !this.budget) return;

    this.pendingJumpCode = null;
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });

    let elementId: string | null = null;
    let highlightValue: string = rawCode;
    let highlightType: BudgetLineType | null = null;

    // 1. Search budget categories / sections / groups / lines
    const findLineInItems = (
      items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
      ancestorGroups: DynamicBudgetGroup[]
    ): { line?: BudgetLineItem; group?: DynamicBudgetGroup; ancestors: DynamicBudgetGroup[] } | null => {
      for (const node of items || []) {
        if (isBudgetLine(node)) {
          if ((node.code || '').trim().toLowerCase() === codeLower) {
            return { line: node, ancestors: ancestorGroups };
          }
        } else if (isBudgetGroup(node)) {
          if ((node.code || '').trim().toLowerCase() === codeLower) {
            return { group: node, ancestors: ancestorGroups };
          }
          const nested = findLineInItems(node.items, [...ancestorGroups, node]);
          if (nested) return nested;
        }
      }
      return null;
    };

    for (const cat of this.displayCategories) {
      for (const [secType, secItems] of [
        ['REVENUE', cat.revenues?.items] as const,
        ['EXPENSE', cat.expenses?.items] as const
      ]) {
        const hit = findLineInItems(secItems, []);
        if (hit) {
          if (this.selectedTypeFilter !== 'ALL' && this.selectedTypeFilter !== secType) {
            this.selectedTypeFilter = 'ALL';
          }
          if (this.searchQuery.trim()) {
            this.searchQuery = '';
          }
          this.collapsedCategoryKeys.delete(this.getCategoryKey(cat));
          this.collapsedSectionKeys.delete(this.getSectionKey(cat, secType));
          for (const grp of hit.ancestors) {
            this.collapsedGroupKeys.delete(this.getGroupKey(grp));
          }
          if (hit.line) {
            const resolvedType = hit.line.type || secType;
            highlightValue = hit.line.code;
            highlightType = resolvedType;
            elementId = `line-${resolvedType}-${hit.line.code}`;
          } else if (hit.group) {
            highlightValue = hit.group.code || rawCode;
            highlightType = secType;
            elementId = `group-${hit.group.id || hit.group.code}`;
          }
          break;
        }
      }
      if (elementId) break;
    }

    // 2. Fallback: search technical / out-of-budget codes
    if (!elementId) {
      const oobHit = this.outOfBudgetCodes.find(
        (c) => (c.code || '').trim().toLowerCase() === codeLower
      );
      if (oobHit) {
        this.showSystemMappings = true;
        highlightValue = oobHit.code;
        elementId = `oob-${oobHit.code}`;
      }
    }

    if (!elementId) {
      elementId = `line-${rawCode}`;
    }

    this.highlightedLineCode = highlightValue;
    this.highlightedLineType = highlightType;
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedLineCode = null;
      this.highlightedLineType = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);

    if (this.scrollTargetTimer) clearTimeout(this.scrollTargetTimer);
    this.scrollTargetTimer = setTimeout(() => {
      const el = document.getElementById(elementId!);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      this.scrollTargetTimer = undefined;
    }, 150);
  }

  ngOnDestroy(): void {
    this.saveViewState();
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    if (this.scrollTargetTimer) {
      clearTimeout(this.scrollTargetTimer);
    }
    this.subs.forEach((s) => s.unsubscribe());
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('BUDGET', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    const f = saved.filters || {};
    if (f['selectedTypeFilter'] !== undefined) {
      this.selectedTypeFilter = f['selectedTypeFilter'] as 'ALL' | 'REVENUE' | 'EXPENSE';
    } else if (reset) {
      this.selectedTypeFilter = 'ALL';
    }

    if (Array.isArray(f['collapsedCategoryKeys'])) {
      this.collapsedCategoryKeys = new Set<string>(f['collapsedCategoryKeys']);
    } else if (reset) {
      this.collapsedCategoryKeys.clear();
    }

    if (Array.isArray(f['collapsedSectionKeys'])) {
      this.collapsedSectionKeys = new Set<string>(f['collapsedSectionKeys']);
    } else if (reset) {
      this.collapsedSectionKeys.clear();
    }

    if (Array.isArray(f['collapsedGroupKeys'])) {
      this.collapsedGroupKeys = new Set<string>(f['collapsedGroupKeys']);
    } else if (reset) {
      this.collapsedGroupKeys.clear();
    }
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'BUDGET',
      {
        searchQuery: this.searchQuery,
        filters: {
          selectedTypeFilter: this.selectedTypeFilter,
          collapsedCategoryKeys: Array.from(this.collapsedCategoryKeys),
          collapsedSectionKeys: Array.from(this.collapsedSectionKeys),
          collapsedGroupKeys: Array.from(this.collapsedGroupKeys)
        }
      },
      year
    );
  }

  get hasActiveFilters(): boolean {
    return !!this.searchQuery.trim() || this.selectedTypeFilter !== 'ALL';
  }

  onViewFilterChange(): void {
    this.stateService.cancelPendingScrollRestore('BUDGET');
    this.saveViewState();
  }

  async loadBudget(year: number, options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('BUDGET');
    const silent = Boolean(options?.silent);
    const forceRefresh = Boolean(options?.forceRefresh);
    if (!silent) {
      this.loading = true;
      this.setPreviousYearBudget(null);
      this.fetchedPrevChartsYear = null;
    }
    try {
      const [budget, txs, deposits, nbpCurrent, sections, meetings] = await Promise.all([
        this.financesService.getBudget(year, forceRefresh ? { forceRefresh: true } : undefined),
        this.financesService.getTransactions(year, forceRefresh ? { forceRefresh: true } : undefined).catch(() => []),
        this.financesService.getDeposits(year, forceRefresh ? { forceRefresh: true } : undefined).catch(() => []),
        fetchNbpEurRateBeforeToday().catch(() => null),
        this.financesService.getSections(year, { skipExecution: true }).catch(() => []),
        this.financesService.getMeetings(year, { skipExecution: true }).catch(() => []),
        this.fetchNbpEurRateForYear(year).catch(() => null)
      ]);
      if (seq !== this.loadSeq) return;
      if (silent && this.isEditingOpeningBalances) {
        return;
      }
      if (silent && this.isAmending) {
        this.budget = budget;
        this.cachedTxs = txs || [];
        this.cachedDeposits = deposits || [];
        this.cachedSections = sections || [];
        this.cachedMeetings = meetings || [];
        this.cachedCurrentNbpRate = nbpCurrent;
        this.syncAmendmentExecutionFromBudget(budget);
        this.recomputeCurrentBalances();
        this.lastSyncedBudgetEpoch = epochSnapshot;
        this.keepAliveSync?.markLoaded(year, epochSnapshot);
        return;
      }
      this.budget = budget;
      if (!silent) {
        this.isAmending = false;
        this.activeSnapshotView = null;
        this.amendmentWorkingCategories = [];
        this.amendmentItemsDiff = [];
        this.amendmentJustifications = {};
        this.amendmentSavedSnapshot = '';
      }
      this.cachedTxs = txs || [];
      this.cachedDeposits = deposits || [];
      this.cachedSections = sections || [];
      this.cachedMeetings = meetings || [];
      this.cachedCurrentNbpRate = nbpCurrent;
      await this.initOpeningBalancesState();
      if (seq !== this.loadSeq) return;
      this.rebuildPrevYearDiff();
      if (this.isFirstDraft || this.showBudgetCharts) {
        void this.loadPreviousYearBudget(year);
      }
      this.recomputeCurrentBalances();
      this.lastSyncedBudgetEpoch = epochSnapshot;
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      if (
        err?.status === 404 ||
        err?.statusCode === 404 ||
        err?.error?.status === 404 ||
        err?.error?.statusCode === 404 ||
        err?.message?.includes('not found') ||
        err?.message?.includes('404')
      ) {
        this.budget = null;
        this.keepAliveSync?.markLoaded(year, epochSnapshot);
      } else {
        console.error('Failed to load annual budget', err);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.BUDGET.LOAD_ERROR', { year }),
          duration: 3500,
          color: 'danger'
        });
        await toast.present();
      }
    } finally {
      if (seq === this.loadSeq) {
        const hadJump = Boolean(this.pendingJumpCode || this.highlightedLineCode);
        if (!silent) {
          this.loading = false;
        }
        if (this.pendingJumpCode && this.budget) {
          this.resolveAndScrollToTarget(this.pendingJumpCode);
        }
        if (hadJump) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('BUDGET');
          }
        } else {
          this.stateService.notifyContentRendered('BUDGET', year);
        }
      }
    }
  }

  async createNewBudget(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const year = this.stateService.activeYear;
    const orgPl = this.app.getBudgetOrganisation('pl');
    const orgEn = this.app.getBudgetOrganisation('en');
    const newBudget = new AnnualBudget({
      year,
      title: {
        pl: `Budżet ${orgPl} ${year}`,
        en: `${orgEn} Annual Budget ${year}`
      },
      status: 'DRAFT',
      categories: [],
      amendments: []
    });
    newBudget.recalculateTotals();

    const nbp = await this.fetchNbpEurRateForYear(year);
    if (nbp) {
      newBudget.openingBalances.eurExchangeRate = nbp.rate;
      newBudget.openingBalances.eurExchangeDate = nbp.date;
    }

    this.budget = newBudget;
    await this.initOpeningBalancesState();
    await this.loadPreviousYearBudget(year);
    await this.saveBudgetChanges();
  }

  async cloneBudgetFromPreviousYear(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const targetYear = this.stateService.activeYear;
    const sourceYear = targetYear - 1;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('FINANCES.BUDGET.CLONING_PROGRESS', { sourceYear, targetYear })
    });
    await loading.present();

    try {
      const source = await this.financesService.getBudget(sourceYear);
      if (!source || !source.categories || source.categories.length === 0) {
        await loading.dismiss();
        const alert = await this.alertCtrl.create({
          header: this.translate.instant('FINANCES.BUDGET.CLONE_NO_SOURCE_TITLE'),
          message: this.translate.instant('FINANCES.BUDGET.CLONE_NO_SOURCE_MSG', { sourceYear }),
          buttons: [
            { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
            {
              text: this.translate.instant('FINANCES.BUDGET.CREATE_BLANK_BUDGET_BTN', { year: targetYear }),
              handler: () => {
                this.createNewBudget();
              }
            }
          ]
        });
        await alert.present();
        return;
      }

      const cloneNode = (item: any): any => {
        if (isBudgetGroup(item)) {
          return {
            id: `grp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            name: { pl: item.name?.pl || '', en: item.name?.en || '' },
            displayOrder: item.displayOrder ?? 0,
            items: (item.items || []).map((ch: any) => cloneNode(ch))
          };
        } else {
          return {
            id: `line_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            code: item.code || '',
            name: { pl: item.name?.pl || '', en: item.name?.en || '' },
            description: { pl: item.description?.pl || '', en: item.description?.en || '' },
            type: item.type,
            budgetedAmount: item.budgetedAmount || item.plannedAmount || 0,
            plannedAmount: item.budgetedAmount || item.plannedAmount || 0,
            actualAmount: 0,
            variance: item.budgetedAmount || item.plannedAmount || 0,
            executionPercentage: 0,
            amendmentsDelta: 0,
            notes: '',
            displayOrder: item.displayOrder ?? 0,
            isActive: item.isActive !== false
          };
        }
      };

      const clonedCategories = (source.categories || []).map((cat, cIdx) => ({
        id: `cat_${cIdx + 1}`,
        number: cIdx + 1,
        name: { pl: cat.name?.pl || '', en: cat.name?.en || '' },
        displayOrder: cIdx,
        categoryResultExplanation: { pl: '', en: '' },
        revenues: cat.revenues
          ? {
              enabled: cat.revenues.enabled !== false,
              type: 'REVENUE' as BudgetLineType,
              items: (cat.revenues.items || []).map((it) => cloneNode(it))
            }
          : undefined,
        expenses: cat.expenses
          ? {
              enabled: cat.expenses.enabled !== false,
              type: 'EXPENSE' as BudgetLineType,
              items: (cat.expenses.items || []).map((it) => cloneNode(it))
            }
          : undefined
      }));

      const nbp = await this.fetchNbpEurRateForYear(targetYear);
      const orgPl = this.app.getBudgetOrganisation('pl');
      const orgEn = this.app.getBudgetOrganisation('en');

      const newBudget = new AnnualBudget({
        year: targetYear,
        title: {
          pl: `Budżet ${orgPl} ${targetYear}`,
          en: `${orgEn} Annual Budget ${targetYear}`
        },
        status: 'DRAFT',
        resolutionNumber: '',
        adoptedDate: '',
        currency: 'PLN',
        categories: clonedCategories,
        openingBalances: {
          bankPln: 0,
          bankPlnStartingBalance: 0,
          bankEurStartingBalance: 0,
          bankEurInPln: 0,
          eurExchangeRate: nbp?.rate || 0,
          eurExchangeDate: nbp?.date || '',
          termDepositsPln: 0,
          termDepositsStartingBalance: 0,
          totalOpeningBalance: 0
        },
        amendments: []
      });

      newBudget.recalculateTotals();
      this.budget = newBudget;
      this.setPreviousYearBudget(source);
      await this.initOpeningBalancesState();
      await this.saveBudgetChanges();

      await loading.dismiss();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.CLONE_SUCCESS', { sourceYear }),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      await loading.dismiss();
      console.error('Failed to clone budget', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.CLONE_ERROR', { sourceYear }),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    }
  }

  // ==========================================
  // ADOPTION ALERT
  // ==========================================

  async openAdoptBudgetAlert(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.ADOPT_MODAL_TITLE'),
      message: this.translate.instant('FINANCES.BUDGET.ADOPT_MODAL_DESC', { year: this.budget.year }),
      inputs: [
        {
          name: 'resolutionNumber',
          type: 'text',
          placeholder: this.translate.instant('COMMON.RESOLUTION_NO_PH'),
          value: this.budget.resolutionNumber || ''
        },
        {
          name: 'adoptedDate',
          type: 'date',
          value: this.budget.adoptedDate || new Date().toISOString().substring(0, 10)
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('FINANCES.BUDGET.ADOPT_BUDGET_BTN'),
          handler: async (data) => {
            if (!this.budget) return;
            if (!data.resolutionNumber?.trim()) {
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.BUDGET.RESOLUTION_REQUIRED'),
                duration: 2500,
                color: 'warning'
              });
              await toast.present();
              return false;
            }
            const res = data.resolutionNumber.trim();
            const date = data.adoptedDate || new Date().toISOString().substring(0, 10);
            this.budget.adopt(res, date, this.app.currentUser?.userId);
            await this.saveBudgetChanges();
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  get currentResolutionNumber(): string {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.resolutionNumber;
    }
    if (this.budget?.amendments && this.budget.amendments.length > 0) {
      const latest = this.budget.amendments[this.budget.amendments.length - 1];
      if (latest?.resolutionNumber) {
        return latest.resolutionNumber;
      }
    }
    return this.budget?.resolutionNumber || '';
  }

  get currentAdoptedDate(): string {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.adoptedDate || '';
    }
    if (this.budget?.amendments && this.budget.amendments.length > 0) {
      const latest = this.budget.amendments[this.budget.amendments.length - 1];
      if (latest?.adoptedDate || latest?.date) {
        return latest.adoptedDate || latest.date || '';
      }
    }
    return this.budget?.adoptedDate || '';
  }

  enterSnapshotView(snap: BudgetVersionSnapshot): void {
    this.activeSnapshotView = snap;
    if (snap?.type === 'INITIAL_ADOPTION' && !this.previousYearBudget) {
      void this.loadPreviousYearBudget(this.budget?.year || this.stateService.activeYear);
    }
    this.rebuildPrevYearDiff();
  }

  private async initOpeningBalancesState(): Promise<void> {
    if (this.budget?.openingBalances) {
      let bEur = this.budget.openingBalances.bankEurStartingBalance || this.budget.openingBalances.bankEur || 0;
      let rate = this.budget.openingBalances.eurExchangeRate || 0;
      let date = this.budget.openingBalances.eurExchangeDate || '';

      if (this.budget.year) {
        const nbp = await this.fetchNbpEurRateForYear(this.budget.year);
        if (nbp) {
          rate = nbp.rate;
          date = nbp.date;
        }
      }

      // If EUR starting balance was not explicitly set, but bankEurInPln exists,
      // it means the user entered the opening balance in EUR, but it was stored under bankEurInPln:
      if (!bEur && this.budget.openingBalances.bankEurInPln) {
        bEur = this.budget.openingBalances.bankEurInPln;
        this.budget.openingBalances.bankEurStartingBalance = bEur;
        this.budget.openingBalances.bankEur = bEur;
      }

      const bEurInPln = rate > 0 && bEur > 0
        ? Math.round(bEur * rate * 100) / 100
        : (this.budget.openingBalances.bankEurInPln || 0);

      this.editingOpeningBalances = {
        bankPln: this.budget.openingBalances.bankPln || this.budget.openingBalances.bankPlnStartingBalance || 0,
        bankEur: bEur,
        bankEurInPln: bEurInPln,
        eurExchangeRate: rate,
        eurExchangeDate: date,
        termDepositsPln: this.budget.openingBalances.termDepositsPln || this.budget.openingBalances.termDepositsStartingBalance || 0
      };

      if (rate) {
        this.budget.openingBalances.eurExchangeRate = rate;
        this.budget.openingBalances.eurExchangeDate = date;
        this.budget.openingBalances.bankEurInPln = bEurInPln;
        this.budget.openingBalances.totalOpeningBalance =
          (this.budget.openingBalances.bankPln || 0) + bEurInPln + (this.budget.openingBalances.termDepositsPln || 0);
      }
    }
    this.recomputeCurrentBalances();
  }

  recomputeCurrentBalances(): void {
    if (this.budget) {
      this.currentBalances = computeCurrentBankBalances(
        this.budget,
        this.cachedTxs,
        this.cachedDeposits,
        this.cachedCurrentNbpRate
      );
    } else {
      this.currentBalances = null;
    }
  }

  get canEdit(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  get isOpeningBalancesLocked(): boolean {
    if (this.budget?.openingBalances?.isLocked !== undefined) {
      return Boolean(this.budget.openingBalances.isLocked);
    }
    return Boolean(
      this.budget?.openingBalances?.totalOpeningBalance &&
      this.budget.openingBalances.totalOpeningBalance > 0
    );
  }

  get canModifyConfigurations(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
      user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS)
    );
  }

  goToConfigurationsFinances(): void {
    this.app.goTo(['/t/configurations'], { queryParams: { section: 'FINANCES' } });
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get isDraft(): boolean {
    return this.budget?.status === 'DRAFT';
  }

  get isFirstDraft(): boolean {
    return (
      this.isDraft &&
      !this.isAmending &&
      !this.activeSnapshotView &&
      (!this.budget?.versionHistory || this.budget.versionHistory.length === 0) &&
      (!this.budget?.amendments || this.budget.amendments.length === 0) &&
      !this.budget?.initialResolutionNumber
    );
  }

  get previousYearNumber(): number {
    return this.previousYearBudget?.year || ((this.budget?.year || this.stateService.activeYear) - 1);
  }

  get isSnapshotPrevYearComparison(): boolean {
    return (
      this.activeSnapshotView?.type === 'INITIAL_ADOPTION' &&
      !this.isAmending &&
      this.previousYearLinesMap.size > 0
    );
  }

  get showPrevYearComparison(): boolean {
    return (this.isFirstDraft || this.isSnapshotPrevYearComparison) && this.previousYearLinesMap.size > 0;
  }

  private get activeRemovedOverrides(): RemovedPrevYearLineOverride[] | undefined {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.removedPrevYearLines;
    }
    return this.budget?.draftRemovedPrevYearLines;
  }

  rebuildPrevYearDiff(): void {
    if (!this.showPrevYearComparison) {
      this.prevYearDiff = computePrevYearRemovedDiff(null, null, null);
      return;
    }
    this.prevYearDiff = computePrevYearRemovedDiff(
      this.displayCategories,
      this.previousYearBudget,
      this.activeRemovedOverrides
    );
  }

  get isAdopted(): boolean {
    return this.budget?.status === 'ADOPTED' || this.budget?.status === 'AMENDED';
  }

  get hasDraftAmendment(): boolean {
    return !!this.budget?.draftAmendment && (
      (this.budget.draftAmendment.itemsDiff && this.budget.draftAmendment.itemsDiff.length > 0) ||
      (this.budget.draftAmendment.draftCategories && this.budget.draftAmendment.draftCategories.length > 0)
    );
  }

  get canModifyStructure(): boolean {
    return this.canEdit && !this.isArchived && !this.activeSnapshotView && (this.isDraft || this.isAmending);
  }

  get displayCategories(): DynamicBudgetCategory[] {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.categories || [];
    }
    if (this.isAmending) {
      return this.amendmentWorkingCategories;
    }
    return this.budget?.categories || [];
  }

  get amendmentRevenueDelta(): number {
    return this.amendmentItemsDiff
      .filter((i) => i.type === 'REVENUE')
      .reduce((sum, i) => sum + (i.deltaAmount || i.difference || 0), 0);
  }

  get amendmentExpenseDelta(): number {
    return this.amendmentItemsDiff
      .filter((i) => i.type === 'EXPENSE')
      .reduce((sum, i) => sum + (i.deltaAmount || i.difference || 0), 0);
  }

  get amendmentNetDelta(): number {
    return this.amendmentRevenueDelta - this.amendmentExpenseDelta;
  }

  // ==========================================
  // METRICS COMPUTATIONS
  // ==========================================

  get totalPlannedRevenue(): number {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.totalRevenue || 0;
    }
    if (this.isAmending) {
      return (this.budget?.totalPlannedRevenue || 0) + this.amendmentRevenueDelta;
    }
    return this.budget?.totalPlannedRevenue || 0;
  }

  get totalActualRevenue(): number {
    if (this.isAmending) {
      return (this.amendmentWorkingCategories || []).reduce(
        (sum, c) => sum + (Number(c.totalActualRevenue) || 0),
        0
      );
    }
    return this.budget?.totalActualRevenue || 0;
  }

  get revenueExecutionPct(): number {
    if (!this.totalPlannedRevenue) return 0;
    return (this.totalActualRevenue / this.totalPlannedRevenue) * 100;
  }

  get totalPlannedExpenses(): number {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.totalExpense || 0;
    }
    if (this.isAmending) {
      return (this.budget?.totalPlannedExpenses || 0) + this.amendmentExpenseDelta;
    }
    return this.budget?.totalPlannedExpenses || 0;
  }

  get totalActualExpenses(): number {
    if (this.isAmending) {
      return (this.amendmentWorkingCategories || []).reduce(
        (sum, c) => sum + (Number(c.totalActualExpense) || 0),
        0
      );
    }
    return this.budget?.totalActualExpenses || 0;
  }

  get expensesExecutionPct(): number {
    if (!this.totalPlannedExpenses) return 0;
    return (this.totalActualExpenses / this.totalPlannedExpenses) * 100;
  }

  get plannedResult(): number {
    if (this.activeSnapshotView) {
      return this.activeSnapshotView.netResult || 0;
    }
    if (this.isAmending) {
      return this.totalPlannedRevenue - this.totalPlannedExpenses;
    }
    return this.budget?.plannedNetResult || 0;
  }

  get actualResult(): number {
    if (this.isAmending) {
      return this.totalActualRevenue - this.totalActualExpenses;
    }
    return this.budget?.actualNetResult || 0;
  }

  get resultExecutionPct(): number | null {
    if (!this.plannedResult) return null;
    return (this.actualResult / this.plannedResult) * 100;
  }

  get budgetTitle(): string {
    const isEn = this.app.currentLanguage === 'en';
    const orgPl = this.app.getBudgetOrganisation('pl');
    const orgEn = this.app.getBudgetOrganisation('en');
    const yr = this.budget?.year || this.stateService.activeYear;

    const saved = isEn ? this.budget?.title?.en : this.budget?.title?.pl;
    if (!saved || saved.includes('Annual Budget') || saved.startsWith('Budżet ')) {
      return isEn ? `${orgEn} Annual Budget ${yr}` : `Budżet ${orgPl} ${yr}`;
    }
    return saved;
  }

  get isGrossCalculationMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  get totalOpeningBalance(): number {
    return this.budget?.openingBalances?.totalOpeningBalance || 0;
  }

  get showAmendmentColumns(): boolean {
    if (this.isAmending) return true;
    if ((this.budget?.amendments?.length || 0) > 0) return true;
    const hasItemDelta = (items?: (DynamicBudgetGroup | BudgetLineItem)[]): boolean => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          if (Math.abs(Number(it.amendmentsDelta) || 0) > 0.005) return true;
        } else if (isBudgetGroup(it)) {
          if (hasItemDelta(it.items)) return true;
        }
      }
      return false;
    };
    return this.displayCategories.some((c) => hasItemDelta(c.revenues?.items) || hasItemDelta(c.expenses?.items));
  }

  // ==========================================
  // FILTERING & SEARCH
  // ==========================================

  private get normalizedSearchQuery(): string {
    const raw = this.searchQuery.trim();
    return raw ? normalizeSearchText(raw) : '';
  }

  private isLineMatchSearch(line: BudgetLineItem, q: string): boolean {
    return (
      matchesSearch(line.number, q) ||
      matchesSearch(line.code, q) ||
      matchesSearch(line.name?.pl, q) ||
      matchesSearch(line.name?.en, q) ||
      matchesSearch(line.notes, q) ||
      matchesSearch(line.description?.pl, q) ||
      matchesSearch(line.description?.en, q)
    );
  }

  private isGroupDirectMatch(group: DynamicBudgetGroup, q: string): boolean {
    return (
      matchesSearch(group.number, q) ||
      matchesSearch(group.code, q) ||
      matchesSearch(group.name?.pl, q) ||
      matchesSearch(group.name?.en, q) ||
      matchesSearch(group.notes, q)
    );
  }

  private isCategoryDirectMatch(cat: DynamicBudgetCategory, q: string): boolean {
    return !q || matchesSearch(cat.name?.pl, q) || matchesSearch(cat.name?.en, q) || String(cat.number).includes(q);
  }

  private doesRemovedGroupMatchSearch(vGrp: DraftRemovedPrevYearGroup, q: string): boolean {
    if (
      matchesSearch(vGrp.number, q) ||
      matchesSearch(vGrp.code, q) ||
      matchesSearch(vGrp.name?.pl, q) ||
      matchesSearch(vGrp.name?.en, q) ||
      matchesSearch(vGrp.notes, q)
    ) {
      return true;
    }
    if (vGrp.removedLines.some((rl) => this.isLineMatchSearch(rl.displayLine, q))) {
      return true;
    }
    return vGrp.removedSubgroups.some((sub) => this.doesRemovedGroupMatchSearch(sub, q));
  }

  private doesContainerRemovedMatchSearch(container: CategorySection | DynamicBudgetGroup, q: string): boolean {
    if (!this.showPrevYearComparison) return false;
    const direct = this.prevYearDiff.removedDirectLinesByContainer.get(container) || [];
    if (direct.some((rl) => this.isLineMatchSearch(rl.displayLine, q))) {
      return true;
    }
    const groups = this.prevYearDiff.removedSubgroupsByContainer.get(container) || [];
    return groups.some((g) => this.doesRemovedGroupMatchSearch(g, q));
  }

  private doesItemMatchSearch(item: DynamicBudgetGroup | BudgetLineItem, q: string): boolean {
    if (isBudgetLine(item)) {
      return this.isLineMatchSearch(item, q);
    }
    if (isBudgetGroup(item)) {
      if (this.isGroupDirectMatch(item, q)) return true;
      if ((item.items || []).some((child) => this.doesItemMatchSearch(child, q))) return true;
      return this.doesContainerRemovedMatchSearch(item, q);
    }
    return false;
  }

  private doesSectionMatchSearch(section: CategorySection | undefined, q: string): boolean {
    if (!section || section.enabled === false) return false;
    if (!q) return true;
    if ((section.items || []).some((item) => this.doesItemMatchSearch(item, q))) return true;
    return this.doesContainerRemovedMatchSearch(section, q);
  }

  isSectionVisibleInFilter(
    category: DynamicBudgetCategory,
    section: CategorySection | undefined,
    secType: BudgetLineType
  ): boolean {
    if (!section || section.enabled === false) return false;
    if (this.selectedTypeFilter !== 'ALL' && this.selectedTypeFilter !== secType) return false;
    const q = this.normalizedSearchQuery;
    if (!q || this.isCategoryDirectMatch(category, q)) return true;
    return this.doesSectionMatchSearch(section, q);
  }

  isSectionItemVisible(category: DynamicBudgetCategory, item: DynamicBudgetGroup | BudgetLineItem): boolean {
    const q = this.normalizedSearchQuery;
    if (!q || this.isCategoryDirectMatch(category, q)) return true;
    return this.doesItemMatchSearch(item, q);
  }

  isGroupSearchExpanded(category: DynamicBudgetCategory, group: DynamicBudgetGroup, ancestorMatched?: boolean): boolean {
    const q = this.normalizedSearchQuery;
    return !q || Boolean(ancestorMatched) || this.isCategoryDirectMatch(category, q) || this.isGroupDirectMatch(group, q);
  }

  isGroupChildVisible(
    category: DynamicBudgetCategory,
    group: DynamicBudgetGroup,
    child: DynamicBudgetGroup | BudgetLineItem,
    ancestorMatched?: boolean
  ): boolean {
    if (this.isGroupSearchExpanded(category, group, ancestorMatched)) return true;
    return this.doesItemMatchSearch(child, this.normalizedSearchQuery);
  }

  get filteredCategories(): DynamicBudgetCategory[] {
    const list = this.displayCategories;
    if (!list || list.length === 0) return [];
    let res = list;

    if (this.selectedTypeFilter === 'REVENUE') {
      res = res.filter(
        (c) =>
          c.revenues &&
          c.revenues.enabled !== false &&
          ((c.revenues.items && c.revenues.items.length > 0) ||
            (c.totalPlannedRevenue || 0) > 0 ||
            this.hasRemovedItemsForContainer(c.revenues))
      );
    } else if (this.selectedTypeFilter === 'EXPENSE') {
      res = res.filter(
        (c) =>
          c.expenses &&
          c.expenses.enabled !== false &&
          ((c.expenses.items && c.expenses.items.length > 0) ||
            (c.totalPlannedExpense || 0) > 0 ||
            this.hasRemovedItemsForContainer(c.expenses))
      );
    }

    const q = this.normalizedSearchQuery;
    if (!q) {
      return res;
    }

    return res.filter((cat) => {
      if (this.isCategoryDirectMatch(cat, q)) {
        return true;
      }
      if (this.selectedTypeFilter !== 'EXPENSE' && this.doesSectionMatchSearch(cat.revenues, q)) {
        return true;
      }
      if (this.selectedTypeFilter !== 'REVENUE' && this.doesSectionMatchSearch(cat.expenses, q)) {
        return true;
      }
      return false;
    });
  }

  get filteredRemovedCategories(): DraftRemovedPrevYearCategory[] {
    if (!this.showPrevYearComparison || !this.prevYearDiff.removedCategories.length) return [];
    let list = this.prevYearDiff.removedCategories;
    if (this.selectedTypeFilter === 'REVENUE') {
      list = list.filter((vc) => Boolean(vc.revenues));
    } else if (this.selectedTypeFilter === 'EXPENSE') {
      list = list.filter((vc) => Boolean(vc.expenses));
    }
    const q = this.normalizedSearchQuery;
    if (!q) return list;

    return list.filter((vc) => {
      if (
        matchesSearch(vc.name?.pl, q) ||
        matchesSearch(vc.name?.en, q) ||
        (vc.number !== undefined && String(vc.number).includes(q))
      ) {
        return true;
      }
      const matchSec = (vSec?: DraftRemovedPrevYearSection) =>
        Boolean(
          vSec &&
            (vSec.directRemovedLines.some((rl) => this.isLineMatchSearch(rl.displayLine, q)) ||
              vSec.removedGroups.some((g) => this.doesRemovedGroupMatchSearch(g, q)))
        );
      if (this.selectedTypeFilter !== 'EXPENSE' && matchSec(vc.revenues)) return true;
      if (this.selectedTypeFilter !== 'REVENUE' && matchSec(vc.expenses)) return true;
      return false;
    });
  }

  getRemovedDirectLines(container: CategorySection | DynamicBudgetGroup | undefined): DraftRemovedPrevYearLine[] {
    if (!this.showPrevYearComparison || !container) return [];
    return this.prevYearDiff.removedDirectLinesByContainer.get(container) || [];
  }

  getRemovedSubgroups(container: CategorySection | DynamicBudgetGroup | undefined): DraftRemovedPrevYearGroup[] {
    if (!this.showPrevYearComparison || !container) return [];
    return this.prevYearDiff.removedSubgroupsByContainer.get(container) || [];
  }

  hasRemovedItemsForContainer(container: CategorySection | DynamicBudgetGroup | undefined): boolean {
    if (!this.showPrevYearComparison || !container) return false;
    return (
      (this.prevYearDiff.removedDirectLinesByContainer.get(container)?.length || 0) > 0 ||
      (this.prevYearDiff.removedSubgroupsByContainer.get(container)?.length || 0) > 0
    );
  }

  isRemovedLineVisible(
    entry: DraftRemovedPrevYearLine,
    ancestorMatched?: boolean,
    category?: DynamicBudgetCategory
  ): boolean {
    const q = this.normalizedSearchQuery;
    if (!q || ancestorMatched) return true;
    if (category && this.isCategoryDirectMatch(category, q)) return true;
    return this.isLineMatchSearch(entry.displayLine, q);
  }

  isRemovedGroupVisible(
    vGrp: DraftRemovedPrevYearGroup,
    ancestorMatched?: boolean,
    category?: DynamicBudgetCategory
  ): boolean {
    const q = this.normalizedSearchQuery;
    if (!q || ancestorMatched) return true;
    if (category && this.isCategoryDirectMatch(category, q)) return true;
    return this.doesRemovedGroupMatchSearch(vGrp, q);
  }

  isRemovedGroupSearchExpanded(
    vGrp: DraftRemovedPrevYearGroup,
    ancestorMatched?: boolean,
    category?: DynamicBudgetCategory
  ): boolean {
    const q = this.normalizedSearchQuery;
    if (!q || ancestorMatched) return true;
    if (category && this.isCategoryDirectMatch(category, q)) return true;
    return (
      matchesSearch(vGrp.number, q) ||
      matchesSearch(vGrp.code, q) ||
      matchesSearch(vGrp.name?.pl, q) ||
      matchesSearch(vGrp.name?.en, q) ||
      matchesSearch(vGrp.notes, q)
    );
  }

  isRemovedCategoryCollapsed(vCat: DraftRemovedPrevYearCategory): boolean {
    if (this.searchQuery.trim()) return false;
    return this.collapsedCategoryKeys.has(`removed:${vCat.id}`);
  }

  toggleRemovedCategoryCollapse(vCat: DraftRemovedPrevYearCategory, event?: Event): void {
    if (event) event.stopPropagation();
    const key = `removed:${vCat.id}`;
    if (this.collapsedCategoryKeys.has(key)) {
      this.collapsedCategoryKeys.delete(key);
    } else {
      this.collapsedCategoryKeys.add(key);
    }
  }

  isRemovedGroupCollapsed(vGrp: DraftRemovedPrevYearGroup): boolean {
    if (this.searchQuery.trim()) return false;
    return this.collapsedGroupKeys.has(`removed:${vGrp.id}`);
  }

  toggleRemovedGroupCollapse(vGrp: DraftRemovedPrevYearGroup, event?: Event): void {
    if (event) event.stopPropagation();
    const key = `removed:${vGrp.id}`;
    if (this.collapsedGroupKeys.has(key)) {
      this.collapsedGroupKeys.delete(key);
    } else {
      this.collapsedGroupKeys.add(key);
    }
  }

  getRemovedCategoryDirectMatch(vCat: DraftRemovedPrevYearCategory): boolean {
    const q = this.normalizedSearchQuery;
    return (
      !q ||
      matchesSearch(vCat.name?.pl, q) ||
      matchesSearch(vCat.name?.en, q) ||
      (vCat.number !== undefined && String(vCat.number).includes(q))
    );
  }

  getRemovedGroupMetrics(vGrp: DraftRemovedPrevYearGroup) {
    return {
      basePlanned: 0,
      amendmentsDelta: 0,
      currentPlanned: 0,
      actual: 0,
      executionPct: 0,
      prevYearComp: {
        prevYear: this.previousYearNumber,
        prevPlanned: vGrp.prevPlanned,
        prevActual: vGrp.prevActual,
        diff: vGrp.diff,
        pct: vGrp.pct,
        diffTone: vGrp.diffTone
      }
    };
  }

  getRemovedSectionMetrics(vSec: DraftRemovedPrevYearSection) {
    return {
      basePlanned: 0,
      amendmentsDelta: 0,
      currentPlanned: 0,
      actual: 0,
      executionPct: 0,
      prevYearComp: {
        prevYear: this.previousYearNumber,
        prevPlanned: vSec.prevPlanned,
        prevActual: vSec.prevActual,
        diff: vSec.diff,
        pct: vSec.pct,
        diffTone: vSec.diffTone
      }
    };
  }

  getRemovedCategoryMetrics(vCat: DraftRemovedPrevYearCategory) {
    return {
      basePlanned: 0,
      amendmentsDelta: 0,
      currentPlanned: 0,
      actual: 0,
      executionPct: 0,
      prevYearComp: {
        prevYear: this.previousYearNumber,
        prevPlanned: vCat.prevPlannedNet,
        prevActual: vCat.prevActualNet,
        diff: vCat.diff,
        pct: vCat.pct,
        diffTone: vCat.diffTone
      }
    };
  }

  getRemovedLineComp(entry: DraftRemovedPrevYearLine) {
    return {
      prevYear: this.previousYearNumber,
      prevPlanned: entry.prevPlanned,
      prevActual: entry.prevActual,
      diff: entry.diff,
      pct: entry.pct,
      diffTone: entry.diffTone
    };
  }

  private getCategoryKey(category: DynamicBudgetCategory): string {
    return category.id || String(category.number || '');
  }

  isCategoryCollapsed(category: DynamicBudgetCategory): boolean {
    if (this.searchQuery.trim()) return false;
    return this.collapsedCategoryKeys.has(this.getCategoryKey(category));
  }

  toggleCategoryCollapse(category: DynamicBudgetCategory, event?: Event): void {
    if (event) event.stopPropagation();
    const key = this.getCategoryKey(category);
    if (!key) return;
    if (this.collapsedCategoryKeys.has(key)) {
      this.collapsedCategoryKeys.delete(key);
    } else {
      this.collapsedCategoryKeys.add(key);
    }
  }

  private getSectionKey(category: DynamicBudgetCategory, secType: BudgetLineType): string {
    return `${category.id || category.number}:${secType}`;
  }

  private getGroupKey(group: DynamicBudgetGroup): string {
    return group.id || group.number || group.name?.pl || group.name?.en || '';
  }

  isSectionCollapsed(category: DynamicBudgetCategory, secType: BudgetLineType): boolean {
    if (this.searchQuery.trim()) return false;
    return this.collapsedSectionKeys.has(this.getSectionKey(category, secType));
  }

  toggleSectionCollapse(category: DynamicBudgetCategory, secType: BudgetLineType, event?: Event): void {
    if (event) event.stopPropagation();
    const key = this.getSectionKey(category, secType);
    if (this.collapsedSectionKeys.has(key)) {
      this.collapsedSectionKeys.delete(key);
    } else {
      this.collapsedSectionKeys.add(key);
    }
  }

  isGroupCollapsed(group: DynamicBudgetGroup): boolean {
    if (this.searchQuery.trim()) return false;
    return this.collapsedGroupKeys.has(this.getGroupKey(group));
  }

  toggleGroupCollapse(group: DynamicBudgetGroup, event?: Event): void {
    if (event) event.stopPropagation();
    const key = this.getGroupKey(group);
    if (!key) return;
    if (this.collapsedGroupKeys.has(key)) {
      this.collapsedGroupKeys.delete(key);
    } else {
      this.collapsedGroupKeys.add(key);
    }
  }

  get areAllCategoriesCollapsed(): boolean {
    if (this.searchQuery.trim() || this.filteredCategories.length === 0) return false;
    return this.filteredCategories.every((cat) =>
      this.collapsedCategoryKeys.has(this.getCategoryKey(cat))
    );
  }

  toggleCollapseAll(): void {
    if (this.areAllCategoriesCollapsed) {
      this.collapsedCategoryKeys.clear();
      this.collapsedSectionKeys.clear();
      this.collapsedGroupKeys.clear();
      return;
    }
    for (const cat of this.displayCategories) {
      const key = this.getCategoryKey(cat);
      if (key) {
        this.collapsedCategoryKeys.add(key);
      }
    }
  }

  clearSearch(): void {
    this.stateService.cancelPendingScrollRestore('BUDGET');
    this.searchQuery = '';
    this.saveViewState();
  }

  isCodeTruncated(code?: string): boolean {
    return !!code && code.trim().length >= 10;
  }

  getAllExistingCodes(type?: BudgetLineType): string[] {
    const codes: string[] = [];
    const collect = (items: (DynamicBudgetGroup | BudgetLineItem)[]) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          if (it.code) codes.push(it.code);
        } else if (isBudgetGroup(it)) {
          collect(it.items || []);
        }
      }
    };
    for (const cat of this.displayCategories) {
      if ((!type || type === 'REVENUE') && cat.revenues?.items) collect(cat.revenues.items);
      if ((!type || type === 'EXPENSE') && cat.expenses?.items) collect(cat.expenses.items);
    }
    return codes;
  }

  getAllExistingGroupCodes(): string[] {
    const codes: string[] = [];
    const collect = (items: (DynamicBudgetGroup | BudgetLineItem)[]) => {
      for (const it of items || []) {
        if (isBudgetGroup(it)) {
          if (it.code) codes.push(it.code);
          collect(it.items || []);
        }
      }
    };
    for (const cat of this.displayCategories) {
      if (cat.revenues?.items) collect(cat.revenues.items);
      if (cat.expenses?.items) collect(cat.expenses.items);
    }
    return codes;
  }

  private setPreviousYearBudget(prev: AnnualBudget | null): void {
    this.previousYearBudget = prev;
    this.previousYearBudgetForCharts = prev;
    this.previousYearLinesMap.clear();
    if (prev) {
      const lines = typeof prev.getAllLines === 'function' ? prev.getAllLines() : new AnnualBudget(prev).getAllLines();
      for (const ln of lines) {
        if (!ln.code) continue;
        const normCode = ln.code.toLowerCase().trim();
        const lineType = ln.type || 'EXPENSE';
        this.previousYearLinesMap.set(`${lineType}:${normCode}`, ln);
      }
    }
    this.rebuildPrevYearDiff();
  }

  private async loadPreviousYearBudget(year: number): Promise<void> {
    const prevYr = year - 1;
    const firstYear = this.app.configurations?.financesConfig?.firstYear;
    if (prevYr < 2000 || (firstYear && prevYr < firstYear)) {
      this.setPreviousYearBudget(null);
      return;
    }
    const prev = await this.financesService.getBudget(prevYr).catch(() => null);
    if (this.stateService.activeYear !== year) return;
    this.fetchedPrevChartsYear = prevYr;
    this.setPreviousYearBudget(prev);
  }

  getPreviousYearComparison(
    line: BudgetLineItem,
    defaultType?: BudgetLineType
  ): {
    prevYear: number;
    prevPlanned: number;
    prevActual: number;
    diff: number;
    pct: number | null;
    diffTone: 'favorable' | 'unfavorable' | 'neutral';
  } | null {
    if (!this.showPrevYearComparison || !line?.code) return null;
    const normCode = line.code.toLowerCase().trim();
    const lineType: BudgetLineType = line.type || defaultType || 'EXPENSE';
    const prevLine = this.previousYearLinesMap.get(`${lineType}:${normCode}`);
    if (!prevLine) return null;

    const prevPlanned = Number(prevLine.plannedAmount ?? prevLine.budgetedAmount) || 0;
    const prevActual = Number(prevLine.actualAmount) || 0;
    const currPlanned = Number(line.plannedAmount ?? line.budgetedAmount) || 0;
    const diff = Math.round((currPlanned - prevPlanned) * 100) / 100;

    let pct: number | null = null;
    if (prevPlanned !== 0) {
      pct = Math.round((diff / Math.abs(prevPlanned)) * 1000) / 10;
    } else if (Math.abs(diff) < 0.005) {
      pct = 0;
    }

    let diffTone: 'favorable' | 'unfavorable' | 'neutral' = 'neutral';
    if (isBudgetDeltaFavorable(diff, lineType)) {
      diffTone = 'favorable';
    } else if (isBudgetDeltaUnfavorable(diff, lineType)) {
      diffTone = 'unfavorable';
    }

    return {
      prevYear: this.previousYearNumber,
      prevPlanned,
      prevActual,
      diff,
      pct,
      diffTone
    };
  }

  getCategoryMetrics(category: DynamicBudgetCategory | undefined) {
    const revMetrics =
      category?.revenues && category.revenues.enabled !== false
        ? this.getSectionMetrics(category.revenues, 'REVENUE')
        : null;
    const expMetrics =
      category?.expenses && category.expenses.enabled !== false
        ? this.getSectionMetrics(category.expenses, 'EXPENSE')
        : null;
    const catExtra =
      category && this.showPrevYearComparison
        ? this.prevYearDiff.extraMetricsByCategory.get(category)
        : undefined;

    const basePlanned = Math.round(((revMetrics?.basePlanned || 0) - (expMetrics?.basePlanned || 0)) * 100) / 100;
    const amendmentsDelta = Math.round(((revMetrics?.amendmentsDelta || 0) - (expMetrics?.amendmentsDelta || 0)) * 100) / 100;
    const currentPlanned = Math.round(((revMetrics?.currentPlanned || 0) - (expMetrics?.currentPlanned || 0)) * 100) / 100;
    const actual = Math.round(((revMetrics?.actual || 0) - (expMetrics?.actual || 0)) * 100) / 100;
    const executionPct = currentPlanned !== 0 ? Math.round((actual / currentPlanned) * 10000) / 100 : null;

    let prevYearComp: {
      prevYear: number;
      prevPlanned: number;
      prevActual: number;
      diff: number;
      pct: number | null;
      diffTone: 'favorable' | 'unfavorable' | 'neutral';
    } | null = null;

    const hasCatExtra = Boolean(
      catExtra && (catExtra.revPlanned || catExtra.revActual || catExtra.expPlanned || catExtra.expActual)
    );
    if (this.showPrevYearComparison && (revMetrics?.prevYearComp || expMetrics?.prevYearComp || hasCatExtra)) {
      const revPrevPlanned = revMetrics?.prevYearComp?.prevPlanned ?? (catExtra?.revPlanned || 0);
      const revPrevActual = revMetrics?.prevYearComp?.prevActual ?? (catExtra?.revActual || 0);
      const expPrevPlanned = expMetrics?.prevYearComp?.prevPlanned ?? (catExtra?.expPlanned || 0);
      const expPrevActual = expMetrics?.prevYearComp?.prevActual ?? (catExtra?.expActual || 0);
      const prevPlanned = Math.round((revPrevPlanned - expPrevPlanned) * 100) / 100;
      const prevActual = Math.round((revPrevActual - expPrevActual) * 100) / 100;
      const diff = Math.round((currentPlanned - prevPlanned) * 100) / 100;

      let pct: number | null = null;
      if (prevPlanned !== 0) {
        pct = Math.round((diff / Math.abs(prevPlanned)) * 1000) / 10;
      } else if (Math.abs(diff) < 0.005) {
        pct = 0;
      }

      let diffTone: 'favorable' | 'unfavorable' | 'neutral' = 'neutral';
      if (isBudgetDeltaFavorable(diff, 'REVENUE')) {
        diffTone = 'favorable';
      } else if (isBudgetDeltaUnfavorable(diff, 'REVENUE')) {
        diffTone = 'unfavorable';
      }

      prevYearComp = {
        prevYear: this.previousYearNumber,
        prevPlanned,
        prevActual,
        diff,
        pct,
        diffTone
      };
    }

    return {
      basePlanned,
      amendmentsDelta,
      currentPlanned,
      actual,
      executionPct,
      prevYearComp
    };
  }

  getSectionMetrics(section: CategorySection | undefined, type: BudgetLineType) {
    return this.computeItemsMetrics(section?.items, type, section);
  }

  getGroupMetrics(group: DynamicBudgetGroup | undefined, type: BudgetLineType) {
    return this.computeItemsMetrics(group?.items, type, group);
  }

  private computeItemsMetrics(
    items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    type: BudgetLineType,
    ownerContainer?: CategorySection | DynamicBudgetGroup
  ): {
    basePlanned: number;
    amendmentsDelta: number;
    currentPlanned: number;
    actual: number;
    executionPct: number;
    prevYearComp: {
      prevYear: number;
      prevPlanned: number;
      prevActual: number;
      diff: number;
      pct: number | null;
      diffTone: 'favorable' | 'unfavorable' | 'neutral';
    } | null;
  } {
    let basePlanned = 0;
    let amendmentsDelta = 0;
    let currentPlanned = 0;
    let actual = 0;
    let matchedCount = 0;
    let prevPlannedSum = 0;
    let prevActualSum = 0;

    const collect = (
      nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
      container?: CategorySection | DynamicBudgetGroup
    ) => {
      for (const node of nodes || []) {
        if (isBudgetLine(node)) {
          if (node.isActive === false) continue;
          const lineBase = Number(node.budgetedAmount ?? node.plannedAmount) || 0;
          const lineDelta = Number(node.amendmentsDelta) || 0;
          const lineCurr = Number(node.plannedAmount ?? (lineBase + lineDelta)) || 0;
          const lineAct = Number(node.actualAmount) || 0;

          basePlanned += lineBase;
          amendmentsDelta += lineDelta;
          currentPlanned += lineCurr;
          actual += lineAct;

          if (this.showPrevYearComparison && node.code) {
            const lineType: BudgetLineType = node.type || type;
            const prevLine = this.previousYearLinesMap.get(`${lineType}:${node.code.toLowerCase().trim()}`);
            if (prevLine) {
              matchedCount++;
              prevPlannedSum += Number(prevLine.plannedAmount ?? prevLine.budgetedAmount) || 0;
              prevActualSum += Number(prevLine.actualAmount) || 0;
            }
          }
        } else if (isBudgetGroup(node)) {
          collect(node.items, node);
        }
      }

      if (this.showPrevYearComparison && container) {
        const extra = this.prevYearDiff.directExtraMetricsByContainer.get(container);
        if (extra) {
          matchedCount++;
          prevPlannedSum += extra.prevPlanned;
          prevActualSum += extra.prevActual;
        }
      }
    };

    collect(items, ownerContainer);

    basePlanned = Math.round(basePlanned * 100) / 100;
    amendmentsDelta = Math.round(amendmentsDelta * 100) / 100;
    currentPlanned = Math.round(currentPlanned * 100) / 100;
    actual = Math.round(actual * 100) / 100;
    const executionPct = currentPlanned !== 0 ? Math.round((actual / currentPlanned) * 10000) / 100 : 0;

    let prevYearComp: {
      prevYear: number;
      prevPlanned: number;
      prevActual: number;
      diff: number;
      pct: number | null;
      diffTone: 'favorable' | 'unfavorable' | 'neutral';
    } | null = null;

    if (this.showPrevYearComparison && matchedCount > 0) {
      prevPlannedSum = Math.round(prevPlannedSum * 100) / 100;
      prevActualSum = Math.round(prevActualSum * 100) / 100;
      const diff = Math.round((currentPlanned - prevPlannedSum) * 100) / 100;

      let pct: number | null = null;
      if (prevPlannedSum !== 0) {
        pct = Math.round((diff / Math.abs(prevPlannedSum)) * 1000) / 10;
      } else if (Math.abs(diff) < 0.005) {
        pct = 0;
      }

      let diffTone: 'favorable' | 'unfavorable' | 'neutral' = 'neutral';
      if (isBudgetDeltaFavorable(diff, type)) {
        diffTone = 'favorable';
      } else if (isBudgetDeltaUnfavorable(diff, type)) {
        diffTone = 'unfavorable';
      }

      prevYearComp = {
        prevYear: this.previousYearNumber,
        prevPlanned: prevPlannedSum,
        prevActual: prevActualSum,
        diff,
        pct,
        diffTone
      };
    }

    return {
      basePlanned,
      amendmentsDelta,
      currentPlanned,
      actual,
      executionPct,
      prevYearComp
    };
  }

  // ==========================================
  // BUDGET CHARTS SECTION
  // ==========================================
  showOpeningBalances = false;
  showBudgetCharts = false;
  previousYearBudgetForCharts: AnnualBudget | null = null;
  private fetchedPrevChartsYear: number | null = null;

  toggleOpeningBalances(): void {
    if (this.isEditingOpeningBalances) return;
    this.showOpeningBalances = !this.showOpeningBalances;
  }

  async toggleBudgetCharts(): Promise<void> {
    this.showBudgetCharts = !this.showBudgetCharts;
    if (this.showBudgetCharts && this.budget) {
      const prevYr = this.budget.year - 1;
      if (prevYr >= 2000 && this.fetchedPrevChartsYear !== prevYr) {
        this.fetchedPrevChartsYear = prevYr;
        const prev = await this.financesService.getBudget(prevYr).catch(() => null);
        this.setPreviousYearBudget(prev);
      }
    }
  }

  // ==========================================
  // SYSTEM MAPPINGS & OUT-OF-BUDGET CODES
  // ==========================================
  showSystemMappings = false;

  get allExpenseBudgetLines(): BudgetLineItem[] {
    const lines: BudgetLineItem[] = [];
    const collect = (items: (DynamicBudgetGroup | BudgetLineItem)[]) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          lines.push(it);
        } else if (isBudgetGroup(it)) {
          collect(it.items || []);
        }
      }
    };
    for (const cat of this.displayCategories) {
      if (cat.expenses?.items) collect(cat.expenses.items);
    }
    return lines;
  }

  get allRevenueBudgetLines(): BudgetLineItem[] {
    const lines: BudgetLineItem[] = [];
    const collect = (items: (DynamicBudgetGroup | BudgetLineItem)[]) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          lines.push(it);
        } else if (isBudgetGroup(it)) {
          collect(it.items || []);
        }
      }
    };
    for (const cat of this.displayCategories) {
      if (cat.revenues?.items) collect(cat.revenues.items);
    }
    return lines;
  }

  get outOfBudgetCodes(): OutOfBudgetCode[] {
    if (!this.budget) return [];
    if (!this.budget.outOfBudgetCodes) {
      this.budget.outOfBudgetCodes = [];
    }
    return this.budget.outOfBudgetCodes;
  }

  get canReorderOutOfBudgetCodes(): boolean {
    return this.canEdit && !this.isArchived && !this.activeSnapshotView && this.outOfBudgetCodes.length > 1;
  }

  toggleSystemMappings(): void {
    this.showSystemMappings = !this.showSystemMappings;
  }

  async onDiemsBudgetLineChange(code: string | null): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    this.budget.diemsBudgetLineCode = code || undefined;
    await this.saveBudgetChanges();
  }

  async onDepositsInterestBudgetLineChange(code: string | null): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    this.budget.depositsInterestBudgetLineCode = code || undefined;
    await this.saveBudgetChanges();
  }

  async openAddOutOfBudgetCodeAlert(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.OOB_CODE_ADD_TITLE'),
      inputs: [
        {
          name: 'code',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.BUDGET.OOB_CODE_FIELD_CODE')
        },
        {
          name: 'name',
          type: 'text',
          placeholder: this.translate.instant('COMMON.NAME')
        },
        {
          name: 'description',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.BUDGET.OOB_CODE_FIELD_DESC')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data) => {
            const code = (data.code || '').trim().toLowerCase().replace(/\s+/g, '-');
            const name = (data.name || '').trim();
            const description = (data.description || '').trim();
            if (!code || !name) return false;

            const conflict = findCrossModuleCodeConflict({
              code,
              budget: this.budget,
              categories: this.displayCategories,
              sections: this.cachedSections,
              meetings: this.cachedMeetings,
              isEn: this.app.currentLanguage === 'en'
            });
            if (conflict) {
              const toast = await this.toastCtrl.create({
                message: formatCodeConflictMessage(this.translate, conflict),
                duration: 3800,
                color: 'warning'
              });
              await toast.present();
              return false;
            }

            this.budget!.outOfBudgetCodes = [
              ...this.outOfBudgetCodes,
              { code, name, description, isActive: true }
            ];
            await this.saveBudgetChanges();
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async openEditOutOfBudgetCodeAlert(item: OutOfBudgetCode): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    const allowCodeEdit = this.canEdit && !this.isArchived && !this.activeSnapshotView && !this.isAmending;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.OOB_CODE_EDIT_TITLE'),
      inputs: [
        {
          name: 'code',
          type: 'text',
          value: item.code,
          disabled: !allowCodeEdit,
          placeholder: this.translate.instant('FINANCES.BUDGET.OOB_CODE_FIELD_CODE')
        },
        {
          name: 'name',
          type: 'text',
          value: item.name,
          placeholder: this.translate.instant('COMMON.NAME')
        },
        {
          name: 'description',
          type: 'text',
          value: item.description || '',
          placeholder: this.translate.instant('FINANCES.BUDGET.OOB_CODE_FIELD_DESC')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data) => {
            const oldCode = (item.code || '').trim();
            const newCode = allowCodeEdit ? (data.code || '').trim() : oldCode;
            const name = (data.name || '').trim();
            const description = (data.description || '').trim();
            if (!newCode || !name) return false;

            if (newCode !== oldCode) {
              const conflict = findCrossModuleCodeConflict({
                code: newCode,
                budget: this.budget,
                categories: this.displayCategories,
                sections: this.cachedSections,
                meetings: this.cachedMeetings,
                isEn: this.app.currentLanguage === 'en',
                excludeOobCode: oldCode
              });
              if (conflict) {
                const toast = await this.toastCtrl.create({
                  message: formatCodeConflictMessage(this.translate, conflict),
                  duration: 3800,
                  color: 'warning'
                });
                await toast.present();
                return false;
              }
            }

            item.code = newCode;
            item.name = name;
            item.description = description;
            const renames = newCode !== oldCode
              ? [{ oldCode, newCode, codeType: 'OUT_OF_BUDGET_CODE' as const }]
              : undefined;
            await this.saveBudgetChanges(renames);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async toggleOutOfBudgetCodeActive(item: OutOfBudgetCode): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    item.isActive = !item.isActive;
    await this.saveBudgetChanges();
  }

  async deleteOutOfBudgetCode(item: OutOfBudgetCode): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.CONFIRM'),
      message: this.translate.instant('FINANCES.BUDGET.OOB_CODE_DELETE_CONFIRM', { code: item.code }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            this.budget!.outOfBudgetCodes = this.outOfBudgetCodes.filter((c) => c.code !== item.code);
            this.closeDrawerIfTargetingSubtree({ groups: new Set(), codes: new Set(item.code ? [item.code] : []) });
            await this.saveBudgetChanges();
          }
        }
      ]
    });
    await alert.present();
  }

  async onDropOutOfBudgetCode(event: CdkDragDrop<OutOfBudgetCode[]>): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived || !this.canReorderOutOfBudgetCodes) return;
    if (event.previousIndex === event.currentIndex) return;
    const list = [...this.outOfBudgetCodes];
    moveItemInArray(list, event.previousIndex, event.currentIndex);
    this.budget.outOfBudgetCodes = list;
    await this.saveBudgetChanges();
  }

  // ==========================================
  // DRAG AND DROP REORDERING HANDLERS
  // ==========================================

  /**
   * Tier 1: Reordering entire categories via drag-and-drop
   */
  onDropCategory(event: CdkDragDrop<DynamicBudgetCategory[]>): void {
    if (!this.canModifyStructure || !this.budget) return;
    const targetList = this.isAmending ? this.amendmentWorkingCategories : this.budget?.categories;
    if (!targetList) return;
    moveItemInArray(targetList, event.previousIndex, event.currentIndex);
    targetList.forEach((cat, idx) => {
      cat.displayOrder = idx;
      cat.number = idx + 1;
    });
    if (this.isAmending) {
      this.refreshWorkingAmendmentState();
    } else {
      this.budget?.recalculateTotals();
      this.saveBudgetChanges();
    }
  }

  /**
   * Tier 2: Reordering direct lines and top-level groups within a section (revenues or expenses)
   */
  onDropSectionItem(section: CategorySection, event: CdkDragDrop<any[]>): void {
    if (!this.canModifyStructure || !this.budget || !section?.items) return;
    moveItemInArray(section.items, event.previousIndex, event.currentIndex);
    section.items.forEach((it, idx) => {
      it.displayOrder = idx;
    });
    if (this.isAmending) {
      this.refreshWorkingAmendmentState();
    } else {
      this.budget?.recalculateTotals();
      this.saveBudgetChanges();
    }
  }

  /**
   * Tier 3: Reordering lines and sub-groups within any group
   */
  onDropGroupItem(group: DynamicBudgetGroup, event: CdkDragDrop<any[]>): void {
    if (!this.canModifyStructure || !this.budget || !group?.items) return;
    moveItemInArray(group.items, event.previousIndex, event.currentIndex);
    group.items.forEach((it, idx) => {
      it.displayOrder = idx;
    });
    if (this.isAmending) {
      this.refreshWorkingAmendmentState();
    } else {
      this.budget?.recalculateTotals();
      this.saveBudgetChanges();
    }
  }

  // ==========================================
  // ACTIONS: CATEGORIES MANAGEMENT
  // ==========================================

  async openAddCategoryModal(): Promise<void> {
    if (!this.canModifyStructure || !this.budget) return;
    const list = this.isAmending ? this.amendmentWorkingCategories : (this.budget?.categories || []);
    const nextNumber = list.length + 1;
    const modal = await this.modalCtrl.create({
      component: BudgetCategoryModalComponent,
      componentProps: {
        isNew: true,
        defaultType: this.selectedTypeFilter,
        nextNumber
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.category) {
      data.category.displayOrder = list.length;
      data.category.number = list.length + 1;
      list.push(data.category);
      if (this.isAmending) {
        this.refreshWorkingAmendmentState();
      } else if (this.budget) {
        this.budget.categories = list;
        this.budget.recalculateTotals();
        await this.saveBudgetChanges();
      }
    }
  }

  async openEditCategoryModal(
    category: DynamicBudgetCategory,
    event?: Event,
    options?: { metadataOnly?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || !this.budget || this.isArchived || this.activeSnapshotView) return;
    const metadataOnly = Boolean(options?.metadataOnly);
    if (!metadataOnly && !this.canModifyStructure) return;
    const list = this.isAmending ? this.amendmentWorkingCategories : this.budget?.categories;
    if (!list) return;
    const modal = await this.modalCtrl.create({
      component: BudgetCategoryModalComponent,
      componentProps: {
        category,
        isNew: false,
        metadataOnly
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.category) {
      const idx = list.findIndex((c) => c.id === category.id);
      if (idx !== -1) {
        if (metadataOnly) {
          list[idx].categoryResultExplanation = data.category.categoryResultExplanation;
        } else {
          if (data.category.revenues && category.revenues) {
            data.category.revenues.items = category.revenues.items;
          }
          if (data.category.expenses && category.expenses) {
            data.category.expenses.items = category.expenses.items;
          }
          data.category.number = category.number;
          data.category.displayOrder = category.displayOrder;
          list[idx] = data.category;
        }
        if (this.isAmending) {
          this.refreshWorkingAmendmentState();
        } else if (this.budget) {
          this.budget.recalculateTotals();
          await this.saveBudgetChanges();
        }
      }
    }
  }

  async confirmDeleteCategory(category: DynamicBudgetCategory, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;
    const catDisplayName =
      `${category.number} ${(this.app.currentLanguage === 'en' ? category.name?.en : category.name?.pl) || category.name?.pl || category.name?.en || category.id}`;

    if (this.isAmending) {
      const baselineLines = this.collectCategoryBaselineLines(category);
      if (baselineLines.length > 0) {
        const totalPrevious = baselineLines.reduce((sum, entry) => sum + (Number(entry.orig.plannedAmount) || 0), 0);
        const existingJust = this.getAmendmentJustification(baselineLines[0].line.code, baselineLines[0].lineType);

        await this.openRemovalDialogOrDrawer({
          targetKind: 'CATEGORY',
          name: catDisplayName,
          childCount: baselineLines.length,
          previousAmount: totalPrevious,
          initialJustification: existingJust,
          editOnly: false,
          category
        });
        return;
      }
    }

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.CONFIRM_DELETE_CAT_TITLE'),
      message: this.translate.instant('FINANCES.BUDGET.CONFIRM_DELETE_CAT_MSG', {
        name: catDisplayName
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const subtreeTargets = this.collectSubtreeTargets([
              ...(category.revenues?.items || []),
              ...(category.expenses?.items || [])
            ]);
            if (this.isAmending) {
              this.amendmentWorkingCategories = this.amendmentWorkingCategories.filter((c) => c.id !== category.id);
              this.amendmentWorkingCategories.forEach((cat, idx) => {
                cat.displayOrder = idx;
                cat.number = idx + 1;
              });
              this.closeDrawerIfTargetingSubtree(subtreeTargets, category);
              this.refreshWorkingAmendmentState();
            } else if (this.budget) {
              this.budget.categories = (this.budget.categories || []).filter((c) => c.id !== category.id);
              this.budget.categories.forEach((cat, idx) => {
                cat.displayOrder = idx;
                cat.number = idx + 1;
              });
              this.closeDrawerIfTargetingSubtree(subtreeTargets, category);
              this.budget.recalculateTotals();
              await this.saveBudgetChanges();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async editCategoryRemovalJustification(category: DynamicBudgetCategory, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget || !this.isAmending) return;
    const baselineLines = this.collectCategoryBaselineLines(category);
    const catDisplayName =
      `${category.number} ${(this.app.currentLanguage === 'en' ? category.name?.en : category.name?.pl) || category.name?.pl || category.name?.en || category.id}`;
    const totalPrevious = baselineLines.reduce((sum, entry) => sum + (Number(entry.orig.plannedAmount) || 0), 0);
    const existingJust = baselineLines[0]
      ? this.getAmendmentJustification(baselineLines[0].line.code, baselineLines[0].lineType)
      : '';

    await this.openRemovalDialogOrDrawer({
      targetKind: 'CATEGORY',
      name: catDisplayName,
      childCount: baselineLines.length,
      previousAmount: totalPrevious,
      initialJustification: existingJust,
      editOnly: true,
      category
    });
  }

  async restoreRemovedCategory(category: DynamicBudgetCategory, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget || !this.isAmending) return;
    this.restoreCategorySubtreeFromRemoval(category);
    this.refreshWorkingAmendmentState();
  }

  // ==========================================
  // ACTIONS: REVENUE / EXPENSE SECTIONS
  // ==========================================

  async addRevenueSection(category: DynamicBudgetCategory, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;
    category.revenues = {
      enabled: true,
      type: 'REVENUE',
      items: []
    };
    if (this.isAmending) {
      this.refreshWorkingAmendmentState();
    } else {
      this.budget?.recalculateTotals();
      await this.saveBudgetChanges();
    }
  }

  async addExpenseSection(category: DynamicBudgetCategory, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;
    category.expenses = {
      enabled: true,
      type: 'EXPENSE',
      items: []
    };
    if (this.isAmending) {
      this.refreshWorkingAmendmentState();
    } else {
      this.budget?.recalculateTotals();
      await this.saveBudgetChanges();
    }
  }

  async confirmRemoveSection(category: DynamicBudgetCategory, type: 'REVENUE' | 'EXPENSE', event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.REMOVE_SECTION_TITLE'),
      message: this.translate.instant('FINANCES.BUDGET.REMOVE_SECTION_MSG'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            if (type === 'REVENUE') {
              category.revenues = undefined;
            } else {
              category.expenses = undefined;
            }
            if (this.isAmending) {
              this.refreshWorkingAmendmentState();
            } else {
              this.budget?.recalculateTotals();
              await this.saveBudgetChanges();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  // ==========================================
  // ACTIONS: GROUPS & SUBGROUPS
  // ==========================================

  async openAddGroupModal(
    targetContainer: CategorySection | DynamicBudgetGroup,
    category: DynamicBudgetCategory,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;
    const categoryName = `${category.number} ${(this.app.currentLanguage === 'en' ? category.name.en : category.name.pl) || category.name.pl || category.name.en}`;

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopGroupEditProps = {
        targetContainer,
        group: undefined,
        categoryName,
        isNew: true
      };
      this.desktopDrawerMode = 'GROUP_EDIT';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetGroupModalComponent,
      componentProps: {
        categoryName,
        isNew: true
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.group) {
      await this.persistGroupModalResult(targetContainer, undefined, data.group);
    }
  }

  async openEditGroupModal(
    group: DynamicBudgetGroup,
    category: DynamicBudgetCategory,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;
    const categoryName = `${category.number} ${(this.app.currentLanguage === 'en' ? category.name.en : category.name.pl) || category.name.pl || category.name.en}`;

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        if (this.desktopDrawerMode === 'GROUP_EDIT' && this.desktopGroupEditProps?.group === group) return;
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopGroupEditProps = {
        targetContainer: undefined,
        group,
        categoryName,
        isNew: false
      };
      this.desktopDrawerMode = 'GROUP_EDIT';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetGroupModalComponent,
      componentProps: {
        group,
        categoryName,
        isNew: false
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.group) {
      await this.persistGroupModalResult(undefined, group, data.group);
    }
  }

  private async persistGroupModalResult(
    targetContainer: CategorySection | DynamicBudgetGroup | undefined,
    existingGroup: DynamicBudgetGroup | undefined,
    savedGroup: DynamicBudgetGroup
  ): Promise<void> {
    if (existingGroup) {
      delete existingGroup.code;
      existingGroup.name = savedGroup.name;
      existingGroup.description = savedGroup.description;
      existingGroup.notes = savedGroup.notes;
    } else if (targetContainer) {
      delete savedGroup.code;
      targetContainer.items = targetContainer.items || [];
      savedGroup.displayOrder = targetContainer.items.length;
      targetContainer.items.push(savedGroup);
    }
    if (this.isAmending) {
      this.refreshWorkingAmendmentState();
    } else {
      this.budget?.recalculateTotals();
      await this.saveBudgetChanges();
    }
  }

  async confirmDeleteGroup(
    targetContainer: CategorySection | DynamicBudgetGroup,
    group: DynamicBudgetGroup,
    event?: Event,
    defaultType: BudgetLineType = 'EXPENSE'
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget) return;

    if (this.isAmending) {
      const baselineLines = this.collectGroupBaselineLines(group, defaultType);
      if (baselineLines.length > 0) {
        const groupName =
          (this.app.currentLanguage === 'en' ? group.name?.en : group.name?.pl) ||
          group.name?.pl ||
          group.name?.en ||
          '';
        const totalPrevious = baselineLines.reduce((sum, entry) => sum + (Number(entry.orig.plannedAmount) || 0), 0);
        const existingJust = this.getAmendmentJustification(baselineLines[0].line.code, baselineLines[0].lineType);

        await this.openRemovalDialogOrDrawer({
          targetKind: 'GROUP',
          name: groupName,
          childCount: baselineLines.length,
          previousAmount: totalPrevious,
          initialJustification: existingJust,
          editOnly: false,
          group,
          defaultType
        });
        return;
      }
    }

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.CONFIRM_DELETE_GRP_TITLE'),
      message: this.translate.instant('FINANCES.BUDGET.CONFIRM_DELETE_GRP_MSG', {
        name: (this.app.currentLanguage === 'en' ? group.name?.en : group.name?.pl) || group.name?.pl || group.name?.en
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            targetContainer.items = (targetContainer.items || []).filter((it) => it !== group);
            this.closeDrawerIfTargetingSubtree(this.collectSubtreeTargets([group]));
            if (this.isAmending) {
              this.refreshWorkingAmendmentState();
            } else {
              this.budget?.recalculateTotals();
              await this.saveBudgetChanges();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async editGroupRemovalJustification(
    group: DynamicBudgetGroup,
    event?: Event,
    defaultType: BudgetLineType = 'EXPENSE'
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget || !this.isAmending) return;
    const baselineLines = this.collectGroupBaselineLines(group, defaultType);
    const groupName =
      (this.app.currentLanguage === 'en' ? group.name?.en : group.name?.pl) ||
      group.name?.pl ||
      group.name?.en ||
      '';
    const totalPrevious = baselineLines.reduce((sum, entry) => sum + (Number(entry.orig.plannedAmount) || 0), 0);
    const existingJust = baselineLines[0]
      ? this.getAmendmentJustification(baselineLines[0].line.code, baselineLines[0].lineType)
      : '';

    await this.openRemovalDialogOrDrawer({
      targetKind: 'GROUP',
      name: groupName,
      childCount: baselineLines.length,
      previousAmount: totalPrevious,
      initialJustification: existingJust,
      editOnly: true,
      group,
      defaultType
    });
  }

  async restoreRemovedGroup(
    group: DynamicBudgetGroup,
    event?: Event,
    defaultType: BudgetLineType = 'EXPENSE'
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canModifyStructure || !this.budget || !this.isAmending) return;
    this.restoreGroupSubtreeFromRemoval(group, defaultType);
    this.refreshWorkingAmendmentState();
  }

  private collectItemsBaselineLines(
    items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    defaultType: BudgetLineType
  ): Array<{ line: BudgetLineItem; lineType: BudgetLineType; orig: any }> {
    const res: Array<{ line: BudgetLineItem; lineType: BudgetLineType; orig: any }> = [];
    for (const child of items || []) {
      if (isBudgetGroup(child)) {
        res.push(...this.collectItemsBaselineLines(child.items, defaultType));
      } else if (isBudgetLine(child)) {
        const lineType = child.type || defaultType;
        const orig = this.amendmentOriginalLinesMap.get(this.getAmendmentLineKey(child.code, lineType));
        if (orig) {
          res.push({ line: child, lineType, orig });
        }
      }
    }
    return res;
  }

  private collectGroupBaselineLines(
    group: DynamicBudgetGroup,
    defaultType: BudgetLineType
  ): Array<{ line: BudgetLineItem; lineType: BudgetLineType; orig: any }> {
    return this.collectItemsBaselineLines(group.items, defaultType);
  }

  private collectCategoryBaselineLines(
    category: DynamicBudgetCategory
  ): Array<{ line: BudgetLineItem; lineType: BudgetLineType; orig: any }> {
    return [
      ...this.collectItemsBaselineLines(category.revenues?.items, 'REVENUE'),
      ...this.collectItemsBaselineLines(category.expenses?.items, 'EXPENSE')
    ];
  }

  private markItemsSubtreeForRemoval(
    items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    defaultType: BudgetLineType,
    justification: string
  ): (DynamicBudgetGroup | BudgetLineItem)[] {
    const nextItems: (DynamicBudgetGroup | BudgetLineItem)[] = [];
    for (const child of items || []) {
      if (isBudgetGroup(child)) {
        if (this.collectItemsBaselineLines(child.items, defaultType).length > 0) {
          child.markedForRemoval = true;
          child.items = this.markItemsSubtreeForRemoval(child.items, defaultType, justification);
          nextItems.push(child);
        }
      } else if (isBudgetLine(child)) {
        const lineType = child.type || defaultType;
        const key = this.getAmendmentLineKey(child.code, lineType);
        const orig = this.amendmentOriginalLinesMap.get(key);
        if (orig) {
          child.markedForRemoval = true;
          this.setAmendmentJustification(child.code, lineType, justification);
          nextItems.push(child);
        }
      }
    }
    return nextItems;
  }

  private markGroupSubtreeForRemoval(
    group: DynamicBudgetGroup,
    defaultType: BudgetLineType,
    justification: string
  ): void {
    group.markedForRemoval = true;
    group.items = this.markItemsSubtreeForRemoval(group.items, defaultType, justification);
  }

  private markCategorySubtreeForRemoval(
    category: DynamicBudgetCategory,
    justification: string
  ): void {
    category.markedForRemoval = true;
    if (category.revenues) {
      const keptRev = this.markItemsSubtreeForRemoval(category.revenues.items, 'REVENUE', justification);
      if (keptRev.length > 0) {
        category.revenues.items = keptRev;
      } else {
        category.revenues = undefined;
      }
    }
    if (category.expenses) {
      const keptExp = this.markItemsSubtreeForRemoval(category.expenses.items, 'EXPENSE', justification);
      if (keptExp.length > 0) {
        category.expenses.items = keptExp;
      } else {
        category.expenses = undefined;
      }
    }
  }

  private restoreGroupSubtreeFromRemoval(group: DynamicBudgetGroup, defaultType: BudgetLineType): void {
    delete group.markedForRemoval;
    for (const child of group.items || []) {
      if (isBudgetGroup(child)) {
        this.restoreGroupSubtreeFromRemoval(child, defaultType);
      } else if (isBudgetLine(child)) {
        this.restoreSingleLineFromRemoval(child, defaultType);
      }
    }
  }

  private restoreCategorySubtreeFromRemoval(category: DynamicBudgetCategory): void {
    delete category.markedForRemoval;
    const restoreItems = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, defType: BudgetLineType) => {
      for (const child of items || []) {
        if (isBudgetGroup(child)) {
          this.restoreGroupSubtreeFromRemoval(child, defType);
        } else if (isBudgetLine(child)) {
          this.restoreSingleLineFromRemoval(child, defType);
        }
      }
    };
    if (category.revenues) restoreItems(category.revenues.items, 'REVENUE');
    if (category.expenses) restoreItems(category.expenses.items, 'EXPENSE');
  }

  private restoreSingleLineFromRemoval(lineItem: BudgetLineItem, defaultType: BudgetLineType = 'EXPENSE'): void {
    delete lineItem.markedForRemoval;
    const lineType = lineItem.type || defaultType;
    const key = this.getAmendmentLineKey(lineItem.code, lineType);
    const orig = this.amendmentOriginalLinesMap.get(key);
    if (orig) {
      const restoredPlanned = Number(orig.plannedAmount) || 0;
      const base = Number(lineItem.budgetedAmount ?? restoredPlanned) || 0;
      lineItem.plannedAmount = restoredPlanned;
      lineItem.amendmentsDelta = Math.round((restoredPlanned - base) * 100) / 100;
    }
    this.setAmendmentJustification(lineItem.code, lineType, '');
  }

  // ==========================================
  // ACTIONS: BUDGET LINES
  // ==========================================

  async openAddLineModal(
    targetContainer: CategorySection | DynamicBudgetGroup,
    defaultType: BudgetLineType = 'EXPENSE'
  ): Promise<void> {
    if (!this.canModifyStructure || !this.budget) return;
    const isGrp = isBudgetGroup(targetContainer);
    const prefix = isGrp ? (targetContainer as DynamicBudgetGroup).code || '' : '';
    const componentProps = {
      groupCodePrefix: prefix,
      existingCodes: this.getAllExistingCodes(defaultType),
      validateCodeFn: (candidateCode: string) => {
        const conflict = findCrossModuleCodeConflict({
          code: candidateCode,
          budget: this.budget,
          categories: this.displayCategories,
          sections: this.cachedSections,
          meetings: this.cachedMeetings,
          isEn: this.app.currentLanguage === 'en'
        });
        return conflict ? formatCodeConflictMessage(this.translate, conflict) : null;
      },
      lineType: defaultType,
      isNew: true,
      isAmending: this.isAmending,
      currentApprovedAmount: 0,
      initialJustification: ''
    };

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopLineEditProps = {
        ...componentProps,
        targetContainer,
        defaultType
      };
      this.desktopDrawerMode = 'LINE_EDIT';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetLineModalComponent,
      componentProps
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.line) {
      await this.persistLineModalResult(targetContainer, defaultType, undefined, data);
    }
  }

  async openEditLineModal(
    targetContainer: CategorySection | DynamicBudgetGroup,
    lineItem: BudgetLineItem,
    defaultType: BudgetLineType = 'EXPENSE'
  ): Promise<void> {
    if (!this.canModifyStructure || !this.budget) return;
    const isGrp = isBudgetGroup(targetContainer);
    const prefix = isGrp ? (targetContainer as DynamicBudgetGroup).code || '' : '';
    const lineType = lineItem.type || defaultType;
    const orig = this.amendmentOriginalLinesMap.get(this.getAmendmentLineKey(lineItem.code, lineType));
    const currentApproved = orig ? orig.plannedAmount : (this.isAmending ? 0 : (lineItem.plannedAmount || 0));
    const existingJustification = this.getAmendmentJustification(lineItem.code, lineType);

    const componentProps = {
      lineItem,
      groupCodePrefix: prefix,
      existingCodes: this.getAllExistingCodes(lineType).filter(
        (c) => c.toLowerCase().trim() !== (lineItem.code || '').toLowerCase().trim()
      ),
      validateCodeFn: (candidateCode: string) => {
        const conflict = findCrossModuleCodeConflict({
          code: candidateCode,
          budget: this.budget,
          categories: this.displayCategories,
          sections: this.cachedSections,
          meetings: this.cachedMeetings,
          isEn: this.app.currentLanguage === 'en',
          excludeBudgetLineCode: lineItem.code,
          excludeBudgetLineType: lineType
        });
        return conflict ? formatCodeConflictMessage(this.translate, conflict) : null;
      },
      lineType,
      isNew: false,
      allowCodeEdit: this.canEdit && !this.isArchived && !this.activeSnapshotView && !this.isAmending,
      isAmending: this.isAmending,
      currentApprovedAmount: currentApproved,
      initialJustification: existingJustification
    };

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopLineEditProps = {
        ...componentProps,
        targetContainer,
        defaultType: lineType
      };
      this.desktopDrawerMode = 'LINE_EDIT';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetLineModalComponent,
      componentProps
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.line) {
      await this.persistLineModalResult(targetContainer, lineType, lineItem, data);
    }
  }

  private async persistLineModalResult(
    targetContainer: CategorySection | DynamicBudgetGroup,
    lineType: BudgetLineType,
    existingLine: BudgetLineItem | undefined,
    data: { line: BudgetLineItem; justification?: string }
  ): Promise<void> {
    if (!existingLine) {
      data.line.type = lineType;
      targetContainer.items = targetContainer.items || [];
      data.line.displayOrder = targetContainer.items.length;
      targetContainer.items.push(data.line);

      if (this.isAmending) {
        if (data.justification !== undefined) {
          this.setAmendmentJustification(data.line.code, lineType, data.justification);
        }
        this.refreshWorkingAmendmentState();
      } else if (this.budget) {
        this.budget.recalculateTotals();
        await this.saveBudgetChanges();
      }
      return;
    }

    const idx = (targetContainer.items || []).findIndex((it) => isBudgetLine(it) && it.code === existingLine.code);
    if (idx !== -1) {
      const effectiveLineType = existingLine.type || lineType;
      data.line.type = effectiveLineType;
      targetContainer.items[idx] = data.line;

      if (this.isAmending) {
        if (data.justification !== undefined) {
          this.setAmendmentJustification(data.line.code, effectiveLineType, data.justification);
        }
        this.refreshWorkingAmendmentState();
      } else if (this.budget) {
        const oldCode = existingLine.code;
        const newCode = data.line.code;
        let codeRenames:
          | Array<{
              oldCode: string;
              newCode: string;
              codeType?: 'BUDGET_CODE' | 'OUT_OF_BUDGET_CODE';
              lineType?: 'REVENUE' | 'EXPENSE';
            }>
          | undefined;
        if (oldCode && newCode && oldCode !== newCode) {
          if (this.budget.diemsBudgetLineCode === oldCode && lineType === 'EXPENSE') {
            this.budget.diemsBudgetLineCode = newCode;
          }
          if (this.budget.depositsInterestBudgetLineCode === oldCode && lineType === 'REVENUE') {
            this.budget.depositsInterestBudgetLineCode = newCode;
          }
          codeRenames = [{ oldCode, newCode, codeType: 'BUDGET_CODE', lineType }];
        }
        this.budget.recalculateTotals();
        await this.saveBudgetChanges(codeRenames);
      }
    }
  }

  async confirmDeleteLine(
    targetContainer: CategorySection | DynamicBudgetGroup,
    lineItem: BudgetLineItem,
    defaultType: BudgetLineType = 'EXPENSE'
  ): Promise<void> {
    if (!this.canModifyStructure || !this.budget) return;
    if (this.isAmending) {
      const lineType = lineItem.type || defaultType;
      const key = this.getAmendmentLineKey(lineItem.code, lineType);
      const orig = this.amendmentOriginalLinesMap.get(key);

      if (orig) {
        const lineName =
          (this.app.currentLanguage === 'en' ? lineItem.name?.en : lineItem.name?.pl) ||
          lineItem.name?.pl ||
          lineItem.name?.en ||
          lineItem.code;
        const existingJust = this.getAmendmentJustification(lineItem.code, lineType);

        await this.openRemovalDialogOrDrawer({
          targetKind: 'LINE',
          code: lineItem.code,
          name: lineName,
          previousAmount: Number(orig.plannedAmount) || 0,
          initialJustification: existingJust,
          editOnly: false,
          lineItem,
          defaultType: lineType
        });
        return;
      }
    }

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.BUDGET.CONFIRM_DELETE_MSG', { code: lineItem.code }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            if (!this.isAmending && this.showPrevYearComparison && this.budget && lineItem.code) {
              const lineType: BudgetLineType = lineItem.type || 'EXPENSE';
              const key = normalizePrevYearLineKey(lineItem.code, lineType);
              const prevLine = this.previousYearLinesMap.get(key);
              if (prevLine) {
                const currDescPl = (lineItem.description?.pl || '').trim();
                const currDescEn = (lineItem.description?.en || '').trim();
                const prevDescPl = (prevLine.description?.pl || '').trim();
                const prevDescEn = (prevLine.description?.en || '').trim();
                const currNotes = (lineItem.notes || '').trim();
                if (currDescPl !== prevDescPl || currDescEn !== prevDescEn || currNotes) {
                  this.upsertRemovedPrevYearOverride(lineItem.code, lineType, {
                    description: { pl: currDescPl, en: currDescEn },
                    notes: currNotes
                  });
                }
              }
            }
            targetContainer.items = (targetContainer.items || []).filter((it) => !isBudgetLine(it) || it.code !== lineItem.code);
            this.closeDrawerIfTargetingSubtree({ groups: new Set(), codes: new Set(lineItem.code ? [lineItem.code] : []) });
            if (this.isAmending) {
              this.refreshWorkingAmendmentState();
            } else if (this.budget) {
              this.budget.recalculateTotals();
              this.rebuildPrevYearDiff();
              await this.saveBudgetChanges();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async editLineRemovalJustification(lineItem: BudgetLineItem, defaultType: BudgetLineType = 'EXPENSE'): Promise<void> {
    if (!this.canModifyStructure || !this.budget || !this.isAmending) return;
    const lineType = lineItem.type || defaultType;
    const key = this.getAmendmentLineKey(lineItem.code, lineType);
    const orig = this.amendmentOriginalLinesMap.get(key);
    const lineName =
      (this.app.currentLanguage === 'en' ? lineItem.name?.en : lineItem.name?.pl) ||
      lineItem.name?.pl ||
      lineItem.name?.en ||
      lineItem.code;
    const existingJust = this.getAmendmentJustification(lineItem.code, lineType);

    await this.openRemovalDialogOrDrawer({
      targetKind: 'LINE',
      code: lineItem.code,
      name: lineName,
      previousAmount: Number(orig?.plannedAmount ?? 0) || 0,
      initialJustification: existingJust,
      editOnly: true,
      lineItem,
      defaultType: lineType
    });
  }

  private async openRemovalDialogOrDrawer(props: {
    targetKind: 'LINE' | 'GROUP' | 'CATEGORY';
    code?: string;
    name: string;
    childCount?: number;
    previousAmount: number;
    initialJustification: string;
    editOnly: boolean;
    lineItem?: BudgetLineItem;
    group?: DynamicBudgetGroup;
    category?: DynamicBudgetCategory;
    defaultType?: BudgetLineType;
  }): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const isSameTarget =
          this.desktopDrawerMode === 'REMOVAL_EDIT' &&
          this.desktopRemovalProps?.targetKind === props.targetKind &&
          ((props.lineItem && this.desktopRemovalProps?.lineItem === props.lineItem) ||
            (props.group && this.desktopRemovalProps?.group === props.group) ||
            (props.category && this.desktopRemovalProps?.category === props.category));
        if (isSameTarget) return;
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopRemovalProps = props;
      this.desktopDrawerMode = 'REMOVAL_EDIT';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: AmendmentRemovalModalComponent,
      componentProps: {
        targetKind: props.targetKind,
        code: props.code || '',
        name: props.name,
        childCount: props.childCount || 0,
        previousAmount: props.previousAmount,
        initialJustification: props.initialJustification,
        editOnly: props.editOnly
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (!data?.confirmed) return;

    this.applyRemovalModalResult(props, data.justification || '');
  }

  private applyRemovalModalResult(
    props: {
      targetKind: 'LINE' | 'GROUP' | 'CATEGORY';
      editOnly: boolean;
      lineItem?: BudgetLineItem;
      group?: DynamicBudgetGroup;
      category?: DynamicBudgetCategory;
      defaultType?: BudgetLineType;
    },
    rawJustification: string
  ): void {
    const just = (rawJustification || '').trim();
    if (props.targetKind === 'CATEGORY' && props.category) {
      if (props.editOnly) {
        const baselineLines = this.collectCategoryBaselineLines(props.category);
        for (const entry of baselineLines) {
          this.setAmendmentJustification(entry.line.code, entry.lineType, just);
        }
        this.recomputeAmendmentDiff();
      } else {
        this.markCategorySubtreeForRemoval(props.category, just);
        this.refreshWorkingAmendmentState();
      }
      return;
    }

    if (props.targetKind === 'GROUP' && props.group) {
      const defType = props.defaultType || 'EXPENSE';
      if (props.editOnly) {
        const baselineLines = this.collectGroupBaselineLines(props.group, defType);
        for (const entry of baselineLines) {
          this.setAmendmentJustification(entry.line.code, entry.lineType, just);
        }
        this.recomputeAmendmentDiff();
      } else {
        this.markGroupSubtreeForRemoval(props.group, defType, just);
        this.refreshWorkingAmendmentState();
      }
      return;
    }

    if (props.targetKind === 'LINE' && props.lineItem) {
      const lineType = props.lineItem.type || props.defaultType || 'EXPENSE';
      if (!props.editOnly) {
        props.lineItem.markedForRemoval = true;
      }
      this.setAmendmentJustification(props.lineItem.code, lineType, just);
      if (props.editOnly) {
        this.recomputeAmendmentDiff();
      } else {
        this.refreshWorkingAmendmentState();
      }
    }
  }

  async restoreRemovedLine(lineItem: BudgetLineItem, defaultType: BudgetLineType = 'EXPENSE'): Promise<void> {
    if (!this.canModifyStructure || !this.budget || !this.isAmending) return;
    this.restoreSingleLineFromRemoval(lineItem, defaultType);
    this.refreshWorkingAmendmentState();
  }

  isContainerMarkedForRemoval(
    container: CategorySection | DynamicBudgetGroup | undefined | null,
    category?: DynamicBudgetCategory | null
  ): boolean {
    if (this.isAmending && category?.markedForRemoval) return true;
    return Boolean(container && isBudgetGroup(container) && container.markedForRemoval);
  }

  // ==========================================
  // AMENDMENT LIFECYCLE METHODS
  // ==========================================

  isDeltaFavorable(delta: number | undefined | null, type?: BudgetLineType): boolean {
    return isBudgetDeltaFavorable(delta, type);
  }

  isDeltaUnfavorable(delta: number | undefined | null, type?: BudgetLineType): boolean {
    return isBudgetDeltaUnfavorable(delta, type);
  }

  private getAmendmentLineKey(code: string | undefined, lineType: BudgetLineType): string {
    return `${lineType}:${String(code || '').trim().toLowerCase()}`;
  }

  private getAmendmentJustification(code: string | undefined, lineType: BudgetLineType): string {
    const key = this.getAmendmentLineKey(code, lineType);
    return this.amendmentJustifications[key] || '';
  }

  private setAmendmentJustification(
    code: string | undefined,
    lineType: BudgetLineType,
    justification: string | undefined
  ): void {
    const cleanCode = String(code || '').trim();
    if (!cleanCode) return;
    const key = this.getAmendmentLineKey(cleanCode, lineType);
    const cleanJust = (justification || '').trim();
    if (cleanJust) {
      this.amendmentJustifications[key] = cleanJust;
    } else {
      delete this.amendmentJustifications[key];
    }
  }

  getLineDiff(code: string, type?: BudgetLineType): BudgetAmendmentItem | undefined {
    if (!this.isAmending) return undefined;
    const normCode = String(code || '').trim().toLowerCase();
    return this.amendmentItemsDiff.find((d) => {
      const dCode = String(d.budgetCode || d.lineCode || '').trim().toLowerCase();
      if (dCode !== normCode) return false;
      if (type && d.type && d.type !== type) return false;
      return true;
    });
  }

  recalculateWorkingTotals(): void {
    const tempBudget = new AnnualBudget({ categories: this.amendmentWorkingCategories });
    tempBudget.recalculateTotals();
    this.amendmentWorkingCategories = tempBudget.categories;
  }

  private buildLinesMap(categories: DynamicBudgetCategory[]): Map<string, {
    lineId?: string;
    lineNumber?: string;
    code: string;
    plannedAmount: number;
    name: { pl: string; en: string };
    type: BudgetLineType;
    categoryPath: string;
    actualAmountAtTime: number;
  }> {
    const map = new Map();
    const revLabel = this.app.currentLanguage === 'en' ? 'Revenue' : 'Przychody';
    const expLabel = this.app.currentLanguage === 'en' ? 'Expense' : 'Koszty';
    for (const cat of categories || []) {
      const catName = (this.app.currentLanguage === 'en' ? cat.name?.en : cat.name?.pl) || cat.name?.pl || cat.name?.en || `Kategoria ${cat.number}`;
      if (cat.revenues?.items) {
        this.collectLinesIntoMap(cat.revenues.items, `${catName} > ${revLabel}`, 'REVENUE', map);
      }
      if (cat.expenses?.items) {
        this.collectLinesIntoMap(cat.expenses.items, `${catName} > ${expLabel}`, 'EXPENSE', map);
      }
    }
    return map;
  }

  private collectLinesIntoMap(
    items: (DynamicBudgetGroup | BudgetLineItem)[],
    currentPath: string,
    defaultType: BudgetLineType,
    map: Map<string, any>
  ): void {
    for (const item of items || []) {
      if (isBudgetGroup(item)) {
        const grpName = (this.app.currentLanguage === 'en' ? item.name?.en : item.name?.pl) || item.name?.pl || item.name?.en || item.id;
        this.collectLinesIntoMap(item.items || [], `${currentPath} > ${grpName}`, defaultType, map);
      } else if (isBudgetLine(item)) {
        const lineType = item.type || defaultType;
        map.set(this.getAmendmentLineKey(item.code, lineType), {
          lineId: item.id || item.code,
          lineNumber: item.number || '',
          code: item.code,
          plannedAmount: Number(item.plannedAmount ?? item.budgetedAmount) || 0,
          name: { pl: item.name?.pl || '', en: item.name?.en || '' },
          type: lineType,
          categoryPath: currentPath,
          actualAmountAtTime: Number(item.actualAmount) || 0
        });
      }
    }
  }

  private extractAllLinesWithPaths(
    categories: DynamicBudgetCategory[]
  ): { line: BudgetLineItem; defaultType: BudgetLineType; categoryPath: string }[] {
    const list: { line: BudgetLineItem; defaultType: BudgetLineType; categoryPath: string }[] = [];
    const revLabel = this.app.currentLanguage === 'en' ? 'Revenue' : 'Przychody';
    const expLabel = this.app.currentLanguage === 'en' ? 'Expense' : 'Koszty';
    for (const cat of categories || []) {
      const catName = (this.app.currentLanguage === 'en' ? cat.name?.en : cat.name?.pl) || cat.name?.pl || cat.name?.en || `Kategoria ${cat.number}`;
      if (cat.revenues?.items) {
        this.collectLinesWithPaths(cat.revenues.items, `${catName} > ${revLabel}`, 'REVENUE', list);
      }
      if (cat.expenses?.items) {
        this.collectLinesWithPaths(cat.expenses.items, `${catName} > ${expLabel}`, 'EXPENSE', list);
      }
    }
    return list;
  }

  private collectLinesWithPaths(
    items: (DynamicBudgetGroup | BudgetLineItem)[],
    currentPath: string,
    defaultType: BudgetLineType,
    list: { line: BudgetLineItem; defaultType: BudgetLineType; categoryPath: string }[]
  ): void {
    for (const item of items || []) {
      if (isBudgetGroup(item)) {
        const grpName = (this.app.currentLanguage === 'en' ? item.name?.en : item.name?.pl) || item.name?.pl || item.name?.en || item.id;
        this.collectLinesWithPaths(item.items || [], `${currentPath} > ${grpName}`, defaultType, list);
      } else if (isBudgetLine(item)) {
        list.push({ line: item, defaultType, categoryPath: currentPath });
      }
    }
  }

  recomputeAmendmentDiff(): void {
    const workingLines = this.extractAllLinesWithPaths(this.amendmentWorkingCategories);
    const diffItems: BudgetAmendmentItem[] = [];
    const seenKeys = new Set<string>();

    for (const w of workingLines) {
      if (w.line.markedForRemoval) {
        continue;
      }
      const lineType = w.line.type || w.defaultType;
      const key = this.getAmendmentLineKey(w.line.code, lineType);
      seenKeys.add(key);
      const orig = this.amendmentOriginalLinesMap.get(key);
      const justification = this.getAmendmentJustification(w.line.code, lineType);

      if (!orig) {
        // Newly added line
        const proposed = Number(w.line.plannedAmount) || 0;
        diffItems.push({
          lineId: w.line.id || w.line.code,
          lineNumber: w.line.number || '',
          budgetCode: w.line.code,
          lineCode: w.line.code,
          lineName: { pl: w.line.name?.pl || '', en: w.line.name?.en || '' },
          newLineName: { pl: w.line.name?.pl || '', en: w.line.name?.en || '' },
          type: lineType,
          changeType: 'ADD_LINE',
          currentAmount: 0,
          previousAmount: 0,
          proposedAmount: proposed,
          newAmount: proposed,
          deltaAmount: proposed,
          difference: proposed,
          actualAmountAtTime: Number(w.line.actualAmount) || 0,
          explanation: justification,
          justification,
          categoryPath: w.categoryPath
        });
      } else {
        const proposed = Number(w.line.plannedAmount) || 0;
        const current = Number(orig.plannedAmount) || 0;
        const delta = Math.round((proposed - current) * 100) / 100;
        const nameChanged = (w.line.name?.pl || '') !== orig.name.pl || (w.line.name?.en || '') !== orig.name.en;
        const amountChanged = Math.abs(delta) > 0.001;

        if (amountChanged || nameChanged) {
          diffItems.push({
            lineId: orig.lineId || w.line.code,
            lineNumber: w.line.number || orig.lineNumber || '',
            budgetCode: w.line.code,
            lineCode: w.line.code,
            lineName: { pl: w.line.name?.pl || '', en: w.line.name?.en || '' },
            oldLineName: { pl: orig.name.pl, en: orig.name.en },
            newLineName: { pl: w.line.name?.pl || '', en: w.line.name?.en || '' },
            type: orig.type,
            changeType: amountChanged ? 'MODIFY_LINE' : 'RENAME_LINE',
            currentAmount: current,
            previousAmount: current,
            proposedAmount: proposed,
            newAmount: proposed,
            deltaAmount: delta,
            difference: delta,
            actualAmountAtTime: orig.actualAmountAtTime,
            explanation: justification,
            justification,
            categoryPath: w.categoryPath
          });
        }
      }
    }

    // Lines removed in draft
    for (const [key, orig] of this.amendmentOriginalLinesMap.entries()) {
      if (!seenKeys.has(key)) {
        const current = Number(orig.plannedAmount) || 0;
        const justification = this.getAmendmentJustification(orig.code, orig.type);
        diffItems.push({
          lineId: orig.lineId || orig.code,
          lineNumber: orig.lineNumber || '',
          budgetCode: orig.code,
          lineCode: orig.code,
          lineName: { pl: orig.name.pl, en: orig.name.en },
          oldLineName: { pl: orig.name.pl, en: orig.name.en },
          type: orig.type,
          changeType: 'REMOVE_LINE',
          currentAmount: current,
          previousAmount: current,
          proposedAmount: 0,
          newAmount: 0,
          deltaAmount: -current,
          difference: -current,
          actualAmountAtTime: orig.actualAmountAtTime,
          explanation: justification,
          justification,
          categoryPath: orig.categoryPath
        });
      }
    }

    this.amendmentItemsDiff = diffItems;
  }

  get hasUnsavedAmendmentChanges(): boolean {
    if (!this.isAmending) return false;
    return this.buildAmendmentSnapshot() !== this.amendmentSavedSnapshot;
  }

  private buildAmendmentSnapshot(): string {
    const stripVolatileActuals = (cats: DynamicBudgetCategory[]) =>
      JSON.parse(JSON.stringify(cats || []), (k, v) => {
        if (
          k === 'actualAmount' ||
          k === 'variance' ||
          k === 'executionPercentage' ||
          k === 'totalActual' ||
          k === 'subtotalActual' ||
          k === 'totalActualRevenue' ||
          k === 'totalActualExpense' ||
          k === 'actualNetResult'
        ) {
          return undefined;
        }
        return v;
      });
    return JSON.stringify({
      categories: stripVolatileActuals(this.amendmentWorkingCategories || []),
      justifications: this.amendmentJustifications || {}
    });
  }

  private buildLiveActualsMap(budget: AnnualBudget | null | undefined): Map<string, number> {
    const map = new Map<string, number>();
    if (!budget) return map;
    const collect = (cats: DynamicBudgetCategory[] | undefined) => {
      const walk = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, defType: BudgetLineType) => {
        for (const it of items || []) {
          if (isBudgetLine(it) && it.code) {
            const key = this.getAmendmentLineKey(it.code, it.type || defType);
            map.set(key, Number(it.actualAmount) || 0);
          } else if (isBudgetGroup(it)) {
            walk(it.items, defType);
          }
        }
      };
      for (const c of cats || []) {
        walk(c.revenues?.items, 'REVENUE');
        walk(c.expenses?.items, 'EXPENSE');
      }
    };
    collect(budget.categories || []);
    if (budget.draftAmendment?.draftCategories?.length) {
      collect(budget.draftAmendment.draftCategories);
    }
    return map;
  }

  private applyLiveActualsToWorkingCategories(
    categories: DynamicBudgetCategory[],
    actualsMap: Map<string, number>
  ): void {
    const walk = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, defType: BudgetLineType) => {
      for (const it of items || []) {
        if (isBudgetLine(it) && it.code) {
          const key = this.getAmendmentLineKey(it.code, it.type || defType);
          if (actualsMap.has(key)) {
            it.actualAmount = actualsMap.get(key) || 0;
          }
        } else if (isBudgetGroup(it)) {
          walk(it.items, defType);
        }
      }
    };
    for (const c of categories || []) {
      walk(c.revenues?.items, 'REVENUE');
      walk(c.expenses?.items, 'EXPENSE');
    }
  }

  private syncAmendmentExecutionFromBudget(budget: AnnualBudget): void {
    const freshOrigMap = this.buildLinesMap(budget.categories || []);
    for (const [k, v] of freshOrigMap.entries()) {
      this.amendmentOriginalLinesMap.set(k, v);
    }
    const actualsMap = this.buildLiveActualsMap(budget);
    this.applyLiveActualsToWorkingCategories(this.amendmentWorkingCategories, actualsMap);
    this.refreshWorkingAmendmentState();
  }

  private refreshWorkingAmendmentState(): void {
    this.recalculateWorkingTotals();
    this.recomputeAmendmentDiff();
  }

  private clearLocalAmendmentSession(): void {
    this.isAmending = false;
    this.amendmentWorkingCategories = [];
    this.amendmentItemsDiff = [];
    this.amendmentJustifications = {};
    this.amendmentSavedSnapshot = '';
  }

  async startOrContinueAmendment(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;

    if (this.lastSyncedBudgetEpoch !== this.financesService.getDomainEpoch('BUDGET')) {
      await this.loadBudget(this.budget.year, { silent: true, forceRefresh: true });
      if (!this.budget) return;
    }

    this.amendmentOriginalLinesMap = this.buildLinesMap(this.budget.categories || []);

    if (this.budget.draftAmendment && this.budget.draftAmendment.draftCategories?.length) {
      this.amendmentWorkingCategories = JSON.parse(JSON.stringify(this.budget.draftAmendment.draftCategories));
      this.applyLiveActualsToWorkingCategories(
        this.amendmentWorkingCategories,
        this.buildLiveActualsMap(this.budget)
      );
      this.amendmentJustifications = {};
      for (const it of this.budget.draftAmendment.itemsDiff || []) {
        const c = (it.budgetCode || it.lineCode || '').trim();
        const just = (it.explanation || it.justification || '').trim();
        if (!c || !just) continue;
        if (it.type === 'REVENUE' || it.type === 'EXPENSE') {
          this.setAmendmentJustification(c, it.type, just);
        } else {
          // Legacy fallback only when saved diff item had no explicit type
          const revKey = this.getAmendmentLineKey(c, 'REVENUE');
          const expKey = this.getAmendmentLineKey(c, 'EXPENSE');
          const inRev = this.amendmentOriginalLinesMap.has(revKey);
          const inExp = this.amendmentOriginalLinesMap.has(expKey);
          if (inRev && !inExp && !this.amendmentJustifications[revKey]) {
            this.amendmentJustifications[revKey] = just;
          } else if (inExp && !inRev && !this.amendmentJustifications[expKey]) {
            this.amendmentJustifications[expKey] = just;
          }
        }
      }
    } else {
      this.amendmentWorkingCategories = JSON.parse(JSON.stringify(this.budget.categories || []));
      this.amendmentJustifications = {};
    }

    this.recalculateWorkingTotals();
    this.recomputeAmendmentDiff();
    this.amendmentSavedSnapshot = this.buildAmendmentSnapshot();
    this.isAmending = true;
  }

  async saveDraftAmendment(silent: boolean = false): Promise<boolean> {
    if (!this.canEdit || !this.budget || this.isArchived || this.isSavingAmendmentDraft) return false;
    this.isSavingAmendmentDraft = true;
    this.recalculateWorkingTotals();
    this.recomputeAmendmentDiff();

    const draft: BudgetAmendmentDraft = {
      id: this.budget.draftAmendment?.id || `draft_amend_${Date.now()}`,
      updatedAt: new Date().toISOString(),
      draftCategories: this.amendmentWorkingCategories,
      itemsDiff: this.amendmentItemsDiff,
      totalRevenueDelta: this.amendmentRevenueDelta,
      totalExpenseDelta: this.amendmentExpenseDelta,
      netBudgetDelta: this.amendmentNetDelta
    };

    try {
      const updated = await this.financesService.saveAmendmentDraft(this.budget.year, draft, this.budget);
      this.budget = updated;
      this.budget.draftAmendment = updated.draftAmendment || draft;
      this.syncAmendmentExecutionFromBudget(updated);
      this.amendmentSavedSnapshot = this.buildAmendmentSnapshot();
      if (!silent) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.BUDGET.DRAFT_SAVED_CAN_RESUME'),
          duration: 2500,
          color: 'success'
        });
        await toast.present();
      }
      return true;
    } catch (err: any) {
      console.error('Failed to save amendment draft:', err);
      if (!silent) {
        const toast = await this.toastCtrl.create({
          message: err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
          duration: 3500,
          color: 'danger'
        });
        await toast.present();
      }
      return false;
    } finally {
      this.isSavingAmendmentDraft = false;
    }
  }

  async exitAmendmentMode(): Promise<void> {
    if (this.isDesktopWorkspaceOpen) {
      const canCloseDrawer = await confirmFinancesDrawerContinue(
        this.alertCtrl,
        this.translate,
        this.activeBudgetDrawerEditor
      );
      if (!canCloseDrawer) return;
      this.closeDesktopDrawerState();
    }

    if (!this.hasUnsavedAmendmentChanges) {
      this.clearLocalAmendmentSession();
      return;
    }

    const choice = await new Promise<'STAY' | 'DISCARD' | 'SAVE'>(async (resolve) => {
      let resolved = false;
      const done = (val: 'STAY' | 'DISCARD' | 'SAVE') => {
        if (!resolved) {
          resolved = true;
          resolve(val);
        }
      };

      const alert = await this.alertCtrl.create({
        header: this.translate.instant('FINANCES.DOCUMENTS.UNSAVED_CHANGES_TITLE'),
        message: this.translate.instant('FINANCES.BUDGET.UNSAVED_AMENDMENT_CHANGES_MSG'),
        buttons: [
          {
            text: this.translate.instant('FINANCES.DOCUMENTS.UNSAVED_STAY_BTN'),
            role: 'cancel',
            handler: () => done('STAY')
          },
          {
            text: this.translate.instant('FINANCES.DOCUMENTS.UNSAVED_DISCARD_BTN'),
            role: 'destructive',
            handler: () => done('DISCARD')
          },
          {
            text: this.translate.instant('FINANCES.DOCUMENTS.UNSAVED_SAVE_BTN'),
            handler: () => done('SAVE')
          }
        ]
      });
      await alert.present();
    });

    if (choice === 'STAY') return;

    if (choice === 'SAVE') {
      const saved = await this.saveDraftAmendment(false);
      if (!saved) return;
    }

    this.clearLocalAmendmentSession();
  }

  async discardAmendmentDraft(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.BUDGET.CONFIRM_DISCARD_AMENDMENT_TITLE'),
      message: this.translate.instant('FINANCES.BUDGET.CONFIRM_DISCARD_AMENDMENT_MSG'),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('FINANCES.BUDGET.DISCARD_AMENDMENT_DRAFT_BTN'),
          role: 'destructive',
          handler: async () => {
            if (!this.budget) return;
            try {
              const updated = await this.financesService.discardAmendmentDraft(this.budget.year, this.budget);
              this.budget = updated;
              this.budget.draftAmendment = null;
              this.clearLocalAmendmentSession();
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.BUDGET.DISCARD_AMENDMENT_SUCCESS'),
                duration: 2500,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              console.error('Failed to discard amendment draft:', err);
              const toast = await this.toastCtrl.create({
                message: err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
                duration: 3500,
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

  async openAdoptAmendmentModal(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    if (this.amendmentItemsDiff.length === 0) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.NO_CHANGES_TO_ADOPT'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const modal = await this.modalCtrl.create({
      component: AmendmentModalComponent,
      componentProps: {
        budget: this.budget,
        year: this.budget.year,
        itemsDiff: this.amendmentItemsDiff,
        draftCategories: this.amendmentWorkingCategories
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.saved && data?.budget) {
      this.budget = data.budget;
      this.clearLocalAmendmentSession();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.AMENDMENT_ADOPTED_SUCCESS'),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
    }
  }

  async openExportAmendmentDraftModal(): Promise<void> {
    if (!this.budget || !this.stateService.canExport) return;
    const modal = await this.modalCtrl.create({
      component: BudgetExportModalComponent,
      componentProps: {
        budget: this.budget,
        year: this.budget.year || this.stateService.activeYear,
        amendmentDraft: {
          itemsDiff: this.amendmentItemsDiff,
          draftCategories: this.amendmentWorkingCategories,
          description: this.budget.draftAmendment?.description
        }
      }
    });
    await modal.present();
  }

  onDesktopHistoryBudgetUpdated(updated: AnnualBudget): void {
    if (!updated) return;
    this.budget = updated;
    this.budget.recalculateTotals();
    this.recomputeCurrentBalances();
  }

  onDesktopHistoryViewSnapshot(ev: { snapshot: BudgetVersionSnapshot; budget?: AnnualBudget }): void {
    if (ev?.budget) {
      this.onDesktopHistoryBudgetUpdated(ev.budget);
    }
    if (ev?.snapshot) {
      assignBudgetHierarchicalNumbers(ev.snapshot.categories);
      this.activeSnapshotView = ev.snapshot;
      if (ev.snapshot.type === 'INITIAL_ADOPTION' && !this.previousYearBudget) {
        void this.loadPreviousYearBudget(this.budget?.year || this.stateService.activeYear);
      }
      this.rebuildPrevYearDiff();
    }
  }

  async openVersionHistoryModal(): Promise<void> {
    if (!this.budget) return;
    if (this.isDesktopViewport) {
      if (this.desktopDrawerMode === 'VERSION_HISTORY') return;
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.highlightedLineCode = null;
      this.highlightedLineType = null;
      this.desktopDrawerMode = 'VERSION_HISTORY';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetHistoryModalComponent,
      componentProps: {
        budget: this.budget,
        activeSnapshotId: this.activeSnapshotView?.id,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.budget) {
      this.budget = data.budget;
      this.budget.recalculateTotals();
      this.recomputeCurrentBalances();
    }
    if (data?.action === 'VIEW_SNAPSHOT' && data.snapshot) {
      assignBudgetHierarchicalNumbers(data.snapshot.categories);
      this.activeSnapshotView = data.snapshot;
      if (data.snapshot.type === 'INITIAL_ADOPTION' && !this.previousYearBudget) {
        void this.loadPreviousYearBudget(this.budget?.year || this.stateService.activeYear);
      }
      this.rebuildPrevYearDiff();
    }
  }

  exitSnapshotView(): void {
    this.activeSnapshotView = null;
    this.rebuildPrevYearDiff();
  }

  // ==========================================
  // ACTIONS: EXPORT & AMENDMENT
  // ==========================================

  async openExportModal(): Promise<void> {
    if (!this.budget || !this.stateService.canExport) return;
    const modal = await this.modalCtrl.create({
      component: BudgetExportModalComponent,
      componentProps: {
        budget: this.budget,
        year: this.stateService.activeYear,
        currentBalances: this.currentBalances
      }
    });
    await modal.present();
    const { data } = await modal.onDidDismiss();
    if (data?.exported) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MODALS.BUDGET_EXPORT.EXPORT_SUCCESS'),
        duration: 3000,
        color: 'success'
      });
      await toast.present();
    }
  }

  async openAmendmentModal(): Promise<void> {
    if (!this.canEdit || this.isArchived || !this.budget) return;
    const modal = await this.modalCtrl.create({
      component: AmendmentModalComponent,
      componentProps: {
        budget: this.budget,
        year: this.stateService.activeYear
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.saved && data?.budget) {
      this.budget = data.budget;
    }
  }

  // ==========================================
  // VIEW LINKED ITEMS FOR LINE / GROUP / OOB
  // ==========================================

  private collectGroupCodeTargets(group: DynamicBudgetGroup, defaultType: BudgetLineType): BudgetLinkedCodeTarget[] {
    const targets: BudgetLinkedCodeTarget[] = [];
    if (group.code) {
      targets.push({ code: group.code, lineType: defaultType });
    }
    const walk = (nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined) => {
      for (const node of nodes || []) {
        if (isBudgetLine(node)) {
          if (node.code) {
            targets.push({ code: node.code, lineType: node.type || defaultType });
          }
        } else if (isBudgetGroup(node)) {
          if (node.code) targets.push({ code: node.code, lineType: defaultType });
          walk(node.items);
        }
      }
    };
    walk(group.items);
    return targets;
  }

  private async presentLinkedItemsModal(props: Record<string, any>): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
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
    if (data?.needsReload && this.lastSyncedBudgetEpoch !== this.financesService.getDomainEpoch('BUDGET')) {
      await this.loadBudget(this.stateService.activeYear, { silent: true, forceRefresh: true });
    }
  }

  async openLineDetailsModal(line: BudgetLineItem, defaultType: BudgetLineType): Promise<void> {
    if (!line?.code) return;
    const canEditNotes = this.canEdit && !this.isArchived && !this.activeSnapshotView;
    const canEditCode = canEditNotes && !this.isAmending;
    const effectiveLineType = line.type || defaultType;
    let currentLine = line;
    const componentProps = {
      line,
      lineType: effectiveLineType,
      budget: this.budget,
      year: this.stateService.activeYear,
      canEditNotes,
      canEditCode,
      validateCodeFn: (candidateCode: string) => {
        const conflict = findCrossModuleCodeConflict({
          code: candidateCode,
          budget: this.budget,
          categories: this.displayCategories,
          sections: this.cachedSections,
          meetings: this.cachedMeetings,
          isEn: this.app.currentLanguage === 'en',
          excludeBudgetLineCode: currentLine.code,
          excludeBudgetLineType: effectiveLineType
        });
        return conflict ? formatCodeConflictMessage(this.translate, conflict) : null;
      },
      onSaveCodeRename: async (newCode: string) => {
        if (!this.budget) return;
        const oldCode = currentLine.code;
        if (!oldCode || !newCode || oldCode === newCode) return;
        currentLine.code = newCode;
        if (this.budget.diemsBudgetLineCode === oldCode && effectiveLineType === 'EXPENSE') {
          this.budget.diemsBudgetLineCode = newCode;
        }
        if (this.budget.depositsInterestBudgetLineCode === oldCode && effectiveLineType === 'REVENUE') {
          this.budget.depositsInterestBudgetLineCode = newCode;
        }
        this.budget.recalculateTotals();
        await this.saveBudgetChanges([{ oldCode, newCode, codeType: 'BUDGET_CODE', lineType: effectiveLineType }]);
        const refreshedLine = this.budget?.findLineByCode(newCode, effectiveLineType);
        if (refreshedLine) {
          currentLine = refreshedLine;
        }
        return { budget: this.budget, line: currentLine };
      },
      onSaveMetadata: async (payload: { description: { pl: string; en: string }; notes: string }) => {
        const liveTarget = (!this.isAmending && this.budget?.findLineByCode(currentLine.code, effectiveLineType)) || currentLine;
        liveTarget.description = payload.description;
        liveTarget.notes = payload.notes;
        currentLine.description = payload.description;
        currentLine.notes = payload.notes;
        if (this.isAmending) {
          this.refreshWorkingAmendmentState();
        } else {
          await this.saveBudgetChanges();
        }
      }
    };

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopLineDetailsProps = {
        ...componentProps,
        defaultType
      };
      this.desktopDrawerMode = 'LINE_DETAILS';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetLineDetailsModalComponent,
      componentProps,
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.openLinkedItems) {
      await this.openLineLinkedItemsModal(currentLine, defaultType);
    }
  }

  private upsertRemovedPrevYearOverride(
    code: string,
    type: BudgetLineType,
    payload: { description: { pl: string; en: string }; notes: string }
  ): void {
    if (!this.budget || !code) return;
    if (!Array.isArray(this.budget.draftRemovedPrevYearLines)) {
      this.budget.draftRemovedPrevYearLines = [];
    }
    const targetKey = normalizePrevYearLineKey(code, type);
    const entry: RemovedPrevYearLineOverride = {
      code: code.trim(),
      type,
      description: {
        pl: (payload.description?.pl || '').trim(),
        en: (payload.description?.en || '').trim()
      },
      notes: (payload.notes || '').trim(),
      updatedAt: new Date().toISOString(),
      updatedBy: this.app.currentUser?.userId || ''
    };
    const idx = this.budget.draftRemovedPrevYearLines.findIndex(
      (ov) => normalizePrevYearLineKey(ov.code, ov.type) === targetKey
    );
    if (idx >= 0) {
      this.budget.draftRemovedPrevYearLines[idx] = entry;
    } else {
      this.budget.draftRemovedPrevYearLines.push(entry);
    }
  }

  async openRemovedPrevYearLineDetails(
    entry: DraftRemovedPrevYearLine,
    initialEditMetadata: boolean = false,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!entry?.displayLine?.code) return;
    const canEditNotes = this.canEdit && !this.isArchived && !this.activeSnapshotView && this.isFirstDraft;
    const categoryName =
      this.app.currentLanguage === 'en' ? entry.categoryPathEn : entry.categoryPathPl;
    const currentLine: BudgetLineItem = {
      ...entry.displayLine,
      description: {
        pl: entry.displayLine.description?.pl || '',
        en: entry.displayLine.description?.en || ''
      }
    };
    const prevYearComparison = {
      prevYear: this.previousYearNumber,
      prevPlanned: entry.prevPlanned,
      prevActual: entry.prevActual,
      diff: entry.diff
    };
    const componentProps = {
      line: currentLine,
      lineType: entry.type,
      budget: this.budget,
      categoryName,
      year: this.stateService.activeYear,
      canEditNotes,
      canEditCode: false,
      isRemovedPrevYear: true,
      prevYearComparison,
      initialEditMetadata,
      onSaveMetadata: async (payload: { description: { pl: string; en: string }; notes: string }) => {
        this.upsertRemovedPrevYearOverride(entry.prevLine.code, entry.type, payload);
        this.rebuildPrevYearDiff();
        await this.saveBudgetChanges();
      }
    };

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(
          this.alertCtrl,
          this.translate,
          this.activeBudgetDrawerEditor
        );
        if (!canSwitch) return;
      }
      this.desktopLineDetailsProps = {
        ...componentProps,
        defaultType: entry.type
      };
      this.desktopDrawerMode = 'LINE_DETAILS';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetLineDetailsModalComponent,
      componentProps,
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.openLinkedItems) {
      await this.openLineLinkedItemsModal(currentLine, entry.type);
    }
  }

  async restoreRemovedPrevYearLine(entry: DraftRemovedPrevYearLine, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.budget || !this.canModifyStructure || !this.isFirstDraft) return;
    const restored = restoreRemovedPrevYearLineIntoBudget(this.budget, entry);
    if (!restored) return;
    this.closeDrawerIfTargetingSubtree({
      groups: new Set(),
      codes: new Set(entry.prevLine.code ? [entry.prevLine.code] : [])
    });
    this.rebuildPrevYearDiff();
    await this.saveBudgetChanges();
  }

  async restoreRemovedPrevYearGroup(vGrp: DraftRemovedPrevYearGroup, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.budget || !this.canModifyStructure || !this.isFirstDraft) return;
    const restoredCount = restoreRemovedPrevYearGroupIntoBudget(this.budget, vGrp);
    if (restoredCount === 0) return;
    const codes = new Set<string>();
    const collectCodes = (g: DraftRemovedPrevYearGroup) => {
      for (const ln of g.removedLines) {
        if (ln.prevLine.code) codes.add(ln.prevLine.code);
      }
      for (const sub of g.removedSubgroups) collectCodes(sub);
    };
    collectCodes(vGrp);
    this.closeDrawerIfTargetingSubtree({ groups: new Set(), codes });
    this.rebuildPrevYearDiff();
    await this.saveBudgetChanges();
  }

  async restoreRemovedPrevYearCategory(vCat: DraftRemovedPrevYearCategory, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.budget || !this.canModifyStructure || !this.isFirstDraft) return;
    const restoredCount = restoreRemovedPrevYearCategoryIntoBudget(this.budget, vCat);
    if (restoredCount === 0) return;
    const codes = new Set<string>();
    const collectSecCodes = (sec?: DraftRemovedPrevYearSection) => {
      if (!sec) return;
      for (const ln of sec.directRemovedLines) {
        if (ln.prevLine.code) codes.add(ln.prevLine.code);
      }
      const visitGrp = (g: DraftRemovedPrevYearGroup) => {
        for (const ln of g.removedLines) {
          if (ln.prevLine.code) codes.add(ln.prevLine.code);
        }
        for (const sub of g.removedSubgroups) visitGrp(sub);
      };
      for (const g of sec.removedGroups) visitGrp(g);
    };
    collectSecCodes(vCat.revenues);
    collectSecCodes(vCat.expenses);
    this.closeDrawerIfTargetingSubtree({ groups: new Set(), codes });
    this.rebuildPrevYearDiff();
    await this.saveBudgetChanges();
  }

  async openGroupDetailsModal(
    group: DynamicBudgetGroup,
    secType: BudgetLineType,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    const canEditNotes = this.canEdit && !this.isArchived && !this.activeSnapshotView;
    const grpMetrics = this.getGroupMetrics(group, secType);
    const componentProps = {
      group,
      groupMetrics: grpMetrics,
      lineType: secType,
      budget: this.budget,
      year: this.stateService.activeYear,
      canEditNotes,
      onSaveMetadata: async (payload: { description: { pl: string; en: string }; notes: string }) => {
        group.description = payload.description;
        group.notes = payload.notes;
        if (this.isAmending) {
          this.refreshWorkingAmendmentState();
        } else {
          await this.saveBudgetChanges();
        }
      }
    };

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeBudgetDrawerEditor);
        if (!canSwitch) return;
      }
      this.desktopLineDetailsProps = {
        ...componentProps,
        defaultType: secType
      };
      this.desktopDrawerMode = 'LINE_DETAILS';
      return;
    }

    const modal = await this.modalCtrl.create({
      component: BudgetLineDetailsModalComponent,
      componentProps,
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.openLinkedItems) {
      await this.openGroupLinkedItemsModal(group, secType);
    }
  }

  async copyBudgetCode(code: string | undefined, event?: Event): Promise<void> {
    await copyCodeWithToast(code, this.toastCtrl, this.translate, event);
  }

  async openLineLinkedItemsModal(line: BudgetLineItem, defaultType: BudgetLineType): Promise<void> {
    if (!line?.code) return;
    const isEn = this.app.currentLanguage === 'en';
    const title = (isEn ? line.name?.en : line.name?.pl) || line.name?.pl || line.name?.en || line.code;
    const lineType = line.type || defaultType;
    const plannedAmount = Number(line.plannedAmount ?? ((line.budgetedAmount || 0) + (line.amendmentsDelta || 0)));
    await this.presentLinkedItemsModal({
      title,
      code: line.code,
      number: line.number,
      lineType,
      targets: [{ code: line.code, lineType }],
      plannedAmount
    });
  }

  async openGroupLinkedItemsModal(
    group: DynamicBudgetGroup,
    secType: BudgetLineType,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    const isEn = this.app.currentLanguage === 'en';
    const title = (isEn ? group.name?.en : group.name?.pl) || group.name?.pl || group.name?.en || group.code || '';
    const targets = this.collectGroupCodeTargets(group, secType);
    const grpMetrics = this.getGroupMetrics(group, secType);
    await this.presentLinkedItemsModal({
      title,
      code: group.code,
      number: group.number,
      isGroup: true,
      lineType: secType,
      targets,
      plannedAmount: grpMetrics.currentPlanned
    });
  }

  async openOobLinkedItemsModal(item: OutOfBudgetCode): Promise<void> {
    if (!item?.code) return;
    await this.presentLinkedItemsModal({
      title: item.name || item.code,
      code: item.code,
      targets: [{ code: item.code }]
    });
  }

  // ==========================================
  // UNBUDGETED CASH FLOWS
  // ==========================================

  showUnbudgetedDetails: boolean = false;

  get unbudgetedCashFlows(): {
    tx: BankTransactionRecord;
    unallocatedAmount: number;
    unallocatedAmountPln: number;
    type: 'REVENUE' | 'EXPENSE';
  }[] {
    if (!this.cachedTxs || !this.cachedTxs.length) return [];
    const eurRate = this.cachedCurrentNbpRate?.rate || this.budget?.openingBalances?.eurExchangeRate || 1;
    return computeUnbudgetedCashFlows(this.cachedTxs, eurRate).items;
  }

  get unbudgetedRevenues() {
    return this.unbudgetedCashFlows.filter((f) => f.type === 'REVENUE');
  }

  get unbudgetedExpenses() {
    return this.unbudgetedCashFlows.filter((f) => f.type === 'EXPENSE');
  }

  get unbudgetedRevenueTotalPln(): number {
    return Math.round(this.unbudgetedRevenues.reduce((acc, f) => acc + f.unallocatedAmountPln, 0) * 100) / 100;
  }

  get unbudgetedExpenseTotalPln(): number {
    return Math.round(this.unbudgetedExpenses.reduce((acc, f) => acc + f.unallocatedAmountPln, 0) * 100) / 100;
  }

  get unbudgetedNetResultPln(): number {
    return Math.round((this.unbudgetedRevenueTotalPln - this.unbudgetedExpenseTotalPln) * 100) / 100;
  }

  toggleUnbudgetedDetails(): void {
    this.showUnbudgetedDetails = !this.showUnbudgetedDetails;
  }

  jumpToTransaction(txId: string): void {
    if (!this.budget) return;
    this.navService.jumpTo({
      subtab: 'TRANSACTIONS',
      targetId: txId,
      year: this.budget.year
    });
  }

  // ==========================================
  // OPENING BALANCES MANAGEMENT
  // ==========================================

  async fetchNbpEurRateForYear(year: number): Promise<{ rate: number; date: string } | null> {
    return fetchNbpRateBeforeDate('EUR', `${year}-01-01`);
  }

  async startEditingOpeningBalances(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    if (this.isOpeningBalancesLocked) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.OPENING_BALANCES_LOCKED_TOOLTIP'),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return;
    }
    this.showOpeningBalances = true;
    this.isEditingOpeningBalances = true;
    if (this.budget) {
      this.isLoadingNbpRate = true;
      try {
        const nbp = await this.fetchNbpEurRateForYear(this.budget.year);
        if (nbp) {
          this.editingOpeningBalances.eurExchangeRate = nbp.rate;
          this.editingOpeningBalances.eurExchangeDate = nbp.date;
          this.onEurAmountChange();
        }
      } finally {
        this.isLoadingNbpRate = false;
      }
    }
  }

  onEurAmountChange(): void {
    const bEur = parseLocaleNumber(this.editingOpeningBalances.bankEur) || 0;
    const rate = this.editingOpeningBalances.eurExchangeRate || 0;
    if (rate > 0) {
      this.editingOpeningBalances.bankEurInPln = Math.round(bEur * rate * 100) / 100;
    }
  }

  cancelEditingOpeningBalances(): void {
    this.isEditingOpeningBalances = false;
    this.initOpeningBalancesState();
  }

  async saveOpeningBalances(): Promise<void> {
    if (!this.canEdit || !this.budget || this.isArchived) return;
    const bPln = parseLocaleNumber(this.editingOpeningBalances.bankPln) || 0;
    const bEur = parseLocaleNumber(this.editingOpeningBalances.bankEur) || 0;
    const rate = this.editingOpeningBalances.eurExchangeRate || 0;
    const date = this.editingOpeningBalances.eurExchangeDate || '';
    const bEurInPln = rate > 0 ? Math.round(bEur * rate * 100) / 100 : (parseLocaleNumber(this.editingOpeningBalances.bankEurInPln) || 0);
    const dep = parseLocaleNumber(this.editingOpeningBalances.termDepositsPln) || 0;

    this.budget.openingBalances = {
      ...this.budget.openingBalances,
      bankPln: bPln,
      bankPlnStartingBalance: bPln,
      bankEurStartingBalance: bEur,
      bankEurInPln: bEurInPln,
      eurExchangeRate: rate,
      eurExchangeDate: date,
      termDepositsPln: dep,
      termDepositsStartingBalance: dep,
      totalOpeningBalance: bPln + bEurInPln + dep,
      isLocked: true,
      lockedAt: new Date().toISOString(),
      lockedBy: this.app.currentUser?.userId || ''
    };
    this.budget.recalculateTotals();
    await this.saveBudgetChanges();
    this.recomputeCurrentBalances();
    this.isEditingOpeningBalances = false;
  }

  private async saveBudgetChanges(
    codeRenames?: Array<{
      oldCode: string;
      newCode: string;
      codeType?: 'BUDGET_CODE' | 'OUT_OF_BUDGET_CODE';
      lineType?: 'REVENUE' | 'EXPENSE';
    }>
  ): Promise<void> {
    if (!this.budget) return;
    const loading = await this.loadingCtrl.create({ message: this.translate.instant('FINANCES.BUDGET.SAVING') });
    await loading.present();
    try {
      this.budget = await this.financesService.saveBudget(this.budget, codeRenames);
      this.rebuildPrevYearDiff();
      if (codeRenames && codeRenames.length > 0) {
        await this.loadBudget(this.stateService.activeYear, { silent: true });
      }
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.SAVE_SUCCESS'),
        duration: 2500,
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
      await loading.dismiss();
    }
  }
}
