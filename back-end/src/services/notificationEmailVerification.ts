import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';

export const NOTIFICATION_EMAIL_OTP_LENGTH = 6;
export const NOTIFICATION_EMAIL_OTP_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const NOTIFICATION_EMAIL_OTP_TTL_MINUTES = 15;
export const NOTIFICATION_EMAIL_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const NOTIFICATION_EMAIL_MAX_ATTEMPTS = 5;
export const NOTIFICATION_EMAIL_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const NOTIFICATION_EMAIL_MAX_SENDS_PER_WINDOW = 5;

export interface NotificationEmailVerificationRecord {
  email: string;
  codeHash: string;
  salt: string;
  createdAt: string;
  expiresAt: string;
  resendAvailableAt: string;
  attempts: number;
}

export interface PendingNotificationEmailProjection {
  pendingNotificationEmail?: string;
  pendingNotificationEmailExpiresAt?: string;
  pendingNotificationEmailResendAvailableAt?: string;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  reason?: 'COOLDOWN' | 'RATE_LIMIT_EXCEEDED';
  retryAfterSeconds?: number;
  nextWindowStartAt?: string;
  nextCount?: number;
}

export type VerifyChallengeResult =
  | { status: 'VERIFIED'; email: string }
  | { status: 'NO_PENDING' }
  | { status: 'EXPIRED' }
  | { status: 'INVALID_FORMAT' }
  | { status: 'INVALID_CODE'; remainingAttempts: number; updatedRecord: NotificationEmailVerificationRecord }
  | { status: 'TOO_MANY_ATTEMPTS' };

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Normalizes and validates an email address.
 * Returns trimmed lowercase email or null if invalid.
 */
export const normalizeAndValidateEmail = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 254) return null;
  if (/[\r\n]/.test(cleaned)) return null;
  if (!EMAIL_REGEX.test(cleaned)) return null;
  const [localPart, domainPart] = cleaned.split('@');
  if (!localPart || !domainPart || localPart.length > 64 || domainPart.length > 253) return null;
  if (domainPart.startsWith('.') || domainPart.endsWith('.') || domainPart.includes('..')) return null;
  return cleaned;
};

const hashVerificationCode = (salt: string, code: string): string => {
  return createHash('sha256').update(`${salt}:${code}`, 'utf8').digest('hex');
};

/**
 * Generates a cryptographically random 6-digit OTP challenge and its persisted record.
 */
export const generateVerificationChallenge = (
  email: string,
  nowMs: number = Date.now()
): { code: string; record: NotificationEmailVerificationRecord } => {
  const normalizedEmail = normalizeAndValidateEmail(email);
  if (!normalizedEmail) {
    throw new Error('Invalid email address');
  }

  const maxExclusive = 10 ** NOTIFICATION_EMAIL_OTP_LENGTH;
  const code = randomInt(0, maxExclusive).toString().padStart(NOTIFICATION_EMAIL_OTP_LENGTH, '0');
  const salt = randomBytes(16).toString('hex');
  const codeHash = hashVerificationCode(salt, code);

  return {
    code,
    record: {
      email: normalizedEmail,
      codeHash,
      salt,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + NOTIFICATION_EMAIL_OTP_TTL_MS).toISOString(),
      resendAvailableAt: new Date(nowMs + NOTIFICATION_EMAIL_RESEND_COOLDOWN_MS).toISOString(),
      attempts: 0
    }
  };
};

/**
 * Evaluates resend cooldown (60s) and rolling hourly send limit (max 5/hour).
 */
export const checkAndComputeRateLimit = (
  userRecord: {
    notificationEmailVerification?: NotificationEmailVerificationRecord | null;
    notificationEmailRateWindowStartAt?: string;
    notificationEmailRateCount?: number;
  } | null | undefined,
  nowMs: number = Date.now()
): RateLimitCheckResult => {
  const pending = userRecord?.notificationEmailVerification;
  if (pending?.resendAvailableAt) {
    const resendMs = new Date(pending.resendAvailableAt).getTime();
    if (!Number.isNaN(resendMs) && nowMs < resendMs) {
      return {
        allowed: false,
        reason: 'COOLDOWN',
        retryAfterSeconds: Math.max(1, Math.ceil((resendMs - nowMs) / 1000))
      };
    }
  }

  const prevWindowStartMs = userRecord?.notificationEmailRateWindowStartAt
    ? new Date(userRecord.notificationEmailRateWindowStartAt).getTime()
    : NaN;
  const prevCount = Number(userRecord?.notificationEmailRateCount || 0);

  if (!Number.isNaN(prevWindowStartMs) && nowMs - prevWindowStartMs < NOTIFICATION_EMAIL_RATE_WINDOW_MS) {
    if (prevCount >= NOTIFICATION_EMAIL_MAX_SENDS_PER_WINDOW) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((prevWindowStartMs + NOTIFICATION_EMAIL_RATE_WINDOW_MS - nowMs) / 1000)
      );
      return {
        allowed: false,
        reason: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds
      };
    }
    return {
      allowed: true,
      nextWindowStartAt: new Date(prevWindowStartMs).toISOString(),
      nextCount: prevCount + 1
    };
  }

  return {
    allowed: true,
    nextWindowStartAt: new Date(nowMs).toISOString(),
    nextCount: 1
  };
};

