import { AppPermission, Configurations } from '../models/configurations.model';
import { MeetingRecord, SectionSubAccount } from '../models/subledgers.model';
import { User } from '../models/user.model';

function escapeRegex(str: string): string {
  return str.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function wildcardToRegex(pattern: string): RegExp {
  const collapsed = pattern.trim().toLowerCase().replace(/\*+/g, '*');
  return new RegExp(`^${escapeRegex(collapsed).replace(/\*/g, '.*')}$`);
}

function normalizeHandle(val: unknown): string {
  return String(val || '').replace(/^@+/, '').trim().toLowerCase();
}

const UUID_HANDLE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidHandle(val: unknown): boolean {
  return UUID_HANDLE_RE.test(normalizeHandle(val));
}

export interface ViewerIdentityCandidate {
  userId?: string;
  nickname?: string;
  preferredUsername?: string;
  isGuest?: boolean;
}

/**
 * Resolves entered sub-budget viewer handles to immutable `userId` (OIDC `sub`) values
 * when a unique existing non-guest user matches `userId`, `nickname`, or `preferredUsername`.
 * Unregistered (not-yet-logged-in) nicknames are preserved as pending handles until first login.
 */
export function resolveViewerHandlesToUserIds(
  handles: string[],
  users: ViewerIdentityCandidate[]
): string[] {
  const nonGuestUsers = (users || []).filter(
    (u) => u && !u.isGuest && normalizeHandle(u.userId) && !normalizeHandle(u.userId).startsWith('guest_')
  );

  const byUserId = new Set<string>();
  const byAlias = new Map<string, Set<string>>();
  for (const u of nonGuestUsers) {
    const uid = normalizeHandle(u.userId);
    byUserId.add(uid);
    for (const alias of [u.nickname, u.preferredUsername]) {
      const cleanAlias = normalizeHandle(alias);
      if (!cleanAlias || isUuidHandle(cleanAlias)) continue;
      if (!byAlias.has(cleanAlias)) byAlias.set(cleanAlias, new Set<string>());
      byAlias.get(cleanAlias)!.add(uid);
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of handles || []) {
    const handle = normalizeHandle(raw);
    if (!handle) continue;
    let resolved = handle;
    if (!byUserId.has(handle) && !isUuidHandle(handle)) {
      const matches = byAlias.get(handle);
      if (matches && matches.size === 1) {
        resolved = Array.from(matches)[0];
      }
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

/**
 * Replaces pending non-UUID nickname entries in `viewerUsernames` with the user's immutable `userId`
 * on first-time login. Never modifies existing UUID entries and never applies to guest accounts.
 */
export function replacePendingNicknameWithUserId(
  handles: string[] | undefined,
  user: {
    userId?: string;
    isGuest?: boolean;
    aliases: Array<string | undefined | null>;
  }
): { changed: boolean; next: string[] } {
  const rawHandles = Array.isArray(handles) ? handles : [];
  const targetUserId = normalizeHandle(user?.userId);
  if (!rawHandles.length || !targetUserId || user?.isGuest || targetUserId.startsWith('guest_')) {
    return { changed: false, next: rawHandles };
  }

  const aliasSet = new Set(
    (user.aliases || [])
      .map(normalizeHandle)
      .filter((a) => Boolean(a) && !isUuidHandle(a) && a !== targetUserId)
  );
  if (aliasSet.size === 0) {
    return { changed: false, next: rawHandles };
  }

  let changed = false;
  const next: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawHandles) {
    const clean = normalizeHandle(raw);
    if (!clean) {
      changed = true;
      continue;
    }
    let finalVal = clean;
    if (!isUuidHandle(clean) && aliasSet.has(clean)) {
      finalVal = targetUserId;
      changed = true;
    }
    if (!seen.has(finalVal)) {
      seen.add(finalVal);
      next.push(finalVal);
    } else if (finalVal === targetUserId) {
      changed = true;
    }
  }
  return { changed, next };
}

export function getUserRoleList(user: User): string[] {
  const raw =
    user.extendedRoles && user.extendedRoles.length > 0 ? user.extendedRoles : user.roles || [];
  return Array.from(new Set(raw.map((r) => String(r || '').trim()).filter(Boolean)));
}

/**
 * Admins, Managers, and users with FINANCES.PARENT can toggle test preview of any section/sub-budget.
 */
export function canPreviewAllAssignedContexts(user: User | null | undefined): boolean {
  if (!user || user.isGuest) return false;
  return Boolean(
    user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
  );
}

/**
 * Evaluates whether `user` has read-only portal access to a section mapped to `sectionEsnCode`
 * (e.g. "PL-WROC-PWR") based on Configurations.sectionPortalConfig.
 */
export function userHasSectionAccess(
  user: User | null | undefined,
  sectionEsnCode: string | undefined,
  configurations: Configurations
): boolean {
  if (!user || user.isGuest) return false;
  const portalCfg = configurations?.sectionPortalConfig;
  if (portalCfg && portalCfg.enabled === false) return false;

  const targetSectionCode = String(sectionEsnCode || '').trim().toLowerCase();
  if (!targetSectionCode) return false;

  const userRoles = getUserRoleList(user);
  if (userRoles.length === 0) return false;

  const allowedSuffixes = new Set(
    (portalCfg?.allowedSectionRoles || []).map((r) => String(r || '').trim().toLowerCase()).filter(Boolean)
  );
  const customPatterns = (portalCfg?.customSectionRolePatterns || [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  // Extract role suffixes held by the user specifically for this ESN Accounts section scope
  const userSectionSuffixes: string[] = [];
  for (const rawRole of userRoles) {
    const colonIdx = rawRole.indexOf(':');
    if (colonIdx <= 0) continue;
    const scope = rawRole.slice(0, colonIdx).trim().toLowerCase();
    const suffix = rawRole.slice(colonIdx + 1).trim().toLowerCase();
    if (scope === targetSectionCode && suffix) {
      userSectionSuffixes.push(suffix);
      if (allowedSuffixes.has(suffix)) {
        return true;
      }
    }
  }

  for (const pattern of customPatterns) {
    const colonIdx = pattern.indexOf(':');
    if (colonIdx === -1) {
      // Plain suffix or suffix wildcard -> applies strictly within this section's scope
      const re = wildcardToRegex(pattern);
      if (userSectionSuffixes.some((s) => re.test(s))) {
        return true;
      }
      continue;
    }

    const scopePart = pattern.slice(0, colonIdx).trim().toLowerCase();
    const suffixPart = pattern.slice(colonIdx + 1).trim();
    const scopeRe = wildcardToRegex(scopePart);
    const suffixRe = wildcardToRegex(suffixPart);

    if (scopePart === '*') {
      // Guard: wildcard scope in custom section patterns binds to THIS section only, never cross-section
      if (userSectionSuffixes.some((s) => suffixRe.test(s))) {
        return true;
      }
    } else if (scopePart.includes('-')) {
      // Concrete or wildcard section-level pattern (e.g. PL-WROC-PWR:section-custom or PL-*:section-auditor):
      // Jointly match scope AND suffix on the SAME role bound to targetSectionCode (prevents cross-section bypass)
      if (!scopeRe.test(targetSectionCode)) continue;
      if (userSectionSuffixes.some((s) => suffixRe.test(s))) {
        return true;
      }
    } else {
      // Country / higher-level pattern (e.g. PL:country-auditor):
      // Wildcards in country scope are disallowed for cross-section access; concrete country must match section prefix
      if (scopePart.includes('*')) continue;
      const matchesCountryPrefix =
        targetSectionCode === scopePart || targetSectionCode.startsWith(`${scopePart}-`);
      if (!matchesCountryPrefix) continue;
      const hasMatchingCountryRole = userRoles.some((rawRole) => {
        const idx = rawRole.indexOf(':');
        if (idx <= 0) return false;
        const rScope = rawRole.slice(0, idx).trim().toLowerCase();
        const rSuffix = rawRole.slice(idx + 1).trim().toLowerCase();
        return rScope === scopePart && suffixRe.test(rSuffix);
      });
      if (hasMatchingCountryRole) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Evaluates whether `user` has read-only portal access to a MeetingRecord ('EVENT' or 'GROUP')
 * via Configurations.budgetPortalConfig global roles or direct ESN Accounts usernames/role patterns.
 */
export function userHasSubBudgetAccess(
  user: User | null | undefined,
  meeting: Pick<MeetingRecord, 'viewerUsernames' | 'viewerRolePatterns'> | null | undefined,
  configurations?: Configurations
): boolean {
  if (!user || user.isGuest || !meeting) return false;
  const portalCfg = configurations?.budgetPortalConfig;
  if (portalCfg && portalCfg.enabled === false) return false;

  const globalPatterns = (portalCfg?.globalViewerRolePatterns || [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  if (globalPatterns.length > 0 && User.hasAnyRole(user, globalPatterns)) {
    return true;
  }

  const userIdHandle = normalizeHandle(user.userId);
  const viewerUsernames = (meeting.viewerUsernames || []).map(normalizeHandle).filter(Boolean);
  if (userIdHandle && viewerUsernames.includes(userIdHandle)) {
    return true;
  }

  const patterns = (meeting.viewerRolePatterns || []).map((p) => String(p || '').trim()).filter(Boolean);
  if (patterns.length > 0 && User.hasAnyRole(user, patterns)) {
    return true;
  }

  return false;
}

export function isSubBudgetVisibleInPortal(
  meeting: Pick<MeetingRecord, 'isActive' | 'subBudgetKind' | 'status'>,
  configurations?: Configurations
): boolean {
  const showInactiveSubBudgets = configurations?.budgetPortalConfig?.showInactiveSubBudgets !== false;
  if (showInactiveSubBudgets) return true;
  return meeting.isActive !== false && (meeting.subBudgetKind === 'GROUP' || meeting.status !== 'SETTLED');
}

export function filterAccessiblePortalMeetings(params: {
  user: User;
  allMeetings: MeetingRecord[];
  configurations: Configurations;
  previewAll?: boolean;
}): MeetingRecord[] {
  const { user, allMeetings, configurations, previewAll } = params;
  const allowPreviewAll = Boolean(previewAll && canPreviewAllAssignedContexts(user));
  if (allowPreviewAll) {
    return allMeetings;
  }
  return (allMeetings || []).filter(
    (m) => userHasSubBudgetAccess(user, m, configurations) && isSubBudgetVisibleInPortal(m, configurations)
  );
}

export interface PortalTabAccessSummary {
  canPreviewAll: boolean;
  hasAnySections: boolean;
  hasAnySubBudgets: boolean;
  hasSectionAccess: boolean;
  hasBudgetAccess: boolean;
}

/**
 * Computes lightweight portal tab visibility flags without running heavy execution calculations.
 */
export function buildPortalTabAccessSummary(params: {
  user: User;
  allSections: SectionSubAccount[];
  allMeetings: MeetingRecord[];
  configurations: Configurations;
}): PortalTabAccessSummary {
  const { user, allSections, allMeetings, configurations } = params;
  return {
    canPreviewAll: canPreviewAllAssignedContexts(user),
    hasAnySections: allSections.length > 0,
    hasAnySubBudgets: allMeetings.length > 0,
    hasSectionAccess:
      resolveAccessibleSections({
        user,
        allSections,
        configurations,
        previewAll: false
      }).length > 0,
    hasBudgetAccess:
      filterAccessiblePortalMeetings({
        user,
        allMeetings,
        configurations,
        previewAll: false
      }).length > 0
  };
}

export interface AccessibleSectionEntry {
  sectionCode: string;
  sectionName: string;
  esnAccountsSectionCode?: string;
  availableYears: number[];
  latestYear: number;
  isActiveLatest: boolean;
  sectionsByYear: Map<number, SectionSubAccount>;
}

/**
 * Groups multi-year SectionSubAccount records by accounting `sectionCode`, preserving only sections
 * the user can access (or all sections when `previewAll` is enabled for authorized admins).
 */
export function resolveAccessibleSections(params: {
  user: User;
  allSections: SectionSubAccount[];
  configurations: Configurations;
  previewAll?: boolean;
}): AccessibleSectionEntry[] {
  const { user, allSections, configurations, previewAll } = params;
  const allowPreviewAll = Boolean(previewAll && canPreviewAllAssignedContexts(user));

  const grouped = new Map<string, SectionSubAccount[]>();
  for (const s of allSections || []) {
    const cleanCode = (s.sectionCode || '').trim();
    if (!cleanCode) continue;
    const key = cleanCode.toLowerCase();
    const list = grouped.get(key) || [];
    list.push(s);
    grouped.set(key, list);
  }

  const entries: AccessibleSectionEntry[] = [];
  for (const items of grouped.values()) {
    items.sort((a, b) => a.year - b.year);
    const esnCode =
      items.map((i) => i.esnAccountsSectionCode).find((c) => Boolean(c && c.trim())) || undefined;
    const hasAccess = allowPreviewAll || userHasSectionAccess(user, esnCode, configurations);
    if (!hasAccess) continue;

    const latest = items[items.length - 1];
    const sectionsByYear = new Map<number, SectionSubAccount>();
    const availableYears: number[] = [];
    for (const s of items) {
      sectionsByYear.set(s.year, s);
      if (!availableYears.includes(s.year)) availableYears.push(s.year);
    }
    availableYears.sort((a, b) => b - a);

    entries.push({
      sectionCode: latest.sectionCode,
      sectionName: latest.sectionName || latest.sectionCode,
      esnAccountsSectionCode: esnCode,
      availableYears,
      latestYear: latest.year,
      isActiveLatest: latest.isActive !== false,
      sectionsByYear
    });
  }

  entries.sort((a, b) => a.sectionName.localeCompare(b.sectionName));
  return entries;
}
