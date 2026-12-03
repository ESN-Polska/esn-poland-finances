import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  MeetingFolderRecord,
  MeetingRecord,
  SubBudgetKind,
  SubBudgetLineItem,
  SubBudgetTermPeriod
} from '@models/subledgers.model';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { findCrossModuleCodeConflict, formatCodeConflictMessage } from '../../utils/code-uniqueness.util';
import { parseLocaleNumber } from '../../../../utils/number-utils';

export interface SubBudgetLineDraft {
  id: string;
  code: string;
  name: string;
  plannedAmountInput: string;
  expenseBudgetCode: string;
  notes: string;
}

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
  @Input() duplicateFrom?: MeetingRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() nextDisplayOrder?: number;
  @Input() defaultKind: SubBudgetKind = 'EVENT';
  @Input() folders: MeetingFolderRecord[] = [];
  @Input() defaultFolderId?: string;

  public isNew: boolean = true;
  public subBudgetKind: SubBudgetKind = 'EVENT';
  public name: string = '';
  public code: string = '';
  public folderId: string = '';
  public revenueBudgetCode: string = '';
  public expenseBudgetCode: string = '';
  public budgetUrl: string = '';
  public status: 'OPEN' | 'SETTLED' | 'PLANNED' | 'COMPLETED' = 'OPEN';
  public isActive: boolean = true;
  public termPeriod: SubBudgetTermPeriod = 'H1';
  public startDate: string = '';
  public endDate: string = '';
  public notes: string = '';
  public groupLines: SubBudgetLineDraft[] = [];
  public saving: boolean = false;

  ngOnInit(): void {
    const currentMonth = new Date().getMonth() + 1;
    const suggestedTerm: SubBudgetTermPeriod = currentMonth <= 6 ? 'H1' : 'H2';

    if (this.meeting) {
      this.isNew = false;
      this.subBudgetKind = this.meeting.subBudgetKind === 'GROUP' ? 'GROUP' : 'EVENT';
      this.name = this.meeting.name || '';
      this.code = this.meeting.code || '';
      this.folderId = this.meeting.folderId || '';
      const hasExplicit = Boolean(this.meeting.revenueBudgetCode || this.meeting.expenseBudgetCode);
      this.revenueBudgetCode = this.subBudgetKind === 'GROUP' ? '' : (this.meeting.revenueBudgetCode || '');
      this.expenseBudgetCode = hasExplicit
        ? (this.meeting.expenseBudgetCode || '')
        : (this.meeting.budgetCode || '');
      this.budgetUrl = this.meeting.budgetUrl || '';
      this.status = this.meeting.status || 'OPEN';
      this.isActive = this.meeting.isActive !== false;
      this.termPeriod = this.meeting.termPeriod || suggestedTerm;
      this.startDate = this.meeting.startDate || '';
      this.endDate = this.meeting.endDate || '';
      this.notes = this.meeting.notes || '';
      this.groupLines = (this.meeting.lines || []).map((ln) => ({
        id: ln.id,
        code: ln.code || '',
        name: ln.name || '',
        plannedAmountInput: this.formatNumberInput(Number(ln.plannedAmount) || 0),
        expenseBudgetCode: ln.expenseBudgetCode || '',
        notes: ln.notes || ''
      }));
      if (this.subBudgetKind === 'GROUP' && this.groupLines.length === 0) {
        this.addGroupLine();
      }
    } else if (this.duplicateFrom) {
      const src = this.duplicateFrom;
      this.isNew = true;
      this.subBudgetKind = src.subBudgetKind === 'GROUP' ? 'GROUP' : 'EVENT';
      this.name = src.name || '';
      this.code = src.code || '';
      this.folderId = src.folderId || '';
      const hasExplicit = Boolean(src.revenueBudgetCode || src.expenseBudgetCode);
      this.revenueBudgetCode = this.subBudgetKind === 'GROUP' ? '' : (src.revenueBudgetCode || '');
      this.expenseBudgetCode = hasExplicit ? (src.expenseBudgetCode || '') : (src.budgetCode || '');
      this.budgetUrl = this.subBudgetKind === 'GROUP' ? '' : (src.budgetUrl || '');
      this.notes = this.subBudgetKind === 'GROUP' ? '' : (src.notes || '');
      this.status = 'OPEN';
      this.isActive = true;
      this.termPeriod = src.termPeriod || suggestedTerm;
      this.startDate = src.startDate || '';
      this.endDate = src.endDate || '';
      this.groupLines = (src.lines || []).map((ln) => ({
        id: this.createLineId(),
        code: ln.code || '',
        name: ln.name || '',
        plannedAmountInput: this.formatNumberInput(Number(ln.plannedAmount) || 0),
        expenseBudgetCode: ln.expenseBudgetCode || '',
        notes: ln.notes || ''
      }));
      if (this.subBudgetKind === 'GROUP' && this.groupLines.length === 0) {
        this.addGroupLine();
      }
    } else {
      this.isNew = true;
      this.subBudgetKind = this.defaultKind || 'EVENT';
      this.folderId = this.defaultFolderId || '';
      this.termPeriod = suggestedTerm;
      this.isActive = true;
      if (this.subBudgetKind === 'GROUP') {
        this.addGroupLine();
      }
    }
  }

  private createLineId(): string {
    return `sbl_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  }

  public get availableFolders(): MeetingFolderRecord[] {
    return (this.folders || []).filter((f) => (f.folderKind || 'EVENT') === this.subBudgetKind);
  }

  public addGroupLine(): void {
    if (!this.canEdit) return;
    this.groupLines.push({
      id: this.createLineId(),
      code: '',
      name: '',
      plannedAmountInput: '0,00',
      expenseBudgetCode: '',
      notes: ''
    });
  }

  public removeGroupLine(index: number): void {
    if (!this.canEdit) return;
    this.groupLines.splice(index, 1);
  }

  public moveGroupLine(index: number, delta: -1 | 1): void {
    if (!this.canEdit) return;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= this.groupLines.length) return;
    const [moved] = this.groupLines.splice(index, 1);
    this.groupLines.splice(nextIdx, 0, moved);
  }

  public get totalGroupPlannedAmount(): number {
    let sum = 0;
    for (const ln of this.groupLines) {
      const val = parseLocaleNumber(ln.plannedAmountInput);
      if (typeof val === 'number' && !isNaN(val) && val > 0) {
        sum += val;
      }
    }
    return Math.round(sum * 100) / 100;
  }

  private formatNumberInput(val: number): string {
    return (Number(val) || 0).toFixed(2).replace('.', ',');
  }

  public async save(): Promise<void> {
    if (!this.canEdit || this.saving) return;

    const trimmedName = (this.name || '').trim();
    const trimmedExp = (this.expenseBudgetCode || '').trim();

    if (!trimmedName) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_NAME');
      return;
    }

    if (this.subBudgetKind === 'GROUP') {
      if (this.groupLines.length === 0) {
        await this.showWarning('FINANCES.MEETINGS.VALIDATION_LINES_REQUIRED');
        return;
      }

      const seenLineCodes = new Set<string>();
      const builtLines: SubBudgetLineItem[] = [];

      for (let idx = 0; idx < this.groupLines.length; idx++) {
        const draft = this.groupLines[idx];
        const lnCode = (draft.code || '').trim();
        const lnName = (draft.name || '').trim();
        const lnPlanRaw = parseLocaleNumber(draft.plannedAmountInput);
        const lnPlan = lnPlanRaw === null || isNaN(lnPlanRaw) ? NaN : Math.round(lnPlanRaw * 100) / 100;

        if (!lnCode) {
          await this.showWarning('FINANCES.MEETINGS.VALIDATION_LINE_CODE');
          return;
        }
        const lnLower = lnCode.toLowerCase();
        if (seenLineCodes.has(lnLower)) {
          await this.showWarningText(
            this.translate.instant('FINANCES.MEETINGS.VALIDATION_DUPLICATE_LINE_CODE', { code: lnCode })
          );
          return;
        }
        seenLineCodes.add(lnLower);

        if (!lnName) {
          await this.showWarningText(
            this.translate.instant('FINANCES.MEETINGS.VALIDATION_LINE_NAME', { code: lnCode })
          );
          return;
        }
        if (isNaN(lnPlan) || lnPlan < 0) {
          await this.showWarningText(
            this.translate.instant('FINANCES.MEETINGS.VALIDATION_LINE_PLAN', { code: lnCode })
          );
          return;
        }

        const lnExpOverride = (draft.expenseBudgetCode || '').trim();
        builtLines.push({
          id: draft.id || `sbl_${idx}_${Date.now()}`,
          code: lnCode,
          name: lnName,
          plannedAmount: lnPlan,
          expenseBudgetCode: lnExpOverride || undefined,
          notes: (draft.notes || '').trim() || undefined,
          displayOrder: idx
        });
      }

      if (!trimmedExp && builtLines.some((l) => !l.expenseBudgetCode)) {
        await this.showWarning('FINANCES.MEETINGS.VALIDATION_GROUP_EXPENSE_CODE');
        return;
      }

      await this.persistGroupSubBudget(trimmedName, trimmedExp, builtLines);
      return;
    }

    // EVENT sub-budget
    const trimmedCode = (this.code || '').trim();
    const trimmedRev = (this.revenueBudgetCode || '').trim();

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
        await this.showWarningText(formatCodeConflictMessage(this.translate, conflict), 3800);
        return;
      }

      const payload = new MeetingRecord({
        ...(this.meeting || {}),
        year: targetYear,
        subBudgetKind: 'EVENT',
        folderId: (this.folderId || '').trim() || undefined,
        name: trimmedName,
        code: trimmedCode,
        revenueBudgetCode: trimmedRev,
        expenseBudgetCode: trimmedExp,
        budgetCode: trimmedExp || trimmedRev,
        isActive: this.isActive,
        lines: [],
        budgetUrl: (this.budgetUrl || '').trim(),
        status: this.status,
        displayOrder: this.isNew ? this.nextDisplayOrder : this.meeting?.displayOrder,
        meetingType: this.meeting?.meetingType || 'STATUTORY',
        notes: (this.notes || '').trim()
      });

      const saved = await this.financesService.saveMeeting(payload);
      await this.presentSaveSuccessAndClose(saved);
    } catch (err: any) {
      console.error('Failed to save sub-budget', err);
      await this.presentSaveError(err);
    } finally {
      this.saving = false;
      await loading.dismiss();
    }
  }

  private async persistGroupSubBudget(
    trimmedName: string,
    trimmedExp: string,
    builtLines: SubBudgetLineItem[]
  ): Promise<void> {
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

      for (const ln of builtLines) {
        const conflict = findCrossModuleCodeConflict({
          code: ln.code,
          budget,
          sections,
          meetings,
          isEn: this.app.currentLanguage === 'en',
          excludeMeetingId: this.meeting?.id
        });
        if (conflict) {
          await this.showWarningText(formatCodeConflictMessage(this.translate, conflict), 4000);
          return;
        }
      }

      const payload = new MeetingRecord({
        ...(this.meeting || {}),
        year: targetYear,
        subBudgetKind: 'GROUP',
        folderId: (this.folderId || '').trim() || undefined,
        code: '',
        name: trimmedName,
        revenueBudgetCode: '',
        expenseBudgetCode: trimmedExp,
        budgetCode: trimmedExp,
        isActive: this.isActive,
        termPeriod: this.termPeriod,
        ownerName: undefined,
        startDate: this.termPeriod === 'CUSTOM' ? (this.startDate || '').trim() : '',
        endDate: this.termPeriod === 'CUSTOM' ? (this.endDate || '').trim() : '',
        lines: builtLines,
        plannedAmount: builtLines.reduce((s, l) => s + l.plannedAmount, 0),
        totalRevenue: 0,
        budgetUrl: '',
        status: this.isActive ? 'OPEN' : 'SETTLED',
        displayOrder: this.isNew ? this.nextDisplayOrder : this.meeting?.displayOrder,
        meetingType: 'FUNCTIONAL',
        notes: ''
      });

      const saved = await this.financesService.saveMeeting(payload);
      await this.presentSaveSuccessAndClose(saved);
    } catch (err: any) {
      console.error('Failed to save group sub-budget', err);
      await this.presentSaveError(err);
    } finally {
      this.saving = false;
      await loading.dismiss();
    }
  }

  private async presentSaveSuccessAndClose(saved: MeetingRecord): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('FINANCES.MEETINGS.SAVE_SUCCESS'),
      duration: 2500,
      color: 'success'
    });
    await toast.present();
    await this.modalCtrl.dismiss({ savedMeeting: saved }, 'saved');
  }

  private async presentSaveError(err: any): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
      duration: 4000,
      color: 'danger'
    });
    await toast.present();
  }

  private async showWarning(key: string): Promise<void> {
    await this.showWarningText(this.translate.instant(key));
  }

  private async showWarningText(message: string, duration: number = 3000): Promise<void> {
    const toast = await this.toastCtrl.create({
      message,
      duration,
      color: 'warning'
    });
    await toast.present();
  }

  public dismiss(): void {
    this.modalCtrl.dismiss();
  }
}
