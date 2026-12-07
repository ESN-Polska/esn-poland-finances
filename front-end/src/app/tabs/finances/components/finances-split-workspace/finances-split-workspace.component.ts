import {
  AfterViewInit,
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
  inject
} from '@angular/core';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { isFinancesDesktopViewport } from '../../utils/finances-drawer.util';

@Component({
  selector: 'app-finances-split-workspace',
  templateUrl: './finances-split-workspace.component.html',
  styleUrls: ['./finances-split-workspace.component.scss']
})
export class FinancesSplitWorkspaceComponent implements OnInit, AfterViewInit, OnChanges, OnDestroy {
  private hostElRef = inject(ElementRef<HTMLElement>);
  private stateService = inject(FinancesStateService);

  @ViewChild('leftPane') private leftPaneRef?: ElementRef<HTMLElement>;

  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  @Input() activeRowDomId?: string;
  @Output() viewportShrink = new EventEmitter<void>();

  public topOffsetPx: number = 58;
  public bottomOffsetPx: number = 0;

  private workspaceYear: number = this.stateService.activeYear;
  private workspaceSubtab: string = this.stateService.activeSubtab;
  private trackedScrollTop: number = 0;
  private initialActiveRowDomId?: string;
  private lastKnownActiveRowDomId?: string;
  private latestTableAnchor?: { domId: string; offsetTop: number };

  ngOnInit(): void {
    this.workspaceYear = this.stateService.activeYear;
    this.workspaceSubtab = this.stateService.activeSubtab;
    this.trackedScrollTop = this.stateService.getLiveOuterScrollTop(this.workspaceSubtab, this.workspaceYear);
    if (this.activeRowDomId) {
      this.initialActiveRowDomId = this.activeRowDomId;
      this.lastKnownActiveRowDomId = this.activeRowDomId;
    }
    this.measureBounds();
  }

  ngAfterViewInit(): void {
    if (this.leftPaneMode === 'TABLE') {
      requestAnimationFrame(() => {
        this.applyLeftPaneScrollTop();
        this.captureLeftPaneState();
      });
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    this.measureBounds();
    if (changes['activeRowDomId'] && this.activeRowDomId) {
      if (!this.initialActiveRowDomId) {
        this.initialActiveRowDomId = this.activeRowDomId;
      }
      this.lastKnownActiveRowDomId = this.activeRowDomId;
    }
    if (changes['leftPaneMode'] && !changes['leftPaneMode'].firstChange) {
      const prev = changes['leftPaneMode'].previousValue;
      const curr = changes['leftPaneMode'].currentValue;
      if (prev === 'PREVIEW' && curr === 'TABLE') {
        requestAnimationFrame(() => {
          this.applyLeftPaneScrollTop();
          this.captureLeftPaneState();
        });
      }
    }
  }

  ngOnDestroy(): void {
    if (this.leftPaneMode === 'TABLE') {
      this.captureLeftPaneState();
    }
    const currentActiveRow =
      this.activeRowDomId ||
      this.lastKnownActiveRowDomId ||
      this.hostElRef.nativeElement?.querySelector?.('.activeDesktopRow')?.id ||
      undefined;
    const activeRowChangedInPreview =
      this.leftPaneMode === 'PREVIEW' &&
      Boolean(currentActiveRow) &&
      currentActiveRow !== this.initialActiveRowDomId;

    this.stateService.requestPostWorkspaceScrollRestore({
      subtab: this.workspaceSubtab,
      year: this.workspaceYear,
      scrollTop: this.trackedScrollTop,
      anchorDomId:
        this.leftPaneMode === 'TABLE' && this.trackedScrollTop > 40 ? this.latestTableAnchor?.domId : undefined,
      anchorOffsetTop:
        this.leftPaneMode === 'TABLE' && this.trackedScrollTop > 40 ? this.latestTableAnchor?.offsetTop : undefined,
      focusActiveRowDomId: activeRowChangedInPreview ? currentActiveRow : undefined
    });
  }

  public onLeftPaneScroll(): void {
    if (this.leftPaneMode !== 'TABLE') return;
    this.captureLeftPaneState();
  }

  private captureLeftPaneState(): void {
    const el = this.leftPaneRef?.nativeElement;
    if (!el || el.scrollHeight <= el.clientHeight + 2) return;

    this.trackedScrollTop = Math.max(0, Math.round(el.scrollTop || 0));
    if (this.trackedScrollTop <= 40) {
      this.latestTableAnchor = undefined;
      return;
    }

    const paneRect = el.getBoundingClientRect();
    const candidates = el.querySelectorAll('[id]');
    for (let i = 0; i < candidates.length; i++) {
      const node = candidates[i] as HTMLElement;
      if (!node.id) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > paneRect.top + 8 && rect.top < paneRect.bottom) {
        this.latestTableAnchor = {
          domId: node.id,
          offsetTop: Math.round(rect.top - paneRect.top)
        };
        return;
      }
    }
  }

  private applyLeftPaneScrollTop(): void {
    const el = this.leftPaneRef?.nativeElement;
    if (!el || this.trackedScrollTop <= 0) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll > 0) {
      el.scrollTop = Math.min(this.trackedScrollTop, maxScroll);
    }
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
