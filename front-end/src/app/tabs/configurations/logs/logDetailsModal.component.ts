import { Component, ElementRef, Input, OnChanges, OnInit, ViewChild } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { AuditLogEmailPreview, AuditLogFieldDiff, AuditLogRecord } from '@models/audit-log.model';

export interface DiffLineEntry {
  beforeText: string;
  afterText: string;
  beforeChanged: boolean;
  afterChanged: boolean;
  isUnchanged: boolean;
}

export interface ComputedFieldDiff {
  field: string;
  masked?: boolean;
  lines: DiffLineEntry[];
  changedLineCount: number;
  unchangedLineCount: number;
}

const MAX_LCS_CELLS = 120_000;

@Component({
  selector: 'app-log-details-modal',
  templateUrl: './logDetailsModal.component.html',
  styleUrls: ['./logDetailsModal.component.scss']
})
export class LogDetailsModalComponent implements OnInit, OnChanges {
  @Input() log!: AuditLogRecord;

  computedDiffs: ComputedFieldDiff[] = [];
  onlyChanges = false;
  showOnlyChangesToggle = false;
  showEmailHtml = true;

  @ViewChild('emailPreviewFrame')
  set emailPreviewFrameRef(el: ElementRef<HTMLIFrameElement> | undefined) {
    if (el?.nativeElement && this.log?.emailPreview?.html) {
      el.nativeElement.srcdoc = this.log.emailPreview.html;
    }
  }

  get emailPreview(): AuditLogEmailPreview | undefined {
    return this.log?.emailPreview;
  }

  toggleEmailHtml(): void {
    this.showEmailHtml = !this.showEmailHtml;
  }

  constructor(private modalCtrl: ModalController) {}

  ngOnInit(): void {
    this.rebuildDiffs();
  }

  ngOnChanges(): void {
    this.rebuildDiffs();
  }

  close(): void {
    this.modalCtrl.dismiss();
  }

  toggleOnlyChanges(): void {
    this.onlyChanges = !this.onlyChanges;
  }

  visibleLines(diff: ComputedFieldDiff): DiffLineEntry[] {
    if (!this.onlyChanges) {
      return diff.lines;
    }
    return diff.lines.filter(l => !l.isUnchanged);
  }

  private rebuildDiffs(): void {
    const changes: AuditLogFieldDiff[] = this.log?.changes || [];
    this.computedDiffs = changes.map(c => this.buildFieldDiff(c));
    let totalLines = 0;
    let totalUnchanged = 0;
    for (const d of this.computedDiffs) {
      totalLines += d.lines.length;
      totalUnchanged += d.unchangedLineCount;
    }
    this.showOnlyChangesToggle = totalLines > 10 && totalUnchanged > 0;
  }

  private buildFieldDiff(c: AuditLogFieldDiff): ComputedFieldDiff {
    const beforeLines = this.formatValue(c.before).split('\n');
    const afterLines = this.formatValue(c.after).split('\n');

    // Trim common prefix and suffix for O(n) fast path on large JSON arrays
    let start = 0;
    const minLen = Math.min(beforeLines.length, afterLines.length);
    while (start < minLen && beforeLines[start] === afterLines[start]) {
      start++;
    }

    let beforeEnd = beforeLines.length - 1;
    let afterEnd = afterLines.length - 1;
    while (beforeEnd >= start && afterEnd >= start && beforeLines[beforeEnd] === afterLines[afterEnd]) {
      beforeEnd--;
      afterEnd--;
    }

    const lines: DiffLineEntry[] = [];
    for (let i = 0; i < start; i++) {
      lines.push({
        beforeText: beforeLines[i],
        afterText: afterLines[i],
        beforeChanged: false,
        afterChanged: false,
        isUnchanged: true
      });
    }

    const midBefore = beforeLines.slice(start, beforeEnd + 1);
    const midAfter = afterLines.slice(start, afterEnd + 1);
    lines.push(...this.diffMiddleLines(midBefore, midAfter));

    for (let i = 1; i <= beforeLines.length - 1 - beforeEnd; i++) {
      const bLine = beforeLines[beforeEnd + i];
      const aLine = afterLines[afterEnd + i];
      lines.push({
        beforeText: bLine,
        afterText: aLine,
        beforeChanged: false,
        afterChanged: false,
        isUnchanged: true
      });
    }

    const unchangedLineCount = lines.filter(l => l.isUnchanged).length;
    const changedLineCount = lines.length - unchangedLineCount;

    return {
      field: c.field,
      masked: c.masked,
      lines,
      changedLineCount,
      unchangedLineCount
    };
  }

  private diffMiddleLines(a: string[], b: string[]): DiffLineEntry[] {
    if (a.length === 0 && b.length === 0) return [];
    if (a.length === 0) {
      return b.map(line => ({
        beforeText: '',
        afterText: line,
        beforeChanged: false,
        afterChanged: true,
        isUnchanged: false
      }));
    }
    if (b.length === 0) {
      return a.map(line => ({
        beforeText: line,
        afterText: '',
        beforeChanged: true,
        afterChanged: false,
        isUnchanged: false
      }));
    }

    // Fallback when diff block is very large to keep modal snappy
    if (a.length * b.length > MAX_LCS_CELLS) {
      return this.pairRemovedAndAdded(a, b);
    }

    const m = a.length;
    const n = b.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }

    const out: DiffLineEntry[] = [];
    let pendingRemoved: string[] = [];
    let pendingAdded: string[] = [];

    const flushPending = () => {
      if (pendingRemoved.length || pendingAdded.length) {
        out.push(...this.pairRemovedAndAdded(pendingRemoved, pendingAdded));
        pendingRemoved = [];
        pendingAdded = [];
      }
    };

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        flushPending();
        out.push({
          beforeText: a[i],
          afterText: b[j],
          beforeChanged: false,
          afterChanged: false,
          isUnchanged: true
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        pendingRemoved.push(a[i]);
        i++;
      } else {
        pendingAdded.push(b[j]);
        j++;
      }
    }
    while (i < m) {
      pendingRemoved.push(a[i++]);
    }
    while (j < n) {
      pendingAdded.push(b[j++]);
    }
    flushPending();

    return out;
  }

  private pairRemovedAndAdded(removed: string[], added: string[]): DiffLineEntry[] {
    const out: DiffLineEntry[] = [];
    const maxLen = Math.max(removed.length, added.length);
    for (let k = 0; k < maxLen; k++) {
      const hasB = k < removed.length;
      const hasA = k < added.length;
      const bText = hasB ? removed[k] : '';
      const aText = hasA ? added[k] : '';
      const same = hasB && hasA && bText === aText;
      out.push({
        beforeText: bText,
        afterText: aText,
        beforeChanged: !same && hasB,
        afterChanged: !same && hasA,
        isUnchanged: same
      });
    }
    return out;
  }

  formatValue(val: unknown): string {
    if (val === undefined) return '—';
    if (val === null) return 'null';
    if (typeof val === 'string') return val === '' ? '""' : val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }

  get metadataJson(): string {
    if (!this.log?.metadata) return '';
    try {
      return JSON.stringify(this.log.metadata, null, 2);
    } catch {
      return '';
    }
  }

  get expiresAtIso(): string | null {
    if (!this.log?.expiresAt) return null;
    return new Date(this.log.expiresAt * 1000).toISOString();
  }
}
