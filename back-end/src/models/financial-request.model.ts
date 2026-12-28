import { Resource } from 'idea-toolbox';
import { UsersOriginDisplayOptions } from './configurations.model';
import { getUserOrigin } from './user.model';

export type FinancialRequestType =
  | 'INVOICE_TO_PAY'
  | 'INVOICE_REIMBURSEMENT'
  | 'ADVANCE_PAYMENT'
  | 'DELEGATION_SETTLEMENT';

export type RequestStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'IN_REVIEW'
  | 'CHANGES_REQUESTED'
  | 'APPROVED'
  | 'PAID'
  | 'REJECTED';

export type FinancialRequestStatus = RequestStatus;

export type Currency = 'PLN' | 'EUR';

export interface AttachmentFile {
  fileId: string;
  fileName: string;
  fileSize: number;
  contentType: string;
  s3Key: string;
  url?: string;
  uploadedAt: string;
}

export interface InvoiceDocumentItem {
  id: string;
  invoiceNumber: string;
  ksefNumber?: string;
  issuedBy: string;
  issuedOn: string;
  paymentDeadline?: string;
  paidOn?: string;
  payoutPaidOn?: string;
  bankAccountDetails?: string;
  currency: Currency;
  grossAmount: number;
  vatAmount: number;
  explanation?: string;
  attachment?: AttachmentFile;
  proofOfPaymentAttachment?: AttachmentFile;
  proofOfPaymentAttachments?: AttachmentFile[];
  
  hasDifferentSaleDate?: boolean;
  saleDate?: string;
  originalCurrency?: string;
  originalAmount?: number;
  originalVatAmount?: number;
  exchangeRate?: number;
  exchangeDate?: string;
}

export interface StatusHistoryEntry {
  status: RequestStatus;
  timestamp: string;
  updatedBy: string;
  comment?: string;
}

export class FinancialRequest extends Resource {
  requestId: string; // e.g. "1/2026" or "draft_uuid"
  year: number;
  sequenceNumber?: number;

  userId: string;
  userNickname: string;
  userPreferredUsername: string;
  userDisplayName: string;
  userEmail: string;
  /** Preferred notification email resolved dynamically from user profile (never persisted). */
  userNotificationEmail?: string;
  userAvatarURL?: string;
  section: string;
  country: string;
  extendedRoles: string[];
  /** Language selected by the requester when submitting the request ('pl' | 'en') */
  preferredLanguage?: 'pl' | 'en';
  /** Subject locked on the first threaded email so subsequent statuses stay in the same thread */
  threadEmailSubject?: string;

  /** Whether this request was submitted by an external guest without an ESN Account */
  isGuest?: boolean;
  /** Invitation ID / token that authorized the guest submission */
  guestInvitationId?: string;
  /** Purpose / event attached to the guest invitation */
  guestPurpose?: string;

  position: string;
  positionPresetId?: string;
  sourceOfFunding: string;
  sourceOfFundingPresetId?: string;
  requestType: FinancialRequestType;
  status: RequestStatus;

  currency: Currency;
  totalGrossAmount: number;
  totalVatAmount: number;

  // Type A & B
  documents: InvoiceDocumentItem[];

  // Type C: Advance payment
  requestedAmountPLN?: number;
  explanationAndBudget?: string;
  expectedFirstExpenseDate?: string;
  expectedLastExpenseDate?: string;
  advanceAttachments?: AttachmentFile[];

  // Reviewer correction (supported for all request types)
  corrected?: boolean;
  correctedAmount?: number;
  correctedAmountEUR?: number;
  correctionNote?: string;
  correctedAt?: string;

  // Type D: Delegation
  delegationTotalAmount?: number;
  delegationFormAttachment?: AttachmentFile;
  ticketAttachments?: AttachmentFile[];
  otherReceipts?: AttachmentFile[];

  generalExplanation?: string;
  paymentConfirmationAttachment?: AttachmentFile;
  paymentConfirmationAttachments?: AttachmentFile[];

  // Payout Bank Details (PLN / Primary)
  accountHolderName: string;
  accountHolderAddress: string;
  iban: string;
  swiftBic?: string;

