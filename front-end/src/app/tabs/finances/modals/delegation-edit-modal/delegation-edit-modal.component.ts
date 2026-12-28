import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { AdvanceRecord, DelegationPaymentOrigin, DelegationRecord } from '@models/subledgers.model';
import { GrantCostAllocation, resolveDelegationPayoutBaseDate } from '@models/grant-execution.util';
import { DocumentAttachmentItem, DocumentRecord } from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { RequestsService } from '../../../../services/requests.service';
import { buildRequestRouteCommands } from '../../../requests/utils/request-route.util';
import { MediaService } from '../../../../common/media.service';
import { parseLocaleNumber } from '../../../../utils/number-utils';
import {
  OcrFieldUndoTracker,
  areOcrFieldValuesEqual
} from '../../utils/ocr-undo.util';
import {
  extractOcrAmount,
  extractOcrIsoDate,
  mergeOcrTextValue,
  OcrTargetFieldKind
} from '@models/ocr-field-parser.util';
import {
  FinancesDrawerEditor,
  closeModalOnEntityDeleted,
  confirmFinancesDrawerContinue,
  copyOcrTextToClipboard
} from '../../utils/finances-drawer.util';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';

type DelegationOcrFieldKey =
  | 'sequenceNumber'
  | 'receivedDate'
  | 'settledDate'
  | 'recipientName'
  | 'recipientRole'
  | 'iban'
  | 'purpose'
  | 'costsAmountInput'
  | 'diemAmountInput'
  | 'notes';

const DELEGATION_OCR_FIELD_META: Record<DelegationOcrFieldKey, { labelKey: string; kind: OcrTargetFieldKind }> = {
  sequenceNumber: { labelKey: 'FINANCES.DELEGATIONS.FIELD_NUMBER', kind: 'invoiceNumber' },
  receivedDate: { labelKey: 'FINANCES.DELEGATIONS.FIELD_RECEIVED_DATE', kind: 'date' },
  settledDate: { labelKey: 'FINANCES.DELEGATIONS.FIELD_SETTLED_DATE', kind: 'date' },
  recipientName: { labelKey: 'FINANCES.DELEGATIONS.FIELD_RECIPIENT_NAME', kind: 'partyName' },
  recipientRole: { labelKey: 'FINANCES.DELEGATIONS.FIELD_RECIPIENT_ROLE', kind: 'text' },
  iban: { labelKey: 'FINANCES.DELEGATIONS.FIELD_IBAN', kind: 'text' },
  purpose: { labelKey: 'FINANCES.DELEGATIONS.FIELD_PURPOSE', kind: 'text' },
  costsAmountInput: { labelKey: 'FINANCES.DELEGATIONS.FIELD_COSTS_AMOUNT', kind: 'amount' },
  diemAmountInput: { labelKey: 'FINANCES.DELEGATIONS.FIELD_DIEM_AMOUNT', kind: 'amount' },
  notes: { labelKey: 'FINANCES.DELEGATIONS.FIELD_NOTES', kind: 'text' }
};

function getTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

