import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, LoadingController, AlertController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subject, Subscription, debounceTime, distinctUntilChanged } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import {
  BankTransactionRecord,
  TransactionSettlement,
  isCashTransaction,
  validateCashDeskLedgerInvariants
} from '@models/cashflow-transaction.model';
import { normalizeAmountFilterParam } from '@models/amount-filter.util';
import { CsvImportModalComponent } from '../../modals/csv-import-modal/csv-import-modal.component';
import { TransactionOptionsModalComponent } from '../../modals/transaction-options-modal/transaction-options-modal.component';
import { CashEntryModalComponent } from '../../modals/cash-entry-modal/cash-entry-modal.component';
import { CashReportModalComponent } from '../../modals/cash-report-modal/cash-report-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip, formatExportAmount } from '../../utils/finances-table-export.util';
import { exportCashVoucherToPdf, resolveCashVoucherLabel } from '../../utils/cash-desk-documents-export.util';
import { fetchNbpRateBeforeToday } from '../../utils/nbp-currency.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  FINANCES_PAGE_SIZE_OPTIONS,
  FinancesDrawerEditor,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  loadSavedFinancesPageSize,
  saveFinancesPageSize,
  scrollActiveFinancesRowIntoView,
  toggleFlaggableEntity
} from '../../utils/finances-drawer.util';
import { localizeSettlementNotes, localizeSettlementTargetLabel } from '../../utils/settlement-label.util';

const PAGE_SIZE_STORAGE_KEY = 'finances_txs_page_size';
const ALLOWED_PAGE_SIZES = FINANCES_PAGE_SIZE_OPTIONS;

