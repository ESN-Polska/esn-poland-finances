import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { AlertController, ModalController, ToastController, LoadingController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  AccountingDocumentType,
  CorrectionGroupMemberSummary,
  DocumentAttachmentItem,
  DocumentCodeAllocation,
  DocumentCompensationLink,
  DocumentLinkedTransaction,
  DocumentOcrToken,
  DocumentPaymentOrigin,
  DocumentRecord,
  DocumentRelationItem,
  DocumentRelationRole,
  DocumentSettlementChargeItem,
  getSignedDocumentCashPaid,
  NBP_TABLE_A_OTHER_CURRENCIES
} from '@models/accounting-document.model';
import { BankTransactionRecord } from '@models/cashflow-transaction.model';
import { AdvanceRecord, DelegationRecord } from '@models/subledgers.model';
import { GrantCostAllocation } from '@models/grant-execution.util';
import { DocumentInboxDraftFields, DocumentInboxItem } from '@models/document-inbox.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import {
  DefaultDocumentEntityPolicy,
  doesEntityPartyMatchDefault,
  extractDocumentDraftFromOcrTokens,
  extractOcrAmount,
  extractOcrIsoDate,
  extractOcrTaxId,
  isDefaultDocumentEntityProtected,
  mergeOcrTextValue,
  OcrTargetFieldKind
} from '@models/ocr-field-parser.util';

type OcrFieldKey =
  | 'invoiceNumber'
  | 'ksefNumber'
  | 'issuedBy'
  | 'issuedByTaxId'
  | 'issuedTo'
  | 'issuedToTaxId'
  | 'issuedOn'
  | 'saleDate'
  | 'paymentDeadline'
  | 'displayGrossAmount'
  | 'displayVatAmount'
  | 'exchangeRate'
  | 'notes'
  | 'workingNotes'
  | 'chargeReason'
  | 'chargeAmount'
  | 'newChargeReason'
  | 'newChargeAmount';

const OCR_FIELD_META: Record<OcrFieldKey, { labelKey: string; kind: OcrTargetFieldKind }> = {
  invoiceNumber: { labelKey: 'FINANCES.DOCUMENTS.FIELD_INVOICE_NUM', kind: 'invoiceNumber' },
  ksefNumber: { labelKey: 'COMMON.KSEF_NUMBER', kind: 'ksefNumber' },
  issuedBy: { labelKey: 'FINANCES.DOCUMENTS.FIELD_ISSUED_BY', kind: 'partyName' },
  issuedByTaxId: { labelKey: 'FINANCES.DOCUMENTS.FIELD_ISSUED_BY_NIP', kind: 'nip' },
  issuedTo: { labelKey: 'FINANCES.DOCUMENTS.FIELD_ISSUED_TO', kind: 'partyName' },
  issuedToTaxId: { labelKey: 'FINANCES.DOCUMENTS.FIELD_ISSUED_TO_NIP', kind: 'nip' },
  issuedOn: { labelKey: 'FINANCES.DOCUMENTS.FIELD_ISSUE_DATE', kind: 'date' },
  saleDate: { labelKey: 'COMMON.SALE_DATE', kind: 'date' },
  paymentDeadline: { labelKey: 'FINANCES.DOCUMENTS.FIELD_DUE_DATE', kind: 'date' },
  displayGrossAmount: { labelKey: 'COMMON.GROSS', kind: 'amount' },
  displayVatAmount: { labelKey: 'FINANCES.DOCUMENTS.COL_VAT', kind: 'amount' },
  exchangeRate: { labelKey: 'REQUESTS.FIELDS.EXCHANGE_RATE', kind: 'amount' },
  notes: { labelKey: 'FINANCES.DOCUMENTS.FIELD_DETAILS', kind: 'text' },
  workingNotes: { labelKey: 'COMMON.NOTES', kind: 'text' },
  chargeReason: { labelKey: 'COMMON.DESCRIPTION', kind: 'text' },
  chargeAmount: { labelKey: 'COMMON.AMOUNT', kind: 'amount' },
  newChargeReason: { labelKey: 'COMMON.DESCRIPTION', kind: 'text' },
  newChargeAmount: { labelKey: 'COMMON.AMOUNT', kind: 'amount' }
};
import { FinancesService } from '../../../../services/finances.service';
import { computeAvailableYears, FinancesStateService } from '../../../../services/finances-state.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';
import { TransactionPickerModalComponent } from '../transaction-picker-modal/transaction-picker-modal.component';
import { CashEntryModalComponent } from '../cash-entry-modal/cash-entry-modal.component';
import { CompensationModalComponent } from '../compensation-modal/compensation-modal.component';
import { openDocumentScannerModal } from '../document-scanner-modal/document-scanner.helper';
import { fetchNbpRateBeforeDate } from '../../utils/nbp-currency.util';
import {
  FinancesDrawerEditor,
  closeModalOnEntityDeleted,
  confirmFinancesDrawerContinue,
  confirmInboxDrawerContinue,
  copyOcrTextToClipboard,
  toggleFlaggableEntity
} from '../../utils/finances-drawer.util';
import {
  OcrFieldUndoTracker,
  areOcrFieldValuesEqual,
  buildOcrFieldId
} from '../../utils/ocr-undo.util';
import {
  TxDocMatchEvaluation,
  getTransactionRemainingUnsettled,
  scoreTransactionDocumentMatch
} from '../../utils/transaction-document-match.util';
import { DocumentInboxQueueService, InboxDuplicateMatch } from '../../services/document-inbox-queue.service';
import { findRegistryDuplicateMatch } from '../../utils/document-duplicate-match.util';
import { formatFinanceAmount } from '../../../../utils/number-utils';

