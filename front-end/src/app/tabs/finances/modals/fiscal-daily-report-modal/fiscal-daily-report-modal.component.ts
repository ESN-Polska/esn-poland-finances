import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  FiscalMonthlyReport,
  FiscalDailyReport,
  FiscalLinkedTransaction
} from '@models/fiscal-report.model';
import { DocumentCodeAllocation } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { AppService } from '../../../../app.service';
import { formatLocaleNumber, parseLocaleNumber } from '../../../../utils/number-utils';
import {
  extractOcrAmount,
  extractOcrIsoDate,
  mergeOcrTextValue,
  OcrTargetFieldKind
} from '@models/ocr-field-parser.util';
import { FinancesDrawerEditor, closeModalOnEntityDeleted, confirmFinancesDrawerContinue } from '../../utils/finances-drawer.util';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';

type FiscalOcrFieldKey =
  | 'reportNumber'
  | 'saleDate'
  | 'printDate'
  | 'grossInput'
  | 'vatInput'
  | 'notes';

const FISCAL_OCR_FIELD_META: Record<FiscalOcrFieldKey, { labelKey: string; kind: OcrTargetFieldKind }> = {
  reportNumber: { labelKey: 'FINANCES.FISCAL.FIELD_REPORT_NO', kind: 'invoiceNumber' },
  saleDate: { labelKey: 'COMMON.SALE_DATE', kind: 'date' },
  printDate: { labelKey: 'FINANCES.FISCAL.COL_PRINT_DATE', kind: 'date' },
  grossInput: { labelKey: 'FINANCES.FISCAL.COL_GROSS', kind: 'amount' },
  vatInput: { labelKey: 'FINANCES.FISCAL.COL_VAT', kind: 'amount' },
  notes: { labelKey: 'FINANCES.FISCAL.FIELD_NOTES', kind: 'text' }
};

