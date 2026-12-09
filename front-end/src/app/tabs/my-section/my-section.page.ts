import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule, ToastController } from '@ionic/angular';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { SectionSubAccount } from '@models/subledgers.model';
import { formatNip } from '@models/nip.util';
import { AppService } from '../../app.service';
import { copyTextToClipboard } from '../../utils/clipboard-utils';
import {
  AssignedContextsService,
  AssignedSectionContext,
  ScopedContextItem
} from '../../services/assigned-contexts.service';
import { FinanceNumberPipe } from '../finances/pipes/finance-number.pipe';
import { ScopedItemsListComponent } from '../../components/scoped-items-list.component';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, IonicModule, TranslateModule, FinanceNumberPipe, ScopedItemsListComponent],
  selector: 'app-my-section',
  templateUrl: './my-section.page.html',
  styleUrls: ['./my-section.page.scss']
})
export class MySectionPage implements OnInit {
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

  private applySectionContexts(sections: AssignedSectionContext[]): void {
    this.contexts = sections;
    if (this.contexts.length > 0) {
      const keepExisting = this.contexts.find(
        (c) => c.sectionCode.toLowerCase() === this.selectedSectionCode.toLowerCase()
      );
      const picked = keepExisting || this.contexts[0];
      this.selectedSectionCode = picked.sectionCode;
      this.selectedYear = picked.selectedYear || picked.availableYears[0] || new Date().getFullYear();
      this.activeSection = picked.section;
    } else {
      this.selectedSectionCode = '';
      this.activeSection = undefined;
      this.balanceItems = [];
      this.documentItems = [];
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
      this.applySectionContexts(items);
      this.loading = false;
      if (this.contexts.length > 0) {
        await this.loadItemsForActiveSelection({ silent, forceRefresh });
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
    this.selectedSectionCode = newSectionCode;
    const ctx = this.activeContext;
    if (!ctx) return;
    const targetYear = ctx.availableYears.includes(this.selectedYear)
      ? this.selectedYear
      : ctx.selectedYear || ctx.availableYears[0];
    this.selectedYear = targetYear;
    await this.reloadSelectedYearContext();
  }

  public async onYearChange(newYear: number): Promise<void> {
    this.selectedYear = Number(newYear);
    await this.reloadSelectedYearContext();
  }

  private async reloadSelectedYearContext(): Promise<void> {
    if (!this.selectedSectionCode || !this.selectedYear) return;
    this.loadingItems = true;
    try {
      const [ctxRes, itemsRes] = await Promise.all([
        this.contextsService.fetchContexts({
          sectionCode: this.selectedSectionCode,
          year: this.selectedYear,
          previewAll: this.previewAll
        }),
        this.contextsService.fetchSectionItems(
          this.selectedSectionCode,
          this.selectedYear,
          this.previewAll
        )
      ]);
      this.contexts = ctxRes.sections || [];
      this.activeSection = this.activeContext?.section;
      this.balanceItems = itemsRes.balanceItems || [];
      this.documentItems = itemsRes.documentItems || [];
    } finally {
      this.loadingItems = false;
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
