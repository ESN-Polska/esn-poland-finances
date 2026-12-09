import axios from 'axios';
import { DEFAULT_TIMEZONE } from '../models/configurations.model';

export interface NbpRateEntry {
  no?: string;
  effectiveDate: string;
  mid: number;
}

export interface NbpRateResult {
  rate: number;
  date: string;
}

export type NbpRangeFetcher = (startDate: string, endDate: string) => Promise<NbpRateEntry[]>;

const rateCache = new Map<string, NbpRateResult | null>();

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Shifts an ISO YYYY-MM-DD date string by `deltaDays` in UTC without local-timezone drift.
 */
export function shiftIsoDate(isoDate: string, deltaDays: number): string | null {
  if (!ISO_DATE_RE.test(isoDate)) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  if (isNaN(dt.getTime())) return null;
  return dt.toISOString().substring(0, 10);
}

/**
 * Returns today's date (YYYY-MM-DD) in Europe/Warsaw (or UTC fallback).
 */
export function getWarsawTodayIso(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: DEFAULT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    return new Date().toISOString().substring(0, 10);
  }
}

/**
 * Selects the latest NBP Table A rate strictly BEFORE `targetDate` (last working day prior to `targetDate`).
 */
export function findLastRateBeforeDate(rates: NbpRateEntry[], targetDate: string): NbpRateResult | null {
  if (!Array.isArray(rates) || rates.length === 0 || !ISO_DATE_RE.test(targetDate)) {
    return null;
  }

  let best: NbpRateEntry | null = null;
  for (const entry of rates) {
    if (!entry?.effectiveDate || !ISO_DATE_RE.test(entry.effectiveDate)) continue;
    if (entry.effectiveDate >= targetDate) continue;
    const mid = Number(entry.mid);
    if (!isFinite(mid) || mid <= 0) continue;
    if (!best || entry.effectiveDate > best.effectiveDate) {
      best = { ...entry, mid };
    }
  }

  return best ? { rate: best.mid, date: best.effectiveDate } : null;
}

async function fetchTableARangeForCurrency(currency: string, startDate: string, endDate: string): Promise<NbpRateEntry[]> {
  const cleanCurrency = (currency || 'EUR').trim().toUpperCase();
  const url = `https://api.nbp.pl/api/exchangerates/rates/A/${cleanCurrency}/${startDate}/${endDate}/?format=JSON`;
  const resp = await axios.get(url, {
    timeout: 5000,
    headers: { Accept: 'application/json' },
    validateStatus: (status) => status >= 200 && status < 500
  });
  if (resp.status !== 200 || !Array.isArray(resp.data?.rates)) {
    return [];
  }
  return resp.data.rates;
}

async function defaultRangeFetcher(startDate: string, endDate: string): Promise<NbpRateEntry[]> {
  return fetchTableARangeForCurrency('EUR', startDate, endDate);
}

/**
 * Resolves the NBP Table A exchange rate (`currency` -> PLN) for the last working day strictly before `targetDate`.
 */
export async function resolveNbpRateBeforeDate(
  currency: string,
  targetDate: string,
  options?: { fetcher?: NbpRangeFetcher; todayIso?: string }
): Promise<NbpRateResult | null> {
  const cleanCurrency = (currency || 'EUR').trim().toUpperCase();
  if (!cleanCurrency || cleanCurrency === 'PLN') return null;

  const cleanDate = (targetDate || '').substring(0, 10);
  if (!ISO_DATE_RE.test(cleanDate)) return null;

  const cacheKey = `${cleanCurrency}:${cleanDate}`;
  if (!options?.fetcher && rateCache.has(cacheKey)) {
    return rateCache.get(cacheKey) || null;
  }

  const prevDay = shiftIsoDate(cleanDate, -1);
  if (!prevDay) return null;

  const todayIso = options?.todayIso || getWarsawTodayIso();
  const endDate = prevDay > todayIso ? todayIso : prevDay;
  // Query a 14-day window backwards to cover weekends and extended Polish bank holidays.
  const startDate = shiftIsoDate(endDate, -14);
  if (!startDate || startDate > endDate) return null;

  try {
    const rates = options?.fetcher
      ? await options.fetcher(startDate, endDate)
      : await fetchTableARangeForCurrency(cleanCurrency, startDate, endDate);
    const resolved = findLastRateBeforeDate(rates, cleanDate);
    if (!options?.fetcher && resolved) {
      rateCache.set(cacheKey, resolved);
    }
    return resolved;
  } catch (err) {
    console.warn(`Failed to fetch NBP ${cleanCurrency} rate before ${cleanDate}`, err);
    return null;
  }
}

