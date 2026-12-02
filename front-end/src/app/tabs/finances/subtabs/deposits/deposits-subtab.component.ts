import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ModalController, ToastController, AlertController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import {
  getTermDepositOriginYear,
  isTermDepositVisibleInYear,
  TermDeposit
} from '@models/subledgers.model';
import { AppPermission } from '@models/configurations.model';
import { DepositEditModalComponent } from '../../modals/deposit-edit-modal/deposit-edit-modal.component';

@Component({
  selector: 'app-deposits-subtab',
  templateUrl: './deposits-subtab.component.html',
  styleUrls: ['./deposits-subtab.component.scss']
})
export class DepositsSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private translate = inject(TranslateService);

  deposits: TermDeposit[] = [];
  loading: boolean = true;

  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.loadDeposits(year);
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

  async loadDeposits(year: number): Promise<void> {
    this.loading = true;
    try {
      const rows = await this.financesService.getDeposits(year);
      this.deposits = this.sortDeposits(rows);
    } catch (err: any) {
      console.error('Failed to load deposits', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DEPOSITS.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.loading = false;
    }
  }

  private sortDeposits(list: TermDeposit[]): TermDeposit[] {
    return [...list].sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));
  }

  get totalPrincipal(): number {
    return this.deposits
      .filter((d) => !d.status || d.status === 'ACTIVE')
      .reduce((sum, d) => sum + (d.principalAmount || 0), 0);
  }

  get totalInterest(): number {
    return this.deposits.reduce((sum, d) => sum + (d.accruedInterest || 0), 0);
  }

  getOriginYear(d: TermDeposit): number {
    return getTermDepositOriginYear(d);
  }

  isCarriedFromPreviousYear(d: TermDeposit): boolean {
    return this.getOriginYear(d) < this.stateService.activeYear;
  }

  getStatusLabelKey(status: TermDeposit['status'] | string | undefined): string {
    switch (status) {
      case 'ACTIVE':
        return 'FINANCES.DEPOSITS.STATUS_ACTIVE';
      case 'CLOSED':
        return 'FINANCES.DEPOSITS.STATUS_CLOSED';
      case 'BROKEN':
        return 'FINANCES.DEPOSITS.STATUS_BROKEN';
      case 'MATURED':
      default:
        return 'FINANCES.DEPOSITS.STATUS_COMPLETED';
    }
  }

  isPeriodicDeposit(d: TermDeposit): boolean {
    return d.capitalizationIntervalUnit !== 'AT_MATURITY' || (d.capitalizations?.length || 0) > 0;
  }

  getRateDisplay(d: TermDeposit): string {
    const isPl = (this.app.currentLanguage || 'pl').toLowerCase().startsWith('pl');
    const fmt = (n: number) => {
      const str = (Number(n) || 0).toFixed(2);
      return isPl ? `${str.replace('.', ',')}%` : `${str}%`;
    };

    if (d.capitalizations?.length > 0) {
      const rates = Array.from(
        new Set(
          d.capitalizations
            .map((c) => Number(c.ratePct))
            .filter((r) => Number.isFinite(r))
        )
      );
      if (rates.length === 1) return fmt(rates[0]);
      if (rates.length > 1) {
        const min = Math.min(...rates);
        const max = Math.max(...rates);
        return `${fmt(min)}–${fmt(max)}`;
      }
    }
    return fmt(d.interestRate || 0);
  }

  getCapitalizationLabel(d: TermDeposit): string {
    const unit = d.capitalizationIntervalUnit;
    const count = Math.max(1, Math.round(Number(d.capitalizationIntervalValue) || 1));

    const unitKeys: Record<string, { one: string; many: string }> = {
      DAYS: { one: 'FINANCES.DEPOSITS.INTERVAL_DAILY', many: 'FINANCES.DEPOSITS.INTERVAL_DAYS' },
      WEEKS: { one: 'FINANCES.DEPOSITS.INTERVAL_WEEKLY', many: 'FINANCES.DEPOSITS.INTERVAL_WEEKS' },
      MONTHS: { one: 'FINANCES.DEPOSITS.INTERVAL_MONTHLY', many: 'FINANCES.DEPOSITS.INTERVAL_MONTHS' },
      YEARS: { one: 'FINANCES.DEPOSITS.INTERVAL_YEARLY', many: 'FINANCES.DEPOSITS.INTERVAL_YEARS' }
    };

    const entry = unitKeys[unit];
    if (!entry) {
      return this.translate.instant('FINANCES.DEPOSITS.INTERVAL_MONTHS', { count: 3 });
    }
    return count === 1
      ? this.translate.instant(entry.one)
      : this.translate.instant(entry.many, { count });
  }

  getSettledPeriodsCount(d: TermDeposit): number {
    return (d.capitalizations || []).filter((c) => c.isSettled !== false).length;
  }

  async addDeposit(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    await this.openDepositModal();
  }

  async editDeposit(d: TermDeposit, ev?: Event): Promise<void> {
    if (ev) ev.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    await this.openDepositModal(d);
  }

  private async openDepositModal(deposit?: TermDeposit): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: DepositEditModalComponent,
      componentProps: {
        deposit,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });

    await modal.present();
    const { data, role } = await modal.onDidDismiss();
    if (role === 'saved' && data?.savedDeposit) {
      const saved: TermDeposit = data.savedDeposit;
      const visibleNow = isTermDepositVisibleInYear(saved, this.stateService.activeYear);
      const without = this.deposits.filter((x) => x.id !== saved.id);
      this.deposits = visibleNow ? this.sortDeposits([...without, saved]) : without;
    }
  }

  async deleteDeposit(d: TermDeposit, ev?: Event): Promise<void> {
    if (ev) ev.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.DEPOSITS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.DEPOSITS.CONFIRM_DELETE_MSG', {
        name: d.name
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            try {
              await this.financesService.deleteSubledgerItem('deposits', d.id);
              this.deposits = this.deposits.filter((x) => x.id !== d.id);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.DEPOSITS.DELETE_SUCCESS'),
                duration: 2000,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              console.error('Failed to delete deposit', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
                duration: 3000,
                color: 'danger'
              });
              await toast.present();
            }
          }
        }
      ]
    });
    await alert.present();
  }
}
