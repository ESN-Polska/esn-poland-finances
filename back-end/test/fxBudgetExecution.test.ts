import test from 'node:test';
import * as assert from 'node:assert';

import {
  clearNbpRateCache,
  findLastRateBeforeDate,
  resolveNbpEurRateBeforeDate,
  resolveNbpEurRatesForDates
} from '../src/services/nbpExchangeRate';
import { applyLiveBudgetExecution, applyLiveSubBudgetsExecution } from '../src/services/budgetExecution';
import {
  invalidateBudgetExecutionCache,
  invalidateBudgetExecutionCacheForAllYears,
  loadOrComputeLiveBudgetExecution,
  loadOrComputeLiveSubBudgetsExecution,
  loadOrComputeSectionsAcrossYearsCached
} from '../src/services/budgetExecutionCache';
import { SectionProfileRecord, SectionSubAccount } from '../src/models/subledgers.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { AnnualBudget } from '../src/models/annual-budget.model';
import { Configurations } from '../src/models/configurations.model';
import {
  getTermDepositYearAmounts,
  isTermDepositVisibleInYear,
  MeetingRecord,
  TermDeposit
} from '../src/models/subledgers.model';

test('NBP rate resolution selects last working day strictly before target date', async () => {
  clearNbpRateCache();

  const sampleRates = [
    { effectiveDate: '2026-04-29', mid: 4.21 },
    { effectiveDate: '2026-04-30', mid: 4.25 },
    { effectiveDate: '2026-05-04', mid: 4.39 }
  ];

  // Even if 2026-05-04 is present, for targetDate 2026-05-04 we must pick 2026-04-30
  const directPick = findLastRateBeforeDate(sampleRates, '2026-05-04');
  assert.deepStrictEqual(directPick, { rate: 4.25, date: '2026-04-30' });

  let requestedWindows: Array<{ start: string; end: string }> = [];
  const resolved = await resolveNbpEurRateBeforeDate('2026-05-04', {
    todayIso: '2026-12-02',
    fetcher: async (start, end) => {
      requestedWindows.push({ start, end });
      return sampleRates.filter((r) => r.effectiveDate >= start && r.effectiveDate <= end);
    }
  });

  assert.deepStrictEqual(resolved, { rate: 4.25, date: '2026-04-30' });
  assert.strictEqual(requestedWindows.length, 1);
  assert.strictEqual(requestedWindows[0].end, '2026-05-03');
});

test('Batch NBP rate resolver chunks ranges into <= 90 day windows', async () => {
  clearNbpRateCache();

  const calls: Array<{ start: string; end: string }> = [];
  const map = await resolveNbpEurRatesForDates(['2026-01-10', '2026-02-15', '2026-08-20'], {
    todayIso: '2026-12-02',
    fetcher: async (start, end) => {
      calls.push({ start, end });
      return [
        { effectiveDate: '2026-01-09', mid: 4.20 },
        { effectiveDate: '2026-02-13', mid: 4.28 },
        { effectiveDate: '2026-08-19', mid: 4.35 }
      ].filter((r) => r.effectiveDate >= start && r.effectiveDate <= end);
    }
  });

  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(map.get('2026-01-10'), { rate: 4.20, date: '2026-01-09' });
  assert.deepStrictEqual(map.get('2026-02-15'), { rate: 4.28, date: '2026-02-13' });
  assert.deepStrictEqual(map.get('2026-08-20'), { rate: 4.35, date: '2026-08-19' });
});

