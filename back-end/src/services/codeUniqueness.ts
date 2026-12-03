import {
  AnnualBudget,
  BudgetLineItem,
  DynamicBudgetCategory,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '../models/annual-budget.model';

export interface CodeOwnerRef {
  code: string;
  kind: 'BUDGET_LINE' | 'OUT_OF_BUDGET' | 'SECTION' | 'SUB_BUDGET';
  label: string;
}

export interface SubledgerRecordRef {
  id?: string;
  code?: string;
  sectionCode?: string;
  name?: string;
  sectionName?: string;
}

function collectCodesFromCategories(
  categories: DynamicBudgetCategory[] | undefined,
  target: Map<string, CodeOwnerRef>
): void {
  const walk = (nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined) => {
    for (const node of nodes || []) {
      if (isBudgetLine(node)) {
        const clean = (node.code || '').trim();
        const lower = clean.toLowerCase();
        if (lower && !target.has(lower)) {
          const name = node.name?.pl || node.name?.en || clean;
          target.set(lower, { code: clean, kind: 'BUDGET_LINE', label: name });
        }
      } else if (isBudgetGroup(node)) {
        walk(node.items);
      }
    }
  };

  for (const cat of categories || []) {
    walk(cat.revenues?.items);
    walk(cat.expenses?.items);
  }
}

/**
 * Collects all normalized (trimmed lowercase) codes defined in a budget:
 * regular budget lines (plus optional draft/override categories) and out-of-budget codes.
 */
export function collectBudgetCodesMap(
  budget: AnnualBudget | any | null | undefined,
  extraCategories?: DynamicBudgetCategory[]
): Map<string, CodeOwnerRef> {
  const map = new Map<string, CodeOwnerRef>();
  if (!budget && (!extraCategories || extraCategories.length === 0)) {
    return map;
  }

  collectCodesFromCategories(budget?.categories, map);
  if (extraCategories && extraCategories.length > 0) {
    collectCodesFromCategories(extraCategories, map);
  }
  if (budget?.draftAmendment?.draftCategories) {
    collectCodesFromCategories(budget.draftAmendment.draftCategories, map);
  }

  for (const oob of budget?.outOfBudgetCodes || []) {
    const clean = (oob?.code || '').trim();
    const lower = clean.toLowerCase();
    if (lower && !map.has(lower)) {
      map.set(lower, {
        code: clean,
        kind: 'OUT_OF_BUDGET',
        label: (oob?.name || clean).trim()
      });
    }
  }

  return map;
}

/**
 * Pure collision check for a budget (and/or its draft categories) against year sections and sub-budgets.
 */
export function findBudgetCodeCollision(params: {
  year: number;
  budget?: AnnualBudget | any | null;
  extraCategories?: DynamicBudgetCategory[];
  sections?: SubledgerRecordRef[];
  meetings?: SubledgerRecordRef[];
}): string | null {
  const budgetCodes = collectBudgetCodesMap(params.budget, params.extraCategories);
  if (budgetCodes.size === 0) return null;

  for (const sec of params.sections || []) {
    const rawSec = String(sec.sectionCode || sec.code || '').trim();
    const lower = rawSec.toLowerCase();
    if (lower && budgetCodes.has(lower)) {
      const secName = sec.sectionName || sec.name || rawSec;
      return `Code "${rawSec}" conflicts with section "${secName}" in year ${params.year}. Codes must be unique across budget, sub-budgets, and sections.`;
    }
  }

  for (const mtg of params.meetings || []) {
    const rawMtg = String(mtg.code || '').trim();
    const lower = rawMtg.toLowerCase();
    if (lower && budgetCodes.has(lower)) {
      const mtgName = mtg.name || rawMtg;
      return `Code "${rawMtg}" conflicts with sub-budget "${mtgName}" in year ${params.year}. Codes must be unique across budget, sub-budgets, and sections.`;
    }
  }

  return null;
}

/**
 * Pure collision check for a single section or sub-budget code against existing codes of the same year.
 */
export function findSubledgerCodeCollision(params: {
  year: number;
  code: string;
  kind: 'SECTION' | 'SUB_BUDGET';
  excludeId?: string;
  budget?: AnnualBudget | any | null;
  sections?: SubledgerRecordRef[];
  meetings?: SubledgerRecordRef[];
}): string | null {
  const clean = (params.code || '').trim();
  const lower = clean.toLowerCase();
  if (!lower) return null;

  const budgetCodes = collectBudgetCodesMap(params.budget);
  const budgetMatch = budgetCodes.get(lower);
  if (budgetMatch) {
    const ownerKind = budgetMatch.kind === 'OUT_OF_BUDGET' ? 'technical budget code' : 'budget line';
    return `Code "${clean}" is already used by ${ownerKind} "${budgetMatch.label}" in year ${params.year}. Codes must be unique across budget, sub-budgets, and sections.`;
  }

  for (const sec of params.sections || []) {
    if (params.kind === 'SECTION' && params.excludeId && sec.id === params.excludeId) continue;
    const rawSec = String(sec.sectionCode || sec.code || '').trim();
    if (rawSec.toLowerCase() === lower) {
      const secName = sec.sectionName || sec.name || rawSec;
      return `Code "${clean}" is already used by section "${secName}" in year ${params.year}. Codes must be unique across budget, sub-budgets, and sections.`;
    }
  }

  for (const mtg of params.meetings || []) {
    if (params.kind === 'SUB_BUDGET' && params.excludeId && mtg.id === params.excludeId) continue;
    const rawMtg = String(mtg.code || '').trim();
    if (rawMtg.toLowerCase() === lower) {
      const mtgName = mtg.name || rawMtg;
      return `Code "${clean}" is already used by sub-budget "${mtgName}" in year ${params.year}. Codes must be unique across budget, sub-budgets, and sections.`;
    }
  }

  return null;
}

async function queryYearSubledgerType(ddb: any, subledgersTable: string, year: number, type: string): Promise<any[]> {
  return await ddb
    .query({
      TableName: subledgersTable,
      IndexName: 'byYearType',
      KeyConditionExpression: '#yr = :year AND #tp = :type',
      ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
      ExpressionAttributeValues: { ':year': Number(year), ':type': type }
    })
    .catch(() => []);
}

export async function checkBudgetCodesAgainstSubledgers(
  ddb: any,
  tables: { subledgers: string },
  year: number,
  budget: AnnualBudget | any | null | undefined,
  extraCategories?: DynamicBudgetCategory[]
): Promise<string | null> {
  const [sections, meetings] = await Promise.all([
    queryYearSubledgerType(ddb, tables.subledgers, year, 'sections'),
    queryYearSubledgerType(ddb, tables.subledgers, year, 'meetings')
  ]);

  return findBudgetCodeCollision({ year, budget, extraCategories, sections, meetings });
}

export async function checkSubledgerCodeUniqueness(
  ddb: any,
  tables: { budgets: string; subledgers: string },
  params: {
    year: number;
    code: string;
    kind: 'SECTION' | 'SUB_BUDGET';
    excludeId?: string;
  }
): Promise<string | null> {
  const [budgetRaw, sections, meetings] = await Promise.all([
    ddb
      .get({
        TableName: tables.budgets,
        Key: { year: Number(params.year) }
      })
      .catch(() => null),
    queryYearSubledgerType(ddb, tables.subledgers, params.year, 'sections'),
    queryYearSubledgerType(ddb, tables.subledgers, params.year, 'meetings')
  ]);

  return findSubledgerCodeCollision({
    year: params.year,
    code: params.code,
    kind: params.kind,
    excludeId: params.excludeId,
    budget: budgetRaw,
    sections,
    meetings
  });
}