@Component({
  selector: 'app-fiscal-daily-report-modal',
  templateUrl: './fiscal-daily-report-modal.component.html',
  styleUrls: ['./fiscal-daily-report-modal.component.scss']
})
export class FiscalDailyReportModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() monthReport!: FiscalMonthlyReport;
  @Input() dailyReport?: FiscalDailyReport;
  @Input() dailyIndex: number = -1;
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() hasMonthAttachment: boolean = false;
  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  @Input() hasPrevReport: boolean = false;
  @Input() hasNextReport: boolean = false;

  @Output() leftPaneModeChange = new EventEmitter<'TABLE' | 'PREVIEW'>();
  @Output() navigateReport = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedReport = new EventEmitter<{ savedReport: FiscalMonthlyReport; savedDailyId: string }>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  public isNew: boolean = true;
  public reportNumber: string = '';
  public saleDate: string = '';
  public printDate: string = '';
  public grossInput: string = '';
  public vatInput: string = '';
  public notes: string = '';
  public linkedTransactions: FiscalLinkedTransaction[] = [];
  public codeAllocations: Partial<DocumentCodeAllocation>[] = [];
  public availableTransactions: BankTransactionRecord[] = [];
  public saving: boolean = false;
  public activeOcrFieldKey: FiscalOcrFieldKey | null = null;
  private lastFocusedOcrEl: HTMLInputElement | HTMLTextAreaElement | null = null;
  private initialSnapshot: string = '';
  private loadedYear?: number;

  private printDateManuallyEdited: boolean = false;
  private prerequisitesPromise?: Promise<void>;
  private lastSyncedSingleAllocAmount: number = 0;

  ngOnInit(): void {
    this.initFromInputs();
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'FISCAL_DAILY_REPORT' &&
        Boolean(this.dailyReport?.id) &&
        ev.id === this.dailyReport!.id &&
        (!ev.parentId || ev.parentId === this.monthReport?.id)
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['dailyReport'] && !changes['dailyReport'].firstChange) ||
      (changes['monthReport'] && !changes['monthReport'].firstChange) ||
      (changes['dailyIndex'] && !changes['dailyIndex'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    if (!this.monthReport) return;
    this.activeOcrFieldKey = null;
    this.lastFocusedOcrEl = null;

    if (this.dailyReport) {
      this.isNew = false;
      this.reportNumber = this.dailyReport.reportNumber || this.dailyReport.dailyReportNumber || '';
      this.saleDate = this.dailyReport.saleDate || this.dailyReport.printDate || '';
      this.printDate = this.dailyReport.printDate || this.dailyReport.saleDate || '';
      this.printDateManuallyEdited = true;
      this.grossInput = this.formatEditableNumber(this.dailyReport.grossAmount);
      this.vatInput = this.formatEditableNumber(this.dailyReport.vatAmount);
      this.notes = this.dailyReport.notes || '';
      this.linkedTransactions = (this.dailyReport.linkedTransactions || []).map((lt) => ({ ...lt }));

      const rawAllocs = this.dailyReport.codeAllocations || [];
      if (rawAllocs.length > 0) {
        this.codeAllocations = rawAllocs.map((a) => ({
          ...a,
          code: a.code || a.linkedCode,
          allocatedGrossAmount: Number(a.allocatedGrossAmount ?? a.amount) || 0,
          allocatedNetAmount: Number(a.allocatedNetAmount) || 0
        }));
      } else {
        this.codeAllocations = [
          {
            code: '',
            allocatedGrossAmount: this.dailyReport.grossAmount || 0,
            allocatedNetAmount: this.dailyReport.netAmount || 0
          }
        ];
      }
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
    } else {
      this.isNew = true;
      const now = new Date();
      const sameMonthAndYear =
        this.monthReport &&
        now.getFullYear() === this.monthReport.year &&
        now.getMonth() + 1 === this.monthReport.monthNumber;

      this.reportNumber = '';
      this.saleDate = sameMonthAndYear
        ? now.toISOString().split('T')[0]
        : `${this.monthReport.year}-${String(this.monthReport.monthNumber).padStart(2, '0')}-01`;
      this.printDate = this.saleDate;
      this.printDateManuallyEdited = false;
      this.grossInput = '';
      this.vatInput = '';
      this.notes = '';
      this.linkedTransactions = [];
      this.codeAllocations = [{ code: '', allocatedGrossAmount: 0, allocatedNetAmount: 0 }];
      this.lastSyncedSingleAllocAmount = 0;
    }

    this.initialSnapshot = this.buildSnapshot();
    if (this.loadedYear !== this.monthReport.year) {
      this.prerequisitesPromise = this.loadPrerequisites();
    }
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      reportNumber: (this.reportNumber || '').trim(),
      saleDate: this.saleDate || '',
      printDate: this.printDate || '',
      grossInput: (this.grossInput || '').trim(),
      vatInput: (this.vatInput || '').trim(),
      notes: (this.notes || '').trim(),
      linkedTransactions: (this.linkedTransactions || []).map((lt) => ({
        txId: lt.txId,
        amount: Math.round((Number(lt.amount) || 0) * 100) / 100
      })),
      codeAllocations: (this.codeAllocations || []).map((a) => ({
        code: (a.code || a.linkedCode || '').trim(),
        gross: Math.round((Number(a.allocatedGrossAmount) || 0) * 100) / 100,
        net: Math.round((Number(a.allocatedNetAmount) || 0) * 100) / 100
      }))
    });
  }

  public hasUnsavedChanges(): boolean {
    if (!this.monthReport) return false;
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  public get activeOcrFieldLabel(): string {
    if (!this.activeOcrFieldKey) return '';
    return this.translate.instant(FISCAL_OCR_FIELD_META[this.activeOcrFieldKey].labelKey);
  }

  public get activeOcrFieldKind(): OcrTargetFieldKind | null {
    if (!this.activeOcrFieldKey) return null;
    return FISCAL_OCR_FIELD_META[this.activeOcrFieldKey].kind;
  }

  public onFormFocusIn(event: FocusEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const fieldEl = target.closest?.('[data-ocr-field]') as HTMLInputElement | HTMLTextAreaElement | null;
    if (!fieldEl) return;
    const key = fieldEl.getAttribute('data-ocr-field') as FiscalOcrFieldKey | null;
    if (!key || !(key in FISCAL_OCR_FIELD_META)) return;
    this.activeOcrFieldKey = key;
    this.lastFocusedOcrEl = fieldEl;
  }

  public onFormFocusOut(event: FocusEvent): void {
    const nextTarget = event.relatedTarget as HTMLElement | null;
    if (nextTarget?.closest?.('[data-ocr-field]')) return;
    this.activeOcrFieldKey = null;
    this.lastFocusedOcrEl = null;
  }

  public async applyOcrClickedText(rawText: string, append: boolean = false): Promise<void> {
    if (!this.canEdit) return;
    const key = this.activeOcrFieldKey;
    if (!key) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.OCR_SELECT_FIELD_HINT'),
        duration: 2400,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const meta = FISCAL_OCR_FIELD_META[key];
    if (meta.kind === 'date') {
      const iso = extractOcrIsoDate(rawText);
      if (!iso) {
        await this.showWarning('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_DATE', { text: rawText });
        return;
      }
      if (key === 'saleDate') {
        this.onSaleDateChange(iso);
      } else if (key === 'printDate') {
        this.onPrintDateChange(iso);
      }
    } else if (meta.kind === 'amount') {
      const amt = extractOcrAmount(rawText);
      if (amt === null) {
        await this.showWarning('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_AMOUNT', { text: rawText });
        return;
      }
      if (key === 'grossInput' || key === 'vatInput') {
        this[key] = this.formatEditableNumber(amt);
        this.onAmountsChange();
      }
    } else if (key === 'reportNumber' || key === 'notes') {
      this[key] = mergeOcrTextValue(this[key], rawText, append);
    }

    this.lastFocusedOcrEl?.focus();
  }

  private async loadPrerequisites(): Promise<void> {
    if (!this.monthReport?.year) return;
    this.loadedYear = this.monthReport.year;
    try {
      this.availableTransactions = await this.financesService.getTransactions(this.monthReport.year);
    } catch {
      this.availableTransactions = [];
    }
  }

  private formatEditableNumber(val: number | undefined): string {
    const num = Number(val) || 0;
    const isPl = (this.app.currentLanguage || 'pl').toLowerCase().startsWith('pl');
    const fixed = num.toFixed(2);
    return isPl ? fixed.replace('.', ',') : fixed;
  }

  private parsePreviewAmount(raw: string | number | null | undefined): number | undefined {
    if (raw === null || raw === undefined) return undefined;
    const trimmed = String(raw).trim().replace(/[.,]$/, '');
    if (!trimmed) return undefined;
    return parseLocaleNumber(trimmed);
  }

  get parsedGrossAmount(): number {
    return Math.round((this.parsePreviewAmount(this.grossInput) ?? 0) * 100) / 100;
  }

  get parsedVatAmount(): number {
    return Math.round((this.parsePreviewAmount(this.vatInput) ?? 0) * 100) / 100;
  }

  get computedNetAmount(): number {
    return Math.round((this.parsedGrossAmount - this.parsedVatAmount) * 100) / 100;
  }

  get formattedNetPreview(): string {
    return formatLocaleNumber(this.computedNetAmount, this.app.currentLanguage || 'pl', 2, 2);
  }

  get isGrossCalculationMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  get targetAllocationTotal(): number {
    return this.isGrossCalculationMode ? this.parsedGrossAmount : this.computedNetAmount;
  }

  get totalAllocatedAmount(): number {
    return this.codeAllocations.reduce((sum, a) => {
      const val = this.isGrossCalculationMode ? a.allocatedGrossAmount : a.allocatedNetAmount;
      return sum + (Number(val) || 0);
    }, 0);
  }

  get allocationDelta(): number {
    return Math.round((this.targetAllocationTotal - this.totalAllocatedAmount) * 100) / 100;
  }

  get totalPaidAmount(): number {
    return Math.round(this.linkedTransactions.reduce((sum, lt) => sum + (Number(lt.amount) || 0), 0) * 100) / 100;
  }

  get calculatedStatus(): 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY' {
    const paid = this.totalPaidAmount;
    const gross = this.parsedGrossAmount;
    if (gross > 0 && paid > gross + 0.01) return 'DISCREPANCY';
    if (gross > 0 && Math.abs(paid - gross) <= 0.01) return 'PAID';
    if (paid > 0.005) return 'PARTIALLY_PAID';
    return 'UNPAID';
  }

  public onAmountsChange(): void {
    if (this.codeAllocations.length === 1) {
      const targetVal = this.targetAllocationTotal;
      const currentActive = this.isGrossCalculationMode
        ? this.codeAllocations[0].allocatedGrossAmount
        : this.codeAllocations[0].allocatedNetAmount;
      if (!currentActive || currentActive === 0 || currentActive === this.lastSyncedSingleAllocAmount) {
        this.codeAllocations[0].allocatedGrossAmount = this.parsedGrossAmount;
        this.codeAllocations[0].allocatedNetAmount = this.computedNetAmount;
        this.lastSyncedSingleAllocAmount = targetVal;
      }
    }
  }

  public addAllocationRow(): void {
    const remaining = Math.max(0, Math.round((this.targetAllocationTotal - this.totalAllocatedAmount) * 100) / 100);
    this.codeAllocations.push({
      code: '',
      allocatedGrossAmount: this.isGrossCalculationMode ? remaining : 0,
      allocatedNetAmount: this.isGrossCalculationMode ? 0 : remaining
    });
  }

  public removeAllocationRow(index: number): void {
    this.codeAllocations.splice(index, 1);
  }

  public async openTransactionPickerModal(): Promise<void> {
    if (!this.canEdit) return;
    if (this.prerequisitesPromise) {
      await this.prerequisitesPromise;
    }

    const remainingToPay = Math.max(0, Math.round((this.parsedGrossAmount - this.totalPaidAmount) * 100) / 100);
    const repWord = this.translate.instant('COMMON.REPORT_SHORT');
    const labelParts = [
      this.reportNumber.trim() ? `${repWord} ${this.reportNumber.trim()}` : '',
      this.saleDate || '',
      `${this.monthReport.getMonthName(this.app.currentLanguage)} ${this.monthReport.year}`
    ].filter(Boolean);

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.availableTransactions,
        year: this.monthReport.year,
        alreadyLinkedIds: this.linkedTransactions.map((lt) => lt.txId),
        documentType: 'REVENUE',
        initialDirectionFilter: 'INFLOW',
        documentNumber: this.reportNumber.trim(),
        documentLabel: labelParts.join(' • '),
        documentGrossAmount: this.parsedGrossAmount,
        remainingToPay,
        documentCurrency: 'PLN'
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      const tx: BankTransactionRecord = data.transaction;
      if (this.linkedTransactions.some((lt) => lt.txId === tx.id)) return;
      const defaultAlloc =
        remainingToPay > 0 ? Math.min(Math.abs(tx.amount), remainingToPay) : Math.abs(tx.amount);
      this.linkedTransactions.push({
        txId: tx.id,
        date: tx.bookingDate || tx.operationDate,
        counterparty: tx.partyName || (tx as any).counterparty,
        transferTitle: tx.transferTitle,
        amount: Math.round(defaultAlloc * 100) / 100
      });
    }
  }

  public removeLinkedTransaction(index: number): void {
    this.linkedTransactions.splice(index, 1);
  }

  public async jumpToTransaction(lt: FiscalLinkedTransaction, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!lt?.txId) return;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    const parsedYear = lt.date && /^\d{4}/.test(lt.date) ? Number(lt.date.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.monthReport.year;
    this.navService.jumpToTransaction(lt.txId, targetYear, { openEditor: true });
  }

  public onSaleDateChange(newDate: string): void {
    this.saleDate = newDate;
    if (!this.printDateManuallyEdited) {
      this.printDate = newDate;
    }
  }

  public onPrintDateChange(newDate: string): void {
    this.printDate = newDate;
    this.printDateManuallyEdited = true;
  }

  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const trimmedNo = this.reportNumber.trim();
    if (!trimmedNo) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_REPORT_NO');
      return false;
    }

    if (!this.saleDate) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_SALE_DATE');
      return false;
    }

    const gross = parseLocaleNumber(this.grossInput);
    if (gross === undefined) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_GROSS');
      return false;
    }

    const vatTrimmed = (this.vatInput || '').trim();
    const vat = vatTrimmed === '' ? 0 : parseLocaleNumber(vatTrimmed);
    if (vat === undefined) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_VAT');
      return false;
    }

    const net = Math.round((gross - vat) * 100) / 100;
    const dailyId = this.dailyReport?.id || `daily_${Date.now()}`;

    const builtAllocations: DocumentCodeAllocation[] = this.codeAllocations
      .filter((a) => !!(a.code || a.linkedCode || '').trim())
      .map((a) => {
        const cleanCode = (a.code || a.linkedCode || '').trim();
        let allocGross: number;
        let allocNet: number;
        if (this.isGrossCalculationMode) {
          allocGross = Math.round((Number(a.allocatedGrossAmount) || 0) * 100) / 100;
          allocNet = gross > 0 ? Math.round((allocGross / gross) * net * 100) / 100 : allocGross;
        } else {
          allocNet = Math.round((Number(a.allocatedNetAmount) || 0) * 100) / 100;
          allocGross = net > 0 ? Math.round((allocNet / net) * gross * 100) / 100 : allocNet;
        }
        const allocVat = Math.round((allocGross - allocNet) * 100) / 100;
        return {
          id: a.id || `alloc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          code: cleanCode,
          linkedCode: cleanCode,
          linkedCodeType: a.linkedCodeType || 'BUDGET_CODE',
          amount: allocGross,
          allocatedGrossAmount: allocGross,
          allocatedNetAmount: allocNet,
          allocatedVatAmount: allocVat,
          description: a.description || ''
        };
      });

    const builtLinkedTxs: FiscalLinkedTransaction[] = this.linkedTransactions.map((lt) => ({
      txId: lt.txId,
      date: lt.date,
      counterparty: lt.counterparty,
      transferTitle: lt.transferTitle,
      amount: Math.round((Number(lt.amount) || 0) * 100) / 100,
      dailyReportId: dailyId
    }));

    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const updatedDaily: FiscalDailyReport = {
        ...(this.dailyReport || {}),
        id: dailyId,
        monthReportId: this.monthReport.id,
        year: this.monthReport.year,
        monthKey: this.monthReport.monthKey,
        dailyReportNumber: trimmedNo,
        reportNumber: trimmedNo,
        saleDate: this.saleDate,
        printDate: this.printDate || this.saleDate,
        grossAmount: gross,
        vatAmount: vat,
        netAmount: net,
        codeAllocations: builtAllocations,
        linkedTransactions: builtLinkedTxs,
        paidAmount: this.totalPaidAmount,
        notes: this.notes.trim()
      };

      const updatedReport = new FiscalMonthlyReport(this.monthReport);
      if (this.isNew) {
        updatedReport.dailyReports.push(updatedDaily);
      } else {
        const idx = updatedReport.dailyReports.findIndex((r) => r.id === updatedDaily.id);
        if (idx >= 0) {
          updatedReport.dailyReports[idx] = updatedDaily;
        } else if (this.dailyIndex >= 0 && this.dailyIndex < updatedReport.dailyReports.length) {
          updatedReport.dailyReports[this.dailyIndex] = updatedDaily;
        } else {
          updatedReport.dailyReports.push(updatedDaily);
        }
      }

      updatedReport.recalculateMonthlyTotals();
      const savedReport = await this.financesService.saveFiscalReport(updatedReport);
      const wasNew = this.isNew;
      this.monthReport = savedReport;
      this.dailyReport = savedReport.dailyReports?.find((d) => d.id === updatedDaily.id) || updatedDaily;
      this.isNew = false;
      this.initialSnapshot = this.buildSnapshot();

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(wasNew ? 'FINANCES.FISCAL.ADD_SUCCESS' : 'FINANCES.FISCAL.EDIT_SUCCESS'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
      if (this.embeddedMode) {
        this.savedReport.emit({ savedReport, savedDailyId: dailyId });
      } else {
        await this.modalCtrl.dismiss({ savedReport }, 'saved');
      }
      return true;
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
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

  private async showWarning(key: string, params?: Record<string, any>): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(key, params),
      duration: 2800,
      color: 'warning'
    });
    await toast.present();
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss();
    }
  }
}
