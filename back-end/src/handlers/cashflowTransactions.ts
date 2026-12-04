import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { syncTransactionToTargets } from '../services/financesSync';
import { resolveNbpEurRateBeforeDate, resolveNbpEurRatesForDates } from '../services/nbpExchangeRate';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { matchesSearch, normalizeSearchText } from '../models/search.util';
import { paginateItems, parsePaginationParams } from '../utils/pagination';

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

  private getAuthenticatedUser(): User {
    const userRaw = (this.event as any)?.requestContext?.authorizer?.lambda?.user || (this.event as any)?.user;
    if (!userRaw) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }
    return new User(userRaw);
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = this.getAuthenticatedUser();

    if (DDB_TABLES.configurations) {
      const configsData = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      }).catch(() => null);
      this.configurations = new Configurations(configsData || {});
      User.applyConfigurationPermissions(this.user, this.configurations);
    } else {
      this.configurations = new Configurations();
    }

    const httpMethod = (this.event as any)?.httpMethod || (this.event as any)?.requestContext?.httpMethod || 'GET';
    const isReadMethod = httpMethod === 'GET';

    const canView =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.TRANSACTIONS) ||
      this.user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
      this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      this.user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
      this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      this.user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
      this.user.hasPermission(AppPermission.FINANCES.DELEGATIONS);

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (!isReadMethod) {
      const canEdit =
        this.user.isAdministrator ||
        this.user.isManager ||
        this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
        this.user.hasPermission(AppPermission.FINANCES.PARENT);

      if (!canEdit) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required');
      }
    }
  }

  private filterTransactions(records: BankTransactionRecord[], search: string): BankTransactionRecord[] {
    const q = this.queryParams || {};
    const currencyFilter = String(q.currency || 'ALL').toUpperCase();
    const settlementFilter = String(q.settlement || 'ALL').toUpperCase();
    const dateFrom = String(q.dateFrom || '').trim().substring(0, 10);
    const dateTo = String(q.dateTo || '').trim().substring(0, 10);

    let list = records;
    if (currencyFilter !== 'ALL') {
      list = list.filter((t) => t.currency === currencyFilter);
    }

    if (settlementFilter === 'SETTLED') {
      list = list.filter((t) => t.settlementStatus === 'SETTLED');
    } else if (settlementFilter === 'DISCREPANCY') {
      list = list.filter((t) => t.reconciliationStatus === 'DISCREPANCY');
    } else if (settlementFilter === 'UNSETTLED') {
      list = list.filter((t) => t.settlementStatus !== 'SETTLED');
    }

    if (dateFrom) {
      list = list.filter((t) => {
        const txDate = (t.bookingDate || t.operationDate || t.valueDate || '').substring(0, 10);
        return Boolean(txDate) && txDate >= dateFrom;
      });
    }

    if (dateTo) {
      list = list.filter((t) => {
        const txDate = (t.bookingDate || t.operationDate || t.valueDate || '').substring(0, 10);
        return Boolean(txDate) && txDate <= dateTo;
      });
    }

    const normalizedSearch = normalizeSearchText(search);
    if (!normalizedSearch) return list;

    return list.filter(
      (t) =>
        matchesSearch(t.partyName, normalizedSearch) ||
        matchesSearch(t.counterparty, normalizedSearch) ||
        matchesSearch(t.transferTitle, normalizedSearch) ||
        matchesSearch(t.title, normalizedSearch) ||
        matchesSearch(t.directBudgetLineCode, normalizedSearch) ||
        matchesSearch(t.notes, normalizedSearch) ||
        Boolean(
          t.settlements?.some(
            (s) => matchesSearch(s.targetLabel, normalizedSearch) || matchesSearch(s.notes, normalizedSearch)
          )
        ) ||
        Boolean(
          t.directCodeSplits?.some(
            (sp) => matchesSearch(sp.code, normalizedSearch) || matchesSearch(sp.description, normalizedSearch)
          )
        )
    );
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
      sortTxs(records);
      return this.filterTransactions(records, pagination.search || String(this.queryParams?.search || ''));
    }

    if (pagination.enabled) {
      sortTxs(records);
      const filtered = this.filterTransactions(records, pagination.search);
      return paginateItems(filtered, pagination);
    }

    return records;
  }

  protected async getResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      return this.getResources();
    }

    const year = parseInt(id, 10);
    if (!isNaN(year) && year >= 2000 && year <= 2100 && /^\d{4}$/.test(id)) {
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
    return new BankTransactionRecord(tx);
  }

  protected async postResources(): Promise<any> {
    return this.postResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async putResource(): Promise<any> {
    const tx = new BankTransactionRecord(this.body);
    if (!tx.id) {
      tx.id = `tx_${Date.now()}`;
    }
    tx.updatedAt = new Date().toISOString();
    assertYearOpenForMutation(this.configurations, tx.year);

    const existing = await ddb.get({
      TableName: DDB_TABLES.transactions,
      Key: { id: tx.id }
    }).catch(() => null);
    const existingTx = existing ? new BankTransactionRecord(existing) : null;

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

    await ddb.put({
      TableName: DDB_TABLES.transactions,
      Item: tx
    });

    await syncTransactionToTargets(
      ddb,
      DDB_TABLES,
      existingTx,
      tx
    );

    return tx;
  }

  protected async postResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const routeKey = (this.event as any)?.routeKey || '';
    const pathParamId = (this.pathParameters as any)?.id;
    const isImport = rawPath.includes('/import') || routeKey.includes('/import') || pathParamId === 'import' || !!this.body?.transactions;

    if (isImport) {
      const defaultYear = parseInt(this.body?.year, 10) || new Date().getFullYear();
      assertYearOpenForMutation(this.configurations, defaultYear);
      const rawList: any[] = Array.isArray(this.body?.transactions) ? this.body.transactions : [];

      let imported = 0;
      let duplicates = 0;
      const savedItems: BankTransactionRecord[] = [];

      const eurDates = rawList
        .filter((item) => String(item?.currency || '').toUpperCase() === 'EUR')
        .map((item) => String(item?.bookingDate || item?.operationDate || item?.valueDate || '').substring(0, 10))
        .filter(Boolean);
      const eurRatesMap = eurDates.length > 0
        ? await resolveNbpEurRatesForDates(eurDates).catch(() => new Map())
        : new Map();

      for (const item of rawList) {
        const partyName = BankTransactionRecord.fixPolishMojibake(item.partyName || item.counterparty || '');
        const transferTitle = BankTransactionRecord.fixPolishMojibake(item.transferTitle || item.title || '');
        const bookingDate = item.bookingDate || '';
        const operationDate = item.operationDate || item.valueDate || bookingDate;
        const amount = Number(item.amount) || 0;
        const partyAccount = item.partyAccount || '';
        const accountIban = item.accountIban || '';
        const balanceAfter = Number(item.balanceAfter) || 0;
        const statementSequenceNumber = Number(item.statementSequenceNumber) || 0;
        const txYear = parseInt(bookingDate.split('-')[0], 10) || item.year || defaultYear;
        assertYearOpenForMutation(this.configurations, txYear);

        const hash = item.id || BankTransactionRecord.generateHash(
          accountIban,
          bookingDate,
          operationDate,
          amount,
          transferTitle,
          partyAccount || partyName,
          balanceAfter,
          statementSequenceNumber
        );

        const existing = await ddb.get({
          TableName: DDB_TABLES.transactions,
          Key: { id: hash }
        }).catch(() => null);

        if (existing) {
          duplicates++;
        } else {
          const txCurrency = item.currency === 'EUR' ? 'EUR' : 'PLN';
          const fxBaseDate = (bookingDate || operationDate || '').substring(0, 10);
          const resolvedFx = txCurrency === 'EUR' && fxBaseDate ? eurRatesMap.get(fxBaseDate) : null;
          const newRecord = new BankTransactionRecord({
            ...item,
            id: hash,
            year: txYear,
            deduplicationHash: hash,
            accountIban,
            partyName,
            partyAccount,
            transferTitle,
            bookingDate,
            operationDate,
            amount,
            direction: amount >= 0 ? 'INFLOW' : 'OUTFLOW',
            currency: txCurrency,
            ...(resolvedFx ? { exchangeRate: resolvedFx.rate, exchangeDate: resolvedFx.date } : {}),
            balanceAfter,
            statementSequenceNumber,
            reconciliationStatus: item.reconciliationStatus || 'UNLINKED',
            settlements: item.settlements || [],
            directBudgetCode: item.directBudgetCode || '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });

          await ddb.put({
            TableName: DDB_TABLES.transactions,
            Item: newRecord
          });
          imported++;
          savedItems.push(newRecord);
        }
      }

      return {
        imported,
        duplicates,
        items: savedItems
      };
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
      assertYearOpenForMutation(this.configurations, existing.year);
    }

    await ddb.delete({
      TableName: DDB_TABLES.transactions,
      Key: { id }
    });

    if (existing) {
      await syncTransactionToTargets(
        ddb,
        DDB_TABLES,
        new BankTransactionRecord(existing),
        null
      );
    }

    return { deleted: true, id };
  }
}
