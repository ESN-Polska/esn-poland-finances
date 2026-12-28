import { AfterViewInit, Component, ElementRef, Input, OnInit, ViewChild, inject } from '@angular/core';
import { ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DocumentRecord } from '@models/accounting-document.model';
import {
  GrantBudgetItem,
  GrantCostAllocation,
  GrantCurrency,
  computeGrantConvertedAmounts,
  extractIsoYearFromDate,
  resolveDelegationGrantBaseAmount,
  resolveDelegationPayoutBaseDate,
  resolveGrantDocumentBaseAmount,
  roundGrant2
} from '@models/grant-execution.util';
import { normalizeSearchText } from '@models/search.util';
import { DelegationRecord, GrantRecord, formatDelegationPurpose } from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { fetchNbpRateBeforeDate } from '../../utils/nbp-currency.util';

export type CostKindFilter = 'ALL' | 'DOCUMENT' | 'DELEGATION';

export interface CostCandidateItem {
  id: string;
  sourceKind: 'DOCUMENT' | 'DELEGATION';
  year: number;
  date: string;
  number: string;
  partyOrPerson: string;
  secondaryText: string;
  currency: GrantCurrency;
  baseAmount: number;
  alreadyLinkedToGrant: boolean;
  existingForGrant: GrantCostAllocation[];
  otherGrantsUsedRatio: number;
  remainingFreeForGrant: number;
  searchText: string;
  doc?: DocumentRecord;
  del?: DelegationRecord;
}

interface EditableSplitRow {
  id: string;
  grantBudgetItemId: string;
  docFromGrantAmount: number;
  docOwnFundsAmount: number;
  notes?: string;
}

@Component({
  selector: 'app-grant-cost-picker-modal',
  templateUrl: './grant-cost-picker-modal.component.html',
  styleUrls: ['./grant-cost-picker-modal.component.scss']
})
export class GrantCostPickerModalComponent implements OnInit, AfterViewInit {
  private modalCtrl = inject(ModalController);
  private financesService = inject(FinancesService);
  private toastCtrl = inject(ToastController);
  private translate = inject(TranslateService);

  @ViewChild('searchInput') searchInputRef?: ElementRef<HTMLInputElement>;

  @Input() grant!: GrantRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() yearOptions: number[] = [];
  @Input() initialTarget?: {
    sourceKind: 'DOCUMENT' | 'DELEGATION';
    sourceId: string;
    year?: number;
  };

  public activeYear: number = new Date().getFullYear();
  public availableYears: number[] = [];
  public step: 'SELECT' | 'CONFIGURE' = 'SELECT';
  public directEditMode: boolean = false;

  public loading: boolean = false;
  public saving: boolean = false;

  public searchQuery: string = '';
  public kindFilter: CostKindFilter = 'ALL';
  public unlinkedOnly: boolean = false;
  public displayLimit: number = 60;

  public allCandidates: CostCandidateItem[] = [];
  public filteredCandidates: CostCandidateItem[] = [];
  public visibleCandidates: CostCandidateItem[] = [];

  public totalCount: number = 0;
  public documentCount: number = 0;
  public delegationCount: number = 0;
  public unlinkedCount: number = 0;

  public selectedTarget?: CostCandidateItem;
  public splitRows: EditableSplitRow[] = [];
  public twinEurRate?: number;
  public twinEurDate?: string;
  public manualTwinEurRate: boolean = false;
  public loadingNbpRate: boolean = false;

  private cacheByYear = new Map<number, { docs: DocumentRecord[]; dels: DelegationRecord[] }>();

  get grantCurrency(): GrantCurrency {
    return this.grant?.currency === 'EUR' ? 'EUR' : 'PLN';
  }

  get grantItems(): GrantBudgetItem[] {
    return Array.isArray(this.grant?.budgetItems) ? this.grant.budgetItems : [];
  }

  get grantContextLabel(): string {
    return [this.grant?.code, this.grant?.name].filter(Boolean).join(' — ');
  }

  get grantRemainingPlan(): number {
    return Math.max(
      0,
      roundGrant2((Number(this.grant?.totalGrantPlanned) || 0) - (Number(this.grant?.totalFromGrantExecuted) || 0))
    );
  }

