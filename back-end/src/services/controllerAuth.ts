import { DynamoDB, HandledError } from 'idea-aws';
import { AppPermission, Configurations, FinancesPageSection } from '../models/configurations.model';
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

export type FinancesAccessScope = FinancesPageSection | 'TRANSACTIONS_BANK' | 'TRANSACTIONS_CASH';

/** Returns true if `user` holds full read access across all Finances tabs & accounts. */
export function hasFinancesViewAllAccess(user?: User | null): boolean {
  if (!user) return false;
  return Boolean(
    user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.VIEW_ALL)
  );
}

/**
 * Checks read access to a concrete Finances subtab or transaction account scope.
 * Bare `FINANCES.MANAGE` and `FINANCES.EXPORT` do not grant access by themselves.
 */
export function canAccessFinancesSubtab(
  user: User | undefined | null,
  scope: FinancesAccessScope
): boolean {
  if (!user) return false;
  if (hasFinancesViewAllAccess(user)) return true;
  switch (scope) {
    case 'SUMMARY':
      return user.hasPermission(AppPermission.FINANCES.SUMMARY);
    case 'BUDGET':
      return user.hasPermission(AppPermission.FINANCES.BUDGET);
    case 'LINKS':
      return user.hasPermission(AppPermission.FINANCES.LINKS);
    case 'DOCUMENTS':
      return user.hasPermission(AppPermission.FINANCES.DOCUMENTS);
    case 'TRANSACTIONS':
      return (
        user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
        user.hasPermission(AppPermission.FINANCES.TRANSACTIONS_BANK) ||
        user.hasPermission(AppPermission.FINANCES.TRANSACTIONS_CASH)
      );
    case 'TRANSACTIONS_BANK':
      return user.hasPermission(AppPermission.FINANCES.TRANSACTIONS_BANK);
    case 'TRANSACTIONS_CASH':
      return user.hasPermission(AppPermission.FINANCES.TRANSACTIONS_CASH);
    case 'FISCAL':
      return user.hasPermission(AppPermission.FINANCES.FISCAL);
    case 'SUB_BUDGETS':
      return user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS);
    case 'GRANTS':
      return user.hasPermission(AppPermission.FINANCES.GRANTS);
    case 'DELEGATIONS':
      return user.hasPermission(AppPermission.FINANCES.DELEGATIONS);
    case 'ADVANCES':
      return user.hasPermission(AppPermission.FINANCES.ADVANCES);
    case 'INTERNAL':
      return user.hasPermission(AppPermission.FINANCES.INTERNAL);
    case 'DEPOSITS':
      return user.hasPermission(AppPermission.FINANCES.DEPOSITS);
    case 'SECTIONS':
      return user.hasPermission(AppPermission.FINANCES.SECTIONS);
    default:
      return false;
  }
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

/** Scoped write access: `FINANCES.MANAGE` grants write only within permitted subtabs/accounts. */
export function canEditFinancesSubtab(
  user: User | undefined | null,
  scope: FinancesAccessScope
): boolean {
  if (!hasFinancesWriteAccess(user)) return false;
  return canAccessFinancesSubtab(user, scope);
}

/** Scoped export access: `FINANCES.EXPORT` grants export only within permitted subtabs/accounts. */
export function canExportFinancesSubtab(
  user: User | undefined | null,
  scope: FinancesAccessScope
): boolean {
  if (!user) return false;
  const hasExportCap =
    user.isAdministrator ||
    user.isManager ||
    user.isAuditor ||
    user.hasPermission(AppPermission.FINANCES.PARENT) ||
    user.hasPermission(AppPermission.FINANCES.EXPORT);
  return hasExportCap && canAccessFinancesSubtab(user, scope);
}

