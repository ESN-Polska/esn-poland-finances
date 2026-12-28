import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { AnnualBudget } from '../models/annual-budget.model';
import { BankTransactionRecord, validateCashDeskLedgerInvariants } from '../models/cashflow-transaction.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { invalidateBudgetExecutionCache, loadOrComputeLiveBudgetExecution } from '../services/budgetExecutionCache';
import { checkBudgetCodesAgainstSubledgers } from '../services/codeUniqueness';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { applyCodeRenamesToBudgetRecord, cascadeYearCodeRenames, CodeRenamePair } from '../services/codeRenameCascade';
import { escapeCsvCell } from '../utils/csv';
import {
  canAccessFinancesSubtab,
  canEditFinancesSubtab,
  canExportFinancesSubtab,
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  hasAnyFinancesReadPermission,
  hasFinancesViewAllAccess,
  hasFinancesWriteAccess,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { writeAuditLog } from '../services/auditLogService';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';

const DDB_TABLES = {
  budgets: process.env.DDB_TABLE_annual_budgets || `${PROJECT}-${STAGE}-annual_budgets`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new BudgetsRC(ev, cb).handleRequest();

class BudgetsRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'year' });
  }

  private getYearParam(): number {
    const raw = (this.pathParameters as any)?.year || (this.queryParams as any)?.year || (this.body as any)?.year;
    const yr = parseInt(raw, 10);
    return isNaN(yr) ? new Date().getFullYear() : yr;
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const isExportPost = httpMethod === 'POST' && rawPath.endsWith('/export');
    const isReadMethod = httpMethod === 'GET';

    const skipExecutionRaw = String((this.queryParams as any)?.skipExecution || '').toLowerCase();
    const isSkipExecutionRead = isReadMethod && (skipExecutionRaw === '1' || skipExecutionRaw === 'true');
    const isBudgetListRead = isReadMethod && !(this.pathParameters as any)?.year;
    const isOpeningBalancesOnly = Boolean((this.body as any)?.openingBalancesOnly);

    const canView =
      hasFinancesViewAllAccess(this.user) ||
      canAccessFinancesSubtab(this.user, 'BUDGET') ||
      canAccessFinancesSubtab(this.user, 'LINKS') ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
      ((isSkipExecutionRead || isBudgetListRead) && hasAnyFinancesReadPermission(this.user)) ||
      (!isReadMethod && isOpeningBalancesOnly && this.hasFinancesManageAccess());

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (isExportPost) {
      const canExport =
        canExportFinancesSubtab(this.user, 'BUDGET') ||
        canExportFinancesSubtab(this.user, 'LINKS');
      if (!canExport) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - export permission required');
      }
      return;
    }

    if (!isReadMethod) {
      if (this.user.isAuditor && !hasFinancesWriteAccess(this.user)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - auditor accounts cannot modify budgets');
      }
      const isOpeningBalancesOnly = Boolean((this.body as any)?.openingBalancesOnly);
      if (isOpeningBalancesOnly) {
        if (!this.hasFinancesManageAccess()) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - FINANCES.MANAGE permission is required to modify opening balances');
        }
      } else if (!canEditFinancesSubtab(this.user, 'BUDGET') && !canEditFinancesSubtab(this.user, 'LINKS')) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required to modify budget');
      }
    }
  }

  private hasFullBudgetWriteAccess(): boolean {
    return canEditFinancesSubtab(this.user, 'BUDGET') || canEditFinancesSubtab(this.user, 'LINKS');
  }

  private hasFinancesManageAccess(): boolean {
    if (!this.user || this.user.isAuditorOnly) return false;
    return Boolean(
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  protected async getResources(): Promise<any> {
    const items: any[] = await ddb.scan({
      TableName: DDB_TABLES.budgets
    }).catch(() => []);

    return (items || []).map((b: any) => new AnnualBudget(b));
  }

  protected async getResource(): Promise<any> {
    const year = this.getYearParam();
    const skipExecutionRaw = String((this.queryParams as any)?.skipExecution || '').toLowerCase();
    const skipExecution = skipExecutionRaw === '1' || skipExecutionRaw === 'true';
    const rawAsOf = String((this.queryParams as any)?.asOfDate || '').trim().substring(0, 10);
    const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(rawAsOf) ? rawAsOf : undefined;

    const item = await ddb.get({
      TableName: DDB_TABLES.budgets,
      Key: { year }
    }).catch(() => null);

    if (item) {
      const budget = new AnnualBudget(item);
      if (!skipExecution) {
        await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, asOfDate);
      }
      return budget;
    }

    this.returnStatusCode = 404;
    throw new HandledError(`Budget for year ${year} not found`);
  }

  protected async putResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    if (rawPath.endsWith('/export')) {
      this.returnStatusCode = 405;
      throw new HandledError('Method Not Allowed - use POST /budgets/{year}/export');
    }
    const year = this.getYearParam();
    assertYearOpenForMutation(this.configurations, year, (s) => {
      this.returnStatusCode = s;
    });

    const firstYear = this.configurations?.financesConfig?.firstYear;
    if (firstYear && year < firstYear) {
      this.returnStatusCode = 400;
      throw new HandledError(`Year ${year} is prior to the first configured financial year (${firstYear})`);
    }

    if (rawPath.endsWith('/amendment-draft')) {
      if (!this.hasFullBudgetWriteAccess()) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required to modify budget');
      }
      const budgetData = await ddb.get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      }).catch(() => null);

      if (!budgetData) {
        this.returnStatusCode = 404;
        throw new HandledError(`Budget for year ${year} not found`);
      }

      const budget = new AnnualBudget(budgetData);
      const draft = this.body;
      budget.draftAmendment = {
        id: draft.id || `draft_${Date.now()}`,
        updatedAt: new Date().toISOString(),
        updatedBy: this.user?.userId || '',
        resolutionNumber: draft.resolutionNumber || '',
        adoptedDate: draft.adoptedDate || '',
        description: draft.description || '',
        draftCategories: Array.isArray(draft.draftCategories) ? draft.draftCategories : [],
        itemsDiff: Array.isArray(draft.itemsDiff) ? draft.itemsDiff : [],
        totalRevenueDelta: Number(draft.totalRevenueDelta) || 0,
        totalExpenseDelta: Number(draft.totalExpenseDelta) || 0,
        netBudgetDelta: Number(draft.netBudgetDelta) || 0
      };
      budget.updatedAt = new Date().toISOString();
      budget.updatedBy = this.user?.userId || '';

      const draftCollision = await checkBudgetCodesAgainstSubledgers(
        ddb,
        DDB_TABLES,
        year,
        budget,
        budget.draftAmendment.draftCategories
      );
      if (draftCollision) {
        this.returnStatusCode = 400;
        throw new HandledError(draftCollision);
      }

      await ddb.put({
        TableName: DDB_TABLES.budgets,
        Item: budget
      });
      await writeAuditLog(ddb, {
        level: 'INFO',
        category: 'BUDGETS',
        action: 'BUDGET_AMENDMENT_DRAFT_UPDATED',
        summary: `Budget amendment draft saved for year ${year}`,
        actor: this.user,
        entityType: 'BUDGET',
        entityId: String(year),
        entityLabel: `Budget ${year}`,
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, year);
      await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, undefined, {
        persistCache: true
      });
      return budget;
    }

    const rawRenames: CodeRenamePair[] = Array.isArray(this.body?.codeRenames)
      ? this.body.codeRenames
          .filter((r: any) => r?.oldCode && r?.newCode)
          .map((r: any) => ({
            oldCode: String(r.oldCode).trim(),
            newCode: String(r.newCode).trim(),
            codeType: (r.codeType === 'OUT_OF_BUDGET_CODE' ? 'OUT_OF_BUDGET_CODE' : 'BUDGET_CODE') as
              | 'BUDGET_CODE'
              | 'OUT_OF_BUDGET_CODE',
            ...(r.lineType === 'REVENUE' || r.lineType === 'EXPENSE' ? { lineType: r.lineType } : {})
          }))
      : [];

    if (rawRenames.length > 0 && !this.hasFullBudgetWriteAccess()) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - write access required to rename budget codes');
    }

    if (rawRenames.length > 0 && this.body && typeof this.body === 'object') {
      applyCodeRenamesToBudgetRecord(this.body, rawRenames);
    }

    let budget = new AnnualBudget(this.body);
    const existingData = await ddb
      .get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      })
      .catch(() => null);
    const existing = existingData ? new AnnualBudget(existingData) : null;
    const isOpeningBalancesOnly = Boolean(this.body?.openingBalancesOnly);

    const obDataSnapshot = (ob: any) => ({
      bankPlnStartingBalance: Math.round((Number(ob?.bankPlnStartingBalance || ob?.bankPln) || 0) * 100) / 100,
      bankEurStartingBalance: Math.round((Number(ob?.bankEurStartingBalance || ob?.bankEur) || 0) * 100) / 100,
      sectionReservesStartingBalance: Math.round((Number(ob?.sectionReservesStartingBalance) || 0) * 100) / 100,
      termDepositsStartingBalance: Math.round((Number(ob?.termDepositsStartingBalance || ob?.termDepositsPln) || 0) * 100) / 100,
      unspentOperatingSurplusCarryover: Math.round((Number(ob?.unspentOperatingSurplusCarryover) || 0) * 100) / 100,
      bankEurInPln: Math.round((Number(ob?.bankEurInPln) || 0) * 100) / 100,
      cashDeskPln: Math.round((Number(ob?.cashDeskPln) || 0) * 100) / 100,
      totalOpeningBalance: Math.round((Number(ob?.totalOpeningBalance) || 0) * 100) / 100,
      eurExchangeRate: Math.round((Number(ob?.eurExchangeRate) || 0) * 10000) / 10000,
      eurExchangeDate: String(ob?.eurExchangeDate || '').trim(),
      notes: String(ob?.notes || '').trim()
    });
    const isObLocked = (ob: any): boolean => {
      if (ob?.isLocked !== undefined) return Boolean(ob.isLocked);
      return Boolean(ob?.totalOpeningBalance && Number(ob.totalOpeningBalance) > 0);
    };
    const obDataEqual = (a: any, b: any): boolean =>
      JSON.stringify(obDataSnapshot(a)) === JSON.stringify(obDataSnapshot(b));
    const hasAnyObValues = (ob: any): boolean => {
      const s = obDataSnapshot(ob);
      return (
        Math.abs(s.bankPlnStartingBalance) > 0.005 ||
        Math.abs(s.bankEurStartingBalance) > 0.005 ||
        Math.abs(s.sectionReservesStartingBalance) > 0.005 ||
        Math.abs(s.termDepositsStartingBalance) > 0.005 ||
        Math.abs(s.unspentOperatingSurplusCarryover) > 0.005 ||
        Math.abs(s.cashDeskPln) > 0.005 ||
        Math.abs(s.totalOpeningBalance) > 0.005 ||
        Boolean(s.notes)
      );
    };

    const incomingObLocked = isObLocked(budget.openingBalances);
    const existingObLocked = existing ? isObLocked(existing.openingBalances) : false;

    if (!this.hasFinancesManageAccess()) {
      if (isOpeningBalancesOnly) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - FINANCES.MANAGE permission is required to modify opening balances');
      }
      if (existing) {
        const obModified =
          !obDataEqual(existing.openingBalances, budget.openingBalances) ||
          incomingObLocked !== existingObLocked;
        if (obModified) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - FINANCES.MANAGE permission is required to modify opening balances');
        }
        budget.openingBalances = JSON.parse(JSON.stringify(existing.openingBalances || {}));
      } else if (hasAnyObValues(budget.openingBalances) || Boolean(budget.openingBalances?.isLocked)) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - FINANCES.MANAGE permission is required to modify opening balances');
      }
    } else {
      if (existing && existingObLocked && incomingObLocked && !obDataEqual(existing.openingBalances, budget.openingBalances)) {
        this.returnStatusCode = 409;
        throw new HandledError('OPENING_BALANCES_LOCKED - unlock opening balances before modifying starting balances');
      }
      if (isOpeningBalancesOnly && existing) {
        const nextOb = JSON.parse(JSON.stringify(budget.openingBalances || {}));
        existing.openingBalances = {
          ...nextOb,
          isLocked: incomingObLocked,
          lockedAt: incomingObLocked
            ? (existing.openingBalances?.lockedAt || nextOb.lockedAt || new Date().toISOString())
            : '',
          lockedBy: incomingObLocked
            ? (existing.openingBalances?.lockedBy || nextOb.lockedBy || this.user?.userId || '')
            : ''
        };
        budget = existing;
      } else if (isOpeningBalancesOnly && !existing) {
        const nextOb = JSON.parse(JSON.stringify(budget.openingBalances || {}));
        const normalizedOb = {
          ...nextOb,
          isLocked: incomingObLocked,
          lockedAt: incomingObLocked ? (nextOb.lockedAt || new Date().toISOString()) : '',
          lockedBy: incomingObLocked ? (nextOb.lockedBy || this.user?.userId || '') : ''
        };
        budget = new AnnualBudget({ year, openingBalances: normalizedOb });
      } else if (incomingObLocked && (!existing || !existingObLocked)) {
        budget.openingBalances = {
          ...(budget.openingBalances || {}),
          isLocked: true,
          lockedAt: budget.openingBalances?.lockedAt || new Date().toISOString(),
          lockedBy: budget.openingBalances?.lockedBy || this.user?.userId || ''
        };
      }
    }
    budget.year = year;
    budget.updatedAt = new Date().toISOString();
    budget.updatedBy = this.user?.userId || '';

    const prevCashDeskPln = Math.round((Number(existing?.openingBalances?.cashDeskPln) || 0) * 100) / 100;
    const nextCashDeskPln = Math.round((Number(budget.openingBalances?.cashDeskPln) || 0) * 100) / 100;
    if (Math.abs(nextCashDeskPln - prevCashDeskPln) > 0.005 || nextCashDeskPln < -0.005) {
      const rawYearTxs = await ddb.query({
        TableName: DDB_TABLES.transactions,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': year }
      }).catch(() => []);
      const yearTxs = (rawYearTxs || []).map((t: any) => new BankTransactionRecord(t));
      const cashCheck = validateCashDeskLedgerInvariants({
        year,
        openingCashBalancePln: nextCashDeskPln,
        transactions: yearTxs
      });
      if (!cashCheck.ok) {
        this.returnStatusCode = cashCheck.code === 'CASH_NEGATIVE_BALANCE' ? 409 : 400;
        throw new HandledError(`${cashCheck.code}: ${cashCheck.message}`);
      }
    }

    // If budget is DRAFT, ensure it retains no resolution numbers or history
    if (budget.status === 'DRAFT') {
      budget.resolutionNumber = '';
      budget.adoptedDate = '';
      budget.initialResolutionNumber = '';
      budget.initialAdoptedDate = '';
      budget.versionHistory = [];
      budget.amendments = [];
      budget.draftAmendment = null;
    } else if ((budget.status === 'ADOPTED' || budget.status === 'AMENDED') && budget.resolutionNumber) {
      const preservedRemoved = Array.isArray(budget.draftRemovedPrevYearLines) && budget.draftRemovedPrevYearLines.length > 0
        ? JSON.parse(JSON.stringify(budget.draftRemovedPrevYearLines))
        : undefined;
      budget.draftRemovedPrevYearLines = [];
      if (!budget.initialResolutionNumber) {
        budget.initialResolutionNumber = budget.resolutionNumber;
        budget.initialAdoptedDate = budget.adoptedDate;
      }
      if (!Array.isArray(budget.versionHistory) || budget.versionHistory.length === 0) {
        budget.createSnapshot(
          'INITIAL_ADOPTION',
          budget.initialResolutionNumber || budget.resolutionNumber,
          budget.initialAdoptedDate || budget.adoptedDate || new Date().toISOString().substring(0, 10),
          'Initial budget adoption',
          '',
          undefined,
          this.user?.userId || '',
          preservedRemoved
        );
      }
    }

    const errors = budget.validate();
    if (errors.length > 0) {
      this.returnStatusCode = 400;
      throw new HandledError(`Budget validation failed: ${errors.join('; ')}`);
    }

    const crossModuleCollision = await checkBudgetCodesAgainstSubledgers(ddb, DDB_TABLES, year, budget);
    if (crossModuleCollision) {
      this.returnStatusCode = 400;
      throw new HandledError(crossModuleCollision);
    }

    budget.recalculateTotals();
    await ddb.put({
      TableName: DDB_TABLES.budgets,
      Item: budget
    });
    await writeAuditLog(ddb, {
      level: 'INFO',
      category: 'BUDGETS',
      action: rawRenames.length > 0 ? 'BUDGET_CODE_RENAMED' : 'BUDGET_UPDATED',
      summary: rawRenames.length > 0
        ? `Budget ${year} updated with ${rawRenames.length} code rename(s)`
        : `Budget ${year} updated`,
      actor: this.user,
      entityType: 'BUDGET',
      entityId: String(year),
      entityLabel: `Budget ${year}`,
      event: this.event,
      logsConfig: this.configurations?.logsConfig,
      ...(rawRenames.length > 0 ? { metadata: { codeRenames: rawRenames } } : {})
    });
    if (rawRenames.length > 0) {
      await cascadeYearCodeRenames({
        ddb,
        tables: DDB_TABLES,
        year,
        renames: rawRenames,
        excludeBudgetYear: year,
        configurations: this.configurations
      });
    }
    await invalidateBudgetExecutionCache(
      ddb,
      DDB_TABLES,
      rawRenames.length > 0 ? [year - 1, year, year + 1] : year
    );
    await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, undefined, {
      persistCache: true
    });
    return budget;
  }

  protected async deleteResources(): Promise<any> {
    return this.deleteResource();
  }

  protected async deleteResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const year = this.getYearParam();
    assertYearOpenForMutation(this.configurations, year, (s) => {
      this.returnStatusCode = s;
    });

    if (rawPath.endsWith('/amendment-draft')) {
      if (!this.hasFullBudgetWriteAccess()) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required to modify budget');
      }
      const budgetData = await ddb.get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      }).catch(() => null);

      if (!budgetData) {
        this.returnStatusCode = 404;
        throw new HandledError(`Budget for year ${year} not found`);
      }

      const budget = new AnnualBudget(budgetData);
      budget.draftAmendment = null;
      budget.updatedAt = new Date().toISOString();
      budget.updatedBy = this.user?.userId || '';

      await ddb.put({
        TableName: DDB_TABLES.budgets,
        Item: budget
      });
      await writeAuditLog(ddb, {
        level: 'INFO',
        category: 'BUDGETS',
        action: 'BUDGET_AMENDMENT_DRAFT_DELETED',
        summary: `Budget amendment draft discarded for year ${year}`,
        actor: this.user,
        entityType: 'BUDGET',
        entityId: String(year),
        entityLabel: `Budget ${year}`,
        event: this.event,
        logsConfig: this.configurations?.logsConfig
      });
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, year);
      await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, undefined, {
        persistCache: true
      });
      return { success: true, budget };
    }

    this.returnStatusCode = 405;
    throw new HandledError('Budget cannot be deleted directly');
  }

  protected async postResources(): Promise<any> {
    return this.postResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async postResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    if (rawPath.endsWith('/amendments')) {
      if (!this.hasFullBudgetWriteAccess()) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required to adopt budget amendment');
      }
      const year = this.getYearParam();
      assertYearOpenForMutation(this.configurations, year, (s) => {
        this.returnStatusCode = s;
      });
      const budgetData = await ddb.get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      }).catch(() => null);

      if (!budgetData) {
        this.returnStatusCode = 404;
        throw new HandledError(`Budget for year ${year} not found`);
      }

      const budget = new AnnualBudget(budgetData);
      await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations);
      const payload = this.body;
      const newAmendment = payload.amendment || payload;
      const updatedCategories = payload.draftCategories || payload.updatedCategories;

      if (!newAmendment.resolutionNumber) {
        this.returnStatusCode = 400;
        throw new HandledError('Amendment must contain a resolution number');
      }

      budget.applyAmendment(newAmendment, updatedCategories, this.user?.userId || '');
      budget.updatedAt = new Date().toISOString();
      budget.updatedBy = this.user?.userId || '';

      const amendmentErrors = budget.validate();
      if (amendmentErrors.length > 0) {
        this.returnStatusCode = 400;
        throw new HandledError(`Budget validation failed: ${amendmentErrors.join('; ')}`);
      }
      const amendmentCollision = await checkBudgetCodesAgainstSubledgers(ddb, DDB_TABLES, year, budget);
      if (amendmentCollision) {
        this.returnStatusCode = 400;
        throw new HandledError(amendmentCollision);
      }

      await ddb.put({
        TableName: DDB_TABLES.budgets,
        Item: budget
      });
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'BUDGETS',
        action: 'BUDGET_AMENDMENT_ADOPTED',
        summary: `Budget amendment adopted for year ${year} (${newAmendment.resolutionNumber})`,
        actor: this.user,
        entityType: 'BUDGET',
        entityId: String(year),
        entityLabel: `Budget ${year}`,
        event: this.event,
        logsConfig: this.configurations?.logsConfig,
        metadata: { resolutionNumber: newAmendment.resolutionNumber }
      });
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, year);
      await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, undefined, {
        persistCache: true
      });
      return budget;
    }

    if (rawPath.endsWith('/export')) {
      const year = this.getYearParam();
      const options = this.body || {};
      const item = await ddb.get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      }).catch(() => null);

      if (!item) {
        this.returnStatusCode = 404;
        throw new HandledError(`Budget for year ${year} not found`);
      }

      const budget = new AnnualBudget(item);
      await loadOrComputeLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, options?.asOfDate);
      const csvContent = this.generateBudgetCsv(budget, options);
      const filename = `budzet_${year}_${(options.type || 'wykonanie').toLowerCase()}.csv`;

      return {
        success: true,
        year,
        options,
        filename,
        csvContent,
        downloadUrl: null
      };
    }

    return this.putResource();
  }

  private generateBudgetCsv(budget: AnnualBudget, options: any): string {
    const yr = budget.year;
    const delim = ';';
    const lines: string[] = [];
    const escapeCsv = escapeCsvCell;
    const formatNum = (num: any) => ((num || 0) as number).toFixed(2).replace('.', ',');
    const isExecution = options?.type === 'EXECUTION';
    const orgPl = this.configurations?.getBudgetOrganisation('pl') || 'ESN Polska';

    const collectBudgetRows = (
      items: any[],
      catNum: number,
      catName: string,
      secType: string,
      groupPath: string,
      prefix: string,
      buildLeafCells: (it: any, nodeNum: string) => string[]
    ) => {
      for (let idx = 0; idx < (items || []).length; idx++) {
        const it = items[idx];
        const nodeNum = `${prefix}.${idx + 1}`;
        if ('code' in it && !Array.isArray(it.items)) {
          lines.push([
            escapeCsv(`${catNum} ${catName}`),
            escapeCsv(secType),
            escapeCsv(groupPath),
            escapeCsv(nodeNum),
            escapeCsv(it.code || ''),
            escapeCsv(it.name?.pl || it.name?.en || ''),
            ...buildLeafCells(it, nodeNum)
          ].join(delim));
        } else if (Array.isArray(it.items) || Array.isArray(it.lines)) {
          const grpLabel = `${nodeNum} ${it.name?.pl || it.name?.en || ''}`;
          const currentPath = groupPath ? `${groupPath} > ${grpLabel}` : grpLabel;
          collectBudgetRows(it.items || it.lines || [], catNum, catName, secType, currentPath, nodeNum, buildLeafCells);
        }
      }
    };

    const appendResolutionHeader = () => {
      if (!budget.resolutionNumber) return;
      let dateClause = '';
      if (budget.adoptedDate) {
        const parts = budget.adoptedDate.split('-');
        dateClause = parts.length === 3 && parts[0].length === 4 ? ` z dnia ${parts[2]}.${parts[1]}.${parts[0]}` : ` z dnia ${budget.adoptedDate}`;
      }
      lines.push(escapeCsv(`Uchwała WZD ${budget.resolutionNumber}${dateClause}`));
    };

    if (isExecution) {
      lines.push(escapeCsv(`RAPORT Z WYKONANIA BUDŻETU ${orgPl.toUpperCase()} NA ROK ${yr}`));
      lines.push(escapeCsv(`Status: ${budget.status || 'DRAFT'}`));
      appendResolutionHeader();
      if (options.asOfDate) {
        lines.push(escapeCsv(`Stan na dzień: ${options.asOfDate}`));
      }
      lines.push('');

      lines.push([
        escapeCsv('Kategoria'),
        escapeCsv('Typ'),
        escapeCsv('Grupa'),
        escapeCsv('Nr'),
        escapeCsv('Kod'),
        escapeCsv('Nazwa pozycji (PL)'),
        escapeCsv('Zabudżetowano [PLN]'),
        escapeCsv('Wykonanie [PLN]'),
        escapeCsv('Odchylenie [PLN]')
      ].join(delim));

      const buildExecutionCells = (it: any) => {
        const budgeted = it.plannedAmount ?? it.budgetedAmount ?? 0;
        const actual = it.actualAmount || 0;
        return [formatNum(budgeted), formatNum(actual), formatNum(actual - budgeted)];
      };

      for (let cIdx = 0; cIdx < (budget.categories || []).length; cIdx++) {
        const cat = budget.categories[cIdx];
        const catNum = cat.number || cIdx + 1;
        const catName = cat.name?.pl || cat.name?.en || `Kategoria ${catNum}`;

        if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items)) {
          collectBudgetRows(cat.revenues.items, catNum, catName, 'Przychody', '', `${catNum}.A`, buildExecutionCells);
        }
        if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items)) {
          collectBudgetRows(cat.expenses.items, catNum, catName, 'Koszty', '', `${catNum}.B`, buildExecutionCells);
        }

        // Category Subtotal row
        const catRev = cat.totalPlannedRevenue || 0;
        const catExp = cat.totalPlannedExpense || 0;
        const catNetPlan = cat.plannedNetResult ?? (catRev - catExp);
        const catActRev = cat.totalActualRevenue || 0;
        const catActExp = cat.totalActualExpense || 0;
        const catNetAct = cat.actualNetResult ?? (catActRev - catActExp);

        lines.push([
          escapeCsv(`WYNIK: ${catNum} ${catName}`),
          escapeCsv('Wynik'),
          '', '', '', '',
          formatNum(catNetPlan),
          formatNum(catNetAct),
          formatNum(catNetAct - catNetPlan)
        ].join(delim));
      }
    } else {
      lines.push(escapeCsv(`PLAN BUDŻETU ${orgPl.toUpperCase()} NA ROK ${yr}`));
      lines.push(escapeCsv(`Status: ${budget.status || 'DRAFT'}`));
      appendResolutionHeader();
      lines.push('');

      lines.push([
        escapeCsv('Kategoria'),
        escapeCsv('Typ'),
        escapeCsv('Grupa'),
        escapeCsv('Nr'),
        escapeCsv('Kod'),
        escapeCsv('Nazwa pozycji (PL)'),
        escapeCsv('Kwota zabudżetowana [PLN]'),
        escapeCsv('Opis')
      ].join(delim));

      const buildPlanCells = (it: any) => {
        const budgeted = it.plannedAmount ?? it.budgetedAmount ?? 0;
        const desc = it.description?.pl || it.description?.en || (typeof it.description === 'string' ? it.description : '');
        return [formatNum(budgeted), escapeCsv(desc)];
      };

      for (let cIdx = 0; cIdx < (budget.categories || []).length; cIdx++) {
        const cat = budget.categories[cIdx];
        const catNum = cat.number || cIdx + 1;
        const catName = cat.name?.pl || cat.name?.en || `Kategoria ${catNum}`;

        if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items)) {
          collectBudgetRows(cat.revenues.items, catNum, catName, 'Przychody', '', `${catNum}.A`, buildPlanCells);
        }
        if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items)) {
          collectBudgetRows(cat.expenses.items, catNum, catName, 'Koszty', '', `${catNum}.B`, buildPlanCells);
        }

        const catRev = cat.totalPlannedRevenue || 0;
        const catExp = cat.totalPlannedExpense || 0;
        const catNetPlan = cat.plannedNetResult ?? (catRev - catExp);

        lines.push([
          escapeCsv(`WYNIK: ${catNum} ${catName}`),
          escapeCsv('Wynik'),
          '', '', '', '',
          formatNum(catNetPlan),
          escapeCsv(cat.categoryResultExplanation?.pl || cat.categoryResultExplanation?.en || '')
        ].join(delim));
      }
    }

    return '\uFEFF' + lines.join('\r\n');
  }
}
