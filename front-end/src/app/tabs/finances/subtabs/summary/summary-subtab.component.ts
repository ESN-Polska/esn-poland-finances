import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ToastController, AlertController, LoadingController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { MediaService } from '../../../../common/media.service';
import { AppService } from '../../../../app.service';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import {
  AdvanceRecord,
  GrantRecord,
  MonthlyReconciliationRecord,
  MonthlyReconciliationRow,
  ReconciliationStatus,
  SummaryMonthlyTxAggregate,
  TermDeposit
} from '@models/subledgers.model';
import { AppPermission } from '@models/configurations.model';
import { AnnualBudget } from '@models/annual-budget.model';
import { DocumentRecord } from '@models/accounting-document.model';
import { buildPriorYearOpenItemsReport } from '@models/prior-year-open-items.util';
import { formatLocaleNumber } from '@app/utils/number-utils';
import { exportFinancesTableToCsv, exportFinancesTableToPdf } from '../../utils/finances-table-export.util';
import { BudgetExportLanguage } from '../budget/budget-export.util';
import { CashflowXlsxExportModalComponent } from '../../modals/cashflow-xlsx-export-modal/cashflow-xlsx-export-modal.component';
import { DocumentsZipExportModalComponent } from '../../modals/documents-zip-export-modal/documents-zip-export-modal.component';
import { PriorYearOpenItemsModalComponent } from '../../modals/prior-year-open-items-modal/prior-year-open-items-modal.component';

