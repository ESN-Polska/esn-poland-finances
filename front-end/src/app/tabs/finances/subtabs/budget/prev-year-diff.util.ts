import {
  AnnualBudget,
  BudgetLineItem,
  BudgetLineType,
  CategorySection,
  DynamicBudgetCategory,
  DynamicBudgetGroup,
  RemovedPrevYearLineOverride,
  isBudgetDeltaFavorable,
  isBudgetDeltaUnfavorable,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';

export interface DraftRemovedPrevYearLine {
  key: string;
  type: BudgetLineType;
  prevLine: BudgetLineItem;
  displayLine: BudgetLineItem;
  prevPlanned: number;
  prevActual: number;
  diff: number;
  pct: number | null;
  diffTone: 'favorable' | 'unfavorable' | 'neutral';
  hasCustomOverride: boolean;
  categoryPathPl: string;
  categoryPathEn: string;
  origin: {
    prevCategory: DynamicBudgetCategory;
    secType: BudgetLineType;
    groupChain: DynamicBudgetGroup[];
  };
}

export interface DraftRemovedPrevYearGroup {
  id: string;
  prevGroup: DynamicBudgetGroup;
  secType: BudgetLineType;
  name: { pl: string; en: string };
  description?: { pl?: string; en?: string };
  notes?: string;
  code?: string;
  number?: string;
  removedLines: DraftRemovedPrevYearLine[];
  removedSubgroups: DraftRemovedPrevYearGroup[];
  prevPlanned: number;
  prevActual: number;
  diff: number;
  pct: number | null;
  diffTone: 'favorable' | 'unfavorable' | 'neutral';
  origin: {
    prevCategory: DynamicBudgetCategory;
    secType: BudgetLineType;
    parentGroupChain: DynamicBudgetGroup[];
  };
}

export interface DraftRemovedPrevYearSection {
  secType: BudgetLineType;
  directRemovedLines: DraftRemovedPrevYearLine[];
  removedGroups: DraftRemovedPrevYearGroup[];
  prevPlanned: number;
  prevActual: number;
  diff: number;
  pct: number | null;
  diffTone: 'favorable' | 'unfavorable' | 'neutral';
}

export interface DraftRemovedPrevYearCategory {
  id: string;
  prevCategory: DynamicBudgetCategory;
  name: { pl: string; en: string };
  number?: number;
  revenues?: DraftRemovedPrevYearSection;
  expenses?: DraftRemovedPrevYearSection;
  prevPlannedRevenue: number;
  prevPlannedExpense: number;
  prevActualRevenue: number;
  prevActualExpense: number;
  prevPlannedNet: number;
  prevActualNet: number;
  diff: number;
  pct: number | null;
  diffTone: 'favorable' | 'unfavorable' | 'neutral';
}

export interface ContainerPrevYearExtraMetrics {
  prevPlanned: number;
  prevActual: number;
}

export interface CategoryPrevYearExtraMetrics {
  revPlanned: number;
  revActual: number;
  expPlanned: number;
  expActual: number;
}

export interface PrevYearDiffResult {
  allRemovedLines: DraftRemovedPrevYearLine[];
  removedCount: number;
  removedDirectLinesByContainer: Map<CategorySection | DynamicBudgetGroup, DraftRemovedPrevYearLine[]>;
  removedSubgroupsByContainer: Map<CategorySection | DynamicBudgetGroup, DraftRemovedPrevYearGroup[]>;
  directExtraMetricsByContainer: Map<CategorySection | DynamicBudgetGroup, ContainerPrevYearExtraMetrics>;
  removedCategories: DraftRemovedPrevYearCategory[];
  extraMetricsByCategory: Map<DynamicBudgetCategory, CategoryPrevYearExtraMetrics>;
}

export function normalizePrevYearLineKey(code: string | undefined | null, type?: BudgetLineType): string {
  const normCode = String(code || '').toLowerCase().trim();
  const normType: BudgetLineType = type === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
  return `${normType}:${normCode}`;
}

function normalizeLabel(v: string | undefined | null): string {
  return String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function namesMatch(
  a: { pl?: string; en?: string } | undefined | null,
  b: { pl?: string; en?: string } | undefined | null
): boolean {
  const aPl = normalizeLabel(a?.pl);
  const aEn = normalizeLabel(a?.en);
  const bPl = normalizeLabel(b?.pl);
  const bEn = normalizeLabel(b?.en);
  if (aPl && bPl && aPl === bPl) return true;
  if (aEn && bEn && aEn === bEn) return true;
  return false;
}

function collectDescendantLineKeys(
  items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
  defaultType: BudgetLineType,
  out: Set<string>
): void {
  for (const item of items || []) {
    if (isBudgetLine(item)) {
      if (item.code) {
        out.add(normalizePrevYearLineKey(item.code, item.type || defaultType));
      }
    } else if (isBudgetGroup(item)) {
      collectDescendantLineKeys(item.items, defaultType, out);
    }
  }
}

function collectCategoryLineKeys(cat: DynamicBudgetCategory): Set<string> {
  const keys = new Set<string>();
  if (cat.revenues && cat.revenues.enabled !== false) {
    collectDescendantLineKeys(cat.revenues.items, 'REVENUE', keys);
  }
  if (cat.expenses && cat.expenses.enabled !== false) {
    collectDescendantLineKeys(cat.expenses.items, 'EXPENSE', keys);
  }
  return keys;
}

function countIntersection(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const k of a) {
    if (b.has(k)) count++;
  }
  return count;
}

function computeRemovedPct(prevPlanned: number, diff: number): number | null {
  if (prevPlanned !== 0) {
    return Math.round((diff / Math.abs(prevPlanned)) * 1000) / 10;
  }
  return Math.abs(diff) < 0.005 ? 0 : null;
}

function computeDiffTone(diff: number, lineType: BudgetLineType): 'favorable' | 'unfavorable' | 'neutral' {
  if (isBudgetDeltaFavorable(diff, lineType)) return 'favorable';
  if (isBudgetDeltaUnfavorable(diff, lineType)) return 'unfavorable';
  return 'neutral';
}

function matchPrevCategoriesToCurrent(
  prevCats: DynamicBudgetCategory[],
  currCats: DynamicBudgetCategory[]
): Map<DynamicBudgetCategory, DynamicBudgetCategory> {
  const result = new Map<DynamicBudgetCategory, DynamicBudgetCategory>();
  const usedCurr = new Set<DynamicBudgetCategory>();
  const currKeySets = new Map<DynamicBudgetCategory, Set<string>>();
  for (const cc of currCats) {
    currKeySets.set(cc, collectCategoryLineKeys(cc));
  }

  // Pass 1: Match by exact normalized PL/EN name, breaking ties by shared active codes then same id
  for (const pc of prevCats) {
    const pKeys = collectCategoryLineKeys(pc);
    let bestCurr: DynamicBudgetCategory | null = null;
    let bestScore = -1;
    for (const cc of currCats) {
      if (usedCurr.has(cc)) continue;
      if (!namesMatch(pc.name, cc.name)) continue;
      const overlap = countIntersection(pKeys, currKeySets.get(cc)!);
      const idBonus = pc.id && cc.id && pc.id === cc.id ? 0.5 : 0;
      const score = overlap + idBonus;
      if (score > bestScore) {
        bestScore = score;
        bestCurr = cc;
      }
    }
    if (bestCurr) {
      result.set(pc, bestCurr);
      usedCurr.add(bestCurr);
    }
  }

  // Pass 2: Fallback by shared active line codes (handles renamed categories)
  for (const pc of prevCats) {
    if (result.has(pc)) continue;
    const pKeys = collectCategoryLineKeys(pc);
    if (pKeys.size === 0) continue;
    let bestCurr: DynamicBudgetCategory | null = null;
    let bestOverlap = 0;
    for (const cc of currCats) {
      if (usedCurr.has(cc)) continue;
      const overlap = countIntersection(pKeys, currKeySets.get(cc)!);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestCurr = cc;
      }
    }
    if (bestCurr) {
      result.set(pc, bestCurr);
      usedCurr.add(bestCurr);
    }
  }

  return result;
}

