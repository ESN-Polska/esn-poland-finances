import {
  Component,
  Input,
  Output,
  EventEmitter,
  OnInit,
  OnDestroy,
  OnChanges,
  SimpleChanges,
  forwardRef,
  ElementRef,
  ViewChild,
  inject
} from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { CdkConnectedOverlay, CdkOverlayOrigin, ConnectedPosition } from '@angular/cdk/overlay';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { AppService } from '../../../../app.service';
import { isBudgetGroup, isBudgetLine } from '@models/annual-budget.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';

export type UniversalCodeCategory = 'ALL' | 'BUDGET_LINE' | 'SECTION' | 'SUB_BUDGET' | 'OUT_OF_BUDGET';

export function buildUniversalCodeOptionKey(
  category: 'BUDGET_LINE' | 'SECTION' | 'SUB_BUDGET' | 'OUT_OF_BUDGET',
  code: string,
  lineType?: 'REVENUE' | 'EXPENSE'
): string {
  const cleanCode = (code || '').trim();
  if (category === 'BUDGET_LINE' && lineType) {
    return `${category}:${lineType}:${cleanCode}`;
  }
  return `${category}:${cleanCode}`;
}

export interface UniversalCodeOption {
  optionKey: string;
  code: string;
  lineNumber?: string;
  name: string;
  category: 'BUDGET_LINE' | 'SECTION' | 'SUB_BUDGET' | 'OUT_OF_BUDGET';
  lineType?: 'REVENUE' | 'EXPENSE';
  categoryLabel?: string;
  subtitle?: string;
  icon?: string;
  isActive?: boolean;
}

@Component({
  selector: 'app-code-select',
  templateUrl: './code-select.component.html',
  styleUrls: ['./code-select.component.scss'],
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => CodeSelectComponent),
      multi: true
    }
  ]
})
export class CodeSelectComponent implements OnInit, OnDestroy, OnChanges, ControlValueAccessor {
  private financesService = inject(FinancesService);
  public stateService = inject(FinancesStateService);
  public app = inject(AppService);
  private translate = inject(TranslateService);
  private elementRef = inject(ElementRef);

  @Input() placeholder: string = '';
  @Input() disabled: boolean = false;
  @Input() allowClear: boolean = true;
  @Input() year?: number;
  @Input() allowedCategories?: ('BUDGET_LINE' | 'SECTION' | 'SUB_BUDGET' | 'OUT_OF_BUDGET')[];
  @Input() budgetLineType?: 'REVENUE' | 'EXPENSE' | 'COST' | 'ALL' = 'ALL';
  @Input() includeInactive: boolean = false;
  @Input() multiple: boolean = false;
  @Input() selectedOptionKeys: string[] = [];

  @Output() codeSelected = new EventEmitter<UniversalCodeOption | null>();
  @Output() selectedOptionKeysChange = new EventEmitter<string[]>();
  @Output() selectedOptionsChange = new EventEmitter<UniversalCodeOption[]>();
  @Output() optionsLoaded = new EventEmitter<UniversalCodeOption[]>();
  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('triggerOrigin') triggerOrigin?: CdkOverlayOrigin;
  @ViewChild('dropdownPanel') dropdownPanel?: ElementRef<HTMLElement>;
  @ViewChild(CdkConnectedOverlay) connectedOverlay?: CdkConnectedOverlay;

  public value: string = '';
  public isOpen: boolean = false;
  public searchQuery: string = '';
  public selectedCategory: UniversalCodeCategory = 'ALL';
  public loading: boolean = false;
  public overlayMinWidth: number = 340;

