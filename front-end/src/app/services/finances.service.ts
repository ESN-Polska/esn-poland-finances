import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Platform } from '@ionic/angular';
import { IDEAApiService } from '@idea-ionic/common';
import { BehaviorSubject, firstValueFrom, Subject } from 'rxjs';
import { AnnualBudget, BudgetAmendment, BudgetAmendmentDraft, DynamicBudgetCategory } from '@models/annual-budget.model';
import { DocumentOcrResult, DocumentRecord } from '@models/accounting-document.model';
import { DocumentInboxItem } from '@models/document-inbox.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { KsefModuleConfiguration } from '@models/configurations.model';
import { FiscalMonthlyReport } from '@models/fiscal-report.model';
import {
  MonthlyReconciliationRecord,
  MeetingFolderRecord,
  MeetingRecord,
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  SectionSubAccount,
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
  sortOrder?: 'desc' | 'asc';
  targetId?: string;
}

export interface TransactionsPageQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  currency?: 'ALL' | 'PLN' | 'EUR';
  settlement?: 'ALL' | 'SETTLED' | 'UNSETTLED' | 'DISCREPANCY';
  flaggedOnly?: boolean;
  dateFrom?: string;
  dateTo?: string;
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
const MAX_CACHE_ENTRIES = 50;

@Injectable({ providedIn: 'root' })
export class FinancesService {
  private api = inject(IDEAApiService);
  private http = inject(HttpClient);
  private platform = inject(Platform);

  private readonly documentsCache = new Map<string, CacheEntry<any>>();
  private readonly transactionsCache = new Map<string, CacheEntry<any>>();
  private readonly budgetsCache = new Map<string, CacheEntry<AnnualBudget>>();
  private readonly meetingsCache = new Map<string, CacheEntry<MeetingRecord[]>>();
  private readonly sectionsCache = new Map<string, CacheEntry<SectionSubAccount[]>>();
  private readonly inFlightRequests = new Map<string, Promise<any>>();
  public readonly compensationsChanged$ = new Subject<void>();
  public readonly entityDeleted$ = new Subject<FinancesDeletedEntityEvent>();

  public notifyEntityDeleted(ev: FinancesDeletedEntityEvent): void {
    this.entityDeleted$.next(ev);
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

  private setCached<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  private clearCacheByYear(cache: Map<string, CacheEntry<any>>, year?: number): void {
    if (year === undefined || year === null) {
      cache.clear();
      return;
    }
    const marker = `:${year}:`;
    for (const key of Array.from(cache.keys())) {
      if (key.includes(marker)) {
        cache.delete(key);
      }
    }
  }

  private runDeduplicated<T>(flightKey: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.inFlightRequests.get(flightKey);
    if (existing) return existing;
    const promise = loader().finally(() => {
      this.inFlightRequests.delete(flightKey);
    });
    this.inFlightRequests.set(flightKey, promise);
    return promise;
  }

  public invalidateDocumentsCache(year?: number): void {
    this.clearCacheByYear(this.documentsCache, year);
  }

  public invalidateTransactionsCache(year?: number): void {
    this.clearCacheByYear(this.transactionsCache, year);
  }

  public invalidateBudgetsCache(year?: number): void {
    this.clearCacheByYear(this.budgetsCache, year);
  }

  public invalidateMeetingsCache(year?: number): void {
    this.clearCacheByYear(this.meetingsCache, year);
  }

  public invalidateSectionsCache(year?: number): void {
    this.clearCacheByYear(this.sectionsCache, year);
  }

  // ==========================================
  // 1. BUDGET ENDPOINTS
  // ==========================================

  public async getBudget(year: number, options?: { forceRefresh?: boolean }): Promise<AnnualBudget> {
    const cacheKey = `budget:${year}:full`;
    if (!options?.forceRefresh) {
      const cached = this.getCached<AnnualBudget>(this.budgetsCache, cacheKey);
      if (cached) return cached;
    }

    return this.runDeduplicated(cacheKey, async () => {
      const raw = await this.api.getResource(['budgets', year.toString()]);
      const budget = new AnnualBudget(raw);
      this.setCached(this.budgetsCache, cacheKey, budget);
      return budget;
    });
  }

  public async saveBudget(
    budget: AnnualBudget,
    codeRenames?: Array<{
      oldCode: string;
      newCode: string;
      codeType?: 'BUDGET_CODE' | 'OUT_OF_BUDGET_CODE';
      lineType?: 'REVENUE' | 'EXPENSE';
    }>
  ): Promise<AnnualBudget> {
    const path = budget?.year ? ['budgets', budget.year.toString()] : 'budgets';
    const body = codeRenames?.length ? { ...(budget as any), codeRenames } : budget;
    const raw = await this.api.putResource(path, { body });
    const saved = new AnnualBudget(raw);
    this.invalidateBudgetsCache(saved.year || budget?.year);
    return saved;
  }

  public async getClosedYearAttachments(year: number): Promise<{
    year: number;
    isClosed: boolean;
    financialStatementAttachments: any[];
    resolutionAttachments: any[];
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
      currentBudget.draftAmendment = draft;
      return this.saveBudget(currentBudget);
    }
    const raw = await this.api.putResource(['budgets', year.toString(), 'amendment-draft'], { body: draft });
    const saved = new AnnualBudget(raw);
    this.invalidateBudgetsCache(saved.year || year);
    return saved;
  }

