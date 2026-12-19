import { DynamoDB } from 'idea-aws';
import {
  AnnualBudget,
  BudgetLineItem,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '../models/annual-budget.model';
import { Configurations } from '../models/configurations.model';
import {
  MeetingRecord,
  SectionProfileRecord,
  SectionSubAccount,
  computeSectionOverdueSummary
} from '../models/subledgers.model';
import { getWarsawTodayIso } from './nbpExchangeRate';
import { applyLiveBudgetExecution, applyLiveSubBudgetsExecution, BudgetExecutionTables } from './budgetExecution';
import { loadAndComputeSectionsAcrossYears } from './sectionExecution';
import { querySubledgersByType } from '../utils/ddbHelpers';

export const BUDGET_EXECUTION_CACHE_TYPE = 'budget_exec_cache';
export const MEETINGS_EXECUTION_CACHE_TYPE = 'meetings_exec_cache';
export const SECTIONS_EXECUTION_CACHE_TYPE = 'sections_exec_cache';

export function isExecutionCacheSubledgerType(type?: string): boolean {
  return (
    type === BUDGET_EXECUTION_CACHE_TYPE ||
    type === MEETINGS_EXECUTION_CACHE_TYPE ||
    type === SECTIONS_EXECUTION_CACHE_TYPE
  );
}

export interface BudgetExecutionSnapshot {
  actualByTypedKey: Record<string, number>;
  oobNetByCode: Record<string, number>;
  draftActualByTypedKey?: Record<string, number>;
  draftUpdatedAt?: string;
}

interface StoredBudgetExecutionCache {
  id: string;
  subledgerType: string;
  year: number;
  mode: 'NET' | 'GROSS';
  budgetUpdatedAt: string;
  computedAt: string;
  snapshot: BudgetExecutionSnapshot;
}

export function getBudgetExecutionCacheId(year: number, isGrossMode: boolean): string {
  return `budget_exec_cache_${year}_${isGrossMode ? 'GROSS' : 'NET'}`;
}

export function getMeetingsExecutionCacheId(year: number, isGrossMode: boolean): string {
  return `meetings_exec_cache_${year}_${isGrossMode ? 'GROSS' : 'NET'}`;
}

export function getSectionsExecutionCacheId(isGrossMode: boolean): string {
  return `sections_exec_cache_${isGrossMode ? 'GROSS' : 'NET'}`;
}

export function extractBudgetExecutionSnapshot(budget: AnnualBudget): BudgetExecutionSnapshot {
  const actualByTypedKey: Record<string, number> = {};
  const oobNetByCode: Record<string, number> = {};

  const collectFromCategories = (cats: typeof budget.categories, target: Record<string, number>) => {
    const collect = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, lineType: 'REVENUE' | 'EXPENSE') => {
      for (const node of items || []) {
        if (isBudgetLine(node) && node.code) {
          const key = `${lineType}:${node.code.trim().toLowerCase()}`;
          target[key] = Number(node.actualAmount) || 0;
        } else if (isBudgetGroup(node)) {
          collect(node.items, lineType);
        }
      }
    };
    for (const cat of cats || []) {
      collect(cat.revenues?.items, 'REVENUE');
      collect(cat.expenses?.items, 'EXPENSE');
    }
  };

  collectFromCategories(budget.categories || [], actualByTypedKey);
  for (const oob of budget.outOfBudgetCodes || []) {
    if (oob.code) {
      oobNetByCode[oob.code.trim().toLowerCase()] = Number(oob.actualAmount) || 0;
    }
  }

  let draftActualByTypedKey: Record<string, number> | undefined;
  if (budget.draftAmendment?.draftCategories?.length) {
    draftActualByTypedKey = {};
    collectFromCategories(budget.draftAmendment.draftCategories, draftActualByTypedKey);
  }

  return {
    actualByTypedKey,
    oobNetByCode,
    ...(draftActualByTypedKey
      ? { draftActualByTypedKey, draftUpdatedAt: budget.draftAmendment?.updatedAt || '' }
      : {})
  };
}

