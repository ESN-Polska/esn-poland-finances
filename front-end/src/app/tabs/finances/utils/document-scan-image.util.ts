export interface ScanCornerPoint {
  x: number; // Normalized 0..1 relative to oriented image width
  y: number; // Normalized 0..1 relative to oriented image height
}

/** [TopLeft, TopRight, BottomRight, BottomLeft] */
export type ScanQuad = [ScanCornerPoint, ScanCornerPoint, ScanCornerPoint, ScanCornerPoint];

export type ScanFilterMode = 'ORIGINAL' | 'ENHANCED' | 'BW';

export interface ScanPageItem {
  id: string;
  sourceCanvas: HTMLCanvasElement;
  rotationDeg: 0 | 90 | 180 | 270;
  corners: ScanQuad;
  filter: ScanFilterMode;
  thumbUrl: string;
  previewUrl?: string;
}

export function createDefaultScanQuad(inset: number = 0.04): ScanQuad {
  const min = inset;
  const max = 1 - inset;
  return [
    { x: min, y: min },
    { x: max, y: min },
    { x: max, y: max },
    { x: min, y: max }
  ];
}

export function rotateQuadClockwise(quad: ScanQuad): ScanQuad {
  const rotPt = (p: ScanCornerPoint): ScanCornerPoint => ({
    x: clamp01(1 - p.y),
    y: clamp01(p.x)
  });
  // Old BL -> new TL, old TL -> new TR, old TR -> new BR, old BR -> new BL
  return [rotPt(quad[3]), rotPt(quad[0]), rotPt(quad[1]), rotPt(quad[2])];
}

function clamp01(v: number): number {
  return Math.max(0.01, Math.min(0.99, v));
}

/**
 * Verifies that a normalized 4-corner quadrilateral is strictly convex, non-self-intersecting,
 * and above minimum edge/area thresholds so perspective homography never folds or divides near zero.
 */
export function isValidConvexScanQuad(quad: ScanQuad): boolean {
  if (!quad || quad.length !== 4) return false;
  const minEdge = 0.035;
  let expectedSign = 0;
  let twiceArea = 0;

  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    if (
      !Number.isFinite(a.x) || !Number.isFinite(a.y) ||
      a.x < 0 || a.x > 1 || a.y < 0 || a.y > 1
    ) {
      return false;
    }
    if (Math.hypot(b.x - a.x, b.y - a.y) < minEdge) {
      return false;
    }
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-4) {
      return false;
    }
    const sign = cross > 0 ? 1 : -1;
    if (expectedSign === 0) {
      expectedSign = sign;
    } else if (expectedSign !== sign) {
      return false;
    }
    twiceArea += a.x * b.y - b.x * a.y;
  }

  return Math.abs(twiceArea) * 0.5 >= 0.005;
}

