import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { MeetingRecord } from '@models/subledgers.model';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { findCrossModuleCodeConflict, formatCodeConflictMessage } from '../../utils/code-uniqueness.util';

@Component({
  selector: 'app-sub-budget-edit-modal',
  templateUrl: './sub-budget-edit-modal.component.html',
  styleUrls: ['./sub-budget-edit-modal.component.scss']
})
export class SubBudgetEditModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() meeting?: MeetingRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() nextDisplayOrder?: number;

  public isNew: boolean = true;
  public name: string = '';
  public code: string = '';
  public revenueBudgetCode: string = '';
  public expenseBudgetCode: string = '';
  public budgetUrl: string = '';
  public status: 'OPEN' | 'SETTLED' | 'PLANNED' | 'COMPLETED' = 'OPEN';
  public notes: string = '';
  public saving: boolean = false;

  ngOnInit(): void {
    if (this.meeting) {
      this.isNew = false;
      this.name = this.meeting.name || '';
      this.code = this.meeting.code || '';
      const hasExplicit = Boolean(this.meeting.revenueBudgetCode || this.meeting.expenseBudgetCode);
      this.revenueBudgetCode = this.meeting.revenueBudgetCode || '';
      this.expenseBudgetCode = hasExplicit
        ? (this.meeting.expenseBudgetCode || '')
        : (this.meeting.budgetCode || '');
      this.budgetUrl = this.meeting.budgetUrl || '';
      this.status = this.meeting.status || 'OPEN';
      this.notes = this.meeting.notes || '';
    } else {
      this.isNew = true;
    }
  }

  public async save(): Promise<void> {
    if (!this.canEdit || this.saving) return;

    const trimmedName = (this.name || '').trim();
    const trimmedCode = (this.code || '').trim();
    const trimmedRev = (this.revenueBudgetCode || '').trim();
    const trimmedExp = (this.expenseBudgetCode || '').trim();

    if (!trimmedName) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_NAME');
      return;
    }
    if (!trimmedCode) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_CODE');
      return;
    }
    if (!trimmedRev && !trimmedExp) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_BUDGET_CODE');
      return;
    }

    this.saving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const targetYear = this.meeting?.year || this.year;
      const [budget, sections, meetings] = await Promise.all([
        this.financesService.getBudget(targetYear).catch(() => null),
        this.financesService.getSections(targetYear).catch(() => []),
        this.financesService.getMeetings(targetYear).catch(() => [])
      ]);
      const conflict = findCrossModuleCodeConflict({
        code: trimmedCode,
        budget,
        sections,
        meetings,
        isEn: this.app.currentLanguage === 'en',
        excludeMeetingId: this.meeting?.id
      });
      if (conflict) {
        const toast = await this.toastCtrl.create({
          message: formatCodeConflictMessage(this.translate, conflict),
          duration: 3800,
          color: 'warning'
        });
        await toast.present();
        return;
      }

      const payload = new MeetingRecord({
        ...(this.meeting || {}),
        year: this.meeting?.year || this.year,
        name: trimmedName,
        code: trimmedCode,
        revenueBudgetCode: trimmedRev,
        expenseBudgetCode: trimmedExp,
        budgetCode: trimmedExp || trimmedRev,
        totalRevenue: this.meeting?.totalRevenue ?? 0,
        totalCost: this.meeting?.totalCost ?? 0,
        actualResult: this.meeting?.actualResult ?? 0,
        budgetUrl: (this.budgetUrl || '').trim(),
        status: this.status,
        displayOrder: this.isNew ? this.nextDisplayOrder : this.meeting?.displayOrder,
        meetingType: this.meeting?.meetingType || 'STATUTORY',
        notes: (this.notes || '').trim()
      });

      const saved = await this.financesService.saveMeeting(payload);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MEETINGS.SAVE_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ savedMeeting: saved }, 'saved');
    } catch (err: any) {
      console.error('Failed to save sub-budget', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.saving = false;
      await loading.dismiss();
    }
  }

  private async showWarning(key: string): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(key),
      duration: 2800,
      color: 'warning'
    });
    await toast.present();
  }

  public dismiss(): void {
    this.modalCtrl.dismiss();
  }
}
