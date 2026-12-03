import { Component, Input, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AnnualBudget,
  BudgetAmendment,
  BudgetAmendmentItem,
  BudgetLineItem,
  BudgetLineType,
  isBudgetDeltaFavorable,
  isBudgetDeltaUnfavorable
} from '@models/annual-budget.model';
import { AppService } from '../../../../app.service';

export interface LineAmendmentEntry {
  resolutionLabel: string;
  date: string;
  item: BudgetAmendmentItem;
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
export class BudgetLineDetailsModalComponent {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);
  public app = inject(AppService);

  @Input() line!: BudgetLineItem;
  @Input() lineType: BudgetLineType = 'EXPENSE';
  @Input() budget?: AnnualBudget | null;
  @Input() categoryName?: string;
  @Input() year: number = new Date().getFullYear();

  get primaryName(): string {
    const isEn = this.app.currentLanguage === 'en';
    return (isEn ? this.line?.name?.en : this.line?.name?.pl) || this.line?.name?.pl || this.line?.name?.en || this.line?.code || '';
  }

  get secondaryName(): string {
    const isEn = this.app.currentLanguage === 'en';
    const other = (isEn ? this.line?.name?.pl : this.line?.name?.en) || '';
    return other && other !== this.primaryName ? other : '';
  }

  get basePlannedAmount(): number {
    return Number(this.line?.budgetedAmount ?? this.line?.plannedAmount) || 0;
  }

  get amendmentsDelta(): number {
    return Number(this.line?.amendmentsDelta) || 0;
  }

  get currentPlannedAmount(): number {
    return Number(this.line?.plannedAmount ?? (this.basePlannedAmount + this.amendmentsDelta)) || 0;
  }

  get actualAmount(): number {
    return Number(this.line?.actualAmount) || 0;
  }

  get executionPercentage(): number | null {
    if (this.line?.executionPercentage !== undefined && this.line?.executionPercentage !== null) {
      return Number(this.line.executionPercentage);
    }
    if (this.currentPlannedAmount === 0) return null;
    return Math.round((this.actualAmount / this.currentPlannedAmount) * 1000) / 10;
  }

  get hasDescriptionsOrNotes(): boolean {
    return Boolean(
      this.line?.description?.pl?.trim() ||
      this.line?.description?.en?.trim() ||
      this.line?.notes?.trim()
    );
  }

  get lineAmendmentsHistory(): LineAmendmentEntry[] {
    const codeLower = (this.line?.code || '').trim().toLowerCase();
    if (!codeLower || !this.budget?.amendments?.length) return [];

    const entries: LineAmendmentEntry[] = [];
    for (const am of this.budget.amendments as BudgetAmendment[]) {
      if (am.status === 'REJECTED') continue;
      for (const it of am.items || []) {
        const itCode = (it.budgetCode || it.lineCode || '').trim().toLowerCase();
        if (itCode !== codeLower) continue;
        if (it.type && this.lineType && it.type !== this.lineType) continue;

        const prev = Number(it.previousAmount ?? it.currentAmount) || 0;
        const prop = Number(it.newAmount ?? it.proposedAmount) || 0;
        const delta = Number(it.difference ?? it.deltaAmount ?? (prop - prev)) || 0;
        entries.push({
          resolutionLabel: am.resolutionNumber || am.amendmentNumber || '',
          date: (am.adoptedDate || am.date || '').substring(0, 10),
          item: it,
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

  public async copyCode(): Promise<void> {
    const code = (this.line?.code || '').trim();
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
    this.modalCtrl.dismiss({ openLinkedItems: true });
  }

  public dismiss(): void {
    this.modalCtrl.dismiss();
  }
}
