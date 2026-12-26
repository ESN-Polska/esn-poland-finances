import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { AlertController, ToastController, LoadingController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { KsefSyncService } from '../../../../services/ksef-sync.service';
import { AppService } from '../../../../app.service';
import { copyTextToClipboard } from '../../../../utils/clipboard-utils';
import { getWarsawTodayIso } from '../../../../utils/nbp-currency.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';
import {
  DocumentAttachmentItem,
  DocumentRecord,
  evaluateDocumentReconciliation,
  isDocumentOverdue,
  round2
} from '@models/accounting-document.model';
import { formatNip } from '@models/nip.util';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import {
  SectionSubAccount,
  InternalTransfer,
  DelegationRecord,
  AdvanceRecord,
  computeSectionOverdueSummary,
  getSectionOriginYear
} from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AppPermission, resolveLocalizedAppTitles } from '@models/configurations.model';
import {
  computeRemainingDocumentAmountPln,
  extractDelegationLinkedTransactions,
  extractDocumentLinkedTransactions,
  getDocumentTargetNips,
  getMatchedSectionIssuedDocuments,
  getSectionDelegationAmount as calcSectionDelegationAmount,
  isDocumentInSectionYear,
  LinkedTransactionSummary,
  resolveSectionDocAllocationAmount
} from '@models/section-execution.util';
import { buildOverduePaymentReminder } from '@models/overdue-reminder.util';
import { resolveMySectionPortalUrl } from '../../../../utils/app-url.util';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';
import { SectionEditModalComponent } from '../../modals/section-edit-modal/section-edit-modal.component';
import { DocumentEditModalComponent } from '../../modals/document-edit-modal/document-edit-modal.component';
import { TransactionOptionsModalComponent } from '../../modals/transaction-options-modal/transaction-options-modal.component';
import { TransferEditModalComponent } from '../../modals/transfer-edit-modal/transfer-edit-modal.component';
import { DelegationEditModalComponent } from '../../modals/delegation-edit-modal/delegation-edit-modal.component';
import { AdvanceEditModalComponent } from '../../modals/advance-edit-modal/advance-edit-modal.component';
import { CompensationModalComponent } from '../../modals/compensation-modal/compensation-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';

export type SectionDesktopDrawerMode =
  | 'SECTION_EDIT'
  | 'DOC_EDIT'
  | 'COMPENSATIONS'
  | 'TX_EDIT'
  | 'TRANSFER_EDIT'
  | 'DELEGATION_EDIT'
  | 'ADVANCE_EDIT';

export interface SectionDrawerHistoryEntry {
  mode: SectionDesktopDrawerMode;
  section?: SectionSubAccount;
  doc?: DocumentRecord;
  tx?: BankTransactionRecord;
  transfer?: InternalTransfer;
  delegation?: DelegationRecord;
  advance?: AdvanceRecord;
  compInitialId?: string;
  compPreselectedDoc?: DocumentRecord;
}

const SECTIONS_LEFT_PANE_STORAGE_KEY = 'esn-finances-sections-left-pane';

export interface SectionDrilldownEntry {
  kind: 'DOCUMENT' | 'TRANSACTION' | 'TRANSFER' | 'DELEGATION';
  date: string;
  title: string;
  subtitle: string;
  flowType: 'REVENUE' | 'EXPENSE';
  amountPln: number;
  displayAmount: number;
  currency: 'PLN' | 'EUR';
  doc?: DocumentRecord;
  tx?: BankTransactionRecord;
  transfer?: InternalTransfer;
  delegation?: DelegationRecord;
  transferDirectionTag?: string;
  transferInflow?: boolean;
  linkedTransactions?: LinkedTransactionSummary[];
}

export type DrawerEditorInstance = FinancesDrawerEditor & {
  applyOcrClickedText?: (text: string, append?: boolean) => void | Promise<void>;
  applyOcrAutoFill?: (autoFill: any) => void | Promise<void>;
  markAttachmentOcrCached?: (s3Key: string, data: any) => void;
  uploadAttachmentFile?: (file: File) => Promise<void>;
  activeOcrFieldLabel?: string;
  activeOcrFieldKind?: any;
  hasExternalChanges?: boolean;
};

