import { HandledError } from 'idea-aws';
import { Configurations } from '../models/configurations.model';

/**
 * Throws a 403 HandledError if the target financial year is explicitly closed in Configurations.
 */
export function assertYearOpenForMutation(
  configurations: Configurations | undefined,
  year: number | undefined | null
): void {
  const yr = Number(year);
  if (!Number.isFinite(yr) || yr < 1900) return;
  if (configurations?.isYearClosed?.(yr)) {
    throw new HandledError(`Forbidden - year ${Math.floor(yr)} is closed and archived`);
  }
}