/**
 * Verifies a user-supplied OTP code against a stored verification challenge.
 */
export const verifyChallengeCode = (
  record: NotificationEmailVerificationRecord | null | undefined,
  codeInput: unknown,
  nowMs: number = Date.now()
): VerifyChallengeResult => {
  if (!record || !record.email || !record.codeHash || !record.salt || !record.expiresAt) {
    return { status: 'NO_PENDING' };
  }

  const expiresMs = new Date(record.expiresAt).getTime();
  if (Number.isNaN(expiresMs) || nowMs > expiresMs) {
    return { status: 'EXPIRED' };
  }

  const currentAttempts = Number(record.attempts || 0);
  if (currentAttempts >= NOTIFICATION_EMAIL_MAX_ATTEMPTS) {
    return { status: 'TOO_MANY_ATTEMPTS' };
  }

  const cleanedCode = typeof codeInput === 'string' || typeof codeInput === 'number'
    ? String(codeInput).replace(/\s+/g, '').trim()
    : '';
  if (!new RegExp(`^\\d{${NOTIFICATION_EMAIL_OTP_LENGTH}}$`).test(cleanedCode)) {
    return { status: 'INVALID_FORMAT' };
  }

  const candidateHash = hashVerificationCode(record.salt, cleanedCode);
  const expectedBuf = Buffer.from(record.codeHash, 'hex');
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  const isMatch =
    expectedBuf.length === candidateBuf.length &&
    expectedBuf.length > 0 &&
    timingSafeEqual(expectedBuf, candidateBuf);

  if (isMatch) {
    return { status: 'VERIFIED', email: record.email };
  }

  const nextAttempts = currentAttempts + 1;
  if (nextAttempts >= NOTIFICATION_EMAIL_MAX_ATTEMPTS) {
    return { status: 'TOO_MANY_ATTEMPTS' };
  }

  return {
    status: 'INVALID_CODE',
    remainingAttempts: NOTIFICATION_EMAIL_MAX_ATTEMPTS - nextAttempts,
    updatedRecord: {
      ...record,
      attempts: nextAttempts
    }
  };
};

/**
 * Projects safe pending verification metadata for client responses (omits secrets & expired challenges).
 */
export const projectPendingVerificationForClient = (
  record: NotificationEmailVerificationRecord | null | undefined,
  nowMs: number = Date.now()
): PendingNotificationEmailProjection => {
  if (!record || !record.email || !record.expiresAt) {
    return {};
  }
  const expiresMs = new Date(record.expiresAt).getTime();
  if (Number.isNaN(expiresMs) || nowMs > expiresMs) {
    return {};
  }
  return {
    pendingNotificationEmail: record.email,
    pendingNotificationEmailExpiresAt: record.expiresAt,
    ...(record.resendAvailableAt ? { pendingNotificationEmailResendAvailableAt: record.resendAvailableAt } : {})
  };
};

/**
 * Computes deduplicated recipients for the security notice sent when a notification email
 * is updated by the user or reset by an administrator.
 */
export const computeNotificationEmailChangeNoticeRecipients = (params: {
  trigger: 'USER_VERIFIED_CUSTOM' | 'ADMIN_RESET';
  previousActiveEmail?: string;
  primaryAccountEmail?: string;
  newActiveEmail?: string;
}): string[] => {
  const norm = (val?: string): string => (typeof val === 'string' ? val.trim().toLowerCase() : '');
  const prev = norm(params.previousActiveEmail);
  const primary = norm(params.primaryAccountEmail);
  const next = norm(params.newActiveEmail);

  const candidates: string[] = [];
  if (params.trigger === 'USER_VERIFIED_CUSTOM') {
    if (prev && prev !== next) candidates.push(prev);
    if (primary && primary !== next) candidates.push(primary);
  } else if (params.trigger === 'ADMIN_RESET') {
    if (prev) candidates.push(prev);
    if (primary) candidates.push(primary);
  }

  return Array.from(new Set(candidates.filter(e => e.includes('@'))));
};

/**
 * Matches a user record against a search query, optionally including notificationEmail
 * only when the caller has permission to view it.
 */
export const matchesUserSearchQuery = (
  user: {
    userId?: string;
    nickname?: string;
    preferredUsername?: string;
    name?: string;
    firstName?: string;
    lastName?: string;
    section?: string;
    email?: string;
    notificationEmail?: string;
  },
  rawSearch: string,
  includeNotificationEmail: boolean
): boolean => {
  const q = String(rawSearch || '').trim().toLowerCase();
  if (!q) return true;
  const fields: Array<string | undefined> = [
    user.userId,
    user.nickname,
    user.preferredUsername,
    user.name,
    user.firstName,
    user.lastName,
    user.section,
    user.email,
    ...(includeNotificationEmail ? [user.notificationEmail] : [])
  ];
  return fields.some(f => typeof f === 'string' && f.toLowerCase().includes(q));
};
