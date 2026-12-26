import test from 'node:test';
import assert from 'node:assert/strict';
import * as ExcelJS from 'exceljs';
import * as JSZip from 'jszip';
import { AnnualBudget } from '../src/models/annual-budget.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { BankTransactionRecord } from '../src/models/cashflow-transaction.model';
import { FiscalMonthlyReport } from '../src/models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  DocumentCompensationRecord,
  InternalTransfer,
  MeetingFolderRecord,
  MeetingRecord,
  SectionSubAccount,
  TermDeposit,
  formatDelegationPurpose
} from '../src/models/subledgers.model';
import {
  generateBudgetXlsxBuffer,
  setXlsxModuleOverrides
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-xlsx-export.util';
import {
  FULL_CASHFLOW_SHEET_NAMES,
  generateFullCashflowXlsxBuffer,
  getFullCashflowSheetNames
} from '../../front-end/src/app/tabs/finances/utils/cashflow-xlsx-export.util';

setXlsxModuleOverrides({ exceljs: ExcelJS, jszip: JSZip });

async function loadWorkbook(buffer: ArrayBuffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(buffer) as any);
  return wb;
}

function buildSampleBudget(): AnnualBudget {
  return new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    diemsBudgetLineCode: 'diety-domyslne',
    depositsInterestBudgetLineCode: 'odsetki-lok',
    openingBalances: {
      bankPln: 10000,
      bankEurStartingBalance: 1000,
      eurExchangeRate: 4.2,
      eurExchangeDate: '2025-12-31',
      bankEurInPln: 4200,
      termDepositsStartingBalance: 5000,
      sectionReservesStartingBalance: 1500
    },
    outOfBudgetCodes: [
      { code: 'VAT', name: 'Rozliczenia VAT', description: 'Podatek VAT poza budżetem', isActive: true, displayOrder: 0 },
      { code: 'PCC', name: 'Podatek PCC', description: 'Nieaktywny kod techniczny', isActive: false, displayOrder: 1 }
    ],
    categories: [
      {
        id: 'cat_1',
        number: 1,
        name: { pl: 'Działalność główna', en: 'Core' },
        revenues: {
          enabled: true,
          type: 'REVENUE',
          items: [
            {
              id: 'l_rev1',
              code: 'grant-eu',
              name: { pl: 'Granty EU', en: 'EU Grants' },
              plannedAmount: 20000,
              actualAmount: 15000
            },
            {
              id: 'l_rev2',
              code: 'odsetki-lok',
              name: { pl: 'Odsetki bankowe', en: 'Interest' },
              plannedAmount: 500,
              actualAmount: 300
            }
          ]
        },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'l_exp1',
              code: 'proj-stat',
              name: { pl: 'Projekty statutowe', en: 'Projects' },
              plannedAmount: 12000,
              actualAmount: 8000
            }
          ]
        }
      }
    ]
  });
}

