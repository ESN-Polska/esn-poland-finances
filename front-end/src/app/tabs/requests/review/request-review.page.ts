import { Component, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AttachmentFile, FinancialRequest, RequestStatus } from '@models/financial-request.model';
import { AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { AppPermission } from '@models/configurations.model';
import { User } from '@models/user.model';
import { RequestsService } from '../../../services/requests.service';
import { FinancesService } from '../../../services/finances.service';
import { FinancesNavigationService } from '../../../services/finances-navigation.service';
import { AppService } from '../../../app.service';
import { NavigationHistoryService } from '../../../services/navigation-history.service';
import { MediaService } from '../../../common/media.service';
import { MarkPaidModalComponent } from '../markPaidModal.component';
import { MergeTicketsPdfModalComponent } from './merge-tickets-pdf-modal/merge-tickets-pdf-modal.component';
import { UserDetailsModalComponent } from '../../configurations/userDetailsModal.component';
import { copyTextToClipboard } from '../../../utils/clipboard-utils';
import {
  buildRequestRouteCommands,
  getRequestOriginLabel,
  resolveRequestIdFromRoute
} from '../utils/request-route.util';

@Component({
  selector: 'app-request-review',
  templateUrl: './request-review.page.html',
  styleUrls: ['./request-review.page.scss']
})
export class RequestReviewPage implements OnInit {
  public request?: FinancialRequest;
  public linkedAdvance?: AdvanceRecord;
  public linkedDelegation?: DelegationRecord;
  public isLoading = true;
  public isUpdatingStatus = false;
  public avatarError = false;
  public copiedField: string | null = null;
  private loadPromise: Promise<void> | null = null;

  public get canManage(): boolean {
    return this.requestsService.canManageRequests();
  }

  public get canExport(): boolean {
    return this.requestsService.canExportRequests();
  }

  public get canEditFinances(): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  public get canCreateAdvanceEntry(): boolean {
    return (
      Boolean(this.request) &&
      this.request!.requestType === 'ADVANCE_PAYMENT' &&
      (this.request!.status === 'APPROVED' || this.request!.status === 'PAID') &&
      this.canEditFinances
    );
  }

  public get canCreateDelegationEntry(): boolean {
    return (
      Boolean(this.request) &&
      this.request!.requestType === 'DELEGATION_SETTLEMENT' &&
      (this.request!.status === 'APPROVED' || this.request!.status === 'PAID') &&
      this.canEditFinances
    );
  }

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private alertCtrl: AlertController,
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    public requestsService: RequestsService,
    private financesService: FinancesService,
    private financesNav: FinancesNavigationService,
    private navHistory: NavigationHistoryService,
    private mediaService: MediaService,
    public appService: AppService
  ) {}

  public async ngOnInit(): Promise<void> {
    await this.refreshReviewRequest();
  }

  public async ionViewWillEnter(): Promise<void> {
    await this.refreshReviewRequest();
  }

  private async refreshReviewRequest(): Promise<void> {
    const requestId = resolveRequestIdFromRoute(this.route);
    if (!requestId) {
      this.router.navigate(['/t/requests/manage']);
      return;
    }

    // Permission guard: only managers and administrators can review
    if (!this.canManage) {
      await this.showToast('REQUESTS.REVIEW_PANEL.UNAUTHORIZED_REDIRECT', 'warning');
      this.navHistory.reset();
      this.navigateToView(requestId, true);
      return;
    }

    await this.loadRequestAndInitializeReview(requestId);
  }

  private async loadRequestAndInitializeReview(requestId: string): Promise<void> {
    if (this.loadPromise) {
      return this.loadPromise;
    }

    if (!this.request || this.request.requestId !== requestId) {
      this.isLoading = true;
    }

    this.loadPromise = (async () => {
      try {
        const found = await this.requestsService.getRequestById(requestId);
        if (!found) {
          await this.showToast('REQUESTS.NOT_FOUND', 'danger');
          this.router.navigate(['/t/requests/manage']);
          return;
        }

        this.request = found;

        // Automatically mark as IN_REVIEW if the request is SUBMITTED
        if (this.request.status === 'SUBMITTED') {
          await this.autoMarkInReview();
        }
        await this.loadLinkedAdvance();
        await this.loadLinkedDelegation();
      } catch (err: any) {
        console.error('Failed to load request for review', err);
        if (err?.message?.includes('Access denied') || err?.status === 403 || err?.statusCode === 403) {
          await this.showToast('REQUESTS.ACCESS_DENIED', 'danger');
          this.router.navigate(['/t/requests']);
        } else {
          await this.showToast('REQUESTS.LOAD_ERROR', 'danger');
          this.router.navigate(['/t/requests/manage']);
        }
      } finally {
        this.isLoading = false;
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  private async autoMarkInReview(): Promise<void> {
    if (!this.request || this.request.status !== 'SUBMITTED' || !this.canManage) return;

    try {
      const comment = 'REQUESTS.HISTORY_COMMENTS.IN_REVIEW';
      const updated = await this.requestsService.updateRequestStatus(
        this.request.requestId,
        'IN_REVIEW',
        comment
      );
      this.request = updated;
      await this.showToast('REQUESTS.REVIEW_PANEL.AUTO_IN_REVIEW_SUCCESS', 'primary');
    } catch (err) {
      console.error('Failed to auto-transition request to IN_REVIEW', err);
    }
  }

  public navigateToView(requestId?: string, replaceUrl = false): void {
    const idToUse = requestId || this.request?.requestId;
    if (!idToUse) {
      this.router.navigate(['/t/requests']);
      return;
    }
    const extras = replaceUrl ? { replaceUrl: true } : undefined;
    this.router.navigate(buildRequestRouteCommands('view', idToUse), extras);
  }

  public goBack(): void {
    this.navHistory.goBack('/t/requests/manage');
  }

  public async openUserSummary(): Promise<void> {
    if (!this.request || this.request.isGuest) return;
    const seedUser = new User({
      userId: this.request.userId,
      nickname: this.request.userNickname || this.request.userPreferredUsername,
      preferredUsername: this.request.userPreferredUsername || this.request.userNickname,
      name: this.request.userDisplayName,
      email: this.request.userEmail,
      avatarURL: this.request.userAvatarURL,
      section: this.request.section,
      country: this.request.country,
      extendedRoles: this.request.extendedRoles || []
    });

    const targetUserId = String(seedUser.userId || '').replace(/^@+/, '').trim().toLowerCase();
    const isSuspended =
      Boolean(targetUserId) &&
      (this.appService.configurations?.blockedUserIds || []).some(
        id => String(id || '').replace(/^@+/, '').trim().toLowerCase() === targetUserId
      );

    const modal = await this.modalCtrl.create({
      component: UserDetailsModalComponent,
      cssClass: 'userDetailsModal',
      componentProps: {
        user: seedUser,
        isSuspended,
        canSuspend: false,
        canRestore: false
      }
    });
    await modal.present();
  }

  public getSubmitterSection(): string {
    return getRequestOriginLabel(this.request, this.appService.configurations?.usersOriginDisplay);
  }

  public exportCurrentRequest(): void {
    if (!this.request || !this.canExport) return;
    this.requestsService.exportToCsv(
      [this.request],
      `request-review-${this.request.displayId.replace(/[\/\\?%*:|"<>]/g, '_')}.csv`
    );
    this.showToast('REQUESTS.MANAGE_PANEL.EXPORT_SUCCESS', 'success');
  }

  public openAttachment(attachment: any): void {
    if (!attachment) return;
    void this.mediaService.openProtectedAttachment(attachment, {
      contextType: 'request',
      contextId: this.request?.requestId
    });
  }

  public getInvoiceAttachments(): AttachmentFile[] {
    if (!this.request?.documents?.length) return [];
    const attachments: AttachmentFile[] = [];
    for (const doc of this.request.documents) {
      if (doc.attachment) attachments.push(doc.attachment);
      if (doc.proofOfPaymentAttachment) attachments.push(doc.proofOfPaymentAttachment);
    }
    return attachments;
  }

  public async openMergeDocumentsPdfModal(): Promise<void> {
    const docs = this.getInvoiceAttachments();
    if (!docs.length || !this.request) return;
    const modal = await this.modalCtrl.create({
      component: MergeTicketsPdfModalComponent,
      cssClass: 'mergeTicketsPdfModal',
      componentProps: {
        requestId: this.request.requestId,
        displayId: this.request.displayId,
        tickets: docs,
        fileKind: 'documents',
        titleKey: 'REQUESTS.MERGE_TICKETS_PDF.DOCS_TITLE',
        subtitleKey: 'REQUESTS.MERGE_TICKETS_PDF.DOCS_SUBTITLE'
      }
    });
    await modal.present();
  }

  public async openMergeTicketsPdfModal(): Promise<void> {
    if (!this.request?.ticketAttachments?.length) return;
    const modal = await this.modalCtrl.create({
      component: MergeTicketsPdfModalComponent,
      cssClass: 'mergeTicketsPdfModal',
      componentProps: {
        requestId: this.request.requestId,
        displayId: this.request.displayId,
        tickets: this.request.ticketAttachments
      }
    });
    await modal.present();
  }

  public async copyToClipboard(text?: string, fieldName = ''): Promise<void> {
    if (!text) return;
    if (await copyTextToClipboard(text)) {
      this.copiedField = fieldName;
      setTimeout(() => {
        if (this.copiedField === fieldName) this.copiedField = null;
      }, 2000);
      this.showToast('COMMON.COPY_SUCCESS', 'medium');
    }
  }

  // --- Manager Decision Actions ---

  public async promptApprove(): Promise<void> {
    if (!this.request || !this.canManage) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('REQUESTS.MANAGE_PANEL.APPROVE_HEADER') || 'Approve Request',
      message: `${this.translate.instant('REQUESTS.MANAGE_PANEL.APPROVE_CONFIRM')} ${this.request.displayId}?`,
      inputs: [
        {
          name: 'comment',
          type: 'text',
          placeholder: this.translate.instant('REQUESTS.MANAGE_PANEL.OPTIONAL_COMMENT') || 'Optional approval note'
        }
      ],
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL') || 'Cancel',
          role: 'cancel'
        },
        {
          text: this.translate.instant('REQUESTS.STATUSES.APPROVED') || 'Approve',
          handler: async (data) => {
            const comment = (data.comment || '').trim();
            await this.executeStatusChange('APPROVED', comment || 'REQUESTS.HISTORY_COMMENTS.REQUEST_APPROVED');
          }
        }
      ]
    });
    await alert.present();
  }

  public async promptRequestChanges(): Promise<void> {
    if (!this.request || !this.canManage) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('REQUESTS.MANAGE_PANEL.REQUEST_CHANGES_HEADER') || 'Request Changes',
      message: this.translate.instant('REQUESTS.MANAGE_PANEL.REQUEST_CHANGES_DESC') || 'Provide clear instructions for what needs to be changed by the applicant:',
      inputs: [
        {
          name: 'remarks',
          type: 'textarea',
          placeholder: this.translate.instant('REQUESTS.MANAGE_PANEL.REQUIRED_CHANGES_PLACEHOLDER') || 'Explain required modifications...'
        }
      ],
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL') || 'Cancel',
          role: 'cancel'
        },
        {
          text: this.translate.instant('REQUESTS.MANAGE_PANEL.SEND_REQUEST_CHANGES') || 'Request Changes',
          handler: async (data) => {
            const remarks = (data.remarks || '').trim();
            if (!remarks) {
              this.showToast('REQUESTS.MANAGE_PANEL.REMARKS_REQUIRED', 'warning');
              return false;
            }
            await this.executeStatusChange('CHANGES_REQUESTED', remarks, remarks);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  public async promptMarkPaid(): Promise<void> {
    if (!this.request || !this.canManage) return;

    const modal = await this.modalCtrl.create({
      component: MarkPaidModalComponent,
      componentProps: { request: this.request }
    });
    await modal.present();

    const { data, role } = await modal.onWillDismiss();
    if (role === 'confirm' && data) {
      await this.executeStatusChange(
        'PAID',
        data.comment || 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED',
        undefined,
        data.paymentConfirmationAttachment,
        data.paymentConfirmationAttachments
      );
    }
  }

  public async promptReject(): Promise<void> {
    if (!this.request || !this.canManage) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('REQUESTS.MANAGE_PANEL.REJECT_HEADER') || 'Reject Request',
      message: this.translate.instant('REQUESTS.MANAGE_PANEL.REJECT_DESC') || 'Provide the rejection reason for the applicant:',
      inputs: [
        {
          name: 'reason',
          type: 'textarea',
          placeholder: this.translate.instant('REQUESTS.MANAGE_PANEL.REJECTION_REASON_PLACEHOLDER') || 'Enter rejection reason...'
        }
      ],
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL') || 'Cancel',
          role: 'cancel'
        },
        {
          text: this.translate.instant('REQUESTS.STATUSES.REJECTED') || 'Reject',
          role: 'destructive',
          handler: async (data) => {
            const reason = (data.reason || '').trim();
            if (!reason) {
              this.showToast('REQUESTS.MANAGE_PANEL.REASON_REQUIRED', 'warning');
              return false;
            }
            await this.executeStatusChange('REJECTED', reason, reason);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  public getPaymentConfirmations(): AttachmentFile[] {
    if (!this.request) return [];
    if (this.request.paymentConfirmationAttachments && this.request.paymentConfirmationAttachments.length > 0) {
      return this.request.paymentConfirmationAttachments;
    }
    if (this.request.paymentConfirmationAttachment) {
      return [this.request.paymentConfirmationAttachment];
    }
    return [];
  }

  private async loadLinkedAdvance(): Promise<void> {
    this.linkedAdvance = undefined;
    if (!this.request || this.request.requestType !== 'ADVANCE_PAYMENT' || !this.canEditFinances) {
      return;
    }
    const reqId = String(this.request.requestId || '').trim();
    if (!reqId) return;
    const years = Array.from(new Set([Number(this.request.year) || new Date().getFullYear(), new Date().getFullYear()]));
    try {
      for (const yr of years) {
        const list = await this.financesService.getAdvances(yr, { summaryOnly: true }).catch(() => []);
        const match = (list || []).find((a) => String(a.sourceRequestId || '').trim() === reqId);
        if (match) {
          this.linkedAdvance = match;
          return;
        }
      }
    } catch {
      this.linkedAdvance = undefined;
    }
  }

  public createAdvanceFromRequest(): void {
    if (!this.request || !this.canCreateAdvanceEntry) return;
    if (this.linkedAdvance) {
      this.openLinkedAdvance();
      return;
    }
    this.financesNav.jumpToCreateAdvanceFromRequest(this.request);
  }

  public openLinkedAdvance(): void {
    if (!this.linkedAdvance) return;
    this.financesNav.jumpTo({
      subtab: 'ADVANCES',
      year: this.linkedAdvance.year,
      targetId: this.linkedAdvance.id,
      openEditor: true
    });
  }

  private async loadLinkedDelegation(): Promise<void> {
    this.linkedDelegation = undefined;
    if (!this.request || this.request.requestType !== 'DELEGATION_SETTLEMENT' || !this.canEditFinances) {
      return;
    }
    const reqId = String(this.request.requestId || '').trim();
    if (!reqId) return;
    const years = Array.from(new Set([Number(this.request.year) || new Date().getFullYear(), new Date().getFullYear()]));
    try {
      for (const yr of years) {
        const list = await this.financesService.getDelegations(yr, { skipSign: true }).catch(() => []);
        const match = (list || []).find((d) => String(d.sourceRequestId || '').trim() === reqId);
        if (match) {
          this.linkedDelegation = match;
          return;
        }
      }
    } catch {
      this.linkedDelegation = undefined;
    }
  }

  public createDelegationFromRequest(): void {
    if (!this.request || !this.canCreateDelegationEntry) return;
    if (this.linkedDelegation) {
      this.openLinkedDelegation();
      return;
    }
    this.financesNav.jumpToCreateDelegationFromRequest(this.request);
  }

  public openLinkedDelegation(): void {
    if (!this.linkedDelegation) return;
    this.financesNav.jumpTo({
      subtab: 'DELEGATIONS',
      year: this.linkedDelegation.year,
      targetId: this.linkedDelegation.id,
      openEditor: true
    });
  }

  private async executeStatusChange(
    newStatus: RequestStatus,
    comment?: string,
    adminRemarks?: string,
    paymentConfirmationAttachment?: AttachmentFile,
    paymentConfirmationAttachments?: AttachmentFile[]
  ): Promise<void> {
    if (!this.request) return;
    this.isUpdatingStatus = true;
    try {
      const updated = await this.requestsService.updateRequestStatus(
        this.request.requestId,
        newStatus,
        comment,
        adminRemarks,
        paymentConfirmationAttachment,
        paymentConfirmationAttachments
      );
      this.request = updated;
      if (newStatus === 'APPROVED' && this.canCreateAdvanceEntry) {
        await this.loadLinkedAdvance();
        const hasLinked = Boolean(this.linkedAdvance);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant(
            hasLinked
              ? 'REQUESTS.ADVANCE_SETTLEMENT.APPROVED_OPEN_ADVANCE_TOAST'
              : 'REQUESTS.ADVANCE_SETTLEMENT.APPROVED_CREATE_ADVANCE_TOAST'
          ),
          duration: 6000,
          position: 'bottom',
          color: 'success',
          buttons: [
            {
              text: hasLinked
                ? this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.OPEN_ADVANCE_BTN', {
                    number: this.linkedAdvance!.advanceNumber
                  })
                : this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.CREATE_ADVANCE_BTN'),
              handler: () => {
                if (hasLinked) {
                  this.openLinkedAdvance();
                } else {
                  this.createAdvanceFromRequest();
                }
              }
            }
          ]
        });
        await toast.present();
      } else if (newStatus === 'APPROVED' && this.canCreateDelegationEntry) {
        await this.loadLinkedDelegation();
        const hasLinked = Boolean(this.linkedDelegation);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant(
            hasLinked
              ? 'REQUESTS.DELEGATION_LINK.APPROVED_OPEN_TOAST'
              : 'REQUESTS.DELEGATION_LINK.APPROVED_CREATE_TOAST'
          ),
          duration: 6000,
          position: 'bottom',
          color: 'success',
          buttons: [
            {
              text: hasLinked
                ? this.translate.instant('REQUESTS.DELEGATION_LINK.OPEN_BTN', {
                    number: this.linkedDelegation!.sequenceNumber
                  })
                : this.translate.instant('REQUESTS.DELEGATION_LINK.CREATE_BTN'),
              handler: () => {
                if (hasLinked) {
                  this.openLinkedDelegation();
                } else {
                  this.createDelegationFromRequest();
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
    } finally {
      this.isUpdatingStatus = false;
    }
  }

  private async showToast(messageKey: string, color: string): Promise<void> {
    const msg = this.translate.instant(messageKey);
    const toast = await this.toastCtrl.create({
      message: msg && msg !== messageKey ? msg : messageKey,
      duration: 3500,
      position: 'bottom',
      color
    });
    await toast.present();
  }
}