/** Releases GPU/backing-store memory held by an HTMLCanvasElement (critical on mobile Safari). */
export function releaseScanCanvas(canvas?: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export function computeTargetDimensions(
  srcQuadPx: ScanQuad,
  maxLongSide: number = 2000
): { width: number; height: number } {
  const topW = Math.hypot(srcQuadPx[1].x - srcQuadPx[0].x, srcQuadPx[1].y - srcQuadPx[0].y);
  const botW = Math.hypot(srcQuadPx[2].x - srcQuadPx[3].x, srcQuadPx[2].y - srcQuadPx[3].y);
  const leftH = Math.hypot(srcQuadPx[3].x - srcQuadPx[0].x, srcQuadPx[3].y - srcQuadPx[0].y);
  const rightH = Math.hypot(srcQuadPx[2].x - srcQuadPx[1].x, srcQuadPx[2].y - srcQuadPx[1].y);

  let width = Math.max(32, Math.round(Math.max(topW, botW)));
  let height = Math.max(32, Math.round(Math.max(leftH, rightH)));

  const longSide = Math.max(width, height);
  if (longSide > maxLongSide) {
    const scale = maxLongSide / longSide;
    width = Math.max(32, Math.round(width * scale));
    height = Math.max(32, Math.round(height * scale));
  }
  return { width, height };
}

/**
 * Solves an 8x8 linear system (Gaussian elimination with partial pivoting)
 * for inverse homography mapping destination rectangle (0..dstW, 0..dstH) -> srcQuadPx.
 */
export function solveHomographyInverse(
  srcQuadPx: ScanQuad,
  dstW: number,
  dstH: number
): Float64Array {
  const dstPts: Array<[number, number]> = [
    [0, 0],
    [dstW, 0],
    [dstW, dstH],
    [0, dstH]
  ];
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const [x, y] = dstPts[i];
    const u = srcQuadPx[i].x;
    const v = srcQuadPx[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let r = col + 1; r < 8; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) {
        pivot = r;
      }
    }
    [A[col], A[pivot]] = [A[pivot], A[col]];
    [b[col], b[pivot]] = [b[pivot], b[col]];

    const diag = Math.abs(A[col][col]) > 1e-10 ? A[col][col] : 1e-10;
    for (let c = col; c < 8; c++) {
      A[col][c] /= diag;
    }
    b[col] /= diag;

    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const factor = A[r][col];
      if (factor === 0) continue;
      for (let c = col; c < 8; c++) {
        A[r][c] -= factor * A[col][c];
      }
      b[r] -= factor * b[col];
    }
  }

  return new Float64Array([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
}

/**
 * Pure pixel-buffer perspective warp + optional document scan filter.
 * Separated from DOM Canvas so mathematical transformations can be unit-tested in Node.
 */
export function warpPixelBuffer(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  srcQuadPx: ScanQuad,
  dstW: number,
  dstH: number,
  filter: ScanFilterMode
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const H = solveHomographyInverse(srcQuadPx, dstW, dstH);
  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7];

  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const denom = h6 * x + h7 * y + 1;
      const sx = (h0 * x + h1 * y + h2) / denom;
      const sy = (h3 * x + h4 * y + h5) / denom;

      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const y1 = Math.min(srcH - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const fy = Math.max(0, Math.min(1, sy - y0));

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const di = (y * dstW + x) * 4;
      out[di] = srcRgba[i00] * w00 + srcRgba[i10] * w10 + srcRgba[i01] * w01 + srcRgba[i11] * w11;
      out[di + 1] =
        srcRgba[i00 + 1] * w00 + srcRgba[i10 + 1] * w10 + srcRgba[i01 + 1] * w01 + srcRgba[i11 + 1] * w11;
      out[di + 2] =
        srcRgba[i00 + 2] * w00 + srcRgba[i10 + 2] * w10 + srcRgba[i01 + 2] * w01 + srcRgba[i11 + 2] * w11;
      out[di + 3] = 255;
    }
  }

  if (filter !== 'ORIGINAL') {
    applyScanIlluminationFilter(out, dstW, dstH, filter);
  }
  return out;
}

/**
 * Local adaptive background normalization using an O(W*H) integral image (summed-area table).
 * Removes uneven phone shadows while keeping thermal receipt text crisp for reading and OCR.
 */
function applyScanIlluminationFilter(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  mode: Exclude<ScanFilterMode, 'ORIGINAL'>
): void {
  const stride = w + 1;
  const sat = new Float64Array(stride * (h + 1));

  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const rowOffset = y * stride;
    const nextRowOffset = (y + 1) * stride;
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const lum = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      rowSum += lum;
      sat[nextRowOffset + x + 1] = sat[rowOffset + x + 1] + rowSum;
    }
  }

  const r = Math.max(12, Math.min(60, Math.round(Math.min(w, h) * 0.045)));
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        sat[(y1 + 1) * stride + (x1 + 1)] -
        sat[y0 * stride + (x1 + 1)] -
        sat[(y1 + 1) * stride + x0] +
        sat[y0 * stride + x0];
      const localMean = sum / count;

      const idx = (y * w + x) * 4;
      const rv = rgba[idx];
      const gv = rgba[idx + 1];
      const bv = rgba[idx + 2];
      const lum = 0.299 * rv + 0.587 * gv + 0.114 * bv;
      const ratio = (lum + 12) / Math.max(28, localMean + 12);

      if (mode === 'BW') {
        let outLum: number;
        if (ratio <= 0.82) {
          outLum = 18;
        } else if (ratio >= 0.94) {
          outLum = 255;
        } else {
          const t = (ratio - 0.82) / 0.12;
          outLum = Math.round(18 + t * (255 - 18));
        }
        rgba[idx] = outLum;
        rgba[idx + 1] = outLum;
        rgba[idx + 2] = outLum;
      } else {
        // ENHANCED document mode: brighten paper background while preserving text & ink color
        const gain = lum > 1 ? Math.min(2.6, Math.max(0.7, (ratio >= 0.94 ? 250 : lum * (ratio / 0.94)) / lum)) : 1;
        rgba[idx] = Math.min(255, Math.max(0, Math.round(rv * gain)));
        rgba[idx + 1] = Math.min(255, Math.max(0, Math.round(gv * gain)));
        rgba[idx + 2] = Math.min(255, Math.max(0, Math.round(bv * gain)));
      }
    }
  }
}

