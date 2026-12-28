import { Component, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AttachmentFile, FinancialRequest } from '@models/financial-request.model';
import { AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { RequestsService } from '../../../services/requests.service';
import { FinancesService } from '../../../services/finances.service';
import { AppService } from '../../../app.service';
import { NavigationHistoryService } from '../../../services/navigation-history.service';
import { MediaService } from '../../../common/media.service';
import { MergeTicketsPdfModalComponent } from '../review/merge-tickets-pdf-modal/merge-tickets-pdf-modal.component';
import { formatIbanDisplay } from '../../../utils/bank-utils';
import {
  buildRequestRouteCommands,
  getRequestOriginLabel,
  resolveRequestIdFromRoute
} from '../utils/request-route.util';

@Component({
  selector: 'app-request-view',
  templateUrl: './request-view.page.html',
  styleUrls: ['./request-view.page.scss']
})
export class RequestViewPage implements OnInit {
  public request?: FinancialRequest;
  public linkedAdvance?: AdvanceRecord;
  public linkedDelegation?: DelegationRecord;
  public isLoading = true;
  public avatarError = false;
  private loadPromise: Promise<void> | null = null;

  public get canManage(): boolean {
    return this.requestsService.canManageRequests();
  }

  public get canExport(): boolean {
    return this.requestsService.canExportRequests();
  }

  public get canViewAll(): boolean {
    return this.requestsService.canViewAllRequests();
  }

  public get isAuditorOnly(): boolean {
    return !!this.appService.currentUser?.isAuditorOnly;
  }

  public get isOwner(): boolean {
    const user = this.appService.currentUser;
    return !!user && !!this.request && this.request.isOwnedBy(user);
  }

  public formatIbanDisplay = formatIbanDisplay;

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private alertCtrl: AlertController,
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    public requestsService: RequestsService,
    private financesService: FinancesService,
    private navHistory: NavigationHistoryService,
    private mediaService: MediaService,
    public appService: AppService
  ) {}

  public async ngOnInit(): Promise<void> {
    await this.refreshRequest();
  }

  public async ionViewWillEnter(): Promise<void> {
    await this.refreshRequest();
  }

  private async refreshRequest(): Promise<void> {
    const requestId = resolveRequestIdFromRoute(this.route);
    if (!requestId) {
      this.router.navigate(['/t/requests']);
      return;
    }
    await this.loadRequest(requestId);
  }

  public async loadRequest(requestId: string): Promise<void> {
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
          this.router.navigate(['/t/requests']);
          return;
        }

        const currentUser = this.appService.currentUser;
        const isOwner = found.isOwnedBy(currentUser);
        if (!this.canViewAll && !isOwner) {
          await this.showToast('REQUESTS.ACCESS_DENIED', 'danger');
          this.router.navigate(['/t/requests']);
          return;
        }

        this.request = found;
        this.linkedAdvance = undefined;
        this.linkedDelegation = undefined;
        if (found.requestType === 'ADVANCE_PAYMENT' && isOwner && currentUser && !currentUser.isGuest) {
          void this.financesService
            .getMyAdvances()
            .then((list) => {
              this.linkedAdvance = (list || []).find(
                (a) => String(a.sourceRequestId || '').trim() === String(found.requestId || '').trim()
              );
            })
            .catch(() => {
              this.linkedAdvance = undefined;
            });
        } else if (found.requestType === 'DELEGATION_SETTLEMENT' && isOwner && currentUser && !currentUser.isGuest) {
          void this.financesService
            .getMyDelegations()
            .then((list) => {
              this.linkedDelegation = (list || []).find(
                (d) => String(d.sourceRequestId || '').trim() === String(found.requestId || '').trim()
              );
            })
            .catch(() => {
              this.linkedDelegation = undefined;
            });
        }
      } catch (err: any) {
        console.error('Failed to load request', err);
        if (err?.message?.includes('Access denied') || err?.status === 403 || err?.statusCode === 403) {
          await this.showToast('REQUESTS.ACCESS_DENIED', 'danger');
        } else {
          await this.showToast('REQUESTS.LOAD_ERROR', 'danger');
        }
        this.router.navigate(['/t/requests']);
      } finally {
        this.isLoading = false;
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  public openAccountsProfile(identifier?: string | any): void {
    this.appService.openAccountsProfile(identifier || this.request);
  }

  public getSubmitterSection(): string {
    return getRequestOriginLabel(this.request, this.appService.configurations?.usersOriginDisplay);
  }

  public canEdit(): boolean {
    const user = this.appService.currentUser;
    if (!user || !this.request) return false;
    return this.request.isEditableBy(user);
  }

  public canDeleteDraft(): boolean {
    const user = this.appService.currentUser;
    if (!user || !this.request) return false;
    return this.request.status === 'DRAFT' && (this.isOwner || !!user.isAdministrator);
  }

  public editRequest(): void {
    if (!this.request || !this.canEdit()) return;
    this.router.navigate(buildRequestRouteCommands('edit', this.request.requestId));
  }

  public openAdvanceSettlement(): void {
    if (!this.linkedAdvance) return;
    this.router.navigate(['/t/requests/settle-advance', this.linkedAdvance.id]);
  }

  public openDelegationSettlements(): void {
    if (!this.linkedDelegation) return;
    this.router.navigate(['/t/requests'], {
      queryParams: { view: 'settlements', targetId: this.linkedDelegation.id }
    });
  }

  public async confirmDeleteDraft(): Promise<void> {
    if (!this.request || !this.canDeleteDraft()) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('COMMON.DELETE_DRAFT') || 'Delete Draft',
      message: this.translate.instant('REQUESTS.DELETE_CONFIRM_MSG') || 'Are you sure you want to delete this draft?',
      buttons: [
        {
          text: this.translate.instant('COMMON.CANCEL') || 'Cancel',
          role: 'cancel'
        },
        {
          text: this.translate.instant('COMMON.DELETE') || 'Delete',
          role: 'destructive',
          handler: async () => {
            try {
              await this.requestsService.deleteDraft(this.request!.requestId);
              await this.showToast('REQUESTS.DELETE_SUCCESS', 'success');
              this.router.navigate(['/t/requests'], { replaceUrl: true });
            } catch (err: any) {
              const msg = err?.message || this.translate.instant('REQUESTS.DELETE_ERROR');
              await this.showToast(msg, 'danger');
            }
          }
        }
      ]
    });

    await alert.present();
  }

  public goBack(): void {
    const lastContext = this.navHistory.getLastNonDetailUrl();
    if (lastContext && (lastContext === '/t/requests/payouts' || lastContext === '/t/requests/manage/payouts')) {
      this.navHistory.goBack(lastContext);
      return;
    }
    const isSubmitter = this.request ? this.isOwner : !this.canViewAll;
    const fallback = isSubmitter ? '/t/requests' : '/t/requests/manage';
    this.navHistory.goBack(fallback);
  }

  public exportCurrentRequest(): void {
    if (!this.request || !this.canExport) return;
    this.requestsService.exportToCsv([this.request], `request-${this.request.displayId.replace(/[\/\\?%*:|"<>]/g, '_')}.csv`);
    this.showToast('REQUESTS.MANAGE_PANEL.EXPORT_SUCCESS', 'success');
  }

  public goToReview(): void {
    if (!this.request || !this.canManage) return;
    this.router.navigate(buildRequestRouteCommands('review', this.request.requestId));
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