  // Payout Bank Details (EUR - used for mixed currency or EUR payout)
  accountHolderNameEUR?: string;
  accountHolderAddressEUR?: string;
  ibanEUR?: string;
  swiftBicEUR?: string;

  additionalRemarks?: string;
  adminRemarks?: string;
  statusHistory: StatusHistoryEntry[];

  submittedAt?: string;
  createdAt: string;
  updatedAt: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.requestId = this.clean(x.requestId, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.sequenceNumber = this.clean(x.sequenceNumber, Number);

    this.userId = this.clean(x.userId, String, '')?.toLowerCase();
    const rawNick = this.clean(x.userNickname, String, '')?.toLowerCase();
    const rawPref = this.clean(x.userPreferredUsername, String, '')?.toLowerCase();
    this.userNickname = rawNick || rawPref || this.userId || '';
    this.userPreferredUsername = rawPref || rawNick || this.userId || '';
    this.userDisplayName = this.clean(x.userDisplayName, String);
    this.userEmail = this.clean(x.userEmail, String);
    this.userNotificationEmail = this.clean(x.userNotificationEmail, String) || undefined;
    this.userAvatarURL = this.clean(x.userAvatarURL, String, '');
    this.section = this.clean(x.section, String);
    this.country = this.clean(x.country, String);
    this.extendedRoles = this.cleanArray(x.extendedRoles, String);
    const rawLang = this.clean(x.preferredLanguage ?? x.language, String)?.trim().toLowerCase();
    this.preferredLanguage =
      rawLang === 'pl' || rawLang?.startsWith('pl-')
        ? 'pl'
        : rawLang === 'en' || rawLang?.startsWith('en-')
        ? 'en'
        : undefined;
    this.threadEmailSubject = this.clean(x.threadEmailSubject, String)?.slice(0, 200);

    this.isGuest = this.clean(x.isGuest, Boolean, false);
    this.guestInvitationId = this.clean(x.guestInvitationId, String);
    this.guestPurpose = this.clean(x.guestPurpose, String);

    this.position = this.clean(x.position, String)?.slice(0, 150);
    this.positionPresetId = this.clean(x.positionPresetId, String)?.trim().slice(0, 100) || undefined;
    this.sourceOfFunding = this.clean(x.sourceOfFunding, String)?.slice(0, 150);
    this.sourceOfFundingPresetId = this.clean(x.sourceOfFundingPresetId, String)?.trim().slice(0, 100) || undefined;
    this.requestType = this.clean(x.requestType, String, 'INVOICE_TO_PAY');
    this.status = this.clean(x.status, String, 'DRAFT');

    this.currency = this.clean(x.currency, String, 'PLN');
    this.totalGrossAmount = Math.max(0, this.clean(x.totalGrossAmount, Number, 0));
    this.totalVatAmount = Math.max(0, this.clean(x.totalVatAmount, Number, 0));

    this.documents = Array.isArray(x.documents)
      ? x.documents.map((doc: any) => ({
          ...doc,
          invoiceNumber: typeof doc?.invoiceNumber === 'string' ? doc.invoiceNumber.slice(0, 150) : doc?.invoiceNumber,
          ksefNumber: typeof doc?.ksefNumber === 'string' ? doc.ksefNumber.slice(0, 150) : doc?.ksefNumber,
          issuedBy: typeof doc?.issuedBy === 'string' ? doc.issuedBy.slice(0, 150) : doc?.issuedBy,
          bankAccountDetails: typeof doc?.bankAccountDetails === 'string' ? doc.bankAccountDetails.slice(0, 34) : doc?.bankAccountDetails,
          explanation: typeof doc?.explanation === 'string' ? doc.explanation.slice(0, 500) : doc?.explanation,
          grossAmount: typeof doc?.grossAmount === 'number' ? Math.max(0, doc.grossAmount) : doc?.grossAmount,
          vatAmount: typeof doc?.vatAmount === 'number' ? Math.max(0, doc.vatAmount) : doc?.vatAmount,
          originalAmount: typeof doc?.originalAmount === 'number' ? Math.max(0, doc.originalAmount) : doc?.originalAmount,
          originalVatAmount: typeof doc?.originalVatAmount === 'number' ? Math.max(0, doc.originalVatAmount) : doc?.originalVatAmount
        }))
      : [];
    const rawReqPLN = this.clean(x.requestedAmountPLN, Number);
    this.requestedAmountPLN = rawReqPLN !== undefined ? Math.max(0, rawReqPLN) : undefined;
    const rawDelAmount = this.clean(x.delegationTotalAmount, Number);
    this.delegationTotalAmount = rawDelAmount !== undefined ? Math.max(0, rawDelAmount) : undefined;
    const isCorrected = this.clean(x.corrected ?? x.delegationCorrected, Boolean, false);
    this.corrected = isCorrected || undefined;
    if (isCorrected) {
      const rawCorrAmtInput = x.correctedAmount ?? x.delegationCorrectedAmount;
      const rawCorrAmt =
        rawCorrAmtInput !== undefined && rawCorrAmtInput !== null && rawCorrAmtInput !== ''
          ? Number(rawCorrAmtInput)
          : NaN;
      this.correctedAmount =
        Number.isFinite(rawCorrAmt) && rawCorrAmt >= 0 ? Math.round(rawCorrAmt * 100) / 100 : undefined;

      const rawCorrAmtEurInput = x.correctedAmountEUR;
      const rawCorrAmtEur =
        rawCorrAmtEurInput !== undefined && rawCorrAmtEurInput !== null && rawCorrAmtEurInput !== ''
          ? Number(rawCorrAmtEurInput)
          : NaN;
      this.correctedAmountEUR =
        Number.isFinite(rawCorrAmtEur) && rawCorrAmtEur >= 0 ? Math.round(rawCorrAmtEur * 100) / 100 : undefined;

      this.correctionNote =
        this.clean(x.correctionNote ?? x.delegationCorrectionNote, String)?.trim().slice(0, 500) || undefined;
      const rawCorrDate = this.clean(x.correctedAt ?? x.delegationCorrectedAt, String)?.trim().substring(0, 10);
      this.correctedAt =
        rawCorrDate && /^\d{4}-\d{2}-\d{2}$/.test(rawCorrDate) ? rawCorrDate : undefined;
    } else {
      this.correctedAmount = undefined;
      this.correctedAmountEUR = undefined;
      this.correctionNote = undefined;
      this.correctedAt = undefined;
    }
    this.explanationAndBudget = this.clean(x.explanationAndBudget, String)?.slice(0, 2000);
    const rawFirstExpectedDate = this.clean(x.expectedFirstExpenseDate, String)?.trim().substring(0, 10);
    this.expectedFirstExpenseDate =
      rawFirstExpectedDate && /^\d{4}-\d{2}-\d{2}$/.test(rawFirstExpectedDate) ? rawFirstExpectedDate : undefined;
    const rawExpectedDate = this.clean(x.expectedLastExpenseDate, String)?.trim().substring(0, 10);
    this.expectedLastExpenseDate =
      rawExpectedDate && /^\d{4}-\d{2}-\d{2}$/.test(rawExpectedDate) ? rawExpectedDate : undefined;
    this.advanceAttachments = Array.isArray(x.advanceAttachments) ? x.advanceAttachments : [];

    if (this.requestType === 'ADVANCE_PAYMENT') {
      if (this.requestedAmountPLN === undefined || this.requestedAmountPLN === null) {
        if (this.totalGrossAmount) {
          this.requestedAmountPLN = this.totalGrossAmount;
        }
      }
      if (this.corrected && this.correctedAmount !== undefined) {
        this.totalGrossAmount = this.correctedAmount;
      } else if (this.requestedAmountPLN !== undefined && this.requestedAmountPLN !== null) {
        this.totalGrossAmount = Math.max(0, Number(this.requestedAmountPLN) || 0);
      }
      this.totalVatAmount = 0;
      this.currency = (this.clean(x.currency, String) as Currency) || 'PLN';
    } else if (this.requestType === 'DELEGATION_SETTLEMENT') {
      if (this.delegationTotalAmount === undefined || this.delegationTotalAmount === null) {
        if (this.totalGrossAmount) {
          this.delegationTotalAmount = this.totalGrossAmount;
        }
      }
      if (this.corrected && this.correctedAmount !== undefined) {
        this.totalGrossAmount = this.correctedAmount;
      } else if (this.delegationTotalAmount !== undefined && this.delegationTotalAmount !== null) {
        this.totalGrossAmount = Math.max(0, Number(this.delegationTotalAmount) || 0);
      }
      this.totalVatAmount = 0;
      this.currency = 'PLN';
    } else if (
      (this.requestType === 'INVOICE_TO_PAY' || this.requestType === 'INVOICE_REIMBURSEMENT') &&
      this.documents.length > 0
    ) {
      const grossSum = this.documents.reduce((acc, d) => acc + (Math.max(0, Number(d?.grossAmount) || 0)), 0);
      const vatSum = this.documents.reduce((acc, d) => acc + (Math.max(0, Number(d?.vatAmount) || 0)), 0);
      this.totalGrossAmount = Math.round(grossSum * 100) / 100;
      this.totalVatAmount = Math.round(vatSum * 100) / 100;
      if (this.corrected && this.correctedAmount !== undefined && !this.isMixedCurrency()) {
        this.totalGrossAmount = this.correctedAmount;
      }
    } else if (this.corrected && this.correctedAmount !== undefined) {
      this.totalGrossAmount = this.correctedAmount;
    }

    if (!this.isMixedCurrency()) {
      this.correctedAmountEUR = undefined;
    }

    this.delegationFormAttachment = x.delegationFormAttachment || undefined;
    this.ticketAttachments = Array.isArray(x.ticketAttachments) ? x.ticketAttachments : [];
    this.otherReceipts = Array.isArray(x.otherReceipts) ? x.otherReceipts : [];
    if (Array.isArray(x.paymentConfirmationAttachments)) {
      this.paymentConfirmationAttachments = x.paymentConfirmationAttachments;
      this.paymentConfirmationAttachment = this.paymentConfirmationAttachments[0] || undefined;
    } else if (x.paymentConfirmationAttachment) {
      this.paymentConfirmationAttachment = x.paymentConfirmationAttachment;
      this.paymentConfirmationAttachments = [this.paymentConfirmationAttachment];
    } else {
      this.paymentConfirmationAttachments = [];
      this.paymentConfirmationAttachment = undefined;
    }

    this.generalExplanation = this.clean(x.generalExplanation, String)?.slice(0, 2000);

    this.accountHolderName = this.clean(x.accountHolderName, String)?.slice(0, 150);
    this.accountHolderAddress = this.clean(x.accountHolderAddress, String)?.slice(0, 250);
    this.iban = this.clean(x.iban, String)?.slice(0, 50);
    this.swiftBic = this.clean(x.swiftBic, String)?.slice(0, 11);

    this.accountHolderNameEUR = this.clean(x.accountHolderNameEUR, String)?.slice(0, 150);
    this.accountHolderAddressEUR = this.clean(x.accountHolderAddressEUR, String)?.slice(0, 250);
    this.ibanEUR = this.clean(x.ibanEUR, String)?.slice(0, 50);
    this.swiftBicEUR = this.clean(x.swiftBicEUR, String)?.slice(0, 11);

    this.additionalRemarks = this.clean(x.additionalRemarks, String)?.slice(0, 2000);
    this.adminRemarks = this.clean(x.adminRemarks, String)?.slice(0, 2000);
    this.statusHistory = Array.isArray(x.statusHistory) ? x.statusHistory : [];

    this.submittedAt = this.clean(x.submittedAt, String);
    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
  }

