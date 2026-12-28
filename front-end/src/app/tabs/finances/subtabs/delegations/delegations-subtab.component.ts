import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { DelegationRecord, formatDelegationPurpose } from '@models/subledgers.model';
import type { SubledgerLinkedTxSummary } from '@models/subledgers.model';
import { EntityGrantBadgeSummary, summarizeGrantAllocationsByGrant } from '@models/grant-execution.util';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import {
  AnnualBudget,
  BudgetLineItem,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { matchesAmountRange, normalizeAmountFilterParam } from '@models/amount-filter.util';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AppPermission } from '@models/configurations.model';
import { DelegationEditModalComponent } from '../../modals/delegation-edit-modal/delegation-edit-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';

const DELEGATION_LEFT_PANE_STORAGE_KEY = 'finances_delegations_left_pane_mode';

export type DelegationTxFilter = 'ALL' | 'LINKED' | 'UNLINKED';

@Component({
  selector: 'app-delegations-subtab',
  templateUrl: './delegations-subtab.component.html',
  styleUrls: ['./delegations-subtab.component.scss']
})
export class DelegationsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(DelegationEditModalComponent) drawerEditorRef?: DelegationEditModalComponent;
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);
  private route = inject(ActivatedRoute);

  delegations: DelegationRecord[] = [];
  transactions: BankTransactionRecord[] = [];
  defaultDiemsBudgetLineCode: string = '';
  defaultDiemsLineName?: { pl: string; en: string };

  loading: boolean = true;
  readonly skeletonRows = Array.from({ length: 8 });
  searchQuery: string = '';
  dateFrom: string = '';
  dateTo: string = '';
  amountFrom: string = '';
  amountTo: string = '';
  txFilter: DelegationTxFilter = 'ALL';
  sortOrder: 'desc' | 'asc' = 'desc';
  highlightedDelegationId: string | null = null;

  currentPage: number = 1;
  pageSize: number = 25;
  readonly pageSizeOptions: number[] = [25, 50, 100];

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopActiveDelegation?: DelegationRecord;
  desktopPrefillDelegation?: Partial<DelegationRecord>;
  desktopActiveAttachments: DocumentAttachmentItem[] = [];
  desktopLeftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';

  private activeLoadedYear: number | null = null;
  private pendingOpenTargetId: string | null = null;
  private pendingPrefillDelegation: Partial<DelegationRecord> | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.highlightedDelegationId = snapTarget;
      this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    }

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'DELEGATIONS',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      canSilentReload: () => !this.isDesktopWorkspaceOpen || !this.drawerEditorRef?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.closeDesktopWorkspace();
          this.restoreViewState(year, { resetIfUnset: true });
        }
        this.activeLoadedYear = year;
      },
      load: (year, opts) => this.loadDelegations(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'DELEGATIONS') {
          if (target.prefillDelegation) {
            this.pendingPrefillDelegation = { ...target.prefillDelegation };
            if (!this.loading) {
              this.consumePendingPrefillDelegation();
            }
            return;
          }
          if (target.targetId) {
            this.stateService.cancelPendingScrollRestore('DELEGATIONS');
            this.highlightedDelegationId = target.targetId;
            if (target.openEditor) {
              this.pendingOpenTargetId = target.targetId;
            } else if (this.isDesktopWorkspaceOpen && this.desktopActiveDelegation?.id !== target.targetId) {
              if (!this.drawerEditorRef?.hasUnsavedChanges()) {
                this.pendingOpenTargetId = target.targetId;
              } else {
                this.isDesktopWorkspaceOpen = false;
                this.desktopActiveDelegation = undefined;
                this.desktopPrefillDelegation = undefined;
                this.desktopActiveAttachments = [];
              }
            }
            if (!this.loading && this.delegations.length > 0) {
              this.focusHighlightedDelegation(target.targetId);
            }
          }
        }
      })
    );

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (
          ev.kind === 'SUBLEDGER' &&
          ev.subledgerType === 'delegations' &&
          this.isDesktopWorkspaceOpen &&
          this.desktopActiveDelegation?.id === ev.id
        ) {
          this.closeDesktopWorkspace();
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
    const saved = this.stateService.getSubtabViewState('DELEGATIONS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.page !== undefined) this.currentPage = saved.page;
    else if (reset) this.currentPage = 1;

    if (saved.pageSize !== undefined) this.pageSize = saved.pageSize;

    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    if (saved.sortOrder !== undefined) this.sortOrder = saved.sortOrder;
    else if (reset) this.sortOrder = 'desc';

    const f = saved.filters || {};
    if (f['dateFrom'] !== undefined) this.dateFrom = f['dateFrom'];
    else if (reset) this.dateFrom = '';

    if (f['dateTo'] !== undefined) this.dateTo = f['dateTo'];
    else if (reset) this.dateTo = '';

    if (f['amountFrom'] !== undefined) this.amountFrom = f['amountFrom'];
    else if (reset) this.amountFrom = '';

    if (f['amountTo'] !== undefined) this.amountTo = f['amountTo'];
    else if (reset) this.amountTo = '';

    if (f['txFilter'] !== undefined) this.txFilter = f['txFilter'] as DelegationTxFilter;
    else if (reset) this.txFilter = 'ALL';
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'DELEGATIONS',
      {
        page: this.currentPage,
        pageSize: this.pageSize,
        searchQuery: this.searchQuery,
        sortOrder: this.sortOrder,
        filters: {
          dateFrom: this.dateFrom,
          dateTo: this.dateTo,
          amountFrom: this.amountFrom,
          amountTo: this.amountTo,
          txFilter: this.txFilter
        }
      },
      year
    );
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('DELEGATIONS');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  async loadDelegations(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('DELEGATIONS');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.highlightedDelegationId);
    const refreshDesktopDrawer =
      silent &&
      this.isDesktopWorkspaceOpen &&
      Boolean(this.desktopActiveDelegation?.id) &&
      !this.drawerEditorRef?.hasUnsavedChanges();
    try {
      const [delegations, budget, freshTxs] = await Promise.all([
        this.financesService.getDelegations(year, { skipSign: true }),
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null),
        refreshDesktopDrawer ? this.financesService.getTransactions(year).catch(() => null) : Promise.resolve(null)
      ]);
      if (seq !== this.loadSeq) return;
      this.delegations = (delegations || []).sort((a, b) => {
        const dateA = a.receivedDate || '';
        const dateB = b.receivedDate || '';
        const dateCmp = dateB.localeCompare(dateA);
        if (dateCmp !== 0) return dateCmp;
        return (b.sequenceNumber || '').localeCompare(a.sequenceNumber || '', 'pl', { numeric: true });
      });
      if (freshTxs) {
        this.transactions = freshTxs;
      } else if (!silent || !this.isDesktopWorkspaceOpen) {
        this.transactions = [];
      }
      if (refreshDesktopDrawer && this.desktopActiveDelegation?.id) {
        const refreshed = this.delegations.find((d) => d.id === this.desktopActiveDelegation!.id);
        if (refreshed) {
          this.desktopActiveDelegation = refreshed;
          this.desktopActiveAttachments = refreshed.delegationFormAttachment
            ? [refreshed.delegationFormAttachment]
            : [];
        }
      }
      this.defaultDiemsBudgetLineCode = budget?.diemsBudgetLineCode || '';
      this.defaultDiemsLineName = this.resolveBudgetLineName(budget, this.defaultDiemsBudgetLineCode);

      if (this.pendingPrefillDelegation) {
        this.consumePendingPrefillDelegation();
      } else if (this.highlightedDelegationId) {
        this.focusHighlightedDelegation(this.highlightedDelegationId);
      }
      if (this.currentPage > this.totalPages) {
        this.currentPage = this.totalPages;
      }
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load delegations', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DELEGATIONS.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedDelegationId) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('DELEGATIONS');
          }
        } else {
          this.stateService.notifyContentRendered('DELEGATIONS', year);
        }
      }
    }
  }

  private consumePendingPrefillDelegation(): void {
    const prefill = this.pendingPrefillDelegation;
    if (!prefill) return;
    this.pendingPrefillDelegation = null;
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    if (!this.canEdit || this.isArchived) return;
    void this.openDelegationModal(undefined, { prefillData: prefill });
  }

  private focusHighlightedDelegation(delId: string): void {
    let idx = this.filteredDelegations.findIndex((d) => d.id === delId);
    if (idx === -1 && this.delegations.some((d) => d.id === delId)) {
      this.searchQuery = '';
      this.txFilter = 'ALL';
      this.dateFrom = '';
      this.dateTo = '';
      this.amountFrom = '';
      this.amountTo = '';
      idx = this.filteredDelegations.findIndex((d) => d.id === delId);
    }
    if (idx >= 0) {
      this.currentPage = Math.floor(idx / this.pageSize) + 1;
    }
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDelegationId = null;
    scrollActiveFinancesRowIntoView(`del-${delId}`, 'smooth', 120, () => {
      this.highlightedDelegationId = delId;
      this.scheduleClearHighlight();
    });
    if (this.pendingOpenTargetId === delId) {
      this.pendingOpenTargetId = null;
      const targetDel = this.delegations.find((d) => d.id === delId);
      if (targetDel) {
        void this.openDelegationModal(targetDel, { skipUnsavedCheck: true });
      }
    }
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDelegationId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDelegationId = null;
  }

  get totalCostsPln(): number {
    return (
      Math.round(this.filteredDelegations.reduce((sum, d) => sum + (Number(d.costsAmount) || 0), 0) * 100) /
      100
    );
  }

  get totalDiemsPln(): number {
    return (
      Math.round(this.filteredDelegations.reduce((sum, d) => sum + (Number(d.diemAmount) || 0), 0) * 100) /
      100
    );
  }

  get grandTotalPln(): number {
    return (
      Math.round((this.totalCostsPln + this.totalDiemsPln) * 100) / 100
    );
  }

  get filteredDelegations(): DelegationRecord[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    const from = (this.dateFrom || '').trim().substring(0, 10);
    const to = (this.dateTo || '').trim().substring(0, 10);

    const list = this.delegations.filter((d) => {
      if (this.txFilter === 'LINKED' && !d.payoutTxId && !(d.paymentOrigin === 'ADVANCE' && d.linkedAdvanceId)) return false;
      if (this.txFilter === 'UNLINKED' && (Boolean(d.payoutTxId) || (d.paymentOrigin === 'ADVANCE' && Boolean(d.linkedAdvanceId)))) return false;

      const dDate = (d.receivedDate || '').substring(0, 10);
      if (from && (!dDate || dDate < from)) return false;
      if (to && (!dDate || dDate > to)) return false;
      const totalAmount = (Number(d.costsAmount) || 0) + (Number(d.diemAmount) || 0);
      if (!matchesAmountRange(totalAmount, this.amountFrom, this.amountTo)) return false;

      if (!q) return true;
      const linkedInvoicesBlob = (d.linkedDocumentSummaries || [])
        .map((s) => `${s.invoiceNumber || ''} ${s.issuedBy || ''}`)
        .join(' ');
      const linkedAdvBlob = d.paymentOrigin === 'ADVANCE'
        ? `${d.linkedAdvanceSummary?.advanceNumber || ''} ${d.linkedAdvanceId || ''}`
        : '';
      return (
        matchesSearch(d.sequenceNumber, q) ||
        matchesSearch(d.sourceRequestId, q) ||
        matchesSearch(d.recipientName, q) ||
        matchesSearch(d.recipientRole, q) ||
        matchesSearch(d.expensesBudgetCode, q) ||
        matchesSearch(d.diemsBudgetCode || this.defaultDiemsBudgetLineCode, q) ||
        matchesSearch(d.destination, q) ||
        matchesSearch(d.purpose, q) ||
        matchesSearch(d.iban, q) ||
        matchesSearch(d.notes, q) ||
        matchesSearch(linkedInvoicesBlob, q) ||
        matchesSearch(linkedAdvBlob, q)
      );
    });
    const mult = this.sortOrder === 'asc' ? 1 : -1;
    return list.sort((a, b) => {
      const dateA = a.receivedDate || '';
      const dateB = b.receivedDate || '';
      const dateCmp = dateA.localeCompare(dateB) * mult;
      if (dateCmp !== 0) return dateCmp;
      return (a.sequenceNumber || '').localeCompare(b.sequenceNumber || '', 'pl', { numeric: true }) * mult;
    });
  }

  toggleSortOrder(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.sortOrder = this.sortOrder === 'desc' ? 'asc' : 'desc';
    this.currentPage = 1;
    this.saveViewState();
  }

  onSortChange(order: 'desc' | 'asc'): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.sortOrder = order === 'asc' ? 'asc' : 'desc';
    this.currentPage = 1;
    this.saveViewState();
  }

  get totalItems(): number {
    return this.filteredDelegations.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / this.pageSize));
  }

  get pagedDelegations(): DelegationRecord[] {
    const safePage = Math.min(Math.max(1, this.currentPage), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredDelegations.slice(start, start + this.pageSize);
  }

  onSearchChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearSearch(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.searchQuery = '';
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
  }

  onDateFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearDateFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  onAmountFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearAmountFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  setTxFilter(filter: DelegationTxFilter): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.txFilter = filter;
    this.currentPage = 1;
    this.saveViewState();
  }

  get hasActiveFilters(): boolean {
    return Boolean(
      this.searchQuery.trim() ||
        this.txFilter !== 'ALL' ||
        this.dateFrom ||
        this.dateTo ||
        this.amountFrom.trim() ||
        this.amountTo.trim()
    );
  }

  resetFilters(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.searchQuery = '';
    this.txFilter = 'ALL';
    this.dateFrom = '';
    this.dateTo = '';
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
  }

  onPageChange(page: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.currentPage = page;
    this.saveViewState();
  }

  onPageSizeChange(size: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DELEGATIONS');
    this.pageSize = size;
    this.currentPage = 1;
    this.saveViewState();
  }

  get hasDefaultDiemsBudgetLine(): boolean {
    return Boolean((this.defaultDiemsBudgetLineCode || '').trim());
  }

  get defaultDiemsLineTitle(): string {
    if (!this.defaultDiemsLineName) return '';
    const isEn = this.app.currentLanguage === 'en';
    return (
      (isEn ? this.defaultDiemsLineName.en : this.defaultDiemsLineName.pl) ||
      this.defaultDiemsLineName.pl ||
      this.defaultDiemsLineName.en ||
      ''
    );
  }

  private resolveBudgetLineName(
    budget: AnnualBudget | null | undefined,
    code: string
  ): { pl: string; en: string } | undefined {
    const clean = (code || '').trim().toLowerCase();
    if (!budget || !clean) return undefined;

    const findInNodes = (nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined): BudgetLineItem | undefined => {
      for (const node of nodes || []) {
        if (isBudgetLine(node)) {
          if ((node.code || '').trim().toLowerCase() === clean) return node;
        } else if (isBudgetGroup(node)) {
          const hit = findInNodes(node.items);
          if (hit) return hit;
        }
      }
      return undefined;
    };

    for (const cat of budget.categories || []) {
      const hit = findInNodes(cat.expenses?.items) || findInNodes(cat.revenues?.items);
      if (hit) return hit.name;
    }

    const oob = (budget.outOfBudgetCodes || []).find((c) => (c.code || '').trim().toLowerCase() === clean);
    return oob?.name ? { pl: oob.name, en: oob.name } : undefined;
  }

  getOverriddenDiemCode(del: DelegationRecord): string {
    const code = (del.diemsBudgetCode || del.diemBudgetCode || '').trim();
    if (!code) return '';
    const def = (this.defaultDiemsBudgetLineCode || '').trim();
    if (def && code.toLowerCase() === def.toLowerCase()) {
      return '';
    }
    return code;
  }

  isDiemCodeMissing(del: DelegationRecord): boolean {
    const code = (del.diemsBudgetCode || del.diemBudgetCode || '').trim();
    return !code && !this.hasDefaultDiemsBudgetLine;
  }

  goToBudgetSettings(): void {
    this.navService.jumpTo({ subtab: 'BUDGET', year: this.stateService.activeYear });
  }

  getLinkedTransaction(
    txId?: string,
    summary?: SubledgerLinkedTxSummary
  ): SubledgerLinkedTxSummary | BankTransactionRecord | undefined {
    if (!txId) return undefined;
    if (summary && summary.id === txId) return summary;
    return this.transactions.find((t) => t.id === txId);
  }

  shouldShowLinkedAdvanceAmount(del: DelegationRecord): boolean {
    const advAmt = Number(del.linkedAdvanceAmount) || 0;
    if (advAmt <= 0.005) return false;
    if (del.payoutTxId) return true;
    const delTotal = Number(del.totalSettledAmount || del.requestedTotalAmount) || 0;
    return Math.abs(advAmt - delTotal) > 0.01;
  }

  getLinkedAdvanceAmount(del: DelegationRecord): number {
    return Number(del.linkedAdvanceAmount) || 0;
  }

  shouldShowLinkedTxAmount(
    del: DelegationRecord,
    ltx: SubledgerLinkedTxSummary | BankTransactionRecord
  ): boolean {
    if (del.paymentOrigin === 'ADVANCE' && del.linkedAdvanceId) return true;
    const curr = (ltx.currency || 'PLN').toUpperCase();
    if (curr !== 'PLN') return true;
    const delTotal = Number(del.totalSettledAmount || del.requestedTotalAmount) || 0;
    return Math.abs(Math.abs(Number(ltx.amount) || 0) - delTotal) > 0.01;
  }

  getLinkedTxDisplayAmount(ltx: SubledgerLinkedTxSummary | BankTransactionRecord): number {
    return Math.abs(Number(ltx.amount) || 0);
  }

  async jumpToTransaction(txId: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!txId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canContinue) return;
    }
    this.navService.jumpToTransaction(
      txId,
      this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  getGrantBadges(del: DelegationRecord): EntityGrantBadgeSummary[] {
    if (!this.stateService.canAccessSubtab('GRANTS')) return [];
    return summarizeGrantAllocationsByGrant(del.grantAllocations);
  }

  async jumpToGrant(grantId: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!grantId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canContinue) return;
    }
    this.navService.jumpToGrant(
      grantId,
      this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  async jumpToAdvance(advId: string, advYear?: number, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!advId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canContinue) return;
    }
    this.navService.jumpToAdvance(
      advId,
      advYear || this.stateService.activeYear,
      { openEditor: true }
    );
  }

  jumpToCode(code?: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async exportDelegations(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('DELEGATIONS')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.filteredDelegations;
    const activeFilters: FinancesExportFilterChip[] = [];
    if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    if (this.txFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('FINANCES.DELEGATIONS.COL_LINKED_TX'), value: this.txFilter });
    if (this.dateFrom) activeFilters.push({ label: this.translate.instant('COMMON.FROM'), value: this.dateFrom });
    if (this.dateTo) activeFilters.push({ label: this.translate.instant('FINANCES.DATE_TO'), value: this.dateTo });
    const normalizedAmountFrom = normalizeAmountFilterParam(this.amountFrom);
    const normalizedAmountTo = normalizeAmountFilterParam(this.amountTo);
    if (normalizedAmountFrom) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_FROM'), value: normalizedAmountFrom });
    if (normalizedAmountTo) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_TO'), value: normalizedAmountTo });

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const advPrefix = this.translate.instant('FINANCES.DELEGATIONS.ADVANCE_LINK_PREFIX');
    const txPrefix = this.translate.instant('FINANCES.DELEGATIONS.ORIGIN_TRANSACTIONS');
    const formatDateShort = (raw?: string): string => {
      const iso = (raw || '').substring(0, 10);
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
      return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
    };
    const buildSettlementItems = (d: DelegationRecord): { label: string; sub?: string }[] => {
      const items: { label: string; sub?: string }[] = [];
      if (d.paymentOrigin === 'ADVANCE' && d.linkedAdvanceId) {
        const advNum = d.linkedAdvanceSummary?.advanceNumber || d.linkedAdvanceId.slice(0, 8);
        const showSub = this.shouldShowLinkedAdvanceAmount(d);
        items.push({
          label: `${advPrefix} ${advNum}`,
          sub: showSub ? formatExportAmount(this.getLinkedAdvanceAmount(d), 'PLN', numberLocale, numberFormatMode) : undefined
        });
      }
      if (d.payoutTxId) {
        const ltx = this.getLinkedTransaction(d.payoutTxId, d.payoutTxSummary);
        const dateLabel = ltx?.bookingDate ? formatDateShort(ltx.bookingDate) : '';
        const txLabel = dateLabel ? `${txPrefix} ${dateLabel}` : txPrefix;
        const showSub = Boolean(ltx && this.shouldShowLinkedTxAmount(d, ltx));
        items.push({
          label: txLabel,
          sub:
            showSub && ltx
              ? formatExportAmount(this.getLinkedTxDisplayAmount(ltx), (ltx.currency || 'PLN').toUpperCase(), numberLocale, numberFormatMode)
              : undefined
        });
      }
      return items;
    };

    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.DELEGATIONS')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `delegations_${year}`,
      rows,
      activeFilters,
      kpis: [
        { label: this.translate.instant('FINANCES.DELEGATIONS.RIBBON_COUNT'), value: String(rows.length) },
        { label: this.translate.instant('FINANCES.DELEGATIONS.RIBBON_COSTS'), value: formatExportAmount(this.totalCostsPln, 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.DELEGATIONS.RIBBON_DIEMS'), value: formatExportAmount(this.totalDiemsPln, 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.DELEGATIONS.RIBBON_TOTAL'), value: formatExportAmount(this.grandTotalPln, 'PLN', numberLocale, numberFormatMode) }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('COMMON.NUMBER'), value: (d: DelegationRecord) => d.sequenceNumber || '' },
        { header: this.translate.instant('FINANCES.DELEGATIONS.COL_CODE'), value: (d: DelegationRecord) => d.expensesBudgetCode || d.budgetCode || '' },
        { header: this.translate.instant('COMMON.DATES'), value: (d: DelegationRecord) => d.endDate ? `${(d.receivedDate || '').substring(0, 10)} - ${d.endDate.substring(0, 10)}` : (d.receivedDate || '').substring(0, 10) },
        { header: this.translate.instant('FINANCES.DELEGATIONS.COL_ATTENDEE'), value: (d: DelegationRecord) => d.recipientName || '' },
        { header: this.translate.instant('FINANCES.DELEGATIONS.FIELD_PURPOSE'), value: (d: DelegationRecord) => formatDelegationPurpose(d) },
        { header: this.translate.instant('FINANCES.DELEGATIONS.COL_COSTS'), value: (d: DelegationRecord) => Number(d.costsAmount) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.DELEGATIONS.COL_DIEMS'), value: (d: DelegationRecord) => Number(d.diemAmount) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.DELEGATIONS.COL_TOTAL'), value: (d: DelegationRecord) => (Number(d.costsAmount) || 0) + (Number(d.diemAmount) || 0), currency: 'PLN', isNumeric: true },
        {
          header: this.translate.instant('FINANCES.DELEGATIONS.COL_LINKED_TX'),
          value: (d: DelegationRecord) =>
            buildSettlementItems(d)
              .map((it) => (it.sub ? `${it.label} (${it.sub})` : it.label))
              .join('; '),
          items: (d: DelegationRecord) => buildSettlementItems(d)
        }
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

  get activeDesktopIndex(): number {
    if (!this.desktopActiveDelegation?.id) return -1;
    return this.pagedDelegations.findIndex((d) => d.id === this.desktopActiveDelegation?.id);
  }

  get hasPrevDesktopDelegation(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopDelegation(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.pagedDelegations.length - 1;
  }

  private getSavedLeftPaneMode(): 'TABLE' | 'PREVIEW' | null {
    try {
      const val = localStorage.getItem(DELEGATION_LEFT_PANE_STORAGE_KEY);
      if (val === 'TABLE' || val === 'PREVIEW') return val;
    } catch {
      // Ignore storage errors
    }
    return null;
  }

  private saveLeftPaneMode(mode: 'TABLE' | 'PREVIEW'): void {
    try {
      localStorage.setItem(DELEGATION_LEFT_PANE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
  }

  onLeftPaneModeChange(mode: 'TABLE' | 'PREVIEW'): void {
    this.desktopLeftPaneMode = mode;
    this.saveLeftPaneMode(mode);
    if (mode === 'TABLE' && this.desktopActiveDelegation?.id) {
      scrollActiveFinancesRowIntoView(`del-${this.desktopActiveDelegation.id}`, 'auto', 50);
    }
  }

  onDesktopAttachmentUpdated(att?: DocumentAttachmentItem): void {
    this.desktopActiveAttachments = att ? [att] : [];
  }

  async onPreviewUploadRequested(file: File): Promise<void> {
    if (this.drawerEditorRef) {
      await this.drawerEditorRef.uploadAttachmentFile(file);
    }
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveDelegation = undefined;
      this.desktopActiveAttachments = [];
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingDelegation(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.pagedDelegations.length) return;
    await this.openDelegationModal(this.pagedDelegations[nextIdx], { scrollToRow: true });
  }

  onDesktopDelegationSaved(saved: DelegationRecord): void {
    const without = this.delegations.filter((x) => x.id !== saved.id);
    this.delegations = [saved, ...without].sort((a, b) => {
      const dateA = a.receivedDate || '';
      const dateB = b.receivedDate || '';
      const dateCmp = dateB.localeCompare(dateA);
      if (dateCmp !== 0) return dateCmp;
      return (b.sequenceNumber || '').localeCompare(a.sequenceNumber || '', 'pl', { numeric: true });
    });
    this.desktopActiveDelegation = saved;
    this.desktopPrefillDelegation = undefined;
    this.desktopActiveAttachments = saved.delegationFormAttachment ? [saved.delegationFormAttachment] : [];
    this.highlightedDelegationId = saved.id;
    this.scheduleClearHighlight();
    void this.loadDelegations(this.stateService.activeYear, { silent: true });
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveDelegation = undefined;
    this.desktopPrefillDelegation = undefined;
    this.desktopActiveAttachments = [];
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canClose) return;
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadDelegations(this.stateService.activeYear, { silent: true });
    }
  }

  async addDelegation(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openDelegationModal();
  }

  async editDelegation(del: DelegationRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    this.clearHighlightNow();
    await this.openDelegationModal(del);
  }

  private ensureTransactionsLoaded(year: number = this.stateService.activeYear): void {
    if (this.transactions.length > 0) return;
    void this.financesService
      .getTransactions(year)
      .then((txs) => {
        if (this.stateService.activeYear === year) {
          this.transactions = txs || [];
        }
      })
      .catch(() => {});
  }

  private async openDelegationModal(
    delegation?: DelegationRecord,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean; prefillData?: Partial<DelegationRecord> }
  ): Promise<void> {
    this.ensureTransactionsLoaded(this.stateService.activeYear);
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (delegation && this.desktopActiveDelegation?.id === delegation.id) return;
        if (!delegation && !this.desktopActiveDelegation && !options?.prefillData) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      } else {
        const savedPref = this.getSavedLeftPaneMode();
        this.desktopLeftPaneMode = savedPref || (delegation?.delegationFormAttachment ? 'PREVIEW' : 'TABLE');
      }
      this.desktopActiveDelegation = delegation;
      this.desktopPrefillDelegation = options?.prefillData;
      this.desktopActiveAttachments = delegation?.delegationFormAttachment ? [delegation.delegationFormAttachment] : [];
      this.highlightedDelegationId = delegation?.id || null;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (delegation?.id && this.desktopLeftPaneMode === 'TABLE' && (!wasOpen || options?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`del-${delegation.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: DelegationEditModalComponent,
      componentProps: {
        delegation,
        prefillData: options?.prefillData,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        transactions: this.transactions,
        existingDelegations: this.delegations,
        defaultDiemsBudgetLineCode: this.defaultDiemsBudgetLineCode
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDelegation) {
      await this.loadDelegations(this.stateService.activeYear, { silent: true });
    }
  }

  async deleteDelegation(del: DelegationRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DELEGATIONS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.DELEGATIONS.CONFIRM_DELETE_MSG', {
        num: del.sequenceNumber || del.recipientName
      }),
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
              await this.financesService.deleteSubledgerItem('delegations', del.id);
              await this.loadDelegations(this.stateService.activeYear, { silent: true });
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.DELEGATIONS.DELETE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 4000,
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
