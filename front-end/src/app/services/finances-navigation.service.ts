import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { BehaviorSubject, Observable, skip } from 'rxjs';
import {
  AnnualBudget,
  BudgetLineItem,
  DynamicBudgetGroup,
  isBudgetGroup,
  isBudgetLine
} from '@models/annual-budget.model';
import { FinancesStateService } from './finances-state.service';
import { FinancesService } from './finances.service';
import { Currency, FinancialRequest } from '@models/financial-request.model';

export interface AdvancePrefillPayload {
  sourceRequestId?: string;
  recipientName?: string;
  recipientUserId?: string;
  recipientEmail?: string;
  iban?: string;
  swiftBic?: string;
  explanationAndBudget?: string;
  currency?: Currency;
  payoutGrossAmount?: number;
}

export interface DelegationPrefillPayload {
  sourceRequestId?: string;
  receivedDate?: string;
  recipientName?: string;
  recipientRole?: string;
  recipientUserId?: string;
  recipientEmail?: string;
  iban?: string;
  purpose?: string;
  costsAmount?: number;
}

export interface JumpTarget {
  subtab: string;
  targetId?: string;
  code?: string;
  year?: number;
  highlight?: boolean;
  openEditor?: boolean;
  filters?: Record<string, any>;
  resetFilters?: boolean;
  prefillAdvance?: AdvancePrefillPayload;
  prefillDelegation?: DelegationPrefillPayload;
}

@Injectable({ providedIn: 'root' })
export class FinancesNavigationService {
  private router = inject(Router);
  private stateService = inject(FinancesStateService);
  private financesService = inject(FinancesService);

  private readonly _jumpTarget$ = new BehaviorSubject<JumpTarget | null>(null);
  public readonly jumpTarget$: Observable<JumpTarget | null> = this._jumpTarget$.asObservable();
  private isNavigatingJump = false;

  constructor() {
    this.stateService.activeSubtab$.pipe(skip(1)).subscribe(() => {
      if (!this.isNavigatingJump && this._jumpTarget$.value) {
        this._jumpTarget$.next(null);
      }
    });
    this.stateService.activeYear$.pipe(skip(1)).subscribe(() => {
      if (!this.isNavigatingJump && this._jumpTarget$.value) {
        this._jumpTarget$.next(null);
      }
    });
  }

  /**
   * Jump to any finances subtab and optionally target a specific record or code.
   */
  public jumpTo(target: JumpTarget): void {
    const year = target.year || this.stateService.activeYear;
    if (target.filters) {
      this.stateService.saveSubtabViewState(
        target.subtab,
        {
          page: 1,
          searchQuery: '',
          filters: { ...target.filters }
        },
        year,
        { replaceFilters: target.resetFilters !== false }
      );
    }
    this.isNavigatingJump = true;
    try {
      this.stateService.setYear(year, false);
      this.stateService.setSubtab(target.subtab, false);
      this._jumpTarget$.next(target);
    } finally {
      this.isNavigatingJump = false;
    }

    this.router.navigate(['/t/finances'], {
      queryParams: {
        year,
        subtab: target.subtab,
        targetId: target.targetId || null,
        code: target.code || null
      },
      queryParamsHandling: 'merge'
    });
  }

  public jumpToCreateAdvanceFromRequest(req: FinancialRequest): void {
    const year = Number(req.year) || new Date().getFullYear();
    const isEur = req.currency === 'EUR';
    const prefillAdvance: AdvancePrefillPayload = {
      sourceRequestId: req.requestId,
      recipientName: isEur
        ? (req.accountHolderNameEUR || req.accountHolderName || req.userDisplayName || '')
        : (req.accountHolderName || req.userDisplayName || ''),
      recipientUserId: req.userId || '',
      recipientEmail: (req.userNotificationEmail || req.userEmail || '').trim().toLowerCase() || undefined,
      iban: isEur ? (req.ibanEUR || req.iban || '') : (req.iban || ''),
      swiftBic: isEur ? (req.swiftBicEUR || req.swiftBic || '') : (req.swiftBic || ''),
      explanationAndBudget: req.explanationAndBudget || req.generalExplanation || '',
      currency: isEur ? 'EUR' : 'PLN',
      payoutGrossAmount: Number(req.requestedAmountPLN ?? req.totalGrossAmount) || undefined
    };
    this.jumpTo({
      subtab: 'ADVANCES',
      year,
      prefillAdvance
    });
  }

