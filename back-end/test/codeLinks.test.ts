import test from 'node:test';
import assert from 'node:assert/strict';
import { AnnualBudget } from '../src/models/annual-budget.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { BankTransactionRecord } from '../src/models/cashflow-transaction.model';
import { Configurations } from '../src/models/configurations.model';
import { FiscalMonthlyReport } from '../src/models/fiscal-report.model';
import {
  DelegationRecord,
  InternalTransfer,
  MeetingRecord,
  SectionSubAccount,
  TermDeposit
} from '../src/models/subledgers.model';
import { applyLiveBudgetExecution } from '../src/services/budgetExecution';
import { buildBudgetLinkedItems } from '../../front-end/src/app/tabs/finances/utils/budget-linked-items.util';

test('buildBudgetLinkedItems aggregates multi-target selections across budget lines, groups, and sections', () => {
  const budget = new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Projekty', en: 'Projects' },
        displayOrder: 0,
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            {
              id: 'rev_np',
              code: 'NP',
              type: 'REVENUE',
              name: { pl: 'NP Przychody', en: 'NP Revenues' },
              budgetedAmount: 5000,
              plannedAmount: 5000
            }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'exp_np',
              code: 'NP',
              type: 'EXPENSE',
              name: { pl: 'NP Koszty', en: 'NP Expenses' },
              budgetedAmount: 3000,
              plannedAmount: 3000
            }
          ]
        }
      }
    ],
    outOfBudgetCodes: [
      { code: 'TECH', name: 'Rozliczenia techniczne', isActive: true }
    ]
  });

  const sections = [
    new SectionSubAccount({
      id: 'sec_agh',
      sectionCode: 'sAGH',
      sectionName: 'ESN AGH Cracow',
      sectionNips: ['6772438768'],
      universityNips: [],
      isActive: true
    })
  ];

  const meetings = [
    new MeetingRecord({
      id: 'grp_it',
      name: 'IT Operational Group',
      subBudgetKind: 'GROUP',
      expenseBudgetCode: 'NP',
      lines: [
        {
          id: 'grp_line_1',
          code: 'IT-HOST',
          name: 'Hosting',
          plannedAmount: 1000,
          actualAmount: 400,
          expenseBudgetCode: 'NP'
        } as any
      ]
    })
  ];

  const documents = [
    // Split expense document hitting both EXPENSE NP and SECTION sAGH
    new DocumentRecord({
      id: 'doc_split',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'APPROVED',
      saleDate: '2026-04-10',
      invoiceNumber: 'FV/1/2026',
      issuedBy: 'Vendor Sp. z o.o.',
      netAmount: 1000,
      grossAmount: 1230,
      codeAllocations: [
        { code: 'NP', amount: 738 },
        { code: 'sAGH', amount: 492 }
      ],
      linkedTransactions: [{ txId: 'tx_pay_split', amount: 1230 }]
    }),
    // Revenue invoice matched only by Section NIP (not coded to sAGH)
    new DocumentRecord({
      id: 'doc_sec_nip',
      year: 2026,
      documentType: 'REVENUE',
      status: 'APPROVED',
      issuedOn: '2026-05-05',
      invoiceNumber: 'FS/20/2026',
      issuedTo: 'ESN AGH',
      issuedToTaxId: '677-243-87-68',
      netAmount: 500,
      grossAmount: 500,
      codeAllocations: [{ code: 'UNRELATED', amount: 500 }]
    }),
    // Direct group line expense
    new DocumentRecord({
      id: 'doc_grp',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'APPROVED',
      saleDate: '2026-06-01',
      invoiceNumber: 'FV/2/2026',
      issuedBy: 'Cloud Provider',
      netAmount: 400,
      grossAmount: 492,
      codeAllocations: [{ code: 'IT-HOST', amount: 400 }]
    })
  ];

  const transactions = [
    new BankTransactionRecord({
      id: 'tx_pay_split',
      year: 2026,
      bookingDate: '2026-04-12',
      amount: -1230,
      partyName: 'Vendor Sp. z o.o.',
      settlements: [{ docId: 'doc_split', allocatedAmount: 1230 }]
    }),
    new BankTransactionRecord({
      id: 'tx_tech',
      year: 2026,
      bookingDate: '2026-04-18',
      amount: 250,
      partyName: 'Tech Refund',
      directBudgetCode: 'TECH'
    })
  ];

  const transfers = [
    new InternalTransfer({
      id: 'tr_1',
      year: 2026,
      date: '2026-04-20',
      fromBudgetCode: 'NP',
      toBudgetCode: 'sAGH',
      amount: 150,
      justification: 'Support for AGH'
    })
  ];

  const result = buildBudgetLinkedItems({
    year: 2026,
    isGrossMode: false,
    budget,
    sections,
    meetings,
    documents,
    transactions,
    transfers,
    targets: [
      { code: 'NP', lineType: 'EXPENSE', category: 'BUDGET_LINE' },
      { code: 'sAGH', category: 'SECTION' },
      { code: 'TECH', category: 'OUT_OF_BUDGET' },
      { code: 'IT-HOST', category: 'SUB_BUDGET' }
    ]
  });

  // 1. Split document appears once with both matched codes
  const splitDocItem = result.executionItems.find((i) => i.id === 'doc_split');
  assert.ok(splitDocItem);
  assert.deepEqual(splitDocItem.matchedCodes, ['NP', 'sAGH']);
  assert.equal(splitDocItem.netImpactPln, -1000);

  // 2. Revenue doc for NP should NOT be included because only EXPENSE NP was selected
  assert.equal(result.subBudgets.length, 1);
  assert.equal(result.subBudgets[0].id, 'grp_it');
  assert.deepEqual(result.subBudgets[0].matchedCodes, ['IT-HOST']);

  // 3. Section NIP invoice should be included as informational item
  const nipDoc = result.infoItems.find((i) => i.id === 'doc_sec_nip');
  assert.ok(nipDoc);
  assert.equal(nipDoc.infoNote, 'SECTION_NIP_ISSUED_DOC');
  assert.deepEqual(nipDoc.matchedCodes, ['sAGH']);

  // 4. Settlement tx tracks accurate matched codes from doc_split
  const settlementTx = result.infoItems.find((i) => i.id === 'tx_pay_split');
  assert.ok(settlementTx);
  assert.deepEqual(settlementTx.matchedCodes, ['NP', 'sAGH']);

  // 5. Internal transfer between two selected targets (NP expense -> sAGH section) has 0 net impact across selection
  const trItem = result.executionItems.find((i) => i.id === 'tr_1');
  assert.ok(trItem);
  assert.equal(trItem.netImpactPln, 0);
  assert.deepEqual(trItem.matchedCodes, ['NP', 'sAGH']);

  // 6. Out-of-budget direct transaction matches TECH
  const techTx = result.executionItems.find((i) => i.id === 'tx_tech');
  assert.ok(techTx);
  assert.equal(techTx.netImpactPln, 250);
  assert.equal(techTx.matchedCode, 'TECH');
});

