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

  const cacheKey = `${cleanCurrency}:${cleanDate}`;
  if (nbpRateCache.has(cacheKey)) {
    return nbpRateCache.get(cacheKey) || null;
  }

  const [y, m, d] = cleanDate.split('-').map(Number);
  const prevDt = new Date(Date.UTC(y, m - 1, d - 1));
  const todayIso = toIsoDate(new Date());
  const prevIso = toIsoDate(prevDt);
  const endIso = prevIso > todayIso ? todayIso : prevIso;
  const [ey, em, ed] = endIso.split('-').map(Number);
  const startIso = toIsoDate(new Date(Date.UTC(ey, em - 1, ed - 14)));
  if (startIso > endIso) return null;

  try {
    const resp = await fetch(
      `https://api.nbp.pl/api/exchangerates/rates/A/${cleanCurrency}/${startIso}/${endIso}/?format=JSON`
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const rates: Array<{ effectiveDate: string; mid: number }> = Array.isArray(data?.rates) ? data.rates : [];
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
 * Fetches NBP Table A average rate (`currency` -> PLN) for the last working day strictly before today.
 */
export async function fetchNbpRateBeforeToday(currency: string = 'EUR'): Promise<NbpClientRateResult | null> {
  return fetchNbpRateBeforeDate(currency, toIsoDate(new Date()));
}
