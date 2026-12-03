import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ToastController, LoadingController, ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { FinancesService } from '../../../../services/finances.service';
import { KsefSyncService } from '../../../../services/ksef-sync.service';
import { AppService } from '../../../../app.service';
import { DocumentRecord } from '@models/accounting-document.model';
import { formatNip, normalizeNip } from '@models/nip.util';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { SectionSubAccount, InternalTransfer, DelegationRecord } from '@models/subledgers.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AppPermission } from '@models/configurations.model';
import { SectionEditModalComponent } from '../../modals/section-edit-modal/section-edit-modal.component';
import { DocumentEditModalComponent } from '../../modals/document-edit-modal/document-edit-modal.component';

@Component({
  selector: 'app-sections-subtab',
  templateUrl: './sections-subtab.component.html',
  styleUrls: ['./sections-subtab.component.scss']
})
export class SectionsSubtabComponent implements OnInit, OnDestroy {
  public stateService = inject(FinancesStateService);
  public navService = inject(FinancesNavigationService);
  private financesService = inject(FinancesService);
  private ksefSyncService = inject(KsefSyncService);
  public app = inject(AppService);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private modalCtrl = inject(ModalController);
  private translate = inject(TranslateService);
  private route = inject(ActivatedRoute);

  sections: SectionSubAccount[] = [];
  transactions: BankTransactionRecord[] = [];
  transfers: InternalTransfer[] = [];
  delegations: DelegationRecord[] = [];
  documents: DocumentRecord[] = [];

  loading: boolean = true;
  searchQuery: string = '';
  expandedSectionId: string | null = null;
  highlightedSectionId: string | null = null;

  private pendingTargetKey: string | null = null;
  private clearHighlightTimer?: ReturnType<typeof setTimeout>;
  private subs: Subscription[] = [];