test('Full cashflow XLSX exports exact 19 sheets in order, adds codes only to cashflow Budget sheet, and orders rows oldest-first', async () => {
  const budget = buildSampleBudget();

  const docs = [
    new DocumentRecord({
      id: 'd_rev_late',
      year: 2026,
      documentType: 'REVENUE',
      invoiceNumber: 'FV/02/2026',
      issuedTo: 'Sponsor B',
      issuedOn: '2026-10-15',
      saleDate: '2026-10-15',
      currency: 'PLN',
      grossAmount: 2460,
      vatAmount: 460,
      netAmount: 2000,
      codeAllocations: [{ linkedCode: 'grant-eu', code: 'grant-eu', amount: 2000, allocatedNetAmount: 2000 }],
      linkedCompensations: [
        { compensationId: 'comp_early', compensationNumber: 'KOMP/01/2026', amount: 300, counterpartyDocNumbers: ['FK/01/2026'] }
      ]
    }),
    new DocumentRecord({
      id: 'd_rev_early_usd',
      year: 2026,
      documentType: 'REVENUE',
      invoiceNumber: 'FV/01/2026',
      issuedTo: 'Partner US',
      issuedOn: '2026-02-01',
      saleDate: '2026-02-01',
      currency: 'PLN',
      originalCurrency: 'USD',
      originalGrossAmount: 1000,
      originalVatAmount: 0,
      originalNetAmount: 1000,
      exchangeRate: 4.0,
      // When originalCurrency is set, grossAmount/netAmount are already stored in PLN!
      grossAmount: 4000,
      vatAmount: 0,
      netAmount: 4000
    }),
    new DocumentRecord({
      id: 'd_cost_comm',
      year: 2026,
      documentType: 'COMMISSION',
      invoiceNumber: 'PROW/05/2026',
      issuedBy: 'Bank SA',
      issuedOn: '2026-05-05',
      saleDate: '2026-05-05',
      currency: 'PLN',
      grossAmount: 25,
      vatAmount: 0,
      netAmount: 25
    }),
    new DocumentRecord({
      id: 'd_cost_early',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FK/01/2026',
      issuedBy: 'Drukarnia',
      issuedOn: '2026-01-18',
      saleDate: '2026-01-18',
      currency: 'PLN',
      grossAmount: 1230,
      vatAmount: 230,
      netAmount: 1000,
      paymentOrigin: 'TRANSACTIONS',
      linkedTransactions: [
        { txId: 'tx_pln_out_partial', amount: 400, date: '2026-01-20', transferTitle: 'Zaliczka częściowo rozliczona', counterparty: 'Hotel' }
      ],
      codeAllocations: [{ linkedCode: 'proj-stat', code: 'proj-stat', amount: 400 }]
    })
  ];

  const txs = [
    // Same-day PLN inflows: seq 3 (earlier) vs seq 1 (later)
    new BankTransactionRecord({
      id: 'tx_pln_in_same_later',
      year: 2026,
      currency: 'PLN',
      bookingDate: '2026-03-10',
      operationDate: '2026-03-10',
      statementSequenceNumber: 1,
      partyName: 'Nadawca Pozniejszy Tego Dnia',
      transferTitle: 'Wpływ drugi',
      amount: 500,
      balanceAfter: 11500
    }),
    new BankTransactionRecord({
      id: 'tx_pln_in_same_earlier',
      year: 2026,
      currency: 'PLN',
      bookingDate: '2026-03-10',
      operationDate: '2026-03-10',
      statementSequenceNumber: 3,
      partyName: 'Nadawca Wczesniejszy Tego Dnia',
      transferTitle: 'Wpływ pierwszy',
      amount: 1000,
      balanceAfter: 11000,
      directBudgetCode: 'grant-eu'
    }),
    new BankTransactionRecord({
      id: 'tx_pln_out_partial',
      year: 2026,
      currency: 'PLN',
      bookingDate: '2026-01-20',
      operationDate: '2026-01-20',
      statementSequenceNumber: 2,
      partyName: 'Hotel',
      transferTitle: 'Zaliczka częściowo rozliczona',
      amount: -600,
      balanceAfter: 9400,
      settlements: [
        { settlementId: 's1', targetType: 'DOCUMENT', targetId: 'd_cost_early', targetLabel: 'FK/01/2026', allocatedAmount: 400 }
      ]
    }),
    new BankTransactionRecord({
      id: 'tx_eur_in_1',
      year: 2026,
      currency: 'EUR',
      exchangeRate: 4.3,
      bookingDate: '2026-04-02',
      operationDate: '2026-04-02',
      statementSequenceNumber: 1,
      partyName: 'ESN AISBL',
      transferTitle: 'Grant EUR',
      amount: 200,
      balanceAfter: 1200,
      directBudgetCode: 'grant-eu'
    }),
    new BankTransactionRecord({
      id: 'tx_eur_out_1',
      year: 2026,
      currency: 'EUR',
      exchangeRate: 4.25,
      bookingDate: '2026-06-15',
      operationDate: '2026-06-15',
      statementSequenceNumber: 1,
      partyName: 'Hostel Prague',
      transferTitle: 'Fee EUR',
      amount: -100,
      balanceAfter: 1100,
      directBudgetCode: ''
    }),
    new BankTransactionRecord({
      id: 'tx_vat_in',
      year: 2026,
      currency: 'PLN',
      bookingDate: '2026-06-20',
      operationDate: '2026-06-20',
      partyName: 'Urząd Skarbowy',
      transferTitle: 'Zwrot VAT',
      amount: 250,
      balanceAfter: 11750,
      directBudgetCode: 'VAT'
    }),
    new BankTransactionRecord({
      id: 'tx_vat_out',
      year: 2026,
      currency: 'PLN',
      bookingDate: '2026-08-10',
      operationDate: '2026-08-10',
      partyName: 'Urząd Skarbowy',
      transferTitle: 'Wpłata VAT',
      amount: -100,
      balanceAfter: 11650,
      directBudgetCode: 'VAT'
    })
  ];

  const compensations = [
    new DocumentCompensationRecord({
      id: 'comp_late',
      year: 2026,
      compensationNumber: 'KOMP/02/2026',
      compensationDate: '2026-09-12',
      counterpartyName: 'Partner Beta',
      currency: 'PLN',
      totalCompensatedAmount: 400,
      costItems: [{ docId: 'c2', year: 2026, documentType: 'COST', invoiceNumber: 'FK/9', currency: 'PLN', compensatedAmount: 400 }],
      revenueItems: [{ docId: 'r2', year: 2026, documentType: 'REVENUE', invoiceNumber: 'FV/9', currency: 'PLN', compensatedAmount: 400 }]
    }),
    new DocumentCompensationRecord({
      id: 'comp_early',
      year: 2026,
      compensationNumber: 'KOMP/01/2026',
      compensationDate: '2026-02-14',
      counterpartyName: 'Partner Alfa',
      currency: 'PLN',
      totalCompensatedAmount: 300,
      costItems: [{ docId: 'c1', year: 2026, documentType: 'COST', invoiceNumber: 'FK/1', currency: 'PLN', compensatedAmount: 300 }],
      revenueItems: [{ docId: 'r1', year: 2026, documentType: 'REVENUE', invoiceNumber: 'FV/1', currency: 'PLN', compensatedAmount: 300 }]
    })
  ];

  const fiscalReports = [
    new FiscalMonthlyReport({
      id: 'fiscal_2026_05',
      year: 2026,
      monthKey: '2026-05',
      dailyReports: [
        {
          id: 'dr2',
          saleDate: '2026-05-20',
          printDate: '2026-05-20',
          reportNumber: '02/05/2026',
          grossAmount: 246,
          vatAmount: 46,
          netAmount: 200,
          linkedTransactions: [{ txId: 'tx_pos_1', amount: 246, date: '2026-05-22', transferTitle: 'Rozliczenie terminala POS' }]
        }
      ]
    }),
    new FiscalMonthlyReport({
      id: 'fiscal_2026_01',
      year: 2026,
      monthKey: '2026-01',
      dailyReports: [
        {
          id: 'dr1',
          saleDate: '2026-01-11',
          printDate: '2026-01-11',
          reportNumber: '01/01/2026',
          printoutCode: 'PRN-999',
          linkedBudgetCode: 'cad',
          grossAmount: 123,
          vatAmount: 23,
          netAmount: 100
        }
      ]
    })
  ];

  const folders = [
    new MeetingFolderRecord({ id: 'fld_ev', year: 2026, folderKind: 'EVENT', namePl: 'Wydarzenia statutowe' })
  ];
  const meetings = [
    new MeetingRecord({
      id: 'ev_late',
      year: 2026,
      subBudgetKind: 'EVENT',
      folderId: 'fld_ev',
      code: 'NA2',
      name: 'National Assembly Jesień',
      startDate: '2026-11-05',
      status: 'SETTLED',
      totalRevenue: 5000,
      totalCost: 4000,
      federationGrant: 500
    }),
    new MeetingRecord({
      id: 'ev_early',
      year: 2026,
      subBudgetKind: 'EVENT',
      folderId: 'fld_ev',
      code: 'NA1',
      name: 'National Assembly Wiosna',
      startDate: '2026-03-20',
      status: 'PLANNED',
      totalRevenue: 3000,
      totalCost: 2500,
      federationGrant: 0
    }),
    new MeetingRecord({
      id: 'grp_1',
      year: 2026,
      subBudgetKind: 'GROUP',
      termPeriod: 'H1',
      name: 'IT Coordinator',
      ownerName: 'Jan Nowak',
      expenseBudgetCode: 'proj-stat',
      lines: [
        { id: 'gl1', code: 'it-servers', name: 'Serwery', plannedAmount: 1000, actualAmount: 400 }
      ]
    })
  ];

  const advances = [
    new AdvanceRecord({
      id: 'adv_late',
      year: 2026,
      advanceNumber: '02/2026',
      recipientName: 'Anna B',
      payoutDate: '2026-09-01',
      currency: 'EUR',
      payoutExchangeRate: 4.2,
      payoutGrossAmount: 100,
      usedGrossAmount: 0,
      isSettled: false
    }),
    new AdvanceRecord({
      id: 'adv_early',
      year: 2026,
      advanceNumber: '01/2026',
      recipientName: 'Marek A',
      payoutDate: '2026-01-15',
      currency: 'PLN',
      payoutGrossAmount: 500,
      usedGrossAmount: 500,
      isSettled: true
    })
  ];

  const delegations = [
    new DelegationRecord({
      id: 'del_late',
      year: 2026,
      sequenceNumber: '02/2026',
      recipientName: 'Osoba 2',
      receivedDate: '2026-08-12',
      startDate: '2026-08-01',
      // Verify legacy ticketsAmount + otherExpensesAmount still loads cleanly into costsAmount
      ticketsAmount: 300,
      otherExpensesAmount: 50,
      diemAmount: 150,
      expensesBudgetCode: 'proj-stat'
    }),
    new DelegationRecord({
      id: 'del_early',
      year: 2026,
      sequenceNumber: '01/2026',
      recipientName: 'Osoba 1',
      receivedDate: '2026-02-10',
      startDate: '2026-02-01',
      endDate: '2026-02-05',
      settledDate: '2026-02-12',
      destination: 'Wyjazd NA Kraków',
      purpose: 'Wyjazd NA Kraków',
      costsAmount: 200,
      diemAmount: 100,
      expensesBudgetCode: 'proj-stat'
    })
  ];

  const sections = [
    new SectionSubAccount({ id: 'sec_hidden', year: 2026, sectionCode: 'sOld', sectionName: 'Zlikwidowana Sekcja', isActive: false, deactivatedAtYear: 2025, startingBalance: 999 }),
    new SectionSubAccount({ id: 'sec_z', year: 2026, sectionCode: 'sWaw', sectionName: 'ESN UW Warszawa', isActive: true, startingBalance: 1000, txRevenues: 500, txCosts: 200 }),
    new SectionSubAccount({ id: 'sec_a', year: 2026, sectionCode: 'sAgh', sectionName: 'ESN AGH Kraków', isActive: true, startingBalance: 500, txRevenues: 300, txCosts: 100 })
  ];

  const transfers = [
    new InternalTransfer({ id: 'tr_2', year: 2026, date: '2026-09-01', fromBudgetCode: 'proj-stat', toBudgetCode: 'sAgh', amount: 250, justification: 'Późny', approvedBy: 'Zarząd' }),
    new InternalTransfer({ id: 'tr_1', year: 2026, date: '2026-02-15', fromBudgetCode: 'proj-stat', toBudgetCode: 'sWaw', amount: 150, justification: 'Wczesny', approvedBy: 'Skarbnik' })
  ];

  const deposits = [
    new TermDeposit({ id: 'dep_2', year: 2026, bankName: 'Bank B', principalAmount: 5000, currency: 'PLN', interestRate: 4.5, startDate: '2026-07-01', maturityDate: '2026-12-30', status: 'ACTIVE', capitalizedInterest: 100 }),
    new TermDeposit({ id: 'dep_1', year: 2025, bankName: 'Bank A', principalAmount: 3000, currency: 'PLN', interestRate: 5.0, startDate: '2025-11-01', maturityDate: '2026-05-01', status: 'MATURED', capitalizedInterest: 150 })
  ];

  const { buffer, filename } = await generateFullCashflowXlsxBuffer({
    year: 2026,
    asOfDate: '2026-12-31',
    lang: 'pl',
    calculationMode: 'NET',
    numberDisplayFormat: 'STANDARD',
    fallbackEurRate: 4.3,
    budget,
    documents: docs,
    compensations,
    fiscalReports,
    transactions: txs,
    meetings,
    meetingFolders: folders,
    advances,
    delegations,
    sections,
    transfers,
    deposits
  });

  assert.equal(filename, 'cashflow_2026_2026-12-31_pl.xlsx');
  const wb = await loadWorkbook(buffer);

  // 1. Exact 20 worksheets in exact order
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    [...FULL_CASHFLOW_SHEET_NAMES]
  );

  // 2. Budżet sheet has 'Kod' column and codes; regular budget execution export does NOT; Kody techniczne sits right next to Budżet
  const budgetWs = wb.getWorksheet('Budżet')!;
  assert.equal(budgetWs.getRow(3).getCell(3).value, 'Kod');
  let foundGrantEu = false;
  budgetWs.eachRow((row) => {
    if (row.getCell(3).value === 'grant-eu') foundGrantEu = true;
  });
  assert.equal(foundGrantEu, true);

  const techWs = wb.getWorksheet('Kody techniczne')!;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((c) => techWs.getRow(3).getCell(c).value),
    ['Lp.', 'Kod', 'Nazwa', 'Opis / Przeznaczenie', 'Wpływy / Przychody (PLN)', 'Wydatki / Koszty (PLN)', 'Przypisane środki (PLN)', 'Status']
  );
  assert.equal(techWs.getRow(4).getCell(2).value, 'VAT');
  assert.equal(techWs.getRow(4).getCell(5).value, 250);
  assert.equal(techWs.getRow(4).getCell(6).value, 100);
  assert.equal((techWs.getRow(4).getCell(7).value as any).formula, 'E4-F4');
  assert.equal((techWs.getRow(4).getCell(7).value as any).result, 150);
  assert.equal(techWs.getRow(4).getCell(8).value, 'AKTYWNY');
  assert.equal(techWs.getRow(5).getCell(2).value, 'PCC');
  assert.equal(techWs.getRow(5).getCell(8).value, 'NIEAKTYWNY');
  assert.equal((techWs.getRow(6).getCell(7).value as any).result, 150);

  const regularBudgetExport = await generateBudgetXlsxBuffer(budget, 'EXECUTION', '2026-12-31', 'pl');
  assert.equal(regularBudgetExport.filename, 'budzet_wykonanie_2026_2026-12-31.xlsx');
  const regularWb = await loadWorkbook(regularBudgetExport.buffer);
  assert.equal(regularWb.getWorksheet('Wykonanie budżetu')!.getRow(3).getCell(3).value, 'Nazwa');

  // 3. Stan środków matches execution export structure (4 cols) + European EUR notes & opening section reserves
  const balWs = wb.getWorksheet('Stan środków')!;
  assert.equal(balWs.getRow(2).getCell(1).value, 'Pozycja');
  assert.equal(balWs.getRow(2).getCell(2).value, 'Bilans otwarcia');
  assert.match(String(balWs.getRow(4).getCell(4).value), /Bilans otwarcia: 1\u00a0000,00 EUR \(kurs NBP z dnia 31\.12\.2025: 4,2000\)/);
  assert.equal(balWs.getRow(6).getCell(1).value, 'Kasa gotówkowa (PLN)');
  assert.equal(balWs.getRow(7).getCell(1).value, 'Łączne środki');
  assert.equal((balWs.getRow(7).getCell(3).value as any).formula, 'SUM(C3:C6)');
  assert.equal(balWs.getRow(8).getCell(1).value, 'Rezerwy sekcji lokalnych (środki powierzone)');
  assert.equal(balWs.getRow(8).getCell(2).value, 1500);
  assert.equal(balWs.getRow(8).getCell(3).value, 2000);

  // 4. Niezabudżetowane przepływy has top SUMIF summary formulas & itemized oldest-first transactions below
  const ubWs = wb.getWorksheet('Niezabudżetowane przepływy')!;
  assert.match(String((ubWs.getRow(4).getCell(5).value as any).formula), /^SUMIF\(E9:E\d+,"Wpływ",L9:L\d+\)$/);
  assert.match(String((ubWs.getRow(5).getCell(5).value as any).formula), /^SUMIF\(E9:E\d+,"Wydatek",L9:L\d+\)$/);
  assert.equal((ubWs.getRow(6).getCell(5).value as any).formula, 'E4-E5');
  // Itemized oldest-first: 2026-01-20 (-600, remaining 200), 2026-03-10 (+500), 2026-06-15 (-100 EUR => 425 PLN)
  // Note: tx_pln_in_same_earlier has directBudgetCode so must NOT appear; grant-eu EUR has directBudgetCode so must NOT appear
  assert.equal(ubWs.getRow(9).getCell(2).value, '20.01.2026');
  assert.equal((ubWs.getRow(9).getCell(10).value as any).formula, 'ROUND(ABS(H9)-I9,2)');
  assert.equal((ubWs.getRow(9).getCell(10).value as any).result, 200);
  assert.equal(ubWs.getRow(10).getCell(2).value, '10.03.2026');
  assert.equal(ubWs.getRow(11).getCell(2).value, '15.06.2026');
  assert.equal(ubWs.getRow(12).getCell(12).value && (ubWs.getRow(12).getCell(12).value as any).result, 1125); // 200 + 500 + 425

  // 5. Dokumenty przychodów (oldest-first + USD originalCurrency PLN check + linked settlement column)
  const revDocsWs = wb.getWorksheet('Dokumenty przychodów')!;
  assert.ok(!revDocsWs.getRow(2).getCell(1).font?.italic);
  assert.match(
    String(revDocsWs.getRow(2).getCell(1).value),
    /^Liczba dokumentów: \d+ \| Stan na dzień: 31\.12\.2026$/
  );
  assert.ok(String(revDocsWs.headerFooter?.oddFooter || '').includes('DOKUMENTY PRZYCHODÓW 2026'));
  assert.ok(String(revDocsWs.headerFooter?.oddFooter || '').includes('Strona &P z &N'));
  assert.equal(revDocsWs.getRow(3).getCell(19).value, 'Powiązane transakcje / rozliczenia');
  assert.equal(revDocsWs.getRow(4).getCell(5).value, 'FV/01/2026'); // 2026-02-01
  assert.equal(revDocsWs.getRow(4).getCell(16).value, 4000); // Not double-multiplied!
  assert.equal(revDocsWs.getRow(5).getCell(5).value, 'FV/02/2026'); // 2026-10-15
  assert.match(String(revDocsWs.getRow(5).getCell(19).value), /Kompensata KOMP\/01\/2026 z FK\/01\/2026/);

  // 6. Dokumenty kosztów (includes COST & COMMISSION, oldest-first + linked settlement column)
  const costDocsWs = wb.getWorksheet('Dokumenty kosztów')!;
  assert.equal(costDocsWs.getRow(3).getCell(23).value, 'Powiązane transakcje / rozliczenia');
  assert.equal(costDocsWs.getRow(4).getCell(7).value, 'FK/01/2026'); // 2026-01-18
  assert.match(String(costDocsWs.getRow(4).getCell(23).value), /Przelew 20\.01\.2026 "Zaliczka częściowo rozliczona" \(400\.00 PLN\)/);
  assert.equal(costDocsWs.getRow(5).getCell(5).value, 'Prowizja'); // COMMISSION on 2026-05-05

  // 7. Wpływy PLN same-day tie-break oldest-first (seq 3 before seq 1) & Wydatki PLN resolved budget codes
  const inPlnWs = wb.getWorksheet('Wpływy PLN')!;
  assert.equal(inPlnWs.getRow(4).getCell(4).value, 'Nadawca Wczesniejszy Tego Dnia');
  assert.equal(inPlnWs.getRow(5).getCell(4).value, 'Nadawca Pozniejszy Tego Dnia');
  const outPlnWs = wb.getWorksheet('Wydatki PLN')!;
  assert.match(String(outPlnWs.getRow(4).getCell(10).value), /FK\/01\/2026 \[proj-stat\] \(400\.00 PLN\)/);
  assert.equal(outPlnWs.getRow(3).getCell(11).value, 'Uwagi');
  assert.equal(outPlnWs.getRow(3).getCell(12).value, null);
  const inEurWs = wb.getWorksheet('Wpływy EUR')!;
  assert.equal(inEurWs.getRow(3).getCell(14).value, 'Uwagi');
  assert.equal(inEurWs.getRow(3).getCell(15).value, null);

  // 7b. Raporty fiskalne: no printoutCode, legacy linkedBudgetCode ('cad') ignored/cleared, linked transactions column present
  const fiscWs = wb.getWorksheet('Raporty fiskalne')!;
  assert.deepEqual(
    [5, 6, 7, 8, 9, 10, 11, 12, 13].map((c) => fiscWs.getRow(3).getCell(c).value),
    ['Nr raportu dobowego', 'Brutto (PLN)', 'VAT (PLN)', 'Netto (PLN)', 'Rozliczono z banku (PLN)', 'Powiązane transakcje', 'Kody alokacji', 'Status', 'Uwagi']
  );
  assert.equal(fiscWs.getRow(4).getCell(11).value, '');
  assert.match(String(fiscWs.getRow(5).getCell(10).value), /22\.05\.2026 "Rozliczenie terminala POS" \(246\.00 PLN\)/);
  const serializedFiscal = JSON.parse(JSON.stringify(fiscalReports[1].dailyReports[0]));
  assert.equal(serializedFiscal.linkedBudgetCode, undefined);
  assert.equal(serializedFiscal.printoutCode, undefined);

  // 8. Spotkania i projekty (trimmed 12 cols without Start/End, Typ, Miasto, Grant) vs Budżety operacyjne
  const evWs = wb.getWorksheet('Spotkania i projekty')!;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => evWs.getRow(3).getCell(c).value),
    ['Lp.', 'Folder', 'Kod', 'Nazwa spotkania / projektu', 'Linia przychodów', 'Linia kosztów', 'Przychody (PLN)', 'Koszty (PLN)', 'Wynik netto (PLN)', 'Status', 'Aktywne', 'Uwagi']
  );
  assert.equal(evWs.getRow(3).getCell(13).value, null);
  assert.equal(evWs.getRow(4).getCell(3).value, 'NA1');
  assert.equal(evWs.getRow(4).getCell(10).value, 'OTWARTY');
  assert.equal(evWs.getRow(5).getCell(3).value, 'NA2');
  assert.equal((evWs.getRow(5).getCell(9).value as any).formula, 'G5-H5');
  assert.equal((evWs.getRow(5).getCell(9).value as any).result, 1000);
  assert.equal(evWs.getRow(5).getCell(10).value, 'ROZLICZONY');
  const opWs = wb.getWorksheet('Budżety operacyjne')!;
  assert.equal(opWs.getRow(3).getCell(5).value, 'Kod linii');
  assert.equal(opWs.getRow(3).getCell(13).value, 'Uwagi');
  assert.equal(opWs.getRow(3).getCell(14).value, null);
  assert.equal(opWs.getRow(4).getCell(5).value, 'it-servers');

  // 9. Delegacje: no start/end date cols, deduplicated description, fallback diems code; Sekcje: 5 monetary cols
  assert.equal(formatDelegationPurpose({ destination: 'Opis', purpose: 'Opis' }), 'Opis');
  const delWs = wb.getWorksheet('Delegacje')!;
  assert.equal(delWs.getRow(3).getCell(2).value, 'Data wpływu');
  assert.equal(delWs.getRow(3).getCell(3).value, 'Data rozliczenia');
  assert.equal(delWs.getRow(3).getCell(4).value, 'Nr delegacji');
  assert.equal(delWs.getRow(3).getCell(6).value, 'Funkcja');
  assert.equal(delWs.getRow(4).getCell(3).value, '12.02.2026');
  assert.equal(delWs.getRow(4).getCell(4).value, '01/2026');
  assert.equal(delWs.getRow(4).getCell(7).value, 'Wyjazd NA Kraków');
  assert.equal(delWs.getRow(4).getCell(9).value, 'diety-domyslne');
  assert.deepEqual(
    [10, 11, 12].map((c) => delWs.getRow(3).getCell(c).value),
    ['Koszty (PLN)', 'Diety (PLN)', 'Razem (PLN)']
  );
  assert.equal((delWs.getRow(4).getCell(12).value as any).formula, 'J4+K4');
  assert.equal((delWs.getRow(4).getCell(12).value as any).result, 300);
  assert.equal(delWs.getRow(5).getCell(10).value, 350);
  const serializedDel = JSON.parse(JSON.stringify(delegations[1]));
  assert.equal(serializedDel.costsAmount, 200);
  assert.equal(serializedDel.ticketsAmount, undefined);
  assert.equal(serializedDel.otherExpensesAmount, undefined);

  const secWs = wb.getWorksheet('Sekcje')!;
  assert.deepEqual(
    [5, 6, 7, 8, 9, 10, 11].map((c) => secWs.getRow(3).getCell(c).value),
    ['Stan początkowy (PLN)', 'Wpływy (PLN)', 'Wydatki (PLN)', 'Bilans operacji (PLN)', 'Saldo (PLN)', 'Status', 'Uwagi']
  );
  assert.equal(secWs.getRow(4).getCell(2).value, 'sAgh');
  assert.equal((secWs.getRow(4).getCell(8).value as any).result, 200);
  assert.equal((secWs.getRow(4).getCell(9).value as any).result, 700);
  assert.equal(secWs.getRow(5).getCell(2).value, 'sWaw');
  assert.equal(secWs.getRow(6).getCell(1).value, 'SUMA ŚRODKÓW SEKCJI (PLN)'); // only 2 visible rows

  // Wewnętrzne: no Zatwierdził column (8 columns total)
  const trWs = wb.getWorksheet('Wewnętrzne')!;
  assert.equal(trWs.getRow(3).getCell(8).value, 'Uzasadnienie');
  assert.equal(trWs.getRow(3).getCell(9).value, null);

  // 10. Lokaty chronological order, aligned headers/statuses with Kapitał (PLN) + fallback interest code
  const depWs = wb.getWorksheet('Lokaty')!;
  assert.equal(depWs.getRow(3).getCell(4).value, 'Nazwa lokaty');
  assert.deepEqual(
    [8, 9, 10, 11, 12, 13, 14, 15, 16].map((c) => depWs.getRow(3).getCell(c).value),
    [
      'Kapitał (wal.)',
      'Naliczone odsetki (wal.)',
      'Stan obecny (wal.)',
      'Kapitał (PLN)',
      'Naliczone odsetki (PLN)',
      'Stan obecny (PLN)',
      'Linia odsetek',
      'Status',
      'Uwagi'
    ]
  );
  assert.equal(depWs.getRow(3).getCell(17).value, null);
  assert.equal(depWs.getRow(4).getCell(4).value, 'Bank A');
  assert.equal(depWs.getRow(4).getCell(11).value, 3000);
  assert.equal(depWs.getRow(4).getCell(14).value, 'odsetki-lok');
  assert.equal(depWs.getRow(4).getCell(15).value, 'ZAPADŁA');
  assert.equal(depWs.getRow(5).getCell(4).value, 'Bank B');
  assert.equal(depWs.getRow(5).getCell(11).value, 5000);
  assert.equal(depWs.getRow(5).getCell(15).value, 'AKTYWNA');
  assert.equal((depWs.getRow(6).getCell(11).value as any).result, 8000);
  const serializedDep = JSON.parse(JSON.stringify(deposits[0]));
  assert.equal(serializedDep.depositNumber, undefined);
});

