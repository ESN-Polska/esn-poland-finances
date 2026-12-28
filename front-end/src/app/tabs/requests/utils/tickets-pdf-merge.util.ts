import { AttachmentFile } from '@models/financial-request.model';
import { computePdfPageLayout, ScanPdfPageFormat } from '../../finances/utils/document-scan-pdf.util';
import { retryAsync, runWithConcurrencyLimit } from '../../finances/utils/async-queue.util';
import { MediaService } from '../../../common/media.service';

export type TicketAttachmentKind = 'PDF' | 'JPEG' | 'PNG' | 'OTHER_IMAGE' | 'UNKNOWN';

export type ImageRotation = 0 | 90 | 180 | 270;

export type MergeFileKind = 'tickets' | 'documents';

export function normalizeImageRotation(deg?: number): ImageRotation {
  const normalized = ((Math.round(Number(deg) || 0) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  return 0;
}

export function getRotatedDimensions(
  width: number,
  height: number,
  rotation: ImageRotation
): { width: number; height: number } {
  return rotation === 90 || rotation === 270 ? { width: height, height: width } : { width, height };
}

export type TicketMergeErrorReason =
  | 'MISSING_URL'
  | 'DOWNLOAD_FAILED'
  | 'ENCRYPTED_PDF'
  | 'INVALID_PDF'
  | 'UNSUPPORTED_FORMAT'
  | 'IMAGE_DECODE_FAILED';

export interface TicketMergeFailure {
  fileName: string;
  reason: TicketMergeErrorReason;
  detail?: string;
}

export interface TicketMergeProgress {
  phase: 'DOWNLOADING' | 'MERGING' | 'SAVING';
  current: number;
  total: number;
  currentFileName?: string;
}

export interface TicketMergeResult {
  blob: Blob;
  filename: string;
  mergedCount: number;
  totalPages: number;
  failures: TicketMergeFailure[];
}

export class AllTicketsMergeFailedError extends Error {
  public readonly failures: TicketMergeFailure[];

  constructor(failures: TicketMergeFailure[]) {
    super('Failed to merge all selected ticket attachments');
    this.name = 'AllTicketsMergeFailedError';
    this.failures = failures;
  }
}

export function buildMergedTicketsFilename(
  displayId: string,
  lang: 'pl' | 'en' = 'pl',
  fileKind: MergeFileKind = 'tickets'
): string {
  const safeId =
    String(displayId || 'request')
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'request';
  if (fileKind === 'documents') {
    return lang === 'en' ? `request_${safeId}_documents.pdf` : `wniosek_${safeId}_dokumenty.pdf`;
  }
  return lang === 'en' ? `request_${safeId}_tickets.pdf` : `wniosek_${safeId}_bilety.pdf`;
}

export function detectAttachmentKind(
  attachment: Partial<Pick<AttachmentFile, 'fileName' | 'contentType'>>,
  contentType?: string,
  bytes?: Uint8Array
): TicketAttachmentKind {
  // 1. Magic bytes (most reliable)
  if (bytes && bytes.length >= 4) {
    // PDF: %PDF-
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
      return 'PDF';
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'JPEG';
    }
    // PNG: 89 50 4E 47
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return 'PNG';
    }
    // WebP: RIFF....WEBP
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'OTHER_IMAGE';
    }
  }

  // 2. Content-Type / mimeType
  const mime = String(contentType || attachment?.contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mime === 'application/pdf') return 'PDF';
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'JPEG';
  if (mime === 'image/png') return 'PNG';
  if (mime.startsWith('image/')) return 'OTHER_IMAGE';

  // 3. Filename extension fallback
  const name = String(attachment?.fileName || '').trim().toLowerCase();
  if (name.endsWith('.pdf')) return 'PDF';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'JPEG';
  if (name.endsWith('.png')) return 'PNG';
  if (name.endsWith('.webp') || name.endsWith('.gif') || name.endsWith('.bmp')) {
    return 'OTHER_IMAGE';
  }

  return 'UNKNOWN';
}

