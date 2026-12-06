import { Component, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AttachmentFile, FinancialRequest, RequestStatus } from '@models/financial-request.model';
import { AppPermission, UsersOriginDisplayOptions } from '@models/configurations.model';
import { RequestsService } from '../../../services/requests.service';
import { AppService } from '../../../app.service';
import { NavigationHistoryService } from '../../../services/navigation-history.service';
import { formatIbanDisplay } from '../../../utils/bank-utils';
import { resolveRequestIdFromRoute } from '../utils/request-route.util';

@Component({
  selector: 'app-request-view',
  templateUrl: './request-view.page.html',
  styleUrls: ['./request-view.page.scss']
})
export class RequestViewPage implements OnInit {
  public request?: FinancialRequest;
  public isLoading = true;
  public avatarError = false;
  private loadPromise: Promise<void> | null = null;

  public get canManage(): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.REQUESTS.PARENT) ||
      user.hasPermission(AppPermission.REQUESTS.MANAGE)
    );
  }

  public get canExport(): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.REQUESTS.PARENT) ||
      user.hasPermission(AppPermission.REQUESTS.EXPORT)
    );
  }

  public get canViewAll(): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
      user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
      user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
      user.hasPermission(AppPermission.REQUESTS.PARENT)
    );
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
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private requestsService: RequestsService,
    private navHistory: NavigationHistoryService,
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
    if (!this.request) return '';
    const displayOption = this.appService.configurations?.usersOriginDisplay || UsersOriginDisplayOptions.BOTH;
    if (typeof this.request.getOrigin === 'function') {
      const origin = this.request.getOrigin(displayOption);
      if (origin) return origin;
    }
    if (typeof this.request.getSectionOrCountry === 'function') {
      return this.request.getSectionOrCountry(displayOption);
    }
    const cleanSection = this.request.section?.trim();
    const cleanCountry = this.request.country?.trim();
    if (displayOption === UsersOriginDisplayOptions.COUNTRY) return cleanCountry || '';
    if (displayOption === UsersOriginDisplayOptions.SECTION) return cleanSection || '';
    if (cleanCountry && cleanSection) {
      if (cleanCountry === cleanSection) return cleanSection;
      return `${cleanCountry} - ${cleanSection}`;
    }
    return cleanSection || cleanCountry || '';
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
    const [seq, year] = this.request.requestId.split('/');
    if (year && seq) {
      this.router.navigate(['/t/requests/edit', year, seq]);
    } else {
      this.router.navigate(['/t/requests/edit', encodeURIComponent(this.request.requestId)]);
    }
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
            await this.requestsService.deleteDraft(this.request!.requestId);
            await this.showToast('REQUESTS.DELETE_SUCCESS', 'success');
            this.router.navigate(['/t/requests'], { replaceUrl: true });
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
    const [seq, year] = this.request.requestId.split('/');
    if (year && seq) {
      this.router.navigate(['/t/requests/review', year, seq]);
    } else {
      this.router.navigate(['/t/requests/review', encodeURIComponent(this.request.requestId)]);
    }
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
    if (attachment.url) {
      window.open(attachment.url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (attachment.s3Key) {
      const url = `https://media.finances.esn-poland.link/${attachment.s3Key.replace(/^\/+/, '')}`;
      window.open(url, '_blank', 'noopener,noreferrer');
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
