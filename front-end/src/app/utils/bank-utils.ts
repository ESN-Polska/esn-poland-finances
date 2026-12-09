/**
 * Utility functions for bank account and IBAN formatting and validation.
 */

/**
 * Formats a 26-digit Polish domestic bank account number (NRB format: 2 + 6*4 digits).
 * e.g. "52114020040000370278113216" -> "52 1140 2004 0000 3702 7811 3216"
 */
export function formatDomesticAccount(value: string | null | undefined): string {
  if (!value) return '';
  const digits = String(value).replace(/\D/g, '').slice(0, 26);
  if (digits.length <= 2) return digits;
  const firstTwo = digits.slice(0, 2);
  const rest = digits.slice(2);
  const restGroups = rest.match(/.{1,4}/g);
  return restGroups ? `${firstTwo} ${restGroups.join(' ')}` : firstTwo;
}

/**
 * Formats an international IBAN into standard 4-character blocks.
 * e.g. "PL52114020040000370278113216" -> "PL52 1140 2004 0000 3702 7811 3216"
 * or "DE89370400440532013000" -> "DE89 3704 0044 0532 0130 00"
 */
export function formatInternationalIban(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = String(value).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 34);
  return cleaned.match(/.{1,4}/g)?.join(' ') || cleaned;
}

/**
 * Formats an account number depending on whether it's domestic or international.
 */
export function formatIban(value: string | null | undefined, forceType?: 'DOMESTIC' | 'INTERNATIONAL'): string {
  if (!value) return '';
  const type = forceType || (
    /^[A-Za-z]{2}/.test(String(value).trim()) && !String(value).trim().toUpperCase().startsWith('PL')
      ? 'INTERNATIONAL'
      : 'DOMESTIC'
  );
  if (type === 'DOMESTIC') {
    return formatDomesticAccount(value);
  }
  return formatInternationalIban(value);
}

/**
 * Formats an account number for display (e.g. in view / payouts tables).
 */
export function formatIbanDisplay(val: string | null | undefined, isDomestic?: boolean): string {
  if (!val) return '—';
  const trimmed = String(val).trim();
  if (!trimmed) return '—';
  const clean = trimmed.replace(/\s+/g, '');
  if (isDomestic !== undefined) {
    return isDomestic ? formatDomesticAccount(clean) : formatInternationalIban(clean);
  }
  // Auto-detect: if starts with non-PL letters, international; if 26 digits or PL + 26 digits, domestic
  if (/^[A-Za-z]{2}/.test(clean) && !clean.toUpperCase().startsWith('PL')) {
    return formatInternationalIban(clean);
  }
  const digitsOnly = clean.replace(/\D/g, '');
  if (digitsOnly.length === 26) {
    return formatDomesticAccount(clean);
  }
  return formatInternationalIban(clean);
}

export function formatSwift(value: string | null | undefined): string {
  if (!value) return '';
  return String(value).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 11);
}

export function isValidDomesticAccount(val: string | null | undefined): boolean {
  const clean = (val || '').replace(/\D/g, '');
  return clean.length === 26;
}

export function isValidInternationalIban(val: string | null | undefined): boolean {
  const clean = (val || '').replace(/\s+/g, '').toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{13,32}$/.test(clean);
}

export function isValidSwift(val: string | null | undefined): boolean {
  const clean = (val || '').replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9]{8}$|^[A-Z0-9]{11}$/.test(clean);
}

export function isValidAccountHolderName(val: string | null | undefined): boolean {
  const trimmed = (val || '').trim();
  return trimmed.length >= 2 && /[a-zA-ZąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/.test(trimmed);
}

export function isValidBankAccountNumber(
  val: string | null | undefined,
  type: 'DOMESTIC' | 'INTERNATIONAL'
): boolean {
  if (!val?.trim()) return false;
  return type === 'DOMESTIC' ? isValidDomesticAccount(val) : isValidInternationalIban(val);
}

export function detectBankAccountType(
  iban?: string | null,
  swiftBic?: string | null,
  explicit?: string | null
): 'DOMESTIC' | 'INTERNATIONAL' {
  if (explicit === 'DOMESTIC' || explicit === 'INTERNATIONAL') {
    return explicit;
  }
  const cleanIban = normalizeIbanForComparison(iban);
  const cleanSwift = String(swiftBic || '').trim();
  if (cleanSwift || (/^[A-Z]{2}/.test(cleanIban) && !cleanIban.startsWith('PL'))) {
    return 'INTERNATIONAL';
  }
  return 'DOMESTIC';
}

export function normalizeIbanForComparison(val: string | null | undefined): string {
  return String(val || '').replace(/\s+/g, '').toUpperCase();
}

export function getAccountIbanSuffix(iban: string | null | undefined, length = 4): string {
  const clean = normalizeIbanForComparison(iban);
  if (!clean) return '';
  return clean.length > length ? `•••• ${clean.slice(-length)}` : clean;
}

export function generateBankAccountId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `acc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

export function getBankAccountInputMaxLength(type: 'DOMESTIC' | 'INTERNATIONAL'): number {
  return type === 'DOMESTIC' ? 32 : 42;
}

/**
 * Prevents typing non-permitted characters or exceeding max account length
 * (26 digits for DOMESTIC, 34 alphanumeric chars for INTERNATIONAL).
 */
export function guardBankAccountBeforeInput(
  event: Event,
  type: 'DOMESTIC' | 'INTERNATIONAL'
): void {
  const inputEvent = event as InputEvent;
  if (!inputEvent || inputEvent.inputType !== 'insertText' || inputEvent.data == null) {
    return;
  }

  const target = inputEvent.target as HTMLInputElement | null;
  if (!target) return;

  const isDomestic = type === 'DOMESTIC';
  const cleanInserted = isDomestic
    ? inputEvent.data.replace(/\D/g, '')
    : inputEvent.data.toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (!cleanInserted || cleanInserted.length !== inputEvent.data.replace(/\s+/g, '').length) {
    inputEvent.preventDefault();
    return;
  }

  const value = target.value || '';
  const selStart = target.selectionStart ?? value.length;
  const selEnd = target.selectionEnd ?? value.length;
  const before = value.slice(0, selStart);
  const after = value.slice(selEnd);
  const combined = `${before}${cleanInserted}${after}`;
  const cleanCombined = isDomestic
    ? combined.replace(/\D/g, '')
    : combined.toUpperCase().replace(/[^A-Z0-9]/g, '');

  const maxChars = isDomestic ? 26 : 34;
  if (cleanCombined.length > maxChars) {
    inputEvent.preventDefault();
  }
}

/**
 * Formats pasted bank account numbers (e.g. "PL52 1140...") without native maxlength truncating trailing digits.
 */
export function formatPastedBankAccount(
  event: ClipboardEvent,
  type: 'DOMESTIC' | 'INTERNATIONAL'
): string | null {
  const pasted = event.clipboardData?.getData('text');
  if (!pasted) return null;

  event.preventDefault();
  const formatted = formatIban(pasted, type);
  const target = event.target as HTMLInputElement | null;
  if (target) {
    target.value = formatted;
  }
  return formatted;
}

