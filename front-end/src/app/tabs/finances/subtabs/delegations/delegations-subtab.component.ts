import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ToastController, AlertController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { DelegationRecord } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AppPermission } from '@models/configurations.model';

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
  private translate = inject(TranslateService);

  delegations: DelegationRecord[] = [];
  transactions: BankTransactionRecord[] = [];
  loading: boolean = true;
  searchQuery: string = '';
  highlightedDelegationId: string | null = null;

  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.loadDelegations(year);
      })
    );

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'DELEGATIONS' && target.targetId) {
          this.highlightedDelegationId = target.targetId;
          setTimeout(() => {
            const el = document.getElementById(`del-${target.targetId}`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 300);
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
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
      const [delegations, transactions] = await Promise.all([
        this.financesService.getDelegations(year),
        this.financesService.getTransactions(year).catch(() => [])
      ]);
      this.delegations = delegations;
      this.transactions = transactions;
    } catch (err: any) {
      console.error('Failed to load delegations', err);
    } finally {
      this.loading = false;
    }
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

  async linkTransaction(del: DelegationRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const candidates = this.transactions
      .filter((t) => t.amount < 0 || t.id === del.payoutTxId)
      .sort((a, b) => (b.bookingDate || '').localeCompare(a.bookingDate || ''));

    const inputs: any[] = [
      {
        type: 'radio',
        label: this.translate.instant('FINANCES.DELEGATIONS.UNLINK_TX'),
        value: '',
        checked: !del.payoutTxId
      },
      ...candidates.slice(0, 40).map((t) => ({
        type: 'radio',
        label: `${t.bookingDate} • ${t.partyName || t.transferTitle} (${Math.abs(t.amount).toFixed(2)} ${t.currency})`,
        value: t.id,
        checked: del.payoutTxId === t.id
      }))
    ];

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DELEGATIONS.LINK_TX_TITLE'),
      subHeader: `${del.attendeeName} (${(del.totalSettledAmount || del.requestedTotalAmount || 0).toFixed(2)} PLN)`,
      inputs,
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (selectedTxId: string) => {
            del.payoutTxId = selectedTxId || '';
            await this.financesService.saveDelegation(del);
            const toast = await this.toastCtrl.create({
              message: this.translate.instant('FINANCES.DELEGATIONS.TX_LINKED_SUCCESS'),
              duration: 2500,
              color: 'success'
            });
            await toast.present();
          }
        }
      ]
    });
    await alert.present();
  }

  get filteredDelegations(): DelegationRecord[] {
    if (!this.searchQuery.trim()) return this.delegations;
    const q = normalizeSearchText(this.searchQuery.trim());
    return this.delegations.filter(
      (d) =>
        matchesSearch(d.attendeeName, q) ||
        matchesSearch(d.destination, q) ||
        matchesSearch(d.purpose, q)
    );
  }

  async editSplit(del: DelegationRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DELEGATIONS.ALERT_SPLIT_TITLE', { name: del.attendeeName }),
      subHeader: this.translate.instant('FINANCES.DELEGATIONS.ALERT_SPLIT_SUBTITLE', { amount: del.totalAmount }),
      inputs: [
        {
          name: 'travelCost',
          type: 'number',
          placeholder: this.translate.instant('FINANCES.DELEGATIONS.TRAVEL_COST_PH'),
          value: del.travelCost || 0
        },
        {
          name: 'travelBudgetCode',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.DELEGATIONS.TRAVEL_CODE_PH'),
          value: del.travelBudgetCode || ''
        },
        {
          name: 'diemAmount',
          type: 'number',
          placeholder: this.translate.instant('FINANCES.DELEGATIONS.DIEM_COST_PH'),
          value: del.diemAmount || 0
        },
        {
          name: 'diemBudgetCode',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.DELEGATIONS.DIEM_CODE_PH'),
          value: del.diemBudgetCode || ''
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('FINANCES.DELEGATIONS.SAVE_SPLIT_BTN'),
          handler: async (data) => {
            del.travelCost = Number(data.travelCost) || 0;
            del.travelBudgetCode = data.travelBudgetCode?.trim();
            del.diemAmount = Number(data.diemAmount) || 0;
            del.diemBudgetCode = data.diemBudgetCode?.trim();
            del.isSplitAssigned = true;

            await this.financesService.saveDelegation(del);
            const toast = await this.toastCtrl.create({
              message: this.translate.instant('FINANCES.DELEGATIONS.SPLIT_SUCCESS'),
              duration: 2500,
              color: 'success'
            });
            await toast.present();
          }
        }
      ]
    });
    await alert.present();
  }
}
