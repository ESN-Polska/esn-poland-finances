import { Component, Input, OnChanges, OnDestroy, OnInit, SimpleChanges, inject } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AnnualBudget,
  BudgetLineItem,
  DynamicBudgetCategory,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { AppService } from '../../../../app.service';
import {
  BudgetChartAspectRatio,
  BudgetChartBgTheme,
  BudgetChartLabelDisplay,
  BudgetChartLegendPosition,
  BudgetChartMode,
  BudgetChartPaletteId,
  BudgetChartVisualType,
  ChartSeriesItem,
  buildBudgetChartSvg,
  rasterizeSvgStringToPngBlob
} from './budget-chart-svg.util';

@Component({
  selector: 'app-budget-charts',
  templateUrl: './budget-charts.component.html',
  styleUrls: ['./budget-charts.component.scss']
})
export class BudgetChartsComponent implements OnInit, OnChanges, OnDestroy {
  public app = inject(AppService);
  private sanitizer = inject(DomSanitizer);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  @Input() budget: AnnualBudget | null = null;
  @Input() categories: DynamicBudgetCategory[] = [];
  @Input() previousYearBudget: AnnualBudget | null = null;

  // Chart configuration
  chartMode: BudgetChartMode = 'STRUCTURE';
  visualType: BudgetChartVisualType = 'DONUT';
  scopeLevel: 'CATEGORIES' | 'CATEGORY_DETAIL' = 'CATEGORIES';
  selectedCategoryId: string = '';
  detailGranularity: 'GROUPS' | 'LINES' = 'GROUPS';
  dataSide: 'EXPENSE' | 'REVENUE' = 'EXPENSE';
  metricBasis: 'PLANNED' | 'ACTUAL' = 'PLANNED';
  sortBy: 'BUDGET_ORDER' | 'VALUE_DESC' = 'VALUE_DESC';
  otherThresholdPct: number = 3;

  // Appearance & presentation options
  chartLang: 'pl' | 'en' = 'pl';
  bgTheme: BudgetChartBgTheme = 'TRANSPARENT';
  customBgColor: string = '#EEF2FF';
  palette: BudgetChartPaletteId = 'ESN';
  labelDisplay: BudgetChartLabelDisplay = 'BOTH';
  legendPosition: BudgetChartLegendPosition = 'RIGHT';
  showGrid: boolean = true;
  compactNumbers: boolean = true;
  aspectRatio: BudgetChartAspectRatio = 'WIDE';

  chartTitle: string = '';
  chartSubtitle: string = '';
  isCustomTitle: boolean = false;
  isCustomSubtitle: boolean = false;
  private langInitialized: boolean = false;
  private themeObserver?: MutationObserver;
  private lastKnownDarkMode: boolean = false;

  isCopyingPng: boolean = false;
  currentSvgString: string = '';
  safeSvgHtml: SafeHtml = '';

  ngOnInit(): void {
    if (!this.langInitialized) {
      this.chartLang = this.app.currentLanguage === 'en' ? 'en' : 'pl';
      this.langInitialized = true;
    }
    this.lastKnownDarkMode = this.isAppDarkMode();
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      this.themeObserver = new MutationObserver(() => {
        const isDark = this.isAppDarkMode();
        if (isDark !== this.lastKnownDarkMode) {
          this.lastKnownDarkMode = isDark;
          if (this.bgTheme === 'TRANSPARENT') {
            this.renderSvgOnly();
          }
        }
      });
      this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    this.ensureValidCategorySelection();
    this.rebuildChart();
  }

  ngOnDestroy(): void {
    this.themeObserver?.disconnect();
  }

