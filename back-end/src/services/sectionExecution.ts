import { DynamoDB } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import {
  applySectionExecutionForYear,
  extractDelegationLinkedTransactions,
  extractDocumentLinkedTransactions,
  getSectionDelegationAmount,
  isDocumentInSectionYear,
  LinkedTransactionSummary,
  projectSectionsForYear,
  resolveSectionDocAllocationAmount,
  YearSectionInputs
} from '../models/section-execution.util';
import {
  DelegationRecord,
  InternalTransfer,
  SectionProfileRecord,
  SectionSubAccount,
  getSectionOriginYear
} from '../models/subledgers.model';
import { querySubledgersByType } from '../utils/ddbHelpers';

export {
  applySectionExecutionForYear,
  extractDelegationLinkedTransactions,
  extractDocumentLinkedTransactions,
  getSectionDelegationAmount,
  isDocumentInSectionYear,
  LinkedTransactionSummary,
  resolveSectionDocAllocationAmount,
  YearSectionInputs
};

/**
 * Loads all sections across `years` from DynamoDB, merges section profiles, and computes chained live balances
 * from the earliest year upwards (including coded documents across adjacent year partitions).
 */
export async function loadAndComputeSectionsAcrossYears(params: {
  ddb: DynamoDB;
  tables: { subledgers: string; transactions: string; documents?: string; budgets?: string };
  years: number[];
  profileMap: Map<string, SectionProfileRecord>;
  isGrossMode?: boolean;
}): Promise<SectionSubAccount[]> {
  const { ddb, tables, years, profileMap, isGrossMode } = params;
  const sortedYears = Array.from(new Set(years)).filter((y) => y > 0).sort((a, b) => a - b);
  if (sortedYears.length === 0) return [];

  let rawAllSections = await querySubledgersByType(ddb, tables.subledgers, 'sections');
  if (!rawAllSections || rawAllSections.length === 0) {
    // Fallback for test doubles/environments that only index `byYearType` without `bySubledgerType`
    const perYearLists = await Promise.all(
      sortedYears.map((yr) =>
        ddb
          .query({
            TableName: tables.subledgers,
            IndexName: 'byYearType',
            KeyConditionExpression: '#yr = :year AND #tp = :type',
            ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':year': yr, ':type': 'sections' }
          })
          .catch(() => [])
      )
    );
    rawAllSections = perYearLists.flat();
  }
  const allSectionRecords = (rawAllSections || []).map((raw: any) => new SectionSubAccount(raw));

  let minYear = sortedYears[0];
  const maxYear = sortedYears[sortedYears.length - 1];
  for (const sec of allSectionRecords) {
    const oy = getSectionOriginYear(sec);
    if (oy > 0 && oy < minYear) minYear = oy;
  }
  const computeYears: number[] = [];
  for (let y = minYear; y <= maxYear; y++) {
    computeYears.push(y);
  }

  const docYearsNeeded = new Set<number>();
  for (const yr of computeYears) {
    if (yr - 1 > 1990) docYearsNeeded.add(yr - 1);
    docYearsNeeded.add(yr);
    docYearsNeeded.add(yr + 1);
  }

  const docsPromise = tables.documents
    ? Promise.all(
        Array.from(docYearsNeeded).map((yr) =>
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
    : Promise.resolve([] as any[][]);

  const yearsPromise = Promise.all(
    computeYears.map(async (yr) => {
      const [rawTxs, rawTransfers, rawDelegations, budgetData] = await Promise.all([
        ddb
          .query({
            TableName: tables.transactions,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': yr }
          })
          .catch(() => []),
        ddb
          .query({
            TableName: tables.subledgers,
            IndexName: 'byYearType',
            KeyConditionExpression: '#yr = :year AND #tp = :type',
            ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':year': yr, ':type': 'transfers' }
          })
          .catch(() => []),
        ddb
          .query({
            TableName: tables.subledgers,
            IndexName: 'byYearType',
            KeyConditionExpression: '#yr = :year AND #tp = :type',
            ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
            ExpressionAttributeValues: { ':year': yr, ':type': 'delegations' }
          })
          .catch(() => []),
        tables.budgets
          ? ddb
              .get({
                TableName: tables.budgets,
                Key: { year: yr }
              })
              .catch(() => null)
          : Promise.resolve(null)
      ]);

      const mergedSections = projectSectionsForYear(allSectionRecords, yr, profileMap);

      return {
        year: yr,
        sections: mergedSections,
        transactions: (rawTxs || []).map((t: any) => new BankTransactionRecord(t)),
        transfers: (rawTransfers || []).map((tr: any) => new InternalTransfer(tr)),
        delegations: (rawDelegations || []).map((d: any) => new DelegationRecord(d)),
        isGrossMode: Boolean(isGrossMode),
        fallbackEurRate: Number(budgetData?.openingBalances?.eurExchangeRate) || 1
      };
    })
  );

  const [docLists, partialYearDataList] = await Promise.all([docsPromise, yearsPromise]);

  const allDocsById = new Map<string, DocumentRecord>();
  for (const list of docLists) {
    for (const rawD of list || []) {
      if (rawD?.id && !allDocsById.has(rawD.id)) {
        allDocsById.set(rawD.id, new DocumentRecord(rawD));
      }
    }
  }
  const allDocs = Array.from(allDocsById.values());

  const yearDataList: YearSectionInputs[] = partialYearDataList.map((yd) => ({
    ...yd,
    documents: allDocs
  }));

  const requestedYearSet = new Set(sortedYears);
  let prevSaldoMap = new Map<string, number>();
  const allComputed: SectionSubAccount[] = [];
  for (const yearInputs of yearDataList) {
    if (yearInputs.sections.length === 0) continue;
    const { computedSections, nextPrevSaldoMap } = applySectionExecutionForYear(yearInputs, prevSaldoMap);
    prevSaldoMap = nextPrevSaldoMap;
    if (requestedYearSet.has(yearInputs.year)) {
      allComputed.push(...computedSections);
    }
  }

  return allComputed;
}
