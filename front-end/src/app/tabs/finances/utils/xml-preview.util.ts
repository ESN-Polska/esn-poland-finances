export interface XmlSyntaxLine {
  indent: number;
  declaration?: string;
  comment?: string;
  openTag?: string;
  attrs?: string;
  text?: string;
  closeTag?: string;
  selfClosing?: boolean;
}

export interface KsefXmlParty {
  label?: string;
  role?: string;
  name: string;
  taxId?: string;
  address?: string;
  email?: string;
  phone?: string;
}

export interface KsefXmlLineItem {
  lineNo: string;
  name: string;
  indexCode?: string;
  unit?: string;
  quantity?: string;
  unitPrice?: string;
  netAmount?: string;
  vatRate?: string;
  grossAmount?: string;
}

export interface KsefXmlChargeItem {
  kind: 'CHARGE' | 'DEDUCTION';
  amount: string;
  reason?: string;
}

export interface KsefXmlCorrectionRef {
  invoiceNumber?: string;
  issuedOn?: string;
  ksefNumber?: string;
}

export interface KsefXmlSummary {
  schemaLabel?: string;
  invoiceType: string;
  invoiceNumber: string;
  currency: string;
  issuedOn?: string;
  saleDate?: string;
  issuePlace?: string;
  seller: KsefXmlParty;
  buyer: KsefXmlParty;
  thirdParties: KsefXmlParty[];
  lineItems: KsefXmlLineItem[];
  charges: KsefXmlChargeItem[];
  netTotal?: string;
  vatTotal?: string;
  grossTotal?: string;
  paymentStatus?: string;
  paidOn?: string;
  paymentMethod?: string;
  paymentDeadline?: string;
  bankAccount?: string;
  correctionReason?: string;
  correctedInvoices: KsefXmlCorrectionRef[];
}

export interface ParsedXmlPreview {
  rawXml: string;
  rootTag: string;
  isKsef: boolean;
  ksefSummary?: KsefXmlSummary;
  syntaxLines: XmlSyntaxLine[];
}

function directChildren(parent: Element | null | undefined, localName?: string): Element[] {
  if (!parent) return [];
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i];
    if (!localName || ch.localName === localName) {
      out.push(ch);
    }
  }
  return out;
}

function firstChild(parent: Element | null | undefined, localName: string): Element | null {
  return directChildren(parent, localName)[0] || null;
}

function childText(parent: Element | null | undefined, localName: string): string {
  const el = firstChild(parent, localName);
  return el?.textContent?.trim() || '';
}

function extractParty(el: Element | null): KsefXmlParty {
  if (!el) return { name: '' };
  const ident = firstChild(el, 'DaneIdentyfikacyjne');
  const adres = firstChild(el, 'Adres');
  const kontakt = firstChild(el, 'DaneKontaktowe');

  let name = childText(ident, 'Nazwa');
  if (!name) {
    name = [childText(ident, 'ImiePierwsze'), childText(ident, 'Nazwisko')].filter(Boolean).join(' ').trim();
  }

  let taxId = childText(ident, 'NIP');
  if (!taxId) {
    const vatUe = childText(ident, 'NrVatUE');
    const kodUe = childText(ident, 'KodUE');
    if (vatUe) taxId = `${kodUe}${vatUe}`;
  }
  if (!taxId) {
    taxId = childText(ident, 'NrID');
  }

  const address = [childText(adres, 'AdresL1'), childText(adres, 'AdresL2'), childText(adres, 'KodKraju')]
    .filter(Boolean)
    .join(', ');

  return {
    name,
    taxId: taxId || undefined,
    address: address || undefined,
    email: childText(kontakt, 'Email') || undefined,
    phone: childText(kontakt, 'Telefon') || undefined,
    role: childText(el, 'Rola') || childText(el, 'OpisRoli') || undefined
  };
}

function sumNumericTags(fa: Element, prefix: string): string | undefined {
  let sum = 0;
  let found = false;
  for (const ch of directChildren(fa)) {
    if (ch.localName.startsWith(prefix)) {
      const val = Number((ch.textContent || '').replace(',', '.').trim());
      if (Number.isFinite(val)) {
        sum += val;
        found = true;
      }
    }
  }
  if (!found) return undefined;
  return (Math.round(sum * 100) / 100).toFixed(2);
}