test('applyLiveBudgetExecution converts EUR documents by saleDate and direct-coded EUR transactions by bookingDate', async () => {
  const savedPuts: Array<{ TableName: string; Item: any }> = [];

  const mockDocs = [
    {
      id: 'doc_eur_1',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/EUR/1',
      issuedOn: '2026-05-10',
      saleDate: '2026-05-04',
      currency: 'EUR',
      grossAmount: 123,
      netAmount: 100,
      vatAmount: 23,
      codeAllocations: [
        {
          id: 'a1',
          linkedCode: 'travel',
          code: 'travel',
          allocatedGrossAmount: 123,
          allocatedNetAmount: 100
        }
      ]
    },
    {
      id: 'doc_pln_1',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/PLN/1',
      issuedOn: '2026-05-04',
      saleDate: '2026-05-04',
      currency: 'PLN',
      grossAmount: 246,
      netAmount: 200,
      vatAmount: 46,
      codeAllocations: [
        {
          id: 'a2',
          linkedCode: 'travel',
          code: 'travel',
          allocatedGrossAmount: 246,
          allocatedNetAmount: 200
        }
      ]
    }
  ];

  const mockTxs = [
    {
      id: 'tx_eur_direct',
      year: 2026,
      bookingDate: '2026-06-15',
      operationDate: '2026-06-14',
      currency: 'EUR',
      amount: -10,
      directBudgetCode: 'bank',
      directCodeSplits: [
        { id: 'sp1', code: 'bank', codeType: 'BUDGET_CODE', amount: 10 }
      ]
    },
    {
      id: 'tx_eur_linked_ignored',
      year: 2026,
      bookingDate: '2026-06-20',
      currency: 'EUR',
      amount: -123,
      settlements: [
        { settlementId: 's1', targetType: 'DOCUMENT', targetId: 'doc_eur_1', targetLabel: 'FV/EUR/1', allocatedAmount: 123 }
      ]
    }
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') {
        const yr = params.ExpressionAttributeValues?.[':year'];
        return yr === 2026 ? mockDocs : [];
      }
      if (params.TableName === 'txs') {
        return mockTxs;
      }
      return [];
    },
    put: async (params: any) => {
      savedPuts.push(params);
      return {};
    }
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    openingBalances: { eurExchangeRate: 4.00 },
    categories: [
      {
        id: 'cat1',
        name: { pl: 'Operacyjne', en: 'Operations' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'l1', code: 'travel', name: { pl: 'Podróże', en: 'Travel' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 },
            { id: 'l2', code: 'bank', name: { pl: 'Bank', en: 'Bank' }, type: 'EXPENSE', plannedAmount: 500, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  const configs = new Configurations({
    financesConfig: { budgetExecutionCalculationMode: 'NET' }
  });

  const resolvedRateCalls: string[] = [];
  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    budget,
    configs,
    undefined,
    async (dates) => {
      resolvedRateCalls.push(...dates);
      const map = new Map();
      map.set('2026-05-04', { rate: 4.25, date: '2026-04-30' });
      map.set('2026-06-15', { rate: 4.32, date: '2026-06-12' });
      return map;
    }
  );

  // travel = 100 EUR * 4.25 (425 PLN) + 200 PLN = 625 PLN
  // bank = 10 EUR * 4.32 = 43.20 PLN
  const allLines = budget.getAllLines();
  const travelLine = allLines.find((l) => l.code === 'travel');
  const bankLine = allLines.find((l) => l.code === 'bank');

  assert.strictEqual(travelLine?.actualAmount, 625);
  assert.strictEqual(bankLine?.actualAmount, 43.2);

  // Verify FX rate lookup used doc.saleDate (2026-05-04) and direct tx.bookingDate (2026-06-15), ignoring linked tx
  assert.deepStrictEqual(resolvedRateCalls.sort(), ['2026-05-04', '2026-06-15']);

  // [SEC-26] Verify live budget execution on GET computes FX rates in memory without mutating DynamoDB
  assert.strictEqual(savedPuts.length, 0);
});

test('applyLiveBudgetExecution routes sub-budget revenues to revenueBudgetCode and expenses to expenseBudgetCode', async () => {
  const mockDocs = [
    {
      id: 'doc_rev_na1',
      year: 2026,
      documentType: 'REVENUE',
      invoiceNumber: 'FV/REV/NA1',
      saleDate: '2026-05-05',
      currency: 'PLN',
      grossAmount: 1230,
      netAmount: 1000,
      vatAmount: 230,
      codeAllocations: [
        { id: 'a1', linkedCode: 'NA1', code: 'NA1', allocatedGrossAmount: 1230, allocatedNetAmount: 1000 }
      ]
    },
    {
      id: 'doc_cost_na1',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/COST/NA1',
      saleDate: '2026-05-06',
      currency: 'PLN',
      grossAmount: 615,
      netAmount: 500,
      vatAmount: 115,
      codeAllocations: [
        { id: 'a2', linkedCode: 'NA1', code: 'NA1', allocatedGrossAmount: 615, allocatedNetAmount: 500 }
      ]
    }
  ];

  const mockTxs = [
    {
      id: 'tx_rev_na1',
      year: 2026,
      bookingDate: '2026-05-07',
      currency: 'PLN',
      amount: 250,
      directBudgetCode: 'NA1'
    },
    {
      id: 'tx_exp_na1',
      year: 2026,
      bookingDate: '2026-05-08',
      currency: 'PLN',
      amount: -100,
      directBudgetCode: 'NA1'
    }
  ];

  const mockMeetings = [
    {
      id: 'm_na1',
      year: 2026,
      subledgerType: 'meetings',
      code: 'NA1',
      name: 'National Assembly',
      revenueBudgetCode: 'na_rev',
      expenseBudgetCode: 'na_exp',
      budgetCode: 'na_exp'
    }
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') {
        return params.ExpressionAttributeValues?.[':year'] === 2026 ? mockDocs : [];
      }
      if (params.TableName === 'txs') return mockTxs;
      if (params.TableName === 'sub' && params.ExpressionAttributeValues?.[':type'] === 'meetings') {
        return mockMeetings;
      }
      return [];
    },
    put: async () => ({})
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'cat_na',
        name: { pl: 'NA', en: 'NA' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            { id: 'lr', code: 'na_rev', name: { pl: 'Przychody NA', en: 'NA Revenues' }, type: 'REVENUE', plannedAmount: 2000, actualAmount: 0 }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'le', code: 'na_exp', name: { pl: 'Koszty NA', en: 'NA Expenses' }, type: 'EXPENSE', plannedAmount: 1500, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  const configs = new Configurations({
    financesConfig: { budgetExecutionCalculationMode: 'NET' }
  });

  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    budget,
    configs
  );

  const allLines = budget.getAllLines();
  const revLine = allLines.find((l) => l.code === 'na_rev');
  const expLine = allLines.find((l) => l.code === 'na_exp');

  // na_rev = 1000 (doc) + 250 (tx) = 1250
  // na_exp = 500 (doc) + 100 (tx) = 600
  assert.strictEqual(revLine?.actualAmount, 1250);
  assert.strictEqual(expLine?.actualAmount, 600);
});

test('applyLiveBudgetExecution and applyLiveSubBudgetsExecution include internal transfers consistently', async () => {
  const mockDocs = [
    {
      id: 'doc_merch',
      year: 2026,
      documentType: 'COST',
      saleDate: '2026-04-10',
      currency: 'PLN',
      grossAmount: 500,
      netAmount: 500,
      vatAmount: 0,
      codeAllocations: [{ id: 'a1', linkedCode: 'merch', code: 'merch', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
    }
  ];

  const mockMeetings = [
    {
      id: 'm_na1',
      year: 2026,
      subledgerType: 'meetings',
      code: 'NA1',
      name: 'NA1',
      revenueBudgetCode: 'na_rev',
      expenseBudgetCode: 'na_exp',
      budgetCode: 'na_exp'
    }
  ];

  const mockTransfers = [
    // Section covers 200 PLN of merch expense -> merch actual expense drops by 200 (500 -> 300)
    { id: 'tr1', year: 2026, date: '2026-04-12', fromBudgetCode: 'sAGH', toBudgetCode: 'merch', amount: 200 },
    // Budget expense line grants 150 PLN to section -> grants actual expense increases by 150
    { id: 'tr2', year: 2026, date: '2026-04-13', fromBudgetCode: 'grants', toBudgetCode: 'sAGH', amount: 150 },
    // Section pays 300 PLN to sub-budget NA1 -> NA1 totalRevenue +300, na_rev +300
    { id: 'tr3', year: 2026, date: '2026-04-14', fromBudgetCode: 'sAGH', toBudgetCode: 'NA1', amount: 300 },
    // Sub-budget NA1 transfers 100 PLN to section -> NA1 totalCost +100, na_exp +100
    { id: 'tr4', year: 2026, date: '2026-04-15', fromBudgetCode: 'NA1', toBudgetCode: 'sAGH', amount: 100 },
    // Expense line A transfers 50 PLN to expense line B -> A +50, B -50 (net 0)
    { id: 'tr5', year: 2026, date: '2026-04-16', fromBudgetCode: 'grants', toBudgetCode: 'merch', amount: 50 }
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') return params.ExpressionAttributeValues?.[':year'] === 2026 ? mockDocs : [];
      if (params.TableName === 'sub') {
        const tp = params.ExpressionAttributeValues?.[':type'];
        if (tp === 'meetings') return mockMeetings;
        if (tp === 'transfers') return mockTransfers;
      }
      return [];
    },
    put: async () => ({})
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'cat1',
        name: { pl: 'Główna', en: 'Main' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            { id: 'r1', code: 'na_rev', name: { pl: 'NA Rev', en: 'NA Rev' }, type: 'REVENUE', plannedAmount: 1000, actualAmount: 0 }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'e1', code: 'merch', name: { pl: 'Merch', en: 'Merch' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 },
            { id: 'e2', code: 'grants', name: { pl: 'Grants', en: 'Grants' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 },
            { id: 'e3', code: 'na_exp', name: { pl: 'NA Exp', en: 'NA Exp' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  const configs = new Configurations({
    financesConfig: { budgetExecutionCalculationMode: 'NET' }
  });

  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    budget,
    configs
  );

  const lines = budget.getAllLines();
  assert.strictEqual(lines.find((l) => l.code === 'merch')?.actualAmount, 250); // 500 - 200 - 50
  assert.strictEqual(lines.find((l) => l.code === 'grants')?.actualAmount, 200); // 150 + 50
  assert.strictEqual(lines.find((l) => l.code === 'na_rev')?.actualAmount, 300); // +300 from tr3
  assert.strictEqual(lines.find((l) => l.code === 'na_exp')?.actualAmount, 100); // +100 from tr4

  const meetings = mockMeetings.map((m) => new MeetingRecord(m));
  await applyLiveSubBudgetsExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    meetings,
    2026,
    1,
    configs
  );

  assert.strictEqual(meetings[0].totalRevenue, 300);
  assert.strictEqual(meetings[0].totalCost, 100);
  assert.strictEqual(meetings[0].actualResult, 200);
});

test('TermDeposit supports dynamic capitalization intervals and carries active deposits across years', () => {
  const activeDeposit = new TermDeposit({
    id: 'dep_active',
    year: 2025,
    bankName: '3M Rolling',
    principalAmount: 10000,
    currency: 'PLN',
    interestRate: 1.5,
    capitalizationIntervalUnit: 'MONTHS',
    capitalizationIntervalValue: 3,
    startDate: '2025-10-01',
    maturityDate: '2026-10-01',
    capitalizations: [
      { date: '2026-01-01', ratePct: 1.5, amount: 150, isSettled: true },
      { date: '2026-04-01', ratePct: 1.25, amount: 125, isSettled: false }
    ],
    status: 'ACTIVE'
  });

  assert.strictEqual(activeDeposit.capitalizationIntervalUnit, 'MONTHS');
  assert.strictEqual(activeDeposit.capitalizationIntervalValue, 3);
  assert.strictEqual(activeDeposit.capitalizedInterest, 275);
  assert.strictEqual(activeDeposit.currentBalance, 10275);
  assert.strictEqual(isTermDepositVisibleInYear(activeDeposit, 2024), false);
  assert.strictEqual(isTermDepositVisibleInYear(activeDeposit, 2025), true);
  assert.strictEqual(isTermDepositVisibleInYear(activeDeposit, 2026), true);
  assert.strictEqual(isTermDepositVisibleInYear(activeDeposit, 2027), true);

  const maturedIn2026 = new TermDeposit({
    id: 'dep_matured',
    year: 2025,
    principalAmount: 5000,
    capitalizedInterest: 200,
    startDate: '2025-10-01',
    maturityDate: '2026-04-01',
    endedAtYear: 2026,
    status: 'MATURED'
  });
  assert.strictEqual(maturedIn2026.currentBalance, 0);
  assert.strictEqual(isTermDepositVisibleInYear(maturedIn2026, 2025), true);
  assert.strictEqual(isTermDepositVisibleInYear(maturedIn2026, 2026), true);
  assert.strictEqual(isTermDepositVisibleInYear(maturedIn2026, 2027), false);

  const brokenEarly = new TermDeposit({
    id: 'dep_broken',
    year: 2025,
    startDate: '2025-06-01',
    maturityDate: '2028-06-01',
    endedAtYear: 2026,
    status: 'BROKEN'
  });
  assert.strictEqual(isTermDepositVisibleInYear(brokenEarly, 2025), true);
  assert.strictEqual(isTermDepositVisibleInYear(brokenEarly, 2026), true);
  assert.strictEqual(isTermDepositVisibleInYear(brokenEarly, 2027), false);

  const legacyQuarterly = new TermDeposit({
    id: 'dep_legacy',
    year: 2025,
    capitalizationPeriod: 'QUARTERLY',
    capitalizations: [{ date: '2025-09-01', ratePct: 1.1, amount: 110 }]
  });
  assert.strictEqual(legacyQuarterly.capitalizationIntervalUnit, 'MONTHS');
  assert.strictEqual(legacyQuarterly.capitalizationIntervalValue, 3);
});

test('applyLiveBudgetExecution credits term deposit capitalization interest to depositsInterestBudgetLineCode', async () => {
  const mockDeposits = [
    {
      id: 'dep_2023_rolling',
      subledgerType: 'deposits',
      year: 2023,
      bankName: 'Long-running 3M deposit',
      principalAmount: 124885.59,
      currency: 'PLN',
      status: 'ACTIVE',
      startDate: '2023-05-15',
      capitalizations: [
        { date: '2025-12-15', amount: 650, isSettled: true },
        { date: '2026-03-15', amount: 400, isSettled: true },
        { date: '2026-06-15', amount: 378.4, isSettled: true },
        { date: '2026-12-15', amount: 0, isSettled: false }
      ]
    },
    {
      id: 'dep_eur_matured',
      subledgerType: 'deposits',
      year: 2026,
      bankName: 'EUR Deposit',
      principalAmount: 1000,
      currency: 'EUR',
      status: 'MATURED',
      startDate: '2026-01-10',
      maturityDate: '2026-04-10',
      endedAtYear: 2026,
      capitalizedInterest: 100
    }
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'sub' && params.IndexName === 'bySubledgerType' && params.ExpressionAttributeValues?.[':type'] === 'deposits') {
        return mockDeposits;
      }
      return [];
    },
    put: async () => ({})
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    depositsInterestBudgetLineCode: 'odsetki',
    openingBalances: { eurExchangeRate: 4.1 },
    categories: [
      {
        id: 'cat_fin',
        name: { pl: 'Finansowe', en: 'Financial' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            { id: 'rev_int', code: 'odsetki', name: { pl: 'Odsetki bankowe', en: 'Bank Interest' }, type: 'REVENUE', plannedAmount: 1500, actualAmount: 0 }
          ]
        },
        expenses: { enabled: false, type: 'EXPENSE', items: [] }
      }
    ]
  });

  const rateResolver = async (dates: string[]) => {
    const map = new Map<string, any>();
    for (const d of dates) {
      map.set(d, d === '2026-04-10' ? { rate: 4.25, date: '2026-04-09' } : null);
    }
    return map;
  };

  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    budget,
    new Configurations(),
    undefined,
    rateResolver
  );

  const intLine = budget.getAllLines().find((l) => l.code === 'odsetki');
  // 2026 PLN settled: 400 + 378.40 = 778.40; 2026 EUR: 100 * 4.25 = 425.00; 2025 excluded -> total 1203.40
  assert.strictEqual(intLine?.actualAmount, 1203.4);

  // Per-year deposit roll-forward view: 2026 vs 2027 opening principal and year-only interest
  const multiYearDep = new TermDeposit({
    id: 'dep_roll',
    year: 2026,
    principalAmount: 124885.59,
    currency: 'PLN',
    status: 'ACTIVE',
    startDate: '2026-01-01',
    capitalizations: [
      { date: '2026-06-15', amount: 400, isSettled: true },
      { date: '2026-12-15', amount: 378.4, isSettled: true },
      { date: '2027-06-15', amount: 410, isSettled: true },
      { date: '2027-12-15', amount: 0, isSettled: false }
    ]
  });

  assert.deepStrictEqual(getTermDepositYearAmounts(multiYearDep, 2026), {
    openingPrincipal: 124885.59,
    yearInterest: 778.4,
    currentBalance: 125663.99
  });
  assert.deepStrictEqual(getTermDepositYearAmounts(multiYearDep, 2027), {
    openingPrincipal: 125663.99,
    yearInterest: 410,
    currentBalance: 126073.99
  });
});