export function isPdfAttachment(attachment: Partial<Pick<AttachmentFile, 'fileName' | 'contentType'>>): boolean {
  return detectAttachmentKind(attachment) === 'PDF';
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function convertImageBytesToJpeg(
  bytes: Uint8Array,
  mimeType: string,
  rotation: ImageRotation = 0
): Promise<{ jpegBytes: Uint8Array; width: number; height: number }> {
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: mimeType || 'image/webp'
  });

  if (typeof createImageBitmap === 'function' && typeof document !== 'undefined') {
    const bitmap = await createImageBitmap(blob);
    try {
      const target = getRotatedDimensions(bitmap.width, bitmap.height, rotation);
      const canvas = document.createElement('canvas');
      canvas.width = target.width;
      canvas.height = target.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (rotation !== 0) {
        ctx.save();
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate((rotation * Math.PI) / 180);
        ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
        ctx.restore();
      } else {
        ctx.drawImage(bitmap, 0, 0);
      }
      const jpegBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          b => (b ? resolve(b) : reject(new Error('Canvas JPEG export failed'))),
          'image/jpeg',
          0.92
        );
      });
      return {
        jpegBytes: new Uint8Array(await jpegBlob.arrayBuffer()),
        width: target.width,
        height: target.height
      };
    } finally {
      bitmap.close();
    }
  }

  throw new Error('IMAGE_DECODE_UNAVAILABLE');
}

function classifyPdfLoadError(err: any): TicketMergeErrorReason {
  const msg = String(err?.message || err || '').toLowerCase();
  if (msg.includes('encrypt') || msg.includes('password')) {
    return 'ENCRYPTED_PDF';
  }
  return 'INVALID_PDF';
}

export async function mergeTicketBuffersToPdf(params: {
  items: Array<{
    attachment: Partial<Pick<AttachmentFile, 'fileName' | 'contentType'>>;
    bytes: Uint8Array;
    contentType?: string;
    rotation?: ImageRotation;
    downloadError?: TicketMergeErrorReason;
    downloadErrorDetail?: string;
  }>;
  displayId: string;
  lang?: 'pl' | 'en';
  fileKind?: MergeFileKind;
  pageFormat?: ScanPdfPageFormat;
  onProgress?: (progress: TicketMergeProgress) => void;
}): Promise<TicketMergeResult> {
  const { items, displayId, lang = 'pl', fileKind = 'tickets', pageFormat = 'AUTO', onProgress } = params;
  const { PDFDocument } = await import('pdf-lib');
  const mergedPdf = await PDFDocument.create();

  const failures: TicketMergeFailure[] = [];
  let mergedCount = 0;
  let totalPages = 0;
  const total = items.length;

  for (let i = 0; i < total; i++) {
    const item = items[i];
    const fileName = item.attachment?.fileName || `ticket_${i + 1}`;
    onProgress?.({
      phase: 'MERGING',
      current: i + 1,
      total,
      currentFileName: fileName
    });

    if (item.downloadError) {
      failures.push({ fileName, reason: item.downloadError, detail: item.downloadErrorDetail });
      continue;
    }

    const kind = detectAttachmentKind(item.attachment, item.contentType, item.bytes);
    if (kind === 'UNKNOWN') {
      failures.push({ fileName, reason: 'UNSUPPORTED_FORMAT' });
      continue;
    }

    try {
      if (kind === 'PDF') {
        const srcDoc = await PDFDocument.load(item.bytes, { ignoreEncryption: false });
        const pageIndices = srcDoc.getPageIndices();
        if (pageIndices.length === 0) {
          failures.push({ fileName, reason: 'INVALID_PDF', detail: 'PDF contains no pages' });
          continue;
        }
        const copiedPages = await mergedPdf.copyPages(srcDoc, pageIndices);
        for (const p of copiedPages) {
          mergedPdf.addPage(p);
        }
        mergedCount++;
        totalPages += copiedPages.length;
      } else if (kind === 'JPEG' || kind === 'PNG') {
        const rotation = normalizeImageRotation(item.rotation);
        let embedded;
        // Always route JPEGs through convertImageBytesToJpeg so EXIF orientation is applied consistently
        // at 0° as well as 90°/180°/270° (preventing sudden orientation jumps on first rotation).
        if (kind === 'JPEG' || rotation !== 0) {
          const fallbackMime = kind === 'JPEG' ? 'image/jpeg' : 'image/png';
          const converted = await convertImageBytesToJpeg(
            item.bytes,
            item.contentType || item.attachment?.contentType || fallbackMime,
            rotation
          );
          embedded = await mergedPdf.embedJpg(converted.jpegBytes);
        } else {
          embedded = await mergedPdf.embedPng(item.bytes);
        }
        const dims = computePdfPageLayout(embedded.width, embedded.height, pageFormat);
        const page = mergedPdf.addPage([dims.pageWidth, dims.pageHeight]);
        page.drawImage(embedded, {
          x: dims.drawX,
          y: dims.drawY,
          width: dims.drawW,
          height: dims.drawH
        });
        mergedCount++;
        totalPages++;
      } else if (kind === 'OTHER_IMAGE') {
        const rotation = normalizeImageRotation(item.rotation);
        const converted = await convertImageBytesToJpeg(
          item.bytes,
          item.contentType || item.attachment?.contentType || 'image/webp',
          rotation
        );
        const embedded = await mergedPdf.embedJpg(converted.jpegBytes);
        const dims = computePdfPageLayout(embedded.width || converted.width, embedded.height || converted.height, pageFormat);
        const page = mergedPdf.addPage([dims.pageWidth, dims.pageHeight]);
        page.drawImage(embedded, {
          x: dims.drawX,
          y: dims.drawY,
          width: dims.drawW,
          height: dims.drawH
        });
        mergedCount++;
        totalPages++;
      }
    } catch (err: any) {
      const reason: TicketMergeErrorReason =
        kind === 'PDF' ? classifyPdfLoadError(err) : 'IMAGE_DECODE_FAILED';
      failures.push({
        fileName,
        reason,
        detail: err?.message || String(err || '')
      });
    }
  }

  if (mergedCount === 0) {
    throw new AllTicketsMergeFailedError(failures);
  }

  onProgress?.({ phase: 'SAVING', current: total, total });
  const pdfBytes = await mergedPdf.save();
  const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
  const filename = buildMergedTicketsFilename(displayId, lang, fileKind);

  return {
    blob,
    filename,
    mergedCount,
    totalPages,
    failures
  };
}