function matchPrevGroupInItems(
  prevGroup: DynamicBudgetGroup,
  currItems: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
  secType: BudgetLineType,
  usedGroups: Set<DynamicBudgetGroup>
): DynamicBudgetGroup | null {
  const candidates = (currItems || []).filter(
    (it): it is DynamicBudgetGroup => isBudgetGroup(it) && !usedGroups.has(it)
  );
  if (candidates.length === 0) return null;

  const pKeys = new Set<string>();
  collectDescendantLineKeys(prevGroup.items, secType, pKeys);

  // 1. Exact non-empty code match
  const prevCode = normalizeLabel(prevGroup.code);
  if (prevCode) {
    const byCode = candidates.find((c) => normalizeLabel(c.code) === prevCode);
    if (byCode) {
      usedGroups.add(byCode);
      return byCode;
    }
  }

  // 2. Normalized name match (breaking ties by shared descendant line keys)
  let bestByName: DynamicBudgetGroup | null = null;
  let bestNameScore = -1;
  for (const c of candidates) {
    if (!namesMatch(prevGroup.name, c.name)) continue;
    const cKeys = new Set<string>();
    collectDescendantLineKeys(c.items, secType, cKeys);
    const overlap = countIntersection(pKeys, cKeys);
    const idBonus = prevGroup.id && c.id && prevGroup.id === c.id ? 0.5 : 0;
    const score = overlap + idBonus;
    if (score > bestNameScore) {
      bestNameScore = score;
      bestByName = c;
    }
  }
  if (bestByName) {
    usedGroups.add(bestByName);
    return bestByName;
  }

  // 3. Shared descendant line codes (handles renamed groups)
  if (pKeys.size > 0) {
    let bestByOverlap: DynamicBudgetGroup | null = null;
    let bestOverlap = 0;
    for (const c of candidates) {
      const cKeys = new Set<string>();
      collectDescendantLineKeys(c.items, secType, cKeys);
      const overlap = countIntersection(pKeys, cKeys);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestByOverlap = c;
      }
    }
    if (bestByOverlap) {
      usedGroups.add(bestByOverlap);
      return bestByOverlap;
    }
  }

  return null;
}

