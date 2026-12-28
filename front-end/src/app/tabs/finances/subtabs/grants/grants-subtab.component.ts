import { Component, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { AlertController, LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { AppPermission } from '@models/configurations.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { GrantRecord } from '@models/subledgers.model';
import { AppService } from '../../../../app.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { GrantEditModalComponent } from '../../modals/grant-edit-modal/grant-edit-modal.component';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';
import {
  FinancesExportFilterChip,
  exportFinancesTableToCsv,
  exportFinancesTableToPdf,
  formatExportAmount
} from '../../utils/finances-table-export.util';
import { loadGrantPdfContext } from '../../utils/grant-summary-pdf-loader.util';
import { exportGrantSummaryToPdf } from '../../utils/grant-summary-pdf.util';
import { exportSingleGrantPackageZip } from '../../utils/documents-zip-loader.util';
import { MediaService } from '../../../../common/media.service';
import { NbpClientRateResult, fetchNbpRateBeforeToday } from '../../utils/nbp-currency.util';
import { SubtabKeepAliveHandle, attachSubtabKeepAliveSync } from '../../utils/subtab-lifecycle.util';

export type GrantStatusFilter = 'ALL' | 'OPEN' | 'SETTLED';
export type GrantScopeMode = 'YEAR' | 'ALL';

@Component({
  selector: 'app-grants-subtab',
  templateUrl: './grants-subtab.component.html',
  styleUrls: ['./grants-subtab.component.scss']
})
export class GrantsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(GrantEditModalComponent) drawerEditorRef?: GrantEditModalComponent;

  public stateService = inject(FinancesStateService);
  private navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  public app = inject(AppService);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  grants: GrantRecord[] = [];
  loading: boolean = true;
  exportingPdfId: string | null = null;
  exportingZipId: string | null = null;
  readonly skeletonRows = Array.from({ length: 6 });

  searchQuery: string = '';
  statusFilter: GrantStatusFilter = 'ALL';
  scopeMode: GrantScopeMode = 'YEAR';
  sortOrder: 'desc' | 'asc' = 'desc';
  currentNbpRate: NbpClientRateResult | null = null;
  fallbackEurRate: number = 4.3;

  highlightedGrantId: string | null = null;
  private pendingTargetId: string | null = null;
  private pendingOpenTargetId: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private activeLoadedYear: number | null = null;

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopActiveGrant?: GrantRecord;
  desktopActiveAttachments: DocumentAttachmentItem[] = [];
  desktopLeftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';

  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'];
    const snapOpen = this.route.snapshot.queryParams['openEditor'];
    if (snapTarget) {
      this.pendingTargetId = snapTarget;
      if (snapOpen === '1' || snapOpen === 'true') {
        this.pendingOpenTargetId = snapTarget;
      }
      this.stateService.cancelPendingScrollRestore('GRANTS');
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'GRANTS' && target.targetId) {
          this.stateService.cancelPendingScrollRestore('GRANTS');
          this.pendingTargetId = target.targetId;
          if (target.openEditor) {
            this.pendingOpenTargetId = target.targetId;
          } else if (this.isDesktopWorkspaceOpen && this.desktopActiveGrant?.id !== target.targetId) {
            if (!this.drawerEditorRef?.hasUnsavedChanges()) {
              this.pendingOpenTargetId = target.targetId;
            } else {
              this.isDesktopWorkspaceOpen = false;
              this.desktopActiveGrant = undefined;
            }
          }
          if (!this.loading && this.grants.length > 0) {
            this.resolveHighlightTarget(target.targetId);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'GRANTS',
      stateService: this.stateService,
      financesService: this.financesService,
      isLoading: () => this.loading,
      canSilentReload: () => !this.isDesktopWorkspaceOpen || !this.drawerEditorRef?.hasUnsavedChanges(),
      onYearChanged: (year, prevYear) => {
        if (prevYear !== null) {
          this.saveViewState(prevYear);
          this.closeDesktopWorkspace();
          this.restoreViewState(year, { resetIfUnset: true });
        }
        this.activeLoadedYear = year;
      },
      load: (year, opts) => this.loadGrants(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (
          ev.kind === 'SUBLEDGER' &&
          ev.subledgerType === 'grants' &&
          this.isDesktopWorkspaceOpen &&
          this.desktopActiveGrant?.id === ev.id
        ) {
          this.closeDesktopWorkspace();
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.saveViewState();
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
  }

  private restoreViewState(year: number, opts?: { resetIfUnset?: boolean }): void {
    const saved = this.stateService.getSubtabViewState('GRANTS', year);
    const reset = Boolean(opts?.resetIfUnset);
    if (saved.searchQuery !== undefined) this.searchQuery = saved.searchQuery;
    else if (reset) this.searchQuery = '';
    const savedStatus = saved.filters?.['statusFilter'];
    if (savedStatus !== undefined) this.statusFilter = savedStatus as GrantStatusFilter;
    else if (reset) this.statusFilter = 'ALL';
    if (saved.sortOrder !== undefined) this.sortOrder = saved.sortOrder;
    else if (reset) this.sortOrder = 'desc';
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState(
      'GRANTS',
      {
        searchQuery: this.searchQuery,
        sortOrder: this.sortOrder,
        filters: { statusFilter: this.statusFilter }
      },
      year
    );
  }

  async loadGrants(
    year: number = this.stateService.activeYear,
    options?: { silent?: boolean; forceRefresh?: boolean }
  ): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('GRANTS');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }

    try {
      const [grantsList, nbpRes] = await Promise.all([
        this.financesService.getGrants(year, {
          includeAllYears: this.scopeMode === 'ALL',
          forceRefresh: options?.forceRefresh
        }),
        fetchNbpRateBeforeToday('EUR').catch(() => null)
      ]);
      if (seq !== this.loadSeq) return;

      if (nbpRes?.rate) {
        this.currentNbpRate = nbpRes;
        this.fallbackEurRate = nbpRes.rate;
      }
      this.grants = grantsList || [];
      this.keepAliveSync?.markLoaded(year, epochSnapshot);

      if (this.pendingTargetId) {
        this.resolveHighlightTarget(this.pendingTargetId);
      }

      if (this.isDesktopWorkspaceOpen && this.desktopActiveGrant?.id && !this.drawerEditorRef?.hasUnsavedChanges()) {
        const refreshed = this.grants.find((g) => g.id === this.desktopActiveGrant!.id);
        if (refreshed) {
          this.desktopActiveGrant = refreshed;
          this.syncDesktopAttachments(refreshed);
        }
      }
    } catch {
      if (!silent) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.GRANTS.LOAD_ERROR'),
          duration: 3000,
          color: 'danger'
        });
        await toast.present();
      }
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) this.loading = false;
        if (this.pendingTargetId || this.highlightedGrantId) {
          this.stateService.cancelPendingScrollRestore('GRANTS');
        } else {
          this.stateService.notifyContentRendered('GRANTS', year);
        }
      }
    }
  }

  private resolveHighlightTarget(targetId: string): void {
    const targetGrant = this.grants.find((g) => g.id === targetId);
    if (!targetGrant) {
      if (this.scopeMode !== 'ALL') {
        this.scopeMode = 'ALL';
        void this.loadGrants(this.stateService.activeYear, { forceRefresh: true });
      } else {
        this.pendingTargetId = null;
        this.pendingOpenTargetId = null;
      }
      return;
    }
    this.highlightedGrantId = targetId;
    this.pendingTargetId = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedGrantId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
    scrollActiveFinancesRowIntoView(`grant-${targetId}`, 'smooth', 100);
    if (this.pendingOpenTargetId === targetId) {
      this.pendingOpenTargetId = null;
      void this.editGrant(targetGrant, undefined, { skipUnsavedCheck: true });
    } else {
      this.pendingOpenTargetId = null;
    }
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('GRANTS');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  get filteredGrants(): GrantRecord[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    const list = (this.grants || []).filter((g) => {
      if (this.statusFilter !== 'ALL' && g.status !== this.statusFilter) return false;
      if (!q) return true;
      return (
        matchesSearch(g.code, q) ||
        matchesSearch(g.name, q) ||
        matchesSearch(g.grantor, q) ||
        matchesSearch(g.agreementNumber, q) ||
        matchesSearch(g.description, q)
      );
    });
    const mult = this.sortOrder === 'asc' ? 1 : -1;
    return list.sort((a, b) => {
      const cmp = (a.startDate || '').localeCompare(b.startDate || '') * mult;
      if (cmp !== 0) return cmp;
      return (a.code || '').localeCompare(b.code || '', 'pl') * mult;
    });
  }

  private toPln(amount: number, currency?: string): number {
    const val = Number(amount) || 0;
    if ((currency || 'PLN').toUpperCase() === 'EUR') {
      return Math.round(val * this.fallbackEurRate * 100) / 100;
    }
    return Math.round(val * 100) / 100;
  }

  get openGrantsCount(): number {
    return this.filteredGrants.filter((g) => g.status === 'OPEN').length;
  }

  get totalGrantPlannedPln(): number {
    return Math.round(
      this.filteredGrants.reduce((s, g) => s + this.toPln(g.totalGrantPlanned, g.currency), 0) * 100
    ) / 100;
  }

  get totalFromGrantExecutedPln(): number {
    return Math.round(
      this.filteredGrants.reduce((s, g) => s + this.toPln(g.totalFromGrantExecuted, g.currency), 0) * 100
    ) / 100;
  }

  get totalOwnFundsExecutedPln(): number {
    return Math.round(
      this.filteredGrants.reduce((s, g) => s + this.toPln(g.totalOwnFundsExecuted, g.currency), 0) * 100
    ) / 100;
  }

  get totalReceivedPayoutsPln(): number {
    return Math.round(
      this.filteredGrants.reduce((s, g) => s + this.toPln(g.totalReceivedPayouts, g.currency), 0) * 100
    ) / 100;
  }

  onScopeModeChange(mode: GrantScopeMode): void {
    this.scopeMode = mode;
    void this.loadGrants(this.stateService.activeYear);
  }

  onFiltersChanged(): void {
    this.saveViewState();
  }

  resetFilters(): void {
    this.searchQuery = '';
    this.statusFilter = 'ALL';
    this.saveViewState();
  }

  get hasActiveFilters(): boolean {
    return Boolean(this.searchQuery.trim() || this.statusFilter !== 'ALL');
  }

  getProgressPct(g: GrantRecord): number {
    const plan = Number(g.totalGrantPlanned) || 0;
    const exec = Number(g.totalFromGrantExecuted) || 0;
    if (plan <= 0) return exec > 0 ? 100 : 0;
    return Math.min(100, Math.round((exec / plan) * 100));
  }

  getOwnFundsProgressPct(g: GrantRecord): number {
    const plan = Number(g.totalOwnFundsPlanned) || 0;
    const exec = Number(g.totalOwnFundsExecuted) || 0;
    if (plan <= 0) return exec > 0 ? 100 : 0;
    return Math.min(100, Math.round((exec / plan) * 100));
  }

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get activeDesktopIndex(): number {
    if (!this.desktopActiveGrant?.id) return -1;
    return this.filteredGrants.findIndex((g) => g.id === this.desktopActiveGrant?.id);
  }

  get hasPrevDesktopGrant(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopGrant(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.filteredGrants.length - 1;
  }

  private syncDesktopAttachments(g?: GrantRecord): void {
    this.desktopActiveAttachments = g
      ? [
          ...(g.offerAttachments || []),
          ...(g.contractAttachments || []),
          ...(g.reportAttachments || [])
        ]
      : [];
    if (this.desktopLeftPaneMode === 'PREVIEW' && this.desktopActiveAttachments.length === 0) {
      this.desktopLeftPaneMode = 'TABLE';
    }
  }

  onLeftPaneModeChange(mode: 'TABLE' | 'PREVIEW'): void {
    this.desktopLeftPaneMode = mode;
  }

  onDesktopAttachmentsUpdated(atts: DocumentAttachmentItem[]): void {
    this.desktopActiveAttachments = [...atts];
    if (this.desktopLeftPaneMode === 'PREVIEW' && this.desktopActiveAttachments.length === 0) {
      this.desktopLeftPaneMode = 'TABLE';
    }
  }

  async addGrant(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openGrantModal(undefined);
  }

  async editGrant(
    g: GrantRecord,
    event?: MouseEvent,
    options?: { skipUnsavedCheck?: boolean }
  ): Promise<void> {
    if (event) event.stopPropagation();
    await this.openGrantModal(g, options);
  }

  private async openGrantModal(
    g?: GrantRecord,
    options?: { skipUnsavedCheck?: boolean }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (g && this.desktopActiveGrant?.id === g.id) return;
        if (!g && !this.desktopActiveGrant) return;
        if (!options?.skipUnsavedCheck) {
          const canContinue = await confirmFinancesDrawerContinue(
            this.alertCtrl,
            this.translate,
            this.drawerEditorRef
          );
          if (!canContinue) return;
        }
      }
      this.desktopActiveGrant = g;
      this.syncDesktopAttachments(g);
      this.isDesktopWorkspaceOpen = true;
      if (g?.id && !wasOpen) {
        scrollActiveFinancesRowIntoView(`grant-${g.id}`, 'auto', 50);
      }
      return;
    }

    const epochBefore = this.financesService.getDomainEpoch('GRANTS');
    const modal = await this.modalCtrl.create({
      component: GrantEditModalComponent,
      componentProps: {
        grant: g,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedGrant || epochBefore !== this.financesService.getDomainEpoch('GRANTS')) {
      await this.loadGrants(this.stateService.activeYear, { silent: true, forceRefresh: true });
    }
  }

  async onNavigateSiblingGrant(direction: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    const nextIdx = direction === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.filteredGrants.length) return;
    const canContinue = await confirmFinancesDrawerContinue(
      this.alertCtrl,
      this.translate,
      this.drawerEditorRef
    );
    if (!canContinue) return;
    const next = this.filteredGrants[nextIdx];
    this.desktopActiveGrant = next;
    this.syncDesktopAttachments(next);
    scrollActiveFinancesRowIntoView(`grant-${next.id}`, 'smooth', 80);
  }

  async onDesktopGrantSaved(saved: GrantRecord): Promise<void> {
    this.desktopActiveGrant = saved;
    this.syncDesktopAttachments(saved);
    await this.loadGrants(this.stateService.activeYear, { silent: true, forceRefresh: true });
  }

  onDesktopPanelClosed(_ev?: { saved?: boolean }): void {
    this.closeDesktopWorkspace();
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.closeDesktopWorkspace();
    }
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveGrant = undefined;
    this.desktopActiveAttachments = [];
    this.desktopLeftPaneMode = 'TABLE';
  }

  async deleteGrant(g: GrantRecord, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.GRANTS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.GRANTS.CONFIRM_DELETE_MSG', {
        name: g.name,
        code: g.code
      }),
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
              await this.financesService.deleteSubledgerItem('grants', g.id);
              await this.loadGrants(this.stateService.activeYear, { silent: true, forceRefresh: true });
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.GRANTS.DELETE_SUCCESS'),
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

  async exportGrantPdf(g: GrantRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.stateService.canExportSubtab('GRANTS')) return;
    if (!g?.id || this.exportingPdfId) return;
    const isEn = this.app.currentLanguage === 'en';
    if (!(await this.app.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    this.exportingPdfId = g.id;
    try {
      const ctx = await loadGrantPdfContext(this.financesService, g);
      const ok = exportGrantSummaryToPdf({
        grant: ctx.grant,
        documents: ctx.documents,
        delegations: ctx.delegations,
        transactions: ctx.transactions,
        isEn,
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo(),
        appOrgName: this.app.configurations?.exportOrganisationName,
        exportOrgNip: this.app.configurations?.exportOrganisationNip,
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode()
      });
      if (!ok) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.GRANTS.EXPORT_SINGLE_PDF_ERROR'),
          duration: 3000,
          color: 'warning'
        });
        await toast.present();
      }
    } catch (err) {
      console.error('Failed to export grant summary PDF', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exportingPdfId = null;
    }
  }

  async exportGrantPackageZip(g: GrantRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.stateService.canExportSubtab('GRANTS')) return;
    if (!g?.id || this.exportingZipId) return;
    const isEn = this.app.currentLanguage === 'en';
    if (!(await this.app.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    this.exportingZipId = g.id;
    const loader = await this.loadingCtrl.create({
      message: this.translate.instant('FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_LOADING')
    });
    await loader.present();
    try {
      const res = await exportSingleGrantPackageZip({
        financesService: this.financesService,
        mediaService: this.mediaService,
        grant: g,
        isEn,
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo(),
        appOrgName: this.app.configurations?.exportOrganisationName,
        exportOrgNip: this.app.configurations?.exportOrganisationNip,
        footerOrgName: this.app.configurations?.exportFooterOrganisationName,
        footerMode: this.app.getExportPdfFooterMode()
      });
      const key =
        res.failedCount > 0
          ? 'FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_PARTIAL'
          : 'FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_SUCCESS';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(key, {
          filename: res.filename,
          failed: res.failedCount
        }),
        duration: 3500,
        color: res.failedCount > 0 ? 'warning' : 'success'
      });
      await toast.present();
    } catch (err) {
      console.error('Failed to export single grant ZIP package', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exportingZipId = null;
      await loader.dismiss();
    }
  }

  async exportGrants(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('GRANTS')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.filteredGrants;

    const activeFilters: FinancesExportFilterChip[] = [];
    if (this.searchQuery.trim()) {
      activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    }
    if (this.statusFilter !== 'ALL') {
      activeFilters.push({
        label: this.translate.instant('COMMON.STATUS'),
        value: this.translate.instant(
          this.statusFilter === 'SETTLED' ? 'FINANCES.GRANTS.STATUS_SETTLED' : 'FINANCES.GRANTS.STATUS_OPEN'
        )
      });
    }

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.GRANTS')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `grants_${year}`,
      rows,
      activeFilters,
      kpis: [
        { label: this.translate.instant('FINANCES.GRANTS.RIBBON_OPEN_COUNT'), value: `${this.openGrantsCount} / ${rows.length}` },
        {
          label: this.translate.instant('FINANCES.GRANTS.RIBBON_GRANT_PLANNED'),
          value: formatExportAmount(this.totalGrantPlannedPln, 'PLN', numberLocale, numberFormatMode)
        },
        {
          label: this.translate.instant('FINANCES.GRANTS.RIBBON_RECEIVED_PAYOUTS'),
          value: formatExportAmount(this.totalReceivedPayoutsPln, 'PLN', numberLocale, numberFormatMode)
        },
        {
          label: this.translate.instant('FINANCES.GRANTS.RIBBON_GRANT_EXECUTED'),
          value: `${formatExportAmount(this.totalFromGrantExecutedPln, 'PLN', numberLocale, numberFormatMode)} / ${formatExportAmount(this.totalOwnFundsExecutedPln, 'PLN', numberLocale, numberFormatMode)}`
        }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('FINANCES.GRANTS.FIELD_CODE'), value: (g: GrantRecord) => g.code || '' },
        {
          header: this.translate.instant('FINANCES.GRANTS.FIELD_NAME'),
          value: (g: GrantRecord) => g.name || '',
          subValue: (g: GrantRecord) => [g.grantor, g.agreementNumber].filter(Boolean).join(' • ')
        },
        {
          header: this.translate.instant('FINANCES.GRANTS.COL_PERIOD_BASIS'),
          value: (g: GrantRecord) => `${g.startDate || ''} - ${g.endDate || ''}`,
          subValue: (g: GrantRecord) =>
            this.translate.instant(g.calculationMode === 'NET' ? 'FINANCES.GRANTS.BASIS_NET' : 'FINANCES.GRANTS.BASIS_GROSS')
        },
        { header: this.translate.instant('COMMON.CURRENCY'), value: (g: GrantRecord) => g.currency || 'PLN' },
        {
          header: this.translate.instant('FINANCES.GRANTS.ITEM_PLAN_GRANT'),
          value: (g: GrantRecord) => Number(g.totalGrantPlanned) || 0,
          currency: (g: GrantRecord) => g.currency || 'PLN',
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.GRANTS.COL_PAYOUTS'),
          value: (g: GrantRecord) => Number(g.totalReceivedPayouts) || 0,
          currency: (g: GrantRecord) => g.currency || 'PLN',
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.GRANTS.COL_FROM_GRANT'),
          value: (g: GrantRecord) => Number(g.totalFromGrantExecuted) || 0,
          currency: (g: GrantRecord) => g.currency || 'PLN',
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.GRANTS.COL_OWN_FUNDS'),
          value: (g: GrantRecord) => Number(g.totalOwnFundsExecuted) || 0,
          currency: (g: GrantRecord) => g.currency || 'PLN',
          isNumeric: true
        },
        {
          header: this.translate.instant('COMMON.STATUS'),
          value: (g: GrantRecord) =>
            this.translate.instant(
              g.status === 'SETTLED' ? 'FINANCES.GRANTS.STATUS_SETTLED' : 'FINANCES.GRANTS.STATUS_OPEN'
            ),
          subValue: (g: GrantRecord) => g.settledDate || ''
        }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }
}
