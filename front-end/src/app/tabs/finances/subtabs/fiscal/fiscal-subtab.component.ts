import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import {
  ActionSheetController,
  AlertController,
  LoadingController,
  ModalController,
  ToastController
} from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';
import {
  FiscalMonthlyReport,
  FiscalDailyReport,
  FiscalLinkedTransaction,
  evaluateFiscalDailyReconciliation
} from '@models/fiscal-report.model';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { AppPermission } from '@models/configurations.model';
import { FiscalDailyReportModalComponent } from '../../modals/fiscal-daily-report-modal/fiscal-daily-report-modal.component';
import { openDocumentScannerModal } from '../../modals/document-scanner-modal/document-scanner.helper';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';

const FISCAL_LEFT_PANE_STORAGE_KEY = 'finances_fiscal_left_pane_mode';

@Component({
  selector: 'app-fiscal-subtab',
  templateUrl: './fiscal-subtab.component.html',
  styleUrls: ['./fiscal-subtab.component.scss']
})
export class FiscalSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(FiscalDailyReportModalComponent) drawerEditorRef?: FiscalDailyReportModalComponent;
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  private route = inject(ActivatedRoute);
  public app = inject(AppService);
  private mediaService = inject(MediaService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private actionSheetCtrl = inject(ActionSheetController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  reports: FiscalMonthlyReport[] = [];
  loading: boolean = true;
  readonly skeletonMonths = Array.from({ length: 12 });
  readonly skeletonRows = Array.from({ length: 6 });
  selectedMonthReport: FiscalMonthlyReport | null = null;

  editingMonthlyNotes: boolean = false;
  monthlyNotesDraft: string = '';
  savingMonthlyNotes: boolean = false;
  highlightedDailyId: string | null = null;

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopActiveMonthReport: FiscalMonthlyReport | null = null;
  desktopActiveDailyReport?: FiscalDailyReport;
  desktopActiveDailyIndex: number = -1;
  desktopDailyAttachment?: DocumentAttachmentItem;
  desktopLeftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  desktopPreviewScope: 'DAILY' | 'MONTHLY' = 'DAILY';

  private pendingTargetReportId: string | null = null;
  private pendingOpenTargetId: string | null = null;
  private activeLoadedYear: number | null = null;
  private restoredMonthNumber: number | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;

  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.pendingTargetReportId = snapTarget;
      this.stateService.cancelPendingScrollRestore('FISCAL');
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'FISCAL' && target.targetId) {
          this.stateService.cancelPendingScrollRestore('FISCAL');
          this.pendingTargetReportId = target.targetId;
          if (target.openEditor) {
            this.pendingOpenTargetId = target.targetId;
          } else if (this.isDesktopWorkspaceOpen && this.desktopActiveDailyReport?.id !== target.targetId) {
            if (!this.drawerEditorRef?.hasUnsavedChanges()) {
              this.pendingOpenTargetId = target.targetId;
            } else {
              this.isDesktopWorkspaceOpen = false;
              this.desktopActiveMonthReport = null;
              this.desktopActiveDailyReport = undefined;
              this.desktopActiveDailyIndex = -1;
            }
          }
          if (this.reports.length > 0) {
            this.resolveAndHighlightJumpTarget(target.targetId);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'FISCAL',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      canSilentReload: () => !this.isDesktopWorkspaceOpen || !this.drawerEditorRef?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.closeDesktopWorkspace();
          this.selectedMonthReport = null;
          this.restoreViewState(year, { resetIfUnset: true });
        }
        this.activeLoadedYear = year;
      },
      load: (year, opts) => this.loadFiscalReports(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (
          ev.kind === 'FISCAL_DAILY_REPORT' &&
          this.isDesktopWorkspaceOpen &&
          this.desktopActiveMonthReport?.id === ev.parentId &&
          this.desktopActiveDailyReport?.id === ev.id
        ) {
          this.closeDesktopWorkspace();
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.saveViewState();
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('FISCAL', year);
    const reset = Boolean(opts?.resetIfUnset);

    const f = saved.filters || {};
    const m = f['selectedMonthNumber'];
    if (typeof m === 'number' && Number.isFinite(m)) {
      this.restoredMonthNumber = m;
    } else if (reset) {
      this.restoredMonthNumber = null;
    }
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'FISCAL',
      {
        filters: {
          selectedMonthNumber: this.selectedMonthReport?.monthNumber ?? this.restoredMonthNumber ?? null
        }
      },
      year
    );
  }

  private resolveAndHighlightJumpTarget(rawTargetId: string): boolean {
    const sepIdx = rawTargetId.indexOf('::');
    const monthId = sepIdx > 0 ? rawTargetId.substring(0, sepIdx) : rawTargetId;
    const dailyId = sepIdx > 0 ? rawTargetId.substring(sepIdx + 2) : '';

    let matchedMonth = this.reports.find((r) => r.id === monthId);
    let matchedDailyId: string | null = null;

    if (matchedMonth && dailyId) {
      const dr = (matchedMonth.dailyReports || []).find((d) => d.id === dailyId);
      if (dr) matchedDailyId = dr.id;
    }

    if (!matchedMonth) {
      for (const rep of this.reports) {
        const dr = (rep.dailyReports || []).find((d) => d.id === rawTargetId || (dailyId && d.id === dailyId));
        if (dr) {
          matchedMonth = rep;
          matchedDailyId = dr.id;
          break;
        }
      }
    }

    if (!matchedMonth) return false;

    this.selectedMonthReport = matchedMonth;
    this.editingMonthlyNotes = false;
    this.pendingTargetReportId = null;
    this.navService.clearJumpTarget({ replaceUrl: true });

    if (matchedDailyId) {
      this.highlightedDailyId = matchedDailyId;
      if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = setTimeout(() => {
        this.highlightedDailyId = null;
        this.clearHighlightTimer = undefined;
      }, FINANCES_HIGHLIGHT_DURATION_MS);
      scrollActiveFinancesRowIntoView(`fiscal-daily-${matchedDailyId}`, 'smooth', 120);
      if (this.pendingOpenTargetId && (this.pendingOpenTargetId === rawTargetId || this.pendingOpenTargetId === matchedDailyId)) {
        this.pendingOpenTargetId = null;
        const targetDaily = (matchedMonth.dailyReports || []).find((d) => d.id === matchedDailyId);
        if (targetDaily) {
          const origIdx = (matchedMonth.dailyReports || []).indexOf(targetDaily);
          void this.editDailyReport(matchedMonth, targetDaily, origIdx, undefined, { skipUnsavedCheck: true });
        }
      }
    }

    return true;
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('FISCAL');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  async loadFiscalReports(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('FISCAL');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.pendingTargetReportId || this.highlightedDailyId);
    const prevMonthNum = this.selectedMonthReport?.monthNumber ?? this.restoredMonthNumber ?? undefined;
    this.editingMonthlyNotes = false;
    try {
      const loaded = await this.financesService.getFiscalReports(year);
      if (seq !== this.loadSeq) return;
      loaded.sort((a, b) => a.monthNumber - b.monthNumber);
      this.reports = loaded;
      if (this.reports.length > 0) {
        if (this.pendingTargetReportId) {
          this.resolveAndHighlightJumpTarget(this.pendingTargetReportId);
        }
        const matchedSelected = this.selectedMonthReport
          ? this.reports.find((r) => r.id === this.selectedMonthReport!.id)
          : undefined;
        if (matchedSelected) {
          this.selectedMonthReport = matchedSelected;
        } else {
          const currentMonth = new Date().getMonth() + 1;
          const targetMonthNum = prevMonthNum ?? currentMonth;
          this.selectedMonthReport =
            this.reports.find((r) => r.monthNumber === targetMonthNum) ||
            this.reports.find((r) => r.monthNumber === currentMonth) ||
            this.reports[0];
        }
        if (this.isDesktopWorkspaceOpen && this.desktopActiveMonthReport) {
          const refreshedMonth = this.reports.find((r) => r.id === this.desktopActiveMonthReport!.id);
          if (refreshedMonth) {
            this.desktopActiveMonthReport = refreshedMonth;
            if (this.desktopActiveDailyReport?.id) {
              const refreshedDaily = (refreshedMonth.dailyReports || []).find(
                (d) => d.id === this.desktopActiveDailyReport!.id
              );
              if (refreshedDaily) {
                this.desktopActiveDailyReport = refreshedDaily;
                this.desktopActiveDailyIndex = (refreshedMonth.dailyReports || []).indexOf(refreshedDaily);
                this.desktopDailyAttachment = refreshedDaily.reportAttachment
                  ? { ...refreshedDaily.reportAttachment }
                  : undefined;
              }
            }
          }
        }
      } else {
        this.selectedMonthReport = null;
      }
      this.restoredMonthNumber = this.selectedMonthReport?.monthNumber ?? null;
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load fiscal reports', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedDailyId) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('FISCAL');
          }
        } else {
          this.stateService.notifyContentRendered('FISCAL', year);
        }
      }
    }
  }

  get sortedDailyReports(): FiscalDailyReport[] {
    const list = this.selectedMonthReport?.dailyReports || [];
    return [...list].sort((a, b) => {
      const dateA = (a.saleDate || a.printDate || '').substring(0, 10);
      const dateB = (b.saleDate || b.printDate || '').substring(0, 10);
      const cmp = dateA.localeCompare(dateB);
      if (cmp !== 0) return cmp;
      return (a.reportNumber || a.dailyReportNumber || '').localeCompare(
        b.reportNumber || b.dailyReportNumber || '',
        'pl',
        { numeric: true }
      );
    });
  }

  getDailyReportOriginalIndex(daily: FiscalDailyReport): number {
    return (this.selectedMonthReport?.dailyReports || []).indexOf(daily);
  }

  private retriedFiscalImgIds = new Set<string>();

  selectMonth(report: FiscalMonthlyReport): void {
    this.stateService.cancelPendingScrollRestore('FISCAL');
    this.selectedMonthReport = report;
    this.restoredMonthNumber = report?.monthNumber ?? null;
    this.editingMonthlyNotes = false;
    this.saveViewState();
    if (report?.reportAttachment?.s3Key) {
      void this.mediaService
        .ensureFreshAttachmentUrl(report.reportAttachment, {
          contextType: 'fiscal',
          contextId: report.id
        })
        .catch(() => undefined);
    }
  }

  public async onAttachmentImageError(report: FiscalMonthlyReport): Promise<void> {
    const att = report?.reportAttachment;
    if (!att?.s3Key || !report?.id) return;
    if (this.retriedFiscalImgIds.has(report.id)) return;
    this.retriedFiscalImgIds.add(report.id);
    await this.mediaService
      .ensureFreshAttachmentUrl(
        att,
        { contextType: 'fiscal', contextId: report.id },
        { forceRefresh: true }
      )
      .catch(() => undefined);
  }

  private replaceSavedReport(saved: FiscalMonthlyReport): void {
    const idx = this.reports.findIndex(
      (r) => r.id === saved.id || r.monthNumber === saved.monthNumber
    );
    if (idx >= 0) {
      this.reports[idx] = saved;
    }
    this.selectedMonthReport = saved;
    if (this.isDesktopWorkspaceOpen && this.desktopActiveMonthReport?.id === saved.id) {
      this.desktopActiveMonthReport = saved;
    }
  }

  async exportFiscalMonth(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('FISCAL') || !this.selectedMonthReport) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const m = this.selectedMonthReport;
    const monthLabel = m.getMonthName(this.app.currentLanguage);
    const rows = this.sortedDailyReports;

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.FISCAL')} — ${monthLabel} ${m.year}`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `fiscal_${m.year}_${String(m.monthNumber).padStart(2, '0')}`,
      rows,
      kpis: [
        { label: this.translate.instant('FINANCES.FISCAL.GROSS_SALES'), value: formatExportAmount(Number(m.grossTotal || 0), 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.FISCAL.VAT_TAX'), value: formatExportAmount(Number(m.vatTotal || 0), 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.FISCAL.NET_SALES'), value: formatExportAmount(Number(m.netTotal || 0), 'PLN', numberLocale, numberFormatMode) }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('FINANCES.FISCAL.COL_REPORT_NO'), value: (d: FiscalDailyReport) => d.reportNumber || d.dailyReportNumber || '' },
        { header: this.translate.instant('COMMON.SALE_DATE'), value: (d: FiscalDailyReport) => (d.saleDate || '').substring(0, 10) },
        { header: this.translate.instant('FINANCES.FISCAL.COL_PRINT_DATE'), value: (d: FiscalDailyReport) => (d.printDate || '').substring(0, 10) },
        { header: this.translate.instant('FINANCES.FISCAL.COL_GROSS'), value: (d: FiscalDailyReport) => Number(d.grossAmount) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.FISCAL.COL_VAT'), value: (d: FiscalDailyReport) => Number(d.vatAmount) || 0, currency: 'PLN', isNumeric: true },
        { header: this.translate.instant('FINANCES.FISCAL.COL_NET'), value: (d: FiscalDailyReport) => Number(d.netAmount) || 0, currency: 'PLN', isNumeric: true },
        {
          header: this.translate.instant('FINANCES.DOCUMENTS.COL_ALLOC'),
          value: (d: FiscalDailyReport) =>
            (d.codeAllocations || []).map((a) => `${a.code || a.linkedCode} (${formatExportAmount(Number(a.amount || 0), 'PLN', numberLocale, numberFormatMode)})`).join('; '),
          items: (d: FiscalDailyReport) =>
            (d.codeAllocations || []).map((a) => ({
              label: a.code || a.linkedCode || '',
              sub: formatExportAmount(Number(a.amount) || 0, 'PLN', numberLocale, numberFormatMode)
            }))
        },
        { header: this.translate.instant('COMMON.NOTES'), value: (d: FiscalDailyReport) => d.notes || '' }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }

  private cachedPreviewAttachmentKey: string = '__UNINIT__';
  private cachedPreviewAttachments: DocumentAttachmentItem[] = [];

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  private getResolvedDesktopAttachment(): DocumentAttachmentItem | undefined {
    if (this.resolvedDesktopPreviewScope === 'DAILY' && this.desktopDailyAttachment) {
      return this.desktopDailyAttachment;
    }
    return this.desktopActiveMonthReport?.reportAttachment || this.selectedMonthReport?.reportAttachment;
  }

  get hasDesktopMonthAttachment(): boolean {
    const att = this.desktopActiveMonthReport?.reportAttachment || this.selectedMonthReport?.reportAttachment;
    return Boolean(att?.url || att?.s3Key);
  }

  get hasDesktopDailyAttachment(): boolean {
    return Boolean(this.desktopDailyAttachment?.url || this.desktopDailyAttachment?.s3Key);
  }

  get hasAnyDesktopAttachment(): boolean {
    return this.hasDesktopDailyAttachment || this.hasDesktopMonthAttachment;
  }

  get resolvedDesktopPreviewScope(): 'DAILY' | 'MONTHLY' {
    if (this.desktopPreviewScope === 'DAILY' && this.hasDesktopDailyAttachment) {
      return 'DAILY';
    }
    if (this.desktopPreviewScope === 'MONTHLY' && this.hasDesktopMonthAttachment) {
      return 'MONTHLY';
    }
    return this.hasDesktopDailyAttachment ? 'DAILY' : 'MONTHLY';
  }

  get desktopPreviewAttachments(): DocumentAttachmentItem[] {
    const att = this.getResolvedDesktopAttachment();
    const scope = this.resolvedDesktopPreviewScope;
    const identity = att ? (att.s3Key || att.url || att.fileId || '') : '';
    const nextKey = att ? `${scope}:${identity}` : `${scope}:__EMPTY__`;
    if (nextKey !== this.cachedPreviewAttachmentKey) {
      this.cachedPreviewAttachmentKey = nextKey;
      this.cachedPreviewAttachments = att ? [att] : [];
    }
    return this.cachedPreviewAttachments;
  }

  get desktopPreviewInvoiceLabel(): string {
    const monthRep = this.desktopActiveMonthReport || this.selectedMonthReport;
    const monthLabel = monthRep ? `${monthRep.getMonthName(this.app.currentLanguage)} ${monthRep.year}` : '';
    if (this.resolvedDesktopPreviewScope === 'DAILY') {
      const no = this.desktopActiveDailyReport?.reportNumber || this.desktopActiveDailyReport?.dailyReportNumber;
      return [no, monthLabel].filter(Boolean).join(' • ');
    }
    return monthLabel;
  }

  setDesktopPreviewScope(scope: 'DAILY' | 'MONTHLY'): void {
    if (scope === 'DAILY' && !this.hasDesktopDailyAttachment) return;
    if (scope === 'MONTHLY' && !this.hasDesktopMonthAttachment) return;
    this.desktopPreviewScope = scope;
  }

  onDesktopPreviewOcrCached(ev: { s3Key: string; ocrS3Key: string }): void {
    this.drawerEditorRef?.markAttachmentOcrCached(ev.s3Key, ev.ocrS3Key);
    if (this.desktopActiveMonthReport?.reportAttachment?.s3Key === ev.s3Key) {
      this.desktopActiveMonthReport.reportAttachment.ocrS3Key = ev.ocrS3Key;
    }
    if (this.selectedMonthReport?.reportAttachment?.s3Key === ev.s3Key) {
      this.selectedMonthReport.reportAttachment.ocrS3Key = ev.ocrS3Key;
    }
  }

  onDesktopDailyAttachmentUpdated(att?: DocumentAttachmentItem): void {
    this.desktopDailyAttachment = att ? { ...att } : undefined;
    if (att && (att.url || att.s3Key)) {
      this.desktopPreviewScope = 'DAILY';
    } else if (!this.hasDesktopDailyAttachment && this.hasDesktopMonthAttachment) {
      this.desktopPreviewScope = 'MONTHLY';
    } else if (!this.hasAnyDesktopAttachment && this.desktopLeftPaneMode === 'PREVIEW') {
      this.desktopLeftPaneMode = 'TABLE';
    }
  }

  onDesktopPreviewUploadRequested(file: File): void {
    if (!file || !this.canEdit || this.isArchived) return;
    if (this.drawerEditorRef) {
      void this.drawerEditorRef.uploadAttachmentFile(file);
    }
  }

  get activeDesktopDailyIndexInSorted(): number {
    if (!this.desktopActiveDailyReport?.id) return -1;
    return this.sortedDailyReports.findIndex((d) => d.id === this.desktopActiveDailyReport?.id);
  }

  get hasPrevDesktopDaily(): boolean {
    return this.activeDesktopDailyIndexInSorted > 0;
  }

  get hasNextDesktopDaily(): boolean {
    const idx = this.activeDesktopDailyIndexInSorted;
    return idx >= 0 && idx < this.sortedDailyReports.length - 1;
  }

  private getSavedLeftPaneMode(): 'TABLE' | 'PREVIEW' | null {
    try {
      const val = localStorage.getItem(FISCAL_LEFT_PANE_STORAGE_KEY);
      if (val === 'TABLE' || val === 'PREVIEW') return val;
    } catch {
      // Ignore storage errors
    }
    return null;
  }

  private saveLeftPaneMode(mode: 'TABLE' | 'PREVIEW'): void {
    try {
      localStorage.setItem(FISCAL_LEFT_PANE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
  }

  onLeftPaneModeChange(mode: 'TABLE' | 'PREVIEW'): void {
    if (mode === 'PREVIEW' && !this.hasAnyDesktopAttachment) return;
    this.desktopLeftPaneMode = mode;
    this.saveLeftPaneMode(mode);
    if (mode === 'TABLE' && this.desktopActiveDailyReport?.id) {
      scrollActiveFinancesRowIntoView(`fiscal-daily-${this.desktopActiveDailyReport.id}`, 'auto', 50);
    }
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDailyId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDailyId = null;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveMonthReport = null;
      this.desktopActiveDailyReport = undefined;
      this.desktopActiveDailyIndex = -1;
      this.desktopDailyAttachment = undefined;
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingDaily(dir: 'PREV' | 'NEXT'): Promise<void> {
    if (!this.desktopActiveMonthReport) return;
    const idx = this.activeDesktopDailyIndexInSorted;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.sortedDailyReports.length) return;
    const nextDaily = this.sortedDailyReports[nextIdx];
    const origIdx = this.getDailyReportOriginalIndex(nextDaily);
    await this.editDailyReport(this.desktopActiveMonthReport, nextDaily, origIdx, undefined, { scrollToRow: true });
  }

  onDesktopDailySaved(ev: { savedReport: FiscalMonthlyReport; savedDailyId: string }): void {
    this.replaceSavedReport(ev.savedReport);
    this.desktopActiveMonthReport = ev.savedReport;
    const savedDaily = (ev.savedReport.dailyReports || []).find((d) => d.id === ev.savedDailyId);
    this.desktopActiveDailyReport = savedDaily;
    this.desktopActiveDailyIndex = savedDaily ? (ev.savedReport.dailyReports || []).indexOf(savedDaily) : -1;
    this.desktopDailyAttachment = savedDaily?.reportAttachment ? { ...savedDaily.reportAttachment } : undefined;
    this.highlightedDailyId = ev.savedDailyId || null;
    this.scheduleClearHighlight();
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveMonthReport = null;
    this.desktopActiveDailyReport = undefined;
    this.desktopActiveDailyIndex = -1;
    this.desktopDailyAttachment = undefined;
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canClose) return;
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadFiscalReports(this.stateService.activeYear, { silent: true });
    }
  }

  async addDailyReport(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    if (this.isDesktopViewport) {
      if (this.isDesktopWorkspaceOpen) {
        const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
        if (!canContinue) return;
      }
      const savedPref = this.getSavedLeftPaneMode();
      const hasAtt = Boolean(monthReport.reportAttachment?.url || monthReport.reportAttachment?.s3Key);
      this.desktopActiveMonthReport = monthReport;
      this.desktopActiveDailyReport = undefined;
      this.desktopActiveDailyIndex = -1;
      this.desktopDailyAttachment = undefined;
      this.desktopPreviewScope = hasAtt ? 'MONTHLY' : 'DAILY';
      this.desktopLeftPaneMode = hasAtt && savedPref === 'PREVIEW' ? 'PREVIEW' : 'TABLE';
      this.isDesktopWorkspaceOpen = true;
      return;
    }

    const modal = await this.modalCtrl.create({
      component: FiscalDailyReportModalComponent,
      componentProps: {
        monthReport,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedReport) {
      this.replaceSavedReport(data.savedReport);
    }
  }

  async editDailyReport(
    monthReport: FiscalMonthlyReport,
    daily: FiscalDailyReport,
    index: number,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();

    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      const hasDailyAtt = Boolean(daily.reportAttachment?.url || daily.reportAttachment?.s3Key);
      const hasMonthAtt = Boolean(monthReport.reportAttachment?.url || monthReport.reportAttachment?.s3Key);
      if (wasOpen) {
        if (this.desktopActiveDailyReport?.id === daily.id && this.desktopActiveMonthReport?.id === monthReport.id) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      } else {
        const savedPref = this.getSavedLeftPaneMode();
        this.desktopLeftPaneMode = (hasDailyAtt || hasMonthAtt) && savedPref === 'PREVIEW' ? 'PREVIEW' : 'TABLE';
      }
      this.desktopActiveMonthReport = monthReport;
      this.desktopActiveDailyReport = daily;
      this.desktopActiveDailyIndex = index;
      this.desktopDailyAttachment = daily.reportAttachment ? { ...daily.reportAttachment } : undefined;
      this.desktopPreviewScope = hasDailyAtt ? 'DAILY' : 'MONTHLY';
      this.highlightedDailyId = daily.id || null;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (daily.id && this.desktopLeftPaneMode === 'TABLE' && (!wasOpen || options?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`fiscal-daily-${daily.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: FiscalDailyReportModalComponent,
      componentProps: {
        monthReport,
        dailyReport: daily,
        dailyIndex: index,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedReport) {
      this.replaceSavedReport(data.savedReport);
    }
  }

  async deleteDailyReport(
    monthReport: FiscalMonthlyReport,
    daily: FiscalDailyReport,
    index: number,
    event?: MouseEvent
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const reportNo = daily.reportNumber || daily.dailyReportNumber || String(index + 1);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.FISCAL.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.FISCAL.CONFIRM_DELETE_MSG', { num: reportNo }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loading = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.DELETING')
            });
            await loading.present();
            try {
              const updated = new FiscalMonthlyReport(monthReport);
              const idx = updated.dailyReports.findIndex((r) => r.id === daily.id);
              if (idx >= 0) {
                updated.dailyReports.splice(idx, 1);
              } else if (index >= 0 && index < updated.dailyReports.length) {
                updated.dailyReports.splice(index, 1);
              }
              updated.recalculateMonthlyTotals();

              const saved = await this.financesService.saveFiscalReport(updated);
              this.replaceSavedReport(saved);
              if (daily.id) {
                this.financesService.notifyEntityDeleted({
                  kind: 'FISCAL_DAILY_REPORT',
                  id: daily.id,
                  parentId: monthReport.id
                });
              }
              if (this.isDesktopWorkspaceOpen && this.desktopActiveMonthReport?.id === monthReport.id) {
                if (
                  this.desktopActiveDailyReport &&
                  (this.desktopActiveDailyReport.id === daily.id ||
                    (!this.desktopActiveDailyReport.id && this.desktopActiveDailyIndex === index))
                ) {
                  this.closeDesktopWorkspace();
                } else if (this.desktopActiveDailyReport) {
                  this.desktopActiveMonthReport = saved;
                  this.desktopActiveDailyIndex = (saved.dailyReports || []).findIndex(
                    (r) => r.id === this.desktopActiveDailyReport?.id
                  );
                }
              }

              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.FISCAL.DELETE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 4000,
                color: 'danger'
              });
              await toast.present();
            } finally {
              await loading.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  startEditingMonthlyNotes(monthReport: FiscalMonthlyReport): void {
    if (!this.canEdit || this.isArchived) return;
    this.monthlyNotesDraft = monthReport.notes || '';
    this.editingMonthlyNotes = true;
  }

  cancelEditingMonthlyNotes(): void {
    this.editingMonthlyNotes = false;
  }

  async saveMonthlyNotes(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived || this.savingMonthlyNotes) return;

    this.savingMonthlyNotes = true;
    try {
      const updated = new FiscalMonthlyReport(monthReport);
      updated.notes = (this.monthlyNotesDraft || '').trim();
      const saved = await this.financesService.saveFiscalReport(updated);
      this.replaceSavedReport(saved);
      this.editingMonthlyNotes = false;

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.NOTES_SAVED'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.savingMonthlyNotes = false;
    }
  }

  async unlinkTransactionFromMonth(monthReport: FiscalMonthlyReport, txId: string): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const updated = new FiscalMonthlyReport(monthReport);
    updated.linkedTransactions = (updated.linkedTransactions || []).filter((lt) => lt.txId !== txId);
    const saved = await this.financesService.saveFiscalReport(updated);
    this.replaceSavedReport(saved);
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('FINANCES.FISCAL.TX_UNLINKED_SUCCESS'),
      duration: 2200,
      color: 'success'
    });
    await toast.present();
  }

  get isGrossCalculationMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  getDailyAllocationDisplayAmount(daily: FiscalDailyReport, alloc: any): number {
    const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
    if (this.isGrossCalculationMode) {
      return gross;
    }
    const net = Number(alloc?.allocatedNetAmount);
    if (!isNaN(net) && (net > 0 || (daily.netAmount || 0) === 0)) {
      return net;
    }
    if (daily.grossAmount > 0 && gross > 0) {
      return Math.round((gross / daily.grossAmount) * (daily.netAmount || 0) * 100) / 100;
    }
    return 0;
  }

  isMonthUnsettled(rep: FiscalMonthlyReport): boolean {
    const list = rep?.dailyReports || [];
    if (list.length === 0) return false;
    return list.some((d) => evaluateFiscalDailyReconciliation(d, this.isGrossCalculationMode).status !== 'PAID');
  }

  isDailyDiscrepancy(d: FiscalDailyReport): boolean {
    return evaluateFiscalDailyReconciliation(d, this.isGrossCalculationMode).status === 'DISCREPANCY';
  }

  isDailyPaid(d: FiscalDailyReport): boolean {
    return evaluateFiscalDailyReconciliation(d, this.isGrossCalculationMode).status === 'PAID';
  }

  isDailyPartiallyPaid(d: FiscalDailyReport): boolean {
    return evaluateFiscalDailyReconciliation(d, this.isGrossCalculationMode).status === 'PARTIALLY_PAID';
  }

  getDailyDiscrepancyTooltip(d: FiscalDailyReport): string {
    const summary = evaluateFiscalDailyReconciliation(d, this.isGrossCalculationMode);
    if (summary.status !== 'DISCREPANCY') return '';
    const currency = 'PLN';
    const reasons: string[] = [];
    if (summary.paymentDiscrepancy) {
      reasons.push(
        this.translate.instant('FINANCES.DOCUMENTS.DISCREPANCY_PAYMENT_HINT', {
          paid: summary.paidAmount.toFixed(2),
          gross: summary.grossAmount.toFixed(2),
          currency
        })
      );
    }
    if (summary.missingAllocationOnSettledPayment) {
      reasons.push(this.translate.instant('FINANCES.DOCUMENTS.DISCREPANCY_NO_ALLOC_HINT'));
    } else if (summary.allocationDiscrepancy) {
      reasons.push(
        this.translate.instant('FINANCES.DOCUMENTS.DISCREPANCY_ALLOC_HINT', {
          allocated: summary.allocatedTotal.toFixed(2),
          target: summary.targetAllocationTotal.toFixed(2),
          delta: summary.allocationDelta.toFixed(2),
          currency
        })
      );
    }
    return reasons.join(' • ');
  }

  shouldShowDailyLinkedTxAmount(daily: FiscalDailyReport, lt: FiscalLinkedTransaction): boolean {
    if ((daily.linkedTransactions?.length || 0) > 1) return true;
    return Math.abs((Number(lt.amount) || 0) - (Number(daily.grossAmount) || 0)) > 0.01;
  }

  getLinkedTxTooltip(lt: FiscalLinkedTransaction): string {
    const parts: string[] = [];
    if (lt.counterparty) parts.push(lt.counterparty);
    if (lt.transferTitle && lt.transferTitle !== lt.counterparty) parts.push(lt.transferTitle);
    const amt = Number(lt.amount);
    if (!isNaN(amt) && amt > 0) parts.push(`${amt.toFixed(2)} PLN`);
    parts.push(this.translate.instant('FINANCES.DOCUMENTS.JUMP_TX_TITLE'));
    return parts.join(' • ');
  }

  jumpToBudgetLine(code: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async jumpToTransaction(txId: string, txDate?: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!txId) return;
    if (this.isDesktopWorkspaceOpen) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
      if (!canContinue) return;
    }
    const parsedYear = txDate && /^\d{4}/.test(txDate) ? Number(txDate.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.stateService.activeYear;
    this.navService.jumpToTransaction(
      txId,
      targetYear,
      this.isDesktopWorkspaceOpen ? { openEditor: true } : undefined
    );
  }

  isAttachmentImage(att?: DocumentAttachmentItem): boolean {
    if (!att) return false;
    if (att.contentType?.toLowerCase().startsWith('image/')) return true;
    const name = (att.fileName || att.name || '').toLowerCase();
    return name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg');
  }

  formatFileSize(bytes?: number): string {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async uploadMonthlyAttachment(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const file = await this.triggerFileInput('.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg');
    if (!file) return;
    await this.uploadMonthlyAttachmentFile(monthReport, file);
  }

  async scanMonthlyAttachment(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const mPad = String(monthReport.monthNumber || 1).padStart(2, '0');
    const file = await openDocumentScannerModal(
      this.modalCtrl,
      `raport_miesieczny_${monthReport.year}_${mPad}.pdf`
    );
    if (file) {
      await this.uploadMonthlyAttachmentFile(monthReport, file);
    }
  }

  async promptReplaceMonthlyAttachment(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const sheet = await this.actionSheetCtrl.create({
      header: this.translate.instant('FINANCES.FISCAL.REPLACE_ATTACHMENT_TITLE'),
      buttons: [
        {
          text: this.translate.instant('FINANCES.FISCAL.REPLACE_FROM_DISK_BTN'),
          icon: 'cloud-upload-outline',
          handler: () => {
            void this.uploadMonthlyAttachment(monthReport);
          }
        },
        {
          text: this.translate.instant('FINANCES.SCANNER.SCAN_TO_PDF_BTN'),
          icon: 'scan-outline',
          handler: () => {
            void this.scanMonthlyAttachment(monthReport);
          }
        },
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        }
      ]
    });
    await sheet.present();
  }

  private async uploadMonthlyAttachmentFile(monthReport: FiscalMonthlyReport, file: File): Promise<void> {
    if (!this.canEdit || this.isArchived || !file) return;

    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const allowedExts = ['pdf', 'png', 'jpg', 'jpeg'];
    const allowedMimes = ['application/pdf', 'image/png', 'image/jpeg'];
    if (!allowedExts.includes(ext) && !allowedMimes.includes(file.type)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.INVALID_ATTACHMENT_TYPE'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const loader = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.UPLOADING')
    });
    await loader.present();

    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      const updated = new FiscalMonthlyReport(monthReport);
      updated.reportAttachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || (ext === 'pdf' ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext}`),
        s3Key: uploadRes.s3Key,
        url: uploadRes.url,
        uploadedAt: new Date().toISOString()
      };

      const saved = await this.financesService.saveFiscalReport(updated);
      this.replaceSavedReport(saved);

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.ATTACHMENT_UPLOAD_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      console.error('Failed to upload monthly fiscal report attachment', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('FINANCES.FISCAL.ATTACHMENT_UPLOAD_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loader.dismiss();
    }
  }

  async removeMonthlyAttachment(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived || !monthReport.reportAttachment) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.FISCAL.CONFIRM_REMOVE_ATTACHMENT_TITLE'),
      message: this.translate.instant('FINANCES.FISCAL.CONFIRM_REMOVE_ATTACHMENT_MSG', {
        month: monthReport.getMonthName(this.app.currentLanguage)
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loader = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.DELETING')
            });
            await loader.present();
            try {
              const updated = new FiscalMonthlyReport(monthReport);
              updated.reportAttachment = undefined;
              const saved = await this.financesService.saveFiscalReport(updated);
              this.replaceSavedReport(saved);
              if (this.isDesktopWorkspaceOpen && this.desktopActiveMonthReport?.id === monthReport.id) {
                this.desktopActiveMonthReport = saved;
              }

              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.FISCAL.ATTACHMENT_REMOVE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
                color: 'danger'
              });
              await toast.present();
            } finally {
              await loader.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  private triggerFileInput(accept: string): Promise<File | null> {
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
}
