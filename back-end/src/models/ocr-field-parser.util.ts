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
 * Set `allowSpaceSeparator: true` for faded thermal receipts where hyphens/dots dropped into spaces ("27 03 2026").
 */
export function extractOcrIsoDate(
  raw: string | undefined,
  options?: { allowSpaceSeparator?: boolean }
): string | null {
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

  if (options?.allowSpaceSeparator) {
    const spaceMatch = s.match(/\b(0?[1-9]|[12]\d|3[01])[-./\s]+(0?[1-9]|1[0-2])[-./\s]+((?:19|20)\d{2})\b/);
    if (spaceMatch) {
      const d = spaceMatch[1].padStart(2, '0');
      const m = spaceMatch[2].padStart(2, '0');
      const y = spaceMatch[3];
      return `${y}-${m}-${d}`;
    }
  }

  return null;
}

/**
 * Extracts and normalizes a numeric monetary amount (supports currency suffixes like "1 234,56 PLN").
 */
export function extractOcrAmount(raw: string | undefined): number | null {
  const s = String(raw || '')
    .replace(/[\u2212\u2013\u2014]/g, '-')
    .trim();
  if (!s) return null;

  // Look for signed number token first (handles "Razem: 1 234,56 PLN" and "-50,00 PLN")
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
  'lp',
  'ilosc',
  'rabat',
  'cena netto',
  'cena netto r',
  'wartosc netto r',
  'wartosc brutto r',
  'nazwa stawki vat',
  'tabela vat',
  'tabela vat pln',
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
  'wystawil a',
  'odbiorca',
  'odebral',
  'odebral a',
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
  'suma ptu',
  'razem ptu',
  'kwota ptu',
  'sprzedaz brutto',
  'nr raportu',
  'raport nr',
  'kwota',
  'brutto',
  'netto',
  'vat',
  'slownie',
  'slownie do zaplaty',
  'do dnia',
  'na rachunek',
  'przelew',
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
  /^(?:nazwa|sprzedawca|nabywca|wystawca|wystawi[łl](?:\(a\))?|odebra[łl](?:\(a\))?|odbiorca|płatnik|platnik|kontrahent|firma|adres|opis|treść|tresc|tytuł|tytul|dotyczy|przedmiot|numer\s+|nr\s+|faktura\s+|ksef|nip|vat\s*(?:id|number|no)|tax\s*(?:id|number)|prefiks\s+|data\s+|rozpocz[eę]ci[ea]\s+|zako[nń]czeni[ea]\s+|termin\s+|metoda\s+|forma\s+|sposób\s+|sposob\s+|informacja\s+o\s+|miejsce\s+|kod\s+waluty|razem|suma|sprzeda[zż]\s+|kwota\s+ptu|do\s+zapłaty|do\s+zaplaty|wartość\s+|wartosc\s+|kwota|brutto|netto|słownie(?:\s+do\s+zap[łl]aty)?|slownie(?:\s+do\s+zaplaty)?|na\s+rachunek|iban|bic\/swift|ing\s+bank|wise\s+bank|to\s+pay|invoice|issue|sale|due|payment|seller|buyer|issuer|recipient|contractor|total|description)/i;

const LEADING_INLINE_LABEL_RE =
  /^(?:z\s+dnia|do\s+dnia|w\s+dniu|nazwa(?:\s+(?:firmy|skrócona|skrocona|towaru(?:\s+lub\s+usługi|\s+lub\s+uslugi)?|usługi|uslugi))?|sprzedawca|nabywca|wystawca|wystawił(?:\(a\))?|wystawil(?:\(a\))?|odebrał(?:\(a\))?|odebral(?:\(a\))?|odbiorca|płatnik|platnik|kontrahent|firma|adres|opis|treść|tresc|tytuł|tytul|dotyczy|przedmiot|numer\s+faktury|nr\s+faktury|nr\.?\s+raportu|faktura(?:\s+vat)?(?:\s+koryguj[aą]ca)?\s*nr\.?|faktura(?:\s+vat)?(?:\s+koryguj[aą]ca)?(?=\s+(?:[A-Z]{1,6}\s+\d|\S*\d))|nr\s+dokumentu|numer\s+dokumentu|nr\s+ksef|numer\s+ksef|data\s+nadania\s+numeru\s+ksef|numer\s+eori|prefiks\s+vat|ksef|nip|vat\s*(?:id|number|no\.?)|tax\s*(?:id|number)|data\s+wystawienia|data\s+sprzedaży|data\s+sprzedazy|rozpocz[eę]ci[ea]\s+sprzeda[zż]y|zako[nń]czeni[ea]\s+sprzeda[zż]y|data\s+zapłaty|data\s+zaplaty|termin\s+płatności|termin\s+platnosci|data\s+płatności|data\s+platnosci|metoda\s+płatności|metoda\s+platnosci|forma\s+płatności|forma\s+platnosci|informacja\s+o\s+płatności|informacja\s+o\s+platnosci|miejsce\s+wystawienia|kod\s+waluty|razem(?:\s+do\s+zapłaty|\s+do\s+zaplaty)?|suma\s+ptu|suma|do\s+zapłaty|do\s+zaplaty|kwota\s+należności\s+ogółem|kwota\s+naleznosci\s+ogolem|wartość\s+(?:netto|brutto)|wartosc\s+(?:netto|brutto)|sprzeda[zż]\s+brutto|kwota(?:\s+(?:netto|brutto|vat|podatku|ptu\s*[a-d]))?|brutto|netto|vat|słownie(?:\s+do\s+zap[łl]aty)?|slownie(?:\s+do\s+zaplaty)?|na\s+rachunek|nr\s+rachunku(?:\s+bankowego)?|nr\s+konta|iban|bic\/swift|ing\s+bank|wise\s+bank|to\s+pay|invoice\s*(?:number|n[°ºo]\.?)|issue\s+date|sale\s+date|due\s+date|seller|buyer|issuer|recipient|contractor|total|description)\s*(?::\s*|\s+(?=[A-Z0-9ĄĆĘŁŃÓŚŹŻ]))/i;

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

function clusterTokensIntoVisualLines(tokens: SimpleOcrToken[]): SimpleOcrToken[][] {
  const sortedByTop = [...tokens].sort((a, b) => a.bbox.top - b.bbox.top || a.bbox.left - b.bbox.left);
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

  for (const line of lines) {
    line.sort((a, b) => a.bbox.left - b.bbox.left);
  }
  return lines;
}

const NON_ITEM_NUMBER_FOLLOWERS_RE =
  /^(?:szt\.?|op\.?|opak\.?|kpl\.?|kompl\.?|kg|g|dag|mg|l|ml|m|m2|m3|cm|mm|km|h|godz\.?|dni|doba|d[oó]b|mies\.?|mc|rok|lat|lata|pln|eur|usd|gbp|chf|czk|z[łl]|stycz(?:nia|e[nń])|lut(?:ego|y)|mar(?:ca|zec)|kwiet(?:nia|zie[nń])|maj(?:a)?|czerw(?:ca|iec)|lip(?:ca|iec)|sierp(?:nia|ie[nń])|wrze[sś](?:nia|ie[nń])|pa[zź]dziernika|listopad(?:a)?|grud(?:nia|zie[nń]))$/i;

/**
 * Decides whether the next horizontal OCR token starts a separate column/cell from `currentChunk`.
 * Splits both wide column gaps and narrow table cell borders separating row ordinal numbers ("1") from text ("Karty").
 */
function shouldSplitTableColumnTokens(
  currentChunk: SimpleOcrToken[],
  nextTok: SimpleOcrToken,
  minColGap: number,
  heightMultiplier: number
): boolean {
  if (currentChunk.length === 0) return false;
  const prev = currentChunk[currentChunk.length - 1];
  const prevRight = prev.bbox.left + prev.bbox.width;
  const gap = nextTok.bbox.left - prevRight;
  const avgH = Math.max(0.01, (prev.bbox.height + nextTok.bbox.height) / 2);

  if (gap > Math.max(minColGap, avgH * heightMultiplier)) {
    return true;
  }

  const firstText = currentChunk[0].text.trim();
  const nextText = nextTok.text.trim();
  if (
    currentChunk.length === 1 &&
    /^\d{1,3}\.?$/.test(firstText) &&
    gap > Math.max(0.007, avgH * 0.7) &&
    /^[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]/.test(nextText) &&
    !NON_ITEM_NUMBER_FOLLOWERS_RE.test(nextText)
  ) {
    return true;
  }

  return false;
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
  const lines = clusterTokensIntoVisualLines(cleanedTokens);

  // 3. Within each line: split on wide column gaps & strip field labels
  const result: SimpleOcrToken[] = [];

  for (const line of lines) {

    // Split line into column chunks first based on horizontal gap relative to font height
    const chunks: SimpleOcrToken[][] = [];
    let currentChunk: SimpleOcrToken[] = [];

    for (const tok of line) {
      if (currentChunk.length === 0) {
        currentChunk.push(tok);
        continue;
      }
      if (shouldSplitTableColumnTokens(currentChunk, tok, 0.022, 1.45)) {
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
    // Typical invoice numbers: "WH/1529959/2026", "FS 4/2026", "23/2026", "-", or 5-9 digit doc ID (22026095)
    if (/^[A-Za-z]{1,6}\s+\d+(?:\/[A-Za-z0-9-]+)+$/.test(raw.trim())) return true;
    if (/[A-Za-z0-9]+\/\d+|\d+\/[A-Za-z0-9]+/.test(raw) && !/\s{1,}/.test(raw.trim())) return true;
    if (/^[A-Za-z0-9]{1,8}[-/][A-Za-z0-9/-]{2,20}$/.test(raw) && /\d/.test(raw)) return true;
    if (/^\d{5,9}$/.test(raw) || /^0\d{3,8}$/.test(raw)) return true;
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
    // Exclude IBAN/SWIFT bank details lines and invoicing software footers
    if (/\b(?:IBAN|SWIFT|BIC|BE\d{2}|PL\d{2})\b/i.test(raw) && /\d{4}/.test(raw)) return false;
    if (/\b(?:subiekt\s*123|insert\s+s\.a\.?|wfirma|ifirma|fakturownia|infakt|comarch\s+erp)\b/i.test(raw)) return false;

    const hasLegalOrOrgWord =
      /\b(?:s\.a\.?|sa|sp\.?\s*z\s*o\.o\.?|sp\.?\s*j\.?|spółka|spolka|aisbl|gmbh|ltd|llc|inc|esn|stowarzysze[nń]|fundacja|politechnika|uniwersytet|akademia|instytut|bank|intercity|network)\b/i.test(
        raw
      );
    const words = raw.split(/\s+/).filter((w) => /[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]{2,}/.test(w));
    // Highlight multi-word entity names or single recognized company/institution names
    return hasLegalOrOrgWord || (words.length >= 2 && words.length <= 10 && !/\d{5,}/.test(raw));
  }

  return true;
}

export interface DefaultDocumentEntityPolicy {
  name?: string;
  nip?: string;
  hideAndProtect?: boolean;
}

export function isDefaultDocumentEntityProtected(policy?: DefaultDocumentEntityPolicy): boolean {
  if (!policy || policy.hideAndProtect === false) return false;
  return Boolean((policy.name || '').trim() && (policy.nip || '').trim());
}

export function doesEntityPartyMatchDefault(
  partyName: string | undefined,
  partyNip: string | undefined,
  policy?: DefaultDocumentEntityPolicy
): boolean {
  const defName = (policy?.name || '').trim().toUpperCase();
  const defNip = normalizeCompactNip(policy?.nip);
  if (!defName || !defNip) return false;

  const curName = (partyName || '').trim().toUpperCase();
  const curNip = normalizeCompactNip(partyNip);
  if (!curName && !curNip) return true;

  const nipMatches = !curNip || curNip === defNip || curNip === `PL${defNip}` || defNip === `PL${curNip}`;
  const nameMatches = !curName || curName === defName;
  return nipMatches && nameMatches;
}

export interface ExtractedDocumentDraftResult {
  draftFields: {
    year?: number;
    documentType?: 'COST' | 'REVENUE';
    invoiceNumber?: string;
    ksefNumber?: string;
    issuedOn?: string;
    saleDate?: string;
    paymentDeadline?: string;
    issuedBy?: string;
    issuedByTaxId?: string;
    issuedTo?: string;
    issuedToTaxId?: string;
    currency?: string;
    grossAmount?: number;
    netAmount?: number;
    vatAmount?: number;
    notes?: string;
  };
  fieldConfidence: Record<string, 'HIGH' | 'MEDIUM' | 'LOW'>;
  warnings: string[];
}

export interface PositionedSegment {
  page: number;
  rowIndex: number;
  text: string;
  norm: string;
  left: number;
  right: number;
  top: number;
}

const KSEF_NUMBER_RE = /\b(\d{10}-\d{8}-[0-9A-Fa-f]{6,14}-[0-9A-Fa-f]{2})\b/;
const INVOICE_LABEL_RE =
  /(?:faktura(?:\s+vat)?(?:\s+koryguj[aą]ca)?\s*(?:nr|no\.?|numer)?|nr\s+faktury|numer\s+faktury|nr\s+dokumentu|numer\s+dokumentu|nota\s+ksi[eę]gowa(?:\s+nr)?|nota\s+obci[aą][zż]eniowa(?:\s+nr)?|nota\s+uznaniowa(?:\s+nr)?|nota\s+rozliczeniowa(?:\s+nr)?|paragon(?:\s+fiskalny)?\s*(?:nr|no\.?)?|invoice\s*(?:number|no\.?|#)|document\s*(?:number|no\.?))\s*[:#-]?\s*(.*)$/i;
const TAX_ID_INLINE_RE =
  /(?:nip|vat(?:\s*(?:id|number|no\.?))?|tax\s*(?:id|number))\s*[:#-]?\s*([A-Z]{2}[\s.-]*\d[\d\s.-]{6,14}|\d[\d\s-]{8,14})/i;
const EU_VAT_RE = /\b([A-Z]{2}[\s.-]*[A-Z0-9]{2,4}[\s.-]*\d{4,10})\b/;

function resolveCanonicalNotePrefix(text: string): string | null {
  const s = String(text || '');
  if (/\bnota\s+ksi[eę]gowa\b/i.test(s)) return 'Nota księgowa';
  if (/\bnota\s+obci[aą][zż]eniowa\b/i.test(s)) return 'Nota obciążeniowa';
  if (/\bnota\s+uznaniowa\b/i.test(s)) return 'Nota uznaniowa';
  if (/\bnota\s+rozliczeniowa\b/i.test(s)) return 'Nota rozliczeniowa';
  return null;
}

function isLikelyAddressLine(text: string): boolean {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (/^(?:ul\.?|al\.?|aleja|os\.?|pl\.?|plac|rue|str\.?|street)\b/i.test(raw)) return true;
  const hasOrgMarker =
    /\b(?:s\.a\.?|sa|sp\.?\s*z\s*o\.o\.?|sp\.?\s*j\.?|stowarzysze[nń]|zwi[aą]zek|fundacja|aisbl|gmbh|ltd|llc|inc|esn)\b/i.test(
      raw
    );
  if (hasOrgMarker) return false;
  if (/\b\d{2}-\d{3}\b/.test(raw)) return true;
  if (/\b\d{4,5}\s+[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]{2,}\b/.test(raw)) return true;
  if (
    /^[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż.\-]+(?:\s+[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż.\-]+){0,2}\s+\d{1,4}[A-Za-z]?(?:\s*\/\s*\d{1,4}[A-Za-z]?)?(?:,|$)/.test(
      raw
    )
  ) {
    return true;
  }
  return false;
}

function splitRowSegments(row: SimpleOcrToken[]): SimpleOcrToken[][] {
  const chunks: SimpleOcrToken[][] = [];
  let current: SimpleOcrToken[] = [];
  for (const tok of row) {
    if (current.length === 0) {
      current.push(tok);
      continue;
    }
    if (shouldSplitTableColumnTokens(current, tok, 0.025, 1.5)) {
      chunks.push(current);
      current = [tok];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function buildOrderedSegments(tokens: SimpleOcrToken[]): PositionedSegment[] {
  const byPage = new Map<number, SimpleOcrToken[]>();
  for (const t of tokens || []) {
    if (!t || !(t.text || '').trim()) continue;
    const page = Number(t.page) > 0 ? Number(t.page) : 1;
    const arr = byPage.get(page) || [];
    arr.push(t);
    byPage.set(page, arr);
  }

  const segments: PositionedSegment[] = [];
  const sortedPages = Array.from(byPage.keys()).sort((a, b) => a - b);

  for (const page of sortedPages) {
    const rawPageTokens = byPage.get(page)!;
    const lineTokens = rawPageTokens.filter((t) => t.kind === 'LINE');
    const wordTokens = rawPageTokens.filter((t) => t.kind === 'WORD');
    const source = wordTokens.length > 0 ? wordTokens : lineTokens;
    const rows = clusterTokensIntoVisualLines(source);

    rows.forEach((row, rowIndex) => {
      const chunks = splitRowSegments(row);
      for (const grp of chunks) {
        const text = grp.map((t) => t.text).join(' ').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const left = Math.min(...grp.map((t) => t.bbox.left));
        const right = Math.max(...grp.map((t) => t.bbox.left + t.bbox.width));
        const top = Math.min(...grp.map((t) => t.bbox.top));
        segments.push({
          page,
          rowIndex,
          text,
          norm: normalizeLabelCheck(text),
          left,
          right,
          top
        });
      }
    });
  }

  return segments;
}

function detectDominantCurrency(segments: PositionedSegment[]): string {
  const counts = new Map<string, number>();
  const bump = (curr: string, weight: number) => {
    counts.set(curr, (counts.get(curr) || 0) + weight);
  };

  for (const seg of segments) {
    const t = seg.text;
    // "Tabela VAT - PLN" on Polish FX invoices only names the statutory tax conversion table, not the document's billing currency
    if (/\btabela\s+vat\b/i.test(t)) continue;
    const isTotalLine = /(?:razem|suma|total|do\s+zap[łl]aty|brutto|amount\s+due|currency|waluta)/i.test(t);
    const weight = isTotalLine ? 3 : 1;
    if (/\bPLN\b|\bz[łl]\b/i.test(t)) bump('PLN', weight);
    if (/\bEUR\b|€/.test(t)) bump('EUR', weight);
    if (/\bUSD\b|\$\s*\d|\d\s*\$/.test(t)) bump('USD', weight);
    if (/\bGBP\b|£/.test(t)) bump('GBP', weight);
    if (/\bCHF\b/.test(t)) bump('CHF', weight);
    if (/\bCZK\b/.test(t)) bump('CZK', weight);
  }

  let best = 'PLN';
  let bestScore = 0;
  for (const [curr, score] of counts.entries()) {
    if (score > bestScore) {
      best = curr;
      bestScore = score;
    }
  }
  return best;
}

function normalizeCompactNip(val: string | undefined): string {
  return extractOcrTaxId(val || '').replace(/[^A-Z0-9]/g, '');
}

type VatTableColKind = 'net' | 'vat' | 'gross';

interface VatTableColumn {
  kind: VatTableColKind;
  left: number;
  right: number;
  center: number;
}

const VAT_TABLE_NET_HDR_RE = /^(?:warto[sś][cć]\s+netto|kwota\s+netto|netto|net\s*(?:value|amount))(?:\s*\([a-z]\))?$/i;
const VAT_TABLE_VAT_HDR_RE = /^(?:kwota\s+vat|warto[sś][cć]\s+vat|podatek\s+vat|vat\s+amount)(?:\s*\([a-z]\))?$/i;
const VAT_TABLE_GROSS_HDR_RE = /^(?:warto[sś][cć]\s+brutto|kwota\s+brutto|brutto|gross\s*(?:value|amount))(?:\s*\([a-z]\))?$/i;

function classifyVatTableHeader(text: string): VatTableColKind | null {
  const clean = text.trim();
  if (VAT_TABLE_NET_HDR_RE.test(clean)) return 'net';
  if (VAT_TABLE_VAT_HDR_RE.test(clean)) return 'vat';
  if (VAT_TABLE_GROSS_HDR_RE.test(clean)) return 'gross';
  return null;
}

function findColumnAlignedAmount(rowSegs: PositionedSegment[], col: VatTableColumn): number | null {
  let best: { dist: number; amount: number } | null = null;
  for (const seg of rowSegs) {
    if (!isOcrTokenRelevantForFieldKind(seg.text, 'amount')) continue;
    const amt = extractOcrAmount(seg.text);
    if (amt === null) continue;
    const segCenter = (seg.left + seg.right) / 2;
    const overlaps = seg.right >= col.left - 0.04 && seg.left <= col.right + 0.04;
    const dist = Math.abs(segCenter - col.center);
    if (!overlaps && dist > 0.12) continue;
    if (!best || dist < best.dist) {
      best = { dist, amount: amt };
    }
  }
  return best ? best.amount : null;
}

/**
 * Extracts Net / VAT / Gross totals from columnar invoice VAT summary tables (e.g. Subiekt 123 "Tabela VAT - PLN")
 * where column headers sit one or more rows above the aligned rate and "Razem" rows.
 */
function extractVatSummaryTableAmounts(
  segments: PositionedSegment[],
  options?: { expectedCurrency?: string; expectedGross?: number }
): {
  net?: number;
  vat?: number;
  gross?: number;
  hasTotalRow: boolean;
} {
  const rowsByKey = new Map<string, PositionedSegment[]>();
  for (const seg of segments) {
    const key = `${seg.page}:${seg.rowIndex}`;
    const list = rowsByKey.get(key) || [];
    list.push(seg);
    rowsByKey.set(key, list);
  }

  const orderedRows = Array.from(rowsByKey.entries())
    .map(([key, segs]) => {
      const [pageStr, rowStr] = key.split(':');
      return { page: Number(pageStr), rowIndex: Number(rowStr), segs };
    })
    .sort((a, b) => (a.page !== b.page ? a.page - b.page : a.rowIndex - b.rowIndex));

  let bestResult: { net?: number; vat?: number; gross?: number; hasTotalRow: boolean; score: number } | null = null;

  for (let r = 0; r < orderedRows.length; r++) {
    const hdrRow = orderedRows[r];
    const cols: VatTableColumn[] = [];

    for (const seg of hdrRow.segs) {
      let kind = classifyVatTableHeader(seg.text);
      // Handle wrapped two-line column headers like "Wartość" above "netto (R)" / "brutto (R)"
      if (!kind && /^warto[sś][cć]$/i.test(seg.text.trim()) && r + 1 < orderedRows.length && orderedRows[r + 1].page === hdrRow.page) {
        const segCenter = (seg.left + seg.right) / 2;
        const below = orderedRows[r + 1].segs.find(
          (b) => Math.abs((b.left + b.right) / 2 - segCenter) < 0.06
        );
        if (below) {
          kind = classifyVatTableHeader(`${seg.text} ${below.text}`);
        }
      }
      if (kind && !cols.some((c) => c.kind === kind)) {
        cols.push({ kind, left: seg.left, right: seg.right, center: (seg.left + seg.right) / 2 });
      }
    }

    if (cols.length < 2) continue;

    const prevRow = r > 0 && orderedRows[r - 1].page === hdrRow.page ? orderedRows[r - 1] : null;
    const prevRowText = prevRow ? prevRow.segs.map((s) => s.text).join(' ') : '';
    // Skip FX-converted Polish statutory VAT summary tables ("Tabela VAT PLN") on foreign-currency invoices
    const tableCurrMatch = prevRowText.match(/\btabela\s+vat\b[\s:-]*\b(PLN|EUR|USD|GBP|CHF|CZK)\b/i);
    if (
      options?.expectedCurrency &&
      tableCurrMatch &&
      tableCurrMatch[1].toUpperCase() !== options.expectedCurrency.toUpperCase()
    ) {
      continue;
    }

    const isVatSummaryTable =
      hdrRow.segs.some((s) => /stawki?\s+vat|kwota\s+vat/i.test(s.text)) ||
      Boolean(prevRow && prevRow.segs.some((s) => /tabela\s+vat/i.test(s.text)));

    let sumNet = 0;
    let sumVat = 0;
    let sumGross = 0;
    let dataRowCount = 0;

    for (let d = r + 1; d < orderedRows.length && d <= r + 15; d++) {
      const dataRow = orderedRows[d];
      if (dataRow.page !== hdrRow.page) break;
      const rowText = dataRow.segs.map((s) => s.text).join(' ');
      if (/^(?:razem\s+do\s+zap[łl]aty|do\s+zap[łl]aty|s[łl]ownie)\b/i.test(rowText.trim())) break;
      if (d > r + 1 && dataRow.segs.filter((s) => classifyVatTableHeader(s.text) !== null).length >= 2) break;

      const rowVals: Partial<Record<VatTableColKind, number>> = {};
      for (const col of cols) {
        const amt = findColumnAlignedAmount(dataRow.segs, col);
        if (amt !== null) rowVals[col.kind] = amt;
      }

      const matchedCount = Object.keys(rowVals).length;
      if (matchedCount < 2) continue;

      const isTotalRow = /^(?:razem|suma|og[oó][łl]em|total)\b/i.test(rowText.trim());
      if (
        options?.expectedGross !== undefined &&
        rowVals.gross !== undefined &&
        Math.abs(rowVals.gross - options.expectedGross) > 0.05
      ) {
        continue;
      }

      const consistencyBonus =
        rowVals.net !== undefined &&
        rowVals.vat !== undefined &&
        rowVals.gross !== undefined &&
        Math.abs(rowVals.net + rowVals.vat - rowVals.gross) <= 0.03
          ? 2
          : 0;

      if (isTotalRow) {
        const score = (isVatSummaryTable ? 10 : 2) + 5 + matchedCount + consistencyBonus;
        if (!bestResult || score > bestResult.score) {
          bestResult = {
            net: rowVals.net,
            vat: rowVals.vat,
            gross: rowVals.gross,
            hasTotalRow: true,
            score
          };
        }
        break;
      }

      dataRowCount++;
      if (rowVals.net !== undefined) sumNet += rowVals.net;
      if (rowVals.vat !== undefined) sumVat += rowVals.vat;
      if (rowVals.gross !== undefined) sumGross += rowVals.gross;
    }

    if (dataRowCount > 0) {
      const round2 = (v: number) => Math.round(v * 100) / 100;
      const hasNet = cols.some((c) => c.kind === 'net');
      const hasVat = cols.some((c) => c.kind === 'vat');
      const hasGross = cols.some((c) => c.kind === 'gross');
      const score = (isVatSummaryTable ? 10 : 2) + cols.length;
      if (!bestResult || score > bestResult.score) {
        bestResult = {
          net: hasNet ? round2(sumNet) : undefined,
          vat: hasVat ? round2(sumVat) : undefined,
          gross: hasGross ? round2(sumGross) : undefined,
          hasTotalRow: false,
          score
        };
      }
    }
  }

  return bestResult
    ? { net: bestResult.net, vat: bestResult.vat, gross: bestResult.gross, hasTotalRow: bestResult.hasTotalRow }
    : { hasTotalRow: false };
}

/**
 * Extracts invoice line-item names from the "Nazwa" / "Opis" table column as a fallback for `notes`.
 */
function extractInvoiceItemNotes(segments: PositionedSegment[]): string | undefined {
  const itemHeader = segments.find(
    (s) =>
      s.page === 1 &&
      /^(?:nazwa(?:\s+(?:towaru|us[łl]ugi)(?:\s*(?:lub|\/)\s*(?:us[łl]ugi|towaru))?)?|opis|towar\s+lub\s+us[łl]uga|item\s*(?:name|description)|description)$/i.test(
        s.text.trim()
      )
  );
  if (!itemHeader) return undefined;

  const headerCenter = (itemHeader.left + itemHeader.right) / 2;
  const items: string[] = [];

  for (let rowOffset = 1; rowOffset <= 8; rowOffset++) {
    const targetRow = itemHeader.rowIndex + rowOffset;
    const rowSegs = segments.filter((s) => s.page === itemHeader.page && s.rowIndex === targetRow);
    if (rowSegs.length === 0) continue;

    const rowJoined = rowSegs.map((s) => s.text).join(' ');
    if (/(?:tabela\s+vat|razem(?:\s+do\s+zap[łl]aty)?|do\s+zap[łl]aty|s[łl]ownie)/i.test(rowJoined)) break;

    const candidate = rowSegs
      .filter((s) => {
        const c = (s.left + s.right) / 2;
        return Math.abs(c - headerCenter) <= 0.14 || (s.right >= itemHeader.left - 0.05 && s.left <= itemHeader.right + 0.12);
      })
      .sort((a, b) => Math.abs((a.left + a.right) / 2 - headerCenter) - Math.abs((b.left + b.right) / 2 - headerCenter))[0];

    if (!candidate) continue;

    const cleaned = candidate.text
      .replace(/^\d{1,3}\.?\s+(?=[A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż])/, '')
      .trim();
    const norm = normalizeLabelCheck(cleaned);
    if (
      cleaned.length < 3 ||
      /^\d[\d\s.,%-]*$/.test(cleaned) ||
      /^\d+\s*(?:szt\.?|op\.?|kpl\.?|kg|l|m|godz\.?)$/i.test(cleaned) ||
      extractOcrIsoDate(cleaned) !== null ||
      STANDALONE_LABEL_PHRASES.has(norm)
    ) {
      continue;
    }

    if (!items.includes(cleaned)) {
      items.push(cleaned);
    }
    if (items.length >= 3) break;
  }

  return items.length > 0 ? items.join(', ') : undefined;
}

/**
 * Deterministic extractor for invoice/receipt OCR tokens produced by AWS Textract DetectDocumentText.
 * Populates initial DocumentRecord draft fields and per-field confidence without any LLM calls.
 */
export function extractDocumentDraftFromOcrTokens(
  tokens: SimpleOcrToken[],
  options?: { ownNips?: string[]; fallbackYear?: number; defaultEntity?: DefaultDocumentEntityPolicy }
): ExtractedDocumentDraftResult {
  const draftFields: ExtractedDocumentDraftResult['draftFields'] = {};
  const fieldConfidence: Record<string, 'HIGH' | 'MEDIUM' | 'LOW'> = {};
  const warnings: string[] = [];

  const segments = buildOrderedSegments(tokens || []);
  const ownNipSet = new Set(
    (options?.ownNips || [])
      .map((n) => normalizeCompactNip(n))
      .filter((n) => n.length >= 6)
  );
  const fallbackYear = Number(options?.fallbackYear) > 2000 ? Number(options?.fallbackYear) : new Date().getFullYear();

  if (segments.length === 0) {
    return {
      draftFields: { documentType: 'COST', currency: 'PLN', year: fallbackYear },
      fieldConfidence: {},
      warnings: ['NO_OCR_TEXT', 'MISSING_INVOICE_NUMBER', 'MISSING_ISSUED_ON', 'MISSING_GROSS_AMOUNT', 'MISSING_COUNTERPARTY']
    };
  }

  const findNextSameRowOrColumnSegment = (idx: number): PositionedSegment | undefined => {
    const curr = segments[idx];
    const currCenter = (curr.left + curr.right) / 2;
    const sameRowRight = segments.find(
      (s, i) => i > idx && s.page === curr.page && s.rowIndex === curr.rowIndex && s.left > curr.left
    );
    if (sameRowRight) return sameRowRight;
    return segments.find(
      (s, i) =>
        i > idx &&
        s.page === curr.page &&
        s.rowIndex > curr.rowIndex &&
        s.rowIndex <= curr.rowIndex + 2 &&
        (Math.abs(s.left - curr.left) < 0.25 || Math.abs((s.left + s.right) / 2 - currCenter) < 0.25)
    );
  };

  let detectedNotePrefix: string | null = null;
  for (const seg of segments) {
    if (seg.page > 1 || seg.top > 0.55) continue;
    const noteMatch = resolveCanonicalNotePrefix(seg.text);
    if (noteMatch) {
      detectedNotePrefix = noteMatch;
      break;
    }
  }

  // 1. KSeF number
  for (const seg of segments) {
    const ksefMatch = seg.text.match(KSEF_NUMBER_RE);
    if (ksefMatch) {
      draftFields.ksefNumber = ksefMatch[1];
      fieldConfidence.ksefNumber = 'HIGH';
      break;
    }
  }

  // 2. Currency
  const detectedCurrency = detectDominantCurrency(segments);
  draftFields.currency = detectedCurrency;
  fieldConfidence.currency = detectedCurrency === 'PLN' ? 'MEDIUM' : 'HIGH';
  if (detectedCurrency !== 'PLN') {
    warnings.push('FOREIGN_CURRENCY');
  }

  // 3. Dates (issuedOn, saleDate, paymentDeadline)
  const assignDate = (
    key: 'issuedOn' | 'saleDate' | 'paymentDeadline',
    segIdx: number,
    inlineRemainder?: string
  ) => {
    if (draftFields[key]) return;
    const direct = extractOcrIsoDate(inlineRemainder || segments[segIdx].text);
    if (direct) {
      draftFields[key] = direct;
      fieldConfidence[key] = 'HIGH';
      return;
    }
    const next = findNextSameRowOrColumnSegment(segIdx);
    const nextDate = next ? extractOcrIsoDate(next.text) : null;
    if (nextDate) {
      draftFields[key] = nextDate;
      fieldConfidence[key] = 'HIGH';
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const t = segments[i].text;
    const isPaymentMethodOrDeadline =
      /termin\s+p[łl]atno[sś]ci|termin\s+zap[łl]aty|due\s*date|payment\s*(?:deadline|due)|p[łl]atne\s+do/i.test(t) ||
      (/\b(?:w\s+terminie\s+)?do\s+dnia\b/i.test(t) && !/\b(?:umow|uchwa[łl]|aneks|protok[oó][łl]|wa[zż]no[sś])\b/i.test(t)) ||
      (segments[i].top >= 0.25 &&
        /^(?:forma|spos[oó]b)\s+(?:p[łl]atno[sś]ci|zap[łl]aty)|^(?:przelew|przedp[łl]ata|karta|got[oó]wka)\b/i.test(t));
    if (isPaymentMethodOrDeadline) {
      assignDate('paymentDeadline', i);
    }
    if (/data\s+sprzeda[zż]y|data\s+wykonania|data\s+dostawy|sale\s*date|delivery\s*date|service\s*date/i.test(t)) {
      assignDate('saleDate', i);
    }
    if (
      /data\s+wystawienia|wystawiono\s+dnia|issue\s*date|invoice\s*date|date\s*of\s*issue|data\s+dokumentu/i.test(t) ||
      (segments[i].page === 1 &&
        segments[i].top <= 0.5 &&
        /\bz\s+dnia\b/i.test(t) &&
        !/\b(?:umow|uchwa[łl]|aneks|protok[oó][łl]|ksef|zap[łl]at)\b/i.test(t))
    ) {
      assignDate('issuedOn', i);
    }
  }

  if (!draftFields.issuedOn) {
    // Fallback to date near top of page 1 that is not payment deadline or KSeF timestamp label
    for (const seg of segments) {
      if (seg.page !== 1 || seg.top > 0.55) continue;
      if (/ksef|termin|due\s*date|urodz/i.test(seg.text)) continue;
      const iso = extractOcrIsoDate(seg.text);
      if (iso) {
        draftFields.issuedOn = iso;
        fieldConfidence.issuedOn = 'MEDIUM';
        break;
      }
    }
  }

  if (draftFields.issuedOn) {
    const yr = Number(draftFields.issuedOn.slice(0, 4));
    draftFields.year = Number.isFinite(yr) && yr >= 2000 && yr <= 2100 ? yr : fallbackYear;
    if (detectedNotePrefix && !draftFields.saleDate) {
      draftFields.saleDate = draftFields.issuedOn;
      fieldConfidence.saleDate = fieldConfidence.issuedOn || 'MEDIUM';
    }
  } else {
    draftFields.year = fallbackYear;
    warnings.push('MISSING_ISSUED_ON');
  }

  // 4. Invoice number
  const cleanCandidateInvNum = (raw: string): string => {
    const cleaned = raw
      .replace(/^(?:nr|no\.?|#|:|-)\s*/i, '')
      .replace(/\s+(?:z\s+dnia|dnia|data|date|original|orygina[łl]|kopia|copy).*$/i, '')
      .trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return '';
    if (KSEF_NUMBER_RE.test(cleaned)) return '';
    if (extractOcrIsoDate(cleaned) === cleaned) return '';
    if (/^(?:vat|orygina[łl]|kopia|korekta|z\s+dnia)$/i.test(cleaned)) return '';
    if (!/\d/.test(cleaned)) return '';
    return cleaned;
  };

  const formatExtractedDocNumber = (rawNum: string, matchedLabelText?: string): string => {
    const notePrefix = resolveCanonicalNotePrefix(matchedLabelText || '') || detectedNotePrefix;
    if (notePrefix && !/^nota\b/i.test(rawNum)) {
      return `${notePrefix} ${rawNum}`;
    }
    return rawNum;
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.page > 1 && seg.top > 0.4) continue;
    if (/ksef|rachunku\s+bank|konta|telefon|fax|zam[oó]wienia|order\s*no/i.test(seg.text)) continue;

    const match = seg.text.match(INVOICE_LABEL_RE);
    if (!match) continue;
    const inlineVal = cleanCandidateInvNum(match[1] || '');
    if (inlineVal) {
      draftFields.invoiceNumber = formatExtractedDocNumber(inlineVal, seg.text);
      fieldConfidence.invoiceNumber = 'HIGH';
      break;
    }
    const next = findNextSameRowOrColumnSegment(i);
    if (next) {
      const nextVal = cleanCandidateInvNum(next.text);
      if (nextVal) {
        draftFields.invoiceNumber = formatExtractedDocNumber(nextVal, seg.text);
        fieldConfidence.invoiceNumber = 'HIGH';
        break;
      }
    }
  }

  if (!draftFields.invoiceNumber) {
    for (const seg of segments) {
      if (seg.page !== 1 || seg.top > 0.45) continue;
      if (isOcrTokenRelevantForFieldKind(seg.text, 'invoiceNumber')) {
        const cleaned = cleanCandidateInvNum(seg.text);
        if (cleaned) {
          draftFields.invoiceNumber = formatExtractedDocNumber(cleaned);
          fieldConfidence.invoiceNumber = 'MEDIUM';
          break;
        }
      }
    }
  }

  if (!draftFields.invoiceNumber) {
    warnings.push('MISSING_INVOICE_NUMBER');
  }

  // 5. Parties & NIPs (determine COST vs REVENUE and counterparty details)
  interface DetectedPartyTaxEntry {
    taxId: string;
    role: 'SELLER' | 'BUYER' | 'UNKNOWN';
    segIdx: number;
    columnCenter: number;
    partyName?: string;
    isOwn: boolean;
  }

  const guessPartyNameNearSegment = (segIdx: number): string | undefined => {
    const anchor = segments[segIdx];
    const colAnchor = (anchor.left + anchor.right) / 2;

    const candidates = segments
      .map((s, idx) => ({ s, idx }))
      .filter(({ s, idx }) => {
        if (idx === segIdx || s.page !== anchor.page) return false;
        if (s.rowIndex < anchor.rowIndex - 6 || s.rowIndex > anchor.rowIndex + 1) return false;
        const center = (s.left + s.right) / 2;
        if (Math.abs(center - colAnchor) > 0.35 && Math.abs(s.left - anchor.left) > 0.25) return false;
        if (STANDALONE_LABEL_PHRASES.has(s.norm)) return false;
        if (isLikelyAddressLine(s.text)) return false;
        if (/^erasmus\s+student\s+network(?:\s+poland)?$/i.test(s.text.trim()) && s.top < 0.14) return false;
        if (/\b(?:IBAN|SWIFT|BIC|NIP|VAT|KSeF|Tel|Email|www\.|http)\b/i.test(s.text) && !/[A-Za-zĄĆĘŁŃÓŚŹŻ]{4,}.*\b(?:S\.A\.|Sp\.|GmbH|AISBL|Fundacja|Stowarzyszenie)\b/i.test(s.text)) {
          return false;
        }
        return isOcrTokenRelevantForFieldKind(s.text, 'partyName');
      });

    // Prefer lines right above the NIP line
    candidates.sort((a, b) => {
      const da = a.s.rowIndex <= anchor.rowIndex ? anchor.rowIndex - a.s.rowIndex : 10 + a.s.rowIndex - anchor.rowIndex;
      const db = b.s.rowIndex <= anchor.rowIndex ? anchor.rowIndex - b.s.rowIndex : 10 + b.s.rowIndex - anchor.rowIndex;
      return da - db;
    });
    return candidates[0]?.s.text;
  };

  const detectedParties: DetectedPartyTaxEntry[] = [];
  const seenTaxIds = new Set<string>();

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.page > 2) continue;
    if (KSEF_NUMBER_RE.test(seg.text)) continue;

    let candidateTaxRaw = '';
    const nipMatch = seg.text.match(TAX_ID_INLINE_RE);
    if (nipMatch) {
      candidateTaxRaw = nipMatch[1];
    } else if (/^\s*(?:nip|vat)\b/i.test(seg.text)) {
      const next = findNextSameRowOrColumnSegment(i);
      if (next) candidateTaxRaw = next.text;
    } else if (EU_VAT_RE.test(seg.text) && !/\b(?:IBAN|PL\d{26})\b/i.test(seg.text)) {
      candidateTaxRaw = seg.text.match(EU_VAT_RE)![1];
    }

    if (!candidateTaxRaw) continue;
    const taxId = normalizeCompactNip(candidateTaxRaw);
    if (!taxId || (!/^\d{10}$/.test(taxId) && !/^[A-Z]{2}[A-Z0-9]{6,14}$/.test(taxId))) continue;
    if (seenTaxIds.has(taxId)) continue;
    seenTaxIds.add(taxId);

    // Infer role from nearest section header above in same column
    let role: 'SELLER' | 'BUYER' | 'UNKNOWN' = 'UNKNOWN';
    for (let j = i; j >= 0 && seg.rowIndex - segments[j].rowIndex <= 8; j--) {
      const prev = segments[j];
      if (prev.page !== seg.page) break;
      if (Math.abs(prev.left - seg.left) > 0.32) continue;
      if (/\b(?:sprzedawca|wystawca|seller|issuer|podmiot\s*1|od)\b/i.test(prev.text)) {
        role = 'SELLER';
        break;
      }
      if (/\b(?:nabywca|odbiorca|p[łl]atnik|buyer|recipient|client|podmiot\s*2)\b/i.test(prev.text)) {
        role = 'BUYER';
        break;
      }
    }

    detectedParties.push({
      taxId,
      role,
      segIdx: i,
      columnCenter: (seg.left + seg.right) / 2,
      partyName: guessPartyNameNearSegment(i),
      isOwn: ownNipSet.has(taxId)
    });
  }

  // Assign positional SELLER / BUYER roles when header labels are omitted (common on accounting notes)
  const topHeaderParties = detectedParties.filter(
    (p) => segments[p.segIdx].page === 1 && segments[p.segIdx].top <= 0.48
  );
  if (topHeaderParties.length >= 2 && topHeaderParties.every((p) => p.role === 'UNKNOWN')) {
    const byCol = [...topHeaderParties].sort((a, b) => a.columnCenter - b.columnCenter);
    if (byCol[byCol.length - 1].columnCenter - byCol[0].columnCenter >= 0.22) {
      byCol[0].role = 'SELLER';
      byCol[byCol.length - 1].role = 'BUYER';
    } else {
      topHeaderParties[0].role = 'SELLER';
      topHeaderParties[1].role = 'BUYER';
    }
  }

  const sellerEntry =
    detectedParties.find((p) => p.role === 'SELLER') ||
    detectedParties.find((p) => !p.isOwn && p.role !== 'BUYER') ||
    detectedParties[0];
  const buyerEntry =
    detectedParties.find((p) => p.role === 'BUYER' && p !== sellerEntry) ||
    detectedParties.find((p) => p.isOwn && p !== sellerEntry) ||
    detectedParties.find((p) => p !== sellerEntry);

  const ownAsSeller = detectedParties.some((p) => p.isOwn && p.role === 'SELLER');
  draftFields.documentType = ownAsSeller ? 'REVENUE' : 'COST';
  fieldConfidence.documentType = ownAsSeller || detectedParties.some((p) => p.isOwn) ? 'HIGH' : 'MEDIUM';

  const protectOwnEntity = isDefaultDocumentEntityProtected(options?.defaultEntity);
  const protectedOwnName = protectOwnEntity ? (options!.defaultEntity!.name || '').trim() : '';
  const protectedOwnNip = protectOwnEntity ? normalizeCompactNip(options!.defaultEntity!.nip) : '';

  if (draftFields.documentType === 'COST') {
    const counterparty = detectedParties.find((p) => !p.isOwn && p.role === 'SELLER') || detectedParties.find((p) => !p.isOwn) || sellerEntry;
    if (counterparty) {
      draftFields.issuedByTaxId = counterparty.taxId;
      fieldConfidence.issuedByTaxId = 'HIGH';
      if (counterparty.partyName) {
        draftFields.issuedBy = counterparty.partyName;
        fieldConfidence.issuedBy = 'MEDIUM';
      }
    }
    if (protectOwnEntity) {
      draftFields.issuedTo = protectedOwnName;
      draftFields.issuedToTaxId = protectedOwnNip;
      fieldConfidence.issuedTo = 'HIGH';
      fieldConfidence.issuedToTaxId = 'HIGH';
    } else {
      const ownBuyer = detectedParties.find((p) => p.isOwn) || buyerEntry;
      if (ownBuyer) {
        draftFields.issuedToTaxId = ownBuyer.taxId;
        if (ownBuyer.partyName) draftFields.issuedTo = ownBuyer.partyName;
      }
    }
  } else {
    if (protectOwnEntity) {
      draftFields.issuedBy = protectedOwnName;
      draftFields.issuedByTaxId = protectedOwnNip;
      fieldConfidence.issuedBy = 'HIGH';
      fieldConfidence.issuedByTaxId = 'HIGH';
    } else {
      const ownSeller = detectedParties.find((p) => p.isOwn);
      if (ownSeller) {
        draftFields.issuedByTaxId = ownSeller.taxId;
        if (ownSeller.partyName) draftFields.issuedBy = ownSeller.partyName;
      }
    }
    const customer = detectedParties.find((p) => !p.isOwn && p.role === 'BUYER') || detectedParties.find((p) => !p.isOwn) || buyerEntry;
    if (customer) {
      draftFields.issuedToTaxId = customer.taxId;
      fieldConfidence.issuedToTaxId = 'HIGH';
      if (customer.partyName) {
        draftFields.issuedTo = customer.partyName;
        fieldConfidence.issuedTo = 'MEDIUM';
      }
    }
  }

  // Fallback party name from page 1 top if no NIP entry yielded a company name
  if (draftFields.documentType === 'COST' && !draftFields.issuedBy) {
    const topParty = segments.find(
      (s) =>
        s.page === 1 &&
        s.top <= 0.35 &&
        isOcrTokenRelevantForFieldKind(s.text, 'partyName') &&
        !/esn\s+poland/i.test(s.text)
    );
    if (topParty) {
      draftFields.issuedBy = topParty.text;
      fieldConfidence.issuedBy = 'LOW';
    }
  } else if (draftFields.documentType === 'REVENUE' && !draftFields.issuedTo) {
    const buyerHdr = segments.find(
      (s) =>
        s.page === 1 &&
        s.top <= 0.45 &&
        /\b(?:nabywca|odbiorca|p[łl]atnik|buyer|recipient|client)\b/i.test(s.text)
    );
    if (buyerHdr) {
      const hdrCenter = (buyerHdr.left + buyerHdr.right) / 2;
      const buyerParty = segments.find(
        (s) =>
          s.page === buyerHdr.page &&
          s.rowIndex > buyerHdr.rowIndex &&
          s.rowIndex <= buyerHdr.rowIndex + 4 &&
          Math.abs((s.left + s.right) / 2 - hdrCenter) <= 0.25 &&
          !isLikelyAddressLine(s.text) &&
          isOcrTokenRelevantForFieldKind(s.text, 'partyName')
      );
      if (buyerParty) {
        draftFields.issuedTo = buyerParty.text;
        fieldConfidence.issuedTo = 'MEDIUM';
      }
    }
  }

  if (
    (draftFields.documentType === 'COST' && !draftFields.issuedBy && !draftFields.issuedByTaxId) ||
    (draftFields.documentType === 'REVENUE' && !draftFields.issuedTo && !draftFields.issuedToTaxId)
  ) {
    warnings.push('MISSING_COUNTERPARTY');
  }

  // 6. Monetary amounts (gross, net, vat)
  const extractRowRightmostAmount = (segIdx: number): number | null => {
    const anchor = segments[segIdx];
    // Strip label part before colon/keyword first
    const afterLabel = anchor.text.includes(':') ? anchor.text.slice(anchor.text.indexOf(':') + 1).trim() : anchor.text;
    if (isOcrTokenRelevantForFieldKind(afterLabel, 'amount')) {
      const amt = extractOcrAmount(afterLabel);
      if (amt !== null) return amt;
    }
    const rightCols = segments
      .filter((s, idx) => idx > segIdx && s.page === anchor.page && s.rowIndex === anchor.rowIndex && s.left > anchor.left)
      .sort((a, b) => b.left - a.left);
    for (const col of rightCols) {
      if (isOcrTokenRelevantForFieldKind(col.text, 'amount')) {
        const amt = extractOcrAmount(col.text);
        if (amt !== null) return amt;
      }
    }
    // Embedded inline number at end of summary phrase (e.g. "Razem do zapłaty 1 234,56" or "Razem 500 PLN")
    const tailNum = anchor.text.match(
      /([-+]?\d[\d\s\u00a0.,]*[,.]\d{2})\s*(?:PLN|EUR|USD|GBP|CHF|CZK|zł|zl)?$|([-+]?\d[\d\s\u00a0.,]*)\s+(?:PLN|EUR|USD|GBP|CHF|CZK|zł|zl)$/i
    );
    if (tailNum) {
      return extractOcrAmount(tailNum[1] || tailNum[2]);
    }
    return null;
  };

  let grossPriority = -1;
  for (let i = 0; i < segments.length; i++) {
    const t = segments[i].text;
    const isStrongGross = /(?:razem\s+do\s+zap[łl]aty|do\s+zap[łl]aty|kwota\s+nale[zż]no[sś]ci\s+og[oó][łl]em|grand\s+total|amount\s+due|total\s+to\s+pay)/i.test(t);
    const isMediumGross =
      !/(?:netto|net\b|vat\b|podatku)/i.test(t) &&
      /(?:warto[sś][cć]\s+brutto|razem\s+brutto|kwota\s+brutto|sprzeda[zż]\s+brutto|razem(?:\s*:|\s+\d)|suma\s*:|total\s*:|og[oó][łl]em|obci[aą][zż]yli[sś]my|kwota\s+noty)/i.test(
        t
      );

    if (isStrongGross || isMediumGross) {
      const prio = isStrongGross ? 2 : 1;
      const amt = extractRowRightmostAmount(i);
      if (amt !== null && prio >= grossPriority) {
        draftFields.grossAmount = amt;
        fieldConfidence.grossAmount = isStrongGross ? 'HIGH' : 'MEDIUM';
        grossPriority = prio;
      }
    }

    if (
      draftFields.netAmount === undefined &&
      /(?:razem\s+netto|warto[sś][cć]\s+netto|kwota\s+netto|subtotal|net\s*(?:total|amount))/i.test(t)
    ) {
      const net = extractRowRightmostAmount(i);
      if (net !== null) {
        draftFields.netAmount = net;
        fieldConfidence.netAmount = 'MEDIUM';
      }
    }

    if (
      draftFields.vatAmount === undefined &&
      /(?:razem\s+vat|kwota\s+vat|warto[sś][cć]\s+vat|podatek\s+vat|suma\s+ptu|razem\s+ptu|vat\s+amount|tax\s+amount)/i.test(t)
    ) {
      const vat = extractRowRightmostAmount(i);
      if (vat !== null) {
        draftFields.vatAmount = vat;
        fieldConfidence.vatAmount = 'MEDIUM';
      }
    }
  }

  const vatTableTotals = extractVatSummaryTableAmounts(segments, {
    expectedCurrency: detectedCurrency,
    expectedGross: draftFields.grossAmount
  });
  const vatTableConfidence: 'HIGH' | 'MEDIUM' = vatTableTotals.hasTotalRow ? 'HIGH' : 'MEDIUM';
  if (draftFields.vatAmount === undefined && vatTableTotals.vat !== undefined) {
    draftFields.vatAmount = vatTableTotals.vat;
    fieldConfidence.vatAmount = vatTableConfidence;
  }
  if (draftFields.netAmount === undefined && vatTableTotals.net !== undefined) {
    draftFields.netAmount = vatTableTotals.net;
    fieldConfidence.netAmount = vatTableConfidence;
  }
  if (draftFields.grossAmount === undefined && vatTableTotals.gross !== undefined) {
    draftFields.grossAmount = vatTableTotals.gross;
    fieldConfidence.grossAmount = vatTableConfidence;
  }

  if (draftFields.grossAmount === undefined) {
    // Bottom half / last page fallback: largest plausible monetary token near lower right
    const maxPage = Math.max(...segments.map((s) => s.page));
    let bestFallback: number | undefined;
    for (const seg of segments) {
      if (seg.page < maxPage && segments.length > 20) continue;
      if (seg.top < 0.35 || seg.left < 0.4) continue;
      if (!isOcrTokenRelevantForFieldKind(seg.text, 'amount')) continue;
      const amt = extractOcrAmount(seg.text);
      if (amt !== null && amt > 0 && (bestFallback === undefined || amt > bestFallback)) {
        bestFallback = amt;
      }
    }
    if (bestFallback !== undefined) {
      draftFields.grossAmount = bestFallback;
      fieldConfidence.grossAmount = 'LOW';
    }
  }

  if (detectedNotePrefix && draftFields.grossAmount !== undefined) {
    if (draftFields.vatAmount === undefined) {
      draftFields.vatAmount = 0;
      fieldConfidence.vatAmount = 'HIGH';
    }
    if (draftFields.netAmount === undefined) {
      draftFields.netAmount = Math.round((draftFields.grossAmount - draftFields.vatAmount) * 100) / 100;
      fieldConfidence.netAmount = 'HIGH';
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.page > 1) break;
    const noteSubjectMatch = seg.text.match(/^(?:dotyczy|tytu[łl]|przedmiot(?:\s+noty)?)\s*:\s*(.+)$/i);
    if (noteSubjectMatch) {
      const val = noteSubjectMatch[1].trim();
      if (val.length >= 4 && !STANDALONE_LABEL_PHRASES.has(normalizeLabelCheck(val))) {
        draftFields.notes = val;
        fieldConfidence.notes = 'MEDIUM';
        break;
      }
    }
  }

  if (!draftFields.notes) {
    const itemNotes = extractInvoiceItemNotes(segments);
    if (itemNotes) {
      draftFields.notes = itemNotes;
      fieldConfidence.notes = 'MEDIUM';
    }
  }

  if (draftFields.grossAmount === undefined) {
    warnings.push('MISSING_GROSS_AMOUNT');
  } else if (
    draftFields.netAmount !== undefined &&
    draftFields.vatAmount !== undefined &&
    Math.abs(draftFields.netAmount + draftFields.vatAmount - draftFields.grossAmount) > 0.05
  ) {
    warnings.push('AMOUNT_MISMATCH');
  }

  return { draftFields, fieldConfidence, warnings };
}

