import { Component, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { AnnualBudget, BudgetLineType } from '@models/annual-budget.model';
import { DocumentAttachmentItem, DocumentRecord, round2 } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FiscalDailyReport, FiscalMonthlyReport } from '@models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  InternalTransfer,
  MeetingRecord,
  SectionSubAccount,
  TermDeposit
} from '@models/subledgers.model';
import { AppPermission } from '@models/configurations.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import {
  BudgetLinkedCodeTarget,
  buildBudgetLinkedItems,
  LinkedBudgetObjectItem,
  LinkedBudgetObjectKind
} from '../../utils/budget-linked-items.util';
import {
  FINANCES_PAGE_SIZE_OPTIONS,
  FinancesDrawerEditor,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  loadSavedFinancesPageSize,
  saveFinancesPageSize,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, formatExportAmount } from '../../utils/finances-table-export.util';
import { isTransientAsyncError, retryAsync, runWithConcurrencyLimit } from '../../utils/async-queue.util';
import { UniversalCodeOption } from '../../components/code-select/code-select.component';
import { DocumentEditModalComponent } from '../../modals/document-edit-modal/document-edit-modal.component';
import { CompensationModalComponent } from '../../modals/compensation-modal/compensation-modal.component';
import { TransactionOptionsModalComponent } from '../../modals/transaction-options-modal/transaction-options-modal.component';
import { TransferEditModalComponent } from '../../modals/transfer-edit-modal/transfer-edit-modal.component';
import { DelegationEditModalComponent } from '../../modals/delegation-edit-modal/delegation-edit-modal.component';
import { AdvanceEditModalComponent } from '../../modals/advance-edit-modal/advance-edit-modal.component';
import { SubBudgetEditModalComponent } from '../../modals/sub-budget-edit-modal/sub-budget-edit-modal.component';
import { DepositEditModalComponent } from '../../modals/deposit-edit-modal/deposit-edit-modal.component';
import { FiscalDailyReportModalComponent } from '../../modals/fiscal-daily-report-modal/fiscal-daily-report-modal.component';

export type CodeLinksDrawerMode =
  | 'DOC_EDIT'
  | 'COMPENSATIONS'
  | 'TX_EDIT'
  | 'TRANSFER_EDIT'
  | 'DELEGATION_EDIT'
  | 'ADVANCE_EDIT'
  | 'SUB_BUDGET_EDIT'
  | 'DEPOSIT_EDIT'
  | 'FISCAL_DAILY_EDIT';

export type CodeLinksScopeFilter = 'ALL' | 'EXECUTION' | 'INFO';

export interface CodeLinksFilterChip {
  kind: 'ALL' | LinkedBudgetObjectKind;
  labelKey: string;
  count: number;
  icon: string;
}

interface CodeLinksDrawerHistoryEntry {
  mode: CodeLinksDrawerMode;
  doc?: DocumentRecord;
  tx?: BankTransactionRecord;
  transfer?: InternalTransfer;
  delegation?: DelegationRecord;
  advance?: AdvanceRecord;
  meeting?: MeetingRecord;
  deposit?: TermDeposit;
  fiscalMonth?: FiscalMonthlyReport;
  fiscalDaily?: FiscalDailyReport;
  fiscalDailyIndex?: number;
  compInitialId?: string;
  compPreselectedDoc?: DocumentRecord;
}

type DrawerEditorInstance = FinancesDrawerEditor & {
  applyOcrClickedText?: (text: string, append?: boolean) => void | Promise<void>;
  applyOcrAutoFill?: (tokens: any) => void | Promise<void>;
  markAttachmentOcrCached?: (s3Key: string, ocrS3Key: string) => void;
  uploadAttachmentFile?: (file: File) => Promise<void>;
  activeOcrFieldLabel?: string;
  activeOcrFieldKind?: any;
  hasExternalChanges?: boolean;
};

const CODE_LINKS_LEFT_PANE_KEY = 'esn-finances-code-links-left-pane';
const CODE_LINKS_PAGE_SIZE_KEY = 'esn-finances-code-links-page-size';

export function parseOptionKeyToLinkedTarget(optionKey: string): BudgetLinkedCodeTarget | null {
  const raw = String(optionKey || '').trim();
  if (!raw) return null;
  const firstColon = raw.indexOf(':');
  if (firstColon < 0) {
    return { code: raw };
  }
  const category = raw.substring(0, firstColon) as BudgetLinkedCodeTarget['category'];
  const rest = raw.substring(firstColon + 1);
  if (category === 'BUDGET_LINE') {
    const secondColon = rest.indexOf(':');
    if (secondColon > 0) {
      const side = rest.substring(0, secondColon);
      const code = rest.substring(secondColon + 1).trim();
      if (!code) return null;
      return {
        code,
        category: 'BUDGET_LINE',
        lineType: side === 'REVENUE' || side === 'EXPENSE' ? (side as BudgetLineType) : undefined
      };
    }
  }
  const code = rest.trim();
  if (!code) return null;
  return { code, category };
}

@Component({
  selector: 'app-code-links-subtab',
  templateUrl: './code-links-subtab.component.html',
  styleUrls: ['./code-links-subtab.component.scss']
})
export class CodeLinksSubtabComponent implements OnInit, OnDestroy {
  @ViewChild('drawerEditor') drawerEditorRef?: DrawerEditorInstance;

  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private alertCtrl = inject(AlertController);
  private toastCtrl = inject(ToastController);
  private modalCtrl = inject(ModalController);
  private translate = inject(TranslateService);

  readonly pageSizeOptions = FINANCES_PAGE_SIZE_OPTIONS;
  readonly skeletonRows = Array.from({ length: 8 });

  loading: boolean = true;
  loadError: boolean = false;
  failedSources: string[] = [];

  selectedOptionKeys: string[] = [];
  searchQuery: string = '';
  selectedKind: 'ALL' | LinkedBudgetObjectKind = 'ALL';
  selectedScope: CodeLinksScopeFilter = 'ALL';
  page: number = 1;
  pageSize: number = loadSavedFinancesPageSize(CODE_LINKS_PAGE_SIZE_KEY, 25);

  private codeOptionsMap: Map<string, UniversalCodeOption> = new Map();

  // Raw year dataset
  budget: AnnualBudget | null = null;
  documents: DocumentRecord[] = [];
  transactions: BankTransactionRecord[] = [];
  delegations: DelegationRecord[] = [];
  advances: AdvanceRecord[] = [];
  fiscalReports: FiscalMonthlyReport[] = [];
  meetings: MeetingRecord[] = [];
  sections: SectionSubAccount[] = [];
  transfers: InternalTransfer[] = [];
  deposits: TermDeposit[] = [];

  // Computed linked items
  allItems: LinkedBudgetObjectItem[] = [];
  filterChips: CodeLinksFilterChip[] = [];
  totalRevenuesPln: number = 0;
  totalExpensesPln: number = 0;
  totalNetPln: number = 0;

