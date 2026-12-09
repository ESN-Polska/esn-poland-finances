import type * as ExcelJS from 'exceljs';
import {
  AnnualBudget,
  BudgetAmendment,
  BudgetAmendmentItem,
  BudgetLineItem,
  BudgetLineType,
  BudgetVersionSnapshot,
  CategorySection,
  DynamicBudgetCategory,
  DynamicBudgetGroup,
  RemovedPrevYearLineOverride,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { DateFormatOption, DEFAULT_DATE_FORMAT } from '@models/configurations.model';
import { formatDateOption } from '../../../../utils/date-utils';
import {
  DraftRemovedPrevYearCategory,
  DraftRemovedPrevYearGroup,
  DraftRemovedPrevYearLine,
  DraftRemovedPrevYearSection,
  computePrevYearRemovedDiff
} from './prev-year-diff.util';
import {
  AmendmentDraftExportOptions,
  BudgetExportLanguage,
  BudgetExportType,
  CurrentBankBalances,
  UnbudgetedCashFlowsSummary,
  buildPrevLinesMap,
  computeCurrentBankBalances,
  computeUnbudgetedCashFlows,
  findPrevLine,
  formatBudgetStatus,
  formatResolutionString,
  getLangText
} from './budget-export.util';

export interface BudgetXlsxExportOptions {
  /** Export only a single historical snapshot (e.g. from Budget History modal) */
  singleSnapshot?: boolean;
  /** Amendment linked to a single-snapshot export, if applicable */
  amendment?: BudgetAmendment;
  /** Preceding snapshot before `amendment`, used to locate removed lines accurately */
  previousSnapshot?: BudgetVersionSnapshot;
  /** Include dedicated unbudgeted cash flows tab in EXECUTION mode */
  includeUnbudgetedCashFlows?: boolean;
  /** Precomputed unbudgeted cash flows summary up to export cutoff date */
  unbudgetedCashFlows?: UnbudgetedCashFlowsSummary;
}

const EXCEL_FILL = {
  CATEGORY: 'FFD8D8D8',
  REV_SECTION: 'FFC2D69B',
  EXP_SECTION: 'FFFABF8F',
  TOP_GROUP: 'FF92CDDC',
  SUBGROUP: 'FFEFEFEF',
  RESULT: 'FF92CDDC',
  GRAND_TOTAL: 'FFC4BD97',
  BALANCE_HEADER: 'FF9FC5E8',
  BALANCE_ROW: 'FFCFE2F3',
  AM_ADD: 'FFD1FAE5',
  AM_MODIFY: 'FFFEF3C7',
  AM_RENAME: 'FFDBEAFE',
  AM_REMOVE: 'FFFEE2E2',
  HEADER_BG: 'FFF1F5F9'
} as const;

const FONT_COLOR = {
  DARK: 'FF0F172A',
  MUTED: 'FF475569',
  AM_ADD: 'FF065F46',
  AM_MODIFY: 'FF92400E',
  AM_RENAME: 'FF1E40AF',
  AM_REMOVE: 'FF991B1B'
} as const;

const BORDER_THIN = { style: 'thin' as const, color: { argb: 'FFCBD5E1' } };
const BORDER_MEDIUM = { style: 'medium' as const, color: { argb: 'FF94A3B8' } };

const STANDARD_PLN_FORMAT = '#,##0.00 "PLN";-#,##0.00 "PLN";"-" "PLN"';
const ACCOUNTING_PLN_FORMAT = '_(* #,##0.00_) "PLN"_);_(* (#,##0.00) "PLN"_);_(* "-"?? "PLN"_);_(@_)';
const SIGNED_STANDARD_PLN_FORMAT = '+#,##0.00 "PLN";-#,##0.00 "PLN";"-" "PLN"';
const SIGNED_ACCOUNTING_PLN_FORMAT = '+* #,##0.00 "PLN";(* #,##0.00) "PLN";* "-"?? "PLN"';
const PERCENT_FORMAT = '0.00%';
const EUR_FORMAT = '#,##0.00 "EUR";-#,##0.00 "EUR";"-" "EUR"';

const FORMULA_TOLERANCE = 0.01;

async function loadExcelJs(): Promise<typeof ExcelJS> {
  const mod: any = await import('exceljs');
  return mod?.Workbook ? mod : (mod?.default || mod);
}

const EXCEL_MAX_COLS = 16384;
const DEFAULT_SHEET_ROWS_PADDING = 1000;
const sheetExportBounds = new WeakMap<ExcelJS.Worksheet, { totalCols: number; lastRow: number }>();

/**
 * Sets explicit heights on all populated rows (`1..lastRow`) so setting `zeroHeight="1"`
 * on `<sheetFormatPr>` never collapses data rows (while keeping wrapped-text rows tall enough).
 */
function registerSheetBoundsAndRowHeights(ws: ExcelJS.Worksheet, totalCols: number, lastRow: number): void {
  for (let r = 1; r <= lastRow; r++) {
    const row = ws.getRow(r);
    if (row.height !== undefined) continue;
    let maxLines = 1;
    for (let c = 1; c <= totalCols; c++) {
      const cell = row.getCell(c);
      if (cell.isMerged && cell.master !== cell) continue;
      if (!cell.alignment?.wrapText) continue;
      const rawVal = cell.value;
      if (rawVal === null || rawVal === undefined || typeof rawVal === 'object') continue;
      const str = String(rawVal);
      if (!str) continue;
      const colWidth = ws.getColumn(c).width || 24;
      const usableChars = Math.max(10, Math.floor(colWidth) - 2);
      const lines = str
        .split(/\r?\n/)
        .reduce((acc, part) => acc + Math.max(1, Math.ceil(part.length / usableChars)), 0);
      if (lines > maxLines) maxLines = lines;
    }
    row.height = Math.max(20, Math.round(maxLines * 14.5 + 5.5));
  }
  sheetExportBounds.set(ws, { totalCols, lastRow });
}

/**
 * Writes the workbook buffer and hides all empty grid columns to the right of each table
 * (`totalCols + 1 .. XFD`) as well as all empty grid rows below the last table row.
 */
async function finalizeWorkbookBuffer(wb: ExcelJS.Workbook): Promise<ArrayBuffer> {
  const rawBuffer = await wb.xlsx.writeBuffer();
  const JSZipMod: any = await import('jszip');
  const JSZipCtor = JSZipMod?.loadAsync ? JSZipMod : JSZipMod?.default || JSZipMod;
  const zip = await JSZipCtor.loadAsync(rawBuffer);

  const sheets = wb.worksheets;
  for (let idx = 0; idx < sheets.length; idx++) {
    const ws = sheets[idx];
    const sheetPath = `xl/worksheets/sheet${idx + 1}.xml`;
    const file = zip.file(sheetPath);
    if (!file) continue;
    const bounds = sheetExportBounds.get(ws);
    if (!bounds) continue;

    let xml: string = await file.async('string');

    if (xml.includes('<sheetFormatPr ') && !xml.includes('zeroHeight=')) {
      xml = xml.replace('<sheetFormatPr ', '<sheetFormatPr zeroHeight="1" ');
    }

    const maxHiddenRow = Math.max(bounds.lastRow, DEFAULT_SHEET_ROWS_PADDING);
    if (bounds.lastRow < maxHiddenRow && xml.includes('</sheetData>')) {
      let extraRows = '';
      for (let r = bounds.lastRow + 1; r <= maxHiddenRow; r++) {
        extraRows += `<row r="${r}" hidden="1"/>`;
      }
      xml = xml.replace('</sheetData>', `${extraRows}</sheetData>`);
    }

    if (bounds.totalCols < EXCEL_MAX_COLS) {
      const hiddenColTag = `<col min="${bounds.totalCols + 1}" max="${EXCEL_MAX_COLS}" width="9" hidden="1" customWidth="1"/>`;
      if (xml.includes('</cols>')) {
        xml = xml.replace('</cols>', `${hiddenColTag}</cols>`);
      } else if (xml.includes('<sheetData>')) {
        xml = xml.replace('<sheetData>', `<cols>${hiddenColTag}</cols><sheetData>`);
      }
    }

    zip.file(sheetPath, xml);
  }

  return await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}

/**
 * Triggers a direct browser download for a generated `.xlsx` ArrayBuffer.
 */
export function downloadXlsxFile(buffer: ArrayBuffer, filename: string): void {
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function colLetter(colIdx1Based: number): string {
  let n = colIdx1Based - 1;
  let s = '';
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

/**
 * Sanitizes and deduplicates an Excel worksheet name (max 31 chars, no `\ / ? * [ ] :`).
 */
export function makeUniqueSheetName(rawName: string, usedNames: Set<string>): string {
  let base = String(rawName || 'Sheet')
    .replace(/[\\/?*[\]:]/g, '-')
    .replace(/^'+|'+$/g, '')
    .trim();
  if (!base) base = 'Sheet';
  base = base.slice(0, 31).trim() || 'Sheet';

  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const tag = ` (${suffix++})`;
    candidate = `${base.slice(0, Math.max(1, 31 - tag.length)).trim()}${tag}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Builds a minimal Excel `SUM(...)` formula string (without leading `=`) by grouping
 * contiguous row indices into `COLa:COLb` ranges so deep hierarchies never double-count.
 */
export function buildSumFormula(colChar: string, rows: number[]): string | undefined {
  if (!rows || rows.length === 0) return undefined;
  const sorted = Array.from(new Set(rows)).sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  const flush = () => {
    parts.push(start === prev ? `${colChar}${start}` : `${colChar}${start}:${colChar}${prev}`);
  };

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      flush();
      start = sorted[i];
      prev = sorted[i];
    }
  }
  flush();

  return `SUM(${parts.join(',')})`;
}

interface FormulaCheck {
  ref: string;
  formula: string;
  expected: number;
  evaluate: (values: Map<string, number>) => number;
}

/**
 * Tracks numeric cell values written to a worksheet and verifies all emitted formulas
 * before the workbook buffer is finalized.
 */
class WorksheetFormulaVerifier {
  private values = new Map<string, number>();
  private checks: FormulaCheck[] = [];

  constructor(private readonly sheetName: string) {}

  recordValue(colIdx: number, row: number, value: number): void {
    this.values.set(`${colLetter(colIdx)}${row}`, Number(value) || 0);
  }

  getValue(ref: string): number {
    return this.values.get(ref) ?? 0;
  }

  addSumCheck(colIdx: number, row: number, childRows: number[], expected: number, formula: string): void {
    const col = colLetter(colIdx);
    const ref = `${col}${row}`;
    this.recordValue(colIdx, row, expected);
    this.checks.push({
      ref,
      formula,
      expected,
      evaluate: (vals) => childRows.reduce((acc, r) => acc + (vals.get(`${col}${r}`) ?? 0), 0)
    });
  }

  addDiffCheck(colIdx: number, row: number, leftRef: string, rightRef: string | null, expected: number, formula: string): void {
    const ref = `${colLetter(colIdx)}${row}`;
    this.recordValue(colIdx, row, expected);
    this.checks.push({
      ref,
      formula,
      expected,
      evaluate: (vals) => (vals.get(leftRef) ?? 0) - (rightRef ? (vals.get(rightRef) ?? 0) : 0)
    });
  }

  addSumPairCheck(colIdx: number, row: number, firstRef: string, secondRef: string, expected: number, formula: string): void {
    const ref = `${colLetter(colIdx)}${row}`;
    this.recordValue(colIdx, row, expected);
    this.checks.push({
      ref,
      formula,
      expected,
      evaluate: (vals) => (vals.get(firstRef) ?? 0) + (vals.get(secondRef) ?? 0)
    });
  }

  verifyAll(): void {
    for (const check of this.checks) {
      const evaluated = check.evaluate(this.values);
      if (Math.abs(evaluated - check.expected) >= FORMULA_TOLERANCE) {
        throw new Error(
          `XLSX formula verification failed on sheet "${this.sheetName}" cell ${check.ref} (${check.formula}): ` +
            `formula evaluates to ${evaluated.toFixed(2)} but expected ${check.expected.toFixed(2)}.`
        );
      }
    }
  }
}

type SheetMode = 'BUDGET' | 'EXECUTION' | 'PREV_COMP' | 'AMENDMENT';

interface AmendmentLineMatch {
  item: BudgetAmendmentItem;
  beforeAmount: number;
  afterAmount: number;
  delta: number;
}

function normalizeAmendmentKey(code: string | undefined | null, type?: BudgetLineType): string {
  return `${type === 'REVENUE' ? 'REVENUE' : 'EXPENSE'}:${String(code || '').toLowerCase().trim()}`;
}

function buildAmendmentItemLookup(items: BudgetAmendmentItem[] | undefined): {
  byTypedKey: Map<string, BudgetAmendmentItem>;
  byCodeOnly: Map<string, BudgetAmendmentItem>;
} {
  const byTypedKey = new Map<string, BudgetAmendmentItem>();
  const byCodeOnly = new Map<string, BudgetAmendmentItem>();
  for (const it of items || []) {
    const code = String(it.budgetCode || it.lineCode || '').toLowerCase().trim();
    if (!code) continue;
    const key = normalizeAmendmentKey(code, it.type);
    if (!byTypedKey.has(key)) byTypedKey.set(key, it);
    if (!byCodeOnly.has(code)) byCodeOnly.set(code, it);
  }
  return { byTypedKey, byCodeOnly };
}

function getChangeTypeLabel(type: string | undefined, lang: BudgetExportLanguage): string {
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  switch (type) {
    case 'ADD_LINE':
      return isEn ? 'New line' : isBoth ? 'Nowa pozycja / New line' : 'Nowa pozycja';
    case 'REMOVE_LINE':
      return isEn ? 'Removed' : isBoth ? 'Wykreślenie / Removed' : 'Wykreślenie';
    case 'RENAME_LINE':
      return isEn ? 'Renamed' : isBoth ? 'Zmiana nazwy / Renamed' : 'Zmiana nazwy';
    case 'MODIFY_LINE':
    default:
      return isEn ? 'Amount change' : isBoth ? 'Zmiana kwoty / Amount change' : 'Zmiana kwoty';
  }
}

function getAmendmentFillAndFont(changeType?: string): { fill: string; fontColor: string; strike?: boolean } {
  switch (changeType) {
    case 'ADD_LINE':
      return { fill: EXCEL_FILL.AM_ADD, fontColor: FONT_COLOR.AM_ADD };
    case 'REMOVE_LINE':
      return { fill: EXCEL_FILL.AM_REMOVE, fontColor: FONT_COLOR.AM_REMOVE, strike: true };
    case 'RENAME_LINE':
      return { fill: EXCEL_FILL.AM_RENAME, fontColor: FONT_COLOR.AM_RENAME };
    case 'MODIFY_LINE':
    default:
      return { fill: EXCEL_FILL.AM_MODIFY, fontColor: FONT_COLOR.AM_MODIFY };
  }
}

function styleRowCells(
  row: ExcelJS.Row,
  totalCols: number,
  options: {
    fill?: string;
    bold?: boolean;
    fontColor?: string;
    strike?: boolean;
    topBorder?: typeof BORDER_THIN | typeof BORDER_MEDIUM;
    bottomBorder?: typeof BORDER_THIN | typeof BORDER_MEDIUM;
  }
): void {
  for (let c = 1; c <= totalCols; c++) {
    const cell = row.getCell(c);
    if (options.fill) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: options.fill } };
    }
    cell.font = {
      name: 'Calibri',
      size: 11,
      bold: !!options.bold,
      strike: !!options.strike,
      color: { argb: options.fontColor || FONT_COLOR.DARK }
    };
    cell.border = {
      top: options.topBorder || BORDER_THIN,
      bottom: options.bottomBorder || BORDER_THIN,
      left: BORDER_THIN,
      right: BORDER_THIN
    };
    cell.alignment = { ...(cell.alignment || {}), vertical: 'middle' };
  }
}

function applyColumnWidths(ws: ExcelJS.Worksheet, colConfigs: { min: number; max: number; wrap?: boolean }[]): void {
  colConfigs.forEach((cfg, idx) => {
    const col = ws.getColumn(idx + 1);
    let maxLen = cfg.min;
    col.eachCell({ includeEmpty: false }, (cell) => {
      if (cell.isMerged && cell.master !== cell) return;
      const val = cell.value as any;
      if (val && typeof val === 'object' && 'formula' in val) {
        maxLen = Math.max(maxLen, 16);
        return;
      }
      const str = val === null || val === undefined ? '' : String(val);
      // Skip full-width banner cells (row 1) when auto-sizing individual columns
      if (Number(cell.row) === 1) return;
      const longestLine = str.split(/\r?\n/).reduce((m, line) => Math.max(m, line.length), 0);
      maxLen = Math.max(maxLen, Math.min(cfg.max, longestLine + 3));
    });
    col.width = Math.min(cfg.max, Math.max(cfg.min, maxLen));
  });
}

function setFormulaOrZero(
  cell: ExcelJS.Cell,
  formula: string | undefined,
  result: number,
  numFmt: string
): void {
  cell.value = formula ? { formula, result } : result;
  cell.numFmt = numFmt;
  cell.alignment = { horizontal: 'right', vertical: 'middle' };
}

function formatShortAmendmentNum(amendmentNumber: string | undefined | null, fallbackIndex?: number): string {
  const raw = String(amendmentNumber || '').trim();
  if (raw) {
    const stripped = raw.replace(/[\/-]\d{4}$/, '').trim();
    if (stripped) return stripped;
  }
  return fallbackIndex !== undefined ? String(fallbackIndex) : '';
}

function buildTitleAndSubtitle(
  budget: AnnualBudget,
  sheetMode: SheetMode,
  lang: BudgetExportLanguage,
  calculationMode: 'NET' | 'GROSS',
  dateStr: string,
  dateFormat: DateFormatOption,
  budgetOrgName?: { en?: string; pl?: string },
  prevYr?: number,
  amendmentMeta?: { title?: string; resolutionNumber?: string; adoptedDate?: string; description?: string; revenueDelta?: number; expenseDelta?: number; netDelta?: number }
): { title: string; subtitle: string } {
  const yr = budget.year || new Date().getFullYear();
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const isGross = calculationMode === 'GROSS';
  const modeSuffixPl = isGross ? '(kwoty brutto)' : '(kwoty netto)';
  const modeSuffixEn = isGross ? '(gross amounts)' : '(net amounts)';
  const orgPl = budgetOrgName?.pl?.trim() || 'ESN Polska';
  const orgEn = budgetOrgName?.en?.trim() || 'ESN Poland';

  if (sheetMode === 'EXECUTION') {
    const title = isEn
      ? `${orgEn} Budget Execution ${yr} ${modeSuffixEn}`
      : isBoth
      ? `Wykonanie budżetu ${orgPl} ${yr} ${modeSuffixPl} / ${orgEn} Budget Execution ${yr} ${modeSuffixEn}`
      : `Wykonanie budżetu ${orgPl} ${yr} ${modeSuffixPl}`;
    const dateLabel = isEn ? `Execution date: ${dateStr}` : isBoth ? `Dzień wykonania / Execution date: ${dateStr}` : `Dzień wykonania: ${dateStr}`;
    const statusVal = formatBudgetStatus(budget.status, lang);
    const resStr = budget.resolutionNumber ? ` | ${formatResolutionString(budget.resolutionNumber, budget.adoptedDate, lang, dateFormat)}` : '';
    return { title, subtitle: `${dateLabel} | Status: ${statusVal}${resStr}` };
  }

  const planTitle = isEn
    ? `${orgEn} Budget ${yr} ${modeSuffixEn}`
    : isBoth
    ? `Budżet ${orgPl} ${yr} ${modeSuffixPl} / ${orgEn} Budget ${yr} ${modeSuffixEn}`
    : `Budżet ${orgPl} ${yr} ${modeSuffixPl}`;

  if (amendmentMeta) {
    const parts: string[] = [];
    if (amendmentMeta.resolutionNumber) {
      parts.push(formatResolutionString(amendmentMeta.resolutionNumber, amendmentMeta.adoptedDate, lang, dateFormat));
    } else if (amendmentMeta.adoptedDate) {
      parts.push(formatDateOption(amendmentMeta.adoptedDate, dateFormat));
    }
    if (amendmentMeta.description) {
      parts.push(amendmentMeta.description);
    }
    const titleWithSuffix = amendmentMeta.title ? `${planTitle} — ${amendmentMeta.title}` : planTitle;
    return { title: titleWithSuffix.trim(), subtitle: parts.join(' | ') };
  }

  const hasPrev = sheetMode === 'PREV_COMP' && !!prevYr;
  const title = isEn
    ? `${planTitle}${hasPrev ? ` (vs ${prevYr})` : ''}`
    : isBoth
    ? `Budżet ${orgPl} ${yr} ${modeSuffixPl}${hasPrev ? ` (vs ${prevYr})` : ''} / ${orgEn} Budget ${yr} ${modeSuffixEn}`
    : `${planTitle}${hasPrev ? ` (porównanie z ${prevYr})` : ''}`;

  const statusVal = formatBudgetStatus(budget.status, lang);
  const resStr = budget.resolutionNumber ? ` | ${formatResolutionString(budget.resolutionNumber, budget.adoptedDate, lang, dateFormat)}` : '';
  const compStr = hasPrev ? (isEn ? ` | Baseline: ${prevYr} budget plan` : ` | Baza porównawcza: plan ${prevYr}`) : '';
  return { title, subtitle: `Status: ${statusVal}${resStr}${compStr}` };
}

/**
 * Renders a hierarchical budget worksheet (`BUDGET`, `EXECUTION`, `PREV_COMP`, or `AMENDMENT`)
 * matching the single-amount-column layout with direct-child formulas and row outlines.
 */
function renderBudgetSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    budget: AnnualBudget;
    categories: DynamicBudgetCategory[];
    sheetMode: SheetMode;
    lang: BudgetExportLanguage;
    calculationMode: 'NET' | 'GROSS';
    numberDisplayFormat: 'STANDARD' | 'ACCOUNTING';
    dateStr: string;
    dateFormat: DateFormatOption;
    budgetOrgName?: { en?: string; pl?: string };
    previousYearBudget?: AnnualBudget | null;
    removedPrevYearOverrides?: RemovedPrevYearLineOverride[] | null;
    amendment?: BudgetAmendment;
    amendmentItems?: BudgetAmendmentItem[];
    previousSnapshot?: BudgetVersionSnapshot;
    amendmentTitle?: string;
  }
): WorksheetFormulaVerifier {
  const {
    budget,
    categories,
    sheetMode,
    lang,
    calculationMode,
    numberDisplayFormat,
    dateStr,
    dateFormat,
    budgetOrgName,
    previousYearBudget,
    removedPrevYearOverrides,
    amendment,
    amendmentItems,
    previousSnapshot,
    amendmentTitle
  } = params;

  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const plnFmt = numberDisplayFormat === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const signedPlnFmt = numberDisplayFormat === 'ACCOUNTING' ? SIGNED_ACCOUNTING_PLN_FORMAT : SIGNED_STANDARD_PLN_FORMAT;

  const ws = wb.addWorksheet(sheetName, {
    views: [{ state: 'frozen', ySplit: 3 }],
    properties: { outlineLevelRow: 4 }
  });
  ws.properties.outlineProperties = { summaryBelow: false, summaryRight: false };
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };

  const verifier = new WorksheetFormulaVerifier(sheetName);
  const totalCols = sheetMode === 'BUDGET' ? 5 : 8;
  const lastCol = colLetter(totalCols);

  const prevYr = previousYearBudget?.year || ((budget.year || new Date().getFullYear()) - 1);
  const { title, subtitle } = buildTitleAndSubtitle(
    budget,
    sheetMode,
    lang,
    calculationMode,
    dateStr,
    dateFormat,
    budgetOrgName,
    prevYr,
    sheetMode === 'AMENDMENT'
      ? {
          title: amendmentTitle,
          resolutionNumber: amendment?.resolutionNumber,
          adoptedDate: amendment?.adoptedDate || amendment?.date,
          description: amendment?.description
        }
      : undefined
  );

  // Row 1: Title banner
  const r1 = ws.getRow(1);
  r1.getCell(1).value = title;
  ws.mergeCells(`A1:${lastCol}1`);
  r1.height = 24;
  styleRowCells(r1, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  r1.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };
  r1.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  // Row 2: Subtitle / Metadata + Column Headers (rows 2-3 frozen)
  const r2 = ws.getRow(2);
  const r3 = ws.getRow(3);
  r2.getCell(1).value = subtitle;
  ws.mergeCells(`A2:${lastCol}2`);
  r2.height = 18;
  styleRowCells(r2, totalCols, { fill: EXCEL_FILL.HEADER_BG, fontColor: FONT_COLOR.MUTED });
  r2.getCell(1).font = { name: 'Calibri', size: 10, italic: true, color: { argb: FONT_COLOR.MUTED } };
  r2.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const colCat = '';
  const colNum = isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr';
  const colName = isEn ? 'Name' : isBoth ? 'Nazwa / Name' : 'Nazwa';
  const colDesc = isEn ? 'Description' : isBoth ? 'Opis / Description' : 'Opis';

  const headerLabels: string[] = [colCat, colNum, colName];
  if (sheetMode === 'BUDGET') {
    headerLabels.push(isEn ? 'Budgeted' : isBoth ? 'Zabudżetowane / Budgeted' : 'Zabudżetowane');
    headerLabels.push(colDesc);
  } else if (sheetMode === 'EXECUTION') {
    headerLabels.push(isEn ? 'Budgeted' : isBoth ? 'Zabudżetowane / Budgeted' : 'Zabudżetowane');
    headerLabels.push(isEn ? 'Execution' : isBoth ? 'Wykonanie / Execution' : 'Wykonanie');
    headerLabels.push(isEn ? 'Variance' : isBoth ? 'Odchylenie / Variance' : 'Odchylenie');
    headerLabels.push('%');
    headerLabels.push(colDesc);
  } else if (sheetMode === 'PREV_COMP') {
    headerLabels.push(isEn ? `Budget ${prevYr}` : isBoth ? `Budżet ${prevYr} / Budget ${prevYr}` : `Budżet ${prevYr}`);
    headerLabels.push(isEn ? `Budget ${budget.year}` : isBoth ? `Budżet ${budget.year} / Budget ${budget.year}` : `Budżet ${budget.year}`);
    headerLabels.push(isEn ? 'Difference' : isBoth ? 'Różnica / Diff' : 'Różnica');
    headerLabels.push(isEn ? 'Change %' : isBoth ? 'Zmiana % / Change %' : 'Zmiana %');
    headerLabels.push(colDesc);
  } else {
    // AMENDMENT
    headerLabels.push(isEn ? 'Budgeted' : isBoth ? 'Zabudżetowane / Budgeted' : 'Zabudżetowane');
    headerLabels.push(isEn ? 'Amended' : isBoth ? 'Zmiana / Amended' : 'Zmiana');
    headerLabels.push('Delta');
    headerLabels.push(isEn ? 'Change type' : isBoth ? 'Typ zmiany / Change type' : 'Typ zmiany');
    headerLabels.push(isEn ? 'Justification' : isBoth ? 'Uzasadnienie / Justification' : 'Uzasadnienie');
  }

  headerLabels.forEach((lbl, idx) => {
    const cell = r3.getCell(idx + 1);
    cell.value = lbl;
    const isNumericCol =
      sheetMode === 'BUDGET'
        ? idx === 3
        : sheetMode === 'AMENDMENT'
        ? idx >= 3 && idx <= 5
        : idx >= 3 && idx <= 6;
    cell.alignment = { horizontal: isNumericCol ? 'right' : 'left', vertical: 'middle' };
  });
  r3.height = 22;
  styleRowCells(r3, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });

  const typeRev = isEn ? 'Revenue' : isBoth ? 'Przychody / Revenue' : 'Przychody';
  const typeExp = isEn ? 'Expense' : isBoth ? 'Koszty / Expense' : 'Koszty';
  const resultLabel = isEn ? 'Result' : isBoth ? 'Wynik / Result' : 'Wynik';
  const removedBadge = isEn ? 'REMOVED' : isBoth ? 'USUNIĘTO / REMOVED' : 'USUNIĘTO';

  // Comparison / amendment maps
  const hasPrevComp = sheetMode === 'PREV_COMP' && !!previousYearBudget;
  const prevLinesMap = hasPrevComp ? buildPrevLinesMap(previousYearBudget) : new Map<string, BudgetLineItem>();
  const prevDiff = hasPrevComp
    ? computePrevYearRemovedDiff(categories, previousYearBudget!, removedPrevYearOverrides ?? budget.draftRemovedPrevYearLines)
    : null;

  const amLookup = sheetMode === 'AMENDMENT' ? buildAmendmentItemLookup(amendmentItems || amendment?.items) : null;
  const matchedAmendmentItems = new Set<BudgetAmendmentItem>();

  // Locate any stripped REMOVE_LINE items so adopted amendment tabs reconstruct pre-amendment totals accurately
  const strippedRemovedByCatAndType = new Map<string, BudgetAmendmentItem[]>();
  if (sheetMode === 'AMENDMENT' && (amendmentItems || amendment?.items)) {
    const presentKeys = new Set<string>();
    const collectKeys = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, secType: BudgetLineType) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          if (it.code) presentKeys.add(normalizeAmendmentKey(it.code, it.type || secType));
        } else if (isBudgetGroup(it)) {
          collectKeys(it.items, secType);
        }
      }
    };
    for (const c of categories) {
      collectKeys(c.revenues?.items, 'REVENUE');
      collectKeys(c.expenses?.items, 'EXPENSE');
    }

    const prevCatNumByKey = new Map<string, number>();
    if (previousSnapshot?.categories) {
      const indexPrev = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, secType: BudgetLineType, catNum: number) => {
        for (const it of items || []) {
          if (isBudgetLine(it)) {
            if (it.code) prevCatNumByKey.set(normalizeAmendmentKey(it.code, it.type || secType), catNum);
          } else if (isBudgetGroup(it)) {
            indexPrev(it.items, secType, catNum);
          }
        }
      };
      previousSnapshot.categories.forEach((pc, idx) => {
        const cn = pc.number || (idx + 1);
        indexPrev(pc.revenues?.items, 'REVENUE', cn);
        indexPrev(pc.expenses?.items, 'EXPENSE', cn);
      });
    }

    for (const amIt of (amendmentItems || amendment?.items || [])) {
      if (amIt.changeType !== 'REMOVE_LINE') continue;
      const key = normalizeAmendmentKey(amIt.budgetCode || amIt.lineCode, amIt.type);
      if (presentKeys.has(key)) continue;
      const lineCatFromNum = amIt.lineNumber ? parseInt(String(amIt.lineNumber).split('.')[0], 10) : NaN;
      const catNum = prevCatNumByKey.get(key) || (Number.isFinite(lineCatFromNum) ? lineCatFromNum : (categories[0]?.number || 1));
      const bucketKey = `${catNum}:${amIt.type === 'REVENUE' ? 'REVENUE' : 'EXPENSE'}`;
      const list = strippedRemovedByCatAndType.get(bucketKey) || [];
      list.push(amIt);
      strippedRemovedByCatAndType.set(bucketKey, list);
    }
  }

  let currentRow = 4;
  const secRevRows: number[] = [];
  const secExpRows: number[] = [];
  let totalRevColD = 0;
  let totalRevColE = 0;
  let totalRevDelta = 0;
  let totalExpColD = 0;
  let totalExpColE = 0;
  let totalExpDelta = 0;

  interface EmittedMetrics {
    row: number;
    colD: number;
    colE: number;
    delta: number;
  }

  const emitLineRow = (
    nodeNum: string,
    name: string,
    desc: string,
    outlineLevel: number,
    lineData: {
      colD: number | null;
      colE: number | null;
      isNewPrevComp?: boolean;
      isRemovedPrevComp?: boolean;
      removedPct?: number | null;
      amMatch?: AmendmentLineMatch | null;
    }
  ): EmittedMetrics => {
    const rIdx = currentRow++;
    const row = ws.getRow(rIdx);
    row.outlineLevel = outlineLevel;

    row.getCell(2).value = nodeNum;
    row.getCell(3).value = name;
    row.getCell(3).alignment = { indent: Math.max(0, outlineLevel - 1), vertical: 'middle' };

    let amStyle: { fill?: string; fontColor?: string; strike?: boolean } = {};
    if (lineData.isRemovedPrevComp) {
      amStyle = { fill: EXCEL_FILL.AM_REMOVE, fontColor: FONT_COLOR.AM_REMOVE, strike: true };
    } else if (lineData.amMatch) {
      amStyle = getAmendmentFillAndFont(lineData.amMatch.item.changeType);
    }

    styleRowCells(row, totalCols, {
      fill: amStyle.fill,
      fontColor: amStyle.fontColor,
      strike: amStyle.strike
    });

    if (sheetMode === 'BUDGET') {
      const valD = lineData.colD ?? 0;
      row.getCell(4).value = valD;
      row.getCell(4).numFmt = plnFmt;
      row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.recordValue(4, rIdx, valD);

      row.getCell(5).value = desc;
      row.getCell(5).alignment = { wrapText: true, vertical: 'middle' };
      return { row: rIdx, colD: valD, colE: 0, delta: 0 };
    }

    if (sheetMode === 'EXECUTION') {
      const valD = lineData.colD ?? 0;
      const valE = lineData.colE ?? 0;
      const diff = valE - valD;
      row.getCell(4).value = valD;
      row.getCell(4).numFmt = plnFmt;
      row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.recordValue(4, rIdx, valD);

      row.getCell(5).value = valE;
      row.getCell(5).numFmt = plnFmt;
      row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.recordValue(5, rIdx, valE);

      const fDiff = `E${rIdx}-D${rIdx}`;
      row.getCell(6).value = { formula: fDiff, result: diff };
      row.getCell(6).numFmt = signedPlnFmt;
      row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, diff, fDiff);

      const pct = valD !== 0 ? valE / valD : 0;
      row.getCell(7).value = { formula: `IF(D${rIdx}=0,0,E${rIdx}/D${rIdx})`, result: pct };
      row.getCell(7).numFmt = PERCENT_FORMAT;
      row.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };

      row.getCell(8).value = desc;
      row.getCell(8).alignment = { wrapText: true, vertical: 'middle' };
      return { row: rIdx, colD: valD, colE: valE, delta: diff };
    }

    if (sheetMode === 'PREV_COMP') {
      const valD = lineData.colD; // null if NEW
      const valE = lineData.colE ?? 0;
      const diff = valE - (valD ?? 0);

      if (valD !== null) {
        row.getCell(4).value = valD;
        row.getCell(4).numFmt = plnFmt;
        verifier.recordValue(4, rIdx, valD);
      } else {
        row.getCell(4).value = null;
        verifier.recordValue(4, rIdx, 0);
      }
      row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };

      row.getCell(5).value = valE;
      row.getCell(5).numFmt = plnFmt;
      row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.recordValue(5, rIdx, valE);

      const fDiff = `E${rIdx}-D${rIdx}`;
      row.getCell(6).value = { formula: fDiff, result: diff };
      row.getCell(6).numFmt = signedPlnFmt;
      row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, diff, fDiff);

      if (lineData.isNewPrevComp) {
        row.getCell(7).value = isEn ? 'NEW' : 'NOWA';
        row.getCell(7).alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (lineData.isRemovedPrevComp) {
        const pct = (valD ?? 0) !== 0 ? (valE - (valD ?? 0)) / Math.abs(valD ?? 0) : -1;
        row.getCell(7).value = { formula: `IF(D${rIdx}=0,-1,(E${rIdx}-D${rIdx})/ABS(D${rIdx}))`, result: pct };
        row.getCell(7).numFmt = PERCENT_FORMAT;
        row.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        const prevNum = valD ?? 0;
        const pct = prevNum !== 0 ? (valE - prevNum) / Math.abs(prevNum) : (diff === 0 ? 0 : (diff > 0 ? 1 : -1));
        row.getCell(7).value = { formula: `IF(D${rIdx}=0,IF(E${rIdx}=0,0,IF(E${rIdx}>0,1,-1)),(E${rIdx}-D${rIdx})/ABS(D${rIdx}))`, result: pct };
        row.getCell(7).numFmt = PERCENT_FORMAT;
        row.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
      }

      row.getCell(8).value = desc;
      row.getCell(8).alignment = { wrapText: true, vertical: 'middle' };
      return { row: rIdx, colD: valD ?? 0, colE: valE, delta: diff };
    }

    // AMENDMENT sheet: D = Zabudżetowane (before), E = Zmiana (after, only when amount changed), F = Delta (=E-D), G = Typ zmiany, H = Uzasadnienie
    const amMatch = lineData.amMatch;
    const beforeAmt = amMatch ? amMatch.beforeAmount : (lineData.colD ?? 0);
    row.getCell(4).value = beforeAmt;
    row.getCell(4).numFmt = plnFmt;
    row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };
    verifier.recordValue(4, rIdx, beforeAmt);

    if (amMatch) {
      const hasAmountChange = amMatch.item.changeType !== 'RENAME_LINE' || Math.abs(amMatch.delta) >= 0.005;
      if (hasAmountChange) {
        row.getCell(5).value = amMatch.afterAmount;
        row.getCell(5).numFmt = plnFmt;
        row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.recordValue(5, rIdx, amMatch.afterAmount);

        const fDelta = `E${rIdx}-D${rIdx}`;
        row.getCell(6).value = { formula: fDelta, result: amMatch.delta };
        row.getCell(6).numFmt = signedPlnFmt;
        row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, amMatch.delta, fDelta);
      } else {
        verifier.recordValue(6, rIdx, 0);
      }

      row.getCell(7).value = getChangeTypeLabel(amMatch.item.changeType, lang);
      row.getCell(7).alignment = { horizontal: 'left', vertical: 'middle' };
      const oldNameHint =
        amMatch.item.changeType === 'RENAME_LINE' && amMatch.item.oldLineName
          ? ` (${isEn ? 'prev' : 'poprz.'}: ${getLangText(amMatch.item.oldLineName, lang)})`
          : '';
      row.getCell(8).value = `${amMatch.item.explanation || amMatch.item.justification || ''}${oldNameHint}`.trim();
      row.getCell(8).alignment = { wrapText: true, vertical: 'middle' };
      return { row: rIdx, colD: beforeAmt, colE: hasAmountChange ? amMatch.afterAmount : beforeAmt, delta: amMatch.delta };
    }

    verifier.recordValue(6, rIdx, 0);
    return { row: rIdx, colD: beforeAmt, colE: beforeAmt, delta: 0 };
  };

  const emitContainerRow = (
    rIdx: number,
    numText: string,
    titleText: string,
    fill: string,
    outlineLevel: number,
    childRows: number[],
    sumD: number,
    sumE: number,
    sumDelta: number,
    options?: { mergeBC?: boolean; indent?: number; descText?: string; isRemoved?: boolean }
  ) => {
    const row = ws.getRow(rIdx);
    row.outlineLevel = outlineLevel;

    if (options?.mergeBC) {
      row.getCell(2).value = titleText;
      ws.mergeCells(`B${rIdx}:C${rIdx}`);
    } else {
      row.getCell(2).value = numText;
      row.getCell(3).value = titleText;
      if (options?.indent) {
        row.getCell(3).alignment = { indent: options.indent, vertical: 'middle' };
      }
    }

    styleRowCells(row, totalCols, {
      fill,
      bold: true,
      fontColor: options?.isRemoved ? FONT_COLOR.AM_REMOVE : FONT_COLOR.DARK,
      strike: !!options?.isRemoved
    });

    if (sheetMode === 'BUDGET') {
      const fD = buildSumFormula('D', childRows);
      setFormulaOrZero(row.getCell(4), fD, sumD, plnFmt);
      if (fD) verifier.addSumCheck(4, rIdx, childRows, sumD, fD);
      else verifier.recordValue(4, rIdx, 0);
      if (options?.descText) {
        row.getCell(5).value = options.descText;
        row.getCell(5).alignment = { wrapText: true, vertical: 'middle' };
      }
      return;
    }

    if (sheetMode === 'EXECUTION') {
      const fD = buildSumFormula('D', childRows);
      const fE = buildSumFormula('E', childRows);
      setFormulaOrZero(row.getCell(4), fD, sumD, plnFmt);
      setFormulaOrZero(row.getCell(5), fE, sumE, plnFmt);
      if (fD) verifier.addSumCheck(4, rIdx, childRows, sumD, fD);
      else verifier.recordValue(4, rIdx, 0);
      if (fE) verifier.addSumCheck(5, rIdx, childRows, sumE, fE);
      else verifier.recordValue(5, rIdx, 0);

      const fDiff = `E${rIdx}-D${rIdx}`;
      row.getCell(6).value = { formula: fDiff, result: sumE - sumD };
      row.getCell(6).numFmt = signedPlnFmt;
      row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, sumE - sumD, fDiff);

      const pct = sumD !== 0 ? sumE / sumD : 0;
      row.getCell(7).value = { formula: `IF(D${rIdx}=0,0,E${rIdx}/D${rIdx})`, result: pct };
      row.getCell(7).numFmt = PERCENT_FORMAT;
      row.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };

      if (options?.descText) {
        row.getCell(8).value = options.descText;
        row.getCell(8).alignment = { wrapText: true, vertical: 'middle' };
      }
      return;
    }

    if (sheetMode === 'PREV_COMP') {
      const fD = buildSumFormula('D', childRows);
      const fE = buildSumFormula('E', childRows);
      setFormulaOrZero(row.getCell(4), fD, sumD, plnFmt);
      setFormulaOrZero(row.getCell(5), fE, sumE, plnFmt);
      if (fD) verifier.addSumCheck(4, rIdx, childRows, sumD, fD);
      else verifier.recordValue(4, rIdx, 0);
      if (fE) verifier.addSumCheck(5, rIdx, childRows, sumE, fE);
      else verifier.recordValue(5, rIdx, 0);

      const fDiff = `E${rIdx}-D${rIdx}`;
      row.getCell(6).value = { formula: fDiff, result: sumE - sumD };
      row.getCell(6).numFmt = signedPlnFmt;
      row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, sumE - sumD, fDiff);

      const pct = sumD !== 0 ? (sumE - sumD) / Math.abs(sumD) : (sumE - sumD === 0 ? 0 : (sumE > 0 ? 1 : -1));
      row.getCell(7).value = { formula: `IF(D${rIdx}=0,IF(E${rIdx}=0,0,IF(E${rIdx}>0,1,-1)),(E${rIdx}-D${rIdx})/ABS(D${rIdx}))`, result: pct };
      row.getCell(7).numFmt = PERCENT_FORMAT;
      row.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };

      if (options?.descText) {
        row.getCell(8).value = options.descText;
        row.getCell(8).alignment = { wrapText: true, vertical: 'middle' };
      }
      return;
    }

    // AMENDMENT: D = SUM(D children), F = SUM(F children), E = D + F
    const fD = buildSumFormula('D', childRows);
    const fF = buildSumFormula('F', childRows);
    setFormulaOrZero(row.getCell(4), fD, sumD, plnFmt);
    if (fD) verifier.addSumCheck(4, rIdx, childRows, sumD, fD);
    else verifier.recordValue(4, rIdx, 0);

    setFormulaOrZero(row.getCell(6), fF, sumDelta, signedPlnFmt);
    if (fF) verifier.addSumCheck(6, rIdx, childRows, sumDelta, fF);
    else verifier.recordValue(6, rIdx, 0);

    const fE = `D${rIdx}+F${rIdx}`;
    row.getCell(5).value = { formula: fE, result: sumD + sumDelta };
    row.getCell(5).numFmt = plnFmt;
    row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
    verifier.addSumPairCheck(5, rIdx, `D${rIdx}`, `F${rIdx}`, sumD + sumDelta, fE);
  };

  const emitRemovedPrevCompGroup = (
    vGrp: DraftRemovedPrevYearGroup,
    prefixNum: string,
    depth: number
  ): EmittedMetrics => {
    const rIdx = currentRow++;
    const childRows: number[] = [];
    let sumD = 0;

    for (let i = 0; i < vGrp.removedLines.length; i++) {
      const rl = vGrp.removedLines[i];
      const num = rl.prevLine.number || `${prefixNum}.${i + 1}`;
      const m = emitLineRow(num, `${getLangText(rl.prevLine.name, lang)} (${removedBadge})`, getLangText(rl.displayLine.description, lang), depth + 2, {
        colD: rl.prevPlanned,
        colE: 0,
        isRemovedPrevComp: true,
        removedPct: rl.pct
      });
      childRows.push(m.row);
      sumD += m.colD;
    }

    for (let j = 0; j < vGrp.removedSubgroups.length; j++) {
      const sub = vGrp.removedSubgroups[j];
      const subNum = sub.number || `${prefixNum}.${vGrp.removedLines.length + j + 1}`;
      const m = emitRemovedPrevCompGroup(sub, subNum, depth + 1);
      childRows.push(m.row);
      sumD += m.colD;
    }

    const grpName = `${getLangText(vGrp.name, lang)} (${removedBadge})`;
    emitContainerRow(
      rIdx,
      prefixNum,
      grpName,
      EXCEL_FILL.AM_REMOVE,
      depth + 1,
      childRows,
      sumD,
      0,
      -sumD,
      { indent: depth, isRemoved: true }
    );
    return { row: rIdx, colD: sumD, colE: 0, delta: -sumD };
  };

  const processSectionItems = (
    items: (DynamicBudgetGroup | BudgetLineItem)[],
    lineType: BudgetLineType,
    prefix: string,
    depth: number,
    container?: CategorySection | DynamicBudgetGroup
  ): { childRows: number[]; sumD: number; sumE: number; sumDelta: number } => {
    const childRows: number[] = [];
    let sumD = 0;
    let sumE = 0;
    let sumDelta = 0;

    for (let idx = 0; idx < (items || []).length; idx++) {
      const it = items[idx];
      const nodeNum = it.number || `${prefix}.${idx + 1}`;
      if (isBudgetLine(it)) {
        const lineName = getLangText(it.name, lang);
        const lineDesc = getLangText(it.description, lang);

        if (sheetMode === 'BUDGET') {
          const amt = it.plannedAmount ?? it.budgetedAmount ?? 0;
          const m = emitLineRow(nodeNum, lineName, lineDesc, depth + 1, { colD: amt, colE: null });
          childRows.push(m.row);
          sumD += m.colD;
        } else if (sheetMode === 'EXECUTION') {
          const bud = it.plannedAmount ?? it.budgetedAmount ?? 0;
          const act = it.actualAmount || 0;
          const m = emitLineRow(nodeNum, lineName, lineDesc, depth + 1, { colD: bud, colE: act });
          childRows.push(m.row);
          sumD += m.colD;
          sumE += m.colE;
        } else if (sheetMode === 'PREV_COMP') {
          const curr = it.plannedAmount ?? it.budgetedAmount ?? 0;
          const prevLine = findPrevLine(prevLinesMap, it, lineType);
          const hasPrev = !!prevLine;
          const prevAmt = hasPrev ? (prevLine.plannedAmount ?? prevLine.budgetedAmount ?? 0) : null;
          const m = emitLineRow(nodeNum, lineName, lineDesc, depth + 1, {
            colD: prevAmt,
            colE: curr,
            isNewPrevComp: !hasPrev
          });
          childRows.push(m.row);
          sumD += m.colD;
          sumE += m.colE;
        } else {
          // AMENDMENT
          const curr = it.plannedAmount ?? it.budgetedAmount ?? 0;
          let amItem: BudgetAmendmentItem | undefined;
          if (amLookup && it.code) {
            const key = normalizeAmendmentKey(it.code, it.type || lineType);
            amItem = amLookup.byTypedKey.get(key) || amLookup.byCodeOnly.get(it.code.toLowerCase().trim());
            if (amItem) matchedAmendmentItems.add(amItem);
          }

          let amMatch: AmendmentLineMatch | null = null;
          const isMarkedRemoved = !!(it as any).markedForRemoval || amItem?.changeType === 'REMOVE_LINE';
          if (amItem) {
            const beforeAmt =
              amItem.changeType === 'ADD_LINE'
                ? 0
                : isMarkedRemoved
                ? (amItem.currentAmount ?? amItem.previousAmount ?? curr)
                : (amItem.currentAmount ?? amItem.previousAmount ?? (curr - (amItem.deltaAmount ?? 0)));
            const afterAmt = isMarkedRemoved ? 0 : (amItem.proposedAmount ?? amItem.newAmount ?? curr);
            amMatch = {
              item: isMarkedRemoved ? { ...amItem, changeType: 'REMOVE_LINE' } : amItem,
              beforeAmount: beforeAmt,
              afterAmount: afterAmt,
              delta: afterAmt - beforeAmt
            };
          } else if (isMarkedRemoved) {
            amMatch = {
              item: {
                lineId: it.id || it.code,
                budgetCode: it.code,
                lineName: it.name,
                type: lineType,
                changeType: 'REMOVE_LINE',
                currentAmount: curr,
                proposedAmount: 0,
                deltaAmount: -curr,
                explanation: ''
              },
              beforeAmount: curr,
              afterAmount: 0,
              delta: -curr
            };
          }

          const m = emitLineRow(nodeNum, lineName, lineDesc, depth + 1, {
            colD: curr,
            colE: null,
            amMatch
          });
          childRows.push(m.row);
          sumD += m.colD;
          sumE += m.colE;
          sumDelta += m.delta;
        }
      } else if (isBudgetGroup(it)) {
        const grpRow = currentRow++;
        const nested = processSectionItems(it.items || [], lineType, nodeNum, depth + 1, it);
        const grpFill = depth === 0 ? EXCEL_FILL.TOP_GROUP : EXCEL_FILL.SUBGROUP;
        emitContainerRow(
          grpRow,
          nodeNum,
          getLangText(it.name, lang),
          grpFill,
          depth + 1,
          nested.childRows,
          nested.sumD,
          nested.sumE,
          nested.sumDelta,
          { indent: depth > 0 ? depth : 0 }
        );
        childRows.push(grpRow);
        sumD += nested.sumD;
        sumE += nested.sumE;
        sumDelta += nested.sumDelta;
      }
    }

    if (hasPrevComp && prevDiff && container) {
      const directRemoved = prevDiff.removedDirectLinesByContainer.get(container) || [];
      for (const rLine of directRemoved) {
        const m = emitLineRow(
          rLine.prevLine.number || '—',
          `${getLangText(rLine.prevLine.name, lang)} (${removedBadge})`,
          getLangText(rLine.displayLine.description, lang),
          depth + 1,
          { colD: rLine.prevPlanned, colE: 0, isRemovedPrevComp: true, removedPct: rLine.pct }
        );
        childRows.push(m.row);
        sumD += m.colD;
      }
      const removedGroups = prevDiff.removedSubgroupsByContainer.get(container) || [];
      for (const rGrp of removedGroups) {
        const m = emitRemovedPrevCompGroup(rGrp, rGrp.number || '—', depth);
        childRows.push(m.row);
        sumD += m.colD;
      }
    }

    return { childRows, sumD, sumE, sumDelta };
  };

  for (let cIdx = 0; cIdx < categories.length; cIdx++) {
    const cat = categories[cIdx];
    const catNum = cat.number || (cIdx + 1);
    const catName = getLangText(cat.name, lang);

    // Category header bar
    const catRowIdx = currentRow++;
    const catRow = ws.getRow(catRowIdx);
    catRow.getCell(1).value = `${catNum}. ${catName}`;
    ws.mergeCells(`A${catRowIdx}:${lastCol}${catRowIdx}`);
    catRow.height = 20;
    styleRowCells(catRow, totalCols, { fill: EXCEL_FILL.CATEGORY, bold: true });
    catRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

    let catRevRow: EmittedMetrics | null = null;
    let catExpRow: EmittedMetrics | null = null;

    // Revenues section
    const hasRemovedRevPrev = Boolean(
      prevDiff &&
        cat.revenues &&
        ((prevDiff.removedDirectLinesByContainer.get(cat.revenues)?.length || 0) > 0 ||
          (prevDiff.removedSubgroupsByContainer.get(cat.revenues)?.length || 0) > 0)
    );
    const strippedRevForCat = strippedRemovedByCatAndType.get(`${catNum}:REVENUE`) || [];
    if (
      cat.revenues &&
      cat.revenues.enabled !== false &&
      ((cat.revenues.items?.length || 0) > 0 || hasRemovedRevPrev || strippedRevForCat.length > 0)
    ) {
      const secRow = currentRow++;
      const res = processSectionItems(cat.revenues.items || [], 'REVENUE', `${catNum}.A`, 0, cat.revenues);
      for (const remAm of strippedRevForCat) {
        if (matchedAmendmentItems.has(remAm)) continue;
        matchedAmendmentItems.add(remAm);
        const beforeAmt = remAm.currentAmount ?? remAm.previousAmount ?? Math.abs(remAm.deltaAmount || 0);
        const m = emitLineRow(remAm.lineNumber || `${catNum}.A`, getLangText(remAm.lineName, lang), '', 1, {
          colD: beforeAmt,
          colE: 0,
          amMatch: { item: remAm, beforeAmount: beforeAmt, afterAmount: 0, delta: -beforeAmt }
        });
        res.childRows.push(m.row);
        res.sumD += m.colD;
        res.sumDelta += m.delta;
      }

      emitContainerRow(secRow, `${catNum}.A`, typeRev, EXCEL_FILL.REV_SECTION, 0, res.childRows, res.sumD, res.sumE, res.sumDelta);
      catRevRow = { row: secRow, colD: res.sumD, colE: res.sumE, delta: res.sumDelta };
      secRevRows.push(secRow);
      totalRevColD += res.sumD;
      totalRevColE += res.sumE;
      totalRevDelta += res.sumDelta;
    }

    // Expenses section
    const hasRemovedExpPrev = Boolean(
      prevDiff &&
        cat.expenses &&
        ((prevDiff.removedDirectLinesByContainer.get(cat.expenses)?.length || 0) > 0 ||
          (prevDiff.removedSubgroupsByContainer.get(cat.expenses)?.length || 0) > 0)
    );
    const strippedExpForCat = strippedRemovedByCatAndType.get(`${catNum}:EXPENSE`) || [];
    if (
      cat.expenses &&
      cat.expenses.enabled !== false &&
      ((cat.expenses.items?.length || 0) > 0 || hasRemovedExpPrev || strippedExpForCat.length > 0)
    ) {
      const secRow = currentRow++;
      const res = processSectionItems(cat.expenses.items || [], 'EXPENSE', `${catNum}.B`, 0, cat.expenses);
      for (const remAm of strippedExpForCat) {
        if (matchedAmendmentItems.has(remAm)) continue;
        matchedAmendmentItems.add(remAm);
        const beforeAmt = remAm.currentAmount ?? remAm.previousAmount ?? Math.abs(remAm.deltaAmount || 0);
        const m = emitLineRow(remAm.lineNumber || `${catNum}.B`, getLangText(remAm.lineName, lang), '', 1, {
          colD: beforeAmt,
          colE: 0,
          amMatch: { item: remAm, beforeAmount: beforeAmt, afterAmount: 0, delta: -beforeAmt }
        });
        res.childRows.push(m.row);
        res.sumD += m.colD;
        res.sumDelta += m.delta;
      }

      emitContainerRow(secRow, `${catNum}.B`, typeExp, EXCEL_FILL.EXP_SECTION, 0, res.childRows, res.sumD, res.sumE, res.sumDelta);
      catExpRow = { row: secRow, colD: res.sumD, colE: res.sumE, delta: res.sumDelta };
      secExpRows.push(secRow);
      totalExpColD += res.sumD;
      totalExpColE += res.sumE;
      totalExpDelta += res.sumDelta;
    }

    // Category Net Result row
    const resRowIdx = currentRow++;
    const resRow = ws.getRow(resRowIdx);
    resRow.getCell(2).value = resultLabel;
    ws.mergeCells(`B${resRowIdx}:C${resRowIdx}`);
    styleRowCells(resRow, totalCols, { fill: EXCEL_FILL.RESULT, bold: true });

    const revRef = (col: string) => (catRevRow ? `${col}${catRevRow.row}` : null);
    const expRef = (col: string) => (catExpRow ? `${col}${catExpRow.row}` : null);
    const makeNetFormula = (col: string): string | undefined => {
      const rR = revRef(col);
      const eR = expRef(col);
      if (rR && eR) return `${rR}-${eR}`;
      if (rR) return rR;
      if (eR) return `-${eR}`;
      return undefined;
    };

    const netD = (catRevRow?.colD || 0) - (catExpRow?.colD || 0);
    const netE = (catRevRow?.colE || 0) - (catExpRow?.colE || 0);
    const netDelta = (catRevRow?.delta || 0) - (catExpRow?.delta || 0);

    const fNetD = makeNetFormula('D');
    setFormulaOrZero(resRow.getCell(4), fNetD, netD, plnFmt);
    if (fNetD) verifier.addDiffCheck(4, resRowIdx, revRef('D') || 'ZERO', expRef('D'), netD, fNetD);
    else verifier.recordValue(4, resRowIdx, 0);

    if (sheetMode === 'EXECUTION' || sheetMode === 'PREV_COMP') {
      const fNetE = makeNetFormula('E');
      setFormulaOrZero(resRow.getCell(5), fNetE, netE, plnFmt);
      if (fNetE) verifier.addDiffCheck(5, resRowIdx, revRef('E') || 'ZERO', expRef('E'), netE, fNetE);
      else verifier.recordValue(5, resRowIdx, 0);

      const fNetDiff = `E${resRowIdx}-D${resRowIdx}`;
      resRow.getCell(6).value = { formula: fNetDiff, result: netE - netD };
      resRow.getCell(6).numFmt = signedPlnFmt;
      resRow.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(6, resRowIdx, `E${resRowIdx}`, `D${resRowIdx}`, netE - netD, fNetDiff);

      if (sheetMode === 'EXECUTION') {
        const pct = netD !== 0 ? netE / netD : 0;
        resRow.getCell(7).value = netD !== 0 ? { formula: `E${resRowIdx}/D${resRowIdx}`, result: pct } : '—';
        if (netD !== 0) resRow.getCell(7).numFmt = PERCENT_FORMAT;
        resRow.getCell(7).alignment = { horizontal: netD !== 0 ? 'right' : 'center', vertical: 'middle' };
      } else {
        const pct = netD !== 0 ? (netE - netD) / Math.abs(netD) : 0;
        resRow.getCell(7).value = netD !== 0 ? { formula: `(E${resRowIdx}-D${resRowIdx})/ABS(D${resRowIdx})`, result: pct } : '—';
        if (netD !== 0) resRow.getCell(7).numFmt = PERCENT_FORMAT;
        resRow.getCell(7).alignment = { horizontal: netD !== 0 ? 'right' : 'center', vertical: 'middle' };
      }
      resRow.getCell(8).value = getLangText(cat.categoryResultExplanation, lang);
      resRow.getCell(8).alignment = { wrapText: true, vertical: 'middle' };
    } else if (sheetMode === 'AMENDMENT') {
      const fNetF = makeNetFormula('F');
      setFormulaOrZero(resRow.getCell(6), fNetF, netDelta, signedPlnFmt);
      if (fNetF) verifier.addDiffCheck(6, resRowIdx, revRef('F') || 'ZERO', expRef('F'), netDelta, fNetF);
      else verifier.recordValue(6, resRowIdx, 0);

      const fNetE = `D${resRowIdx}+F${resRowIdx}`;
      resRow.getCell(5).value = { formula: fNetE, result: netD + netDelta };
      resRow.getCell(5).numFmt = plnFmt;
      resRow.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addSumPairCheck(5, resRowIdx, `D${resRowIdx}`, `F${resRowIdx}`, netD + netDelta, fNetE);
    } else {
      resRow.getCell(5).value = getLangText(cat.categoryResultExplanation, lang);
      resRow.getCell(5).alignment = { wrapText: true, vertical: 'middle' };
    }
  }

  // Removed categories from previous year (PREV_COMP only)
  if (hasPrevComp && prevDiff && prevDiff.removedCategories.length > 0) {
    for (const vCat of prevDiff.removedCategories) {
      const catNum = vCat.number || '—';
      const catTitle = `${catNum}. ${getLangText(vCat.name, lang)} (${removedBadge})`;
      const catRowIdx = currentRow++;
      const catRow = ws.getRow(catRowIdx);
      catRow.getCell(1).value = catTitle;
      ws.mergeCells(`A${catRowIdx}:${lastCol}${catRowIdx}`);
      styleRowCells(catRow, totalCols, { fill: EXCEL_FILL.AM_REMOVE, bold: true, fontColor: FONT_COLOR.AM_REMOVE, strike: true });

      const emitRemovedSec = (vSec: DraftRemovedPrevYearSection | undefined, isRev: boolean): EmittedMetrics | null => {
        if (!vSec) return null;
        const secRow = currentRow++;
        const childRows: number[] = [];
        let sumD = 0;
        for (const rl of vSec.directRemovedLines) {
          const m = emitLineRow(
            rl.prevLine.number || `${catNum}.${isRev ? 'A' : 'B'}`,
            `${getLangText(rl.prevLine.name, lang)} (${removedBadge})`,
            getLangText(rl.displayLine.description, lang),
            1,
            { colD: rl.prevPlanned, colE: 0, isRemovedPrevComp: true, removedPct: rl.pct }
          );
          childRows.push(m.row);
          sumD += m.colD;
        }
        for (const rg of vSec.removedGroups) {
          const m = emitRemovedPrevCompGroup(rg, rg.number || '—', 0);
          childRows.push(m.row);
          sumD += m.colD;
        }
        emitContainerRow(
          secRow,
          `${catNum}.${isRev ? 'A' : 'B'}`,
          isRev ? typeRev : typeExp,
          EXCEL_FILL.AM_REMOVE,
          0,
          childRows,
          sumD,
          0,
          -sumD,
          { isRemoved: true }
        );
        if (isRev) {
          secRevRows.push(secRow);
          totalRevColD += sumD;
        } else {
          secExpRows.push(secRow);
          totalExpColD += sumD;
        }
        return { row: secRow, colD: sumD, colE: 0, delta: -sumD };
      };

      const rSec = emitRemovedSec(vCat.revenues, true);
      const eSec = emitRemovedSec(vCat.expenses, false);
      const resRowIdx = currentRow++;
      const resRow = ws.getRow(resRowIdx);
      resRow.getCell(2).value = resultLabel;
      ws.mergeCells(`B${resRowIdx}:C${resRowIdx}`);
      styleRowCells(resRow, totalCols, { fill: EXCEL_FILL.AM_REMOVE, bold: true, fontColor: FONT_COLOR.AM_REMOVE });
      const netD = (rSec?.colD || 0) - (eSec?.colD || 0);
      const fNetD = rSec && eSec ? `D${rSec.row}-D${eSec.row}` : (rSec ? `D${rSec.row}` : (eSec ? `-D${eSec.row}` : undefined));
      setFormulaOrZero(resRow.getCell(4), fNetD, netD, plnFmt);
      if (fNetD) verifier.addDiffCheck(4, resRowIdx, rSec ? `D${rSec.row}` : 'ZERO', eSec ? `D${eSec.row}` : null, netD, fNetD);
      setFormulaOrZero(resRow.getCell(5), undefined, 0, plnFmt);
      verifier.recordValue(5, resRowIdx, 0);
      resRow.getCell(6).value = { formula: `E${resRowIdx}-D${resRowIdx}`, result: -netD };
      resRow.getCell(6).numFmt = signedPlnFmt;
      verifier.addDiffCheck(6, resRowIdx, `E${resRowIdx}`, `D${resRowIdx}`, -netD, `E${resRowIdx}-D${resRowIdx}`);
    }
  }

  // Grand Totals footer rows (Suma przychodów, Suma kosztów, Wynik netto)
  const isGross = calculationMode === 'GROSS';
  const totRevLbl = isEn ? 'Total Revenue' : isBoth ? 'Suma przychodów / Total Revenue' : 'Suma przychodów';
  const totExpLbl = isEn ? 'Total Expense' : isBoth ? 'Suma kosztów / Total Expense' : 'Suma kosztów';
  const totNetLbl = isEn
    ? (isGross ? 'Gross Financial Result' : 'Net Financial Result')
    : isBoth
    ? (isGross ? 'Wynik brutto / Gross Result' : 'Wynik netto / Net Result')
    : (isGross ? 'Wynik brutto (Przychody - Koszty)' : 'Wynik netto (Przychody - Koszty)');

  const totRevRowIdx = currentRow++;
  const totExpRowIdx = currentRow++;
  const totNetRowIdx = currentRow++;

  const emitGrandRow = (rIdx: number, label: string, secRows: number[], sumD: number, sumE: number, sumDelta: number, isNet: boolean) => {
    const row = ws.getRow(rIdx);
    row.getCell(1).value = label;
    ws.mergeCells(`A${rIdx}:C${rIdx}`);
    styleRowCells(row, totalCols, {
      fill: EXCEL_FILL.GRAND_TOTAL,
      bold: true,
      topBorder: isNet ? BORDER_THIN : BORDER_MEDIUM,
      bottomBorder: isNet ? BORDER_MEDIUM : BORDER_THIN
    });

    if (isNet) {
      const netD = totalRevColD - totalExpColD;
      const netE = totalRevColE - totalExpColE;
      const netDelta = totalRevDelta - totalExpDelta;
      const fD = `D${totRevRowIdx}-D${totExpRowIdx}`;
      row.getCell(4).value = { formula: fD, result: netD };
      row.getCell(4).numFmt = plnFmt;
      row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(4, rIdx, `D${totRevRowIdx}`, `D${totExpRowIdx}`, netD, fD);

      if (sheetMode === 'EXECUTION' || sheetMode === 'PREV_COMP') {
        const fE = `E${totRevRowIdx}-E${totExpRowIdx}`;
        row.getCell(5).value = { formula: fE, result: netE };
        row.getCell(5).numFmt = plnFmt;
        row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.addDiffCheck(5, rIdx, `E${totRevRowIdx}`, `E${totExpRowIdx}`, netE, fE);

        const fDiff = `E${rIdx}-D${rIdx}`;
        row.getCell(6).value = { formula: fDiff, result: netE - netD };
        row.getCell(6).numFmt = signedPlnFmt;
        row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, netE - netD, fDiff);

        if (sheetMode === 'EXECUTION') {
          row.getCell(7).value = netD !== 0 ? { formula: `E${rIdx}/D${rIdx}`, result: netE / netD } : '—';
          if (netD !== 0) row.getCell(7).numFmt = PERCENT_FORMAT;
          row.getCell(7).alignment = { horizontal: netD !== 0 ? 'right' : 'center', vertical: 'middle' };
        } else {
          row.getCell(7).value = '—';
          row.getCell(7).alignment = { horizontal: 'center', vertical: 'middle' };
        }
      } else if (sheetMode === 'AMENDMENT') {
        const fF = `F${totRevRowIdx}-F${totExpRowIdx}`;
        row.getCell(6).value = { formula: fF, result: netDelta };
        row.getCell(6).numFmt = signedPlnFmt;
        row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.addDiffCheck(6, rIdx, `F${totRevRowIdx}`, `F${totExpRowIdx}`, netDelta, fF);

        const fE = `D${rIdx}+F${rIdx}`;
        row.getCell(5).value = { formula: fE, result: netD + netDelta };
        row.getCell(5).numFmt = plnFmt;
        row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.addSumPairCheck(5, rIdx, `D${rIdx}`, `F${rIdx}`, netD + netDelta, fE);
      }
      return;
    }

    const fD = buildSumFormula('D', secRows);
    setFormulaOrZero(row.getCell(4), fD, sumD, plnFmt);
    if (fD) verifier.addSumCheck(4, rIdx, secRows, sumD, fD);
    else verifier.recordValue(4, rIdx, 0);

    if (sheetMode === 'EXECUTION' || sheetMode === 'PREV_COMP') {
      const fE = buildSumFormula('E', secRows);
      setFormulaOrZero(row.getCell(5), fE, sumE, plnFmt);
      if (fE) verifier.addSumCheck(5, rIdx, secRows, sumE, fE);
      else verifier.recordValue(5, rIdx, 0);

      const fDiff = `E${rIdx}-D${rIdx}`;
      row.getCell(6).value = { formula: fDiff, result: sumE - sumD };
      row.getCell(6).numFmt = signedPlnFmt;
      row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, sumE - sumD, fDiff);

      const pct = sumD !== 0 ? (sheetMode === 'EXECUTION' ? sumE / sumD : (sumE - sumD) / Math.abs(sumD)) : 0;
      const pctFormula =
        sheetMode === 'EXECUTION'
          ? `IF(D${rIdx}=0,0,E${rIdx}/D${rIdx})`
          : `IF(D${rIdx}=0,0,(E${rIdx}-D${rIdx})/ABS(D${rIdx}))`;
      row.getCell(7).value = { formula: pctFormula, result: pct };
      row.getCell(7).numFmt = PERCENT_FORMAT;
      row.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
    } else if (sheetMode === 'AMENDMENT') {
      const fF = buildSumFormula('F', secRows);
      setFormulaOrZero(row.getCell(6), fF, sumDelta, signedPlnFmt);
      if (fF) verifier.addSumCheck(6, rIdx, secRows, sumDelta, fF);
      else verifier.recordValue(6, rIdx, 0);

      const fE = `D${rIdx}+F${rIdx}`;
      row.getCell(5).value = { formula: fE, result: sumD + sumDelta };
      row.getCell(5).numFmt = plnFmt;
      row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.addSumPairCheck(5, rIdx, `D${rIdx}`, `F${rIdx}`, sumD + sumDelta, fE);
    }
  };

  emitGrandRow(totRevRowIdx, totRevLbl, secRevRows, totalRevColD, totalRevColE, totalRevDelta, false);
  emitGrandRow(totExpRowIdx, totExpLbl, secExpRows, totalExpColD, totalExpColE, totalExpDelta, false);
  emitGrandRow(totNetRowIdx, totNetLbl, [], 0, 0, 0, true);

  // Auto-size columns
  const colConfigs =
    sheetMode === 'BUDGET'
      ? [{ min: 4, max: 5 }, { min: 10, max: 14 }, { min: 28, max: 48 }, { min: 18, max: 22 }, { min: 24, max: 52 }]
      : sheetMode === 'AMENDMENT'
      ? [
          { min: 4, max: 5 },
          { min: 10, max: 14 },
          { min: 28, max: 46 },
          { min: 18, max: 22 },
          { min: 18, max: 22 },
          { min: 18, max: 22 },
          { min: 16, max: 22 },
          { min: 24, max: 52 }
        ]
      : [
          { min: 4, max: 5 },
          { min: 10, max: 14 },
          { min: 28, max: 46 },
          { min: 18, max: 22 },
          { min: 18, max: 22 },
          { min: 18, max: 22 },
          { min: 10, max: 14 },
          { min: 24, max: 52 }
        ];
  applyColumnWidths(ws, colConfigs);
  registerSheetBoundsAndRowHeights(ws, totalCols, totNetRowIdx);
  verifier.verifyAll();
  return verifier;
}

/**
 * Renders the Opening Balance (`BUDGET`) or Balances & Current Funds (`EXECUTION`) tab.
 */
function renderBalanceSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    budget: AnnualBudget;
    isExecution: boolean;
    includeOpeningBalance: boolean;
    currentBalances?: CurrentBankBalances;
    lang: BudgetExportLanguage;
    numberDisplayFormat: 'STANDARD' | 'ACCOUNTING';
    dateStr: string;
    dateFormat: DateFormatOption;
  }
): void {
  const { budget, isExecution, includeOpeningBalance, currentBalances, lang, numberDisplayFormat, dateStr, dateFormat } = params;
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const plnFmt = numberDisplayFormat === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const hasOb = includeOpeningBalance && !!budget.openingBalances;
  const actualCurrent = isExecution ? (currentBalances || computeCurrentBankBalances(budget)) : undefined;

  const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  const verifier = new WorksheetFormulaVerifier(sheetName);

  const showBothCols = isExecution && hasOb;
  const totalCols = showBothCols ? 4 : 3;
  const lastCol = colLetter(totalCols);

  const title = isExecution
    ? (isEn ? 'BALANCES & CASH ASSETS' : isBoth ? 'BILANS I STAN ŚRODKÓW / BALANCES' : 'BILANS I STAN ŚRODKÓW')
    : (isEn ? 'OPENING BALANCE' : isBoth ? 'BILANS OTWARCIA / OPENING BALANCE' : 'BILANS OTWARCIA');

  const r1 = ws.getRow(1);
  r1.getCell(1).value = title;
  ws.mergeCells(`A1:${lastCol}1`);
  r1.height = 24;
  styleRowCells(r1, totalCols, { fill: EXCEL_FILL.BALANCE_HEADER, bold: true });
  r1.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };

  const obHeader = isEn ? 'Opening balance' : isBoth ? 'Bilans otwarcia / Opening' : 'Bilans otwarcia';
  const cbHeader = isEn ? `As of ${dateStr}` : isBoth ? `Stan na ${dateStr} / As of ${dateStr}` : `Stan na ${dateStr}`;
  const notesHeader = isEn ? 'Notes / NBP rate' : isBoth ? 'Uwagi / Kurs NBP / Notes' : 'Uwagi / Kurs NBP';
  const itemHeader = isEn ? 'Balance item' : isBoth ? 'Pozycja / Item' : 'Pozycja';

  const r2 = ws.getRow(2);
  r2.getCell(1).value = itemHeader;
  if (showBothCols) {
    r2.getCell(2).value = obHeader;
    r2.getCell(3).value = cbHeader;
    r2.getCell(4).value = notesHeader;
  } else {
    r2.getCell(2).value = isExecution ? cbHeader : obHeader;
    r2.getCell(3).value = notesHeader;
  }
  r2.height = 20;
  styleRowCells(r2, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });
  for (let c = 2; c <= (showBothCols ? 3 : 2); c++) {
    r2.getCell(c).alignment = { horizontal: 'right', vertical: 'middle' };
  }

  const ob = budget.openingBalances;
  const formatEurNote = (eurAmount: number, rate?: number, rateDate?: string): string => {
    const datePart = rateDate
      ? (isEn ? ' as of ' : isBoth ? ' z dnia / as of ' : ' z dnia ') + formatDateOption(rateDate, dateFormat)
      : '';
    const ratePart = rate
      ? ` (${isEn ? 'NBP rate' : isBoth ? 'kurs / rate NBP' : 'kurs NBP'}${datePart}: ${rate})`
      : '';
    return `${eurAmount.toFixed(2)} EUR${ratePart}`;
  };

  const obEurNote = ob?.bankEurStartingBalance
    ? formatEurNote(ob.bankEurStartingBalance, ob.eurExchangeRate, ob.eurExchangeDate)
    : '';
  const cbEurNote =
    actualCurrent && actualCurrent.bankEur !== undefined && actualCurrent.bankEur !== null
      ? formatEurNote(actualCurrent.bankEur, actualCurrent.eurExchangeRate, actualCurrent.eurExchangeDate)
      : '';

  const combinedEurNotes = showBothCols
    ? [
        obEurNote ? `${isEn ? 'Opening balance' : 'Bilans otwarcia'}: ${obEurNote}` : '',
        cbEurNote ? `${isEn ? 'As of ' + dateStr : 'Stan na ' + dateStr}: ${cbEurNote}` : ''
      ]
        .filter(Boolean)
        .join('\n')
    : (isExecution ? cbEurNote : obEurNote);

  interface BalanceRowDef {
    label: string;
    ob?: number | null;
    cb?: number | null;
    note?: string;
    isTotal?: boolean;
    isMemo?: boolean;
  }

  const dataRows: BalanceRowDef[] = [];
  if (showBothCols && ob && actualCurrent) {
    dataRows.push({ label: isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN', ob: ob.bankPln || 0, cb: actualCurrent.bankPln || 0 });
    dataRows.push({ label: isEn ? 'Bank account EUR (in PLN)' : 'Stan konta bankowego EUR (w PLN)', ob: ob.bankEurInPln || 0, cb: actualCurrent.bankEurInPln || 0, note: combinedEurNotes });
    dataRows.push({ label: isEn ? 'Term deposits' : 'Lokaty terminowe', ob: ob.termDepositsStartingBalance || 0, cb: actualCurrent.termDepositsPln || 0 });
    dataRows.push({
      label: isEn ? 'Total funds' : isBoth ? 'Łączne środki / Total funds' : 'Łączne środki',
      ob: (ob.bankPln || 0) + (ob.bankEurInPln || 0) + (ob.termDepositsStartingBalance || 0),
      cb: (actualCurrent.bankPln || 0) + (actualCurrent.bankEurInPln || 0) + (actualCurrent.termDepositsPln || 0),
      isTotal: true
    });
    dataRows.push({
      label: isEn ? 'Section sub-account reserves' : 'Środki zarezerwowane na subkonta sekcji',
      ob: ob.sectionReservesStartingBalance || 0,
      cb: actualCurrent.sectionReservesPln ?? 0,
      note: isEn ? 'Included in bank account balance' : isBoth ? 'Ujęte w stanie konta bankowego / Included in bank balance' : 'Ujęte w stanie konta bankowego',
      isMemo: true
    });
  } else if (isExecution && actualCurrent) {
    dataRows.push({ label: isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN', cb: actualCurrent.bankPln || 0 });
    dataRows.push({ label: isEn ? 'Bank account EUR (in PLN)' : 'Stan konta bankowego EUR (w PLN)', cb: actualCurrent.bankEurInPln || 0, note: combinedEurNotes });
    dataRows.push({ label: isEn ? 'Term deposits' : 'Lokaty terminowe', cb: actualCurrent.termDepositsPln || 0 });
    dataRows.push({
      label: isEn ? 'Total Current Cash Assets' : 'Łączny obecny stan środków',
      cb: (actualCurrent.bankPln || 0) + (actualCurrent.bankEurInPln || 0) + (actualCurrent.termDepositsPln || 0),
      isTotal: true
    });
    dataRows.push({
      label: isEn ? 'Section sub-account reserves' : 'Środki zarezerwowane na subkonta sekcji',
      cb: actualCurrent.sectionReservesPln ?? 0,
      note: isEn ? 'Included in bank account balance' : isBoth ? 'Ujęte w stanie konta bankowego / Included in bank balance' : 'Ujęte w stanie konta bankowego',
      isMemo: true
    });
  } else if (ob) {
    dataRows.push({ label: isEn ? 'Bank account PLN' : 'Stan konta bankowego PLN', ob: ob.bankPln || 0 });
    dataRows.push({ label: isEn ? 'Bank account EUR (in PLN)' : 'Stan konta bankowego EUR (w PLN)', ob: ob.bankEurInPln || 0, note: combinedEurNotes });
    dataRows.push({ label: isEn ? 'Term deposits' : 'Lokaty terminowe', ob: ob.termDepositsStartingBalance || 0 });
    dataRows.push({
      label: isEn ? 'Total Opening Balance' : 'Łączny bilans otwarcia',
      ob: (ob.bankPln || 0) + (ob.bankEurInPln || 0) + (ob.termDepositsStartingBalance || 0),
      isTotal: true
    });
    dataRows.push({
      label: isEn ? 'Section sub-account reserves' : 'Środki zarezerwowane na subkonta sekcji',
      ob: ob.sectionReservesStartingBalance || 0,
      note: isEn ? 'Included in bank account balance' : isBoth ? 'Ujęte w stanie konta bankowego / Included in bank balance' : 'Ujęte w stanie konta bankowego',
      isMemo: true
    });
  }

  const uniformRowHeight = combinedEurNotes.includes('\n') ? 34 : 22;
  const itemRowIndices: number[] = [];
  dataRows.forEach((item, idx) => {
    const rIdx = 3 + idx;
    const row = ws.getRow(rIdx);
    row.height = uniformRowHeight;
    row.getCell(1).value = item.label;
    styleRowCells(row, totalCols, {
      fill: item.isTotal ? EXCEL_FILL.BALANCE_HEADER : item.isMemo ? EXCEL_FILL.SUBGROUP : EXCEL_FILL.BALANCE_ROW,
      bold: !!item.isTotal,
      fontColor: item.isMemo ? FONT_COLOR.MUTED : FONT_COLOR.DARK,
      topBorder: item.isTotal ? BORDER_MEDIUM : BORDER_THIN,
      bottomBorder: item.isTotal ? BORDER_MEDIUM : BORDER_THIN
    });

    if (item.isTotal) {
      if (showBothCols) {
        const fOb = buildSumFormula('B', itemRowIndices);
        const fCb = buildSumFormula('C', itemRowIndices);
        setFormulaOrZero(row.getCell(2), fOb, item.ob || 0, plnFmt);
        setFormulaOrZero(row.getCell(3), fCb, item.cb || 0, plnFmt);
        if (fOb) verifier.addSumCheck(2, rIdx, itemRowIndices, item.ob || 0, fOb);
        if (fCb) verifier.addSumCheck(3, rIdx, itemRowIndices, item.cb || 0, fCb);
      } else {
        const val = isExecution ? (item.cb || 0) : (item.ob || 0);
        const f = buildSumFormula('B', itemRowIndices);
        setFormulaOrZero(row.getCell(2), f, val, plnFmt);
        if (f) verifier.addSumCheck(2, rIdx, itemRowIndices, val, f);
      }
      return;
    }

    if (!item.isMemo) {
      itemRowIndices.push(rIdx);
    }
    if (showBothCols) {
      if (item.ob !== undefined && item.ob !== null) {
        row.getCell(2).value = item.ob;
        row.getCell(2).numFmt = plnFmt;
        row.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.recordValue(2, rIdx, item.ob);
      }
      if (item.cb !== undefined && item.cb !== null) {
        row.getCell(3).value = item.cb;
        row.getCell(3).numFmt = plnFmt;
        row.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
        verifier.recordValue(3, rIdx, item.cb);
      }
      row.getCell(4).value = item.note || '';
      row.getCell(4).alignment = { wrapText: true, vertical: 'middle' };
    } else {
      const val = isExecution ? (item.cb ?? 0) : (item.ob ?? 0);
      row.getCell(2).value = val;
      row.getCell(2).numFmt = plnFmt;
      row.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' };
      verifier.recordValue(2, rIdx, val);
      row.getCell(3).value = item.note || '';
      row.getCell(3).alignment = { wrapText: true, vertical: 'middle' };
    }
  });

  applyColumnWidths(
    ws,
    showBothCols
      ? [{ min: 38, max: 52 }, { min: 20, max: 24 }, { min: 20, max: 24 }, { min: 52, max: 72 }]
      : [{ min: 38, max: 52 }, { min: 20, max: 24 }, { min: 44, max: 68 }]
  );
  registerSheetBoundsAndRowHeights(ws, totalCols, 2 + dataRows.length);
  verifier.verifyAll();
}

/**
 * Renders the `Zmiany` (`Changes`) worksheet for an amendment draft or fallback historical amendment.
 */
function renderAmendmentChangesSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    title: string;
    subtitle: string;
    itemsDiff: BudgetAmendmentItem[];
    lang: BudgetExportLanguage;
    numberDisplayFormat: 'STANDARD' | 'ACCOUNTING';
    description?: string;
  }
): void {
  const { title, subtitle, itemsDiff, lang, numberDisplayFormat, description } = params;
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const plnFmt = numberDisplayFormat === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const signedPlnFmt = numberDisplayFormat === 'ACCOUNTING' ? SIGNED_ACCOUNTING_PLN_FORMAT : SIGNED_STANDARD_PLN_FORMAT;

  const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 3 }] });
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  const verifier = new WorksheetFormulaVerifier(sheetName);

  const totalCols = 8;
  const lastCol = colLetter(totalCols);

  const r1 = ws.getRow(1);
  r1.getCell(1).value = title;
  ws.mergeCells(`A1:${lastCol}1`);
  r1.height = 24;
  styleRowCells(r1, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true });
  r1.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };

  const r2 = ws.getRow(2);
  r2.getCell(1).value = subtitle;
  ws.mergeCells(`A2:${lastCol}2`);
  r2.height = 18;
  styleRowCells(r2, totalCols, { fill: EXCEL_FILL.HEADER_BG, fontColor: FONT_COLOR.MUTED });
  r2.getCell(1).font = { name: 'Calibri', size: 10, italic: true, color: { argb: FONT_COLOR.MUTED } };

  const headers = [
    isEn ? 'No.' : isBoth ? 'Nr / No.' : 'Nr',
    isEn ? 'Category / Group' : isBoth ? 'Kategoria / Grupa' : 'Kategoria / Grupa',
    isEn ? 'Line Name' : isBoth ? 'Nazwa pozycji / Line Name' : 'Nazwa pozycji',
    isEn ? 'Budgeted' : isBoth ? 'Zabudżetowano / Budgeted' : 'Zabudżetowano',
    isEn ? 'Amended' : isBoth ? 'Zmiana / Amended' : 'Zmiana',
    'Delta',
    isEn ? 'Change type' : isBoth ? 'Typ zmiany / Change type' : 'Typ zmiany',
    isEn ? 'Justification' : isBoth ? 'Uzasadnienie / Justification' : 'Uzasadnienie'
  ];

  const r3 = ws.getRow(3);
  headers.forEach((h, idx) => {
    const c = r3.getCell(idx + 1);
    c.value = h;
    const isNum = idx >= 3 && idx <= 5;
    c.alignment = { horizontal: isNum ? 'right' : 'left', vertical: 'middle' };
  });
  r3.height = 22;
  styleRowCells(r3, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });

  const revItems = (itemsDiff || []).filter((it) => it.type === 'REVENUE');
  const expItems = (itemsDiff || []).filter((it) => it.type !== 'REVENUE');

  const revRows: number[] = [];
  const expRows: number[] = [];
  let revBefore = 0, revAfter = 0, revDelta = 0;
  let expBefore = 0, expAfter = 0, expDelta = 0;

  let curRow = 4;

  const emitSectionHeader = (label: string, fill: string) => {
    const rIdx = curRow++;
    const row = ws.getRow(rIdx);
    row.getCell(1).value = label;
    ws.mergeCells(`A${rIdx}:${lastCol}${rIdx}`);
    row.height = 20;
    styleRowCells(row, totalCols, { fill, bold: true });
    row.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
  };

  const emitDiffItemRow = (it: BudgetAmendmentItem, isRev: boolean) => {
    const rIdx = curRow++;
    const row = ws.getRow(rIdx);
    const prev = it.previousAmount ?? it.currentAmount ?? 0;
    const prop = it.proposedAmount ?? it.newAmount ?? (prev + (it.deltaAmount || 0));
    const delta = prop - prev;
    const amStyle = getAmendmentFillAndFont(it.changeType);

    row.getCell(1).value = it.lineNumber || '';
    row.getCell(2).value = it.categoryPath || '';
    row.getCell(3).value = getLangText(it.lineName, lang);
    row.getCell(4).value = prev;
    row.getCell(4).numFmt = plnFmt;
    row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };
    verifier.recordValue(4, rIdx, prev);

    row.getCell(5).value = prop;
    row.getCell(5).numFmt = plnFmt;
    row.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
    verifier.recordValue(5, rIdx, prop);

    const fDelta = `E${rIdx}-D${rIdx}`;
    row.getCell(6).value = { formula: fDelta, result: delta };
    row.getCell(6).numFmt = signedPlnFmt;
    row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
    verifier.addDiffCheck(6, rIdx, `E${rIdx}`, `D${rIdx}`, delta, fDelta);

    row.getCell(7).value = getChangeTypeLabel(it.changeType, lang);
    row.getCell(8).value = it.explanation || it.justification || '';
    row.getCell(8).alignment = { wrapText: true, vertical: 'middle' };

    styleRowCells(row, totalCols, {
      fill: amStyle.fill,
      fontColor: amStyle.fontColor,
      strike: amStyle.strike
    });

    if (isRev) {
      revRows.push(rIdx);
      revBefore += prev;
      revAfter += prop;
      revDelta += delta;
    } else {
      expRows.push(rIdx);
      expBefore += prev;
      expAfter += prop;
      expDelta += delta;
    }
  };

  if (revItems.length > 0) {
    emitSectionHeader(isEn ? 'REVENUES' : isBoth ? 'PRZYCHODY / REVENUES' : 'PRZYCHODY', EXCEL_FILL.REV_SECTION);
    for (const it of revItems) {
      emitDiffItemRow(it, true);
    }
  }
  if (expItems.length > 0) {
    emitSectionHeader(isEn ? 'EXPENSES' : isBoth ? 'KOSZTY / EXPENSES' : 'KOSZTY', EXCEL_FILL.EXP_SECTION);
    for (const it of expItems) {
      emitDiffItemRow(it, false);
    }
  }

  const emitSummaryRow = (
    label: string,
    fill: string,
    rows: number[],
    sumBefore: number,
    sumAfter: number,
    sumDelta: number,
    netPair?: { revRow: number; expRow: number }
  ): number => {
    const rIdx = curRow++;
    const row = ws.getRow(rIdx);
    row.getCell(1).value = label;
    ws.mergeCells(`A${rIdx}:C${rIdx}`);
    styleRowCells(row, totalCols, { fill, bold: true, topBorder: netPair ? BORDER_MEDIUM : BORDER_THIN, bottomBorder: netPair ? BORDER_MEDIUM : BORDER_THIN });

    if (netPair) {
      const fD = `D${netPair.revRow}-D${netPair.expRow}`;
      const fE = `E${netPair.revRow}-E${netPair.expRow}`;
      const fF = `F${netPair.revRow}-F${netPair.expRow}`;
      row.getCell(4).value = { formula: fD, result: sumBefore };
      row.getCell(5).value = { formula: fE, result: sumAfter };
      row.getCell(6).value = { formula: fF, result: sumDelta };
      verifier.addDiffCheck(4, rIdx, `D${netPair.revRow}`, `D${netPair.expRow}`, sumBefore, fD);
      verifier.addDiffCheck(5, rIdx, `E${netPair.revRow}`, `E${netPair.expRow}`, sumAfter, fE);
      verifier.addDiffCheck(6, rIdx, `F${netPair.revRow}`, `F${netPair.expRow}`, sumDelta, fF);
    } else {
      const fD = buildSumFormula('D', rows);
      const fE = buildSumFormula('E', rows);
      const fF = buildSumFormula('F', rows);
      setFormulaOrZero(row.getCell(4), fD, sumBefore, plnFmt);
      setFormulaOrZero(row.getCell(5), fE, sumAfter, plnFmt);
      setFormulaOrZero(row.getCell(6), fF, sumDelta, signedPlnFmt);
      if (fD) verifier.addSumCheck(4, rIdx, rows, sumBefore, fD);
      if (fE) verifier.addSumCheck(5, rIdx, rows, sumAfter, fE);
      if (fF) verifier.addSumCheck(6, rIdx, rows, sumDelta, fF);
    }

    for (let c = 4; c <= 6; c++) {
      row.getCell(c).numFmt = c === 6 ? signedPlnFmt : plnFmt;
      row.getCell(c).alignment = { horizontal: 'right', vertical: 'middle' };
    }
    return rIdx;
  };

  const revSumRow = emitSummaryRow(
    isEn ? 'Revenue changes total' : isBoth ? 'Suma zmian: Przychody / Revenue' : 'Suma zmian: Przychody',
    EXCEL_FILL.REV_SECTION,
    revRows,
    revBefore,
    revAfter,
    revDelta
  );
  const expSumRow = emitSummaryRow(
    isEn ? 'Expense changes total' : isBoth ? 'Suma zmian: Koszty / Expense' : 'Suma zmian: Koszty',
    EXCEL_FILL.EXP_SECTION,
    expRows,
    expBefore,
    expAfter,
    expDelta
  );
  emitSummaryRow(
    isEn ? 'Net Budget Delta (Revenue - Expense)' : isBoth ? 'Delta netto / Net Delta' : 'Delta netto (Przychody - Koszty)',
    EXCEL_FILL.GRAND_TOTAL,
    [],
    revBefore - expBefore,
    revAfter - expAfter,
    revDelta - expDelta,
    { revRow: revSumRow, expRow: expSumRow }
  );

  let lastRowIdx = curRow - 1;
  if (description) {
    ws.getRow(curRow).height = 12;
    const noteRowIdx = curRow + 1;
    const noteRow = ws.getRow(noteRowIdx);
    noteRow.getCell(1).value = `${isEn ? 'Notes' : 'Uzasadnienie projektu'}: ${description}`;
    ws.mergeCells(`A${noteRowIdx}:${lastCol}${noteRowIdx}`);
    noteRow.getCell(1).font = { name: 'Calibri', size: 10, italic: true, color: { argb: FONT_COLOR.MUTED } };
    noteRow.height = 20;
    lastRowIdx = noteRowIdx;
  }

  const colConfigs = [
    { min: 10, max: 14 },
    { min: 22, max: 36 },
    { min: 26, max: 44 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 16, max: 22 },
    { min: 26, max: 52 }
  ];
  applyColumnWidths(ws, colConfigs);
  registerSheetBoundsAndRowHeights(ws, totalCols, lastRowIdx);
  verifier.verifyAll();
}

/**
 * Renders the `Niezabudżetowane przepływy` (`Unbudgeted flows`) summary worksheet in EXECUTION mode.
 */
function renderUnbudgetedCashFlowsSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  params: {
    budget: AnnualBudget;
    summary: UnbudgetedCashFlowsSummary;
    lang: BudgetExportLanguage;
    numberDisplayFormat: 'STANDARD' | 'ACCOUNTING';
    dateStr: string;
    dateFormat: DateFormatOption;
    budgetOrgName?: { en?: string; pl?: string };
  }
): void {
  const { budget, summary, lang, numberDisplayFormat, dateStr } = params;
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const yr = budget.year || new Date().getFullYear();
  const plnFmt = numberDisplayFormat === 'ACCOUNTING' ? ACCOUNTING_PLN_FORMAT : STANDARD_PLN_FORMAT;
  const signedPlnFmt = numberDisplayFormat === 'ACCOUNTING' ? SIGNED_ACCOUNTING_PLN_FORMAT : SIGNED_STANDARD_PLN_FORMAT;

  const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 3 }] });
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  const verifier = new WorksheetFormulaVerifier(sheetName);

  const totalCols = 3;
  const lastCol = colLetter(totalCols);

  const title = isEn
    ? `UNBUDGETED CASH FLOWS ${yr}`
    : isBoth
    ? `NIEZABUDŻETOWANE PRZEPŁYWY ${yr} / UNBUDGETED CASH FLOWS ${yr}`
    : `NIEZABUDŻETOWANE PRZEPŁYWY FINANSOWE ${yr}`;
  const subtitle = `${isEn ? 'As of' : isBoth ? 'Stan na dzień / As of' : 'Stan na dzień'}: ${dateStr}`;

  const r1 = ws.getRow(1);
  r1.getCell(1).value = title;
  ws.mergeCells(`A1:${lastCol}1`);
  r1.height = 24;
  styleRowCells(r1, totalCols, { fill: EXCEL_FILL.BALANCE_HEADER, bold: true });
  r1.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: FONT_COLOR.DARK } };

  const r2 = ws.getRow(2);
  r2.getCell(1).value = subtitle;
  ws.mergeCells(`A2:${lastCol}2`);
  r2.height = 18;
  styleRowCells(r2, totalCols, { fill: EXCEL_FILL.HEADER_BG, fontColor: FONT_COLOR.MUTED });
  r2.getCell(1).font = { name: 'Calibri', size: 10, italic: true, color: { argb: FONT_COLOR.MUTED } };

  const headers = [
    isEn ? 'Item' : isBoth ? 'Pozycja / Item' : 'Pozycja',
    isEn ? 'Amount' : isBoth ? 'Kwota / Amount' : 'Kwota',
    isEn ? 'Notes' : isBoth ? 'Uwagi / Notes' : 'Uwagi'
  ];

  const r3 = ws.getRow(3);
  headers.forEach((h, idx) => {
    const c = r3.getCell(idx + 1);
    c.value = h;
    c.alignment = { horizontal: idx === 1 ? 'right' : 'left', vertical: 'middle' };
  });
  r3.height = 22;
  styleRowCells(r3, totalCols, { fill: EXCEL_FILL.HEADER_BG, bold: true, bottomBorder: BORDER_MEDIUM });

  const opsLabel = (count: number) =>
    count > 0
      ? (isEn ? `Transactions count: ${count}` : isBoth ? `Liczba operacji / Count: ${count}` : `Liczba operacji: ${count}`)
      : (isEn ? 'None' : 'Brak');

  // Row 4: Suma niezabudżetowanych wpływów
  const r4 = ws.getRow(4);
  r4.getCell(1).value = isEn
    ? 'Total unbudgeted inflows'
    : isBoth
    ? 'Suma niezabudżetowanych wpływów / Total inflows'
    : 'Suma niezabudżetowanych wpływów';
  r4.getCell(2).value = summary.revenueTotalPln;
  r4.getCell(2).numFmt = plnFmt;
  r4.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' };
  verifier.recordValue(2, 4, summary.revenueTotalPln);
  r4.getCell(3).value = opsLabel(summary.revenues.length);
  r4.height = 22;
  styleRowCells(r4, totalCols, { fill: EXCEL_FILL.REV_SECTION, bold: true });

  // Row 5: Suma niezabudżetowanych wydatków
  const r5 = ws.getRow(5);
  r5.getCell(1).value = isEn
    ? 'Total unbudgeted outflows'
    : isBoth
    ? 'Suma niezabudżetowanych wydatków / Total outflows'
    : 'Suma niezabudżetowanych wydatków';
  r5.getCell(2).value = summary.expenseTotalPln;
  r5.getCell(2).numFmt = plnFmt;
  r5.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' };
  verifier.recordValue(2, 5, summary.expenseTotalPln);
  r5.getCell(3).value = opsLabel(summary.expenses.length);
  r5.height = 22;
  styleRowCells(r5, totalCols, { fill: EXCEL_FILL.EXP_SECTION, bold: true });

  // Row 6: Saldo niezabudżetowanych przepływów
  const r6 = ws.getRow(6);
  r6.getCell(1).value = isEn
    ? 'Net unbudgeted cash flows'
    : isBoth
    ? 'Saldo niezabudżetowanych przepływów / Net balance'
    : 'Saldo niezabudżetowanych przepływów';
  r6.getCell(2).value = { formula: 'B4-B5', result: summary.netResultPln };
  r6.getCell(2).numFmt = signedPlnFmt;
  r6.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' };
  verifier.addDiffCheck(2, 6, 'B4', 'B5', summary.netResultPln, 'B4-B5');
  r6.getCell(3).value = isEn ? 'Inflows - Outflows' : isBoth ? 'Wpływy - Wydatki / Inflows - Outflows' : 'Wpływy - Wydatki';
  r6.height = 22;
  styleRowCells(r6, totalCols, { fill: EXCEL_FILL.GRAND_TOTAL, bold: true, topBorder: BORDER_MEDIUM, bottomBorder: BORDER_MEDIUM });

  applyColumnWidths(ws, [
    { min: 40, max: 54 },
    { min: 20, max: 24 },
    { min: 26, max: 44 }
  ]);
  registerSheetBoundsAndRowHeights(ws, totalCols, 6);
  verifier.verifyAll();
}

/**
 * Generates an `.xlsx` workbook buffer and filename for the specified budget, export type, and language.
 */
export async function generateBudgetXlsxBuffer(
  budget: AnnualBudget,
  type: BudgetExportType,
  asOfDate?: string,
  lang: BudgetExportLanguage = 'pl',
  calculationMode: 'NET' | 'GROSS' = 'NET',
  numberDisplayFormat: 'STANDARD' | 'ACCOUNTING' = 'STANDARD',
  currentBalances?: CurrentBankBalances,
  dateFormat: DateFormatOption = DEFAULT_DATE_FORMAT,
  budgetOrgName?: { en?: string; pl?: string },
  previousYearBudget?: AnnualBudget | null,
  includeOpeningBalance: boolean = true,
  removedPrevYearOverrides?: RemovedPrevYearLineOverride[] | null,
  options?: BudgetXlsxExportOptions
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const ExcelJSModule = await loadExcelJs();
  const wb = new ExcelJSModule.Workbook();
  const yr = budget.year || new Date().getFullYear();
  const rawDateStr = asOfDate || new Date().toISOString().split('T')[0];
  const sheetDateFormat: DateFormatOption = 'DD.MM.YYYY';
  const dateStr = formatDateOption(rawDateStr, sheetDateFormat);
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const usedSheetNames = new Set<string>();

  const isExecution = type === 'EXECUTION';
  const hasPrevComp = !isExecution && !!previousYearBudget;
  const prevYr = previousYearBudget?.year || (yr - 1);

  const approvedAmendments = (budget.amendments || []).filter((a) => !a.status || a.status === 'APPROVED');
  const amendmentSnapshots = (budget.versionHistory || []).filter((v) => v.type === 'AMENDMENT');
  const initialSnapshot = (budget.versionHistory || []).find((v) => v.type === 'INITIAL_ADOPTION');
  const includeAmendmentHistoryTabs =
    !options?.singleSnapshot &&
    !isExecution &&
    !hasPrevComp &&
    budget.status !== 'DRAFT' &&
    (approvedAmendments.length > 0 || amendmentSnapshots.length > 0);

  // 1. Primary sheet
  let mainSheetName: string;
  if (isExecution) {
    mainSheetName = isEn ? 'Budget execution' : isBoth ? 'Wykonanie - Execution' : 'Wykonanie budżetu';
  } else if (options?.singleSnapshot && options?.amendment) {
    const amNum = formatShortAmendmentNum(options.amendment.amendmentNumber);
    mainSheetName = (isEn ? `Amendment ${amNum}` : `Zmiana ${amNum}`).trim();
  } else if (includeAmendmentHistoryTabs) {
    mainSheetName = isEn ? 'Current plan' : isBoth ? 'Plan aktualny - Current' : 'Plan aktualny';
  } else {
    mainSheetName = 'Plan';
  }

  const singleSnapIsAmendment = !!(options?.singleSnapshot && options?.amendment);
  renderBudgetSheet(wb, makeUniqueSheetName(mainSheetName, usedSheetNames), {
    budget,
    categories: budget.categories || [],
    sheetMode: isExecution ? 'EXECUTION' : hasPrevComp ? 'PREV_COMP' : singleSnapIsAmendment ? 'AMENDMENT' : 'BUDGET',
    lang,
    calculationMode,
    numberDisplayFormat,
    dateStr,
    dateFormat: sheetDateFormat,
    budgetOrgName,
    previousYearBudget,
    removedPrevYearOverrides,
    amendment: options?.amendment,
    amendmentItems: options?.amendment?.items,
    previousSnapshot: options?.previousSnapshot,
    amendmentTitle: options?.amendment
      ? `${isEn ? 'Amendment' : 'Zmiana'} ${formatShortAmendmentNum(options.amendment.amendmentNumber)}`.trim()
      : undefined
  });

  // 2. Opening Balance / Balances & Funds sheet
  const hasOb = includeOpeningBalance && !!budget.openingBalances;
  if (hasOb || (isExecution && includeOpeningBalance)) {
    const balSheetName = isExecution
      ? (isEn ? 'Balances & funds' : isBoth ? 'Bilans i stan - Balances' : 'Bilans i stan środków')
      : (isEn ? 'Opening balance' : isBoth ? 'Bilans otwarcia - Opening' : 'Bilans otwarcia');
    renderBalanceSheet(wb, makeUniqueSheetName(balSheetName, usedSheetNames), {
      budget,
      isExecution,
      includeOpeningBalance,
      currentBalances,
      lang,
      numberDisplayFormat,
      dateStr,
      dateFormat: sheetDateFormat
    });
  }

  // 2b. Unbudgeted cash flows tab (EXECUTION mode when enabled)
  if (isExecution && options?.includeUnbudgetedCashFlows) {
    const ubSheetName = isEn
      ? 'Unbudgeted flows'
      : isBoth
      ? 'Niezabudżetowane - Flows'
      : 'Niezabudżetowane przepływy';
    renderUnbudgetedCashFlowsSheet(wb, makeUniqueSheetName(ubSheetName, usedSheetNames), {
      budget,
      summary: options.unbudgetedCashFlows || computeUnbudgetedCashFlows([], 1, rawDateStr),
      lang,
      numberDisplayFormat,
      dateStr,
      dateFormat: sheetDateFormat,
      budgetOrgName
    });
  }

  // 3. Version history / Amendment tabs (BUDGET mode with adopted amendments)
  if (includeAmendmentHistoryTabs) {
    if (initialSnapshot && initialSnapshot.categories?.length) {
      const initName = isEn ? 'Initial plan' : isBoth ? 'Plan pierwotny - Initial' : 'Plan pierwotny';
      renderBudgetSheet(wb, makeUniqueSheetName(initName, usedSheetNames), {
        budget: { ...budget, resolutionNumber: initialSnapshot.resolutionNumber, adoptedDate: initialSnapshot.adoptedDate, status: 'ADOPTED' } as AnnualBudget,
        categories: initialSnapshot.categories,
        sheetMode: 'BUDGET',
        lang,
        calculationMode,
        numberDisplayFormat,
        dateStr,
        dateFormat: sheetDateFormat,
        budgetOrgName
      });
    }

    // Order amendments chronologically (oldest -> newest)
    const orderedAmendments = [...approvedAmendments].sort((a, b) => {
      const dA = new Date(a.adoptedDate || a.date || a.createdAt || 0).getTime();
      const dB = new Date(b.adoptedDate || b.date || b.createdAt || 0).getTime();
      return dA - dB;
    });

    let prevSnap: BudgetVersionSnapshot | undefined = initialSnapshot;
    const itemsToProcess =
      orderedAmendments.length > 0
        ? orderedAmendments.map((am) => {
            const snap = amendmentSnapshots.find(
              (s) => (s.amendmentId && s.amendmentId === am.id) || (am.resolutionNumber && s.resolutionNumber === am.resolutionNumber)
            );
            return { am, snap };
          })
        : amendmentSnapshots.map((snap, idx) => ({
            am: {
              id: snap.amendmentId || snap.id,
              amendmentNumber: `${idx + 1}`,
              resolutionNumber: snap.resolutionNumber,
              date: snap.adoptedDate,
              adoptedDate: snap.adoptedDate,
              description: snap.description,
              status: 'APPROVED' as const,
              items: [],
              totalRevenueDelta: 0,
              totalExpenseDelta: 0,
              netBudgetDelta: 0
            },
            snap
          }));

    for (let i = 0; i < itemsToProcess.length; i++) {
      const { am, snap } = itemsToProcess[i];
      const amLabel = formatShortAmendmentNum(am.amendmentNumber, i + 1);
      const tabTitle = isEn ? `Amendment ${amLabel}` : `Zmiana ${amLabel}`;
      const safeTabName = makeUniqueSheetName(tabTitle, usedSheetNames);

      if (snap && Array.isArray(snap.categories) && snap.categories.length > 0) {
        renderBudgetSheet(wb, safeTabName, {
          budget: { ...budget, resolutionNumber: snap.resolutionNumber || am.resolutionNumber, adoptedDate: snap.adoptedDate || am.adoptedDate, status: 'AMENDED' } as AnnualBudget,
          categories: snap.categories,
          sheetMode: 'AMENDMENT',
          lang,
          calculationMode,
          numberDisplayFormat,
          dateStr,
          dateFormat: sheetDateFormat,
          budgetOrgName,
          amendment: am,
          amendmentItems: am.items,
          previousSnapshot: prevSnap,
          amendmentTitle: `${isEn ? 'Amendment' : 'Zmiana'} ${amLabel}`
        });
        prevSnap = snap;
      } else {
        const orgPl = budgetOrgName?.pl?.trim() || 'ESN Polska';
        const orgEn = budgetOrgName?.en?.trim() || 'ESN Poland';
        const fallbackTitle = isEn
          ? `${orgEn} Budget ${yr} — Amendment ${amLabel}`
          : isBoth
          ? `Budżet ${orgPl} ${yr} / ${orgEn} Budget ${yr} — Zmiana ${amLabel}`
          : `Budżet ${orgPl} ${yr} — Zmiana ${amLabel}`;
        renderAmendmentChangesSheet(wb, safeTabName, {
          title: fallbackTitle,
          subtitle: formatResolutionString(am.resolutionNumber || '', am.adoptedDate || am.date, lang, sheetDateFormat),
          itemsDiff: am.items || [],
          lang,
          numberDisplayFormat,
          description: am.description
        });
      }
    }
  }

  let filename: string;
  if (isExecution) {
    filename = isEn ? `budget_execution_${rawDateStr}.xlsx` : `budzet_wykonanie_${rawDateStr}.xlsx`;
  } else if (budget.status === 'DRAFT') {
    if (hasPrevComp) {
      filename = isEn ? `budget_draft_${yr}_vs_${prevYr}.xlsx` : `budzet_draft_${yr}_vs_${prevYr}.xlsx`;
    } else {
      filename = isEn ? `budget_draft_${yr}.xlsx` : `budzet_draft_${yr}.xlsx`;
    }
  } else {
    filename = isEn ? `budget_plan_${yr}.xlsx` : `budzet_plan_${yr}.xlsx`;
  }

  const buffer = await finalizeWorkbookBuffer(wb);
  return { buffer, filename };
}

/**
 * Generates a 2-tab `.xlsx` workbook for an amendment draft:
 * 1. `Zmiany` (`Changes`) — modified/added/removed lines table
 * 2. `Plan` — full budget plan with proposed amendments highlighted
 */
export async function generateAmendmentDraftXlsxBuffer(
  budget: AnnualBudget,
  itemsDiff: BudgetAmendmentItem[],
  options?: AmendmentDraftExportOptions
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  const ExcelJSModule = await loadExcelJs();
  const wb = new ExcelJSModule.Workbook();
  const yr = budget.year || new Date().getFullYear();
  const lang = options?.language || 'pl';
  const isEn = lang === 'en';
  const isBoth = lang === 'both';
  const sheetDateFormat: DateFormatOption = 'DD.MM.YYYY';
  const rawDateStr = options?.asOfDate || new Date().toISOString().substring(0, 10);
  const dateStr = formatDateOption(rawDateStr, sheetDateFormat);
  const numberDisplayFormat = options?.numberFormatMode || 'STANDARD';
  const usedSheetNames = new Set<string>();

  const title = isEn
    ? `Budget Amendment Proposal ${yr}`
    : isBoth
    ? `Projekt zmiany budżetu ${yr} / Budget Amendment Proposal ${yr}`
    : `Projekt zmiany budżetu ${yr}`;
  const resPart = options?.resolutionNumber ? ` | ${formatResolutionString(options.resolutionNumber, rawDateStr, lang, sheetDateFormat)}` : '';
  const subtitle = `${isEn ? 'Draft as of' : 'Stan na dzień'}: ${dateStr}${resPart}`;

  // Tab 1: Zmiany (Changes)
  const changesTabName = isEn ? 'Changes' : isBoth ? 'Zmiany - Changes' : 'Zmiany';
  renderAmendmentChangesSheet(wb, makeUniqueSheetName(changesTabName, usedSheetNames), {
    title,
    subtitle,
    itemsDiff: itemsDiff || [],
    lang,
    numberDisplayFormat,
    description: options?.description
  });

  // Tab 2: Plan (Full plan with draft changes highlighted)
  const draftCategories = options?.draftCategories || budget.draftAmendment?.draftCategories || budget.categories || [];
  renderBudgetSheet(wb, makeUniqueSheetName('Plan', usedSheetNames), {
    budget,
    categories: draftCategories,
    sheetMode: 'AMENDMENT',
    lang,
    calculationMode: 'NET',
    numberDisplayFormat,
    dateStr,
    dateFormat: sheetDateFormat,
    budgetOrgName: { en: options?.organisationNameEn, pl: options?.organisationNamePl },
    amendmentItems: itemsDiff || [],
    amendment: {
      id: 'draft',
      amendmentNumber: 'DRAFT',
      resolutionNumber: options?.resolutionNumber,
      date: rawDateStr,
      adoptedDate: rawDateStr,
      description: options?.description,
      status: 'DRAFT',
      items: itemsDiff || [],
      totalRevenueDelta: 0,
      totalExpenseDelta: 0,
      netBudgetDelta: 0
    },
    amendmentTitle: isEn ? 'Amendment Proposal' : isBoth ? 'Projekt zmiany / Amendment Proposal' : 'Projekt zmiany'
  });

  const filename = isEn ? `budget_changes_${yr}.xlsx` : `budzet_zmiany_${yr}.xlsx`;
  const buffer = await finalizeWorkbookBuffer(wb);
  return { buffer, filename };
}
