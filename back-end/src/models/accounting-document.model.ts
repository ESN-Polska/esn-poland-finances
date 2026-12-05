import { Resource } from 'idea-toolbox';
import { Currency } from './financial-request.model';
import { normalizeTaxId } from './nip.util';

export const NBP_TABLE_A_OTHER_CURRENCIES = [
  'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'CZK', 'DKK', 'GBP', 'HKD',
  'HUF', 'IDR', 'ILS', 'INR', 'ISK', 'JPY', 'KRW', 'MXN', 'MYR', 'NOK',
  'NZD', 'PHP', 'RON', 'SEK', 'SGD', 'THB', 'TRY', 'UAH', 'USD', 'XDR', 'ZAR'
] as const;

export type LinkedCodeType = 'BUDGET_CODE' | 'MEETING_CODE' | 'SECTION_CODE' | 'OUT_OF_BUDGET_CODE';

export interface DocumentCodeAllocation {
  id: string;
  linkedCodeType: LinkedCodeType;
  /** Linked code string (e.g. 'card', 'NA1', 'sAGH', 'VAT') */
  linkedCode: string;
  code?: string;
  allocatedGrossAmount: number;
  allocatedVatAmount: number;
  allocatedNetAmount: number;
  amount?: number;
  description?: string;
}

export type AccountingDocumentType = 'COST' | 'REVENUE' | 'COMMISSION';
export type DocumentPaymentOrigin = 'TRANSACTIONS' | 'ADVANCE' | 'DELEGATION';
export type DocumentRecordStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'DISCREPANCY' | 'DRAFT' | 'APPROVED' | 'SETTLED' | 'CANCELLED';
export type DocumentSource = 'MANUAL' | 'KSEF' | 'REQUEST';
export type EvaluatedDocumentStatus = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'DISCREPANCY';

export interface DocumentReconciliationSummary {
  status: EvaluatedDocumentStatus;
  paymentDiscrepancy: boolean;
  allocationDiscrepancy: boolean;
  missingAllocationOnSettledPayment: boolean;
  paidAmount: number;
  grossAmount: number;
  paymentDelta: number;
  targetAllocationTotal: number;
  allocatedTotal: number;
  allocationDelta: number;
}

function round2(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100;
}

export function isDocumentUsingGrossMode(doc: Partial<DocumentRecord>, isGlobalGrossMode: boolean): boolean {
  return Boolean(isGlobalGrossMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false));
}

export function getDocumentAllocationDisplayAmount(
  doc: Partial<DocumentRecord>,
  alloc: Partial<DocumentCodeAllocation>,
  isGlobalGrossMode: boolean
): number {
  const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
  if (isDocumentUsingGrossMode(doc, isGlobalGrossMode)) {
    return round2(gross);
  }
  const allocs = doc.codeAllocations || [];
  const net = Number(alloc?.allocatedNetAmount);
  const totalAllocNet = allocs.reduce((s, a) => s + (Number(a.allocatedNetAmount) || 0), 0);
  const totalAllocGross = allocs.reduce((s, a) => s + (Number(a.allocatedGrossAmount ?? a.amount) || 0), 0);
  const docGross = Number(doc.grossAmount) || 0;
  const docNet = Number(doc.netAmount) || 0;
  const looksLikeLegacyGrossCopy =
    docGross > 0 &&
    Math.abs(docGross - docNet) > 0.05 &&
    Math.abs(totalAllocNet - totalAllocGross) <= 0.05 &&
    totalAllocNet > 0;
  if (!looksLikeLegacyGrossCopy && !isNaN(net) && (net > 0 || docNet === 0)) {
    return round2(net);
  }
  if (docGross > 0 && gross > 0) {
    return round2((gross / docGross) * docNet);
  }
  return 0;
}

