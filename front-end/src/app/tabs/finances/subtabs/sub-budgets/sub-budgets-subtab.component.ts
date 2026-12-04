import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
import { ToastController, AlertController, ModalController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { AnnualBudget } from '@models/annual-budget.model';
import {
  MeetingFolderRecord,
  MeetingRecord,
  SubBudgetKind,
  SubBudgetLineItem,
  SubBudgetTermPeriod
} from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { AppPermission } from '@models/configurations.model';
import { SubBudgetEditModalComponent } from '../../modals/sub-budget-edit-modal/sub-budget-edit-modal.component';
import { BudgetLinkedItemsModalComponent } from '../../modals/budget-linked-items-modal/budget-linked-items-modal.component';
import { exportFinancesTableToCsv, exportFinancesTableToPdf, FinancesExportFilterChip } from '../../utils/finances-table-export.util';

export type SubBudgetActivityFilter = 'ALL' | 'ACTIVE' | 'INACTIVE';

export interface FolderBucket {
  folder: MeetingFolderRecord;
  items: MeetingRecord[];
  totalRevenue: number;
  totalCost: number;
  actualResult: number;
  plannedAmount: number;
  pct: number | null;
}

@Component({
  selector: 'app-sub-budgets-subtab',
  templateUrl: './sub-budgets-subtab.component.html',
  styleUrls: ['./sub-budgets-subtab.component.scss']
})
export class SubBudgetsSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private route = inject(ActivatedRoute);
  private financesService = inject(FinancesService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private loadingCtrl = inject(LoadingController);
  private translate = inject(TranslateService);

  meetings: MeetingRecord[] = [];
  folders: MeetingFolderRecord[] = [];
  budget: AnnualBudget | null = null;

  loading: boolean = true;
  searchQuery: string = '';
  activityFilter: SubBudgetActivityFilter = 'ALL';

  highlightedMeetingId: string | null = null;
  highlightedLineCode: string | null = null;

  collapsedGroupIds = new Set<string>();
  collapsedFolderIds = new Set<string>();
  isOperationalSectionCollapsed: boolean = false;
  isMeetingsSectionCollapsed: boolean = false;

  private pendingTargetKey: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    const snapTarget = this.route.snapshot.queryParams['targetId'] || this.route.snapshot.queryParams['code'];
    if (snapTarget) {
      this.pendingTargetKey = snapTarget;
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'SUB_BUDGETS' && (target.targetId || target.code)) {
          this.pendingTargetKey = target.code || target.targetId || null;
          if (this.pendingTargetKey && !this.loading && this.meetings.length > 0) {
            this.resolveHighlightTarget(this.pendingTargetKey);
          }
        }
      })
    );

    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.loadData(year);
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  private resolveHighlightTarget(targetKey: string): void {
    const clean = (targetKey || '').trim();
    const cleanLower = clean.toLowerCase();
    if (!cleanLower) return;

    let match = this.meetings.find(
      (m) => m.id === clean || (m.code && m.code.trim().toLowerCase() === cleanLower)
    );
    let matchedChildCode: string | null = null;

    if (!match) {
      for (const m of this.meetings) {
        if (m.subBudgetKind === 'GROUP') {
          const line = (m.lines || []).find((ln) => (ln.code || '').trim().toLowerCase() === cleanLower);
          if (line) {
            match = m;
            matchedChildCode = line.code;
            break;
          }
        }
      }
    }

    if (!match) return;

    if (this.searchQuery.trim()) {
      this.searchQuery = '';
    }
    const isAct = this.isItemActive(match);
    if ((this.activityFilter === 'ACTIVE' && !isAct) || (this.activityFilter === 'INACTIVE' && isAct)) {
      this.activityFilter = 'ALL';
    }

    if (match.subBudgetKind === 'GROUP') {
      this.isOperationalSectionCollapsed = false;
      if (match.folderId) {
        this.collapsedFolderIds.delete(match.folderId);
      }
      this.collapsedGroupIds.delete(match.id);
      this.highlightedMeetingId = matchedChildCode ? null : match.id;
      this.highlightedLineCode = matchedChildCode;
    } else {
      this.isMeetingsSectionCollapsed = false;
      if (match.folderId) {
        this.collapsedFolderIds.delete(match.folderId);
      }
      this.highlightedMeetingId = match.id;
      this.highlightedLineCode = null;
    }

    this.pendingTargetKey = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedMeetingId = null;
      this.highlightedLineCode = null;
      this.clearHighlightTimer = undefined;
    }, 4000);

    const domId = matchedChildCode ? `sub-line-${matchedChildCode}` : `meeting-${match.id}`;
    setTimeout(() => {
      const el = document.getElementById(domId);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 120);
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

  get canReorder(): boolean {
    return this.canEdit && !this.isArchived && !this.searchQuery.trim() && this.activityFilter === 'ALL';
  }

  async loadData(year: number): Promise<void> {
    this.loading = true;
    try {
      const [meetings, folders, budget] = await Promise.all([
        this.financesService.getMeetings(year),
        this.financesService.getMeetingFolders(year).catch(() => []),
        this.financesService.getBudget(year).catch(() => null)
      ]);
      this.meetings = meetings || [];
      this.folders = folders || [];
      this.budget = budget;
      if (this.pendingTargetKey) {
        this.resolveHighlightTarget(this.pendingTargetKey);
      }
    } catch (err: any) {
      console.error('Failed to load sub-budgets data', err);
    } finally {
      this.loading = false;
    }
  }

  public isItemActive(m: MeetingRecord): boolean {
    return m.isActive !== false && (m.subBudgetKind === 'GROUP' || m.status !== 'SETTLED');
  }

  public hasActiveItems(items: MeetingRecord[]): boolean {
    return items.some((m) => this.isItemActive(m));
  }

  private matchesFilters(m: MeetingRecord): boolean {
    const activeOk =
      this.activityFilter === 'ALL' ||
      (this.activityFilter === 'ACTIVE' ? this.isItemActive(m) : !this.isItemActive(m));
    if (!activeOk) return false;

    if (!this.searchQuery.trim()) return true;
    const q = normalizeSearchText(this.searchQuery.trim());
    const folderName = m.folderId ? (this.folders.find((f) => f.id === m.folderId)?.name || '') : '';
    const lineMatch = (m.lines || []).some(
      (ln) =>
        matchesSearch(ln.code, q) ||
        matchesSearch(ln.name, q) ||
        matchesSearch(ln.expenseBudgetCode, q) ||
        matchesSearch(ln.notes, q)
    );
    return (
      lineMatch ||
      matchesSearch(m.code, q) ||
      matchesSearch(m.name, q) ||
      matchesSearch(m.ownerName, q) ||
      matchesSearch(m.termPeriod, q) ||
      matchesSearch(folderName, q) ||
      matchesSearch(m.city, q) ||
      matchesSearch(m.budgetCode, q) ||
      matchesSearch(m.revenueBudgetCode, q) ||
      matchesSearch(m.expenseBudgetCode, q) ||
      matchesSearch(m.notes, q)
    );
  }

  get operationalBudgets(): MeetingRecord[] {
    return this.meetings.filter((m) => m.subBudgetKind === 'GROUP' && this.matchesFilters(m));
  }

  get eventMeetings(): MeetingRecord[] {
    return this.meetings.filter((m) => m.subBudgetKind !== 'GROUP' && this.matchesFilters(m));
  }

  get operationalTotals(): { planned: number; actual: number; pct: number | null } {
    const list = this.operationalBudgets;
    const planned = list.reduce((s, m) => s + (Number(m.plannedAmount) || 0), 0);
    const actual = list.reduce((s, m) => s + (Number(m.totalCost) || 0), 0);
    return {
      planned: Math.round(planned * 100) / 100,
      actual: Math.round(actual * 100) / 100,
      pct: planned > 0 ? Math.round((actual / planned) * 1000) / 10 : null
    };
  }

  get eventTotals(): { revenue: number; cost: number; result: number } {
    const list = this.eventMeetings;
    const revenue = list.reduce((s, m) => s + (Number(m.totalRevenue) || 0), 0);
    const cost = list.reduce((s, m) => s + (Number(m.totalCost) || 0), 0);
    const result = list.reduce((s, m) => s + (Number(m.actualResult) || 0), 0);
    return {
      revenue: Math.round(revenue * 100) / 100,
      cost: Math.round(cost * 100) / 100,
      result: Math.round(result * 100) / 100
    };
  }

  private buildFolderBuckets(folderKind: SubBudgetKind, sourceItems: MeetingRecord[]): FolderBucket[] {
    const q = this.searchQuery.trim() ? normalizeSearchText(this.searchQuery.trim()) : '';
    return this.folders
      .filter((f) => (f.folderKind || 'EVENT') === folderKind)
      .map((folder) => {
        const items = sourceItems.filter((m) => m.folderId === folder.id);
        const totalRevenue = Math.round(items.reduce((s, m) => s + (Number(m.totalRevenue) || 0), 0) * 100) / 100;
        const totalCost = Math.round(items.reduce((s, m) => s + (Number(m.totalCost) || 0), 0) * 100) / 100;
        const actualResult = Math.round(items.reduce((s, m) => s + (Number(m.actualResult) || 0), 0) * 100) / 100;
        const plannedAmount = Math.round(items.reduce((s, m) => s + (Number(m.plannedAmount) || 0), 0) * 100) / 100;
        return {
          folder,
          items,
          totalRevenue,
          totalCost,
          actualResult,
          plannedAmount,
          pct: plannedAmount > 0 ? Math.round((totalCost / plannedAmount) * 1000) / 10 : null
        };
      })
      .filter((bucket) => {
        if (!q && this.activityFilter === 'ALL') return true;
        return bucket.items.length > 0 || (q ? matchesSearch(bucket.folder.name, q) : false);
      });
  }

  get folderBuckets(): FolderBucket[] {
    return this.buildFolderBuckets('EVENT', this.eventMeetings);
  }

  get operationalFolderBuckets(): FolderBucket[] {
    return this.buildFolderBuckets('GROUP', this.operationalBudgets);
  }

  get unassignedEventMeetings(): MeetingRecord[] {
    const validFolderIds = new Set(
      this.folders.filter((f) => (f.folderKind || 'EVENT') === 'EVENT').map((f) => f.id)
    );
    return this.eventMeetings.filter((m) => !m.folderId || !validFolderIds.has(m.folderId));
  }

  get unassignedOperationalBudgets(): MeetingRecord[] {
    const validFolderIds = new Set(
      this.folders.filter((f) => f.folderKind === 'GROUP').map((f) => f.id)
    );
    return this.operationalBudgets.filter((m) => !m.folderId || !validFolderIds.has(m.folderId));
  }

  getPct(actual: number | undefined, planned: number | undefined): number | null {
    const p = Number(planned) || 0;
    if (p <= 0) return null;
    return Math.round(((Number(actual) || 0) / p) * 1000) / 10;
  }

  getTermLabelKey(term?: SubBudgetTermPeriod): string {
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

  toggleGroupCollapse(id: string): void {
    if (this.collapsedGroupIds.has(id)) {
      this.collapsedGroupIds.delete(id);
    } else {
      this.collapsedGroupIds.add(id);
    }
  }

  isGroupCollapsed(id: string): boolean {
    return this.collapsedGroupIds.has(id);
  }

  toggleFolderCollapse(id: string): void {
    if (this.collapsedFolderIds.has(id)) {
      this.collapsedFolderIds.delete(id);
    } else {
      this.collapsedFolderIds.add(id);
    }
  }

  isFolderCollapsed(id: string): boolean {
    return this.collapsedFolderIds.has(id);
  }

  jumpToBudgetLine(code: string, event?: Event): void {
    if (event) event.stopPropagation();
    if (!code) return;
    this.navService.jumpToBudgetLine(code, this.stateService.activeYear);
  }

  async copyCode(code: string | undefined, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const clean = (code || '').trim();
    if (!clean) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(clean);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = clean;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.CODE_COPIED', { code: clean }),
        duration: 1800,
        color: 'success'
      });
      await toast.present();
    } catch {
      // Clipboard unavailable
    }
  }

  async openLinkedItemsForGroup(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const targets = (m.lines || [])
      .filter((ln) => Boolean(ln.code))
      .map((ln) => ({ code: ln.code, lineType: 'EXPENSE' as const }));
    await this.presentLinkedItemsModal({
      title: m.name,
      isGroup: true,
      lineType: 'EXPENSE',
      targets,
      plannedAmount: Number(m.plannedAmount) || 0
    });
  }

  async openLinkedItemsForGroupLine(m: MeetingRecord, ln: SubBudgetLineItem, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!ln.code) return;
    await this.presentLinkedItemsModal({
      title: `${ln.name} (${m.name})`,
      code: ln.code,
      lineType: 'EXPENSE',
      targets: [{ code: ln.code, lineType: 'EXPENSE' as const }],
      plannedAmount: Number(ln.plannedAmount) || 0
    });
  }

  async openLinkedItemsForEvent(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!m.code) return;
    await this.presentLinkedItemsModal({
      title: m.name,
      code: m.code,
      targets: [{ code: m.code }]
    });
  }

  private async presentLinkedItemsModal(props: Record<string, any>): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: BudgetLinkedItemsModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        budget: this.budget,
        canEdit: this.canEdit,
        isArchived: this.isArchived,
        ...props
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data } = await modal.onWillDismiss();
    if (data?.needsReload) {
      await this.loadData(this.stateService.activeYear);
    }
  }

  // ==========================================
  // FOLDERS (Meetings & Projects Categories)
  // ==========================================

  async openAddFolderAlert(folderKind: SubBudgetKind = 'EVENT', event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.ADD_FOLDER'),
      inputs: [
        {
          name: 'name',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.MEETINGS.FOLDER_NAME_LABEL')
        },
        {
          name: 'description',
          type: 'text',
          placeholder: this.translate.instant('FINANCES.MEETINGS.FOLDER_DESC_LABEL')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data) => {
            const name = (data?.name || '').trim();
            if (!name) return false;
            const sameKindFolders = this.folders.filter((f) => (f.folderKind || 'EVENT') === folderKind);
            const maxOrder = sameKindFolders.reduce(
              (max, f, idx) => Math.max(max, f.displayOrder !== undefined ? f.displayOrder : idx),
              -1
            );
            const folder = new MeetingFolderRecord({
              year: this.stateService.activeYear,
              folderKind,
              name,
              description: (data?.description || '').trim(),
              displayOrder: maxOrder + 1
            });
            const saved = await this.financesService.saveMeetingFolder(folder);
            this.folders.push(saved);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async openEditFolderAlert(folder: MeetingFolderRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.EDIT_FOLDER'),
      inputs: [
        {
          name: 'name',
          type: 'text',
          value: folder.name,
          placeholder: this.translate.instant('FINANCES.MEETINGS.FOLDER_NAME_LABEL')
        },
        {
          name: 'description',
          type: 'text',
          value: folder.description || '',
          placeholder: this.translate.instant('FINANCES.MEETINGS.FOLDER_DESC_LABEL')
        }
      ],
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.SAVE'),
          handler: async (data) => {
            const name = (data?.name || '').trim();
            if (!name) return false;
            folder.name = name;
            folder.description = (data?.description || '').trim();
            const saved = await this.financesService.saveMeetingFolder(folder);
            const idx = this.folders.findIndex((f) => f.id === folder.id);
            if (idx >= 0) this.folders[idx] = saved;
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async deleteFolder(folder: MeetingFolderRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.DELETE_FOLDER'),
      message: this.translate.instant('FINANCES.MEETINGS.DELETE_FOLDER_CONFIRM_MSG', { name: folder.name }),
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
              await this.financesService.deleteSubledgerItem('meeting_folders', folder.id);
              this.folders = this.folders.filter((f) => f.id !== folder.id);
              this.meetings.forEach((m) => {
                if (m.folderId === folder.id) {
                  m.folderId = undefined;
                }
              });
            } catch (err: any) {
              console.error('Failed to delete folder', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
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

  // ==========================================
  // SUB-BUDGETS CRUD & REORDERING
  // ==========================================

  exportSubBudgets(format: 'CSV' | 'PDF'): void {
    const year = this.stateService.activeYear;
    const isEn = this.app.currentLanguage === 'en';
    interface SubBudgetExportRow {
      kind: string;
      groupOrFolder: string;
      code: string;
      name: string;
      parentLine: string;
      planned: number;
      revenue: number;
      cost: number;
      result: number;
      status: string;
    }

    const folderMap = new Map(this.folders.map((f) => [f.id, f.name]));
    const rows: SubBudgetExportRow[] = [];

    for (const grp of this.operationalBudgets) {
      const fName = grp.folderId ? (folderMap.get(grp.folderId) || '') : '';
      const groupLabel = [fName, grp.name].filter(Boolean).join(' / ');
      if (grp.lines && grp.lines.length > 0) {
        for (const ln of grp.lines) {
          rows.push({
            kind: 'GROUP',
            groupOrFolder: groupLabel,
            code: ln.code || '',
            name: ln.name || '',
            parentLine: ln.expenseBudgetCode || grp.expenseBudgetCode || '',
            planned: Number(ln.plannedAmount) || 0,
            revenue: 0,
            cost: Number(ln.actualAmount) || 0,
            result: Math.round(((Number(ln.plannedAmount) || 0) - (Number(ln.actualAmount) || 0)) * 100) / 100,
            status: grp.isActive !== false ? 'ACTIVE' : 'INACTIVE'
          });
        }
      } else {
        rows.push({
          kind: 'GROUP',
          groupOrFolder: fName,
          code: grp.code || '',
          name: grp.name || '',
          parentLine: grp.expenseBudgetCode || '',
          planned: Number(grp.plannedAmount) || 0,
          revenue: 0,
          cost: Number(grp.totalCost) || 0,
          result: Number(grp.actualResult) || 0,
          status: grp.isActive !== false ? 'ACTIVE' : 'INACTIVE'
        });
      }
    }

    for (const ev of this.eventMeetings) {
      const fName = ev.folderId ? (folderMap.get(ev.folderId) || '') : '';
      rows.push({
        kind: 'EVENT',
        groupOrFolder: fName,
        code: ev.code || '',
        name: ev.name || '',
        parentLine: [ev.revenueBudgetCode, ev.expenseBudgetCode].filter(Boolean).join(' / '),
        planned: Number(ev.plannedAmount) || 0,
        revenue: Number(ev.totalRevenue) || 0,
        cost: Number(ev.totalCost) || 0,
        result: Number(ev.actualResult) || 0,
        status: ev.status || ''
      });
    }

    const activeFilters: FinancesExportFilterChip[] = [];
    if (this.searchQuery.trim()) activeFilters.push({ label: this.translate.instant('COMMON.SEARCH'), value: this.searchQuery.trim() });
    if (this.activityFilter !== 'ALL') activeFilters.push({ label: this.translate.instant('COMMON.STATUS'), value: this.activityFilter });

    const opts = {
      title: `${this.translate.instant('FINANCES.PAGE_SECTIONS.SUB_BUDGETS')} (${year})`,
      subtitle: this.app.getAppOrganisation(),
      filenameBase: `subbudgets_${year}`,
      rows,
      activeFilters,
      csvSettings: this.app.configurations?.csvExportSettings,
      isEn,
      logoUrl: this.app.getOrganisationLogo(),
      columns: [
        { header: this.translate.instant('COMMON.TYPE'), value: (r: SubBudgetExportRow) => r.kind },
        { header: this.translate.instant('FINANCES.MEETINGS.FOLDER_LABEL'), value: (r: SubBudgetExportRow) => r.groupOrFolder },
        { header: this.translate.instant('COMMON.CODE'), value: (r: SubBudgetExportRow) => r.code },
        { header: this.translate.instant('COMMON.NAME'), value: (r: SubBudgetExportRow) => r.name },
        { header: this.translate.instant('COMMON.BUDGET_LINE'), value: (r: SubBudgetExportRow) => r.parentLine },
        { header: this.translate.instant('COMMON.PLAN'), value: (r: SubBudgetExportRow) => r.planned, isNumeric: true },
        { header: this.translate.instant('COMMON.REVENUE'), value: (r: SubBudgetExportRow) => r.revenue, isNumeric: true },
        { header: this.translate.instant('COMMON.EXPENSES'), value: (r: SubBudgetExportRow) => r.cost, isNumeric: true },
        { header: this.translate.instant('FINANCES.MEETINGS.COL_RESULT'), value: (r: SubBudgetExportRow) => r.result, isNumeric: true },
        { header: this.translate.instant('COMMON.STATUS'), value: (r: SubBudgetExportRow) => r.status }
      ]
    };

    if (format === 'CSV') {
      exportFinancesTableToCsv(opts);
    } else {
      exportFinancesTableToPdf(opts);
    }
  }

  async openAddSubBudgetModal(
    kind: SubBudgetKind = 'EVENT',
    defaultFolderId?: string,
    event?: Event
  ): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    await this.presentSubBudgetModal(
      {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        nextDisplayOrder: this.computeNextDisplayOrder(),
        defaultKind: kind,
        folders: this.folders,
        defaultFolderId
      },
      { expandFolderId: defaultFolderId }
    );
  }

  async openDuplicateSubBudgetModal(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    await this.presentSubBudgetModal(
      {
        duplicateFrom: m,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        nextDisplayOrder: this.computeNextDisplayOrder(),
        defaultKind: m.subBudgetKind || 'EVENT',
        folders: this.folders
      },
      { expandFolderId: m.folderId }
    );
  }

  async openEditSubBudgetModal(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    await this.presentSubBudgetModal(
      {
        meeting: m,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived,
        folders: this.folders
      },
      { replaceMeetingId: m.id }
    );
  }

  private computeNextDisplayOrder(): number {
    const maxOrder = this.meetings.reduce(
      (max, m, idx) => Math.max(max, m.displayOrder !== undefined ? m.displayOrder : idx),
      -1
    );
    return maxOrder + 1;
  }

  private async presentSubBudgetModal(
    componentProps: Record<string, any>,
    opts?: { replaceMeetingId?: string; expandFolderId?: string }
  ): Promise<void> {
    const modal = await this.modalCtrl.create({
      component: SubBudgetEditModalComponent,
      componentProps,
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedMeeting) {
      if (opts?.replaceMeetingId) {
        const idx = this.meetings.findIndex((item) => item.id === opts.replaceMeetingId);
        if (idx >= 0) {
          this.meetings[idx] = data.savedMeeting;
        }
      } else {
        this.meetings.push(data.savedMeeting);
        if (opts?.expandFolderId) {
          this.collapsedFolderIds.delete(opts.expandFolderId);
        }
      }
      await this.ensureOrderedMeetingsPersisted();
    }
  }

  private async ensureOrderedMeetingsPersisted(): Promise<void> {
    const hasUnordered = this.meetings.some((item) => item.displayOrder === undefined);
    if (!hasUnordered) return;

    const toSave: MeetingRecord[] = [];
    this.meetings.forEach((item, idx) => {
      if (item.displayOrder !== idx) {
        item.displayOrder = idx;
        toSave.push(item);
      }
    });
    if (toSave.length > 0) {
      await Promise.all(toSave.map((item) => this.financesService.saveMeeting(item)));
    }
  }

  async onDropBucketMeetings(bucketList: MeetingRecord[], event: CdkDragDrop<MeetingRecord[]>): Promise<void> {
    if (!this.canReorder || event.previousIndex === event.currentIndex) return;

    const previousOrders = new Map<string, number | undefined>(
      this.meetings.map((m) => [m.id, m.displayOrder])
    );

    const moved = bucketList[event.previousIndex];
    const target = bucketList[event.currentIndex];
    if (!moved || !target) return;

    const globalFrom = this.meetings.findIndex((m) => m.id === moved.id);
    const globalTo = this.meetings.findIndex((m) => m.id === target.id);
    if (globalFrom < 0 || globalTo < 0) return;

    moveItemInArray(this.meetings, globalFrom, globalTo);
    this.meetings.forEach((m, idx) => {
      m.displayOrder = idx;
    });

    const changed = this.meetings.filter((m) => previousOrders.get(m.id) !== m.displayOrder);
    if (changed.length === 0) return;

    try {
      await Promise.all(changed.map((m) => this.financesService.saveMeeting(m)));
    } catch (err: any) {
      console.error('Failed to persist sub-budgets order', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
      await this.loadData(this.stateService.activeYear);
    }
  }

  async toggleGroupActive(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;
    m.isActive = m.isActive === false;
    m.status = m.isActive ? 'OPEN' : 'SETTLED';
    try {
      const saved = await this.financesService.saveMeeting(m);
      const idx = this.meetings.findIndex((item) => item.id === m.id);
      if (idx >= 0) this.meetings[idx] = saved;
    } catch (err: any) {
      console.error('Failed to toggle group active status', err);
      await this.loadData(this.stateService.activeYear);
    }
  }

  async toggleFolderItemsActive(bucket: FolderBucket, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived || !bucket.items.length) return;

    const targetActive = !this.hasActiveItems(bucket.items);
    const toUpdate = bucket.items.filter((m) => this.isItemActive(m) !== targetActive);
    if (toUpdate.length === 0) return;

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.SAVING')
    });
    await loading.present();

    try {
      const savedList = await Promise.all(
        toUpdate.map((m) => {
          m.isActive = targetActive;
          m.status = targetActive ? 'OPEN' : 'SETTLED';
          return this.financesService.saveMeeting(m);
        })
      );
      savedList.forEach((saved) => {
        const idx = this.meetings.findIndex((item) => item.id === saved.id);
        if (idx >= 0) this.meetings[idx] = saved;
      });
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(
          targetActive
            ? 'FINANCES.MEETINGS.FOLDER_ACTIVATED_MSG'
            : 'FINANCES.MEETINGS.FOLDER_DEACTIVATED_MSG',
          { name: bucket.folder.name, count: savedList.length }
        ),
        duration: 2200,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      console.error('Failed to toggle folder items active status', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
      await this.loadData(this.stateService.activeYear);
    } finally {
      await loading.dismiss();
    }
  }

  async toggleStatus(m: MeetingRecord): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    m.status = m.status === 'SETTLED' ? 'OPEN' : 'SETTLED';
    m.isActive = m.status !== 'SETTLED';
    try {
      await this.financesService.saveMeeting(m);
      await this.ensureOrderedMeetingsPersisted();
    } catch (err: any) {
      console.error('Failed to update sub-budget status', err);
    }
  }

  async deleteSubBudget(m: MeetingRecord, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.MEETINGS.DELETE_CONFIRM_TITLE'),
      message: this.translate.instant('FINANCES.MEETINGS.DELETE_CONFIRM_MSG'),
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
              await this.financesService.deleteSubledgerItem('meetings', m.id);
              this.meetings = this.meetings.filter((item) => item.id !== m.id);
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.DELETE_SUCCESS'),
                duration: 2200,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              console.error('Failed to delete sub-budget', err);
              const toast = await this.toastCtrl.create({
                message: err?.error?.message || err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 3500,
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
}
