import {
  DocumentRecord,
  evaluateDocumentReconciliation,
  EvaluatedDocumentStatus,
  resolveCodeAllocationAmount,
  round2
} from '../models/accounting-document.model';
import { getWarsawTodayIso } from './nbpExchangeRate';
import { AnnualBudget, buildCodeLabelMap, resolveCodeLabel } from '../models/annual-budget.model';
import { BankTransactionRecord } from '../models/cashflow-transaction.model';
import { normalizeNip } from '../models/nip.util';
import { FiscalMonthlyReport } from '../models/fiscal-report.model';
import {
  AdvanceRecord,
  DelegationRecord,
  InternalTransfer,
  MeetingRecord,
  SectionSubAccount,
  getDelegationCostsAmount
} from '../models/subledgers.model';
import {
  extractDelegationLinkedTransactions,
  extractDocumentLinkedTransactions,
  getSectionDelegationAmount,
  isDocumentInSectionYear,
  LinkedTransactionSummary,
  resolveSectionDocAllocationAmount
} from './sectionExecution';

export { LinkedTransactionSummary };

export interface SanitizedItemAttachment {
  fileName: string;
  contentType: string;
  url: string;
  s3Key?: string;
}

export type ContextItemKind =
  | 'TRANSACTION'
  | 'TRANSFER'
  | 'DELEGATION'
  | 'DOCUMENT'
  | 'FISCAL_DAILY'
  | 'ADVANCE';

export interface ScopedContextItem {
  key: string;
  id: string;
  kind: ContextItemKind;
  flowType: 'REVENUE' | 'EXPENSE' | 'INFO';
  date: string;
  title: string;
  subtitle: string;
  matchedCode: string;
  amountPln: number;
  displayAmount: number;
  currency: 'PLN' | 'EUR';
  /** Document payment status (for section invoices & coded documents) */
  paymentStatus?: EvaluatedDocumentStatus;
  paymentDeadline?: string;
  paidAmount?: number;
  grossAmount?: number;
  /** How a section document was linked */
  linkSource?: 'CODE' | 'SECTION_NIP' | 'UNIVERSITY_NIP' | 'BOTH_NIP' | 'CODE_AND_NIP';
  infoNote?: string;
  attachments?: SanitizedItemAttachment[];
  linkedTransactions?: LinkedTransactionSummary[];
}

export interface ScopedSectionItemsResult {
  balanceItems: ScopedContextItem[];
  documentItems: ScopedContextItem[];
}

export interface ScopedSubBudgetItemsResult {
  executionItems: ScopedContextItem[];
  infoItems: ScopedContextItem[];
  executionTotalPln: number;
}

/** Returns the lowercased set of budget codes belonging to a MeetingRecord (EVENT or GROUP). */
export function getSubBudgetTargetCodes(meeting: MeetingRecord): Set<string> {
  const targetCodes = new Set<string>();
  if (meeting.subBudgetKind === 'GROUP') {
    for (const ln of meeting.lines || []) {
      const c = (ln.code || '').trim().toLowerCase();
      if (c) targetCodes.add(c);
    }
  } else {
    const c = (meeting.code || '').trim().toLowerCase();
    if (c) targetCodes.add(c);
  }
  return targetCodes;
}

/**
 * Verifies whether `doc` legitimately belongs to a section context (either by budget code allocation
 * matching `sectionCode` or, for REVENUE documents, by matching section/university NIPs).
 */
export function doesDocumentBelongToSection(
  doc: DocumentRecord,
  sectionCode: string,
  sectionNips?: string[],
  universityNips?: string[]
): boolean {
  const codeLower = String(sectionCode || '').trim().toLowerCase();
  if (!codeLower || !doc) return false;
  if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') return false;

  const allocs = doc.codeAllocations || [];
  const matchedByCode = allocs.some((alloc) => {
    const allocCode = String(alloc?.linkedCode || alloc?.code || '').trim().toLowerCase();
    return allocCode === codeLower;
  });
  if (matchedByCode) return true;

  if (doc.documentType === 'REVENUE') {
    const nipSet = new Set([
      ...(sectionNips || []).map(normalizeNip).filter(Boolean),
      ...(universityNips || []).map(normalizeNip).filter(Boolean)
    ]);
    if (nipSet.size > 0) {
      const docNips = getDocTargetNips(doc);
      if (docNips.some((n) => nipSet.has(n))) {
        return true;
      }
    }
  }
  return false;
}

