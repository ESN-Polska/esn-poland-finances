import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { FinancesDrawerEditor } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-amendment-removal-modal',
  templateUrl: './amendment-removal-modal.component.html',
  styleUrls: ['./amendment-removal-modal.component.scss']
})
export class AmendmentRemovalModalComponent implements OnInit, OnChanges, FinancesDrawerEditor {
  private modalCtrl = inject(ModalController);

  @Input() targetKind: 'LINE' | 'GROUP' | 'CATEGORY' = 'LINE';
  @Input() code: string = '';
  @Input() name: string = '';
  @Input() childCount: number = 0;
  @Input() previousAmount: number = 0;
  @Input() initialJustification: string = '';
  @Input() editOnly: boolean = false;
  @Input() embeddedMode: boolean = false;

  @Output() savedRemoval = new EventEmitter<{ justification: string }>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();

  justification: string = '';
  private initialSnapshot: string = '';

  ngOnInit(): void {
    this.initFromInputs();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['code'] && !changes['code'].firstChange) ||
      (changes['name'] && !changes['name'].firstChange) ||
      (changes['targetKind'] && !changes['targetKind'].firstChange) ||
      (changes['initialJustification'] && !changes['initialJustification'].firstChange) ||
      (changes['editOnly'] && !changes['editOnly'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  private initFromInputs(): void {
    this.justification = this.initialJustification || '';
    this.initialSnapshot = (this.justification || '').trim();
  }

  public hasUnsavedChanges(): boolean {
    return (this.justification || '').trim() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    this.confirm();
    return true;
  }

  close(): void {
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss({ confirmed: false });
    }
  }

  confirm(): void {
    const clean = (this.justification || '').trim();
    this.initialSnapshot = clean;
    if (this.embeddedMode) {
      this.savedRemoval.emit({ justification: clean });
    } else {
      this.modalCtrl.dismiss({
        confirmed: true,
        justification: clean
      });
    }
  }
}
