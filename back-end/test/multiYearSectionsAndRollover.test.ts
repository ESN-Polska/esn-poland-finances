import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  TEST_TABLES
} from './helpers/handlerTestHarness';
import { handler as budgetsHandler } from '../src/handlers/budgets';
import { handler as subledgersHandler } from '../src/handlers/financialSubledgers';
import { AnnualBudget } from '../src/models/annual-budget.model';
import { AppPermission } from '../src/models/configurations.model';
import { DocumentRecord } from '../src/models/accounting-document.model';
import { buildPriorYearOpenItemsReport } from '../src/models/prior-year-open-items.util';
import { projectSectionsForYear } from '../src/models/section-execution.util';
import {
  generateAmendmentDraftHtmlReport,
  generateBudgetHtmlReport
} from '../../front-end/src/app/tabs/finances/subtabs/budget/budget-export.util';
import {
  AdvanceRecord,
  DelegationRecord,
  GrantRecord,
  isSectionVisibleInYear,
  SectionSubAccount,
  TermDeposit
} from '../src/models/subledgers.model';

function makeAuthUser(userId: string, extra?: Record<string, any>) {
  return { userId, isGuest: false, ...extra };
}

test('isSectionVisibleInYear and projectSectionsForYear handle single-record cross-year sections and legacy rows', () => {
  const sec2025 = new SectionSubAccount({
    id: 'sec_uw_2025',
    year: 2025,
    originYear: 2025,
    sectionCode: 'sUW',
    sectionName: 'ESN UW',
    startingBalance: 1000,
    isActive: true
  });
  const deactivated2026 = new SectionSubAccount({
    id: 'sec_old_2025',
    year: 2025,
    originYear: 2025,
    sectionCode: 'sOld',
    sectionName: 'ESN Old',
    isActive: false,
    deactivatedAtYear: 2026
  });

  assert.equal(isSectionVisibleInYear(sec2025, 2024), false);
  assert.equal(isSectionVisibleInYear(sec2025, 2025), true);
  assert.equal(isSectionVisibleInYear(sec2025, 2027), true);

  assert.equal(isSectionVisibleInYear(deactivated2026, 2025), true);
  assert.equal(isSectionVisibleInYear(deactivated2026, 2026), true);
  assert.equal(isSectionVisibleInYear(deactivated2026, 2027), false);

  const proj2027 = projectSectionsForYear([sec2025, deactivated2026], 2027);
  assert.equal(proj2027.length, 1);
  assert.equal(proj2027[0].sectionCode, 'sUW');
  assert.equal(proj2027[0].year, 2027);
  assert.equal(proj2027[0].originYear, 2025);
});

