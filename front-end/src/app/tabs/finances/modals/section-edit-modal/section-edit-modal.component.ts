import { Component, Input, OnInit, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { SectionSubAccount } from '@models/subledgers.model';
import { formatNip, isValidPolishNip, normalizeNip } from '@models/nip.util';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { findCrossModuleCodeConflict, formatCodeConflictMessage } from '../../utils/code-uniqueness.util';

@Component({
  selector: 'app-section-edit-modal',
  templateUrl: './section-edit-modal.component.html',
  styleUrls: ['./section-edit-modal.component.scss']
})
export class SectionEditModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private app = inject(AppService);
  private translate = inject(TranslateService);

  @Input() section?: SectionSubAccount;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;

  public isNew: boolean = true;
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
    if (this.section) {
      this.isNew = false;
      this.sectionCode = this.section.sectionCode || '';
      this.esnAccountsSectionCode = this.section.esnAccountsSectionCode || '';
      this.sectionName = this.section.sectionName || '';
      this.startingBalance = Number(this.section.startingBalance) || 0;
      this.sectionNips = [...(this.section.sectionNips || [])].slice(0, 1);
      this.universityName = this.section.universityName || '';
      this.universityNips = [...(this.section.universityNips || [])].slice(0, 1);
      this.notes = this.section.notes || '';
    } else {
      this.isNew = true;
    }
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
    if (!this.canEdit) return;
    if (!this.sectionCode.trim() || !this.sectionName.trim()) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.SECTIONS.VALIDATION_REQUIRED'),
        duration: 2800,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (!(await this.addSectionNip())) return;
    if (!(await this.addUniversityNip())) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const targetYear = this.section?.year || this.year;
      const [budget, sections, meetings] = await Promise.all([
        this.financesService.getBudget(targetYear).catch(() => null),
        this.financesService.getSections(targetYear).catch(() => []),
        this.financesService.getMeetings(targetYear).catch(() => [])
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
        return;
      }

      const payload = new SectionSubAccount({
        ...(this.section || {}),
        id: this.section?.id || `sec_${Date.now()}`,
        year: this.section?.year || this.year,
        sectionCode: this.sectionCode.trim(),
        esnAccountsSectionCode: this.esnAccountsSectionCode.trim().toUpperCase() || undefined,
        sectionName: this.sectionName.trim(),
        startingBalance: Number(this.startingBalance) || 0,
        sectionNips: this.sectionNips,
        universityName: this.universityName.trim(),
        universityNips: this.universityNips,
        notes: this.notes.trim(),
        isActive: this.section ? this.section.isActive : true
      });

      const saved = await this.financesService.saveSection(payload);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.SAVE_SUCCESS'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ savedSection: saved }, 'saved');
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
    }
  }

  public dismiss(): void {
    this.modalCtrl.dismiss();
  }
}
