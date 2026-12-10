import { Resource } from 'idea-toolbox';
import { FISCAL_YEAR_MAX, FISCAL_YEAR_MIN, ZERO_AMOUNT_TOLERANCE } from './configurations.model';

export type BudgetLineType = 'REVENUE' | 'EXPENSE';

export function isBudgetDeltaFavorable(delta: number | undefined | null, type?: BudgetLineType): boolean {
  const val = Number(delta) || 0;
  if (Math.abs(val) < ZERO_AMOUNT_TOLERANCE) return false;
  return type === 'REVENUE' ? val > 0 : val < 0;
}

export function isBudgetDeltaUnfavorable(delta: number | undefined | null, type?: BudgetLineType): boolean {
  const val = Number(delta) || 0;
  if (Math.abs(val) < ZERO_AMOUNT_TOLERANCE) return false;
  return type === 'REVENUE' ? val < 0 : val > 0;
}

export interface BudgetLineItem {
  id?: string;
  /** Hierarchical position number (e.g. '1.A.1', '1.B.2.1') */
  number?: string;
  /** Immutable budget code (e.g. 'card', 'biuro', 'del-statutowe') */
  code: string;
  name: {
    pl: string;
    en: string;
  };
  /** Narrative explanation of this line used in Document 1 ("The proposed budget explained") */
  description?: {
    pl?: string;
    en?: string;
  };
  type?: BudgetLineType;
  /** Planned budgeted amount in PLN */
  budgetedAmount?: number;
  plannedAmount?: number;
  /** Live executed actual amount in PLN */
  actualAmount?: number;
  /** Difference: budgetedAmount - actualAmount */
  variance?: number;
  /** Execution percentage: (actualAmount / budgetedAmount) * 100 */
  executionPercentage?: number;
  amendmentsDelta?: number;
  notes?: string;
  displayOrder?: number;
  isActive?: boolean;
  /** Draft-only flag when marked for strikethrough removal in an active amendment draft */
  markedForRemoval?: boolean;
}

export interface DynamicBudgetGroup {
  id: string;
  /** Hierarchical position number (e.g. '1.A.2', '1.B.1.1') */
  number?: string;
  code?: string;
  name: {
    pl: string;
    en: string;
  };
  description?: {
    pl?: string;
    en?: string;
  };
  notes?: string;
  displayOrder: number;
  /** Child items: can be direct budget lines or nested sub-groups */
  items: (DynamicBudgetGroup | BudgetLineItem)[];

  totalBudgeted?: number;
  totalPlanned?: number;
  subtotalPlanned?: number;
  totalActual?: number;
  subtotalActual?: number;
  executionPercentage?: number;
  /** Draft-only flag when marked for strikethrough removal in an active amendment draft */
  markedForRemoval?: boolean;
}

export interface CategorySection {
  enabled: boolean;
  type: BudgetLineType;
  /** Ordered list of direct lines and groups within this section */
  items: (DynamicBudgetGroup | BudgetLineItem)[];
  totalPlanned?: number;
  totalActual?: number;
  executionPercentage?: number;
}

export interface DynamicBudgetCategory {
  id: string;
  number: number; // 1, 2, 3...
  name: {
    pl: string;
    en: string;
  };
  displayOrder: number;
  markedForRemoval?: boolean;

  /** Revenues section (always rendered above expenses if enabled/present) */
  revenues?: CategorySection;
  /** Expenses section */
  expenses?: CategorySection;

  /** Category result narrative explanation for official PDF exports */
  categoryResultExplanation?: {
    pl?: string;
    en?: string;
  };

  // Category-level individual totals
  totalPlannedRevenue?: number;
  totalActualRevenue?: number;
  totalPlannedExpense?: number;
  totalActualExpense?: number;

  // Individual category result (Revenues - Expenses)
  plannedNetResult?: number;
  actualNetResult?: number;
  executionPercentage?: number;
}

export function isBudgetGroup(item: any): item is DynamicBudgetGroup {
  return item && typeof item === 'object' && Array.isArray((item as DynamicBudgetGroup).items);
}

export function isBudgetLine(item: any): item is BudgetLineItem {
  return item && typeof item === 'object' && typeof (item as BudgetLineItem).code === 'string' && !Array.isArray((item as any).items);
}

/**
 * Strips any draft-only markedForRemoval groups/lines when finalizing/adopting an amendment.
 */
export function stripRemovedAmendmentNodes(categories: DynamicBudgetCategory[]): DynamicBudgetCategory[] {
  const filterNodes = (items: (DynamicBudgetGroup | BudgetLineItem)[]): (DynamicBudgetGroup | BudgetLineItem)[] => {
    const result: (DynamicBudgetGroup | BudgetLineItem)[] = [];
    for (const item of items || []) {
      if ((item as any).markedForRemoval) continue;
      if (isBudgetGroup(item)) {
        result.push({
          ...item,
          items: filterNodes(item.items || [])
        });
      } else {
        result.push(item);
      }
    }
    return result;
  };

  return (categories || [])
    .filter((cat) => !cat.markedForRemoval)
    .map((cat) => ({
      ...cat,
      ...(cat.revenues ? { revenues: { ...cat.revenues, items: filterNodes(cat.revenues.items || []) } } : {}),
      ...(cat.expenses ? { expenses: { ...cat.expenses, items: filterNodes(cat.expenses.items || []) } } : {})
    }));
}

/**
 * Assigns hierarchical position numbers (e.g. '1.A.1', '1.B.2.1') to all categories, groups, and lines.
 * Revenues use subsection 'A' and expenses use subsection 'B'.
 */
export function assignBudgetHierarchicalNumbers(categories: DynamicBudgetCategory[] | undefined | null): void {
  const assignSectionItems = (
    items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    prefix: string
  ): void => {
    for (let i = 0; i < (items || []).length; i++) {
      const node = items![i];
      const num = `${prefix}.${i + 1}`;
      node.number = num;
      node.displayOrder = i;
      if (isBudgetGroup(node)) {
        assignSectionItems(node.items || [], num);
      }
    }
  };

  for (let cIdx = 0; cIdx < (categories || []).length; cIdx++) {
    const cat = categories![cIdx];
    cat.number = cIdx + 1;
    cat.displayOrder = cIdx;
    if (cat.revenues && cat.revenues.enabled !== false) {
      assignSectionItems(cat.revenues.items, `${cat.number}.A`);
    }
    if (cat.expenses && cat.expenses.enabled !== false) {
      assignSectionItems(cat.expenses.items, `${cat.number}.B`);
    }
  }
}

