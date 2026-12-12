// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain normalizer, deterministic sorter, recovery memo builder, and summary counters
// for Reversed & Voided Voucher Recovery Hub (Wave 70c, Issue #8127).
// Zero DB imports; linear O(n) helpers; decimal string money values preserved untouched.
import type {
  DocumentDirection,
  FinanceRecoveryVoidedListResult,
  VoucherRecoveryCounts,
  VoucherRecoveryFilterKind,
  VoucherRecoveryItem,
  VoucherRecoveryKind,
  VoucherType,
} from '@ludy/kernel-contract';

export const VOUCHER_RECOVERY_DEFAULT_DAYS = 90;
export const VOUCHER_RECOVERY_MAX_DAYS = 365;
export const VOUCHER_RECOVERY_DEFAULT_LIMIT = 100;
export const VOUCHER_RECOVERY_MAX_LIMIT = 200;

const RECOVERY_MEMO_MAX_LENGTH = 240;

export interface RawVoucherRecoveryRow {
  readonly id: string;
  readonly kind: VoucherRecoveryKind;
  readonly reference: string;
  readonly voucherDate: string;
  readonly reversedDate: string;
  readonly reversedAt: string;
  readonly reversalEntryId: string;
  readonly originalEntryId: string | null;
  readonly amount: string;
  readonly currency: string | null;
  readonly partyId: string | null;
  readonly partyName: string | null;
  readonly originalMemo: string | null;
  readonly reason: string | null;
  readonly direction: DocumentDirection | null;
  readonly voucherType: VoucherType | null;
  readonly cashAccount: string | null;
}

function cleanText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return value.slice(0, maxLength).trimEnd();
}

export function formatDocumentReference(series: string | null | undefined, invoiceNumber: string): string {
  const cleanSeries = cleanText(series);
  const cleanNumber = cleanText(invoiceNumber);
  if (cleanSeries && cleanNumber) return `${cleanSeries}-${cleanNumber}`;
  return cleanNumber ?? cleanSeries ?? '';
}

export function buildRecoveryMemo(reference: string, originalMemo: string | null): string {
  const cleanRef = cleanText(reference);
  const cleanMemo = cleanText(originalMemo);
  const prefix = cleanRef ? `Khôi phục từ ${cleanRef}` : 'Khôi phục chứng từ';

  if (!cleanMemo) {
    return truncateText(prefix, RECOVERY_MEMO_MAX_LENGTH);
  }
  if (cleanMemo.startsWith(`${prefix}:`) || cleanMemo === prefix) {
    return truncateText(cleanMemo, RECOVERY_MEMO_MAX_LENGTH);
  }
  return truncateText(`${prefix}: ${cleanMemo}`, RECOVERY_MEMO_MAX_LENGTH);
}

export function normalizeVoucherRecoveryItem(raw: RawVoucherRecoveryRow): VoucherRecoveryItem {
  const reference = cleanText(raw.reference) ?? '';
  const originalMemo = cleanText(raw.originalMemo);
  const reason = cleanText(raw.reason);
  const partyName = cleanText(raw.partyName);
  const currency = cleanText(raw.currency) ?? 'VND';
  const amount = cleanText(raw.amount) ?? '0';
  const cashAccount = cleanText(raw.cashAccount);

  return {
    id: raw.id,
    kind: raw.kind,
    reference,
    voucherDate: raw.voucherDate,
    reversedDate: raw.reversedDate,
    reversedAt: raw.reversedAt,
    reversalEntryId: raw.reversalEntryId,
    originalEntryId: raw.originalEntryId,
    amount,
    currency,
    partyId: raw.partyId,
    partyName,
    originalMemo,
    reason,
    recoveryMemo: buildRecoveryMemo(reference, originalMemo),
    direction: raw.kind === 'document' ? raw.direction : null,
    voucherType: raw.kind === 'cash_voucher' ? raw.voucherType : null,
    cashAccount: raw.kind === 'cash_voucher' ? cashAccount : null,
  };
}

export function sortVoucherRecoveryItems(items: readonly VoucherRecoveryItem[]): VoucherRecoveryItem[] {
  return [...items].sort((a, b) => {
    if (a.reversedDate !== b.reversedDate) return b.reversedDate.localeCompare(a.reversedDate);
    if (a.reversedAt !== b.reversedAt) return b.reversedAt.localeCompare(a.reversedAt);
    if (a.voucherDate !== b.voucherDate) return b.voucherDate.localeCompare(a.voucherDate);
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    return a.id.localeCompare(b.id);
  });
}

export function countVoucherRecoveryByKind(
  items: readonly Pick<VoucherRecoveryItem, 'kind'>[],
): VoucherRecoveryCounts {
  let document = 0;
  let cashVoucher = 0;
  let journalVoucher = 0;

  for (const item of items) {
    if (item.kind === 'document') {
      document += 1;
    } else if (item.kind === 'cash_voucher') {
      cashVoucher += 1;
    } else if (item.kind === 'journal_voucher') {
      journalVoucher += 1;
    }
  }

  return {
    total: document + cashVoucher + journalVoucher,
    document,
    cashVoucher,
    journalVoucher,
  };
}

export function buildVoucherRecoveryResult(
  rawItems: readonly RawVoucherRecoveryRow[],
  options: {
    readonly legalEntityId: string;
    readonly days: number;
    readonly kind: VoucherRecoveryFilterKind;
    readonly limit: number;
  },
): FinanceRecoveryVoidedListResult {
  const normalized: VoucherRecoveryItem[] = [];
  for (const raw of rawItems) {
    normalized.push(normalizeVoucherRecoveryItem(raw));
  }

  const filtered =
    options.kind === 'all' ? normalized : normalized.filter((item) => item.kind === options.kind);
  const counts = countVoucherRecoveryByKind(filtered);
  const boundedLimit = Math.max(1, Math.min(options.limit, VOUCHER_RECOVERY_MAX_LIMIT));
  const sorted = sortVoucherRecoveryItems(filtered).slice(0, boundedLimit);

  return {
    legalEntityId: options.legalEntityId,
    days: options.days,
    kind: options.kind,
    counts,
    items: sorted,
  };
}