test('Multi-year sections project chained balances into 2027, block code collision, appear in My Section, and allow deactivation after closed originYear', async () => {
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        administratorsIds: ['admin-1'],
        managersIds: ['manager-1'],
        auditorsIds: ['auditor-1'],
        customRoles: [],
        sectionPortalConfig: {
          enabled: true,
          roleSectionMappings: []
        },
        financesConfig: {
          firstYear: 2025,
          closedYears: {
            '2025': {
              year: 2025,
              isClosed: true,
              financialStatementAttachments: [{ fileName: 'fs.pdf', s3Key: 'documents/dev/u_1/fs.pdf' }],
              resolutionAttachments: [{ fileName: 'res.pdf', s3Key: 'documents/dev/u_1/res.pdf' }]
            }
          }
        }
      }
    ]);

    // Seed single section record created in 2025
    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'sec_pwr_2025',
        subledgerType: 'sections',
        year: 2025,
        originYear: 2025,
        sectionCode: 'sPWR',
        sectionName: 'ESN PWr',
        esnAccountsSectionCode: 'PL-WROC-PWR',
        startingBalance: 5000,
        isActive: true
      }
    ]);

    // Direct inflow transaction in 2025 (+1500) and outflow in 2026 (-400)
    env.seedTable(TEST_TABLES.transactions, [
      {
        id: 'tx_2025_in',
        year: 2025,
        bookingDate: '2025-05-10',
        currency: 'PLN',
        amount: 1500,
        direction: 'INFLOW',
        directBudgetCode: 'sPWR'
      },
      {
        id: 'tx_2026_out',
        year: 2026,
        bookingDate: '2026-03-10',
        currency: 'PLN',
        amount: -400,
        direction: 'OUTFLOW',
        directBudgetCode: 'sPWR'
      }
    ]);

    // 1. Query sections for 2027 without any 2027 DB row -> expects startingBalance = 5000 + 1500 - 400 = 6100
    const get2027Res = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers',
        queryStringParameters: { type: 'sections', year: '2027' },
        user: makeAuthUser('admin-1')
      })
    );
    assert.equal(get2027Res.statusCode, 200);
    assert.equal(get2027Res.body.length, 1);
    assert.equal(get2027Res.body[0].year, 2027);
    assert.equal(get2027Res.body[0].originYear, 2025);
    assert.equal(get2027Res.body[0].startingBalance, 6100);
    assert.equal(get2027Res.body[0].saldo, 6100);

    // 2. Code uniqueness check in 2027 rejects budget line using 'sPWR' (section from 2025)
    const collisionRes = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('admin-1'),
        body: {
          year: 2027,
          title: { pl: 'Budżet 2027', en: 'Budget 2027' },
          status: 'DRAFT',
          categories: [
            {
              id: 'cat_1',
              number: 1,
              name: { pl: 'Test', en: 'Test' },
              displayOrder: 0,
              expenses: {
                enabled: true,
                type: 'EXPENSE',
                items: [{ code: 'sPWR', name: { pl: 'Dubel', en: 'Dup' }, budgetedAmount: 100 }]
              }
            }
          ]
        }
      })
    );
    assert.equal(collisionRes.statusCode, 400);
    assert.ok(String(collisionRes.body?.message || '').includes('sPWR'));

    // 3. Portal My Section (`assigned_contexts` & `assigned_context_items`) resolves `sPWR` in 2027
    const portalRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers',
        queryStringParameters: { type: 'assigned_contexts', previewAll: '1', year: '2027' },
        user: makeAuthUser('admin-1')
      })
    );
    assert.equal(portalRes.statusCode, 200);
    assert.equal(portalRes.body.sections.length, 1);
    assert.equal(portalRes.body.sections[0].sectionCode, 'sPWR');
    assert.equal(portalRes.body.sections[0].section.startingBalance, 6100);

    const portalItemsRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers',
        queryStringParameters: { type: 'assigned_context_items', kind: 'SECTION', targetId: 'sPWR', year: '2027', previewAll: '1' },
        user: makeAuthUser('admin-1')
      })
    );
    assert.equal(portalItemsRes.statusCode, 200);
    assert.equal(portalItemsRes.body.sectionCode, 'sPWR');

    // 4. Attempting to rename sectionCode from closed 2025 fails with 409
    const renameBlocked = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: makeAuthUser('manager-1'),
        body: {
          subledgerType: 'sections',
          id: 'sec_pwr_2025',
          year: 2025,
          originYear: 2025,
          effectiveYear: 2027,
          sectionCode: 'sPWR_NEW',
          sectionName: 'ESN PWr',
          startingBalance: 6100,
          isActive: true
        }
      })
    );
    assert.equal(renameBlocked.statusCode, 409);

    // 5. Deactivating section in open 2027 succeeds even though originYear 2025 is closed,
    //    and preserves originYear=2025 + startingBalance=5000!
    const deactRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: makeAuthUser('manager-1'),
        body: {
          subledgerType: 'sections',
          id: 'sec_pwr_2025',
          year: 2025,
          originYear: 2025,
          effectiveYear: 2027,
          sectionCode: 'sPWR',
          sectionName: 'ESN PWr Updated',
          startingBalance: 999999, // ignored because originYear 2025 < effectiveYear 2027 & closed
          isActive: false,
          deactivatedAtYear: 2027
        }
      })
    );
    assert.equal(deactRes.statusCode, 200);
    assert.equal(deactRes.body.year, 2025);
    assert.equal(deactRes.body.originYear, 2025);
    assert.equal(deactRes.body.startingBalance, 5000);
    assert.equal(deactRes.body.isActive, false);
    assert.equal(deactRes.body.deactivatedAtYear, 2027);

    // Hidden in 2028 after deactivation in 2027
    const get2028Res = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'GET',
        path: '/financial-subledgers',
        queryStringParameters: { type: 'sections', year: '2028' },
        user: makeAuthUser('admin-1')
      })
    );
    assert.equal(get2028Res.statusCode, 200);
    assert.equal(get2028Res.body.length, 0);
  } finally {
    env.restore();
  }
});