export interface OpeningBalances {
  /** PLN account balance on 01.01 */
  bankPlnStartingBalance?: number;
  /** EUR account balance on 01.01 */
  bankEurStartingBalance?: number;
  /** Starting funds held in trust for local section sub-accounts on 01.01 */
  sectionReservesStartingBalance?: number;
  /** Term deposits / investment funds on 01.01 */
  termDepositsStartingBalance?: number;
  /** Operational surplus unspent from the previous closed year */
  unspentOperatingSurplusCarryover?: number;
  notes?: string;

  // UI convenience aliases
  bankPln?: number;
  bankEur?: number;
  bankEurInPln?: number;
  termDepositsPln?: number;
  cashDeskPln?: number;
  totalOpeningBalance?: number;
  eurExchangeRate?: number;
  eurExchangeDate?: string;

  /** Lock flag to prevent accidental modification after initial entry */
  isLocked?: boolean;
  lockedAt?: string;
  lockedBy?: string;
}

export type BudgetAmendmentType = 'ADD_LINE' | 'MODIFY_LINE' | 'REMOVE_LINE' | 'RENAME_LINE';

export interface BudgetAmendmentItem {
  lineId: string;
  /** Hierarchical line number at the time of amendment (e.g. '1.B.2') */
  lineNumber?: string;
  /** Code of the budget line - strictly immutable */
  budgetCode: string;
  lineName: {
    pl: string;
    en: string;
  };
  oldLineName?: {
    pl: string;
    en: string;
  };
  newLineName?: {
    pl: string;
    en: string;
  };
  type: BudgetLineType;
  changeType: BudgetAmendmentType;
  currentAmount: number;
  proposedAmount: number;
  /** delta = proposedAmount - currentAmount */
  deltaAmount: number;
  actualAmountAtTime?: number;
  /** Mandatory justification for the amendment */
  explanation: string;

  // UI convenience aliases
  lineCode?: string;
  previousAmount?: number;
  newAmount?: number;
  difference?: number;
  justification?: string;
  categoryPath?: string;
}

export interface BudgetAmendment {
  id: string;
  amendmentNumber: string; // e.g. "1/2026"
  /** Resolution number from the National Assembly (e.g. "Uchwała nr 04/NA-Warszawa/2026") */
  resolutionNumber?: string;
  /** Meeting code associated with the amendment (e.g. "NA1") */
  assemblyMeetingCode?: string;
  date: string;
  adoptedDate?: string;
  description?: string;
  status: 'DRAFT' | 'APPROVED' | 'REJECTED';
  items: BudgetAmendmentItem[];
  totalRevenueDelta: number;
  totalExpenseDelta: number;
  netBudgetDelta: number;
  summaryNarrative?: string;
  approvedAt?: string;
  approvedBy?: string;
  createdAt?: string;
}

export interface RemovedPrevYearLineOverride {
  code: string;
  type: BudgetLineType;
  description?: {
    pl?: string;
    en?: string;
  };
  notes?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface BudgetVersionSnapshot {
  id: string;
  resolutionNumber: string;
  adoptedDate: string;
  title?: string;
  type: 'INITIAL_ADOPTION' | 'AMENDMENT';
  description?: string;
  createdAt: string;
  createdBy?: string;
  amendmentId?: string;
  totalRevenue: number;
  totalExpense: number;
  netResult: number;
  categories: DynamicBudgetCategory[];
  /** Preserved overrides for removed previous-year lines when initial budget is adopted */
  removedPrevYearLines?: RemovedPrevYearLineOverride[];
}

export interface BudgetAmendmentDraft {
  id: string;
  updatedAt: string;
  updatedBy?: string;
  resolutionNumber?: string;
  adoptedDate?: string;
  description?: string;
  draftCategories: DynamicBudgetCategory[];
  itemsDiff: BudgetAmendmentItem[];
  totalRevenueDelta: number;
  totalExpenseDelta: number;
  netBudgetDelta: number;
}

export type AnnualBudgetStatus = 'DRAFT' | 'ADOPTED' | 'AMENDED' | 'ARCHIVED';

export interface OutOfBudgetCode {
  code: string;
  name: string;
  description?: string;
  isActive?: boolean;
  actualAmount?: number;
}

export class AnnualBudget extends Resource {
  year: number;
  title: {
    pl: string;
    en: string;
  };
  status: AnnualBudgetStatus;
  resolutionNumber?: string;
  adoptedDate?: string;
  initialResolutionNumber?: string;
  initialAdoptedDate?: string;
  categories: DynamicBudgetCategory[];
  openingBalances: OpeningBalances;
  amendments: BudgetAmendment[];
  versionHistory: BudgetVersionSnapshot[];
  draftAmendment?: BudgetAmendmentDraft | null;
  /** Working overrides (descriptions/notes) for previous-year lines missing in current DRAFT */
  draftRemovedPrevYearLines?: RemovedPrevYearLineOverride[];
  currency: 'PLN';

  /** Technical and out-of-budget codes (e.g. VAT, PCC, CIT, delegacje-techniczne) */
  outOfBudgetCodes?: OutOfBudgetCode[];
  /** Central annual mapping: Budget line code for volunteer diems (e.g. 'del-statutowe') */
  diemsBudgetLineCode?: string;
  /** Central annual mapping: Budget line code for term deposits interest revenues (e.g. 'odsetki-bankowe') */
  depositsInterestBudgetLineCode?: string;

  // Calculated high-level totals
  totalBudgetedRevenue: number;
  totalBudgetedExpense: number;
  budgetedNetResult: number;

  totalActualRevenue: number;
  totalActualExpense: number;
  actualNetResult: number;

  get totalPlannedRevenue(): number {
    return this.totalBudgetedRevenue;
  }
  set totalPlannedRevenue(v: number) {
    this.totalBudgetedRevenue = v;
  }

  get totalPlannedExpenses(): number {
    return this.totalBudgetedExpense;
  }
  set totalPlannedExpenses(v: number) {
    this.totalBudgetedExpense = v;
  }