export function applyBudgetExecutionSnapshot(budget: AnnualBudget, snapshot: BudgetExecutionSnapshot): AnnualBudget {
  const typedMap = snapshot?.actualByTypedKey || {};
  const oobMap = snapshot?.oobNetByCode || {};

  const applyToCategoryList = (cats: typeof budget.categories, sourceMap: Record<string, number>) => {
    const applyToNodes = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined, lineType: 'REVENUE' | 'EXPENSE') => {
      for (const node of items || []) {
        if (isBudgetLine(node)) {
          const key = (node.code || '').trim().toLowerCase();
          node.actualAmount = key ? Number(sourceMap[`${lineType}:${key}`]) || 0 : 0;
        } else if (isBudgetGroup(node)) {
          applyToNodes(node.items, lineType);
        }
      }
    };

    for (const cat of cats || []) {
      applyToNodes(cat.revenues?.items, 'REVENUE');
      applyToNodes(cat.expenses?.items, 'EXPENSE');
    }
  };

  applyToCategoryList(budget.categories || [], typedMap);
  if (budget.draftAmendment?.draftCategories?.length) {
    applyToCategoryList(budget.draftAmendment.draftCategories, snapshot?.draftActualByTypedKey || typedMap);
  }
  for (const oob of budget.outOfBudgetCodes || []) {
    const oobKey = (oob.code || '').trim().toLowerCase();
    oob.actualAmount = oobKey ? Number(oobMap[oobKey]) || 0 : 0;
  }

  budget.recalculateTotals();
  return budget;
}

/**
 * Loads cached live execution totals from `financial_subledgers` when valid, or computes
 * `applyLiveBudgetExecution` and stores the resulting snapshot for subsequent reads.
 */
export async function loadOrComputeLiveBudgetExecution(
  ddb: DynamoDB,
  tables: BudgetExecutionTables,
  budget: AnnualBudget,
  configurations?: Configurations,
  asOfDate?: string,
  options?: { persistCache?: boolean }
): Promise<AnnualBudget> {
  if (asOfDate || !budget.year || !tables.subledgers) {
    return applyLiveBudgetExecution(ddb, tables, budget, configurations, asOfDate);
  }

  const isGrossMode = configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  const mode: 'NET' | 'GROSS' = isGrossMode ? 'GROSS' : 'NET';
  const cacheId = getBudgetExecutionCacheId(budget.year, isGrossMode);
  const expectedUpdatedAt = budget.updatedAt || '';

  if (typeof (ddb as any).get === 'function') {
    const cached: StoredBudgetExecutionCache | null = await ddb
      .get({
        TableName: tables.subledgers,
        Key: { id: cacheId }
      })
      .catch(() => null);

    const hasDraftCats = Boolean(budget.draftAmendment?.draftCategories?.length);
    const draftCacheValid =
      !hasDraftCats ||
      (Boolean(cached?.snapshot?.draftActualByTypedKey) &&
        (cached?.snapshot?.draftUpdatedAt || '') === (budget.draftAmendment?.updatedAt || ''));

    if (
      cached &&
      cached.subledgerType === BUDGET_EXECUTION_CACHE_TYPE &&
      Number(cached.year) === Number(budget.year) &&
      cached.mode === mode &&
      (cached.budgetUpdatedAt || '') === expectedUpdatedAt &&
      cached.snapshot &&
      draftCacheValid
    ) {
      return applyBudgetExecutionSnapshot(budget, cached.snapshot);
    }
  }

  await applyLiveBudgetExecution(ddb, tables, budget, configurations);

  if (options?.persistCache === true && typeof (ddb as any).put === 'function') {
    const item: StoredBudgetExecutionCache = {
      id: cacheId,
      subledgerType: BUDGET_EXECUTION_CACHE_TYPE,
      year: Number(budget.year),
      mode,
      budgetUpdatedAt: expectedUpdatedAt,
      computedAt: new Date().toISOString(),
      snapshot: extractBudgetExecutionSnapshot(budget)
    };
    await ddb
      .put({
        TableName: tables.subledgers,
        Item: item
      })
      .catch(() => null);
  }

  return budget;
}

/**
 * Deletes cached live execution snapshots for the given financial year(s) so the next
 * budget read recomputes fresh execution totals.
 */
