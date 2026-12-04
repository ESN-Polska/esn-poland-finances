import { Resource } from 'idea-toolbox';
import {
  DocumentAttachmentItem,
  DocumentCodeAllocation,
  EvaluatedDocumentStatus
} from './accounting-document.model';

export interface FiscalLinkedTransaction {
  txId: string;
  amount: number;
  date?: string;
  transferTitle?: string;
  counterparty?: string;
  dailyReportId?: string;
}

export interface FiscalDailyReport {
  id: string;
  monthReportId?: string;
  year?: number;
  monthKey?: string; // "YYYY-MM"
  /** Target budget line code (e.g. 'card', 'merch') */
  linkedBudgetCode?: string;
  printDate: string; // ISO YYYY-MM-DD
  saleDate: string; // ISO YYYY-MM-DD
  dailyReportNumber?: string; // e.g. "01/03/2026"
  reportNumber?: string; // UI alias
  printoutCode?: string; // Numer wydruku
  grossAmount: number;
  vatAmount: number;
  netAmount: number;
  codeAllocations?: DocumentCodeAllocation[];
  linkedTransactions?: FiscalLinkedTransaction[];
  paidAmount?: number;
  reconciledTransactionId?: string;
  notes?: string;
}

export class FiscalMonthlyReport extends Resource {
  id: string; // e.g. "fiscal_2026_03"
  year: number;
  monthKey: string; // "YYYY-MM"
  monthNumber: number; // 1..12

  get month(): number {
    return this.monthNumber;
  }
  set month(v: number) {
    this.monthNumber = v;
  }

  static readonly MONTH_NAMES: Record<'pl' | 'en', string[]> = {
    pl: [
      'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
      'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'
    ],
    en: [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ]
  };

  getMonthName(lang: string = 'pl'): string {
    const isEn = (lang || '').toLowerCase().startsWith('en');
    const names = isEn ? FiscalMonthlyReport.MONTH_NAMES.en : FiscalMonthlyReport.MONTH_NAMES.pl;
    return names[this.monthNumber - 1] || (isEn ? `Month ${this.monthNumber}` : `Miesiąc ${this.monthNumber}`);
  }

  get monthName(): string {
    return this.getMonthName('pl');
  }

  get grossTotal(): number {
    return this.totalGross;
  }
  set grossTotal(v: number) {
    this.totalGross = v;
  }

  get vatTotal(): number {
    return this.totalVat;
  }
  set vatTotal(v: number) {
    this.totalVat = v;
  }

  get netTotal(): number {
    return this.totalNet;
  }
  set netTotal(v: number) {
    this.totalNet = v;
  }

  reportAttachment?: DocumentAttachmentItem;
  dailyReports: FiscalDailyReport[];
  linkedTransactions: FiscalLinkedTransaction[];
  paidAmount: number;

  totalGross: number;
  totalVat: number;
  totalNet: number;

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
    this.monthKey = this.clean(x.monthKey, String, `${this.year}-01`);
    const parts = this.monthKey.split('-');
    this.monthNumber = parts.length > 1 ? parseInt(parts[1], 10) : 1;

    if (x.reportAttachment) {
      const fileName = this.clean(x.reportAttachment.fileName || x.reportAttachment.name, String);
      this.reportAttachment = {
        fileId: this.clean(x.reportAttachment.fileId, String),
        fileName,
        name: fileName,
        fileSize: this.clean(x.reportAttachment.fileSize, Number, 0),
        contentType: this.clean(x.reportAttachment.contentType, String, 'application/pdf'),
        s3Key: this.clean(x.reportAttachment.s3Key, String),
        url: this.clean(x.reportAttachment.url, String, ''),
        uploadedAt: this.clean(x.reportAttachment.uploadedAt, String, new Date().toISOString())
      };
    } else {
      this.reportAttachment = undefined;
    }

