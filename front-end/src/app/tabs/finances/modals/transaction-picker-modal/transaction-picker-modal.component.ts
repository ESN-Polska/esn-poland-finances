import { AfterViewInit, Component, Input, OnInit, ViewChild, ElementRef, inject } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { BankTransactionRecord, isCashTransaction } from '@models/cashflow-transaction.model';
import { AccountingDocumentType } from '@models/accounting-document.model';
import { normalizeSearchText } from '@models/search.util';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import {
  doesTransferTitleMatchIdentifier,
  localizeSettlementTargetLabel
} from '../../utils/settlement-label.util';
import {
  doesPartyNameMatchEnhanced,
  doesTransactionMatchDocumentTaxId,
  scoreTransactionDocumentMatch
} from '../../utils/transaction-document-match.util';

export type TxDirectionFilter = 'ALL' | 'OUTFLOW' | 'INFLOW';

@Component({
  selector: 'app-transaction-picker-modal',
  templateUrl: './transaction-picker-modal.component.html',
  styleUrls: ['./transaction-picker-modal.component.scss']
})
export class TransactionPickerModalComponent implements OnInit, AfterViewInit {
  private modalCtrl = inject(ModalController);
  private financesService = inject(FinancesService);
  private stateService = inject(FinancesStateService);
  private translate = inject(TranslateService);

  @ViewChild('searchInput') searchInputRef?: ElementRef<HTMLInputElement>;

  @Input() transactions: BankTransactionRecord[] = [];
  @Input() year?: number;
  @Input() alreadyLinkedIds: string[] = [];
  @Input() documentType?: AccountingDocumentType;
  @Input() documentNumber?: string;
  @Input() ksefNumber?: string;
  @Input() documentLabel?: string;
  @Input() documentGrossAmount?: number;
  @Input() remainingToPay?: number;
  @Input() documentCurrency: string = 'PLN';
  @Input() partyName?: string;
  @Input() partyTaxId?: string;
  @Input() initialDirectionFilter?: TxDirectionFilter;
  @Input() customTitle?: string;
  @Input() customAmountLabel?: string;

  public loading: boolean = false;
  public loadingAdjacent: boolean = false;
  public searchQuery: string = '';
  public directionFilter: TxDirectionFilter = 'ALL';
  public unsettledOnly: boolean = false;
  public amountMatchOnly: boolean = false;
  public titleMatchOnly: boolean = false;
  public includeAdjacentYears: boolean = false;
  public displayLimit: number = 60;

  private baseYearTransactions: BankTransactionRecord[] = [];
  private adjacentTransactions: BankTransactionRecord[] = [];

  public sortedTransactions: BankTransactionRecord[] = [];
  public filteredTransactions: BankTransactionRecord[] = [];
  public visibleTransactions: BankTransactionRecord[] = [];

  public totalCount: number = 0;
  public outflowCount: number = 0;
  public inflowCount: number = 0;
  public unsettledCount: number = 0;
  public amountMatchCount: number = 0;
  public titleMatchCount: number = 0;

  private alreadyLinkedSet = new Set<string>();

  async ngOnInit(): Promise<void> {
    this.alreadyLinkedSet = new Set(this.alreadyLinkedIds || []);
    const isNegativeDoc = (this.documentGrossAmount || 0) < -0.005;
    if (this.initialDirectionFilter) {
      this.directionFilter = this.initialDirectionFilter;
    } else if (this.documentType === 'COST') {
      this.directionFilter = isNegativeDoc ? 'INFLOW' : 'OUTFLOW';
    } else if (this.documentType === 'REVENUE') {
      this.directionFilter = isNegativeDoc ? 'OUTFLOW' : 'INFLOW';
    }

    if ((!this.transactions || this.transactions.length === 0) && this.year) {
      this.loading = true;
      try {
        this.transactions = await this.financesService.getTransactions(this.year);
      } finally {
        this.loading = false;
      }
    }

    this.baseYearTransactions = [...(this.transactions || [])];
    this.prepareTransactions();
  }

  ngAfterViewInit(): void {
    setTimeout(() => {
      this.searchInputRef?.nativeElement?.focus();
    }, 180);
  }