export function evaluateDocumentReconciliation(
  doc: Partial<DocumentRecord>,
  isGlobalGrossMode: boolean
): DocumentReconciliationSummary {
  const grossAmount = round2(Number(doc.grossAmount) || 0);
  const netAmount = round2(Number(doc.netAmount) || 0);
  const paidAmount = round2(Number(doc.paidAmount) || 0);
  const paymentDelta = round2(grossAmount - paidAmount);

  const isAdvance = doc.paymentOrigin === 'ADVANCE' && Boolean(doc.linkedAdvanceId || doc.advanceId);
  const isDelegation = doc.paymentOrigin === 'DELEGATION' && Boolean(doc.linkedDelegationId || doc.delegationId);
  const isSubledgerSettled = isAdvance || isDelegation;
  const paymentDiscrepancy = !isSubledgerSettled && grossAmount > 0 && paidAmount > grossAmount + 0.01;
  const isPaymentMatched = (isSubledgerSettled && grossAmount > 0) || (grossAmount > 0 && Math.abs(paymentDelta) <= 0.01);
  const isPaymentPartial = !isSubledgerSettled && paidAmount > 0.005 && paidAmount < grossAmount - 0.01;

  const allocs = Array.isArray(doc.codeAllocations) ? doc.codeAllocations : [];
  const hasAllocations = allocs.length > 0;
  const targetAllocationTotal = isDocumentUsingGrossMode(doc, isGlobalGrossMode) ? grossAmount : netAmount;
  const allocatedTotal = hasAllocations
    ? round2(allocs.reduce((sum, a) => sum + getDocumentAllocationDisplayAmount(doc, a, isGlobalGrossMode), 0))
    : 0;
  const allocationDelta = round2(targetAllocationTotal - allocatedTotal);
  const allocationDiscrepancy = hasAllocations && Math.abs(allocationDelta) > 0.01;
  const missingAllocationOnSettledPayment = !isDelegation && isPaymentMatched && !hasAllocations && targetAllocationTotal > 0;

  let status: EvaluatedDocumentStatus;
  if (paymentDiscrepancy || allocationDiscrepancy || missingAllocationOnSettledPayment) {
    status = 'DISCREPANCY';
  } else if (isPaymentMatched) {
    status = 'PAID';
  } else if (isPaymentPartial) {
    status = 'PARTIALLY_PAID';
  } else {
    status = 'UNPAID';
  }

  return {
    status,
    paymentDiscrepancy,
    allocationDiscrepancy,
    missingAllocationOnSettledPayment,
    paidAmount,
    grossAmount,
    paymentDelta,
    targetAllocationTotal,
    allocatedTotal,
    allocationDelta
  };
}

export interface DocumentThirdParty {
  name?: string;
  taxId?: string;
  role?: string;
}

export interface DocumentLinkedTransaction {
  txId: string;
  amount: number;
  date?: string;
  transferTitle?: string;
  counterparty?: string;
}

export interface DocumentAttachmentItem {
  fileId?: string;
  fileName?: string;
  name?: string;
  fileSize?: number;
  contentType?: string;
  s3Key?: string;
  url?: string;
  uploadedAt?: string;
}

export class DocumentRecord extends Resource {
  id: string;
  year: number;
  documentType: AccountingDocumentType;
  invoiceNumber: string;
  ksefNumber?: string;
  issuedBy: string;
  issuedByTaxId?: string;
  issuedTo?: string;
  issuedToTaxId?: string;
  thirdParties?: DocumentThirdParty[];
  source?: DocumentSource;
  ksefSyncedAt?: string;
  ksefInvoiceType?: string;
  ksefXmlS3Key?: string;
  sellerBankAccount?: string;
  issuedOn: string; // ISO Date YYYY-MM-DD
  saleDate: string; // ISO Date YYYY-MM-DD
  paymentDeadline?: string;
  paidOn?: string;

  currency: Currency;
  originalCurrency?: string;
  originalGrossAmount?: number;
  originalVatAmount?: number;
  originalNetAmount?: number;
  exchangeRate?: number;
  exchangeDate?: string;
  grossAmount: number;
  vatAmount: number;
  netAmount: number;
  isVatDeductible?: boolean;

  paymentOrigin: DocumentPaymentOrigin;
  /** Linked advance record ID if settled from an advance */
  advanceId?: string;
  linkedAdvanceId?: string;
  linkedAdvanceAmount?: number;
  /** Linked delegation record ID if settled from a delegation */
  delegationId?: string;
  linkedDelegationId?: string;

  /** Multi-transaction allocations for partial/installment payments */
  linkedTransactions: DocumentLinkedTransaction[];
  paidAmount: number;
  isPaid: boolean;

  /** Multi-code splits across budget lines, meetings, and sections */
  codeAllocations: DocumentCodeAllocation[];
  attachments: DocumentAttachmentItem[];
  status: DocumentRecordStatus;

