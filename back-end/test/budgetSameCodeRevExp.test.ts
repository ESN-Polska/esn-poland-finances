import test from 'node:test';
import assert from 'node:assert/strict';
import * as ExcelJS from 'exceljs';
import * as JSZip from 'jszip';
import { AnnualBudget, BudgetAmendmentItem, BudgetLineItem } from '../src/models/annual-budget.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { BankTransactionRecord } from '../src/models/cashflow-transaction.model';
import { FiscalMonthlyReport } from '../src/models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  InternalTransfer,
  MeetingRecord,
  TermDeposit
} from '../src/models/subledgers.model';
import { buildBudgetLinkedItems } from '../../front-end/src/app/tabs/finances/utils/budget-linked-items.util';
import {
  formatBudgetHeaderLabel,
  formatBudgetStatus,
  generateAmendmentDraftCsvContent,
  generateAmendmentDraftHtmlReport
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-export.util';
import {
  SIGNED_ACCOUNTING_PLN_FORMAT,
  generateAmendmentDraftXlsxBuffer,
  setXlsxModuleOverrides
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-xlsx-export.util';

setXlsxModuleOverrides({ exceljs: ExcelJS, jszip: JSZip });

function buildDualSidedBudget(): AnnualBudget {
  return new AnnualBudget({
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
              name: { pl: 'National Platform — Przychody', en: 'National Platform — Revenue' },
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
              name: { pl: 'National Platform — Koszty', en: 'National Platform — Expense' },
              budgetedAmount: 4000,
              plannedAmount: 4000
            },
            {
              id: 'exp_biuro',
              code: 'BIURO',
              type: 'EXPENSE',
              name: { pl: 'Biuro', en: 'Office' },
              budgetedAmount: 1000,
              plannedAmount: 1000
            }
          ]
        }
      }
    ],
    outOfBudgetCodes: [{ code: 'VAT', name: 'VAT', isActive: true }]
  });
}