export async function invalidateBudgetExecutionCache(
  ddb: DynamoDB,
  tables: { subledgers?: string },
  years: number | Array<number | undefined | null>
): Promise<void> {
  if (!tables?.subledgers || typeof (ddb as any).delete !== 'function') return;
  const list = Array.isArray(years) ? years : [years];
  const uniqueYears = Array.from(
    new Set(
      list
        .map((y) => Number(y))
        .filter((y) => !isNaN(y) && y > 1990)
    )
  );
  if (uniqueYears.length === 0) return;

  const tasks: Promise<any>[] = [];
  for (const yr of uniqueYears) {
    tasks.push(
      ddb.delete({ TableName: tables.subledgers, Key: { id: getBudgetExecutionCacheId(yr, false) } }).catch(() => null),
      ddb.delete({ TableName: tables.subledgers, Key: { id: getBudgetExecutionCacheId(yr, true) } }).catch(() => null),
      ddb.delete({ TableName: tables.subledgers, Key: { id: getMeetingsExecutionCacheId(yr, false) } }).catch(() => null),
      ddb.delete({ TableName: tables.subledgers, Key: { id: getMeetingsExecutionCacheId(yr, true) } }).catch(() => null)
    );
  }
  tasks.push(
    ddb.delete({ TableName: tables.subledgers, Key: { id: getSectionsExecutionCacheId(false) } }).catch(() => null),
    ddb.delete({ TableName: tables.subledgers, Key: { id: getSectionsExecutionCacheId(true) } }).catch(() => null)
  );
  await Promise.all(tasks);
}

/**
 * Invalidates all cached budget, sub-budget, and section execution snapshots across every year
 * (e.g. when multi-year records such as term deposits or cross-year compensations change).
 */
export async function invalidateBudgetExecutionCacheForAllYears(
  ddb: DynamoDB,
  tables: { subledgers?: string }
): Promise<void> {
  if (!tables?.subledgers || typeof (ddb as any).delete !== 'function') return;
  const cacheTypes = [
    BUDGET_EXECUTION_CACHE_TYPE,
    MEETINGS_EXECUTION_CACHE_TYPE,
    SECTIONS_EXECUTION_CACHE_TYPE
  ];
  const lists = await Promise.all(
    cacheTypes.map((tp) => querySubledgersByType(ddb as any, tables.subledgers!, tp))
  );

  const ids = Array.from(
    new Set(
      lists
        .flat()
        .map((item: any) => item?.id)
        .filter(Boolean)
    )
  );
  await Promise.all(
    ids.map((id) => ddb.delete({ TableName: tables.subledgers!, Key: { id } }).catch(() => null))
  );
}

interface CachedMeetingExecutionSnapshot {
  fingerprint: string;
  totalRevenue: number;
  totalCost: number;
  federationGrant: number;
  actualResult: number;
  lineActuals: Record<string, number>;
}

interface StoredMeetingsExecutionCache {
  id: string;
  subledgerType: string;
  year: number;
  mode: 'NET' | 'GROSS';
  computedAt: string;
  byMeetingId: Record<string, CachedMeetingExecutionSnapshot>;
}

function computeMeetingFingerprint(m: MeetingRecord): string {
  const lines = (m.lines || []).map((ln) => [
    ln.id || '',
    (ln.code || '').trim().toLowerCase(),
    (ln.expenseBudgetCode || '').trim().toLowerCase(),
    Number(ln.plannedAmount) || 0
  ]);
  const effectivePlanned =
    m.subBudgetKind === 'GROUP'
      ? Math.round((m.lines || []).reduce((sum, ln) => sum + (Number(ln.plannedAmount) || 0), 0) * 100) / 100
      : Number(m.plannedAmount) || 0;
  return JSON.stringify([
    (m as any).updatedAt || '',
    m.subBudgetKind || 'EVENT',
    (m.code || '').trim().toLowerCase(),
    (m.revenueBudgetCode || '').trim().toLowerCase(),
    (m.expenseBudgetCode || '').trim().toLowerCase(),
    (m.budgetCode || '').trim().toLowerCase(),
    effectivePlanned,
    Number(m.federationGrant) || 0,
    lines
  ]);
}

/**
 * Loads cached sub-budget (`meetings`) execution totals or computes them via `applyLiveSubBudgetsExecution`.
 */
