import { DocumentRecord, round2 } from './accounting-document.model';
import {
  DEFAULT_OVERDUE_REMINDER_GRACE_DAYS,
  DEFAULT_OVERDUE_REMINDER_TEMPLATE,
  normalizeOverdueReminderSnippets,
  OverdueReminderSnippets
} from './configurations.model';
import { computeRemainingDocumentNativeAmount } from './section-execution.util';

export type OverdueReminderDocMatchType = 'SECTION' | 'UNIVERSITY' | 'BOTH';

export interface OverdueReminderInput {
  sectionName: string;
  docs: DocumentRecord[];
  matchTypeResolver?: (doc: DocumentRecord) => OverdueReminderDocMatchType;
  isGrossMode?: boolean;
  template?: string;
  snippets?: Partial<OverdueReminderSnippets>;
  graceDays?: number;
  todayIso: string;
  appTitleEN?: string;
  appTitlePL?: string;
  mySectionUrl?: string;
}

export interface OverdueReminderResult {
  message: string;
  overdueCount: number;
  graceDays: number;
  deadlineDate: string;
  totalsByCurrency: Array<{ currency: 'PLN' | 'EUR'; amount: number }>;
}

/**
 * Formats an ISO date string (YYYY-MM-DD...) as DD.MM.YYYY for reminder copy.
 */
export function formatReminderDate(rawDate: string | undefined): string {
  const clean = String(rawDate || '').trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!m) return clean;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

/**
 * Adds calendar days to a YYYY-MM-DD string using pure UTC date math.
 */
export function addDaysToIsoDate(isoDate: string, days: number): string {
  const clean = String(isoDate || '').trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!m) return clean;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const safeDays = Number.isFinite(days) ? Math.floor(days) : 0;
  const dt = new Date(Date.UTC(y, mo - 1, d + safeDays));
  const outY = dt.getUTCFullYear();
  const outM = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const outD = String(dt.getUTCDate()).padStart(2, '0');
  return `${outY}-${outM}-${outD}`;
}

/**
 * Formats a currency amount using plain spaces for thousands and comma decimals (e.g. `1 234,56 PLN`).
 */
export function formatReminderAmount(amount: number, currency: 'PLN' | 'EUR'): string {
  const safe = round2(Number(amount) || 0);
  const absFixed = Math.abs(safe).toFixed(2);
  const [intPart, decPart] = absFixed.split('.');
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const sign = safe < 0 ? '-' : '';
  return `${sign}${groupedInt},${decPart} ${currency}`;
}

function applyTemplatePlaceholders(template: string, values: Record<string, string>): string {
  let out = template;
  for (const [key, val] of Object.entries(values)) {
    const pattern = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g');
    out = out.replace(pattern, () => val);
  }
  return out;
}

function formatOptionalInlineSuffix(rendered: string): string {
  if (!rendered.trim()) return '';
  return /^\s/.test(rendered) ? rendered : ` ${rendered}`;
}

/**
 * Renders a ready-to-copy payment reminder message from the configured template and overdue section documents.
 */
