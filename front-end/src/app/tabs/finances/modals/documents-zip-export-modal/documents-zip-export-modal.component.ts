import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { MediaService } from '../../../../common/media.service';
import { AppService } from '../../../../app.service';
import {
  DocumentsZipCategory,
  DocumentsZipExportLanguage,
  DocumentsZipFolderStructure,
  DocumentsZipPlan,
  DocumentsZipPlannerInputs,
  buildDocumentsZipPlan
} from '../../utils/documents-zip-export.util';
import {
  DocumentsZipProgress,
  loadAndGenerateDocumentsZip,
  loadDocumentsZipMetadata
} from '../../utils/documents-zip-loader.util';

export type DocumentsZipPeriodMode = 'FULL_YEAR' | 'QUARTER' | 'MONTH' | 'CUSTOM';

export interface DocumentsZipCategoryUiOption {
  id: DocumentsZipCategory;
  icon: string;
  labelKey: string;
  descKey: string;
  available: boolean;
}

@Component({
  selector: 'app-documents-zip-export-modal',
  templateUrl: './documents-zip-export-modal.component.html',
  styleUrls: ['./documents-zip-export-modal.component.scss']
})
export class DocumentsZipExportModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  public stateService = inject(FinancesStateService);
  private mediaService = inject(MediaService);
  public app = inject(AppService);

  @Input() year: number = new Date().getFullYear();
  @Input() defaultLang?: DocumentsZipExportLanguage;

  public periodMode: DocumentsZipPeriodMode = 'FULL_YEAR';
  public selectedQuarter: number = 1;
  public selectedMonth: number = new Date().getMonth() + 1;
  public dateFrom: string = '';
  public dateTo: string = '';

  public selectedCategories: Record<DocumentsZipCategory, boolean> = {
    NON_KSEF_DOCS: true,
    KSEF_DOCS: true,
    ADVANCES: true,
    DELEGATIONS: true,
    FISCAL_REPORTS: true,
    CASH_DESK: true,
    COMPENSATIONS: true,
    BANK_STATEMENTS: true,
    GRANTS: true
  };

  public includeKsefXml: boolean = false;
  public includeIndexCsv: boolean = true;
  public exportLang: DocumentsZipExportLanguage = 'pl';
  public folderStructure: DocumentsZipFolderStructure = 'BY_MONTH';

  public categoryOptions: DocumentsZipCategoryUiOption[] = [];
  public loadingMetadata: boolean = true;
  private metadata: DocumentsZipPlannerInputs = {};
  public livePlan: DocumentsZipPlan | null = null;

  public isExporting: boolean = false;
  public progress: DocumentsZipProgress | null = null;

  readonly quarters = [1, 2, 3, 4];
  readonly months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

  ngOnInit(): void {
    const langCode = (this.defaultLang || this.app.currentLanguage || this.translate.currentLang || 'pl').toLowerCase();
    this.exportLang = langCode === 'both' ? 'both' : langCode.startsWith('en') ? 'en' : 'pl';

    const canDocs = this.stateService.canAccessSubtab('DOCUMENTS');
    const canAdvances = this.stateService.canAccessSubtab('ADVANCES');
    const canDels = this.stateService.canAccessSubtab('DELEGATIONS');
    const canFiscal = this.stateService.canAccessSubtab('FISCAL');
    const canSummary = this.stateService.canAccessSubtab('SUMMARY');

    const allOptions: DocumentsZipCategoryUiOption[] = [
      {
        id: 'KSEF_DOCS',
        icon: 'receipt-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_KSEF',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_KSEF_DESC',
        available: canDocs
      },
      {
        id: 'NON_KSEF_DOCS',
        icon: 'document-attach-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_NON_KSEF',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_NON_KSEF_DESC',
        available: canDocs
      },
      {
        id: 'COMPENSATIONS',
        icon: 'swap-horizontal-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_COMPENSATIONS',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_COMPENSATIONS_DESC',
        available: canDocs || canSummary
      },
      {
        id: 'FISCAL_REPORTS',
        icon: 'calculator-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_FISCAL',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_FISCAL_DESC',
        available: canFiscal
      },
      {
        id: 'CASH_DESK',
        icon: 'cash-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_CASH_DESK',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_CASH_DESK_DESC',
        available: this.stateService.canAccessCashDesk
      },
      {
        id: 'ADVANCES',
        icon: 'cash-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_ADVANCES',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_ADVANCES_DESC',
        available: canAdvances
      },
      {
        id: 'DELEGATIONS',
        icon: 'airplane-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_DELEGATIONS',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_DELEGATIONS_DESC',
        available: canDels
      },
      {
        id: 'BANK_STATEMENTS',
        icon: 'wallet-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_BANK_STATEMENTS',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_BANK_STATEMENTS_DESC',
        available: canSummary
      },
      {
        id: 'GRANTS',
        icon: 'bookmarks-outline',
        labelKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_GRANTS',
        descKey: 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.CAT_GRANTS_DESC',
        available: this.stateService.canAccessSubtab('GRANTS')
      }
    ];
    this.categoryOptions = allOptions.filter((opt) => opt.available);

    const availableIds = new Set(this.categoryOptions.map((o) => o.id));
    (Object.keys(this.selectedCategories) as DocumentsZipCategory[]).forEach((k) => {
      this.selectedCategories[k] = availableIds.has(k);
    });

    this.applyPeriodPreset('FULL_YEAR');
    void this.loadMetadata();
  }

  private async loadMetadata(): Promise<void> {
    this.loadingMetadata = true;
    try {
      this.metadata = await loadDocumentsZipMetadata({
        financesService: this.financesService,
        stateService: this.stateService,
        year: this.year
      });
      this.recomputeLivePlan();
    } finally {
      this.loadingMetadata = false;
    }
  }

  public get activeCategories(): DocumentsZipCategory[] {
    return this.categoryOptions
      .filter((opt) => this.selectedCategories[opt.id])
      .map((opt) => opt.id);
  }

  public get selectedFileCount(): number {
    return this.livePlan?.files.length || 0;
  }

  public get selectedMissingCount(): number {
    return this.livePlan?.missingAttachmentRecords.length || 0;
  }

  public get totalMatchedRecords(): number {
    if (!this.livePlan) return 0;
    return this.activeCategories.reduce(
      (sum, cat) => sum + (this.livePlan!.statsByCategory[cat]?.matchedRecords || 0),
      0
    );
  }

  public get progressPercent(): number {
    if (!this.progress) return 0;
    if (this.progress.phase === 'LOADING_METADATA') return 0.1;
    if (this.progress.phase === 'BUILDING_ZIP') return 0.95;
    if (!this.progress.total) return 0.5;
    return Math.min(0.92, 0.1 + 0.82 * (this.progress.current / this.progress.total));
  }

  public getMonthLabel(monthNum: number): string {
    const dt = new Date(Date.UTC(this.year, monthNum - 1, 1));
    const locale = this.app.currentLanguage === 'en' ? 'en-US' : 'pl-PL';
    try {
      const formatted = dt.toLocaleDateString(locale, { month: 'long', timeZone: 'UTC' });
      return formatted.charAt(0).toUpperCase() + formatted.slice(1);
    } catch {
      return String(monthNum).padStart(2, '0');
    }
  }

  public applyPeriodPreset(mode: DocumentsZipPeriodMode): void {
    this.periodMode = mode;
    if (mode === 'FULL_YEAR') {
      this.dateFrom = `${this.year}-01-01`;
      this.dateTo = `${this.year}-12-31`;
    } else if (mode === 'QUARTER') {
      this.applyQuarterSelection(this.selectedQuarter);
      return;
    } else if (mode === 'MONTH') {
      this.applyMonthSelection(this.selectedMonth);
      return;
    }
    this.recomputeLivePlan();
  }

  public applyQuarterSelection(quarter: number): void {
    this.selectedQuarter = Math.min(4, Math.max(1, Number(quarter) || 1));
    const startMonth = (this.selectedQuarter - 1) * 3 + 1;
    const endMonth = startMonth + 2;
    const lastDay = new Date(Date.UTC(this.year, endMonth, 0)).getUTCDate();
    this.dateFrom = `${this.year}-${String(startMonth).padStart(2, '0')}-01`;
    this.dateTo = `${this.year}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    this.recomputeLivePlan();
  }

  public applyMonthSelection(month: number): void {
    this.selectedMonth = Math.min(12, Math.max(1, Number(month) || 1));
    const lastDay = new Date(Date.UTC(this.year, this.selectedMonth, 0)).getUTCDate();
    const mm = String(this.selectedMonth).padStart(2, '0');
    this.dateFrom = `${this.year}-${mm}-01`;
    this.dateTo = `${this.year}-${mm}-${String(lastDay).padStart(2, '0')}`;
    this.recomputeLivePlan();
  }

  public onManualDateChange(): void {
    this.periodMode = 'CUSTOM';
    this.recomputeLivePlan();
  }

  public toggleCategory(id: DocumentsZipCategory, checked: boolean): void {
    this.selectedCategories[id] = checked;
    this.recomputeLivePlan();
  }

  public selectAllCategories(): void {
    for (const opt of this.categoryOptions) {
      this.selectedCategories[opt.id] = true;
    }
    this.recomputeLivePlan();
  }

  public clearAllCategories(): void {
    for (const opt of this.categoryOptions) {
      this.selectedCategories[opt.id] = false;
    }
    this.recomputeLivePlan();
  }

  public recomputeLivePlan(): void {
    this.livePlan = buildDocumentsZipPlan(this.metadata, {
      year: this.year,
      dateFrom: this.dateFrom,
      dateTo: this.dateTo,
      categories: this.activeCategories,
      includeKsefXml: this.includeKsefXml,
      includeIndexCsv: this.includeIndexCsv,
      lang: this.exportLang,
      folderStructure: this.folderStructure
    });
  }

  public close(): void {
    if (this.isExporting) return;
    void this.modalCtrl.dismiss();
  }

  public async runExport(): Promise<void> {
    if (this.isExporting || this.activeCategories.length === 0) return;

    if (this.livePlan && this.livePlan.files.length === 0 && !this.includeIndexCsv) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.EMPTY_WARNING'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const cats = new Set(this.activeCategories);
    if (cats.has('ADVANCES') || cats.has('GRANTS') || cats.has('CASH_DESK')) {
      const targetLang = this.exportLang === 'en' ? 'en' : 'pl';
      if (!(await this.app.ensureDocumentExportConfigured(targetLang))) {
        return;
      }
    }

    this.isExporting = true;
    this.progress = { phase: 'LOADING_METADATA', current: 0, total: 1 };

    try {
      const result = await loadAndGenerateDocumentsZip({
        financesService: this.financesService,
        stateService: this.stateService,
        mediaService: this.mediaService,
        year: this.year,
        dateFrom: this.dateFrom,
        dateTo: this.dateTo,
        categories: this.activeCategories,
        includeKsefXml: this.includeKsefXml,
        includeIndexCsv: this.includeIndexCsv,
        lang: this.exportLang,
        folderStructure: this.folderStructure,
        csvSettings: this.app.configurations?.csvExportSettings,
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo(),
        budgetOrgName: this.app.configurations?.financesConfig?.budgetOrganisationName,
        appOrgName: this.app.configurations?.exportOrganisationName,
        exportOrgNip: this.app.configurations?.exportOrganisationNip,
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode(),
        onProgress: (p) => {
          this.progress = p;
        }
      });

      const hasWarnings = result.failedCount > 0 || result.missingAttachmentCount > 0;
      const msgKey =
        result.exportedCount === 0 && result.totalPlannedFiles === 0
          ? 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.EXPORT_SUCCESS_EMPTY'
          : hasWarnings
          ? 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.EXPORT_SUCCESS_PARTIAL'
          : 'FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.EXPORT_SUCCESS';

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(msgKey, {
          exported: result.exportedCount,
          failed: result.failedCount,
          missing: result.missingAttachmentCount
        }),
        duration: hasWarnings ? 5000 : 3200,
        color: hasWarnings && result.failedCount > 0 ? 'warning' : 'success'
      });
      await toast.present();
      void this.modalCtrl.dismiss({ exported: true, result });
    } catch (err: any) {
      console.error('Documents ZIP export failed:', err);
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.MODALS.DOCUMENTS_ZIP_EXPORT.EXPORT_ERROR'),
        duration: 4500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isExporting = false;
      this.progress = null;
    }
  }
}