export async function loadOrComputeLiveSubBudgetsExecution(
  ddb: DynamoDB,
  tables: BudgetExecutionTables,
  meetings: MeetingRecord[],
  year: number,
  resolveFallbackRate: () => Promise<number>,
  configurations?: Configurations,
  allYearMeetings?: MeetingRecord[],
  options?: { persistCache?: boolean }
): Promise<MeetingRecord[]> {
  if (!year || !meetings || meetings.length === 0) return meetings;
  if (!tables.subledgers) {
    const rate = await resolveFallbackRate();
    return applyLiveSubBudgetsExecution(ddb, tables, meetings, year, rate, configurations);
  }

  const isGrossMode = configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  const mode: 'NET' | 'GROSS' = isGrossMode ? 'GROSS' : 'NET';
  const cacheId = getMeetingsExecutionCacheId(year, isGrossMode);

  if (typeof (ddb as any).get === 'function') {
    const cached: StoredMeetingsExecutionCache | null = await ddb
      .get({
        TableName: tables.subledgers,
        Key: { id: cacheId }
      })
      .catch(() => null);

    if (
      cached &&
      cached.subledgerType === MEETINGS_EXECUTION_CACHE_TYPE &&
      Number(cached.year) === Number(year) &&
      cached.mode === mode &&
      cached.byMeetingId
    ) {
      const allMatched = meetings.every((m) => {
        const snap = cached.byMeetingId[m.id];
        return Boolean(snap) && snap.fingerprint === computeMeetingFingerprint(m);
      });
      if (allMatched) {
        for (const m of meetings) {
          const snap = cached.byMeetingId[m.id];
          m.totalRevenue = snap.totalRevenue;
          m.totalCost = snap.totalCost;
          m.federationGrant = snap.federationGrant;
          m.actualResult = snap.actualResult;
          let groupPlanned = 0;
          for (const ln of m.lines || []) {
            const key = (ln.code || '').trim().toLowerCase();
            ln.actualAmount = key && snap.lineActuals ? Number(snap.lineActuals[key]) || 0 : 0;
            groupPlanned = Math.round((groupPlanned + (Number(ln.plannedAmount) || 0)) * 100) / 100;
          }
          if (m.subBudgetKind === 'GROUP') {
            m.plannedAmount = groupPlanned;
          }
        }
        return meetings;
      }
    }
  }

  const fallbackRate = await resolveFallbackRate();
  const computeList = allYearMeetings && allYearMeetings.length > 0 ? allYearMeetings : meetings;
  const computedAll = await applyLiveSubBudgetsExecution(
    ddb,
    tables,
    computeList,
    year,
    fallbackRate,
    configurations
  );

  if (options?.persistCache === true && typeof (ddb as any).put === 'function') {
    const byMeetingId: Record<string, CachedMeetingExecutionSnapshot> = {};
    for (const m of computedAll) {
      const lineActuals: Record<string, number> = {};
      for (const ln of m.lines || []) {
        const key = (ln.code || '').trim().toLowerCase();
        if (key) {
          lineActuals[key] = Number(ln.actualAmount) || 0;
        }
      }
      byMeetingId[m.id] = {
        fingerprint: computeMeetingFingerprint(m),
        totalRevenue: Number(m.totalRevenue) || 0,
        totalCost: Number(m.totalCost) || 0,
        federationGrant: Number(m.federationGrant) || 0,
        actualResult: Number(m.actualResult) || 0,
        lineActuals
      };
    }
    const item: StoredMeetingsExecutionCache = {
      id: cacheId,
      subledgerType: MEETINGS_EXECUTION_CACHE_TYPE,
      year: Number(year),
      mode,
      computedAt: new Date().toISOString(),
      byMeetingId
    };
    await ddb.put({ TableName: tables.subledgers, Item: item }).catch(() => null);
  }

  if (computeList !== meetings) {
    const byId = new Map(computedAll.map((m) => [m.id, m]));
    return meetings.map((m) => byId.get(m.id) || m);
  }
  return computedAll;
}

interface StoredSectionsExecutionCache {
  id: string;
  subledgerType: string;
  year: number;
  mode: 'NET' | 'GROSS';
  years: number[];
  profilesFingerprint: string;
  schemaVersion?: number;
  computedAt: string;
  sections: any[];
}

