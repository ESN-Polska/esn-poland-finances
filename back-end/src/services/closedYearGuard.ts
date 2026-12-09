import { HandledError } from 'idea-aws';
import { Configurations, FISCAL_YEAR_MIN } from '../models/configurations.model';

/**
 * Throws a 403 HandledError if the target financial year is explicitly closed in Configurations.
 */
export function assertYearOpenForMutation(
  configurations: Configurations | undefined,
  year: number | undefined | null
): void {
  const yr = Number(year);
  if (!Number.isFinite(yr) || yr < FISCAL_YEAR_MIN) return;
  if (configurations?.isYearClosed?.(yr)) {
    throw new HandledError(`Forbidden - year ${Math.floor(yr)} is closed and archived`);
  }
}
