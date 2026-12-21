import { HandledError } from 'idea-aws';
import { FISCAL_YEAR_MIN } from '../models/configurations.model';

/**
 * Throws a 403 HandledError if the target financial year is explicitly closed in Configurations.
 */
export function assertYearOpenForMutation(
  configurations: { isYearClosed?: (year: number) => boolean } | undefined,
  year: number | undefined | null,
  onStatusCode?: (status: number) => void
): void {
  const yr = Number(year);
  if (!Number.isFinite(yr) || yr < FISCAL_YEAR_MIN) return;
  if (configurations?.isYearClosed?.(yr)) {
    onStatusCode?.(403);
    const err = new HandledError(`Forbidden - year ${Math.floor(yr)} is closed and archived`);
    (err as any).statusCode = 403;
    throw err;
  }
}
