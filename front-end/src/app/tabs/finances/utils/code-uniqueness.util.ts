import { TranslateService } from '@ngx-translate/core';
import {
  AnnualBudget,
  BudgetLineItem,
  BudgetLineType,
  DynamicBudgetCategory,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { MeetingRecord, SectionSubAccount } from '@models/subledgers.model';

export type CodeOwnerKind = 'BUDGET_LINE' | 'OUT_OF_BUDGET' | 'SUB_BUDGET' | 'SECTION';

export interface CodeConflictInfo {
  code: string;
  ownerKind: CodeOwnerKind;
  ownerName: string;
}

export interface FindCodeConflictParams {
  code: string;
  budget?: AnnualBudget | null;
  categories?: DynamicBudgetCategory[];
  sections?: SectionSubAccount[];
  meetings?: MeetingRecord[];
  isEn?: boolean;
  excludeBudgetLineCode?: string;
  excludeBudgetLineType?: BudgetLineType;
  excludeOobCode?: string;
  excludeSectionId?: string;
  excludeMeetingId?: string;
}

function walkLines(
  nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined,
  onLine: (line: BudgetLineItem) => boolean
): boolean {
  for (const node of nodes || []) {
    if (isBudgetLine(node)) {
      if (onLine(node)) return true;
    } else if (isBudgetGroup(node)) {
      if (walkLines(node.items, onLine)) return true;
    }
  }
  return false;
}

/**
 * Checks whether `code` collides (case-insensitive) with any budget line,
 * out-of-budget technical code, section subaccount, or sub-budget in the same fiscal year.
 */
export function findCrossModuleCodeConflict(params: FindCodeConflictParams): CodeConflictInfo | null {
  const clean = (params.code || '').trim();
  const targetLower = clean.toLowerCase();
  if (!targetLower) return null;

  const exclLineLower = (params.excludeBudgetLineCode || '').trim().toLowerCase();
  const exclOobLower = (params.excludeOobCode || '').trim().toLowerCase();

  const categorySources: DynamicBudgetCategory[][] = [];
  if (params.categories && params.categories.length > 0) {
    categorySources.push(params.categories);
  } else if (params.budget?.categories) {
    categorySources.push(params.budget.categories);
  }
  if (!params.categories && params.budget?.draftAmendment?.draftCategories) {
    categorySources.push(params.budget.draftAmendment.draftCategories);
  }

  for (const cats of categorySources) {
    for (const cat of cats) {
      for (const [secType, secItems] of [
        ['REVENUE', cat.revenues?.items] as const,
        ['EXPENSE', cat.expenses?.items] as const
      ]) {
        let hit: BudgetLineItem | null = null;
        walkLines(secItems, (line) => {
          const lnLower = (line.code || '').trim().toLowerCase();
          if (!lnLower || lnLower !== targetLower) return false;
          if (
            exclLineLower &&
            lnLower === exclLineLower &&
            (!params.excludeBudgetLineType || (line.type || secType) === params.excludeBudgetLineType)
          ) {
            return false;
          }
          hit = line;
          return true;
        });
        if (hit) {
          const lineRef = hit as BudgetLineItem;
          const name = params.isEn
            ? (lineRef.name?.en || lineRef.name?.pl || lineRef.code)
            : (lineRef.name?.pl || lineRef.name?.en || lineRef.code);
          return { code: clean, ownerKind: 'BUDGET_LINE', ownerName: name };
        }
      }
    }
  }

  for (const oob of params.budget?.outOfBudgetCodes || []) {
    const oobLower = (oob.code || '').trim().toLowerCase();
    if (!oobLower || oobLower !== targetLower) continue;
    if (exclOobLower && oobLower === exclOobLower) continue;
    return {
      code: clean,
      ownerKind: 'OUT_OF_BUDGET',
      ownerName: oob.name || oob.code
    };
  }

  for (const sec of params.sections || []) {
    if (params.excludeSectionId && sec.id === params.excludeSectionId) continue;
    const secCode = (sec.sectionCode || (sec as any).code || '').trim();
    if (secCode.toLowerCase() === targetLower) {
      return {
        code: clean,
        ownerKind: 'SECTION',
        ownerName: sec.sectionName || secCode
      };
    }
  }

  for (const mtg of params.meetings || []) {
    if (params.excludeMeetingId && mtg.id === params.excludeMeetingId) continue;
    if (mtg.subBudgetKind === 'GROUP') {
      for (const ln of mtg.lines || []) {
        const lnCode = (ln.code || '').trim();
        if (lnCode && lnCode.toLowerCase() === targetLower) {
          return {
            code: clean,
            ownerKind: 'SUB_BUDGET',
            ownerName: `${mtg.name || ''} → ${ln.name || lnCode}`
          };
        }
      }
      continue;
    }
    const mtgCode = (mtg.code || '').trim();
    if (mtgCode.toLowerCase() === targetLower) {
      return {
        code: clean,
        ownerKind: 'SUB_BUDGET',
        ownerName: mtg.name || mtgCode
      };
    }
  }

  return null;
}

export function formatCodeConflictMessage(
  translate: TranslateService,
  conflict: CodeConflictInfo
): string {
  const ownerKind = translate.instant(`FINANCES.CODE_OWNER.${conflict.ownerKind}`);
  return translate.instant('FINANCES.CODE_DUPLICATE_CONFLICT', {
    code: conflict.code,
    ownerKind,
    ownerName: conflict.ownerName
  });
}
