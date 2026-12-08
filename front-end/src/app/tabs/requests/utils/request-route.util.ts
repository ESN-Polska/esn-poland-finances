import { ActivatedRoute } from '@angular/router';
import { UsersOriginDisplayOptions } from '@models/configurations.model';
import { FinancialRequest } from '@models/financial-request.model';

/**
 * Extracts a financial request identifier (e.g. "1/2026" or "draft_uuid")
 * from route parameters supporting both :year/:id and :id route shapes.
 */
export function resolveRequestIdFromRoute(route: ActivatedRoute): string | null {
  const year = route.snapshot.paramMap.get('year');
  const id = route.snapshot.paramMap.get('id');

  if (year && id) {
    if (/^\d{4}$/.test(id) && !/^\d{4}$/.test(year)) {
      return `${year}/${id}`;
    }
    return `${id}/${year}`;
  }
  if (id) {
    return decodeURIComponent(id);
  }
  return null;
}

/**
 * Builds Angular router commands for navigating to a financial request view, edit, or review route.
 */
export function buildRequestRouteCommands(
  action: 'view' | 'edit' | 'review',
  requestId: string
): string[] {
  const [seq, year] = requestId.split('/');
  if (year && seq) {
    return [`/t/requests/${action}`, year, seq];
  }
  return [`/t/requests/${action}`, encodeURIComponent(requestId)];
}

/**
 * Resolves the submitter origin display string according to the configured display preference.
 */
export function getRequestOriginLabel(
  request: FinancialRequest | undefined,
  displayOption: UsersOriginDisplayOptions = UsersOriginDisplayOptions.BOTH
): string {
  if (!request) return '';
  if (typeof request.getOrigin === 'function') {
    const origin = request.getOrigin(displayOption);
    if (origin) return origin;
  }
  if (typeof request.getSectionOrCountry === 'function') {
    return request.getSectionOrCountry(displayOption);
  }
  const cleanSection = request.section?.trim();
  const cleanCountry = request.country?.trim();
  if (displayOption === UsersOriginDisplayOptions.COUNTRY) return cleanCountry || '';
  if (displayOption === UsersOriginDisplayOptions.SECTION) return cleanSection || '';
  if (cleanCountry && cleanSection) {
    return cleanCountry === cleanSection ? cleanSection : `${cleanCountry} - ${cleanSection}`;
  }
  return cleanSection || cleanCountry || '';
}