/** Verifies whether `del` is a delegation belonging to `sectionCode`. */
export function doesDelegationBelongToSection(del: any, sectionCode: string): boolean {
  const code = String(sectionCode || '').trim();
  if (!code || !del || del.subledgerType !== 'delegations') return false;
  return getSectionDelegationAmount(new DelegationRecord(del), code) > 0;
}

/** Verifies whether `doc` legitimately belongs to a sub-budget (`MeetingRecord`) context. */
export function doesDocumentBelongToSubBudget(doc: DocumentRecord, meeting: MeetingRecord): boolean {
  if (!doc || !meeting) return false;
  if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') return false;
  if (meeting.subBudgetKind === 'GROUP' && doc.documentType === 'REVENUE') return false;

  const targetCodes = getSubBudgetTargetCodes(meeting);
  if (targetCodes.size === 0) return false;

  const meetingYear = Number(meeting.year);
  if (Number.isFinite(meetingYear) && meetingYear > 0) {
    const recognitionDate = String(doc.saleDate || doc.issuedOn || '').substring(0, 10);
    if (recognitionDate && !recognitionDate.startsWith(String(meetingYear))) {
      return false;
    }
  }

  return (doc.codeAllocations || []).some((alloc) => {
    const c = String(alloc?.linkedCode || alloc?.code || '').trim().toLowerCase();
    return Boolean(c && targetCodes.has(c));
  });
}

/** Verifies whether `del` is a delegation legitimately belonging to a sub-budget (`MeetingRecord`). */
export function doesDelegationBelongToSubBudget(del: any, meeting: MeetingRecord): boolean {
  if (!del || !meeting || del.subledgerType !== 'delegations') return false;
  const targetCodes = getSubBudgetTargetCodes(meeting);
  if (targetCodes.size === 0) return false;

  const meetingYear = Number(meeting.year);
  const delYear = Number(del.year);
  if (Number.isFinite(meetingYear) && meetingYear > 0 && Number.isFinite(delYear) && delYear > 0 && delYear !== meetingYear) {
    return false;
  }

  const parsed = new DelegationRecord(del);
  const expCode = String(parsed.expensesBudgetCode || parsed.travelBudgetCode || '').trim().toLowerCase();
  const diemCode = String(parsed.diemsBudgetCode || parsed.diemBudgetCode || '').trim().toLowerCase();
  return Boolean((expCode && targetCodes.has(expCode)) || (diemCode && targetCodes.has(diemCode)));
}

export type SignAttachmentFn = (s3Key: string) => Promise<string | undefined>;

async function resolveAttachmentItems(
  rawAttachments: Array<any> | undefined,
  signUrlFn?: SignAttachmentFn
): Promise<SanitizedItemAttachment[] | undefined> {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return undefined;
  const resolved: SanitizedItemAttachment[] = [];
  for (const att of rawAttachments) {
    if (!att) continue;
    let url = att.url || '';
    if (att.s3Key && signUrlFn) {
      try {
        const signed = await signUrlFn(att.s3Key);
        if (signed) url = signed;
      } catch {
        // Keep existing URL fallback if signing fails
      }
    }
    if (url || att.s3Key) {
      resolved.push({
        fileName: att.fileName || att.name || 'document.pdf',
        contentType: att.contentType || 'application/pdf',
        url,
        ...(att.s3Key ? { s3Key: att.s3Key } : {})
      });
    }
  }
  return resolved.length > 0 ? resolved : undefined;
}

async function resolveDelegationAttachments(
  del: DelegationRecord,
  signUrlFn?: SignAttachmentFn
): Promise<SanitizedItemAttachment[] | undefined> {
  const raw: Array<any> = [];
  if (del.delegationFormAttachment) raw.push(del.delegationFormAttachment);
  if (Array.isArray(del.ticketAttachments)) raw.push(...del.ticketAttachments);
  if (Array.isArray(del.otherReceipts)) raw.push(...del.otherReceipts);
  return resolveAttachmentItems(raw, signUrlFn);
}

function getDocumentPaymentStatus(doc: DocumentRecord, isGrossMode: boolean): EvaluatedDocumentStatus {
  return evaluateDocumentReconciliation(doc, isGrossMode).status;
}

function getDocTargetNips(doc: DocumentRecord): string[] {
  const nips: string[] = [];
  const buyerNip = normalizeNip(doc.issuedToTaxId);
  if (buyerNip) nips.push(buyerNip);
  for (const tp of doc.thirdParties || []) {
    const tpNip = normalizeNip(tp.taxId);
    if (tpNip && !nips.includes(tpNip)) nips.push(tpNip);
  }
  return nips;
}

