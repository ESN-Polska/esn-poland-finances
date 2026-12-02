import { XMLParser } from 'fast-xml-parser';
import { AccountingDocumentType, DocumentRecord, DocumentThirdParty } from '../models/accounting-document.model';
import { normalizeNip, normalizeTaxId } from '../models/nip.util';

export interface ParsedKsefLineItem {
  lineNumber: number;
  name: string;
  unit?: string;
  quantity?: number;
  unitPrice?: number;
  netAmount?: number;
  vatRate?: string;
  vatAmount?: number;
  grossAmount?: number;
}

export interface ParsedKsefInvoice {
  ksefNumber: string;
  invoiceNumber: string;
  invoiceType: string;
  currency: 'PLN' | 'EUR';
  originalCurrency?: string;
  issuedOn: string;
  saleDate: string;
  paymentDeadline?: string;
  sellerName: string;
  sellerNip: string;
  sellerAddress?: string;
  buyerName: string;
  buyerNip: string;
  buyerAddress?: string;
  thirdParties: DocumentThirdParty[];
  netAmount: number;
  vatAmount: number;
  grossAmount: number;
  sellerBankAccount?: string;
  lineItems: ParsedKsefLineItem[];
  notesSummary: string;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function toNumber(val: unknown): number {
  if (val === undefined || val === null || val === '') return 0;
  const parsed = Number(String(val).replace(',', '.').trim());
  return isNaN(parsed) ? 0 : Math.round(parsed * 100) / 100;
}

function round2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function extractPartyName(ident: any): string {
  if (!ident || typeof ident !== 'object') return '';
  if (ident.Nazwa) return String(ident.Nazwa).trim();
  const fullName = [ident.ImiePierwsze, ident.Nazwisko].filter(Boolean).join(' ').trim();
  return fullName || '';
}

function extractPartyTaxId(ident: any): string {
  if (!ident || typeof ident !== 'object') return '';
  if (ident.NIP) return normalizeTaxId(String(ident.NIP));
  if (ident.NrVatUE) {
    const prefix = ident.KodUE ? String(ident.KodUE).trim() : '';
    return normalizeTaxId(`${prefix}${ident.NrVatUE}`);
  }
  if (ident.NrID) return normalizeTaxId(String(ident.NrID));
  return '';
}

function extractAddress(adres: any): string {
  if (!adres || typeof adres !== 'object') return '';
  const parts = [adres.AdresL1, adres.AdresL2, adres.KodKraju].filter(Boolean).map((v) => String(v).trim());
  return parts.join(', ');
}

function extractIsoDate(val: unknown): string {
  if (!val) return '';
  const str = String(val).trim();
  const match = str.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : '';
}

/**
 * Parses KSeF FA(3) (and FA(2)-compatible) XML into a structured invoice object.
 */
export function parseKsefInvoiceXml(xmlContent: string, ksefNumber: string): ParsedKsefInvoice {
  const parsed = xmlParser.parse(xmlContent);
  const faktura = parsed?.Faktura;
  if (!faktura || typeof faktura !== 'object') {
    throw new Error(`Invalid KSeF invoice XML for ${ksefNumber}: missing <Faktura> root`);
  }

  const fa = faktura.Fa || {};
  const podmiot1 = faktura.Podmiot1 || {};
  const podmiot2 = faktura.Podmiot2 || {};
  const podmiot3List = asArray(faktura.Podmiot3);

  const rawCurrency = String(fa.KodWaluty || 'PLN').toUpperCase().trim();
  const currency: 'PLN' | 'EUR' = rawCurrency === 'EUR' ? 'EUR' : 'PLN';

  const issuedOn = extractIsoDate(fa.P_1) || new Date().toISOString().substring(0, 10);
  const saleDate =
    extractIsoDate(fa.P_6) ||
    extractIsoDate(fa.OkresFa?.P_6_Od) ||
    extractIsoDate(fa.OkresFa?.P_6_Do) ||
    issuedOn;

  const terminy = asArray(fa.Platnosc?.TerminPlatnosci);
  const paymentDeadline = terminy.length > 0 ? extractIsoDate(terminy[0]?.Termin) : '';

  const bankAccounts = asArray(fa.Platnosc?.RachunekBankowy);
  const sellerBankAccount = bankAccounts.length > 0 ? String(bankAccounts[0]?.NrRB || '').replace(/\s+/g, '') : '';

  // Totals in FA(3): P_15 is gross total; P_13_* are net bases, P_14_* are VAT sums
  const grossAmount = toNumber(fa.P_15);

  const netKeys = [
    'P_13_1', 'P_13_2', 'P_13_3', 'P_13_4', 'P_13_5',
    'P_13_6_1', 'P_13_6_2', 'P_13_6_3', 'P_13_7', 'P_13_8', 'P_13_9', 'P_13_10', 'P_13_11'
  ];
  const vatKeys = ['P_14_1', 'P_14_2', 'P_14_3', 'P_14_4', 'P_14_5'];

  let netSum = 0;
  let hasAnyNet = false;
  for (const k of netKeys) {
    if (fa[k] !== undefined && fa[k] !== null && fa[k] !== '') {
      hasAnyNet = true;
      netSum += toNumber(fa[k]);
    }
  }

  let vatSum = 0;
  for (const k of vatKeys) {
    if (fa[k] !== undefined && fa[k] !== null && fa[k] !== '') {
      vatSum += toNumber(fa[k]);
    }
  }

  const vatAmount = round2(vatSum);
  const netAmount = hasAnyNet ? round2(netSum) : round2(grossAmount - vatAmount);

  const sellerName = extractPartyName(podmiot1.DaneIdentyfikacyjne);
  const sellerNip = extractPartyTaxId(podmiot1.DaneIdentyfikacyjne);
  const sellerAddress = extractAddress(podmiot1.Adres);

  const buyerName = extractPartyName(podmiot2.DaneIdentyfikacyjne);
  const buyerNip = extractPartyTaxId(podmiot2.DaneIdentyfikacyjne);
  const buyerAddress = extractAddress(podmiot2.Adres);

  const thirdParties: DocumentThirdParty[] = podmiot3List
    .map((tp: any) => ({
      name: extractPartyName(tp?.DaneIdentyfikacyjne),
      taxId: extractPartyTaxId(tp?.DaneIdentyfikacyjne),
      role: tp?.Rola !== undefined ? String(tp.Rola) : tp?.OpisRoli ? String(tp.OpisRoli) : ''
    }))
    .filter((tp) => Boolean(tp.name || tp.taxId));

  const lineItems: ParsedKsefLineItem[] = asArray(fa.FaWiersz).map((w: any, idx: number) => ({
    lineNumber: Number(w.NrWierszaFa) || idx + 1,
    name: String(w.P_7 || '').trim(),
    unit: w.P_8A ? String(w.P_8A).trim() : undefined,
    quantity: w.P_8B !== undefined ? toNumber(w.P_8B) : undefined,
    unitPrice: w.P_9A !== undefined ? toNumber(w.P_9A) : w.P_9B !== undefined ? toNumber(w.P_9B) : undefined,
    netAmount: w.P_11 !== undefined ? toNumber(w.P_11) : undefined,
    vatRate: w.P_12 !== undefined ? String(w.P_12).trim() : undefined,
    vatAmount: w.P_11Vat !== undefined ? toNumber(w.P_11Vat) : undefined,
    grossAmount: w.P_11A !== undefined ? toNumber(w.P_11A) : undefined
  }));

  const topItemNames = lineItems
    .map((li) => li.name)
    .filter(Boolean)
    .slice(0, 3);
  const originalCurrency = rawCurrency !== 'PLN' && rawCurrency !== 'EUR' ? rawCurrency : undefined;
  const currencyPrefix = originalCurrency ? `[${grossAmount.toFixed(2)} ${originalCurrency}] ` : '';
  const notesSummary = `${currencyPrefix}${topItemNames.join('; ')}`.trim().slice(0, 300);

  return {
    ksefNumber,
    invoiceNumber: String(fa.P_2 || ksefNumber).trim(),
    invoiceType: String(fa.RodzajFaktury || 'VAT').trim(),
    currency,
    originalCurrency,
    issuedOn,
    saleDate,
    paymentDeadline: paymentDeadline || undefined,
    sellerName,
    sellerNip,
    sellerAddress,
    buyerName,
    buyerNip,
    buyerAddress,
    thirdParties,
    netAmount,
    vatAmount,
    grossAmount,
    sellerBankAccount: sellerBankAccount || undefined,
    lineItems,
    notesSummary
  };
}

/**
 * Determines whether a KSeF invoice is REVENUE (issued by ESN Poland) or COST (received by ESN Poland).
 */
export function resolveKsefDocumentType(
  parsed: ParsedKsefInvoice,
  esnPolandNip: string,
  subjectHint?: 'Subject1' | 'Subject2' | 'Subject3'
): AccountingDocumentType {
  const ownNip = normalizeNip(esnPolandNip);
  const sellerNip = normalizeNip(parsed.sellerNip);
  if (ownNip && sellerNip && ownNip === sellerNip) {
    return 'REVENUE';
  }
  if (subjectHint === 'Subject1') {
    return 'REVENUE';
  }
  return 'COST';
}

/**
 * Converts a parsed KSeF invoice into a DocumentRecord without setting codeAllocations.
 */
export function mapKsefInvoiceToDocumentRecord(params: {
  parsed: ParsedKsefInvoice;
  esnPolandNip: string;
  subjectHint?: 'Subject1' | 'Subject2' | 'Subject3';
  existing?: DocumentRecord | null;
  xmlS3Key?: string;
  pdfAttachment?: {
    fileId: string;
    fileName: string;
    fileSize: number;
    contentType: string;
    s3Key: string;
    uploadedAt: string;
  };
  xmlAttachment?: {
    fileId: string;
    fileName: string;
    fileSize: number;
    contentType: string;
    s3Key: string;
    uploadedAt: string;
  };
}): DocumentRecord {
  const { parsed, existing } = params;
  const nowIso = new Date().toISOString();
  const docType = resolveKsefDocumentType(parsed, params.esnPolandNip, params.subjectHint);
  const parsedYear = parseInt(parsed.issuedOn.substring(0, 4), 10) || new Date().getFullYear();

  const existingAttachments = Array.isArray(existing?.attachments) ? [...existing!.attachments] : [];
  const nextAttachments = [...existingAttachments];

  for (const candidate of [params.pdfAttachment, params.xmlAttachment]) {
    if (candidate && !nextAttachments.some((a) => a.s3Key === candidate.s3Key)) {
      nextAttachments.push({
        ...candidate,
        name: candidate.fileName
      });
    }
  }

  const baseData: any = existing ? { ...existing } : {};

  return new DocumentRecord({
    ...baseData,
    id: existing?.id || `ksef_${parsed.ksefNumber.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    year: existing?.year !== undefined ? existing.year : parsedYear,
    documentType: existing?.documentType || docType,
    invoiceNumber: existing?.invoiceNumber || parsed.invoiceNumber,
    ksefNumber: parsed.ksefNumber,
    issuedBy: existing?.issuedBy || parsed.sellerName,
    issuedByTaxId: existing?.issuedByTaxId || parsed.sellerNip,
    issuedTo: parsed.buyerName || existing?.issuedTo || '',
    issuedToTaxId: parsed.buyerNip || existing?.issuedToTaxId || '',
    thirdParties: parsed.thirdParties.length > 0 ? parsed.thirdParties : existing?.thirdParties || [],
    source: existing?.source && existing.source !== 'MANUAL' ? existing.source : 'KSEF',
    ksefSyncedAt: nowIso,
    ksefInvoiceType: parsed.invoiceType,
    ksefXmlS3Key: params.xmlS3Key || existing?.ksefXmlS3Key || '',
    sellerBankAccount: parsed.sellerBankAccount || existing?.sellerBankAccount || '',
    issuedOn: existing?.issuedOn || parsed.issuedOn,
    saleDate: existing?.saleDate || parsed.saleDate,
    paymentDeadline: existing?.paymentDeadline || parsed.paymentDeadline || '',
    currency: existing?.currency || parsed.currency,
    originalCurrency: parsed.originalCurrency || existing?.originalCurrency || '',
    grossAmount: existing?.grossAmount !== undefined ? existing.grossAmount : parsed.grossAmount,
    vatAmount: existing?.vatAmount !== undefined ? existing.vatAmount : parsed.vatAmount,
    netAmount: existing?.netAmount !== undefined ? existing.netAmount : parsed.netAmount,
    paymentOrigin: existing?.paymentOrigin || 'TRANSACTIONS',
    linkedTransactions: existing?.linkedTransactions || [],
    // Keep codeAllocations manual/empty on new KSeF imports
    codeAllocations: existing?.codeAllocations || [],
    attachments: nextAttachments,
    status: existing?.status || 'UNPAID',
    notes: existing?.notes !== undefined && existing.notes !== '' ? existing.notes : parsed.notesSummary,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
    createdBy: existing?.createdBy || 'ksef-sync',
    updatedBy: 'ksef-sync'
  });
}
