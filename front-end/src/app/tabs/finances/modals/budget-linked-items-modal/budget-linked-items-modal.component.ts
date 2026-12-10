import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AnnualBudget, BudgetLineType } from '@models/annual-budget.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AdvanceRecord } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppService } from '../../../../app.service';
import { copyCodeWithToast } from '../../utils/finances-drawer.util';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import {
  BudgetLinkedCodeTarget,
  BudgetLinkedItemsResult,
  buildBudgetLinkedItems,
  LinkedBudgetObjectItem,
  LinkedBudgetObjectKind
} from '../../utils/budget-linked-items.util';
import { DocumentEditModalComponent } from '../document-edit-modal/document-edit-modal.component';
import { TransactionOptionsModalComponent } from '../transaction-options-modal/transaction-options-modal.component';
import { DelegationEditModalComponent } from '../delegation-edit-modal/delegation-edit-modal.component';
import { AdvanceEditModalComponent } from '../advance-edit-modal/advance-edit-modal.component';
import { FiscalDailyReportModalComponent } from '../fiscal-daily-report-modal/fiscal-daily-report-modal.component';
import { SubBudgetEditModalComponent } from '../sub-budget-edit-modal/sub-budget-edit-modal.component';
import { TransferEditModalComponent } from '../transfer-edit-modal/transfer-edit-modal.component';
import { DepositEditModalComponent } from '../deposit-edit-modal/deposit-edit-modal.component';

export interface LinkedFilterChip {
  kind: 'ALL' | LinkedBudgetObjectKind;
  labelKey: string;
  count: number;
  icon: string;
}

@Component({
  selector: 'app-budget-linked-items-modal',
  templateUrl: './budget-linked-items-modal.component.html',
  styleUrls: ['./budget-linked-items-modal.component.scss']
})
export class BudgetLinkedItemsModalComponent implements OnInit, OnChanges {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  public app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() year: number = new Date().getFullYear();
  @Input() title: string = '';
  @Input() code?: string;
  @Input() number?: string;
  @Input() isGroup: boolean = false;
  @Input() lineType?: BudgetLineType;
  @Input() targets?: BudgetLinkedCodeTarget[];
  @Input() plannedAmount?: number;
  @Input() budget?: AnnualBudget | null;
  @Input() canEdit: boolean = true;
  @Input() isArchived: boolean = false;
  @Input() embeddedMode: boolean = false;
  @Input() onDataChanged?: () => void;

  @Output() dataChanged = new EventEmitter<void>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  public loading: boolean = true;
  public loadError: boolean = false;
  public searchQuery: string = '';
  public selectedKind: 'ALL' | LinkedBudgetObjectKind = 'ALL';
  public hasModifiedData: boolean = false;

  public executionItems: LinkedBudgetObjectItem[] = [];
  public subBudgets: LinkedBudgetObjectItem[] = [];
  public infoItems: LinkedBudgetObjectItem[] = [];
  public executionTotalPln: number = 0;
  public filterChips: LinkedFilterChip[] = [];

  private loadedTransactions: BankTransactionRecord[] = [];
  private loadedAdvances: AdvanceRecord[] = [];

  ngOnInit(): void {
    this.loadData();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['code'] && !changes['code'].firstChange) ||
      (changes['lineType'] && !changes['lineType'].firstChange) ||
      (changes['targets'] && !changes['targets'].firstChange) ||
      (changes['title'] && !changes['title'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.searchQuery = '';
      this.selectedKind = 'ALL';
      this.hasModifiedData = false;
      void this.loadData(false);
    } else if (changes['budget'] && !changes['budget'].firstChange) {
      void this.loadData(false);
    }
  }

  get displayCodeLabel(): string {
    if (this.code && this.code.trim()) {
      return this.code.trim();
    }
    const unique = Array.from(
      new Set((this.targets || []).map((t) => (t.code || '').trim()).filter(Boolean))
    );
    return unique.join(', ');
  }

  get effectiveTargets(): BudgetLinkedCodeTarget[] {
    if (this.targets && this.targets.length > 0) {
      return this.targets;
    }
    if (this.code) {
      return [{ code: this.code, lineType: this.lineType }];
    }
    return [];
  }