  get isDraft(): boolean {
    return this.status === 'DRAFT';
  }

  get isNumbered(): boolean {
    return this.status !== 'DRAFT' && typeof this.sequenceNumber === 'number';
  }

  get displayId(): string {
    if (this.isDraft || !this.sequenceNumber) {
      const y = this.year || new Date(this.createdAt || Date.now()).getFullYear();
      return `—/${y}`;
    }
    return this.requestId;
  }

  canEdit(): boolean {
    return this.status === 'DRAFT' || this.status === 'CHANGES_REQUESTED';
  }

  isOwnedBy(user?: { userId?: string; nickname?: string; preferredUsername?: string; email?: string; isGuest?: boolean } | null): boolean {
    if (!user) return false;
    const clean = (val?: string) => (val || '').trim().toLowerCase();
    const reqUserId = clean(this.userId);
    const userId = clean(user.userId);
    if (reqUserId && userId && reqUserId === userId) {
      return true;
    }

    // Match against request's userEmail if present (never cross-match guest accounts by email)
    const isGuestBoundary = Boolean(this.isGuest || user.isGuest);
    const reqEmail = clean(this.userEmail);
    const userEmail = clean(user.email);
    if (!isGuestBoundary && reqEmail && userEmail && reqEmail === userEmail) {
      return true;
    }
    return false;
  }

