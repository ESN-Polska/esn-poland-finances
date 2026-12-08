export interface PaginationParams {
  enabled: boolean;
  page: number;
  pageSize: number;
  search: string;
  targetId?: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  unfilteredTotal?: number;
  page: number;
  pageSize: number;
  totalPages: number;
  targetPage?: number;
}

export function parsePaginationParams(
  queryParams: Record<string, any> | undefined,
  defaultPageSize = 25
): PaginationParams {
  const q = queryParams || {};
  const enabled =
    q.page !== undefined ||
    q.pageSize !== undefined ||
    q.limit !== undefined ||
    q.paginated === 'true' ||
    q.paginated === '1';

  const rawPage = parseInt(String(q.page ?? '1'), 10);
  const rawSize = parseInt(String(q.pageSize ?? q.limit ?? defaultPageSize), 10);

  return {
    enabled,
    page: Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1,
    pageSize: Number.isFinite(rawSize) ? Math.min(Math.max(rawSize, 1), 200) : defaultPageSize,
    search: String(q.search ?? '').trim().toLowerCase(),
    targetId: q.targetId ? String(q.targetId).trim() : undefined
  };
}

export function paginateItems<T extends { id?: string }>(
  items: T[],
  params: PaginationParams,
  unfilteredTotal?: number
): PaginatedResult<T> {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / params.pageSize));
  let targetPage: number | undefined;
  let effectivePage = Math.min(Math.max(params.page, 1), totalPages);

  if (params.targetId) {
    const idx = items.findIndex((item) => item.id === params.targetId);
    if (idx !== -1) {
      targetPage = Math.floor(idx / params.pageSize) + 1;
      effectivePage = targetPage;
    }
  }

  const start = (effectivePage - 1) * params.pageSize;
  return {
    items: items.slice(start, start + params.pageSize),
    total,
    ...(typeof unfilteredTotal === 'number' ? { unfilteredTotal } : {}),
    page: effectivePage,
    pageSize: params.pageSize,
    totalPages,
    ...(targetPage !== undefined ? { targetPage } : {})
  };
}
