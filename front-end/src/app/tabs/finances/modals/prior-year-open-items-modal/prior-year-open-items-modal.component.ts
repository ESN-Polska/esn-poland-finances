import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  PriorYearActiveDepositItem,
  PriorYearOpenAdvanceItem,
  PriorYearOpenGrantItem,
  PriorYearOpenInvoiceItem,
  PriorYearOpenItemsReport,
  buildPriorYearOpenItemsReport
} from '@models/prior-year-open-items.util';
import { AdvanceRecord, GrantRecord, TermDeposit } from '@models/subledgers.model';
import { DocumentRecord, round2 } from '@models/accounting-document.model';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import {
  exportPriorYearOpenItemsToCsv,
  exportPriorYearOpenItemsToPdf
} from '../../utils/prior-year-open-items-export.util';

export type PriorYearOpenItemsTab = 'ADVANCES' | 'INVOICES' | 'GRANTS_DEPOSITS';
export type PriorYearSortMode = 'DATE_ASC' | 'DATE_DESC' | 'AMOUNT_DESC' | 'AMOUNT_ASC';

export interface YearChipOption {
  year: number | 'ALL';
  count: number;
  isClosed: boolean;
}

export interface CurrencyAmountSummary {
  currency: string;
  amount: number;
}

export interface PriorYearKpiSummary {
  advancesCount: number;
  advancesTotals: CurrencyAmountSummary[];
  costInvoicesCount: number;
  costInvoicesTotals: CurrencyAmountSummary[];
  revenueInvoicesCount: number;
  revenueInvoicesTotals: CurrencyAmountSummary[];
  overdueInvoicesCount: number;
  overdueInvoicesTotals: CurrencyAmountSummary[];
  grantsDepositsCount: number;
}

