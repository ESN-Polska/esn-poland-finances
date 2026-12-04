import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DelegationRecord } from '@models/subledgers.model';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FinancesService } from '../../../../services/finances.service';
import { MediaService } from '../../../../common/media.service';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';

@Component({
  selector: 'app-delegation-edit-modal',
  templateUrl: './delegation-edit-modal.component.html',
  styleUrls: ['./delegation-edit-modal.component.scss']
})
export class DelegationEditModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);

  @Input() delegation?: DelegationRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() transactions: BankTransactionRecord[] = [];
  @Input() defaultDiemsBudgetLineCode?: string;

  public isNew: boolean = true;
  public saving: boolean = false;
  public isUploading: boolean = false;

  // Form fields
  public sequenceNumber: string = '';
  public expensesBudgetCode: string = '';
  public diemsBudgetCode: string = '';
  public budgetDefaultDiemsCode: string = '';

  public receivedDate: string = new Date().toISOString().substring(0, 10);
  public settledDate: string = '';

  public recipientName: string = '';
  public recipientRole: string = '';
  public iban: string = '';
  public purpose: string = '';

  public costsAmountInput: string = '';
  public diemAmountInput: string = '';

  public payoutTxId: string = '';
  public linkedTransaction?: BankTransactionRecord;

  public delegationFormAttachment?: DocumentAttachmentItem;
  public notes: string = '';

  async ngOnInit(): Promise<void> {
    this.budgetDefaultDiemsCode = (this.defaultDiemsBudgetLineCode || '').trim();

    if (this.delegation) {
      this.isNew = false;
      this.sequenceNumber = this.delegation.sequenceNumber || '';
      this.expensesBudgetCode = this.delegation.expensesBudgetCode || '';
      this.diemsBudgetCode = this.delegation.diemsBudgetCode || '';
      this.receivedDate = (this.delegation.receivedDate || this.delegation.startDate || '').substring(0, 10);
      this.settledDate = (this.delegation.settledDate || '').substring(0, 10);
      this.recipientName = this.delegation.recipientName || '';
      this.recipientRole = this.delegation.recipientRole || '';
      this.iban = this.delegation.iban || '';
      this.purpose = this.delegation.purpose || this.delegation.destination || '';
      const costs = Number(this.delegation.costsAmount) || 0;
      const diem = Number(this.delegation.diemAmount) || 0;
      this.costsAmountInput = costs > 0 ? this.formatNumberInput(costs) : '';
      this.diemAmountInput = diem > 0 ? this.formatNumberInput(diem) : '';
      this.payoutTxId = this.delegation.payoutTxId || '';
      this.delegationFormAttachment = this.delegation.delegationFormAttachment
        ? { ...this.delegation.delegationFormAttachment }
        : undefined;
      this.notes = this.delegation.notes || '';
    } else {
      this.isNew = true;
      this.receivedDate = new Date().toISOString().substring(0, 10);
      this.diemsBudgetCode = this.budgetDefaultDiemsCode;
    }

    await this.loadPrerequisites();
  }

  private async loadPrerequisites(): Promise<void> {
    const [budget, txs] = await Promise.all([
      !this.budgetDefaultDiemsCode ? this.financesService.getBudget(this.year).catch(() => null) : Promise.resolve(null),
      (!this.transactions || this.transactions.length === 0)
        ? this.financesService.getTransactions(this.year).catch(() => [])
        : Promise.resolve(this.transactions)
    ]);

    if (budget?.diemsBudgetLineCode) {
      this.budgetDefaultDiemsCode = budget.diemsBudgetLineCode.trim();
      if (!this.diemsBudgetCode) {
        this.diemsBudgetCode = this.budgetDefaultDiemsCode;
      }
    }

    if (txs && txs.length > 0) {
      this.transactions = txs;
    }

    if (this.payoutTxId) {
      this.linkedTransaction = this.transactions.find((t) => t.id === this.payoutTxId);
    }
  }

  private formatNumberInput(val: number): string {
    return val.toFixed(2).replace('.', ',');
  }

  public get parsedCostsAmount(): number {
    return parseLocaleNumber(this.costsAmountInput) || 0;
  }

  public get parsedDiemAmount(): number {
    return parseLocaleNumber(this.diemAmountInput) || 0;
  }

  public get totalAmount(): number {
    return Math.round((this.parsedCostsAmount + this.parsedDiemAmount) * 100) / 100;
  }

  public get isDiemsOverridden(): boolean {
    return Boolean(
      this.budgetDefaultDiemsCode &&
      this.diemsBudgetCode &&
      this.diemsBudgetCode.trim().toLowerCase() !== this.budgetDefaultDiemsCode.trim().toLowerCase()
    );
  }

  public resetDiemsToDefault(): void {
    if (!this.canEdit || !this.budgetDefaultDiemsCode) return;
    this.diemsBudgetCode = this.budgetDefaultDiemsCode;
  }

  public async openTransactionPicker(): Promise<void> {
    if (!this.canEdit) return;

    const labelParts = [
      this.sequenceNumber ? `Delegacja ${this.sequenceNumber}` : '',
      this.recipientName.trim()
    ].filter(Boolean);

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.transactions,
        year: this.year,
        alreadyLinkedIds: this.payoutTxId ? [this.payoutTxId] : [],
        documentType: 'COST',
        documentNumber: this.sequenceNumber.trim(),
        documentLabel: labelParts.join(' • ') || this.translate.instant('FINANCES.DELEGATIONS.LINK_TX_TITLE'),
        documentGrossAmount: this.totalAmount,
        remainingToPay: this.totalAmount,
        documentCurrency: 'PLN',
        partyName: this.recipientName.trim(),
        initialDirectionFilter: 'OUTFLOW',
        customTitle: this.translate.instant('FINANCES.DELEGATIONS.LINK_TX_TITLE'),
        customAmountLabel: this.translate.instant('FINANCES.DELEGATIONS.COL_TOTAL')
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      const tx: BankTransactionRecord = data.transaction;
      this.payoutTxId = tx.id;
      this.linkedTransaction = tx;
      if (!this.settledDate && (tx.bookingDate || tx.operationDate)) {
        this.settledDate = (tx.bookingDate || tx.operationDate).substring(0, 10);
      }
    }
  }

  public clearLinkedTransaction(): void {
    if (!this.canEdit) return;
    this.payoutTxId = '';
    this.linkedTransaction = undefined;
  }

  public async onFileSelected(event: any): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;

    this.isUploading = true;
    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.delegationFormAttachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/pdf',
        url: uploadRes.url,
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      };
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
      if (event.target) event.target.value = '';
    }
  }

  public removeAttachment(): void {
    if (!this.canEdit) return;
    this.delegationFormAttachment = undefined;
  }

  public async save(): Promise<void> {
    if (!this.canEdit || this.saving) return;

    const seq = (this.sequenceNumber || '').trim();
    if (!seq || !/^\d{1,2}\/\d{2}\/\d{4}$/.test(seq)) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_NUMBER');
      return;
    }

    const name = (this.recipientName || '').trim();
    if (!name) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_RECIPIENT');
      return;
    }

    const expCode = (this.expensesBudgetCode || '').trim();
    if (!expCode) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_EXPENSE_CODE');
      return;
    }

    const costsVal = this.costsAmountInput.trim() ? parseLocaleNumber(this.costsAmountInput) : 0;
    const diemVal = this.diemAmountInput.trim() ? parseLocaleNumber(this.diemAmountInput) : 0;
    if (costsVal === undefined || diemVal === undefined) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_AMOUNTS');
      return;
    }

    const total = Math.round((costsVal + diemVal) * 100) / 100;

    this.saving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const payload = new DelegationRecord({
        ...(this.delegation || {}),
        year: this.delegation?.year || this.year,
        sequenceNumber: seq,
        expensesBudgetCode: expCode,
        diemsBudgetCode: (this.diemsBudgetCode || '').trim(),
        receivedDate: this.receivedDate || undefined,
        startDate: this.delegation?.startDate || this.receivedDate || undefined,
        settledDate: this.settledDate || undefined,
        recipientName: name,
        recipientRole: (this.recipientRole || '').trim(),
        iban: (this.iban || '').trim(),
        purpose: (this.purpose || '').trim(),
        destination: (this.purpose || '').trim() || this.delegation?.destination || '',
        costsAmount: Math.round(costsVal * 100) / 100,
        diemAmount: Math.round(diemVal * 100) / 100,
        requestedTotalAmount: total,
        totalSettledAmount: total,
        isSplitAssigned: true,
        payoutTxId: this.payoutTxId || '',
        delegationFormAttachment: this.delegationFormAttachment,
        notes: (this.notes || '').trim()
      });

      const saved = await this.financesService.saveDelegation(payload);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(this.isNew ? 'FINANCES.DELEGATIONS.SAVE_SUCCESS' : 'FINANCES.DELEGATIONS.EDIT_SUCCESS'),
        duration: 2400,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ savedDelegation: saved }, 'saved');
    } catch (err: any) {
      console.error('Failed to save delegation', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.saving = false;
      await loading.dismiss();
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
    this.modalCtrl.dismiss(null, 'cancel');
  }
}
