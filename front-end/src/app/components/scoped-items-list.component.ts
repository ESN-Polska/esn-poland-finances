import { Component, Input, OnChanges, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule } from '@ionic/angular';
import { TranslateModule } from '@ngx-translate/core';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { getWarsawTodayIso } from '../utils/nbp-currency.util';
import { AppDatePipe } from '../pipes/app-date.pipe';
import { FinanceNumberPipe } from '../tabs/finances/pipes/finance-number.pipe';
import { ContextItemKind, SanitizedItemAttachment, ScopedContextItem } from '../services/assigned-contexts.service';
import { AttachmentContextType } from '../common/media.service';
import { ProtectedAttachmentDirective } from '../common/protected-attachment.directive';

type IssuedPaymentFilterValue =
  | 'ALL'
  | 'OVERDUE'
  | 'PAID'
  | 'PARTIALLY_PAID'
  | 'DISCREPANCY'
  | 'UNPAID'
  | 'UNPAID_WITH_DEADLINE';

interface IssuedPaymentFilterOption {
  value: Exclude<IssuedPaymentFilterValue, 'ALL'>;
  labelKey: string;
}

const ISSUED_PAYMENT_FILTER_OPTIONS: IssuedPaymentFilterOption[] = [
  { value: 'OVERDUE', labelKey: 'FINANCES.DOCUMENTS.FILTER_OVERDUE' },
  { value: 'PAID', labelKey: 'FINANCES.DOCUMENTS.STATUS_PAID' },
  { value: 'PARTIALLY_PAID', labelKey: 'PORTAL.FILTER_PARTIALLY_PAID' },
  { value: 'DISCREPANCY', labelKey: 'FINANCES.DOCUMENTS.STATUS_DISCREPANCY' },
  { value: 'UNPAID', labelKey: 'FINANCES.DOCUMENTS.STATUS_UNPAID' },
  { value: 'UNPAID_WITH_DEADLINE', labelKey: 'FINANCES.DOCUMENTS.FILTER_UNPAID_WITH_DEADLINE' }
];

