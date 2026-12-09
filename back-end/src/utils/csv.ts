/** Escapes a CSV cell for semicolon/comma delimited reports, normalizing CR/LF line breaks. */
export function escapeCsvCell(val: unknown): string {
  return `"${String(val ?? '').replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`;
}
