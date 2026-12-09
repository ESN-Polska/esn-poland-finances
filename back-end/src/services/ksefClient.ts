import * as crypto from 'crypto';
import axios, { AxiosInstance } from 'axios';
import { KsefEnvironment } from '../models/configurations.model';
import {
  buildAuthTokenRequestXml,
  KsefSubjectIdentifierType,
  signAuthTokenRequestXades
} from './ksefXadesSigner';

export type KsefSubjectType = 'Subject1' | 'Subject2' | 'Subject3';

export interface KsefInvoiceMetadataItem {
  ksefNumber: string;
  invoiceNumber?: string;
  issueDate?: string;
  invoicingDate?: string;
  permanentStorageDate?: string;
  seller?: {
    nip?: string;
    name?: string;
  };
  buyer?: {
    identifier?: { type?: string; value?: string };
    name?: string;
  };
  netAmount?: number;
  grossAmount?: number;
  vatAmount?: number;
  currency?: string;
  invoicingMode?: string;
  invoiceType?: string;
}

export interface KsefAuthTokens {
  accessToken: string;
  accessTokenValidUntil?: string;
  refreshToken?: string;
}

const KSEF_BASE_URLS: Record<KsefEnvironment, string> = {
  PROD: 'https://api.ksef.mf.gov.pl/v2',
  DEMO: 'https://api-demo.ksef.mf.gov.pl/v2',
  TEST: 'https://api-test.ksef.mf.gov.pl/v2'
};

interface CachedAccessToken {
  tokens: KsefAuthTokens;
  expiresAtMs: number;
}

// Ephemeral in-memory token cache per warm Lambda execution environment (never persisted to disk/DB).
const warmTokenCache = new Map<string, CachedAccessToken>();

export function clearWarmKsefTokenCache(): void {
  warmTokenCache.clear();
}