test('Full cashflow XLSX handles empty year, historical asOfDate across subledgers, cross-year lookups, and EN/both exports', async () => {
  const emptyResult = await generateFullCashflowXlsxBuffer({
    year: 2027,
    asOfDate: '2027-01-15',
    lang: 'pl'
  });
  const emptyWb = await loadWorkbook(emptyResult.buffer);
  assert.equal(emptyWb.worksheets.length, 20);

  const budget = buildSampleBudget();
  const docs = [
    new DocumentRecord({
      id: 'd1',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FK/1',
      issuedBy: 'A',
      issuedOn: '2026-03-01',
      saleDate: '2026-03-01',
      grossAmount: 100,
      netAmount: 100,
      codeAllocations: [{ code: 'NA1', percentage: 100, amount: 100 }]
    }),
    new DocumentRecord({
      id: 'd2',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FK/2',
      issuedBy: 'B',
      issuedOn: '2026-09-01',
      saleDate: '2026-09-01',
      grossAmount: 200,
      netAmount: 200,
      codeAllocations: [{ code: 'NA1', percentage: 100, amount: 200 }, { code: 'it-servers', percentage: 0, amount: 0 }]
    }),
    new DocumentRecord({
      id: 'd3',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FK/3',
      issuedBy: 'C',
      issuedOn: '2026-04-01',
      saleDate: '2026-04-01',
      grossAmount: 400,
      netAmount: 400,
      codeAllocations: [{ code: 'it-servers', percentage: 100, amount: 400 }]
    }),
    new DocumentRecord({
      id: 'd4_late_op',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FK/4',
      issuedBy: 'D',
      issuedOn: '2026-08-15',
      saleDate: '2026-08-15',
      grossAmount: 600,
      netAmount: 600,
      codeAllocations: [{ code: 'it-servers', percentage: 100, amount: 600 }]
    })
  ];
  const meetings = [
    new MeetingRecord({
      id: 'ev_1',
      year: 2026,
      subBudgetKind: 'EVENT',
      code: 'NA1',
      name: 'Wiosna',
      startDate: '2026-03-10',
      totalRevenue: 9999,
      totalCost: 300
    }),
    new MeetingRecord({
      id: 'ev_future',
      year: 2026,
      subBudgetKind: 'EVENT',
      code: 'NA2',
      name: 'Jesień',
      startDate: '2026-10-15',
      totalRevenue: 5000,
      totalCost: 4000
    }),
    new MeetingRecord({
      id: 'grp_op',
      year: 2026,
      subBudgetKind: 'GROUP',
      termPeriod: 'FULL_YEAR',
      name: 'IT',
      lines: [{ id: 'l1', code: 'it-servers', name: 'Serwery', plannedAmount: 1500, actualAmount: 1000 }]
    })
  ];
  const deposits = [
    new TermDeposit({
      id: 'dep_matured_later',
      year: 2026,
      endedAtYear: 2026,
      bankName: 'Lokata EUR',
      principalAmount: 1000,
      currency: 'EUR',
      interestRate: 3.5,
      startDate: '2026-02-01',
      maturityDate: '2026-09-01',
      status: 'MATURED',
      capitalizedInterest: 50
    })
  ];

  const cutoffRes = await generateFullCashflowXlsxBuffer({
    year: 2026,
    asOfDate: '2026-06-30',
    fallbackEurRate: 4.3,
    budget,
    documents: docs,
    meetings,
    deposits
  });
  const cutoffWb = await loadWorkbook(cutoffRes.buffer);
  const costWs = cutoffWb.getWorksheet('Dokumenty kosztów')!;
  assert.equal(costWs.getRow(4).getCell(7).value, 'FK/1');
  assert.equal(costWs.getRow(5).getCell(7).value, 'FK/3');
  assert.equal(costWs.getRow(6).getCell(1).value, 'SUMA DOKUMENTÓW KOSZTÓW (PLN)');

  // Historical asOfDate on Spotkania i projekty, Budżety operacyjne, and Lokaty
  const evCutWs = cutoffWb.getWorksheet('Spotkania i projekty')!;
  assert.equal(evCutWs.getRow(4).getCell(3).value, 'NA1');
  assert.equal(evCutWs.getRow(4).getCell(8).value, 100); // only FK/1 (2026-03-01), NOT FK/2 (2026-09-01)
  assert.equal(evCutWs.getRow(5).getCell(1).value, 'SUMA SPOTKAŃ I PROJEKTÓW (PLN)'); // NA2 filtered out (startDate > cutoff)

  const opCutWs = cutoffWb.getWorksheet('Budżety operacyjne')!;
  assert.equal(opCutWs.getRow(4).getCell(9).value, 400); // only FK/3 (2026-04-01), NOT FK/4 (2026-08-15)

  const depCutWs = cutoffWb.getWorksheet('Lokaty')!;
  assert.equal(depCutWs.getRow(4).getCell(9).value, 0); // maturity 2026-09-01 > 2026-06-30 -> interest not yet recognized
  assert.equal(depCutWs.getRow(4).getCell(10).value, 1000); // active balance on 2026-06-30
  assert.equal(depCutWs.getRow(4).getCell(11).value, 4300); // Kapitał (PLN) = 1000 * 4.3
  assert.equal(depCutWs.getRow(4).getCell(15).value, 'AKTYWNA'); // MATURED after cutoff -> ACTIVE on 2026-06-30

  // Cross-year lookups: 2026 invoice paid by 2027 transaction; 2026 transaction settling 2025 invoice
  const crossRes = await generateFullCashflowXlsxBuffer({
    year: 2026,
    asOfDate: '2027-02-01',
    budget,
    documents: [
      new DocumentRecord({
        id: 'd_2026_inv',
        year: 2026,
        documentType: 'COST',
        invoiceNumber: 'FK/2026/99',
        issuedBy: 'Dostawca',
        issuedOn: '2026-12-20',
        grossAmount: 500,
        netAmount: 500,
        linkedTransactions: [{ txId: 'tx_2027_pay', amount: 500, date: '2027-01-12', transferTitle: 'Zapłata w 2027' }]
      })
    ],
    transactions: [
      new BankTransactionRecord({
        id: 'tx_2026_pay_old',
        year: 2026,
        bookingDate: '2026-01-10',
        amount: -300,
        currency: 'PLN',
        partyName: 'Stary Kontrahent',
        transferTitle: 'Spłata FV 2025',
        settlements: [{ targetType: 'DOCUMENT', targetId: 'd_2025_inv', targetLabel: 'd_2025_inv', allocatedAmount: 300 }]
      })
    ],
    lookupDocuments: [
      new DocumentRecord({
        id: 'd_2025_inv',
        year: 2025,
        documentType: 'COST',
        invoiceNumber: 'FK/2025/88',
        issuedBy: 'Stary Kontrahent',
        issuedOn: '2025-12-15',
        grossAmount: 300,
        netAmount: 300,
        codeAllocations: [{ code: 'proj-stat', percentage: 100, amount: 300 }]
      })
    ],
    lookupTransactions: [
      new BankTransactionRecord({
        id: 'tx_2027_pay',
        year: 2027,
        bookingDate: '2027-01-12',
        amount: -500,
        currency: 'PLN',
        partyName: 'Dostawca',
        transferTitle: 'Zapłata w 2027'
      })
    ]
  });
  const crossWb = await loadWorkbook(crossRes.buffer);
  const crossCostWs = crossWb.getWorksheet('Dokumenty kosztów')!;
  assert.match(String(crossCostWs.getRow(4).getCell(23).value), /12\.01\.2027 "Zapłata w 2027" \(500\.00 PLN\)/);
  const crossOutWs = crossWb.getWorksheet('Wydatki PLN')!;
  assert.match(String(crossOutWs.getRow(4).getCell(10).value), /FK\/2025\/88 \[proj-stat\] \(300\.00 PLN\)/);
  // Lookup-only 2025 doc & 2027 tx must NOT leak as extra rows
  assert.equal(crossCostWs.getRow(5).getCell(1).value, 'SUMA DOKUMENTÓW KOSZTÓW (PLN)');
  assert.equal(crossOutWs.getRow(5).getCell(1).value, 'SUMA WYDATKI PLN');

  // EN & Bilingual exports: valid 20 sheet names <= 31 chars, localized headers & statuses
  for (const l of ['en', 'both'] as const) {
    const expectedNames = getFullCashflowSheetNames(l);
    assert.equal(expectedNames.length, 20);
    assert.ok(expectedNames.every((n) => n.length <= 31));
    const lRes = await generateFullCashflowXlsxBuffer({
      year: 2026,
      asOfDate: '2026-12-31',
      lang: l,
      budget,
      deposits
    });
    assert.equal(lRes.filename, `cashflow_2026_2026-12-31_${l}.xlsx`);
    const lWb = await loadWorkbook(lRes.buffer);
    assert.deepEqual(
      lWb.worksheets.map((w) => w.name),
      expectedNames
    );
    const lDepWs = lWb.getWorksheet(expectedNames[18])!;
    assert.equal(lDepWs.getRow(3).getCell(11).value, l === 'en' ? 'Principal (PLN)' : 'Kapitał (PLN) / Principal (PLN)');
    assert.equal(lDepWs.getRow(4).getCell(15).value, l === 'en' ? 'MATURED' : 'ZAPADŁA / MATURED');
  }
});

