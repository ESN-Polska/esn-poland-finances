import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AUDIT_LOG_CATEGORIES,
  AUDIT_LOG_LEVELS,
  AuditLogCategory,
  AuditLogLevel,
  AuditLogRecord,
  AuditLogsQueryParams,
  DEFAULT_LOGS_CONFIGURATIONS,
  LogsModuleConfigurations,
  normalizeLogsConfig
} from '@models/audit-log.model';
import { AuditLogsService } from '../../../services/audit-logs.service';
import { LogDetailsModalComponent } from './logDetailsModal.component';

@Component({
  selector: 'app-logs-panel',
  templateUrl: './logsPanel.component.html',
  styleUrls: ['./logsPanel.component.scss']
})
export class LogsPanelComponent implements OnInit, OnChanges {
  @Input() logsConfig?: LogsModuleConfigurations;
  @Input() canEditRetention = false;
  @Output() retentionSaved = new EventEmitter<LogsModuleConfigurations>();

  readonly categories = AUDIT_LOG_CATEGORIES;
  readonly levels = AUDIT_LOG_LEVELS;

  items: AuditLogRecord[] = [];
  loading = false;
  loadingMore = false;
  exporting = false;
  hasMore = false;
  nextCursor: string | null = null;
  errorMessage = '';

  // Filters
  filterFrom = '';
  filterTo = '';
  filterCategory: AuditLogCategory | '' = '';
  filterLevel: AuditLogLevel | '' = '';
  filterAction = '';
  filterActorId = '';
  filterSearch = '';

  // Retention editor
  showRetentionSettings = false;
  retentionDraft: LogsModuleConfigurations = { ...DEFAULT_LOGS_CONFIGURATIONS };

  constructor(
    private auditLogsService: AuditLogsService,
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private translate: TranslateService
  ) {}

  ngOnInit(): void {
    this.applyPresetDays(30, false);
    this.syncRetentionDraft();
    this.loadLogs(true);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['logsConfig']) {
      this.syncRetentionDraft();
    }
  }

  private syncRetentionDraft(): void {
    this.retentionDraft = normalizeLogsConfig(this.logsConfig || DEFAULT_LOGS_CONFIGURATIONS);
  }

  applyPresetDays(days: number, reload: boolean = true): void {
    const now = new Date();
    const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    this.filterFrom = from.toISOString().slice(0, 10);
    this.filterTo = now.toISOString().slice(0, 10);
    if (reload) {
      this.loadLogs(true);
    }
  }

  resetFilters(): void {
    this.filterCategory = '';
    this.filterLevel = '';
    this.filterAction = '';
    this.filterActorId = '';
    this.filterSearch = '';
    this.applyPresetDays(30, true);
  }

  private buildParams(cursor?: string | null): AuditLogsQueryParams {
    return {
      from: this.filterFrom || undefined,
      to: this.filterTo || undefined,
      category: this.filterCategory || undefined,
      level: this.filterLevel || undefined,
      action: this.filterAction.trim() || undefined,
      actorId: this.filterActorId.trim() || undefined,
      search: this.filterSearch.trim() || undefined,
      limit: 50,
      ...(cursor ? { cursor } : {})
    };
  }

  async loadLogs(reset: boolean = true): Promise<void> {
    if (reset) {
      this.loading = true;
      this.nextCursor = null;
      this.errorMessage = '';
    } else {
      if (!this.hasMore || !this.nextCursor || this.loadingMore) return;
      this.loadingMore = true;
    }

    try {
      const res = await this.auditLogsService.getLogs(
        this.buildParams(reset ? undefined : this.nextCursor)
      );
      if (reset) {
        this.items = res.items;
      } else {
        this.items = [...this.items, ...res.items];
      }
      this.nextCursor = res.nextCursor || null;
      this.hasMore = res.hasMore;
    } catch (err: any) {
      console.error('Failed to load audit logs', err);
      this.errorMessage = err?.message || this.translate.instant('LOGS.LOAD_ERROR');
    } finally {
      this.loading = false;
      this.loadingMore = false;
    }
  }

  async openDetails(log: AuditLogRecord): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: LogDetailsModalComponent,
      componentProps: { log },
      cssClass: 'logDetailsModal'
    });
    await modal.present();
  }

  async exportLogs(format: 'csv' | 'json'): Promise<void> {
    if (this.exporting) return;
    this.exporting = true;
    try {
      const res = await this.auditLogsService.exportLogs(this.buildParams(), format);
      const mimeType = format === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8';
      const blob = new Blob([res.content || ''], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || `audit-logs.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          res.truncated ? 'LOGS.EXPORT_TRUNCATED' : 'LOGS.EXPORT_SUCCESS',
          { count: res.count }
        ),
        duration: 3000,
        color: res.truncated ? 'warning' : 'success'
      });
      await toast.present();
    } catch (err) {
      console.error('Failed to export audit logs', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('LOGS.EXPORT_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.exporting = false;
    }
  }

  saveRetentionSettings(): void {
    if (!this.canEditRetention) return;
    const normalized = normalizeLogsConfig(this.retentionDraft);
    this.retentionDraft = normalized;
    this.retentionSaved.emit(normalized);
  }

  trackById(_index: number, item: AuditLogRecord): string {
    return item.id;
  }
}