/**
 * Builds scoped, sanitized linked items for a Section Subaccount in a given year, separating
 * balance-affecting items (transactions, transfers, delegations) from informational documents/invoices
 * (code-allocated docs + NIP-matched revenue invoices).
 */
export async function buildScopedSectionItems(params: {
  year: number;
  section: SectionSubAccount;
  isGrossMode: boolean;
  fallbackEurRate?: number;
  transactions: BankTransactionRecord[];
  transfers: InternalTransfer[];
  delegations: DelegationRecord[];
  documents: DocumentRecord[];
  budget?: AnnualBudget | null;
  meetings?: MeetingRecord[];
  sections?: SectionSubAccount[];
  lang?: 'pl' | 'en';
  signUrlFn?: SignAttachmentFn;
}): Promise<ScopedSectionItemsResult> {
  const {
    year,
    section,
    isGrossMode,
    transactions,
    transfers,
    delegations,
    documents,
    budget,
    meetings,
    sections,
    lang = 'pl',
    signUrlFn
  } = params;
  const fallbackEurRate = Number(params.fallbackEurRate) || 1;
  const code = (section.sectionCode || '').trim();
  const codeLower = code.toLowerCase();
  const codeLabelMap = buildCodeLabelMap({
    budget,
    meetings,
    sections: sections && sections.length > 0 ? sections : [section]
  });

  const balanceItems: ScopedContextItem[] = [];
  const txMap = new Map<string, BankTransactionRecord>();
  for (const tx of transactions || []) {
    if (tx?.id) txMap.set(tx.id, tx);
  }
  const delegationPayoutTxIds = new Set<string>();
  for (const del of delegations || []) {
    if (del.payoutTxId) delegationPayoutTxIds.add(del.payoutTxId);
  }

  // 1. Direct Transactions (directCodeSplits matching code, or directBudgetCode without settlements)
  for (const tx of transactions || []) {
    const isInflow = (Number(tx.amount) || 0) >= 0;
    const flowType = isInflow ? 'REVENUE' : 'EXPENSE';
    const isEur = (tx.currency || 'PLN').toUpperCase() === 'EUR';
    const rate = isEur ? Number(tx.exchangeRate) || fallbackEurRate : 1;
    let matchedNativeAmt = 0;
    let matched = false;

    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        if ((sp.code || '').trim().toLowerCase() === codeLower) {
          matched = true;
          matchedNativeAmt = round2(matchedNativeAmt + Math.abs(Number(sp.amount) || 0));
        }
      }
    } else {
      const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);
      if (!hasSettlements && (tx.directBudgetCode || '').trim().toLowerCase() === codeLower) {
        matched = true;
        matchedNativeAmt = round2(Math.abs(Number(tx.amount) || 0));
      }
    }

    if (!matched || matchedNativeAmt === 0) continue;
    const plnAbs = round2(matchedNativeAmt * rate);
    const signedPln = isInflow ? plnAbs : -plnAbs;

    balanceItems.push({
      key: `TRANSACTION:${tx.id}`,
      id: tx.id,
      kind: 'TRANSACTION',
      flowType,
      date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
      title: tx.partyName || tx.transferTitle || tx.id,
      subtitle:
        tx.partyName && tx.transferTitle && tx.transferTitle !== tx.partyName
          ? tx.transferTitle
          : tx.notes || '',
      matchedCode: code,
      amountPln: signedPln,
      displayAmount: matchedNativeAmt,
      currency: isEur ? 'EUR' : 'PLN'
    });
  }

  // 2. Internal transfers
  for (const tr of transfers || []) {
    const fromCode = (tr.fromBudgetCode || tr.fromCode || '').trim();
    const toCode = (tr.toBudgetCode || tr.toCode || '').trim();
    const fromMatch = fromCode.toLowerCase() === codeLower;
    const toMatch = toCode.toLowerCase() === codeLower;
    if (!fromMatch && !toMatch) continue;

    const amt = round2(Number(tr.amount) || 0);
    if (!amt) continue;
    const netDelta = round2((toMatch ? amt : 0) - (fromMatch ? amt : 0));

    const fromLabel = resolveCodeLabel(codeLabelMap, fromCode, lang);
    const toLabel = resolveCodeLabel(codeLabelMap, toCode, lang);

    balanceItems.push({
      key: `TRANSFER:${tr.id}`,
      id: tr.id,
      kind: 'TRANSFER',
      flowType: netDelta >= 0 ? 'REVENUE' : 'EXPENSE',
      date: (tr.date || '').substring(0, 10),
      title: `${fromLabel} → ${toLabel}`,
      subtitle: tr.justification || '',
      matchedCode: code,
      amountPln: netDelta,
      displayAmount: amt,
      currency: 'PLN'
    });
  }

  // 3. Delegations
  for (const del of delegations || []) {
    const amt = getSectionDelegationAmount(del, code);
    if (!amt) continue;
    const delTitle =
      [del.delegationNumber || del.sequenceNumber, del.recipientName].filter(Boolean).join(' • ') || del.id;
    const [attachments, linkedTransactions] = await Promise.all([
      resolveDelegationAttachments(del, signUrlFn),
      Promise.resolve(extractDelegationLinkedTransactions(del, txMap))
    ]);
    balanceItems.push({
      key: `DELEGATION:${del.id}`,
      id: del.id,
      kind: 'DELEGATION',
      flowType: 'EXPENSE',
      date: (del.settledDate || del.startDate || del.receivedDate || '').substring(0, 10),
      title: delTitle,
      subtitle: [del.destination, del.purpose].filter(Boolean).join(' • '),
      matchedCode: code,
      amountPln: round2(-amt),
      displayAmount: amt,
      currency: 'PLN',
      attachments,
      linkedTransactions: linkedTransactions.length > 0 ? linkedTransactions : undefined
    });
  }

  // 4. Documents (coded documents enter balanceItems with linked txs; NIP-only invoices enter documentItems with linked txs)
  const sectionNipSet = new Set((section.sectionNips || []).map(normalizeNip).filter(Boolean));
  const universityNipSet = new Set((section.universityNips || []).map(normalizeNip).filter(Boolean));

  const documentItems: ScopedContextItem[] = [];
  const docMap = new Map<string, DocumentRecord>();
  for (const d of documents || []) {
    if (d?.id && !docMap.has(d.id)) docMap.set(d.id, d);
  }

  for (const doc of docMap.values()) {
    if (!isDocumentInSectionYear(doc, year)) continue;
    const recognitionDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);

    const docFlow: 'REVENUE' | 'EXPENSE' = doc.documentType === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
    const isEur = (doc.currency || 'PLN').toUpperCase() === 'EUR';
    const rate = isEur ? Number(doc.exchangeRate) || fallbackEurRate : 1;
    const allAllocs = doc.codeAllocations || [];

    let codeNativeAmt = 0;
    let codePlnAmt = 0;
    let matchedByCode = false;
    for (const alloc of allAllocs) {
      const allocCode = (alloc.linkedCode || alloc.code || '').trim().toLowerCase();
      if (allocCode !== codeLower) continue;
      const baseAmount = resolveSectionDocAllocationAmount(doc, alloc, isGrossMode);
      if (!baseAmount) continue;
      matchedByCode = true;
      codeNativeAmt = round2(codeNativeAmt + baseAmount);
      codePlnAmt = round2(codePlnAmt + baseAmount * rate);
    }

    const docNips = doc.documentType === 'REVENUE' ? getDocTargetNips(doc) : [];
    const matchesSecNip = docNips.some((n) => sectionNipSet.has(n));
    const matchesUniNip = docNips.some((n) => universityNipSet.has(n));
    const matchedByNip = matchesSecNip || matchesUniNip;

    if (!matchedByCode && !matchedByNip) continue;

    let linkSource: ScopedContextItem['linkSource'] = 'CODE';
    if (matchedByCode && matchedByNip) {
      linkSource = 'CODE_AND_NIP';
    } else if (matchesSecNip && matchesUniNip) {
      linkSource = 'BOTH_NIP';
    } else if (matchesSecNip) {
      linkSource = 'SECTION_NIP';
    } else if (matchesUniNip) {
      linkSource = 'UNIVERSITY_NIP';
    }

    const displayAmt = matchedByCode ? codeNativeAmt : round2(Number(doc.grossAmount) || 0);
    const amountPln = matchedByCode
      ? docFlow === 'REVENUE'
        ? codePlnAmt
        : -codePlnAmt
      : round2((Number(doc.grossAmount) || 0) * rate);

    const party = doc.documentType === 'REVENUE' ? doc.issuedTo || doc.issuedBy : doc.issuedBy;
    const [attachments, linkedTransactions] = await Promise.all([
      resolveAttachmentItems(doc.attachments, signUrlFn),
      Promise.resolve(extractDocumentLinkedTransactions(doc, txMap))
    ]);

    const item: ScopedContextItem = {
      key: `DOCUMENT:${doc.id}`,
      id: doc.id,
      kind: 'DOCUMENT',
      flowType: docFlow,
      date: recognitionDate,
      title: doc.invoiceNumber || doc.ksefNumber || doc.id,
      subtitle: [party, doc.notes].filter(Boolean).join(' • '),
      matchedCode: code,
      amountPln,
      displayAmount: displayAmt,
      currency: isEur ? 'EUR' : 'PLN',
      paymentStatus: getDocumentPaymentStatus(doc, isGrossMode),
      paymentDeadline: doc.paymentDeadline ? String(doc.paymentDeadline).substring(0, 10) : undefined,
      paidAmount: round2(Number(doc.paidAmount) || 0),
      grossAmount: round2(Number(doc.grossAmount) || 0),
      linkSource,
      attachments,
      linkedTransactions: linkedTransactions.length > 0 ? linkedTransactions : undefined
    };

    if (matchedByCode) {
      balanceItems.push(item);
    } else {
      documentItems.push(item);
    }
  }

  const byDateDesc = (a: ScopedContextItem, b: ScopedContextItem) => (b.date || '').localeCompare(a.date || '');
  const todayIso = getWarsawTodayIso();
  const isItemOverdue = (item: ScopedContextItem): boolean => {
    if (item.paymentStatus !== 'UNPAID' && item.paymentStatus !== 'PARTIALLY_PAID') return false;
    const deadline = (item.paymentDeadline || '').trim().substring(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(deadline) && deadline < todayIso;
  };
  balanceItems.sort(byDateDesc);
  documentItems.sort((a, b) => {
    const aOverdue = isItemOverdue(a) ? 1 : 0;
    const bOverdue = isItemOverdue(b) ? 1 : 0;
    if (aOverdue !== bOverdue) return bOverdue - aOverdue;
    return byDateDesc(a, b);
  });

  return { balanceItems, documentItems };
}

