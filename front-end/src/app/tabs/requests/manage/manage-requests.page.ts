import { Component, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AppPermission,
  FieldPresetLabelEntry,
  matchesLocalizedPresetLabel,
  resolveFieldPresetLabel
} from '@models/configurations.model';
import {
  AttachmentFile,
  FinancialRequest,
  FinancialRequestType,
  RequestStatus
} from '@models/financial-request.model';
import { RequestsService } from '../../../services/requests.service';
import { FinancesService } from '../../../services/finances.service';
import { FinancesNavigationService } from '../../../services/finances-navigation.service';
import { AppService } from '../../../app.service';
import { MarkPaidModalComponent } from '../markPaidModal.component';
import {
  RequestStatusActionModalComponent,
  RequestStatusActionModalResult
} from '../requestStatusActionModal.component';
import { buildRequestRouteCommands } from '../utils/request-route.util';

@Component({
  selector: 'app-manage-requests',
  templateUrl: './manage-requests.page.html',
  styleUrls: ['./manage-requests.page.scss']
})
export class ManageRequestsPage implements OnInit {
  public allRequests: FinancialRequest[] = [];
  public filteredRequests: FinancialRequest[] = [];
  public isLoading = true;
  private loadPromise: Promise<void> | null = null;

  public currentYear = new Date().getFullYear();

  // Filter state
  public searchQuery = '';
  public selectedStatus: string = 'ALL';
  public selectedType: string = 'ALL';
  public selectedFundingSource: string = 'ALL';
  public readonly FUNDING_OTHER_FILTER = '__OTHER__';
  public selectedYear: string = new Date().getFullYear().toString();
  public availableYears: number[] = [];

  public readonly allStatuses: RequestStatus[] = [
    'SUBMITTED',
    'IN_REVIEW',
    'CHANGES_REQUESTED',
    'APPROVED',
    'PAID',
    'REJECTED'
  ];

  public readonly allTypes: FinancialRequestType[] = [
    'INVOICE_REIMBURSEMENT',
    'INVOICE_TO_PAY',
    'ADVANCE_PAYMENT',
    'DELEGATION_SETTLEMENT'
  ];

  public get canManage(): boolean {
    return this.requestsService.canManageRequests();
  }

  public get canManagePayouts(): boolean {
    return this.requestsService.canManagePayouts();
  }

  public get canExport(): boolean {
    return this.requestsService.canExportRequests();
  }

  public get canAccessManage(): boolean {
    return this.requestsService.canViewAllRequests();
  }

  public get canAccessPayouts(): boolean {
    return this.requestsService.canAccessPayouts();
  }

  public get isAuditorOnly(): boolean {
    return !!this.appService.currentUser?.isAuditorOnly;
  }

  // Summary Metrics scoped to active filter criteria
  public get baseFilteredRequests(): FinancialRequest[] {
    return this.allRequests.filter((req) => this.matchesBaseFilters(req));
  }

  public get pendingCount(): number {
    return this.baseFilteredRequests.filter((r) => r.status === 'SUBMITTED').length;
  }

  public get inReviewCount(): number {
    return this.baseFilteredRequests.filter((r) => r.status === 'IN_REVIEW').length;
  }

  public get changesRequestedCount(): number {
    return this.baseFilteredRequests.filter((r) => r.status === 'CHANGES_REQUESTED').length;
  }

  public get approvedCount(): number {
    return this.baseFilteredRequests.filter((r) => r.status === 'APPROVED').length;
  }

  public get approvedTransactionsCount(): number {
    const approved = this.allRequests.filter((r) => r.status === 'APPROVED');
    return this.requestsService.buildBankTransactions(approved).length;
  }

  public get paidCount(): number {
    return this.baseFilteredRequests.filter((r) => r.status === 'PAID').length;
  }

  public get rejectedCount(): number {
    return this.baseFilteredRequests.filter((r) => r.status === 'REJECTED').length;
  }

  public get fundingPresetEntries(): FieldPresetLabelEntry[] {
    return this.requestsService.getFundingPresetEntries();
  }

