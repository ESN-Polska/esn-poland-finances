# Domain Model & Accounting Rules

**ESN Poland Finances** models the internal financial operations of a federated Polish NGO: annual statutory budgets, local section sub-accounts, event/coordinator sub-budgets, financial requests, KSeF e-invoices, bank cashflow matching, and year-end closing.

---

## 1. Entity Relationship Overview

```mermaid
erDiagram
  AnnualBudget ||--o{ BudgetLineItem : contains
  AnnualBudget ||--o{ BudgetAmendment : tracks
  MeetingRecord }o--|| BudgetLineItem : "maps via revenueBudgetCode / expenseBudgetCode"
  SectionSubAccount }o--|| SectionProfileRecord : "merges NIP & ESN section code"

  DocumentRecord ||--o{ DocumentCodeAllocation : "allocates to BUDGET / MEETING / SECTION / OUT_OF_BUDGET"
  DocumentInboxItem }o--o| DocumentRecord : "reviewed & promoted into"
  DocumentRecord }o--o{ DocumentRecord : "CORRECTION_OF / CORRECTED_BY"
  DocumentRecord }o--o{ DocumentCompensationRecord : "mutual offset"
  AdvanceRecord ||--o{ DocumentRecord : "settles via ADVANCE origin"
  DelegationRecord ||--o{ DocumentRecord : "links reference documents"
  DelegationRecord }o--o| AdvanceRecord : "optional linkedAdvanceId"

  GrantRecord ||--o{ GrantBudgetItem : contains
  GrantRecord }o--o{ DocumentRecord : "allocates grantCostAllocations"
  GrantRecord }o--o{ DelegationRecord : "allocates grantCostAllocations"
  GrantRecord }o--o{ BankTransactionRecord : "receives payoutTxLinks"

  BankTransactionRecord ||--o{ TransactionSettlement : "settles DOCUMENT / FISCAL / ADVANCE / DELEGATION / DIRECT_BUDGET_LINE / BANK_TRANSACTION"
  FiscalMonthlyReport ||--o{ FiscalDailyReport : contains
  TermDeposit }o--o| BudgetLineItem : "credits interest to interestBudgetLineCode"

  FinancialRequest ||--o{ InvoiceDocumentItem : "embeds submitted invoices"
```

---

## 2. Core Domain Modules

### A. Annual Budget & Execution

Source: [`annual-budget.model.ts`](../back-end/src/models/annual-budget.model.ts), [`budgetExecution.ts`](../back-end/src/services/budgetExecution.ts)

- **Hierarchy**: `AnnualBudget` (keyed by `year`) → `DynamicBudgetCategory[]` → `revenues` (`A`) and `expenses` (`B`) → `DynamicBudgetGroup[]` (nested) → `BudgetLineItem[]`.
- **Position Numbers vs. Codes**:
  - Hierarchical numbers (`1.A.1`, `1.B.2.1`) are generated dynamically from order (`assignBudgetHierarchicalNumbers`).
  - `code` (e.g., `card`, `biuro`, `del-statutowe`) is the stable identifier referenced by documents, transactions, sub-budgets, and transfers. Renaming a code triggers a cross-table cascade via [`codeRenameCascade.ts`](../back-end/src/services/codeRenameCascade.ts), guarded by [`codeUniqueness.ts`](../back-end/src/services/codeUniqueness.ts).
- **Amendments**: Budgets track adopted amendments (`amendments`) and an active draft (`markedForRemoval` flags stripped upon adoption via `stripRemovedAmendmentNodes`), including tracking of removed previous-year budget lines (`draftRemovedPrevYearLines`).
- **Opening Balances & Prior-Year Rollover**: Tracks `01.01` starting balances for PLN bank account, EUR bank account, Cash Desk PLN (`cashDeskPln`), section trust reserves, term deposits, and prior-year unspent operating surplus breakdown, supported by [`opening-balances-closing.util.ts`](../front-end/src/app/tabs/finances/utils/opening-balances-closing.util.ts) and [`prior-year-open-items.util.ts`](../back-end/src/models/prior-year-open-items.util.ts).
- **Execution Caches & `asOfDate`**: [`budgetExecutionCache.ts`](../back-end/src/services/budgetExecutionCache.ts) caches `NET`/`GROSS` execution snapshots in `financial_subledgers`; point-in-time queries support `asOfDate`.
- **Official Exports**: [`budget-export.util.ts`](../front-end/src/app/tabs/finances/subtabs/budget/budget-export.util.ts) and [`budget-xlsx-export.util.ts`](../front-end/src/app/tabs/finances/subtabs/budget/budget-xlsx-export.util.ts) produce PL/EN/bilingual PDF & ExcelJS XLSX exports (`BUDGET`, `EXECUTION`, `DOC_A`, `DOC_B`) using configured export entity branding and PDF footer modes (`PAGE_NUMBERS` | `ORGANISATION_NAME`).

