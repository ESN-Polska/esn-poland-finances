import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { FiscalMonthlyReport, FiscalDailyReport } from '@models/fiscal-report.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { formatLocaleNumber, parseLocaleNumber } from '../../../../utils/number-utils';

@Component({
  selector: 'app-fiscal-daily-report-modal',
  templateUrl: './fiscal-daily-report-modal.component.html',
  styleUrls: ['./fiscal-daily-report-modal.component.scss']
})
export class FiscalDailyReportModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() monthReport!: FiscalMonthlyReport;
  @Input() dailyReport?: FiscalDailyReport;
  @Input() dailyIndex: number = -1;
  @Input() canEdit: boolean = true;

  public isNew: boolean = true;
  public reportNumber: string = '';
  public saleDate: string = '';
  public printDate: string = '';
  public grossInput: string = '';
  public vatInput: string = '';
  public notes: string = '';
  public saving: boolean = false;

  private printDateManuallyEdited: boolean = false;

  ngOnInit(): void {
    if (this.dailyReport) {
      this.isNew = false;
      this.reportNumber = this.dailyReport.reportNumber || this.dailyReport.dailyReportNumber || '';
      this.saleDate = this.dailyReport.saleDate || this.dailyReport.printDate || '';
      this.printDate = this.dailyReport.printDate || this.dailyReport.saleDate || '';
      this.printDateManuallyEdited = true;
      this.grossInput = this.formatEditableNumber(this.dailyReport.grossAmount);
      this.vatInput = this.formatEditableNumber(this.dailyReport.vatAmount);
      this.notes = this.dailyReport.notes || '';
    } else {
      this.isNew = true;
      const now = new Date();
      const sameMonthAndYear =
        this.monthReport &&
        now.getFullYear() === this.monthReport.year &&
        now.getMonth() + 1 === this.monthReport.monthNumber;

      this.saleDate = sameMonthAndYear
        ? now.toISOString().split('T')[0]
        : `${this.monthReport.year}-${String(this.monthReport.monthNumber).padStart(2, '0')}-01`;
      this.printDate = this.saleDate;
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

  get computedNetAmount(): number {
    const gross = this.parsePreviewAmount(this.grossInput) ?? 0;
    const vat = this.parsePreviewAmount(this.vatInput) ?? 0;
    return Math.round((gross - vat) * 100) / 100;
  }

  get formattedNetPreview(): string {
    return formatLocaleNumber(this.computedNetAmount, this.app.currentLanguage || 'pl', 2, 2);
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
    if (!this.canEdit || this.saving) return;

    const trimmedNo = this.reportNumber.trim();
    if (!trimmedNo) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_REPORT_NO');
      return;
    }

    if (!this.saleDate) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_SALE_DATE');
      return;
    }

    const gross = parseLocaleNumber(this.grossInput);
    if (gross === undefined) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_GROSS');
      return;
    }

    const vatTrimmed = (this.vatInput || '').trim();
    const vat = vatTrimmed === '' ? 0 : parseLocaleNumber(vatTrimmed);
    if (vat === undefined) {
      await this.showWarning('FINANCES.FISCAL.VALIDATION_VAT');
      return;
    }

    const net = Math.round((gross - vat) * 100) / 100;

    this.saving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const updatedDaily: FiscalDailyReport = {
        ...(this.dailyReport || {}),
        id: this.dailyReport?.id || `daily_${Date.now()}`,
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

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(this.isNew ? 'FINANCES.FISCAL.ADD_SUCCESS' : 'FINANCES.FISCAL.EDIT_SUCCESS'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ savedReport }, 'saved');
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