@Component({
  selector: 'app-scoped-items-list',
  standalone: true,
  imports: [CommonModule, FormsModule, IonicModule, TranslateModule, AppDatePipe, FinanceNumberPipe, ProtectedAttachmentDirective],
  template: `
    <div class="scopedCard">
      <div class="scopedHeader">
        <div class="scopedTitleGroup">
          <ion-icon [name]="icon"></ion-icon>
          <div>
            <h3>{{ title }}</h3>
            <p *ngIf="subtitle">{{ subtitle }}</p>
          </div>
          <span class="countChip" *ngIf="!loading">{{ filteredItems.length }}</span>
          <ion-skeleton-text *ngIf="loading" [animated]="true" style="width: 28px; height: 20px; border-radius: 999px; margin: 0;"></ion-skeleton-text>
        </div>

        <div class="scopedControls">
          <div class="filterChip" *ngIf="filterCode">
            <span>{{ filterCode }}</span>
            <button type="button" (click)="onClearCodeFilter && onClearCodeFilter()">
              <ion-icon name="close-circle"></ion-icon>
            </button>
          </div>

          <ion-select
            *ngIf="showTypeColumn && availableKinds.length > 1"
            interface="popover"
            class="kindSelect"
            [(ngModel)]="selectedKind"
          >
            <ion-select-option value="ALL">{{ 'PORTAL.FILTER_ALL_TYPES' | translate }}</ion-select-option>
            <ion-select-option *ngFor="let k of availableKinds" [value]="k">
              {{ getKindLabelKey(k) | translate }}
            </ion-select-option>
          </ion-select>

          <ion-select
            *ngIf="enableFlowFilter"
            interface="popover"
            class="kindSelect"
            [(ngModel)]="selectedFlowFilter"
          >
            <ion-select-option value="ALL">{{ 'PORTAL.FILTER_ALL_FLOWS' | translate }}</ion-select-option>
            <ion-select-option value="INFLOW">{{ 'PORTAL.FILTER_INFLOW' | translate }}</ion-select-option>
            <ion-select-option value="OUTFLOW">{{ 'PORTAL.FILTER_OUTFLOW' | translate }}</ion-select-option>
          </ion-select>

          <ion-select
            *ngIf="enableIssuedInvoiceFilters && availablePaymentFilters.length > 0"
            interface="popover"
            class="kindSelect"
            [(ngModel)]="selectedPaymentFilter"
          >
            <ion-select-option value="ALL">{{ 'PORTAL.FILTER_ALL_STATUSES' | translate }}</ion-select-option>
            <ion-select-option *ngFor="let opt of availablePaymentFilters" [value]="opt.value">
              {{ opt.labelKey | translate }}
            </ion-select-option>
          </ion-select>

          <ion-select
            *ngIf="enableIssuedInvoiceFilters"
            interface="popover"
            class="kindSelect"
            [(ngModel)]="selectedNipFilter"
          >
            <ion-select-option value="ALL">{{ 'PORTAL.FILTER_ALL_NIPS' | translate }}</ion-select-option>
            <ion-select-option value="SECTION">{{ 'FINANCES.SECTIONS.MATCH_SECTION_NIP' | translate }}</ion-select-option>
            <ion-select-option value="UNIVERSITY">{{ 'FINANCES.SECTIONS.MATCH_UNIVERSITY_NIP' | translate }}</ion-select-option>
          </ion-select>

          <div class="searchBox">
            <ion-icon name="search-outline"></ion-icon>
            <input
              type="text"
              [(ngModel)]="searchQuery"
              [placeholder]="'COMMON.SEARCH' | translate"
            />
            <button *ngIf="searchQuery" type="button" class="clearBtn" (click)="searchQuery = ''">
              <ion-icon name="close-circle"></ion-icon>
            </button>
          </div>
        </div>
      </div>

      <div class="tableWrapper" *ngIf="loading" aria-busy="true">
        <table class="scopedTable">
          <thead>
            <tr>
              <th style="width: 110px">{{ 'COMMON.DATE' | translate }}</th>
              <th style="width: 120px" *ngIf="showTypeColumn">{{ 'COMMON.TYPE' | translate }}</th>
              <th class="colPayStatus" style="width: 1%" *ngIf="paymentStatusDisplay === 'COLUMN'">{{ 'PORTAL.PAYMENT_STATUS_COL' | translate }}</th>
              <th>{{ 'PORTAL.DESCRIPTION_COL' | translate }}</th>
              <th style="width: 110px" *ngIf="showCodeColumn">{{ 'COMMON.CODE' | translate }}</th>
              <th style="text-align: right; width: 145px">{{ 'COMMON.AMOUNT' | translate }}</th>
              <th style="text-align: right; width: 84px">{{ 'PORTAL.FILES_COL' | translate }}</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let _ of skeletonRows" class="skeletonRow">
              <td class="colDate"><ion-skeleton-text [animated]="true" style="width: 78px; height: 14px;"></ion-skeleton-text></td>
              <td class="colType" *ngIf="showTypeColumn"><ion-skeleton-text [animated]="true" style="width: 86px; height: 22px; border-radius: 999px;"></ion-skeleton-text></td>
              <td class="colPayStatus" *ngIf="paymentStatusDisplay === 'COLUMN'"><ion-skeleton-text [animated]="true" style="width: 82px; height: 22px; border-radius: 999px;"></ion-skeleton-text></td>
              <td class="colTitle">
                <div class="skeletonTitleStack">
                  <ion-skeleton-text [animated]="true" style="width: 58%; height: 15px;"></ion-skeleton-text>
                  <ion-skeleton-text [animated]="true" style="width: 36%; height: 12px;"></ion-skeleton-text>
                </div>
              </td>
              <td class="colCode" *ngIf="showCodeColumn"><ion-skeleton-text [animated]="true" style="width: 68px; height: 22px; border-radius: 6px;"></ion-skeleton-text></td>
              <td class="colAmount"><ion-skeleton-text [animated]="true" style="width: 88px; height: 16px; margin-left: auto;"></ion-skeleton-text></td>
              <td class="colFiles"><ion-skeleton-text [animated]="true" style="width: 30px; height: 28px; border-radius: 8px; margin-left: auto;"></ion-skeleton-text></td>
            </tr>
          </tbody>
        </table>
      </div>

      <ng-container *ngIf="!loading">
        <div class="tableWrapper" *ngIf="filteredItems.length > 0; else emptyTpl">
        <table class="scopedTable">
          <thead>
            <tr>
              <th style="width: 110px">{{ 'COMMON.DATE' | translate }}</th>
              <th style="width: 120px" *ngIf="showTypeColumn">{{ 'COMMON.TYPE' | translate }}</th>
              <th class="colPayStatus" style="width: 1%" *ngIf="paymentStatusDisplay === 'COLUMN'">{{ 'PORTAL.PAYMENT_STATUS_COL' | translate }}</th>
              <th>{{ 'PORTAL.DESCRIPTION_COL' | translate }}</th>
              <th style="width: 110px" *ngIf="showCodeColumn">{{ 'COMMON.CODE' | translate }}</th>
              <th style="text-align: right; width: 145px">{{ 'COMMON.AMOUNT' | translate }}</th>
              <th style="text-align: right; width: 84px">{{ 'PORTAL.FILES_COL' | translate }}</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let item of filteredItems">
              <td class="colDate">{{ item.date ? (item.date | appDate) : '—' }}</td>
              <td class="colType" *ngIf="showTypeColumn">
                <span class="kindBadge" [class]="'kind-' + item.kind.toLowerCase()">
                  <ion-icon [name]="getKindIcon(item.kind)"></ion-icon>
                  <span>{{ getKindLabelKey(item.kind) | translate }}</span>
                </span>
              </td>
              <td class="colPayStatus" *ngIf="paymentStatusDisplay === 'COLUMN'">
                <div class="payStatusStack" *ngIf="item.paymentStatus">
                  <span
                    class="payBadge"
                    [class]="'pay-' + item.paymentStatus.toLowerCase()"
                  >
                    {{
                      getPaymentStatusKey(item.paymentStatus)
                        | translate:{ paid: ((item.paidAmount || 0) | number:'1.2-2'), gross: ((item.grossAmount || 0) | number:'1.2-2'), currency: (item.currency || 'PLN') }
                    }}
                  </span>
                  <div
                    class="dueDateHint"
                    *ngIf="(item.paymentStatus === 'UNPAID' || item.paymentStatus === 'PARTIALLY_PAID') && item.paymentDeadline"
                    [class.overdue]="isOverdue(item.paymentDeadline)"
                  >
                    <ion-icon name="time-outline"></ion-icon>
                    <span>{{ 'FINANCES.DOCUMENTS.FIELD_DUE_DATE' | translate }}: {{ item.paymentDeadline | appDate }}</span>
                  </div>
                </div>
              </td>
              <td class="colTitle">
                <div class="titleRow">
                  <strong>{{ item.title }}</strong>
                  <span
                    class="linkBadge"
                    *ngIf="item.linkSource && item.linkSource !== 'CODE'"
                    [class]="'link-' + item.linkSource.toLowerCase()"
                  >
                    {{ getLinkSourceKey(item.linkSource) | translate }}
                  </span>
                  <span
                    class="payBadge"
                    *ngIf="paymentStatusDisplay === 'CHIP' && item.paymentStatus"
                    [class]="'pay-' + item.paymentStatus.toLowerCase()"
                  >
                    {{
                      getPaymentStatusKey(item.paymentStatus)
                        | translate:{ paid: ((item.paidAmount || 0) | number:'1.2-2'), gross: ((item.grossAmount || 0) | number:'1.2-2'), currency: (item.currency || 'PLN') }
                    }}
                  </span>
                  <span
                    class="dueDateChipHint"
                    *ngIf="paymentStatusDisplay === 'CHIP' && (item.paymentStatus === 'UNPAID' || item.paymentStatus === 'PARTIALLY_PAID') && item.paymentDeadline"
                    [class.overdue]="isOverdue(item.paymentDeadline)"
                  >
                    <ion-icon name="time-outline"></ion-icon>
                    {{ 'FINANCES.DOCUMENTS.FIELD_DUE_DATE' | translate }}: {{ item.paymentDeadline | appDate }}
                  </span>
                </div>
                <div class="subRow" *ngIf="item.subtitle">{{ item.subtitle }}</div>
                <div class="linkedTxList" *ngIf="item.linkedTransactions?.length">
                  <div class="linkedTxRow" *ngFor="let lt of item.linkedTransactions">
                    <ion-icon name="return-down-forward-outline"></ion-icon>
                    <span class="ltDate">{{ lt.date ? (lt.date | appDate) : '—' }}</span>
                    <span class="ltTitle" [title]="lt.title">{{ lt.title }}</span>
                    <span class="ltAmount">
                      ({{ 'PORTAL.LINKED_TX_PREFIX' | translate }}: {{ lt.allocatedAmount | financeNumber:{ currency: lt.currency } }})
                    </span>
                  </div>
                </div>
              </td>
              <td class="colCode" *ngIf="showCodeColumn">
                <span class="codePill" *ngIf="item.matchedCode">{{ item.matchedCode }}</span>
              </td>
              <td
                class="colAmount"
                [class.rev]="item.flowType === 'REVENUE'"
                [class.exp]="item.flowType === 'EXPENSE'"
              >
                <div class="amtMain">
                  {{ getDisplaySignedAmount(item) | financeNumber:{ currency: item.currency, forceSign: forceSignForAmounts } }}
                </div>
                <div class="amtSub" *ngIf="item.currency === 'EUR' && item.amountPln !== 0">
                  ({{ item.amountPln | financeNumber:{ currency: 'PLN' } }})
                </div>
              </td>
              <td class="colFiles" [class.hasFiles]="!!item.attachments?.length">
                <ng-container *ngIf="item.attachments?.length; else noFilesTpl">
                  <div class="filesBtns">
                    <a
                      *ngFor="let att of item.attachments"
                      [href]="att.url || null"
                      [appProtectedAttachment]="att"
                      [attachmentContextType]="attachmentContextType"
                      [attachmentContextId]="attachmentContextId"
                      [attachmentItemKind]="item.kind"
                      [attachmentItemId]="item.id"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="fileBtn"
                      [title]="att.fileName || 'Document'"
                    >
                      <ion-icon [name]="isXmlAttachment(att) ? 'code-slash-outline' : 'document-outline'"></ion-icon>
                    </a>
                  </div>
                </ng-container>
                <ng-template #noFilesTpl><span class="mutedDash">—</span></ng-template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

        <ng-template #emptyTpl>
          <div class="emptyState">{{ emptyText }}</div>
        </ng-template>
      </ng-container>
    </div>
  `,
  styleUrls: ['./scoped-items-list.component.scss']
})
export class ScopedItemsListComponent implements OnChanges {
  @Input() title: string = '';
  @Input() subtitle: string = '';
  @Input() icon: string = 'list-outline';
  @Input() items: ScopedContextItem[] = [];
  @Input() emptyText: string = '';
  @Input() filterCode: string | null = null;
  @Input() onClearCodeFilter?: () => void;
  @Input() forceSignForAmounts: boolean = false;
  @Input() showCodeColumn: boolean = true;
  @Input() showTypeColumn: boolean = true;
  @Input() paymentStatusDisplay: 'CHIP' | 'COLUMN' | 'NONE' = 'CHIP';
  @Input() enableIssuedInvoiceFilters: boolean = false;
  @Input() enableFlowFilter: boolean = false;
  @Input() attachmentContextType?: AttachmentContextType;
  @Input() attachmentContextId?: string;
  @Input() loading: boolean = false;

