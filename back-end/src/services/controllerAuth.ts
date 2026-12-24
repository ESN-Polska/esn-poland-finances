import { DynamoDB, HandledError } from 'idea-aws';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { getDdbRecordOrNull } from '../utils/ddbHelpers';

export interface ApiGatewayUserEvent {
  requestContext?: {
    authorizer?: { lambda?: { user?: unknown } };
    http?: { method?: string };
    httpMethod?: string;
  };
  httpMethod?: string;
  user?: unknown;
}

export interface ControllerAuthContext {
  event?: ApiGatewayUserEvent;
  httpMethod?: string;
  returnStatusCode?: number;
  user?: User | null;
}

/** Returns true if `user.userId` (immutable OIDC sub) matches `configurations.blockedUserIds`. */
export function isUserBlocked(
  user: Pick<User, 'userId'> | null | undefined,
  configurations?: Configurations | null
): boolean {
  const blocked = configurations?.blockedUserIds;
  if (!blocked?.length || !user?.userId) return false;
  const targetUserId = String(user.userId).replace(/^@+/, '').trim().toLowerCase();
  if (!targetUserId) return false;
  return blocked.some((b: string) => {
    const clean = String(b || '').replace(/^@+/, '').trim().toLowerCase();
    return Boolean(clean && targetUserId === clean);
  });
}

/**
 * Returns true if the token was issued at or before the user's `tokensValidAfter` revocation timestamp
 * (or lacks an `iat` claim when `tokensValidAfter` is set).
 * Applies to all users, including administrators, to allow immediate emergency session revocation.
 */
export function isTokenRevokedByTimestamp(
  tokensValidAfter?: string | null,
  tokenIatEpoch?: number
): boolean {
  if (!tokensValidAfter) return false;
  if (!tokenIatEpoch) return true;
  const validAfterEpoch = Math.floor(new Date(tokensValidAfter).getTime() / 1000);
  return !Number.isNaN(validAfterEpoch) && tokenIatEpoch <= validAfterEpoch;
}

/**
 * Returns true if the application lock blocks `user` (active lock for non-admins, or token
 * issued at or before `appLockedAt`, or lacking `iat` when `appLockedAt` is set).
 */
export function isUserLockedOut(
  user: Pick<User, 'isAdministrator'>,
  configurations?: Configurations | null,
  tokenIatEpoch?: number
): boolean {
  if (!configurations || user.isAdministrator) return false;
  if (configurations.appLocked) return true;
  if (configurations.appLockedAt) {
    if (!tokenIatEpoch) return true;
    const lockedAtEpoch = Math.floor(new Date(configurations.appLockedAt).getTime() / 1000);
    if (!Number.isNaN(lockedAtEpoch) && tokenIatEpoch <= lockedAtEpoch) {
      return true;
    }
  }
  return false;
}

/** Extracts the authenticated user from the API Gateway authorizer context or rejects with 401. */
export function getAuthenticatedUser(
  source: ControllerAuthContext | ApiGatewayUserEvent,
  onStatusCode?: (status: number) => void
): User {
  const ctx = source && typeof source === 'object' && 'event' in source ? (source as ControllerAuthContext) : undefined;
  const event = ctx ? ctx.event : (source as ApiGatewayUserEvent | undefined);
  let userRaw = event?.requestContext?.authorizer?.lambda?.user ?? event?.user;
  if (typeof userRaw === 'string') {
    try {
      userRaw = JSON.parse(userRaw);
    } catch {
      userRaw = null;
    }
  }
  if (!userRaw || typeof userRaw !== 'object' || !('userId' in userRaw) || !userRaw.userId) {
    if (ctx) {
      ctx.returnStatusCode = 401;
    }
    onStatusCode?.(401);
    throw new HandledError('Unauthorized');
  }
  return new User(userRaw);
}

/** Loads the global `Configurations` record and applies configured permissions to `user` when provided. */
export async function loadConfigurationsAndApplyPermissions(
  ddb: DynamoDB,
  tableName: string | undefined,
  user?: User | null
): Promise<Configurations> {
  if (!tableName) {
    return new Configurations();
  }
  const configsData = await getDdbRecordOrNull(ddb, {
    TableName: tableName,
    Key: { PK: Configurations.PK }
  });
  const configurations = new Configurations(configsData || {});
  if (user) {
    User.applyConfigurationPermissions(user, configurations);
  }
  return configurations;
}