  get totalActualExpenses(): number {
    return this.totalActualExpense;
  }
  set totalActualExpenses(v: number) {
    this.totalActualExpense = v;
  }

  get plannedNetResult(): number {
    return this.budgetedNetResult;
  }
  set plannedNetResult(v: number) {
    this.budgetedNetResult = v;
  }

  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  private loadNode(
    it: any,
    defaultType: BudgetLineType,
    cIdx: number,
    pIdx: string,
    idx: number
  ): DynamicBudgetGroup | BudgetLineItem {
    const isExplicitGroup = Array.isArray(it.items) || it.kind === 'GROUP';

    if (isExplicitGroup) {
      const rawChildren = it.items || [];
      const children = rawChildren.map((child: any, chIdx: number) =>
        this.loadNode(child, defaultType, cIdx, `${pIdx}_${idx}`, chIdx)
      );

      const grp: DynamicBudgetGroup = {
        id: this.clean(it.id, String, `grp_${cIdx + 1}_${pIdx}_${idx + 1}`),
        code: this.clean(it.code, String, ''),
        name: {
          pl: this.clean(it.name?.pl, String, ''),
          en: this.clean(it.name?.en, String, '')
        },
        description: {
          pl: this.clean(it.description?.pl, String, ''),
          en: this.clean(it.description?.en, String, '')
        },
        notes: this.clean(it.notes, String, ''),
        displayOrder: this.clean(it.displayOrder, Number, idx),
        items: children,
        ...(it.markedForRemoval ? { markedForRemoval: true } : {})
      };
      return grp;
    } else {
      const ln: BudgetLineItem = {
        id: this.clean(it.id, String, `line_${cIdx + 1}_${pIdx}_${idx + 1}`),
        code: this.clean(it.code, String, '').trim(),
        name: {
          pl: this.clean(it.name?.pl, String, ''),
          en: this.clean(it.name?.en, String, '')
        },
        description: {
          pl: this.clean(it.description?.pl, String, ''),
          en: this.clean(it.description?.en, String, '')
        },
        type: (it.type === 'REVENUE' || it.type === 'EXPENSE' ? it.type : defaultType) as BudgetLineType,
        budgetedAmount: this.clean(it.budgetedAmount ?? it.plannedAmount, Number, 0),
        plannedAmount: this.clean(it.plannedAmount ?? it.budgetedAmount, Number, 0),
        actualAmount: this.clean(it.actualAmount, Number, 0),
        amendmentsDelta: this.clean(it.amendmentsDelta, Number, 0),
        notes: this.clean(it.notes, String, ''),
        displayOrder: this.clean(it.displayOrder, Number, idx),
        isActive: it.isActive !== false,
        ...(it.markedForRemoval ? { markedForRemoval: true } : {})
      };
      return ln;
    }
  }

