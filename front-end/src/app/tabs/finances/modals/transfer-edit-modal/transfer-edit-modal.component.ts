import { Component, DestroyRef, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { InternalTransfer } from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { UniversalCodeOption } from '../../components/code-select/code-select.component';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import {
  FinancesDrawerEditor,
  closeModalOnEntityDeleted,
  confirmFinancesDrawerContinue,
  isFinancesShortcutTargetActive
} from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-transfer-edit-modal',
  templateUrl: './transfer-edit-modal.component.html',
  styleUrls: ['./transfer-edit-modal.component.scss']
})
export class TransferEditModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private hostElRef = inject(ElementRef<HTMLElement>);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() transfer?: InternalTransfer;
  @Input() duplicateFrom?: InternalTransfer;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevTransfer: boolean = false;
  @Input() hasNextTransfer: boolean = false;

  @Output() navigateTransfer = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedTransfer = new EventEmitter<InternalTransfer>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();
  @Output() duplicateTransfer = new EventEmitter<InternalTransfer>();

  public isNew: boolean = true;
  private initialSnapshot: string = '';
  private lastSavedInModal?: InternalTransfer;
  public date: string = '';
  public fromBudgetCode: string = '';
  public toBudgetCode: string = '';
  public fromCodeType: 'BUDGET_LINE' | 'SUB_BUDGET' | 'SECTION' | 'OUT_OF_BUDGET' = 'BUDGET_LINE';
  public toCodeType: 'BUDGET_LINE' | 'SUB_BUDGET' | 'SECTION' | 'OUT_OF_BUDGET' = 'BUDGET_LINE';
  public amountInput: string = '';
  public justification: string = '';
  public saving: boolean = false;

  ngOnInit(): void {
    this.initFromInputs();
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'transfers' &&
        Boolean(this.transfer?.id) &&
        ev.id === this.transfer!.id
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['transfer'] && !changes['transfer'].firstChange) ||
      (changes['duplicateFrom'] && !changes['duplicateFrom'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    if (this.transfer) {
      this.isNew = false;
      this.date = this.transfer.date || new Date().toISOString().split('T')[0];
      this.fromBudgetCode = this.transfer.fromBudgetCode || '';
      this.toBudgetCode = this.transfer.toBudgetCode || '';
      this.fromCodeType = this.transfer.fromCodeType || 'BUDGET_LINE';
      this.toCodeType = this.transfer.toCodeType || 'BUDGET_LINE';
      this.amountInput = this.formatEditableNumber(this.transfer.amount);
      this.justification = this.transfer.justification || '';
    } else if (this.duplicateFrom) {
      const src = this.duplicateFrom;
      this.isNew = true;
      this.date = src.date || new Date().toISOString().split('T')[0];
      this.fromBudgetCode = src.fromBudgetCode || '';
      this.toBudgetCode = src.toBudgetCode || '';
      this.fromCodeType = src.fromCodeType || 'BUDGET_LINE';
      this.toCodeType = src.toCodeType || 'BUDGET_LINE';
      this.amountInput = this.formatEditableNumber(src.amount);
      this.justification = src.justification || '';
    } else {
      this.isNew = true;
      const now = new Date();
      this.date =
        now.getFullYear() === this.year
          ? now.toISOString().split('T')[0]
          : `${this.year}-01-01`;
      this.fromBudgetCode = '';
      this.toBudgetCode = '';
      this.fromCodeType = 'BUDGET_LINE';
      this.toCodeType = 'BUDGET_LINE';
      this.amountInput = '';
      this.justification = '';
    }
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      date: this.date || '',
      fromBudgetCode: (this.fromBudgetCode || '').trim(),
      toBudgetCode: (this.toBudgetCode || '').trim(),
      amountInput: (this.amountInput || '').trim(),
      justification: (this.justification || '').trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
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

  @HostListener('window:keydown', ['$event'])
  public onModalKeydown(event: KeyboardEvent): void {
    if (this.embeddedMode) return;
    if (event.defaultPrevented || event.repeat) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 'd') return;
    if (this.isNew || !this.canEdit || !this.transfer) return;
    if (!isFinancesShortcutTargetActive(this.hostElRef.nativeElement)) return;

    event.preventDefault();
    if (!this.saving) {
      void this.duplicateInModalMode();
    }
  }

  public onDuplicateShortcut(): void {
    if (this.isNew || !this.canEdit || this.saving || !this.transfer) return;
    if (this.embeddedMode) {
      this.duplicateTransfer.emit(this.transfer);
      return;
    }
    void this.duplicateInModalMode();
  }

  private async duplicateInModalMode(): Promise<void> {
    if (this.isNew || !this.canEdit || this.saving || !this.transfer) return;
    if (this.hasUnsavedChanges()) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, {
        hasUnsavedChanges: () => this.hasUnsavedChanges(),
        saveAndReturn: () => this.saveInternal(false)
      });
      if (!canContinue) return;
    }
    const source = this.transfer;
    if (!source) return;
    this.transfer = undefined;
    this.duplicateFrom = source;
    this.initFromInputs();
  }

  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(dismissOnSave = true): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const fromCode = (this.fromBudgetCode || '').trim();
    const toCode = (this.toBudgetCode || '').trim();

    if (!fromCode) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_FROM_REQUIRED');
      return false;
    }
    if (!toCode) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_TO_REQUIRED');
      return false;
    }
    if (fromCode.toLowerCase() === toCode.toLowerCase()) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_SAME_CODES');
      return false;
    }
    if (!this.date) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_DATE_REQUIRED');
      return false;
    }

    const parsedAmount = parseLocaleNumber(this.amountInput);
    if (parsedAmount === undefined || parsedAmount <= 0) {
      await this.showWarning('FINANCES.TRANSFERS.VALIDATION_AMOUNT');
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
      const wasNew = this.isNew;
      this.transfer = saved;
      this.duplicateFrom = undefined;
      this.isNew = false;
      this.initialSnapshot = this.buildSnapshot();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          wasNew ? 'FINANCES.TRANSFERS.SAVE_SUCCESS' : 'FINANCES.TRANSFERS.EDIT_SUCCESS'
        ),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
      if (this.embeddedMode) {
        this.savedTransfer.emit(saved);
      } else if (dismissOnSave) {
        await this.modalCtrl.dismiss({ savedTransfer: saved }, 'saved');
      } else {
        this.lastSavedInModal = saved;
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

  private async showWarning(key: string): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(key),
      duration: 2800,
      color: 'warning'
    });
    await toast.present();
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else if (this.lastSavedInModal) {
      this.modalCtrl.dismiss({ savedTransfer: this.lastSavedInModal }, 'saved');
    } else {
      this.modalCtrl.dismiss();
    }
  }
}
