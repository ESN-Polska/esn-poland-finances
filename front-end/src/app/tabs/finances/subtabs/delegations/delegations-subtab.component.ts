import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { DelegationRecord } from '@models/subledgers.model';
import {
  AnnualBudget,
  BudgetLineItem,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AppPermission } from '@models/configurations.model';
import { DelegationEditModalComponent } from '../../modals/delegation-edit-modal/delegation-edit-modal.component';

export type DelegationTxFilter = 'ALL' | 'LINKED' | 'UNLINKED';

@Component({
  selector: 'app-delegations-subtab',
  templateUrl: './delegations-subtab.component.html',
  styleUrls: ['./delegations-subtab.component.scss']
})
export class DelegationsSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);
  private route = inject(ActivatedRoute);

  delegations: DelegationRecord[] = [];
  transactions: BankTransactionRecord[] = [];
  defaultDiemsBudgetLineCode: string = '';
  defaultDiemsLineName?: { pl: string; en: string };

  loading: boolean = true;
  searchQuery: string = '';
  dateFrom: string = '';
  dateTo: string = '';
  txFilter: DelegationTxFilter = 'ALL';
  highlightedDelegationId: string | null = null;

  currentPage: number = 1;
  pageSize: number = 25;
  readonly pageSizeOptions: number[] = [25, 50, 100];

  private activeLoadedYear: number | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.highlightedDelegationId = snapTarget;
    }

    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        const hadLoadedYear = this.activeLoadedYear !== null && this.activeLoadedYear !== year;
        this.activeLoadedYear = year;
        this.currentPage = 1;
        if (hadLoadedYear) {
          this.dateFrom = '';
          this.dateTo = '';
        }
        this.loadDelegations(year);
      })
    );

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'DELEGATIONS' && target.targetId) {
          this.highlightedDelegationId = target.targetId;
          this.focusHighlightedDelegation(target.targetId);
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  get canEdit(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  async loadDelegations(year: number): Promise<void> {
    this.loading = true;
    try {
      const [delegations, transactions, budget] = await Promise.all([
        this.financesService.getDelegations(year),
        this.financesService.getTransactions(year).catch(() => []),
        this.financesService.getBudget(year).catch(() => null)
      ]);
      this.delegations = (delegations || []).sort((a, b) => {
        const dateA = a.receivedDate || a.startDate || '';
        const dateB = b.receivedDate || b.startDate || '';
        const dateCmp = dateB.localeCompare(dateA);
        if (dateCmp !== 0) return dateCmp;
        return (b.sequenceNumber || '').localeCompare(a.sequenceNumber || '', 'pl', { numeric: true });
      });
      this.transactions = transactions || [];
      this.defaultDiemsBudgetLineCode = budget?.diemsBudgetLineCode || '';
      this.defaultDiemsLineName = this.resolveBudgetLineName(budget, this.defaultDiemsBudgetLineCode);

      if (this.highlightedDelegationId) {
        this.focusHighlightedDelegation(this.highlightedDelegationId);
      }
      if (this.currentPage > this.totalPages) {
        this.currentPage = this.totalPages;
      }
    } catch (err: any) {
      console.error('Failed to load delegations', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DELEGATIONS.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.loading = false;
    }
  }

  private focusHighlightedDelegation(delId: string): void {
    const idx = this.filteredDelegations.findIndex((d) => d.id === delId);
    if (idx >= 0) {
      this.currentPage = Math.floor(idx / this.pageSize) + 1;
    }
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    this.scheduleClearHighlight();
    setTimeout(() => {
      const el = document.getElementById(`del-${delId}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 200);
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedDelegationId = null;
      this.clearHighlightTimer = undefined;
    }, 4000);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedDelegationId = null;
  }

  get totalCostsPln(): number {
    return (
      Math.round(this.filteredDelegations.reduce((sum, d) => sum + (Number(d.costsAmount) || 0), 0) * 100) /
      100
    );
  }

  get totalDiemsPln(): number {
    return (
      Math.round(this.filteredDelegations.reduce((sum, d) => sum + (Number(d.diemAmount) || 0), 0) * 100) /
      100
    );
  }

  get grandTotalPln(): number {
    return (
      Math.round((this.totalCostsPln + this.totalDiemsPln) * 100) / 100
    );
  }

  get filteredDelegations(): DelegationRecord[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    const from = (this.dateFrom || '').trim().substring(0, 10);
    const to = (this.dateTo || '').trim().substring(0, 10);

    return this.delegations.filter((d) => {
      if (this.txFilter === 'LINKED' && !d.payoutTxId) return false;
      if (this.txFilter === 'UNLINKED' && Boolean(d.payoutTxId)) return false;

      const dDate = (d.receivedDate || d.startDate || '').substring(0, 10);
      if (from && (!dDate || dDate < from)) return false;
      if (to && (!dDate || dDate > to)) return false;

      if (!q) return true;
      return (
        matchesSearch(d.sequenceNumber, q) ||
        matchesSearch(d.recipientName, q) ||
        matchesSearch(d.recipientRole, q) ||
        matchesSearch(d.expensesBudgetCode, q) ||
        matchesSearch(d.diemsBudgetCode || this.defaultDiemsBudgetLineCode, q) ||
        matchesSearch(d.destination, q) ||
        matchesSearch(d.purpose, q) ||
        matchesSearch(d.iban, q) ||
        matchesSearch(d.notes, q)
      );
    });
  }

  get totalItems(): number {
    return this.filteredDelegations.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / this.pageSize));
  }

  get pagedDelegations(): DelegationRecord[] {
    const safePage = Math.min(Math.max(1, this.currentPage), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredDelegations.slice(start, start + this.pageSize);
  }

  onSearchChange(): void {
    this.clearHighlightNow();
    this.currentPage = 1;
  }

  clearSearch(): void {
    this.clearHighlightNow();
    this.searchQuery = '';
    this.currentPage = 1;
    this.navService.clearJumpTarget();
  }

  onDateFilterChange(): void {
    this.clearHighlightNow();
    this.currentPage = 1;
  }

  clearDateFilter(): void {
    this.clearHighlightNow();
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
  }

  setTxFilter(filter: DelegationTxFilter): void {
    this.clearHighlightNow();
    this.txFilter = filter;
    this.currentPage = 1;
  }

  onPageChange(page: number): void {
    this.clearHighlightNow();
    this.currentPage = page;
  }

  onPageSizeChange(size: number): void {
    this.clearHighlightNow();
    this.pageSize = size;
    this.currentPage = 1;
  }

  get hasDefaultDiemsBudgetLine(): boolean {
    return Boolean((this.defaultDiemsBudgetLineCode || '').trim());
  }

  get defaultDiemsLineTitle(): string {
    if (!this.defaultDiemsLineName) return '';
    const isEn = this.app.currentLanguage === 'en';
    return (
      (isEn ? this.defaultDiemsLineName.en : this.defaultDiemsLineName.pl) ||
      this.defaultDiemsLineName.pl ||
      this.defaultDiemsLineName.en ||
      ''
    );
  }

  private resolveBudgetLineName(
    budget: AnnualBudget | null | undefined,
    code: string
  ): { pl: string; en: string } | undefined {
    const clean = (code || '').trim().toLowerCase();
    if (!budget || !clean) return undefined;

    const findInNodes = (nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined): BudgetLineItem | undefined => {
      for (const node of nodes || []) {
        if (isBudgetLine(node)) {
          if ((node.code || '').trim().toLowerCase() === clean) return node;
        } else if (isBudgetGroup(node)) {
          const hit = findInNodes(node.items);
          if (hit) return hit;
        }
      }
      return undefined;
    };

    for (const cat of budget.categories || []) {
      const hit = findInNodes(cat.expenses?.items) || findInNodes(cat.revenues?.items);
      if (hit) return hit.name;
    }

    const oob = (budget.outOfBudgetCodes || []).find((c) => (c.code || '').trim().toLowerCase() === clean);
    return oob?.name ? { pl: oob.name, en: oob.name } : undefined;
  }

  getOverriddenDiemCode(del: DelegationRecord): string {
    const code = (del.diemsBudgetCode || del.diemBudgetCode || '').trim();
    if (!code) return '';
    const def = (this.defaultDiemsBudgetLineCode || '').trim();
    if (def && code.toLowerCase() === def.toLowerCase()) {
      return '';
    }
    return code;
  }

  isDiemCodeMissing(del: DelegationRecord): boolean {
    const code = (del.diemsBudgetCode || del.diemBudgetCode || '').trim();
    return !code && !this.hasDefaultDiemsBudgetLine;
  }

  goToBudgetSettings(): void {
    this.navService.jumpTo({ subtab: 'BUDGET', year: this.stateService.activeYear });
  }

  getLinkedTransaction(txId?: string): BankTransactionRecord | undefined {
    if (!txId) return undefined;
    return this.transactions.find((t) => t.id === txId);
  }

  jumpToTransaction(txId: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!txId) return;
    this.navService.jumpToTransaction(txId, this.stateService.activeYear);
  }

  jumpToCode(code?: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async addDelegation(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openDelegationModal();
  }

  async editDelegation(del: DelegationRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    this.clearHighlightNow();
    await this.openDelegationModal(del);
  }

  private async openDelegationModal(delegation?: DelegationRecord): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: DelegationEditModalComponent,
      componentProps: {
        delegation,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        transactions: this.transactions,
        defaultDiemsBudgetLineCode: this.defaultDiemsBudgetLineCode
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDelegation) {
      await this.loadDelegations(this.stateService.activeYear);
    }
  }

  async deleteDelegation(del: DelegationRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DELEGATIONS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.DELEGATIONS.CONFIRM_DELETE_MSG', {
        num: del.sequenceNumber || del.recipientName
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loading = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.DELETING')
            });
            await loading.present();
            try {
              await this.financesService.deleteSubledgerItem('delegations', del.id);
              await this.loadDelegations(this.stateService.activeYear);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.DELEGATIONS.DELETE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 4000,
                color: 'danger'
              });
              await toast.present();
            } finally {
              await loading.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }
}
