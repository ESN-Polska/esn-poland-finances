import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { InternalTransfer } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { matchesAmountRange, normalizeAmountFilterParam } from '@models/amount-filter.util';
import { AppPermission } from '@models/configurations.model';
import { TransferEditModalComponent } from '../../modals/transfer-edit-modal/transfer-edit-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-transfers-subtab',
  templateUrl: './transfers-subtab.component.html',
  styleUrls: ['./transfers-subtab.component.scss']
})
export class TransfersSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(TransferEditModalComponent) drawerEditorRef?: TransferEditModalComponent;
  public stateService = inject(FinancesStateService);
  private navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  transfers: InternalTransfer[] = [];
  loading: boolean = true;
  readonly skeletonRows = Array.from({ length: 8 });

  searchQuery: string = '';
  dateFrom: string = '';
  dateTo: string = '';
  amountFrom: string = '';
  amountTo: string = '';
  sortOrder: 'desc' | 'asc' = 'desc';
  currentPage: number = 1;
  pageSize: number = 25;
  readonly pageSizeOptions: number[] = [25, 50, 100];

  highlightedTransferId: string | null = null;
  private pendingTargetId: string | null = null;
  private pendingOpenTargetId: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private activeLoadedYear: number | null = null;
  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopActiveTransfer?: InternalTransfer;
  desktopDuplicateFrom?: InternalTransfer;

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.pendingTargetId = snapTarget;
      this.stateService.cancelPendingScrollRestore('INTERNAL');
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'INTERNAL' && target.targetId) {
          this.stateService.cancelPendingScrollRestore('INTERNAL');
          this.pendingTargetId = target.targetId;
          if (target.openEditor) {
            this.pendingOpenTargetId = target.targetId;
          } else if (this.isDesktopWorkspaceOpen && this.desktopActiveTransfer?.id !== target.targetId) {
            if (!this.drawerEditorRef?.hasUnsavedChanges()) {
              this.pendingOpenTargetId = target.targetId;
            } else {
              this.isDesktopWorkspaceOpen = false;
              this.desktopActiveTransfer = undefined;
            }
          }
          if (!this.loading && this.transfers.length > 0) {
            this.resolveHighlightTarget(target.targetId);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'INTERNAL',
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
      load: (year, opts) => this.loadTransfers(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (
          ev.kind === 'SUBLEDGER' &&
          ev.subledgerType === 'transfers' &&
          this.isDesktopWorkspaceOpen &&
          this.desktopActiveTransfer?.id === ev.id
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
    const saved = this.stateService.getSubtabViewState('INTERNAL', year);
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
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'INTERNAL',
      {
        page: this.currentPage,
        pageSize: this.pageSize,
        searchQuery: this.searchQuery,
        sortOrder: this.sortOrder,
        filters: {
          dateFrom: this.dateFrom,
          dateTo: this.dateTo,
          amountFrom: this.amountFrom,
          amountTo: this.amountTo
        }
      },
      year
    );
  }

  private resolveHighlightTarget(targetId: string): void {
    let idx = this.filteredTransfers.findIndex((t) => t.id === targetId);
    if (idx < 0 && (this.searchQuery || this.dateFrom || this.dateTo || this.amountFrom.trim() || this.amountTo.trim())) {
      this.searchQuery = '';
      this.dateFrom = '';
      this.dateTo = '';
      this.amountFrom = '';
      this.amountTo = '';
      idx = this.filteredTransfers.findIndex((t) => t.id === targetId);
    }
    if (idx < 0) return;

    this.currentPage = Math.floor(idx / this.pageSize) + 1;
    this.highlightedTransferId = targetId;
    this.pendingTargetId = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedTransferId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
    scrollActiveFinancesRowIntoView(`transfer-${targetId}`, 'smooth', 100);
    if (this.pendingOpenTargetId === targetId && this.canEdit && !this.isArchived) {
      this.pendingOpenTargetId = null;
      const targetTr = this.transfers.find((t) => t.id === targetId);
      if (targetTr) {
        void this.editTransfer(targetTr, undefined, { skipUnsavedCheck: true });
      }
    } else {
      this.pendingOpenTargetId = null;
    }
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('INTERNAL');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get filteredTransfers(): InternalTransfer[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    const from = (this.dateFrom || '').trim().substring(0, 10);
    const to = (this.dateTo || '').trim().substring(0, 10);

    const list = this.transfers.filter((t) => {
      const trDate = (t.date || '').substring(0, 10);
      if (from && (!trDate || trDate < from)) return false;
      if (to && (!trDate || trDate > to)) return false;
      if (!matchesAmountRange(t.amount, this.amountFrom, this.amountTo)) return false;
      if (!q) return true;
      return (
        matchesSearch(t.fromBudgetCode, q) ||
        matchesSearch(t.toBudgetCode, q) ||
        matchesSearch(t.justification, q) ||
        matchesSearch(t.date, q) ||
        matchesSearch(t.amount, q)
      );
    });
    const mult = this.sortOrder === 'asc' ? 1 : -1;
    return list.sort((a, b) => (a.date || '').localeCompare(b.date || '') * mult);
  }

  get totalItems(): number {
    return this.filteredTransfers.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / this.pageSize));
  }

  get pagedTransfers(): InternalTransfer[] {
    const safePage = Math.min(Math.max(1, this.currentPage), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredTransfers.slice(start, start + this.pageSize);
  }

  onSearchChange(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearSearch(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.searchQuery = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  onDateFilterChange(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearDateFilter(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  onAmountFilterChange(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.currentPage = 1;
    this.saveViewState();
  }

  clearAmountFilter(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  get hasActiveFilters(): boolean {
    return Boolean(this.searchQuery.trim() || this.dateFrom || this.dateTo || this.amountFrom.trim() || this.amountTo.trim());
  }

  resetFilters(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.searchQuery = '';
    this.dateFrom = '';
    this.dateTo = '';
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
  }

  toggleSortOrder(): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.sortOrder = this.sortOrder === 'desc' ? 'asc' : 'desc';
    this.currentPage = 1;
    this.saveViewState();
  }

  onSortChange(order: 'desc' | 'asc'): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.sortOrder = order === 'asc' ? 'asc' : 'desc';
    this.currentPage = 1;
    this.saveViewState();
  }

  onPageChange(page: number): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.currentPage = page;
    this.saveViewState();
  }

  onPageSizeChange(size: number): void {
    this.stateService.cancelPendingScrollRestore('INTERNAL');
    this.pageSize = size;
    this.currentPage = 1;
    this.saveViewState();
  }

  async loadTransfers(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('INTERNAL');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.pendingTargetId || this.highlightedTransferId);
    try {
      const list = await this.financesService.getTransfers(year);
      if (seq !== this.loadSeq) return;
      list.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      this.transfers = list;
      if (
        this.isDesktopWorkspaceOpen &&
        this.desktopActiveTransfer?.id &&
        !this.drawerEditorRef?.hasUnsavedChanges()
      ) {
        const refreshed = this.transfers.find((t) => t.id === this.desktopActiveTransfer!.id);
        if (refreshed) {
          this.desktopActiveTransfer = refreshed;
        }
      }
      if (this.currentPage > this.totalPages) {
        this.currentPage = this.totalPages;
      }
      if (this.pendingTargetId) {
        this.resolveHighlightTarget(this.pendingTargetId);
      }
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load transfers', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.TRANSFERS.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedTransferId) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('INTERNAL');
          }
        } else {
          this.stateService.notifyContentRendered('INTERNAL', year);
        }
      }
    }
  }

  async exportTransfers(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('INTERNAL')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.filteredTransfers;
    const activeFilters: FinancesExportFilterChip[] = [];
    if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    if (this.dateFrom) activeFilters.push({ label: this.translate.instant('COMMON.FROM'), value: this.dateFrom });
    if (this.dateTo) activeFilters.push({ label: this.translate.instant('FINANCES.DATE_TO'), value: this.dateTo });
    const normalizedAmountFrom = normalizeAmountFilterParam(this.amountFrom);
    const normalizedAmountTo = normalizeAmountFilterParam(this.amountTo);
    if (normalizedAmountFrom) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_FROM'), value: normalizedAmountFrom });
    if (normalizedAmountTo) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_TO'), value: normalizedAmountTo });

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const totalAmt = Math.round(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0) * 100) / 100;
    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.INTERNAL')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `transfers_${year}`,
      rows,
      activeFilters,
      kpis: [
        { label: this.translate.instant('COMMON.TOTAL'), value: String(rows.length) },
        { label: this.translate.instant('COMMON.AMOUNT'), value: formatExportAmount(totalAmt, 'PLN', numberLocale, numberFormatMode) }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        {
          header: this.translate.instant('COMMON.NO_LP'),
          value: (_t: InternalTransfer, idx: number = 0) =>
            this.sortOrder === 'asc' ? idx + 1 : rows.length - idx,
          align: 'center' as const,
          nowrap: true,
          decimals: 0
        },
        { header: this.translate.instant('COMMON.DATE'), value: (t: InternalTransfer) => (t.date || '').substring(0, 10) },
        { header: this.translate.instant('FINANCES.TRANSFERS.COL_FROM'), value: (t: InternalTransfer) => t.fromBudgetCode || '' },
        { header: this.translate.instant('FINANCES.TRANSFERS.COL_TO'), value: (t: InternalTransfer) => t.toBudgetCode || '' },
        { header: this.translate.instant('COMMON.AMOUNT'), value: (t: InternalTransfer) => Number(t.amount) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.TRANSFERS.COL_JUSTIFICATION'), value: (t: InternalTransfer) => t.justification || '' }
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
    if (!this.desktopActiveTransfer?.id) return -1;
    return this.pagedTransfers.findIndex((t) => t.id === this.desktopActiveTransfer?.id);
  }

  get hasPrevDesktopTransfer(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopTransfer(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.pagedTransfers.length - 1;
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedTransferId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedTransferId = null;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveTransfer = undefined;
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingTransfer(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.pagedTransfers.length) return;
    await this.editTransfer(this.pagedTransfers[nextIdx], undefined, { scrollToRow: true });
  }

  onDesktopTransferSaved(saved: InternalTransfer): void {
    const without = this.transfers.filter((x) => x.id !== saved.id);
    this.transfers = [saved, ...without].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    this.desktopActiveTransfer = saved;
    this.desktopDuplicateFrom = undefined;
    this.highlightedTransferId = saved.id;
    this.scheduleClearHighlight();
    void this.loadTransfers(this.stateService.activeYear, { silent: true });
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveTransfer = undefined;
    this.desktopDuplicateFrom = undefined;
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canClose) return;
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadTransfers(this.stateService.activeYear, { silent: true });
    }
  }

  async addTransfer(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
        if (!canContinue) return;
      }
      this.desktopActiveTransfer = undefined;
      this.desktopDuplicateFrom = undefined;
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: TransferEditModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedTransfer) {
      await this.loadTransfers(this.stateService.activeYear, { silent: true });
    }
  }

  async duplicateTransfer(t: InternalTransfer, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
        if (!canContinue) return;
      }
      const source = this.desktopActiveTransfer?.id === t.id ? this.desktopActiveTransfer : t;
      this.desktopActiveTransfer = undefined;
      this.desktopDuplicateFrom = source;
      this.clearHighlightNow();
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: TransferEditModalComponent,
      componentProps: {
        duplicateFrom: t,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedTransfer) {
      await this.loadTransfers(this.stateService.activeYear, { silent: true });
    }
  }

  async editTransfer(
    t: InternalTransfer,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopActiveTransfer?.id === t.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      this.desktopActiveTransfer = t;
      this.desktopDuplicateFrom = undefined;
      this.highlightedTransferId = t.id;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (!wasOpen || options?.scrollToRow) {
        scrollActiveFinancesRowIntoView(`transfer-${t.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const epochBefore = this.financesService.getDomainEpoch('INTERNAL');
    const modal = await this.modalCtrl.create({
      component: TransferEditModalComponent,
      componentProps: {
        transfer: t,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (
      role === 'saved' ||
      data?.savedTransfer ||
      epochBefore !== this.financesService.getDomainEpoch('INTERNAL')
    ) {
      await this.loadTransfers(this.stateService.activeYear, { silent: true });
    }
  }

  jumpToCode(code?: string, event?: Event): void {
    event?.stopPropagation();
    const clean = (code || '').trim();
    if (!clean) return;
    this.navService.jumpToBudgetLine(clean, this.stateService.activeYear);
  }

  async deleteTransfer(t: InternalTransfer, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.TRANSFERS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.TRANSFERS.CONFIRM_DELETE_MSG', {
        from: t.fromBudgetCode,
        to: t.toBudgetCode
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
              await this.financesService.deleteSubledgerItem('transfers', t.id);
              await this.loadTransfers(this.stateService.activeYear, { silent: true });
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.TRANSFERS.DELETE_SUCCESS'),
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
