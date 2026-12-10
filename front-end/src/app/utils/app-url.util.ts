import { environment } from '@env';
import { stages } from '../../../../back-end/deploy/environments';

/**
 * Resolves the public base URL of the app (avoiding localhost links when testing locally).
 */
export function resolvePublicAppBaseUrl(origin?: string, stage?: string): string {
  const rawOrigin =
    origin ?? (typeof window !== 'undefined' ? window.location?.origin : '');
  const cleanOrigin = String(rawOrigin || '').trim().replace(/\/+$/, '');
  if (cleanOrigin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(cleanOrigin)) {
    return cleanOrigin;
  }
  const activeStage = stage || environment?.stage || 'prod';
  const stageCfg = stages[activeStage] || stages['prod'];
  const domain =
    stageCfg?.alternativeDomains?.[0] || stageCfg?.domain || 'finances.esn.pl';
  return `https://${domain}`;
}

/**
 * Resolves the full URL to the My Section portal tab.
 */
export function resolveMySectionPortalUrl(origin?: string, stage?: string): string {
  return `${resolvePublicAppBaseUrl(origin, stage)}/t/my-section`;
}
