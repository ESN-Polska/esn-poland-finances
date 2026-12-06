/**
 * Browser- and Node-safe helpers for case- and diacritic-insensitive text search.
 * Handles Polish characters (ą, ć, ę, ł, ń, ó, ś, ź, ż) as well as other Latin diacritics.
 */

export function normalizeSearchText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function matchesSearch(haystack: unknown, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (haystack === null || haystack === undefined) return false;
  return normalizeSearchText(haystack).includes(normalizedQuery);
}
