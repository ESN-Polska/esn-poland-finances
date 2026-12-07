import { Injectable, inject } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { DocumentRecord } from '@models/accounting-document.model';
import { DocumentInboxItem } from '@models/document-inbox.model';
import { normalizeTaxId } from '@models/nip.util';
import { extractDocumentDraftFromOcrTokens } from '@models/ocr-field-parser.util';
import { AppService } from '../../../app.service';
import { MediaService } from '../../../common/media.service';
import { FinancesService } from '../../../services/finances.service';

export interface TransientInboxUpload {
  localId: string;
  fileName: string;
  phase: 'UPLOADING' | 'OCR' | 'ERROR';
  errorMessage?: string;
}

export interface InboxDuplicateMatch {
  docId: string;
  year: number;
  invoiceNumber: string;
  matchReason: 'KSEF' | 'INVOICE_NIP_AMOUNT';
  issuedOn?: string;
  grossAmount?: number;
  currency?: string;
  counterparty?: string;
}

const SUPPORTED_EXT_RE = /\.(pdf|png|jpe?g|tiff?)$/i;
const SUPPORTED_MIME_SET = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/tiff'
]);
const MAX_CONCURRENT_JOBS = 2;

@Injectable({ providedIn: 'root' })
export class DocumentInboxQueueService {
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  private app = inject(AppService);

  public readonly items$ = new BehaviorSubject<DocumentInboxItem[]>([]);
  public readonly transientUploads$ = new BehaviorSubject<TransientInboxUpload[]>([]);
  public readonly loading$ = new BehaviorSubject<boolean>(false);

  private pendingFilesQueue: Array<{ file: File; fallbackYear: number; localId: string }> = [];
  private activeWorkers = 0;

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

  public async loadInbox(forceRefresh: boolean = false): Promise<DocumentInboxItem[]> {
    this.loading$.next(true);
    try {
      const items = await this.financesService.getDocumentInbox({ forceRefresh });
      this.items$.next(items);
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
        this.pendingFilesQueue.push({ file, fallbackYear, localId });
      }
      this.transientUploads$.next(currentTransients);
      this.pumpQueue();
    }

