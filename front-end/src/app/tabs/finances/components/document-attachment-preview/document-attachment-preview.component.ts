import {
  AfterViewInit,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
  inject
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf';
import {
  DocumentAttachmentItem,
  DocumentOcrResult,
  DocumentOcrToken
} from '@models/accounting-document.model';
import {
  buildContextAwareOcrTokens,
  isOcrTokenRelevantForFieldKind,
  OcrTargetFieldKind
} from '@models/ocr-field-parser.util';
import { FinancesService } from '@app/services/finances.service';
import { AttachmentContextType, AttachmentSignContext, MediaService } from '@app/common/media.service';
import { copyTextToClipboard } from '@app/utils/clipboard-utils';
import { ParsedXmlPreview, parseXmlForPreview } from '../../utils/xml-preview.util';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'assets/pdfjs/pdf.worker.min.js';

interface RenderedPdfPage {
  pageNumber: number;
  aspectRatio: number;
  imageUrl: string;
}

@Component({
  selector: 'app-document-attachment-preview',
  templateUrl: './document-attachment-preview.component.html',
  styleUrls: ['./document-attachment-preview.component.scss']
})
export class DocumentAttachmentPreviewComponent implements AfterViewInit, OnChanges, OnDestroy {
  @ViewChild('previewViewport') previewViewportRef?: ElementRef<HTMLElement>;

  private sanitizer = inject(DomSanitizer);
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  @Input() attachments: DocumentAttachmentItem[] = [];
  @Input() documentId?: string;
  @Input() contextType?: AttachmentContextType;
  @Input() contextId?: string;
  @Input() invoiceLabel: string = '';
  @Input() emptyDesc: string = '';
  @Input() uploadButtonLabel: string = '';
  @Input() canEdit: boolean = false;
  @Input() activeTargetLabel: string = '';
  @Input() activeTargetKind: OcrTargetFieldKind | null = null;
  @Input() allowAutoFillFromOcr: boolean = false;

  @Output() switchToTable = new EventEmitter<void>();
  @Output() uploadRequested = new EventEmitter<File>();
  @Output() ocrTextClicked = new EventEmitter<{ text: string; append: boolean }>();
  @Output() attachmentOcrCached = new EventEmitter<{ s3Key: string; ocrS3Key: string }>();
  @Output() autoFillFromOcrRequested = new EventEmitter<{ tokens: DocumentOcrToken[]; source: string }>();

  public selectedIndex: number = 0;
  public safePdfUrl: SafeResourceUrl | null = null;
  public zoomPct: number = 100;
  public viewportFitWidthPx: number = 680;
  public imageNaturalAspectRatio: number = 1.414;

  // PDF.js rendered pages & hybrid OCR state
  public renderedPages: RenderedPdfPage[] = [];
  public isRenderingPdf: boolean = false;
  public pdfRenderFailed: boolean = false;

  public ocrResult: DocumentOcrResult | null = null;
  public isRunningOcr: boolean = false;
  public ocrError: boolean = false;
  public showOcrOverlay: boolean = true;
  public hasDigitalPdfText: boolean = false;
  public lastClickedTokenKey: string = '';

  // XML inline preview & KSeF visualizer
  public parsedXml: ParsedXmlPreview | null = null;
  public isLoadingXml: boolean = false;
  public xmlLoadError: boolean = false;
  public xmlViewMode: 'VISUAL' | 'SOURCE' = 'VISUAL';

  private lastUrlKey: string = '';
  private renderSeq = 0;
  private clickedFlashTimer?: ReturnType<typeof setTimeout>;
  private resizeObserver?: ResizeObserver;
  private ocrResultCache = new Map<string, DocumentOcrResult>();
  private xmlPreviewCache = new Map<string, ParsedXmlPreview>();
  private contextTokensByPage = new Map<number, DocumentOcrToken[]>();
  private retriedImageKeys = new Set<string>();
  private prevAttachmentKeys: string[] = [];

  public get resolvedContextType(): AttachmentContextType | undefined {
    return this.contextType || (this.documentId ? 'document' : undefined);
  }

  public get resolvedContextId(): string | undefined {
    return this.contextId || this.documentId;
  }

  private getAttachmentSignContext(): AttachmentSignContext | undefined {
    const type = this.resolvedContextType;
    const id = this.resolvedContextId;
    if (!type && !id) return undefined;
    if (
      (type === 'subledger' || type === 'document' || type === 'fiscal' || type === 'document_inbox' || type === 'request') &&
      !id
    ) {
      return undefined;
    }
    return { contextType: type, contextId: id };
  }

  ngAfterViewInit(): void {
    this.measureViewportWidth();
    const vpEl = this.previewViewportRef?.nativeElement;
    if (vpEl && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.measureViewportWidth();
      });
      this.resizeObserver.observe(vpEl);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['attachments']) {
      const sameOwner = !changes['documentId'] && !changes['contextId'];
      this.syncSelectionAfterChange(sameOwner);
    }
  }

  ngOnDestroy(): void {
    this.renderSeq++;
    this.clearRenderedPages();
    this.resizeObserver?.disconnect();
    if (this.clickedFlashTimer) {
      clearTimeout(this.clickedFlashTimer);
    }
  }

  private measureViewportWidth(): void {
    const vpWidth = this.previewViewportRef?.nativeElement?.clientWidth || 0;
    if (vpWidth > 120) {
      // Leave comfortable breathing room around pages at default 100% zoom
      this.viewportFitWidthPx = Math.max(320, Math.min(vpWidth - 56, Math.round(vpWidth * 0.88)));
    }
  }

  public getPageDisplayWidth(): number {
    return Math.round(this.viewportFitWidthPx * (this.zoomPct / 100));
  }

  public getPageDisplayHeight(page: RenderedPdfPage): number {
    return Math.round(this.getPageDisplayWidth() * (page.aspectRatio || 1.414));
  }

  public get selectedAttachment(): DocumentAttachmentItem | null {
    if (!this.attachments || this.attachments.length === 0) return null;
    return this.attachments[this.selectedIndex] || this.attachments[0] || null;
  }

  public isPdf(att: DocumentAttachmentItem | null): boolean {
    if (!att) return false;
    const ct = (att.contentType || '').toLowerCase();
    const name = (att.fileName || att.name || '').toLowerCase();
    return ct.includes('pdf') || name.endsWith('.pdf');
  }

  public isImage(att: DocumentAttachmentItem | null): boolean {
    if (!att) return false;
    const ct = (att.contentType || '').toLowerCase();
    const name = (att.fileName || att.name || '').toLowerCase();
    return ct.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(name);
  }

  public isXml(att: DocumentAttachmentItem | null): boolean {
    if (!att) return false;
    const ct = (att.contentType || '').toLowerCase();
    const name = (att.fileName || att.name || '').toLowerCase();
    return ct.includes('xml') || name.endsWith('.xml');
  }

  public isTextractSupported(att: DocumentAttachmentItem | null): boolean {
    if (!att?.s3Key) return false;
    if (this.isPdf(att)) return true;
    const ct = (att.contentType || '').toLowerCase();
    const name = (att.fileName || att.name || '').toLowerCase();
    return (
      ct === 'image/png' ||
      ct === 'image/jpeg' ||
      ct === 'image/jpg' ||
      ct === 'image/tiff' ||
      /\.(png|jpe?g|tiff?)$/i.test(name)
    );
  }

  public getAttachmentBadge(att: DocumentAttachmentItem): string {
    if (this.isPdf(att)) return 'PDF';
    if (this.isImage(att)) return 'IMG';
    const name = (att.fileName || att.name || '').toLowerCase();
    if (name.endsWith('.xml') || (att.contentType || '').toLowerCase().includes('xml')) return 'XML';
    return 'FILE';
  }

  public getAttachmentDisplayName(att: DocumentAttachmentItem): string {
    return att.fileName || att.name || 'Dokument';
  }

  public selectAttachment(idx: number): void {
    if (idx < 0 || idx >= (this.attachments?.length || 0)) return;
    this.selectedIndex = idx;
    this.zoomPct = 100;
    void this.loadSelectedAttachmentView();
  }

  public zoomIn(): void {
    this.zoomPct = Math.min(225, this.zoomPct + 25);
  }

  public zoomOut(): void {
    this.zoomPct = Math.max(50, this.zoomPct - 25);
  }

  public resetZoom(): void {
    this.zoomPct = 100;
  }

  public toggleOcrOverlay(): void {
    this.showOcrOverlay = !this.showOcrOverlay;
  }

  private setActiveOcrResult(result: DocumentOcrResult | null): void {
    this.ocrResult = result;
    this.contextTokensByPage.clear();
    if (!result?.tokens?.length) return;

    const byPage = new Map<number, DocumentOcrToken[]>();
    for (const tok of result.tokens) {
      const p = tok.page || 1;
      const arr = byPage.get(p) || [];
      arr.push(tok);
      byPage.set(p, arr);
    }
    for (const [pageNum, pageToks] of byPage.entries()) {
      this.contextTokensByPage.set(
        pageNum,
        buildContextAwareOcrTokens(pageToks) as DocumentOcrToken[]
      );
    }
  }

  public isTokenRelevant(tok: DocumentOcrToken): boolean {
    return isOcrTokenRelevantForFieldKind(tok.text, this.activeTargetKind);
  }

  public getTokensForPage(pageNum: number): DocumentOcrToken[] {
    if (!this.ocrResult || !this.showOcrOverlay) return [];
    return this.contextTokensByPage.get(pageNum) || [];
  }

  /**
   * Ordered tokens for native drag-selection and Ctrl+C copying when OCR overlay boxes are hidden.
   */
  public getSelectableTokensForPage(pageNum: number): DocumentOcrToken[] {
    if (!this.ocrResult || this.showOcrOverlay) return [];
    const tokens = this.ocrResult.tokens || [];
    const pageTokens =
      this.ocrResult.source === 'TEXTRACT'
        ? (() => {
            const lines = tokens.filter((t) => t.page === pageNum && t.kind === 'LINE');
            return lines.length > 0 ? lines : tokens.filter((t) => t.page === pageNum);
          })()
        : tokens.filter((t) => t.page === pageNum);

    return [...pageTokens].sort((a, b) => {
      const rowDiff = a.bbox.top - b.bbox.top;
      if (Math.abs(rowDiff) > 0.008) return rowDiff;
      return a.bbox.left - b.bbox.left;
    });
  }

  public getSelectableFontSizePx(tok: DocumentOcrToken, containerHeightPx: number): number {
    return Math.max(8, Math.round(containerHeightPx * (tok.bbox.height || 0.014) * 0.85 * 10) / 10);
  }

  public onImageLoaded(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      this.imageNaturalAspectRatio = img.naturalHeight / img.naturalWidth;
    }
  }

  public getTokenKey(tok: DocumentOcrToken, idx: number): string {
    return `${tok.page}_${idx}_${tok.bbox.left}_${tok.bbox.top}`;
  }

  public onTokenMouseDown(event: MouseEvent): void {
    // Keep focus inside the active form input on the right drawer
    event.preventDefault();
  }

  public onTokenClick(tok: DocumentOcrToken, idx: number, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (!this.canEdit) return;

    this.lastClickedTokenKey = this.getTokenKey(tok, idx);
    if (this.clickedFlashTimer) clearTimeout(this.clickedFlashTimer);
    this.clickedFlashTimer = setTimeout(() => {
      this.lastClickedTokenKey = '';
    }, 650);

    this.ocrTextClicked.emit({ text: tok.text, append: Boolean(event.shiftKey) });
  }

  public onXmlFieldClick(value: string | undefined, event: MouseEvent): void {
    const text = String(value || '').trim();
    if (!text || !this.canEdit) return;
    event.preventDefault();
    event.stopPropagation();
    this.ocrTextClicked.emit({ text, append: Boolean(event.shiftKey) });
  }

  public async copyXmlToClipboard(): Promise<void> {
    if (!this.parsedXml?.rawXml) return;
    if (await copyTextToClipboard(this.parsedXml.rawXml)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.XML_COPIED'),
        duration: 1800,
        color: 'success'
      });
      await toast.present();
    }
  }

  public async runTextractOcr(forceRefresh: boolean = false): Promise<DocumentOcrResult | null> {
    const att = this.selectedAttachment;
    if (!att?.s3Key || !this.canEdit || this.isRunningOcr) return null;

    const seq = this.renderSeq;
    this.isRunningOcr = true;
    this.ocrError = false;
    if (forceRefresh) {
      this.ocrResultCache.delete(att.s3Key);
    }
    try {
      const res = await this.financesService.runAttachmentOcr({
        docId: this.documentId || (this.contextType === 'document' ? this.contextId : undefined),
        inboxId: this.contextType === 'document_inbox' ? this.contextId : undefined,
        fiscalReportId: this.contextType === 'fiscal' ? this.contextId : undefined,
        subledgerId: this.contextType === 'subledger' ? this.contextId : undefined,
        s3Key: att.s3Key,
        fileId: att.fileId,
        fileName: att.fileName || att.name,
        contentType: att.contentType,
        forceRefresh
      });
      if (res.inProgress) {
        throw new Error('OCR processing timed out while waiting for Textract — please retry');
      }
      this.ocrResultCache.set(att.s3Key, res);
      if (res.ocrS3Key) {
        att.ocrS3Key = res.ocrS3Key;
        this.attachmentOcrCached.emit({ s3Key: att.s3Key, ocrS3Key: res.ocrS3Key });
      }
      if (seq !== this.renderSeq) return null;

      this.setActiveOcrResult(res);
      this.showOcrOverlay = true;
      if (forceRefresh) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.DOCUMENTS.OCR_RELAUNCH_SUCCESS'),
          duration: 2200,
          color: 'success'
        });
        await toast.present();
      }
      return res;
    } catch (err: any) {
      if (seq !== this.renderSeq) return null;
      this.ocrError = true;
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.OCR_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return null;
    } finally {
      if (seq === this.renderSeq) {
        this.isRunningOcr = false;
      }
    }
  }

  public async triggerAutoFillFromOcr(): Promise<void> {
    if (!this.canEdit || !this.allowAutoFillFromOcr || this.isRunningOcr) return;
    if (this.ocrResult?.tokens?.length) {
      this.autoFillFromOcrRequested.emit({
        tokens: this.ocrResult.tokens,
        source: this.ocrResult.source || 'PDF_TEXT'
      });
      return;
    }
    const att = this.selectedAttachment;
    if (!att || !this.isTextractSupported(att)) return;
    const res = await this.runTextractOcr(false);
    if (res?.tokens?.length) {
      this.autoFillFromOcrRequested.emit({
        tokens: res.tokens,
        source: res.source || 'TEXTRACT'
      });
    }
  }

  public onFilePicked(event: any): void {
    const file = event?.target?.files?.[0];
    if (file) {
      this.uploadRequested.emit(file);
    }
    if (event?.target) {
      event.target.value = '';
    }
  }

  private syncSelectionAfterChange(sameOwner: boolean = false): void {
    const list = this.attachments || [];
    const nextKeys = list.map((a) => a.s3Key || a.url || '');
    const prevKeys = this.prevAttachmentKeys;
    const isUnchangedNonEmptyList =
      sameOwner &&
      this.renderSeq > 0 &&
      nextKeys.length > 0 &&
      nextKeys.length === prevKeys.length &&
      nextKeys.every((k, i) => Boolean(k) && k === prevKeys[i]);
    if (isUnchangedNonEmptyList) {
      return;
    }
    this.prevAttachmentKeys = nextKeys;

    if (list.length === 0) {
      this.selectedIndex = 0;
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      this.clearRenderedPages();
      this.setActiveOcrResult(null);
      this.ocrError = false;
      return;
    }

    // If a new attachment was appended to the same document, auto-select the newly added file
    if (sameOwner && prevKeys.length > 0 && list.length > prevKeys.length) {
      const prevSet = new Set(prevKeys.filter(Boolean));
      const allPrevStillPresent = prevKeys.every((k) => !k || nextKeys.includes(k));
      if (allPrevStillPresent) {
        const newlyAddedIdx = nextKeys.findIndex((k) => k && !prevSet.has(k));
        if (newlyAddedIdx >= 0) {
          this.selectedIndex = newlyAddedIdx;
          this.zoomPct = 100;
          void this.loadSelectedAttachmentView();
          return;
        }
      }
    }

    const prevKey = this.selectedAttachment?.s3Key || this.selectedAttachment?.url;
    const sameIdx = prevKey ? list.findIndex((a) => (a.s3Key || a.url) === prevKey) : -1;
    if (sameIdx >= 0) {
      this.selectedIndex = sameIdx;
    } else {
      const pdfIdx = list.findIndex((a) => this.isPdf(a));
      const imgIdx = list.findIndex((a) => this.isImage(a));
      this.selectedIndex = pdfIdx >= 0 ? pdfIdx : imgIdx >= 0 ? imgIdx : 0;
      this.zoomPct = 100;
    }
    void this.loadSelectedAttachmentView();
  }

  private async loadSelectedAttachmentView(): Promise<void> {
    const seq = ++this.renderSeq;
    this.measureViewportWidth();
    this.clearRenderedPages();
    this.pdfRenderFailed = false;
    this.hasDigitalPdfText = false;
    this.setActiveOcrResult(null);
    this.ocrError = false;
    this.lastClickedTokenKey = '';
    this.imageNaturalAspectRatio = 1.414;
    this.parsedXml = null;
    this.isLoadingXml = false;
    this.xmlLoadError = false;

    const att = this.selectedAttachment;
    if (!att) {
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      return;
    }

    const signCtx = this.getAttachmentSignContext();
    if (att.s3Key) {
      try {
        await this.mediaService.ensureFreshAttachmentUrl(att, signCtx);
      } catch {
        // Keep existing URL fallback if refresh fails
      }
      if (seq !== this.renderSeq) return;
    }
    if (att.ocrS3Key) {
      try {
        await this.mediaService.ensureFreshOcrUrl(att, signCtx);
      } catch {
        // Ignore OCR URL refresh failure
      }
      if (seq !== this.renderSeq) return;
    }

    if (!att.url) {
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      return;
    }

    const cacheKey = att.s3Key || att.url;
    if (this.isXml(att)) {
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      await this.loadXmlPreview(att, seq);
      return;
    }

    const memoryCached = cacheKey ? this.ocrResultCache.get(cacheKey) : undefined;
    if (memoryCached) {
      this.setActiveOcrResult(memoryCached);
    }

    const signedCachePromise = !memoryCached && att.ocrUrl ? this.loadSignedCachedOcr(att, seq) : Promise.resolve();

    if (this.isPdf(att)) {
      this.updateSafePdfUrl(att);
      await Promise.all([signedCachePromise, this.renderPdfWithPdfJs(att, seq)]);
      if (seq !== this.renderSeq) return;

      // Auto-run AWS Textract for scanned PDFs that lack an embedded text layer and aren't cached yet
      if (!this.ocrResult && !this.hasDigitalPdfText && this.canEdit && this.isTextractSupported(att)) {
        void this.runTextractOcr(false);
      }
    } else {
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      await signedCachePromise;
      if (seq !== this.renderSeq) return;

      // Auto-run AWS Textract for images if not cached yet
      if (!this.ocrResult && this.isImage(att) && this.canEdit && this.isTextractSupported(att)) {
        void this.runTextractOcr(false);
      }
    }
  }

  private async loadXmlPreview(att: DocumentAttachmentItem, seq: number): Promise<void> {
    if (!att.url) return;
    const cacheKey = att.s3Key || att.url;
    const memCached = cacheKey ? this.xmlPreviewCache.get(cacheKey) : undefined;
    if (memCached) {
      this.parsedXml = memCached;
      this.xmlViewMode = memCached.isKsef ? 'VISUAL' : 'SOURCE';
      return;
    }

    this.isLoadingXml = true;
    this.xmlLoadError = false;
    try {
      let resp = await fetch(att.url);
      if (!resp.ok && att.s3Key) {
        const freshUrl = await this.mediaService
          .ensureFreshAttachmentUrl(att, this.getAttachmentSignContext(), { forceRefresh: true })
          .catch(() => undefined);
        if (seq !== this.renderSeq) return;
        if (freshUrl) {
          resp = await fetch(freshUrl);
        }
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const rawXml = await resp.text();
      const parsed = parseXmlForPreview(rawXml);
      if (cacheKey) {
        this.xmlPreviewCache.set(cacheKey, parsed);
      }
      if (seq !== this.renderSeq) return;
      this.parsedXml = parsed;
      this.xmlViewMode = parsed.isKsef ? 'VISUAL' : 'SOURCE';
    } catch {
      if (seq === this.renderSeq) {
        this.xmlLoadError = true;
      }
    } finally {
      if (seq === this.renderSeq) {
        this.isLoadingXml = false;
      }
    }
  }

  private async loadSignedCachedOcr(att: DocumentAttachmentItem, seq: number): Promise<void> {
    if (!att.ocrUrl) return;
    try {
      let resp = await fetch(att.ocrUrl);
      if (!resp.ok && att.ocrS3Key) {
        const freshOcrUrl = await this.mediaService
          .ensureFreshOcrUrl(att, this.getAttachmentSignContext(), { forceRefresh: true })
          .catch(() => undefined);
        if (seq !== this.renderSeq) return;
        if (freshOcrUrl) {
          resp = await fetch(freshOcrUrl);
        }
      }
      if (!resp.ok) return;
      const parsed = (await resp.json()) as DocumentOcrResult;
      if (!parsed || !Array.isArray(parsed.tokens)) return;
      if (att.s3Key) {
        this.ocrResultCache.set(att.s3Key, parsed);
      }
      if (seq === this.renderSeq) {
        this.setActiveOcrResult(parsed);
      }
    } catch {
      // Non-critical: backend/manual fallback handles cache miss
    }
  }

  private async renderPdfWithPdfJs(att: DocumentAttachmentItem, seq: number): Promise<void> {
    if (!att.url) return;
    this.isRenderingPdf = true;
    let loadingTask: any;
    try {
      let pdfDoc: any;
      try {
        loadingTask = pdfjsLib.getDocument({ url: att.url, withCredentials: false });
        pdfDoc = await loadingTask.promise;
      } catch (firstErr) {
        if (seq === this.renderSeq && att.s3Key) {
          if (loadingTask) {
            await loadingTask.destroy().catch(() => {});
          }
          const freshUrl = await this.mediaService
            .ensureFreshAttachmentUrl(att, this.getAttachmentSignContext(), { forceRefresh: true })
            .catch(() => undefined);
          if (seq !== this.renderSeq) return;
          if (!freshUrl) throw firstErr;
          this.updateSafePdfUrl(att);
          loadingTask = pdfjsLib.getDocument({ url: freshUrl, withCredentials: false });
          pdfDoc = await loadingTask.promise;
        } else {
          throw firstErr;
        }
      }
      if (seq !== this.renderSeq) {
        await loadingTask.destroy().catch(() => {});
        return;
      }

      const nextPages: RenderedPdfPage[] = [];
      const extractedTokens: DocumentOcrToken[] = [];
      let totalDigitalChars = 0;

      for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
        if (seq !== this.renderSeq) break;
        const page = await pdfDoc.getPage(pageNum);
        const baseViewport = page.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetRasterWidth = Math.max(960, Math.round(this.viewportFitWidthPx * Math.max(1.5, dpr)));
        let renderScale = targetRasterWidth / Math.max(baseViewport.width, 1);
        // Clamp raster dimensions & pixel budget so ultra-tall receipt PDFs cannot exhaust canvas memory or freeze the tab
        const MAX_CANVAS_WIDTH = 2400;
        const MAX_CANVAS_HEIGHT = 3600;
        const MAX_CANVAS_PIXELS = 5_000_000;
        if (baseViewport.width * renderScale > MAX_CANVAS_WIDTH) {
          renderScale = MAX_CANVAS_WIDTH / Math.max(baseViewport.width, 1);
        }
        if (baseViewport.height * renderScale > MAX_CANVAS_HEIGHT) {
          renderScale = MAX_CANVAS_HEIGHT / Math.max(baseViewport.height, 1);
        }
        const totalPx = baseViewport.width * baseViewport.height * renderScale * renderScale;
        if (totalPx > MAX_CANVAS_PIXELS) {
          renderScale *= Math.sqrt(MAX_CANVAS_PIXELS / totalPx);
        }
        const renderViewport = page.getViewport({ scale: renderScale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.ceil(renderViewport.width));
        canvas.height = Math.max(1, Math.ceil(renderViewport.height));
        const ctx = canvas.getContext('2d');
        try {
          if (ctx) {
            await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;
            const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
            if (seq !== this.renderSeq) break;
            if (blob) {
              nextPages.push({
                pageNumber: pageNum,
                aspectRatio: baseViewport.height / Math.max(baseViewport.width, 1),
                imageUrl: URL.createObjectURL(blob)
              });
            }
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
        if (pageNum < pdfDoc.numPages) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }

        const textContent = await page.getTextContent();
        for (const rawItem of textContent.items as any[]) {
          const text = typeof rawItem?.str === 'string' ? rawItem.str.trim() : '';
          if (!text) continue;
          totalDigitalChars += text.length;

          const tx = pdfjsLib.Util.transform(baseViewport.transform, rawItem.transform);
          const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(Number(rawItem.height)) || 12;
          const textWidth = Math.max(Number(rawItem.width) || 4, 6);

          const left = clampUnit(tx[4] / baseViewport.width);
          const top = clampUnit((tx[5] - fontHeight * 0.88) / baseViewport.height);
          const width = clampUnit(textWidth / baseViewport.width);
          const height = clampUnit((fontHeight * 1.15) / baseViewport.height);

          extractedTokens.push({
            page: pageNum,
            text,
            kind: 'WORD',
            bbox: { left, top, width, height }
          });
        }
      }

      if (seq !== this.renderSeq) {
        for (const p of nextPages) URL.revokeObjectURL(p.imageUrl);
        return;
      }

      this.renderedPages = nextPages;
      this.hasDigitalPdfText = totalDigitalChars >= 20 && extractedTokens.length > 0;

      // Prefer already-loaded Textract OCR if present; otherwise activate instant digital PDF layer
      if (!this.ocrResult && this.hasDigitalPdfText) {
        this.setActiveOcrResult({
          source: 'PDF_TEXT',
          fileId: att.fileId,
          s3Key: att.s3Key,
          pageCount: pdfDoc.numPages,
          tokens: extractedTokens,
          generatedAt: new Date().toISOString()
        });
      }
    } catch {
      if (seq === this.renderSeq) {
        this.pdfRenderFailed = true;
      }
    } finally {
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {});
      }
      if (seq === this.renderSeq) {
        this.isRenderingPdf = false;
      }
    }
  }

  public async onImageLoadError(att: DocumentAttachmentItem): Promise<void> {
    if (!att?.s3Key) return;
    const retryKey = att.s3Key;
    if (this.retriedImageKeys.has(retryKey)) return;
    this.retriedImageKeys.add(retryKey);
    await this.mediaService
      .ensureFreshAttachmentUrl(att, this.getAttachmentSignContext(), { forceRefresh: true })
      .catch(() => undefined);
  }

  private clearRenderedPages(): void {
    for (const p of this.renderedPages) {
      if (p.imageUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(p.imageUrl);
      }
    }
    this.renderedPages = [];
  }

  private updateSafePdfUrl(att: DocumentAttachmentItem): void {
    if (!att.url) {
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      return;
    }

    const urlWithView = att.url.includes('#') ? att.url : `${att.url}#view=FitH`;
    if (!/^(https?:|blob:)/i.test(urlWithView)) {
      this.safePdfUrl = null;
      this.lastUrlKey = '';
      return;
    }
    if (urlWithView === this.lastUrlKey && this.safePdfUrl) {
      return;
    }
    this.lastUrlKey = urlWithView;
    this.safePdfUrl = this.sanitizer.bypassSecurityTrustResourceUrl(urlWithView);
  }
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}
