import { Component, Input, OnInit } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AttachmentFile } from '@models/financial-request.model';
import { MediaService } from '../../../../common/media.service';
import { ScanPdfPageFormat } from '../../../finances/utils/document-scan-pdf.util';
import {
  AllTicketsMergeFailedError,
  ImageRotation,
  isPdfAttachment,
  MergeFileKind,
  mergeTicketsToPdf,
  normalizeImageRotation,
  TicketMergeErrorReason,
  TicketMergeFailure,
  TicketMergeProgress,
  TicketMergeResult,
  triggerBlobDownload
} from '../../utils/tickets-pdf-merge.util';

interface TicketModalRow {
  attachment: AttachmentFile;
  selected: boolean;
  isPdf: boolean;
  rotation: ImageRotation;
}

@Component({
  selector: 'app-merge-tickets-pdf-modal',
  templateUrl: './merge-tickets-pdf-modal.component.html',
  styleUrls: ['./merge-tickets-pdf-modal.component.scss']
})
export class MergeTicketsPdfModalComponent implements OnInit {
  @Input() requestId?: string;
  @Input() displayId = '';
  @Input() tickets: AttachmentFile[] = [];
  @Input() fileKind: MergeFileKind = 'tickets';
  @Input() titleKey = 'REQUESTS.MERGE_TICKETS_PDF.TITLE';
  @Input() subtitleKey = 'REQUESTS.MERGE_TICKETS_PDF.SUBTITLE';

  public rows: TicketModalRow[] = [];
  public pageFormat: ScanPdfPageFormat = 'AUTO';
  public isMerging = false;
  public progress: TicketMergeProgress | null = null;
  public fatalErrorFailures: TicketMergeFailure[] = [];
  public pendingPartialResult: TicketMergeResult | null = null;

  constructor(
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService,
    private mediaService: MediaService
  ) {}

  ngOnInit(): void {
    this.rows = (this.tickets || []).map(attachment => ({
      attachment,
      selected: true,
      isPdf: isPdfAttachment(attachment),
      rotation: 0
    }));
  }

  public get selectedCount(): number {
    return this.rows.filter(r => r.selected).length;
  }

  public get allSelected(): boolean {
    return this.rows.length > 0 && this.selectedCount === this.rows.length;
  }

  public get hasImageRows(): boolean {
    return this.rows.some(r => !r.isPdf);
  }

  public getOrderNumber(index: number): number | null {
    const row = this.rows[index];
    if (!row?.selected) return null;
    let count = 0;
    for (let i = 0; i <= index; i++) {
      if (this.rows[i].selected) count++;
    }
    return count;
  }

  public toggleAll(): void {
    if (this.isMerging) return;
    const next = !this.allSelected;
    this.rows.forEach(r => (r.selected = next));
    this.clearResultState();
  }

  public onSelectionChange(): void {
    this.clearResultState();
  }

  public onPageFormatChange(event: any): void {
    const val = event?.detail?.value;
    if (val === 'AUTO' || val === 'A4') {
      this.pageFormat = val;
      this.clearResultState();
    }
  }

  public handleReorder(event: any): void {
    if (this.isMerging) {
      event.detail.complete(false);
      return;
    }
    this.rows = event.detail.complete(this.rows) as TicketModalRow[];
    this.clearResultState();
  }

  public moveRow(index: number, delta: -1 | 1): void {
    if (this.isMerging) return;
    const target = index + delta;
    if (target < 0 || target >= this.rows.length) return;
    const next = [...this.rows];
    const tmp = next[index];
    next[index] = next[target];
    next[target] = tmp;
    this.rows = next;
    this.clearResultState();
  }

  public rotateRow(index: number): void {
    if (this.isMerging) return;
    const row = this.rows[index];
    if (!row || row.isPdf) return;
    row.rotation = normalizeImageRotation(row.rotation + 90);
    this.clearResultState();
  }