  public readonly overlayPositions: ConnectedPosition[] = [
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 6 },
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 6 },
    { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -6 },
    { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -6 }
  ];

  public allOptions: UniversalCodeOption[] = [];
  private initialized: boolean = false;
  private loadSeq: number = 0;
  private loadedContextKey: string = '';
  private hasPartialFailure: boolean = false;
  private sub?: Subscription;
  private langSub?: Subscription;
  private modifiedModalEl: HTMLElement | null = null;
  private modalHadDisableClass: boolean = false;
  private focusTimer?: ReturnType<typeof setTimeout>;
  private scrollCaptureHandler = (event: Event) => {
    if (!this.isOpen) return;
    const panelEl = this.dropdownPanel?.nativeElement;
    if (panelEl && event.target instanceof Node && panelEl.contains(event.target)) {
      return;
    }
    this.connectedOverlay?.overlayRef?.updatePosition();
  };

  // ControlValueAccessor callbacks
  private onChange: (value: string) => void = () => {};
  private onTouched: () => void = () => {};

  ngOnInit(): void {
    this.sub = this.stateService.activeYear$.subscribe((y) => {
      if (this.initialized && !this.year) {
        void this.loadCodes(y);
      }
    });
    this.langSub = this.translate.onLangChange.subscribe(() => {
      void this.loadCodes(this.targetYear);
    });
    window.addEventListener('scroll', this.scrollCaptureHandler, true);
    this.initialized = true;
    void this.loadCodes(this.targetYear);
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
    this.langSub?.unsubscribe();
    if (this.focusTimer) clearTimeout(this.focusTimer);
    this.setModalFocusTrapDisabled(false);
    window.removeEventListener('scroll', this.scrollCaptureHandler, true);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!this.isCategoryAllowed(this.selectedCategory)) {
      this.selectedCategory = 'ALL';
    }
    if (!this.initialized) return;
    if (changes['year'] || changes['budgetLineType'] || changes['allowedCategories'] || changes['includeInactive']) {
      this.selectedCategory = 'ALL';
      void this.loadCodes(this.targetYear);
    }
  }

  get showCategoryChips(): boolean {
    if (!this.allowedCategories) return true;
    return this.allowedCategories.length > 1;
  }

  get targetYear(): number {
    return this.year || this.stateService.activeYear || new Date().getFullYear();
  }

  // CVA Methods
  writeValue(val: string): void {
    this.value = val || '';
  }

  registerOnChange(fn: (value: string) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState?(isDisabled: boolean): void {
    this.disabled = isDisabled;
  }

  public async loadCodes(year: number, forceRetryOnFailure: boolean = false): Promise<void> {
    const seq = ++this.loadSeq;
    const contextKey = `${year}:${this.budgetLineType || 'ALL'}:${(this.allowedCategories || []).join(',')}`;
    const sameContext = this.loadedContextKey === contextKey;
    const prevOptions = sameContext ? this.allOptions : [];

    this.loading = true;
    try {
      const needBudget =
        !this.allowedCategories ||
        this.allowedCategories.includes('BUDGET_LINE') ||
        this.allowedCategories.includes('OUT_OF_BUDGET');
      const needMeetings = !this.allowedCategories || this.allowedCategories.includes('SUB_BUDGET');
      const needSections = !this.allowedCategories || this.allowedCategories.includes('SECTION');

      const forceBudget = forceRetryOnFailure && this.hasPartialFailure;
      const forceMeetings = forceRetryOnFailure && this.hasPartialFailure;
      const forceSections = forceRetryOnFailure && this.hasPartialFailure;

      let budgetOk = !needBudget;
      let meetingsOk = !needMeetings;
      let sectionsOk = !needSections;

      const [budget, meetings, sections] = await Promise.all([
        needBudget
          ? this.financesService
              .getBudget(year, { skipExecution: true, ...(forceBudget ? { forceRefresh: true } : {}) })
              .then((res) => {
                budgetOk = Boolean(res);
                return res;
              })
              .catch(() => null)
          : Promise.resolve(null),
        needMeetings
          ? this.financesService
              .getMeetings(year, { skipExecution: true, ...(forceMeetings ? { forceRefresh: true } : {}) })
              .then((res) => {
                meetingsOk = true;
                return res;
              })
              .catch(() => [])
          : Promise.resolve([]),
        needSections
          ? this.financesService
              .getSections(year, { skipExecution: true, ...(forceSections ? { forceRefresh: true } : {}) })
              .then((res) => {
                sectionsOk = true;
                return res;
              })
              .catch(() => [])
          : Promise.resolve([])
      ]);

      if (seq !== this.loadSeq) return;

      const options: UniversalCodeOption[] = [];

      // 1. Budget lines & 2. Out of budget codes
      if (!budgetOk && sameContext) {
        options.push(
          ...prevOptions.filter((o) => o.category === 'BUDGET_LINE' || o.category === 'OUT_OF_BUDGET')
        );
      } else if (budget) {
        if (!this.allowedCategories || this.allowedCategories.includes('BUDGET_LINE')) {
          const collectLines = (items: any[], type: 'REVENUE' | 'EXPENSE', sectionEnabled: boolean) => {
            for (const item of items || []) {
              if (isBudgetLine(item)) {
                if (item.code) {
                  const localizedName = typeof item.name === 'string'
                    ? item.name
                    : (this.app.currentLanguage === 'en' ? item.name?.en : item.name?.pl) || item.name?.pl || item.name?.en || item.code;
                  const typeLabel = this.translate.instant(
                    type === 'REVENUE' ? 'FINANCES.CODE_SELECT.TYPE_REVENUE' : 'FINANCES.CODE_SELECT.TYPE_EXPENSE'
                  );
                  options.push({
                    optionKey: buildUniversalCodeOptionKey('BUDGET_LINE', item.code, type),
                    code: item.code,
                    lineNumber: item.number || undefined,
                    name: localizedName,
                    category: 'BUDGET_LINE',
                    lineType: type,
                    subtitle: item.number ? `${typeLabel} • ${item.number}` : typeLabel,
                    icon: type === 'REVENUE' ? 'trending-up-outline' : 'trending-down-outline',
                    isActive: sectionEnabled && item.isActive !== false && !item.markedForRemoval
                  });
                }
              } else if (isBudgetGroup(item)) {
                collectLines(item.items || [], type, sectionEnabled);
              }
            }
          };

          const isExpense = this.budgetLineType === 'EXPENSE' || this.budgetLineType === 'COST';
          const isRevenue = this.budgetLineType === 'REVENUE';
          const allowAll = !this.budgetLineType || this.budgetLineType === 'ALL';

          for (const cat of budget.categories || []) {
            if ((allowAll || isRevenue) && cat.revenues?.items) {
              collectLines(cat.revenues.items, 'REVENUE', cat.revenues.enabled !== false && !cat.markedForRemoval);
            }
            if ((allowAll || isExpense) && cat.expenses?.items) {
              collectLines(cat.expenses.items, 'EXPENSE', cat.expenses.enabled !== false && !cat.markedForRemoval);
            }
          }
        }

        if (!this.allowedCategories || this.allowedCategories.includes('OUT_OF_BUDGET')) {
          for (const oob of budget.outOfBudgetCodes || []) {
            options.push({
              optionKey: buildUniversalCodeOptionKey('OUT_OF_BUDGET', oob.code),
              code: oob.code,
              name: oob.name,
              category: 'OUT_OF_BUDGET',
              subtitle: oob.description || this.translate.instant('FINANCES.CODE_SELECT.SUBTITLE_OUT_OF_BUDGET'),
              icon: 'construct-outline',
              isActive: oob.isActive !== false
            });
          }
        }
      }

      // 3. Sub-budgets (Meetings & Projects + Operational Group Sub-budget child lines)
      if (!meetingsOk && sameContext) {
        options.push(...prevOptions.filter((o) => o.category === 'SUB_BUDGET'));
      } else {
        const isRevenueOnlySelector = this.budgetLineType === 'REVENUE';
        for (const m of meetings || []) {
          const isMeetingActive = m.isActive !== false && m.status !== 'SETTLED';
          if (m.subBudgetKind === 'GROUP') {
            if (isRevenueOnlySelector) continue;
            const groupDefaultExp = (m.expenseBudgetCode || m.budgetCode || '').trim();
            const groupMeta = [m.name, m.ownerName, m.termPeriod].filter(Boolean).join(' • ');
            for (const ln of m.lines || []) {
              if (!ln.code) continue;
              const parentLine = ln.expenseBudgetCode || groupDefaultExp;
              const lineSub = parentLine
                ? `${groupMeta} • ${parentLine}`
                : groupMeta;
              options.push({
                optionKey: buildUniversalCodeOptionKey('SUB_BUDGET', ln.code),
                code: ln.code,
                name: ln.name || ln.code,
                category: 'SUB_BUDGET',
                subtitle: lineSub,
                icon: 'layers-outline',
                isActive: isMeetingActive
              });
            }
            continue;
          }

          if (m.code) {
            const linkedCodes = [m.revenueBudgetCode, m.expenseBudgetCode || m.budgetCode]
              .filter((c, idx, arr) => !!c && arr.indexOf(c) === idx)
              .join(' / ');
            options.push({
              optionKey: buildUniversalCodeOptionKey('SUB_BUDGET', m.code),
              code: m.code,
              name: m.name,
              category: 'SUB_BUDGET',
              subtitle: this.translate.instant('FINANCES.CODE_SELECT.SUBTITLE_SUB_BUDGET', {
                lines: linkedCodes || this.translate.instant('FINANCES.CODE_SELECT.NO_LINKED_LINE')
              }),
              icon: 'people-outline',
              isActive: isMeetingActive
            });
          }
        }
      }

      // 4. Section subaccounts
      if (!sectionsOk && sameContext) {
        options.push(...prevOptions.filter((o) => o.category === 'SECTION'));
      } else {
        for (const s of sections || []) {
          const sCode = s.sectionCode || (s as any).code;
          if (sCode) {
            options.push({
              optionKey: buildUniversalCodeOptionKey('SECTION', sCode),
              code: sCode,
              name: s.sectionName || (s as any).name || sCode,
              category: 'SECTION',
              subtitle: this.translate.instant('FINANCES.CODE_SELECT.SUBTITLE_SECTION', {
                balance: (s.saldo ?? s.currentBalance ?? 0).toFixed(2)
              }),
              icon: 'business-outline',
              isActive: s.isActive !== false
            });
          }
        }
      }

      this.allOptions = options;
      this.loadedContextKey = contextKey;
      this.hasPartialFailure = !(budgetOk && meetingsOk && sectionsOk);
      this.optionsLoaded.emit(this.allOptions);
    } catch {
      if (seq === this.loadSeq && !sameContext) {
        this.allOptions = [];
      }
      if (seq === this.loadSeq) {
        this.hasPartialFailure = true;
      }
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
      }
    }
  }

  private isSelectedHistoricalCode(code: string): boolean {
    return Boolean(this.value && code && this.value.trim().toLowerCase() === code.trim().toLowerCase());
  }

  get filteredOptions(): UniversalCodeOption[] {
    let list = this.allOptions;

    // Filter inactive codes out of selectable dropdown (keep visible if already set or includeInactive is enabled)
    if (!this.includeInactive) {
      list = list.filter((o) => o.isActive !== false || this.isSelectedHistoricalCode(o.code));
    }

    // Filter by allowed categories
    if (this.allowedCategories && this.allowedCategories.length > 0) {
      list = list.filter((o) => this.allowedCategories!.includes(o.category));
    }

    // Filter by active category tab
    if (this.selectedCategory !== 'ALL') {
      list = list.filter((o) => o.category === this.selectedCategory);
    }

    // Filter by search text
    const query = normalizeSearchText((this.searchQuery || '').trim());
    if (query) {
      list = list.filter(
        (o) =>
          matchesSearch(o.code, query) ||
          matchesSearch(o.lineNumber, query) ||
          matchesSearch(o.name, query) ||
          matchesSearch(o.subtitle, query)
      );
    }

    return list;
  }

  get selectedOption(): UniversalCodeOption | undefined {
    return this.allOptions.find((o) => o.code === this.value);
  }

  get selectedOptions(): UniversalCodeOption[] {
    if (!this.multiple || !this.selectedOptionKeys?.length) return [];
    const byKey = new Map(this.allOptions.map((o) => [o.optionKey, o]));
    return this.selectedOptionKeys.map((k) => byKey.get(k)).filter((o): o is UniversalCodeOption => Boolean(o));
  }

  public isOptionSelected(option: UniversalCodeOption): boolean {
    if (this.multiple) {
      return (this.selectedOptionKeys || []).includes(option.optionKey);
    }
    return option.code === this.value;
  }

  get hasActiveSelection(): boolean {
    return this.multiple ? (this.selectedOptionKeys || []).length > 0 : Boolean(this.value);
  }

  public getCategoryCount(cat: UniversalCodeCategory): number {
    const visible = this.includeInactive
      ? this.allOptions
      : this.allOptions.filter((o) => o.isActive !== false);
    if (cat === 'ALL') {
      if (this.allowedCategories && this.allowedCategories.length > 0) {
        return visible.filter((o) => this.allowedCategories!.includes(o.category)).length;
      }
      return visible.length;
    }
    return visible.filter((o) => o.category === cat).length;
  }

  public isCategoryAllowed(cat: UniversalCodeCategory): boolean {
    if (cat === 'ALL') return true;
    if (!this.allowedCategories || this.allowedCategories.length === 0) return true;
    return this.allowedCategories.includes(cat);
  }

  private setModalFocusTrapDisabled(disable: boolean): void {
    if (disable) {
      if (this.modifiedModalEl) return;
      const modal = this.elementRef.nativeElement?.closest?.('ion-modal') as HTMLElement | null;
      if (modal) {
        this.modifiedModalEl = modal;
        this.modalHadDisableClass = modal.classList.contains('ion-disable-focus-trap');
        if (!this.modalHadDisableClass) {
          modal.classList.add('ion-disable-focus-trap');
        }
      }
      return;
    }

    if (this.modifiedModalEl) {
      if (!this.modalHadDisableClass) {
        this.modifiedModalEl.classList.remove('ion-disable-focus-trap');
      }
      this.modifiedModalEl = null;
      this.modalHadDisableClass = false;
    }
  }

  private setOpenState(nextOpen: boolean): void {
    if (this.isOpen === nextOpen) return;
    this.isOpen = nextOpen;
    this.setModalFocusTrapDisabled(nextOpen);

    if (nextOpen) {
      const triggerEl = this.triggerOrigin?.elementRef?.nativeElement as HTMLElement | undefined;
      const triggerWidth = triggerEl ? triggerEl.getBoundingClientRect().width : 340;
      const maxViewportWidth = Math.max(240, window.innerWidth - 24);
      this.overlayMinWidth = Math.min(Math.max(triggerWidth, 340), maxViewportWidth);
      this.searchQuery = '';
      if (!this.isCategoryAllowed(this.selectedCategory)) {
        this.selectedCategory = 'ALL';
      }
      if (this.hasPartialFailure || (this.allOptions.length === 0 && !this.loading)) {
        void this.loadCodes(this.targetYear, true);
      }
      this.onTouched();
    } else {
      this.selectedCategory = 'ALL';
      this.searchQuery = '';
      if (this.focusTimer) {
        clearTimeout(this.focusTimer);
        this.focusTimer = undefined;
      }
    }
  }

  public onOverlayAttach(): void {
    if (!this.isOpen) return;
    this.setModalFocusTrapDisabled(true);
    this.connectedOverlay?.overlayRef?.updatePosition();
    if (this.focusTimer) clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => {
      if (!this.isOpen) return;
      this.searchInput?.nativeElement?.focus({ preventScroll: true });
    }, 0);
  }

  public onOverlayDetach(): void {
    this.setOpenState(false);
  }

  public toggleOpen(): void {
    if (this.disabled) return;
    this.setOpenState(!this.isOpen);
  }

  public selectCode(option: UniversalCodeOption): void {
    if (this.multiple) {
      const current = [...(this.selectedOptionKeys || [])];
      const idx = current.indexOf(option.optionKey);
      const next = idx >= 0 ? current.filter((k) => k !== option.optionKey) : [...current, option.optionKey];
      this.emitMultipleChange(next);
      return;
    }

    this.value = option.code;
    this.onChange(this.value);
    this.codeSelected.emit(option);
    this.setOpenState(false);
    this.searchQuery = '';
  }

  public removeSelectedOption(option: UniversalCodeOption, event?: MouseEvent): void {
    if (event) event.stopPropagation();
    if (!this.multiple || this.disabled) return;
    const next = (this.selectedOptionKeys || []).filter((k) => k !== option.optionKey);
    this.emitMultipleChange(next);
  }

  public selectAllFiltered(): void {
    if (!this.multiple) return;
    const set = new Set(this.selectedOptionKeys || []);
    for (const opt of this.filteredOptions) {
      set.add(opt.optionKey);
    }
    this.emitMultipleChange(Array.from(set));
  }

  private emitMultipleChange(nextKeys: string[]): void {
    this.selectedOptionKeys = nextKeys;
    this.selectedOptionKeysChange.emit(nextKeys);
    this.selectedOptionsChange.emit(this.selectedOptions);
  }

  public clearSelection(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    if (this.multiple) {
      this.emitMultipleChange([]);
      return;
    }
    this.value = '';
    this.onChange('');
    this.codeSelected.emit(null);
  }

  public onOverlayOutsideClick(event: MouseEvent): void {
    const triggerEl = this.triggerOrigin?.elementRef?.nativeElement as HTMLElement | undefined;
    if (triggerEl && event.target instanceof Node && triggerEl.contains(event.target)) {
      return;
    }
    this.setOpenState(false);
  }
}
