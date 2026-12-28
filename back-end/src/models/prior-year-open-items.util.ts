import { DocumentRecord, evaluateDocumentReconciliation, round2 } from './accounting-document.model';
import {
  AdvanceRecord,
  GrantRecord,
  TermDeposit,
  extractIsoYear,
  getTermDepositOriginYear,
  isGrantVisibleInYear,
  isTermDepositVisibleInYear
} from './subledgers.model';

export interface PriorYearOpenAdvanceItem {
  id: string;
  year: number;
  advanceNumber: string;
  recipientName: string;
  payoutDate: string;
  payoutGrossAmount: number;
  usedGrossAmount: number;
  remainingBalance: number;
  currency: string;
  operationType?: string;
}

export interface PriorYearOpenInvoiceItem {
  id: string;
  year: number;
  invoiceNumber: string;
  documentType: string;
  counterpartyName: string;
  issuedOn: string;
  paymentDeadline: string;
  grossAmount: number;
  paidAmount: number;
  remainingAmount: number;
  currency: string;
  status: string;
  isOverdue: boolean;
  daysOverdue?: number;
}

export interface PriorYearOpenGrantItem {
  id: string;
  year: number;
  originYear: number;
  code: string;
  name: string;
  startDate: string;
  endDate: string;
  currency: string;
  totalGrantPlanned: number;
  totalFromGrantExecuted: number;
  status: string;
}

export interface PriorYearActiveDepositItem {
  id: string;
  originYear: number;
  bankName: string;
  startDate: string;
  maturityDate: string;
  principalAmount: number;
  currency: string;
  interestRate: number;
  status: string;
}

export interface PriorYearOpenItemsReport {
  activeYear: number;
  sourceYears: number[];
  advances: PriorYearOpenAdvanceItem[];
  invoices: PriorYearOpenInvoiceItem[];
  grants: PriorYearOpenGrantItem[];
  deposits: PriorYearActiveDepositItem[];
}

function computeIsoDaysDiff(laterIso: string, earlierIso: string): number {
  const mLater = /^(\d{4})-(\d{2})-(\d{2})$/.exec(laterIso);
  const mEarlier = /^(\d{4})-(\d{2})-(\d{2})$/.exec(earlierIso);
  if (!mLater || !mEarlier) return 0;
  const utcLater = Date.UTC(Number(mLater[1]), Number(mLater[2]) - 1, Number(mLater[3]));
  const utcEarlier = Date.UTC(Number(mEarlier[1]), Number(mEarlier[2]) - 1, Number(mEarlier[3]));
  return Math.max(0, Math.round((utcLater - utcEarlier) / 86400000));
}

