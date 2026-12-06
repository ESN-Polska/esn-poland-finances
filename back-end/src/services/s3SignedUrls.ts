import { S3 } from 'idea-aws';

/**
 * Default presigned GET expiration (1 hour) — long enough to avoid rapid expiry
 * while staying safely within AWS Lambda temporary STS credential lifetimes.
 * Combined with on-demand GET /media refresh on the frontend, expired links are
 * renewed transparently even after hours on the same page.
 */
export const SIGNED_URL_GET_EXPIRES_SEC = 3600;

export async function signS3GetUrl(
  s3: S3,
  bucket: string,
  key: string,
  secToExp: number = SIGNED_URL_GET_EXPIRES_SEC
): Promise<string> {
  const cleanKey = String(key || '').replace(/^\/+/, '').trim();
  const res = await s3.signedURLGet(bucket, cleanKey, { secToExp });
  return res.url;
}