  private get requestsForFundingOptions(): FinancialRequest[] {
    return this.allRequests.filter((req) => {
      if (this.selectedType !== 'ALL' && req.requestType !== this.selectedType) {
        return false;
      }
      if (this.selectedYear !== 'ALL') {
        const reqYear = req.year || (req.createdAt ? new Date(req.createdAt).getFullYear() : null);
        if (reqYear !== Number(this.selectedYear)) {
          return false;
        }
      }
      if (this.selectedStatus === 'ACTION_REQUIRED') {
        const isActionable =
          (this.canManage && (req.status === 'SUBMITTED' || req.status === 'IN_REVIEW')) ||
          (this.canAccessPayouts && req.status === 'APPROVED');
        if (!isActionable) return false;
      } else if (this.selectedStatus !== 'ALL' && req.status !== this.selectedStatus) {
        return false;
      }
      return true;
    });
  }

  public get visibleFundingPresetEntries(): FieldPresetLabelEntry[] {
    const entries = this.fundingPresetEntries;
    if (entries.length === 0) return [];
    const pool = this.requestsForFundingOptions;
    return entries.filter(
      (entry) =>
        entry.id === this.selectedFundingSource ||
        pool.some((req) => this.matchesFundingEntry(req, entry.id))
    );
  }

  public get hasOtherFundingOption(): boolean {
    if (this.selectedFundingSource === this.FUNDING_OTHER_FILTER) return true;
    if (this.fundingPresetEntries.length === 0) return false;
    return this.requestsForFundingOptions.some((req) =>
      this.matchesFundingEntry(req, this.FUNDING_OTHER_FILTER)
    );
  }

  public getFundingPresetDisplay(entry: FieldPresetLabelEntry): string {
    return resolveFieldPresetLabel(entry?.label, this.translate.currentLang || this.appService.currentLanguage || 'pl');
  }

  public getFundingDisplay(req: FinancialRequest): string {
    return this.requestsService.resolveRequestSourceOfFunding(
      req,
      this.translate.currentLang || this.appService.currentLanguage || 'pl'
    );
  }

  private matchesFundingEntry(req: FinancialRequest, fundingId: string): boolean {
    if (fundingId === 'ALL') return true;
    const entries = this.fundingPresetEntries;
    if (entries.length === 0) return true;
    if (fundingId === this.FUNDING_OTHER_FILTER) {
      return !entries.some(entry => {
        if (entry.id && req.sourceOfFundingPresetId && req.sourceOfFundingPresetId === entry.id) {
          return true;
        }
        return matchesLocalizedPresetLabel(req.sourceOfFunding, entry.label);
      });
    }
    const matchedPreset = entries.find(entry => entry.id === fundingId);
    if (!matchedPreset) {
      return true;
    }
    if (matchedPreset.id && req.sourceOfFundingPresetId) {
      if (req.sourceOfFundingPresetId === matchedPreset.id) {
        return true;
      }
      // If the stored preset ID still exists among active presets, trust the ID mismatch;
      // if it was deleted/stale, fall through to localized label matching so the request isn't lost.
      const storedIdStillExists = entries.some(entry => entry.id === req.sourceOfFundingPresetId);
      if (storedIdStillExists) {
        return false;
      }
    }
    return matchesLocalizedPresetLabel(req.sourceOfFunding, matchedPreset.label);
  }

  private matchesFundingFilter(req: FinancialRequest): boolean {
    return this.matchesFundingEntry(req, this.selectedFundingSource);
  }

