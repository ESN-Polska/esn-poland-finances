import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Platform } from '@ionic/angular';
import { IDEAApiService } from '@idea-ionic/common';
import { BehaviorSubject, firstValueFrom, Subject } from 'rxjs';
import { AnnualBudget, BudgetAmendment, BudgetAmendmentDraft, DynamicBudgetCategory } from '@models/annual-budget.model';
import { DocumentOcrResult, DocumentRecord, isDocumentNeedingCoding } from '@models/accounting-document.model';
import { DocumentInboxItem } from '@models/document-inbox.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { KsefModuleConfiguration } from '@models/configurations.model';
import { normalizeAmountFilterParam } from '@models/amount-filter.util';
import { FiscalMonthlyReport } from '@models/fiscal-report.model';
import { isTransientAsyncError, retryAsync } from '../tabs/finances/utils/async-queue.util';
import { AppService } from '../app.service';
import {
  MonthlyReconciliationRecord,
  MeetingFolderRecord,
  MeetingRecord,
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  GrantCostAllocation,
  GrantRecord,
  SectionSubAccount,
  SummaryCountersResponse,
  InternalTransfer,
  TermDeposit,
  KsefSyncRunSummary,
  KsefSyncStateRecord
} from '@models/subledgers.model';

export interface BudgetExportOptions {
  format: 'EXCEL' | 'PDF';
  type: 'BUDGET' | 'EXECUTION' | 'DOC_B';
  asOfDate?: string;
  language?: 'pl' | 'en' | 'both';
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  unfilteredTotal?: number;
  page: number;
  pageSize: number;
  totalPages: number;
  targetPage?: number;
}

export interface DocumentsPageQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  type?: 'ALL' | 'COST' | 'REVENUE';
  status?: 'ALL' | 'UNPAID' | 'UNPAID_WITH_DEADLINE' | 'OVERDUE' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY';
  extra?: 'ALL' | 'NEEDS_CODING' | 'KSEF' | 'MANUAL';
  currency?: 'ALL' | 'PLN' | 'EUR';
  flaggedOnly?: boolean;
  dateFrom?: string;
  dateTo?: string;
  amountFrom?: string;
  amountTo?: string;
  sortOrder?: 'desc' | 'asc';
  targetId?: string;
}

export interface TransactionsPageQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  accountType?: 'ALL' | 'BANK' | 'CASH';
  currency?: 'ALL' | 'PLN' | 'EUR';
  direction?: 'ALL' | 'INFLOW' | 'OUTFLOW';
  settlement?: 'ALL' | 'SETTLED' | 'UNSETTLED' | 'DISCREPANCY';
  flaggedOnly?: boolean;
  dateFrom?: string;
  dateTo?: string;
  amountFrom?: string;
  amountTo?: string;
  sortOrder?: 'desc' | 'asc';
  targetId?: string;
}

export interface FinancesDeletedEntityEvent {
  kind: 'DOCUMENT' | 'TRANSACTION' | 'SUBLEDGER' | 'INBOX' | 'FISCAL_DAILY_REPORT';
  id: string;
  subledgerType?: string;
  parentId?: string;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 60_000;
const RECENT_DOC_MUTATION_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 50;

type FinancesCacheName =
  | 'docs'
  | 'txs'
  | 'budget'
  | 'fiscal'
  | 'reconciliations'
  | 'meetings'
  | 'meetingFolders'
  | 'advances'
  | 'delegations'
  | 'sections'
  | 'transfers'
  | 'deposits'
  | 'grants'
  | 'compensations'
  | 'summaryCounters';

@Injectable({ providedIn: 'root' })
export class FinancesService {
  private api = inject(IDEAApiService);
  private http = inject(HttpClient);
  private platform = inject(Platform);
  private appService = inject(AppService);

  private lastAuthIdentityKey: string | null = null;
  private hasObservedAuthState = false;

  constructor() {
    this.appService.user$.subscribe((user) => {
      const userId = user?.userId || null;
      const impersonationId = this.appService.impersonationSessionId;
      const nextKey = userId ? `${userId}::${impersonationId}` : `LOGGED_OUT::${impersonationId}`;
      if (!this.hasObservedAuthState) {
        this.hasObservedAuthState = true;
        this.lastAuthIdentityKey = nextKey;
        return;
      }
      if (!userId || nextKey !== this.lastAuthIdentityKey) {
        this.lastAuthIdentityKey = nextKey;
        this.clearAllCaches();
      }
    });
  }

  public clearAllCaches(): void {
    for (const cache of Object.values(this.caches)) {
      this.bumpCacheGen(cache);
      cache.clear();
    }
    this.inFlightRequests.clear();
    this.recentlySavedDocuments.clear();
    this.recentlyDeletedDocumentIds.clear();
    this.documentInboxCache = null;
    this.documentInboxUpdated$.next(null);
  }

  private readonly caches: Record<FinancesCacheName, Map<string, CacheEntry<any>>> = {
    docs: new Map(),
    txs: new Map(),
    budget: new Map(),
    fiscal: new Map(),
    reconciliations: new Map(),
    meetings: new Map(),
    meetingFolders: new Map(),
    advances: new Map(),
    delegations: new Map(),
    sections: new Map(),
    transfers: new Map(),
    deposits: new Map(),
    grants: new Map(),
    compensations: new Map(),
    summaryCounters: new Map()
  };
  private readonly inFlightRequests = new Map<string, Promise<any>>();
  private readonly cacheGenerations = new WeakMap<Map<string, CacheEntry<any>>, number>();
  private readonly domainEpochs = new Map<string, number>();
  // Guards against DynamoDB GSI (`byYear`) eventual consistency returning pre-write document snapshots right after save/delete.
  private readonly recentlySavedDocuments = new Map<string, { doc: DocumentRecord; expiresAt: number }>();
  private readonly recentlyDeletedDocumentIds = new Map<string, number>();

  public getDomainEpoch(domain: string): number {
    return this.domainEpochs.get(domain) || 0;
  }

  private bumpEpoch(domains: string[], notifyPortal = true): void {
    for (const domain of domains) {
      this.domainEpochs.set(domain, (this.domainEpochs.get(domain) || 0) + 1);
    }
    if (notifyPortal) {
      this.portalContextsDirty$.next();
    }
  }
  public readonly portalContextsDirty$ = new Subject<void>();
  public readonly compensationsChanged$ = new Subject<void>();
  public readonly entityDeleted$ = new Subject<FinancesDeletedEntityEvent>();

  public notifyEntityDeleted(ev: FinancesDeletedEntityEvent): void {
    this.entityDeleted$.next(ev);
  }

  private getCacheGen(cache: Map<string, CacheEntry<any>>): number {
    return this.cacheGenerations.get(cache) || 0;
  }

  private bumpCacheGen(cache: Map<string, CacheEntry<any>>): void {
    this.cacheGenerations.set(cache, this.getCacheGen(cache) + 1);
  }

  private cloneBudget(budget: AnnualBudget): AnnualBudget {
    return new AnnualBudget(JSON.parse(JSON.stringify(budget)));
  }

  private clonePaginatedResponse<T>(res: PaginatedResponse<T>): PaginatedResponse<T> {
    return { ...res, items: [...res.items] };
  }

