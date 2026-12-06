import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AnnualBudget,
  BudgetAmendment,
  BudgetAmendmentItem,
  BudgetLineItem,
  BudgetLineType,
  DynamicBudgetGroup,
  isBudgetDeltaFavorable,
  isBudgetDeltaUnfavorable,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { AppService } from '../../../../app.service';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';

export interface LineAmendmentEntry {
  resolutionLabel: string;
  date: string;
  item: BudgetAmendmentItem;
  code: string;
  previousAmount: number;
  proposedAmount: number;
  delta: number;
  justification: string;
}

@Component({
  selector: 'app-budget-line-details-modal',
  templateUrl: './budget-line-details-modal.component.html',
  styleUrls: ['./budget-line-details-modal.component.scss']
})
export class BudgetLineDetailsModalComponent implements OnChanges, FinancesDrawerEditor {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  public app = inject(AppService);

  @Input() line?: BudgetLineItem;
  @Input() group?: DynamicBudgetGroup;
  @Input() groupMetrics?: {
    basePlanned: number;
    amendmentsDelta: number;
    currentPlanned: number;
    actual: number;
    executionPct: number;
  };
  @Input() lineType: BudgetLineType = 'EXPENSE';
  @Input() budget?: AnnualBudget | null;
  @Input() categoryName?: string;
  @Input() year: number = new Date().getFullYear();
  @Input() canEditNotes: boolean = false;
  @Input() onSaveMetadata?: (payload: {
    description: { pl: string; en: string };
    notes: string;
  }) => Promise<void>;
  @Input() canEditCode: boolean = false;
  @Input() validateCodeFn?: (code: string) => string | null;
  @Input() onSaveCodeRename?: (
    newCode: string
  ) => Promise<void | { budget?: AnnualBudget | null; line?: BudgetLineItem }>;
  @Input() embeddedMode: boolean = false;

  @Output() openLinkedItemsRequested = new EventEmitter<void>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  public editingMetadata: boolean = false;
  public savingMetadata: boolean = false;
  public descPlDraft: string = '';
  public descEnDraft: string = '';
  public notesDraft: string = '';