/** Resolves the uppercased HTTP method across API Gateway v1/v2 and direct ResourceController properties. */
export function getNormalizedHttpMethod(
  source: string | ControllerAuthContext | undefined,
  event?: ApiGatewayUserEvent
): string {
  const rawMethod =
    typeof source === 'string'
      ? source
      : source && typeof source === 'object'
        ? source.httpMethod ||
          source.event?.requestContext?.http?.method ||
          source.event?.httpMethod ||
          source.event?.requestContext?.httpMethod
        : '';
  const fallbackMethod =
    rawMethod ||
    event?.requestContext?.http?.method ||
    event?.httpMethod ||
    event?.requestContext?.httpMethod ||
    '';
  return String(fallbackMethod).toUpperCase();
}

/** Returns true if `user` holds finances write permissions. */
export function hasFinancesWriteAccess(user?: User | null): boolean {
  if (!user) return false;
  return (
    user.isAdministrator ||
    user.isManager ||
    user.hasPermission(AppPermission.FINANCES.MANAGE) ||
    user.hasPermission(AppPermission.FINANCES.PARENT)
  );
}

/** Throws 403 `HandledError` unless the target user holds finances write permissions. */
export function assertFinancesWriteAccess(
  target: User | ControllerAuthContext | undefined | null,
  options?: string | { message?: string; onStatusCode?: (status: number) => void }
): void {
  const isController =
    Boolean(target) &&
    typeof target === 'object' &&
    ('event' in (target as object) || 'returnStatusCode' in (target as object) || 'user' in (target as object)) &&
    !(target instanceof User);
  const user = isController ? (target as ControllerAuthContext).user : (target as User | undefined | null);
  const message =
    typeof options === 'string'
      ? options
      : options?.message || 'Forbidden - write access required';

  if (!hasFinancesWriteAccess(user)) {
    if (isController) {
      (target as ControllerAuthContext).returnStatusCode = 403;
    }
    if (typeof options === 'object') {
      options?.onStatusCode?.(403);
    }
    throw new HandledError(message);
  }
}

const FINANCES_READ_PERMISSIONS = [
  AppPermission.FINANCES.PARENT,
  AppPermission.FINANCES.VIEW,
  AppPermission.FINANCES.MANAGE,
  AppPermission.FINANCES.EXPORT,
  AppPermission.FINANCES.SUMMARY,
  AppPermission.FINANCES.BUDGET,
  AppPermission.FINANCES.LINKS,
  AppPermission.FINANCES.DOCUMENTS,
  AppPermission.FINANCES.FISCAL,
  AppPermission.FINANCES.TRANSACTIONS,
  AppPermission.FINANCES.SECTIONS,
  AppPermission.FINANCES.SUB_BUDGETS,
  AppPermission.FINANCES.GRANTS,
  AppPermission.FINANCES.ADVANCES,
  AppPermission.FINANCES.DELEGATIONS,
  AppPermission.FINANCES.INTERNAL,
  AppPermission.FINANCES.DEPOSITS
] as const;

/** Returns true if `user` has any module-level finances read permission. */
export function hasAnyFinancesReadPermission(user?: User | null): boolean {
  if (!user) return false;
  return FINANCES_READ_PERMISSIONS.some((perm) => user.hasPermission(perm));
}

/** Evaluates module-scoped read access for a given sub-ledger type. */
export function canReadSubledgerType(
  user: User | undefined | null,
  subledgerType?: string,
  options?: { allowByIdWithoutType?: boolean; defaultAllow?: boolean }
): boolean {
  if (!user) return false;
  const t = String(subledgerType || '').trim().toLowerCase();
  if (!t) {
    if (options?.allowByIdWithoutType) {
      return hasAnyFinancesReadPermission(user);
    }
    return Boolean(options?.defaultAllow);
  }
  switch (t) {
    case 'closed_year_attachments':
      return (
        hasAnyFinancesReadPermission(user) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS)
      );
    case 'reconciliation':
    case 'summary_counters':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET)
      );
    case 'sections':
    case 'section_profile':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'meetings':
    case 'meeting_folders':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'advances':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
        user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
        user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'delegations':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.DELEGATIONS) ||
        user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
        user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
        user.hasPermission(AppPermission.FINANCES.GRANTS) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'grants':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.GRANTS) ||
        user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
        user.hasPermission(AppPermission.FINANCES.DELEGATIONS) ||
        user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
        user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'transfers':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.INTERNAL) ||
        user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
        user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'deposits':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.DEPOSITS) ||
        user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    case 'compensations':
      return (
        user.hasPermission(AppPermission.FINANCES.EXPORT) ||
        user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
        user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
        user.hasPermission(AppPermission.FINANCES.BUDGET) ||
        user.hasPermission(AppPermission.FINANCES.LINKS)
      );
    default:
      return Boolean(options?.defaultAllow);
  }
}
