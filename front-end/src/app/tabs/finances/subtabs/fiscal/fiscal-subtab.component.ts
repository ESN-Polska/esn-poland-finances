import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';
import { FiscalMonthlyReport, FiscalDailyReport } from '@models/fiscal-report.model';
import { DocumentAttachmentItem } from '@models/accounting-document.model';
import { AppPermission } from '@models/configurations.model';
import { FiscalDailyReportModalComponent } from '../../modals/fiscal-daily-report-modal/fiscal-daily-report-modal.component';

@Component({
  selector: 'app-fiscal-subtab',
  templateUrl: './fiscal-subtab.component.html',
  styleUrls: ['./fiscal-subtab.component.scss']
})
export class FiscalSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private mediaService = inject(MediaService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  reports: FiscalMonthlyReport[] = [];
  loading: boolean = true;
  selectedMonthReport: FiscalMonthlyReport | null = null;

  editingMonthlyNotes: boolean = false;
  monthlyNotesDraft: string = '';
  savingMonthlyNotes: boolean = false;

  private subs: Subscription[] = [];

  ngOnInit(): void {
    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.loadFiscalReports(year);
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

  async loadFiscalReports(year: number): Promise<void> {
    this.loading = true;
    const prevMonthNum = this.selectedMonthReport?.monthNumber;
    this.editingMonthlyNotes = false;
    try {
      const loaded = await this.financesService.getFiscalReports(year);
      loaded.sort((a, b) => a.monthNumber - b.monthNumber);
      this.reports = loaded;
      if (this.reports.length > 0) {
        const currentMonth = new Date().getMonth() + 1;
        const targetMonthNum = prevMonthNum ?? currentMonth;
        this.selectedMonthReport =
          this.reports.find((r) => r.monthNumber === targetMonthNum) ||
          this.reports.find((r) => r.monthNumber === currentMonth) ||
          this.reports[0];
      } else {
        this.selectedMonthReport = null;
      }
    } catch (err: any) {
      console.error('Failed to load fiscal reports', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.LOAD_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.loading = false;
    }
  }

  selectMonth(report: FiscalMonthlyReport): void {
    this.selectedMonthReport = report;
    this.editingMonthlyNotes = false;
  }

  private replaceSavedReport(saved: FiscalMonthlyReport): void {
    const idx = this.reports.findIndex(
      (r) => r.id === saved.id || r.monthNumber === saved.monthNumber
    );
    if (idx >= 0) {
      this.reports[idx] = saved;
    }
    this.selectedMonthReport = saved;
  }

  async addDailyReport(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const modal = await this.modalCtrl.create({
      component: FiscalDailyReportModalComponent,
      componentProps: {
        monthReport,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedReport) {
      this.replaceSavedReport(data.savedReport);
    }
  }

  async editDailyReport(
    monthReport: FiscalMonthlyReport,
    daily: FiscalDailyReport,
    index: number,
    event?: MouseEvent
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const modal = await this.modalCtrl.create({
      component: FiscalDailyReportModalComponent,
      componentProps: {
        monthReport,
        dailyReport: daily,
        dailyIndex: index,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedReport) {
      this.replaceSavedReport(data.savedReport);
    }
  }

  async deleteDailyReport(
    monthReport: FiscalMonthlyReport,
    daily: FiscalDailyReport,
    index: number,
    event?: MouseEvent
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const reportNo = daily.reportNumber || daily.dailyReportNumber || String(index + 1);
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.FISCAL.CONFIRM_DELETE_TITLE'),
      message: this.translate.instant('FINANCES.FISCAL.CONFIRM_DELETE_MSG', { num: reportNo }),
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
              const updated = new FiscalMonthlyReport(monthReport);
              const idx = updated.dailyReports.findIndex((r) => r.id === daily.id);
              if (idx >= 0) {
                updated.dailyReports.splice(idx, 1);
              } else if (index >= 0 && index < updated.dailyReports.length) {
                updated.dailyReports.splice(index, 1);
              }
              updated.recalculateMonthlyTotals();

              const saved = await this.financesService.saveFiscalReport(updated);
              this.replaceSavedReport(saved);

              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.FISCAL.DELETE_SUCCESS'),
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

  startEditingMonthlyNotes(monthReport: FiscalMonthlyReport): void {
    if (!this.canEdit || this.isArchived) return;
    this.monthlyNotesDraft = monthReport.notes || '';
    this.editingMonthlyNotes = true;
  }

  cancelEditingMonthlyNotes(): void {
    this.editingMonthlyNotes = false;
  }

  async saveMonthlyNotes(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived || this.savingMonthlyNotes) return;

    this.savingMonthlyNotes = true;
    try {
      const updated = new FiscalMonthlyReport(monthReport);
      updated.notes = (this.monthlyNotesDraft || '').trim();
      const saved = await this.financesService.saveFiscalReport(updated);
      this.replaceSavedReport(saved);
      this.editingMonthlyNotes = false;

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.NOTES_SAVED'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.savingMonthlyNotes = false;
    }
  }

  isAttachmentImage(att?: DocumentAttachmentItem): boolean {
    if (!att) return false;
    if (att.contentType?.toLowerCase().startsWith('image/')) return true;
    const name = (att.fileName || att.name || '').toLowerCase();
    return name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg');
  }

  formatFileSize(bytes?: number): string {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async uploadMonthlyAttachment(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived) return;

    const file = await this.triggerFileInput('.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg');
    if (!file) return;

    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const allowedExts = ['pdf', 'png', 'jpg', 'jpeg'];
    const allowedMimes = ['application/pdf', 'image/png', 'image/jpeg'];
    if (!allowedExts.includes(ext) && !allowedMimes.includes(file.type)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.INVALID_ATTACHMENT_TYPE'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const loader = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.UPLOADING')
    });
    await loader.present();

    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      const updated = new FiscalMonthlyReport(monthReport);
      updated.reportAttachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || (ext === 'pdf' ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext}`),
        s3Key: uploadRes.s3Key,
        url: uploadRes.url,
        uploadedAt: new Date().toISOString()
      };

      const saved = await this.financesService.saveFiscalReport(updated);
      this.replaceSavedReport(saved);

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.FISCAL.ATTACHMENT_UPLOAD_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      console.error('Failed to upload monthly fiscal report attachment', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('FINANCES.FISCAL.ATTACHMENT_UPLOAD_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      await loader.dismiss();
    }
  }

  async removeMonthlyAttachment(monthReport: FiscalMonthlyReport): Promise<void> {
    if (!this.canEdit || this.isArchived || !monthReport.reportAttachment) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.FISCAL.CONFIRM_REMOVE_ATTACHMENT_TITLE'),
      message: this.translate.instant('FINANCES.FISCAL.CONFIRM_REMOVE_ATTACHMENT_MSG', {
        month: monthReport.getMonthName(this.app.currentLanguage)
      }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loader = await this.loadingCtrl.create({
              message: this.translate.instant('COMMON.DELETING')
            });
            await loader.present();
            try {
              const updated = new FiscalMonthlyReport(monthReport);
              updated.reportAttachment = undefined;
              const saved = await this.financesService.saveFiscalReport(updated);
              this.replaceSavedReport(saved);

              const toast = await this.toastCtrl.create({
                message: this.translate.instant('FINANCES.FISCAL.ATTACHMENT_REMOVE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
                color: 'danger'
              });
              await toast.present();
            } finally {
              await loader.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  private triggerFileInput(accept: string): Promise<File | null> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.onchange = () => {
        const file = input.files?.[0] || null;
        resolve(file);
      };
      input.click();
    });
  }
}
