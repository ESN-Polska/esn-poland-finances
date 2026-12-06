import { DynamoDB } from 'idea-aws';
import { LinkedCodeType, sanitizeDocumentRecordForDynamo } from '../models/accounting-document.model';
import { BudgetLineType } from '../models/annual-budget.model';

export interface CodeRenamePair {
  oldCode: string;
  newCode: string;
  codeType?: LinkedCodeType;
  lineType?: BudgetLineType;
}

export function normalizeCodeRenames(renames: CodeRenamePair[] | undefined | null): CodeRenamePair[] {
  return (renames || [])
    .map((r) => ({
      oldCode: String(r.oldCode || '').trim(),
      newCode: String(r.newCode || '').trim(),
      codeType: r.codeType,
      lineType: r.lineType
    }))
    .filter((r) => r.oldCode && r.newCode && r.oldCode !== r.newCode);
}

function walkCategoryItemsForRename(
  items: any[] | undefined,
  defaultLineType: BudgetLineType,
  rename: CodeRenamePair,
  oldLower: string
): boolean {
  if (!Array.isArray(items)) return false;
  let changed = false;
  for (const node of items) {
    if (!node || typeof node !== 'object') continue;
    const isGroup = Array.isArray(node.items) || Array.isArray(node.lines);
    if (isGroup) {
      if (node.code && (!rename.lineType || rename.lineType === defaultLineType)) {
        if (replaceMatchingCodes(node, ['code'], oldLower, rename.newCode)) {
          changed = true;
        }
      }
      if (walkCategoryItemsForRename(node.items, defaultLineType, rename, oldLower)) {
        changed = true;
      }
      if (walkCategoryItemsForRename(node.lines, defaultLineType, rename, oldLower)) {
        changed = true;
      }
      continue;
    }

    const effectiveType: BudgetLineType = node.type === 'REVENUE' || node.type === 'EXPENSE' ? node.type : defaultLineType;
    if (!rename.lineType || effectiveType === rename.lineType) {
      if (replaceMatchingCodes(node, ['code'], oldLower, rename.newCode)) {
        changed = true;
      }
    }
  }
  return changed;
}

function updateCategoriesTreeForRename(
  categories: any[] | undefined,
  rename: CodeRenamePair,
  oldLower: string
): boolean {
  if (!Array.isArray(categories)) return false;
  let changed = false;
  for (const cat of categories) {
    if (!cat || typeof cat !== 'object') continue;
    if (walkCategoryItemsForRename(cat.revenues?.items, 'REVENUE', rename, oldLower)) {
      changed = true;
    }
    if (walkCategoryItemsForRename(cat.expenses?.items, 'EXPENSE', rename, oldLower)) {
      changed = true;
    }
  }
  return changed;
}

function updateAmendmentItemsForRename(
  items: any[] | undefined,
  rename: CodeRenamePair,
  oldLower: string
): boolean {
  if (!Array.isArray(items)) return false;
  let changed = false;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (rename.lineType && item.type && item.type !== rename.lineType) continue;
    if (replaceMatchingCodes(item, ['budgetCode', 'lineCode', 'lineId'], oldLower, rename.newCode)) {
      changed = true;
    }
  }
  return changed;
}

/**
 * Propagates budget line / out-of-budget / meeting code renames within an `AnnualBudget` record
 * across active categories, historical `versionHistory` snapshots, historical `amendments`,
 * active `draftAmendment` snapshots/diffs, central mappings, and out-of-budget codes.
 */