function buildDisplayLine(
  prevLine: BudgetLineItem,
  lineType: BudgetLineType,
  override: RemovedPrevYearLineOverride | undefined
): BudgetLineItem {
  const description = override
    ? {
        pl: override.description?.pl || '',
        en: override.description?.en || ''
      }
    : {
        pl: prevLine.description?.pl || '',
        en: prevLine.description?.en || ''
      };

  return {
    id: prevLine.id,
    number: prevLine.number,
    code: prevLine.code,
    name: {
      pl: prevLine.name?.pl || '',
      en: prevLine.name?.en || ''
    },
    description,
    type: lineType,
    budgetedAmount: 0,
    plannedAmount: 0,
    actualAmount: 0,
    variance: 0,
    executionPercentage: 0,
    amendmentsDelta: 0,
    notes: override?.notes || '',
    displayOrder: prevLine.displayOrder ?? 0,
    isActive: false,
    markedForRemoval: true
  };
}

export function computePrevYearRemovedDiff(
  currentCategories: DynamicBudgetCategory[] | undefined | null,
  previousYearBudget: AnnualBudget | null | undefined,
  removedOverrides?: RemovedPrevYearLineOverride[] | null
): PrevYearDiffResult {
  const result: PrevYearDiffResult = {
    allRemovedLines: [],
    removedCount: 0,
    removedDirectLinesByContainer: new Map(),
    removedSubgroupsByContainer: new Map(),
    directExtraMetricsByContainer: new Map(),
    removedCategories: [],
    extraMetricsByCategory: new Map()
  };

  if (!previousYearBudget?.categories?.length) {
    return result;
  }

  const currCats = currentCategories || [];
  const currLineKeys = new Set<string>();
  for (const cat of currCats) {
    if (cat.revenues && cat.revenues.enabled !== false) {
      collectDescendantLineKeys(cat.revenues.items, 'REVENUE', currLineKeys);
    }
    if (cat.expenses && cat.expenses.enabled !== false) {
      collectDescendantLineKeys(cat.expenses.items, 'EXPENSE', currLineKeys);
    }
  }

  const overrideMap = new Map<string, RemovedPrevYearLineOverride>();
  for (const ov of removedOverrides || []) {
    if (!ov?.code) continue;
    overrideMap.set(normalizePrevYearLineKey(ov.code, ov.type), ov);
  }

  const addDirectExtra = (container: CategorySection | DynamicBudgetGroup, planned: number, actual: number) => {
    const existing = result.directExtraMetricsByContainer.get(container) || { prevPlanned: 0, prevActual: 0 };
    existing.prevPlanned = Math.round((existing.prevPlanned + planned) * 100) / 100;
    existing.prevActual = Math.round((existing.prevActual + actual) * 100) / 100;
    result.directExtraMetricsByContainer.set(container, existing);
  };

  const buildRemovedLine = (
    item: BudgetLineItem,
    secType: BudgetLineType,
    prevCategory: DynamicBudgetCategory,
    groupChain: DynamicBudgetGroup[],
    catPathPl: string,
    catPathEn: string
  ): DraftRemovedPrevYearLine => {
    const lineType: BudgetLineType = item.type || secType;
    const key = normalizePrevYearLineKey(item.code, lineType);
    const override = overrideMap.get(key);
    const prevPlanned = Number(item.plannedAmount ?? item.budgetedAmount) || 0;
    const prevActual = Number(item.actualAmount) || 0;
    const diff = Math.round(-prevPlanned * 100) / 100;
    const entry: DraftRemovedPrevYearLine = {
      key,
      type: lineType,
      prevLine: item,
      displayLine: buildDisplayLine(item, lineType, override),
      prevPlanned,
      prevActual,
      diff,
      pct: computeRemovedPct(prevPlanned, diff),
      diffTone: computeDiffTone(diff, lineType),
      hasCustomOverride: Boolean(override),
      categoryPathPl: catPathPl,
      categoryPathEn: catPathEn,
      origin: {
        prevCategory,
        secType,
        groupChain: [...groupChain]
      }
    };
    result.allRemovedLines.push(entry);
    result.removedCount++;
    return entry;
  };

  /**
   * Builds a virtual removed group tree when a previous-year group has no match in currItems.
   * Returns null when all of its descendant lines still exist elsewhere in currentCategories.
   */
  const buildVirtualRemovedGroup = (
    prevGroup: DynamicBudgetGroup,
    secType: BudgetLineType,
    prevCategory: DynamicBudgetCategory,
    parentGroupChain: DynamicBudgetGroup[],
    pathPl: string,
    pathEn: string
  ): DraftRemovedPrevYearGroup | null => {
    const grpPl = prevGroup.name?.pl || prevGroup.name?.en || prevGroup.code || '';
    const grpEn = prevGroup.name?.en || prevGroup.name?.pl || prevGroup.code || '';
    const nextPathPl = `${pathPl} > ${grpPl}`;
    const nextPathEn = `${pathEn} > ${grpEn}`;
    const chainWithSelf = [...parentGroupChain, prevGroup];

    const removedLines: DraftRemovedPrevYearLine[] = [];
    const removedSubgroups: DraftRemovedPrevYearGroup[] = [];
    let prevPlanned = 0;
    let prevActual = 0;

    for (const child of prevGroup.items || []) {
      if (isBudgetLine(child)) {
        const lineType = child.type || secType;
        if (!child.code) continue;
        const key = normalizePrevYearLineKey(child.code, lineType);
        if (currLineKeys.has(key)) continue;
        const entry = buildRemovedLine(child, secType, prevCategory, chainWithSelf, nextPathPl, nextPathEn);
        removedLines.push(entry);
        prevPlanned += entry.prevPlanned;
        prevActual += entry.prevActual;
      } else if (isBudgetGroup(child)) {
        const sub = buildVirtualRemovedGroup(child, secType, prevCategory, chainWithSelf, nextPathPl, nextPathEn);
        if (sub) {
          removedSubgroups.push(sub);
          prevPlanned += sub.prevPlanned;
          prevActual += sub.prevActual;
        }
      }
    }

    if (removedLines.length === 0 && removedSubgroups.length === 0) {
      return null;
    }

    prevPlanned = Math.round(prevPlanned * 100) / 100;
    prevActual = Math.round(prevActual * 100) / 100;
    const diff = Math.round(-prevPlanned * 100) / 100;

    return {
      id: prevGroup.id || `removed_grp_${prevCategory.id || prevCategory.number}_${prevGroup.number || grpPl}`,
      prevGroup,
      secType,
      name: { pl: prevGroup.name?.pl || '', en: prevGroup.name?.en || '' },
      description: prevGroup.description,
      notes: prevGroup.notes,
      code: prevGroup.code,
      number: prevGroup.number,
      removedLines,
      removedSubgroups,
      prevPlanned,
      prevActual,
      diff,
      pct: computeRemovedPct(prevPlanned, diff),
      diffTone: computeDiffTone(diff, secType),
      origin: {
        prevCategory,
        secType,
        parentGroupChain: [...parentGroupChain]
      }
    };
  };

  /**
   * Walks previous-year items against a matched current container (CategorySection or DynamicBudgetGroup).
   * Returns total removed prevPlanned and prevActual inside that subtree (for category rollup).
   */
  const walkMatchedContainer = (
    prevItems: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    currContainer: CategorySection | DynamicBudgetGroup,
    secType: BudgetLineType,
    prevCategory: DynamicBudgetCategory,
    groupChain: DynamicBudgetGroup[],
    pathPl: string,
    pathEn: string
  ): ContainerPrevYearExtraMetrics => {
    const usedCurrGroups = new Set<DynamicBudgetGroup>();
    const directLines: DraftRemovedPrevYearLine[] = [];
    const removedGroups: DraftRemovedPrevYearGroup[] = [];
    let subtreePlanned = 0;
    let subtreeActual = 0;

    for (const item of prevItems || []) {
      if (isBudgetLine(item)) {
        const lineType = item.type || secType;
        if (!item.code) continue;
        const key = normalizePrevYearLineKey(item.code, lineType);
        if (currLineKeys.has(key)) continue;

        const entry = buildRemovedLine(item, secType, prevCategory, groupChain, pathPl, pathEn);
        directLines.push(entry);
        addDirectExtra(currContainer, entry.prevPlanned, entry.prevActual);
        subtreePlanned += entry.prevPlanned;
        subtreeActual += entry.prevActual;
      } else if (isBudgetGroup(item)) {
        const matchedCurrGroup = matchPrevGroupInItems(item, currContainer.items, secType, usedCurrGroups);
        if (matchedCurrGroup) {
          const grpPl = item.name?.pl || item.name?.en || item.code || '';
          const grpEn = item.name?.en || item.name?.pl || item.code || '';
          const childMetrics = walkMatchedContainer(
            item.items,
            matchedCurrGroup,
            secType,
            prevCategory,
            [...groupChain, item],
            `${pathPl} > ${grpPl}`,
            `${pathEn} > ${grpEn}`
          );
          subtreePlanned += childMetrics.prevPlanned;
          subtreeActual += childMetrics.prevActual;
        } else {
          const virtualGrp = buildVirtualRemovedGroup(item, secType, prevCategory, groupChain, pathPl, pathEn);
          if (virtualGrp) {
            removedGroups.push(virtualGrp);
            addDirectExtra(currContainer, virtualGrp.prevPlanned, virtualGrp.prevActual);
            subtreePlanned += virtualGrp.prevPlanned;
            subtreeActual += virtualGrp.prevActual;
          }
        }
      }
    }

    if (directLines.length > 0) {
      result.removedDirectLinesByContainer.set(currContainer, directLines);
    }
    if (removedGroups.length > 0) {
      result.removedSubgroupsByContainer.set(currContainer, removedGroups);
    }

    return {
      prevPlanned: Math.round(subtreePlanned * 100) / 100,
      prevActual: Math.round(subtreeActual * 100) / 100
    };
  };

  const buildVirtualRemovedSection = (
    prevItems: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
    secType: BudgetLineType,
    prevCategory: DynamicBudgetCategory,
    pathPl: string,
    pathEn: string
  ): DraftRemovedPrevYearSection | undefined => {
    const directRemovedLines: DraftRemovedPrevYearLine[] = [];
    const removedGroups: DraftRemovedPrevYearGroup[] = [];
    let prevPlanned = 0;
    let prevActual = 0;

    for (const item of prevItems || []) {
      if (isBudgetLine(item)) {
        const lineType = item.type || secType;
        if (!item.code) continue;
        const key = normalizePrevYearLineKey(item.code, lineType);
        if (currLineKeys.has(key)) continue;
        const entry = buildRemovedLine(item, secType, prevCategory, [], pathPl, pathEn);
        directRemovedLines.push(entry);
        prevPlanned += entry.prevPlanned;
        prevActual += entry.prevActual;
      } else if (isBudgetGroup(item)) {
        const vGrp = buildVirtualRemovedGroup(item, secType, prevCategory, [], pathPl, pathEn);
        if (vGrp) {
          removedGroups.push(vGrp);
          prevPlanned += vGrp.prevPlanned;
          prevActual += vGrp.prevActual;
        }
      }
    }

    if (directRemovedLines.length === 0 && removedGroups.length === 0) {
      return undefined;
    }

    prevPlanned = Math.round(prevPlanned * 100) / 100;
    prevActual = Math.round(prevActual * 100) / 100;
    const diff = Math.round(-prevPlanned * 100) / 100;

    return {
      secType,
      directRemovedLines,
      removedGroups,
      prevPlanned,
      prevActual,
      diff,
      pct: computeRemovedPct(prevPlanned, diff),
      diffTone: computeDiffTone(diff, secType)
    };
  };

  const prevCats = previousYearBudget.categories || [];
  const catMatches = matchPrevCategoriesToCurrent(prevCats, currCats);

  for (const prevCat of prevCats) {
    const catPl = prevCat.name?.pl || prevCat.name?.en || `Kategoria ${prevCat.number || ''}`;
    const catEn = prevCat.name?.en || prevCat.name?.pl || `Category ${prevCat.number || ''}`;
    const matchedCurrCat = catMatches.get(prevCat);

    if (matchedCurrCat) {
      let revMetrics: ContainerPrevYearExtraMetrics = { prevPlanned: 0, prevActual: 0 };
      let expMetrics: ContainerPrevYearExtraMetrics = { prevPlanned: 0, prevActual: 0 };

      if (prevCat.revenues && prevCat.revenues.enabled !== false) {
        if (!matchedCurrCat.revenues) {
          // Revenues section itself was disabled/removed inside existing category -> track under category extra & virtual section if needed
          const vRev = buildVirtualRemovedSection(
            prevCat.revenues.items,
            'REVENUE',
            prevCat,
            `${catPl} > Przychody`,
            `${catEn} > Revenues`
          );
          if (vRev) {
            revMetrics = { prevPlanned: vRev.prevPlanned, prevActual: vRev.prevActual };
            // Create synthetic removed category fragment so orphaned section isn't lost if section is missing
            const existingRemovedCat = result.removedCategories.find((rc) => rc.prevCategory === prevCat);
            if (existingRemovedCat) {
              existingRemovedCat.revenues = vRev;
            } else {
              result.removedCategories.push({
                id: `removed_cat_sec_${prevCat.id || prevCat.number || catPl}`,
                prevCategory: prevCat,
                name: { pl: prevCat.name?.pl || '', en: prevCat.name?.en || '' },
                number: prevCat.number,
                revenues: vRev,
                prevPlannedRevenue: vRev.prevPlanned,
                prevPlannedExpense: 0,
                prevActualRevenue: vRev.prevActual,
                prevActualExpense: 0,
                prevPlannedNet: vRev.prevPlanned,
                prevActualNet: vRev.prevActual,
                diff: -vRev.prevPlanned,
                pct: computeRemovedPct(vRev.prevPlanned, -vRev.prevPlanned),
                diffTone: computeDiffTone(-vRev.prevPlanned, 'REVENUE')
              });
            }
          }
        } else {
          revMetrics = walkMatchedContainer(
            prevCat.revenues.items,
            matchedCurrCat.revenues,
            'REVENUE',
            prevCat,
            [],
            `${catPl} > Przychody`,
            `${catEn} > Revenues`
          );
        }
      }

      if (prevCat.expenses && prevCat.expenses.enabled !== false) {
        if (!matchedCurrCat.expenses) {
          const vExp = buildVirtualRemovedSection(
            prevCat.expenses.items,
            'EXPENSE',
            prevCat,
            `${catPl} > Koszty`,
            `${catEn} > Expenses`
          );
          if (vExp) {
            expMetrics = { prevPlanned: vExp.prevPlanned, prevActual: vExp.prevActual };
            const existingRemovedCat = result.removedCategories.find((rc) => rc.prevCategory === prevCat);
            if (existingRemovedCat) {
              existingRemovedCat.expenses = vExp;
              existingRemovedCat.prevPlannedExpense = vExp.prevPlanned;
              existingRemovedCat.prevActualExpense = vExp.prevActual;
              existingRemovedCat.prevPlannedNet = Math.round((existingRemovedCat.prevPlannedRevenue - vExp.prevPlanned) * 100) / 100;
              existingRemovedCat.prevActualNet = Math.round((existingRemovedCat.prevActualRevenue - vExp.prevActual) * 100) / 100;
              existingRemovedCat.diff = Math.round(-existingRemovedCat.prevPlannedNet * 100) / 100;
              existingRemovedCat.pct = computeRemovedPct(existingRemovedCat.prevPlannedNet, existingRemovedCat.diff);
              existingRemovedCat.diffTone = computeDiffTone(existingRemovedCat.diff, 'REVENUE');
            } else {
              result.removedCategories.push({
                id: `removed_cat_sec_${prevCat.id || prevCat.number || catPl}`,
                prevCategory: prevCat,
                name: { pl: prevCat.name?.pl || '', en: prevCat.name?.en || '' },
                number: prevCat.number,
                expenses: vExp,
                prevPlannedRevenue: 0,
                prevPlannedExpense: vExp.prevPlanned,
                prevActualRevenue: 0,
                prevActualExpense: vExp.prevActual,
                prevPlannedNet: -vExp.prevPlanned,
                prevActualNet: -vExp.prevActual,
                diff: vExp.prevPlanned,
                pct: computeRemovedPct(-vExp.prevPlanned, vExp.prevPlanned),
                diffTone: computeDiffTone(vExp.prevPlanned, 'REVENUE')
              });
            }
          }
        } else {
          expMetrics = walkMatchedContainer(
            prevCat.expenses.items,
            matchedCurrCat.expenses,
            'EXPENSE',
            prevCat,
            [],
            `${catPl} > Koszty`,
            `${catEn} > Expenses`
          );
        }
      }

      if (revMetrics.prevPlanned || revMetrics.prevActual || expMetrics.prevPlanned || expMetrics.prevActual) {
        result.extraMetricsByCategory.set(matchedCurrCat, {
          revPlanned: revMetrics.prevPlanned,
          revActual: revMetrics.prevActual,
          expPlanned: expMetrics.prevPlanned,
          expActual: expMetrics.prevActual
        });
      }
    } else {
      const vRev =
        prevCat.revenues && prevCat.revenues.enabled !== false
          ? buildVirtualRemovedSection(
              prevCat.revenues.items,
              'REVENUE',
              prevCat,
              `${catPl} > Przychody`,
              `${catEn} > Revenues`
            )
          : undefined;
      const vExp =
        prevCat.expenses && prevCat.expenses.enabled !== false
          ? buildVirtualRemovedSection(
              prevCat.expenses.items,
              'EXPENSE',
              prevCat,
              `${catPl} > Koszty`,
              `${catEn} > Expenses`
            )
          : undefined;

      if (vRev || vExp) {
        const revPlan = vRev?.prevPlanned || 0;
        const expPlan = vExp?.prevPlanned || 0;
        const revAct = vRev?.prevActual || 0;
        const expAct = vExp?.prevActual || 0;
        const netPlan = Math.round((revPlan - expPlan) * 100) / 100;
        const netAct = Math.round((revAct - expAct) * 100) / 100;
        const diff = Math.round(-netPlan * 100) / 100;

        result.removedCategories.push({
          id: prevCat.id || `removed_cat_${prevCat.number || catPl}`,
          prevCategory: prevCat,
          name: { pl: prevCat.name?.pl || '', en: prevCat.name?.en || '' },
          number: prevCat.number,
          revenues: vRev,
          expenses: vExp,
          prevPlannedRevenue: revPlan,
          prevPlannedExpense: expPlan,
          prevActualRevenue: revAct,
          prevActualExpense: expAct,
          prevPlannedNet: netPlan,
          prevActualNet: netAct,
          diff,
          pct: computeRemovedPct(netPlan, diff),
          diffTone: computeDiffTone(diff, 'REVENUE')
        });
      }
    }
  }

  return result;
}

