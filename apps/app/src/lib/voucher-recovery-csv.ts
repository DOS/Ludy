// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive search and formula-safe RFC 4180 UTF-8 BOM CSV export
// for the Voided & Reversed Voucher Recovery Hub (/$slug/accounting/recovery).
import {
  vietnamToday,
  type VoucherRecoveryFilterKind,
  type VoucherRecoveryItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

export const VOUCHER_RECOVERY_CSV_UTF8_BOM = '\uFEFF';
export const VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS = 1000;

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u3164\uFFA0]+/u;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface VoucherRecoveryCsvLabels {
  headers: {
    reference: string;
    kind: string;
    voucherDate: string;
    reversedDate: string;
    reversedAt: string;
    partyName: string;
    amount: string;
    currency: string;
    cashAccount: string;
    originalMemo: string;
    reason: string;
    originalEntryId: string;
    reversalEntryId: string;
    voucherId: string;
  };
  itemKind: {
    purchaseDocument: string;
    saleDocument: string;
    cashVoucher: string;
    journalVoucher: string;
  };
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke (đ/Đ) to d, lowercases,
 * and collapses whitespace.
 */
export function normalizeVoucherRecoverySearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Filters voided/reversed vouchers by kind tab and Vietnamese-diacritic-insensitive
 * multi-token query across reference, counterparty/title/memo, reason, and entry IDs.
 */
export function filterVoucherRecoveryItems(
  items: readonly VoucherRecoveryItem[],
  kind: VoucherRecoveryFilterKind,
  query: string,
): VoucherRecoveryItem[] {
  const normalizedQuery = normalizeVoucherRecoverySearchText(query);
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return items.filter((item) => {
    if (kind !== 'all' && item.kind !== kind) return false;
    if (tokens.length === 0) return true;

    const haystack = normalizeVoucherRecoverySearchText(
      [
        item.reference,
        item.partyName,
        item.originalMemo,
        item.recoveryMemo,
        item.reason,
        item.id,
        item.reversalEntryId,
        item.originalEntryId,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' '),
    );

    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both at index 0
 * and after leading whitespace or invisible Unicode format/control characters.
 */
export function neutralizeVoucherRecoveryCsvFormula(raw: string): string {
  if (
    FORMULA_INJECTION_PREFIX.test(raw) ||
    FORMULA_INJECTION_PREFIX.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale-specific
 * delimiters (comma, semicolon, tab) or embedded quotes/newlines cannot split cells.
 */
export function escapeVoucherRecoveryCsvCell(raw: string): string {
  const safe = neutralizeVoucherRecoveryCsvFormula(raw);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatVoucherRecoveryDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (!SAFE_SIGNED_DECIMAL_RE.test(trimmed)) {
    return escapeVoucherRecoveryCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return escapeVoucherRecoveryCsvCell(raw);
    if (dec.isZero()) return '0';
    const canonical = dec.toFixed();
    return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeVoucherRecoveryCsvCell(raw);
  } catch {
    return escapeVoucherRecoveryCsvCell(raw);
  }
}

function resolveKindLabel(
  item: Pick<VoucherRecoveryItem, 'kind' | 'direction'>,
  labels: VoucherRecoveryCsvLabels['itemKind'],
): string {
  if (item.kind === 'document') {
    return item.direction === 'sale' ? labels.saleDocument : labels.purchaseDocument;
  }
  if (item.kind === 'cash_voucher') {
    return labels.cashVoucher;
  }
  return labels.journalVoucher;
}

/**
 * Builds an RFC 4180 CRLF UTF-8 BOM CSV audit log for filtered voided/reversed vouchers.
 */
export function buildVoucherRecoveryCsv(
  items: readonly VoucherRecoveryItem[],
  labels: VoucherRecoveryCsvLabels,
): string {
  const headerCells = [
    labels.headers.reference,
    labels.headers.kind,
    labels.headers.voucherDate,
    labels.headers.reversedDate,
    labels.headers.reversedAt,
    labels.headers.partyName,
    labels.headers.amount,
    labels.headers.currency,
    labels.headers.cashAccount,
    labels.headers.originalMemo,
    labels.headers.reason,
    labels.headers.originalEntryId,
    labels.headers.reversalEntryId,
    labels.headers.voucherId,
  ];

  const lines: string[] = [headerCells.map(escapeVoucherRecoveryCsvCell).join(',')];

  for (const item of items) {
    const row = [
      escapeVoucherRecoveryCsvCell(item.reference),
      escapeVoucherRecoveryCsvCell(resolveKindLabel(item, labels.itemKind)),
      escapeVoucherRecoveryCsvCell(item.voucherDate),
      escapeVoucherRecoveryCsvCell(item.reversedDate),
      escapeVoucherRecoveryCsvCell(item.reversedAt),
      escapeVoucherRecoveryCsvCell(item.partyName ?? ''),
      formatVoucherRecoveryDecimalCell(item.amount),
      escapeVoucherRecoveryCsvCell(item.currency),
      escapeVoucherRecoveryCsvCell(item.cashAccount ?? ''),
      escapeVoucherRecoveryCsvCell(item.originalMemo ?? ''),
      escapeVoucherRecoveryCsvCell(item.reason ?? ''),
      escapeVoucherRecoveryCsvCell(item.originalEntryId ?? ''),
      escapeVoucherRecoveryCsvCell(item.reversalEntryId),
      escapeVoucherRecoveryCsvCell(item.id),
    ];
    lines.push(row.join(','));
  }

  return `${VOUCHER_RECOVERY_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeVoucherRecoveryFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeVoucherRecoveryCsvFilename(
  rawFilename: string,
  fallbackBase = 'voucher-recovery-audit',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeVoucherRecoveryFilenameSegment(withoutExt, fallbackBase, 120);
  return `${base}.csv`;
}

export function voucherRecoveryCsvFilename(options: {
  orgSlug?: string | undefined;
  days: number;
  kind: VoucherRecoveryFilterKind;
  dateStr?: string | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeVoucherRecoveryFilenameSegment(options.orgSlug, '')
    : '';
  const daysSegment =
    Number.isInteger(options.days) && options.days > 0 ? `${String(options.days)}d` : '90d';
  const kindSegment = sanitizeVoucherRecoveryFilenameSegment(options.kind, 'all', 24);
  const safeDate =
    options.dateStr && ISO_DATE_RE.test(options.dateStr) ? options.dateStr : vietnamToday();
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeVoucherRecoveryCsvFilename(
    `${prefix}voucher-recovery-${kindSegment}-${daysSegment}-${safeDate}.csv`,
  );
}

/**
 * Triggers a browser CSV download using a sanitized filename and deferred object URL revocation
 * so browsers finish reading the Blob before cleanup.
 */
export function downloadVoucherRecoveryCsv(filename: string, csvContent: string): void {
  const safeFilename = sanitizeVoucherRecoveryCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
