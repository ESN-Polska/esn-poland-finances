import { DynamoDB, HandledError, ResourceController, S3, SES } from 'idea-aws';
import { AnnualBudget } from '../models/annual-budget.model';
import { DocumentRecord, isDocumentNeedingCoding, isDocumentOverdue, sanitizeDocumentRecordForDynamo } from '../models/accounting-document.model';
import {
  AppPermission,
  Configurations,
  EmailTemplateTypes,
  FISCAL_YEAR_MIN,
  formatSenderName
} from '../models/configurations.model';
import { isValidPolishNip, normalizeNipList } from '../models/nip.util';
import {
  AdvanceRecord,
  AdvanceSettlementExpenseItem,
  AdvanceSettlementHistoryEntry,
  AdvanceSettlementRequest,
  AdvanceSettlementRequestStatus,
  canUserSubmitAdvanceSettlement,
  DelegationRecord,
  DocumentCompensationRecord,
  extractIsoYear,
  getCompensationEffectiveDate,
  GrantRecord,
  isAdvanceOwnedByUser,
  isDelegationOwnedByUser,
  isGrantVisibleInYear,
  isTermDepositVisibleInYear,
  MeetingFolderRecord,
  MeetingRecord,
  normalizeAdvanceSettlementRequest,
  resolveDelegationGrantBaseAmount,
  resolveDelegationPayoutBaseDate,
  SectionProfileRecord,
  SectionSubAccount,
  SubledgerLinkedTxSummary,
  SummaryCountersResponse,
  SummaryMonthlyTxAggregate,
  getSectionOriginYear
} from '../models/subledgers.model';
import { projectSectionsForYear } from '../models/section-execution.util';
import {
  assertNoSettledGrantLinksOnDelete,
  hydrateGrantsWithExecution,
  loadAllGrantRecords,
  resolveGrantPayoutTransactionsAndRates,
  syncDirectGrantCostAssignment,
  validateAndPrepareEntityGrantAllocations
} from '../services/grantBackendHelper';
import { resolveUserNotificationEmail, User } from '../models/user.model';
import { applyLiveSubBudgetsExecution } from '../services/budgetExecution';
import {
  invalidateBudgetExecutionCache,
  invalidateBudgetExecutionCacheForAllYears,
  isExecutionCacheSubledgerType,
  loadOrComputeLiveSubBudgetsExecution,
  loadOrComputeSectionsAcrossYearsCached
} from '../services/budgetExecutionCache';
import { BankTransactionRecord, isCashTransaction } from '../models/cashflow-transaction.model';
import { FiscalMonthlyReport } from '../models/fiscal-report.model';
import { InternalTransfer } from '../models/subledgers.model';
import {
  buildPortalTabAccessSummary,
  canPreviewAllAssignedContexts,
  filterAccessiblePortalMeetings,
  isSubBudgetVisibleInPortal,
  resolveAccessibleSections,
  resolveViewerHandlesToUserIds,
  userHasSectionAccess,
  userHasSubBudgetAccess
} from '../services/assignedBudgetsAccess';
import {
  buildScopedSectionItems,
  buildScopedSubBudgetItems
} from '../services/linkedContextItems';
import {
  checkSubledgerCodesUniqueness,
  checkSubledgerCodeUniqueness
} from '../services/codeUniqueness';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { cascadeYearCodeRenames, CodeRenamePair } from '../services/codeRenameCascade';
import { getWarsawTodayIso, resolveNbpEurRatesForDates } from '../services/nbpExchangeRate';
import {
  assertFinancesWriteAccess,
  canAccessFinancesSubtab,
  canReadSubledgerType as canReadSubledgerTypeForUser,
  FinancesAccessScope,
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  hasAnyFinancesReadPermission,
  hasAnyFinancesSubtabAccess,
  hasFinancesViewAllAccess,
  hasFinancesWriteAccess,
  isUserBlocked,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import {
  applyDocsSummaryToAdvance,
  syncAdvanceToTransactions,
  syncCompensationToDocuments,
  syncDelegationToAdvances,
  syncDelegationToTransaction,
  unlinkDeletedAdvanceFromDelegations,
  unlinkDeletedAdvanceFromDocuments,
  unlinkDeletedDelegationFromDocuments
} from '../services/financesSync';
import { cleanupRemovedAttachmentsFromS3, isS3KeyUploadedByUser, subledgerContainsS3Key } from '../services/attachmentCleanup';
import { buildOcrCacheKey } from '../services/documentOcrService';
import { signS3GetUrl } from '../services/s3SignedUrls';
import { querySubledgersByType } from '../utils/ddbHelpers';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';
import { ensureSesTemplateExists, resolveEmailLogoUrl } from '../services/sesTemplates';
import { logSesEmailSent } from '../services/sesEmailLogger';
import { isEmailInBlockList } from './sesNotifications';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;
const APP_DOMAIN = process.env.APP_DOMAIN || 'finances.esn-poland.link';
const BASE_URL = `https://${APP_DOMAIN}`;
const S3_ASSETS_FOLDER = process.env.S3_ASSETS_FOLDER || `assets/${STAGE}`;
const SES_CONFIG = {
  source: process.env.SES_SOURCE_ADDRESS || 'no-reply@esn-poland.link',
  sourceArn: process.env.SES_IDENTITY_ARN,
  region: process.env.SES_REGION
};

const DDB_TABLES = {
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox,
  requests: process.env.DDB_TABLE_financial_requests,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  budgets: process.env.DDB_TABLE_annual_budgets || `${PROJECT}-${STAGE}-annual_budgets`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  configurations: process.env.DDB_TABLE_configurations,
  users: process.env.DDB_TABLE_users
};

const ddb = new DynamoDB();
const s3 = new S3();
const ses = new SES();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new FinancialSubledgersRC(ev, cb).handleRequest();

class FinancialSubledgersRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
  }

  private isTruthyQueryParam(name: string): boolean {
    const raw = String((this.queryParams as any)?.[name] || '').trim().toLowerCase();
    return raw === '1' || raw === 'true';
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';

    const typeParam = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    const bodyType = (this.body as any)?.subledgerType;
    const isPortalRead =
      isReadMethod &&
      !this.user.isGuest &&
      (typeParam === 'assigned_contexts' ||
        typeParam === 'assigned_contexts_access' ||
        typeParam === 'assigned_context_items' ||
        typeParam === 'my_advances' ||
        typeParam === 'my_delegations');

    const isMyAdvanceSettlementWrite =
      !isReadMethod &&
      !this.user.isGuest &&
      (typeParam === 'my_advances_settlement' ||
        bodyType === 'my_advances_settlement');

    const canView =
      hasFinancesViewAllAccess(this.user) ||
      isPortalRead ||
      isMyAdvanceSettlementWrite ||
      (isReadMethod && this.canReadSubledgerType(typeParam)) ||
      (!isReadMethod && hasFinancesWriteAccess(this.user));

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (!isReadMethod && !isMyAdvanceSettlementWrite) {
      if (!hasAnyFinancesSubtabAccess(this.user)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required');
      }
      const cleanTypeParam = typeof typeParam === 'string' ? typeParam.trim() : '';
      const cleanBodyType = typeof bodyType === 'string' ? bodyType.trim() : '';
      if (cleanTypeParam && cleanBodyType && cleanTypeParam.toLowerCase() !== cleanBodyType.toLowerCase()) {
        this.returnStatusCode = 400;
        throw new HandledError('Subledger type mismatch between path/query and body');
      }
      const targetWriteType = cleanBodyType || cleanTypeParam;
      if (targetWriteType) {
        const writeScope = this.subledgerTypeToScope(targetWriteType);
        if (!writeScope) {
          this.returnStatusCode = 400;
          throw new HandledError(`Unsupported or non-writable subledgerType: ${targetWriteType}`);
        }
        this.assertWriteAccess(writeScope);
      } else if (httpMethod !== 'DELETE') {
        this.returnStatusCode = 400;
        throw new HandledError('subledgerType is required');
      }
    }
  }

  private subledgerTypeToScope(typeParam?: string): FinancesAccessScope | undefined {
    const t = String(typeParam || '').trim().toLowerCase();
    switch (t) {
      case 'sections':
      case 'section_profile':
        return 'SECTIONS';
      case 'meetings':
      case 'meeting_folders':
        return 'SUB_BUDGETS';
      case 'advances':
      case 'advance_settlement_action':
        return 'ADVANCES';
      case 'delegations':
        return 'DELEGATIONS';
      case 'grants':
      case 'grant_cost_assignment':
        return 'GRANTS';
      case 'transfers':
        return 'INTERNAL';
      case 'deposits':
        return 'DEPOSITS';
      case 'compensations':
        return 'DOCUMENTS';
      case 'reconciliation':
        return 'BUDGET';
      default:
        return undefined;
    }
  }

  private assertWriteAccess(scope?: FinancesAccessScope): void {
    assertFinancesWriteAccess(this.user, {
      ...(scope ? { scope } : {}),
      onStatusCode: status => {
        this.returnStatusCode = status;
      }
    });
  }

  private canReadSubledgerType(typeParam?: string): boolean {
    return canReadSubledgerTypeForUser(this.user, typeParam, {
      allowByIdWithoutType: Boolean((this.pathParameters as any)?.id),
      defaultAllow: false
    });
  }

  private hasFullDocumentView(): boolean {
    if (!this.user) return false;
    return hasFinancesViewAllAccess(this.user) || canAccessFinancesSubtab(this.user, 'DOCUMENTS');
  }

  private toLinkedTxSummary(t: any): SubledgerLinkedTxSummary {
    return {
      id: String(t.id),
      bookingDate: t.bookingDate || undefined,
      operationDate: t.operationDate || undefined,
      transferTitle: t.transferTitle || t.title || undefined,
      partyName: t.partyName || undefined,
      amount: t.amount !== undefined && t.amount !== null ? Number(t.amount) : undefined,
      currency: t.currency || undefined
    };
  }

  private async loadLinkedTxSummaryMapForYear(
    year: number,
    neededTxIds?: Iterable<string>
  ): Promise<Map<string, SubledgerLinkedTxSummary>> {
    const rawTxs: any[] = await ddb
      .query({
        TableName: DDB_TABLES.transactions,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': year }
      })
      .catch(() => []);
    const map = new Map<string, SubledgerLinkedTxSummary>();
    for (const t of rawTxs || []) {
      if (!t?.id) continue;
      map.set(String(t.id), this.toLinkedTxSummary(t));
    }

    if (neededTxIds) {
      const missingIds = Array.from(
        new Set(
          Array.from(neededTxIds)
            .map((id) => String(id || '').trim())
            .filter((id) => Boolean(id) && !map.has(id))
        )
      );
      if (missingIds.length > 0) {
        const BATCH_SIZE = 15;
        for (let i = 0; i < missingIds.length; i += BATCH_SIZE) {
          const batch = missingIds.slice(i, i + BATCH_SIZE);
          const fetched = await Promise.all(
            batch.map((id) =>
              ddb
                .get({
                  TableName: DDB_TABLES.transactions,
                  Key: { id }
                })
                .catch(() => null)
            )
          );
          for (const tx of fetched) {
            if (tx?.id) {
              map.set(String(tx.id), this.toLinkedTxSummary(tx));
            }
          }
        }
      }
    }

    return map;
  }

  private extractTxMonth(tx: any, year: number): number | null {
    const dateStr = String(tx?.bookingDate || tx?.operationDate || '').trim();
    if (!dateStr) return null;

    const isoMatch = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
      const y = parseInt(isoMatch[1], 10);
      const m = parseInt(isoMatch[2], 10);
      if (y === year && m >= 1 && m <= 12) return m;
    }

    const euMatch = dateStr.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
    if (euMatch) {
      const y = parseInt(euMatch[3], 10);
      const m = parseInt(euMatch[2], 10);
      if (y === year && m >= 1 && m <= 12) return m;
    }

    const d = new Date(dateStr);
    if (!isNaN(d.getTime()) && d.getFullYear() === year) {
      return d.getMonth() + 1;
    }
    return null;
  }

  private async computeSummaryCounters(year: number): Promise<SummaryCountersResponse> {
    const todayIso = getWarsawTodayIso();
    const isGrossMode = this.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
    const hasViewAll = hasFinancesViewAllAccess(this.user);
    const canBank = hasViewAll || canAccessFinancesSubtab(this.user, 'TRANSACTIONS_BANK');
    const canCash = hasViewAll || canAccessFinancesSubtab(this.user, 'TRANSACTIONS_CASH');
    const canTxs = canBank || canCash;
    const canDocs = this.hasFullDocumentView();
    const fullDocView = this.hasFullDocumentView();
    const canAdvances = Boolean(
      this.user && (hasViewAll || canAccessFinancesSubtab(this.user, 'ADVANCES'))
    );

    const [rawTxs, rawDocs, rawAdvances] = await Promise.all([
      canTxs
        ? ddb
            .query({
              TableName: DDB_TABLES.transactions,
              IndexName: 'byYear',
              KeyConditionExpression: '#yr = :year',
              ExpressionAttributeNames: { '#yr': 'year' },
              ExpressionAttributeValues: { ':year': year }
            })
            .catch(() => [])
        : Promise.resolve([]),
      canDocs
        ? ddb
            .query({
              TableName: DDB_TABLES.documents,
              IndexName: 'byYear',
              KeyConditionExpression: '#yr = :year',
              ExpressionAttributeNames: { '#yr': 'year' },
              ExpressionAttributeValues: { ':year': year }
            })
            .catch(() => [])
        : Promise.resolve([]),
      canAdvances
        ? ddb
            .query({
              TableName: DDB_TABLES.subledgers,
              IndexName: 'byYearType',
              KeyConditionExpression: '#yr = :year AND #tp = :type',
              ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
              ExpressionAttributeValues: { ':year': year, ':type': 'advances' }
            })
            .catch(() => [])
        : Promise.resolve([])
    ]);

    let needsCodingDocsCount = 0;
    let overdueDocsCount = 0;
    let flaggedDocsCount = 0;
    for (const rawD of rawDocs || []) {
      const doc = new DocumentRecord(rawD);
      if (!fullDocView && doc.documentType !== 'REVENUE') continue;
      if (isDocumentNeedingCoding(doc)) needsCodingDocsCount++;
      if (isDocumentOverdue(doc, isGrossMode, todayIso)) overdueDocsCount++;
      if (doc.isFlagged) flaggedDocsCount++;
    }

    let unsettledTxCount = 0;
    let discrepancyTxCount = 0;
    let flaggedTxCount = 0;
    let lastImportedBookingDate: string | null = null;
    const txs = (rawTxs || []).map((t) => new BankTransactionRecord(t));
    const scopedTxs = txs.filter((t) => (isCashTransaction(t) ? canCash : canBank));
    for (const tx of scopedTxs) {
      if (tx.settlementStatus !== 'SETTLED') unsettledTxCount++;
      if (tx.reconciliationStatus === 'DISCREPANCY') discrepancyTxCount++;
      if (tx.isFlagged) flaggedTxCount++;
    }

    // Isolate cash desk entries from bank statement reconciliation & monthly bank flow
    const bankTxs = canBank ? txs.filter((t) => !isCashTransaction(t)) : [];
    for (const tx of bankTxs) {
      const bd = tx.bookingDate || '';
      if (bd && (!lastImportedBookingDate || bd > lastImportedBookingDate)) {
        lastImportedBookingDate = bd;
      }
    }

    const sortedTxs = [...bankTxs].sort((a, b) => {
      const dateA = a.bookingDate || a.operationDate || '';
      const dateB = b.bookingDate || b.operationDate || '';
      const dateCmp = dateA.localeCompare(dateB);
      if (dateCmp !== 0) return dateCmp;
      return (b.statementSequenceNumber || 0) - (a.statementSequenceNumber || 0);
    });

    const txsByMonthPln = new Map<number, BankTransactionRecord[]>();
    const txsByMonthEur = new Map<number, BankTransactionRecord[]>();
    for (const tx of sortedTxs) {
      const month = this.extractTxMonth(tx, year);
      if (!month) continue;
      const curr = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
      const targetMap = curr === 'PLN' ? txsByMonthPln : txsByMonthEur;
      if (!targetMap.has(month)) targetMap.set(month, []);
      targetMap.get(month)!.push(tx);
    }

    const aggregateCurrencyMonth = (monthTxs: BankTransactionRecord[]) => {
      let inflows = 0;
      let outflows = 0;
      for (const t of monthTxs) {
        const amt = Number(t.amount) || 0;
        if (amt > 0) inflows += amt;
        else outflows += Math.abs(amt);
      }
      const firstTxOpeningFallback =
        monthTxs.length > 0 && monthTxs[0].balanceAfter !== undefined && monthTxs[0].balanceAfter !== null
          ? Math.round((Number(monthTxs[0].balanceAfter) - (Number(monthTxs[0].amount) || 0)) * 100) / 100
          : undefined;
      return {
        inflows: Math.round(inflows * 100) / 100,
        outflows: Math.round(outflows * 100) / 100,
        firstTxOpeningFallback
      };
    };

    const monthlyTxSummary: SummaryMonthlyTxAggregate[] = [];
    for (let m = 1; m <= 12; m++) {
      const pln = aggregateCurrencyMonth(txsByMonthPln.get(m) || []);
      const eur = aggregateCurrencyMonth(txsByMonthEur.get(m) || []);

      monthlyTxSummary.push({
        month: m,
        plnInflows: pln.inflows,
        plnOutflows: pln.outflows,
        ...(pln.firstTxOpeningFallback !== undefined ? { plnFirstTxOpeningFallback: pln.firstTxOpeningFallback } : {}),
        eurInflows: eur.inflows,
        eurOutflows: eur.outflows,
        ...(eur.firstTxOpeningFallback !== undefined ? { eurFirstTxOpeningFallback: eur.firstTxOpeningFallback } : {})
      });
    }

    let openAdvancesCount = 0;
    if (canAdvances && rawAdvances && rawAdvances.length > 0) {
      const enriched = await this.enrichAdvancesWithDocuments(
        rawAdvances,
        year,
        canDocs ? rawDocs : undefined
      );
      for (const adv of enriched) {
        if (adv && !adv.isSettled) openAdvancesCount++;
      }
    }

    return {
      year,
      needsCodingDocsCount,
      overdueDocsCount,
      flaggedDocsCount,
      unsettledTxCount,
      discrepancyTxCount,
      flaggedTxCount,
      openAdvancesCount,
      lastImportedBookingDate,
      monthlyTxSummary
    };
  }

  private async loadSectionProfilesMap(): Promise<Map<string, SectionProfileRecord>> {
    const profiles: any[] = await ddb
      .query({
        TableName: DDB_TABLES.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': 0, ':type': 'section_profile' }
      })
      .catch(() => []);

    const map = new Map<string, SectionProfileRecord>();
    for (const p of profiles || []) {
      const rec = new SectionProfileRecord(p);
      if (rec.sectionCode) {
        map.set(rec.sectionCode.toLowerCase(), rec);
      }
    }
    return map;
  }

  private mergeSectionProfiles(items: any[], profileMap: Map<string, SectionProfileRecord>): any[] {
    if (!profileMap.size) return items;
    return items.map((item) => {
      const code = String(item.sectionCode || item.code || '').trim().toLowerCase();
      const profile = code ? profileMap.get(code) : undefined;
      if (!profile) return item;
      return {
        ...item,
        esnAccountsSectionCode: profile.esnAccountsSectionCode || item.esnAccountsSectionCode || undefined,
        sectionNips: profile.sectionNips?.length ? profile.sectionNips : item.sectionNips || [],
        universityName: profile.universityName || item.universityName || '',
        universityNips: profile.universityNips?.length ? profile.universityNips : item.universityNips || []
      };
    });
  }

  private async signAttachmentItem(att: any): Promise<void> {
    if (att?.s3Key) {
      try {
        att.url = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.s3Key);
      } catch {
        // Preserve existing url if presigning fails
      }
    }
  }

  private async signReconciliationAttachments(record: any): Promise<any> {
    if (!record || record.subledgerType !== 'reconciliation' || !Array.isArray(record.months)) {
      return record;
    }
    const tasks: Promise<void>[] = [];
    for (const month of record.months) {
      if (month?.plnStatementAttachment) {
        tasks.push(this.signAttachmentItem(month.plnStatementAttachment));
      }
      if (month?.eurStatementAttachment) {
        tasks.push(this.signAttachmentItem(month.eurStatementAttachment));
      }
    }
    await Promise.all(tasks);
    return record;
  }

  private async signDelegationAttachments(record: any): Promise<any> {
    if (!record || record.subledgerType !== 'delegations') return record;
    const tasks: Promise<void>[] = [];
    if (record.delegationFormAttachment) {
      tasks.push(this.signAttachmentItem(record.delegationFormAttachment));
    }
    for (const att of record.ticketAttachments || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    for (const att of record.otherReceipts || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    await Promise.all(tasks);
    return record;
  }

  private async signGrantAttachments(record: any): Promise<any> {
    if (!record || record.subledgerType !== 'grants') return record;
    const tasks: Promise<void>[] = [];
    for (const att of record.offerAttachments || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    for (const att of record.contractAttachments || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    for (const att of record.reportAttachments || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    await Promise.all(tasks);
    return record;
  }

  private resolveGrantOpenCheckYear(record: any, existing?: any): number {
    const candidates = [
      Number(record?.year),
      Number(existing?.year),
      extractIsoYear(record?.endDate),
      extractIsoYear(existing?.endDate),
      extractIsoYear(record?.settledDate),
      extractIsoYear(existing?.settledDate)
    ].filter((y): y is number => Number.isFinite(y) && y > 1900);
    return candidates.length > 0 ? Math.max(...candidates) : new Date().getFullYear();
  }

  private async enrichAdvancesWithDocuments(
    advancesRaw: any[],
    year: number,
    preloadedYearDocs?: any[]
  ): Promise<any[]> {
    if (!advancesRaw || advancesRaw.length === 0) return [];
    const years = [year - 1, year, year + 1].filter((y) => y > 1990);
    const [fallbackRate, yearDocs, yearDelegations] = await Promise.all([
      this.getFallbackEurRateForYear(year),
      Promise.all(
        years.map((yr) =>
          yr === year && Array.isArray(preloadedYearDocs)
            ? Promise.resolve(preloadedYearDocs)
            : ddb
                .query({
                  TableName: DDB_TABLES.documents,
                  IndexName: 'byYear',
                  KeyConditionExpression: '#yr = :year',
                  ExpressionAttributeNames: { '#yr': 'year' },
                  ExpressionAttributeValues: { ':year': yr }
                })
                .catch(() => [])
        )
      ),
      Promise.all(
        years.map((yr) =>
          ddb
            .query({
              TableName: DDB_TABLES.subledgers,
              IndexName: 'byYearType',
              KeyConditionExpression: '#yr = :year AND #tp = :type',
              ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
              ExpressionAttributeValues: { ':year': yr, ':type': 'delegations' }
            })
            .catch(() => [])
        )
      )
    ]);

    const docMap = new Map<string, DocumentRecord>();
    for (const list of yearDocs) {
      for (const rawD of list || []) {
        if (!rawD?.id || docMap.has(rawD.id)) continue;
        docMap.set(rawD.id, new DocumentRecord(rawD));
      }
    }

    const docsByAdvance = new Map<string, DocumentRecord[]>();
    for (const doc of Array.from(docMap.values())) {
      if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
      if (doc.paymentOrigin !== 'ADVANCE') continue;
      const advId = doc.linkedAdvanceId || doc.advanceId;
      if (!advId) continue;
      const arr = docsByAdvance.get(advId) || [];
      arr.push(doc);
      docsByAdvance.set(advId, arr);
    }

    const delMap = new Map<string, DelegationRecord>();
    for (const list of yearDelegations) {
      for (const rawDel of list || []) {
        if (!rawDel?.id || delMap.has(rawDel.id)) continue;
        delMap.set(rawDel.id, new DelegationRecord(rawDel));
      }
    }

    const delsByAdvance = new Map<string, DelegationRecord[]>();
    for (const del of Array.from(delMap.values())) {
      if (del.paymentOrigin !== 'ADVANCE' || !del.linkedAdvanceId) continue;
      const arr = delsByAdvance.get(del.linkedAdvanceId) || [];
      arr.push(del);
      delsByAdvance.set(del.linkedAdvanceId, arr);
    }

    const eurDates: string[] = [];
    for (const raw of advancesRaw) {
      if (String(raw?.currency || 'PLN').toUpperCase() !== 'EUR') continue;
      if (raw.payoutDate) eurDates.push(String(raw.payoutDate).substring(0, 10));
      if (raw.settledDate) eurDates.push(String(raw.settledDate).substring(0, 10));
    }
    for (const doc of Array.from(docMap.values())) {
      if (doc.paymentOrigin === 'ADVANCE' && (doc.saleDate || doc.issuedOn)) {
        eurDates.push(String(doc.saleDate || doc.issuedOn).substring(0, 10));
      }
    }
    const eurRatesMap = eurDates.length > 0
      ? await resolveNbpEurRatesForDates(eurDates).catch(() => new Map())
      : new Map();

    return advancesRaw.map((raw) => {
      const adv = new AdvanceRecord(raw);
      const matchedDocs = (docsByAdvance.get(adv.id) || []).sort((a, b) =>
        (b.issuedOn || '').localeCompare(a.issuedOn || '')
      );
      const matchedDels = (delsByAdvance.get(adv.id) || []).sort((a, b) =>
        (b.settledDate || b.receivedDate || '').localeCompare(
          a.settledDate || a.receivedDate || ''
        )
      );
      applyDocsSummaryToAdvance(adv, matchedDocs, fallbackRate, matchedDels);
      if ((adv.currency || 'PLN').toUpperCase() === 'EUR') {
        const pDate = (adv.payoutDate || '').substring(0, 10);
        const pFx = pDate ? eurRatesMap.get(pDate) : null;
        if (pFx) {
          adv.payoutExchangeRate = pFx.rate;
          adv.payoutExchangeDate = pFx.date;
        }
        const effSettleDate =
          (adv.settledDate || '').substring(0, 10) ||
          (adv.isSettled && matchedDocs[0] ? (matchedDocs[0].saleDate || matchedDocs[0].issuedOn || '').substring(0, 10) : '');
        const sFx = effSettleDate ? eurRatesMap.get(effSettleDate) : null;
        if (sFx) {
          adv.settlementExchangeRate = sFx.rate;
          adv.settlementExchangeDate = sFx.date;
        }
      }
      return {
        ...raw,
        ...JSON.parse(JSON.stringify(adv)),
        subledgerType: 'advances'
      };
    });
  }

  private async getFallbackEurRateForYear(year: number): Promise<number> {
    if (!year || isNaN(year)) return 1;
    const budget = await ddb
      .get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      })
      .catch(() => null);
    return Number(budget?.openingBalances?.eurExchangeRate) || 1;
  }

  private getPortalCandidateYears(extraYear?: number): number[] {
    const currentYear = new Date().getFullYear();
    const firstYearRaw = Number(this.configurations?.financesConfig?.firstYear);
    const startYear = Number.isFinite(firstYearRaw) && firstYearRaw >= FISCAL_YEAR_MIN ? Math.min(firstYearRaw, currentYear) : currentYear - 2;
    const endYear = Math.max(currentYear + 1, Number.isFinite(extraYear) && extraYear! >= FISCAL_YEAR_MIN ? extraYear! : 0);
    const years: number[] = [];
    for (let y = startYear; y <= endYear; y++) {
      years.push(y);
    }
    return years;
  }

  private async queryYearSubledger(yr: number, subledgerType: string): Promise<any[]> {
    return await ddb
      .query({
        TableName: DDB_TABLES.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': yr, ':type': subledgerType }
      })
      .catch(() => []);
  }

  private async queryDocumentsAcrossAdjacentYears(yr: number): Promise<DocumentRecord[]> {
    const docYears = [yr - 1, yr, yr + 1].filter((y) => y >= FISCAL_YEAR_MIN);
    const lists = await Promise.all(
      docYears.map((y) =>
        ddb
          .query({
            TableName: DDB_TABLES.documents,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': y }
          })
          .catch(() => [])
      )
    );
    const docMap = new Map<string, DocumentRecord>();
    for (const list of lists) {
      for (const rawD of list || []) {
        if (rawD?.id && !docMap.has(rawD.id)) {
          docMap.set(rawD.id, new DocumentRecord(rawD));
        }
      }
    }
    return Array.from(docMap.values());
  }

  private async signS3AttachmentKey(s3Key: string): Promise<string | undefined> {
    if (!s3Key) return undefined;
    try {
      return await signS3GetUrl(s3, S3_BUCKET_MEDIA, s3Key);
    } catch {
      return undefined;
    }
  }

  private async getAssignedContextsAccessResponse(): Promise<any> {
    const user = this.user!;
    const years = this.getPortalCandidateYears();
    const canPreviewAll = canPreviewAllAssignedContexts(user);
    const needSections = canPreviewAll || this.configurations?.sectionPortalConfig?.enabled !== false;
    const needMeetings = canPreviewAll || this.configurations?.budgetPortalConfig?.enabled !== false;

    const [profileMap, rawAllSections, meetingLists] = await Promise.all([
      needSections ? this.loadSectionProfilesMap() : Promise.resolve(new Map<string, SectionProfileRecord>()),
      needSections ? querySubledgersByType(ddb, DDB_TABLES.subledgers, 'sections') : Promise.resolve([]),
      needMeetings ? Promise.all(years.map((yr) => this.queryYearSubledger(yr, 'meetings'))) : Promise.resolve([])
    ]);

    const rawSectionModels = (rawAllSections || []).map((s: any) => new SectionSubAccount(s));
    const allSections = years.flatMap((yr) => projectSectionsForYear(rawSectionModels, yr, profileMap));
    const allMeetings = meetingLists.flat().map((m: any) => new MeetingRecord(m));

    return buildPortalTabAccessSummary({
      user,
      allSections,
      allMeetings,
      configurations: this.configurations
    });
  }

  private async getAssignedContextsResponse(): Promise<any> {
    const user = this.user!;
    const previewRequested = String((this.queryParams as any)?.previewAll || '') === '1';
    const allowPreviewAll = previewRequested && canPreviewAllAssignedContexts(user);
    const requestedYear = parseInt((this.queryParams as any)?.year, 10);
    const requestedSectionCode = String((this.queryParams as any)?.sectionCode || '').trim().toLowerCase();
    const years = this.getPortalCandidateYears(isNaN(requestedYear) ? undefined : requestedYear);

    const [profileMap, meetingLists] = await Promise.all([
      this.loadSectionProfilesMap(),
      Promise.all(years.map((yr) => this.queryYearSubledger(yr, 'meetings')))
    ]);

    const isGrossMode = this.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';

    const allMeetings = meetingLists.flat().map((m: any) => new MeetingRecord(m));
    const accessibleMeetingsRaw = filterAccessiblePortalMeetings({
      user,
      allMeetings,
      configurations: this.configurations,
      previewAll: allowPreviewAll
    });

    const meetingsByYear = new Map<number, MeetingRecord[]>();
    for (const m of accessibleMeetingsRaw) {
      const list = meetingsByYear.get(m.year) || [];
      list.push(m);
      meetingsByYear.set(m.year, list);
    }

    const computedSubBudgets: MeetingRecord[] = [];
    const skipMeetingsExec = Boolean(requestedSectionCode);
    const [allComputedSections] = await Promise.all([
      loadOrComputeSectionsAcrossYearsCached(ddb, DDB_TABLES, {
        years,
        profileMap,
        isGrossMode,
        todayIso: getWarsawTodayIso()
      }),
      skipMeetingsExec
        ? Promise.resolve([])
        : Promise.all(
            Array.from(meetingsByYear.entries()).map(async ([yr, group]) => {
              const allYearList = allMeetings.filter((m) => m.year === yr);
              const computed = await loadOrComputeLiveSubBudgetsExecution(
                ddb,
                DDB_TABLES,
                group,
                yr,
                () => this.getFallbackEurRateForYear(yr),
                this.configurations,
                allYearList
              );
              computedSubBudgets.push(...computed);
            })
          )
    ]);

    const accessibleSections = resolveAccessibleSections({
      user,
      allSections: allComputedSections,
      configurations: this.configurations,
      previewAll: allowPreviewAll
    });

    computedSubBudgets.sort((a, b) => {
      if (b.year !== a.year) return b.year - a.year;
      return (a.name || '').localeCompare(b.name || '', 'pl');
    });

    return {
      canPreviewAll: canPreviewAllAssignedContexts(user),
      isPreviewingAll: allowPreviewAll,
      hasAnySections: allComputedSections.length > 0,
      hasAnySubBudgets: allMeetings.length > 0,
      sections: accessibleSections.map((entry) => {
        const targetYear =
          requestedSectionCode === entry.sectionCode.toLowerCase() &&
          !isNaN(requestedYear) &&
          entry.sectionsByYear.has(requestedYear)
            ? requestedYear
            : entry.latestYear;
        return {
          sectionCode: entry.sectionCode,
          sectionName: entry.sectionName,
          esnAccountsSectionCode: entry.esnAccountsSectionCode,
          availableYears: entry.availableYears,
          selectedYear: targetYear,
          isActiveLatest: entry.isActiveLatest,
          section: entry.sectionsByYear.get(targetYear)
        };
      }),
      subBudgets: computedSubBudgets
    };
  }

  private async getAssignedContextItemsResponse(): Promise<any> {
    const user = this.user!;
    const kind = String((this.queryParams as any)?.kind || '').toUpperCase();
    const targetId = String((this.queryParams as any)?.targetId || '').trim();
    const yr = parseInt((this.queryParams as any)?.year, 10);
    const previewRequested = String((this.queryParams as any)?.previewAll || '') === '1';
    const allowPreviewAll = previewRequested && canPreviewAllAssignedContexts(user);

    if (!targetId) {
      this.returnStatusCode = 400;
      throw new HandledError('targetId is required');
    }

    const isGrossMode = this.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
    const lang: 'pl' | 'en' = String((this.queryParams as any)?.lang || 'pl').toLowerCase() === 'en' ? 'en' : 'pl';

    if (kind === 'SECTION') {
      if (!yr || isNaN(yr)) {
        this.returnStatusCode = 400;
        throw new HandledError('year is required for SECTION items');
      }
      const candidateYears = this.getPortalCandidateYears(yr).filter((y) => y <= yr);
      const [
        profileMap,
        computedAllSections,
        rawMeetings,
        rawBudget,
        rawTxs,
        rawTransfers,
        rawDelegations,
        docs,
        fallbackEurRate
      ] = await Promise.all([
        this.loadSectionProfilesMap(),
        this.loadSectionProfilesMap().then((pMap) =>
          loadOrComputeSectionsAcrossYearsCached(ddb, DDB_TABLES, {
            years: candidateYears.length > 0 ? candidateYears : [yr],
            profileMap: pMap,
            isGrossMode,
            todayIso: getWarsawTodayIso()
          })
        ),
        this.queryYearSubledger(yr, 'meetings'),
        ddb.get({ TableName: DDB_TABLES.budgets, Key: { year: yr } }).catch(() => null),
        ddb
          .query({
            TableName: DDB_TABLES.transactions,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': yr }
          })
          .catch(() => []),
        this.queryYearSubledger(yr, 'transfers'),
        this.queryYearSubledger(yr, 'delegations'),
        this.queryDocumentsAcrossAdjacentYears(yr),
        this.getFallbackEurRateForYear(yr)
      ]);
      void profileMap;

      const merged = computedAllSections.filter((s) => s.year === yr);
      const targetLower = targetId.toLowerCase();
      const targetSection = merged.find(
        (s) => s.sectionCode.toLowerCase() === targetLower || s.id.toLowerCase() === targetLower
      );
      if (!targetSection) {
        this.returnStatusCode = 404;
        throw new HandledError('Section not found');
      }
      if (!allowPreviewAll && !userHasSectionAccess(user, targetSection.esnAccountsSectionCode, this.configurations)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - no access to this section');
      }

      const skipSign = this.isTruthyQueryParam('skipSign');
      const result = await buildScopedSectionItems({
        year: yr,
        section: targetSection,
        isGrossMode,
        fallbackEurRate,
        transactions: (rawTxs || []).map((t: any) => new BankTransactionRecord(t)),
        transfers: (rawTransfers || []).map((tr: any) => new InternalTransfer(tr)),
        delegations: (rawDelegations || []).map((d: any) => new DelegationRecord(d)),
        documents: docs,
        budget: rawBudget ? new AnnualBudget(rawBudget) : null,
        meetings: (rawMeetings || []).map((m: any) => new MeetingRecord(m)),
        sections: merged,
        lang,
        ...(skipSign ? {} : { signUrlFn: (k: string) => this.signS3AttachmentKey(k) })
      });

      return {
        kind: 'SECTION',
        year: yr,
        sectionCode: targetSection.sectionCode,
        ...result
      };
    }

    if (kind === 'SUB_BUDGET') {
      const rawMeeting = await ddb
        .get({
          TableName: DDB_TABLES.subledgers,
          Key: { id: targetId }
        })
        .catch(() => null);
      if (!rawMeeting || rawMeeting.subledgerType !== 'meetings') {
        this.returnStatusCode = 404;
        throw new HandledError('Sub-budget not found');
      }
      const meeting = new MeetingRecord(rawMeeting);
      if (
        !allowPreviewAll &&
        (!isSubBudgetVisibleInPortal(meeting, this.configurations) ||
          !userHasSubBudgetAccess(user, meeting, this.configurations))
      ) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - no access to this sub-budget');
      }

      const targetYear = Number(meeting.year) || yr || new Date().getFullYear();
      const [
        docs,
        rawTxs,
        rawDelegations,
        rawAdvances,
        rawTransfers,
        rawFiscal,
        rawMeetings,
        rawSections,
        profileMap,
        rawBudget,
        fallbackEurRate
      ] = await Promise.all([
        this.queryDocumentsAcrossAdjacentYears(targetYear),
        ddb
          .query({
            TableName: DDB_TABLES.transactions,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': targetYear }
          })
          .catch(() => []),
        this.queryYearSubledger(targetYear, 'delegations'),
        this.queryYearSubledger(targetYear, 'advances'),
        this.queryYearSubledger(targetYear, 'transfers'),
        DDB_TABLES.fiscalReports
          ? ddb
              .query({
                TableName: DDB_TABLES.fiscalReports,
                IndexName: 'byYear',
                KeyConditionExpression: '#yr = :year',
                ExpressionAttributeNames: { '#yr': 'year' },
                ExpressionAttributeValues: { ':year': targetYear }
              })
              .catch(() => [])
          : Promise.resolve([]),
        this.queryYearSubledger(targetYear, 'meetings'),
        querySubledgersByType(ddb, DDB_TABLES.subledgers, 'sections'),
        this.loadSectionProfilesMap(),
        ddb.get({ TableName: DDB_TABLES.budgets, Key: { year: targetYear } }).catch(() => null),
        this.getFallbackEurRateForYear(targetYear)
      ]);

      const mergedSections = projectSectionsForYear(
        (rawSections || []).map((s: any) => new SectionSubAccount(s)),
        targetYear,
        profileMap
      );

      const skipSign = this.isTruthyQueryParam('skipSign');
      const result = await buildScopedSubBudgetItems({
        year: targetYear,
        meeting,
        isGrossMode,
        fallbackEurRate,
        documents: docs,
        transactions: (rawTxs || []).map((t: any) => new BankTransactionRecord(t)),
        delegations: (rawDelegations || []).map((d: any) => new DelegationRecord(d)),
        advances: (rawAdvances || []).map((a: any) => new AdvanceRecord(a)),
        fiscalReports: (rawFiscal || []).map((r: any) => new FiscalMonthlyReport(r)),
        transfers: (rawTransfers || []).map((tr: any) => new InternalTransfer(tr)),
        budget: rawBudget ? new AnnualBudget(rawBudget) : null,
        meetings: (rawMeetings || []).map((m: any) => new MeetingRecord(m)),
        sections: mergedSections,
        lang,
        ...(skipSign ? {} : { signUrlFn: (k: string) => this.signS3AttachmentKey(k) })
      });

      return {
        kind: 'SUB_BUDGET',
        year: targetYear,
        meetingId: meeting.id,
        ...result
      };
    }

    this.returnStatusCode = 400;
    throw new HandledError('Invalid context kind (expected SECTION or SUB_BUDGET)');
  }

  protected async getResources(): Promise<any> {
    const yearParam = (this.queryParams as any)?.year || (this.pathParameters as any)?.year;
    const type = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    const year = parseInt(yearParam, 10);

    if (type === 'assigned_contexts') {
      return await this.getAssignedContextsResponse();
    }

    if (type === 'assigned_contexts_access') {
      return await this.getAssignedContextsAccessResponse();
    }

    if (type === 'assigned_context_items') {
      return await this.getAssignedContextItemsResponse();
    }

    if (type === 'my_advances') {
      const targetId = (this.pathParameters as any)?.id || (this.queryParams as any)?.id;
      if (targetId) {
        return await this.getMyAdvanceByIdResponse(String(targetId));
      }
      return await this.getMyAdvancesResponse();
    }

    if (type === 'my_delegations') {
      const targetId = (this.pathParameters as any)?.id || (this.queryParams as any)?.id;
      if (targetId) {
        return await this.getMyDelegationByIdResponse(String(targetId));
      }
      return await this.getMyDelegationsResponse();
    }

    if (type === 'closed_year_attachments') {
      const targetYear = !isNaN(year) ? year : new Date().getFullYear();
      const closedEntry = this.configurations?.financesConfig?.closedYears?.[String(targetYear)];
      if (!closedEntry) {
        return {
          year: targetYear,
          isClosed: false,
          financialStatementAttachments: [],
          resolutionAttachments: [],
          auditArchiveAttachments: []
        };
      }
      const cloned = JSON.parse(JSON.stringify(closedEntry));
      await Promise.all([
        ...(cloned.financialStatementAttachments || []).map((a: any) => this.signAttachmentItem(a)),
        ...(cloned.resolutionAttachments || []).map((a: any) => this.signAttachmentItem(a)),
        ...(cloned.auditArchiveAttachments || []).map((a: any) => this.signAttachmentItem(a))
      ]);
      return cloned;
    }

    if (type === 'section_profile') {
      const map = await this.loadSectionProfilesMap();
      return Array.from(map.values());
    }

    if (type === 'deposits' && year && !isNaN(year)) {
      const allDeposits: any[] = await querySubledgersByType(ddb, DDB_TABLES.subledgers, 'deposits');
      const visible = (allDeposits || []).filter((item: any) => isTermDepositVisibleInYear(item, year));
      visible.sort((a, b) => (b.startDate || b.updatedAt || '').localeCompare(a.startDate || a.updatedAt || ''));
      return visible;
    }

    if (type === 'grants') {
      const allGrants = await loadAllGrantRecords(ddb, DDB_TABLES.subledgers);
      const includeAllYears = this.isTruthyQueryParam('includeAllYears');
      const visible =
        year && !isNaN(year) && !includeAllYears
          ? allGrants.filter((g) => isGrantVisibleInYear(g, year))
          : allGrants;

      const skipExecution = this.isTruthyQueryParam('skipExecution');
      const skipSign = this.isTruthyQueryParam('skipSign');

      const hydrated = skipExecution
        ? visible
        : await hydrateGrantsWithExecution({
            ddb,
            tables: DDB_TABLES,
            grants: visible,
            includeLinkedCosts: true
          });

      const plainGrants = hydrated.map((g) => ({
        ...JSON.parse(JSON.stringify(g)),
        subledgerType: 'grants'
      }));

      if (!skipSign) {
        await Promise.all(plainGrants.map((g) => this.signGrantAttachments(g)));
      }

      plainGrants.sort((a, b) =>
        String(b.startDate || b.updatedAt || '').localeCompare(String(a.startDate || a.updatedAt || '')) ||
        String(a.code || '').localeCompare(String(b.code || ''), 'pl')
      );
      return plainGrants;
    }

    if (type === 'summary_counters' && year && !isNaN(year)) {
      return await this.computeSummaryCounters(year);
    }

    if (year && !isNaN(year) && type) {
      const items: any[] = await ddb.query({
        TableName: DDB_TABLES.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': year, ':type': type }
      }).catch(() => []);
      if (items && items.length > 0) {
        items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      }
      if (type === 'meeting_folders' && items) {
        items.sort((a, b) => {
          const orderA = a.displayOrder ?? Number.MAX_SAFE_INTEGER;
          const orderB = b.displayOrder ?? Number.MAX_SAFE_INTEGER;
          if (orderA !== orderB) return orderA - orderB;
          return (a.name || '').localeCompare(b.name || '', 'pl');
        });
        return items;
      }
      if (type === 'sections') {
        const profileMap = await this.loadSectionProfilesMap();
        if (this.isTruthyQueryParam('skipExecution')) {
          const allSections = await querySubledgersByType(ddb, DDB_TABLES.subledgers, 'sections');
          return projectSectionsForYear(
            (allSections || []).map((s: any) => new SectionSubAccount(s)),
            year,
            profileMap
          );
        }
        const candidateYears = this.getPortalCandidateYears(year).filter((y) => y <= year);
        const isGrossMode = this.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
        const computed = await loadOrComputeSectionsAcrossYearsCached(ddb, DDB_TABLES, {
          years: candidateYears.length > 0 ? candidateYears : [year],
          profileMap,
          isGrossMode,
          todayIso: getWarsawTodayIso()
        });
        return computed.filter((s) => s.year === year);
      }
      if (type === 'meetings' && items && items.length > 0) {
        const meetings = items.map((m: any) => new MeetingRecord(m));
        if (this.isTruthyQueryParam('skipExecution')) {
          meetings.sort((a, b) => {
            const orderA = a.displayOrder ?? Number.MAX_SAFE_INTEGER;
            const orderB = b.displayOrder ?? Number.MAX_SAFE_INTEGER;
            if (orderA !== orderB) return orderA - orderB;
            return (a.name || '').localeCompare(b.name || '', 'pl');
          });
          return meetings;
        }
        return await loadOrComputeLiveSubBudgetsExecution(
          ddb,
          DDB_TABLES,
          meetings,
          year,
          () => this.getFallbackEurRateForYear(year),
          this.configurations
        );
      }
      if (type === 'delegations' && items && items.length > 0) {
        const skipSign = this.isTruthyQueryParam('skipSign') || this.isTruthyQueryParam('summaryOnly');
        const summaryOnly = this.isTruthyQueryParam('summaryOnly');
        const neededTxIds = summaryOnly
          ? []
          : items.map((item) => String(item?.payoutTxId || '').trim()).filter(Boolean);
        const neededAdvIds = summaryOnly
          ? []
          : Array.from(
              new Set(
                items
                  .filter((item) => String(item?.paymentOrigin || '').toUpperCase() === 'ADVANCE')
                  .map((item) => String(item?.linkedAdvanceId || '').trim())
                  .filter(Boolean)
              )
            );
        const [, txSummaryMap, advSummaryMap] = await Promise.all([
          !skipSign ? Promise.all(items.map((item) => this.signDelegationAttachments(item))) : Promise.resolve(),
          neededTxIds.length > 0 ? this.loadLinkedTxSummaryMapForYear(year, neededTxIds) : Promise.resolve(null),
          neededAdvIds.length > 0
            ? Promise.all(
                neededAdvIds.map((advId) =>
                  ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: advId } }).catch(() => null)
                )
              ).then((advs) => {
                const map = new Map<string, any>();
                for (const a of advs) {
                  if (a && a.subledgerType === 'advances' && a.id) {
                    map.set(String(a.id), {
                      id: String(a.id),
                      advanceNumber: String(a.advanceNumber || a.id),
                      recipientName: String(a.recipientName || ''),
                      year: Number(a.year) || undefined,
                      currency: String(a.currency || 'PLN').toUpperCase()
                    });
                  }
                }
                return map;
              })
            : Promise.resolve(null)
        ]);
        if (txSummaryMap) {
          for (const item of items) {
            if (item?.payoutTxId && txSummaryMap.has(String(item.payoutTxId))) {
              item.payoutTxSummary = txSummaryMap.get(String(item.payoutTxId));
            }
          }
        }
        if (advSummaryMap) {
          for (const item of items) {
            if (
              String(item?.paymentOrigin || '').toUpperCase() === 'ADVANCE' &&
              item?.linkedAdvanceId &&
              advSummaryMap.has(String(item.linkedAdvanceId))
            ) {
              item.linkedAdvanceSummary = advSummaryMap.get(String(item.linkedAdvanceId));
            }
          }
        }
        items.sort((a, b) =>
          (b.receivedDate || b.updatedAt || '').localeCompare(
            a.receivedDate || a.updatedAt || ''
          )
        );
        return items;
      }
      if (type === 'advances' && items && items.length > 0) {
        const summaryOnly = this.isTruthyQueryParam('summaryOnly');
        const neededTxIds = summaryOnly
          ? []
          : items
              .flatMap((item) => [item?.payoutTxId, item?.settlementTxId])
              .map((id) => String(id || '').trim())
              .filter(Boolean);
        const [result, txSummaryMap] = await Promise.all([
          summaryOnly
            ? Promise.resolve(
                items.map((raw: any) => ({
                  ...raw,
                  ...JSON.parse(JSON.stringify(new AdvanceRecord(raw))),
                  subledgerType: 'advances'
                }))
              )
            : this.enrichAdvancesWithDocuments(items, year),
          neededTxIds.length > 0 ? this.loadLinkedTxSummaryMapForYear(year, neededTxIds) : Promise.resolve(null)
        ]);
        if (txSummaryMap) {
          for (const item of result) {
            if (item?.payoutTxId && txSummaryMap.has(String(item.payoutTxId))) {
              item.payoutTxSummary = txSummaryMap.get(String(item.payoutTxId));
            }
            if (item?.settlementTxId && txSummaryMap.has(String(item.settlementTxId))) {
              item.settlementTxSummary = txSummaryMap.get(String(item.settlementTxId));
            }
          }
        }
        if (!summaryOnly) {
          await Promise.all(result.map((item) => this.signAdvanceSettlementAttachments(item)));
        }
        result.sort((a, b) =>
          (b.payoutDate || b.updatedAt || '').localeCompare(a.payoutDate || a.updatedAt || '')
        );
        return result;
      }
      if (type === 'compensations' && items && items.length > 0) {
        await Promise.all(
          items.map((item) => Promise.all((item.attachments || []).map((att: any) => this.signAttachmentItem(att))))
        );
        items.sort((a, b) => {
          const dateCmp = getCompensationEffectiveDate(b).localeCompare(getCompensationEffectiveDate(a));
          if (dateCmp !== 0) return dateCmp;
          return (b.updatedAt || '').localeCompare(a.updatedAt || '');
        });
        return items;
      }
      if (type === 'reconciliation' && items && items.length > 0) {
        await Promise.all(items.map((item) => this.signReconciliationAttachments(item)));
        return items;
      }
      return items || [];
    }

    if (year && !isNaN(year)) {
      const all: any[] = await ddb.scan({ TableName: DDB_TABLES.subledgers }).catch(() => []);
      const filtered = (all || []).filter(
        (item: any) =>
          item.year === year &&
          !isExecutionCacheSubledgerType(item.subledgerType) &&
          (!type || item.subledgerType === type)
      );
      filtered.sort((a: any, b: any) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      return filtered;
    }

    const all = await ddb.scan({ TableName: DDB_TABLES.subledgers }).catch(() => []);
    const cleanAll = (all || []).filter((item: any) => !isExecutionCacheSubledgerType(item.subledgerType));
    cleanAll.sort((a: any, b: any) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return cleanAll;
  }

  protected async getResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    const type = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    if (type === 'my_advances') {
      return id ? await this.getMyAdvanceByIdResponse(String(id)) : await this.getMyAdvancesResponse();
    }
    if (type === 'my_delegations') {
      return id ? await this.getMyDelegationByIdResponse(String(id)) : await this.getMyDelegationsResponse();
    }
    if (!id) return this.getResources();

    const item = await ddb.get({
      TableName: DDB_TABLES.subledgers,
      Key: { id }
    }).catch(() => null);

    if (!item) {
      this.returnStatusCode = 404;
      throw new HandledError('Record not found');
    }
    const isBroadReader =
      this.user?.isAdministrator ||
      this.user?.isManager ||
      this.user?.isAuditor ||
      this.user?.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user?.hasPermission(AppPermission.FINANCES.VIEW_ALL);
    if (!isBroadReader && !this.canReadSubledgerType(item.subledgerType)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }
    if (item.subledgerType === 'delegations') {
      await this.signDelegationAttachments(item);
    } else if (item.subledgerType === 'grants') {
      const [hydrated] = await hydrateGrantsWithExecution({
        ddb,
        tables: DDB_TABLES,
        grants: [new GrantRecord(item)],
        includeLinkedCosts: true
      });
      const plain = {
        ...JSON.parse(JSON.stringify(hydrated || new GrantRecord(item))),
        subledgerType: 'grants'
      };
      await this.signGrantAttachments(plain);
      return plain;
    } else if (item.subledgerType === 'advances') {
      await this.signAdvanceSettlementAttachments(item);
    } else if (item.subledgerType === 'compensations' && Array.isArray(item.attachments)) {
      await Promise.all(item.attachments.map((att: any) => this.signAttachmentItem(att)));
    } else if (item.subledgerType === 'reconciliation') {
      await this.signReconciliationAttachments(item);
    }
    return item;
  }

  private async signAdvanceSettlementAttachments(record: any): Promise<void> {
    const submission = record?.settlementRequest?.submission;
    if (!submission || typeof submission !== 'object') return;
    const tasks: Promise<void>[] = [];
    for (const entry of submission.items || []) {
      for (const att of entry?.attachments || []) {
        tasks.push(this.signAttachmentItem(att));
      }
    }
    for (const att of submission.returnConfirmationAttachments || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private sanitizeAdvanceForOwner(raw: any): any {
    const adv = new AdvanceRecord(raw);
    const settlement = normalizeAdvanceSettlementRequest(raw?.settlementRequest) || { status: 'NONE' as AdvanceSettlementRequestStatus };
    return {
      id: adv.id,
      year: adv.year,
      subledgerType: 'advances',
      advanceNumber: adv.advanceNumber,
      recipientName: adv.recipientName,
      recipientUserId: adv.recipientUserId,
      recipientEmail: adv.recipientEmail,
      sourceRequestId: adv.sourceRequestId,
      iban: adv.iban,
      swiftBic: adv.swiftBic,
      payoutDate: adv.payoutDate,
      payoutGrossAmount: adv.payoutGrossAmount,
      usedGrossAmount: adv.usedGrossAmount,
      usedNetAmount: adv.usedNetAmount,
      remainingBalance: adv.remainingBalance,
      operationType: adv.operationType,
      currency: adv.currency,
      explanationAndBudget: adv.explanationAndBudget,
      isSettled: adv.isSettled,
      settledDate: adv.settledDate,
      settledDocumentSummaries: Array.isArray(adv.settledDocumentSummaries) ? adv.settledDocumentSummaries : [],
      settledDelegationSummaries: Array.isArray(adv.settledDelegationSummaries) ? adv.settledDelegationSummaries : [],
      payoutTxSummary: raw?.payoutTxSummary
        ? {
            bookingDate: raw.payoutTxSummary.bookingDate,
            operationDate: raw.payoutTxSummary.operationDate,
            partyName: raw.payoutTxSummary.partyName,
            transferTitle: raw.payoutTxSummary.transferTitle,
            amount: raw.payoutTxSummary.amount,
            currency: raw.payoutTxSummary.currency
          }
        : undefined,
      settlementTxSummary: raw?.settlementTxSummary
        ? {
            bookingDate: raw.settlementTxSummary.bookingDate,
            operationDate: raw.settlementTxSummary.operationDate,
            partyName: raw.settlementTxSummary.partyName,
            transferTitle: raw.settlementTxSummary.transferTitle,
            amount: raw.settlementTxSummary.amount,
            currency: raw.settlementTxSummary.currency
          }
        : undefined,
      settlementRequest: {
        status: settlement.status,
        requestedAt: settlement.requestedAt,
        dueDate: settlement.dueDate,
        managerMessage: settlement.managerMessage,
        returnTransferTitle: settlement.returnTransferTitle,
        lastReminderAt: settlement.lastReminderAt,
        reminderCount: settlement.reminderCount,
        preferredLanguage: settlement.preferredLanguage,
        submittedAt: settlement.submittedAt,
        reviewedAt: settlement.reviewedAt,
        reviewerComment: settlement.reviewerComment,
        submission: settlement.submission
      }
    };
  }

  private async getMyAdvancesResponse(): Promise<any[]> {
    if (!this.user || this.user.isGuest) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const allAdvances: any[] = await querySubledgersByType(ddb, DDB_TABLES.subledgers, 'advances');
    const owned = (allAdvances || []).filter((raw) => isAdvanceOwnedByUser(raw, this.user));
    const sanitized = owned.map((raw) => this.sanitizeAdvanceForOwner(raw));
    await Promise.all(sanitized.map((item) => this.signAdvanceSettlementAttachments(item)));
    sanitized.sort((a, b) => (b.payoutDate || '').localeCompare(a.payoutDate || ''));
    return sanitized;
  }

  private async getMyAdvanceByIdResponse(id: string): Promise<any> {
    if (!this.user || this.user.isGuest) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const raw = await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id } }).catch(() => null);
    if (!raw || raw.subledgerType !== 'advances') {
      this.returnStatusCode = 404;
      throw new HandledError('Advance not found');
    }
    if (!isAdvanceOwnedByUser(raw, this.user)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const [enriched] = await this.enrichAdvancesWithDocuments([raw], Number(raw.year) || new Date().getFullYear());
    const source = enriched || raw;
    const neededTxIds = [
      source.payoutTxId && !source.payoutTxSummary ? String(source.payoutTxId) : '',
      source.settlementTxId && !source.settlementTxSummary ? String(source.settlementTxId) : ''
    ].filter(Boolean);
    if (neededTxIds.length > 0) {
      const txMap = await this.loadLinkedTxSummaryMapForYear(
        Number(source.year) || new Date().getFullYear(),
        neededTxIds
      ).catch(() => null);
      if (txMap) {
        if (source.payoutTxId && txMap.has(String(source.payoutTxId))) {
          source.payoutTxSummary = txMap.get(String(source.payoutTxId));
        }
        if (source.settlementTxId && txMap.has(String(source.settlementTxId))) {
          source.settlementTxSummary = txMap.get(String(source.settlementTxId));
        }
      }
    }
    const sanitized = this.sanitizeAdvanceForOwner(source);
    await this.signAdvanceSettlementAttachments(sanitized);
    return sanitized;
  }

  private sanitizeDelegationForOwner(raw: any, ownedAdvanceIds?: Set<string>): any {
    const del = new DelegationRecord(raw);
    const isLinkedToAdvance = del.paymentOrigin === 'ADVANCE' && Boolean(del.linkedAdvanceId);
    const ownsLinkedAdvance = Boolean(
      isLinkedToAdvance && del.linkedAdvanceId && ownedAdvanceIds?.has(String(del.linkedAdvanceId))
    );
    return {
      id: del.id,
      year: del.year,
      subledgerType: 'delegations',
      sequenceNumber: del.sequenceNumber,
      recipientName: del.recipientName,
      recipientRole: del.recipientRole,
      recipientUserId: del.recipientUserId,
      recipientEmail: del.recipientEmail,
      sourceRequestId: del.sourceRequestId,
      destination: del.destination,
      purpose: del.purpose,
      endDate: del.endDate,
      receivedDate: del.receivedDate,
      settledDate: del.settledDate,
      costsAmount: del.costsAmount,
      diemAmount: del.diemAmount,
      totalSettledAmount: del.totalSettledAmount,
      requestedTotalAmount: del.requestedTotalAmount,
      paymentOrigin: del.paymentOrigin,
      ...(ownsLinkedAdvance ? { linkedAdvanceId: del.linkedAdvanceId } : {}),
      ...(isLinkedToAdvance && del.linkedAdvanceAmount !== undefined
        ? { linkedAdvanceAmount: del.linkedAdvanceAmount }
        : {}),
      ...(isLinkedToAdvance && del.linkedAdvanceSummary
        ? {
            linkedAdvanceSummary: {
              ...(ownsLinkedAdvance ? { id: del.linkedAdvanceSummary.id } : {}),
              advanceNumber: del.linkedAdvanceSummary.advanceNumber,
              year: del.linkedAdvanceSummary.year,
              currency: del.linkedAdvanceSummary.currency
            }
          }
        : {}),
      delegationFormAttachment: del.delegationFormAttachment ? { ...del.delegationFormAttachment } : undefined,
      ticketAttachments: Array.isArray(del.ticketAttachments) ? del.ticketAttachments.map((a) => ({ ...a })) : [],
      otherReceipts: Array.isArray(del.otherReceipts) ? del.otherReceipts.map((a) => ({ ...a })) : []
    };
  }

  private async getMyDelegationsResponse(): Promise<any[]> {
    if (!this.user || this.user.isGuest) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const allDelegations: any[] = await querySubledgersByType(ddb, DDB_TABLES.subledgers, 'delegations');
    const owned = (allDelegations || []).filter((raw) => isDelegationOwnedByUser(raw, this.user));
    const hasAdvanceLink = owned.some((raw) => raw?.paymentOrigin === 'ADVANCE' && Boolean(raw?.linkedAdvanceId));
    const ownedAdvanceIds = new Set<string>();
    if (hasAdvanceLink) {
      const allAdvances: any[] = await querySubledgersByType(ddb, DDB_TABLES.subledgers, 'advances');
      for (const adv of allAdvances || []) {
        if (adv?.id && isAdvanceOwnedByUser(adv, this.user)) {
          ownedAdvanceIds.add(String(adv.id));
        }
      }
    }
    const sanitized = owned.map((raw) => this.sanitizeDelegationForOwner(raw, ownedAdvanceIds));
    await Promise.all(sanitized.map((item) => this.signDelegationAttachments(item)));
    sanitized.sort((a, b) =>
      (b.settledDate || b.receivedDate || '').localeCompare(
        a.settledDate || a.receivedDate || ''
      )
    );
    return sanitized;
  }

  private async getMyDelegationByIdResponse(delegationId: string): Promise<any> {
    if (!this.user || this.user.isGuest) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const existing = await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: delegationId } }).catch(() => null);
    if (!existing || existing.subledgerType !== 'delegations') {
      this.returnStatusCode = 404;
      throw new HandledError('Delegation not found');
    }
    if (!isDelegationOwnedByUser(existing, this.user)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const ownedAdvanceIds = new Set<string>();
    if (existing.paymentOrigin === 'ADVANCE' && existing.linkedAdvanceId) {
      const adv = await ddb
        .get({ TableName: DDB_TABLES.subledgers, Key: { id: String(existing.linkedAdvanceId) } })
        .catch(() => null);
      if (adv?.id && adv.subledgerType === 'advances' && isAdvanceOwnedByUser(adv, this.user)) {
        ownedAdvanceIds.add(String(adv.id));
      }
    }
    const sanitized = this.sanitizeDelegationForOwner(existing, ownedAdvanceIds);
    await this.signDelegationAttachments(sanitized);
    return sanitized;
  }

  private async sendAdvanceSesEmail(params: {
    toEmail: string;
    templateName: string;
    templateData: Record<string, any>;
    sourceName: string;
    replyTo?: string[];
    entityId?: string;
    entityLabel?: string;
    action?: string;
  }): Promise<boolean> {
    const cleanTo = String(params.toEmail || '').trim().toLowerCase();
    if (!cleanTo || !cleanTo.includes('@')) return false;
    if (await isEmailInBlockList(cleanTo)) {
      console.warn('Skipping advance settlement email, recipient in blocklist', { email: cleanTo });
      return false;
    }
    const send = () =>
      ses.sendTemplatedEmail(
        {
          toAddresses: [cleanTo],
          replyToAddresses: params.replyTo,
          template: `${params.templateName}-${STAGE}`,
          templateData: params.templateData
        },
        {
          ...SES_CONFIG,
          sourceName: params.sourceName
        }
      );
    try {
      await send();
      await logSesEmailSent({
        ddb,
        ses,
        stage: STAGE,
        toAddresses: [cleanTo],
        replyToAddresses: params.replyTo,
        templateName: params.templateName,
        templateData: params.templateData,
        actor: this.user,
        entityType: 'ADVANCE',
        entityId: params.entityId,
        entityLabel: params.entityLabel,
        action: params.action || 'SES_ADVANCE_EMAIL_SENT',
        status: 'SENT',
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
      return true;
    } catch (err: any) {
      if (err?.name === 'NotFoundException' || err?.message?.includes('does not exist')) {
        await ensureSesTemplateExists(ses, s3, {
          templateName: params.templateName,
          stage: STAGE,
          bucket: S3_BUCKET_MEDIA,
          assetsFolder: S3_ASSETS_FOLDER
        });
        await send();
        await logSesEmailSent({
          ddb,
          ses,
          stage: STAGE,
          toAddresses: [cleanTo],
          replyToAddresses: params.replyTo,
          templateName: params.templateName,
          templateData: params.templateData,
          actor: this.user,
          entityType: 'ADVANCE',
          entityId: params.entityId,
          entityLabel: params.entityLabel,
          action: params.action || 'SES_ADVANCE_EMAIL_SENT',
          status: 'SENT',
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
        return true;
      }
      await logSesEmailSent({
        ddb,
        ses,
        stage: STAGE,
        toAddresses: [cleanTo],
        replyToAddresses: params.replyTo,
        templateName: params.templateName,
        templateData: params.templateData,
        actor: this.user,
        entityType: 'ADVANCE',
        entityId: params.entityId,
        entityLabel: params.entityLabel,
        action: 'SES_ADVANCE_EMAIL_FAILED',
        status: 'FAILED',
        errorMessage: err?.message || String(err),
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
      console.error('Failed to send advance settlement email', { err, to: cleanTo, templateName: params.templateName });
      return false;
    }
  }

  private async notifyFinancesOfSubmittedAdvanceSettlement(adv: any, submitter: User): Promise<void> {
    if (!DDB_TABLES.users) return;
    try {
      const rawUsers: any[] = (await ddb.scan({ TableName: DDB_TABLES.users })) || [];
      const recipients = new Map<string, { name: string; lang: 'pl' | 'en' }>();
      const submitterId = String(submitter.userId || '').toLowerCase();
      const submitterEmail = String(submitter.email || '').toLowerCase();
      const requestedByLower = String(adv.settlementRequest?.requestedBy || '').toLowerCase();

      for (const rawUser of rawUsers) {
        const u = new User(rawUser);
        User.applyConfigurationPermissions(u, this.configurations);
        if (isUserBlocked(u, this.configurations)) continue;
        const canReviewAdvances =
          u.isAdministrator ||
          u.canManageFinances ||
          u.hasPermission(AppPermission.FINANCES.MANAGE) ||
          u.hasPermission(AppPermission.FINANCES.ADVANCES);
        if (!canReviewAdvances) continue;
        const isRequestedBy = requestedByLower && u.userId && u.userId.toLowerCase() === requestedByLower;
        const isEligibleManager = u.isEmailNotificationEnabled(
          EmailTemplateTypes.ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER
        );
        if (!isRequestedBy && !isEligibleManager) continue;
        if (u.userId && u.userId.toLowerCase() === submitterId) continue;

        const email = resolveUserNotificationEmail(u, rawUser.email);
        if (!email || !email.includes('@')) continue;
        if (email.toLowerCase() === submitterEmail) continue;

        const userLang = String((rawUser as any).language || (rawUser as any).preferredLanguage || '').toLowerCase();
        let lang: 'pl' | 'en' = userLang === 'en' ? 'en' : 'pl';
        if (this.configurations?.forcedLanguage && this.configurations.forcedLanguage !== 'ALL') {
          lang = this.configurations.forcedLanguage === 'pl' ? 'pl' : 'en';
        }
        recipients.set(email.toLowerCase(), { name: u.getDisplayName() || u.userId, lang });
      }

      if (recipients.size === 0) return;

      const sub = adv.settlementRequest?.submission;
      const itemCount = Array.isArray(sub?.items) ? sub.items.length : 0;
      const attCount =
        (Array.isArray(sub?.items)
          ? sub.items.reduce((s: number, it: any) => s + (Array.isArray(it?.attachments) ? it.attachments.length : 0), 0)
          : 0) + (Array.isArray(sub?.returnConfirmationAttachments) ? sub.returnConfirmationAttachments.length : 0);
      const amount = `${Number(adv.payoutGrossAmount || 0).toFixed(2)} ${adv.currency || 'PLN'}`;
      const reviewUrl = `${BASE_URL}/t/finances?subtab=ADVANCES&year=${adv.year}&targetId=${encodeURIComponent(adv.id)}&open=1`;
      const appLogo = resolveEmailLogoUrl(this.configurations, APP_DOMAIN);
      const replyTo = this.configurations?.supportEmail?.trim()
        ? [this.configurations.supportEmail.trim()]
        : undefined;

      for (const [email, info] of recipients.entries()) {
        const appTitle = this.configurations?.getAppTitle(info.lang) || 'ESN Poland Finances';
        const appOrganisation = this.configurations?.getAppOrganisation(info.lang) || 'ESN Poland';
        const templateName =
          info.lang === 'en'
            ? 'notify-advance-settlement-submitted-reviewer-en'
            : 'notify-advance-settlement-submitted-reviewer-pl';
        await this.sendAdvanceSesEmail({
          toEmail: email,
          templateName,
          sourceName: formatSenderName(appTitle),
          replyTo,
          entityId: adv.id,
          entityLabel: `${adv.advanceNumber} (${adv.recipientName})`,
          action: 'SES_ADVANCE_SETTLEMENT_SUBMITTED_REVIEWER',
          templateData: {
            user: info.name,
            submitterName: submitter.getDisplayName() || adv.recipientName || submitter.userId,
            advanceNumber: adv.advanceNumber,
            amount,
            summary: info.lang === 'en' ? `${itemCount} item(s), ${attCount} file(s)` : `${itemCount} poz., ${attCount} plik(ów)`,
            url: reviewUrl,
            portalUrl: BASE_URL,
            appTitle,
            appOrganisation,
            appLogo
          }
        });
      }
    } catch (err) {
      console.error('Failed to notify finances of submitted advance settlement', { err, advanceId: adv?.id });
    }
  }

  private async handleMyAdvanceSettlementSubmit(): Promise<any> {
    if (!this.user || this.user.isGuest) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    const body = this.body || {};
    const advanceId = String(body.advanceId || (this.pathParameters as any)?.id || '').trim();
    if (!advanceId) {
      this.returnStatusCode = 400;
      throw new HandledError('advanceId is required');
    }
    const mode = String(body.mode || 'DRAFT').toUpperCase() === 'SUBMITTED' ? 'SUBMITTED' : 'DRAFT';

    const existing = await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: advanceId } }).catch(() => null);
    if (!existing || existing.subledgerType !== 'advances') {
      this.returnStatusCode = 404;
      throw new HandledError('Advance not found');
    }
    if (!isAdvanceOwnedByUser(existing, this.user)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden');
    }
    assertYearOpenForMutation(this.configurations, Number(existing.year), (s) => {
      this.returnStatusCode = s;
    });
    const existingAdv = new AdvanceRecord(existing);
    if (!canUserSubmitAdvanceSettlement(existingAdv)) {
      this.returnStatusCode = 409;
      throw new HandledError(
        existingAdv.isSettled
          ? 'Advance is already marked as settled'
          : 'Advance settlement cannot be modified in its current status'
      );
    }

    const allowedPrefix = `documents/${STAGE}/`;
    const validateOwnerAttachment = (att: any) => {
      if (!att || typeof att !== 'object') return;
      const rawKey = String(att.s3Key || '').trim();
      const cleanKey = rawKey.replace(/^\/+/, '');
      if (!rawKey) return;
      if (rawKey.includes('..') || rawKey.includes('\\')) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - invalid attachment s3Key');
      }
      const alreadyOnExisting = subledgerContainsS3Key(existing, rawKey) || subledgerContainsS3Key(existing, cleanKey);
      if (!alreadyOnExisting) {
        if (!cleanKey.startsWith(allowedPrefix) || !isS3KeyUploadedByUser(cleanKey, STAGE, this.user?.userId || '')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - attachment s3Key does not belong to caller');
        }
      }
    };

    const MAX_SETTLEMENT_ITEMS = 100;
    const MAX_SETTLEMENT_ATTACHMENTS_PER_GROUP = 20;
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length > MAX_SETTLEMENT_ITEMS) {
      this.returnStatusCode = 400;
      throw new HandledError(`At most ${MAX_SETTLEMENT_ITEMS} expense items are allowed`);
    }
    const normalizedItems: AdvanceSettlementExpenseItem[] = rawItems.map((it: any, idx: number) => {
      const atts = Array.isArray(it?.attachments) ? it.attachments.filter((a: any) => a && a.s3Key) : [];
      if (atts.length > MAX_SETTLEMENT_ATTACHMENTS_PER_GROUP) {
        this.returnStatusCode = 400;
        throw new HandledError(`At most ${MAX_SETTLEMENT_ATTACHMENTS_PER_GROUP} attachments per item are allowed`);
      }
      atts.forEach(validateOwnerAttachment);
      const amt = Number(it?.amount);
      const safeAmt = Number.isFinite(amt) ? Math.max(0, Math.round(amt * 100) / 100) : 0;
      return {
        id: String(it?.id || `item_${idx + 1}_${Date.now()}`).trim().slice(0, 100),
        description: String(it?.description || '').trim().slice(0, 500),
        amount: safeAmt,
        currency: (String(it?.currency || existingAdv.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN'),
        documentNumber: it?.documentNumber ? String(it.documentNumber).trim().slice(0, 120) : undefined,
        documentDate: it?.documentDate ? String(it.documentDate).substring(0, 10) : undefined,
        attachments: atts.map((a: any) => ({
          fileId: a.fileId ? String(a.fileId).slice(0, 120) : undefined,
          fileName: String(a.fileName || 'attachment').slice(0, 255),
          fileSize: Number.isFinite(Number(a.fileSize)) ? Number(a.fileSize) : undefined,
          contentType: a.contentType ? String(a.contentType).slice(0, 120) : undefined,
          s3Key: String(a.s3Key).trim(),
          uploadedAt: a.uploadedAt ? String(a.uploadedAt) : new Date().toISOString()
        }))
      };
    });

    const returnAtts = Array.isArray(body.returnConfirmationAttachments)
      ? body.returnConfirmationAttachments.filter((a: any) => a && a.s3Key)
      : [];
    if (returnAtts.length > MAX_SETTLEMENT_ATTACHMENTS_PER_GROUP) {
      this.returnStatusCode = 400;
      throw new HandledError(`At most ${MAX_SETTLEMENT_ATTACHMENTS_PER_GROUP} return confirmation attachments are allowed`);
    }
    returnAtts.forEach(validateOwnerAttachment);
    const normalizedReturnAtts = returnAtts.map((a: any) => ({
      fileId: a.fileId ? String(a.fileId).slice(0, 120) : undefined,
      fileName: String(a.fileName || 'attachment').slice(0, 255),
      fileSize: Number.isFinite(Number(a.fileSize)) ? Number(a.fileSize) : undefined,
      contentType: a.contentType ? String(a.contentType).slice(0, 120) : undefined,
      s3Key: String(a.s3Key).trim(),
      uploadedAt: a.uploadedAt ? String(a.uploadedAt) : new Date().toISOString()
    }));

    const explanation = String(body.explanation || '').trim().slice(0, 5000);
    if (mode === 'SUBMITTED') {
      const hasAnyContent = explanation.length > 0 || normalizedItems.length > 0 || normalizedReturnAtts.length > 0;
      if (!hasAnyContent) {
        this.returnStatusCode = 400;
        throw new HandledError('Please provide an explanation, expense items, or transfer confirmations');
      }
      for (const it of normalizedItems) {
        if (!it.description || !(it.amount > 0)) {
          this.returnStatusCode = 400;
          throw new HandledError('Each expense item requires a description and a positive amount');
        }
      }
    }

    const now = new Date().toISOString();
    const prevSr = normalizeAdvanceSettlementRequest(existing.settlementRequest) || { status: 'NONE' as AdvanceSettlementRequestStatus };
    const nextHistory: AdvanceSettlementHistoryEntry[] = [
      ...(prevSr.history || []),
      {
        status: mode,
        timestamp: now,
        updatedBy: this.user.getDisplayName() || this.user.userId
      }
    ];

    const nextSr: AdvanceSettlementRequest = {
      ...prevSr,
      status: mode,
      submittedAt: mode === 'SUBMITTED' ? now : prevSr.submittedAt,
      submission: {
        explanation,
        items: normalizedItems,
        returnConfirmationAttachments: normalizedReturnAtts,
        savedAt: now,
        submittedAt: mode === 'SUBMITTED' ? now : prevSr.submission?.submittedAt
      },
      history: nextHistory
    };

    const updatedItem = {
      ...existing,
      settlementRequest: nextSr,
      updatedAt: now
    };
    const hasExpectedUpdatedAt = existing.updatedAt !== undefined && existing.updatedAt !== null;
    try {
      await ddb.update({
        TableName: DDB_TABLES.subledgers,
        Key: { id: advanceId },
        UpdateExpression: 'SET settlementRequest = :sr, updatedAt = :now',
        ConditionExpression: hasExpectedUpdatedAt
          ? 'attribute_exists(id) AND updatedAt = :expectedUpdatedAt'
          : 'attribute_exists(id) AND attribute_not_exists(updatedAt)',
        ExpressionAttributeValues: {
          ':sr': nextSr,
          ':now': now,
          ...(hasExpectedUpdatedAt ? { ':expectedUpdatedAt': existing.updatedAt } : {})
        }
      });
    } catch (err: any) {
      if (
        err?.name === 'ConditionalCheckFailedException' ||
        err?.code === 'ConditionalCheckFailedException'
      ) {
        this.returnStatusCode = 409;
        throw new HandledError('Advance settlement was updated concurrently. Please reload and try again.');
      }
      throw err;
    }
    await this.cleanupRemovedSubledgerAttachments(existing, updatedItem, advanceId);

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'SUBLEDGERS',
      action: mode === 'SUBMITTED' ? 'ADVANCE_SETTLEMENT_SUBMITTED' : 'ADVANCE_SETTLEMENT_DRAFT_SAVED',
      summary: `Advance ${existingAdv.advanceNumber} settlement ${mode === 'SUBMITTED' ? 'submitted' : 'draft saved'} by recipient`,
      actor: this.user,
      entityType: 'ADVANCE',
      entityId: advanceId,
      entityLabel: `${existingAdv.advanceNumber} (${existingAdv.recipientName})`,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: {
        itemCount: normalizedItems.length,
        returnAttachmentsCount: normalizedReturnAtts.length
      }
    });

    if (mode === 'SUBMITTED') {
      await this.notifyFinancesOfSubmittedAdvanceSettlement(updatedItem, this.user);
    }

    const sanitized = this.sanitizeAdvanceForOwner(updatedItem);
    await this.signAdvanceSettlementAttachments(sanitized);
    return sanitized;
  }

  private async handleAdvanceSettlementAction(): Promise<any> {
    this.assertWriteAccess('ADVANCES');
    const body = this.body || {};
    const advanceId = String(body.advanceId || '').trim();
    const action = String(body.action || '').toUpperCase();
    if (!advanceId || !['REQUEST', 'REMIND', 'REQUEST_CHANGES', 'ACCEPT'].includes(action)) {
      this.returnStatusCode = 400;
      throw new HandledError('Valid advanceId and action (REQUEST|REMIND|REQUEST_CHANGES|ACCEPT) are required');
    }

    const existing = await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: advanceId } }).catch(() => null);
    if (!existing || existing.subledgerType !== 'advances') {
      this.returnStatusCode = 404;
      throw new HandledError('Advance not found');
    }
    assertYearOpenForMutation(this.configurations, Number(existing.year), (s) => {
      this.returnStatusCode = s;
    });
    const adv = new AdvanceRecord(existing);
    const prevSr = normalizeAdvanceSettlementRequest(existing.settlementRequest) || { status: 'NONE' as AdvanceSettlementRequestStatus };
    const now = new Date().toISOString();
    const actorName = this.user?.getDisplayName() || this.user?.userId || 'finance';

    const recipientEmail = String(body.recipientEmail || adv.recipientEmail || '').trim().toLowerCase();
    const lang: 'pl' | 'en' =
      body.preferredLanguage === 'en' || body.preferredLanguage === 'pl'
        ? body.preferredLanguage
        : prevSr.preferredLanguage || (this.configurations?.forcedLanguage === 'en' ? 'en' : 'pl');
    const dueDate = body.dueDate ? String(body.dueDate).substring(0, 10) : prevSr.dueDate;
    const managerMessage = body.managerMessage !== undefined ? String(body.managerMessage).trim() : prevSr.managerMessage;
    const returnTransferTitle =
      body.returnTransferTitle !== undefined
        ? String(body.returnTransferTitle).trim() || undefined
        : prevSr.returnTransferTitle;
    const reviewerComment = body.reviewerComment !== undefined ? String(body.reviewerComment).trim() : prevSr.reviewerComment;

    let nextStatus: AdvanceSettlementRequestStatus = prevSr.status;
    let templateName = '';
    let badgeText = '';
    let headline = '';
    let emailMessage = '';
    let reminderCount = prevSr.reminderCount || 0;
    let lastReminderAt = prevSr.lastReminderAt;
    let requestedAt = prevSr.requestedAt;
    let requestedBy = prevSr.requestedBy;
    let reviewedAt = prevSr.reviewedAt;
    let reviewedBy = prevSr.reviewedBy;

    if (action === 'REQUEST') {
      if (adv.isSettled) {
        this.returnStatusCode = 409;
        throw new HandledError('Advance is already marked as settled');
      }
      if (prevSr.status === 'SUBMITTED' || prevSr.status === 'ACCEPTED') {
        this.returnStatusCode = 409;
        throw new HandledError('Cannot send a new settlement request while a submission is pending review or accepted');
      }
      if (!recipientEmail || !recipientEmail.includes('@')) {
        this.returnStatusCode = 400;
        throw new HandledError('Recipient email is required to send a settlement request');
      }
      nextStatus = 'REQUESTED';
      requestedAt = now;
      requestedBy = this.user?.userId || actorName;
      templateName = lang === 'en' ? 'notify-advance-settlement-requested-en' : 'notify-advance-settlement-requested-pl';
      badgeText = lang === 'en' ? 'Settlement requested' : 'Prośba o rozliczenie';
      headline = lang === 'en' ? `Settle advance ${adv.advanceNumber}` : `Rozlicz zaliczkę ${adv.advanceNumber}`;
      emailMessage = managerMessage || '';
    } else if (action === 'REMIND') {
      if (adv.isSettled || !['REQUESTED', 'DRAFT', 'CHANGES_REQUESTED'].includes(prevSr.status)) {
        this.returnStatusCode = 409;
        throw new HandledError('Reminder can only be sent for pending unsettled advances');
      }
      if (!recipientEmail || !recipientEmail.includes('@')) {
        this.returnStatusCode = 400;
        throw new HandledError('Recipient email is required to send a reminder');
      }
      reminderCount += 1;
      lastReminderAt = now;
      templateName = lang === 'en' ? 'notify-advance-settlement-requested-en' : 'notify-advance-settlement-requested-pl';
      badgeText = lang === 'en' ? 'Reminder' : 'Przypomnienie';
      headline = lang === 'en' ? `Reminder: settle advance ${adv.advanceNumber}` : `Przypomnienie: rozlicz zaliczkę ${adv.advanceNumber}`;
      emailMessage = managerMessage || '';
    } else if (action === 'REQUEST_CHANGES') {
      if (adv.isSettled) {
        this.returnStatusCode = 409;
        throw new HandledError('Advance is already marked as settled');
      }
      if (prevSr.status !== 'SUBMITTED') {
        this.returnStatusCode = 409;
        throw new HandledError('Changes can only be requested for a submitted settlement');
      }
      if (!reviewerComment) {
        this.returnStatusCode = 400;
        throw new HandledError('Comment is required when requesting changes');
      }
      nextStatus = 'CHANGES_REQUESTED';
      reviewedAt = now;
      reviewedBy = actorName;
      templateName = lang === 'en' ? 'notify-advance-settlement-changes-requested-en' : 'notify-advance-settlement-changes-requested-pl';
      emailMessage = reviewerComment;
    } else if (action === 'ACCEPT') {
      if (prevSr.status !== 'SUBMITTED') {
        this.returnStatusCode = 409;
        throw new HandledError('No active settlement submission to accept');
      }
      nextStatus = 'ACCEPTED';
      reviewedAt = now;
      reviewedBy = actorName;
      templateName = lang === 'en' ? 'notify-advance-settlement-accepted-en' : 'notify-advance-settlement-accepted-pl';
    }

    const nextSr: AdvanceSettlementRequest = {
      ...prevSr,
      status: nextStatus,
      requestedAt,
      requestedBy,
      dueDate: dueDate || undefined,
      managerMessage,
      returnTransferTitle,
      lastReminderAt,
      reminderCount,
      preferredLanguage: lang,
      reviewedAt,
      reviewedBy,
      reviewerComment: action === 'REQUEST_CHANGES' ? reviewerComment : prevSr.reviewerComment,
      history: [
        ...(prevSr.history || []),
        {
          status: nextStatus,
          timestamp: now,
          updatedBy: actorName,
          comment: action === 'REQUEST_CHANGES' ? reviewerComment : (action === 'REMIND' ? 'Reminder sent' : managerMessage || undefined)
        }
      ]
    };

    const nextRecipientEmail = recipientEmail || existing.recipientEmail || '';
    const updatedItem = {
      ...existing,
      recipientEmail: nextRecipientEmail,
      settlementRequest: nextSr,
      updatedAt: now
    };
    const hasExpectedUpdatedAt = existing.updatedAt !== undefined && existing.updatedAt !== null;
    try {
      await ddb.update({
        TableName: DDB_TABLES.subledgers,
        Key: { id: advanceId },
        UpdateExpression: 'SET settlementRequest = :sr, recipientEmail = :re, updatedAt = :now',
        ConditionExpression: hasExpectedUpdatedAt
          ? 'attribute_exists(id) AND updatedAt = :expectedUpdatedAt'
          : 'attribute_exists(id) AND attribute_not_exists(updatedAt)',
        ExpressionAttributeValues: {
          ':sr': nextSr,
          ':re': nextRecipientEmail,
          ':now': now,
          ...(hasExpectedUpdatedAt ? { ':expectedUpdatedAt': existing.updatedAt } : {})
        }
      });
    } catch (err: any) {
      if (
        err?.name === 'ConditionalCheckFailedException' ||
        err?.code === 'ConditionalCheckFailedException'
      ) {
        this.returnStatusCode = 409;
        throw new HandledError('Advance settlement was updated concurrently. Please reload and try again.');
      }
      throw err;
    }

    let emailSent = false;
    if (recipientEmail && recipientEmail.includes('@') && templateName) {
      const appTitle = this.configurations?.getAppTitle(lang) || 'ESN Poland Finances';
      const appOrganisation = this.configurations?.getAppOrganisation(lang) || 'ESN Poland';
      const appLogo = resolveEmailLogoUrl(this.configurations, APP_DOMAIN);
      const replyTo = this.configurations?.supportEmail?.trim()
        ? [this.configurations.supportEmail.trim()]
        : undefined;
      emailSent = await this.sendAdvanceSesEmail({
        toEmail: recipientEmail,
        templateName,
        sourceName: formatSenderName(appTitle),
        replyTo,
        entityId: adv.id,
        entityLabel: `${adv.advanceNumber} (${adv.recipientName})`,
        action: `SES_ADVANCE_SETTLEMENT_${action}`,
        templateData: {
          user: adv.recipientName || recipientEmail,
          advanceNumber: adv.advanceNumber,
          amount: `${Number(adv.payoutGrossAmount || 0).toFixed(2)} ${adv.currency || 'PLN'}`,
          payoutDate: adv.payoutDate || '',
          dueDate: dueDate || '',
          returnTransferTitle: returnTransferTitle || '',
          badgeText,
          headline,
          message: emailMessage,
          url: `${BASE_URL}/t/requests/settle-advance/${encodeURIComponent(adv.id)}`,
          portalUrl: BASE_URL,
          appTitle,
          appOrganisation,
          appLogo
        }
      });
    }

    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'SUBLEDGERS',
      action: `ADVANCE_SETTLEMENT_${action}`,
      summary: `Advance ${adv.advanceNumber} settlement action: ${action}`,
      actor: this.user,
      entityType: 'ADVANCE',
      entityId: advanceId,
      entityLabel: `${adv.advanceNumber} (${adv.recipientName})`,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { status: nextStatus, emailSent, dueDate }
    });

    const [enriched] = await this.enrichAdvancesWithDocuments([updatedItem], adv.year || new Date().getFullYear());
    const result = enriched || updatedItem;
    await this.signAdvanceSettlementAttachments(result);
    return { ...result, emailSent };
  }

  protected async postResources(): Promise<any> {
    return this.putResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async postResource(): Promise<any> {
    return this.putResource();
  }

  private validateSectionNipInputs(rawSectionNips: unknown, rawUniversityNips: unknown): {
    sectionNips: string[];
    universityNips: string[];
  } {
    const validateList = (raw: unknown, label: string): string[] => {
      if (!Array.isArray(raw)) return [];
      for (const entry of raw) {
        const str = String(entry ?? '').trim();
        if (str && !isValidPolishNip(str)) {
          this.returnStatusCode = 400;
          throw new HandledError(`Invalid ${label}: "${str}"`);
        }
      }
      const normalized = normalizeNipList(raw);
      if (normalized.length > 1) {
        this.returnStatusCode = 400;
        throw new HandledError(`At most one ${label} is allowed`);
      }
      return normalized;
    };

    return {
      sectionNips: validateList(rawSectionNips, 'Section NIP'),
      universityNips: validateList(rawUniversityNips, 'University NIP')
    };
  }

  private async runInBatches<T>(items: T[], batchSize: number, fn: (item: T) => Promise<unknown>): Promise<void> {
    for (let i = 0; i < items.length; i += batchSize) {
      await Promise.all(items.slice(i, i + batchSize).map(fn));
    }
  }

  private replaceMatchingCodes(obj: Record<string, any>, fields: string[], oldLower: string, newCode: string): boolean {
    let changed = false;
    for (const field of fields) {
      const val = obj[field];
      if (typeof val === 'string' && val.trim().toLowerCase() === oldLower && val !== newCode) {
        obj[field] = newCode;
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Propagates a section code rename across section profiles, other years' section records,
   * internal transfers, delegations, advances, meetings, accounting documents, and bank transactions.
   */
  private async cascadeSectionCodeRename(
    oldCode: string,
    newCode: string,
    savedSection: SectionSubAccount,
    validatedNips: { sectionNips: string[]; universityNips: string[] }
  ): Promise<void> {
    const oldLower = oldCode.trim().toLowerCase();
    const newLower = newCode.trim().toLowerCase();
    const now = new Date().toISOString();
    const safeOldCode = oldLower.replace(/[^a-z0-9_-]/g, '_');
    const safeNewCode = newLower.replace(/[^a-z0-9_-]/g, '_');
    const oldProfileId = safeOldCode ? `profile_${safeOldCode}` : '';
    const newProfileId = safeNewCode ? `profile_${safeNewCode}` : '';

    const [allSubledgers, allDocs, allTxs, allFiscal] = await Promise.all([
      ddb.scan({ TableName: DDB_TABLES.subledgers }).catch(() => []),
      ddb.scan({ TableName: DDB_TABLES.documents }).catch(() => []),
      ddb.scan({ TableName: DDB_TABLES.transactions }).catch(() => []),
      DDB_TABLES.fiscalReports ? ddb.scan({ TableName: DDB_TABLES.fiscalReports }).catch(() => []) : Promise.resolve([])
    ]);

    const yearsWithTargetCode = new Set<number>();
    if (oldLower !== newLower) {
      for (const item of allSubledgers || []) {
        if (
          item?.subledgerType === 'sections' &&
          item.id !== savedSection.id &&
          String(item.sectionCode || item.code || '').trim().toLowerCase() === newLower
        ) {
          yearsWithTargetCode.add(Number(item.year));
        }
      }
    }

    const isClosedYearRecord = (yr: unknown): boolean => {
      const y = Number(yr);
      return Number.isFinite(y) && y > 0 && Boolean(this.configurations?.isYearClosed?.(y));
    };

    const profileDeletes: string[] = [];
    const subledgerPuts: any[] = [];
    for (const item of allSubledgers || []) {
      if (!item?.id) continue;
      if (item.subledgerType !== 'section_profile' && isClosedYearRecord(item.year)) continue;
      if (item.subledgerType === 'section_profile') {
        const matchesProfile =
          item.id === oldProfileId ||
          String(item.sectionCode || '').trim().toLowerCase() === oldLower;
        if (item.id !== newProfileId && matchesProfile) {
          profileDeletes.push(item.id);
        }
      } else if (item.subledgerType === 'sections') {
        if (
          item.id !== savedSection.id &&
          !yearsWithTargetCode.has(Number(item.year)) &&
          this.replaceMatchingCodes(item, ['sectionCode', 'code'], oldLower, newCode)
        ) {
          item.esnAccountsSectionCode = savedSection.esnAccountsSectionCode || undefined;
          if (!item.esnAccountsSectionCode) delete item.esnAccountsSectionCode;
          item.sectionNips = validatedNips.sectionNips;
          item.universityName = savedSection.universityName || '';
          item.universityNips = validatedNips.universityNips;
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'transfers') {
        if (this.replaceMatchingCodes(item, ['fromBudgetCode', 'fromCode', 'toBudgetCode', 'toCode'], oldLower, newCode)) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'delegations') {
        if (
          this.replaceMatchingCodes(
            item,
            ['expensesBudgetCode', 'travelBudgetCode', 'budgetCode', 'diemsBudgetCode', 'diemBudgetCode'],
            oldLower,
            newCode
          )
        ) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'advances') {
        if (this.replaceMatchingCodes(item, ['budgetCode'], oldLower, newCode)) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'meetings') {
        if (
          this.replaceMatchingCodes(
            item,
            ['budgetCode', 'linkedBudgetLineCode', 'revenueBudgetCode', 'expenseBudgetCode'],
            oldLower,
            newCode
          )
        ) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      }
    }

    const docPuts: any[] = [];
    for (const doc of allDocs || []) {
      if (!doc?.id || !Array.isArray(doc.codeAllocations)) continue;
      if (isClosedYearRecord(doc.year)) continue;
      let docChanged = false;
      for (const alloc of doc.codeAllocations) {
        if (!alloc || (alloc.linkedCodeType && alloc.linkedCodeType !== 'SECTION_CODE')) continue;
        if (this.replaceMatchingCodes(alloc, ['linkedCode', 'code'], oldLower, newCode)) {
          docChanged = true;
        }
      }
      if (docChanged) {
        doc.updatedAt = now;
        docPuts.push(sanitizeDocumentRecordForDynamo(doc));
      }
    }

    const txPuts: any[] = [];
    for (const tx of allTxs || []) {
      if (!tx?.id) continue;
      if (isClosedYearRecord(tx.year)) continue;
      let txChanged = this.replaceMatchingCodes(tx, ['directBudgetCode', 'directBudgetLineCode'], oldLower, newCode);
      if (Array.isArray(tx.directCodeSplits)) {
        for (const sp of tx.directCodeSplits) {
          if (!sp || (sp.codeType && sp.codeType !== 'SECTION_CODE')) continue;
          if (this.replaceMatchingCodes(sp, ['code'], oldLower, newCode)) {
            txChanged = true;
          }
        }
      }
      if (Array.isArray(tx.settlements)) {
        for (const st of tx.settlements) {
          if (
            st?.targetType === 'DIRECT_BUDGET_LINE' &&
            this.replaceMatchingCodes(st, ['targetId', 'targetLabel'], oldLower, newCode)
          ) {
            txChanged = true;
          }
        }
      }
      if (txChanged) {
        tx.updatedAt = now;
        txPuts.push(tx);
      }
    }

    const fiscalPuts: any[] = [];
    for (const rep of allFiscal || []) {
      if (!rep?.id || !Array.isArray(rep.dailyReports)) continue;
      if (isClosedYearRecord(rep.year)) continue;
      let repChanged = false;
      for (const dr of rep.dailyReports) {
        if (!dr) continue;
        if (this.replaceMatchingCodes(dr, ['linkedBudgetCode'], oldLower, newCode)) {
          repChanged = true;
        }
        if (Array.isArray(dr.codeAllocations)) {
          for (const alloc of dr.codeAllocations) {
            if (!alloc || (alloc.linkedCodeType && alloc.linkedCodeType !== 'SECTION_CODE')) continue;
            if (this.replaceMatchingCodes(alloc, ['linkedCode', 'code'], oldLower, newCode)) {
              repChanged = true;
            }
          }
        }
      }
      if (repChanged) {
        rep.updatedAt = now;
        fiscalPuts.push(rep);
      }
    }

    await Promise.all([
      this.runInBatches(profileDeletes, 15, (id) =>
        ddb.delete({ TableName: DDB_TABLES.subledgers, Key: { id } })
      ),
      this.runInBatches(subledgerPuts, 15, (item) =>
        ddb.put({ TableName: DDB_TABLES.subledgers, Item: item })
      ),
      this.runInBatches(docPuts, 15, (doc) =>
        ddb.put({ TableName: DDB_TABLES.documents, Item: doc })
      ),
      this.runInBatches(txPuts, 15, (tx) =>
        ddb.put({ TableName: DDB_TABLES.transactions, Item: tx })
      ),
      ...(DDB_TABLES.fiscalReports
        ? [this.runInBatches(fiscalPuts, 15, (rep) => ddb.put({ TableName: DDB_TABLES.fiscalReports!, Item: rep }))]
        : [])
    ]);
  }

  private assertValidIncomingSubledgerKeys(record: any, existing?: any): void {
    if (!record || typeof record !== 'object') return;
    const allowAnyManagedKey = Boolean(this.user?.isAdministrator || this.user?.isManager);
    const allowedPrefix = `documents/${STAGE}/`;

    const validateAttachment = (att: any) => {
      if (!att || typeof att !== 'object') return;
      const rawKey = String(att.s3Key || '').trim();
      const cleanS3Key = rawKey.replace(/^\/+/, '');
      if (rawKey) {
        if (rawKey.includes('..') || rawKey.includes('\\')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - invalid attachment s3Key');
        }
        const alreadyOnExisting =
          Boolean(existing) &&
          (subledgerContainsS3Key(existing, rawKey) || subledgerContainsS3Key(existing, cleanS3Key));
        if (!alreadyOnExisting) {
          if (!cleanS3Key.startsWith(allowedPrefix)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - invalid attachment s3Key prefix');
          }
          if (!allowAnyManagedKey && !isS3KeyUploadedByUser(cleanS3Key, STAGE, this.user?.userId || '')) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - attachment s3Key does not belong to caller');
          }
        }
      }

      const rawOcrKey = String(att.ocrS3Key || '').trim();
      if (rawOcrKey) {
        if (rawOcrKey.includes('..') || rawOcrKey.includes('\\')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - invalid OCR cache s3Key');
        }
        const cleanOcrKey = rawOcrKey.replace(/^\/+/, '');
        const alreadyOnExisting =
          Boolean(existing) &&
          (subledgerContainsS3Key(existing, rawOcrKey) || subledgerContainsS3Key(existing, cleanOcrKey));
        if (!alreadyOnExisting) {
          if (!cleanOcrKey.startsWith(`ocr-cache/documents/${STAGE}/`)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - invalid OCR cache s3Key');
          }
          if (!cleanS3Key || cleanOcrKey !== buildOcrCacheKey(cleanS3Key)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - OCR cache s3Key does not match attachment s3Key');
          }
        }
      }
    };

    validateAttachment(record.delegationFormAttachment);
    for (const att of record.ticketAttachments || []) validateAttachment(att);
    for (const att of record.otherReceipts || []) validateAttachment(att);
    for (const att of record.attachments || []) validateAttachment(att);
    for (const att of record.offerAttachments || []) validateAttachment(att);
    for (const att of record.contractAttachments || []) validateAttachment(att);
    for (const att of record.reportAttachments || []) validateAttachment(att);
    for (const m of record.months || []) {
      validateAttachment(m?.plnStatementAttachment);
      validateAttachment(m?.eurStatementAttachment);
    }
    const settlementSub = record.settlementRequest?.submission;
    if (settlementSub && typeof settlementSub === 'object') {
      for (const entry of settlementSub.items || []) {
        for (const att of entry?.attachments || []) validateAttachment(att);
      }
      for (const att of settlementSub.returnConfirmationAttachments || []) validateAttachment(att);
    }
  }

  protected async putResource(): Promise<any> {
    const typeParam = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    const bodyType = (this.body as any)?.subledgerType;
    if (typeParam === 'my_advances_settlement' || bodyType === 'my_advances_settlement') {
      return await this.handleMyAdvanceSettlementSubmit();
    }
    if (typeParam === 'advance_settlement_action' || bodyType === 'advance_settlement_action') {
      return await this.handleAdvanceSettlementAction();
    }

    const resolvedWriteType = String(bodyType || typeParam || '').trim();
    const writeScope = this.subledgerTypeToScope(resolvedWriteType);
    if (!writeScope) {
      this.returnStatusCode = 400;
      throw new HandledError(`Unsupported or non-writable subledgerType: ${resolvedWriteType || '(empty)'}`);
    }
    this.assertWriteAccess(writeScope);
    const record = this.body;
    if (!record || typeof record !== 'object') {
      this.returnStatusCode = 400;
      throw new HandledError('Request body is required');
    }
    if (!record.subledgerType && typeof typeParam === 'string' && typeParam.trim()) {
      record.subledgerType = typeParam.trim();
    }

    if (typeParam === 'grant_cost_assignment' || bodyType === 'grant_cost_assignment') {
      const updatedEntity = await syncDirectGrantCostAssignment({
        ddb,
        tables: DDB_TABLES,
        configurations: this.configurations,
        grantId: String(record.grantId || '').trim(),
        sourceKind: record.sourceKind === 'DELEGATION' ? 'DELEGATION' : 'DOCUMENT',
        sourceId: String(record.sourceId || '').trim(),
        allocationsForGrant: Array.isArray(record.allocationsForGrant) ? record.allocationsForGrant : [],
        grantEurExchangeRate: record.grantEurExchangeRate,
        grantEurExchangeDate: record.grantEurExchangeDate,
        manualGrantEurExchangeRate: record.manualGrantEurExchangeRate,
        onStatusCode: (s) => {
          this.returnStatusCode = s;
        }
      });
      await invalidateBudgetExecutionCacheForAllYears(ddb, DDB_TABLES);
      const grantRaw = await ddb
        .get({ TableName: DDB_TABLES.subledgers, Key: { id: String(record.grantId || '').trim() } })
        .catch(() => null);
      let hydratedGrant: any = null;
      if (grantRaw) {
        const [hydrated] = await hydrateGrantsWithExecution({
          ddb,
          tables: DDB_TABLES,
          grants: [new GrantRecord(grantRaw)],
          includeLinkedCosts: true
        });
        hydratedGrant = hydrated
          ? { ...JSON.parse(JSON.stringify(hydrated)), subledgerType: 'grants' }
          : null;
        if (hydratedGrant) await this.signGrantAttachments(hydratedGrant);
      }
      return { assignment: updatedEntity, grant: hydratedGrant };
    }

    delete record.payoutTxSummary;
    delete record.settlementTxSummary;
    delete record.payoutTxSummaries;
    delete record.linkedCosts;
    if (record.subledgerType === 'reconciliation' && record.year) {
      record.id = record.id || `reconciliation_${record.year}`;
    } else if (record.subledgerType === 'section_profile') {
      const profile = new SectionProfileRecord(record);
      const validated = this.validateSectionNipInputs(record.sectionNips, record.universityNips);
      profile.sectionNips = validated.sectionNips;
      profile.universityNips = validated.universityNips;
      profile.updatedAt = new Date().toISOString();
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: JSON.parse(JSON.stringify(profile))
      });
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [new Date().getFullYear()]);
      return profile;
    } else if (!record.id) {
      record.id = record.subledgerType === 'grants' ? `grant_${Date.now()}` : `sub_${Date.now()}`;
    }

    const existing = record.id
      ? await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: record.id } }).catch(() => null)
      : null;

    if (
      existing?.subledgerType &&
      String(existing.subledgerType).trim().toLowerCase() !== String(record.subledgerType || '').trim().toLowerCase()
    ) {
      this.returnStatusCode = 403;
      throw new HandledError('Cannot overwrite a record of a different subledgerType');
    }

    this.assertValidIncomingSubledgerKeys(record, existing);

    if (record.subledgerType === 'grants') {
      if (existing && existing.subledgerType === 'grants') {
        const existingYearToCheck = this.resolveGrantOpenCheckYear(existing, existing);
        assertYearOpenForMutation(this.configurations, existingYearToCheck, (s) => {
          this.returnStatusCode = s;
        });
      }
      const incomingYearToCheck = this.resolveGrantOpenCheckYear(record, record);
      assertYearOpenForMutation(this.configurations, incomingYearToCheck, (s) => {
        this.returnStatusCode = s;
      });
    } else if (record.subledgerType === 'sections') {
      if (existing) {
        const originYear = getSectionOriginYear(existing);
        const effectiveYearRaw = Number(this.body?.effectiveYear ?? record.deactivatedAtYear);
        const openCheckYear =
          Number.isFinite(effectiveYearRaw) && effectiveYearRaw >= FISCAL_YEAR_MIN
            ? effectiveYearRaw
            : originYear;
        assertYearOpenForMutation(this.configurations, openCheckYear, (s) => {
          this.returnStatusCode = s;
        });
      } else {
        assertYearOpenForMutation(this.configurations, Number(record.year || new Date().getFullYear()), (s) => {
          this.returnStatusCode = s;
        });
      }
      const prevDeactRaw = existing?.deactivatedAtYear;
      const nextDeactRaw = record.deactivatedAtYear;
      const prevDeact =
        prevDeactRaw !== undefined && prevDeactRaw !== null && String(prevDeactRaw).trim() !== ''
          ? Number(prevDeactRaw)
          : undefined;
      const nextDeact =
        nextDeactRaw !== undefined && nextDeactRaw !== null && String(nextDeactRaw).trim() !== ''
          ? Number(nextDeactRaw)
          : undefined;
      if (nextDeact !== prevDeact) {
        if (nextDeact !== undefined && Number.isFinite(nextDeact)) {
          assertYearOpenForMutation(this.configurations, nextDeact, (s) => {
            this.returnStatusCode = s;
          });
        }
        if (prevDeact !== undefined && Number.isFinite(prevDeact)) {
          assertYearOpenForMutation(this.configurations, prevDeact, (s) => {
            this.returnStatusCode = s;
          });
        }
      }
    } else if (record.subledgerType !== 'section_profile') {
      assertYearOpenForMutation(this.configurations, Number(record.year || existing?.year), (s) => {
        this.returnStatusCode = s;
      });
      if (existing?.year && record.year && Number(existing.year) !== Number(record.year)) {
        assertYearOpenForMutation(this.configurations, Number(existing.year), (s) => {
          this.returnStatusCode = s;
        });
      }
    }

    if (record.subledgerType === 'sections') {
      const originYear = existing ? getSectionOriginYear(existing) : getSectionOriginYear(record);
      const effectiveYearRaw = Number(this.body?.effectiveYear);
      const effectiveYear =
        Number.isFinite(effectiveYearRaw) && effectiveYearRaw >= FISCAL_YEAR_MIN
          ? Math.floor(effectiveYearRaw)
          : Number(record.year) || originYear;
      const isOriginClosed = Boolean(this.configurations?.isYearClosed?.(originYear));

      if (existing) {
        // Never move the persistent DB section row out of its originYear when saved from a later year
        record.year = Number(existing.year) || originYear;
        record.originYear = originYear;
        if (isOriginClosed || effectiveYear > originYear) {
          record.startingBalance = Number(existing.startingBalance) || 0;
        }
      } else {
        record.originYear = originYear;
        record.year = Number(record.year) || originYear;
      }

      const validated = this.validateSectionNipInputs(record.sectionNips, record.universityNips);
      record.sectionNips = validated.sectionNips;
      record.universityNips = validated.universityNips;
      record.universityName = typeof record.universityName === 'string' ? record.universityName.trim() : '';

      const secObj = new SectionSubAccount(record);
      if (!secObj.sectionCode) {
        this.returnStatusCode = 400;
        throw new HandledError('Section code is required');
      }

      const oldCode = existing && existing.subledgerType === 'sections'
        ? String(existing.sectionCode || existing.code || '').trim()
        : '';
      if (isOriginClosed && oldCode && oldCode.toLowerCase() !== secObj.sectionCode.toLowerCase()) {
        this.returnStatusCode = 409;
        throw new HandledError(`Cannot rename section code after its origin year (${originYear}) has closed`);
      }

      const sectionCollision = await checkSubledgerCodeUniqueness(ddb, DDB_TABLES, {
        year: effectiveYear,
        code: secObj.sectionCode,
        kind: 'SECTION',
        excludeId: record.id
      });
      if (sectionCollision) {
        this.returnStatusCode = 400;
        throw new HandledError(sectionCollision);
      }

      record.sectionCode = secObj.sectionCode;
      record.esnAccountsSectionCode = secObj.esnAccountsSectionCode || undefined;
      if (!record.esnAccountsSectionCode) delete record.esnAccountsSectionCode;
      if ('code' in record) {
        record.code = secObj.sectionCode;
      }

      const profile = new SectionProfileRecord({
        sectionCode: secObj.sectionCode,
        sectionName: secObj.sectionName,
        esnAccountsSectionCode: secObj.esnAccountsSectionCode,
        sectionNips: validated.sectionNips,
        universityName: record.universityName,
        universityNips: validated.universityNips,
        updatedAt: new Date().toISOString()
      });
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: JSON.parse(JSON.stringify(profile))
      });

      delete record.issuedDocsCount;
      delete record.issuedDocsPendingDeadlines;
      delete record.overdueIssuedDocsCount;
      delete record.overdueIssuedDocsAmountPln;
      record.updatedAt = new Date().toISOString();
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: record
      });

      if (oldCode && oldCode !== secObj.sectionCode) {
        await this.cascadeSectionCodeRename(oldCode, secObj.sectionCode, secObj, validated);
      }
      await invalidateBudgetExecutionCacheForAllYears(ddb, DDB_TABLES);

      return record;
    }

    if (record.subledgerType === 'delegations') {
      const del = new DelegationRecord(record);
      if (!del.sequenceNumber || !/^\d{1,2}\/\d{2}\/\d{4}$/.test(del.sequenceNumber)) {
        this.returnStatusCode = 400;
        throw new HandledError('Delegation number must follow XX/MM/YYYY format');
      }
      if (!del.recipientName) {
        this.returnStatusCode = 400;
        throw new HandledError('Delegated person name is required');
      }
      const existingDelsForYear = await querySubledgersByType(ddb, DDB_TABLES.subledgers, 'delegations');
      const duplicateSeq = (existingDelsForYear || []).find(
        (d: any) =>
          Number(d?.year) === Number(del.year) &&
          String(d?.id || '') !== String(record.id || '') &&
          String(d?.sequenceNumber || '').trim().toLowerCase() === del.sequenceNumber.trim().toLowerCase()
      );
      if (duplicateSeq) {
        this.returnStatusCode = 409;
        throw new HandledError(`Delegation number ${del.sequenceNumber} already exists in ${del.year}`);
      }
      const prevDel = existing && existing.subledgerType === 'delegations' ? new DelegationRecord(existing) : null;
      if (prevDel?.paymentOrigin === 'ADVANCE' && prevDel.linkedAdvanceId && prevDel.linkedAdvanceId !== del.linkedAdvanceId) {
        const prevAdvRaw = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: prevDel.linkedAdvanceId } })
          .catch(() => null);
        if (prevAdvRaw?.year) {
          assertYearOpenForMutation(this.configurations, Number(prevAdvRaw.year), (s) => {
            this.returnStatusCode = s;
          });
        }
      }
      let linkedAdvanceSummary: any;
      if (del.paymentOrigin === 'ADVANCE') {
        if (!del.linkedAdvanceId) {
          this.returnStatusCode = 400;
          throw new HandledError('Linked advance is required when payment origin is ADVANCE');
        }
        const targetAdvRaw = await ddb
          .get({ TableName: DDB_TABLES.subledgers, Key: { id: del.linkedAdvanceId } })
          .catch(() => null);
        if (!targetAdvRaw || targetAdvRaw.subledgerType !== 'advances') {
          this.returnStatusCode = 400;
          throw new HandledError('Selected advance does not exist');
        }
        if (targetAdvRaw.year) {
          assertYearOpenForMutation(this.configurations, Number(targetAdvRaw.year), (s) => {
            this.returnStatusCode = s;
          });
        }
        if (String(targetAdvRaw.currency || 'PLN').toUpperCase() !== 'PLN') {
          this.returnStatusCode = 400;
          throw new HandledError('Delegations can only be linked to PLN advances');
        }
        linkedAdvanceSummary = {
          id: String(targetAdvRaw.id),
          advanceNumber: String(targetAdvRaw.advanceNumber || targetAdvRaw.id),
          recipientName: String(targetAdvRaw.recipientName || ''),
          year: Number(targetAdvRaw.year) || undefined,
          currency: 'PLN'
        };
        const delTotal = Math.round((Number(del.totalSettledAmount || del.requestedTotalAmount) || 0) * 100) / 100;
        if (del.linkedAdvanceAmount && del.linkedAdvanceAmount > 0) {
          if (delTotal > 0 && del.linkedAdvanceAmount > delTotal + 0.005) {
            del.linkedAdvanceAmount = delTotal;
          }
        }
        const hasPartialBankRemainder =
          del.linkedAdvanceAmount > 0 && delTotal > 0 && del.linkedAdvanceAmount < delTotal - 0.005;
        if (!hasPartialBankRemainder) {
          del.payoutTxId = '';
        }
      } else {
        del.paymentOrigin = 'TRANSACTIONS';
        del.linkedAdvanceId = '';
        del.linkedAdvanceAmount = 0;
        del.linkedAdvanceSummary = undefined;
      }
      const updatedAt = new Date().toISOString();
      const plainDel: any = {
        ...record,
        ...JSON.parse(JSON.stringify(del)),
        subledgerType: 'delegations',
        updatedAt
      };
      delete plainDel.ticketsAmount;
      delete plainDel.otherExpensesAmount;
      delete plainDel.travelCost;
      if (del.paymentOrigin !== 'ADVANCE') {
        delete plainDel.linkedAdvanceSummary;
      } else if (linkedAdvanceSummary) {
        plainDel.linkedAdvanceSummary = linkedAdvanceSummary;
      }
      plainDel.linkedDocumentIds = prevDel?.linkedDocumentIds || [];
      plainDel.linkedDocumentSummaries = prevDel?.linkedDocumentSummaries || [];

      let payoutTxBookingDate = '';
      if (del.payoutTxId) {
        const rawTx = await ddb
          .get({ TableName: DDB_TABLES.transactions, Key: { id: del.payoutTxId } })
          .catch(() => null);
        payoutTxBookingDate = String(rawTx?.bookingDate || rawTx?.operationDate || '')
          .trim()
          .substring(0, 10);
      }
      const prevBaseDate = prevDel ? resolveDelegationPayoutBaseDate(prevDel) : '';
      const nextBaseDate = resolveDelegationPayoutBaseDate(
        del,
        payoutTxBookingDate ? { bookingDate: payoutTxBookingDate } : null
      );
      const grantPrepared = await validateAndPrepareEntityGrantAllocations({
        ddb,
        tables: DDB_TABLES,
        prevAllocations: prevDel?.grantAllocations || [],
        nextAllocations: del.grantAllocations || [],
        isRevenueDocument: false,
        prevDocCurrency: 'PLN',
        docCurrency: 'PLN',
        prevGrantEurRate: prevDel?.grantEurExchangeRate,
        prevGrantEurDate: prevDel?.grantEurExchangeDate,
        prevManualGrantEurExchangeRate: prevDel?.manualGrantEurExchangeRate,
        currentGrantEurRate: del.grantEurExchangeRate,
        currentGrantEurDate: del.grantEurExchangeDate,
        manualGrantEurExchangeRate: del.manualGrantEurExchangeRate,
        nbpBaseDate: nextBaseDate,
        baseDateChanged: Boolean(prevDel && prevBaseDate && nextBaseDate && prevBaseDate !== nextBaseDate),
        getPrevBaseForGrant: prevDel ? () => resolveDelegationGrantBaseAmount(prevDel) : undefined,
        getBaseForGrant: () => resolveDelegationGrantBaseAmount(del),
        onStatusCode: (s) => {
          this.returnStatusCode = s;
        }
      });
      del.grantAllocations = grantPrepared.grantAllocations;
      del.grantEurExchangeRate = grantPrepared.grantEurExchangeRate;
      del.grantEurExchangeDate = grantPrepared.grantEurExchangeDate;
      del.manualGrantEurExchangeRate = grantPrepared.manualGrantEurExchangeRate;
      plainDel.grantAllocations = grantPrepared.grantAllocations;
      if (grantPrepared.grantEurExchangeRate) {
        plainDel.grantEurExchangeRate = grantPrepared.grantEurExchangeRate;
        plainDel.grantEurExchangeDate = grantPrepared.grantEurExchangeDate;
        plainDel.manualGrantEurExchangeRate = grantPrepared.manualGrantEurExchangeRate;
      } else {
        delete plainDel.grantEurExchangeRate;
        delete plainDel.grantEurExchangeDate;
        delete plainDel.manualGrantEurExchangeRate;
      }

      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: plainDel
      });
      await Promise.all([
        syncDelegationToTransaction(ddb, DDB_TABLES, prevDel, del, this.configurations),
        syncDelegationToAdvances(ddb, DDB_TABLES, prevDel, del, this.configurations)
      ]);
      const delYear = Number(plainDel.year);
      const prevDelYear = Number(prevDel?.year);
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [
        delYear - 1,
        delYear,
        delYear + 1,
        prevDelYear - 1,
        prevDelYear,
        prevDelYear + 1
      ]);
      await this.cleanupRemovedSubledgerAttachments(existing, plainDel, plainDel.id);
      await this.signDelegationAttachments(plainDel);
      return plainDel;
    }

    if (record.subledgerType === 'advances') {
      // Preserve existing settlementRequest so ordinary payout edits never wipe recipient submissions
      if (existing && existing.subledgerType === 'advances' && existing.settlementRequest !== undefined) {
        record.settlementRequest = existing.settlementRequest;
      }
      const adv = new AdvanceRecord(record);
      if (!adv.advanceNumber || !/^\d{1,3}\/\d{4}$/.test(adv.advanceNumber)) {
        this.returnStatusCode = 400;
        throw new HandledError('Advance number must follow X/YYYY format');
      }
      if (!adv.recipientName) {
        this.returnStatusCode = 400;
        throw new HandledError('Advance recipient name is required');
      }
      const updatedAt = new Date().toISOString();
      const plainAdv = {
        ...record,
        ...JSON.parse(JSON.stringify(adv)),
        subledgerType: 'advances',
        updatedAt
      };
      const [enriched] = await this.enrichAdvancesWithDocuments([plainAdv], adv.year || new Date().getFullYear());
      const itemToSave = { ...(enriched || plainAdv), subledgerType: 'advances', updatedAt };
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: itemToSave
      });
      await syncAdvanceToTransactions(
        ddb,
        DDB_TABLES,
        existing && existing.subledgerType === 'advances' ? new AdvanceRecord(existing) : null,
        new AdvanceRecord(itemToSave),
        this.configurations
      );
      const advYear = Number(itemToSave.year);
      const prevAdvYear = Number(existing?.year);
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [
        advYear - 1,
        advYear,
        advYear + 1,
        prevAdvYear - 1,
        prevAdvYear,
        prevAdvYear + 1
      ]);
      await this.signAdvanceSettlementAttachments(itemToSave);
      return itemToSave;
    }

    if (record.subledgerType === 'compensations') {
      const comp = new DocumentCompensationRecord(record);
      if (!comp.costItems.length || !comp.revenueItems.length) {
        this.returnStatusCode = 400;
        throw new HandledError('Compensation requires at least one COST document and one REVENUE document');
      }
      const costSum = Math.round(comp.costItems.reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0) * 100) / 100;
      const revSum = Math.round(comp.revenueItems.reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0) * 100) / 100;
      if (costSum <= 0 || revSum <= 0) {
        this.returnStatusCode = 400;
        throw new HandledError('Compensation requires positive amounts on both payables and receivables sides');
      }
      if (Math.abs(costSum - revSum) > 0.005) {
        this.returnStatusCode = 400;
        throw new HandledError('Compensation payables and receivables totals must be equal');
      }
      comp.costItems = comp.costItems
        .filter((i) => (Number(i.compensatedAmount) || 0) > 0)
        .map((i) => ({ ...i, compensatedAmount: Math.round((Number(i.compensatedAmount) || 0) * 100) / 100 }));
      comp.revenueItems = comp.revenueItems
        .filter((i) => (Number(i.compensatedAmount) || 0) > 0)
        .map((i) => ({ ...i, compensatedAmount: Math.round((Number(i.compensatedAmount) || 0) * 100) / 100 }));
      comp.totalCompensatedAmount = costSum;
      comp.compensationDate = getCompensationEffectiveDate(comp) || comp.compensationDate;
      const updatedAt = new Date().toISOString();
      const prevComp = existing && existing.subledgerType === 'compensations' ? new DocumentCompensationRecord(existing) : null;
      try {
        await syncCompensationToDocuments(ddb, DDB_TABLES, prevComp, comp, {
          configurations: this.configurations
        });
      } catch (err: any) {
        if (err instanceof HandledError) {
          this.returnStatusCode = err.message.startsWith('Forbidden') ? 403 : 400;
        }
        throw err;
      }
      comp.compensationDate = getCompensationEffectiveDate(comp) || comp.compensationDate;
      const plainComp = {
        ...record,
        ...JSON.parse(JSON.stringify(comp)),
        subledgerType: 'compensations',
        updatedAt
      };
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: plainComp
      });
      await invalidateBudgetExecutionCacheForAllYears(ddb, DDB_TABLES);
      await this.cleanupRemovedSubledgerAttachments(existing, plainComp, plainComp.id);
      await Promise.all((plainComp.attachments || []).map((att: any) => this.signAttachmentItem(att)));
      return plainComp;
    }

    if (record.subledgerType === 'grants') {
      const grantObj = new GrantRecord(record);
      if (!grantObj.code) {
        this.returnStatusCode = 400;
        throw new HandledError('Grant code is required');
      }
      if (!grantObj.name) {
        this.returnStatusCode = 400;
        throw new HandledError('Grant name is required');
      }
      if (!grantObj.startDate || !grantObj.endDate) {
        this.returnStatusCode = 400;
        throw new HandledError('Grant startDate and endDate are required');
      }
      if (grantObj.startDate > grantObj.endDate) {
        this.returnStatusCode = 400;
        throw new HandledError('Grant endDate cannot be earlier than startDate');
      }
      for (const bi of grantObj.budgetItems) {
        if (!bi.name) {
          this.returnStatusCode = 400;
          throw new HandledError('Every grant budget item must have a name');
        }
        if (bi.grantPlannedAmount < 0 || bi.ownFundsPlannedAmount < 0) {
          this.returnStatusCode = 400;
          throw new HandledError('Grant budget item planned amounts must be >= 0');
        }
      }

      const existingGrants = await loadAllGrantRecords(ddb, DDB_TABLES.subledgers);
      const duplicateCode = existingGrants.find(
        (g) => g.id !== grantObj.id && g.code.toLowerCase() === grantObj.code.toLowerCase()
      );
      if (duplicateCode) {
        this.returnStatusCode = 409;
        throw new HandledError(`Grant code "${grantObj.code}" already exists.`);
      }

      const prevGrant = existing && existing.subledgerType === 'grants' ? new GrantRecord(existing) : null;
      if (prevGrant && prevGrant.status === 'SETTLED' && grantObj.status === 'SETTLED') {
        this.returnStatusCode = 409;
        throw new HandledError(
          `Grant "${prevGrant.code || prevGrant.name}" is settled and locked. Reopen the grant before editing.`
        );
      }
      if (grantObj.status === 'SETTLED') {
        grantObj.settledDate = grantObj.settledDate || prevGrant?.settledDate || getWarsawTodayIso();
      } else {
        grantObj.settledDate = undefined;
      }

      const resolvedPayouts = await resolveGrantPayoutTransactionsAndRates({
        ddb,
        transactionsTable: DDB_TABLES.transactions,
        payoutTxLinks: grantObj.payoutTxLinks,
        grantCurrency: grantObj.currency,
        existingLinks: prevGrant?.payoutTxLinks,
        onStatusCode: (s) => {
          this.returnStatusCode = s;
        }
      });
      grantObj.payoutTxLinks = resolvedPayouts.payoutTxLinks;

      const updatedAt = new Date().toISOString();
      const plainGrant: any = {
        ...JSON.parse(JSON.stringify(grantObj)),
        subledgerType: 'grants',
        createdAt: prevGrant?.createdAt || updatedAt,
        updatedAt
      };
      delete plainGrant.payoutTxSummaries;
      delete plainGrant.linkedCosts;
      delete plainGrant.linkedDocumentsCount;
      delete plainGrant.linkedDelegationsCount;
      delete plainGrant.totalFromGrantExecuted;
      delete plainGrant.totalOwnFundsExecuted;
      delete plainGrant.totalReceivedPayouts;
      for (const bi of plainGrant.budgetItems || []) {
        delete bi.fromGrantExecuted;
        delete bi.ownFundsExecuted;
        delete bi.totalExecuted;
        delete bi.remainingGrantPlanned;
      }

      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: plainGrant
      });

      await logEntityChange(ddb, {
        level: 'INFO',
        category: 'SUBLEDGERS',
        action: existing ? 'SUBLEDGER_UPDATED' : 'SUBLEDGER_CREATED',
        summary: existing
          ? `Grant updated: ${grantObj.code} — ${grantObj.name}`
          : `Grant created: ${grantObj.code} — ${grantObj.name}`,
        actor: this.user,
        entityType: 'SUBLEDGER',
        entityId: plainGrant.id,
        entityLabel: `${grantObj.code} — ${grantObj.name}`,
        before: existing ? JSON.parse(JSON.stringify(existing)) : undefined,
        after: JSON.parse(JSON.stringify(plainGrant)),
        event: this.event,
        logsConfig: this.configurations?.logsConfig,
        metadata: { subledgerType: 'grants', year: plainGrant.year }
      });

      await this.cleanupRemovedSubledgerAttachments(existing, plainGrant, plainGrant.id);

      const [hydrated] = await hydrateGrantsWithExecution({
        ddb,
        tables: DDB_TABLES,
        grants: [new GrantRecord(plainGrant)],
        includeLinkedCosts: true
      });
      const resultGrant = {
        ...JSON.parse(JSON.stringify(hydrated || grantObj)),
        subledgerType: 'grants'
      };
      await this.signGrantAttachments(resultGrant);
      return resultGrant;
    }

    if (record.subledgerType === 'deposits') {
      delete record.depositNumber;
      if (record.status === 'ACTIVE') {
        delete record.endedAtYear;
      } else {
        const maturityYear = extractIsoYear(record.maturityDate);
        const rawEndedYear = Number(record.endedAtYear);
        if (Number.isFinite(rawEndedYear) && rawEndedYear > 1900) {
          record.endedAtYear = Math.round(rawEndedYear);
        } else if (existing?.subledgerType === 'deposits' && existing.status === record.status && existing.endedAtYear) {
          record.endedAtYear = existing.endedAtYear;
        } else {
          record.endedAtYear =
            (record.status === 'MATURED' && maturityYear) ||
            Number(record.year) ||
            new Date().getFullYear();
        }
      }
    }

    if (record.subledgerType === 'meeting_folders') {
      const folderObj = new MeetingFolderRecord(record);
      if (!folderObj.namePl && !folderObj.nameEn && !folderObj.name) {
        this.returnStatusCode = 400;
        throw new HandledError('At least one folder name (PL or EN) is required');
      }
      record.folderKind = folderObj.folderKind;
      record.name = folderObj.namePl || folderObj.nameEn || folderObj.name;
      if (folderObj.namePl) {
        record.namePl = folderObj.namePl;
      } else {
        delete record.namePl;
      }
      if (folderObj.nameEn) {
        record.nameEn = folderObj.nameEn;
      } else {
        delete record.nameEn;
      }
      record.description = folderObj.description || '';
      record.year = Number(folderObj.year) || new Date().getFullYear();
    }

    if (record.subledgerType === 'meetings') {
      const meetingObj = new MeetingRecord(record);
      if (!meetingObj.name || !meetingObj.name.trim()) {
        this.returnStatusCode = 400;
        throw new HandledError('Sub-budget name is required');
      }

      if (meetingObj.subBudgetKind === 'GROUP') {
        for (const ln of meetingObj.lines) {
          if (!ln.code) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.name || ln.id}" must have a code`);
          }
          if (!ln.name) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.code}" must have a name`);
          }
          if (ln.plannedAmount < 0 || Number.isNaN(ln.plannedAmount)) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.code}" planned amount must be >= 0`);
          }
        }

        const groupCollision = await checkSubledgerCodesUniqueness(ddb, DDB_TABLES, {
          year: Number(meetingObj.year),
          codes: meetingObj.lines.map((l) => l.code),
          kind: 'SUB_BUDGET',
          excludeId: record.id
        });
        if (groupCollision) {
          this.returnStatusCode = 400;
          throw new HandledError(groupCollision);
        }

        record.subBudgetKind = 'GROUP';
        record.code = '';
        record.folderId = meetingObj.folderId;
        record.revenueBudgetCode = '';
        record.totalRevenue = 0;
        record.federationGrant = 0;
        record.expenseBudgetCode = meetingObj.expenseBudgetCode;
        record.budgetCode = meetingObj.expenseBudgetCode;
        record.isActive = meetingObj.isActive;
        record.termPeriod = meetingObj.termPeriod;
        record.ownerName = meetingObj.ownerName;
        record.lines = meetingObj.lines;
        record.plannedAmount = meetingObj.plannedAmount;
      } else {
        if (!meetingObj.code) {
          this.returnStatusCode = 400;
          throw new HandledError('Sub-budget code is required');
        }
        const meetingCollision = await checkSubledgerCodeUniqueness(ddb, DDB_TABLES, {
          year: Number(meetingObj.year),
          code: meetingObj.code,
          kind: 'SUB_BUDGET',
          excludeId: record.id
        });
        if (meetingCollision) {
          this.returnStatusCode = 400;
          throw new HandledError(meetingCollision);
        }
        record.subBudgetKind = 'EVENT';
        record.code = meetingObj.code;
        record.isActive = meetingObj.isActive;
        record.folderId = meetingObj.folderId;
      }

      if (meetingObj.viewerUsernames && meetingObj.viewerUsernames.length > 0) {
        let resolvedViewers = meetingObj.viewerUsernames;
        if (DDB_TABLES.users) {
          try {
            const rawUsers = await ddb.scan({
              TableName: DDB_TABLES.users,
              ProjectionExpression: 'userId, nickname, preferredUsername, isGuest'
            });
            if (Array.isArray(rawUsers) && rawUsers.length > 0) {
              resolvedViewers = resolveViewerHandlesToUserIds(meetingObj.viewerUsernames, rawUsers);
            }
          } catch (err) {
            console.warn('Failed to resolve sub-budget viewer handles to userIds, keeping provided values', err);
          }
        }
        record.viewerUsernames = resolvedViewers;
      } else {
        delete record.viewerUsernames;
      }
      if (meetingObj.viewerRolePatterns && meetingObj.viewerRolePatterns.length > 0) {
        record.viewerRolePatterns = meetingObj.viewerRolePatterns;
      } else {
        delete record.viewerRolePatterns;
      }
    }

    record.updatedAt = new Date().toISOString();

    await ddb.put({
      TableName: DDB_TABLES.subledgers,
      Item: record
    });

    await logEntityChange(ddb, {
      level: 'INFO',
      category: 'SUBLEDGERS',
      action: existing ? 'SUBLEDGER_UPDATED' : 'SUBLEDGER_CREATED',
      summary: existing
        ? `Sub-ledger (${record.subledgerType}) updated: ${record.name || record.title || record.code || record.id}`
        : `Sub-ledger (${record.subledgerType}) created: ${record.name || record.title || record.code || record.id}`,
      actor: this.user,
      entityType: 'SUBLEDGER',
      entityId: record.id,
      entityLabel: record.name || record.title || record.code || record.id,
      before: existing ? JSON.parse(JSON.stringify(existing)) : undefined,
      after: JSON.parse(JSON.stringify(record)),
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { subledgerType: record.subledgerType, year: record.year }
    });

    if (record.subledgerType === 'deposits') {
      await invalidateBudgetExecutionCacheForAllYears(ddb, DDB_TABLES);
    } else if (record.subledgerType === 'transfers') {
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [Number(record.year), Number(existing?.year)]);
    }

    await this.cleanupRemovedSubledgerAttachments(existing, record, record.id);

    if (record.subledgerType === 'meetings' && record.year) {
      const meeting = new MeetingRecord(record);
      const renames: CodeRenamePair[] = [];
      if (existing && existing.subledgerType === 'meetings') {
        if (meeting.subBudgetKind === 'EVENT') {
          const oldCode = String(existing.code || '').trim();
          const newCode = String(meeting.code || '').trim();
          if (oldCode && newCode && oldCode.toLowerCase() !== newCode.toLowerCase()) {
            renames.push({ oldCode, newCode, codeType: 'MEETING_CODE' });
          }
        } else if (meeting.subBudgetKind === 'GROUP' && Array.isArray(existing.lines)) {
          const oldById = new Map<string, string>();
          for (const oldLn of existing.lines) {
            if (oldLn?.id && oldLn?.code) {
              oldById.set(String(oldLn.id), String(oldLn.code).trim());
            }
          }
          for (const ln of meeting.lines || []) {
            const oldCode = ln?.id ? oldById.get(String(ln.id)) : undefined;
            const newCode = String(ln?.code || '').trim();
            if (oldCode && newCode && oldCode.toLowerCase() !== newCode.toLowerCase()) {
              renames.push({ oldCode, newCode, codeType: 'MEETING_CODE' });
            }
          }
        }
      }
      if (renames.length > 0) {
        await cascadeYearCodeRenames({
          ddb,
          tables: DDB_TABLES,
          year: Number(record.year),
          renames,
          excludeMeetingId: record.id,
          configurations: this.configurations
        });
      }
      const meetingYr = Number(record.year);
      await invalidateBudgetExecutionCache(
        ddb,
        DDB_TABLES,
        renames.length > 0
          ? [meetingYr - 1, meetingYr, meetingYr + 1, Number(existing?.year)]
          : [meetingYr, Number(existing?.year)]
      );
      const fallbackRate = await this.getFallbackEurRateForYear(Number(record.year));
      const [computed] = await applyLiveSubBudgetsExecution(
        ddb,
        DDB_TABLES,
        [meeting],
        Number(record.year),
        fallbackRate,
        this.configurations
      );
      return computed || meeting;
    }

    return record;
  }

  private async cleanupRemovedSubledgerAttachments(prevRecord: any, nextRecord: any | null, id?: string): Promise<void> {
    if (!prevRecord) return;
    await cleanupRemovedAttachmentsFromS3({
      ddb,
      s3,
      bucket: S3_BUCKET_MEDIA,
      stage: STAGE,
      tables: DDB_TABLES,
      prevRecord,
      nextRecord,
      configurations: this.configurations,
      excludeSubledgerId: id
    }).catch((err) => {
      console.warn('Failed to cleanup subledger attachments from S3', { id, err });
    });
  }

  protected async deleteResource(): Promise<any> {
    this.assertWriteAccess();
    const id = (this.pathParameters as any)?.id;
    const typeParam = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Record ID required');
    }

    const existing = await ddb.get({
      TableName: DDB_TABLES.subledgers,
      Key: { id }
    }).catch(() => null);

    if (existing) {
      const existingScope = this.subledgerTypeToScope(existing.subledgerType);
      if (!existingScope) {
        this.returnStatusCode = 403;
        throw new HandledError(`Forbidden - non-writable subledgerType: ${existing.subledgerType || 'unknown'}`);
      }
      this.assertWriteAccess(existingScope);
      if (
        typeParam &&
        String(typeParam).trim().toLowerCase() !== String(existing.subledgerType).trim().toLowerCase()
      ) {
        this.returnStatusCode = 400;
        throw new HandledError('Subledger type mismatch');
      }
    }

    if (existing && existing.subledgerType === 'grants') {
      const grantYearToCheck = this.resolveGrantOpenCheckYear(existing, existing);
      assertYearOpenForMutation(this.configurations, grantYearToCheck, (s) => {
        this.returnStatusCode = s;
      });
      if (existing.status === 'SETTLED') {
        this.returnStatusCode = 409;
        throw new HandledError('Cannot delete a settled grant. Reopen the grant first.');
      }
      const [rawDocs, rawDelegations] = await Promise.all([
        ddb.scan({ TableName: DDB_TABLES.documents }),
        querySubledgersByType(ddb, DDB_TABLES.subledgers, 'delegations')
      ]);
      const docsUsingGrant = (rawDocs || []).filter(
        (d: any) =>
          Array.isArray(d?.grantAllocations) &&
          d.grantAllocations.some((a: any) => a?.grantId === existing.id)
      );
      const activeDocsUsingGrant = docsUsingGrant.filter(
        (d: any) => d?.status !== 'CANCELLED' && d?.status !== 'DRAFT'
      );
      const delegationsUsingGrant = (rawDelegations || []).filter(
        (d: any) =>
          Array.isArray(d?.grantAllocations) &&
          d.grantAllocations.some((a: any) => a?.grantId === existing.id)
      );
      if (activeDocsUsingGrant.length > 0 || delegationsUsingGrant.length > 0) {
        this.returnStatusCode = 409;
        throw new HandledError('Cannot delete a grant that has linked documents or delegations. Unlink them first.');
      }
      const inactiveDocsUsingGrant = docsUsingGrant.filter(
        (d: any) => d?.status === 'CANCELLED' || d?.status === 'DRAFT'
      );
      if (inactiveDocsUsingGrant.length > 0) {
        const nowIso = new Date().toISOString();
        for (const rawDoc of inactiveDocsUsingGrant) {
          if (rawDoc?.year) {
            assertYearOpenForMutation(this.configurations, Number(rawDoc.year), (s) => {
              this.returnStatusCode = s;
            });
          }
          const cleanedAllocs = (rawDoc.grantAllocations || []).filter(
            (a: any) => a?.grantId !== existing.id
          );
          await ddb.put({
            TableName: DDB_TABLES.documents,
            Item: {
              ...rawDoc,
              grantAllocations: cleanedAllocs,
              updatedAt: nowIso
            }
          });
        }
      }
    } else if (existing && existing.subledgerType !== 'section_profile') {
      assertYearOpenForMutation(this.configurations, Number(existing.year), (s) => {
        this.returnStatusCode = s;
      });
    }

    if (existing && existing.subledgerType === 'delegations') {
      const delToCheck = new DelegationRecord(existing);
      await assertNoSettledGrantLinksOnDelete(ddb, DDB_TABLES.subledgers, delToCheck.grantAllocations, (s) => {
        this.returnStatusCode = s;
      });
    }

    if (existing && existing.subledgerType === 'compensations') {
      const deletedComp = new DocumentCompensationRecord(existing);
      try {
        await syncCompensationToDocuments(ddb, DDB_TABLES, deletedComp, null, {
          configurations: this.configurations
        });
      } catch (err: any) {
        if (err instanceof HandledError) {
          this.returnStatusCode = err.message.startsWith('Forbidden') ? 403 : 400;
        }
        throw err;
      }
    }

    let advanceExtraDocYears: number[] = [];
    if (existing && existing.subledgerType === 'advances') {
      const [rawDocsForAdv, rawDelsForAdv] = await Promise.all([
        ddb.scan({ TableName: DDB_TABLES.documents }).catch(() => []),
        querySubledgersByType(ddb, DDB_TABLES.subledgers, 'delegations').catch(() => [])
      ]);
      const activeDocsReferencingAdv = (rawDocsForAdv || []).filter(
        (d: any) =>
          d?.status !== 'CANCELLED' &&
          d?.status !== 'DRAFT' &&
          d?.paymentOrigin === 'ADVANCE' &&
          (d?.linkedAdvanceId === existing.id || d?.advanceId === existing.id)
      );
      const delsReferencingAdv = (rawDelsForAdv || []).filter(
        (d: any) =>
          d?.paymentOrigin === 'ADVANCE' &&
          d?.linkedAdvanceId === existing.id
      );
      for (const d of activeDocsReferencingAdv) {
        if (d?.year && this.configurations?.isYearClosed?.(Number(d.year))) {
          this.returnStatusCode = 409;
          throw new HandledError(
            `Cannot delete advance referenced by document in closed fiscal year (${d.year}).`
          );
        }
      }
      for (const d of delsReferencingAdv) {
        if (d?.year && this.configurations?.isYearClosed?.(Number(d.year))) {
          this.returnStatusCode = 409;
          throw new HandledError(
            `Cannot delete advance referenced by delegation in closed fiscal year (${d.year}).`
          );
        }
      }
      advanceExtraDocYears = activeDocsReferencingAdv
        .map((d: any) => Number(d?.year))
        .filter((y: number) => Number.isFinite(y) && y > 1990);
    }

    await ddb.delete({
      TableName: DDB_TABLES.subledgers,
      Key: { id }
    });

    await writeAuditLog(ddb, {
      level: 'WARN',
      category: 'SUBLEDGERS',
      action: 'SUBLEDGER_DELETED',
      summary: `Sub-ledger (${existing?.subledgerType || 'unknown'}) deleted: ${existing?.name || existing?.title || existing?.code || id}`,
      actor: this.user,
      entityType: 'SUBLEDGER',
      entityId: id,
      entityLabel: existing?.name || existing?.title || existing?.code || id,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { subledgerType: existing?.subledgerType, year: existing?.year }
    });

    await this.cleanupRemovedSubledgerAttachments(existing, null, id);

    if (existing && existing.subledgerType === 'delegations') {
      const deletedDel = new DelegationRecord(existing);
      await Promise.all([
        syncDelegationToTransaction(ddb, DDB_TABLES, deletedDel, null, this.configurations),
        syncDelegationToAdvances(ddb, DDB_TABLES, deletedDel, null, this.configurations),
        unlinkDeletedDelegationFromDocuments(ddb, DDB_TABLES, deletedDel, this.configurations)
      ]);
    }

    if (existing && existing.subledgerType === 'advances') {
      const deletedAdv = new AdvanceRecord(existing);
      await Promise.all([
        syncAdvanceToTransactions(ddb, DDB_TABLES, deletedAdv, null, this.configurations),
        unlinkDeletedAdvanceFromDelegations(ddb, DDB_TABLES, deletedAdv, this.configurations),
        unlinkDeletedAdvanceFromDocuments(ddb, DDB_TABLES, deletedAdv, this.configurations, advanceExtraDocYears)
      ]);
    }

    if (existing && existing.subledgerType === 'meeting_folders' && existing.year) {
      const yearMeetings: any[] = await ddb
        .query({
          TableName: DDB_TABLES.subledgers,
          IndexName: 'byYearType',
          KeyConditionExpression: '#yr = :year AND #tp = :type',
          ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
          ExpressionAttributeValues: { ':year': Number(existing.year), ':type': 'meetings' }
        })
        .catch(() => []);
      const affected = (yearMeetings || []).filter((m) => m.folderId === existing.id);
      if (affected.length > 0) {
        const now = new Date().toISOString();
        await Promise.all(
          affected.map((m) => {
            const cleaned = { ...m, updatedAt: now };
            delete cleaned.folderId;
            return ddb.put({ TableName: DDB_TABLES.subledgers, Item: cleaned });
          })
        );
      }
    }

    if (existing) {
      if (existing.subledgerType === 'deposits' || existing.subledgerType === 'compensations' || existing.subledgerType === 'sections') {
        await invalidateBudgetExecutionCacheForAllYears(ddb, DDB_TABLES);
      } else if (
        existing.subledgerType === 'delegations' ||
        existing.subledgerType === 'advances'
      ) {
        const delYr = Number(existing.year);
        await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [
          delYr - 1,
          delYr,
          delYr + 1,
          ...advanceExtraDocYears
        ]);
      } else if (
        existing.subledgerType === 'meetings' ||
        existing.subledgerType === 'transfers'
      ) {
        await invalidateBudgetExecutionCache(ddb, DDB_TABLES, Number(existing.year));
      }
    }

    return { success: true, deletedId: id };
  }
}
