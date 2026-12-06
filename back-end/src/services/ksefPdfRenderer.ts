import * as crypto from 'crypto';
import { renderPdfFromXml } from '@mdab25/ksef-pdf';
import { KsefEnvironment } from '../models/configurations.model';
import { normalizeNip } from '../models/nip.util';
import { ParsedKsefInvoice } from './ksefXmlParser';

const KSEF_QR_BASE_URLS: Record<KsefEnvironment, string> = {
  PROD: 'https://qr.ksef.mf.gov.pl/invoice',
  DEMO: 'https://qr-demo.ksef.mf.gov.pl/invoice',
  TEST: 'https://qr-test.ksef.mf.gov.pl/invoice'
};

function formatDateDdMmYyyy(isoDate?: string): string {
  if (!isoDate) return '';
  const match = String(isoDate).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return '';
  return `${match[3]}-${match[2]}-${match[1]}`;
}

export function buildKsefVerificationQrUrl(params: {
  rawXml: string | Buffer;
  sellerNip?: string;
  issuedOn?: string;
  environment?: KsefEnvironment;
}): string | undefined {
  const nip = normalizeNip(params.sellerNip);
  const dateDdMmYyyy = formatDateDdMmYyyy(params.issuedOn);
  if (!nip || !dateDdMmYyyy) return undefined;

  const xmlBytes = Buffer.isBuffer(params.rawXml) ? params.rawXml : Buffer.from(params.rawXml, 'utf-8');
  const sha256Base64Url = crypto.createHash('sha256').update(xmlBytes).digest('base64url');
  const baseUrl = KSEF_QR_BASE_URLS[params.environment || 'PROD'] || KSEF_QR_BASE_URLS.PROD;

  return `${baseUrl}/${nip}/${dateDdMmYyyy}/${sha256Base64Url}`;
}

/**
 * Renders the official Ministry of Finance KSeF PDF visualization (CIRFMF/ksef-pdf-generator)
 * from raw FA(1)/FA(2)/FA(3)/FA_RR(1)/PEF XML, including KSeF number and verification QR code.
 */
export async function renderKsefInvoicePdfBuffer(params: {
  rawXml: string | Buffer;
  parsed: ParsedKsefInvoice;
  environment?: KsefEnvironment;
  ksefAcquisitionDate?: string;
}): Promise<Buffer> {
  const xmlBytes = Buffer.isBuffer(params.rawXml)
    ? params.rawXml
    : Buffer.from(params.rawXml, 'utf-8');

  const qrCode = buildKsefVerificationQrUrl({
    rawXml: xmlBytes,
    sellerNip: params.parsed.sellerNip,
    issuedOn: params.parsed.issuedOn,
    environment: params.environment
  });

  const pdfBytes = await renderPdfFromXml(xmlBytes, {
    nrKSeF: params.parsed.ksefNumber || undefined,
    ksefAcquisitionDate: params.ksefAcquisitionDate || undefined,
    qrCode
  });

  return Buffer.from(pdfBytes);
}