function parseKsefInvoiceSummary(root: Element): KsefXmlSummary | undefined {
  if (root.localName !== 'Faktura') return undefined;
  const naglowek = firstChild(root, 'Naglowek');
  const podmiot1 = firstChild(root, 'Podmiot1');
  const podmiot2 = firstChild(root, 'Podmiot2');
  const fa = firstChild(root, 'Fa');
  if (!fa) return undefined;

  const kodForm = firstChild(naglowek, 'KodFormularza');
  const schemaVer = kodForm?.getAttribute('wersjaSchemy') || '';
  const formName = kodForm?.textContent?.trim() || '';
  const schemaLabel = [formName, schemaVer].filter(Boolean).join(' ').trim() || undefined;

  const lineItems: KsefXmlLineItem[] = directChildren(fa, 'FaWiersz').map((row, idx) => ({
    lineNo: childText(row, 'NrWierszaFa') || String(idx + 1),
    name: childText(row, 'P_7') || '—',
    indexCode: childText(row, 'Indeks') || undefined,
    unit: childText(row, 'P_8A') || undefined,
    quantity: childText(row, 'P_8B') || undefined,
    unitPrice: childText(row, 'P_9A') || childText(row, 'P_9B') || undefined,
    netAmount: childText(row, 'P_11') || undefined,
    vatRate: childText(row, 'P_12') ? `${childText(row, 'P_12')}%` : undefined,
    grossAmount: childText(row, 'P_11A') || undefined
  }));

  const charges: KsefXmlChargeItem[] = [];
  const rozliczenie = firstChild(fa, 'Rozliczenie');
  for (const obc of directChildren(rozliczenie, 'Obciazenia')) {
    const amount = childText(obc, 'Kwota');
    if (amount) {
      charges.push({ kind: 'CHARGE', amount, reason: childText(obc, 'Powod') || undefined });
    }
  }
  for (const odl of directChildren(rozliczenie, 'Odliczenia')) {
    const amount = childText(odl, 'Kwota');
    if (amount) {
      charges.push({ kind: 'DEDUCTION', amount, reason: childText(odl, 'Powod') || undefined });
    }
  }

  const correctedInvoices: KsefXmlCorrectionRef[] = directChildren(fa, 'DaneFaKorygowanej').map((c) => ({
    invoiceNumber: childText(c, 'NrFaKorygowanej') || undefined,
    issuedOn: childText(c, 'DataWystFaKorygowanej') || undefined,
    ksefNumber: childText(c, 'NrKSeFFaKorygowanej') || undefined
  }));

  const platnosc = firstChild(fa, 'Platnosc');
  const terminEl = firstChild(platnosc, 'TerminPlatnosci');
  const rbankEl = firstChild(platnosc, 'RachunekBankowy');
  const zaplacono = childText(platnosc, 'Zaplacono');

  const thirdParties: KsefXmlParty[] = directChildren(root, 'Podmiot3').map((p3) => extractParty(p3));

  return {
    schemaLabel,
    invoiceType: childText(fa, 'RodzajFaktury') || 'VAT',
    invoiceNumber: childText(fa, 'P_2') || '—',
    currency: childText(fa, 'KodWaluty') || 'PLN',
    issuedOn: childText(fa, 'P_1') || undefined,
    saleDate: childText(fa, 'P_6') || undefined,
    issuePlace: childText(fa, 'P_1M') || undefined,
    seller: extractParty(podmiot1),
    buyer: extractParty(podmiot2),
    thirdParties,
    lineItems,
    charges,
    netTotal: sumNumericTags(fa, 'P_13_'),
    vatTotal: sumNumericTags(fa, 'P_14_'),
    grossTotal: childText(fa, 'P_15') || undefined,
    paymentStatus: zaplacono === '1' ? 'PAID' : undefined,
    paidOn: childText(platnosc, 'DataZaplaty') || undefined,
    paymentMethod: childText(platnosc, 'FormaPlatnosci') || undefined,
    paymentDeadline: childText(terminEl, 'Termin') || undefined,
    bankAccount: childText(rbankEl, 'NrRB') || undefined,
    correctionReason: childText(fa, 'PrzyczynaKorekty') || undefined,
    correctedInvoices
  };
}

function formatAttributes(el: Element): string {
  if (!el.attributes || el.attributes.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes[i];
    parts.push(`${a.name}="${a.value}"`);
  }
  return parts.join(' ');
}

function buildSyntaxLines(node: Element, indent: number, out: XmlSyntaxLine[]): void {
  const attrs = formatAttributes(node);
  const childElements = directChildren(node);

  if (childElements.length === 0) {
    const text = (node.textContent || '').trim();
    if (!text) {
      out.push({ indent, openTag: node.tagName, attrs: attrs || undefined, selfClosing: true });
    } else {
      out.push({
        indent,
        openTag: node.tagName,
        attrs: attrs || undefined,
        text,
        closeTag: node.tagName
      });
    }
    return;
  }

  out.push({ indent, openTag: node.tagName, attrs: attrs || undefined });
  for (const ch of childElements) {
    buildSyntaxLines(ch, indent + 1, out);
  }
  out.push({ indent, closeTag: node.tagName });
}

export function parseXmlForPreview(rawXml: string): ParsedXmlPreview {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawXml, 'application/xml');
  const parserError = doc.querySelector('parsererror');
  if (parserError || !doc.documentElement) {
    throw new Error(parserError?.textContent || 'Invalid XML document');
  }

  const root = doc.documentElement;
  const syntaxLines: XmlSyntaxLine[] = [];
  const declMatch = rawXml.replace(/^\s+/, '').match(/^<\?xml[^?]*\?>/);
  if (declMatch) {
    syntaxLines.push({ indent: 0, declaration: declMatch[0] });
  }
  buildSyntaxLines(root, 0, syntaxLines);

  const ksefSummary = parseKsefInvoiceSummary(root);

  return {
    rawXml,
    rootTag: root.localName || root.tagName,
    isKsef: Boolean(ksefSummary),
    ksefSummary,
    syntaxLines
  };
}