  public jumpToCreateDelegationFromRequest(req: FinancialRequest): void {
    const year = Number(req.year) || new Date().getFullYear();
    const submittedIso = String(req.submittedAt || req.createdAt || '').substring(0, 10);
    const prefillDelegation: DelegationPrefillPayload = {
      sourceRequestId: req.requestId,
      receivedDate: /^\d{4}-\d{2}-\d{2}$/.test(submittedIso) ? submittedIso : undefined,
      recipientName: req.accountHolderName || req.userDisplayName || '',
      recipientRole: req.position || '',
      recipientUserId: req.userId || '',
      recipientEmail: (req.userNotificationEmail || req.userEmail || '').trim().toLowerCase() || undefined,
      iban: req.iban || '',
      purpose: req.generalExplanation || req.explanationAndBudget || '',
      costsAmount:
        Number(
          typeof req.getGrossAmountPLN === 'function'
            ? req.getGrossAmountPLN()
            : req.delegationCorrected && req.delegationCorrectedAmount !== undefined
              ? req.delegationCorrectedAmount
              : req.delegationTotalAmount ?? req.totalGrossAmount
        ) || undefined
    };
    this.jumpTo({
      subtab: 'DELEGATIONS',
      year,
      prefillDelegation
    });
  }

  /**
   * Clear active jump target after the target component has highlighted or opened the record.
   */
  public clearJumpTarget(options?: { replaceUrl?: boolean; keepCode?: boolean }): void {
    this._jumpTarget$.next(null);
    this.router.navigate([], {
      queryParams: options?.keepCode ? { targetId: null } : { code: null, targetId: null },
      queryParamsHandling: 'merge',
      replaceUrl: options?.replaceUrl ?? true
    });
  }

  /**
   * Jump helpers for common relationships
   */
  /**
   * Smart code jump: routes budget/out-of-budget codes to BUDGET,
   * section subaccount codes to SECTIONS, and sub-budget codes to SUB_BUDGETS.
   */
  public async jumpToCode(code: string, year?: number): Promise<void> {
    const clean = (code || '').trim();
    if (!clean) return;

    const targetYear = year || this.stateService.activeYear;
    const cleanLower = clean.toLowerCase();

    try {
      const [budget, sections, meetings] = await Promise.all([
        this.financesService.getBudget(targetYear, { skipExecution: true }).catch(() => null),
        this.financesService.getSections(targetYear, { skipExecution: true }).catch(() => []),
        this.financesService.getMeetings(targetYear, { skipExecution: true }).catch(() => [])
      ]);

      if (this.hasCodeInBudget(budget, cleanLower)) {
        this.jumpTo({ subtab: 'BUDGET', code: clean, year: targetYear });
        return;
      }

      const matchedSection = (sections || []).find((s) => {
        const sCode = (s.sectionCode || (s as any).code || '').trim().toLowerCase();
        return s.id === clean || sCode === cleanLower;
      });
      if (matchedSection) {
        const secCode = (matchedSection.sectionCode || (matchedSection as any).code || clean).trim();
        this.jumpTo({
          subtab: 'SECTIONS',
          targetId: matchedSection.id || secCode,
          code: secCode,
          year: targetYear
        });
        return;
      }

      for (const m of meetings || []) {
        if (m.subBudgetKind === 'GROUP') {
          const matchedLine = (m.lines || []).find(
            (ln) => (ln.code || '').trim().toLowerCase() === cleanLower
          );
          if (matchedLine || m.id === clean) {
            this.jumpTo({
              subtab: 'SUB_BUDGETS',
              targetId: m.id,
              code: matchedLine ? matchedLine.code.trim() : clean,
              year: targetYear
            });
            return;
          }
          continue;
        }
        const mCode = (m.code || '').trim().toLowerCase();
        if (m.id === clean || mCode === cleanLower) {
          this.jumpTo({
            subtab: 'SUB_BUDGETS',
            targetId: m.id || m.code || clean,
            code: (m.code || clean).trim(),
            year: targetYear
          });
          return;
        }
      }
    } catch {
      // Fallback to budget tab below
    }

    this.jumpTo({ subtab: 'BUDGET', code: clean, year: targetYear });
  }

