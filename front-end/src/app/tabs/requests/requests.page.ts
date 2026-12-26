import { Component, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancialRequest, FinancialRequestType, RequestStatus } from '@models/financial-request.model';
import { AdvanceRecord, DelegationRecord, canUserSubmitAdvanceSettlement } from '@models/subledgers.model';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { RequestsService } from '../../services/requests.service';
import { FinancesService } from '../../services/finances.service';
import { MediaService } from '../../common/media.service';
import { AppService } from '../../app.service';
import { buildRequestRouteCommands } from './utils/request-route.util';
import { exportAdvanceSummaryToPdf } from '../finances/utils/advance-summary-pdf.util';
import { resolveMissingDocumentEurRates } from '../finances/utils/advance-summary-pdf-loader.util';

@Component({
  selector: 'app-requests-tab',
  templateUrl: './requests.page.html',
  styleUrls: ['./requests.page.scss']
})
export class RequestsPage implements OnInit, OnDestroy {
  public allRequests: FinancialRequest[] = [];
  public filteredRequests: FinancialRequest[] = [];
  public myAdvances: AdvanceRecord[] = [];
  public filteredAdvances: AdvanceRecord[] = [];
  public myDelegations: DelegationRecord[] = [];
  public filteredDelegations: DelegationRecord[] = [];
  public filteredSettlements: Array<
    | { kind: 'ADVANCE'; advance: AdvanceRecord; sortDate: string; sortNum: string }
    | { kind: 'DELEGATION'; delegation: DelegationRecord; sortDate: string; sortNum: string }
  > = [];
  public activeView: 'REQUESTS' | 'ADVANCES' = 'REQUESTS';
  public selectedStatus: string = 'ALL';
  public selectedType: string = 'ALL';
  public searchQuery: string = '';
  public selectedSettlementStatus: string = 'ALL';
  public selectedSettlementType: 'ALL' | 'ADVANCE' | 'DELEGATION' = 'ALL';
  public settlementsSearchQuery: string = '';
  public isLoading: boolean = true;
  public exportingAdvancePdfId: string | null = null;
  public pendingReviewCount = 0;
  public highlightedDelegationId: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private loadPromise: Promise<void> | null = null;
  private actionSummarySub?: Subscription;

  public readonly allRequestTypes: FinancialRequestType[] = [
    'INVOICE_REIMBURSEMENT',
    'INVOICE_TO_PAY',
    'ADVANCE_PAYMENT',
    'DELEGATION_SETTLEMENT'
  ];

  public readonly allSettlementTypes: Array<'ADVANCE' | 'DELEGATION'> = [
    'ADVANCE',
    'DELEGATION'
  ];

  public readonly allSettlementStatuses: string[] = [
    'REQUESTED',
    'CHANGES_REQUESTED',
    'DRAFT',
    'SUBMITTED',
    'ACCEPTED',
    'NONE',
    'SETTLED'
  ];

  public readonly allStatuses: RequestStatus[] = [
    'DRAFT',
    'SUBMITTED',
    'IN_REVIEW',
    'CHANGES_REQUESTED',
    'APPROVED',
    'PAID',
    'REJECTED'
  ];

  public get canAccessManage(): boolean {
    return this.requestsService.canViewAllRequests();
  }

  public get visibleSettlementTypes(): Array<'ADVANCE' | 'DELEGATION'> {
    if (this.isLoading) return this.allSettlementTypes;
    return this.allSettlementTypes.filter(
      (t) => t === this.selectedSettlementType || this.countSettlementsByType(t) > 0
    );
  }

  public get visibleRequestTypes(): FinancialRequestType[] {
    if (this.isLoading) return this.allRequestTypes;
    return this.allRequestTypes.filter(
      (t) => t === this.selectedType || this.countByType(t) > 0
    );
  }