@Component({
  selector: 'app-document-edit-modal',
  templateUrl: './document-edit-modal.component.html',
  styleUrls: ['./document-edit-modal.component.scss']
})
export class DocumentEditModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private alertCtrl = inject(AlertController);
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  public stateService = inject(FinancesStateService);
  private inboxQueueService = inject(DocumentInboxQueueService);
  private navService = inject(FinancesNavigationService);
  public app = inject(AppService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);
  private uploadTracker = this.mediaService.createSessionUploadTracker();

  @Input() document?: DocumentRecord;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() embeddedMode: boolean = false;
  @Input() leftPaneMode: 'TABLE' | 'PREVIEW' = 'TABLE';
  @Input() hasPrevDocument: boolean = false;
  @Input() hasNextDocument: boolean = false;
  @Input() hasBackDocument: boolean = false;
  @Input() inboxItem?: DocumentInboxItem;
  @Input() inboxPositionIndex: number = 0;
  @Input() inboxTotalCount: number = 0;
  @Input() inboxHasPrev: boolean = false;
  @Input() inboxHasNext: boolean = false;
  @Input() inboxDuplicateMatch?: InboxDuplicateMatch | null;

  @Output() leftPaneModeChange = new EventEmitter<'TABLE' | 'PREVIEW'>();
  @Output() navigateDocument = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() backDocument = new EventEmitter<void>();
  @Output() savedDocument = new EventEmitter<DocumentRecord>();
  @Output() closedPanel = new EventEmitter<{ externalChanges?: boolean; skipUnsavedCheck?: boolean }>();
  @Output() attachmentsUpdated = new EventEmitter<DocumentAttachmentItem[]>();
  @Output() openRelatedDocument = new EventEmitter<{ docId: string; year?: number }>();
  @Output() openCompensationRequested = new EventEmitter<{ compId?: string; preselectedDoc?: DocumentRecord }>();
  @Output() openTransactionRequested = new EventEmitter<{ txId: string; year?: number }>();
  @Output() openDelegationRequested = new EventEmitter<{ delegationId: string; year?: number }>();
  @Output() openAdvanceRequested = new EventEmitter<{ advanceId: string; year?: number }>();
  @Output() saveInboxDraftRequested = new EventEmitter<DocumentInboxItem>();
  @Output() removeInboxItemRequested = new EventEmitter<void>();
  @Output() backToInboxListRequested = new EventEmitter<void>();
  @Output() navigateInbox = new EventEmitter<'PREV' | 'NEXT'>();
  @Output() flaggedDocument = new EventEmitter<DocumentRecord>();

  public inboxTargetYear: number = new Date().getFullYear();
  private inboxYearManuallySet: boolean = false;

  public isNew: boolean = true;
  public loading: boolean = false;
  public isUploading: boolean = false;
  public isSaving: boolean = false;
  public isTogglingFlag: boolean = false;
  public submitAttempted: boolean = false;
  public hasExternalChanges: boolean = false;
  private initialSnapshot: string = '';

  // Form Model
  public docType: AccountingDocumentType = 'COST';
  public invoiceNumber: string = '';
  public ksefNumber: string = '';
  public issuedBy: string = '';
  public issuedByTaxId: string = '';
  public issuedTo: string = '';
  public issuedToTaxId: string = '';
  public issuedOn: string = new Date().toISOString().substring(0, 10);
  public saleDate: string = '';
  public paymentDeadline: string = '';
  public currency: 'PLN' | 'EUR' = 'PLN';
  public selectedCurrency: string = 'PLN';
  public originalCurrency: string = '';
  public readonly otherCurrencies = NBP_TABLE_A_OTHER_CURRENCIES;

  public displayGrossAmount: number | null = null;
  public displayVatAmount: number = 0;
  public displayNetAmount: number = 0;
  public grossAmount: number = 0;
  public netAmount: number = 0;
  public vatAmount: number = 0;
  public invoiceSubtotalGrossAmount?: number;
  public settlementCharges: DocumentSettlementChargeItem[] = [];
  public newChargeAmount?: number;
  public newChargeReason: string = '';
  public showAddChargeForm: boolean = false;
  public isRefreshingKsefXml: boolean = false;
  public isVatDeductible: boolean = true;
  public liveDuplicateMatch: InboxDuplicateMatch | null = null;
  private hasEvaluatedLiveDuplicate: boolean = false;
  public exchangeRate?: number;
  public exchangeDate?: string;
  public manualExchangeRate: boolean = false;
  public isLoadingExchangeRate: boolean = false;
  private fxRequestSeq = 0;
  private lastSyncedSingleAllocAmount: number = 0;

  public paymentOrigin: DocumentPaymentOrigin = 'TRANSACTIONS';
  public linkedAdvanceId?: string;
  public linkedAdvanceAmount?: number;
  public linkedDelegationId?: string;
  public delegationSearchQuery: string = '';

  public linkedTransactions: DocumentLinkedTransaction[] = [];
  public codeAllocations: Partial<DocumentCodeAllocation>[] = [];
  public grantAllocations: GrantCostAllocation[] = [];
  public grantEurExchangeRate?: number;
  public grantEurExchangeDate?: string;
  public manualGrantEurExchangeRate: boolean = false;

  public ksefInvoiceType: string = '';
  public ksefCorrectedInvoiceNumbers: string[] = [];
  public ksefCorrectedKsefNumbers: string[] = [];
  public documentRelations: DocumentRelationItem[] = [];
  public correctionGroupId: string = '';
  public correctionGroupMembers: CorrectionGroupMemberSummary[] = [];
  public groupTargetGrossAmount?: number;
  public groupNetPaidAmount?: number;
  public linkedCompensations: DocumentCompensationLink[] = [];

  public showRelationPicker: boolean = false;
  public relationSearchQuery: string = '';
  public newRelationRole: DocumentRelationRole = 'CORRECTION_OF';
  public includeAdjacentOpenYears: boolean = false;

  public notes: string = '';
  public workingNotes: string = '';
  public attachments: any[] = [];
  public activeOcrFieldKey: OcrFieldKey | null = null;
  private activeOcrFieldIndex: number | null = null;
  private lastFocusedOcrEl: HTMLInputElement | HTMLTextAreaElement | null = null;
  private readonly ocrUndo = new OcrFieldUndoTracker();

  // Available data for linking
  public availableAdvances: AdvanceRecord[] = [];
  public availableDelegations: DelegationRecord[] = [];
  public availableTransactions: BankTransactionRecord[] = [];
  public availableDocumentsForRelations: DocumentRecord[] = [];
  private autoSuggestedBudgetCode?: string;
  private prerequisitesPromise?: Promise<void>;
  private cachedSuggestionsKey: string = '';
  private cachedSuggestionsAvailableRef?: BankTransactionRecord[];
  private cachedSuggestions: Array<{
    tx: BankTransactionRecord;
    eval: TxDocMatchEvaluation;
    remainingUnsettled: number;
  }> = [];

  ngOnInit(): void {
    this.initFromInputs();
    closeModalOnEntityDeleted(
      this.destroyRef,
      this.financesService.entityDeleted$,
      this.modalCtrl,
      (ev) =>
        !this.embeddedMode &&
        ((ev.kind === 'DOCUMENT' && Boolean(this.document?.id) && ev.id === this.document!.id) ||
          (ev.kind === 'INBOX' && !this.document?.id && Boolean(this.inboxItem?.id) && ev.id === this.inboxItem!.id)),
      () => this.uploadTracker.cleanupAll()
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['document'] && !changes['document'].firstChange) ||
      (changes['inboxItem'] && !changes['inboxItem'].firstChange) ||
      (changes['year'] && !changes['year'].firstChange)
    ) {
      this.initFromInputs();
    }
  }

  ngOnDestroy(): void {
    this.uploadTracker.destroy();
  }

  private initFromInputs(): void {
    this.uploadTracker.cleanupAll();
    this.submitAttempted = false;
    this.hasExternalChanges = false;
    this.showRelationPicker = false;
    this.showAddChargeForm = false;
    this.newChargeAmount = undefined;
    this.newChargeReason = '';
    this.autoSuggestedBudgetCode = undefined;
    this.activeOcrFieldKey = null;
    this.activeOcrFieldIndex = null;
    this.lastFocusedOcrEl = null;
    this.ocrUndo.clear();
    this.inboxYearManuallySet = false;
    this.cachedSuggestionsKey = '';
    this.cachedSuggestionsAvailableRef = undefined;
    this.cachedSuggestions = [];

    if (this.inboxItem) {
      const draft = this.inboxItem.draftFields || {};
      this.document = undefined;
      this.isNew = true;
      this.delegationSearchQuery = '';
      this.relationSearchQuery = '';
      this.docType = draft.documentType === 'REVENUE' ? 'REVENUE' : 'COST';
      this.invoiceNumber = draft.invoiceNumber || '';
      this.ksefNumber = draft.ksefNumber || '';
      this.issuedBy = draft.issuedBy || '';
      this.issuedByTaxId = draft.issuedByTaxId || '';
      this.issuedTo = draft.issuedTo || '';
      this.issuedToTaxId = draft.issuedToTaxId || '';
      this.applyDefaultEntityForDocType(this.docType, { overwriteProtectedOwnSide: true });
      this.issuedOn = (draft.issuedOn || '').substring(0, 10) || new Date().toISOString().substring(0, 10);
      this.saleDate = (draft.saleDate || '').substring(0, 10);
      this.paymentDeadline = (draft.paymentDeadline || '').substring(0, 10);

      const draftCurr = String(draft.currency || 'PLN').toUpperCase();
      if (draftCurr === 'EUR') {
        this.currency = 'EUR';
        this.originalCurrency = '';
        this.selectedCurrency = 'EUR';
      } else if (draftCurr !== 'PLN' && (NBP_TABLE_A_OTHER_CURRENCIES as readonly string[]).includes(draftCurr)) {
        this.currency = 'PLN';
        this.originalCurrency = draftCurr;
        this.selectedCurrency = draftCurr;
      } else {
        this.currency = 'PLN';
        this.originalCurrency = '';
        this.selectedCurrency = 'PLN';
      }

      this.invoiceSubtotalGrossAmount = undefined;
      this.settlementCharges = [];
      this.isVatDeductible = true;
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
      this.manualExchangeRate = false;
      this.displayGrossAmount = draft.grossAmount !== undefined ? Number(draft.grossAmount) : null;
      if (draft.vatAmount !== undefined) {
        this.displayVatAmount = Number(draft.vatAmount) || 0;
      } else if (draft.grossAmount !== undefined && draft.netAmount !== undefined) {
        this.displayVatAmount = Math.max(
          0,
          Math.round((Number(draft.grossAmount) - Number(draft.netAmount)) * 100) / 100
        );
      } else {
        this.displayVatAmount = 0;
      }

      this.paymentOrigin = 'TRANSACTIONS';
      this.linkedAdvanceId = undefined;
      this.linkedAdvanceAmount = undefined;
      this.linkedDelegationId = undefined;
      this.linkedTransactions = [];
      this.ksefInvoiceType = '';
      this.ksefCorrectedInvoiceNumbers = [];
      this.ksefCorrectedKsefNumbers = [];
      this.documentRelations = [];
      this.correctionGroupId = '';
      this.correctionGroupMembers = [];
      this.groupTargetGrossAmount = undefined;
      this.groupNetPaidAmount = undefined;
      this.linkedCompensations = [];
      this.notes = draft.notes || '';
      this.workingNotes = '';
      this.attachments = this.inboxItem.attachment ? [{ ...this.inboxItem.attachment }] : [];
      this.codeAllocations = [{ code: '', allocatedGrossAmount: 0, allocatedNetAmount: 0 }];
      this.lastSyncedSingleAllocAmount = 0;
      this.syncAmountsFromDisplay();

      const detectedYr = Number(draft.year);
      const issuedYr = /^\d{4}/.test(this.issuedOn) ? Number(this.issuedOn.slice(0, 4)) : NaN;
      this.inboxTargetYear =
        Number.isFinite(detectedYr) && detectedYr >= 2000
          ? detectedYr
          : Number.isFinite(issuedYr) && issuedYr >= 2000
          ? issuedYr
          : this.year;
    } else if (this.document) {
      this.isNew = false;
      this.docType = this.document.documentType || 'COST';
      this.invoiceNumber = this.document.invoiceNumber || '';
      this.ksefNumber = this.document.ksefNumber || '';
      this.issuedBy = this.document.issuedBy || '';
      this.issuedByTaxId = this.document.issuedByTaxId || '';
      this.issuedTo = this.document.issuedTo || '';
      this.issuedToTaxId = this.document.issuedToTaxId || '';
      this.applyDefaultEntityForDocType(this.docType);
      this.issuedOn = (this.document.issuedOn || '').substring(0, 10) || new Date().toISOString().substring(0, 10);
      this.saleDate = (this.document.saleDate || '').substring(0, 10);
      this.paymentDeadline = (this.document.paymentDeadline || '').substring(0, 10);
      this.currency = this.document.currency || 'PLN';
      this.originalCurrency = this.document.originalCurrency || '';
      this.selectedCurrency = this.originalCurrency || this.currency;

      this.grossAmount = this.document.grossAmount || 0;
      this.netAmount = this.document.netAmount || 0;
      this.vatAmount = this.document.vatAmount || 0;
      this.invoiceSubtotalGrossAmount = this.document.invoiceSubtotalGrossAmount;
      this.settlementCharges = (this.document.settlementCharges || []).map((sc) => {
        const rawAmt = Number(sc.amount) || 0;
        const signedAmt = sc.kind === 'DEDUCTION' && rawAmt > 0 ? -rawAmt : rawAmt;
        return { ...sc, amount: signedAmt };
      });
      this.isVatDeductible = this.docType === 'REVENUE' ? true : (this.document.isVatDeductible !== false);
      const hasRateContext = this.currency === 'EUR' || Boolean(this.originalCurrency);
      this.exchangeRate = hasRateContext ? this.document.exchangeRate : undefined;
      this.exchangeDate = hasRateContext ? this.document.exchangeDate : undefined;
      this.manualExchangeRate = false;

      if (this.originalCurrency) {
        const rate = Number(this.exchangeRate) || 0;
        this.displayGrossAmount =
          this.document.originalGrossAmount !== undefined
            ? this.document.originalGrossAmount
            : rate > 0
            ? Math.round((this.grossAmount / rate) * 100) / 100
            : this.grossAmount;
        this.displayVatAmount =
          this.document.originalVatAmount !== undefined
            ? this.document.originalVatAmount
            : rate > 0
            ? Math.round((this.vatAmount / rate) * 100) / 100
            : this.vatAmount;
        this.displayNetAmount = Math.round((this.displayGrossAmount - this.displayVatAmount) * 100) / 100;
      } else {
        this.displayGrossAmount = this.grossAmount;
        this.displayVatAmount = this.vatAmount;
        this.displayNetAmount = this.netAmount;
      }

      if (this.docType === 'REVENUE') {
        this.paymentOrigin = 'TRANSACTIONS';
        this.linkedAdvanceId = undefined;
        this.linkedAdvanceAmount = undefined;
        this.linkedDelegationId = undefined;
      } else {
        this.paymentOrigin = this.document.paymentOrigin || 'TRANSACTIONS';
        this.linkedAdvanceId = this.document.linkedAdvanceId || this.document.advanceId;
        this.linkedAdvanceAmount = this.document.linkedAdvanceAmount;
        this.linkedDelegationId = this.document.linkedDelegationId || this.document.delegationId;
      }

      this.linkedTransactions = (this.document.linkedTransactions || []).map((t) => ({ ...t }));
      const rawAllocs = this.document.codeAllocations || [];
      const sumNet = rawAllocs.reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
      const sumGross = rawAllocs.reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
      const looksLikeLegacyGrossCopy =
        Math.abs(this.grossAmount) > 0 &&
        Math.abs(this.grossAmount - this.netAmount) > 0.05 &&
        Math.abs(sumNet - sumGross) <= 0.05 &&
        Math.abs(sumNet) > 0;
      this.codeAllocations = rawAllocs.map((a) => {
        const allocGross = Number(a.allocatedGrossAmount ?? a.amount) || 0;
        let allocNet = Number(a.allocatedNetAmount);
        if (looksLikeLegacyGrossCopy || isNaN(allocNet) || (allocNet === 0 && this.netAmount !== 0 && allocGross !== 0)) {
          allocNet =
            Math.abs(this.grossAmount) > 0
              ? Math.round((allocGross / this.grossAmount) * this.netAmount * 100) / 100
              : allocGross;
        }
        return {
          ...a,
          allocatedGrossAmount: allocGross,
          allocatedNetAmount: allocNet
        };
      });
      if (
        this.canEdit &&
        this.codeAllocations.length === 0 &&
        !(this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION')
      ) {
        this.codeAllocations = [
          {
            code: '',
            allocatedGrossAmount: this.grossAmount,
            allocatedNetAmount: this.netAmount
          }
        ];
        this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      }
      this.ksefInvoiceType = this.document.ksefInvoiceType || '';
      this.ksefCorrectedInvoiceNumbers = [...(this.document.ksefCorrectedInvoiceNumbers || [])];
      this.ksefCorrectedKsefNumbers = [...(this.document.ksefCorrectedKsefNumbers || [])];
      this.documentRelations = (this.document.documentRelations || []).map((r) => ({ ...r }));
      this.correctionGroupId = this.document.correctionGroupId || '';
      this.correctionGroupMembers = (this.document.correctionGroupMembers || []).map((m) => ({ ...m }));
      this.groupTargetGrossAmount = this.document.groupTargetGrossAmount;
      this.groupNetPaidAmount = this.document.groupNetPaidAmount;
      this.linkedCompensations = (this.document.linkedCompensations || []).map((c) => ({ ...c }));
      if (this.docType !== 'REVENUE' && this.paymentOrigin === 'ADVANCE' && this.linkedAdvanceId) {
        const remAfterComp = Math.max(0, Math.round((this.grossAmount - this.totalCompensatedAmount) * 100) / 100);
        const savedAdvAmt = Number(this.document.linkedAdvanceAmount) || 0;
        if (savedAdvAmt > 0) {
          this.linkedAdvanceAmount =
            this.totalCompensatedAmount > 0 ? Math.min(savedAdvAmt, remAfterComp) : savedAdvAmt;
        } else {
          this.linkedAdvanceAmount = remAfterComp;
        }
      }

      this.notes = this.document.notes || '';
      this.workingNotes = this.document.workingNotes || '';
      this.attachments = (this.document.attachments || []).map((att) => ({ ...att }));
      this.grantAllocations = (this.document.grantAllocations || []).map((ga) => ({ ...ga }));
      this.grantEurExchangeRate = this.document.grantEurExchangeRate;
      this.grantEurExchangeDate = this.document.grantEurExchangeDate;
      this.manualGrantEurExchangeRate = Boolean(this.document.manualGrantEurExchangeRate);
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
    } else {
      this.isNew = true;
      this.docType = 'COST';
      this.invoiceNumber = '';
      this.ksefNumber = '';
      this.issuedBy = '';
      this.issuedByTaxId = '';
      this.issuedTo = '';
      this.issuedToTaxId = '';
      this.issuedOn = new Date().toISOString().substring(0, 10);
      this.saleDate = '';
      this.paymentDeadline = '';
      this.currency = 'PLN';
      this.originalCurrency = '';
      this.selectedCurrency = 'PLN';
      this.grossAmount = 0;
      this.netAmount = 0;
      this.vatAmount = 0;
      this.displayGrossAmount = null;
      this.displayVatAmount = 0;
      this.displayNetAmount = 0;
      this.invoiceSubtotalGrossAmount = undefined;
      this.settlementCharges = [];
      this.isVatDeductible = true;
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
      this.manualExchangeRate = false;
      this.paymentOrigin = 'TRANSACTIONS';
      this.linkedAdvanceId = undefined;
      this.linkedAdvanceAmount = undefined;
      this.linkedDelegationId = undefined;
      this.linkedTransactions = [];
      this.ksefInvoiceType = '';
      this.ksefCorrectedInvoiceNumbers = [];
      this.ksefCorrectedKsefNumbers = [];
      this.documentRelations = [];
      this.correctionGroupId = '';
      this.correctionGroupMembers = [];
      this.groupTargetGrossAmount = undefined;
      this.groupNetPaidAmount = undefined;
      this.linkedCompensations = [];
      this.notes = '';
      this.workingNotes = '';
      this.attachments = [];
      this.codeAllocations = [
        { code: '', allocatedGrossAmount: 0, allocatedNetAmount: 0 }
      ];
      this.grantAllocations = [];
      this.grantEurExchangeRate = undefined;
      this.grantEurExchangeDate = undefined;
      this.manualGrantEurExchangeRate = false;
      this.lastSyncedSingleAllocAmount = 0;
      this.applyDefaultEntityForDocType(this.docType);
    }

    this.initialSnapshot = this.buildDirtySnapshot();
    this.hasEvaluatedLiveDuplicate = false;
    this.recomputeLiveDuplicateMatch();
    this.prerequisitesPromise = this.loadPrerequisites();
    if (this.selectedCurrency !== 'PLN' && (!this.exchangeRate || !this.exchangeDate)) {
      void this.refreshExchangeRate();
    }
  }

  private buildDirtySnapshot(): string {
    return JSON.stringify({
      docType: this.docType,
      invoiceNumber: this.invoiceNumber.trim(),
      ksefNumber: this.ksefNumber.trim(),
      issuedBy: this.issuedBy.trim(),
      issuedByTaxId: this.issuedByTaxId.trim(),
      issuedTo: this.issuedTo.trim(),
      issuedToTaxId: this.issuedToTaxId.trim(),
      issuedOn: this.issuedOn,
      saleDate: this.saleDate,
      paymentDeadline: this.paymentDeadline,
      selectedCurrency: this.selectedCurrency,
      exchangeRate: this.exchangeRate || null,
      displayGrossAmount: this.isGrossAmountMissing ? null : Number(this.displayGrossAmount),
      displayVatAmount: Number(this.displayVatAmount) || 0,
      isVatDeductible: this.isVatDeductible,
      settlementCharges: this.settlementCharges.map((sc) => ({
        amount: Number(sc.amount) || 0,
        reason: (sc.reason || '').trim()
      })),
      paymentOrigin: this.paymentOrigin,
      linkedAdvanceId: this.linkedAdvanceId || '',
      linkedAdvanceAmount: this.paymentOrigin === 'ADVANCE' ? (Number(this.linkedAdvanceAmount) || 0) : 0,
      linkedDelegationId: this.linkedDelegationId || '',
      linkedTransactions: this.linkedTransactions.map((lt) => ({
        txId: lt.txId,
        amount: Number(lt.amount) || 0
      })),
      documentRelations: this.documentRelations.map((r) => ({
        targetDocId: r.targetDocId,
        role: r.role
      })),
      codeAllocations: this.codeAllocations
        .filter((a) => Boolean((a.code || '').trim()))
        .map((a) => ({
          code: (a.code || '').trim(),
          gross: Number(a.allocatedGrossAmount) || 0,
          net: Number(a.allocatedNetAmount) || 0
        })),
      grantAllocations: this.grantAllocations.map((ga) => ({
        grantId: ga.grantId,
        grantBudgetItemId: ga.grantBudgetItemId,
        fg: Number(ga.docFromGrantAmount) || 0,
        own: Number(ga.docOwnFundsAmount) || 0
      })),
      grantEurExchangeRate: this.grantEurExchangeRate || null,
      attachments: this.attachments.map((att) => att.fileId || att.s3Key || att.fileName),
      notes: this.notes.trim(),
      workingNotes: this.workingNotes.trim(),
      inboxTargetYear: this.inboxItem ? this.inboxTargetYear : undefined
    });
  }

  public get effectiveYear(): number {
    return this.inboxItem ? this.inboxTargetYear : this.year;
  }

  public isYearClosed(yr: number): boolean {
    return Boolean(this.app.configurations?.financesConfig?.closedYears?.[String(yr)]?.isClosed);
  }

  public get isEffectiveYearClosed(): boolean {
    return this.isYearClosed(this.effectiveYear);
  }

  public get availableInboxYears(): number[] {
    const configured = computeAvailableYears(this.app.configurations?.financesConfig?.firstYear);
    const set = new Set<number>([this.year, this.inboxTargetYear, ...configured]);
    return Array.from(set)
      .filter((y) => Number.isFinite(y) && y >= 2000 && y <= 2100)
      .sort((a, b) => b - a);
  }

  public onInboxTargetYearChange(val: number): void {
    this.inboxYearManuallySet = true;
    this.inboxTargetYear = Number(val) || this.year;
    void this.loadPrerequisites();
  }

  public onIssuedOnChanged(): void {
    if (this.inboxItem && !this.inboxYearManuallySet && /^\d{4}-/.test(this.issuedOn)) {
      const yr = Number(this.issuedOn.slice(0, 4));
      if (Number.isFinite(yr) && yr >= 2000 && yr <= 2100 && yr !== this.inboxTargetYear) {
        this.inboxTargetYear = yr;
      }
    }
    this.onFxDateChange();
    this.recomputeLiveDuplicateMatch();
  }

  public hasOcrAutoValue(fieldKey: string): boolean {
    return Boolean(this.inboxItem?.fieldConfidence?.[fieldKey]);
  }

  public buildInboxDraftFields(): DocumentInboxDraftFields {
    return {
      year: this.inboxTargetYear,
      documentType: this.docType === 'REVENUE' ? 'REVENUE' : 'COST',
      invoiceNumber: this.invoiceNumber.trim() || undefined,
      ksefNumber: this.ksefNumber.trim() || undefined,
      issuedOn: this.issuedOn || undefined,
      saleDate: this.saleDate || undefined,
      paymentDeadline: this.paymentDeadline || undefined,
      issuedBy: this.issuedBy.trim() || undefined,
      issuedByTaxId: this.issuedByTaxId.trim() || undefined,
      issuedTo: this.issuedTo.trim() || undefined,
      issuedToTaxId: this.issuedToTaxId.trim() || undefined,
      currency: this.selectedCurrency || 'PLN',
      grossAmount: this.isGrossAmountMissing ? undefined : Number(this.displayGrossAmount),
      netAmount: this.displayNetAmount,
      vatAmount: this.displayVatAmount,
      notes: this.notes.trim() || undefined
    };
  }

  public async saveInboxDraftAndReturn(): Promise<boolean> {
    if (!this.inboxItem || this.isSaving) return false;
    this.isSaving = true;
    try {
      this.inboxItem.draftFields = this.buildInboxDraftFields();
      const saved = await this.financesService.saveDocumentInboxItem(this.inboxItem);
      this.uploadTracker.markSaved([this.inboxItem.attachment?.s3Key]);
      this.inboxItem = saved;
      this.initialSnapshot = this.buildDirtySnapshot();
      this.saveInboxDraftRequested.emit(saved);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.INBOX.SAVE_DRAFT_SUCCESS'),
        duration: 2000,
        color: 'success'
      });
      await toast.present();
      return true;
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.SAVE_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.isSaving = false;
    }
  }

  public hasUnsavedChanges(): boolean {
    if (!this.canEdit) return false;
    return this.buildDirtySnapshot() !== this.initialSnapshot;
  }

  public onCurrencyChange(newCurrency: string): void {
    const clean = (newCurrency || 'PLN').toUpperCase();
    this.selectedCurrency = clean;
    this.manualExchangeRate = false;
    if (clean === 'PLN') {
      this.fxRequestSeq++;
      this.currency = 'PLN';
      this.originalCurrency = '';
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
      this.isLoadingExchangeRate = false;
      this.syncAmountsFromDisplay();
    } else if (clean === 'EUR') {
      this.currency = 'EUR';
      this.originalCurrency = '';
      this.syncAmountsFromDisplay();
      this.refreshExchangeRate(true);
    } else {
      this.currency = 'PLN';
      this.originalCurrency = clean;
      this.syncAmountsFromDisplay();
      this.refreshExchangeRate(true);
    }
    this.recomputeLiveDuplicateMatch();
  }

  public onFxDateChange(): void {
    if (this.selectedCurrency !== 'PLN' && !this.manualExchangeRate) {
      this.refreshExchangeRate(false);
    }
  }

  public onExchangeRateChange(rawVal: any): void {
    const parsed = Number(rawVal);
    this.exchangeRate = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    this.manualExchangeRate = true;
    this.syncAmountsFromDisplay();
    this.recomputeLiveDuplicateMatch();
  }

  public async refreshExchangeRate(forceResetManual: boolean = false): Promise<void> {
    if (this.selectedCurrency === 'PLN') return;
    if (!forceResetManual && this.manualExchangeRate) return;
    const baseDate = (this.saleDate || this.issuedOn || '').substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) return;

    const seq = ++this.fxRequestSeq;
    const targetCurr = this.selectedCurrency;
    this.isLoadingExchangeRate = true;
    try {
      const nbp = await fetchNbpRateBeforeDate(targetCurr, baseDate);
      if (seq !== this.fxRequestSeq || this.selectedCurrency !== targetCurr) return;
      const wasClean = !this.hasUnsavedChanges();
      if (nbp) {
        this.exchangeRate = nbp.rate;
        this.exchangeDate = nbp.date;
        this.manualExchangeRate = false;
        this.syncAmountsFromDisplay();
        if (wasClean && !forceResetManual) {
          this.initialSnapshot = this.buildDirtySnapshot();
        }
      }
    } catch {
      // Backend resolves rate on save as fallback
    } finally {
      if (seq === this.fxRequestSeq) {
        this.isLoadingExchangeRate = false;
      }
    }
  }

  public setDocType(newType: AccountingDocumentType): void {
    if (!this.canEdit || this.docType === newType) return;
    this.docType = newType;
    this.onDocTypeChange(newType);
  }

  public onDocTypeChange(newType: AccountingDocumentType): void {
    if (newType === 'REVENUE') {
      this.paymentOrigin = 'TRANSACTIONS';
      this.linkedAdvanceId = undefined;
      this.linkedAdvanceAmount = undefined;
      this.linkedDelegationId = undefined;
      this.isVatDeductible = true;
      if (this.codeAllocations.length === 0) {
        this.codeAllocations = [
          {
            code: '',
            allocatedGrossAmount: this.grossAmount,
            allocatedNetAmount: this.netAmount
          }
        ];
        this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      }
    }
    this.applyDefaultEntityForDocType(newType, { overwriteProtectedOwnSide: this.isNew || Boolean(this.inboxItem) });
    this.syncSingleAllocationAmount();
    this.recomputeLiveDuplicateMatch();
  }

  public get activeDuplicateMatch(): InboxDuplicateMatch | null {
    return this.hasEvaluatedLiveDuplicate ? this.liveDuplicateMatch : (this.inboxDuplicateMatch || null);
  }

  public onDuplicateRelevantFieldChange(): void {
    this.recomputeLiveDuplicateMatch();
  }

  private recomputeLiveDuplicateMatch(forceEvaluate: boolean = false): void {
    const pool = this.inboxQueueService.getDuplicatePoolWithSeed(this.availableDocumentsForRelations);
    if (pool.length === 0 && !forceEvaluate) {
      this.liveDuplicateMatch = this.inboxDuplicateMatch || null;
      return;
    }

    this.hasEvaluatedLiveDuplicate = true;
    this.liveDuplicateMatch = findRegistryDuplicateMatch(
      {
        docId: this.document?.id,
        documentType: this.docType,
        ksefNumber: this.ksefNumber,
        invoiceNumber: this.invoiceNumber,
        issuedBy: this.issuedBy,
        issuedByTaxId: this.issuedByTaxId,
        issuedTo: this.issuedTo,
        issuedToTaxId: this.issuedToTaxId,
        issuedOn: this.issuedOn,
        grossAmount: this.isGrossAmountMissing ? undefined : this.grossAmount,
        originalGrossAmount:
          this.originalCurrency && !this.isGrossAmountMissing ? (this.displayGrossAmount ?? undefined) : undefined
      },
      pool
    );
  }

  public get ownEntityPolicy(): DefaultDocumentEntityPolicy {
    const cfg = this.app.configurations?.financesConfig;
    return {
      name: cfg?.defaultDocumentEntityName,
      nip: cfg?.defaultDocumentEntityNip,
      hideAndProtect: cfg?.hideAndProtectDefaultDocumentEntity !== false
    };
  }

  public get isOwnEntityProtected(): boolean {
    return isDefaultDocumentEntityProtected(this.ownEntityPolicy);
  }

  public get showIssuedBySection(): boolean {
    if (this.docType === 'COST' || !this.isOwnEntityProtected) return true;
    return !doesEntityPartyMatchDefault(this.issuedBy, this.issuedByTaxId, this.ownEntityPolicy);
  }

  public get showIssuedToSection(): boolean {
    if (this.docType === 'REVENUE' || !this.isOwnEntityProtected) return true;
    return !doesEntityPartyMatchDefault(this.issuedTo, this.issuedToTaxId, this.ownEntityPolicy);
  }

  private applyDefaultEntityForDocType(
    docType: AccountingDocumentType,
    options?: { overwriteProtectedOwnSide?: boolean }
  ): void {
    const defaultName = (this.app.configurations?.financesConfig?.defaultDocumentEntityName || '').trim();
    const defaultNip = (this.app.configurations?.financesConfig?.defaultDocumentEntityNip || '').trim();
    if (!defaultName && !defaultNip) return;

    const overwriteOwn = Boolean(options?.overwriteProtectedOwnSide && this.isOwnEntityProtected);
    const defaultNameUpper = defaultName.toUpperCase();
    const isDefaultName = (v: string) => Boolean(defaultNameUpper && v.trim().toUpperCase() === defaultNameUpper);
    const isDefaultNip = (v: string) => Boolean(defaultNip && extractOcrTaxId(v) === extractOcrTaxId(defaultNip));

    if (docType === 'COST') {
      if (isDefaultName(this.issuedBy)) this.issuedBy = '';
      if (isDefaultNip(this.issuedByTaxId)) this.issuedByTaxId = '';
      if (defaultName && (overwriteOwn || !this.issuedTo.trim())) {
        this.issuedTo = defaultName;
      }
      if (defaultNip && (overwriteOwn || !this.issuedToTaxId.trim())) {
        this.issuedToTaxId = defaultNip;
      }
    } else {
      if (isDefaultName(this.issuedTo)) this.issuedTo = '';
      if (isDefaultNip(this.issuedToTaxId)) this.issuedToTaxId = '';
      if (defaultName && (overwriteOwn || !this.issuedBy.trim())) {
        this.issuedBy = defaultName;
      }
      if (defaultNip && (overwriteOwn || !this.issuedByTaxId.trim())) {
        this.issuedByTaxId = defaultNip;
      }
    }
  }

  private async loadPrerequisites(): Promise<void> {
    const baselineSnapshot = this.initialSnapshot;
    const isUnmodified = () => this.buildDirtySnapshot() === baselineSnapshot;
    this.loading = true;
    try {
      const activeYr = this.effectiveYear;
      const openYears = [activeYr];
      if (!this.app.configurations?.isYearClosed?.(activeYr - 1)) openYears.push(activeYr - 1);
      if (!this.app.configurations?.isYearClosed?.(activeYr + 1)) openYears.push(activeYr + 1);

      const needLazyKsefXml =
        !this.isNew &&
        Boolean(this.document?.id) &&
        Boolean(this.document?.ksefXmlS3Key) &&
        !this.app.configurations?.isYearClosed?.(activeYr) &&
        (!this.document?.ksefSettlementChecked ||
          (String(this.ksefInvoiceType || '').toUpperCase().startsWith('KOR') &&
            this.ksefCorrectedInvoiceNumbers.length === 0 &&
            this.ksefCorrectedKsefNumbers.length === 0));

      const [advances, delegations, transactions, freshDoc, ...yearDocLists] = await Promise.all([
        this.financesService.getAdvances(activeYr, { summaryOnly: true }).catch(() => []),
        this.financesService.getDelegations(activeYr, { skipSign: true }).catch(() => []),
        this.financesService.getTransactions(activeYr).catch(() => []),
        needLazyKsefXml && this.document?.id
          ? this.financesService.getDocumentById(this.document.id).catch(() => null)
          : Promise.resolve(null),
        ...openYears.map((yr) => this.financesService.getDocuments(yr, { skipSign: true }).catch(() => []))
      ]);
      if (freshDoc) {
        const cleanBefore = isUnmodified();
        this.ksefCorrectedInvoiceNumbers = [...(freshDoc.ksefCorrectedInvoiceNumbers || [])];
        this.ksefCorrectedKsefNumbers = [...(freshDoc.ksefCorrectedKsefNumbers || [])];
        this.applyFreshXmlDocumentState(freshDoc);
        if (cleanBefore) {
          this.initialSnapshot = this.buildDirtySnapshot();
        }
      }
      const docMap = new Map<string, DocumentRecord>();
      for (const list of yearDocLists) {
        for (const d of list || []) {
          if (d?.id && d.id !== this.document?.id && !docMap.has(d.id)) {
            docMap.set(d.id, d);
          }
        }
      }
      this.availableDocumentsForRelations = Array.from(docMap.values()).sort((a, b) =>
        (b.issuedOn || '').localeCompare(a.issuedOn || '')
      );
      this.inboxQueueService.mergeKnownDuplicateCheckDocs(this.availableDocumentsForRelations);
      this.recomputeLiveDuplicateMatch(true);
      // Only unsettled advances, plus currently selected advance if editing
      this.availableAdvances = advances
        .filter((a) => !a.isSettled || a.id === this.linkedAdvanceId)
        .sort((a, b) => {
          if (Boolean(a.isSettled) !== Boolean(b.isSettled)) {
            return a.isSettled ? 1 : -1;
          }
          const aPos = (Number(a.remainingBalance) || 0) > 0.005 ? 1 : 0;
          const bPos = (Number(b.remainingBalance) || 0) > 0.005 ? 1 : 0;
          if (aPos !== bPos) return bPos - aPos;
          const dateCmp = (b.payoutDate || '').localeCompare(a.payoutDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (b.advanceNumber || '').localeCompare(a.advanceNumber || '', 'pl', { numeric: true });
        });
      this.availableDelegations = [...delegations].sort((a, b) => {
        const dateCmp = (b.receivedDate || b.startDate || '').localeCompare(a.receivedDate || a.startDate || '');
        if (dateCmp !== 0) return dateCmp;
        return (b.sequenceNumber || '').localeCompare(a.sequenceNumber || '', 'pl', { numeric: true });
      });
      this.availableTransactions = transactions;

      if (
        this.canEdit &&
        this.docType !== 'REVENUE' &&
        this.paymentOrigin === 'ADVANCE' &&
        this.linkedAdvanceId &&
        !this.codeAllocations.some((a) => Boolean((a.code || '').trim()))
      ) {
        const preselected = this.availableAdvances.find((a) => a.id === this.linkedAdvanceId) || null;
        this.applySuggestedCodeFromAdvance(preselected);
      }

      if (
        this.canEdit &&
        !this.isDelegationAllocNotApplicable &&
        !this.codeAllocations.some((a) => Boolean((a.code || '').trim())) &&
        this.findCorrectedBaseWithAllocations()
      ) {
        this.copyCodesFromCorrectedBase();
      }
    } finally {
      this.loading = false;
    }
  }

  public get isGrossCalculationMode(): boolean {
    return this.app.configurations?.financesConfig?.budgetExecutionCalculationMode === 'GROSS';
  }

  public get effectiveUseGrossForBudget(): boolean {
    return this.isGrossCalculationMode || (this.docType !== 'REVENUE' && !this.isVatDeductible);
  }

  public get targetAllocationTotal(): number {
    return this.effectiveUseGrossForBudget ? (Number(this.grossAmount) || 0) : (Number(this.netAmount) || 0);
  }

  // Calculate Net automatically from Gross and VAT, and convert foreign currencies to PLN
  private syncAmountsFromDisplay(): void {
    const rawGross = this.isGrossAmountMissing ? 0 : Number(this.displayGrossAmount);
    const rawVat = Number(this.displayVatAmount) || 0;
    this.displayNetAmount = Math.round((rawGross - rawVat) * 100) / 100;

    if (this.originalCurrency) {
      const rate = Number(this.exchangeRate) || 0;
      if (rate > 0) {
        this.grossAmount = Math.round(rawGross * rate * 100) / 100;
        this.vatAmount = Math.round(rawVat * rate * 100) / 100;
        this.netAmount = Math.round((this.grossAmount - this.vatAmount) * 100) / 100;
      } else {
        this.grossAmount = rawGross;
        this.vatAmount = rawVat;
        this.netAmount = this.displayNetAmount;
      }
    } else {
      this.grossAmount = rawGross;
      this.vatAmount = rawVat;
      this.netAmount = this.displayNetAmount;
    }
    this.syncSingleAllocationAmount();
  }

  public onVatAmountChange(): void {
    this.syncAmountsFromDisplay();
  }

  public onGrossAmountChange(): void {
    if (this.settlementCharges.length > 0) {
      this.invoiceSubtotalGrossAmount =
        Math.round(((Number(this.displayGrossAmount) || 0) - this.additionalChargesAmount) * 100) / 100;
    }
    this.syncAmountsFromDisplay();
    this.recomputeLiveDuplicateMatch();
  }

  public get additionalChargesAmount(): number {
    return Math.round(
      this.settlementCharges.reduce((sum, sc) => sum + (Number(sc.amount) || 0), 0) * 100
    ) / 100;
  }

  public get effectiveInvoiceSubtotalGross(): number {
    if (this.invoiceSubtotalGrossAmount !== undefined) {
      return this.invoiceSubtotalGrossAmount;
    }
    return Math.round(((Number(this.displayGrossAmount) || 0) - this.additionalChargesAmount) * 100) / 100;
  }

  public addSettlementChargeRow(): void {
    if (!this.canEdit) return;
    const amt = Math.round((Number(this.newChargeAmount) || 0) * 100) / 100;
    if (Math.abs(amt) <= 0.005) return;

    const prevExtra = this.additionalChargesAmount;
    const baseGross =
      this.invoiceSubtotalGrossAmount !== undefined
        ? this.invoiceSubtotalGrossAmount
        : Math.round(((Number(this.displayGrossAmount) || 0) - prevExtra) * 100) / 100;
    this.invoiceSubtotalGrossAmount = baseGross;

    this.settlementCharges.push({
      id: `sc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      kind: amt < 0 ? 'DEDUCTION' : 'CHARGE',
      amount: amt,
      reason: this.newChargeReason.trim(),
      source: 'MANUAL'
    });

    this.newChargeAmount = undefined;
    this.newChargeReason = '';
    this.showAddChargeForm = false;
    this.ocrUndo.removeByPrefix('charge');
    this.reapplyGrossFromSubtotalAndCharges(baseGross);
  }

  public removeSettlementChargeRow(index: number): void {
    if (!this.canEdit) return;
    const prevExtra = this.additionalChargesAmount;
    const baseGross =
      this.invoiceSubtotalGrossAmount !== undefined
        ? this.invoiceSubtotalGrossAmount
        : Math.round(((Number(this.displayGrossAmount) || 0) - prevExtra) * 100) / 100;

    this.settlementCharges.splice(index, 1);
    this.ocrUndo.removeByPrefix('charge');
    if (this.settlementCharges.length === 0) {
      this.invoiceSubtotalGrossAmount = undefined;
    }
    this.reapplyGrossFromSubtotalAndCharges(baseGross);
  }

  public onSettlementChargeAmountChange(): void {
    if (!this.canEdit) return;
    const baseGross =
      this.invoiceSubtotalGrossAmount !== undefined
        ? this.invoiceSubtotalGrossAmount
        : Number(this.displayGrossAmount) || 0;
    this.reapplyGrossFromSubtotalAndCharges(baseGross);
  }

  private reapplyGrossFromSubtotalAndCharges(baseGross: number): void {
    const nextExtra = this.additionalChargesAmount;
    this.displayGrossAmount = Math.round((baseGross + nextExtra) * 100) / 100;
    this.syncAmountsFromDisplay();
  }

  private applyFreshXmlDocumentState(freshDoc: DocumentRecord): void {
    if (freshDoc.settlementCharges?.length || Math.abs((freshDoc.grossAmount || 0) - this.grossAmount) > 0.01) {
      this.settlementCharges = (freshDoc.settlementCharges || []).map((sc) => {
        const rawAmt = Number(sc.amount) || 0;
        const signedAmt = sc.kind === 'DEDUCTION' && rawAmt > 0 ? -rawAmt : rawAmt;
        return { ...sc, amount: signedAmt };
      });
      this.invoiceSubtotalGrossAmount = freshDoc.invoiceSubtotalGrossAmount;
      this.grossAmount = freshDoc.grossAmount;
      this.vatAmount = freshDoc.vatAmount;
      this.netAmount = freshDoc.netAmount;
      if (!this.originalCurrency) {
        this.displayGrossAmount = freshDoc.grossAmount;
        this.displayVatAmount = freshDoc.vatAmount;
        this.displayNetAmount = freshDoc.netAmount;
      }
      this.syncSingleAllocationAmount();
    }
  }

  public async toggleFlag(): Promise<void> {
    const doc = this.document;
    if (!this.canEdit || this.isNew || this.inboxItem || !doc?.id || this.isTogglingFlag) return;
    this.isTogglingFlag = true;
    try {
      await toggleFlaggableEntity({
        entity: doc,
        persist: (nextFlagged) =>
          this.financesService.setDocumentFlag(doc.id, nextFlagged, doc.year || this.effectiveYear),
        toastCtrl: this.toastCtrl,
        translate: this.translate,
        onSuccess: () => {
          this.hasExternalChanges = true;
          this.flaggedDocument.emit(doc);
        }
      });
    } finally {
      this.isTogglingFlag = false;
    }
  }

  public formatPlainNumber(val: number): string {
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    return formatFinanceAmount(val, mode);
  }

  public get isFullySettledByCompensation(): boolean {
    return (
      this.totalCompensatedAmount > 0.01 &&
      Math.abs(this.effectiveTargetGrossAmount - this.totalCompensatedAmount) <= 0.01
    );
  }

  public async refreshFromKsefXml(): Promise<void> {
    if (!this.canEdit || !this.document?.id || !this.document?.ksefXmlS3Key || this.isRefreshingKsefXml) return;
    this.isRefreshingKsefXml = true;
    try {
      const freshDoc = await this.financesService.getDocumentById(this.document.id, { refreshXml: true });
      this.document = freshDoc;
      this.ksefCorrectedInvoiceNumbers = [...(freshDoc.ksefCorrectedInvoiceNumbers || [])];
      this.ksefCorrectedKsefNumbers = [...(freshDoc.ksefCorrectedKsefNumbers || [])];
      this.applyFreshXmlDocumentState(freshDoc);
      this.financesService.invalidateDocumentsCache(this.year);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.KSEF_XML_REFRESHED'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.SAVE_ERROR'),
        duration: 3000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isRefreshingKsefXml = false;
    }
  }

  public onVatDeductibleChange(): void {
    if (this.codeAllocations.length === 1) {
      this.codeAllocations[0].allocatedGrossAmount = this.grossAmount;
      this.codeAllocations[0].allocatedNetAmount = this.netAmount;
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      return;
    }

    for (const alloc of this.codeAllocations) {
      if (this.effectiveUseGrossForBudget) {
        const net = Number(alloc.allocatedNetAmount) || 0;
        if (!(Number(alloc.allocatedGrossAmount) > 0) && net > 0) {
          alloc.allocatedGrossAmount = this.netAmount > 0
            ? Math.round((net / this.netAmount) * this.grossAmount * 100) / 100
            : net;
        }
      } else {
        const gross = Number(alloc.allocatedGrossAmount) || 0;
        if (!(Number(alloc.allocatedNetAmount) > 0) && gross > 0) {
          alloc.allocatedNetAmount = this.grossAmount > 0
            ? Math.round((gross / this.grossAmount) * this.netAmount * 100) / 100
            : gross;
        }
      }
    }
  }

  private syncSingleAllocationAmount(): void {
    if (this.codeAllocations.length === 1) {
      const targetVal = this.targetAllocationTotal;
      const currentActive = this.effectiveUseGrossForBudget
        ? this.codeAllocations[0].allocatedGrossAmount
        : this.codeAllocations[0].allocatedNetAmount;
      if (!currentActive || currentActive === 0 || currentActive === this.lastSyncedSingleAllocAmount) {
        this.codeAllocations[0].allocatedGrossAmount = this.grossAmount;
        this.codeAllocations[0].allocatedNetAmount = this.netAmount;
        this.lastSyncedSingleAllocAmount = targetVal;
      }
    }
  }

  public get selectedAdvanceRecord(): AdvanceRecord | undefined {
    if (!this.linkedAdvanceId) return undefined;
    return this.availableAdvances.find((a) => a.id === this.linkedAdvanceId);
  }

  public get canApplyAdvanceSuggestedCode(): boolean {
    const suggested = (this.selectedAdvanceRecord?.budgetCode || '').trim();
    if (!suggested || !this.canEdit || this.docType === 'REVENUE' || this.paymentOrigin !== 'ADVANCE') {
      return false;
    }
    return !(
      this.codeAllocations.length === 1 &&
      (this.codeAllocations[0].code || '').trim().toLowerCase() === suggested.toLowerCase()
    );
  }

  public get isDelegationAllocNotApplicable(): boolean {
    return this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION' && this.codeAllocations.length === 0;
  }

  public onPaymentOriginChange(nextOrigin: DocumentPaymentOrigin): void {
    this.paymentOrigin = nextOrigin;
    if (nextOrigin === 'DELEGATION') {
      this.codeAllocations = [];
      this.autoSuggestedBudgetCode = undefined;
      this.lastSyncedSingleAllocAmount = undefined;
      return;
    }
    if (this.codeAllocations.length === 0) {
      this.codeAllocations = [
        {
          code: '',
          allocatedGrossAmount: this.grossAmount,
          allocatedNetAmount: this.netAmount
        }
      ];
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
    }
    if (nextOrigin === 'ADVANCE' && this.linkedAdvanceId) {
      if (!(Number(this.linkedAdvanceAmount) > 0)) {
        this.linkedAdvanceAmount = this.remainingBeforeAdvanceAmount;
      }
      this.applySuggestedCodeFromAdvance(this.selectedAdvanceRecord || null);
    }
  }

  public get selectedDelegationRecord(): DelegationRecord | undefined {
    if (!this.linkedDelegationId) return undefined;
    return this.availableDelegations.find((d) => d.id === this.linkedDelegationId);
  }

  public get filteredDelegationsForPicker(): DelegationRecord[] {
    const q = normalizeSearchText(this.delegationSearchQuery);
    const list = !q
      ? this.availableDelegations
      : this.availableDelegations.filter((d) =>
          matchesSearch(
            [
              d.sequenceNumber,
              d.recipientName,
              d.recipientRole,
              d.purpose,
              d.destination,
              d.expensesBudgetCode,
              (d.totalSettledAmount || d.requestedTotalAmount || 0).toFixed(2)
            ].join(' '),
            q
          )
        );
    return list.slice(0, 40);
  }

  public selectDelegation(del: DelegationRecord): void {
    if (!this.canEdit) return;
    this.linkedDelegationId = del.id;
  }

  public clearSelectedDelegation(): void {
    if (!this.canEdit) return;
    this.linkedDelegationId = undefined;
  }

  private async confirmAndLeaveHost(): Promise<boolean> {
    const canLeave = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
    if (!canLeave) return false;
    if (this.embeddedMode) {
      this.closedPanel.emit({ externalChanges: this.hasExternalChanges, skipUnsavedCheck: true });
    } else {
      await this.modalCtrl.dismiss(this.hasExternalChanges ? { externalChanges: true } : null, 'cancel');
    }
    return true;
  }

  public async jumpToSelectedAdvance(): Promise<void> {
    if (!this.linkedAdvanceId) return;
    const advYear = this.selectedAdvanceRecord?.year || this.year;
    const targetId = this.linkedAdvanceId;
    if (this.embeddedMode && this.openAdvanceRequested.observed) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      this.openAdvanceRequested.emit({ advanceId: targetId, year: advYear });
      return;
    }
    const canLeave = await this.confirmAndLeaveHost();
    if (!canLeave) return;
    this.navService.jumpToAdvance(targetId, advYear, { openEditor: true });
  }

  public async jumpToSelectedDelegation(): Promise<void> {
    if (!this.linkedDelegationId) return;
    const delYear = this.selectedDelegationRecord?.year || this.year;
    const targetId = this.linkedDelegationId;
    if (this.embeddedMode && this.openDelegationRequested.observed) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      this.openDelegationRequested.emit({ delegationId: targetId, year: delYear });
      return;
    }
    const canLeave = await this.confirmAndLeaveHost();
    if (!canLeave) return;
    this.navService.jumpToDelegation(targetId, delYear, { openEditor: true });
  }

  public get isCurrentYearClosed(): boolean {
    return Boolean(this.app.configurations?.isYearClosed?.(this.year));
  }

  public get isCorrectionDocument(): boolean {
    return (
      String(this.ksefInvoiceType || '').toUpperCase().startsWith('KOR') ||
      this.grossAmount < 0 ||
      this.documentRelations.some((r) => r.role === 'CORRECTION_OF')
    );
  }

  public get isInvoiceNumberInvalid(): boolean {
    return !this.invoiceNumber.trim();
  }

  public get isIssuedOnInvalid(): boolean {
    const trimmed = (this.issuedOn || '').trim();
    return !trimmed || !/^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  }

  public get isGrossAmountMissing(): boolean {
    if (this.displayGrossAmount === null || this.displayGrossAmount === undefined) return true;
    const str = String(this.displayGrossAmount).trim();
    if (!str) return true;
    return !Number.isFinite(Number(this.displayGrossAmount));
  }

  public get canSubmitDocument(): boolean {
    return !this.isSaving && (!this.inboxItem || !this.isEffectiveYearClosed);
  }

  public get hasCorrectionGroup(): boolean {
    return Boolean(this.correctionGroupId) && this.correctionGroupMembers.length > 1;
  }

  public get effectiveTargetGrossAmount(): number {
    if (this.hasCorrectionGroup && this.groupTargetGrossAmount !== undefined) {
      return this.groupTargetGrossAmount;
    }
    return this.grossAmount;
  }

  public get totalCompensatedAmount(): number {
    return Math.round(this.linkedCompensations.reduce((s, c) => s + (Number(c.amount) || 0), 0) * 100) / 100;
  }

  public get remainingBankPayableAmount(): number {
    const delta = Math.round((this.effectiveTargetGrossAmount - this.totalPaidAmount) * 100) / 100;
    if (this.effectiveTargetGrossAmount < -0.005) {
      return Math.abs(Math.min(0, delta));
    }
    return Math.max(0, delta);
  }

  public get suggestedKsefCorrectionTargets(): DocumentRecord[] {
    const linkedSet = new Set(this.documentRelations.map((r) => r.targetDocId));
    const korKsef = new Set((this.ksefCorrectedKsefNumbers || []).map((v) => v.trim().toLowerCase()).filter(Boolean));
    const korInv = new Set((this.ksefCorrectedInvoiceNumbers || []).map((v) => v.trim().toLowerCase()).filter(Boolean));
    if (korKsef.size === 0 && korInv.size === 0) return [];

    return this.availableDocumentsForRelations.filter((d) => {
      if (!d.id || linkedSet.has(d.id)) return false;
      if (d.status === 'CANCELLED' || d.status === 'DRAFT' || d.documentType !== this.docType) return false;
      const kHit = d.ksefNumber && korKsef.has(d.ksefNumber.trim().toLowerCase());
      const iHit = d.invoiceNumber && korInv.has(d.invoiceNumber.trim().toLowerCase());
      return Boolean(kHit || iHit);
    });
  }

  public get candidateDocumentsForRelation(): DocumentRecord[] {
    const linkedSet = new Set(this.documentRelations.map((r) => r.targetDocId));
    const q = normalizeSearchText(this.relationSearchQuery);
    const ownPartyNip = (this.docType === 'REVENUE' ? this.issuedToTaxId : this.issuedByTaxId).trim();
    const ownPartyNorm = normalizeSearchText(this.docType === 'REVENUE' ? this.issuedTo : this.issuedBy);

    return this.availableDocumentsForRelations
      .filter((d) => {
        if (!d.id || linkedSet.has(d.id)) return false;
        if (d.status === 'CANCELLED' || d.status === 'DRAFT') return false;
        if (!this.includeAdjacentOpenYears && d.year !== this.year) return false;
        if (this.newRelationRole === 'CORRECTION_OF' && d.documentType !== this.docType) return false;
        if (!q) return true;
        const party = d.documentType === 'REVENUE' ? (d.issuedTo || d.issuedBy) : d.issuedBy;
        return matchesSearch(
          [d.invoiceNumber, d.ksefNumber, party, (Number(d.grossAmount) || 0).toFixed(2)].join(' '),
          q
        );
      })
      .sort((a, b) => {
        const aNip = a.documentType === 'REVENUE' ? a.issuedToTaxId : a.issuedByTaxId;
        const bNip = b.documentType === 'REVENUE' ? b.issuedToTaxId : b.issuedByTaxId;
        const aParty = normalizeSearchText(a.documentType === 'REVENUE' ? (a.issuedTo || a.issuedBy) : a.issuedBy);
        const bParty = normalizeSearchText(b.documentType === 'REVENUE' ? (b.issuedTo || b.issuedBy) : b.issuedBy);
        const aMatch = (ownPartyNip && aNip === ownPartyNip) || (ownPartyNorm && aParty.includes(ownPartyNorm.slice(0, 8)));
        const bMatch = (ownPartyNip && bNip === ownPartyNip) || (ownPartyNorm && bParty.includes(ownPartyNorm.slice(0, 8)));
        if (Boolean(aMatch) !== Boolean(bMatch)) return aMatch ? -1 : 1;
        return (b.issuedOn || '').localeCompare(a.issuedOn || '');
      })
      .slice(0, 35);
  }

  public addDocumentRelation(target: DocumentRecord, role: DocumentRelationRole = this.newRelationRole): void {
    if (!this.canEdit || !target?.id) return;
    if (this.documentRelations.some((r) => r.targetDocId === target.id && r.role === role)) return;
    this.documentRelations = [
      ...this.documentRelations,
      {
        relationId: `rel_${target.id}_${role}`,
        role,
        targetDocId: target.id,
        targetInvoiceNumber: target.invoiceNumber || target.ksefNumber || target.id,
        targetKsefNumber: target.ksefNumber || '',
        targetYear: target.year,
        targetIssuedOn: target.issuedOn || '',
        targetGrossAmount: Number(target.grossAmount) || 0,
        affectsPayableBalance: role !== 'REFERENCE'
      }
    ];
    this.showRelationPicker = false;
    if (
      role === 'CORRECTION_OF' &&
      !this.isDelegationAllocNotApplicable &&
      !this.codeAllocations.some((a) => Boolean((a.code || '').trim())) &&
      this.findCorrectedBaseWithAllocations()
    ) {
      this.copyCodesFromCorrectedBase();
    }
  }

  public removeDocumentRelation(idx: number): void {
    if (!this.canEdit) return;
    this.documentRelations.splice(idx, 1);
  }

  public get canCopyCodesFromCorrectedBase(): boolean {
    if (!this.canEdit) return false;
    return Boolean(this.findCorrectedBaseWithAllocations());
  }

  private findCorrectedBaseWithAllocations(): DocumentRecord | undefined {
    const corrTargets = this.documentRelations
      .filter((r) => r.role === 'CORRECTION_OF')
      .map((r) => this.availableDocumentsForRelations.find((d) => d.id === r.targetDocId))
      .filter((d): d is DocumentRecord => Boolean(d && (d.codeAllocations?.length || 0) > 0));
    return corrTargets[0];
  }

  public copyCodesFromCorrectedBase(): void {
    const base = this.findCorrectedBaseWithAllocations();
    if (!base || !base.codeAllocations?.length) return;

    const baseGross = Number(base.grossAmount) || 0;
    const targetGross = Number(this.grossAmount) || 0;
    const targetNet = Number(this.netAmount) || 0;

    if (Math.abs(targetGross) <= 0.005 && Math.abs(targetNet) <= 0.005) {
      this.codeAllocations = base.codeAllocations.map((a) => ({
        code: a.code || a.linkedCode || '',
        allocatedGrossAmount: 0,
        allocatedNetAmount: 0
      }));
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      return;
    }

    if (Math.abs(baseGross) <= 0.005) {
      this.codeAllocations = base.codeAllocations.map((a, idx) => ({
        code: a.code || a.linkedCode || '',
        allocatedGrossAmount: idx === 0 ? targetGross : 0,
        allocatedNetAmount: idx === 0 ? targetNet : 0
      }));
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      return;
    }

    let remGross = targetGross;
    let remNet = targetNet;
    const nextAllocs: Partial<DocumentCodeAllocation>[] = base.codeAllocations.map((a, idx) => {
      const code = a.code || a.linkedCode || '';
      const isLast = idx === base.codeAllocations.length - 1;
      const ratio = (Number(a.allocatedGrossAmount ?? a.amount) || 0) / baseGross;
      const allocGross = isLast ? Math.round(remGross * 100) / 100 : Math.round(targetGross * ratio * 100) / 100;
      const allocNet = isLast ? Math.round(remNet * 100) / 100 : Math.round(targetNet * ratio * 100) / 100;
      remGross -= allocGross;
      remNet -= allocNet;
      return {
        code,
        allocatedGrossAmount: allocGross,
        allocatedNetAmount: allocNet
      };
    });

    this.codeAllocations = nextAllocs;
    this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
  }

  public async jumpToRelatedDoc(docId: string, docYear?: number, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!docId || docId === this.document?.id) return;
    const targetYear = docYear || this.year;
    if (this.embeddedMode) {
      this.openRelatedDocument.emit({ docId, year: targetYear });
      return;
    }
    const canLeave = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
    if (!canLeave) return;
    await this.modalCtrl.dismiss(this.hasExternalChanges ? { externalChanges: true } : null, 'cancel');
    this.navService.jumpToDocument(docId, targetYear, { openEditor: true });
  }

  public async openCompensationModal(compId?: string): Promise<void> {
    if (this.isNew || !this.document) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.COMPENSATIONS.SAVE_DOC_FIRST_HINT'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    if (this.embeddedMode) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      this.openCompensationRequested.emit({
        compId,
        preselectedDoc: compId ? undefined : this.document
      });
      return;
    }

    const modal = await this.modalCtrl.create({
      component: CompensationModalComponent,
      componentProps: {
        year: this.year,
        canEdit: this.canEdit && !this.isCurrentYearClosed,
        ...(compId ? { initialCompensationId: compId } : { preselectedDoc: this.document })
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' || data?.changed) {
      this.hasExternalChanges = true;
      const fresh = await this.financesService.getDocumentById(this.document.id).catch(() => null);
      if (fresh) {
        this.document = fresh;
        this.linkedCompensations = (fresh.linkedCompensations || []).map((c) => ({ ...c }));
        this.correctionGroupId = fresh.correctionGroupId || '';
        this.correctionGroupMembers = (fresh.correctionGroupMembers || []).map((m) => ({ ...m }));
        this.groupTargetGrossAmount = fresh.groupTargetGrossAmount;
        this.groupNetPaidAmount = fresh.groupNetPaidAmount;
      }
    }
    if (data?.jumpToDoc?.docId && data.jumpToDoc.docId !== this.document.id) {
      const canLeave = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canLeave) return;
      await this.modalCtrl.dismiss(this.hasExternalChanges ? { externalChanges: true } : null, 'cancel');
      this.navService.jumpToDocument(data.jumpToDoc.docId, data.jumpToDoc.year || this.year, {
        openEditor: true
      });
    }
  }

  public getRelationRoleLabelKey(role: DocumentRelationRole): string {
    if (role === 'CORRECTION_OF') return 'FINANCES.DOCUMENTS.REL_ROLE_CORRECTION_OF';
    if (role === 'CORRECTED_BY') return 'FINANCES.DOCUMENTS.REL_ROLE_CORRECTED_BY';
    return 'FINANCES.DOCUMENTS.REL_ROLE_REFERENCE';
  }

  public onAdvanceSelected(adv: AdvanceRecord | null): void {
    this.linkedAdvanceId = adv ? adv.id : undefined;
    if (adv) {
      if (this.linkedAdvanceAmount === undefined || this.linkedAdvanceAmount === null || Number(this.linkedAdvanceAmount) <= 0) {
        this.linkedAdvanceAmount = this.remainingBeforeAdvanceAmount;
      }
    } else {
      this.linkedAdvanceAmount = undefined;
    }
    this.applySuggestedCodeFromAdvance(adv);
  }

  public get effectiveAdvancePaidAmount(): number {
    if (this.docType === 'REVENUE' || this.paymentOrigin !== 'ADVANCE' || !this.linkedAdvanceId) {
      return 0;
    }
    const raw = Number(this.linkedAdvanceAmount);
    if (!isNaN(raw) && raw > 0) {
      return Math.round(raw * 100) / 100;
    }
    return 0;
  }

  public get remainingBeforeAdvanceAmount(): number {
    const txSum = getSignedDocumentCashPaid(this.docType, this.linkedTransactions);
    return Math.max(
      0,
      Math.round((this.effectiveTargetGrossAmount - txSum - this.totalCompensatedAmount) * 100) / 100
    );
  }

  public get canFillRemainingToAdvance(): boolean {
    if (!this.canEdit || this.docType === 'REVENUE' || this.paymentOrigin !== 'ADVANCE' || !this.linkedAdvanceId) {
      return false;
    }
    const rem = this.remainingBeforeAdvanceAmount;
    const curr = Number(this.linkedAdvanceAmount) || 0;
    return rem > 0.005 && Math.abs(curr - rem) > 0.01;
  }

  public fillRemainingToAdvance(): void {
    if (!this.canEdit || this.paymentOrigin !== 'ADVANCE' || !this.linkedAdvanceId) return;
    this.linkedAdvanceAmount = this.remainingBeforeAdvanceAmount;
  }

  public applyAdvanceSuggestedCodeNow(): void {
    const suggested = (this.selectedAdvanceRecord?.budgetCode || '').trim();
    if (!suggested || !this.canEdit || this.docType === 'REVENUE') return;
    if (this.codeAllocations.length === 0) {
      this.codeAllocations = [
        {
          code: suggested,
          allocatedGrossAmount: this.grossAmount,
          allocatedNetAmount: this.netAmount
        }
      ];
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
    } else if (this.codeAllocations.length === 1) {
      this.codeAllocations[0].code = suggested;
      this.syncSingleAllocationAmount();
    } else {
      const emptyRow = this.codeAllocations.find((a) => !(a.code || '').trim());
      if (emptyRow) {
        emptyRow.code = suggested;
      } else {
        this.codeAllocations[0].code = suggested;
      }
    }
    this.autoSuggestedBudgetCode = suggested;
  }

  private applySuggestedCodeFromAdvance(adv: AdvanceRecord | null): void {
    if (!this.canEdit || this.docType === 'REVENUE' || this.paymentOrigin !== 'ADVANCE') return;
    const suggested = (adv?.budgetCode || '').trim();

    if (!suggested) {
      if (
        this.autoSuggestedBudgetCode &&
        this.codeAllocations.length === 1 &&
        (this.codeAllocations[0].code || '').trim() === this.autoSuggestedBudgetCode
      ) {
        this.codeAllocations[0].code = '';
        this.autoSuggestedBudgetCode = undefined;
      }
      return;
    }

    if (this.codeAllocations.length === 0) {
      this.codeAllocations = [
        {
          code: suggested,
          allocatedGrossAmount: this.grossAmount,
          allocatedNetAmount: this.netAmount
        }
      ];
      this.lastSyncedSingleAllocAmount = this.targetAllocationTotal;
      this.autoSuggestedBudgetCode = suggested;
      return;
    }

    const currentSingle = this.codeAllocations.length === 1 ? (this.codeAllocations[0].code || '').trim() : '';
    if (
      this.codeAllocations.length === 1 &&
      (!currentSingle || currentSingle === this.autoSuggestedBudgetCode)
    ) {
      this.codeAllocations[0].code = suggested;
      this.syncSingleAllocationAmount();
      this.autoSuggestedBudgetCode = suggested;
    }
  }

  // Allocations helpers
  public addAllocationRow(): void {
    const remaining = Math.round((this.targetAllocationTotal - this.totalAllocatedAmount) * 100) / 100;
    this.codeAllocations.push({
      code: '',
      allocatedGrossAmount: this.effectiveUseGrossForBudget ? remaining : 0,
      allocatedNetAmount: this.effectiveUseGrossForBudget ? 0 : remaining
    });
  }

  public removeAllocationRow(index: number): void {
    this.codeAllocations.splice(index, 1);
  }

  public get totalAllocatedAmount(): number {
    return this.codeAllocations.reduce((sum, a) => {
      const val = this.effectiveUseGrossForBudget ? a.allocatedGrossAmount : a.allocatedNetAmount;
      return sum + (Number(val) || 0);
    }, 0);
  }

  public get allocationDelta(): number {
    return Math.round((this.targetAllocationTotal - this.totalAllocatedAmount) * 100) / 100;
  }

  // Linked transactions helpers
  public get suggestedTransactions(): Array<{
    tx: BankTransactionRecord;
    eval: TxDocMatchEvaluation;
    remainingUnsettled: number;
  }> {
    if (
      !this.canEdit ||
      this.isFullySettledByCompensation ||
      (this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION')
    ) {
      return [];
    }
    const docRemaining = this.remainingBankPayableAmount;
    if (docRemaining <= 0.01 || !this.availableTransactions?.length) {
      return [];
    }

    const linkedSet = new Set(this.linkedTransactions.map((lt) => lt.txId));
    const docParty = (this.docType === 'REVENUE' ? (this.issuedTo || this.issuedBy) : this.issuedBy).trim();
    const docTaxId = (this.docType === 'REVENUE' ? (this.issuedToTaxId || this.issuedByTaxId) : this.issuedByTaxId).trim();

    const cacheKey = [
      this.docType,
      this.paymentOrigin,
      this.effectiveAdvancePaidAmount,
      docRemaining,
      this.availableTransactions.length,
      Array.from(linkedSet).join(','),
      this.grossAmount,
      this.currency,
      this.exchangeRate || '',
      this.issuedOn,
      this.saleDate,
      this.paymentDeadline,
      this.invoiceNumber,
      this.ksefNumber,
      docParty,
      docTaxId,
      this.inboxItem?.id || '',
      this.document?.id || ''
    ].join('|');

    if (
      this.cachedSuggestionsAvailableRef === this.availableTransactions &&
      this.cachedSuggestionsKey === cacheKey
    ) {
      return this.cachedSuggestions;
    }

    const results: Array<{
      tx: BankTransactionRecord;
      eval: TxDocMatchEvaluation;
      remainingUnsettled: number;
    }> = [];

    for (const tx of this.availableTransactions) {
      if (!tx?.id || linkedSet.has(tx.id)) continue;
      if (tx.reconciliationStatus === 'MATCHED' || tx.reconciliationStatus === 'DIRECT_CODED') continue;
      const txRem = getTransactionRemainingUnsettled(tx);
      if (txRem <= 0.01) continue;

      const evalRes = scoreTransactionDocumentMatch({
        txAmount: Number(tx.amount) || 0,
        txCurrency: tx.currency,
        txRemaining: txRem,
        txExchangeRate: tx.exchangeRate,
        txBookingDate: tx.bookingDate || tx.operationDate,
        txTransferTitle: tx.transferTitle,
        txPartyName: tx.partyName,
        docType: this.docType,
        docGrossAmount: this.grossAmount,
        docRemaining,
        docCurrency: this.currency,
        docExchangeRate: this.exchangeRate,
        docIssuedOn: this.issuedOn || this.saleDate,
        docPaymentDeadline: this.paymentDeadline,
        docInvoiceNumber: this.invoiceNumber,
        docKsefNumber: this.ksefNumber,
        docPartyName: docParty,
        docTaxId
      });

      if (evalRes.isSuggested) {
        results.push({ tx, eval: evalRes, remainingUnsettled: txRem });
      }
    }

    results.sort((a, b) => {
      const scoreDiff = b.eval.score - a.eval.score;
      if (scoreDiff !== 0) return scoreDiff;
      return (b.tx.bookingDate || b.tx.operationDate || '').localeCompare(
        a.tx.bookingDate || a.tx.operationDate || ''
      );
    });

    const sliced = results.slice(0, 4);
    this.cachedSuggestionsAvailableRef = this.availableTransactions;
    this.cachedSuggestionsKey = cacheKey;
    this.cachedSuggestions = sliced;
    return sliced;
  }

  public get canCreateCashPaymentForDoc(): boolean {
    return Boolean(
      this.canEdit &&
        !this.isNew &&
        this.document?.id &&
        this.stateService.canEditCashDesk &&
        (this.currency || 'PLN').toUpperCase() === 'PLN' &&
        !this.isFullySettledByCompensation
    );
  }

  public async openCashPaymentModal(): Promise<void> {
    if (!this.canCreateCashPaymentForDoc || !this.document?.id) return;
    const isNegativeDoc = (this.grossAmount || 0) < -0.005;
    const direction =
      this.docType === 'REVENUE'
        ? isNegativeDoc
          ? 'OUTFLOW'
          : 'INFLOW'
        : isNegativeDoc
        ? 'INFLOW'
        : 'OUTFLOW';
    const remaining = Math.max(0.01, Math.round((Number(this.remainingBankPayableAmount) || Math.abs(this.grossAmount) || 0) * 100) / 100);
    const partyLabel = (this.docType === 'REVENUE' ? (this.issuedTo || this.issuedBy) : this.issuedBy).trim();
    const docYear = Number(this.year || this.document.year || new Date().getFullYear());

    const modal = await this.modalCtrl.create({
      component: CashEntryModalComponent,
      componentProps: {
        year: docYear,
        canEdit: this.stateService.canEditCashDesk,
        canExport: this.stateService.canExportCashDesk,
        prefillDirection: direction,
        prefillAmount: remaining,
        prefillDate: (this.issuedOn || '').substring(0, 10) || undefined,
        prefillPartyName: partyLabel,
        prefillTransferTitle: this.invoiceNumber.trim() || partyLabel,
        prefillSettlement: {
          settlementId: `stl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          targetType: 'DOCUMENT',
          targetId: this.document.id,
          targetLabel: this.invoiceNumber.trim() || this.document.id,
          allocatedAmount: remaining,
          targetAllocatedAmount: remaining,
          targetCurrency: 'PLN'
        }
      },
      cssClass: 'modal-large'
    });
    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'saved' && data?.savedTransaction) {
      this.hasExternalChanges = true;
      this.addLinkedTransactionRecord(data.savedTransaction);
      this.availableTransactions = await this.financesService.getTransactions(docYear, { forceRefresh: true }).catch(() => this.availableTransactions);
    }
  }

  public async openTransactionPickerModal(): Promise<void> {
    if (!this.canEdit) return;
    if (this.prerequisitesPromise) {
      await this.prerequisitesPromise;
    }

    const remainingToPay = this.remainingBankPayableAmount;
    const partyLabel = this.docType === 'REVENUE' ? (this.issuedTo || this.issuedBy) : this.issuedBy;
    const partyTaxId = (this.docType === 'REVENUE' ? (this.issuedToTaxId || this.issuedByTaxId) : this.issuedByTaxId).trim();
    const documentLabel = [this.invoiceNumber.trim(), partyLabel.trim()].filter(Boolean).join(' • ');

    const modal = await this.modalCtrl.create({
      component: TransactionPickerModalComponent,
      componentProps: {
        transactions: this.availableTransactions,
        year: this.year,
        alreadyLinkedIds: this.linkedTransactions.map((lt) => lt.txId),
        documentType: this.docType,
        documentNumber: this.invoiceNumber.trim(),
        ksefNumber: this.ksefNumber.trim(),
        documentLabel,
        documentGrossAmount: this.grossAmount,
        remainingToPay,
        documentCurrency: this.currency,
        partyName: partyLabel.trim(),
        partyTaxId
      },
      cssClass: 'modal-large'
    });

    await modal.present();
    const { data, role } = await modal.onWillDismiss();
    if (role === 'selected' && data?.transaction) {
      this.addLinkedTransactionRecord(data.transaction);
    }
  }

  public trackBySuggestedTx(_index: number, sug: { tx: BankTransactionRecord }): string {
    return sug.tx.id;
  }

  public addLinkedTransactionRecord(tx: BankTransactionRecord): void {
    if (!tx || this.linkedTransactions.some((lt) => lt.txId === tx.id)) return;

    const remainingToPay = this.remainingBankPayableAmount;
    const txRemaining = getTransactionRemainingUnsettled(tx);
    const txAvailable = txRemaining > 0.01 ? txRemaining : Math.abs(tx.amount);
    const defaultAllocation = Math.min(txAvailable, remainingToPay || txAvailable);

    this.linkedTransactions.push({
      txId: tx.id,
      date: tx.bookingDate || tx.operationDate,
      counterparty: tx.partyName || (tx as any).counterparty,
      transferTitle: tx.transferTitle,
      txDirection: tx.direction || (tx.amount >= 0 ? 'INFLOW' : 'OUTFLOW'),
      amount: Math.round(defaultAllocation * 100) / 100
    });
  }

  public removeLinkedTransaction(index: number): void {
    this.linkedTransactions.splice(index, 1);
  }

  public async jumpToTransaction(lt: DocumentLinkedTransaction, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!lt?.txId) return;
    const parsedYear = lt.date && /^\d{4}/.test(lt.date) ? Number(lt.date.substring(0, 4)) : NaN;
    const targetYear = !isNaN(parsedYear) && parsedYear >= 2000 ? parsedYear : this.year;
    if (this.embeddedMode && this.openTransactionRequested.observed) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
      this.openTransactionRequested.emit({ txId: lt.txId, year: targetYear });
      return;
    }
    const canLeave = await this.confirmAndLeaveHost();
    if (!canLeave) return;
    this.navService.jumpToTransaction(lt.txId, targetYear, { openEditor: true });
  }

  public get totalPaidAmount(): number {
    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION') {
      const remAfterComp = Math.max(0, Math.round((this.grossAmount - this.totalCompensatedAmount) * 100) / 100);
      return Math.round((remAfterComp + this.totalCompensatedAmount) * 100) / 100;
    }
    const txSum = getSignedDocumentCashPaid(this.docType, this.linkedTransactions);
    const advSum = this.effectiveAdvancePaidAmount;
    return Math.round((txSum + advSum + this.totalCompensatedAmount) * 100) / 100;
  }

  public get calculatedStatus(): 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY' {
    if (this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION' && this.linkedDelegationId) {
      return 'PAID';
    }
    const targetGross = this.effectiveTargetGrossAmount;
    const paid =
      this.hasCorrectionGroup && this.groupNetPaidAmount !== undefined
        ? this.groupNetPaidAmount
        : this.totalPaidAmount;
    if (Math.abs(targetGross) <= 0.005) {
      return Math.abs(paid) > 0.01 ? 'DISCREPANCY' : 'PAID';
    }
    if (targetGross > 0) {
      if (paid > targetGross + 0.01) return 'DISCREPANCY';
      if (Math.abs(paid - targetGross) <= 0.01) return 'PAID';
      if (paid > 0.005) return 'PARTIALLY_PAID';
      return 'UNPAID';
    } else {
      if (paid < targetGross - 0.01) return 'DISCREPANCY';
      if (Math.abs(paid - targetGross) <= 0.01) return 'PAID';
      if (paid < -0.005) return 'PARTIALLY_PAID';
      return 'UNPAID';
    }
  }

  // Attachments upload
  public async onFileSelected(event: any): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;
    await this.uploadAttachmentFile(file);
    if (event?.target) {
      event.target.value = '';
    }
  }

  public async scanToPdf(): Promise<void> {
    if (!this.canEdit || this.isUploading) return;
    const inv = (this.invoiceNumber || '').trim().replace(/[\\/:*?"<>|]/g, '_');
    const dateStr = this.issuedOn || new Date().toISOString().substring(0, 10);
    const defaultName = ['skan', inv || 'dokument', dateStr].filter(Boolean).join('_') + '.pdf';
    const file = await openDocumentScannerModal(this.modalCtrl, defaultName);
    if (file) {
      await this.uploadAttachmentFile(file);
    }
  }

  public async uploadAttachmentFile(file: File): Promise<void> {
    if (!file || !this.canEdit) return;
    this.isUploading = true;
    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.uploadTracker.track(uploadRes.s3Key);
      this.attachments = [
        ...this.attachments,
        {
          fileId: uploadRes.id,
          fileName: file.name,
          name: file.name,
          fileSize: file.size,
          contentType: file.type || 'application/pdf',
          url: uploadRes.url,
          s3Key: uploadRes.s3Key,
          uploadedAt: new Date().toISOString()
        }
      ];
      this.attachmentsUpdated.emit([...this.attachments]);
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

  public removeAttachment(index: number): void {
    const [removed] = this.attachments.splice(index, 1);
    this.uploadTracker.release(removed?.s3Key);
    this.attachments = [...this.attachments];
    this.attachmentsUpdated.emit([...this.attachments]);
  }

  public get activeOcrFieldLabel(): string {
    if (!this.activeOcrFieldKey) return '';
    return this.translate.instant(OCR_FIELD_META[this.activeOcrFieldKey].labelKey);
  }

  public get activeOcrFieldKind(): OcrTargetFieldKind | null {
    if (!this.activeOcrFieldKey) return null;
    return OCR_FIELD_META[this.activeOcrFieldKey].kind;
  }

  public onFormFocusIn(event: FocusEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const fieldEl = target.closest?.('[data-ocr-field]') as HTMLInputElement | HTMLTextAreaElement | null;
    if (!fieldEl) return;
    const key = fieldEl.getAttribute('data-ocr-field') as OcrFieldKey | null;
    if (!key || !(key in OCR_FIELD_META)) return;
    const rawIdx = fieldEl.getAttribute('data-ocr-index');
    const parsedIdx = rawIdx !== null && rawIdx !== '' ? Number(rawIdx) : null;
    this.activeOcrFieldKey = key;
    this.activeOcrFieldIndex = parsedIdx !== null && Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : null;
    this.lastFocusedOcrEl = fieldEl;
  }

  public onFormFocusOut(event: FocusEvent): void {
    const nextTarget = event.relatedTarget as HTMLElement | null;
    if (nextTarget?.closest?.('[data-ocr-field]')) {
      return;
    }
    this.activeOcrFieldKey = null;
    this.activeOcrFieldIndex = null;
    this.lastFocusedOcrEl = null;
  }

  public onFormKeyDown(event: KeyboardEvent): void {
    this.ocrUndo.handleKeydown(event);
  }

  public markAttachmentOcrCached(s3Key: string, ocrS3Key: string): void {
    if (!s3Key || !ocrS3Key) return;
    const att = this.attachments.find((a) => a?.s3Key === s3Key);
    if (att) {
      att.ocrS3Key = ocrS3Key;
    }
  }

  public async applyOcrAutoFill(tokens: DocumentOcrToken[]): Promise<void> {
    if (!this.canEdit || !tokens?.length) return;

    const parsed = extractDocumentDraftFromOcrTokens(tokens, {
      ownNips: this.inboxQueueService.getOwnNips(),
      fallbackYear: this.effectiveYear,
      defaultEntity: this.inboxQueueService.getDefaultEntityPolicy()
    });
    const draft = parsed.draftFields || {};

    const todayIso = new Date().toISOString().substring(0, 10);
    const hasExistingCoreData =
      !this.isNew ||
      Boolean(
        this.invoiceNumber.trim() ||
          this.ksefNumber.trim() ||
          (this.docType === 'COST' ? this.issuedBy.trim() : this.issuedTo.trim()) ||
          !this.isGrossAmountMissing
      );

    const isSupportedCurrency = (curr: string): boolean =>
      curr === 'PLN' ||
      curr === 'EUR' ||
      (NBP_TABLE_A_OTHER_CURRENCIES as readonly string[]).includes(curr);

    const parsedDocType: AccountingDocumentType | undefined =
      draft.documentType === 'REVENUE' ? 'REVENUE' : draft.documentType === 'COST' ? 'COST' : undefined;
    const parsedInvoiceNum = (draft.invoiceNumber || '').trim() || undefined;
    const parsedKsefNum = (draft.ksefNumber || '').trim() || undefined;
    const parsedIssuedBy = (draft.issuedBy || '').trim() || undefined;
    const parsedIssuedByTaxId = (draft.issuedByTaxId || '').trim() || undefined;
    const parsedIssuedTo = (draft.issuedTo || '').trim() || undefined;
    const parsedIssuedToTaxId = (draft.issuedToTaxId || '').trim() || undefined;
    const parsedIssuedOn = /^\d{4}-\d{2}-\d{2}/.test(draft.issuedOn || '')
      ? String(draft.issuedOn).substring(0, 10)
      : undefined;
    const parsedSaleDate = /^\d{4}-\d{2}-\d{2}/.test(draft.saleDate || '')
      ? String(draft.saleDate).substring(0, 10)
      : undefined;
    const parsedPaymentDeadline = /^\d{4}-\d{2}-\d{2}/.test(draft.paymentDeadline || '')
      ? String(draft.paymentDeadline).substring(0, 10)
      : undefined;
    const rawDraftCurr = String(draft.currency || '').trim().toUpperCase();
    const parsedCurrency = rawDraftCurr && isSupportedCurrency(rawDraftCurr) ? rawDraftCurr : undefined;
    const parsedGross =
      draft.grossAmount !== undefined && Number.isFinite(Number(draft.grossAmount))
        ? Math.round(Number(draft.grossAmount) * 100) / 100
        : undefined;
    const parsedVat =
      draft.vatAmount !== undefined && Number.isFinite(Number(draft.vatAmount))
        ? Math.round(Number(draft.vatAmount) * 100) / 100
        : parsedGross !== undefined && draft.netAmount !== undefined && Number.isFinite(Number(draft.netAmount))
        ? Math.max(0, Math.round((parsedGross - Number(draft.netAmount)) * 100) / 100)
        : undefined;
    const parsedNotes = (draft.notes || '').trim() || undefined;

    const isProtectedSide = (
      side: 'issuedBy' | 'issuedTo',
      effectiveType: AccountingDocumentType
    ): boolean => {
      if (!this.isOwnEntityProtected) return false;
      return (effectiveType === 'COST' && side === 'issuedTo') || (effectiveType === 'REVENUE' && side === 'issuedBy');
    };

    const normText = (v: string | undefined): string => (v || '').trim().replace(/\s+/g, ' ').toUpperCase();
    const normNip = (v: string | undefined): string => extractOcrTaxId(v || '') || normText(v);

    type FieldEval = {
      key: string;
      label: string;
      status: 'empty' | 'conflict' | 'same';
      apply: () => void;
    };

    const evalFields = (targetDocType: AccountingDocumentType): FieldEval[] => {
      const items: FieldEval[] = [];

      if (parsedDocType) {
        const same = parsedDocType === this.docType;
        items.push({
          key: 'documentType',
          label: this.translate.instant('COMMON.TYPE'),
          status: same ? 'same' : !hasExistingCoreData ? 'empty' : 'conflict',
          apply: () => {
            if (this.docType !== parsedDocType) {
              this.docType = parsedDocType;
              this.onDocTypeChange(parsedDocType);
            }
          }
        });
      }

      if (parsedInvoiceNum) {
        const cur = this.invoiceNumber.trim();
        items.push({
          key: 'invoiceNumber',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_INVOICE_NUM'),
          status: !cur ? 'empty' : normText(cur) === normText(parsedInvoiceNum) ? 'same' : 'conflict',
          apply: () => {
            this.invoiceNumber = parsedInvoiceNum;
          }
        });
      }

      if (parsedKsefNum) {
        const cur = this.ksefNumber.trim();
        items.push({
          key: 'ksefNumber',
          label: this.translate.instant('COMMON.KSEF_NUMBER'),
          status: !cur ? 'empty' : normText(cur) === normText(parsedKsefNum) ? 'same' : 'conflict',
          apply: () => {
            this.ksefNumber = parsedKsefNum;
          }
        });
      }

      if (parsedIssuedBy && !isProtectedSide('issuedBy', targetDocType)) {
        const cur = this.issuedBy.trim();
        items.push({
          key: 'issuedBy',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_ISSUED_BY'),
          status: !cur ? 'empty' : normText(cur) === normText(parsedIssuedBy) ? 'same' : 'conflict',
          apply: () => {
            this.issuedBy = parsedIssuedBy;
          }
        });
      }

      if (parsedIssuedByTaxId && !isProtectedSide('issuedBy', targetDocType)) {
        const cur = this.issuedByTaxId.trim();
        items.push({
          key: 'issuedByTaxId',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_ISSUED_BY_NIP'),
          status: !cur ? 'empty' : normNip(cur) === normNip(parsedIssuedByTaxId) ? 'same' : 'conflict',
          apply: () => {
            this.issuedByTaxId = parsedIssuedByTaxId;
          }
        });
      }

      if (parsedIssuedTo && !isProtectedSide('issuedTo', targetDocType)) {
        const cur = this.issuedTo.trim();
        items.push({
          key: 'issuedTo',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_ISSUED_TO'),
          status: !cur ? 'empty' : normText(cur) === normText(parsedIssuedTo) ? 'same' : 'conflict',
          apply: () => {
            this.issuedTo = parsedIssuedTo;
          }
        });
      }

      if (parsedIssuedToTaxId && !isProtectedSide('issuedTo', targetDocType)) {
        const cur = this.issuedToTaxId.trim();
        items.push({
          key: 'issuedToTaxId',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_ISSUED_TO_NIP'),
          status: !cur ? 'empty' : normNip(cur) === normNip(parsedIssuedToTaxId) ? 'same' : 'conflict',
          apply: () => {
            this.issuedToTaxId = parsedIssuedToTaxId;
          }
        });
      }

      if (parsedIssuedOn) {
        const cur = this.issuedOn.trim();
        const isDefaultToday = this.isNew && !hasExistingCoreData && cur === todayIso;
        items.push({
          key: 'issuedOn',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_ISSUE_DATE'),
          status: !cur || isDefaultToday ? 'empty' : cur === parsedIssuedOn ? 'same' : 'conflict',
          apply: () => {
            this.issuedOn = parsedIssuedOn;
          }
        });
      }

      if (parsedSaleDate) {
        const cur = this.saleDate.trim();
        items.push({
          key: 'saleDate',
          label: this.translate.instant('COMMON.SALE_DATE'),
          status: !cur ? 'empty' : cur === parsedSaleDate ? 'same' : 'conflict',
          apply: () => {
            this.saleDate = parsedSaleDate;
          }
        });
      }

      if (parsedPaymentDeadline) {
        const cur = this.paymentDeadline.trim();
        items.push({
          key: 'paymentDeadline',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_DUE_DATE'),
          status: !cur ? 'empty' : cur === parsedPaymentDeadline ? 'same' : 'conflict',
          apply: () => {
            this.paymentDeadline = parsedPaymentDeadline;
          }
        });
      }

      if (parsedCurrency) {
        const curCurr = (this.selectedCurrency || 'PLN').toUpperCase();
        const same = curCurr === parsedCurrency;
        const isEmptyDefaultCurr = this.isGrossAmountMissing && curCurr === 'PLN';
        items.push({
          key: 'currency',
          label: this.translate.instant('COMMON.CURRENCY'),
          status: same ? 'same' : isEmptyDefaultCurr ? 'empty' : 'conflict',
          apply: () => {
            if ((this.selectedCurrency || 'PLN').toUpperCase() !== parsedCurrency) {
              this.onCurrencyChange(parsedCurrency);
            }
          }
        });
      }

      if (parsedGross !== undefined) {
        const same =
          !this.isGrossAmountMissing && Math.abs(Number(this.displayGrossAmount) - parsedGross) <= 0.005;
        items.push({
          key: 'grossAmount',
          label: this.translate.instant('COMMON.GROSS'),
          status: this.isGrossAmountMissing ? 'empty' : same ? 'same' : 'conflict',
          apply: () => {
            this.displayGrossAmount = parsedGross;
          }
        });
      }

      if (parsedVat !== undefined) {
        const curVat = Number(this.displayVatAmount) || 0;
        const same = !this.isGrossAmountMissing && Math.abs(curVat - parsedVat) <= 0.005;
        items.push({
          key: 'vatAmount',
          label: this.translate.instant('FINANCES.DOCUMENTS.COL_VAT'),
          status: this.isGrossAmountMissing ? 'empty' : same ? 'same' : 'conflict',
          apply: () => {
            this.displayVatAmount = parsedVat;
          }
        });
      }

      if (parsedNotes) {
        const cur = this.notes.trim();
        items.push({
          key: 'notes',
          label: this.translate.instant('FINANCES.DOCUMENTS.FIELD_DETAILS'),
          status: !cur ? 'empty' : normText(cur) === normText(parsedNotes) ? 'same' : 'conflict',
          apply: () => {
            this.notes = parsedNotes;
          }
        });
      }

      return items;
    };

    const initialEffectiveDocType = parsedDocType && !hasExistingCoreData ? parsedDocType : this.docType;
    const initialEval = evalFields(initialEffectiveDocType);
    const emptyItems = initialEval.filter((i) => i.status === 'empty');
    const conflictItems = initialEval.filter((i) => i.status === 'conflict');

    if (emptyItems.length === 0 && conflictItems.length === 0) {
      const msgKey =
        initialEval.length > 0
          ? 'FINANCES.DOCUMENTS.OCR_AUTO_FILL_NO_NEW_FIELDS'
          : 'FINANCES.DOCUMENTS.OCR_AUTO_FILL_NOTHING_FOUND';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(msgKey),
        duration: 2400,
        color: 'medium'
      });
      await toast.present();
      return;
    }

    let mode: 'EMPTY_ONLY' | 'OVERWRITE' = 'EMPTY_ONLY';
    if (conflictItems.length > 0) {
      const conflictNames = conflictItems.map((c) => c.label).join(', ');
      const buttons: any[] = [
        {
          text: this.translate.instant('COMMON.CANCEL'),
          role: 'cancel'
        }
      ];
      if (emptyItems.length > 0) {
        buttons.push({
          text: this.translate.instant('FINANCES.DOCUMENTS.OCR_AUTO_FILL_EMPTY_ONLY_BTN'),
          role: 'empty_only'
        });
      }
      buttons.push({
        text: this.translate.instant('FINANCES.DOCUMENTS.OCR_AUTO_FILL_OVERWRITE_BTN'),
        role: 'overwrite'
      });

      const alert = await this.alertCtrl.create({
        header: this.translate.instant('FINANCES.DOCUMENTS.OCR_AUTO_FILL_CONFLICT_TITLE'),
        message: this.translate.instant('FINANCES.DOCUMENTS.OCR_AUTO_FILL_CONFLICT_MSG', {
          fields: conflictNames
        }),
        buttons
      });
      await alert.present();
      const { role } = await alert.onDidDismiss();
      if (role === 'overwrite') {
        mode = 'OVERWRITE';
      } else if (role === 'empty_only') {
        mode = 'EMPTY_ONLY';
      } else {
        return;
      }
    }

    // Re-evaluate with the effective docType that will apply under the chosen mode
    const effectiveDocType =
      mode === 'OVERWRITE' && parsedDocType
        ? parsedDocType
        : mode === 'EMPTY_ONLY' && parsedDocType && !hasExistingCoreData
        ? parsedDocType
        : this.docType;

    const finalEval = evalFields(effectiveDocType);
    const toApply = finalEval.filter((i) =>
      mode === 'OVERWRITE' ? i.status === 'empty' || i.status === 'conflict' : i.status === 'empty'
    );

    let datesChanged = false;
    let currencyChanged = false;
    let appliedCount = 0;

    for (const item of toApply) {
      if (item.key === 'issuedOn' || item.key === 'saleDate') datesChanged = true;
      if (item.key === 'currency') currencyChanged = true;
      item.apply();
      appliedCount++;
    }

    this.applyDefaultEntityForDocType(this.docType, { overwriteProtectedOwnSide: true });
    this.syncAmountsFromDisplay();
    if (datesChanged) {
      this.onIssuedOnChanged();
    } else if (!currencyChanged) {
      this.recomputeLiveDuplicateMatch();
    }

    if (this.inboxItem) {
      this.inboxItem.fieldConfidence = parsed.fieldConfidence;
      const maxPage = tokens.reduce((max, t) => Math.max(max, Number(t.page) || 1), 1);
      this.inboxItem.ocrSummary = {
        pageCount: this.inboxItem.ocrSummary?.pageCount || maxPage,
        ...(this.inboxItem.ocrSummary || {}),
        processedAt: new Date().toISOString(),
        warnings: parsed.warnings
      };
    }

    const toast = await this.toastCtrl.create({
      message: this.translate.instant('FINANCES.DOCUMENTS.OCR_AUTO_FILL_SUCCESS', { count: appliedCount }),
      duration: 2400,
      color: 'success'
    });
    await toast.present();
  }

  public async applyOcrClickedText(rawText: string, append: boolean = false): Promise<void> {
    if (!this.canEdit || !this.activeOcrFieldKey) {
      await copyOcrTextToClipboard(rawText, this.toastCtrl, this.translate);
      return;
    }
    const key = this.activeOcrFieldKey;
    const rowIdx = this.activeOcrFieldIndex;
    const targetEl = this.lastFocusedOcrEl;
    const fieldId = buildOcrFieldId(key, rowIdx);

    if (this.isOwnEntityProtected) {
      const isProtectedOwnField =
        (this.docType === 'COST' && (key === 'issuedTo' || key === 'issuedToTaxId')) ||
        (this.docType === 'REVENUE' && (key === 'issuedBy' || key === 'issuedByTaxId'));
      if (isProtectedOwnField) return;
    }

    const meta = OCR_FIELD_META[key];
    if (meta.kind === 'date') {
      const iso = extractOcrIsoDate(rawText);
      if (!iso) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_DATE', { text: rawText }),
          duration: 2400,
          color: 'warning'
        });
        await toast.present();
        return;
      }
      if (key === 'issuedOn' || key === 'saleDate' || key === 'paymentDeadline') {
        const prevVal = this[key];
        this[key] = iso;
        if (key === 'issuedOn' || key === 'saleDate') {
          this.onFxDateChange();
        }
        if (!areOcrFieldValuesEqual(prevVal, iso)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], iso),
            undo: () => {
              this[key] = prevVal;
              if (key === 'issuedOn' || key === 'saleDate') {
                this.onFxDateChange();
              }
              this.recomputeLiveDuplicateMatch();
            }
          });
        }
      }
    } else if (meta.kind === 'amount') {
      const amt = extractOcrAmount(rawText);
      if (amt === null) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.DOCUMENTS.OCR_UNABLE_PARSE_AMOUNT', { text: rawText }),
          duration: 2400,
          color: 'warning'
        });
        await toast.present();
        return;
      }
      if (key === 'displayGrossAmount') {
        const prevVal = this.displayGrossAmount;
        this.displayGrossAmount = amt;
        this.onGrossAmountChange();
        if (!areOcrFieldValuesEqual(prevVal, amt)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this.displayGrossAmount, amt),
            undo: () => {
              this.displayGrossAmount = prevVal;
              this.onGrossAmountChange();
            }
          });
        }
      } else if (key === 'displayVatAmount') {
        const prevVal = this.displayVatAmount;
        this.displayVatAmount = amt;
        this.onVatAmountChange();
        if (!areOcrFieldValuesEqual(prevVal, amt)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this.displayVatAmount, amt),
            undo: () => {
              this.displayVatAmount = prevVal;
              this.onVatAmountChange();
              this.recomputeLiveDuplicateMatch();
            }
          });
        }
      } else if (key === 'exchangeRate') {
        const prevRate = this.exchangeRate;
        const prevManual = this.manualExchangeRate;
        this.onExchangeRateChange(amt);
        const appliedRate = this.exchangeRate;
        if (!areOcrFieldValuesEqual(prevRate, appliedRate)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this.exchangeRate, appliedRate),
            undo: () => {
              this.exchangeRate = prevRate;
              this.manualExchangeRate = prevManual;
              this.syncAmountsFromDisplay();
              this.recomputeLiveDuplicateMatch();
            }
          });
        }
      } else if (key === 'newChargeAmount') {
        const prevVal = this.newChargeAmount;
        this.newChargeAmount = amt;
        if (!areOcrFieldValuesEqual(prevVal, amt)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this.newChargeAmount, amt),
            undo: () => {
              this.newChargeAmount = prevVal;
            }
          });
        }
      } else if (key === 'chargeAmount' && rowIdx !== null && this.settlementCharges[rowIdx]) {
        const row = this.settlementCharges[rowIdx];
        const prevVal = row.amount;
        const prevKind = row.kind;
        row.amount = amt;
        row.kind = amt < 0 ? 'DEDUCTION' : 'CHARGE';
        this.onSettlementChargeAmountChange();
        if (!areOcrFieldValuesEqual(prevVal, amt)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () =>
              this.settlementCharges[rowIdx] === row && areOcrFieldValuesEqual(row.amount, amt),
            undo: () => {
              if (this.settlementCharges[rowIdx] !== row) return;
              row.amount = prevVal;
              row.kind = prevKind;
              this.onSettlementChargeAmountChange();
              this.recomputeLiveDuplicateMatch();
            }
          });
        }
      }
    } else if (meta.kind === 'nip') {
      const nip = extractOcrTaxId(rawText);
      if (!nip) return;
      if (key === 'issuedByTaxId' || key === 'issuedToTaxId') {
        const prevVal = this[key];
        this[key] = nip;
        if (!areOcrFieldValuesEqual(prevVal, nip)) {
          this.ocrUndo.push({
            fieldId,
            targetEl,
            isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], nip),
            undo: () => {
              this[key] = prevVal;
              this.recomputeLiveDuplicateMatch();
            }
          });
        }
      }
    } else if (key === 'newChargeReason') {
      const prevVal = this.newChargeReason;
      const nextVal = mergeOcrTextValue(prevVal, rawText, append);
      this.newChargeReason = nextVal;
      if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
        this.ocrUndo.push({
          fieldId,
          targetEl,
          isCurrentValueApplied: () => areOcrFieldValuesEqual(this.newChargeReason, nextVal),
          undo: () => {
            this.newChargeReason = prevVal;
          }
        });
      }
    } else if (key === 'chargeReason' && rowIdx !== null && this.settlementCharges[rowIdx]) {
      const row = this.settlementCharges[rowIdx];
      const prevVal = row.reason || '';
      const nextVal = mergeOcrTextValue(prevVal, rawText, append);
      row.reason = nextVal;
      if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
        this.ocrUndo.push({
          fieldId,
          targetEl,
          isCurrentValueApplied: () =>
            this.settlementCharges[rowIdx] === row && areOcrFieldValuesEqual(row.reason || '', nextVal),
          undo: () => {
            if (this.settlementCharges[rowIdx] !== row) return;
            row.reason = prevVal;
          }
        });
      }
    } else if (
      key === 'invoiceNumber' ||
      key === 'ksefNumber' ||
      key === 'issuedBy' ||
      key === 'issuedTo' ||
      key === 'notes' ||
      key === 'workingNotes'
    ) {
      const prevVal = this[key];
      const nextVal = mergeOcrTextValue(prevVal, rawText, append);
      this[key] = nextVal;
      if (!areOcrFieldValuesEqual(prevVal, nextVal)) {
        this.ocrUndo.push({
          fieldId,
          targetEl,
          isCurrentValueApplied: () => areOcrFieldValuesEqual(this[key], nextVal),
          undo: () => {
            this[key] = prevVal;
            this.recomputeLiveDuplicateMatch();
          }
        });
      }
    }

    this.lastFocusedOcrEl?.focus();
    this.recomputeLiveDuplicateMatch();
  }

  // Submit
  public async save(): Promise<void> {
    await this.saveAndReturn();
  }

  public async saveAndReturn(): Promise<DocumentRecord | null> {
    if (this.isSaving) return null;
    this.submitAttempted = true;

    const missingErrors: string[] = [];
    if (this.isInvoiceNumberInvalid) {
      missingErrors.push(this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_DOC_NUM'));
    }
    if (this.isIssuedOnInvalid) {
      missingErrors.push(this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_ISSUE_DATE'));
    }
    if (this.isGrossAmountMissing) {
      missingErrors.push(this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_GROSS_REQUIRED'));
    }
    if (missingErrors.length > 0) {
      const toast = await this.toastCtrl.create({
        message: missingErrors.join(' • '),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return null;
    }

    if (!Number.isFinite(Number(this.grossAmount)) || !Number.isFinite(Number(this.vatAmount))) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_AMOUNT'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return null;
    }

    if (!this.isFullySettledByCompensation && this.docType !== 'REVENUE' && this.paymentOrigin === 'ADVANCE') {
      if (!this.linkedAdvanceId) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_ADVANCE_REQUIRED'),
          duration: 3000,
          color: 'warning'
        });
        await toast.present();
        return null;
      }
      if (!(Number(this.linkedAdvanceAmount) > 0.005)) {
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_ADVANCE_AMOUNT_REQUIRED'),
          duration: 3000,
          color: 'warning'
        });
        await toast.present();
        return null;
      }
    }

    if (!this.isFullySettledByCompensation && this.docType !== 'REVENUE' && this.paymentOrigin === 'DELEGATION' && !this.linkedDelegationId) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.DOCUMENTS.VALIDATION_DELEGATION_REQUIRED'),
        duration: 3000,
        color: 'warning'
      });
      await toast.present();
      return null;
    }

    if (this.inboxItem && this.isEffectiveYearClosed) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.INBOX.CLOSED_YEAR_WARNING', { year: this.effectiveYear }),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return null;
    }

    const docData: any = !this.inboxItem && this.document ? { ...this.document } : {};
    if (this.inboxItem) {
      delete docData.id;
    }
    docData.year = this.effectiveYear;
    docData.documentType = this.docType;
    docData.invoiceNumber = this.invoiceNumber.trim();
    docData.ksefNumber = this.ksefNumber.trim() || undefined;
    docData.issuedBy = this.issuedBy.trim();
    docData.issuedByTaxId = this.issuedByTaxId.trim();
    docData.issuedTo = this.issuedTo.trim();
    docData.issuedToTaxId = this.issuedToTaxId.trim();
    docData.issuedOn = this.issuedOn;
    docData.saleDate = this.saleDate || this.issuedOn;
    docData.paymentDeadline = this.paymentDeadline || undefined;
    docData.currency = this.currency;
    docData.originalCurrency = this.originalCurrency || '';
    if (this.originalCurrency) {
      docData.originalGrossAmount = Number(this.displayGrossAmount) || 0;
      docData.originalVatAmount = Number(this.displayVatAmount) || 0;
      docData.originalNetAmount = Number(this.displayNetAmount) || 0;
    } else {
      docData.originalGrossAmount = undefined;
      docData.originalVatAmount = undefined;
      docData.originalNetAmount = undefined;
    }
    docData.exchangeRate = this.selectedCurrency !== 'PLN' ? this.exchangeRate : undefined;
    docData.exchangeDate = this.selectedCurrency !== 'PLN' ? this.exchangeDate : undefined;
    docData.manualExchangeRate = this.manualExchangeRate;

    docData.grossAmount = Number(this.grossAmount) || 0;
    docData.netAmount = Number(this.netAmount) || 0;
    docData.vatAmount = Number(this.vatAmount) || 0;
    const extraDisplay = this.additionalChargesAmount;
    const fxMult = this.originalCurrency && Number(this.exchangeRate) > 0 ? Number(this.exchangeRate) : 1;
    docData.settlementCharges = this.settlementCharges
      .filter((sc) => Math.abs(Number(sc.amount) || 0) > 0.005)
      .map((sc) => {
        const signedAmt = Math.round((Number(sc.amount) || 0) * fxMult * 100) / 100;
        return {
          ...sc,
          kind: signedAmt < 0 ? 'DEDUCTION' : 'CHARGE',
          amount: signedAmt
        };
      });
    docData.additionalChargesAmount = Math.round(extraDisplay * fxMult * 100) / 100;
    docData.invoiceSubtotalGrossAmount =
      docData.additionalChargesAmount !== 0
        ? Math.round((docData.grossAmount - docData.additionalChargesAmount) * 100) / 100
        : undefined;
    docData.isVatDeductible = this.docType === 'REVENUE' ? true : this.isVatDeductible;
    if (this.ksefInvoiceType) {
      docData.ksefInvoiceType = this.ksefInvoiceType;
    }
    docData.ksefCorrectedInvoiceNumbers = this.ksefCorrectedInvoiceNumbers;
    docData.ksefCorrectedKsefNumbers = this.ksefCorrectedKsefNumbers;
    docData.documentRelations = this.documentRelations;
    docData.linkedCompensations = this.linkedCompensations;

    let effectiveOrigin: DocumentPaymentOrigin = this.docType === 'REVENUE' ? 'TRANSACTIONS' : this.paymentOrigin;
    if (this.isFullySettledByCompensation) {
      effectiveOrigin = 'TRANSACTIONS';
    }
    docData.paymentOrigin = effectiveOrigin;
    const mappedLinkedTransactions = this.linkedTransactions.map((lt) => ({
      txId: lt.txId,
      date: lt.date,
      counterparty: lt.counterparty,
      transferTitle: lt.transferTitle,
      ...(lt.txDirection ? { txDirection: lt.txDirection } : {}),
      amount: Number(lt.amount) || 0
    }));
    if (effectiveOrigin === 'ADVANCE') {
      docData.advanceId = this.linkedAdvanceId;
      docData.linkedAdvanceId = this.linkedAdvanceId;
      docData.linkedAdvanceAmount = Math.round((Number(this.linkedAdvanceAmount) || 0) * 100) / 100;
      docData.delegationId = undefined;
      docData.linkedDelegationId = undefined;
      docData.linkedTransactions = mappedLinkedTransactions;
      docData.paidAmount = this.totalPaidAmount;
      const calcSt = this.calculatedStatus;
      docData.isPaid = calcSt === 'PAID';
      docData.status = docData.isPaid ? 'PAID' : calcSt;
    } else if (effectiveOrigin === 'DELEGATION') {
      const remAfterComp = Math.max(0, Math.round((docData.grossAmount - this.totalCompensatedAmount) * 100) / 100);
      docData.delegationId = this.linkedDelegationId;
      docData.linkedDelegationId = this.linkedDelegationId;
      docData.advanceId = undefined;
      docData.linkedAdvanceId = undefined;
      docData.linkedAdvanceAmount = undefined;
      docData.linkedTransactions = [];
      docData.paidAmount = Math.round((remAfterComp + this.totalCompensatedAmount) * 100) / 100;
      docData.isPaid = Math.abs(docData.grossAmount) > 0;
      docData.status = docData.isPaid ? 'PAID' : 'UNPAID';
    } else {
      docData.advanceId = undefined;
      docData.linkedAdvanceId = undefined;
      docData.linkedAdvanceAmount = undefined;
      docData.delegationId = undefined;
      docData.linkedDelegationId = undefined;
      docData.linkedTransactions = mappedLinkedTransactions;
      docData.paidAmount = this.totalPaidAmount;
      const calcSt = this.calculatedStatus;
      docData.isPaid = calcSt === 'PAID';
      docData.status = docData.isPaid ? 'PAID' : calcSt;
    }

    docData.codeAllocations = this.codeAllocations
      .filter((a) => !!a.code)
      .map((a) => {
        let gross: number;
        let net: number;
        if (this.effectiveUseGrossForBudget) {
          gross = Math.round((Number(a.allocatedGrossAmount) || 0) * 100) / 100;
          net =
            Math.abs(docData.grossAmount) > 0.005
              ? Math.round((gross / docData.grossAmount) * docData.netAmount * 100) / 100
              : gross;
        } else {
          net = Math.round((Number(a.allocatedNetAmount) || 0) * 100) / 100;
          gross =
            Math.abs(docData.netAmount) > 0.005
              ? Math.round((net / docData.netAmount) * docData.grossAmount * 100) / 100
              : net;
        }
        const vat = Math.round((gross - net) * 100) / 100;
        return {
          id: a.id || `alloc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          code: a.code,
          linkedCode: a.code,
          linkedCodeType: 'BUDGET_LINE',
          amount: gross,
          allocatedGrossAmount: gross,
          allocatedNetAmount: net,
          allocatedVatAmount: vat,
          description: a.description
        };
      });

    docData.grantAllocations = this.docType === 'REVENUE' ? [] : this.grantAllocations;
    docData.grantEurExchangeRate = this.docType !== 'REVENUE' ? this.grantEurExchangeRate : undefined;
    docData.grantEurExchangeDate = this.docType !== 'REVENUE' ? this.grantEurExchangeDate : undefined;
    docData.manualGrantEurExchangeRate = this.docType !== 'REVENUE' ? this.manualGrantEurExchangeRate : false;

    docData.notes = this.notes.trim();
    docData.workingNotes = this.workingNotes.trim();
    docData.attachments = this.attachments;

    this.isSaving = true;
    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('FINANCES.DOCUMENTS.SAVING')
    });
    await loading.present();

    try {
      const record = new DocumentRecord(docData);
      const saved = await this.financesService.saveDocument(record);
      this.uploadTracker.markSaved((saved.attachments || this.attachments).map((a: any) => a?.s3Key));
      await loading.dismiss();

      if (this.embeddedMode) {
        if (!this.inboxItem) {
          this.document = saved;
          this.isNew = false;
        }
        this.submitAttempted = false;
        this.initialSnapshot = this.buildDirtySnapshot();
        this.hasExternalChanges = false;
        this.savedDocument.emit(saved);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('FINANCES.DOCUMENTS.SAVE_SUCCESS'),
          duration: 2000,
          color: 'success'
        });
        await toast.present();
        return saved;
      }

      this.modalCtrl.dismiss({ savedDocument: saved, role: 'saved' });
      return saved;
    } catch (err: any) {
      await loading.dismiss();
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return null;
    } finally {
      this.isSaving = false;
    }
  }

  public async onInboxBackClick(): Promise<void> {
    if (this.embeddedMode) {
      this.backToInboxListRequested.emit();
      return;
    }
    const canLeave = await confirmInboxDrawerContinue(this.alertCtrl, this.translate, this);
    if (!canLeave) return;
    await this.modalCtrl.dismiss({ inboxAction: 'BACK' }, 'inboxAction');
  }

  public async onInboxNavigateClick(dir: 'PREV' | 'NEXT'): Promise<void> {
    if (this.embeddedMode) {
      this.navigateInbox.emit(dir);
      return;
    }
    const canLeave = await confirmInboxDrawerContinue(this.alertCtrl, this.translate, this);
    if (!canLeave) return;
    await this.modalCtrl.dismiss({ inboxAction: dir }, 'inboxAction');
  }

  public onInboxRemoveClick(): void {
    if (this.embeddedMode) {
      this.removeInboxItemRequested.emit();
      return;
    }
    void this.modalCtrl.dismiss({ inboxAction: 'REMOVE' }, 'inboxAction');
  }

  public async dismiss(): Promise<void> {
    if (this.embeddedMode) {
      this.uploadTracker.cleanupAll();
      this.closedPanel.emit(this.hasExternalChanges ? { externalChanges: true } : {});
      return;
    }
    if (this.inboxItem) {
      const canLeave = await confirmInboxDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canLeave) return;
    }
    this.uploadTracker.cleanupAll();
    await this.modalCtrl.dismiss(
      this.hasExternalChanges ? { externalChanges: true } : null,
      'cancel'
    );
  }
}