@Component({
  selector: 'app-transactions-subtab',
  templateUrl: './transactions-subtab.component.html',
  styleUrls: ['./transactions-subtab.component.scss']
})
export class TransactionsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild('tableCard', { read: ElementRef }) tableCardRef?: ElementRef<HTMLElement>;
  @ViewChild(TransactionOptionsModalComponent) drawerEditorRef?: TransactionOptionsModalComponent;
  @ViewChild(CashEntryModalComponent) cashDrawerEditorRef?: CashEntryModalComponent;

  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private route = inject(ActivatedRoute);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private translate = inject(TranslateService);

  transactions: BankTransactionRecord[] = [];
  initialLoading: boolean = true;
  isFetchingPage: boolean = false;
  readonly skeletonRows = Array.from({ length: 8 });
  readonly pageSizeOptions = ALLOWED_PAGE_SIZES;

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopDrawerMode: 'OPTIONS' | 'CASH_ENTRY' = 'OPTIONS';
  desktopActiveTx?: BankTransactionRecord;

  currentPage: number = 1;
  pageSize: number = this.loadSavedPageSize();
  totalItems: number = 0;
  totalAllItems: number = 0;
  totalPages: number = 1;

  searchQuery: string = '';
  accountFilter: 'ALL' | 'BANK' | 'CASH' = 'BANK';
  currencyFilter: 'ALL' | 'PLN' | 'EUR' = 'ALL';
  directionFilter: 'ALL' | 'INFLOW' | 'OUTFLOW' = 'ALL';
  settlementFilter: 'ALL' | 'SETTLED' | 'UNSETTLED' | 'DISCREPANCY' = 'ALL';
  flaggedOnly: boolean = false;
  dateFrom: string = '';
  dateTo: string = '';
  amountFrom: string = '';
  amountTo: string = '';
  sortOrder: 'desc' | 'asc' = 'desc';
  highlightedTxId: string | null = null;
  togglingFlagIds = new Set<string>();

  // Cash desk live ledger state
  yearCashTransactions: BankTransactionRecord[] = [];
  cashOpeningBalancePln: number = 0;
  cashEndingBalancePln: number = 0;
  cashBalancesById: Record<string, number> = {};

  private pendingTargetId: string | null = null;
  private pendingOpenTargetId: string | null = null;
  private targetTxJumpSeq = 0;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private amountFilterDebounceTimer?: ReturnType<typeof setTimeout>;
  private activeLoadedYear: number | null = null;
  private requestSeq = 0;
  private readonly searchSubject = new Subject<string>();
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  private loadSavedPageSize(): number {
    return loadSavedFinancesPageSize(PAGE_SIZE_STORAGE_KEY);
  }

  private savePageSize(size: number): void {
    saveFinancesPageSize(PAGE_SIZE_STORAGE_KEY, size);
  }

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapParams = this.route.snapshot.queryParams;
    if (snapParams['code']) {
      this.searchQuery = snapParams['code'];
      this.currentPage = 1;
      this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    }
    if (snapParams['targetId']) {
      this.pendingTargetId = snapParams['targetId'];
      this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    }

    this.subs.push(
      this.searchSubject.pipe(debounceTime(300), distinctUntilChanged()).subscribe(() => {
        this.currentPage = 1;
        this.saveViewState();
        this.loadTransactionsPage(this.stateService.activeYear);
      })
    );

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'TRANSACTIONS') {
          this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
          if (target.filters) {
            const f = target.filters;
            this.searchQuery = '';
            if (f['accountFilter'] === 'BANK' || f['accountFilter'] === 'CASH' || f['accountFilter'] === 'ALL') {
              this.accountFilter = f['accountFilter'];
            }
            this.currencyFilter = (f['currencyFilter'] || 'ALL') as any;
            this.directionFilter = (f['directionFilter'] || 'ALL') as any;
            this.settlementFilter = (f['settlementFilter'] || 'ALL') as any;
            this.flaggedOnly = Boolean(f['flaggedOnly']);
            this.dateFrom = f['dateFrom'] || '';
            this.dateTo = f['dateTo'] || '';
            this.clearAmountDebounce();
            this.amountFrom = f['amountFrom'] || '';
            this.amountTo = f['amountTo'] || '';
            this.currentPage = 1;
          }
          if (target.code) {
            this.searchQuery = target.code;
            this.currentPage = 1;
          }
          let shouldOpenImmediately = false;
          if (target.targetId) {
            this.pendingTargetId = target.targetId;
            if (target.openEditor) {
              this.pendingOpenTargetId = target.targetId;
              shouldOpenImmediately = true;
            } else if (this.isDesktopWorkspaceOpen && this.desktopActiveTx?.id !== target.targetId) {
              if (!this.activeDrawerEditor?.hasUnsavedChanges()) {
                this.pendingOpenTargetId = target.targetId;
                shouldOpenImmediately = true;
              } else {
                this.isDesktopWorkspaceOpen = false;
                this.desktopActiveTx = undefined;
              }
            }
          }
          const targetYear = target.year || this.stateService.activeYear;
          this.saveViewState(targetYear);
          if (shouldOpenImmediately && target.targetId && this.isDesktopViewport) {
            void this.fastOpenTargetTransaction(target.targetId, targetYear);
          }
          if (this.activeLoadedYear !== null) {
            this.loadTransactionsPage(targetYear);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'TRANSACTIONS',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.initialLoading || this.isFetchingPage,
      canSilentReload: () => !this.isDesktopWorkspaceOpen || !this.activeDrawerEditor?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.closeDesktopWorkspace();
          this.clearAmountDebounce();
          this.restoreViewState(year, { resetIfUnset: true });
        }
        this.activeLoadedYear = year;
        this.transactions = [];
        this.initialLoading = true;
      },
      load: (year) => this.loadTransactionsPage(year)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (ev.kind === 'TRANSACTION' && this.isDesktopWorkspaceOpen && this.desktopActiveTx?.id === ev.id) {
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
    this.clearAmountDebounce();
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('TRANSACTIONS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.page !== undefined) this.currentPage = saved.page;
    else if (reset) this.currentPage = 1;

    if (saved.pageSize !== undefined) this.pageSize = saved.pageSize;

    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    if (saved.sortOrder !== undefined) this.sortOrder = saved.sortOrder;
    else if (reset) this.sortOrder = 'desc';

    const f = saved.filters || {};
    if (f['accountFilter'] === 'BANK' || f['accountFilter'] === 'CASH' || f['accountFilter'] === 'ALL') {
      this.accountFilter = f['accountFilter'];
    } else if (reset) {
      this.accountFilter = this.stateService.canAccessBankTransactions ? 'BANK' : 'CASH';
    }

    if (f['currencyFilter'] !== undefined) this.currencyFilter = f['currencyFilter'] as 'ALL' | 'PLN' | 'EUR';
    else if (reset) this.currencyFilter = 'ALL';

    if (f['directionFilter'] !== undefined) {
      this.directionFilter = f['directionFilter'] as 'ALL' | 'INFLOW' | 'OUTFLOW';
    } else if (reset) {
      this.directionFilter = 'ALL';
    }

    if (f['settlementFilter'] !== undefined) {
      this.settlementFilter = f['settlementFilter'] as 'ALL' | 'SETTLED' | 'UNSETTLED' | 'DISCREPANCY';
    } else if (reset) {
      this.settlementFilter = 'ALL';
    }

    if (f['flaggedOnly'] !== undefined) this.flaggedOnly = Boolean(f['flaggedOnly']);
    else if (reset) this.flaggedOnly = false;

    if (f['dateFrom'] !== undefined) this.dateFrom = f['dateFrom'];
    else if (reset) this.dateFrom = '';

    if (f['dateTo'] !== undefined) this.dateTo = f['dateTo'];
    else if (reset) this.dateTo = '';

    if (f['amountFrom'] !== undefined) this.amountFrom = f['amountFrom'];
    else if (reset) this.amountFrom = '';

    if (f['amountTo'] !== undefined) this.amountTo = f['amountTo'];
    else if (reset) this.amountTo = '';
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'TRANSACTIONS',
      {
        page: this.currentPage,
        pageSize: this.pageSize,
        searchQuery: this.searchQuery,
        sortOrder: this.sortOrder,
        filters: {
          accountFilter: this.accountFilter,
          currencyFilter: this.currencyFilter,
          directionFilter: this.directionFilter,
          settlementFilter: this.settlementFilter,
          flaggedOnly: this.flaggedOnly,
          dateFrom: this.dateFrom,
          dateTo: this.dateTo,
          amountFrom: this.amountFrom,
          amountTo: this.amountTo
        }
      },
      year
    );
  }

  get effectiveAccountFilter(): 'ALL' | 'BANK' | 'CASH' {
    const canBank = this.stateService.canAccessBankTransactions;
    const canCash = this.stateService.canAccessCashDesk;
    if (canCash && !canBank) return 'CASH';
    if (canBank && !canCash) return 'BANK';
    return this.accountFilter;
  }

  get showAccountSwitcher(): boolean {
    return this.stateService.canAccessBankTransactions && this.stateService.canAccessCashDesk;
  }

  get isCashView(): boolean {
    return this.effectiveAccountFilter === 'CASH';
  }

  get pettyCashLimitPln(): number {
    const raw = this.app.configurations?.financesConfig?.cashDeskPettyCashLimitPln;
    return raw !== undefined ? Math.max(0, Number(raw) || 0) : 1000;
  }

  get exceedsPettyCashLimit(): boolean {
    const limit = this.pettyCashLimitPln;
    return limit > 0 && this.cashEndingBalancePln > limit + 0.005;
  }

  get canEdit(): boolean {
    const mode = this.effectiveAccountFilter;
    if (mode === 'CASH') return this.stateService.canEditCashDesk;
    if (mode === 'BANK') return this.stateService.canEditBankTransactions;
    return this.stateService.canEditBankTransactions || this.stateService.canEditCashDesk;
  }

  canEditTx(tx: BankTransactionRecord | undefined): boolean {
    if (!tx) return this.canEdit;
    return isCashTransaction(tx) ? this.stateService.canEditCashDesk : this.stateService.canEditBankTransactions;
  }

  get canExportCurrentView(): boolean {
    const mode = this.effectiveAccountFilter;
    if (mode === 'CASH') return this.stateService.canExportCashDesk;
    if (mode === 'BANK') return this.stateService.canExportBankTransactions;
    return this.stateService.canExportBankTransactions || this.stateService.canExportCashDesk;
  }

  isCashTx(tx: BankTransactionRecord): boolean {
    return isCashTransaction(tx);
  }

  getCashVoucherNum(tx: BankTransactionRecord): string {
    return resolveCashVoucherLabel(tx, tx.year || this.stateService.activeYear);
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  getSettlementLabel(s: TransactionSettlement): string {
    return localizeSettlementTargetLabel(s.targetType, s.targetLabel, this.translate);
  }

  getSettlementPillLabel(s: TransactionSettlement): string {
    const full = this.getSettlementLabel(s);
    if (s.targetType === 'BANK_TRANSACTION') {
      const cashOpMatch = full.match(/\b(KP|KW)\s*(\d+\/\d{4})\b/i);
      if (cashOpMatch) return `${cashOpMatch[1].toUpperCase()} ${cashOpMatch[2]}`;
      const ddmmyyyy = full.match(/\b(\d{2}\.\d{2}\.\d{4})\b/);
      if (ddmmyyyy) return ddmmyyyy[1];
      const iso = full.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
      if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}`;
      const beforeBullet = full.split(/\s+•\s+/)[0]?.trim();
      if (beforeBullet) return beforeBullet;
    }
    return full;
  }

  getSettlementTitle(s: TransactionSettlement, tx: BankTransactionRecord): string {
    const note = localizeSettlementNotes(s.targetType, s.notes, this.translate);
    const amt = (Number(s.allocatedAmount) || 0).toFixed(2);
    if (s.targetType === 'BANK_TRANSACTION') {
      const target = this.getSettlementLabel(s);
      return [target, note, `${amt} ${tx.currency || 'PLN'}`].filter(Boolean).join(' • ');
    }
    return `${note ? `${note} • ` : ''}${amt} ${tx.currency || 'PLN'}`;
  }

  private async fastOpenTargetTransaction(txId: string, targetYear: number): Promise<void> {
    if (!txId || !this.isDesktopViewport) return;
    if (this.activeLoadedYear === targetYear) {
      const localTx = this.transactions.find((t) => t.id === txId);
      if (localTx) {
        this.pendingOpenTargetId = null;
        await this.openTransactionOptionsModal(localTx, { skipUnsavedCheck: true });
        return;
      }
    }

    const seq = ++this.targetTxJumpSeq;
    const freshTx = await this.financesService.getTransactionById(txId).catch(() => null);
    if (seq !== this.targetTxJumpSeq || !freshTx) return;

    this.pendingOpenTargetId = null;
    await this.openTransactionOptionsModal(freshTx, { skipUnsavedCheck: true });
  }

  async loadTransactionsPage(
    year: number,
    options?: { forceRefresh?: boolean; retriedTargetWithoutFilters?: boolean }
  ): Promise<void> {
    const seq = ++this.requestSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('TRANSACTIONS');
    const targetId = this.pendingTargetId || undefined;
    this.pendingTargetId = null;

    if (this.transactions.length === 0 && !options?.forceRefresh) {
      this.initialLoading = true;
    } else {
      this.isFetchingPage = true;
    }

    try {
      const activeAccountType = this.effectiveAccountFilter;
      const [res] = await Promise.all([
        this.financesService.getTransactionsPage(
          year,
          {
            page: this.currentPage,
            pageSize: this.pageSize,
            search: this.searchQuery,
            accountType: activeAccountType,
            currency: activeAccountType === 'CASH' ? 'PLN' : this.currencyFilter,
            direction: this.directionFilter,
            settlement: this.settlementFilter,
            flaggedOnly: this.flaggedOnly,
            dateFrom: this.dateFrom,
            dateTo: this.dateTo,
            amountFrom: this.amountFrom,
            amountTo: this.amountTo,
            sortOrder: this.sortOrder,
            targetId
          },
          { forceRefresh: options?.forceRefresh }
        ),
        this.stateService.canAccessCashDesk && (activeAccountType === 'CASH' || activeAccountType === 'ALL')
          ? this.refreshCashDeskLedgerState(year, options?.forceRefresh)
          : Promise.resolve()
      ]);

      if (seq !== this.requestSeq) return;

      // If jumping to a target transaction hidden by active filters, reset filters once and retry
      if (targetId && res.targetPage === undefined && !options?.retriedTargetWithoutFilters) {
        const hasFilters =
          this.currencyFilter !== 'ALL' ||
          this.directionFilter !== 'ALL' ||
          this.settlementFilter !== 'ALL' ||
          this.flaggedOnly ||
          Boolean(this.dateFrom) ||
          Boolean(this.dateTo) ||
          Boolean(this.amountFrom.trim()) ||
          Boolean(this.amountTo.trim()) ||
          Boolean(this.searchQuery.trim());
        if (hasFilters) {
          this.currencyFilter = 'ALL';
          this.directionFilter = 'ALL';
          this.settlementFilter = 'ALL';
          this.flaggedOnly = false;
          this.dateFrom = '';
          this.dateTo = '';
          this.clearAmountDebounce();
          this.amountFrom = '';
          this.amountTo = '';
          this.searchQuery = '';
          this.pendingTargetId = targetId;
          await this.loadTransactionsPage(year, {
            forceRefresh: options?.forceRefresh,
            retriedTargetWithoutFilters: true
          });
          return;
        }
      }

      this.transactions = res.items;
      if (
        this.isDesktopWorkspaceOpen &&
        this.desktopActiveTx?.id &&
        !this.activeDrawerEditor?.hasUnsavedChanges()
      ) {
        const refreshed = this.transactions.find((t) => t.id === this.desktopActiveTx!.id);
        if (refreshed) {
          this.desktopActiveTx = refreshed;
        }
      }
      this.totalItems = res.total;
      this.totalAllItems = res.unfilteredTotal ?? res.total;
      this.totalPages = res.totalPages;
      this.currentPage = res.page;
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);

      if (targetId) {
        this.scrollToHighlightedRow(targetId);
        if (this.pendingOpenTargetId === targetId) {
          this.pendingOpenTargetId = null;
          if (!this.isDesktopWorkspaceOpen || this.desktopActiveTx?.id !== targetId) {
            const targetTx = this.transactions.find((t) => t.id === targetId);
            if (targetTx) {
              void this.openTransactionOptionsModal(targetTx, { skipUnsavedCheck: true });
            }
          }
        }
      }
    } catch (err: any) {
      if (seq === this.requestSeq) {
        console.error('Failed to load transactions', err);
      }
    } finally {
      if (seq === this.requestSeq) {
        this.initialLoading = false;
        this.isFetchingPage = false;
        if (targetId || this.highlightedTxId) {
          this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
        } else {
          this.stateService.notifyContentRendered('TRANSACTIONS', year);
        }
      }
    }
  }

  private scrollToHighlightedRow(txId: string): void {
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedTxId = null;
    scrollActiveFinancesRowIntoView(`tx-${txId}`, 'smooth', 100, () => {
      this.highlightedTxId = txId;
      this.scheduleClearHighlight();
    });
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedTxId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedTxId = null;
  }

  trackByTxId(_index: number, tx: BankTransactionRecord): string {
    return tx.id;
  }

  onSearchChange(value: string): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.searchQuery = value;
    this.searchSubject.next(value);
  }

  private async refreshCashDeskLedgerState(year: number, forceRefresh?: boolean): Promise<void> {
    if (!this.stateService.canAccessCashDesk) return;
    try {
      const [cashTxs, budget] = await Promise.all([
        this.financesService.getTransactions(year, { accountType: 'CASH', forceRefresh }).catch(() => []),
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null)
      ]);
      const onlyCash = (cashTxs || []).filter((t) => isCashTransaction(t));
      const opening = Math.round((Number(budget?.openingBalances?.cashDeskPln) || 0) * 100) / 100;
      const validation = validateCashDeskLedgerInvariants({
        year,
        openingCashBalancePln: opening,
        transactions: onlyCash
      });
      this.yearCashTransactions = onlyCash;
      this.cashOpeningBalancePln = opening;
      this.cashEndingBalancePln = validation.endingBalance;
      this.cashBalancesById = validation.balancesById;
    } catch {
      // keep previous summary on transient error
    }
  }

  onAccountFilterChange(nextMode: 'ALL' | 'BANK' | 'CASH'): void {
    if (!this.showAccountSwitcher || this.accountFilter === nextMode) return;
    this.accountFilter = nextMode;
    if (nextMode === 'CASH') {
      this.currencyFilter = 'ALL';
    }
    if (this.isDesktopWorkspaceOpen) {
      this.closeDesktopWorkspace();
    }
    this.onFilterChange();
  }

  onFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.currentPage = 1;
    this.saveViewState();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  toggleSortOrder(): void {
    this.sortOrder = this.sortOrder === 'desc' ? 'asc' : 'desc';
    this.onFilterChange();
  }

  toggleFlaggedOnly(): void {
    this.flaggedOnly = !this.flaggedOnly;
    this.onFilterChange();
  }

  get hasActiveFilters(): boolean {
    return Boolean(
      this.searchQuery.trim() ||
        this.currencyFilter !== 'ALL' ||
        this.directionFilter !== 'ALL' ||
        this.settlementFilter !== 'ALL' ||
        this.flaggedOnly ||
        this.dateFrom ||
        this.dateTo ||
        this.amountFrom.trim() ||
        this.amountTo.trim()
    );
  }

  resetFilters(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.searchQuery = '';
    this.currencyFilter = 'ALL';
    this.directionFilter = 'ALL';
    this.settlementFilter = 'ALL';
    this.flaggedOnly = false;
    this.dateFrom = '';
    this.dateTo = '';
    this.clearAmountDebounce();
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  async toggleTransactionFlag(tx: BankTransactionRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEditTx(tx) || this.isArchived || !tx?.id || this.togglingFlagIds.has(tx.id)) return;
    this.togglingFlagIds.add(tx.id);
    try {
      await toggleFlaggableEntity({
        entity: tx,
        persist: (nextFlagged) =>
          this.financesService.setTransactionFlag(tx.id, nextFlagged, tx.year || this.stateService.activeYear),
        toastCtrl: this.toastCtrl,
        translate: this.translate,
        onSuccess: (nextFlagged) => {
          this.onDesktopTxFlagChanged(tx, nextFlagged);
        }
      });
    } finally {
      this.togglingFlagIds.delete(tx.id);
    }
  }

  onDesktopTxFlagChanged(tx: BankTransactionRecord, nextFlagged: boolean = Boolean(tx.isFlagged)): void {
    const localTx = this.transactions.find((t) => t.id === tx.id);
    if (localTx && localTx !== tx) {
      localTx.isFlagged = nextFlagged;
    }
    if (this.desktopActiveTx?.id === tx.id && this.desktopActiveTx !== tx) {
      this.desktopActiveTx.isFlagged = nextFlagged;
    }
    if (this.flaggedOnly && !nextFlagged) {
      void this.loadTransactionsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  clearDateFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
    this.saveViewState();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  private clearAmountDebounce(): void {
    if (this.amountFilterDebounceTimer) {
      clearTimeout(this.amountFilterDebounceTimer);
      this.amountFilterDebounceTimer = undefined;
    }
  }

  onAmountFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.saveViewState();
    this.clearAmountDebounce();
    this.amountFilterDebounceTimer = setTimeout(() => {
      this.amountFilterDebounceTimer = undefined;
      this.currentPage = 1;
      this.loadTransactionsPage(this.stateService.activeYear);
    }, 350);
  }

  applyAmountFilterImmediately(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.clearAmountDebounce();
    this.currentPage = 1;
    this.saveViewState();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  clearAmountFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.clearAmountDebounce();
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  onPageChange(page: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.currentPage = page;
    this.saveViewState();
    this.loadTransactionsPage(this.stateService.activeYear);
    this.tableCardRef?.nativeElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  onPageSizeChange(size: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.pageSize = size;
    this.savePageSize(size);
    this.currentPage = 1;
    this.saveViewState();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  clearSearch(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('TRANSACTIONS');
    this.searchQuery = '';
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
    this.loadTransactionsPage(this.stateService.activeYear);
  }

  async openImportModal(): Promise<void> {
    if (!this.stateService.canEditBankTransactions || this.isArchived) return;
    const modal = await this.modalCtrl.create({
      component: CsvImportModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        scheme: this.app.configurations?.financesConfig?.csvImportScheme || 'ERSTE_BANK_POLSKA'
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data && (data.imported !== undefined || data.duplicates !== undefined)) {
      await this.loadTransactionsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  async openCashEntryModal(
    tx?: BankTransactionRecord,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean }
  ): Promise<void> {
    const year = tx?.year || this.stateService.activeYear;
    if (!tx && (!this.stateService.canEditCashDesk || this.isArchived)) return;
    if (
      this.stateService.canAccessCashDesk &&
      (this.yearCashTransactions.length === 0 || this.yearCashTransactions.some((t) => Number(t.year) !== year))
    ) {
      await this.refreshCashDeskLedgerState(year);
    }

    if (this.isDesktopViewport) {
      this.clearHighlightNow();
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopDrawerMode === 'CASH_ENTRY') {
          if (tx && this.desktopActiveTx?.id === tx.id) return;
          if (!tx && !this.desktopActiveTx) return;
        }
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeDrawerEditor);
          if (!canSwitch) return;
        }
      }
      this.desktopDrawerMode = 'CASH_ENTRY';
      this.desktopActiveTx = tx;
      this.highlightedTxId = tx?.id || null;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (tx?.id && (!wasOpen || options?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`tx-${tx.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: CashEntryModalComponent,
      componentProps: {
        transaction: tx,
        year,
        canEdit: this.stateService.canEditCashDesk && !this.isArchived,
        canExport: this.stateService.canExportCashDesk,
        allYearCashTransactions: this.yearCashTransactions,
        openingCashBalancePln: this.cashOpeningBalancePln
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'openLinks' && data?.openLinksForTx) {
      await this.openTransactionOptionsModal(data.openLinksForTx, { skipUnsavedCheck: true, forceOptionsWorkbench: true });
      return;
    }
    if (role === 'saved' || role === 'deleted' || data?.savedTransaction || data?.deletedId) {
      await this.loadTransactionsPage(year, { forceRefresh: true });
    }
  }

  async openCashReportModal(initialMode: 'REPORT' | 'PROTOCOL' = 'REPORT'): Promise<void> {
    if (!this.stateService.canAccessCashDesk) return;
    const year = this.stateService.activeYear;
    await this.refreshCashDeskLedgerState(year);
    const modal = await this.modalCtrl.create({
      component: CashReportModalComponent,
      componentProps: {
        year,
        cashTransactions: this.yearCashTransactions,
        openingCashBalancePln: this.cashOpeningBalancePln,
        canExport: this.stateService.canExportCashDesk,
        initialMode
      },
      cssClass: 'cashReportModal'
    });
    await modal.present();
  }

  async exportSingleCashVoucher(tx: BankTransactionRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.stateService.canExportCashDesk || !isCashTransaction(tx)) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (!(await this.app.ensureDocumentExportConfigured(lang))) return;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    exportCashVoucherToPdf({
      tx,
      issuedByName: tx.issuedByName,
      approvedByName: tx.approvedByName,
      isEn,
      numberFormatMode,
      logoUrl: this.app.getOrganisationLogo(),
      appOrgName: this.app.getExportOrganisationWithNip(lang),
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode()
    });
  }

  jumpToBudgetLine(code: string): void {
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async jumpToGrant(grantId: string, year?: number, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!grantId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeDrawerEditor);
      if (!canContinue) return;
    }
    this.navService.jumpToGrant(
      grantId,
      year || this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  async jumpToSettlement(s: TransactionSettlement, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeDrawerEditor);
      if (!canContinue) return;
    }
    const year = this.stateService.activeYear;
    const jumpOpts = this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined;
    if (s.targetType === 'DOCUMENT' && s.targetId) {
      this.navService.jumpToDocument(s.targetId, year, jumpOpts);
    } else if (s.targetType === 'DELEGATION' && s.targetId) {
      this.navService.jumpToDelegation(s.targetId, year, jumpOpts);
    } else if (s.targetType === 'ADVANCE' && s.targetId) {
      this.navService.jumpToAdvance(s.targetId, year, jumpOpts);
    } else if (s.targetType === 'FISCAL_DAILY_REPORT') {
      this.navService.jumpToFiscal(s.targetId, year, jumpOpts);
    } else if (s.targetType === 'BANK_TRANSACTION' && s.targetId) {
      this.navService.jumpToTransaction(s.targetId, year, jumpOpts);
    }
  }

  hasDocumentSettlement(tx: BankTransactionRecord): boolean {
    return !!tx.settlements?.some((s) => s.targetType === 'DOCUMENT');
  }

  getDocumentSettlementsCount(tx: BankTransactionRecord): number {
    return tx.settlements?.filter((s) => s.targetType === 'DOCUMENT').length || 0;
  }

  hasFiscalSettlement(tx: BankTransactionRecord): boolean {
    return !!tx.settlements?.some((s) => s.targetType === 'FISCAL_DAILY_REPORT');
  }

  isSingleDirectSplitPartial(tx: BankTransactionRecord): boolean {
    if (!tx.directCodeSplits || tx.directCodeSplits.length !== 1) return false;
    const splitAmt = Number(tx.directCodeSplits[0].amount) || 0;
    const absTx = Math.abs(Number(tx.amount) || 0);
    return Math.abs(splitAmt - absTx) > 0.01;
  }

  getSplitTooltip(tx: BankTransactionRecord): string {
    if (!tx.directCodeSplits?.length) return '';
    return tx.directCodeSplits
      .map((s) => `${s.code}: ${s.amount} ${tx.currency}${s.description ? ' (' + s.description + ')' : ''}`)
      .join(', ');
  }

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get activeDrawerEditor(): FinancesDrawerEditor | undefined {
    return this.desktopDrawerMode === 'CASH_ENTRY' ? this.cashDrawerEditorRef : this.drawerEditorRef;
  }

  get activeDesktopIndex(): number {
    if (!this.desktopActiveTx?.id) return -1;
    return this.transactions.findIndex((t) => t.id === this.desktopActiveTx?.id);
  }

  get hasPrevDesktopTx(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopTx(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.transactions.length - 1;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.activeDrawerEditor?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveTx = undefined;
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingTransaction(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.transactions.length) return;
    const nextTx = this.transactions[nextIdx];
    if (this.desktopDrawerMode === 'CASH_ENTRY' && isCashTransaction(nextTx)) {
      await this.openCashEntryModal(nextTx, { scrollToRow: true });
    } else {
      await this.openTransactionOptionsModal(nextTx, { scrollToRow: true });
    }
  }

  onDesktopTxSaved(saved: BankTransactionRecord): void {
    this.desktopActiveTx = saved;
    this.highlightedTxId = saved.id;
    this.scheduleClearHighlight();
    void this.loadTransactionsPage(this.stateService.activeYear, { forceRefresh: true });
  }

  async onDesktopCashOpenLinks(tx: BankTransactionRecord): Promise<void> {
    await this.openTransactionOptionsModal(tx, { skipUnsavedCheck: true, forceOptionsWorkbench: true });
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopDrawerMode = 'OPTIONS';
    this.desktopActiveTx = undefined;
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeDrawerEditor);
    if (!canClose) return;
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadTransactionsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  async openTransactionOptionsModal(
    tx: BankTransactionRecord,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean; forceOptionsWorkbench?: boolean }
  ): Promise<void> {
    if (isCashTransaction(tx) && !options?.forceOptionsWorkbench) {
      await this.openCashEntryModal(tx, options);
      return;
    }
    this.clearHighlightNow();
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopDrawerMode === 'OPTIONS' && this.desktopActiveTx?.id === tx.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeDrawerEditor);
          if (!canSwitch) return;
        }
      }
      this.desktopDrawerMode = 'OPTIONS';
      this.desktopActiveTx = tx;
      this.highlightedTxId = tx.id;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (!wasOpen || options?.scrollToRow) {
        scrollActiveFinancesRowIntoView(`tx-${tx.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: TransactionOptionsModalComponent,
      componentProps: {
        transaction: tx,
        year: this.stateService.activeYear,
        canEdit: this.canEditTx(tx) && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedTransaction || data?.externalChanges) {
      await this.loadTransactionsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  async exportTransactions(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.canExportCurrentView) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const activeAccountType = this.effectiveAccountFilter;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.EXPORTING')
    });
    await loading.present();
    try {
      const rows = await this.financesService.exportTransactions(year, {
        accountType: activeAccountType,
        search: this.searchQuery,
        currency: activeAccountType === 'CASH' ? 'PLN' : this.currencyFilter,
        direction: this.directionFilter,
        settlement: this.settlementFilter,
        flaggedOnly: this.flaggedOnly,
        dateFrom: this.dateFrom,
        dateTo: this.dateTo,
        amountFrom: this.amountFrom,
        amountTo: this.amountTo,
        sortOrder: this.sortOrder
      });

      const activeFilters: FinancesExportFilterChip[] = [];
      if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
      if (this.directionFilter !== 'ALL') {
        activeFilters.push({
          label: this.translate.instant('COMMON.TYPE'),
          value: this.translate.instant(
            this.directionFilter === 'INFLOW'
              ? 'FINANCES.TRANSACTIONS.FILTER_INFLOW'
              : 'FINANCES.TRANSACTIONS.FILTER_OUTFLOW'
          )
        });
      }
      if (this.settlementFilter !== 'ALL') {
        const statusKey =
          this.settlementFilter === 'UNSETTLED'
            ? 'FINANCES.TRANSACTIONS.STATUS_UNSETTLED'
            : this.settlementFilter === 'DISCREPANCY'
            ? 'FINANCES.DOCUMENTS.STATUS_DISCREPANCY'
            : 'FINANCES.TRANSACTIONS.STATUS_SETTLED';
        activeFilters.push({
          label: this.translate.instant('COMMON.STATUS'),
          value: this.translate.instant(statusKey)
        });
      }
      if (this.currencyFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.CURRENCY'), value: this.currencyFilter });
      if (this.flaggedOnly) activeFilters.push({ label: this.translate.instant('COMMON.FILTER'), value: this.translate.instant('FINANCES.FLAGS.ONLY_FLAGGED') });
      if (this.dateFrom) activeFilters.push({ label: this.translate.instant('COMMON.FROM'), value: this.dateFrom });
      if (this.dateTo) activeFilters.push({ label: this.translate.instant('FINANCES.DATE_TO'), value: this.dateTo });
      const normalizedAmountFrom = normalizeAmountFilterParam(this.amountFrom);
      const normalizedAmountTo = normalizeAmountFilterParam(this.amountTo);
      if (normalizedAmountFrom) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_FROM'), value: normalizedAmountFrom });
      if (normalizedAmountTo) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_TO'), value: normalizedAmountTo });

      const numberLocale = this.app.numberFormatLocale;
      const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';

      const currencies = new Set(
        rows.map((t) => (t.currency || 'PLN').trim().toUpperCase()).filter(Boolean)
      );
      const singleCurrency =
        currencies.size === 1
          ? Array.from(currencies)[0]
          : currencies.size === 0
          ? this.currencyFilter !== 'ALL'
            ? this.currencyFilter
            : 'PLN'
          : null;

      const kpiCurrency = singleCurrency || 'PLN';
      let fallbackEurRate = 1;
      if (!singleCurrency) {
        const needsFallbackEurRate = rows.some(
          (t) => (t.currency || 'PLN').trim().toUpperCase() === 'EUR' && !(Number(t.exchangeRate) > 0)
        );
        if (needsFallbackEurRate) {
          const nbp = await fetchNbpRateBeforeToday('EUR').catch(() => null);
          if (nbp?.rate && nbp.rate > 0) {
            fallbackEurRate = nbp.rate;
          } else {
            const budget = await this.financesService.getBudget(this.stateService.activeYear, { skipExecution: true }).catch(() => null);
            const openingRate = Number(budget?.openingBalances?.eurExchangeRate);
            if (openingRate > 0) {
              fallbackEurRate = openingRate;
            }
          }
        }
      }

      let inflowsSum = 0;
      let outflowsSum = 0;
      for (const t of rows) {
        const amt = Number(t.amount) || 0;
        const curr = (t.currency || 'PLN').trim().toUpperCase();
        const scaledAmt = singleCurrency
          ? amt
          : curr === 'EUR'
          ? Math.round(amt * (Number(t.exchangeRate) > 0 ? Number(t.exchangeRate) : fallbackEurRate) * 100) / 100
          : amt;
        if (scaledAmt >= 0) {
          inflowsSum += scaledAmt;
        } else {
          outflowsSum += scaledAmt;
        }
      }
      inflowsSum = Math.round(inflowsSum * 100) / 100;
      outflowsSum = Math.round(outflowsSum * 100) / 100;
      const netSum = Math.round((inflowsSum + outflowsSum) * 100) / 100;

      const opts = {
        title:
          activeAccountType === 'CASH'
            ? `${this.translate.instant('FINANCES.CASH_DESK.CASH_REGISTER_PLN')} (${year})`
            : `${this.translate.instant('FINANCES.PAGE_SECTIONS.TRANSACTIONS')} (${year})`,
        subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode(),
        filenameBase: activeAccountType === 'CASH' ? `cash_desk_${year}` : `transactions_${year}`,
        rows,
        activeFilters,
        kpis: [
          {
            label: this.translate.instant('FINANCES.SECTIONS.COL_INFLOWS'),
            value: formatExportAmount(inflowsSum, kpiCurrency, numberLocale, numberFormatMode)
          },
          {
            label: this.translate.instant('FINANCES.SECTIONS.COL_OUTFLOWS'),
            value: formatExportAmount(outflowsSum, kpiCurrency, numberLocale, numberFormatMode)
          },
          {
            label: this.translate.instant('FINANCES.LINKS.KPI_NET_BALANCE'),
            value: formatExportAmount(netSum, kpiCurrency, numberLocale, numberFormatMode, true)
          }
        ],
        csvSettings: this.app.configurations?.csvExportSettings,
        isEn,
        numberFormatMode,
        numberLocale,
        logoUrl: this.app.getOrganisationLogo(),
        columns: [
          {
            header: this.translate.instant('COMMON.NO_LP'),
            value: (_t: BankTransactionRecord, idx: number = 0) =>
              this.sortOrder === 'asc' ? idx + 1 : rows.length - idx,
            align: 'center' as const,
            nowrap: true,
            decimals: 0
          },
          { header: this.translate.instant('FINANCES.TRANSACTIONS.COL_DATE'), value: (t: BankTransactionRecord) => (t.bookingDate || t.operationDate || '').substring(0, 10) },
          { header: this.translate.instant('COMMON.SENDER_RECIPIENT'), value: (t: BankTransactionRecord) => t.partyName || '' },
          { header: this.translate.instant('COMMON.OPERATION_TITLE'), value: (t: BankTransactionRecord) => t.transferTitle || '' },
          {
            header: this.translate.instant('COMMON.AMOUNT'),
            value: (t: BankTransactionRecord) => Number(t.amount) || 0,
            currency: (t: BankTransactionRecord) => t.currency || 'PLN',
            forceSign: true,
            isNumeric: true
          },
          { header: this.translate.instant('COMMON.CURRENCY'), value: (t: BankTransactionRecord) => t.currency || 'PLN' },
          {
            header: this.translate.instant('COMMON.LINKED'),
            value: (t: BankTransactionRecord) => {
              const parts: string[] = [];
              for (const s of t.settlements || []) {
                const rawLbl = this.getSettlementLabel(s) || s.targetId;
                const lbl =
                  s.targetType === 'BANK_TRANSACTION'
                    ? `${this.translate.instant('FINANCES.TRANSACTIONS.TYPE_TRANSACTION')}: ${rawLbl}`
                    : rawLbl;
                const amt = formatExportAmount(Number(s.allocatedAmount) || 0, t.currency || 'PLN', numberLocale, numberFormatMode);
                parts.push(`${lbl} (${amt})`);
              }
              if (t.directCodeSplits && t.directCodeSplits.length > 0) {
                for (const s of t.directCodeSplits) {
                  parts.push(`${s.code} (${formatExportAmount(Number(s.amount) || 0, t.currency || 'PLN', numberLocale, numberFormatMode)})`);
                }
              } else if (t.directBudgetCode) {
                parts.push(t.directBudgetCode);
              }
              return parts.join('; ');
            },
            items: (t: BankTransactionRecord) => {
              const list: Array<{ label: string; sub?: string }> = [];
              for (const s of t.settlements || []) {
                const rawLbl = this.getSettlementLabel(s) || s.targetId;
                list.push({
                  label:
                    s.targetType === 'BANK_TRANSACTION'
                      ? `${this.translate.instant('FINANCES.TRANSACTIONS.TYPE_TRANSACTION')}: ${rawLbl}`
                      : rawLbl,
                  sub: formatExportAmount(Number(s.allocatedAmount) || 0, t.currency || 'PLN', numberLocale, numberFormatMode)
                });
              }
              if (t.directCodeSplits && t.directCodeSplits.length > 0) {
                for (const s of t.directCodeSplits) {
                  list.push({
                    label: s.code || '',
                    sub: formatExportAmount(Number(s.amount) || 0, t.currency || 'PLN', numberLocale, numberFormatMode)
                  });
                }
              } else if (t.directBudgetCode) {
                list.push({ label: t.directBudgetCode });
              }
              return list;
            }
          },
          { header: this.translate.instant('COMMON.STATUS'), value: (t: BankTransactionRecord) => t.reconciliationStatus || 'UNLINKED' }
        ]
      };

      if (format === 'CSV') {
        exportFinancesTableToCsv(opts);
      } else {
        exportFinancesTableToPdf(opts);
      }
    } finally {
      await loading.dismiss();
    }
  }

  async directCodeBankFee(tx: BankTransactionRecord): Promise<void> {
    await this.openTransactionOptionsModal(tx);
  }

  async confirmDeleteTransaction(tx: BankTransactionRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEditTx(tx) || this.isArchived) return;

    const label = tx.counterparty || tx.title || tx.bookingDate || tx.id;
    const amountStr = `${Number(tx.amount || 0).toFixed(2)} ${tx.currency || 'PLN'}`;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.TRANSACTIONS.CONFIRM_DELETE_TX_TITLE'),
      message: this.translate.instant('FINANCES.TRANSACTIONS.CONFIRM_DELETE_TX_MSG', {
        label,
        amount: amountStr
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
              await this.financesService.deleteTransaction(tx.id, tx.year || this.stateService.activeYear);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.TRANSACTIONS.DELETE_TX_SUCCESS'),
                duration: 2400,
                color: 'success'
              });
              await toast.present();
              await this.loadTransactionsPage(this.stateService.activeYear, { forceRefresh: true });
            } catch (err: any) {
              const rawMsg = err?.error?.message || err?.message || '';
              const displayMsg = rawMsg.includes('CASH_NEGATIVE_BALANCE')
                ? this.translate.instant('FINANCES.CASH_DESK.ERR_DELETE_NEGATIVE_BALANCE')
                : rawMsg || this.translate.instant('FINANCES.TRANSACTIONS.DELETE_TX_ERROR');
              const toast = await this.toastCtrl.create({
                message: displayMsg,
                duration: 3800,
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
