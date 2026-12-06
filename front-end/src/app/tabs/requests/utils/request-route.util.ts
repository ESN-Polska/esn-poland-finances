import { ActivatedRoute } from '@angular/router';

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
