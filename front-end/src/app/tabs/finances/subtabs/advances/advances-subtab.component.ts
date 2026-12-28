import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { AdvanceRecord } from '@models/subledgers.model';
import type { SubledgerLinkedTxSummary } from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { matchesAmountRange, normalizeAmountFilterParam } from '@models/amount-filter.util';
import { AppPermission } from '@models/configurations.model';
import { AdvanceEditModalComponent } from '../../modals/advance-edit-modal/advance-edit-modal.component';
import { fetchNbpRateBeforeToday, NbpClientRateResult } from '../../utils/nbp-currency.util';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip, formatExportAmount } from '../../utils/finances-table-export.util';
import { loadAdvancePdfContext } from '../../utils/advance-summary-pdf-loader.util';
import { exportAdvanceSummaryToPdf } from '../../utils/advance-summary-pdf.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';

export type AdvanceStatusFilter = 'ALL' | 'UNSETTLED' | 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED' | 'SR_SUBMITTED' | 'SR_PENDING';

@Component({
  selector: 'app-advances-subtab',
  templateUrl: './advances-subtab.component.html',
  styleUrls: ['./advances-subtab.component.scss']
})
export class AdvancesSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(AdvanceEditModalComponent) drawerEditorRef?: AdvanceEditModalComponent;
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

  advances: AdvanceRecord[] = [];
  transactions: BankTransactionRecord[] = [];
  loading: boolean = true;
  exportingPdfId: string | null = null;
  readonly skeletonRows = Array.from({ length: 8 });
  currentNbpRate: NbpClientRateResult | null = null;
  fallbackEurRate: number = 1;
  searchQuery: string = '';
  amountFrom: string = '';
  amountTo: string = '';
  statusFilter: AdvanceStatusFilter = 'ALL';
  sortOrder: 'desc' | 'asc' = 'desc';
  highlightedAdvanceId: string | null = null;

  currentPage: number = 1;
  pageSize: number = 25;
  readonly pageSizeOptions: number[] = [25, 50, 100];

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopActiveAdvance?: AdvanceRecord;
  desktopPrefillAdvance?: Partial<AdvanceRecord>;

  private activeLoadedYear: number | null = null;
  private pendingOpenTargetId: string | null = null;
  private pendingPrefillAdvance: Partial<AdvanceRecord> | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.highlightedAdvanceId = snapTarget;
      if (this.route.snapshot.queryParams['open'] === '1') {
        this.pendingOpenTargetId = snapTarget;
      }
      this.stateService.cancelPendingScrollRestore('ADVANCES');
    }

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'ADVANCES',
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
      load: (year, opts) => this.loadAdvances(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'ADVANCES') {
          if (target.prefillAdvance) {
            this.pendingPrefillAdvance = { ...target.prefillAdvance };
            if (!this.loading) {
              this.consumePendingPrefillAdvance();
            }
            return;
          }
          if (target.filters) {
            const f = target.filters;
            this.searchQuery = '';
            this.amountFrom = f['amountFrom'] || '';
            this.amountTo = f['amountTo'] || '';
            this.statusFilter = (f['statusFilter'] || 'ALL') as AdvanceStatusFilter;
            this.currentPage = 1;
            this.stateService.cancelPendingScrollRestore('ADVANCES');
            this.saveViewState(target.year || this.stateService.activeYear);
          }
          if (target.targetId) {
            this.stateService.cancelPendingScrollRestore('ADVANCES');
            this.highlightedAdvanceId = target.targetId;
            if (target.openEditor) {
              this.pendingOpenTargetId = target.targetId;
            } else if (this.isDesktopWorkspaceOpen && this.desktopActiveAdvance?.id !== target.targetId) {
              if (!this.drawerEditorRef?.hasUnsavedChanges()) {
                this.pendingOpenTargetId = target.targetId;
              } else {
                this.isDesktopWorkspaceOpen = false;
                this.desktopActiveAdvance = undefined;
              }
            }
            if (!this.loading && this.advances.length > 0) {
              this.focusHighlightedAdvance(target.targetId);
            }
          }
        }
      })
    );

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (
          ev.kind === 'SUBLEDGER' &&
          ev.subledgerType === 'advances' &&
          this.isDesktopWorkspaceOpen &&
          this.desktopActiveAdvance?.id === ev.id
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
    const saved = this.stateService.getSubtabViewState('ADVANCES', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.page !== undefined) this.currentPage = saved.page;
    else if (reset) this.currentPage = 1;

    if (saved.pageSize !== undefined) this.pageSize = saved.pageSize;

    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    if (saved.sortOrder !== undefined) this.sortOrder = saved.sortOrder;
    else if (reset) this.sortOrder = 'desc';

    const f = saved.filters || {};
    if (f['amountFrom'] !== undefined) this.amountFrom = f['amountFrom'];
    else if (reset) this.amountFrom = '';

    if (f['amountTo'] !== undefined) this.amountTo = f['amountTo'];
    else if (reset) this.amountTo = '';

    if (f['statusFilter'] !== undefined) this.statusFilter = f['statusFilter'] as AdvanceStatusFilter;
    else if (reset) this.statusFilter = 'ALL';
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'ADVANCES',
      {
        page: this.currentPage,
        pageSize: this.pageSize,
        searchQuery: this.searchQuery,
        sortOrder: this.sortOrder,
        filters: {
          amountFrom: this.amountFrom,
          amountTo: this.amountTo,
          statusFilter: this.statusFilter
        }
      },
      year
    );
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('ADVANCES');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  async loadAdvances(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('ADVANCES');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.highlightedAdvanceId);
    const refreshDesktopDrawer =
      silent &&
      this.isDesktopWorkspaceOpen &&
      Boolean(this.desktopActiveAdvance?.id) &&
      !this.drawerEditorRef?.hasUnsavedChanges();
    try {
      const [advances, nbpRate, budget, freshTxs] = await Promise.all([
        this.financesService.getAdvances(year),
        fetchNbpRateBeforeToday('EUR').catch(() => null),
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null),
        refreshDesktopDrawer ? this.financesService.getTransactions(year).catch(() => null) : Promise.resolve(null)
      ]);
      if (seq !== this.loadSeq) return;
      this.currentNbpRate = nbpRate;
      this.fallbackEurRate = Number(budget?.openingBalances?.eurExchangeRate) || 1;
      this.advances = (advances || []).sort((a, b) => {
        const dateCmp = (b.payoutDate || '').localeCompare(a.payoutDate || '');
        if (dateCmp !== 0) return dateCmp;
        return (b.advanceNumber || '').localeCompare(a.advanceNumber || '', 'pl', { numeric: true });
      });
      if (freshTxs) {
        this.transactions = freshTxs;
      } else if (!silent || !this.isDesktopWorkspaceOpen) {
        this.transactions = [];
      }
      if (refreshDesktopDrawer && this.desktopActiveAdvance?.id) {
        const refreshed = this.advances.find((a) => a.id === this.desktopActiveAdvance!.id);
        if (refreshed) {
          this.desktopActiveAdvance = refreshed;
        }
      }

      if (this.pendingPrefillAdvance) {
        this.consumePendingPrefillAdvance();
      } else if (this.highlightedAdvanceId) {
        this.focusHighlightedAdvance(this.highlightedAdvanceId);
      }
      if (this.currentPage > this.totalPages) {
        this.currentPage = this.totalPages;
      }
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load advances', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.ADVANCES.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedAdvanceId) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('ADVANCES');
          }
        } else {
          this.stateService.notifyContentRendered('ADVANCES', year);
        }
      }
    }
  }

  private consumePendingPrefillAdvance(): void {
    const prefill = this.pendingPrefillAdvance;
    if (!prefill) return;
    this.pendingPrefillAdvance = null;
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    if (!this.canEdit || this.isArchived) return;
    void this.openAdvanceModal(undefined, { prefillData: prefill });
  }

  private focusHighlightedAdvance(advId: string): void {
    let idx = this.filteredAdvances.findIndex((a) => a.id === advId);
    if (idx === -1 && this.advances.some((a) => a.id === advId)) {
      this.searchQuery = '';
      this.statusFilter = 'ALL';
      this.amountFrom = '';
      this.amountTo = '';
      idx = this.filteredAdvances.findIndex((a) => a.id === advId);
    }
    if (idx >= 0) {
      this.currentPage = Math.floor(idx / this.pageSize) + 1;
    }
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedAdvanceId = null;
    scrollActiveFinancesRowIntoView(`adv-${advId}`, 'smooth', 120, () => {
      this.highlightedAdvanceId = advId;
      this.scheduleClearHighlight();
    });
    if (this.pendingOpenTargetId === advId) {
      this.pendingOpenTargetId = null;
      const targetAdv = this.advances.find((a) => a.id === advId);
      if (targetAdv) {
        void this.openAdvanceModal(targetAdv, { skipUnsavedCheck: true });
      }
    }
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedAdvanceId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedAdvanceId = null;
  }

  get currentEurRate(): number {
    return Number(this.currentNbpRate?.rate) || this.fallbackEurRate || 1;
  }

  getAdvancePayoutRate(adv: AdvanceRecord): number {
    return Number(adv.payoutExchangeRate) || this.fallbackEurRate || 1;
  }

  getAdvanceSettlementRate(adv: AdvanceRecord): number {
    return Number(adv.settlementExchangeRate) || Number(adv.payoutExchangeRate) || this.currentEurRate;
  }

  getAdvancePayoutPln(adv: AdvanceRecord): number {
    const val = Number(adv.payoutGrossAmount) || 0;
    if ((adv.currency || 'PLN').toUpperCase() !== 'EUR') return val;
    return Math.round(val * this.getAdvancePayoutRate(adv) * 100) / 100;
  }

  getAdvanceUsedPln(adv: AdvanceRecord): number {
    const val = Number(adv.usedGrossAmount) || 0;
    if ((adv.currency || 'PLN').toUpperCase() !== 'EUR') return val;
    return Math.round(val * this.getAdvanceSettlementRate(adv) * 100) / 100;
  }

  getAdvanceRemainingPln(adv: AdvanceRecord): number {
    const val = Number(adv.remainingBalance) || 0;
    if ((adv.currency || 'PLN').toUpperCase() !== 'EUR') return val;
    // Unsettled EUR advances use current NBP rate strictly before today per accounting requirement
    const rate = adv.isSettled ? this.getAdvanceSettlementRate(adv) : this.currentEurRate;
    return Math.round(val * rate * 100) / 100;
  }

  get totalPayoutPln(): number {
    return (
      Math.round(this.filteredAdvances.reduce((s, a) => s + this.getAdvancePayoutPln(a), 0) * 100) /
      100
    );
  }

  get totalUsedGrossPln(): number {
    return (
      Math.round(this.filteredAdvances.reduce((s, a) => s + this.getAdvanceUsedPln(a), 0) * 100) /
      100
    );
  }

  get totalUsedNetPln(): number {
    return (
      Math.round(
        this.filteredAdvances.reduce((s, a) => {
          const val = Number(a.usedNetAmount) || 0;
          if ((a.currency || 'PLN').toUpperCase() !== 'EUR') return s + val;
          return s + Math.round(val * this.getAdvanceSettlementRate(a) * 100) / 100;
        }, 0) * 100
      ) / 100
    );
  }

  get totalUnsettledBalancePln(): number {
    return (
      Math.round(
        this.filteredAdvances
          .filter((a) => !a.isSettled)
          .reduce((s, a) => s + this.getAdvanceRemainingPln(a), 0) * 100
      ) / 100
    );
  }

  get filteredAdvances(): AdvanceRecord[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    const list = this.advances.filter((a) => {
      if (this.statusFilter === 'UNSETTLED') {
        if (a.isSettled) return false;
      } else if (this.statusFilter === 'SR_SUBMITTED') {
        if (a.isSettled || a.settlementRequest?.status !== 'SUBMITTED') return false;
      } else if (this.statusFilter === 'SR_PENDING') {
        if (a.isSettled || !['REQUESTED', 'DRAFT', 'CHANGES_REQUESTED'].includes(a.settlementRequest?.status || '')) return false;
      } else if (this.statusFilter !== 'ALL' && a.status !== this.statusFilter) {
        return false;
      }
      if (!matchesAmountRange(a.payoutGrossAmount, this.amountFrom, this.amountTo)) {
        return false;
      }
      if (!q) return true;
      const docMatch = (a.settledDocumentSummaries || []).some(
        (d) => matchesSearch(d.invoiceNumber, q) || matchesSearch(d.issuedBy, q)
      );
      const delMatch = (a.settledDelegationSummaries || []).some(
        (d) => matchesSearch(d.sequenceNumber, q) || matchesSearch(d.recipientName, q) || matchesSearch(d.purpose, q)
      );
      return (
        docMatch ||
        delMatch ||
        matchesSearch(a.advanceNumber, q) ||
        matchesSearch(a.recipientName, q) ||
        matchesSearch(a.purpose, q) ||
        matchesSearch(a.budgetCode, q) ||
        matchesSearch(a.iban, q) ||
        matchesSearch(a.notes, q) ||
        matchesSearch(a.id, q)
      );
    });
    const mult = this.sortOrder === 'asc' ? 1 : -1;
    return list.sort((a, b) => {
      const dateCmp = (a.payoutDate || '').localeCompare(b.payoutDate || '') * mult;
      if (dateCmp !== 0) return dateCmp;
      return (a.advanceNumber || '').localeCompare(b.advanceNumber || '', 'pl', { numeric: true }) * mult;
    });
  }

  get totalItems(): number {
    return this.filteredAdvances.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / this.pageSize));
  }

  get pagedAdvances(): AdvanceRecord[] {
    const safePage = Math.min(Math.max(1, this.currentPage), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredAdvances.slice(start, start + this.pageSize);
  }

  onSearchChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearSearch(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.searchQuery = '';
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
  }

  onAmountFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearAmountFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  setStatusFilter(filter: AdvanceStatusFilter): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.statusFilter = filter;
    this.currentPage = 1;
    this.saveViewState();
  }

  get hasActiveFilters(): boolean {
    return Boolean(
      this.searchQuery.trim() ||
        this.statusFilter !== 'ALL' ||
        this.amountFrom.trim() ||
        this.amountTo.trim()
    );
  }

  resetFilters(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.searchQuery = '';
    this.amountFrom = '';
    this.amountTo = '';
    this.statusFilter = 'ALL';
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
  }

  toggleSortOrder(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.sortOrder = this.sortOrder === 'desc' ? 'asc' : 'desc';
    this.currentPage = 1;
    this.saveViewState();
  }

  onSortChange(order: 'desc' | 'asc'): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.sortOrder = order === 'asc' ? 'asc' : 'desc';
    this.currentPage = 1;
    this.saveViewState();
  }

  onPageChange(page: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.currentPage = page;
    this.saveViewState();
  }

  onPageSizeChange(size: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('ADVANCES');
    this.pageSize = size;
    this.currentPage = 1;
    this.saveViewState();
  }

  getLinkedTransaction(
    txId?: string,
    summary?: SubledgerLinkedTxSummary
  ): SubledgerLinkedTxSummary | BankTransactionRecord | undefined {
    if (!txId) return undefined;
    if (summary && summary.id === txId) return summary;
    return this.transactions.find((t) => t.id === txId);
  }

  getOperationLabelKey(adv: AdvanceRecord): string {
    if (adv.operationType === 'RETURN') return 'FINANCES.ADVANCES.OP_RETURN';
    if (adv.operationType === 'TOP_UP') return 'FINANCES.ADVANCES.OP_TOP_UP';
    return 'FINANCES.ADVANCES.OP_ZERO';
  }

  async jumpToDocument(docId: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!docId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canContinue) return;
    }
    this.navService.jumpToDocument(
      docId,
      this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  async jumpToDelegation(delegationId: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!delegationId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canContinue) return;
    }
    this.navService.jumpToDelegation(
      delegationId,
      this.stateService.activeYear,
      { openEditor: true }
    );
  }

  async exportAdvancePdf(adv: AdvanceRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.stateService.canExportSubtab('ADVANCES')) return;
    if (!adv?.id || this.exportingPdfId) return;
    const isEn = this.app.currentLanguage === 'en';
    if (!(await this.app.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    this.exportingPdfId = adv.id;
    try {
      const ctx = await loadAdvancePdfContext(this.financesService, adv, this.transactions);
      const ok = exportAdvanceSummaryToPdf({
        advance: adv,
        documents: ctx.documents,
        delegations: ctx.delegations,
        transactions: ctx.transactions,
        documentEurRates: ctx.documentEurRates,
        isEn,
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo(),
        appOrgName: this.app.configurations?.exportOrganisationName,
        exportOrgNip: this.app.configurations?.exportOrganisationNip,
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode()
      });
      if (!ok) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.ADVANCES.EXPORT_SINGLE_PDF_ERROR'),
          duration: 3000,
          color: 'warning'
        });
        await toast.present();
      }
    } catch (err) {
      console.error('Failed to export advance summary PDF', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exportingPdfId = null;
    }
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

  jumpToCode(code?: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async exportAdvances(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('ADVANCES')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.filteredAdvances;
    const activeFilters: FinancesExportFilterChip[] = [];
    if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    const statusFilterLabels: Record<Exclude<AdvanceStatusFilter, 'ALL'>, string> = {
      UNSETTLED: 'FINANCES.ADVANCES.FILTER_UNSETTLED',
      OPEN: 'FINANCES.ADVANCES.STATUS_OPEN',
      PARTIALLY_SETTLED: 'COMMON.PARTIAL',
      SETTLED: 'FINANCES.ADVANCES.STATUS_SETTLED',
      SR_SUBMITTED: 'FINANCES.ADVANCES.SETTLEMENT_REQUEST.FILTER_SUBMITTED',
      SR_PENDING: 'FINANCES.ADVANCES.SETTLEMENT_REQUEST.FILTER_PENDING'
    };
    if (this.statusFilter !== 'ALL') {
      activeFilters.push({
        label: this.translate.instant('COMMON.STATUS'),
        value: this.translate.instant(statusFilterLabels[this.statusFilter])
      });
    }
    const normalizedAmountFrom = normalizeAmountFilterParam(this.amountFrom);
    const normalizedAmountTo = normalizeAmountFilterParam(this.amountTo);
    if (normalizedAmountFrom) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_FROM'), value: normalizedAmountFrom });
    if (normalizedAmountTo) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_TO'), value: normalizedAmountTo });

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const calcAsLabel = this.translate.instant('REQUESTS.FIELDS.CALCULATED_AS');
    const isEur = (a: AdvanceRecord) => (a.currency || 'PLN').toUpperCase() === 'EUR';
    const getStatusLabel = (a: AdvanceRecord): string => {
      if (a.status === 'SETTLED') return this.translate.instant('FINANCES.ADVANCES.STATUS_SETTLED');
      if (a.status === 'PARTIALLY_SETTLED') return this.translate.instant('COMMON.PARTIAL');
      return this.translate.instant('FINANCES.ADVANCES.STATUS_OPEN');
    };

    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.ADVANCES')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `advances_${year}`,
      rows,
      activeFilters,
      kpis: [
        { label: this.translate.instant('FINANCES.ADVANCES.RIBBON_PAYOUT'), value: formatExportAmount(this.totalPayoutPln, 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.ADVANCES.RIBBON_USED'), value: formatExportAmount(this.totalUsedGrossPln, 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.ADVANCES.RIBBON_UNSETTLED'), value: formatExportAmount(this.totalUnsettledBalancePln, 'PLN', numberLocale, numberFormatMode) }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('COMMON.NUMBER'), value: (a: AdvanceRecord) => a.advanceNumber || '' },
        { header: this.translate.instant('FINANCES.ADVANCES.COL_DATE'), value: (a: AdvanceRecord) => (a.payoutDate || a.issuedDate || '').substring(0, 10) },
        { header: this.translate.instant('FINANCES.ADVANCES.COL_RECIPIENT'), value: (a: AdvanceRecord) => a.recipientName || '' },
        { header: this.translate.instant('FINANCES.ADVANCES.COL_PURPOSE'), value: (a: AdvanceRecord) => a.explanationAndBudget || a.purpose || '' },
        {
          header: this.translate.instant('FINANCES.ADVANCES.COL_AMOUNT'),
          value: (a: AdvanceRecord) => Number(a.payoutGrossAmount) || 0,
          currency: (a: AdvanceRecord) => (a.currency || 'PLN').toUpperCase(),
          subValue: (a: AdvanceRecord) => (isEur(a) ? `${calcAsLabel} ${formatExportAmount(this.getAdvancePayoutPln(a), 'PLN', numberLocale, numberFormatMode)}` : ''),
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.ADVANCES.COL_DOCUMENTS'),
          value: (a: AdvanceRecord) => {
            const parts: string[] = [];
            for (const d of a.settledDocumentSummaries || []) {
              parts.push(
                `${d.invoiceNumber || d.id} (${formatExportAmount(
                  Number(d.allocatedAmount) || 0,
                  (d.currency || a.currency || 'PLN').toUpperCase(),
                  numberLocale,
                  numberFormatMode
                )})`
              );
            }
            for (const del of a.settledDelegationSummaries || []) {
              parts.push(
                `${this.translate.instant('FINANCES.TRANSACTIONS.TYPE_DELEGATION')} ${del.sequenceNumber || del.id} (${formatExportAmount(
                  Number(del.allocatedAmount) || 0,
                  'PLN',
                  numberLocale,
                  numberFormatMode
                )})`
              );
            }
            if (parts.length > 0) return parts.join('; ');
            return (a.settledDocumentIds || []).join('; ');
          },
          items: (a: AdvanceRecord) => {
            const out: { label: string; sub?: string }[] = [];
            for (const d of a.settledDocumentSummaries || []) {
              out.push({
                label: d.invoiceNumber || d.id || '',
                sub: formatExportAmount(
                  Number(d.allocatedAmount) || 0,
                  (d.currency || a.currency || 'PLN').toUpperCase(),
                  numberLocale,
                  numberFormatMode
                )
              });
            }
            for (const del of a.settledDelegationSummaries || []) {
              out.push({
                label: `${this.translate.instant('FINANCES.TRANSACTIONS.TYPE_DELEGATION')} ${del.sequenceNumber || del.id}`,
                sub: formatExportAmount(
                  Number(del.allocatedAmount) || 0,
                  'PLN',
                  numberLocale,
                  numberFormatMode
                )
              });
            }
            if (out.length > 0) return out;
            return (a.settledDocumentIds || []).map((id) => ({ label: id }));
          }
        },
        {
          header: this.translate.instant('FINANCES.ADVANCES.COL_SETTLED_AMOUNT'),
          value: (a: AdvanceRecord) => Number(a.usedGrossAmount) || 0,
          currency: (a: AdvanceRecord) => (a.currency || 'PLN').toUpperCase(),
          subValue: (a: AdvanceRecord) => (isEur(a) ? `${calcAsLabel} ${formatExportAmount(this.getAdvanceUsedPln(a), 'PLN', numberLocale, numberFormatMode)}` : ''),
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.ADVANCES.COL_REMAINING'),
          value: (a: AdvanceRecord) => Number(a.remainingBalance) || 0,
          currency: (a: AdvanceRecord) => (a.currency || 'PLN').toUpperCase(),
          subValue: (a: AdvanceRecord) => (isEur(a) ? `${calcAsLabel} ${formatExportAmount(this.getAdvanceRemainingPln(a), 'PLN', numberLocale, numberFormatMode)}` : ''),
          isNumeric: true
        },
        { header: this.translate.instant('FINANCES.ADVANCES.FIELD_SETTLED_DATE'), value: (a: AdvanceRecord) => (a.settledDate || '').substring(0, 10) },
        { header: this.translate.instant('COMMON.CURRENCY'), value: (a: AdvanceRecord) => (a.currency || 'PLN').toUpperCase() },
        { header: this.translate.instant('COMMON.STATUS'), value: (a: AdvanceRecord) => getStatusLabel(a) }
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
    if (!this.desktopActiveAdvance?.id) return -1;
    return this.pagedAdvances.findIndex((a) => a.id === this.desktopActiveAdvance?.id);
  }

  get hasPrevDesktopAdvance(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopAdvance(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.pagedAdvances.length - 1;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveAdvance = undefined;
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingAdvance(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.pagedAdvances.length) return;
    await this.openAdvanceModal(this.pagedAdvances[nextIdx], { scrollToRow: true });
  }

  onDesktopAdvanceSaved(saved: AdvanceRecord): void {
    const without = this.advances.filter((x) => x.id !== saved.id);
    this.advances = [saved, ...without].sort((a, b) => {
      const dateCmp = (b.payoutDate || '').localeCompare(a.payoutDate || '');
      if (dateCmp !== 0) return dateCmp;
      return (b.advanceNumber || '').localeCompare(a.advanceNumber || '', 'pl', { numeric: true });
    });
    this.desktopActiveAdvance = saved;
    this.highlightedAdvanceId = saved.id;
    this.scheduleClearHighlight();
    void this.loadAdvances(this.stateService.activeYear, { silent: true });
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveAdvance = undefined;
    this.desktopPrefillAdvance = undefined;
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canClose) return;
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadAdvances(this.stateService.activeYear, { silent: true });
    }
  }

  async addAdvance(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openAdvanceModal();
  }

  async editAdvance(adv: AdvanceRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    this.clearHighlightNow();
    await this.openAdvanceModal(adv);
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

  private async openAdvanceModal(
    advance?: AdvanceRecord,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean; prefillData?: Partial<AdvanceRecord> }
  ): Promise<void> {
    this.ensureTransactionsLoaded(this.stateService.activeYear);
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (advance && this.desktopActiveAdvance?.id === advance.id) return;
        if (!advance && !this.desktopActiveAdvance && !options?.prefillData) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      this.desktopActiveAdvance = advance;
      this.desktopPrefillAdvance = advance ? undefined : options?.prefillData;
      this.highlightedAdvanceId = advance?.id || null;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (advance?.id && (!wasOpen || options?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`adv-${advance.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: AdvanceEditModalComponent,
      componentProps: {
        advance,
        prefillData: advance ? undefined : options?.prefillData,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        transactions: this.transactions,
        existingAdvances: this.advances
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedAdvance) {
      await this.loadAdvances(this.stateService.activeYear, { silent: true });
    }
  }

  async deleteAdvance(adv: AdvanceRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.ADVANCES.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.ADVANCES.CONFIRM_DELETE_MSG', {
        num: adv.advanceNumber || adv.recipientName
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
              await this.financesService.deleteSubledgerItem('advances', adv.id);
              await this.loadAdvances(this.stateService.activeYear, { silent: true });
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.ADVANCES.DELETE_SUCCESS'),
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