  public readonly skeletonRows = [1, 2, 3, 4];
  public searchQuery: string = '';
  public selectedKind: 'ALL' | ContextItemKind = 'ALL';
  public selectedFlowFilter: 'ALL' | 'INFLOW' | 'OUTFLOW' = 'ALL';
  public selectedPaymentFilter: IssuedPaymentFilterValue = 'ALL';
  public selectedNipFilter: 'ALL' | 'SECTION' | 'UNIVERSITY' = 'ALL';
  public availablePaymentFilters: IssuedPaymentFilterOption[] = [];

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['items'] || changes['enableIssuedInvoiceFilters']) {
      this.availablePaymentFilters = this.enableIssuedInvoiceFilters
        ? ISSUED_PAYMENT_FILTER_OPTIONS.filter((opt) =>
            (this.items || []).some((item) => this.matchesPaymentFilter(item, opt.value))
          )
        : [];
      if (
        this.selectedPaymentFilter !== 'ALL' &&
        !this.availablePaymentFilters.some((opt) => opt.value === this.selectedPaymentFilter)
      ) {
        this.selectedPaymentFilter = 'ALL';
      }
    }
  }

  public setPaymentFilter(filter: IssuedPaymentFilterValue): void {
    this.selectedPaymentFilter = filter;
  }

  private matchesPaymentFilter(
    item: ScopedContextItem,
    filter: Exclude<IssuedPaymentFilterValue, 'ALL'>
  ): boolean {
    switch (filter) {
      case 'OVERDUE':
        return (
          (item.paymentStatus === 'UNPAID' || item.paymentStatus === 'PARTIALLY_PAID') &&
          this.isOverdue(item.paymentDeadline)
        );
      case 'UNPAID_WITH_DEADLINE':
        return (
          (item.paymentStatus === 'UNPAID' || item.paymentStatus === 'PARTIALLY_PAID') &&
          Boolean(String(item.paymentDeadline || '').trim())
        );
      default:
        return item.paymentStatus === filter;
    }
  }

  get availableKinds(): ContextItemKind[] {
    const seen = new Set<ContextItemKind>();
    for (const item of this.items || []) {
      seen.add(item.kind);
    }
    return Array.from(seen);
  }

  get filteredItems(): ScopedContextItem[] {
    const q = normalizeSearchText(this.searchQuery);
    const codeFilterLower = (this.filterCode || '').trim().toLowerCase();
    return (this.items || []).filter((item) => {
      if (this.showTypeColumn && this.selectedKind !== 'ALL' && item.kind !== this.selectedKind) return false;
      if (this.enableFlowFilter && this.selectedFlowFilter !== 'ALL') {
        const isInflow = item.flowType === 'REVENUE';
        if (this.selectedFlowFilter === 'INFLOW' && !isInflow) return false;
        if (this.selectedFlowFilter === 'OUTFLOW' && isInflow) return false;
      }
      if (this.enableIssuedInvoiceFilters) {
        if (this.selectedPaymentFilter !== 'ALL' && !this.matchesPaymentFilter(item, this.selectedPaymentFilter)) {
          return false;
        }
        if (this.selectedNipFilter === 'SECTION') {
          if (
            item.linkSource !== 'SECTION_NIP' &&
            item.linkSource !== 'BOTH_NIP' &&
            item.linkSource !== 'CODE_AND_NIP'
          ) {
            return false;
          }
        } else if (this.selectedNipFilter === 'UNIVERSITY') {
          if (item.linkSource !== 'UNIVERSITY_NIP' && item.linkSource !== 'BOTH_NIP') {
            return false;
          }
        }
      }
      if (codeFilterLower && (item.matchedCode || '').trim().toLowerCase() !== codeFilterLower) return false;
      if (!q) return true;
      const blob = [item.title, item.subtitle, item.matchedCode, item.date, item.paymentDeadline, item.displayAmount.toFixed(2)]
        .filter(Boolean)
        .join(' ');
      return matchesSearch(blob, q);
    });
  }

  getDisplaySignedAmount(item: ScopedContextItem): number {
    if (this.forceSignForAmounts) {
      return item.currency === 'PLN' ? item.amountPln : item.flowType === 'EXPENSE' ? -item.displayAmount : item.displayAmount;
    }
    return item.displayAmount;
  }

  isOverdue(deadline?: string): boolean {
    const clean = (deadline || '').trim().substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
    return clean < getWarsawTodayIso();
  }

  isXmlAttachment(att: SanitizedItemAttachment): boolean {
    const ct = (att?.contentType || '').toLowerCase();
    const fn = (att?.fileName || '').toLowerCase();
    return ct.includes('xml') || fn.endsWith('.xml');
  }

  getKindLabelKey(kind: ContextItemKind): string {
    switch (kind) {
      case 'DOCUMENT':
        return 'FINANCES.BUDGET.LINKED_FILTER_DOCUMENTS';
      case 'FISCAL_DAILY':
        return 'FINANCES.BUDGET.LINKED_FILTER_FISCAL';
      case 'TRANSACTION':
        return 'FINANCES.BUDGET.LINKED_FILTER_TRANSACTIONS';
      case 'DELEGATION':
        return 'FINANCES.BUDGET.LINKED_FILTER_DELEGATIONS';
      case 'ADVANCE':
        return 'FINANCES.BUDGET.LINKED_FILTER_ADVANCES';
      case 'TRANSFER':
        return 'FINANCES.BUDGET.LINKED_FILTER_INTERNAL_TRANSFERS';
    }
  }

  getKindIcon(kind: ContextItemKind): string {
    switch (kind) {
      case 'DOCUMENT':
        return 'document-text-outline';
      case 'FISCAL_DAILY':
        return 'receipt-outline';
      case 'TRANSACTION':
        return 'swap-horizontal-outline';
      case 'DELEGATION':
        return 'airplane-outline';
      case 'ADVANCE':
        return 'wallet-outline';
      case 'TRANSFER':
        return 'git-compare-outline';
    }
  }

  getPaymentStatusKey(status: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'DISCREPANCY'): string {
    switch (status) {
      case 'PAID':
        return 'FINANCES.DOCUMENTS.STATUS_PAID';
      case 'PARTIALLY_PAID':
        return 'FINANCES.DOCUMENTS.STATUS_PARTIALLY_PAID';
      case 'DISCREPANCY':
        return 'FINANCES.DOCUMENTS.STATUS_DISCREPANCY';
      default:
        return 'FINANCES.DOCUMENTS.STATUS_UNPAID';
    }
  }

  getLinkSourceKey(src: NonNullable<ScopedContextItem['linkSource']>): string {
    switch (src) {
      case 'SECTION_NIP':
        return 'FINANCES.SECTIONS.MATCH_SECTION_NIP';
      case 'UNIVERSITY_NIP':
        return 'FINANCES.SECTIONS.MATCH_UNIVERSITY_NIP';
      case 'BOTH_NIP':
        return 'FINANCES.SECTIONS.MATCH_BOTH_NIP';
      case 'CODE_AND_NIP':
        return 'PORTAL.MATCH_CODE_AND_NIP';
      default:
        return 'COMMON.CODE';
    }
  }
}