  private calculatePaidSumByCurrency(currency: string): number {
    const isPln = currency.toUpperCase() === 'PLN';
    const targetRequests = this.allRequests.filter((req) => {
      if (req.status !== 'PAID') {
        return false;
      }
      if (this.selectedType !== 'ALL' && req.requestType !== this.selectedType) {
        return false;
      }
      if (!this.matchesFundingFilter(req)) {
        return false;
      }
      if (this.selectedYear !== 'ALL') {
        const reqYear = req.year || (req.createdAt ? new Date(req.createdAt).getFullYear() : null);
        if (reqYear !== Number(this.selectedYear)) {
          return false;
        }
      }
      return true;
    });

    const sum = targetRequests.reduce((acc, r) => {
      const amount = isPln
        ? (typeof r.getGrossAmountPLN === 'function' ? r.getGrossAmountPLN() : ((r.currency || 'PLN').toUpperCase() === 'PLN' ? r.totalGrossAmount : 0))
        : (typeof r.getGrossAmountEUR === 'function' ? r.getGrossAmountEUR() : ((r.currency || '').toUpperCase() === 'EUR' ? r.totalGrossAmount : 0));
      return acc + (Number(amount) || 0);
    }, 0);
    return Math.round(sum * 100) / 100;
  }

  public get totalPaidAmountPLN(): number {
    return this.calculatePaidSumByCurrency('PLN');
  }

  public get totalPaidAmountEUR(): number {
    return this.calculatePaidSumByCurrency('EUR');
  }

  constructor(
    private router: Router,
    private alertCtrl: AlertController,
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private requestsService: RequestsService,
    private financesService: FinancesService,
    private financesNav: FinancesNavigationService,
    public appService: AppService
  ) {}

  public async ngOnInit(): Promise<void> {
    if (!this.canAccessManage) {
      await this.showToast('REQUESTS.ACCESS_DENIED', 'danger');
      this.router.navigate(['/t/requests']);
      return;
    }
    this.applyPendingManageFilter();
    await this.loadRequests();
  }

  public async ionViewWillEnter(): Promise<void> {
    if (!this.canAccessManage) {
      this.router.navigate(['/t/requests']);
      return;
    }
    this.applyPendingManageFilter();
    await this.loadRequests();
  }

  private applyPendingManageFilter(): void {
    const preset = this.requestsService.consumePendingManageFilter();
    if (!preset) return;

    if (preset.resetOtherFilters) {
      this.searchQuery = '';
      this.selectedType = 'ALL';
      this.selectedFundingSource = 'ALL';
      this.selectedYear = this.currentYear.toString();
    }

    if (preset.status) {
      const validStatuses = new Set<string>(['ALL', 'ACTION_REQUIRED', ...this.allStatuses]);
      if (validStatuses.has(preset.status)) {
        this.selectedStatus =
          preset.status === 'ACTION_REQUIRED' && !this.canManage && !this.canAccessPayouts
            ? 'ALL'
            : preset.status;
      }
    }

    if (preset.year) {
      if (preset.year === 'ALL' || /^\d{4}$/.test(preset.year)) {
        this.selectedYear = preset.year;
      }
    }

    if (!this.isLoading) {
      this.applyFilters();
    }
  }

