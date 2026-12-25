// SPDX-License-Identifier: AGPL-3.0-only
// What the settlement actions of the staff advances card start the forms with (#6916, #6926, #6927; Global pack & multi-currency precision #12693):
// the person's open balance as a credit on 141 (VN) or 1130 (Global) naming them, in a general journal voucher (the person adds the expense lines or
// starts from selected purchase documents: Dr 331/2000 per document supplier, Cr 141/1130 for the employee), or as one counter line on 141/1130 of a
// cash receipt (the money they hand back). Nothing is posted: both forms are proposals like any other, dated today. Also provides exact decimal.js
// parsing and formula-safe UTF-8 BOM RFC 4180 CRLF CSV export helpers for open staff advances.
import {
  ADVANCE_SETTLE_SELECTED_MAX,
  CURRENCY_MINOR_UNITS,
  isInflow,
  isInternationalRegime,
  levelOneAccount,
  type AccountingRegime,
  type AdvanceSettleCandidate,
  type StaffAdvance,
  type StaffAdvances,
  type VoucherType,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type { JournalCopy } from './journal-voucher.ts';
import { sanitizeDownloadFilename } from './save-file.ts';
import { isVoucherAmount, normalizeAmount, type VoucherCopyStart } from './vouchers.ts';

export const ADVANCE_ACCOUNT = '141';
export const PAYABLE_ACCOUNT = '331';
export const GLOBAL_ADVANCE_ACCOUNT = '1130';
export const GLOBAL_PAYABLE_ACCOUNT = '2000';

export const STAFF_ADVANCES_CSV_UTF8_BOM = '\uFEFF';
export const STAFF_ADVANCES_CSV_REVOKE_DELAY_MS = 1000;

export interface StaffAdvanceAccountOptions {
  regime?: AccountingRegime | undefined;
  currency?: string | undefined;
}

export interface PartyDuplicateRef {
  id: string;
  duplicates?: ReadonlyArray<{ id: string }> | undefined;
  duplicateOf?: string | null | undefined;
}

export interface StaffAdvancesCsvLabels {
  headers: {
    asOf: string;
    account: string;
    person: string;
    currency: string;
    balance: string;
    oldestDate: string;
    daysOpen: string;
    status: string;
  };
  statusOpen: string;
  statusOverdue: string;
}

const SAFE_SIGNED_DECIMAL_RE = /^[+-]?\d+(?:\.\d+)?$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

// Canonical employee advance account code matching modules/finance/src/domain/account-map.ts.
export function advanceAccountFor(regime?: AccountingRegime): string {
  return regime !== undefined && isInternationalRegime(regime) ? GLOBAL_ADVANCE_ACCOUNT : ADVANCE_ACCOUNT;
}

// Canonical accounts payable code matching modules/finance/src/domain/account-map.ts.
export function payableAccountFor(regime?: AccountingRegime): string {
  return regime !== undefined && isInternationalRegime(regime) ? GLOBAL_PAYABLE_ACCOUNT : PAYABLE_ACCOUNT;
}

// Currency minor-unit scale from CURRENCY_MINOR_UNITS (0 for VND/JPY, 2 for USD/EUR/GBP/SGD, 3 for KWD).
export function staffAdvanceMinorUnits(currency?: string, regime?: AccountingRegime): number {
  const code = currency?.trim().toUpperCase();
  if (code) {
    return CURRENCY_MINOR_UNITS[code] ?? 0;
  }
  return regime !== undefined && isInternationalRegime(regime) ? 2 : 0;
}

// Parses a finite signed decimal string using exact decimal.js (never JS floats or BigInt truncation).
export function parseStaffAdvanceDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function formatSettlementDecimal(value: DecimalValue, options?: StaffAdvanceAccountOptions): string {
  const minor = staffAdvanceMinorUnits(options?.currency, options?.regime);
  return value.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP).toFixed(minor);
}

function formatPersonBalance(rawBalance: string, options?: StaffAdvanceAccountOptions): string {
  const parsed = parseStaffAdvanceDecimal(rawBalance);
  if (!parsed) return rawBalance.trim();
  if (options?.currency !== undefined || options?.regime !== undefined) {
    return formatSettlementDecimal(parsed, options);
  }
  // When neither regime nor currency is supplied, preserve the caller's exact decimal string
  // (backwards compatible with VN callers passing "600000" while never truncating decimal balances).
  return rawBalance.trim();
}

// Whether an account code is the regime's employee advance account or one of its sub-accounts
// (141 / 1411 / 1412 under VN TT133/TT99; 1130 / 1130.* / 1130x under us_gaap, uk_gaap, ifrs_sme).
export function isAdvanceAccount(account: string, options?: StaffAdvanceAccountOptions): boolean {
  const trimmed = account.trim();
  if (!trimmed) return false;
  if (options?.regime !== undefined && isInternationalRegime(options.regime)) {
    return trimmed === GLOBAL_ADVANCE_ACCOUNT || trimmed.startsWith(`${GLOBAL_ADVANCE_ACCOUNT}.`) || /^1130\d+$/.test(trimmed);
  }
  return levelOneAccount(trimmed) === ADVANCE_ACCOUNT;
}

