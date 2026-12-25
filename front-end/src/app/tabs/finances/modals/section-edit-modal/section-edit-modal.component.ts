import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { SectionSubAccount, getSectionOriginYear } from '@models/subledgers.model';
import { formatNip, isValidPolishNip, normalizeNip } from '@models/nip.util';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { findCrossModuleCodeConflict, formatCodeConflictMessage } from '../../utils/code-uniqueness.util';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-section-edit-modal',
  templateUrl: './section-edit-modal.component.html',
  styleUrls: ['./section-edit-modal.component.scss']
})
export class SectionEditModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() section?: SectionSubAccount;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevSection: boolean = false;
  @Input() hasNextSection: boolean = false;

  @Output() navigateSection = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedSection = new EventEmitter<SectionSubAccount>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  public isNew: boolean = true;
  public saving: boolean = false;
  private initialSnapshot: string = '';
  public sectionCode: string = '';
  public esnAccountsSectionCode: string = '';
  public sectionName: string = '';
  public startingBalance: number = 0;
  public sectionNips: string[] = [];
  public newSectionNipInput: string = '';
  public universityName: string = '';
  public universityNips: string[] = [];
  public newUniversityNipInput: string = '';
  public notes: string = '';

  ngOnInit(): void {
    this.initFromInputs();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['section'] && !changes['section'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    if (this.section) {
      this.isNew = false;
      this.sectionCode = this.section.sectionCode || '';
      this.esnAccountsSectionCode = this.section.esnAccountsSectionCode || '';
      this.sectionName = this.section.sectionName || '';
      this.startingBalance = Number(this.section.startingBalance) || 0;
      this.sectionNips = [...(this.section.sectionNips || [])].slice(0, 1);
      this.newSectionNipInput = '';
      this.universityName = this.section.universityName || '';
      this.universityNips = [...(this.section.universityNips || [])].slice(0, 1);
      this.newUniversityNipInput = '';
      this.notes = this.section.notes || '';
    } else {
      this.isNew = true;
      this.sectionCode = '';
      this.esnAccountsSectionCode = '';
      this.sectionName = '';
      this.startingBalance = 0;
      this.sectionNips = [];
      this.newSectionNipInput = '';
      this.universityName = '';
      this.universityNips = [];
      this.newUniversityNipInput = '';
      this.notes = '';
    }
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      sectionCode: (this.sectionCode || '').trim(),
      esnAccountsSectionCode: (this.esnAccountsSectionCode || '').trim(),
      sectionName: (this.sectionName || '').trim(),
      startingBalance: Number(this.startingBalance) || 0,
      sectionNips: [...(this.sectionNips || [])],
      newSectionNipInput: (this.newSectionNipInput || '').trim(),
      universityName: (this.universityName || '').trim(),
      universityNips: [...(this.universityNips || [])],
      newUniversityNipInput: (this.newUniversityNipInput || '').trim(),
      notes: (this.notes || '').trim()
    });
  }

  public get sectionOriginYear(): number {
    return this.section ? getSectionOriginYear(this.section) : this.year;
  }

  public get isLaterYearView(): boolean {
    return !this.isNew && this.year > this.sectionOriginYear;
  }

  public get isOriginYearClosed(): boolean {
    return !this.isNew && Boolean(this.app.configurations?.isYearClosed(this.sectionOriginYear));
  }

  public get isStartingBalanceEditable(): boolean {
    return this.canEdit && !this.isLaterYearView && !this.isOriginYearClosed;
  }

  public get isSectionCodeEditable(): boolean {
    return this.canEdit && !this.isOriginYearClosed;
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  public formatNipDisplay(nip: string): string {
    return formatNip(nip);
  }

  public async addSectionNip(): Promise<boolean> {
    const raw = this.newSectionNipInput.trim();
    if (!raw) return true;
    if (!isValidPolishNip(raw)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SECTIONS.INVALID_NIP'),
        duration: 2800,
        color: 'warning'
      });
      await toast.present();
      return false;
    }
    const normalized = normalizeNip(raw);
    if (normalized) {
      this.sectionNips = [normalized];
    }
    this.newSectionNipInput = '';
    return true;
  }

  public removeSectionNip(index: number): void {
    this.sectionNips.splice(index, 1);
  }

  public async addUniversityNip(): Promise<boolean> {
    const raw = this.newUniversityNipInput.trim();
    if (!raw) return true;
    if (!isValidPolishNip(raw)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SECTIONS.INVALID_NIP'),
        duration: 2800,
        color: 'warning'
      });
      await toast.present();
      return false;
    }
    const normalized = normalizeNip(raw);
    if (normalized) {
      this.universityNips = [normalized];
    }
    this.newUniversityNipInput = '';
    return true;
  }

  public removeUniversityNip(index: number): void {
    this.universityNips.splice(index, 1);
  }

  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;
    if (!this.sectionCode.trim() || !this.sectionName.trim()) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SECTIONS.VALIDATION_REQUIRED'),
        duration: 2800,
        color: 'warning'
      });
      await toast.present();
      return false;
    }

    if (!(await this.addSectionNip())) return false;
    if (!(await this.addUniversityNip())) return false;

    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const originYr = this.isNew ? this.year : this.sectionOriginYear;
      const conflictYear = this.year || originYr;
      const [budget, sections, meetings] = await Promise.all([
        this.financesService.getBudget(conflictYear, { skipExecution: true }).catch(() => null),
        this.financesService.getSections(conflictYear, { skipExecution: true }).catch(() => []),
        this.financesService.getMeetings(conflictYear, { skipExecution: true }).catch(() => [])
      ]);
      const conflict = findCrossModuleCodeConflict({
        code: this.sectionCode.trim(),
        budget,
        sections,
        meetings,
        isEn: this.app.currentLanguage === 'en',
        excludeSectionId: this.section?.id
      });
      if (conflict) {
        const toast = await this.toastCtrl.create({
          message: formatCodeConflictMessage(this.translate, conflict),
          duration: 3800,
          color: 'warning'
        });
        await toast.present();
        return false;
      }

      const payload = new SectionSubAccount({
        ...(this.section || {}),
        id: this.section?.id || `sec_${Date.now()}`,
        year: originYr,
        originYear: originYr,
        sectionCode: this.isSectionCodeEditable
          ? this.sectionCode.trim()
          : (this.section?.sectionCode || this.sectionCode.trim()),
        esnAccountsSectionCode: this.esnAccountsSectionCode.trim().toUpperCase() || undefined,
        sectionName: this.sectionName.trim(),
        startingBalance: this.isStartingBalanceEditable
          ? (Number(this.startingBalance) || 0)
          : (Number(this.section?.startingBalance) || 0),
        sectionNips: this.sectionNips,
        universityName: this.universityName.trim(),
        universityNips: this.universityNips,
        notes: this.notes.trim(),
        isActive: this.section ? this.section.isActive : true
      });

      const prevCode = (this.section?.sectionCode || (this.section as any)?.code || '').trim().toLowerCase();
      const nextCode = payload.sectionCode.trim().toLowerCase();
      const codeRenamed = Boolean(this.section?.id && prevCode && prevCode !== nextCode);
      const saved = await this.financesService.saveSection(payload, {
        codeRenamed,
        effectiveYear: this.year
      });
      this.section = saved;
      this.isNew = false;
      this.initialSnapshot = this.buildSnapshot();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.SAVE_SUCCESS'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
      if (this.embeddedMode) {
        this.savedSection.emit(saved);
      } else {
        await this.modalCtrl.dismiss({ savedSection: saved }, 'saved');
      }
      return true;
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.saving = false;
      if (loading) await loading.dismiss();
    }
  }

  public dismiss(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss();
    }
  }
}
