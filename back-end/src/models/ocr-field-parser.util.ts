export type OcrTargetFieldKind =
  | 'text'
  | 'date'
  | 'amount'
  | 'nip'
  | 'invoiceNumber'
  | 'ksefNumber'
  | 'partyName';

/**
 * Parses a localized numeric string (Polish space/dot thousands + comma decimal,
 * or standard dot decimal) cleanly without regex truncation edge cases.
 */
export function parseOcrLocaleNumber(raw: string | number | null | undefined): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : undefined;
  }

  let cleaned = String(raw)
    .replace(/[\u00a0\s]/g, '')
    .replace(/[^\d,.\-+]/g, '');

  if (!cleaned) return undefined;

  // Handle leading minus/plus and strip any trailing punctuation
  const signMatch = cleaned.match(/^[+-]?/);
  const sign = signMatch?.[0] === '-' ? '-' : '';
  cleaned = cleaned.replace(/^[+-]+/, '');
  if (!cleaned) return undefined;

  // Strip stray leading/trailing separators
  cleaned = cleaned.replace(/^[.,]+|[.,]+$/g, '');
  if (!cleaned) return undefined;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length > 2) {
      cleaned = parts.join('');
    } else {
      cleaned = cleaned.replace(',', '.');
    }
  } else if (hasDot) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      const last = parts.pop()!;
      cleaned = parts.join('') + (last.length <= 2 ? `.${last}` : last);
    }
  }

  const num = Number(`${sign}${cleaned}`);
  if (!Number.isFinite(num)) return undefined;
  return Math.round(num * 100) / 100;
}

/**
 * Extracts and normalizes a calendar date into ISO YYYY-MM-DD from OCR text.
 */
export function extractOcrIsoDate(raw: string | undefined): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;

  // 1. YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD
  const isoMatch = s.match(/\b((?:19|20)\d{2})[-./](0?[1-9]|1[0-2])[-./](0?[1-9]|[12]\d|3[01])\b/);
  if (isoMatch) {
    const y = isoMatch[1];
    const m = isoMatch[2].padStart(2, '0');
    const d = isoMatch[3].padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // 2. DD.MM.YYYY / DD-MM-YYYY / DD/MM/YYYY
  const euMatch = s.match(/\b(0?[1-9]|[12]\d|3[01])[-./](0?[1-9]|1[0-2])[-./]((?:19|20)\d{2})\b/);
  if (euMatch) {
    const d = euMatch[1].padStart(2, '0');
    const m = euMatch[2].padStart(2, '0');
    const y = euMatch[3];
    return `${y}-${m}-${d}`;
  }

  return null;
}

/**
 * Extracts and normalizes a numeric monetary amount (supports currency suffixes like "1 234,56 PLN").
 */
export function extractOcrAmount(raw: string | undefined): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;

  // Look for signed number token first (handles "Razem: 1 234,56 PLN")
  const match = s.match(/[-+]?\d[\d\s\u00a0.,]*\d|[-+]?\d/);
  if (!match) return null;

  const parsed = parseOcrLocaleNumber(match[0]);
  return parsed !== undefined ? parsed : null;
}

/**
 * Extracts a Tax ID / NIP cleanly (strips "NIP:", whitespace, hyphens, and optional PL prefix for 10-digit NIP).
 */
