import { Component, Input, OnInit, inject } from '@angular/core';
import { LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AppPermission } from '@models/configurations.model';
import { MeetingFolderRecord, SubBudgetKind } from '@models/subledgers.model';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';

@Component({
  selector: 'app-sub-budget-folder-modal',
  templateUrl: './sub-budget-folder-modal.component.html',
  styleUrls: ['./sub-budget-folder-modal.component.scss']
})
export class SubBudgetFolderModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private translate = inject(TranslateService);
  private app = inject(AppService);

  @Input() folder?: MeetingFolderRecord;
  @Input() folderKind: SubBudgetKind = 'EVENT';
  @Input() year: number = new Date().getFullYear();
  @Input() nextDisplayOrder?: number;

  public isNew: boolean = true;
  public namePl: string = '';
  public nameEn: string = '';
  public description: string = '';
  public saving: boolean = false;

  ngOnInit(): void {
    if (this.folder) {
      this.isNew = false;
      this.namePl = this.folder.namePl || '';
      this.nameEn = this.folder.nameEn || '';
      if (!this.namePl && !this.nameEn && this.folder.name) {
        if (this.app.currentLanguage === 'en') {
          this.nameEn = this.folder.name;
        } else {
          this.namePl = this.folder.name;
        }
      }
      this.description = this.folder.description || '';
    }
  }

  public close(): void {
    this.modalCtrl.dismiss();
  }

  public async save(): Promise<void> {
    if (this.saving) return;
    const user = this.app.currentUser;
    const canEdit = Boolean(
      user &&
        !user.isAuditorOnly &&
        (user.isAdministrator ||
          user.isManager ||
          user.hasPermission(AppPermission.FINANCES.PARENT) ||
          user.hasPermission(AppPermission.FINANCES.MANAGE))
    );
    if (!canEdit) return;
    const trimmedPl = (this.namePl || '').trim();
    const trimmedEn = (this.nameEn || '').trim();

    if (!trimmedPl && !trimmedEn) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MEETINGS.FOLDER_NAME_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    this.saving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const payload = new MeetingFolderRecord({
        ...(this.folder || {}),
        year: this.folder?.year || this.year,
        folderKind: this.folder?.folderKind || this.folderKind,
        name: trimmedPl || trimmedEn,
        namePl: trimmedPl || undefined,
        nameEn: trimmedEn || undefined,
        description: (this.description || '').trim(),
        displayOrder: this.isNew ? this.nextDisplayOrder : this.folder?.displayOrder
      });
      const saved = await this.financesService.saveMeetingFolder(payload);
      await this.modalCtrl.dismiss({ folder: saved, isNew: this.isNew }, 'saved');
    } catch (err: any) {
      console.error('Failed to save folder', err);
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
}