  validate(): string[] {
    const errors = super.validate();
    if (this.currency !== 'PLN' && this.currency !== 'EUR') {
      errors.push('currency');
    }
    for (const doc of this.documents || []) {
      const docCurr = doc?.currency || 'PLN';
      const isPlnOrEur = docCurr === 'PLN' || docCurr === 'EUR';
      const isValidForeignReimbursement =
        this.requestType === 'INVOICE_REIMBURSEMENT' &&
        typeof docCurr === 'string' &&
        /^[A-Z]{3}$/.test(docCurr) &&
        typeof doc?.originalCurrency === 'string' &&
        doc.originalCurrency.trim().length > 0 &&
        Number(doc?.exchangeRate) > 0;
      if (!isPlnOrEur && !isValidForeignReimbursement) {
        errors.push('documents.currency');
      }
    }
    return errors;
  }

  isEditableBy(user?: { userId?: string; nickname?: string; preferredUsername?: string; email?: string; isAdministrator?: boolean } | null): boolean {
    if (!user) return false;
    return this.canEdit() && (this.isOwnedBy(user) || !!user.isAdministrator);
  }

  getOrigin(displayOption: UsersOriginDisplayOptions = UsersOriginDisplayOptions.BOTH): string | null {
    return getUserOrigin(this, displayOption);
  }