test('buildBudgetLinkedItems strictly separates REVENUE and EXPENSE items sharing the same budget code', () => {
  const budget = buildDualSidedBudget();

  const revDoc = new DocumentRecord({
    id: 'doc_rev_np',
    year: 2026,
    documentType: 'REVENUE',
    status: 'PAID',
    invoiceNumber: 'FV/REV/1',
    issuedOn: '2026-03-10',
    saleDate: '2026-03-10',
    currency: 'PLN',
    grossAmount: 1200,
    netAmount: 1200,
    codeAllocations: [{ code: 'NP', allocatedGrossAmount: 1200, allocatedNetAmount: 1200 }]
  });
  const expDoc = new DocumentRecord({
    id: 'doc_exp_np',
    year: 2026,
    documentType: 'COST',
    status: 'PAID',
    invoiceNumber: 'FV/COST/1',
    issuedOn: '2026-03-11',
    saleDate: '2026-03-11',
    currency: 'PLN',
    grossAmount: 750,
    netAmount: 750,
    codeAllocations: [{ code: 'NP', allocatedGrossAmount: 750, allocatedNetAmount: 750 }]
  });
  const fiscalRep = new FiscalMonthlyReport({
    id: 'fiscal_2026_03',
    year: 2026,
    monthKey: '2026-03',
    dailyReports: [
      {
        id: 'dr_1',
        reportNumber: 'R1',
        saleDate: '2026-03-12',
        grossAmount: 300,
        netAmount: 300,
        codeAllocations: [{ code: 'NP', allocatedGrossAmount: 300, allocatedNetAmount: 300 }]
      }
    ]
  });
  const del = new DelegationRecord({
    id: 'del_1',
    year: 2026,
    delegationNumber: 'DEL/1',
    recipientName: 'Jan Kowalski',
    startDate: '2026-03-13',
    travelCost: 200,
    expensesBudgetCode: 'NP'
  });
  const adv = new AdvanceRecord({
    id: 'adv_1',
    year: 2026,
    advanceNumber: 'ZAL/1',
    recipientName: 'Anna Nowak',
    payoutDate: '2026-03-14',
    payoutGrossAmount: 400,
    currency: 'PLN',
    budgetCode: 'NP'
  });
  const txIn = new BankTransactionRecord({
    id: 'tx_in',
    year: 2026,
    bookingDate: '2026-03-15',
    amount: 500,
    currency: 'PLN',
    directBudgetCode: 'NP',
    partyName: 'Sponsor'
  });
  const txOut = new BankTransactionRecord({
    id: 'tx_out',
    year: 2026,
    bookingDate: '2026-03-16',
    amount: -150,
    currency: 'PLN',
    directBudgetCode: 'NP',
    partyName: 'Drukarnia'
  });
  const transferFromNp = new InternalTransfer({
    id: 'tr_from_np',
    year: 2026,
    date: '2026-03-17',
    amount: 100,
    fromBudgetCode: 'NP',
    toBudgetCode: 'BIURO',
    justification: 'Przesunięcie z NP'
  });
  const transferToNp = new InternalTransfer({
    id: 'tr_to_np',
    year: 2026,
    date: '2026-03-18',
    amount: 250,
    fromBudgetCode: 'BIURO',
    toBudgetCode: 'NP',
    justification: 'Przesunięcie na NP'
  });
  const deposit = new TermDeposit({
    id: 'dep_1',
    year: 2026,
    bankName: 'Bank',
    currency: 'PLN',
    interestBudgetLineCode: 'NP',
    capitalizations: [{ date: '2026-03-19', amount: 50, isSettled: true }]
  });
  const meeting = new MeetingRecord({
    id: 'meet_1',
    year: 2026,
    code: 'NP-WWA',
    name: 'NP Warszawa',
    revenueBudgetCode: 'NP',
    expenseBudgetCode: 'NP',
    totalRevenue: 900,
    totalCost: 600,
    actualResult: 300
  });
  const subBudgetRevDoc = new DocumentRecord({
    id: 'doc_sub_rev',
    year: 2026,
    documentType: 'REVENUE',
    status: 'PAID',
    invoiceNumber: 'FV/SUB/REV',
    issuedOn: '2026-03-20',
    saleDate: '2026-03-20',
    currency: 'PLN',
    grossAmount: 900,
    netAmount: 900,
    codeAllocations: [{ code: 'NP-WWA', allocatedGrossAmount: 900, allocatedNetAmount: 900 }]
  });
  const subBudgetExpDoc = new DocumentRecord({
    id: 'doc_sub_exp',
    year: 2026,
    documentType: 'COST',
    status: 'PAID',
    invoiceNumber: 'FV/SUB/EXP',
    issuedOn: '2026-03-21',
    saleDate: '2026-03-21',
    currency: 'PLN',
    grossAmount: 600,
    netAmount: 600,
    codeAllocations: [{ code: 'NP-WWA', allocatedGrossAmount: 600, allocatedNetAmount: 600 }]
  });

  const sharedInputs = {
    year: 2026,
    isGrossMode: false,
    budget,
    documents: [revDoc, expDoc, subBudgetRevDoc, subBudgetExpDoc],
    fiscalReports: [fiscalRep],
    delegations: [del],
    advances: [adv],
    transactions: [txIn, txOut],
    transfers: [transferFromNp, transferToNp],
    deposits: [deposit],
    meetings: [meeting]
  };

  const revRes = buildBudgetLinkedItems({
    ...sharedInputs,
    targets: [{ code: 'NP', lineType: 'REVENUE' }]
  });

  const revExecIds = new Set(revRes.executionItems.map((i) => i.id));
  assert.deepEqual(
    revExecIds,
    new Set(['doc_rev_np', 'doc_sub_rev', 'fiscal_2026_03::dr_1', 'tx_in', 'tr_to_np', 'dep_1']),
    'REVENUE:NP should include only revenue-side execution items'
  );
  assert.equal(revRes.executionTotalPln, 1200 + 900 + 300 + 500 + 250 + 50);
  assert.equal(revRes.infoItems.length, 0, 'Advances should not appear on REVENUE:NP when EXPENSE:NP exists');
  assert.equal(revRes.subBudgets.length, 1);
  assert.equal(revRes.subBudgets[0].flowType, 'REVENUE');
  assert.equal(revRes.subBudgets[0].displayAmount, 900);

  const expRes = buildBudgetLinkedItems({
    ...sharedInputs,
    targets: [{ code: 'NP', lineType: 'EXPENSE' }]
  });

  const expExecIds = new Set(expRes.executionItems.map((i) => i.id));
  assert.deepEqual(
    expExecIds,
    new Set(['doc_exp_np', 'doc_sub_exp', 'del_1', 'tx_out', 'tr_from_np']),
    'EXPENSE:NP should include only expense-side execution items'
  );
  assert.equal(expRes.executionTotalPln, 750 + 600 + 200 + 150 + 100);
  assert.equal(expRes.infoItems.length, 1);
  assert.equal(expRes.infoItems[0].id, 'adv_1');
  assert.equal(expRes.subBudgets.length, 1);
  assert.equal(expRes.subBudgets[0].flowType, 'EXPENSE');
  assert.equal(expRes.subBudgets[0].displayAmount, 600);
});

