import { Configurations } from '../models/configurations.model';

export type RequestEmailLanguage = 'pl' | 'en';

/**
 * Normalizes a language tag (e.g. 'pl', 'PL', 'en-US') to 'pl' or 'en'.
 */
export function normalizeRequestLanguage(value: unknown): RequestEmailLanguage | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'pl' || normalized.startsWith('pl-')) return 'pl';
  if (normalized === 'en' || normalized.startsWith('en-')) return 'en';
  return undefined;
}

export interface RequestLanguageContext {
  preferredLanguage?: unknown;
  language?: unknown;
  country?: string;
  requestId: string;
  threadEmailSubject?: string;
}

/**
 * Resolves the email notification language for a financial request.
 * Once a request has a locked preferredLanguage (captured at submission time),
 * that language is kept for all subsequent emails in the thread.
 */
export function resolveRequestEmailLanguage(
  request: Pick<RequestLanguageContext, 'preferredLanguage' | 'language' | 'country'>,
  configurations?: Pick<Configurations, 'forcedLanguage'> | null,
  options?: { respectExistingPreferredLanguage?: boolean }
): RequestEmailLanguage {
  const respectLocked = options?.respectExistingPreferredLanguage !== false;
  const existingLocked = normalizeRequestLanguage(request.preferredLanguage ?? request.language);

  if (respectLocked && existingLocked) {
    return existingLocked;
  }

  if (configurations?.forcedLanguage && configurations.forcedLanguage !== 'ALL') {
    return configurations.forcedLanguage === 'pl' ? 'pl' : 'en';
  }

  if (existingLocked) {
    return existingLocked;
  }

  return request.country && request.country.toLowerCase() !== 'poland' ? 'en' : 'pl';
}

/**
 * Resolves the email Subject for threaded request notifications, preserving any
 * previously locked threadEmailSubject so clients keep all emails in one thread.
 */
export function resolveRequestThreadSubject(
  request: Pick<RequestLanguageContext, 'requestId' | 'threadEmailSubject'>,
  lang: RequestEmailLanguage,
  configurations: Pick<Configurations, 'getThreadRequestEmailsSubject'>
): string {
  const existingSubject = typeof request.threadEmailSubject === 'string' ? request.threadEmailSubject.trim() : '';
  if (existingSubject) {
    return existingSubject;
  }
  const subjectPattern = configurations.getThreadRequestEmailsSubject(lang);
  return subjectPattern.replace(/\{\{\s*requestId\s*\}\}/g, request.requestId);
}