  private getCached<T>(cache: Map<string, CacheEntry<T>>, key: string): T | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  private setCached<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    value: T,
    expectedGen?: number
  ): void {
    if (expectedGen !== undefined && this.getCacheGen(cache) !== expectedGen) {
      return;
    }
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  private extractYearFromKey(key: string): number | null {
    const match = key.match(/:(\d{4}):/);
    return match ? parseInt(match[1], 10) : null;
  }

  private clearInFlightMatching(prefix: string, predicate?: (key: string) => boolean): void {
    for (const key of Array.from(this.inFlightRequests.keys())) {
      if (key.startsWith(prefix) && (!predicate || predicate(key))) {
        this.inFlightRequests.delete(key);
      }
    }
  }

  private clearCacheByYear(name: FinancesCacheName, year?: number): void {
    const cache = this.caches[name];
    const flightPrefix = `${name}:`;
    this.bumpCacheGen(cache);
    if (year === undefined || year === null) {
      cache.clear();
      this.clearInFlightMatching(flightPrefix);
      return;
    }
    const marker = `:${year}:`;
    for (const key of Array.from(cache.keys())) {
      if (key.includes(marker)) {
        cache.delete(key);
      }
    }
    this.clearInFlightMatching(flightPrefix, (key) => key.includes(marker));
  }

  private clearCacheFromYear(name: FinancesCacheName, minYear?: number): void {
    const cache = this.caches[name];
    const flightPrefix = `${name}:`;
    this.bumpCacheGen(cache);
    if (minYear === undefined || minYear === null) {
      cache.clear();
      this.clearInFlightMatching(flightPrefix);
      return;
    }
    const matches = (key: string): boolean => {
      const yr = this.extractYearFromKey(key);
      return yr === null || yr >= minYear;
    };
    for (const key of Array.from(cache.keys())) {
      if (matches(key)) {
        cache.delete(key);
      }
    }
    this.clearInFlightMatching(flightPrefix, matches);
  }

  private runDeduplicated<T>(
    flightKey: string,
    loader: () => Promise<T>,
    options?: { forceRefresh?: boolean }
  ): Promise<T> {
    if (!options?.forceRefresh) {
      const existing = this.inFlightRequests.get(flightKey);
      if (existing) return existing;
    }
    let promise!: Promise<T>;
    promise = loader().finally(() => {
      if (this.inFlightRequests.get(flightKey) === promise) {
        this.inFlightRequests.delete(flightKey);
      }
    });
    this.inFlightRequests.set(flightKey, promise);
    return promise;
  }

  private cloneDocument(doc: DocumentRecord): DocumentRecord {
    return new DocumentRecord(JSON.parse(JSON.stringify(doc)));
  }

  public mergeDocumentAttachmentUrls(target: DocumentRecord, fallbackSource?: DocumentRecord | null): DocumentRecord {
    if (!target.attachments?.length || !fallbackSource?.attachments?.length) {
      return target;
    }
    const fallbackByKey = new Map<string, { url?: string; ocrUrl?: string }>();
    for (const att of fallbackSource.attachments) {
      if (att?.s3Key) {
        fallbackByKey.set(att.s3Key, { url: att.url, ocrUrl: att.ocrUrl });
      }
    }
    for (const att of target.attachments) {
      if (!att?.s3Key) continue;
      const fb = fallbackByKey.get(att.s3Key);
      if (!fb) continue;
      if (!att.url && fb.url) att.url = fb.url;
      if (!att.ocrUrl && fb.ocrUrl) att.ocrUrl = fb.ocrUrl;
    }
    return target;
  }

  private pruneRecentDocumentMutations(): void {
    const now = Date.now();
    for (const [id, entry] of this.recentlySavedDocuments.entries()) {
      if (now > entry.expiresAt) {
        this.recentlySavedDocuments.delete(id);
      }
    }
    for (const [id, expiresAt] of this.recentlyDeletedDocumentIds.entries()) {
      if (now > expiresAt) {
        this.recentlyDeletedDocumentIds.delete(id);
      }
    }
  }

  private isTimestampOlder(candidateIso: string | undefined, referenceIso: string | undefined): boolean {
    const a = String(candidateIso || '').trim();
    const b = String(referenceIso || '').trim();
    if (!b) return false;
    if (!a) return true;
    const msA = Date.parse(a);
    const msB = Date.parse(b);
    if (Number.isFinite(msA) && Number.isFinite(msB)) {
      return msA < msB;
    }
    return a < b;
  }

  private recordSavedDocumentMutation(saved: DocumentRecord): void {
    if (!saved?.id) return;
    this.recentlyDeletedDocumentIds.delete(saved.id);
    this.recentlySavedDocuments.set(saved.id, {
      doc: this.cloneDocument(saved),
      expiresAt: Date.now() + RECENT_DOC_MUTATION_TTL_MS
    });
  }

  private reconcileFetchedDocument(doc: DocumentRecord): { doc: DocumentRecord; overridden: boolean } {
    if (!doc?.id) return { doc, overridden: false };
    const entry = this.recentlySavedDocuments.get(doc.id);
    if (!entry) return { doc, overridden: false };
    if (Date.now() > entry.expiresAt) {
      this.recentlySavedDocuments.delete(doc.id);
      return { doc, overridden: false };
    }
    if (!this.isTimestampOlder(doc.updatedAt, entry.doc.updatedAt)) {
      this.recentlySavedDocuments.delete(doc.id);
      return { doc, overridden: false };
    }
    const merged = this.mergeDocumentAttachmentUrls(this.cloneDocument(entry.doc), doc);
    return { doc: merged, overridden: true };
  }

  private reconcileFetchedDocumentList(
    items: DocumentRecord[],
    extraFilter?: DocumentsPageQuery['extra']
  ): { items: DocumentRecord[]; hadStaleRead: boolean } {
    this.pruneRecentDocumentMutations();
    if (this.recentlySavedDocuments.size === 0 && this.recentlyDeletedDocumentIds.size === 0) {
      return { items, hadStaleRead: false };
    }
    let hadStaleRead = false;
    const reconciled: DocumentRecord[] = [];
    for (const item of items) {
      if (item?.id && this.recentlyDeletedDocumentIds.has(item.id)) {
        hadStaleRead = true;
        continue;
      }
      const res = this.reconcileFetchedDocument(item);
      if (res.overridden) {
        hadStaleRead = true;
        if (extraFilter === 'NEEDS_CODING' && !isDocumentNeedingCoding(res.doc)) {
          continue;
        }
      }
      reconciled.push(res.doc);
    }
    return { items: reconciled, hadStaleRead };
  }

  private async fetchCached<T>(options: {
    cache: FinancesCacheName;
    key: string;
    fallbackFullKey?: string;
    flightKey?: string;
    skipLookup?: boolean;
    forceRefresh?: boolean;
    clone?: (value: T) => T;
    resolveStoreKey?: (value: T) => string;
    shouldCache?: (value: T) => boolean;
    loader: () => Promise<T>;
  }): Promise<T> {
    const cache = this.caches[options.cache];
    const clone = options.clone;
    if (!options.forceRefresh && !options.skipLookup) {
      const cached =
        (options.fallbackFullKey ? this.getCached<T>(cache, options.fallbackFullKey) : null) ||
        this.getCached<T>(cache, options.key);
      if (cached !== null) {
        return clone ? clone(cached) : cached;
      }
    }

    const startGen = this.getCacheGen(cache);
    const loaded = await this.runDeduplicated(
      options.flightKey || options.key,
      async () => {
        const value = await options.loader();
        if (!options.shouldCache || options.shouldCache(value)) {
          const storeKey = options.resolveStoreKey ? options.resolveStoreKey(value) : options.key;
          this.setCached(cache, storeKey, value, startGen);
        }
        return value;
      },
      { forceRefresh: options.forceRefresh }
    );
    return clone ? clone(loaded) : loaded;
  }

  private fetchCachedList<T>(options: {
    cache: FinancesCacheName;
    key: string;
    fallbackFullKey?: string;
    forceRefresh?: boolean;
    loader: () => Promise<T[]>;
  }): Promise<T[]> {
    return this.fetchCached<T[]>({
      ...options,
      clone: (list) => [...list]
    });
  }

  private forAdjacentYears(year: number | undefined, fn: (yr?: number) => void, extraYear?: number): void {
    if (year === undefined || year === null || isNaN(Number(year))) {
      fn(undefined);
      return;
    }
    const years = new Set<number>([year - 1, year, year + 1]);
    if (extraYear && !isNaN(Number(extraYear)) && extraYear > 1990) {
      years.add(extraYear - 1);
      years.add(extraYear);
      years.add(extraYear + 1);
    }
    for (const y of years) {
      if (y > 1990) fn(y);
    }
  }

  private invalidateAdjacentExecutionCaches(year?: number, extraYear?: number): void {
    this.forAdjacentYears(
      year,
      (y) => {
        this.invalidateDocumentsCache(y);
        this.invalidateTransactionsCache(y);
        this.invalidateFiscalReportsCache(y);
        this.invalidateAdvancesCache(y);
        this.invalidateDelegationsCache(y);
        this.invalidateBudgetsCache(y);
        this.invalidateMeetingsCache(y);
      },
      extraYear
    );
    const minSecYear =
      year !== undefined && !isNaN(Number(year))
        ? Math.min(year - 1, extraYear && !isNaN(Number(extraYear)) ? extraYear - 1 : year - 1)
        : undefined;
    this.invalidateSectionsCache(minSecYear);
  }

  private invalidateCodeRenameCaches(year?: number): void {
    this.forAdjacentYears(year, (y) => {
      this.invalidateMeetingsCache(y);
      this.invalidateBudgetsCache(y);
      this.invalidateDocumentsCache(y);
      this.invalidateTransactionsCache(y);
      this.invalidateDelegationsCache(y);
      this.invalidateTransfersCache(y);
      this.invalidateFiscalReportsCache(y);
    });
    this.invalidateSectionsCache(year !== undefined ? year - 1 : undefined);
  }

  public invalidateDocumentsCache(year?: number): void {
    this.clearCacheByYear('docs', year);
    this.clearCacheByYear('summaryCounters', year);
    this.clearCacheByYear('grants');
    this.bumpEpoch(['DOCUMENTS', 'SUMMARY', 'BUDGET', 'LINKS', 'SECTIONS', 'SUB_BUDGETS', 'ADVANCES', 'DELEGATIONS', 'TRANSACTIONS', 'GRANTS']);
  }

  public invalidateTransactionsCache(year?: number): void {
    this.clearCacheByYear('txs', year);
    this.clearCacheByYear('summaryCounters', year);
    this.clearCacheByYear('grants');
    this.bumpEpoch(['TRANSACTIONS', 'SUMMARY', 'BUDGET', 'LINKS', 'SECTIONS', 'SUB_BUDGETS', 'ADVANCES', 'DELEGATIONS', 'FISCAL', 'GRANTS']);
  }

  public invalidateBudgetsCache(year?: number): void {
    this.clearCacheByYear('budget', year);
    this.bumpEpoch(['BUDGET', 'LINKS', 'SUMMARY', 'SECTIONS', 'SUB_BUDGETS', 'ADVANCES', 'DELEGATIONS', 'INTERNAL', 'DEPOSITS']);
  }

  public invalidateFiscalReportsCache(year?: number): void {
    this.clearCacheByYear('fiscal', year);
    this.clearCacheByYear('summaryCounters', year);
    this.bumpEpoch(['FISCAL', 'SUMMARY', 'BUDGET', 'LINKS', 'SECTIONS', 'SUB_BUDGETS', 'TRANSACTIONS']);
  }

  public invalidateReconciliationsCache(year?: number): void {
    this.clearCacheByYear('reconciliations', year);
    this.bumpEpoch(['SUMMARY'], false);
  }

  public invalidateMeetingsCache(year?: number): void {
    this.clearCacheByYear('meetings', year);
    this.bumpEpoch(['SUB_BUDGETS', 'BUDGET', 'LINKS']);
  }

  public invalidateMeetingFoldersCache(year?: number): void {
    this.clearCacheByYear('meetingFolders', year);
    this.bumpEpoch(['SUB_BUDGETS'], false);
  }

  public invalidateAdvancesCache(year?: number): void {
    this.clearCacheByYear('advances', year);
    this.clearCacheByYear('summaryCounters', year);
    this.bumpEpoch(['ADVANCES', 'SUMMARY', 'DOCUMENTS', 'SUB_BUDGETS', 'BUDGET', 'LINKS', 'TRANSACTIONS']);
  }

  public invalidateDelegationsCache(year?: number): void {
    this.clearCacheByYear('delegations', year);
    this.clearCacheByYear('grants');
    this.bumpEpoch(['DELEGATIONS', 'SECTIONS', 'SUB_BUDGETS', 'BUDGET', 'LINKS', 'DOCUMENTS', 'TRANSACTIONS', 'GRANTS']);
  }

  public invalidateSectionsCache(year?: number): void {
    // Section balances chain across years (Y -> Y+1 -> ...), so clear year and all subsequent years.
    this.clearCacheFromYear('sections', year);
    this.bumpEpoch(['SECTIONS', 'BUDGET', 'LINKS']);
  }

  public invalidateTransfersCache(year?: number): void {
    this.clearCacheByYear('transfers', year);
    this.bumpEpoch(['INTERNAL', 'SECTIONS', 'SUB_BUDGETS', 'BUDGET', 'LINKS']);
  }

  public invalidateDepositsCache(year?: number): void {
    this.clearCacheByYear('deposits', year);
    this.bumpEpoch(['DEPOSITS', 'BUDGET', 'LINKS']);
  }

  public invalidateGrantsCache(year?: number): void {
    this.clearCacheByYear('grants', year);
    this.clearCacheByYear('docs', year);
    this.clearCacheByYear('delegations', year);
    this.clearCacheByYear('txs', year);
    this.bumpEpoch(['GRANTS', 'DOCUMENTS', 'DELEGATIONS', 'TRANSACTIONS', 'LINKS']);
  }

  public invalidateCompensationsCache(year?: number): void {
    this.clearCacheByYear('compensations', year);
    this.bumpEpoch(['DOCUMENTS', 'TRANSACTIONS', 'ADVANCES', 'SECTIONS', 'SUB_BUDGETS', 'BUDGET', 'LINKS', 'SUMMARY']);
  }

  public invalidateSummaryCountersCache(year?: number): void {
    this.clearCacheByYear('summaryCounters', year);
    this.bumpEpoch(['SUMMARY'], false);
  }

  public invalidateAllExecutionCaches(): void {
    this.clearCacheByYear('budget');
    this.clearCacheByYear('meetings');
    this.clearCacheFromYear('sections');
    this.clearCacheByYear('summaryCounters');
    this.bumpEpoch(['BUDGET', 'LINKS', 'SUB_BUDGETS', 'SECTIONS', 'SUMMARY']);
  }

  // ==========================================
  // 1. BUDGET ENDPOINTS
  // ==========================================

  public async getBudget(
    year: number,
    options?: { forceRefresh?: boolean; skipExecution?: boolean; asOfDate?: string }
  ): Promise<AnnualBudget> {
    const skipExecution = Boolean(options?.skipExecution);
    const asOfDate = options?.asOfDate ? options.asOfDate.substring(0, 10) : undefined;
    return this.fetchCached<AnnualBudget>({
      cache: 'budget',
      key: `budget:${year}:${skipExecution ? 'meta' : asOfDate ? `asof:${asOfDate}` : 'full'}`,
      fallbackFullKey: skipExecution ? `budget:${year}:full` : undefined,
      forceRefresh: options?.forceRefresh,
      clone: (b) => this.cloneBudget(b),
      loader: async () => {
        const params: Record<string, string> = {};
        if (skipExecution) params['skipExecution'] = 'true';
        if (!skipExecution && asOfDate) params['asOfDate'] = asOfDate;
        const raw = await this.api.getResource(
          ['budgets', year.toString()],
          Object.keys(params).length > 0 ? { params } : undefined
        );
        return new AnnualBudget(raw);
      }
    });
  }

  public async saveBudget(
    budget: AnnualBudget,
    codeRenames?: Array<{
      oldCode: string;
      newCode: string;
      codeType?: 'BUDGET_CODE' | 'OUT_OF_BUDGET_CODE';
      lineType?: 'REVENUE' | 'EXPENSE';
    }>,
    options?: { openingBalancesOnly?: boolean }
  ): Promise<AnnualBudget> {
    const path = budget?.year ? ['budgets', budget.year.toString()] : 'budgets';
    const body: any = {
      ...(budget as any),
      ...(codeRenames?.length ? { codeRenames } : {}),
      ...(options?.openingBalancesOnly ? { openingBalancesOnly: true } : {})
    };
    const raw = await this.api.putResource(path, { body });
    const saved = new AnnualBudget(raw);
    const yr = saved.year || budget?.year;
    if (codeRenames?.length) {
      this.invalidateCodeRenameCaches(yr);
      this.invalidateAdvancesCache(yr);
    } else {
      this.invalidateBudgetsCache(yr);
      this.invalidateSectionsCache(yr);
      this.invalidateMeetingsCache(yr);
      this.invalidateAdvancesCache(yr);
    }
    return saved;
  }

  public async getClosedYearAttachments(year: number): Promise<{
    year: number;
    isClosed: boolean;
    financialStatementAttachments: any[];
    resolutionAttachments: any[];
    auditArchiveAttachments: any[];
  }> {
    return await this.api.getResource(['financial-subledgers'], {
      params: { type: 'closed_year_attachments', year }
    });
  }

  public async addAmendment(year: number, amendment: BudgetAmendment): Promise<AnnualBudget> {
    const raw = await this.api.postResource(['budgets', year.toString(), 'amendments'], { body: amendment });
    const saved = new AnnualBudget(raw);
    this.invalidateBudgetsCache(saved.year || year);
    return saved;
  }

  public async saveAmendmentDraft(
    year: number,
    draft: BudgetAmendmentDraft,
    currentBudget?: AnnualBudget
  ): Promise<AnnualBudget> {
    if (currentBudget) {
      const payload = this.cloneBudget(currentBudget);
      payload.draftAmendment = draft;
      return this.saveBudget(payload);
    }
    const raw = await this.api.putResource(['budgets', year.toString(), 'amendment-draft'], { body: draft });
    const saved = new AnnualBudget(raw);
    this.invalidateBudgetsCache(saved.year || year);
    return saved;
  }

  public async discardAmendmentDraft(year: number, currentBudget?: AnnualBudget): Promise<AnnualBudget> {
    if (currentBudget) {
      const payload = this.cloneBudget(currentBudget);
      payload.draftAmendment = null;
      return this.saveBudget(payload);
    }
    const res = await this.api.deleteResource(['budgets', year.toString(), 'amendment-draft']);
    const saved = new AnnualBudget(res?.budget || res);
    this.invalidateBudgetsCache(saved.year || year);
    return saved;
  }

  public async adoptAmendment(
    year: number,
    amendment: BudgetAmendment,
    draftCategories?: DynamicBudgetCategory[]
  ): Promise<AnnualBudget> {
    const raw = await this.api.postResource(['budgets', year.toString(), 'amendments'], {
      body: { amendment, draftCategories }
    });
    const saved = new AnnualBudget(raw);
    this.invalidateBudgetsCache(saved.year || year);
    return saved;
  }

  public async exportBudget(year: number, options: BudgetExportOptions): Promise<any> {
    return await this.api.postResource(['budgets', year.toString(), 'export'], { body: options });
  }

  // ==========================================
  // 2. ACCOUNTING DOCUMENTS ENDPOINTS
  // ==========================================

  private async loadAllPages<T>(
    fetchPage: (page: number, pageSize: number) => Promise<{ items: T[]; totalPages: number }>,
    pageSize: number = 200
  ): Promise<T[]> {
    const fetchWithRetry = (page: number) =>
      retryAsync(() => fetchPage(page, pageSize), {
        attempts: 3,
        baseDelayMs: 300,
        shouldRetry: isTransientAsyncError
      });

    const first = await fetchWithRetry(1);
    const results: T[] = [...(first.items || [])];
    const totalPages = Math.max(1, Number(first.totalPages) || 1);
    if (totalPages <= 1) return results;

    const batchSize = 2;
    for (let start = 2; start <= totalPages; start += batchSize) {
      const pages: number[] = [];
      for (let p = start; p < start + batchSize && p <= totalPages; p++) {
        pages.push(p);
      }
      const batchRes = await Promise.all(pages.map((p) => fetchWithRetry(p)));
      for (const r of batchRes) {
        if (Array.isArray(r.items)) results.push(...r.items);
      }
    }
    return results;
  }

  public async getDocuments(
    year: number,
    options?: { skipSign?: boolean; forceRefresh?: boolean }
  ): Promise<DocumentRecord[]> {
    const skipSign = Boolean(options?.skipSign);
    let hadStaleRead = false;
    return this.fetchCached<DocumentRecord[]>({
      cache: 'docs',
      key: `docs:full:${year}:${skipSign ? 'nosign' : 'signed'}`,
      fallbackFullKey: skipSign ? `docs:full:${year}:signed` : undefined,
      forceRefresh: options?.forceRefresh,
      clone: (list) => [...list],
      shouldCache: () => !hadStaleRead,
      loader: async () => {
        hadStaleRead = false;
        try {
          const rawList: any[] = await this.api.getResource(
            ['accounting-documents', year.toString()],
            skipSign ? { params: { skipSign: 'true' } } : undefined
          );
          if (Array.isArray(rawList)) {
            const reconciled = this.reconcileFetchedDocumentList(rawList.map((item) => new DocumentRecord(item)));
            hadStaleRead = reconciled.hadStaleRead;
            return reconciled.items;
          }
        } catch (err) {
          console.warn(`[FinancesService] Bulk getDocuments(${year}) failed, falling back to paginated load`, err);
        }

        const pagedAll = await this.loadAllPages<DocumentRecord>(async (page, pageSize) => {
          const params: Record<string, string | number> = { page, pageSize };
          if (skipSign) params['skipSign'] = 'true';
          const raw = await this.api.getResource(['accounting-documents', year.toString()], { params });
          const items = Array.isArray(raw?.items)
            ? raw.items.map((item: any) => new DocumentRecord(item))
            : Array.isArray(raw)
            ? raw.map((item: any) => new DocumentRecord(item))
            : [];
          return { items, totalPages: Number(raw?.totalPages) || 1 };
        });
        const reconciled = this.reconcileFetchedDocumentList(pagedAll);
        hadStaleRead = reconciled.hadStaleRead;
        return reconciled.items;
      }
    });
  }

  public async exportDocuments(year: number, query: DocumentsPageQuery = {}): Promise<DocumentRecord[]> {
    const search = (query.search || '').trim();
    const params: Record<string, string | number | boolean> = {
      exportAll: '1',
      skipSign: 'true',
      type: query.type || 'ALL',
      status: query.status || 'ALL',
      extra: query.extra || 'ALL',
      currency: query.currency || 'ALL',
      sortOrder: query.sortOrder || 'desc'
    };
    if (query.flaggedOnly) params['flaggedOnly'] = '1';
    if (search) params['search'] = search;
    if (query.dateFrom?.trim()) params['dateFrom'] = query.dateFrom.trim();
    if (query.dateTo?.trim()) params['dateTo'] = query.dateTo.trim();
    const amountFrom = normalizeAmountFilterParam(query.amountFrom);
    const amountTo = normalizeAmountFilterParam(query.amountTo);
    if (amountFrom) params['amountFrom'] = amountFrom;
    if (amountTo) params['amountTo'] = amountTo;

    const rawList: any[] = await this.api.getResource(['accounting-documents', year.toString()], { params });
    return Array.isArray(rawList) ? rawList.map((item) => new DocumentRecord(item)) : [];
  }

  public async getDocumentsPage(
    year: number,
    query: DocumentsPageQuery = {},
    options?: { forceRefresh?: boolean }
  ): Promise<PaginatedResponse<DocumentRecord>> {
    const page = query.page || 1;
    const pageSize = query.pageSize || 25;
    const search = (query.search || '').trim();
    const type = query.type || 'ALL';
    const status = query.status || 'ALL';
    const extra = query.extra || 'ALL';
    const currency = query.currency || 'ALL';
    const flaggedOnly = Boolean(query.flaggedOnly);
    const dateFrom = (query.dateFrom || '').trim();
    const dateTo = (query.dateTo || '').trim();
    const amountFrom = normalizeAmountFilterParam(query.amountFrom);
    const amountTo = normalizeAmountFilterParam(query.amountTo);
    const sortOrder = query.sortOrder || 'desc';

    const params: Record<string, string | number | boolean> = {
      page,
      pageSize,
      type,
      status,
      extra,
      currency,
      sortOrder
    };
    if (flaggedOnly) params['flaggedOnly'] = '1';
    if (search) params['search'] = search;
    if (dateFrom) params['dateFrom'] = dateFrom;
    if (dateTo) params['dateTo'] = dateTo;
    if (amountFrom) params['amountFrom'] = amountFrom;
    if (amountTo) params['amountTo'] = amountTo;
    if (query.targetId) params['targetId'] = query.targetId;

    const cacheKey = `docs:page:${year}:${page}:${pageSize}:${type}:${status}:${extra}:${currency}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${amountFrom}:${amountTo}:${sortOrder}:${search}`;
    let hadStaleRead = false;
    return this.fetchCached<PaginatedResponse<DocumentRecord>>({
      cache: 'docs',
      key: cacheKey,
      flightKey: query.targetId ? `${cacheKey}:target:${query.targetId}` : cacheKey,
      skipLookup: Boolean(query.targetId),
      forceRefresh: options?.forceRefresh,
      clone: (res) => this.clonePaginatedResponse(res),
      resolveStoreKey: (res) =>
        `docs:page:${year}:${res.page}:${res.pageSize}:${type}:${status}:${extra}:${currency}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${amountFrom}:${amountTo}:${sortOrder}:${search}`,
      shouldCache: () => !hadStaleRead,
      loader: async () => {
        hadStaleRead = false;
        const raw = await this.api.getResource(['accounting-documents', year.toString()], { params });
        const rawItems = Array.isArray(raw?.items)
          ? raw.items.map((item: any) => new DocumentRecord(item))
          : Array.isArray(raw)
          ? raw.map((item: any) => new DocumentRecord(item))
          : [];
        const reconciled = this.reconcileFetchedDocumentList(rawItems, extra);
        hadStaleRead = reconciled.hadStaleRead;
        return {
          items: reconciled.items,
          total: typeof raw?.total === 'number' ? raw.total : reconciled.items.length,
          ...(typeof raw?.unfilteredTotal === 'number' ? { unfilteredTotal: raw.unfilteredTotal } : {}),
          page: typeof raw?.page === 'number' ? raw.page : page,
          pageSize: typeof raw?.pageSize === 'number' ? raw.pageSize : pageSize,
          totalPages: typeof raw?.totalPages === 'number' ? raw.totalPages : 1,
          ...(typeof raw?.targetPage === 'number' ? { targetPage: raw.targetPage } : {})
        };
      }
    });
  }

  public async getDocumentById(id: string, options?: { refreshXml?: boolean }): Promise<DocumentRecord> {
    const raw = await this.api.getResource(
      ['accounting-documents', id],
      options?.refreshXml ? { params: { refreshXml: '1' } } : undefined
    );
    this.pruneRecentDocumentMutations();
    return this.reconcileFetchedDocument(new DocumentRecord(raw)).doc;
  }

  public async saveDocument(doc: DocumentRecord): Promise<DocumentRecord> {
    const raw = await this.api.putResource('accounting-documents', { body: doc });
    const saved = new DocumentRecord(raw);
    this.recordSavedDocumentMutation(saved);
    const yr = saved.year || doc.year;
    const saleYearMatch = String(saved.saleDate || doc.saleDate || '').match(/^(\d{4})-/);
    const saleYear = saleYearMatch ? parseInt(saleYearMatch[1], 10) : undefined;
    const hasCompensations =
      (doc.linkedCompensations?.length || 0) > 0 || (saved.linkedCompensations?.length || 0) > 0;
    if (hasCompensations) {
      this.invalidateCompensationsCache();
    }
    if (
      hasCompensations ||
      (doc.documentRelations?.length || 0) > 0 ||
      (saved.correctionGroupMembers?.length || 0) > 1
    ) {
      this.invalidateAdjacentExecutionCaches();
    } else {
      this.invalidateAdjacentExecutionCaches(yr, saleYear);
    }
    return saved;
  }

  public async deleteDocument(id: string, year?: number): Promise<void> {
    await this.api.deleteResource(['accounting-documents', id]);
    this.recentlySavedDocuments.delete(id);
    this.recentlyDeletedDocumentIds.set(id, Date.now() + RECENT_DOC_MUTATION_TTL_MS);
    this.invalidateAdjacentExecutionCaches(year);
    this.entityDeleted$.next({ kind: 'DOCUMENT', id });
  }

  public async runAttachmentOcr(params: {
    docId?: string;
    inboxId?: string;
    fiscalReportId?: string;
    subledgerId?: string;
    s3Key: string;
    fileId?: string;
    fileName?: string;
    contentType?: string;
    forceRefresh?: boolean;
  }): Promise<DocumentOcrResult> {
    let result: DocumentOcrResult = await this.api.postResource(['accounting-documents', 'ocr'], { body: params });
    // Resume async multi-page PDF Textract job across <15s Lambda slices so API Gateway's 30s limit is never hit
    for (let attempt = 0; attempt < 12 && result?.inProgress && result?.jobId; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      result = await this.api.postResource(['accounting-documents', 'ocr'], {
        body: {
          ...params,
          jobId: result.jobId
        }
      });
    }
    if (result?.inProgress) {
      throw new Error('OCR processing timed out while waiting for Textract — please retry');
    }
    return result;
  }

  // ==========================================
  // 3. CASHFLOW TRANSACTIONS ENDPOINTS
  // ==========================================

  public async getTransactions(
    year: number,
    options?: { forceRefresh?: boolean; accountType?: 'ALL' | 'BANK' | 'CASH' }
  ): Promise<BankTransactionRecord[]> {
    const accountType = options?.accountType || 'ALL';
    return this.fetchCachedList<BankTransactionRecord>({
      cache: 'txs',
      key: `txs:full:${year}:${accountType.toLowerCase()}`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        try {
          const rawList: any[] = await this.api.getResource(
            ['cashflow-transactions', year.toString()],
            accountType !== 'ALL' ? { params: { accountType } } : undefined
          );
          if (Array.isArray(rawList)) {
            return rawList.map((item) => new BankTransactionRecord(item));
          }
        } catch (err) {
          console.warn(`[FinancesService] Bulk getTransactions(${year}) failed, falling back to paginated load`, err);
        }

        return this.loadAllPages<BankTransactionRecord>(async (page, pageSize) => {
          const raw = await this.api.getResource(['cashflow-transactions', year.toString()], {
            params: { page, pageSize, ...(accountType !== 'ALL' ? { accountType } : {}) }
          });
          const items = Array.isArray(raw?.items)
            ? raw.items.map((item: any) => new BankTransactionRecord(item))
            : Array.isArray(raw)
            ? raw.map((item: any) => new BankTransactionRecord(item))
            : [];
          return { items, totalPages: Number(raw?.totalPages) || 1 };
        });
      }
    });
  }

