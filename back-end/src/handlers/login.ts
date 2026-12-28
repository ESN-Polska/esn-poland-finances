import { default as Axios } from 'axios';
import { DynamoDB, HandledError, ResourceController, SystemsManager, S3 } from 'idea-aws';

import { User, UserMembershipGroup } from '../models/user.model';
import { Configurations, isGuestInvitationExpired } from '../models/configurations.model';
import { findCountryMatch, resolveCountriesForSections } from '../services/esnCountries';
import {
  isUserBlocked,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { getDdbRecordOrNull, isDdbNotFoundError, toPlainObject } from '../utils/ddbHelpers';
import { DEFAULT_JWT_EXPIRE_TIME, signAppJwt } from '../services/jwtAuth';
import { verifyGuestTokenHash } from '../services/guestToken';
import { replacePendingNicknameWithUserId } from '../services/assignedBudgetsAccess';
import { writeAuditLog } from '../services/auditLogService';

const OAUTH_TOKEN_URL = 'https://accounts.esn.org/oauth/token';
const OAUTH_USERINFO_URL = 'https://accounts.esn.org/oauth/v2/userinfo';
const JWT_EXPIRE_TIME = DEFAULT_JWT_EXPIRE_TIME;

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const APP_DOMAIN = process.env.APP_DOMAIN || 'finances.esn.pl';
const APP_URL = `https://${APP_DOMAIN}`;
const MEDIA_DOMAIN = process.env.MEDIA_DOMAIN || 'media.finances.esn-poland.link';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

/** Build minimal JWT claims without large PII fields (e.g. defaultBankDetails, availableSections, guestInstructions). */
function buildJwtUserClaims(user: User): Record<string, any> {
  return {
    userId: user.userId,
    nickname: user.nickname,
    preferredUsername: user.preferredUsername,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    section: user.section,
    sectionCode: user.sectionCode,
    country: user.country,
    roles: user.roles || [],
    extendedRoles: user.extendedRoles || [],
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

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations,
  users: process.env.DDB_TABLE_users,
  subledgers: process.env.DDB_TABLE_financial_subledgers
};
const ddb = new DynamoDB();
const s3 = new S3();

const systemsManager = new SystemsManager();

const ALLOWED_PUBLIC_REDIRECT_HOSTS = new Set([
  APP_DOMAIN.toLowerCase(),
  'finances.esn-poland.link',
  'dev.finances.esn-poland.link',
  'finances.esn.pl'
]);

/** Allows only loopback and RFC 1918 LAN hosts so local Ionic dev servers can complete OAuth without opening arbitrary redirects. */
function isPrivateOrLocalHostname(hostname: string): boolean {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') {
    return true;
  }
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  return false;
}

/** Blocks loopback, RFC 1918, link-local/IMDS (169.254.x.x), 0.0.0.0, and IPv6 local ranges from outbound avatar fetches. */
function isBlockedAvatarHostname(hostname: string): boolean {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (isPrivateOrLocalHostname(clean)) return true;
  if (clean === '0.0.0.0' || clean === '::') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^(fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):/i.test(clean)) return true;
  return false;
}