export function buildOverduePaymentReminder(input: OverdueReminderInput): OverdueReminderResult {
  const rawGrace = Number(input.graceDays);
  const graceDays =
    Number.isFinite(rawGrace) && rawGrace >= 0
      ? Math.floor(rawGrace)
      : DEFAULT_OVERDUE_REMINDER_GRACE_DAYS;

  const snippets = normalizeOverdueReminderSnippets(input.snippets);

  const todayIso = String(input.todayIso || '').trim().slice(0, 10);
  const deadlineIso = addDaysToIsoDate(todayIso, graceDays);
  const deadlineDate = formatReminderDate(deadlineIso);

  const sortedDocs = [...(input.docs || [])].sort((a, b) => {
    const dueCmp = String(a.paymentDeadline || '').localeCompare(String(b.paymentDeadline || ''));
    if (dueCmp !== 0) return dueCmp;
    const issuedCmp = String(a.issuedOn || '').localeCompare(String(b.issuedOn || ''));
    if (issuedCmp !== 0) return issuedCmp;
    return String(a.invoiceNumber || '').localeCompare(String(b.invoiceNumber || ''));
  });

  const isGross = Boolean(input.isGrossMode);
  const currencyTotals = new Map<'PLN' | 'EUR', number>();
  const lineEntries: Array<{
    docNum: string;
    issued: string;
    due: string;
    remainingFormatted: string;
    grossFormatted: string;
    paidFormatted: string;
    issuedTo: string;
    partialNote: string;
    universityNote: string;
  }> = [];

  for (const doc of sortedDocs) {
    const breakdown = computeRemainingDocumentNativeAmount(doc, isGross);
    const payable = breakdown.nativeRemaining > 0 ? breakdown.nativeRemaining : breakdown.effectiveGross;
    currencyTotals.set(
      breakdown.currency,
      round2((currencyTotals.get(breakdown.currency) || 0) + payable)
    );
    const matchType = input.matchTypeResolver ? input.matchTypeResolver(doc) : 'SECTION';
    const remainingFormatted = formatReminderAmount(payable, breakdown.currency);
    const grossFormatted = formatReminderAmount(breakdown.effectiveGross, breakdown.currency);
    const paidFormatted = formatReminderAmount(breakdown.effectivePaid, breakdown.currency);
    const issuedTo = String(doc.issuedTo || '').trim();

    const partialNote =
      breakdown.isPartiallyPaid && snippets.partialPaymentNote.trim()
        ? formatOptionalInlineSuffix(
            applyTemplatePlaceholders(snippets.partialPaymentNote, {
              remainingAmount: remainingFormatted,
              grossAmount: grossFormatted,
              paidAmount: paidFormatted
            })
          )
        : '';

    const universityNote =
      matchType === 'UNIVERSITY' && snippets.universityMatchNote.trim()
        ? formatOptionalInlineSuffix(
            applyTemplatePlaceholders(snippets.universityMatchNote, {
              issuedTo
            })
          )
        : '';

    lineEntries.push({
      docNum: String(doc.invoiceNumber || doc.id || '—').trim(),
      issued: formatReminderDate(doc.issuedOn) || '—',
      due: formatReminderDate(doc.paymentDeadline) || '—',
      remainingFormatted,
      grossFormatted,
      paidFormatted,
      issuedTo,
      partialNote,
      universityNote
    });
  }

  const totalsByCurrency: Array<{ currency: 'PLN' | 'EUR'; amount: number }> = [];
  if (currencyTotals.has('PLN')) {
    totalsByCurrency.push({ currency: 'PLN', amount: currencyTotals.get('PLN')! });
  }
  if (currencyTotals.has('EUR')) {
    totalsByCurrency.push({ currency: 'EUR', amount: currencyTotals.get('EUR')! });
  }
  if (totalsByCurrency.length === 0) {
    totalsByCurrency.push({ currency: 'PLN', amount: 0 });
  }

  const overdueAmount = totalsByCurrency
    .map((entry) => formatReminderAmount(entry.amount, entry.currency))
    .join(' + ');

  const renderLineEntry = (formatStr: string, e: (typeof lineEntries)[number]): string =>
    applyTemplatePlaceholders(formatStr, {
      invoiceNumber: e.docNum,
      issuedDate: e.issued,
      dueDate: e.due,
      remainingAmount: e.remainingFormatted,
      grossAmount: e.grossFormatted,
      paidAmount: e.paidFormatted,
      issuedTo: e.issuedTo,
      partialNote: e.partialNote,
      universityNote: e.universityNote
    });

  let invoicesDetails = '';
  const isMulti = lineEntries.length > 1;
  if (lineEntries.length === 1) {
    invoicesDetails = renderLineEntry(snippets.singleInvoiceFormat, lineEntries[0]);
  } else if (isMulti) {
    const header = applyTemplatePlaceholders(snippets.multiInvoicesHeader, {
      overdueCount: String(lineEntries.length),
      overdueAmount
    });
    const bullets = lineEntries.map((e) => renderLineEntry(snippets.multiInvoiceItemFormat, e));
    invoicesDetails = header.trim() ? `${header}\n${bullets.join('\n')}` : bullets.join('\n');
  }

  const baseTemplate =
    typeof input.template === 'string' && input.template.trim().length > 0
      ? input.template
      : DEFAULT_OVERDUE_REMINDER_TEMPLATE;

  let rendered = baseTemplate;
  if (isMulti) {
    // Avoid an awkward orphan period directly after a multi-line bullet list.
    rendered = rendered.replace(/\{\{\s*invoicesDetails\s*\}\}\./g, () => invoicesDetails);
  }

  rendered = applyTemplatePlaceholders(rendered, {
    sectionName: String(input.sectionName || '').trim(),
    overdueAmount,
    overdueCount: String(lineEntries.length),
    graceDays: String(graceDays),
    deadlineDate,
    invoiceReference:
      lineEntries.length === 1
        ? snippets.invoiceReferenceSingular
        : snippets.invoiceReferencePlural,
    invoicesDetails,
    appTitleEN: String(input.appTitleEN || '').trim() || 'ESN Poland Finances app',
    appTitlePL: String(input.appTitlePL || '').trim() || 'ESN Poland Finances app',
    mySectionUrl: String(input.mySectionUrl || '').trim()
  });

  return {
    message: rendered,
    overdueCount: lineEntries.length,
    graceDays,
    deadlineDate,
    totalsByCurrency
  };
}