export async function loadImageCanvasForScan(
  file: File,
  maxLongSide: number = 2000
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');

  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file);
    try {
      const { width, height } = clampDimensions(bmp.width, bmp.height, maxLongSide);
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(bmp, 0, 0, width, height);
      return canvas;
    } finally {
      bmp.close();
    }
  }

  const objUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objUrl;
    });
    const { width, height } = clampDimensions(img.naturalWidth || img.width, img.naturalHeight || img.height, maxLongSide);
    canvas.width = width;
    canvas.height = height;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas;
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function clampDimensions(w: number, h: number, maxLongSide: number): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(w));
  const safeH = Math.max(1, Math.round(h));
  const longSide = Math.max(safeW, safeH);
  if (longSide <= maxLongSide) return { width: safeW, height: safeH };
  const s = maxLongSide / longSide;
  return {
    width: Math.max(1, Math.round(safeW * s)),
    height: Math.max(1, Math.round(safeH * s))
  };
}

export function getOrientedSourceCanvas(
  source: HTMLCanvasElement,
  rotationDeg: 0 | 90 | 180 | 270
): HTMLCanvasElement {
  if (rotationDeg === 0) return source;
  const out = document.createElement('canvas');
  const ctx = out.getContext('2d');
  if (!ctx) return source;
  const swap = rotationDeg === 90 || rotationDeg === 270;
  out.width = swap ? source.height : source.width;
  out.height = swap ? source.width : source.height;
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((rotationDeg * Math.PI) / 180);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return out;
}

export function renderScanPageToCanvas(
  page: Pick<ScanPageItem, 'sourceCanvas' | 'rotationDeg' | 'corners' | 'filter'>,
  maxLongSide: number = 1900
): HTMLCanvasElement {
  const oriented = getOrientedSourceCanvas(page.sourceCanvas, page.rotationDeg);
  const srcW = oriented.width;
  const srcH = oriented.height;
  const srcQuadPx: ScanQuad = [
    { x: page.corners[0].x * srcW, y: page.corners[0].y * srcH },
    { x: page.corners[1].x * srcW, y: page.corners[1].y * srcH },
    { x: page.corners[2].x * srcW, y: page.corners[2].y * srcH },
    { x: page.corners[3].x * srcW, y: page.corners[3].y * srcH }
  ];
  const { width: dstW, height: dstH } = computeTargetDimensions(srcQuadPx, maxLongSide);
  const sctx = oriented.getContext('2d');
  if (!sctx) {
    if (oriented !== page.sourceCanvas) releaseScanCanvas(oriented);
    throw new Error('Canvas 2D unavailable');
  }
  const srcData = sctx.getImageData(0, 0, srcW, srcH);
  if (oriented !== page.sourceCanvas) {
    releaseScanCanvas(oriented);
  }
  const warped = warpPixelBuffer(srcData.data, srcW, srcH, srcQuadPx, dstW, dstH, page.filter);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;
  const octx = outCanvas.getContext('2d');
  if (!octx) {
    releaseScanCanvas(outCanvas);
    throw new Error('Canvas 2D unavailable');
  }
  const imgData = new ImageData(new Uint8ClampedArray(warped), dstW, dstH);
  octx.putImageData(imgData, 0, 0);
  return outCanvas;
}

export function createScanThumbnailDataUrl(canvas: HTMLCanvasElement, maxSide: number = 180): string {
  const { width, height } = clampDimensions(canvas.width, canvas.height, maxSide);
  const t = document.createElement('canvas');
  t.width = width;
  t.height = height;
  const tctx = t.getContext('2d');
  if (!tctx) {
    releaseScanCanvas(t);
    return '';
  }
  tctx.drawImage(canvas, 0, 0, width, height);
  const url = t.toDataURL('image/jpeg', 0.72);
  releaseScanCanvas(t);
  return url;
}

export async function canvasToJpegBytes(canvas: HTMLCanvasElement, quality: number = 0.86): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode scan JPEG'))),
      'image/jpeg',
      quality
    );
  });
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

interface Pt2D {
  x: number;
  y: number;
}

