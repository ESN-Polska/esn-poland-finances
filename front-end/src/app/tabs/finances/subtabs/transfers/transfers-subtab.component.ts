import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { InternalTransfer } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppPermission } from '@models/configurations.model';
import { TransferEditModalComponent } from '../../modals/transfer-edit-modal/transfer-edit-modal.component';

@Component({
  selector: 'app-transfers-subtab',
  templateUrl: './transfers-subtab.component.html',
  styleUrls: ['./transfers-subtab.component.scss']
})
export class TransfersSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  transfers: InternalTransfer[] = [];
  loading: boolean = true;

  searchQuery: string = '';
  dateFrom: string = '';
  dateTo: string = '';
  currentPage: number = 1;
  pageSize: number = 25;
  readonly pageSizeOptions: number[] = [25, 50, 100];

  private activeLoadedYear: number | null = null;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        const hadLoadedYear = this.activeLoadedYear !== null && this.activeLoadedYear !== year;
        this.activeLoadedYear = year;
        this.currentPage = 1;
        if (hadLoadedYear) {
          this.dateFrom = '';
          this.dateTo = '';
        }
        this.loadTransfers(year);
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

  get filteredTransfers(): InternalTransfer[] {
    const q = normalizeSearchText((this.searchQuery || '').trim());
    const from = (this.dateFrom || '').trim().substring(0, 10);
    const to = (this.dateTo || '').trim().substring(0, 10);

    return this.transfers.filter((t) => {
      const trDate = (t.date || '').substring(0, 10);
      if (from && (!trDate || trDate < from)) return false;
      if (to && (!trDate || trDate > to)) return false;
      if (!q) return true;
      return (
        matchesSearch(t.fromBudgetCode, q) ||
        matchesSearch(t.toBudgetCode, q) ||
        matchesSearch(t.justification, q) ||
        matchesSearch(t.date, q) ||
        matchesSearch(t.amount, q)
      );
    });
  }

  get totalItems(): number {
    return this.filteredTransfers.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / this.pageSize));
  }

  get pagedTransfers(): InternalTransfer[] {
    const safePage = Math.min(Math.max(1, this.currentPage), this.totalPages);
    const start = (safePage - 1) * this.pageSize;
    return this.filteredTransfers.slice(start, start + this.pageSize);
  }

  onSearchChange(): void {
    this.currentPage = 1;
  }

  clearSearch(): void {
    this.searchQuery = '';
    this.currentPage = 1;
  }

  onDateFilterChange(): void {
    this.currentPage = 1;
  }

  clearDateFilter(): void {
    this.dateFrom = '';
    this.dateTo = '';
    this.currentPage = 1;
  }

  onPageChange(page: number): void {
    this.currentPage = page;
  }

  onPageSizeChange(size: number): void {
    this.pageSize = size;
    this.currentPage = 1;
  }

  async loadTransfers(year: number): Promise<void> {
    this.loading = true;
    try {
      const list = await this.financesService.getTransfers(year);
      list.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      this.transfers = list;
      if (this.currentPage > this.totalPages) {
        this.currentPage = this.totalPages;
      }
    } catch (err: any) {
      console.error('Failed to load transfers', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.TRANSFERS.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.loading = false;
    }
  }

  async addTransfer(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const modal = await this.modalCtrl.create({
      component: TransferEditModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedTransfer) {
      await this.loadTransfers(this.stateService.activeYear);
    }
  }

  async editTransfer(t: InternalTransfer, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const modal = await this.modalCtrl.create({
      component: TransferEditModalComponent,
      componentProps: {
        transfer: t,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedTransfer) {
      await this.loadTransfers(this.stateService.activeYear);
    }
  }

  async deleteTransfer(t: InternalTransfer, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.TRANSFERS.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.TRANSFERS.CONFIRM_DELETE_MSG', {
        from: t.fromBudgetCode,
        to: t.toBudgetCode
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
              await this.financesService.deleteSubledgerItem('transfers', t.id);
              await this.loadTransfers(this.stateService.activeYear);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.TRANSFERS.DELETE_SUCCESS'),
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
