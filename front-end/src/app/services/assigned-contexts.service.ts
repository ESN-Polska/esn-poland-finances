import { Injectable, inject } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { IDEAApiService } from '@idea-ionic/common';
import { AppPermission } from '@models/configurations.model';
import { MeetingRecord, SectionSubAccount } from '@models/subledgers.model';
import { AppService } from '../app.service';
import { FinancesService } from './finances.service';

export interface SanitizedItemAttachment {
  fileName: string;
  contentType: string;
  url: string;
  s3Key?: string;
}

export interface ScopedLinkedTransaction {
  id: string;
  date: string;
  title: string;
  txAmount: number;
  allocatedAmount: number;
  currency: 'PLN' | 'EUR';
}

export type ContextItemKind =
  | 'TRANSACTION'
  | 'TRANSFER'
  | 'DELEGATION'
  | 'DOCUMENT'
  | 'FISCAL_DAILY'
  | 'ADVANCE';

export interface ScopedContextItem {
  key: string;
  id: string;
  kind: ContextItemKind;
  flowType: 'REVENUE' | 'EXPENSE' | 'INFO';
  date: string;
  title: string;
  subtitle: string;
  matchedCode: string;
  amountPln: number;
  displayAmount: number;
  currency: 'PLN' | 'EUR';
  paymentStatus?: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'DISCREPANCY';
  paymentDeadline?: string;
  paidAmount?: number;
  grossAmount?: number;
  linkSource?: 'CODE' | 'SECTION_NIP' | 'UNIVERSITY_NIP' | 'BOTH_NIP' | 'CODE_AND_NIP';
  infoNote?: string;
  attachments?: SanitizedItemAttachment[];
  linkedTransactions?: ScopedLinkedTransaction[];
}

export interface AssignedSectionContext {
  sectionCode: string;
  sectionName: string;
  esnAccountsSectionCode?: string;
  availableYears: number[];
  selectedYear: number;
  isActiveLatest: boolean;
  section?: SectionSubAccount;
}

export interface AssignedContextsResponse {
  canPreviewAll: boolean;
  isPreviewingAll: boolean;
  hasAnySections: boolean;
  hasAnySubBudgets: boolean;
  sections: AssignedSectionContext[];
  subBudgets: MeetingRecord[];
}

export interface ScopedSectionItemsResponse {
  kind: 'SECTION';
  year: number;
  sectionCode: string;
  balanceItems: ScopedContextItem[];
  documentItems: ScopedContextItem[];
}

export interface ScopedSubBudgetItemsResponse {
  kind: 'SUB_BUDGET';
  year: number;
  meetingId: string;
  executionItems: ScopedContextItem[];
  infoItems: ScopedContextItem[];
  executionTotalPln: number;
}

@Injectable({ providedIn: 'root' })
export class AssignedContextsService {
  private api = inject(IDEAApiService);
  private app = inject(AppService);
  private financesService = inject(FinancesService);

  private contextsSubject = new BehaviorSubject<AssignedContextsResponse | null>(null);
  public contexts$ = this.contextsSubject.asObservable();

  private loadedForUserId: string | null = null;
  private inFlightPromise: Promise<AssignedContextsResponse | null> | null = null;
  private previewContextsCache: { userId: string; value: AssignedContextsResponse } | null = null;
  private previewInFlightPromise: Promise<AssignedContextsResponse> | null = null;
  private itemsCache = new Map<string, { expiresAt: number; value: any }>();
  private itemsInFlight = new Map<string, Promise<any>>();
  private contextsFilterCache = new Map<string, { expiresAt: number; value: AssignedContextsResponse }>();
  private contextsFilterInFlight = new Map<string, Promise<AssignedContextsResponse>>();
  private readonly stalePortalScopes = new Set<'SECTION' | 'BUDGET'>();
  private cacheGeneration = 0;

  private static readonly ITEMS_CACHE_TTL_MS = 45_000;

  constructor() {
    this.financesService.portalContextsDirty$.subscribe(() => {
      this.invalidateCachesFromFinancesMutation();
    });
  }

  public invalidateCachesFromFinancesMutation(): void {
    // Keep contextsSubject intact so navigation tabs ("My Section" / "My Budget") stay visible;
    // loadedForUserId = null + stalePortalScopes ensure fresh data is fetched on next entry.
    this.cacheGeneration++;
    this.loadedForUserId = null;
    this.inFlightPromise = null;
    this.previewContextsCache = null;
    this.previewInFlightPromise = null;
    this.itemsCache.clear();
    this.itemsInFlight.clear();
    this.contextsFilterCache.clear();
    this.contextsFilterInFlight.clear();
    this.stalePortalScopes.add('SECTION');
    this.stalePortalScopes.add('BUDGET');
  }