  load(x: any): void {
    super.load(x);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.title = {
      pl: this.clean(x.title?.pl, String, `Budżet ESN Polska ${this.year}`),
      en: this.clean(x.title?.en, String, `ESN Poland Annual Budget ${this.year}`)
    };
    this.status = this.clean(x.status, String, 'DRAFT') as AnnualBudgetStatus;
    this.resolutionNumber = this.clean(x.resolutionNumber, String, '');
    this.adoptedDate = this.clean(x.adoptedDate, String, '');
    this.currency = 'PLN';

    this.categories = Array.isArray(x.categories)
      ? x.categories.map((cat: any, cIdx: number) => {
          const catId = this.clean(cat.id, String, `cat_${cIdx + 1}`);
          const catNumber = this.clean(cat.number, Number, cIdx + 1);
          const displayOrder = this.clean(cat.displayOrder, Number, cIdx);

          let revenuesSection: CategorySection | undefined;
          let expensesSection: CategorySection | undefined;

          if (cat.revenues) {
            const rawItems = Array.isArray(cat.revenues.items) ? cat.revenues.items : [];
            revenuesSection = {
              enabled: cat.revenues.enabled !== false,
              type: 'REVENUE',
              items: rawItems.map((it: any, itIdx: number) => this.loadNode(it, 'REVENUE', cIdx, 'rev', itIdx))
            };
          }

          if (cat.expenses) {
            const rawItems = Array.isArray(cat.expenses.items) ? cat.expenses.items : [];
            expensesSection = {
              enabled: cat.expenses.enabled !== false,
              type: 'EXPENSE',
              items: rawItems.map((it: any, itIdx: number) => this.loadNode(it, 'EXPENSE', cIdx, 'exp', itIdx))
            };
          }

          const parsedCat: DynamicBudgetCategory = {
            id: catId,
            number: catNumber,
            name: {
              pl: this.clean(cat.name?.pl, String, ''),
              en: this.clean(cat.name?.en, String, '')
            },
            displayOrder,
            categoryResultExplanation: {
              pl: typeof cat.categoryResultExplanation === 'string'
                ? cat.categoryResultExplanation
                : this.clean(cat.categoryResultExplanation?.pl, String, ''),
              en: typeof cat.categoryResultExplanation === 'object'
                ? this.clean(cat.categoryResultExplanation?.en, String, '')
                : ''
            },
            revenues: revenuesSection,
            expenses: expensesSection,
            ...(cat.markedForRemoval ? { markedForRemoval: true } : {})
          };

          return parsedCat;
        })
      : [];

    this.openingBalances = {
      bankPlnStartingBalance: this.clean(x.openingBalances?.bankPlnStartingBalance || x.openingBalances?.bankPln, Number, 0),
      bankEurStartingBalance: this.clean(x.openingBalances?.bankEurStartingBalance || x.openingBalances?.bankEur, Number, 0),
      sectionReservesStartingBalance: this.clean(x.openingBalances?.sectionReservesStartingBalance, Number, 0),
      termDepositsStartingBalance: this.clean(x.openingBalances?.termDepositsStartingBalance || x.openingBalances?.termDepositsPln, Number, 0),
      unspentOperatingSurplusCarryover: this.clean(x.openingBalances?.unspentOperatingSurplusCarryover, Number, 0),
      notes: this.clean(x.openingBalances?.notes, String, ''),
      bankPln: this.clean(x.openingBalances?.bankPln || x.openingBalances?.bankPlnStartingBalance, Number, 0),
      bankEur: this.clean(x.openingBalances?.bankEur || x.openingBalances?.bankEurStartingBalance, Number, 0),
      bankEurInPln: this.clean(x.openingBalances?.bankEurInPln, Number, 0),
      termDepositsPln: this.clean(x.openingBalances?.termDepositsPln || x.openingBalances?.termDepositsStartingBalance, Number, 0),
      cashDeskPln: this.clean(x.openingBalances?.cashDeskPln, Number, 0),
      totalOpeningBalance: this.clean(x.openingBalances?.totalOpeningBalance, Number, 0),
      eurExchangeRate: this.clean(x.openingBalances?.eurExchangeRate, Number, 0),
      eurExchangeDate: this.clean(x.openingBalances?.eurExchangeDate, String, ''),
      isLocked: x.openingBalances?.isLocked !== undefined ? Boolean(x.openingBalances.isLocked) : undefined,
      lockedAt: this.clean(x.openingBalances?.lockedAt, String, ''),
      lockedBy: this.clean(x.openingBalances?.lockedBy, String, '')
    };

    this.amendments = Array.isArray(x.amendments)
      ? x.amendments.map((am: any) => ({
          id: this.clean(am.id, String),
          amendmentNumber: this.clean(am.amendmentNumber, String),
          resolutionNumber: this.clean(am.resolutionNumber, String, ''),
          assemblyMeetingCode: this.clean(am.assemblyMeetingCode, String, ''),
          date: this.clean(am.date || am.adoptedDate, String, new Date().toISOString().substring(0, 10)),
          adoptedDate: this.clean(am.adoptedDate || am.date, String, ''),
          description: this.clean(am.description, String, ''),
          status: this.clean(am.status, String, 'DRAFT') as 'DRAFT' | 'APPROVED' | 'REJECTED',
          items: Array.isArray(am.items)
            ? am.items.map((it: any) => ({
                lineId: this.clean(it.lineId, String),
                lineNumber: this.clean(it.lineNumber, String, ''),
                budgetCode: this.clean(it.budgetCode || it.lineCode, String),
                lineCode: this.clean(it.lineCode || it.budgetCode, String),
                lineName: {
                  pl: this.clean(it.lineName?.pl, String, ''),
                  en: this.clean(it.lineName?.en, String, '')
                },
                type: (it.type === 'REVENUE' ? 'REVENUE' : 'EXPENSE') as BudgetLineType,
                changeType: this.clean(it.changeType, String, 'MODIFY_LINE') as BudgetAmendmentType,
                currentAmount: this.clean(it.currentAmount ?? it.previousAmount, Number, 0),
                proposedAmount: this.clean(it.proposedAmount ?? it.newAmount, Number, 0),
                deltaAmount: this.clean(it.deltaAmount ?? it.difference, Number, 0),
                previousAmount: this.clean(it.previousAmount ?? it.currentAmount, Number, 0),
                newAmount: this.clean(it.newAmount ?? it.proposedAmount, Number, 0),
                difference: this.clean(it.difference ?? it.deltaAmount, Number, 0),
                explanation: this.clean(it.explanation || it.justification, String, ''),
                justification: this.clean(it.justification || it.explanation, String, ''),
                categoryPath: this.clean(it.categoryPath, String, '')
              }))
            : [],
          totalRevenueDelta: this.clean(am.totalRevenueDelta, Number, 0),
          totalExpenseDelta: this.clean(am.totalExpenseDelta, Number, 0),
          netBudgetDelta: this.clean(am.netBudgetDelta, Number, 0),
          summaryNarrative: this.clean(am.summaryNarrative, String, ''),
          approvedAt: this.clean(am.approvedAt, String, ''),
          approvedBy: this.clean(am.approvedBy, String, ''),
          createdAt: this.clean(am.createdAt, String, '')
        }))
      : [];

    this.versionHistory = Array.isArray(x.versionHistory)
      ? x.versionHistory.map((v: any) => ({
          id: this.clean(v.id, String),
          resolutionNumber: this.clean(v.resolutionNumber, String, ''),
          adoptedDate: this.clean(v.adoptedDate, String, ''),
          title: this.clean(v.title, String, ''),
          type: (v.type === 'INITIAL_ADOPTION' ? 'INITIAL_ADOPTION' : 'AMENDMENT') as 'INITIAL_ADOPTION' | 'AMENDMENT',
          description: this.clean(v.description, String, ''),
          createdAt: this.clean(v.createdAt, String, new Date().toISOString()),
          createdBy: this.clean(v.createdBy, String, ''),
          amendmentId: this.clean(v.amendmentId, String, ''),
          totalRevenue: this.clean(v.totalRevenue, Number, 0),
          totalExpense: this.clean(v.totalExpense, Number, 0),
          netResult: this.clean(v.netResult, Number, 0),
          categories: (() => {
            const cats = Array.isArray(v.categories) ? v.categories : [];
            assignBudgetHierarchicalNumbers(cats);
            return cats;
          })(),
          ...(Array.isArray(v.removedPrevYearLines) && v.removedPrevYearLines.length > 0
            ? { removedPrevYearLines: this.normalizeRemovedPrevYearLines(v.removedPrevYearLines) }
            : {})
        }))
      : [];

    this.draftAmendment = x.draftAmendment && typeof x.draftAmendment === 'object'
      ? {
          id: this.clean(x.draftAmendment.id, String),
          updatedAt: this.clean(x.draftAmendment.updatedAt, String, new Date().toISOString()),
          updatedBy: this.clean(x.draftAmendment.updatedBy, String, ''),
          resolutionNumber: this.clean(x.draftAmendment.resolutionNumber, String, ''),
          adoptedDate: this.clean(x.draftAmendment.adoptedDate, String, ''),
          description: this.clean(x.draftAmendment.description, String, ''),
          draftCategories: (() => {
            const cats = Array.isArray(x.draftAmendment.draftCategories) ? x.draftAmendment.draftCategories : [];
            assignBudgetHierarchicalNumbers(cats);
            return cats;
          })(),
          itemsDiff: Array.isArray(x.draftAmendment.itemsDiff) ? x.draftAmendment.itemsDiff : [],
          totalRevenueDelta: this.clean(x.draftAmendment.totalRevenueDelta, Number, 0),
          totalExpenseDelta: this.clean(x.draftAmendment.totalExpenseDelta, Number, 0),
          netBudgetDelta: this.clean(x.draftAmendment.netBudgetDelta, Number, 0)
        }
      : null;

    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
    this.createdBy = this.clean(x.createdBy, String, '');
    this.updatedBy = this.clean(x.updatedBy, String, '');

    this.initialResolutionNumber = this.clean(x.initialResolutionNumber, String, '');
    this.initialAdoptedDate = this.clean(x.initialAdoptedDate, String, '');

    // For amended budgets, ensure initial resolution is preserved and current resolution reflects the latest amendment
    if (this.status === 'AMENDED' && this.amendments?.length > 0) {
      if (!this.initialResolutionNumber) {
        const initSnap = this.versionHistory?.find((s) => s.type === 'INITIAL_ADOPTION');
        if (initSnap?.resolutionNumber) {
          this.initialResolutionNumber = initSnap.resolutionNumber;
          this.initialAdoptedDate = initSnap.adoptedDate;
        } else if (
          this.resolutionNumber &&
          this.resolutionNumber !== this.amendments[this.amendments.length - 1].resolutionNumber
        ) {
          this.initialResolutionNumber = this.resolutionNumber;
          this.initialAdoptedDate = this.adoptedDate;
        }
      }
      const latestAm = this.amendments[this.amendments.length - 1];
      if (latestAm?.resolutionNumber) {
        this.resolutionNumber = latestAm.resolutionNumber;
        this.adoptedDate = latestAm.adoptedDate || latestAm.date || this.adoptedDate;
      }
    }

    this.outOfBudgetCodes = Array.isArray(x.outOfBudgetCodes)
      ? x.outOfBudgetCodes
          .map((c: any) => ({
            code: this.clean(c.code, String, '').trim(),
            name: this.clean(c.name, String, ''),
            description: this.clean(c.description, String, ''),
            isActive: c.isActive !== false,
            actualAmount: this.clean(c.actualAmount, Number, 0)
          }))
          .filter((c: OutOfBudgetCode) => !!c.code)
      : [];

    this.diemsBudgetLineCode = this.clean(x.diemsBudgetLineCode, String, '').trim();
    this.depositsInterestBudgetLineCode = this.clean(x.depositsInterestBudgetLineCode, String, '').trim();
    this.draftRemovedPrevYearLines = this.normalizeRemovedPrevYearLines(x.draftRemovedPrevYearLines);

    this.reconcileAmendmentsFromHistory();
    this.recalculateTotals();
  }