  public async loadRequests(): Promise<void> {
    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.isLoading = true;
    this.loadPromise = (async () => {
      try {
        const loaded = await this.requestsService.loadAllRequests();
        this.allRequests = (loaded || []).filter((r) => r.status !== 'DRAFT');
        this.extractAvailableYears();
        this.applyFilters();
      } catch (err) {
        console.error('Failed to load requests for management', err);
        this.showToast('REQUESTS.LOAD_ERROR', 'danger');
      } finally {
        this.isLoading = false;
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  public async doRefresh(event: any): Promise<void> {
    try {
      const loaded = await this.requestsService.loadAllRequests();
      this.allRequests = (loaded || []).filter((r) => r.status !== 'DRAFT');
      this.extractAvailableYears();
      this.applyFilters();
    } catch (err) {
      console.error('Failed to refresh requests for management', err);
      this.showToast('REQUESTS.LOAD_ERROR', 'danger');
    } finally {
      if (event?.target?.complete) {
        event.target.complete();
      }
    }
  }

  private extractAvailableYears(): void {
    const yearsSet = new Set<number>();
    for (const r of this.allRequests) {
      if (r.year) yearsSet.add(r.year);
      else if (r.createdAt) yearsSet.add(new Date(r.createdAt).getFullYear());
    }
    const currentYear = new Date().getFullYear();
    yearsSet.add(currentYear);
    this.availableYears = Array.from(yearsSet).sort((a, b) => b - a);
  }

  private matchesBaseFilters(req: FinancialRequest): boolean {
    // Type filter
    if (this.selectedType !== 'ALL' && req.requestType !== this.selectedType) {
      return false;
    }

    // Funding source filter
    if (!this.matchesFundingFilter(req)) {
      return false;
    }

    // Year filter
    if (this.selectedYear !== 'ALL') {
      const reqYear = req.year || (req.createdAt ? new Date(req.createdAt).getFullYear() : null);
      if (reqYear !== Number(this.selectedYear)) return false;
    }

    // Search query
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return true;

    const applicant = (req.userDisplayName || '').toLowerCase();
    const email = (req.userEmail || '').toLowerCase();
    const id = (req.displayId || req.requestId || '').toLowerCase();
    const positionTokens = this.requestsService.getPresetSearchTokens(
      'position',
      req.positionPresetId,
      req.position
    );
    const fundingTokens = this.requestsService.getPresetSearchTokens(
      'sourceOfFunding',
      req.sourceOfFundingPresetId,
      req.sourceOfFunding
    );
    const section = (typeof req.getSectionOrCountry === 'function' ? req.getSectionOrCountry() : req.section || req.country || '').toLowerCase();
    const iban = (req.iban || '').toLowerCase();

    const docMatch = req.documents?.some(
      (d) =>
        d.invoiceNumber?.toLowerCase().includes(q) ||
        d.issuedBy?.toLowerCase().includes(q) ||
        d.explanation?.toLowerCase().includes(q)
    );

    return (
      id.includes(q) ||
      applicant.includes(q) ||
      email.includes(q) ||
      positionTokens.some((t) => t.includes(q)) ||
      fundingTokens.some((t) => t.includes(q)) ||
      section.includes(q) ||
      iban.includes(q) ||
      !!docMatch
    );
  }

  public applyFilters(): void {
    if (this.selectedStatus === 'ALL') {
      this.filteredRequests = this.baseFilteredRequests;
    } else if (this.selectedStatus === 'ACTION_REQUIRED') {
      this.filteredRequests = this.baseFilteredRequests.filter(
        (req) =>
          (this.canManage && (req.status === 'SUBMITTED' || req.status === 'IN_REVIEW')) ||
          (this.canAccessPayouts && req.status === 'APPROVED')
      );
    } else {
      this.filteredRequests = this.baseFilteredRequests.filter((req) => req.status === this.selectedStatus);
    }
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
    this.selectedStatus = 'ALL';
    this.selectedType = 'ALL';
    this.selectedFundingSource = 'ALL';
    this.selectedYear = this.currentYear.toString();
    this.searchQuery = '';
    this.applyFilters();
  }

  public get isFiltered(): boolean {
    const hasActiveFundingFilter =
      this.fundingPresetEntries.length > 0 && this.selectedFundingSource !== 'ALL';
    return (
      this.selectedStatus !== 'ALL' ||
      this.selectedType !== 'ALL' ||
      hasActiveFundingFilter ||
      this.selectedYear !== this.currentYear.toString() ||
      !!this.searchQuery
    );
  }

  public viewRequest(requestId: string, event?: Event): void {
    if (event) event.stopPropagation();
    this.router.navigate(buildRequestRouteCommands('view', requestId));
  }

  public reviewRequest(requestId: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!this.canManage) {
      this.viewRequest(requestId);
      return;
    }
    this.router.navigate(buildRequestRouteCommands('review', requestId));
  }

  public openRequest(req: FinancialRequest): void {
    if (this.canManage) {
      this.reviewRequest(req.requestId);
    } else {
      this.viewRequest(req.requestId);
    }
  }

  public exportData(): void {
    if (!this.canExport) return;
    this.requestsService.exportToCsv(
      this.filteredRequests,
      `esn-finances-requests-${this.selectedStatus.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`
    );
    this.showToast('REQUESTS.MANAGE_PANEL.EXPORT_SUCCESS', 'success');
  }

  public goBackToMyRequests(): void {
    this.router.navigate(['/t/requests']);
  }

  public goToPayouts(): void {
    this.router.navigate(['/t/requests/payouts']);
  }

  // --- Manager Status Actions ---

  public async takeInReview(req: FinancialRequest, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canManage) return;

    try {
      await this.requestsService.updateRequestStatus(
        req.requestId,
        'IN_REVIEW',
        'REQUESTS.HISTORY_COMMENTS.IN_REVIEW'
      );
      await this.loadRequests();
      await this.showToast('REQUESTS.MANAGE_PANEL.STATUS_UPDATED', 'success');
    } catch (err: any) {
      this.showToast(err.message || 'Error updating status', 'danger');
    }
  }

  public async promptApprove(req: FinancialRequest, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canManage) return;

    const modal = await this.modalCtrl.create({
      component: RequestStatusActionModalComponent,
      componentProps: { request: req, mode: 'APPROVE' }
    });
    await modal.present();
    const { data, role } = await modal.onDidDismiss<RequestStatusActionModalResult>();
    if (role !== 'confirm' || !data) return;

    if (req.requestType === 'DELEGATION_SETTLEMENT') {
      const extraUpdates: Partial<FinancialRequest> = data.delegationCorrected
        ? {
            delegationCorrected: true,
            delegationCorrectedAmount: data.delegationCorrectedAmount,
            delegationCorrectionNote: data.delegationCorrectionNote
          }
        : {
            delegationCorrected: false
          };

      const historyNote =
        data.comment ||
        (data.delegationCorrected && data.delegationCorrectionNote) ||
        'REQUESTS.HISTORY_COMMENTS.REQUEST_APPROVED';
      await this.executeStatusChange(req.requestId, 'APPROVED', historyNote, undefined, undefined, undefined, extraUpdates);
      return;
    }

    await this.executeStatusChange(
      req.requestId,
      'APPROVED',
      data.comment || 'REQUESTS.HISTORY_COMMENTS.REQUEST_APPROVED'
    );
  }

  public async promptRequestChanges(req: FinancialRequest, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canManage) return;

    const modal = await this.modalCtrl.create({
      component: RequestStatusActionModalComponent,
      componentProps: { request: req, mode: 'CHANGES_REQUESTED' }
    });
    await modal.present();
    const { data, role } = await modal.onDidDismiss<RequestStatusActionModalResult>();
    if (role !== 'confirm' || !data || !data.comment) return;

    await this.executeStatusChange(req.requestId, 'CHANGES_REQUESTED', data.comment, data.comment);
  }