  public previewAttachment(attachment: AttachmentFile, event?: Event): void {
    event?.stopPropagation();
    void this.mediaService.openProtectedAttachment(attachment, {
      contextType: 'request',
      contextId: this.requestId
    });
  }

  public get progressValue(): number {
    if (!this.progress || !this.progress.total) return 0;
    if (this.progress.phase === 'DOWNLOADING') {
      return Math.min(0.6, (this.progress.current / this.progress.total) * 0.6);
    }
    if (this.progress.phase === 'MERGING') {
      return 0.6 + Math.min(0.32, (this.progress.current / this.progress.total) * 0.32);
    }
    return 0.96;
  }

  public get progressPercent(): number {
    return Math.round(this.progressValue * 100);
  }

  public get progressLabel(): string {
    if (!this.progress) return '';
    if (this.progress.phase === 'DOWNLOADING') {
      return this.translate.instant('REQUESTS.MERGE_TICKETS_PDF.PHASE_DOWNLOADING', {
        current: this.progress.current,
        total: this.progress.total
      });
    }
    if (this.progress.phase === 'MERGING') {
      return this.translate.instant('REQUESTS.MERGE_TICKETS_PDF.PHASE_MERGING', {
        current: this.progress.current,
        total: this.progress.total
      });
    }
    return this.translate.instant('REQUESTS.MERGE_TICKETS_PDF.PHASE_SAVING');
  }

  public getErrorLabel(reason: TicketMergeErrorReason): string {
    return this.translate.instant(`REQUESTS.MERGE_TICKETS_PDF.ERRORS.${reason}`);
  }

  private clearResultState(): void {
    this.fatalErrorFailures = [];
    this.pendingPartialResult = null;
  }

  public async mergeAndDownload(): Promise<void> {
    if (this.isMerging) return;
    const selectedRows = this.rows.filter(r => r.selected);
    if (selectedRows.length === 0) return;

    this.clearResultState();
    this.isMerging = true;
    const lang: 'pl' | 'en' = String(this.translate.currentLang || 'pl').toLowerCase().startsWith('en') ? 'en' : 'pl';

    try {
      const result = await mergeTicketsToPdf({
        tickets: selectedRows.map(r => r.attachment),
        rotations: selectedRows.map(r => r.rotation),
        requestId: this.requestId,
        displayId: this.displayId || this.requestId || 'request',
        lang,
        fileKind: this.fileKind,
        pageFormat: this.pageFormat,
        mediaService: this.mediaService,
        onProgress: progress => {
          this.progress = progress;
        }
      });

      if (result.failures.length > 0) {
        this.pendingPartialResult = result;
        return;
      }

      triggerBlobDownload(result.blob, result.filename);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('REQUESTS.MERGE_TICKETS_PDF.SUCCESS_TOAST', {
          filename: result.filename,
          pages: result.totalPages
        }),
        duration: 3000,
        color: 'success',
        position: 'bottom'
      });
      await toast.present();
      this.close();
    } catch (err: any) {
      if (err instanceof AllTicketsMergeFailedError) {
        this.fatalErrorFailures = err.failures;
      } else {
        this.fatalErrorFailures = [
          {
            fileName: this.displayId || 'PDF',
            reason: 'DOWNLOAD_FAILED',
            detail: err?.message || String(err || '')
          }
        ];
      }
    } finally {
      this.isMerging = false;
      this.progress = null;
    }
  }

  public async downloadPartial(): Promise<void> {
    if (!this.pendingPartialResult) return;
    const { blob, filename, totalPages } = this.pendingPartialResult;
    triggerBlobDownload(blob, filename);
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('REQUESTS.MERGE_TICKETS_PDF.SUCCESS_TOAST', {
        filename,
        pages: totalPages
      }),
      duration: 3000,
      color: 'success',
      position: 'bottom'
    });
    await toast.present();
    this.close();
  }

  public close(): void {
    if (this.isMerging) return;
    this.modalCtrl.dismiss();
  }
}
