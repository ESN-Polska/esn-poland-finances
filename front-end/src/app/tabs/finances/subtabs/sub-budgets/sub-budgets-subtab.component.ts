import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { MeetingRecord } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppPermission } from '@models/configurations.model';
import { SubBudgetEditModalComponent } from '../../modals/sub-budget-edit-modal/sub-budget-edit-modal.component';

@Component({
  selector: 'app-sub-budgets-subtab',
  templateUrl: './sub-budgets-subtab.component.html',
  styleUrls: ['./sub-budgets-subtab.component.scss']
})
export class SubBudgetsSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  meetings: MeetingRecord[] = [];
  loading: boolean = true;
  searchQuery: string = '';
  highlightedMeetingId: string | null = null;
  private pendingTargetId: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;

  private subs: Subscription[] = [];

  ngOnInit(): void {
    const snapTarget = this.route.snapshot.queryParams['targetId'] || this.route.snapshot.queryParams['code'];
    if (snapTarget) {
      this.pendingTargetId = snapTarget;
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'SUB_BUDGETS' && (target.targetId || target.code)) {
          this.pendingTargetId = target.targetId || target.code || null;
          if (this.pendingTargetId && !this.loading && this.meetings.length > 0) {
            this.resolveHighlightTarget(this.pendingTargetId);
          }
        }
      })
    );

    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.loadData(year);
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  private resolveHighlightTarget(targetId: string): void {
    const clean = (targetId || '').trim();
    const cleanLower = clean.toLowerCase();
    const match = this.meetings.find(
      (m) => m.id === clean || (cleanLower && (m.code || '').trim().toLowerCase() === cleanLower)
    );
    if (!match) return;
    if (this.searchQuery && !this.filteredMeetings.some((m) => m.id === match.id)) {
      this.searchQuery = '';
    }
    this.highlightedMeetingId = match.id;
    this.pendingTargetId = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedMeetingId = null;
      this.clearHighlightTimer = undefined;
    }, 4000);
    setTimeout(() => {
      const el = document.getElementById(`meeting-${match.id}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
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

  get canReorder(): boolean {
    return this.canEdit && !this.isArchived && !this.searchQuery.trim();
  }

  async loadData(year: number): Promise<void> {
    this.loading = true;
    try {
      this.meetings = await this.financesService.getMeetings(year);
      if (this.pendingTargetId) {
        this.resolveHighlightTarget(this.pendingTargetId);
      }
    } catch (err: any) {
      console.error('Failed to load sub-budgets data', err);
    } finally {
      this.loading = false;
    }
  }

  get filteredMeetings(): MeetingRecord[] {
    if (!this.searchQuery.trim()) return this.meetings;
    const q = normalizeSearchText(this.searchQuery.trim());
    return this.meetings.filter(
      (m) =>
        matchesSearch(m.code, q) ||
        matchesSearch(m.name, q) ||
        matchesSearch(m.city, q) ||
        matchesSearch(m.budgetCode, q) ||
        matchesSearch(m.revenueBudgetCode, q) ||
        matchesSearch(m.expenseBudgetCode, q) ||
        matchesSearch(m.notes, q)
    );
  }

  jumpToBudgetLine(code: string): void {
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async openAddSubBudgetModal(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const maxOrder = this.meetings.reduce(
      (max, m, idx) => Math.max(max, m.displayOrder !== undefined ? m.displayOrder : idx),
      -1
    );

    const modal = await this.modalCtrl.create({
      component: SubBudgetEditModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        nextDisplayOrder: maxOrder + 1
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedMeeting) {
      this.meetings.push(data.savedMeeting);
      await this.ensureOrderedMeetingsPersisted();
    }
  }

  async openEditSubBudgetModal(m: MeetingRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const modal = await this.modalCtrl.create({
      component: SubBudgetEditModalComponent,
      componentProps: {
        meeting: m,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedMeeting) {
      const idx = this.meetings.findIndex((item) => item.id === m.id);
      if (idx >= 0) {
        this.meetings[idx] = data.savedMeeting;
      }
      await this.ensureOrderedMeetingsPersisted();
    }
  }

  private async ensureOrderedMeetingsPersisted(): Promise<void> {
    const hasUnordered = this.meetings.some((item) => item.displayOrder === undefined);
    if (!hasUnordered) return;

    const toSave: MeetingRecord[] = [];
    this.meetings.forEach((item, idx) => {
      if (item.displayOrder !== idx) {
        item.displayOrder = idx;
        toSave.push(item);
      }
    });
    if (toSave.length > 0) {
      await Promise.all(toSave.map((item) => this.financesService.saveMeeting(item)));
    }
  }

  async onDropSubBudget(event: CdkDragDrop<MeetingRecord[]>): Promise<void> {
    if (!this.canReorder || event.previousIndex === event.currentIndex) return;

    const previousOrders = new Map<string, number | undefined>(
      this.meetings.map((m) => [m.id, m.displayOrder])
    );

    moveItemInArray(this.meetings, event.previousIndex, event.currentIndex);
    this.meetings.forEach((m, idx) => {
      m.displayOrder = idx;
    });

    const changed = this.meetings.filter((m) => previousOrders.get(m.id) !== m.displayOrder);
    if (changed.length === 0) return;

    try {
      await Promise.all(changed.map((m) => this.financesService.saveMeeting(m)));
    } catch (err: any) {
      console.error('Failed to persist sub-budgets order', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
      await this.loadData(this.stateService.activeYear);
    }
  }

  async toggleStatus(m: MeetingRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    m.status = m.status === 'SETTLED' ? 'OPEN' : 'SETTLED';
    try {
      await this.financesService.saveMeeting(m);
      await this.ensureOrderedMeetingsPersisted();
    } catch (err: any) {
      console.error('Failed to update sub-budget status', err);
    }
  }

  async deleteSubBudget(m: MeetingRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.DELETE_CONFIRM_TITLE'),
      message: this.translate.instant('FINANCES.MEETINGS.DELETE_CONFIRM_MSG'),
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
              await this.financesService.deleteSubledgerItem('meetings', m.id);
              this.meetings = this.meetings.filter((item) => item.id !== m.id);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.DELETE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              console.error('Failed to delete sub-budget', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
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