function makeFreshId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

function ensureTargetCategory(
  budget: AnnualBudget,
  prevCategory: DynamicBudgetCategory
): DynamicBudgetCategory {
  if (!Array.isArray(budget.categories)) {
    budget.categories = [];
  }
  const matches = matchPrevCategoriesToCurrent([prevCategory], budget.categories);
  const existing = matches.get(prevCategory);
  if (existing) return existing;

  const newCat: DynamicBudgetCategory = {
    id: makeFreshId('cat'),
    number: budget.categories.length + 1,
    name: { pl: prevCategory.name?.pl || '', en: prevCategory.name?.en || '' },
    displayOrder: prevCategory.displayOrder ?? budget.categories.length,
    categoryResultExplanation: {
      pl: prevCategory.categoryResultExplanation?.pl || '',
      en: prevCategory.categoryResultExplanation?.en || ''
    },
    revenues: prevCategory.revenues
      ? { enabled: prevCategory.revenues.enabled !== false, type: 'REVENUE', items: [] }
      : undefined,
    expenses: prevCategory.expenses
      ? { enabled: prevCategory.expenses.enabled !== false, type: 'EXPENSE', items: [] }
      : undefined
  };
  budget.categories.push(newCat);
  return newCat;
}

function ensureTargetSection(
  category: DynamicBudgetCategory,
  secType: BudgetLineType
): CategorySection {
  if (secType === 'REVENUE') {
    if (!category.revenues) {
      category.revenues = { enabled: true, type: 'REVENUE', items: [] };
    }
    category.revenues.enabled = true;
    if (!Array.isArray(category.revenues.items)) category.revenues.items = [];
    return category.revenues;
  }
  if (!category.expenses) {
    category.expenses = { enabled: true, type: 'EXPENSE', items: [] };
  }
  category.expenses.enabled = true;
  if (!Array.isArray(category.expenses.items)) category.expenses.items = [];
  return category.expenses;
}