  public get visibleSettlementStatuses(): string[] {
    if (this.isLoading) return this.allSettlementStatuses;
    return this.allSettlementStatuses.filter(
      (s) => s === this.selectedSettlementStatus || this.countSettlementsByStatus(s) > 0
    );
  }

  public get visibleRequestStatuses(): RequestStatus[] {
    if (this.isLoading) return this.allStatuses;
    return this.allStatuses.filter(
      (s) => s === this.selectedStatus || this.countByStatus(s) > 0
    );
  }

  public get isFiltered(): boolean {
    return !!this.searchQuery.trim() || this.selectedStatus !== 'ALL' || this.selectedType !== 'ALL';
  }

  public get isSettlementsFiltered(): boolean {
    return (
      !!this.settlementsSearchQuery.trim() ||
      this.selectedSettlementStatus !== 'ALL' ||
      this.selectedSettlementType !== 'ALL'
    );
  }

  public get totalRequestsForTypeFilter(): number {
    return this.selectedStatus === 'ALL'
      ? this.allRequests.length
      : this.allRequests.filter((r) => r.status === this.selectedStatus).length;
  }

  public get totalRequestsForStatusFilter(): number {
    return this.selectedType === 'ALL'
      ? this.allRequests.length
      : this.allRequests.filter((r) => r.requestType === this.selectedType).length;
  }

  public get totalSettlementsForTypeFilter(): number {
    if (this.selectedSettlementStatus === 'ALL') return this.totalSettlementsCount;
    const advCount = this.myAdvances.filter(
      (adv) => this.getEffectiveAdvanceStatus(adv) === this.selectedSettlementStatus
    ).length;
    const delCount = this.selectedSettlementStatus === 'SETTLED' ? this.myDelegations.length : 0;
    return advCount + delCount;
  }

  public get totalSettlementsForStatusFilter(): number {
    if (this.selectedSettlementType === 'ALL') return this.totalSettlementsCount;
    return this.selectedSettlementType === 'ADVANCE'
      ? this.myAdvances.length
      : this.myDelegations.length;
  }

  public get typeFilterText(): string {
    if (this.isLoading) {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (…)`;
    }
    if (this.selectedType === 'ALL') {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (${this.totalRequestsForTypeFilter})`;
    }
    const label = this.translate.instant('REQUESTS.TYPES_SHORT.' + this.selectedType) || this.selectedType;
    return `${label} (${this.countByType(this.selectedType)})`;
  }

  public countByType(type: FinancialRequestType | string): number {
    return this.allRequests.filter(
      (r) =>
        r.requestType === type &&
        (this.selectedStatus === 'ALL' || r.status === this.selectedStatus)
    ).length;
  }

  public get settlementTypeFilterText(): string {
    if (this.isLoading) {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (…)`;
    }
    if (this.selectedSettlementType === 'ALL') {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (${this.totalSettlementsForTypeFilter})`;
    }
    const label = this.translate.instant(this.getSettlementTypeLabelKey(this.selectedSettlementType));
    return `${label} (${this.countSettlementsByType(this.selectedSettlementType)})`;
  }

  public getSettlementTypeLabelKey(type: 'ADVANCE' | 'DELEGATION'): string {
    return type === 'ADVANCE'
      ? 'FINANCES.DELEGATIONS.ADVANCE_LINK_PREFIX'
      : 'FINANCES.TRANSACTIONS.TYPE_DELEGATION';
  }

  public countSettlementsByType(type: 'ADVANCE' | 'DELEGATION'): number {
    if (type === 'ADVANCE') {
      return this.myAdvances.filter(
        (adv) =>
          this.selectedSettlementStatus === 'ALL' ||
          this.getEffectiveAdvanceStatus(adv) === this.selectedSettlementStatus
      ).length;
    }
    return this.selectedSettlementStatus === 'ALL' || this.selectedSettlementStatus === 'SETTLED'
      ? this.myDelegations.length
      : 0;
  }

  public get totalSettlementsCount(): number {
    return this.myAdvances.length + this.myDelegations.length;
  }

