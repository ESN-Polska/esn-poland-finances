import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule, ToastController } from '@ionic/angular';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { MeetingRecord, SubBudgetTermPeriod } from '@models/subledgers.model';
import { AppService } from '../../app.service';
import {
  AssignedContextsService,
  ScopedContextItem
} from '../../services/assigned-contexts.service';
import { FinanceNumberPipe } from '../finances/pipes/finance-number.pipe';
import { AppDatePipe } from '../../pipes/app-date.pipe';
import { ScopedItemsListComponent } from '../../components/scoped-items-list.component';

@Component({
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IonicModule,
    TranslateModule,
    FinanceNumberPipe,
    AppDatePipe,
    ScopedItemsListComponent
  ],
  selector: 'app-my-budget',
  templateUrl: './my-budget.page.html',
  styleUrls: ['./my-budget.page.scss']
})
export class MyBudgetPage implements OnInit {
  public contextsService = inject(AssignedContextsService);
  private app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  public loading: boolean = true;
  public loadingItems: boolean = false;
  public previewAll: boolean = false;
  public readonly skeletonKpiTiles = [1, 2, 3];
  public readonly skeletonLineRows = [1, 2, 3];

  public subBudgets: MeetingRecord[] = [];
  public selectedMeetingId: string = '';

  public executionItems: ScopedContextItem[] = [];
  public infoItems: ScopedContextItem[] = [];
  public filterLineCode: string | null = null;

  ngOnInit(): void {
    this.previewAll = this.contextsService.canUserPreviewAll && this.contextsService.isAdminPreviewEnabled('BUDGET');
    const saved = this.contextsService.getBudgetSelection();
    if (saved?.meetingId) {
      this.selectedMeetingId = saved.meetingId;
      this.filterLineCode = saved.filterLineCode;
    }
    void this.loadInitial();
  }

  ionViewWillEnter(): void {
    const isStale = this.contextsService.consumePortalStale('BUDGET');
    if (!this.loading && (isStale || this.subBudgets.length === 0)) {
      void this.loadInitial({
        silent: isStale && this.subBudgets.length > 0,
        forceRefresh: isStale
      });
    }
  }

  public get canPreviewAll(): boolean {
    return this.contextsService.canUserPreviewAll;
  }

  public get activeSubBudget(): MeetingRecord | undefined {
    return this.subBudgets.find((m) => m.id === this.selectedMeetingId);
  }

  public isSubBudgetActive(m: MeetingRecord): boolean {
    return m.isActive !== false && (m.subBudgetKind === 'GROUP' || m.status !== 'SETTLED');
  }

  public getPct(actual: number | undefined, planned: number | undefined): number | null {
    const p = Number(planned) || 0;
    if (p <= 0) return null;
    return Math.round(((Number(actual) || 0) / p) * 1000) / 10;
  }

  public getTermLabelKey(term?: SubBudgetTermPeriod): string {
    switch (term) {
      case 'H1':
        return 'FINANCES.MEETINGS.TERM_H1';
      case 'H2':
        return 'FINANCES.MEETINGS.TERM_H2';
      case 'FULL_YEAR':
        return 'FINANCES.MEETINGS.TERM_FULL_YEAR';
      case 'CUSTOM':
        return 'FINANCES.MEETINGS.TERM_CUSTOM';
      default:
        return '';
    }
  }

  public formatOptionLabel(m: MeetingRecord): string {
    const inactive = !this.isSubBudgetActive(m)
      ? ` — ${this.translate.instant('COMMON.INACTIVE')}`
      : '';
    return `[${m.year}] ${m.name}${inactive}`;
  }

  public toggleLineCodeFilter(code: string): void {
    if (!code) return;
    if (this.filterLineCode && this.filterLineCode.toLowerCase() === code.toLowerCase()) {
      this.filterLineCode = null;
    } else {
      this.filterLineCode = code;
    }
    this.contextsService.setBudgetSelection(this.selectedMeetingId, this.filterLineCode);
  }

  public readonly clearLineCodeFilter = (): void => {
    this.filterLineCode = null;
    this.contextsService.setBudgetSelection(this.selectedMeetingId, null);
  };

  private applySubBudgetContexts(subBudgets: MeetingRecord[]): void {
    this.subBudgets = subBudgets;
    if (this.subBudgets.length > 0) {
      const keep = this.subBudgets.find((m) => m.id === this.selectedMeetingId);
      this.selectedMeetingId = (keep || this.subBudgets[0]).id;
      if (!keep) {
        this.filterLineCode = null;
      }
      this.contextsService.setBudgetSelection(this.selectedMeetingId, this.filterLineCode);
    } else {
      this.selectedMeetingId = '';
      this.filterLineCode = null;
      this.executionItems = [];
      this.infoItems = [];
      this.contextsService.setBudgetSelection('');
    }
  }

  public async loadInitial(options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    const silent = Boolean(options?.silent);
    const forceRefresh = Boolean(options?.forceRefresh);
    try {
      const { items, previewAll } = await this.contextsService.loadPortalContexts<MeetingRecord>({
        scope: 'BUDGET',
        currentPreviewAll: this.previewAll,
        hasAnyKey: 'hasAnySubBudgets',
        listKey: 'subBudgets',
        forceRefresh,
        onBeforeFetch: () => {
          if (!silent) {
            this.loading = true;
          }
        }
      });
      this.previewAll = previewAll;
      this.applySubBudgetContexts(items);
      this.loading = false;
      if (this.subBudgets.length > 0) {
        await this.loadItemsForSelection({ silent, forceRefresh });
      }
    } finally {
      this.loading = false;
    }
  }

  public async onTogglePreviewAll(enabled?: boolean): Promise<void> {
    if (typeof enabled === 'boolean') {
      this.previewAll = enabled;
    }
    this.contextsService.setAdminPreviewEnabled('BUDGET', this.previewAll);
    if (this.previewAll) {
      await this.loadInitial();
      return;
    }
    await this.loadInitial();
    if (this.subBudgets.length === 0) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('PORTAL.TAB_HIDDEN_RESTORE_BUDGET'),
        duration: 4000,
        color: 'medium',
        position: 'bottom'
      });
      await toast.present();
      this.app.goTo(['/t/home']);
    }
  }

  public async onSubBudgetChange(newId: string): Promise<void> {
    if (!newId || newId === this.selectedMeetingId) return;
    this.selectedMeetingId = newId;
    this.filterLineCode = null;
    this.contextsService.setBudgetSelection(this.selectedMeetingId, null);
    await this.loadItemsForSelection();
  }

  private async loadItemsForSelection(options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    const m = this.activeSubBudget;
    if (!m) return;
    if (!options?.silent) {
      this.loadingItems = true;
    }
    try {
      const res = await this.contextsService.fetchSubBudgetItems(
        m.id,
        m.year,
        this.previewAll,
        Boolean(options?.forceRefresh)
      );
      this.executionItems = res.executionItems || [];
      this.infoItems = res.infoItems || [];
    } finally {
      if (!options?.silent) {
        this.loadingItems = false;
      }
    }
  }
}
