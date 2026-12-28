import {
  Component,
  EventEmitter,
  Input,
  OnChanges,
  OnInit,
  Output,
  SimpleChanges,
  inject
} from '@angular/core';
import { ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  GrantBudgetItem,
  GrantCostAllocation,
  computeGrantConvertedAmounts,
  roundGrant2
} from '@models/grant-execution.util';
import { GrantRecord } from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { fetchNbpRateBeforeDate } from '../../utils/nbp-currency.util';

@Component({
  selector: 'app-grant-allocations-section',
  templateUrl: './grant-allocations-section.component.html',
  styleUrls: ['./grant-allocations-section.component.scss']
})
export class GrantAllocationsSectionComponent implements OnInit, OnChanges {
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  private translate = inject(TranslateService);
  private modalCtrl = inject(ModalController);

  @Input() sourceKind: 'DOCUMENT' | 'DELEGATION' = 'DOCUMENT';
  @Input() docCurrency: string = 'PLN';
  @Input() docGrossAmount: number = 0;
  @Input() docNetAmount: number = 0;
  @Input() docEurExchangeRate?: number;
  @Input() docEurExchangeDate?: string;
  @Input() nbpBaseDate: string = '';
  @Input() canEdit: boolean = true;

  @Input() allocations: GrantCostAllocation[] = [];
  @Output() allocationsChange = new EventEmitter<GrantCostAllocation[]>();

  @Input() grantEurExchangeRate?: number;
  @Output() grantEurExchangeRateChange = new EventEmitter<number | undefined>();

  @Input() grantEurExchangeDate?: string;
  @Output() grantEurExchangeDateChange = new EventEmitter<string | undefined>();

  @Input() manualGrantEurExchangeRate: boolean = false;
  @Output() manualGrantEurExchangeRateChange = new EventEmitter<boolean>();

  public allGrants: GrantRecord[] = [];
  public loadingGrants: boolean = false;
  public loadingNbpRate: boolean = false;
  private lastResolvedBaseDate: string = '';

