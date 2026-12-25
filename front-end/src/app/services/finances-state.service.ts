import { Injectable, inject } from '@angular/core';
import { Router, ActivatedRoute, NavigationEnd } from '@angular/router';
import { BehaviorSubject, Observable, Subject, filter } from 'rxjs';
import { AppPermission, FinancesPageSection, FISCAL_YEAR_MIN } from '@models/configurations.model';
import { AppService } from '../app.service';

export interface SubtabViewState {
  scrollTop?: number;
  page?: number;
  pageSize?: number;
  searchQuery?: string;
  sortOrder?: 'desc' | 'asc';
  filters?: Record<string, any>;
}

const VIEW_STATE_STORAGE_PREFIX = 'esn_finances_view_v1_';

export function computeAvailableYears(firstYear?: number): number[] {
  const currentYear = new Date().getFullYear();
  const nextYear = currentYear + 1;
  const start = (firstYear && !isNaN(firstYear) && firstYear >= FISCAL_YEAR_MIN) ? Math.floor(firstYear) : currentYear;
  const minYear = Math.min(start, currentYear);
  const maxYear = Math.max(start, nextYear);
  const years: number[] = [];
  for (let y = maxYear; y >= minYear; y--) {
    years.push(y);
  }
  return years;
}

@Injectable({ providedIn: 'root' })
export class FinancesStateService {
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private appService = inject(AppService);

  private readonly _activeYear$ = new BehaviorSubject<number>(new Date().getFullYear());
  public readonly activeYear$: Observable<number> = this._activeYear$.asObservable();

  private readonly _activeSubtab$ = new BehaviorSubject<string>('SUMMARY');
  public readonly activeSubtab$: Observable<string> = this._activeSubtab$.asObservable();

  private readonly _availableYears$ = new BehaviorSubject<number[]>(computeAvailableYears(new Date().getFullYear()));
  public readonly availableYears$: Observable<number[]> = this._availableYears$.asObservable();

  public get availableYears(): number[] {
    return this._availableYears$.value;
  }

  private readonly _isArchived$ = new BehaviorSubject<boolean>(false);
  public readonly isArchived$: Observable<boolean> = this._isArchived$.asObservable();

  private readonly _contentRendered$ = new Subject<{ subtab: string; year: number }>();
  public readonly contentRendered$: Observable<{ subtab: string; year: number }> = this._contentRendered$.asObservable();

  private readonly _cancelScrollRestore$ = new Subject<string>();
  public readonly cancelScrollRestore$: Observable<string> = this._cancelScrollRestore$.asObservable();

  private readonly _viewEntered$ = new Subject<void>();
  public readonly viewEntered$: Observable<void> = this._viewEntered$.asObservable();

  public notifyViewEntered(): void {
    this._viewEntered$.next();
  }

  private readonly _postWorkspaceScrollRestore$ = new Subject<{
    year: number;
    subtab: string;
    scrollTop: number;
    anchorDomId?: string;
    anchorOffsetTop?: number;
    focusActiveRowDomId?: string;
  }>();
  public readonly postWorkspaceScrollRestore$ = this._postWorkspaceScrollRestore$.asObservable();

  private readonly viewStateCache = new Map<string, SubtabViewState>();
  private readonly liveOuterScrollTop = new Map<string, number>();

  constructor() {
    this.refreshAvailableYears(this.appService.configurations?.financesConfig?.firstYear);
    this.refreshArchivedStatus();
    this.initFromRoute();
  }

  public refreshArchivedStatus(): void {
    this._isArchived$.next(this.isArchived);
  }

  public refreshAvailableYears(firstYear?: number): void {
    const configFirstYear = firstYear ?? this.appService.configurations?.financesConfig?.firstYear;
    const computed = computeAvailableYears(configFirstYear);
    this._availableYears$.next(computed);
    if (!computed.includes(this._activeYear$.value)) {
      const fallbackYear = computed.includes(new Date().getFullYear()) ? new Date().getFullYear() : computed[0];
      this.setYear(fallbackYear, true);
    }
  }

