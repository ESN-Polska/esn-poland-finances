import { APIGatewayProxyEventV2 } from 'aws-lambda';
import { DynamoDB } from 'idea-aws';

import { User } from '../models/user.model';
import { Configurations, isGuestInvitationExpired } from '../models/configurations.model';
import {
  isTokenRevokedByTimestamp,
  isUserBlocked,
  isUserLockedOut,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { verifyAppJwt } from '../services/jwtAuth';
import { getDdbRecordOrNull } from '../utils/ddbHelpers';

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations,
  users: process.env.DDB_TABLE_users
};
const ddb = new DynamoDB();

interface HTTPAuthResult {
  isAuthorized: boolean;
  context?: {
    principalId: string;
    user: any;
  };
}

/** Build a slim authorizer context payload without large PII/config arrays to stay well under API GW limits. */
function buildAuthorizerUserContext(user: User): Record<string, any> {
  return {
    userId: user.userId,
    nickname: user.nickname,
    preferredUsername: user.preferredUsername,
    email: user.email,
    ...(user.notificationEmail ? { notificationEmail: user.notificationEmail } : {}),
    firstName: user.firstName,
    lastName: user.lastName,
    section: user.section,
    sectionCode: user.sectionCode,
    country: user.country,
    roles: user.roles || [],
    extendedRoles: user.extendedRoles || [],
    isAdministrator: Boolean(user.isAdministrator),
    isManager: Boolean(user.isManager),
    isAuditor: Boolean(user.isAuditor),
    canManageFinances: Boolean(user.canManageFinances),
    permissions: user.permissions || [],
    customRoleIds: user.customRoleIds || [],
    isGuest: Boolean(user.isGuest),
    ...(user.guestInvitationId ? { guestInvitationId: user.guestInvitationId } : {}),
    ...(user.guestPurpose ? { guestPurpose: user.guestPurpose } : {}),
    ...(user.guestPosition ? { guestPosition: user.guestPosition } : {}),
    ...(user.guestPositionPresetId ? { guestPositionPresetId: user.guestPositionPresetId } : {}),
    ...(user.guestDefaultSourceOfFunding ? { guestDefaultSourceOfFunding: user.guestDefaultSourceOfFunding } : {}),
    ...(user.guestDefaultSourceOfFundingPresetId
      ? { guestDefaultSourceOfFundingPresetId: user.guestDefaultSourceOfFundingPresetId }
      : {}),
    ...(user.guestAllowedRequestTypes?.length ? { guestAllowedRequestTypes: user.guestAllowedRequestTypes } : {}),
    ...(user.guestMaxAmount !== undefined ? { guestMaxAmount: user.guestMaxAmount } : {})
  };
}

/**
 * HTTP API Lambda Authoriser. Enforces fail-closed validation: denies on missing table config or DDB
 * lookup errors, per-user session revocation (`tokensValidAfter`, including administrators),
 * blocked user IDs, active application lock (including sessions issued before `appLockedAt`),
 * and revoked or expired guest invitations. Also refreshes OAuth roles from the `users` table.
 */
export const handler = async (event: APIGatewayProxyEventV2): Promise<HTTPAuthResult> => {
  const authorization = event?.headers?.authorization || event?.headers?.Authorization;
  const result: HTTPAuthResult = { isAuthorized: false };

  if (!authorization) {
    return result;
  }

  const verified = await verifyAppJwt(authorization);
  if (!verified) {
    return result;
  }

  const { user, iat } = verified;

  // Fail-closed: configurations and users tables must be configured and reachable
  if (!DDB_TABLES.configurations || !DDB_TABLES.users) {
    return result;
  }

  let dbUser: any = null;
  try {
    dbUser = await getDdbRecordOrNull(ddb, {
      TableName: DDB_TABLES.users,
      Key: { userId: user.userId }
    });
  } catch {
    return result;
  }

  // Fail-closed: user record must exist in DynamoDB and token must not be revoked (applies to all users incl. admins & guests)
  if (!dbUser || isTokenRevokedByTimestamp(dbUser.tokensValidAfter, iat)) {
    return result;
  }

  // Refresh live OAuth roles/extendedRoles from DynamoDB for non-guest users so role changes take effect immediately
  if (!user.isGuest && dbUser) {
    if (Array.isArray(dbUser.roles)) {
      user.roles = dbUser.roles.map((r: any) => String(r || '').trim()).filter(Boolean);
    }
    if (Array.isArray(dbUser.extendedRoles)) {
      user.extendedRoles = dbUser.extendedRoles.map((r: any) => String(r || '').trim()).filter(Boolean);
    }
    if (typeof dbUser.notificationEmail === 'string' && dbUser.notificationEmail.trim()) {
      user.notificationEmail = dbUser.notificationEmail.trim().toLowerCase();
    } else if ('notificationEmail' in dbUser) {
      user.notificationEmail = undefined;
    }
  }

  const { ok, configurations } = await loadAndApplyPermissions(user);
  if (!ok || !configurations) {
    return result;
  }

  // If the user has been blocked/suspended, deny authorization immediately
  if (isUserBlocked(user, configurations)) {
    return result;
  }

  // If the app is locked or was locked after this token was issued, non-administrators are not authorized
  if (isUserLockedOut(user, configurations, iat)) {
    return result;
  }

  // Validate guest session against live invitation status
  if (user.isGuest) {
    if (!configurations.guestAccessEnabled) {
      return result;
    }
    const invitation = (configurations.guestInvitations || []).find(
      inv => inv.id === user.guestInvitationId
    );
    if (!invitation || invitation.status === 'REVOKED' || isGuestInvitationExpired(invitation)) {
      return result;
    }
    if (isTokenRevokedByTimestamp(invitation.tokenRotatedAt, iat)) {
      return result;
    }
    user.guestPurpose = invitation.purpose;
    user.guestPosition = invitation.position;
    user.guestPositionPresetId = invitation.positionPresetId;
    user.guestDefaultSourceOfFunding = invitation.defaultSourceOfFunding;
    user.guestDefaultSourceOfFundingPresetId = invitation.defaultSourceOfFundingPresetId;
  }

  result.isAuthorized = true;
  result.context = {
    principalId: user.userId,
    user: JSON.stringify(buildAuthorizerUserContext(user))
  };

  return result;
};

const loadAndApplyPermissions = async (
  user: User
): Promise<{ ok: boolean; configurations: Configurations | null }> => {
  if (!DDB_TABLES.configurations) return { ok: false, configurations: null };
  try {
    const configurations = await loadConfigurationsAndApplyPermissions(
      ddb,
      DDB_TABLES.configurations,
      user
    );
    return { ok: true, configurations };
  } catch {
    return { ok: false, configurations: null };
  }
};