  public get filteredSettlementsCount(): number {
    return this.filteredAdvances.length + this.filteredDelegations.length;
  }

  public get settlementStatusFilterText(): string {
    if (this.isLoading) {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (…)`;
    }
    if (this.selectedSettlementStatus === 'ALL') {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (${this.totalSettlementsForStatusFilter})`;
    }
    const statusLabel = this.translate.instant(this.getSettlementStatusLabelKey(this.selectedSettlementStatus)) || this.selectedSettlementStatus;
    return `${statusLabel} (${this.countSettlementsByStatus(this.selectedSettlementStatus)})`;
  }

  public getSettlementStatusLabelKey(status: string): string {
    if (status === 'SETTLED') return 'FINANCES.ADVANCES.STATUS_SETTLED';
    return 'FINANCES.ADVANCES.SETTLEMENT_REQUEST.STATUS_' + status;
  }

  public getEffectiveAdvanceStatus(adv: AdvanceRecord): string {
    return adv.isSettled ? 'SETTLED' : this.getAdvanceSettlementStatus(adv);
  }

  public countSettlementsByStatus(status: string): number {
    const includeAdvances =
      this.selectedSettlementType === 'ALL' || this.selectedSettlementType === 'ADVANCE';
    const includeDelegations =
      this.selectedSettlementType === 'ALL' || this.selectedSettlementType === 'DELEGATION';
    const advCount = includeAdvances
      ? this.myAdvances.filter((adv) => this.getEffectiveAdvanceStatus(adv) === status).length
      : 0;
    const delCount = includeDelegations && status === 'SETTLED' ? this.myDelegations.length : 0;
    return advCount + delCount;
  }

  public clearSettlementSearch(): void {
    this.settlementsSearchQuery = '';
    this.applySettlementFilters();
  }

  public resetSettlementFilters(): void {
    this.settlementsSearchQuery = '';
    this.selectedSettlementStatus = 'ALL';
    this.selectedSettlementType = 'ALL';
    this.applySettlementFilters();
  }

  public applySettlementFilters(): void {
    const q = normalizeSearchText(this.settlementsSearchQuery.trim());
    const includeAdvances = this.selectedSettlementType === 'ALL' || this.selectedSettlementType === 'ADVANCE';
    const includeDelegations = this.selectedSettlementType === 'ALL' || this.selectedSettlementType === 'DELEGATION';
    this.filteredAdvances = !includeAdvances ? [] : this.myAdvances.filter((adv) => {
      const statusMatches =
        this.selectedSettlementStatus === 'ALL' ||
        this.getEffectiveAdvanceStatus(adv) === this.selectedSettlementStatus;

      if (!statusMatches) return false;
      if (!q) return true;

      const settledLabel = adv.isSettled ? this.translate.instant('FINANCES.ADVANCES.STATUS_SETTLED') : '';
      const srLabel = !adv.isSettled
        ? this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.STATUS_' + this.getAdvanceSettlementStatus(adv))
        : '';

      return (
        matchesSearch(adv.advanceNumber, q) ||
        matchesSearch(adv.sourceRequestId, q) ||
        matchesSearch(adv.explanationAndBudget, q) ||
        matchesSearch(adv.purpose, q) ||
        matchesSearch(adv.recipientName, q) ||
        matchesSearch(adv.currency, q) ||
        matchesSearch(adv.payoutDate, q) ||
        matchesSearch(adv.settlementRequest?.dueDate, q) ||
        matchesSearch(adv.settlementRequest?.reviewerComment, q) ||
        matchesSearch(settledLabel, q) ||
        matchesSearch(srLabel, q) ||
        matchesSearch('zaliczka', q) ||
        matchesSearch('advance', q)
      );
    });

    this.filteredDelegations = !includeDelegations ? [] : this.myDelegations.filter((del) => {
      const statusMatches =
        this.selectedSettlementStatus === 'ALL' ||
        this.selectedSettlementStatus === 'SETTLED';
      if (!statusMatches) return false;
      if (!q) return true;

      const settledLabel = this.translate.instant('FINANCES.ADVANCES.STATUS_SETTLED');
      const delLabel = this.translate.instant('FINANCES.TRANSACTIONS.TYPE_DELEGATION');
      return (
        matchesSearch(del.sequenceNumber, q) ||
        matchesSearch(del.sourceRequestId, q) ||
        matchesSearch(del.purpose, q) ||
        matchesSearch(del.destination, q) ||
        matchesSearch(del.recipientName, q) ||
        matchesSearch(del.receivedDate, q) ||
        matchesSearch(del.settledDate, q) ||
        matchesSearch(settledLabel, q) ||
        matchesSearch(delLabel, q) ||
        matchesSearch('delegacja', q) ||
        matchesSearch('delegation', q)
      );
    });

    this.filteredSettlements = [
      ...this.filteredAdvances.map((advance) => ({
        kind: 'ADVANCE' as const,
        advance,
        sortDate: String(advance.payoutDate || '').substring(0, 10),
        sortNum: String(advance.advanceNumber || '')
      })),
      ...this.filteredDelegations.map((delegation) => ({
        kind: 'DELEGATION' as const,
        delegation,
        sortDate: String(delegation.receivedDate || '').substring(0, 10),
        sortNum: String(delegation.sequenceNumber || '')
      }))
    ].sort((a, b) => {
      const dateCmp = b.sortDate.localeCompare(a.sortDate);
      if (dateCmp !== 0) return dateCmp;
      return b.sortNum.localeCompare(a.sortNum, 'pl', { numeric: true });
    });
  }