test('applyLiveBudgetExecution uses gross amount for COST documents with isVatDeductible === false in NET mode', async () => {
  const mockDocs = [
    {
      id: 'doc_deductible',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/DED/1',
      saleDate: '2026-05-04',
      currency: 'PLN',
      grossAmount: 123,
      netAmount: 100,
      vatAmount: 23,
      isVatDeductible: true,
      codeAllocations: [
        { id: 'a1', linkedCode: 'office', code: 'office', allocatedGrossAmount: 123, allocatedNetAmount: 100 }
      ]
    },
    {
      id: 'doc_nondeductible',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/NONDED/1',
      saleDate: '2026-05-05',
      currency: 'PLN',
      grossAmount: 246,
      netAmount: 200,
      vatAmount: 46,
      isVatDeductible: false,
      codeAllocations: [
        { id: 'a2', linkedCode: 'office', code: 'office', allocatedGrossAmount: 246, allocatedNetAmount: 200 }
      ]
    }
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') {
        const yr = params.ExpressionAttributeValues?.[':year'];
        return yr === 2026 ? mockDocs : [];
      }
      return [];
    }
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'cat1',
        name: { pl: 'Koszty', en: 'Costs' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'l1', code: 'office', name: { pl: 'Biuro', en: 'Office' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  const configs = new Configurations({
    financesConfig: { budgetExecutionCalculationMode: 'NET' }
  });

  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    budget,
    configs
  );

  // 100 PLN (deductible -> net) + 246 PLN (non-deductible -> gross) = 346 PLN
  const officeLine = budget.getAllLines().find((l) => l.code === 'office');
  assert.strictEqual(officeLine?.actualAmount, 346);
});

