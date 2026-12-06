import { AfterViewInit, Directive, Input, NgZone, OnChanges, OnDestroy, QueryList, SimpleChanges } from '@angular/core';
import { CdkDrag, CdkDragHandle } from '@angular/cdk/drag-drop';
import { take } from 'rxjs';

/**
 * Links a CdkDragHandle inside an ngTemplateOutlet to its runtime CdkDrag
 * ancestor so pointer capture and `touch-action: none` stay scoped strictly
 * to the handle element instead of hijacking row touch scrolling.
 */
@Directive({
  selector: '[appTemplateDragHandle]'
})
export class FinancesTemplateDragHandleDirective implements AfterViewInit, OnChanges, OnDestroy {
  @Input('appTemplateDragHandle') dragHost?: CdkDrag | null;

  constructor(
    private readonly handle: CdkDragHandle,
    private readonly ngZone: NgZone
  ) {}

  ngAfterViewInit(): void {
    this.registerWithHost();
    // CdkDrag wires _handles inside ngZone.onStable; re-sync afterwards in case
    // it attaches after this handle view initializes.
    this.ngZone.onStable.pipe(take(1)).subscribe(() => {
      this.registerWithHost();
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['dragHost'] && !changes['dragHost'].firstChange) {
      const prev = changes['dragHost'].previousValue as CdkDrag | null | undefined;
      if (prev && prev !== this.dragHost) {
        this.unregisterFromHost(prev);
      }
      this.registerWithHost();
    }
  }

  ngOnDestroy(): void {
    if (this.dragHost) {
      this.unregisterFromHost(this.dragHost);
    }
  }

  private registerWithHost(): void {
    const host = this.dragHost as any;
    if (!host) return;

    (this.handle as any)._parentDrag = host;
    const handles: QueryList<CdkDragHandle> | undefined = host._handles;
    if (handles) {
      const current = handles.toArray();
      if (!current.includes(this.handle)) {
        handles.reset([...current, this.handle]);
        handles.notifyOnChanges();
      }
    }

    if (host._dragRef && typeof host._dragRef.withHandles === 'function') {
      const activeHandles = handles
        ? handles.filter((h) => (h as any)._parentDrag === host).map((h) => h.element)
        : [this.handle.element];
      host._dragRef.withHandles(activeHandles);
    }
  }

  private unregisterFromHost(hostRef: CdkDrag): void {
    const host = hostRef as any;
    if (!host) return;
    const handles: QueryList<CdkDragHandle> | undefined = host._handles;
    if (handles) {
      const filtered = handles.toArray().filter((h) => h !== this.handle);
      handles.reset(filtered);
      handles.notifyOnChanges();
    }
  }
}
