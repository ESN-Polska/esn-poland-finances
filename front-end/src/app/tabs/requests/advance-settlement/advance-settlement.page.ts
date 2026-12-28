import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AdvanceRecord,
  AdvanceSettlementExpenseItem,
  canUserSubmitAdvanceSettlement
} from '@models/subledgers.model';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { Currency } from '@models/financial-request.model';
import { FinancesService } from '../../../services/finances.service';
import { AppService } from '../../../app.service';
import { MediaService } from '../../../common/media.service';
import { buildRequestRouteCommands } from '../utils/request-route.util';
import { exportAdvanceSummaryToPdf } from '../../finances/utils/advance-summary-pdf.util';
import { resolveMissingDocumentEurRates } from '../../finances/utils/advance-summary-pdf-loader.util';

@Component({
  selector: 'app-advance-settlement-page',
  templateUrl: './advance-settlement.page.html',
  styleUrls: ['./advance-settlement.page.scss']
})
export class AdvanceSettlementPage implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  private app = inject(AppService);
  private mediaService = inject(MediaService);

  private static readonly MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;
  private uploadTracker = this.mediaService.createSessionUploadTracker();
  private localBlobUrls = new Map<string, string>();
  private activeUploads = 0;
  private loadedAdvanceId: string | null = null;

  public isLoading = true;
  public isSaving = false;
  public get isUploading(): boolean {
    return this.activeUploads > 0;
  }
  public isExportingPdf = false;
  public copiedReturnTitle = false;
  private copyReturnTitleTimer?: ReturnType<typeof setTimeout>;
  public advance: AdvanceRecord | null = null;

  public explanation = '';
  public items: AdvanceSettlementExpenseItem[] = [];
  public returnConfirmationAttachments: DocumentAttachmentItem[] = [];

  public get canEdit(): boolean {
    return canUserSubmitAdvanceSettlement(this.advance);
  }

  public get settlementStatus(): string {
    return this.advance?.settlementRequest?.status || 'NONE';
  }

  public get advanceCurrency(): Currency {
    return (this.advance?.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
  }

  public get otherCurrency(): Currency {
    return this.advanceCurrency === 'EUR' ? 'PLN' : 'EUR';
  }

  public get hasMixedCurrencies(): boolean {
    return this.items.some((it) => (it.currency || this.advanceCurrency).toUpperCase() !== this.advanceCurrency);
  }

  public get totalSpent(): number {
    return Math.round(
      this.items
        .filter((it) => (it.currency || this.advanceCurrency).toUpperCase() === this.advanceCurrency)
        .reduce((sum, it) => sum + (Number(it.amount) || 0), 0) * 100
    ) / 100;
  }

  public get otherCurrencySpent(): number {
    return Math.round(
      this.items
        .filter((it) => (it.currency || this.advanceCurrency).toUpperCase() !== this.advanceCurrency)
        .reduce((sum, it) => sum + (Number(it.amount) || 0), 0) * 100
    ) / 100;
  }

  public get diffAmount(): number {
    return Math.round(((Number(this.advance?.payoutGrossAmount) || 0) - this.totalSpent) * 100) / 100;
  }

  public get hasUserSubmission(): boolean {
    return (
      this.explanation.trim().length > 0 ||
      this.items.length > 0 ||
      this.returnConfirmationAttachments.length > 0
    );
  }

  public get showFormalSummary(): boolean {
    return Boolean(this.advance?.isSettled) || ((Number(this.advance?.usedGrossAmount) || 0) > 0 && !this.hasUserSubmission);
  }

  public get displaySpentAmount(): number {
    return this.showFormalSummary ? Number(this.advance?.usedGrossAmount) || 0 : this.totalSpent;
  }

  public get displayDiffAmount(): number {
    return this.showFormalSummary ? Number(this.advance?.remainingBalance) || 0 : this.diffAmount;
  }

  public openSourceRequest(): void {
    const reqId = this.advance?.sourceRequestId;
    if (!reqId) return;
    this.router.navigate(buildRequestRouteCommands('view', reqId));
  }

  public async copyReturnTransferTitle(): Promise<void> {
    const title = (this.advance?.settlementRequest?.returnTransferTitle || '').trim();
    if (!title) return;
    let ok = false;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(title);
        ok = true;
      } else {
        const el = document.createElement('textarea');
        el.value = title;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        ok = document.execCommand('copy');
        document.body.removeChild(el);
      }
    } catch {
      ok = false;
    }

    if (ok) {
      this.copiedReturnTitle = true;
      if (this.copyReturnTitleTimer) {
        clearTimeout(this.copyReturnTitleTimer);
      }
      this.copyReturnTitleTimer = setTimeout(() => {
        this.copiedReturnTitle = false;
      }, 1800);
      await this.showToast('COMMON.COPY_SUCCESS', 'success');
    } else {
      await this.showToast('COMMON.COPY_FAILED', 'danger');
    }
  }

  public async downloadSummaryPdf(): Promise<void> {
    if (!this.advance?.isSettled || this.isExportingPdf) return;
    const isEn = this.app.currentLanguage === 'en';
    if (!(await this.app.ensureDocumentExportConfigured(isEn ? 'en' : 'pl'))) return;
    this.isExportingPdf = true;
    try {
      const documentEurRates = await resolveMissingDocumentEurRates(this.advance);
      const ok = exportAdvanceSummaryToPdf({
        advance: this.advance,
        documentEurRates,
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
        await this.showToast('FINANCES.ADVANCES.EXPORT_SINGLE_PDF_ERROR', 'warning');
      }
    } catch (err) {
      console.error('Failed to export advance summary PDF', err);
      await this.showToast('COMMON.LOAD_ERROR', 'danger');
    } finally {
      this.isExportingPdf = false;
    }
  }

  async ngOnInit(): Promise<void> {
    if (this.app.currentUser?.isGuest) {
      this.router.navigate(['/t/requests'], { replaceUrl: true });
      return;
    }
    const id = this.route.snapshot.paramMap.get('id');
    if (!id) {
      this.router.navigate(['/t/requests'], { replaceUrl: true });
      return;
    }
    this.loadedAdvanceId = id;
    await this.loadAdvance(id);
  }

  async ionViewWillEnter(): Promise<void> {
    if (this.app.currentUser?.isGuest) {
      this.router.navigate(['/t/requests'], { replaceUrl: true });
      return;
    }
    const id = this.route.snapshot.paramMap.get('id');
    if (id && id !== this.loadedAdvanceId) {
      this.loadedAdvanceId = id;
      this.clearLocalBlobUrls();
      this.uploadTracker.cleanupAll();
      await this.loadAdvance(id);
    }
  }

  ngOnDestroy(): void {
    if (this.copyReturnTitleTimer) {
      clearTimeout(this.copyReturnTitleTimer);
    }
    this.clearLocalBlobUrls();
    this.uploadTracker.destroy();
  }

  private clearLocalBlobUrls(): void {
    for (const url of this.localBlobUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    this.localBlobUrls.clear();
  }

  private async loadAdvance(id: string): Promise<void> {
    this.isLoading = true;
    try {
      const loaded = await this.financesService.getMyAdvanceById(id);
      if (!loaded) {
        await this.showToast('REQUESTS.ADVANCE_SETTLEMENT.NOT_FOUND', 'danger');
        this.router.navigate(['/t/requests'], { queryParams: { view: 'settlements' }, replaceUrl: true });
        return;
      }
      this.advance = loaded;
      const sub = loaded.settlementRequest?.submission;
      this.explanation = sub?.explanation || '';
      this.items = (sub?.items || []).map((it) => ({
        ...it,
        attachments: [...(it.attachments || [])]
      }));
      this.returnConfirmationAttachments = [...(sub?.returnConfirmationAttachments || [])];
    } catch (err: any) {
      console.error('Failed to load advance for settlement', err);
      await this.showToast('REQUESTS.ADVANCE_SETTLEMENT.LOAD_ERROR', 'danger');
      this.router.navigate(['/t/requests'], { queryParams: { view: 'settlements' }, replaceUrl: true });
    } finally {
      this.isLoading = false;
    }
  }

  public goBack(): void {
    this.router.navigate(['/t/requests'], { queryParams: { view: 'settlements' } });
  }

  public addItem(): void {
    if (!this.canEdit) return;
    const defaultCurr: Currency = this.advance?.currency === 'EUR' ? 'EUR' : 'PLN';
    this.items.push({
      id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      description: '',
      amount: 0,
      currency: defaultCurr,
      documentNumber: '',
      documentDate: new Date().toISOString().substring(0, 10),
      attachments: []
    });
  }

  public removeItem(index: number): void {
    if (!this.canEdit) return;
    const removed = this.items[index];
    for (const att of removed?.attachments || []) {
      if (att.s3Key) {
        this.uploadTracker.release(att.s3Key);
        const blobUrl = this.localBlobUrls.get(att.s3Key);
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl);
          this.localBlobUrls.delete(att.s3Key);
        }
      }
    }
    this.items.splice(index, 1);
  }

  public async onItemFileSelected(event: any, item: AdvanceSettlementExpenseItem): Promise<void> {
    const file: File | undefined = event?.target?.files?.[0];
    if (event?.target) event.target.value = '';
    if (!file || !this.canEdit) return;
    if (file.size > AdvanceSettlementPage.MAX_FILE_SIZE_BYTES) {
      const maxMb = Math.round(AdvanceSettlementPage.MAX_FILE_SIZE_BYTES / (1024 * 1024));
      await this.showToast('REQUESTS.VALIDATION.FILE_TOO_LARGE', 'warning', { max: `${maxMb}MB` });
      return;
    }
    this.activeUploads++;
    try {
      const res = await this.mediaService.uploadDocument(file);
      if (res.s3Key) {
        this.uploadTracker.track(res.s3Key);
        this.localBlobUrls.set(res.s3Key, URL.createObjectURL(file));
      }
      item.attachments = [
        ...(item.attachments || []),
        {
          fileId: res.id || `file_${Date.now()}`,
          fileName: file.name,
          fileSize: file.size,
          contentType: file.type,
          s3Key: res.s3Key,
          uploadedAt: new Date().toISOString()
        }
      ];
    } catch (err: any) {
      await this.showToast(err?.message || 'COMMON.UPLOAD_ERROR', 'danger');
    } finally {
      this.activeUploads = Math.max(0, this.activeUploads - 1);
    }
  }

  public removeItemAttachment(item: AdvanceSettlementExpenseItem, attIndex: number): void {
    if (!this.canEdit) return;
    const att = item.attachments[attIndex];
    if (att?.s3Key) {
      this.uploadTracker.release(att.s3Key);
      const blobUrl = this.localBlobUrls.get(att.s3Key);
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        this.localBlobUrls.delete(att.s3Key);
      }
    }
    item.attachments.splice(attIndex, 1);
  }

  public async onReturnFileSelected(event: any): Promise<void> {
    const files: FileList | undefined = event?.target?.files;
    if (event?.target) event.target.value = '';
    if (!files?.length || !this.canEdit) return;
    this.activeUploads++;
    try {
      for (const file of Array.from(files)) {
        if (file.size > AdvanceSettlementPage.MAX_FILE_SIZE_BYTES) {
          const maxMb = Math.round(AdvanceSettlementPage.MAX_FILE_SIZE_BYTES / (1024 * 1024));
          await this.showToast('REQUESTS.VALIDATION.FILE_TOO_LARGE', 'warning', { max: `${maxMb}MB` });
          continue;
        }
        const res = await this.mediaService.uploadDocument(file);
        if (res.s3Key) {
          this.uploadTracker.track(res.s3Key);
          this.localBlobUrls.set(res.s3Key, URL.createObjectURL(file));
        }
        this.returnConfirmationAttachments.push({
          fileId: res.id || `file_${Date.now()}`,
          fileName: file.name,
          fileSize: file.size,
          contentType: file.type,
          s3Key: res.s3Key,
          uploadedAt: new Date().toISOString()
        });
      }
    } catch (err: any) {
      await this.showToast(err?.message || 'COMMON.UPLOAD_ERROR', 'danger');
    } finally {
      this.activeUploads = Math.max(0, this.activeUploads - 1);
    }
  }

  public removeReturnAttachment(index: number): void {
    if (!this.canEdit) return;
    const att = this.returnConfirmationAttachments[index];
    if (att?.s3Key) {
      this.uploadTracker.release(att.s3Key);
      const blobUrl = this.localBlobUrls.get(att.s3Key);
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        this.localBlobUrls.delete(att.s3Key);
      }
    }
    this.returnConfirmationAttachments.splice(index, 1);
  }

  public async openAttachment(att: DocumentAttachmentItem): Promise<void> {
    if (!this.advance?.id) return;
    const localUrl = att?.s3Key ? this.localBlobUrls.get(att.s3Key) : undefined;
    if (localUrl) {
      window.open(localUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    await this.mediaService.openProtectedAttachment(att as any, {
      contextType: 'subledger',
      contextId: this.advance.id
    });
  }

  public async save(mode: 'DRAFT' | 'SUBMITTED'): Promise<void> {
    if (!this.advance || !this.canEdit || this.isSaving) return;

    if (mode === 'SUBMITTED') {
      const hasAny = this.explanation.trim().length > 0 || this.items.length > 0 || this.returnConfirmationAttachments.length > 0;
      if (!hasAny) {
        await this.showToast('REQUESTS.ADVANCE_SETTLEMENT.VALIDATION_EMPTY', 'warning');
        return;
      }
      for (const it of this.items) {
        if (!it.description.trim() || !(Number(it.amount) > 0)) {
          await this.showToast('REQUESTS.ADVANCE_SETTLEMENT.VALIDATION_ITEM', 'warning');
          return;
        }
      }
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.CONFIRM_TITLE'),
        message: this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.CONFIRM_MSG'),
        buttons: [
          { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
          {
            text: this.translate.instant('REQUESTS.ADVANCE_SETTLEMENT.SUBMIT_BTN'),
            handler: () => {
              void this.executeSave(mode);
            }
          }
        ]
      });
      await alert.present();
      return;
    }

    await this.executeSave(mode);
  }

  private async executeSave(mode: 'DRAFT' | 'SUBMITTED'): Promise<void> {
    if (!this.advance) return;
    this.isSaving = true;
    try {
      const updated = await this.financesService.submitMyAdvanceSettlement({
        advanceId: this.advance.id,
        mode,
        explanation: this.explanation.trim(),
        items: this.items.map((it) => ({
          id: it.id,
          description: (it.description || '').trim(),
          amount: Number(it.amount) || 0,
          currency: it.currency === 'EUR' ? 'EUR' : 'PLN',
          documentNumber: it.documentNumber?.trim() || undefined,
          documentDate: it.documentDate || undefined,
          attachments: (it.attachments || []).map((a) => ({
            fileId: a.fileId,
            fileName: a.fileName || 'attachment',
            fileSize: a.fileSize,
            contentType: a.contentType,
            s3Key: a.s3Key || '',
            uploadedAt: a.uploadedAt
          }))
        })),
        returnConfirmationAttachments: this.returnConfirmationAttachments.map((a) => ({
          fileId: a.fileId,
          fileName: a.fileName || 'attachment',
          fileSize: a.fileSize,
          contentType: a.contentType,
          s3Key: a.s3Key || '',
          uploadedAt: a.uploadedAt
        }))
      });
      this.advance = updated;
      const savedKeys = [
        ...this.items.flatMap((it) => (it.attachments || []).map((a) => a.s3Key)),
        ...this.returnConfirmationAttachments.map((a) => a.s3Key)
      ];
      this.uploadTracker.markSaved(savedKeys);
      this.clearLocalBlobUrls();
      await this.showToast(
        mode === 'SUBMITTED'
          ? 'REQUESTS.ADVANCE_SETTLEMENT.SUBMIT_SUCCESS'
          : 'REQUESTS.ADVANCE_SETTLEMENT.DRAFT_SAVED',
        'success'
      );
      if (mode === 'SUBMITTED') {
        this.router.navigate(['/t/requests'], { queryParams: { view: 'settlements' }, replaceUrl: true });
      }
    } catch (err: any) {
      await this.showToast(err?.error?.message || err?.message || 'COMMON.SAVE_ERROR', 'danger');
    } finally {
      this.isSaving = false;
    }
  }

  private async showToast(keyOrMsg: string, color: string, params?: Record<string, any>): Promise<void> {
    const tr = this.translate.instant(keyOrMsg, params);
    const toast = await this.toastCtrl.create({
      message: tr && tr !== keyOrMsg ? tr : keyOrMsg,
      duration: 3000,
      color
    });
    await toast.present();
  }
}
