export const ACCESS_STATISTICS_DEFAULT_LIMIT = 100;
export const ACCESS_STATISTICS_MAX_LIMIT = 200;

const ACCESS_STATISTICS_FIELDS = [
  'userId',
  'nickname',
  'preferredUsername',
  'firstName',
  'lastName',
  'name',
  'email',
  'avatarURL',
  'section',
  'sectionCode',
  'country',
  'roles',
  'extendedRoles',
  'customRoleIds',
  'isGuest',
  'guestPurpose',
  'guestPosition',
  'guestPositionPresetId',
  'lastLoginAt',
  'lastAccessedAt'
] as const;

export function parseAccessStatisticsLimit(rawLimit: unknown): number {
  const parsed = Number(rawLimit);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return ACCESS_STATISTICS_DEFAULT_LIMIT;
  }
  return Math.min(ACCESS_STATISTICS_MAX_LIMIT, Math.max(1, Math.floor(parsed)));
}

export function sanitizeAccessStatisticsUser(rawUser: any): Record<string, any> {
  if (!rawUser || typeof rawUser !== 'object') return rawUser;
  const out: Record<string, any> = {};
  for (const field of ACCESS_STATISTICS_FIELDS) {
    if (rawUser[field] !== undefined) {
      out[field] = rawUser[field];
    }
  }
  return out;
}

export function matchesAccessStatisticsSearch(rawUser: any, rawSearch: string): boolean {
  const q = String(rawSearch || '').trim().toLowerCase();
  if (!q) return true;
  if (!rawUser || typeof rawUser !== 'object') return false;

  const fields = [
    rawUser.userId,
    rawUser.nickname,
    rawUser.preferredUsername,
    rawUser.name,
    rawUser.firstName,
    rawUser.lastName,
    `${rawUser.firstName || ''} ${rawUser.lastName || ''}`.trim(),
    rawUser.email,
    rawUser.section,
    rawUser.sectionCode,
    rawUser.country,
    rawUser.guestPurpose,
    rawUser.guestPosition
  ];
  if (fields.some((f) => String(f || '').toLowerCase().includes(q))) {
    return true;
  }
  if (rawUser.isGuest && ('guest'.includes(q) || 'gość'.includes(q))) {
    return true;
  }
  return false;
}

export function buildAccessStatisticsResponse(
  rawUsers: any[],
  options?: { limit?: unknown; search?: string }
): Array<Record<string, any>> {
  const limit = parseAccessStatisticsLimit(options?.limit);
  const search = String(options?.search || '').trim();

  return (rawUsers || [])
    .filter((u) => Boolean(u?.lastAccessedAt || u?.lastLoginAt))
    .filter((u) => matchesAccessStatisticsSearch(u, search))
    .sort((a, b) => {
      const aTime = new Date(a.lastAccessedAt || a.lastLoginAt).getTime() || 0;
      const bTime = new Date(b.lastAccessedAt || b.lastLoginAt).getTime() || 0;
      return bTime - aTime;
    })
    .slice(0, limit)
    .map((u) => sanitizeAccessStatisticsUser(u));
}
