import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DynamicBudgetGroup } from '@models/annual-budget.model';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-budget-group-modal',
  templateUrl: './budget-group-modal.component.html',
  styleUrls: ['./budget-group-modal.component.scss']
})
export class BudgetGroupModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  @Input() group?: DynamicBudgetGroup;
  @Input() categoryName: string = '';
  @Input() isNew: boolean = true;
  @Input() embeddedMode: boolean = false;

  @Output() savedGroup = new EventEmitter<DynamicBudgetGroup>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  private initialSnapshot: string = '';

  namePl: string = '';
  nameEn: string = '';
  descriptionPl: string = '';
  descriptionEn: string = '';
  notes: string = '';

  ngOnInit(): void {
    this.initFromInputs();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['group'] && !changes['group'].firstChange) ||
      (changes['isNew'] && !changes['isNew'].firstChange) ||
      (changes['categoryName'] && !changes['categoryName'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    if (this.group) {
      this.namePl = this.group.name?.pl || '';
      this.nameEn = this.group.name?.en || '';
      this.descriptionPl = this.group.description?.pl || '';
      this.descriptionEn = this.group.description?.en || '';
      this.notes = this.group.notes || '';
    } else {
      this.namePl = '';
      this.nameEn = '';
      this.descriptionPl = '';
      this.descriptionEn = '';
      this.notes = '';
    }
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      namePl: (this.namePl || '').trim(),
      nameEn: (this.nameEn || '').trim(),
      descriptionPl: (this.descriptionPl || '').trim(),
      descriptionEn: (this.descriptionEn || '').trim(),
      notes: (this.notes || '').trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  close(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss();
    }
  }

  async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    const trimmedPl = this.namePl?.trim();
    const trimmedEn = this.nameEn?.trim();

    if (!trimmedPl && !trimmedEn) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.MODALS.BUDGET_GROUP.NAME_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return false;
    }

    const updatedGroup: DynamicBudgetGroup = {
      id: this.group?.id || `grp_${Date.now()}`,
      name: {
        pl: trimmedPl || trimmedEn,
        en: trimmedEn || trimmedPl
      },
      description: {
        pl: this.descriptionPl?.trim() || '',
        en: this.descriptionEn?.trim() || ''
      },
      notes: this.notes?.trim() || '',
      displayOrder: this.group?.displayOrder ?? 0,
      items: this.group?.items || []
    };

    this.initialSnapshot = this.buildSnapshot();
    if (this.embeddedMode) {
      this.savedGroup.emit(updatedGroup);
    } else {
      this.modalCtrl.dismiss({ group: updatedGroup });
    }
    return true;
  }
}