  public async promptMarkPaid(req: FinancialRequest, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canManagePayouts || req.status !== 'APPROVED') return;

    const modal = await this.modalCtrl.create({
      component: MarkPaidModalComponent,
      componentProps: { request: req }
    });
    await modal.present();

    const { data, role } = await modal.onWillDismiss();
    if (role === 'confirm' && data) {
      await this.executeStatusChange(
        req.requestId,
        'PAID',
        data.comment || 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED',
        undefined,
        data.paymentConfirmationAttachment,
        data.paymentConfirmationAttachments
      );
    }
  }

  public async promptReject(req: FinancialRequest, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canManage) return;

    const modal = await this.modalCtrl.create({
      component: RequestStatusActionModalComponent,
      componentProps: { request: req, mode: 'REJECTED' }
    });
    await modal.present();
    const { data, role } = await modal.onDidDismiss<RequestStatusActionModalResult>();
    if (role !== 'confirm' || !data || !data.comment) return;

    await this.executeStatusChange(req.requestId, 'REJECTED', data.comment, data.comment);
  }

  private canEditFinances(): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  private async executeStatusChange(
    requestId: string,
    newStatus: RequestStatus,
    comment?: string,
    adminRemarks?: string,
    paymentConfirmationAttachment?: AttachmentFile,
    paymentConfirmationAttachments?: AttachmentFile[],
    extraUpdates?: Partial<FinancialRequest>
  ): Promise<void> {
    try {
      const updated = extraUpdates
        ? await this.requestsService.updateRequestStatusWithUpdates(requestId, {
            status: newStatus,
            comment,
            adminRemarks,
            paymentConfirmationAttachment,
            paymentConfirmationAttachments,
            ...extraUpdates
          })
        : await this.requestsService.updateRequestStatus(
            requestId,
            newStatus,
            comment,
            adminRemarks,
            paymentConfirmationAttachment,
            paymentConfirmationAttachments
          );
      await this.loadRequests();
      if (newStatus === 'APPROVED' && updated?.requestType === 'ADVANCE_PAYMENT' && this.canEditFinances()) {
        const reqYear = Number(updated.year) || new Date().getFullYear();
        const advs = await this.financesService.getAdvances(reqYear, { summaryOnly: true }).catch(() => []);
        const linked = (advs || []).find(
          (a) => String(a.sourceRequestId || '').trim() === String(updated.requestId || '').trim()
        );
        const toast = await this.toastCtrl.create({
          message: this.translate.instant(
            linked
              ? 'REQUESTS.ADVANCE_SETTLEMENT.APPROVED_OPEN_ADVANCE_TOAST'
              : 'REQUESTS.ADVANCE_SETTLEMENT.APPROVED_CREATE_ADVANCE_TOAST'
          ),
          duration: 6000,
          position: 'bottom',
          color: 'success',
          buttons: [
            {
              text: linked
                ? this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.OPEN_ADVANCE_BTN', {
                    number: linked.advanceNumber
                  })
                : this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.CREATE_ADVANCE_BTN'),
              handler: () => {
                if (linked) {
                  this.financesNav.jumpTo({
                    subtab: 'ADVANCES',
                    year: linked.year,
                    targetId: linked.id,
                    openEditor: true
                  });
                } else {
                  this.financesNav.jumpToCreateAdvanceFromRequest(updated);
                }
              }
            }
          ]
        });
        await toast.present();
      } else if (newStatus === 'APPROVED' && updated?.requestType === 'DELEGATION_SETTLEMENT' && this.canEditFinances()) {
        const reqYear = Number(updated.year) || new Date().getFullYear();
        const dels = await this.financesService.getDelegations(reqYear, { skipSign: true }).catch(() => []);
        const linked = (dels || []).find(
          (d) => String(d.sourceRequestId || '').trim() === String(updated.requestId || '').trim()
        );
        const toast = await this.toastCtrl.create({
          message: this.translate.instant(
            linked
              ? 'REQUESTS.DELEGATION_LINK.APPROVED_OPEN_TOAST'
              : 'REQUESTS.DELEGATION_LINK.APPROVED_CREATE_TOAST'
          ),
          duration: 6000,
          position: 'bottom',
          color: 'success',
          buttons: [
            {
              text: linked
                ? this.translate.instant('REQUESTS.DELEGATION_LINK.OPEN_BTN', {
                    number: linked.sequenceNumber
                  })
                : this.translate.instant('REQUESTS.DELEGATION_LINK.CREATE_BTN'),
              handler: () => {
                if (linked) {
                  this.financesNav.jumpTo({
                    subtab: 'DELEGATIONS',
                    year: linked.year,
                    targetId: linked.id,
                    openEditor: true
                  });
                } else {
                  this.financesNav.jumpToCreateDelegationFromRequest(updated);
                }
              }
            }
          ]
        });
        await toast.present();
      } else {
        await this.showToast('REQUESTS.MANAGE_PANEL.STATUS_UPDATED', 'success');
      }
    } catch (err: any) {
      this.showToast(err.message || 'Error updating status', 'danger');
    }
  }

  private async showToast(messageKey: string, color: 'success' | 'warning' | 'danger'): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(messageKey) || messageKey,
      duration: 3500,
      position: 'bottom',
      color
    });
    await toast.present();
  }
}
