import {
  AfterViewInit,
  Component,
  ElementRef,
  Input,
  OnDestroy,
  OnInit,
  ViewChild,
  inject
} from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  ScanFilterMode,
  ScanPageItem,
  ScanQuad,
  canvasToJpegBytes,
  createDefaultScanQuad,
  createScanThumbnailDataUrl,
  detectDocumentQuadFromCanvas,
  getOrientedSourceCanvas,
  isValidConvexScanQuad,
  loadImageCanvasForScan,
  releaseScanCanvas,
  renderScanPageToCanvas,
  rotateQuadClockwise
} from '../../utils/document-scan-image.util';
import {
  ScanPdfPageFormat,
  buildPdfFromScanPages
} from '../../utils/document-scan-pdf.util';

@Component({
  selector: 'app-document-scanner-modal',
  templateUrl: './document-scanner-modal.component.html',
  styleUrls: ['./document-scanner-modal.component.scss']
})
export class DocumentScannerModalComponent implements OnInit, AfterViewInit, OnDestroy {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  @ViewChild('editorCanvas') editorCanvasRef?: ElementRef<HTMLCanvasElement>;
  @ViewChild('cameraInput') cameraInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('galleryInput') galleryInputRef?: ElementRef<HTMLInputElement>;

  @Input() defaultFileName: string = '';

  public pages: ScanPageItem[] = [];
  public activeIndex: number = 0;
  public viewMode: 'CROP' | 'PREVIEW' = 'CROP';
  public pageFormat: ScanPdfPageFormat = 'AUTO';
  public filename: string = '';
  public isLoadingImages: boolean = false;
  public isBuildingPdf: boolean = false;

  private draggingCornerIdx: number = -1;
  private activePointerId: number | null = null;
  private cachedOrientedCanvas: HTMLCanvasElement | null = null;
  private cachedOrientedKey: string = '';
  private cachedPreviewCanvas: HTMLCanvasElement | null = null;
  private cachedPreviewKey: string = '';

  ngOnInit(): void {
    const today = new Date().toISOString().substring(0, 10);
    this.filename = (this.defaultFileName || '').trim() || `skan_${today}.pdf`;
  }

  ngAfterViewInit(): void {
    this.redrawCanvas();
  }

  ngOnDestroy(): void {
    this.invalidatePreviewCache();
    this.releaseCachedOrientedCanvas();
    for (const p of this.pages) {
      releaseScanCanvas(p.sourceCanvas);
    }
    this.pages = [];
    releaseScanCanvas(this.editorCanvasRef?.nativeElement);
  }

  public get activePage(): ScanPageItem | undefined {
    return this.pages[this.activeIndex];
  }

  public triggerCameraCapture(): void {
    this.cameraInputRef?.nativeElement?.click();
  }

  public triggerGalleryPicker(): void {
    this.galleryInputRef?.nativeElement?.click();
  }

