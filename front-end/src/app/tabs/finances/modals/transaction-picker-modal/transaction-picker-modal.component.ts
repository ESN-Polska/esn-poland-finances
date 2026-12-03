import { AfterViewInit, Component, Input, OnInit, ViewChild, ElementRef, inject } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AccountingDocumentType } from '@models/accounting-document.model';
import { normalizeSearchText } from '@models/search.util';
import { FinancesService } from '../../../../services/finances.service';

export type TxDirectionFilter = 'ALL' | 'OUTFLOW' | 'INFLOW';

@Component({
  selector: 'app-transaction-picker-modal',
  templateUrl: './transaction-picker-modal.component.html',
  styleUrls: ['./transaction-picker-modal.component.scss']
})
export class TransactionPickerModalComponent implements OnInit, AfterViewInit {
  private modalCtrl = inject(ModalController);
  private financesService = inject(FinancesService);

  @ViewChild('searchInput') searchInputRef?: ElementRef<HTMLInputElement>;

  @Input() transactions: BankTransactionRecord[] = [];
  @Input() year?: number;
  @Input() alreadyLinkedIds: string[] = [];
  @Input() documentType?: AccountingDocumentType;
  @Input() documentLabel?: string;
  @Input() documentGrossAmount?: number;
  @Input() remainingToPay?: number;
  @Input() documentCurrency: string = 'PLN';
  @Input() initialDirectionFilter?: TxDirectionFilter;
  @Input() customTitle?: string;
  @Input() customAmountLabel?: string;

  public loading: boolean = false;
  public searchQuery: string = '';
  public directionFilter: TxDirectionFilter = 'ALL';
  public unsettledOnly: boolean = false;
  public displayLimit: number = 60;

  public sortedTransactions: BankTransactionRecord[] = [];
  public filteredTransactions: BankTransactionRecord[] = [];
  public visibleTransactions: BankTransactionRecord[] = [];

  public totalCount: number = 0;
  public outflowCount: number = 0;
  public inflowCount: number = 0;
  public unsettledCount: number = 0;

  private alreadyLinkedSet = new Set<string>();

  async ngOnInit(): Promise<void> {
    this.alreadyLinkedSet = new Set(this.alreadyLinkedIds || []);
    if (this.initialDirectionFilter) {
      this.directionFilter = this.initialDirectionFilter;
    }

    if ((!this.transactions || this.transactions.length === 0) && this.year) {
      this.loading = true;
      try {
        this.transactions = await this.financesService.getTransactions(this.year);
      } finally {
        this.loading = false;
      }
    }

    this.prepareTransactions();
  }

  ngAfterViewInit(): void {
    setTimeout(() => {
      this.searchInputRef?.nativeElement?.focus();
    }, 180);
  }

  private prepareTransactions(): void {
    const list = Array.isArray(this.transactions) ? [...this.transactions] : [];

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

  public toggleUnsettledOnly(): void {
    this.unsettledOnly = !this.unsettledOnly;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public showMore(): void {
    this.displayLimit += 60;
    this.visibleTransactions = this.filteredTransactions.slice(0, this.displayLimit);
  }

  private applyFilters(): void {
    const q = normalizeSearchText(this.searchQuery.trim());
    const qDot = this.searchQuery.trim().toLowerCase().replace(/,/g, '.').replace(/\s+/g, '');

    this.filteredTransactions = this.sortedTransactions.filter((tx) => {
      if (this.directionFilter === 'OUTFLOW' && tx.amount >= 0) return false;
      if (this.directionFilter === 'INFLOW' && tx.amount <= 0) return false;
      if (this.unsettledOnly && !this.isTxUnsettled(tx)) return false;

      if (!q) return true;

      const party = normalizeSearchText(tx.partyName);
      const title = normalizeSearchText(tx.transferTitle);
      const isoDate = (tx.bookingDate || tx.operationDate || '').toLowerCase();
      const plDate = this.formatPlDate(isoDate);
      const amtAbs = Math.abs(tx.amount).toFixed(2);
      const amtRaw = String(tx.amount);
      const directCode = normalizeSearchText(tx.directBudgetCode);
      const settlementLabels = normalizeSearchText(
        (tx.settlements || []).map((s) => s.targetLabel || '').join(' ')
      );

      return (
        party.includes(q) ||
        title.includes(q) ||
        isoDate.includes(q) ||
        plDate.includes(q) ||
        amtAbs.includes(qDot) ||
        amtRaw.includes(qDot) ||
        directCode.includes(q) ||
        settlementLabels.includes(q)
      );
    });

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
    const target = this.remainingToPay && this.remainingToPay > 0 ? this.remainingToPay : (this.documentGrossAmount || 0);
    if (target <= 0) return false;
    if (this.documentType === 'COST' && tx.amount >= 0) return false;
    if (this.documentType === 'REVENUE' && tx.amount <= 0) return false;
    return Math.abs(Math.abs(tx.amount) - target) <= 0.02;
  }

  public getSettlementSummary(tx: BankTransactionRecord): string {
    if (tx.settlements?.length) {
      return tx.settlements.map((s) => s.targetLabel || s.targetId).filter(Boolean).join(', ');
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