function cloneFreshLineFromPrev(
  prevLine: BudgetLineItem,
  secType: BudgetLineType,
  override?: RemovedPrevYearLineOverride
): BudgetLineItem {
  const amount = Number(prevLine.plannedAmount ?? prevLine.budgetedAmount) || 0;
  const lineType: BudgetLineType = prevLine.type || secType;
  return {
    id: makeFreshId('line'),
    code: prevLine.code || '',
    name: { pl: prevLine.name?.pl || '', en: prevLine.name?.en || '' },
    description: override
      ? { pl: override.description?.pl || '', en: override.description?.en || '' }
      : { pl: prevLine.description?.pl || '', en: prevLine.description?.en || '' },
    type: lineType,
    budgetedAmount: amount,
    plannedAmount: amount,
    actualAmount: 0,
    variance: amount,
    executionPercentage: 0,
    amendmentsDelta: 0,
    notes: override?.notes || '',
    displayOrder: prevLine.displayOrder ?? 0,
    isActive: prevLine.isActive !== false
  };
}

function consumeOverride(
  budget: AnnualBudget,
  code: string,
  type: BudgetLineType
): RemovedPrevYearLineOverride | undefined {
  if (!Array.isArray(budget.draftRemovedPrevYearLines) || budget.draftRemovedPrevYearLines.length === 0) {
    return undefined;
  }
  const targetKey = normalizePrevYearLineKey(code, type);
  let found: RemovedPrevYearLineOverride | undefined;
  budget.draftRemovedPrevYearLines = budget.draftRemovedPrevYearLines.filter((ov) => {
    if (normalizePrevYearLineKey(ov.code, ov.type) === targetKey) {
      found = ov;
      return false;
    }
    return true;
  });
  return found;
}

