import { Component, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  BankTransactionDirection,
  BankTransactionRecord,
  TransactionSettlement,
  isCashTransaction,
  parseCashOperationNumber,
  suggestNextCashOperationNumber,
  validateCashDeskLedgerInvariants,
  CashLedgerValidationResult
} from '@models/cashflow-transaction.model';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';
import {
  exportCashVoucherToPdf,
  generateCashVoucherXlsxBuffer
} from '../../utils/cash-desk-documents-export.util';
import { downloadXlsxFile } from '../../subtabs/budget/budget-xlsx-export.util';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

@Component({
  selector: 'app-cash-entry-modal',
  templateUrl: './cash-entry-modal.component.html',
  styleUrls: ['./cash-entry-modal.component.scss']
})
export class CashEntryModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private toastCtrl = inject(ToastController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);
  private uploadTracker = this.mediaService.createSessionUploadTracker();

  @Input() transaction?: BankTransactionRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() canExport: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevEntry: boolean = false;
  @Input() hasNextEntry: boolean = false;
  @Input() allYearCashTransactions?: BankTransactionRecord[];
  @Input() openingCashBalancePln?: number;

  @Input() prefillDirection?: BankTransactionDirection;
  @Input() prefillAmount?: number;
  @Input() prefillDate?: string;
  @Input() prefillPartyName?: string;
  @Input() prefillTransferTitle?: string;
  @Input() prefillSettlement?: TransactionSettlement;
  @Input() prefillDirectBudgetCode?: string;

  @Output() navigateEntry = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedEntry = new EventEmitter<BankTransactionRecord>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();
  @Output() openLinksRequested = new EventEmitter<BankTransactionRecord>();

  public isNew: boolean = true;
  public loading: boolean = false;
  public saving: boolean = false;
  public uploadingAttachment: boolean = false;
  private initialSnapshot: string = '';
  private initialized: boolean = false;

  public direction: BankTransactionDirection = 'INFLOW';
  public cashOperationNumber: string = '';
  public numberTouchedManually: boolean = false;
  public operationDate: string = '';
  public amountPln: number | null = null;
  public partyName: string = '';
  public transferTitle: string = '';
  public issuedByName: string = '';
  public approvedByName: string = '';
  public directBudgetCode: string = '';
  public notes: string = '';
  public attachments: DocumentAttachmentItem[] = [];
  public settlements: TransactionSettlement[] = [];

  public yearCashTxs: BankTransactionRecord[] = [];
  public openingCash: number = 0;

  async ngOnInit(): Promise<void> {
    this.loading = true;
    try {
      const targetYear = this.transaction?.year || this.year || new Date().getFullYear();
      this.year = targetYear;

      const [loadedTxs, loadedBudget] = await Promise.all([
        this.allYearCashTransactions
          ? Promise.resolve(this.allYearCashTransactions)
          : this.financesService.getTransactions(targetYear, { accountType: 'CASH' }).catch(() => []),
        this.openingCashBalancePln !== undefined
          ? Promise.resolve(null)
          : this.financesService.getBudget(targetYear, { skipExecution: true }).catch(() => null)
      ]);

      this.yearCashTxs = (loadedTxs || []).filter((t) => isCashTransaction(t));
      this.openingCash =
        this.openingCashBalancePln !== undefined
          ? round2(this.openingCashBalancePln)
          : round2(loadedBudget?.openingBalances?.cashDeskPln || 0);

      this.applyInputsToForm(targetYear);
      this.initialized = true;
    } finally {
      this.loading = false;
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!this.initialized) return;
    if (changes['allYearCashTransactions'] && this.allYearCashTransactions) {
      const wasClean = this.buildSnapshot() === this.initialSnapshot;
      this.yearCashTxs = (this.allYearCashTransactions || []).filter((t) => isCashTransaction(t));
      if (this.isNew && !this.numberTouchedManually && !this.transaction) {
        this.cashOperationNumber = suggestNextCashOperationNumber(this.yearCashTxs, this.year, this.direction);
        if (wasClean) {
          this.initialSnapshot = this.buildSnapshot();
        }
      }
    }
    if (changes['openingCashBalancePln'] && this.openingCashBalancePln !== undefined) {
      this.openingCash = round2(this.openingCashBalancePln);
    }
    if (changes['transaction'] || changes['year'] || changes['prefillDirection'] || changes['prefillAmount']) {
      this.uploadTracker.cleanupAll();
      const targetYear = this.transaction?.year || this.year || new Date().getFullYear();
      this.year = targetYear;
      this.applyInputsToForm(targetYear);
    }
  }

  private applyInputsToForm(targetYear: number): void {
    if (this.transaction) {
      this.isNew = false;
      this.direction = this.transaction.direction || (Number(this.transaction.amount) >= 0 ? 'INFLOW' : 'OUTFLOW');
      this.cashOperationNumber = this.transaction.cashOperationNumber || '';
      this.numberTouchedManually = Boolean(this.cashOperationNumber);
      this.operationDate = (this.transaction.operationDate || this.transaction.bookingDate || '').substring(0, 10);
      this.amountPln = round2(Math.abs(Number(this.transaction.amount) || 0));
      this.partyName = this.transaction.partyName || '';
      this.transferTitle = this.transaction.transferTitle || '';
      this.issuedByName = this.transaction.issuedByName || '';
      this.approvedByName = this.transaction.approvedByName || '';
      this.directBudgetCode = this.transaction.directBudgetCode || '';
      this.notes = this.transaction.notes || '';
      this.attachments = [...(this.transaction.attachments || [])];
      this.settlements = [...(this.transaction.settlements || [])];
    } else {
      this.isNew = true;
      this.direction = this.prefillDirection || 'INFLOW';
      this.cashOperationNumber = suggestNextCashOperationNumber(this.yearCashTxs, targetYear, this.direction);
      this.numberTouchedManually = false;
      this.operationDate = this.prefillDate || this.defaultDateForYear(targetYear);
      this.amountPln = this.prefillAmount && this.prefillAmount > 0 ? round2(this.prefillAmount) : null;
      this.partyName = this.prefillPartyName || '';
      this.transferTitle = this.prefillTransferTitle || '';
      this.issuedByName = [this.app.currentUser?.firstName, this.app.currentUser?.lastName].filter(Boolean).join(' ').trim();
      this.approvedByName = '';
      this.directBudgetCode = this.prefillDirectBudgetCode || '';
      this.notes = '';
      this.attachments = [];
      this.settlements = this.prefillSettlement ? [{ ...this.prefillSettlement }] : [];
    }
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      direction: this.direction,
      cashOperationNumber: this.cashOperationNumber.trim(),
      operationDate: (this.operationDate || '').substring(0, 10),
      amountPln: this.amountPln ? round2(this.amountPln) : 0,
      partyName: this.partyName.trim(),
      transferTitle: this.transferTitle.trim(),
      issuedByName: this.issuedByName.trim(),
      approvedByName: this.approvedByName.trim(),
      directBudgetCode: this.directBudgetCode.trim(),
      notes: this.notes.trim(),
      attachments: this.attachments.map((a) => a.s3Key || a.fileId || a.fileName),
      settlements: this.settlements.map((s) => `${s.targetType}:${s.targetId}:${s.allocatedAmount}`)
    });
  }

  public hasUnsavedChanges(): boolean {
    if (this.loading || !this.initialized) return false;
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  ngOnDestroy(): void {
    this.uploadTracker.cleanupAll();
  }

  private defaultDateForYear(yr: number): string {
    const now = new Date();
    if (now.getFullYear() === yr) {
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(now.getDate()).padStart(2, '0');
      return `${yr}-${m}-${d}`;
    }
    return `${yr}-01-15`;
  }

  public get pettyCashLimitPln(): number {
    const raw = this.app.configurations?.financesConfig?.cashDeskPettyCashLimitPln;
    return raw !== undefined ? Math.max(0, Number(raw) || 0) : 1000;
  }

  public onDirectionChange(nextDir: BankTransactionDirection): void {
    if (!this.canEdit || this.direction === nextDir) return;
    this.direction = nextDir;
    if (this.isNew) {
      const expectedKind: 'KP' | 'KW' = nextDir === 'INFLOW' ? 'KP' : 'KW';
      const parsedCurrent = parseCashOperationNumber(this.cashOperationNumber);
      if (!this.numberTouchedManually || !parsedCurrent || parsedCurrent.kind !== expectedKind) {
        this.cashOperationNumber = suggestNextCashOperationNumber(this.yearCashTxs, this.year, this.direction);
        this.numberTouchedManually = false;
      }
    }
  }

  public onNumberInputChange(val: string): void {
    this.cashOperationNumber = val;
    this.numberTouchedManually = true;
  }

  public resuggestNumber(): void {
    if (!this.canEdit) return;
    this.cashOperationNumber = suggestNextCashOperationNumber(this.yearCashTxs, this.year, this.direction);
    this.numberTouchedManually = false;
  }

  public get effectiveSignedAmount(): number {
    const abs = round2(Math.abs(Number(this.amountPln) || 0));
    return this.direction === 'INFLOW' ? abs : -abs;
  }

  public buildCandidateRecord(): BankTransactionRecord {
    const isoDate = (this.operationDate || '').substring(0, 10);
    const parsedNum = parseCashOperationNumber(this.cashOperationNumber);
    const normNum = parsedNum ? parsedNum.normalized : this.cashOperationNumber.trim().toUpperCase();
    const signedAmt = this.effectiveSignedAmount;

    const record = new BankTransactionRecord({
      ...(this.transaction ? this.transaction : {}),
      id: this.transaction?.id || '',
      year: this.year,
      accountType: 'CASH',
      source: 'CASH_DESK',
      cashOperationNumber: normNum,
      issuedByName: this.issuedByName.trim() || undefined,
      approvedByName: this.approvedByName.trim() || undefined,
      bookingDate: isoDate,
      operationDate: isoDate,
      valueDate: isoDate,
      amount: signedAmt,
      currency: 'PLN',
      direction: this.direction,
      partyName: this.partyName.trim(),
      transferTitle: this.transferTitle.trim(),
      notes: this.notes.trim() || undefined,
      attachments: this.attachments,
      settlements: this.settlements,
      directBudgetCode: this.settlements.length > 0 ? undefined : this.directBudgetCode.trim() || undefined
    });
    return record;
  }

  public get currentBalanceWithoutEdited(): number {
    const val = validateCashDeskLedgerInvariants({
      year: this.year,
      openingCashBalancePln: this.openingCash,
      transactions: this.yearCashTxs,
      deleteId: this.transaction?.id
    });
    return val.endingBalance;
  }

  public get liveValidation(): CashLedgerValidationResult {
    if (!this.amountPln || Number(this.amountPln) <= 0 || !this.operationDate || !this.cashOperationNumber.trim()) {
      return validateCashDeskLedgerInvariants({
        year: this.year,
        openingCashBalancePln: this.openingCash,
        transactions: this.yearCashTxs
      });
    }
    const candidate = this.buildCandidateRecord();
    return validateCashDeskLedgerInvariants({
      year: this.year,
      openingCashBalancePln: this.openingCash,
      transactions: this.yearCashTxs,
      candidate
    });
  }

  public get liveValidationErrorText(): string {
    const v = this.liveValidation;
    if (v.ok) return '';
    if (v.code === 'CASH_NEGATIVE_BALANCE') {
      return this.translate.instant('FINANCES.CASH_DESK.ERR_NEGATIVE_BALANCE', {
        date: v.failingDate || this.operationDate,
        balance: (v.failingBalance ?? 0).toFixed(2)
      });
    }
    if (v.code === 'CASH_NUMBER_DUPLICATE') {
      return this.translate.instant('FINANCES.CASH_DESK.ERR_NUMBER_DUPLICATE', {
        number: this.cashOperationNumber
      });
    }
    const kind = this.direction === 'INFLOW' ? 'KP' : 'KW';
    return this.translate.instant('FINANCES.CASH_DESK.ERR_INVALID_NUMBER', { kind });
  }

  public get exceedsPettyCashLimit(): boolean {
    const limit = this.pettyCashLimitPln;
    return limit > 0 && this.liveValidation.ok && this.liveValidation.endingBalance > limit + 0.005;
  }

  public get canSaveForm(): boolean {
    if (!this.canEdit || this.saving) return false;
    if (!this.operationDate) return false;
    if (!this.amountPln || Number(this.amountPln) <= 0) return false;
    if (!this.partyName.trim() || !this.transferTitle.trim()) return false;
    if (!parseCashOperationNumber(this.cashOperationNumber)) return false;
    return this.liveValidation.ok;
  }

  public async onAttachmentFileSelected(event: any): Promise<void> {
    const files: FileList | undefined = event?.target?.files;
    if (!files || files.length === 0 || !this.canEdit) return;
    this.uploadingAttachment = true;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const uploadRes = await this.mediaService.uploadDocument(file);
        this.uploadTracker.track(uploadRes.s3Key);
        this.attachments = [
          ...this.attachments,
          {
            fileId: uploadRes.id,
            fileName: file.name,
            name: file.name,
            fileSize: file.size,
            contentType: file.type || 'application/octet-stream',
            url: uploadRes.url,
            s3Key: uploadRes.s3Key,
            uploadedAt: new Date().toISOString()
          }
        ];
      }
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.uploadingAttachment = false;
      if (event?.target) event.target.value = '';
    }
  }

  public removeAttachment(index: number): void {
    if (!this.canEdit) return;
    const removed = this.attachments[index];
    if (removed?.s3Key) {
      this.uploadTracker.release(removed.s3Key);
    }
    this.attachments = this.attachments.filter((_, i) => i !== index);
  }

  public openAttachment(att: DocumentAttachmentItem, event?: Event): void {
    event?.stopPropagation();
    if (!att.url && !att.s3Key) return;
    void this.mediaService.openProtectedAttachment(
      att,
      this.transaction?.id ? { contextType: 'transaction', contextId: this.transaction.id } : undefined
    );
  }

  public removeSettlement(idx: number): void {
    if (!this.canEdit) return;
    this.settlements = this.settlements.filter((_, i) => i !== idx);
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.save();
  }

  public async save(): Promise<boolean> {
    if (!this.canSaveForm) return false;
    this.saving = true;
    const loader = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loader) await loader.present();
    try {
      const wasNew = this.isNew;
      const payload = this.buildCandidateRecord();
      const saved = await this.financesService.saveTransaction(payload);
      this.uploadTracker.markSaved(this.attachments.map((a) => a.s3Key));

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          wasNew ? 'FINANCES.CASH_DESK.SAVE_SUCCESS' : 'FINANCES.CASH_DESK.EDIT_SUCCESS'
        ),
        duration: 2400,
        color: 'success'
      });
      await toast.present();

      if (this.embeddedMode) {
        this.transaction = saved;
        this.isNew = false;
        const others = this.yearCashTxs.filter((t) => t.id !== saved.id);
        this.yearCashTxs = [...others, saved];
        this.initialSnapshot = this.buildSnapshot();
        this.savedEntry.emit(saved);
      } else {
        await this.modalCtrl.dismiss({ savedTransaction: saved }, 'saved');
      }
      return true;
    } catch (err: any) {
      const rawMsg = err?.error?.message || err?.message || '';
      const displayMsg = rawMsg.includes('CASH_NEGATIVE_BALANCE')
        ? this.translate.instant('FINANCES.CASH_DESK.ERR_NEGATIVE_BALANCE_SERVER')
        : rawMsg.includes('CASH_NUMBER_DUPLICATE')
        ? this.translate.instant('FINANCES.CASH_DESK.ERR_NUMBER_DUPLICATE', { number: this.cashOperationNumber })
        : rawMsg || this.translate.instant('COMMON.OPERATION_FAILED');
      const toast = await this.toastCtrl.create({
        message: displayMsg,
        duration: 4200,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.saving = false;
      if (loader) await loader.dismiss();
    }
  }

  public async exportVoucher(format: 'PDF' | 'XLSX'): Promise<void> {
    if (!this.canExport || this.isNew || !this.transaction) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (!(await this.app.ensureDocumentExportConfigured(lang))) return;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const logoUrl = this.app.getOrganisationLogo();
    const appOrgName = this.app.getExportOrganisationWithNip(lang);
    const footerOrgName = this.app.configurations?.exportFooterOrganisationName;
    const footerMode = this.app.getExportPdfFooterMode();
    const tx = this.buildCandidateRecord();

    if (format === 'PDF') {
      exportCashVoucherToPdf({
        tx,
        issuedByName: this.issuedByName.trim() || tx.issuedByName,
        approvedByName: this.approvedByName.trim() || tx.approvedByName,
        isEn,
        numberFormatMode,
        logoUrl,
        appOrgName,
        footerOrgName,
        footerMode
      });
    } else {
      const { buffer, filename } = await generateCashVoucherXlsxBuffer({
        tx,
        issuedByName: this.issuedByName.trim() || tx.issuedByName,
        approvedByName: this.approvedByName.trim() || tx.approvedByName,
        isEn,
        numberFormatMode,
        appOrgName
      });
      downloadXlsxFile(buffer, filename);
    }
  }

  public async openFullLinksWorkbench(): Promise<void> {
    if (this.isNew || !this.transaction) return;
    if (this.embeddedMode) {
      this.openLinksRequested.emit(this.transaction);
    } else {
      await this.modalCtrl.dismiss({ openLinksForTx: this.transaction }, 'openLinks');
    }
  }

  public dismiss(): void {
    this.uploadTracker.cleanupAll();
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      void this.modalCtrl.dismiss();
    }
  }
}
