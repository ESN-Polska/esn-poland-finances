import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { AnnualBudget, BudgetAmendmentItem, DynamicBudgetCategory } from '@models/annual-budget.model';
import {
  AmendmentDraftExportOptions,
  generateAmendmentDraftHtmlReport,
  generateBudgetHtmlReport,
  openPrintablePdf,
  CurrentBankBalances,
  UnbudgetedCashFlowsSummary,
  computeCurrentBankBalances,
  computeSectionReservesBalance,
  computeSectionReservesStartingBalance,
  computeUnbudgetedCashFlows,
  fetchNbpEurRateBeforeDate,
  fetchNbpEurRateBeforeToday
} from '../../subtabs/budget/budget-export.util';
import {
  downloadXlsxFile,
  generateAmendmentDraftXlsxBuffer,
  generateBudgetXlsxBuffer
} from '../../subtabs/budget/budget-xlsx-export.util';

export interface AmendmentDraftExportInput {
  itemsDiff: BudgetAmendmentItem[];
  draftCategories: DynamicBudgetCategory[];
  description?: string;
}

@Component({
  selector: 'app-budget-export-modal',
  templateUrl: './budget-export-modal.component.html',
  styleUrls: ['./budget-export-modal.component.scss']
})
export class BudgetExportModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);

  @Input() budget!: AnnualBudget;
  @Input() year!: number;
  @Input() currentBalances?: CurrentBankBalances;
  @Input() amendmentDraft?: AmendmentDraftExportInput;

  exportType: 'BUDGET' | 'EXECUTION' = 'BUDGET';
  exportFormat: 'PDF' | 'EXCEL' = 'PDF';
  exportLanguage: 'pl' | 'en' | 'both' = 'pl';
  includeAmendmentExecution: boolean = true;
  asOfDate: string = '';
  isExporting: boolean = false;
  cachedTxs: any[] = [];
  cachedDeposits: any[] = [];

  previousYearBudget: AnnualBudget | null = null;
  canComparePreviousYear: boolean = false;
  compareWithPreviousYear: boolean = false;
  includeOpeningBalance: boolean = true;
  includeCashPosition: boolean = true;
  includeUnbudgetedCashFlows: boolean = true;
  isLoadingPrevBudget: boolean = false;

  get isAmendmentDraftMode(): boolean {
    return Boolean(this.amendmentDraft);
  }

  async ngOnInit(): Promise<void> {
    const today = new Date();
    this.asOfDate = today.toISOString().split('T')[0];
    const curLang = this.translate.currentLang;
    if (curLang === 'en' || curLang === 'pl') {
      this.exportLanguage = curLang;
    }

    if (this.isAmendmentDraftMode) {
      return;
    }

    const isFirstDraft =
      this.budget?.status === 'DRAFT' &&
      (!this.budget?.versionHistory || this.budget.versionHistory.length === 0);
    this.includeOpeningBalance = !isFirstDraft;

    const prevYr = (this.year || this.budget?.year) - 1;
    if (prevYr >= 2000) {
      this.isLoadingPrevBudget = true;
      this.financesService
        .getBudget(prevYr)
        .then((prev) => {
          if (prev && (prev.categories?.length || (typeof prev.getAllLines === 'function' && prev.getAllLines().length))) {
            this.previousYearBudget = prev;
            this.canComparePreviousYear = true;
            if (this.budget?.status === 'DRAFT') {
              this.compareWithPreviousYear = true;
            }
          }
        })
        .catch(() => {
          this.previousYearBudget = null;
          this.canComparePreviousYear = false;
        })
        .finally(() => {
          this.isLoadingPrevBudget = false;
        });
    }

    try {
      const [txs, deposits] = await Promise.all([
        this.financesService.getTransactions(this.year || this.budget?.year).catch(() => []),
        this.financesService.getDeposits(this.year || this.budget?.year).catch(() => [])
      ]);
      this.cachedTxs = txs || [];
      this.cachedDeposits = deposits || [];

      if (!this.currentBalances && this.budget) {
        const nbpCurrent = await fetchNbpEurRateBeforeToday().catch(() => null);
        this.currentBalances = computeCurrentBankBalances(this.budget, this.cachedTxs, this.cachedDeposits, nbpCurrent);
      }
    } catch (e) {
      if (!this.currentBalances && this.budget) {
        this.currentBalances = computeCurrentBankBalances(this.budget);
      }
    }
  }

  get prevMonthEndIso(): string {
    const now = new Date();
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);
    const y = lastDay.getFullYear();
    const m = String(lastDay.getMonth() + 1).padStart(2, '0');
    const d = String(lastDay.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  get prevMonthEndShort(): string {
    const iso = this.prevMonthEndIso;
    return `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  }

  setPresetDate(preset: 'TODAY' | 'PREV_MONTH_END' | 'Q1' | 'SEMI' | 'Q3' | 'YEAR_END'): void {
    const yr = this.year || new Date().getFullYear();
    switch (preset) {
      case 'TODAY':
        this.asOfDate = new Date().toISOString().split('T')[0];
        break;
      case 'PREV_MONTH_END':
        this.asOfDate = this.prevMonthEndIso;
        break;
      case 'Q1':
        this.asOfDate = `${yr}-03-31`;
        break;
      case 'SEMI':
        this.asOfDate = `${yr}-06-30`;
        break;
      case 'Q3':
        this.asOfDate = `${yr}-09-30`;
        break;
      case 'YEAR_END':
        this.asOfDate = `${yr}-12-31`;
        break;
    }
  }

  close(): void {
    this.modalCtrl.dismiss();
  }

  private triggerHtmlFallbackDownload(html: string, filename: string): void {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async triggerExport(): Promise<void> {
    if (this.isExporting) return;
    this.isExporting = true;
    try {
      const calcMode = this.app.configurations?.financesConfig?.budgetExecutionCalculationMode || 'NET';
      const numFormat = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
      const dateFormat = this.app.dateFormat;

      if (this.isAmendmentDraftMode && this.amendmentDraft) {
        const draftOptions: AmendmentDraftExportOptions = {
          language: this.exportLanguage,
          asOfDate: this.asOfDate || undefined,
          organisationNamePl: this.app.getBudgetOrganisation('pl'),
          organisationNameEn: this.app.getBudgetOrganisation('en'),
          logoUrl: this.app.getOrganisationLogo(),
          description: this.amendmentDraft.description ?? this.budget.draftAmendment?.description,
          dateFormat,
          numberFormatMode: numFormat,
          calculationMode: calcMode,
          includeExecution: this.includeAmendmentExecution,
          draftCategories: this.amendmentDraft.draftCategories
        };

        if (this.exportFormat === 'EXCEL') {
          const { buffer, filename } = await generateAmendmentDraftXlsxBuffer(
            this.budget,
            this.amendmentDraft.itemsDiff,
            draftOptions
          );
          downloadXlsxFile(buffer, filename);
        } else {
          const html = generateAmendmentDraftHtmlReport(this.budget, this.amendmentDraft.itemsDiff, draftOptions);
          const opened = openPrintablePdf(html);
          if (!opened) {
            this.triggerHtmlFallbackDownload(
              html,
              `budzet_zmiany_${this.year || this.budget?.year || ''}_${this.exportLanguage}.html`
            );
          }
        }
        await this.modalCtrl.dismiss({ exported: true });
        return;
      }

      let exportBalances = this.currentBalances;
      let unbudgetedCashFlows: UnbudgetedCashFlowsSummary | undefined;
      if (this.exportType === 'EXECUTION') {
        const yr = this.year || this.budget?.year || new Date().getFullYear();
        const todayIso = new Date().toISOString().split('T')[0];
        const targetCutoff = this.asOfDate || todayIso;
        const nbpRate = await fetchNbpEurRateBeforeDate(targetCutoff);
        let txs = this.cachedTxs;
        let deposits = this.cachedDeposits;
        if (!txs || txs.length === 0) {
          txs = await this.financesService.getTransactions(yr).catch(() => []);
          this.cachedTxs = txs;
        }
        if (this.includeCashPosition) {
          if (!deposits || deposits.length === 0) {
            deposits = await this.financesService.getDeposits(yr).catch(() => []);
            this.cachedDeposits = deposits;
          }
          const sections = await this.financesService.getSections(yr).catch(() => null);
          let sectionReservesPln: number | undefined;
          let sectionReservesOpeningPln: number | undefined;
          if (sections !== null) {
            sectionReservesOpeningPln = computeSectionReservesStartingBalance(yr, sections);
            if (targetCutoff < todayIso && sections.length > 0) {
              const [docsCurr, docsPrev, docsNext, transfers, delegations] = await Promise.all([
                this.financesService.getDocuments(yr, { skipSign: true }).catch(() => []),
                this.financesService.getDocuments(yr - 1, { skipSign: true }).catch(() => []),
                this.financesService.getDocuments(yr + 1, { skipSign: true }).catch(() => []),
                this.financesService.getTransfers(yr).catch(() => []),
                this.financesService.getDelegations(yr, { skipSign: true }).catch(() => [])
              ]);
              sectionReservesPln = computeSectionReservesBalance(yr, sections, {
                asOfDate: targetCutoff,
                txs,
                documents: [...(docsCurr || []), ...(docsPrev || []), ...(docsNext || [])],
                transfers,
                delegations,
                isGrossMode: calcMode === 'GROSS',
                fallbackEurRate: nbpRate?.rate || this.budget?.openingBalances?.eurExchangeRate || 1
              });
            } else {
              sectionReservesPln = computeSectionReservesBalance(yr, sections);
            }
          }
          exportBalances = computeCurrentBankBalances(
            this.budget,
            txs,
            deposits,
            nbpRate,
            targetCutoff,
            sectionReservesPln,
            sectionReservesOpeningPln
          );
        }
        if (this.includeUnbudgetedCashFlows) {
          const fallbackRate = nbpRate?.rate || this.budget?.openingBalances?.eurExchangeRate || 1;
          unbudgetedCashFlows = computeUnbudgetedCashFlows(txs, fallbackRate, targetCutoff);
        }
      } else if (this.exportType === 'BUDGET' && this.includeOpeningBalance) {
        const yr = this.year || this.budget?.year || new Date().getFullYear();
        const sections = await this.financesService.getSections(yr).catch(() => null);
        if (sections !== null) {
          const sectionReservesOpeningPln = computeSectionReservesStartingBalance(yr, sections);
          exportBalances = {
            ...(exportBalances || { bankPln: 0, bankEur: 0, bankEurInPln: 0, termDepositsPln: 0, cashDeskPln: 0, totalFunds: 0 }),
            sectionReservesOpeningPln
          };
        }
      }

      const budgetOrgName = this.app.configurations?.financesConfig?.budgetOrganisationName;
      const prevBudgetToCompare =
        this.exportType === 'BUDGET' && this.compareWithPreviousYear ? this.previousYearBudget : null;
      const removedOverrides =
        this.budget?.status === 'DRAFT'
          ? this.budget?.draftRemovedPrevYearLines
          : this.budget?.versionHistory?.find((s) => s.type === 'INITIAL_ADOPTION')?.removedPrevYearLines;
      const includeBalancesFlag =
        this.exportType === 'EXECUTION' ? this.includeCashPosition : this.includeOpeningBalance;

      if (this.exportFormat === 'EXCEL') {
        const { buffer, filename } = await generateBudgetXlsxBuffer(
          this.budget,
          this.exportType,
          this.asOfDate,
          this.exportLanguage,
          calcMode,
          numFormat,
          exportBalances,
          dateFormat,
          budgetOrgName,
          prevBudgetToCompare,
          includeBalancesFlag,
          removedOverrides,
          this.exportType === 'EXECUTION'
            ? {
                includeUnbudgetedCashFlows: this.includeUnbudgetedCashFlows,
                unbudgetedCashFlows
              }
            : undefined
        );
        downloadXlsxFile(buffer, filename);
      } else {
        const logoUrl = this.app.getOrganisationLogo();
        const html = generateBudgetHtmlReport(
          this.budget,
          this.exportType,
          this.asOfDate,
          this.exportLanguage,
          logoUrl,
          calcMode,
          numFormat,
          exportBalances,
          dateFormat,
          budgetOrgName,
          prevBudgetToCompare,
          includeBalancesFlag,
          removedOverrides,
          this.exportType === 'EXECUTION'
            ? {
                includeUnbudgetedCashFlows: this.includeUnbudgetedCashFlows,
                unbudgetedCashFlows
              }
            : undefined
        );
        const opened = openPrintablePdf(html);
        if (!opened) {
          this.triggerHtmlFallbackDownload(
            html,
            `budzet_${this.year || ''}_${this.exportType.toLowerCase()}_${this.exportLanguage}.html`
          );
        }
      }

      await this.modalCtrl.dismiss({ exported: true });
    } catch (err: any) {
      console.error('Export error:', err);
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.MODALS.BUDGET_EXPORT.EXPORT_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isExporting = false;
    }
  }
}
