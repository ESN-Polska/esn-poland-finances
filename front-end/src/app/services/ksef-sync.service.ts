import { Injectable, inject } from '@angular/core';
import { ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { KsefModuleConfiguration } from '@models/configurations.model';
import { KsefSyncRunSummary, KsefSyncStateRecord } from '@models/subledgers.model';
import { FinancesService } from './finances.service';

@Injectable({ providedIn: 'root' })
export class KsefSyncService {
  private financesService = inject(FinancesService);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  private readonly isSyncingSubject = new BehaviorSubject<boolean>(false);
  public readonly isSyncing$ = this.isSyncingSubject.asObservable();

  private readonly ksefConfigSubject = new BehaviorSubject<KsefModuleConfiguration | null>(null);
  public readonly ksefConfig$ = this.ksefConfigSubject.asObservable();

  private readonly syncCompletedSubject = new Subject<KsefSyncRunSummary | null>();
  public readonly syncCompleted$ = this.syncCompletedSubject.asObservable();

  private activeSyncPromise: Promise<KsefSyncRunSummary | null> | null = null;
  private statusRefreshPromise: Promise<any> | null = null;
  private activeToast: HTMLIonToastElement | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private latestProgressDetail = '';

  public get isSyncing(): boolean {
    return this.isSyncingSubject.value;
  }

  public get ksefConfig(): KsefModuleConfiguration | null {
    return this.ksefConfigSubject.value;
  }

  public get isKsefEnabled(): boolean | null {
    return this.ksefConfigSubject.value ? Boolean(this.ksefConfigSubject.value.enabled) : null;
  }

  public setKsefConfig(cfg?: KsefModuleConfiguration | null): void {
    if (cfg) {
      this.ksefConfigSubject.next({ ...cfg });
    }
  }

  public async refreshStatus(): Promise<any> {
    if (this.statusRefreshPromise) {
      return this.statusRefreshPromise;
    }
    this.statusRefreshPromise = this.financesService
      .getKsefStatus()
      .then((res) => {
        if (res?.ksefConfig) {
          this.ksefConfigSubject.next(res.ksefConfig);
        }
        if (res?.syncState?.isRunning && !this.activeSyncPromise) {
          // Attach cross-tab progress toast to an already running background sync
          this.activeSyncPromise = this.trackRunningJob(
            res.syncState.activeRunId,
            res.syncState.progressMessage
          ).finally(() => {
            this.activeSyncPromise = null;
          });
        }
        return res;
      })
      .finally(() => {
        this.statusRefreshPromise = null;
      });
    return this.statusRefreshPromise;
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

  private formatProgressMessage(elapsedSec: number): string {
    const base = this.translate.instant('FINANCES.DOCUMENTS.KSEF_SYNCING_PROGRESS', {
      seconds: elapsedSec
    });
    return this.latestProgressDetail ? `${base} — ${this.latestProgressDetail}` : base;
  }

  private startElapsedTimer(startedAt: number): void {
    this.stopElapsedTimer();
    this.elapsedTimer = setInterval(() => {
      if (this.activeToast) {
        const elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
        this.activeToast.message = this.formatProgressMessage(elapsedSec);
      }
    }, 1000);
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async pollUntilComplete(targetRunId?: string): Promise<KsefSyncRunSummary | null> {
    const maxPolls = 160; // ~6.5 minutes at 2.5s interval
    for (let i = 0; i < maxPolls; i++) {
      await this.sleep(2500);
      let statusRes: { syncState?: KsefSyncStateRecord; ksefConfig?: KsefModuleConfiguration } | null = null;
      try {
        statusRes = await this.financesService.getKsefStatus();
      } catch {
        continue;
      }

      if (statusRes?.ksefConfig) {
        this.ksefConfigSubject.next(statusRes.ksefConfig);
      }

      const st = statusRes?.syncState;
      if (!st) continue;

      if (st.progressMessage) {
        this.latestProgressDetail = st.progressMessage;
      }

      const runs = Array.isArray(st.recentRuns) ? st.recentRuns : [];
      const matchedRun = targetRunId ? runs.find((r) => r?.runId === targetRunId) : undefined;

      if (!st.isRunning || (matchedRun && matchedRun.status !== 'RUNNING')) {
        const summary: KsefSyncRunSummary | null = matchedRun || runs[0] || null;
        if (summary?.status === 'ERROR' || st.lastStatus === 'ERROR') {
          throw new Error(
            summary?.error || st.lastError || this.translate.instant('FINANCES.DOCUMENTS.KSEF_SYNC_ERROR')
          );
        }
        return summary;
      }
    }

    throw new Error(this.translate.instant('FINANCES.DOCUMENTS.KSEF_SYNC_TIMEOUT'));
  }

  private async runWithProgressTracking(
    initialProgress: string,
    action: () => Promise<KsefSyncRunSummary | null>
  ): Promise<KsefSyncRunSummary | null> {
    this.isSyncingSubject.next(true);
    this.latestProgressDetail = initialProgress;
    const startedAt = Date.now();
    await this.showPersistentProgressToast(0);
    this.startElapsedTimer(startedAt);

    try {
      const summary = await action();
      await this.presentCompletionToast(summary);
      return summary;
    } catch (err: any) {
      await this.presentErrorToast(err);
      return null;
    } finally {
      this.stopElapsedTimer();
      this.latestProgressDetail = '';
      this.isSyncingSubject.next(false);
    }
  }

  private async trackRunningJob(targetRunId?: string, initialProgress?: string): Promise<KsefSyncRunSummary | null> {
    return this.runWithProgressTracking(initialProgress || '', () => this.pollUntilComplete(targetRunId));
  }

  private async executeSync(options?: {
    fromDate?: string;
    toDate?: string;
    subjectTypes?: ('Subject1' | 'Subject2' | 'Subject3')[];
  }): Promise<KsefSyncRunSummary | null> {
    return this.runWithProgressTracking('', async () => {
      const res = await this.financesService.triggerKsefSync(options);
      if (res?.syncState?.progressMessage) {
        this.latestProgressDetail = res.syncState.progressMessage;
      }

      return res?.summary
        ? res.summary
        : await this.pollUntilComplete(res?.runId || res?.syncState?.activeRunId);
    });
  }

  private async presentCompletionToast(summary: KsefSyncRunSummary | null): Promise<void> {
    await this.dismissActiveToast();
    if (summary && (summary.createdCount > 0 || summary.updatedCount > 0)) {
      this.financesService.invalidateDocumentsCache();
      this.financesService.invalidateAdvancesCache();
      this.financesService.invalidateBudgetsCache();
      this.financesService.invalidateMeetingsCache();
      this.financesService.invalidateSectionsCache();
    }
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
  }

  private async presentErrorToast(err: any): Promise<void> {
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
  }

  private async showPersistentProgressToast(elapsedSec: number): Promise<void> {
    await this.dismissActiveToast();
    this.activeToast = await this.toastCtrl.create({
      message: this.formatProgressMessage(elapsedSec),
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
