import test from 'node:test';
import assert from 'node:assert/strict';
import { AnnualBudget } from '../src/models/annual-budget.model';
import {
  computePrevYearRemovedDiff,
  restoreRemovedPrevYearLineIntoBudget,
  restoreRemovedPrevYearGroupIntoBudget,
  restoreRemovedPrevYearCategoryIntoBudget
} from '../../front-end/src/app/tabs/finances/subtabs/budget/prev-year-diff.util';
import {
  generateBudgetCsvContent,
  generateBudgetHtmlReport
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-export.util';

test('AnnualBudget.load normalizes and deduplicates draftRemovedPrevYearLines without affecting active lines or totals', () => {
  const budget = new AnnualBudget({
    year: 2027,
    status: 'DRAFT',
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Operacyjne', en: 'Operations' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'line_active',
              code: 'op-rent',
              name: { pl: 'Biuro', en: 'Office' },
              type: 'EXPENSE',
              budgetedAmount: 1000,
              plannedAmount: 1000
            }
          ]
        }
      }
    ],
    draftRemovedPrevYearLines: [
      {
        code: '  op-removed  ',
        type: 'EXPENSE',
        description: { pl: 'Pierwszy opis', en: 'First desc' },
        notes: 'note 1'
      },
      {
        code: 'op-removed',
        type: 'EXPENSE',
        description: { pl: 'Zaktualizowany opis', en: 'Updated desc' },
        notes: 'note 2'
      },
      {
        code: '   ',
        type: 'EXPENSE',
        description: { pl: 'Pusty kod', en: 'Empty code' }
      }
    ]
  });

  assert.equal(budget.getAllLines().length, 1);
  assert.equal(budget.totalBudgetedExpense, 1000);
  assert.equal(budget.draftRemovedPrevYearLines?.length, 1);
  assert.deepEqual(budget.draftRemovedPrevYearLines?.[0].code, 'op-removed');
  assert.deepEqual(budget.draftRemovedPrevYearLines?.[0].description, {
    pl: 'Zaktualizowany opis',
    en: 'Updated desc'
  });
  assert.equal(budget.draftRemovedPrevYearLines?.[0].notes, 'note 2');
});

test('AnnualBudget.adopt clears draftRemovedPrevYearLines while preserving them on INITIAL_ADOPTION snapshot, and revertToDraft restores them', () => {
  const budget = new AnnualBudget({
    year: 2027,
    status: 'DRAFT',
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Operacyjne', en: 'Operations' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            {
              id: 'line_rev',
              code: 'grant-1',
              name: { pl: 'Grant', en: 'Grant' },
              type: 'REVENUE',
              budgetedAmount: 2500,
              plannedAmount: 2500
            }
          ]
        }
      }
    ],
    draftRemovedPrevYearLines: [
      {
        code: 'old-fee',
        type: 'REVENUE',
        description: { pl: 'Zlikwidowana składka', en: 'Discontinued fee' },
        notes: 'Uchwała ZG'
      }
    ]
  });

  const snap = budget.adopt('UCH-01/2027', '2027-01-15', 'treasurer-1');

  assert.equal(budget.status, 'ADOPTED');
  assert.deepEqual(budget.draftRemovedPrevYearLines, []);
  assert.equal(snap.type, 'INITIAL_ADOPTION');
  assert.equal(snap.removedPrevYearLines?.length, 1);
  assert.equal(snap.removedPrevYearLines?.[0].code, 'old-fee');
  assert.deepEqual(snap.removedPrevYearLines?.[0].description, {
    pl: 'Zlikwidowana składka',
    en: 'Discontinued fee'
  });

  const reloaded = new AnnualBudget(JSON.parse(JSON.stringify(budget)));
  assert.deepEqual(reloaded.draftRemovedPrevYearLines, []);
  assert.equal(reloaded.versionHistory[0].removedPrevYearLines?.length, 1);
  assert.equal(reloaded.versionHistory[0].removedPrevYearLines?.[0].notes, 'Uchwała ZG');

  reloaded.revertToDraft();
  assert.equal(reloaded.status, 'DRAFT');
  assert.equal(reloaded.versionHistory.length, 0);
  assert.equal(reloaded.draftRemovedPrevYearLines?.length, 1);
  assert.equal(reloaded.draftRemovedPrevYearLines?.[0].code, 'old-fee');
});