export function applyCodeRenamesToBudgetRecord(
  budgetObj: Record<string, any> | null | undefined,
  renames: CodeRenamePair[] | undefined | null
): boolean {
  if (!budgetObj || typeof budgetObj !== 'object') return false;
  const cleanRenames = normalizeCodeRenames(renames);
  if (cleanRenames.length === 0) return false;

  let changed = false;
  for (const r of cleanRenames) {
    const oldLower = r.oldCode.toLowerCase();

    if (r.codeType === 'MEETING_CODE') {
      if (Array.isArray(budgetObj.amendments)) {
        for (const am of budgetObj.amendments) {
          if (am && replaceMatchingCodes(am, ['assemblyMeetingCode'], oldLower, r.newCode)) {
            changed = true;
          }
        }
      }
      if (
        budgetObj.draftAmendment &&
        replaceMatchingCodes(budgetObj.draftAmendment, ['assemblyMeetingCode'], oldLower, r.newCode)
      ) {
        changed = true;
      }
      continue;
    }

    if (r.codeType === 'OUT_OF_BUDGET_CODE') {
      if (Array.isArray(budgetObj.outOfBudgetCodes)) {
        for (const oob of budgetObj.outOfBudgetCodes) {
          if (oob && replaceMatchingCodes(oob, ['code'], oldLower, r.newCode)) {
            changed = true;
          }
        }
      }
      continue;
    }

    if (!r.codeType || r.codeType === 'BUDGET_CODE') {
      if ((!r.lineType || r.lineType === 'EXPENSE') && replaceMatchingCodes(budgetObj, ['diemsBudgetLineCode'], oldLower, r.newCode)) {
        changed = true;
      }
      if (
        (!r.lineType || r.lineType === 'REVENUE') &&
        replaceMatchingCodes(budgetObj, ['depositsInterestBudgetLineCode'], oldLower, r.newCode)
      ) {
        changed = true;
      }
      if (updateCategoriesTreeForRename(budgetObj.categories, r, oldLower)) {
        changed = true;
      }
      if (Array.isArray(budgetObj.versionHistory)) {
        for (const snap of budgetObj.versionHistory) {
          if (snap && updateCategoriesTreeForRename(snap.categories, r, oldLower)) {
            changed = true;
          }
        }
      }
      if (Array.isArray(budgetObj.amendments)) {
        for (const am of budgetObj.amendments) {
          if (am && updateAmendmentItemsForRename(am.items, r, oldLower)) {
            changed = true;
          }
        }
      }
      if (budgetObj.draftAmendment && typeof budgetObj.draftAmendment === 'object') {
        if (updateCategoriesTreeForRename(budgetObj.draftAmendment.draftCategories, r, oldLower)) {
          changed = true;
        }
        if (updateAmendmentItemsForRename(budgetObj.draftAmendment.itemsDiff, r, oldLower)) {
          changed = true;
        }
      }
    }
  }

  return changed;
}

export function replaceMatchingCodes(
  obj: Record<string, any>,
  fields: string[],
  oldLower: string,
  newCode: string
): boolean {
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

export async function runInBatches<T>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<any>
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    await Promise.all(items.slice(i, i + batchSize).map((item) => fn(item)));
  }
}

/**
 * Propagates one or more budget line / sub-budget / OOB code renames within `year` across
 * subledgers (meetings, transfers, delegations, advances, deposits), accounting documents
 * (adjacent year partitions included), bank transactions, fiscal reports, and historical
 * budget snapshots & amendments (`versionHistory` / `amendments`).
 */