  getSectionOrCountry(displayOption?: UsersOriginDisplayOptions): string {
    if (displayOption) {
      return this.getOrigin(displayOption) || '';
    }
    const section = (this.section || '').trim();
    if (section && section !== 'undefined') {
      return section;
    }
    const country = (this.country || '').trim();
    if (country && country !== 'undefined') {
      return `ESN ${country}`;
    }
    return '';
  }

  isMixedCurrency(): boolean {
    if (this.requestType === 'ADVANCE_PAYMENT' || this.requestType === 'DELEGATION_SETTLEMENT') {
      return false;
    }
    if (!this.documents || this.documents.length <= 1) {
      return false;
    }
    const hasPLN = this.documents.some((d) => (d.currency || 'PLN').toUpperCase() === 'PLN');
    const hasEUR = this.documents.some((d) => (d.currency || '').toUpperCase() === 'EUR');
    return hasPLN && hasEUR;
  }

  getOriginalGrossAmountPLN(): number {
    if (this.requestType === 'ADVANCE_PAYMENT') {
      return (this.currency || 'PLN').toUpperCase() === 'PLN'
        ? (Number(this.requestedAmountPLN ?? this.totalGrossAmount) || 0)
        : 0;
    }
    if (this.requestType === 'DELEGATION_SETTLEMENT') {
      return Number(this.delegationTotalAmount ?? this.totalGrossAmount) || 0;
    }
    if (this.documents && this.documents.length > 0) {
      const sum = this.documents
        .filter((d) => (d.currency || 'PLN').toUpperCase() !== 'EUR')
        .reduce((acc, d) => acc + (Number(d.grossAmount) || 0), 0);
      return Math.round(sum * 100) / 100;
    }
    return (this.currency || 'PLN').toUpperCase() === 'PLN' ? Number(this.totalGrossAmount) || 0 : 0;
  }

