import { Component, OnInit, inject } from '@angular/core';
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
export class AdvanceSettlementPage implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private translate = inject(TranslateService);
  private financesService = inject(FinancesService);
  private app = inject(AppService);
  private mediaService = inject(MediaService);

  public isLoading = true;
  public isSaving = false;
  public isUploading = false;
  public isExportingPdf = false;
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

  public get totalSpent(): number {
    return Math.round(this.items.reduce((sum, it) => sum + (Number(it.amount) || 0), 0) * 100) / 100;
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

  public async downloadSummaryPdf(): Promise<void> {
    if (!this.advance?.isSettled || this.isExportingPdf) return;
    this.isExportingPdf = true;
    try {
      const documentEurRates = await resolveMissingDocumentEurRates(this.advance);
      const ok = exportAdvanceSummaryToPdf({
        advance: this.advance,
        documentEurRates,
        isEn: this.app.currentLanguage === 'en',
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo()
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
    const id = this.route.snapshot.paramMap.get('id');
    if (!id) {
      this.router.navigate(['/t/requests'], { replaceUrl: true });
      return;
    }
    await this.loadAdvance(id);
  }

  private async loadAdvance(id: string): Promise<void> {
    this.isLoading = true;
    try {
      const loaded = await this.financesService.getMyAdvanceById(id);
      if (!loaded) {
        await this.showToast('REQUESTS.ADVANCE_SETTLEMENT.NOT_FOUND', 'danger');
        this.router.navigate(['/t/requests'], { replaceUrl: true });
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
      this.router.navigate(['/t/requests'], { replaceUrl: true });
    } finally {
      this.isLoading = false;
    }
  }

  public goBack(): void {
    this.router.navigate(['/t/requests']);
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
    this.items.splice(index, 1);
  }

  public async onItemFileSelected(event: any, item: AdvanceSettlementExpenseItem): Promise<void> {
    const file: File | undefined = event?.target?.files?.[0];
    if (event?.target) event.target.value = '';
    if (!file || !this.canEdit) return;
    this.isUploading = true;
    try {
      const res = await this.mediaService.uploadDocument(file);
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
      this.isUploading = false;
    }
  }

  public removeItemAttachment(item: AdvanceSettlementExpenseItem, attIndex: number): void {
    if (!this.canEdit) return;
    item.attachments.splice(attIndex, 1);
  }

  public async onReturnFileSelected(event: any): Promise<void> {
    const files: FileList | undefined = event?.target?.files;
    if (event?.target) event.target.value = '';
    if (!files?.length || !this.canEdit) return;
    this.isUploading = true;
    try {
      for (const file of Array.from(files)) {
        const res = await this.mediaService.uploadDocument(file);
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
      this.isUploading = false;
    }
  }

  public removeReturnAttachment(index: number): void {
    if (!this.canEdit) return;
    this.returnConfirmationAttachments.splice(index, 1);
  }

  public async openAttachment(att: DocumentAttachmentItem): Promise<void> {
    if (!this.advance?.id) return;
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
      await this.showToast(
        mode === 'SUBMITTED'
          ? 'REQUESTS.ADVANCE_SETTLEMENT.SUBMIT_SUCCESS'
          : 'REQUESTS.ADVANCE_SETTLEMENT.DRAFT_SAVED',
        'success'
      );
      if (mode === 'SUBMITTED') {
        this.router.navigate(['/t/requests'], { replaceUrl: true });
      }
    } catch (err: any) {
      await this.showToast(err?.error?.message || err?.message || 'COMMON.SAVE_ERROR', 'danger');
    } finally {
      this.isSaving = false;
    }
  }

  private async showToast(keyOrMsg: string, color: string): Promise<void> {
    const tr = this.translate.instant(keyOrMsg);
    const toast = await this.toastCtrl.create({
      message: tr && tr !== keyOrMsg ? tr : keyOrMsg,
      duration: 3000,
      color
    });
    await toast.present();
  }
}