function morphPass(mask: Uint8Array, w: number, h: number, dilate: boolean, radius: number): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const target = dilate ? 1 : 0;

  // Separable horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let hit = false;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let xx = x0; xx <= x1; xx++) {
        if (mask[row + xx] === target) {
          hit = true;
          break;
        }
      }
      tmp[row + x] = hit ? target : 1 - target;
    }
  }

  // Separable vertical pass
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let hit = false;
      for (let yy = y0; yy <= y1; yy++) {
        if (tmp[yy * w + x] === target) {
          hit = true;
          break;
        }
      }
      out[y * w + x] = hit ? target : 1 - target;
    }
  }
  return out;
}

function convexHull(points: Pt2D[]): Pt2D[] {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: Pt2D, a: Pt2D, b: Pt2D) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: Pt2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Pt2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function quadArea(a: Pt2D, b: Pt2D, c: Pt2D, d: Pt2D): number {
  return (
    Math.abs(
      a.x * b.y -
        a.y * b.x +
        (b.x * c.y - b.y * c.x) +
        (c.x * d.y - c.y * d.x) +
        (d.x * a.y - d.y * a.x)
    ) / 2
  );
}

function reduceHullToQuad(hull: Pt2D[]): [Pt2D, Pt2D, Pt2D, Pt2D] | null {
  if (hull.length < 4) return null;
  let poly = [...hull];

  // Collapse tiny collinear/noisy vertices first until <= 16 vertices remain
  while (poly.length > 16) {
    let minArea = Infinity;
    let minIdx = 0;
    const len = poly.length;
    for (let i = 0; i < len; i++) {
      const prev = poly[(i - 1 + len) % len];
      const curr = poly[i];
      const next = poly[(i + 1) % len];
      const triArea = Math.abs(
        (prev.x * (curr.y - next.y) + curr.x * (next.y - prev.y) + next.x * (prev.y - curr.y)) / 2
      );
      if (triArea < minArea) {
        minArea = triArea;
        minIdx = i;
      }
    }
    poly.splice(minIdx, 1);
  }

  // Exact maximum-area inscribed 4-gon over the convex hull
  const m = poly.length;
  let bestArea = -1;
  let best: [Pt2D, Pt2D, Pt2D, Pt2D] | null = null;
  for (let i = 0; i < m - 3; i++) {
    for (let j = i + 1; j < m - 2; j++) {
      for (let k = j + 1; k < m - 1; k++) {
        for (let l = k + 1; l < m; l++) {
          const area = quadArea(poly[i], poly[j], poly[k], poly[l]);
          if (area > bestArea) {
            bestArea = area;
            best = [poly[i], poly[j], poly[k], poly[l]];
          }
        }
      }
    }
  }
  return best;
}

/**
 * Pure pixel-buffer automatic document 4-corner detection.
 * Works best when paper sheet / receipt contrasts with table/background; returns null when uncertain.
 */