function insertByDisplayOrder(
  items: (DynamicBudgetGroup | BudgetLineItem)[],
  node: DynamicBudgetGroup | BudgetLineItem
): void {
  const order = node.displayOrder ?? items.length;
  const idx = items.findIndex((it) => (it.displayOrder ?? items.length) > order);
  if (idx === -1) {
    items.push(node);
  } else {
    items.splice(idx, 0, node);
  }
}

function ensureGroupChain(
  section: CategorySection,
  groupChain: DynamicBudgetGroup[],
  secType: BudgetLineType
): CategorySection | DynamicBudgetGroup {
  let currentContainer: CategorySection | DynamicBudgetGroup = section;
  for (const prevGrp of groupChain) {
    const used = new Set<DynamicBudgetGroup>();
    const existing = matchPrevGroupInItems(prevGrp, currentContainer.items, secType, used);
    if (existing) {
      if (!Array.isArray(existing.items)) existing.items = [];
      currentContainer = existing;
    } else {
      const created: DynamicBudgetGroup = {
        id: makeFreshId('grp'),
        code: prevGrp.code || '',
        name: { pl: prevGrp.name?.pl || '', en: prevGrp.name?.en || '' },
        description: {
          pl: prevGrp.description?.pl || '',
          en: prevGrp.description?.en || ''
        },
        notes: '',
        displayOrder: prevGrp.displayOrder ?? (currentContainer.items?.length || 0),
        items: []
      };
      insertByDisplayOrder(currentContainer.items, created);
      currentContainer = created;
    }
  }
  return currentContainer;
}

