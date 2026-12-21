import { Component, Input, OnInit } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { BankExportSettings, DEFAULT_BANK_EXPORT_SETTINGS } from '@models/configurations.model';
import { AppService } from '@app/app.service';
import {
  BankTransactionItem,
  RequestsService,
  cleanPolishBankAccount
} from '@app/services/requests.service';

@Component({
  selector: 'app-bank-export-modal',
  templateUrl: './bank-export-modal.component.html',
  styleUrls: ['./bank-export-modal.component.scss']
})
export class BankExportModalComponent implements OnInit {
  @Input() transactions: BankTransactionItem[] = [];

  public items: Array<BankTransactionItem & { selected: boolean; originalTitle: string; originalRecipientName: string }> = [];
  public settings: BankExportSettings = { ...DEFAULT_BANK_EXPORT_SETTINGS };
  public senderAccount = '';

  constructor(
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private appService: AppService,
    private requestsService: RequestsService
  ) {}

  ngOnInit(): void {
    const configSettings = this.appService.configurations?.bankExportSettings;
    this.settings = configSettings ? JSON.parse(JSON.stringify(configSettings)) : { ...DEFAULT_BANK_EXPORT_SETTINGS };
    this.senderAccount = this.settings.senderAccountNumber || '';

    this.items = (this.transactions || [])
      .filter(t => t.isDomesticPln)
      .map(t => ({
        ...t,
        selected: true,
        originalTitle: t.title,
        originalRecipientName: t.recipientName || ''
      }));
  }

  get selectedItems(): BankTransactionItem[] {
    return this.items.filter(i => i.selected);
  }

  get selectedTotalAmount(): number {
    return this.selectedItems.reduce((acc, curr) => acc + (curr.amount || 0), 0);
  }

  get isSenderAccountValid(): boolean {
    const clean = cleanPolishBankAccount(this.senderAccount);
    return clean.length === 26;
  }

  get placeholderTag(): string {
    return this.settings?.unresolvedPlaceholderTag?.trim() || 'XX';
  }

  get isPlaceholderDetectionEnabled(): boolean {
    return this.settings?.detectUnresolvedPlaceholders !== false && !!this.placeholderTag;
  }

  get hasUnresolvedPlaceholders(): boolean {
    if (!this.isPlaceholderDetectionEnabled) return false;
    return this.selectedItems.some(i => i.title.includes(this.placeholderTag));
  }

  public isItemPlaceholderUnresolved(title: string): boolean {
    return this.isPlaceholderDetectionEnabled && !!title && title.includes(this.placeholderTag);
  }

  get hasOverlengthTitles(): boolean {
    return this.selectedItems.some(i => i.title.length > 140);
  }

  get hasOverlengthRecipients(): boolean {
    return this.selectedItems.some(i => (i.recipientName || '').length > 105);
  }

  public onSelectAll(event: any): void {
    const checked = event?.detail?.checked ?? true;
    this.items.forEach(i => {
      i.selected = checked;
    });
  }

  public resetRecipientName(item: BankTransactionItem & { originalRecipientName: string }): void {
    item.recipientName = item.originalRecipientName;
  }

  public resetTitle(item: BankTransactionItem & { originalTitle: string }): void {
    item.title = item.originalTitle;
  }

  public close(): void {
    this.modalCtrl.dismiss(null, 'cancel');
  }

  public export(): void {
    if (!this.selectedItems.length) {
      this.showToast('REQUESTS.PAYOUTS.NO_TRANSACTIONS_SELECTED', 'warning');
      return;
    }

    if (!this.isSenderAccountValid) {
      this.showToast('REQUESTS.PAYOUTS.INVALID_SENDER_ACCOUNT', 'danger');
      return;
    }

    if (this.hasOverlengthRecipients) {
      this.showToast('REQUESTS.PAYOUTS.RECIPIENT_TOO_LONG_WARNING', 'warning');
      return;
    }

    if (this.hasOverlengthTitles) {
      this.showToast('REQUESTS.PAYOUTS.TITLE_TOO_LONG_WARNING', 'warning');
      return;
    }

    const currentSettings: BankExportSettings = {
      ...this.settings,
      senderAccountNumber: cleanPolishBankAccount(this.senderAccount)
    };

    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `przelewy-erste-${dateStr}.txt`;

    try {
      this.requestsService.exportToErsteBankTxt(this.selectedItems, currentSettings, filename);
      this.showToast('REQUESTS.PAYOUTS.EXPORT_SUCCESS', 'success');
      this.modalCtrl.dismiss({ exportedCount: this.selectedItems.length }, 'confirm');
    } catch (err: any) {
      this.showToast(err?.message || 'Export failed', 'danger');
    }
  }

  private async showToast(keyOrMsg: string, color: string): Promise<void> {
    const translated = this.translate.instant(keyOrMsg);
    const toast = await this.toastCtrl.create({
      message: translated && translated !== keyOrMsg ? translated : keyOrMsg,
      duration: 3500,
      position: 'bottom',
      color
    });
    await toast.present();
  }
}