/** Constrains public OAuth redirects to HTTPS `/auth` on explicitly allowlisted application domains to prevent token/code leakage. */
function resolveAllowedPublicRedirectUri(candidate?: string | null): string | null {
  if (!candidate || typeof candidate !== 'string') return null;
  try {
    const parsed = new URL(candidate.trim());
    if (parsed.protocol !== 'https:') return null;
    if (!ALLOWED_PUBLIC_REDIRECT_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return `${parsed.origin}/auth`;
  } catch {
    return null;
  }
}

function resolveLocalRedirectBase(localParam: string): string | null {
  const raw = String(localParam || '').trim();
  if (!raw) return null;
  if (/^\d{1,5}$/.test(raw)) {
    const portNum = Number(raw);
    if (portNum >= 1 && portNum <= 65535) {
      return `http://localhost:${portNum}`;
    }
    return null;
  }
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (!isPrivateOrLocalHostname(parsed.hostname.toLowerCase())) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export const handler = (ev: any, _: any, cb: any): Promise<void> => new Login(ev, cb).handleRequest();

class Login extends ResourceController {
  constructor(event: any, callback: any) {
    super(event, callback);
    this.callback = callback;
    if (process.env.STAGE) {
      this.stage = process.env.STAGE;
    }
  }

  protected async getResources(): Promise<any> {
    const guestToken = this.queryParams?.guestToken;
    if (guestToken) {
      return this.handleGuestLogin(guestToken);
    }

    const code = this.queryParams?.code;
    if (code) {
      const codeVerifier = this.queryParams?.codeVerifier || this.queryParams?.code_verifier;
      const redirectUri = this.queryParams?.redirectUri || this.queryParams?.redirect_uri;
      return this.handleOAuthLogin(code, codeVerifier, redirectUri);
    }

    // When requested without parameters (frontend initializing login flow), return public OAuth config from SSM
    const stage = this.stage || process.env.STAGE || 'dev';
    const clientIdParam = `/${PROJECT}/${stage}/oauth/client_id`;
    let clientId: string | null = null;
    try {
      clientId = await systemsManager.getSecretByName(clientIdParam);
    } catch (err) {
      this.logger.error('Failed to load OAuth clientId from SSM', { clientIdParam, err });
    }

    const origin = (this.event.headers?.origin || this.event.headers?.Origin || '') as string;
    const defaultRedirectUri = resolveAllowedPublicRedirectUri(origin) || `${APP_URL}/auth`;

    return {
      clientId: clientId || '',
      redirectUri: defaultRedirectUri,
      authorizeUrl: 'https://accounts.esn.org/oauth/authorize',
      scope: 'oauth2_access_to_profile_information'
    };
  }

  protected async postResources(): Promise<any> {
    const guestToken = this.body?.guestToken || this.queryParams?.guestToken;
    if (guestToken) {
      return this.handleGuestLogin(guestToken);
    }

    const code = this.body?.code || this.queryParams?.code;
    if (code) {
      const codeVerifier = this.body?.codeVerifier || this.body?.code_verifier || this.queryParams?.codeVerifier;
      const redirectUri = this.body?.redirectUri || this.body?.redirect_uri || this.queryParams?.redirectUri;
      return this.handleOAuthLogin(code, codeVerifier, redirectUri);
    }

    throw new HandledError('Missing code or guestToken');
  }

  private async handleOAuthLogin(code: string, codeVerifier?: string, redirectUri?: string): Promise<any> {
    const stage = this.stage || process.env.STAGE || 'dev';
    const clientIdParam = `/${PROJECT}/${stage}/oauth/client_id`;
    const clientSecretParam = `/${PROJECT}/${stage}/oauth/client_secret`;

    let clientId: string | null = null;
    let clientSecret: string | null = null;
    try {
      clientId = await systemsManager.getSecretByName(clientIdParam);
      clientSecret = await systemsManager.getSecretByName(clientSecretParam);
    } catch (err) {
      this.logger.error('Failed to load OAuth credentials from SSM', { clientIdParam, err });
    }

    if (!clientId || !clientSecret) {
      this.logger.error('Missing OAuth credentials in SSM Parameter Store', { stage });
      throw new HandledError('OAuth credentials not configured for this environment');
    }

    const origin = (this.event.headers?.origin || this.event.headers?.Origin || '') as string;
    const defaultRedirectUri = resolveAllowedPublicRedirectUri(origin) || `${APP_URL}/auth`;
    const effectiveRedirectUri = resolveAllowedPublicRedirectUri(redirectUri) || defaultRedirectUri;

    let accessToken: string;
    try {
      const params = new URLSearchParams();
      params.append('grant_type', 'authorization_code');
      params.append('client_id', clientId);
      params.append('client_secret', clientSecret);
      params.append('code', code);
      params.append('redirect_uri', effectiveRedirectUri);
      if (codeVerifier) {
        params.append('code_verifier', codeVerifier);
      }

      this.logger.info('Exchanging OAuth authorization code with ESN Accounts', {
        effectiveRedirectUri,
        hasCodeVerifier: !!codeVerifier
      });

      const tokenRes = await Axios.post(OAUTH_TOKEN_URL, params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });

      accessToken = tokenRes.data?.access_token;
      if (!accessToken) {
        this.logger.error('Missing access token in OAuth token response', { response: tokenRes.data });
        throw new HandledError('OAuth login failed: missing access token');
      }
    } catch (err: any) {
      const errorDetails = err?.response?.data || err?.message || err;
      this.logger.error('OAuth token exchange failed', { error: errorDetails });
      throw new HandledError('Login failed during OAuth token exchange');
    }

    let userInfo: any;
    try {
      const userInfoRes = await Axios.get(OAUTH_USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      userInfo = userInfoRes.data || {};
      this.logger.info('OAuth userinfo fetched successfully', {
        keys: Object.keys(userInfo),
        userId: userInfo.sub
      });
    } catch (err: any) {
      const errorDetails = err?.response?.data || err?.message || err;
      this.logger.error('OAuth userinfo fetch failed', { error: errorDetails });
      throw new HandledError('Failed to fetch user profile from ESN Accounts');
    }

    const userId = userInfo.sub ? String(userInfo.sub).trim().toLowerCase() : '';
    const rawNickname = userInfo.legacy_sub || userInfo.nickname || userInfo.preferred_username || userInfo.username || userId;
    const nickname = rawNickname ? String(rawNickname).toLowerCase().trim() : userId;
    const rawPref = userInfo.preferred_username || userInfo.username || rawNickname || userId;
    const preferredUsername = rawPref ? String(rawPref).toLowerCase().trim() : nickname;

    if (!userId) {
      this.logger.error('Missing user identity from OAuth userinfo', { userInfo });
      throw new HandledError('Missing user identity from ESN Accounts');
    }

    const configurations = await this.loadOrInitConfigurations(userId);

    const email = userInfo.esn_email || userInfo.email || '';
    const firstName = userInfo.given_name || '';
    const lastName = userInfo.family_name || '';

    let existingUserRecord: any = null;
    if (DDB_TABLES.users) {
      try {
        existingUserRecord = await getDdbRecordOrNull(ddb, { TableName: DDB_TABLES.users, Key: { userId } });
      } catch (dbErr) {
        this.logger.error('Failed to load existing user profile from DynamoDB', dbErr);
        this.returnStatusCode = 503;
        throw new HandledError('Unable to load user profile');
      }
    }

    const detailedGroups: any[] = Array.isArray(userInfo.detailed_groups)
      ? userInfo.detailed_groups
      : typeof userInfo.detailed_groups === 'object' && userInfo.detailed_groups !== null
      ? Object.values(userInfo.detailed_groups)
      : [];

    const availableSections: UserMembershipGroup[] = detailedGroups
      .filter((g: any) => String(g?.type || '').toLowerCase() === 'section')
      .map((g: any) => ({
        code: String(g?.scope || '').trim(),
        name: String(g?.label || g?.name || g?.scope || '').trim()
      }))
      .filter(s => s.code || s.name);

    const uniqueSections = availableSections.filter(
      (s, idx, self) => self.findIndex(o => (o.code && o.code === s.code) || (o.name && o.name === s.name)) === idx
    );

    const availableCountries: UserMembershipGroup[] = detailedGroups
      .filter((g: any) => String(g?.type || '').toLowerCase() === 'country')
      .map((g: any) => ({
        code: String(g?.scope || '').trim(),
        name: String(g?.label || g?.name || g?.scope || '').trim()
      }))
      .filter(c => c.code || c.name);

    let uniqueCountries = availableCountries.filter(
      (c, idx, self) => self.findIndex(o => (o.code && o.code === c.code) || (o.name && o.name === c.name)) === idx
    );

    // If OAuth response has no matching country for a section (e.g. user only has section membership),
    // treat https://accounts.esn.org/api/v2/countries as countries library to resolve section countries.
    uniqueCountries = await resolveCountriesForSections(uniqueSections, uniqueCountries);

    // If user has a previously chosen section preference in DB that is still valid, retain it; otherwise default to first
    let primarySection = uniqueSections[0];
    let isChosenSectionStillValid = false;
    if (existingUserRecord?.sectionCode || existingUserRecord?.section) {
      const match = uniqueSections.find(
        s => (existingUserRecord.sectionCode && s.code === existingUserRecord.sectionCode) ||
             (existingUserRecord.section && s.name === existingUserRecord.section)
      );
      if (match) {
        primarySection = match;
        isChosenSectionStillValid = true;
      }
    }

    // If user has a previously chosen country preference in DB that is still valid, retain it; otherwise default to first
    let primaryCountry = uniqueCountries[0];
    if (existingUserRecord?.country) {
      const match = uniqueCountries.find(
        c => c.name === existingUserRecord.country || c.code === existingUserRecord.country
      );
      if (match) {
        primaryCountry = match;
      }
    }

    // Align primaryCountry with primarySection's prefix if available
    const sectionPrefix = primarySection?.code ? primarySection.code.split('-')[0]?.toUpperCase().trim() : '';
    if (sectionPrefix && uniqueCountries.length > 0) {
      const match = findCountryMatch(sectionPrefix, uniqueCountries);
      if (match) {
        primaryCountry = match;
      }
    }

    const sectionCode = primarySection?.code || existingUserRecord?.sectionCode || '';
    const section = primarySection?.name || existingUserRecord?.section || '';
    const country = primaryCountry?.name || existingUserRecord?.country || '';

    const incomingExternalAvatar = (typeof userInfo.picture === 'string' ? userInfo.picture.trim() : '') ||
      (typeof userInfo.avatar === 'string' ? userInfo.avatar.trim() : '') ||
      (typeof userInfo.avatar_url === 'string' ? userInfo.avatar_url.trim() : '') || '';

    const { avatarURL, externalAvatarURL } = await this.syncUserProfilePicture(
      userId,
      incomingExternalAvatar,
      existingUserRecord,
      accessToken
    );

    this.logger.info('Extracted user attributes from OAuth profile', {
      userId,
      email,
      sectionCode,
      section,
      country,
      avatarURL,
      externalAvatarURL,
      availableSectionsCount: uniqueSections.length,
      availableCountriesCount: uniqueCountries.length
    });

    const extractedRolesList: string[] = [];
    const roleSources = [userInfo.groups, userInfo.roles, userInfo.extended_roles, userInfo.oauth_roles];
    for (const source of roleSources) {
      if (!source) continue;
      if (Array.isArray(source)) {
        for (const r of source) {
          extractedRolesList.push(typeof r === 'string' ? r : r?.name || String(r));
        }
      } else if (typeof source === 'object') {
        for (const r of Object.values(source)) {
          extractedRolesList.push(typeof r === 'string' ? r : (r as any)?.name || String(r));
        }
      } else if (typeof source === 'string') {
        extractedRolesList.push(...source.split(/[\s,]+/));
      }
    }
    let extractedRoles: string[] = extractedRolesList
      .map(r => (typeof r === 'string' ? r.trim() : ''))
      .filter(Boolean);
    extractedRoles = extractedRoles.filter((item, idx) => extractedRoles.indexOf(item) === idx);

    const now = new Date().toISOString();
    const normalizedOauthEmail = email.trim().toLowerCase();
    const existingNotificationEmail =
      typeof existingUserRecord?.notificationEmail === 'string'
        ? existingUserRecord.notificationEmail.trim().toLowerCase()
        : '';
    const keepNotificationEmail =
      existingNotificationEmail && existingNotificationEmail !== normalizedOauthEmail
        ? existingNotificationEmail
        : undefined;
    const keepNotificationEmailVerifiedAt = keepNotificationEmail
      ? existingUserRecord?.notificationEmailVerifiedAt
      : undefined;
    const existingPendingVerification = existingUserRecord?.notificationEmailVerification;
    const keepPendingVerification =
      existingPendingVerification?.email &&
      String(existingPendingVerification.email).trim().toLowerCase() !== normalizedOauthEmail
        ? existingPendingVerification
        : undefined;

    const user = new User({
      userId,
      nickname: nickname || existingUserRecord?.nickname || userId,
      preferredUsername: preferredUsername || existingUserRecord?.preferredUsername || nickname || userId,
      email,
      sectionCode,
      firstName,
      lastName,
      roles: extractedRoles,
      extendedRoles: extractedRoles,
      section,
      country,
      availableSections: uniqueSections,
      availableCountries: uniqueCountries,
      avatarURL,
      externalAvatarURL,
      lastLoginAt: now,
      lastAccessedAt: now,
      isAdministrator: false,
      disabledEmailNotifications: existingUserRecord?.disabledEmailNotifications || [],
      enabledEmailNotifications: existingUserRecord?.enabledEmailNotifications || [],
      notificationEmail: keepNotificationEmail,
      notificationEmailVerifiedAt: keepNotificationEmailVerifiedAt,
      primarySectionChosen: isChosenSectionStillValid
        ? (existingUserRecord?.primarySectionChosen ?? (uniqueSections.length <= 1))
        : (uniqueSections.length <= 1),
      defaultBankDetails: existingUserRecord?.defaultBankDetails
    });
    User.applyConfigurationPermissions(user, configurations);
    this.logger.info('ESN Accounts OAuth login successful', { userId: user.userId, nickname: user.nickname, section: user.sectionCode });

    if (isUserBlocked(user, configurations)) {
      this.logger.warn('Login rejected: user account is suspended', { userId: user.userId });
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'AUTH',
        action: 'LOGIN_DENIED_BLOCKED',
        summary: `Suspended user login rejected (${user.getDisplayName() || user.userId})`,
        actor: user,
        entityType: 'USER',
        entityId: user.userId,
        entityLabel: user.getDisplayName() || user.userId,
        event: this.event,
        logsConfig: configurations.logsConfig
      });
      const acceptsJson = (this.event.headers?.accept || '').includes('application/json');
      if (this.httpMethod === 'POST' || (acceptsJson && !this.queryParams?.redirect)) {
        this.returnStatusCode = 403;
        throw new HandledError('Your account has been suspended. Please contact the administrator.');
      }
      this.callback(null, {
        statusCode: 302,
        headers: {
          Location: `${APP_URL}/auth?error=user_suspended`
        }
      });
      return;
    }

    if (configurations.appLocked && !user.isAdministrator) {
      this.logger.warn('Login rejected: application is locked', { userId: user.userId });
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'AUTH',
        action: 'LOGIN_DENIED_APP_LOCKED',
        summary: `Login rejected due to application lock (${user.getDisplayName() || user.userId})`,
        actor: user,
        entityType: 'USER',
        entityId: user.userId,
        entityLabel: user.getDisplayName() || user.userId,
        event: this.event,
        logsConfig: configurations.logsConfig
      });
      const acceptsJson = (this.event.headers?.accept || '').includes('application/json');
      if (this.httpMethod === 'POST' || (acceptsJson && !this.queryParams?.redirect)) {
        this.returnStatusCode = 403;
        throw new HandledError('The application is temporarily locked');
      }
      this.callback(null, {
        statusCode: 302,
        headers: {
          Location: `${APP_URL}/auth?error=app_locked`
        }
      });
      return;
    }

    if (DDB_TABLES.users) {
      try {
        await ddb.put({
          TableName: DDB_TABLES.users,
          Item: {
            userId: user.userId,
            nickname: user.nickname || '',
            preferredUsername: user.preferredUsername || '',
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            name: user.getDisplayName(),
            section: user.section,
            sectionCode: user.sectionCode,
            country: user.country,
            availableSections: user.availableSections || [],
            availableCountries: user.availableCountries || [],
            avatarURL: user.avatarURL,
            externalAvatarURL: user.externalAvatarURL || '',
            roles: user.roles,
            extendedRoles: user.extendedRoles,
            isAdministrator: user.isAdministrator,
            canManageFinances: user.canManageFinances,
            lastLoginAt: user.lastLoginAt,
            lastAccessedAt: user.lastAccessedAt,
            disabledEmailNotifications: user.disabledEmailNotifications || [],
            enabledEmailNotifications: user.enabledEmailNotifications || [],
            ...(user.notificationEmail ? { notificationEmail: user.notificationEmail } : {}),
            ...(user.notificationEmailVerifiedAt
              ? { notificationEmailVerifiedAt: user.notificationEmailVerifiedAt }
              : {}),
            ...(keepPendingVerification ? { notificationEmailVerification: keepPendingVerification } : {}),
            ...(existingUserRecord?.notificationEmailRateWindowStartAt
              ? { notificationEmailRateWindowStartAt: existingUserRecord.notificationEmailRateWindowStartAt }
              : {}),
            ...(existingUserRecord?.notificationEmailRateCount !== undefined
              ? { notificationEmailRateCount: existingUserRecord.notificationEmailRateCount }
              : {}),
            ...(existingUserRecord?.tokensValidAfter
              ? { tokensValidAfter: existingUserRecord.tokensValidAfter }
              : {}),
            primarySectionChosen: user.primarySectionChosen,
            ...(user.defaultBankDetails ? { defaultBankDetails: user.defaultBankDetails } : {})
          }
        });
      } catch (dbErr) {
        this.logger.error('Failed to persist user to DynamoDB', dbErr);
        this.returnStatusCode = 503;
        throw new HandledError('Failed to persist user session');
      }
    }

    // One-time TOFU binding: only on a brand-new user's very first login, replace any pending
    // non-UUID nickname entries in sub-budget viewerUsernames with their immutable OIDC sub (userId).
    if (!existingUserRecord && !user.isGuest) {
      await this.resolvePendingSubBudgetViewers(user, [
        user.nickname,
        user.preferredUsername,
        userInfo.nickname,
        userInfo.preferred_username,
        userInfo.username,
        userInfo.legacy_sub
      ]);
    }

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'AUTH',
      action: 'LOGIN_SUCCESS',
      summary: `User signed in via ESN Accounts (${user.getDisplayName() || user.userId})`,
      actor: user,
      entityType: 'USER',
      entityId: user.userId,
      entityLabel: user.getDisplayName() || user.userId,
      event: this.event,
      logsConfig: configurations.logsConfig,
      metadata: {
        isFirstLogin: !existingUserRecord,
        sectionCode: user.sectionCode || undefined
      }
    });

    const userData = toPlainObject(user);
    const nowEpoch = Math.floor(Date.now() / 1000);
    const userTokensValidAfterEpoch = existingUserRecord?.tokensValidAfter
      ? Math.floor(new Date(existingUserRecord.tokensValidAfter).getTime() / 1000)
      : undefined;
    const rawAppLockedAtEpoch = configurations.appLockedAt
      ? Math.floor(new Date(configurations.appLockedAt).getTime() / 1000)
      : undefined;
    const appLockedAtEpoch =
      rawAppLockedAtEpoch !== undefined && !Number.isNaN(rawAppLockedAtEpoch) && rawAppLockedAtEpoch <= nowEpoch + 5
        ? rawAppLockedAtEpoch
        : undefined;
    const validEpochs = [userTokensValidAfterEpoch, appLockedAtEpoch].filter(
      (e): e is number => typeof e === 'number' && !Number.isNaN(e)
    );
    const minIatEpoch = validEpochs.length > 0 ? Math.max(...validEpochs) : undefined;
    const token = await signAppJwt(
      buildJwtUserClaims(user),
      JWT_EXPIRE_TIME,
      minIatEpoch !== undefined && !Number.isNaN(minIatEpoch) ? { minIatEpoch } : undefined
    );

    const acceptsJson = (this.event.headers?.accept || '').includes('application/json');
    if (this.httpMethod === 'POST' || (acceptsJson && !this.queryParams?.redirect)) {
      return { token, user: userData };
    }

    this.callback(null, {
      statusCode: 302,
      headers: {
        Location: `${APP_URL}/auth#token=${encodeURIComponent(token)}`
      }
    });
  }

  private async handleGuestLogin(guestToken: string): Promise<any> {
    const configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations);
    if (configurations.appLocked) {
      this.returnStatusCode = 403;
      throw new HandledError('The application is temporarily locked');
    }
    if (!configurations.guestAccessEnabled) {
      this.returnStatusCode = 403;
      throw new HandledError('Guest access is currently disabled');
    }

    const invitation = (configurations.guestInvitations || []).find(inv =>
      verifyGuestTokenHash(guestToken, inv.tokenHash)
    );
    if (!invitation) {
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'AUTH',
        action: 'GUEST_LOGIN_FAILED',
        summary: 'Invalid guest invitation link attempted',
        event: this.event,
        logsConfig: configurations.logsConfig
      });
      this.returnStatusCode = 401;
      throw new HandledError('Invalid guest invitation link');
    }

    if (invitation.status === 'REVOKED') {
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'AUTH',
        action: 'GUEST_LOGIN_FAILED',
        summary: `Revoked guest invitation attempted (${invitation.id})`,
        entityType: 'GUEST_INVITATION',
        entityId: invitation.id,
        event: this.event,
        logsConfig: configurations.logsConfig
      });
      this.returnStatusCode = 403;
      throw new HandledError('This guest invitation has been revoked');
    }

    if (invitation.status === 'USED' && !invitation.isMultiUse) {
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'AUTH',
        action: 'GUEST_LOGIN_FAILED',
        summary: `Already used guest invitation attempted (${invitation.id})`,
        entityType: 'GUEST_INVITATION',
        entityId: invitation.id,
        event: this.event,
        logsConfig: configurations.logsConfig
      });
      this.returnStatusCode = 403;
      throw new HandledError('This guest invitation link has already been used');
    }

    const now = new Date().toISOString();
    if (isGuestInvitationExpired(invitation)) {
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'AUTH',
        action: 'GUEST_LOGIN_FAILED',
        summary: `Expired guest invitation attempted (${invitation.id})`,
        entityType: 'GUEST_INVITATION',
        entityId: invitation.id,
        event: this.event,
        logsConfig: configurations.logsConfig
      });
      this.returnStatusCode = 403;
      throw new HandledError('This guest invitation has expired');
    }

    const shortId = invitation.id.replace(/-/g, '').slice(0, 10);
    const guestUserId = `guest_${shortId}`;
    let existingGuestRecord: any = null;
    if (DDB_TABLES.users) {
      try {
        existingGuestRecord = await getDdbRecordOrNull(ddb, {
          TableName: DDB_TABLES.users,
          Key: { userId: guestUserId }
        });
      } catch (dbErr) {
        this.logger.error('Failed to load existing guest user profile from DynamoDB', dbErr);
        this.returnStatusCode = 503;
        throw new HandledError('Unable to load user profile');
      }
    }

    const effectiveAllowedRequestTypes =
      invitation.allowedRequestTypes && invitation.allowedRequestTypes.length > 0
        ? invitation.allowedRequestTypes
        : configurations.guestAccessAllowedRequestTypes;

    const guestUser = new User({
      userId: guestUserId,
      nickname: guestUserId,
      preferredUsername: guestUserId,
      email: invitation.guestEmail,
      firstName: invitation.guestName,
      lastName: '',
      section: '',
      sectionCode: '',
      country: 'Guest',
      roles: ['GUEST'],
      extendedRoles: [],
      isAdministrator: false,
      isManager: false,
      isAuditor: false,
      canManageFinances: false,
      isGuest: true,
      guestInvitationId: invitation.id,
      guestPurpose: invitation.purpose,
      guestPosition: invitation.position,
      guestPositionPresetId: invitation.positionPresetId,
      guestDefaultSourceOfFunding: invitation.defaultSourceOfFunding,
      guestDefaultSourceOfFundingPresetId: invitation.defaultSourceOfFundingPresetId,
      guestAllowedRequestTypes: effectiveAllowedRequestTypes,
      guestMaxAmount: invitation.maxAmount,
      guestInstructions: invitation.instructions,
      lastLoginAt: now,
      lastAccessedAt: now,
      disabledEmailNotifications: existingGuestRecord?.disabledEmailNotifications || [],
      enabledEmailNotifications: existingGuestRecord?.enabledEmailNotifications || [],
      defaultBankDetails: existingGuestRecord?.defaultBankDetails
    });

    // Persist guest user to DynamoDB users table
    if (DDB_TABLES.users) {
      try {
        await ddb.put({
          TableName: DDB_TABLES.users,
          Item: {
            userId: guestUser.userId,
            nickname: guestUser.nickname,
            preferredUsername: guestUser.preferredUsername,
            email: guestUser.email,
            firstName: guestUser.firstName,
            lastName: '',
            name: guestUser.getDisplayName(),
            section: '',
            sectionCode: '',
            country: '',
            avatarURL: '',
            externalAvatarURL: '',
            roles: guestUser.roles,
            extendedRoles: guestUser.extendedRoles,
            isAdministrator: false,
            canManageFinances: false,
            isGuest: true,
            guestInvitationId: guestUser.guestInvitationId,
            guestPurpose: guestUser.guestPurpose,
            guestPosition: guestUser.guestPosition,
            guestPositionPresetId: guestUser.guestPositionPresetId,
            guestDefaultSourceOfFunding: guestUser.guestDefaultSourceOfFunding,
            guestDefaultSourceOfFundingPresetId: guestUser.guestDefaultSourceOfFundingPresetId,
            lastLoginAt: guestUser.lastLoginAt,
            lastAccessedAt: guestUser.lastAccessedAt,
            ...(existingGuestRecord?.tokensValidAfter
              ? { tokensValidAfter: existingGuestRecord.tokensValidAfter }
              : {}),
            disabledEmailNotifications: guestUser.disabledEmailNotifications || [],
            enabledEmailNotifications: guestUser.enabledEmailNotifications || [],
            ...(guestUser.defaultBankDetails ? { defaultBankDetails: guestUser.defaultBankDetails } : {})
          }
        });
      } catch (dbErr) {
        this.logger.error('Failed to persist guest user to DynamoDB', dbErr);
        this.returnStatusCode = 503;
        throw new HandledError('Failed to persist user session');
      }
    }

    // Update invitation lastAccessedAt in Configurations with OCC so concurrent updates are never clobbered
    if (DDB_TABLES.configurations) {
      try {
        const expectedUpdatedAt = configurations.updatedAt;
        const invTarget = (configurations.guestInvitations || []).find(i => i.id === invitation.id);
        if (invTarget) {
          invTarget.lastAccessedAt = now;
          const putParams: any = {
            TableName: DDB_TABLES.configurations,
            Item: toPlainObject(configurations)
          };
          if (expectedUpdatedAt) {
            putParams.ConditionExpression = '#u = :expectedUpdatedAt';
            putParams.ExpressionAttributeNames = { '#u': 'updatedAt' };
            putParams.ExpressionAttributeValues = { ':expectedUpdatedAt': expectedUpdatedAt };
          }
          await ddb.put(putParams);
        }
      } catch (dbErr) {
        this.logger.warn('Skipped updating invitation lastAccessedAt in Configurations (conflict or error)', dbErr);
      }
    }

    const userData = toPlainObject(guestUser);
    const nowEpoch = Math.floor(Date.now() / 1000);
    const guestTokensValidAfterEpoch = existingGuestRecord?.tokensValidAfter
      ? Math.floor(new Date(existingGuestRecord.tokensValidAfter).getTime() / 1000)
      : undefined;
    const invitationRotatedAtEpoch = invitation.tokenRotatedAt
      ? Math.floor(new Date(invitation.tokenRotatedAt).getTime() / 1000)
      : undefined;
    const rawAppLockedAtEpoch = configurations.appLockedAt
      ? Math.floor(new Date(configurations.appLockedAt).getTime() / 1000)
      : undefined;
    const appLockedAtEpoch =
      rawAppLockedAtEpoch !== undefined && !Number.isNaN(rawAppLockedAtEpoch) && rawAppLockedAtEpoch <= nowEpoch + 5
        ? rawAppLockedAtEpoch
        : undefined;
    const validGuestEpochs = [guestTokensValidAfterEpoch, invitationRotatedAtEpoch, appLockedAtEpoch].filter(
      (e): e is number => typeof e === 'number' && !Number.isNaN(e)
    );
    const minIatEpoch = validGuestEpochs.length > 0 ? Math.max(...validGuestEpochs) : undefined;
    const token = await signAppJwt(
      buildJwtUserClaims(guestUser),
      JWT_EXPIRE_TIME,
      minIatEpoch !== undefined ? { minIatEpoch } : undefined
    );

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'AUTH',
      action: 'GUEST_LOGIN_SUCCESS',
      summary: `Guest signed in using invitation ${invitation.id}`,
      actor: guestUser,
      entityType: 'GUEST_INVITATION',
      entityId: invitation.id,
      entityLabel: invitation.purpose || invitation.id,
      event: this.event,
      logsConfig: configurations.logsConfig
    });

    // Return JSON payload unless explicit redirect parameter was provided
    if (!this.queryParams.redirect) {
      return { token, user: userData };
    }

    let appURL = APP_URL;
    if (STAGE === 'dev' && this.queryParams.localhost) {
      const localBase = resolveLocalRedirectBase(String(this.queryParams.localhost));
      if (localBase) {
        appURL = localBase;
      }
    }

    this.callback(null, {
      statusCode: 302,
      headers: {
        Location: `${appURL}/auth#token=${encodeURIComponent(token)}`
      }
    });
  }

  private async resolvePendingSubBudgetViewers(
    user: User,
    rawAliases: Array<unknown>
  ): Promise<void> {
    if (!DDB_TABLES.subledgers || !user?.userId || user.isGuest) return;
    const aliases = rawAliases
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
    if (aliases.length === 0) return;

    try {
      const meetings = await ddb.scan({
        TableName: DDB_TABLES.subledgers,
        FilterExpression: 'subledgerType = :tp AND attribute_exists(viewerUsernames)',
        ExpressionAttributeValues: { ':tp': 'meetings' },
        ProjectionExpression: 'id, viewerUsernames'
      });
      if (!Array.isArray(meetings) || meetings.length === 0) return;

      const nowIso = new Date().toISOString();
      for (const item of meetings) {
        if (!item?.id || !Array.isArray(item.viewerUsernames) || item.viewerUsernames.length === 0) continue;
        const { changed, next } = replacePendingNicknameWithUserId(item.viewerUsernames, {
          userId: user.userId,
          isGuest: user.isGuest,
          aliases
        });
        if (!changed) continue;
        try {
          await ddb.update({
            TableName: DDB_TABLES.subledgers,
            Key: { id: item.id },
            UpdateExpression: 'SET viewerUsernames = :next, updatedAt = :now',
            ConditionExpression: 'attribute_exists(id) AND viewerUsernames = :expected',
            ExpressionAttributeValues: {
              ':next': next,
              ':expected': item.viewerUsernames,
              ':now': nowIso
            }
          });
          this.logger.info('Resolved pending sub-budget viewer nickname to userId on first login', {
            subBudgetId: item.id,
            userId: user.userId
          });
        } catch (condErr: any) {
          this.logger.warn('Skipped concurrent sub-budget viewer nickname update on first login', {
            subBudgetId: item.id,
            userId: user.userId,
            err: condErr?.message || condErr
          });
        }
      }
    } catch (err: any) {
      this.logger.warn('Failed to resolve pending sub-budget viewer nicknames on first login', {
        userId: user.userId,
        err: err?.message || err
      });
    }
  }

  private async loadOrInitConfigurations(firstAdminId: string): Promise<Configurations> {
    if (!DDB_TABLES.configurations) {
      return new Configurations({ PK: Configurations.PK, administratorsIds: [firstAdminId] });
    }

    try {
      return new Configurations(
        await ddb.get({ TableName: DDB_TABLES.configurations, Key: { PK: Configurations.PK } })
      );
    } catch (err: any) {
      if (isDdbNotFoundError(err)) {
        const configurations = new Configurations({
          PK: Configurations.PK,
          administratorsIds: [firstAdminId],
          updatedAt: new Date().toISOString()
        });
        try {
          await ddb.put({
            TableName: DDB_TABLES.configurations,
            Item: toPlainObject(configurations),
            ConditionExpression: 'attribute_not_exists(PK)'
          });
          return configurations;
        } catch {
          // Concurrent initialization race: re-read the winning record from DynamoDB
          const persisted = await ddb.get({
            TableName: DDB_TABLES.configurations,
            Key: { PK: Configurations.PK }
          });
          return new Configurations(persisted);
        }
      }
      throw new HandledError('Error loading configuration');
    }
  }

  private isOurCdnAvatar(url?: string | null): boolean {
    if (!url || typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      const mediaDomain = process.env.MEDIA_DOMAIN || MEDIA_DOMAIN;
      const hostname = parsed.hostname.toLowerCase();
      if (
        hostname === mediaDomain.toLowerCase() ||
        hostname.endsWith('.finances.esn-poland.link') ||
        hostname.endsWith('.finances.esn.pl')
      ) {
        return true;
      }
      const bucket = (process.env.S3_BUCKET_MEDIA || S3_BUCKET_MEDIA).toLowerCase();
      if (hostname.includes(bucket) || parsed.pathname.toLowerCase().includes(bucket)) {
        return true;
      }
    } catch {
      if (url.startsWith('/avatars/') || url.startsWith('avatars/')) return true;
    }
    return false;
  }

  private async deleteS3Avatar(fileUrl?: string): Promise<void> {
    if (!fileUrl) return;
    try {
      let key = '';
      if (fileUrl.startsWith('http://') || fileUrl.startsWith('https://')) {
        if (!this.isOurCdnAvatar(fileUrl)) return;
        const url = new URL(fileUrl);
        key = url.pathname.replace(/^\/+/, '');
      } else if (fileUrl.startsWith('avatars/') || fileUrl.startsWith('/avatars/')) {
        key = fileUrl.replace(/^\/+/, '');
      }
      const stage = this.stage || process.env.STAGE || STAGE;
      const allowedPrefix = `avatars/${stage}/`;
      if (key && key.startsWith(allowedPrefix) && !key.includes('..') && !key.includes('\\')) {
        await s3.deleteObject({ bucket: S3_BUCKET_MEDIA, key });
        this.logger.info('Deleted old avatar from S3', { key });
      }
    } catch (err: any) {
      this.logger.warn('Failed to delete old avatar from S3', { fileUrl, err: err?.message || err });
    }
  }

  private getAvatarCandidateUrls(rawUrl: string): string[] {
    const candidates: string[] = [];
    if (!rawUrl || typeof rawUrl !== 'string') return candidates;

    try {
      let fullUrl = rawUrl.trim();
      if (fullUrl.startsWith('//')) {
        fullUrl = `https:${fullUrl}`;
      } else if (fullUrl.startsWith('/')) {
        fullUrl = `https://accounts.esn.org${fullUrl}`;
      }

      const parsed = new URL(fullUrl);
      const pathname = parsed.pathname;

      // When OAuth/CAS provides the default (non-styled) URL, Drupal stores the raw upload privately in S3 (403 Forbidden),
      // while the public rendered image is generated and stored under image styles (such as user_block).
      const avatarMatch = pathname.match(/(?:^|\/)(accounts\/avatars\/.+)$/);
      if (avatarMatch && !pathname.includes('/styles/')) {
        const avatarPath = avatarMatch[1]; // e.g. 'accounts/avatars/2026-07/uuid.jpg'
        const hosts = Array.from(new Set([parsed.host, 'esn-images-prod.s3.eu-west-1.amazonaws.com']));
        const styles = ['user_block', 'thumbnail', 'medium'];

        for (const host of hosts) {
          for (const style of styles) {
            // Drupal user_block image style converts images and appends .png (e.g. uuid.jpg.png)
            candidates.push(`https://${host}/styles/${style}/s3/${avatarPath}.png`);
            // Preserving original extension
            candidates.push(`https://${host}/styles/${style}/s3/${avatarPath}`);
            // Replacing extension with .png
            const withoutExt = avatarPath.replace(/\.[^/.]+$/, '');
            candidates.push(`https://${host}/styles/${style}/s3/${withoutExt}.png`);
            // Standard public files path fallback
            candidates.push(`https://${host}/sites/default/files/styles/${style}/public/${avatarPath}`);
          }
        }
      }

      // Include clean URL without query parameters
      const cleanUrl = `${parsed.origin}${parsed.pathname}`;
      if (!candidates.includes(cleanUrl)) {
        candidates.push(cleanUrl);
      }

      // Include original full URL
      if (!candidates.includes(fullUrl)) {
        candidates.push(fullUrl);
      }
    } catch {
      candidates.push(rawUrl);
    }

    return candidates;
  }

  private async downloadAvatar(
    avatarUrl: string,
    accessToken?: string
  ): Promise<{ buffer: Buffer; ext: string; mimeType: string } | null> {
    const candidateUrls = this.getAvatarCandidateUrls(avatarUrl);
    if (candidateUrls.length === 0) return null;

    let response: any;
    let successfulUrl: string = '';

    for (const url of candidateUrls) {
      try {
        const parsedCandidate = new URL(url);
        if (parsedCandidate.protocol !== 'https:' && parsedCandidate.protocol !== 'http:') {
          continue;
        }
        if (isBlockedAvatarHostname(parsedCandidate.hostname)) {
          continue;
        }
        const headers: Record<string, string> = {
          'User-Agent': 'ESN-Poland-Finances/1.0',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
        };
        if (accessToken && parsedCandidate.protocol === 'https:' && parsedCandidate.hostname.toLowerCase() === 'accounts.esn.org') {
          headers['Authorization'] = `Bearer ${accessToken}`;
        }

        const maxAvatarBytes = 5 * 1024 * 1024;
        try {
          response = await Axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 8000,
            maxRedirects: 0,
            maxContentLength: maxAvatarBytes,
            maxBodyLength: maxAvatarBytes,
            headers
          });
        } catch (authErr: any) {
          if (headers['Authorization']) {
            delete headers['Authorization'];
            response = await Axios.get(url, {
              responseType: 'arraybuffer',
              timeout: 8000,
              maxRedirects: 0,
              maxContentLength: maxAvatarBytes,
              maxBodyLength: maxAvatarBytes,
              headers
            });
          } else {
            throw authErr;
          }
        }

        if (response && response.status === 200 && response.data && response.data.length > 0) {
          successfulUrl = url;
          break;
        }
      } catch {
        // Try next candidate URL
      }
    }

    if (!response || !response.data || response.data.length === 0) {
      this.logger.warn('Failed to download avatar from all candidate URLs', { avatarUrl, candidateCount: candidateUrls.length });
      return null;
    }

    this.logger.info('Successfully downloaded avatar from candidate URL', { successfulUrl });
    const buffer = Buffer.from(response.data);
    const contentType = (response.headers?.['content-type'] || response.headers?.['Content-Type'] || '').toLowerCase();
    let ext = '';
    let mimeType = '';

    if (contentType.includes('svg')) {
      return null;
    }

    if (contentType.includes('png') || (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) {
      ext = 'png';
      mimeType = 'image/png';
    } else if (contentType.includes('webp') || (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP')) {
      ext = 'webp';
      mimeType = 'image/webp';
    } else if (contentType.includes('gif') || buffer.subarray(0, 4).toString() === 'GIF8') {
      ext = 'gif';
      mimeType = 'image/gif';
    } else if (contentType.includes('jpeg') || contentType.includes('jpg') || (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)) {
      ext = 'jpg';
      mimeType = 'image/jpeg';
    } else if (!contentType || contentType.startsWith('image/') || contentType.includes('octet-stream') || contentType.includes('binary')) {
      try {
        const parsed = new URL(successfulUrl || avatarUrl);
        const match = parsed.pathname.match(/\.(jpe?g|png|webp|gif)$/i);
        if (match) {
          const matchedExt = match[1].toLowerCase();
          if (matchedExt === 'jpeg' || matchedExt === 'jpg') {
            ext = 'jpg';
            mimeType = 'image/jpeg';
          } else if (matchedExt === 'png') {
            ext = 'png';
            mimeType = 'image/png';
          } else if (matchedExt === 'webp') {
            ext = 'webp';
            mimeType = 'image/webp';
          } else if (matchedExt === 'gif') {
            ext = 'gif';
            mimeType = 'image/gif';
          }
        }
      } catch {}
    }

    if (!ext || !mimeType) {
      this.logger.warn('Rejected downloaded avatar with unsupported image type', { successfulUrl, contentType });
      return null;
    }

    return { buffer, ext, mimeType };
  }

  private async syncUserProfilePicture(
    userId: string,
    incomingExternalUrl: string,
    existingUserRecord: any,
    accessToken?: string
  ): Promise<{ avatarURL: string; externalAvatarURL: string }> {
    const stage = this.stage || process.env.STAGE || 'dev';
    const mediaDomain = process.env.MEDIA_DOMAIN || MEDIA_DOMAIN;
    const previousStoredAvatar: string = existingUserRecord?.avatarURL || '';
    const previousExternalAvatar: string =
      existingUserRecord?.externalAvatarURL ||
      (!this.isOurCdnAvatar(previousStoredAvatar) ? previousStoredAvatar : '') ||
      '';

    let cleanIncoming = (incomingExternalUrl || '').trim();
    if (cleanIncoming.startsWith('//')) {
      cleanIncoming = `https:${cleanIncoming}`;
    } else if (cleanIncoming.startsWith('/')) {
      cleanIncoming = `https://accounts.esn.org${cleanIncoming}`;
    }

    // Case 1: User has no external avatar now
    if (!cleanIncoming) {
      if (previousStoredAvatar && this.isOurCdnAvatar(previousStoredAvatar)) {
        await this.deleteS3Avatar(previousStoredAvatar);
      }
      return { avatarURL: '', externalAvatarURL: '' };
    }

    // Case 2: External URL has not changed and image is already stored in our S3
    const isAlreadyStoredInS3 = this.isOurCdnAvatar(previousStoredAvatar);
    if (cleanIncoming === previousExternalAvatar && isAlreadyStoredInS3) {
      this.logger.info('User avatar URL unchanged, keeping stored S3 avatar', {
        userId,
        avatarURL: previousStoredAvatar
      });
      return { avatarURL: previousStoredAvatar, externalAvatarURL: cleanIncoming };
    }

    // Case 3: URL changed OR external avatar has never been saved to our S3 yet
    this.logger.info('Refreshing user avatar in S3', {
      userId,
      incomingUrl: cleanIncoming,
      previousExternalUrl: previousExternalAvatar,
      isAlreadyStoredInS3
    });

    const downloaded = await this.downloadAvatar(cleanIncoming, accessToken);
    if (!downloaded) {
      this.logger.warn('Could not download avatar, falling back to existing or external URL', { userId });
      return {
        avatarURL: previousStoredAvatar || cleanIncoming,
        externalAvatarURL: previousExternalAvatar || cleanIncoming
      };
    }

    try {
      const cleanUserId = (userId || 'user').replace(/[^a-zA-Z0-9_-]/g, '_');
      const timestamp = Date.now();
      const key = `avatars/${stage}/${cleanUserId}_${timestamp}.${downloaded.ext}`;

      await s3.putObject({
        bucket: S3_BUCKET_MEDIA,
        key,
        body: downloaded.buffer,
        contentType: downloaded.mimeType
      });

      const newAvatarURL = `https://${mediaDomain}/${key}`;
      this.logger.info('User avatar successfully stored in S3', { userId, key, newAvatarURL });

      // Clean up previous S3 avatar file if present
      if (previousStoredAvatar && isAlreadyStoredInS3 && previousStoredAvatar !== newAvatarURL) {
        await this.deleteS3Avatar(previousStoredAvatar);
      }

      return { avatarURL: newAvatarURL, externalAvatarURL: cleanIncoming };
    } catch (s3Err: any) {
      this.logger.error('Failed to upload user avatar to S3', { userId, error: s3Err?.message || s3Err });
      return {
        avatarURL: previousStoredAvatar || cleanIncoming,
        externalAvatarURL: previousExternalAvatar || cleanIncoming
      };
    }
  }
}