    return { acceptedCount: accepted.length, rejectedFileNames };
  }

  private pumpQueue(): void {
    while (this.activeWorkers < MAX_CONCURRENT_JOBS && this.pendingFilesQueue.length > 0) {
      const nextJob = this.pendingFilesQueue.shift()!;
      this.activeWorkers++;
      void this.processSingleFile(nextJob).finally(() => {
        this.activeWorkers--;
        this.pumpQueue();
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

  private async processSingleFile(job: { file: File; fallbackYear: number; localId: string }): Promise<void> {
    const { file, fallbackYear, localId } = job;
    let createdItem: DocumentInboxItem | null = null;

    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.updateTransient(localId, { phase: 'OCR' });

      const pendingRecord = new DocumentInboxItem({
        status: 'OCR_PENDING',
        attachment: {
          fileId: uploadRes.id,
          fileName: file.name,
          name: file.name,
          fileSize: file.size,
          contentType: file.type || (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg'),
          url: uploadRes.url,
          s3Key: uploadRes.s3Key,
          uploadedAt: new Date().toISOString()
        },
        draftFields: { year: fallbackYear, documentType: 'COST', currency: 'PLN' }
      });

      createdItem = await this.financesService.saveDocumentInboxItem(pendingRecord);
      this.removeTransient(localId);
      await this.syncFromServiceCache();

      await this.runOcrAndParseItem(createdItem, fallbackYear);
    } catch (err: any) {
      if (createdItem) {
        createdItem.status = 'ERROR';
        createdItem.ocrSummary = {
          pageCount: 1,
          errorMessage: err?.message || 'OCR error'
        };
        await this.financesService.saveDocumentInboxItem(createdItem).catch(() => null);
        await this.syncFromServiceCache();
      } else {
        this.updateTransient(localId, {
          phase: 'ERROR',
          errorMessage: err?.message || 'Upload error'
        });
      }
    }
  }

  public async retryOcr(item: DocumentInboxItem, fallbackYear: number): Promise<DocumentInboxItem> {
    item.status = 'OCR_PENDING';
    const pending = await this.financesService.saveDocumentInboxItem(item);
    await this.syncFromServiceCache();
    return this.runOcrAndParseItem(pending, fallbackYear, true);
  }

  private async runOcrAndParseItem(
    item: DocumentInboxItem,
    fallbackYear: number,
    forceRefresh: boolean = false
  ): Promise<DocumentInboxItem> {
    try {
      const ocrRes = await this.financesService.runAttachmentOcr({
        s3Key: item.attachment.s3Key!,
        fileId: item.attachment.fileId,
        fileName: item.attachment.fileName || item.attachment.name,
        contentType: item.attachment.contentType,
        forceRefresh
      });

      const extracted = extractDocumentDraftFromOcrTokens(ocrRes.tokens || [], {
        ownNips: this.getOwnNips(),
        fallbackYear: item.draftFields?.year || fallbackYear
      });

      const hasMissingCore =
        extracted.warnings.includes('MISSING_INVOICE_NUMBER') ||
        extracted.warnings.includes('MISSING_ISSUED_ON') ||
        extracted.warnings.includes('MISSING_GROSS_AMOUNT') ||
        extracted.warnings.includes('NO_OCR_TEXT');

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

      const saved = await this.financesService.saveDocumentInboxItem(item);
      await this.syncFromServiceCache();
      return saved;
    } catch (err: any) {
      item.status = 'ERROR';
      item.ocrSummary = {
        pageCount: item.ocrSummary?.pageCount || 1,
        errorMessage: err?.message || 'OCR error'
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

  /**
   * Matches an inbox item against already-loaded registry documents by KSeF number or
   * (invoiceNumber + issuer tax ID + gross amount) to warn users of possible duplicates.
   */
  public findDuplicateMatch(
    item: DocumentInboxItem,
    docs: DocumentRecord[]
  ): InboxDuplicateMatch | null {
    const draft = item?.draftFields;
    if (!draft || !Array.isArray(docs) || docs.length === 0) return null;

    const cleanKsef = String(draft.ksefNumber || '').trim().toUpperCase();
    if (cleanKsef) {
      const ksefHit = docs.find(
        (d) => d.status !== 'CANCELLED' && String(d.ksefNumber || '').trim().toUpperCase() === cleanKsef
      );
      if (ksefHit) {
        return {
          docId: ksefHit.id,
          year: ksefHit.year,
          invoiceNumber: ksefHit.invoiceNumber || ksefHit.ksefNumber || ksefHit.id,
          matchReason: 'KSEF',
          issuedOn: ksefHit.issuedOn,
          grossAmount: ksefHit.grossAmount,
          currency: ksefHit.currency || 'PLN',
          counterparty: ksefHit.documentType === 'REVENUE'
            ? (ksefHit.issuedTo || ksefHit.issuedBy || undefined)
            : (ksefHit.issuedBy || undefined)
        };
      }
    }

    const normInv = String(draft.invoiceNumber || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const issuerNip = normalizeTaxId(draft.issuedByTaxId || '');
    const draftGross = Number(draft.grossAmount);
    if (!normInv || normInv.length < 3 || !Number.isFinite(draftGross) || draftGross <= 0) {
      return null;
    }

    const hit = docs.find((d) => {
      if (d.status === 'CANCELLED') return false;
      const docInv = String(d.invoiceNumber || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
      if (!docInv || docInv !== normInv) return false;
      const amtMatch = Math.abs((Number(d.grossAmount) || 0) - draftGross) <= 0.05 ||
        Math.abs((Number(d.originalGrossAmount) || 0) - draftGross) <= 0.05;
      if (!amtMatch) return false;
      if (issuerNip) {
        const docNip = normalizeTaxId(d.issuedByTaxId || d.issuedToTaxId || '');
        if (docNip && docNip !== issuerNip) return false;
      }
      return true;
    });

    if (!hit) return null;
    return {
      docId: hit.id,
      year: hit.year,
      invoiceNumber: hit.invoiceNumber || hit.ksefNumber || hit.id,
      matchReason: 'INVOICE_NIP_AMOUNT',
      issuedOn: hit.issuedOn,
      grossAmount: hit.grossAmount,
      currency: hit.currency || 'PLN',
      counterparty: hit.documentType === 'REVENUE'
        ? (hit.issuedTo || hit.issuedBy || undefined)
        : (hit.issuedBy || undefined)
    };
  }
}
