import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  extractIsoYear,
  TermDeposit,
  TermDepositCapitalization,
  TermDepositCapitalizationUnit
} from '@models/subledgers.model';
import { Currency } from '@models/financial-request.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { parseLocaleNumber } from '../../../../utils/number-utils';

export interface EditableCapitalizationRow {
  date: string;
  ratePctInput: string;
  amountInput: string;
  isSettled: boolean;
}

const MAX_SCHEDULE_PERIODS = 366;

@Component({
  selector: 'app-deposit-edit-modal',
  templateUrl: './deposit-edit-modal.component.html',
  styleUrls: ['./deposit-edit-modal.component.scss']
})
export class DepositEditModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() deposit?: TermDeposit;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;

  public isNew: boolean = true;
  public bankName: string = '';
  public status: 'ACTIVE' | 'CLOSED' | 'MATURED' | 'BROKEN' = 'ACTIVE';
  public currency: Currency = 'PLN';
  public principalInput: string = '';
  public interestRateInput: string = '';
  public capitalizationIntervalUnit: TermDepositCapitalizationUnit = 'AT_MATURITY';
  public capitalizationIntervalValue: number = 3;
  public capitalizedInterestInput: string = '';
  public capitalizationRows: EditableCapitalizationRow[] = [];
  public startDate: string = '';
  public maturityDate: string = '';
  public notes: string = '';
  public saving: boolean = false;

  private lastDefaultRateStr: string = '';

  ngOnInit(): void {
    if (this.deposit) {
      this.isNew = false;
      this.bankName = this.deposit.bankName || '';
      this.status = this.deposit.status || 'ACTIVE';
      this.currency = this.deposit.currency === 'EUR' ? 'EUR' : 'PLN';
      this.principalInput = this.formatEditableNumber(this.deposit.principalAmount, 2);
      this.interestRateInput = this.formatEditableNumber(this.deposit.interestRate, 2);
      this.lastDefaultRateStr = this.interestRateInput;
      this.capitalizationIntervalUnit =
        this.deposit.capitalizationIntervalUnit ||
        ((this.deposit.capitalizations?.length || 0) > 0 ? 'MONTHS' : 'AT_MATURITY');
      this.capitalizationIntervalValue =
        this.capitalizationIntervalUnit === 'AT_MATURITY'
          ? 3
          : Math.max(1, Math.round(Number(this.deposit.capitalizationIntervalValue) || 3));
      this.capitalizedInterestInput = this.formatEditableNumber(this.deposit.capitalizedInterest, 2);
      this.startDate = this.deposit.startDate || this.defaultStartDate();
      this.maturityDate = this.deposit.maturityDate || '';
      this.notes = this.deposit.notes || '';
      this.capitalizationRows = (this.deposit.capitalizations || []).map((cap) => ({
        date: cap.date || '',
        ratePctInput: this.formatEditableNumber(cap.ratePct ?? this.deposit?.interestRate ?? 0, 2),
        amountInput: this.formatEditableNumber(cap.amount, 2),
        isSettled: cap.isSettled !== false
      }));
    } else {
      this.isNew = true;
      this.startDate = this.defaultStartDate();
      this.capitalizedInterestInput = this.formatEditableNumber(0, 2);
      this.lastDefaultRateStr = '';
    }
  }

  public get isPeriodic(): boolean {
    return this.capitalizationIntervalUnit !== 'AT_MATURITY';
  }

  private defaultStartDate(): string {
    const now = new Date();
    return now.getFullYear() === this.year
      ? now.toISOString().split('T')[0]
      : `${this.year}-01-01`;
  }

  private formatEditableNumber(val: number | undefined, decimals: number = 2): string {
    const num = Number(val) || 0;
    const isPl = (this.app.currentLanguage || 'pl').toLowerCase().startsWith('pl');
    const fixed = num.toFixed(decimals);
    return isPl ? fixed.replace('.', ',') : fixed;
  }

  private parseRate(raw: string): number | undefined {
    const trimmed = String(raw ?? '').trim().replace(/[\s\u00a0%]/g, '').replace(',', '.');
    if (!trimmed) return 0;
    if (!/^\d+(\.\d{1,4})?$/.test(trimmed)) return undefined;
    const num = parseFloat(trimmed);
    return isNaN(num) || !isFinite(num) ? undefined : num;
  }

  private addMonthsIso(dateStr: string, months: number): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    if (!match) return dateStr;
    const year = Number(match[1]);
    const monthIdx = Number(match[2]) - 1 + months;
    const day = Number(match[3]);
    const targetYear = year + Math.floor(monthIdx / 12);
    const targetMonth = ((monthIdx % 12) + 12) % 12;
    const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const clampedDay = Math.min(day, lastDay);
    return `${String(targetYear).padStart(4, '0')}-${String(targetMonth + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
  }

  private addDaysIso(dateStr: string, days: number): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    if (!match) return dateStr;
    const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
    return utc.toISOString().split('T')[0];
  }

  public addIntervalIso(
    dateStr: string,
    value: number,
    unit: TermDepositCapitalizationUnit
  ): string {
    const safeVal = Math.max(1, Math.round(Number(value) || 1));
    switch (unit) {
      case 'DAYS':
        return this.addDaysIso(dateStr, safeVal);
      case 'WEEKS':
        return this.addDaysIso(dateStr, safeVal * 7);
      case 'MONTHS':
        return this.addMonthsIso(dateStr, safeVal);
      case 'YEARS':
        return this.addMonthsIso(dateStr, safeVal * 12);
      default:
        return dateStr;
    }
  }

  private diffDaysIso(fromStr: string, toStr: string): number {
    const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromStr);
    const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toStr);
    if (!a || !b) return 90;
    const msA = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
    const msB = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
    return Math.max(0, Math.round((msB - msA) / 86400000));
  }

  public setMaturityMonths(months: number): void {
    if (!this.canEdit || !this.startDate) return;
    this.maturityDate = this.addMonthsIso(this.startDate, months);
    if (this.isPeriodic && !this.hasManuallyEditedRows()) {
      this.generateSchedule(false);
    }
  }

  public onDefaultRateChange(nextVal: string): void {
    const prevVal = this.lastDefaultRateStr;
    this.interestRateInput = nextVal;
    this.lastDefaultRateStr = nextVal;

    if (this.isPeriodic && this.capitalizationRows.length > 0) {
      for (const row of this.capitalizationRows) {
        if (!row.ratePctInput || row.ratePctInput === prevVal || row.ratePctInput === '0,00' || row.ratePctInput === '0.00') {
          row.ratePctInput = nextVal;
        }
      }
    }
  }

  public applyCapitalizationPreset(unit: TermDepositCapitalizationUnit, value?: number): void {
    if (!this.canEdit) return;
    this.capitalizationIntervalUnit = unit;
    if (unit !== 'AT_MATURITY' && value) {
      this.capitalizationIntervalValue = value;
    }
    if (this.isPeriodic && this.startDate && !this.hasManuallyEditedRows()) {
      this.generateSchedule(false);
    }
  }

  public isPresetActive(unit: TermDepositCapitalizationUnit, value?: number): boolean {
    if (this.capitalizationIntervalUnit !== unit) return false;
    if (unit === 'AT_MATURITY') return true;
    return this.capitalizationIntervalValue === value;
  }

  public onIntervalUnitChange(unit: TermDepositCapitalizationUnit): void {
    this.capitalizationIntervalUnit = unit;
    if (unit !== 'AT_MATURITY') {
      if (!this.capitalizationIntervalValue || this.capitalizationIntervalValue < 1) {
        this.capitalizationIntervalValue = unit === 'MONTHS' ? 3 : 1;
      }
      if (this.startDate && !this.hasManuallyEditedRows()) {
        this.generateSchedule(false);
      }
    }
  }

  public onIntervalValueChange(raw: number | string): void {
    const parsed = Math.max(1, Math.round(Number(raw) || 1));
    this.capitalizationIntervalValue = parsed;
    if (this.isPeriodic && this.startDate && !this.hasManuallyEditedRows()) {
      this.generateSchedule(false);
    }
  }

  private hasManuallyEditedRows(): boolean {
    return this.capitalizationRows.some((r) => (parseLocaleNumber(r.amountInput) || 0) > 0);
  }

  private estimateRowAmount(ratePct: number): number {
    const principal = parseLocaleNumber(this.principalInput) || 0;
    if (principal <= 0 || ratePct <= 0) return 0;
    return Math.round(principal * (ratePct / 100) * 100) / 100;
  }

  public recalculateRowInterest(index: number): void {
    if (!this.canEdit) return;
    const row = this.capitalizationRows[index];
    if (!row) return;
    const rate = this.parseRate(row.ratePctInput) ?? this.parseRate(this.interestRateInput) ?? 0;
    const estimated = this.estimateRowAmount(rate);
    row.amountInput = this.formatEditableNumber(estimated, 2);
  }

  private getDefaultPeriodCount(value: number, unit: TermDepositCapitalizationUnit): number {
    switch (unit) {
      case 'DAYS':
        return value === 1 ? 30 : Math.max(2, Math.min(12, Math.round(90 / value)));
      case 'WEEKS':
        return Math.max(2, Math.min(16, Math.round(12 / value)));
      case 'MONTHS':
        return Math.max(1, Math.min(24, Math.round(12 / value)));
      case 'YEARS':
        return Math.max(1, Math.min(10, Math.round(3 / value)));
      default:
        return 1;
    }
  }

  public async generateSchedule(preserveExisting: boolean = true): Promise<void> {
    if (!this.canEdit || !this.startDate || !this.isPeriodic) return;

    const intervalVal = Math.max(1, Math.round(Number(this.capitalizationIntervalValue) || 1));
    this.capitalizationIntervalValue = intervalVal;

    const defaultRate = this.parseRate(this.interestRateInput) ?? 0;
    const todayStr = new Date().toISOString().split('T')[0];
    const existingByDate = preserveExisting
      ? new Map(this.capitalizationRows.map((r) => [r.date, r]))
      : new Map<string, EditableCapitalizationRow>();

    const dates: string[] = [];
    let truncated = false;

    if (this.maturityDate && this.maturityDate > this.startDate) {
      let step = 1;
      while (dates.length < MAX_SCHEDULE_PERIODS) {
        const nextDate = this.addIntervalIso(this.startDate, intervalVal * step, this.capitalizationIntervalUnit);
        if (nextDate >= this.maturityDate) {
          dates.push(this.maturityDate);
          break;
        }
        dates.push(nextDate);
        step += 1;
      }
      if (dates.length >= MAX_SCHEDULE_PERIODS && dates[dates.length - 1] < this.maturityDate) {
        truncated = true;
      }
    } else {
      const count = this.getDefaultPeriodCount(intervalVal, this.capitalizationIntervalUnit);
      for (let step = 1; step <= count; step++) {
        dates.push(this.addIntervalIso(this.startDate, intervalVal * step, this.capitalizationIntervalUnit));
      }
    }

    const nextRows: EditableCapitalizationRow[] = [];
    for (let i = 0; i < dates.length; i++) {
      const capDate = dates[i];
      const prev = existingByDate.get(capDate);
      if (prev) {
        nextRows.push(prev);
      } else {
        const estimated = this.estimateRowAmount(defaultRate);
        nextRows.push({
          date: capDate,
          ratePctInput: this.formatEditableNumber(defaultRate, 2),
          amountInput: this.formatEditableNumber(estimated, 2),
          isSettled: capDate <= todayStr
        });
      }
    }

    this.capitalizationRows = nextRows;

    if (truncated) {
      await this.showWarning('FINANCES.DEPOSITS.WARNING_MAX_PERIODS');
    }
  }

  public addPeriodRow(): void {
    if (!this.canEdit || !this.isPeriodic) return;
    const intervalVal = Math.max(1, Math.round(Number(this.capitalizationIntervalValue) || 1));
    const lastRate =
      this.capitalizationRows.length > 0
        ? this.parseRate(this.capitalizationRows[this.capitalizationRows.length - 1].ratePctInput)
        : undefined;
    const defaultRate = lastRate ?? this.parseRate(this.interestRateInput) ?? 0;
    const todayStr = new Date().toISOString().split('T')[0];
    const baseDate =
      this.capitalizationRows.length > 0
        ? this.capitalizationRows[this.capitalizationRows.length - 1].date || this.startDate
        : this.startDate;
    const nextDate = baseDate
      ? this.addIntervalIso(baseDate, intervalVal, this.capitalizationIntervalUnit)
      : '';
    const estimated = nextDate ? this.estimateRowAmount(defaultRate) : 0;

    this.capitalizationRows = [
      ...this.capitalizationRows,
      {
        date: nextDate,
        ratePctInput: this.formatEditableNumber(defaultRate, 2),
        amountInput: this.formatEditableNumber(estimated, 2),
        isSettled: nextDate ? nextDate <= todayStr : false
      }
    ];
  }

  public removePeriodRow(index: number): void {
    if (!this.canEdit) return;
    this.capitalizationRows = this.capitalizationRows.filter((_, i) => i !== index);
  }

  public get scheduleTotalInterest(): number {
    return (
      Math.round(
        this.capitalizationRows.reduce((sum, row) => sum + (parseLocaleNumber(row.amountInput) || 0), 0) * 100
      ) / 100
    );
  }

  public get scheduleSettledCount(): number {
    return this.capitalizationRows.filter((r) => r.isSettled).length;
  }

  public async save(): Promise<void> {
    if (!this.canEdit || this.saving) return;

    const trimmedName = (this.bankName || '').trim();
    if (!trimmedName) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_NAME');
      return;
    }

    const parsedPrincipal = parseLocaleNumber(this.principalInput);
    if (parsedPrincipal === undefined || parsedPrincipal <= 0) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_PRINCIPAL');
      return;
    }

    const parsedRate = this.parseRate(this.interestRateInput);
    if (parsedRate === undefined || parsedRate < 0) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_RATE');
      return;
    }

    if (!this.startDate) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_START_DATE');
      return;
    }

    if (this.maturityDate && this.maturityDate < this.startDate) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_DATE_ORDER');
      return;
    }

    let parsedInterest = 0;
    let serializedCaps: TermDepositCapitalization[] = [];
    let intervalValueToSave: number | undefined = undefined;
    let effectiveRate = parsedRate;

    if (this.isPeriodic) {
      const safeVal = Math.round(Number(this.capitalizationIntervalValue) || 0);
      if (safeVal < 1) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_INTERVAL_VALUE');
        return;
      }
      intervalValueToSave = safeVal;

      if (this.capitalizationRows.length === 0) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_PERIODS_EMPTY');
        return;
      }

      for (const row of this.capitalizationRows) {
        if (!row.date) {
          await this.showWarning('FINANCES.DEPOSITS.VALIDATION_PERIOD_DATE');
          return;
        }
        const rowRate = this.parseRate(row.ratePctInput);
        if (rowRate === undefined || rowRate < 0) {
          await this.showWarning('FINANCES.DEPOSITS.VALIDATION_RATE');
          return;
        }
        const rawAmt = String(row.amountInput ?? '').trim();
        const rowAmt = rawAmt ? parseLocaleNumber(rawAmt) : 0;
        if (rowAmt === undefined || rowAmt < 0) {
          await this.showWarning('FINANCES.DEPOSITS.VALIDATION_INTEREST');
          return;
        }
        serializedCaps.push({
          date: row.date,
          ratePct: rowRate,
          amount: rowAmt,
          isSettled: Boolean(row.isSettled)
        });
      }

      serializedCaps.sort((a, b) => a.date.localeCompare(b.date));
      parsedInterest =
        Math.round(serializedCaps.reduce((sum, c) => sum + (c.amount || 0), 0) * 100) / 100;

      const latestSettled = [...serializedCaps].reverse().find((c) => c.isSettled) || serializedCaps[serializedCaps.length - 1];
      if (latestSettled && Number.isFinite(latestSettled.ratePct)) {
        effectiveRate = Number(latestSettled.ratePct);
      }
    } else {
      const interestRaw = String(this.capitalizedInterestInput ?? '').trim();
      const singleInterest = interestRaw ? parseLocaleNumber(interestRaw) : 0;
      if (singleInterest === undefined || singleInterest < 0) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_INTEREST');
        return;
      }
      parsedInterest = singleInterest;
      serializedCaps = [];
    }

    const originYear = this.deposit?.year || extractIsoYear(this.startDate) || this.year;
    const maturityYear = extractIsoYear(this.maturityDate);
    let endedAtYear: number | undefined = undefined;
    if (this.status !== 'ACTIVE') {
      if (this.deposit?.status && this.deposit.status !== 'ACTIVE' && this.deposit.endedAtYear) {
        endedAtYear = this.deposit.endedAtYear;
      } else {
        endedAtYear = this.status === 'MATURED' && maturityYear ? maturityYear : this.year;
      }
    }

    this.saving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const payload = new TermDeposit({
        ...(this.deposit || {}),
        id: this.deposit?.id || `dep_${Date.now()}`,
        year: originYear,
        endedAtYear,
        bankName: trimmedName,
        depositNumber: '',
        principalAmount: parsedPrincipal,
        currency: this.currency,
        interestRate: effectiveRate,
        capitalizationIntervalUnit: this.capitalizationIntervalUnit,
        capitalizationIntervalValue: intervalValueToSave,
        startDate: this.startDate,
        maturityDate: this.maturityDate || '',
        capitalizedInterest: parsedInterest,
        capitalizations: serializedCaps,
        status: this.status,
        notes: (this.notes || '').trim()
      });

      const saved = await this.financesService.saveDeposit(payload);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(this.isNew ? 'FINANCES.DEPOSITS.SAVE_SUCCESS' : 'FINANCES.DEPOSITS.EDIT_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ savedDeposit: saved }, 'saved');
    } catch (err: any) {
      console.error('Failed to save term deposit', err);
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
      duration: 3000,
      color: 'warning'
    });
    await toast.present();
  }

  public async dismiss(): Promise<void> {
    await this.modalCtrl.dismiss(null, 'cancel');
  }
}