  private prepareTransactions(): void {
    const canCash = this.stateService.canAccessCashDesk;
    const canBank = this.stateService.canAccessBankTransactions;
    const list = (Array.isArray(this.transactions) ? [...this.transactions] : []).filter((tx) => {
      const cash = isCashTransaction(tx);
      return cash ? canCash : canBank;
    });

    // Sort newest transactions first (bookingDate/operationDate desc, then sequence number desc)
    list.sort((a, b) => {
      const dateA = a.bookingDate || a.operationDate || '';
      const dateB = b.bookingDate || b.operationDate || '';
      if (dateB !== dateA) {
        return dateB.localeCompare(dateA);
      }
      const seqA = Number(a.statementSequenceNumber) || 0;
      const seqB = Number(b.statementSequenceNumber) || 0;
      if (seqB !== seqA) {
        return seqB - seqA;
      }
      return (b.createdAt || '').localeCompare(a.createdAt || '');
    });

    this.sortedTransactions = list;
    this.totalCount = list.length;
    this.outflowCount = list.filter((tx) => tx.amount < 0).length;
    this.inflowCount = list.filter((tx) => tx.amount > 0).length;
    this.unsettledCount = list.filter((tx) => this.isTxUnsettled(tx)).length;
    this.amountMatchCount = list.filter((tx) => !this.isAlreadyLinked(tx) && this.isExactAmountMatch(tx)).length;
    this.titleMatchCount = list.filter((tx) => !this.isAlreadyLinked(tx) && this.isTitleMatch(tx)).length;

    this.applyFilters();
  }

