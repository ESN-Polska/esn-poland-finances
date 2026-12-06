import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges } from '@angular/core';

@Component({
  selector: 'app-table-pagination',
  templateUrl: './table-pagination.component.html',
  styleUrls: ['./table-pagination.component.scss']
})
export class TablePaginationComponent implements OnChanges {
  @Input() page: number = 1;
  @Input() pageSize: number = 25;
  @Input() totalItems: number = 0;
  @Input() totalPages: number = 1;
  @Input() pageSizeOptions: number[] = [25, 50, 100];
  @Input() disabled: boolean = false;

  @Output() pageChange = new EventEmitter<number>();
  @Output() pageSizeChange = new EventEmitter<number>();

  pageInput: string = '1';

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['page'] || changes['totalPages']) {
      this.pageInput = String(this.page || 1);
    }
  }

  get rangeStart(): number {
    if (this.totalItems === 0) return 0;
    return (this.page - 1) * this.pageSize + 1;
  }

  get rangeEnd(): number {
    return Math.min(this.page * this.pageSize, this.totalItems);
  }

  get visiblePages(): Array<number | '...'> {
    const total = Math.max(1, this.totalPages);
    if (total <= 7) {
      return Array.from({ length: total }, (_, idx) => idx + 1);
    }

    const pages: Array<number | '...'> = [1];
    const start = Math.max(2, this.page - 1);
    const end = Math.min(total - 1, this.page + 1);

    if (start > 2) pages.push('...');
    for (let p = start; p <= end; p++) {
      pages.push(p);
    }
    if (end < total - 1) pages.push('...');
    pages.push(total);

    return pages;
  }

  goToPage(target: number): void {
    if (this.disabled) return;
    if (target < 1 || target > this.totalPages || target === this.page) return;
    this.pageChange.emit(target);
  }

  submitPageInput(): void {
    if (this.disabled) {
      this.pageInput = String(this.page || 1);
      return;
    }
    const maxPages = Math.max(1, Number(this.totalPages) || 1);
    const parsed = parseInt(String(this.pageInput || '').trim(), 10);
    if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
      this.pageInput = String(this.page || 1);
      return;
    }
    const clamped = Math.min(maxPages, Math.max(1, parsed));
    this.pageInput = String(clamped);
    if (clamped !== this.page) {
      this.pageChange.emit(clamped);
    }
  }

  onPageSizeChange(newSize: number | string): void {
    const parsed = Number(newSize);
    if (!parsed || parsed === this.pageSize || this.disabled) return;
    this.pageSizeChange.emit(parsed);
  }
}
