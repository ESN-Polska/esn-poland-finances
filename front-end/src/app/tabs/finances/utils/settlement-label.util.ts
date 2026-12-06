import { TranslateService } from '@ngx-translate/core';
import { TransactionSettlementTargetType } from '@models/cashflow-transaction.model';
import { normalizeSearchText } from '@models/search.util';

/**
 * Checks whether a bank transfer title contains a document or subledger identifier
 * using normalized substring matching (ignoring punctuation/diacritics for 4+ char IDs).
 */
export function doesTransferTitleMatchIdentifier(
  transferTitle: string | undefined,
  ...identifiers: (string | undefined | null)[]
): boolean {
  const rawTitle = (transferTitle || '').trim();
  if (!rawTitle) return false;

  const titleNorm = normalizeSearchText(rawTitle);
  const titleCompact = titleNorm.replace(/[^a-z0-9]/g, '');

  for (const rawId of identifiers) {
    const trimmed = (rawId || '').trim();
    if (!trimmed) continue;

    const docNorm = normalizeSearchText(trimmed);
    if (docNorm.length >= 3 && titleNorm.includes(docNorm)) {
      return true;
    }
    const docCompact = docNorm.replace(/[^a-z0-9]/g, '');
    if (docCompact.length >= 4 && titleCompact.includes(docCompact)) {
      return true;
    }
  }
  return false;
}

/**
 * Bidirectional counterparty name similarity check using the leading normalized prefix.
 */
export function doesPartyNameMatch(partyA: string | undefined, partyB: string | undefined): boolean {
  const a = normalizeSearchText(partyA || '');
  const b = normalizeSearchText(partyB || '');
  if (a.length < 3 || b.length < 3) return false;
  return a.includes(b.slice(0, 8)) || b.includes(a.slice(0, 8));
}

/**
 * Normalizes a persisted or candidate settlement target label (e.g. "Zaliczka 01/2026" or "Advance 01/2026")
 * into the active UI language without mutating stored database records.
 */
export function localizeSettlementTargetLabel(
  targetType: TransactionSettlementTargetType | string | undefined,
  targetLabel: string | undefined,
  translate: TranslateService
): string {
  const raw = (targetLabel || '').trim();
  if (!raw) return '';

  const replacePrefix = (pattern: RegExp, exactPattern: RegExp, translationKey: string): string | null => {
    if (exactPattern.test(raw)) {
      return translate.instant(translationKey);
    }
    const match = raw.match(pattern);
    if (match && match[1]) {
      return `${translate.instant(translationKey)} ${match[1].trim()}`;
    }
    return null;
  };

  if (!targetType || targetType === 'ADVANCE') {
    const localized = replacePrefix(/^(?:Zaliczka|Advance)\s+(.+)$/i, /^(?:Zaliczka|Advance)$/i, 'COMMON.ADVANCE');
    if (localized !== null) return localized;
  }

  if (!targetType || targetType === 'DELEGATION') {
    const localized = replacePrefix(
      /^(?:Delegacja|Delegation)\s+(.+)$/i,
      /^(?:Delegacja|Delegation)$/i,
      'FINANCES.TRANSACTIONS.TYPE_DELEGATION'
    );
    if (localized !== null) return localized;
  }

  if (!targetType || targetType === 'FISCAL_DAILY_REPORT') {
    const localized = replacePrefix(/^(?:Raport|Report)\s+(.+)$/i, /^(?:Raport|Report)$/i, 'COMMON.REPORT_SHORT');
    if (localized !== null) return localized;
  }

  return raw;
}

/**
 * Normalizes stored settlement note role prefixes (e.g. "Wypłata • ...", "Zwrot • ...", "Dopłata • ...")
 * into the active UI language for advance-linked bank settlements.
 */
export function localizeSettlementNotes(
  targetType: TransactionSettlementTargetType | string | undefined,
  notes: string | undefined,
  translate: TranslateService
): string {
  const raw = (notes || '').trim();
  if (!raw) return '';
  if (targetType && targetType !== 'ADVANCE') return raw;

  const parts = raw.split(' • ');
  const head = (parts[0] || '').trim().toLowerCase();
  let headKey: string | null = null;
  if (head === 'wypłata' || head === 'payout') {
    headKey = 'FINANCES.TRANSACTIONS.ADVANCE_ROLE_PAYOUT';
  } else if (head === 'dopłata' || head === 'top-up') {
    headKey = 'FINANCES.ADVANCES.OP_TOP_UP';
  } else if (head === 'zwrot' || head === 'return') {
    headKey = 'FINANCES.ADVANCES.OP_RETURN';
  }

  if (!headKey) return raw;
  parts[0] = translate.instant(headKey);
  return parts.join(' • ');
}
