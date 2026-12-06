import { Component, ElementRef, EventEmitter, HostListener, Input, Output, inject } from '@angular/core';

const BLOCKING_OVERLAY_SELECTOR =
  'ion-modal, ion-alert, ion-popover, ion-action-sheet, ion-loading, ion-picker, ion-menu.show-menu';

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

  @Output() leftPaneModeChange = new EventEmitter<'TABLE' | 'PREVIEW'>();
  @Output() navigate = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() closeClicked = new EventEmitter<void>();
  @Output() saveClicked = new EventEmitter<void>();

  @HostListener('window:keydown.escape', ['$event'])
  public onEscapeKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || this.isSaving) {
      return;
    }
    const hostEl = this.hostElRef.nativeElement;
    if (!hostEl || hostEl.getClientRects().length === 0) {
      return;
    }
    const overlays = Array.from(document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR));
    if (overlays.some((el) => !el.classList.contains('overlay-hidden'))) {
      return;
    }
    event.preventDefault();
    this.closeClicked.emit();
  }
}