  public async exportTransactions(year: number, query: TransactionsPageQuery = {}): Promise<BankTransactionRecord[]> {
    const search = (query.search || '').trim();
    const params: Record<string, string | number | boolean> = {
      exportAll: '1',
      accountType: query.accountType || 'ALL',
      currency: query.currency || 'ALL',
      direction: query.direction || 'ALL',
      settlement: query.settlement || 'ALL',
      sortOrder: query.sortOrder || 'desc'
    };
    if (query.flaggedOnly) params['flaggedOnly'] = '1';
    if (search) params['search'] = search;
    if (query.dateFrom?.trim()) params['dateFrom'] = query.dateFrom.trim();
    if (query.dateTo?.trim()) params['dateTo'] = query.dateTo.trim();
    const amountFrom = normalizeAmountFilterParam(query.amountFrom);
    const amountTo = normalizeAmountFilterParam(query.amountTo);
    if (amountFrom) params['amountFrom'] = amountFrom;
    if (amountTo) params['amountTo'] = amountTo;

    const rawList: any[] = await this.api.getResource(['cashflow-transactions', year.toString()], { params });
    return Array.isArray(rawList) ? rawList.map((item) => new BankTransactionRecord(item)) : [];
  }

  public async getTransactionsPage(
    year: number,
    query: TransactionsPageQuery = {},
    options?: { forceRefresh?: boolean }
  ): Promise<PaginatedResponse<BankTransactionRecord>> {
    const page = query.page || 1;
    const pageSize = query.pageSize || 25;
    const search = (query.search || '').trim();
    const accountType = query.accountType || 'ALL';
    const currency = query.currency || 'ALL';
    const direction = query.direction || 'ALL';
    const settlement = query.settlement || 'ALL';
    const flaggedOnly = Boolean(query.flaggedOnly);
    const dateFrom = (query.dateFrom || '').trim();
    const dateTo = (query.dateTo || '').trim();
    const amountFrom = normalizeAmountFilterParam(query.amountFrom);
    const amountTo = normalizeAmountFilterParam(query.amountTo);
    const sortOrder = query.sortOrder || 'desc';

    const params: Record<string, string | number | boolean> = {
      page,
      pageSize,
      accountType,
      currency,
      direction,
      settlement,
      sortOrder
    };
    if (flaggedOnly) params['flaggedOnly'] = '1';
    if (search) params['search'] = search;
    if (dateFrom) params['dateFrom'] = dateFrom;
    if (dateTo) params['dateTo'] = dateTo;
    if (amountFrom) params['amountFrom'] = amountFrom;
    if (amountTo) params['amountTo'] = amountTo;
    if (query.targetId) params['targetId'] = query.targetId;

    const cacheKey = `txs:page:${year}:${accountType}:${page}:${pageSize}:${currency}:${direction}:${settlement}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${amountFrom}:${amountTo}:${sortOrder}:${search}`;
    return this.fetchCached<PaginatedResponse<BankTransactionRecord>>({
      cache: 'txs',
      key: cacheKey,
      flightKey: query.targetId ? `${cacheKey}:target:${query.targetId}` : cacheKey,
      skipLookup: Boolean(query.targetId),
      forceRefresh: options?.forceRefresh,
      clone: (res) => this.clonePaginatedResponse(res),
      resolveStoreKey: (res) =>
        `txs:page:${year}:${accountType}:${res.page}:${res.pageSize}:${currency}:${direction}:${settlement}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${amountFrom}:${amountTo}:${sortOrder}:${search}`,
      loader: async () => {
        const raw = await this.api.getResource(['cashflow-transactions', year.toString()], { params });
        const items = Array.isArray(raw?.items)
          ? raw.items.map((item: any) => new BankTransactionRecord(item))
          : Array.isArray(raw)
          ? raw.map((item: any) => new BankTransactionRecord(item))
          : [];
        return {
          items,
          total: typeof raw?.total === 'number' ? raw.total : items.length,
          ...(typeof raw?.unfilteredTotal === 'number' ? { unfilteredTotal: raw.unfilteredTotal } : {}),
          page: typeof raw?.page === 'number' ? raw.page : page,
          pageSize: typeof raw?.pageSize === 'number' ? raw.pageSize : pageSize,
          totalPages: typeof raw?.totalPages === 'number' ? raw.totalPages : 1,
          ...(typeof raw?.targetPage === 'number' ? { targetPage: raw.targetPage } : {})
        };
      }
    });
  }