  private isAppDarkMode(): boolean {
    if (typeof document !== 'undefined') {
      return document.body.classList.contains('dark') || document.documentElement.classList.contains('dark');
    }
    return this.app.isInDarkMode();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['categories'] || changes['budget'] || changes['previousYearBudget']) {
      this.ensureValidCategorySelection();
      if (this.chartMode === 'YOY_COMPARISON' && !this.hasPreviousYearData) {
        this.chartMode = 'STRUCTURE';
      }
      this.rebuildChart();
    }
  }

  get hasPreviousYearData(): boolean {
    return !!(this.previousYearBudget && this.previousYearBudget.categories && this.previousYearBudget.categories.length > 0);
  }

  get supportsCategoryDetail(): boolean {
    return this.chartMode === 'STRUCTURE' || this.chartMode === 'PLAN_VS_EXEC';
  }

  get supportsCircularVisual(): boolean {
    return this.chartMode === 'STRUCTURE';
  }

  onModeChange(mode: BudgetChartMode): void {
    this.chartMode = mode;
    if (mode !== 'STRUCTURE' && (this.visualType === 'DONUT' || this.visualType === 'PIE')) {
      this.visualType = 'BAR_V';
    }
    if (!this.supportsCategoryDetail) {
      this.scopeLevel = 'CATEGORIES';
    }
    if (mode === 'STRUCTURE' && !this.visualType) {
      this.visualType = 'DONUT';
    }
    this.rebuildChart();
  }

  onLangChange(): void {
    this.rebuildChart();
  }

  onTitleInput(): void {
    this.isCustomTitle = true;
    this.renderSvgOnly();
  }

  onSubtitleInput(): void {
    this.isCustomSubtitle = true;
    this.renderSvgOnly();
  }

  resetAutoTitles(): void {
    this.isCustomTitle = false;
    this.isCustomSubtitle = false;
    this.rebuildChart();
  }

  onCustomBgColorInput(value: string): void {
    const trimmed = (value || '').trim();
    if (/^[0-9a-fA-F]{6}$/.test(trimmed)) {
      this.customBgColor = `#${trimmed.toUpperCase()}`;
    } else {
      this.customBgColor = trimmed;
    }
    this.renderSvgOnly();
  }

  private ensureValidCategorySelection(): void {
    const cats = this.categories || [];
    if (cats.length === 0) {
      this.selectedCategoryId = '';
      return;
    }
    if (!this.selectedCategoryId || !cats.some((c) => c.id === this.selectedCategoryId)) {
      this.selectedCategoryId = cats[0].id;
    }
  }

  private getLocalizedName(nameObj?: { pl?: string; en?: string } | string, fallback = ''): string {
    if (!nameObj) return fallback;
    if (typeof nameObj === 'string') return nameObj;
    if (this.chartLang === 'en') {
      return nameObj.en || nameObj.pl || fallback;
    }
    return nameObj.pl || nameObj.en || fallback;
  }

  private getAutoTitleAndSubtitle(): { title: string; subtitle: string } {
    const yr = this.budget?.year || new Date().getFullYear();
    const org =
      this.chartLang === 'en'
        ? this.app.getBudgetOrganisation('en')
        : this.app.getBudgetOrganisation('pl');
    const basisLabel =
      this.metricBasis === 'ACTUAL'
        ? this.chartLang === 'en'
          ? 'Execution'
          : 'Wykonanie'
        : this.chartLang === 'en'
        ? 'Budget Plan'
        : 'Plan budżetu';

    const sideLabel =
      this.dataSide === 'REVENUE'
        ? this.chartLang === 'en'
          ? 'Revenues'
          : 'Przychody'
        : this.chartLang === 'en'
        ? 'Expenses'
        : 'Koszty';

    let scopeNote = '';
    if (this.supportsCategoryDetail && this.scopeLevel === 'CATEGORY_DETAIL') {
      const cat = (this.categories || []).find((c) => c.id === this.selectedCategoryId);
      if (cat) {
        scopeNote = ` — ${cat.number} ${this.getLocalizedName(cat.name)}`;
      }
    }

    switch (this.chartMode) {
      case 'STRUCTURE':
        return {
          title:
            this.chartLang === 'en'
              ? `${sideLabel} Structure ${yr}${scopeNote}`
              : `Struktura: ${sideLabel} ${yr}${scopeNote}`,
          subtitle: `${org} · ${basisLabel} (PLN)`
        };
      case 'REV_VS_EXP':
        return {
          title:
            this.chartLang === 'en'
              ? `Revenues vs Expenses by Category (${yr})`
              : `Przychody vs Koszty wg kategorii (${yr})`,
          subtitle: `${org} · ${basisLabel} (PLN)`
        };
      case 'PLAN_VS_EXEC':
        return {
          title:
            this.chartLang === 'en'
              ? `${sideLabel}: Plan vs Execution (${yr})${scopeNote}`
              : `${sideLabel}: Plan vs Wykonanie (${yr})${scopeNote}`,
          subtitle: `${org} · PLN`
        };
      case 'NET_RESULT':
        return {
          title:
            this.chartLang === 'en'
              ? `Net Financial Result by Category (${yr})`
              : `Wynik finansowy wg kategorii (${yr})`,
          subtitle: `${org} · ${basisLabel} (PLN)`
        };
      case 'YOY_COMPARISON': {
        const prevYr = this.previousYearBudget?.year || yr - 1;
        return {
          title:
            this.chartLang === 'en'
              ? `${sideLabel}: ${prevYr} vs ${yr}`
              : `${sideLabel}: ${prevYr} vs ${yr}`,
          subtitle: `${org} · ${this.chartLang === 'en' ? 'Year-over-Year Budget Plan (PLN)' : 'Porównanie planów budżetowych (PLN)'}`
        };
      }
    }
  }

  private collectAllLines(items: (DynamicBudgetGroup | BudgetLineItem)[]): BudgetLineItem[] {
    const out: BudgetLineItem[] = [];
    for (const it of items || []) {
      if (isBudgetLine(it)) {
        if (it.isActive !== false) out.push(it);
      } else if (isBudgetGroup(it)) {
        out.push(...this.collectAllLines(it.items || []));
      }
    }
    return out;
  }

  private buildChartItems(): {
    items: ChartSeriesItem[];
    primaryLabel: string;
    secondaryLabel?: string;
    primaryColorOverride?: string;
    secondaryColorOverride?: string;
  } {
    const cats = this.categories || [];
    const yr = this.budget?.year || new Date().getFullYear();
    const isEn = this.chartLang === 'en';
    const isActual = this.metricBasis === 'ACTUAL';

    if (this.chartMode === 'STRUCTURE') {
      let rawItems: ChartSeriesItem[] = [];

      if (this.scopeLevel === 'CATEGORY_DETAIL') {
        const cat = cats.find((c) => c.id === this.selectedCategoryId);
        const sec = this.dataSide === 'REVENUE' ? cat?.revenues : cat?.expenses;
        if (sec && sec.enabled !== false) {
          if (this.detailGranularity === 'GROUPS') {
            rawItems = (sec.items || []).map((node) => {
              const val = isBudgetGroup(node)
                ? isActual
                  ? node.subtotalActual || 0
                  : node.subtotalPlanned || node.totalPlanned || 0
                : isActual
                ? node.actualAmount || 0
                : (node.plannedAmount ?? node.budgetedAmount ?? 0);
              return {
                label: this.getLocalizedName(node.name, node.number || ''),
                value: Math.max(0, Math.round(val * 100) / 100)
              };
            });
          } else {
            rawItems = this.collectAllLines(sec.items || []).map((ln) => ({
              label: this.getLocalizedName(ln.name, ln.code),
              value: Math.max(
                0,
                Math.round((isActual ? ln.actualAmount || 0 : (ln.plannedAmount ?? ln.budgetedAmount ?? 0)) * 100) / 100
              )
            }));
          }
        }
      } else {
        rawItems = cats.map((cat) => {
          const val =
            this.dataSide === 'REVENUE'
              ? isActual
                ? cat.totalActualRevenue || 0
                : cat.totalPlannedRevenue || 0
              : isActual
              ? cat.totalActualExpense || 0
              : cat.totalPlannedExpense || 0;
          return {
            label: `${cat.number} ${this.getLocalizedName(cat.name)}`,
            value: Math.max(0, Math.round(val * 100) / 100)
          };
        });
      }

      rawItems = rawItems.filter((i) => i.value > 0);
      if (this.sortBy === 'VALUE_DESC') {
        rawItems.sort((a, b) => b.value - a.value);
      }

      if (this.otherThresholdPct > 0 && rawItems.length > 2) {
        const total = rawItems.reduce((s, i) => s + i.value, 0);
        if (total > 0) {
          const kept: ChartSeriesItem[] = [];
          const small: ChartSeriesItem[] = [];
          for (const it of rawItems) {
            if ((it.value / total) * 100 < this.otherThresholdPct) {
              small.push(it);
            } else {
              kept.push(it);
            }
          }
          if (small.length >= 2) {
            const otherSum = small.reduce((s, i) => s + i.value, 0);
            kept.push({
              label: isEn ? `Other (${small.length})` : `Pozostałe (${small.length})`,
              value: Math.round(otherSum * 100) / 100,
              color: '#94A3B8'
            });
            rawItems = kept;
          }
        }
      }

      return {
        items: rawItems,
        primaryLabel:
          this.dataSide === 'REVENUE'
            ? isEn
              ? 'Revenues'
              : 'Przychody'
            : isEn
            ? 'Expenses'
            : 'Koszty'
      };
    }

    if (this.chartMode === 'REV_VS_EXP') {
      let items: ChartSeriesItem[] = cats.map((cat) => ({
        label: `${cat.number} ${this.getLocalizedName(cat.name)}`,
        value: Math.round((isActual ? cat.totalActualRevenue || 0 : cat.totalPlannedRevenue || 0) * 100) / 100,
        secondaryValue:
          Math.round((isActual ? cat.totalActualExpense || 0 : cat.totalPlannedExpense || 0) * 100) / 100
      }));
      if (this.sortBy === 'VALUE_DESC') {
        items.sort((a, b) => Math.max(b.value, b.secondaryValue || 0) - Math.max(a.value, a.secondaryValue || 0));
      }
      return {
        items,
        primaryLabel: isEn ? 'Revenues' : 'Przychody',
        secondaryLabel: isEn ? 'Expenses' : 'Koszty',
        primaryColorOverride: '#16A34A',
        secondaryColorOverride: '#DC2626'
      };
    }

    if (this.chartMode === 'PLAN_VS_EXEC') {
      let items: ChartSeriesItem[] = [];
      if (this.scopeLevel === 'CATEGORY_DETAIL') {
        const cat = cats.find((c) => c.id === this.selectedCategoryId);
        const sec = this.dataSide === 'REVENUE' ? cat?.revenues : cat?.expenses;
        if (sec && sec.enabled !== false) {
          if (this.detailGranularity === 'GROUPS') {
            items = (sec.items || []).map((node) => ({
              label: this.getLocalizedName(node.name, node.number || ''),
              value: Math.round(
                (isBudgetGroup(node)
                  ? node.subtotalPlanned || node.totalPlanned || 0
                  : node.plannedAmount ?? node.budgetedAmount ?? 0) * 100
              ) / 100,
              secondaryValue: Math.round(
                (isBudgetGroup(node) ? node.subtotalActual || 0 : node.actualAmount || 0) * 100
              ) / 100
            }));
          } else {
            items = this.collectAllLines(sec.items || []).map((ln) => ({
              label: this.getLocalizedName(ln.name, ln.code),
              value: Math.round((ln.plannedAmount ?? ln.budgetedAmount ?? 0) * 100) / 100,
              secondaryValue: Math.round((ln.actualAmount || 0) * 100) / 100
            }));
          }
        }
      } else {
        items = cats.map((cat) => ({
          label: `${cat.number} ${this.getLocalizedName(cat.name)}`,
          value: Math.round(
            (this.dataSide === 'REVENUE' ? cat.totalPlannedRevenue || 0 : cat.totalPlannedExpense || 0) * 100
          ) / 100,
          secondaryValue: Math.round(
            (this.dataSide === 'REVENUE' ? cat.totalActualRevenue || 0 : cat.totalActualExpense || 0) * 100
          ) / 100
        }));
      }

      if (this.sortBy === 'VALUE_DESC') {
        items.sort((a, b) => Math.max(b.value, b.secondaryValue || 0) - Math.max(a.value, a.secondaryValue || 0));
      }

      return {
        items,
        primaryLabel: isEn ? 'Current Plan' : 'Plan aktualny',
        secondaryLabel: isEn ? 'Execution' : 'Wykonanie',
        primaryColorOverride: '#00AEEF',
        secondaryColorOverride: '#2E3192'
      };
    }

    if (this.chartMode === 'NET_RESULT') {
      let items: ChartSeriesItem[] = cats.map((cat) => {
        const val = isActual
          ? cat.actualNetResult ?? ((cat.totalActualRevenue || 0) - (cat.totalActualExpense || 0))
          : cat.plannedNetResult ?? ((cat.totalPlannedRevenue || 0) - (cat.totalPlannedExpense || 0));
        return {
          label: `${cat.number} ${this.getLocalizedName(cat.name)}`,
          value: Math.round(val * 100) / 100
        };
      });
      if (this.sortBy === 'VALUE_DESC') {
        items.sort((a, b) => b.value - a.value);
      }
      return {
        items,
        primaryLabel: isEn ? 'Net Result' : 'Wynik netto'
      };
    }

    // YOY_COMPARISON
    const prevYr = this.previousYearBudget?.year || yr - 1;
    const prevCats = this.previousYearBudget?.categories || [];
    let items: ChartSeriesItem[] = cats.map((cat) => {
      const matchedPrev =
        prevCats.find(
          (p) =>
            (cat.name?.pl && p.name?.pl && p.name.pl.trim().toLowerCase() === cat.name.pl.trim().toLowerCase()) ||
            (cat.name?.en && p.name?.en && p.name.en.trim().toLowerCase() === cat.name.en.trim().toLowerCase()) ||
            p.number === cat.number
        ) || null;
      const currVal =
        this.dataSide === 'REVENUE' ? cat.totalPlannedRevenue || 0 : cat.totalPlannedExpense || 0;
      const prevVal = matchedPrev
        ? this.dataSide === 'REVENUE'
          ? matchedPrev.totalPlannedRevenue || 0
          : matchedPrev.totalPlannedExpense || 0
        : 0;
      return {
        label: `${cat.number} ${this.getLocalizedName(cat.name)}`,
        value: Math.round(prevVal * 100) / 100,
        secondaryValue: Math.round(currVal * 100) / 100
      };
    });

    if (this.sortBy === 'VALUE_DESC') {
      items.sort((a, b) => Math.max(b.value, b.secondaryValue || 0) - Math.max(a.value, a.secondaryValue || 0));
    }

    return {
      items,
      primaryLabel: isEn ? `Budget ${prevYr}` : `Budżet ${prevYr}`,
      secondaryLabel: isEn ? `Budget ${yr}` : `Budżet ${yr}`,
      primaryColorOverride: '#94A3B8',
      secondaryColorOverride: '#00AEEF'
    };
  }

  rebuildChart(): void {
    const auto = this.getAutoTitleAndSubtitle();
    if (!this.isCustomTitle) {
      this.chartTitle = auto.title;
    }
    if (!this.isCustomSubtitle) {
      this.chartSubtitle = auto.subtitle;
    }
    this.renderSvgOnly();
  }

  renderSvgOnly(): void {
    const data = this.buildChartItems();
    this.currentSvgString = buildBudgetChartSvg({
      mode: this.chartMode,
      visualType: this.visualType,
      lang: this.chartLang,
      title: this.chartTitle,
      subtitle: this.chartSubtitle,
      items: data.items,
      primarySeriesLabel: data.primaryLabel,
      secondarySeriesLabel: data.secondaryLabel,
      bgTheme: this.bgTheme,
      isDarkTheme: this.isAppDarkMode(),
      customBgColor: this.customBgColor,
      palette: this.palette,
      labelDisplay: this.labelDisplay,
      legendPosition: this.legendPosition,
      showGrid: this.showGrid,
      compactNumbers: this.compactNumbers,
      aspectRatio: this.aspectRatio,
      primaryColorOverride: data.primaryColorOverride,
      secondaryColorOverride: data.secondaryColorOverride
    });
    this.safeSvgHtml = this.sanitizer.bypassSecurityTrustHtml(this.currentSvgString);
  }

  async copyPngToClipboard(): Promise<void> {
    if (!this.currentSvgString || this.isCopyingPng) return;
    this.isCopyingPng = true;
    try {
      const pngBlob = await rasterizeSvgStringToPngBlob(this.currentSvgString, 2);
      if (navigator?.clipboard && typeof (window as any).ClipboardItem !== 'undefined') {
        const item = new (window as any).ClipboardItem({ 'image/png': pngBlob });
        await navigator.clipboard.write([item]);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.BUDGET.CHARTS.COPY_PNG_SUCCESS'),
          duration: 3000,
          color: 'success'
        });
        await toast.present();
      } else {
        this.triggerBlobDownload(pngBlob, this.getExportFilename('png'));
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.BUDGET.CHARTS.CLIPBOARD_UNSUPPORTED_FALLBACK'),
          duration: 3500,
          color: 'warning'
        });
        await toast.present();
      }
    } catch (err) {
      console.error('Failed to copy chart PNG:', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.CHARTS.COPY_PNG_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isCopyingPng = false;
    }
  }

  async downloadPng(): Promise<void> {
    if (!this.currentSvgString) return;
    try {
      const pngBlob = await rasterizeSvgStringToPngBlob(this.currentSvgString, 2);
      this.triggerBlobDownload(pngBlob, this.getExportFilename('png'));
    } catch (err) {
      console.error('Failed to export PNG:', err);
    }
  }

  downloadSvg(): void {
    if (!this.currentSvgString) return;
    const blob = new Blob([this.currentSvgString], { type: 'image/svg+xml;charset=utf-8;' });
    this.triggerBlobDownload(blob, this.getExportFilename('svg'));
  }

  private getExportFilename(ext: 'png' | 'svg'): string {
    const yr = this.budget?.year || new Date().getFullYear();
    const modeSlug = this.chartMode.toLowerCase();
    return `budget_chart_${yr}_${modeSlug}.${ext}`;
  }

  private triggerBlobDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
}