const SECTIONS_CACHE_SCHEMA_VERSION = 2;

function hydrateSectionsOverdueCounts(sections: SectionSubAccount[], todayIso: string): SectionSubAccount[] {
  for (const s of sections) {
    const summary = computeSectionOverdueSummary(s.issuedDocsPendingDeadlines, todayIso);
    s.overdueIssuedDocsCount = summary.overdueCount;
    s.overdueIssuedDocsAmountPln = summary.overdueAmountPln;
  }
  return sections;
}

function computeProfilesFingerprint(profileMap: Map<string, SectionProfileRecord>): string {
  const entries = Array.from(profileMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, p]) => [
      k,
      (p as any).updatedAt || '',
      p.esnAccountsSectionCode || '',
      p.sectionName || '',
      p.universityName || '',
      Array.isArray(p.sectionNips) ? [...p.sectionNips] : [],
      Array.isArray(p.universityNips) ? [...p.universityNips] : []
    ]);
  return JSON.stringify(entries);
}

/**
 * Loads cached cross-year section balances or computes them via `loadAndComputeSectionsAcrossYears`.
 */
export async function loadOrComputeSectionsAcrossYearsCached(
  ddb: DynamoDB,
  tables: { subledgers: string; transactions: string; documents?: string; budgets?: string },
  params: {
    years: number[];
    profileMap: Map<string, SectionProfileRecord>;
    isGrossMode?: boolean;
    todayIso?: string;
    persistCache?: boolean;
  },
  options?: { persistCache?: boolean }
): Promise<SectionSubAccount[]> {
  const sortedYears = Array.from(new Set(params.years)).filter((y) => y > 0).sort((a, b) => a - b);
  if (sortedYears.length === 0) return [];

  const isGrossMode = Boolean(params.isGrossMode);
  const mode: 'NET' | 'GROSS' = isGrossMode ? 'GROSS' : 'NET';
  const cacheId = getSectionsExecutionCacheId(isGrossMode);
  const profilesFingerprint = computeProfilesFingerprint(params.profileMap);
  const todayIso = params.todayIso || getWarsawTodayIso();

  if (typeof (ddb as any).get === 'function') {
    const cached: StoredSectionsExecutionCache | null = await ddb
      .get({
        TableName: tables.subledgers,
        Key: { id: cacheId }
      })
      .catch(() => null);

    if (
      cached &&
      cached.subledgerType === SECTIONS_EXECUTION_CACHE_TYPE &&
      cached.schemaVersion === SECTIONS_CACHE_SCHEMA_VERSION &&
      cached.mode === mode &&
      cached.profilesFingerprint === profilesFingerprint &&
      Array.isArray(cached.years) &&
      cached.years[0] === sortedYears[0] &&
      sortedYears.every((y) => cached.years.includes(y)) &&
      Array.isArray(cached.sections)
    ) {
      const yearSet = new Set(sortedYears);
      const filtered = cached.sections
        .filter((s) => yearSet.has(Number(s?.year)))
        .map((s) => new SectionSubAccount(s));
      return hydrateSectionsOverdueCounts(filtered, todayIso);
    }
  }

  const computed = await loadAndComputeSectionsAcrossYears({
    ddb,
    tables,
    years: sortedYears,
    profileMap: params.profileMap,
    isGrossMode
  });

  const shouldPersist = (options?.persistCache ?? params.persistCache) === true;
  if (shouldPersist && typeof (ddb as any).put === 'function') {
    const serialized = JSON.parse(JSON.stringify(computed)).map((s: any) => {
      delete s.overdueIssuedDocsCount;
      delete s.overdueIssuedDocsAmountPln;
      return s;
    });
    const item: StoredSectionsExecutionCache = {
      id: cacheId,
      subledgerType: SECTIONS_EXECUTION_CACHE_TYPE,
      year: 0,
      mode,
      years: sortedYears,
      profilesFingerprint,
      schemaVersion: SECTIONS_CACHE_SCHEMA_VERSION,
      computedAt: new Date().toISOString(),
      sections: serialized
    };
    await ddb.put({ TableName: tables.subledgers, Item: item }).catch(() => null);
  }

  return hydrateSectionsOverdueCounts(computed, todayIso);
}