export function extractOcrTaxId(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if (!s) return '';

  // Remove common prefixes/punctuation around NIP/VAT numbers (including Belgian dots like BE.0876.728.263)
  const stripped = s
    .replace(/^(?:nip|vat(?:\s*(?:id|number|no\.?))?|tax\s*(?:id|number))\s*[:#-]?\s*/i, '')
    .replace(/[\s.-]+/g, '')
    .toUpperCase();

  if (/^PL\d{10}$/.test(stripped)) {
    return stripped.slice(2);
  }
  if (/^\d{10}$/.test(stripped)) {
    return stripped;
  }

  const euVatMatch = stripped.match(/[A-Z]{2}[A-Z0-9]{6,14}/);
  if (euVatMatch) {
    if (/^PL\d{10}$/.test(euVatMatch[0])) {
      return euVatMatch[0].slice(2);
    }
    return euVatMatch[0];
  }

  const bareTenDigits = stripped.match(/\b(\d{10})\b/);
  if (bareTenDigits) {
    return bareTenDigits[1];
  }

  return stripped.replace(/[^A-Z0-9]/g, '');
}

/**
 * Merges or replaces text field content (Shift+click appends with single space).
 */
export function mergeOcrTextValue(current: string | undefined, clicked: string, append: boolean): string {
  const next = String(clicked || '').replace(/\s+/g, ' ').trim();
  if (!next) return String(current || '');
  if (!append) return next;
  const prev = String(current || '').trim();
  return prev ? `${prev} ${next}` : next;
}

export interface SimpleOcrToken {
  page: number;
  text: string;
  kind: 'LINE' | 'WORD';
  bbox: { left: number; top: number; width: number; height: number };
  confidence?: number;
}

const STANDALONE_LABEL_PHRASES = new Set([
  'nazwa',
  'nazwa firmy',
  'nazwa skrocona',
  'nazwa towaru',
  'nazwa uslugi',
  'nazwa towaru lub uslugi',
  'nazwa towaru / uslugi',
  'towar lub usluga',
  'sprzedawca',
  'nabywca',
  'wystawca',
  'wystawil',
  'odbiorca',
  'odbierajacy',
  'platnik',
  'kontrahent',
  'podmiot1',
  'podmiot2',
  'firma',
  'adres',
  'opis',
  'tresc',
  'tytul',
  'dotyczy',
  'nr',
  'nr faktury',
  'numer faktury',
  'faktura',
  'faktura nr',
  'faktura vat',
  'faktura vat nr',
  'nr dokumentu',
  'numer dokumentu',
  'nr ksef',
  'numer ksef',
  'data nadania numeru ksef',
  'numer eori',
  'prefiks vat',
  'ksef',
  'nip',
  'vat id',
  'tax id',
  'data wystawienia',
  'data sprzedazy',
  'data wykonania',
  'data zaplaty',
  'z dnia',
  'dnia',
  'w dniu',
  'termin platnosci',
  'data platnosci',
  'metoda platnosci',
  'forma platnosci',
  'sposob platnosci',
  'informacja o platnosci',
  'miejsce wystawienia',
  'kod waluty',
  'waluta',
  'razem',
  'suma',
  'do zaplaty',
  'razem do zaplaty',
  'kwota naleznosci ogolem',
  'wartosc brutto',
  'wartosc netto',
  'kwota brutto',
  'kwota netto',
  'kwota vat',
  'kwota podatku',
  'kwota',
  'brutto',
  'netto',
  'vat',
  'slownie',
  'nr konta',
  'numer konta',
  'nr rachunku',
  'nr rachunku bankowego',
  'numer rachunku bankowego',
  'rachunek bankowy',
  'iban',
  'invoice number',
  'invoice no',
  'invoice',
  'issue date',
  'sale date',
  'date',
  'due date',
  'payment deadline',
  'client',
  'vat number',
  'vat no',
  'bic/swift',
  'ing bank',
  'wise bank',
  'seller',
  'buyer',
  'issuer',
  'recipient',
  'contractor',
  'total',
  'to pay',
  'taxable',
  'subtotal',
  'description'
]);

const KNOWN_COLON_LABEL_START_RE =
  /^(?:nazwa|sprzedawca|nabywca|wystawca|wystawił|wystawil|odbiorca|płatnik|platnik|kontrahent|firma|adres|opis|treść|tresc|tytuł|tytul|dotyczy|przedmiot|numer\s+|nr\s+|faktura\s+|ksef|nip|vat\s*(?:id|number|no)|tax\s*(?:id|number)|prefiks\s+|data\s+|termin\s+|metoda\s+|forma\s+|sposób\s+|sposob\s+|informacja\s+o\s+|miejsce\s+|kod\s+waluty|razem|suma|do\s+zapłaty|do\s+zaplaty|wartość\s+|wartosc\s+|kwota|brutto|netto|słownie|slownie|iban|bic\/swift|ing\s+bank|wise\s+bank|to\s+pay|invoice|issue|sale|due|payment|seller|buyer|issuer|recipient|contractor|total|description)/i;

const LEADING_INLINE_LABEL_RE =
  /^(?:z\s+dnia|w\s+dniu|nazwa(?:\s+(?:firmy|skrócona|skrocona|towaru(?:\s+lub\s+usługi|\s+lub\s+uslugi)?|usługi|uslugi))?|sprzedawca|nabywca|wystawca|wystawił|wystawil|odbiorca|płatnik|platnik|kontrahent|firma|adres|opis|treść|tresc|tytuł|tytul|dotyczy|przedmiot|numer\s+faktury|nr\s+faktury|faktura(?:\s+vat)?\s*nr\.?|nr\s+dokumentu|numer\s+dokumentu|nr\s+ksef|numer\s+ksef|data\s+nadania\s+numeru\s+ksef|numer\s+eori|prefiks\s+vat|ksef|nip|vat\s*(?:id|number|no\.?)|tax\s*(?:id|number)|data\s+wystawienia|data\s+sprzedaży|data\s+sprzedazy|data\s+zapłaty|data\s+zaplaty|termin\s+płatności|termin\s+platnosci|data\s+płatności|data\s+platnosci|metoda\s+płatności|metoda\s+platnosci|forma\s+płatności|forma\s+platnosci|informacja\s+o\s+płatności|informacja\s+o\s+platnosci|miejsce\s+wystawienia|kod\s+waluty|razem(?:\s+do\s+zapłaty|\s+do\s+zaplaty)?|suma|do\s+zapłaty|do\s+zaplaty|kwota\s+należności\s+ogółem|kwota\s+naleznosci\s+ogolem|wartość\s+(?:netto|brutto)|wartosc\s+(?:netto|brutto)|kwota(?:\s+(?:netto|brutto|vat|podatku))?|brutto|netto|vat|słownie|slownie|nr\s+rachunku(?:\s+bankowego)?|nr\s+konta|iban|bic\/swift|ing\s+bank|wise\s+bank|to\s+pay|invoice\s*(?:number|n[°ºo]\.?)|issue\s+date|sale\s+date|due\s+date|seller|buyer|issuer|recipient|contractor|total|description)\s*(?::\s*|\s+(?=[A-Z0-9ĄĆĘŁŃÓŚŹŻ]))/i;

function normalizeLabelCheck(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[°º]/g, 'o')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[:#.\-\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isColonLabelPrefix(phrase: string): boolean {
  const s = String(phrase || '').trim();
  if (!s.endsWith(':') || /\d{1,2}:\d{2}/.test(s) || /^https?:/i.test(s)) return false;
  if (s.length <= 28 && /^[A-Za-zÀ-ž0-9./()\-\s]+:$/.test(s)) return true;
  if (s.length <= 90 && KNOWN_COLON_LABEL_START_RE.test(s)) return true;
  return false;
}

function stripGenericColonPrefix(text: string): { prefixLen: number; remainder: string } | null {
  const s = String(text || '').trim();
  const colonIdx = s.indexOf(':');
  if (colonIdx < 2 || colonIdx > 88) return null;
  const before = s.slice(0, colonIdx + 1);
  if (!isColonLabelPrefix(before)) return null;
  const after = s.slice(colonIdx + 1).trim();
  if (!after) return null;
  return { prefixLen: s.length - after.length, remainder: after };
}

function clampBoxVal(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
}

/**
 * Groups word-level OCR tokens from a single page into semantic, label-stripped phrases:
 * - Strips invoice field prefixes ("Nazwa:", "Sprzedawca:", "NIP:", "Data wystawienia, z zastrzeżeniem...:", "z dnia", etc.)
 * - Merges nearby words on the same visual line into coherent phrases (full company or service names)
 * - Splits across table column gaps cleanly so amounts/dates remain individually clickable.
 */
export function buildContextAwareOcrTokens(rawPageTokens: SimpleOcrToken[]): SimpleOcrToken[] {
  if (!Array.isArray(rawPageTokens) || rawPageTokens.length === 0) return [];

  // Prefer WORD tokens when both LINE and WORD are present (Textract provides both)
  const wordTokens = rawPageTokens.filter((t) => t.kind === 'WORD' && (t.text || '').trim().length > 0);
  const baseTokens = wordTokens.length > 0 ? wordTokens : rawPageTokens.filter((t) => (t.text || '').trim().length > 0);
  if (baseTokens.length === 0) return [];

  // 1. Preprocess inline "Label: Value" tokens (common in digital PDF_TEXT items)
  const cleanedTokens: SimpleOcrToken[] = [];
  for (const tok of baseTokens) {
    let text = String(tok.text || '').trim();
    if (!text) continue;

    let { left, top, width, height } = tok.bbox;
    const colonSplit = stripGenericColonPrefix(text);
    const match = !colonSplit ? text.match(LEADING_INLINE_LABEL_RE) : null;

    if (colonSplit) {
      const ratio = Math.min(0.9, colonSplit.prefixLen / text.length);
      left = clampBoxVal(left + width * ratio);
      width = clampBoxVal(width * (1 - ratio));
      text = colonSplit.remainder;
    } else if (match && match[0].length < text.length) {
      const stripped = text.slice(match[0].length).trim();
      if (stripped.length > 0) {
        const ratio = Math.min(0.85, match[0].length / text.length);
        left = clampBoxVal(left + width * ratio);
        width = clampBoxVal(width * (1 - ratio));
        text = stripped;
      }
    }

    cleanedTokens.push({
      ...tok,
      text,
      bbox: { left, top, width, height }
    });
  }

  // 2. Cluster into visual lines using vertical center proximity
  const sortedByTop = [...cleanedTokens].sort((a, b) => a.bbox.top - b.bbox.top || a.bbox.left - b.bbox.left);
  const lines: SimpleOcrToken[][] = [];

  for (const tok of sortedByTop) {
    const cy = tok.bbox.top + tok.bbox.height / 2;
    let matchedLine: SimpleOcrToken[] | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      const ref = line[0];
      const refCy = ref.bbox.top + ref.bbox.height / 2;
      const tol = Math.max(0.008, Math.max(ref.bbox.height, tok.bbox.height) * 0.55);
      if (Math.abs(cy - refCy) <= tol) {
        matchedLine = line;
        break;
      }
    }
    if (matchedLine) {
      matchedLine.push(tok);
    } else {
      lines.push([tok]);
    }
  }

  // 3. Within each line: sort L->R, split on wide column gaps & strip field labels
  const result: SimpleOcrToken[] = [];

  for (const line of lines) {
    line.sort((a, b) => a.bbox.left - b.bbox.left);

    // Split line into column chunks first based on horizontal gap relative to font height
    const chunks: SimpleOcrToken[][] = [];
    let currentChunk: SimpleOcrToken[] = [];

    for (const tok of line) {
      if (currentChunk.length === 0) {
        currentChunk.push(tok);
        continue;
      }
      const prev = currentChunk[currentChunk.length - 1];
      const prevRight = prev.bbox.left + prev.bbox.width;
      const gap = tok.bbox.left - prevRight;
      const avgH = Math.max(0.01, (prev.bbox.height + tok.bbox.height) / 2);
      const colGapThreshold = Math.max(0.022, avgH * 1.45);

      if (gap > colGapThreshold) {
        chunks.push(currentChunk);
        currentChunk = [tok];
      } else {
        currentChunk.push(tok);
      }
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    // Strip label runs inside each chunk and emit clean merged tokens
    for (const chunk of chunks) {
      let startIdx = 0;

      // Strip leading label spans (handles both short labels and multi-word KSeF statutory labels ending in ":")
      while (startIdx < chunk.length) {
        let matchedEnd = -1;
        const maxLook = Math.min(chunk.length, startIdx + 12);
        for (let end = startIdx; end < maxLook; end++) {
          const phrase = chunk
            .slice(startIdx, end + 1)
            .map((t) => t.text)
            .join(' ');
          const norm = normalizeLabelCheck(phrase);
          const hasRemaining = end + 1 < chunk.length;
          if (end - startIdx <= 4 && STANDALONE_LABEL_PHRASES.has(norm)) {
            if (hasRemaining || phrase.trim().endsWith(':')) {
              matchedEnd = end;
            }
          } else if (hasRemaining && isColonLabelPrefix(phrase)) {
            matchedEnd = end;
          }
        }
        if (matchedEnd >= startIdx) {
          startIdx = matchedEnd + 1;
        } else {
          break;
        }
      }

      if (startIdx >= chunk.length) continue;

      const groups: SimpleOcrToken[][] = [];
      let activeGroup: SimpleOcrToken[] = [];

      for (let i = startIdx; i < chunk.length; i++) {
        const tok = chunk[i];
        const norm = normalizeLabelCheck(tok.text);
        const isInlineLabel =
          (isColonLabelPrefix(tok.text) || (STANDALONE_LABEL_PHRASES.has(norm) && tok.text.endsWith(':'))) &&
          i + 1 < chunk.length;

        if (isInlineLabel) {
          if (activeGroup.length > 0) {
            groups.push(activeGroup);
            activeGroup = [];
          }
          continue;
        }
        activeGroup.push(tok);
      }
      if (activeGroup.length > 0) {
        groups.push(activeGroup);
      }

      for (const grp of groups) {
        const mergedText = grp.map((t) => t.text).join(' ').replace(/\s+/g, ' ').trim();
        if (!mergedText) continue;

        const minLeft = Math.min(...grp.map((t) => t.bbox.left));
        const minTop = Math.min(...grp.map((t) => t.bbox.top));
        const maxRight = Math.max(...grp.map((t) => t.bbox.left + t.bbox.width));
        const maxBottom = Math.max(...grp.map((t) => t.bbox.top + t.bbox.height));

        result.push({
          page: grp[0].page,
          text: mergedText,
          kind: grp.length > 1 ? 'LINE' : grp[0].kind,
          bbox: {
            left: clampBoxVal(minLeft),
            top: clampBoxVal(minTop),
            width: clampBoxVal(maxRight - minLeft),
            height: clampBoxVal(maxBottom - minTop)
          }
        });
      }
    }
  }

  return result;
}

const PARTY_NOISE_PHRASES = new Set([
  'polska',
  'poland',
  'belgique',
  'belgium',
  'belgique/belgium',
  'warszawa',
  'warsaw',
  'krakow',
  'wroclaw',
  'bialystok',
  'brussels',
  'faktura podstawowa',
  'faktura korygujaca',
  'nota ksiegowa',
  'oryginal / kopia',
  'oryginal',
  'kopia',
  'zaplacono',
  'niezaplacone',
  'karta',
  'przelew',
  'gotowka',
  'pln',
  'eur',
  'usd',
  'tak',
  'nie',
  'szt',
  'krajowy system e-faktur',
  'szczegoly',
  'pozycje',
  'podsumowanie stawek podatku',
  'platnosc',
  'lp',
  'ilosc',
  'miara',
  'cena jedn brutto',
  'stawka podatku',
  'wartosc sprzedazy brutto',
  'wartosc sprzedazy vat',
  'uu id'
]);

/**
 * Returns true if a semantic OCR token matches the currently focused field type
 * for context highlighting (amounts, dates, NIPs, KSeF #, invoice #, party names, general text).
 */
export function isOcrTokenRelevantForFieldKind(
  tokenText: string,
  fieldKind: OcrTargetFieldKind | null | undefined
): boolean {
  const raw = String(tokenText || '').trim();
  if (!raw) return false;
  if (!fieldKind) return false;

  if (fieldKind === 'text') {
    const norm = normalizeLabelCheck(raw);
    return norm.length >= 2 && !STANDALONE_LABEL_PHRASES.has(norm);
  }

  if (fieldKind === 'date') {
    return extractOcrIsoDate(raw) !== null;
  }

  if (fieldKind === 'amount') {
    if (extractOcrIsoDate(raw) !== null) return false;
    // Reject invoice/legal numbers with slashes, percent VAT rates, postal codes (02-305), KSeF IDs, or long hashes/IBANs
    if (/[/%]/.test(raw) || /\b\d{2}-\d{3}\b/.test(raw)) return false;
    const strippedCurrency = raw.replace(/\b(?:PLN|EUR|USD|GBP|CHF|CZK|NOK|SEK|DKK|zł|zl)\b/gi, '').trim();
    if (!strippedCurrency) return false;
    // Reject tokens with letters attached to digits (e.g. 142A, 106na, WN73309110)
    if (/[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]/.test(strippedCurrency)) return false;
    const compactDigits = strippedCurrency.replace(/[^\d]/g, '');
    // Reject bare 8+ digit numbers without decimals (NIP = 10 digits, IBAN = 26 digits)
    const hasDecimalSep = /[,.]\d{1,2}$/.test(strippedCurrency);
    if (!hasDecimalSep && compactDigits.length >= 8) return false;
    // Reject multiple separate number groups like IBAN "32 1090 1883 0000..."
    const spaceGroups = strippedCurrency.split(/\s+/).filter(Boolean);
    if (spaceGroups.length >= 3 && !hasDecimalSep) return false;
    return extractOcrAmount(raw) !== null;
  }

  if (fieldKind === 'nip') {
    // Avoid matching long KSeF numbers or IBANs as NIPs
    if (raw.replace(/\s+/g, '').length > 22) return false;
    const clean = extractOcrTaxId(raw);
    return /^\d{10}$/.test(clean) || /^[A-Z]{2}\d{8,12}$/.test(clean);
  }

  if (fieldKind === 'ksefNumber') {
    return /\b\d{10}-\d{8}-[0-9A-Fa-f]{6,14}-[0-9A-Fa-f]{2}\b/.test(raw);
  }

  if (fieldKind === 'invoiceNumber') {
    if (extractOcrIsoDate(raw) !== null) return false;
    if (/\b\d{10}-\d{8}-[0-9A-Fa-f]{6,14}-[0-9A-Fa-f]{2}\b/.test(raw)) return false;
    if (/^https?:/i.test(raw) || /\b\d{2}-\d{3}\b/.test(raw) || /%/.test(raw)) return false;
    if (/\b(?:PLN|EUR|USD|GBP|CHF|CZK|zł|zl)\b/i.test(raw)) return false;
    // Reject amounts with comma/dot decimals like 20,07 or 8,675.00
    if (/^\d[\d\s.,]*[,.]\d{2}$/.test(raw)) return false;
    // Reject long hashes/IBANs/UUIDs/EORI
    if (raw.length > 28 || /^[0-9A-F]{20,}$/i.test(raw)) return false;
    // Typical invoice numbers: contains "/" with digits (WH/1529959/2026, 23/2026), or "-" with letters/digits, or 5-9 digit doc ID (22026095)
    if (/[A-Za-z0-9]+\/\d+|\d+\/[A-Za-z0-9]+/.test(raw) && !/\s{1,}/.test(raw.trim())) return true;
    if (/^[A-Za-z0-9]{1,8}[-/][A-Za-z0-9/-]{2,20}$/.test(raw) && /\d/.test(raw)) return true;
    if (/^\d{5,9}$/.test(raw)) return true;
    return false;
  }

  if (fieldKind === 'partyName') {
    if (raw.length < 3 || raw.length > 100) return false;
    if (extractOcrIsoDate(raw) !== null) return false;
    if (/^https?:/i.test(raw) || /@/.test(raw) || /%/.test(raw)) return false;
    if (/\b\d{10}-\d{8}-[0-9A-Fa-f]{6,14}-[0-9A-Fa-f]{2}\b/.test(raw)) return false;
    if (/^(?:PL|BE|DE|FR|NL|CZ|SK|GB)?[\s.-]*\d{8,}$/i.test(raw)) return false;
    if (isOcrTokenRelevantForFieldKind(raw, 'amount')) return false;
    if (isOcrTokenRelevantForFieldKind(raw, 'invoiceNumber')) return false;

    const norm = normalizeLabelCheck(raw);
    if (STANDALONE_LABEL_PHRASES.has(norm) || PARTY_NOISE_PHRASES.has(norm)) return false;
    // Must contain letters
    if (!/[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]{2,}/.test(raw)) return false;
    // Exclude obvious street address prefixes unless it also looks like company name
    if (/^(?:ul\.?|al\.?|aleja|os\.?|pl\.?|plac|rue)\s+/i.test(raw)) return false;
    // Exclude IBAN/SWIFT bank details lines
    if (/\b(?:IBAN|SWIFT|BIC|BE\d{2}|PL\d{2})\b/i.test(raw) && /\d{4}/.test(raw)) return false;

    const hasLegalOrOrgWord =
      /\b(?:s\.a\.?|sa|sp\.?\s*z\s*o\.o\.?|sp\.?\s*j\.?|spółka|spolka|aisbl|gmbh|ltd|llc|inc|esn|stowarzysze[nń]|fundacja|politechnika|uniwersytet|akademia|instytut|bank|intercity|network)\b/i.test(
        raw
      );
    const words = raw.split(/\s+/).filter((w) => /[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]{2,}/.test(w));
    // Highlight multi-word entity names or single recognized company/institution names
    return hasLegalOrOrgWord || (words.length >= 2 && words.length <= 7 && !/\d{5,}/.test(raw));
  }

  return true;
}

