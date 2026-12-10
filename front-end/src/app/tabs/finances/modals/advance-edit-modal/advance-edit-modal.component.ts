import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AdvanceDocumentSummary, AdvanceRecord } from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { Currency } from '@models/financial-request.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';
import { fetchNbpRateBeforeDate, fetchNbpRateBeforeToday } from '../../utils/nbp-currency.util';
import { FinancesDrawerEditor, closeModalOnEntityDeleted, confirmFinancesDrawerContinue } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-advance-edit-modal',
  templateUrl: './advance-edit-modal.component.html',
  styleUrls: ['./advance-edit-modal.component.scss']
})
export class AdvanceEditModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  private translate = inject(TranslateService);

  @Input() advance?: AdvanceRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() transactions: BankTransactionRecord[] = [];
  @Input() existingAdvances: AdvanceRecord[] = [];
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevAdvance: boolean = false;
  @Input() hasNextAdvance: boolean = false;

  @Output() navigateAdvance = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedAdvance = new EventEmitter<AdvanceRecord>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();
  @Output() openDocumentRequested = new EventEmitter<{ docId: string; year?: number }>();

  public isNew: boolean = true;
  public saving: boolean = false;
  private initialSnapshot: string = '';

  // Payout fields
  public advanceNumber: string = '';
  public payoutDate: string = new Date().toISOString().substring(0, 10);
  public recipientName: string = '';
  public iban: string = '';
  public explanationAndBudget: string = '';
  public budgetCode: string = '';
  public currency: Currency = 'PLN';
  public payoutAmountInput: string = '';
  public payoutTxId: string = '';
  public linkedPayoutTx?: BankTransactionRecord;

  // Utilization (read-only from linked Documents)
  public usedGrossAmount: number = 0;
  public usedNetAmount: number = 0;
  public settledDocumentSummaries: AdvanceDocumentSummary[] = [];

  // Settlement fields
  public isSettled: boolean = false;
  public settledDate: string = '';
  public settlementTxId: string = '';
  public linkedSettlementTx?: BankTransactionRecord;
  public notes: string = '';

  // NBP EUR->PLN valuation state
  public payoutExchangeRate: number | null = null;
  public payoutExchangeDate: string = '';
  public settlementExchangeRate: number | null = null;
  public settlementExchangeDate: string = '';
  public todayExchangeRate: number | null = null;
  public todayExchangeDate: string = '';

  async ngOnInit(): Promise<void> {
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'advances' &&
        Boolean(this.advance?.id) &&
        ev.id === this.advance!.id
    );
    await this.initFromInputs();
  }

  async ngOnChanges(changes: SimpleChanges): Promise<void> {
    if (
      (changes['advance'] && !changes['advance'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      await this.initFromInputs();
    }
  }

  private async initFromInputs(): Promise<void> {
    if (this.advance) {
      this.isNew = false;
      this.advanceNumber = this.advance.advanceNumber || '';
      this.payoutDate = (this.advance.payoutDate || this.advance.issuedDate || '').substring(0, 10) || new Date().toISOString().substring(0, 10);
      this.recipientName = this.advance.recipientName || '';
      this.iban = this.advance.iban || '';
      this.explanationAndBudget = this.advance.explanationAndBudget || this.advance.purpose || '';
      this.budgetCode = this.advance.budgetCode || '';
      this.currency = this.advance.currency === 'EUR' ? 'EUR' : 'PLN';
      const amt = Number(this.advance.payoutGrossAmount ?? this.advance.amount) || 0;
      this.payoutAmountInput = amt > 0 ? this.formatNumberInput(amt) : '';
      this.payoutTxId = this.advance.payoutTxId || '';
      this.linkedPayoutTx = undefined;

      this.usedGrossAmount = Number(this.advance.usedGrossAmount ?? this.advance.settledAmount) || 0;
      this.usedNetAmount = Number(this.advance.usedNetAmount) || 0;
      this.settledDocumentSummaries = [...(this.advance.settledDocumentSummaries || [])];

      this.isSettled = Boolean(this.advance.isSettled);
      this.settledDate = (this.advance.settledDate || '').substring(0, 10);
      this.settlementTxId = this.advance.settlementTxId || '';
      this.linkedSettlementTx = undefined;
      this.notes = this.advance.notes || '';
      this.payoutExchangeRate = Number(this.advance.payoutExchangeRate) > 0 ? Number(this.advance.payoutExchangeRate) : null;
      this.payoutExchangeDate = this.advance.payoutExchangeDate || '';
      this.settlementExchangeRate = Number(this.advance.settlementExchangeRate) > 0 ? Number(this.advance.settlementExchangeRate) : null;
      this.settlementExchangeDate = this.advance.settlementExchangeDate || '';
    } else {
      this.isNew = true;
      this.payoutDate = new Date().toISOString().substring(0, 10);
      this.advanceNumber = this.computeNextAdvanceNumber(this.existingAdvances);
      this.recipientName = '';
      this.iban = '';
      this.explanationAndBudget = '';
      this.budgetCode = '';
      this.currency = 'PLN';
      this.payoutAmountInput = '';
      this.payoutTxId = '';
      this.linkedPayoutTx = undefined;
      this.usedGrossAmount = 0;
      this.usedNetAmount = 0;
      this.settledDocumentSummaries = [];
      this.isSettled = false;
      this.settledDate = '';
      this.settlementTxId = '';
      this.linkedSettlementTx = undefined;
      this.notes = '';
      this.payoutExchangeRate = null;
      this.payoutExchangeDate = '';
      this.settlementExchangeRate = null;
      this.settlementExchangeDate = '';
    }

    this.initialSnapshot = this.buildSnapshot();
    await this.loadTransactions();
    await this.refreshFxRates();
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      advanceNumber: (this.advanceNumber || '').trim(),
      payoutDate: this.payoutDate || '',
      recipientName: (this.recipientName || '').trim(),
      iban: (this.iban || '').trim(),
      explanationAndBudget: (this.explanationAndBudget || '').trim(),
      budgetCode: (this.budgetCode || '').trim(),
      currency: this.currency,
      payoutAmountInput: (this.payoutAmountInput || '').trim(),
      payoutTxId: this.payoutTxId || '',
      isSettled: Boolean(this.isSettled),
      settledDate: this.settledDate || '',
      settlementTxId: this.settlementTxId || '',
      notes: (this.notes || '').trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  public async onCurrencyOrDateChange(): Promise<void> {
    await this.refreshFxRates();
  }

  public async refreshFxRates(): Promise<void> {
    if (this.currency !== 'EUR') {
      this.payoutExchangeRate = null;
      this.payoutExchangeDate = '';
      this.settlementExchangeRate = null;
      this.settlementExchangeDate = '';
      return;
    }

    if (this.payoutDate) {
      const payoutRes = await fetchNbpRateBeforeDate('EUR', this.payoutDate);
      if (payoutRes) {
        this.payoutExchangeRate = payoutRes.rate;
        this.payoutExchangeDate = payoutRes.date;
      }
    }

    const settleRefDate = this.settledDate || (this.isSettled ? this.payoutDate : '');
    if (settleRefDate) {
      const settleRes = await fetchNbpRateBeforeDate('EUR', settleRefDate);
      if (settleRes) {
        this.settlementExchangeRate = settleRes.rate;
        this.settlementExchangeDate = settleRes.date;
      }
    } else {
      this.settlementExchangeRate = null;
      this.settlementExchangeDate = '';
    }

    if (!this.todayExchangeRate) {
      const todayRes = await fetchNbpRateBeforeToday('EUR');
      if (todayRes) {
        this.todayExchangeRate = todayRes.rate;
        this.todayExchangeDate = todayRes.date;
      }
    }
  }

  public get payoutPlnValue(): number | null {
    if (this.currency !== 'EUR' || !this.payoutExchangeRate) return null;
    return Math.round(this.parsedPayoutAmount * this.payoutExchangeRate * 100) / 100;
  }

  public get usedPlnValue(): number | null {
    if (this.currency !== 'EUR') return null;
    const rate = this.settlementExchangeRate || this.payoutExchangeRate || this.todayExchangeRate;
    if (!rate) return null;
    return Math.round(this.usedGrossAmount * rate * 100) / 100;
  }

  public get activeSettlementRate(): number | null {
    return this.isSettled
      ? (this.settlementExchangeRate || this.payoutExchangeRate || null)
      : (this.todayExchangeRate || this.settlementExchangeRate || this.payoutExchangeRate || null);
  }

  public get activeSettlementRateDate(): string {
    return this.isSettled
      ? (this.settlementExchangeDate || this.payoutExchangeDate || '')
      : (this.todayExchangeDate || this.settlementExchangeDate || this.payoutExchangeDate || '');
  }

  public get remainingPlnValue(): number | null {
    if (this.currency !== 'EUR' || !this.activeSettlementRate) return null;
    return Math.round(this.remainingBalance * this.activeSettlementRate * 100) / 100;
  }

  private async loadTransactions(): Promise<void> {
    if (!this.transactions || this.transactions.length === 0) {
      this.transactions = await this.financesService.getTransactions(this.year).catch(() => []);
    }
    if (this.isNew && !this.advanceNumber && this.existingAdvances.length === 0) {
      const list = await this.financesService.getAdvances(this.year, { summaryOnly: true }).catch(() => []);
      this.advanceNumber = this.computeNextAdvanceNumber(list);
    }
    if (this.payoutTxId) {
      this.linkedPayoutTx = this.transactions.find((t) => t.id === this.payoutTxId);
    }
    if (this.settlementTxId) {
      this.linkedSettlementTx = this.transactions.find((t) => t.id === this.settlementTxId);
    }
  }

  private computeNextAdvanceNumber(list: AdvanceRecord[]): string {
    let maxSeq = 0;
    const suffix = `/${this.year}`;
    for (const item of list || []) {
      const raw = (item.advanceNumber || '').trim();
      const match = /^(\d{1,3})\/(\d{4})$/.exec(raw);
      if (match && Number(match[2]) === this.year) {
        maxSeq = Math.max(maxSeq, Number(match[1]));
      }
    }
    const nextStr = String(maxSeq + 1).padStart(2, '0');
    return `${nextStr}${suffix}`;
  }

  private formatNumberInput(val: number): string {
    return val.toFixed(2).replace('.', ',');
  }

  public get parsedPayoutAmount(): number {
    return parseLocaleNumber(this.payoutAmountInput) || 0;
  }

  public get remainingBalance(): number {
    return Math.round((this.parsedPayoutAmount - this.usedGrossAmount) * 100) / 100;
  }

  public get operationType(): 'RETURN' | 'TOP_UP' | 'ZERO' {
    if (this.remainingBalance > 0.005) return 'RETURN';
    if (this.remainingBalance < -0.005) return 'TOP_UP';
    return 'ZERO';
  }

  public get operationLabelKey(): string {
    switch (this.operationType) {
      case 'RETURN':
        return 'FINANCES.ADVANCES.OP_RETURN';
      case 'TOP_UP':
        return 'FINANCES.ADVANCES.OP_TOP_UP';
      case 'ZERO':
      default:
        return 'FINANCES.ADVANCES.OP_ZERO';
    }
  }

  public async openPayoutTxPicker(): Promise<void> {
    if (!this.canEdit) return;
    const advWord = this.translate.instant('COMMON.ADVANCE');
    const label = [
      this.advanceNumber ? `${advWord} ${this.advanceNumber}` : '',
      this.recipientName.trim()
    ]
      .filter(Boolean)
      .join(' • ');

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.transactions,
        year: this.year,
        alreadyLinkedIds: this.payoutTxId ? [this.payoutTxId] : [],
        documentType: 'COST',
        documentNumber: this.advanceNumber.trim(),
        documentLabel: label || this.translate.instant('FINANCES.ADVANCES.LINK_PAYOUT_TX_TITLE'),
        documentGrossAmount: this.parsedPayoutAmount,
        remainingToPay: this.parsedPayoutAmount,
        documentCurrency: this.currency,
        partyName: this.recipientName.trim(),
        initialDirectionFilter: 'OUTFLOW',
        customTitle: this.translate.instant('FINANCES.ADVANCES.LINK_PAYOUT_TX_TITLE'),
        customAmountLabel: this.translate.instant('FINANCES.ADVANCES.COL_AMOUNT')
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      const tx: BankTransactionRecord = data.transaction;
      this.payoutTxId = tx.id;
      this.linkedPayoutTx = tx;
      if (!this.payoutAmountInput.trim() && tx.amount) {
        this.payoutAmountInput = this.formatNumberInput(Math.abs(tx.amount));
      }
      if (!this.payoutDate && (tx.bookingDate || tx.operationDate)) {
        this.payoutDate = (tx.bookingDate || tx.operationDate).substring(0, 10);
      }
    }
  }

  public clearPayoutTx(): void {
    if (!this.canEdit) return;
    this.payoutTxId = '';
    this.linkedPayoutTx = undefined;
  }

  public async openSettlementTxPicker(): Promise<void> {
    if (!this.canEdit) return;
    const isTopUp = this.operationType === 'TOP_UP';
    const targetAmt = Math.abs(this.remainingBalance);
    const advWord = this.translate.instant('COMMON.ADVANCE');
    const label = [
      this.advanceNumber ? `${advWord} ${this.advanceNumber}` : '',
      this.recipientName.trim()
    ]
      .filter(Boolean)
      .join(' • ');

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.transactions,
        year: this.year,
        alreadyLinkedIds: this.settlementTxId ? [this.settlementTxId] : [],
        documentType: isTopUp ? 'COST' : 'REVENUE',
        documentNumber: this.advanceNumber.trim(),
        documentLabel: label || this.translate.instant('FINANCES.ADVANCES.LINK_SETTLEMENT_TX_TITLE'),
        documentGrossAmount: targetAmt,
        remainingToPay: targetAmt,
        documentCurrency: this.currency,
        partyName: this.recipientName.trim(),
        initialDirectionFilter: isTopUp ? 'OUTFLOW' : 'INFLOW',
        customTitle: this.translate.instant('FINANCES.ADVANCES.LINK_SETTLEMENT_TX_TITLE'),
        customAmountLabel: this.translate.instant(isTopUp ? 'FINANCES.ADVANCES.OP_TOP_UP' : 'FINANCES.ADVANCES.OP_RETURN')
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      const tx: BankTransactionRecord = data.transaction;
      this.settlementTxId = tx.id;
      this.linkedSettlementTx = tx;
      this.isSettled = true;
      if (!this.settledDate && (tx.bookingDate || tx.operationDate)) {
        this.settledDate = (tx.bookingDate || tx.operationDate).substring(0, 10);
      }
    }
  }

  public clearSettlementTx(): void {
    if (!this.canEdit) return;
    this.settlementTxId = '';
    this.linkedSettlementTx = undefined;
  }

  public async jumpToDocument(docId: string): Promise<void> {
    if (!docId) return;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      if (this.openDocumentRequested.observed) {
        this.openDocumentRequested.emit({ docId, year: this.year });
        return;
      }
    } else {
      await this.modalCtrl.dismiss();
    }
    this.navService.jumpToDocument(docId, this.year, { openEditor: true });
  }

  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const advNum = (this.advanceNumber || '').trim();
    if (!advNum || !/^\d{1,3}\/\d{4}$/.test(advNum)) {
      await this.showWarning('FINANCES.ADVANCES.VALIDATION_NUMBER');
      return false;
    }

    const name = (this.recipientName || '').trim();
    if (!name) {
      await this.showWarning('FINANCES.ADVANCES.VALIDATION_RECIPIENT');
      return false;
    }

    if (!this.payoutDate) {
      await this.showWarning('FINANCES.ADVANCES.VALIDATION_DATE');
      return false;
    }

    const payoutVal = parseLocaleNumber(this.payoutAmountInput);
    if (payoutVal === undefined || payoutVal <= 0) {
      await this.showWarning('FINANCES.ADVANCES.VALIDATION_AMOUNT');
      return false;
    }

    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const roundedPayout = Math.round(payoutVal * 100) / 100;
      const balance = Math.round((roundedPayout - this.usedGrossAmount) * 100) / 100;
      const isExactZero = roundedPayout > 0 && this.usedGrossAmount > 0 && Math.abs(balance) <= 0.005;
      const resolvedSettled = Boolean(this.isSettled || isExactZero);

      const payload = new AdvanceRecord({
        ...(this.advance || {}),
        year: this.advance?.year || this.year,
        advanceNumber: advNum,
        payoutDate: this.payoutDate,
        recipientName: name,
        iban: (this.iban || '').trim(),
        explanationAndBudget: (this.explanationAndBudget || '').trim(),
        budgetCode: (this.budgetCode || '').trim(),
        currency: this.currency,
        payoutGrossAmount: roundedPayout,
        usedGrossAmount: this.usedGrossAmount,
        usedNetAmount: this.usedNetAmount,
        remainingBalance: balance,
        operationType: balance > 0.005 ? 'RETURN' : balance < -0.005 ? 'TOP_UP' : 'ZERO',
        isSettled: resolvedSettled,
        settledDate: resolvedSettled ? (this.settledDate || new Date().toISOString().substring(0, 10)) : (this.settledDate || ''),
        payoutTxId: this.payoutTxId || '',
        settlementTxId: this.settlementTxId || '',
        notes: (this.notes || '').trim()
      });

      const saved = await this.financesService.saveAdvance(payload);
      const wasNew = this.isNew;
      this.advance = saved;
      this.isNew = false;
      this.initialSnapshot = this.buildSnapshot();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(wasNew ? 'FINANCES.ADVANCES.SAVE_SUCCESS' : 'FINANCES.ADVANCES.EDIT_SUCCESS'),
        duration: 2400,
        color: 'success'
      });
      await toast.present();
      if (this.embeddedMode) {
        this.savedAdvance.emit(saved);
      } else {
        await this.modalCtrl.dismiss({ savedAdvance: saved }, 'saved');
      }
      return true;
    } catch (err: any) {
      console.error('Failed to save advance', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.saving = false;
      if (loading) await loading.dismiss();
    }
  }

  private async showWarning(key: string): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(key),
      duration: 3000,
      color: 'warning'
    });
    await toast.present();
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss(null, 'cancel');
    }
  }
}