/** Throws 403 `HandledError` unless the target user holds finances write permissions (optionally scoped). */
export function assertFinancesWriteAccess(
  target: User | ControllerAuthContext | undefined | null,
  options?:
    | string
    | { message?: string; onStatusCode?: (status: number) => void; scope?: FinancesAccessScope }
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
  const scope = typeof options === 'object' ? options?.scope : undefined;
  const allowed = scope ? canEditFinancesSubtab(user, scope) : hasFinancesWriteAccess(user);

  if (!allowed) {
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
  AppPermission.FINANCES.VIEW_ALL,
  AppPermission.FINANCES.SUMMARY,
  AppPermission.FINANCES.BUDGET,
  AppPermission.FINANCES.LINKS,
  AppPermission.FINANCES.DOCUMENTS,
  AppPermission.FINANCES.TRANSACTIONS,
  AppPermission.FINANCES.TRANSACTIONS_BANK,
  AppPermission.FINANCES.TRANSACTIONS_CASH,
  AppPermission.FINANCES.FISCAL,
  AppPermission.FINANCES.SUB_BUDGETS,
  AppPermission.FINANCES.GRANTS,
  AppPermission.FINANCES.DELEGATIONS,
  AppPermission.FINANCES.ADVANCES,
  AppPermission.FINANCES.INTERNAL,
  AppPermission.FINANCES.DEPOSITS,
  AppPermission.FINANCES.SECTIONS
] as const;

/** Returns true if `user` can access at least one Finances subtab or account scope. */
export function hasAnyFinancesSubtabAccess(user?: User | null): boolean {
  if (!user) return false;
  if (hasFinancesViewAllAccess(user)) return true;
  return FINANCES_READ_PERMISSIONS.some((perm) => user.hasPermission(perm));
}

/** Returns true if `user` has any module-level finances read permission. */
export function hasAnyFinancesReadPermission(user?: User | null): boolean {
  return hasAnyFinancesSubtabAccess(user);
}

/** Evaluates module-scoped read access for a given sub-ledger type. */
export function canReadSubledgerType(
  user: User | undefined | null,
  subledgerType?: string,
  options?: { allowByIdWithoutType?: boolean; defaultAllow?: boolean }
): boolean {
  if (!user) return false;
  if (hasFinancesViewAllAccess(user)) return true;
  const t = String(subledgerType || '').trim().toLowerCase();
  if (!t) {
    if (options?.allowByIdWithoutType) {
      return hasAnyFinancesSubtabAccess(user);
    }
    return Boolean(options?.defaultAllow);
  }
  switch (t) {
    case 'closed_year_attachments':
      return (
        hasAnyFinancesSubtabAccess(user) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS)
      );
    case 'reconciliation':
    case 'summary_counters':
      return (
        canAccessFinancesSubtab(user, 'SUMMARY') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'TRANSACTIONS_BANK')
      );
    case 'sections':
    case 'section_profile':
      return (
        canAccessFinancesSubtab(user, 'SECTIONS') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'meetings':
    case 'meeting_folders':
      return (
        canAccessFinancesSubtab(user, 'SUB_BUDGETS') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'advances':
      return (
        canAccessFinancesSubtab(user, 'ADVANCES') ||
        canAccessFinancesSubtab(user, 'DOCUMENTS') ||
        canAccessFinancesSubtab(user, 'SECTIONS') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'delegations':
      return (
        canAccessFinancesSubtab(user, 'DELEGATIONS') ||
        canAccessFinancesSubtab(user, 'DOCUMENTS') ||
        canAccessFinancesSubtab(user, 'SECTIONS') ||
        canAccessFinancesSubtab(user, 'SUB_BUDGETS') ||
        canAccessFinancesSubtab(user, 'GRANTS') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'grants':
      return (
        canAccessFinancesSubtab(user, 'GRANTS') ||
        canAccessFinancesSubtab(user, 'DOCUMENTS') ||
        canAccessFinancesSubtab(user, 'DELEGATIONS') ||
        canAccessFinancesSubtab(user, 'TRANSACTIONS_BANK') ||
        canAccessFinancesSubtab(user, 'TRANSACTIONS_CASH') ||
        canAccessFinancesSubtab(user, 'SUMMARY') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'transfers':
      return (
        canAccessFinancesSubtab(user, 'INTERNAL') ||
        canAccessFinancesSubtab(user, 'SECTIONS') ||
        canAccessFinancesSubtab(user, 'SUB_BUDGETS') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'deposits':
      return (
        canAccessFinancesSubtab(user, 'DEPOSITS') ||
        canAccessFinancesSubtab(user, 'SUMMARY') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    case 'compensations':
      return (
        canAccessFinancesSubtab(user, 'DOCUMENTS') ||
        canAccessFinancesSubtab(user, 'TRANSACTIONS_BANK') ||
        canAccessFinancesSubtab(user, 'BUDGET') ||
        canAccessFinancesSubtab(user, 'LINKS')
      );
    default:
      return Boolean(options?.defaultAllow);
  }
}
