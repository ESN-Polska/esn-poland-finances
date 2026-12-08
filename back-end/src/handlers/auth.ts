import { APIGatewayProxyEventV2 } from 'aws-lambda';
import { DynamoDB } from 'idea-aws';

import { User } from '../models/user.model';
import { Configurations } from '../models/configurations.model';
import {
  isUserBlocked,
  isUserLockedOut,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { verifyAppJwt } from '../services/jwtAuth';

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations
};
const ddb = new DynamoDB();

interface HTTPAuthResult {
  isAuthorized: boolean;
  context?: {
    principalId: string;
    user: any;
  };
}

/**
 * HTTP API Lambda Authoriser. Enforces fail-closed validation: denies on configuration lookup
 * errors, blocked user IDs, active application lock (including sessions issued before `appLockedAt`),
 * and revoked or expired guest invitations.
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
  const { ok, configurations } = await loadAndApplyPermissions(user);
  if (!ok) {
    // Fail-closed when configuration lookup fails unexpectedly
    return result;
  }

  if (configurations) {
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
      if (!invitation || invitation.status === 'REVOKED' || invitation.status === 'EXPIRED') {
        return result;
      }
      const nowIso = new Date().toISOString();
      if (invitation.expiresAt && invitation.expiresAt < nowIso) {
        return result;
      }
    }
  }

  result.isAuthorized = true;
  result.context = {
    principalId: user.userId,
    user: JSON.stringify(user)
  };

  return result;
};

const loadAndApplyPermissions = async (
  user: User
): Promise<{ ok: boolean; configurations: Configurations | null }> => {
  if (!DDB_TABLES.configurations) return { ok: true, configurations: null };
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