@Component({
  selector: 'app-sections-subtab',
  templateUrl: './sections-subtab.component.html',
  styleUrls: ['./sections-subtab.component.scss']
})
export class SectionsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild('drawerEditor') drawerEditorRef?: DrawerEditorInstance;

  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  private ksefSyncService = inject(KsefSyncService);
  public app = inject(AppService);
  private alertCtrl = inject(AlertController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private modalCtrl = inject(ModalController);
  private translate = inject(TranslateService);
  private route = inject(ActivatedRoute);

  sections: SectionSubAccount[] = [];
  transactions: BankTransactionRecord[] = [];
  transfers: InternalTransfer[] = [];
  delegations: DelegationRecord[] = [];
  documents: DocumentRecord[] = [];
  fallbackEurRate: number = 1;
  private txMap: Map<string, BankTransactionRecord> = new Map();
  private delegationPayoutTxIds: Set<string> = new Set();

  loading: boolean = true;
  loadingOperations: boolean = false;
  readonly skeletonRows = Array.from({ length: 8 });
  searchQuery: string = '';
  overdueOnly: boolean = false;
  expandedSectionId: string | null = null;
  highlightedSectionId: string | null = null;

  private activeLoadedYear: number | null = null;
  private operationsLoadedYear: number | null = null;
  private operationsLoadPromise: Promise<void> | null = null;
  private pendingTargetKey: string | null = null;
  private pendingOpenTargetKey: string | null = null;
  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private subs: Subscription[] = [];

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopDrawerMode: SectionDesktopDrawerMode = 'SECTION_EDIT';
  desktopLeftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  desktopActiveSection?: SectionSubAccount;
  desktopActiveDoc?: DocumentRecord;
  desktopActiveAttachments: DocumentAttachmentItem[] = [];
  desktopActiveTx?: BankTransactionRecord;
  desktopActiveTransfer?: InternalTransfer;
  desktopActiveDelegation?: DelegationRecord;
  desktopActiveAdvance?: AdvanceRecord;
  desktopAdvancesList: AdvanceRecord[] = [];
  desktopCompInitialId?: string;
  desktopCompPreselectedDoc?: DocumentRecord;
  desktopCompNonce: number = 0;
  desktopDrawerHistory: SectionDrawerHistoryEntry[] = [];
  private drawerJumpSeq = 0;

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'] || this.route.snapshot.queryParams['code'];
    if (snapTarget) {
      this.pendingTargetKey = snapTarget;
      this.stateService.cancelPendingScrollRestore('SECTIONS');
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'SECTIONS' && (target.targetId || target.code)) {
          this.stateService.cancelPendingScrollRestore('SECTIONS');
          this.pendingTargetKey = target.targetId || target.code || null;
          if (target.openEditor) {
            this.pendingOpenTargetKey = this.pendingTargetKey;
          } else if (this.isDesktopWorkspaceOpen && (this.desktopDrawerMode !== 'SECTION_EDIT' || this.desktopActiveSection?.id !== target.targetId)) {
            if (!this.drawerEditorRef?.hasUnsavedChanges()) {
              this.pendingOpenTargetKey = this.pendingTargetKey;
            } else {
              this.resetDesktopDrawerState();
            }
          }
          if (this.pendingTargetKey && !this.loading && this.sections.length > 0) {
            this.resolveHighlightTarget(this.pendingTargetKey);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'SECTIONS',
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
      load: (year, opts) => this.loadSectionsData(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.ksefSyncService.syncCompleted$.subscribe((summary) => {
        if (
          this.stateService.activeSubtab === 'SECTIONS' &&
          summary &&
          (summary.createdCount > 0 || summary.updatedCount > 0)
        ) {
          this.loadSectionsData(this.stateService.activeYear, { silent: true });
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
    const saved = this.stateService.getSubtabViewState('SECTIONS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';

    const f = saved.filters || {};
    if (f['expandedSectionId'] !== undefined) {
      this.expandedSectionId = f['expandedSectionId'] || null;
    } else if (reset) {
      this.expandedSectionId = null;
    }
    if (f['overdueOnly'] !== undefined) {
      this.overdueOnly = Boolean(f['overdueOnly']);
    } else if (reset) {
      this.overdueOnly = false;
    }
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'SECTIONS',
      {
        searchQuery: this.searchQuery,
        filters: {
          expandedSectionId: this.expandedSectionId || '',
          overdueOnly: this.overdueOnly
        }
      },
      year
    );
  }

  toggleOverdueFilter(): void {
    this.stateService.cancelPendingScrollRestore('SECTIONS');
    this.overdueOnly = !this.overdueOnly;
    this.saveViewState();
  }

  clearOverdueFilter(): void {
    this.stateService.cancelPendingScrollRestore('SECTIONS');
    this.overdueOnly = false;
    this.saveViewState();
  }

  onSearchInputChange(): void {
    this.stateService.cancelPendingScrollRestore('SECTIONS');
    this.saveViewState();
  }

  clearSearch(): void {
    this.stateService.cancelPendingScrollRestore('SECTIONS');
    this.searchQuery = '';
    this.saveViewState();
  }

  private resolveHighlightTarget(targetKey: string): void {
    const key = (targetKey || '').trim();
    const keyLower = key.toLowerCase();
    const match = this.sections.find((s) => {
      const sCode = (s.sectionCode || (s as any).code || '').trim().toLowerCase();
      return s.id === key || (keyLower && sCode === keyLower);
    });
    if (!match) return;

    if (this.searchQuery && !this.filteredSections.some((s) => s.id === match.id)) {
      this.searchQuery = '';
    }
    if (this.overdueOnly && !this.filteredSections.some((s) => s.id === match.id)) {
      this.overdueOnly = false;
    }
    this.highlightedSectionId = match.id;
    this.pendingTargetKey = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedSectionId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
    scrollActiveFinancesRowIntoView(`section-${match.id}`, 'smooth', 100);
    if (this.pendingOpenTargetKey) {
      this.pendingOpenTargetKey = null;
      void this.openEditSectionModal(match, undefined, { skipUnsavedCheck: true });
    }
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('SECTIONS');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get isGrossMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  async loadSectionsData(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('SECTIONS');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.pendingTargetKey || this.highlightedSectionId);
    try {
      this.operationsLoadedYear = null;
      this.operationsLoadPromise = null;
      if (!silent || this.activeLoadedYear !== year) {
        this.transactions = [];
        this.transfers = [];
        this.delegations = [];
        this.documents = [];
        this.txMap.clear();
        this.delegationPayoutTxIds.clear();
      }

      const currentYearSections = await this.financesService.getSections(year);
      if (seq !== this.loadSeq) return;

      // If a section was deactivated in a prior year, it shouldn't show in current year unless already persisted in current year
      const visibleSections = (currentYearSections || []).filter((s) => {
        if (s.deactivatedAtYear && s.deactivatedAtYear < year && !s.isActive) {
          return false;
        }
        return true;
      });
      this.sections = visibleSections;
      if (
        this.isDesktopWorkspaceOpen &&
        this.desktopDrawerMode === 'SECTION_EDIT' &&
        this.desktopActiveSection?.id &&
        !this.drawerEditorRef?.hasUnsavedChanges()
      ) {
        const refreshed = this.sections.find((s) => s.id === this.desktopActiveSection!.id);
        if (refreshed) {
          this.desktopActiveSection = refreshed;
        }
      }

      if (this.expandedSectionId && !this.sections.some((s) => s.id === this.expandedSectionId)) {
        this.expandedSectionId = null;
      }

      if (this.expandedSectionId) {
        void this.ensureOperationsLoaded(year, silent);
      }

      if (this.pendingTargetKey) {
        this.resolveHighlightTarget(this.pendingTargetKey);
      }
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load sections data', err);
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedSectionId) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('SECTIONS');
          }
        } else {
          this.stateService.notifyContentRendered('SECTIONS', year);
        }
      }
    }
  }

  private async ensureOperationsLoaded(year: number, forceReload = false): Promise<void> {
    if (!forceReload && this.operationsLoadedYear === year) return;
    if (this.operationsLoadPromise && !forceReload) return this.operationsLoadPromise;

    this.loadingOperations = true;
    const loader = (async () => {
      try {
        const [txs, transfers, delegations, docsCurr, docsPrev, docsNext, budget] = await Promise.all([
          this.financesService.getTransactions(year).catch(() => []),
          this.financesService.getTransfers(year).catch(() => []),
          this.financesService.getDelegations(year, { skipSign: true }).catch(() => []),
          this.financesService.getDocuments(year, { skipSign: true }).catch(() => []),
          this.financesService.getDocuments(year - 1, { skipSign: true }).catch(() => []),
          this.financesService.getDocuments(year + 1, { skipSign: true }).catch(() => []),
          this.financesService.getBudget(year, { skipExecution: true }).catch(() => null)
        ]);

        if (this.activeLoadedYear !== year) return;

        this.transactions = txs || [];
        this.transfers = transfers || [];
        this.delegations = delegations || [];
        this.fallbackEurRate = Number(budget?.openingBalances?.eurExchangeRate) || 1;

        this.txMap = new Map<string, BankTransactionRecord>();
        for (const t of this.transactions) {
          if (t?.id) this.txMap.set(t.id, t);
        }
        this.delegationPayoutTxIds = new Set<string>();
        for (const d of this.delegations) {
          if (d.payoutTxId) this.delegationPayoutTxIds.add(d.payoutTxId);
        }

        const docsById = new Map<string, DocumentRecord>();
        for (const list of [docsCurr, docsPrev, docsNext]) {
          for (const d of list || []) {
            if (d?.id && !docsById.has(d.id)) {
              docsById.set(d.id, d);
            }
          }
        }
        this.documents = Array.from(docsById.values());
        this.operationsLoadedYear = year;
        this.syncOpenDrawerEntityFromLoadedData();
      } catch (err) {
        console.error('Failed to lazy-load section operations', err);
      } finally {
        if (this.operationsLoadPromise === loader) {
          this.loadingOperations = false;
          this.operationsLoadPromise = null;
        }
      }
    })();

    this.operationsLoadPromise = loader;
    return loader;
  }

  get overdueSectionsCount(): number {
    return this.sections.filter((s) => this.getSectionIssuedDocsSummary(s).overdueCount > 0).length;
  }

  get filteredSections(): SectionSubAccount[] {
    let list = this.sections;
    if (this.overdueOnly) {
      list = list.filter((s) => this.getSectionIssuedDocsSummary(s).overdueCount > 0);
    }
    if (!this.searchQuery.trim()) return list;
    const raw = this.searchQuery.trim();
    const q = normalizeSearchText(raw);
    const qDigits = raw.replace(/[^0-9]/g, '');
    return list.filter(
      (s) =>
        matchesSearch(s.sectionCode, q) ||
        matchesSearch(s.sectionName, q) ||
        matchesSearch(s.universityName, q) ||
        (qDigits && s.getAllNips().some((nip) => nip.includes(qDigits)))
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
      user.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.DOCUMENTS)
    );
  }

  formatNipDisplay(nip: string): string {
    return formatNip(nip);
  }

  async copyChipValue(value: string | undefined, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const clean = (value || '').trim();
    if (!clean) return;
    const copied = await copyTextToClipboard(clean);
    if (!copied) return;
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('COMMON.VALUE_COPIED', { value: clean }),
      duration: 1800,
      color: 'success'
    });
    await toast.present();
  }

  getSectionIssuedDocuments(section: SectionSubAccount): DocumentRecord[] {
    const activeYear = this.stateService.activeYear;
    const todayIso = getWarsawTodayIso();
    const isGross = this.isGrossMode;
    const matched = getMatchedSectionIssuedDocuments(section, this.documents, activeYear);
    return [...matched].sort((a, b) => {
      const aOverdue = isDocumentOverdue(a, isGross, todayIso) ? 1 : 0;
      const bOverdue = isDocumentOverdue(b, isGross, todayIso) ? 1 : 0;
      if (aOverdue !== bOverdue) return bOverdue - aOverdue;
      return String(b.issuedOn || '').localeCompare(String(a.issuedOn || ''));
    });
  }

  getSectionIssuedDocsSummary(section: SectionSubAccount): {
    totalCount: number;
    overdueCount: number;
    overdueAmountPln: number;
  } {
    const activeYear = this.stateService.activeYear;
    const todayIso = getWarsawTodayIso();
    if (this.operationsLoadedYear === activeYear) {
      const docs = getMatchedSectionIssuedDocuments(section, this.documents, activeYear);
      let overdueCount = 0;
      let overdueAmountPln = 0;
      for (const doc of docs) {
        if (!isDocumentOverdue(doc, this.isGrossMode, todayIso)) continue;
        overdueCount++;
        overdueAmountPln += computeRemainingDocumentAmountPln(doc, this.isGrossMode, this.fallbackEurRate);
      }
      return {
        totalCount: docs.length,
        overdueCount,
        overdueAmountPln: round2(overdueAmountPln)
      };
    }

    const totalCount = Number(section.issuedDocsCount) || 0;
    if (Array.isArray(section.issuedDocsPendingDeadlines)) {
      const summary = computeSectionOverdueSummary(section.issuedDocsPendingDeadlines, todayIso);
      return { totalCount, overdueCount: summary.overdueCount, overdueAmountPln: summary.overdueAmountPln };
    }
    return {
      totalCount,
      overdueCount: Number(section.overdueIssuedDocsCount) || 0,
      overdueAmountPln: Number(section.overdueIssuedDocsAmountPln) || 0
    };
  }

  formatPlnAmount(amount: number): string {
    return formatExportAmount(
      amount,
      'PLN',
      this.app.numberFormatLocale,
      this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD'
    );
  }

  isIssuedDocOverdue(doc: DocumentRecord): boolean {
    return isDocumentOverdue(doc, this.isGrossMode, getWarsawTodayIso());
  }

  getSectionOverdueDocuments(section: SectionSubAccount): DocumentRecord[] {
    return this.getSectionIssuedDocuments(section).filter((doc) => this.isIssuedDocOverdue(doc));
  }

  async copyOverdueReminder(
    section: SectionSubAccount,
    event?: Event,
    singleDoc?: DocumentRecord
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit) return;
    const docs = singleDoc ? [singleDoc] : this.getSectionOverdueDocuments(section);
    if (docs.length === 0) return;

    const fc = this.app.configurations?.financesConfig;
    const titles = resolveLocalizedAppTitles(this.app.configurations);
    const res = buildOverduePaymentReminder({
      sectionName: section.sectionName || section.sectionCode,
      docs,
      matchTypeResolver: (doc) => this.getIssuedDocMatchType(section, doc),
      isGrossMode: this.isGrossMode,
      template: fc?.overdueReminderTemplate,
      snippets: fc?.overdueReminderSnippets,
      graceDays: fc?.overdueReminderGraceDays,
      todayIso: getWarsawTodayIso(),
      appTitleEN: titles.en,
      appTitlePL: titles.pl,
      mySectionUrl: resolveMySectionPortalUrl()
    });

    const copied = await copyTextToClipboard(res.message);
    if (!copied) {
      const errToast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.COPY_FAILED'),
        duration: 2400,
        color: 'danger'
      });
      await errToast.present();
      return;
    }

    const msgKey = singleDoc
      ? 'FINANCES.SECTIONS.REMINDER_COPIED_SINGLE'
      : 'FINANCES.SECTIONS.REMINDER_COPIED_BULK';
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(msgKey, {
        section: section.sectionName || section.sectionCode,
        count: res.overdueCount,
        invoice: singleDoc?.invoiceNumber || ''
      }),
      duration: 2400,
      color: 'success'
    });
    await toast.present();
  }

  getDocLinkedTransactions(doc: DocumentRecord): LinkedTransactionSummary[] {
    return extractDocumentLinkedTransactions(doc, this.txMap);
  }

  getDelegationLinkedTransactions(del: DelegationRecord): LinkedTransactionSummary[] {
    return extractDelegationLinkedTransactions(del, this.txMap);
  }

  isXmlAttachment(att: any): boolean {
    const ct = String(att?.contentType || '').toLowerCase();
    const fn = String(att?.fileName || att?.name || '').toLowerCase();
    return ct.includes('xml') || fn.endsWith('.xml');
  }

  getIssuedDocMatchType(section: SectionSubAccount, doc: DocumentRecord): 'SECTION' | 'UNIVERSITY' | 'BOTH' {
    const docNips = getDocumentTargetNips(doc);
    const secMatch = (section.sectionNips || []).some((n) => docNips.includes(n));
    const uniMatch = (section.universityNips || []).some((n) => docNips.includes(n));
    if (secMatch && uniMatch) return 'BOTH';
    if (uniMatch) return 'UNIVERSITY';
    return 'SECTION';
  }

  isIssuedDocDiscrepancy(doc: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(doc, this.isGrossMode).status === 'DISCREPANCY';
  }

  isIssuedDocPaid(doc: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(doc, this.isGrossMode).status === 'PAID';
  }

  isIssuedDocPartiallyPaid(doc: DocumentRecord): boolean {
    return evaluateDocumentReconciliation(doc, this.isGrossMode).status === 'PARTIALLY_PAID';
  }

  async openDocumentModal(
    doc: DocumentRecord,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopViewport) {
      await this.openDocumentInDrawer(doc, options);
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

  get totalSectionsSaldo(): number {
    return this.filteredSections.reduce((sum, s) => sum + (s.saldo ?? s.currentBalance ?? 0), 0);
  }

  toggleDrilldown(sectionId: string): void {
    this.expandedSectionId = this.expandedSectionId === sectionId ? null : sectionId;
    this.saveViewState();
    if (this.expandedSectionId) {
      const yr = this.activeLoadedYear ?? this.stateService.activeYear;
      void this.ensureOperationsLoaded(yr);
    }
  }

  getSectionUnifiedOperations(sectionCode: string): SectionDrilldownEntry[] {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    if (!codeLower) return [];
    const activeYear = this.stateService.activeYear;
    const isGross = this.isGrossMode;
    const entries: SectionDrilldownEntry[] = [];

    // 1. Documents allocated to this section code (+ their linked bank transactions)
    for (const doc of this.documents || []) {
      if (!isDocumentInSectionYear(doc, activeYear)) continue;
      const isEur = (doc.currency || 'PLN').toUpperCase() === 'EUR';
      const rate = isEur ? Number(doc.exchangeRate) || this.fallbackEurRate : 1;
      let nativeAmt = 0;
      let matched = false;
      for (const alloc of doc.codeAllocations || []) {
        const allocCode = (alloc.linkedCode || alloc.code || '').trim().toLowerCase();
        if (allocCode !== codeLower) continue;
        const amt = resolveSectionDocAllocationAmount(doc, alloc, isGross);
        if (!amt) continue;
        matched = true;
        nativeAmt = Math.round((nativeAmt + amt) * 100) / 100;
      }
      if (!matched) continue;

      const plnAbs = Math.round(nativeAmt * rate * 100) / 100;
      const flowType: 'REVENUE' | 'EXPENSE' = doc.documentType === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
      const party = doc.documentType === 'REVENUE' ? doc.issuedTo || doc.issuedBy : doc.issuedBy;

      entries.push({
        kind: 'DOCUMENT',
        date: (doc.saleDate || doc.issuedOn || '').substring(0, 10),
        title: doc.invoiceNumber || doc.ksefNumber || doc.id,
        subtitle: [party, doc.notes].filter(Boolean).join(' • '),
        flowType,
        amountPln: flowType === 'REVENUE' ? plnAbs : -plnAbs,
        displayAmount: flowType === 'REVENUE' ? nativeAmt : -nativeAmt,
        currency: isEur ? 'EUR' : 'PLN',
        doc,
        linkedTransactions: this.getDocLinkedTransactions(doc)
      });
    }

    // 2. Direct section transactions (splits matching section code, or directBudgetCode without settlements)
    for (const t of this.transactions || []) {
      const isEur = (t.currency || 'PLN').toUpperCase() === 'EUR';
      const rate = isEur ? Number(t.exchangeRate) || this.fallbackEurRate : 1;
      const isInflow = (Number(t.amount) || 0) >= 0;
      let nativeAmt = 0;
      let matched = false;

      if (t.directCodeSplits?.length) {
        for (const sp of t.directCodeSplits) {
          if ((sp.code || '').trim().toLowerCase() === codeLower) {
            matched = true;
            nativeAmt = Math.round((nativeAmt + Math.abs(Number(sp.amount) || 0)) * 100) / 100;
          }
        }
      } else {
        const hasSettlements = Boolean(t.settlements && t.settlements.length > 0) || this.delegationPayoutTxIds.has(t.id);
        if (!hasSettlements && (t.directBudgetCode || '').trim().toLowerCase() === codeLower) {
          matched = true;
          nativeAmt = Math.round(Math.abs(Number(t.amount) || 0) * 100) / 100;
        }
      }
      if (!matched || nativeAmt === 0) continue;

      const plnAbs = Math.round(nativeAmt * rate * 100) / 100;
      entries.push({
        kind: 'TRANSACTION',
        date: (t.bookingDate || t.operationDate || '').substring(0, 10),
        title: t.partyName || t.transferTitle || t.id,
        subtitle:
          t.partyName && t.transferTitle && t.transferTitle !== t.partyName
            ? t.transferTitle
            : '',
        flowType: isInflow ? 'REVENUE' : 'EXPENSE',
        amountPln: isInflow ? plnAbs : -plnAbs,
        displayAmount: isInflow ? nativeAmt : -nativeAmt,
        currency: isEur ? 'EUR' : 'PLN',
        tx: t
      });
    }

    // 3. Internal transfers involving this section
    for (const tr of this.getSectionTransfers(sectionCode)) {
      const isInflow = (tr.toCode || '').trim().toLowerCase() === codeLower;
      const amt = Math.round((Number(tr.amount) || 0) * 100) / 100;
      const signed = isInflow ? amt : -amt;
      entries.push({
        kind: 'TRANSFER',
        date: (tr.transferDate || '').substring(0, 10),
        title: tr.justification || tr.title || tr.id,
        subtitle:
          tr.justification && tr.title && tr.title !== tr.justification
            ? tr.title
            : '',
        flowType: isInflow ? 'REVENUE' : 'EXPENSE',
        amountPln: signed,
        displayAmount: signed,
        currency: 'PLN',
        transfer: tr,
        transferDirectionTag: isInflow ? `← ${tr.fromCode}` : `→ ${tr.toCode}`,
        transferInflow: isInflow
      });
    }

    // 4. Delegations coded to this section (+ their linked bank transactions)
    for (const d of this.getSectionDelegations(sectionCode)) {
      const amt = Math.round(this.getSectionDelegationAmount(d, sectionCode) * 100) / 100;
      const signed = amt > 0 ? -amt : 0;
      entries.push({
        kind: 'DELEGATION',
        date: (d.receivedDate || '').substring(0, 10),
        title: [d.sequenceNumber, d.recipientName].filter(Boolean).join(' • '),
        subtitle: '',
        flowType: 'EXPENSE',
        amountPln: signed,
        displayAmount: signed,
        currency: 'PLN',
        delegation: d,
        linkedTransactions: this.getDelegationLinkedTransactions(d)
      });
    }

    entries.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    return entries;
  }

  getSectionTransfers(sectionCode: string): InternalTransfer[] {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    return this.transfers.filter(
      (tr) =>
        (tr.toCode || '').trim().toLowerCase() === codeLower ||
        (tr.fromCode || '').trim().toLowerCase() === codeLower
    );
  }

  getSectionDelegations(sectionCode: string): DelegationRecord[] {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    return this.delegations.filter((d) => {
      const expMatch = (d.expensesBudgetCode || d.budgetCode || '').trim().toLowerCase() === codeLower;
      const diemMatch =
        (d.diemsBudgetCode || d.diemBudgetCode || '').trim().toLowerCase() === codeLower &&
        (Number(d.diemAmount) || 0) !== 0;
      return expMatch || diemMatch;
    });
  }

  getSectionDelegationAmount(d: DelegationRecord, sectionCode: string): number {
    return calcSectionDelegationAmount(d, sectionCode);
  }

  async exportSections(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('SECTIONS')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.filteredSections;
    const activeFilters: Array<{ label: string; value: string }> = [];
    if (this.searchQuery.trim()) {
      activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    }
    if (this.overdueOnly) {
      activeFilters.push({
        label: this.translate.instant('COMMON.FILTER'),
        value: this.translate.instant('FINANCES.SECTIONS.FILTER_OVERDUE_ONLY')
      });
    }

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.SECTIONS')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `sections_${year}`,
      rows,
      activeFilters,
      kpis: [
        { label: this.translate.instant('FINANCES.SECTIONS.TOTAL_SALDO'), value: formatExportAmount(this.totalSectionsSaldo, 'PLN', numberLocale, numberFormatMode) }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('COMMON.SECTION'), value: (s: SectionSubAccount) => s.sectionName || '' },
        { header: this.translate.instant('COMMON.CODE'), value: (s: SectionSubAccount) => s.sectionCode || '' },
        { header: this.translate.instant('FINANCES.SECTIONS.COL_STARTING'), value: (s: SectionSubAccount) => Number(s.startingBalance) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.SECTIONS.COL_INFLOWS'), value: (s: SectionSubAccount) => Number(s.inflows) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.SECTIONS.COL_OUTFLOWS'), value: (s: SectionSubAccount) => Number(s.outflows) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.SECTIONS.COL_TX_BALANCE'), value: (s: SectionSubAccount) => Number(s.txBalance) || 0, currency: 'PLN', forceSign: true, isNumeric: true },
        { header: this.translate.instant('FINANCES.SECTIONS.COL_SALDO'), value: (s: SectionSubAccount) => Number(s.saldo ?? s.currentBalance ?? s.startingBalance) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('COMMON.STATUS'), value: (s: SectionSubAccount) => s.isActive !== false }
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
    if (!this.desktopActiveSection?.id) return -1;
    return this.filteredSections.findIndex((s) => s.id === this.desktopActiveSection?.id);
  }

  get hasPrevDesktopSection(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopSection(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.filteredSections.length - 1;
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedSectionId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedSectionId = null;
  }

  private resetDesktopDrawerState(): void {
    this.drawerJumpSeq++;
    this.isDesktopWorkspaceOpen = false;
    this.desktopDrawerMode = 'SECTION_EDIT';
    this.desktopActiveSection = undefined;
    this.desktopActiveDoc = undefined;
    this.desktopActiveAttachments = [];
    this.desktopActiveTx = undefined;
    this.desktopActiveTransfer = undefined;
    this.desktopDuplicateTransfer = undefined;
    this.desktopActiveDelegation = undefined;
    this.desktopActiveAdvance = undefined;
    this.desktopCompInitialId = undefined;
    this.desktopCompPreselectedDoc = undefined;
    this.desktopDrawerHistory = [];
  }

  private async refreshAfterDrawerMutation(): Promise<void> {
    const yr = this.activeLoadedYear ?? this.stateService.activeYear;
    await this.loadSectionsData(yr, { silent: true });
    if (this.operationsLoadPromise) {
      await this.operationsLoadPromise;
    } else if (this.expandedSectionId) {
      await this.ensureOperationsLoaded(yr, true);
    }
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
      const fresh = this.txMap.get(this.desktopActiveTx.id);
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
    }
  }

  desktopDuplicateTransfer?: InternalTransfer;

  get desktopHasPreview(): boolean {
    return this.desktopDrawerMode === 'DOC_EDIT' || this.desktopDrawerMode === 'DELEGATION_EDIT';
  }

  get workspaceLeftPaneMode(): 'TABLE' | 'PREVIEW' {
    return this.desktopHasPreview ? this.desktopLeftPaneMode : 'TABLE';
  }

  get desktopCanEditPreview(): boolean {
    if (!this.canEdit || this.isArchived) return false;
    return this.desktopDrawerMode === 'DELEGATION_EDIT' || this.canViewDocuments;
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
    return '';
  }

  get desktopActiveOcrFieldLabel(): string {
    return this.desktopHasPreview ? this.drawerEditorRef?.activeOcrFieldLabel || '' : '';
  }

  get desktopActiveOcrFieldKind(): any {
    return this.desktopHasPreview ? this.drawerEditorRef?.activeOcrFieldKind || null : null;
  }

  get desktopSiblingDocs(): DocumentRecord[] {
    if (!this.expandedSectionId) return [];
    const sec = this.sections.find((s) => s.id === this.expandedSectionId);
    if (!sec) return [];
    const map = new Map<string, DocumentRecord>();
    for (const entry of this.getSectionUnifiedOperations(sec.sectionCode)) {
      if (entry.kind === 'DOCUMENT' && entry.doc?.id && !map.has(entry.doc.id)) {
        map.set(entry.doc.id, entry.doc);
      }
    }
    for (const d of this.getSectionIssuedDocuments(sec)) {
      if (d?.id && !map.has(d.id)) {
        map.set(d.id, d);
      }
    }
    return Array.from(map.values());
  }

  get activeDesktopDocIndex(): number {
    if (!this.desktopActiveDoc?.id) return -1;
    return this.desktopSiblingDocs.findIndex((d) => d.id === this.desktopActiveDoc?.id);
  }

  get hasPrevDesktopDoc(): boolean {
    return this.desktopDrawerHistory.length === 0 && this.activeDesktopDocIndex > 0;
  }

  get hasNextDesktopDoc(): boolean {
    const idx = this.activeDesktopDocIndex;
    return this.desktopDrawerHistory.length === 0 && idx >= 0 && idx < this.desktopSiblingDocs.length - 1;
  }

  private loadSavedLeftPaneMode(): 'TABLE' | 'PREVIEW' | null {
    try {
      const saved = localStorage.getItem(SECTIONS_LEFT_PANE_STORAGE_KEY);
      if (saved === 'TABLE' || saved === 'PREVIEW') return saved;
    } catch {
      // Ignore storage access failures
    }
    return null;
  }

  private saveLeftPaneMode(mode: 'TABLE' | 'PREVIEW'): void {
    try {
      localStorage.setItem(SECTIONS_LEFT_PANE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage access failures
    }
  }

  onLeftPaneModeChange(mode: 'TABLE' | 'PREVIEW'): void {
    this.desktopLeftPaneMode = mode;
    this.saveLeftPaneMode(mode);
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

  onDelegationAttachmentUpdated(attachment: DocumentAttachmentItem | undefined): void {
    if (this.desktopDrawerMode !== 'DELEGATION_EDIT') return;
    this.desktopActiveAttachments = attachment ? [{ ...attachment }] : [];
  }

  private captureCurrentDrawerHistory(): SectionDrawerHistoryEntry | null {
    if (!this.isDesktopWorkspaceOpen) return null;
    switch (this.desktopDrawerMode) {
      case 'SECTION_EDIT':
        return this.desktopActiveSection ? { mode: 'SECTION_EDIT', section: this.desktopActiveSection } : null;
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
      case 'COMPENSATIONS':
        return {
          mode: 'COMPENSATIONS',
          compInitialId: this.desktopCompInitialId,
          compPreselectedDoc: this.desktopCompPreselectedDoc
        };
      default:
        return null;
    }
  }

  private pushCurrentDrawerToHistory(): void {
    const entry = this.captureCurrentDrawerHistory();
    if (!entry) return;
    this.desktopDrawerHistory = [...this.desktopDrawerHistory, entry];
  }

  async onNavigateBackDrawer(): Promise<void> {
    if (this.desktopDrawerHistory.length === 0) return;
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;

    const prev = this.desktopDrawerHistory[this.desktopDrawerHistory.length - 1];
    this.desktopDrawerHistory = this.desktopDrawerHistory.slice(0, -1);

    switch (prev.mode) {
      case 'SECTION_EDIT':
        if (prev.section) {
          await this.openEditSectionModal(prev.section, undefined, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'DOC_EDIT':
        if (prev.doc) {
          const fresh = await this.financesService.getDocumentById(prev.doc.id).catch(() => prev.doc!);
          await this.openDocumentInDrawer(fresh, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'TX_EDIT':
        if (prev.tx) {
          const fresh = await this.financesService.getTransactionById(prev.tx.id).catch(() => prev.tx!);
          await this.openTransactionDrawer(fresh, undefined, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'TRANSFER_EDIT':
        if (prev.transfer) {
          await this.openTransferDrawer(prev.transfer, undefined, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'DELEGATION_EDIT':
        if (prev.delegation) {
          await this.openDelegationDrawer(prev.delegation, undefined, { skipUnsavedCheck: true, preserveHistory: true });
        }
        break;
      case 'ADVANCE_EDIT':
        if (prev.advance) {
          await this.openAdvanceDrawer(prev.advance, undefined, { skipUnsavedCheck: true, preserveHistory: true });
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

  async onNavigateSiblingDoc(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopDocIndex;
    if (idx < 0) return;
    const docs = this.desktopSiblingDocs;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= docs.length) return;
    await this.openDocumentInDrawer(docs[nextIdx]);
  }

  async openDrilldownEntry(entry: SectionDrilldownEntry, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    switch (entry.kind) {
      case 'DOCUMENT':
        if (entry.doc) await this.openDocumentModal(entry.doc, event);
        break;
      case 'TRANSACTION':
        if (entry.tx) await this.openTransactionDrawer(entry.tx, event);
        break;
      case 'TRANSFER':
        if (entry.transfer) await this.openTransferDrawer(entry.transfer, event);
        break;
      case 'DELEGATION':
        if (entry.delegation) await this.openDelegationDrawer(entry.delegation, event);
        break;
    }
  }

  async openLinkedTransaction(txId: string, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    await this.openTransactionById(txId);
  }

  private async openTransactionById(
    txId: string,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    if (!txId) return;
    const seq = ++this.drawerJumpSeq;
    const cached = this.txMap.get(txId);
    const tx = cached || (await this.financesService.getTransactionById(txId).catch(() => null));
    if (seq !== this.drawerJumpSeq) return;
    if (!tx) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.LOAD_ERROR'),
        duration: 2500,
        color: 'warning'
      });
      await toast.present();
      return;
    }
    await this.openTransactionDrawer(tx, undefined, options);
  }

  private async openDocumentInDrawer(
    doc: DocumentRecord,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    const wasOpen = this.isDesktopWorkspaceOpen;
    const wasDocEdit = wasOpen && this.desktopDrawerMode === 'DOC_EDIT';
    if (wasOpen) {
      if (wasDocEdit && this.desktopActiveDoc?.id === doc.id) return;
      if (!options?.skipUnsavedCheck) {
        const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
        if (!canSwitch) return;
      }
    }
    if (!options?.preserveHistory) {
      this.desktopDrawerHistory = [];
    }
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
  }

  async openTransactionDrawer(
    tx: BankTransactionRecord,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopDrawerMode === 'TX_EDIT' && this.desktopActiveTx?.id === tx.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      if (!options?.preserveHistory) {
        this.desktopDrawerHistory = [];
      }
      this.desktopDrawerMode = 'TX_EDIT';
      this.desktopActiveTx = tx;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: TransactionOptionsModalComponent,
      componentProps: {
        transaction: tx,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || role === 'flagged' || data?.savedTransaction) {
      await this.refreshAfterDrawerMutation();
    }
  }

  async openTransferDrawer(
    tr: InternalTransfer,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; duplicateFrom?: InternalTransfer }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen && !options?.duplicateFrom) {
        if (this.desktopDrawerMode === 'TRANSFER_EDIT' && this.desktopActiveTransfer?.id === tr.id && !this.desktopDuplicateTransfer) {
          return;
        }
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      if (!options?.preserveHistory) {
        this.desktopDrawerHistory = [];
      }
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
    await this.openTransferDrawer(tr, undefined, { duplicateFrom: tr, preserveHistory: true });
  }

  async openDelegationDrawer(
    del: DelegationRecord,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopDrawerMode === 'DELEGATION_EDIT' && this.desktopActiveDelegation?.id === del.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      if (!options?.preserveHistory) {
        this.desktopDrawerHistory = [];
      }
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
        transactions: this.transactions
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDelegation) {
      await this.refreshAfterDrawerMutation();
    }
  }

  async openAdvanceDrawer(
    adv: AdvanceRecord,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; preserveHistory?: boolean; allAdvances?: AdvanceRecord[] }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (options?.allAdvances) {
      this.desktopAdvancesList = options.allAdvances;
    }
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopDrawerMode === 'ADVANCE_EDIT' && this.desktopActiveAdvance?.id === adv.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      if (!options?.preserveHistory) {
        this.desktopDrawerHistory = [];
      }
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
        existingAdvances: this.desktopAdvancesList
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedAdvance) {
      await this.refreshAfterDrawerMutation();
    }
  }

  async onDrawerOpenRelatedDocument(ev: { docId: string; year?: number }): Promise<void> {
    await this.openDocumentByIdInDrawer(ev.docId, ev.year);
  }

  async onDrawerOpenDocumentRequested(ev: { docId: string; year?: number }): Promise<void> {
    await this.openDocumentByIdInDrawer(ev.docId, ev.year);
  }

  private async openDocumentByIdInDrawer(docId: string, yearHint?: number): Promise<void> {
    if (!docId) return;
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;

    const seq = ++this.drawerJumpSeq;
    const freshDoc = await this.financesService.getDocumentById(docId).catch(() => null);
    if (seq !== this.drawerJumpSeq) return;
    const fallbackDoc = this.documents.find((d) => d.id === docId);
    const targetDoc = freshDoc || fallbackDoc;
    if (!targetDoc) {
      this.navService.jumpToDocument(docId, yearHint || this.stateService.activeYear, { openEditor: true });
      return;
    }
    this.pushCurrentDrawerToHistory();
    await this.openDocumentInDrawer(targetDoc, { skipUnsavedCheck: true, preserveHistory: true });
  }

  async onDrawerOpenTransactionRequested(ev: { txId: string; year?: number }): Promise<void> {
    if (!ev?.txId) return;
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;
    this.pushCurrentDrawerToHistory();
    await this.openTransactionById(ev.txId, { skipUnsavedCheck: true, preserveHistory: true });
  }

  async onDrawerOpenDelegationRequested(ev: { delegationId: string; year?: number }): Promise<void> {
    if (!ev?.delegationId) return;
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;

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
    await this.openDelegationDrawer(found, undefined, { skipUnsavedCheck: true, preserveHistory: true });
  }

  async onDrawerOpenAdvanceRequested(ev: { advanceId: string; year?: number }): Promise<void> {
    if (!ev?.advanceId) return;
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;

    const seq = ++this.drawerJumpSeq;
    const activeYr = this.stateService.activeYear;
    const yearsToTry = Array.from(new Set([ev.year || activeYr, activeYr, activeYr - 1, activeYr + 1]));
    let found: AdvanceRecord | undefined;
    let allAdvances: AdvanceRecord[] = [];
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
    if (!found) {
      this.navService.jumpToAdvance(ev.advanceId, ev.year || activeYr, { openEditor: true });
      return;
    }
    this.pushCurrentDrawerToHistory();
    await this.openAdvanceDrawer(found, undefined, {
      skipUnsavedCheck: true,
      preserveHistory: true,
      allAdvances
    });
  }

  async onDrawerOpenCompensationRequested(ev: { compId?: string; preselectedDoc?: DocumentRecord }): Promise<void> {
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canContinue) return;

    const targetDoc = ev?.preselectedDoc || this.desktopActiveDoc;
    if (this.isDesktopViewport) {
      this.pushCurrentDrawerToHistory();
      this.desktopDrawerMode = 'COMPENSATIONS';
      this.desktopCompInitialId = ev?.compId;
      this.desktopCompPreselectedDoc = targetDoc;
      this.desktopActiveAttachments = [];
      this.desktopCompNonce++;
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: CompensationModalComponent,
      componentProps: {
        year: targetDoc?.year || this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        preselectedDoc: targetDoc,
        initialCompensationId: ev?.compId
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.changed) {
      await this.refreshAfterDrawerMutation();
    }
  }

  async onDrawerOpenTargetRequested(ev: { targetType: string; targetId: string; year?: number }): Promise<void> {
    if (!ev?.targetId) return;
    if (ev.targetType === 'DOCUMENT') {
      await this.openDocumentByIdInDrawer(ev.targetId, ev.year);
    } else if (ev.targetType === 'DELEGATION') {
      await this.onDrawerOpenDelegationRequested({ delegationId: ev.targetId, year: ev.year });
    } else if (ev.targetType === 'ADVANCE') {
      await this.onDrawerOpenAdvanceRequested({ advanceId: ev.targetId, year: ev.year });
    } else if (ev.targetType === 'BANK_TRANSACTION') {
      await this.onDrawerOpenTransactionRequested({ txId: ev.targetId, year: ev.year });
    }
  }

  onDesktopDocSaved(doc: DocumentRecord): void {
    this.desktopActiveDoc = doc;
    this.desktopActiveAttachments = [...(doc.attachments || [])];
    void this.refreshAfterDrawerMutation();
  }

  onDesktopDocFlagged(doc: DocumentRecord): void {
    this.desktopActiveDoc = doc;
    void this.refreshAfterDrawerMutation();
  }

  onDesktopTxSaved(tx: BankTransactionRecord): void {
    this.desktopActiveTx = tx;
    this.txMap.set(tx.id, tx);
    void this.refreshAfterDrawerMutation();
  }

  onDesktopTxFlagged(tx: BankTransactionRecord): void {
    this.desktopActiveTx = tx;
    this.txMap.set(tx.id, tx);
    void this.refreshAfterDrawerMutation();
  }

  onDesktopTransferSaved(tr: InternalTransfer): void {
    this.desktopActiveTransfer = tr;
    this.desktopDuplicateTransfer = undefined;
    void this.refreshAfterDrawerMutation();
  }

  onDesktopDelegationSaved(del: DelegationRecord): void {
    this.desktopActiveDelegation = del;
    this.desktopActiveAttachments = del.delegationFormAttachment ? [{ ...del.delegationFormAttachment }] : [];
    void this.refreshAfterDrawerMutation();
  }

  onDesktopAdvanceSaved(adv: AdvanceRecord): void {
    this.desktopActiveAdvance = adv;
    void this.refreshAfterDrawerMutation();
  }

  onDesktopCompensationSaved(): void {
    void this.refreshAfterDrawerMutation();
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.resetDesktopDrawerState();
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingSection(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.filteredSections.length) return;
    await this.openEditSectionModal(this.filteredSections[nextIdx], undefined, { scrollToRow: true });
  }

  onDesktopSectionSaved(saved: SectionSubAccount): void {
    this.desktopActiveSection = saved;
    this.highlightedSectionId = saved.id;
    this.scheduleClearHighlight();
    void this.loadSectionsData(this.stateService.activeYear, { silent: true });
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
        if (hadExternalChanges) {
          await this.refreshAfterDrawerMutation();
        }
        return;
      }
    }
    this.resetDesktopDrawerState();
    this.clearHighlightNow();
    if (hadExternalChanges) {
      await this.refreshAfterDrawerMutation();
    }
  }

  async openAddSectionAlert(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
        if (!canContinue) return;
      }
      this.desktopDrawerHistory = [];
      this.desktopDrawerMode = 'SECTION_EDIT';
      this.desktopActiveSection = undefined;
      this.desktopActiveAttachments = [];
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: SectionEditModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedSection) {
      await this.loadSectionsData(this.stateService.activeYear, { silent: true });
    }
  }

  async openEditSectionModal(
    s: SectionSubAccount,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean; preserveHistory?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopDrawerMode === 'SECTION_EDIT' && this.desktopActiveSection?.id === s.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      if (!options?.preserveHistory) {
        this.desktopDrawerHistory = [];
      }
      this.desktopDrawerMode = 'SECTION_EDIT';
      this.desktopActiveSection = s;
      this.desktopActiveAttachments = [];
      this.highlightedSectionId = s.id;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (!wasOpen || options?.scrollToRow) {
        scrollActiveFinancesRowIntoView(`section-${s.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: SectionEditModalComponent,
      componentProps: {
        section: s,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedSection) {
      await this.loadSectionsData(this.stateService.activeYear, { silent: true });
    }
  }

  async toggleSectionActive(s: SectionSubAccount, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const originYr = getSectionOriginYear(s);
    const activeYr = this.stateService.activeYear;
    const nextActive = !s.isActive;
    const payload = new SectionSubAccount({
      ...s,
      year: originYr,
      originYear: originYr,
      isActive: nextActive,
      deactivatedAtYear: nextActive ? undefined : activeYr
    });
    s.isActive = nextActive;
    s.deactivatedAtYear = payload.deactivatedAtYear;

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      await this.financesService.saveSection(payload, { effectiveYear: activeYr });
      await this.loadSectionsData(activeYr, { silent: true });
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.SAVE_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
    }
  }
}
