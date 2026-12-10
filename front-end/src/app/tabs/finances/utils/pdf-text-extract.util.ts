import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf';
import { DocumentOcrToken } from '@models/accounting-document.model';

if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'assets/pdfjs/pdf.worker.min.js';
}

export interface LocalPdfTextExtractResult {
  tokens: DocumentOcrToken[];
  pageCount: number;
  totalDigitalChars: number;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

/**
 * Extracts normalized OCR-compatible text tokens directly from a digital PDF File
 * using pdf.js without rendering any canvases (typically completes in <80ms).
 * Returns null if the file cannot be parsed cleanly so callers can fall back to AWS Textract.
 */
export async function extractDigitalPdfTokensFromFile(
  file: File
): Promise<LocalPdfTextExtractResult | null> {
  let loadingTask: any;
  try {
    const arrayBuffer = await file.arrayBuffer();
    loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
    const pdfDoc = await loadingTask.promise;

    const tokens: DocumentOcrToken[] = [];
    let totalDigitalChars = 0;

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();

      for (const rawItem of textContent.items as any[]) {
        const text = typeof rawItem?.str === 'string' ? rawItem.str.trim() : '';
        if (!text) continue;
        totalDigitalChars += text.length;

        const tx = pdfjsLib.Util.transform(baseViewport.transform, rawItem.transform);
        const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(Number(rawItem.height)) || 12;
        const textWidth = Math.max(Number(rawItem.width) || 4, 6);

        const left = clampUnit(tx[4] / Math.max(baseViewport.width, 1));
        const top = clampUnit((tx[5] - fontHeight * 0.88) / Math.max(baseViewport.height, 1));
        const width = clampUnit(textWidth / Math.max(baseViewport.width, 1));
        const height = clampUnit((fontHeight * 1.15) / Math.max(baseViewport.height, 1));

        tokens.push({
          page: pageNum,
          text,
          kind: 'WORD',
          bbox: { left, top, width, height }
        });
      }
    }

    return {
      tokens,
      pageCount: pdfDoc.numPages || 1,
      totalDigitalChars
    };
  } catch {
    return null;
  } finally {
    if (loadingTask) {
      await loadingTask.destroy().catch(() => {});
    }
  }
}
