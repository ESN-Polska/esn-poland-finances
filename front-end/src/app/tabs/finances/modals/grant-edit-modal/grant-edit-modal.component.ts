import {
  Component,
  DestroyRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  SimpleChanges,
  inject
} from '@angular/core';
import { AlertController, LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DocumentAttachmentItem, DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import {
  GrantBudgetItem,
  GrantCalculationMode,
  GrantCostAllocation,
  GrantCurrency,
  GrantLinkedCostSummary,
  GrantLinkedTransaction,
  GrantStatus,
  computeGrantConvertedAmounts,
  extractIsoYearFromDate,
  resolveDelegationGrantBaseAmount,
  resolveDelegationPayoutBaseDate,
  resolveGrantDocumentBaseAmount,
  roundGrant2
} from '@models/grant-execution.util';
import {
  DelegationRecord,
  GrantRecord,
  SubledgerLinkedTxSummary
} from '@models/subledgers.model';
import { AppService } from '../../../../app.service';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { MediaService } from '../../../../common/media.service';
import { loadGrantPdfContext } from '../../utils/grant-summary-pdf-loader.util';
import { exportGrantSummaryToPdf } from '../../utils/grant-summary-pdf.util';
import { exportSingleGrantPackageZip } from '../../utils/documents-zip-loader.util';
import { fetchNbpRateBeforeDate } from '../../utils/nbp-currency.util';
import {
  FinancesDrawerEditor,
  closeModalOnEntityDeleted,
  confirmFinancesDrawerContinue
} from '../../utils/finances-drawer.util';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';

export type GrantAttachmentSlot = 'offer' | 'contract' | 'report';

interface EditableGrantBudgetItem extends GrantBudgetItem {
  _uiId: string;
}

@Component({
  selector: 'app-grant-edit-modal',
  templateUrl: './grant-edit-modal.component.html',
  styleUrls: ['./grant-edit-modal.component.scss']
})
export class GrantEditModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);
  public app = inject(AppService);
  private uploadTracker = this.mediaService.createSessionUploadTracker();

  @Input() grant?: GrantRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  @Input() hasPrevGrant: boolean = false;
  @Input() hasNextGrant: boolean = false;

  @Output() leftPaneModeChange = new EventEmitter<'TABLE' | 'PREVIEW'>();
  @Output() navigateGrant = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedGrant = new EventEmitter<GrantRecord>();
  @Output() closedPanel = new EventEmitter<{ saved?: boolean }>();
  @Output() attachmentsUpdated = new EventEmitter<DocumentAttachmentItem[]>();

  public isNew: boolean = false;
  public saving: boolean = false;
  public exportingPdf: boolean = false;
  public exportingZip: boolean = false;
  public uploadingSlot: GrantAttachmentSlot | null = null;
  private lastSavedInModal?: GrantRecord;
  private initialSnapshot: string = '';

  // Form state
  public code: string = '';
  public name: string = '';
  public grantor: string = '';
  public agreementNumber: string = '';
  public startDate: string = '';
  public endDate: string = '';
  public currency: GrantCurrency = 'PLN';
  public calculationMode: GrantCalculationMode = 'GROSS';
  public status: GrantStatus = 'OPEN';
  public settledDate: string = '';
  public description: string = '';

  public budgetItems: EditableGrantBudgetItem[] = [];
  public offerAttachments: DocumentAttachmentItem[] = [];
  public contractAttachments: DocumentAttachmentItem[] = [];
  public reportAttachments: DocumentAttachmentItem[] = [];
  public payoutTxLinks: GrantLinkedTransaction[] = [];
  public payoutTxSummaries: SubledgerLinkedTxSummary[] = [];
  public linkedCosts: GrantLinkedCostSummary[] = [];

  // Cached transactions for current year (picker convenience)
  private transactionsCacheByYear = new Map<number, BankTransactionRecord[]>();

  // Direct link assignment form (inline drawer card)
  public showAssignCostBox: boolean = false;
  public assignSourceKind: 'DOCUMENT' | 'DELEGATION' = 'DOCUMENT';
  public assignPickYear: number = new Date().getFullYear();
  public assignTargetSearch: string = '';
  public assignLoadingTargets: boolean = false;
  public assignDocsList: DocumentRecord[] = [];
  public assignDelegationsList: DelegationRecord[] = [];
  public assignSelectedTargetId: string = '';
  public assignGrantBudgetItemId: string = '';
  public assignDocFromGrantAmount: number = 0;
  public assignDocOwnFundsAmount: number = 0;
  public assignTwinEurRate?: number;
  public assignTwinEurDate?: string;
  public assignManualTwinEurRate: boolean = false;
  public assignSubmitting: boolean = false;

  ngOnInit(): void {
    this.initFromInputs();
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'grants' &&
        this.grant?.id === ev.id,
      () => this.uploadTracker.cleanupAll()
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['grant'] && !changes['grant'].firstChange) {
      this.initFromInputs();
    }
  }

  ngOnDestroy(): void {
    this.uploadTracker.destroy();
  }

  private getTodayIso(): string {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  private initFromInputs(): void {
    this.isNew = !this.grant;
    this.showAssignCostBox = false;
    const baseYr = this.grant?.year || this.year || new Date().getFullYear();
    this.assignPickYear = baseYr;

    if (this.grant) {
      this.code = this.grant.code || '';
      this.name = this.grant.name || '';
      this.grantor = this.grant.grantor || '';
      this.agreementNumber = this.grant.agreementNumber || '';
      this.startDate = (this.grant.startDate || '').substring(0, 10) || `${baseYr}-01-01`;
      this.endDate = (this.grant.endDate || '').substring(0, 10) || `${baseYr}-12-31`;
      this.currency = this.grant.currency === 'EUR' ? 'EUR' : 'PLN';
      this.calculationMode = this.grant.calculationMode === 'NET' ? 'NET' : 'GROSS';
      this.status = this.grant.status === 'SETTLED' ? 'SETTLED' : 'OPEN';
      this.settledDate = (this.grant.settledDate || '').substring(0, 10);
      this.description = this.grant.description || '';

      this.budgetItems = (this.grant.budgetItems || []).map((bi, idx) => ({
        ...bi,
        _uiId: bi.id || `gi_${idx + 1}`
      }));
      this.offerAttachments = (this.grant.offerAttachments || []).map((a) => ({ ...a }));
      this.contractAttachments = (this.grant.contractAttachments || []).map((a) => ({ ...a }));
      this.reportAttachments = (this.grant.reportAttachments || []).map((a) => ({ ...a }));
      this.payoutTxLinks = (this.grant.payoutTxLinks || []).map((l) => ({ ...l }));
      this.payoutTxSummaries = (this.grant.payoutTxSummaries || []).map((s) => ({ ...s }));
      this.linkedCosts = (this.grant.linkedCosts || []).map((c) => ({ ...c }));
    } else {
      this.code = '';
      this.name = '';
      this.grantor = '';
      this.agreementNumber = '';
      this.startDate = `${baseYr}-01-01`;
      this.endDate = `${baseYr}-12-31`;
      this.currency = 'PLN';
      this.calculationMode = 'GROSS';
      this.status = 'OPEN';
      this.settledDate = '';
      this.description = '';
      this.budgetItems = [
        {
          id: `gi_${Date.now()}_1`,
          _uiId: `gi_${Date.now()}_1`,
          code: '1',
          name: '',
          grantPlannedAmount: 0,
          ownFundsPlannedAmount: 0
        }
      ];
      this.offerAttachments = [];
      this.contractAttachments = [];
      this.reportAttachments = [];
      this.payoutTxLinks = [];
      this.payoutTxSummaries = [];
      this.linkedCosts = [];
    }

    this.emitAttachmentsUpdated();
    this.initialSnapshot = this.buildSnapshot();
  }

  get isSettled(): boolean {
    return this.status === 'SETTLED';
  }

  get isFieldsEditable(): boolean {
    return this.canEdit && !this.isSettled;
  }

  get allAttachments(): DocumentAttachmentItem[] {
    return [
      ...this.offerAttachments,
      ...this.contractAttachments,
      ...this.reportAttachments
    ];
  }

  private emitAttachmentsUpdated(): void {
    this.attachmentsUpdated.emit(this.allAttachments);
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      code: this.code.trim(),
      name: this.name.trim(),
      grantor: this.grantor.trim(),
      agreementNumber: this.agreementNumber.trim(),
      startDate: this.startDate,
      endDate: this.endDate,
      currency: this.currency,
      calculationMode: this.calculationMode,
      status: this.status,
      settledDate: this.settledDate,
      description: this.description.trim(),
      budgetItems: this.budgetItems.map((bi) => ({
        id: bi.id,
        code: bi.code || '',
        name: bi.name.trim(),
        grantPlannedAmount: roundGrant2(bi.grantPlannedAmount),
        ownFundsPlannedAmount: roundGrant2(bi.ownFundsPlannedAmount)
      })),
      offerKeys: this.offerAttachments.map((a) => a.s3Key || a.fileName),
      contractKeys: this.contractAttachments.map((a) => a.s3Key || a.fileName),
      reportKeys: this.reportAttachments.map((a) => a.s3Key || a.fileName),
      payoutTxLinks: this.payoutTxLinks
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  public get totalGrantPlanned(): number {
    return roundGrant2(this.budgetItems.reduce((s, bi) => s + (Number(bi.grantPlannedAmount) || 0), 0));
  }

  public get totalOwnFundsPlanned(): number {
    return roundGrant2(this.budgetItems.reduce((s, bi) => s + (Number(bi.ownFundsPlannedAmount) || 0), 0));
  }

  public get totalFromGrantExecuted(): number {
    return roundGrant2(this.grant?.totalFromGrantExecuted || 0);
  }

  public get totalOwnFundsExecuted(): number {
    return roundGrant2(this.grant?.totalOwnFundsExecuted || 0);
  }

  public get totalReceivedPayouts(): number {
    return roundGrant2(this.payoutTxLinks.reduce((s, l) => s + (Number(l.amount) || 0), 0));
  }

  public onStatusToggleChanged(): void {
    if (!this.canEdit) return;
    if (this.status === 'SETTLED') {
      this.settledDate = this.settledDate || this.getTodayIso();
    } else {
      this.settledDate = '';
    }
  }

  public addBudgetItem(): void {
    if (!this.isFieldsEditable) return;
    const nextIdx = this.budgetItems.length + 1;
    const id = `gi_${Date.now()}_${nextIdx}`;
    this.budgetItems = [
      ...this.budgetItems,
      {
        id,
        _uiId: id,
        code: String(nextIdx),
        name: '',
        grantPlannedAmount: 0,
        ownFundsPlannedAmount: 0
      }
    ];
  }

  public removeBudgetItem(index: number): void {
    if (!this.isFieldsEditable || this.budgetItems.length <= 1) return;
    const target = this.budgetItems[index];
    const hasLinked = this.linkedCosts.some((c) => c.grantBudgetItemId === target?.id);
    if (hasLinked) {
      void this.showWarning('FINANCES.GRANTS.ALREADY_LINKED_TO_THIS_GRANT');
      return;
    }
    this.budgetItems = this.budgetItems.filter((_, i) => i !== index);
  }

  public getBudgetItemProgressPct(item: EditableGrantBudgetItem): number {
    const plan = Number(item.grantPlannedAmount) || 0;
    const exec = Number(item.fromGrantExecuted) || 0;
    if (plan <= 0) return exec > 0 ? 100 : 0;
    return Math.min(100, Math.round((exec / plan) * 100));
  }

  // Attachments
  public async onSlotFileSelected(slot: GrantAttachmentSlot, event: any): Promise<void> {
    const files: FileList | undefined = event?.target?.files;
    if (!files || files.length === 0 || !this.isFieldsEditable) return;

    this.uploadingSlot = slot;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const uploadRes = await this.mediaService.uploadDocument(file);
        this.uploadTracker.track(uploadRes.s3Key);
        const newAtt: DocumentAttachmentItem = {
          fileId: uploadRes.id,
          fileName: file.name,
          name: file.name,
          fileSize: file.size,
          contentType: file.type || 'application/pdf',
          url: uploadRes.url,
          s3Key: uploadRes.s3Key,
          uploadedAt: new Date().toISOString()
        };
        if (slot === 'offer') {
          this.offerAttachments = [...this.offerAttachments, newAtt];
        } else if (slot === 'contract') {
          this.contractAttachments = [...this.contractAttachments, newAtt];
        } else {
          this.reportAttachments = [...this.reportAttachments, newAtt];
        }
      }
      this.emitAttachmentsUpdated();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.uploadingSlot = null;
      if (event?.target) event.target.value = '';
    }
  }

  public removeSlotAttachment(slot: GrantAttachmentSlot, index: number): void {
    if (!this.isFieldsEditable) return;
    const list =
      slot === 'offer'
        ? this.offerAttachments
        : slot === 'contract'
        ? this.contractAttachments
        : this.reportAttachments;
    const removed = list[index];
    if (removed?.s3Key) {
      this.uploadTracker.release(removed.s3Key);
    }
    const next = list.filter((_, i) => i !== index);
    if (slot === 'offer') this.offerAttachments = next;
    else if (slot === 'contract') this.contractAttachments = next;
    else this.reportAttachments = next;
    this.emitAttachmentsUpdated();
  }

  public previewAttachment(att: DocumentAttachmentItem, event?: Event): void {
    event?.stopPropagation();
    if (this.embeddedMode) {
      this.attachmentsUpdated.emit([att, ...this.allAttachments.filter((a) => a !== att)]);
      this.leftPaneModeChange.emit('PREVIEW');
    } else if (att.url || att.s3Key) {
      void this.mediaService.openProtectedAttachment(
        att,
        this.grant?.id ? { contextType: 'subledger', contextId: this.grant.id } : undefined
      );
    }
  }

  // Payout transactions
  public getTxSummary(txId: string): SubledgerLinkedTxSummary | undefined {
    return this.payoutTxSummaries.find((s) => s.id === txId);
  }

  public async openPayoutTransactionPicker(): Promise<void> {
    if (!this.isFieldsEditable) return;
    const targetYr = this.assignPickYear || extractIsoYearFromDate(this.startDate) || this.year || new Date().getFullYear();
    let txs = this.transactionsCacheByYear.get(targetYr);
    if (!txs) {
      txs = await this.financesService.getTransactions(targetYr).catch(() => []);
      this.transactionsCacheByYear.set(targetYr, txs);
    }

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: txs,
        year: targetYr,
        alreadyLinkedIds: this.payoutTxLinks.map((l) => l.txId),
        documentNumber: this.code.trim(),
        documentLabel: `${this.code.trim()} — ${this.name.trim()}`,
        documentGrossAmount: Math.max(0, roundGrant2(this.totalGrantPlanned - this.totalReceivedPayouts)),
        remainingToPay: Math.max(0, roundGrant2(this.totalGrantPlanned - this.totalReceivedPayouts)),
        documentCurrency: this.currency,
        partyName: this.grantor.trim(),
        initialDirectionFilter: 'ALL',
        customTitle: this.translate.instant('FINANCES.GRANTS.LINK_TX_BTN')
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      const tx: BankTransactionRecord = data.transaction;
      if (this.payoutTxLinks.some((l) => l.txId === tx.id)) return;
      const txCurr: GrantCurrency = (tx.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN';
      const txAmt = roundGrant2(Number(tx.amount) || 0);
      const txDate = String(tx.bookingDate || tx.operationDate || '').trim().substring(0, 10);

      let exchangeRate: number | undefined;
      let exchangeDate: string | undefined;
      let amountInGrant = txAmt;

      if (txCurr !== this.currency) {
        if (tx.exchangeRate && tx.exchangeRate > 0 && tx.exchangeDate) {
          exchangeRate = tx.exchangeRate;
          exchangeDate = tx.exchangeDate;
        } else if (txDate) {
          const nbp = await fetchNbpRateBeforeDate('EUR', txDate);
          if (nbp?.rate) {
            exchangeRate = nbp.rate;
            exchangeDate = nbp.date;
          }
        }
        if (exchangeRate && exchangeRate > 0) {
          amountInGrant =
            txCurr === 'EUR' && this.currency === 'PLN'
              ? roundGrant2(txAmt * exchangeRate)
              : roundGrant2(txAmt / exchangeRate);
        }
      }

      this.payoutTxLinks = [
        ...this.payoutTxLinks,
        {
          txId: tx.id,
          amount: amountInGrant,
          txAmount: txAmt,
          txCurrency: txCurr,
          ...(exchangeRate ? { exchangeRate } : {}),
          ...(exchangeDate ? { exchangeDate } : {})
        }
      ];
      this.payoutTxSummaries = [
        ...this.payoutTxSummaries.filter((s) => s.id !== tx.id),
        {
          id: tx.id,
          bookingDate: tx.bookingDate || tx.operationDate || '',
          transferTitle: tx.transferTitle || '',
          partyName: tx.partyName || '',
          amount: txAmt,
          currency: txCurr
        }
      ];
    }
  }

  public onPayoutRateChanged(link: GrantLinkedTransaction, rawRate: any): void {
    const rate = Number(String(rawRate || '').replace(',', '.'));
    if (!Number.isFinite(rate) || rate <= 0) return;
    link.exchangeRate = rate;
    link.manualExchangeRate = true;
    const txAmt = Number(link.txAmount ?? link.amount) || 0;
    const txCurr = link.txCurrency || this.currency;
    if (txCurr === 'EUR' && this.currency === 'PLN') {
      link.amount = roundGrant2(txAmt * rate);
    } else if (txCurr === 'PLN' && this.currency === 'EUR') {
      link.amount = roundGrant2(txAmt / rate);
    }
  }

  public removePayoutTxLink(index: number): void {
    if (!this.isFieldsEditable) return;
    this.payoutTxLinks = this.payoutTxLinks.filter((_, i) => i !== index);
  }

  public async jumpToPayoutTx(txId: string, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (!txId) return;
    const summary = this.getTxSummary(txId);
    const txYr = extractIsoYearFromDate(summary?.bookingDate) || this.year;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    this.navService.jumpToTransaction(txId, txYr, { openEditor: true });
  }

  // Linked costs navigation & direct assignment from Grant card
  public async jumpToLinkedCost(item: GrantLinkedCostSummary, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    if (item.sourceKind === 'DOCUMENT') {
      this.navService.jumpToDocument(item.sourceId, item.year, { openEditor: true });
    } else {
      this.navService.jumpToDelegation(item.sourceId, item.year, { openEditor: true });
    }
  }

  public get assignableYearOptions(): number[] {
    const startY = extractIsoYearFromDate(this.startDate) || this.year || new Date().getFullYear();
    const endY = Math.max(startY, extractIsoYearFromDate(this.endDate) || startY, new Date().getFullYear());
    const years: number[] = [];
    for (let y = startY; y <= endY + 1; y++) {
      years.push(y);
    }
    return years;
  }

  public toggleAssignCostBox(): void {
    if (!this.isFieldsEditable || this.isNew) return;
    this.showAssignCostBox = !this.showAssignCostBox;
    if (this.showAssignCostBox) {
      this.assignGrantBudgetItemId = this.budgetItems[0]?.id || '';
      void this.loadAssignTargets();
    }
  }

  public async loadAssignTargets(): Promise<void> {
    this.assignLoadingTargets = true;
    this.assignSelectedTargetId = '';
    try {
      if (this.assignSourceKind === 'DOCUMENT') {
        const docs = await this.financesService.getDocuments(this.assignPickYear, { skipSign: true });
        this.assignDocsList = (docs || []).filter(
          (d) => d.documentType !== 'REVENUE' && d.status !== 'CANCELLED' && d.status !== 'DRAFT'
        );
      } else {
        this.assignDelegationsList = await this.financesService.getDelegations(this.assignPickYear, { skipSign: true });
      }
    } finally {
      this.assignLoadingTargets = false;
    }
  }

  public get filteredAssignTargets(): Array<{
    id: string;
    label: string;
    baseAmount: number;
    currency: string;
    baseDate: string;
    doc?: DocumentRecord;
    del?: DelegationRecord;
  }> {
    const q = (this.assignTargetSearch || '').trim().toLowerCase();
    if (this.assignSourceKind === 'DOCUMENT') {
      return this.assignDocsList
        .map((d) => {
          const baseAmount = resolveGrantDocumentBaseAmount(d, this.calculationMode);
          const date = String(d.saleDate || d.issuedOn || '').substring(0, 10);
          return {
            id: d.id,
            label: `${d.invoiceNumber || d.id} • ${d.issuedBy || ''} (${date}) — ${baseAmount.toFixed(2)} ${d.currency || 'PLN'}`,
            baseAmount,
            currency: (d.currency || 'PLN').toUpperCase(),
            baseDate: date,
            doc: d
          };
        })
        .filter((x) => !q || x.label.toLowerCase().includes(q));
    }

    return this.assignDelegationsList
      .map((del) => {
        const baseAmount = resolveDelegationGrantBaseAmount(del);
        const date = resolveDelegationPayoutBaseDate(del);
        return {
          id: del.id,
          label: `${del.sequenceNumber || del.id} • ${del.recipientName || ''} (${date || '—'}) — ${baseAmount.toFixed(2)} PLN`,
          baseAmount,
          currency: 'PLN',
          baseDate: date,
          del
        };
      })
      .filter((x) => !q || x.label.toLowerCase().includes(q));
  }

  public get selectedAssignTarget() {
    if (!this.assignSelectedTargetId) return undefined;
    return this.filteredAssignTargets.find((x) => x.id === this.assignSelectedTargetId);
  }

  public onAssignTargetSelected(): void {
    const selected = this.filteredAssignTargets.find((x) => x.id === this.assignSelectedTargetId);
    if (!selected) return;

    const existingForGrant = this.linkedCosts.filter(
      (c) => c.sourceKind === this.assignSourceKind && c.sourceId === selected.id
    );
    if (existingForGrant.length > 0) {
      this.assignGrantBudgetItemId = existingForGrant[0].grantBudgetItemId;
      this.assignDocFromGrantAmount = roundGrant2(existingForGrant[0].docFromGrantAmount);
      this.assignDocOwnFundsAmount = roundGrant2(existingForGrant[0].docOwnFundsAmount);
    } else {
      this.assignDocFromGrantAmount = roundGrant2(selected.baseAmount);
      this.assignDocOwnFundsAmount = 0;
    }

    this.assignManualTwinEurRate = false;
    this.assignTwinEurRate = undefined;
    this.assignTwinEurDate = undefined;

    if (this.currency === 'EUR' && selected.currency !== 'EUR' && selected.baseDate) {
      const preExistingRate = selected.doc?.grantEurExchangeRate || selected.del?.grantEurExchangeRate;
      const preExistingDate = selected.doc?.grantEurExchangeDate || selected.del?.grantEurExchangeDate;
      if (preExistingRate && preExistingDate) {
        this.assignTwinEurRate = preExistingRate;
        this.assignTwinEurDate = preExistingDate;
      } else {
        void fetchNbpRateBeforeDate('EUR', selected.baseDate).then((nbp) => {
          if (nbp?.rate) {
            this.assignTwinEurRate = nbp.rate;
            this.assignTwinEurDate = nbp.date;
          }
        });
      }
    }
  }

  public async submitDirectCostAssignment(): Promise<void> {
    if (!this.grant?.id || !this.assignSelectedTargetId || !this.assignGrantBudgetItemId || this.assignSubmitting) return;
    const target = this.filteredAssignTargets.find((x) => x.id === this.assignSelectedTargetId);
    if (!target) return;

    const itemObj = this.budgetItems.find((bi) => bi.id === this.assignGrantBudgetItemId);
    const conv = computeGrantConvertedAmounts({
      docCurrency: target.currency,
      docFromGrantAmount: this.assignDocFromGrantAmount,
      docOwnFundsAmount: this.assignDocOwnFundsAmount,
      grantCurrency: this.currency,
      docEurExchangeRate: target.doc?.exchangeRate,
      docEurExchangeDate: target.doc?.exchangeDate,
      grantEurExchangeRate: this.assignTwinEurRate,
      grantEurExchangeDate: this.assignTwinEurDate
    });

    const existingForGrant = (target.doc?.grantAllocations || target.del?.grantAllocations || []).filter(
      (a) => a && a.grantId === this.grant!.id
    );
    const preservedRemainingRows: GrantCostAllocation[] = existingForGrant.slice(1).map((a) => {
      const remItemObj = this.budgetItems.find((bi) => bi.id === a.grantBudgetItemId);
      const remConv = computeGrantConvertedAmounts({
        docCurrency: a.docCurrency || target.currency,
        docFromGrantAmount: a.docFromGrantAmount,
        docOwnFundsAmount: a.docOwnFundsAmount,
        grantCurrency: this.currency,
        docEurExchangeRate: target.doc?.exchangeRate,
        docEurExchangeDate: target.doc?.exchangeDate,
        grantEurExchangeRate: this.assignTwinEurRate,
        grantEurExchangeDate: this.assignTwinEurDate
      });
      return {
        ...a,
        id: a.id || `ga_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        grantId: this.grant!.id,
        grantCode: this.code,
        grantName: this.name,
        grantCurrency: this.currency,
        grantCalculationMode: this.calculationMode,
        grantBudgetItemName: remItemObj?.name || a.grantBudgetItemName,
        docCurrency: a.docCurrency || target.currency,
        docFromGrantAmount: roundGrant2(a.docFromGrantAmount),
        docOwnFundsAmount: roundGrant2(a.docOwnFundsAmount),
        exchangeRate: remConv.exchangeRate,
        exchangeDate: remConv.exchangeDate,
        grantFromGrantAmount: remConv.grantFromGrantAmount,
        grantOwnFundsAmount: remConv.grantOwnFundsAmount
      };
    });

    const allocRow: GrantCostAllocation = {
      id: existingForGrant[0]?.id || `ga_${Date.now()}`,
      grantId: this.grant.id,
      grantCode: this.code,
      grantName: this.name,
      grantCurrency: this.currency,
      grantCalculationMode: this.calculationMode,
      grantBudgetItemId: this.assignGrantBudgetItemId,
      grantBudgetItemName: itemObj?.name,
      docCurrency: target.currency,
      docFromGrantAmount: roundGrant2(this.assignDocFromGrantAmount),
      docOwnFundsAmount: roundGrant2(this.assignDocOwnFundsAmount),
      exchangeRate: conv.exchangeRate,
      exchangeDate: conv.exchangeDate,
      grantFromGrantAmount: conv.grantFromGrantAmount,
      grantOwnFundsAmount: conv.grantOwnFundsAmount,
      ...(existingForGrant[0]?.notes ? { notes: existingForGrant[0].notes } : {})
    };

    this.assignSubmitting = true;
    try {
      const res = await this.financesService.assignGrantCost({
        grantId: this.grant.id,
        sourceKind: this.assignSourceKind,
        sourceId: target.id,
        allocationsForGrant: [allocRow, ...preservedRemainingRows],
        ...(this.assignTwinEurRate ? { grantEurExchangeRate: this.assignTwinEurRate } : {}),
        ...(this.assignTwinEurDate ? { grantEurExchangeDate: this.assignTwinEurDate } : {}),
        manualGrantEurExchangeRate: this.assignManualTwinEurRate
      });

      if (res.grant) {
        this.grant = res.grant;
        this.linkedCosts = (res.grant.linkedCosts || []).map((c) => ({ ...c }));
        this.budgetItems = (res.grant.budgetItems || []).map((bi, idx) => ({
          ...bi,
          _uiId: bi.id || `gi_${idx + 1}`
        }));
        this.savedGrant.emit(res.grant);
      }
      this.showAssignCostBox = false;
      this.assignSelectedTargetId = '';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.GRANTS.EDIT_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.assignSubmitting = false;
    }
  }

  public async removeLinkedCostFromGrant(item: GrantLinkedCostSummary, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (!this.isFieldsEditable || !this.grant?.id || this.assignSubmitting) return;
    this.assignSubmitting = true;
    try {
      const res = await this.financesService.assignGrantCost({
        grantId: this.grant.id,
        sourceKind: item.sourceKind,
        sourceId: item.sourceId,
        allocationsForGrant: []
      });
      if (res.grant) {
        this.grant = res.grant;
        this.linkedCosts = (res.grant.linkedCosts || []).map((c) => ({ ...c }));
        this.budgetItems = (res.grant.budgetItems || []).map((bi, idx) => ({
          ...bi,
          _uiId: bi.id || `gi_${idx + 1}`
        }));
        this.savedGrant.emit(res.grant);
      }
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.assignSubmitting = false;
    }
  }

  // Save & Dismiss
  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(dismissOnSave = true): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const cleanCode = this.code.trim();
    const cleanName = this.name.trim();
    if (!cleanCode) {
      await this.showWarning('FINANCES.GRANTS.VALIDATION_CODE');
      return false;
    }
    if (!cleanName) {
      await this.showWarning('FINANCES.GRANTS.VALIDATION_NAME');
      return false;
    }
    if (!this.startDate || !this.endDate || this.startDate > this.endDate) {
      await this.showWarning('FINANCES.GRANTS.VALIDATION_DATES');
      return false;
    }
    for (const bi of this.budgetItems) {
      if (!String(bi.name || '').trim()) {
        await this.showWarning('FINANCES.GRANTS.VALIDATION_ITEMS_NAME');
        return false;
      }
    }

    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const startYear = extractIsoYearFromDate(this.startDate) || this.year || new Date().getFullYear();
      const payload = new GrantRecord({
        ...(this.grant || {}),
        id: this.grant?.id || `grant_${Date.now()}`,
        year: this.grant?.year || startYear,
        code: cleanCode,
        name: cleanName,
        grantor: this.grantor.trim(),
        agreementNumber: this.agreementNumber.trim(),
        startDate: this.startDate,
        endDate: this.endDate,
        currency: this.currency,
        calculationMode: this.calculationMode,
        status: this.status,
        settledDate: this.status === 'SETTLED' ? (this.settledDate || this.getTodayIso()) : undefined,
        description: this.description.trim(),
        budgetItems: this.budgetItems.map((bi, idx) => ({
          id: bi.id || `gi_${Date.now()}_${idx + 1}`,
          code: String(bi.code || '').trim() || undefined,
          name: String(bi.name || '').trim(),
          description: bi.description,
          grantPlannedAmount: roundGrant2(bi.grantPlannedAmount),
          ownFundsPlannedAmount: roundGrant2(bi.ownFundsPlannedAmount)
        })),
        offerAttachments: this.offerAttachments,
        contractAttachments: this.contractAttachments,
        reportAttachments: this.reportAttachments,
        payoutTxLinks: this.payoutTxLinks
      });

      const saved = await this.financesService.saveGrant(payload);
      this.uploadTracker.markSaved(
        [...this.offerAttachments, ...this.contractAttachments, ...this.reportAttachments].map((a) => a.s3Key)
      );
      const wasNew = this.isNew;
      this.grant = saved;
      this.isNew = false;
      this.initFromInputs();

      const toast = await this.toastCtrl.create({
        message: this.translate.instant(wasNew ? 'FINANCES.GRANTS.SAVE_SUCCESS' : 'FINANCES.GRANTS.EDIT_SUCCESS'),
        duration: 2200,
        color: 'success'
      });
      await toast.present();

      if (this.embeddedMode) {
        this.savedGrant.emit(saved);
      } else if (dismissOnSave) {
        await this.modalCtrl.dismiss({ savedGrant: saved }, 'saved');
      } else {
        this.lastSavedInModal = saved;
      }
      return true;
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.saving = false;
      if (loading) await loading.dismiss();
    }
  }

  private async showWarning(key: string): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(key),
      duration: 2800,
      color: 'warning'
    });
    await toast.present();
  }

  public async exportSummaryPdf(): Promise<void> {
    if (this.isNew || !this.grant || this.exportingPdf) return;
    this.exportingPdf = true;
    try {
      const ctx = await loadGrantPdfContext(this.financesService, this.grant);
      const ok = exportGrantSummaryToPdf({
        grant: ctx.grant,
        documents: ctx.documents,
        delegations: ctx.delegations,
        transactions: ctx.transactions,
        isEn: this.app.currentLanguage === 'en',
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo()
      });
      if (!ok) {
        await this.showWarning('FINANCES.GRANTS.EXPORT_SINGLE_PDF_ERROR');
      }
    } catch (err) {
      console.error('Failed to export grant summary PDF', err);
      await this.showWarning('COMMON.LOAD_ERROR');
    } finally {
      this.exportingPdf = false;
    }
  }

  public async exportPackageZip(): Promise<void> {
    if (this.isNew || !this.grant || this.exportingZip) return;
    this.exportingZip = true;
    const loader = await this.loadingCtrl.create({
      message: this.translate.instant('FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_LOADING')
    });
    await loader.present();
    try {
      const res = await exportSingleGrantPackageZip({
        financesService: this.financesService,
        mediaService: this.mediaService,
        grant: this.grant,
        isEn: this.app.currentLanguage === 'en',
        numberFormatMode: this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD',
        numberLocale: this.app.numberFormatLocale,
        logoUrl: this.app.getOrganisationLogo()
      });
      const key =
        res.failedCount > 0
          ? 'FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_PARTIAL'
          : 'FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_SUCCESS';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(key, {
          filename: res.filename,
          failed: res.failedCount
        }),
        duration: 3500,
        color: res.failedCount > 0 ? 'warning' : 'success'
      });
      await toast.present();
    } catch (err) {
      console.error('Failed to export single grant ZIP package', err);
      await this.showWarning('FINANCES.GRANTS.EXPORT_PACKAGE_ZIP_ERROR');
    } finally {
      this.exportingZip = false;
      await loader.dismiss();
    }
  }

  public dismiss(): void {
    this.uploadTracker.cleanupAll();
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else if (this.lastSavedInModal) {
      this.modalCtrl.dismiss({ savedGrant: this.lastSavedInModal }, 'saved');
    } else {
      this.modalCtrl.dismiss();
    }
  }
}
