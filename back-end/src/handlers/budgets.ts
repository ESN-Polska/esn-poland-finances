import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { AnnualBudget } from '../models/annual-budget.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { applyLiveBudgetExecution } from '../services/budgetExecution';
import { checkBudgetCodesAgainstSubledgers } from '../services/codeUniqueness';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { applyCodeRenamesToBudgetRecord, cascadeYearCodeRenames, CodeRenamePair } from '../services/codeRenameCascade';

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

  private getAuthenticatedUser(): User {
    const userRaw = (this.event as any)?.requestContext?.authorizer?.lambda?.user || (this.event as any)?.user;
    if (!userRaw) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }
    return new User(userRaw);
  }

  private getYearParam(): number {
    const raw = (this.pathParameters as any)?.year || (this.queryParams as any)?.year || (this.body as any)?.year;
    const yr = parseInt(raw, 10);
    return isNaN(yr) ? new Date().getFullYear() : yr;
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

    const httpMethod = String(
      this.httpMethod ||
        (this.event as any)?.requestContext?.http?.method ||
        (this.event as any)?.httpMethod ||
        (this.event as any)?.requestContext?.httpMethod ||
        ''
    ).toUpperCase();
    const isReadMethod = httpMethod === 'GET';

    const canView =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      this.user.hasPermission(AppPermission.FINANCES.SUMMARY) ||
      this.user.hasPermission(AppPermission.FINANCES.SECTIONS) ||
      this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS) ||
      this.user.hasPermission(AppPermission.FINANCES.ADVANCES) ||
      this.user.hasPermission(AppPermission.FINANCES.DELEGATIONS) ||
      this.user.hasPermission(AppPermission.FINANCES.DEPOSITS) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS);

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (!isReadMethod) {
      const canEdit =
        this.hasFullBudgetWriteAccess() ||
        (httpMethod === 'PUT' && this.hasConfigurationsFinancesWriteAccess());

      if (!canEdit) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required to modify budget');
      }
    }
  }

  private hasFullBudgetWriteAccess(): boolean {
    if (!this.user) return false;
    return (
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  private hasConfigurationsFinancesWriteAccess(): boolean {
    if (!this.user || this.user.isAuditorOnly) return false;
    return (
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.OPTIONS)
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

    const item = await ddb.get({
      TableName: DDB_TABLES.budgets,
      Key: { year }
    }).catch(() => null);

    if (item) {
      const budget = new AnnualBudget(item);
      await applyLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations);
      return budget;
    }

    this.returnStatusCode = 404;
    throw new HandledError(`Budget for year ${year} not found`);
  }

  protected async putResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const year = this.getYearParam();
    assertYearOpenForMutation(this.configurations, year);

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
    if (!this.hasFullBudgetWriteAccess()) {
      const existingData = await ddb.get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      }).catch(() => null);
      if (!existingData) {
        this.returnStatusCode = 404;
        throw new HandledError(`Budget for year ${year} not found`);
      }
      const existing = new AnnualBudget(existingData);
      const isRevertToDraft = existing.status !== 'DRAFT' && budget.status === 'DRAFT';
      const isOpeningBalanceLockToggle =
        budget.status === existing.status &&
        JSON.stringify(budget.categories) === JSON.stringify(existing.categories) &&
        JSON.stringify(budget.outOfBudgetCodes || []) === JSON.stringify(existing.outOfBudgetCodes || []);

      if (isRevertToDraft) {
        existing.revertToDraft();
        budget = existing;
      } else if (isOpeningBalanceLockToggle) {
        existing.openingBalances = {
          ...(existing.openingBalances || {}),
          isLocked: Boolean(budget.openingBalances?.isLocked),
          ...(budget.openingBalances?.isLocked
            ? {
                lockedAt: budget.openingBalances?.lockedAt || new Date().toISOString(),
                lockedBy: budget.openingBalances?.lockedBy || this.user?.userId || ''
              }
            : {})
        };
        budget = existing;
      } else {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required to modify budget');
      }
    }
    budget.year = year;
    budget.updatedAt = new Date().toISOString();
    budget.updatedBy = this.user?.userId || '';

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
          this.user?.userId || ''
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
    if (rawRenames.length > 0) {
      await cascadeYearCodeRenames({
        ddb,
        tables: DDB_TABLES,
        year,
        renames: rawRenames,
        excludeBudgetYear: year
      });
    }
    await applyLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations);
    return budget;
  }

  protected async deleteResources(): Promise<any> {
    return this.deleteResource();
  }

  protected async deleteResource(): Promise<any> {
    const rawPath = (this.event as any)?.rawPath || (this.event as any)?.path || '';
    const year = this.getYearParam();
    assertYearOpenForMutation(this.configurations, year);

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
      assertYearOpenForMutation(this.configurations, year);
      const budgetData = await ddb.get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      }).catch(() => null);

      if (!budgetData) {
        this.returnStatusCode = 404;
        throw new HandledError(`Budget for year ${year} not found`);
      }

      const budget = new AnnualBudget(budgetData);
      await applyLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations);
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
      await applyLiveBudgetExecution(ddb, DDB_TABLES, budget, this.configurations, options?.asOfDate);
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
    const escapeCsv = (val: any) => `"${String(val ?? '').replace(/"/g, '""').replace(/[\\r\\n]+/g, ' ')}"`;
    const formatNum = (num: any) => ((num || 0) as number).toFixed(2).replace('.', ',');
    const isExecution = options?.type === 'EXECUTION';
    const orgPl = this.configurations?.getBudgetOrganisation('pl') || 'ESN Polska';

    if (isExecution) {
      lines.push(escapeCsv(`RAPORT Z WYKONANIA BUDŻETU ${orgPl.toUpperCase()} NA ROK ${yr}`));
      lines.push(escapeCsv(`Status: ${budget.status || 'DRAFT'}`));
      if (budget.resolutionNumber) {
        let dateClause = '';
        if (budget.adoptedDate) {
          const parts = budget.adoptedDate.split('-');
          dateClause = parts.length === 3 && parts[0].length === 4 ? ` z dnia ${parts[2]}.${parts[1]}.${parts[0]}` : ` z dnia ${budget.adoptedDate}`;
        }
        lines.push(escapeCsv(`Uchwała WZD ${budget.resolutionNumber}${dateClause}`));
      }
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

      const processItems = (items: any[], catNum: number, catName: string, secType: string, groupPath: string, prefix: string) => {
        for (let idx = 0; idx < (items || []).length; idx++) {
          const it = items[idx];
          const nodeNum = `${prefix}.${idx + 1}`;
          if ('code' in it && !Array.isArray(it.items)) {
            const budgeted = it.plannedAmount ?? it.budgetedAmount ?? 0;
            const actual = it.actualAmount || 0;
            lines.push([
              escapeCsv(`${catNum} ${catName}`),
              escapeCsv(secType),
              escapeCsv(groupPath),
              escapeCsv(nodeNum),
              escapeCsv(it.code || ''),
              escapeCsv(it.name?.pl || it.name?.en || ''),
              formatNum(budgeted),
              formatNum(actual),
              formatNum(actual - budgeted)
            ].join(delim));
          } else if (Array.isArray(it.items) || Array.isArray(it.lines)) {
            const grpLabel = `${nodeNum} ${it.name?.pl || it.name?.en || ''}`;
            const currentPath = groupPath ? `${groupPath} > ${grpLabel}` : grpLabel;
            processItems(it.items || it.lines || [], catNum, catName, secType, currentPath, nodeNum);
          }
        }
      };

      for (let cIdx = 0; cIdx < (budget.categories || []).length; cIdx++) {
        const cat = budget.categories[cIdx];
        const catNum = cat.number || cIdx + 1;
        const catName = cat.name?.pl || cat.name?.en || `Kategoria ${catNum}`;

        if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items)) {
          processItems(cat.revenues.items, catNum, catName, 'Przychody', '', `${catNum}.A`);
        }
        if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items)) {
          processItems(cat.expenses.items, catNum, catName, 'Koszty', '', `${catNum}.B`);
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
      if (budget.resolutionNumber) {
        let dateClause = '';
        if (budget.adoptedDate) {
          const parts = budget.adoptedDate.split('-');
          dateClause = parts.length === 3 && parts[0].length === 4 ? ` z dnia ${parts[2]}.${parts[1]}.${parts[0]}` : ` z dnia ${budget.adoptedDate}`;
        }
        lines.push(escapeCsv(`Uchwała WZD ${budget.resolutionNumber}${dateClause}`));
      }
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

      const processPlanItems = (items: any[], catNum: number, catName: string, secType: string, groupPath: string, prefix: string) => {
        for (let idx = 0; idx < (items || []).length; idx++) {
          const it = items[idx];
          const nodeNum = `${prefix}.${idx + 1}`;
          if ('code' in it && !Array.isArray(it.items)) {
            const budgeted = it.plannedAmount ?? it.budgetedAmount ?? 0;
            const desc = it.description?.pl || it.description?.en || (typeof it.description === 'string' ? it.description : '');
            lines.push([
              escapeCsv(`${catNum} ${catName}`),
              escapeCsv(secType),
              escapeCsv(groupPath),
              escapeCsv(nodeNum),
              escapeCsv(it.code || ''),
              escapeCsv(it.name?.pl || it.name?.en || ''),
              formatNum(budgeted),
              escapeCsv(desc)
            ].join(delim));
          } else if (Array.isArray(it.items) || Array.isArray(it.lines)) {
            const grpLabel = `${nodeNum} ${it.name?.pl || it.name?.en || ''}`;
            const currentPath = groupPath ? `${groupPath} > ${grpLabel}` : grpLabel;
            processPlanItems(it.items || it.lines || [], catNum, catName, secType, currentPath, nodeNum);
          }
        }
      };

      for (let cIdx = 0; cIdx < (budget.categories || []).length; cIdx++) {
        const cat = budget.categories[cIdx];
        const catNum = cat.number || cIdx + 1;
        const catName = cat.name?.pl || cat.name?.en || `Kategoria ${catNum}`;

        if (cat.revenues && cat.revenues.enabled !== false && Array.isArray(cat.revenues.items)) {
          processPlanItems(cat.revenues.items, catNum, catName, 'Przychody', '', `${catNum}.A`);
        }
        if (cat.expenses && cat.expenses.enabled !== false && Array.isArray(cat.expenses.items)) {
          processPlanItems(cat.expenses.items, catNum, catName, 'Koszty', '', `${catNum}.B`);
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
