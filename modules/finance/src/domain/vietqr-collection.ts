// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic VietQR collection payload and deterministic invoice transfer tag helpers (#7910).
// Pure and offline: builds the human-readable `LDY <series>-<number>` transfer tag, its 25-character
// bank-safe wire tag for EMVCo field 62.08, and the dynamic NAPAS 247 (QRIBFTTA / A000000727) payload
// carrying the exact remaining whole-VND `amountDue` via decimal.js. Never makes external SaaS calls.
import {
  VIETQR_MEMO_PATTERN,
  buildVietQrPayload,
  crc16Ccitt,
  money,
  vietQrForBank,
} from '@ludy/l10n-vn';
import { foldVietnamese } from './portal-status.ts';

export const INVOICE_TRANSFER_TAG_PREFIX = 'LDY';
// Shortest transfer note length Vietnamese banking apps are known to preserve intact.
export const VIETQR_WIRE_TAG_MAX = 25;
const WIRE_BODY_MAX = VIETQR_WIRE_TAG_MAX - INVOICE_TRANSFER_TAG_PREFIX.length;

/** Strips Vietnamese diacritics, uppercases, and keeps only ASCII letters and digits. */
export function normalizeTagSegment(value: string): string {
  return foldVietnamese(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Deterministic human-readable transfer tag for a sales invoice: `LDY <SERIES>-<NUMBER>`,
 * or `LDY <NUMBER>` when the invoice has no series (such as an opening-balance invoice).
 * Returns null when the invoice number has no alphanumeric characters.
 */
export function buildInvoiceTransferTag(series: string, number: string): string | null {
  const cleanNumber = normalizeTagSegment(number);
  if (cleanNumber.length === 0) return null;
  const cleanSeries = normalizeTagSegment(series);
  return cleanSeries.length > 0
    ? `${INVOICE_TRANSFER_TAG_PREFIX} ${cleanSeries}-${cleanNumber}`
    : `${INVOICE_TRANSFER_TAG_PREFIX} ${cleanNumber}`;
}

/**
 * Deterministic bank-safe wire tag (letters and digits only, at most 25 characters) embedded in
 * VietQR EMVCo field 62.08. Always starts with `LDY` and satisfies `VIETQR_MEMO_PATTERN`.
 * When `series + number` exceeds the 22-character body budget, leading zeros on the invoice number
 * are stripped first, then the series tail is trimmed while keeping the invoice number intact;
 * if the number alone exceeds 22 characters, its trailing 22 characters are kept.
 */
export function buildInvoiceWireTag(series: string, number: string): string | null {
  const cleanNumber = normalizeTagSegment(number);
  if (cleanNumber.length === 0) return null;
  const cleanSeries = normalizeTagSegment(series);
  const full = `${cleanSeries}${cleanNumber}`;
  if (full.length <= WIRE_BODY_MAX) {
    return `${INVOICE_TRANSFER_TAG_PREFIX}${full}`;
  }
  const compactNumber = cleanNumber.replace(/^0+(?=[0-9])/, '');
  const compact = `${cleanSeries}${compactNumber}`;
  if (compact.length <= WIRE_BODY_MAX) {
    return `${INVOICE_TRANSFER_TAG_PREFIX}${compact}`;
  }
  if (compactNumber.length <= WIRE_BODY_MAX) {
    const seriesRoom = WIRE_BODY_MAX - compactNumber.length;
    return `${INVOICE_TRANSFER_TAG_PREFIX}${cleanSeries.slice(0, seriesRoom)}${compactNumber}`;
  }
  return `${INVOICE_TRANSFER_TAG_PREFIX}${compactNumber.slice(-WIRE_BODY_MAX)}`;
}

/**
 * Normalizes any transfer tag string (for example `LDY C26TAA-0000123`) into an uppercase
 * alphanumeric wire tag capped at 25 characters, or null when empty.
 */
export function normalizeWireTag(tag: string): string | null {
  const cleaned = normalizeTagSegment(tag);
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, VIETQR_WIRE_TAG_MAX);
}

/** Fast check for whether a bank statement description may contain an `LDY` invoice tag. */
export function hasLdyInvoiceTag(description: string): boolean {
  return /(?<![A-Za-z])LDY[\s\-_/:]*[A-Za-z0-9]/i.test(description);
}

/**
 * Extracts unique normalized `LDY...` wire tokens from a bank statement description, in order of
 * appearance. Handles both spaced/dashed tags (`LDY C26TAA-0000123`) and contiguous VietQR wire
 * tags (`LDYC26TAA0000123`).
 */
export function extractLdyInvoiceTags(description: string): string[] {
  const folded = foldVietnamese(description).toUpperCase();
  const found: string[] = [];
  const pattern = /(?<![A-Z])LDY(?:[\s\-_/:]+[A-Z0-9]+(?:[\s\-_/:]+[0-9]+)?|[A-Z0-9]{1,22})/g;
  for (const match of folded.matchAll(pattern)) {
    const token = normalizeWireTag(match[0]);
    if (token && token.length > INVOICE_TRANSFER_TAG_PREFIX.length && VIETQR_MEMO_PATTERN.test(token) && !found.includes(token)) {
      found.push(token);
    }
  }
  return found;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWireTag(folded: string, squeezed: string, wireTag: string): boolean {
  // Check in folded text first so punctuation/whitespace before `LDY` (e.g. `CT DEN:LDY...`) is preserved.
  const direct = new RegExp(`(?<![A-Z])${escapeRegExp(wireTag)}(?![0-9])`);
  if (direct.test(folded)) return true;

  // Fallback to squeezed text for wire tags split by bank formatting (spaces/dashes); `hasLdyInvoiceTag`
  // already verified a non-letter boundary before `LDY` on the original description.
  let at = squeezed.indexOf(wireTag);
  while (at !== -1) {
    const after = squeezed.charAt(at + wireTag.length);
    if (!/[0-9]/.test(after)) {
      return true;
    }
    at = squeezed.indexOf(wireTag, at + 1);
  }
  return false;
}

/**
 * Checks whether a bank statement description deterministically carries the `LDY` transfer tag
 * (human-readable `LDY <series>-<number>`, leading-zero-dropped variant, or 25-char bank-safe wire
 * tag) for the given sales invoice. Prevents numeric prefix collisions (e.g. `12` will not match `123`).
 */
export function matchesInvoiceTransferTag(description: string, invoice: { series: string; number: string }): boolean {
  if (!hasLdyInvoiceTag(description)) return false;
  const cleanNumber = normalizeTagSegment(invoice.number);
  if (cleanNumber.length === 0) return false;
  const cleanSeries = normalizeTagSegment(invoice.series);
  const compactNumber = cleanNumber.replace(/^0+(?=[0-9])/, '');

  const folded = foldVietnamese(description).toUpperCase();
  // 1. Delimited human-readable match: `LDY C26TAA-0000123`, `LDY C26TAA 123`, `LDY 123`, etc.
  const numberPattern = /^[0-9]+$/.test(compactNumber) ? `0*${escapeRegExp(compactNumber)}` : escapeRegExp(cleanNumber);
  const delimitedPattern =
    cleanSeries.length > 0
      ? new RegExp(`(?<![A-Z])LDY[\\s\\-_/:]*${escapeRegExp(cleanSeries)}[\\s\\-_/:]*${numberPattern}(?![0-9])`)
      : new RegExp(`(?<![A-Z])LDY[\\s\\-_/:]*${numberPattern}(?![0-9])`);
  if (delimitedPattern.test(folded)) return true;

  // 2. Contiguous / bank-squeezed wire tag match (including deterministic 25-char truncated wire tag).
  const squeezed = folded.replace(/[^A-Z0-9]/g, '');
  const wireTag = buildInvoiceWireTag(invoice.series, invoice.number);
  if (wireTag && containsWireTag(folded, squeezed, wireTag)) return true;

  const compactWireTag =
    cleanSeries.length > 0 && compactNumber !== cleanNumber
      ? buildInvoiceWireTag(invoice.series, compactNumber)
      : null;
  if (compactWireTag && compactWireTag !== wireTag && containsWireTag(folded, squeezed, compactWireTag)) {
    return true;
  }

  return false;
}

/** Verifies the trailing EMVCo CRC-16/CCITT-FALSE tag (`6304` + 4 uppercase hex digits) of a VietQR payload. */
export function isValidVietQrCrc(payload: string): boolean {
  if (payload.length < 12) return false;
  if (payload.slice(-8, -4) !== '6304') return false;
  const expected = crc16Ccitt(payload.slice(0, -4));
  return payload.slice(-4) === expected;
}

export interface InvoiceVietQrInput {
  /** Receiving bank code from `VN_BANKS` (e.g. `VCB`), ignored if `bin` is supplied directly. */
  bankCode?: string | null | undefined;
  /** Optional explicit 6-digit NAPAS BIN (takes precedence over `bankCode` when provided). */
  bin?: string | null | undefined;
  /** Receiving bank account number. */
  accountNumber: string;
  /** Remaining invoice amount due as a decimal string. */
  amountDue: string;
  /** Sales invoice series (may be empty for opening invoices). */
  series: string;
  /** Sales invoice number. */
  number: string;
  /** Invoice/book currency code; VietQR is built only for `VND`. */
  currency?: string | undefined;
  /** Optional BIN lookup override (for unit tests). */
  lookup?: ((code: string) => { napasBin?: string | undefined } | undefined) | undefined;
}

export interface InvoiceVietQrResult {
  transferTag: string | null;
  wireTag: string | null;
  amountVnd: string | null;
  qrPayload: string | null;
}

/**
 * Builds the deterministic transfer tag, 25-char bank-safe wire tag, and dynamic EMVCo/NAPAS 247
 * VietQR payload for an open VND sales invoice carrying exact whole-dong `amountDue`.
 */
export function buildInvoiceVietQr(input: InvoiceVietQrInput): InvoiceVietQrResult {
  const transferTag = buildInvoiceTransferTag(input.series, input.number);
  const wireTag = buildInvoiceWireTag(input.series, input.number);
  const currency = (input.currency ?? 'VND').trim().toUpperCase();
  if (currency !== 'VND' || wireTag === null) {
    return { transferTag, wireTag, amountVnd: null, qrPayload: null };
  }

  const trimmedAmount = input.amountDue.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmedAmount)) {
    return { transferTag, wireTag, amountVnd: null, qrPayload: null };
  }
  const amount = money(trimmedAmount);
  if (!amount.isInteger() || amount.lessThanOrEqualTo(0)) {
    return { transferTag, wireTag, amountVnd: null, qrPayload: null };
  }
  const amountVnd = amount.toFixed(0);

  let qrPayload: string | null = null;
  if (input.bin !== undefined && input.bin !== null && input.bin.trim().length > 0) {
    qrPayload = buildVietQrPayload({
      bin: input.bin,
      accountNumber: input.accountNumber,
      amount: amountVnd,
      memo: wireTag,
    });
  } else if (input.bankCode !== undefined && input.bankCode !== null && input.bankCode.trim().length > 0) {
    qrPayload = vietQrForBank(
      input.bankCode,
      { accountNumber: input.accountNumber, amount: amountVnd, memo: wireTag },
      input.lookup,
    );
  }

  return { transferTag, wireTag, amountVnd, qrPayload };
}
