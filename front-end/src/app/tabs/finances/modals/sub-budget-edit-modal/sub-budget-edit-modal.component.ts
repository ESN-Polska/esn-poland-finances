import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DEFAULT_CONFIGURATIONS, OAUTH_ROLE_OPTIONS } from '@models/configurations.model';
import {
  getMeetingFolderDisplayName,
  MeetingFolderRecord,
  MeetingRecord,
  SubBudgetKind,
  SubBudgetLineItem,
  SubBudgetTermPeriod
} from '@models/subledgers.model';
import { User } from '@models/user.model';
import { AppService } from '../../../../app.service';
import { UsersService } from '../../../../common/users.service';
import { FinancesService } from '../../../../services/finances.service';
import { findCrossModuleCodeConflict, formatCodeConflictMessage } from '../../utils/code-uniqueness.util';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import { FinancesDrawerEditor, closeModalOnEntityDeleted } from '../../utils/finances-drawer.util';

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
export class SubBudgetEditModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private usersService = inject(UsersService);
  private app = inject(AppService);

  public get oauthRolesSpreadsheetUrl(): string {
    return (
      (this.app.configurations?.oauthRolesSpreadsheetURL || '').trim() ||
      DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL
    );
  }
  private translate = inject(TranslateService);

  @Input() meeting?: MeetingRecord;
  @Input() duplicateFrom?: MeetingRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() nextDisplayOrder?: number;
  @Input() defaultKind: SubBudgetKind = 'EVENT';
  @Input() folders: MeetingFolderRecord[] = [];
  @Input() defaultFolderId?: string;
  @Input() embeddedMode: boolean = false;
  @Input() hasPrevMeeting: boolean = false;
  @Input() hasNextMeeting: boolean = false;

  @Output() navigateMeeting = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedMeeting = new EventEmitter<{ meeting: MeetingRecord; replaceMeetingId?: string; expandFolderId?: string }>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  public isNew: boolean = true;
  private initialSnapshot: string = '';
  private replacingMeetingId?: string;
  private expandFolderIdOnSave?: string;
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

  // Viewer Access (EVENT & GROUP) - Configuration > Roles UX
  public allUsers: User[] = [];
  public viewerUsernames: string[] = [];
  public userSearchInput: string = '';
  public showUserSuggestions: boolean = false;
  public bulkUsersMode: boolean = false;
  public bulkUsernamesText: string = '';
  public availableOAuthRoleOptions: string[] = [];
  public selectedViewerRoles: Record<string, boolean> = {};
  public customViewerRolePatterns: string = '';
  private searchBlurTimer?: ReturnType<typeof setTimeout>;

  ngOnInit(): void {
    this.initFromInputs();
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'meetings' &&
        Boolean(this.meeting?.id) &&
        ev.id === this.meeting!.id
    );
    void this.loadDirectoryUsers();
    void this.refreshOAuthRoleOptions();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['meeting'] && !changes['meeting'].firstChange) ||
      (changes['duplicateFrom'] && !changes['duplicateFrom'].firstChange) ||
      (changes['defaultKind'] && !changes['defaultKind'].firstChange) ||
      (changes['defaultFolderId'] && !changes['defaultFolderId'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    const currentMonth = new Date().getMonth() + 1;
    const suggestedTerm: SubBudgetTermPeriod = currentMonth <= 6 ? 'H1' : 'H2';

    if (this.meeting) {
      this.isNew = false;
      this.replacingMeetingId = this.meeting.id;
      this.expandFolderIdOnSave = undefined;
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
      this.initViewerAccessState(this.meeting);
    } else if (this.duplicateFrom) {
      const src = this.duplicateFrom;
      this.isNew = true;
      this.replacingMeetingId = undefined;
      this.expandFolderIdOnSave = src.folderId;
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
      this.initViewerAccessState(src);
    } else {
      this.isNew = true;
      this.replacingMeetingId = undefined;
      this.expandFolderIdOnSave = this.defaultFolderId;
      this.subBudgetKind = this.defaultKind || 'EVENT';
      this.name = '';
      this.code = '';
      this.folderId = this.defaultFolderId || '';
      this.revenueBudgetCode = '';
      this.expenseBudgetCode = '';
      this.budgetUrl = '';
      this.status = 'OPEN';
      this.isActive = true;
      this.termPeriod = suggestedTerm;
      this.startDate = '';
      this.endDate = '';
      this.notes = '';
      this.groupLines = [];
      if (this.subBudgetKind === 'GROUP') {
        this.addGroupLine();
      }
      this.initViewerAccessState(undefined);
    }

    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      subBudgetKind: this.subBudgetKind,
      name: (this.name || '').trim(),
      code: (this.code || '').trim(),
      folderId: this.folderId || '',
      revenueBudgetCode: (this.revenueBudgetCode || '').trim(),
      expenseBudgetCode: (this.expenseBudgetCode || '').trim(),
      budgetUrl: (this.budgetUrl || '').trim(),
      status: this.status,
      isActive: Boolean(this.isActive),
      termPeriod: this.termPeriod,
      startDate: this.startDate || '',
      endDate: this.endDate || '',
      notes: (this.notes || '').trim(),
      groupLines: (this.groupLines || []).map((ln) => ({
        code: (ln.code || '').trim(),
        name: (ln.name || '').trim(),
        plannedAmountInput: (ln.plannedAmountInput || '').trim(),
        expenseBudgetCode: (ln.expenseBudgetCode || '').trim(),
        notes: (ln.notes || '').trim()
      })),
      viewerUsernames: [...(this.viewerUsernames || [])],
      selectedRoles: Object.keys(this.selectedViewerRoles || {}).filter((k) => this.selectedViewerRoles[k]).sort(),
      customViewerRolePatterns: (this.customViewerRolePatterns || '').trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  private async refreshOAuthRoleOptions(): Promise<void> {
    try {
      await this.app.loadConfigurations();
      const configRoles = this.app.configurations?.getOAuthRoleOptions?.() || OAUTH_ROLE_OPTIONS;
      this.availableOAuthRoleOptions = [...configRoles];
      // Reconcile currently selected roles & custom patterns against updated options list
      const currentlySelected = Object.keys(this.selectedViewerRoles).filter((k) => this.selectedViewerRoles[k]);
      const currentCustom = (this.customViewerRolePatterns || '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const allPatterns = Array.from(new Set([...currentlySelected, ...currentCustom]));
      const nextSelected: Record<string, boolean> = {};
      const nextCustom: string[] = [];
      for (const p of allPatterns) {
        const match = this.availableOAuthRoleOptions.find((opt) => opt.toLowerCase() === p.toLowerCase());
        if (match) {
          nextSelected[match] = true;
        } else {
          nextCustom.push(p);
        }
      }
      this.selectedViewerRoles = nextSelected;
      this.customViewerRolePatterns = nextCustom.join('\n');
      this.initialSnapshot = this.buildSnapshot();
    } catch {
      // Keep already initialized options
    }
  }

  private initViewerAccessState(src?: MeetingRecord): void {
    const configRoles = this.app.configurations?.getOAuthRoleOptions?.() || OAUTH_ROLE_OPTIONS;
    this.availableOAuthRoleOptions = [...configRoles];
    const normalizeHandle = (id: string) => String(id || '').replace(/^@+/, '').trim().toLowerCase();
    this.viewerUsernames = Array.from(
      new Set((src?.viewerUsernames || []).map(normalizeHandle).filter(Boolean))
    );
    this.bulkUsernamesText = this.viewerUsernames.join('\n');

    this.selectedViewerRoles = {};
    const existingPatterns = (src?.viewerRolePatterns || []).map((p) => String(p || '').trim()).filter(Boolean);
    const custom: string[] = [];
    for (const p of existingPatterns) {
      const match = this.availableOAuthRoleOptions.find((opt) => opt.toLowerCase() === p.toLowerCase());
      if (match) {
        this.selectedViewerRoles[match] = true;
      } else {
        custom.push(p);
      }
    }
    this.customViewerRolePatterns = custom.join('\n');
  }

  private async loadDirectoryUsers(): Promise<void> {
    try {
      const users = await this.usersService.getAll();
      this.allUsers = (users || []).filter(
        (u) => !u.isGuest && !String(u.userId || '').toLowerCase().startsWith('guest_')
      );
    } catch {
      this.allUsers = [];
    }
  }

  public get userSuggestions(): User[] {
    const q = (this.userSearchInput || '').trim().toLowerCase().replace(/^@+/, '');
    if (!q) return [];
    const existingSet = new Set(this.viewerUsernames.map((u) => u.toLowerCase()));
    return (this.allUsers || [])
      .filter((u) => {
        const uid = (u.userId || '').toLowerCase();
        const nick = (u.nickname || '').toLowerCase();
        const pref = (u.preferredUsername || '').toLowerCase();
        if ((uid && existingSet.has(uid)) || (nick && existingSet.has(nick)) || (pref && existingSet.has(pref))) {
          return false;
        }
        return (
          (uid && uid.includes(q)) ||
          (nick && nick.includes(q)) ||
          (pref && pref.includes(q)) ||
          (u.getDisplayName() || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 8);
  }

  private resolveHandleToKnownUserId(raw: string): string {
    const handle = String(raw || '').replace(/^@+/, '').trim().toLowerCase();
    if (!handle) return '';
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRe.test(handle)) return handle;
    const directUid = this.allUsers.find((u) => (u.userId || '').toLowerCase() === handle);
    if (directUid?.userId) return directUid.userId.toLowerCase();
    const aliasMatches = this.allUsers.filter(
      (u) =>
        (u.nickname || '').toLowerCase() === handle ||
        (u.preferredUsername || '').toLowerCase() === handle
    );
    if (aliasMatches.length === 1 && aliasMatches[0].userId) {
      return aliasMatches[0].userId.toLowerCase();
    }
    return handle;
  }

  public addViewerUser(userOrHandle: User | string): void {
    if (!this.canEdit) return;
    let handle = '';
    if (typeof userOrHandle === 'string') {
      handle = this.resolveHandleToKnownUserId(userOrHandle);
    } else {
      handle = String(userOrHandle.userId || '')
        .replace(/^@+/, '')
        .trim()
        .toLowerCase();
    }
    if (!handle) return;
    if (!this.viewerUsernames.includes(handle)) {
      this.viewerUsernames.push(handle);
    }
    this.userSearchInput = '';
    this.showUserSuggestions = false;
  }

  public removeViewerUser(handle: string): void {
    if (!this.canEdit) return;
    this.viewerUsernames = this.viewerUsernames.filter((u) => u !== handle);
  }

  public toggleBulkUsersMode(): void {
    if (this.bulkUsersMode) {
      this.viewerUsernames = this.parseBulkUsernames();
      this.bulkUsersMode = false;
    } else {
      this.bulkUsernamesText = this.viewerUsernames.join('\n');
      this.bulkUsersMode = true;
    }
  }

  private parseBulkUsernames(): string[] {
    return Array.from(
      new Set(
        (this.bulkUsernamesText || '')
          .split(/[\n,;]+/)
          .map((s) => this.resolveHandleToKnownUserId(s))
          .filter(Boolean)
      )
    );
  }

  public onUserSearchBlur(): void {
    if (this.searchBlurTimer) clearTimeout(this.searchBlurTimer);
    this.searchBlurTimer = setTimeout(() => {
      this.showUserSuggestions = false;
    }, 180);
  }

  public getViewerUserLabel(handle: string): string {
    const clean = handle.toLowerCase();
    const found = this.allUsers.find(
      (u) =>
        (u.userId || '').toLowerCase() === clean ||
        (u.nickname || '').toLowerCase() === clean ||
        (u.preferredUsername || '').toLowerCase() === clean
    );
    if (!found) return handle;
    const display = found.getDisplayName();
    const sub = found.preferredUsername || found.nickname;
    return display && sub && display !== sub ? `${display} (@${sub})` : display || sub || handle;
  }

  public isUnregisteredViewer(handle: string): boolean {
    if (!this.allUsers || this.allUsers.length === 0) return false;
    const clean = handle.toLowerCase();
    const found = this.allUsers.find(
      (u) =>
        (u.userId || '').toLowerCase() === clean ||
        (u.nickname || '').toLowerCase() === clean ||
        (u.preferredUsername || '').toLowerCase() === clean
    );
    return !found || !found.lastLoginAt;
  }

  public openViewerAccountsProfile(handle: string): void {
    const clean = handle.toLowerCase();
    const found = this.allUsers.find(
      (u) =>
        (u.userId || '').toLowerCase() === clean ||
        (u.nickname || '').toLowerCase() === clean ||
        (u.preferredUsername || '').toLowerCase() === clean
    );
    this.app.openAccountsProfile(found || handle);
  }

  private buildViewerAccessPayload(): { viewerUsernames?: string[]; viewerRolePatterns?: string[]; invalidPattern?: boolean } {
    const usernames = this.bulkUsersMode ? this.parseBulkUsernames() : [...this.viewerUsernames];
    const selectedRoles = Object.keys(this.selectedViewerRoles).filter((k) => this.selectedViewerRoles[k]);
    const customRoles = (this.customViewerRolePatterns || '')
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const validPattern = /^[A-Za-z0-9*_-]+(?:\.[A-Za-z0-9*_-]+)*:[A-Za-z0-9*_-]+$/;
    if (customRoles.some((p) => !validPattern.test(p))) {
      return { invalidPattern: true };
    }
    const rolePatterns = Array.from(new Set([...selectedRoles, ...customRoles]));
    return {
      viewerUsernames: usernames.length > 0 ? usernames : undefined,
      viewerRolePatterns: rolePatterns.length > 0 ? rolePatterns : undefined
    };
  }

  private createLineId(): string {
    return `sbl_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  }

  public get availableFolders(): MeetingFolderRecord[] {
    return (this.folders || []).filter((f) => (f.folderKind || 'EVENT') === this.subBudgetKind);
  }

  public getFolderDisplayName(folder: MeetingFolderRecord): string {
    return getMeetingFolderDisplayName(folder, this.app.currentLanguage);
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
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const trimmedName = (this.name || '').trim();
    const trimmedExp = (this.expenseBudgetCode || '').trim();

    if (!trimmedName) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_NAME');
      return false;
    }

    if (this.subBudgetKind === 'GROUP') {
      if (this.groupLines.length === 0) {
        await this.showWarning('FINANCES.MEETINGS.VALIDATION_LINES_REQUIRED');
        return false;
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
          return false;
        }
        const lnLower = lnCode.toLowerCase();
        if (seenLineCodes.has(lnLower)) {
          await this.showWarningText(
            this.translate.instant('FINANCES.MEETINGS.VALIDATION_DUPLICATE_LINE_CODE', { code: lnCode })
          );
          return false;
        }
        seenLineCodes.add(lnLower);

        if (!lnName) {
          await this.showWarningText(
            this.translate.instant('FINANCES.MEETINGS.VALIDATION_LINE_NAME', { code: lnCode })
          );
          return false;
        }
        if (isNaN(lnPlan) || lnPlan < 0) {
          await this.showWarningText(
            this.translate.instant('FINANCES.MEETINGS.VALIDATION_LINE_PLAN', { code: lnCode })
          );
          return false;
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
        return false;
      }

      return this.persistGroupSubBudget(trimmedName, trimmedExp, builtLines);
    }

    // EVENT sub-budget
    const trimmedCode = (this.code || '').trim();
    const trimmedRev = (this.revenueBudgetCode || '').trim();

    if (!trimmedCode) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_CODE');
      return false;
    }
    if (!trimmedRev && !trimmedExp) {
      await this.showWarning('FINANCES.MEETINGS.VALIDATION_BUDGET_CODE');
      return false;
    }

    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const targetYear = this.meeting?.year || this.year;
      const [budget, sections, meetings] = await Promise.all([
        this.financesService.getBudget(targetYear, { skipExecution: true }).catch(() => null),
        this.financesService.getSections(targetYear, { skipExecution: true }).catch(() => []),
        this.financesService.getMeetings(targetYear, { skipExecution: true }).catch(() => [])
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
        return false;
      }

      const viewerAccess = this.buildViewerAccessPayload();
      if (viewerAccess.invalidPattern) {
        await this.showWarning('CONFIGURATIONS.INVALID_ROLE_PATTERN');
        return false;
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
        notes: (this.notes || '').trim(),
        viewerUsernames: viewerAccess.viewerUsernames,
        viewerRolePatterns: viewerAccess.viewerRolePatterns
      });

      const prevCode = (this.meeting?.code || '').trim().toLowerCase();
      const codeRenamed = Boolean(this.meeting?.id && prevCode && prevCode !== trimmedCode.toLowerCase());
      const saved = await this.financesService.saveMeeting(payload, { codeRenamed });
      await this.presentSaveSuccessAndClose(saved);
      return true;
    } catch (err: any) {
      console.error('Failed to save sub-budget', err);
      await this.presentSaveError(err);
      return false;
    } finally {
      this.saving = false;
      if (loading) await loading.dismiss();
    }
  }

  private async persistGroupSubBudget(
    trimmedName: string,
    trimmedExp: string,
    builtLines: SubBudgetLineItem[]
  ): Promise<boolean> {
    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const targetYear = this.meeting?.year || this.year;
      const [budget, sections, meetings] = await Promise.all([
        this.financesService.getBudget(targetYear, { skipExecution: true }).catch(() => null),
        this.financesService.getSections(targetYear, { skipExecution: true }).catch(() => []),
        this.financesService.getMeetings(targetYear, { skipExecution: true }).catch(() => [])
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
          return false;
        }
      }

      const viewerAccess = this.buildViewerAccessPayload();
      if (viewerAccess.invalidPattern) {
        await this.showWarning('CONFIGURATIONS.INVALID_ROLE_PATTERN');
        return false;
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
        notes: '',
        viewerUsernames: viewerAccess.viewerUsernames,
        viewerRolePatterns: viewerAccess.viewerRolePatterns
      });

      const prevLinesById = new Map(
        (this.meeting?.lines || []).map((ln) => [ln.id, (ln.code || '').trim().toLowerCase()])
      );
      const codeRenamed = Boolean(
        this.meeting?.id &&
          builtLines.some((ln) => {
            const oldCode = prevLinesById.get(ln.id);
            return Boolean(oldCode && oldCode !== (ln.code || '').trim().toLowerCase());
          })
      );
      const saved = await this.financesService.saveMeeting(payload, { codeRenamed });
      await this.presentSaveSuccessAndClose(saved);
      return true;
    } catch (err: any) {
      console.error('Failed to save group sub-budget', err);
      await this.presentSaveError(err);
      return false;
    } finally {
      this.saving = false;
      if (loading) await loading.dismiss();
    }
  }

  private async presentSaveSuccessAndClose(saved: MeetingRecord): Promise<void> {
    const replaceId = this.replacingMeetingId;
    const expandId = this.expandFolderIdOnSave;
    this.meeting = saved;
    this.duplicateFrom = undefined;
    this.isNew = false;
    this.replacingMeetingId = saved.id;
    this.expandFolderIdOnSave = undefined;
    this.initialSnapshot = this.buildSnapshot();

    const toast = await this.toastCtrl.create({
      message: this.translate.instant('FINANCES.MEETINGS.SAVE_SUCCESS'),
      duration: 2500,
      color: 'success'
    });
    await toast.present();
    if (this.embeddedMode) {
      this.savedMeeting.emit({
        meeting: saved,
        replaceMeetingId: replaceId,
        expandFolderId: expandId
      });
    } else {
      await this.modalCtrl.dismiss({ savedMeeting: saved }, 'saved');
    }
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
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss();
    }
  }
}