  get hasActiveFilters(): boolean {
    return Boolean(this.searchQuery.trim() || this.kindFilter !== 'ALL' || this.unlinkedOnly);
  }

  async ngOnInit(): Promise<void> {
    const startY = extractIsoYearFromDate(this.grant?.startDate) || this.year || new Date().getFullYear();
    const endY = Math.max(startY, extractIsoYearFromDate(this.grant?.endDate) || startY, new Date().getFullYear());
    const defaultYears: number[] = [];
    for (let y = startY; y <= endY; y++) defaultYears.push(y);
    const mergedYears = Array.from(
      new Set<number>([...(this.yearOptions || []), ...defaultYears, this.year, this.initialTarget?.year || this.year])
    )
      .filter((y) => Number.isFinite(y))
      .sort((a, b) => a - b);

    this.availableYears = mergedYears.length > 0 ? mergedYears : [this.year];
    this.activeYear =
      this.initialTarget?.year && this.availableYears.includes(this.initialTarget.year)
        ? this.initialTarget.year
        : this.availableYears.includes(this.year)
        ? this.year
        : this.availableYears[0];

    await this.loadYearCandidates(this.activeYear);

    if (this.initialTarget?.sourceId) {
      const match = this.allCandidates.find(
        (c) => c.sourceKind === this.initialTarget!.sourceKind && c.id === this.initialTarget!.sourceId
      );
      if (match) {
        this.directEditMode = true;
        this.openConfigureStep(match);
      }
    }
  }

  ngAfterViewInit(): void {
    if (this.step === 'SELECT') {
      setTimeout(() => {
        this.searchInputRef?.nativeElement?.focus();
      }, 180);
    }
  }

  public async selectYear(y: number): Promise<void> {
    if (this.activeYear === y || this.loading) return;
    this.activeYear = y;
    this.displayLimit = 60;
    await this.loadYearCandidates(y);
  }

  private async loadYearCandidates(year: number): Promise<void> {
    this.loading = true;
    try {
      let cached = this.cacheByYear.get(year);
      if (!cached) {
        const [docs, dels] = await Promise.all([
          this.financesService.getDocuments(year, { skipSign: true }).catch(() => []),
          this.financesService.getDelegations(year, { skipSign: true }).catch(() => [])
        ]);
        cached = { docs: docs || [], dels: dels || [] };
        this.cacheByYear.set(year, cached);
      }

      const mode = this.grant?.calculationMode === 'NET' ? 'NET' : 'GROSS';
      const grantId = this.grant?.id || '';
      const candidates: CostCandidateItem[] = [];

      for (const d of cached.docs) {
        if (!d?.id || d.documentType === 'REVENUE' || d.status === 'CANCELLED' || d.status === 'DRAFT') continue;
        const baseAmount = roundGrant2(resolveGrantDocumentBaseAmount(d, mode));
        const curr: GrantCurrency = (d.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
        const date = String(d.saleDate || d.issuedOn || '').substring(0, 10);
        const allocs = Array.isArray(d.grantAllocations) ? d.grantAllocations : [];
        const existingForGrant = allocs.filter((a) => a && a.grantId === grantId);
        const otherShareRatio = this.computeOtherGrantsShareRatio(d, allocs, grantId);
        const remainingFree = roundGrant2(baseAmount * Math.max(0, 1 - otherShareRatio));
        const number = (d.invoiceNumber || d.ksefNumber || d.id).trim();
        const party = (d.issuedBy || '').trim();
        const secondary = [d.ksefNumber ? `KSeF: ${d.ksefNumber}` : '', d.notes || ''].filter(Boolean).join(' · ');

        candidates.push({
          id: d.id,
          sourceKind: 'DOCUMENT',
          year,
          date,
          number,
          partyOrPerson: party || '—',
          secondaryText: secondary,
          currency: curr,
          baseAmount,
          alreadyLinkedToGrant: existingForGrant.length > 0,
          existingForGrant,
          otherGrantsUsedRatio: otherShareRatio,
          remainingFreeForGrant: remainingFree,
          searchText: normalizeSearchText(`${number} ${party} ${d.ksefNumber || ''} ${d.issuedByTaxId || ''} ${d.notes || ''}`),
          doc: d
        });
      }

      for (const del of cached.dels) {
        if (!del?.id) continue;
        const baseAmount = roundGrant2(resolveDelegationGrantBaseAmount(del));
        const date = resolveDelegationPayoutBaseDate(del);
        const allocs = Array.isArray(del.grantAllocations) ? del.grantAllocations : [];
        const existingForGrant = allocs.filter((a) => a && a.grantId === grantId);
        const otherShareRatio = this.computeOtherGrantsShareRatio(del, allocs, grantId);
        const remainingFree = roundGrant2(baseAmount * Math.max(0, 1 - otherShareRatio));
        const number = String(del.sequenceNumber || del.id).trim();
        const person = (del.recipientName || '').trim();
        const secondary = [formatDelegationPurpose(del), del.destination || ''].filter(Boolean).join(' · ');

        candidates.push({
          id: del.id,
          sourceKind: 'DELEGATION',
          year,
          date,
          number,
          partyOrPerson: person || '—',
          secondaryText: secondary,
          currency: 'PLN',
          baseAmount,
          alreadyLinkedToGrant: existingForGrant.length > 0,
          existingForGrant,
          otherGrantsUsedRatio: otherShareRatio,
          remainingFreeForGrant: remainingFree,
          searchText: normalizeSearchText(`${number} ${person} ${del.purpose || ''} ${del.destination || ''}`),
          del
        });
      }

      candidates.sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.number.localeCompare(a.number, 'pl'));
      this.allCandidates = candidates;
      this.totalCount = candidates.length;
      this.documentCount = candidates.filter((c) => c.sourceKind === 'DOCUMENT').length;
      this.delegationCount = candidates.filter((c) => c.sourceKind === 'DELEGATION').length;
      this.unlinkedCount = candidates.filter((c) => !c.alreadyLinkedToGrant).length;
      this.applyFilters();
    } finally {
      this.loading = false;
    }
  }