  public onSearchChange(value: string): void {
    this.searchQuery = value;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public clearSearch(): void {
    this.searchQuery = '';
    this.displayLimit = 60;
    this.applyFilters();
    this.searchInputRef?.nativeElement?.focus();
  }

  public setDirectionFilter(filter: TxDirectionFilter): void {
    this.directionFilter = filter;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public get hasActiveFilters(): boolean {
    return (
      !!this.searchQuery.trim() ||
      this.directionFilter !== 'ALL' ||
      this.unsettledOnly ||
      this.amountMatchOnly ||
      this.titleMatchOnly
    );
  }

  public resetFilters(): void {
    this.searchQuery = '';
    this.directionFilter = 'ALL';
    this.unsettledOnly = false;
    this.amountMatchOnly = false;
    this.titleMatchOnly = false;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public toggleUnsettledOnly(): void {
    this.unsettledOnly = !this.unsettledOnly;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public toggleAmountMatchOnly(): void {
    this.amountMatchOnly = !this.amountMatchOnly;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public toggleTitleMatchOnly(): void {
    this.titleMatchOnly = !this.titleMatchOnly;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public async toggleAdjacentYears(): Promise<void> {
    if (!this.year) return;
    this.includeAdjacentYears = !this.includeAdjacentYears;
    if (this.includeAdjacentYears && this.adjacentTransactions.length === 0) {
      this.loadingAdjacent = true;
      try {
        const [prev, next] = await Promise.all([
          this.financesService.getTransactions(this.year - 1).catch(() => []),
          this.financesService.getTransactions(this.year + 1).catch(() => [])
        ]);
        this.adjacentTransactions = [...(prev || []), ...(next || [])];
      } finally {
        this.loadingAdjacent = false;
      }
    }

    const combined = this.includeAdjacentYears
      ? [...this.baseYearTransactions, ...this.adjacentTransactions]
      : [...this.baseYearTransactions];
    const dedup = new Map<string, BankTransactionRecord>();
    for (const tx of combined) {
      if (tx?.id && !dedup.has(tx.id)) {
        dedup.set(tx.id, tx);
      }
    }
    this.transactions = Array.from(dedup.values());
    this.displayLimit = 60;
    this.prepareTransactions();
  }

  public showMore(): void {
    this.displayLimit += 60;
    this.visibleTransactions = this.filteredTransactions.slice(0, this.displayLimit);
  }

  public get targetMatchAmount(): number {
    return this.remainingToPay && this.remainingToPay > 0
      ? this.remainingToPay
      : Math.abs(this.documentGrossAmount || 0);
  }

  public get effectiveDocumentNumber(): string {
    if (this.documentNumber !== undefined) {
      return (this.documentNumber || '').trim();
    }
    const label = (this.documentLabel || '').trim();
    if (label.includes('•')) {
      return label.split('•')[0].trim();
    }
    return '';
  }

  private get effectivePartyHint(): string {
    const raw = (this.partyName || '').trim();
    if (raw) return normalizeSearchText(raw);
    const labelParts = (this.documentLabel || '').split('•');
    if (labelParts.length > 1) {
      return normalizeSearchText(labelParts[labelParts.length - 1]);
    }
    return '';
  }

  public isPartyMatch(tx: BankTransactionRecord): boolean {
    return doesPartyNameMatchEnhanced(this.effectivePartyHint, tx.partyName);
  }

  public isNipMatch(tx: BankTransactionRecord): boolean {
    return doesTransactionMatchDocumentTaxId(this.partyTaxId, tx.transferTitle, tx.partyName);
  }

  public isCashTx(tx: BankTransactionRecord): boolean {
    return isCashTransaction(tx);
  }

  private applyFilters(): void {
    const q = normalizeSearchText(this.searchQuery.trim());
    const qDot = this.searchQuery.trim().toLowerCase().replace(/,/g, '.').replace(/\s+/g, '');

    const filtered = this.sortedTransactions.filter((tx) => {
      if (this.directionFilter === 'OUTFLOW' && tx.amount >= 0) return false;
      if (this.directionFilter === 'INFLOW' && tx.amount <= 0) return false;
      if (this.unsettledOnly && !this.isTxUnsettled(tx)) return false;
      if (this.amountMatchOnly && (this.isAlreadyLinked(tx) || !this.isExactAmountMatch(tx))) return false;
      if (this.titleMatchOnly && (this.isAlreadyLinked(tx) || !this.isTitleMatch(tx))) return false;

      if (!q) return true;

      const party = normalizeSearchText(tx.partyName);
      const title = normalizeSearchText(tx.transferTitle);
      const cashNo = normalizeSearchText(tx.cashOperationNumber);
      const isoDate = (tx.bookingDate || tx.operationDate || '').toLowerCase();
      const plDate = this.formatPlDate(isoDate);
      const amtAbs = Math.abs(tx.amount).toFixed(2);
      const amtRaw = String(tx.amount);
      const directCode = normalizeSearchText(tx.directBudgetCode);
      const settlementLabels = normalizeSearchText(
        (tx.settlements || [])
          .map((s) => `${s.targetLabel || ''} ${localizeSettlementTargetLabel(s.targetType, s.targetLabel, this.translate)}`)
          .join(' ')
      );

      return (
        party.includes(q) ||
        title.includes(q) ||
        cashNo.includes(q) ||
        isoDate.includes(q) ||
        plDate.includes(q) ||
        amtAbs.includes(qDot) ||
        amtRaw.includes(qDot) ||
        directCode.includes(q) ||
        settlementLabels.includes(q)
      );
    });

    // Rank matches using unified Auto-Match scoring while keeping date desc order otherwise
    filtered.sort((a, b) => {
      const linkedA = this.isAlreadyLinked(a);
      const linkedB = this.isAlreadyLinked(b);
      if (linkedA !== linkedB) return linkedA ? 1 : -1;

      const scoreA = !linkedA ? this.getTxMatchScore(a) : -1;
      const scoreB = !linkedB ? this.getTxMatchScore(b) : -1;
      if (scoreA !== scoreB) return scoreB - scoreA;

      const amtA = !linkedA && this.isExactAmountMatch(a);
      const amtB = !linkedB && this.isExactAmountMatch(b);
      if (amtA !== amtB) return amtA ? -1 : 1;

      const partyA = !linkedA && this.isPartyMatch(a);
      const partyB = !linkedB && this.isPartyMatch(b);
      if (partyA !== partyB) return partyA ? -1 : 1;

      const unsettledA = this.isTxUnsettled(a);
      const unsettledB = this.isTxUnsettled(b);
      if (unsettledA !== unsettledB) return unsettledA ? -1 : 1;

      if (this.year && (a.year === this.year) !== (b.year === this.year)) {
        return a.year === this.year ? -1 : 1;
      }
      return 0;
    });

    this.filteredTransactions = filtered;
    this.visibleTransactions = this.filteredTransactions.slice(0, this.displayLimit);
  }

  private formatPlDate(iso: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    if (!match) return iso;
    return `${match[3]}.${match[2]}.${match[1]}`;
  }

  public isAlreadyLinked(tx: BankTransactionRecord): boolean {
    return this.alreadyLinkedSet.has(tx.id);
  }

  public getSettledAmount(tx: BankTransactionRecord): number {
    const settlementsSum = (tx.settlements || []).reduce((sum, s) => sum + (Number(s.allocatedAmount) || 0), 0);
    const splitsSum = (tx.directCodeSplits || []).reduce((sum, sp) => sum + (Number(sp.amount) || 0), 0);
    return Math.round((settlementsSum + splitsSum) * 100) / 100;
  }

  public getRemainingUnsettled(tx: BankTransactionRecord): number {
    if (tx.directBudgetCode && (!tx.settlements || tx.settlements.length === 0)) {
      return 0;
    }
    return Math.max(0, Math.round((Math.abs(tx.amount) - this.getSettledAmount(tx)) * 100) / 100);
  }

  public isTxUnsettled(tx: BankTransactionRecord): boolean {
    if (tx.reconciliationStatus === 'MATCHED' || tx.reconciliationStatus === 'DIRECT_CODED') {
      return false;
    }
    return this.getRemainingUnsettled(tx) > 0.01;
  }

  public isPartiallySettled(tx: BankTransactionRecord): boolean {
    const settled = this.getSettledAmount(tx);
    return settled > 0.01 && this.getRemainingUnsettled(tx) > 0.01;
  }

  public isExactAmountMatch(tx: BankTransactionRecord): boolean {
    const target = this.remainingToPay && this.remainingToPay > 0
      ? this.remainingToPay
      : Math.abs(this.documentGrossAmount || 0);
    const targetCents = Math.round(target * 100);
    if (targetCents <= 0) return false;
    const isNegativeDoc = (this.documentGrossAmount || 0) < -0.005;
    const expectInflow =
      (this.documentType === 'REVENUE' && !isNegativeDoc) ||
      (this.documentType === 'COST' && isNegativeDoc);
    const expectOutflow =
      (this.documentType === 'COST' && !isNegativeDoc) ||
      (this.documentType === 'REVENUE' && isNegativeDoc);
    if (expectOutflow && tx.amount >= 0) return false;
    if (expectInflow && tx.amount <= 0) return false;
    if ((tx.currency || 'PLN').toUpperCase() !== (this.documentCurrency || 'PLN').toUpperCase()) return false;
    return (
      Math.round(Math.abs(tx.amount) * 100) === targetCents ||
      Math.round(this.getRemainingUnsettled(tx) * 100) === targetCents
    );
  }

  public isTitleMatch(tx: BankTransactionRecord): boolean {
    return doesTransferTitleMatchIdentifier(tx.transferTitle, this.effectiveDocumentNumber, this.ksefNumber);
  }

  private getTxMatchScore(tx: BankTransactionRecord): number {
    return scoreTransactionDocumentMatch({
      txAmount: Number(tx.amount) || 0,
      txCurrency: tx.currency,
      txRemaining: this.getRemainingUnsettled(tx) || Math.abs(Number(tx.amount) || 0),
      txExchangeRate: tx.exchangeRate,
      txBookingDate: tx.bookingDate || tx.operationDate,
      txTransferTitle: tx.transferTitle,
      txPartyName: tx.partyName,
      docType: this.documentType,
      docGrossAmount: this.documentGrossAmount ?? this.targetMatchAmount,
      docRemaining: this.targetMatchAmount,
      docCurrency: this.documentCurrency,
      docInvoiceNumber: this.effectiveDocumentNumber,
      docKsefNumber: this.ksefNumber,
      docPartyName: this.effectivePartyHint,
      docTaxId: this.partyTaxId
    }).score;
  }

  public isFullMatch(tx: BankTransactionRecord): boolean {
    return !this.isAlreadyLinked(tx) && this.isExactAmountMatch(tx) && this.isTitleMatch(tx);
  }

  public isSingleMatch(tx: BankTransactionRecord): boolean {
    if (this.isAlreadyLinked(tx)) return false;
    return this.isExactAmountMatch(tx) !== this.isTitleMatch(tx);
  }

  public getSettlementSummary(tx: BankTransactionRecord): string {
    if (tx.settlements?.length) {
      return tx.settlements
        .map((s) => localizeSettlementTargetLabel(s.targetType, s.targetLabel, this.translate) || s.targetId)
        .filter(Boolean)
        .join(', ');
    }
    if (tx.directBudgetCode) {
      return tx.directBudgetCode;
    }
    return '';
  }

  public selectTransaction(tx: BankTransactionRecord): void {
    if (this.isAlreadyLinked(tx)) return;
    this.modalCtrl.dismiss({ transaction: tx }, 'selected');
  }

  public dismiss(): void {
    this.modalCtrl.dismiss(null, 'cancel');
  }

  public trackByTxId(_: number, tx: BankTransactionRecord): string {
    return tx.id;
  }
}
