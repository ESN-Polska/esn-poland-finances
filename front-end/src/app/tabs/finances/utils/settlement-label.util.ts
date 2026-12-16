import { TranslateService } from '@ngx-translate/core';
import { TransactionSettlementTargetType } from '@models/cashflow-transaction.model';
import {
  doesPartyNameMatch,
  doesTransferTitleMatchIdentifier
} from './transaction-document-match.util';

export { doesPartyNameMatch, doesTransferTitleMatchIdentifier };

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

  if (!targetType || targetType === 'BANK_TRANSACTION') {
    const localized = replacePrefix(
      /^(?:Transakcja|Transaction)\s+(.+)$/i,
      /^(?:Transakcja|Transaction)$/i,
      'FINANCES.TRANSACTIONS.TYPE_TRANSACTION'
    );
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