test('Fiscal daily reports codeAllocations contribute to REVENUE budget lines and sub-budgets', async () => {
  const mockFiscal = [
    {
      id: 'fisc_2026_5',
      year: 2026,
      monthKey: '2026-05',
      dailyReports: [
        {
          id: 'dr_1',
          saleDate: '2026-05-10',
          printDate: '2026-05-10',
          reportNumber: '01/05',
          grossAmount: 246,
          vatAmount: 46,
          netAmount: 200,
          codeAllocations: [
            { id: 'a1', code: 'merch', linkedCode: 'merch', allocatedGrossAmount: 123, allocatedNetAmount: 100 },
            { id: 'a2', code: 'np2026', linkedCode: 'np2026', allocatedGrossAmount: 123, allocatedNetAmount: 100 }
          ]
        }
      ]
    }
  ];

  const mockMeetings = [
    new MeetingRecord({
      id: 'm1',
      year: 2026,
      code: 'np2026',
      name: 'NP 2026',
      revenueBudgetCode: 'events_rev',
      expenseBudgetCode: 'events_exp'
    })
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'fiscal') return mockFiscal;
      if (params.TableName === 'sub' && params.ExpressionAttributeValues?.[':type'] === 'meetings') {
        return mockMeetings;
      }
      return [];
    },
    scan: async () => []
  } as any;

  const makeBudget = () =>
    new AnnualBudget({
      year: 2026,
      categories: [
        {
          id: 'cat1',
          name: { pl: 'Przychody', en: 'Revenues' },
          revenues: {
            enabled: true,
            type: 'REVENUE',
            items: [
              { id: 'r1', code: 'merch', name: { pl: 'Merch', en: 'Merch' }, type: 'REVENUE', plannedAmount: 500, actualAmount: 0 },
              { id: 'r2', code: 'events_rev', name: { pl: 'Wydarzenia', en: 'Events' }, type: 'REVENUE', plannedAmount: 500, actualAmount: 0 }
            ]
          }
        }
      ]
    });

  // NET mode
  const netBudget = makeBudget();
  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub', fiscalReports: 'fiscal' },
    netBudget,
    new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } })
  );
  assert.strictEqual(netBudget.getAllLines().find((l) => l.code === 'merch')?.actualAmount, 100);
  assert.strictEqual(netBudget.getAllLines().find((l) => l.code === 'events_rev')?.actualAmount, 100);

  // GROSS mode
  const grossBudget = makeBudget();
  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub', fiscalReports: 'fiscal' },
    grossBudget,
    new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'GROSS' } })
  );
  assert.strictEqual(grossBudget.getAllLines().find((l) => l.code === 'merch')?.actualAmount, 123);
  assert.strictEqual(grossBudget.getAllLines().find((l) => l.code === 'events_rev')?.actualAmount, 123);

  // Sub-budget (Meeting) revenue
  const [computedMeeting] = await applyLiveSubBudgetsExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub', fiscalReports: 'fiscal' },
    [new MeetingRecord(mockMeetings[0])],
    2026,
    1,
    new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } })
  );
  assert.strictEqual(computedMeeting.totalRevenue, 100);
});

