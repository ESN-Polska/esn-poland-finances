import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  FiscalMonthlyReport,
  FiscalDailyReport,
  FiscalLinkedTransaction
} from '@models/fiscal-report.model';
import { DocumentAttachmentItem, DocumentCodeAllocation, DocumentOcrToken } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { MediaService } from '../../../../common/media.service';
import { openDocumentScannerModal } from '../document-scanner-modal/document-scanner.helper';
import { AppService } from '../../../../app.service';
import { formatLocaleNumber, parseLocaleNumber } from '../../../../utils/number-utils';
import {
  OcrFieldUndoTracker,
  areOcrFieldValuesEqual
} from '../../utils/ocr-undo.util';
import {
  extractOcrAmount,
  extractOcrIsoDate,
  mergeOcrTextValue,
  OcrTargetFieldKind
} from '@models/ocr-field-parser.util';
import {
  extractFiscalIsoDate,
  extractFiscalReportsFromOcrTokens,
  normalizeFiscalReportNumberKey,
  ParsedFiscalDailyEntry,
  parseThermalDecimalAmount
} from '@models/fiscal-ocr-parser.util';
import {
  FinancesDrawerEditor,
  closeModalOnEntityDeleted,
  confirmFinancesDrawerContinue,
  copyOcrTextToClipboard
} from '../../utils/finances-drawer.util';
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
export class FiscalDailyReportModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  private mediaService = inject(MediaService);
  public app = inject(AppService);
  private translate = inject(TranslateService);
  private uploadTracker = this.mediaService.createSessionUploadTracker();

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
  @Output() attachmentUpdated = new EventEmitter<DocumentAttachmentItem | undefined>();
  @Output() openTransactionRequested = new EventEmitter<{ txId: string; year?: number }>();

  public isNew: boolean = true;
  public reportNumber: string = '';
  public saleDate: string = '';
  public printDate: string = '';
  public grossInput: string = '';
  public vatInput: string = '';
  public notes: string = '';
  public reportAttachment?: DocumentAttachmentItem;
  public isUploading: boolean = false;
  public isRunningDailyOcr: boolean = false;
  public linkedTransactions: FiscalLinkedTransaction[] = [];
  public codeAllocations: Partial<DocumentCodeAllocation>[] = [];
  public availableTransactions: BankTransactionRecord[] = [];
  public saving: boolean = false;
  public activeOcrFieldKey: FiscalOcrFieldKey | null = null;
  private lastFocusedOcrEl: HTMLInputElement | HTMLTextAreaElement | null = null;
  private readonly ocrUndo = new OcrFieldUndoTracker();
  private initialSnapshot: string = '';
  private loadedYear?: number;
  private loadedTxEpoch: number | null = null;
  private prereqLoadSeq: number = 0;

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
        (!ev.parentId || ev.parentId === this.monthReport?.id),
      () => this.uploadTracker.cleanupAll()
    );
    this.financesService.portalContextsDirty$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.saving || !this.monthReport?.year) return;
        const currTxEpoch = this.financesService.getDomainEpoch('TRANSACTIONS');
        if (this.loadedYear !== this.monthReport.year || this.loadedTxEpoch !== currTxEpoch) {
          this.prerequisitesPromise = this.loadPrerequisites();
        }
      });
  }

  ngOnChanges(changes: SimpleChanges): void {
    const monthIdChanged =
      changes['monthReport'] &&
      !changes['monthReport'].firstChange &&
      changes['monthReport'].previousValue?.id !== changes['monthReport'].currentValue?.id;
    if (
      (changes['dailyReport'] && !changes['dailyReport'].firstChange) ||
      (changes['dailyIndex'] && !changes['dailyIndex'].firstChange) ||
      monthIdChanged
    ) {
      this.initFromInputs();
    }
  }

  ngOnDestroy(): void {
    this.uploadTracker.destroy();
  }

  private initFromInputs(): void {
    if (!this.monthReport) return;
    this.uploadTracker.cleanupAll();
    this.activeOcrFieldKey = null;
    this.lastFocusedOcrEl = null;
    this.ocrUndo.clear();

    if (this.dailyReport) {
      this.isNew = false;
      this.reportNumber = this.dailyReport.reportNumber || this.dailyReport.dailyReportNumber || '';
      this.saleDate = this.dailyReport.saleDate || this.dailyReport.printDate || '';
      this.printDate = this.dailyReport.printDate || this.dailyReport.saleDate || '';
      this.printDateManuallyEdited = true;
      this.grossInput = this.formatEditableNumber(this.dailyReport.grossAmount);
      this.vatInput = this.formatEditableNumber(this.dailyReport.vatAmount);
      this.notes = this.dailyReport.notes || '';
      this.reportAttachment = this.dailyReport.reportAttachment
        ? { ...this.dailyReport.reportAttachment }
        : undefined;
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
      this.reportAttachment = undefined;
      this.linkedTransactions = [];
      this.codeAllocations = [{ code: '', allocatedGrossAmount: 0, allocatedNetAmount: 0 }];
      this.lastSyncedSingleAllocAmount = 0;
    }

    this.attachmentUpdated.emit(this.reportAttachment);
    this.initialSnapshot = this.buildSnapshot();
    const currTxEpoch = this.financesService.getDomainEpoch('TRANSACTIONS');
    if (this.loadedYear !== this.monthReport.year || this.loadedTxEpoch !== currTxEpoch) {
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
      attachmentKey: this.reportAttachment?.s3Key || this.reportAttachment?.url || '',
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

  public onFormKeyDown(event: KeyboardEvent): void {
    this.ocrUndo.handleKeydown(event);
  }

  public async applyOcrClickedText(rawText: string, append: boolean = false): Promise<void> {
    if (!this.canEdit || !this.activeOcrFieldKey) {
      await copyOcrTextToClipboard(rawText, this.toastCtrl, this.translate);
      return;
    }
    const key = this.activeOcrFieldKey;
    const targetEl = this.lastFocusedOcrEl;

    const meta = FISCAL_OCR_FIELD_META[key];
    if (meta.kind === 'date') {
      const iso = extractFiscalIsoDate(rawText) || extractOcrIsoDate(rawText);
      if (!iso) {
        await this.showWarning('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_DATE', { text: rawText });
        return;
      }
      if (key === 'saleDate') {
        const prevSaleDate = this.saleDate;
        const prevPrintDate = this.printDate;
        const prevManual = this.printDateManuallyEdited;
        this.onSaleDateChange(iso);
        if (!areOcrFieldValuesEqual(prevSaleDate, iso)) {
          this.ocrUndo.push({
            fieldId: key,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this.saleDate, iso),
            undo: () => {
              this.saleDate = prevSaleDate;
              this.printDate = prevPrintDate;
              this.printDateManuallyEdited = prevManual;
            }
          });
        }
      } else if (key === 'printDate') {
        const prevPrintDate = this.printDate;
        const prevManual = this.printDateManuallyEdited;
        this.onPrintDateChange(iso);
        if (!areOcrFieldValuesEqual(prevPrintDate, iso)) {
          this.ocrUndo.push({
            fieldId: key,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this.printDate, iso),
            undo: () => {
              this.printDate = prevPrintDate;
              this.printDateManuallyEdited = prevManual;
            }
          });
        }
      }
    } else if (meta.kind === 'amount') {
      const amt = parseThermalDecimalAmount(rawText) ?? extractOcrAmount(rawText);
      if (amt === null) {
        await this.showWarning('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_AMOUNT', { text: rawText });
        return;
      }
      if (key === 'grossInput' || key === 'vatInput') {
        const prevVal = this[key];
        const nextVal = this.formatEditableNumber(amt);
        this[key] = nextVal;
        this.onAmountsChange();
        if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
          this.ocrUndo.push({
            fieldId: key,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], nextVal),
            undo: () => {
              this[key] = prevVal;
              this.onAmountsChange();
            }
          });
        }
      }
    } else if (key === 'reportNumber' || key === 'notes') {
      const prevVal = this[key];
      const nextVal = mergeOcrTextValue(prevVal, rawText, append);
      this[key] = nextVal;
      if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
        this.ocrUndo.push({
          fieldId: key,
          targetEl,
          isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], nextVal),
          undo: () => {
            this[key] = prevVal;
          }
        });
      }
    }

    this.lastFocusedOcrEl?.focus();
  }

  private async loadPrerequisites(): Promise<void> {
    if (!this.monthReport?.year) return;
    const targetYear = this.monthReport.year;
    const seq = ++this.prereqLoadSeq;
    const txEpochSnapshot = this.financesService.getDomainEpoch('TRANSACTIONS');
    try {
      const txs = await this.financesService.getTransactions(targetYear);
      if (seq !== this.prereqLoadSeq) return;
      this.availableTransactions = txs;
      this.loadedYear = targetYear;
      this.loadedTxEpoch = txEpochSnapshot;
    } catch {
      if (seq !== this.prereqLoadSeq) return;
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

  public get hasAnyPreviewAttachment(): boolean {
    return Boolean(this.hasMonthAttachment || this.reportAttachment?.url || this.reportAttachment?.s3Key);
  }

  public async onFileSelected(event: any): Promise<void> {
    const file: File | undefined = event?.target?.files?.[0];
    if (event?.target) {
      event.target.value = '';
    }
    if (!file) return;
    await this.uploadAttachmentFile(file);
  }

  public async scanToPdf(): Promise<void> {
    if (!this.canEdit || this.isUploading) return;
    const dateStr = this.saleDate || this.printDate || new Date().toISOString().substring(0, 10);
    const numPart = (this.reportNumber || '').trim().replace(/[\\/:*?"<>|]/g, '_');
    const defaultName = ['raport_dobowy', numPart, dateStr].filter(Boolean).join('_') + '.pdf';
    const file = await openDocumentScannerModal(this.modalCtrl, defaultName);
    if (file) {
      await this.uploadAttachmentFile(file);
    }
  }

  public async uploadAttachmentFile(file: File): Promise<void> {
    if (!this.canEdit || !file) return;
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const allowedExts = ['pdf', 'png', 'jpg', 'jpeg'];
    const allowedMimes = ['application/pdf', 'image/png', 'image/jpeg'];
    if (!allowedExts.includes(ext) && !allowedMimes.includes(file.type)) {
      await this.showWarning('FINANCES.FISCAL.INVALID_ATTACHMENT_TYPE');
      return;
    }

    this.isUploading = true;
    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.uploadTracker.release(this.reportAttachment?.s3Key);
      this.uploadTracker.track(uploadRes.s3Key);
      this.reportAttachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || (ext === 'pdf' ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext}`),
        url: uploadRes.url,
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      };
      this.attachmentUpdated.emit(this.reportAttachment);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isUploading = false;
    }
  }

  public removeAttachment(): void {
    if (!this.canEdit) return;
    const prevKey = this.reportAttachment?.s3Key;
    this.reportAttachment = undefined;
    this.uploadTracker.release(prevKey);
    this.attachmentUpdated.emit(undefined);
  }

  public markAttachmentOcrCached(s3Key: string, ocrS3Key: string): void {
    if (!s3Key || !ocrS3Key) return;
    if (this.reportAttachment?.s3Key === s3Key) {
      this.reportAttachment.ocrS3Key = ocrS3Key;
    }
  }

  public async analyzeDailyAttachmentOcr(): Promise<void> {
    const att = this.reportAttachment;
    if (!this.canEdit || !att?.s3Key || this.isRunningDailyOcr) return;
    this.isRunningDailyOcr = true;
    try {
      const fiscalReportId =
        this.monthReport?.id ||
        (this.monthReport?.year && this.monthReport?.month
          ? `fisc_${this.monthReport.year}_${this.monthReport.month}`
          : undefined);
      const res = await this.financesService.runAttachmentOcr({
        fiscalReportId,
        s3Key: att.s3Key,
        fileId: att.fileId,
        fileName: att.fileName || att.name,
        contentType: att.contentType
      });
      if (res.ocrS3Key) {
        att.ocrS3Key = res.ocrS3Key;
      }
      await this.applyOcrAutoFill(res.tokens || []);
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.OCR_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isRunningDailyOcr = false;
    }
  }

  public async applyOcrAutoFill(tokens: DocumentOcrToken[]): Promise<void> {
    if (!this.canEdit || !tokens?.length) return;

    const parsed = extractFiscalReportsFromOcrTokens(tokens, {
      fallbackYear: this.monthReport?.year
    });
    const entries = parsed.dailyEntries || [];
    if (entries.length === 0) {
      await this.showWarning('FINANCES.FISCAL.OCR_NO_FISCAL_DATA');
      return;
    }

    let selected: ParsedFiscalDailyEntry | undefined;
    if (entries.length === 1) {
      selected = entries[0];
    } else {
      const normCurrentNo = normalizeFiscalReportNumberKey(this.reportNumber);
      if (normCurrentNo) {
        selected = entries.find((e) => normalizeFiscalReportNumberKey(e.reportNumber) === normCurrentNo);
      }
      if (!selected && !this.isNew) {
        const dateMatches = entries.filter(
          (e) => (this.printDate && e.printDate === this.printDate) || (this.saleDate && e.saleDate === this.saleDate)
        );
        if (dateMatches.length === 1) {
          selected = dateMatches[0];
        }
      }
      if (!selected) {
        selected = await this.pickFiscalEntryFromList(entries);
      }
    }

    if (!selected) return;
    this.applyParsedFiscalEntry(selected);
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('FINANCES.FISCAL.OCR_FILL_SUCCESS'),
      duration: 2200,
      color: 'success'
    });
    await toast.present();
  }

  private async pickFiscalEntryFromList(entries: ParsedFiscalDailyEntry[]): Promise<ParsedFiscalDailyEntry | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val?: ParsedFiscalDailyEntry) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };

      void this.alertCtrl
        .create({
          header: this.translate.instant('FINANCES.FISCAL.OCR_PICK_DAILY_TITLE'),
          subHeader: this.translate.instant('FINANCES.FISCAL.OCR_PICK_DAILY_SUB'),
          inputs: entries.map((e, idx) => {
            const numLabel = e.reportNumber ? `Nr ${e.reportNumber}` : `#${idx + 1}`;
            const dateLabel = e.printDate || e.saleDate || '';
            const amtLabel =
              e.grossAmount !== undefined ? `${this.formatEditableNumber(e.grossAmount)} PLN` : '';
            const vatLabel =
              e.vatAmount !== undefined ? `VAT ${this.formatEditableNumber(e.vatAmount)}` : '';
            return {
              type: 'radio' as const,
              label: [numLabel, dateLabel, amtLabel, vatLabel].filter(Boolean).join(' • '),
              value: idx,
              checked: idx === 0
            };
          }),
          buttons: [
            {
              text: this.translate.instant('COMMON.CANCEL'),
              role: 'cancel',
              handler: () => done(undefined)
            },
            {
              text: this.translate.instant('FINANCES.FISCAL.OCR_FILL_BTN'),
              handler: (selectedIdx: number) => done(entries[selectedIdx] || entries[0])
            }
          ]
        })
        .then((alert) => {
          void alert.present();
        });
    });
  }

  private applyParsedFiscalEntry(entry: ParsedFiscalDailyEntry): void {
    if (entry.reportNumber) {
      this.reportNumber = entry.reportNumber;
    }
    if (entry.saleDate) {
      this.saleDate = entry.saleDate;
    }
    if (entry.printDate) {
      this.printDate = entry.printDate;
      this.printDateManuallyEdited = true;
    } else if (entry.saleDate && !this.printDateManuallyEdited) {
      this.printDate = entry.saleDate;
    }
    if (entry.grossAmount !== undefined) {
      this.grossInput = this.formatEditableNumber(entry.grossAmount);
    }
    if (entry.vatAmount !== undefined) {
      this.vatInput = this.formatEditableNumber(entry.vatAmount);
    } else if (entry.grossAmount !== undefined && entry.netAmount !== undefined) {
      const derivedVat = Math.max(0, Math.round((entry.grossAmount - entry.netAmount) * 100) / 100);
      this.vatInput = this.formatEditableNumber(derivedVat);
    }
    this.onAmountsChange();
  }

  public async jumpToTransaction(lt: FiscalLinkedTransaction, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!lt?.txId) return;
    const parsedYear = lt.date && /^\d{4}/.test(lt.date) ? Number(lt.date.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.monthReport.year;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      if (this.openTransactionRequested.observed) {
        this.openTransactionRequested.emit({ txId: lt.txId, year: targetYear });
        return;
      }
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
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
      if (this.reportAttachment) {
        updatedDaily.reportAttachment = { ...this.reportAttachment };
      } else {
        delete updatedDaily.reportAttachment;
      }
      delete (updatedDaily as any).linkedBudgetCode;
      delete (updatedDaily as any).printoutCode;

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
      const savedDaily = savedReport.dailyReports?.find((d) => d.id === updatedDaily.id) || updatedDaily;
      this.uploadTracker.markSaved([savedDaily.reportAttachment?.s3Key || this.reportAttachment?.s3Key]);
      const wasNew = this.isNew;
      this.monthReport = savedReport;
      this.dailyReport = savedDaily;
      this.reportAttachment = savedDaily.reportAttachment ? { ...savedDaily.reportAttachment } : undefined;
      this.attachmentUpdated.emit(this.reportAttachment);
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
    this.uploadTracker.cleanupAll();
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss();
    }
  }
}