  private normalizeRemovedPrevYearLines(raw: any): RemovedPrevYearLineOverride[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const byKey = new Map<string, RemovedPrevYearLineOverride>();
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const code = this.clean(entry.code, String, '').trim();
      if (!code) continue;
      const type: BudgetLineType = entry.type === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
      const normalized: RemovedPrevYearLineOverride = {
        code,
        type,
        description: {
          pl: this.clean(entry.description?.pl, String, ''),
          en: this.clean(entry.description?.en, String, '')
        },
        notes: this.clean(entry.notes, String, ''),
        ...(entry.updatedAt ? { updatedAt: this.clean(entry.updatedAt, String, '') } : {}),
        ...(entry.updatedBy ? { updatedBy: this.clean(entry.updatedBy, String, '') } : {})
      };
      byKey.set(`${type}:${code.toLowerCase()}`, normalized);
    }
    return Array.from(byKey.values());
  }

  private collectBaseAmountsMap(categories: DynamicBudgetCategory[] | undefined): Map<string, number> {
    const map = new Map<string, number>();
    const collect = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, defaultType: BudgetLineType) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          if (!it.code) continue;
          const lineType = it.type || defaultType;
          map.set(`${lineType}:${it.code.toLowerCase().trim()}`, Number(it.budgetedAmount ?? it.plannedAmount) || 0);
        } else if (isBudgetGroup(it)) {
          collect(it.items, defaultType);
        }
      }
    };
    for (const cat of categories || []) {
      collect(cat.revenues?.items, 'REVENUE');
      collect(cat.expenses?.items, 'EXPENSE');
    }
    return map;
  }

  private applyBaseAmountsToCategories(
    categories: DynamicBudgetCategory[] | undefined,
    baseMap: Map<string, number>
  ): void {
    const apply = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, defaultType: BudgetLineType) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          const lineType = it.type || defaultType;
          const key = it.code ? `${lineType}:${it.code.toLowerCase().trim()}` : '';
          const baseBudgeted = key && baseMap.has(key) ? (baseMap.get(key) as number) : 0;
          const activePlanned = it.markedForRemoval ? 0 : (Number(it.plannedAmount ?? it.budgetedAmount) || 0);
          it.budgetedAmount = baseBudgeted;
          it.plannedAmount = activePlanned;
          it.amendmentsDelta = Math.round((activePlanned - baseBudgeted) * 100) / 100;
        } else if (isBudgetGroup(it)) {
          apply(it.items, defaultType);
        }
      }
    };
    for (const cat of categories || []) {
      apply(cat.revenues?.items, 'REVENUE');
      apply(cat.expenses?.items, 'EXPENSE');
    }
  }

  reconcileAmendmentsFromHistory(): void {
    const initSnap = this.versionHistory?.find((s) => s.type === 'INITIAL_ADOPTION');
    if (!initSnap?.categories || initSnap.categories.length === 0) return;
    const baseMap = this.collectBaseAmountsMap(initSnap.categories);

    if (this.status === 'AMENDED' || (this.amendments && this.amendments.length > 0)) {
      this.applyBaseAmountsToCategories(this.categories, baseMap);
    }
    if (this.draftAmendment?.draftCategories?.length) {
      this.applyBaseAmountsToCategories(this.draftAmendment.draftCategories, baseMap);
    }
  }

  /**
   * Recursively recalculates totals for a node (group or line)
   */
  private recalculateNodeTotals(node: DynamicBudgetGroup | BudgetLineItem): { planned: number; actual: number } {
    if (isBudgetLine(node)) {
      if (node.isActive === false) return { planned: 0, actual: 0 };
      const baseBudgeted = Number(node.budgetedAmount ?? node.plannedAmount) || 0;
      const actual = Number(node.actualAmount) || 0;
      if (node.markedForRemoval) {
        node.budgetedAmount = baseBudgeted;
        node.plannedAmount = 0;
        node.amendmentsDelta = Math.round((-baseBudgeted) * 100) / 100;
        node.actualAmount = actual;
        node.variance = -actual;
        node.executionPercentage = 0;
        return { planned: 0, actual };
      }
      const delta = Number(node.amendmentsDelta) || 0;
      const activePlanned = baseBudgeted + delta;

      node.budgetedAmount = baseBudgeted;
      node.amendmentsDelta = delta;
      node.plannedAmount = activePlanned;
      node.actualAmount = actual;
      node.variance = activePlanned - actual;
      node.executionPercentage = activePlanned !== 0 ? Math.round((actual / activePlanned) * 10000) / 100 : 0;

      return { planned: activePlanned, actual };
    } else if (isBudgetGroup(node)) {
      let grpPlanned = 0;
      let grpActual = 0;

      for (const child of node.items || []) {
        const res = this.recalculateNodeTotals(child);
        grpPlanned += res.planned;
        grpActual += res.actual;
      }

      node.subtotalPlanned = grpPlanned;
      node.totalPlanned = grpPlanned;
      node.totalBudgeted = grpPlanned;
      node.subtotalActual = grpActual;
      node.totalActual = grpActual;
      node.executionPercentage = grpPlanned !== 0 ? Math.round((grpActual / grpPlanned) * 10000) / 100 : 0;

      return { planned: grpPlanned, actual: grpActual };
    }
    return { planned: 0, actual: 0 };
  }

  /**
   * Recalculates hierarchical numbering, planned/actual totals, variances, and percentages for a category tree.
   */
  public recalculateCategoryListTotals(categories: DynamicBudgetCategory[]): {
    revPlanned: number;
    revActual: number;
    expPlanned: number;
    expActual: number;
  } {
    assignBudgetHierarchicalNumbers(categories);

    let revPlanned = 0;
    let revActual = 0;
    let expPlanned = 0;
    let expActual = 0;

    for (let cIdx = 0; cIdx < (categories || []).length; cIdx++) {
      const cat = categories[cIdx];
      cat.number = cIdx + 1;
      cat.displayOrder = cIdx;

      let catRevPlanned = 0;
      let catRevActual = 0;
      let catExpPlanned = 0;
      let catExpActual = 0;

      // 1. Process Revenues Section
      if (cat.revenues && cat.revenues.enabled !== false) {
        let secPlanned = 0;
        let secActual = 0;
        for (const item of cat.revenues.items || []) {
          const res = this.recalculateNodeTotals(item);
          secPlanned += res.planned;
          secActual += res.actual;
        }
        cat.revenues.totalPlanned = secPlanned;
        cat.revenues.totalActual = secActual;
        cat.revenues.executionPercentage =
          secPlanned !== 0 ? Math.round((secActual / secPlanned) * 10000) / 100 : 0;

        catRevPlanned = secPlanned;
        catRevActual = secActual;
      }

      // 2. Process Expenses Section
      if (cat.expenses && cat.expenses.enabled !== false) {
        let secPlanned = 0;
        let secActual = 0;
        for (const item of cat.expenses.items || []) {
          const res = this.recalculateNodeTotals(item);
          secPlanned += res.planned;
          secActual += res.actual;
        }
        cat.expenses.totalPlanned = secPlanned;
        cat.expenses.totalActual = secActual;
        cat.expenses.executionPercentage =
          secPlanned !== 0 ? Math.round((secActual / secPlanned) * 10000) / 100 : 0;

        catExpPlanned = secPlanned;
        catExpActual = secActual;
      }

      // 3. Category Individual Results
      cat.totalPlannedRevenue = catRevPlanned;
      cat.totalActualRevenue = catRevActual;
      cat.totalPlannedExpense = catExpPlanned;
      cat.totalActualExpense = catExpActual;

      cat.plannedNetResult = catRevPlanned - catExpPlanned;
      cat.actualNetResult = catRevActual - catExpActual;
      cat.executionPercentage =
        cat.plannedNetResult !== 0
          ? Math.round((cat.actualNetResult / cat.plannedNetResult) * 10000) / 100
          : undefined;

      revPlanned += catRevPlanned;
      revActual += catRevActual;
      expPlanned += catExpPlanned;
      expActual += catExpActual;
    }

    return { revPlanned, revActual, expPlanned, expActual };
  }

  /**
   * Recalculates all section, category, and budget totals, variances, and percentages
   */
  recalculateTotals(): void {
    const totals = this.recalculateCategoryListTotals(this.categories || []);

    this.totalBudgetedRevenue = totals.revPlanned;
    this.totalBudgetedExpense = totals.expPlanned;
    this.budgetedNetResult = totals.revPlanned - totals.expPlanned;

    this.totalActualRevenue = totals.revActual;
    this.totalActualExpense = totals.expActual;
    this.actualNetResult = totals.revActual - totals.expActual;

    if (this.draftAmendment?.draftCategories?.length) {
      this.recalculateCategoryListTotals(this.draftAmendment.draftCategories);
    }
  }

  /**
   * Flattened list of all active budget lines across all categories, sections, groups, and sub-groups.
   * Can optionally filter by BudgetLineType ('REVENUE' | 'EXPENSE').
   */
  getAllLines(type?: BudgetLineType): BudgetLineItem[] {
    const list: Array<{ line: BudgetLineItem; sectionType: BudgetLineType }> = [];

    const collectLines = (items: (DynamicBudgetGroup | BudgetLineItem)[], sectionType: BudgetLineType) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          list.push({ line: it, sectionType });
        } else if (isBudgetGroup(it)) {
          collectLines(it.items || [], sectionType);
        }
      }
    };

    for (const cat of this.categories || []) {
      if ((!type || type === 'REVENUE') && cat.revenues?.items) {
        collectLines(cat.revenues.items, 'REVENUE');
      }
      if ((!type || type === 'EXPENSE') && cat.expenses?.items) {
        collectLines(cat.expenses.items, 'EXPENSE');
      }
    }

    const seen = new Set<string>();
    const result: BudgetLineItem[] = [];
    for (const { line, sectionType } of list) {
      if (!line.code) continue;
      const key = `${line.type || sectionType}:${line.code.toLowerCase().trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(line);
    }
    return result;
  }

  /**
   * Find a budget line by its budget code (e.g. 'card') and optional section type.
   */
  findLineByCode(code: string, type?: BudgetLineType): BudgetLineItem | undefined {
    const norm = String(code || '').toLowerCase().trim();
    if (!norm) return undefined;
    return this.getAllLines(type).find((ln) => {
      if (type && ln.type && ln.type !== type) return false;
      return ln.code.toLowerCase().trim() === norm;
    });
  }

  /**
   * Creates an immutable snapshot of the budget state tied to a resolution
   */
  createSnapshot(
    type: 'INITIAL_ADOPTION' | 'AMENDMENT',
    resolutionNumber: string,
    adoptedDate: string,
    title?: string,
    description?: string,
    amendmentId?: string,
    user?: string,
    removedPrevYearLines?: RemovedPrevYearLineOverride[]
  ): BudgetVersionSnapshot {
    this.recalculateTotals();
    const normalizedRemoved = removedPrevYearLines?.length
      ? this.normalizeRemovedPrevYearLines(removedPrevYearLines)
      : undefined;
    const snapshot: BudgetVersionSnapshot = {
      id: `snap_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      resolutionNumber: (resolutionNumber || '').trim(),
      adoptedDate: adoptedDate || new Date().toISOString().substring(0, 10),
      title: title || (type === 'INITIAL_ADOPTION' ? 'Uchwalenie budżetu pierwotnego' : `Zmiana (${(resolutionNumber || '').trim()})`),
      type,
      description: description || '',
      createdAt: new Date().toISOString(),
      createdBy: user || '',
      amendmentId: amendmentId || '',
      totalRevenue: this.totalBudgetedRevenue,
      totalExpense: this.totalBudgetedExpense,
      netResult: this.budgetedNetResult,
      categories: JSON.parse(JSON.stringify(this.categories || [])),
      ...(normalizedRemoved && normalizedRemoved.length > 0 ? { removedPrevYearLines: normalizedRemoved } : {})
    };

    if (!Array.isArray(this.versionHistory)) {
      this.versionHistory = [];
    }
    this.versionHistory.push(snapshot);
    return snapshot;
  }

  /**
   * Adopts a draft budget with a given resolution number and date.
   * Sets initial resolution, resets any prior amendments/history, updates line budgeted amounts,
   * clears working draft removed-line overrides while preserving them on the INITIAL_ADOPTION snapshot,
   * sets status to ADOPTED and creates the initial adoption snapshot.
   */
  adopt(resolutionNumber: string, adoptedDate: string, user?: string): BudgetVersionSnapshot {
    const res = (resolutionNumber || '').trim();
    const date = (adoptedDate || new Date().toISOString().substring(0, 10)).trim();
    const preservedRemovedPrevYear =
      Array.isArray(this.draftRemovedPrevYearLines) && this.draftRemovedPrevYearLines.length > 0
        ? this.normalizeRemovedPrevYearLines(this.draftRemovedPrevYearLines)
        : undefined;

    this.status = 'ADOPTED';
    this.resolutionNumber = res;
    this.adoptedDate = date;
    this.initialResolutionNumber = res;
    this.initialAdoptedDate = date;

    this.amendments = [];
    this.draftAmendment = null;
    this.draftRemovedPrevYearLines = [];
    this.versionHistory = [];

    const lines = typeof this.getAllLines === 'function' ? this.getAllLines() : [];
    for (const line of lines) {
      const adoptedAmount = line.plannedAmount ?? line.budgetedAmount ?? 0;
      line.budgetedAmount = adoptedAmount;
      line.plannedAmount = adoptedAmount;
      line.amendmentsDelta = 0;
    }

    this.recalculateTotals();

    return this.createSnapshot(
      'INITIAL_ADOPTION',
      res,
      date,
      'Uchwalenie budżetu pierwotnego',
      '',
      undefined,
      user || '',
      preservedRemovedPrevYear
    );
  }

  /**
   * Reverts an adopted or amended budget back to draft.
   * Restores initial categories (and draft removed-line overrides) if available, completely clears resolution numbers,
   * adoption dates, amendment drafts, amendments, and the version history.
   */
  revertToDraft(): void {
    const initSnap = this.versionHistory?.find((s) => s.type === 'INITIAL_ADOPTION');
    if (initSnap?.categories && Array.isArray(initSnap.categories) && initSnap.categories.length > 0) {
      this.categories = JSON.parse(JSON.stringify(initSnap.categories));
    }
    this.draftRemovedPrevYearLines = initSnap?.removedPrevYearLines
      ? this.normalizeRemovedPrevYearLines(initSnap.removedPrevYearLines)
      : [];

    this.status = 'DRAFT';
    this.resolutionNumber = '';
    this.adoptedDate = '';
    this.initialResolutionNumber = '';
    this.initialAdoptedDate = '';
    this.versionHistory = [];
    this.amendments = [];
    this.draftAmendment = null;

    const lines = typeof this.getAllLines === 'function' ? this.getAllLines() : [];
    for (const line of lines) {
      line.amendmentsDelta = 0;
      line.plannedAmount = line.budgetedAmount ?? line.plannedAmount ?? 0;
      line.budgetedAmount = line.plannedAmount;
    }

    this.recalculateTotals();
  }

  /**
   * Applies an approved amendment, updates categories and deltas, records a version snapshot,
   * updates status to AMENDED and clears active draft.
   */
  applyAmendment(
    amendment: BudgetAmendment,
    updatedCategories?: DynamicBudgetCategory[],
    user?: string
  ): void {
    if (updatedCategories && Array.isArray(updatedCategories) && updatedCategories.length > 0) {
      const initSnap = this.versionHistory?.find((s) => s.type === 'INITIAL_ADOPTION');
      const baseSource = initSnap?.categories?.length ? initSnap.categories : this.categories;
      const baseMap = this.collectBaseAmountsMap(baseSource);
      this.categories = stripRemovedAmendmentNodes(updatedCategories);
      this.applyBaseAmountsToCategories(this.categories, baseMap);
    } else {
      for (const item of amendment.items || []) {
        const line = this.findLineByCode(item.budgetCode || item.lineCode || '', item.type);
        if (line) {
          const base = Number(line.budgetedAmount ?? line.plannedAmount) || 0;
          line.budgetedAmount = base;
          line.amendmentsDelta = Math.round(((line.amendmentsDelta || 0) + (item.deltaAmount || 0)) * 100) / 100;
          line.plannedAmount = Math.round((base + line.amendmentsDelta) * 100) / 100;
          if (item.newLineName?.pl) line.name.pl = item.newLineName.pl;
          if (item.newLineName?.en) line.name.en = item.newLineName.en;
        }
      }
    }

    // Preserve initial resolution if not already stored
    if (!this.initialResolutionNumber && this.resolutionNumber) {
      this.initialResolutionNumber = this.resolutionNumber;
      this.initialAdoptedDate = this.adoptedDate;
    }

    this.status = 'AMENDED';
    this.amendments = this.amendments || [];
    this.amendments.push(amendment);
    this.draftAmendment = null;
    this.recalculateTotals();

    // The active resolution of the amended budget becomes this latest amendment's resolution
    if (amendment.resolutionNumber) {
      this.resolutionNumber = amendment.resolutionNumber;
      this.adoptedDate = amendment.adoptedDate || amendment.date || this.adoptedDate;
    }

    this.createSnapshot(
      'AMENDMENT',
      amendment.resolutionNumber || '',
      amendment.adoptedDate || amendment.date || '',
      `Zmiana: ${amendment.resolutionNumber || amendment.amendmentNumber}`,
      amendment.description || '',
      amendment.id,
      user
    );
  }

  validate(): string[] {
    const errors: string[] = [];
    if (!this.year || this.year < FISCAL_YEAR_MIN || this.year > FISCAL_YEAR_MAX) {
      errors.push('Invalid fiscal year');
    }

    // Check duplicate line codes within REVENUE and within EXPENSE
    const seenRevenueCodes = new Set<string>();
    const seenExpenseCodes = new Set<string>();
    for (const ln of this.getAllLines()) {
      const code = ln.code.toLowerCase().trim();
      if (!code) {
        errors.push(`Budget line "${ln.name.pl || ln.name.en || ln.id}" must have a non-empty code.`);
      } else if (ln.type === 'REVENUE') {
        if (seenRevenueCodes.has(code)) {
          errors.push(`Duplicate revenue budget line code found: "${code}". Revenue codes must be unique.`);
        } else {
          seenRevenueCodes.add(code);
        }
      } else {
        if (seenExpenseCodes.has(code)) {
          errors.push(`Duplicate expense budget line code found: "${code}". Expense codes must be unique.`);
        } else {
          seenExpenseCodes.add(code);
        }
      }
    }

    // Check out-of-budget codes uniqueness (against other OOB codes and regular budget lines)
    const seenOobCodes = new Set<string>();
    for (const oob of this.outOfBudgetCodes || []) {
      const code = (oob.code || '').toLowerCase().trim();
      if (!code) {
        errors.push(`Out-of-budget code "${oob.name || 'unnamed'}" must have a non-empty code.`);
      } else if (seenOobCodes.has(code)) {
        errors.push(`Duplicate out-of-budget code found: "${code}".`);
      } else if (seenRevenueCodes.has(code) || seenExpenseCodes.has(code)) {
        errors.push(`Out-of-budget code "${code}" conflicts with an existing budget line code.`);
      } else {
        seenOobCodes.add(code);
      }
    }

    return errors;
  }
}