function buildTokenCacheKey(env: KsefEnvironment, nip: string, certPem: string, subjectType?: string): string {
  const certHash = crypto.createHash('sha256').update(String(certPem || '')).digest('hex').slice(0, 16);
  return `${env}:${nip}:${subjectType || 'certificateSubject'}:${certHash}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class KsefRateLimitError extends Error {
  constructor(
    public readonly retryAfterSeconds: number,
    message: string
  ) {
    super(message);
    this.name = 'KsefRateLimitError';
  }
}

export class KsefBatchDeadlineError extends Error {
  constructor(message = 'Batch time limit reached.') {
    super(message);
    this.name = 'KsefBatchDeadlineError';
  }
}

export interface KsefMetadataPage {
  invoices: KsefInvoiceMetadataItem[];
  windowStartIso: string;
  windowEndIso: string;
  pageOffset: number;
  windowCompleted: boolean;
}

function parseRetryAfterSeconds(err: any): number {
  const headerVal = err?.response?.headers?.['retry-after'] || err?.response?.headers?.['Retry-After'];
  if (headerVal) {
    const parsed = parseInt(String(headerVal), 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  const rawBody = typeof err?.response?.data === 'string'
    ? err.response.data
    : JSON.stringify(err?.response?.data || '');
  const plMatch = rawBody.match(/po\s+(\d+)\s+sekund/i) || rawBody.match(/in\s+(\d+)\s+second/i);
  if (plMatch) {
    const parsed = parseInt(plMatch[1], 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return 60;
}

function formatKsefAxiosError(err: any): string {
  if (err?.response?.data) {
    const dataStr = typeof err.response.data === 'string'
      ? err.response.data
      : JSON.stringify(err.response.data);
    return `${err.message}: ${dataStr}`;
  }
  return err?.message || String(err);
}

export type KsefRateLimitWaitHandler = (info: {
  retryAfterSeconds: number;
  waitMs: number;
  attempt: number;
}) => Promise<void> | void;

export class KsefApiClient {
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;
  private readonly maxRetryWaitMs: number;
  private readonly deadlineMs?: number;
  private readonly onRateLimitWait?: KsefRateLimitWaitHandler;

  constructor(
    private readonly environment: KsefEnvironment,
    options?: {
      maxRetryWaitMs?: number;
      deadlineMs?: number;
      onRateLimitWait?: KsefRateLimitWaitHandler;
    }
  ) {
    this.baseUrl = KSEF_BASE_URLS[environment] || KSEF_BASE_URLS.TEST;
    this.maxRetryWaitMs = options?.maxRetryWaitMs ?? 15000;
    this.deadlineMs = options?.deadlineMs;
    this.onRateLimitWait = options?.onRateLimitWait;
    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 25000
    });
  }

  private async withRateLimitRetry<T>(fn: () => Promise<T>): Promise<T> {
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await fn();
      } catch (err: any) {
        if (err?.response?.status === 429) {
          const retryAfterSeconds = parseRetryAfterSeconds(err);
          const waitMs = (retryAfterSeconds + 1) * 1000;
          const remainingBudgetMs = this.deadlineMs ? this.deadlineMs - Date.now() : Infinity;

          if (attempt < maxAttempts - 1 && waitMs <= this.maxRetryWaitMs && waitMs < remainingBudgetMs - 5000) {
            try {
              await this.onRateLimitWait?.({ retryAfterSeconds, waitMs, attempt: attempt + 1 });
            } catch {
              // Ignore progress reporting errors before sleeping
            }
            await sleep(waitMs);
            continue;
          }

          throw new KsefRateLimitError(retryAfterSeconds, formatKsefAxiosError(err));
        }
        if (err?.response?.status === 401) {
          warmTokenCache.clear();
        }
        throw err;
      }
    }
    throw new Error('Unexpected retry loop termination');
  }

  /**
   * Authenticates with KSeF 2.0 using an X.509 certificate + private key via XAdES-BES signature.
   * Reuses warm in-memory bearer tokens while at least 2 minutes of validity remain unless forceRefresh is set.
   */
  async authenticateWithCertificate(params: {
    nip: string;
    certificatePem: string;
    privateKeyPem: string;
    passphrase?: string;
    subjectIdentifierType?: KsefSubjectIdentifierType;
    forceRefresh?: boolean;
  }): Promise<KsefAuthTokens> {
    const cacheKey = buildTokenCacheKey(
      this.environment,
      params.nip,
      params.certificatePem,
      params.subjectIdentifierType
    );

    if (!params.forceRefresh) {
      const cached = warmTokenCache.get(cacheKey);
      if (cached && cached.expiresAtMs - Date.now() > 120_000) {
        return cached.tokens;
      }
    }

    // 1. Challenge
    const challengeRes = await this.withRateLimitRetry(() => this.http.post('/auth/challenge', {}));
    const challenge: string = challengeRes.data?.challenge;
    if (!challenge) {
      throw new Error('KSeF /auth/challenge returned empty challenge');
    }

    // 2. Build & sign AuthTokenRequest XML with XAdES-BES
    const rawXml = buildAuthTokenRequestXml({
      challenge,
      nip: params.nip,
      subjectIdentifierType: params.subjectIdentifierType || 'certificateSubject'
    });

    const signedXml = signAuthTokenRequestXades({
      authTokenRequestXml: rawXml,
      certificatePem: params.certificatePem,
      privateKeyPem: params.privateKeyPem,
      passphrase: params.passphrase
    });

    // 3. Submit signed XML to /auth/xades-signature
    const verifyChain = this.environment === 'PROD';
    const xadesRes = await this.withRateLimitRetry(() =>
      this.http.post('/auth/xades-signature', signedXml, {
        params: { verifyCertificateChain: verifyChain },
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          Accept: 'application/json'
        }
      })
    );

    const referenceNumber: string = xadesRes.data?.referenceNumber;
    const authToken: string = xadesRes.data?.authenticationToken?.token || xadesRes.data?.authenticationToken;
    if (!referenceNumber || !authToken) {
      throw new Error('KSeF /auth/xades-signature did not return referenceNumber / authenticationToken');
    }

    // 4. Poll GET /auth/{referenceNumber}
    const maxAttempts = 15;
    let verified = false;
    await sleep(1000);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const statusRes = await this.withRateLimitRetry(() =>
        this.http.get(`/auth/${encodeURIComponent(referenceNumber)}`, {
          headers: { Authorization: `Bearer ${authToken}` }
        })
      );

      const statusCode = Number(statusRes.data?.status?.code);
      const statusDesc = statusRes.data?.status?.description || statusRes.data?.status?.details?.join('; ') || '';
      if (statusCode === 200) {
        verified = true;
        break;
      }
      if (statusCode >= 400) {
        throw new Error(`KSeF authentication rejected (${statusCode}): ${statusDesc}`);
      }
      await sleep(1500);
    }

    if (!verified) {
      throw new Error('Timed out waiting for KSeF XAdES authentication verification');
    }

    // 5. Redeem access token
    const redeemRes = await this.withRateLimitRetry(() =>
      this.http.post(
        '/auth/token/redeem',
        {},
        { headers: { Authorization: `Bearer ${authToken}` } }
      )
    );

    const accessToken: string = redeemRes.data?.accessToken?.token || redeemRes.data?.accessToken;
    const accessTokenValidUntil: string | undefined = redeemRes.data?.accessToken?.validUntil;
    const refreshToken: string | undefined = redeemRes.data?.refreshToken?.token || redeemRes.data?.refreshToken;

    if (!accessToken) {
      throw new Error('KSeF /auth/token/redeem returned empty accessToken');
    }

    const tokens: KsefAuthTokens = { accessToken, accessTokenValidUntil, refreshToken };
    const parsedExpiryMs = accessTokenValidUntil ? new Date(accessTokenValidUntil).getTime() : NaN;
    const expiresAtMs = !isNaN(parsedExpiryMs) ? parsedExpiryMs : Date.now() + 10 * 60 * 1000;
    warmTokenCache.set(cacheKey, { tokens, expiresAtMs });

    return tokens;
  }

  /**
   * Streams invoice metadata page-by-page across 85-day chunks (within KSeF's 3-month limit)
   * so callers can persist invoices and advance watermarks incrementally.
   */
  async *iterateInvoicesMetadata(params: {
    accessToken: string;
    subjectType: KsefSubjectType;
    fromIso: string;
    toIso: string;
    dateType?: 'PermanentStorage' | 'Issue' | 'Invoicing';
    pageSize?: number;
  }): AsyncGenerator<KsefMetadataPage> {
    const dateType = params.dateType || 'PermanentStorage';
    const pageSize = Math.min(Math.max(params.pageSize || 250, 10), 250);

    const startMs = new Date(params.fromIso).getTime();
    const endMs = new Date(params.toIso).getTime();
    if (isNaN(startMs) || isNaN(endMs) || startMs > endMs) {
      return;
    }

    const chunkSpanMs = 85 * 24 * 60 * 60 * 1000;
    const seenKsefNumbers = new Set<string>();

    let windowStart = startMs;
    while (windowStart <= endMs) {
      const windowEnd = Math.min(windowStart + chunkSpanMs, endMs);
      const windowEndIso = new Date(windowEnd).toISOString();
      let pageOffset = 0;

      while (true) {
        if (this.deadlineMs && Date.now() >= this.deadlineMs) {
          throw new KsefBatchDeadlineError();
        }

        const windowStartIso = new Date(windowStart).toISOString();
        const res = await this.withRateLimitRetry(() =>
          this.http.post(
            '/invoices/query/metadata',
            {
              subjectType: params.subjectType,
              dateRange: {
                dateType,
                from: windowStartIso,
                to: windowEndIso
              }
            },
            {
              params: { pageSize, pageOffset, sortOrder: 'Asc' },
              headers: {
                Authorization: `Bearer ${params.accessToken}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
              }
            }
          )
        );

        const invoices: KsefInvoiceMetadataItem[] = Array.isArray(res.data?.invoices)
          ? res.data.invoices
          : Array.isArray(res.data?.invoiceMetadataList)
          ? res.data.invoiceMetadataList
          : [];

        const pageItems: KsefInvoiceMetadataItem[] = [];
        for (const inv of invoices) {
          if (inv?.ksefNumber && !seenKsefNumbers.has(inv.ksefNumber)) {
            seenKsefNumbers.add(inv.ksefNumber);
            pageItems.push(inv);
          }
        }

        const hasMore = Boolean(res.data?.hasMore);
        const isTruncated = Boolean(res.data?.isTruncated);
        const lastStorage = isTruncated && invoices.length > 0
          ? invoices[invoices.length - 1]?.permanentStorageDate
          : undefined;
        const nextTruncatedMs = lastStorage ? new Date(lastStorage).getTime() : NaN;
        const canContinueTruncated = isTruncated && Number.isFinite(nextTruncatedMs) && nextTruncatedMs > windowStart;
        const windowCompleted = !canContinueTruncated && (!hasMore || invoices.length < pageSize);

        yield {
          invoices: pageItems,
          windowStartIso,
          windowEndIso,
          pageOffset,
          windowCompleted
        };

        if (canContinueTruncated) {
          windowStart = nextTruncatedMs;
          pageOffset = 0;
          continue;
        }

        if (!hasMore || invoices.length < pageSize) {
          break;
        }
        pageOffset += 1;
      }

      windowStart = windowEnd + 1;
    }
  }

  /**
   * Queries invoice metadata across 85-day chunks (within KSeF's 3-month limit) with pagination.
   */
  async queryInvoicesMetadata(params: {
    accessToken: string;
    subjectType: KsefSubjectType;
    fromIso: string;
    toIso: string;
    dateType?: 'PermanentStorage' | 'Issue' | 'Invoicing';
    pageSize?: number;
  }): Promise<KsefInvoiceMetadataItem[]> {
    const allItems: KsefInvoiceMetadataItem[] = [];
    for await (const page of this.iterateInvoicesMetadata(params)) {
      allItems.push(...page.invoices);
    }
    return allItems;
  }

  /**
   * Downloads raw FA(3) XML for a given KSeF number.
   */
  async downloadInvoiceXml(accessToken: string, ksefNumber: string): Promise<string> {
    const res = await this.withRateLimitRetry(() =>
      this.http.get(`/invoices/ksef/${encodeURIComponent(ksefNumber)}`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/xml, text/xml'
        },
        responseType: 'text'
      })
    );
    return typeof res.data === 'string' ? res.data : String(res.data || '');
  }
}
