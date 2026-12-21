import { Injectable, inject } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject } from 'rxjs';
import { DocumentRecord } from '@models/accounting-document.model';
import { DocumentInboxItem } from '@models/document-inbox.model';
import { normalizeTaxId } from '@models/nip.util';
import {
  DefaultDocumentEntityPolicy,
  extractDocumentDraftFromOcrTokens
} from '@models/ocr-field-parser.util';
import { AppService } from '../../../app.service';
import { MediaService } from '../../../common/media.service';
import { FinancesService } from '../../../services/finances.service';
import { InboxDuplicateMatch, findRegistryDuplicateMatch } from '../utils/document-duplicate-match.util';
import { extractDigitalPdfTokensFromFile } from '../utils/pdf-text-extract.util';

export type { InboxDuplicateMatch } from '../utils/document-duplicate-match.util';

export interface TransientInboxUpload {
  localId: string;
  fileName: string;
  phase: 'UPLOADING' | 'OCR' | 'ERROR';
  errorMessage?: string;
}

const SUPPORTED_EXT_RE = /\.(pdf|png|jpe?g|tiff?)$/i;
const SUPPORTED_MIME_SET = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/tiff'
]);
const MAX_CONCURRENT_UPLOADS = 10;
const MAX_CONCURRENT_OCR = 3;
const MIN_LOCAL_PDF_CHARS = 40;

@Injectable({ providedIn: 'root' })
export class DocumentInboxQueueService {
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  private app = inject(AppService);
  private translate = inject(TranslateService);

  public readonly items$ = new BehaviorSubject<DocumentInboxItem[]>([]);
  public readonly transientUploads$ = new BehaviorSubject<TransientInboxUpload[]>([]);
  public readonly loading$ = new BehaviorSubject<boolean>(false);
  public readonly duplicateCheckDocs$ = new BehaviorSubject<DocumentRecord[]>([]);
  public readonly ocrQueueVersion$ = new BehaviorSubject<number>(0);

  // Stage 1: high-concurrency S3 upload + immediate persistence queue
  private pendingUploadQueue: Array<{ file: File; fallbackYear: number; localId: string }> = [];
  private activeUploadWorkers = 0;

  // Stage 2: controlled FIFO background OCR queue
  private pendingOcrQueue: Array<{ item: DocumentInboxItem; fallbackYear: number; forceRefresh: boolean }> = [];
  private activeOcrWorkers = 0;
  private activeOcrItemIds = new Set<string>();
  private queuedOcrItemIds = new Set<string>();
  private cancelledItemIds = new Set<string>();

  private duplicatePoolById = new Map<string, DocumentRecord>();
  private duplicateLoadedYearsKey: string = '';
  private duplicateLoadedExpiresAt: number = 0;
  private duplicateLoadPromise: Promise<DocumentRecord[]> | null = null;

  public isActivelyProcessing(itemId: string | undefined): boolean {
    return Boolean(itemId && this.activeOcrItemIds.has(itemId));
  }

  public isQueuedForOcr(itemId: string | undefined): boolean {
    return Boolean(itemId && this.queuedOcrItemIds.has(itemId));
  }

  public isPendingInOcrPipeline(itemId: string | undefined): boolean {
    return this.isActivelyProcessing(itemId) || this.isQueuedForOcr(itemId);
  }

  private bumpOcrQueueVersion(): void {
    this.ocrQueueVersion$.next(this.ocrQueueVersion$.value + 1);
  }

  private isPdfFile(file: File): boolean {
    const mime = String(file?.type || '').toLowerCase();
    const name = String(file?.name || '').toLowerCase();
    return mime.includes('pdf') || name.endsWith('.pdf');
  }

  public isSupportedFile(file: File): boolean {
    if (!file) return false;
    const mime = String(file.type || '').toLowerCase();
    const name = String(file.name || '').toLowerCase();
    return SUPPORTED_MIME_SET.has(mime) || SUPPORTED_EXT_RE.test(name);
  }

