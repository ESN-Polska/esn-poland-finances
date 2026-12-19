import * as crypto from 'crypto';

/**
 * Generates a cryptographically strong opaque guest invitation token (32 random bytes, base64url)
 * alongside its SHA-256 hex digest for storage in DynamoDB.
 */
export function generateGuestToken(): { rawToken: string; tokenHash: string } {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  return {
    rawToken,
    tokenHash: hashGuestToken(rawToken)
  };
}

/**
 * Computes the SHA-256 hex digest of a raw guest invitation token.
 */
export function hashGuestToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken || '').trim(), 'utf8').digest('hex');
}

/**
 * Verifies a presented raw guest token against a stored SHA-256 hex digest in constant time.
 */
export function verifyGuestTokenHash(rawToken: string, storedHash?: string | null): boolean {
  const cleanToken = String(rawToken || '').trim();
  const cleanHash = String(storedHash || '').trim().toLowerCase();
  if (!cleanToken || !/^[0-9a-f]{64}$/.test(cleanHash)) {
    return false;
  }
  const computed = Buffer.from(hashGuestToken(cleanToken), 'hex');
  const expected = Buffer.from(cleanHash, 'hex');
  if (computed.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(computed, expected);
}