export function buildPriorYearOpenItemsReport(params: {
  activeYear: number;
  sourceYears: number[];
  advancesByYear: Record<number, AdvanceRecord[]>;
  documentsByYear: Record<number, DocumentRecord[]>;
  grants?: GrantRecord[];
  deposits?: TermDeposit[];
  isGrossMode?: boolean;
  todayIso?: string;
}): PriorYearOpenItemsReport {
  const {
    activeYear,
    sourceYears,
    advancesByYear,
    documentsByYear,
    grants = [],
    deposits = [],
    isGrossMode = false,
    todayIso = new Date().toISOString().substring(0, 10)
  } = params;

  const validSourceYears = Array.from(new Set(sourceYears || []))
    .filter((y) => Number.isFinite(y) && y < activeYear)
    .sort((a, b) => b - a);
  const sourceYearSet = new Set(validSourceYears);

  const advances: PriorYearOpenAdvanceItem[] = [];
  const invoices: PriorYearOpenInvoiceItem[] = [];
  const seenCorrectionGroupIds = new Set<string>();

  for (const yr of validSourceYears) {
    const yearAdvances = Array.isArray(advancesByYear?.[yr]) ? advancesByYear[yr] : [];
    for (const adv of yearAdvances) {
      if (!adv || adv.isSettled) continue;
      advances.push({
        id: adv.id,
        year: yr,
        advanceNumber: adv.advanceNumber || adv.id,
        recipientName: adv.recipientName || '—',
        payoutDate: (adv.payoutDate || '').substring(0, 10),
        payoutGrossAmount: round2(Number(adv.payoutGrossAmount) || 0),
        usedGrossAmount: round2(Number(adv.usedGrossAmount) || 0),
        remainingBalance: round2(Number(adv.remainingBalance) || 0),
        currency: (adv.currency || 'PLN').toUpperCase(),
        operationType: adv.operationType
      });
    }

    const rawYearDocs = Array.isArray(documentsByYear?.[yr]) ? documentsByYear[yr] : [];
    const yearDocs = [...rawYearDocs].sort((a, b) => {
      const aIsRoot = Boolean(a?.correctionGroupId && a?.id === a.correctionGroupId) ? 0 : 1;
      const bIsRoot = Boolean(b?.correctionGroupId && b?.id === b.correctionGroupId) ? 0 : 1;
      return aIsRoot - bIsRoot;
    });
    for (const doc of yearDocs) {
      if (!doc) continue;
      const hasCorrectionGroup =
        Boolean(doc.correctionGroupId) && (doc.correctionGroupMembers?.length || 0) > 1;
      const groupId = hasCorrectionGroup ? String(doc.correctionGroupId) : '';
      if (groupId && seenCorrectionGroupIds.has(groupId)) continue;
      if (doc.status === 'CANCELLED' || doc.status === 'DRAFT' || doc.status === 'PAID') continue;

      const recon = evaluateDocumentReconciliation(doc, isGrossMode);
      const docStatus = String(recon.status || doc.status || '');
      if (docStatus === 'PAID' || docStatus === 'SETTLED') continue;

      const remaining = round2(Math.max(0, Math.abs(recon.effectiveGrossAmount) - Math.abs(recon.paidAmount)));
      if (remaining <= 0.01 && docStatus !== 'UNPAID' && docStatus !== 'PARTIALLY_PAID') continue;

      if (groupId) {
        seenCorrectionGroupIds.add(groupId);
      }

      const deadline = (doc.paymentDeadline || '').trim().substring(0, 10);
      const isOverdue = Boolean(deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline) && deadline < todayIso);
      const daysOverdue = isOverdue ? computeIsoDaysDiff(todayIso, deadline) : 0;
      const counterpartyName = (
        (doc.documentType === 'REVENUE'
          ? (doc.issuedTo || doc.issuedBy)
          : (doc.issuedBy || doc.issuedTo)) || ''
      ).trim() || '—';

      invoices.push({
        id: doc.id,
        year: yr,
        invoiceNumber: doc.invoiceNumber || doc.ksefNumber || doc.id,
        documentType: doc.documentType || 'COST',
        counterpartyName,
        issuedOn: (doc.issuedOn || doc.saleDate || '').substring(0, 10),
        paymentDeadline: deadline,
        grossAmount: round2(Number(recon.effectiveGrossAmount) || Number(doc.grossAmount) || 0),
        paidAmount: round2(Number(recon.paidAmount) || 0),
        remainingAmount: remaining,
        currency: (doc.currency || 'PLN').toUpperCase(),
        status: docStatus || String(doc.status || 'UNPAID'),
        isOverdue,
        ...(isOverdue && daysOverdue > 0 ? { daysOverdue } : {})
      });
    }
  }

  advances.sort((a, b) => b.year - a.year || b.payoutDate.localeCompare(a.payoutDate));
  invoices.sort((a, b) => b.year - a.year || (a.paymentDeadline || '9999-99-99').localeCompare(b.paymentDeadline || '9999-99-99'));

  const priorGrants: PriorYearOpenGrantItem[] = [];
  if (validSourceYears.length > 0) {
    for (const g of grants || []) {
      if (!g || g.status === 'SETTLED') continue;
      const originYr = extractIsoYear(g.startDate) || Number(g.year) || activeYear - 1;
      const matchesSource =
        originYr < activeYear &&
        (sourceYearSet.has(originYr) || validSourceYears.some((y) => isGrantVisibleInYear(g, y)));
      if (!matchesSource) continue;
      priorGrants.push({
        id: g.id,
        year: Number(g.year) || originYr,
        originYear: originYr,
        code: g.code || g.id,
        name: g.name || '—',
        startDate: (g.startDate || '').substring(0, 10),
        endDate: (g.endDate || '').substring(0, 10),
        currency: (g.currency || 'PLN').toUpperCase(),
        totalGrantPlanned: round2(Number(g.totalGrantPlanned) || 0),
        totalFromGrantExecuted: round2(Number(g.totalFromGrantExecuted) || 0),
        status: g.status || 'OPEN'
      });
    }
    priorGrants.sort((a, b) => b.originYear - a.originYear || a.code.localeCompare(b.code, 'pl'));
  }

  const priorDeposits: PriorYearActiveDepositItem[] = [];
  if (validSourceYears.length > 0) {
    for (const d of deposits || []) {
      if (!d) continue;
      if (d.status && d.status !== 'ACTIVE') continue;
      const originYr = getTermDepositOriginYear(d);
      if (originYr >= activeYear) continue;
      const matchesSource = sourceYearSet.has(originYr) || validSourceYears.some((y) => isTermDepositVisibleInYear(d, y));
      if (!matchesSource) continue;
      priorDeposits.push({
        id: d.id,
        originYear: originYr,
        bankName: d.bankName || d.name || '—',
        startDate: (d.startDate || '').substring(0, 10),
        maturityDate: (d.maturityDate || '').substring(0, 10),
        principalAmount: round2(Number(d.principalAmount) || 0),
        currency: (d.currency || 'PLN').toUpperCase(),
        interestRate: Number(d.interestRate) || 0,
        status: d.status || 'ACTIVE'
      });
    }
    priorDeposits.sort((a, b) => b.originYear - a.originYear || (a.maturityDate || '').localeCompare(b.maturityDate || ''));
  }

  return {
    activeYear,
    sourceYears: validSourceYears,
    advances,
    invoices,
    grants: priorGrants,
    deposits: priorDeposits
  };
}