@Component({
  selector: 'app-delegation-edit-modal',
  templateUrl: './delegation-edit-modal.component.html',
  styleUrls: ['./delegation-edit-modal.component.scss']
})
export class DelegationEditModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private alertCtrl = inject(AlertController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  private requestsService = inject(RequestsService);
  private router = inject(Router);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);
  private uploadTracker = this.mediaService.createSessionUploadTracker();

  @Input() delegation?: DelegationRecord;
  @Input() prefillData?: Partial<DelegationRecord>;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() transactions: BankTransactionRecord[] = [];
  @Input() existingDelegations: DelegationRecord[] = [];
  @Input() defaultDiemsBudgetLineCode?: string;
  @Input() embeddedMode: boolean = false;
  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  @Input() hasPrevDelegation: boolean = false;
  @Input() hasNextDelegation: boolean = false;

  @Output() leftPaneModeChange = new EventEmitter<'TABLE' | 'PREVIEW'>();
  @Output() navigateDelegation = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() savedDelegation = new EventEmitter<DelegationRecord>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean }>();
  @Output() attachmentUpdated = new EventEmitter<DocumentAttachmentItem | undefined>();
  @Output() openDocumentRequested = new EventEmitter<{ docId: string; year?: number }>();
  @Output() openAdvanceRequested = new EventEmitter<{ advanceId: string; year?: number }>();

  public isNew: boolean = true;
  public saving: boolean = false;
  public isUploading: boolean = false;
  public activeOcrFieldKey: DelegationOcrFieldKey | null = null;
  private lastFocusedOcrEl: HTMLInputElement | HTMLTextAreaElement | null = null;
  private readonly ocrUndo = new OcrFieldUndoTracker();
  private initialSnapshot: string = '';
  private isSequenceAutoGenerated: boolean = false;
  private delegationsCacheByYear = new Map<number, DelegationRecord[]>();

  // Form fields
  public sequenceNumber: string = '';
  public expensesBudgetCode: string = '';
  public diemsBudgetCode: string = '';
  public budgetDefaultDiemsCode: string = '';

  public receivedDate: string = getTodayIsoDate();
  public settledDate: string = getTodayIsoDate();

  public recipientName: string = '';
  public recipientRole: string = '';
  public recipientUserId: string = '';
  public recipientEmail: string = '';
  public sourceRequestId: string = '';
  public iban: string = '';
  public purpose: string = '';

  public costsAmountInput: string = '';
  public diemAmountInput: string = '';

  public paymentOrigin: DelegationPaymentOrigin = 'TRANSACTIONS';
  public linkedAdvanceId: string = '';
  public linkedAdvanceAmountInput: string = '';
  public availableAdvances: AdvanceRecord[] = [];
  public advancesLoading: boolean = false;

  public payoutTxId: string = '';
  public linkedTransaction?: BankTransactionRecord;

  public linkedDocumentItems: Array<{
    id: string;
    invoiceNumber: string;
    ksefNumber?: string;
    issuedBy: string;
    issuedOn: string;
    grossAmount: number;
    currency: string;
    codes: string[];
  }> = [];

  public delegationFormAttachment?: DocumentAttachmentItem;
  public grantAllocations: GrantCostAllocation[] = [];
  public grantEurExchangeRate?: number;
  public grantEurExchangeDate?: string;
  public manualGrantEurExchangeRate: boolean = false;
  public notes: string = '';

  async ngOnInit(): Promise<void> {
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'delegations' &&
        Boolean(this.delegation?.id) &&
        ev.id === this.delegation!.id,
      () => this.uploadTracker.cleanupAll()
    );
    await this.initFromInputs();
  }

  async ngOnChanges(changes: SimpleChanges): Promise<void> {
    if (
      (changes['delegation'] && !changes['delegation'].firstChange) ||
      (changes['prefillData'] && !changes['prefillData'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      await this.initFromInputs();
    }
  }

  ngOnDestroy(): void {
    this.uploadTracker.destroy();
  }

  private async initFromInputs(): Promise<void> {
    this.uploadTracker.cleanupAll();
    this.budgetDefaultDiemsCode = (this.defaultDiemsBudgetLineCode || '').trim();
    this.activeOcrFieldKey = null;
    this.lastFocusedOcrEl = null;
    this.ocrUndo.clear();

    if (this.delegation) {
      this.isNew = false;
      this.isSequenceAutoGenerated = false;
      this.sequenceNumber = this.delegation.sequenceNumber || '';
      this.expensesBudgetCode = this.delegation.expensesBudgetCode || '';
      this.diemsBudgetCode = this.delegation.diemsBudgetCode || '';
      this.receivedDate = (this.delegation.receivedDate || '').substring(0, 10);
      this.settledDate = (this.delegation.settledDate || '').substring(0, 10);
      this.recipientName = this.delegation.recipientName || '';
      this.recipientRole = this.delegation.recipientRole || '';
      this.recipientUserId = this.delegation.recipientUserId || '';
      this.recipientEmail = (this.delegation.recipientEmail || '').trim().toLowerCase();
      this.sourceRequestId = this.delegation.sourceRequestId || '';
      this.iban = this.delegation.iban || '';
      this.purpose = this.delegation.purpose || this.delegation.destination || '';
      const costs = Number(this.delegation.costsAmount) || 0;
      const diem = Number(this.delegation.diemAmount) || 0;
      this.costsAmountInput = costs > 0 ? this.formatNumberInput(costs) : '';
      this.diemAmountInput = diem > 0 ? this.formatNumberInput(diem) : '';
      this.paymentOrigin = this.delegation.paymentOrigin === 'ADVANCE' ? 'ADVANCE' : 'TRANSACTIONS';
      this.linkedAdvanceId = this.paymentOrigin === 'ADVANCE' ? (this.delegation.linkedAdvanceId || '') : '';
      const advAmt = this.paymentOrigin === 'ADVANCE' ? (Number(this.delegation.linkedAdvanceAmount) || 0) : 0;
      this.linkedAdvanceAmountInput = advAmt > 0 ? this.formatNumberInput(advAmt) : '';
      this.payoutTxId = this.delegation.payoutTxId || '';
      this.linkedTransaction = undefined;
      this.linkedDocumentItems = (this.delegation.linkedDocumentSummaries || []).map((sum) => ({
        id: sum.id,
        invoiceNumber: sum.invoiceNumber || sum.id,
        issuedBy: sum.issuedBy || '',
        issuedOn: (sum.issuedOn || '').substring(0, 10),
        grossAmount: Number(sum.grossAmount) || 0,
        currency: sum.currency || 'PLN',
        codes: []
      }));
      this.delegationFormAttachment = this.delegation.delegationFormAttachment
        ? { ...this.delegation.delegationFormAttachment }
        : undefined;
      this.grantAllocations = (this.delegation.grantAllocations || []).map((ga) => ({ ...ga }));
      this.grantEurExchangeRate = this.delegation.grantEurExchangeRate;
      this.grantEurExchangeDate = this.delegation.grantEurExchangeDate;
      this.manualGrantEurExchangeRate = Boolean(this.delegation.manualGrantEurExchangeRate);
      this.notes = this.delegation.notes || '';
    } else {
      this.isNew = true;
      this.isSequenceAutoGenerated = true;
      const today = getTodayIsoDate();
      const prefill = this.prefillData;
      const prefillReceived = String(prefill?.receivedDate || '').substring(0, 10);
      this.receivedDate = /^\d{4}-\d{2}-\d{2}$/.test(prefillReceived) ? prefillReceived : today;
      this.settledDate = today;
      this.sequenceNumber = this.computeNextDelegationNumber(this.receivedDate, this.existingDelegations);
      this.expensesBudgetCode = '';
      this.diemsBudgetCode = this.budgetDefaultDiemsCode;
      this.recipientName = prefill?.recipientName || '';
      this.recipientRole = prefill?.recipientRole || '';
      this.recipientUserId = prefill?.recipientUserId || '';
      this.recipientEmail = (prefill?.recipientEmail || '').trim().toLowerCase();
      this.sourceRequestId = prefill?.sourceRequestId || '';
      this.iban = prefill?.iban || '';
      this.purpose = prefill?.purpose || '';
      const prefillCosts = Number(prefill?.costsAmount) || 0;
      this.costsAmountInput = prefillCosts > 0 ? this.formatNumberInput(prefillCosts) : '';
      this.diemAmountInput = '';
      this.paymentOrigin = 'TRANSACTIONS';
      this.linkedAdvanceId = '';
      this.linkedAdvanceAmountInput = '';
      this.payoutTxId = '';
      this.linkedTransaction = undefined;
      this.linkedDocumentItems = [];
      this.delegationFormAttachment = undefined;
      this.grantAllocations = [];
      this.grantEurExchangeRate = undefined;
      this.grantEurExchangeDate = undefined;
      this.manualGrantEurExchangeRate = false;
      this.notes = '';
    }

    this.attachmentUpdated.emit(this.delegationFormAttachment);
    this.initialSnapshot = this.buildSnapshot();
    await this.loadPrerequisites();
    this.initialSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): string {
    return JSON.stringify({
      sequenceNumber: (this.sequenceNumber || '').trim(),
      expensesBudgetCode: (this.expensesBudgetCode || '').trim(),
      diemsBudgetCode: (this.diemsBudgetCode || '').trim(),
      receivedDate: this.receivedDate || '',
      settledDate: this.settledDate || '',
      recipientName: (this.recipientName || '').trim(),
      recipientRole: (this.recipientRole || '').trim(),
      recipientUserId: (this.recipientUserId || '').trim(),
      recipientEmail: (this.recipientEmail || '').trim().toLowerCase(),
      sourceRequestId: (this.sourceRequestId || '').trim(),
      iban: (this.iban || '').trim(),
      purpose: (this.purpose || '').trim(),
      costsAmountInput: (this.costsAmountInput || '').trim(),
      diemAmountInput: (this.diemAmountInput || '').trim(),
      paymentOrigin: this.paymentOrigin,
      linkedAdvanceId: this.paymentOrigin === 'ADVANCE' ? (this.linkedAdvanceId || '') : '',
      linkedAdvanceAmountInput: this.paymentOrigin === 'ADVANCE' ? (this.linkedAdvanceAmountInput || '').trim() : '',
      payoutTxId: this.payoutTxId || '',
      attachmentKey: this.delegationFormAttachment?.s3Key || this.delegationFormAttachment?.url || '',
      grantAllocations: this.grantAllocations.map((ga) => ({
        grantId: ga.grantId,
        grantBudgetItemId: ga.grantBudgetItemId,
        fg: Number(ga.docFromGrantAmount) || 0,
        own: Number(ga.docOwnFundsAmount) || 0
      })),
      grantEurExchangeRate: this.grantEurExchangeRate || null,
      notes: (this.notes || '').trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    return this.buildSnapshot() !== this.initialSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveInternal();
  }

  public get activeOcrFieldLabel(): string {
    if (!this.activeOcrFieldKey) return '';
    return this.translate.instant(DELEGATION_OCR_FIELD_META[this.activeOcrFieldKey].labelKey);
  }

  public get activeOcrFieldKind(): OcrTargetFieldKind | null {
    if (!this.activeOcrFieldKey) return null;
    return DELEGATION_OCR_FIELD_META[this.activeOcrFieldKey].kind;
  }

  public onFormFocusIn(event: FocusEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const fieldEl = target.closest?.('[data-ocr-field]') as HTMLInputElement | HTMLTextAreaElement | null;
    if (!fieldEl) return;
    const key = fieldEl.getAttribute('data-ocr-field') as DelegationOcrFieldKey | null;
    if (!key || !(key in DELEGATION_OCR_FIELD_META)) return;
    this.activeOcrFieldKey = key;
    this.lastFocusedOcrEl = fieldEl;
  }

  public onFormFocusOut(event: FocusEvent): void {
    const nextTarget = event.relatedTarget as HTMLElement | null;
    if (nextTarget?.closest?.('[data-ocr-field]')) return;
    this.activeOcrFieldKey = null;
    this.lastFocusedOcrEl = null;
  }

  public onFormKeyDown(event: KeyboardEvent): void {
    this.ocrUndo.handleKeydown(event);
  }

  public markAttachmentOcrCached(s3Key: string, ocrS3Key: string): void {
    if (!s3Key || !ocrS3Key) return;
    if (this.delegationFormAttachment?.s3Key === s3Key) {
      this.delegationFormAttachment.ocrS3Key = ocrS3Key;
    }
  }

  public async applyOcrClickedText(rawText: string, append: boolean = false): Promise<void> {
    if (!this.canEdit || !this.activeOcrFieldKey) {
      await copyOcrTextToClipboard(rawText, this.toastCtrl, this.translate);
      return;
    }
    const key = this.activeOcrFieldKey;
    const targetEl = this.lastFocusedOcrEl;

    const meta = DELEGATION_OCR_FIELD_META[key];
    if (meta.kind === 'date') {
      const iso = extractOcrIsoDate(rawText);
      if (!iso) {
        await this.showWarning('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_DATE', { text: rawText });
        return;
      }
      if (key === 'receivedDate' || key === 'settledDate') {
        const prevVal = this[key];
        this[key] = iso;
        if (key === 'receivedDate' && this.isNew && this.isSequenceAutoGenerated) {
          void this.refreshAutoSequenceNumber();
        }
        if (!areOcrFieldValuesEqual(prevVal, iso)) {
          this.ocrUndo.push({
            fieldId: key,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], iso),
            undo: () => {
              this[key] = prevVal;
            }
          });
        }
      }
    } else if (meta.kind === 'amount') {
      const amt = extractOcrAmount(rawText);
      if (amt === null) {
        await this.showWarning('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_AMOUNT', { text: rawText });
        return;
      }
      if (key === 'costsAmountInput' || key === 'diemAmountInput') {
        const prevVal = this[key];
        const nextVal = this.formatNumberInput(amt);
        this[key] = nextVal;
        if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
          this.ocrUndo.push({
            fieldId: key,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], nextVal),
            undo: () => {
              this[key] = prevVal;
            }
          });
        }
      }
    } else if (
      key === 'sequenceNumber' ||
      key === 'recipientName' ||
      key === 'recipientRole' ||
      key === 'iban' ||
      key === 'purpose' ||
      key === 'notes'
    ) {
      const prevVal = this[key];
      const nextVal = mergeOcrTextValue(prevVal, rawText, append);
      this[key] = nextVal;
      if (key === 'sequenceNumber') {
        this.isSequenceAutoGenerated = false;
      }
      if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
        this.ocrUndo.push({
          fieldId: key,
          targetEl,
          isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], nextVal),
          undo: () => {
            this[key] = prevVal;
          }
        });
      }
    }

    this.lastFocusedOcrEl?.focus();
  }

  private async loadPrerequisites(): Promise<void> {
    const [budget, txs] = await Promise.all([
      !this.budgetDefaultDiemsCode
        ? this.financesService.getBudget(this.year, { skipExecution: true }).catch(() => null)
        : Promise.resolve(null),
      (!this.transactions || this.transactions.length === 0)
        ? this.financesService.getTransactions(this.year).catch(() => [])
        : Promise.resolve(this.transactions)
    ]);

    if (budget?.diemsBudgetLineCode) {
      this.budgetDefaultDiemsCode = budget.diemsBudgetLineCode.trim();
      if (!this.diemsBudgetCode) {
        this.diemsBudgetCode = this.budgetDefaultDiemsCode;
      }
    }

    if (txs && txs.length > 0) {
      this.transactions = txs;
    }

    if (this.payoutTxId) {
      this.linkedTransaction = this.transactions.find((t) => t.id === this.payoutTxId);
    }

    if (!this.isNew && this.delegation?.id) {
      void this.loadLinkedDocumentsReadOnly(this.delegation.id);
    }
    if (this.isNew && this.isSequenceAutoGenerated) {
      await this.refreshAutoSequenceNumber();
    }
    void this.loadAvailableAdvances();
  }

  public onSequenceNumberInput(): void {
    this.isSequenceAutoGenerated = false;
  }

  public onReceivedDateChange(): void {
    if (this.isNew && this.isSequenceAutoGenerated) {
      void this.refreshAutoSequenceNumber();
    }
  }

  private async refreshAutoSequenceNumber(): Promise<void> {
    if (!this.isNew || !this.isSequenceAutoGenerated) return;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((this.receivedDate || '').substring(0, 10));
    const targetYear = match ? Number(match[1]) : this.year;
    if (!targetYear || isNaN(targetYear)) return;

    let list: DelegationRecord[] = [];
    if (targetYear === this.year && this.existingDelegations.length > 0) {
      list = this.existingDelegations;
    } else if (this.delegationsCacheByYear.has(targetYear)) {
      list = this.delegationsCacheByYear.get(targetYear)!;
    } else {
      list = await this.financesService.getDelegations(targetYear, { skipSign: true }).catch(() => []);
      this.delegationsCacheByYear.set(targetYear, list || []);
    }

    if (this.isNew && this.isSequenceAutoGenerated) {
      this.sequenceNumber = this.computeNextDelegationNumber(this.receivedDate, list);
    }
  }

  private computeNextDelegationNumber(isoDate: string, list: DelegationRecord[]): string {
    const clean = String(isoDate || '').substring(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
    if (!match) return '';
    const yearStr = match[1];
    const monthStr = match[2];
    const targetYear = Number(yearStr);
    const targetMonth = Number(monthStr);

    let maxSeq = 0;
    for (const item of list || []) {
      const raw = (item?.sequenceNumber || '').trim();
      const seqMatch = /^(\d{1,2})\/(\d{2})\/(\d{4})$/.exec(raw);
      if (seqMatch && Number(seqMatch[2]) === targetMonth && Number(seqMatch[3]) === targetYear) {
        maxSeq = Math.max(maxSeq, Number(seqMatch[1]));
      }
    }
    return `${String(maxSeq + 1).padStart(2, '0')}/${monthStr}/${yearStr}`;
  }

  private async loadAvailableAdvances(): Promise<void> {
    this.advancesLoading = true;
    try {
      const years = Array.from(new Set([this.year, this.year - 1, this.year + 1].filter((y) => y > 1990)));
      const lists = await Promise.all(
        years.map((yr) => this.financesService.getAdvances(yr, { summaryOnly: true }).catch(() => []))
      );
      const map = new Map<string, AdvanceRecord>();
      for (const list of lists) {
        for (const adv of list || []) {
          if (!adv?.id || map.has(adv.id)) continue;
          const isPln = (adv.currency || 'PLN').toUpperCase() === 'PLN';
          if (!isPln) continue;
          if (!adv.isSettled || adv.id === this.linkedAdvanceId) {
            map.set(adv.id, adv);
          }
        }
      }
      this.availableAdvances = Array.from(map.values()).sort((a, b) =>
        (b.payoutDate || '').localeCompare(a.payoutDate || '')
      );
    } finally {
      this.advancesLoading = false;
    }
  }

  public get selectedAdvanceRecord(): AdvanceRecord | undefined {
    if (!this.linkedAdvanceId) return undefined;
    return this.availableAdvances.find((a) => a.id === this.linkedAdvanceId);
  }

  public get parsedLinkedAdvanceAmount(): number {
    const val = this.linkedAdvanceAmountInput.trim() ? parseLocaleNumber(this.linkedAdvanceAmountInput) : 0;
    return Math.max(0, Number(val) || 0);
  }

  public get remainingBankPayableAmount(): number {
    if (this.paymentOrigin !== 'ADVANCE' || !this.linkedAdvanceId) return this.totalAmount;
    const alloc = this.parsedLinkedAdvanceAmount;
    if (alloc <= 0) return 0;
    return Math.max(0, Math.round((this.totalAmount - alloc) * 100) / 100);
  }

  public get shouldShowTxPicker(): boolean {
    if (this.paymentOrigin !== 'ADVANCE') return true;
    return Boolean(this.payoutTxId) || this.remainingBankPayableAmount > 0.005;
  }

  public onPaymentOriginChange(nextOrigin: DelegationPaymentOrigin): void {
    if (!this.canEdit) return;
    this.paymentOrigin = nextOrigin;
    if (nextOrigin === 'TRANSACTIONS') {
      this.linkedAdvanceId = '';
      this.linkedAdvanceAmountInput = '';
    }
  }

  public onAdvanceSelected(adv: AdvanceRecord | null): void {
    this.linkedAdvanceId = adv ? adv.id : '';
    if (!adv) {
      this.linkedAdvanceAmountInput = '';
    }
  }

  public fillFullAdvanceAmount(): void {
    if (!this.canEdit || this.totalAmount <= 0) return;
    this.linkedAdvanceAmountInput = this.formatNumberInput(this.totalAmount);
  }

  public async jumpToSelectedAdvance(): Promise<void> {
    if (!this.linkedAdvanceId) return;
    const targetId = this.linkedAdvanceId;
    const advYear = this.selectedAdvanceRecord?.year || this.year;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      if (this.openAdvanceRequested.observed) {
        this.openAdvanceRequested.emit({ advanceId: targetId, year: advYear });
        return;
      }
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    this.navService.jumpToAdvance(targetId, advYear, { openEditor: true });
  }

  private async loadLinkedDocumentsReadOnly(delId: string): Promise<void> {
    const docs = await this.financesService.getDocuments(this.year, { skipSign: true }).catch(() => []);
    const matched = (docs || [])
      .filter(
        (d: DocumentRecord) =>
          d.status !== 'CANCELLED' &&
          d.status !== 'DRAFT' &&
          d.paymentOrigin === 'DELEGATION' &&
          (d.linkedDelegationId === delId || d.delegationId === delId)
      )
      .sort((a: DocumentRecord, b: DocumentRecord) => (b.issuedOn || '').localeCompare(a.issuedOn || ''));

    this.linkedDocumentItems = matched.map((doc: DocumentRecord) => ({
      id: doc.id,
      invoiceNumber: doc.invoiceNumber || doc.ksefNumber || doc.id,
      ksefNumber: doc.ksefNumber,
      issuedBy: doc.issuedBy || '',
      issuedOn: (doc.issuedOn || '').substring(0, 10),
      grossAmount: Number(doc.grossAmount) || 0,
      currency: doc.currency || 'PLN',
      codes: (doc.codeAllocations || []).map((a) => (a.code || a.linkedCode || '').trim()).filter(Boolean)
    }));
  }

  public async jumpToDocument(docId: string): Promise<void> {
    if (!docId) return;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      if (this.openDocumentRequested.observed) {
        this.openDocumentRequested.emit({ docId, year: this.year });
        return;
      }
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    this.navService.jumpToDocument(docId, this.year, { openEditor: true });
  }

  public formatNumberInput(val: number): string {
    return val.toFixed(2).replace('.', ',');
  }

  public get parsedCostsAmount(): number {
    return parseLocaleNumber(this.costsAmountInput) || 0;
  }

  public get parsedDiemAmount(): number {
    return parseLocaleNumber(this.diemAmountInput) || 0;
  }

  public get totalAmount(): number {
    return Math.round((this.parsedCostsAmount + this.parsedDiemAmount) * 100) / 100;
  }

  public get grantNbpBaseDate(): string {
    return resolveDelegationPayoutBaseDate(
      {
        settledDate: this.settledDate,
        receivedDate: this.receivedDate,
        payoutTxSummary: this.delegation?.payoutTxSummary
      },
      this.linkedTransaction
    );
  }

  public get isDiemsOverridden(): boolean {
    return Boolean(
      this.budgetDefaultDiemsCode &&
      this.diemsBudgetCode &&
      this.diemsBudgetCode.trim().toLowerCase() !== this.budgetDefaultDiemsCode.trim().toLowerCase()
    );
  }

  public resetDiemsToDefault(): void {
    if (!this.canEdit || !this.budgetDefaultDiemsCode) return;
    this.diemsBudgetCode = this.budgetDefaultDiemsCode;
  }

  public async openTransactionPicker(): Promise<void> {
    if (!this.canEdit) return;

    const delWord = this.translate.instant('FINANCES.TRANSACTIONS.TYPE_DELEGATION');
    const labelParts = [
      this.sequenceNumber ? `${delWord} ${this.sequenceNumber}` : '',
      this.recipientName.trim()
    ].filter(Boolean);

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.transactions,
        year: this.year,
        alreadyLinkedIds: this.payoutTxId ? [this.payoutTxId] : [],
        documentType: 'COST',
        documentNumber: this.sequenceNumber.trim(),
        documentLabel: labelParts.join(' • ') || this.translate.instant('FINANCES.DELEGATIONS.LINK_TX_TITLE'),
        documentGrossAmount: this.totalAmount,
        remainingToPay: this.remainingBankPayableAmount,
        documentCurrency: 'PLN',
        partyName: this.recipientName.trim(),
        initialDirectionFilter: 'OUTFLOW',
        customTitle: this.translate.instant('FINANCES.DELEGATIONS.LINK_TX_TITLE'),
        customAmountLabel: this.translate.instant('FINANCES.DELEGATIONS.COL_TOTAL')
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      const tx: BankTransactionRecord = data.transaction;
      this.payoutTxId = tx.id;
      this.linkedTransaction = tx;
      if (!this.settledDate && (tx.bookingDate || tx.operationDate)) {
        this.settledDate = (tx.bookingDate || tx.operationDate).substring(0, 10);
      }
    }
  }

  public clearLinkedTransaction(): void {
    if (!this.canEdit) return;
    this.payoutTxId = '';
    this.linkedTransaction = undefined;
  }

  public async onFileSelected(event: any): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;
    await this.uploadAttachmentFile(file);
    if (event.target) event.target.value = '';
  }

  public async uploadAttachmentFile(file: File): Promise<void> {
    if (!this.canEdit || !file) return;

    this.isUploading = true;
    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.uploadTracker.release(this.delegationFormAttachment?.s3Key);
      this.uploadTracker.track(uploadRes.s3Key);
      this.delegationFormAttachment = {
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/pdf',
        url: uploadRes.url,
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      };
      this.attachmentUpdated.emit(this.delegationFormAttachment);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isUploading = false;
    }
  }

  public removeAttachment(): void {
    if (!this.canEdit) return;
    const prevKey = this.delegationFormAttachment?.s3Key;
    this.delegationFormAttachment = undefined;
    this.uploadTracker.release(prevKey);
    this.attachmentUpdated.emit(undefined);
  }

  public async save(): Promise<void> {
    await this.saveInternal();
  }

  private async saveInternal(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;

    const seq = (this.sequenceNumber || '').trim();
    if (!seq || !/^\d{1,2}\/\d{2}\/\d{4}$/.test(seq)) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_NUMBER');
      return false;
    }

    const name = (this.recipientName || '').trim();
    if (!name) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_RECIPIENT');
      return false;
    }

    const expCode = (this.expensesBudgetCode || '').trim();
    if (!expCode) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_EXPENSE_CODE');
      return false;
    }

    const costsVal = this.costsAmountInput.trim() ? parseLocaleNumber(this.costsAmountInput) : 0;
    const diemVal = this.diemAmountInput.trim() ? parseLocaleNumber(this.diemAmountInput) : 0;
    if (costsVal === undefined || diemVal === undefined) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_AMOUNTS');
      return false;
    }

    if (this.paymentOrigin === 'ADVANCE' && !this.linkedAdvanceId) {
      await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_ADVANCE_REQUIRED');
      return false;
    }

    let linkedAdvAmt = 0;
    if (this.paymentOrigin === 'ADVANCE' && this.linkedAdvanceAmountInput.trim()) {
      const parsedAdvAmt = parseLocaleNumber(this.linkedAdvanceAmountInput);
      if (parsedAdvAmt === undefined || parsedAdvAmt < 0) {
        await this.showWarning('FINANCES.DELEGATIONS.VALIDATION_AMOUNTS');
        return false;
      }
      linkedAdvAmt = Math.round(parsedAdvAmt * 100) / 100;
    }

    const total = Math.round((costsVal + diemVal) * 100) / 100;

    this.saving = true;
    const loading = this.embeddedMode
      ? null
      : await this.loadingCtrl.create({
          message: this.translate.instant('COMMON.SAVING')
        });
    if (loading) await loading.present();

    try {
      const payload = new DelegationRecord({
        ...(this.delegation || {}),
        year: this.delegation?.year || this.year,
        sequenceNumber: seq,
        expensesBudgetCode: expCode,
        diemsBudgetCode: (this.diemsBudgetCode || '').trim(),
        receivedDate: this.receivedDate || undefined,
        settledDate: this.settledDate || undefined,
        recipientName: name,
        recipientRole: (this.recipientRole || '').trim(),
        recipientUserId: (this.recipientUserId || '').trim() || undefined,
        recipientEmail: (this.recipientEmail || '').trim().toLowerCase() || undefined,
        sourceRequestId: (this.sourceRequestId || '').trim() || undefined,
        iban: (this.iban || '').trim(),
        purpose: (this.purpose || '').trim(),
        destination:
          this.delegation?.destination &&
          this.delegation.destination.trim().toLowerCase() !== (this.purpose || '').trim().toLowerCase()
            ? this.delegation.destination.trim()
            : '',
        costsAmount: Math.round(costsVal * 100) / 100,
        diemAmount: Math.round(diemVal * 100) / 100,
        requestedTotalAmount: total,
        totalSettledAmount: total,
        isSplitAssigned: true,
        paymentOrigin: this.paymentOrigin,
        linkedAdvanceId: this.paymentOrigin === 'ADVANCE' ? this.linkedAdvanceId : '',
        linkedAdvanceAmount: this.paymentOrigin === 'ADVANCE' ? linkedAdvAmt : 0,
        payoutTxId: this.payoutTxId || '',
        delegationFormAttachment: this.delegationFormAttachment,
        grantAllocations: this.grantAllocations,
        grantEurExchangeRate: this.grantEurExchangeRate,
        grantEurExchangeDate: this.grantEurExchangeDate,
        manualGrantEurExchangeRate: this.manualGrantEurExchangeRate,
        notes: (this.notes || '').trim()
      });

      const saved = await this.financesService.saveDelegation(payload);
      this.delegationsCacheByYear.clear();
      this.uploadTracker.markSaved([saved.delegationFormAttachment?.s3Key || this.delegationFormAttachment?.s3Key]);
      const wasNew = this.isNew;
      this.delegation = saved;
      this.isNew = false;
      this.initialSnapshot = this.buildSnapshot();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(wasNew ? 'FINANCES.DELEGATIONS.SAVE_SUCCESS' : 'FINANCES.DELEGATIONS.EDIT_SUCCESS'),
        duration: 2400,
        color: 'success'
      });
      await toast.present();
      if (this.embeddedMode) {
        this.savedDelegation.emit(saved);
      } else {
        await this.modalCtrl.dismiss({ savedDelegation: saved }, 'saved');
      }
      return true;
    } catch (err: any) {
      console.error('Failed to save delegation', err);
      const toast = await this.toastCtrl.create({
        message: err?.error?.message || err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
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

  private async showWarning(key: string, params?: Record<string, any>): Promise<void> {
    const toast = await this.toastCtrl.create({
      message: this.translate.instant(key, params),
      duration: 3000,
      color: 'warning'
    });
    await toast.present();
  }

  public async openLinkSourceRequestPicker(): Promise<void> {
    if (!this.canEdit) return;
    try {
      const [all, delegationsList] = await Promise.all([
        this.requestsService.loadAllRequests(),
        this.existingDelegations.length > 0
          ? Promise.resolve(this.existingDelegations)
          : this.financesService.getDelegations(this.year, { skipSign: true }).catch(() => [])
      ]);
      const linkedRequestIds = new Set(
        (delegationsList || [])
          .filter((d) => !this.delegation?.id || d.id !== this.delegation.id)
          .map((d) => String(d.sourceRequestId || '').trim())
          .filter(Boolean)
      );
      const candidates = (all || [])
        .filter(
          (r) =>
            r.requestType === 'DELEGATION_SETTLEMENT' &&
            ['APPROVED', 'PAID'].includes(r.status) &&
            !linkedRequestIds.has(String(r.requestId || '').trim())
        )
        .slice(0, 40);
      if (candidates.length === 0) {
        await this.showWarning('FINANCES.DELEGATIONS.NO_SOURCE_REQUESTS');
        return;
      }
      const alert = await this.alertCtrl.create({
        header: this.translate.instant('FINANCES.DELEGATIONS.PICK_SOURCE_REQUEST'),
        inputs: candidates.map((r) => ({
          type: 'radio' as const,
          label: `${r.displayId} · ${r.userDisplayName || r.userEmail} · ${Number(typeof r.getGrossAmountPLN === 'function' ? r.getGrossAmountPLN() : r.delegationCorrected && r.delegationCorrectedAmount !== undefined ? r.delegationCorrectedAmount : r.delegationTotalAmount ?? r.totalGrossAmount ?? 0).toFixed(2)} PLN`,
          value: r.requestId,
          checked: r.requestId === this.sourceRequestId
        })),
        buttons: [
          { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
          {
            text: this.translate.instant('COMMON.SELECT'),
            handler: (selectedId: string) => {
              const req = candidates.find((r) => r.requestId === selectedId);
              if (!req) return;
              this.sourceRequestId = req.requestId;
              this.recipientUserId = req.userId || '';
              const resolvedEmail = (req.userNotificationEmail || req.userEmail || '').trim().toLowerCase();
              if (!this.recipientEmail.trim() && resolvedEmail) this.recipientEmail = resolvedEmail;
              if (!this.recipientName.trim() && (req.accountHolderName || req.userDisplayName)) {
                this.recipientName = req.accountHolderName || req.userDisplayName;
              }
              if (!this.recipientRole.trim() && req.position) {
                this.recipientRole = req.position;
              }
              if (!this.iban.trim() && req.iban) this.iban = req.iban;
              if (!this.purpose.trim() && (req.generalExplanation || req.explanationAndBudget)) {
                this.purpose = req.generalExplanation || req.explanationAndBudget || '';
              }
              const amt =
                Number(
                  typeof req.getGrossAmountPLN === 'function'
                    ? req.getGrossAmountPLN()
                    : req.delegationCorrected && req.delegationCorrectedAmount !== undefined
                      ? req.delegationCorrectedAmount
                      : req.delegationTotalAmount ?? req.totalGrossAmount
                ) || 0;
              if (!this.costsAmountInput.trim() && !this.diemAmountInput.trim() && amt > 0) {
                this.costsAmountInput = this.formatNumberInput(amt);
              }
              const submittedIso = String(req.submittedAt || req.createdAt || '').substring(0, 10);
              if (/^\d{4}-\d{2}-\d{2}$/.test(submittedIso)) {
                this.receivedDate = submittedIso;
                if (this.isNew && this.isSequenceAutoGenerated) {
                  void this.refreshAutoSequenceNumber();
                }
              }
            }
          }
        ]
      });
      await alert.present();
    } catch (err) {
      console.warn('Failed to load delegation requests for linking', err);
      await this.showWarning('COMMON.LOAD_ERROR');
    }
  }

  public clearSourceRequest(): void {
    this.sourceRequestId = '';
    this.recipientUserId = '';
  }

  public async openSourceRequest(): Promise<void> {
    const reqId = (this.sourceRequestId || '').trim();
    if (!reqId) return;
    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    } else {
      await this.modalCtrl.dismiss(null, 'cancel');
    }
    const mode = this.requestsService.canManageRequests() ? 'review' : 'view';
    this.router.navigate(buildRequestRouteCommands(mode, reqId));
  }

  public dismiss(): void {
    this.uploadTracker.cleanupAll();
    if (this.embeddedMode) {
      this.closedPanel.emit({});
    } else {
      this.modalCtrl.dismiss(null, 'cancel');
    }
  }
}
