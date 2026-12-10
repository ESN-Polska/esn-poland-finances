export type ScanPdfPageFormat = 'AUTO' | 'A4';

export interface ScanPdfPageInput {
  jpegBytes: Uint8Array;
  width: number;
  height: number;
}

const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;

export function computePdfPageLayout(
  imgWidth: number,
  imgHeight: number,
  pageFormat: ScanPdfPageFormat = 'AUTO'
): { pageWidth: number; pageHeight: number; drawX: number; drawY: number; drawW: number; drawH: number } {
  const w = Math.max(1, imgWidth);
  const h = Math.max(1, imgHeight);
  const isLandscape = w > h;

  // Long fiscal receipts keep proportional full-width height so they remain sharp without tiny margins
  if (pageFormat === 'AUTO' && h / w > 1.85) {
    const pageWidth = A4_SHORT_PT;
    const pageHeight = Math.round((h / w) * A4_SHORT_PT * 100) / 100;
    return {
      pageWidth,
      pageHeight,
      drawX: 0,
      drawY: 0,
      drawW: pageWidth,
      drawH: pageHeight
    };
  }

  const pageWidth = isLandscape ? A4_LONG_PT : A4_SHORT_PT;
  const pageHeight = isLandscape ? A4_SHORT_PT : A4_LONG_PT;
  const scale = Math.min(pageWidth / w, pageHeight / h);
  const drawW = Math.round(w * scale * 100) / 100;
  const drawH = Math.round(h * scale * 100) / 100;
  const drawX = Math.round(((pageWidth - drawW) / 2) * 100) / 100;
  const drawY = Math.round(((pageHeight - drawH) / 2) * 100) / 100;

  return { pageWidth, pageHeight, drawX, drawY, drawW, drawH };
}

export async function buildPdfFromScanPages(
  pages: ScanPdfPageInput[],
  filename: string,
  pageFormat: ScanPdfPageFormat = 'AUTO'
): Promise<File> {
  if (!pages || pages.length === 0) {
    throw new Error('At least one scan page is required');
  }
  const { PDFDocument } = await import('pdf-lib');
  const pdfDoc = await PDFDocument.create();

  for (const p of pages) {
    const jpg = await pdfDoc.embedJpg(p.jpegBytes);
    const dims = computePdfPageLayout(jpg.width || p.width, jpg.height || p.height, pageFormat);
    const page = pdfDoc.addPage([dims.pageWidth, dims.pageHeight]);
    page.drawImage(jpg, {
      x: dims.drawX,
      y: dims.drawY,
      width: dims.drawW,
      height: dims.drawH
    });
  }

  const pdfBytes = await pdfDoc.save();
  const cleanName = ensurePdfFilename(filename);
  return new File([new Uint8Array(pdfBytes)], cleanName, { type: 'application/pdf' });
}

export function ensurePdfFilename(raw: string): string {
  const trimmed = (raw || '').trim().replace(/[\\/:*?"<>|]/g, '_');
  const base = trimmed || `skan_${new Date().toISOString().substring(0, 10)}`;
  return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
}