@Component({
  selector: 'app-summary-subtab',
  templateUrl: './summary-subtab.component.html',
  styleUrls: ['./summary-subtab.component.scss']
})
export class SummarySubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  private navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private loadingCtrl = inject(LoadingController);
  private modalCtrl = inject(ModalController);
  private translate = inject(TranslateService);

  loading: boolean = true;
  readonly skeletonTodoTiles = Array.from({ length: 5 });
  readonly skeletonMonths = Array.from({ length: 6 });
  reconciliationRecord: MonthlyReconciliationRecord | null = null;
  lastImportedBookingDate: string | null = null;
  private cachedMonthlySummary: SummaryMonthlyTxAggregate[] = [];
  cachedBudget: AnnualBudget | null = null;

  needsCodingDocsCount: number = 0;
  overdueDocsCount: number = 0;
  unsettledTxCount: number = 0;
  discrepancyTxCount: number = 0;
  openAdvancesCount: number = 0;
  flaggedDocsCount: number = 0;
  flaggedTxCount: number = 0;
  priorYearOpenItemsCount: number | null = null;

  private loadSeq = 0;
  private priorCountSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  private resolveDefaultExportLanguage(): BudgetExportLanguage {
    const code = (this.app.currentLanguage || this.translate.currentLang || 'pl').toLowerCase();
    return code.startsWith('en') ? 'en' : 'pl';
  }

  ngOnInit(): void {
    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'SUMMARY',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      load: (year, opts) => this.loadReconciliationData(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('SUMMARY');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get canAccessDocuments(): boolean {
    return this.stateService.canAccessSubtab('DOCUMENTS');
  }

  get canAccessTransactions(): boolean {
    return this.stateService.canAccessSubtab('TRANSACTIONS');
  }

  get canAccessAdvances(): boolean {
    return this.stateService.canAccessSubtab('ADVANCES');
  }

  get hasAnyTodoSection(): boolean {
    return (
      this.canAccessDocuments ||
      this.canAccessTransactions ||
      this.canAccessAdvances ||
      this.canShowPriorYearOpenItems
    );
  }

  get allPriorYears(): number[] {
    const activeYr = this.stateService.activeYear;
    return (this.stateService.availableYears || [])
      .filter((y) => y < activeYr)
      .sort((a, b) => b - a);
  }

  get openPriorYears(): number[] {
    const closedMap = this.app.configurations?.financesConfig?.closedYears || {};
    return this.allPriorYears.filter((y) => !closedMap[String(y)]?.isClosed);
  }

  get canShowPriorYearOpenItems(): boolean {
    if (this.allPriorYears.length === 0) return false;
    return (
      this.canAccessAdvances ||
      this.canAccessDocuments ||
      this.stateService.canAccessSubtab('GRANTS') ||
      this.stateService.canAccessSubtab('DEPOSITS')
    );
  }

  async openPriorYearOpenItemsModal(): Promise<void> {
    if (!this.canShowPriorYearOpenItems) return;
    const modal = await this.modalCtrl.create({
      component: PriorYearOpenItemsModalComponent,
      cssClass: 'wideFinancesModal',
      componentProps: {
        activeYear: this.stateService.activeYear,
        openPriorYears: this.openPriorYears,
        allPriorYears: this.allPriorYears
      }
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (!data?.navigated) {
      void this.loadPriorYearOpenItemsCountBackground(this.stateService.activeYear);
    }
  }

  private async loadPriorYearOpenItemsCountBackground(activeYr: number): Promise<void> {
    const seq = ++this.priorCountSeq;
    const openYears = this.openPriorYears;
    if (openYears.length === 0 || !this.canShowPriorYearOpenItems) {
      this.priorYearOpenItemsCount = null;
      return;
    }

    try {
      const canAdv = this.canAccessAdvances;
      const canDocs = this.canAccessDocuments;
      const canGrants = this.stateService.canAccessSubtab('GRANTS');
      const canDeposits = this.stateService.canAccessSubtab('DEPOSITS');

      const advancesByYear: Record<number, AdvanceRecord[]> = {};
      const documentsByYear: Record<number, DocumentRecord[]> = {};

      await Promise.all(
        openYears.map(async (yr) => {
          const [advs, docs] = await Promise.all([
            canAdv ? this.financesService.getAdvances(yr).catch(() => []) : Promise.resolve([]),
            canDocs ? this.financesService.getDocuments(yr, { skipSign: true }).catch(() => []) : Promise.resolve([])
          ]);
          advancesByYear[yr] = advs || [];
          documentsByYear[yr] = docs || [];
        })
      );

      const [grants, deposits] = await Promise.all([
        canGrants
          ? this.financesService.getGrants(activeYr, { includeAllYears: true, skipSign: true }).catch(() => [])
          : Promise.resolve([] as GrantRecord[]),
        canDeposits ? this.financesService.getDeposits(activeYr).catch(() => []) : Promise.resolve([] as TermDeposit[])
      ]);

      if (seq !== this.priorCountSeq || this.stateService.activeYear !== activeYr) return;

      const isGrossMode =
        this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
      const report = buildPriorYearOpenItemsReport({
        activeYear: activeYr,
        sourceYears: openYears,
        advancesByYear,
        documentsByYear,
        grants,
        deposits,
        isGrossMode
      });

      this.priorYearOpenItemsCount =
        (canAdv ? report.advances.length : 0) +
        (canDocs ? report.invoices.length : 0) +
        (canGrants ? report.grants.length : 0) +
        (canDeposits ? report.deposits.length : 0);
    } catch {
      // Fail-open for optional header badge
    }
  }

  openNeedsCodingDocuments(): void {
    if (!this.canAccessDocuments) return;
    this.navService.jumpToFilteredDocuments({ extraFilter: 'NEEDS_CODING' }, this.stateService.activeYear);
  }

  openOverdueDocuments(): void {
    if (!this.canAccessDocuments) return;
    this.navService.jumpToFilteredDocuments({ statusFilter: 'OVERDUE' }, this.stateService.activeYear);
  }

  openUnsettledTransactions(): void {
    if (!this.canAccessTransactions) return;
    const cashOnly = this.stateService.canAccessCashDesk && !this.stateService.canAccessBankTransactions;
    this.navService.jumpToFilteredTransactions(
      { settlementFilter: 'UNSETTLED', ...(cashOnly ? { accountFilter: 'CASH' } : {}) },
      this.stateService.activeYear
    );
  }

  openDiscrepancyTransactions(event?: Event): void {
    if (event) event.stopPropagation();
    if (!this.canAccessTransactions) return;
    const cashOnly = this.stateService.canAccessCashDesk && !this.stateService.canAccessBankTransactions;
    this.navService.jumpToFilteredTransactions(
      { settlementFilter: 'DISCREPANCY', ...(cashOnly ? { accountFilter: 'CASH' } : {}) },
      this.stateService.activeYear
    );
  }

  openUnsettledAdvances(): void {
    if (!this.canAccessAdvances) return;
    this.navService.jumpToFilteredAdvances({ statusFilter: 'UNSETTLED' }, this.stateService.activeYear);
  }

  openFlaggedDocuments(): void {
    if (!this.canAccessDocuments) return;
    this.navService.jumpToFilteredDocuments({ flaggedOnly: true }, this.stateService.activeYear);
  }

  openFlaggedTransactions(): void {
    if (!this.canAccessTransactions) return;
    const cashOnly = this.stateService.canAccessCashDesk && !this.stateService.canAccessBankTransactions;
    this.navService.jumpToFilteredTransactions(
      { flaggedOnly: true, ...(cashOnly ? { accountFilter: 'CASH' } : {}) },
      this.stateService.activeYear
    );
  }

  async loadReconciliationData(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('SUMMARY');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
      this.priorYearOpenItemsCount = null;
    }
    try {
      const [records, budget, counters] = await Promise.all([
        this.financesService.getReconciliations(year),
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null),
        this.financesService.getSummaryCounters(year).catch(() => null)
      ]);

      if (seq !== this.loadSeq) return;
      this.keepAliveSync?.markLoaded(year, epochSnapshot);

      this.cachedBudget = budget || null;
      this.cachedMonthlySummary = counters?.monthlyTxSummary || [];
      this.needsCodingDocsCount = this.canAccessDocuments ? (counters?.needsCodingDocsCount || 0) : 0;
      this.overdueDocsCount = this.canAccessDocuments ? (counters?.overdueDocsCount || 0) : 0;
      this.flaggedDocsCount = this.canAccessDocuments ? (counters?.flaggedDocsCount || 0) : 0;
      this.unsettledTxCount = this.canAccessTransactions ? (counters?.unsettledTxCount || 0) : 0;
      this.discrepancyTxCount = this.canAccessTransactions ? (counters?.discrepancyTxCount || 0) : 0;
      this.flaggedTxCount = this.canAccessTransactions ? (counters?.flaggedTxCount || 0) : 0;
      this.openAdvancesCount = this.canAccessAdvances ? (counters?.openAdvancesCount || 0) : 0;

      if (records && records.length > 0) {
        const sorted = [...records].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
        this.reconciliationRecord = sorted[0];
      } else {
        this.reconciliationRecord = new MonthlyReconciliationRecord({ year, id: `reconciliation_${year}` });
      }

      this.lastImportedBookingDate =
        counters?.lastImportedBookingDate || this.reconciliationRecord.lastImportedBookingDate || null;

      // Calculate monthly inflows, outflows, and system expected closing from backend monthly aggregates
      this.recalculateReconciliation(this.reconciliationRecord, this.cachedMonthlySummary, this.cachedBudget);
      void this.loadPriorYearOpenItemsCountBackground(year);
    } catch (err: any) {
      console.error('Failed to load reconciliations', err);
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        this.stateService.notifyContentRendered('SUMMARY', year);
      }
    }
  }

  private recalculateReconciliation(
    record: MonthlyReconciliationRecord,
    monthlySummary: SummaryMonthlyTxAggregate[],
    budget?: AnnualBudget | null
  ): void {
    const summaryByMonth = new Map<number, SummaryMonthlyTxAggregate>();
    for (const s of monthlySummary || []) {
      if (s && s.month) {
        summaryByMonth.set(Number(s.month), s);
      }
    }

    const budgetStartPln =
      budget?.openingBalances?.bankPlnStartingBalance ||
      budget?.openingBalances?.bankPln ||
      0;
    const budgetStartEur =
      budget?.openingBalances?.bankEurStartingBalance ||
      0;

    let lastMonthPlnActual: number | undefined = undefined;
    let lastMonthPlnExpected: number | null = null;
    let lastMonthEurActual: number | undefined = undefined;
    let lastMonthEurExpected: number | null = null;

    for (let m = 1; m <= 12; m++) {
      const row = record.months.find((r) => r.month === m);
      if (!row) continue;

      const agg = summaryByMonth.get(m);

      // 1. PLN Movements
      row.plnInflows = Math.round((Number(agg?.plnInflows) || 0) * 100) / 100;
      row.plnOutflows = Math.round((Number(agg?.plnOutflows) || 0) * 100) / 100;
      row.plnNetBalance = Math.round((row.plnInflows - row.plnOutflows) * 100) / 100;

      if (m === 1) {
        if (budgetStartPln !== 0) {
          row.plnStartingBalance = budgetStartPln;
        } else if (agg?.plnFirstTxOpeningFallback !== undefined && agg?.plnFirstTxOpeningFallback !== null) {
          row.plnStartingBalance = agg.plnFirstTxOpeningFallback;
        } else {
          row.plnStartingBalance = 0;
        }
      } else if (lastMonthPlnActual !== undefined && lastMonthPlnActual !== null) {
        row.plnStartingBalance = lastMonthPlnActual;
      } else if (lastMonthPlnExpected !== null) {
        row.plnStartingBalance = lastMonthPlnExpected;
      } else if (agg?.plnFirstTxOpeningFallback !== undefined && agg?.plnFirstTxOpeningFallback !== null) {
        row.plnStartingBalance = agg.plnFirstTxOpeningFallback;
      } else {
        row.plnStartingBalance = 0;
      }

      row.plnExpectedClosing = Math.round((row.plnStartingBalance + row.plnNetBalance) * 100) / 100;
      lastMonthPlnActual = row.plnActualClosing;
      lastMonthPlnExpected = row.plnExpectedClosing;

      // 2. EUR Movements
      row.eurInflows = Math.round((Number(agg?.eurInflows) || 0) * 100) / 100;
      row.eurOutflows = Math.round((Number(agg?.eurOutflows) || 0) * 100) / 100;
      row.eurNetBalance = Math.round((row.eurInflows - row.eurOutflows) * 100) / 100;

      if (m === 1) {
        if (budgetStartEur !== 0) {
          row.eurStartingBalance = budgetStartEur;
        } else if (agg?.eurFirstTxOpeningFallback !== undefined && agg?.eurFirstTxOpeningFallback !== null) {
          row.eurStartingBalance = agg.eurFirstTxOpeningFallback;
        } else {
          row.eurStartingBalance = 0;
        }
      } else if (lastMonthEurActual !== undefined && lastMonthEurActual !== null) {
        row.eurStartingBalance = lastMonthEurActual;
      } else if (lastMonthEurExpected !== null) {
        row.eurStartingBalance = lastMonthEurExpected;
      } else if (agg?.eurFirstTxOpeningFallback !== undefined && agg?.eurFirstTxOpeningFallback !== null) {
        row.eurStartingBalance = agg.eurFirstTxOpeningFallback;
      } else {
        row.eurStartingBalance = 0;
      }

      row.eurExpectedClosing = Math.round((row.eurStartingBalance + row.eurNetBalance) * 100) / 100;
      lastMonthEurActual = row.eurActualClosing;
      lastMonthEurExpected = row.eurExpectedClosing;

      // 3. Statuses
      if (row.plnActualClosing !== undefined && row.plnActualClosing !== null) {
        const diff = Math.abs(row.plnActualClosing - row.plnExpectedClosing);
        row.plnStatus = diff < 0.005 ? 'MATCHED' : 'DISCREPANCY';
      } else {
        row.plnStatus = 'NO_DATA';
      }

      if (row.eurActualClosing !== undefined && row.eurActualClosing !== null) {
        const diff = Math.abs(row.eurActualClosing - row.eurExpectedClosing);
        row.eurStatus = diff < 0.005 ? 'MATCHED' : 'DISCREPANCY';
      } else {
        row.eurStatus = 'NO_DATA';
      }
    }
  }

  getTooltipBreakdown(row: MonthlyReconciliationRow, currency: 'PLN' | 'EUR'): string {
    const locale = this.app.numberFormatLocale;
    if (currency === 'PLN') {
      return this.translate.instant('FINANCES.SUMMARY.TOOLTIP_BREAKDOWN', {
        inflows: formatLocaleNumber(row.plnInflows || 0, locale, 2, 2),
        outflows: formatLocaleNumber(row.plnOutflows || 0, locale, 2, 2),
        net: formatLocaleNumber(row.plnNetBalance || 0, locale, 2, 2)
      });
    } else {
      return this.translate.instant('FINANCES.SUMMARY.TOOLTIP_BREAKDOWN_EUR', {
        inflows: formatLocaleNumber(row.eurInflows || 0, locale, 2, 2),
        outflows: formatLocaleNumber(row.eurOutflows || 0, locale, 2, 2),
        net: formatLocaleNumber(row.eurNetBalance || 0, locale, 2, 2)
      });
    }
  }

  get months(): MonthlyReconciliationRow[] {
    return this.reconciliationRecord?.months || [];
  }

  async exportSummary(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('SUMMARY')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.months;
    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const opts = {
      title: `${this.translate.instant('FINANCES.SUMMARY.RECONCILIATION_TITLE')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `summary_reconciliation_${year}`,
      rows,
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('FINANCES.SUMMARY.COL_MONTH'), value: (m: MonthlyReconciliationRow) => (isEn ? m.monthName.en : m.monthName.pl) || m.monthName.pl },
        { header: `PLN ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_INFLOWS')}`, value: (m: MonthlyReconciliationRow) => Number(m.plnInflows) || 0, currency: 'PLN', isNumeric: true },
        { header: `PLN ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_OUTFLOWS')}`, value: (m: MonthlyReconciliationRow) => Number(m.plnOutflows) || 0, currency: 'PLN', isNumeric: true },
        { header: `PLN ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_BALANCE')}`, value: (m: MonthlyReconciliationRow) => Number(m.plnNetBalance) || 0, currency: 'PLN', forceSign: true, isNumeric: true },
        { header: `PLN ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_EXPECTED')}`, value: (m: MonthlyReconciliationRow) => Number(m.plnExpectedClosing) || 0, currency: 'PLN', isNumeric: true },
        { header: `PLN ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_ACTUAL')}`, value: (m: MonthlyReconciliationRow) => (m.plnActualClosing !== undefined ? Number(m.plnActualClosing) : ''), currency: 'PLN', isNumeric: true },
        { header: `EUR ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_INFLOWS')}`, value: (m: MonthlyReconciliationRow) => Number(m.eurInflows) || 0, currency: 'EUR', isNumeric: true },
        { header: `EUR ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_OUTFLOWS')}`, value: (m: MonthlyReconciliationRow) => Number(m.eurOutflows) || 0, currency: 'EUR', isNumeric: true },
        { header: `EUR ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_BALANCE')}`, value: (m: MonthlyReconciliationRow) => Number(m.eurNetBalance) || 0, currency: 'EUR', forceSign: true, isNumeric: true },
        { header: `EUR ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_EXPECTED')}`, value: (m: MonthlyReconciliationRow) => Number(m.eurExpectedClosing) || 0, currency: 'EUR', isNumeric: true },
        { header: `EUR ${this.translate.instant('FINANCES.SUMMARY.SUBCOL_ACTUAL')}`, value: (m: MonthlyReconciliationRow) => (m.eurActualClosing !== undefined ? Number(m.eurActualClosing) : ''), currency: 'EUR', isNumeric: true },
        { header: this.translate.instant('FINANCES.SUMMARY.COL_NOTES'), value: (m: MonthlyReconciliationRow) => m.comment || '' }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }

  getStatusBadgeClass(status: ReconciliationStatus): string {
    switch (status) {
      case 'MATCHED':
        return 'statusMatched';
      case 'DISCREPANCY':
        return 'statusDiscrepancy';
      default:
        return 'statusMissing';
    }
  }

  getStatusLabel(status: ReconciliationStatus): string {
    switch (status) {
      case 'MATCHED':
        return this.translate.instant('FINANCES.SUMMARY.STATUS_MATCHED');
      case 'DISCREPANCY':
        return this.translate.instant('FINANCES.SUMMARY.STATUS_DISCREPANCY');
      default:
        return this.translate.instant('FINANCES.SUMMARY.STATUS_NO_DATA');
    }
  }

  async editMonthBalances(row: MonthlyReconciliationRow): Promise<void> {
    if (!this.canEdit || this.isArchived || !this.reconciliationRecord) return;

    const monthLabel = (this.app.currentLanguage === 'en' ? row.monthName.en : row.monthName.pl) || row.monthName.pl || row.monthName.en;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.SUMMARY.EDIT_MODAL_TITLE', { month: monthLabel, year: this.reconciliationRecord.year }),
      subHeader: this.translate.instant('FINANCES.SUMMARY.EDIT_MODAL_SUBTITLE'),
      inputs: [
        {
          name: 'plnActual',
          type: 'number',
          placeholder: this.translate.instant('FINANCES.SUMMARY.PLN_CLOSING_PH'),
          value: row.plnActualClosing !== undefined ? row.plnActualClosing : ''
        },
        {
          name: 'eurActual',
          type: 'number',
          placeholder: this.translate.instant('FINANCES.SUMMARY.EUR_CLOSING_PH'),
          value: row.eurActualClosing !== undefined ? row.eurActualClosing : ''
        },
        {
          name: 'comment',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.SUMMARY.NOTES_PH'),
          value: row.comment || ''
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data) => {
            const plnVal = data.plnActual !== '' && !isNaN(Number(data.plnActual)) ? Number(data.plnActual) : undefined;
            const eurVal = data.eurActual !== '' && !isNaN(Number(data.eurActual)) ? Number(data.eurActual) : undefined;

            row.plnActualClosing = plnVal;
            row.eurActualClosing = eurVal;
            row.comment = data.comment;

            this.recalculateReconciliation(this.reconciliationRecord!, this.cachedMonthlySummary, this.cachedBudget);

            await this.saveReconciliationRecord();
          }
        }
      ]
    });
    await alert.present();
  }

  async attachStatement(row: MonthlyReconciliationRow, currency: 'PLN' | 'EUR'): Promise<void> {
    if (!this.canEdit || this.isArchived || !this.reconciliationRecord) return;

    const file = await this.triggerFileInput('.pdf,application/pdf');
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SUMMARY.INVALID_PDF'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const loader = await this.loadingCtrl.create({
      message: this.translate.instant('FINANCES.SUMMARY.UPLOADING_STMT')
    });
    await loader.present();

    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      const attachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        url: uploadRes.url,
        fileSize: file.size,
        contentType: file.type || 'application/pdf',
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      };

      if (currency === 'PLN') {
        row.plnStatementAttachment = attachment;
      } else {
        row.eurStatementAttachment = attachment;
      }

      await this.saveReconciliationRecord();

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SUMMARY.UPLOAD_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      console.error('Failed to upload bank statement to platform storage', err);
      const toast = await this.toastCtrl.create({
        message: err.message || this.translate.instant('FINANCES.SUMMARY.UPLOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loader.dismiss();
    }
  }

  async removeStatement(row: MonthlyReconciliationRow, currency: 'PLN' | 'EUR'): Promise<void> {
    if (!this.canEdit || this.isArchived || !this.reconciliationRecord) return;

    const monthLabel = (this.app.currentLanguage === 'en' ? row.monthName.en : row.monthName.pl) || row.monthName.pl || row.monthName.en;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.SUMMARY.DELETE_CONFIRM_TITLE', { currency }),
      message: this.translate.instant('FINANCES.SUMMARY.DELETE_CONFIRM_MSG', { month: monthLabel }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            if (currency === 'PLN') {
              row.plnStatementAttachment = undefined;
            } else {
              row.eurStatementAttachment = undefined;
            }
            await this.saveReconciliationRecord();
          }
        }
      ]
    });
    await alert.present();
  }

  private triggerFileInput(accept: string = '.pdf,application/pdf'): Promise<File | null> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.onchange = () => {
        const file = input.files?.[0] || null;
        resolve(file);
      };
      input.click();
    });
  }

  async saveReconciliationRecord(): Promise<void> {
    if (!this.reconciliationRecord) return;
    try {
      this.reconciliationRecord = await this.financesService.saveReconciliation(this.reconciliationRecord);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SUMMARY.SAVE_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.SUMMARY.SAVE_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    }
  }

  async openCashflowXlsxExportModal(): Promise<void> {
    if (!this.stateService.canExportSubtab('SUMMARY')) return;
    const modal = await this.modalCtrl.create({
      component: CashflowXlsxExportModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        defaultLang: this.resolveDefaultExportLanguage()
      }
    });
    await modal.present();
  }

  async openDocumentsZipExportModal(): Promise<void> {
    if (!this.stateService.canExportSubtab('SUMMARY')) return;
    const modal = await this.modalCtrl.create({
      component: DocumentsZipExportModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        defaultLang: this.resolveDefaultExportLanguage()
      }
    });
    await modal.present();
  }
}
