/** Escapes a CSV cell for semicolon/comma delimited reports, normalizing CR/LF line breaks and neutralizing formula prefixes. */
export function escapeCsvCell(val: unknown): string {
  const normalized = String(val ?? '').replace(/[\r\n]+/g, ' ');
  const safe = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(normalized) ? `'${normalized}` : normalized;
  return `"${safe.replace(/"/g, '""')}"`;
}
