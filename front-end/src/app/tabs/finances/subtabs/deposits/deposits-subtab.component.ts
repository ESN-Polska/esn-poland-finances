import { Component, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ModalController, ToastController, AlertController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import {
  extractIsoYear,
  getTermDepositOriginYear,
  getTermDepositYearAmounts,
  isTermDepositVisibleInYear,
  TermDeposit,
  TermDepositYearAmounts
} from '@models/subledgers.model';
import { AppPermission } from '@models/configurations.model';
import { DepositEditModalComponent } from '../../modals/deposit-edit-modal/deposit-edit-modal.component';
import { attachSubtabKeepAliveSync, SubtabKeepAliveHandle } from '../../utils/subtab-lifecycle.util';
import { fetchNbpRateBeforeToday, NbpClientRateResult } from '../../utils/nbp-currency.util';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, formatExportAmount } from '../../utils/finances-table-export.util';
import {
  FINANCES_HIGHLIGHT_DURATION_MS,
  confirmFinancesDrawerContinue,
  isFinancesDesktopViewport,
  scrollActiveFinancesRowIntoView
} from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-deposits-subtab',
  templateUrl: './deposits-subtab.component.html',
  styleUrls: ['./deposits-subtab.component.scss']
})
export class DepositsSubtabComponent implements OnInit, OnDestroy {
  @ViewChild(DepositEditModalComponent) drawerEditorRef?: DepositEditModalComponent;
  public stateService = inject(FinancesStateService);
  private navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private translate = inject(TranslateService);

  deposits: TermDeposit[] = [];
  loading: boolean = true;
  readonly skeletonRows = Array.from({ length: 8 });
  sortOrder: 'desc' | 'asc' = 'desc';
  highlightedDepositId: string | null = null;
  currentNbpRate: NbpClientRateResult | null = null;
  fallbackEurRate: number = 1;
  private activeLoadedYear: number | null = null;
  private pendingTargetId: string | null = null;
  private pendingOpenTargetId: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;

  // Desktop split-workspace drawer state
  isDesktopWorkspaceOpen: boolean = false;
  desktopActiveDeposit?: TermDeposit;