  get isGrossMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  get totalAllItemsCount(): number {
    return this.executionItems.length + this.subBudgets.length + this.infoItems.length;
  }

  get hasPlannedAmount(): boolean {
    return this.plannedAmount !== undefined && this.plannedAmount !== null;
  }

  get executionPercentage(): number | null {
    if (!this.hasPlannedAmount) return null;
    const plan = Number(this.plannedAmount) || 0;
    if (plan === 0) return null;
    return Math.round((this.executionTotalPln / plan) * 1000) / 10;
  }

  public async loadData(forceRefresh: boolean = false): Promise<void> {
    this.loading = true;
    this.loadError = false;
    const yr = this.year;
    try {
      const [docsPrev, docsCurr, docsNext, txs, dels, advs, fiscal, meetings, sections, transfers, deposits] =
        await Promise.all([
          this.financesService.getDocuments(yr - 1, { skipSign: true, forceRefresh }).catch(() => []),
          this.financesService.getDocuments(yr, { skipSign: true, forceRefresh }).catch(() => []),
          this.financesService.getDocuments(yr + 1, { skipSign: true, forceRefresh }).catch(() => []),
          this.financesService.getTransactions(yr, { forceRefresh }).catch(() => []),
          this.financesService.getDelegations(yr, { skipSign: true, forceRefresh }).catch(() => []),
          this.financesService.getAdvances(yr, { forceRefresh }).catch(() => []),
          this.financesService.getFiscalReports(yr, { forceRefresh }).catch(() => []),
          this.financesService.getMeetings(yr, { skipExecution: true, forceRefresh }).catch(() => []),
          this.financesService.getSections(yr, { skipExecution: true, forceRefresh }).catch(() => []),
          this.financesService.getTransfers(yr, { forceRefresh }).catch(() => []),
          this.financesService.getDeposits(yr, { forceRefresh }).catch(() => [])
        ]);

      this.loadedTransactions = txs || [];
      this.loadedAdvances = advs || [];

      const built: BudgetLinkedItemsResult = buildBudgetLinkedItems({
        year: yr,
        targets: this.effectiveTargets,
        isGrossMode: this.isGrossMode,
        budget: this.budget,
        documents: [...(docsPrev || []), ...(docsCurr || []), ...(docsNext || [])],
        transactions: this.loadedTransactions,
        delegations: dels || [],
        advances: this.loadedAdvances,
        fiscalReports: fiscal || [],
        meetings: meetings || [],
        sections: sections || [],
        transfers: transfers || [],
        deposits: deposits || [],
        language: this.app.currentLanguage === 'en' ? 'en' : 'pl'
      });

      this.executionItems = built.executionItems;
      this.subBudgets = built.subBudgets;
      this.infoItems = built.infoItems;
      this.executionTotalPln = built.executionTotalPln;
      this.rebuildFilterChips();
    } catch {
      this.loadError = true;
    } finally {
      this.loading = false;
    }
  }

