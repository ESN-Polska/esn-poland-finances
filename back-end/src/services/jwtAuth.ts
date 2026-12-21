import { JwtPayload, sign, verify } from 'jsonwebtoken';
import { SystemsManager } from 'idea-aws';
import { User } from '../models/user.model';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const STAGE_SECRETS_PATH = `/${PROJECT}/${STAGE}/auth`;
const LEGACY_SECRETS_PATH = `/${PROJECT}/auth`;

const systemsManager = new SystemsManager();
let cachedJwtSecret: string | null = null;

/**
 * Resolves the HS256 JWT signing secret (env override -> warm Lambda cache -> stage SSM;
 * legacy unscoped SSM fallback is permitted only in prod for backward-compatibility during migration).
 */
export async function getJwtSecret(): Promise<string> {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (cachedJwtSecret) return cachedJwtSecret;

  try {
    cachedJwtSecret = await systemsManager.getSecretByName(STAGE_SECRETS_PATH);
    return cachedJwtSecret;
  } catch (err) {
    if (STAGE === 'prod') {
      cachedJwtSecret = await systemsManager.getSecretByName(LEGACY_SECRETS_PATH);
      return cachedJwtSecret;
    }
    throw err;
  }
}

export const DEFAULT_JWT_EXPIRE_TIME = process.env.JWT_EXPIRE_TIME || '24h';

export interface SignAppJwtOptions {
  minIatEpoch?: number;
}

function parseExpiresInSeconds(expiresIn: string | number): number {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
    return Math.max(1, Math.floor(expiresIn));
  }
  const raw = String(expiresIn || '').trim();
  if (/^\d+$/.test(raw)) return Math.max(1, Number(raw));
  const match = raw.match(/^(\d+)\s*(s|m|h|d|w|y)$/i);
  if (!match) return 86400;
  const val = Number(match[1]);
  const unit = match[2].toLowerCase();
  const mult: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 604800,
    y: 31557600
  };
  return Math.max(1, val * (mult[unit] || 86400));
}

export async function signAppJwt(
  userPayload: Record<string, any>,
  expiresIn: string = DEFAULT_JWT_EXPIRE_TIME,
  options?: SignAppJwtOptions
): Promise<string> {
  const secret = await getJwtSecret();
  const nowEpoch = Math.floor(Date.now() / 1000);
  if (
    options?.minIatEpoch !== undefined &&
    Number.isFinite(options.minIatEpoch) &&
    nowEpoch <= options.minIatEpoch
  ) {
    const forcedIat = Math.floor(options.minIatEpoch) + 1;
    const ttlSeconds = parseExpiresInSeconds(expiresIn);
    return sign(
      {
        ...userPayload,
        iat: forcedIat,
        exp: forcedIat + ttlSeconds
      },
      secret,
      {
        algorithm: 'HS256',
        issuer: PROJECT,
        audience: STAGE
      }
    );
  }
  return sign(userPayload, secret, {
    algorithm: 'HS256',
    expiresIn: expiresIn as any,
    issuer: PROJECT,
    audience: STAGE
  });
}

export interface VerifiedTokenUser {
  user: User;
  iat?: number;
}

export async function verifyAppJwt(rawHeader?: string | null): Promise<VerifiedTokenUser | null> {
  if (!rawHeader || typeof rawHeader !== 'string') return null;
  try {
    const token = rawHeader.startsWith('Bearer ') ? rawHeader.slice(7).trim() : rawHeader.trim();
    if (!token) return null;
    const secret = await getJwtSecret();
    const payload = verify(token, secret, {
      algorithms: ['HS256'],
      issuer: PROJECT,
      audience: STAGE
    }) as JwtPayload;
    const user = new User(payload);
    if (!user.userId) return null;
    return {
      user,
      iat: typeof payload.iat === 'number' ? payload.iat : undefined
    };
  } catch {
    return null;
  }
}
