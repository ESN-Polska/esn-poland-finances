import { APIGatewayProxyEventV2 } from 'aws-lambda';
import { DynamoDB } from 'idea-aws';

import { User } from '../models/user.model';
import { Configurations } from '../models/configurations.model';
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
    if ((configurations.blockedUserIds || []).some((b: string) => {
      const clean = b.toLowerCase();
      return (user.userId && user.userId.toLowerCase() === clean) ||
             (user.nickname && user.nickname.toLowerCase() === clean) ||
             (user.preferredUsername && user.preferredUsername.toLowerCase() === clean);
    })) {
      return result;
    }

    // If the app is currently locked, non-administrators are not authorized
    if (configurations.appLocked && !user.isAdministrator) {
      return result;
    }

    // If the app was locked after this token was issued, the non-administrator session has been revoked
    if (configurations.appLockedAt && !user.isAdministrator && iat) {
      const lockedAtEpoch = Math.floor(new Date(configurations.appLockedAt).getTime() / 1000);
      if (iat < lockedAtEpoch) {
        return result;
      }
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
    const configData = await ddb.get({
      TableName: DDB_TABLES.configurations,
      Key: { PK: Configurations.PK }
    });
    if (configData) {
      const configurations = new Configurations(configData);
      User.applyConfigurationPermissions(user, configurations);
      return { ok: true, configurations };
    }
    return { ok: true, configurations: null };
  } catch (err: any) {
    if (String(err).includes('Not found') || err?.name === 'ResourceNotFoundException') {
      return { ok: true, configurations: null };
    }
    return { ok: false, configurations: null };
  }
};