export function detectDocumentQuadFromPixels(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): ScanQuad | null {
  const n = w * h;
  if (w < 24 || h < 24 || rgba.length < n * 4) return null;

  // 1. Grayscale luminance + light 3x3 smoothing to suppress desk texture
  const lum = new Uint8Array(n);
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) {
    const off = i * 4;
    lum[i] = Math.round(0.299 * rgba[off] + 0.587 * rgba[off + 1] + 0.114 * rgba[off + 2]);
  }
  const smooth = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(w - 1, x + 1);
      let sum = 0;
      let cnt = 0;
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          sum += lum[yy * w + xx];
          cnt++;
        }
      }
      const val = Math.round(sum / cnt);
      smooth[y * w + x] = val;
      hist[val]++;
    }
  }

  // 2. Otsu threshold + separation quality check
  let totalSum = 0;
  for (let t = 0; t < 256; t++) totalSum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestThresh = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      bestThresh = t;
    }
  }

  let fgMean = 0;
  let bgMean = 0;
  let fgCnt = 0;
  let bgCnt = 0;
  for (let t = 0; t < 256; t++) {
    if (t >= bestThresh) {
      fgMean += t * hist[t];
      fgCnt += hist[t];
    } else {
      bgMean += t * hist[t];
      bgCnt += hist[t];
    }
  }
  if (fgCnt === 0 || bgCnt === 0) return null;
  if (fgMean / fgCnt - bgMean / bgCnt < 22) {
    return null;
  }

  // 3. Binary mask + closing to bridge printed text inside the document
  let mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    mask[i] = smooth[i] >= bestThresh ? 1 : 0;
  }
  mask = morphPass(mask, w, h, true, 2);
  mask = morphPass(mask, w, h, false, 2);

  // 4. Largest 4-connected foreground component (BFS)
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let bestCompCount = 0;
  let bestCompPixels: number[] = [];

  for (let start = 0; start < n; start++) {
    if (mask[start] !== 1 || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    const pixels: number[] = [];

    while (head < tail) {
      const idx = queue[head++];
      pixels.push(idx);
      const x = idx % w;
      const y = (idx - x) / w;

      if (x > 0 && mask[idx - 1] === 1 && !visited[idx - 1]) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (x < w - 1 && mask[idx + 1] === 1 && !visited[idx + 1]) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && mask[idx - w] === 1 && !visited[idx - w]) {
        visited[idx - w] = 1;
        queue[tail++] = idx - w;
      }
      if (y < h - 1 && mask[idx + w] === 1 && !visited[idx + w]) {
        visited[idx + w] = 1;
        queue[tail++] = idx + w;
      }
    }

    if (pixels.length > bestCompCount) {
      bestCompCount = pixels.length;
      bestCompPixels = pixels;
    }
  }

  if (bestCompCount < n * 0.12 || bestCompCount > n * 0.94) {
    return null;
  }

  // 5. Collect boundary pixels -> Convex Hull -> best 4 corners
  const inBest = new Uint8Array(n);
  for (const idx of bestCompPixels) inBest[idx] = 1;
  const boundary: Pt2D[] = [];
  for (const idx of bestCompPixels) {
    const x = idx % w;
    const y = (idx - x) / w;
    const isEdge =
      x === 0 ||
      x === w - 1 ||
      y === 0 ||
      y === h - 1 ||
      !inBest[idx - 1] ||
      !inBest[idx + 1] ||
      !inBest[idx - w] ||
      !inBest[idx + w];
    if (isEdge) boundary.push({ x, y });
  }

  const hull = convexHull(boundary);
  const quad = reduceHullToQuad(hull);
  if (!quad) return null;

  const areaFrac = quadArea(quad[0], quad[1], quad[2], quad[3]) / n;
  if (areaFrac < 0.12 || areaFrac > 0.96) return null;

  // Canonical clockwise ordering starting from Top-Left
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
  const clockwise = [...quad].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx)
  );
  let tlIdx = 0;
  let bestTlScore = Infinity;
  for (let i = 0; i < 4; i++) {
    const score = clockwise[i].x / w + clockwise[i].y / h;
    if (score < bestTlScore) {
      bestTlScore = score;
      tlIdx = i;
    }
  }
  const ordered = [
    clockwise[tlIdx],
    clockwise[(tlIdx + 1) % 4],
    clockwise[(tlIdx + 2) % 4],
    clockwise[(tlIdx + 3) % 4]
  ];

  const minEdge = Math.min(w, h) * 0.12;
  for (let i = 0; i < 4; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % 4];
    if (Math.hypot(b.x - a.x, b.y - a.y) < minEdge) {
      return null;
    }
  }

  return [
    { x: clamp01(ordered[0].x / Math.max(1, w - 1)), y: clamp01(ordered[0].y / Math.max(1, h - 1)) },
    { x: clamp01(ordered[1].x / Math.max(1, w - 1)), y: clamp01(ordered[1].y / Math.max(1, h - 1)) },
    { x: clamp01(ordered[2].x / Math.max(1, w - 1)), y: clamp01(ordered[2].y / Math.max(1, h - 1)) },
    { x: clamp01(ordered[3].x / Math.max(1, w - 1)), y: clamp01(ordered[3].y / Math.max(1, h - 1)) }
  ];
}

export function detectDocumentQuadFromCanvas(
  source: HTMLCanvasElement,
  rotationDeg: 0 | 90 | 180 | 270 = 0
): ScanQuad | null {
  const oriented = getOrientedSourceCanvas(source, rotationDeg);
  const { width, height } = clampDimensions(oriented.width, oriented.height, 240);
  if (width < 24 || height < 24) {
    if (oriented !== source) releaseScanCanvas(oriented);
    return null;
  }
  const tmp = document.createElement('canvas');
  tmp.width = width;
  tmp.height = height;
  const ctx = tmp.getContext('2d');
  if (!ctx) {
    releaseScanCanvas(tmp);
    if (oriented !== source) releaseScanCanvas(oriented);
    return null;
  }
  ctx.drawImage(oriented, 0, 0, width, height);
  const imgData = ctx.getImageData(0, 0, width, height);
  releaseScanCanvas(tmp);
  if (oriented !== source) {
    releaseScanCanvas(oriented);
  }
  return detectDocumentQuadFromPixels(imgData.data, width, height);
}
