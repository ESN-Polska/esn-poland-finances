import { Component, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancialRequest, RequestStatus } from '@models/financial-request.model';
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
  public activeView: 'REQUESTS' | 'ADVANCES' = 'REQUESTS';
  public selectedStatus: string = 'ALL';
  public searchQuery: string = '';
  public selectedSettlementStatus: string = 'ALL';
  public settlementsSearchQuery: string = '';
  public isLoading: boolean = true;
  public exportingAdvancePdfId: string | null = null;
  public pendingReviewCount = 0;
  private loadPromise: Promise<void> | null = null;
  private actionSummarySub?: Subscription;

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

  public get isFiltered(): boolean {
    return !!this.searchQuery.trim() || this.selectedStatus !== 'ALL';
  }

  public get isSettlementsFiltered(): boolean {
    return !!this.settlementsSearchQuery.trim() || this.selectedSettlementStatus !== 'ALL';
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
      return `${allLabel} (${this.totalSettlementsCount})`;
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
    const advCount = this.myAdvances.filter((adv) => this.getEffectiveAdvanceStatus(adv) === status).length;
    const delCount = status === 'SETTLED' ? this.myDelegations.length : 0;
    return advCount + delCount;
  }

  public clearSettlementSearch(): void {
    this.settlementsSearchQuery = '';
    this.applySettlementFilters();
  }

  public resetSettlementFilters(): void {
    this.settlementsSearchQuery = '';
    this.selectedSettlementStatus = 'ALL';
    this.applySettlementFilters();
  }

  public applySettlementFilters(): void {
    const q = normalizeSearchText(this.settlementsSearchQuery.trim());
    this.filteredAdvances = this.myAdvances.filter((adv) => {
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

    this.filteredDelegations = this.myDelegations.filter((del) => {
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
  }

  public get statusFilterText(): string {
    if (this.isLoading) {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (…)`;
    }
    if (this.selectedStatus === 'ALL') {
      const allLabel = this.translate.instant('COMMON.ALL') || 'All';
      return `${allLabel} (${this.allRequests.length})`;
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
    this.exportingAdvancePdfId = adv.id;
    try {
      const fullAdvance = await this.financesService.getMyAdvanceById(adv.id);
      if (!fullAdvance) return;
      const documentEurRates = await resolveMissingDocumentEurRates(fullAdvance);
      const ok = exportAdvanceSummaryToPdf({
        advance: fullAdvance,
        documentEurRates,
        isEn: this.appService.currentLanguage === 'en',
        numberFormatMode: this.appService.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.appService.numberFormatLocale,
        logoUrl: this.appService.getOrganisationLogo()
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
    if (this.route.snapshot.queryParams['view'] === 'settlements') {
      this.activeView = 'ADVANCES';
    }
    this.actionSummarySub = this.requestsService.actionRequiredSummary$.subscribe((summary) => {
      this.pendingReviewCount = summary.totalCount;
    });
    await this.loadRequests();
  }

  public ngOnDestroy(): void {
    if (this.actionSummarySub) {
      this.actionSummarySub.unsubscribe();
    }
  }

  public async ionViewWillEnter(): Promise<void> {
    if (this.route.snapshot.queryParams['view'] === 'settlements') {
      this.activeView = 'ADVANCES';
    }
    await this.loadRequests();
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
    this.applyFilters();
  }

  public applyFilters(): void {
    const q = this.searchQuery.trim().toLowerCase();
    this.filteredRequests = this.allRequests.filter((req) => {
      const matchesStatus =
        this.selectedStatus === 'ALL' || req.status === this.selectedStatus;

      const matchesSearch =
        !q ||
        req.displayId?.toLowerCase().includes(q) ||
        (req.requestId && req.requestId.toLowerCase().includes(q)) ||
        (req.status === 'DRAFT' && ('draft'.includes(q) || 'szkic'.includes(q))) ||
        this.requestsService.getPresetSearchTokens('position', req.positionPresetId, req.position).some((t) => t.includes(q)) ||
        this.requestsService.getPresetSearchTokens('sourceOfFunding', req.sourceOfFundingPresetId, req.sourceOfFunding).some((t) => t.includes(q)) ||
        req.generalExplanation?.toLowerCase().includes(q) ||
        req.documents?.some(
          (d) =>
            d.invoiceNumber?.toLowerCase().includes(q) ||
            d.issuedBy?.toLowerCase().includes(q) ||
            d.explanation?.toLowerCase().includes(q)
        );

      return matchesStatus && matchesSearch;
    });
  }

  public countByStatus(status: RequestStatus | string): number {
    return this.allRequests.filter((r) => r.status === status).length;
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
