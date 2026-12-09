import { Component, ElementRef, EventEmitter, HostListener, Input, Output, inject } from '@angular/core';
import { isFinancesShortcutTargetActive } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-finances-drawer-shell',
  templateUrl: './finances-drawer-shell.component.html',
  styleUrls: ['./finances-drawer-shell.component.scss']
})
export class FinancesDrawerShellComponent {
  private hostElRef = inject(ElementRef<HTMLElement>);

  @Input() title: string = '';
  @Input() badge: string = '';
  @Input() isDirty: boolean = false;

  @Input() showPaneSwitch: boolean = false;
  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';

  @Input() showNavigation: boolean = false;
  @Input() hasPrev: boolean = false;
  @Input() hasNext: boolean = false;

  @Input() canEdit: boolean = true;
  @Input() isSaving: boolean = false;
  @Input() canSubmit: boolean = true;
  @Input() showSaveButton: boolean = true;
  @Input() saveLabel: string = '';
  @Input() canDuplicate: boolean = false;

  @Input() showFlagToggle: boolean = false;
  @Input() isFlagged: boolean = false;
  @Input() flagDisabled: boolean = false;

  @Input() showBackButton: boolean = false;
  @Input() backTitle: string = '';

  @Output() leftPaneModeChange = new EventEmitter<'TABLE' | 'PREVIEW'>();
  @Output() navigate = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() flagToggled = new EventEmitter<void>();
  @Output() backClicked = new EventEmitter<void>();
  @Output() closeClicked = new EventEmitter<void>();
  @Output() saveClicked = new EventEmitter<void>();
  @Output() duplicateClicked = new EventEmitter<void>();

  private isDrawerActiveOnScreen(): boolean {
    return isFinancesShortcutTargetActive(this.hostElRef.nativeElement);
  }

  @HostListener('window:keydown.escape', ['$event'])
  public onEscapeKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || this.isSaving) {
      return;
    }
    if (!this.isDrawerActiveOnScreen()) {
      return;
    }
    event.preventDefault();
    this.closeClicked.emit();
  }

  @HostListener('window:keydown', ['$event'])
  public onWindowKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (!this.isDrawerActiveOnScreen()) return;

    const key = event.key.toLowerCase();
    if (key === 's') {
      event.preventDefault();
      if (this.showSaveButton && this.canEdit && this.canSubmit && !this.isSaving) {
        this.saveClicked.emit();
      }
      return;
    }

    if (key === 'd' && this.canDuplicate) {
      event.preventDefault();
      if (this.canEdit && !this.isSaving) {
        this.duplicateClicked.emit();
      }
    }
  }
}
