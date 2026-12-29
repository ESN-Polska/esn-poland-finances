import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, LoadingController, AlertController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subject, Subscription, debounceTime, distinctUntilChanged } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { KsefSyncService } from '../../../../services/ksef-sync.service';
import { AppService } from '../../../../app.service';
import {
  DocumentAttachmentItem,
  DocumentCompensationLink,
  DocumentLinkedTransaction,
  DocumentRecord,
  DocumentRelationItem,
  evaluateDocumentReconciliation
} from '@models/accounting-document.model';
import { EntityGrantBadgeSummary, summarizeGrantAllocationsByGrant } from '@models/grant-execution.util';
import { normalizeAmountFilterParam } from '@models/amount-filter.util';
import { AppPermission } from '@models/configurations.model';
import { DocumentEditModalComponent } from '../../modals/document-edit-modal/document-edit-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { CompensationModalComponent } from '../../modals/compensation-modal/compensation-modal.component';
import { DocumentsInboxModalComponent } from '../../modals/documents-inbox-modal/documents-inbox-modal.component';
import { DocumentInboxItem } from '@models/document-inbox.model';
import { DocumentInboxQueueService, InboxDuplicateMatch } from '../../services/document-inbox-queue.service';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  FINANCES_PAGE_SIZE_OPTIONS,
  FinancesDrawerEditor,
  confirmFinancesDrawerContinue,
  confirmInboxDrawerContinue,
  isFinancesDesktopViewport,
  loadSavedFinancesPageSize,
  saveFinancesPageSize,
  scrollActiveFinancesRowIntoView,
  toggleFlaggableEntity
} from '../../utils/finances-drawer.util';
import { formatFinanceAmount } from '../../../../utils/number-utils';

const PAGE_SIZE_STORAGE_KEY = 'finances_docs_page_size';
const LEFT_PANE_STORAGE_KEY = 'finances_docs_left_pane_mode';
const ALLOWED_PAGE_SIZES = FINANCES_PAGE_SIZE_OPTIONS;