test('buildBudgetLinkedItems preserves single-sided code routing parity with backend budgetExecution', () => {
  const budget = buildDualSidedBudget();

  const expDoc = new DocumentRecord({
    id: 'doc_biuro_exp',
    year: 2026,
    documentType: 'COST',
    status: 'PAID',
    invoiceNumber: 'FV/BIURO/1',
    issuedOn: '2026-04-01',
    saleDate: '2026-04-01',
    currency: 'PLN',
    grossAmount: 300,
    netAmount: 300,
    codeAllocations: [{ code: 'BIURO', allocatedGrossAmount: 300, allocatedNetAmount: 300 }]
  });
  const transferToBiuro = new InternalTransfer({
    id: 'tr_to_biuro',
    year: 2026,
    date: '2026-04-02',
    amount: 80,
    fromBudgetCode: 'NP',
    toBudgetCode: 'BIURO',
    justification: 'Zwrot kosztów biura'
  });

  const biuroRes = buildBudgetLinkedItems({
    year: 2026,
    isGrossMode: false,
    budget,
    targets: [{ code: 'BIURO', lineType: 'EXPENSE' }],
    documents: [expDoc],
    transfers: [transferToBiuro]
  });

  assert.deepEqual(new Set(biuroRes.executionItems.map((i) => i.id)), new Set(['doc_biuro_exp', 'tr_to_biuro']));
  // Matches budgetExecution.ts: EXPENSE line receives +300 from doc and -80 from incoming transfer
  assert.equal(biuroRes.executionTotalPln, 220);
});

