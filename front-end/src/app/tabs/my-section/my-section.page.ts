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
    if (!this.loading && this.contexts.length === 0) {
      void this.loadInitial();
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

  public async loadInitial(): Promise<void> {
    const adminPreviewPreferred =
      !this.previewAll &&
      this.canPreviewAll &&
      this.contextsService.isAdminPreviewEnabled('SECTION') &&
      Boolean(this.contextsService.currentContexts?.hasAnySections) &&
      (this.contextsService.isIgnoringAssignedInPreview ||
        (this.contextsService.currentContexts?.sections?.length || 0) === 0);

    if (adminPreviewPreferred) {
      this.previewAll = true;
    }

    const cached = this.previewAll
      ? this.contextsService.currentPreviewContexts
      : !this.contextsService.isIgnoringAssignedInPreview
        ? this.contextsService.currentContexts
        : null;

    if (cached) {
      this.applySectionContexts(cached.sections || []);
      this.loading = false;
      if (this.contexts.length > 0) {
        await this.loadItemsForActiveSelection();
      }
      return;
    }

    this.loading = true;
    try {
      let res = this.previewAll
        ? await this.contextsService.fetchContexts({ previewAll: true })
        : (await this.contextsService.ensureLoaded()) ||
          (await this.contextsService.fetchContexts({ previewAll: false }));

      const ignorePersonal = !this.previewAll && this.contextsService.isIgnoringAssignedInPreview;
      let sections = ignorePersonal ? [] : res.sections || [];
      if (
        this.canPreviewAll &&
        this.contextsService.isAdminPreviewEnabled('SECTION') &&
        !this.previewAll &&
        sections.length === 0 &&
        res.hasAnySections
      ) {
        this.previewAll = true;
        res = await this.contextsService.fetchContexts({ previewAll: true });
        sections = res.sections || [];
      }
      this.applySectionContexts(sections);
      this.loading = false;
      if (this.contexts.length > 0) {
        await this.loadItemsForActiveSelection();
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

  private async loadItemsForActiveSelection(): Promise<void> {
    if (!this.selectedSectionCode || !this.selectedYear) return;
    this.loadingItems = true;
    try {
      const itemsRes = await this.contextsService.fetchSectionItems(
        this.selectedSectionCode,
        this.selectedYear,
        this.previewAll
      );
      this.balanceItems = itemsRes.balanceItems || [];
      this.documentItems = itemsRes.documentItems || [];
    } finally {
      this.loadingItems = false;
    }
  }
}