@Component({
  selector: 'app-prior-year-open-items-modal',
  templateUrl: './prior-year-open-items-modal.component.html',
  styleUrls: ['./prior-year-open-items-modal.component.scss']
})
export class PriorYearOpenItemsModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  public stateService = inject(FinancesStateService);
  private navService = inject(FinancesNavigationService);
  public app = inject(AppService);

  @Input() activeYear: number = new Date().getFullYear();
  @Input() openPriorYears: number[] = [];
  @Input() allPriorYears: number[] = [];

  loading: boolean = true;
  activeTab: PriorYearOpenItemsTab = 'ADVANCES';
  selectedSourceYear: number | 'ALL' = 'ALL';
  includeClosedYears: boolean = false;
  invoiceTypeFilter: 'ALL' | 'COST' | 'REVENUE' | 'OVERDUE' = 'ALL';
  searchQuery: string = '';
  sortBy: PriorYearSortMode = 'DATE_ASC';
  report: PriorYearOpenItemsReport | null = null;

  get canAccessAdvances(): boolean {
    return this.stateService.canAccessSubtab('ADVANCES');
  }

  get canAccessDocuments(): boolean {
    return this.stateService.canAccessSubtab('DOCUMENTS');
  }

  get canAccessGrants(): boolean {
    return this.stateService.canAccessSubtab('GRANTS');
  }

  get canAccessDeposits(): boolean {
    return this.stateService.canAccessSubtab('DEPOSITS');
  }

  get canExportOpenItems(): boolean {
    return (
      ((this.canAccessAdvances && this.stateService.canExportSubtab('ADVANCES')) ||
        (this.canAccessDocuments && this.stateService.canExportSubtab('DOCUMENTS')) ||
        (this.canAccessGrants && this.stateService.canExportSubtab('GRANTS')) ||
        (this.canAccessDeposits && this.stateService.canExportSubtab('DEPOSITS'))) &&
      (!this.report ||
        this.report.advances.length > 0 ||
        this.report.invoices.length > 0 ||
        this.report.grants.length > 0 ||
        this.report.deposits.length > 0)
    );
  }

  isYearClosed(yr: number): boolean {
    return Boolean(this.app.configurations?.financesConfig?.closedYears?.[String(yr)]?.isClosed);
  }

  get effectiveAllPriorYears(): number[] {
    const raw =
      this.allPriorYears && this.allPriorYears.length > 0 ? this.allPriorYears : this.openPriorYears || [];
    return Array.from(new Set(raw))
      .filter((y) => Number.isFinite(y) && y < this.activeYear)
      .sort((a, b) => b - a);
  }

  get effectiveOpenPriorYears(): number[] {
    return this.effectiveAllPriorYears.filter((y) => !this.isYearClosed(y));
  }

  get hasAnyClosedPriorYears(): boolean {
    return this.effectiveAllPriorYears.some((y) => this.isYearClosed(y));
  }

  get targetSourceYears(): number[] {
    return this.includeClosedYears ? this.effectiveAllPriorYears : this.effectiveOpenPriorYears;
  }

  async ngOnInit(): Promise<void> {
    if (!this.canAccessAdvances && this.canAccessDocuments) {
      this.activeTab = 'INVOICES';
    } else if (
      !this.canAccessAdvances &&
      !this.canAccessDocuments &&
      (this.canAccessGrants || this.canAccessDeposits)
    ) {
      this.activeTab = 'GRANTS_DEPOSITS';
    }

    // If all prior years are already closed, default to showing closed years so history is immediately accessible
    if (this.effectiveOpenPriorYears.length === 0 && this.effectiveAllPriorYears.length > 0) {
      this.includeClosedYears = true;
    }

    await this.loadData();
  }

  async onToggleClosedYears(): Promise<void> {
    if (
      this.selectedSourceYear !== 'ALL' &&
      !this.targetSourceYears.includes(this.selectedSourceYear)
    ) {
      this.selectedSourceYear = 'ALL';
    }
    await this.loadData();
  }

  async loadData(forceRefresh: boolean = false): Promise<void> {
    this.loading = true;
    try {
      const years = [...this.targetSourceYears];
      const advancesByYear: Record<number, AdvanceRecord[]> = {};
      const documentsByYear: Record<number, DocumentRecord[]> = {};

      await Promise.all(
        years.map(async (yr) => {
          const [advs, docs] = await Promise.all([
            this.canAccessAdvances
              ? this.financesService.getAdvances(yr, { forceRefresh }).catch(() => [])
              : Promise.resolve([]),
            this.canAccessDocuments
              ? this.financesService.getDocuments(yr, { skipSign: true, forceRefresh }).catch(() => [])
              : Promise.resolve([])
          ]);
          advancesByYear[yr] = advs || [];
          documentsByYear[yr] = docs || [];
        })
      );

      const [grants, deposits] = await Promise.all([
        this.canAccessGrants
          ? this.financesService
              .getGrants(this.activeYear, { includeAllYears: true, skipSign: true, forceRefresh })
              .catch(() => [])
          : Promise.resolve([] as GrantRecord[]),
        this.canAccessDeposits
          ? this.financesService.getDeposits(this.activeYear, { forceRefresh }).catch(() => [])
          : Promise.resolve([] as TermDeposit[])
      ]);

      const isGrossMode =
        this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';

      this.report = buildPriorYearOpenItemsReport({
        activeYear: this.activeYear,
        sourceYears: years,
        advancesByYear,
        documentsByYear,
        grants,
        deposits,
        isGrossMode
      });
    } catch (err) {
      console.error('Failed loading prior year open items', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.loading = false;
    }
  }

  private countForYear(yr: number | 'ALL'): number {
    if (!this.report) return 0;
    const match = (itemYr: number) => yr === 'ALL' || itemYr === yr;
    return (
      (this.canAccessAdvances ? this.report.advances.filter((a) => match(a.year)).length : 0) +
      (this.canAccessDocuments ? this.report.invoices.filter((i) => match(i.year)).length : 0) +
      (this.canAccessGrants ? this.report.grants.filter((g) => match(g.originYear)).length : 0) +
      (this.canAccessDeposits ? this.report.deposits.filter((d) => match(d.originYear)).length : 0)
    );
  }

  get yearChipOptions(): YearChipOption[] {
    const years = this.report?.sourceYears || this.targetSourceYears;
    const chips: YearChipOption[] = [
      { year: 'ALL', count: this.countForYear('ALL'), isClosed: false }
    ];
    for (const yr of years) {
      chips.push({
        year: yr,
        count: this.countForYear(yr),
        isClosed: this.isYearClosed(yr)
      });
    }
    return chips;
  }

  private groupByCurrency<T>(
    items: T[],
    getAmount: (item: T) => number,
    getCurrency: (item: T) => string
  ): CurrencyAmountSummary[] {
    const sums = new Map<string, number>();
    for (const item of items) {
      const curr = (getCurrency(item) || 'PLN').toUpperCase();
      sums.set(curr, round2((sums.get(curr) || 0) + (Number(getAmount(item)) || 0)));
    }
    return Array.from(sums.entries())
      .map(([currency, amount]) => ({ currency, amount }))
      .sort((a, b) => {
        if (a.currency === 'PLN') return -1;
        if (b.currency === 'PLN') return 1;
        if (a.currency === 'EUR') return -1;
        if (b.currency === 'EUR') return 1;
        return a.currency.localeCompare(b.currency);
      });
  }

  get kpiSummary(): PriorYearKpiSummary {
    const yearMatch = (yr: number) => this.selectedSourceYear === 'ALL' || yr === this.selectedSourceYear;
    const advs = this.canAccessAdvances
      ? (this.report?.advances || []).filter((a) => yearMatch(a.year))
      : [];
    const invs = this.canAccessDocuments
      ? (this.report?.invoices || []).filter((i) => yearMatch(i.year))
      : [];
    const costInvs = invs.filter((i) => i.documentType !== 'REVENUE');
    const revInvs = invs.filter((i) => i.documentType === 'REVENUE');
    const overdueInvs = invs.filter((i) => i.isOverdue);
    const grantsCount = this.canAccessGrants
      ? (this.report?.grants || []).filter((g) => yearMatch(g.originYear)).length
      : 0;
    const depositsCount = this.canAccessDeposits
      ? (this.report?.deposits || []).filter((d) => yearMatch(d.originYear)).length
      : 0;

    return {
      advancesCount: advs.length,
      advancesTotals: this.groupByCurrency(advs, (a) => a.remainingBalance, (a) => a.currency),
      costInvoicesCount: costInvs.length,
      costInvoicesTotals: this.groupByCurrency(costInvs, (i) => i.remainingAmount, (i) => i.currency),
      revenueInvoicesCount: revInvs.length,
      revenueInvoicesTotals: this.groupByCurrency(revInvs, (i) => i.remainingAmount, (i) => i.currency),
      overdueInvoicesCount: overdueInvs.length,
      overdueInvoicesTotals: this.groupByCurrency(overdueInvs, (i) => i.remainingAmount, (i) => i.currency),
      grantsDepositsCount: grantsCount + depositsCount
    };
  }

  private matchesSearch(values: Array<string | number | undefined | null>): boolean {
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return true;
    return values.some((v) => String(v ?? '').toLowerCase().includes(q));
  }

  get filteredAdvances(): PriorYearOpenAdvanceItem[] {
    let list = (this.report?.advances || []).filter(
      (a) =>
        (this.selectedSourceYear === 'ALL' || a.year === this.selectedSourceYear) &&
        this.matchesSearch([a.advanceNumber, a.recipientName, a.year, a.currency])
    );

    if (this.sortBy === 'DATE_ASC') {
      list = [...list].sort((a, b) => (a.payoutDate || '9999').localeCompare(b.payoutDate || '9999'));
    } else if (this.sortBy === 'DATE_DESC') {
      list = [...list].sort((a, b) => (b.payoutDate || '').localeCompare(a.payoutDate || ''));
    } else if (this.sortBy === 'AMOUNT_DESC') {
      list = [...list].sort((a, b) => b.remainingBalance - a.remainingBalance);
    } else if (this.sortBy === 'AMOUNT_ASC') {
      list = [...list].sort((a, b) => a.remainingBalance - b.remainingBalance);
    }
    return list;
  }

  get filteredInvoices(): PriorYearOpenInvoiceItem[] {
    let list = (this.report?.invoices || []).filter(
      (inv) =>
        (this.selectedSourceYear === 'ALL' || inv.year === this.selectedSourceYear) &&
        this.matchesSearch([inv.invoiceNumber, inv.counterpartyName, inv.year, inv.currency])
    );

    if (this.invoiceTypeFilter === 'COST') {
      list = list.filter((inv) => inv.documentType !== 'REVENUE');
    } else if (this.invoiceTypeFilter === 'REVENUE') {
      list = list.filter((inv) => inv.documentType === 'REVENUE');
    } else if (this.invoiceTypeFilter === 'OVERDUE') {
      list = list.filter((inv) => inv.isOverdue);
    }

    if (this.sortBy === 'DATE_ASC') {
      list = [...list].sort((a, b) =>
        (a.paymentDeadline || a.issuedOn || '9999').localeCompare(b.paymentDeadline || b.issuedOn || '9999')
      );
    } else if (this.sortBy === 'DATE_DESC') {
      list = [...list].sort((a, b) =>
        (b.paymentDeadline || b.issuedOn || '').localeCompare(a.paymentDeadline || a.issuedOn || '')
      );
    } else if (this.sortBy === 'AMOUNT_DESC') {
      list = [...list].sort((a, b) => b.remainingAmount - a.remainingAmount);
    } else if (this.sortBy === 'AMOUNT_ASC') {
      list = [...list].sort((a, b) => a.remainingAmount - b.remainingAmount);
    }
    return list;
  }

  get filteredGrants(): PriorYearOpenGrantItem[] {
    let list = (this.report?.grants || []).filter(
      (g) =>
        (this.selectedSourceYear === 'ALL' || g.originYear === this.selectedSourceYear) &&
        this.matchesSearch([g.code, g.name, g.originYear, g.currency])
    );

    if (this.sortBy === 'DATE_ASC') {
      list = [...list].sort((a, b) => (a.endDate || a.startDate || '9999').localeCompare(b.endDate || b.startDate || '9999'));
    } else if (this.sortBy === 'DATE_DESC') {
      list = [...list].sort((a, b) => (b.endDate || b.startDate || '').localeCompare(a.endDate || a.startDate || ''));
    } else if (this.sortBy === 'AMOUNT_DESC') {
      list = [...list].sort(
        (a, b) =>
          b.totalGrantPlanned - b.totalFromGrantExecuted - (a.totalGrantPlanned - a.totalFromGrantExecuted)
      );
    } else if (this.sortBy === 'AMOUNT_ASC') {
      list = [...list].sort(
        (a, b) =>
          a.totalGrantPlanned - a.totalFromGrantExecuted - (b.totalGrantPlanned - b.totalFromGrantExecuted)
      );
    }
    return list;
  }

  get filteredDeposits(): PriorYearActiveDepositItem[] {
    let list = (this.report?.deposits || []).filter(
      (d) =>
        (this.selectedSourceYear === 'ALL' || d.originYear === this.selectedSourceYear) &&
        this.matchesSearch([d.bankName, d.originYear, d.currency])
    );

    if (this.sortBy === 'DATE_ASC') {
      list = [...list].sort((a, b) => (a.maturityDate || '9999').localeCompare(b.maturityDate || '9999'));
    } else if (this.sortBy === 'DATE_DESC') {
      list = [...list].sort((a, b) => (b.maturityDate || '').localeCompare(a.maturityDate || ''));
    } else if (this.sortBy === 'AMOUNT_DESC') {
      list = [...list].sort((a, b) => b.principalAmount - a.principalAmount);
    } else if (this.sortBy === 'AMOUNT_ASC') {
      list = [...list].sort((a, b) => a.principalAmount - b.principalAmount);
    }
    return list;
  }

  async jumpToAdvance(item: PriorYearOpenAdvanceItem): Promise<void> {
    await this.modalCtrl.dismiss({ navigated: true });
    this.navService.jumpToAdvance(item.id, item.year, { openEditor: true });
  }

  async jumpToInvoice(item: PriorYearOpenInvoiceItem): Promise<void> {
    await this.modalCtrl.dismiss({ navigated: true });
    this.navService.jumpToDocument(item.id, item.year, { openEditor: true });
  }

  async jumpToGrant(item: PriorYearOpenGrantItem): Promise<void> {
    await this.modalCtrl.dismiss({ navigated: true });
    this.navService.jumpToGrant(item.id, this.activeYear, { openEditor: true });
  }

  async jumpToDeposit(id: string): Promise<void> {
    await this.modalCtrl.dismiss({ navigated: true });
    this.navService.jumpTo({ subtab: 'DEPOSITS', targetId: id, year: this.activeYear, openEditor: true });
  }

  async exportPdf(): Promise<void> {
    if (!this.report) return;
    const isEn = this.app.currentLanguage === 'en';
    if (!(await this.app.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    exportPriorYearOpenItemsToPdf({
      report: this.report,
      isEn,
      numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
      numberLocale: this.app.numberFormatLocale,
      logoUrl: this.app.getOrganisationLogo(),
      appOrgName: this.app.configurations?.exportOrganisationName,
      exportOrgNip: this.app.configurations?.exportOrganisationNip,
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      yearFilter: this.selectedSourceYear,
      includeClosedYears: this.includeClosedYears
    });
  }

  exportCsv(): void {
    if (!this.report) return;
    exportPriorYearOpenItemsToCsv({
      report: this.report,
      isEn: this.app.currentLanguage === 'en',
      yearFilter: this.selectedSourceYear
    });
  }

  dismiss(): void {
    void this.modalCtrl.dismiss();
  }
}