### B. Sub-Ledgers (`financial_subledgers` Table)

Source: [`subledgers.model.ts`](../back-end/src/models/subledgers.model.ts)

Multiple sub-ledger record types share the `financial_subledgers` DynamoDB table (indexed by `year` + `subledgerType`):

| Sub-ledger Type                    | Model Class / Helper                        | Purpose                                                                                                                                                                                                                                                                                                                |
| :--------------------------------- | :------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Meetings & Operational Sub-Budgets | `MeetingRecord`, `MeetingFolderRecord`      | Two kinds: `EVENT` (meetings/projects with `revenueBudgetCode`, `expenseBudgetCode`, `federationGrant`) and `GROUP` (coordinator/committee operational budgets with `H1`/`H2`/`FULL_YEAR`/`CUSTOM` terms and `SubBudgetLineItem[]`). Supports `viewerUsernames` and `viewerRolePatterns` for the `My Budget` portal.   |
| Grants                             | `GrantRecord`, [`grant-execution.util.ts`](../back-end/src/models/grant-execution.util.ts) | External grants (`PLN`/`EUR`, `GROSS`/`NET` mode, `OPEN`/`SETTLED`) splitting `GrantBudgetItem[]` into `grantPlannedAmount` and `ownFundsPlannedAmount`, linked to payout tranches (`payoutTxLinks`) and cost allocations (`grantCostAllocations`) from documents and delegations, with summary PDF/XLSX/ZIP reporting exports. |
| Section Trust Sub-Accounts         | `SectionSubAccount`, `SectionProfileRecord` | Tracks funds held by the federation in trust for local ESN sections (`startingBalance`, `txRevenues`, `txCosts`, `internalTransfersIn`/`Out`, `delegationsTotal`, resulting `saldo`) with multi-year balance projection ([`sectionExecution.ts`](../back-end/src/services/sectionExecution.ts)), origin-year locking, and overdue invoice reminders ([`overdue-reminder.util.ts`](../back-end/src/models/overdue-reminder.util.ts)). Maps to `esnAccountsSectionCode` and section/university NIPs for `My Section` and KSeF matching. |
| Advances                           | `AdvanceRecord`                             | Cash advances (`payoutGrossAmount`, `usedGrossAmount`, `remainingBalance`, `operationType`: `RETURN` \| `TOP_UP` \| `ZERO`), linked settled documents, payout/settlement bank transactions, NBP EUR rates, owner read access (`My Advances`), and summary PDFs.                                                        |
| Delegations                        | `DelegationRecord`                          | Travel settlements splitting `costsAmount` (with legacy `ticketsAmount`/`otherExpensesAmount` aliases) and `diemAmount` across `expensesBudgetCode` and `diemsBudgetCode`, linked to bank payouts (`payoutTxId`), optional advances (`linkedAdvanceId`), reference documents (`linkedDocumentIds`), and owner read access (`My Delegations`). |
| Internal Transfers                 | `InternalTransfer`                          | Non-cash internal reallocations (`fromBudgetCode` → `toBudgetCode`) across budget lines, sub-budgets, sections, or out-of-budget codes without generating bank movements.                                                                                                                                              |
| Term Deposits                      | `TermDeposit`                               | Multi-year term deposits (`ACTIVE`, `CLOSED`, `MATURED`, `BROKEN`) with `getTermDepositYearAmounts` computing opening principal, current-year settled capitalisations, and active balance per year.                                                                                                                    |
| Compensations                      | `DocumentCompensationRecord`                | Mutual offsetting between `COST` and `REVENUE` invoices of the same counterparty (`scaleCompensationSideToTarget`).                                                                                                                                                                                                    |
| KSeF Sync State                    | `KsefSyncStateRecord`                       | Singleton state (`year: 0`) storing watermarks per KSeF subject type, sync lock (`activeRunId`, `lockExpiresAt`), ignored KSeF numbers, and recent run summaries.                                                                                                                                                      |
| Execution Caches                   | [`budgetExecutionCache.ts`](../back-end/src/services/budgetExecutionCache.ts) | Pre-computed `NET`/`GROSS` execution snapshots (`budget_exec_cache`, `meetings_exec_cache`, `sections_exec_cache`) queried via the `bySubledgerType` GSI.                                                                                                                                                               |