test('generateAmendmentDraftXlsxBuffer keeps amendment diffs and justifications isolated between REVENUE and EXPENSE lines with the same code', async () => {
  const budget = buildDualSidedBudget();
  const draftCategories = JSON.parse(JSON.stringify(budget.categories));
  draftCategories[0].revenues.items[0].plannedAmount = 6500;

  const onlyRevItemsDiff: BudgetAmendmentItem[] = [
    {
      lineId: 'rev_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Przychody', en: 'National Platform — Revenue' },
      type: 'REVENUE',
      changeType: 'MODIFY_LINE',
      currentAmount: 5000,
      proposedAmount: 6500,
      deltaAmount: 1500,
      explanation: 'Więcej uczestników NP',
      justification: 'Więcej uczestników NP'
    }
  ];

  const { buffer: buf1 } = await generateAmendmentDraftXlsxBuffer(budget, onlyRevItemsDiff, {
    language: 'pl',
    draftCategories
  });
  const wb1 = new ExcelJS.Workbook();
  await wb1.xlsx.load(Buffer.from(buf1) as any);
  const planSheet1 = wb1.getWorksheet('Plan')!;
  assert.ok(planSheet1, 'Plan sheet should exist');

  const rows1: Array<{ name: string; changeType: string; justification: string }> = [];
  planSheet1.eachRow((row) => {
    const name = String(row.getCell(3).value || '');
    if (name.includes('National Platform')) {
      rows1.push({
        name,
        changeType: String(row.getCell(8).value || ''),
        justification: String(row.getCell(9).value || '')
      });
    }
  });

  assert.equal(rows1.length, 2, 'Both REVENUE:NP and EXPENSE:NP rows should be rendered');
  const revRow1 = rows1.find((r) => r.name.includes('Przychody'))!;
  const expRow1 = rows1.find((r) => r.name.includes('Koszty'))!;
  assert.equal(revRow1.justification, 'Więcej uczestników NP');
  assert.ok(revRow1.changeType.length > 0, 'Modified REVENUE:NP should show change type');
  assert.equal(expRow1.justification, '', 'Unmodified EXPENSE:NP must not inherit REVENUE:NP justification');
  assert.equal(expRow1.changeType, '', 'Unmodified EXPENSE:NP must not inherit REVENUE:NP change type');

  // Now amend BOTH REVENUE:NP and EXPENSE:NP with distinct justifications
  draftCategories[0].expenses.items[0].plannedAmount = 4800;
  const bothItemsDiff: BudgetAmendmentItem[] = [
    ...onlyRevItemsDiff,
    {
      lineId: 'exp_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Koszty', en: 'National Platform — Expense' },
      type: 'EXPENSE',
      changeType: 'MODIFY_LINE',
      currentAmount: 4000,
      proposedAmount: 4800,
      deltaAmount: 800,
      explanation: 'Wyższe koszty cateringu',
      justification: 'Wyższe koszty cateringu'
    }
  ];

  const { buffer: buf2 } = await generateAmendmentDraftXlsxBuffer(budget, bothItemsDiff, {
    language: 'pl',
    draftCategories
  });
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.load(Buffer.from(buf2) as any);
  const planSheet2 = wb2.getWorksheet('Plan')!;

  const rows2: Array<{ name: string; justification: string }> = [];
  planSheet2.eachRow((row) => {
    const name = String(row.getCell(3).value || '');
    if (name.includes('National Platform')) {
      rows2.push({
        name,
        justification: String(row.getCell(9).value || '')
      });
    }
  });

  const revRow2 = rows2.find((r) => r.name.includes('Przychody'))!;
  const expRow2 = rows2.find((r) => r.name.includes('Koszty'))!;
  assert.equal(revRow2.justification, 'Więcej uczestników NP');
  assert.equal(expRow2.justification, 'Wyższe koszty cateringu');
});

