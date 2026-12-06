import {
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  OnInit,
  Output,
  SimpleChanges,
  inject
} from '@angular/core';
import { isFinancesDesktopViewport } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-finances-split-workspace',
  templateUrl: './finances-split-workspace.component.html',
  styleUrls: ['./finances-split-workspace.component.scss']
})
export class FinancesSplitWorkspaceComponent implements OnInit, OnChanges {
  private hostElRef = inject(ElementRef);

  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  @Output() viewportShrink = new EventEmitter<void>();

  public topOffsetPx: number = 58;
  public bottomOffsetPx: number = 0;

  ngOnInit(): void {
    this.measureBounds();
  }

  ngOnChanges(_changes: SimpleChanges): void {
    this.measureBounds();
  }

  @HostListener('window:resize')
  public onWindowResize(): void {
    if (!isFinancesDesktopViewport()) {
      this.viewportShrink.emit();
      return;
    }
    this.measureBounds();
  }

  public measureBounds(): void {
    const ionContentEl = this.hostElRef.nativeElement?.closest?.('ion-content');
    const ionPageEl = this.hostElRef.nativeElement?.closest?.('.ion-page');
    const contentRect = ionContentEl?.getBoundingClientRect?.();
    const pageRect = ionPageEl?.getBoundingClientRect?.();

    if (contentRect && pageRect && contentRect.height > 100) {
      // .ion-page uses CSS containment, making it the containing block for position: fixed children
      this.topOffsetPx = Math.max(0, Math.round(contentRect.top - pageRect.top));
      this.bottomOffsetPx = Math.max(0, Math.round(pageRect.bottom - contentRect.bottom));
    } else if (contentRect && contentRect.height > 100) {
      this.topOffsetPx = Math.max(0, Math.round(contentRect.top));
      this.bottomOffsetPx = Math.max(0, Math.round(window.innerHeight - contentRect.bottom));
    } else {
      this.topOffsetPx = 58;
      this.bottomOffsetPx = 0;
    }
  }
}
