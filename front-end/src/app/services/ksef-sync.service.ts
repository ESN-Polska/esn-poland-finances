import { Injectable, inject } from '@angular/core';
import { ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { KsefSyncRunSummary } from '@models/subledgers.model';
import { FinancesService } from './finances.service';

@Injectable({ providedIn: 'root' })
export class KsefSyncService {
  private financesService = inject(FinancesService);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  private readonly isSyncingSubject = new BehaviorSubject<boolean>(false);
  public readonly isSyncing$ = this.isSyncingSubject.asObservable();

  private readonly syncCompletedSubject = new Subject<KsefSyncRunSummary | null>();
  public readonly syncCompleted$ = this.syncCompletedSubject.asObservable();

  private activeSyncPromise: Promise<KsefSyncRunSummary | null> | null = null;
  private activeToast: HTMLIonToastElement | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;

  public get isSyncing(): boolean {
    return this.isSyncingSubject.value;
  }

  public async syncNow(options?: {
    fromDate?: string;
    toDate?: string;
    subjectTypes?: ('Subject1' | 'Subject2' | 'Subject3')[];
  }): Promise<KsefSyncRunSummary | null> {
    if (this.activeSyncPromise) {
      return this.activeSyncPromise;
    }

    this.activeSyncPromise = this.executeSync(options).finally(() => {
      this.activeSyncPromise = null;
    });
    return this.activeSyncPromise;
  }

  private async executeSync(options?: {
    fromDate?: string;
    toDate?: string;
    subjectTypes?: ('Subject1' | 'Subject2' | 'Subject3')[];
  }): Promise<KsefSyncRunSummary | null> {
    this.isSyncingSubject.next(true);
    const startedAt = Date.now();
    await this.showPersistentProgressToast(0);

    this.elapsedTimer = setInterval(() => {
      if (this.activeToast) {
        const elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
        this.activeToast.message = this.translate.instant('FINANCES.DOCUMENTS.KSEF_SYNCING_PROGRESS', {
          seconds: elapsedSec
        });
      }
    }, 1000);

    try {
      const res = await this.financesService.triggerKsefSync(options);
      const summary: KsefSyncRunSummary | null = res?.summary || null;

      await this.dismissActiveToast();
      this.syncCompletedSubject.next(summary);

      const isPartial = summary?.status === 'PARTIAL';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          isPartial ? 'FINANCES.DOCUMENTS.KSEF_SYNC_PARTIAL' : 'FINANCES.DOCUMENTS.KSEF_SYNC_SUCCESS',
          {
            created: summary?.createdCount ?? 0,
            updated: summary?.updatedCount ?? 0,
            skipped: summary?.skippedCount ?? 0,
            seconds: summary?.retryAfterSeconds ?? 60
          }
        ),
        duration: isPartial ? 8000 : 4500,
        position: 'bottom',
        color: isPartial ? 'warning' : 'success',
        icon: isPartial ? 'time-outline' : 'checkmark-circle-outline',
        buttons: [{ text: this.translate.instant('COMMON.CLOSE'), role: 'cancel' }]
      });
      await toast.present();

      return summary;
    } catch (err: any) {
      await this.dismissActiveToast();
      this.syncCompletedSubject.next(null);

      const errMsg =
        err?.error?.message ||
        err?.message ||
        this.translate.instant('FINANCES.DOCUMENTS.KSEF_SYNC_ERROR');

      const toast = await this.toastCtrl.create({
        message: errMsg,
        duration: 6000,
        position: 'bottom',
        color: 'danger',
        icon: 'alert-circle-outline',
        buttons: [{ text: this.translate.instant('COMMON.CLOSE'), role: 'cancel' }]
      });
      await toast.present();
      return null;
    } finally {
      if (this.elapsedTimer) {
        clearInterval(this.elapsedTimer);
        this.elapsedTimer = null;
      }
      this.isSyncingSubject.next(false);
    }
  }

  private async showPersistentProgressToast(elapsedSec: number): Promise<void> {
    await this.dismissActiveToast();
    this.activeToast = await this.toastCtrl.create({
      message: this.translate.instant('FINANCES.DOCUMENTS.KSEF_SYNCING_PROGRESS', {
        seconds: elapsedSec
      }),
      duration: 0,
      position: 'bottom',
      color: 'primary',
      icon: 'sync-outline',
      buttons: [
        {
          text: this.translate.instant('COMMON.HIDE'),
          role: 'cancel'
        }
      ]
    });
    this.activeToast.onDidDismiss().then(() => {
      if (this.activeToast && !this.isSyncingSubject.value) {
        this.activeToast = null;
      }
    });
    await this.activeToast.present();
  }

  private async dismissActiveToast(): Promise<void> {
    const toast = this.activeToast;
    this.activeToast = null;
    if (toast) {
      await toast.dismiss().catch(() => {});
    }
  }
}
