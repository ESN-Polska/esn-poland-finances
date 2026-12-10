import { Component, OnInit, ViewChild, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule, ToastController } from '@ionic/angular';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { SectionOverdueSummary, SectionSubAccount, computeSectionOverdueSummary } from '@models/subledgers.model';
import { formatNip } from '@models/nip.util';
import { AppService } from '../../app.service';
import { copyTextToClipboard } from '../../utils/clipboard-utils';
import { getWarsawTodayIso } from '../../utils/nbp-currency.util';
import {
  AssignedContextsService,
  AssignedSectionContext,
  ScopedContextItem
} from '../../services/assigned-contexts.service';
import { FinanceNumberPipe } from '../finances/pipes/finance-number.pipe';
import { formatExportAmount } from '../finances/utils/finances-table-export.util';
import { ScopedItemsListComponent } from '../../components/scoped-items-list.component';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, IonicModule, TranslateModule, FinanceNumberPipe, ScopedItemsListComponent],
  selector: 'app-my-section',
  templateUrl: './my-section.page.html',
  styleUrls: ['./my-section.page.scss']
})
export class MySectionPage implements OnInit {
  @ViewChild('issuedDocsList') issuedDocsListRef?: ScopedItemsListComponent;

  public contextsService = inject(AssignedContextsService);
  private app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  public loading: boolean = true;
  public loadingItems: boolean = false;
  public previewAll: boolean = false;
  public readonly skeletonKpiTiles = [1, 2, 3, 4];

  public contexts: AssignedSectionContext[] = [];
  public selectedSectionCode: string = '';
  public selectedYear: number = new Date().getFullYear();
  public activeSection?: SectionSubAccount;

  public balanceItems: ScopedContextItem[] = [];
  public documentItems: ScopedContextItem[] = [];

  ngOnInit(): void {
    this.previewAll = this.contextsService.canUserPreviewAll && this.contextsService.isAdminPreviewEnabled('SECTION');
    const saved = this.contextsService.getSectionSelection();
    if (saved?.sectionCode) {
      this.selectedSectionCode = saved.sectionCode;
      if (saved.year) {
        this.selectedYear = saved.year;
      }
    }
    void this.loadInitial();
  }

  ionViewWillEnter(): void {
    const isStale = this.contextsService.consumePortalStale('SECTION');
    if (!this.loading && (isStale || this.contexts.length === 0)) {
      void this.loadInitial({
        silent: isStale && this.contexts.length > 0,
        forceRefresh: isStale
      });
    }
  }

  public get canPreviewAll(): boolean {
    return this.contextsService.canUserPreviewAll;
  }

  public get activeContext(): AssignedSectionContext | undefined {
    return this.contexts.find(
      (c) => c.sectionCode.toLowerCase() === (this.selectedSectionCode || '').toLowerCase()
    );
  }

  public get availableYears(): number[] {
    return this.activeContext?.availableYears || [];
  }

  public formatNipDisplay(nip: string): string {
    return formatNip(nip);
  }

  public get activeOverdueSummary(): SectionOverdueSummary {
    return this.getOverdueSummaryForSection(this.activeSection);
  }

  private getOverdueSummaryForSection(sec?: SectionSubAccount): SectionOverdueSummary {
    if (!sec) return { overdueCount: 0, overdueAmountPln: 0 };
    if (Array.isArray(sec.issuedDocsPendingDeadlines)) {
      return computeSectionOverdueSummary(sec.issuedDocsPendingDeadlines, getWarsawTodayIso());
    }
    return {
      overdueCount: Number(sec.overdueIssuedDocsCount) || 0,
      overdueAmountPln: Number(sec.overdueIssuedDocsAmountPln) || 0
    };
  }

  public formatPlnAmount(amount: number): string {
    return formatExportAmount(
      amount,
      'PLN',
      this.app.numberFormatLocale,
      this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD'
    );
  }

