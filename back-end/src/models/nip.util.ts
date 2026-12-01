/**
 * Browser- and Node-safe helpers for Polish NIP normalization and checksum validation.
 */

export function normalizeNip(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  const withoutPrefix = cleaned.startsWith('PL') ? cleaned.slice(2) : cleaned;
  return /^\d{10}$/.test(withoutPrefix) ? withoutPrefix : '';
}

export function normalizeTaxId(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (!cleaned) return '';
  if (/^PL\d{10}$/.test(cleaned)) {
    return cleaned.slice(2);
  }
  return cleaned;
}

export function isValidPolishNip(raw?: string | null): boolean {
  const nip = normalizeNip(raw);
  if (!nip || /^0+$/.test(nip)) return false;

  const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += Number(nip[i]) * weights[i];
  }
  const checksum = sum % 11;
  if (checksum === 10) return false;
  return checksum === Number(nip[9]);
}

export function normalizeNipList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const unique = new Set<string>();
  for (const item of rawList) {
    const normalized = normalizeNip(typeof item === 'string' ? item : String(item ?? ''));
    if (normalized) {
      unique.add(normalized);
    }
  }
  return Array.from(unique);
}

export function formatNip(raw?: string | null): string {
  const nip = normalizeNip(raw);
  if (!nip) return (raw || '').trim();
  return `${nip.slice(0, 3)}-${nip.slice(3, 6)}-${nip.slice(6, 8)}-${nip.slice(8, 10)}`;
}