export interface CodeLabelEntry {
  pl: string;
  en: string;
}

/**
 * Builds a case-insensitive map from any finance code (budget line, OOB code,
 * sub-budget event, operational group line, or section) to its bilingual display name.
 */
export function buildCodeLabelMap(params: {
  budget?: AnnualBudget | null;
  meetings?: Array<{
    subBudgetKind?: string;
    code?: string;
    name?: string;
    lines?: Array<{ code?: string; name?: string }>;
  }>;
  sections?: Array<{ sectionCode?: string; sectionName?: string; esnAccountsSectionCode?: string }>;
}): Map<string, CodeLabelEntry> {
  const map = new Map<string, CodeLabelEntry>();
  const setEntry = (code: string | undefined, pl: string | undefined, en?: string | undefined) => {
    const clean = (code || '').trim().toLowerCase();
    const plStr = (pl || en || '').trim();
    const enStr = (en || pl || '').trim();
    if (clean && (plStr || enStr) && !map.has(clean)) {
      map.set(clean, { pl: plStr || enStr, en: enStr || plStr });
    }
  };

  if (params.budget) {
    const walkItems = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined) => {
      for (const it of items || []) {
        if (isBudgetLine(it)) {
          setEntry(it.code, it.name?.pl, it.name?.en);
        } else if (isBudgetGroup(it)) {
          walkItems(it.items);
        }
      }
    };
    for (const cat of params.budget.categories || []) {
      if (cat.revenues?.items) walkItems(cat.revenues.items);
      if (cat.expenses?.items) walkItems(cat.expenses.items);
    }
    for (const oob of params.budget.outOfBudgetCodes || []) {
      const oobName: any = oob.name;
      if (typeof oobName === 'string') {
        setEntry(oob.code, oobName, oobName);
      } else {
        setEntry(oob.code, oobName?.pl, oobName?.en);
      }
    }
  }

  for (const m of params.meetings || []) {
    if (m.subBudgetKind === 'GROUP') {
      for (const ln of m.lines || []) {
        const lineName = (ln.name || '').trim();
        const combined = m.name && lineName ? `${m.name}: ${lineName}` : lineName || m.name || '';
        setEntry(ln.code, combined, combined);
      }
    } else if (m.code) {
      setEntry(m.code, m.name, m.name);
    }
  }

  for (const s of params.sections || []) {
    const label = (s.sectionName || s.esnAccountsSectionCode || s.sectionCode || '').trim();
    setEntry(s.sectionCode, label, label);
  }

  return map;
}

export function resolveCodeLabel(
  codeLabelMap: Map<string, CodeLabelEntry>,
  rawCode: string | undefined,
  lang: 'pl' | 'en' = 'pl'
): string {
  const clean = (rawCode || '').trim();
  if (!clean) return '';
  const hit = codeLabelMap.get(clean.toLowerCase());
  if (!hit) return clean;
  return (lang === 'en' ? hit.en : hit.pl) || hit.pl || hit.en || clean;
}