test('Budgets openingBalances enforces strictly FINANCES.MANAGE and blocks editing while locked', async () => {
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        administratorsIds: ['admin-1'],
        managersIds: ['manager-auditor'],
        auditorsIds: ['auditor-only', 'manager-auditor'],
        customRoles: [
          {
            id: 'role_budget_only',
            name: 'Budget Editor Only',
            userIds: ['budget-user'],
            permissions: [AppPermission.FINANCES.BUDGET]
          },
          {
            id: 'role_cfg_finances',
            name: 'Config Finances Only',
            userIds: ['cfg-user'],
            permissions: [AppPermission.CONFIGURATIONS.FINANCES]
          },
          {
            id: 'role_finances_manage',
            name: 'Finances Manage',
            userIds: ['manage-user'],
            permissions: [AppPermission.FINANCES.MANAGE]
          }
        ],
        financesConfig: { closedYears: {} }
      }
    ]);

    env.seedTable(TEST_TABLES.budgets, [
      {
        year: 2027,
        title: { pl: 'Budżet 2027', en: 'Budget 2027' },
        status: 'DRAFT',
        categories: [],
        openingBalances: {
          bankPln: 1000,
          bankPlnStartingBalance: 1000,
          totalOpeningBalance: 1000,
          isLocked: true
        }
      }
    ]);

    // 1. CONFIGURATIONS.FINANCES without FINANCES.MANAGE -> 403
    const cfgDenied = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('cfg-user'),
        body: {
          year: 2027,
          openingBalancesOnly: true,
          openingBalances: { bankPln: 1000, isLocked: false }
        }
      })
    );
    assert.equal(cfgDenied.statusCode, 403);

    // 2. FINANCES.BUDGET without FINANCES.MANAGE -> 403 when changing openingBalances
    const budgetObDenied = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('budget-user'),
        body: {
          year: 2027,
          title: { pl: 'Budżet 2027', en: 'Budget 2027' },
          status: 'DRAFT',
          categories: [],
          openingBalances: { bankPln: 9999, bankPlnStartingBalance: 9999, totalOpeningBalance: 9999, isLocked: false }
        }
      })
    );
    assert.equal(budgetObDenied.statusCode, 403);

    // 3. FINANCES.MANAGE modifying amounts while still isLocked: true -> 409 Conflict
    const lockedConflict = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('manage-user'),
        body: {
          year: 2027,
          openingBalancesOnly: true,
          openingBalances: { bankPln: 2000, bankPlnStartingBalance: 2000, totalOpeningBalance: 2000, isLocked: true }
        }
      })
    );
    assert.equal(lockedConflict.statusCode, 409);

    // 4. Auditor-only -> 403; Manager with Auditor flag -> 200
    const auditorOnlyDenied = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('auditor-only'),
        body: {
          year: 2027,
          openingBalancesOnly: true,
          openingBalances: { bankPln: 1000, isLocked: false }
        }
      })
    );
    assert.equal(auditorOnlyDenied.statusCode, 403);

    const managerAuditorUnlock = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('manager-auditor'),
        body: {
          year: 2027,
          openingBalancesOnly: true,
          openingBalances: { bankPln: 1000, bankPlnStartingBalance: 1000, totalOpeningBalance: 1000, isLocked: false }
        }
      })
    );
    assert.equal(managerAuditorUnlock.statusCode, 200);
    assert.equal(managerAuditorUnlock.body.openingBalances.isLocked, false);

    // 5. FINANCES.MANAGE updates openingBalances while unlocked, then locks again

    const updateOk = await invokeHttpHandler(
      budgetsHandler,
      makeV2Event({
        method: 'PUT',
        path: '/budgets/2027',
        pathParameters: { year: '2027' },
        user: makeAuthUser('manage-user'),
        body: {
          year: 2027,
          openingBalancesOnly: true,
          openingBalances: {
            bankPln: 5500,
            bankPlnStartingBalance: 5500,
            totalOpeningBalance: 5500,
            isLocked: true
          }
        }
      })
    );
    assert.equal(updateOk.statusCode, 200);
    assert.equal(updateOk.body.openingBalances.bankPln, 5500);
    assert.equal(updateOk.body.openingBalances.isLocked, true);
  } finally {
    env.restore();
  }
});