  private computeOtherGrantsShareRatio(
    entity: DocumentRecord | DelegationRecord,
    allocs: GrantCostAllocation[],
    excludeGrantId: string
  ): number {
    const byOther = new Map<string, { fg: number; mode?: 'GROSS' | 'NET' }>();
    for (const a of allocs) {
      if (!a?.grantId || a.grantId === excludeGrantId) continue;
      const cur = byOther.get(a.grantId) || { fg: 0, mode: a.grantCalculationMode };
      cur.fg = roundGrant2(cur.fg + (Number(a.docFromGrantAmount) || 0));
      byOther.set(a.grantId, cur);
    }
    let ratio = 0;
    for (const entry of Array.from(byOther.values())) {
      const base =
        'documentType' in entity
          ? resolveGrantDocumentBaseAmount(entity as DocumentRecord, entry.mode || 'GROSS')
          : resolveDelegationGrantBaseAmount(entity as DelegationRecord);
      if (Math.abs(base) > 0.005) {
        ratio += entry.fg / base;
      }
    }
    return Math.min(1, Math.max(0, ratio));
  }

  public onSearchChange(value: string): void {
    this.searchQuery = value;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public clearSearch(): void {
    this.searchQuery = '';
    this.displayLimit = 60;
    this.applyFilters();
    this.searchInputRef?.nativeElement?.focus();
  }

  public setKindFilter(kind: CostKindFilter): void {
    this.kindFilter = kind;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public toggleUnlinkedOnly(): void {
    this.unlinkedOnly = !this.unlinkedOnly;
    this.displayLimit = 60;
    this.applyFilters();
  }

  public resetFilters(): void {
    this.searchQuery = '';
    this.kindFilter = 'ALL';
    this.unlinkedOnly = false;
    this.displayLimit = 60;
    this.applyFilters();
  }

  private applyFilters(): void {
    const q = normalizeSearchText(this.searchQuery);
    this.filteredCandidates = this.allCandidates.filter((c) => {
      if (this.kindFilter !== 'ALL' && c.sourceKind !== this.kindFilter) return false;
      if (this.unlinkedOnly && c.alreadyLinkedToGrant) return false;
      if (q && !c.searchText.includes(q)) return false;
      return true;
    });
    this.visibleCandidates = this.filteredCandidates.slice(0, this.displayLimit);
  }

  public showMore(): void {
    this.displayLimit += 60;
    this.visibleCandidates = this.filteredCandidates.slice(0, this.displayLimit);
  }

  public trackByCandidate(_idx: number, c: CostCandidateItem): string {
    return `${c.sourceKind}:${c.id}`;
  }

  public openConfigureStep(candidate: CostCandidateItem): void {
    this.selectedTarget = candidate;
    this.step = 'CONFIGURE';

    const defaultItemId = this.grantItems[0]?.id || '';
    if (candidate.existingForGrant.length > 0) {
      this.splitRows = candidate.existingForGrant.map((a, idx) => ({
        id: a.id || `ga_${Date.now()}_${idx + 1}`,
        grantBudgetItemId: a.grantBudgetItemId || defaultItemId,
        docFromGrantAmount: roundGrant2(a.docFromGrantAmount),
        docOwnFundsAmount: roundGrant2(a.docOwnFundsAmount),
        notes: a.notes
      }));
    } else {
      this.splitRows = [
        {
          id: `ga_${Date.now()}`,
          grantBudgetItemId: defaultItemId,
          docFromGrantAmount: roundGrant2(candidate.remainingFreeForGrant),
          docOwnFundsAmount: 0
        }
      ];
    }

    this.manualTwinEurRate = false;
    this.twinEurRate = undefined;
    this.twinEurDate = undefined;

    if (this.grantCurrency === 'EUR' && candidate.currency !== 'EUR' && candidate.date) {
      const existingRate = candidate.doc?.grantEurExchangeRate || candidate.del?.grantEurExchangeRate;
      const existingDate = candidate.doc?.grantEurExchangeDate || candidate.del?.grantEurExchangeDate;
      if (existingRate && existingRate > 0 && existingDate) {
        this.twinEurRate = existingRate;
        this.twinEurDate = existingDate;
      } else {
        void this.resolveTwinNbpRate(candidate.date);
      }
    }
  }

  public async resolveTwinNbpRate(baseDate?: string): Promise<void> {
    const dt = (baseDate || this.selectedTarget?.date || '').substring(0, 10);
    if (!dt) return;
    this.loadingNbpRate = true;
    try {
      const nbp = await fetchNbpRateBeforeDate('EUR', dt);
      if (nbp?.rate) {
        this.twinEurRate = nbp.rate;
        this.twinEurDate = nbp.date;
        this.manualTwinEurRate = false;
      }
    } finally {
      this.loadingNbpRate = false;
    }
  }

  public backToList(): void {
    this.step = 'SELECT';
    this.selectedTarget = undefined;
    this.splitRows = [];
    setTimeout(() => {
      this.searchInputRef?.nativeElement?.focus();
    }, 120);
  }

  public addSplitRow(): void {
    const defaultItemId = this.grantItems[0]?.id || '';
    this.splitRows = [
      ...this.splitRows,
      {
        id: `ga_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        grantBudgetItemId: defaultItemId,
        docFromGrantAmount: 0,
        docOwnFundsAmount: 0
      }
    ];
  }

  public removeSplitRow(index: number): void {
    if (this.splitRows.length <= 1) return;
    this.splitRows = this.splitRows.filter((_, i) => i !== index);
  }

  get splitTotalDocFromGrant(): number {
    return roundGrant2(this.splitRows.reduce((s, r) => s + (Number(r.docFromGrantAmount) || 0), 0));
  }

  get splitTotalDocOwnFunds(): number {
    return roundGrant2(this.splitRows.reduce((s, r) => s + (Number(r.docOwnFundsAmount) || 0), 0));
  }

  get splitTotalDocSum(): number {
    return roundGrant2(this.splitTotalDocFromGrant + this.splitTotalDocOwnFunds);
  }

  get isBaseExceeded(): boolean {
    if (!this.selectedTarget) return false;
    return Math.abs(this.splitTotalDocSum) > Math.abs(this.selectedTarget.baseAmount) + 0.01;
  }

  get isCrossGrantExceeded(): boolean {
    if (!this.selectedTarget || Math.abs(this.selectedTarget.baseAmount) <= 0.005) return false;
    const thisRatio = Math.abs(this.splitTotalDocFromGrant) / Math.abs(this.selectedTarget.baseAmount);
    return this.selectedTarget.otherGrantsUsedRatio + thisRatio > 1.0005;
  }

  get splitConvertedPreview(): { grantFromGrantAmount: number; grantOwnFundsAmount: number } {
    if (!this.selectedTarget) return { grantFromGrantAmount: 0, grantOwnFundsAmount: 0 };
    const conv = computeGrantConvertedAmounts({
      docCurrency: this.selectedTarget.currency,
      docFromGrantAmount: this.splitTotalDocFromGrant,
      docOwnFundsAmount: this.splitTotalDocOwnFunds,
      grantCurrency: this.grantCurrency,
      docEurExchangeRate: this.selectedTarget.doc?.exchangeRate,
      docEurExchangeDate: this.selectedTarget.doc?.exchangeDate,
      grantEurExchangeRate: this.twinEurRate,
      grantEurExchangeDate: this.twinEurDate
    });
    return {
      grantFromGrantAmount: conv.grantFromGrantAmount,
      grantOwnFundsAmount: conv.grantOwnFundsAmount
    };
  }

  public get canSaveAssignment(): boolean {
    if (!this.selectedTarget || this.saving) return false;
    if (this.splitRows.length === 0) return false;
    for (const r of this.splitRows) {
      if (!r.grantBudgetItemId) return false;
      if (Math.abs(Number(r.docFromGrantAmount) || 0) + Math.abs(Number(r.docOwnFundsAmount) || 0) <= 0.005) {
        return false;
      }
    }
    if (this.isBaseExceeded || this.isCrossGrantExceeded) return false;
    if (this.grantCurrency === 'EUR' && this.selectedTarget.currency !== 'EUR' && (!this.twinEurRate || this.twinEurRate <= 0)) {
      return false;
    }
    return true;
  }

  public async saveAssignment(): Promise<void> {
    if (!this.grant?.id || !this.selectedTarget || !this.canSaveAssignment) return;

    const target = this.selectedTarget;
    const allocationsForGrant: GrantCostAllocation[] = this.splitRows.map((row) => {
      const itemObj = this.grantItems.find((bi) => bi.id === row.grantBudgetItemId);
      const conv = computeGrantConvertedAmounts({
        docCurrency: target.currency,
        docFromGrantAmount: row.docFromGrantAmount,
        docOwnFundsAmount: row.docOwnFundsAmount,
        grantCurrency: this.grantCurrency,
        docEurExchangeRate: target.doc?.exchangeRate,
        docEurExchangeDate: target.doc?.exchangeDate,
        grantEurExchangeRate: this.twinEurRate,
        grantEurExchangeDate: this.twinEurDate
      });
      return {
        id: row.id || `ga_${Date.now()}`,
        grantId: this.grant.id,
        grantCode: this.grant.code,
        grantName: this.grant.name,
        grantCurrency: this.grantCurrency,
        grantCalculationMode: this.grant.calculationMode === 'NET' ? 'NET' : 'GROSS',
        grantBudgetItemId: row.grantBudgetItemId,
        grantBudgetItemName: itemObj?.name,
        docCurrency: target.currency,
        docFromGrantAmount: roundGrant2(row.docFromGrantAmount),
        docOwnFundsAmount: roundGrant2(row.docOwnFundsAmount),
        exchangeRate: conv.exchangeRate,
        exchangeDate: conv.exchangeDate,
        grantFromGrantAmount: conv.grantFromGrantAmount,
        grantOwnFundsAmount: conv.grantOwnFundsAmount,
        ...(row.notes ? { notes: row.notes } : {})
      };
    });

    this.saving = true;
    try {
      const res = await this.financesService.assignGrantCost({
        grantId: this.grant.id,
        sourceKind: target.sourceKind,
        sourceId: target.id,
        allocationsForGrant,
        ...(this.twinEurRate ? { grantEurExchangeRate: this.twinEurRate } : {}),
        ...(this.twinEurDate ? { grantEurExchangeDate: this.twinEurDate } : {}),
        manualGrantEurExchangeRate: this.manualTwinEurRate
      });

      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.GRANTS.EDIT_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
      await this.modalCtrl.dismiss({ grant: res.grant }, 'saved');
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.saving = false;
    }
  }

  public dismiss(): void {
    void this.modalCtrl.dismiss(null, 'cancel');
  }
}