// Follow duplicate-party folding (#887) to the kept party ID that finance.advance.list keys its open balances by.
// `orpc.parties.list` returns kept parties with their folded `duplicates` list; `duplicateOf` is also honored if present.
export function resolveKeptPartyId(partyId: string, parties?: ReadonlyArray<PartyDuplicateRef>): string {
  const trimmed = partyId.trim();
  if (!trimmed || !parties || parties.length === 0) return trimmed;
  const parentById = new Map<string, string>();
  for (const p of parties) {
    if (p.duplicateOf?.trim()) parentById.set(p.id, p.duplicateOf.trim());
    for (const dup of p.duplicates ?? []) {
      const dupId = dup.id.trim();
      if (dupId && dupId !== p.id) parentById.set(dupId, p.id);
    }
  }
  let current = trimmed;
  const seen = new Set<string>([current]);
  while (true) {
    const next = parentById.get(current);
    if (!next || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
}

// The kept party ID to check for an open advance when entering a cash/bank voucher (#6926): only outflow vouchers
// (cash_payment / bank_debit, which debit 141 or 1130) with a named party and at least one advance counter line.
export function voucherAdvancePartyIds(
  input: { type: VoucherType; partyId: string; lines: ReadonlyArray<{ account: string }> },
  parties?: ReadonlyArray<PartyDuplicateRef>,
  options?: StaffAdvanceAccountOptions,
): string[] {
  if (isInflow(input.type)) return [];
  const partyId = input.partyId.trim();
  if (!partyId) return [];
  if (!input.lines.some((l) => isAdvanceAccount(l.account, options))) return [];
  return [resolveKeptPartyId(partyId, parties)];
}

// The deduplicated kept party IDs to check for open advances when entering a general journal voucher (#6926): only
// lines that debit the employee advance account (141* or 1130*) with a valid positive amount and name a party;
// credit lines (settling an advance) are ignored.
export function journalAdvancePartyIds(
  lines: ReadonlyArray<{ account: string; partyId: string; debit: string }>,
  parties?: ReadonlyArray<PartyDuplicateRef>,
  options?: StaffAdvanceAccountOptions,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const currency = options?.currency ?? (options?.regime !== undefined && isInternationalRegime(options.regime) ? 'USD' : 'VND');
  for (const line of lines) {
    if (!isAdvanceAccount(line.account, options)) continue;
    const rawPartyId = line.partyId.trim();
    if (!rawPartyId) continue;
    if (!isVoucherAmount(normalizeAmount(line.debit, currency), currency)) continue;
    const kept = resolveKeptPartyId(rawPartyId, parties);
    if (!seen.has(kept)) {
      seen.add(kept);
      out.push(kept);
    }
  }
  return out;
}

// Match the requested party IDs against the open advances returned by finance.advance.list, preserving order and
// ignoring any person whose balance is not strictly positive (exact decimal.js comparison, never BigInt truncation).
export function findOpenAdvancesForParties(data: StaffAdvances | undefined, partyIds: readonly string[]): StaffAdvance[] {
  if (!data || partyIds.length === 0) return [];
  const byId = new Map(data.persons.map((p) => [p.partyId, p]));
  const seen = new Set<string>();
  const matched: StaffAdvance[] = [];
  for (const id of partyIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const person = byId.get(id);
    if (!person) continue;
    const balance = parseStaffAdvanceDecimal(person.balance);
    if (!balance || !balance.greaterThan(0)) continue;
    matched.push(person);
  }
  return matched;
}

export function settleByJournal(
  person: Pick<StaffAdvance, 'partyId' | 'balance'>,
  description: string,
  note: string,
  options?: StaffAdvanceAccountOptions,
): JournalCopy {
  const advanceAccount = advanceAccountFor(options?.regime);
  const credit = formatPersonBalance(person.balance, options);
  return {
    description,
    note,
    lines: [
      { account: advanceAccount, debit: '', credit, partyId: person.partyId },
      { account: '', debit: '', credit: '' },
    ],
  };
}

export function settleByPurchaseDocuments(
  person: Pick<StaffAdvance, 'partyId' | 'balance'>,
  documents: readonly Pick<AdvanceSettleCandidate, 'documentId' | 'supplierPartyId' | 'total'>[],
  description: string,
  note: string,
  options?: StaffAdvanceAccountOptions,
): JournalCopy {
  const capped = documents.slice(0, ADVANCE_SETTLE_SELECTED_MAX);
  if (capped.length === 0) {
    return settleByJournal(person, description, note, options);
  }
  const advanceAccount = advanceAccountFor(options?.regime);
  const payableAccount = payableAccountFor(options?.regime);
  const minor = staffAdvanceMinorUnits(options?.currency, options?.regime);
  let sum: DecimalValue = new Decimal(0);
  const debitLines: JournalCopy['lines'] = [];
  for (const doc of capped) {
    const parsed = parseStaffAdvanceDecimal(doc.total);
    if (!parsed || !parsed.greaterThan(0)) continue;
    const rounded = parsed.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    if (!rounded.greaterThan(0)) continue;
    sum = sum.plus(rounded);
    debitLines.push({
      account: payableAccount,
      debit: rounded.toFixed(minor),
      credit: '',
      partyId: doc.supplierPartyId,
    });
  }
  if (debitLines.length === 0) {
    return settleByJournal(person, description, note, options);
  }
  return {
    description,
    note,
    lines: [
      ...debitLines,
      { account: advanceAccount, debit: '', credit: sum.toFixed(minor), partyId: person.partyId },
    ],
  };
}

export function settleByCash(
  person: Pick<StaffAdvance, 'partyId' | 'balance'>,
  description: string,
  note: string,
  options?: StaffAdvanceAccountOptions,
): VoucherCopyStart {
  const advanceAccount = advanceAccountFor(options?.regime);
  const amount = formatPersonBalance(person.balance, options);
  return {
    type: 'cash_receipt',
    cashAccount: '',
    partyId: person.partyId,
    personName: '',
    description,
    note,
    lines: [{ account: advanceAccount, amount }],
  };
}

// Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
// and after leading whitespace or invisible Unicode format/control/filler characters.
export function neutralizeStaffAdvancesCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

// Neutralizes formula payloads and quotes every text cell per RFC 4180.
export function escapeStaffAdvancesCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeStaffAdvancesCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

// Formats an amount cell using exact decimal.js at the currency's minor-unit precision.
export function formatStaffAdvancesDecimalCell(raw: string | null | undefined, currency?: string): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const parsed = parseStaffAdvanceDecimal(trimmed);
  if (!parsed) {
    return escapeStaffAdvancesCsvCell(raw);
  }
  if (currency !== undefined) {
    const minor = staffAdvanceMinorUnits(currency);
    const rounded = parsed.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    const normalized = rounded.isZero() ? new Decimal(0) : rounded;
    const formatted = normalized.toFixed(minor);
    return SAFE_SIGNED_DECIMAL_RE.test(formatted) ? formatted : escapeStaffAdvancesCsvCell(raw);
  }
  const canonical = parsed.isZero() ? '0' : parsed.toFixed();
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeStaffAdvancesCsvCell(raw);
}

// Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export for open staff advances.
export function buildStaffAdvancesCsv(
  data: Pick<StaffAdvances, 'asOf' | 'persons'>,
  options: {
    currency: string;
    accountCode: string;
    labels: StaffAdvancesCsvLabels;
  },
): string {
  const currency = options.currency.trim().toUpperCase() || 'VND';
  const accountCode = options.accountCode.trim() || ADVANCE_ACCOUNT;
  const { labels } = options;

  const headerCells = [
    labels.headers.asOf,
    labels.headers.account,
    labels.headers.person,
    labels.headers.currency,
    labels.headers.balance,
    labels.headers.oldestDate,
    labels.headers.daysOpen,
    labels.headers.status,
  ];
  const lines: string[] = [headerCells.map(escapeStaffAdvancesCsvCell).join(',')];

  for (const person of data.persons) {
    const daysCell =
      person.daysOpen !== null && Number.isInteger(person.daysOpen) && person.daysOpen >= 0 ? String(person.daysOpen) : '';
    const statusLabel = person.isOverdue ? labels.statusOverdue : labels.statusOpen;
    const row = [
      escapeStaffAdvancesCsvCell(data.asOf),
      escapeStaffAdvancesCsvCell(accountCode),
      escapeStaffAdvancesCsvCell(person.name),
      escapeStaffAdvancesCsvCell(currency),
      formatStaffAdvancesDecimalCell(person.balance, currency),
      escapeStaffAdvancesCsvCell(person.oldestDate ?? ''),
      daysCell,
      escapeStaffAdvancesCsvCell(statusLabel),
    ];
    lines.push(row.join(','));
  }

  return `${STAFF_ADVANCES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(raw: string | null | undefined, fallback: string, maxLength = 48): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = withoutInvisible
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

export function staffAdvancesCsvFilename(options: {
  orgSlug?: string | undefined;
  asOf?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug, '') : '';
  const asOfSegment = options.asOf && SAFE_DATE_RE.test(options.asOf) ? options.asOf : '';
  const partialSegment = options.partial ? 'partial' : '';
  const parts = [slugSegment, 'staff-advances', asOfSegment, partialSegment].filter((part) => part.length > 0);
  return sanitizeDownloadFilename(`${parts.join('-')}.csv`);
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function downloadStaffAdvancesCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeDownloadFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup so click errors are not masked.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, STAFF_ADVANCES_CSV_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