test('generateAmendmentDraftXlsxBuffer supports includeExecution toggle, bilingual headers, and unified draft subtitles', async () => {
  const budget = buildDualSidedBudget();
  (budget.categories[0].revenues.items[0] as BudgetLineItem).actualAmount = 3200;
  (budget.categories[0].expenses.items[0] as BudgetLineItem).actualAmount = 1500;
  (budget.categories[0].expenses.items[1] as BudgetLineItem).actualAmount = 250;
  budget.categories[0].expenses.items = [
    {
      id: 'grp_events',
      type: 'GROUP',
      name: { pl: 'Grupa Wydarzenia', en: 'Events Group' },
      displayOrder: 0,
      items: budget.categories[0].expenses.items
    } as any
  ];

  const draftCategories = JSON.parse(JSON.stringify(budget.categories));
  draftCategories[0].revenues.items[0].plannedAmount = 6500;
  draftCategories[0].expenses.items[0].items[0].plannedAmount = 4800;

  const itemsDiff: BudgetAmendmentItem[] = [
    {
      lineId: 'rev_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Przychody', en: 'National Platform — Revenue' },
      type: 'REVENUE',
      changeType: 'MODIFY_LINE',
      currentAmount: 5000,
      proposedAmount: 6500,
      deltaAmount: 1500,
      actualAmountAtTime: 3200,
      explanation: 'Więcej uczestników NP',
      justification: 'Więcej uczestników NP',
      categoryPath: 'Projekty > Przychody'
    },
    {
      lineId: 'exp_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Koszty', en: 'National Platform — Expense' },
      type: 'EXPENSE',
      changeType: 'MODIFY_LINE',
      currentAmount: 4000,
      proposedAmount: 4800,
      deltaAmount: 800,
      actualAmountAtTime: 1500,
      explanation: 'Wyższe koszty cateringu',
      justification: 'Wyższe koszty cateringu',
      categoryPath: 'Projekty > Koszty > Grupa Wydarzenia'
    }
  ];

  // 1) With execution (PL)
  const resWithExec = await generateAmendmentDraftXlsxBuffer(budget, itemsDiff, {
    language: 'pl',
    includeExecution: true,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY',
    draftCategories
  });
  const wbWithExec = new ExcelJS.Workbook();
  await wbWithExec.xlsx.load(Buffer.from(resWithExec.buffer) as any);
  const changesPl = wbWithExec.getWorksheet('Zmiany')!;
  const planPl = wbWithExec.getWorksheet('Plan')!;
  assert.ok(changesPl && planPl, 'Zmiany and Plan sheets should exist');

  const changesPlSubtitle = String(changesPl.getCell('A2').value || '');
  const planPlSubtitle = String(planPl.getCell('A2').value || '');
  assert.ok(changesPlSubtitle.includes('PROJEKT ZMIAN | Stan na dzień: 10.12.2026'), changesPlSubtitle);
  assert.ok(planPlSubtitle.includes('PROJEKT ZMIAN | Stan na dzień: 10.12.2026'), planPlSubtitle);
  assert.ok(!changesPl.getCell('A2').font?.italic);
  assert.ok(!planPl.getCell('A2').font?.italic);
  assert.ok(String(changesPl.headerFooter?.oddFooter || '').includes('Strona &P z &N'));
  assert.ok(String(planPl.headerFooter?.oddFooter || '').includes('Strona &P z &N'));

  const changesPlHeaders = (changesPl.getRow(3).values as unknown[]).map((v) => String(v || ''));
  assert.ok(changesPlHeaders.some((v) => v.includes('Wykonanie')), 'Zmiany header should include Wykonanie');

  let foundPlanNpRevExec: unknown = null;
  let foundPlanBiuroExec: unknown = null;
  planPl.eachRow((row) => {
    const name = String(row.getCell(3).value || '');
    if (name.includes('National Platform') && name.includes('Przychody')) foundPlanNpRevExec = row.getCell(7).value;
    if (name === 'Biuro') foundPlanBiuroExec = row.getCell(7).value;
  });
  assert.equal(foundPlanNpRevExec, 3200);
  assert.equal(foundPlanBiuroExec, 250);

  // 2) Without execution (EN) — no date prefix in subtitle, and Category / Group translated to English
  const resNoExec = await generateAmendmentDraftXlsxBuffer(budget, itemsDiff, {
    language: 'en',
    includeExecution: false,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY',
    draftCategories
  });
  const wbNoExec = new ExcelJS.Workbook();
  await wbNoExec.xlsx.load(Buffer.from(resNoExec.buffer) as any);
  const changesEn = wbNoExec.getWorksheet('Changes')!;
  const planEn = wbNoExec.getWorksheet('Plan')!;
  assert.ok(changesEn && planEn, 'Changes and Plan sheets should exist');

  const changesEnSubtitle = String(changesEn.getCell('A2').value || '');
  const planEnSubtitle = String(planEn.getCell('A2').value || '');
  assert.equal(changesEnSubtitle, 'PROPOSED CHANGES');
  assert.equal(planEnSubtitle, 'PROPOSED CHANGES');

  const changesEnHeaders = (changesEn.getRow(3).values as unknown[]).map((v) => String(v || ''));
  assert.ok(!changesEnHeaders.some((h) => h.includes('Execution')), 'Changes without execution must omit Execution column');

  const changesEnPaths: string[] = [];
  changesEn.eachRow((row, rowNumber) => {
    if (rowNumber >= 4) {
      const catVal = String(row.getCell(2).value || '');
      if (catVal) changesEnPaths.push(catVal);
    }
  });
  assert.ok(changesEnPaths.includes('Projects > Revenue'), JSON.stringify(changesEnPaths));
  assert.ok(changesEnPaths.includes('Projects > Expense > Events Group'), JSON.stringify(changesEnPaths));
  assert.ok(!changesEnPaths.some((p) => p.includes('Projekty') || p.includes('Grupa Wydarzenia')), JSON.stringify(changesEnPaths));

  let planEnNpJust = '';
  planEn.eachRow((row) => {
    const name = String(row.getCell(3).value || '');
    if (name.includes('National Platform') && name.includes('Revenue')) {
      planEnNpJust = String(row.getCell(8).value || '');
    }
  });
  assert.equal(planEnNpJust, 'Więcej uczestników NP');

  // 3) Bilingual ('both')
  const resBoth = await generateAmendmentDraftXlsxBuffer(budget, itemsDiff, {
    language: 'both',
    includeExecution: true,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY',
    draftCategories
  });
  assert.ok(resBoth.filename.endsWith('_pl_en.xlsx'), resBoth.filename);
  const wbBoth = new ExcelJS.Workbook();
  await wbBoth.xlsx.load(Buffer.from(resBoth.buffer) as any);
  assert.equal(wbBoth.worksheets.length, 2);
  const changesBothSub = String(wbBoth.worksheets[0].getCell('A2').value || '');
  const planBothSub = String(wbBoth.worksheets[1].getCell('A2').value || '');
  assert.ok(changesBothSub.includes('PROJEKT ZMIAN / PROPOSED CHANGES | Stan na dzień / As of: 10.12.2026'), changesBothSub);
  assert.ok(planBothSub.includes('PROJEKT ZMIAN / PROPOSED CHANGES | Stan na dzień / As of: 10.12.2026'), planBothSub);
  const changesBothHeaders = (wbBoth.worksheets[0].getRow(3).values as unknown[]).map((v) => String(v || ''));
  assert.ok(changesBothHeaders.some((h) => h.includes('Wykonanie / Execution')));
  const changesBothPaths: string[] = [];
  wbBoth.worksheets[0].eachRow((row, rowNumber) => {
    if (rowNumber >= 4) {
      const catVal = String(row.getCell(2).value || '');
      if (catVal) changesBothPaths.push(catVal);
    }
  });
  assert.ok(
    changesBothPaths.includes('Projekty / Projects > Koszty / Expense > Grupa Wydarzenia / Events Group'),
    JSON.stringify(changesBothPaths)
  );
});

