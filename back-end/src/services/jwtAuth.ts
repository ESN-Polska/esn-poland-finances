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

export async function signAppJwt(
  userPayload: Record<string, any>,
  expiresIn: string = DEFAULT_JWT_EXPIRE_TIME
): Promise<string> {
  const secret = await getJwtSecret();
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
