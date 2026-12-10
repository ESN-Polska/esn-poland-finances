import { Component, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { DocumentRecord } from '@models/accounting-document.model';
import { DocumentInboxItem } from '@models/document-inbox.model';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';
import { openDocumentScannerModal } from '../document-scanner-modal/document-scanner.helper';
import {
  DocumentInboxQueueService,
  InboxDuplicateMatch,
  TransientInboxUpload
} from '../../services/document-inbox-queue.service';

@Component({
  selector: 'app-documents-inbox-modal',
  templateUrl: './documents-inbox-modal.component.html',
  styleUrls: ['./documents-inbox-modal.component.scss']
})
export class DocumentsInboxModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private modalCtrl = inject(ModalController);
  private alertCtrl = inject(AlertController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  public queueService = inject(DocumentInboxQueueService);

  @Input() embeddedMode: boolean = false;
  @Input() activeYear: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() knownDocuments: DocumentRecord[] = [];

  @Output() reviewRequested = new EventEmitter<DocumentInboxItem>();
  @Output() closedPanel = new EventEmitter<void>();

  public items: DocumentInboxItem[] = [];
  public transientUploads: TransientInboxUpload[] = [];
  public loading: boolean = false;
  public isDragOver: boolean = false;
  public duplicateMap = new Map<string, InboxDuplicateMatch>();

  private allKnownDocs: DocumentRecord[] = [];
  private subs: Subscription[] = [];

  async ngOnInit(): Promise<void> {
    this.subs.push(
      this.queueService.items$.subscribe((list) => {
        this.items = list || [];
        this.recomputeDuplicates();
      }),
      this.queueService.transientUploads$.subscribe((uploads) => {
        this.transientUploads = uploads || [];
      }),
      this.queueService.loading$.subscribe((busy) => {
        this.loading = busy;
      }),
      this.queueService.duplicateCheckDocs$.subscribe((docs) => {
        this.mergeKnownDocuments(docs || []);
        this.recomputeDuplicates();
      }),
      this.queueService.ocrQueueVersion$.subscribe(() => {
        // Trigger view check when items transition between queued and actively scanning
      })
    );

    this.queueService.mergeKnownDuplicateCheckDocs(this.knownDocuments || []);
    await Promise.all([
      this.queueService.loadInbox(this.queueService.items$.value.length === 0, {
        resumePendingOcr: this.canEdit,
        fallbackYear: this.activeYear
      }),
      this.loadDocsForDuplicateChecks()
    ]);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['knownDocuments'] && !changes['knownDocuments'].firstChange) {
      this.mergeKnownDocuments(this.knownDocuments || []);
      this.recomputeDuplicates();
    }
    if (changes['activeYear'] && !changes['activeYear'].firstChange) {
      void this.loadDocsForDuplicateChecks();
    }
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
  }

  hasUnsavedChanges(): boolean {
    return false;
  }

  saveAndReturn(): Promise<boolean> {
    return Promise.resolve(true);
  }

  private mergeKnownDocuments(incoming: DocumentRecord[]): void {
    const map = new Map<string, DocumentRecord>();
    for (const d of this.allKnownDocs) {
      if (d?.id) map.set(d.id, d);
    }
    for (const d of incoming) {
      if (d?.id) map.set(d.id, d);
    }
    this.allKnownDocs = Array.from(map.values());
  }

  private async loadDocsForDuplicateChecks(forceRefresh: boolean = false): Promise<void> {
    const merged = await this.queueService.ensureDuplicateCheckDocs(this.activeYear, {
      forceRefresh,
      seedDocs: this.knownDocuments
    });
    this.mergeKnownDocuments(merged || []);
    this.recomputeDuplicates();
  }

  private recomputeDuplicates(): void {
    const nextMap = new Map<string, InboxDuplicateMatch>();
    for (const item of this.items) {
      const hit = this.queueService.findDuplicateMatch(item, this.allKnownDocs);
      if (hit) {
        nextMap.set(item.id, hit);
      }
    }
    this.duplicateMap = nextMap;
  }

  public get reviewableItems(): DocumentInboxItem[] {
    return this.items.filter((i) => this.isItemReviewable(i));
  }

  public isItemActivelyScanning(item: DocumentInboxItem): boolean {
    return item.status === 'OCR_PENDING' && this.queueService.isActivelyProcessing(item.id);
  }

  public isItemQueuedForOcr(item: DocumentInboxItem): boolean {
    return item.status === 'OCR_PENDING' && this.queueService.isQueuedForOcr(item.id);
  }

  public isItemWaitingOcr(item: DocumentInboxItem): boolean {
    return item.status === 'OCR_PENDING' && this.queueService.isPendingInOcrPipeline(item.id);
  }

  public isItemReviewable(item: DocumentInboxItem): boolean {
    return !this.isItemWaitingOcr(item);
  }

  public get pendingCount(): number {
    return this.items.length + this.transientUploads.filter((u) => u.phase !== 'ERROR').length;
  }

  public onFileInputChange(event: any): void {
    const fileList: FileList | undefined = event?.target?.files;
    if (fileList && fileList.length > 0) {
      void this.handleFilesAdded(Array.from(fileList));
    }
    if (event?.target) {
      event.target.value = '';
    }
  }

  public async scanToPdf(): Promise<void> {
    if (!this.canEdit) return;
    const today = new Date().toISOString().substring(0, 10);
    const file = await openDocumentScannerModal(this.modalCtrl, `skan_dokument_${today}.pdf`);
    if (file) {
      await this.handleFilesAdded([file]);
    }
  }

  public onDragOver(event: DragEvent): void {
    if (!this.canEdit) return;
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver = true;
  }

  public onDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver = false;
  }

  public onDrop(event: DragEvent): void {
    if (!this.canEdit) return;
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver = false;
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (files.length > 0) {
      void this.handleFilesAdded(files);
    }
  }

  private async handleFilesAdded(files: File[]): Promise<void> {
    if (!this.canEdit || !files.length) return;
    const { acceptedCount, rejectedFileNames } = this.queueService.enqueueFiles(files, this.activeYear);

    if (rejectedFileNames.length > 0) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.INBOX.UNSUPPORTED_FILES_MSG', {
          files: rejectedFileNames.slice(0, 3).join(', ')
        }),
        duration: 4500,
        color: 'warning'
      });
      await toast.present();
    } else if (acceptedCount > 0) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.INBOX.ENQUEUED_COUNT_MSG', { count: acceptedCount }),
        duration: 2200,
        color: 'primary'
      });
      await toast.present();
    }
  }

  public async refreshInbox(): Promise<void> {
    await this.queueService.loadInbox(true, {
      resumePendingOcr: this.canEdit,
      fallbackYear: this.activeYear
    });
    await this.loadDocsForDuplicateChecks(true);
  }

  public async retryItemOcr(item: DocumentInboxItem, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit) return;
    await this.queueService.retryOcr(item, this.activeYear);
  }

  public async deleteInboxItem(item: DocumentInboxItem, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || !item?.id) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.INBOX.REMOVE_BTN'),
      message: this.translate.instant('FINANCES.INBOX.DELETE_CONFIRM', {
        name: item.attachment?.fileName || item.draftFields?.invoiceNumber || ''
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            await this.queueService.removeItem(item.id, { deleteAttachment: true });
          }
        }
      ]
    });
    await alert.present();
  }

  public reviewItem(item: DocumentInboxItem): void {
    if (!item || this.isItemWaitingOcr(item)) return;
    if (this.embeddedMode) {
      this.reviewRequested.emit(item);
      return;
    }
    this.modalCtrl.dismiss({ action: 'REVIEW', item });
  }

  public startReviewAll(): void {
    const nextItem =
      this.reviewableItems.find((i) => i.status === 'READY' || i.status === 'NEEDS_REVIEW') ||
      this.reviewableItems[0];
    if (nextItem) {
      this.reviewItem(nextItem);
    }
  }

  public getFormatLabel(item: DocumentInboxItem): string {
    const ct = String(item.attachment?.contentType || '').toLowerCase();
    const name = String(item.attachment?.fileName || '').toLowerCase();
    return ct.includes('pdf') || name.endsWith('.pdf') ? 'PDF' : 'IMG';
  }

  public getCounterpartyPreview(item: DocumentInboxItem): string {
    const d = item.draftFields || {};
    const party = d.documentType === 'REVENUE' ? (d.issuedTo || d.issuedBy) : (d.issuedBy || d.issuedTo);
    const nip = d.documentType === 'REVENUE' ? d.issuedToTaxId : d.issuedByTaxId;
    return [party, nip ? `NIP: ${nip}` : ''].filter(Boolean).join(' • ');
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit();
      return;
    }
    this.modalCtrl.dismiss(null, 'cancel');
  }
}