  // Desktop split-workspace state
  isDesktopWorkspaceOpen: boolean = false;
  desktopDrawerMode: CodeLinksDrawerMode = 'DOC_EDIT';
  desktopLeftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  desktopActiveKey?: string;
  desktopActiveDoc?: DocumentRecord;
  desktopActiveAttachments: DocumentAttachmentItem[] = [];
  desktopActiveTx?: BankTransactionRecord;
  desktopActiveTransfer?: InternalTransfer;
  desktopDuplicateTransfer?: InternalTransfer;
  desktopActiveDelegation?: DelegationRecord;
  desktopActiveAdvance?: AdvanceRecord;
  desktopActiveMeeting?: MeetingRecord;
  desktopActiveDeposit?: TermDeposit;
  desktopActiveFiscalMonth?: FiscalMonthlyReport;
  desktopActiveFiscalDaily?: FiscalDailyReport;
  desktopActiveFiscalDailyIndex: number = -1;
  fiscalPreviewScope: 'DAILY' | 'MONTHLY' = 'DAILY';
  desktopCompInitialId?: string;
  desktopCompPreselectedDoc?: DocumentRecord;
  desktopCompNonce: number = 0;
  desktopDrawerHistory: CodeLinksDrawerHistoryEntry[] = [];

  private activeLoadedYear: number | null = null;
  private loadSeq = 0;
  private drawerJumpSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);
    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'LINKS',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      canSilentReload: () => !this.isDesktopWorkspaceOpen || !this.drawerEditorRef?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.restoreViewState(year, { resetIfUnset: true });
          if (prevYear !== year && this.isDesktopWorkspaceOpen && !this.drawerEditorRef?.hasUnsavedChanges()) {
            this.resetDesktopDrawerState();
          }
        }
        this.activeLoadedYear = year;
      },
      load: (year, opts) => this.loadYearData(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);
  }

  ngOnDestroy(): void {
    this.saveViewState();
    this.subs.forEach((s) => s.unsubscribe());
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

  get canViewDocuments(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.VIEW) ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.DOCUMENTS)
    );
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get isGrossMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get activeTargets(): BudgetLinkedCodeTarget[] {
    return (this.selectedOptionKeys || [])
      .map((key) => parseOptionKeyToLinkedTarget(key))
      .filter((t): t is BudgetLinkedCodeTarget => Boolean(t));
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('LINKS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    const f = saved.filters || {};
    if (Array.isArray(f['selectedOptionKeys'])) {
      this.selectedOptionKeys = f['selectedOptionKeys'].map(String).filter(Boolean);
    } else if (reset) {
      this.selectedOptionKeys = [];
    }

    if (f['selectedKind']) this.selectedKind = f['selectedKind'];
    else if (reset) this.selectedKind = 'ALL';

    if (f['selectedScope']) this.selectedScope = f['selectedScope'];
    else if (reset) this.selectedScope = 'ALL';

    this.page = Number(saved.page) >= 1 ? Number(saved.page) : 1;
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'LINKS',
      {
        searchQuery: this.searchQuery,
        page: this.page,
        filters: {
          selectedOptionKeys: [...this.selectedOptionKeys],
          selectedKind: this.selectedKind,
          selectedScope: this.selectedScope
        }
      },
      year
    );
  }

  async loadYearData(year: number, options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('LINKS');
    const silent = Boolean(options?.silent);
    const forceRefresh = Boolean(options?.forceRefresh);
    if (!silent) {
      this.loading = true;
    }
    this.loadError = false;
    this.failedSources = [];

    const failed: string[] = [];
    const safeFetch = async <T>(labelKey: string, loader: () => Promise<T>, fallback: T): Promise<T> => {
      if (seq !== this.loadSeq) return fallback;
      try {
        return await retryAsync(loader, {
          attempts: 4,
          baseDelayMs: 350,
          maxDelayMs: 2500,
          shouldRetry: (err) => seq === this.loadSeq && isTransientAsyncError(err)
        });
      } catch (err) {
        if (seq !== this.loadSeq) return fallback;
        console.error(`[CodeLinks] Failed to load ${labelKey} for ${year}:`, err);
        failed.push(this.translate.instant(labelKey));
        return fallback;
      }
    };

    try {
      const [
        budget,
        docsCurr,
        txs,
        fiscal,
        dels,
        advs,
        meetings,
        sections,
        transfers,
        deposits,
        docsPrev,
        docsNext
      ] = (await runWithConcurrencyLimit<any>(
        [
          () => safeFetch('FINANCES.PAGE_SECTIONS.BUDGET', () => this.financesService.getBudget(year, { forceRefresh }), null),
          () => safeFetch('FINANCES.PAGE_SECTIONS.DOCUMENTS', () => this.financesService.getDocuments(year, { skipSign: true, forceRefresh }), [] as DocumentRecord[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.TRANSACTIONS', () => this.financesService.getTransactions(year, { forceRefresh }), [] as BankTransactionRecord[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.FISCAL', () => this.financesService.getFiscalReports(year, { skipSign: true, forceRefresh }), [] as FiscalMonthlyReport[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.DELEGATIONS', () => this.financesService.getDelegations(year, { skipSign: true, forceRefresh }), [] as DelegationRecord[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.ADVANCES', () => this.financesService.getAdvances(year, { forceRefresh }), [] as AdvanceRecord[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.SUB_BUDGETS', () => this.financesService.getMeetings(year, { skipExecution: true, forceRefresh }), [] as MeetingRecord[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.SECTIONS', () => this.financesService.getSections(year, { skipExecution: true, forceRefresh }), [] as SectionSubAccount[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.INTERNAL', () => this.financesService.getTransfers(year, { forceRefresh }), [] as InternalTransfer[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.DEPOSITS', () => this.financesService.getDeposits(year, { forceRefresh }), [] as TermDeposit[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.DOCUMENTS', () => this.financesService.getDocuments(year - 1, { skipSign: true, forceRefresh }), [] as DocumentRecord[]),
          () => safeFetch('FINANCES.PAGE_SECTIONS.DOCUMENTS', () => this.financesService.getDocuments(year + 1, { skipSign: true, forceRefresh }), [] as DocumentRecord[])
        ],
        3
      )) as [
        AnnualBudget | null,
        DocumentRecord[],
        BankTransactionRecord[],
        FiscalMonthlyReport[],
        DelegationRecord[],
        AdvanceRecord[],
        MeetingRecord[],
        SectionSubAccount[],
        InternalTransfer[],
        TermDeposit[],
        DocumentRecord[],
        DocumentRecord[]
      ];

      if (seq !== this.loadSeq) return;

      this.failedSources = Array.from(new Set(failed));
      this.budget = budget;
      this.documents = [...(docsPrev || []), ...(docsCurr || []), ...(docsNext || [])];
      this.transactions = txs || [];
      this.delegations = dels || [];
      this.advances = advs || [];
      this.fiscalReports = fiscal || [];
      this.meetings = meetings || [];
      this.sections = sections || [];
      this.transfers = transfers || [];
      this.deposits = deposits || [];

      this.recomputeLinkedItems({ preservePage: silent });
      this.syncOpenDrawerEntityFromLoadedData();
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch {
      if (seq === this.loadSeq) {
        this.loadError = true;
      }
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        this.stateService.notifyContentRendered('LINKS', year);
      }
    }
  }

  get hasBudgetLineOptions(): boolean {
    for (const opt of this.codeOptionsMap.values()) {
      if (opt.category === 'BUDGET_LINE' && opt.isActive !== false) return true;
    }
    return false;
  }

  get hasNonBudgetTargetsSelected(): boolean {
    return this.activeTargets.some((t) => t.category && t.category !== 'BUDGET_LINE');
  }

  selectAllBudgetLines(): void {
    const keys: string[] = [];
    for (const opt of this.codeOptionsMap.values()) {
      if (opt.category === 'BUDGET_LINE' && opt.isActive !== false) {
        keys.push(opt.optionKey);
      }
    }
    this.onSelectedOptionKeysChange(keys);
  }

  refreshYearData(): void {
    const yr = this.activeLoadedYear ?? this.stateService.activeYear;
    void this.loadYearData(yr, { forceRefresh: true });
  }

  onOptionsLoaded(options: UniversalCodeOption[]): void {
    this.codeOptionsMap = new Map(options.map((o) => [o.optionKey, o]));
    if (!this.loading && this.selectedOptionKeys.length > 0 && this.allItems.length === 0) {
      this.recomputeLinkedItems({ preservePage: true });
    }
  }

  onSelectedOptionKeysChange(keys: string[]): void {
    this.selectedOptionKeys = [...(keys || [])];
    this.recomputeLinkedItems({ preservePage: false });
    this.saveViewState();
  }

  private recomputeLinkedItems(opts?: { preservePage?: boolean }): void {
    const targets = this.activeTargets;
    if (targets.length === 0) {
      this.allItems = [];
      this.filterChips = [];
      this.totalRevenuesPln = 0;
      this.totalExpensesPln = 0;
      this.totalNetPln = 0;
      this.page = 1;
      return;
    }

    const built = buildBudgetLinkedItems({
      year: this.activeLoadedYear ?? this.stateService.activeYear,
      targets,
      isGrossMode: this.isGrossMode,
      budget: this.budget,
      documents: this.documents,
      transactions: this.transactions,
      delegations: this.delegations,
      advances: this.advances,
      fiscalReports: this.fiscalReports,
      meetings: this.meetings,
      sections: this.sections,
      transfers: this.transfers,
      deposits: this.deposits,
      language: this.app.currentLanguage === 'en' ? 'en' : 'pl'
    });

    const combined = [...built.executionItems, ...built.subBudgets, ...built.infoItems];
    combined.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    this.allItems = combined;

    let rev = 0;
    let exp = 0;
    for (const item of built.executionItems) {
      rev += Number(item.revenueContributionPln) || 0;
      exp += Number(item.expenseContributionPln) || 0;
    }
    this.totalRevenuesPln = round2(rev);
    this.totalExpensesPln = round2(exp);
    this.totalNetPln = round2(this.totalRevenuesPln - this.totalExpensesPln);

    this.rebuildFilterChips();
    if (!opts?.preservePage) {
      this.page = 1;
    } else if (this.page > this.totalPages) {
      this.page = Math.max(1, this.totalPages);
    }
  }

  private rebuildFilterChips(): void {
    const counts = new Map<LinkedBudgetObjectKind, number>();
    for (const item of this.allItems) {
      counts.set(item.kind, (counts.get(item.kind) || 0) + 1);
    }

    const definitions: Array<{ kind: LinkedBudgetObjectKind; labelKey: string; icon: string }> = [
      { kind: 'DOCUMENT', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_DOCUMENTS', icon: 'document-text-outline' },
      { kind: 'FISCAL_DAILY', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_FISCAL', icon: 'receipt-outline' },
      { kind: 'TRANSACTION', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_TRANSACTIONS', icon: 'swap-horizontal-outline' },
      { kind: 'DELEGATION', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_DELEGATIONS', icon: 'airplane-outline' },
      { kind: 'ADVANCE', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_ADVANCES', icon: 'wallet-outline' },
      { kind: 'SUB_BUDGET', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_SUB_BUDGETS', icon: 'calendar-outline' },
      { kind: 'TRANSFER', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_INTERNAL_TRANSFERS', icon: 'git-compare-outline' },
      { kind: 'DEPOSIT', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_DEPOSIT_INTEREST', icon: 'trending-up-outline' }
    ];

    const chips: CodeLinksFilterChip[] = [
      { kind: 'ALL', labelKey: 'COMMON.ALL', count: this.allItems.length, icon: 'layers-outline' }
    ];
    for (const def of definitions) {
      const count = counts.get(def.kind) || 0;
      if (count > 0) {
        chips.push({ ...def, count });
      }
    }
    this.filterChips = chips;
    if (this.selectedKind !== 'ALL' && !(counts.get(this.selectedKind) || 0)) {
      this.selectedKind = 'ALL';
    }
  }

  get filteredItems(): LinkedBudgetObjectItem[] {
    const q = normalizeSearchText(this.searchQuery);
    return this.allItems.filter((item) => {
      if (this.selectedKind !== 'ALL' && item.kind !== this.selectedKind) return false;
      if (this.selectedScope === 'EXECUTION' && !item.includedInExecution) return false;
      if (this.selectedScope === 'INFO' && item.includedInExecution) return false;
      if (!q) return true;
      const codesText = (item.matchedCodes?.length ? item.matchedCodes : [item.matchedCode]).join(' ');
      const haystack = normalizeSearchText(
        [
          item.title,
          item.subtitle,
          codesText,
          item.viaSubBudgetCode,
          item.date,
          item.displayAmount.toFixed(2),
          item.netImpactPln.toFixed(2)
        ]
          .filter(Boolean)
          .join(' ')
      );
      return matchesSearch(haystack, q);
    });
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.filteredItems.length / this.pageSize));
  }

  get paginatedItems(): LinkedBudgetObjectItem[] {
    const safePage = Math.min(Math.max(1, this.page), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredItems.slice(start, start + this.pageSize);
  }

  onSearchInputChange(): void {
    this.page = 1;
    this.saveViewState();
  }

  clearSearch(): void {
    this.searchQuery = '';
    this.page = 1;
    this.saveViewState();
  }

  setKindFilter(kind: 'ALL' | LinkedBudgetObjectKind): void {
    this.selectedKind = kind;
    this.page = 1;
    this.saveViewState();
  }

  setScopeFilter(scope: CodeLinksScopeFilter): void {
    this.selectedScope = scope;
    this.page = 1;
    this.saveViewState();
  }

  onPageChange(nextPage: number): void {
    this.page = nextPage;
    this.saveViewState();
  }

  onPageSizeChange(nextSize: number): void {
    this.pageSize = nextSize;
    this.page = 1;
    saveFinancesPageSize(CODE_LINKS_PAGE_SIZE_KEY, nextSize);
    this.saveViewState();
  }

  getItemMatchedCodes(item: LinkedBudgetObjectItem): string[] {
    if (item.matchedCodes && item.matchedCodes.length > 0) return item.matchedCodes;
    return item.matchedCode ? [item.matchedCode] : [];
  }

  getKindBadgeKey(kind: LinkedBudgetObjectKind): string {
    switch (kind) {
      case 'DOCUMENT': return 'FINANCES.BUDGET.KIND_DOCUMENT';
      case 'FISCAL_DAILY': return 'FINANCES.BUDGET.KIND_FISCAL_DAILY';
      case 'TRANSACTION': return 'FINANCES.BUDGET.KIND_TRANSACTION';
      case 'DELEGATION': return 'FINANCES.BUDGET.KIND_DELEGATION';
      case 'ADVANCE': return 'FINANCES.BUDGET.KIND_ADVANCE';
      case 'SUB_BUDGET': return 'FINANCES.BUDGET.KIND_SUB_BUDGET';
      case 'TRANSFER': return 'FINANCES.BUDGET.KIND_TRANSFER';
      case 'DEPOSIT': return 'FINANCES.BUDGET.KIND_DEPOSIT';
    }
  }

  getKindIcon(kind: LinkedBudgetObjectKind): string {
    switch (kind) {
      case 'DOCUMENT': return 'document-text-outline';
      case 'FISCAL_DAILY': return 'receipt-outline';
      case 'TRANSACTION': return 'swap-horizontal-outline';
      case 'DELEGATION': return 'airplane-outline';
      case 'ADVANCE': return 'wallet-outline';
      case 'SUB_BUDGET': return 'calendar-outline';
      case 'TRANSFER': return 'git-compare-outline';
      case 'DEPOSIT': return 'trending-up-outline';
    }
  }

  exportRows(format: 'CSV' | 'PDF'): void {
    if (!this.stateService.canExport || this.filteredItems.length === 0) return;
    const year = this.activeLoadedYear ?? this.stateService.activeYear;
    const isEn = this.app.currentLanguage === 'en';
    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';

    const selectedCodesLabel = this.selectedOptionKeys
      .map((k) => this.codeOptionsMap.get(k)?.code || parseOptionKeyToLinkedTarget(k)?.code || k)
      .join(', ');

    const activeFilters = [
      { label: this.translate.instant('FINANCES.LINKS.CODES_LABEL'), value: selectedCodesLabel }
    ];
    if (this.searchQuery.trim()) {
      activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    }
    if (this.selectedKind !== 'ALL') {
      activeFilters.push({
        label: this.translate.instant('COMMON.TYPE'),
        value: this.translate.instant(this.getKindBadgeKey(this.selectedKind))
      });
    }

    const opts = {
      title: this.translate.instant('FINANCES.LINKS.EXPORT_TITLE', { year }),
      subtitle: this.app.getAppOrganisation(),
      filenameBase: `links_${year}`,
      rows: this.filteredItems,
      activeFilters,
      kpis: [
        {
          label: this.translate.instant('FINANCES.LINKS.KPI_ITEMS_COUNT'),
          value: String(this.filteredItems.length)
        },
        {
          label: this.translate.instant('COMMON.REVENUES'),
          value: formatExportAmount(this.totalRevenuesPln, 'PLN', numberLocale, numberFormatMode)
        },
        {
          label: this.translate.instant('COMMON.EXPENSES'),
          value: formatExportAmount(-this.totalExpensesPln, 'PLN', numberLocale, numberFormatMode)
        },
        {
          label: this.translate.instant('FINANCES.LINKS.KPI_NET_BALANCE'),
          value: formatExportAmount(this.totalNetPln, 'PLN', numberLocale, numberFormatMode, true)
        }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      landscape: true,
      columns: [
        { header: this.translate.instant('COMMON.DATE'), value: (it: LinkedBudgetObjectItem) => it.date || '', nowrap: true },
        { header: this.translate.instant('COMMON.TYPE'), value: (it: LinkedBudgetObjectItem) => this.translate.instant(this.getKindBadgeKey(it.kind)) },
        { header: this.translate.instant('COMMON.CODE'), value: (it: LinkedBudgetObjectItem) => this.getItemMatchedCodes(it).join(', ') },
        {
          header: this.translate.instant('FINANCES.LINKS.COL_ITEM'),
          value: (it: LinkedBudgetObjectItem) => it.title || '',
          subValue: (it: LinkedBudgetObjectItem) => it.subtitle || undefined
        },
        {
          header: this.translate.instant('FINANCES.LINKS.COL_NATIVE_AMOUNT'),
          value: (it: LinkedBudgetObjectItem) => it.displayAmount,
          currency: (it: LinkedBudgetObjectItem) => it.currency,
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.LINKS.COL_EXECUTION_AMOUNT'),
          value: (it: LinkedBudgetObjectItem) => it.includedInExecution ? it.netImpactPln : this.translate.instant('FINANCES.LINKS.INFO_BADGE'),
          currency: (it: LinkedBudgetObjectItem) => it.includedInExecution ? 'PLN' : undefined,
          forceSign: true,
          isNumeric: true
        }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }

  jumpToSourceTab(item: LinkedBudgetObjectItem, event?: MouseEvent): void {
    if (event) event.stopPropagation();
    const yr = this.activeLoadedYear ?? this.stateService.activeYear;
    switch (item.kind) {
      case 'DOCUMENT':
        this.navService.jumpToDocument(item.id, Number(item.rawRef?.year) || yr, { openEditor: true });
        break;
      case 'FISCAL_DAILY':
        this.navService.jumpToFiscal(item.id, Number(item.parentFiscalMonth?.year) || yr, { openEditor: true });
        break;
      case 'TRANSACTION':
        this.navService.jumpToTransaction(item.id, Number(item.rawRef?.year) || yr, { openEditor: true });
        break;
      case 'DELEGATION':
        this.navService.jumpToDelegation(item.id, yr, { openEditor: true });
        break;
      case 'ADVANCE':
        this.navService.jumpToAdvance(item.id, yr, { openEditor: true });
        break;
      case 'SUB_BUDGET':
        this.navService.jumpToMeeting(item.id, yr, { openEditor: true });
        break;
      case 'TRANSFER':
        this.navService.jumpToTransfer(item.id, yr, { openEditor: true });
        break;
      case 'DEPOSIT':
        this.navService.jumpToDeposit(item.id, yr, { openEditor: true });
        break;
    }
  }

  // ==================== Multi-entity Drawer & Attachment Preview ====================

  get desktopHasPreview(): boolean {
    return (
      this.desktopDrawerMode === 'DOC_EDIT' ||
      this.desktopDrawerMode === 'DELEGATION_EDIT' ||
      this.desktopDrawerMode === 'FISCAL_DAILY_EDIT'
    );
  }

  get workspaceLeftPaneMode(): 'TABLE' | 'PREVIEW' {
    return this.desktopHasPreview ? this.desktopLeftPaneMode : 'TABLE';
  }

  get desktopCanEditPreview(): boolean {
    if (!this.canEdit || this.isArchived) return false;
    return this.desktopDrawerMode !== 'DOC_EDIT' || this.canViewDocuments;
  }

  get desktopPreviewContextType(): 'document' | 'subledger' | 'fiscal' {
    if (this.desktopDrawerMode === 'DELEGATION_EDIT') return 'subledger';
    if (this.desktopDrawerMode === 'FISCAL_DAILY_EDIT') return 'fiscal';
    return 'document';
  }

  get desktopPreviewContextId(): string | undefined {
    if (this.desktopDrawerMode === 'DELEGATION_EDIT') return this.desktopActiveDelegation?.id;
    if (this.desktopDrawerMode === 'FISCAL_DAILY_EDIT') return this.desktopActiveFiscalMonth?.id;
    return this.desktopActiveDoc?.id;
  }

  get desktopPreviewLabel(): string {
    if (this.desktopDrawerMode === 'DOC_EDIT' && this.desktopActiveDoc) {
      return this.desktopActiveDoc.invoiceNumber || this.desktopActiveDoc.ksefNumber || '';
    }
    if (this.desktopDrawerMode === 'DELEGATION_EDIT' && this.desktopActiveDelegation) {
      return [this.desktopActiveDelegation.sequenceNumber, this.desktopActiveDelegation.recipientName]
        .filter(Boolean)
        .join(' • ');
    }
    if (this.desktopDrawerMode === 'FISCAL_DAILY_EDIT' && this.desktopActiveFiscalMonth) {
      const drNum = this.desktopActiveFiscalDaily?.reportNumber || this.desktopActiveFiscalDaily?.dailyReportNumber || '';
      return [this.desktopActiveFiscalMonth.monthKey, drNum].filter(Boolean).join(' • ');
    }
    return '';
  }

  get desktopActiveOcrFieldLabel(): string {
    return this.desktopHasPreview ? this.drawerEditorRef?.activeOcrFieldLabel || '' : '';
  }

  get desktopActiveOcrFieldKind(): any {
    return this.desktopHasPreview ? this.drawerEditorRef?.activeOcrFieldKind || null : null;
  }

  get hasDesktopFiscalDailyAttachment(): boolean {
    return Boolean(this.desktopActiveFiscalDaily?.reportAttachment?.url || this.desktopActiveFiscalDaily?.reportAttachment?.s3Key);
  }

  get hasDesktopFiscalMonthAttachment(): boolean {
    return Boolean(this.desktopActiveFiscalMonth?.reportAttachment?.url || this.desktopActiveFiscalMonth?.reportAttachment?.s3Key);
  }

  get hasAnyDesktopFiscalAttachment(): boolean {
    return this.hasDesktopFiscalDailyAttachment || this.hasDesktopFiscalMonthAttachment;
  }

  get resolvedDesktopFiscalPreviewScope(): 'DAILY' | 'MONTHLY' {
    if (this.fiscalPreviewScope === 'MONTHLY' && this.hasDesktopFiscalMonthAttachment) return 'MONTHLY';
    if (this.fiscalPreviewScope === 'DAILY' && this.hasDesktopFiscalDailyAttachment) return 'DAILY';
    if (this.hasDesktopFiscalDailyAttachment) return 'DAILY';
    return 'MONTHLY';
  }

  private rebuildFiscalPreviewAttachments(): void {
    const scope = this.resolvedDesktopFiscalPreviewScope;
    const att = scope === 'MONTHLY'
      ? this.desktopActiveFiscalMonth?.reportAttachment
      : this.desktopActiveFiscalDaily?.reportAttachment;
    this.desktopActiveAttachments = att ? [{ ...att }] : [];
  }

  setDesktopFiscalPreviewScope(scope: 'DAILY' | 'MONTHLY'): void {
    this.fiscalPreviewScope = scope;
    this.rebuildFiscalPreviewAttachments();
  }

  private loadSavedLeftPaneMode(): 'TABLE' | 'PREVIEW' | null {
    try {
      const saved = localStorage.getItem(CODE_LINKS_LEFT_PANE_KEY);
      if (saved === 'TABLE' || saved === 'PREVIEW') return saved;
    } catch {
      // Ignore storage access failures
    }
    return null;
  }

  onLeftPaneModeChange(mode: 'TABLE' | 'PREVIEW'): void {
    this.desktopLeftPaneMode = mode;
    try {
      localStorage.setItem(CODE_LINKS_LEFT_PANE_KEY, mode);
    } catch {
      // Ignore storage access failures
    }
    if (mode === 'TABLE' && this.desktopActiveKey) {
      scrollActiveFinancesRowIntoView(`code-link-${this.desktopActiveKey}`, 'auto', 50);
    }
  }

  onPreviewOcrTextClicked(ev: { text: string; append?: boolean }): void {
    if (this.desktopHasPreview && this.drawerEditorRef?.applyOcrClickedText) {
      void this.drawerEditorRef.applyOcrClickedText(ev.text, Boolean(ev.append));
    }
  }

  onPreviewAutoFillFromOcr(ev: { tokens: any }): void {
    if (this.desktopHasPreview && this.drawerEditorRef?.applyOcrAutoFill) {
      void this.drawerEditorRef.applyOcrAutoFill(ev?.tokens);
    }
  }

  onPreviewAttachmentOcrCached(ev: { s3Key: string; ocrS3Key: string }): void {
    if (this.desktopHasPreview && this.drawerEditorRef?.markAttachmentOcrCached) {
      this.drawerEditorRef.markAttachmentOcrCached(ev.s3Key, ev.ocrS3Key);
    }
  }

  async onPreviewUploadRequested(file: File): Promise<void> {
    if (this.desktopHasPreview && this.drawerEditorRef?.uploadAttachmentFile) {
      await this.drawerEditorRef.uploadAttachmentFile(file);
    }
  }

  onDocAttachmentsUpdated(attachments: DocumentAttachmentItem[]): void {
    if (this.desktopDrawerMode !== 'DOC_EDIT') return;
    this.desktopActiveAttachments = [...(attachments || [])];
  }

  onSingleAttachmentUpdated(attachment: DocumentAttachmentItem | undefined): void {
    if (this.desktopDrawerMode === 'DELEGATION_EDIT') {
      this.desktopActiveAttachments = attachment ? [{ ...attachment }] : [];
    } else if (this.desktopDrawerMode === 'FISCAL_DAILY_EDIT') {
      if (this.desktopActiveFiscalDaily) {
        this.desktopActiveFiscalDaily.reportAttachment = attachment;
      }
      this.fiscalPreviewScope = 'DAILY';
      this.rebuildFiscalPreviewAttachments();
    }
  }

  private resetDesktopDrawerState(): void {
    this.drawerJumpSeq++;
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveKey = undefined;
    this.desktopDrawerMode = 'DOC_EDIT';
    this.desktopActiveDoc = undefined;
    this.desktopActiveAttachments = [];
    this.desktopActiveTx = undefined;
    this.desktopActiveTransfer = undefined;
    this.desktopDuplicateTransfer = undefined;
    this.desktopActiveDelegation = undefined;
    this.desktopActiveAdvance = undefined;
    this.desktopActiveMeeting = undefined;
    this.desktopActiveDeposit = undefined;
    this.desktopActiveFiscalMonth = undefined;
    this.desktopActiveFiscalDaily = undefined;
    this.desktopActiveFiscalDailyIndex = -1;
    this.desktopCompInitialId = undefined;
    this.desktopCompPreselectedDoc = undefined;
    this.desktopDrawerHistory = [];
  }

  private syncOpenDrawerEntityFromLoadedData(): void {
    if (!this.isDesktopWorkspaceOpen || this.drawerEditorRef?.hasUnsavedChanges()) return;
    if (this.desktopDrawerMode === 'DOC_EDIT' && this.desktopActiveDoc?.id) {
      const fresh = this.documents.find((d) => d.id === this.desktopActiveDoc!.id);
      if (fresh) {
        this.desktopActiveDoc = fresh;
        this.desktopActiveAttachments = [...(fresh.attachments || [])];
      }
    } else if (this.desktopDrawerMode === 'TX_EDIT' && this.desktopActiveTx?.id) {
      const fresh = this.transactions.find((t) => t.id === this.desktopActiveTx!.id);
      if (fresh) this.desktopActiveTx = fresh;
    } else if (this.desktopDrawerMode === 'TRANSFER_EDIT' && this.desktopActiveTransfer?.id) {
      const fresh = this.transfers.find((t) => t.id === this.desktopActiveTransfer!.id);
      if (fresh) this.desktopActiveTransfer = fresh;
    } else if (this.desktopDrawerMode === 'DELEGATION_EDIT' && this.desktopActiveDelegation?.id) {
      const fresh = this.delegations.find((d) => d.id === this.desktopActiveDelegation!.id);
      if (fresh) {
        this.desktopActiveDelegation = fresh;
        this.desktopActiveAttachments = fresh.delegationFormAttachment ? [{ ...fresh.delegationFormAttachment }] : [];
      }
    } else if (this.desktopDrawerMode === 'ADVANCE_EDIT' && this.desktopActiveAdvance?.id) {
      const fresh = this.advances.find((a) => a.id === this.desktopActiveAdvance!.id);
      if (fresh) this.desktopActiveAdvance = fresh;
    } else if (this.desktopDrawerMode === 'SUB_BUDGET_EDIT' && this.desktopActiveMeeting?.id) {
      const fresh = this.meetings.find((m) => m.id === this.desktopActiveMeeting!.id);
      if (fresh) this.desktopActiveMeeting = fresh;
    } else if (this.desktopDrawerMode === 'DEPOSIT_EDIT' && this.desktopActiveDeposit?.id) {
      const fresh = this.deposits.find((d) => d.id === this.desktopActiveDeposit!.id);
      if (fresh) this.desktopActiveDeposit = fresh;
    }
  }

  private async refreshAfterDrawerMutation(): Promise<void> {
    const yr = this.activeLoadedYear ?? this.stateService.activeYear;
    await this.loadYearData(yr, { silent: true, forceRefresh: true });
  }

  private captureCurrentDrawerHistory(): CodeLinksDrawerHistoryEntry | null {
    if (!this.isDesktopWorkspaceOpen) return null;
    switch (this.desktopDrawerMode) {
      case 'DOC_EDIT':
        return this.desktopActiveDoc ? { mode: 'DOC_EDIT', doc: this.desktopActiveDoc } : null;
      case 'TX_EDIT':
        return this.desktopActiveTx ? { mode: 'TX_EDIT', tx: this.desktopActiveTx } : null;
      case 'TRANSFER_EDIT':
        return this.desktopActiveTransfer ? { mode: 'TRANSFER_EDIT', transfer: this.desktopActiveTransfer } : null;
      case 'DELEGATION_EDIT':
        return this.desktopActiveDelegation ? { mode: 'DELEGATION_EDIT', delegation: this.desktopActiveDelegation } : null;
      case 'ADVANCE_EDIT':
        return this.desktopActiveAdvance ? { mode: 'ADVANCE_EDIT', advance: this.desktopActiveAdvance } : null;
      case 'SUB_BUDGET_EDIT':
        return this.desktopActiveMeeting ? { mode: 'SUB_BUDGET_EDIT', meeting: this.desktopActiveMeeting } : null;
      case 'DEPOSIT_EDIT':
        return this.desktopActiveDeposit ? { mode: 'DEPOSIT_EDIT', deposit: this.desktopActiveDeposit } : null;
      case 'FISCAL_DAILY_EDIT':
        return this.desktopActiveFiscalMonth
          ? {
              mode: 'FISCAL_DAILY_EDIT',
              fiscalMonth: this.desktopActiveFiscalMonth,
              fiscalDaily: this.desktopActiveFiscalDaily,
              fiscalDailyIndex: this.desktopActiveFiscalDailyIndex
            }
          : null;
      case 'COMPENSATIONS':
        return {
          mode: 'COMPENSATIONS',
          compInitialId: this.desktopCompInitialId,
          compPreselectedDoc: this.desktopCompPreselectedDoc
        };
    }
  }

  private pushCurrentDrawerToHistory(): void {
    const entry = this.captureCurrentDrawerHistory();
    if (entry) {
      this.desktopDrawerHistory = [...this.desktopDrawerHistory, entry];
    }
  }

  async onNavigateBackDrawer(): Promise<void> {
    if (this.desktopDrawerHistory.length === 0) return;
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;

    const prev = this.desktopDrawerHistory[this.desktopDrawerHistory.length - 1];
    this.desktopDrawerHistory = this.desktopDrawerHistory.slice(0, -1);

    switch (prev.mode) {
      case 'DOC_EDIT':
        if (prev.doc) {
          const fresh = await this.financesService.getDocumentById(prev.doc.id).catch(() => prev.doc!);
          await this.openDocumentDrawer(fresh, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'TX_EDIT':
        if (prev.tx) {
          const fresh = await this.financesService.getTransactionById(prev.tx.id).catch(() => prev.tx!);
          await this.openTransactionDrawer(fresh, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'TRANSFER_EDIT':
        if (prev.transfer) await this.openTransferDrawer(prev.transfer, { skipUnsavedCheck: true, preserveHistory: true });
        break;
      case 'DELEGATION_EDIT':
        if (prev.delegation) await this.openDelegationDrawer(prev.delegation, { skipUnsavedCheck: true, preserveHistory: true });
        break;
      case 'ADVANCE_EDIT':
        if (prev.advance) await this.openAdvanceDrawer(prev.advance, { skipUnsavedCheck: true, preserveHistory: true });
        break;
      case 'SUB_BUDGET_EDIT':
        if (prev.meeting) await this.openSubBudgetDrawer(prev.meeting, { skipUnsavedCheck: true, preserveHistory: true });
        break;
      case 'DEPOSIT_EDIT':
        if (prev.deposit) await this.openDepositDrawer(prev.deposit, { skipUnsavedCheck: true, preserveHistory: true });
        break;
      case 'FISCAL_DAILY_EDIT':
        if (prev.fiscalMonth) {
          await this.openFiscalDailyDrawer(prev.fiscalMonth, prev.fiscalDaily, prev.fiscalDailyIndex ?? -1, {
            skipUnsavedCheck: true,
            preserveHistory: true
          });
        }
        break;
      case 'COMPENSATIONS':
        this.desktopDrawerMode = 'COMPENSATIONS';
        this.desktopCompInitialId = prev.compInitialId;
        this.desktopCompPreselectedDoc = prev.compPreselectedDoc;
        this.desktopCompNonce++;
        this.isDesktopWorkspaceOpen = true;
        break;
    }
  }

  async openItem(item: LinkedBudgetObjectItem, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    this.desktopActiveKey = item.key;

    switch (item.kind) {
      case 'DOCUMENT':
        if (item.rawRef) await this.openDocumentDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'TRANSACTION':
        if (item.rawRef) await this.openTransactionDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'DELEGATION':
        if (item.rawRef) await this.openDelegationDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'ADVANCE':
        if (item.rawRef) await this.openAdvanceDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'SUB_BUDGET':
        if (item.rawRef) await this.openSubBudgetDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'TRANSFER':
        if (item.rawRef) await this.openTransferDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'DEPOSIT':
        if (item.rawRef) await this.openDepositDrawer(item.rawRef, { rowDomKey: item.key });
        break;
      case 'FISCAL_DAILY':
        if (item.parentFiscalMonth) {
          await this.openFiscalDailyDrawer(item.parentFiscalMonth, item.rawRef, item.dailyIndex ?? -1, {
            rowDomKey: item.key
          });
        }
        break;
    }
  }

  private async confirmSwitchDrawer(skipCheck?: boolean): Promise<boolean> {
    if (!this.isDesktopWorkspaceOpen || skipCheck) return true;
    return confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
  }

  private async openDocumentDrawer(
    doc: DocumentRecord,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      const wasDocEdit = this.isDesktopWorkspaceOpen && this.desktopDrawerMode === 'DOC_EDIT';
      if (wasDocEdit && this.desktopActiveDoc?.id === doc.id) return;
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'DOC_EDIT';
      this.desktopActiveDoc = doc;
      this.desktopActiveAttachments = [...(doc.attachments || [])];
      const savedPref = this.loadSavedLeftPaneMode();
      if (!wasDocEdit) {
        this.desktopLeftPaneMode = savedPref || (this.desktopActiveAttachments.length > 0 ? 'PREVIEW' : 'TABLE');
      } else if (!savedPref && this.desktopLeftPaneMode === 'TABLE' && this.desktopActiveAttachments.length > 0) {
        this.desktopLeftPaneMode = 'PREVIEW';
      }
      this.isDesktopWorkspaceOpen = true;
      if (options?.rowDomKey) {
        scrollActiveFinancesRowIntoView(`code-link-${options.rowDomKey}`, 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: DocumentEditModalComponent,
      componentProps: {
        document: doc,
        year: doc.year || this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived && this.canViewDocuments
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDocument || data?.externalChanges) {
      await this.refreshAfterDrawerMutation();
    }
  }

  private async openTransactionDrawer(
    tx: BankTransactionRecord,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen && this.desktopDrawerMode === 'TX_EDIT' && this.desktopActiveTx?.id === tx.id) return;
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'TX_EDIT';
      this.desktopActiveTx = tx;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: TransactionOptionsModalComponent,
      componentProps: { transaction: tx, year: this.stateService.activeYear, canEdit: this.canEdit && !this.isArchived }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || role === 'flagged' || data?.savedTransaction) {
      await this.refreshAfterDrawerMutation();
    }
  }

  private async openTransferDrawer(
    tr: InternalTransfer,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; duplicateFrom?: InternalTransfer; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      if (
        !options?.duplicateFrom &&
        this.isDesktopWorkspaceOpen &&
        this.desktopDrawerMode === 'TRANSFER_EDIT' &&
        this.desktopActiveTransfer?.id === tr.id &&
        !this.desktopDuplicateTransfer
      ) {
        return;
      }
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'TRANSFER_EDIT';
      this.desktopActiveTransfer = options?.duplicateFrom ? undefined : tr;
      this.desktopDuplicateTransfer = options?.duplicateFrom;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: TransferEditModalComponent,
      componentProps: {
        transfer: options?.duplicateFrom ? undefined : tr,
        duplicateFrom: options?.duplicateFrom,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedTransfer) {
      await this.refreshAfterDrawerMutation();
    }
  }

  async onDuplicateTransferInDrawer(tr: InternalTransfer): Promise<void> {
    await this.openTransferDrawer(tr, { duplicateFrom: tr, preserveHistory: true });
  }

  private async openDelegationDrawer(
    del: DelegationRecord,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen && this.desktopDrawerMode === 'DELEGATION_EDIT' && this.desktopActiveDelegation?.id === del.id) {
        return;
      }
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'DELEGATION_EDIT';
      this.desktopActiveDelegation = del;
      this.desktopActiveAttachments = del.delegationFormAttachment ? [{ ...del.delegationFormAttachment }] : [];
      const savedPref = this.loadSavedLeftPaneMode();
      this.desktopLeftPaneMode = savedPref || (this.desktopActiveAttachments.length > 0 ? 'PREVIEW' : 'TABLE');
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: DelegationEditModalComponent,
      componentProps: {
        delegation: del,
        year: del.year || this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        transactions: this.transactions,
        defaultDiemsBudgetLineCode: this.budget?.diemsBudgetLineCode
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDelegation) {
      await this.refreshAfterDrawerMutation();
    }
  }

  private async openAdvanceDrawer(
    adv: AdvanceRecord,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; allAdvances?: AdvanceRecord[]; rowDomKey?: string }
  ): Promise<void> {
    const advancesPool = options?.allAdvances || this.advances;
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen && this.desktopDrawerMode === 'ADVANCE_EDIT' && this.desktopActiveAdvance?.id === adv.id) {
        return;
      }
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'ADVANCE_EDIT';
      this.desktopActiveAdvance = adv;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: AdvanceEditModalComponent,
      componentProps: {
        advance: adv,
        year: adv.year || this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        transactions: this.transactions,
        existingAdvances: advancesPool
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedAdvance) {
      await this.refreshAfterDrawerMutation();
    }
  }

  private async openSubBudgetDrawer(
    meeting: MeetingRecord,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen && this.desktopDrawerMode === 'SUB_BUDGET_EDIT' && this.desktopActiveMeeting?.id === meeting.id) {
        return;
      }
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'SUB_BUDGET_EDIT';
      this.desktopActiveMeeting = meeting;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: SubBudgetEditModalComponent,
      componentProps: {
        meeting,
        year: meeting.year || this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedMeeting) {
      await this.refreshAfterDrawerMutation();
    }
  }

  private async openDepositDrawer(
    deposit: TermDeposit,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen && this.desktopDrawerMode === 'DEPOSIT_EDIT' && this.desktopActiveDeposit?.id === deposit.id) {
        return;
      }
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'DEPOSIT_EDIT';
      this.desktopActiveDeposit = deposit;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: DepositEditModalComponent,
      componentProps: {
        deposit,
        year: deposit.year || this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDeposit) {
      await this.refreshAfterDrawerMutation();
    }
  }

  private async openFiscalDailyDrawer(
    monthReport: FiscalMonthlyReport,
    dailyReport: FiscalDailyReport | undefined,
    dailyIndex: number,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; rowDomKey?: string }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      if (!(await this.confirmSwitchDrawer(options?.skipUnsavedCheck))) return;
      if (!options?.preserveHistory) this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'FISCAL_DAILY_EDIT';
      this.desktopActiveFiscalMonth = monthReport;
      this.desktopActiveFiscalDaily = dailyReport;
      this.desktopActiveFiscalDailyIndex = dailyIndex;
      this.fiscalPreviewScope = dailyReport?.reportAttachment ? 'DAILY' : 'MONTHLY';
      this.rebuildFiscalPreviewAttachments();
      const savedPref = this.loadSavedLeftPaneMode();
      this.desktopLeftPaneMode = savedPref || (this.desktopActiveAttachments.length > 0 ? 'PREVIEW' : 'TABLE');
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: FiscalDailyReportModalComponent,
      componentProps: {
        monthReport,
        dailyReport,
        dailyIndex,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedReport) {
      await this.refreshAfterDrawerMutation();
    }
  }

  // ==================== Nested Drawer Links ====================

  async onDrawerOpenDocumentRequested(ev: { docId: string; year?: number }): Promise<void> {
    if (!ev?.docId) return;
    if (!(await this.confirmSwitchDrawer(false))) return;

    const seq = ++this.drawerJumpSeq;
    const freshDoc = await this.financesService.getDocumentById(ev.docId).catch(() => null);
    if (seq !== this.drawerJumpSeq) return;
    const targetDoc = freshDoc || this.documents.find((d) => d.id === ev.docId);
    if (!targetDoc) {
      this.navService.jumpToDocument(ev.docId, ev.year || this.stateService.activeYear, { openEditor: true });
      return;
    }
    this.pushCurrentDrawerToHistory();
    await this.openDocumentDrawer(targetDoc, { skipUnsavedCheck: true, preserveHistory: true });
  }

  async onDrawerOpenTransactionRequested(ev: { txId: string; year?: number }): Promise<void> {
    if (!ev?.txId) return;
    if (!(await this.confirmSwitchDrawer(false))) return;

    const seq = ++this.drawerJumpSeq;
    const localTx = this.transactions.find((t) => t.id === ev.txId);
    const tx = localTx || (await this.financesService.getTransactionById(ev.txId).catch(() => null));
    if (seq !== this.drawerJumpSeq) return;
    if (!tx) {
      this.navService.jumpToTransaction(ev.txId, ev.year || this.stateService.activeYear, { openEditor: true });
      return;
    }
    this.pushCurrentDrawerToHistory();
    await this.openTransactionDrawer(tx, { skipUnsavedCheck: true, preserveHistory: true });
  }

  async onDrawerOpenDelegationRequested(ev: { delegationId: string; year?: number }): Promise<void> {
    if (!ev?.delegationId) return;
    if (!(await this.confirmSwitchDrawer(false))) return;

    const seq = ++this.drawerJumpSeq;
    const targetYear = ev.year || this.stateService.activeYear;
    let found = this.delegations.find((d) => d.id === ev.delegationId);
    if (!found) {
      const list = await this.financesService.getDelegations(targetYear, { skipSign: true }).catch(() => []);
      if (seq !== this.drawerJumpSeq) return;
      found = list.find((d) => d.id === ev.delegationId);
    }
    if (!found) {
      this.navService.jumpToDelegation(ev.delegationId, targetYear, { openEditor: true });
      return;
    }
    this.pushCurrentDrawerToHistory();
    await this.openDelegationDrawer(found, { skipUnsavedCheck: true, preserveHistory: true });
  }

  async onDrawerOpenAdvanceRequested(ev: { advanceId: string; year?: number }): Promise<void> {
    if (!ev?.advanceId) return;
    if (!(await this.confirmSwitchDrawer(false))) return;

    const seq = ++this.drawerJumpSeq;
    const activeYr = this.stateService.activeYear;
    const yearsToTry = Array.from(new Set([ev.year || activeYr, activeYr, activeYr - 1, activeYr + 1]));
    let found = this.advances.find((a) => a.id === ev.advanceId);
    let allAdvances = this.advances;
    if (!found) {
      for (const yr of yearsToTry) {
        const list = await this.financesService.getAdvances(yr).catch(() => []);
        if (seq !== this.drawerJumpSeq) return;
        const match = list.find((a) => a.id === ev.advanceId);
        if (match) {
          found = match;
          allAdvances = list;
          break;
        }
      }
    }
    if (!found) {
      this.navService.jumpToAdvance(ev.advanceId, ev.year || activeYr, { openEditor: true });
      return;
    }
    this.pushCurrentDrawerToHistory();
    await this.openAdvanceDrawer(found, { skipUnsavedCheck: true, preserveHistory: true, allAdvances });
  }

  async onDrawerOpenCompensationRequested(ev: { compId?: string; preselectedDoc?: DocumentRecord }): Promise<void> {
    if (!(await this.confirmSwitchDrawer(false))) return;
    const targetDoc = ev?.preselectedDoc || this.desktopActiveDoc;
    this.pushCurrentDrawerToHistory();
    this.desktopDrawerMode = 'COMPENSATIONS';
    this.desktopCompInitialId = ev?.compId;
    this.desktopCompPreselectedDoc = targetDoc;
    this.desktopActiveAttachments = [];
    this.desktopCompNonce++;
    this.isDesktopWorkspaceOpen = true;
  }

  async onDrawerOpenTargetRequested(ev: { targetType: string; targetId: string; year?: number }): Promise<void> {
    if (!ev?.targetId) return;
    if (ev.targetType === 'DOCUMENT') {
      await this.onDrawerOpenDocumentRequested({ docId: ev.targetId, year: ev.year });
    } else if (ev.targetType === 'DELEGATION') {
      await this.onDrawerOpenDelegationRequested({ delegationId: ev.targetId, year: ev.year });
    } else if (ev.targetType === 'ADVANCE') {
      await this.onDrawerOpenAdvanceRequested({ advanceId: ev.targetId, year: ev.year });
    } else if (ev.targetType === 'BANK_TRANSACTION') {
      await this.onDrawerOpenTransactionRequested({ txId: ev.targetId, year: ev.year });
    }
  }

  // ==================== Drawer Save / Close ====================

  onDesktopDocSaved(doc: DocumentRecord): void {
    this.desktopActiveDoc = doc;
    this.desktopActiveAttachments = [...(doc.attachments || [])];
    void this.refreshAfterDrawerMutation();
  }

  onDesktopEntitySaved(): void {
    void this.refreshAfterDrawerMutation();
  }

  onDesktopDelegationSaved(del: DelegationRecord): void {
    this.desktopActiveDelegation = del;
    this.desktopActiveAttachments = del.delegationFormAttachment ? [{ ...del.delegationFormAttachment }] : [];
    void this.refreshAfterDrawerMutation();
  }

  onDesktopFiscalSaved(ev: { savedReport: FiscalMonthlyReport; savedDailyId: string }): void {
    if (ev?.savedReport) {
      this.desktopActiveFiscalMonth = ev.savedReport;
      const idx = (ev.savedReport.dailyReports || []).findIndex((d) => d.id === ev.savedDailyId);
      if (idx >= 0) {
        this.desktopActiveFiscalDailyIndex = idx;
        this.desktopActiveFiscalDaily = ev.savedReport.dailyReports[idx];
      }
      this.rebuildFiscalPreviewAttachments();
    }
    void this.refreshAfterDrawerMutation();
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.resetDesktopDrawerState();
    }
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean; changed?: boolean; skipUnsavedCheck?: boolean }): Promise<void> {
    if (!ev?.skipUnsavedCheck) {
      const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canClose) return;
    }
    const hadExternalChanges = Boolean(ev?.externalChanges || ev?.changed);
    if (this.desktopDrawerMode === 'COMPENSATIONS' && this.desktopDrawerHistory.length > 0) {
      const prev = this.desktopDrawerHistory[this.desktopDrawerHistory.length - 1];
      if (prev.mode === 'DOC_EDIT' && prev.doc) {
        await this.onNavigateBackDrawer();
        if (hadExternalChanges) await this.refreshAfterDrawerMutation();
        return;
      }
    }
    this.resetDesktopDrawerState();
    if (hadExternalChanges) {
      await this.refreshAfterDrawerMutation();
    }
  }
}