  public isYearAvailable(year: number): boolean {
    return this._availableYears$.value.includes(year);
  }

  private initFromRoute(): void {
    // Listen to route events to synchronize active year & subtab from URL query parameters
    this.router.events.pipe(filter((event) => event instanceof NavigationEnd)).subscribe(() => {
      let currentRoute: ActivatedRoute | null = this.route;
      while (currentRoute.firstChild) {
        currentRoute = currentRoute.firstChild;
      }
      currentRoute.queryParams.subscribe((params) => {
        if (params['year']) {
          const parsedYear = parseInt(params['year'], 10);
          if (!isNaN(parsedYear)) {
            const available = this._availableYears$.value;
            if (available.includes(parsedYear)) {
              if (parsedYear !== this._activeYear$.value) {
                this.setYear(parsedYear, false);
              }
            } else {
              // Year is not valid/does not exist: redirect URL and active year to fallback
              const fallbackYear = available.includes(this._activeYear$.value)
                ? this._activeYear$.value
                : (available.includes(new Date().getFullYear()) ? new Date().getFullYear() : available[0]);
              this.setYear(fallbackYear, true);
            }
          }
        }
        if (params['subtab']) {
          const normalized = this.normalizeSubtab(params['subtab']);
          if (normalized !== this._activeSubtab$.value) {
            this._activeSubtab$.next(normalized);
          }
          if (params['subtab'].toUpperCase() === 'MEETINGS') {
            this.router.navigate([], {
              queryParams: { subtab: normalized },
              queryParamsHandling: 'merge',
              replaceUrl: true
            });
          }
        }
      });
    });
  }

  public get activeYear(): number {
    return this._activeYear$.value;
  }

  public get activeSubtab(): string {
    return this._activeSubtab$.value;
  }

  public get isArchived(): boolean {
    const yr = String(this._activeYear$.value);
    return Boolean(this.appService.configurations?.financesConfig?.closedYears?.[yr]?.isClosed);
  }