    this.dailyReports = Array.isArray(x.dailyReports)
      ? x.dailyReports.map((dr: any, idx: number) => {
          const resolvedReportNo = this.clean(dr.reportNumber || dr.dailyReportNumber, String, `${idx + 1}`);
          const gross = this.clean(dr.grossAmount, Number, 0);
          const vat = this.clean(dr.vatAmount, Number, 0);
          const net = this.clean(dr.netAmount, Number, Math.round((gross - vat) * 100) / 100);
          const drId = this.clean(dr.id, String, `${this.id}_dr_${idx + 1}`);

          const drLinkedTxs: FiscalLinkedTransaction[] = Array.isArray(dr.linkedTransactions)
            ? dr.linkedTransactions
                .filter((lt: any) => lt && lt.txId)
                .map((lt: any) => ({
                  txId: this.clean(lt.txId, String),
                  amount: this.clean(lt.amount, Number, 0),
                  date: this.clean(lt.date, String, ''),
                  transferTitle: this.clean(lt.transferTitle, String, ''),
                  counterparty: this.clean(lt.counterparty, String, ''),
                  dailyReportId: drId
                }))
            : [];
          const drPaidAmount = Math.round(
            drLinkedTxs.reduce((acc, lt) => acc + (Number(lt.amount) || 0), 0) * 100
          ) / 100;

          const drAllocations: DocumentCodeAllocation[] = Array.isArray(dr.codeAllocations)
            ? dr.codeAllocations
                .map((ca: any, aIdx: number) => {
                  const lCode = this.clean(ca.linkedCode || ca.code, String, '').trim();
                  if (!lCode) return null;
                  const allocGross = this.clean(ca.allocatedGrossAmount ?? ca.amount, Number, 0);
                  let allocNet = Number(ca.allocatedNetAmount);
                  if (isNaN(allocNet) || (allocNet === 0 && net > 0 && allocGross > 0)) {
                    allocNet = gross > 0 ? Math.round((allocGross / gross) * net * 100) / 100 : allocGross;
                  } else {
                    allocNet = Math.round(allocNet * 100) / 100;
                  }
                  const allocVat = this.clean(
                    ca.allocatedVatAmount,
                    Number,
                    Math.round((allocGross - allocNet) * 100) / 100
                  );
                  return {
                    id: this.clean(ca.id, String, `${drId}_ca_${aIdx}`),
                    linkedCodeType: ca.linkedCodeType || 'BUDGET_CODE',
                    linkedCode: lCode,
                    code: lCode,
                    allocatedGrossAmount: allocGross,
                    allocatedVatAmount: allocVat,
                    allocatedNetAmount: allocNet,
                    amount: allocGross,
                    description: this.clean(ca.description, String, '')
                  } as DocumentCodeAllocation;
                })
                .filter((ca: DocumentCodeAllocation | null): ca is DocumentCodeAllocation => ca !== null)
            : [];

          return {
            id: drId,
            monthReportId: this.clean(dr.monthReportId, String, this.id),
            year: this.year,
            monthKey: this.monthKey,
            linkedBudgetCode: this.clean(dr.linkedBudgetCode, String, ''),
            printDate: this.clean(dr.printDate, String, ''),
            saleDate: this.clean(dr.saleDate, String, dr.printDate || ''),
            dailyReportNumber: resolvedReportNo,
            reportNumber: resolvedReportNo,
            printoutCode: this.clean(dr.printoutCode, String, ''),
            grossAmount: gross,
            vatAmount: vat,
            netAmount: net,
            codeAllocations: drAllocations,
            linkedTransactions: drLinkedTxs,
            paidAmount: drPaidAmount,
            reconciledTransactionId: this.clean(dr.reconciledTransactionId, String, ''),
            notes: this.clean(dr.notes, String, '')
          };
        })
      : [];

    this.recalculateMonthlyTotals();