test('applyLiveBudgetExecution computes net assigned funds for outOfBudgetCodes', async () => {
  const mockDocs = [
    {
      id: 'd_vat_cost',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/VAT/1',
      issuedOn: '2026-03-01',
      saleDate: '2026-03-01',
      currency: 'PLN',
      grossAmount: 200,
      netAmount: 200,
      vatAmount: 0,
      codeAllocations: [{ id: 'a1', code: 'vat', linkedCode: 'vat', allocatedGrossAmount: 200, allocatedNetAmount: 200 }]
    },
    {
      id: 'd_vat_rev',
      year: 2026,
      documentType: 'REVENUE',
      invoiceNumber: 'FV/VAT/2',
      issuedOn: '2026-03-15',
      saleDate: '2026-03-15',
      currency: 'PLN',
      grossAmount: 500,
      netAmount: 500,
      vatAmount: 0,
      codeAllocations: [{ id: 'a2', code: 'vat', linkedCode: 'vat', allocatedGrossAmount: 500, allocatedNetAmount: 500 }]
    }
  ];

  const mockTxs = [
    {
      id: 'tx_vat_1',
      year: 2026,
      bookingDate: '2026-04-01',
      amount: -50,
      currency: 'PLN',
      directCodeSplits: [{ id: 'sp1', code: 'vat', codeType: 'OUT_OF_BUDGET_CODE', amount: 50 }]
    }
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') return params.ExpressionAttributeValues?.[':year'] === 2026 ? mockDocs : [];
      if (params.TableName === 'txs') return mockTxs;
      return [];
    },
    scan: async () => []
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    outOfBudgetCodes: [{ code: 'vat', name: 'VAT', isActive: true }]
  });

  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub' },
    budget,
    new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } })
  );

  // +500 (rev) - 200 (cost) - 50 (outflow direct split) = 250
  assert.strictEqual(budget.outOfBudgetCodes?.[0].actualAmount, 250);
});

test('applyLiveBudgetExecution and applyLiveSubBudgetsExecution aggregate GROUP sub-budgets across lines, overrides, and inactive terms', async () => {
  const mockDocs = [
    {
      id: 'd_pr_1',
      year: 2026,
      documentType: 'COST',
      saleDate: '2026-02-15',
      currency: 'PLN',
      grossAmount: 300,
      netAmount: 300,
      vatAmount: 0,
      codeAllocations: [{ id: 'a1', code: 'pr-ads', linkedCode: 'pr-ads', allocatedGrossAmount: 300, allocatedNetAmount: 300 }]
    },
    {
      id: 'd_pr_2',
      year: 2026,
      documentType: 'COST',
      saleDate: '2026-08-20',
      currency: 'PLN',
      grossAmount: 450,
      netAmount: 450,
      vatAmount: 0,
      codeAllocations: [{ id: 'a2', code: 'pr-merch', linkedCode: 'pr-merch', allocatedGrossAmount: 450, allocatedNetAmount: 450 }]
    }
  ];

  const mockDelegations = [
    {
      id: 'del_kr',
      year: 2026,
      sequenceNumber: '01/03/2026',
      recipientName: 'Audit Member',
      settledDate: '2026-03-10',
      ticketsAmount: 120,
      otherExpensesAmount: 30,
      diemAmount: 0,
      expensesBudgetCode: 'kr-audit'
    }
  ];

  const mockMeetings = [
    new MeetingRecord({
      id: 'm_pr_h1',
      year: 2026,
      subBudgetKind: 'GROUP',
      name: 'PR Coordinator H1',
      ownerName: 'Jan Kowalski',
      termPeriod: 'H1',
      isActive: false, // inactive H1 must still count toward yearly execution!
      expenseBudgetCode: 'pr_ops',
      lines: [
        { id: 'ln1', code: 'pr-ads', name: 'Social Media Ads', plannedAmount: 500 },
        { id: 'ln2', code: 'pr-merch', name: 'Rollups & Print', plannedAmount: 600, expenseBudgetCode: 'print_ops' }
      ]
    }),
    new MeetingRecord({
      id: 'm_kr',
      year: 2026,
      subBudgetKind: 'GROUP',
      name: 'Audit Board (KR)',
      termPeriod: 'FULL_YEAR',
      isActive: true,
      expenseBudgetCode: 'kr_ops',
      lines: [
        { id: 'ln3', code: 'kr-audit', name: 'Audit Travel', plannedAmount: 400 }
      ]
    })
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') return params.ExpressionAttributeValues?.[':year'] === 2026 ? mockDocs : [];
      if (params.TableName === 'sub') {
        const tp = params.ExpressionAttributeValues?.[':type'];
        if (tp === 'meetings') return mockMeetings;
        if (tp === 'delegations') return mockDelegations;
      }
      return [];
    },
    scan: async () => [],
    put: async () => ({})
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'c1',
        number: 1,
        name: { pl: 'Operacyjne', en: 'Operations' },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'le1', code: 'pr_ops', name: { pl: 'PR', en: 'PR' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 },
            { id: 'le2', code: 'print_ops', name: { pl: 'Druk', en: 'Print' }, type: 'EXPENSE', plannedAmount: 800, actualAmount: 0 },
            { id: 'le3', code: 'kr_ops', name: { pl: 'KR', en: 'Audit Board' }, type: 'EXPENSE', plannedAmount: 500, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  const configs = new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } });
  const tables = { documents: 'docs', transactions: 'txs', subledgers: 'sub' };

  await applyLiveBudgetExecution(mockDdb, tables, budget, configs);
  const lines = budget.getAllLines();
  assert.strictEqual(lines.find((l) => l.code === 'pr_ops')?.actualAmount, 300);
  assert.strictEqual(lines.find((l) => l.code === 'print_ops')?.actualAmount, 450);
  assert.strictEqual(lines.find((l) => l.code === 'kr_ops')?.actualAmount, 150);

  const computedMeetings = await applyLiveSubBudgetsExecution(mockDdb, tables, mockMeetings, 2026, 1, configs);
  const prH1 = computedMeetings.find((m) => m.id === 'm_pr_h1')!;
  assert.strictEqual(prH1.totalRevenue, 0);
  assert.strictEqual(prH1.plannedAmount, 1100);
  assert.strictEqual(prH1.totalCost, 750);
  assert.strictEqual(prH1.lines[0].actualAmount, 300);
  assert.strictEqual(prH1.lines[1].actualAmount, 450);

  const kr = computedMeetings.find((m) => m.id === 'm_kr')!;
  assert.strictEqual(kr.totalCost, 150);
  assert.strictEqual(kr.plannedAmount, 400);
});