  private loadSeq = 0;
  private keepAliveSync?: SubtabKeepAliveHandle;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.restoreViewState(this.stateService.activeYear);

    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.pendingTargetId = snapTarget;
      this.stateService.cancelPendingScrollRestore('DEPOSITS');
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'DEPOSITS' && target.targetId) {
          this.stateService.cancelPendingScrollRestore('DEPOSITS');
          this.pendingTargetId = target.targetId;
          if (target.openEditor) {
            this.pendingOpenTargetId = target.targetId;
          } else if (this.isDesktopWorkspaceOpen && this.desktopActiveDeposit?.id !== target.targetId) {
            if (!this.drawerEditorRef?.hasUnsavedChanges()) {
              this.pendingOpenTargetId = target.targetId;
            } else {
              this.isDesktopWorkspaceOpen = false;
              this.desktopActiveDeposit = undefined;
            }
          }
          if (!this.loading && this.deposits.length > 0) {
            this.resolveHighlightTarget(target.targetId);
          }
        }
      })
    );

    this.keepAliveSync = attachSubtabKeepAliveSync({
      subtab: 'DEPOSITS',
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
      load: (year, opts) => this.loadDeposits(year, opts)
    });
    this.subs.push(this.keepAliveSync.subscription);

    this.subs.push(
      this.financesService.entityDeleted$.subscribe((ev) => {
        if (
          ev.kind === 'SUBLEDGER' &&
          ev.subledgerType === 'deposits' &&
          this.isDesktopWorkspaceOpen &&
          this.desktopActiveDeposit?.id === ev.id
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
    const saved = this.stateService.getSubtabViewState('DEPOSITS', year);
    if (saved.sortOrder !== undefined) this.sortOrder = saved.sortOrder;
    else if (opts?.resetIfUnset) this.sortOrder = 'desc';
  }

  private saveViewState(year: number = this.activeLoadedYear ?? this.stateService.activeYear): void {
    this.stateService.saveSubtabViewState('DEPOSITS', { sortOrder: this.sortOrder }, year);
  }

  private resolveHighlightTarget(targetId: string): void {
    if (!this.deposits.some((d) => d.id === targetId)) return;
    this.highlightedDepositId = targetId;
    this.pendingTargetId = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDepositId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
    scrollActiveFinancesRowIntoView(`deposit-${targetId}`, 'smooth', 100);
    if (this.pendingOpenTargetId === targetId && this.canEdit && !this.isArchived) {
      this.pendingOpenTargetId = null;
      const targetDep = this.deposits.find((d) => d.id === targetId);
      if (targetDep) {
        void this.openDepositModal(targetDep, { skipUnsavedCheck: true });
      }
    } else {
      this.pendingOpenTargetId = null;
    }
  }

  get canEdit(): boolean {
    return this.stateService.canEditSubtab('DEPOSITS');
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  async loadDeposits(year: number, options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const epochSnapshot = this.financesService.getDomainEpoch('DEPOSITS');
    const silent = Boolean(options?.silent);
    if (!silent) {
      this.loading = true;
    }
    const hadTarget = Boolean(this.pendingTargetId || this.highlightedDepositId);
    try {
      const [rows, nbpRate, budget] = await Promise.all([
        this.financesService.getDeposits(year),
        fetchNbpRateBeforeToday('EUR').catch(() => null),
        this.financesService.getBudget(year, { skipExecution: true }).catch(() => null)
      ]);
      if (seq !== this.loadSeq) return;
      this.deposits = this.sortDeposits(rows);
      if (
        this.isDesktopWorkspaceOpen &&
        this.desktopActiveDeposit?.id &&
        !this.drawerEditorRef?.hasUnsavedChanges()
      ) {
        const refreshed = this.deposits.find((d) => d.id === this.desktopActiveDeposit!.id);
        if (refreshed) {
          this.desktopActiveDeposit = refreshed;
        }
      }
      this.currentNbpRate = nbpRate;
      this.fallbackEurRate = Number(budget?.openingBalances?.eurExchangeRate) || 1;
      if (this.pendingTargetId) {
        this.resolveHighlightTarget(this.pendingTargetId);
      }
      this.saveViewState(year);
      this.keepAliveSync?.markLoaded(year, epochSnapshot);
    } catch (err: any) {
      if (seq !== this.loadSeq) return;
      console.error('Failed to load deposits', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DEPOSITS.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      if (seq === this.loadSeq) {
        if (!silent) {
          this.loading = false;
        }
        if (hadTarget || this.highlightedDepositId) {
          if (!silent) {
            this.stateService.cancelPendingScrollRestore('DEPOSITS');
          }
        } else {
          this.stateService.notifyContentRendered('DEPOSITS', year);
        }
      }
    }
  }

  private sortDeposits(list: TermDeposit[]): TermDeposit[] {
    const mult = this.sortOrder === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => (a.startDate || '').localeCompare(b.startDate || '') * mult);
  }

  toggleSortOrder(): void {
    this.stateService.cancelPendingScrollRestore('DEPOSITS');
    this.sortOrder = this.sortOrder === 'desc' ? 'asc' : 'desc';
    this.deposits = this.sortDeposits(this.deposits);
    this.saveViewState();
  }

  onSortChange(order: 'desc' | 'asc'): void {
    this.stateService.cancelPendingScrollRestore('DEPOSITS');
    this.sortOrder = order === 'asc' ? 'asc' : 'desc';
    this.deposits = this.sortDeposits(this.deposits);
    this.saveViewState();
  }

  getYearAmounts(d: TermDeposit): TermDepositYearAmounts {
    return getTermDepositYearAmounts(d, this.stateService.activeYear);
  }

  private isClosedInViewYear(d: TermDeposit): boolean {
    if (!d.status || d.status === 'ACTIVE') return false;
    const endYear =
      Number(d.endedAtYear) || extractIsoYear(d.maturityDate) || Number(d.year) || this.stateService.activeYear;
    return this.stateService.activeYear >= endYear;
  }

  get effectiveEurRate(): number {
    return Number(this.currentNbpRate?.rate) || this.fallbackEurRate || 1;
  }

  toPln(amount: number, currency?: string): number {
    const val = Number(amount) || 0;
    if ((currency || 'PLN').toUpperCase() !== 'EUR') return val;
    return Math.round(val * this.effectiveEurRate * 100) / 100;
  }

  get totalPrincipal(): number {
    return (
      Math.round(
        this.deposits
          .filter((d) => !this.isClosedInViewYear(d))
          .reduce((sum, d) => sum + this.toPln(this.getYearAmounts(d).openingPrincipal, d.currency), 0) * 100
      ) / 100
    );
  }

  get totalInterest(): number {
    return (
      Math.round(
        this.deposits.reduce((sum, d) => sum + this.toPln(this.getYearAmounts(d).yearInterest, d.currency), 0) * 100
      ) / 100
    );
  }

  get totalCurrentBalance(): number {
    return (
      Math.round(
        this.deposits.reduce((sum, d) => sum + this.toPln(this.getYearAmounts(d).currentBalance, d.currency), 0) * 100
      ) / 100
    );
  }

  getOriginYear(d: TermDeposit): number {
    return getTermDepositOriginYear(d);
  }

  isCarriedFromPreviousYear(d: TermDeposit): boolean {
    return this.getOriginYear(d) < this.stateService.activeYear;
  }

  getStatusLabelKey(status: TermDeposit['status'] | string | undefined): string {
    switch (status) {
      case 'ACTIVE':
        return 'FINANCES.DEPOSITS.STATUS_ACTIVE';
      case 'CLOSED':
        return 'FINANCES.DEPOSITS.STATUS_CLOSED';
      case 'BROKEN':
        return 'FINANCES.DEPOSITS.STATUS_BROKEN';
      case 'MATURED':
      default:
        return 'FINANCES.DEPOSITS.STATUS_COMPLETED';
    }
  }

  isPeriodicDeposit(d: TermDeposit): boolean {
    return d.capitalizationIntervalUnit !== 'AT_MATURITY' || (d.capitalizations?.length || 0) > 0;
  }

  getRateDisplay(d: TermDeposit): string {
    const isPl = (this.app.currentLanguage || 'pl').toLowerCase().startsWith('pl');
    const rate = Number(d.interestRate) || 0;
    if (rate <= 0) return '—';
    const str = rate.toFixed(2);
    return isPl ? `${str.replace('.', ',')}%` : `${str}%`;
  }

  hasPendingCapitalization(d: TermDeposit): boolean {
    const todayStr = new Date().toISOString().split('T')[0];
    if (d.capitalizations?.length > 0) {
      return d.capitalizations.some((c) => Boolean(c.date && c.date <= todayStr && c.isSettled === false));
    }
    return d.status === 'ACTIVE' && Boolean(d.maturityDate && d.maturityDate <= todayStr);
  }

  getCapitalizationLabel(d: TermDeposit): string {
    const unit = d.capitalizationIntervalUnit;
    const count = Math.max(1, Math.round(Number(d.capitalizationIntervalValue) || 1));

    const unitKeys: Record<string, { one: string; many: string }> = {
      DAYS: { one: 'FINANCES.DEPOSITS.INTERVAL_DAILY', many: 'FINANCES.DEPOSITS.INTERVAL_DAYS' },
      WEEKS: { one: 'FINANCES.DEPOSITS.INTERVAL_WEEKLY', many: 'FINANCES.DEPOSITS.INTERVAL_WEEKS' },
      MONTHS: { one: 'FINANCES.DEPOSITS.INTERVAL_MONTHLY', many: 'FINANCES.DEPOSITS.INTERVAL_MONTHS' },
      YEARS: { one: 'FINANCES.DEPOSITS.INTERVAL_YEARLY', many: 'FINANCES.DEPOSITS.INTERVAL_YEARS' }
    };

    const entry = unitKeys[unit];
    if (!entry) {
      return this.translate.instant('FINANCES.DEPOSITS.INTERVAL_MONTHS', { count: 3 });
    }
    return count === 1
      ? this.translate.instant(entry.one)
      : this.translate.instant(entry.many, { count });
  }

  getSettledPeriodsCount(d: TermDeposit): number {
    return (d.capitalizations || []).filter((c) => c.isSettled !== false).length;
  }

  async exportDeposits(format: 'CSV' | 'PDF'): Promise<void> {
    if (!this.stateService.canExportSubtab('DEPOSITS')) return;
    const isEn = this.app.currentLanguage === 'en';
    const lang = isEn ? 'en' : 'pl';
    if (format === 'PDF' && !(await this.app.ensureDocumentExportConfigured(lang))) return;
    const year = this.stateService.activeYear;
    const rows = this.deposits || [];

    const numberLocale = this.app.numberFormatLocale;
    const numberFormatMode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const calcAsLabel = this.translate.instant('REQUESTS.FIELDS.CALCULATED_AS');
    const isEur = (d: TermDeposit) => (d.currency || 'PLN').toUpperCase() === 'EUR';

    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.DEPOSITS')} (${year})`,
      subtitle: format === 'PDF' ? this.app.getExportOrganisationWithNip(lang) : '',
      footerOrgName: this.app.configurations?.exportFooterOrganisationName,
      footerMode: this.app.getExportPdfFooterMode(),
      filenameBase: `deposits_${year}`,
      rows,
      kpis: [
        { label: this.translate.instant('FINANCES.DEPOSITS.TOTAL_PRINCIPAL'), value: formatExportAmount(this.totalPrincipal, 'PLN', numberLocale, numberFormatMode) },
        { label: this.translate.instant('FINANCES.DEPOSITS.ACCRUED_INTEREST'), value: formatExportAmount(this.totalInterest, 'PLN', numberLocale, numberFormatMode, true) },
        { label: this.translate.instant('FINANCES.DEPOSITS.CURRENT_BALANCE_RIBBON'), value: formatExportAmount(this.totalCurrentBalance, 'PLN', numberLocale, numberFormatMode) }
      ],
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      numberFormatMode,
      numberLocale,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('FINANCES.DEPOSITS.NAME_LABEL'), value: (d: TermDeposit) => d.name || '' },
        { header: this.translate.instant('FINANCES.DEPOSITS.COL_PERIOD'), value: (d: TermDeposit) => `${(d.startDate || '').substring(0, 10)} - ${(d.maturityDate || '').substring(0, 10)}` },
        { header: this.translate.instant('FINANCES.DEPOSITS.COL_RATE'), value: (d: TermDeposit) => this.getRateDisplay(d) },
        {
          header: this.translate.instant('FINANCES.DEPOSITS.COL_PRINCIPAL'),
          value: (d: TermDeposit) => this.getYearAmounts(d).openingPrincipal,
          currency: (d: TermDeposit) => (d.currency || 'PLN').toUpperCase(),
          subValue: (d: TermDeposit) => (isEur(d) ? `${calcAsLabel} ${formatExportAmount(this.toPln(this.getYearAmounts(d).openingPrincipal, d.currency), 'PLN', numberLocale, numberFormatMode)}` : ''),
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.DEPOSITS.COL_INTEREST'),
          value: (d: TermDeposit) => this.getYearAmounts(d).yearInterest,
          currency: (d: TermDeposit) => (d.currency || 'PLN').toUpperCase(),
          subValue: (d: TermDeposit) => (isEur(d) ? `${calcAsLabel} ${formatExportAmount(this.toPln(this.getYearAmounts(d).yearInterest, d.currency), 'PLN', numberLocale, numberFormatMode)}` : ''),
          isNumeric: true
        },
        {
          header: this.translate.instant('FINANCES.DEPOSITS.COL_CURRENT_BALANCE'),
          value: (d: TermDeposit) => this.getYearAmounts(d).currentBalance,
          currency: (d: TermDeposit) => (d.currency || 'PLN').toUpperCase(),
          subValue: (d: TermDeposit) => (isEur(d) ? `${calcAsLabel} ${formatExportAmount(this.toPln(this.getYearAmounts(d).currentBalance, d.currency), 'PLN', numberLocale, numberFormatMode)}` : ''),
          isNumeric: true
        },
        { header: this.translate.instant('COMMON.CURRENCY'), value: (d: TermDeposit) => (d.currency || 'PLN').toUpperCase() },
        { header: this.translate.instant('COMMON.STATUS'), value: (d: TermDeposit) => this.translate.instant(this.getStatusLabelKey(d.status)) }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }

  get isDesktopViewport(): boolean {
    return isFinancesDesktopViewport();
  }

  get activeDesktopIndex(): number {
    if (!this.desktopActiveDeposit?.id) return -1;
    return this.deposits.findIndex((d) => d.id === this.desktopActiveDeposit?.id);
  }

  get hasPrevDesktopDeposit(): boolean {
    return this.activeDesktopIndex > 0;
  }

  get hasNextDesktopDeposit(): boolean {
    const idx = this.activeDesktopIndex;
    return idx >= 0 && idx < this.deposits.length - 1;
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDepositId = null;
      this.clearHighlightTimer = undefined;
    }, FINANCES_HIGHLIGHT_DURATION_MS);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDepositId = null;
  }

  onDesktopViewportShrink(): void {
    if (!this.isDesktopWorkspaceOpen) return;
    if (!this.drawerEditorRef?.hasUnsavedChanges()) {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveDeposit = undefined;
      this.clearHighlightNow();
    }
  }

  async onNavigateSiblingDeposit(dir: 'PREV' | 'NEXT'): Promise<void> {
    const idx = this.activeDesktopIndex;
    if (idx < 0) return;
    const nextIdx = dir === 'PREV' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= this.deposits.length) return;
    await this.openDepositModal(this.deposits[nextIdx], { scrollToRow: true });
  }

  onDesktopDepositSaved(saved: TermDeposit): void {
    const visibleNow = isTermDepositVisibleInYear(saved, this.stateService.activeYear);
    const without = this.deposits.filter((x) => x.id !== saved.id);
    this.deposits = visibleNow ? this.sortDeposits([...without, saved]) : without;
    if (visibleNow) {
      this.desktopActiveDeposit = saved;
      this.highlightedDepositId = saved.id;
      this.scheduleClearHighlight();
    } else {
      this.isDesktopWorkspaceOpen = false;
      this.desktopActiveDeposit = undefined;
      this.clearHighlightNow();
    }
  }

  private closeDesktopWorkspace(): void {
    this.isDesktopWorkspaceOpen = false;
    this.desktopActiveDeposit = undefined;
    this.clearHighlightNow();
  }

  async onDesktopPanelClosed(ev: { externalChanges?: boolean }): Promise<void> {
    const canClose = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
    if (!canClose) return;
    this.closeDesktopWorkspace();
    if (ev?.externalChanges) {
      await this.loadDeposits(this.stateService.activeYear, { silent: true });
    }
  }

  async addDeposit(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openDepositModal();
  }

  async editDeposit(d: TermDeposit, ev?: Event): Promise<void> {
    if (ev) ev.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    await this.openDepositModal(d);
  }

  private async openDepositModal(
    deposit?: TermDeposit,
    options?: { skipUnsavedCheck?: boolean; scrollToRow?: boolean }
  ): Promise<void> {
    if (this.isDesktopViewport) {
      const wasOpen = this.isDesktopWorkspaceOpen;
      if (wasOpen) {
        if (deposit && this.desktopActiveDeposit?.id === deposit.id) return;
        if (!deposit && !this.desktopActiveDeposit) return;
        if (!options?.skipUnsavedCheck) {
          const canSwitch = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this.drawerEditorRef);
          if (!canSwitch) return;
        }
      }
      this.desktopActiveDeposit = deposit;
      this.highlightedDepositId = deposit?.id || null;
      this.scheduleClearHighlight();
      this.isDesktopWorkspaceOpen = true;
      if (deposit?.id && (!wasOpen || options?.scrollToRow)) {
        scrollActiveFinancesRowIntoView(`deposit-${deposit.id}`, options?.scrollToRow ? 'smooth' : 'auto', 50);
      }
      return;
    }

    const modal = await this.modalCtrl.create({
      component: DepositEditModalComponent,
      componentProps: {
        deposit,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });

    await modal.present();
    const { data, role } = await modal.onDidDismiss();
    if (role === 'saved' && data?.savedDeposit) {
      const saved: TermDeposit = data.savedDeposit;
      const visibleNow = isTermDepositVisibleInYear(saved, this.stateService.activeYear);
      const without = this.deposits.filter((x) => x.id !== saved.id);
      this.deposits = visibleNow ? this.sortDeposits([...without, saved]) : without;
    }
  }

  async deleteDeposit(d: TermDeposit, ev?: Event): Promise<void> {
    if (ev) ev.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DEPOSITS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.DEPOSITS.CONFIRM_DELETE_MSG', {
        name: d.name
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            try {
              await this.financesService.deleteSubledgerItem('deposits', d.id);
              this.deposits = this.deposits.filter((x) => x.id !== d.id);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.DEPOSITS.DELETE_SUCCESS'),
                duration: 2000,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              console.error('Failed to delete deposit', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
                duration: 3000,
                color: 'danger'
              });
              await toast.present();
            }
          }
        }
      ]
    });
    await alert.present();
  }
}
