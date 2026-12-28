import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AdvanceDelegationSummary, AdvanceDocumentSummary, AdvanceRecord } from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { Currency } from '@models/financial-request.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';
import { AdvanceSettlementReviewModalComponent } from '../advance-settlement-review-modal/advance-settlement-review-modal.component';
import { RequestsService } from '../../../../services/requests.service';
import { buildRequestRouteCommands } from '../../../requests/utils/request-route.util';
import { fetchNbpRateBeforeDate, fetchNbpRateBeforeToday } from '../../utils/nbp-currency.util';
import { AppService } from '../../../../app.service';
import { loadAdvancePdfContext } from '../../utils/advance-summary-pdf-loader.util';
import { exportAdvanceSummaryToPdf } from '../../utils/advance-summary-pdf.util';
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
  private requestsService = inject(RequestsService);
  private router = inject(Router);
  private app = inject(AppService);
  public stateService = inject(FinancesStateService);
  private translate = inject(TranslateService);

  @Input() advance?: AdvanceRecord;
  @Input() prefillData?: Partial<AdvanceRecord>;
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
  @Output() openDelegationRequested = new EventEmitter<{ delegationId: string; year?: number }>();

  public isNew: boolean = true;
  public saving: boolean = false;
  public exportingPdf: boolean = false;
  private initialSnapshot: string = '';

  // Payout fields
  public advanceNumber: string = '';
  public payoutDate: string = new Date().toISOString().substring(0, 10);
  public recipientName: string = '';
  public recipientUserId: string = '';
  public recipientEmail: string = '';
  public sourceRequestId: string = '';
  public iban: string = '';
  public swiftBic: string = '';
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
  public settledDelegationSummaries: AdvanceDelegationSummary[] = [];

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
      (changes['prefillData'] && !changes['prefillData'].firstChange) ||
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
      this.recipientUserId = this.advance.recipientUserId || '';
      this.recipientEmail = this.advance.recipientEmail || '';
      this.sourceRequestId = this.advance.sourceRequestId || '';
      this.iban = this.advance.iban || '';
      this.swiftBic = this.advance.swiftBic || '';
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
      this.settledDelegationSummaries = [...(this.advance.settledDelegationSummaries || [])];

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
      const prefill = this.prefillData;
      this.payoutDate = new Date().toISOString().substring(0, 10);
      this.advanceNumber = this.computeNextAdvanceNumber(this.existingAdvances);
      this.recipientName = prefill?.recipientName || '';
      this.recipientUserId = prefill?.recipientUserId || '';
      this.recipientEmail = (prefill?.recipientEmail || '').trim().toLowerCase();
      this.sourceRequestId = prefill?.sourceRequestId || '';
      this.iban = prefill?.iban || '';
      this.swiftBic = prefill?.swiftBic || '';
      this.explanationAndBudget = prefill?.explanationAndBudget || '';
      this.budgetCode = prefill?.budgetCode || '';
      this.currency = prefill?.currency === 'EUR' ? 'EUR' : 'PLN';
      const prefillAmt = Number(prefill?.payoutGrossAmount) || 0;
      this.payoutAmountInput = prefillAmt > 0 ? this.formatNumberInput(prefillAmt) : '';
      this.payoutTxId = '';
      this.linkedPayoutTx = undefined;
      this.usedGrossAmount = 0;
      this.usedNetAmount = 0;
      this.settledDocumentSummaries = [];
      this.settledDelegationSummaries = [];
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
      recipientUserId: (this.recipientUserId || '').trim(),
      recipientEmail: (this.recipientEmail || '').trim().toLowerCase(),
      sourceRequestId: (this.sourceRequestId || '').trim(),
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

  public async jumpToDelegation(delegationId: string): Promise<void> {
    if (!delegationId) return;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      if (this.openDelegationRequested.observed) {
        this.openDelegationRequested.emit({ delegationId, year: this.year });
        return;
      }
    } else {
      await this.modalCtrl.dismiss();
    }
    this.navService.jumpToDelegation(delegationId, this.year, { openEditor: true });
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
        recipientUserId: (this.recipientUserId || '').trim() || undefined,
        recipientEmail: (this.recipientEmail || '').trim().toLowerCase() || undefined,
        sourceRequestId: (this.sourceRequestId || '').trim() || undefined,
        iban: (this.iban || '').trim(),
        swiftBic: (this.swiftBic || '').trim() || undefined,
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

  public get settlementRequestStatus(): string {
    return this.advance?.settlementRequest?.status || 'NONE';
  }

  public get hasSettlementSubmission(): boolean {
    const st = this.settlementRequestStatus;
    return ['SUBMITTED', 'CHANGES_REQUESTED', 'ACCEPTED'].includes(st) && Boolean(this.advance?.settlementRequest?.submission);
  }

  public get settlementSubmissionSummary(): string {
    const sub = this.advance?.settlementRequest?.submission;
    if (!sub) return '';
    const items = sub.items || [];
    const files = items.reduce((s, it) => s + (it.attachments?.length || 0), 0) + (sub.returnConfirmationAttachments?.length || 0);
    return this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.COMPACT_SUMMARY', { items: items.length, files });
  }

  public async openLinkSourceRequestPicker(): Promise<void> {
    if (!this.canEdit) return;
    try {
      const all = await this.requestsService.loadAllRequests();
      const linkedRequestIds = new Set(
        (this.existingAdvances || [])
          .filter((a) => !this.advance?.id || a.id !== this.advance.id)
          .map((a) => String(a.sourceRequestId || '').trim())
          .filter(Boolean)
      );
      const candidates = (all || [])
        .filter(
          (r) =>
            r.requestType === 'ADVANCE_PAYMENT' &&
            ['APPROVED', 'PAID'].includes(r.status) &&
            !linkedRequestIds.has(String(r.requestId || '').trim())
        )
        .slice(0, 40);
      if (candidates.length === 0) {
        await this.showWarning('FINANCES.ADVANCES.SETTLEMENT_REQUEST.NO_SOURCE_REQUESTS');
        return;
      }
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.PICK_SOURCE_REQUEST'),
        inputs: candidates.map((r) => ({
          type: 'radio' as const,
          label: `${r.displayId} · ${r.userDisplayName || r.userEmail} · ${Number(r.totalGrossAmount || 0).toFixed(2)} ${r.currency || 'PLN'}`,
          value: r.requestId,
          checked: r.requestId === this.sourceRequestId
        })),
        buttons: [
          { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
          {
            text: this.translate.instant('COMMON.SELECT'),
            handler: (selectedId: string) => {
              const req = candidates.find((r) => r.requestId === selectedId);
              if (!req) return;
              this.sourceRequestId = req.requestId;
              this.recipientUserId = req.userId || '';
              const isEurReq = req.currency === 'EUR';
              const resolvedEmail = (req.userNotificationEmail || req.userEmail || '').trim().toLowerCase();
              if (!this.recipientEmail.trim() && resolvedEmail) this.recipientEmail = resolvedEmail;
              const resolvedHolder = isEurReq
                ? (req.accountHolderNameEUR || req.accountHolderName || req.userDisplayName)
                : (req.accountHolderName || req.userDisplayName);
              const resolvedIban = isEurReq ? (req.ibanEUR || req.iban) : req.iban;
              const resolvedSwift = isEurReq ? (req.swiftBicEUR || req.swiftBic) : req.swiftBic;
              if (!this.recipientName.trim() && resolvedHolder) this.recipientName = resolvedHolder;
              if (!this.iban.trim() && resolvedIban) this.iban = resolvedIban;
              if (!this.swiftBic.trim() && resolvedSwift) this.swiftBic = resolvedSwift;
              if (!this.explanationAndBudget.trim() && req.explanationAndBudget) this.explanationAndBudget = req.explanationAndBudget;
              if (!this.payoutAmountInput.trim() && req.totalGrossAmount) {
                this.payoutAmountInput = this.formatNumberInput(req.totalGrossAmount);
                this.currency = isEurReq ? 'EUR' : 'PLN';
              }
            }
          }
        ]
      });
      await alert.present();
    } catch (err) {
      console.warn('Failed to load advance requests for linking', err);
      await this.showWarning('COMMON.LOAD_ERROR');
    }
  }

  private settlementUpdatedInModal = false;

  public clearSourceRequest(): void {
    this.sourceRequestId = '';
    this.recipientUserId = '';
  }

  public async openSourceRequest(): Promise<void> {
    const reqId = (this.sourceRequestId || '').trim();
    if (!reqId) return;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    const mode = this.requestsService.canManageRequests() ? 'review' : 'view';
    this.router.navigate(buildRequestRouteCommands(mode, reqId));
  }

  public async openSettlementRequestModal(mode: 'REQUEST' | 'REVIEW'): Promise<void> {
    if (!this.advance?.id) return;
    const modal = await this.modalCtrl.create({
      component: AdvanceSettlementReviewModalComponent,
      componentProps: {
        advance: this.advance,
        mode,
        canEdit: this.canEdit
      }
    });
    await modal.present();
    const { data, role } = await modal.onDidDismiss();
    if (role === 'saved' && data?.updatedAdvance) {
      const hadUnsavedEdits = this.hasUnsavedChanges();
      this.advance = data.updatedAdvance;
      this.recipientEmail = this.advance?.recipientEmail || this.recipientEmail;
      this.settlementUpdatedInModal = true;
      if (!hadUnsavedEdits) {
        this.initialSnapshot = this.buildSnapshot();
      }
      if (this.embeddedMode) {
        this.savedAdvance.emit(data.updatedAdvance);
      }
    }
  }

  public async exportSummaryPdf(): Promise<void> {
    if (!this.stateService.canExportSubtab('ADVANCES')) return;
    if (this.isNew || !this.advance || this.exportingPdf) return;
    const isEn = this.app.currentLanguage === 'en';
    if (!(await this.app.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    this.exportingPdf = true;
    try {
      const ctx = await loadAdvancePdfContext(this.financesService, this.advance, this.transactions);
      const ok = exportAdvanceSummaryToPdf({
        advance: this.advance,
        documents: ctx.documents,
        delegations: ctx.delegations,
        transactions: ctx.transactions,
        documentEurRates: ctx.documentEurRates,
        isEn,
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo(),
        appOrgName: this.app.configurations?.exportOrganisationName,
        exportOrgNip: this.app.configurations?.exportOrganisationNip,
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode()
      });
      if (!ok) {
        await this.showWarning('FINANCES.ADVANCES.EXPORT_SINGLE_PDF_ERROR');
      }
    } catch (err) {
      console.error('Failed to export advance summary PDF', err);
      await this.showWarning('COMMON.LOAD_ERROR');
    } finally {
      this.exportingPdf = false;
    }
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else if (this.settlementUpdatedInModal && this.advance) {
      this.modalCtrl.dismiss(this.advance, 'saved');
    } else {
      this.modalCtrl.dismiss(null, 'cancel');
    }
  }
}