export async function cascadeYearCodeRenames(params: {
  ddb: DynamoDB;
  tables: {
    subledgers: string;
    documents?: string;
    transactions?: string;
    fiscalReports?: string;
    budgets?: string;
  };
  year: number;
  renames: CodeRenamePair[];
  excludeMeetingId?: string;
  excludeBudgetYear?: number;
}): Promise<void> {
  const { ddb, tables, year, excludeMeetingId, excludeBudgetYear } = params;
  const cleanRenames = normalizeCodeRenames(params.renames);

  if (cleanRenames.length === 0 || !Number.isFinite(year) || year < 1900) return;

  const now = new Date().toISOString();
  const subledgerTypes = ['meetings', 'transfers', 'delegations', 'advances', 'deposits'];
  const docYears = [year - 1, year, year + 1].filter((y) => y > 1990);
  const shouldUpdateBudgetRecord = Boolean(tables.budgets && excludeBudgetYear !== year);

  const [subledgerLists, docLists, txList, fiscalList, budgetRecord] = await Promise.all([
    Promise.all(
      subledgerTypes.map((tp) =>
        ddb
          .query({
            TableName: tables.subledgers,
            IndexName: 'byYearType',
            KeyConditionExpression: '#yr = :year AND #tp = :type',
            ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':year': year, ':type': tp }
          })
          .catch(() => [])
      )
    ),
    tables.documents
      ? Promise.all(
          docYears.map((yr) =>
            ddb
              .query({
                TableName: tables.documents!,
                IndexName: 'byYear',
                KeyConditionExpression: '#yr = :year',
                ExpressionAttributeNames: { '#yr': 'year' },
                ExpressionAttributeValues: { ':year': yr }
              })
              .catch(() => [])
          )
        )
      : Promise.resolve([]),
    tables.transactions
      ? ddb
          .query({
            TableName: tables.transactions,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': year }
          })
          .catch(() => [])
      : Promise.resolve([]),
    tables.fiscalReports
      ? ddb
          .query({
            TableName: tables.fiscalReports,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': year }
          })
          .catch(() => [])
      : Promise.resolve([]),
    shouldUpdateBudgetRecord
      ? ddb
          .get({
            TableName: tables.budgets!,
            Key: { year }
          })
          .catch(() => null)
      : Promise.resolve(null)
  ]);

  const subledgerPuts: any[] = [];
  for (const list of subledgerLists) {
    for (const item of list || []) {
      if (!item?.id) continue;
      if (excludeMeetingId && item.id === excludeMeetingId) continue;
      let changed = false;
      for (const r of cleanRenames) {
        const oldLower = r.oldCode.toLowerCase();
        if (item.subledgerType === 'transfers') {
          if (replaceMatchingCodes(item, ['fromBudgetCode', 'fromCode', 'toBudgetCode', 'toCode'], oldLower, r.newCode)) {
            changed = true;
          }
        } else if (item.subledgerType === 'delegations') {
          if (
            replaceMatchingCodes(
              item,
              ['expensesBudgetCode', 'travelBudgetCode', 'budgetCode', 'diemsBudgetCode', 'diemBudgetCode'],
              oldLower,
              r.newCode
            )
          ) {
            changed = true;
          }
        } else if (item.subledgerType === 'advances') {
          if (replaceMatchingCodes(item, ['budgetCode'], oldLower, r.newCode)) {
            changed = true;
          }
        } else if (item.subledgerType === 'deposits') {
          if (replaceMatchingCodes(item, ['interestBudgetLineCode'], oldLower, r.newCode)) {
            changed = true;
          }
        } else if (item.subledgerType === 'meetings') {
          if (
            replaceMatchingCodes(
              item,
              ['budgetCode', 'linkedBudgetLineCode', 'revenueBudgetCode', 'expenseBudgetCode'],
              oldLower,
              r.newCode
            )
          ) {
            changed = true;
          }
          if (Array.isArray(item.lines)) {
            for (const ln of item.lines) {
              if (ln && replaceMatchingCodes(ln, ['expenseBudgetCode'], oldLower, r.newCode)) {
                changed = true;
              }
            }
          }
        }
      }
      if (changed) {
        item.updatedAt = now;
        subledgerPuts.push(item);
      }
    }
  }

  const seenDocIds = new Set<string>();
  const docPuts: any[] = [];
  for (const list of docLists) {
    for (const doc of list || []) {
      if (!doc?.id || seenDocIds.has(doc.id)) continue;
      seenDocIds.add(doc.id);
      if (!Array.isArray(doc.codeAllocations)) continue;
      let docChanged = false;
      for (const alloc of doc.codeAllocations) {
        if (!alloc) continue;
        for (const r of cleanRenames) {
          if (r.codeType && alloc.linkedCodeType && alloc.linkedCodeType !== r.codeType) continue;
          if (replaceMatchingCodes(alloc, ['linkedCode', 'code'], r.oldCode.toLowerCase(), r.newCode)) {
            docChanged = true;
          }
        }
      }
      if (docChanged) {
        doc.updatedAt = now;
        docPuts.push(sanitizeDocumentRecordForDynamo(doc));
      }
    }
  }

  const txPuts: any[] = [];
  for (const tx of txList || []) {
    if (!tx?.id) continue;
    let txChanged = false;
    for (const r of cleanRenames) {
      const oldLower = r.oldCode.toLowerCase();
      if (replaceMatchingCodes(tx, ['directBudgetCode', 'directBudgetLineCode'], oldLower, r.newCode)) {
        txChanged = true;
      }
      if (Array.isArray(tx.directCodeSplits)) {
        for (const sp of tx.directCodeSplits) {
          if (!sp) continue;
          if (r.codeType && sp.codeType && sp.codeType !== r.codeType) continue;
          if (replaceMatchingCodes(sp, ['code'], oldLower, r.newCode)) {
            txChanged = true;
          }
        }
      }
      if (Array.isArray(tx.settlements)) {
        for (const st of tx.settlements) {
          if (
            st?.targetType === 'DIRECT_BUDGET_LINE' &&
            replaceMatchingCodes(st, ['targetId', 'targetLabel'], oldLower, r.newCode)
          ) {
            txChanged = true;
          }
        }
      }
    }
    if (txChanged) {
      tx.updatedAt = now;
      txPuts.push(tx);
    }
  }

  const fiscalPuts: any[] = [];
  for (const rep of fiscalList || []) {
    if (!rep?.id || !Array.isArray(rep.dailyReports)) continue;
    let repChanged = false;
    for (const dr of rep.dailyReports) {
      if (!dr) continue;
      for (const r of cleanRenames) {
        const oldLower = r.oldCode.toLowerCase();
        if (replaceMatchingCodes(dr, ['linkedBudgetCode'], oldLower, r.newCode)) {
          repChanged = true;
        }
        if (Array.isArray(dr.codeAllocations)) {
          for (const alloc of dr.codeAllocations) {
            if (!alloc) continue;
            if (r.codeType && alloc.linkedCodeType && alloc.linkedCodeType !== r.codeType) continue;
            if (replaceMatchingCodes(alloc, ['linkedCode', 'code'], oldLower, r.newCode)) {
              repChanged = true;
            }
          }
        }
      }
    }
    if (repChanged) {
      rep.updatedAt = now;
      fiscalPuts.push(rep);
    }
  }

  const budgetChanged = budgetRecord ? applyCodeRenamesToBudgetRecord(budgetRecord, cleanRenames) : false;
  if (budgetChanged && budgetRecord) {
    budgetRecord.updatedAt = now;
  }

  await Promise.all([
    runInBatches(subledgerPuts, 15, (item) => ddb.put({ TableName: tables.subledgers, Item: item })),
    ...(tables.documents
      ? [runInBatches(docPuts, 15, (doc) => ddb.put({ TableName: tables.documents!, Item: doc }))]
      : []),
    ...(tables.transactions
      ? [runInBatches(txPuts, 15, (tx) => ddb.put({ TableName: tables.transactions!, Item: tx }))]
      : []),
    ...(tables.fiscalReports
      ? [runInBatches(fiscalPuts, 15, (rep) => ddb.put({ TableName: tables.fiscalReports!, Item: rep }))]
      : []),
    ...(tables.budgets && budgetChanged && budgetRecord
      ? [ddb.put({ TableName: tables.budgets, Item: budgetRecord })]
      : [])
  ]);
}
