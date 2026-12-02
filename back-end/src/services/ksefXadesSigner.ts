import * as crypto from 'crypto';
import { SignedXml } from 'xml-crypto';

export type KsefSubjectIdentifierType = 'certificateSubject' | 'certificateFingerprint';

export interface ParsedKsefCertificateInfo {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  fingerprintSha256: string;
  serialNumber: string;
  keyType: 'rsa' | 'ec';
  isExpired: boolean;
}

class EcdsaSha256Algorithm {
  getSignature = (signedInfo: string | Buffer, privateKey: crypto.KeyLike): string => {
    const keyObj = crypto.createPrivateKey(privateKey as any);
    const signature = crypto.sign('sha256', Buffer.from(signedInfo), {
      key: keyObj,
      dsaEncoding: 'ieee-p1363'
    });
    return signature.toString('base64');
  };

  verifySignature = (material: string | Buffer, key: crypto.KeyLike, signatureValue: string): boolean => {
    const keyObj = crypto.createPublicKey(key as any);
    return crypto.verify(
      'sha256',
      Buffer.from(material),
      { key: keyObj, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signatureValue, 'base64')
    );
  };

  getAlgorithmName = (): string => 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256';
}

function normalizePem(raw: string): string {
  return String(raw || '').replace(/\r\n/g, '\n').trim();
}

function extractLeafCertBase64(certPem: string): string {
  const match = normalizePem(certPem).match(/-----BEGIN CERTIFICATE-----\s*([\s\S]+?)\s*-----END CERTIFICATE-----/);
  if (!match) {
    throw new Error('Invalid PEM certificate format (missing BEGIN/END CERTIFICATE headers)');
  }
  return match[1].replace(/\s+/g, '');
}

/**
 * Validates an X.509 certificate and matching private key (RSA or ECDSA) and extracts safe metadata.
 */
const MAX_PEM_BYTES = 32 * 1024;

export function parseAndValidateKsefCredentials(
  certificatePem: string,
  privateKeyPem: string,
  passphrase?: string
): {
  certificatePem: string;
  decryptedPrivateKeyPem: string;
  info: ParsedKsefCertificateInfo;
} {
  if (Buffer.byteLength(String(certificatePem || ''), 'utf8') > MAX_PEM_BYTES ||
      Buffer.byteLength(String(privateKeyPem || ''), 'utf8') > MAX_PEM_BYTES) {
    throw new Error('Certificate or private key exceeds the maximum allowed size (32 KB).');
  }
  const cleanCert = normalizePem(certificatePem);
  const cleanKey = normalizePem(privateKeyPem);

  let x509: crypto.X509Certificate;
  try {
    x509 = new crypto.X509Certificate(cleanCert);
  } catch (err: any) {
    throw new Error(`Invalid X.509 certificate: ${err?.message || err}`);
  }

  let privateKeyObj: crypto.KeyObject;
  try {
    privateKeyObj = crypto.createPrivateKey({
      key: cleanKey,
      format: 'pem',
      ...(passphrase ? { passphrase } : {})
    });
  } catch (err: any) {
    throw new Error(`Invalid private key or passphrase: ${err?.message || err}`);
  }

  const keyType = privateKeyObj.asymmetricKeyType;
  if (keyType !== 'rsa' && keyType !== 'ec') {
    throw new Error(`Unsupported private key type "${keyType}". KSeF requires RSA or ECDSA (P-256).`);
  }

  // Verify the private key matches the certificate's public key
  const certPubDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  const privPubDer = crypto.createPublicKey(privateKeyObj).export({ type: 'spki', format: 'der' });
  if (!certPubDer.equals(privPubDer)) {
    throw new Error('Private key does not match the provided X.509 certificate.');
  }

  const validToDate = new Date(x509.validTo);
  const validFromDate = new Date(x509.validFrom);
  const fingerprintSha256 = x509.fingerprint256.replace(/:/g, '').toUpperCase();

  // Export unencrypted PKCS#8 PEM so xml-crypto can sign without needing passphrase in memory later
  const decryptedPrivateKeyPem = privateKeyObj.export({ type: 'pkcs8', format: 'pem' }) as string;

  return {
    certificatePem: cleanCert,
    decryptedPrivateKeyPem,
    info: {
      subject: x509.subject,
      issuer: x509.issuer,
      validFrom: !isNaN(validFromDate.getTime()) ? validFromDate.toISOString() : x509.validFrom,
      validTo: !isNaN(validToDate.getTime()) ? validToDate.toISOString() : x509.validTo,
      fingerprintSha256,
      serialNumber: x509.serialNumber,
      keyType,
      isExpired: !isNaN(validToDate.getTime()) && validToDate.getTime() < Date.now()
    }
  };
}