/**
 * Builds scoped, sanitized linked items for a sub-budget ('EVENT' or 'GROUP' child lines),
 * showing per-code split allocation amounts and presigned S3 document attachment links.
 */
export async function buildScopedSubBudgetItems(params: {
  year: number;
  meeting: MeetingRecord;
  isGrossMode: boolean;
  fallbackEurRate?: number;
  documents: DocumentRecord[];
  transactions: BankTransactionRecord[];
  delegations: DelegationRecord[];
  advances: AdvanceRecord[];
  fiscalReports: FiscalMonthlyReport[];
  transfers: InternalTransfer[];
  budget?: AnnualBudget | null;
  meetings?: MeetingRecord[];
  sections?: SectionSubAccount[];
  lang?: 'pl' | 'en';
  signUrlFn?: SignAttachmentFn;
}): Promise<ScopedSubBudgetItemsResult> {
  const {
    year,
    meeting,
    isGrossMode,
    documents,
    transactions,
    delegations,
    advances,
    fiscalReports,
    transfers,
    budget,
    meetings,
    sections,
    lang = 'pl',
    signUrlFn
  } = params;
  const fallbackEurRate = Number(params.fallbackEurRate) || 1;
  const yearPrefix = String(year);
  const codeLabelMap = buildCodeLabelMap({
    budget,
    meetings: meetings && meetings.length > 0 ? meetings : [meeting],
    sections
  });
  const subTxMap = new Map<string, BankTransactionRecord>();
  for (const tx of transactions || []) {
    if (tx?.id) subTxMap.set(tx.id, tx);
  }

  const isGroup = meeting.subBudgetKind === 'GROUP';
  const targetCodes = new Map<string, string>();
  if (isGroup) {
    for (const ln of meeting.lines || []) {
      const c = (ln.code || '').trim();
      if (c) targetCodes.set(c.toLowerCase(), c);
    }
  } else {
    const c = (meeting.code || '').trim();
    if (c) targetCodes.set(c.toLowerCase(), c);
  }

  const matchTargetCode = (rawCode: string | undefined): string | null => {
    const key = (rawCode || '').trim().toLowerCase();
    if (!key) return null;
    return targetCodes.get(key) || null;
  };

  const executionItems: ScopedContextItem[] = [];
  const executionTxIds = new Set<string>();
  const settlementTxContexts = new Map<string, string[]>();

  const trackSettlementTx = (txId: string | undefined, label: string) => {
    if (!txId) return;
    const list = settlementTxContexts.get(txId) || [];
    if (label && !list.includes(label)) list.push(label);
    settlementTxContexts.set(txId, list);
  };

  // 1. Documents
  const docMap = new Map<string, DocumentRecord>();
  for (const d of documents || []) {
    if (d?.id && !docMap.has(d.id)) docMap.set(d.id, d);
  }
  for (const doc of docMap.values()) {
    if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
    const recognitionDate = (doc.saleDate || doc.issuedOn || '').substring(0, 10);
    if (!recognitionDate.startsWith(yearPrefix)) continue;

    const docFlow: 'REVENUE' | 'EXPENSE' = doc.documentType === 'REVENUE' ? 'REVENUE' : 'EXPENSE';
    if (isGroup && docFlow === 'REVENUE') continue; // Operational budgets track expenses only

    const isEur = (doc.currency || 'PLN').toUpperCase() === 'EUR';
    const rate = isEur ? Number(doc.exchangeRate) || fallbackEurRate : 1;
    const useGross = isGrossMode || (doc.documentType !== 'REVENUE' && doc.isVatDeductible === false);
    const allAllocs = doc.codeAllocations || [];

    let docNativeAmt = 0;
    let docExecPln = 0;
    let firstMatchedCode = '';
    for (const alloc of allAllocs) {
      const matched = matchTargetCode(alloc.linkedCode || alloc.code);
      if (!matched) continue;
      const baseAmount = resolveCodeAllocationAmount(doc.grossAmount, doc.netAmount || 0, allAllocs, alloc, useGross);
      if (!baseAmount) continue;
      if (!firstMatchedCode) firstMatchedCode = matched;
      docNativeAmt = round2(docNativeAmt + baseAmount);
      const signed = isGroup ? baseAmount * rate : docFlow === 'REVENUE' ? baseAmount * rate : -(baseAmount * rate);
      docExecPln = round2(docExecPln + signed);
    }

    if (!firstMatchedCode) continue;

    const party = doc.documentType === 'REVENUE' ? doc.issuedTo || doc.issuedBy : doc.issuedBy;
    const docTitle = doc.invoiceNumber || doc.ksefNumber || doc.id;
    const attachments = await resolveAttachmentItems(doc.attachments, signUrlFn);
    const linkedTransactions = extractDocumentLinkedTransactions(doc, subTxMap);

    executionItems.push({
      key: `DOCUMENT:${doc.id}`,
      id: doc.id,
      kind: 'DOCUMENT',
      flowType: docFlow,
      date: recognitionDate,
      title: docTitle,
      subtitle: [party, doc.notes].filter(Boolean).join(' • '),
      matchedCode: firstMatchedCode,
      amountPln: docExecPln,
      displayAmount: docNativeAmt,
      currency: isEur ? 'EUR' : 'PLN',
      paymentStatus: getDocumentPaymentStatus(doc, isGrossMode),
      paymentDeadline: doc.paymentDeadline ? String(doc.paymentDeadline).substring(0, 10) : undefined,
      paidAmount: round2(Number(doc.paidAmount) || 0),
      grossAmount: round2(Number(doc.grossAmount) || 0),
      attachments,
      linkedTransactions: linkedTransactions.length > 0 ? linkedTransactions : undefined
    });

    for (const lt of doc.linkedTransactions || []) {
      trackSettlementTx(lt.txId, docTitle);
    }
  }

  // 2. Fiscal Daily Reports (EVENT revenues only)
  if (!isGroup) {
    for (const rep of fiscalReports || []) {
      for (const dr of rep.dailyReports || []) {
        const drDate = (dr.saleDate || dr.printDate || '').substring(0, 10);
        if (drDate && !drDate.startsWith(yearPrefix)) continue;

        const allocs = dr.codeAllocations || [];
        let drPln = 0;
        let firstMatchedCode = '';
        for (const alloc of allocs) {
          const matched = matchTargetCode(alloc.linkedCode || alloc.code);
          if (!matched) continue;
          const baseAmount = resolveCodeAllocationAmount(dr.grossAmount, dr.netAmount || 0, allocs, alloc, isGrossMode);
          if (!baseAmount) continue;
          if (!firstMatchedCode) firstMatchedCode = matched;
          drPln = round2(drPln + baseAmount);
        }
        if (!firstMatchedCode) continue;

        const drNum = dr.reportNumber || dr.dailyReportNumber || dr.id;
        const label = `${lang === 'en' ? 'Report' : 'Raport'} ${drNum}`;
        executionItems.push({
          key: `FISCAL_DAILY:${rep.id}::${dr.id}`,
          id: `${rep.id}::${dr.id}`,
          kind: 'FISCAL_DAILY',
          flowType: 'REVENUE',
          date: drDate || `${rep.monthKey || `${year}-01`}-01`,
          title: label,
          subtitle: [rep.monthKey, dr.notes].filter(Boolean).join(' • '),
          matchedCode: firstMatchedCode,
          amountPln: drPln,
          displayAmount: drPln,
          currency: 'PLN'
        });

        for (const lt of dr.linkedTransactions || []) {
          trackSettlementTx(lt.txId, label);
        }
      }
    }
  }

  // 3. Delegations
  const delegationPayoutTxIds = new Set<string>();
  for (const del of delegations || []) {
    if (del.payoutTxId) delegationPayoutTxIds.add(del.payoutTxId);

    const expAmount = getDelegationCostsAmount(del);
    const expCode = matchTargetCode(del.expensesBudgetCode || del.travelBudgetCode);
    const diemAmount = round2(Number(del.diemAmount) || 0);
    const diemCode = matchTargetCode(del.diemsBudgetCode || del.diemBudgetCode);

    let totalAmt = 0;
    const parts: string[] = [];
    if (expCode && expAmount !== 0) {
      totalAmt = round2(totalAmt + expAmount);
      parts.push(`${lang === 'en' ? 'Costs' : 'Koszty'}: ${expAmount.toFixed(2)} PLN`);
    }
    if (diemCode && diemAmount !== 0) {
      totalAmt = round2(totalAmt + diemAmount);
      parts.push(`${lang === 'en' ? 'Diems' : 'Diety'}: ${diemAmount.toFixed(2)} PLN`);
    }
    if (!expCode && !diemCode) continue;

    const delTitle =
      [del.delegationNumber || del.sequenceNumber, del.recipientName].filter(Boolean).join(' • ') || del.id;
    const attachments = await resolveDelegationAttachments(del, signUrlFn);
    const linkedTransactions = extractDelegationLinkedTransactions(del, subTxMap);
    executionItems.push({
      key: `DELEGATION:${del.id}`,
      id: del.id,
      kind: 'DELEGATION',
      flowType: 'EXPENSE',
      date: (del.settledDate || del.startDate || del.receivedDate || '').substring(0, 10),
      title: delTitle,
      subtitle: [del.destination, ...parts].filter(Boolean).join(' • '),
      matchedCode: (expCode || diemCode)!,
      amountPln: isGroup ? totalAmt : -totalAmt,
      displayAmount: totalAmt,
      currency: 'PLN',
      attachments,
      linkedTransactions: linkedTransactions.length > 0 ? linkedTransactions : undefined
    });

    if (del.payoutTxId) {
      trackSettlementTx(del.payoutTxId, delTitle);
    }
  }

  // 4. Direct-coded Bank Transactions
  for (const tx of transactions || []) {
    const txFlow: 'REVENUE' | 'EXPENSE' = (Number(tx.amount) || 0) >= 0 ? 'REVENUE' : 'EXPENSE';
    if (isGroup && txFlow === 'REVENUE') continue;
    const isEur = (tx.currency || 'PLN').toUpperCase() === 'EUR';
    const rate = isEur ? Number(tx.exchangeRate) || fallbackEurRate : 1;
    const hasSettlements = Boolean(tx.settlements && tx.settlements.length > 0) || delegationPayoutTxIds.has(tx.id);

    let txNativeAmt = 0;
    let txExecPln = 0;
    let firstMatchedCode = '';

    if (tx.directCodeSplits && tx.directCodeSplits.length > 0) {
      for (const sp of tx.directCodeSplits) {
        const spAmt = Math.abs(Number(sp.amount) || 0);
        const matched = spAmt > 0 ? matchTargetCode(sp.code) : null;
        if (!matched) continue;
        if (!firstMatchedCode) firstMatchedCode = matched;
        txNativeAmt = round2(txNativeAmt + spAmt);
        const signed = isGroup ? spAmt * rate : txFlow === 'REVENUE' ? spAmt * rate : -(spAmt * rate);
        txExecPln = round2(txExecPln + signed);
      }
    } else if (!hasSettlements && tx.directBudgetCode) {
      const txAmt = Math.abs(Number(tx.amount) || 0);
      const matched = txAmt > 0 ? matchTargetCode(tx.directBudgetCode) : null;
      if (matched) {
        firstMatchedCode = matched;
        txNativeAmt = round2(txAmt);
        txExecPln = round2(isGroup ? txAmt * rate : txFlow === 'REVENUE' ? txAmt * rate : -(txAmt * rate));
      }
    }

    if (!firstMatchedCode) continue;
    executionTxIds.add(tx.id);
    executionItems.push({
      key: `TRANSACTION:${tx.id}`,
      id: tx.id,
      kind: 'TRANSACTION',
      flowType: txFlow,
      date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
      title: tx.partyName || tx.transferTitle || tx.id,
      subtitle:
        tx.partyName && tx.transferTitle && tx.transferTitle !== tx.partyName
          ? tx.transferTitle
          : tx.notes || '',
      matchedCode: firstMatchedCode,
      amountPln: txExecPln,
      displayAmount: txNativeAmt,
      currency: isEur ? 'EUR' : 'PLN'
    });
  }

  // 5. Internal Transfers
  for (const tr of transfers || []) {
    const amt = round2(Number(tr.amount) || 0);
    if (!amt) continue;
    const fromCode = matchTargetCode(tr.fromBudgetCode || tr.fromCode);
    const toCode = isGroup ? null : matchTargetCode(tr.toBudgetCode || tr.toCode);
    if (!fromCode && !toCode) continue;

    const netDelta = isGroup
      ? amt
      : round2((toCode ? amt : 0) - (fromCode ? amt : 0));

    const rawFromCode = tr.fromBudgetCode || tr.fromCode || '';
    const rawToCode = tr.toBudgetCode || tr.toCode || '';
    const fromLabel = resolveCodeLabel(codeLabelMap, rawFromCode, lang);
    const toLabel = resolveCodeLabel(codeLabelMap, rawToCode, lang);

    executionItems.push({
      key: `TRANSFER:${tr.id}`,
      id: tr.id,
      kind: 'TRANSFER',
      flowType: isGroup ? 'EXPENSE' : netDelta >= 0 ? 'REVENUE' : 'EXPENSE',
      date: (tr.date || '').substring(0, 10),
      title: `${fromLabel} → ${toLabel}`,
      subtitle: tr.justification || '',
      matchedCode: (toCode || fromCode)!,
      amountPln: netDelta,
      displayAmount: amt,
      currency: 'PLN'
    });
  }

  // 6. Informational items (advances & settlement transactions)
  const infoItems: ScopedContextItem[] = [];
  for (const adv of advances || []) {
    const matched = matchTargetCode(adv.budgetCode);
    if (!matched) continue;
    infoItems.push({
      key: `ADVANCE:${adv.id}`,
      id: adv.id,
      kind: 'ADVANCE',
      flowType: 'INFO',
      date: (adv.payoutDate || adv.settledDate || '').substring(0, 10),
      title: `${adv.advanceNumber || adv.id} • ${adv.recipientName || ''}`.trim(),
      subtitle: adv.purpose || '',
      matchedCode: matched,
      amountPln: 0,
      displayAmount: round2(Number(adv.payoutGrossAmount) || 0),
      currency: (adv.currency || 'PLN').toUpperCase() === 'EUR' ? 'EUR' : 'PLN',
      infoNote: 'ADVANCE_INFO'
    });
  }

  for (const tx of transactions || []) {
    if (executionTxIds.has(tx.id)) continue;
    const contexts = settlementTxContexts.get(tx.id);
    if (!contexts || contexts.length === 0) continue;
    const isEur = (tx.currency || 'PLN').toUpperCase() === 'EUR';
    infoItems.push({
      key: `TRANSACTION_SETTLEMENT:${tx.id}`,
      id: tx.id,
      kind: 'TRANSACTION',
      flowType: 'INFO',
      date: (tx.bookingDate || tx.operationDate || '').substring(0, 10),
      title: tx.partyName || tx.transferTitle || tx.id,
      subtitle: [
        tx.transferTitle && tx.transferTitle !== tx.partyName ? tx.transferTitle : '',
        contexts.join(', ')
      ]
        .filter(Boolean)
        .join(' • '),
      matchedCode: targetCodes.values().next().value || '',
      amountPln: 0,
      displayAmount: round2(Math.abs(Number(tx.amount) || 0)),
      currency: isEur ? 'EUR' : 'PLN',
      infoNote: 'SETTLEMENT_TX_INFO'
    });
  }

  const byDateDesc = (a: ScopedContextItem, b: ScopedContextItem) => (b.date || '').localeCompare(a.date || '');
  executionItems.sort(byDateDesc);
  infoItems.sort(byDateDesc);

  const executionTotalPln = round2(executionItems.reduce((sum, it) => sum + (Number(it.amountPln) || 0), 0));

  return {
    executionItems,
    infoItems,
    executionTotalPln
  };
}