test('buildPriorYearOpenItemsReport collects only unsettled advances and unpaid invoices from open prior years without delegations', () => {
  const report = buildPriorYearOpenItemsReport({
    activeYear: 2027,
    sourceYears: [2026],
    todayIso: '2027-01-15',
    advancesByYear: {
      2026: [
        new AdvanceRecord({
          id: 'adv_open',
          year: 2026,
          advanceNumber: '02/2026',
          recipientName: 'Jan Kowalski',
          payoutDate: '2026-12-10',
          payoutGrossAmount: 1000,
          usedGrossAmount: 400,
          remainingBalance: 600,
          isSettled: false,
          currency: 'PLN'
        }),
        new AdvanceRecord({
          id: 'adv_closed',
          year: 2026,
          advanceNumber: '01/2026',
          recipientName: 'Anna Nowak',
          payoutGrossAmount: 500,
          remainingBalance: 0,
          isSettled: true
        })
      ]
    },
    documentsByYear: {
      2026: [
        new DocumentRecord({
          id: 'doc_unpaid',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/99',
          issuedOn: '2026-12-20',
          paymentDeadline: '2027-01-05',
          grossAmount: 1230,
          netAmount: 1000,
          paidAmount: 0,
          status: 'UNPAID',
          currency: 'PLN',
          issuedBy: 'Vendor Sp. z o.o.'
        }),
        new DocumentRecord({
          id: 'doc_paid',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'FV/2026/01',
          grossAmount: 500,
          paidAmount: 500,
          status: 'PAID'
        }),
        new DocumentRecord({
          id: 'doc_draft',
          year: 2026,
          documentType: 'COST',
          invoiceNumber: 'DRAFT-1',
          grossAmount: 200,
          status: 'DRAFT'
        })
      ]
    },
    grants: [
      new GrantRecord({
        id: 'gr_open',
        year: 2026,
        code: 'NAWA-26',
        name: 'Open Grant',
        startDate: '2026-06-01',
        endDate: '2027-06-30',
        status: 'OPEN',
        currency: 'PLN'
      })
    ],
    deposits: [
      new TermDeposit({
        id: 'dep_act',
        year: 2026,
        bankName: 'Santander',
        startDate: '2026-11-01',
        maturityDate: '2027-02-01',
        principalAmount: 20000,
        status: 'ACTIVE',
        currency: 'PLN'
      })
    ]
  });

  // Deliberately verify report has no delegations array and filters properly
  assert.equal((report as any).delegations, undefined);
  assert.equal(report.advances.length, 1);
  assert.equal(report.advances[0].id, 'adv_open');
  assert.equal(report.invoices.length, 1);
  assert.equal(report.invoices[0].id, 'doc_unpaid');
  assert.equal(report.invoices[0].isOverdue, true);
  assert.equal(report.invoices[0].daysOverdue, 10);
  assert.equal(report.grants.length, 1);
  assert.equal(report.deposits.length, 1);
  void DelegationRecord;
});