  public consumePortalStale(scope: 'SECTION' | 'BUDGET'): boolean {
    if (!this.stalePortalScopes.has(scope)) return false;
    this.stalePortalScopes.delete(scope);
    return true;
  }

  public get currentContexts(): AssignedContextsResponse | null {
    return this.contextsSubject.value;
  }

  public get currentPreviewContexts(): AssignedContextsResponse | null {
    const uid = this.app.currentUser?.userId || this.app.currentUser?.nickname || '';
    if (this.previewContextsCache && this.previewContextsCache.userId === uid) {
      return this.previewContextsCache.value;
    }
    return null;
  }

  public get canUserPreviewAll(): boolean {
    const user = this.app.currentUser;
    if (!user || user.isGuest) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  private getAdminPreviewStorageKey(scope: 'SECTION' | 'BUDGET'): string {
    const u = this.app.realUser || this.app.currentUser;
    const uid = String(u?.userId || u?.nickname || u?.preferredUsername || '')
      .trim()
      .toLowerCase();
    return uid ? `portal_admin_preview_${scope.toLowerCase()}_${uid}` : '';
  }

  public isAdminPreviewEnabled(scope: 'SECTION' | 'BUDGET'): boolean {
    const key = this.getAdminPreviewStorageKey(scope);
    if (!key || typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(key) === '1';
  }

  public setAdminPreviewEnabled(scope: 'SECTION' | 'BUDGET', enabled: boolean): void {
    const key = this.getAdminPreviewStorageKey(scope);
    if (!key || typeof window === 'undefined' || !window.localStorage) return;
    if (enabled) {
      window.localStorage.setItem(key, '1');
    } else {
      window.localStorage.removeItem(key);
    }
  }

  public get isIgnoringAssignedInPreview(): boolean {
    return Boolean(this.app.isImpersonating && this.app.ignoreAssignedContextsInPreview);
  }

  /**
   * Resolves scoped contexts for a portal tab (`SECTION` or `BUDGET`), handling admin preview
   * preference, cached snapshots, and automatic fallback to preview-all when personal list is empty.
   */
  public async loadPortalContexts<T>(options: {
    scope: 'SECTION' | 'BUDGET';
    currentPreviewAll: boolean;
    hasAnyKey: 'hasAnySections' | 'hasAnySubBudgets';
    listKey: 'sections' | 'subBudgets';
    forceRefresh?: boolean;
    onBeforeFetch?: () => void;
  }): Promise<{ items: T[]; previewAll: boolean }> {
    const { scope, hasAnyKey, listKey, forceRefresh, onBeforeFetch } = options;
    let previewAll = options.currentPreviewAll;

    const uid = this.app.currentUser?.userId || this.app.currentUser?.nickname || '';
    const currentCtx = this.currentContexts;
    const freshPersonalCtx = uid && this.loadedForUserId === uid ? currentCtx : null;
    const adminPreviewPreferred =
      !previewAll &&
      this.canUserPreviewAll &&
      this.isAdminPreviewEnabled(scope) &&
      Boolean(currentCtx?.[hasAnyKey]) &&
      (this.isIgnoringAssignedInPreview || (currentCtx?.[listKey]?.length || 0) === 0);

    if (adminPreviewPreferred) {
      previewAll = true;
    }

    const cached = forceRefresh
      ? null
      : previewAll
        ? this.currentPreviewContexts
        : !this.isIgnoringAssignedInPreview
          ? freshPersonalCtx
          : null;

    if (cached) {
      return { items: (cached[listKey] || []) as T[], previewAll };
    }

    onBeforeFetch?.();
    let res = previewAll
      ? await this.fetchContexts({ previewAll: true, forceRefresh })
      : (await this.ensureLoaded(Boolean(forceRefresh))) || (await this.fetchContexts({ previewAll: false, forceRefresh }));

    const ignorePersonal = !previewAll && this.isIgnoringAssignedInPreview;
    let items = (ignorePersonal ? [] : res[listKey] || []) as T[];
    if (
      this.canUserPreviewAll &&
      this.isAdminPreviewEnabled(scope) &&
      !previewAll &&
      items.length === 0 &&
      res[hasAnyKey]
    ) {
      previewAll = true;
      res = await this.fetchContexts({ previewAll: true });
      items = (res[listKey] || []) as T[];
    }
    return { items, previewAll };
  }

  private canAccessPortalTab(
    scope: 'SECTION' | 'BUDGET',
    listKey: 'sections' | 'subBudgets',
    hasAnyKey: 'hasAnySections' | 'hasAnySubBudgets'
  ): boolean {
    const user = this.app.currentUser;
    if (!user || user.isGuest) return false;
    const ctx = this.contextsSubject.value;
    if (!ctx) return false;
    const allowAdminPreview = this.canUserPreviewAll && this.isAdminPreviewEnabled(scope);
    if (this.isIgnoringAssignedInPreview) {
      return allowAdminPreview && Boolean(ctx[hasAnyKey]);
    }
    return (ctx[listKey]?.length || 0) > 0 || (allowAdminPreview && Boolean(ctx[hasAnyKey]));
  }

  public get canAccessMySectionTab(): boolean {
    return this.canAccessPortalTab('SECTION', 'sections', 'hasAnySections');
  }

  public get canAccessMyBudgetTab(): boolean {
    return this.canAccessPortalTab('BUDGET', 'subBudgets', 'hasAnySubBudgets');
  }

  public clear(): void {
    this.cacheGeneration++;
    this.loadedForUserId = null;
    this.inFlightPromise = null;
    this.previewContextsCache = null;
    this.previewInFlightPromise = null;
    this.itemsCache.clear();
    this.itemsInFlight.clear();
    this.contextsFilterCache.clear();
    this.contextsFilterInFlight.clear();
    this.stalePortalScopes.clear();
    this.contextsSubject.next(null);
  }

  public async ensureLoaded(forceRefresh: boolean = false): Promise<AssignedContextsResponse | null> {
    const user = this.app.currentUser;
    if (!user || user.isGuest) {
      this.clear();
      return null;
    }
    const uid = user.userId || user.nickname || '';
    if (!forceRefresh && this.loadedForUserId === uid && this.contextsSubject.value) {
      return this.contextsSubject.value;
    }
    if (this.inFlightPromise && !forceRefresh) {
      return this.inFlightPromise;
    }
    let promise!: Promise<AssignedContextsResponse | null>;
    promise = this.fetchContexts({}).finally(() => {
      if (this.inFlightPromise === promise) {
        this.inFlightPromise = null;
      }
    });
    this.inFlightPromise = promise;
    return promise;
  }

  public async fetchContexts(options?: {
    year?: number;
    sectionCode?: string;
    previewAll?: boolean;
    forceRefresh?: boolean;
  }): Promise<AssignedContextsResponse> {
    const isUnfilteredPreviewAll =
      Boolean(options?.previewAll) && !options?.year && !options?.sectionCode;
    const isUnfilteredPersonal = !options?.previewAll && !options?.year && !options?.sectionCode;
    const uid = this.app.currentUser?.userId || this.app.currentUser?.nickname || '';

    if (isUnfilteredPreviewAll && !options?.forceRefresh) {
      const cachedPreview = this.currentPreviewContexts;
      if (cachedPreview) return cachedPreview;
      if (this.previewInFlightPromise) return this.previewInFlightPromise;
    }

    const filterCacheKey =
      !isUnfilteredPreviewAll && !isUnfilteredPersonal
        ? `CTX:${uid}:${options?.previewAll ? 1 : 0}:${options?.year || 'ALL'}:${(options?.sectionCode || '').toLowerCase()}`
        : null;

    if (filterCacheKey && !options?.forceRefresh) {
      const cached = this.contextsFilterCache.get(filterCacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
      }
      const inFlight = this.contextsFilterInFlight.get(filterCacheKey);
      if (inFlight) {
        return inFlight;
      }
    }

    const params: Record<string, string | number | boolean> = {
      type: 'assigned_contexts'
    };
    if (options?.year) params['year'] = options.year;
    if (options?.sectionCode) params['sectionCode'] = options.sectionCode;
    if (options?.previewAll) params['previewAll'] = '1';

    const startGen = this.cacheGeneration;
    const requestPromise = this.api.getResource(['financial-subledgers'], { params }).then((raw) => {
      const normalized: AssignedContextsResponse = {
        canPreviewAll: Boolean(raw?.canPreviewAll),
        isPreviewingAll: Boolean(raw?.isPreviewingAll),
        hasAnySections: Boolean(raw?.hasAnySections),
        hasAnySubBudgets: Boolean(raw?.hasAnySubBudgets),
        sections: Array.isArray(raw?.sections)
          ? raw.sections.map((s: any) => ({
              ...s,
              section: s.section ? new SectionSubAccount(s.section) : undefined
            }))
          : [],
        subBudgets: Array.isArray(raw?.subBudgets)
          ? raw.subBudgets.map((m: any) => new MeetingRecord(m))
          : []
      };
      if (startGen === this.cacheGeneration) {
        if (isUnfilteredPersonal && !normalized.isPreviewingAll) {
          this.loadedForUserId = this.app.currentUser ? uid : null;
          this.contextsSubject.next(normalized);
        } else if (isUnfilteredPreviewAll && uid) {
          this.previewContextsCache = { userId: uid, value: normalized };
        } else if (filterCacheKey) {
          this.contextsFilterCache.set(filterCacheKey, {
            expiresAt: Date.now() + AssignedContextsService.ITEMS_CACHE_TTL_MS,
            value: normalized
          });
        }
      }
      return normalized;
    });

    if (isUnfilteredPreviewAll) {
      let wrapped!: Promise<AssignedContextsResponse>;
      wrapped = requestPromise.finally(() => {
        if (this.previewInFlightPromise === wrapped) {
          this.previewInFlightPromise = null;
        }
      });
      this.previewInFlightPromise = wrapped;
      return wrapped;
    }
    if (filterCacheKey) {
      let wrapped!: Promise<AssignedContextsResponse>;
      wrapped = requestPromise.finally(() => {
        if (this.contextsFilterInFlight.get(filterCacheKey) === wrapped) {
          this.contextsFilterInFlight.delete(filterCacheKey);
        }
      });
      this.contextsFilterInFlight.set(filterCacheKey, wrapped);
      return wrapped;
    }
    return requestPromise;
  }

  private async fetchCachedScopedItems<T>(
    cacheKey: string,
    params: Record<string, string | number | boolean>,
    forceRefresh: boolean = false
  ): Promise<T> {
    if (!forceRefresh) {
      const cached = this.itemsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value as T;
      }
      const inFlight = this.itemsInFlight.get(cacheKey);
      if (inFlight) {
        return inFlight as Promise<T>;
      }
    }

    const startGen = this.cacheGeneration;
    let req!: Promise<T>;
    req = this.api
      .getResource(['financial-subledgers'], { params })
      .then((res) => {
        if (startGen === this.cacheGeneration) {
          this.itemsCache.set(cacheKey, {
            expiresAt: Date.now() + AssignedContextsService.ITEMS_CACHE_TTL_MS,
            value: res
          });
        }
        return res as T;
      })
      .finally(() => {
        if (this.itemsInFlight.get(cacheKey) === req) {
          this.itemsInFlight.delete(cacheKey);
        }
      });

    this.itemsInFlight.set(cacheKey, req);
    return req;
  }

  public async fetchSectionItems(
    sectionCode: string,
    year: number,
    previewAll: boolean = false,
    forceRefresh: boolean = false
  ): Promise<ScopedSectionItemsResponse> {
    const lang = this.app.currentLanguage === 'en' ? 'en' : 'pl';
    const params: Record<string, string | number | boolean> = {
      type: 'assigned_context_items',
      kind: 'SECTION',
      targetId: sectionCode,
      year,
      lang,
      skipSign: 'true'
    };
    if (previewAll) params['previewAll'] = '1';
    const cacheKey = `SEC:${previewAll ? 1 : 0}:${lang}:${year}:${sectionCode.toLowerCase()}`;
    return this.fetchCachedScopedItems<ScopedSectionItemsResponse>(cacheKey, params, forceRefresh);
  }

  public async fetchSubBudgetItems(
    meetingId: string,
    year: number,
    previewAll: boolean = false,
    forceRefresh: boolean = false
  ): Promise<ScopedSubBudgetItemsResponse> {
    const lang = this.app.currentLanguage === 'en' ? 'en' : 'pl';
    const params: Record<string, string | number | boolean> = {
      type: 'assigned_context_items',
      kind: 'SUB_BUDGET',
      targetId: meetingId,
      year,
      lang,
      skipSign: 'true'
    };
    if (previewAll) params['previewAll'] = '1';
    const cacheKey = `SB:${previewAll ? 1 : 0}:${lang}:${year}:${meetingId}`;
    return this.fetchCachedScopedItems<ScopedSubBudgetItemsResponse>(cacheKey, params, forceRefresh);
  }
}