### C. Financial Requests Workflow

Source: [`financial-request.model.ts`](../back-end/src/models/financial-request.model.ts)

- **Request Types**:
  - `INVOICE_TO_PAY`: Direct payment to a vendor for an attached invoice.
  - `INVOICE_REIMBURSEMENT`: Reimbursement to a member/guest who paid out-of-pocket.
  - `ADVANCE_PAYMENT`: Pre-expense advance request.
  - `DELEGATION_SETTLEMENT`: Travel expense & per-diem settlement.
- **Lifecycle**: `DRAFT` → `SUBMITTED` → `IN_REVIEW` ↔ `CHANGES_REQUESTED` → `APPROVED` → `PAID` (or `REJECTED`).
- **Guest Access**: External submitters without an ESN Account authenticate via a scoped `guestInvitationId` (`isGuest: true`, `guestPurpose`).
- **Field Presets & Saved Bank Accounts**: Requests support configurable `positionPresets` and `sourceOfFundingPresets` (`FieldPresetOption`: `PUBLIC` vs `RESTRICTED` by ESN Accounts role pattern or username, plus scoped guest presets), saved user bank accounts, and verified `userNotificationEmail` addresses.
- **Bilingual Email Threading**: Requests store `preferredLanguage` (`pl` | `en`) and lock `threadEmailSubject` on the first email so subsequent status notifications stay in one email thread.
- **Separation from Accounting & Sub-Ledgers**: `FinancialRequest` operates solely on the `financial_requests` table (review, approval, Erste Bank `.txt` payout export, and marking `PAID`). It does **not** automatically create `DocumentRecord`, `AdvanceRecord`, or `DelegationRecord` entries in `accounting_documents` or `financial_subledgers`. Owner self-service views (`My Advances` and `My Delegations` in Requests) query `financial_subledgers` separately by recipient.

### D. Accounting Documents, Bank Transactions & Fiscal Reports

Source: [`accounting-document.model.ts`](../back-end/src/models/accounting-document.model.ts), [`document-inbox.model.ts`](../back-end/src/models/document-inbox.model.ts), [`cashflow-transaction.model.ts`](../back-end/src/models/cashflow-transaction.model.ts), [`fiscal-report.model.ts`](../back-end/src/models/fiscal-report.model.ts)

- **Accounting Documents (`DocumentRecord`)**:
  - Types: `COST`, `REVENUE`, `COMMISSION`.
  - Sources: `MANUAL`, `KSEF` (`REQUEST` exists in the `DocumentSource` type union but is unused in active flows).
  - Payment origins: `TRANSACTIONS` (bank statement matching), `ADVANCE`, `DELEGATION`.
  - Code allocations (`DocumentCodeAllocation`) distribute gross/net amounts across `BUDGET_CODE`, `MEETING_CODE`, `SECTION_CODE`, or `OUT_OF_BUDGET_CODE`.
- **Document Inbox (`DocumentInboxItem`)**:
  - Stored in a global year-independent staging table (`document_inbox`) for bulk PDF and image uploads (`1 file = 1 inbox item`).
  - Statuses: `OCR_PENDING`, `READY`, `NEEDS_REVIEW`, `ERROR`.
  - Runs AWS Textract `DetectDocumentText` / async `StartDocumentTextDetection` + deterministic field extraction ([`ocr-field-parser.util.ts`](../back-end/src/models/ocr-field-parser.util.ts)) to prefill `draftFields` (`documentType`, `invoiceNumber`, `ksefNumber`, dates, parties/NIPs, currency, totals, and accounting note metadata).
  - Potential duplicates against existing `DocumentRecord` entries are flagged for manual inspection; approved items are promoted to `accounting_documents` via normal `DocumentRecord` validation and removed from the inbox queue.
