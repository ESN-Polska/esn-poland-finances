import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AdvanceRecord } from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { MediaService } from '../../../../common/media.service';

@Component({
  selector: 'app-advance-settlement-review-modal',
  templateUrl: './advance-settlement-review-modal.component.html',
  styleUrls: ['./advance-settlement-review-modal.component.scss']
})
export class AdvanceSettlementReviewModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);

  @Input() advance!: AdvanceRecord;
  @Input() mode: 'REQUEST' | 'REVIEW' = 'REQUEST';
  @Input() canEdit = true;

  public submitting = false;
  public recipientEmail = '';
  public dueDate = '';
  public preferredLanguage: 'pl' | 'en' = 'pl';
  public managerMessage = '';
  public returnTransferTitle = '';
  public showChangesBox = false;
  public reviewerComment = '';

  ngOnInit(): void {
    const sr = this.advance?.settlementRequest;
    this.recipientEmail = this.advance?.recipientEmail || '';
    const defaultDue = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().substring(0, 10);
    this.dueDate = sr?.dueDate || defaultDue;
    this.preferredLanguage = sr?.preferredLanguage || 'pl';
    this.managerMessage = sr?.managerMessage || '';
    this.returnTransferTitle = sr?.returnTransferTitle || '';
    this.reviewerComment = sr?.reviewerComment || '';
  }

  public get isReturnRequired(): boolean {
    if (!this.advance || this.advance.isSettled) return false;
    return (Number(this.advance.remainingBalance) || 0) > 0.005;
  }

  public get isReturnRequiredInReview(): boolean {
    if (!this.advance || this.advance.isSettled) return false;
    if (this.hasMixedCurrencies) return this.isReturnRequired;
    return this.balanceDiff > 0.005 || this.isReturnRequired;
  }

  public get submission() {
    return this.advance?.settlementRequest?.submission;
  }

  public get advanceCurrency(): 'PLN' | 'EUR' {
    return (this.advance?.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  }

  public get otherCurrency(): 'PLN' | 'EUR' {
    return this.advanceCurrency === 'EUR' ? 'PLN' : 'EUR';
  }

  public get hasMixedCurrencies(): boolean {
    const items = this.submission?.items || [];
    return items.some((it) => (it.currency || this.advanceCurrency).toUpperCase() !== this.advanceCurrency);
  }

  public get itemsTotal(): number {
    const items = this.submission?.items || [];
    return Math.round(
      items
        .filter((it) => (it.currency || this.advanceCurrency).toUpperCase() === this.advanceCurrency)
        .reduce((sum, it) => sum + (Number(it.amount) || 0), 0) * 100
    ) / 100;
  }

  public get otherCurrencyItemsTotal(): number {
    const items = this.submission?.items || [];
    return Math.round(
      items
        .filter((it) => (it.currency || this.advanceCurrency).toUpperCase() !== this.advanceCurrency)
        .reduce((sum, it) => sum + (Number(it.amount) || 0), 0) * 100
    ) / 100;
  }

  public get balanceDiff(): number {
    return Math.round(((Number(this.advance?.payoutGrossAmount) || 0) - this.itemsTotal) * 100) / 100;
  }

  public get canReviewActions(): boolean {
    return this.canEdit && !this.advance?.isSettled && this.advance?.settlementRequest?.status === 'SUBMITTED';
  }

  public async openAttachment(att: { s3Key?: string; url?: string; fileName?: string }): Promise<void> {
    if (!att?.s3Key && !att?.url) return;
    await this.mediaService.openProtectedAttachment(att as any, {
      contextType: 'subledger',
      contextId: this.advance.id
    });
  }

  public async sendRequest(): Promise<void> {
    const email = (this.recipientEmail || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      const t = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.EMAIL_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await t.present();
      return;
    }

    this.submitting = true;
    try {
      const action = this.advance.settlementRequest?.status === 'NONE' || !this.advance.settlementRequest?.status ? 'REQUEST' : 'REMIND';
      const updated = await this.financesService.performAdvanceSettlementAction({
        advanceId: this.advance.id,
        action,
        recipientEmail: email,
        dueDate: this.dueDate || undefined,
        managerMessage: (this.managerMessage || '').trim(),
        returnTransferTitle: this.isReturnRequired ? (this.returnTransferTitle || '').trim() : undefined,
        preferredLanguage: this.preferredLanguage
      });
      const t = await this.toastCtrl.create({
        message: this.translate.instant(
          updated.emailSent
            ? 'FINANCES.ADVANCES.SETTLEMENT_REQUEST.SENT_SUCCESS'
            : 'FINANCES.ADVANCES.SETTLEMENT_REQUEST.SAVED_EMAIL_SKIPPED'
        ),
        duration: 3000,
        color: updated.emailSent ? 'success' : 'warning'
      });
      await t.present();
      await this.modalCtrl.dismiss({ updatedAdvance: updated }, 'saved');
    } catch (err: any) {
      const t = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await t.present();
    } finally {
      this.submitting = false;
    }
  }

  public async requestChanges(): Promise<void> {
    const comment = (this.reviewerComment || '').trim();
    if (!comment) {
      const t = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.COMMENT_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await t.present();
      return;
    }
    this.submitting = true;
    try {
      const updated = await this.financesService.performAdvanceSettlementAction({
        advanceId: this.advance.id,
        action: 'REQUEST_CHANGES',
        reviewerComment: comment,
        returnTransferTitle: this.isReturnRequiredInReview ? (this.returnTransferTitle || '').trim() : undefined,
        preferredLanguage: this.preferredLanguage
      });
      const t = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.CHANGES_SENT'),
        duration: 3000,
        color: 'success'
      });
      await t.present();
      await this.modalCtrl.dismiss({ updatedAdvance: updated }, 'saved');
    } catch (err: any) {
      const t = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await t.present();
    } finally {
      this.submitting = false;
    }
  }

  public async acceptDocuments(): Promise<void> {
    this.submitting = true;
    try {
      const updated = await this.financesService.performAdvanceSettlementAction({
        advanceId: this.advance.id,
        action: 'ACCEPT',
        preferredLanguage: this.preferredLanguage
      });
      const t = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.ADVANCES.SETTLEMENT_REQUEST.ACCEPTED_SUCCESS'),
        duration: 3000,
        color: 'success'
      });
      await t.present();
      await this.modalCtrl.dismiss({ updatedAdvance: updated }, 'saved');
    } catch (err: any) {
      const t = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await t.present();
    } finally {
      this.submitting = false;
    }
  }

  public dismiss(): void {
    this.modalCtrl.dismiss(null, 'cancel');
  }
}