  ngOnInit(): void {
    void this.loadGrants();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['nbpBaseDate'] && !changes['nbpBaseDate'].firstChange) {
      const prev = String(changes['nbpBaseDate'].previousValue || '').substring(0, 10);
      const next = String(changes['nbpBaseDate'].currentValue || '').substring(0, 10);
      if (next && next !== prev && !this.manualGrantEurExchangeRate && this.needsTwinEurRate) {
        void this.resolveTwinNbpRate(true);
        return;
      }
    }
    if (
      changes['docCurrency'] ||
      changes['docGrossAmount'] ||
      changes['docNetAmount'] ||
      changes['docEurExchangeRate'] ||
      changes['grantEurExchangeRate']
    ) {
      this.syncRecomputedAllocations();
    }
  }

  public async loadGrants(): Promise<void> {
    this.loadingGrants = true;
    try {
      this.allGrants = await this.financesService.getGrants(undefined, {
        includeAllYears: true,
        skipExecution: true,
        skipSign: true
      });
      this.syncRecomputedAllocations();
      if (this.needsTwinEurRate && !this.grantEurExchangeRate && this.nbpBaseDate) {
        await this.resolveTwinNbpRate();
      }
    } finally {
      this.loadingGrants = false;
    }
  }

  get openGrants(): GrantRecord[] {
    return this.allGrants.filter((g) => g.status !== 'SETTLED');
  }

  public getSelectableGrantsForRow(row: GrantCostAllocation): GrantRecord[] {
    if (!row.grantId) return this.openGrants;
    const current = this.allGrants.find((g) => g.id === row.grantId);
    if (!current || current.status !== 'SETTLED') return this.openGrants;
    return [current, ...this.openGrants];
  }

  public getGrantById(grantId: string): GrantRecord | undefined {
    return this.allGrants.find((g) => g.id === grantId);
  }

  public isRowLocked(row: GrantCostAllocation): boolean {
    if (!this.canEdit) return true;
    const g = this.getGrantById(row.grantId);
    return g?.status === 'SETTLED';
  }

  public getBudgetItemsForGrant(grantId: string): GrantBudgetItem[] {
    return this.getGrantById(grantId)?.budgetItems || [];
  }

  public getBaseForGrant(grantId: string, fallbackMode?: 'GROSS' | 'NET'): number {
    if (this.sourceKind === 'DELEGATION') {
      return roundGrant2(this.docGrossAmount);
    }
    const g = this.getGrantById(grantId);
    const mode = g?.calculationMode || fallbackMode || 'GROSS';
    return mode === 'NET' ? roundGrant2(this.docNetAmount) : roundGrant2(this.docGrossAmount);
  }

  public getRowSumInGrant(grantId: string): number {
    return roundGrant2(
      (this.allocations || [])
        .filter((a) => a.grantId === grantId)
        .reduce((s, a) => s + (Number(a.docFromGrantAmount) || 0) + (Number(a.docOwnFundsAmount) || 0), 0)
    );
  }

  public isGrantExceeded(row: GrantCostAllocation): boolean {
    if (!row.grantId) return false;
    const base = Math.abs(this.getBaseForGrant(row.grantId, row.grantCalculationMode));
    const sum = Math.abs(this.getRowSumInGrant(row.grantId));
    return sum > base + 0.02;
  }

  get needsTwinEurRate(): boolean {
    if ((this.docCurrency || 'PLN').toUpperCase() === 'EUR') return false;
    return (this.allocations || []).some((a) => {
      const g = this.getGrantById(a.grantId);
      return (g?.currency || a.grantCurrency) === 'EUR';
    });
  }

  get isAnySettledEurGrantLinked(): boolean {
    return (this.allocations || []).some((a) => {
      const g = this.getGrantById(a.grantId);
      return g?.status === 'SETTLED' && (g?.currency || a.grantCurrency) === 'EUR';
    });
  }

  get crossGrantUsedPct(): number {
    const byGrant = new Map<string, { fg: number; base: number }>();
    for (const a of this.allocations || []) {
      if (!a.grantId) continue;
      const base = this.getBaseForGrant(a.grantId, a.grantCalculationMode);
      const prev = byGrant.get(a.grantId) || { fg: 0, base };
      prev.fg = roundGrant2(prev.fg + (Number(a.docFromGrantAmount) || 0));
      byGrant.set(a.grantId, prev);
    }
    let ratio = 0;
    for (const entry of Array.from(byGrant.values())) {
      if (Math.abs(entry.base) > 0.005) {
        ratio += entry.fg / entry.base;
      }
    }
    return Math.round(ratio * 1000) / 10;
  }

  get isCrossGrantExceeded(): boolean {
    return this.crossGrantUsedPct > 100.05;
  }

  public async resolveTwinNbpRate(forceRefresh = false): Promise<void> {
    const baseDate = String(this.nbpBaseDate || '').trim().substring(0, 10);
    if (!baseDate || !/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) return;
    if (!forceRefresh && this.manualGrantEurExchangeRate && Number(this.grantEurExchangeRate) > 0) return;
    if (!forceRefresh && this.lastResolvedBaseDate === baseDate && Number(this.grantEurExchangeRate) > 0) return;

    this.loadingNbpRate = true;
    try {
      const res = await fetchNbpRateBeforeDate('EUR', baseDate);
      if (res?.rate && res.rate > 0) {
        this.lastResolvedBaseDate = baseDate;
        this.grantEurExchangeRate = res.rate;
        this.grantEurExchangeDate = res.date;
        this.manualGrantEurExchangeRate = false;
        this.grantEurExchangeRateChange.emit(res.rate);
        this.grantEurExchangeDateChange.emit(res.date);
        this.manualGrantEurExchangeRateChange.emit(false);
        this.syncRecomputedAllocations();
      }
    } finally {
      this.loadingNbpRate = false;
    }
  }

  public onManualTwinRateInput(rawVal: string | number): void {
    const num = Number(String(rawVal || '').replace(',', '.'));
    const valid = Number.isFinite(num) && num > 0 ? num : undefined;
    this.grantEurExchangeRate = valid;
    this.manualGrantEurExchangeRate = Boolean(valid);
    this.grantEurExchangeRateChange.emit(valid);
    this.manualGrantEurExchangeRateChange.emit(Boolean(valid));
    this.syncRecomputedAllocations();
  }

  public resetTwinRateToNbp(): void {
    this.manualGrantEurExchangeRate = false;
    this.manualGrantEurExchangeRateChange.emit(false);
    void this.resolveTwinNbpRate(true);
  }

  public addAllocationRow(): void {
    if (!this.canEdit) return;
    const defaultGrant = this.openGrants[0];
    const defaultItem = defaultGrant?.budgetItems?.[0];
    const remainingRatio = Math.max(0, 1 - this.crossGrantUsedPct / 100);
    const defaultBase = defaultGrant
      ? this.getBaseForGrant(defaultGrant.id, defaultGrant.calculationMode)
      : roundGrant2(this.docGrossAmount);
    const suggestedGrantAmt = roundGrant2(defaultBase * remainingRatio);

    const newRow: GrantCostAllocation = {
      id: `ga_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      grantId: defaultGrant?.id || '',
      grantCode: defaultGrant?.code,
      grantName: defaultGrant?.name,
      grantCurrency: defaultGrant?.currency || 'PLN',
      grantCalculationMode: defaultGrant?.calculationMode || 'GROSS',
      grantBudgetItemId: defaultItem?.id || '',
      grantBudgetItemName: defaultItem?.name,
      docCurrency: this.docCurrency || 'PLN',
      docFromGrantAmount: suggestedGrantAmt,
      docOwnFundsAmount: 0,
      grantFromGrantAmount: 0,
      grantOwnFundsAmount: 0
    };

    this.allocations = [...(this.allocations || []), newRow];
    this.syncRecomputedAllocations();
    if (this.needsTwinEurRate && (!this.grantEurExchangeRate || !this.grantEurExchangeDate)) {
      void this.resolveTwinNbpRate(true);
    }
  }

  public removeAllocationRow(index: number): void {
    const row = this.allocations[index];
    if (!row || this.isRowLocked(row)) return;
    this.allocations = this.allocations.filter((_, i) => i !== index);
    if (!this.needsTwinEurRate) {
      this.grantEurExchangeRate = undefined;
      this.grantEurExchangeDate = undefined;
      this.manualGrantEurExchangeRate = false;
      this.grantEurExchangeRateChange.emit(undefined);
      this.grantEurExchangeDateChange.emit(undefined);
      this.manualGrantEurExchangeRateChange.emit(false);
    }
    this.syncRecomputedAllocations();
  }

  public onRowGrantChange(row: GrantCostAllocation): void {
    const g = this.getGrantById(row.grantId);
    if (g) {
      row.grantCode = g.code;
      row.grantName = g.name;
      row.grantCurrency = g.currency;
      row.grantCalculationMode = g.calculationMode;
      const hasCurrentItem = (g.budgetItems || []).some((bi) => bi.id === row.grantBudgetItemId);
      if (!hasCurrentItem) {
        const firstItem = g.budgetItems?.[0];
        row.grantBudgetItemId = firstItem?.id || '';
        row.grantBudgetItemName = firstItem?.name;
      }
    }
    this.syncRecomputedAllocations();
    if (this.needsTwinEurRate && (!this.grantEurExchangeRate || !this.grantEurExchangeDate)) {
      void this.resolveTwinNbpRate(true);
    }
  }

  public onRowItemChange(row: GrantCostAllocation): void {
    const item = this.getBudgetItemsForGrant(row.grantId).find((bi) => bi.id === row.grantBudgetItemId);
    row.grantBudgetItemName = item?.name;
    this.syncRecomputedAllocations();
  }

  public onRowAmountChanged(): void {
    this.syncRecomputedAllocations();
  }

  public async openGrant(row: GrantCostAllocation, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (!row.grantId) return;
    const targetGrant = this.getGrantById(row.grantId);
    const topModal = await this.modalCtrl.getTop();
    if (topModal) {
      await topModal.dismiss(null, 'cancel');
    }
    this.navService.jumpToGrant(row.grantId, targetGrant?.year, { openEditor: true });
  }

  public getRowConvertedDisplay(row: GrantCostAllocation): { grantAmt: number; ownAmt: number; currency: string; hasRate: boolean } {
    const g = this.getGrantById(row.grantId);
    const grantCurr = g?.currency || row.grantCurrency || 'PLN';
    const docCurr = (this.docCurrency || 'PLN').toUpperCase();
    const conv = computeGrantConvertedAmounts({
      docCurrency: docCurr,
      docFromGrantAmount: Number(row.docFromGrantAmount) || 0,
      docOwnFundsAmount: Number(row.docOwnFundsAmount) || 0,
      grantCurrency: grantCurr,
      docEurExchangeRate: this.docEurExchangeRate,
      docEurExchangeDate: this.docEurExchangeDate,
      grantEurExchangeRate: this.grantEurExchangeRate,
      grantEurExchangeDate: this.grantEurExchangeDate
    });
    const hasRate =
      docCurr === grantCurr ||
      (docCurr === 'EUR' && grantCurr === 'PLN' && Boolean(this.docEurExchangeRate && this.docEurExchangeRate > 0)) ||
      (docCurr === 'PLN' && grantCurr === 'EUR' && Boolean(this.grantEurExchangeRate && this.grantEurExchangeRate > 0));
    return {
      grantAmt: conv.grantFromGrantAmount,
      ownAmt: conv.grantOwnFundsAmount,
      currency: grantCurr,
      hasRate
    };
  }

  public syncRecomputedAllocations(): void {
    const docCurr = (this.docCurrency || 'PLN').toUpperCase();
    const updated = (this.allocations || []).map((row) => {
      const g = this.getGrantById(row.grantId);
      const grantCurr = g?.currency || row.grantCurrency || 'PLN';
      const calcMode = g?.calculationMode || row.grantCalculationMode || 'GROSS';
      const item = (g?.budgetItems || []).find((bi) => bi.id === row.grantBudgetItemId);
      const conv = computeGrantConvertedAmounts({
        docCurrency: docCurr,
        docFromGrantAmount: Number(row.docFromGrantAmount) || 0,
        docOwnFundsAmount: Number(row.docOwnFundsAmount) || 0,
        grantCurrency: grantCurr,
        docEurExchangeRate: this.docEurExchangeRate,
        docEurExchangeDate: this.docEurExchangeDate,
        grantEurExchangeRate: this.grantEurExchangeRate ?? row.exchangeRate,
        grantEurExchangeDate: this.grantEurExchangeDate ?? row.exchangeDate
      });
      return {
        ...row,
        grantCode: g?.code || row.grantCode,
        grantName: g?.name || row.grantName,
        grantCurrency: grantCurr,
        grantCalculationMode: calcMode,
        grantBudgetItemName: item?.name || row.grantBudgetItemName,
        docCurrency: docCurr,
        docFromGrantAmount: roundGrant2(Number(row.docFromGrantAmount) || 0),
        docOwnFundsAmount: roundGrant2(Number(row.docOwnFundsAmount) || 0),
        exchangeRate: conv.exchangeRate,
        exchangeDate: conv.exchangeDate,
        grantFromGrantAmount: conv.grantFromGrantAmount,
        grantOwnFundsAmount: conv.grantOwnFundsAmount
      };
    });
    this.allocations = updated;
    this.allocationsChange.emit(updated);
  }
}