test('buildBudgetLinkedItems matches annual budget revenue and expense totals including negative corrections and internal transfers', () => {
  const budget = new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Operacyjne', en: 'Operational' },
        displayOrder: 0,
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            {
              id: 'r1',
              code: 'R1',
              type: 'REVENUE',
              name: { pl: 'Przychód R1', en: 'Revenue R1' },
              budgetedAmount: 2000,
              plannedAmount: 2000
            }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'e1',
              code: 'E1',
              type: 'EXPENSE',
              name: { pl: 'Koszt E1', en: 'Expense E1' },
              budgetedAmount: 1000,
              plannedAmount: 1000
            },
            {
              id: 'e2',
              code: 'E2',
              type: 'EXPENSE',
              name: { pl: 'Koszt E2', en: 'Expense E2' },
              budgetedAmount: 1000,
              plannedAmount: 1000
            }
          ]
        }
      }
    ]
  });

  const documents = [
    new DocumentRecord({
      id: 'd_rev',
      year: 2026,
      documentType: 'REVENUE',
      status: 'APPROVED',
      issuedOn: '2026-03-01',
      netAmount: 1500,
      grossAmount: 1500,
      codeAllocations: [{ code: 'R1', amount: 1500 }]
    }),
    new DocumentRecord({
      id: 'd_exp',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'APPROVED',
      saleDate: '2026-03-05',
      netAmount: 700,
      grossAmount: 700,
      codeAllocations: [{ code: 'E1', amount: 700 }]
    }),
    // Negative expense credit note reduces expenses rather than inflating revenues
    new DocumentRecord({
      id: 'd_exp_kor',
      year: 2026,
      documentType: 'EXPENSE',
      status: 'APPROVED',
      saleDate: '2026-03-10',
      netAmount: -200,
      grossAmount: -200,
      codeAllocations: [{ code: 'E1', amount: -200 }]
    })
  ];

  const transfers = [
    // Transfer from EXPENSE E1 to REVENUE R1: increases E1 expense actual by +300 and R1 revenue actual by +300
    new InternalTransfer({
      id: 'tr_exp_to_rev',
      year: 2026,
      date: '2026-03-15',
      fromBudgetCode: 'E1',
      toBudgetCode: 'R1',
      amount: 300,
      justification: 'Move to R1'
    }),
    // Transfer from EXPENSE E1 to EXPENSE E2: +150 on E1 and -150 on E2 -> net 0 on total expenses
    new InternalTransfer({
      id: 'tr_exp_to_exp',
      year: 2026,
      date: '2026-03-16',
      fromBudgetCode: 'E1',
      toBudgetCode: 'E2',
      amount: 150,
      justification: 'Reallocate E1->E2'
    })
  ];

  const result = buildBudgetLinkedItems({
    year: 2026,
    isGrossMode: false,
    budget,
    documents,
    transfers,
    targets: [
      { code: 'R1', lineType: 'REVENUE', category: 'BUDGET_LINE' },
      { code: 'E1', lineType: 'EXPENSE', category: 'BUDGET_LINE' },
      { code: 'E2', lineType: 'EXPENSE', category: 'BUDGET_LINE' }
    ]
  });

  const revTotal = result.executionItems.reduce((s, i) => s + i.revenueContributionPln, 0);
  const expTotal = result.executionItems.reduce((s, i) => s + i.expenseContributionPln, 0);
  assert.equal(revTotal, 1800); // 1500 + 300
  assert.equal(expTotal, 800);  // 700 - 200 + 300 + 150 - 150
  assert.equal(revTotal - expTotal, 1000);
});

