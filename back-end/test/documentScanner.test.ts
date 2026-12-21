import test from 'node:test';
import * as assert from 'node:assert/strict';

// Loaded via require so back-end TS 5.9 typecheck does not fail on front-end TS 5.1 Uint8Array variance
const {
  computeTargetDimensions,
  createDefaultScanQuad,
  detectDocumentQuadFromPixels,
  isValidConvexScanQuad,
  rotateQuadClockwise,
  solveHomographyInverse,
  warpPixelBuffer
} = require('../../front-end/src/app/tabs/finances/utils/document-scan-image.util') as Record<string, any>;
import {
  buildPdfFromScanPages,
  computePdfPageLayout,
  ensurePdfFilename
} from '../../front-end/src/app/tabs/finances/utils/document-scan-pdf.util';

// Minimal valid 1x1 JPEG image bytes for pdf-lib embedJpg testing
const TINY_1X1_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03,
  0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05, 0x0a, 0x07,
  0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10, 0x0d,
  0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f,
  0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x10, 0x00, 0x02, 0x01, 0x03,
  0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00,
  0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32,
  0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
  0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35,
  0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55,
  0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75,
  0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94,
  0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2,
  0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9,
  0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6,
  0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xda,
  0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xfb, 0xd5, 0xdb, 0x20, 0xa8, 0xf1, 0x45, 0x00,
  0x14, 0x50, 0x01, 0xff, 0xd9
]);

test('solveHomographyInverse accurately maps all 4 destination corners to source quadrilateral', () => {
  const srcQuad = [
    { x: 40, y: 20 },
    { x: 240, y: 50 },
    { x: 260, y: 310 },
    { x: 20, y: 290 }
  ] as [any, any, any, any];
  const dstW = 200;
  const dstH = 270;
  const H = solveHomographyInverse(srcQuad, dstW, dstH);

  const project = (x: number, y: number) => {
    const denom = H[6] * x + H[7] * y + 1;
    return {
      u: (H[0] * x + H[1] * y + H[2]) / denom,
      v: (H[3] * x + H[4] * y + H[5]) / denom
    };
  };

  const corners = [
    project(0, 0),
    project(dstW, 0),
    project(dstW, dstH),
    project(0, dstH)
  ];
  corners.forEach((pt, idx) => {
    assert.ok(Math.abs(pt.u - srcQuad[idx].x) < 1e-6);
    assert.ok(Math.abs(pt.v - srcQuad[idx].y) < 1e-6);
  });
});

test('rotateQuadClockwise returns exact original quad after 4 90-degree rotations', () => {
  const q0 = createDefaultScanQuad(0.08);
  q0[0] = { x: 0.12, y: 0.18 };
  let q = q0;
  for (let i = 0; i < 4; i++) {
    q = rotateQuadClockwise(q);
  }
  q.forEach((pt, idx) => {
    assert.ok(Math.abs(pt.x - q0[idx].x) < 1e-9);
    assert.ok(Math.abs(pt.y - q0[idx].y) < 1e-9);
  });
});

test('computeTargetDimensions clamps oversized long side while preserving aspect ratio', () => {
  const dims = computeTargetDimensions(
    [
      { x: 0, y: 0 },
      { x: 3000, y: 0 },
      { x: 3000, y: 1500 },
      { x: 0, y: 1500 }
    ],
    2000
  );
  assert.equal(dims.width, 2000);
  assert.equal(dims.height, 1000);
});

test('warpPixelBuffer straightens cropped region and BW filter isolates dark text on gray background', () => {
  const srcW = 80;
  const srcH = 80;
  const src = new Uint8ClampedArray(srcW * srcH * 4);
  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      const i = (y * srcW + x) * 4;
      const inInnerPaper = x >= 20 && x < 60 && y >= 20 && y < 60;
      const isDarkStroke = inInnerPaper && x >= 38 && x <= 41 && y >= 32 && y <= 48;
      const v = isDarkStroke ? 20 : inInnerPaper ? 185 : 60;
      src[i] = v;
      src[i + 1] = v;
      src[i + 2] = v;
      src[i + 3] = 255;
    }
  }

  const outBw = warpPixelBuffer(
    src,
    srcW,
    srcH,
    [
      { x: 20, y: 20 },
      { x: 59, y: 20 },
      { x: 59, y: 59 },
      { x: 20, y: 59 }
    ],
    40,
    40,
    'BW'
  );

  // Paper pixel should whiten to 255 while dark stroke pixel remains dark
  const bgIdx = (4 * 40 + 4) * 4;
  const inkIdx = (20 * 40 + 20) * 4;
  assert.equal(outBw[bgIdx], 255);
  assert.ok(outBw[inkIdx] < 60);
});

