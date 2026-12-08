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
import { exportFinancesTableToCsv, exportFinancesTableToPdf, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';
import { DocumentRecord, evaluateDocumentReconciliation } from '@models/accounting-document.model';
import { formatNip, normalizeNip } from '@models/nip.util';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { SectionSubAccount, InternalTransfer, DelegationRecord } from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AppPermission } from '@models/configurations.model';
import {
  extractDelegationLinkedTransactions,
  extractDocumentLinkedTransactions,
  getSectionDelegationAmount as calcSectionDelegationAmount,
  isDocumentInSectionYear,
  LinkedTransactionSummary,
  resolveSectionDocAllocationAmount
} from '@models/section-execution.util';
import { SectionEditModalComponent } from '../../modals/section-edit-modal/section-edit-modal.component';
import { DocumentEditModalComponent } from '../../modals/document-edit-modal/document-edit-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';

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
  delegation?: DelegationRecord;
  transferDirectionTag?: string;
  transferInflow?: boolean;
  linkedTransactions?: LinkedTransactionSummary[];
}

@Component({
  selector: 'app-sections-subtab',
  templateUrl: './sections-subtab.component.html',
  styleUrls: ['./sections-subtab.component.scss']
})
export class SectionsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(SectionEditModalComponent) drawerEditorRef?: SectionEditModalComponent;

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
  desktopActiveSection?: SectionSubAccount;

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
          } else if (this.isDesktopWorkspaceOpen && this.desktopActiveSection?.id !== target.targetId) {
            if (!this.drawerEditorRef?.hasUnsavedChanges()) {
              this.pendingOpenTargetKey = this.pendingTargetKey;
            } else {
              this.isDesktopWorkspaceOpen = false;
              this.desktopActiveSection = undefined;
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
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.restoreViewState(year, { resetIfUnset: true });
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
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'SECTIONS',
      {
        searchQuery: this.searchQuery,
        filters: {
          expandedSectionId: this.expandedSectionId || ''
        }
      },
      year
    );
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

  get filteredSections(): SectionSubAccount[] {
    if (!this.searchQuery.trim()) return this.sections;
    const raw = this.searchQuery.trim();
    const q = normalizeSearchText(raw);
    const qDigits = raw.replace(/[^0-9]/g, '');
    return this.sections.filter(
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
      user.hasPermission(AppPermission.FINANCES.VIEW) ||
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

  private getDocTargetNips(doc: DocumentRecord): string[] {
    const nips: string[] = [];
    const buyerNip = normalizeNip(doc.issuedToTaxId);
    if (buyerNip) nips.push(buyerNip);
    for (const tp of doc.thirdParties || []) {
      const tpNip = normalizeNip(tp.taxId);
      if (tpNip && !nips.includes(tpNip)) nips.push(tpNip);
    }
    return nips;
  }

  getSectionIssuedDocuments(section: SectionSubAccount): DocumentRecord[] {
    const allNips = new Set(section.getAllNips());
    if (allNips.size === 0) return [];
    const activeYear = this.stateService.activeYear;
    return this.documents.filter((doc) => {
      if (doc.documentType !== 'REVENUE') return false;
      if (!isDocumentInSectionYear(doc, activeYear)) return false;
      const docNips = this.getDocTargetNips(doc);
      return docNips.some((n) => allNips.has(n));
    });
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
    const docNips = this.getDocTargetNips(doc);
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

  async openDocumentModal(doc: DocumentRecord, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    const modal = await this.modalCtrl.create({
      component: DocumentEditModalComponent,
      componentProps: {
        document: doc,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived && this.canViewDocuments
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDocument) {
      await this.loadSectionsData(this.stateService.activeYear, { silent: true });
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
        currency: isEur ? 'EUR' : 'PLN'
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
        date: ((d.receivedDate || d.startDate) || '').substring(0, 10),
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

  exportSections(format: 'CSV' | 'PDF'): void {
    if (!this.stateService.canExport) return;
    const year = this.stateService.activeYear;
    const isEn = this.app.currentLanguage === 'en';
    const rows = this.filteredSections;
    const activeFilters = this.searchQuery.trim()
      ? [{ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() }]
      : [];

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.SECTIONS')} (${year})`,
      subtitle: this.app.getAppOrganisation(),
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

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveSection = undefined;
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

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canClose) return;
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveSection = undefined;
    this.clearHighlightNow();
    if (ev?.externalChanges) {
      await this.loadSectionsData(this.stateService.activeYear, { silent: true });
    }
  }

  async openAddSectionAlert(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
        if (!canContinue) return;
      }
      this.desktopActiveSection = undefined;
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
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (this.desktopActiveSection?.id === s.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      this.desktopActiveSection = s;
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

    s.isActive = !s.isActive;
    if (!s.isActive) {
      s.deactivatedAtYear = this.stateService.activeYear;
    } else {
      s.deactivatedAtYear = undefined;
    }

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      await this.financesService.saveSection(s);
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