export function restoreRemovedPrevYearLineIntoBudget(
  budget: AnnualBudget,
  entry: DraftRemovedPrevYearLine
): boolean {
  const existing = budget.findLineByCode(entry.prevLine.code, entry.type);
  if (existing) return false;

  const targetCat = ensureTargetCategory(budget, entry.origin.prevCategory);
  const targetSec = ensureTargetSection(targetCat, entry.origin.secType);
  const targetContainer = ensureGroupChain(targetSec, entry.origin.groupChain, entry.origin.secType);
  const override = consumeOverride(budget, entry.prevLine.code, entry.type);
  const restoredLine = cloneFreshLineFromPrev(entry.prevLine, entry.type, override);
  insertByDisplayOrder(targetContainer.items, restoredLine);
  budget.recalculateTotals();
  return true;
}

function cloneVirtualGroupContents(
  budget: AnnualBudget,
  vGroup: DraftRemovedPrevYearGroup,
  targetGroup: DynamicBudgetGroup
): number {
  let restoredCount = 0;
  for (const lineEntry of vGroup.removedLines) {
    if (!lineEntry.prevLine.code || budget.findLineByCode(lineEntry.prevLine.code, lineEntry.type)) {
      continue;
    }
    const override = consumeOverride(budget, lineEntry.prevLine.code, lineEntry.type);
    const cloned = cloneFreshLineFromPrev(lineEntry.prevLine, lineEntry.type, override);
    insertByDisplayOrder(targetGroup.items, cloned);
    restoredCount++;
  }
  for (const sub of vGroup.removedSubgroups) {
    const used = new Set<DynamicBudgetGroup>();
    let subTarget = matchPrevGroupInItems(sub.prevGroup, targetGroup.items, sub.secType, used);
    if (!subTarget) {
      subTarget = {
        id: makeFreshId('grp'),
        code: sub.prevGroup.code || '',
        name: { pl: sub.prevGroup.name?.pl || '', en: sub.prevGroup.name?.en || '' },
        description: {
          pl: sub.prevGroup.description?.pl || '',
          en: sub.prevGroup.description?.en || ''
        },
        notes: '',
        displayOrder: sub.prevGroup.displayOrder ?? targetGroup.items.length,
        items: []
      };
      insertByDisplayOrder(targetGroup.items, subTarget);
    }
    restoredCount += cloneVirtualGroupContents(budget, sub, subTarget);
  }
  return restoredCount;
}