@Component({
  selector: 'app-documents-subtab',
  templateUrl: './documents-subtab.component.html',
  styleUrls: ['./documents-subtab.component.scss']
})
export class DocumentsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild('tableCard', { read: ElementRef }) tableCardRef?: ElementRef<HTMLElement>;
  @ViewChild(DocumentEditModalComponent) drawerEditorRef?: DocumentEditModalComponent;
  @ViewChild(CompensationModalComponent) drawerCompRef?: CompensationModalComponent;
  @ViewChild(DocumentsInboxModalComponent) drawerInboxRef?: DocumentsInboxModalComponent;

  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  public ksefSyncService = inject(KsefSyncService);
  public inboxQueueService = inject(DocumentInboxQueueService);
  public app = inject(AppService);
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

  // Desktop split-workspace drawer state
  desktopDrawerMode: 'DOC_EDIT' | 'COMPENSATIONS' | 'INBOX' | 'INBOX_REVIEW' | null = null;
  desktopActiveDoc?: DocumentRecord;
  desktopActiveAttachments: DocumentAttachmentItem[] = [];
  desktopLeftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  desktopCompInitialId?: string;
  desktopCompPreselectedDoc?: DocumentRecord;
  desktopCompNonce: number = 0;
  desktopCompReturnDocId?: string;
  desktopCompReturnHadExternalChanges: boolean = false;
  desktopActiveInboxItem?: DocumentInboxItem;
  desktopInboxItems: DocumentInboxItem[] = [];
  inboxPendingCount: number = 0;
  desktopDocHistory: Array<{ docId: string; year?: number }> = [];

  get isDesktopWorkspaceOpen(): boolean {
    return Boolean(this.desktopDrawerMode);
  }

  private get activeDesktopDrawerEditor(): FinancesDrawerEditor | undefined {
    if (this.desktopDrawerMode === 'DOC_EDIT' || this.desktopDrawerMode === 'INBOX_REVIEW') {
      return this.drawerEditorRef;
    }
    if (this.desktopDrawerMode === 'COMPENSATIONS') return this.drawerCompRef;
    if (this.desktopDrawerMode === 'INBOX') return this.drawerInboxRef;
    return undefined;
  }

  currentPage: number = 1;
  pageSize: number = this.loadSavedPageSize();
  totalItems: number = 0;
  totalAllItems: number = 0;
  totalPages: number = 1;

  searchQuery: string = '';

  get syncingKsef(): boolean {
    return this.ksefSyncService.isSyncing;
  }
  typeFilter: 'ALL' | 'COST' | 'REVENUE' = 'ALL';
  statusFilter: 'ALL' | 'UNPAID' | 'UNPAID_WITH_DEADLINE' | 'OVERDUE' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY' = 'ALL';
  extraFilter: 'ALL' | 'NEEDS_CODING' | 'KSEF' | 'MANUAL' = 'ALL';
  currencyFilter: 'ALL' | 'PLN' | 'EUR' = 'ALL';
  flaggedOnly: boolean = false;
  dateFrom: string = '';
  dateTo: string = '';
  amountFrom: string = '';
  amountTo: string = '';
  sortOrder: 'desc' | 'asc' = 'desc';
  highlightedDocId: string | null = null;
  codeFilter: string | null = null;
  togglingFlagIds = new Set<string>();

  private advanceNumberById = new Map<string, string>();
  private advancesLoadedYear: number | null = null;
  private delegationNumberById = new Map<string, string>();
  private delegationsLoadedYear: number | null = null;
  private pendingTargetId: string | null = null;
  private pendingOpenTargetId: string | null = null;
  private relatedDocJumpSeq = 0;
  private skipNextYearChangeDrawerReset = false;
  private skipNextYearChangeLoad = false;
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
    if (this.canEdit) {
      this.ksefSyncService.refreshStatus().catch(() => {});
    }

    const updatePendingCount = () => {
      const items = this.inboxQueueService.items$.value || [];
      const activeUps = (this.inboxQueueService.transientUploads$.value || []).filter((u) => u.phase !== 'ERROR');
      this.desktopInboxItems = items;
      this.inboxPendingCount = items.length + activeUps.length;
    };
    this.subs.push(
      this.inboxQueueService.items$.subscribe(() => updatePendingCount()),
      this.inboxQueueService.transientUploads$.subscribe(() => updatePendingCount())
    );
    void this.inboxQueueService
      .loadInbox(false, {
        resumePendingOcr: this.canEdit,
        fallbackYear: this.stateService.activeYear
      })
      .catch(() => {});

    this.restoreViewState(this.stateService.activeYear);

    const snapParams = this.route.snapshot.queryParams;
    if (snapParams['code']) {
      this.codeFilter = snapParams['code'];
      this.searchQuery = snapParams['code'];
      this.currentPage = 1;
      this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    }
    if (snapParams['targetId']) {
      this.pendingTargetId = snapParams['targetId'];
      this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    }

    this.subs.push(
      this.financesService.compensationsChanged$.subscribe(() => {
        if (!this.initialLoading && this.stateService.activeYear) {
          void this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
        }
      })
    );

    this.subs.push(
      this.searchSubject.pipe(debounceTime(300), distinctUntilChanged()).subscribe(() => {
        this.currentPage = 1;
        this.saveViewState();
        this.loadDocumentsPage(this.stateService.activeYear);
      })
    );

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'DOCUMENTS') {
          this.stateService.cancelPendingScrollRestore('DOCUMENTS');
          if (target.filters) {
            const f = target.filters;
            this.codeFilter = null;
            this.searchQuery = '';
            this.typeFilter = (f['typeFilter'] || 'ALL') as any;
            this.statusFilter = (f['statusFilter'] || 'ALL') as any;
            this.extraFilter = (f['extraFilter'] || 'ALL') as any;
            this.currencyFilter = (f['currencyFilter'] || 'ALL') as any;
            this.flaggedOnly = Boolean(f['flaggedOnly']);
            this.dateFrom = f['dateFrom'] || '';
            this.dateTo = f['dateTo'] || '';
            this.clearAmountDebounce();
            this.amountFrom = f['amountFrom'] || '';
            this.amountTo = f['amountTo'] || '';
            this.currentPage = 1;
          }
          if (target.code) {
            this.codeFilter = target.code;
            this.searchQuery = target.code;
            this.currentPage = 1;
          }
          let shouldOpenImmediately = false;
          if (target.targetId) {
            this.pendingTargetId = target.targetId;
            if (target.openEditor) {
              this.pendingOpenTargetId = target.targetId;
              shouldOpenImmediately = true;
            } else if (this.isDesktopWorkspaceOpen && this.desktopActiveDoc?.id !== target.targetId) {
              if (!this.activeDesktopDrawerEditor?.hasUnsavedChanges()) {
                this.pendingOpenTargetId = target.targetId;
                shouldOpenImmediately = true;
              } else {
                this.closeDesktopWorkspace();
              }
            }
          }
          const targetYear = target.year || this.stateService.activeYear;
          this.saveViewState(targetYear);
          if (shouldOpenImmediately && target.targetId && this.isDesktopViewport) {
            void this.fastOpenTargetDocument(target.targetId, targetYear);
          }
          if (this.activeLoadedYear !== null) {
            this.loadDocumentsPage(targetYear);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'DOCUMENTS',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.initialLoading || this.isFetchingPage,
      canSilentReload: () => !this.isDesktopWorkspaceOpen || !this.activeDesktopDrawerEditor?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
        }
        this.activeLoadedYear = year;
        if (prevYear !== null) {
          if (this.skipNextYearChangeDrawerReset) {
            this.skipNextYearChangeDrawerReset = false;
          } else {
            this.closeDesktopWorkspace();
          }
          this.clearAmountDebounce();
          this.restoreViewState(year, { resetIfUnset: true });
          this.documents = [];
          this.initialLoading = true;
          this.advanceNumberById.clear();
          this.advancesLoadedYear = null;
          this.delegationNumberById.clear();
          this.delegationsLoadedYear = null;
        }
      },
      load: (year) => {
        if (this.skipNextYearChangeLoad) {
          this.skipNextYearChangeLoad = false;
          return;
        }
        return this.loadDocumentsPage(year);
      }
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.ksefSyncService.syncCompleted$.subscribe((summary) => {
        if (summary && (summary.createdCount > 0 || summary.updatedCount > 0)) {
          this.financesService.invalidateDocumentsCache(this.stateService.activeYear);
          if (this.stateService.activeSubtab === 'DOCUMENTS') {
            this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
            if (this.inboxQueueService.duplicateCheckDocs$.value.length > 0) {
              void this.inboxQueueService.ensureDuplicateCheckDocs(this.stateService.activeYear, { forceRefresh: true });
            }
          }
        }
      })
    );

    this.subs.push(
      this.route.queryParams.subscribe((params) => {
        if (this.stateService.activeSubtab !== 'DOCUMENTS') return;
        const code = params['code'] || null;
        if (code && code !== this.codeFilter) {
          this.codeFilter = code;
          this.searchQuery = code;
          this.currentPage = 1;
          this.stateService.cancelPendingScrollRestore('DOCUMENTS');
          this.saveViewState();
          this.loadDocumentsPage(this.stateService.activeYear);
        } else if (!code && this.codeFilter) {
          this.codeFilter = null;
          this.searchQuery = '';
          this.currentPage = 1;
          this.saveViewState();
          this.loadDocumentsPage(this.stateService.activeYear);
        }
      })
    );

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (ev.kind === 'DOCUMENT') {
          if (this.desktopCompReturnDocId === ev.id) {
            this.desktopCompReturnDocId = undefined;
          }
          if (this.desktopDrawerMode === 'DOC_EDIT' && this.desktopActiveDoc?.id === ev.id) {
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
    this.clearAmountDebounce();
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('DOCUMENTS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.page !== undefined) this.currentPage = saved.page;
    else if (reset) this.currentPage = 1;

    if (saved.pageSize !== undefined) this.pageSize = saved.pageSize;

    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) {
      this.searchQuery = '';
      this.codeFilter = null;
    }

    if (saved.sortOrder !== undefined) this.sortOrder = saved.sortOrder;
    else if (reset) this.sortOrder = 'desc';

    const f = saved.filters || {};
    if (f['typeFilter'] !== undefined) this.typeFilter = f['typeFilter'] as 'ALL' | 'COST' | 'REVENUE';
    else if (reset) this.typeFilter = 'ALL';

    if (f['statusFilter'] !== undefined) {
      this.statusFilter = f['statusFilter'] as 'ALL' | 'UNPAID' | 'UNPAID_WITH_DEADLINE' | 'OVERDUE' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY';
    } else if (reset) {
      this.statusFilter = 'ALL';
    }

    if (f['extraFilter'] !== undefined) {
      this.extraFilter = f['extraFilter'] as 'ALL' | 'NEEDS_CODING' | 'KSEF' | 'MANUAL';
    } else if (reset) {
      this.extraFilter = 'ALL';
    }

    if (f['currencyFilter'] !== undefined) this.currencyFilter = f['currencyFilter'] as 'ALL' | 'PLN' | 'EUR';
    else if (reset) this.currencyFilter = 'ALL';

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
      'DOCUMENTS',
      {
        page: this.currentPage,
        pageSize: this.pageSize,
        searchQuery: this.searchQuery,
        sortOrder: this.sortOrder,
        filters: {
          typeFilter: this.typeFilter,
          statusFilter: this.statusFilter,
          extraFilter: this.extraFilter,
          currencyFilter: this.currencyFilter,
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

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('DOCUMENTS');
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
    const epochSnapshot = this.financesService.getDomainEpoch('DOCUMENTS');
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
          flaggedOnly: this.flaggedOnly,
          dateFrom: this.dateFrom,
          dateTo: this.dateTo,
          amountFrom: this.amountFrom,
          amountTo: this.amountTo,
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
          this.flaggedOnly ||
          Boolean(this.dateFrom) ||
          Boolean(this.dateTo) ||
          Boolean(this.amountFrom.trim()) ||
          Boolean(this.amountTo.trim()) ||
          Boolean(this.searchQuery.trim());
        if (hasFilters) {
          this.typeFilter = 'ALL';
          this.statusFilter = 'ALL';
          this.extraFilter = 'ALL';
          this.currencyFilter = 'ALL';
          this.flaggedOnly = false;
          this.dateFrom = '';
          this.dateTo = '';
          this.clearAmountDebounce();
          this.amountFrom = '';
          this.amountTo = '';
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
      if (
        this.isDesktopWorkspaceOpen &&
        this.desktopDrawerMode === 'DOC_EDIT' &&
        this.desktopActiveDoc?.id &&
        !this.activeDesktopDrawerEditor?.hasUnsavedChanges()
      ) {
        const refreshed = this.documents.find((d) => d.id === this.desktopActiveDoc!.id);
        if (refreshed) {
          this.desktopActiveDoc = refreshed;
          this.desktopActiveAttachments = [...(refreshed.attachments || [])];
        }
      }
      this.totalItems = res.total;
      this.totalAllItems = res.unfilteredTotal ?? res.total;
      this.totalPages = res.totalPages;
      this.currentPage = res.page;
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);

      const neededAdvanceIds = this.documents
        .filter((d) => d.paymentOrigin === 'ADVANCE')
        .map((d) => d.advanceId || d.linkedAdvanceId)
        .filter((id): id is string => Boolean(id));
      const hasMissingAdvance = neededAdvanceIds.some((id) => !this.advanceNumberById.has(id));
      if (neededAdvanceIds.length > 0 && (this.advancesLoadedYear !== year || options?.forceRefresh || hasMissingAdvance)) {
        this.loadAdvanceNumbers(year, seq);
      }

      const neededDelegationIds = this.documents
        .filter((d) => d.paymentOrigin === 'DELEGATION')
        .map((d) => d.delegationId || d.linkedDelegationId)
        .filter((id): id is string => Boolean(id));
      const hasMissingDelegation = neededDelegationIds.some((id) => !this.delegationNumberById.has(id));
      if (
        neededDelegationIds.length > 0 &&
        (this.delegationsLoadedYear !== year || options?.forceRefresh || hasMissingDelegation)
      ) {
        this.loadDelegationNumbers(year, seq);
      }

      if (targetId) {
        this.scrollToHighlightedRow(targetId);
        if (this.pendingOpenTargetId === targetId) {
          this.pendingOpenTargetId = null;
          if (!this.isDesktopWorkspaceOpen || this.desktopActiveDoc?.id !== targetId) {
            const targetDoc = this.documents.find((d) => d.id === targetId);
            if (targetDoc) {
              void this.openEditDocumentModal(targetDoc, { skipUnsavedCheck: true });
            }
          }
        }
      }
    } catch (err: any) {
      if (seq === this.requestSeq) {
        console.error('Failed to load documents', err);
      }
    } finally {
      if (seq === this.requestSeq) {
        this.initialLoading = false;
        this.isFetchingPage = false;
        if (targetId || this.highlightedDocId) {
          this.stateService.cancelPendingScrollRestore('DOCUMENTS');
        } else {
          this.stateService.notifyContentRendered('DOCUMENTS', year);
        }
      }
    }
  }

  private scrollToHighlightedRow(docId: string): void {
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDocId = null;
    scrollActiveFinancesRowIntoView(`doc-${docId}`, 'smooth', 100, () => {
      this.highlightedDocId = docId;
      this.scheduleClearHighlight();
    });
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDocId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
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
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.searchQuery = value;
    if (!value.trim() && this.codeFilter) {
      this.codeFilter = null;
    }
    this.searchSubject.next(value);
  }

  onFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.currentPage = 1;
    this.saveViewState();
    this.loadDocumentsPage(this.stateService.activeYear);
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
        this.typeFilter !== 'ALL' ||
        this.statusFilter !== 'ALL' ||
        this.extraFilter !== 'ALL' ||
        this.currencyFilter !== 'ALL' ||
        this.flaggedOnly ||
        this.dateFrom ||
        this.dateTo ||
        this.amountFrom.trim() ||
        this.amountTo.trim() ||
        this.codeFilter
    );
  }

  resetFilters(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.searchQuery = '';
    this.typeFilter = 'ALL';
    this.statusFilter = 'ALL';
    this.extraFilter = 'ALL';
    this.currencyFilter = 'ALL';
    this.flaggedOnly = false;
    this.dateFrom = '';
    this.dateTo = '';
    this.clearAmountDebounce();
    this.amountFrom = '';
    this.amountTo = '';
    this.codeFilter = null;
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  private async fastOpenTargetDocument(docId: string, targetYear: number): Promise<void> {
    if (!docId || !this.isDesktopViewport) return;
    if (this.desktopDrawerMode === 'DOC_EDIT' && this.desktopActiveDoc?.id === docId) {
      this.pendingOpenTargetId = null;
      return;
    }

    if (this.activeLoadedYear === targetYear) {
      const localDoc = this.documents.find((d) => d.id === docId);
      if (localDoc) {
        this.pendingOpenTargetId = null;
        await this.openEditDocumentModal(localDoc, { skipUnsavedCheck: true });
        return;
      }
    }

    const seq = ++this.relatedDocJumpSeq;
    const freshDoc = await this.financesService.getDocumentById(docId).catch(() => null);
    if (seq !== this.relatedDocJumpSeq || !freshDoc) return;

    this.pendingOpenTargetId = null;
    await this.openEditDocumentModal(freshDoc, { skipUnsavedCheck: true });
  }

  async toggleDocumentFlag(doc: DocumentRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived || !doc?.id || this.togglingFlagIds.has(doc.id)) return;
    this.togglingFlagIds.add(doc.id);
    try {
      await toggleFlaggableEntity({
        entity: doc,
        persist: (nextFlagged) =>
          this.financesService.setDocumentFlag(doc.id, nextFlagged, doc.year || this.stateService.activeYear),
        toastCtrl: this.toastCtrl,
        translate: this.translate,
        onSuccess: (nextFlagged) => {
          this.onDesktopDocFlagChanged(doc, nextFlagged);
        }
      });
    } finally {
      this.togglingFlagIds.delete(doc.id);
    }
  }

  onDesktopDocFlagChanged(doc: DocumentRecord, nextFlagged: boolean = Boolean(doc.isFlagged)): void {
    const localDoc = this.documents.find((d) => d.id === doc.id);
    if (localDoc && localDoc !== doc) {
      localDoc.isFlagged = nextFlagged;
    }
    if (this.desktopActiveDoc?.id === doc.id && this.desktopActiveDoc !== doc) {
      this.desktopActiveDoc.isFlagged = nextFlagged;
    }
    if (this.flaggedOnly && !nextFlagged) {
      void this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  clearDateFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
    this.saveViewState();
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  private clearAmountDebounce(): void {
    if (this.amountFilterDebounceTimer) {
      clearTimeout(this.amountFilterDebounceTimer);
      this.amountFilterDebounceTimer = undefined;
    }
  }

  onAmountFilterChange(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.saveViewState();
    this.clearAmountDebounce();
    this.amountFilterDebounceTimer = setTimeout(() => {
      this.amountFilterDebounceTimer = undefined;
      this.currentPage = 1;
      this.loadDocumentsPage(this.stateService.activeYear);
    }, 350);
  }

  applyAmountFilterImmediately(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.clearAmountDebounce();
    this.currentPage = 1;
    this.saveViewState();
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  clearAmountFilter(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.clearAmountDebounce();
    this.amountFrom = '';
    this.amountTo = '';
    this.currentPage = 1;
    this.saveViewState();
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  onPageChange(page: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.currentPage = page;
    this.saveViewState();
    this.loadDocumentsPage(this.stateService.activeYear);
    this.tableCardRef?.nativeElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  onPageSizeChange(size: number): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.pageSize = size;
    this.savePageSize(size);
    this.currentPage = 1;
    this.saveViewState();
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
      const advances = await this.financesService.getAdvances(year, { summaryOnly: true });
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

  getDelegationNumber(delegationId?: string): string {
    if (!delegationId) return '';
    return this.delegationNumberById.get(delegationId) || '';
  }

  private async loadDelegationNumbers(year: number, seq: number): Promise<void> {
    try {
      const delegations = await this.financesService.getDelegations(year, { skipSign: true });
      if (seq !== this.requestSeq) return;
      this.delegationsLoadedYear = year;
      for (const del of delegations) {
        if (del.id && del.sequenceNumber) {
          this.delegationNumberById.set(del.id, del.sequenceNumber);
        }
      }
    } catch {
      // Non-fatal: chip still shows generic label if delegation lookup fails
    }
  }

  isDocDiscrepancy(d: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(d, this.isGrossCalculationMode).status === 'DISCREPANCY';
  }

  isDocPaid(d: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(d, this.isGrossCalculationMode).status === 'PAID';
  }

  isDocPartiallyPaid(d: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(d, this.isGrossCalculationMode).status === 'PARTIALLY_PAID';
  }

  isDocUnpaid(d: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(d, this.isGrossCalculationMode).status === 'UNPAID';
  }

  isDueDateOverdue(deadline?: string): boolean {
    const clean = (deadline || '').trim().substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    return clean < today;
  }

  getDocDiscrepancyTooltip(d: DocumentRecord): string {
    const summary = evaluateDocumentReconciliation(d, this.isGrossCalculationMode);
    if (summary.status !== 'DISCREPANCY') return '';
    const currency = d.currency || 'PLN';
    const reasons: string[] = [];
    if (summary.paymentDiscrepancy) {
      reasons.push(
        this.translate.instant('FINANCES.DOCUMENTS.DISCREPANCY_PAYMENT_HINT', {
          paid: summary.paidAmount.toFixed(2),
          gross: summary.effectiveGrossAmount.toFixed(2),
          currency
        })
      );
    }
    if (summary.missingAllocationOnSettledPayment) {
      reasons.push(this.translate.instant('FINANCES.DOCUMENTS.DISCREPANCY_NO_ALLOC_HINT'));
    } else if (summary.allocationDiscrepancy) {
      reasons.push(
        this.translate.instant('FINANCES.DOCUMENTS.DISCREPANCY_ALLOC_HINT', {
          allocated: summary.allocatedTotal.toFixed(2),
          target: summary.targetAllocationTotal.toFixed(2),
          delta: summary.allocationDelta.toFixed(2),
          currency
        })
      );
    }
    return reasons.join(' • ');
  }

  isDocCorrection(doc: DocumentRecord): boolean {
    return (
      String(doc.ksefInvoiceType || '').toUpperCase().startsWith('KOR') ||
      Number(doc.grossAmount) < 0 ||
      (doc.documentRelations || []).some((r) => r.role === 'CORRECTION_OF')
    );
  }

  getDocEffectiveGross(doc: DocumentRecord): number {
    return doc.correctionGroupId && (doc.correctionGroupMembers?.length || 0) > 1 && doc.groupTargetGrossAmount !== undefined
      ? doc.groupTargetGrossAmount
      : doc.grossAmount;
  }

  getDocEffectivePaid(doc: DocumentRecord): number {
    return doc.correctionGroupId && (doc.correctionGroupMembers?.length || 0) > 1 && doc.groupNetPaidAmount !== undefined
      ? doc.groupNetPaidAmount
      : doc.paidAmount;
  }

  hasAnyLinkInCol(doc: DocumentRecord): boolean {
    return Boolean(
      (doc.paymentOrigin === 'ADVANCE' && (doc.advanceId || doc.linkedAdvanceId)) ||
      (doc.paymentOrigin === 'DELEGATION' && (doc.delegationId || doc.linkedDelegationId)) ||
      (doc.linkedTransactions?.length || 0) > 0 ||
      (doc.linkedCompensations?.length || 0) > 0 ||
      this.getPrimaryCorrectionPillTarget(doc) ||
      this.getReferenceRelations(doc).length > 0 ||
      this.getGrantBadges(doc).length > 0
    );
  }

  getGrantBadges(doc: DocumentRecord): EntityGrantBadgeSummary[] {
    if (!this.stateService.canAccessSubtab('GRANTS')) return [];
    return summarizeGrantAllocationsByGrant(doc.grantAllocations);
  }

  getPrimaryCorrectionPillTarget(doc: DocumentRecord): { docId: string; invoiceNumber: string; year?: number } | null {
    const members = doc.correctionGroupMembers || [];
    if (members.length > 1) {
      const otherRoot = members.find((m) => m.role === 'ROOT' && m.docId !== doc.id);
      if (otherRoot) {
        return { docId: otherRoot.docId, invoiceNumber: otherRoot.invoiceNumber, year: otherRoot.year };
      }
      const otherMember = members.find((m) => m.docId !== doc.id);
      if (otherMember) {
        return { docId: otherMember.docId, invoiceNumber: otherMember.invoiceNumber, year: otherMember.year };
      }
    }
    const directCorr = (doc.documentRelations || []).find((r) => r.role === 'CORRECTION_OF' || r.role === 'CORRECTED_BY');
    if (directCorr) {
      return {
        docId: directCorr.targetDocId,
        invoiceNumber: directCorr.targetInvoiceNumber || directCorr.targetDocId,
        year: directCorr.targetYear
      };
    }
    return null;
  }

  getReferenceRelations(doc: DocumentRecord): DocumentRelationItem[] {
    return (doc.documentRelations || []).filter((r) => r.role === 'REFERENCE');
  }

  getCorrectionPillLabel(doc: DocumentRecord, target: { invoiceNumber: string }): string {
    const count = doc.correctionGroupMembers?.length || 0;
    if (count > 2) {
      return this.translate.instant('FINANCES.DOCUMENTS.CORR_GROUP_SHORT_PILL', { count });
    }
    const isCorr = this.isDocCorrection(doc);
    return this.translate.instant(
      isCorr ? 'FINANCES.DOCUMENTS.CORR_PILL_TO' : 'FINANCES.DOCUMENTS.CORR_PILL_BY',
      { num: target.invoiceNumber }
    );
  }

  getCorrectionGroupTooltip(doc: DocumentRecord): string {
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const members = doc.correctionGroupMembers || [];
    if (members.length > 1) {
      return members
        .map((m) => `${m.invoiceNumber}: ${formatFinanceAmount(Number(m.grossAmount) || 0, mode, { currency: m.currency || 'PLN' })}`)
        .join(' • ');
    }
    return (doc.documentRelations || [])
      .filter((r) => r.role !== 'REFERENCE')
      .map((r) => r.targetInvoiceNumber || r.targetDocId)
      .join(', ');
  }

  getCompensationPillLabel(comp: DocumentCompensationLink): string {
    const docs = (comp.counterpartyDocNumbers || []).filter(Boolean);
    if (docs.length === 1) {
      return docs[0];
    }
    if (docs.length > 1) {
      return `${docs[0]} (+${docs.length - 1})`;
    }
    return this.translate.instant('FINANCES.COMPENSATIONS.PILL_FALLBACK');
  }

  getCompensationPillTooltip(comp: DocumentCompensationLink, currency?: string): string {
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const curr = currency || 'PLN';
    const counter = (comp.counterpartyDocNumbers || []).filter(Boolean).join(', ');
    const amtStr = formatFinanceAmount(Number(comp.amount), mode, { currency: curr });
    return counter ? `↔ ${counter} • ${amtStr}` : amtStr;
  }

  getDocCorrectionStatusHint(doc: DocumentRecord): string {
    if (!doc.correctionGroupId || (doc.correctionGroupMembers?.length || 0) <= 1) return '';
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const target = Number(doc.groupTargetGrossAmount) || 0;
    const curr = doc.currency || 'PLN';
    if (Math.abs(target) <= 0.005) {
      return this.translate.instant('FINANCES.DOCUMENTS.HINT_CORRECTED_TO_ZERO');
    }
    return this.translate.instant('FINANCES.DOCUMENTS.HINT_AFTER_CORRECTION', {
      amount: formatFinanceAmount(target, mode),
      currency: curr
    });
  }

  getDocCompensationStatusHint(doc: DocumentRecord): string {
    const compAmt = Number(doc.compensatedAmount) || 0;
    if (compAmt <= 0.005) return '';
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const curr = doc.currency || 'PLN';
    const rem = Math.max(0, Math.round((this.getDocEffectiveGross(doc) - this.getDocEffectivePaid(doc)) * 100) / 100);
    if (rem <= 0.01) {
      return this.translate.instant('FINANCES.DOCUMENTS.HINT_COMPENSATED_FULL', {
        comp: formatFinanceAmount(compAmt, mode),
        currency: curr
      });
    }
    return this.translate.instant('FINANCES.DOCUMENTS.HINT_COMPENSATED_PARTIAL', {
      comp: formatFinanceAmount(compAmt, mode),
      rem: formatFinanceAmount(rem, mode),
      currency: curr
    });
  }

  getSettlementChargesTooltip(doc: DocumentRecord): string {
    const items = doc.settlementCharges || [];
    if (items.length === 0) return '';
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const curr = doc.currency || 'PLN';
    return items
      .map((sc) => {
        const rawAmt = Number(sc.amount) || 0;
        const signedAmt = sc.kind === 'DEDUCTION' && rawAmt > 0 ? -rawAmt : rawAmt;
        return `${formatFinanceAmount(signedAmt, mode, { currency: curr, forceSign: true })}${sc.reason ? ` (${sc.reason})` : ''}`;
      })
      .join(' • ');
  }

  async openCompensationsModal(initialCompensationId?: string): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        if (
          this.desktopDrawerMode === 'COMPENSATIONS' &&
          !initialCompensationId &&
          this.drawerCompRef?.viewMode === 'LIST'
        ) {
          return;
        }
        const canContinue = await this.confirmDesktopContinue();
        if (!canContinue) return;
      }
      this.desktopCompReturnDocId = undefined;
      this.desktopCompReturnHadExternalChanges = false;
      this.desktopCompInitialId = initialCompensationId;
      this.desktopCompPreselectedDoc = undefined;
      this.desktopActiveDoc = undefined;
      this.desktopActiveAttachments = [];
      this.desktopLeftPaneMode = 'TABLE';
      this.desktopCompNonce++;
      this.desktopDrawerMode = 'COMPENSATIONS';
      this.clearHighlightNow();
      return;
    }

    const modal = await this.modalCtrl.create({
      component: CompensationModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        ...(initialCompensationId ? { initialCompensationId } : {})
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.changed) {
      await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
    if (data?.jumpToDoc?.docId) {
      this.navService.jumpToDocument(data.jumpToDoc.docId, data.jumpToDoc.year || this.stateService.activeYear, {
        openEditor: true
      });
    }
  }

  openCompensationById(compId: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!compId) return;
    void this.openCompensationsModal(compId);
  }

  async jumpToDocument(docId: string, docYear?: number, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!docId) return;
    if (this.isDesktopWorkspaceOpen) {
      await this.openRelatedOrTargetDocument(docId, docYear);
      return;
    }
    this.navService.jumpToDocument(docId, docYear || this.stateService.activeYear);
  }

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get activeDesktopIndex(): number {
    if (!this.desktopActiveDoc?.id) return -1;
    return this.documents.findIndex((d) => d.id === this.desktopActiveDoc?.id);
  }

  get hasPrevDesktopDoc(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopDoc(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.documents.length - 1;
  }

  private clearDesktopCompState(): void {
    this.desktopCompInitialId = undefined;
    this.desktopCompPreselectedDoc = undefined;
    this.desktopCompReturnDocId = undefined;
    this.desktopCompReturnHadExternalChanges = false;
  }

  private clearDesktopInboxReviewState(): void {
    this.desktopActiveInboxItem = undefined;
  }

  private closeDesktopWorkspace(): void {
    this.desktopDrawerMode = null;
    this.desktopActiveDoc = undefined;
    this.desktopActiveAttachments = [];
    this.desktopDocHistory = [];
    this.clearDesktopCompState();
    this.clearDesktopInboxReviewState();
    this.clearHighlightNow();
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.activeDesktopDrawerEditor?.hasUnsavedChanges()) {
      this.closeDesktopWorkspace();
    }
  }

  private getSavedLeftPaneMode(): 'TABLE' | 'PREVIEW' | null {
    try {
      const val = localStorage.getItem(LEFT_PANE_STORAGE_KEY);
      if (val === 'TABLE' || val === 'PREVIEW') return val;
    } catch {
      // Ignore storage access errors
    }
    return null;
  }

  private saveLeftPaneMode(mode: 'TABLE' | 'PREVIEW'): void {
    try {
      localStorage.setItem(LEFT_PANE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage access errors
    }
  }

  onLeftPaneModeChange(mode: 'TABLE' | 'PREVIEW'): void {
    this.desktopLeftPaneMode = mode;
    this.saveLeftPaneMode(mode);
    if (mode === 'TABLE' && this.desktopActiveDoc?.id) {
      scrollActiveFinancesRowIntoView(`doc-${this.desktopActiveDoc.id}`, 'auto', 50);
    }
  }

  async onPreviewUploadRequested(file: File): Promise<void> {
    if (this.drawerEditorRef) {
      await this.drawerEditorRef.uploadAttachmentFile(file);
    }
  }

  private confirmDesktopContinue(): Promise<boolean> {
    if (this.desktopDrawerMode === 'INBOX_REVIEW') {
      return confirmInboxDrawerContinue(this.alertCtrl, this.translate, this.activeDesktopDrawerEditor);
    }
    return confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.activeDesktopDrawerEditor);
  }

  public get desktopPreviewLabel(): string {
    if (this.desktopDrawerMode === 'INBOX_REVIEW' && this.desktopActiveInboxItem) {
      return (
        this.desktopActiveInboxItem.draftFields?.invoiceNumber ||
        this.desktopActiveInboxItem.attachment?.fileName ||
        ''
      );
    }
    return this.desktopActiveDoc?.invoiceNumber || this.desktopActiveDoc?.ksefNumber || '';
  }

  public get reviewableInboxItems(): DocumentInboxItem[] {
    return (this.desktopInboxItems || []).filter(
      (i) => i.status !== 'OCR_PENDING' || !this.inboxQueueService.isPendingInOcrPipeline(i.id)
    );
  }

  public get desktopInboxIndex(): number {
    if (!this.desktopActiveInboxItem?.id) return -1;
    return this.reviewableInboxItems.findIndex((i) => i.id === this.desktopActiveInboxItem?.id);
  }

  public get desktopInboxHasPrev(): boolean {
    return this.desktopInboxIndex > 0;
  }

  public get desktopInboxHasNext(): boolean {
    const idx = this.desktopInboxIndex;
    return idx >= 0 && idx < this.reviewableInboxItems.length - 1;
  }

  public get desktopActiveInboxDuplicate(): InboxDuplicateMatch | null {
    if (!this.desktopActiveInboxItem) return null;
    const pool = this.inboxQueueService.getDuplicatePoolWithSeed(this.documents);
    return this.inboxQueueService.findDuplicateMatch(this.desktopActiveInboxItem, pool);
  }

  async openInboxModal(): Promise<void> {
    void this.inboxQueueService.ensureDuplicateCheckDocs(this.stateService.activeYear, { seedDocs: this.documents });
    if (this.isDesktopViewport) {
      if (this.desktopDrawerMode === 'INBOX') return;
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await this.confirmDesktopContinue();
        if (!canContinue) return;
      }
      this.clearDesktopCompState();
      this.clearDesktopInboxReviewState();
      this.desktopActiveDoc = undefined;
      this.desktopActiveAttachments = [];
      this.desktopLeftPaneMode = 'TABLE';
      this.desktopDrawerMode = 'INBOX';
      this.clearHighlightNow();
      return;
    }

    const modal = await this.modalCtrl.create({
      component: DocumentsInboxModalComponent,
      componentProps: {
        activeYear: this.stateService.activeYear,
        canEdit: this.canEdit,
        knownDocuments: this.documents
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.action === 'REVIEW' && data?.item) {
      await this.openInboxReviewMobileModal(data.item);
    }
  }

  onStartInboxReviewFromDrawer(item: DocumentInboxItem): void {
    if (!item) return;
    void this.inboxQueueService.ensureDuplicateCheckDocs(this.stateService.activeYear, { seedDocs: this.documents });
    this.clearDesktopCompState();
    this.desktopActiveDoc = undefined;
    this.desktopActiveInboxItem = item;
    this.desktopActiveAttachments = item.attachment ? [{ ...item.attachment }] : [];
    this.desktopLeftPaneMode = 'PREVIEW';
    this.desktopDrawerMode = 'INBOX_REVIEW';
  }

  async onBackToInboxListFromEditor(): Promise<void> {
    const canContinue = await this.confirmDesktopContinue();
    if (!canContinue) return;
    this.clearDesktopInboxReviewState();
    this.desktopActiveAttachments = [];
    this.desktopLeftPaneMode = 'TABLE';
    this.desktopDrawerMode = 'INBOX';
  }

  async onNavigateInboxFromEditor(dir: 'PREV' | 'NEXT'): Promise<void> {
    const list = this.reviewableInboxItems;
    const idx = this.desktopInboxIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    const canContinue = await this.confirmDesktopContinue();
    if (!canContinue) return;
    this.onStartInboxReviewFromDrawer(list[nextIdx]);
  }

  onSaveInboxDraftFromEditor(savedItem: DocumentInboxItem): void {
    this.desktopActiveInboxItem = savedItem;
  }

  async onRemoveInboxItemFromEditor(): Promise<void> {
    const target = this.desktopActiveInboxItem;
    if (!target?.id || !this.canEdit) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.INBOX.REMOVE_BTN'),
      message: this.translate.instant('FINANCES.INBOX.DELETE_CONFIRM', {
        name: target.attachment?.fileName || target.draftFields?.invoiceNumber || ''
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            await this.advanceOrReturnAfterInboxAction(target.id, true, true);
          }
        }
      ]
    });
    await alert.present();
  }

  private async advanceOrReturnAfterInboxAction(
    removedId: string,
    showAllDoneToast: boolean = false,
    deleteAttachment: boolean = false
  ): Promise<void> {
    const prevList = this.reviewableInboxItems;
    const prevIdx = prevList.findIndex((i) => i.id === removedId);
    await this.inboxQueueService.removeItem(removedId, { deleteAttachment });
    const remaining = this.reviewableInboxItems;
    if (remaining.length > 0) {
      const nextItem = remaining[Math.min(Math.max(0, prevIdx), remaining.length - 1)];
      this.onStartInboxReviewFromDrawer(nextItem);
      return;
    }
    this.clearDesktopInboxReviewState();
    this.desktopActiveAttachments = [];
    this.desktopLeftPaneMode = 'TABLE';
    this.desktopDrawerMode = 'INBOX';
    if (showAllDoneToast) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.INBOX.ALL_REVIEWED_MSG'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
    }
  }

  private async openInboxReviewMobileModal(item: DocumentInboxItem): Promise<void> {
    const list = this.reviewableInboxItems;
    const idx = list.findIndex((i) => i.id === item.id);
    const dupPool = await this.inboxQueueService.ensureDuplicateCheckDocs(this.stateService.activeYear, {
      seedDocs: this.documents
    });
    const dup = this.inboxQueueService.findDuplicateMatch(item, dupPool);

    const modal = await this.modalCtrl.create({
      component: DocumentEditModalComponent,
      componentProps: {
        inboxItem: item,
        inboxPositionIndex: idx >= 0 ? idx + 1 : 1,
        inboxTotalCount: Math.max(1, list.length),
        inboxHasPrev: idx > 0,
        inboxHasNext: idx >= 0 && idx < list.length - 1,
        inboxDuplicateMatch: dup,
        year: this.stateService.activeYear,
        canEdit: this.canEdit
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (data?.inboxAction === 'BACK') {
      await this.openInboxModal();
      return;
    }
    if (data?.inboxAction === 'PREV' || data?.inboxAction === 'NEXT') {
      const nextIdx = data.inboxAction === 'PREV' ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < list.length) {
        await this.openInboxReviewMobileModal(list[nextIdx]);
      }
      return;
    }
    if (data?.inboxAction === 'REMOVE') {
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('FINANCES.INBOX.REMOVE_BTN'),
        message: this.translate.instant('FINANCES.INBOX.DELETE_CONFIRM', {
          name: item.attachment?.fileName || item.draftFields?.invoiceNumber || ''
        }),
        buttons: [
          {
            text: this.translate.instant('COMMON.CANCEL'),
            role: 'cancel',
            handler: () => {
              void this.openInboxReviewMobileModal(item);
            }
          },
          {
            text: this.translate.instant('COMMON.DELETE'),
            role: 'destructive',
            handler: async () => {
              await this.inboxQueueService.removeItem(item.id, { deleteAttachment: true });
              const remaining = this.reviewableInboxItems;
              if (remaining.length > 0) {
                const nextItem = remaining[Math.min(Math.max(0, idx), remaining.length - 1)];
                await this.openInboxReviewMobileModal(nextItem);
              } else {
                await this.openInboxModal();
              }
            }
          }
        ]
      });
      await alert.present();
      return;
    }
    if (role === 'saved' || data?.savedDocument) {
      const savedDoc: DocumentRecord | undefined = data?.savedDocument;
      if (savedDoc?.year && savedDoc.year !== this.stateService.activeYear) {
        this.financesService.invalidateDocumentsCache(savedDoc.year);
      } else {
        await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
      }
      await this.inboxQueueService.removeItem(item.id);
      this.inboxQueueService.mergeKnownDuplicateCheckDocs([savedDoc]);
      const remaining = this.reviewableInboxItems;
      if (remaining.length > 0) {
        const nextItem = remaining[Math.min(Math.max(0, idx), remaining.length - 1)];
        await this.openInboxReviewMobileModal(nextItem);
      } else {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.INBOX.ALL_REVIEWED_MSG'),
          duration: 2500,
          color: 'success'
        });
        await toast.present();
        await this.openInboxModal();
      }
    }
  }

  async onNavigateSiblingDocument(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.documents.length) return;
    await this.openEditDocumentModal(this.documents[nextIdx], { scrollToRow: true });
  }

  private applySavedDocumentLocally(saved: DocumentRecord | undefined | null): void {
    if (!saved?.id) return;
    const savedYear = saved.year || this.stateService.activeYear;
    if (savedYear !== this.stateService.activeYear) return;
    const idx = this.documents.findIndex((d) => d.id === saved.id);
    if (idx >= 0) {
      const nextDoc = this.financesService.mergeDocumentAttachmentUrls(new DocumentRecord(saved), this.documents[idx]);
      this.documents = this.documents.map((d, i) => (i === idx ? nextDoc : d));
    }
  }

  async onDesktopDocSaved(saved: DocumentRecord): Promise<void> {
    this.inboxQueueService.mergeKnownDuplicateCheckDocs([saved]);
    if (this.desktopDrawerMode === 'INBOX_REVIEW' && this.desktopActiveInboxItem) {
      const reviewedId = this.desktopActiveInboxItem.id;
      if (saved.year && saved.year !== this.stateService.activeYear) {
        this.financesService.invalidateDocumentsCache(saved.year);
      } else {
        this.applySavedDocumentLocally(saved);
        this.highlightedDocId = saved.id;
        this.scheduleClearHighlight();
        void this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
      }
      await this.advanceOrReturnAfterInboxAction(reviewedId, true);
      return;
    }

    this.applySavedDocumentLocally(saved);
    this.desktopActiveDoc = saved;
    this.desktopActiveAttachments = [...(saved.attachments || [])];
    this.highlightedDocId = saved.id;
    this.scheduleClearHighlight();
    void this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean; skipUnsavedCheck?: boolean }): Promise<void> {
    if (!ev?.skipUnsavedCheck) {
      const canClose = await this.confirmDesktopContinue();
      if (!canClose) return;
    }
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  onCompensationsChangedFromDrawer(): void {
    if (this.desktopCompReturnDocId) {
      this.desktopCompReturnHadExternalChanges = true;
    }
    void this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
  }

  async onOpenCompensationFromEditor(ev: { compId?: string; preselectedDoc?: DocumentRecord }): Promise<void> {
    if (!this.isDesktopViewport) return;
    this.desktopCompReturnDocId = this.desktopActiveDoc?.id || ev.preselectedDoc?.id;
    this.desktopCompReturnHadExternalChanges = Boolean(this.drawerEditorRef?.hasExternalChanges);
    this.desktopCompInitialId = ev.compId;
    this.desktopCompPreselectedDoc = ev.preselectedDoc;
    this.desktopLeftPaneMode = 'TABLE';
    this.desktopCompNonce++;
    this.desktopDrawerMode = 'COMPENSATIONS';
  }

  async onDesktopCompClosed(ev: { changed?: boolean; skipUnsavedCheck?: boolean }): Promise<void> {
    if (!ev?.skipUnsavedCheck) {
      const canClose = await this.confirmDesktopContinue();
      if (!canClose) return;
    }
    const returnDocId = this.desktopCompReturnDocId;
    const shouldRefresh = Boolean(ev?.changed || this.desktopCompReturnHadExternalChanges);
    if (shouldRefresh) {
      await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
    if (returnDocId) {
      const fresh =
        (await this.financesService.getDocumentById(returnDocId).catch(() => null)) ||
        this.documents.find((d) => d.id === returnDocId);
      this.clearDesktopCompState();
      if (fresh) {
        await this.openEditDocumentModal(fresh, { skipUnsavedCheck: true, preserveHistory: true });
        return;
      }
    }
    this.closeDesktopWorkspace();
  }

  async onOpenDocFromCompDrawer(ev: { docId: string; year?: number }): Promise<void> {
    if (!ev?.docId) return;
    await this.openRelatedOrTargetDocument(ev.docId, ev.year, { clearCompReturn: true });
  }

  async openAddDocumentModal(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await this.confirmDesktopContinue();
        if (!canContinue) return;
      }
      const savedPref = this.getSavedLeftPaneMode();
      this.clearDesktopCompState();
      this.desktopDocHistory = [];
      this.desktopActiveDoc = undefined;
      this.desktopActiveAttachments = [];
      this.desktopLeftPaneMode = savedPref || 'TABLE';
      this.desktopDrawerMode = 'DOC_EDIT';
      return;
    }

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
    if (role === 'saved' || data?.savedDocument || data?.externalChanges) {
      if (data?.savedDocument) {
        this.applySavedDocumentLocally(data.savedDocument);
      }
      await this.loadDocumentsPage(this.stateService.activeYear, { forceRefresh: true });
    }
  }

  async onOpenRelatedDocumentFromEditor(ev: { docId: string; year?: number }): Promise<void> {
    if (!ev?.docId) return;
    if (this.desktopDrawerMode === 'DOC_EDIT' && ev.docId === this.desktopActiveDoc?.id) return;
    await this.openRelatedOrTargetDocument(ev.docId, ev.year);
  }

  async onNavigateBackDocument(): Promise<void> {
    if (this.desktopDocHistory.length === 0) return;
    const prev = this.desktopDocHistory[this.desktopDocHistory.length - 1];
    const opened = await this.openRelatedOrTargetDocument(prev.docId, prev.year, { recordHistory: false });
    if (opened && this.desktopDocHistory.length > 0) {
      this.desktopDocHistory = this.desktopDocHistory.slice(0, -1);
    }
  }

  /**
   * Opens a related/target document in the desktop drawer (and preview) immediately,
   * fetching the single record when it is not on the current table page and syncing
   * the paginated table / active year in the background without blocking navigation.
   */
  private async openRelatedOrTargetDocument(
    docId: string,
    preferredYear?: number,
    options?: { clearCompReturn?: boolean; recordHistory?: boolean }
  ): Promise<boolean> {
    const canContinue = await this.confirmDesktopContinue();
    if (!canContinue) return false;

    const prevDocForHistory =
      options?.recordHistory !== false &&
      this.desktopDrawerMode === 'DOC_EDIT' &&
      this.desktopActiveDoc?.id &&
      this.desktopActiveDoc.id !== docId
        ? {
            docId: this.desktopActiveDoc.id,
            year: this.desktopActiveDoc.year || this.stateService.activeYear
          }
        : null;

    const pushHistoryIfNeeded = () => {
      if (!prevDocForHistory) return;
      const top = this.desktopDocHistory[this.desktopDocHistory.length - 1];
      if (!top || top.docId !== prevDocForHistory.docId) {
        this.desktopDocHistory = [...this.desktopDocHistory, prevDocForHistory];
      }
    };

    const hasExternalChanges = Boolean(
      this.drawerEditorRef?.hasExternalChanges || this.desktopCompReturnHadExternalChanges
    );
    if (options?.clearCompReturn) {
      this.desktopCompReturnDocId = undefined;
      this.desktopCompReturnHadExternalChanges = false;
    }

    const activeYear = this.stateService.activeYear;
    const targetYear = preferredYear || activeYear;

    if (targetYear === activeYear && !hasExternalChanges) {
      const localDoc = this.documents.find((d) => d.id === docId);
      if (localDoc) {
        pushHistoryIfNeeded();
        await this.openEditDocumentModal(localDoc, { skipUnsavedCheck: true, preserveHistory: true });
        this.scrollToHighlightedRow(localDoc.id);
        return true;
      }
    }

    if (hasExternalChanges) {
      this.financesService.invalidateDocumentsCache(activeYear);
    }

    const seq = ++this.relatedDocJumpSeq;
    const freshDoc = await this.financesService.getDocumentById(docId).catch(() => null);
    if (seq !== this.relatedDocJumpSeq) return false;

    if (!freshDoc) {
      this.pendingOpenTargetId = docId;
      this.navService.jumpToDocument(docId, targetYear, { openEditor: true });
      return false;
    }

    const resolvedYear = freshDoc.year || targetYear;
    pushHistoryIfNeeded();
    await this.openEditDocumentModal(freshDoc, { skipUnsavedCheck: true, preserveHistory: true });

    if (resolvedYear !== this.stateService.activeYear) {
      // Preserve the freshly opened editor/preview across the year transition while syncing the new year's table.
      this.skipNextYearChangeDrawerReset = true;
      this.skipNextYearChangeLoad = true;
      this.pendingTargetId = freshDoc.id;
      this.pendingOpenTargetId = null;
      this.navService.jumpToDocument(freshDoc.id, resolvedYear);
      return true;
    }

    this.pendingTargetId = freshDoc.id;
    this.pendingOpenTargetId = null;
    void this.loadDocumentsPage(resolvedYear, { forceRefresh: hasExternalChanges });
    return true;
  }

  async openEditDocumentModal(
    doc: DocumentRecord,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    this.clearHighlightNow();
    if (this.isDesktopViewport) {
      const wasDocEditOpen = this.desktopDrawerMode === 'DOC_EDIT';
      if (wasDocEditOpen && this.desktopActiveDoc?.id === doc.id) return;
      if (this.isDesktopWorkspaceOpen && !options?.skipUnsavedCheck) {
        const canSwitch = await this.confirmDesktopContinue();
        if (!canSwitch) return;
      }
      if (!options?.preserveHistory) {
        this.desktopDocHistory = [];
      }
      if (!wasDocEditOpen) {
        const savedPref = this.getSavedLeftPaneMode();
        this.desktopLeftPaneMode = savedPref || ((doc.attachments?.length || 0) > 0 ? 'PREVIEW' : 'TABLE');
      }
      this.clearDesktopCompState();
      this.clearDesktopInboxReviewState();
      this.desktopActiveDoc = doc;
      this.desktopActiveAttachments = [...(doc.attachments || [])];
      this.highlightedDocId = doc.id;
      this.scheduleClearHighlight();
      this.desktopDrawerMode = 'DOC_EDIT';
      if (this.desktopLeftPaneMode === 'TABLE' && (!wasDocEditOpen || options?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`doc-${doc.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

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
    if (role === 'saved' || data?.savedDocument || data?.externalChanges) {
      if (data?.savedDocument) {
        this.applySavedDocumentLocally(data.savedDocument);
      }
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

  async jumpToAdvance(advanceId: string): Promise<void> {
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await this.confirmDesktopContinue();
      if (!canContinue) return;
    }
    this.navService.jumpToAdvance(
      advanceId,
      this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  async jumpToDelegation(delegationId: string): Promise<void> {
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await this.confirmDesktopContinue();
      if (!canContinue) return;
    }
    this.navService.jumpToDelegation(
      delegationId,
      this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  async jumpToTransaction(txId: string, txDate?: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!txId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await this.confirmDesktopContinue();
      if (!canContinue) return;
    }
    const parsedYear = txDate && /^\d{4}/.test(txDate) ? Number(txDate.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.stateService.activeYear;
    this.navService.jumpToTransaction(
      txId,
      targetYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  async jumpToGrant(grantId: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!grantId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await this.confirmDesktopContinue();
      if (!canContinue) return;
    }
    this.navService.jumpToGrant(
      grantId,
      this.stateService.activeYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  shouldShowLinkedAdvanceAmount(doc: DocumentRecord): boolean {
    const advAmt = Number(doc.linkedAdvanceAmount) || 0;
    if (advAmt <= 0.005) return false;
    if ((doc.linkedTransactions?.length || 0) > 0) return true;
    return Math.abs(advAmt - (Number(doc.grossAmount) || 0)) > 0.01;
  }

  shouldShowLinkedTxAmount(doc: DocumentRecord, lt: DocumentLinkedTransaction): boolean {
    if ((doc.linkedTransactions?.length || 0) > 1) return true;
    if (doc.currency && doc.currency !== 'PLN') return true;
    return Math.abs((Number(lt.amount) || 0) - (Number(doc.grossAmount) || 0)) > 0.01;
  }

  getLinkedTxTooltip(doc: DocumentRecord, lt: DocumentLinkedTransaction): string {
    const parts: string[] = [];
    if (lt.counterparty) parts.push(lt.counterparty);
    if (lt.transferTitle && lt.transferTitle !== lt.counterparty) parts.push(lt.transferTitle);
    const amt = Number(lt.amount);
    if (!isNaN(amt) && amt > 0) parts.push(`${amt.toFixed(2)} ${doc.currency || 'PLN'}`);
    parts.push(this.translate.instant('FINANCES.DOCUMENTS.JUMP_TX_TITLE'));
    return parts.join(' • ');
  }

  clearSearch(): void {
    this.clearHighlightNow();
    this.stateService.cancelPendingScrollRestore('DOCUMENTS');
    this.searchQuery = '';
    this.codeFilter = null;
    this.currentPage = 1;
    this.saveViewState();
    this.navService.clearJumpTarget();
    this.loadDocumentsPage(this.stateService.activeYear);
  }

  clearFilter(): void {
    this.clearSearch();
  }

  async exportDocuments(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('DOCUMENTS')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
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
        flaggedOnly: this.flaggedOnly,
        dateFrom: this.dateFrom,
        dateTo: this.dateTo,
        amountFrom: this.amountFrom,
        amountTo: this.amountTo,
        sortOrder: this.sortOrder
      });

      const activeFilters: FinancesExportFilterChip[] = [];
      if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
      if (this.typeFilter !== 'ALL') {
        activeFilters.push({
          label: this.translate.instant('COMMON.TYPE'),
          value: this.translate.instant(this.typeFilter === 'REVENUE' ? 'COMMON.REVENUES' : 'COMMON.EXPENSES')
        });
      }
      if (this.statusFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.STATUS'), value: this.statusFilter });
      if (this.currencyFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.CURRENCY'), value: this.currencyFilter });
      if (this.extraFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.FILTER'), value: this.extraFilter });
      if (this.flaggedOnly) activeFilters.push({ label: this.translate.instant('COMMON.FILTER'), value: this.translate.instant('FINANCES.FLAGS.ONLY_FLAGGED') });
      if (this.dateFrom) activeFilters.push({ label: this.translate.instant('COMMON.FROM'), value: this.dateFrom });
      if (this.dateTo) activeFilters.push({ label: this.translate.instant('FINANCES.DATE_TO'), value: this.dateTo });
      const normalizedAmountFrom = normalizeAmountFilterParam(this.amountFrom);
      const normalizedAmountTo = normalizeAmountFilterParam(this.amountTo);
      if (normalizedAmountFrom) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_FROM'), value: normalizedAmountFrom });
      if (normalizedAmountTo) activeFilters.push({ label: this.translate.instant('FINANCES.AMOUNT_TO'), value: normalizedAmountTo });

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
        subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode(),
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
          {
            header: this.translate.instant('FINANCES.DOCUMENTS.COL_ALLOC'),
            value: (d: DocumentRecord) => {
              if (!d.codeAllocations?.length && d.paymentOrigin === 'DELEGATION' && (d.delegationId || d.linkedDelegationId)) {
                return this.translate.instant('COMMON.NOT_APPLICABLE');
              }
              return (d.codeAllocations || [])
                .map((a) => `${a.code || a.linkedCode || ''} (${formatExportAmount(Number(a.amount) || 0, d.currency || 'PLN', numberLocale, numberFormatMode)})`)
                .join('; ');
            },
            items: (d: DocumentRecord) =>
              (d.codeAllocations || []).map((a) => ({
                label: a.code || a.linkedCode || '',
                sub: Number(a.amount)
                  ? formatExportAmount(Number(a.amount), d.currency || 'PLN', numberLocale, numberFormatMode)
                  : ''
              }))
          },
          { header: this.translate.instant('COMMON.STATUS'), value: (d: DocumentRecord) => d.status || '' },
          { header: this.translate.instant('COMMON.NOTES'), value: (d: DocumentRecord) => d.workingNotes || '' }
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