test('Full cashflow XLSX supports selective selectedSheets export in canonical order and rejects empty selection', async () => {
  const budget = buildSampleBudget();
  const docs = [
    new DocumentRecord({
      id: 'd_sel_1',
      year: 2026,
      documentType: 'COST',
      invoiceNumber: 'FV/SEL/1',
      issuedBy: 'Dostawca',
      issuedOn: '2026-04-10',
      netAmount: 100,
      vatAmount: 23,
      grossAmount: 123,
      currency: 'PLN',
      codeAllocations: [{ code: 'proj-stat', percentage: 100, amount: 100 }]
    })
  ];
  const txs = [
    new BankTransactionRecord({
      id: 'tx_sel_in',
      year: 2026,
      bookingDate: '2026-04-12',
      amount: 250,
      currency: 'PLN',
      partyName: 'Sponsor',
      transferTitle: 'Wpłata testowa'
    })
  ];
  const deposits = [
    new TermDeposit({
      id: 'dep_sel_1',
      year: 2026,
      bankName: 'mBank',
      principalAmount: 1000,
      currency: 'PLN',
      startDate: '2026-01-10',
      maturityDate: '2026-07-10',
      interestRate: 5,
      status: 'ACTIVE'
    })
  ];

  // Deliberately pass selectedSheets out of canonical order
  const requested = ['TERM_DEPOSITS', 'PLN_INFLOWS', 'COST_DOCS', 'BUDGET'] as const;

  for (const l of ['pl', 'en', 'both'] as const) {
    const expectedAll = getFullCashflowSheetNames(l);
    const expectedSubset = [expectedAll[0], expectedAll[5], expectedAll[8], expectedAll[18]];
    const res = await generateFullCashflowXlsxBuffer({
      year: 2026,
      asOfDate: '2026-12-31',
      lang: l,
      selectedSheets: [...requested],
      budget,
      documents: docs,
      transactions: txs,
      deposits
    });
    assert.equal(res.filename, `cashflow_2026_2026-12-31_${l}.xlsx`);
    const wb = await loadWorkbook(res.buffer);
    assert.deepEqual(
      wb.worksheets.map((w) => w.name),
      expectedSubset
    );
    const costWs = wb.getWorksheet(expectedSubset[1])!;
    assert.equal(costWs.getRow(4).getCell(7).value, 'FV/SEL/1');
    const inWs = wb.getWorksheet(expectedSubset[2])!;
    assert.equal(inWs.getRow(4).getCell(7).value, 250);
    const depWs = wb.getWorksheet(expectedSubset[3])!;
    assert.equal(depWs.getRow(4).getCell(11).value, 1000);
  }

  // Empty selection must throw
  await assert.rejects(
    () =>
      generateFullCashflowXlsxBuffer({
        year: 2026,
        asOfDate: '2026-12-31',
        lang: 'pl',
        selectedSheets: [],
        budget
      }),
    /At least one XLSX sheet must be selected/
  );
});