  public async discardAmendmentDraft(year: number, currentBudget?: AnnualBudget): Promise<AnnualBudget> {
    if (currentBudget) {
      currentBudget.draftAmendment = null;
      return this.saveBudget(currentBudget);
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

  public async getDocuments(
    year: number,
    options?: { skipSign?: boolean; forceRefresh?: boolean }
  ): Promise<DocumentRecord[]> {
    const skipSign = Boolean(options?.skipSign);
    const cacheKey = `docs:full:${year}:${skipSign ? 'nosign' : 'signed'}`;
    if (!options?.forceRefresh) {
      const cached =
        this.getCached<DocumentRecord[]>(this.documentsCache, `docs:full:${year}:signed`) ||
        (skipSign ? this.getCached<DocumentRecord[]>(this.documentsCache, cacheKey) : null);
      if (cached) return cached;
    }

    return this.runDeduplicated(cacheKey, async () => {
      const params: Record<string, string | number | boolean> = {};
      if (skipSign) params['skipSign'] = 'true';
      const rawList: any[] = await this.api.getResource(
        ['accounting-documents', year.toString()],
        Object.keys(params).length ? { params } : undefined
      );
      const list = Array.isArray(rawList) ? rawList.map((item) => new DocumentRecord(item)) : [];
      this.setCached(this.documentsCache, cacheKey, list);
      return list;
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
    if (query.targetId) params['targetId'] = query.targetId;

    const cacheKey = `docs:page:${year}:${page}:${pageSize}:${type}:${status}:${extra}:${currency}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${sortOrder}:${search}`;
    if (!options?.forceRefresh && !query.targetId) {
      const cached = this.getCached<PaginatedResponse<DocumentRecord>>(this.documentsCache, cacheKey);
      if (cached) return cached;
    }

    const flightKey = query.targetId ? `${cacheKey}:target:${query.targetId}` : cacheKey;
    return this.runDeduplicated(flightKey, async () => {
      const raw = await this.api.getResource(['accounting-documents', year.toString()], { params });
      const items = Array.isArray(raw?.items)
        ? raw.items.map((item: any) => new DocumentRecord(item))
        : Array.isArray(raw)
        ? raw.map((item: any) => new DocumentRecord(item))
        : [];
      const res: PaginatedResponse<DocumentRecord> = {
        items,
        total: typeof raw?.total === 'number' ? raw.total : items.length,
        page: typeof raw?.page === 'number' ? raw.page : page,
        pageSize: typeof raw?.pageSize === 'number' ? raw.pageSize : pageSize,
        totalPages: typeof raw?.totalPages === 'number' ? raw.totalPages : 1,
        ...(typeof raw?.targetPage === 'number' ? { targetPage: raw.targetPage } : {})
      };
      const resolvedKey = `docs:page:${year}:${res.page}:${res.pageSize}:${type}:${status}:${extra}:${currency}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${sortOrder}:${search}`;
      this.setCached(this.documentsCache, resolvedKey, res);
      return res;
    });
  }

  public async getDocumentById(id: string, options?: { refreshXml?: boolean }): Promise<DocumentRecord> {
    const raw = await this.api.getResource(
      ['accounting-documents', id],
      options?.refreshXml ? { params: { refreshXml: '1' } } : undefined
    );
    return new DocumentRecord(raw);
  }

  public async saveDocument(doc: DocumentRecord): Promise<DocumentRecord> {
    const raw = await this.api.putResource('accounting-documents', { body: doc });
    const saved = new DocumentRecord(raw);
    if ((doc.documentRelations?.length || 0) > 0 || (saved.correctionGroupMembers?.length || 0) > 1) {
      this.invalidateDocumentsCache();
      this.invalidateTransactionsCache();
    } else {
      this.invalidateDocumentsCache(saved.year || doc.year);
      this.invalidateTransactionsCache(saved.year || doc.year);
    }
    this.invalidateSectionsCache(saved.year || doc.year);
    return saved;
  }

  public async deleteDocument(id: string, year?: number): Promise<void> {
    await this.api.deleteResource(['accounting-documents', id]);
    this.invalidateDocumentsCache(year);
    this.invalidateTransactionsCache(year);
    this.invalidateSectionsCache(year);
    this.entityDeleted$.next({ kind: 'DOCUMENT', id });
  }

  public async runAttachmentOcr(params: {
    docId?: string;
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
    options?: { forceRefresh?: boolean }
  ): Promise<BankTransactionRecord[]> {
    const cacheKey = `txs:full:${year}:all`;
    if (!options?.forceRefresh) {
      const cached = this.getCached<BankTransactionRecord[]>(this.transactionsCache, cacheKey);
      if (cached) return cached;
    }

    return this.runDeduplicated(cacheKey, async () => {
      const rawList: any[] = await this.api.getResource(['cashflow-transactions', year.toString()]);
      const list = Array.isArray(rawList) ? rawList.map((item) => new BankTransactionRecord(item)) : [];
      this.setCached(this.transactionsCache, cacheKey, list);
      return list;
    });
  }

  public async exportTransactions(year: number, query: TransactionsPageQuery = {}): Promise<BankTransactionRecord[]> {
    const search = (query.search || '').trim();
    const params: Record<string, string | number | boolean> = {
      exportAll: '1',
      currency: query.currency || 'ALL',
      settlement: query.settlement || 'ALL',
      sortOrder: query.sortOrder || 'desc'
    };
    if (query.flaggedOnly) params['flaggedOnly'] = '1';
    if (search) params['search'] = search;
    if (query.dateFrom?.trim()) params['dateFrom'] = query.dateFrom.trim();
    if (query.dateTo?.trim()) params['dateTo'] = query.dateTo.trim();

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
    const currency = query.currency || 'ALL';
    const settlement = query.settlement || 'ALL';
    const flaggedOnly = Boolean(query.flaggedOnly);
    const dateFrom = (query.dateFrom || '').trim();
    const dateTo = (query.dateTo || '').trim();
    const sortOrder = query.sortOrder || 'desc';

    const params: Record<string, string | number | boolean> = {
      page,
      pageSize,
      currency,
      settlement,
      sortOrder
    };
    if (flaggedOnly) params['flaggedOnly'] = '1';
    if (search) params['search'] = search;
    if (dateFrom) params['dateFrom'] = dateFrom;
    if (dateTo) params['dateTo'] = dateTo;
    if (query.targetId) params['targetId'] = query.targetId;

    const cacheKey = `txs:page:${year}:${page}:${pageSize}:${currency}:${settlement}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${sortOrder}:${search}`;
    if (!options?.forceRefresh && !query.targetId) {
      const cached = this.getCached<PaginatedResponse<BankTransactionRecord>>(this.transactionsCache, cacheKey);
      if (cached) return cached;
    }

    const flightKey = query.targetId ? `${cacheKey}:target:${query.targetId}` : cacheKey;
    return this.runDeduplicated(flightKey, async () => {
      const raw = await this.api.getResource(['cashflow-transactions', year.toString()], { params });
      const items = Array.isArray(raw?.items)
        ? raw.items.map((item: any) => new BankTransactionRecord(item))
        : Array.isArray(raw)
        ? raw.map((item: any) => new BankTransactionRecord(item))
        : [];
      const res: PaginatedResponse<BankTransactionRecord> = {
        items,
        total: typeof raw?.total === 'number' ? raw.total : items.length,
        page: typeof raw?.page === 'number' ? raw.page : page,
        pageSize: typeof raw?.pageSize === 'number' ? raw.pageSize : pageSize,
        totalPages: typeof raw?.totalPages === 'number' ? raw.totalPages : 1,
        ...(typeof raw?.targetPage === 'number' ? { targetPage: raw.targetPage } : {})
      };
      const resolvedKey = `txs:page:${year}:${res.page}:${res.pageSize}:${currency}:${settlement}:${flaggedOnly ? 1 : 0}:${dateFrom}:${dateTo}:${sortOrder}:${search}`;
      this.setCached(this.transactionsCache, resolvedKey, res);
      return res;
    });
  }

  public async getTransactionById(id: string): Promise<BankTransactionRecord> {
    const raw = await this.api.getResource(['cashflow-transactions', id]);
    return new BankTransactionRecord(raw);
  }

  public async saveTransaction(tx: BankTransactionRecord): Promise<BankTransactionRecord> {
    const raw = await this.api.putResource('cashflow-transactions', { body: tx });
    const saved = new BankTransactionRecord(raw);
    this.invalidateTransactionsCache(saved.year || tx.year);
    this.invalidateDocumentsCache(saved.year || tx.year);
    this.invalidateSectionsCache(saved.year || tx.year);
    return saved;
  }

  public async deleteTransaction(id: string, year?: number): Promise<void> {
    await this.api.deleteResource(['cashflow-transactions', id]);
    this.invalidateTransactionsCache(year);
    this.invalidateDocumentsCache(year);
    this.invalidateSectionsCache(year);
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
    return {
      imported: res.imported || 0,
      duplicates: res.duplicates || 0,
      items: Array.isArray(res.items) ? res.items.map((x: any) => new BankTransactionRecord(x)) : []
    };
  }

  // ==========================================
  // 4. FISCAL REPORTS ENDPOINTS
  // ==========================================

  public async getFiscalReports(year: number): Promise<FiscalMonthlyReport[]> {
    const rawList: any[] = await this.api.getResource(['fiscal-reports', year.toString()]);
    if (!Array.isArray(rawList)) return [];
    return rawList.map((item) => new FiscalMonthlyReport(item));
  }

  public async saveFiscalReport(report: FiscalMonthlyReport): Promise<FiscalMonthlyReport> {
    const raw = await this.api.putResource('fiscal-reports', { body: report });
    const saved = new FiscalMonthlyReport(raw);
    this.invalidateTransactionsCache(saved.year || report.year);
    return saved;
  }

  // ==========================================
  // 5. SUBLEDGER ENDPOINTS (Meetings, Advances, Delegations, Sections, Reconciliation, Transfers, Deposits)
  // ==========================================

  public async getReconciliations(year: number): Promise<MonthlyReconciliationRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'reconciliation'], { params: { year } });
    const list = Array.isArray(raw) ? raw.map((x) => new MonthlyReconciliationRecord(x)) : [];
    list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return list;
  }

  public async saveReconciliation(rec: MonthlyReconciliationRecord): Promise<MonthlyReconciliationRecord> {
    const body = {
      ...rec,
      subledgerType: 'reconciliation',
      id: rec.id || (rec.year ? `reconciliation_${rec.year}` : undefined)
    };
    const raw = await this.api.putResource('financial-subledgers', { body });
    return new MonthlyReconciliationRecord(raw);
  }

  public async getMeetings(year: number, options?: { forceRefresh?: boolean }): Promise<MeetingRecord[]> {
    const cacheKey = `meetings:${year}:list`;
    if (!options?.forceRefresh) {
      const cached = this.getCached<MeetingRecord[]>(this.meetingsCache, cacheKey);
      if (cached) return [...cached];
    }

    return this.runDeduplicated(cacheKey, async () => {
      const raw = await this.api.getResource(['financial-subledgers', 'meetings'], { params: { year } });
      const list = Array.isArray(raw) ? raw.map((x) => new MeetingRecord(x)) : [];
      const sorted = list.sort((a, b) => {
        const oa = a.displayOrder !== undefined ? a.displayOrder : Number.MAX_SAFE_INTEGER;
        const ob = b.displayOrder !== undefined ? b.displayOrder : Number.MAX_SAFE_INTEGER;
        return oa - ob;
      });
      this.setCached(this.meetingsCache, cacheKey, sorted);
      return [...sorted];
    });
  }

  public async saveMeeting(m: MeetingRecord): Promise<MeetingRecord> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'meetings', ...m } });
    const saved = new MeetingRecord(raw);
    this.invalidateMeetingsCache(saved.year || m.year);
    return saved;
  }

  public async getMeetingFolders(year: number): Promise<MeetingFolderRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'meeting_folders'], { params: { year } });
    const list = Array.isArray(raw) ? raw.map((x) => new MeetingFolderRecord(x)) : [];
    return list.sort((a, b) => {
      const oa = a.displayOrder !== undefined ? a.displayOrder : Number.MAX_SAFE_INTEGER;
      const ob = b.displayOrder !== undefined ? b.displayOrder : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return (a.name || '').localeCompare(b.name || '', 'pl');
    });
  }

  public async saveMeetingFolder(f: MeetingFolderRecord): Promise<MeetingFolderRecord> {
    const raw = await this.api.putResource('financial-subledgers', {
      body: { subledgerType: 'meeting_folders', ...f }
    });
    return new MeetingFolderRecord(raw);
  }

  public async getAdvances(year: number): Promise<AdvanceRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'advances'], { params: { year } });
    return Array.isArray(raw) ? raw.map((x) => new AdvanceRecord(x)) : [];
  }

  public async saveAdvance(adv: AdvanceRecord): Promise<AdvanceRecord> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'advances', ...adv } });
    const saved = new AdvanceRecord(raw);
    this.invalidateTransactionsCache(saved.year || adv.year);
    return saved;
  }

  public async getDelegations(year: number): Promise<DelegationRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'delegations'], { params: { year } });
    return Array.isArray(raw) ? raw.map((x) => new DelegationRecord(x)) : [];
  }

  public async saveDelegation(del: DelegationRecord): Promise<DelegationRecord> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'delegations', ...del } });
    const saved = new DelegationRecord(raw);
    this.invalidateDocumentsCache(saved.year || del.year);
    this.invalidateTransactionsCache(saved.year || del.year);
    return saved;
  }

  public async getSections(year: number, options?: { forceRefresh?: boolean }): Promise<SectionSubAccount[]> {
    const cacheKey = `sections:${year}:list`;
    if (!options?.forceRefresh) {
      const cached = this.getCached<SectionSubAccount[]>(this.sectionsCache, cacheKey);
      if (cached) return [...cached];
    }

    return this.runDeduplicated(cacheKey, async () => {
      const raw = await this.api.getResource(['financial-subledgers', 'sections'], { params: { year } });
      const list = Array.isArray(raw) ? raw.map((x) => new SectionSubAccount(x)) : [];
      const sorted = list.sort((a, b) => {
        const nameA = (a.sectionName || a.sectionCode || '').trim();
        const nameB = (b.sectionName || b.sectionCode || '').trim();
        const cmp = nameA.localeCompare(nameB, 'pl', { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp;
        return (a.sectionCode || '').localeCompare(b.sectionCode || '', 'pl', { numeric: true, sensitivity: 'base' });
      });
      this.setCached(this.sectionsCache, cacheKey, sorted);
      return [...sorted];
    });
  }

  public async saveSection(sec: SectionSubAccount): Promise<SectionSubAccount> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'sections', ...sec } });
    const saved = new SectionSubAccount(raw);
    this.invalidateSectionsCache(saved.year || sec.year);
    return saved;
  }

  public async getTransfers(year: number): Promise<InternalTransfer[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'transfers'], { params: { year } });
    return Array.isArray(raw) ? raw.map((x) => new InternalTransfer(x)) : [];
  }

  public async saveTransfer(t: InternalTransfer): Promise<InternalTransfer> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'transfers', ...t } });
    const saved = new InternalTransfer(raw);
    this.invalidateSectionsCache(saved.year || t.year);
    return saved;
  }

  public async getDeposits(year: number): Promise<TermDeposit[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'deposits'], { params: { year } });
    return Array.isArray(raw) ? raw.map((x) => new TermDeposit(x)) : [];
  }

  public async saveDeposit(d: TermDeposit): Promise<TermDeposit> {
    const raw = await this.api.putResource('financial-subledgers', { body: { subledgerType: 'deposits', ...d } });
    return new TermDeposit(raw);
  }

  public async getCompensations(year: number): Promise<DocumentCompensationRecord[]> {
    const raw = await this.api.getResource(['financial-subledgers', 'compensations'], { params: { year } });
    return Array.isArray(raw) ? raw.map((x) => new DocumentCompensationRecord(x)) : [];
  }

  public async saveCompensation(comp: DocumentCompensationRecord): Promise<DocumentCompensationRecord> {
    const raw = await this.api.putResource('financial-subledgers', {
      body: { subledgerType: 'compensations', ...comp }
    });
    const saved = new DocumentCompensationRecord(raw);
    this.invalidateDocumentsCache();
    this.invalidateTransactionsCache();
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
    } else if (type === 'sections') {
      this.invalidateSectionsCache();
    } else if (type === 'transfers') {
      this.invalidateSectionsCache();
    } else if (type === 'delegations' || type === 'advances' || type === 'compensations') {
      this.invalidateDocumentsCache();
      this.invalidateTransactionsCache();
      this.invalidateSectionsCache();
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
    return {
      success: Boolean(raw?.success),
      created: Boolean(raw?.created),
      document: new DocumentRecord(raw?.document || {})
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
    if (endpoint === 'accounting-documents') {
      this.invalidateDocumentsCache(resolvedYear);
    } else {
      this.invalidateTransactionsCache(resolvedYear);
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
    return this.setEntityFlag('accounting-documents', id, isFlagged, year);
  }

  public async setTransactionFlag(
    id: string,
    isFlagged: boolean,
    year?: number
  ): Promise<{ id: string; year?: number; isFlagged: boolean; updatedAt: string }> {
    return this.setEntityFlag('cashflow-transactions', id, isFlagged, year);
  }
}
