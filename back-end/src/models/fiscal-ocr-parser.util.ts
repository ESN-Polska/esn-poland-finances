import {
  PositionedSegment,
  SimpleOcrToken,
  buildOrderedSegments,
  extractOcrAmount,
  extractOcrIsoDate,
  parseOcrLocaleNumber
} from './ocr-field-parser.util';

export interface ParsedFiscalDailyEntry {
  reportNumber: string;
  printDate?: string;
  saleDate?: string;
  saleEndDate?: string;
  grossAmount?: number;
  vatAmount?: number;
  netAmount?: number;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface ExtractedFiscalReportResult {
  reportKind: 'MONTHLY' | 'DAILY' | 'UNKNOWN';
  periodYear?: number;
  periodMonth?: number;
  numberRangeFrom?: string;
  numberRangeTo?: string;
  dailyEntries: ParsedFiscalDailyEntry[];
  summary?: {
    grossAmount?: number;
    vatAmount?: number;
    netAmount?: number;
  };
  warnings: string[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Normalizes a fiscal report number for deduplication/matching ("0059" -> "59").
 */
export function normalizeFiscalReportNumberKey(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const stripped = s.replace(/^0+(?=\d)/, '');
  return stripped.toLowerCase();
}

/**
 * Extracts a date from fiscal printer OCR text, including faded thermal receipts
 * where hyphens/dots degraded into spaces (e.g. "27 03 2026 16 38").
 */
export function extractFiscalIsoDate(raw: string | undefined): string | null {
  return extractOcrIsoDate(raw, { allowSpaceSeparator: true });
}

/**
 * Parses a decimal monetary amount from thermal-printer OCR text.
 * Supports standard decimals ("29747.97", "1 234,56") as well as faded thermal
 * receipts where the decimal dot disappeared into whitespace ("203 25" -> 203.25, "46 75" -> 46.75).
 */
export function parseThermalDecimalAmount(raw: string | undefined): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;

  // Reject percentage rates like "23.00%" so PTU rate tables never leak into monetary amounts
  if (/%/.test(s) && !/(?:PLN|z[łl])/i.test(s)) {
    return null;
  }

  // Standard explicit separator first when comma or dot is present
  const explicitMatch = s.match(/[-+]?\d[\d\s\u00a0]*[.,]\d{1,2}\b/);
  if (explicitMatch) {
    const parsed = parseOcrLocaleNumber(explicitMatch[0]);
    if (parsed !== undefined) return parsed;
  }

  // Thermal receipt space-separated decimal: trailing exact 2 digits separated by spaces (no dot/comma)
  const spaceDecMatch = s.match(/([-+]?\d[\d\s\u00a0]*)\s+(\d{2})(?:\s*(?:PLN|z[łl]))?\b/i);
  if (spaceDecMatch && !/[.,]/.test(spaceDecMatch[0])) {
    const intPart = spaceDecMatch[1].replace(/[\s\u00a0]+/g, '');
    const decPart = spaceDecMatch[2];
    const parsed = Number(`${intPart}.${decPart}`);
    if (Number.isFinite(parsed)) {
      return round2(parsed);
    }
  }

  return extractOcrAmount(s);
}

interface VisualRow {
  page: number;
  rowIndex: number;
  top: number;
  segments: PositionedSegment[];
  fullText: string;
}

function buildVisualRows(segments: PositionedSegment[]): VisualRow[] {
  const byRowKey = new Map<string, VisualRow>();
  for (const seg of segments) {
    const key = `${seg.page}:${seg.rowIndex}`;
    let row = byRowKey.get(key);
    if (!row) {
      row = {
        page: seg.page,
        rowIndex: seg.rowIndex,
        top: seg.top,
        segments: [],
        fullText: ''
      };
      byRowKey.set(key, row);
    }
    row.segments.push(seg);
    row.top = Math.min(row.top, seg.top);
  }

  const rows = Array.from(byRowKey.values()).sort((a, b) => a.page - b.page || a.rowIndex - b.rowIndex);
  for (const row of rows) {
    row.segments.sort((a, b) => a.left - b.left);
    row.fullText = row.segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
  }
  return rows;
}

const AMOUNT_ONLY_SEGMENT_RE = /^(?:(?:PLN|z[łl])\s*)?[-+]?\d[\d\s\u00a0.,]*(?:\s*(?:PLN|z[łl]))?$/i;
const HEADER_SKIP_DATE_LINE_RE = /stawk[ia]\s+p[ti1l]u|obejmuje\s+daty|zakres\s+(?:dat|czasu)/i;

interface MutableTotalsBucket {
  netByRate: Partial<Record<'A' | 'B' | 'C' | 'D' | 'E', number>>;
  vatByRate: Partial<Record<'A' | 'B' | 'C' | 'D', number>>;
  sumaPtu?: number;
  grossAmount?: number;
  netFallback?: number;
}

function createTotalsBucket(): MutableTotalsBucket {
  return { netByRate: {}, vatByRate: {} };
}

function resolveRowRightAmount(rows: VisualRow[], idx: number): number | null {
  const row = rows[idx];
  // 1. Check rightmost segment / tail number on the same visual row first
  const tailMatch = row.fullText.match(
    /([-+]?\d[\d\s\u00a0]*(?:[.,]\d{2}|\s+\d{2}))(?:\s*(?:PLN|z[łl]))?\s*$/i
  );
  if (tailMatch) {
    const val = parseThermalDecimalAmount(tailMatch[1]);
    if (val !== null) return val;
  }

  for (let s = row.segments.length - 1; s >= 0; s--) {
    const seg = row.segments[s];
    if (AMOUNT_ONLY_SEGMENT_RE.test(seg.text)) {
      const val = parseThermalDecimalAmount(seg.text);
      if (val !== null) return val;
    }
  }

  // 2. Skewed camera fallback: check immediate neighbor row (+1 / -1) right column within tight vertical band
  const labelLeft = row.segments[0]?.left ?? 0;
  for (const offset of [1, -1]) {
    const neighbor = rows[idx + offset];
    if (!neighbor || neighbor.page !== row.page) continue;
    if (Math.abs(neighbor.top - row.top) > 0.018) continue;
    for (let s = neighbor.segments.length - 1; s >= 0; s--) {
      const seg = neighbor.segments[s];
      if (seg.left <= labelLeft + 0.15) continue;
      if (AMOUNT_ONLY_SEGMENT_RE.test(seg.text)) {
        const val = parseThermalDecimalAmount(seg.text);
        if (val !== null) return val;
      }
    }
  }

  return null;
}

function resolveRowRightDate(rows: VisualRow[], idx: number): string | null {
  const direct = extractFiscalIsoDate(rows[idx].fullText);
  if (direct) return direct;
  const labelLeft = rows[idx].segments[0]?.left ?? 0;
  for (const offset of [1, -1]) {
    const neighbor = rows[idx + offset];
    if (!neighbor || neighbor.page !== rows[idx].page) continue;
    if (Math.abs(neighbor.top - rows[idx].top) > 0.018) continue;
    if (HEADER_SKIP_DATE_LINE_RE.test(neighbor.fullText)) continue;
    for (let s = neighbor.segments.length - 1; s >= 0; s--) {
      const seg = neighbor.segments[s];
      if (seg.left <= labelLeft + 0.12) continue;
      const d = extractFiscalIsoDate(seg.text);
      if (d) return d;
    }
  }
  return null;
}

function resolveRowRightReportNumber(rows: VisualRow[], idx: number): string | null {
  const row = rows[idx];
  const inline = row.fullText.match(
    /(?:nr\.?\s*raportu|raport(?:\s+dobowy)?\s*nr\.?)\s*[:.;#-]?\s*([0-9]{1,6})\b/i
  );
  if (inline) return inline[1];

  const isBareLabel = /(?:nr\.?\s*raportu|raport(?:\s+dobowy)?\s*nr\.?)\s*[:.;#-]?\s*$/i.test(row.fullText);
  if (!isBareLabel) return null;

  const labelLeft = row.segments[0]?.left ?? 0;
  for (const offset of [1, -1]) {
    const neighbor = rows[idx + offset];
    if (!neighbor || neighbor.page !== row.page) continue;
    if (Math.abs(neighbor.top - row.top) > 0.018) continue;
    for (let s = neighbor.segments.length - 1; s >= 0; s--) {
      const seg = neighbor.segments[s];
      if (seg.left <= labelLeft + 0.12) continue;
      const numMatch = seg.text.trim().match(/^([0-9]{1,6})$/);
      if (numMatch) return numMatch[1];
    }
  }
  return null;
}
function applyRowToTotalsBucket(bucket: MutableTotalsBucket, rows: VisualRow[], idx: number): boolean {
  const text = rows[idx].fullText;
  if (!text) return false;

  // Skip PTU percentage rate definition rows ("PTU A 23.00%", "*PTU D 0.00%")
  if (/^[*.\s]*p[ti1l]u\s+[ABCD]\b/i.test(text) && !/kwota|suma/i.test(text)) {
    return false;
  }

  // Sprzedaż netto w stawce A/B/C/D (tolerates thermal typos: "nello", "slawce", "st.")
  const netRateMatch = text.match(/sprzeda[zż2]\s+ne[tłl]{2}o\s+(?:w\s+)?(?:s[tl]awce|st\.?)\s*([ABCD])\b/i);
  if (netRateMatch) {
    const amt = resolveRowRightAmount(rows, idx);
    if (amt !== null) {
      const rateKey = netRateMatch[1].toUpperCase() as 'A' | 'B' | 'C' | 'D';
      bucket.netByRate[rateKey] = amt;
      return true;
    }
  }

  // Sprzedaż zwolniona E
  if (/sprzeda[zż2]\s+zwoln[il]on[ao](?:\s+E)?\b/i.test(text)) {
    const amt = resolveRowRightAmount(rows, idx);
    if (amt !== null) {
      bucket.netByRate.E = amt;
      return true;
    }
  }

  // Generic net fallback ("Razem netto", "Sprzedaż opodatkowana netto")
  if (
    bucket.netFallback === undefined &&
    /(?:razem\s+ne[tłl]{2}o|sprzeda[zż2]\s+ne[tłl]{2}o\s*(?:razem|og[oó][łl]em)?)\b/i.test(text) &&
    !/stawce/i.test(text)
  ) {
    const amt = resolveRowRightAmount(rows, idx);
    if (amt !== null) {
      bucket.netFallback = amt;
      return true;
    }
  }

  // Kwota PTU A/B/C/D (tolerates "*Kwota PTU A", "Kuota PIU A")
  const ptuRateMatch = text.match(/^[*.\s]*[k][uw]o[tl]a\s+(?:p[ti1l]u|vat)\s*([ABCD])\b/i);
  if (ptuRateMatch) {
    const amt = resolveRowRightAmount(rows, idx);
    if (amt !== null) {
      const rateKey = ptuRateMatch[1].toUpperCase() as 'A' | 'B' | 'C' | 'D';
      bucket.vatByRate[rateKey] = amt;
      return true;
    }
  }

  // SUMA PTU / SUMA VAT
  if (/(?:suma|razem|l[aą]czna\s+kwota)\s+(?:p[ti1l]u|vat)\b/i.test(text)) {
    const amt = resolveRowRightAmount(rows, idx);
    if (amt !== null) {
      bucket.sumaPtu = amt;
      return true;
    }
  }

  // Sprzedaż brutto / Kwota brutto / Łączna należność
  if (/(?:sprzeda[zż2]\s+bru[tłl]{2}o|[łl][aą]czna\s+(?:kwota|nale[zż]no[sś][cć])\s*(?:bru[tłl]{2}o)?|razem\s+bru[tłl]{2}o)\b/i.test(text)) {
    const amt = resolveRowRightAmount(rows, idx);
    if (amt !== null) {
      bucket.grossAmount = amt;
      return true;
    }
  }

  return false;
}

function finalizeTotalsBucket(bucket: MutableTotalsBucket): {
  grossAmount?: number;
  vatAmount?: number;
  netAmount?: number;
  arithmeticConsistent: boolean;
} {
  const netVals = Object.values(bucket.netByRate).filter((v): v is number => v !== undefined);
  const vatVals = Object.values(bucket.vatByRate).filter((v): v is number => v !== undefined);

  const netSum =
    netVals.length > 0 ? round2(netVals.reduce((s, v) => s + v, 0)) : bucket.netFallback;
  const vatRatesSum = vatVals.length > 0 ? round2(vatVals.reduce((s, v) => s + v, 0)) : undefined;

  let gross = bucket.grossAmount;
  let vat = bucket.sumaPtu ?? vatRatesSum;
  let net = netSum;

  // Cross-validate SUMA PTU vs sum of individual PTU rates against gross - net
  if (gross !== undefined && net !== undefined && bucket.sumaPtu !== undefined && vatRatesSum !== undefined) {
    const errSuma = Math.abs(net + bucket.sumaPtu - gross);
    const errRates = Math.abs(net + vatRatesSum - gross);
    if (errRates <= 0.05 && errSuma > 0.05) {
      vat = vatRatesSum;
    }
  }

  if (gross === undefined && net !== undefined && vat !== undefined) {
    gross = round2(net + vat);
  }
  if (vat === undefined && gross !== undefined && net !== undefined) {
    vat = round2(Math.max(0, gross - net));
  }
  if (net === undefined && gross !== undefined && vat !== undefined) {
    net = round2(gross - vat);
  }

  const arithmeticConsistent =
    gross !== undefined && vat !== undefined && net !== undefined
      ? Math.abs(net + vat - gross) <= 0.05
      : Boolean(gross !== undefined && vat !== undefined);

  return { grossAmount: gross, vatAmount: vat, netAmount: net, arithmeticConsistent };
}

function findStandaloneRightNumbers(
  rows: VisualRow[],
  startIdx: number,
  endIdx: number,
  minTop: number,
  maxTop: number
): Array<{ top: number; value: number }> {
  const nums: Array<{ top: number; value: number }> = [];
  for (let i = Math.max(0, startIdx - 1); i <= Math.min(rows.length - 1, endIdx + 1); i++) {
    const r = rows[i];
    for (const seg of r.segments) {
      if (seg.left < 0.45) continue;
      if (seg.top < minTop || seg.top > maxTop) continue;
      if (!AMOUNT_ONLY_SEGMENT_RE.test(seg.text)) continue;
      const val = parseThermalDecimalAmount(seg.text);
      if (val !== null) {
        nums.push({ top: seg.top, value: val });
      }
    }
  }
  return nums.sort((a, b) => a.top - b.top);
}

const FISCAL_METRIC_LABEL_RE =
  /(?:sprzeda[zż2]\s+ne[tłl]{2}o\s+(?:w\s+)?(?:s[tl]awce|st\.?)\s*[ABCD]\b|sprzeda[zż2]\s+zwoln[il]on[ao]|^[*.\s]*[k][uw]o[tl]a\s+(?:p[ti1l]u|vat)\s*[ABCD]\b|(?:suma|razem|l[aą]czna\s+kwota)\s+(?:p[ti1l]u|vat)\b|(?:sprzeda[zż2]\s+bru[tłl]{2}o|[łl][aą]czna\s+(?:kwota|nale[zż]no[sś][cć])\s*(?:bru[tłl]{2}o)?|razem\s+bru[tłl]{2}o)\b)/i;

function classifyMetricLabelRow(
  text: string
):
  | { kind: 'NET_RATE'; rate: 'A' | 'B' | 'C' | 'D' }
  | { kind: 'NET_EXEMPT' }
  | { kind: 'VAT_RATE'; rate: 'A' | 'B' | 'C' | 'D' }
  | { kind: 'SUMA_PTU' }
  | { kind: 'GROSS' }
  | null {
  if (/^\s*p[ti1l]u\s+[ABCD]\s+\d+[.,]\d{2}\s*%/i.test(text)) return null;
  const netRate = text.match(/sprzeda[zż2]\s+ne[tłl]{2}o\s+(?:w\s+)?(?:s[tl]awce|st\.?)\s*([ABCD])\b/i);
  if (netRate) return { kind: 'NET_RATE', rate: netRate[1].toUpperCase() as 'A' | 'B' | 'C' | 'D' };
  if (/sprzeda[zż2]\s+zwoln[il]on[ao](?:\s+E)?\b/i.test(text)) return { kind: 'NET_EXEMPT' };
  const ptuRate = text.match(/^[*.\s]*[k][uw]o[tl]a\s+(?:p[ti1l]u|vat)\s*([ABCD])\b/i);
  if (ptuRate) return { kind: 'VAT_RATE', rate: ptuRate[1].toUpperCase() as 'A' | 'B' | 'C' | 'D' };
  if (/(?:suma|razem|l[aą]czna\s+kwota)\s+(?:p[ti1l]u|vat)\b/i.test(text)) return { kind: 'SUMA_PTU' };
  if (/(?:sprzeda[zż2]\s+bru[tłl]{2}o|[łl][aą]czna\s+(?:kwota|nale[zż]no[sś][cć])\s*(?:bru[tłl]{2}o)?|razem\s+bru[tłl]{2}o)\b/i.test(text)) {
    return { kind: 'GROSS' };
  }
  return null;
}

/**
 * When a photo is slightly skewed, left labels and right values can drift apart vertically by ~1 row.
 * Aligns ordered metric labels in the block with ordered right-column amount tokens when initial parsing lacks consistency.
 */
function recoverSkewedBlockTotals(rows: VisualRow[], startIdx: number, endIdx: number): MutableTotalsBucket | null {
  const labelRows: Array<{ top: number; role: NonNullable<ReturnType<typeof classifyMetricLabelRow>> }> = [];
  for (let i = startIdx; i <= endIdx; i++) {
    const leftText = rows[i].segments
      .filter((s) => s.left < 0.55)
      .map((s) => s.text)
      .join(' ')
      .trim();
    const role = classifyMetricLabelRow(leftText || rows[i].fullText);
    if (role && FISCAL_METRIC_LABEL_RE.test(leftText || rows[i].fullText)) {
      labelRows.push({ top: rows[i].top, role });
    }
  }
  if (labelRows.length < 2) return null;

  const minTop = labelRows[0].top - 0.025;
  const maxTop = labelRows[labelRows.length - 1].top + 0.025;
  const rightNums = findStandaloneRightNumbers(rows, startIdx, endIdx, minTop, maxTop);
  if (rightNums.length !== labelRows.length) return null;

  const recovered = createTotalsBucket();
  labelRows.forEach((lbl, idx) => {
    const val = rightNums[idx].value;
    switch (lbl.role.kind) {
      case 'NET_RATE':
        recovered.netByRate[lbl.role.rate] = val;
        break;
      case 'NET_EXEMPT':
        recovered.netByRate.E = val;
        break;
      case 'VAT_RATE':
        recovered.vatByRate[lbl.role.rate] = val;
        break;
      case 'SUMA_PTU':
        recovered.sumaPtu = val;
        break;
      case 'GROSS':
        recovered.grossAmount = val;
        break;
    }
  });
  return recovered;
}

/**
 * Deterministic extractor for Polish fiscal cash-register printouts
 * (both monthly multi-block `RAPORT FISKALNY MIESIĘCZNY` and single daily `RAPORT FISKALNY DOBOWY`).
 */
export function extractFiscalReportsFromOcrTokens(
  tokens: SimpleOcrToken[],
  options?: { fallbackYear?: number }
): ExtractedFiscalReportResult {
  const warnings: string[] = [];
  const segments = buildOrderedSegments(tokens || []);
  const rows = buildVisualRows(segments);

  if (rows.length === 0) {
    return {
      reportKind: 'UNKNOWN',
      dailyEntries: [],
      warnings: ['NO_OCR_TEXT']
    };
  }

  let reportKind: 'MONTHLY' | 'DAILY' | 'UNKNOWN' = 'UNKNOWN';
  let periodYear: number | undefined;
  let periodMonth: number | undefined;
  let numberRangeFrom: string | undefined;
  let numberRangeTo: string | undefined;

  const summaryStartIdx = rows.findIndex((r) => /^\s*podsumowanie\b/i.test(r.fullText));
  const dailyScanLimit = summaryStartIdx >= 0 ? summaryStartIdx : rows.length;

  for (let i = 0; i < rows.length; i++) {
    const t = rows[i].fullText;
    if (/raport(?:\s+fiskalny)?\s+miesi[eę]czny|podsumowanie/i.test(t)) {
      reportKind = 'MONTHLY';
    } else if (reportKind === 'UNKNOWN' && /raport(?:\s+fiskalny)?\s+dobowy/i.test(t)) {
      reportKind = 'DAILY';
    }

    const periodMatch = t.match(/podany\s+za\s+miesi[aą]c\s*[:.#-]?\s*(0?[1-9]|1[0-2])[-./\s]+((?:19|20)\d{2})/i);
    if (periodMatch) {
      periodMonth = Number(periodMatch[1]);
      periodYear = Number(periodMatch[2]);
    }

    const rangeMatch = t.match(/(?:obejmuje\s+numery|zakres\s+nr\.?)\s*[:.#-]?\s*0*(\d{1,6})\s+0*(\d{1,6})/i);
    if (rangeMatch && !numberRangeFrom) {
      numberRangeFrom = rangeMatch[1];
      numberRangeTo = rangeMatch[2];
    }
  }

  interface MutableDailyBlock {
    startRowIdx: number;
    endRowIdx: number;
    reportNumber: string;
    printDate?: string;
    saleDate?: string;
    saleEndDate?: string;
    totals: MutableTotalsBucket;
  }

  const dailyBlocks: MutableDailyBlock[] = [];
  let activeBlock: MutableDailyBlock | null = null;
  let inEventsFooter = false;

  const findBlockPrintDate = (rowIdx: number): string | undefined => {
    const direct = extractFiscalIsoDate(rows[rowIdx].fullText);
    if (direct) return direct;

    // Skewed header or split date/number rows: check immediate neighbor rows not belonging to another header
    for (const offset of [-1, 1]) {
      const nb = rows[rowIdx + offset];
      if (!nb || nb.page !== rows[rowIdx].page) continue;
      if (Math.abs(nb.top - rows[rowIdx].top) > 0.022) continue;
      if (HEADER_SKIP_DATE_LINE_RE.test(nb.fullText)) continue;
      if (/rozpocz[eę]ci[ea]\s+sprzeda[zż]y|zako[nń]czeni[ea]\s+sprzeda[zż]y/i.test(nb.fullText)) continue;
      const d = extractFiscalIsoDate(nb.fullText);
      if (d) return d;
    }
    return undefined;
  };

  for (let i = 0; i < dailyScanLimit; i++) {
    const t = rows[i].fullText;

    // Detect start of a daily report block ("03-04-2026 19:35 Nr raportu: 0059", or standalone "Nr raportu: 0056")
    const resolvedReportNo = resolveRowRightReportNumber(rows, i);
    if (resolvedReportNo !== null) {
      if (activeBlock) {
        dailyBlocks.push(activeBlock);
      }
      inEventsFooter = false;
      activeBlock = {
        startRowIdx: i,
        endRowIdx: i,
        reportNumber: resolvedReportNo,
        printDate: findBlockPrintDate(i),
        totals: createTotalsBucket()
      };
      continue;
    }

    if (!activeBlock) {
      // Single standalone Z-report without "Nr raportu:" label above amounts
      if (reportKind === 'DAILY' && /(?:rozpocz[eę]ci[ea]\s+sprzeda[zż]y|sprzeda[zż2]\s+ne[tłl]{2}o|sprzeda[zż2]\s+bru[tłl]{2}o)/i.test(t)) {
        inEventsFooter = false;
        activeBlock = {
          startRowIdx: i,
          endRowIdx: i,
          reportNumber: '',
          totals: createTotalsBucket()
        };
      } else {
        continue;
      }
    }

    // ZDARZENIA section marks the bottom footer of a daily Z-report; sales totals are already finished above it,
    // and the footer holds "#1 KO  DD-MM-YYYY HH:MM" with the true print timestamp.
    if (/^\s*(?:zdarzen[il1]a|sytuacje\s+awaryjne)\b/i.test(t)) {
      inEventsFooter = true;
      continue;
    }

    if (inEventsFooter) {
      if (!activeBlock.printDate) {
        const footerDate = extractFiscalIsoDate(t);
        if (footerDate) {
          activeBlock.printDate = footerDate;
        }
      }
      continue;
    }

    activeBlock.endRowIdx = i;

    if (/rozpocz[eę]ci[ea]\s+sprzeda[zż]y/i.test(t)) {
      const sd = resolveRowRightDate(rows, i);
      if (sd) activeBlock.saleDate = sd;
      continue;
    }

    if (/zako[nń]czeni[ea]\s+sprzeda[zż]y/i.test(t)) {
      const ed = resolveRowRightDate(rows, i);
      if (ed) activeBlock.saleEndDate = ed;
      continue;
    }

    applyRowToTotalsBucket(activeBlock.totals, rows, i);
  }

  if (activeBlock) {
    dailyBlocks.push(activeBlock);
  }

  if (reportKind === 'UNKNOWN' && dailyBlocks.length > 0) {
    reportKind = dailyBlocks.length > 1 ? 'MONTHLY' : 'DAILY';
  }

  // Fallback year fill if year is missing on partial dates
  const fallbackYr = options?.fallbackYear && options.fallbackYear > 2000 ? options.fallbackYear : undefined;

  const dailyEntries: ParsedFiscalDailyEntry[] = dailyBlocks
    .map((blk): ParsedFiscalDailyEntry | null => {
      let finalized = finalizeTotalsBucket(blk.totals);
      if (!finalized.arithmeticConsistent) {
        const recovered = recoverSkewedBlockTotals(rows, blk.startRowIdx, blk.endRowIdx);
        if (recovered) {
          const cand = finalizeTotalsBucket(recovered);
          if (cand.arithmeticConsistent && cand.grossAmount !== undefined) {
            finalized = cand;
          }
        }
      }
      if (finalized.grossAmount === undefined && finalized.vatAmount === undefined && !blk.reportNumber) {
        return null;
      }

      const printDate = blk.printDate;
      const saleDate = blk.saleDate || printDate || (fallbackYr && periodMonth ? `${fallbackYr}-${String(periodMonth).padStart(2, '0')}-01` : undefined);

      let confidence: 'HIGH' | 'MEDIUM' | 'LOW' = 'MEDIUM';
      if (finalized.grossAmount !== undefined && finalized.vatAmount !== undefined && blk.reportNumber && finalized.arithmeticConsistent) {
        confidence = 'HIGH';
      } else if (finalized.grossAmount === undefined || !finalized.arithmeticConsistent) {
        confidence = 'LOW';
      }

      return {
        reportNumber: blk.reportNumber,
        ...(printDate ? { printDate } : {}),
        ...(saleDate ? { saleDate } : {}),
        ...(blk.saleEndDate ? { saleEndDate: blk.saleEndDate } : {}),
        ...(finalized.grossAmount !== undefined ? { grossAmount: finalized.grossAmount } : {}),
        ...(finalized.vatAmount !== undefined ? { vatAmount: finalized.vatAmount } : {}),
        ...(finalized.netAmount !== undefined ? { netAmount: finalized.netAmount } : {}),
        confidence
      };
    })
    .filter((e): e is ParsedFiscalDailyEntry => Boolean(e));

  // Extract first PODSUMOWANIE totals block (stops before second ZDARZENIA / duplicated Waluta PLN section)
  let summary: ExtractedFiscalReportResult['summary'];
  if (summaryStartIdx >= 0) {
    const summaryBucket = createTotalsBucket();
    let seenWalutaInSummary = false;
    for (let i = summaryStartIdx + 1; i < rows.length; i++) {
      const t = rows[i].fullText;
      if (/^\s*zdarzenia\b/i.test(t)) break;
      if (/^\s*waluta\s+pln\b/i.test(t)) {
        if (seenWalutaInSummary) break;
        seenWalutaInSummary = true;
        continue;
      }
      applyRowToTotalsBucket(summaryBucket, rows, i);
    }
    const finSum = finalizeTotalsBucket(summaryBucket);
    if (finSum.grossAmount !== undefined || finSum.vatAmount !== undefined || finSum.netAmount !== undefined) {
      summary = {
        ...(finSum.grossAmount !== undefined ? { grossAmount: finSum.grossAmount } : {}),
        ...(finSum.vatAmount !== undefined ? { vatAmount: finSum.vatAmount } : {}),
        ...(finSum.netAmount !== undefined ? { netAmount: finSum.netAmount } : {})
      };
    }
  }

  if (dailyEntries.length === 0) {
    warnings.push('NO_DAILY_ENTRIES_DETECTED');
  } else if (summary?.grossAmount !== undefined) {
    const sumDailyGross = round2(dailyEntries.reduce((s, d) => s + (d.grossAmount || 0), 0));
    if (Math.abs(sumDailyGross - summary.grossAmount) > 0.05) {
      warnings.push('SUMMARY_MISMATCH');
    }
  }

  return {
    reportKind,
    ...(periodYear ? { periodYear } : {}),
    ...(periodMonth ? { periodMonth } : {}),
    ...(numberRangeFrom ? { numberRangeFrom } : {}),
    ...(numberRangeTo ? { numberRangeTo } : {}),
    dailyEntries,
    ...(summary ? { summary } : {}),
    warnings
  };
}