test('Pre-release audit regressions: closed-year deactivatedAtYear blocked, correction group deduplicated in open items, and HTML budget/amendment exports escape XSS payloads', async () => {
  // 1. Section deactivatedAtYear in closed year (2024) rejected (403) even when effectiveYear is open (2025)
  const env = createMockAwsEnvironment();
  try {
    env.seedTable(TEST_TABLES.configurations, [
      {
        PK: '1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        administratorsIds: ['admin-1'],
        managersIds: ['manager-1'],
        auditorsIds: [],
        financesConfig: {
          firstYear: 2024,
          closedYears: {
            '2024': {
              year: 2024,
              isClosed: true,
              financialStatementAttachments: [{ fileName: 'fs.pdf', s3Key: 'documents/dev/u_1/fs.pdf' }],
              resolutionAttachments: [{ fileName: 'res.pdf', s3Key: 'documents/dev/u_1/res.pdf' }]
            }
          }
        }
      }
    ]);
    env.seedTable(TEST_TABLES.subledgers, [
      {
        id: 'sec_2024_open_in_2025',
        subledgerType: 'sections',
        year: 2024,
        originYear: 2024,
        sectionCode: 'sTEST',
        sectionName: 'ESN Test',
        startingBalance: 100,
        isActive: true
      }
    ]);

    const deactClosedYearRes = await invokeHttpHandler(
      subledgersHandler,
      makeV2Event({
        method: 'PUT',
        path: '/financial-subledgers',
        user: makeAuthUser('manager-1'),
        body: {
          subledgerType: 'sections',
          id: 'sec_2024_open_in_2025',
          year: 2024,
          originYear: 2024,
          effectiveYear: 2025,
          sectionCode: 'sTEST',
          sectionName: 'ESN Test',
          startingBalance: 100,
          isActive: false,
          deactivatedAtYear: 2024
        }
      })
    );
    assert.equal(deactClosedYearRes.statusCode, 403);
  } finally {
    env.restore();
  }

  // 2. buildPriorYearOpenItemsReport deduplicates unpaid multi-doc correction groups (FV + KOR)
  const fvDoc = new DocumentRecord({
    id: 'fv_1',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'FV/2026/10',
    issuedOn: '2026-11-10',
    paymentDeadline: '2026-12-10',
    grossAmount: 1000,
    netAmount: 1000,
    paidAmount: 0,
    groupTargetGrossAmount: 700,
    groupNetPaidAmount: 0,
    status: 'UNPAID',
    currency: 'PLN',
    issuedBy: 'Vendor',
    correctionGroupId: 'fv_1',
    correctionGroupMembers: [
      { docId: 'fv_1', invoiceNumber: 'FV/2026/10', grossAmount: 1000, role: 'ROOT' },
      { docId: 'kor_1', invoiceNumber: 'KOR/2026/10', grossAmount: -300, role: 'CORRECTION' }
    ]
  });
  const korDoc = new DocumentRecord({
    id: 'kor_1',
    year: 2026,
    documentType: 'COST',
    invoiceNumber: 'KOR/2026/10',
    issuedOn: '2026-11-15',
    paymentDeadline: '2026-12-10',
    grossAmount: -300,
    netAmount: -300,
    paidAmount: 0,
    groupTargetGrossAmount: 700,
    groupNetPaidAmount: 0,
    status: 'UNPAID',
    currency: 'PLN',
    issuedBy: 'Vendor',
    correctionGroupId: 'fv_1',
    correctionGroupMembers: [
      { docId: 'fv_1', invoiceNumber: 'FV/2026/10', grossAmount: 1000, role: 'ROOT' },
      { docId: 'kor_1', invoiceNumber: 'KOR/2026/10', grossAmount: -300, role: 'CORRECTION' }
    ]
  });
  const dedupReport = buildPriorYearOpenItemsReport({
    activeYear: 2027,
    sourceYears: [2026],
    todayIso: '2027-01-15',
    advancesByYear: { 2026: [] },
    documentsByYear: { 2026: [korDoc, fvDoc] }
  });
  assert.equal(dedupReport.invoices.length, 1);
  assert.equal(dedupReport.invoices[0].id, 'fv_1');
  assert.equal(dedupReport.invoices[0].remainingAmount, 700);

  // 3. budget-export.util.ts escapes <script>/<img onerror=...> payloads in category/group/line names, explanations, and resolution numbers
  const xssScript = '<script>alert(1)</script>';
  const xssImg = '<img src=x onerror=alert(2)>';
  const xssBudget = new AnnualBudget({
    year: 2026,
    status: 'ADOPTED',
    resolutionNumber: `WZD ${xssScript}`,
    adoptedDate: '2026-01-15',
    categories: [
      {
        id: 'cat_xss',
        number: 1,
        name: { pl: `Kat ${xssScript}`, en: `Cat ${xssScript}` },
        categoryResultExplanation: { pl: `Exp ${xssImg}`, en: `Exp ${xssImg}` },
        revenues: { enabled: true, type: 'REVENUE', items: [] },
        expenses: {
          enabled: true,
          type: 'EXPENSE',
          items: [
            {
              id: 'grp_xss',
              name: { pl: `Grp ${xssImg}`, en: `Grp ${xssImg}` },
              items: [
                {
                  id: 'line_xss',
                  code: 'L1',
                  type: 'EXPENSE',
                  name: { pl: `Line ${xssScript}`, en: `Line ${xssScript}` },
                  description: { pl: `Desc ${xssImg}`, en: `Desc ${xssImg}` },
                  budgetedAmount: 100,
                  plannedAmount: 100
                }
              ]
            }
          ]
        }
      }
    ]
  });

  const budgetHtml = generateBudgetHtmlReport(xssBudget, 'BUDGET', '2026-12-31', 'pl');
  assert.doesNotMatch(budgetHtml, /<script>alert\(1\)<\/script>/i);
  assert.doesNotMatch(budgetHtml, /<img\s+src=x\s+onerror=alert\(2\)>/i);
  assert.ok(budgetHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(budgetHtml.includes('&lt;img src=x onerror=alert(2)&gt;'));

  const amendHtml = generateAmendmentDraftHtmlReport(
    xssBudget,
    [
      {
        lineId: 'line_xss',
        lineCode: 'L1',
        lineName: { pl: `Line ${xssScript}`, en: `Line ${xssScript}` },
        type: 'EXPENSE',
        changeType: 'MODIFY_LINE',
        previousAmount: 100,
        proposedAmount: 200,
        deltaAmount: 100,
        explanation: `Just ${xssImg}`
      } as any
    ],
    {
      language: 'pl',
      resolutionNumber: `WZD ${xssScript}`,
      description: `Overall ${xssImg}`
    }
  );
  assert.doesNotMatch(amendHtml, /<script>alert\(1\)<\/script>/i);
  assert.doesNotMatch(amendHtml, /<img\s+src=x\s+onerror=alert\(2\)>/i);
  assert.ok(amendHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(amendHtml.includes('&lt;img src=x onerror=alert(2)&gt;'));
});