async function downloadTicketBytes(
  attachment: AttachmentFile,
  requestId: string | undefined,
  mediaService: MediaService
): Promise<{ bytes: Uint8Array; contentType?: string }> {
  const signContext = requestId ? { contextType: 'request' as const, contextId: requestId } : undefined;
  let url = attachment.url;
  if (!url && attachment.s3Key) {
    url = await mediaService.ensureFreshAttachmentUrl(attachment, signContext, { forceRefresh: true });
  }
  if (!url) {
    throw new Error('MISSING_URL');
  }

  return retryAsync(
    async () => {
      let resp = await fetch(url!);
      if ((resp.status === 403 || resp.status === 401 || !resp.ok) && attachment.s3Key) {
        const refreshed = await mediaService.ensureFreshAttachmentUrl(attachment, signContext, {
          forceRefresh: true
        });
        if (refreshed) {
          url = refreshed;
          resp = await fetch(refreshed);
        }
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const buffer = await resp.arrayBuffer();
      const contentType = resp.headers.get('content-type') || undefined;
      return { bytes: new Uint8Array(buffer), contentType };
    },
    { attempts: 2, baseDelayMs: 300, maxDelayMs: 900 }
  );
}

export async function mergeTicketsToPdf(params: {
  tickets: AttachmentFile[];
  rotations?: ImageRotation[];
  requestId?: string;
  displayId: string;
  lang?: 'pl' | 'en';
  fileKind?: MergeFileKind;
  pageFormat?: ScanPdfPageFormat;
  mediaService: MediaService;
  onProgress?: (progress: TicketMergeProgress) => void;
}): Promise<TicketMergeResult> {
  const { tickets, rotations = [], requestId, displayId, lang = 'pl', fileKind = 'tickets', pageFormat = 'AUTO', mediaService, onProgress } = params;
  const total = tickets.length;
  let completed = 0;

  onProgress?.({ phase: 'DOWNLOADING', current: 0, total });

  const downloaded = await runWithConcurrencyLimit(
    tickets.map((attachment, index) => async () => {
      const fileName = attachment?.fileName || 'ticket';
      const rotation = normalizeImageRotation(rotations[index]);
      try {
        const res = await downloadTicketBytes({ ...attachment }, requestId, mediaService);
        return { attachment, bytes: res.bytes, contentType: res.contentType, rotation };
      } catch (err: any) {
        const msg = err?.message || String(err || 'Download failed');
        const downloadError: TicketMergeErrorReason =
          msg === 'MISSING_URL' ? 'MISSING_URL' : 'DOWNLOAD_FAILED';
        return {
          attachment,
          bytes: new Uint8Array(),
          rotation,
          downloadError,
          downloadErrorDetail: msg
        };
      } finally {
        completed++;
        onProgress?.({
          phase: 'DOWNLOADING',
          current: completed,
          total,
          currentFileName: fileName
        });
      }
    }),
    3
  );

  return mergeTicketBuffersToPdf({
    items: downloaded,
    displayId,
    lang,
    fileKind,
    pageFormat,
    onProgress
  });
}