  public get canExport(): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.EXPORT)
    );
  }

  public setYear(year: number, updateUrl: boolean = true): void {
    const available = this._availableYears$.value;
    if (!available.includes(year)) {
      const fallback = available.includes(new Date().getFullYear()) ? new Date().getFullYear() : available[0];
      year = fallback;
      updateUrl = true;
    }

    if (this._activeYear$.value === year) {
      if (updateUrl) {
        this.router.navigate([], {
          queryParams: { year, code: null, targetId: null },
          queryParamsHandling: 'merge'
        });
      }
      return;
    }

    this._activeYear$.next(year);
    this.refreshArchivedStatus();

    if (updateUrl) {
      this.router.navigate([], {
        queryParams: { year, code: null, targetId: null },
        queryParamsHandling: 'merge'
      });
    }
  }

  private normalizeSubtab(subtab: string): string {
    const upper = subtab.toUpperCase();
    if (upper === 'MEETINGS') return 'SUB_BUDGETS';
    if (upper === 'CODE_LINKS') return 'LINKS';
    return upper;
  }

  public setSubtab(subtab: string, updateUrl: boolean = true): void {
    const normalized = this.normalizeSubtab(subtab);
    const isDifferent = this._activeSubtab$.value !== normalized;
    if (isDifferent) {
      this._activeSubtab$.next(normalized);
    }

    if (updateUrl) {
      this.router.navigate([], {
        queryParams: { subtab: normalized, code: null, targetId: null },
        queryParamsHandling: 'merge'
      });
    }
  }

  public addYear(year: number): void {
    const list = this._availableYears$.value;
    if (!list.includes(year)) {
      const updated = [year, ...list].sort((a, b) => b - a);
      this._availableYears$.next(updated);
    }
  }

  private getViewStateKey(subtab: string, year: number): string {
    return `${year}_${String(subtab || '').toUpperCase()}`;
  }

  public getSubtabViewState(subtab: string, year: number = this._activeYear$.value): SubtabViewState {
    const key = this.getViewStateKey(subtab, year);
    const cached = this.viewStateCache.get(key);
    if (cached) {
      return { ...cached, filters: cached.filters ? { ...cached.filters } : undefined };
    }
    try {
      const raw = sessionStorage.getItem(`${VIEW_STATE_STORAGE_PREFIX}${key}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.viewStateCache.set(key, parsed);
          return { ...parsed, filters: parsed.filters ? { ...parsed.filters } : undefined };
        }
      }
    } catch {
      // Ignore storage access failures
    }
    return {};
  }

  public saveSubtabViewState(
    subtab: string,
    patch: Partial<SubtabViewState>,
    year: number = this._activeYear$.value,
    options?: { replaceFilters?: boolean }
  ): void {
    const key = this.getViewStateKey(subtab, year);
    const prev = this.getSubtabViewState(subtab, year);
    const next: SubtabViewState = {
      ...prev,
      ...patch,
      ...(patch.filters !== undefined
        ? {
            filters: options?.replaceFilters
              ? { ...patch.filters }
              : { ...(prev.filters || {}), ...patch.filters }
          }
        : {})
    };
    this.viewStateCache.set(key, next);
    try {
      sessionStorage.setItem(`${VIEW_STATE_STORAGE_PREFIX}${key}`, JSON.stringify(next));
    } catch {
      // Ignore storage quota or access failures
    }
  }

  public canAccessSubtab(subtab: FinancesPageSection): boolean {
    const user = this.appService.currentUser;
    if (!user) return false;
    if (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.VIEW) ||
      user.hasPermission(AppPermission.FINANCES.MANAGE)
    ) {
      return true;
    }

    const hasExportAccess = user.hasPermission(AppPermission.FINANCES.EXPORT);
    switch (subtab) {
      case 'SUMMARY':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.SUMMARY) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'BUDGET':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.BUDGET) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'LINKS':
        return user.hasPermission(AppPermission.FINANCES.LINKS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'DOCUMENTS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.DOCUMENTS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'FISCAL':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.FISCAL) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'TRANSACTIONS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'SECTIONS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.SECTIONS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'SUB_BUDGETS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'GRANTS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.GRANTS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'ADVANCES':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.ADVANCES) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'DELEGATIONS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.DELEGATIONS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'INTERNAL':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.INTERNAL) || user.hasPermission(AppPermission.FINANCES.PARENT);
      case 'DEPOSITS':
        return hasExportAccess || user.hasPermission(AppPermission.FINANCES.DEPOSITS) || user.hasPermission(AppPermission.FINANCES.PARENT);
      default:
        return false;
    }
  }

  public notifyContentRendered(subtab: string, year: number = this._activeYear$.value): void {
    this._contentRendered$.next({
      subtab: String(subtab || '').toUpperCase(),
      year
    });
  }

  public cancelPendingScrollRestore(subtab: string): void {
    this._cancelScrollRestore$.next(String(subtab || '').toUpperCase());
  }

  public setLiveOuterScrollTop(
    subtab: string,
    year: number = this._activeYear$.value,
    scrollTop: number = 0
  ): void {
    const key = this.getViewStateKey(subtab, year);
    this.liveOuterScrollTop.set(key, Math.max(0, Math.round(scrollTop || 0)));
  }

  public getLiveOuterScrollTop(subtab: string, year: number = this._activeYear$.value): number {
    const key = this.getViewStateKey(subtab, year);
    return this.liveOuterScrollTop.get(key) || 0;
  }

  public requestPostWorkspaceScrollRestore(params: {
    subtab: string;
    year: number;
    scrollTop: number;
    anchorDomId?: string;
    anchorOffsetTop?: number;
    focusActiveRowDomId?: string;
  }): void {
    this._postWorkspaceScrollRestore$.next({
      subtab: String(params.subtab || '').toUpperCase(),
      year: params.year,
      scrollTop: Math.max(0, Math.round(params.scrollTop || 0)),
      anchorDomId: params.anchorDomId,
      anchorOffsetTop: params.anchorOffsetTop,
      focusActiveRowDomId: params.focusActiveRowDomId
    });
  }
}
