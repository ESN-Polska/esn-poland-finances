import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { AppService } from '../../../../app.service';
import { BudgetExportLanguage } from '../../subtabs/budget/budget-export.util';
import { downloadXlsxFile } from '../../subtabs/budget/budget-xlsx-export.util';
import {
  CASHFLOW_SHEET_GROUPS,
  CashflowSheetGroupDef,
  CashflowSheetId,
  CashflowSheetOptionDef
} from '../../utils/cashflow-xlsx-export.util';
import {
  CashflowXlsxProgress,
  loadAndGenerateFullCashflowXlsx
} from '../../utils/cashflow-xlsx-loader.util';
import { formatDateOption } from '../../../../utils/date-utils';

export type CashflowCutoffPreset = 'TODAY' | 'PREV_MONTH_END' | 'Q1' | 'SEMI' | 'Q3' | 'YEAR_END';

export interface CashflowSheetGroupUi extends CashflowSheetGroupDef {
  sheets: CashflowSheetOptionDef[];
}

@Component({
  selector: 'app-cashflow-xlsx-export-modal',
  templateUrl: './cashflow-xlsx-export-modal.component.html',
  styleUrls: ['./cashflow-xlsx-export-modal.component.scss']
})
export class CashflowXlsxExportModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  public stateService = inject(FinancesStateService);
  public app = inject(AppService);

  @Input() year: number = new Date().getFullYear();
  @Input() defaultLang?: BudgetExportLanguage;

  public asOfDate: string = new Date().toISOString().split('T')[0];
  public exportLanguage: BudgetExportLanguage = 'pl';

  public sheetGroups: CashflowSheetGroupUi[] = [];
  public availableSheets: CashflowSheetOptionDef[] = [];
  public selectedSheets: Record<string, boolean> = {};

  public isExporting: boolean = false;
  public progress: CashflowXlsxProgress | null = null;

  ngOnInit(): void {
    const langCode = (this.defaultLang || this.app.currentLanguage || this.translate.currentLang || 'pl').toLowerCase();
    this.exportLanguage = langCode === 'both' ? 'both' : langCode.startsWith('en') ? 'en' : 'pl';
    this.asOfDate = new Date().toISOString().split('T')[0];

    this.sheetGroups = CASHFLOW_SHEET_GROUPS.map((group) => ({
      ...group,
      sheets: group.sheets.filter((sheet) => this.stateService.canAccessSubtab(sheet.subtab))
    })).filter((group) => group.sheets.length > 0);

    this.availableSheets = this.sheetGroups.reduce<CashflowSheetOptionDef[]>(
      (acc, g) => acc.concat(g.sheets),
      []
    );

    this.selectedSheets = {};
    for (const sheet of this.availableSheets) {
      this.selectedSheets[sheet.id] = true;
    }
  }

  public get prevMonthEndIso(): string {
    const now = new Date();
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);
    const y = lastDay.getFullYear();
    const m = String(lastDay.getMonth() + 1).padStart(2, '0');
    const d = String(lastDay.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  public get prevMonthEndShort(): string {
    const iso = this.prevMonthEndIso;
    return `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  }

  public getPresetDateIso(preset: CashflowCutoffPreset): string {
    const yr = this.year || new Date().getFullYear();
    switch (preset) {
      case 'TODAY':
        return new Date().toISOString().split('T')[0];
      case 'PREV_MONTH_END':
        return this.prevMonthEndIso;
      case 'Q1':
        return `${yr}-03-31`;
      case 'SEMI':
        return `${yr}-06-30`;
      case 'Q3':
        return `${yr}-09-30`;
      case 'YEAR_END':
        return `${yr}-12-31`;
    }
  }

  public isPresetActive(preset: CashflowCutoffPreset): boolean {
    return (this.asOfDate || '').substring(0, 10) === this.getPresetDateIso(preset);
  }

  public setPresetDate(preset: CashflowCutoffPreset): void {
    this.asOfDate = this.getPresetDateIso(preset);
  }

  public get formattedAsOfDate(): string {
    const iso = (this.asOfDate || new Date().toISOString().split('T')[0]).substring(0, 10);
    return formatDateOption(iso, this.app.dateFormat);
  }

  public get previewFilename(): string {
    const iso = (this.asOfDate || new Date().toISOString().split('T')[0]).substring(0, 10);
    return `cashflow_${this.year}_${iso}_${this.exportLanguage}.xlsx`;
  }

  public get activeSheetIds(): CashflowSheetId[] {
    return this.availableSheets
      .filter((s) => this.selectedSheets[s.id])
      .map((s) => s.id);
  }

  public get selectedCount(): number {
    return this.activeSheetIds.length;
  }

  public get totalAvailableCount(): number {
    return this.availableSheets.length;
  }

  public getGroupSelectedCount(group: CashflowSheetGroupUi): number {
    return group.sheets.filter((s) => this.selectedSheets[s.id]).length;
  }

  public isGroupAllSelected(group: CashflowSheetGroupUi): boolean {
    return group.sheets.length > 0 && this.getGroupSelectedCount(group) === group.sheets.length;
  }

  public isGroupPartiallySelected(group: CashflowSheetGroupUi): boolean {
    const cnt = this.getGroupSelectedCount(group);
    return cnt > 0 && cnt < group.sheets.length;
  }

  public toggleGroup(group: CashflowSheetGroupUi): void {
    const nextState = !this.isGroupAllSelected(group);
    for (const s of group.sheets) {
      this.selectedSheets[s.id] = nextState;
    }
  }

  public toggleSheet(id: CashflowSheetId, checked: boolean): void {
    this.selectedSheets[id] = checked;
  }

  public selectAllSheets(): void {
    for (const s of this.availableSheets) {
      this.selectedSheets[s.id] = true;
    }
  }

  public clearAllSheets(): void {
    for (const s of this.availableSheets) {
      this.selectedSheets[s.id] = false;
    }
  }

  public get progressPercent(): number {
    if (!this.progress) return 0;
    if (this.progress.phase === 'GENERATING_XLSX') return 0.95;
    if (!this.progress.total) return 0.5;
    return Math.min(0.9, 0.08 + 0.82 * (this.progress.current / this.progress.total));
  }

  public get progressDomainLabel(): string {
    if (!this.progress) return '';
    if (this.progress.phase === 'GENERATING_XLSX') return this.previewFilename;
    if (this.progress.currentDomain) {
      const key = `FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.DOMAIN_${this.progress.currentDomain.toUpperCase()}`;
      const translated = this.translate.instant(key);
      if (translated && translated !== key) {
        return this.progress.currentLabel ? `${translated} (${this.progress.currentLabel})` : translated;
      }
    }
    return this.progress.currentLabel || '';
  }

  public close(): void {
    if (this.isExporting) return;
    void this.modalCtrl.dismiss();
  }

  public async runExport(): Promise<void> {
    const selectedSheets = this.activeSheetIds;
    if (this.isExporting || selectedSheets.length === 0) return;

    this.isExporting = true;
    this.progress = { phase: 'LOADING_DATA', current: 0, total: 1 };

    const todayIso = new Date().toISOString().split('T')[0];
    const cutoffDate = (this.asOfDate || todayIso).substring(0, 10);

    try {
      const financesConfig = this.app.configurations?.financesConfig;
      const calcMode = financesConfig?.budgetExecutionCalculationMode || 'NET';
      const numFormat = financesConfig?.numberDisplayFormat || 'STANDARD';
      const budgetOrgName = financesConfig?.budgetOrganisationName;

      const { buffer, filename } = await loadAndGenerateFullCashflowXlsx({
        financesService: this.financesService,
        stateService: this.stateService,
        year: this.year,
        asOfDate: cutoffDate,
        lang: this.exportLanguage,
        selectedSheets,
        calculationMode: calcMode,
        numberDisplayFormat: numFormat,
        dateFormat: this.app.dateFormat,
        budgetOrgName,
        appOrgName: this.app.configurations?.appOrganisation,
        onProgress: (p) => {
          this.progress = p;
        }
      });

      downloadXlsxFile(buffer, filename);

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.EXPORT_SUCCESS', {
          count: selectedSheets.length
        }),
        duration: 3200,
        color: 'success'
      });
      await toast.present();
      void this.modalCtrl.dismiss({ exported: true, filename, sheetCount: selectedSheets.length });
    } catch (err: any) {
      console.error('Failed to export cashflow XLSX', err);
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.MODALS.CASHFLOW_XLSX_EXPORT.EXPORT_ERROR'),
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