test('applyLiveBudgetExecution nets negative correction allocations and keeps full amounts on compensated documents', async () => {
  const mockDocs = [
    new DocumentRecord({
      id: 'd_base',
      year: 2026,
      documentType: 'COST',
      currency: 'PLN',
      saleDate: '2026-06-01',
      grossAmount: 1230,
      vatAmount: 230,
      netAmount: 1000,
      codeAllocations: [{ id: 'a1', linkedCode: 'pr_ops', code: 'pr_ops', allocatedGrossAmount: 1230, allocatedNetAmount: 1000 }]
    }),
    new DocumentRecord({
      id: 'd_corr',
      year: 2026,
      documentType: 'COST',
      currency: 'PLN',
      saleDate: '2026-06-05',
      grossAmount: -492,
      vatAmount: -92,
      netAmount: -400,
      codeAllocations: [{ id: 'a2', linkedCode: 'pr_ops', code: 'pr_ops', allocatedGrossAmount: -492, allocatedNetAmount: -400 }]
    }),
    new DocumentRecord({
      id: 'd_rev_comp',
      year: 2026,
      documentType: 'REVENUE',
      currency: 'PLN',
      saleDate: '2026-06-10',
      grossAmount: 350,
      vatAmount: 0,
      netAmount: 350,
      compensatedAmount: 350,
      linkedCompensations: [{ compensationId: 'c1', compensationNumber: 'KOMP/1', compensationDate: '2026-06-10', amount: 350 }],
      codeAllocations: [{ id: 'a3', linkedCode: 'part_rev', code: 'part_rev', allocatedGrossAmount: 350, allocatedNetAmount: 350 }]
    })
  ].map((d) => JSON.parse(JSON.stringify(d)));

  const mockDdb = {
    query: async ({ TableName }: any) => (TableName === 'docs' ? mockDocs : [])
  } as any;

  const budget = new AnnualBudget({
    year: 2026,
    categories: [
      {
        id: 'cat1',
        name: { pl: 'Operacyjne', en: 'Operations' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            { id: 'lr1', code: 'part_rev', name: { pl: 'Partnerzy', en: 'Partners' }, type: 'REVENUE', plannedAmount: 500, actualAmount: 0 }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'le1', code: 'pr_ops', name: { pl: 'PR', en: 'PR' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 }
          ]
        }
      }
    ]
  });

  const configs = new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } });
  await applyLiveBudgetExecution(mockDdb, { documents: 'docs', transactions: 'txs', subledgers: 'sub' }, budget, configs);

  const lines = budget.getAllLines();
  assert.strictEqual(lines.find((l) => l.code === 'pr_ops')?.actualAmount, 600);
  assert.strictEqual(lines.find((l) => l.code === 'part_rev')?.actualAmount, 350);
});

test('loadOrComputeLiveBudgetExecution caches snapshots, serves hits without execution queries, and invalidates cleanly', async () => {
  const store = new Map<string, any>();
  let executionQueryCalls = 0;
  let putCalls = 0;

  const mockDocs = [
    new DocumentRecord({
      id: 'doc_cache_1',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'PAID',
      saleDate: '2026-04-01',
      grossAmount: 200,
      netAmount: 200,
      vatAmount: 0,
      codeAllocations: [{ id: 'a1', linkedCode: 'ops_line', code: 'ops_line', allocatedGrossAmount: 200, allocatedNetAmount: 200 }]
    })
  ];

  const mockDdb = {
    get: async ({ Key }: any) => store.get(Key.id) || null,
    put: async ({ Item }: any) => {
      putCalls++;
      store.set(Item.id, JSON.parse(JSON.stringify(Item)));
      return {};
    },
    delete: async ({ Key }: any) => {
      store.delete(Key.id);
      return {};
    },
    query: async ({ TableName }: any) => {
      executionQueryCalls++;
      return TableName === 'docs' ? mockDocs.map((d) => JSON.parse(JSON.stringify(d))) : [];
    }
  } as any;

  const makeBudget = (updatedAt = '2026-04-01T10:00:00Z') =>
    new AnnualBudget({
      year: 2026,
      updatedAt,
      categories: [
        {
          id: 'cat1',
          name: { pl: 'Operacje', en: 'Operations' },
          expenses: {
            enabled: true,
            type: 'EXPENSE',
            items: [
              { id: 'le1', code: 'ops_line', name: { pl: 'Koszt', en: 'Cost' }, type: 'EXPENSE', plannedAmount: 1000, actualAmount: 0 }
            ]
          }
        }
      ],
      outOfBudgetCodes: [{ code: 'oob_misc', name: 'Misc', actualAmount: 0 }]
    });

  const configs = new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } });
  const tables = { documents: 'docs', transactions: 'txs', subledgers: 'sub' };

  // 0. [NEW-11] Default GET read computes in-memory and performs 0 DDB writes
  const b0 = makeBudget();
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b0, configs);
  assert.strictEqual(b0.getAllLines().find((l) => l.code === 'ops_line')?.actualAmount, 200);
  assert.strictEqual(putCalls, 0);
  assert.strictEqual(store.has('budget_exec_cache_2026_NET'), false);

  // 1. Explicit persistCache: true computes execution and stores snapshot
  const b1 = makeBudget();
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b1, configs, undefined, { persistCache: true });
  assert.strictEqual(b1.getAllLines().find((l) => l.code === 'ops_line')?.actualAmount, 200);
  const queriesAfterCold = executionQueryCalls;
  assert.ok(queriesAfterCold > 0);
  assert.strictEqual(putCalls, 1);
  assert.ok(store.has('budget_exec_cache_2026_NET'));

  // 2. Warm read uses cached snapshot with 0 execution queries and 0 DDB writes
  const b2 = makeBudget();
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b2, configs);
  assert.strictEqual(b2.getAllLines().find((l) => l.code === 'ops_line')?.actualAmount, 200);
  assert.strictEqual(executionQueryCalls, queriesAfterCold);
  assert.strictEqual(putCalls, 1);

  // 3. Budget updatedAt mismatch bypasses stale cache and refreshes when persistCache: true
  const b3 = makeBudget('2026-04-02T12:00:00Z');
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b3, configs, undefined, { persistCache: true });
  assert.ok(executionQueryCalls > queriesAfterCold);
  assert.strictEqual(putCalls, 2);
  assert.strictEqual(store.get('budget_exec_cache_2026_NET')?.budgetUpdatedAt, '2026-04-02T12:00:00Z');

  // 4. Explicit invalidation removes cached snapshots for the year
  await invalidateBudgetExecutionCache(mockDdb, tables, 2026);
  assert.strictEqual(store.has('budget_exec_cache_2026_NET'), false);
});