test('computePdfPageLayout & buildPdfFromScanPages generate valid multi-page PDF files', async () => {
  const receiptLayout = computePdfPageLayout(600, 1800, 'AUTO');
  assert.equal(Math.round(receiptLayout.pageWidth), 595);
  assert.ok(receiptLayout.pageHeight > 1700);

  const a4Forced = computePdfPageLayout(600, 1800, 'A4');
  assert.equal(Math.round(a4Forced.pageHeight), 842);

  assert.equal(ensurePdfFilename('raport/01:2026'), 'raport_01_2026.pdf');

  const pdfFile = await buildPdfFromScanPages(
    [
      { jpegBytes: TINY_1X1_JPEG, width: 1, height: 1 },
      { jpegBytes: TINY_1X1_JPEG, width: 1, height: 1 }
    ],
    'skan_testowy',
    'AUTO'
  );
  assert.equal(pdfFile.name, 'skan_testowy.pdf');
  assert.equal(pdfFile.type, 'application/pdf');
  const bytes = new Uint8Array(await pdfFile.arrayBuffer());
  const header = String.fromCharCode(...bytes.slice(0, 5));
  assert.equal(header, '%PDF-');
  assert.ok(bytes.length > 200);
});

test('detectDocumentQuadFromPixels automatically snaps to tilted white document on dark background and falls back on flat frame', () => {
  const w = 200;
  const h = 200;
  const trueCorners = [
    { x: 45, y: 28 },
    { x: 155, y: 38 },
    { x: 165, y: 168 },
    { x: 35, y: 156 }
  ] as const;

  const pointInQuad = (px: number, py: number) => {
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const xi = trueCorners[i].x, yi = trueCorners[i].y;
      const xj = trueCorners[j].x, yj = trueCorners[j].y;
      const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };

  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inDoc = pointInQuad(x, y);
      const isTextBand = inDoc && x > 60 && x < 140 && y % 18 < 4;
      const lum = isTextBand ? 35 : inDoc ? 235 : 55;
      rgba[i] = lum;
      rgba[i + 1] = lum;
      rgba[i + 2] = lum;
      rgba[i + 3] = 255;
    }
  }

  const detected = detectDocumentQuadFromPixels(rgba, w, h);
  assert.ok(detected, 'Expected 4 corners to be detected');
  trueCorners.forEach((tc, idx) => {
    const ex = tc.x / (w - 1);
    const ey = tc.y / (h - 1);
    assert.ok(Math.abs(detected![idx].x - ex) < 0.05, `corner ${idx} x mismatch: ${detected![idx].x} vs ${ex}`);
    assert.ok(Math.abs(detected![idx].y - ey) < 0.05, `corner ${idx} y mismatch: ${detected![idx].y} vs ${ey}`);
  });

  // Flat uniform image should return null cleanly
  const flat = new Uint8ClampedArray(w * h * 4).fill(220);
  for (let i = 3; i < flat.length; i += 4) flat[i] = 255;
  assert.equal(detectDocumentQuadFromPixels(flat, w, h), null);
});

test('isValidConvexScanQuad accepts convex quads and rejects self-intersecting, concave, or collapsed quads', () => {
  // Valid tilted trapezoid
  assert.equal(
    isValidConvexScanQuad([
      { x: 0.12, y: 0.1 },
      { x: 0.88, y: 0.14 },
      { x: 0.92, y: 0.9 },
      { x: 0.08, y: 0.86 }
    ]),
    true
  );

  // Self-intersecting bow-tie (TL swapped with TR)
  assert.equal(
    isValidConvexScanQuad([
      { x: 0.85, y: 0.1 },
      { x: 0.15, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 }
    ]),
    false
  );

  // Concave dart (BR pulled above diagonal)
  assert.equal(
    isValidConvexScanQuad([
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.4, y: 0.35 },
      { x: 0.1, y: 0.9 }
    ]),
    false
  );

  // Too small / nearly collapsed quad
  assert.equal(
    isValidConvexScanQuad([
      { x: 0.5, y: 0.5 },
      { x: 0.52, y: 0.5 },
      { x: 0.52, y: 0.52 },
      { x: 0.5, y: 0.52 }
    ]),
    false
  );
});