export function restoreRemovedPrevYearGroupIntoBudget(
  budget: AnnualBudget,
  removedGroup: DraftRemovedPrevYearGroup
): number {
  const targetCat = ensureTargetCategory(budget, removedGroup.origin.prevCategory);
  const targetSec = ensureTargetSection(targetCat, removedGroup.origin.secType);
  const parentContainer = ensureGroupChain(
    targetSec,
    removedGroup.origin.parentGroupChain,
    removedGroup.origin.secType
  );

  const used = new Set<DynamicBudgetGroup>();
  let targetGroup = matchPrevGroupInItems(
    removedGroup.prevGroup,
    parentContainer.items,
    removedGroup.secType,
    used
  );
  if (!targetGroup) {
    targetGroup = {
      id: makeFreshId('grp'),
      code: removedGroup.prevGroup.code || '',
      name: {
        pl: removedGroup.prevGroup.name?.pl || '',
        en: removedGroup.prevGroup.name?.en || ''
      },
      description: {
        pl: removedGroup.prevGroup.description?.pl || '',
        en: removedGroup.prevGroup.description?.en || ''
      },
      notes: '',
      displayOrder: removedGroup.prevGroup.displayOrder ?? parentContainer.items.length,
      items: []
    };
    insertByDisplayOrder(parentContainer.items, targetGroup);
  }

  const count = cloneVirtualGroupContents(budget, removedGroup, targetGroup);
  budget.recalculateTotals();
  return count;
}

export function restoreRemovedPrevYearCategoryIntoBudget(
  budget: AnnualBudget,
  removedCategory: DraftRemovedPrevYearCategory
): number {
  const targetCat = ensureTargetCategory(budget, removedCategory.prevCategory);
  let restoredCount = 0;

  const restoreSection = (vSec: DraftRemovedPrevYearSection | undefined) => {
    if (!vSec) return;
    const sec = ensureTargetSection(targetCat, vSec.secType);
    for (const lineEntry of vSec.directRemovedLines) {
      if (!lineEntry.prevLine.code || budget.findLineByCode(lineEntry.prevLine.code, lineEntry.type)) {
        continue;
      }
      const override = consumeOverride(budget, lineEntry.prevLine.code, lineEntry.type);
      insertByDisplayOrder(sec.items, cloneFreshLineFromPrev(lineEntry.prevLine, lineEntry.type, override));
      restoredCount++;
    }
    for (const vGrp of vSec.removedGroups) {
      const used = new Set<DynamicBudgetGroup>();
      let targetGroup = matchPrevGroupInItems(vGrp.prevGroup, sec.items, vGrp.secType, used);
      if (!targetGroup) {
        targetGroup = {
          id: makeFreshId('grp'),
          code: vGrp.prevGroup.code || '',
          name: { pl: vGrp.prevGroup.name?.pl || '', en: vGrp.prevGroup.name?.en || '' },
          description: {
            pl: vGrp.prevGroup.description?.pl || '',
            en: vGrp.prevGroup.description?.en || ''
          },
          notes: '',
          displayOrder: vGrp.prevGroup.displayOrder ?? sec.items.length,
          items: []
        };
        insertByDisplayOrder(sec.items, targetGroup);
      }
      restoredCount += cloneVirtualGroupContents(budget, vGrp, targetGroup);
    }
  };

  restoreSection(removedCategory.revenues);
  restoreSection(removedCategory.expenses);
  budget.recalculateTotals();
  return restoredCount;
}
