import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { BankTransactionRecord, filterBankTransactionRecords } from '../models/cashflow-transaction.model';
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
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { paginateItems, parsePaginationParams } from '../utils/pagination';
import { handleSetEntityFlag } from '../utils/flagUpdate';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';

const DDB_TABLES = {
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new CashflowTransactionsRC(ev, cb).handleRequest();

class CashflowTransactionsRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';

    const canView =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
      this.user.hasPermission(AppPermission.FINANCES.EXPORT) ||
      (isReadMethod &&
        (this.user.hasPermission(AppPermission.FINANCES.LINKS) ||
          this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
          this.user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
          this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
          this.user.hasPermission(AppPermission.FINANCES.GRANTS) ||
          this.user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
          this.user.hasPermission(AppPermission.FINANCES.DELEGATIONS)));

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (!isReadMethod) {
      assertFinancesWriteAccess(this.user, {
        onStatusCode: status => {
          this.returnStatusCode = status;
        }
      });
    }
  }

  private filterTransactions(records: BankTransactionRecord[], search: string): BankTransactionRecord[] {
    const q = this.queryParams || {};
    return filterBankTransactionRecords(records, {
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

    const sortDir = String(this.queryParams?.sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const sortTxs = (list: BankTransactionRecord[]) => {
      list.sort((a, b) => {
        const dateA = (a.bookingDate || '').substring(0, 10);
        const dateB = (b.bookingDate || '').substring(0, 10);
        const dateComp = sortDir === 'asc' ? dateA.localeCompare(dateB) : dateB.localeCompare(dateA);
        if (dateComp !== 0) return dateComp;
        const seqA = Number(a.statementSequenceNumber) || 0;
        const seqB = Number(b.statementSequenceNumber) || 0;
        return sortDir === 'asc' ? seqB - seqA : seqA - seqB;
      });
    };

    if (exportAll) {
      const canExportFinances = Boolean(
        this.user?.isAdministrator ||
          this.user?.isManager ||
          this.user?.isAuditor ||
          this.user?.hasPermission(AppPermission.FINANCES.PARENT) ||
          this.user?.hasPermission(AppPermission.FINANCES.MANAGE) ||
          this.user?.hasPermission(AppPermission.FINANCES.EXPORT)
      );
      if (!canExportFinances) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - FINANCES.EXPORT permission required');
      }
      sortTxs(records);
      const filteredExport = this.filterTransactions(records, pagination.search || String(this.queryParams?.search || ''));
      await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, filteredExport);
      return filteredExport;
    }

    if (pagination.enabled) {
      sortTxs(records);
      const filtered = this.filterTransactions(records, pagination.search);
      const paged = paginateItems(filtered, pagination, records.length);
      await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, paged.items || []);
      return paged;
    }

    await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, records);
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
    await attachGrantSummariesToTransactions(ddb, DDB_TABLES.subledgers, [txRecord]);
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
    return handleSetEntityFlag({
      ddb,
      tableName: DDB_TABLES.transactions,
      configurations: this.configurations,
      id: (this.pathParameters as any)?.id,
      body: this.body,
      notFoundMessage: 'Transaction not found',
      setReturnStatusCode: (code) => {
        this.returnStatusCode = code;
      }
    });
  }

  protected async putResource(): Promise<any> {
    const tx = new BankTransactionRecord(this.body);
    delete tx.linkedGrantSummaries;
    if (!tx.id) {
      tx.id = `tx_${Date.now()}`;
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
    if (existingTx?.year && existingTx.year !== tx.year) {
      assertYearOpenForMutation(this.configurations, existingTx.year, (s) => {
        this.returnStatusCode = s;
      });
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

    return tx;
  }

  protected async postResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const routeKey = (this.event as any)?.routeKey || '';
    const pathParamId = (this.pathParameters as any)?.id;
    const isImport = rawPath.includes('/import') || routeKey.includes('/import') || pathParamId === 'import' || !!this.body?.transactions;

    if (isImport) {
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

    if (existing?.year) {
      assertYearOpenForMutation(this.configurations, existing.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    const existingTxToDelete = existing ? new BankTransactionRecord(existing) : null;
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