  public trackBySettlement(_: number, entry: { kind: string; advance?: AdvanceRecord; delegation?: DelegationRecord }): string {
    return `${entry.kind}:${entry.kind === 'ADVANCE' ? entry.advance?.id : entry.delegation?.id}`;
  }

  public get statusFilterText(): string {
    if (this.isLoading) {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (…)`;
    }
    if (this.selectedStatus === 'ALL') {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (${this.totalRequestsForStatusFilter})`;
    }
    const statusLabel = this.translate.instant('REQUESTS.STATUSES.' + this.selectedStatus) || this.selectedStatus;
    return `${statusLabel} (${this.countByStatus(this.selectedStatus)})`;
  }

  public get canShowAdvancesSegment(): boolean {
    return !this.appService.currentUser?.isGuest && (this.myAdvances.length > 0 || this.myDelegations.length > 0);
  }

  public getDelegationAttachments(del: DelegationRecord): Array<{ att: DocumentAttachmentItem; label: string }> {
    const out: Array<{ att: DocumentAttachmentItem; label: string }> = [];
    if (del.delegationFormAttachment?.s3Key || del.delegationFormAttachment?.url) {
      out.push({
        att: del.delegationFormAttachment,
        label: del.delegationFormAttachment.fileName || del.delegationFormAttachment.name || 'Delegacja.pdf'
      });
    }
    for (const att of del.ticketAttachments || []) {
      if (att?.s3Key || att?.url) {
        out.push({
          att,
          label: att.fileName || att.name || this.translate.instant('COMMON.ATTACHMENT')
        });
      }
    }
    for (const att of del.otherReceipts || []) {
      if (att?.s3Key || att?.url) {
        out.push({
          att,
          label: att.fileName || att.name || this.translate.instant('COMMON.ATTACHMENT')
        });
      }
    }
    return out;
  }

