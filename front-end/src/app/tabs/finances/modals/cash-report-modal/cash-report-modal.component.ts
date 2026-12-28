import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  BankTransactionRecord,
  isCashTransaction,
  validateCashDeskLedgerInvariants
} from '@models/cashflow-transaction.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import {
  CASH_DENOMINATIONS_PLN,
  CashDenominationCountItem,
  computeCashDeskLedgerRowsForPeriod,
  exportCashCountProtocolToPdf,
  exportCashReportToPdf,
  generateCashCountProtocolXlsxBuffer,
  generateCashReportXlsxBuffer,
  suggestCashDenominationsForAmount
} from '../../utils/cash-desk-documents-export.util';
import { downloadXlsxFile } from '../../subtabs/budget/budget-xlsx-export.util';

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

@Component({
  selector: 'app-cash-report-modal',
  templateUrl: './cash-report-modal.component.html',
  styleUrls: ['./cash-report-modal.component.scss']
})
export class CashReportModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() year: number = new Date().getFullYear();
  @Input() cashTransactions?: BankTransactionRecord[];
  @Input() openingCashBalancePln?: number;
  @Input() canExport: boolean = true;
  @Input() initialMode: 'REPORT' | 'PROTOCOL' = 'REPORT';

  public mode: 'REPORT' | 'PROTOCOL' = 'REPORT';
  public loading: boolean = true;
  public exporting: boolean = false;

  public yearCashTxs: BankTransactionRecord[] = [];
  public openingCash: number = 0;
  public yearEndingCash: number = 0;
  public activeMonthNumbers: number[] = [];
  public selectedQuickPeriod: 'FULL_YEAR' | number | null = null;

  // RK fields
  public rkNumber: string = '';
  public dateFrom: string = '';
  public dateTo: string = '';
  public preparedByName: string = '';
  public approvedByName: string = '';

  // Protocol 31.12 fields
  public countDate: string = '';
  public counts: CashDenominationCountItem[] = [];
  public commissionMembers: string[] = [];

  async ngOnInit(): Promise<void> {
    this.mode = this.initialMode || 'REPORT';
    this.loading = true;
    try {
      const [loadedTxs, loadedBudget] = await Promise.all([
        this.cashTransactions
          ? Promise.resolve(this.cashTransactions)
          : this.financesService.getTransactions(this.year, { accountType: 'CASH' }).catch(() => []),
        this.openingCashBalancePln !== undefined
          ? Promise.resolve(null)
          : this.financesService.getBudget(this.year, { skipExecution: true }).catch(() => null)
      ]);

      this.yearCashTxs = (loadedTxs || []).filter((t) => isCashTransaction(t));
      this.openingCash =
        this.openingCashBalancePln !== undefined
          ? round2(this.openingCashBalancePln)
          : round2(loadedBudget?.openingBalances?.cashDeskPln || 0);

      const val = validateCashDeskLedgerInvariants({
        year: this.year,
        openingCashBalancePln: this.openingCash,
        transactions: this.yearCashTxs
      });
      this.yearEndingCash = val.endingBalance;

      const monthSet = new Set<number>();
      for (const tx of this.yearCashTxs) {
        const iso = (tx.operationDate || tx.bookingDate || '').substring(0, 10);
        if (iso.startsWith(`${this.year}-`) && iso.length >= 7) {
          const m = Number(iso.substring(5, 7));
          if (m >= 1 && m <= 12) monthSet.add(m);
        }
      }
      this.activeMonthNumbers = Array.from(monthSet).sort((a, b) => a - b);

      this.initDefaultPeriod();
      const currentUserDisplay = [this.app.currentUser?.firstName, this.app.currentUser?.lastName]
        .filter(Boolean)
        .join(' ')
        .trim();
      this.preparedByName = currentUserDisplay;
      const today = new Date();
      if (today.getFullYear() === this.year) {
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        this.countDate = `${this.year}-${mm}-${dd}`;
      } else {
        this.countDate = `${this.year}-12-31`;
      }
      this.resetDenominationsToEndingBalance();
      this.commissionMembers = [currentUserDisplay, ''];
    } finally {
      this.loading = false;
    }
  }

  private initDefaultPeriod(): void {
    const now = new Date();
    const fallbackMonth = now.getFullYear() === this.year ? now.getMonth() + 1 : 12;
    const targetMonth =
      this.activeMonthNumbers.length > 0
        ? this.activeMonthNumbers.includes(fallbackMonth)
          ? fallbackMonth
          : this.activeMonthNumbers[this.activeMonthNumbers.length - 1]
        : fallbackMonth;
    this.setMonthPeriod(targetMonth);
  }

  public monthHasOps(month1to12: number): boolean {
    return this.activeMonthNumbers.includes(month1to12);
  }

  private suggestRkSeqForMonth(month1to12: number): number {
    if (this.activeMonthNumbers.length === 0) return 1;
    const priorActiveCount = this.activeMonthNumbers.filter((m) => m < month1to12).length;
    return priorActiveCount + 1;
  }

  public setMonthPeriod(month1to12: number): void {
    const mm = String(month1to12).padStart(2, '0');
    const lastDay = new Date(this.year, month1to12, 0).getDate();
    this.dateFrom = `${this.year}-${mm}-01`;
    this.dateTo = `${this.year}-${mm}-${String(lastDay).padStart(2, '0')}`;
    this.rkNumber = `RK nr ${this.suggestRkSeqForMonth(month1to12)}/${this.year}`;
    this.selectedQuickPeriod = month1to12;
  }

  public setFullYearPeriod(): void {
    this.dateFrom = `${this.year}-01-01`;
    this.dateTo = `${this.year}-12-31`;
    this.rkNumber = `RK nr 1/${this.year}`;
    this.selectedQuickPeriod = 'FULL_YEAR';
  }

  public onManualDateRangeChange(): void {
    this.selectedQuickPeriod = null;
  }

  public get bookBalanceAtCountDate(): number {
    return computeCashDeskLedgerRowsForPeriod({
      year: this.year,
      openingCashBalancePln: this.openingCash,
      cashTransactions: this.yearCashTxs,
      dateFrom: `${this.year}-01-01`,
      dateTo: this.countDate || `${this.year}-12-31`,
      isEn: this.app.currentLanguage === 'en'
    }).endingBalance;
  }

  public resetDenominationsToEndingBalance(): void {
    const suggested = suggestCashDenominationsForAmount(this.bookBalanceAtCountDate);
    const map = new Map<number, number>();
    for (const s of suggested) {
      map.set(Math.round(s.nominal * 100), s.quantity);
    }
    this.counts = CASH_DENOMINATIONS_PLN.map((nominal) => ({
      nominal,
      quantity: map.get(Math.round(nominal * 100)) || 0
    }));
  }

  public clearDenominations(): void {
    this.counts = CASH_DENOMINATIONS_PLN.map((nominal) => ({
      nominal,
      quantity: 0
    }));
  }

  public get protocolPhysicalTotalPln(): number {
    return round2(
      this.counts.reduce((sum, item) => sum + item.nominal * Math.max(0, Math.floor(Number(item.quantity) || 0)), 0)
    );
  }

  public get protocolVariancePln(): number {
    return round2(this.protocolPhysicalTotalPln - this.bookBalanceAtCountDate);
  }

  public get rkPreview() {
    return computeCashDeskLedgerRowsForPeriod({
      year: this.year,
      openingCashBalancePln: this.openingCash,
      cashTransactions: this.yearCashTxs,
      dateFrom: this.dateFrom || `${this.year}-01-01`,
      dateTo: this.dateTo || `${this.year}-12-31`,
      isEn: this.app.currentLanguage === 'en'
    });
  }

  public addCommissionMember(): void {
    this.commissionMembers = [...this.commissionMembers, ''];
  }

  public removeCommissionMember(idx: number): void {
    if (this.commissionMembers.length <= 1) return;
    this.commissionMembers = this.commissionMembers.filter((_, i) => i !== idx);
  }

  public trackByIdx(index: number): number {
    return index;
  }

  public async exportCashReport(format: 'PDF' | 'XLSX'): Promise<void> {
    if (!this.canExport || this.rkPreview.rows.length === 0 || this.exporting) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (!(await this.app.ensureDocumentExportConfigured(lang))) return;
    this.exporting = true;
    try {
      const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
      const params = {
        year: this.year,
        rkNumber: this.rkNumber.trim() || `RK nr 1/${this.year}`,
        dateFrom: this.dateFrom || `${this.year}-01-01`,
        dateTo: this.dateTo || `${this.year}-12-31`,
        openingCashBalancePln: this.openingCash,
        cashTransactions: this.yearCashTxs,
        preparedByName: this.preparedByName.trim() || undefined,
        approvedByName: this.approvedByName.trim() || undefined,
        isEn,
        numberFormatMode,
        logoUrl: this.app.getOrganisationLogo(),
        appOrgName: this.app.getExportOrganisationWithNip(lang),
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode()
      };

      if (format === 'PDF') {
        exportCashReportToPdf(params);
      } else {
        const { buffer, filename } = await generateCashReportXlsxBuffer(params);
        downloadXlsxFile(buffer, filename);
      }
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exporting = false;
    }
  }

  public async exportProtocol(format: 'PDF' | 'XLSX'): Promise<void> {
    if (!this.canExport || this.exporting) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (!(await this.app.ensureDocumentExportConfigured(lang))) return;
    this.exporting = true;
    try {
      const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
      const params = {
        year: this.year,
        countDate: this.countDate || `${this.year}-12-31`,
        counts: this.counts.map((c) => ({
          nominal: c.nominal,
          quantity: Math.max(0, Math.floor(Number(c.quantity) || 0))
        })),
        commissionMembers: this.commissionMembers.map((m) => m.trim()).filter(Boolean),
        expectedBalancePln: this.bookBalanceAtCountDate,
        isEn,
        numberFormatMode,
        logoUrl: this.app.getOrganisationLogo(),
        appOrgName: this.app.getExportOrganisationWithNip(lang),
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode()
      };

      if (format === 'PDF') {
        exportCashCountProtocolToPdf(params);
      } else {
        const { buffer, filename } = await generateCashCountProtocolXlsxBuffer(params);
        downloadXlsxFile(buffer, filename);
      }
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exporting = false;
    }
  }

  public dismiss(): void {
    void this.modalCtrl.dismiss();
  }
}