  public async getTransactionById(id: string): Promise<BankTransactionRecord> {
    const raw = await this.api.getResource(['cashflow-transactions', id]);
    return new BankTransactionRecord(raw);
  }

  public async saveTransaction(tx: BankTransactionRecord): Promise<BankTransactionRecord> {
    const raw = await this.api.putResource('cashflow-transactions', { body: tx });
    const saved = new BankTransactionRecord(raw);
    const yr = saved.year || tx.year;
    this.invalidateTransactionsCache(yr);
    this.invalidateReconciliationsCache(yr);
    this.invalidateAdjacentExecutionCaches(yr);
    return saved;
  }

  public async deleteTransaction(id: string, year?: number): Promise<void> {
    await this.api.deleteResource(['cashflow-transactions', id]);
    this.invalidateTransactionsCache(year);
    this.invalidateReconciliationsCache(year);
    this.invalidateAdjacentExecutionCaches(year);
    this.entityDeleted$.next({ kind: 'TRANSACTION', id });
  }

  public async importTransactions(
    year: number,
    transactions: Partial<BankTransactionRecord>[]
  ): Promise<{ imported: number; duplicates: number; items: BankTransactionRecord[] }> {
    const res = await this.api.postResource(['cashflow-transactions', 'import'], {
      body: { year, transactions }
    });
    this.invalidateTransactionsCache(year);
    this.invalidateReconciliationsCache(year);
    this.forAdjacentYears(year, (y) => {
      this.invalidateBudgetsCache(y);
      this.invalidateMeetingsCache(y);
    });
    this.invalidateSectionsCache(year - 1);
    return {
      imported: res.imported || 0,
      duplicates: res.duplicates || 0,
      items: Array.isArray(res.items) ? res.items.map((x: any) => new BankTransactionRecord(x)) : []
    };
  }

