import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { Router, ActivatedRoute } from '@angular/router';
import { ToastController, LoadingController, AlertController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subject, Subscription, debounceTime, distinctUntilChanged } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { KsefSyncService } from '../../../../services/ksef-sync.service';
import { AppService } from '../../../../app.service';
import { DocumentRecord, DocumentLinkedTransaction } from '@models/accounting-document.model';
import { AppPermission } from '@models/configurations.model';
import { DocumentEditModalComponent } from '../../modals/document-edit-modal/document-edit-modal.component';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip, formatExportAmount } from '../../utils/finances-table-export.util';

const PAGE_SIZE_STORAGE_KEY = 'finances_docs_page_size';
const ALLOWED_PAGE_SIZES = [25, 50, 100];

@Component({
  selector: 'app-documents-subtab',
  templateUrl: './documents-subtab.component.html',
  styleUrls: ['./documents-subtab.component.scss']
})
export class DocumentsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild('tableCard', { read: ElementRef }) tableCardRef?: ElementRef<HTMLElement>;

  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  public ksefSyncService = inject(KsefSyncService);
  public app = inject(AppService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private translate = inject(TranslateService);

  documents: DocumentRecord[] = [];
  initialLoading: boolean = true;
  isFetchingPage: boolean = false;
  readonly skeletonRows = Array.from({ length: 8 });
  readonly pageSizeOptions = ALLOWED_PAGE_SIZES;

  currentPage: number = 1;
  pageSize: number = this.loadSavedPageSize();
  totalItems: number = 0;
  totalPages: number = 1;

  searchQuery: string = '';

  get syncingKsef(): boolean {
    return this.ksefSyncService.isSyncing;
  }
  typeFilter: 'ALL' | 'COST' | 'REVENUE' = 'ALL';
  statusFilter: 'ALL' | 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' = 'ALL';
  extraFilter: 'ALL' | 'NEEDS_CODING' | 'KSEF' = 'ALL';
  currencyFilter: 'ALL' | 'PLN' | 'EUR' = 'ALL';
  dateFrom: string = '';
  dateTo: string = '';
  sortOrder: 'desc' | 'asc' = 'desc';
  highlightedDocId: string | null = null;
  codeFilter: string | null = null;

  private advanceNumberById = new Map<string, string>();
  private advancesLoadedYear: number | null = null;
  private pendingTargetId: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private activeLoadedYear: number | null = null;
  private requestSeq = 0;
  private readonly searchSubject = new Subject<string>();
  private subs: Subscription[] = [];

  private loadSavedPageSize(): number {
    try {
      const saved = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
      if (ALLOWED_PAGE_SIZES.includes(saved)) return saved;
    } catch {
      // Ignore storage access failures
    }
    return 25;
  }

  private savePageSize(size: number): void {
    try {
      localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(size));
    } catch {
      // Ignore storage access failures
    }
  }

  ngOnInit(): void {
    if (this.canEdit) {
      this.ksefSyncService.refreshStatus().catch(() => {});
    }

    const snapParams = this.route.snapshot.queryParams;
    if (snapParams['code']) {
      this.codeFilter = snapParams['code'];
      this.searchQuery = snapParams['code'];
    }
    if (snapParams['targetId']) {
      this.pendingTargetId = snapParams['targetId'];
      this.highlightedDocId = snapParams['targetId'];
    }

    this.subs.push(
      this.searchSubject.pipe(debounceTime(300), distinctUntilChanged()).subscribe(() => {
        this.currentPage = 1;
        this.loadDocumentsPage(this.stateService.activeYear);
      })
    );

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'DOCUMENTS') {
          if (target.code) {
            this.codeFilter = target.code;
            this.searchQuery = target.code;
            this.currentPage = 1;
          }
          if (target.targetId) {
            this.highlightedDocId = target.targetId;
            this.pendingTargetId = target.targetId;
          }
          if (this.activeLoadedYear !== null) {
            const targetYear = target.year || this.stateService.activeYear;
            this.loadDocumentsPage(targetYear);
          }
        }
      })
    );

    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        const yearChanged = this.activeLoadedYear !== year;
        const hadLoadedYear = this.activeLoadedYear !== null;
        this.activeLoadedYear = year;
        if (yearChanged) {
          this.currentPage = 1;
          this.documents = [];
          this.initialLoading = true;
          this.advanceNumberById.clear();
          this.advancesLoadedYear = null;
          if (hadLoadedYear) {
            this.dateFrom = '';
            this.dateTo = '';
          }
        }
        this.loadDocumentsPage(year);
      })
    );

    this.subs.push(
      this.ksefSyncService.syncCompleted$.subscribe((summary) => {
        if (summary && (summary.createdCount > 0 || summary.updatedCount > 0)) {
          this.financesService.invalidateDocumentsCache(this.stateService.activeYear);
          this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
        }
      })
    );

    this.subs.push(
      this.route.queryParams.subscribe((params) => {
        const code = params['code'] || null;
        if (code && code !== this.codeFilter) {
          this.codeFilter = code;
          this.searchQuery = code;
          this.currentPage = 1;
          this.loadDocumentsPage(this.stateService.activeYear);
        } else if (!code && this.codeFilter) {
          this.codeFilter = null;
          this.searchQuery = '';
          this.currentPage = 1;
          this.loadDocumentsPage(this.stateService.activeYear);
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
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

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get isKsefEnabled(): boolean {
    const fromStatus = this.ksefSyncService.isKsefEnabled;
    if (fromStatus !== null) return fromStatus;
    return Boolean(this.app.configurations?.financesConfig?.ksefConfig?.enabled);
  }

  async syncKsefNow(): Promise<void> {
    if (!this.canEdit || this.isArchived || !this.isKsefEnabled || this.syncingKsef) return;
    await this.ksefSyncService.syncNow();
  }

  async loadDocumentsPage(
    year: number,
    options?: { forceRefresh?: boolean; retriedTargetWithoutFilters?: boolean }
  ): Promise<void> {
    const seq = ++this.requestSeq;
    const targetId = this.pendingTargetId || undefined;
    this.pendingTargetId = null;

    if (this.documents.length === 0 && !options?.forceRefresh) {
      this.initialLoading = true;
    } else {
      this.isFetchingPage = true;
    }

    try {
      const res = await this.financesService.getDocumentsPage(
        year,
        {
          page: this.currentPage,
          pageSize: this.pageSize,
          search: this.searchQuery,
          type: this.typeFilter,
          status: this.statusFilter,
          extra: this.extraFilter,
          currency: this.currencyFilter,
          dateFrom: this.dateFrom,
          dateTo: this.dateTo,
          sortOrder: this.sortOrder,
          targetId
        },
        { forceRefresh: options?.forceRefresh }
      );

      if (seq !== this.requestSeq) return;

      // If jumping to a target record hidden by active filters, reset filters once and retry
      if (targetId && res.targetPage === undefined && !options?.retriedTargetWithoutFilters) {
        const hasFilters =
          this.typeFilter !== 'ALL' ||
          this.statusFilter !== 'ALL' ||
          this.extraFilter !== 'ALL' ||
          this.currencyFilter !== 'ALL' ||
          Boolean(this.dateFrom) ||
          Boolean(this.dateTo) ||
          Boolean(this.searchQuery.trim());
        if (hasFilters) {
          this.typeFilter = 'ALL';
          this.statusFilter = 'ALL';
          this.extraFilter = 'ALL';
          this.currencyFilter = 'ALL';
          this.dateFrom = '';
          this.dateTo = '';
          this.searchQuery = '';
          this.codeFilter = null;
          this.pendingTargetId = targetId;
          await this.loadDocumentsPage(year, {
            forceRefresh: options?.forceRefresh,
            retriedTargetWithoutFilters: true
          });
          return;
        }
      }

      this.documents = res.items;
      this.totalItems = res.total;
      this.totalPages = res.totalPages;
      this.currentPage = res.page;

      const neededAdvanceIds = this.documents
        .map((d) => d.advanceId || d.linkedAdvanceId)
        .filter((id): id is string => Boolean(id));
      const hasMissingAdvance = neededAdvanceIds.some((id) => !this.advanceNumberById.has(id));
      if (neededAdvanceIds.length > 0 && (this.advancesLoadedYear !== year || options?.forceRefresh || hasMissingAdvance)) {
        this.loadAdvanceNumbers(year, seq);
      }

      if (targetId) {
        this.scrollToHighlightedRow(targetId);
      }
    } catch (err: any) {
      if (seq === this.requestSeq) {
        console.error('Failed to load documents', err);
      }
    } finally {
      if (seq === this.requestSeq) {
        this.initialLoading = false;
        this.isFetchingPage = false;
      }
    }
  }

  private scrollToHighlightedRow(docId: string): void {
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    this.scheduleClearHighlight();
    setTimeout(() => {
      const el = document.getElementById(`doc-${docId}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDocId = null;
      this.clearHighlightTimer = undefined;
    }, 4000);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDocId = null;
  }

  trackByDocId(_index: number, doc: DocumentRecord): string {
    return doc.id;
  }

  onSearchChange(value: string): void {
    this.clearHighlightNow();
    this.searchQuery = value;
    if (!value.trim() && this.codeFilter) {
      this.codeFilter = null;
    }
    this.searchSubject.next(value);
  }

  onFilterChange(): void {
    this.clearHighlightNow();
    this.currentPage = 1;
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  toggleSortOrder(): void {
    this.sortOrder = this.sortOrder === 'desc' ? 'asc' : 'desc';
    this.onFilterChange();
  }

  clearDateFilter(): void {
    this.clearHighlightNow();
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  onPageChange(page: number): void {
    this.clearHighlightNow();
    this.currentPage = page;
    this.loadDocumentsPage(this.stateService.activeYear);
    this.tableCardRef?.nativeElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  onPageSizeChange(size: number): void {
    this.clearHighlightNow();
    this.pageSize = size;
    this.savePageSize(size);
    this.currentPage = 1;
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  get isGrossCalculationMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  isDocUsingGross(doc: DocumentRecord): boolean {
    return this.isGrossCalculationMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false);
  }

  getAllocationDisplayAmount(doc: DocumentRecord, alloc: any): number {
    const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
    if (this.isDocUsingGross(doc)) {
      return gross;
    }
    const net = Number(alloc?.allocatedNetAmount);
    const totalAllocNet = (doc.codeAllocations || []).reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
    const totalAllocGross = (doc.codeAllocations || []).reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
    const looksLikeLegacyGrossCopy =
      doc.grossAmount > 0 &&
      Math.abs(doc.grossAmount - (doc.netAmount || 0)) > 0.05 &&
      Math.abs(totalAllocNet - totalAllocGross) <= 0.05 &&
      totalAllocNet > 0;
    if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net > 0 || (doc.netAmount || 0) === 0)) {
      return net;
    }
    if (doc.grossAmount > 0 && gross > 0) {
      return Math.round((gross / doc.grossAmount) * (doc.netAmount || 0) * 100) / 100;
    }
    return 0;
  }

  getAdvanceNumber(advanceId?: string): string {
    if (!advanceId) return '';
    return this.advanceNumberById.get(advanceId) || '';
  }

  private async loadAdvanceNumbers(year: number, seq: number): Promise<void> {
    try {
      const advances = await this.financesService.getAdvances(year);
      if (seq !== this.requestSeq) return;
      this.advancesLoadedYear = year;
      for (const adv of advances) {
        if (adv.id && adv.advanceNumber) {
          this.advanceNumberById.set(adv.id, adv.advanceNumber);
        }
      }
    } catch {
      // Non-fatal: chip still shows generic label if advance lookup fails
    }
  }

  isDocPaid(d: DocumentRecord): boolean {
    if (d.status === 'SETTLED' || d.status === 'PAID') return true;
    if (d.paymentOrigin === 'ADVANCE' && d.advanceId) return true;
    return (d.paidAmount || 0) >= d.grossAmount && d.grossAmount > 0;
  }

  isDocPartiallyPaid(d: DocumentRecord): boolean {
    if (this.isDocPaid(d)) return false;
    const paid = d.paidAmount || 0;
    return paid > 0 && paid < d.grossAmount;
  }

  isDocUnpaid(d: DocumentRecord): boolean {
    return !this.isDocPaid(d) && !this.isDocPartiallyPaid(d);
  }

  async openAddDocumentModal(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const modal = await this.modalCtrl.create({
      component: DocumentEditModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDocument) {
      await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  async openEditDocumentModal(doc: DocumentRecord): Promise<void> {
    this.clearHighlightNow();
    const modal = await this.modalCtrl.create({
      component: DocumentEditModalComponent,
      componentProps: {
        document: doc,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDocument) {
      await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  async deleteDocument(doc: DocumentRecord, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DOCUMENTS.CONFIRM_DELETE_DOC_TITLE'),
      message: this.translate.instant('FINANCES.DOCUMENTS.CONFIRM_DELETE_DOC_MSG', {
        num: doc.invoiceNumber || doc.ksefNumber || doc.id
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
              await this.financesService.deleteDocument(doc.id, this.stateService.activeYear);
              await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.DELETE_SUCCESS'),
                duration: 2500,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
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

  jumpToBudgetLine(code: string): void {
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  jumpToAdvance(advanceId: string): void {
    this.navService.jumpToAdvance(advanceId, this.stateService.activeYear);
  }

  jumpToTransaction(txId: string, txDate?: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!txId) return;
    const parsedYear = txDate && /^\d{4}/.test(txDate) ? Number(txDate.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.stateService.activeYear;
    this.navService.jumpToTransaction(txId, targetYear);
  }

  shouldShowLinkedTxAmount(doc: DocumentRecord, lt: DocumentLinkedTransaction): boolean {
    if ((doc.linkedTransactions?.length || 0) > 1) return true;
    if (doc.currency && doc.currency !== 'PLN') return true;
    return Math.abs((Number(lt.amount) || 0) - (Number(doc.grossAmount) || 0)) > 0.01;
  }

  getLinkedTxTooltip(lt: DocumentLinkedTransaction): string {
    const parts: string[] = [];
    if (lt.counterparty) parts.push(lt.counterparty);
    if (lt.transferTitle && lt.transferTitle !== lt.counterparty) parts.push(lt.transferTitle);
    const amt = Number(lt.amount);
    if (!isNaN(amt) && amt > 0) parts.push(`${amt.toFixed(2)} PLN`);
    parts.push(this.translate.instant('FINANCES.DOCUMENTS.JUMP_TX_TITLE'));
    return parts.join(' • ');
  }

  clearSearch(): void {
    this.clearHighlightNow();
    this.searchQuery = '';
    this.codeFilter = null;
    this.currentPage = 1;
    this.navService.clearJumpTarget();
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  clearFilter(): void {
    this.clearSearch();
  }

  async exportDocuments(format: 'CSV' | 'PDF'): Promise<void> {
    const year = this.stateService.activeYear;
    const isEn = this.app.currentLanguage === 'en';
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.EXPORTING')
    });
    await loading.present();
    try {
      const rows = await this.financesService.exportDocuments(year, {
        search: this.searchQuery,
        type: this.typeFilter,
        status: this.statusFilter,
        extra: this.extraFilter,
        currency: this.currencyFilter,
        dateFrom: this.dateFrom,
        dateTo: this.dateTo,
        sortOrder: this.sortOrder
      });

      const activeFilters: FinancesExportFilterChip[] = [];
      if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
      if (this.typeFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.TYPE'), value: this.typeFilter });
      if (this.statusFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.STATUS'), value: this.statusFilter });
      if (this.extraFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.FILTER'), value: this.extraFilter });
      if (this.currencyFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.CURRENCY'), value: this.currencyFilter });
      if (this.dateFrom) activeFilters.push({ label: this.translate.instant('COMMON.FROM'), value: this.dateFrom });
      if (this.dateTo) activeFilters.push({ label: this.translate.instant('FINANCES.DATE_TO'), value: this.dateTo });

      const numberLocale = this.app.numberFormatLocale;
      const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
      const calcAsLabel = this.translate.instant('REQUESTS.FIELDS.CALCULATED_AS');
      const rateLabel = this.translate.instant('REQUESTS.FIELDS.EXCHANGE_RATE');
      const isFxDoc = (d: DocumentRecord) => Boolean((d.currency === 'EUR' || d.originalCurrency) && d.exchangeRate);

      let sumGrossPln = 0;
      let sumNetPln = 0;
      for (const r of rows) {
        const gPln = r.originalCurrency ? Number(r.grossAmount) || 0 : (r.currency === 'EUR' && r.exchangeRate ? (Number(r.grossAmount) || 0) * r.exchangeRate : Number(r.grossAmount) || 0);
        const nPln = r.originalCurrency ? Number(r.netAmount) || 0 : (r.currency === 'EUR' && r.exchangeRate ? (Number(r.netAmount) || 0) * r.exchangeRate : Number(r.netAmount) || 0);
        sumGrossPln += gPln;
        sumNetPln += nPln;
      }

      const opts = {
        title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.DOCUMENTS')} (${year})`,
        subtitle: this.app.getAppOrganisation(),
        filenameBase: `documents_${year}`,
        rows,
        activeFilters,
        kpis: [
          { label: this.translate.instant('COMMON.TOTAL'), value: String(rows.length) },
          { label: this.translate.instant('COMMON.GROSS'), value: formatExportAmount(sumGrossPln, 'PLN', numberLocale, numberFormatMode) },
          { label: this.translate.instant('COMMON.NET'), value: formatExportAmount(sumNetPln, 'PLN', numberLocale, numberFormatMode) }
        ],
        csvSettings: this.app.configurations?.csvExportSettings,
        isEn,
        numberFormatMode,
        numberLocale,
        logoUrl: this.app.getOrganisationLogo(),
        columns: [
          {
            header: this.translate.instant('COMMON.NO_LP'),
            value: (_d: DocumentRecord, idx: number = 0) =>
              this.sortOrder === 'asc' ? idx + 1 : rows.length - idx,
            align: 'center' as const,
            nowrap: true,
            decimals: 0
          },
          { header: this.translate.instant('FINANCES.DOCUMENTS.COL_DATE'), value: (d: DocumentRecord) => (d.issuedOn || '').substring(0, 10) },
          { header: this.translate.instant('COMMON.TYPE'), value: (d: DocumentRecord) => d.documentType || '' },
          {
            header: this.translate.instant('FINANCES.DOCUMENTS.COL_DOC'),
            value: (d: DocumentRecord) => d.invoiceNumber || '',
            subValue: (d: DocumentRecord) => (d.ksefNumber ? `KSeF: ${d.ksefNumber}` : '')
          },
          {
            header: this.translate.instant('FINANCES.DOCUMENTS.FIELD_ISSUED_BY'),
            value: (d: DocumentRecord) => (d.documentType === 'REVENUE' ? (d.issuedTo || d.issuedBy) : d.issuedBy) || '',
            subValue: (d: DocumentRecord) => d.notes || ''
          },
          {
            header: this.translate.instant('FINANCES.DOCUMENTS.COL_ALLOC'),
            value: (d: DocumentRecord) =>
              (d.codeAllocations || [])
                .map((a) => `${a.code || a.linkedCode || ''} (${formatExportAmount(Number(a.amount) || 0, d.currency || 'PLN', numberLocale, numberFormatMode)})`)
                .join('; '),
            items: (d: DocumentRecord) =>
              (d.codeAllocations || []).map((a) => ({
                label: a.code || a.linkedCode || '',
                sub: Number(a.amount)
                  ? formatExportAmount(Number(a.amount), d.currency || 'PLN', numberLocale, numberFormatMode)
                  : ''
              }))
          },
          {
            header: this.translate.instant('COMMON.GROSS'),
            value: (d: DocumentRecord) => Number(d.originalCurrency ? (d.originalGrossAmount ?? d.grossAmount) : d.grossAmount) || 0,
            currency: (d: DocumentRecord) => d.originalCurrency || d.currency || 'PLN',
            subValue: (d: DocumentRecord) =>
              isFxDoc(d)
                ? `${calcAsLabel} ${formatExportAmount(d.originalCurrency ? d.grossAmount : (Number(d.grossAmount) || 0) * Number(d.exchangeRate), 'PLN', numberLocale, numberFormatMode)}`
                : '',
            isNumeric: true
          },
          {
            header: this.translate.instant('FINANCES.DOCUMENTS.COL_VAT'),
            value: (d: DocumentRecord) => Number(d.originalCurrency ? (d.originalVatAmount ?? 0) : d.vatAmount) || 0,
            currency: (d: DocumentRecord) => d.originalCurrency || d.currency || 'PLN',
            subValue: (d: DocumentRecord) =>
              isFxDoc(d)
                ? `${calcAsLabel} ${formatExportAmount(d.originalCurrency ? d.vatAmount : (Number(d.vatAmount) || 0) * Number(d.exchangeRate), 'PLN', numberLocale, numberFormatMode)}`
                : '',
            isNumeric: true
          },
          {
            header: this.translate.instant('COMMON.NET'),
            value: (d: DocumentRecord) => Number(d.originalCurrency ? (d.originalNetAmount ?? d.netAmount) : d.netAmount) || 0,
            currency: (d: DocumentRecord) => d.originalCurrency || d.currency || 'PLN',
            subValue: (d: DocumentRecord) =>
              isFxDoc(d)
                ? `${calcAsLabel} ${formatExportAmount(d.originalCurrency ? d.netAmount : (Number(d.netAmount) || 0) * Number(d.exchangeRate), 'PLN', numberLocale, numberFormatMode)}`
                : '',
            isNumeric: true
          },
          {
            header: this.translate.instant('COMMON.CURRENCY'),
            value: (d: DocumentRecord) => d.originalCurrency || d.currency || 'PLN',
            subValue: (d: DocumentRecord) => (isFxDoc(d) ? `${rateLabel}: ${Number(d.exchangeRate).toFixed(4)}` : '')
          },
          { header: this.translate.instant('COMMON.STATUS'), value: (d: DocumentRecord) => d.status || '' }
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

  async toggleDocumentSettled(doc: DocumentRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    doc.status = doc.status === 'SETTLED' ? 'APPROVED' : 'SETTLED';
    try {
      await this.financesService.saveDocument(doc);
      const statusLabel = doc.status === 'SETTLED'
        ? this.translate.instant('FINANCES.DOCUMENTS.STATUS_UPDATED_SETTLED')
        : this.translate.instant('FINANCES.DOCUMENTS.STATUS_UPDATED_PENDING');
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.STATUS_UPDATED', { status: statusLabel }),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.STATUS_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    }
  }
}