test('computePrevYearRemovedDiff preserves original prev-year descriptions until overridden and restores removed lines, groups, and categories', () => {
  const prevBudget = new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    categories: [
      {
        id: 'cat_old_1',
        number: 1,
        name: { pl: 'Działalność', en: 'Activities' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'grp_old_a',
              name: { pl: 'Biuro', en: 'Office' },
              items: [
                {
                  id: 'ln_keep',
                  code: 'keep-1',
                  name: { pl: 'Internet', en: 'Internet' },
                  description: { pl: 'Łącze', en: 'Fiber' },
                  type: 'EXPENSE',
                  budgetedAmount: 500,
                  plannedAmount: 500
                },
                {
                  id: 'ln_rm_in_grp',
                  code: 'rm-in-grp',
                  name: { pl: 'Drukarka', en: 'Printer' },
                  description: { pl: 'Oryginalny opis drukarki', en: 'Original printer desc' },
                  type: 'EXPENSE',
                  budgetedAmount: 300,
                  plannedAmount: 300
                }
              ]
            },
            {
              id: 'grp_old_deleted',
              name: { pl: 'Magazyn', en: 'Storage' },
              items: [
                {
                  id: 'ln_rm_grp',
                  code: 'rm-grp-line',
                  name: { pl: 'Czynsz magazyn', en: 'Storage rent' },
                  description: { pl: 'Opis magazynu', en: 'Storage desc' },
                  type: 'EXPENSE',
                  budgetedAmount: 1200,
                  plannedAmount: 1200
                }
              ]
            }
          ]
        }
      },
      {
        id: 'cat_old_2',
        number: 2,
        name: { pl: 'Projekt jednorazowy', en: 'One-off project' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            {
              id: 'ln_rm_cat',
              code: 'rm-cat-rev',
              name: { pl: 'Sponsoring', en: 'Sponsoring' },
              description: { pl: 'Jednorazowy sponsor', en: 'One-off sponsor' },
              type: 'REVENUE',
              budgetedAmount: 4000,
              plannedAmount: 4000
            }
          ]
        }
      }
    ]
  });

  const draftBudget = new AnnualBudget({
    year: 2027,
    status: 'DRAFT',
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Działalność', en: 'Activities' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'grp_new_a',
              name: { pl: 'Biuro', en: 'Office' },
              items: [
                {
                  id: 'ln_new_keep',
                  code: 'keep-1',
                  name: { pl: 'Internet', en: 'Internet' },
                  type: 'EXPENSE',
                  budgetedAmount: 600,
                  plannedAmount: 600
                }
              ]
            }
          ]
        }
      }
    ],
    draftRemovedPrevYearLines: [
      {
        code: 'rm-in-grp',
        type: 'EXPENSE',
        description: { pl: 'Rezygnacja z leasingu drukarki', en: 'Cancelled printer lease' },
        notes: 'Zaakceptowane przez zarząd'
      }
    ]
  });

  const diff = computePrevYearRemovedDiff(draftBudget.categories, prevBudget, draftBudget.draftRemovedPrevYearLines);
  assert.equal(diff.removedCount, 3);
  assert.equal(diff.removedCategories.length, 1);

  const currSec = draftBudget.categories[0].expenses!;
  const currGrp = currSec.items[0] as any;
  const directInGrp = diff.removedDirectLinesByContainer.get(currGrp) || [];
  assert.equal(directInGrp.length, 1);
  assert.equal(directInGrp[0].prevLine.code, 'rm-in-grp');
  assert.equal(directInGrp[0].prevPlanned, 300);
  assert.equal(directInGrp[0].diff, -300);
  assert.equal(directInGrp[0].displayLine.description?.pl, 'Rezygnacja z leasingu drukarki');

  const removedSubgroups = diff.removedSubgroupsByContainer.get(currSec) || [];
  assert.equal(removedSubgroups.length, 1);
  assert.equal(removedSubgroups[0].prevPlanned, 1200);
  assert.equal(removedSubgroups[0].removedLines[0].displayLine.description?.pl, 'Opis magazynu');

  assert.equal(diff.directExtraMetricsByContainer.get(currGrp)?.prevPlanned, 300);
  assert.equal(diff.directExtraMetricsByContainer.get(currSec)?.prevPlanned, 1200);

  // Verify CSV & HTML budget exports include removed line, removed group, removed category & descriptions
  const csvRes = generateBudgetCsvContent(
    draftBudget,
    'BUDGET',
    '2027-01-01',
    'pl',
    'NET',
    'STANDARD',
    undefined,
    undefined,
    undefined,
    prevBudget
  );
  assert.ok(csvRes.content.includes('Drukarka (USUNIĘTO)'));
  assert.ok(csvRes.content.includes('Rezygnacja z leasingu drukarki'));
  assert.ok(csvRes.content.includes('Czynsz magazyn (USUNIĘTO)'));
  assert.ok(csvRes.content.includes('Sponsoring (USUNIĘTO)'));
  assert.ok(csvRes.content.includes('Opis magazynu'));

  const htmlRes = generateBudgetHtmlReport(
    draftBudget,
    'BUDGET',
    '2027-01-01',
    'pl',
    undefined,
    'NET',
    'STANDARD',
    undefined,
    undefined,
    undefined,
    prevBudget
  );
  assert.ok(htmlRes.includes('Rezygnacja z leasingu drukarki'));
  assert.ok(htmlRes.includes('Opis magazynu'));
  assert.ok(htmlRes.includes('Jednorazowy sponsor'));
  assert.ok(htmlRes.includes('USUNIĘTO'));

  // Restore line, group, and category
  assert.equal(restoreRemovedPrevYearLineIntoBudget(draftBudget, directInGrp[0]), true);
  const restoredLine = draftBudget.findLineByCode('rm-in-grp', 'EXPENSE');
  assert.ok(restoredLine);
  assert.equal(restoredLine.plannedAmount, 300);
  assert.equal(restoredLine.description?.pl, 'Rezygnacja z leasingu drukarki');
  assert.equal(draftBudget.draftRemovedPrevYearLines?.length, 0);

  assert.equal(restoreRemovedPrevYearGroupIntoBudget(draftBudget, removedSubgroups[0]), 1);
  assert.ok(draftBudget.findLineByCode('rm-grp-line', 'EXPENSE'));

  assert.equal(restoreRemovedPrevYearCategoryIntoBudget(draftBudget, diff.removedCategories[0]), 1);
  assert.ok(draftBudget.findLineByCode('rm-cat-rev', 'REVENUE'));
});
