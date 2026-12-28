import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ModalController, ToastController, LoadingController, AlertController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  BankTransactionRecord,
  TransactionSettlement,
  DirectCodeSplitItem,
  TransactionSettlementTargetType,
  getRemainingUnallocatedTransactionAmount,
  isCashTransaction
} from '@models/cashflow-transaction.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { FiscalMonthlyReport } from '@models/fiscal-report.model';
import { AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { AppService } from '../../../../app.service';
import { CashEntryModalComponent } from '../cash-entry-modal/cash-entry-modal.component';
import { fetchNbpRateBeforeDate } from '../../utils/nbp-currency.util';
import {
  doesPartyNameMatch,
  doesTransferTitleMatchIdentifier,
  localizeSettlementNotes,
  localizeSettlementTargetLabel
} from '../../utils/settlement-label.util';
import {
  AutoMatchConfidence,
  doesDocumentMatchTransactionDirection,
  doesPartyNameMatchEnhanced,
  getDocumentRemainingForTx,
  scoreOppositeTransactionMatch,
  scoreTransactionDocumentMatch
} from '../../utils/transaction-document-match.util';
import { FinancesDrawerEditor, closeModalOnEntityDeleted, confirmFinancesDrawerContinue, toggleFlaggableEntity } from '../../utils/finances-drawer.util';

export type PickerCategoryFilter =
  | 'ALL'
  | 'DOCUMENT'
  | 'DELEGATION'
  | 'ADVANCE'
  | 'FISCAL_DAILY_REPORT'
  | 'BANK_TRANSACTION';
export type AdvanceLinkRole = 'PAYOUT' | 'SETTLEMENT';

export interface TargetCandidate {
  key: string;
  targetType: TransactionSettlementTargetType;
  targetId: string;
  year: number;
  label: string;
  subtitle: string;
  date: string;
  currency: string;
  exchangeRate?: number;
  totalAmount: number;
  remainingAmount: number;
  isSettled: boolean;
  matchesDirection: boolean;
  isAdvanceOriginDoc?: boolean;
  isPartialAdvanceDoc?: boolean;
  isDelegationOriginDoc?: boolean;
  hasCorrectionAdjustment?: boolean;
  hasCompensation?: boolean;
  advanceSuggestedRole?: AdvanceLinkRole;
  exactAmountMatch?: boolean;
  titleMatch?: boolean;
  partyMatch?: boolean;
  nipMatch?: boolean;
  dateProximityMatch?: boolean;
  matchScore?: number;
  matchConfidence?: AutoMatchConfidence;
  isSuggestedMatch?: boolean;
  taxId?: string;
  docType?: string;
  docGrossAmount?: number;
  docGroupOverpaidRefund?: number;
  docIssuedOn?: string;
  docPaymentDeadline?: string;
  docInvoiceNumber?: string;
  docKsefNumber?: string;
  ibanMatch?: boolean;
  keywordMatch?: boolean;
  isClosedYear?: boolean;
  partyAccount?: string;
  signedAmount?: number;
  cashOperationNumber?: string;
  searchBlob: string;
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

@Component({
  selector: 'app-transaction-options-modal',
  templateUrl: './transaction-options-modal.component.html',
  styleUrls: ['./transaction-options-modal.component.scss']
})
export class TransactionOptionsModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private financesService = inject(FinancesService);
  public stateService = inject(FinancesStateService);
  private navService = inject(FinancesNavigationService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() transaction!: BankTransactionRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevTransaction: boolean = false;
  @Input() hasNextTransaction: boolean = false;

  @Output() navigateTransaction = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedTransaction = new EventEmitter<BankTransactionRecord>();
  @Output() flaggedTransaction = new EventEmitter<BankTransactionRecord>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();
  @Output() openTargetRequested = new EventEmitter<{ targetType: string; targetId: string; year?: number }>();

  public loading: boolean = false;
  public isTogglingFlag: boolean = false;
  public isSaving: boolean = false;
  public hasExternalChanges: boolean = false;
  private initialSnapshot: string = '';
  public loadingAdjacent: boolean = false;
  public isLoadingExchangeRate: boolean = false;
  public resolvedExchangeRate?: number;
  public resolvedExchangeDate?: string;

  // Assigned reconciliations
  public settlements: TransactionSettlement[] = [];
  public directSplits: DirectCodeSplitItem[] = [];
  public notes: string = '';
  public showDirectSection: boolean = false;
  public showPickerPanel: boolean = true;

  // Searchable picker state
  public searchQuery: string = '';
  public categoryFilter: PickerCategoryFilter = 'ALL';
  public matchDirectionOnly: boolean = true;
  public unsettledOnly: boolean = true;
  public amountMatchOnly: boolean = false;
  public titleMatchOnly: boolean = false;
  public includeAdjacentYears: boolean = false;
  public displayLimit: number = 40;
  public amountMatchCount: number = 0;
  public titleMatchCount: number = 0;

  // Loaded records indexed by year
  private docsByYear = new Map<number, DocumentRecord[]>();
  private delegationsByYear = new Map<number, DelegationRecord[]>();
  private advancesByYear = new Map<number, AdvanceRecord[]>();
  private txsByYear = new Map<number, BankTransactionRecord[]>();
  private fiscalByYear = new Map<number, FiscalMonthlyReport[]>();
  private loadedEpochsByYear = new Map<
    number,
    { docs: number; delegations: number; advances: number; fiscal: number; transactions: number }
  >();
  private yearLoadSeq = new Map<number, number>();
  private candidateMap = new Map<string, TargetCandidate>();

  public allCandidates: TargetCandidate[] = [];
  public autoMatchSuggestions: TargetCandidate[] = [];
  public filteredCandidates: TargetCandidate[] = [];
  public visibleCandidates: TargetCandidate[] = [];

  public countByCategory: Record<PickerCategoryFilter, number> = {
    ALL: 0,
    DOCUMENT: 0,
    DELEGATION: 0,
    ADVANCE: 0,
    FISCAL_DAILY_REPORT: 0,
    BANK_TRANSACTION: 0
  };

  ngOnInit(): void {
    this.initFromTransaction(true);
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) => !this.embeddedMode && ev.kind === 'TRANSACTION' && Boolean(this.transaction?.id) && ev.id === this.transaction.id
    );
    this.financesService.portalContextsDirty$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.isSaving || !this.transaction) return;
        const staleYears = this.getActiveTargetYears().filter((y) => this.isYearPoolStale(y));
        if (staleYears.length > 0) {
          void Promise.all(staleYears.map((y) => this.loadYearData(y, false)));
        }
      });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if ((changes['transaction'] && !changes['transaction'].firstChange) || (changes['year'] && !changes['year'].firstChange)) {
      const yearChanged = Boolean(changes['year'] && !changes['year'].firstChange);
      this.initFromTransaction(yearChanged);
    }
  }

  private initFromTransaction(shouldLoadYearData: boolean = false): void {
    if (!this.transaction) return;
    this.settlements = (this.transaction.settlements || []).map((s) => ({ ...s }));
    this.notes = this.transaction.notes || '';
    this.resolvedExchangeRate =
      Number(this.transaction.exchangeRate) > 0 ? Number(this.transaction.exchangeRate) : undefined;
    this.resolvedExchangeDate = this.transaction.exchangeDate || undefined;
    this.searchQuery = '';

    if ((this.transaction?.currency || 'PLN').toUpperCase() === 'EUR' && (!this.resolvedExchangeRate || !this.resolvedExchangeDate)) {
      this.loadEurExchangeRateIfMissing();
    }

    if (this.transaction.directCodeSplits?.length) {
      this.directSplits = this.transaction.directCodeSplits.map((s) => ({ ...s }));
      this.showDirectSection = true;
    } else if (this.transaction.directBudgetCode && this.settlements.length === 0) {
      this.directSplits = [
        {
          id: `split_${Date.now()}`,
          code: this.transaction.directBudgetCode,
          codeType: 'BUDGET_CODE',
          amount: this.targetAmount
        }
      ];
      this.showDirectSection = true;
    } else {
      this.directSplits = [];
      this.showDirectSection = false;
    }

    this.initialSnapshot = this.buildSnapshot();

    const yearsToReload = this.getActiveTargetYears().filter((y) => shouldLoadYearData || this.isYearPoolStale(y));
    if (yearsToReload.length > 0) {
      if (this.docsByYear.has(this.year)) {
        this.rebuildCandidates();
      }
      void Promise.all(
        yearsToReload.map((y) => this.loadYearData(y, y === this.year && !this.docsByYear.has(y)))
      );
    } else {
      this.rebuildCandidates();
    }
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      settlements: (this.settlements || []).map((s) => ({
        targetType: s.targetType,
        targetId: s.targetId,
        allocatedAmount: round2(Number(s.allocatedAmount) || 0),
        targetAllocatedAmount: round2(Number(s.targetAllocatedAmount) || 0),
        targetCurrency: s.targetCurrency || '',
        notes: s.notes || ''
      })),
      directSplits: (this.directSplits || []).map((d) => ({
        code: (d.code || '').trim(),
        codeType: d.codeType || 'BUDGET_CODE',
        amount: round2(Number(d.amount) || 0),
        description: d.description || ''
      })),
      notes: (this.notes || '').trim(),
      showDirectSection: this.showDirectSection
    });
  }

  public hasUnsavedChanges(): boolean {
    if (!this.transaction) return false;
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    if (this.hasNegativeAllocation) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DELEGATIONS.VALIDATION_AMOUNTS'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return false;
    }
    return this.persistTransaction();
  }

  private async loadEurExchangeRateIfMissing(): Promise<void> {
    const baseDate = (this.transaction.bookingDate || this.transaction.operationDate || '').substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) return;
    this.isLoadingExchangeRate = true;
    try {
      const nbp = await fetchNbpRateBeforeDate('EUR', baseDate);
      if (nbp) {
        this.resolvedExchangeRate = nbp.rate;
        this.resolvedExchangeDate = nbp.date;
      }
    } finally {
      this.isLoadingExchangeRate = false;
    }
  }

  private getCurrentPoolEpochs(): { docs: number; delegations: number; advances: number; fiscal: number; transactions: number } {
    return {
      docs: this.financesService.getDomainEpoch('DOCUMENTS'),
      delegations: this.financesService.getDomainEpoch('DELEGATIONS'),
      advances: this.financesService.getDomainEpoch('ADVANCES'),
      fiscal: this.financesService.getDomainEpoch('FISCAL'),
      transactions: this.financesService.getDomainEpoch('TRANSACTIONS')
    };
  }

  private getActiveTargetYears(): number[] {
    const years = [this.year];
    if (this.includeAdjacentYears) {
      years.push(this.year - 1, this.year + 1);
    }
    return Array.from(new Set(years.filter((y) => Number.isFinite(y) && y > 1990)));
  }

  private isYearPoolStale(targetYear: number): boolean {
    if (!this.docsByYear.has(targetYear) || !this.fiscalByYear.has(targetYear) || !this.txsByYear.has(targetYear)) {
      return true;
    }
    const loaded = this.loadedEpochsByYear.get(targetYear);
    if (!loaded) return true;
    const current = this.getCurrentPoolEpochs();
    return (
      loaded.docs !== current.docs ||
      loaded.delegations !== current.delegations ||
      loaded.advances !== current.advances ||
      loaded.fiscal !== current.fiscal ||
      loaded.transactions !== current.transactions
    );
  }

  private async loadYearData(targetYear: number, isInitial: boolean = false): Promise<void> {
    const seq = (this.yearLoadSeq.get(targetYear) || 0) + 1;
    this.yearLoadSeq.set(targetYear, seq);
    const epochsSnapshot = this.getCurrentPoolEpochs();

    if (isInitial) {
      this.loading = true;
    } else {
      this.loadingAdjacent = true;
    }
    try {
      const [docs, delegations, advances, fiscal, transactions] = await Promise.all([
        this.financesService.getDocuments(targetYear, { skipSign: true }).catch(() => []),
        this.financesService.getDelegations(targetYear, { skipSign: true }).catch(() => []),
        this.financesService.getAdvances(targetYear).catch(() => []),
        this.financesService.getFiscalReports(targetYear).catch(() => []),
        this.financesService.getTransactions(targetYear).catch(() => [])
      ]);
      if (this.yearLoadSeq.get(targetYear) !== seq) return;
      this.docsByYear.set(targetYear, docs || []);
      this.delegationsByYear.set(targetYear, delegations || []);
      this.advancesByYear.set(targetYear, advances || []);
      this.fiscalByYear.set(targetYear, fiscal || []);
      this.txsByYear.set(targetYear, transactions || []);
      this.loadedEpochsByYear.set(targetYear, epochsSnapshot);
      this.rebuildCandidates();
    } finally {
      if (this.yearLoadSeq.get(targetYear) === seq) {
        if (isInitial) {
          this.loading = false;
        } else {
          this.loadingAdjacent = false;
        }
      }
    }
  }

  public async onAdjacentYearsToggle(): Promise<void> {
    if (this.includeAdjacentYears) {
      const yearsToFetch = [this.year - 1, this.year + 1].filter((y) => this.isYearPoolStale(y));
      if (yearsToFetch.length > 0) {
        await Promise.all(yearsToFetch.map((y) => this.loadYearData(y, false)));
        return;
      }
    }
    this.rebuildCandidates();
  }

  // --- Computed Totals & Status ---
  get isOutflow(): boolean {
    return (Number(this.transaction?.amount) || 0) < 0;
  }

  get targetAmount(): number {
    return round2(Math.abs(Number(this.transaction?.amount) || 0));
  }

  get totalSettledTargetsAmount(): number {
    return round2(
      this.settlements.reduce((sum, s) => sum + (Number(s.allocatedAmount) || 0), 0)
    );
  }

  get validDirectSplits(): DirectCodeSplitItem[] {
    return (this.directSplits || []).filter((s) => Boolean((s.code || '').trim()));
  }

  get totalDirectSplitAmount(): number {
    return round2(
      this.validDirectSplits.reduce((sum, s) => sum + (Number(s.amount) || 0), 0)
    );
  }

  get totalAllocatedAmount(): number {
    return round2(this.totalSettledTargetsAmount + this.totalDirectSplitAmount);
  }

  get remainingDelta(): number {
    return round2(this.targetAmount - this.totalAllocatedAmount);
  }

  get allocationPercent(): number {
    if (this.targetAmount <= 0) return 0;
    return Math.min(100, Math.round((this.totalAllocatedAmount / this.targetAmount) * 100));
  }

  get targetsPercent(): number {
    if (this.targetAmount <= 0) return 0;
    return Math.min(100, Math.round((this.totalSettledTargetsAmount / this.targetAmount) * 100));
  }

  get directPercent(): number {
    if (this.targetAmount <= 0) return 0;
    return Math.min(100 - this.targetsPercent, Math.round((this.totalDirectSplitAmount / this.targetAmount) * 100));
  }

  get previewStatus(): 'UNLINKED' | 'DISCREPANCY' | 'MATCHED' {
    if (this.settlements.length === 0 && this.validDirectSplits.length === 0) {
      return 'UNLINKED';
    }
    return Math.abs(this.remainingDelta) <= 0.01 ? 'MATCHED' : 'DISCREPANCY';
  }

  get hasNegativeAllocation(): boolean {
    return (
      this.settlements.some((s) => (Number(s.allocatedAmount) || 0) < 0) ||
      this.directSplits.some((sp) => (Number(sp.amount) || 0) < 0)
    );
  }

  // --- Candidates Index & Ranking ---
  private get loadedYearsForPicker(): number[] {
    const years = [this.year];
    if (this.includeAdjacentYears) {
      years.push(this.year - 1, this.year + 1);
    }
    return years.filter((y) => this.docsByYear.has(y));
  }

  private rebuildCandidates(): void {
    const list: TargetCandidate[] = [];
    const seen = new Set<string>();
    const map = new Map<string, TargetCandidate>();

    const rawTxTitle = (this.transaction.transferTitle || this.transaction.title || '').trim();
    const rawTxParty = (this.transaction.partyName || this.transaction.counterparty || '').trim();

    for (const yr of this.loadedYearsForPicker) {
      // 1. Documents
      for (const doc of this.docsByYear.get(yr) || []) {
        if (!doc.id || doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
        const key = `DOCUMENT:${doc.id}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const isRevenue = doc.documentType === 'REVENUE';
        const party = isRevenue ? (doc.issuedTo || doc.issuedBy || '') : (doc.issuedBy || '');
        const docTaxId = isRevenue ? (doc.issuedToTaxId || doc.issuedByTaxId || '') : (doc.issuedByTaxId || '');
        const {
          remaining,
          effectiveGross,
          isAdvanceOriginDoc,
          isPartialAdvanceDoc,
          isDelegationOriginDoc,
          isSubledgerOriginDoc,
          hasGroup,
          groupOverpaidRefund
        } = getDocumentRemainingForTx(doc, this.transaction.id);
        const rawGross = Number(doc.grossAmount) || 0;
        const compensated = Number(doc.compensatedAmount) || 0;
        const matchesDirection = doesDocumentMatchTransactionDirection(
          doc.documentType,
          rawGross,
          Number(this.transaction.amount) || 0,
          groupOverpaidRefund
        );

        const isSettled =
          doc.status === 'PAID' ||
          doc.status === 'SETTLED' ||
          doc.isPaid ||
          (remaining <= 0.01 && (!isSubledgerOriginDoc || isPartialAdvanceDoc) && groupOverpaidRefund <= 0.01);

        const cand: TargetCandidate = {
          key,
          targetType: 'DOCUMENT',
          targetId: doc.id,
          year: doc.year || yr,
          label: doc.invoiceNumber || doc.ksefNumber || doc.id,
          subtitle: party,
          date: doc.issuedOn || doc.saleDate || '',
          currency: (doc.currency || 'PLN').toUpperCase(),
          exchangeRate: Number(doc.exchangeRate) > 0 ? Number(doc.exchangeRate) : undefined,
          totalAmount: Math.abs(effectiveGross),
          remainingAmount: remaining,
          isSettled,
          matchesDirection,
          isAdvanceOriginDoc,
          isPartialAdvanceDoc,
          isDelegationOriginDoc,
          hasCorrectionAdjustment: hasGroup,
          hasCompensation: compensated > 0.005,
          titleMatch: doesTransferTitleMatchIdentifier(rawTxTitle, doc.invoiceNumber, doc.ksefNumber),
          partyMatch: doesPartyNameMatchEnhanced(rawTxParty, party),
          taxId: docTaxId,
          docType: doc.documentType,
          docGrossAmount: rawGross,
          docGroupOverpaidRefund: groupOverpaidRefund,
          docIssuedOn: doc.issuedOn || doc.saleDate || '',
          docPaymentDeadline: doc.paymentDeadline || '',
          docInvoiceNumber: doc.invoiceNumber || '',
          docKsefNumber: doc.ksefNumber || '',
          searchBlob: normalizeSearchText(
            [doc.invoiceNumber, doc.ksefNumber, party, docTaxId, doc.notes, effectiveGross.toFixed(2), remaining.toFixed(2)].join(' ')
          )
        };
        list.push(cand);
        map.set(key, cand);
      }

      // 2. Delegations
      for (const del of this.delegationsByYear.get(yr) || []) {
        if (!del.id) continue;
        const key = `DELEGATION:${del.id}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const total = Number(del.totalSettledAmount || del.requestedTotalAmount) || 0;
        const linkedToOther = Boolean(del.payoutTxId && del.payoutTxId !== this.transaction.id);
        const remaining = linkedToOther ? 0 : total;
        const subtitle = [del.recipientName, del.purpose || del.destination].filter(Boolean).join(' • ');
        const delWord = this.translate.instant('FINANCES.TRANSACTIONS.TYPE_DELEGATION');
        const label = del.sequenceNumber ? `${delWord} ${del.sequenceNumber}` : (del.recipientName || delWord);
        const cand: TargetCandidate = {
          key,
          targetType: 'DELEGATION',
          targetId: del.id,
          year: del.year || yr,
          label,
          subtitle,
          date: del.settledDate || del.receivedDate || '',
          currency: 'PLN',
          totalAmount: total,
          remainingAmount: remaining,
          isSettled: Boolean(del.payoutTxId),
          matchesDirection: this.isOutflow,
          titleMatch: doesTransferTitleMatchIdentifier(rawTxTitle, del.sequenceNumber),
          partyMatch: doesPartyNameMatch(rawTxParty, del.recipientName),
          searchBlob: normalizeSearchText(
            [label, 'Delegacja', 'Delegation', del.sequenceNumber, del.recipientName, del.purpose, del.destination, total.toFixed(2)].join(' ')
          )
        };
        list.push(cand);
        map.set(key, cand);
      }

      // 3. Advances
      for (const adv of this.advancesByYear.get(yr) || []) {
        if (!adv.id) continue;
        const key = `ADVANCE:${adv.id}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const payoutGross = Number(adv.payoutGrossAmount) || 0;
        const remBal = Number(adv.remainingBalance) || 0;
        const needsPayoutLink = !adv.payoutTxId || adv.payoutTxId === this.transaction.id;
        const needsTopUpLink = remBal < -0.005 && (!adv.settlementTxId || adv.settlementTxId === this.transaction.id);
        const needsReturnLink = remBal > 0.005 && (!adv.settlementTxId || adv.settlementTxId === this.transaction.id);

        const matchesDirection = this.isOutflow
          ? (needsPayoutLink || needsTopUpLink)
          : needsReturnLink;
        const suggestedRole: AdvanceLinkRole = this.isOutflow
          ? (needsPayoutLink ? 'PAYOUT' : 'SETTLEMENT')
          : 'SETTLEMENT';
        const targetAmt = suggestedRole === 'PAYOUT' ? payoutGross : (Math.abs(remBal) || payoutGross);
        const subtitle = [adv.recipientName, adv.purpose].filter(Boolean).join(' • ');

        const advWord = this.translate.instant('COMMON.ADVANCE');
        const label = adv.advanceNumber ? `${advWord} ${adv.advanceNumber}` : (adv.recipientName || advWord);
        const cand: TargetCandidate = {
          key,
          targetType: 'ADVANCE',
          targetId: adv.id,
          year: adv.year || yr,
          label,
          subtitle,
          date: adv.payoutDate || adv.settledDate || '',
          currency: (adv.currency || 'PLN').toUpperCase(),
          totalAmount: payoutGross,
          remainingAmount: targetAmt,
          isSettled: this.isOutflow ? (!needsPayoutLink && !needsTopUpLink) : Boolean(adv.isSettled && !needsReturnLink),
          matchesDirection,
          advanceSuggestedRole: suggestedRole,
          titleMatch: doesTransferTitleMatchIdentifier(rawTxTitle, adv.advanceNumber),
          partyMatch: doesPartyNameMatch(rawTxParty, adv.recipientName),
          searchBlob: normalizeSearchText(
            [label, 'Zaliczka', 'Advance', adv.advanceNumber, adv.recipientName, adv.purpose, payoutGross.toFixed(2), targetAmt.toFixed(2)].join(' ')
          )
        };
        list.push(cand);
        map.set(key, cand);
      }

      // 4. Fiscal Daily Reports
      for (const rep of this.fiscalByYear.get(yr) || []) {
        if (!rep.id) continue;
        for (const dr of rep.dailyReports || []) {
          if (!dr?.id) continue;
          const targetId = `${rep.id}::${dr.id}`;
          const key = `FISCAL_DAILY_REPORT:${targetId}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const total = Number(dr.grossAmount) || 0;
          const paidByOthers = (dr.linkedTransactions || [])
            .filter((lt) => lt.txId !== this.transaction.id)
            .reduce((sum, lt) => sum + (Number(lt.amount) || 0), 0);
          const remaining = Math.max(0, round2(total - paidByOthers));
          const drNum = dr.reportNumber || dr.dailyReportNumber;
          const drDate = dr.saleDate || dr.printDate || `${rep.monthKey || `${rep.year}-01`}-01`;
          const monthLabel = `${rep.getMonthName(this.app.currentLanguage)} ${rep.year}`;
          const codes = (dr.codeAllocations || []).map((a) => a.code || a.linkedCode).filter(Boolean);
          const repWord = this.translate.instant('COMMON.REPORT_SHORT');
          const label = drNum ? `${repWord} ${drNum}` : monthLabel;

          const cand: TargetCandidate = {
            key,
            targetType: 'FISCAL_DAILY_REPORT',
            targetId,
            year: dr.year || rep.year || yr,
            label,
            subtitle: [monthLabel, codes.join(', '), dr.notes].filter(Boolean).join(' • '),
            date: drDate,
            currency: 'PLN',
            totalAmount: total,
            remainingAmount: remaining,
            isSettled: total === 0 || remaining <= 0.01,
            matchesDirection: !this.isOutflow,
            titleMatch: doesTransferTitleMatchIdentifier(rawTxTitle, drNum),
            searchBlob: normalizeSearchText(
              [label, 'Raport', 'Report', drNum, drDate, monthLabel, codes.join(' '), dr.notes, total.toFixed(2)].join(' ')
            )
          };
          list.push(cand);
          map.set(key, cand);
        }
      }

      // 5. Opposite Bank Transactions (refunds, mistaken transfers, own-account/FX transfers)
      const txWord = this.translate.instant('FINANCES.TRANSACTIONS.TYPE_TRANSACTION');
      const isYrClosed = Boolean(this.app.configurations?.isYearClosed?.(yr));
      for (const otherTx of this.txsByYear.get(yr) || []) {
        if (!otherTx?.id || otherTx.id === this.transaction.id) continue;
        const key = `BANK_TRANSACTION:${otherTx.id}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const totalAbs = round2(Math.abs(Number(otherTx.amount) || 0));
        const hasSplits = Boolean(otherTx.directCodeSplits && otherTx.directCodeSplits.length > 0);
        const hasAnySettlement = Boolean(otherTx.settlements && otherTx.settlements.length > 0);
        const directAlloc = hasSplits
          ? (otherTx.directCodeSplits || []).reduce((s, sp) => s + (Number(sp.amount) || 0), 0)
          : !hasAnySettlement && otherTx.directBudgetCode
          ? totalAbs
          : 0;
        const otherSettlementsAlloc = (otherTx.settlements || [])
          .filter((s) => !(s.targetType === 'BANK_TRANSACTION' && s.targetId === this.transaction.id))
          .reduce((s, st) => s + (Number(st.allocatedAmount) || 0), 0);
        const remainingExclCurrent = Math.max(0, round2(totalAbs - otherSettlementsAlloc - directAlloc));
        const remainingAll = getRemainingUnallocatedTransactionAmount(otherTx);

        const txSigned = Number(this.transaction.amount) || 0;
        const otherSigned = Number(otherTx.amount) || 0;
        const matchesDirection = (txSigned > 0 && otherSigned < 0) || (txSigned < 0 && otherSigned > 0);

        const rawDate = (otherTx.bookingDate || otherTx.operationDate || '').substring(0, 10);
        const displayDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
          ? `${rawDate.slice(8, 10)}.${rawDate.slice(5, 7)}.${rawDate.slice(0, 4)}`
          : rawDate;
        const cashOpNo = (otherTx.cashOperationNumber || '').trim();
        const party = (otherTx.partyName || otherTx.counterparty || '').trim();
        const title = (otherTx.transferTitle || otherTx.title || '').trim();
        const label = party || title || txWord;
        const subtitle = [cashOpNo ? `${cashOpNo}${displayDate ? ' (' + displayDate + ')' : ''}` : '', party ? title : '', otherTx.partyAccount].filter(Boolean).join(' • ');

        const cand: TargetCandidate = {
          key,
          targetType: 'BANK_TRANSACTION',
          targetId: otherTx.id,
          year: otherTx.year || yr,
          label,
          subtitle,
          date: rawDate,
          currency: (otherTx.currency || 'PLN').toUpperCase(),
          exchangeRate: Number(otherTx.exchangeRate) > 0 ? Number(otherTx.exchangeRate) : undefined,
          totalAmount: totalAbs,
          remainingAmount: remainingExclCurrent,
          isSettled: totalAbs === 0 || remainingAll <= 0.01,
          matchesDirection,
          isClosedYear: isYrClosed,
          partyAccount: otherTx.partyAccount || '',
          signedAmount: otherSigned,
          cashOperationNumber: cashOpNo || undefined,
          searchBlob: normalizeSearchText(
            [
              label,
              cashOpNo,
              'Transakcja',
              'Transaction',
              party,
              otherTx.partyAccount,
              title,
              otherTx.notes,
              rawDate,
              displayDate,
              totalAbs.toFixed(2),
              remainingExclCurrent.toFixed(2)
            ].join(' ')
          )
        };
        list.push(cand);
        map.set(key, cand);
      }
    }

    this.candidateMap = map;
    this.allCandidates = list;
    const txCurr = (this.transaction.currency || 'PLN').toUpperCase();
    for (const s of this.settlements) {
      const cand = map.get(`${s.targetType}:${s.targetId}`);
      if (cand && (cand.currency || 'PLN').toUpperCase() !== txCurr) {
        s.targetCurrency = (cand.currency || 'PLN').toUpperCase();
        if (s.targetAllocatedAmount === undefined) {
          s.targetAllocatedAmount = s.allocatedAmount;
        }
      }
    }
    this.applyCandidateFilters();
  }

  public applyCandidateFilters(): void {
    const query = normalizeSearchText(this.searchQuery);
    const assignedKeys = new Set(this.settlements.map((s) => `${s.targetType}:${s.targetId}`));
    const remDelta = Math.max(0, this.remainingDelta);

    const baseMatched = this.allCandidates.filter((cand) => {
      if (assignedKeys.has(cand.key)) return false;
      if (this.matchDirectionOnly && !cand.matchesDirection) return false;
      if (this.unsettledOnly && cand.isSettled) return false;
      if (query && !matchesSearch(cand.searchBlob, query)) return false;
      return true;
    });

    const txCurrency = (this.transaction.currency || 'PLN').toUpperCase();
    const remDeltaCents = Math.round(remDelta * 100);
    const rawTxTitle = (this.transaction.transferTitle || this.transaction.title || '').trim();
    const rawTxParty = (this.transaction.partyName || this.transaction.counterparty || '').trim();
    const rawTxAccount = (this.transaction.partyAccount || '').trim();
    const txBookingDate = this.transaction.bookingDate || this.transaction.operationDate || '';

    for (const c of this.allCandidates) {
      if (c.targetType === 'DOCUMENT') {
        const evalRes = scoreTransactionDocumentMatch({
          txAmount: Number(this.transaction.amount) || 0,
          txCurrency,
          txRemaining: remDelta,
          txExchangeRate: this.resolvedExchangeRate,
          txBookingDate,
          txTransferTitle: rawTxTitle,
          txPartyName: rawTxParty,
          docType: c.docType,
          docGrossAmount: c.docGrossAmount ?? c.totalAmount,
          docRemaining: c.remainingAmount,
          docGroupOverpaidRefund: c.docGroupOverpaidRefund,
          docCurrency: c.currency,
          docExchangeRate: c.exchangeRate,
          docIssuedOn: c.docIssuedOn,
          docPaymentDeadline: c.docPaymentDeadline,
          docInvoiceNumber: c.docInvoiceNumber,
          docKsefNumber: c.docKsefNumber,
          docPartyName: c.subtitle,
          docTaxId: c.taxId
        });
        c.exactAmountMatch = evalRes.exactAmountMatch;
        c.titleMatch = evalRes.titleMatch;
        c.partyMatch = evalRes.partyMatch;
        c.nipMatch = evalRes.nipMatch;
        c.dateProximityMatch = evalRes.dateProximityMatch;
        c.matchScore = evalRes.score;
        c.matchConfidence = evalRes.confidence;
        c.isSuggestedMatch = evalRes.isSuggested && !c.isSettled && !assignedKeys.has(c.key);
      } else if (c.targetType === 'BANK_TRANSACTION') {
        const evalPair = scoreOppositeTransactionMatch({
          txAmount: Number(this.transaction.amount) || 0,
          txCurrency,
          txRemaining: remDelta,
          txExchangeRate: this.resolvedExchangeRate,
          txBookingDate,
          txTransferTitle: rawTxTitle,
          txPartyName: rawTxParty,
          txPartyAccount: rawTxAccount,
          otherAmount: c.signedAmount ?? (this.isOutflow ? c.totalAmount : -c.totalAmount),
          otherCurrency: c.currency,
          otherRemaining: c.remainingAmount,
          otherExchangeRate: c.exchangeRate,
          otherBookingDate: c.date,
          otherTransferTitle: c.subtitle,
          otherPartyName: c.label,
          otherPartyAccount: c.partyAccount
        });
        c.exactAmountMatch = evalPair.exactAmountMatch;
        c.ibanMatch = evalPair.ibanMatch;
        c.partyMatch = evalPair.partyMatch;
        c.keywordMatch = evalPair.keywordMatch;
        c.dateProximityMatch = evalPair.dateProximityMatch;
        c.matchScore = evalPair.score;
        c.matchConfidence = evalPair.confidence;
        c.isSuggestedMatch =
          evalPair.isSuggested && !c.isSettled && !c.isClosedYear && !assignedKeys.has(c.key);
      } else {
        c.exactAmountMatch =
          remDeltaCents > 0 &&
          c.matchesDirection &&
          c.remainingAmount > 0 &&
          (c.currency || 'PLN').toUpperCase() === txCurrency &&
          Math.round(c.remainingAmount * 100) === remDeltaCents;
        const subScore =
          (c.titleMatch ? 45 : 0) +
          (c.exactAmountMatch ? 40 : 0) +
          (c.partyMatch ? 20 : 0);
        c.matchScore = c.matchesDirection ? subScore : 0;
        c.matchConfidence = subScore >= 75 ? 'HIGH' : subScore >= 45 ? 'MEDIUM' : 'LOW';
        c.isSuggestedMatch = false;
      }
    }

    this.autoMatchSuggestions = this.allCandidates
      .filter((c) => c.isSuggestedMatch && c.matchesDirection && !c.isSettled && !assignedKeys.has(c.key))
      .sort((a, b) => {
        const diff = (b.matchScore || 0) - (a.matchScore || 0);
        if (diff !== 0) return diff;
        return (b.date || '').localeCompare(a.date || '');
      })
      .slice(0, 4);

    this.countByCategory = {
      ALL: baseMatched.length,
      DOCUMENT: baseMatched.filter((c) => c.targetType === 'DOCUMENT').length,
      DELEGATION: baseMatched.filter((c) => c.targetType === 'DELEGATION').length,
      ADVANCE: baseMatched.filter((c) => c.targetType === 'ADVANCE').length,
      FISCAL_DAILY_REPORT: baseMatched.filter((c) => c.targetType === 'FISCAL_DAILY_REPORT').length,
      BANK_TRANSACTION: baseMatched.filter((c) => c.targetType === 'BANK_TRANSACTION').length
    };

    const afterCategory =
      this.categoryFilter === 'ALL'
        ? baseMatched
        : baseMatched.filter((c) => c.targetType === this.categoryFilter);

    this.amountMatchCount = afterCategory.filter((c) => c.exactAmountMatch).length;
    this.titleMatchCount = afterCategory.filter((c) => c.titleMatch).length;

    const filtered = afterCategory.filter((c) => {
      if (this.amountMatchOnly && !c.exactAmountMatch) return false;
      if (this.titleMatchOnly && !c.titleMatch) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const scoreDiff = (b.matchScore || 0) - (a.matchScore || 0);
      if (scoreDiff !== 0) return scoreDiff;
      if (Boolean(a.exactAmountMatch) !== Boolean(b.exactAmountMatch)) {
        return a.exactAmountMatch ? -1 : 1;
      }
      if (Boolean(a.partyMatch) !== Boolean(b.partyMatch)) {
        return a.partyMatch ? -1 : 1;
      }
      if ((a.year === this.year) !== (b.year === this.year)) {
        return a.year === this.year ? -1 : 1;
      }
      return (b.date || '').localeCompare(a.date || '');
    });

    this.filteredCandidates = filtered;
    this.visibleCandidates = filtered.slice(0, this.displayLimit);
  }

  public get hasTxTitle(): boolean {
    return Boolean((this.transaction?.transferTitle || this.transaction?.title || '').trim());
  }

  public isFullMatch(cand: TargetCandidate): boolean {
    return Boolean(cand.exactAmountMatch && cand.titleMatch);
  }

  public isSingleMatch(cand: TargetCandidate): boolean {
    return Boolean(cand.exactAmountMatch) !== Boolean(cand.titleMatch);
  }

  public toggleAmountMatchOnly(): void {
    this.amountMatchOnly = !this.amountMatchOnly;
    this.onFilterChange();
  }

  public toggleTitleMatchOnly(): void {
    this.titleMatchOnly = !this.titleMatchOnly;
    this.onFilterChange();
  }

  public get hasActivePickerFilters(): boolean {
    return (
      !!this.searchQuery.trim() ||
      this.categoryFilter !== 'ALL' ||
      !this.matchDirectionOnly ||
      !this.unsettledOnly ||
      this.amountMatchOnly ||
      this.titleMatchOnly
    );
  }

  public resetPickerFilters(): void {
    this.searchQuery = '';
    this.categoryFilter = 'ALL';
    this.matchDirectionOnly = true;
    this.unsettledOnly = true;
    this.amountMatchOnly = false;
    this.titleMatchOnly = false;
    this.onFilterChange();
  }

  public onFilterChange(): void {
    this.displayLimit = 40;
    this.applyCandidateFilters();
  }

  public setCategoryFilter(cat: PickerCategoryFilter): void {
    this.categoryFilter = cat;
    this.displayLimit = 40;
    this.applyCandidateFilters();
  }

  public showMoreCandidates(): void {
    this.displayLimit += 40;
    this.visibleCandidates = this.filteredCandidates.slice(0, this.displayLimit);
  }

  // --- Assigning & Editing Settlements ---
  public getLocalizedTargetLabel(s: TransactionSettlement): string {
    return localizeSettlementTargetLabel(s.targetType, s.targetLabel, this.translate);
  }

  public getLocalizedSettlementNotes(s: TransactionSettlement): string {
    return localizeSettlementNotes(s.targetType, s.notes, this.translate);
  }

  private getAdvanceRolePrefix(role: AdvanceLinkRole): string {
    if (role === 'PAYOUT') {
      return this.translate.instant('FINANCES.TRANSACTIONS.ADVANCE_ROLE_PAYOUT');
    }
    return this.translate.instant(
      this.isOutflow ? 'FINANCES.ADVANCES.OP_TOP_UP' : 'FINANCES.ADVANCES.OP_RETURN'
    );
  }

  public getCandidateForSettlement(s: TransactionSettlement): TargetCandidate | undefined {
    return this.candidateMap.get(`${s.targetType}:${s.targetId}`);
  }

  public isCrossCurrencySettlement(s: TransactionSettlement): boolean {
    const txCurr = (this.transaction?.currency || 'PLN').toUpperCase();
    const targetCurr = this.getTargetCurrency(s);
    return targetCurr !== txCurr;
  }

  public getTargetCurrency(s: TransactionSettlement): string {
    const cand = this.getCandidateForSettlement(s);
    return (cand?.currency || s.targetCurrency || this.transaction?.currency || 'PLN').toUpperCase();
  }

  private getEffectiveEurPlnRate(cand?: TargetCandidate): number | undefined {
    const candidateRate = Number(cand?.exchangeRate);
    if (candidateRate > 0) return candidateRate;
    if (Number(this.resolvedExchangeRate) > 0) return Number(this.resolvedExchangeRate);
    return undefined;
  }

  private convertAmountBetweenCurrencies(
    amount: number,
    fromCurr: string,
    toCurr: string,
    eurPlnRate?: number
  ): number {
    const cleanFrom = (fromCurr || 'PLN').toUpperCase();
    const cleanTo = (toCurr || 'PLN').toUpperCase();
    if (cleanFrom === cleanTo) return round2(amount);
    const rate = Number(eurPlnRate) || 0;
    if (!(rate > 0)) return 0;
    if (cleanFrom === 'PLN' && cleanTo === 'EUR') return round2(amount / rate);
    if (cleanFrom === 'EUR' && cleanTo === 'PLN') return round2(amount * rate);
    return 0;
  }

  private async resolveCrossCurrencyDefaults(cand: TargetCandidate, settlement: TransactionSettlement): Promise<void> {
    if (this.getEffectiveEurPlnRate(cand)) return;
    const baseDate = (
      cand.date ||
      this.transaction.bookingDate ||
      this.transaction.operationDate ||
      ''
    ).substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) return;
    const nbp = await fetchNbpRateBeforeDate('EUR', baseDate);
    if (!nbp || !(nbp.rate > 0)) return;
    cand.exchangeRate = nbp.rate;
    const txCurr = (this.transaction.currency || 'PLN').toUpperCase();
    const candCurr = (cand.currency || 'PLN').toUpperCase();
    const targetAmt = Number(settlement.targetAllocatedAmount) || 0;
    if (targetAmt > 0 && !(Number(settlement.allocatedAmount) > 0)) {
      const converted = this.convertAmountBetweenCurrencies(targetAmt, candCurr, txCurr, nbp.rate);
      if (converted > 0) {
        const rem = Math.max(0, this.remainingDelta);
        settlement.allocatedAmount = rem > 0.01 ? round2(Math.min(converted, rem)) : converted;
        this.applyCandidateFilters();
      }
    }
  }

  public getAdvanceRole(s: TransactionSettlement): AdvanceLinkRole {
    if ((s.settlementId || '').startsWith('set_adv_out_')) return 'PAYOUT';
    if ((s.settlementId || '').startsWith('set_adv_set_')) return 'SETTLEMENT';
    return this.isOutflow ? 'PAYOUT' : 'SETTLEMENT';
  }

  public setAdvanceRole(s: TransactionSettlement, role: AdvanceLinkRole): void {
    const prefix = role === 'PAYOUT' ? 'set_adv_out_' : 'set_adv_set_';
    s.settlementId = `${prefix}${s.targetId}`;
    const cand = this.getCandidateForSettlement(s);
    const opLabel = this.getAdvanceRolePrefix(role);
    s.notes = [opLabel, cand?.subtitle].filter(Boolean).join(' • ');
  }

  public async addCandidate(cand: TargetCandidate): Promise<void> {
    if (!this.canEdit) return;
    if (this.settlements.some((s) => s.targetType === cand.targetType && s.targetId === cand.targetId)) return;

    if (cand.isClosedYear && cand.targetType === 'BANK_TRANSACTION') {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.TRANSACTIONS.CLOSED_YEAR_LINK_BLOCKED', { year: cand.year }),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (
      cand.targetType === 'DOCUMENT' &&
      ((cand.isAdvanceOriginDoc && !cand.isPartialAdvanceDoc) || cand.isDelegationOriginDoc)
    ) {
      const confirmed = await this.confirmConvertSubledgerDocument(
        cand.label,
        cand.isDelegationOriginDoc ? 'DELEGATION' : 'ADVANCE'
      );
      if (!confirmed) return;
    }

    const rem = Math.max(0, this.remainingDelta);
    const defaultBasis = round2(cand.remainingAmount > 0 ? cand.remainingAmount : cand.totalAmount);
    const txCurr = (this.transaction.currency || 'PLN').toUpperCase();
    const candCurr = (cand.currency || 'PLN').toUpperCase();
    const isCross = candCurr !== txCurr;

    let alloc = 0;
    let targetAlloc: number | undefined;
    let targetCurrency: string | undefined;

    if (!isCross) {
      alloc = rem > 0.01 ? round2(Math.min(defaultBasis || rem, rem)) : round2(defaultBasis || 0);
    } else {
      targetCurrency = candCurr;
      const rate = this.getEffectiveEurPlnRate(cand);
      const convertedInTx = rate ? this.convertAmountBetweenCurrencies(defaultBasis, candCurr, txCurr, rate) : 0;
      alloc =
        convertedInTx > 0
          ? rem > 0.01
            ? round2(Math.min(convertedInTx, rem))
            : convertedInTx
          : rem > 0.01
          ? round2(rem)
          : 0;
      targetAlloc =
        convertedInTx > 0 && alloc < convertedInTx && rate
          ? this.convertAmountBetweenCurrencies(alloc, txCurr, candCurr, rate)
          : defaultBasis;
    }

    let settlementId = `set_${cand.targetType.toLowerCase()}_${cand.targetId}`;
    let notes = cand.subtitle || '';
    if (cand.targetType === 'DOCUMENT') {
      settlementId = `set_doc_${cand.targetId}`;
    } else if (cand.targetType === 'DELEGATION') {
      settlementId = `set_del_${cand.targetId}`;
    } else if (cand.targetType === 'FISCAL_DAILY_REPORT') {
      settlementId = `set_fisc_${cand.targetId}`;
    } else if (cand.targetType === 'ADVANCE') {
      const role: AdvanceLinkRole = cand.advanceSuggestedRole || (this.isOutflow ? 'PAYOUT' : 'SETTLEMENT');
      settlementId = role === 'PAYOUT' ? `set_adv_out_${cand.targetId}` : `set_adv_set_${cand.targetId}`;
      const prefix = this.getAdvanceRolePrefix(role);
      notes = [prefix, cand.subtitle].filter(Boolean).join(' • ');
    } else if (cand.targetType === 'BANK_TRANSACTION') {
      settlementId = `set_tx_${cand.targetId}`;
      notes = '';
    }

    const d = (cand.date || '').substring(0, 10);
    const displayDate = /^\d{4}-\d{2}-\d{2}$/.test(d)
      ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`
      : d;
    const settlementLabel =
      cand.targetType === 'BANK_TRANSACTION'
        ? [cand.cashOperationNumber || displayDate, cand.label].filter(Boolean).join(' • ')
        : cand.label;

    const newSettlement: TransactionSettlement = {
      settlementId,
      targetType: cand.targetType,
      targetId: cand.targetId,
      targetLabel: settlementLabel,
      allocatedAmount: alloc,
      ...(targetAlloc !== undefined ? { targetAllocatedAmount: targetAlloc } : {}),
      ...(targetCurrency ? { targetCurrency } : {}),
      notes
    };
    this.settlements.push(newSettlement);

    if (isCross && !this.getEffectiveEurPlnRate(cand)) {
      this.resolveCrossCurrencyDefaults(cand, newSettlement);
    }

    this.applyCandidateFilters();
  }

  private async confirmConvertSubledgerDocument(label: string, origin: 'ADVANCE' | 'DELEGATION'): Promise<boolean> {
    const titleKey =
      origin === 'DELEGATION'
        ? 'FINANCES.TRANSACTIONS.CONFIRM_CONVERT_DELEGATION_DOC_TITLE'
        : 'FINANCES.TRANSACTIONS.CONFIRM_CONVERT_ADVANCE_DOC_TITLE';
    const msgKey =
      origin === 'DELEGATION'
        ? 'FINANCES.TRANSACTIONS.CONFIRM_CONVERT_DELEGATION_DOC_MSG'
        : 'FINANCES.TRANSACTIONS.CONFIRM_CONVERT_ADVANCE_DOC_MSG';
    return new Promise(async (resolve) => {
      const alert = await this.alertCtrl.create({
        header: this.translate.instant(titleKey),
        message: this.translate.instant(msgKey, { label }),
        buttons: [
          {
            text: this.translate.instant('COMMON.CANCEL'),
            role: 'cancel',
            handler: () => resolve(false)
          },
          {
            text: this.translate.instant('COMMON.CONFIRM'),
            handler: () => resolve(true)
          }
        ]
      });
      await alert.present();
    });
  }

  public removeSettlement(index: number): void {
    this.settlements.splice(index, 1);
    this.applyCandidateFilters();
  }

  public fillSettlementRemainder(s: TransactionSettlement): void {
    const otherSettlements = this.settlements
      .filter((item) => item !== s)
      .reduce((sum, item) => sum + (Number(item.allocatedAmount) || 0), 0);
    const rem = Math.max(0, round2(this.targetAmount - otherSettlements - this.totalDirectSplitAmount));
    s.allocatedAmount = rem;
    if (this.isCrossCurrencySettlement(s)) {
      const cand = this.getCandidateForSettlement(s);
      const rate = this.getEffectiveEurPlnRate(cand);
      if (rate && !(Number(s.targetAllocatedAmount) > 0)) {
        s.targetAllocatedAmount = this.convertAmountBetweenCurrencies(
          rem,
          this.transaction.currency || 'PLN',
          this.getTargetCurrency(s),
          rate
        );
      }
    }
    this.applyCandidateFilters();
  }

  public fillSettlementTargetAmount(s: TransactionSettlement): void {
    const cand = this.getCandidateForSettlement(s);
    if (!cand) return;
    const candBasis = round2(cand.remainingAmount > 0 ? cand.remainingAmount : cand.totalAmount);
    const txCurr = (this.transaction.currency || 'PLN').toUpperCase();
    const candCurr = (cand.currency || 'PLN').toUpperCase();
    if (candCurr === txCurr) {
      s.allocatedAmount = candBasis;
    } else {
      s.targetCurrency = candCurr;
      s.targetAllocatedAmount = candBasis;
      const rate = this.getEffectiveEurPlnRate(cand);
      if (rate) {
        s.allocatedAmount = this.convertAmountBetweenCurrencies(candBasis, candCurr, txCurr, rate);
      }
    }
    this.applyCandidateFilters();
  }

  public async jumpToTarget(s: TransactionSettlement): Promise<void> {
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }

    const targetYear = this.getCandidateForSettlement(s)?.year || this.year;
    if (
      this.embeddedMode &&
      this.openTargetRequested.observed &&
      (s.targetType === 'DOCUMENT' ||
        s.targetType === 'DELEGATION' ||
        s.targetType === 'ADVANCE' ||
        s.targetType === 'BANK_TRANSACTION')
    ) {
      this.openTargetRequested.emit({
        targetType: s.targetType,
        targetId: s.targetId,
        year: targetYear
      });
      return;
    }

    if (s.targetType === 'DOCUMENT') {
      this.navService.jumpToDocument(s.targetId, targetYear, { openEditor: true });
    } else if (s.targetType === 'DELEGATION') {
      this.navService.jumpToDelegation(s.targetId, targetYear, { openEditor: true });
    } else if (s.targetType === 'ADVANCE') {
      this.navService.jumpToAdvance(s.targetId, targetYear, { openEditor: true });
    } else if (s.targetType === 'FISCAL_DAILY_REPORT') {
      this.navService.jumpToFiscal(s.targetId, targetYear, { openEditor: true });
    } else if (s.targetType === 'BANK_TRANSACTION') {
      this.navService.jumpToTransaction(s.targetId, targetYear, { openEditor: true });
    }
  }

  // --- Direct Code Splits (Co-existing) ---
  public enableDirectCodingWithRemainder(): void {
    this.showDirectSection = true;
    const rem = Math.max(0, this.remainingDelta);
    if (this.directSplits.length === 0) {
      this.directSplits.push({
        id: `split_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        code: '',
        codeType: 'BUDGET_CODE',
        amount: rem
      });
    } else if (rem > 0.01 && this.directSplits.length === 1 && !(Number(this.directSplits[0].amount) > 0)) {
      this.directSplits[0].amount = rem;
    }
  }

  public addDirectSplitRow(): void {
    this.showDirectSection = true;
    const rem = Math.max(0, this.remainingDelta);
    this.directSplits.push({
      id: `split_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      code: '',
      codeType: 'BUDGET_CODE',
      amount: rem
    });
  }

  public removeDirectSplitRow(index: number): void {
    this.directSplits.splice(index, 1);
    if (this.directSplits.length === 0) {
      this.showDirectSection = false;
    }
    this.applyCandidateFilters();
  }

  public fillDirectSplitRemainder(item: DirectCodeSplitItem): void {
    const otherDirect = this.directSplits
      .filter((s) => s !== item)
      .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    item.amount = Math.max(0, round2(this.targetAmount - this.totalSettledTargetsAmount - otherDirect));
    this.applyCandidateFilters();
  }

  // --- Clear / Save ---
  public async clearAllAssignments(): Promise<void> {
    this.settlements = [];
    this.directSplits = [];
    this.showDirectSection = false;
    await this.persistTransaction();
  }

  public async save(): Promise<void> {
    await this.saveAndReturn();
  }

  private async persistTransaction(): Promise<boolean> {
    const cleanedSettlements: TransactionSettlement[] = this.settlements
      .filter((s) => (Number(s.allocatedAmount) || 0) > 0)
      .map((s) => {
        const isCross = this.isCrossCurrencySettlement(s);
        const targetAmt = round2(Number(s.targetAllocatedAmount) || 0);
        return {
          settlementId: s.settlementId,
          targetType: s.targetType,
          targetId: s.targetId,
          targetLabel: this.getLocalizedTargetLabel(s) || s.targetLabel,
          allocatedAmount: round2(Number(s.allocatedAmount) || 0),
          ...(isCross && targetAmt > 0 ? { targetAllocatedAmount: targetAmt } : {}),
          ...(isCross ? { targetCurrency: this.getTargetCurrency(s) } : {}),
          notes: this.getLocalizedSettlementNotes(s) || s.notes
        };
      });

    const cleanedSplits: DirectCodeSplitItem[] = this.directSplits
      .filter((s) => Boolean((s.code || '').trim()) && (Number(s.amount) || 0) > 0)
      .map((s) => ({
        id: s.id,
        code: s.code.trim(),
        codeType: s.codeType || 'BUDGET_CODE',
        amount: round2(Number(s.amount) || 0),
        description: s.description
      }));

    this.transaction.settlements = cleanedSettlements;
    this.transaction.directCodeSplits = cleanedSplits;
    this.transaction.notes = (this.notes || '').trim();
    if ((this.transaction.currency || 'PLN').toUpperCase() === 'EUR' && this.resolvedExchangeRate && this.resolvedExchangeDate) {
      this.transaction.exchangeRate = this.resolvedExchangeRate;
      this.transaction.exchangeDate = this.resolvedExchangeDate;
    }
    this.transaction.directBudgetCode =
      cleanedSettlements.length === 0 && cleanedSplits.length === 1
        ? cleanedSplits[0].code
        : undefined;
    this.transaction.isBankFeeOrInterest = cleanedSplits.length > 0 && cleanedSettlements.length === 0;
    this.transaction.recomputeReconciliationStatus();

    this.isSaving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const saved = await this.financesService.saveTransaction(this.transaction);
      for (const y of this.loadedYearsForPicker) {
        this.financesService.invalidateDocumentsCache(y);
        this.financesService.invalidateTransactionsCache(y);
        this.financesService.invalidateFiscalReportsCache(y);
        this.financesService.invalidateAdvancesCache(y);
        this.financesService.invalidateDelegationsCache(y);
      }
      this.loadedEpochsByYear.clear();
      this.transaction = saved;
      this.settlements = (saved.settlements || []).map((s) => ({ ...s }));
      this.directSplits = (saved.directCodeSplits || []).map((s) => ({ ...s }));
      this.showDirectSection = this.directSplits.length > 0;
      this.notes = saved.notes || '';
      this.hasExternalChanges = false;
      this.initialSnapshot = this.buildSnapshot();
      if (loading) await loading.dismiss();

      if (this.embeddedMode) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('COMMON.SAVE_SUCCESS'),
          duration: 1800,
          color: 'success'
        });
        await toast.present();
        void Promise.all(this.getActiveTargetYears().map((y) => this.loadYearData(y, false)));
        this.savedTransaction.emit(saved);
      } else {
        this.modalCtrl.dismiss({ savedTransaction: saved, role: 'saved' });
      }
      return true;
    } catch (err: any) {
      if (loading) await loading.dismiss();
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.isSaving = false;
    }
  }

  public get isCashTx(): boolean {
    return isCashTransaction(this.transaction);
  }

  public get canTransferWithCashDesk(): boolean {
    return Boolean(
      this.canEdit &&
        !this.isCashTx &&
        this.stateService.canEditCashDesk &&
        (this.transaction?.currency || 'PLN').toUpperCase() === 'PLN' &&
        this.remainingDelta > 0.01
    );
  }

  public async openTransferWithCashDeskModal(): Promise<void> {
    if (!this.canTransferWithCashDesk || !this.transaction?.id) return;
    const txYear = Number(this.transaction.year || this.year || new Date().getFullYear());
    const amountPln = Math.max(0.01, Math.round(this.remainingDelta * 100) / 100);
    // Bank outflow (ATM withdrawal) becomes KP cash inflow; bank inflow (cash deposit) becomes KW cash outflow.
    const cashDirection = this.isOutflow ? 'INFLOW' : 'OUTFLOW';
    const rawDate = (this.transaction.bookingDate || this.transaction.operationDate || '').substring(0, 10);
    const defaultTitle = cashDirection === 'INFLOW'
      ? this.translate.instant('FINANCES.CASH_DESK.PAIR_ATM_WITHDRAWAL_TITLE')
      : this.translate.instant('FINANCES.CASH_DESK.PAIR_BANK_DEPOSIT_TITLE');

    const modal = await this.modalCtrl.create({
      component: CashEntryModalComponent,
      componentProps: {
        year: txYear,
        canEdit: this.stateService.canEditCashDesk,
        canExport: this.stateService.canExportCashDesk,
        prefillDirection: cashDirection,
        prefillAmount: amountPln,
        prefillDate: rawDate || undefined,
        prefillPartyName: this.transaction.partyName || 'Bank / Kasa gotówkowa',
        prefillTransferTitle: this.transaction.transferTitle || defaultTitle,
        prefillSettlement: {
          settlementId: `stl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          targetType: 'BANK_TRANSACTION',
          targetId: this.transaction.id,
          targetLabel: [
            /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? `${rawDate.slice(8, 10)}.${rawDate.slice(5, 7)}.${rawDate.slice(0, 4)}` : rawDate,
            this.transaction.partyName || this.transaction.transferTitle
          ].filter(Boolean).join(' • '),
          allocatedAmount: amountPln,
          targetAllocatedAmount: amountPln,
          targetCurrency: 'PLN'
        }
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedTransaction) {
      const savedCash: BankTransactionRecord = data.savedTransaction;
      this.settlements = [
        ...this.settlements,
        {
          settlementId: `stl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          targetType: 'BANK_TRANSACTION',
          targetId: savedCash.id,
          targetLabel: [savedCash.cashOperationNumber, savedCash.transferTitle].filter(Boolean).join(' • '),
          allocatedAmount: amountPln,
          targetAllocatedAmount: amountPln,
          targetCurrency: 'PLN'
        }
      ];
      this.hasExternalChanges = true;
      await this.save();
    }
  }

  public async toggleFlag(): Promise<void> {
    const tx = this.transaction;
    if (!this.canEdit || !tx?.id || this.isTogglingFlag) return;
    this.isTogglingFlag = true;
    try {
      await toggleFlaggableEntity({
        entity: tx,
        persist: (nextFlagged) =>
          this.financesService.setTransactionFlag(tx.id, nextFlagged, tx.year || this.year),
        toastCtrl: this.toastCtrl,
        translate: this.translate,
        onSuccess: () => {
          this.hasExternalChanges = true;
          this.flaggedTransaction.emit(tx);
        }
      });
    } finally {
      this.isTogglingFlag = false;
    }
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({ externalChanges: this.hasExternalChanges });
    } else {
      this.modalCtrl.dismiss(this.hasExternalChanges ? { externalChanges: true } : null, 'cancel');
    }
  }
}