test('buildBudgetLinkedItems matches applyLiveBudgetExecution 1:1 across mixed flows, EUR docs, fiscal, delegations, txs, transfers, and deposits', async () => {
  const budget = new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    diemsBudgetLineCode: 'DIEMS',
    depositsInterestBudgetLineCode: 'INT',
    openingBalances: { eurExchangeRate: 4.2 },
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Główna', en: 'Main' },
        displayOrder: 0,
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            { id: 'r_np', code: 'NP', type: 'REVENUE', name: { pl: 'NP Rev', en: 'NP Rev' }, budgetedAmount: 10000, plannedAmount: 10000 },
            { id: 'r_int', code: 'INT', type: 'REVENUE', name: { pl: 'Odsetki', en: 'Interest' }, budgetedAmount: 500, plannedAmount: 500 },
            { id: 'r_fisc', code: 'FISC', type: 'REVENUE', name: { pl: 'Kasa', en: 'Fiscal' }, budgetedAmount: 2000, plannedAmount: 2000 }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            { id: 'e_np', code: 'NP', type: 'EXPENSE', name: { pl: 'NP Exp', en: 'NP Exp' }, budgetedAmount: 8000, plannedAmount: 8000 },
            { id: 'e_diems', code: 'DIEMS', type: 'EXPENSE', name: { pl: 'Diety', en: 'Diems' }, budgetedAmount: 1500, plannedAmount: 1500 }
          ]
        }
      }
    ],
    outOfBudgetCodes: [{ code: 'VAT', name: 'VAT', isActive: true }]
  });

  const docs = [
    new DocumentRecord({
      id: 'doc_eur',
      year: 2025,
      documentType: 'COST',
      status: 'APPROVED',
      saleDate: '2026-01-15',
      issuedOn: '2025-12-30',
      currency: 'EUR',
      exchangeRate: 4.3,
      netAmount: 100,
      grossAmount: 123,
      isVatDeductible: true,
      codeAllocations: [
        { code: 'NP', amount: 80 },
        { code: 'SKN-1', amount: 43 }
      ]
    }),
    new DocumentRecord({
      id: 'doc_novat',
      year: 2026,
      documentType: 'COST',
      status: 'PAID',
      saleDate: '2026-02-10',
      currency: 'PLN',
      netAmount: 200,
      grossAmount: 246,
      isVatDeductible: false,
      codeAllocations: [{ code: 'NP', amount: 246 }]
    }),
    new DocumentRecord({
      id: 'doc_rev_kor',
      year: 2026,
      documentType: 'REVENUE',
      status: 'APPROVED',
      issuedOn: '2026-03-01',
      currency: 'PLN',
      netAmount: -150,
      grossAmount: -150,
      codeAllocations: [{ code: 'NP', amount: -150 }]
    })
  ];

  const fiscalReports = [
    new FiscalMonthlyReport({
      id: 'fisc_2026_03',
      year: 2026,
      monthNumber: 3,
      monthKey: '2026-03',
      dailyReports: [
        {
          id: 'dr_1',
          saleDate: '2026-03-20',
          printDate: '2026-03-20',
          grossAmount: 1230,
          netAmount: 1000,
          vatAmount: 230,
          codeAllocations: [{ code: 'FISC', amount: 1230 }]
        }
      ]
    })
  ];

  const delegations = [
    new DelegationRecord({
      id: 'del_1',
      year: 2026,
      recipientName: 'Jan Kowalski',
      settledDate: '2026-04-05',
      travelExpensesAmount: 320,
      expensesBudgetCode: 'NP',
      diemAmount: 180
      // relies on budget.diemsBudgetLineCode fallback 'DIEMS'
    })
  ];

  const meetings = [
    new MeetingRecord({
      id: 'm_1',
      year: 2026,
      code: 'SKN-1',
      name: 'Spotkanie SKN',
      revenueBudgetCode: 'NP',
      expenseBudgetCode: 'NP'
    }),
    new MeetingRecord({
      id: 'm_grp',
      year: 2026,
      name: 'Grupa IT',
      subBudgetKind: 'GROUP',
      expenseBudgetCode: 'NP',
      lines: [{ id: 'gl_1', code: 'IT-SUB', name: 'IT', expenseBudgetCode: 'NP' } as any]
    })
  ];

  const txs = [
    new BankTransactionRecord({
      id: 'tx_split',
      year: 2026,
      bookingDate: '2026-04-10',
      amount: 500,
      currency: 'PLN',
      directCodeSplits: [
        { code: 'SKN-1', amount: 300 },
        { code: 'VAT', amount: 200 }
      ]
    }),
    new BankTransactionRecord({
      id: 'tx_dir',
      year: 2026,
      bookingDate: '2026-04-12',
      amount: -95,
      currency: 'PLN',
      directBudgetCode: 'IT-SUB'
    })
  ];

  const transfers = [
    new InternalTransfer({
      id: 'tr_1',
      year: 2026,
      date: '2026-05-01',
      fromBudgetCode: 'NP',
      toBudgetCode: 'sAGH',
      amount: 400,
      justification: 'Transfer out to section'
    }),
    new InternalTransfer({
      id: 'tr_2',
      year: 2026,
      date: '2026-05-02',
      fromBudgetCode: 'sAGH',
      toBudgetCode: 'DIEMS',
      amount: 50,
      justification: 'Section covers part of diems'
    })
  ];

  const deposits = [
    new TermDeposit({
      id: 'dep_1',
      year: 2026,
      bankName: 'mBank',
      currency: 'PLN',
      capitalizations: [{ date: '2026-06-30', amount: 120.5, isSettled: true }]
    })
  ];

  const mockDdb = {
    query: async (params: any) => {
      if (params.TableName === 'docs') {
        const yr = params.ExpressionAttributeValues?.[':year'];
        return docs.filter((d) => d.year === yr);
      }
      if (params.TableName === 'txs') return txs;
      if (params.TableName === 'fiscal') return fiscalReports;
      if (params.TableName === 'sub') {
        const tp = params.ExpressionAttributeValues?.[':type'];
        if (tp === 'delegations') return delegations;
        if (tp === 'meetings') return meetings;
        if (tp === 'transfers') return transfers;
        if (tp === 'deposits') return deposits;
      }
      return [];
    }
  } as any;

  const configs = new Configurations({ financesConfig: { budgetExecutionCalculationMode: 'NET' } });
  await applyLiveBudgetExecution(
    mockDdb,
    { documents: 'docs', transactions: 'txs', subledgers: 'sub', fiscalReports: 'fiscal' },
    budget,
    configs
  );

  const linked = buildBudgetLinkedItems({
    year: 2026,
    isGrossMode: false,
    budget,
    documents: docs,
    transactions: txs,
    delegations,
    fiscalReports,
    meetings,
    transfers,
    deposits,
    targets: [
      { code: 'NP', lineType: 'REVENUE', category: 'BUDGET_LINE' },
      { code: 'INT', lineType: 'REVENUE', category: 'BUDGET_LINE' },
      { code: 'FISC', lineType: 'REVENUE', category: 'BUDGET_LINE' },
      { code: 'NP', lineType: 'EXPENSE', category: 'BUDGET_LINE' },
      { code: 'DIEMS', lineType: 'EXPENSE', category: 'BUDGET_LINE' }
    ]
  });

  const revSum = Math.round(linked.executionItems.reduce((s, i) => s + i.revenueContributionPln, 0) * 100) / 100;
  const expSum = Math.round(linked.executionItems.reduce((s, i) => s + i.expenseContributionPln, 0) * 100) / 100;
  assert.equal(revSum, budget.totalActualRevenue);
  assert.equal(expSum, budget.totalActualExpenses);
  assert.equal(Math.round((revSum - expSum) * 100) / 100, budget.actualNetResult);
});