    this.linkedTransactions = Array.isArray(x.linkedTransactions)
      ? x.linkedTransactions
          .filter((lt: any) => lt && lt.txId)
          .map((lt: any) => ({
            txId: this.clean(lt.txId, String),
            amount: this.clean(lt.amount, Number, 0),
            date: this.clean(lt.date, String, ''),
            transferTitle: this.clean(lt.transferTitle, String, ''),
            counterparty: this.clean(lt.counterparty, String, ''),
            dailyReportId: this.clean(lt.dailyReportId, String, '')
          }))
      : [];
    const dailyPaidSum = this.dailyReports.reduce((acc, dr) => acc + (Number(dr.paidAmount) || 0), 0);
    const legacyMonthlyPaidSum = this.linkedTransactions.reduce((acc, lt) => acc + (Number(lt.amount) || 0), 0);
    this.paidAmount = Math.round((dailyPaidSum + legacyMonthlyPaidSum) * 100) / 100;

    this.notes = this.clean(x.notes, String, '');
    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
    this.createdBy = this.clean(x.createdBy, String, '');
    this.updatedBy = this.clean(x.updatedBy, String, '');
  }

  recalculateMonthlyTotals(): void {
    let gross = 0;
    let vat = 0;
    let net = 0;

    for (const dr of this.dailyReports || []) {
      gross += Number(dr.grossAmount) || 0;
      vat += Number(dr.vatAmount) || 0;
      net += Number(dr.netAmount) || 0;
    }

    this.totalGross = Math.round(gross * 100) / 100;
    this.totalVat = Math.round(vat * 100) / 100;
    this.totalNet = Math.round(net * 100) / 100;
  }
}

export interface FiscalDailyReconciliationSummary {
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

function round2Fiscal(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100;
}

export function getFiscalDailyAllocationDisplayAmount(
  daily: Partial<FiscalDailyReport>,
  alloc: Partial<DocumentCodeAllocation>,
  isGrossMode: boolean
): number {
  const gross = Number(alloc?.allocatedGrossAmount ?? alloc?.amount) || 0;
  if (isGrossMode) return round2Fiscal(gross);
  const net = Number(alloc?.allocatedNetAmount);
  const docNet = Number(daily.netAmount) || 0;
  const docGross = Number(daily.grossAmount) || 0;
  if (!isNaN(net) && (net > 0 || docNet === 0)) {
    return round2Fiscal(net);
  }
  if (docGross > 0 && gross > 0) {
    return round2Fiscal((gross / docGross) * docNet);
  }
  return 0;
}

export function evaluateFiscalDailyReconciliation(
  daily: Partial<FiscalDailyReport>,
  isGrossMode: boolean
): FiscalDailyReconciliationSummary {
  const grossAmount = round2Fiscal(Number(daily.grossAmount) || 0);
  const netAmount = round2Fiscal(Number(daily.netAmount) || 0);
  const paidAmount = round2Fiscal(Number(daily.paidAmount) || 0);
  const paymentDelta = round2Fiscal(grossAmount - paidAmount);

  const paymentDiscrepancy = grossAmount > 0 && paidAmount > grossAmount + 0.01;
  const isPaymentMatched = grossAmount > 0 && Math.abs(paymentDelta) <= 0.01;
  const isPaymentPartial = paidAmount > 0.005 && paidAmount < grossAmount - 0.01;

  const allocs: Partial<DocumentCodeAllocation>[] =
    Array.isArray(daily.codeAllocations) && daily.codeAllocations.length > 0
      ? daily.codeAllocations
      : daily.linkedBudgetCode
      ? [
          {
            linkedCode: daily.linkedBudgetCode,
            code: daily.linkedBudgetCode,
            allocatedGrossAmount: grossAmount,
            allocatedNetAmount: netAmount,
            amount: grossAmount
          }
        ]
      : [];
  const hasAllocations = allocs.length > 0;
  const targetAllocationTotal = isGrossMode ? grossAmount : netAmount;
  const allocatedTotal = hasAllocations
    ? round2Fiscal(
        allocs.reduce((sum: number, a) => sum + getFiscalDailyAllocationDisplayAmount(daily, a, isGrossMode), 0)
      )
    : 0;
  const allocationDelta = round2Fiscal(targetAllocationTotal - allocatedTotal);
  const allocationDiscrepancy = hasAllocations && Math.abs(allocationDelta) > 0.01;
  const missingAllocationOnSettledPayment = isPaymentMatched && !hasAllocations && targetAllocationTotal > 0;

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
