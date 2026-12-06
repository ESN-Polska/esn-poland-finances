import {
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  SimpleChanges,
  ViewChild,
  forwardRef,
  inject
} from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { CdkConnectedOverlay, CdkOverlayOrigin, ConnectedPosition } from '@angular/cdk/overlay';
import { TranslateService } from '@ngx-translate/core';
import { AdvanceRecord } from '@models/subledgers.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';

@Component({
  selector: 'app-advance-select',
  templateUrl: './advance-select.component.html',
  styleUrls: ['./advance-select.component.scss'],
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => AdvanceSelectComponent),
      multi: true
    }
  ]
})
export class AdvanceSelectComponent implements OnInit, OnDestroy, OnChanges, ControlValueAccessor {
  private elementRef = inject(ElementRef);
  private translate = inject(TranslateService);

  @Input() advances: AdvanceRecord[] = [];
  @Input() placeholder: string = '';
  @Input() disabled: boolean = false;
  @Input() allowClear: boolean = true;
  @Input() loading: boolean = false;

  @Output() advanceSelected = new EventEmitter<AdvanceRecord | null>();

  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('triggerOrigin') triggerOrigin?: CdkOverlayOrigin;
  @ViewChild('dropdownPanel') dropdownPanel?: ElementRef<HTMLElement>;
  @ViewChild(CdkConnectedOverlay) connectedOverlay?: CdkConnectedOverlay;

  public value: string = '';
  public isOpen: boolean = false;
  public searchQuery: string = '';
  public overlayMinWidth: number = 360;

  public readonly overlayPositions: ConnectedPosition[] = [
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 6 },
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 6 },
    { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -6 },
    { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -6 }
  ];

  private modifiedModalEl: HTMLElement | null = null;
  private modalHadDisableClass: boolean = false;
  private focusTimer?: ReturnType<typeof setTimeout>;
  private scrollCaptureHandler = (event: Event) => {
    if (!this.isOpen) return;
    const panelEl = this.dropdownPanel?.nativeElement;
    if (panelEl && event.target instanceof Node && panelEl.contains(event.target)) {
      return;
    }
    this.connectedOverlay?.overlayRef?.updatePosition();
  };

  private onChange: (value: string | undefined) => void = () => {};
  private onTouched: () => void = () => {};

  ngOnInit(): void {
    window.addEventListener('scroll', this.scrollCaptureHandler, true);
  }

  ngOnDestroy(): void {
    if (this.focusTimer) clearTimeout(this.focusTimer);
    this.setModalFocusTrapDisabled(false);
    window.removeEventListener('scroll', this.scrollCaptureHandler, true);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['advances'] && this.value) {
      // Nothing extra needed; selectedAdvance getter resolves dynamically from advances
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.isOpen) {
      this.setOpenState(false);
    }
  }

  writeValue(val: string | undefined): void {
    this.value = val || '';
  }

  registerOnChange(fn: (value: string | undefined) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabled = isDisabled;
    if (isDisabled && this.isOpen) {
      this.setOpenState(false);
    }
  }

  get selectedAdvance(): AdvanceRecord | undefined {
    if (!this.value) return undefined;
    return (this.advances || []).find((a) => a.id === this.value);
  }

  public getBalanceClass(adv: AdvanceRecord): 'positive' | 'zero' | 'over' {
    const rem = Number(adv.remainingBalance) || 0;
    if (rem > 0.005) return 'positive';
    if (rem < -0.005) return 'over';
    return 'zero';
  }

  get filteredAdvances(): AdvanceRecord[] {
    const query = normalizeSearchText((this.searchQuery || '').trim());
    const list = this.advances || [];
    if (!query) return list;

    return list.filter((adv) => {
      const remStr = (Number(adv.remainingBalance) || 0).toFixed(2);
      const payoutStr = (Number(adv.payoutGrossAmount) || 0).toFixed(2);
      return (
        matchesSearch(adv.advanceNumber, query) ||
        matchesSearch(adv.recipientName, query) ||
        matchesSearch(adv.purpose, query) ||
        matchesSearch(adv.budgetCode, query) ||
        matchesSearch(`${this.translate.instant('COMMON.ADVANCE')} ${adv.advanceNumber || ''}`, query) ||
        matchesSearch(remStr, query) ||
        matchesSearch(payoutStr, query)
      );
    });
  }

  private setModalFocusTrapDisabled(disable: boolean): void {
    if (disable) {
      if (this.modifiedModalEl) return;
      const modal = this.elementRef.nativeElement?.closest?.('ion-modal') as HTMLElement | null;
      if (modal) {
        this.modifiedModalEl = modal;
        this.modalHadDisableClass = modal.classList.contains('ion-disable-focus-trap');
        if (!this.modalHadDisableClass) {
          modal.classList.add('ion-disable-focus-trap');
        }
      }
      return;
    }

    if (this.modifiedModalEl) {
      if (!this.modalHadDisableClass) {
        this.modifiedModalEl.classList.remove('ion-disable-focus-trap');
      }
      this.modifiedModalEl = null;
      this.modalHadDisableClass = false;
    }
  }

  private setOpenState(nextOpen: boolean): void {
    if (this.isOpen === nextOpen) return;
    this.isOpen = nextOpen;
    this.setModalFocusTrapDisabled(nextOpen);

    if (nextOpen) {
      const triggerEl = this.triggerOrigin?.elementRef?.nativeElement as HTMLElement | undefined;
      const triggerWidth = triggerEl ? triggerEl.getBoundingClientRect().width : 360;
      const maxViewportWidth = Math.max(240, window.innerWidth - 24);
      this.overlayMinWidth = Math.min(Math.max(triggerWidth, 360), maxViewportWidth);
      this.searchQuery = '';
      this.onTouched();
    } else if (this.focusTimer) {
      clearTimeout(this.focusTimer);
      this.focusTimer = undefined;
    }
  }

  public onOverlayAttach(): void {
    if (!this.isOpen) return;
    this.setModalFocusTrapDisabled(true);
    this.connectedOverlay?.overlayRef?.updatePosition();
    if (this.focusTimer) clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => {
      if (!this.isOpen) return;
      this.searchInput?.nativeElement?.focus({ preventScroll: true });
    }, 0);
  }

  public onOverlayDetach(): void {
    this.setOpenState(false);
  }

  public toggleOpen(): void {
    if (this.disabled) return;
    this.setOpenState(!this.isOpen);
  }

  public selectAdvance(adv: AdvanceRecord): void {
    this.value = adv.id;
    this.onChange(adv.id);
    this.advanceSelected.emit(adv);
    this.setOpenState(false);
    this.searchQuery = '';
  }

  public clearSelection(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.value = '';
    this.onChange(undefined);
    this.advanceSelected.emit(null);
  }

  public onOverlayOutsideClick(event: MouseEvent): void {
    const triggerEl = this.triggerOrigin?.elementRef?.nativeElement as HTMLElement | undefined;
    if (triggerEl && event.target instanceof Node && triggerEl.contains(event.target)) {
      return;
    }
    this.setOpenState(false);
  }
}
