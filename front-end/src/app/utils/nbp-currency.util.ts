export interface NbpClientRateResult {
  rate: number;
  date: string;
}

const nbpRateCache = new Map<string, NbpClientRateResult | null>();

function toIsoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function fetchNbpRangeRates(
  currency: string,
  startIso: string,
  endIso: string
): Promise<Array<{ effectiveDate: string; mid: number }>> {
  const resp = await fetch(
    `https://api.nbp.pl/api/exchangerates/rates/A/${currency}/${startIso}/${endIso}/?format=JSON`
  );
  if (!resp.ok) return [];
  const data = await resp.json();
  return Array.isArray(data?.rates) ? data.rates : [];
}

/**
 * Fetches NBP Table A average rate (`currency` -> PLN) for the last working day strictly before `targetIsoDate`.
 */
export async function fetchNbpRateBeforeDate(
  currency: string,
  targetIsoDate: string
): Promise<NbpClientRateResult | null> {
  const cleanCurrency = (currency || 'EUR').trim().toUpperCase();
  const cleanDate = (targetIsoDate || '').substring(0, 10);
  if (!cleanCurrency || cleanCurrency === 'PLN' || !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return null;
  }

  const cacheKey = `before:${cleanCurrency}:${cleanDate}`;
  if (nbpRateCache.has(cacheKey)) {
    return nbpRateCache.get(cacheKey) || null;
  }

  const [y, m, d] = cleanDate.split('-').map(Number);
  const prevDt = new Date(Date.UTC(y, m - 1, d - 1));
  const todayIso = toIsoDate(new Date());
  const prevIso = toIsoDate(prevDt);
  const endIso = prevIso > todayIso ? todayIso : prevIso;
  const [ey, em, ed] = endIso.split('-').map(Number);
  const startIso = toIsoDate(new Date(Date.UTC(ey, em - 1, ed - 21)));
  if (startIso > endIso) return null;

  try {
    const rates = await fetchNbpRangeRates(cleanCurrency, startIso, endIso);
    const valid = rates
      .filter((r) => r?.effectiveDate && r.effectiveDate < cleanDate && Number(r.mid) > 0)
      .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    const latest = valid[valid.length - 1];
    if (!latest) return null;
    const res = { rate: Number(latest.mid), date: latest.effectiveDate };
    nbpRateCache.set(cacheKey, res);
    return res;
  } catch {
    return null;
  }
}

/**
 * Fetches NBP Table A average rate (`currency` -> PLN) for the last working day on or before `targetDate`.
 */
export async function fetchNbpRateOnOrBefore(
  currency: string,
  targetDate?: string | Date
): Promise<NbpClientRateResult | null> {
  const cleanCurrency = (currency || 'EUR').trim().toUpperCase();
  if (!cleanCurrency || cleanCurrency === 'PLN') return null;

  const todayIso = toIsoDate(new Date());
  let endIso = todayIso;
  if (targetDate instanceof Date && !isNaN(targetDate.getTime())) {
    const dtIso = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(targetDate.getDate()).padStart(2, '0')}`;
    if (dtIso < endIso) endIso = dtIso;
  } else if (typeof targetDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(targetDate)) {
    const strIso = targetDate.substring(0, 10);
    if (strIso < endIso) endIso = strIso;
  }

  const cacheKey = `onOrBefore:${cleanCurrency}:${endIso}`;
  if (nbpRateCache.has(cacheKey)) {
    return nbpRateCache.get(cacheKey) || null;
  }

  const [ey, em, ed] = endIso.split('-').map(Number);
  const startIso = toIsoDate(new Date(Date.UTC(ey, em - 1, ed - 21)));

  try {
    const rates = await fetchNbpRangeRates(cleanCurrency, startIso, endIso);
    const valid = rates
      .filter((r) => r?.effectiveDate && r.effectiveDate <= endIso && Number(r.mid) > 0)
      .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    const latest = valid[valid.length - 1];
    if (!latest) return null;
    const res = { rate: Number(latest.mid), date: latest.effectiveDate };
    nbpRateCache.set(cacheKey, res);
    return res;
  } catch {
    return null;
  }
}

/**
 * Fetches NBP Table A average rate (`currency` -> PLN) for the last working day strictly before today.
 */
export async function fetchNbpRateBeforeToday(currency: string = 'EUR'): Promise<NbpClientRateResult | null> {
  return fetchNbpRateBeforeDate(currency, toIsoDate(new Date()));
}