  private hasCodeInBudget(budget: AnnualBudget | null | undefined, cleanLower: string): boolean {
    if (!budget || !cleanLower) return false;

    const checkNodes = (nodes: (DynamicBudgetGroup | BudgetLineItem)[] | undefined): boolean => {
      for (const node of nodes || []) {
        if (isBudgetLine(node)) {
          if ((node.code || '').trim().toLowerCase() === cleanLower) return true;
        } else if (isBudgetGroup(node)) {
          if ((node.code || '').trim().toLowerCase() === cleanLower) return true;
          if (checkNodes(node.items)) return true;
        }
      }
      return false;
    };

    for (const cat of budget.categories || []) {
      if (checkNodes(cat.revenues?.items) || checkNodes(cat.expenses?.items)) {
        return true;
      }
    }

    return (budget.outOfBudgetCodes || []).some(
      (oob) => (oob.code || '').trim().toLowerCase() === cleanLower
    );
  }

  public jumpToBudgetLine(code: string, year?: number): void {
    void this.jumpToCode(code, year);
  }

  public jumpToDocument(documentId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'DOCUMENTS',
      targetId: documentId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToTransaction(transactionId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'TRANSACTIONS',
      targetId: transactionId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToAdvance(advanceId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'ADVANCES',
      targetId: advanceId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToMeeting(meetingIdOrCode: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'SUB_BUDGETS',
      code: meetingIdOrCode,
      targetId: meetingIdOrCode,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToSection(sectionIdOrCode: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'SECTIONS',
      code: sectionIdOrCode,
      targetId: sectionIdOrCode,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToDelegation(delegationId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'DELEGATIONS',
      targetId: delegationId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToGrant(grantId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'GRANTS',
      targetId: grantId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToFiscal(reportId?: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'FISCAL',
      targetId: reportId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToFilteredDocuments(
    filters: {
      typeFilter?: 'ALL' | 'COST' | 'REVENUE';
      statusFilter?: 'ALL' | 'UNPAID' | 'UNPAID_WITH_DEADLINE' | 'OVERDUE' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY';
      extraFilter?: 'ALL' | 'NEEDS_CODING' | 'KSEF' | 'MANUAL';
      currencyFilter?: 'ALL' | 'PLN' | 'EUR';
      flaggedOnly?: boolean;
    },
    year?: number
  ): void {
    this.jumpTo({
      subtab: 'DOCUMENTS',
      year,
      resetFilters: true,
      filters: {
        typeFilter: filters.typeFilter || 'ALL',
        statusFilter: filters.statusFilter || 'ALL',
        extraFilter: filters.extraFilter || 'ALL',
        currencyFilter: filters.currencyFilter || 'ALL',
        flaggedOnly: Boolean(filters.flaggedOnly),
        dateFrom: '',
        dateTo: '',
        amountFrom: '',
        amountTo: ''
      }
    });
  }

  public jumpToFilteredTransactions(
    filters: {
      accountFilter?: 'BANK' | 'CASH' | 'ALL';
      currencyFilter?: 'ALL' | 'PLN' | 'EUR';
      settlementFilter?: 'ALL' | 'SETTLED' | 'UNSETTLED' | 'DISCREPANCY';
      flaggedOnly?: boolean;
    },
    year?: number
  ): void {
    this.jumpTo({
      subtab: 'TRANSACTIONS',
      year,
      resetFilters: true,
      filters: {
        ...(filters.accountFilter ? { accountFilter: filters.accountFilter } : {}),
        currencyFilter: filters.currencyFilter || 'ALL',
        settlementFilter: filters.settlementFilter || 'ALL',
        flaggedOnly: Boolean(filters.flaggedOnly),
        dateFrom: '',
        dateTo: '',
        amountFrom: '',
        amountTo: ''
      }
    });
  }

  public jumpToFilteredAdvances(
    filters: {
      statusFilter?: 'ALL' | 'UNSETTLED' | 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED';
    },
    year?: number
  ): void {
    this.jumpTo({
      subtab: 'ADVANCES',
      year,
      resetFilters: true,
      filters: {
        statusFilter: filters.statusFilter || 'ALL'
      }
    });
  }

  public jumpToTransfer(transferId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'INTERNAL',
      targetId: transferId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }

  public jumpToDeposit(depositId: string, year?: number, options?: { openEditor?: boolean }): void {
    this.jumpTo({
      subtab: 'DEPOSITS',
      targetId: depositId,
      year,
      ...(options?.openEditor ? { openEditor: true } : {})
    });
  }
}