  private rebuildFilterChips(): void {
    const allItems = [...this.executionItems, ...this.subBudgets, ...this.infoItems];
    const counts = new Map<LinkedBudgetObjectKind, number>();
    for (const item of allItems) {
      counts.set(item.kind, (counts.get(item.kind) || 0) + 1);
    }

    const definitions: Array<{ kind: LinkedBudgetObjectKind; labelKey: string; icon: string }> = [
      { kind: 'DOCUMENT', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_DOCUMENTS', icon: 'document-text-outline' },
      { kind: 'FISCAL_DAILY', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_FISCAL', icon: 'receipt-outline' },
      { kind: 'TRANSACTION', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_TRANSACTIONS', icon: 'swap-horizontal-outline' },
      { kind: 'DELEGATION', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_DELEGATIONS', icon: 'airplane-outline' },
      { kind: 'ADVANCE', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_ADVANCES', icon: 'wallet-outline' },
      { kind: 'SUB_BUDGET', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_SUB_BUDGETS', icon: 'calendar-outline' },
      { kind: 'TRANSFER', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_INTERNAL_TRANSFERS', icon: 'git-compare-outline' },
      { kind: 'DEPOSIT', labelKey: 'FINANCES.BUDGET.LINKED_FILTER_DEPOSIT_INTEREST', icon: 'trending-up-outline' }
    ];

    const chips: LinkedFilterChip[] = [
      {
        kind: 'ALL',
        labelKey: 'COMMON.ALL',
        count: allItems.length,
        icon: 'layers-outline'
      }
    ];

    for (const def of definitions) {
      const count = counts.get(def.kind) || 0;
      if (count > 0) {
        chips.push({ ...def, count });
      }
    }

    this.filterChips = chips;
    if (this.selectedKind !== 'ALL' && !(counts.get(this.selectedKind) || 0)) {
      this.selectedKind = 'ALL';
    }
  }

  public setKindFilter(kind: 'ALL' | LinkedBudgetObjectKind): void {
    this.selectedKind = kind;
  }

  private matchesFilters(item: LinkedBudgetObjectItem): boolean {
    if (this.selectedKind !== 'ALL' && item.kind !== this.selectedKind) {
      return false;
    }
    const q = normalizeSearchText(this.searchQuery);
    if (!q) return true;
    const haystack = normalizeSearchText(
      [
        item.title,
        item.subtitle,
        item.matchedCode,
        item.viaSubBudgetCode,
        item.date,
        item.displayAmount.toFixed(2),
        item.executionAmountPln.toFixed(2)
      ]
        .filter(Boolean)
        .join(' ')
    );
    return matchesSearch(haystack, q);
  }

  get filteredExecutionItems(): LinkedBudgetObjectItem[] {
    return this.executionItems.filter((it) => this.matchesFilters(it));
  }

  get filteredSubBudgets(): LinkedBudgetObjectItem[] {
    return this.subBudgets.filter((it) => this.matchesFilters(it));
  }

  get filteredInfoItems(): LinkedBudgetObjectItem[] {
    return this.infoItems.filter((it) => this.matchesFilters(it));
  }

  get hasFilteredResults(): boolean {
    return (
      this.filteredExecutionItems.length > 0 ||
      this.filteredSubBudgets.length > 0 ||
      this.filteredInfoItems.length > 0
    );
  }

  public getKindBadgeKey(kind: LinkedBudgetObjectKind): string {
    switch (kind) {
      case 'DOCUMENT':
        return 'FINANCES.BUDGET.KIND_DOCUMENT';
      case 'FISCAL_DAILY':
        return 'FINANCES.BUDGET.KIND_FISCAL_DAILY';
      case 'TRANSACTION':
        return 'FINANCES.BUDGET.KIND_TRANSACTION';
      case 'DELEGATION':
        return 'FINANCES.BUDGET.KIND_DELEGATION';
      case 'ADVANCE':
        return 'FINANCES.BUDGET.KIND_ADVANCE';
      case 'SUB_BUDGET':
        return 'FINANCES.BUDGET.KIND_SUB_BUDGET';
      case 'TRANSFER':
        return 'FINANCES.BUDGET.KIND_TRANSFER';
      case 'DEPOSIT':
        return 'FINANCES.BUDGET.KIND_DEPOSIT';
    }
  }

  public getKindIcon(kind: LinkedBudgetObjectKind): string {
    switch (kind) {
      case 'DOCUMENT':
        return 'document-text-outline';
      case 'FISCAL_DAILY':
        return 'receipt-outline';
      case 'TRANSACTION':
        return 'swap-horizontal-outline';
      case 'DELEGATION':
        return 'airplane-outline';
      case 'ADVANCE':
        return 'wallet-outline';
      case 'SUB_BUDGET':
        return 'calendar-outline';
      case 'TRANSFER':
        return 'git-compare-outline';
      case 'DEPOSIT':
        return 'trending-up-outline';
    }
  }

  public async jumpToItem(item: LinkedBudgetObjectItem): Promise<void> {
    if (!this.embeddedMode) {
      await this.modalCtrl.dismiss({ needsReload: this.hasModifiedData });
    }
    switch (item.kind) {
      case 'DOCUMENT':
        this.navService.jumpToDocument(item.id, Number(item.rawRef?.year) || this.year, { openEditor: true });
        break;
      case 'FISCAL_DAILY':
        this.navService.jumpToFiscal(item.id, Number(item.parentFiscalMonth?.year) || this.year, { openEditor: true });
        break;
      case 'TRANSACTION':
        this.navService.jumpToTransaction(item.id, Number(item.rawRef?.year) || this.year, { openEditor: true });
        break;
      case 'DELEGATION':
        this.navService.jumpToDelegation(item.id, this.year, { openEditor: true });
        break;
      case 'ADVANCE':
        this.navService.jumpToAdvance(item.id, this.year, { openEditor: true });
        break;
      case 'SUB_BUDGET':
        this.navService.jumpToMeeting(item.id, this.year, { openEditor: true });
        break;
      case 'TRANSFER':
        this.navService.jumpToTransfer(item.id, this.year, { openEditor: true });
        break;
      case 'DEPOSIT':
        this.navService.jumpToDeposit(item.id, this.year, { openEditor: true });
        break;
    }
  }

  public async openQuickEdit(item: LinkedBudgetObjectItem, event: Event): Promise<void> {
    event.stopPropagation();
    const editable = this.canEdit && !this.isArchived;
    let component: any;
    let componentProps: Record<string, any> = {};

    switch (item.kind) {
      case 'DOCUMENT':
        component = DocumentEditModalComponent;
        componentProps = {
          document: item.rawRef,
          year: Number(item.rawRef?.year) || this.year,
          canEdit: editable
        };
        break;
      case 'FISCAL_DAILY':
        if (!item.parentFiscalMonth) return;
        component = FiscalDailyReportModalComponent;
        componentProps = {
          monthReport: item.parentFiscalMonth,
          dailyReport: item.rawRef,
          dailyIndex: item.dailyIndex ?? -1,
          canEdit: editable
        };
        break;
      case 'TRANSACTION':
        component = TransactionOptionsModalComponent;
        componentProps = {
          transaction: item.rawRef,
          year: Number(item.rawRef?.year) || this.year,
          canEdit: editable
        };
        break;
      case 'DELEGATION':
        component = DelegationEditModalComponent;
        componentProps = {
          delegation: item.rawRef,
          year: this.year,
          canEdit: editable,
          transactions: this.loadedTransactions,
          defaultDiemsBudgetLineCode: this.budget?.diemsBudgetLineCode
        };
        break;
      case 'ADVANCE':
        component = AdvanceEditModalComponent;
        componentProps = {
          advance: item.rawRef,
          year: this.year,
          canEdit: editable,
          transactions: this.loadedTransactions,
          existingAdvances: this.loadedAdvances
        };
        break;
      case 'SUB_BUDGET':
        component = SubBudgetEditModalComponent;
        componentProps = {
          meeting: item.rawRef,
          year: this.year,
          canEdit: editable
        };
        break;
      case 'TRANSFER':
        component = TransferEditModalComponent;
        componentProps = {
          transfer: item.rawRef,
          year: this.year,
          canEdit: editable
        };
        break;
      case 'DEPOSIT':
        component = DepositEditModalComponent;
        componentProps = {
          deposit: item.rawRef,
          year: this.year,
          canEdit: editable
        };
        break;
    }

    if (!component) return;
    const modal = await this.modalCtrl.create({
      component,
      componentProps,
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    const didSave =
      role === 'saved' ||
      Boolean(
        data?.saved ||
        data?.savedDocument ||
        data?.savedTransaction ||
        data?.savedReport ||
        data?.savedDelegation ||
        data?.savedAdvance ||
        data?.savedMeeting ||
        data?.savedTransfer ||
        data?.savedDeposit ||
        data?.externalChanges ||
        data?.role === 'saved'
      );

    if (didSave) {
      this.hasModifiedData = true;
      this.dataChanged.emit();
      this.onDataChanged?.();
      await this.loadData(true);
    }
  }

  public async copyCode(): Promise<void> {
    await copyCodeWithToast(this.code || this.displayCodeLabel, this.toastCtrl, this.translate);
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({ externalChanges: this.hasModifiedData });
    } else {
      this.modalCtrl.dismiss({ needsReload: this.hasModifiedData });
    }
  }
}
