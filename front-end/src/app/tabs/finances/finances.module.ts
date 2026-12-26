import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule } from '@ionic/angular';
import { TranslateModule } from '@ngx-translate/core';

import { DragDropModule } from '@angular/cdk/drag-drop';
import { OverlayModule } from '@angular/cdk/overlay';
import { FinancesRoutingModule } from './finances.routing.module';
import { FinancesPage } from './finances.page';

// Modals
import { BudgetExportModalComponent } from './modals/budget-export-modal/budget-export-modal.component';
import { CashflowXlsxExportModalComponent } from './modals/cashflow-xlsx-export-modal/cashflow-xlsx-export-modal.component';
import { DocumentsZipExportModalComponent } from './modals/documents-zip-export-modal/documents-zip-export-modal.component';
import { AmendmentModalComponent } from './modals/amendment-modal/amendment-modal.component';
import { AmendmentRemovalModalComponent } from './modals/amendment-removal-modal/amendment-removal-modal.component';
import { BudgetLineModalComponent } from './modals/budget-line-modal/budget-line-modal.component';
import { BudgetCategoryModalComponent } from './modals/budget-category-modal/budget-category-modal.component';
import { BudgetGroupModalComponent } from './modals/budget-group-modal/budget-group-modal.component';
import { CsvImportModalComponent } from './modals/csv-import-modal/csv-import-modal.component';
import { BudgetHistoryModalComponent } from './modals/budget-history-modal/budget-history-modal.component';
import { DocumentEditModalComponent } from './modals/document-edit-modal/document-edit-modal.component';
import { DocumentsInboxModalComponent } from './modals/documents-inbox-modal/documents-inbox-modal.component';
import { TransactionOptionsModalComponent } from './modals/transaction-options-modal/transaction-options-modal.component';
import { TransactionPickerModalComponent } from './modals/transaction-picker-modal/transaction-picker-modal.component';
import { SectionEditModalComponent } from './modals/section-edit-modal/section-edit-modal.component';
import { FiscalDailyReportModalComponent } from './modals/fiscal-daily-report-modal/fiscal-daily-report-modal.component';
import { DocumentScannerModalComponent } from './modals/document-scanner-modal/document-scanner-modal.component';
import { TransferEditModalComponent } from './modals/transfer-edit-modal/transfer-edit-modal.component';
import { SubBudgetEditModalComponent } from './modals/sub-budget-edit-modal/sub-budget-edit-modal.component';
import { SubBudgetFolderModalComponent } from './modals/sub-budget-folder-modal/sub-budget-folder-modal.component';
import { DepositEditModalComponent } from './modals/deposit-edit-modal/deposit-edit-modal.component';
import { GrantEditModalComponent } from './modals/grant-edit-modal/grant-edit-modal.component';
import { GrantCostPickerModalComponent } from './modals/grant-cost-picker-modal/grant-cost-picker-modal.component';
import { DelegationEditModalComponent } from './modals/delegation-edit-modal/delegation-edit-modal.component';
import { AdvanceEditModalComponent } from './modals/advance-edit-modal/advance-edit-modal.component';
import { AdvanceSettlementReviewModalComponent } from './modals/advance-settlement-review-modal/advance-settlement-review-modal.component';
import { CompensationModalComponent } from './modals/compensation-modal/compensation-modal.component';
import { BudgetLinkedItemsModalComponent } from './modals/budget-linked-items-modal/budget-linked-items-modal.component';
import { BudgetLineDetailsModalComponent } from './modals/budget-line-details-modal/budget-line-details-modal.component';
import { PriorYearOpenItemsModalComponent } from './modals/prior-year-open-items-modal/prior-year-open-items-modal.component';
import { CashEntryModalComponent } from './modals/cash-entry-modal/cash-entry-modal.component';
import { CashReportModalComponent } from './modals/cash-report-modal/cash-report-modal.component';