/**
 * Converts OpenSSL X.509 subject string to RFC 2253 comma-separated IssuerName for XAdES X509IssuerName.
 */
function formatX509NameForXades(rawIssuer: string): string {
  return String(rawIssuer || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse()
    .join(', ');
}

function escapeXml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Builds KSeF 2.0 AuthTokenRequest XML document (UTF-8 without BOM).
 */
export function buildAuthTokenRequestXml(params: {
  challenge: string;
  nip: string;
  subjectIdentifierType?: KsefSubjectIdentifierType;
}): string {
  const subjectType = params.subjectIdentifierType || 'certificateSubject';
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<AuthTokenRequest xmlns="http://ksef.mf.gov.pl/auth/token/2.0">`,
    `  <Challenge>${escapeXml(params.challenge)}</Challenge>`,
    `  <ContextIdentifier>`,
    `    <Nip>${escapeXml(params.nip)}</Nip>`,
    `  </ContextIdentifier>`,
    `  <SubjectIdentifierType>${escapeXml(subjectType)}</SubjectIdentifierType>`,
    `</AuthTokenRequest>`
  ].join('\n');
}

/**
 * Signs a KSeF 2.0 AuthTokenRequest XML with an Enveloped XAdES-BES signature.
 */
export function signAuthTokenRequestXades(params: {
  authTokenRequestXml: string;
  certificatePem: string;
  privateKeyPem: string;
  passphrase?: string;
  signingTime?: Date;
}): string {
  const { certificatePem, decryptedPrivateKeyPem, info } = parseAndValidateKsefCredentials(
    params.certificatePem,
    params.privateKeyPem,
    params.passphrase
  );

  const certBase64 = extractLeafCertBase64(certificatePem);
  const certDer = Buffer.from(certBase64, 'base64');
  const certDigestBase64 = crypto.createHash('sha256').update(certDer).digest('base64');

  const x509 = new crypto.X509Certificate(certificatePem);
  const issuerName = formatX509NameForXades(x509.issuer);
  const serialDecimal = BigInt(`0x${x509.serialNumber.replace(/[^0-9a-fA-F]/g, '') || '0'}`).toString(10);

  const signatureId = 'Signature-1';
  const signedPropsId = 'SignedProperties-1';
  const signingTimeIso = (params.signingTime || new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const qualifyingPropertiesXml =
    `<xades:QualifyingProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" Target="#${signatureId}">` +
      `<xades:SignedProperties Id="${signedPropsId}">` +
        `<xades:SignedSignatureProperties>` +
          `<xades:SigningTime>${signingTimeIso}</xades:SigningTime>` +
          `<xades:SigningCertificate>` +
            `<xades:Cert>` +
              `<xades:CertDigest>` +
                `<ds:DigestMethod xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>` +
                `<ds:DigestValue xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${certDigestBase64}</ds:DigestValue>` +
              `</xades:CertDigest>` +
              `<xades:IssuerSerial>` +
                `<ds:X509IssuerName xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${escapeXml(issuerName)}</ds:X509IssuerName>` +
                `<ds:X509SerialNumber xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${serialDecimal}</ds:X509SerialNumber>` +
              `</xades:IssuerSerial>` +
            `</xades:Cert>` +
          `</xades:SigningCertificate>` +
        `</xades:SignedSignatureProperties>` +
      `</xades:SignedProperties>` +
    `</xades:QualifyingProperties>`;

  const signatureAlgorithm =
    info.keyType === 'ec'
      ? 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256'
      : 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';

  const sig = new SignedXml({
    privateKey: decryptedPrivateKeyPem,
    publicCert: certificatePem,
    signatureAlgorithm,
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
    objects: [{ content: qualifyingPropertiesXml }]
  });

  (sig as any).SignatureAlgorithms['http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256'] = EcdsaSha256Algorithm;

  // 1. Reference to the AuthTokenRequest root element (enveloped signature)
  sig.addReference({
    xpath: "/*[local-name()='AuthTokenRequest']",
    isEmptyUri: true,
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/2001/10/xml-exc-c14n#'
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256'
  });

  // 2. Reference to XAdES SignedProperties inside <ds:Object>
  sig.addReference({
    xpath: "//*[local-name()='SignedProperties']",
    uri: signedPropsId,
    type: 'http://uri.etsi.org/01903#SignedProperties',
    transforms: ['http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256'
  });

  sig.computeSignature(params.authTokenRequestXml, {
    prefix: 'ds',
    attrs: { Id: signatureId },
    location: { reference: "/*[local-name()='AuthTokenRequest']", action: 'append' }
  });

  return sig.getSignedXml();
}