  public getOwnNips(): string[] {
    const cfg = this.app.configurations?.financesConfig;
    const raw = [cfg?.ksefConfig?.esnPolandNip, cfg?.defaultDocumentEntityNip].filter(Boolean) as string[];
    return Array.from(new Set(raw.map((n) => normalizeTaxId(n)).filter((n) => n.length >= 6)));
  }

  public getDefaultEntityPolicy(): DefaultDocumentEntityPolicy {
    const cfg = this.app.configurations?.financesConfig;
    return {
      name: cfg?.defaultDocumentEntityName,
      nip: cfg?.defaultDocumentEntityNip,
      hideAndProtect: cfg?.hideAndProtectDefaultDocumentEntity !== false
    };
  }

  public async loadInbox(
    forceRefresh: boolean = false,
    options?: { resumePendingOcr?: boolean; fallbackYear?: number }
  ): Promise<DocumentInboxItem[]> {
    this.loading$.next(true);
    try {
      const items = await this.financesService.getDocumentInbox({ forceRefresh });
      this.items$.next(items);
      if (options?.resumePendingOcr) {
        const pendingToResume = items
          .filter(
            (it) =>
              it.status === 'OCR_PENDING' &&
              Boolean(it.id) &&
              Boolean(it.attachment?.s3Key) &&
              !this.isPendingInOcrPipeline(it.id) &&
              !this.cancelledItemIds.has(it.id)
          )
          .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));

        const defaultYr = options.fallbackYear || new Date().getFullYear();
        for (const pendingItem of pendingToResume) {
          this.enqueueOcrItem(pendingItem, pendingItem.draftFields?.year || defaultYr);
        }
      }
      return items;
    } finally {
      this.loading$.next(false);
    }
  }

  public enqueueFiles(
    rawFiles: File[],
    fallbackYear: number
  ): { acceptedCount: number; rejectedFileNames: string[] } {
    const accepted: File[] = [];
    const rejectedFileNames: string[] = [];

    for (const file of rawFiles || []) {
      if (this.isSupportedFile(file)) {
        accepted.push(file);
      } else if (file?.name) {
        rejectedFileNames.push(file.name);
      }
    }

    if (accepted.length > 0) {
      const currentTransients = [...this.transientUploads$.value];
      for (const file of accepted) {
        const localId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        currentTransients.unshift({
          localId,
          fileName: file.name,
          phase: 'UPLOADING'
        });
        this.pendingUploadQueue.push({ file, fallbackYear, localId });
      }
      this.transientUploads$.next(currentTransients);
      this.pumpUploadQueue();
    }

    return { acceptedCount: accepted.length, rejectedFileNames };
  }

  private pumpUploadQueue(): void {
    while (this.activeUploadWorkers < MAX_CONCURRENT_UPLOADS && this.pendingUploadQueue.length > 0) {
      const nextJob = this.pendingUploadQueue.shift()!;
      this.activeUploadWorkers++;
      void this.uploadSingleFile(nextJob).finally(() => {
        this.activeUploadWorkers--;
        this.pumpUploadQueue();
      });
    }
  }

  private enqueueOcrItem(
    item: DocumentInboxItem,
    fallbackYear: number,
    options?: { forceRefresh?: boolean; prioritize?: boolean }
  ): void {
    if (!item?.id || !item.attachment?.s3Key) return;
    if (this.cancelledItemIds.has(item.id) || this.activeOcrItemIds.has(item.id)) return;

    const existingIdx = this.pendingOcrQueue.findIndex((j) => j.item.id === item.id);
    if (existingIdx >= 0) {
      if (options?.prioritize && existingIdx > 0) {
        const [existing] = this.pendingOcrQueue.splice(existingIdx, 1);
        existing.forceRefresh = existing.forceRefresh || Boolean(options.forceRefresh);
        this.pendingOcrQueue.unshift(existing);
        this.bumpOcrQueueVersion();
      }
      return;
    }

    const job = {
      item,
      fallbackYear,
      forceRefresh: Boolean(options?.forceRefresh)
    };
    this.queuedOcrItemIds.add(item.id);
    if (options?.prioritize) {
      this.pendingOcrQueue.unshift(job);
    } else {
      this.pendingOcrQueue.push(job);
    }
    this.bumpOcrQueueVersion();
    this.pumpOcrQueue();
  }

  private pumpOcrQueue(): void {
    while (this.activeOcrWorkers < MAX_CONCURRENT_OCR && this.pendingOcrQueue.length > 0) {
      const nextJob = this.pendingOcrQueue.shift()!;
      const itemId = nextJob.item.id;
      if (itemId) {
        this.queuedOcrItemIds.delete(itemId);
      }
      if (!itemId || this.cancelledItemIds.has(itemId)) {
        this.bumpOcrQueueVersion();
        continue;
      }

      this.activeOcrWorkers++;
      this.activeOcrItemIds.add(itemId);
      this.bumpOcrQueueVersion();

      void this.runOcrAndParseItem(nextJob.item, nextJob.fallbackYear, nextJob.forceRefresh).finally(() => {
        this.activeOcrWorkers--;
        this.activeOcrItemIds.delete(itemId);
        this.bumpOcrQueueVersion();
        this.pumpOcrQueue();
      });
    }
  }

  private updateTransient(localId: string, patch: Partial<TransientInboxUpload>): void {
    const next = this.transientUploads$.value.map((t) => (t.localId === localId ? { ...t, ...patch } : t));
    this.transientUploads$.next(next);
  }

  private removeTransient(localId: string): void {
    this.transientUploads$.next(this.transientUploads$.value.filter((t) => t.localId !== localId));
  }

  private hasMissingCoreWarnings(warnings: string[]): boolean {
    return (
      warnings.includes('MISSING_INVOICE_NUMBER') ||
      warnings.includes('MISSING_ISSUED_ON') ||
      warnings.includes('MISSING_GROSS_AMOUNT') ||
      warnings.includes('NO_OCR_TEXT')
    );
  }

  private async tryFastLocalPdfParse(
    file: File,
    fallbackYear: number
  ): Promise<{
    pageCount: number;
    extracted: ReturnType<typeof extractDocumentDraftFromOcrTokens>;
  } | null> {
    if (!this.isPdfFile(file)) return null;
    const localPdf = await extractDigitalPdfTokensFromFile(file);
    if (!localPdf || localPdf.totalDigitalChars < MIN_LOCAL_PDF_CHARS || localPdf.tokens.length === 0) {
      return null;
    }
    const extracted = extractDocumentDraftFromOcrTokens(localPdf.tokens, {
      ownNips: this.getOwnNips(),
      fallbackYear,
      defaultEntity: this.getDefaultEntityPolicy()
    });
    if (this.hasMissingCoreWarnings(extracted.warnings)) {
      return null;
    }
    return {
      pageCount: localPdf.pageCount || 1,
      extracted
    };
  }

  private async uploadSingleFile(job: { file: File; fallbackYear: number; localId: string }): Promise<void> {
    const { file, fallbackYear, localId } = job;

    try {
      // Upload to S3 while simultaneously checking for a clean embedded digital PDF text layer
      const [uploadRes, fastPdfResult] = await Promise.all([
        this.mediaService.uploadDocument(file),
        this.tryFastLocalPdfParse(file, fallbackYear).catch(() => null)
      ]);

      const attachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || (this.isPdfFile(file) ? 'application/pdf' : 'image/jpeg'),
        url: uploadRes.url,
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      };

      if (fastPdfResult) {
        const readyRecord = new DocumentInboxItem({
          status: 'READY',
          attachment,
          draftFields: {
            ...fastPdfResult.extracted.draftFields,
            notes: fastPdfResult.extracted.draftFields.notes || ''
          },
          fieldConfidence: fastPdfResult.extracted.fieldConfidence,
          ocrSummary: {
            pageCount: fastPdfResult.pageCount,
            processedAt: new Date().toISOString(),
            warnings: fastPdfResult.extracted.warnings
          }
        });
        await this.financesService.saveDocumentInboxItem(readyRecord);
        this.removeTransient(localId);
        await this.syncFromServiceCache();
        return;
      }

      const pendingRecord = new DocumentInboxItem({
        status: 'OCR_PENDING',
        attachment,
        draftFields: { year: fallbackYear, documentType: 'COST', currency: 'PLN' }
      });

      const createdItem = await this.financesService.saveDocumentInboxItem(pendingRecord);
      this.removeTransient(localId);
      await this.syncFromServiceCache();

      // Hand off to Stage 2 background OCR queue without blocking remaining uploads
      this.enqueueOcrItem(createdItem, fallbackYear);
    } catch (err: any) {
      this.updateTransient(localId, {
        phase: 'ERROR',
        errorMessage: err?.message || this.translate.instant('FINANCES.INBOX.UPLOAD_ERROR')
      });
    }
  }

  public async retryOcr(item: DocumentInboxItem, fallbackYear: number): Promise<DocumentInboxItem> {
    if (item.id) {
      this.cancelledItemIds.delete(item.id);
    }
    item.status = 'OCR_PENDING';
    const pending = await this.financesService.saveDocumentInboxItem(item);
    await this.syncFromServiceCache();
    this.enqueueOcrItem(pending, fallbackYear, { forceRefresh: true, prioritize: true });
    return pending;
  }

  private async runOcrAndParseItem(
    item: DocumentInboxItem,
    fallbackYear: number,
    forceRefresh: boolean = false
  ): Promise<DocumentInboxItem> {
    try {
      const ocrRes = await this.financesService.runAttachmentOcr({
        inboxId: item.id,
        s3Key: item.attachment.s3Key!,
        fileId: item.attachment.fileId,
        fileName: item.attachment.fileName || item.attachment.name,
        contentType: item.attachment.contentType,
        forceRefresh
      });

      if (item.id && this.cancelledItemIds.has(item.id)) {
        return item;
      }

      if (ocrRes.inProgress) {
        throw new Error(this.translate.instant('FINANCES.INBOX.OCR_IN_PROGRESS_ERR'));
      }

      const extracted = extractDocumentDraftFromOcrTokens(ocrRes.tokens || [], {
        ownNips: this.getOwnNips(),
        fallbackYear: item.draftFields?.year || fallbackYear,
        defaultEntity: this.getDefaultEntityPolicy()
      });

      const hasMissingCore = this.hasMissingCoreWarnings(extracted.warnings);

      item.attachment.ocrS3Key = ocrRes.ocrS3Key;
      item.draftFields = {
        ...extracted.draftFields,
        notes: item.draftFields?.notes || extracted.draftFields.notes || ''
      };
      item.fieldConfidence = extracted.fieldConfidence;
      item.status = hasMissingCore ? 'NEEDS_REVIEW' : 'READY';
      item.ocrSummary = {
        pageCount: ocrRes.pageCount || 1,
        processedAt: new Date().toISOString(),
        warnings: extracted.warnings
      };

      if (item.id && this.cancelledItemIds.has(item.id)) {
        return item;
      }

      const saved = await this.financesService.saveDocumentInboxItem(item);
      await this.syncFromServiceCache();
      return saved;
    } catch (err: any) {
      if (item.id && this.cancelledItemIds.has(item.id)) {
        return item;
      }
      item.status = 'ERROR';
      item.ocrSummary = {
        pageCount: item.ocrSummary?.pageCount || 1,
        errorMessage: err?.message || this.translate.instant('FINANCES.INBOX.STATUS_ERROR')
      };
      const saved = await this.financesService.saveDocumentInboxItem(item);
      await this.syncFromServiceCache();
      return saved;
    }
  }

  public async saveItemDraft(item: DocumentInboxItem): Promise<DocumentInboxItem> {
    const saved = await this.financesService.saveDocumentInboxItem(item);
    await this.syncFromServiceCache();
    return saved;
  }

  public async removeItem(id: string, options?: { deleteAttachment?: boolean }): Promise<void> {
    if (id) {
      this.cancelledItemIds.add(id);
      this.pendingOcrQueue = this.pendingOcrQueue.filter((j) => j.item.id !== id);
      this.queuedOcrItemIds.delete(id);
      this.bumpOcrQueueVersion();
    }
    await this.financesService.deleteDocumentInboxItem(id, options);
    await this.syncFromServiceCache();
  }

  public dismissTransientError(localId: string): void {
    this.removeTransient(localId);
  }

  private async syncFromServiceCache(): Promise<void> {
    const list = this.financesService.documentInboxUpdated$.value;
    if (list) {
      this.items$.next(list);
    }
  }

  public mergeKnownDuplicateCheckDocs(docs: DocumentRecord[] | undefined): DocumentRecord[] {
    if (!Array.isArray(docs) || docs.length === 0) {
      return this.duplicateCheckDocs$.value;
    }
    let changed = false;
    for (const d of docs) {
      if (!d?.id) continue;
      this.duplicatePoolById.set(d.id, d);
      changed = true;
    }
    if (changed) {
      const merged = Array.from(this.duplicatePoolById.values());
      this.duplicateCheckDocs$.next(merged);
      return merged;
    }
    return this.duplicateCheckDocs$.value;
  }

  public getDuplicatePoolWithSeed(seedDocs?: DocumentRecord[]): DocumentRecord[] {
    const base = this.duplicateCheckDocs$.value;
    if (!Array.isArray(seedDocs) || seedDocs.length === 0) return base;
    if (base.length === 0) return seedDocs;
    const extras: DocumentRecord[] = [];
    for (const d of seedDocs) {
      if (d?.id && !this.duplicatePoolById.has(d.id)) {
        extras.push(d);
      }
    }
    return extras.length > 0 ? [...base, ...extras] : base;
  }

  public async ensureDuplicateCheckDocs(
    activeYear: number,
    options?: { forceRefresh?: boolean; seedDocs?: DocumentRecord[] }
  ): Promise<DocumentRecord[]> {
    if (options?.seedDocs?.length) {
      this.mergeKnownDuplicateCheckDocs(options.seedDocs);
    }

    const currentYr = new Date().getFullYear();
    const years = Array.from(new Set([activeYear, currentYr, currentYr - 1].filter((y) => y > 1990))).sort(
      (a, b) => a - b
    );
    const yearsKey = years.join(',');
    const isFresh =
      !options?.forceRefresh &&
      this.duplicateLoadedYearsKey === yearsKey &&
      this.duplicateLoadedExpiresAt > Date.now() &&
      this.duplicateCheckDocs$.value.length > 0;

    if (isFresh) {
      return this.duplicateCheckDocs$.value;
    }
    if (!options?.forceRefresh && this.duplicateLoadPromise && this.duplicateLoadedYearsKey === yearsKey) {
      return this.duplicateLoadPromise;
    }

    this.duplicateLoadedYearsKey = yearsKey;
    const req = Promise.all(
      years.map((yr) =>
        this.financesService.getDocuments(yr, { skipSign: true, forceRefresh: Boolean(options?.forceRefresh) }).catch(() => [])
      )
    )
      .then((lists) => {
        if (options?.forceRefresh) {
          this.duplicatePoolById.clear();
          if (options?.seedDocs?.length) {
            for (const d of options.seedDocs) {
              if (d?.id) this.duplicatePoolById.set(d.id, d);
            }
          }
        }
        for (const list of lists) {
          for (const d of list || []) {
            if (d?.id) this.duplicatePoolById.set(d.id, d);
          }
        }
        const merged = Array.from(this.duplicatePoolById.values());
        this.duplicateLoadedExpiresAt = Date.now() + 60_000;
        this.duplicateCheckDocs$.next(merged);
        return merged;
      })
      .finally(() => {
        if (this.duplicateLoadPromise === req) {
          this.duplicateLoadPromise = null;
        }
      });

    this.duplicateLoadPromise = req;
    return req;
  }

  /**
   * Matches an inbox item against already-loaded registry documents by KSeF number,
   * invoice number + counterparty/name + amount, or counterparty + issue date + amount.
   */
  public findDuplicateMatch(
    item: DocumentInboxItem,
    docs?: DocumentRecord[]
  ): InboxDuplicateMatch | null {
    const pool = this.getDuplicatePoolWithSeed(docs);
    const draft = item?.draftFields;
    if (!draft || pool.length === 0) return null;
    return findRegistryDuplicateMatch(draft, pool);
  }
}
