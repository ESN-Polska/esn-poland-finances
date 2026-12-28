import { Injectable } from '@angular/core';
import { Storage } from '@ionic/storage-angular';
import { BehaviorSubject, combineLatest, Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { IDEAApiService } from '@idea-ionic/common';
import {
  AttachmentFile,
  FinancialRequest,
  FinancialRequestType,
  InvoiceDocumentItem,
  RequestStatus
} from '@models/financial-request.model';
import {
  AppPermission,
  CsvExportSettings,
  DEFAULT_CSV_EXPORT_SETTINGS,
  BankExportSettings,
  DEFAULT_BANK_EXPORT_SETTINGS,
  FieldPresetLabelEntry,
  matchesLocalizedPresetLabel,
  resolveAllPresetEntries,
  resolvePresetDisplayText
} from '@models/configurations.model';
import { User } from '@models/user.model';
import {
  ALL_REQUESTS_STORAGE_KEY,
  AppService,
  REQUESTS_STORAGE_KEY,
  SEQUENCE_STORAGE_KEY
} from '../app.service';
import { parseLocaleNumber } from '../utils/number-utils';

export interface PendingManageRequestsFilter {
  status?: 'ALL' | 'ACTION_REQUIRED' | RequestStatus;
  year?: string;
  resetOtherFilters?: boolean;
}

export interface ActionRequiredSummary {
  totalCount: number;
  submittedCount: number;
  inReviewCount: number;
  reviewCount: number;
  approvedCount: number;
  oldestWaitingDate: string | null;
  oldestWaitingDays: number | null;
  hasItemsFromOtherYears: boolean;
  topItems: FinancialRequest[];
}

export const EMPTY_ACTION_REQUIRED_SUMMARY: ActionRequiredSummary = {
  totalCount: 0,
  submittedCount: 0,
  inReviewCount: 0,
  reviewCount: 0,
  approvedCount: 0,
  oldestWaitingDate: null,
  oldestWaitingDays: null,
  hasItemsFromOtherYears: false,
  topItems: []
};

export interface BankExportLinkedNumbers {
  advancesByRequestId?: Record<string, string>;
  delegationsByRequestId?: Record<string, string>;
}

export interface BankTransactionItem {
  id: string;
  requestId: string;
  displayId: string;
  requestType: FinancialRequestType;
  invoiceIndex?: number;
  invoiceNumber?: string;
  ksefNumber?: string;
  advanceNumber?: string;
  delegationNumber?: string;
  recipientName: string;
  recipientAccount: string;
  cleanRecipientAccount: string;
  recipientAddress: string;
  recipientNip?: string;
  amount: number;
  currency: string;
  title: string;
  isDomestic: boolean;
  isDomesticPln: boolean;
  recipientSwift?: string;
  status: RequestStatus;
  originalRequest: FinancialRequest;
}

export function transliteratePolishToAscii(str: string | null | undefined): string {
  if (!str) return '';
  const mapping: { [key: string]: string } = {
    'ą': 'a', 'Ą': 'A',
    'ć': 'c', 'Ć': 'C',
    'ę': 'e', 'Ę': 'E',
    'ł': 'l', 'Ł': 'L',
    'ń': 'n', 'Ń': 'N',
    'ó': 'o', 'Ó': 'O',
    'ś': 's', 'Ś': 'S',
    'ź': 'z', 'Ź': 'Z',
    'ż': 'z', 'Ż': 'Z'
  };
  let res = str.replace(/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/g, m => mapping[m] || m);
  res = res.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return res;
}

export function cleanPolishBankAccount(account: string | null | undefined): string {
  if (!account) return '';
  let acc = account.trim().replace(/\s+/g, '').replace(/-/g, '');
  if (acc.toUpperCase().startsWith('PL')) {
    acc = acc.substring(2);
  }
  return acc;
}

export function isDomesticAccount(account: string | null | undefined, swiftBic?: string | null): boolean {
  if (swiftBic && swiftBic.trim().length > 0) return false;
  if (!account) return false;
  const raw = account.trim().replace(/\s+/g, '').replace(/-/g, '');
  if (/^[A-Za-z]{2}/.test(raw) && !raw.toUpperCase().startsWith('PL')) {
    return false;
  }
  const clean = cleanPolishBankAccount(raw);
  return /^[0-9]{26}$/.test(clean);
}

export function isDomesticPlnAccount(account: string | null | undefined, currency?: string, swiftBic?: string | null): boolean {
  if (currency && currency !== 'PLN') return false;
  return isDomesticAccount(account, swiftBic);
}

/**
 * Sorts bank transaction items oldest first (lowest request number on top)
 */
export function compareTransactionsOldestFirst(a: BankTransactionItem, b: BankTransactionItem): number {
  const reqA = a.originalRequest;
  const reqB = b.originalRequest;

  // 1. Year ascending (older year on top, e.g. 2025 before 2026)
  const yearA = reqA?.year || (reqA?.createdAt ? new Date(reqA.createdAt).getFullYear() : 0);
  const yearB = reqB?.year || (reqB?.createdAt ? new Date(reqB.createdAt).getFullYear() : 0);
  if (yearA !== yearB && yearA > 0 && yearB > 0) {
    return yearA - yearB;
  }

  // Helper to extract sequence number from "25/2026"
  const parseSeq = (id?: string): number | null => {
    if (!id) return null;
    const parts = id.split('/');
    const n = parseInt(parts[0], 10);
    return isNaN(n) ? null : n;
  };

  // 2. Sequence number ascending (lowest request number on top, e.g. 1/2026 before 25/2026)
  const seqA = typeof reqA?.sequenceNumber === 'number' ? reqA.sequenceNumber : parseSeq(a.displayId || a.requestId);
  const seqB = typeof reqB?.sequenceNumber === 'number' ? reqB.sequenceNumber : parseSeq(b.displayId || b.requestId);
  if (seqA !== null && seqB !== null && seqA !== seqB) {
    return seqA - seqB;
  }

  // 3. Creation timestamp ascending (oldest date on top)
  const timeA = reqA?.createdAt ? new Date(reqA.createdAt).getTime() : 0;
  const timeB = reqB?.createdAt ? new Date(reqB.createdAt).getTime() : 0;
  if (timeA !== timeB && timeA > 0 && timeB > 0) {
    return timeA - timeB;
  }

  // 4. If same request, sort by invoiceIndex ascending
  const idxA = a.invoiceIndex ?? 0;
  const idxB = b.invoiceIndex ?? 0;
  if (idxA !== idxB) {
    return idxA - idxB;
  }

  return (a.id || '').localeCompare(b.id || '');
}

export function formatBankTransferTitle(
  template: string,
  context: {
    invoiceNumber?: string;
    invoiceNumbers?: string[];
    ksefNumber?: string;
    advanceNumber?: string;
    delegationNumber?: string;
    placeholderTag?: string;
    requestType?: FinancialRequestType;
    displayId?: string;
    requestId?: string;
    applicantName?: string;
    year?: string | number;
  }
): string {
  if (!template) return '';
  const yearStr = String(context.year || new Date().getFullYear());
  const singleInv = context.invoiceNumber || (context.invoiceNumbers && context.invoiceNumbers.length > 0 ? context.invoiceNumbers[0] : '');
  const multiInvs = context.invoiceNumbers && context.invoiceNumbers.length > 0 ? context.invoiceNumbers.join(', ') : singleInv;
  const tag = context.placeholderTag !== undefined ? context.placeholderTag.trim() : 'XX';
  const advNum = (context.advanceNumber || '').trim();
  const delNum = (context.delegationNumber || '').trim();
  const hasYearInTemplate = template.includes('{year}');
  const missingNumFallback = tag ? (hasYearInTemplate ? tag : `${tag}/${yearStr}`) : '';

  const applyReplacements = (tmpl: string, invList: string): string => {
    let out = tmpl
      .replace(/{invoiceNumber}/g, singleInv || '—')
      .replace(/{invoiceNumbers}/g, invList || '—')
      .replace(/{ksefNumber}/g, context.ksefNumber || '')
      .replace(/{advanceNumber}/g, advNum || missingNumFallback)
      .replace(/{delegationNumber}/g, delNum || missingNumFallback)
      .replace(/{displayId}/g, context.displayId || '')
      .replace(/{requestId}/g, context.requestId || '')
      .replace(/{applicantName}/g, context.applicantName || '')
      .replace(/{year}/g, yearStr);

    // Legacy templates saved with e.g. "XX/{year}" or "XX" (without explicit placeholders)
    const linkedNum =
      context.requestType === 'ADVANCE_PAYMENT' && !tmpl.includes('{advanceNumber}')
        ? advNum
        : context.requestType === 'DELEGATION_SETTLEMENT' && !tmpl.includes('{delegationNumber}')
          ? delNum
          : '';
    if (linkedNum && tag) {
      const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedYear = yearStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const withYearRe = new RegExp(`(^|[^\\w])${escapedTag}/${escapedYear}(?=$|[^\\w])`);
      if (withYearRe.test(out)) {
        out = out.replace(withYearRe, `$1${linkedNum}`);
      } else {
        const standaloneRe = new RegExp(`(^|[^\\w])${escapedTag}(?=$|[^\\w])`);
        if (standaloneRe.test(out)) {
          out = out.replace(standaloneRe, `$1${linkedNum}`);
        }
      }
    }
    return out;
  };

  let title = applyReplacements(template, multiInvs);

  if (title.length > 140 && context.invoiceNumbers && context.invoiceNumbers.length > 1) {
    let currentInvs = [...context.invoiceNumbers];
    while (currentInvs.length > 1 && title.length > 140) {
      currentInvs.pop();
      const shortened = currentInvs.join(', ') + '...';
      title = applyReplacements(template, shortened);
    }
  }

  return title.substring(0, 140).trim();
}

@Injectable({
  providedIn: 'root'
})
export class RequestsService {
  private _storage: Storage | null = null;
  private lastObservedUserId: string | null = null;
  private requestsSubject = new BehaviorSubject<FinancialRequest[]>([]);
  public requests$: Observable<FinancialRequest[]> = this.requestsSubject.asObservable();

  private allRequestsSubject = new BehaviorSubject<FinancialRequest[]>([]);
  public allRequests$: Observable<FinancialRequest[]> = this.allRequestsSubject.asObservable();
  private lastAllRequestsLoadedAt = 0;
  private allRequestsInFlight: Promise<FinancialRequest[]> | null = null;
  private pendingManageFilter: PendingManageRequestsFilter | null = null;

  public readonly actionRequiredSummary$: Observable<ActionRequiredSummary> = combineLatest([
    this.allRequests$,
    this.appService.user$
  ]).pipe(map(([requests, user]) => this.computeActionRequiredSummary(requests, user)));

  constructor(
    private storage: Storage,
    private api: IDEAApiService,
    private appService: AppService
  ) {
    this.appService.user$.subscribe((user) => {
      const nextUserId = user?.userId ? user.userId.toLowerCase() : null;
      if (!nextUserId || (this.lastObservedUserId && this.lastObservedUserId !== nextUserId)) {
        this.requestsSubject.next([]);
        this.clearAllRequestsState();
      }
      this.lastObservedUserId = nextUserId;
    });
  }

  private isRequestNotFoundError(err: any): boolean {
    const status = err?.status ?? err?.statusCode;
    const msg = String(err?.error?.message || err?.error?.error || err?.message || '').toLowerCase();
    return status === 404 || msg.includes('not found');
  }

  private isAuthError(err: any): boolean {
    const status = err?.status ?? err?.statusCode;
    const msg = String(err?.error?.message || err?.error?.error || err?.message || '').toLowerCase();
    return status === 401 || status === 403 || msg.includes('access denied');
  }

  private extractApiErrorMessage(err: any): string {
    return (
      err?.error?.message ||
      err?.error?.error ||
      err?.message ||
      err?.statusText ||
      (typeof err === 'string' ? err : 'Błąd połączenia z serwerem')
    );
  }

  public setPendingManageFilter(filter: PendingManageRequestsFilter | null): void {
    this.pendingManageFilter = filter ? { ...filter } : null;
  }

  public consumePendingManageFilter(): PendingManageRequestsFilter | null {
    const filter = this.pendingManageFilter;
    this.pendingManageFilter = null;
    return filter;
  }

  public canActOnRequests(user: User | null | undefined = this.appService.currentUser): boolean {
    return this.canManageRequests(user) || this.canAccessPayouts(user);
  }

  public clearAllRequestsState(): void {
    this.allRequestsSubject.next([]);
    this.lastAllRequestsLoadedAt = 0;
  }

  public async refreshAllRequestsIfStale(maxAgeMs = 60_000): Promise<FinancialRequest[]> {
    if (!this.canActOnRequests()) {
      this.clearAllRequestsState();
      return [];
    }
    if (maxAgeMs > 0 && this.lastAllRequestsLoadedAt > 0 && Date.now() - this.lastAllRequestsLoadedAt < maxAgeMs) {
      return this.allRequestsSubject.value;
    }
    return this.loadAllRequests();
  }

  public computeActionRequiredSummary(
    requests: FinancialRequest[],
    user: User | null | undefined = this.appService.currentUser
  ): ActionRequiredSummary {
    const canManage = this.canManageRequests(user);
    const canPayouts = this.canAccessPayouts(user);

    if (!user || (!canManage && !canPayouts)) {
      return EMPTY_ACTION_REQUIRED_SUMMARY;
    }

    const list = (requests || []).filter((r) => r && r.status !== 'DRAFT');
    const getWaitMs = (r: FinancialRequest): number => {
      const ts = r.submittedAt || r.createdAt;
      const ms = ts ? new Date(ts).getTime() : NaN;
      return Number.isNaN(ms) ? Date.now() : ms;
    };

    const submittedItems = canManage ? list.filter((r) => r.status === 'SUBMITTED') : [];
    const inReviewItems = canManage ? list.filter((r) => r.status === 'IN_REVIEW') : [];
    const reviewItems = [...submittedItems, ...inReviewItems].sort((a, b) => getWaitMs(a) - getWaitMs(b));
    const approvedItems = canPayouts
      ? list.filter((r) => r.status === 'APPROVED').sort((a, b) => getWaitMs(a) - getWaitMs(b))
      : [];

    const allActionable = [...reviewItems, ...approvedItems];
    if (allActionable.length === 0) {
      return EMPTY_ACTION_REQUIRED_SUMMARY;
    }

    const topItems = allActionable.slice(0, 3);
    const currentYear = new Date().getFullYear();
    let oldestMs = Infinity;
    let oldestDate: string | null = null;
    let hasItemsFromOtherYears = false;

    for (const req of allActionable) {
      const ms = getWaitMs(req);
      if (ms < oldestMs) {
        oldestMs = ms;
        oldestDate = req.submittedAt || req.createdAt || null;
      }
      const reqYear = req.year || (req.createdAt ? new Date(req.createdAt).getFullYear() : currentYear);
      if (reqYear !== currentYear) {
        hasItemsFromOtherYears = true;
      }
    }

    const oldestWaitingDays =
      oldestMs !== Infinity ? Math.max(0, Math.floor((Date.now() - oldestMs) / 86_400_000)) : null;

    return {
      totalCount: allActionable.length,
      submittedCount: submittedItems.length,
      inReviewCount: inReviewItems.length,
      reviewCount: reviewItems.length,
      approvedCount: approvedItems.length,
      oldestWaitingDate: oldestDate,
      oldestWaitingDays,
      hasItemsFromOtherYears,
      topItems
    };
  }

  private setAllRequestsState(requests: FinancialRequest[], markLoaded = true): void {
    const clean = (requests || []).filter((r) => r && r.status !== 'DRAFT');
    this.allRequestsSubject.next(clean);
    if (markLoaded) {
      this.lastAllRequestsLoadedAt = Date.now();
    }
  }

  private upsertInAllRequestsState(raw: any): void {
    if (!raw?.requestId || !this.canViewAllRequests()) return;
    const req = raw instanceof FinancialRequest ? raw : new FinancialRequest(raw);
    const current = [...this.allRequestsSubject.value];
    const idx = current.findIndex((r) => r.requestId === req.requestId);

    if (req.status === 'DRAFT') {
      if (idx >= 0) {
        current.splice(idx, 1);
        this.allRequestsSubject.next(current);
      }
      return;
    }

    if (idx >= 0) {
      current[idx] = req;
    } else {
      current.unshift(req);
    }
    this.allRequestsSubject.next(current);
  }

  private removeFromAllRequestsState(requestId: string): void {
    if (!requestId) return;
    const current = this.allRequestsSubject.value;
    const next = current.filter((r) => r.requestId !== requestId);
    if (next.length !== current.length) {
      this.allRequestsSubject.next(next);
    }
  }

  public canViewAllRequests(user: User | null | undefined = this.appService.currentUser): boolean {
    if (!user) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.isAuditor ||
        user.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
        user.hasPermission(AppPermission.REQUESTS.EXPORT) ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        user.hasPermission(AppPermission.REQUESTS.PARENT)
    );
  }

  public canManageRequests(user: User | null | undefined = this.appService.currentUser): boolean {
    if (!user) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.hasPermission(AppPermission.REQUESTS.PARENT) ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE)
    );
  }

  public canExportRequests(user: User | null | undefined = this.appService.currentUser): boolean {
    if (!user) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.isAuditor ||
        user.hasPermission(AppPermission.REQUESTS.PARENT) ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        user.hasPermission(AppPermission.REQUESTS.EXPORT)
    );
  }

  public canAccessPayouts(user: User | null | undefined = this.appService.currentUser): boolean {
    if (!user) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        user.hasPermission(AppPermission.REQUESTS.PARENT)
    );
  }

  public canManagePayouts(user: User | null | undefined = this.appService.currentUser): boolean {
    if (!user) return false;
    return Boolean(
      user.isAdministrator ||
        user.isManager ||
        user.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        user.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        user.hasPermission(AppPermission.REQUESTS.PARENT)
    );
  }

  public canConfigureBankExports(user: User | null | undefined = this.appService.currentUser): boolean {
    if (!user) return false;
    return Boolean(
      user.isAdministrator ||
        user.hasPermission(AppPermission.CONFIGURATIONS.EXPORTS) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS) ||
        user.hasPermission(AppPermission.CONFIGURATIONS.PARENT)
    );
  }

  private async initStorage(): Promise<Storage> {
    if (!this._storage) {
      this._storage = await this.storage.create();
    }
    return this._storage;
  }

  /**
   * Loads all requests for the currently authenticated user
   */
  public async loadMyRequests(): Promise<FinancialRequest[]> {
    const user = this.appService.currentUser;
    if (!user) return [];

    const storage = await this.initStorage();
    const rawList: any[] = (await storage.get(REQUESTS_STORAGE_KEY)) || [];

    try {
      const apiRequests: any[] = await this.api.getResource('requests');
      if (Array.isArray(apiRequests)) {
        const mapped = apiRequests
          .map((r) => new FinancialRequest(r))
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        this.requestsSubject.next(mapped);
        await storage.set(REQUESTS_STORAGE_KEY, apiRequests);
        return mapped;
      }
    } catch {
      // Fallback to local storage (read-only cache) if API call fails
    }

    const myRequests = rawList
      .filter((r) => new FinancialRequest(r).isOwnedBy(user))
      .map((r) => new FinancialRequest(r))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    this.requestsSubject.next(myRequests);
    return myRequests;
  }

  /**
   * Loads all requests across all users (for managers, auditors, and administrators)
   */
  public async loadAllRequests(): Promise<FinancialRequest[]> {
    if (!this.canViewAllRequests()) {
      this.clearAllRequestsState();
      return [];
    }

    if (this.allRequestsInFlight) {
      return this.allRequestsInFlight;
    }

    this.allRequestsInFlight = (async () => {
      try {
        const apiRequests: any[] = await this.api.getResource('requests', { params: { all: 'true' } });
        if (Array.isArray(apiRequests)) {
          const mapped = apiRequests.map((r) => new FinancialRequest(r));
          this.setAllRequestsState(mapped, true);
          const storage = await this.initStorage();
          await storage.set(ALL_REQUESTS_STORAGE_KEY, apiRequests);
          return mapped;
        }
      } catch (err: any) {
        if (err?.status === 403 || err?.statusCode === 403 || err?.message?.includes('Access denied')) {
          this.clearAllRequestsState();
          return [];
        }
      }

      const storage = await this.initStorage();
      const rawList: any[] = (await storage.get(ALL_REQUESTS_STORAGE_KEY)) || [];
      const fallback = rawList
        .filter((r) => (r.status || '').toUpperCase() !== 'DRAFT')
        .map((r) => new FinancialRequest(r))
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      this.setAllRequestsState(fallback, false);
      return fallback;
    })();

    try {
      return await this.allRequestsInFlight;
    } finally {
      this.allRequestsInFlight = null;
    }
  }

  /**
   * Loads submitted requests for a specific user (for reviewers/admins/auditors or the user themselves)
   */
  public async getRequestsByUser(
    userId: string
  ): Promise<{ requests: FinancialRequest[]; accessDenied?: boolean }> {
    const cleanTarget = (userId || '').trim().toLowerCase();
    if (!cleanTarget) return { requests: [] };

    const currentUser = this.appService.currentUser;
    const isSelf =
      !!currentUser &&
      (currentUser.userId?.toLowerCase() === cleanTarget ||
        (!currentUser.isGuest && currentUser.email?.toLowerCase() === cleanTarget));

    const canViewAll = this.canViewAllRequests(currentUser);

    if (!canViewAll && !isSelf) {
      return { requests: [], accessDenied: true };
    }

    try {
      const apiRequests: any[] = await this.api.getResource('requests', { params: { userId: cleanTarget } });
      if (Array.isArray(apiRequests)) {
        const mapped = apiRequests
          .map((r) => new FinancialRequest(r))
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        return { requests: mapped };
      }
      return { requests: [] };
    } catch (err: any) {
      if (err?.status === 403 || err?.statusCode === 403 || err?.message?.includes('Access denied')) {
        return { requests: [], accessDenied: true };
      }
      throw err;
    }
  }

  /**
   * Update request status and optional reviewer comments / remarks (for managers & administrators)
   */
  public async updateRequestStatus(
    requestId: string,
    status: RequestStatus,
    comment?: string,
    adminRemarks?: string,
    paymentConfirmationAttachment?: AttachmentFile,
    paymentConfirmationAttachments?: AttachmentFile[]
  ): Promise<FinancialRequest> {
    return this.updateRequestStatusWithUpdates(requestId, {
      status,
      comment,
      adminRemarks,
      paymentConfirmationAttachment,
      paymentConfirmationAttachments
    });
  }

  /**
   * Update request with arbitrary updates (e.g. partial document payouts, status changes)
   */
  public async updateRequestStatusWithUpdates(
    requestId: string,
    updates: Partial<FinancialRequest> & {
      status?: RequestStatus;
      historyNote?: string;
      comment?: string;
      adminRemarks?: string;
      paymentConfirmationAttachment?: AttachmentFile;
      paymentConfirmationAttachments?: AttachmentFile[];
      skipStatusHistory?: boolean;
    }
  ): Promise<FinancialRequest> {
    const user = this.appService.currentUser;
    const now = new Date().toISOString();

    const body: any = { requestId, ...updates };
    if (updates.comment && !body.historyNote) {
      body.historyNote = updates.comment;
    }
    delete body.comment;

    try {
      let updatedRaw: any = null;
      try {
        updatedRaw = await this.api.patchResource(this.getRequestApiPath(requestId), { body });
      } catch {
        try {
          updatedRaw = await this.api.patchResource('requests', {
            params: { id: requestId },
            body
          });
        } catch {
          updatedRaw = await this.api.patchResource(['requests', encodeURIComponent(requestId)], { body });
        }
      }

      if (updatedRaw) {
        const updatedReq = new FinancialRequest(updatedRaw);
        await this.updateRequestInCache(updatedRaw);
        await this.loadMyRequests();
        return updatedReq;
      }
    } catch {
      // Fallback to local storage update
    }

    const storage = await this.initStorage();
    const rawList: any[] = (await storage.get(REQUESTS_STORAGE_KEY)) || [];
    const idx = rawList.findIndex((r) => r.requestId === requestId);
    if (idx < 0) throw new Error('Request not found');

    const existing = new FinancialRequest(rawList[idx]);
    const targetStatus = updates.status || existing.status;
    const nowTs = new Date();

    const isAdvanceOrDelegation =
      existing.requestType === 'ADVANCE_PAYMENT' ||
      existing.requestType === 'DELEGATION_SETTLEMENT';

    const isDocPayoutSettlingRequest =
      !isAdvanceOrDelegation &&
      existing.status === 'APPROVED' &&
      targetStatus === 'PAID' &&
      Array.isArray(updates.documents) &&
      updates.documents.length > 0 &&
      Boolean(updates.historyNote) &&
      updates.historyNote !== 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED';

    const hasExplicitConfirmations = Array.isArray(updates.paymentConfirmationAttachments);
    const confirmations = hasExplicitConfirmations
      ? updates.paymentConfirmationAttachments!
      : (updates.paymentConfirmationAttachment ? [updates.paymentConfirmationAttachment] : undefined);
    const primaryConfirmation = hasExplicitConfirmations
      ? (confirmations?.[0] || undefined)
      : (confirmations?.[0] || updates.paymentConfirmationAttachment);

    const shouldAddHistory = !updates.skipStatusHistory && (existing.status !== targetStatus || Boolean(updates.historyNote));
    const historyEntries: any[] = [];

    if (shouldAddHistory) {
      if (isDocPayoutSettlingRequest) {
        historyEntries.push({
          status: 'APPROVED',
          timestamp: nowTs.toISOString(),
          updatedBy: user?.getDisplayName() || user?.userId || 'Manager',
          comment: updates.historyNote
        });
        historyEntries.push({
          status: 'PAID',
          timestamp: new Date(nowTs.getTime() + 100).toISOString(),
          updatedBy: user?.getDisplayName() || user?.userId || 'Manager',
          comment: 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED'
        });
      } else {
        historyEntries.push({
          status: targetStatus,
          timestamp: now,
          updatedBy: user?.getDisplayName() || user?.userId || 'Manager',
          comment: updates.historyNote || updates.comment || `Updated`
        });
      }
    }

    const updatedDocs = targetStatus === 'PAID' && (updates.documents || existing.documents)
      ? (updates.documents || existing.documents)!.map((d: any) => ({
          ...d,
          payoutPaidOn: d.payoutPaidOn || now
        }))
      : updates.documents;

    const updatedData = {
      ...rawList[idx],
      ...updates,
      status: targetStatus,
      documents: updatedDocs || existing.documents,
      adminRemarks: typeof updates.adminRemarks !== 'undefined' ? updates.adminRemarks : existing.adminRemarks,
      paymentConfirmationAttachment: hasExplicitConfirmations
        ? (confirmations?.[0] || undefined)
        : (primaryConfirmation || existing.paymentConfirmationAttachment),
      paymentConfirmationAttachments: hasExplicitConfirmations
        ? (confirmations || [])
        : (confirmations || existing.paymentConfirmationAttachments || (existing.paymentConfirmationAttachment ? [existing.paymentConfirmationAttachment] : [])),
      statusHistory: [...(existing.statusHistory || []), ...historyEntries],
      updatedAt: now
    };

    await this.updateRequestInCache(updatedData);
    await this.loadMyRequests();
    return new FinancialRequest(updatedData);
  }

  /**
   * Mark a payout transaction or the entire request as paid.
   */
  public async markPayoutItemPaid(
    request: FinancialRequest,
    transaction?: BankTransactionItem,
    mode: 'SINGLE' | 'ALL' = 'SINGLE',
    comment?: string,
    paymentConfirmationAttachment?: AttachmentFile,
    paymentConfirmationAttachments?: AttachmentFile[]
  ): Promise<FinancialRequest> {
    const now = new Date().toISOString();
    const allDocs = request.documents ? JSON.parse(JSON.stringify(request.documents)) : [];

    // If paymentConfirmationAttachments array was explicitly provided (e.g. managed in modal),
    // respect the user's full list (including additions and removals). Otherwise merge.
    let finalConfirmations: AttachmentFile[];
    if (Array.isArray(paymentConfirmationAttachments)) {
      finalConfirmations = paymentConfirmationAttachments;
    } else if (paymentConfirmationAttachment) {
      const existingReqConfirmations: AttachmentFile[] = Array.isArray(request.paymentConfirmationAttachments)
        ? [...request.paymentConfirmationAttachments]
        : (request.paymentConfirmationAttachment ? [request.paymentConfirmationAttachment] : []);
      if (!existingReqConfirmations.some(x => x.fileId === paymentConfirmationAttachment.fileId || (x.s3Key && x.s3Key === paymentConfirmationAttachment.s3Key))) {
        existingReqConfirmations.push(paymentConfirmationAttachment);
      }
      finalConfirmations = existingReqConfirmations;
    } else {
      finalConfirmations = Array.isArray(request.paymentConfirmationAttachments)
        ? [...request.paymentConfirmationAttachments]
        : (request.paymentConfirmationAttachment ? [request.paymentConfirmationAttachment] : []);
    }

    const reqType = request?.requestType || transaction?.requestType;
    const isAdvanceOrDelegation =
      reqType === 'ADVANCE_PAYMENT' ||
      reqType === 'DELEGATION_SETTLEMENT';

    if (isAdvanceOrDelegation || allDocs.length === 0) {
      return this.updateRequestStatus(
        request.requestId,
        'PAID',
        comment || 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED',
        undefined,
        finalConfirmations[0] || undefined,
        finalConfirmations
      );
    }

    const paidDocs: any[] = [];

    if (mode === 'ALL' || !transaction) {
      for (const d of allDocs) {
        if (!d.payoutPaidOn) {
          paidDocs.push(d);
        }
        d.payoutPaidOn = d.payoutPaidOn || now;
      }
    } else if (transaction.invoiceIndex !== undefined && transaction.invoiceIndex >= 0 && transaction.invoiceIndex < allDocs.length) {
      if (!allDocs[transaction.invoiceIndex].payoutPaidOn) {
        paidDocs.push(allDocs[transaction.invoiceIndex]);
      }
      allDocs[transaction.invoiceIndex] = {
        ...allDocs[transaction.invoiceIndex],
        payoutPaidOn: now
      };
    } else {
      // Find matching unpaid documents by currency or invoiceNumber
      let matched = false;
      if (transaction.currency) {
        for (let i = 0; i < allDocs.length; i++) {
          const docCur = (allDocs[i].currency || request.currency || 'PLN').toUpperCase();
          if (!allDocs[i].payoutPaidOn && docCur === transaction.currency.toUpperCase()) {
            paidDocs.push(allDocs[i]);
            allDocs[i] = {
              ...allDocs[i],
              payoutPaidOn: now
            };
            matched = true;
          }
        }
      }
      if (!matched && transaction.invoiceNumber) {
        for (let i = 0; i < allDocs.length; i++) {
          if (!allDocs[i].payoutPaidOn && allDocs[i].invoiceNumber === transaction.invoiceNumber) {
            paidDocs.push(allDocs[i]);
            allDocs[i] = {
              ...allDocs[i],
              payoutPaidOn: now
            };
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        // Fallback: mark first unpaid document
        const firstUnpaid = allDocs.findIndex((d: any) => !d.payoutPaidOn);
        if (firstUnpaid >= 0) {
          paidDocs.push(allDocs[firstUnpaid]);
          allDocs[firstUnpaid] = {
            ...allDocs[firstUnpaid],
            payoutPaidOn: now
          };
        }
      }
    }

    const allPaid = allDocs.length > 0 && allDocs.every((d: any) => Boolean(d.payoutPaidOn));
    const targetStatus: RequestStatus = allPaid ? 'PAID' : 'APPROVED';

    // Determine status history comment: "{invoice(s) number(s)} marked as paid"
    const invoiceNums = paidDocs
      .map((d: any) => d.invoiceNumber?.trim())
      .filter((n: string | undefined): n is string => Boolean(n));

    let invoicesStr = '';
    if (invoiceNums.length > 0) {
      invoicesStr = invoiceNums.join(', ');
    } else if (transaction?.invoiceNumber) {
      invoicesStr = transaction.invoiceNumber;
    } else if (paidDocs.length > 0) {
      invoicesStr = paidDocs.length === 1 ? 'Document' : 'Documents';
    } else {
      invoicesStr = 'Document';
    }

    let defaultComment: string;
    if (allPaid && invoiceNums.length === 0) {
      defaultComment = 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED';
    } else {
      defaultComment = `${invoicesStr} marked as paid`;
    }

    const finalComment =
      defaultComment === 'REQUESTS.HISTORY_COMMENTS.PAYOUT_COMPLETED'
        ? (comment || defaultComment)
        : (comment ? `${defaultComment} (${comment})` : defaultComment);

    return this.updateRequestStatusWithUpdates(request.requestId, {
      status: targetStatus,
      documents: allDocs.length > 0 ? allDocs : undefined,
      comment: finalComment,
      skipStatusHistory: false,
      paymentConfirmationAttachment: finalConfirmations[0] || undefined,
      paymentConfirmationAttachments: finalConfirmations
    });
  }

  public getPositionPresetEntries(): FieldPresetLabelEntry[] {
    const reqCfg = this.appService.configurations?.requestsConfig;
    if (!reqCfg) return [];
    if (Array.isArray(reqCfg.allPositionPresetLabels)) return reqCfg.allPositionPresetLabels;
    if (Array.isArray(reqCfg.positionPresets)) return resolveAllPresetEntries(reqCfg.positionPresets);
    if (Array.isArray(reqCfg.guestInvitePositionPresets)) return reqCfg.guestInvitePositionPresets;
    if (Array.isArray(reqCfg.availablePositionPresets)) return reqCfg.availablePositionPresets;
    return [];
  }

  public getFundingPresetEntries(): FieldPresetLabelEntry[] {
    const reqCfg = this.appService.configurations?.requestsConfig;
    if (!reqCfg) return [];
    if (Array.isArray(reqCfg.allSourceOfFundingPresetLabels)) return reqCfg.allSourceOfFundingPresetLabels;
    if (Array.isArray(reqCfg.sourceOfFundingPresets)) return resolveAllPresetEntries(reqCfg.sourceOfFundingPresets);
    if (Array.isArray(reqCfg.guestInviteSourceOfFundingPresets)) return reqCfg.guestInviteSourceOfFundingPresets;
    if (Array.isArray(reqCfg.availableSourceOfFundingPresets)) return reqCfg.availableSourceOfFundingPresets;
    return [];
  }

  public resolvePresetText(
    kind: 'position' | 'sourceOfFunding',
    presetId?: string | null,
    fallbackText?: string | null,
    lang?: string
  ): string {
    const entries = kind === 'position' ? this.getPositionPresetEntries() : this.getFundingPresetEntries();
    const resolvedLang = lang || this.appService.currentLanguage || 'pl';
    return resolvePresetDisplayText(entries, presetId, fallbackText, resolvedLang);
  }

  public resolveRequestPosition(req?: Partial<FinancialRequest> | null, lang?: string): string {
    if (!req) return '';
    return this.resolvePresetText('position', req.positionPresetId, req.position, lang);
  }

  public resolveRequestSourceOfFunding(req?: Partial<FinancialRequest> | null, lang?: string): string {
    if (!req) return '';
    return this.resolvePresetText('sourceOfFunding', req.sourceOfFundingPresetId, req.sourceOfFunding, lang);
  }

  public getPresetSearchTokens(
    kind: 'position' | 'sourceOfFunding',
    presetId?: string | null,
    fallbackText?: string | null
  ): string[] {
    const tokens: string[] = [];
    const raw = String(fallbackText || '').trim().toLowerCase();
    if (raw) tokens.push(raw);
    const entries = kind === 'position' ? this.getPositionPresetEntries() : this.getFundingPresetEntries();
    const matched = (presetId && entries.find(e => e.id === presetId)) ||
      (raw ? entries.find(e => matchesLocalizedPresetLabel(raw, e.label)) : undefined);
    if (matched) {
      const pl = String(matched.label?.pl || '').trim().toLowerCase();
      const en = String(matched.label?.en || '').trim().toLowerCase();
      if (pl) tokens.push(pl);
      if (en) tokens.push(en);
    }
    return tokens;
  }

  /**
   * Helper to extract raw value for a specific CSV export column ID
   */
  private getRequestColumnRawValue(req: FinancialRequest, colId: string, lang?: string): any {
    const grossPLN =
      typeof req.getGrossAmountPLN === 'function'
        ? req.getGrossAmountPLN()
        : (req.currency || 'PLN').toUpperCase() === 'PLN'
        ? req.totalGrossAmount || 0
        : 0;

    const vatPLN =
      typeof req.getVatAmountPLN === 'function'
        ? req.getVatAmountPLN()
        : (req.currency || 'PLN').toUpperCase() === 'PLN'
        ? req.totalVatAmount || 0
        : 0;

    const grossEUR =
      typeof req.getGrossAmountEUR === 'function'
        ? req.getGrossAmountEUR()
        : (req.currency || '').toUpperCase() === 'EUR'
        ? req.totalGrossAmount || 0
        : 0;

    const vatEUR =
      typeof req.getVatAmountEUR === 'function'
        ? req.getVatAmountEUR()
        : (req.currency || '').toUpperCase() === 'EUR'
        ? req.totalVatAmount || 0
        : 0;

    const isSingleEur = (req.currency || '').toUpperCase() === 'EUR' && !req.isMixedCurrency?.();

    switch (colId) {
      case 'displayId':
        return req.displayId;
      case 'createdAt':
        return req.createdAt ? new Date(req.createdAt) : null;
      case 'submittedAt':
        return req.submittedAt ? new Date(req.submittedAt) : null;
      case 'status':
        return req.status;
      case 'requestType':
        return req.requestType;
      case 'applicantName':
        return req.userDisplayName || '';
      case 'applicantEmail':
        return req.userEmail || '';
      case 'sectionOrCountry':
        return typeof req.getSectionOrCountry === 'function'
          ? req.getSectionOrCountry()
          : req.section || req.country || '';
      case 'isGuest':
        return Boolean(req.isGuest);
      case 'position':
        return this.resolveRequestPosition(req, lang);
      case 'sourceOfFunding':
        return this.resolveRequestSourceOfFunding(req, lang);
      case 'grossPLN':
        return grossPLN;
      case 'vatPLN':
        return vatPLN;
      case 'plnIban':
        return isSingleEur ? '' : req.iban || '';
      case 'plnSwift':
        return isSingleEur ? '' : req.swiftBic || '';
      case 'plnAccountHolder':
        return isSingleEur ? '' : req.accountHolderName || '';
      case 'grossEUR':
        return grossEUR;
      case 'vatEUR':
        return vatEUR;
      case 'eurIban':
        return req.ibanEUR || (isSingleEur ? req.iban : '');
      case 'eurSwift':
        return req.swiftBicEUR || (isSingleEur ? req.swiftBic : '');
      case 'eurAccountHolder':
        return req.accountHolderNameEUR || (isSingleEur ? req.accountHolderName : '');
      case 'adminRemarks':
        return req.adminRemarks || '';
      case 'currency':
        return req.currency || 'PLN';
      case 'totalGrossAmount':
        return req.totalGrossAmount || 0;
      case 'totalVatAmount':
        return req.totalVatAmount || 0;
      case 'generalExplanation':
        return req.generalExplanation || req.explanationAndBudget || '';
      case 'accountHolderAddress':
        return req.accountHolderAddress || '';
      case 'accountHolderAddressEUR':
        return req.accountHolderAddressEUR || '';
      case 'guestPurpose':
        return req.guestPurpose || '';
      default:
        return (req as any)[colId] ?? '';
    }
  }

  /**
   * Format a raw value according to CSV export settings
   */
  private formatCsvValue(val: any, settings: CsvExportSettings): string {
    if (val === null || val === undefined) return '""';

    if (val instanceof Date) {
      if (isNaN(val.getTime())) return '""';
      const yyyy = val.getFullYear();
      const mm = String(val.getMonth() + 1).padStart(2, '0');
      const dd = String(val.getDate()).padStart(2, '0');
      let dateStr = `${yyyy}-${mm}-${dd}`;
      if (settings.dateFormat === 'DD.MM.YYYY') {
        dateStr = `${dd}.${mm}.${yyyy}`;
      } else if (settings.dateFormat === 'DD/MM/YYYY') {
        dateStr = `${dd}/${mm}/${yyyy}`;
      }
      return `"${dateStr}"`;
    }

    if (typeof val === 'boolean') {
      const boolStr = settings.booleanFormat === '1_0' ? (val ? '1' : '0') : val ? 'TRUE' : 'FALSE';
      return `"${boolStr}"`;
    }

    if (typeof val === 'number') {
      let numStr = val.toFixed(2);
      if (settings.decimalSeparator === ',') {
        numStr = numStr.replace('.', ',');
      }
      return `"${numStr}"`;
    }

    const normalized = String(val).replace(/\r?\n/g, ' ');
    const neutralized = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(normalized) ? `'${normalized}` : normalized;
    return `"${neutralized.replace(/"/g, '""')}"`;
  }

  /**
   * Export financial requests to a downloadable CSV spreadsheet
   */
  public exportToCsv(
    requests: FinancialRequest[],
    filename = `requests-export-${new Date().toISOString().slice(0, 10)}.csv`
  ): void {
    const settings = this.appService.configurations?.csvExportSettings || DEFAULT_CSV_EXPORT_SETTINGS;
    const currentLang =
      this.appService.configurations?.forcedLanguage &&
      this.appService.configurations.forcedLanguage !== 'ALL'
        ? this.appService.configurations.forcedLanguage
        : this.appService.currentLanguage || 'en';

    const enabledColumns = (settings.columns || []).filter(c => c.enabled);
    if (!enabledColumns.length) {
      enabledColumns.push(...DEFAULT_CSV_EXPORT_SETTINGS.columns.filter(c => c.enabled));
    }

    const headers = enabledColumns.map(col => {
      const custom = col.customHeader
        ? col.customHeader[currentLang as 'en' | 'pl'] ||
          (typeof col.customHeader === 'string' ? col.customHeader : '')
        : '';
      const rawHeader =
        custom && custom.trim()
          ? custom.trim()
          : col.defaultHeader?.[currentLang as 'en' | 'pl'] || col.defaultHeader?.['en'] || col.id;
      return this.formatCsvValue(rawHeader, settings);
    });

    const delimiter = settings.delimiter || ';';

    const rows = requests.map(req => {
      return enabledColumns
        .map(col => {
          const raw = this.getRequestColumnRawValue(req, col.id, currentLang);
          return this.formatCsvValue(raw, settings);
        })
        .join(delimiter);
    });

    const prefix = settings.includeBom !== false ? '\uFEFF' : '';
    const csvContent = prefix + [headers.join(delimiter), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  /**
   * Builds bank transaction items from financial requests based on export settings
   */
  public buildBankTransactions(
    requests: FinancialRequest[],
    settings?: BankExportSettings,
    linkedNumbers?: BankExportLinkedNumbers
  ): BankTransactionItem[] {
    const s = settings || this.appService.configurations?.bankExportSettings || DEFAULT_BANK_EXPORT_SETTINGS;
    const placeholderTag = s.unresolvedPlaceholderTag !== undefined ? s.unresolvedPlaceholderTag.trim() : 'XX';
    const transactions: BankTransactionItem[] = [];

    for (const req of requests) {
      const year = req.year || new Date(req.createdAt).getFullYear();
      const applicantName = req.accountHolderName || req.userDisplayName || '';
      const applicantAddress = req.accountHolderAddress || '';

      if (req.requestType === 'INVOICE_REIMBURSEMENT') {
        const allDocs = req.documents || [];
        const docs = allDocs.filter(d => !d.payoutPaidOn);
        if (allDocs.length > 0 && docs.length === 0) {
          // All documents for this reimbursement are already paid out
          continue;
        }

        if (s.grouping === 'PER_DOCUMENT' && docs.length > 0) {
          docs.forEach((doc, idx) => {
            const originalIdx = allDocs.indexOf(doc);
            const docIdx = originalIdx >= 0 ? originalIdx : idx;
            const docAmount = Number(doc.grossAmount) || 0;
            const docCurrency = doc.currency || req.currency || 'PLN';
            const isDocEur = (docCurrency === 'EUR');
            const docAccount = isDocEur && req.ibanEUR ? req.ibanEUR : (req.iban || req.ibanEUR || '');
            const docSwift = isDocEur ? (req.ibanEUR ? (req.swiftBicEUR || '') : (req.swiftBic || '')) : (req.swiftBic || '');
            const cleanDocAccount = cleanPolishBankAccount(docAccount);
            const title = formatBankTransferTitle(s.reimbursementTitleTemplate, {
              invoiceNumber: doc.invoiceNumber,
              ksefNumber: doc.ksefNumber,
              displayId: req.displayId,
              requestId: req.requestId,
              applicantName,
              year
            });
            transactions.push({
              id: `${req.requestId}_doc_${docIdx}`,
              requestId: req.requestId,
              displayId: req.displayId,
              requestType: req.requestType,
              invoiceIndex: docIdx,
              invoiceNumber: doc.invoiceNumber || '',
              ksefNumber: doc.ksefNumber || '',
              recipientName: applicantName,
              recipientAccount: docAccount,
              cleanRecipientAccount: cleanDocAccount,
              recipientAddress: applicantAddress,
              recipientSwift: docSwift,
              amount: docAmount,
              currency: docCurrency,
              title,
              isDomestic: isDomesticAccount(docAccount, docSwift),
              isDomesticPln: isDomesticPlnAccount(docAccount, docCurrency, docSwift),
              status: req.status,
              originalRequest: req
            });
          });
        } else if (docs.length > 0) {
          // Group documents by currency so that EUR and PLN documents are never aggregated together
          const docsByCurrency = new Map<string, typeof docs>();
          for (const doc of docs) {
            const docCur = (doc.currency || req.currency || 'PLN').toUpperCase();
            if (!docsByCurrency.has(docCur)) {
              docsByCurrency.set(docCur, []);
            }
            docsByCurrency.get(docCur)!.push(doc);
          }

          const hasMultipleCurrencies = docsByCurrency.size > 1;

          docsByCurrency.forEach((curDocs, curCurrency) => {
            const isCurEur = (curCurrency === 'EUR');
            const curAccount = isCurEur && req.ibanEUR ? req.ibanEUR : (req.iban || req.ibanEUR || '');
            const curSwift = isCurEur ? (req.ibanEUR ? (req.swiftBicEUR || '') : (req.swiftBic || '')) : (req.swiftBic || '');
            const cleanCurAccount = cleanPolishBankAccount(curAccount);
            const allInCur = allDocs.filter(d => (d.currency || req.currency || 'PLN').toUpperCase() === curCurrency);
            const hasCurCorrection = curCurrency === 'EUR'
              ? Boolean(req.hasAmountCorrectionEUR?.())
              : Boolean(req.hasAmountCorrectionPLN?.());
            const curAmount = hasCurCorrection && curDocs.length === allInCur.length
              ? (curCurrency === 'EUR' ? req.getGrossAmountEUR() : req.getGrossAmountPLN())
              : curDocs.reduce((acc, d) => acc + (Number(d.grossAmount) || 0), 0);
            const invNumbers = curDocs.map(d => d.invoiceNumber).filter(Boolean);
            const ksefNumbers = curDocs.map(d => d.ksefNumber).filter(Boolean);

            const tmpl = curDocs.length > 1 ? s.reimbursementMultipleTitleTemplate : s.reimbursementTitleTemplate;
            const title = formatBankTransferTitle(tmpl, {
              invoiceNumber: invNumbers[0] || '',
              invoiceNumbers: invNumbers,
              ksefNumber: ksefNumbers[0] || '',
              displayId: req.displayId,
              requestId: req.requestId,
              applicantName,
              year
            });

            const txId = hasMultipleCurrencies ? `${req.requestId}_${curCurrency.toLowerCase()}` : req.requestId;

            transactions.push({
              id: txId,
              requestId: req.requestId,
              displayId: req.displayId,
              requestType: req.requestType,
              invoiceNumber: invNumbers.join(', '),
              ksefNumber: ksefNumbers.join(', '),
              recipientName: applicantName,
              recipientAccount: curAccount,
              cleanRecipientAccount: cleanCurAccount,
              recipientAddress: applicantAddress,
              recipientSwift: curSwift,
              amount: curAmount,
              currency: curCurrency,
              title,
              isDomestic: isDomesticAccount(curAccount, curSwift),
              isDomesticPln: isDomesticPlnAccount(curAccount, curCurrency, curSwift),
              status: req.status,
              originalRequest: req
            });
          });
        } else {
          const fallbackCurrency = req.currency || 'PLN';
          const isFallbackEur = (fallbackCurrency === 'EUR');
          const fallbackAccount = isFallbackEur && req.ibanEUR ? req.ibanEUR : (req.iban || req.ibanEUR || '');
          const fallbackSwift = isFallbackEur ? (req.ibanEUR ? (req.swiftBicEUR || '') : (req.swiftBic || '')) : (req.swiftBic || '');
          const cleanFallbackAccount = cleanPolishBankAccount(fallbackAccount);
          const title = formatBankTransferTitle(s.reimbursementTitleTemplate, {
            invoiceNumber: '',
            invoiceNumbers: [],
            ksefNumber: '',
            displayId: req.displayId,
            requestId: req.requestId,
            applicantName,
            year
          });
          transactions.push({
            id: req.requestId,
            requestId: req.requestId,
            displayId: req.displayId,
            requestType: req.requestType,
            invoiceNumber: '',
            ksefNumber: '',
            recipientName: applicantName,
            recipientAccount: fallbackAccount,
            cleanRecipientAccount: cleanFallbackAccount,
            recipientAddress: applicantAddress,
            recipientSwift: fallbackSwift,
            amount: Number(req.totalGrossAmount) || 0,
            currency: fallbackCurrency,
            title,
            isDomestic: isDomesticAccount(fallbackAccount, fallbackSwift),
            isDomesticPln: isDomesticPlnAccount(fallbackAccount, fallbackCurrency, fallbackSwift),
            status: req.status,
            originalRequest: req
          });
        }
      } else if (req.requestType === 'INVOICE_TO_PAY') {
        const allDocs = req.documents || [];
        const docs = allDocs.filter(d => !d.payoutPaidOn);
        if (allDocs.length > 0 && docs.length === 0) {
          // All invoices for this request are already paid out
          continue;
        }

        if (s.grouping === 'PER_DOCUMENT' && docs.length > 0) {
          docs.forEach((doc, idx) => {
            const originalIdx = allDocs.indexOf(doc);
            const docIdx = originalIdx >= 0 ? originalIdx : idx;
            const docAmount = Number(doc.grossAmount) || 0;
            const contractorAccount = doc.bankAccountDetails || '';
            const cleanContractorAcc = cleanPolishBankAccount(contractorAccount);
            const docCurrency = doc.currency || req.currency || 'PLN';
            const title = formatBankTransferTitle(s.invoiceToPayTitleTemplate, {
              invoiceNumber: doc.invoiceNumber,
              ksefNumber: doc.ksefNumber,
              displayId: req.displayId,
              requestId: req.requestId,
              applicantName: doc.issuedBy || applicantName,
              year
            });
            transactions.push({
              id: `${req.requestId}_doc_${docIdx}`,
              requestId: req.requestId,
              displayId: req.displayId,
              requestType: req.requestType,
              invoiceIndex: docIdx,
              invoiceNumber: doc.invoiceNumber || '',
              ksefNumber: doc.ksefNumber || '',
              recipientName: doc.issuedBy || applicantName,
              recipientAccount: contractorAccount,
              cleanRecipientAccount: cleanContractorAcc,
              recipientAddress: applicantAddress,
              recipientSwift: '',
              amount: docAmount,
              currency: docCurrency,
              title,
              isDomestic: isDomesticAccount(contractorAccount),
              isDomesticPln: isDomesticPlnAccount(contractorAccount, docCurrency),
              status: req.status,
              originalRequest: req
            });
          });
        } else {
          const invNumbers = docs.map(d => d.invoiceNumber).filter(Boolean);
          const firstDoc = docs[0];
          const contractorAccount = firstDoc?.bankAccountDetails || '';
          const cleanContractorAcc = cleanPolishBankAccount(contractorAccount);
          const reqCurrency = firstDoc?.currency || req.currency || 'PLN';
          const title = formatBankTransferTitle(s.invoiceToPayTitleTemplate, {
            invoiceNumber: invNumbers.join(', '),
            invoiceNumbers: invNumbers,
            ksefNumber: docs.map(d => d.ksefNumber).filter(Boolean).join(', '),
            displayId: req.displayId,
            requestId: req.requestId,
            applicantName: firstDoc?.issuedBy || applicantName,
            year
          });
          const hasGroupedCorrection = reqCurrency === 'EUR'
            ? Boolean(req.hasAmountCorrectionEUR?.())
            : Boolean(req.hasAmountCorrectionPLN?.());
          const curAmount = hasGroupedCorrection && docs.length === allDocs.length
            ? (reqCurrency === 'EUR' ? req.getGrossAmountEUR() : req.getGrossAmountPLN())
            : docs.length > 0
              ? docs.reduce((acc, d) => acc + (Number(d.grossAmount) || 0), 0)
              : (Number(req.totalGrossAmount) || 0);
          transactions.push({
            id: req.requestId,
            requestId: req.requestId,
            displayId: req.displayId,
            requestType: req.requestType,
            invoiceNumber: invNumbers.join(', '),
            ksefNumber: docs.map(d => d.ksefNumber).filter(Boolean).join(', '),
            recipientName: firstDoc?.issuedBy || applicantName,
            recipientAccount: contractorAccount,
            cleanRecipientAccount: cleanContractorAcc,
            recipientAddress: applicantAddress,
            recipientSwift: '',
            amount: curAmount,
            currency: reqCurrency,
            title,
            isDomestic: isDomesticAccount(contractorAccount),
            isDomesticPln: isDomesticPlnAccount(contractorAccount, reqCurrency),
            status: req.status,
            originalRequest: req
          });
        }
      } else if (req.requestType === 'ADVANCE_PAYMENT') {
        const isAdvEur = (req.currency === 'EUR');
        const advAccount = isAdvEur && req.ibanEUR ? req.ibanEUR : (req.iban || req.ibanEUR || '');
        const advSwift = isAdvEur ? (req.ibanEUR ? (req.swiftBicEUR || '') : (req.swiftBic || '')) : (req.swiftBic || '');
        const cleanAdvAccount = cleanPolishBankAccount(advAccount);
        const reqCurrency = req.currency || 'PLN';
        const advanceNumber = linkedNumbers?.advancesByRequestId?.[String(req.requestId || '').trim()] || '';
        const title = formatBankTransferTitle(s.advanceTitleTemplate, {
          advanceNumber,
          placeholderTag,
          requestType: req.requestType,
          displayId: req.displayId,
          requestId: req.requestId,
          applicantName,
          year
        });
        transactions.push({
          id: req.requestId,
          requestId: req.requestId,
          displayId: req.displayId,
          requestType: req.requestType,
          ...(advanceNumber ? { advanceNumber } : {}),
          recipientName: applicantName,
          recipientAccount: advAccount,
          cleanRecipientAccount: cleanAdvAccount,
          recipientAddress: applicantAddress,
          recipientSwift: advSwift,
          amount: Number(req.totalGrossAmount) || 0,
          currency: reqCurrency,
          title,
          isDomestic: isDomesticAccount(advAccount, advSwift),
          isDomesticPln: isDomesticPlnAccount(advAccount, reqCurrency, advSwift),
          status: req.status,
          originalRequest: req
        });
      } else if (req.requestType === 'DELEGATION_SETTLEMENT') {
        const isDelEur = (req.currency === 'EUR');
        const delAccount = isDelEur && req.ibanEUR ? req.ibanEUR : (req.iban || req.ibanEUR || '');
        const delSwift = isDelEur ? (req.ibanEUR ? (req.swiftBicEUR || '') : (req.swiftBic || '')) : (req.swiftBic || '');
        const cleanDelAccount = cleanPolishBankAccount(delAccount);
        const reqCurrency = req.currency || 'PLN';
        const delegationNumber = linkedNumbers?.delegationsByRequestId?.[String(req.requestId || '').trim()] || '';
        const title = formatBankTransferTitle(s.delegationTitleTemplate, {
          delegationNumber,
          placeholderTag,
          requestType: req.requestType,
          displayId: req.displayId,
          requestId: req.requestId,
          applicantName,
          year
        });
        transactions.push({
          id: req.requestId,
          requestId: req.requestId,
          displayId: req.displayId,
          requestType: req.requestType,
          ...(delegationNumber ? { delegationNumber } : {}),
          recipientName: applicantName,
          recipientAccount: delAccount,
          cleanRecipientAccount: cleanDelAccount,
          recipientAddress: applicantAddress,
          recipientSwift: delSwift,
          amount: Number(req.totalGrossAmount) || 0,
          currency: reqCurrency,
          title,
          isDomestic: isDomesticAccount(delAccount, delSwift),
          isDomesticPln: isDomesticPlnAccount(delAccount, reqCurrency, delSwift),
          status: req.status,
          originalRequest: req
        });
      }
    }

    return transactions.sort(compareTransactionsOldestFirst);
  }

  /**
   * Exports domestic PLN payouts to Erste Bank Polska's pipe-delimited `.txt` batch format (`templateVersion|packageType` header).
   * Enforces bank constraints: ASCII transliteration, `|` stripping, 105-char name/address and 140-char title caps,
   * comma decimal separator, and `DD-MM-YYYY` execution date.
   */
  public exportToErsteBankTxt(
    transactions: BankTransactionItem[],
    settings?: BankExportSettings,
    filename = `przelewy-erste-${new Date().toISOString().slice(0, 10)}.txt`
  ): void {
    const s = settings || this.appService.configurations?.bankExportSettings || DEFAULT_BANK_EXPORT_SETTINGS;
    const cleanSender = cleanPolishBankAccount(s.senderAccountNumber);

    const header = `${s.templateVersion || '4120414'}|${s.packageType || '1'}\r\n`;

    const executionDateStr = s.includeExecutionDate ? (() => {
      const d = new Date();
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      return `${dd}-${mm}-${d.getFullYear()}`;
    })() : '';

    const lines = transactions.map(item => {
      const rachunekMa = item.cleanRecipientAccount || cleanPolishBankAccount(item.recipientAccount);
      const recipientNameAscii = transliteratePolishToAscii(item.recipientName).replace(/\|/g, ' ').substring(0, 105);
      const addressAscii = s.includeAddress ? transliteratePolishToAscii(item.recipientAddress).replace(/\|/g, ' ').substring(0, 105) : '';
      const amountStr = item.amount.toFixed(2).replace('.', ',');
      const transferType = s.transferType || '1';
      const titleAscii = transliteratePolishToAscii(item.title).replace(/\|/g, ' ').substring(0, 140);
      const nip = (item.recipientNip || '').replace(/[^0-9]/g, '');

      return `1|${cleanSender}|${rachunekMa}|${recipientNameAscii}|${addressAscii}|${amountStr}|${transferType}|${titleAscii}|${executionDateStr}|${nip}|`;
    });

    const fileContent = header + lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
    const blob = new Blob([fileContent], { type: 'text/plain;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  /**
   * Get the single most recent request for user dashboard widget
   */
  public async getLatestRequest(): Promise<FinancialRequest | null> {
    const list = await this.loadMyRequests();
    return list.length > 0 ? list[0] : null;
  }

  private toRecentRequests(
    list: FinancialRequest[],
    limit: number
  ): { items: FinancialRequest[]; totalCount: number } {
    const getActivityTime = (r: FinancialRequest): number => {
      const ts = r.updatedAt || r.submittedAt || r.createdAt;
      const ms = ts ? new Date(ts).getTime() : 0;
      return Number.isNaN(ms) ? 0 : ms;
    };
    const sorted = [...list].sort((a, b) => getActivityTime(b) - getActivityTime(a));
    return {
      items: sorted.slice(0, Math.max(0, limit)),
      totalCount: sorted.length
    };
  }

  /**
   * Returns cached recent requests for instant hydration (memory first, then local storage).
   */
  public async getCachedRecentRequests(
    limit: number = 3
  ): Promise<{ items: FinancialRequest[]; totalCount: number }> {
    const user = this.appService.currentUser;
    if (!user) return { items: [], totalCount: 0 };

    const inMemory = this.requestsSubject.value.filter((r) => r.isOwnedBy(user));
    if (inMemory.length > 0) {
      return this.toRecentRequests(inMemory, limit);
    }

    try {
      const storage = await this.initStorage();
      const rawList: any[] = (await storage.get(REQUESTS_STORAGE_KEY)) || [];
      const owned = rawList
        .map((r) => new FinancialRequest(r))
        .filter((r) => r.isOwnedBy(user));
      return this.toRecentRequests(owned, limit);
    } catch {
      return { items: [], totalCount: 0 };
    }
  }

  /**
   * Returns the user's most recently updated requests without mutating the default list sort order.
   */
  public async getRecentRequests(
    limit: number = 3
  ): Promise<{ items: FinancialRequest[]; totalCount: number }> {
    const list = await this.loadMyRequests();
    return this.toRecentRequests(list, limit);
  }

  /**
   * Get request by formatted ID (e.g. "1/2026")
   */
  /**
   * Helper to build clean API path segments e.g. /requests/2026/1 or /requests/draft_xyz
   */
  public getRequestApiPath(requestId: string): string[] {
    const [seq, year] = requestId.split('/');
    if (year && seq) {
      return ['requests', year, seq];
    }
    return ['requests', encodeURIComponent(requestId)];
  }

  public async getRequestById(requestId: string): Promise<FinancialRequest | null> {
    try {
      const raw = await this.api.getResource(this.getRequestApiPath(requestId));
      if (raw && !Array.isArray(raw)) {
        const req = new FinancialRequest(raw);
        await this.updateRequestInCache(req);
        return req;
      }
    } catch (err: any) {
      if (err?.status === 403 || err?.statusCode === 403 || err?.message?.includes('Access denied')) {
        throw err;
      }
      // Fallback to query param
    }

    try {
      const raw = await this.api.getResource('requests', { params: { id: requestId } });
      if (raw && !Array.isArray(raw)) {
        const req = new FinancialRequest(raw);
        await this.updateRequestInCache(req);
        return req;
      }
      if (Array.isArray(raw)) {
        const foundItem = raw.find(
          (r: any) => r.requestId === requestId || r.requestId === decodeURIComponent(requestId)
        );
        if (foundItem) {
          const req = new FinancialRequest(foundItem);
          await this.updateRequestInCache(req);
          return req;
        }
      }
    } catch (err: any) {
      if (err?.status === 403 || err?.statusCode === 403 || err?.message?.includes('Access denied')) {
        throw err;
      }
      // Fallback
    }

    try {
      const raw = await this.api.getResource(['requests', encodeURIComponent(requestId)]);
      if (raw && !Array.isArray(raw)) {
        const req = new FinancialRequest(raw);
        await this.updateRequestInCache(req);
        return req;
      }
    } catch (err: any) {
      if (err?.status === 403 || err?.statusCode === 403 || err?.message?.includes('Access denied')) {
        throw err;
      }
      // Fallback to local storage
    }

    const user = this.appService.currentUser;
    const canViewAll = this.canViewAllRequests(user);

    const storage = await this.initStorage();
    const myList: any[] = (await storage.get(REQUESTS_STORAGE_KEY)) || [];
    const allList: any[] = canViewAll ? (await storage.get(ALL_REQUESTS_STORAGE_KEY)) || [] : [];
    const rawList = [...myList, ...allList];
    const found = rawList.find(
      (r) => r.requestId === requestId || r.requestId === decodeURIComponent(requestId)
    );
    if (!found) {
      return null;
    }

    const reqInstance = new FinancialRequest(found);
    const isOwner = reqInstance.isOwnedBy(user);
    if (!canViewAll && !isOwner) {
      return null;
    }

    return reqInstance;
  }

  private async updateRequestInCache(req: { requestId?: string }): Promise<void> {
    if (!req?.requestId) return;
    this.upsertInAllRequestsState(req);
    try {
      const storage = await this.initStorage();
      for (const key of [REQUESTS_STORAGE_KEY, ALL_REQUESTS_STORAGE_KEY]) {
        const rawList: any[] = await storage.get(key);
        if (!Array.isArray(rawList) && key === ALL_REQUESTS_STORAGE_KEY) continue;
        const list = Array.isArray(rawList) ? rawList : [];
        const idx = list.findIndex((r) => r.requestId === req.requestId);
        if (idx >= 0) {
          list[idx] = req;
        } else if (key === REQUESTS_STORAGE_KEY) {
          list.unshift(req);
        }
        await storage.set(key, list);
      }
    } catch {
      // Ignore cache errors
    }
  }

  private async removeRequestFromCache(requestId: string): Promise<void> {
    this.removeFromAllRequestsState(requestId);
    try {
      const storage = await this.initStorage();
      for (const key of [REQUESTS_STORAGE_KEY, ALL_REQUESTS_STORAGE_KEY]) {
        const rawList: any[] = await storage.get(key);
        if (!Array.isArray(rawList)) continue;
        const nextList = rawList.filter((r) => r.requestId !== requestId);
        if (nextList.length !== rawList.length) {
          await storage.set(key, nextList);
        }
      }
    } catch {
      // Ignore cache errors
    }
  }

  /**
   * Calculate totals across all documents for an invoice/reimbursement request
   */
  public calculateTotals(documents: InvoiceDocumentItem[]): {
    totalGrossAmount: number;
    totalVatAmount: number;
  } {
    let gross = 0;
    let vat = 0;
    for (const doc of documents) {
      gross += parseLocaleNumber(doc.grossAmount) || 0;
      vat += parseLocaleNumber(doc.vatAmount) || 0;
    }
    return {
      totalGrossAmount: Math.round(gross * 100) / 100,
      totalVatAmount: Math.round(vat * 100) / 100
    };
  }

  /**
   * Generate next sequential request ID for current calendar year (e.g. "1/2026", "2/2026")
   */
  public async generateNextRequestId(year = new Date().getFullYear()): Promise<{
    requestId: string;
    sequenceNumber: number;
    year: number;
  }> {
    const storage = await this.initStorage();
    const seqKey = `${SEQUENCE_STORAGE_KEY}${year}`;
    let currentSeq = (await storage.get(seqKey)) || 0;
    currentSeq += 1;
    await storage.set(seqKey, currentSeq);

    return {
      requestId: `${currentSeq}/${year}`,
      sequenceNumber: currentSeq,
      year
    };
  }

  /**
   * Save a request as DRAFT or submit it as SUBMITTED
   */
  public async saveRequest(
    payload: Partial<FinancialRequest>,
    targetStatus: 'DRAFT' | 'SUBMITTED' | 'CHANGES_REQUESTED'
  ): Promise<FinancialRequest> {
    const user = this.appService.currentUser;
    if (!user) throw new Error('User must be authenticated to submit request');

    const storage = await this.initStorage();
    const rawList: any[] = (await storage.get(REQUESTS_STORAGE_KEY)) || [];

    // Calculate totals
    let totals: { totalGrossAmount: number; totalVatAmount: number; currency?: string };
    if (payload.requestType === 'ADVANCE_PAYMENT') {
      const advGross = parseLocaleNumber(payload.requestedAmountPLN ?? payload.totalGrossAmount) || 0;
      totals = { totalGrossAmount: advGross, totalVatAmount: 0, currency: payload.currency || 'PLN' };
    } else if (payload.requestType === 'DELEGATION_SETTLEMENT') {
      const delGross = parseLocaleNumber(payload.delegationTotalAmount ?? payload.totalGrossAmount) || 0;
      totals = { totalGrossAmount: delGross, totalVatAmount: 0, currency: 'PLN' };
    } else if (
      (payload.requestType === 'INVOICE_TO_PAY' || payload.requestType === 'INVOICE_REIMBURSEMENT') &&
      payload.documents &&
      payload.documents.length > 0
    ) {
      const plnDocs = payload.documents.filter((d) => (d.currency || 'PLN').toUpperCase() === 'PLN');
      const eurDocs = payload.documents.filter((d) => (d.currency || '').toUpperCase() === 'EUR');

      const plnTotals = this.calculateTotals(plnDocs);
      const eurTotals = this.calculateTotals(eurDocs);

      let primaryCurr = payload.currency || 'PLN';
      if (eurDocs.length > 0 && plnDocs.length === 0) {
        primaryCurr = 'EUR';
        totals = {
          totalGrossAmount: eurTotals.totalGrossAmount,
          totalVatAmount: eurTotals.totalVatAmount,
          currency: 'EUR'
        };
      } else if (plnDocs.length > 0 && eurDocs.length === 0) {
        primaryCurr = 'PLN';
        totals = {
          totalGrossAmount: plnTotals.totalGrossAmount,
          totalVatAmount: plnTotals.totalVatAmount,
          currency: 'PLN'
        };
      } else {
        totals = {
          totalGrossAmount: Math.round((plnTotals.totalGrossAmount + eurTotals.totalGrossAmount) * 100) / 100,
          totalVatAmount: Math.round((plnTotals.totalVatAmount + eurTotals.totalVatAmount) * 100) / 100,
          currency: primaryCurr
        };
      }
    } else {
      totals = {
        totalGrossAmount: parseLocaleNumber(payload.totalGrossAmount) || 0,
        totalVatAmount: parseLocaleNumber(payload.totalVatAmount) || 0,
        currency: payload.currency || 'PLN'
      };
    }

    const sanitizedDocuments = payload.documents?.map((doc) => ({
      ...doc,
      grossAmount: parseLocaleNumber(doc.grossAmount) ?? doc.grossAmount,
      vatAmount: parseLocaleNumber(doc.vatAmount) ?? doc.vatAmount,
      originalAmount: parseLocaleNumber(doc.originalAmount) ?? doc.originalAmount,
      originalVatAmount: parseLocaleNumber(doc.originalVatAmount) ?? doc.originalVatAmount
    }));
    const requestBody: any = {
      ...payload,
      ...totals,
      documents: sanitizedDocuments || payload.documents,
      requestedAmountPLN: payload.requestType === 'ADVANCE_PAYMENT' ? totals.totalGrossAmount : parseLocaleNumber(payload.requestedAmountPLN),
      delegationTotalAmount: payload.requestType === 'DELEGATION_SETTLEMENT' ? totals.totalGrossAmount : parseLocaleNumber(payload.delegationTotalAmount),
      status: targetStatus,
      currency: totals.currency || payload.currency || 'PLN'
    };

    let savedReq: FinancialRequest | null = null;
    let apiError: any = null;

    // 1. Persist via backend API (server is the single source of truth)
    if (payload.requestId) {
      const patchAttempts: Array<() => Promise<any>> = [
        () => this.api.patchResource(this.getRequestApiPath(payload.requestId!), { body: requestBody }),
        () =>
          this.api.patchResource('requests', {
            params: { id: payload.requestId! },
            body: requestBody
          }),
        () =>
          this.api.patchResource(['requests', encodeURIComponent(payload.requestId!)], {
            body: requestBody
          })
      ];

      let updatedRaw: any = null;
      for (let i = 0; i < patchAttempts.length; i++) {
        try {
          updatedRaw = await patchAttempts[i]();
          apiError = null;
          break;
        } catch (err: any) {
          apiError = err;
          if (
            this.isRequestNotFoundError(err) ||
            this.isAuthError(err) ||
            (err?.status ?? err?.statusCode) === 0
          ) {
            break;
          }
        }
      }

      if (updatedRaw) {
        savedReq = new FinancialRequest(updatedRaw);
      } else if (apiError && this.isRequestNotFoundError(apiError)) {
        console.warn('Draft/request not found on backend API', apiError);
        await this.removeRequestFromCache(payload.requestId);
        throw new Error('REQUESTS.DRAFT_NOT_FOUND_ON_SERVER');
      } else if (apiError) {
        console.warn('Failed to patch request on backend API', apiError);
      }
    } else {
      try {
        const createdRaw = await this.api.postResource('requests', { body: requestBody });
        if (createdRaw) {
          savedReq = new FinancialRequest(createdRaw);
        }
      } catch (err) {
        console.warn('Failed to post new request to backend API', err);
        apiError = err;
      }
    }

    // 2. If API succeeded, update local storage cache and reload
    if (savedReq) {
      const idx = rawList.findIndex((r) => r.requestId === payload.requestId || r.requestId === savedReq!.requestId);
      if (idx >= 0) {
        rawList[idx] = savedReq;
      } else {
        rawList.unshift(savedReq);
      }
      await storage.set(REQUESTS_STORAGE_KEY, rawList);
      this.upsertInAllRequestsState(savedReq);
      await this.loadMyRequests();
      return savedReq;
    }

    // Never silently fall back to local storage for any request status
    throw new Error(this.extractApiErrorMessage(apiError));
  }

  /**
   * Delete a request (allowed ONLY when DRAFT and owned by user)
   */
  public async deleteDraft(requestId: string): Promise<boolean> {
    const user = this.appService.currentUser;
    if (!user) return false;

    const deleteAttempts: Array<() => Promise<any>> = [
      () => this.api.deleteResource(this.getRequestApiPath(requestId)),
      () => this.api.deleteResource('requests', { params: { id: requestId } }),
      () => this.api.deleteResource(['requests', encodeURIComponent(requestId)])
    ];

    let deleteError: any = null;
    for (let i = 0; i < deleteAttempts.length; i++) {
      try {
        await deleteAttempts[i]();
        deleteError = null;
        break;
      } catch (err: any) {
        deleteError = err;
        if (
          this.isRequestNotFoundError(err) ||
          this.isAuthError(err) ||
          (err?.status ?? err?.statusCode) === 0
        ) {
          break;
        }
      }
    }

    if (deleteError && !this.isRequestNotFoundError(deleteError)) {
      console.warn('Failed to delete draft from backend API', deleteError);
      throw new Error(this.extractApiErrorMessage(deleteError));
    }

    await this.removeRequestFromCache(requestId);
    await this.loadMyRequests();
    return true;
  }
}