// Subtabs
import { SummarySubtabComponent } from './subtabs/summary/summary-subtab.component';
import { BudgetSubtabComponent } from './subtabs/budget/budget-subtab.component';
import { CodeLinksSubtabComponent } from './subtabs/code-links/code-links-subtab.component';
import { DocumentsSubtabComponent } from './subtabs/documents/documents-subtab.component';
import { FiscalSubtabComponent } from './subtabs/fiscal/fiscal-subtab.component';
import { TransactionsSubtabComponent } from './subtabs/transactions/transactions-subtab.component';
import { SectionsSubtabComponent } from './subtabs/sections/sections-subtab.component';
import { SubBudgetsSubtabComponent } from './subtabs/sub-budgets/sub-budgets-subtab.component';
import { GrantsSubtabComponent } from './subtabs/grants/grants-subtab.component';
import { AdvancesSubtabComponent } from './subtabs/advances/advances-subtab.component';
import { DelegationsSubtabComponent } from './subtabs/delegations/delegations-subtab.component';
import { TransfersSubtabComponent } from './subtabs/transfers/transfers-subtab.component';
import { DepositsSubtabComponent } from './subtabs/deposits/deposits-subtab.component';

// Components
import { CodeSelectComponent } from './components/code-select/code-select.component';
import { AdvanceSelectComponent } from './components/advance-select/advance-select.component';
import { GrantAllocationsSectionComponent } from './components/grant-allocations-section/grant-allocations-section.component';
import { BudgetChartsComponent } from './components/budget-charts/budget-charts.component';
import { TablePaginationComponent } from './components/table-pagination/table-pagination.component';
import { DocumentAttachmentPreviewComponent } from './components/document-attachment-preview/document-attachment-preview.component';
import { FinancesSplitWorkspaceComponent } from './components/finances-split-workspace/finances-split-workspace.component';
import { FinancesDrawerShellComponent } from './components/finances-drawer-shell/finances-drawer-shell.component';
import { FinancesTemplateDragHandleDirective } from './directives/template-drag-handle.directive';

// Pipes
import { FinanceNumberPipe } from './pipes/finance-number.pipe';
import { AppDatePipe } from '../../pipes/app-date.pipe';
import { ProtectedAttachmentDirective } from '../../common/protected-attachment.directive';

@NgModule({
  declarations: [
    FinancesPage,
    BudgetExportModalComponent,
    CashflowXlsxExportModalComponent,
    DocumentsZipExportModalComponent,
    AmendmentModalComponent,
    AmendmentRemovalModalComponent,
    BudgetLineModalComponent,
    BudgetCategoryModalComponent,
    BudgetGroupModalComponent,
    CsvImportModalComponent,
    BudgetHistoryModalComponent,
    DocumentEditModalComponent,
    DocumentsInboxModalComponent,
    TransactionOptionsModalComponent,
    TransactionPickerModalComponent,
    SectionEditModalComponent,
    FiscalDailyReportModalComponent,
    DocumentScannerModalComponent,
    TransferEditModalComponent,
    SubBudgetEditModalComponent,
    SubBudgetFolderModalComponent,
    DepositEditModalComponent,
    GrantEditModalComponent,
    GrantCostPickerModalComponent,
    DelegationEditModalComponent,
    AdvanceEditModalComponent,
    AdvanceSettlementReviewModalComponent,
    CompensationModalComponent,
    BudgetLinkedItemsModalComponent,
    BudgetLineDetailsModalComponent,
    PriorYearOpenItemsModalComponent,
    CashEntryModalComponent,
    CashReportModalComponent,
    SummarySubtabComponent,
    BudgetSubtabComponent,
    CodeLinksSubtabComponent,
    DocumentsSubtabComponent,
    FiscalSubtabComponent,
    TransactionsSubtabComponent,
    SectionsSubtabComponent,
    SubBudgetsSubtabComponent,
    GrantsSubtabComponent,
    AdvancesSubtabComponent,
    DelegationsSubtabComponent,
    TransfersSubtabComponent,
    DepositsSubtabComponent,
    CodeSelectComponent,
    AdvanceSelectComponent,
    GrantAllocationsSectionComponent,
    BudgetChartsComponent,
    TablePaginationComponent,
    DocumentAttachmentPreviewComponent,
    FinancesSplitWorkspaceComponent,
    FinancesDrawerShellComponent,
    FinancesTemplateDragHandleDirective
  ],
  exports: [
    CodeSelectComponent,
    AdvanceSelectComponent,
    GrantAllocationsSectionComponent,
    BudgetChartsComponent,
    TablePaginationComponent,
    FinanceNumberPipe,
    AppDatePipe
  ],
  imports: [
    CommonModule,
    FormsModule,
    IonicModule,
    TranslateModule,
    DragDropModule,
    OverlayModule,
    FinancesRoutingModule,
    AppDatePipe,
    FinanceNumberPipe,
    ProtectedAttachmentDirective
  ]
})
export class FinancesModule {}
