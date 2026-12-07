import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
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
import { FinancesDrawerEditor, closeModalOnEntityDeleted } from '../../utils/finances-drawer.util';

export interface EditableCapitalizationRow {
  date: string;
  amountInput: string;
  isSettled: boolean;
}

const MAX_SCHEDULE_PERIODS = 366;

@Component({
  selector: 'app-deposit-edit-modal',
  templateUrl: './deposit-edit-modal.component.html',
  styleUrls: ['./deposit-edit-modal.component.scss']
})
export class DepositEditModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() deposit?: TermDeposit;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevDeposit: boolean = false;
  @Input() hasNextDeposit: boolean = false;

  @Output() navigateDeposit = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedDeposit = new EventEmitter<TermDeposit>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  public isNew: boolean = true;
  private initialSnapshot: string = '';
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

  public readonly todayStr: string = new Date().toISOString().split('T')[0];

  ngOnInit(): void {
    this.initFromInputs();
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'deposits' &&
        Boolean(this.deposit?.id) &&
        ev.id === this.deposit!.id
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['deposit'] && !changes['deposit'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    if (this.deposit) {
      this.isNew = false;
      this.bankName = this.deposit.bankName || '';
      this.status = this.deposit.status || 'ACTIVE';
      this.currency = this.deposit.currency === 'EUR' ? 'EUR' : 'PLN';
      this.principalInput = this.formatEditableNumber(this.deposit.principalAmount, 2);
      this.interestRateInput =
        this.deposit.interestRate && this.deposit.interestRate > 0
          ? this.formatEditableNumber(this.deposit.interestRate, 2)
          : '';
      this.capitalizationIntervalUnit =
        this.deposit.capitalizationIntervalUnit ||
        ((this.deposit.capitalizations?.length || 0) > 0 ? 'MONTHS' : 'AT_MATURITY');
      this.capitalizationIntervalValue =
        this.capitalizationIntervalUnit === 'AT_MATURITY'
          ? 3
          : Math.max(1, Math.round(Number(this.deposit.capitalizationIntervalValue) || 3));

      const shouldShowAtMaturityAmt =
        this.status !== 'ACTIVE' ||
        (this.deposit.capitalizedInterest || 0) > 0 ||
        (Boolean(this.deposit.maturityDate) && this.deposit.maturityDate <= this.todayStr);
      this.capitalizedInterestInput = shouldShowAtMaturityAmt
        ? this.formatEditableNumber(this.deposit.capitalizedInterest, 2)
        : '';

      this.startDate = this.deposit.startDate || this.defaultStartDate();
      this.maturityDate = this.deposit.maturityDate || '';
      this.notes = this.deposit.notes || '';
      this.capitalizationRows = (this.deposit.capitalizations || []).map((cap) => {
        const settled = cap.isSettled !== false;
        const hasAmount = (Number(cap.amount) || 0) > 0;
        return {
          date: cap.date || '',
          amountInput: settled || hasAmount ? this.formatEditableNumber(cap.amount, 2) : '',
          isSettled: settled
        };
      });
    } else {
      this.isNew = true;
      this.bankName = '';
      this.status = 'ACTIVE';
      this.currency = 'PLN';
      this.principalInput = '';
      this.interestRateInput = '';
      this.capitalizationIntervalUnit = 'AT_MATURITY';
      this.capitalizationIntervalValue = 3;
      this.capitalizedInterestInput = '';
      this.capitalizationRows = [];
      this.startDate = this.defaultStartDate();
      this.maturityDate = '';
      this.notes = '';
    }
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      bankName: (this.bankName || '').trim(),
      status: this.status,
      currency: this.currency,
      principalInput: (this.principalInput || '').trim(),
      interestRateInput: (this.interestRateInput || '').trim(),
      capitalizationIntervalUnit: this.capitalizationIntervalUnit,
      capitalizationIntervalValue: Number(this.capitalizationIntervalValue) || 3,
      capitalizedInterestInput: (this.capitalizedInterestInput || '').trim(),
      capitalizationRows: (this.capitalizationRows || []).map((r) => ({
        date: r.date || '',
        amountInput: (r.amountInput || '').trim(),
        isSettled: Boolean(r.isSettled)
      })),
      startDate: this.startDate || '',
      maturityDate: this.maturityDate || '',
      notes: (this.notes || '').trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  public get isPeriodic(): boolean {
    return this.capitalizationIntervalUnit !== 'AT_MATURITY';
  }

  public get yearOpeningPrincipal(): number {
    const basePrincipal = parseLocaleNumber(this.principalInput) || 0;
    if (!this.isPeriodic) return basePrincipal;
    let prior = 0;
    for (const row of this.capitalizationRows) {
      if (!row.date || !String(row.amountInput ?? '').trim()) continue;
      const capYear = extractIsoYear(row.date);
      if (capYear && capYear < this.year) {
        prior += parseLocaleNumber(row.amountInput) || 0;
      }
    }
    return Math.round((basePrincipal + prior) * 100) / 100;
  }

  public get hasPriorYearInterest(): boolean {
    const basePrincipal = parseLocaleNumber(this.principalInput) || 0;
    return Math.abs(this.yearOpeningPrincipal - basePrincipal) > 0.005;
  }

  public isSingleCapitalizationRequired(): boolean {
    if (this.isPeriodic) return false;
    if (this.status !== 'ACTIVE') return true;
    return Boolean(this.maturityDate && this.maturityDate <= this.todayStr);
  }

  public isRowAmountRequired(row: EditableCapitalizationRow): boolean {
    return Boolean(row.date && row.date <= this.todayStr);
  }

  public isRowMissingRequiredAmount(row: EditableCapitalizationRow): boolean {
    if (!this.isRowAmountRequired(row)) return false;
    return !String(row.amountInput ?? '').trim();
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

  public onIntervalUnitChange(unit: TermDepositCapitalizationUnit): void {
    this.capitalizationIntervalUnit = unit;
    if (unit !== 'AT_MATURITY' && (!this.capitalizationIntervalValue || this.capitalizationIntervalValue < 1)) {
      this.capitalizationIntervalValue = unit === 'MONTHS' ? 3 : 1;
    }
  }

  public onIntervalValueChange(raw: number | string): void {
    this.capitalizationIntervalValue = Math.max(1, Math.round(Number(raw) || 1));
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

  public async generateDates(): Promise<void> {
    if (!this.canEdit || !this.startDate || !this.isPeriodic) return;

    const intervalVal = Math.max(1, Math.round(Number(this.capitalizationIntervalValue) || 1));
    this.capitalizationIntervalValue = intervalVal;

    const existingByDate = new Map(this.capitalizationRows.map((r) => [r.date, r]));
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

    this.capitalizationRows = dates.map((capDate) => {
      const prev = existingByDate.get(capDate);
      if (prev) return prev;
      return {
        date: capDate,
        amountInput: '',
        isSettled: false
      };
    });

    if (truncated) {
      await this.showWarning('FINANCES.DEPOSITS.WARNING_MAX_PERIODS');
    }
  }

  public addPeriodRow(): void {
    if (!this.canEdit || !this.isPeriodic) return;
    const intervalVal = Math.max(1, Math.round(Number(this.capitalizationIntervalValue) || 1));
    const baseDate =
      this.capitalizationRows.length > 0
        ? this.capitalizationRows[this.capitalizationRows.length - 1].date || this.startDate
        : this.startDate;
    const nextDate = baseDate
      ? this.addIntervalIso(baseDate, intervalVal, this.capitalizationIntervalUnit)
      : '';

    this.capitalizationRows = [
      ...this.capitalizationRows,
      {
        date: nextDate,
        amountInput: '',
        isSettled: false
      }
    ];
  }

  public removePeriodRow(index: number): void {
    if (!this.canEdit) return;
    this.capitalizationRows = this.capitalizationRows.filter((_, i) => i !== index);
  }

  public onRowAmountChange(row: EditableCapitalizationRow, value: string): void {
    row.amountInput = value;
    row.isSettled = Boolean(String(value ?? '').trim());
  }

  public get scheduleTotalInterest(): number {
    return (
      Math.round(
        this.capitalizationRows.reduce((sum, row) => sum + (parseLocaleNumber(row.amountInput) || 0), 0) * 100
      ) / 100
    );
  }

  public get scheduleEnteredCount(): number {
    return this.capitalizationRows.filter((r) => Boolean(String(r.amountInput ?? '').trim())).length;
  }

  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const trimmedName = (this.bankName || '').trim();
    if (!trimmedName) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_NAME');
      return false;
    }

    const parsedPrincipal = parseLocaleNumber(this.principalInput);
    if (parsedPrincipal === undefined || parsedPrincipal <= 0) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_PRINCIPAL');
      return false;
    }

    const parsedRate = this.parseRate(this.interestRateInput);
    if (parsedRate === undefined || parsedRate < 0) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_RATE');
      return false;
    }

    if (!this.startDate) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_START_DATE');
      return false;
    }

    if (this.maturityDate && this.maturityDate < this.startDate) {
      await this.showWarning('FINANCES.DEPOSITS.VALIDATION_DATE_ORDER');
      return false;
    }

    let parsedInterest = 0;
    let serializedCaps: TermDepositCapitalization[] = [];
    let intervalValueToSave: number | undefined = undefined;
    let effectiveRate = parsedRate;

    if (this.isPeriodic) {
      const safeVal = Math.round(Number(this.capitalizationIntervalValue) || 0);
      if (safeVal < 1) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_INTERVAL_VALUE');
        return false;
      }
      intervalValueToSave = safeVal;

      if (this.capitalizationRows.length === 0) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_PERIODS_EMPTY');
        return false;
      }

      for (const row of this.capitalizationRows) {
        if (!row.date) {
          await this.showWarning('FINANCES.DEPOSITS.VALIDATION_PERIOD_DATE');
          return false;
        }
        const rawAmt = String(row.amountInput ?? '').trim();
        if (row.date <= this.todayStr && !rawAmt) {
          await this.showWarning('FINANCES.DEPOSITS.VALIDATION_AMOUNT_REQUIRED_FOR_DATE', { date: row.date });
          return false;
        }

        const rowAmt = rawAmt ? parseLocaleNumber(rawAmt) : 0;
        if (rowAmt === undefined || rowAmt < 0) {
          await this.showWarning('FINANCES.DEPOSITS.VALIDATION_INTEREST');
          return false;
        }
        serializedCaps.push({
          date: row.date,
          amount: rowAmt,
          isSettled: Boolean(rawAmt)
        });
      }

      serializedCaps.sort((a, b) => a.date.localeCompare(b.date));
      parsedInterest =
        Math.round(serializedCaps.reduce((sum, c) => sum + (c.amount || 0), 0) * 100) / 100;
    } else {
      const interestRaw = String(this.capitalizedInterestInput ?? '').trim();
      if (this.isSingleCapitalizationRequired() && !interestRaw) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_SINGLE_AMOUNT_REQUIRED');
        return false;
      }
      const singleInterest = interestRaw ? parseLocaleNumber(interestRaw) : 0;
      if (singleInterest === undefined || singleInterest < 0) {
        await this.showWarning('FINANCES.DEPOSITS.VALIDATION_INTEREST');
        return false;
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
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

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
      const wasNew = this.isNew;
      this.deposit = saved;
      this.isNew = false;
      this.initialSnapshot = this.buildSnapshot();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(wasNew ? 'FINANCES.DEPOSITS.SAVE_SUCCESS' : 'FINANCES.DEPOSITS.EDIT_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
      if (this.embeddedMode) {
        this.savedDeposit.emit(saved);
      } else {
        await this.modalCtrl.dismiss({ savedDeposit: saved }, 'saved');
      }
      return true;
    } catch (err: any) {
      console.error('Failed to save term deposit', err);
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
      duration: 3200,
      color: 'warning'
    });
    await toast.present();
  }

  public async dismiss(): Promise<void> {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
  }
}