  notes?: string;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String);
    this.year = this.clean(x.year, Number, new Date().getFullYear());
    this.documentType = this.clean(x.documentType, String, 'COST') as AccountingDocumentType;
    this.invoiceNumber = this.clean(x.invoiceNumber, String, '');
    this.ksefNumber = this.clean(x.ksefNumber, String, '');
    this.issuedBy = this.clean(x.issuedBy, String, '');
    this.issuedByTaxId = normalizeTaxId(this.clean(x.issuedByTaxId, String, ''));
    this.issuedTo = this.clean(x.issuedTo, String, '');
    this.issuedToTaxId = normalizeTaxId(this.clean(x.issuedToTaxId, String, ''));
    this.thirdParties = Array.isArray(x.thirdParties)
      ? x.thirdParties
          .filter((tp: any) => tp && typeof tp === 'object')
          .map((tp: any) => ({
            name: this.clean(tp.name, String, ''),
            taxId: normalizeTaxId(this.clean(tp.taxId, String, '')),
            role: this.clean(tp.role, String, '')
          }))
      : [];
    const src = this.clean(x.source, String, 'MANUAL');
    this.source = (['MANUAL', 'KSEF', 'REQUEST'].includes(src) ? src : 'MANUAL') as DocumentSource;
    this.ksefSyncedAt = this.clean(x.ksefSyncedAt, String, '');
    this.ksefInvoiceType = this.clean(x.ksefInvoiceType, String, '');
    this.ksefXmlS3Key = this.clean(x.ksefXmlS3Key, String, '');
    this.sellerBankAccount = this.clean(x.sellerBankAccount, String, '');
    this.issuedOn = this.clean(x.issuedOn, String, new Date().toISOString().substring(0, 10));
    this.saleDate = this.clean(x.saleDate, String, this.issuedOn);
    this.paymentDeadline = this.clean(x.paymentDeadline, String, '');
    this.paidOn = this.clean(x.paidOn, String, '');

    this.currency = (this.clean(x.currency, String, 'PLN') === 'EUR' ? 'EUR' : 'PLN') as Currency;
    const origCur = this.clean(x.originalCurrency, String, '').toUpperCase().trim();
    this.originalCurrency = origCur && origCur !== 'PLN' && origCur !== 'EUR' ? origCur : '';
    const hasForeignRateContext = this.currency === 'EUR' || Boolean(this.originalCurrency);
    if (hasForeignRateContext) {
      const rate = this.clean(x.exchangeRate, Number, 0);
      const rateDate = this.clean(x.exchangeDate, String, '').substring(0, 10);
      this.exchangeRate = rate > 0 ? rate : undefined;
      this.exchangeDate = rateDate || undefined;
    } else {
      this.exchangeRate = undefined;
      this.exchangeDate = undefined;
    }
    this.grossAmount = this.clean(x.grossAmount, Number, 0);
    this.vatAmount = this.clean(x.vatAmount, Number, 0);
    this.netAmount = this.clean(x.netAmount, Number, Math.round((this.grossAmount - this.vatAmount) * 100) / 100);
    if (this.originalCurrency) {
      const origGross = this.clean(
        x.originalGrossAmount !== undefined ? x.originalGrossAmount : x.originalAmount,
        Number,
        0
      );
      const origVat = this.clean(
        x.originalVatAmount !== undefined ? x.originalVatAmount : 0,
        Number,
        0
      );
      this.originalGrossAmount = origGross;
      this.originalVatAmount = origVat;
      this.originalNetAmount = this.clean(
        x.originalNetAmount,
        Number,
        Math.round((origGross - origVat) * 100) / 100
      );
    } else {
      this.originalGrossAmount = undefined;
      this.originalVatAmount = undefined;
      this.originalNetAmount = undefined;
    }
    this.isVatDeductible = x.isVatDeductible !== false;

    this.paymentOrigin = this.clean(x.paymentOrigin, String, 'TRANSACTIONS') as DocumentPaymentOrigin;
    this.advanceId = this.clean(x.advanceId || x.linkedAdvanceId, String, '');
    this.linkedAdvanceId = this.advanceId;
    this.linkedAdvanceAmount = this.clean(x.linkedAdvanceAmount, Number, 0);
    this.delegationId = this.clean(x.delegationId || x.linkedDelegationId, String, '');
    this.linkedDelegationId = this.delegationId;
    if (this.paymentOrigin !== 'ADVANCE') {
      this.advanceId = '';
      this.linkedAdvanceId = '';
      this.linkedAdvanceAmount = 0;
    }
    if (this.paymentOrigin !== 'DELEGATION') {
      this.delegationId = '';
      this.linkedDelegationId = '';
    }

    this.linkedTransactions = Array.isArray(x.linkedTransactions)
      ? x.linkedTransactions.map((lt: any) => ({
          txId: this.clean(lt.txId, String),
          amount: this.clean(lt.amount, Number, 0),
          date: this.clean(lt.date, String, ''),
          transferTitle: this.clean(lt.transferTitle, String, ''),
          counterparty: this.clean(lt.counterparty, String, '')
        }))
      : [];

    const txPaidSum = this.linkedTransactions.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const isAdvanceOrigin = this.paymentOrigin === 'ADVANCE' && Boolean(this.linkedAdvanceId);
    const isDelegationOrigin = this.paymentOrigin === 'DELEGATION' && Boolean(this.linkedDelegationId);
    const advancePaid = isAdvanceOrigin ? (this.linkedAdvanceAmount || this.grossAmount) : 0;
    const delegationPaid = isDelegationOrigin ? this.grossAmount : 0;
    this.paidAmount = this.clean(x.paidAmount, Number, txPaidSum + advancePaid + delegationPaid);

    const paidMatchesGross = this.grossAmount > 0 && Math.abs(this.paidAmount - this.grossAmount) <= 0.01;
    const isOverpaid = !isAdvanceOrigin && !isDelegationOrigin && this.grossAmount > 0 && this.paidAmount > this.grossAmount + 0.01;
    const isAdvanceSettled = isAdvanceOrigin && this.grossAmount > 0;
    const isDelegationSettled = isDelegationOrigin && this.grossAmount > 0;

    this.isPaid = (this.linkedTransactions.length > 0 && paidMatchesGross) || isAdvanceSettled || isDelegationSettled;

    if (x.status === 'CANCELLED' || x.status === 'DRAFT' || x.status === 'APPROVED') {
      this.status = x.status;
    } else if (isOverpaid) {
      this.status = 'DISCREPANCY';
    } else if (this.isPaid) {
      this.status = 'PAID';
    } else if (this.paidAmount > 0) {
      this.status = 'PARTIALLY_PAID';
    } else {
      this.status = 'UNPAID';
    }

    this.codeAllocations = Array.isArray(x.codeAllocations)
      ? x.codeAllocations.map((ca: any, idx: number) => {
          const lCode = this.clean(ca.linkedCode || ca.code, String, '').trim();
          return {
            id: this.clean(ca.id, String, `alloc_${idx + 1}`),
            linkedCodeType: (ca.linkedCodeType === 'MEETING_CODE'
              ? 'MEETING_CODE'
              : ca.linkedCodeType === 'SECTION_CODE'
              ? 'SECTION_CODE'
              : ca.linkedCodeType === 'OUT_OF_BUDGET_CODE'
              ? 'OUT_OF_BUDGET_CODE'
              : 'BUDGET_CODE') as LinkedCodeType,
            linkedCode: lCode,
            code: lCode,
            allocatedGrossAmount: this.clean(ca.allocatedGrossAmount || ca.amount, Number, 0),
            allocatedVatAmount: this.clean(ca.allocatedVatAmount, Number, 0),
            allocatedNetAmount: this.clean(ca.allocatedNetAmount, Number, 0),
            amount: this.clean(ca.allocatedGrossAmount || ca.amount, Number, 0),
            description: this.clean(ca.description, String, '')
          };
        })
      : [];

    this.attachments = Array.isArray(x.attachments)
      ? x.attachments.map((att: any) => {
          const fName = this.clean(att.fileName || att.name, String, 'attachment.pdf');
          return {
            fileId: this.clean(att.fileId, String, `file_${Date.now()}`),
            fileName: fName,
            name: fName,
            fileSize: this.clean(att.fileSize, Number, 0),
            contentType: this.clean(att.contentType, String, 'application/pdf'),
            s3Key: this.clean(att.s3Key, String, ''),
            url: this.clean(att.url, String, ''),
            uploadedAt: this.clean(att.uploadedAt, String, new Date().toISOString())
          };
        })
      : [];

    this.notes = this.clean(x.notes, String, '');
    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
    this.createdBy = this.clean(x.createdBy, String, '');
    this.updatedBy = this.clean(x.updatedBy, String, '');
  }

  /**
   * Validates multi-code allocation sums against document totals
   */
  validateAllocations(): string[] {
    const errors: string[] = [];
    if (!this.codeAllocations || this.codeAllocations.length === 0) {
      errors.push('Document must have at least one code allocation.');
      return errors;
    }

    const totalAllocatedGross = this.codeAllocations.reduce((acc, a) => acc + (Number(a.allocatedGrossAmount) || 0), 0);
    const totalAllocatedNet = this.codeAllocations.reduce((acc, a) => acc + (Number(a.allocatedNetAmount) || 0), 0);

    const grossDiff = Math.abs(totalAllocatedGross - this.grossAmount);
    const netDiff = Math.abs(totalAllocatedNet - this.netAmount);

    if (grossDiff > 0.05) {
      errors.push(
        `Sum of allocated gross amounts (${totalAllocatedGross.toFixed(2)}) must equal document gross amount (${this.grossAmount.toFixed(2)}).`
      );
    }

    if (netDiff > 0.05) {
      errors.push(
        `Sum of allocated net amounts (${totalAllocatedNet.toFixed(2)}) must equal document net amount (${this.netAmount.toFixed(2)}).`
      );
    }

    for (const alloc of this.codeAllocations) {
      if (!alloc.linkedCode) {
        errors.push('Each allocation must specify a linked code.');
      }
    }

    return errors;
  }
}