/**
 * Resolves the NBP Table A EUR/PLN exchange rate for the last working day strictly before `targetDate`.
 */
export async function resolveNbpEurRateBeforeDate(
  targetDate: string,
  options?: { fetcher?: NbpRangeFetcher; todayIso?: string }
): Promise<NbpRateResult | null> {
  return resolveNbpRateBeforeDate('EUR', targetDate, options);
}

/**
 * Batch-resolves NBP Table A EUR/PLN exchange rates (last working day before each target date)
 * using ≤ 90-day range queries so an entire year resolves in just a few HTTP requests.
 */
export async function resolveNbpEurRatesForDates(
  targetDates: string[],
  options?: { fetcher?: NbpRangeFetcher; todayIso?: string }
): Promise<Map<string, NbpRateResult | null>> {
  const results = new Map<string, NbpRateResult | null>();
  const pendingDates: string[] = [];
  const seen = new Set<string>();

  for (const raw of targetDates || []) {
    const d = (raw || '').substring(0, 10);
    if (!ISO_DATE_RE.test(d) || seen.has(d)) continue;
    seen.add(d);

    const cacheKey = `EUR:${d}`;
    if (!options?.fetcher && rateCache.has(cacheKey)) {
      results.set(d, rateCache.get(cacheKey) || null);
    } else {
      pendingDates.push(d);
    }
  }

  if (pendingDates.length === 0) return results;

  pendingDates.sort();
  const todayIso = options?.todayIso || getWarsawTodayIso();
  const fetcher = options?.fetcher || defaultRangeFetcher;

  // Group sorted dates into windows of at most 75 days so [min-14d, max-1d] stays <= 90 days (NBP API limit is 93)
  const windows: string[][] = [];
  let currentWindow: string[] = [];
  let windowLimitEnd: string | null = null;

  for (const d of pendingDates) {
    if (currentWindow.length === 0) {
      currentWindow.push(d);
      windowLimitEnd = shiftIsoDate(d, 75);
    } else if (windowLimitEnd && d <= windowLimitEnd) {
      currentWindow.push(d);
    } else {
      windows.push(currentWindow);
      currentWindow = [d];
      windowLimitEnd = shiftIsoDate(d, 75);
    }
  }
  if (currentWindow.length > 0) {
    windows.push(currentWindow);
  }

  await Promise.all(
    windows.map(async (winDates) => {
      const firstDate = winDates[0];
      const lastDate = winDates[winDates.length - 1];
      const prevOfLast = shiftIsoDate(lastDate, -1) || lastDate;
      const endDate = prevOfLast > todayIso ? todayIso : prevOfLast;
      const startDate = shiftIsoDate(firstDate, -14);

      if (!startDate || startDate > endDate) {
        for (const d of winDates) {
          results.set(d, null);
        }
        return;
      }

      try {
        const rates = await fetcher(startDate, endDate);
        for (const d of winDates) {
          const resolved = findLastRateBeforeDate(rates, d);
          results.set(d, resolved);
          if (!options?.fetcher && resolved) {
            rateCache.set(`EUR:${d}`, resolved);
          }
        }
      } catch (err) {
        console.warn(`Failed to batch-fetch NBP EUR rates for ${startDate}..${endDate}`, err);
        for (const d of winDates) {
          results.set(d, null);
        }
      }
    })
  );

  return results;
}

export function clearNbpRateCache(): void {
  rateCache.clear();
}