  public async onFilesPicked(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement | null;
    const files = Array.from(input?.files || []);
    if (input) input.value = '';
    if (files.length === 0) return;

    this.isLoadingImages = true;
    try {
      let added = 0;
      for (const file of files) {
        if (!file.type.startsWith('image/') && !/\.(jpe?g|png|webp|heic|heif)$/i.test(file.name)) {
          continue;
        }
        try {
          const sourceCanvas = await loadImageCanvasForScan(file, 2000);
          const thumbUrl = createScanThumbnailDataUrl(sourceCanvas, 160);
          const detectedQuad = detectDocumentQuadFromCanvas(sourceCanvas, 0);
          this.pages.push({
            id: `scan_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            sourceCanvas,
            rotationDeg: 0,
            corners: detectedQuad || createDefaultScanQuad(0.04),
            filter: 'ENHANCED',
            thumbUrl
          });
          added++;
        } catch {
          // Skip unreadable image file and continue processing rest
        }
      }

      if (added === 0) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.SCANNER.IMAGE_LOAD_ERROR'),
          duration: 3000,
          color: 'warning'
        });
        await toast.present();
        return;
      }

      this.activeIndex = this.pages.length - added;
      this.viewMode = 'CROP';
      this.invalidatePreviewCache();
      setTimeout(() => this.redrawCanvas(), 0);
    } finally {
      this.isLoadingImages = false;
    }
  }

  public selectPage(index: number): void {
    if (index < 0 || index >= this.pages.length || index === this.activeIndex) return;
    this.activeIndex = index;
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public moveActivePage(delta: -1 | 1): void {
    const nextIdx = this.activeIndex + delta;
    if (nextIdx < 0 || nextIdx >= this.pages.length) return;
    const copy = [...this.pages];
    const [item] = copy.splice(this.activeIndex, 1);
    copy.splice(nextIdx, 0, item);
    this.pages = copy;
    this.activeIndex = nextIdx;
    this.redrawCanvas();
  }

  public removeActivePage(): void {
    if (this.pages.length === 0) return;
    const [removed] = this.pages.splice(this.activeIndex, 1);
    if (removed) {
      if (this.cachedOrientedCanvas === removed.sourceCanvas) {
        this.cachedOrientedCanvas = null;
        this.cachedOrientedKey = '';
      }
      releaseScanCanvas(removed.sourceCanvas);
    }
    if (this.activeIndex >= this.pages.length) {
      this.activeIndex = Math.max(0, this.pages.length - 1);
    }
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public rotateActivePage(): void {
    const p = this.activePage;
    if (!p) return;
    p.rotationDeg = (((p.rotationDeg + 90) % 360) as 0 | 90 | 180 | 270);
    p.corners = rotateQuadClockwise(p.corners);
    const oriented = getOrientedSourceCanvas(p.sourceCanvas, p.rotationDeg);
    p.thumbUrl = createScanThumbnailDataUrl(oriented, 160);
    if (oriented !== p.sourceCanvas) {
      releaseScanCanvas(oriented);
    }
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public resetActiveCorners(): void {
    const p = this.activePage;
    if (!p) return;
    p.corners = createDefaultScanQuad(0.02);
    this.viewMode = 'CROP';
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public async autoDetectActiveCorners(): Promise<void> {
    const p = this.activePage;
    if (!p) return;
    const detected = detectDocumentQuadFromCanvas(p.sourceCanvas, p.rotationDeg);
    if (!detected) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SCANNER.AUTO_CROP_NOT_FOUND'),
        duration: 2600,
        color: 'warning'
      });
      await toast.present();
      return;
    }
    p.corners = detected;
    this.viewMode = 'CROP';
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public setFilter(filter: ScanFilterMode): void {
    const p = this.activePage;
    if (!p) return;
    p.filter = filter;
    this.viewMode = 'PREVIEW';
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public setViewMode(mode: 'CROP' | 'PREVIEW'): void {
    if (this.viewMode === mode) return;
    this.viewMode = mode;
    this.redrawCanvas();
  }

  public onCanvasPointerDown(ev: PointerEvent): void {
    if (this.viewMode !== 'CROP' || !this.activePage) return;
    const canvas = this.editorCanvasRef?.nativeElement;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width > 0 ? rect.width : canvas.width || 300;
    const cssH = rect.height > 0 ? rect.height : canvas.height || 300;
    const px = ev.clientX - rect.left;
    const py = ev.clientY - rect.top;

    // Isotropic touch grab radius in CSS pixels so tall receipts don't skew horizontal vs vertical hit targets
    let bestIdx = -1;
    let bestDistPx = Math.max(36, Math.min(cssW, cssH) * 0.11);
    this.activePage.corners.forEach((c, idx) => {
      const distPx = Math.hypot(c.x * cssW - px, c.y * cssH - py);
      if (distPx < bestDistPx) {
        bestDistPx = distPx;
        bestIdx = idx;
      }
    });

    if (bestIdx >= 0) {
      this.draggingCornerIdx = bestIdx;
      this.activePointerId = ev.pointerId;
      try {
        canvas.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore capture failures on synthetic/unsupported pointers
      }
      this.redrawCanvas();
    }
  }

  public onCanvasPointerMove(ev: PointerEvent): void {
    if (this.draggingCornerIdx < 0 || this.viewMode !== 'CROP' || !this.activePage) return;
    if (this.activePointerId !== null && ev.pointerId !== this.activePointerId) return;
    const canvas = this.editorCanvasRef?.nativeElement;
    if (!canvas) return;
    const norm = this.getNormalizedPointer(ev, canvas);
    const candidate = this.activePage.corners.map((c, idx) =>
      idx === this.draggingCornerIdx ? norm : { ...c }
    ) as ScanQuad;
    if (!isValidConvexScanQuad(candidate)) {
      return;
    }
    this.activePage.corners[this.draggingCornerIdx] = norm;
    this.invalidatePreviewCache();
    this.redrawCanvas();
  }

  public onCanvasPointerUp(ev: PointerEvent): void {
    if (this.draggingCornerIdx < 0) return;
    const canvas = this.editorCanvasRef?.nativeElement;
    if (canvas && this.activePointerId !== null) {
      try {
        canvas.releasePointerCapture(this.activePointerId);
      } catch {
        // Ignore
      }
    }
    this.draggingCornerIdx = -1;
    this.activePointerId = null;
    this.redrawCanvas();
  }

  private getNormalizedPointer(ev: PointerEvent, canvas: HTMLCanvasElement): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    const rx = rect.width > 0 ? (ev.clientX - rect.left) / rect.width : 0.5;
    const ry = rect.height > 0 ? (ev.clientY - rect.top) / rect.height : 0.5;
    return {
      x: Math.max(0.01, Math.min(0.99, rx)),
      y: Math.max(0.01, Math.min(0.99, ry))
    };
  }

  private invalidatePreviewCache(): void {
    this.cachedPreviewKey = '';
    if (this.cachedPreviewCanvas) {
      releaseScanCanvas(this.cachedPreviewCanvas);
      this.cachedPreviewCanvas = null;
    }
  }

  private releaseCachedOrientedCanvas(): void {
    if (this.cachedOrientedCanvas) {
      const isPageSource = this.pages.some((pg) => pg.sourceCanvas === this.cachedOrientedCanvas);
      if (!isPageSource) {
        releaseScanCanvas(this.cachedOrientedCanvas);
      }
      this.cachedOrientedCanvas = null;
      this.cachedOrientedKey = '';
    }
  }

  private getOrientedCached(page: ScanPageItem): HTMLCanvasElement {
    const key = `${page.id}:${page.rotationDeg}`;
    if (this.cachedOrientedCanvas && this.cachedOrientedKey === key) {
      return this.cachedOrientedCanvas;
    }
    this.releaseCachedOrientedCanvas();
    this.cachedOrientedCanvas = getOrientedSourceCanvas(page.sourceCanvas, page.rotationDeg);
    this.cachedOrientedKey = key;
    return this.cachedOrientedCanvas;
  }

  private getPreviewCached(page: ScanPageItem): HTMLCanvasElement {
    const cornersKey = page.corners.map((c) => `${c.x.toFixed(3)},${c.y.toFixed(3)}`).join(';');
    const key = `${page.id}:${page.rotationDeg}:${page.filter}:${cornersKey}`;
    if (this.cachedPreviewCanvas && this.cachedPreviewKey === key) {
      return this.cachedPreviewCanvas;
    }
    this.cachedPreviewCanvas = renderScanPageToCanvas(page, 1100);
    this.cachedPreviewKey = key;
    return this.cachedPreviewCanvas;
  }

  public redrawCanvas(): void {
    const canvas = this.editorCanvasRef?.nativeElement;
    const page = this.activePage;
    if (!canvas || !page) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (this.viewMode === 'PREVIEW') {
      const preview = this.getPreviewCached(page);
      canvas.width = preview.width;
      canvas.height = preview.height;
      ctx.drawImage(preview, 0, 0);
      return;
    }

    const oriented = this.getOrientedCached(page);
    const maxDisplay = 960;
    const scale = Math.min(1, maxDisplay / Math.max(oriented.width, oriented.height));
    const W = Math.max(64, Math.round(oriented.width * scale));
    const H = Math.max(64, Math.round(oriented.height * scale));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }

    ctx.drawImage(oriented, 0, 0, W, H);
    const pts = page.corners.map((c) => ({ x: c.x * W, y: c.y * H }));

    // Darken exterior outside selected quadrilateral
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();

    // Perspective guide lines
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
    ctx.lineWidth = Math.max(1, W * 0.002);
    [0.33, 0.66].forEach((t) => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x + (pts[1].x - pts[0].x) * t, pts[0].y + (pts[1].y - pts[0].y) * t);
      ctx.lineTo(pts[3].x + (pts[2].x - pts[3].x) * t, pts[3].y + (pts[2].y - pts[3].y) * t);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(pts[0].x + (pts[3].x - pts[0].x) * t, pts[0].y + (pts[3].y - pts[0].y) * t);
      ctx.lineTo(pts[1].x + (pts[2].x - pts[1].x) * t, pts[1].y + (pts[2].y - pts[1].y) * t);
      ctx.stroke();
    });
    ctx.restore();

    // Polygon border
    ctx.save();
    ctx.strokeStyle = '#00aeef';
    ctx.lineWidth = Math.max(2.5, W * 0.0055);
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();
    ctx.restore();

    // 4 Corner handles
    const handleR = Math.max(12, Math.round(Math.min(W, H) * 0.032));
    pts.forEach((p, idx) => {
      const active = this.draggingCornerIdx === idx;
      ctx.beginPath();
      ctx.arc(p.x, p.y, active ? handleR * 1.25 : handleR, 0, Math.PI * 2);
      ctx.fillStyle = active ? '#ffffff' : '#00aeef';
      ctx.fill();
      ctx.lineWidth = Math.max(2.5, handleR * 0.22);
      ctx.strokeStyle = active ? '#00aeef' : '#ffffff';
      ctx.stroke();
    });

    // Zoom loupe when dragging a corner so touch finger never obscures target corner
    if (this.draggingCornerIdx >= 0) {
      const targetCorner = page.corners[this.draggingCornerIdx];
      const loupeR = Math.max(46, Math.round(Math.min(W, H) * 0.14));
      const pad = 14;
      const cx = targetCorner.x < 0.5 ? W - loupeR - pad : loupeR + pad;
      const cy = loupeR + pad;

      const srcX = targetCorner.x * oriented.width;
      const srcY = targetCorner.y * oriented.height;
      const sampleR = Math.max(40, Math.round(Math.min(oriented.width, oriented.height) * 0.08));

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, loupeR, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(cx - loupeR, cy - loupeR, loupeR * 2, loupeR * 2);
      ctx.drawImage(
        oriented,
        srcX - sampleR,
        srcY - sampleR,
        sampleR * 2,
        sampleR * 2,
        cx - loupeR,
        cy - loupeR,
        loupeR * 2,
        loupeR * 2
      );
      // Crosshair inside loupe
      ctx.strokeStyle = '#00aeef';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx - 14, cy);
      ctx.lineTo(cx + 14, cy);
      ctx.moveTo(cx, cy - 14);
      ctx.lineTo(cx, cy + 14);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(cx, cy, loupeR, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
  }

  public async confirmScan(): Promise<void> {
    if (this.pages.length === 0 || this.isBuildingPdf) return;
    this.isBuildingPdf = true;
    try {
      const pageInputs = [];
      for (const page of this.pages) {
        const rendered = renderScanPageToCanvas(page, 2000);
        const w = rendered.width;
        const h = rendered.height;
        const jpegBytes = await canvasToJpegBytes(rendered, 0.86);
        releaseScanCanvas(rendered);
        pageInputs.push({
          jpegBytes,
          width: w,
          height: h
        });
      }
      const file = await buildPdfFromScanPages(pageInputs, this.filename, this.pageFormat);
      await this.modalCtrl.dismiss({ file }, 'scanned');
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.SCANNER.PDF_BUILD_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isBuildingPdf = false;
    }
  }

  public dismiss(): void {
    if (this.isBuildingPdf) return;
    this.modalCtrl.dismiss(null, 'cancel');
  }
}
