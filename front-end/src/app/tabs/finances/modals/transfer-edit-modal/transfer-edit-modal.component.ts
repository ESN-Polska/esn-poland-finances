import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { InternalTransfer } from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { UniversalCodeOption } from '../../components/code-select/code-select.component';
import { parseLocaleNumber } from '../../../../utils/number-utils';

@Component({
  selector: 'app-transfer-edit-modal',
  templateUrl: './transfer-edit-modal.component.html',
  styleUrls: ['./transfer-edit-modal.component.scss']
})
export class TransferEditModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() transfer?: InternalTransfer;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;

  public isNew: boolean = true;
  public date: string = '';
  public fromBudgetCode: string = '';
  public toBudgetCode: string = '';
  public fromCodeType: 'BUDGET_LINE' | 'SUB_BUDGET' | 'SECTION' | 'OUT_OF_BUDGET' = 'BUDGET_LINE';
  public toCodeType: 'BUDGET_LINE' | 'SUB_BUDGET' | 'SECTION' | 'OUT_OF_BUDGET' = 'BUDGET_LINE';
  public amountInput: string = '';
  public justification: string = '';
  public saving: boolean = false;

  ngOnInit(): void {
    if (this.transfer) {
      this.isNew = false;
      this.date = this.transfer.date || new Date().toISOString().split('T')[0];
      this.fromBudgetCode = this.transfer.fromBudgetCode || '';
      this.toBudgetCode = this.transfer.toBudgetCode || '';
      this.fromCodeType = this.transfer.fromCodeType || 'BUDGET_LINE';
      this.toCodeType = this.transfer.toCodeType || 'BUDGET_LINE';
      this.amountInput = this.formatEditableNumber(this.transfer.amount);
      this.justification = this.transfer.justification || '';
    } else {
      this.isNew = true;
      const now = new Date();
      this.date =
        now.getFullYear() === this.year
          ? now.toISOString().split('T')[0]
          : `${this.year}-01-01`;
    }
  }

  private formatEditableNumber(val: number | undefined): string {
    const num = Number(val) || 0;
    const isPl = (this.app.currentLanguage || 'pl').toLowerCase().startsWith('pl');
    const fixed = num.toFixed(2);
    return isPl ? fixed.replace('.', ',') : fixed;
  }

  public onFromCodeSelected(option: UniversalCodeOption | null): void {
    if (option) {
      this.fromCodeType = option.category;
    }
  }

  public onToCodeSelected(option: UniversalCodeOption | null): void {
    if (option) {
      this.toCodeType = option.category;
    }
  }

  public async save(): Promise<void> {
    if (!this.canEdit || this.saving) return;

    const fromCode = (this.fromBudgetCode || '').trim();
    const toCode = (this.toBudgetCode || '').trim();

    if (!fromCode) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_FROM_REQUIRED');
      return;
    }
    if (!toCode) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_TO_REQUIRED');
      return;
    }
    if (fromCode.toLowerCase() === toCode.toLowerCase()) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_SAME_CODES');
      return;
    }
    if (!this.date) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_DATE_REQUIRED');
      return;
    }

    const parsedAmount = parseLocaleNumber(this.amountInput);
    if (parsedAmount === undefined || parsedAmount <= 0) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_AMOUNT');
      return;
    }

    this.saving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const payload = new InternalTransfer({
        ...(this.transfer || {}),
        id: this.transfer?.id || `tr_${Date.now()}`,
        year: this.transfer?.year || this.year,
        date: this.date,
        fromBudgetCode: fromCode,
        toBudgetCode: toCode,
        fromCodeType: this.fromCodeType,
        toCodeType: this.toCodeType,
        amount: Math.round(parsedAmount * 100) / 100,
        justification: (this.justification || '').trim(),
        approvedBy: this.transfer?.approvedBy || this.app.currentUser?.userId || ''
      });

      const saved = await this.financesService.saveTransfer(payload);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          this.isNew ? 'FINANCES.TRANSFERS.SAVE_SUCCESS' : 'FINANCES.TRANSFERS.EDIT_SUCCESS'
        ),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ savedTransfer: saved }, 'saved');
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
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
      duration: 2800,
      color: 'warning'
    });
    await toast.present();
  }

  public dismiss(): void {
    this.modalCtrl.dismiss();
  }
}
