export interface OcrFieldUndoEntry {
  fieldId: string;
  targetEl?: HTMLElement | null;
  isCurrentValueApplied: () => boolean;
  undo: () => void;
}

/**
 * Builds a canonical field identifier for `data-ocr-field` elements, optionally scoped by row index.
 */
export function buildOcrFieldId(key: string | null | undefined, index?: string | number | null): string {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) return '';
  if (index === null || index === undefined || index === '') return cleanKey;
  const numIdx = Number(index);
  return Number.isInteger(numIdx) && numIdx >= 0 ? `${cleanKey}:${numIdx}` : cleanKey;
}

/**
 * Compares previous/applied field values safely across strings, numbers, null, and undefined.
 */
export function areOcrFieldValuesEqual(a: unknown, b: unknown): boolean {
  const emptyA = a === undefined || a === null || a === '';
  const emptyB = b === undefined || b === null || b === '';
  if (emptyA && emptyB) return true;
  if (emptyA !== emptyB) return false;
  if (typeof a === 'number' || typeof b === 'number') {
    const numA = Number(a);
    const numB = Number(b);
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
      return Math.abs(numA - numB) < 1e-6;
    }
  }
  return String(a) === String(b);
}

/**
 * Per-form LIFO undo tracker for OCR click-to-fill operations (triggered on Ctrl+Z / Cmd+Z).
 * Native browser undo remains untouched when the user has manually edited the field afterward
 * or when focusing unrelated inputs.
 */
export class OcrFieldUndoTracker {
  private stack: OcrFieldUndoEntry[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries: number = 50) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public push(entry: OcrFieldUndoEntry): void {
    this.stack.push(entry);
    if (this.stack.length > this.maxEntries) {
      this.stack.shift();
    }
  }

  public clear(): void {
    this.stack = [];
  }

  public removeByPrefix(prefix: string): void {
    if (!prefix) return;
    this.stack = this.stack.filter((entry) => !entry.fieldId.startsWith(prefix));
  }

  public get length(): number {
    return this.stack.length;
  }

  /**
   * Handles a keyboard event inside the form container. Returns true when an OCR change was undone.
   */
  public handleKeydown(event: KeyboardEvent): boolean {
    const isUndoShortcut =
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      String(event.key || '').toLowerCase() === 'z';
    if (!isUndoShortcut || this.stack.length === 0) {
      return false;
    }

    const target = event.target as HTMLElement | null;
    const focusedOcrEl = target?.closest?.('[data-ocr-field]') as HTMLElement | null;
    if (focusedOcrEl) {
      const fieldId = buildOcrFieldId(
        focusedOcrEl.getAttribute('data-ocr-field'),
        focusedOcrEl.getAttribute('data-ocr-index')
      );
      if (!fieldId) return false;

      for (let i = this.stack.length - 1; i >= 0; i--) {
        const candidate = this.stack[i];
        if (candidate.fieldId !== fieldId) continue;
        if (!candidate.isCurrentValueApplied()) {
          return false;
        }
        this.stack.splice(i, 1);
        event.preventDefault();
        event.stopPropagation();
        candidate.undo();
        (candidate.targetEl || focusedOcrEl).focus?.();
        return true;
      }
      return false;
    }

    // Do not intercept native Ctrl+Z inside non-OCR form inputs
    if (target?.closest?.('input, textarea, select')) {
      return false;
    }

    const top = this.stack[this.stack.length - 1];
    if (!top || !top.isCurrentValueApplied()) {
      return false;
    }
    this.stack.pop();
    event.preventDefault();
    event.stopPropagation();
    top.undo();
    top.targetEl?.focus?.();
    return true;
  }
}