test('loadOrComputeLiveSubBudgetsExecution and loadOrComputeSectionsAcrossYearsCached serve hits without heavy queries and invalidate together', async () => {
  const store = new Map<string, any>();
  let queryCalls = 0;
  let putCalls = 0;

  const mockDdb = {
    get: async ({ Key }: any) => store.get(Key.id) || null,
    put: async ({ Item }: any) => {
      putCalls++;
      store.set(Item.id, JSON.parse(JSON.stringify(Item)));
      return {};
    },
    delete: async ({ Key }: any) => {
      store.delete(Key.id);
      return {};
    },
    query: async ({ TableName, ExpressionAttributeValues }: any) => {
      queryCalls++;
      if (TableName === 'docs' && ExpressionAttributeValues?.[':year'] === 2026) {
        return [
          JSON.parse(
            JSON.stringify(
              new DocumentRecord({
                id: 'doc_sb_1',
                year: 2026,
                documentType: 'EXPENSE',
                status: 'PAID',
                saleDate: '2026-05-10',
                grossAmount: 150,
                netAmount: 150,
                vatAmount: 0,
                codeAllocations: [{ id: 'a1', linkedCode: 'na2026', code: 'na2026', allocatedGrossAmount: 150, allocatedNetAmount: 150 }]
              })
            )
          )
        ];
      }
      if (TableName === 'sub' && ExpressionAttributeValues?.[':type'] === 'sections') {
        return [
          {
            id: 'sec_1',
            subledgerType: 'sections',
            year: 2026,
            sectionCode: 'krakow',
            sectionName: 'ESN PK',
            startingBalance: 500
          }
        ];
      }
      return [];
    }
  } as any;

  const configs = new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } });
  const tables = { documents: 'docs', transactions: 'txs', subledgers: 'sub' };
  const makeMeeting = () =>
    new MeetingRecord({
      id: 'm_1',
      year: 2026,
      subBudgetKind: 'EVENT',
      code: 'na2026',
      name: 'NA 2026',
      updatedAt: '2026-05-01T00:00:00Z'
    });

  // [NEW-11] Default GET read performs 0 ddb.put calls
  const m0 = makeMeeting();
  await loadOrComputeLiveSubBudgetsExecution(mockDdb, tables, [m0], 2026, async () => 4.2, configs);
  assert.strictEqual(m0.totalCost, 150);
  assert.strictEqual(putCalls, 0);
  assert.strictEqual(store.has('meetings_exec_cache_2026_NET'), false);

  // Sub-budgets: persistCache: true warms cache -> cache hit with 0 queries & 0 puts -> invalidation
  const m1 = makeMeeting();
  await loadOrComputeLiveSubBudgetsExecution(mockDdb, tables, [m1], 2026, async () => 4.2, configs, undefined, { persistCache: true });
  assert.strictEqual(m1.totalCost, 150);
  const queriesAfterMeetingCold = queryCalls;
  assert.strictEqual(putCalls, 1);
  assert.ok(store.has('meetings_exec_cache_2026_NET'));

  const m2 = makeMeeting();
  await loadOrComputeLiveSubBudgetsExecution(mockDdb, tables, [m2], 2026, async () => 4.2, configs);
  assert.strictEqual(m2.totalCost, 150);
  assert.strictEqual(queryCalls, queriesAfterMeetingCold);
  assert.strictEqual(putCalls, 1);

  // Sections: [NEW-11] default GET performs 0 ddb.put calls
  const profileMap = new Map<string, SectionProfileRecord>();
  const s0 = await loadOrComputeSectionsAcrossYearsCached(mockDdb, tables, { years: [2026], profileMap, isGrossMode: false });
  assert.strictEqual(s0.length, 1);
  assert.strictEqual(putCalls, 1);
  assert.strictEqual(store.has('sections_exec_cache_NET'), false);

  // Sections: persistCache: true warms cache -> cache hit -> invalidation clears meetings & sections caches
  const s1 = await loadOrComputeSectionsAcrossYearsCached(mockDdb, tables, { years: [2026], profileMap, isGrossMode: false, persistCache: true });
  assert.strictEqual(s1.length, 1);
  assert.strictEqual(putCalls, 2);
  assert.ok(store.has('sections_exec_cache_NET'));
  const queriesAfterSectionCold = queryCalls;

  const s2 = await loadOrComputeSectionsAcrossYearsCached(mockDdb, tables, { years: [2026], profileMap, isGrossMode: false });
  assert.strictEqual(s2.length, 1);
  assert.strictEqual(queryCalls, queriesAfterSectionCold);
  assert.strictEqual(putCalls, 2);

  await invalidateBudgetExecutionCache(mockDdb, tables, 2026);
  assert.strictEqual(store.has('meetings_exec_cache_2026_NET'), false);
  assert.strictEqual(store.has('sections_exec_cache_NET'), false);
});

test('invalidateBudgetExecutionCacheForAllYears falls back to scan when bySubledgerType GSI fails', async () => {
  const store = new Map<string, any>([
    ['budget_exec_cache_2025_NET', { id: 'budget_exec_cache_2025_NET', subledgerType: 'budget_exec_cache', year: 2025 }],
    ['meetings_exec_cache_2026_GROSS', { id: 'meetings_exec_cache_2026_GROSS', subledgerType: 'meetings_exec_cache', year: 2026 }],
    ['sections_exec_cache_NET', { id: 'sections_exec_cache_NET', subledgerType: 'sections_exec_cache', year: 0 }],
    ['sec_real_1', { id: 'sec_real_1', subledgerType: 'sections', year: 2026 }]
  ]);
  let scanCalls = 0;

  const mockDdb = {
    query: async () => {
      throw new Error('The table does not have the specified index: bySubledgerType');
    },
    scan: async ({ ExpressionAttributeValues }: any) => {
      scanCalls++;
      const targetType = ExpressionAttributeValues?.[':type'];
      return Array.from(store.values()).filter((item) => item.subledgerType === targetType);
    },
    delete: async ({ Key }: any) => {
      store.delete(Key.id);
      return {};
    }
  } as any;

  await invalidateBudgetExecutionCacheForAllYears(mockDdb, { subledgers: 'sub' });

  assert.strictEqual(scanCalls, 3);
  assert.strictEqual(store.has('budget_exec_cache_2025_NET'), false);
  assert.strictEqual(store.has('meetings_exec_cache_2026_GROSS'), false);
  assert.strictEqual(store.has('sections_exec_cache_NET'), false);
  assert.strictEqual(store.has('sec_real_1'), true);
});