test('generateAmendmentDraftHtmlReport and generateAmendmentDraftCsvContent respect includeExecution and language options', () => {
  const budget = buildDualSidedBudget();
  budget.categories[0].expenses.items = [
    {
      id: 'grp_events',
      type: 'GROUP',
      name: { pl: 'Grupa Wydarzenia', en: 'Events Group' },
      displayOrder: 0,
      items: budget.categories[0].expenses.items
    } as any
  ];

  const itemsDiff: BudgetAmendmentItem[] = [
    {
      lineId: 'rev_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Przychody', en: 'National Platform — Revenue' },
      type: 'REVENUE',
      changeType: 'ADD_LINE',
      currentAmount: 0,
      proposedAmount: 6500,
      deltaAmount: 6500,
      actualAmountAtTime: 3200,
      explanation: 'Nowa pozycja',
      justification: 'Nowa pozycja',
      categoryPath: 'Projekty > Przychody'
    },
    {
      lineId: 'exp_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Koszty', en: 'National Platform — Expense' },
      type: 'EXPENSE',
      changeType: 'MODIFY_LINE',
      currentAmount: 4000,
      proposedAmount: 4800,
      deltaAmount: 800,
      actualAmountAtTime: 1500,
      explanation: 'Korekta grupy',
      justification: 'Korekta grupy',
      categoryPath: 'Projekty > Koszty > Grupa Wydarzenia'
    }
  ];

  const htmlWithExec = generateAmendmentDraftHtmlReport(budget, itemsDiff, {
    language: 'pl',
    includeExecution: true,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY'
  });
  assert.ok(htmlWithExec.includes('<div class="subtitle"><strong>PROJEKT ZMIAN</strong></div>'));
  assert.ok(htmlWithExec.includes('<div class="subtitle-meta">Stan na dzień: <strong>10.12.2026</strong></div>'));
  assert.ok(htmlWithExec.includes('Wykonanie'));
  assert.ok(
    htmlWithExec.includes('3200,00') ||
      htmlWithExec.includes('3&nbsp;200,00') ||
      htmlWithExec.includes('3 200,00') ||
      htmlWithExec.includes('3\u00a0200,00')
  );

  const htmlNoExec = generateAmendmentDraftHtmlReport(budget, itemsDiff, {
    language: 'en',
    includeExecution: false,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY'
  });
  assert.ok(!htmlNoExec.includes('Generated on'));
  assert.ok(!htmlNoExec.includes('10.12.2026'));
  assert.ok(htmlNoExec.includes('<strong>PROPOSED CHANGES</strong>'));
  assert.ok(!htmlNoExec.includes('Status:'));
  assert.ok(!htmlNoExec.includes('Execution [PLN]'));
  assert.ok(!htmlNoExec.includes('3,200.00') && !htmlNoExec.includes('3200.00') && !htmlNoExec.includes('3200,00'));
  assert.ok(htmlNoExec.includes('Projects'));
  assert.ok(htmlNoExec.includes('Events Group'));
  assert.ok(!htmlNoExec.includes('Projekty'));
  assert.ok(!htmlNoExec.includes('Grupa Wydarzenia'));

  const htmlBoth = generateAmendmentDraftHtmlReport(budget, itemsDiff, {
    language: 'both',
    includeExecution: true,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY'
  });
  assert.ok(htmlBoth.includes('Wykonanie / Execution'));
  assert.ok(htmlBoth.includes('NOWA / NEW'));
  assert.ok(htmlBoth.includes('Projekty / Projects'));
  assert.ok(htmlBoth.includes('Grupa Wydarzenia / Events Group'));

  const csvWithExec = generateAmendmentDraftCsvContent(budget, itemsDiff, {
    language: 'pl',
    includeExecution: true,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY'
  });
  assert.ok(csvWithExec.includes('PROJEKT ZMIAN | Stan na dzień: 2026-12-10'));
  assert.ok(csvWithExec.includes('Wykonanie [PLN]'));
  assert.ok(csvWithExec.includes('3200,00'));

  const csvNoExec = generateAmendmentDraftCsvContent(budget, itemsDiff, {
    language: 'en',
    includeExecution: false,
    asOfDate: '2026-12-10',
    dateFormat: 'DD.MM.YYYY'
  });
  assert.ok(!csvNoExec.includes('Generated on'));
  assert.ok(!csvNoExec.includes('2026-12-10'));
  assert.ok(csvNoExec.includes('PROPOSED CHANGES'));
  assert.ok(!csvNoExec.includes('Status:'));
  assert.ok(!csvNoExec.includes('Execution [PLN]'));
  assert.ok(!csvNoExec.includes('3200,00') && !csvNoExec.includes('3200.00'));
  assert.ok(csvNoExec.includes('Projects > Expense > Events Group'));
  assert.ok(!csvNoExec.includes('Grupa Wydarzenia'));
});

