import { Component, Input, OnInit } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  BankAccountCurrency,
  BankAccountType,
  UserSavedBankAccount
} from '@models/user.model';
import {
  detectBankAccountType,
  formatDomesticAccount,
  formatIban,
  formatInternationalIban,
  formatPastedBankAccount,
  formatSwift,
  generateBankAccountId,
  getBankAccountInputMaxLength,
  guardBankAccountBeforeInput,
  isValidAccountHolderName,
  isValidBankAccountNumber,
  isValidSwift
} from '../../utils/bank-utils';

@Component({
  selector: 'app-bank-account-modal',
  templateUrl: './bankAccountModal.component.html',
  styleUrls: ['./bankAccountModal.component.scss']
})
export class BankAccountModalComponent implements OnInit {
  @Input() currency: BankAccountCurrency = 'PLN';
  @Input() account?: UserSavedBankAccount;
  @Input() defaultHolderName = '';
  @Input() isFirstForCurrency = false;
  @Input() existingCountByCurrency: { PLN: number; EUR: number } = { PLN: 0, EUR: 0 };

  public isEditMode = false;
  public selectedCurrency: BankAccountCurrency = 'PLN';
  public accountType: BankAccountType = 'DOMESTIC';
  public label = '';
  public accountHolderName = '';
  public accountHolderAddress = '';
  public iban = '';
  public swiftBic = '';
  public isDefault = false;
  public hasAttemptedSubmit = false;

  constructor(
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService
  ) {}

  public ngOnInit(): void {
    this.isEditMode = Boolean(this.account?.id);
    this.selectedCurrency = this.account?.currency || this.currency || 'PLN';

    if (this.account) {
      this.label = this.account.label || '';
      this.accountHolderName = this.account.accountHolderName || '';
      this.accountHolderAddress = this.account.accountHolderAddress || '';
      this.accountType = detectBankAccountType(
        this.account.iban,
        this.account.swiftBic,
        this.account.accountType
      );
      this.iban = formatIban(this.account.iban || '', this.accountType);
      this.swiftBic = this.accountType === 'INTERNATIONAL' ? (this.account.swiftBic || '') : '';
      this.isDefault = Boolean(this.account.isDefault);
    } else {
      this.accountHolderName = this.defaultHolderName || '';
      this.accountType = 'DOMESTIC';
      this.isDefault = this.isFirstForCurrency || this.existingCountByCurrency[this.selectedCurrency] === 0;
    }
  }

  public get isOnlyAccountForSelectedCurrency(): boolean {
    const count = this.existingCountByCurrency[this.selectedCurrency] || 0;
    if (!this.isEditMode) {
      return count === 0;
    }
    if (this.account?.currency === this.selectedCurrency) {
      return count <= 1;
    }
    return count === 0;
  }

  public setCurrency(curr: BankAccountCurrency): void {
    this.selectedCurrency = curr;
    if (this.isOnlyAccountForSelectedCurrency) {
      this.isDefault = true;
    }
  }

  public setAccountType(type: BankAccountType): void {
    this.accountType = type;
    if (type === 'DOMESTIC') {
      this.swiftBic = '';
    }
    if (this.iban) {
      this.iban = formatIban(this.iban, type);
    }
  }

  public get ibanMaxLength(): number {
    return getBankAccountInputMaxLength(this.accountType);
  }

  public onIbanBeforeInput(event: Event): void {
    guardBankAccountBeforeInput(event, this.accountType);
  }

  public onIbanPaste(event: ClipboardEvent): void {
    const formatted = formatPastedBankAccount(event, this.accountType);
    if (formatted !== null) {
      this.iban = formatted;
    }
  }

  public onIbanInput(event: any): void {
    const raw = event.target?.value || '';
    const formatted =
      this.accountType === 'DOMESTIC'
        ? formatDomesticAccount(raw)
        : formatInternationalIban(raw);
    this.iban = formatted;
    if (event?.target && event.target.value !== formatted) {
      event.target.value = formatted;
    }
  }

  public onSwiftInput(event: any): void {
    const raw = event.target?.value || '';
    const formatted = formatSwift(raw);
    this.swiftBic = formatted;
    if (event?.target && event.target.value !== formatted) {
      event.target.value = formatted;
    }
  }

  public isFieldInvalid(field: 'accountHolderName' | 'iban' | 'swiftBic'): boolean {
    if (!this.hasAttemptedSubmit) return false;
    switch (field) {
      case 'accountHolderName':
        return !isValidAccountHolderName(this.accountHolderName);
      case 'iban':
        return !isValidBankAccountNumber(this.iban, this.accountType);
      case 'swiftBic':
        if (this.accountType !== 'INTERNATIONAL') return false;
        return !isValidSwift(this.swiftBic);
      default:
        return false;
    }
  }

  public close(): void {
    this.modalCtrl.dismiss(null, 'cancel');
  }

  public async save(): Promise<void> {
    this.hasAttemptedSubmit = true;

    const holderInvalid = this.isFieldInvalid('accountHolderName');
    const ibanInvalid = this.isFieldInvalid('iban');
    const swiftInvalid = this.isFieldInvalid('swiftBic');

    if (holderInvalid || ibanInvalid || swiftInvalid) {
      const msgKey = ibanInvalid
        ? this.accountType === 'DOMESTIC'
          ? 'REQUESTS.VALIDATION.INVALID_DOMESTIC_ACCOUNT'
          : 'REQUESTS.VALIDATION.INVALID_IBAN'
        : swiftInvalid
        ? 'REQUESTS.VALIDATION.INVALID_SWIFT'
        : 'REQUESTS.VALIDATION.ACCOUNT_HOLDER_REQUIRED';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(msgKey),
        duration: 3000,
        position: 'bottom',
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const result: UserSavedBankAccount = {
      id: this.account?.id || generateBankAccountId(),
      currency: this.selectedCurrency,
      ...(this.label?.trim() ? { label: this.label.trim().slice(0, 80) } : {}),
      isDefault: this.isOnlyAccountForSelectedCurrency ? true : Boolean(this.isDefault),
      accountType: this.accountType,
      accountHolderName: this.accountHolderName.trim().slice(0, 150),
      ...(this.accountHolderAddress?.trim()
        ? { accountHolderAddress: this.accountHolderAddress.trim().slice(0, 250) }
        : {}),
      iban: this.iban.replace(/\s+/g, '').toUpperCase(),
      ...(this.accountType === 'INTERNATIONAL' && this.swiftBic?.trim()
        ? { swiftBic: this.swiftBic.trim().toUpperCase() }
        : {})
    };

    await this.modalCtrl.dismiss({ account: result }, 'save');
  }
}
