import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import { Configurations } from '../models/configurations.model';
import { assertYearOpenForMutation } from './closedYearGuard';
import { resolveNbpEurRatesForDates } from './nbpExchangeRate';
import { getDdbRecordOrNull } from '../utils/ddbHelpers';

export interface CashflowImportResult {
  imported: number;
  duplicates: number;
  items: BankTransactionRecord[];
}

export interface CashflowImportDeps {
  ddb: {
    get: (params: any) => Promise<any>;
    put: (params: any) => Promise<any>;
    query: (params: any) => Promise<any[]>;
  };
  transactionsTable: string;
  configurations: Configurations;
  resolveEurRates?: typeof resolveNbpEurRatesForDates;
  onStatusCode?: (status: number) => void;
}

/**
 * Imports parsed CSV bank transactions while deduplicating against existing records
 * by ID and by sequence-independent canonical fields (preserving balanceAfter to keep
 * distinct same-day identical transfers separate).
 */
export async function importCashflowTransactions(
  deps: CashflowImportDeps,
  body: { year?: any; transactions?: any[] }
): Promise<CashflowImportResult> {
  const { ddb, transactionsTable, configurations, onStatusCode } = deps;
  const resolveRates = deps.resolveEurRates || resolveNbpEurRatesForDates;

  const defaultYear = parseInt(body?.year, 10) || new Date().getFullYear();
  assertYearOpenForMutation(configurations, defaultYear, onStatusCode);
  const rawList: any[] = Array.isArray(body?.transactions) ? body.transactions : [];

  let imported = 0;
  let duplicates = 0;
  const savedItems: BankTransactionRecord[] = [];

  const eurDates = rawList
    .filter((item) => String(item?.currency || '').toUpperCase() === 'EUR')
    .map((item) => String(item?.bookingDate || item?.operationDate || item?.valueDate || '').substring(0, 10))
    .filter(Boolean);
  const eurRatesMap = eurDates.length > 0
    ? await resolveRates(eurDates).catch(() => new Map())
    : new Map();

  const loadedYears = new Set<number>();
  const existingIds = new Set<string>();
  const existingDedupKeys = new Set<string>();

  const ensureYearLoaded = async (txYear: number): Promise<void> => {
    if (loadedYears.has(txYear)) return;
    loadedYears.add(txYear);
    const yearItems: any[] = await ddb.query({
      TableName: transactionsTable,
      IndexName: 'byYear',
      KeyConditionExpression: '#yr = :year',
      ExpressionAttributeNames: { '#yr': 'year' },
      ExpressionAttributeValues: { ':year': txYear }
    });

    for (const ex of yearItems || []) {
      if (ex?.id) existingIds.add(String(ex.id));
      existingDedupKeys.add(BankTransactionRecord.generateImportDeduplicationKey(ex));
    }
  };

  for (const item of rawList) {
    const partyName = BankTransactionRecord.fixPolishMojibake(item.partyName || item.counterparty || '');
    const transferTitle = BankTransactionRecord.fixPolishMojibake(item.transferTitle || item.title || '');
    const bookingDate = item.bookingDate || '';
    const operationDate = item.operationDate || item.valueDate || bookingDate;
    const amount = Number(item.amount) || 0;
    const partyAccount = item.partyAccount || '';
    const accountIban = item.accountIban || '';
    const balanceAfter = Number(item.balanceAfter) || 0;
    const statementSequenceNumber = Number(item.statementSequenceNumber) || 0;
    const txYear = parseInt(String(bookingDate).split('-')[0], 10) || item.year || defaultYear;
    assertYearOpenForMutation(configurations, txYear, onStatusCode);

    await ensureYearLoaded(txYear);

    const hash = item.id || BankTransactionRecord.generateHash(
      accountIban,
      bookingDate,
      operationDate,
      amount,
      transferTitle,
      partyAccount || partyName,
      balanceAfter
    );
    const dedupKey = BankTransactionRecord.generateImportDeduplicationKey({
      accountIban,
      bookingDate,
      operationDate,
      amount,
      transferTitle,
      partyAccount,
      partyName,
      balanceAfter
    });

    let isDuplicate = existingIds.has(hash) || existingDedupKeys.has(dedupKey);
    if (!isDuplicate) {
      const existingById = await getDdbRecordOrNull(ddb, {
        TableName: transactionsTable,
        Key: { id: hash }
      });
      if (existingById) {
        isDuplicate = true;
        existingIds.add(hash);
      }
    }

    if (isDuplicate) {
      duplicates++;
      continue;
    }

    const txCurrency = item.currency === 'EUR' ? 'EUR' : 'PLN';
    const fxBaseDate = String(bookingDate || operationDate || '').substring(0, 10);
    const resolvedFx = txCurrency === 'EUR' && fxBaseDate ? eurRatesMap.get(fxBaseDate) : null;
    const newRecord = new BankTransactionRecord({
      ...item,
      id: hash,
      year: txYear,
      deduplicationHash: hash,
      accountIban,
      partyName,
      partyAccount,
      transferTitle,
      bookingDate,
      operationDate,
      amount,
      direction: amount >= 0 ? 'INFLOW' : 'OUTFLOW',
      currency: txCurrency,
      ...(resolvedFx ? { exchangeRate: resolvedFx.rate, exchangeDate: resolvedFx.date } : {}),
      balanceAfter,
      statementSequenceNumber,
      reconciliationStatus: item.reconciliationStatus || 'UNLINKED',
      settlements: item.settlements || [],
      directBudgetCode: item.directBudgetCode || '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await ddb.put({
      TableName: transactionsTable,
      Item: newRecord
    });
    existingIds.add(hash);
    existingDedupKeys.add(dedupKey);
    imported++;
    savedItems.push(newRecord);
  }

  return {
    imported,
    duplicates,
    items: savedItems
  };
}