  public showOverdueIssuedInvoices(): void {
    this.issuedDocsListRef?.setPaymentFilter('OVERDUE');
    setTimeout(() => {
      const el = document.getElementById('my-section-issued-docs');
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 30);
  }

  public async copyChipValue(value: string | undefined, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const clean = (value || '').trim();
    if (!clean) return;
    const copied = await copyTextToClipboard(clean);
    if (!copied) return;
    const toast = await this.toastCtrl.create({
      message: this.translate.instant('COMMON.VALUE_COPIED', { value: clean }),
      duration: 1800,
      color: 'success'
    });
    await toast.present();
  }

  private applySectionContexts(sections: AssignedSectionContext[]): number {
    this.contexts = sections;
    if (this.contexts.length > 0) {
      const keepExisting = this.contexts.find(
        (c) => c.sectionCode.toLowerCase() === (this.selectedSectionCode || '').toLowerCase()
      );
      const picked = keepExisting || this.contexts[0];
      this.selectedSectionCode = picked.sectionCode;
      this.selectedYear =
        keepExisting && picked.availableYears.includes(this.selectedYear)
          ? this.selectedYear
          : picked.selectedYear || picked.availableYears[0] || new Date().getFullYear();
      this.activeSection = picked.section;
      this.contextsService.setSectionSelection(this.selectedSectionCode, this.selectedYear);
      return picked.selectedYear;
    } else {
      this.selectedSectionCode = '';
      this.activeSection = undefined;
      this.balanceItems = [];
      this.documentItems = [];
      this.contextsService.setSectionSelection('');
      return 0;
    }
  }

  public async loadInitial(options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    const silent = Boolean(options?.silent);
    const forceRefresh = Boolean(options?.forceRefresh);
    try {
      const { items, previewAll } = await this.contextsService.loadPortalContexts<AssignedSectionContext>({
        scope: 'SECTION',
        currentPreviewAll: this.previewAll,
        hasAnyKey: 'hasAnySections',
        listKey: 'sections',
        forceRefresh,
        onBeforeFetch: () => {
          if (!silent) {
            this.loading = true;
          }
        }
      });
      this.previewAll = previewAll;
      const defaultCtxYear = this.applySectionContexts(items);
      this.loading = false;
      if (this.contexts.length > 0) {
        if (defaultCtxYear && this.selectedYear && this.selectedYear !== defaultCtxYear) {
          await this.reloadSelectedYearContext({ silent, forceRefresh });
        } else {
          await this.loadItemsForActiveSelection({ silent, forceRefresh });
        }
      }
    } finally {
      this.loading = false;
    }
  }

  public async onTogglePreviewAll(enabled?: boolean): Promise<void> {
    if (typeof enabled === 'boolean') {
      this.previewAll = enabled;
    }
    this.contextsService.setAdminPreviewEnabled('SECTION', this.previewAll);
    if (this.previewAll) {
      await this.loadInitial();
      return;
    }
    await this.loadInitial();
    if (this.contexts.length === 0) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('PORTAL.TAB_HIDDEN_RESTORE_SECTION'),
        duration: 4000,
        color: 'medium',
        position: 'bottom'
      });
      await toast.present();
      this.app.goTo(['/t/home']);
    }
  }

  public async onSectionChange(newSectionCode: string): Promise<void> {
    if (!newSectionCode || newSectionCode === this.selectedSectionCode) return;
    this.selectedSectionCode = newSectionCode;
    this.issuedDocsListRef?.setPaymentFilter('ALL');
    const ctx = this.activeContext;
    if (!ctx) return;
    const targetYear = ctx.availableYears.includes(this.selectedYear)
      ? this.selectedYear
      : ctx.selectedYear || ctx.availableYears[0];
    this.selectedYear = targetYear;
    this.contextsService.setSectionSelection(this.selectedSectionCode, this.selectedYear);
    await this.reloadSelectedYearContext();
  }

  public async onYearChange(newYear: number): Promise<void> {
    const numericYear = Number(newYear);
    if (!numericYear || numericYear === this.selectedYear) return;
    this.selectedYear = numericYear;
    this.issuedDocsListRef?.setPaymentFilter('ALL');
    this.contextsService.setSectionSelection(this.selectedSectionCode, this.selectedYear);
    await this.reloadSelectedYearContext();
  }

  private async reloadSelectedYearContext(options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    if (!this.selectedSectionCode || !this.selectedYear) return;
    if (!options?.silent) {
      this.loadingItems = true;
    }
    try {
      const forceRefresh = Boolean(options?.forceRefresh);
      const [ctxRes, itemsRes] = await Promise.all([
        this.contextsService.fetchContexts({
          sectionCode: this.selectedSectionCode,
          year: this.selectedYear,
          previewAll: this.previewAll,
          forceRefresh
        }),
        this.contextsService.fetchSectionItems(
          this.selectedSectionCode,
          this.selectedYear,
          this.previewAll,
          forceRefresh
        )
      ]);
      this.contexts = ctxRes.sections || [];
      this.activeSection = this.activeContext?.section;
      this.balanceItems = itemsRes.balanceItems || [];
      this.documentItems = itemsRes.documentItems || [];
    } finally {
      if (!options?.silent) {
        this.loadingItems = false;
      }
    }
  }

  private async loadItemsForActiveSelection(options?: { silent?: boolean; forceRefresh?: boolean }): Promise<void> {
    if (!this.selectedSectionCode || !this.selectedYear) return;
    if (!options?.silent) {
      this.loadingItems = true;
    }
    try {
      const itemsRes = await this.contextsService.fetchSectionItems(
        this.selectedSectionCode,
        this.selectedYear,
        this.previewAll,
        Boolean(options?.forceRefresh)
      );
      this.balanceItems = itemsRes.balanceItems || [];
      this.documentItems = itemsRes.documentItems || [];
    } finally {
      if (!options?.silent) {
        this.loadingItems = false;
      }
    }
  }
}
