import { Component, OnDestroy, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancialRequest, RequestStatus } from '@models/financial-request.model';
import { AdvanceRecord, canUserSubmitAdvanceSettlement } from '@models/subledgers.model';
import { RequestsService } from '../../services/requests.service';
import { FinancesService } from '../../services/finances.service';
import { AppService } from '../../app.service';
import { buildRequestRouteCommands } from './utils/request-route.util';

@Component({
  selector: 'app-requests-tab',
  templateUrl: './requests.page.html',
  styleUrls: ['./requests.page.scss']
})
export class RequestsPage implements OnInit, OnDestroy {
  public allRequests: FinancialRequest[] = [];
  public filteredRequests: FinancialRequest[] = [];
  public myAdvances: AdvanceRecord[] = [];
  public activeView: 'REQUESTS' | 'ADVANCES' = 'REQUESTS';
  public selectedStatus: string = 'ALL';
  public searchQuery: string = '';
  public isLoading: boolean = true;
  public pendingReviewCount = 0;
  private loadPromise: Promise<void> | null = null;
  private actionSummarySub?: Subscription;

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
    return !this.appService.currentUser?.isGuest && this.myAdvances.length > 0;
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

  constructor(
    private router: Router,
    private alertCtrl: AlertController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private financesService: FinancesService,
    private appService: AppService,
    public requestsService: RequestsService
  ) {}

  public async ngOnInit(): Promise<void> {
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
            : Promise.resolve()
        ]);
        this.allRequests = loaded;
        this.applyFilters();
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
          : Promise.resolve()
      ]);
      this.allRequests = loaded;
      this.applyFilters();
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