  // ==========================================
  // 4. FISCAL REPORTS ENDPOINTS
  // ==========================================

  public async getFiscalReports(
    year: number,
    options?: { forceRefresh?: boolean; skipSign?: boolean }
  ): Promise<FiscalMonthlyReport[]> {
    const skipSign = Boolean(options?.skipSign);
    return this.fetchCachedList<FiscalMonthlyReport>({
      cache: 'fiscal',
      key: `fiscal:${year}:${skipSign ? 'nosign' : 'signed'}`,
      fallbackFullKey: skipSign ? `fiscal:${year}:signed` : undefined,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const rawList: any[] = await this.api.getResource(
          ['fiscal-reports', year.toString()],
          skipSign ? { params: { skipSign: 'true' } } : undefined
        );
        return Array.isArray(rawList) ? rawList.map((item) => new FiscalMonthlyReport(item)) : [];
      }
    });
  }

  public async saveFiscalReport(report: FiscalMonthlyReport): Promise<FiscalMonthlyReport> {
    const raw = await this.api.putResource('fiscal-reports', { body: report });
    const saved = new FiscalMonthlyReport(raw);
    const yr = saved.year || report.year;
    this.invalidateFiscalReportsCache(yr);
    this.forAdjacentYears(yr, (y) => {
      this.invalidateTransactionsCache(y);
    });
    this.invalidateBudgetsCache(yr);
    this.invalidateMeetingsCache(yr);
    this.invalidateSectionsCache(yr);
    return saved;
  }

  // ==========================================
  // 5. SUBLEDGER ENDPOINTS (Meetings, Advances, Delegations, Sections, Reconciliation, Transfers, Deposits)
  // ==========================================

  public async getReconciliations(
    year: number,
    options?: { forceRefresh?: boolean }
  ): Promise<MonthlyReconciliationRecord[]> {
    return this.fetchCachedList<MonthlyReconciliationRecord>({
      cache: 'reconciliations',
      key: `reconciliations:${year}:list`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const raw = await this.api.getResource(['financial-subledgers', 'reconciliation'], { params: { year } });
        const list = Array.isArray(raw) ? raw.map((x) => new MonthlyReconciliationRecord(x)) : [];
        return list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      }
    });
  }

  public async getSummaryCounters(
    year: number,
    options?: { forceRefresh?: boolean }
  ): Promise<SummaryCountersResponse> {
    return this.fetchCached<SummaryCountersResponse>({
      cache: 'summaryCounters',
      key: `summaryCounters:${year}:list`,
      forceRefresh: options?.forceRefresh,
      clone: (c) => ({ ...c, monthlyTxSummary: c.monthlyTxSummary.map((m) => ({ ...m })) }),
      loader: async () => {
        const raw = await this.api.getResource(['financial-subledgers', 'summary_counters'], { params: { year } });
        return {
          year: Number(raw?.year) || year,
          needsCodingDocsCount: Number(raw?.needsCodingDocsCount) || 0,
          overdueDocsCount: Number(raw?.overdueDocsCount) || 0,
          flaggedDocsCount: Number(raw?.flaggedDocsCount) || 0,
          unsettledTxCount: Number(raw?.unsettledTxCount) || 0,
          discrepancyTxCount: Number(raw?.discrepancyTxCount) || 0,
          flaggedTxCount: Number(raw?.flaggedTxCount) || 0,
          openAdvancesCount: Number(raw?.openAdvancesCount) || 0,
          lastImportedBookingDate: raw?.lastImportedBookingDate || null,
          monthlyTxSummary: Array.isArray(raw?.monthlyTxSummary) ? raw.monthlyTxSummary : []
        };
      }
    });
  }

  public async saveReconciliation(rec: MonthlyReconciliationRecord): Promise<MonthlyReconciliationRecord> {
    const body = {
      ...rec,
      subledgerType: 'reconciliation',
      id: rec.id || (rec.year ? `reconciliation_${rec.year}` : undefined)
    };
    const raw = await this.api.putResource('financial-subledgers', { body });
    const saved = new MonthlyReconciliationRecord(raw);
    this.invalidateReconciliationsCache(saved.year || rec.year);
    return saved;
  }

  public async getMeetings(
    year: number,
    options?: { forceRefresh?: boolean; skipExecution?: boolean }
  ): Promise<MeetingRecord[]> {
    const skipExecution = Boolean(options?.skipExecution);
    return this.fetchCachedList<MeetingRecord>({
      cache: 'meetings',
      key: `meetings:${year}:${skipExecution ? 'meta' : 'full'}`,
      fallbackFullKey: skipExecution ? `meetings:${year}:full` : undefined,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const params: Record<string, string | number> = { year };
        if (skipExecution) params['skipExecution'] = 'true';
        const raw = await this.api.getResource(['financial-subledgers', 'meetings'], { params });
        const list = Array.isArray(raw) ? raw.map((x) => new MeetingRecord(x)) : [];
        return list.sort((a, b) => {
          const oa = a.displayOrder !== undefined ? a.displayOrder : Number.MAX_SAFE_INTEGER;
          const ob = b.displayOrder !== undefined ? b.displayOrder : Number.MAX_SAFE_INTEGER;
          return oa - ob;
        });
      }
    });
  }

  public async saveMeeting(
    m: MeetingRecord,
    options?: { codeRenamed?: boolean }
  ): Promise<MeetingRecord> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'meetings', ...m } });
    const saved = new MeetingRecord(raw);
    const yr = saved.year || m.year;
    if (options?.codeRenamed) {
      this.invalidateCodeRenameCaches(yr);
    } else {
      this.invalidateMeetingsCache(yr);
      this.invalidateBudgetsCache(yr);
    }
    return saved;
  }

  public async getMeetingFolders(
    year: number,
    options?: { forceRefresh?: boolean }
  ): Promise<MeetingFolderRecord[]> {
    return this.fetchCachedList<MeetingFolderRecord>({
      cache: 'meetingFolders',
      key: `meetingFolders:${year}:list`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const raw = await this.api.getResource(['financial-subledgers', 'meeting_folders'], { params: { year } });
        const list = Array.isArray(raw) ? raw.map((x) => new MeetingFolderRecord(x)) : [];
        return list.sort((a, b) => {
          const oa = a.displayOrder !== undefined ? a.displayOrder : Number.MAX_SAFE_INTEGER;
          const ob = b.displayOrder !== undefined ? b.displayOrder : Number.MAX_SAFE_INTEGER;
          if (oa !== ob) return oa - ob;
          return (a.name || '').localeCompare(b.name || '', 'pl');
        });
      }
    });
  }

  public async saveMeetingFolder(f: MeetingFolderRecord): Promise<MeetingFolderRecord> {
    const raw = await this.api.putResource('financial-subledgers', {
      body: { subledgerType: 'meeting_folders', ...f }
    });
    const saved = new MeetingFolderRecord(raw);
    this.invalidateMeetingFoldersCache(saved.year || f.year);
    return saved;
  }

  public async getAdvances(
    year: number,
    options?: { forceRefresh?: boolean; summaryOnly?: boolean }
  ): Promise<AdvanceRecord[]> {
    const summaryOnly = Boolean(options?.summaryOnly);
    return this.fetchCachedList<AdvanceRecord>({
      cache: 'advances',
      key: `advances:${year}:${summaryOnly ? 'summary' : 'full'}`,
      fallbackFullKey: summaryOnly ? `advances:${year}:full` : undefined,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const params: Record<string, string | number> = { year };
        if (summaryOnly) params['summaryOnly'] = 'true';
        const raw = await this.api.getResource(['financial-subledgers', 'advances'], { params });
        return Array.isArray(raw) ? raw.map((x) => new AdvanceRecord(x)) : [];
      }
    });
  }

  public async saveAdvance(adv: AdvanceRecord): Promise<AdvanceRecord> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'advances', ...adv } });
    const saved = new AdvanceRecord(raw);
    const yr = saved.year || adv.year;
    this.invalidateAdjacentExecutionCaches(yr);
    return saved;
  }

  public async getMyAdvances(): Promise<AdvanceRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'my_advances']);
    return Array.isArray(raw) ? raw.map((x) => new AdvanceRecord(x)) : [];
  }

  public async getMyDelegations(): Promise<DelegationRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'my_delegations']);
    return Array.isArray(raw) ? raw.map((x) => new DelegationRecord(x)) : [];
  }

  public async getMyAdvanceById(advanceId: string): Promise<AdvanceRecord | null> {
    const raw = await this.api.getResource(['financial-subledgers', 'my_advances', encodeURIComponent(advanceId)]);
    return raw ? new AdvanceRecord(raw) : null;
  }

  public async submitMyAdvanceSettlement(payload: {
    advanceId: string;
    mode: 'DRAFT' | 'SUBMITTED';
    explanation?: string;
    items: Array<{
      id: string;
      description: string;
      amount: number;
      currency: 'PLN' | 'EUR';
      documentNumber?: string;
      documentDate?: string;
      attachments: Array<{
        fileId?: string;
        fileName: string;
        fileSize?: number;
        contentType?: string;
        s3Key: string;
        uploadedAt?: string;
      }>;
    }>;
    returnConfirmationAttachments: Array<{
      fileId?: string;
      fileName: string;
      fileSize?: number;
      contentType?: string;
      s3Key: string;
      uploadedAt?: string;
    }>;
  }): Promise<AdvanceRecord> {
    const raw = await this.api.postResource(['financial-subledgers', 'my_advances_settlement'], {
      body: { subledgerType: 'my_advances_settlement', ...payload }
    });
    const adv = new AdvanceRecord(raw);
    if (adv.year) {
      this.invalidateAdjacentExecutionCaches(adv.year);
    }
    return adv;
  }

  public async performAdvanceSettlementAction(payload: {
    advanceId: string;
    action: 'REQUEST' | 'REMIND' | 'REQUEST_CHANGES' | 'ACCEPT';
    dueDate?: string;
    managerMessage?: string;
    returnTransferTitle?: string;
    reviewerComment?: string;
    recipientEmail?: string;
    preferredLanguage?: 'pl' | 'en';
  }): Promise<AdvanceRecord & { emailSent?: boolean }> {
    const raw = await this.api.postResource(['financial-subledgers', 'advance_settlement_action'], {
      body: { subledgerType: 'advance_settlement_action', ...payload }
    });
    const adv = new AdvanceRecord(raw) as AdvanceRecord & { emailSent?: boolean };
    adv.emailSent = Boolean(raw?.emailSent);
    if (adv.year) {
      this.invalidateAdjacentExecutionCaches(adv.year);
    }
    return adv;
  }

  public async getDelegations(
    year: number,
    options?: { forceRefresh?: boolean; skipSign?: boolean }
  ): Promise<DelegationRecord[]> {
    const skipSign = Boolean(options?.skipSign);
    return this.fetchCachedList<DelegationRecord>({
      cache: 'delegations',
      key: `delegations:${year}:${skipSign ? 'nosign' : 'signed'}`,
      fallbackFullKey: skipSign ? `delegations:${year}:signed` : undefined,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const params: Record<string, string | number> = { year };
        if (skipSign) params['skipSign'] = 'true';
        const raw = await this.api.getResource(['financial-subledgers', 'delegations'], { params });
        return Array.isArray(raw) ? raw.map((x) => new DelegationRecord(x)) : [];
      }
    });
  }

  public async saveDelegation(del: DelegationRecord): Promise<DelegationRecord> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'delegations', ...del } });
    const saved = new DelegationRecord(raw);
    const yr = saved.year || del.year;
    this.invalidateAdjacentExecutionCaches(yr);
    return saved;
  }

  public async getSections(
    year: number,
    options?: { forceRefresh?: boolean; skipExecution?: boolean }
  ): Promise<SectionSubAccount[]> {
    const skipExecution = Boolean(options?.skipExecution);
    return this.fetchCachedList<SectionSubAccount>({
      cache: 'sections',
      key: `sections:${year}:${skipExecution ? 'meta' : 'full'}`,
      fallbackFullKey: skipExecution ? `sections:${year}:full` : undefined,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const params: Record<string, string | number> = { year };
        if (skipExecution) params['skipExecution'] = 'true';
        const raw = await this.api.getResource(['financial-subledgers', 'sections'], { params });
        const list = Array.isArray(raw) ? raw.map((x) => new SectionSubAccount(x)) : [];
        return list.sort((a, b) => {
          const nameA = (a.sectionName || a.sectionCode || '').trim();
          const nameB = (b.sectionName || b.sectionCode || '').trim();
          const cmp = nameA.localeCompare(nameB, 'pl', { numeric: true, sensitivity: 'base' });
          if (cmp !== 0) return cmp;
          return (a.sectionCode || '').localeCompare(b.sectionCode || '', 'pl', { numeric: true, sensitivity: 'base' });
        });
      }
    });
  }

  public async saveSection(
    sec: SectionSubAccount,
    options?: { codeRenamed?: boolean; effectiveYear?: number }
  ): Promise<SectionSubAccount> {
    const body: any = { subledgerType: 'sections', ...sec };
    if (options?.effectiveYear) {
      body.effectiveYear = options.effectiveYear;
    }
    const raw = await this.api.putResource('financial-subledgers', { body });
    const saved = new SectionSubAccount(raw);
    this.invalidateSectionsCache();
    if (options?.codeRenamed) {
      this.invalidateCodeRenameCaches();
    } else {
      this.invalidateBudgetsCache();
    }
    return saved;
  }

  public async getTransfers(
    year: number,
    options?: { forceRefresh?: boolean }
  ): Promise<InternalTransfer[]> {
    return this.fetchCachedList<InternalTransfer>({
      cache: 'transfers',
      key: `transfers:${year}:list`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const raw = await this.api.getResource(['financial-subledgers', 'transfers'], { params: { year } });
        return Array.isArray(raw) ? raw.map((x) => new InternalTransfer(x)) : [];
      }
    });
  }

  public async saveTransfer(t: InternalTransfer): Promise<InternalTransfer> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'transfers', ...t } });
    const saved = new InternalTransfer(raw);
    const yr = saved.year || t.year;
    this.invalidateTransfersCache(yr);
    this.invalidateSectionsCache(yr);
    this.invalidateMeetingsCache(yr);
    this.invalidateBudgetsCache(yr);
    return saved;
  }

  public async getDeposits(
    year: number,
    options?: { forceRefresh?: boolean }
  ): Promise<TermDeposit[]> {
    return this.fetchCachedList<TermDeposit>({
      cache: 'deposits',
      key: `deposits:${year}:list`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const raw = await this.api.getResource(['financial-subledgers', 'deposits'], { params: { year } });
        return Array.isArray(raw) ? raw.map((x) => new TermDeposit(x)) : [];
      }
    });
  }

  public async saveDeposit(d: TermDeposit): Promise<TermDeposit> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'deposits', ...d } });
    const saved = new TermDeposit(raw);
    // Deposits can span multiple calendar years between startDate and maturityDate
    this.invalidateDepositsCache();
    this.invalidateBudgetsCache();
    return saved;
  }

  public async getGrants(
    year?: number,
    options?: {
      includeAllYears?: boolean;
      skipExecution?: boolean;
      skipSign?: boolean;
      forceRefresh?: boolean;
    }
  ): Promise<GrantRecord[]> {
    const yr = year || new Date().getFullYear();
    const allFlag = options?.includeAllYears ? 1 : 0;
    const skipExecFlag = options?.skipExecution ? 1 : 0;
    const skipSignFlag = options?.skipSign ? 1 : 0;
    return this.fetchCachedList<GrantRecord>({
      cache: 'grants',
      key: `grants:${allFlag ? 'all' : yr}:${skipExecFlag}:${skipSignFlag}:list`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const params: Record<string, any> = {};
        if (!options?.includeAllYears && year) params['year'] = year;
        if (options?.includeAllYears) params['includeAllYears'] = 1;
        if (options?.skipExecution) params['skipExecution'] = 1;
        if (options?.skipSign) params['skipSign'] = 1;
        const raw = await this.api.getResource(['financial-subledgers', 'grants'], { params });
        return Array.isArray(raw) ? raw.map((x) => new GrantRecord(x)) : [];
      }
    });
  }

  public async getGrantById(id: string): Promise<GrantRecord> {
    const raw = await this.api.getResource(['financial-subledgers', 'grants', id]);
    return new GrantRecord(raw);
  }

  public async saveGrant(g: GrantRecord): Promise<GrantRecord> {
    const raw = await this.api.putResource('financial-subledgers', {
      body: { subledgerType: 'grants', ...g }
    });
    const saved = new GrantRecord(raw);
    this.invalidateGrantsCache();
    this.invalidateTransactionsCache();
    return saved;
  }

  public async assignGrantCost(params: {
    grantId: string;
    sourceKind: 'DOCUMENT' | 'DELEGATION';
    sourceId: string;
    allocationsForGrant: GrantCostAllocation[];
    grantEurExchangeRate?: number;
    grantEurExchangeDate?: string;
    manualGrantEurExchangeRate?: boolean;
  }): Promise<{ assignment: any; grant: GrantRecord | null }> {
    const res: any = await this.api.putResource('financial-subledgers', {
      body: {
        subledgerType: 'grant_cost_assignment',
        ...params
      }
    });
    this.invalidateGrantsCache();
    if (params.sourceKind === 'DOCUMENT') {
      this.invalidateDocumentsCache();
    } else {
      this.invalidateDelegationsCache();
    }
    return {
      assignment: res?.assignment,
      grant: res?.grant ? new GrantRecord(res.grant) : null
    };
  }

  public async getCompensations(
    year: number,
    options?: { forceRefresh?: boolean }
  ): Promise<DocumentCompensationRecord[]> {
    return this.fetchCachedList<DocumentCompensationRecord>({
      cache: 'compensations',
      key: `compensations:${year}:list`,
      forceRefresh: options?.forceRefresh,
      loader: async () => {
        const raw = await this.api.getResource(['financial-subledgers', 'compensations'], { params: { year } });
        return Array.isArray(raw) ? raw.map((x) => new DocumentCompensationRecord(x)) : [];
      }
    });
  }

  public async saveCompensation(comp: DocumentCompensationRecord): Promise<DocumentCompensationRecord> {
    const raw = await this.api.putResource('financial-subledgers', {
      body: { subledgerType: 'compensations', ...comp }
    });
    const saved = new DocumentCompensationRecord(raw);
    this.invalidateCompensationsCache();
    this.invalidateAdjacentExecutionCaches();
    this.compensationsChanged$.next();
    return saved;
  }

  public async deleteCompensation(id: string, _year?: number): Promise<void> {
    await this.deleteSubledgerItem('compensations', id);
  }

  public async deleteSubledgerItem(type: string, id: string): Promise<void> {
    await this.api.deleteResource(['financial-subledgers', type, id]);
    if (type === 'meetings') {
      this.invalidateMeetingsCache();
      this.invalidateBudgetsCache();
    } else if (type === 'meeting_folders') {
      this.invalidateMeetingFoldersCache();
      this.invalidateMeetingsCache();
    } else if (type === 'sections') {
      this.invalidateSectionsCache();
      this.invalidateBudgetsCache();
    } else if (type === 'transfers') {
      this.invalidateTransfersCache();
      this.invalidateSectionsCache();
      this.invalidateMeetingsCache();
      this.invalidateBudgetsCache();
    } else if (type === 'deposits') {
      this.invalidateDepositsCache();
      this.invalidateBudgetsCache();
    } else if (type === 'grants') {
      this.invalidateGrantsCache();
      this.invalidateTransactionsCache();
    } else if (type === 'reconciliation') {
      this.invalidateReconciliationsCache();
    } else if (type === 'delegations' || type === 'advances' || type === 'compensations') {
      if (type === 'compensations') this.invalidateCompensationsCache();
      this.invalidateAdjacentExecutionCaches();
      if (type === 'compensations') {
        this.compensationsChanged$.next();
      }
    }
    this.entityDeleted$.next({ kind: 'SUBLEDGER', id, subledgerType: type });
  }

  // ==========================================
  // 6. KSEF INTEGRATION ENDPOINTS
  // ==========================================

  public async getKsefStatus(): Promise<{
    credentials: {
      hasCertificate: boolean;
      hasPrivateKey: boolean;
      subjectIdentifierType: 'certificateSubject' | 'certificateFingerprint';
      certificateInfo?: {
        subject: string;
        issuer: string;
        validFrom: string;
        validTo: string;
        fingerprintSha256: string;
        serialNumber: string;
        keyType: 'rsa' | 'ec';
        isExpired: boolean;
      };
    };
    syncState: KsefSyncStateRecord;
    ksefConfig?: KsefModuleConfiguration;
  }> {
    return await this.api.getResource(['ksef', 'status']);
  }

  public async saveKsefConfig(ksefConfig: Partial<KsefModuleConfiguration>): Promise<{
    success: boolean;
    ksefConfig: KsefModuleConfiguration;
    updatedAt?: string;
  }> {
    return await this.api.putResource(['ksef', 'status'], { body: { ksefConfig } });
  }

  public async saveKsefCredentials(payload: {
    certificatePem: string;
    privateKeyPem: string;
    passphrase?: string;
    subjectIdentifierType?: 'certificateSubject' | 'certificateFingerprint';
  }): Promise<any> {
    return await this.api.putResource(['ksef', 'credentials'], { body: payload });
  }

  public async deleteKsefCredentials(): Promise<any> {
    return await this.api.deleteResource(['ksef', 'credentials']);
  }

  public async testKsefConnection(): Promise<{
    success: boolean;
    environment: string;
    nip: string;
    accessTokenValidUntil?: string;
  }> {
    return await this.api.postResource(['ksef', 'test'], { body: {} });
  }

  public async triggerKsefSync(options?: {
    fromDate?: string;
    toDate?: string;
    subjectTypes?: ('Subject1' | 'Subject2' | 'Subject3')[];
  }): Promise<{
    success: boolean;
    accepted?: boolean;
    started?: boolean;
    alreadyRunning?: boolean;
    runId?: string;
    syncState?: KsefSyncStateRecord;
    summary?: KsefSyncRunSummary;
  }> {
    // Use HttpClient directly because IDEAApiService only treats status === 200 as success
    // and rejects HTTP 202 Accepted returned by async /ksef/sync.
    const baseUrl = (this.api.baseURL || '').replace(/\/+$/, '');
    const url = `${baseUrl}/ksef/sync`;

    const headers: Record<string, string> = {};
    if (this.api.authToken) {
      headers['Authorization'] =
        typeof this.api.authToken === 'function' ? await this.api.authToken() : this.api.authToken;
    }
    if (this.api.apiKey) {
      headers['X-API-Key'] = this.api.apiKey;
    }

    let params = new HttpParams()
      .set('_v', this.api.appVersion || '?')
      .set('_p', this.platform.platforms().join(' '));
    if (this.api.appBundle) {
      params = params.set('_b', this.api.appBundle);
    }

    try {
      return await firstValueFrom(
        this.http.post<{
          success: boolean;
          accepted?: boolean;
          started?: boolean;
          alreadyRunning?: boolean;
          runId?: string;
          syncState?: KsefSyncStateRecord;
          summary?: KsefSyncRunSummary;
        }>(url, options || {}, { headers, params })
      );
    } catch (err: any) {
      if (err instanceof HttpErrorResponse) {
        const serverMessage =
          typeof err.error === 'object' && err.error !== null && typeof err.error.message === 'string'
            ? err.error.message
            : '';
        throw new Error(serverMessage);
      }
      throw err;
    }
  }

  public documentInboxUpdated$ = new BehaviorSubject<DocumentInboxItem[] | null>(null);
  private documentInboxCache: { data: DocumentInboxItem[]; expiresAt: number } | null = null;

  public async getDocumentInbox(options?: { forceRefresh?: boolean; skipSign?: boolean }): Promise<DocumentInboxItem[]> {
    const useCache = !options?.forceRefresh && !options?.skipSign;
    if (useCache && this.documentInboxCache && this.documentInboxCache.expiresAt > Date.now()) {
      return this.documentInboxCache.data;
    }
    const params: any = {};
    if (options?.skipSign) {
      params.skipSign = '1';
    }
    const rawList: any[] = await this.api.getResource(['document-inbox'], { params });
    const list = Array.isArray(rawList) ? rawList.map((x) => new DocumentInboxItem(x)) : [];
    if (!options?.skipSign) {
      this.documentInboxCache = { data: list, expiresAt: Date.now() + CACHE_TTL_MS };
      this.documentInboxUpdated$.next(list);
    }
    return list;
  }

  public async saveDocumentInboxItem(item: DocumentInboxItem): Promise<DocumentInboxItem> {
    const raw = item.id
      ? await this.api.putResource(['document-inbox', item.id], { body: item })
      : await this.api.postResource(['document-inbox'], { body: item });
    const saved = new DocumentInboxItem(raw);
    const current = this.documentInboxCache?.data || this.documentInboxUpdated$.value || [];
    const idx = current.findIndex((x) => x.id === saved.id);
    const nextList = idx >= 0
      ? current.map((x) => (x.id === saved.id ? saved : x))
      : [saved, ...current];
    this.documentInboxCache = { data: nextList, expiresAt: Date.now() + CACHE_TTL_MS };
    this.documentInboxUpdated$.next(nextList);
    return saved;
  }

  public async deleteDocumentInboxItem(id: string, options?: { deleteAttachment?: boolean }): Promise<void> {
    await this.api.deleteResource(
      ['document-inbox', id],
      options?.deleteAttachment ? { params: { deleteAttachment: 'true' } } : undefined
    );
    const current = this.documentInboxCache?.data || this.documentInboxUpdated$.value;
    if (current) {
      const nextList = current.filter((x) => x.id !== id);
      this.documentInboxCache = { data: nextList, expiresAt: Date.now() + CACHE_TTL_MS };
      this.documentInboxUpdated$.next(nextList);
    } else {
      this.documentInboxCache = null;
    }
    this.entityDeleted$.next({ kind: 'INBOX', id });
  }

  public async importSingleKsefInvoice(ksefNumber: string): Promise<{
    success: boolean;
    created: boolean;
    document: DocumentRecord;
  }> {
    const raw = await this.api.postResource(['ksef', 'invoice'], {
      body: { ksefNumber: (ksefNumber || '').trim() }
    });
    const document = new DocumentRecord(raw?.document || {});
    if (raw?.created || document.id) {
      const yr = document.year;
      const saleYearMatch = String(document.saleDate || '').match(/^(\d{4})-/);
      const saleYear = saleYearMatch ? parseInt(saleYearMatch[1], 10) : undefined;
      if ((document.documentRelations?.length || 0) > 0 || (document.correctionGroupMembers?.length || 0) > 1) {
        this.invalidateAdjacentExecutionCaches();
      } else {
        this.invalidateAdjacentExecutionCaches(yr, saleYear);
      }
    }
    return {
      success: Boolean(raw?.success),
      created: Boolean(raw?.created),
      document
    };
  }

  private async setEntityFlag(
    endpoint: 'accounting-documents' | 'cashflow-transactions',
    id: string,
    isFlagged: boolean,
    year?: number
  ): Promise<{ id: string; year?: number; isFlagged: boolean; updatedAt: string }> {
    const res = await this.api.patchResource([endpoint, encodeURIComponent(id)], {
      body: { action: 'SET_FLAG', isFlagged }
    });
    const resolvedYear = res?.year ?? year;
    // Flag toggles only affect the entity list and summary counters, never budget/section execution
    if (endpoint === 'accounting-documents') {
      this.clearCacheByYear('docs', resolvedYear);
      this.clearCacheByYear('summaryCounters', resolvedYear);
      this.bumpEpoch(['DOCUMENTS', 'SUMMARY'], false);
    } else {
      this.clearCacheByYear('txs', resolvedYear);
      this.clearCacheByYear('summaryCounters', resolvedYear);
      this.bumpEpoch(['TRANSACTIONS', 'SUMMARY'], false);
    }
    return {
      id: res?.id || id,
      year: resolvedYear,
      isFlagged: Boolean(res?.isFlagged ?? isFlagged),
      updatedAt: res?.updatedAt || new Date().toISOString()
    };
  }

  public async setDocumentFlag(
    id: string,
    isFlagged: boolean,
    year?: number
  ): Promise<{ id: string; year?: number; isFlagged: boolean; updatedAt: string }> {
    const result = await this.setEntityFlag('accounting-documents', id, isFlagged, year);
    const recent = this.recentlySavedDocuments.get(id);
    if (recent && !this.isTimestampOlder(result.updatedAt, recent.doc.updatedAt)) {
      recent.doc.isFlagged = result.isFlagged;
      recent.doc.updatedAt = result.updatedAt;
      recent.expiresAt = Date.now() + RECENT_DOC_MUTATION_TTL_MS;
    }
    return result;
  }

  public async setTransactionFlag(
    id: string,
    isFlagged: boolean,
    year?: number
  ): Promise<{ id: string; year?: number; isFlagged: boolean; updatedAt: string }> {
    return this.setEntityFlag('cashflow-transactions', id, isFlagged, year);
  }
}
