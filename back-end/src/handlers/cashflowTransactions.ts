import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import {
  BankTransactionRecord,
  CashLedgerValidationResult,
  compareCashTransactionsChronologically,
  filterBankTransactionRecords,
  isCashTransaction,
  validateCashDeskLedgerInvariants
} from '../models/cashflow-transaction.model';
import { AnnualBudget } from '../models/annual-budget.model';
import { AppPermission, Configurations, FISCAL_YEAR_MAX, FISCAL_YEAR_MIN } from '../models/configurations.model';
import { User } from '../models/user.model';
import { syncTransactionToTargets, validateTransactionSyncTargetYears } from '../services/financesSync';
import {
  assertTransactionNotLinkedToSettledGrant,
  attachGrantSummariesToTransactions
} from '../services/grantBackendHelper';
import { importCashflowTransactions } from '../services/cashflowImport';
import { resolveNbpEurRateBeforeDate } from '../services/nbpExchangeRate';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { invalidateBudgetExecutionCache } from '../services/budgetExecutionCache';
import {
  assertFinancesWriteAccess,
  canAccessFinancesSubtab,
  canEditFinancesSubtab,
  canExportFinancesSubtab,
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  hasFinancesViewAllAccess,
  hasFinancesWriteAccess,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import {
  cleanupRemovedAttachmentsFromS3,
  isS3KeyUploadedByUser,
  transactionContainsS3Key
} from '../services/attachmentCleanup';
import { buildOcrCacheKey } from '../services/documentOcrService';
import { signS3GetUrl } from '../services/s3SignedUrls';
import { paginateItems, parsePaginationParams } from '../utils/pagination';
import { handleSetEntityFlag } from '../utils/flagUpdate';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox,
  requests: process.env.DDB_TABLE_financial_requests,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  budgets: process.env.DDB_TABLE_annual_budgets || `${PROJECT}-${STAGE}-annual_budgets`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();
const s3 = new S3();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new CashflowTransactionsRC(ev, cb).handleRequest();

class CashflowTransactionsRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
  }

  private canReadViaLinkedSubtab(): boolean {
    if (!this.user) return false;
    return (
      this.user.hasPermission(AppPermission.FINANCES.LINKS) ||
      this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      this.user.hasPermission(AppPermission.FINANCES.DOCUMENTS) ||
      this.user.hasPermission(AppPermission.FINANCES.FISCAL) ||
      this.user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
      this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      this.user.hasPermission(AppPermission.FINANCES.GRANTS) ||
      this.user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
      this.user.hasPermission(AppPermission.FINANCES.DELEGATIONS)
    );
  }

  private canAccessBankTransactions(isReadMethod: boolean): boolean {
    if (!this.user) return false;
    if (canAccessFinancesSubtab(this.user, 'TRANSACTIONS_BANK')) return true;
    return isReadMethod && this.canReadViaLinkedSubtab();
  }

  private canAccessCashTransactions(isReadMethod: boolean): boolean {
    if (!this.user) return false;
    if (canAccessFinancesSubtab(this.user, 'TRANSACTIONS_CASH')) return true;
    return isReadMethod && this.canReadViaLinkedSubtab();
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';
    const rawAccountType = String((this.queryParams as any)?.accountType || '').trim().toUpperCase();

    if (rawAccountType === 'BANK') {
      if (!this.canAccessBankTransactions(isReadMethod)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - FINANCES.TRANSACTIONS.BANK permission required');
      }
    } else if (rawAccountType === 'CASH') {
      if (!this.canAccessCashTransactions(isReadMethod)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - FINANCES.TRANSACTIONS.CASH permission required');
      }
    } else {
      const canViewAny =
        canAccessFinancesSubtab(this.user, 'TRANSACTIONS_BANK') ||
        canAccessFinancesSubtab(this.user, 'TRANSACTIONS_CASH') ||
        (isReadMethod && this.canReadViaLinkedSubtab());
      if (!canViewAny) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - insufficient finances permissions');
      }
    }

    if (!isReadMethod) {
      assertFinancesWriteAccess(this.user, {
        onStatusCode: status => {
          this.returnStatusCode = status;
        }
      });
    }
  }

  private filterTransactions(
    records: BankTransactionRecord[],
    search: string,
    forcedAccountType?: 'ALL' | 'BANK' | 'CASH'
  ): BankTransactionRecord[] {
    const q = this.queryParams || {};
    const requestedAccountType = forcedAccountType || (String(q.accountType || 'ALL').trim().toUpperCase() as any);
    return filterBankTransactionRecords(records, {
      accountType: requestedAccountType === 'CASH' || requestedAccountType === 'BANK' ? requestedAccountType : 'ALL',
      currency: q.currency,
      direction: q.direction,
      settlement: q.settlement,
      flaggedOnly: q.flaggedOnly === '1' || q.flaggedOnly === 'true',
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      amountFrom: q.amountFrom,
      amountTo: q.amountTo,
      search
    });
  }

  private async signTransactionAttachments(records: BankTransactionRecord[]): Promise<void> {
    const cashTxs = records.filter((t) => Array.isArray(t.attachments) && t.attachments.length > 0);
    if (cashTxs.length === 0) return;
    await Promise.all(
      cashTxs.map(async (tx) => {
        for (const att of tx.attachments || []) {
          if (att?.s3Key) {
            try {
              att.url = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.s3Key);
            } catch {
              // Preserve existing url if presigning fails
            }
          }
          if (att?.ocrS3Key) {
            try {
              att.ocrUrl = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.ocrS3Key);
            } catch {
              // Ignore OCR signing errors
            }
          }
        }
      })
    );
  }

  private assertValidIncomingTransactionKeys(
    tx: BankTransactionRecord,
    existingTx: BankTransactionRecord | null
  ): void {
    const canAttachAnyStageKey = Boolean(this.user?.isAdministrator || this.user?.isManager);
    const callerUserId = this.user?.userId || '';
    for (const att of tx.attachments || []) {
      if (!att || typeof att !== 'object') continue;
      const rawS3Key = String(att.s3Key || '').trim();
      let cleanS3Key = '';
      if (rawS3Key) {
        if (rawS3Key.includes('..') || rawS3Key.includes('\\')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - invalid attachment s3Key');
        }
        cleanS3Key = rawS3Key.replace(/^\/+/, '');
        const alreadyOnExisting =
          Boolean(existingTx) &&
          (transactionContainsS3Key(existingTx, rawS3Key) || transactionContainsS3Key(existingTx, cleanS3Key));
        if (!alreadyOnExisting) {
          if (!cleanS3Key.startsWith(`documents/${STAGE}/`)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - invalid attachment s3Key');
          }
          const uploadedByCaller = Boolean(callerUserId && isS3KeyUploadedByUser(cleanS3Key, STAGE, callerUserId));
          if (!canAttachAnyStageKey && !uploadedByCaller) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - attachment key does not belong to the authenticated user');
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
          Boolean(existingTx) &&
          (transactionContainsS3Key(existingTx, rawOcrKey) || transactionContainsS3Key(existingTx, cleanOcrKey));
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
    }
  }

  protected async getResources(forcedYear?: number): Promise<any> {
    const yearParam = forcedYear || (this.pathParameters as any)?.year || (this.queryParams as any)?.year || (this.pathParameters as any)?.id;
    const year = typeof yearParam === 'number' ? yearParam : parseInt(yearParam, 10);
    const pagination = parsePaginationParams(this.queryParams);
    const exportAll = this.queryParams?.exportAll === '1' || this.queryParams?.exportAll === 'true';

    let records: BankTransactionRecord[];
    if (year && !isNaN(year)) {
      const items: any[] = await ddb.query({
        TableName: DDB_TABLES.transactions,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': year },
        ScanIndexForward: false
      }).catch(() => []);
      records = (items || []).map((t: any) => new BankTransactionRecord(t));
    } else {
      const all = await ddb.scan({ TableName: DDB_TABLES.transactions }).catch(() => []);
      records = (all || []).map((t: any) => new BankTransactionRecord(t));
    }

    const rawAccountParam = String(this.queryParams?.accountType || '').trim().toUpperCase();
    const canBank = this.canAccessBankTransactions(true);
    const canCash = this.canAccessCashTransactions(true);
    let enforcedAccountFilter: 'ALL' | 'BANK' | 'CASH' =
      rawAccountParam === 'CASH' || rawAccountParam === 'BANK' ? rawAccountParam : 'ALL';

    if (enforcedAccountFilter === 'ALL') {
      if (canCash && !canBank) enforcedAccountFilter = 'CASH';
      else if (canBank && !canCash) enforcedAccountFilter = 'BANK';
    }

    if (enforcedAccountFilter === 'BANK') {
      records = records.filter((t) => !isCashTransaction(t));
    } else if (enforcedAccountFilter === 'CASH') {
      records = records.filter((t) => isCashTransaction(t));
    }

    const skipSign = String(this.queryParams?.skipSign || '').toLowerCase() === '1' || String(this.queryParams?.skipSign || '').toLowerCase() === 'true';

    const sortDir = String(this.queryParams?.sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const sortTxs = (list: BankTransactionRecord[]) => {
      list.sort((a, b) => {
        if (isCashTransaction(a) && isCashTransaction(b)) {
          const cmp = compareCashTransactionsChronologically(a, b);
          return sortDir === 'asc' ? cmp : -cmp;
        }
        const dateA = (a.bookingDate || a.operationDate || '').substring(0, 10);
        const dateB = (b.bookingDate || b.operationDate || '').substring(0, 10);
        const dateComp = sortDir === 'asc' ? dateA.localeCompare(dateB) : dateB.localeCompare(dateA);
        if (dateComp !== 0) return dateComp;
        const seqA = Number(a.statementSequenceNumber) || 0;
        const seqB = Number(b.statementSequenceNumber) || 0;
        if (seqA !== seqB) {
          return sortDir === 'asc' ? seqB - seqA : seqA - seqB;
        }
        const createdA = String(a.createdAt || '');
        const createdB = String(b.createdAt || '');
        if (createdA !== createdB) {
          return sortDir === 'asc' ? createdA.localeCompare(createdB) : createdB.localeCompare(createdA);
        }
        return sortDir === 'asc'
          ? String(a.id || '').localeCompare(String(b.id || ''))
          : String(b.id || '').localeCompare(String(a.id || ''));
      });
    };

    if (exportAll) {
      let exportAccountFilter = enforcedAccountFilter;
      if (enforcedAccountFilter === 'CASH') {
        if (!canExportFinancesSubtab(this.user, 'TRANSACTIONS_CASH')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - FINANCES.EXPORT permission required');
        }
      } else if (enforcedAccountFilter === 'BANK') {
        if (!canExportFinancesSubtab(this.user, 'TRANSACTIONS_BANK')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - FINANCES.EXPORT permission required');
        }
      } else {
        const canExportBank = canExportFinancesSubtab(this.user, 'TRANSACTIONS_BANK');
        const canExportCash = canExportFinancesSubtab(this.user, 'TRANSACTIONS_CASH');
        if (!canExportBank && !canExportCash) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - FINANCES.EXPORT permission required');
        }
        if (canExportBank && !canExportCash) {
          exportAccountFilter = 'BANK';
          records = records.filter((t) => !isCashTransaction(t));
        } else if (canExportCash && !canExportBank) {
          exportAccountFilter = 'CASH';
          records = records.filter((t) => isCashTransaction(t));
        }
      }
      sortTxs(records);
      const filteredExport = this.filterTransactions(
        records,
        pagination.search || String(this.queryParams?.search || ''),
        exportAccountFilter
      );
      await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, filteredExport);
      if (!skipSign) await this.signTransactionAttachments(filteredExport);
      return filteredExport;
    }

    if (pagination.enabled) {
      sortTxs(records);
      const filtered = this.filterTransactions(records, pagination.search, enforcedAccountFilter);
      const paged = paginateItems(filtered, pagination, records.length);
      await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, paged.items || []);
      if (!skipSign) await this.signTransactionAttachments(paged.items || []);
      return paged;
    }

    if (enforcedAccountFilter === 'CASH' || this.queryParams?.sortOrder) {
      sortTxs(records);
    }
    await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, records);
    if (!skipSign) await this.signTransactionAttachments(records);
    return records;
  }

  protected async getResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      return this.getResources();
    }

    const year = parseInt(id, 10);
    if (!isNaN(year) && year >= FISCAL_YEAR_MIN && year <= FISCAL_YEAR_MAX && /^\d{4}$/.test(id)) {
      return this.getResources(year);
    }

    const tx = await ddb.get({
      TableName: DDB_TABLES.transactions,
      Key: { id }
    }).catch(() => null);

    if (!tx) {
      this.returnStatusCode = 404;
      throw new HandledError('Transaction not found');
    }
    const txRecord = new BankTransactionRecord(tx);
    const canReadRecord = isCashTransaction(txRecord)
      ? this.canAccessCashTransactions(true)
      : this.canAccessBankTransactions(true);
    if (!canReadRecord) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient transaction permissions');
    }
    await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, [txRecord]);
    await this.signTransactionAttachments([txRecord]);
    return txRecord;
  }

  protected async postResources(): Promise<any> {
    return this.postResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async patchResources(): Promise<any> {
    return this.patchResource();
  }

  protected async patchResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Transaction ID required');
    }
    const existing = await ddb.get({ TableName: DDB_TABLES.transactions, Key: { id } }).catch(() => null);
    if (!existing) {
      this.returnStatusCode = 404;
      throw new HandledError('Transaction not found');
    }
    const targetScope = isCashTransaction(existing) ? 'TRANSACTIONS_CASH' : 'TRANSACTIONS_BANK';
    assertFinancesWriteAccess(this.user, {
      scope: targetScope,
      onStatusCode: status => {
        this.returnStatusCode = status;
      }
    });
    return handleSetEntityFlag({
      ddb,
      tableName: DDB_TABLES.transactions,
      configurations: this.configurations,
      id,
      body: this.body,
      notFoundMessage: 'Transaction not found',
      setReturnStatusCode: (code) => {
        this.returnStatusCode = code;
      }
    });
  }

  private async refreshAffectedCashBalances(
    yearTxs: BankTransactionRecord[],
    balancesById: Record<string, number>,
    excludeId?: string
  ): Promise<void> {
    const updates: Array<{ id: string; balanceAfter: number }> = [];
    for (const item of yearTxs) {
      if (!item?.id || item.id === excludeId || !isCashTransaction(item)) continue;
      const nextBal = balancesById[item.id];
      if (nextBal === undefined) continue;
      const prevBal =
        item.balanceAfter !== undefined && item.balanceAfter !== null && !isNaN(Number(item.balanceAfter))
          ? Math.round(Number(item.balanceAfter) * 100) / 100
          : undefined;
      if (prevBal === undefined || Math.abs(prevBal - nextBal) > 0.005) {
        updates.push({ id: item.id, balanceAfter: nextBal });
      }
    }
    if (updates.length > 0) {
      await Promise.all(
        updates.map(({ id, balanceAfter }) =>
          ddb.update({
            TableName: DDB_TABLES.transactions,
            Key: { id },
            UpdateExpression: 'SET balanceAfter = :bal',
            ExpressionAttributeValues: { ':bal': balanceAfter }
          })
        )
      );
    }
  }

  protected async putResource(): Promise<any> {
    const tx = new BankTransactionRecord(this.body);
    delete tx.linkedGrantSummaries;
    if (!tx.id) {
      tx.id = isCashTransaction(tx) ? `cash_${Date.now()}` : `tx_${Date.now()}`;
    }
    tx.updatedAt = new Date().toISOString();
    assertYearOpenForMutation(this.configurations, tx.year, (s) => {
      this.returnStatusCode = s;
    });

    const existing = await ddb.get({
      TableName: DDB_TABLES.transactions,
      Key: { id: tx.id }
    }).catch(() => null);
    const existingTx = existing ? new BankTransactionRecord(existing) : null;
    if (existing?.createdAt) {
      tx.createdAt = String(existing.createdAt);
    }

    if (existingTx && isCashTransaction(existingTx) !== isCashTransaction(tx)) {
      this.returnStatusCode = 400;
      throw new HandledError('Cannot convert existing transaction account type between BANK and CASH');
    }

    const scope = isCashTransaction(tx) ? 'TRANSACTIONS_CASH' : 'TRANSACTIONS_BANK';
    assertFinancesWriteAccess(this.user, {
      scope,
      onStatusCode: status => {
        this.returnStatusCode = status;
      }
    });

    if (existingTx?.year && existingTx.year !== tx.year) {
      assertYearOpenForMutation(this.configurations, existingTx.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    this.assertValidIncomingTransactionKeys(tx, existingTx);

    let cashValidation: CashLedgerValidationResult | null = null;
    let yearTxsForBalanceRefresh: BankTransactionRecord[] = [];
    let oldYearCashValidation: CashLedgerValidationResult | null = null;
    let oldYearTxsForBalanceRefresh: BankTransactionRecord[] = [];

    if (isCashTransaction(tx)) {
      tx.accountType = 'CASH';
      tx.accountIban = 'CASH_PLN';
      tx.currency = 'PLN';
      tx.source = tx.source || 'CASH_DESK';
      if (!tx.bookingDate && tx.operationDate) tx.bookingDate = tx.operationDate;
      if (!tx.operationDate && tx.bookingDate) tx.operationDate = tx.bookingDate;

      if (existingTx && isCashTransaction(existingTx) && existingTx.year && existingTx.year !== tx.year) {
        const [rawOldYearTxs, oldBudgetRaw] = await Promise.all([
          ddb.query({
            TableName: DDB_TABLES.transactions,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': existingTx.year }
          }).catch(() => []),
          ddb.get({
            TableName: DDB_TABLES.budgets,
            Key: { year: existingTx.year }
          }).catch(() => null)
        ]);
        const oldOpeningCashPln = Number(oldBudgetRaw?.openingBalances?.cashDeskPln) || 0;
        oldYearTxsForBalanceRefresh = (rawOldYearTxs || []).map((r: any) => new BankTransactionRecord(r));
        oldYearCashValidation = validateCashDeskLedgerInvariants({
          year: existingTx.year,
          openingCashBalancePln: oldOpeningCashPln,
          transactions: oldYearTxsForBalanceRefresh,
          deleteId: tx.id
        });
        if (!oldYearCashValidation.ok) {
          this.returnStatusCode =
            oldYearCashValidation.code === 'CASH_NEGATIVE_BALANCE' || oldYearCashValidation.code === 'CASH_NUMBER_DUPLICATE'
              ? 409
              : 400;
          throw new HandledError(`${oldYearCashValidation.code}: ${oldYearCashValidation.message}`);
        }
      }

      const [rawYearTxs, budgetRaw] = await Promise.all([
        ddb.query({
          TableName: DDB_TABLES.transactions,
          IndexName: 'byYear',
          KeyConditionExpression: '#yr = :year',
          ExpressionAttributeNames: { '#yr': 'year' },
          ExpressionAttributeValues: { ':year': tx.year }
        }).catch(() => []),
        ddb.get({
          TableName: DDB_TABLES.budgets,
          Key: { year: tx.year }
        }).catch(() => null)
      ]);
      const openingCashPln = Number(budgetRaw?.openingBalances?.cashDeskPln) || 0;
      yearTxsForBalanceRefresh = (rawYearTxs || []).map((r: any) => new BankTransactionRecord(r));
      cashValidation = validateCashDeskLedgerInvariants({
        year: tx.year,
        openingCashBalancePln: openingCashPln,
        transactions: yearTxsForBalanceRefresh,
        candidate: tx
      });
      if (!cashValidation.ok) {
        this.returnStatusCode =
          cashValidation.code === 'CASH_NEGATIVE_BALANCE' || cashValidation.code === 'CASH_NUMBER_DUPLICATE'
            ? 409
            : 400;
        throw new HandledError(`${cashValidation.code}: ${cashValidation.message}`);
      }
      if (cashValidation.balancesById[tx.id] !== undefined) {
        tx.balanceAfter = cashValidation.balancesById[tx.id];
      }
    }

    if ((tx.currency || 'PLN').toUpperCase() === 'EUR') {
      const baseDate = (tx.bookingDate || tx.operationDate || '').substring(0, 10);
      const prevBaseDate = existingTx ? (existingTx.bookingDate || existingTx.operationDate || '').substring(0, 10) : '';
      const needsResolve =
        !tx.exchangeRate ||
        !tx.exchangeDate ||
        (existingTx &&
          (existingTx.currency !== 'EUR' ||
            (prevBaseDate !== baseDate && tx.exchangeDate === existingTx.exchangeDate)));

      if (needsResolve && baseDate) {
        const nbp = await resolveNbpEurRateBeforeDate(baseDate);
        if (nbp) {
          tx.exchangeRate = nbp.rate;
          tx.exchangeDate = nbp.date;
        }
      }
    } else {
      tx.exchangeRate = undefined;
      tx.exchangeDate = undefined;
    }

    if (existingTx) {
      const prevCurr = String(existingTx.currency || 'PLN').toUpperCase();
      const nextCurr = String(tx.currency || 'PLN').toUpperCase();
      const prevBDate = String(existingTx.bookingDate || existingTx.operationDate || '').substring(0, 10);
      const nextBDate = String(tx.bookingDate || tx.operationDate || '').substring(0, 10);
      const financialChanged =
        Math.abs((Number(existingTx.amount) || 0) - (Number(tx.amount) || 0)) > 0.005 ||
        prevCurr !== nextCurr ||
        Math.abs((Number(existingTx.exchangeRate) || 0) - (Number(tx.exchangeRate) || 0)) > 0.00005 ||
        prevBDate !== nextBDate;
      if (financialChanged) {
        await assertTransactionNotLinkedToSettledGrant(
          ddb,
          DDB_TABLES.subledgers,
          existingTx.id,
          (s) => {
            this.returnStatusCode = s;
          }
        );
      }
    }

    await validateTransactionSyncTargetYears(ddb, DDB_TABLES, existingTx, tx, this.configurations, (s) => {
      this.returnStatusCode = s;
    });

    await ddb.put({
      TableName: DDB_TABLES.transactions,
      Item: tx
    });

    if (cashValidation) {
      await this.refreshAffectedCashBalances(yearTxsForBalanceRefresh, cashValidation.balancesById, tx.id);
    }
    if (oldYearCashValidation) {
      await this.refreshAffectedCashBalances(oldYearTxsForBalanceRefresh, oldYearCashValidation.balancesById, tx.id);
    }

    await logEntityChange(ddb, {
      level: 'INFO',
      category: 'TRANSACTIONS',
      action: existingTx ? 'TRANSACTION_UPDATED' : 'TRANSACTION_CREATED',
      summary: existingTx
        ? `Bank transaction updated (${tx.title || tx.id})`
        : `Bank transaction created (${tx.title || tx.id})`,
      actor: this.user,
      entityType: 'TRANSACTION',
      entityId: tx.id,
      entityLabel: `${tx.bookingDate || ''} ${tx.amount ?? ''} ${tx.currency || ''}`.trim() || tx.id,
      before: existingTx ? JSON.parse(JSON.stringify(existingTx)) : undefined,
      after: JSON.parse(JSON.stringify(tx)),
      event: this.event,
      logsConfig: this.configurations?.logsConfig
    });

    await syncTransactionToTargets(ddb, DDB_TABLES, existingTx, tx, this.configurations);
    await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [
      tx.year - 1,
      tx.year,
      tx.year + 1,
      existingTx?.year ? existingTx.year - 1 : undefined,
      existingTx?.year,
      existingTx?.year ? existingTx.year + 1 : undefined
    ]);

    if (existingTx) {
      await cleanupRemovedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        prevRecord: existingTx,
        nextRecord: tx,
        configurations: this.configurations,
        excludeTransactionId: tx.id
      });
    }

    await this.signTransactionAttachments([tx]);
    return tx;
  }

  protected async postResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const routeKey = (this.event as any)?.routeKey || '';
    const pathParamId = (this.pathParameters as any)?.id;
    const isImport = rawPath.includes('/import') || routeKey.includes('/import') || pathParamId === 'import' || !!this.body?.transactions;

    if (isImport) {
      assertFinancesWriteAccess(this.user, {
        scope: 'TRANSACTIONS_BANK',
        onStatusCode: status => {
          this.returnStatusCode = status;
        }
      });
      const res = await importCashflowTransactions(
        {
          ddb,
          transactionsTable: DDB_TABLES.transactions,
          configurations: this.configurations,
          onStatusCode: (s) => {
            this.returnStatusCode = s;
          }
        },
        this.body
      );
      if ((res?.imported || 0) > 0) {
        const baseYears = [
          parseInt(this.body?.year, 10) || undefined,
          ...(res.items || []).map((i) => i.year)
        ].filter((y): y is number => typeof y === 'number' && !isNaN(y) && y > 1990);
        const affectedYears = baseYears.flatMap((y) => [y - 1, y, y + 1]);
        await invalidateBudgetExecutionCache(ddb, DDB_TABLES, affectedYears);
      }
      await writeAuditLog(ddb, {
        level: 'INFO',
        category: 'TRANSACTIONS',
        action: 'TRANSACTIONS_IMPORTED',
        summary: `Bank transactions imported (${res?.imported || 0} added, ${res?.duplicates || 0} duplicates skipped)`,
        actor: this.user,
        entityType: 'TRANSACTION_BATCH',
        entityId: `import_${Date.now()}`,
        event: this.event,
        logsConfig: this.configurations?.logsConfig,
        metadata: {
          imported: res?.imported || 0,
          duplicates: res?.duplicates || 0,
          year: this.body?.year
        }
      });
      return res;
    }

    return this.putResource();
  }

  protected async deleteResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Transaction ID required');
    }

    const existing = await ddb.get({
      TableName: DDB_TABLES.transactions,
      Key: { id }
    }).catch(() => null);

    if (!existing) {
      this.returnStatusCode = 404;
      throw new HandledError('Transaction not found');
    }

    const existingTxToDelete = new BankTransactionRecord(existing);
    assertFinancesWriteAccess(this.user, {
      scope: isCashTransaction(existingTxToDelete) ? 'TRANSACTIONS_CASH' : 'TRANSACTIONS_BANK',
      onStatusCode: status => {
        this.returnStatusCode = status;
      }
    });

    if (existingTxToDelete.year) {
      assertYearOpenForMutation(this.configurations, existingTxToDelete.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    let deleteCashValidation: CashLedgerValidationResult | null = null;
    let deleteYearTxs: BankTransactionRecord[] = [];
    if (isCashTransaction(existingTxToDelete) && existingTxToDelete.year) {
      const [rawYearTxs, budgetRaw] = await Promise.all([
        ddb.query({
          TableName: DDB_TABLES.transactions,
          IndexName: 'byYear',
          KeyConditionExpression: '#yr = :year',
          ExpressionAttributeNames: { '#yr': 'year' },
          ExpressionAttributeValues: { ':year': existingTxToDelete.year }
        }).catch(() => []),
        ddb.get({
          TableName: DDB_TABLES.budgets,
          Key: { year: existingTxToDelete.year }
        }).catch(() => null)
      ]);
      const openingCashPln = Number(budgetRaw?.openingBalances?.cashDeskPln) || 0;
      deleteYearTxs = (rawYearTxs || []).map((r: any) => new BankTransactionRecord(r));
      deleteCashValidation = validateCashDeskLedgerInvariants({
        year: existingTxToDelete.year,
        openingCashBalancePln: openingCashPln,
        transactions: deleteYearTxs,
        deleteId: existingTxToDelete.id
      });
      if (!deleteCashValidation.ok) {
        this.returnStatusCode = deleteCashValidation.code === 'CASH_NEGATIVE_BALANCE' ? 409 : 400;
        throw new HandledError(`${deleteCashValidation.code}: ${deleteCashValidation.message}`);
      }
    }

    if (existingTxToDelete) {
      await assertTransactionNotLinkedToSettledGrant(
        ddb,
        DDB_TABLES.subledgers,
        existingTxToDelete.id,
        (s) => {
          this.returnStatusCode = s;
        }
      );
      await validateTransactionSyncTargetYears(
        ddb,
        DDB_TABLES,
        existingTxToDelete,
        null,
        this.configurations,
        (s) => {
          this.returnStatusCode = s;
        }
      );
    }

    await ddb.delete({
      TableName: DDB_TABLES.transactions,
      Key: { id }
    });

    if (deleteCashValidation) {
      await this.refreshAffectedCashBalances(deleteYearTxs, deleteCashValidation.balancesById, existingTxToDelete.id);
    }

    await cleanupRemovedAttachmentsFromS3({
      ddb,
      s3,
      bucket: S3_BUCKET_MEDIA,
      stage: STAGE,
      tables: DDB_TABLES,
      prevRecord: existingTxToDelete,
      nextRecord: null,
      configurations: this.configurations,
      excludeTransactionId: existingTxToDelete.id
    });

    await writeAuditLog(ddb, {
      level: 'WARN',
      category: 'TRANSACTIONS',
      action: 'TRANSACTION_DELETED',
      summary: `Bank transaction deleted (${existing?.id || id})`,
      actor: this.user,
      entityType: 'TRANSACTION',
      entityId: id,
      entityLabel: existing ? `${existing.bookingDate || ''} ${existing.amount ?? ''} ${existing.currency || ''}`.trim() || id : id,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      metadata: { year: existing?.year, amount: existing?.amount, currency: existing?.currency }
    });

    if (existingTxToDelete) {
      await syncTransactionToTargets(
        ddb,
        DDB_TABLES,
        existingTxToDelete,
        null,
        this.configurations
      );
      await invalidateBudgetExecutionCache(
        ddb,
        DDB_TABLES,
        existing.year ? [existing.year - 1, existing.year, existing.year + 1] : []
      );
    }

    return { deleted: true, id };
  }
}