test('ACCOUNTING signed PLN format avoids trailing unquoted space after 0.00 (no /1000 scaling in Polish Excel)', async () => {
  assert.ok(!SIGNED_ACCOUNTING_PLN_FORMAT.includes('0.00 '), SIGNED_ACCOUNTING_PLN_FORMAT);
  assert.ok(SIGNED_ACCOUNTING_PLN_FORMAT.includes('_(* "+"#,##0.00_)" PLN"_)'), SIGNED_ACCOUNTING_PLN_FORMAT);

  const budget = buildDualSidedBudget();
  (budget.categories[0].expenses.items[0] as BudgetLineItem).budgetedAmount = 82746.78;
  (budget.categories[0].expenses.items[0] as BudgetLineItem).plannedAmount = 82746.78;
  const draftCategories = JSON.parse(JSON.stringify(budget.categories));
  draftCategories[0].expenses.items[0].plannedAmount = 571068.36;

  const itemsDiff: BudgetAmendmentItem[] = [
    {
      lineId: 'exp_np',
      budgetCode: 'NP',
      lineCode: 'NP',
      lineName: { pl: 'National Platform — Koszty', en: 'National Platform — Expense' },
      type: 'EXPENSE',
      changeType: 'MODIFY_LINE',
      currentAmount: 82746.78,
      proposedAmount: 571068.36,
      deltaAmount: 488321.58,
      explanation: 'Test skala',
      justification: 'Test skala'
    }
  ];

  const { buffer } = await generateAmendmentDraftXlsxBuffer(budget, itemsDiff, {
    language: 'pl',
    numberFormatMode: 'ACCOUNTING',
    includeExecution: false,
    draftCategories
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(buffer) as any);
  const changes = wb.getWorksheet('Zmiany')!;
  let deltaCell: any = null;
  changes.eachRow((row) => {
    if (String(row.getCell(3).value || '').includes('National Platform')) {
      deltaCell = row.getCell(6);
    }
  });
  assert.ok(deltaCell, 'Delta cell should exist');
  assert.equal(deltaCell.numFmt, SIGNED_ACCOUNTING_PLN_FORMAT);
  assert.equal(Math.round(deltaCell.value.result * 100) / 100, 488321.58);
});

test('formatBudgetStatus and formatBudgetHeaderLabel omit Status prefix and prefer resolution', () => {
  assert.equal(formatBudgetStatus('DRAFT', 'pl'), 'PROJEKT BUDŻETU');
  assert.equal(formatBudgetStatus('DRAFT', 'en'), 'PROPOSED BUDGET');
  assert.equal(formatBudgetStatus('DRAFT', 'both'), 'PROJEKT BUDŻETU / PROPOSED BUDGET');
  assert.equal(formatBudgetStatus('AMENDED', 'pl'), 'ZMIENIONY');
  assert.equal(formatBudgetStatus('AMENDED', 'en'), 'AMENDED');

  const withRes = formatBudgetHeaderLabel(
    { status: 'AMENDED', resolutionNumber: '34/26', adoptedDate: '2026-11-10' },
    'pl',
    'DD.MM.YYYY'
  );
  assert.equal(withRes.isResolution, true);
  assert.equal(withRes.text, 'Uchwała WZD 34/26 z dnia 10.11.2026');

  const withResEn = formatBudgetHeaderLabel(
    { status: 'ADOPTED', resolutionNumber: '34/26', adoptedDate: '2026-11-10' },
    'en',
    'DD.MM.YYYY'
  );
  assert.equal(withResEn.isResolution, true);
  assert.equal(withResEn.text, 'NA Resolution 34/26 of 10.11.2026');

  const draftNoRes = formatBudgetHeaderLabel(
    { status: 'DRAFT', resolutionNumber: '', adoptedDate: undefined },
    'pl',
    'DD.MM.YYYY'
  );
  assert.equal(draftNoRes.isResolution, false);
  assert.equal(draftNoRes.text, 'PROJEKT BUDŻETU');

  const amendedNoRes = formatBudgetHeaderLabel(
    { status: 'AMENDED', resolutionNumber: undefined, adoptedDate: undefined },
    'en',
    'DD.MM.YYYY'
  );
  assert.equal(amendedNoRes.isResolution, false);
  assert.equal(amendedNoRes.text, 'AMENDED');
});