  getOriginalGrossAmountEUR(): number {
    if (this.requestType === 'ADVANCE_PAYMENT') {
      return (this.currency || '').toUpperCase() === 'EUR'
        ? (Number(this.requestedAmountPLN ?? this.totalGrossAmount) || 0)
        : 0;
    }
    if (this.requestType === 'DELEGATION_SETTLEMENT') {
      return 0;
    }
    if (this.documents && this.documents.length > 0) {
      const sum = this.documents
        .filter((d) => (d.currency || '').toUpperCase() === 'EUR')
        .reduce((acc, d) => acc + (Number(d.grossAmount) || 0), 0);
      return Math.round(sum * 100) / 100;
    }
    return (this.currency || '').toUpperCase() === 'EUR' ? Number(this.totalGrossAmount) || 0 : 0;
  }

  getOriginalGrossAmount(): number {
    return (this.currency || 'PLN').toUpperCase() === 'EUR'
      ? this.getOriginalGrossAmountEUR()
      : this.getOriginalGrossAmountPLN();
  }

  hasAmountCorrection(): boolean {
    if (!this.corrected || this.isMixedCurrency() || this.correctedAmount === undefined) {
      return false;
    }
    return Math.abs(Number(this.correctedAmount) - this.getOriginalGrossAmount()) > 0.001;
  }

  hasAmountCorrectionPLN(): boolean {
    if (!this.corrected || this.correctedAmount === undefined) {
      return false;
    }
    if (!this.isMixedCurrency() && (this.currency || 'PLN').toUpperCase() === 'EUR') {
      return false;
    }
    return Math.abs(Number(this.correctedAmount) - this.getOriginalGrossAmountPLN()) > 0.001;
  }

  hasAmountCorrectionEUR(): boolean {
    if (!this.corrected) {
      return false;
    }
    if (this.isMixedCurrency()) {
      if (this.correctedAmountEUR === undefined) return false;
      return Math.abs(Number(this.correctedAmountEUR) - this.getOriginalGrossAmountEUR()) > 0.001;
    }
    if ((this.currency || '').toUpperCase() !== 'EUR' || this.correctedAmount === undefined) {
      return false;
    }
    return Math.abs(Number(this.correctedAmount) - this.getOriginalGrossAmountEUR()) > 0.001;
  }

  hasAnyAmountCorrection(): boolean {
    return this.isMixedCurrency()
      ? this.hasAmountCorrectionPLN() || this.hasAmountCorrectionEUR()
      : this.hasAmountCorrection();
  }

  getGrossAmountPLN(): number {
    if (this.corrected && this.correctedAmount !== undefined) {
      if (this.isMixedCurrency() || (this.currency || 'PLN').toUpperCase() !== 'EUR') {
        return Number(this.correctedAmount) || 0;
      }
    }
    return this.getOriginalGrossAmountPLN();
  }

  getGrossAmountEUR(): number {
    if (this.corrected) {
      if (this.isMixedCurrency() && this.correctedAmountEUR !== undefined) {
        return Number(this.correctedAmountEUR) || 0;
      }
      if (!this.isMixedCurrency() && (this.currency || '').toUpperCase() === 'EUR' && this.correctedAmount !== undefined) {
        return Number(this.correctedAmount) || 0;
      }
    }
    return this.getOriginalGrossAmountEUR();
  }

  getVatAmountPLN(): number {
    if (!this.documents || this.documents.length === 0) return 0;
    const sum = this.documents
      .filter((d) => (d.currency || 'PLN').toUpperCase() !== 'EUR')
      .reduce((acc, d) => acc + (Number(d.vatAmount) || 0), 0);
    return Math.round(sum * 100) / 100;
  }

  getVatAmountEUR(): number {
    if (!this.documents || this.documents.length === 0) return 0;
    const sum = this.documents
      .filter((d) => (d.currency || '').toUpperCase() === 'EUR')
      .reduce((acc, d) => acc + (Number(d.vatAmount) || 0), 0);
    return Math.round(sum * 100) / 100;
  }

  getNetAmountPLN(): number {
    return Math.max(0, Math.round((this.getGrossAmountPLN() - this.getVatAmountPLN()) * 100) / 100);
  }

  getNetAmountEUR(): number {
    return Math.max(0, Math.round((this.getGrossAmountEUR() - this.getVatAmountEUR()) * 100) / 100);
  }
}
