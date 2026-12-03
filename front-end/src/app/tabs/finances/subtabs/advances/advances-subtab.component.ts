import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { AdvanceRecord } from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppPermission } from '@models/configurations.model';
import { AdvanceEditModalComponent } from '../../modals/advance-edit-modal/advance-edit-modal.component';

export type AdvanceStatusFilter = 'ALL' | 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED';

@Component({
  selector: 'app-advances-subtab',
  templateUrl: './advances-subtab.component.html',
  styleUrls: ['./advances-subtab.component.scss']
})
export class AdvancesSubtabComponent implements OnInit, OnDestroy {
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

  advances: AdvanceRecord[] = [];
  transactions: BankTransactionRecord[] = [];
  loading: boolean = true;
  searchQuery: string = '';
  statusFilter: AdvanceStatusFilter = 'ALL';
  highlightedAdvanceId: string | null = null;

  currentPage: number = 1;
  pageSize: number = 25;
  readonly pageSizeOptions: number[] = [25, 50, 100];

  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    const snapTarget = this.route.snapshot.queryParams['targetId'];
    if (snapTarget) {
      this.highlightedAdvanceId = snapTarget;
    }

    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.currentPage = 1;
        this.loadAdvances(year);
      })
    );

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'ADVANCES' && target.targetId) {
          this.highlightedAdvanceId = target.targetId;
          this.focusHighlightedAdvance(target.targetId);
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

  async loadAdvances(year: number): Promise<void> {
    this.loading = true;
    try {
      const [advances, transactions] = await Promise.all([
        this.financesService.getAdvances(year),
        this.financesService.getTransactions(year).catch(() => [])
      ]);
      this.advances = (advances || []).sort((a, b) => {
        const dateCmp = (b.payoutDate || '').localeCompare(a.payoutDate || '');
        if (dateCmp !== 0) return dateCmp;
        return (b.advanceNumber || '').localeCompare(a.advanceNumber || '', 'pl', { numeric: true });
      });
      this.transactions = transactions || [];

      if (this.highlightedAdvanceId) {
        this.focusHighlightedAdvance(this.highlightedAdvanceId);
      }
      if (this.currentPage > this.totalPages) {
        this.currentPage = this.totalPages;
      }
    } catch (err: any) {
      console.error('Failed to load advances', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.ADVANCES.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.loading = false;
    }
  }

  private focusHighlightedAdvance(advId: string): void {
    const idx = this.filteredAdvances.findIndex((a) => a.id === advId);
    if (idx >= 0) {
      this.currentPage = Math.floor(idx / this.pageSize) + 1;
    }
    this.navService.clearJumpTarget({ keepCode: true, replaceUrl: true });
    this.scheduleClearHighlight();
    setTimeout(() => {
      const el = document.getElementById(`adv-${advId}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 200);
  }

  private scheduleClearHighlight(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedAdvanceId = null;
      this.clearHighlightTimer = undefined;
    }, 4000);
  }

  private clearHighlightNow(): void {
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
      this.clearHighlightTimer = undefined;
    }
    this.highlightedAdvanceId = null;
  }

  get totalPayoutPln(): number {
    return (
      Math.round(this.filteredAdvances.reduce((s, a) => s + (Number(a.payoutGrossAmount) || 0), 0) * 100) /
      100
    );
  }

  get totalUsedGrossPln(): number {
    return (
      Math.round(this.filteredAdvances.reduce((s, a) => s + (Number(a.usedGrossAmount) || 0), 0) * 100) /
      100
    );
  }

  get totalUsedNetPln(): number {
    return (
      Math.round(this.filteredAdvances.reduce((s, a) => s + (Number(a.usedNetAmount) || 0), 0) * 100) /
      100
    );
  }

  get totalUnsettledBalancePln(): number {
    return (
      Math.round(
        this.filteredAdvances
          .filter((a) => !a.isSettled)
          .reduce((s, a) => s + (Number(a.remainingBalance) || 0), 0) * 100
      ) / 100
    );
  }

  get filteredAdvances(): AdvanceRecord[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    return this.advances.filter((a) => {
      if (this.statusFilter !== 'ALL' && a.status !== this.statusFilter) return false;
      if (!q) return true;
      const docMatch = (a.settledDocumentSummaries || []).some(
        (d) => matchesSearch(d.invoiceNumber, q) || matchesSearch(d.issuedBy, q)
      );
      return (
        docMatch ||
        matchesSearch(a.advanceNumber, q) ||
        matchesSearch(a.recipientName, q) ||
        matchesSearch(a.purpose, q) ||
        matchesSearch(a.budgetCode, q) ||
        matchesSearch(a.iban, q) ||
        matchesSearch(a.notes, q) ||
        matchesSearch(a.id, q)
      );
    });
  }

  get totalItems(): number {
    return this.filteredAdvances.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / this.pageSize));
  }

  get pagedAdvances(): AdvanceRecord[] {
    const safePage = Math.min(Math.max(1, this.currentPage), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredAdvances.slice(start, start + this.pageSize);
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

  setStatusFilter(filter: AdvanceStatusFilter): void {
    this.clearHighlightNow();
    this.statusFilter = filter;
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

  getLinkedTransaction(txId?: string): BankTransactionRecord | undefined {
    if (!txId) return undefined;
    return this.transactions.find((t) => t.id === txId);
  }

  getOperationLabelKey(adv: AdvanceRecord): string {
    if (adv.operationType === 'RETURN') return 'FINANCES.ADVANCES.OP_RETURN';
    if (adv.operationType === 'TOP_UP') return 'FINANCES.ADVANCES.OP_TOP_UP';
    return 'FINANCES.ADVANCES.OP_ZERO';
  }

  jumpToDocument(docId: string, event?: Event): void {
    if (event) event.stopPropagation();
    this.navService.jumpToDocument(docId, this.stateService.activeYear);
  }

  jumpToTransaction(txId: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!txId) return;
    this.navService.jumpToTransaction(txId, this.stateService.activeYear);
  }

  async addAdvance(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openAdvanceModal();
  }

  async editAdvance(adv: AdvanceRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    this.clearHighlightNow();
    await this.openAdvanceModal(adv);
  }

  private async openAdvanceModal(advance?: AdvanceRecord): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: AdvanceEditModalComponent,
      componentProps: {
        advance,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        transactions: this.transactions,
        existingAdvances: this.advances
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedAdvance) {
      await this.loadAdvances(this.stateService.activeYear);
    }
  }

  async deleteAdvance(adv: AdvanceRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.ADVANCES.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.ADVANCES.CONFIRM_DELETE_MSG', {
        num: adv.advanceNumber || adv.recipientName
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
              await this.financesService.deleteSubledgerItem('advances', adv.id);
              await this.loadAdvances(this.stateService.activeYear);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.ADVANCES.DELETE_SUCCESS'),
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