test('loadOrComputeSectionsAcrossYearsCached refreshes snapshot when section profile NIPs or university change', async () => {
  const store = new Map<string, any>();
  let queryCalls = 0;

  const mockDdb = {
    get: async ({ Key }: any) => store.get(Key.id) || null,
    put: async ({ Item }: any) => {
      store.set(Item.id, JSON.parse(JSON.stringify(Item)));
      return {};
    },
    query: async ({ TableName, ExpressionAttributeValues }: any) => {
      queryCalls++;
      if (TableName === 'sub' && ExpressionAttributeValues?.[':type'] === 'sections') {
        return [
          {
            id: 'sec_1',
            subledgerType: 'sections',
            year: 2026,
            sectionCode: 'krakow',
            sectionName: 'ESN PK',
            startingBalance: 500
          }
        ];
      }
      return [];
    }
  } as any;

  const tables = { documents: 'docs', transactions: 'txs', subledgers: 'sub' };
  const profileMap1 = new Map<string, SectionProfileRecord>([
    [
      'krakow',
      new SectionProfileRecord({
        sectionCode: 'krakow',
        sectionName: 'ESN PK',
        universityName: 'Politechnika',
        sectionNips: ['1111111111']
      })
    ]
  ]);

  const s1 = await loadOrComputeSectionsAcrossYearsCached(mockDdb, tables, {
    years: [2026],
    profileMap: profileMap1,
    isGrossMode: false
  });
  assert.deepStrictEqual(s1[0].sectionNips, ['1111111111']);
  const queriesAfterFirst = queryCalls;

  const profileMap2 = new Map<string, SectionProfileRecord>([
    [
      'krakow',
      new SectionProfileRecord({
        sectionCode: 'krakow',
        sectionName: 'ESN PK',
        universityName: 'Politechnika Krakowska',
        sectionNips: ['2222222222']
      })
    ]
  ]);

  const s2 = await loadOrComputeSectionsAcrossYearsCached(mockDdb, tables, {
    years: [2026],
    profileMap: profileMap2,
    isGrossMode: false
  });
  assert.ok(queryCalls > queriesAfterFirst);
  assert.strictEqual(s2[0].universityName, 'Politechnika Krakowska');
  assert.deepStrictEqual(s2[0].sectionNips, ['2222222222']);
});

test('loadOrComputeLiveBudgetExecution computes and caches live execution for draftAmendment.draftCategories including new lines', async () => {
  const store = new Map<string, any>();
  let executionQueryCalls = 0;

  const mockDocs = [
    new DocumentRecord({
      id: 'doc_draft_1',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'PAID',
      saleDate: '2026-05-01',
      grossAmount: 350,
      netAmount: 350,
      vatAmount: 0,
      codeAllocations: [{ id: 'a1', linkedCode: 'base_exp', code: 'base_exp', allocatedGrossAmount: 350, allocatedNetAmount: 350 }]
    }),
    new DocumentRecord({
      id: 'doc_draft_2',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'PAID',
      saleDate: '2026-05-02',
      grossAmount: 180,
      netAmount: 180,
      vatAmount: 0,
      codeAllocations: [{ id: 'a2', linkedCode: 'new_amend_exp', code: 'new_amend_exp', allocatedGrossAmount: 180, allocatedNetAmount: 180 }]
    })
  ];

  const mockDdb = {
    get: async ({ Key }: any) => store.get(Key.id) || null,
    put: async ({ Item }: any) => {
      store.set(Item.id, JSON.parse(JSON.stringify(Item)));
      return {};
    },
    delete: async ({ Key }: any) => {
      store.delete(Key.id);
      return {};
    },
    query: async ({ TableName }: any) => {
      executionQueryCalls++;
      return TableName === 'docs' ? mockDocs.map((d) => JSON.parse(JSON.stringify(d))) : [];
    }
  } as any;

  const makeDraftBudget = () =>
    new AnnualBudget({
      year: 2026,
      updatedAt: '2026-05-10T10:00:00Z',
      categories: [
        {
          id: 'cat1',
          number: 1,
          name: { pl: 'Operacje', en: 'Operations' },
          displayOrder: 0,
          expenses: {
            enabled: true,
            type: 'EXPENSE',
            items: [
              { id: 'l1', code: 'base_exp', name: { pl: 'Baza', en: 'Base' }, type: 'EXPENSE', budgetedAmount: 1000, plannedAmount: 1000, actualAmount: 0 }
            ]
          }
        }
      ],
      draftAmendment: {
        id: 'draft_1',
        updatedAt: '2026-05-10T09:00:00Z',
        draftCategories: [
          {
            id: 'cat1',
            number: 1,
            name: { pl: 'Operacje', en: 'Operations' },
            displayOrder: 0,
            expenses: {
              enabled: true,
              type: 'EXPENSE',
              items: [
                { id: 'l1', code: 'base_exp', name: { pl: 'Baza', en: 'Base' }, type: 'EXPENSE', budgetedAmount: 1000, amendmentsDelta: 200, plannedAmount: 1200, actualAmount: 0 },
                { id: 'l2', code: 'new_amend_exp', name: { pl: 'Nowa pozycja', en: 'New Line' }, type: 'EXPENSE', budgetedAmount: 0, amendmentsDelta: 500, plannedAmount: 500, actualAmount: 0 }
              ]
            }
          }
        ],
        itemsDiff: [],
        totalRevenueDelta: 0,
        totalExpenseDelta: 700,
        netBudgetDelta: -700
      }
    });

  const configs = new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } });
  const tables = { documents: 'docs', transactions: 'txs', subledgers: 'sub' };

  const b0 = makeDraftBudget();
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b0, configs);
  assert.strictEqual(store.has('budget_exec_cache_2026_NET'), false);

  const b1 = makeDraftBudget();
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b1, configs, undefined, { persistCache: true });
  const draftExpItems1 = b1.draftAmendment?.draftCategories?.[0]?.expenses?.items as any[];
  assert.strictEqual(draftExpItems1.find((l) => l.code === 'base_exp')?.actualAmount, 350);
  assert.strictEqual(draftExpItems1.find((l) => l.code === 'new_amend_exp')?.actualAmount, 180);
  assert.strictEqual(b1.draftAmendment?.draftCategories?.[0]?.totalActualExpense, 530);
  const queriesAfterCold = executionQueryCalls;

  const b2 = makeDraftBudget();
  await loadOrComputeLiveBudgetExecution(mockDdb, tables, b2, configs);
  assert.strictEqual(executionQueryCalls, queriesAfterCold);
  const draftExpItems2 = b2.draftAmendment?.draftCategories?.[0]?.expenses?.items as any[];
  assert.strictEqual(draftExpItems2.find((l) => l.code === 'base_exp')?.actualAmount, 350);
  assert.strictEqual(draftExpItems2.find((l) => l.code === 'new_amend_exp')?.actualAmount, 180);
  assert.strictEqual(b2.draftAmendment?.draftCategories?.[0]?.totalActualExpense, 530);
});