  public editingCode: boolean = false;
  public savingCode: boolean = false;
  public codeDraft: string = '';

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['line'] && !changes['line'].firstChange) ||
      (changes['group'] && !changes['group'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.editingMetadata = false;
      this.editingCode = false;
      this.savingMetadata = false;
      this.savingCode = false;
    }
  }

  public hasUnsavedChanges(): boolean {
    return this.editingMetadata || this.editingCode;
  }

  public async saveAndReturn(): Promise<boolean> {
    if (this.editingCode) {
      await this.saveCodeRename();
      if (this.editingCode) return false;
    }
    if (this.editingMetadata) {
      await this.saveMetadata();
    }
    return !this.editingCode && !this.editingMetadata;
  }

  get isGroupMode(): boolean {
    return Boolean(this.group && !this.line);
  }

  get activeNode(): BudgetLineItem | DynamicBudgetGroup | undefined {
    return this.line || this.group;
  }

  get targetCode(): string {
    return (this.line?.code || this.group?.code || '').trim();
  }

  get targetNumber(): string {
    return this.line?.number || this.group?.number || '';
  }

  get primaryName(): string {
    const isEn = this.app.currentLanguage === 'en';
    const node = this.activeNode;
    return (isEn ? node?.name?.en : node?.name?.pl) || node?.name?.pl || node?.name?.en || this.targetCode || '';
  }

  get secondaryName(): string {
    const isEn = this.app.currentLanguage === 'en';
    const node = this.activeNode;
    const other = (isEn ? node?.name?.pl : node?.name?.en) || '';
    return other && other !== this.primaryName ? other : '';
  }

  get basePlannedAmount(): number {
    if (this.isGroupMode && this.groupMetrics) {
      return Number(this.groupMetrics.basePlanned) || 0;
    }
    return Number(this.line?.budgetedAmount ?? this.line?.plannedAmount) || 0;
  }

  get amendmentsDelta(): number {
    if (this.isGroupMode && this.groupMetrics) {
      return Number(this.groupMetrics.amendmentsDelta) || 0;
    }
    return Number(this.line?.amendmentsDelta) || 0;
  }

  get currentPlannedAmount(): number {
    if (this.isGroupMode && this.groupMetrics) {
      return Number(this.groupMetrics.currentPlanned) || 0;
    }
    return Number(this.line?.plannedAmount ?? (this.basePlannedAmount + this.amendmentsDelta)) || 0;
  }

  get actualAmount(): number {
    if (this.isGroupMode && this.groupMetrics) {
      return Number(this.groupMetrics.actual) || 0;
    }
    return Number(this.line?.actualAmount) || 0;
  }

  get executionPercentage(): number | null {
    if (this.isGroupMode && this.groupMetrics) {
      return this.currentPlannedAmount !== 0 ? Number(this.groupMetrics.executionPct) : null;
    }
    if (this.line?.executionPercentage !== undefined && this.line?.executionPercentage !== null) {
      return Number(this.line.executionPercentage);
    }
    if (this.currentPlannedAmount === 0) return null;
    return Math.round((this.actualAmount / this.currentPlannedAmount) * 1000) / 10;
  }

  get hasDescriptionsOrNotes(): boolean {
    const node = this.activeNode;
    return Boolean(
      node?.description?.pl?.trim() ||
      node?.description?.en?.trim() ||
      node?.notes?.trim()
    );
  }

  private get relevantCodesLower(): Set<string> {
    const set = new Set<string>();
    if (this.line?.code) {
      set.add(this.line.code.trim().toLowerCase());
      return set;
    }
    if (this.group) {
      if (this.group.code) set.add(this.group.code.trim().toLowerCase());
      const walk = (items: (DynamicBudgetGroup | BudgetLineItem)[] | undefined) => {
        for (const it of items || []) {
          if (isBudgetLine(it)) {
            if (it.code) set.add(it.code.trim().toLowerCase());
          } else if (isBudgetGroup(it)) {
            if (it.code) set.add(it.code.trim().toLowerCase());
            walk(it.items);
          }
        }
      };
      walk(this.group.items);
    }
    return set;
  }

  get lineAmendmentsHistory(): LineAmendmentEntry[] {
    const codes = this.relevantCodesLower;
    if (codes.size === 0 || !this.budget?.amendments?.length) return [];

    const entries: LineAmendmentEntry[] = [];
    for (const am of this.budget.amendments as BudgetAmendment[]) {
      if (am.status === 'REJECTED') continue;
      for (const it of am.items || []) {
        const rawCode = (it.budgetCode || it.lineCode || '').trim();
        if (!codes.has(rawCode.toLowerCase())) continue;
        if (it.type && this.lineType && it.type !== this.lineType) continue;

        const prev = Number(it.previousAmount ?? it.currentAmount) || 0;
        const prop = Number(it.newAmount ?? it.proposedAmount) || 0;
        const delta = Number(it.difference ?? it.deltaAmount ?? (prop - prev)) || 0;
        entries.push({
          resolutionLabel: am.resolutionNumber || am.amendmentNumber || '',
          date: (am.adoptedDate || am.date || '').substring(0, 10),
          item: it,
          code: rawCode,
          previousAmount: prev,
          proposedAmount: prop,
          delta,
          justification: (it.justification || it.explanation || '').trim()
        });
      }
    }
    return entries.reverse();
  }

  public isDeltaFavorable(delta: number): boolean {
    return isBudgetDeltaFavorable(delta, this.lineType);
  }

  public isDeltaUnfavorable(delta: number): boolean {
    return isBudgetDeltaUnfavorable(delta, this.lineType);
  }

  public startEditingMetadata(): void {
    if (!this.canEditNotes) return;
    const node = this.activeNode;
    this.descPlDraft = node?.description?.pl || '';
    this.descEnDraft = node?.description?.en || '';
    this.notesDraft = node?.notes || '';
    this.editingMetadata = true;
  }

  public cancelEditingMetadata(): void {
    this.editingMetadata = false;
  }

  public startEditingCode(): void {
    if (!this.canEditCode || this.isGroupMode || !this.line) return;
    this.codeDraft = this.line.code || '';
    this.editingCode = true;
  }

  public cancelEditingCode(): void {
    this.editingCode = false;
  }

  public async saveCodeRename(): Promise<void> {
    if (!this.canEditCode || this.savingCode || !this.line || !this.onSaveCodeRename) return;
    const trimmed = (this.codeDraft || '').trim();
    if (!trimmed) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MODALS.BUDGET_LINE.CODE_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (trimmed === (this.line.code || '').trim()) {
      this.editingCode = false;
      return;
    }

    const conflictMsg = this.validateCodeFn ? this.validateCodeFn(trimmed) : null;
    if (conflictMsg) {
      const toast = await this.toastCtrl.create({
        message: conflictMsg,
        duration: 3800,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    this.savingCode = true;
    try {
      const updated = await this.onSaveCodeRename(trimmed);
      if (updated && typeof updated === 'object') {
        if (updated.budget) {
          this.budget = updated.budget;
        }
        if (updated.line) {
          this.line = updated.line;
        }
      }
      this.editingCode = false;
    } finally {
      this.savingCode = false;
    }
  }

  public async saveMetadata(): Promise<void> {
    if (!this.canEditNotes || this.savingMetadata) return;
    const node = this.activeNode;
    if (!node) return;

    const payload = {
      description: {
        pl: (this.descPlDraft || '').trim(),
        en: (this.descEnDraft || '').trim()
      },
      notes: (this.notesDraft || '').trim()
    };

    this.savingMetadata = true;
    try {
      node.description = payload.description;
      node.notes = payload.notes;
      if (this.onSaveMetadata) {
        await this.onSaveMetadata(payload);
      }
      this.editingMetadata = false;
    } finally {
      this.savingMetadata = false;
    }
  }

  public async copyCode(): Promise<void> {
    const code = this.targetCode;
    if (!code) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = code;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.BUDGET.CODE_COPIED', { code }),
        duration: 1800,
        color: 'success'
      });
      await toast.present();
    } catch {
      // Clipboard write unavailable
    }
  }

  public openLinkedItems(): void {
    if (this.embeddedMode) {
      this.openLinkedItemsRequested.emit();
    } else {
      this.modalCtrl.dismiss({ openLinkedItems: true });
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