  public async openDelegationAttachment(del: DelegationRecord, att: DocumentAttachmentItem, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!del?.id || !att) return;
    await this.mediaService.openProtectedAttachment(att as any, {
      contextType: 'subledger',
      contextId: del.id
    });
  }

  public openSourceRequestById(reqId: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!reqId) return;
    this.router.navigate(buildRequestRouteCommands('view', reqId));
  }

  public hasLinkedAdvance(del: DelegationRecord): boolean {
    return Boolean(
      del.paymentOrigin === 'ADVANCE' &&
        (del.linkedAdvanceId || del.linkedAdvanceSummary?.advanceNumber)
    );
  }

  public getLinkedAdvanceLabel(del: DelegationRecord): string {
    const prefix = this.translate.instant('FINANCES.DELEGATIONS.ADVANCE_LINK_PREFIX');
    const num = del.linkedAdvanceSummary?.advanceNumber || '';
    return num ? `${prefix} ${num}` : prefix;
  }

  public canOpenLinkedAdvance(del: DelegationRecord): boolean {
    if (!del.linkedAdvanceId) return false;
    return this.myAdvances.some((a) => a.id === del.linkedAdvanceId);
  }

  public openLinkedAdvance(del: DelegationRecord, event?: Event): void {
    if (event) event.stopPropagation();
    if (!del.linkedAdvanceId || !this.canOpenLinkedAdvance(del)) return;
    this.router.navigate(['/t/requests/settle-advance', del.linkedAdvanceId]);
  }

  public get requestsActionCount(): number {
    return this.allRequests.filter((r) => r.status === 'CHANGES_REQUESTED').length;
  }

  public get advancesActionCount(): number {
    return this.myAdvances.filter(
      (a) => !a.isSettled && ['REQUESTED', 'CHANGES_REQUESTED'].includes(a.settlementRequest?.status || '')
    ).length;
  }

  public canSettleAdvance(adv: AdvanceRecord): boolean {
    return canUserSubmitAdvanceSettlement(adv);
  }

  public getAdvanceSettlementStatus(adv: AdvanceRecord): string {
    return adv.settlementRequest?.status || 'NONE';
  }

  public getAdvanceSettleButtonKey(adv: AdvanceRecord): string {
    const st = this.getAdvanceSettlementStatus(adv);
    if (st === 'DRAFT') return 'REQUESTS.ADVANCE_SETTLEMENT.CONTINUE_BTN';
    if (st === 'CHANGES_REQUESTED') return 'REQUESTS.ADVANCE_SETTLEMENT.FIX_BTN';
    return 'REQUESTS.ADVANCE_SETTLEMENT.SETTLE_BTN';
  }

  public openAdvanceSettlement(adv: AdvanceRecord): void {
    this.router.navigate(['/t/requests/settle-advance', adv.id]);
  }

  public async downloadAdvancePdf(adv: AdvanceRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!adv?.isSettled || !adv.id || this.exportingAdvancePdfId) return;
    const isEn = this.appService.currentLanguage === 'en';
    if (!(await this.appService.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    this.exportingAdvancePdfId = adv.id;
    try {
      const fullAdvance = await this.financesService.getMyAdvanceById(adv.id);
      if (!fullAdvance) return;
      const documentEurRates = await resolveMissingDocumentEurRates(fullAdvance);
      const ok = exportAdvanceSummaryToPdf({
        advance: fullAdvance,
        documentEurRates,
        isEn,
        numberFormatMode: this.appService.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.appService.numberFormatLocale,
        logoUrl: this.appService.getOrganisationLogo(),
        appOrgName: this.appService.configurations?.exportOrganisationName,
        exportOrgNip: this.appService.configurations?.exportOrganisationNip,
        footerOrgName: this.appService.configurations?.exportFooterOrganisationName,
        footerMode: this.appService.getExportPdfFooterMode()
      });
      if (!ok) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.ADVANCES.EXPORT_SINGLE_PDF_ERROR'),
          duration: 3000,
          color: 'warning'
        });
        await toast.present();
      }
    } catch (err) {
      console.error('Failed to export advance summary PDF', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exportingAdvancePdfId = null;
    }
  }

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private alertCtrl: AlertController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private financesService: FinancesService,
    private mediaService: MediaService,
    private appService: AppService,
    public requestsService: RequestsService
  ) {}

  public async ngOnInit(): Promise<void> {
    this.applySettlementQueryParams();
    this.actionSummarySub = this.requestsService.actionRequiredSummary$.subscribe((summary) => {
      this.pendingReviewCount = summary.totalCount;
    });
    await this.loadRequests();
  }

  public ngOnDestroy(): void {
    if (this.actionSummarySub) {
      this.actionSummarySub.unsubscribe();
    }
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  public async ionViewWillEnter(): Promise<void> {
    this.applySettlementQueryParams();
    await this.loadRequests();
  }

  public setActiveView(view: 'REQUESTS' | 'ADVANCES'): void {
    this.activeView = view;
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { view: view === 'ADVANCES' ? 'settlements' : null },
      queryParamsHandling: 'merge',
      replaceUrl: true
    });
  }

  private applySettlementQueryParams(): void {
    const qp = this.route.snapshot.queryParams;
    if (qp['view'] === 'settlements') {
      this.activeView = 'ADVANCES';
    } else if (qp['view'] === undefined && !qp['targetId']) {
      this.activeView = 'REQUESTS';
    }
    const targetId = typeof qp['targetId'] === 'string' ? qp['targetId'].trim() : '';
    if (targetId) {
      this.activeView = 'ADVANCES';
      this.highlightedDelegationId = targetId;
      this.selectedSettlementStatus = 'ALL';
      this.selectedSettlementType = 'ALL';
      this.settlementsSearchQuery = '';
    }
  }

  private focusHighlightedDelegationIfPending(): void {
    const targetId = this.highlightedDelegationId;
    if (!targetId) return;

    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { targetId: null },
      queryParamsHandling: 'merge',
      replaceUrl: true
    });

    if (!this.myDelegations.some((d) => d.id === targetId)) {
      this.highlightedDelegationId = null;
      return;
    }

    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }

    setTimeout(() => {
      const el = document.getElementById(`del-card-${targetId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 80);

    this.clearHighlightTimer = setTimeout(() => {
      if (this.highlightedDelegationId === targetId) {
        this.highlightedDelegationId = null;
      }
    }, 3500);
  }

  public async loadRequests(): Promise<void> {
    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.isLoading = true;
    this.loadPromise = (async () => {
      try {
        const [loaded] = await Promise.all([
          this.requestsService.loadMyRequests(),
          !this.appService.currentUser?.isGuest
            ? this.financesService.getMyAdvances().then((list) => { this.myAdvances = list || []; }).catch(() => {})
            : Promise.resolve(),
          !this.appService.currentUser?.isGuest
            ? this.financesService.getMyDelegations().then((list) => { this.myDelegations = list || []; }).catch(() => {})
            : Promise.resolve()
        ]);
        this.allRequests = loaded;
        if (this.activeView === 'ADVANCES' && !this.canShowAdvancesSegment) {
          this.activeView = 'REQUESTS';
        }
        this.applyFilters();
        this.applySettlementFilters();
        if (this.requestsService.canActOnRequests()) {
          await this.requestsService.refreshAllRequestsIfStale(15_000).catch(() => {});
        }
      } catch (err) {
        console.error('Failed to load requests', err);
      } finally {
        this.isLoading = false;
        this.loadPromise = null;
        this.focusHighlightedDelegationIfPending();
      }
    })();

    return this.loadPromise;
  }

  public async doRefresh(event: any): Promise<void> {
    try {
      const [loaded] = await Promise.all([
        this.requestsService.loadMyRequests(),
        !this.appService.currentUser?.isGuest
          ? this.financesService.getMyAdvances().then((list) => { this.myAdvances = list || []; }).catch(() => {})
          : Promise.resolve(),
        !this.appService.currentUser?.isGuest
          ? this.financesService.getMyDelegations().then((list) => { this.myDelegations = list || []; }).catch(() => {})
          : Promise.resolve()
      ]);
      this.allRequests = loaded;
      if (this.activeView === 'ADVANCES' && !this.canShowAdvancesSegment) {
        this.activeView = 'REQUESTS';
      }
      this.applyFilters();
      this.applySettlementFilters();
      if (this.requestsService.canActOnRequests()) {
        await this.requestsService.loadAllRequests().catch(() => {});
      }
    } catch (err) {
      console.error('Failed to refresh requests', err);
    } finally {
      if (event?.target?.complete) {
        event.target.complete();
      }
    }
  }

  public goToManage(): void {
    this.router.navigate(['/t/requests/manage']);
  }

  public setStatusFilter(status: string): void {
    this.selectedStatus = status;
    this.applyFilters();
  }

  public clearSearch(): void {
    this.searchQuery = '';
    this.applyFilters();
  }

  public resetFilters(): void {
    this.searchQuery = '';
    this.selectedStatus = 'ALL';
    this.selectedType = 'ALL';
    this.applyFilters();
  }

  public applyFilters(): void {
    const q = normalizeSearchText(this.searchQuery.trim());
    this.filteredRequests = this.allRequests.filter((req) => {
      const matchesStatus =
        this.selectedStatus === 'ALL' || req.status === this.selectedStatus;
      const matchesType =
        this.selectedType === 'ALL' || req.requestType === this.selectedType;

      if (!matchesStatus || !matchesType) return false;
      if (!q) return true;

      const typeLabel = this.translate.instant('REQUESTS.TYPES.' + req.requestType);
      const typeShortLabel = this.translate.instant('REQUESTS.TYPES_SHORT.' + req.requestType);
      const statusLabel = this.translate.instant('REQUESTS.STATUSES.' + req.status);

      return (
        matchesSearch(req.displayId, q) ||
        matchesSearch(req.requestId, q) ||
        (req.status === 'DRAFT' && (matchesSearch('draft', q) || matchesSearch('szkic', q))) ||
        matchesSearch(typeLabel, q) ||
        matchesSearch(typeShortLabel, q) ||
        matchesSearch(statusLabel, q) ||
        this.requestsService
          .getPresetSearchTokens('position', req.positionPresetId, req.position)
          .some((t) => matchesSearch(t, q)) ||
        this.requestsService
          .getPresetSearchTokens('sourceOfFunding', req.sourceOfFundingPresetId, req.sourceOfFunding)
          .some((t) => matchesSearch(t, q)) ||
        matchesSearch(req.generalExplanation, q) ||
        matchesSearch(req.explanationAndBudget, q) ||
        matchesSearch(req.adminRemarks, q) ||
        Boolean(
          req.documents?.some(
            (d) =>
              matchesSearch(d.invoiceNumber, q) ||
              matchesSearch(d.issuedBy, q) ||
              matchesSearch(d.explanation, q)
          )
        )
      );
    });
  }

  public trackByRequest(_: number, req: FinancialRequest): string {
    return req.requestId;
  }

  public countByStatus(status: RequestStatus | string): number {
    return this.allRequests.filter(
      (r) =>
        r.status === status &&
        (this.selectedType === 'ALL' || r.requestType === this.selectedType)
    ).length;
  }

  public goToSubmit(): void {
    this.router.navigate(['/t/requests/submit']);
  }

  public viewRequest(requestId: string): void {
    this.router.navigate(buildRequestRouteCommands('view', requestId));
  }

  public editRequest(requestId: string): void {
    this.router.navigate(buildRequestRouteCommands('edit', requestId));
  }

  public async confirmDelete(requestId: string): Promise<void> {
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.DELETE_DRAFT'),
      message: this.translate.instant('REQUESTS.DELETE_CONFIRM_MSG'),
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            try {
              await this.requestsService.deleteDraft(requestId);
              await this.loadRequests();
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('REQUESTS.DELETE_SUCCESS'),
                duration: 2500,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.message || this.translate.instant('REQUESTS.DELETE_ERROR'),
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
