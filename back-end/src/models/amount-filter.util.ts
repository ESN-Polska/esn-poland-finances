/**
 * Shared helpers for amount range filtering across backend handlers/models and frontend subtabs.
 */

const AMOUNT_COMPARISON_EPSILON = 1e-6;

/**
 * Parses a localized amount filter bound string (e.g. `"1 234,56"` or `"1234.56"`)
 * into a finite non-negative number rounded to 2 decimal places, or `null` if blank/invalid.
 */
export function parseAmountFilterBound(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 100) / 100 : null;
  }
  const cleaned = String(raw)
    .trim()
    .replace(/[\s\u00A0]+/g, '')
    .replace(/,/g, '.');
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100) / 100;
}

/**
 * Normalizes an amount filter query param to a canonical string (e.g. `"397.41"`),
 * or empty string when unset/invalid.
 */
export function normalizeAmountFilterParam(raw: unknown): string {
  const parsed = parseAmountFilterBound(raw);
  return parsed !== null ? String(parsed) : '';
}

/**
 * Checks whether `Math.abs(amount)` falls within the inclusive `[amountFrom, amountTo]` bounds.
 */
export function matchesAmountRange(
  amount: unknown,
  amountFrom?: unknown,
  amountTo?: unknown
): boolean {
  const min = parseAmountFilterBound(amountFrom);
  const max = parseAmountFilterBound(amountTo);
  if (min === null && max === null) return true;
  const absVal = Math.abs(Number(amount) || 0);
  if (min !== null && absVal + AMOUNT_COMPARISON_EPSILON < min) return false;
  if (max !== null && absVal - AMOUNT_COMPARISON_EPSILON > max) return false;
  return true;
}