- **Bank & Cash Desk Transactions (`BankTransactionRecord`)**:
  - Supports two ledgers via `accountType`: **`BANK`** (imported via [`cashflowImport.ts`](../back-end/src/services/cashflowImport.ts) using the `ERSTE_BANK_POLSKA` scheme, fixing Polish encoding mojibake and deduplicating via deterministic hash / canonical key preserving `balanceAfter`) and **`CASH`** (`source: 'CASH_DESK'`, petty cash register with sequential `KP` / `KW` voucher numbers, preparer/approver names, S3 attachments, `cashDeskPettyCashLimitPln`, chronological `balanceAfter` recomputation, PDF/XLSX `KP`/`KW` vouchers, monthly Cash Reports, and count protocols via [`cash-desk-documents-export.util.ts`](../front-end/src/app/tabs/finances/utils/cash-desk-documents-export.util.ts)).
  - Settlements (`TransactionSettlement`) link inflows/outflows to `DOCUMENT`, `FISCAL_DAILY_REPORT`, `ADVANCE`, `DELEGATION`, `DIRECT_BUDGET_LINE` (with multi-code splits via `directCodeSplits`), or `BANK_TRANSACTION` (internal bank/cash movements).
- **Code Links & Reporting Packages**:
  - The **Code Links** subtab (`finances.links`) aggregates all linked items per budget/sub-budget/section code.
  - Full cashflow XLSX workbooks (`cashflow_<year>.xlsx`) and Documents ZIP packages ([`documents-zip-export.util.ts`](../front-end/src/app/tabs/finances/utils/documents-zip-export.util.ts)) bundle invoices (with optional `includeKsefXml`), grants, advances, cash desk vouchers/reports, and HTML/XLSX plans.
- **Fiscal Reports (`FiscalMonthlyReport`)**:
  - Aggregates `FiscalDailyReport[]` cash register printouts (`printDate`, `saleDate`, `dailyReportNumber`, `printoutCode`) linked to budget codes and bank settlements.

---

## 3. Critical Accounting & Integrity Rules

1. **NET vs. GROSS Execution Mode (`isDocumentUsingGrossMode`)**:
   - Controlled globally by `configurations.finances.budgetExecutionCalculationMode` (`NET` | `GROSS`).
   - Even when the global mode is `NET`, any non-revenue document marked `isVatDeductible === false` is evaluated in **GROSS** mode so non-deductible VAT counts toward budget execution.
2. **Document Reconciliation (`evaluateDocumentReconciliation`)**:
   - Evaluates both payment coverage (`paidAmount` vs. `effectiveGrossAmount`, accounting for refunds and `CORRECTION_OF`/`CORRECTED_BY` groups) and budget code allocation coverage (`allocatedTotal` vs. `targetAllocationTotal`).
   - Flags `DISCREPANCY` on overpayment, over/under-allocation, or settled payments missing budget code allocations.
3. **NBP Foreign Exchange Rates ([`nbpExchangeRate.ts`](../back-end/src/services/nbpExchangeRate.ts))**:
   - EUR documents, bank transactions, and EUR advances resolve the NBP Table A average rate from the last working day _preceding_ the relevant date.
4. **Closed Year Protection & Frozen Audit Archives ([`closedYearGuard.ts`](../back-end/src/services/closedYearGuard.ts))**:
   - Once a fiscal year is closed in `configurations.finances.closedYears` (with attached financial statement, resolution, and immutable `auditArchiveAttachments` PDFs), mutations to that year's budget, documents, transactions, fiscal reports, and sub-ledgers are rejected at the backend level.
5. **Scoped RBAC & Read-Only Auditors ([`configurations.model.ts`](../back-end/src/models/configurations.model.ts), [`controllerAuth.ts`](../back-end/src/services/controllerAuth.ts))**:
   - Finance visibility and mutations are scoped per module (`FINANCES.VIEW_ALL`, `FINANCES.EXPORT`, `FINANCES.MANAGE`, `FINANCES.TRANSACTIONS_BANK`, `FINANCES.TRANSACTIONS_CASH`, `FINANCES.GRANTS`, `FINANCES.LINKS`, etc.). Auditors holding no permissions from `WRITE_APP_PERMISSIONS` are strictly enforced as read-only (`isAuditorOnly`).
6. **Append-Only Audit Trail ([`audit-log.model.ts`](../back-end/src/models/audit-log.model.ts), [`auditLogService.ts`](../back-end/src/services/auditLogService.ts))**:
   - Domain mutations, auth events, email renders, OCR runs, and orphan cleanups append structured entries (`PK: MONTH#YYYY-MM`, `SK: <timestamp>#<id>`) to `audit_logs`, with CSV formula-injection escaping (`escapeCsvFormulaCell`) on export.
