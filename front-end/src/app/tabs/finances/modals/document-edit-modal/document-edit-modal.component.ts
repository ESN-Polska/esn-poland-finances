import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DocumentRecord, AccountingDocumentType, DocumentPaymentOrigin, DocumentCodeAllocation, DocumentLinkedTransaction, NBP_TABLE_A_OTHER_CURRENCIES } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';
import { fetchNbpRateBeforeDate } from '../../utils/nbp-currency.util';

@Component({
  selector: 'app-document-edit-modal',
  templateUrl: './document-edit-modal.component.html',
  styleUrls: ['./document-edit-modal.component.scss']
})
export class DocumentEditModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  public app = inject(AppService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);

  @Input() document?: DocumentRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;

  public isNew: boolean = true;
  public loading: boolean = false;
  public isUploading: boolean = false;

  // Form Model
  public docType: AccountingDocumentType = 'COST';
  public invoiceNumber: string = '';
  public ksefNumber: string = '';
  public issuedBy: string = '';
  public issuedByTaxId: string = '';
  public issuedTo: string = '';
  public issuedToTaxId: string = '';
  public issuedOn: string = new Date().toISOString().substring(0, 10);
  public saleDate: string = '';
  public paymentDeadline: string = '';
  public currency: 'PLN' | 'EUR' = 'PLN';
  public selectedCurrency: string = 'PLN';
  public originalCurrency: string = '';
  public readonly otherCurrencies = NBP_TABLE_A_OTHER_CURRENCIES;

  public displayGrossAmount: number = 0;
  public displayVatAmount: number = 0;
  public displayNetAmount: number = 0;
  public grossAmount: number = 0;
  public netAmount: number = 0;
  public vatAmount: number = 0;
  public isVatDeductible: boolean = true;
  public exchangeRate?: number;
  public exchangeDate?: string;
  public manualExchangeRate: boolean = false;
  public isLoadingExchangeRate: boolean = false;
  private fxRequestSeq = 0;
  private lastSyncedSingleAllocAmount: number = 0;

  public paymentOrigin: DocumentPaymentOrigin = 'TRANSACTIONS';
  public linkedAdvanceId?: string;
  public linkedAdvanceAmount?: number;
  public linkedDelegationId?: string;
  public delegationSearchQuery: string = '';

  public linkedTransactions: DocumentLinkedTransaction[] = [];
  public codeAllocations: Partial<DocumentCodeAllocation>[] = [];

  public notes: string = '';
  public attachments: any[] = [];

  // Available data for linking
  public availableAdvances: AdvanceRecord[] = [];
  public availableDelegations: DelegationRecord[] = [];
  public availableTransactions: BankTransactionRecord[] = [];
  private autoSuggestedBudgetCode?: string;
  private prerequisitesPromise?: Promise<void>;

  ngOnInit(): void {
    if (this.document) {
      this.isNew = false;
      this.docType = this.document.documentType || 'COST';
      this.invoiceNumber = this.document.invoiceNumber || '';
      this.ksefNumber = this.document.ksefNumber || '';
      this.issuedBy = this.document.issuedBy || '';
      this.issuedByTaxId = this.document.issuedByTaxId || '';
      this.issuedTo = this.document.issuedTo || '';
      this.issuedToTaxId = this.document.issuedToTaxId || '';
      this.issuedOn = (this.document.issuedOn || '').substring(0, 10) || new Date().toISOString().substring(0, 10);
      this.saleDate = (this.document.saleDate || '').substring(0, 10);
      this.paymentDeadline = (this.document.paymentDeadline || '').substring(0, 10);
      this.currency = this.document.currency || 'PLN';
      this.originalCurrency = this.document.originalCurrency || '';
      this.selectedCurrency = this.originalCurrency || this.currency;

      this.grossAmount = this.document.grossAmount || 0;
      this.netAmount = this.document.netAmount || 0;
      this.vatAmount = this.document.vatAmount || 0;
      this.isVatDeductible = this.docType === 'REVENUE' ? true : (this.document.isVatDeductible !== false);
      const hasRateContext = this.currency === 'EUR' || Boolean(this.originalCurrency);
      this.exchangeRate = hasRateContext ? this.document.exchangeRate : undefined;
      this.exchangeDate = hasRateContext ? this.document.exchangeDate : undefined;

      if (this.originalCurrency) {
        const rate = Number(this.exchangeRate) || 0;
        this.displayGrossAmount =
          this.document.originalGrossAmount !== undefined
            ? this.document.originalGrossAmount
            : rate > 0
            ? Math.round((this.grossAmount / rate) * 100) / 100
            : this.grossAmount;
        this.displayVatAmount =
          this.document.originalVatAmount !== undefined
            ? this.document.originalVatAmount
            : rate > 0
            ? Math.round((this.vatAmount / rate) * 100) / 100
            : this.vatAmount;
        this.displayNetAmount = Math.round((this.displayGrossAmount - this.displayVatAmount) * 100) / 100;
      } else {
        this.displayGrossAmount = this.grossAmount;
        this.displayVatAmount = this.vatAmount;
        this.displayNetAmount = this.netAmount;
      }

      if (this.docType === 'REVENUE') {
        this.paymentOrigin = 'TRANSACTIONS';
        this.linkedAdvanceId = undefined;
        this.linkedAdvanceAmount = undefined;
        this.linkedDelegationId = undefined;
      } else {
        this.paymentOrigin = this.document.paymentOrigin || 'TRANSACTIONS';
        this.linkedAdvanceId = this.document.linkedAdvanceId || this.document.advanceId;
        this.linkedAdvanceAmount = this.document.linkedAdvanceAmount;
        this.linkedDelegationId = this.document.linkedDelegationId || this.document.delegationId;
      }

      this.linkedTransactions = (this.document.linkedTransactions || []).map((t) => ({ ...t }));
      const rawAllocs = this.document.codeAllocations || [];
      const sumNet = rawAllocs.reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
      const sumGross = rawAllocs.reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
      const looksLikeLegacyGrossCopy =
        this.grossAmount > 0 &&
        Math.abs(this.grossAmount - this.netAmount) > 0.05 &&
        Math.abs(sumNet - sumGross) <= 0.05 &&
        sumNet > 0;
      this.codeAllocations = rawAllocs.map((a) => {
        const allocGross = Number(a.allocatedGrossAmount ?? a.amount) || 0;
        let allocNet = Number(a.allocatedNetAmount);
        if (looksLikeLegacyGrossCopy || isNaN(allocNet) || (allocNet === 0 && this.netAmount > 0 && allocGross > 0)) {
          allocNet = this.grossAmount > 0 ? Math.round((allocGross / this.grossAmount) * this.netAmount * 100) / 100 : allocGross;
        }
        return {
          ...a,
          allocatedGrossAmount: allocGross,
          allocatedNetAmount: allocNet
        };
      });
      this.notes = this.document.notes || '';
      this.attachments = (this.document.attachments || []).map((att) => ({ ...att }));
    } else {
      this.isNew = true;
      this.isVatDeductible = true;
      this.codeAllocations = [
        { code: '', allocatedGrossAmount: 0, allocatedNetAmount: 0 }
      ];
      this.applyDefaultEntityForDocType(this.docType);
    }

    this.prerequisitesPromise = this.loadPrerequisites();
    if (this.selectedCurrency !== 'PLN' && (!this.exchangeRate || !this.exchangeDate)) {
      this.refreshExchangeRate();
    }
  }

  public onCurrencyChange(newCurrency: string): void {
    const clean = (newCurrency || 'PLN').toUpperCase();
    this.selectedCurrency = clean;
    this.manualExchangeRate = false;
    if (clean === 'PLN') {
      this.fxRequestSeq++;
      this.currency = 'PLN';
      this.originalCurrency = '';
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
      this.isLoadingExchangeRate = false;
      this.syncAmountsFromDisplay();
    } else if (clean === 'EUR') {
      this.currency = 'EUR';
      this.originalCurrency = '';
      this.syncAmountsFromDisplay();
      this.refreshExchangeRate(true);
    } else {
      this.currency = 'PLN';
      this.originalCurrency = clean;
      this.syncAmountsFromDisplay();
      this.refreshExchangeRate(true);
    }
  }

  public onFxDateChange(): void {
    if (this.selectedCurrency !== 'PLN' && !this.manualExchangeRate) {
      this.refreshExchangeRate(false);
    }
  }

  public onExchangeRateChange(rawVal: any): void {
    const parsed = Number(rawVal);
    this.exchangeRate = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    this.manualExchangeRate = true;
    this.syncAmountsFromDisplay();
  }

  public async refreshExchangeRate(forceResetManual: boolean = false): Promise<void> {
    if (this.selectedCurrency === 'PLN') return;
    if (!forceResetManual && this.manualExchangeRate) return;
    const baseDate = (this.saleDate || this.issuedOn || '').substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) return;

    const seq = ++this.fxRequestSeq;
    const targetCurr = this.selectedCurrency;
    this.isLoadingExchangeRate = true;
    try {
      const nbp = await fetchNbpRateBeforeDate(targetCurr, baseDate);
      if (seq !== this.fxRequestSeq || this.selectedCurrency !== targetCurr) return;
      if (nbp) {
        this.exchangeRate = nbp.rate;
        this.exchangeDate = nbp.date;
        this.manualExchangeRate = false;
        this.syncAmountsFromDisplay();
      }
    } catch {
      // Backend resolves rate on save as fallback
    } finally {
      if (seq === this.fxRequestSeq) {
        this.isLoadingExchangeRate = false;
      }
    }
  }

  public onDocTypeChange(newType: AccountingDocumentType): void {
    if (newType === 'REVENUE') {
      this.paymentOrigin = 'TRANSACTIONS';
      this.linkedAdvanceId = undefined;
      this.linkedAdvanceAmount = undefined;
      this.linkedDelegationId = undefined;
      this.isVatDeductible = true;
      if (this.codeAllocations.length === 0) {
        this.codeAllocations = [
          {
            code: '',
            allocatedGrossAmount: this.grossAmount,
            allocatedNetAmount: this.netAmount
          }
        ];
        this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      }
    }
    if (this.isNew) {
      this.applyDefaultEntityForDocType(newType);
    }
    this.syncSingleAllocationAmount();
  }

  private applyDefaultEntityForDocType(docType: AccountingDocumentType): void {
    const defaultName = (this.app.configurations?.financesConfig?.defaultDocumentEntityName || '').trim();
    const defaultNip = (this.app.configurations?.financesConfig?.defaultDocumentEntityNip || '').trim();
    if (!defaultName && !defaultNip) return;

    if (docType === 'COST') {
      if (defaultName && this.issuedBy.trim() === defaultName) {
        this.issuedBy = '';
      }
      if (defaultNip && this.issuedByTaxId.trim() === defaultNip) {
        this.issuedByTaxId = '';
      }
      if (defaultName && !this.issuedTo.trim()) {
        this.issuedTo = defaultName;
      }
      if (defaultNip && !this.issuedToTaxId.trim()) {
        this.issuedToTaxId = defaultNip;
      }
    } else {
      if (defaultName && this.issuedTo.trim() === defaultName) {
        this.issuedTo = '';
      }
      if (defaultNip && this.issuedToTaxId.trim() === defaultNip) {
        this.issuedToTaxId = '';
      }
      if (defaultName && !this.issuedBy.trim()) {
        this.issuedBy = defaultName;
      }
      if (defaultNip && !this.issuedByTaxId.trim()) {
        this.issuedByTaxId = defaultNip;
      }
    }
  }

  private async loadPrerequisites(): Promise<void> {
    this.loading = true;
    try {
      const [advances, delegations, transactions] = await Promise.all([
        this.financesService.getAdvances(this.year).catch(() => []),
        this.financesService.getDelegations(this.year).catch(() => []),
        this.financesService.getTransactions(this.year).catch(() => [])
      ]);
      // Only unsettled advances, plus currently selected advance if editing
      this.availableAdvances = advances
        .filter((a) => !a.isSettled || a.id === this.linkedAdvanceId)
        .sort((a, b) => {
          if (Boolean(a.isSettled) !== Boolean(b.isSettled)) {
            return a.isSettled ? 1 : -1;
          }
          const aPos = (Number(a.remainingBalance) || 0) > 0.005 ? 1 : 0;
          const bPos = (Number(b.remainingBalance) || 0) > 0.005 ? 1 : 0;
          if (aPos !== bPos) return bPos - aPos;
          const dateCmp = (b.payoutDate || '').localeCompare(a.payoutDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (b.advanceNumber || '').localeCompare(a.advanceNumber || '', 'pl', { numeric: true });
        });
      this.availableDelegations = [...delegations].sort((a, b) => {
        const dateCmp = (b.receivedDate || b.startDate || '').localeCompare(a.receivedDate || a.startDate || '');
        if (dateCmp !== 0) return dateCmp;
        return (b.sequenceNumber || '').localeCompare(a.sequenceNumber || '', 'pl', { numeric: true });
      });
      this.availableTransactions = transactions;

      if (
        this.canEdit &&
        this.docType !== 'REVENUE' &&
        this.paymentOrigin === 'ADVANCE' &&
        this.linkedAdvanceId &&
        !this.codeAllocations.some((a) => Boolean((a.code || '').trim()))
      ) {
        const preselected = this.availableAdvances.find((a) => a.id === this.linkedAdvanceId) || null;
        this.applySuggestedCodeFromAdvance(preselected);
      }
    } finally {
      this.loading = false;
    }
  }

  public get isGrossCalculationMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  public get effectiveUseGrossForBudget(): boolean {
    return this.isGrossCalculationMode || (this.docType !== 'REVENUE' && !this.isVatDeductible);
  }

  public get targetAllocationTotal(): number {
    return this.effectiveUseGrossForBudget ? (Number(this.grossAmount) || 0) : (Number(this.netAmount) || 0);
  }

  // Calculate Net automatically from Gross and VAT, and convert foreign currencies to PLN
  private syncAmountsFromDisplay(): void {
    const rawGross = Number(this.displayGrossAmount) || 0;
    const rawVat = Number(this.displayVatAmount) || 0;
    this.displayNetAmount = Math.round((rawGross - rawVat) * 100) / 100;

    if (this.originalCurrency) {
      const rate = Number(this.exchangeRate) || 0;
      if (rate > 0) {
        this.grossAmount = Math.round(rawGross * rate * 100) / 100;
        this.vatAmount = Math.round(rawVat * rate * 100) / 100;
        this.netAmount = Math.round((this.grossAmount - this.vatAmount) * 100) / 100;
      } else {
        this.grossAmount = rawGross;
        this.vatAmount = rawVat;
        this.netAmount = this.displayNetAmount;
      }
    } else {
      this.grossAmount = rawGross;
      this.vatAmount = rawVat;
      this.netAmount = this.displayNetAmount;
    }
    this.syncSingleAllocationAmount();
  }

  public onVatAmountChange(): void {
    this.syncAmountsFromDisplay();
  }

  public onGrossAmountChange(): void {
    this.syncAmountsFromDisplay();
  }

  public onVatDeductibleChange(): void {
    if (this.codeAllocations.length === 1) {
      this.codeAllocations[0].allocatedGrossAmount = this.grossAmount;
      this.codeAllocations[0].allocatedNetAmount = this.netAmount;
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      return;
    }

    for (const alloc of this.codeAllocations) {
      if (this.effectiveUseGrossForBudget) {
        const net = Number(alloc.allocatedNetAmount) || 0;
        if (!(Number(alloc.allocatedGrossAmount) > 0) && net > 0) {
          alloc.allocatedGrossAmount = this.netAmount > 0
            ? Math.round((net / this.netAmount) * this.grossAmount * 100) / 100
            : net;
        }
      } else {
        const gross = Number(alloc.allocatedGrossAmount) || 0;
        if (!(Number(alloc.allocatedNetAmount) > 0) && gross > 0) {
          alloc.allocatedNetAmount = this.grossAmount > 0
            ? Math.round((gross / this.grossAmount) * this.netAmount * 100) / 100
            : gross;
        }
      }
    }
  }

  private syncSingleAllocationAmount(): void {
    if (this.codeAllocations.length === 1) {
      const targetVal = this.targetAllocationTotal;
      const currentActive = this.effectiveUseGrossForBudget
        ? this.codeAllocations[0].allocatedGrossAmount
        : this.codeAllocations[0].allocatedNetAmount;
      if (!currentActive || currentActive === 0 || currentActive === this.lastSyncedSingleAllocAmount) {
        this.codeAllocations[0].allocatedGrossAmount = this.grossAmount;
        this.codeAllocations[0].allocatedNetAmount = this.netAmount;
        this.lastSyncedSingleAllocAmount = targetVal;
      }
    }
  }

  public get selectedAdvanceRecord(): AdvanceRecord | undefined {
    if (!this.linkedAdvanceId) return undefined;
    return this.availableAdvances.find((a) => a.id === this.linkedAdvanceId);
  }

  public get canApplyAdvanceSuggestedCode(): boolean {
    const suggested = (this.selectedAdvanceRecord?.budgetCode || '').trim();
    if (!suggested || !this.canEdit || this.docType === 'REVENUE' || this.paymentOrigin !== 'ADVANCE') {
      return false;
    }
    return !(
      this.codeAllocations.length === 1 &&
      (this.codeAllocations[0].code || '').trim().toLowerCase() === suggested.toLowerCase()
    );
  }

  public get isDelegationAllocNotApplicable(): boolean {
    return this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION' && this.codeAllocations.length === 0;
  }

  public onPaymentOriginChange(nextOrigin: DocumentPaymentOrigin): void {
    this.paymentOrigin = nextOrigin;
    if (nextOrigin === 'DELEGATION') {
      this.codeAllocations = [];
      this.autoSuggestedBudgetCode = undefined;
      this.lastSyncedSingleAllocAmount = undefined;
      return;
    }
    if (this.codeAllocations.length === 0) {
      this.codeAllocations = [
        {
          code: '',
          allocatedGrossAmount: this.grossAmount,
          allocatedNetAmount: this.netAmount
        }
      ];
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
    }
    if (nextOrigin === 'ADVANCE' && this.linkedAdvanceId) {
      this.applySuggestedCodeFromAdvance(this.selectedAdvanceRecord || null);
    }
  }

  public get selectedDelegationRecord(): DelegationRecord | undefined {
    if (!this.linkedDelegationId) return undefined;
    return this.availableDelegations.find((d) => d.id === this.linkedDelegationId);
  }

  public get filteredDelegationsForPicker(): DelegationRecord[] {
    const q = normalizeSearchText(this.delegationSearchQuery);
    const list = !q
      ? this.availableDelegations
      : this.availableDelegations.filter((d) =>
          matchesSearch(
            [
              d.sequenceNumber,
              d.recipientName,
              d.recipientRole,
              d.purpose,
              d.destination,
              d.expensesBudgetCode,
              (d.totalSettledAmount || d.requestedTotalAmount || 0).toFixed(2)
            ].join(' '),
            q
          )
        );
    return list.slice(0, 40);
  }

  public selectDelegation(del: DelegationRecord): void {
    if (!this.canEdit) return;
    this.linkedDelegationId = del.id;
  }

  public clearSelectedDelegation(): void {
    if (!this.canEdit) return;
    this.linkedDelegationId = undefined;
  }

  public async jumpToSelectedDelegation(): Promise<void> {
    if (!this.linkedDelegationId) return;
    const delYear = this.selectedDelegationRecord?.year || this.year;
    const targetId = this.linkedDelegationId;
    await this.modalCtrl.dismiss(null, 'cancel');
    this.navService.jumpToDelegation(targetId, delYear);
  }

  public onAdvanceSelected(adv: AdvanceRecord | null): void {
    this.linkedAdvanceId = adv ? adv.id : undefined;
    this.applySuggestedCodeFromAdvance(adv);
  }

  public applyAdvanceSuggestedCodeNow(): void {
    const suggested = (this.selectedAdvanceRecord?.budgetCode || '').trim();
    if (!suggested || !this.canEdit || this.docType === 'REVENUE') return;
    if (this.codeAllocations.length === 0) {
      this.codeAllocations = [
        {
          code: suggested,
          allocatedGrossAmount: this.grossAmount,
          allocatedNetAmount: this.netAmount
        }
      ];
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
    } else if (this.codeAllocations.length === 1) {
      this.codeAllocations[0].code = suggested;
      this.syncSingleAllocationAmount();
    } else {
      const emptyRow = this.codeAllocations.find((a) => !(a.code || '').trim());
      if (emptyRow) {
        emptyRow.code = suggested;
      } else {
        this.codeAllocations[0].code = suggested;
      }
    }
    this.autoSuggestedBudgetCode = suggested;
  }

  private applySuggestedCodeFromAdvance(adv: AdvanceRecord | null): void {
    if (!this.canEdit || this.docType === 'REVENUE' || this.paymentOrigin !== 'ADVANCE') return;
    const suggested = (adv?.budgetCode || '').trim();

    if (!suggested) {
      if (
        this.autoSuggestedBudgetCode &&
        this.codeAllocations.length === 1 &&
        (this.codeAllocations[0].code || '').trim() === this.autoSuggestedBudgetCode
      ) {
        this.codeAllocations[0].code = '';
        this.autoSuggestedBudgetCode = undefined;
      }
      return;
    }

    if (this.codeAllocations.length === 0) {
      this.codeAllocations = [
        {
          code: suggested,
          allocatedGrossAmount: this.grossAmount,
          allocatedNetAmount: this.netAmount
        }
      ];
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      this.autoSuggestedBudgetCode = suggested;
      return;
    }

    const currentSingle = this.codeAllocations.length === 1 ? (this.codeAllocations[0].code || '').trim() : '';
    if (
      this.codeAllocations.length === 1 &&
      (!currentSingle || currentSingle === this.autoSuggestedBudgetCode)
    ) {
      this.codeAllocations[0].code = suggested;
      this.syncSingleAllocationAmount();
      this.autoSuggestedBudgetCode = suggested;
    }
  }

  // Allocations helpers
  public addAllocationRow(): void {
    const remaining = Math.max(0, Math.round((this.targetAllocationTotal - this.totalAllocatedAmount) * 100) / 100);
    this.codeAllocations.push({
      code: '',
      allocatedGrossAmount: this.effectiveUseGrossForBudget ? remaining : 0,
      allocatedNetAmount: this.effectiveUseGrossForBudget ? 0 : remaining
    });
  }

  public removeAllocationRow(index: number): void {
    this.codeAllocations.splice(index, 1);
  }

  public get totalAllocatedAmount(): number {
    return this.codeAllocations.reduce((sum, a) => {
      const val = this.effectiveUseGrossForBudget ? a.allocatedGrossAmount : a.allocatedNetAmount;
      return sum + (Number(val) || 0);
    }, 0);
  }

  public get allocationDelta(): number {
    return Math.round((this.targetAllocationTotal - this.totalAllocatedAmount) * 100) / 100;
  }

  // Linked transactions helpers
  public async openTransactionPickerModal(): Promise<void> {
    if (!this.canEdit) return;
    if (this.prerequisitesPromise) {
      await this.prerequisitesPromise;
    }

    const remainingToPay = Math.max(0, Math.round((this.grossAmount - this.totalPaidAmount) * 100) / 100);
    const partyLabel = this.docType === 'REVENUE' ? (this.issuedTo || this.issuedBy) : this.issuedBy;
    const documentLabel = [this.invoiceNumber.trim(), partyLabel.trim()].filter(Boolean).join(' • ');

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.availableTransactions,
        year: this.year,
        alreadyLinkedIds: this.linkedTransactions.map((lt) => lt.txId),
        documentType: this.docType,
        documentNumber: this.invoiceNumber.trim(),
        documentLabel,
        documentGrossAmount: this.grossAmount,
        remainingToPay,
        documentCurrency: this.currency,
        partyName: partyLabel.trim()
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      this.addLinkedTransactionRecord(data.transaction);
    }
  }

  public addLinkedTransactionRecord(tx: BankTransactionRecord): void {
    if (!tx || this.linkedTransactions.some((lt) => lt.txId === tx.id)) return;

    const remainingToPay = Math.max(0, Math.round((this.grossAmount - this.totalPaidAmount) * 100) / 100);
    const defaultAllocation = Math.min(Math.abs(tx.amount), remainingToPay || Math.abs(tx.amount));

    this.linkedTransactions.push({
      txId: tx.id,
      date: tx.bookingDate || tx.operationDate,
      counterparty: tx.partyName || (tx as any).counterparty,
      transferTitle: tx.transferTitle,
      amount: Math.round(defaultAllocation * 100) / 100
    });
  }

  public removeLinkedTransaction(index: number): void {
    this.linkedTransactions.splice(index, 1);
  }

  public async jumpToTransaction(lt: DocumentLinkedTransaction, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!lt?.txId) return;
    const parsedYear = lt.date && /^\d{4}/.test(lt.date) ? Number(lt.date.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.year;
    await this.modalCtrl.dismiss(null, 'cancel');
    this.navService.jumpToTransaction(lt.txId, targetYear);
  }

  public get totalPaidAmount(): number {
    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'ADVANCE') {
      return this.linkedAdvanceAmount ?? this.grossAmount;
    }
    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION') {
      return this.grossAmount;
    }
    return this.linkedTransactions.reduce((sum, lt) => sum + (Number(lt.amount) || 0), 0);
  }

  public get calculatedStatus(): 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY' {
    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'ADVANCE' && this.linkedAdvanceId) {
      return 'PAID';
    }
    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION' && this.linkedDelegationId) {
      return 'PAID';
    }
    const paid = this.totalPaidAmount;
    const gross = Number(this.grossAmount) || 0;
    if (gross > 0 && paid > gross + 0.01) {
      return 'DISCREPANCY';
    }
    if (gross > 0 && Math.abs(paid - gross) <= 0.01) {
      return 'PAID';
    }
    if (paid > 0.005) {
      return 'PARTIALLY_PAID';
    }
    return 'UNPAID';
  }

  // Attachments upload
  public async onFileSelected(event: any): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;

    this.isUploading = true;
    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.attachments.push({
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/pdf',
        url: uploadRes.url,
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      });
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isUploading = false;
      event.target.value = '';
    }
  }

  public removeAttachment(index: number): void {
    this.attachments.splice(index, 1);
  }

  // Submit
  public async save(): Promise<void> {
    if (!this.invoiceNumber.trim() && !this.ksefNumber.trim()) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_DOC_NUM'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (this.grossAmount <= 0) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_AMOUNT'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'ADVANCE' && !this.linkedAdvanceId) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_ADVANCE_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION' && !this.linkedDelegationId) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_DELEGATION_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const docData: any = this.document ? { ...this.document } : {};
    docData.year = this.year;
    docData.documentType = this.docType;
    docData.invoiceNumber = this.invoiceNumber.trim();
    docData.ksefNumber = this.ksefNumber.trim();
    docData.issuedBy = this.issuedBy.trim();
    docData.issuedByTaxId = this.issuedByTaxId.trim();
    docData.issuedTo = this.issuedTo.trim();
    docData.issuedToTaxId = this.issuedToTaxId.trim();
    docData.issuedOn = this.issuedOn;
    docData.saleDate = this.saleDate || this.issuedOn;
    docData.paymentDeadline = this.paymentDeadline || undefined;
    docData.currency = this.currency;
    docData.originalCurrency = this.originalCurrency || '';
    if (this.originalCurrency) {
      docData.originalGrossAmount = Number(this.displayGrossAmount) || 0;
      docData.originalVatAmount = Number(this.displayVatAmount) || 0;
      docData.originalNetAmount = Number(this.displayNetAmount) || 0;
    } else {
      docData.originalGrossAmount = undefined;
      docData.originalVatAmount = undefined;
      docData.originalNetAmount = undefined;
    }
    docData.exchangeRate = this.selectedCurrency !== 'PLN' ? this.exchangeRate : undefined;
    docData.exchangeDate = this.selectedCurrency !== 'PLN' ? this.exchangeDate : undefined;
    docData.manualExchangeRate = this.manualExchangeRate;

    docData.grossAmount = Number(this.grossAmount) || 0;
    docData.netAmount = Number(this.netAmount) || 0;
    docData.vatAmount = Number(this.vatAmount) || 0;
    docData.isVatDeductible = this.docType === 'REVENUE' ? true : this.isVatDeductible;

    const effectiveOrigin: DocumentPaymentOrigin = this.docType === 'REVENUE' ? 'TRANSACTIONS' : this.paymentOrigin;
    docData.paymentOrigin = effectiveOrigin;
    if (effectiveOrigin === 'ADVANCE') {
      docData.advanceId = this.linkedAdvanceId;
      docData.linkedAdvanceId = this.linkedAdvanceId;
      docData.linkedAdvanceAmount = docData.grossAmount;
      docData.delegationId = undefined;
      docData.linkedDelegationId = undefined;
      docData.linkedTransactions = [];
      docData.paidAmount = docData.grossAmount;
      docData.isPaid = true;
      docData.status = 'SETTLED';
    } else if (effectiveOrigin === 'DELEGATION') {
      docData.delegationId = this.linkedDelegationId;
      docData.linkedDelegationId = this.linkedDelegationId;
      docData.advanceId = undefined;
      docData.linkedAdvanceId = undefined;
      docData.linkedAdvanceAmount = undefined;
      docData.linkedTransactions = [];
      docData.paidAmount = docData.grossAmount;
      docData.isPaid = docData.grossAmount > 0;
      docData.status = docData.isPaid ? 'PAID' : 'UNPAID';
    } else {
      docData.advanceId = undefined;
      docData.linkedAdvanceId = undefined;
      docData.linkedAdvanceAmount = undefined;
      docData.delegationId = undefined;
      docData.linkedDelegationId = undefined;
      docData.linkedTransactions = this.linkedTransactions.map((lt) => ({
        txId: lt.txId,
        date: lt.date,
        counterparty: lt.counterparty,
        transferTitle: lt.transferTitle,
        amount: Number(lt.amount) || 0
      }));
      docData.paidAmount = this.totalPaidAmount;
      const isOverpaid = docData.grossAmount > 0 && docData.paidAmount > docData.grossAmount + 0.01;
      docData.isPaid = docData.grossAmount > 0 && Math.abs(docData.paidAmount - docData.grossAmount) <= 0.01;
      docData.status = docData.isPaid
        ? 'SETTLED'
        : isOverpaid
        ? 'DISCREPANCY'
        : docData.paidAmount > 0
        ? 'PARTIALLY_PAID'
        : 'UNPAID';
    }

    docData.codeAllocations = this.codeAllocations
      .filter((a) => !!a.code)
      .map((a) => {
        let gross: number;
        let net: number;
        if (this.effectiveUseGrossForBudget) {
          gross = Math.round((Number(a.allocatedGrossAmount) || 0) * 100) / 100;
          net = docData.grossAmount > 0 ? Math.round((gross / docData.grossAmount) * docData.netAmount * 100) / 100 : gross;
        } else {
          net = Math.round((Number(a.allocatedNetAmount) || 0) * 100) / 100;
          gross = docData.netAmount > 0 ? Math.round((net / docData.netAmount) * docData.grossAmount * 100) / 100 : net;
        }
        const vat = Math.round((gross - net) * 100) / 100;
        return {
          id: a.id || `alloc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          code: a.code,
          linkedCode: a.code,
          linkedCodeType: 'BUDGET_LINE',
          amount: gross,
          allocatedGrossAmount: gross,
          allocatedNetAmount: net,
          allocatedVatAmount: vat,
          description: a.description
        };
      });

    docData.notes = this.notes.trim();
    docData.attachments = this.attachments;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('FINANCES.DOCUMENTS.SAVING')
    });
    await loading.present();

    try {
      const record = new DocumentRecord(docData);
      const saved = await this.financesService.saveDocument(record);
      await loading.dismiss();
      this.modalCtrl.dismiss({ savedDocument: saved, role: 'saved' });
    } catch (err: any) {
      await loading.dismiss();
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    }
  }

  public dismiss(): void {
    this.modalCtrl.dismiss(null, 'cancel');
  }
}