  ngOnInit(): void {
    const snapTarget = this.route.snapshot.queryParams['targetId'] || this.route.snapshot.queryParams['code'];
    if (snapTarget) {
      this.pendingTargetKey = snapTarget;
    }

    this.subs.push(
      this.navService.jumpTarget$.subscribe((target) => {
        if (target?.subtab === 'SECTIONS' && (target.targetId || target.code)) {
          this.pendingTargetKey = target.targetId || target.code || null;
          if (this.pendingTargetKey && !this.loading && this.sections.length > 0) {
            this.resolveHighlightTarget(this.pendingTargetKey);
          }
        }
      })
    );

    this.subs.push(
      this.stateService.activeYear$.subscribe((year) => {
        this.loadSectionsData(year);
      })
    );

    this.subs.push(
      this.ksefSyncService.syncCompleted$.subscribe((summary) => {
        if (summary && (summary.createdCount > 0 || summary.updatedCount > 0)) {
          this.loadSectionsData(this.stateService.activeYear);
        }
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    if (this.clearHighlightTimer) {
      clearTimeout(this.clearHighlightTimer);
    }
  }

  private resolveHighlightTarget(targetKey: string): void {
    const key = (targetKey || '').trim();
    const keyLower = key.toLowerCase();
    const match = this.sections.find((s) => {
      const sCode = (s.sectionCode || (s as any).code || '').trim().toLowerCase();
      return s.id === key || (keyLower && sCode === keyLower);
    });
    if (!match) return;

    if (this.searchQuery && !this.filteredSections.some((s) => s.id === match.id)) {
      this.searchQuery = '';
    }
    this.highlightedSectionId = match.id;
    this.pendingTargetKey = null;
    this.navService.clearJumpTarget({ replaceUrl: true });
    if (this.clearHighlightTimer) clearTimeout(this.clearHighlightTimer);
    this.clearHighlightTimer = setTimeout(() => {
      this.highlightedSectionId = null;
      this.clearHighlightTimer = undefined;
    }, 4000);
    setTimeout(() => {
      const el = document.getElementById(`section-${match.id}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
  }

  get canEdit(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      user.hasPermission(AppPermission.FINANCES.PARENT)
    );
  }

  get isArchived(): boolean {
    return this.stateService.isArchived;
  }

  async loadSectionsData(year: number): Promise<void> {
    this.loading = true;
    try {
      const [currentYearSections, prevYearSections, txs, transfers, delegations, docs] = await Promise.all([
        this.financesService.getSections(year),
        this.financesService.getSections(year - 1).catch(() => []),
        this.financesService.getTransactions(year).catch(() => []),
        this.financesService.getTransfers(year).catch(() => []),
        this.financesService.getDelegations(year).catch(() => []),
        this.financesService.getDocuments(year, { skipSign: true }).catch(() => [])
      ]);

      this.transactions = txs || [];
      this.transfers = transfers || [];
      this.delegations = delegations || [];
      this.documents = docs || [];

      // Map previous year closing saldos by code
      const prevSaldoMap = new Map<string, number>();
      for (const p of prevYearSections || []) {
        const pCode = (p.sectionCode || (p as any).code || '').trim().toLowerCase();
        if (pCode) {
          prevSaldoMap.set(pCode, p.saldo ?? p.currentBalance ?? p.startingBalance ?? 0);
        }
      }

      // If a section was deactivated in a prior year, it shouldn't show in current year unless already persisted in current year
      this.sections = (currentYearSections || []).filter((s) => {
        if (s.deactivatedAtYear && s.deactivatedAtYear < year && !s.isActive) {
          return false;
        }
        return true;
      });

      // Calculate dynamic accounting columns for each section
      for (const s of this.sections) {
        const code = (s.sectionCode || (s as any).code || '').trim();
        const codeLower = code.toLowerCase();

        // 1. Starting balance: from previous year closing saldo if available
        if (prevSaldoMap.has(codeLower)) {
          s.startingBalance = prevSaldoMap.get(codeLower)!;
        } else if (s.startingBalance === undefined) {
          s.startingBalance = 0;
        }

        // 2. Transactions (Inflows and Outflows for this section code)
        let rev = 0;
        let cost = 0;
        for (const t of this.transactions) {
          if (t.directCodeSplits?.length) {
            for (const sp of t.directCodeSplits) {
              if ((sp.code || '').trim().toLowerCase() === codeLower) {
                const spAmt = Number(sp.amount) || 0;
                if (t.amount >= 0) rev += spAmt;
                else cost += spAmt;
              }
            }
          } else if ((t.directBudgetCode || '').trim().toLowerCase() === codeLower) {
            const amt = Math.abs(t.amount);
            if (t.amount >= 0) rev += amt;
            else cost += amt;
          }
        }
        s.txRevenues = Math.round(rev * 100) / 100;
        s.txCosts = Math.round(cost * 100) / 100;
        s.txBalance = Math.round((s.txRevenues - s.txCosts) * 100) / 100;

        // 3. Internal transfers (toCode vs fromCode)
        let trIn = 0;
        let trOut = 0;
        for (const tr of this.transfers) {
          const amt = Number(tr.amount) || 0;
          if ((tr.toCode || '').trim().toLowerCase() === codeLower) trIn += amt;
          if ((tr.fromCode || '').trim().toLowerCase() === codeLower) trOut += amt;
        }
        s.internalTransfersNet = Math.round((trIn - trOut) * 100) / 100;

        // 4. Delegations (costsAmount assigned to expensesBudgetCode, plus diems if diemsBudgetCode matches section)
        let delCost = 0;
        for (const d of this.delegations) {
          delCost += this.getSectionDelegationAmount(d, code);
        }
        s.delegationsTotal = Math.round(delCost * 100) / 100;

        // 5. Final Saldo
        s.saldo = Math.round((s.startingBalance + s.txBalance + s.internalTransfersNet - s.delegationsTotal) * 100) / 100;
        s.currentBalance = s.saldo;
      }

      if (this.pendingTargetKey) {
        this.resolveHighlightTarget(this.pendingTargetKey);
      }
    } catch (err: any) {
      console.error('Failed to load sections data', err);
    } finally {
      this.loading = false;
    }
  }

  get filteredSections(): SectionSubAccount[] {
    if (!this.searchQuery.trim()) return this.sections;
    const raw = this.searchQuery.trim();
    const q = normalizeSearchText(raw);
    const qDigits = raw.replace(/[^0-9]/g, '');
    return this.sections.filter(
      (s) =>
        matchesSearch(s.sectionCode, q) ||
        matchesSearch(s.sectionName, q) ||
        matchesSearch(s.universityName, q) ||
        (qDigits && s.getAllNips().some((nip) => nip.includes(qDigits)))
    );
  }

  get canViewDocuments(): boolean {
    const user = this.app.currentUser;
    if (!user) return false;
    return (
      user.isAdministrator ||
      user.isManager ||
      user.isAuditor ||
      user.hasPermission(AppPermission.FINANCES.PARENT) ||
      user.hasPermission(AppPermission.FINANCES.DOCUMENTS)
    );
  }

  formatNipDisplay(nip: string): string {
    return formatNip(nip);
  }

  private getDocTargetNips(doc: DocumentRecord): string[] {
    const nips: string[] = [];
    const buyerNip = normalizeNip(doc.issuedToTaxId);
    if (buyerNip) nips.push(buyerNip);
    for (const tp of doc.thirdParties || []) {
      const tpNip = normalizeNip(tp.taxId);
      if (tpNip && !nips.includes(tpNip)) nips.push(tpNip);
    }
    return nips;
  }

  getSectionIssuedDocuments(section: SectionSubAccount): DocumentRecord[] {
    const allNips = new Set(section.getAllNips());
    if (allNips.size === 0) return [];
    return this.documents.filter((doc) => {
      if (doc.documentType !== 'REVENUE') return false;
      const docNips = this.getDocTargetNips(doc);
      return docNips.some((n) => allNips.has(n));
    });
  }

  getIssuedDocMatchType(section: SectionSubAccount, doc: DocumentRecord): 'SECTION' | 'UNIVERSITY' | 'BOTH' {
    const docNips = this.getDocTargetNips(doc);
    const secMatch = (section.sectionNips || []).some((n) => docNips.includes(n));
    const uniMatch = (section.universityNips || []).some((n) => docNips.includes(n));
    if (secMatch && uniMatch) return 'BOTH';
    if (uniMatch) return 'UNIVERSITY';
    return 'SECTION';
  }

  isIssuedDocPaid(doc: DocumentRecord): boolean {
    if (doc.status === 'SETTLED' || doc.status === 'PAID') return true;
    return (doc.paidAmount || 0) >= doc.grossAmount && doc.grossAmount > 0;
  }

  isIssuedDocPartiallyPaid(doc: DocumentRecord): boolean {
    if (this.isIssuedDocPaid(doc)) return false;
    return (doc.paidAmount || 0) > 0 && (doc.paidAmount || 0) < doc.grossAmount;
  }

  async openDocumentModal(doc: DocumentRecord, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    const modal = await this.modalCtrl.create({
      component: DocumentEditModalComponent,
      componentProps: {
        document: doc,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived && this.canViewDocuments
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedDocument) {
      await this.loadSectionsData(this.stateService.activeYear);
    }
  }

  get totalSectionsSaldo(): number {
    return this.filteredSections.reduce((sum, s) => sum + (s.saldo ?? s.currentBalance ?? 0), 0);
  }

  toggleDrilldown(sectionId: string): void {
    this.expandedSectionId = this.expandedSectionId === sectionId ? null : sectionId;
  }

  getSectionTransactions(sectionCode: string): BankTransactionRecord[] {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    return this.transactions.filter(
      (t) =>
        (t.directBudgetCode || '').trim().toLowerCase() === codeLower ||
        t.directCodeSplits?.some((sp) => (sp.code || '').trim().toLowerCase() === codeLower)
    );
  }

  getSectionTransfers(sectionCode: string): InternalTransfer[] {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    return this.transfers.filter(
      (tr) =>
        (tr.toCode || '').trim().toLowerCase() === codeLower ||
        (tr.fromCode || '').trim().toLowerCase() === codeLower
    );
  }

  getSectionDelegations(sectionCode: string): DelegationRecord[] {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    return this.delegations.filter((d) => {
      const expMatch = (d.expensesBudgetCode || d.budgetCode || '').trim().toLowerCase() === codeLower;
      const diemMatch =
        (d.diemsBudgetCode || d.diemBudgetCode || '').trim().toLowerCase() === codeLower &&
        (Number(d.diemAmount) || 0) !== 0;
      return expMatch || diemMatch;
    });
  }

  getSectionDelegationAmount(d: DelegationRecord, sectionCode: string): number {
    const codeLower = (sectionCode || '').trim().toLowerCase();
    let total = 0;
    if ((d.expensesBudgetCode || d.budgetCode || '').trim().toLowerCase() === codeLower) {
      total += Number(d.costsAmount ?? d.ticketsAmount ?? 0);
    }
    if ((d.diemsBudgetCode || d.diemBudgetCode || '').trim().toLowerCase() === codeLower) {
      total += Number(d.diemAmount) || 0;
    }
    return Math.round(total * 100) / 100;
  }

  async openAddSectionAlert(): Promise<void> {
    if (!this.canEdit || this.isArchived) return;
    const modal = await this.modalCtrl.create({
      component: SectionEditModalComponent,
      componentProps: {
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedSection) {
      await this.loadSectionsData(this.stateService.activeYear);
    }
  }

  async openEditSectionModal(s: SectionSubAccount, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    const modal = await this.modalCtrl.create({
      component: SectionEditModalComponent,
      componentProps: {
        section: s,
        year: this.stateService.activeYear,
        canEdit: this.canEdit && !this.isArchived
      }
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.savedSection) {
      await this.loadSectionsData(this.stateService.activeYear);
    }
  }

  async toggleSectionActive(s: SectionSubAccount, event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.canEdit || this.isArchived) return;

    s.isActive = !s.isActive;
    if (!s.isActive) {
      s.deactivatedAtYear = this.stateService.activeYear;
    } else {
      s.deactivatedAtYear = undefined;
    }

    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      await this.financesService.saveSection(s);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.SAVE_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
    }
  }
}
