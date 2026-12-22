// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation (#9176): the pure part. Open amounts of a party's invoices, a suggested allocation of
// one statement line over several invoices (1-N) or of several lines over one invoice (N-1), the checks of an allocation a
// person edited, and the voucher lines each statement line makes. Every amount is a decimal string and every sum goes
// through decimal.js; no JS number ever holds money.
import { Decimal } from '@ludy/l10n-vn';
import { accountFor, isInternationalRegime } from './account-map.ts';
import type { BankMultiMatchProblem } from '@ludy/kernel-contract';
import { canonical, minorUnits } from './money.ts';

type D = InstanceType<typeof Decimal>;

export interface MultiMatchInvoiceRow {
  id: string;
  series: string;
  number: string;
  date: string;
  total: string;
  // What receipts in force already settled of this very invoice (a receipt that names it, #6770, or a foreign-currency
  // settlement line): taken off the invoice before the oldest-first rule lays the rest of the balance, as reminders do.
  settled?: string;
}

export interface MultiMatchOpenInvoice extends MultiMatchInvoiceRow {
  open: string;
}

export interface MultiMatchLine {
  id: string;
  // Positive, scaled to the org's book currency minor units.
  amount: string;
}

export interface MultiMatchAllocation {
  bankLineId: string;
  invoiceId: string;
  amount: string;
}

// The most invoices one exact sum is looked for in (oldest first), and the most invoices in one sum: at most
// 20 + 190 + 1140 + 4845 sums are tried.
export const EXACT_SUM_MAX = 4;
// A voucher holds at most VOUCHER_MAX_LINES (20) lines; one is kept for a line's unallocated rest.
export const ALLOCATIONS_PER_VOUCHER_MAX = 19;

export interface OpenInvoicesResult {
  invoices: MultiMatchOpenInvoice[];
  // What of the party's balance was not yet covered by these invoices (still positive if older invoices may be open).
  remainingBalance: string;
}

// Lay the party's open balance over its invoices newest first (the oldest are taken as paid first, as aging does): each
// invoice is open for what the balance still covers of what was not already settled by name. Returns the invoices with
// something open (oldest first) and any balance left uncovered.
// `invoices` may be in any order; ties on date are broken by id so the result is deterministic.
export function layOpenInvoices(balance: string, invoices: readonly MultiMatchInvoiceRow[]): OpenInvoicesResult {
  let left: D = Decimal.max(new Decimal(balance), 0);
  const newestFirst = [...invoices].sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.date < b.date ? 1 : -1));
  const out: MultiMatchOpenInvoice[] = [];
  for (const invoice of newestFirst) {
    if (left.lessThanOrEqualTo(0)) break;
    const total = new Decimal(invoice.total).minus(invoice.settled ?? '0');
    if (total.lessThanOrEqualTo(0)) continue;
    const open = Decimal.min(total, left);
    left = left.minus(open);
    out.push({ ...invoice, open: canonical(open) });
  }
  return { invoices: out.reverse(), remainingBalance: canonical(left) };
}

export function openInvoices(balance: string, invoices: readonly MultiMatchInvoiceRow[]): MultiMatchOpenInvoice[] {
  return layOpenInvoices(balance, invoices).invoices;
}

// The first set (oldest first, smallest first) of one to EXACT_SUM_MAX invoices whose open amounts add up to the amount.
export function exactSubset(amount: string, invoices: readonly MultiMatchOpenInvoice[]): MultiMatchOpenInvoice[] | null {
  const target = new Decimal(amount);
  const values = invoices.map((i) => new Decimal(i.open));
  for (let size = 1; size <= EXACT_SUM_MAX; size++) {
    const pick: number[] = [];
    const walk = (from: number, sum: D): boolean => {
      if (pick.length === size) return sum.equals(target);
      for (let i = from; i < values.length; i++) {
        const value = values[i];
        if (value === undefined) continue;
        const next = sum.plus(value);
        if (next.greaterThan(target)) continue;
        pick.push(i);
        if (walk(i + 1, next)) return true;
        pick.pop();
      }
      return false;
    };
    if (walk(0, new Decimal(0))) return pick.flatMap((i) => (invoices[i] ? [invoices[i]] : []));
  }
  return null;
}

export interface MultiMatchSuggestion {
  fit: 'exact' | 'partial' | 'none';
  allocations: MultiMatchAllocation[];
}

// 1-N: one line over the party's open invoices. An exact set of whole invoices when there is one; else the oldest first,
// the last one in part, and what the invoices do not take is left unallocated.
export function suggestOneToMany(line: MultiMatchLine, invoices: readonly MultiMatchOpenInvoice[], bookCurrency = 'VND'): MultiMatchSuggestion {
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const exact = exactSubset(line.amount, invoices);
  // Book currency minor-unit precision only: a voucher line cannot carry finer fractions than the book currency allows.
  if (exact && exact.every((i) => new Decimal(i.open).decimalPlaces() <= scale)) {
    return {
      fit: 'exact',
      allocations: exact.map((i) => ({ bankLineId: line.id, invoiceId: i.id, amount: canonical(new Decimal(i.open)) })),
    };
  }
  let left: D = new Decimal(line.amount);
  const allocations: MultiMatchAllocation[] = [];
  for (const invoice of invoices) {
    if (left.lessThanOrEqualTo(0) || allocations.length === ALLOCATIONS_PER_VOUCHER_MAX) break;
    const take = Decimal.min(left, new Decimal(invoice.open));
    // Floor to the book currency's minor units so each allocation stays within both the line and the invoice.
    const stepped = take.toDecimalPlaces(scale, Decimal.ROUND_FLOOR);
    if (stepped.lessThanOrEqualTo(0)) continue;
    allocations.push({ bankLineId: line.id, invoiceId: invoice.id, amount: canonical(stepped) });
    left = left.minus(stepped);
  }
  return { fit: allocations.length === 0 ? 'none' : 'partial', allocations };
}

// N-1: several lines over one invoice. The invoice whose open amount equals the lines' sum, else the oldest that holds it;
// none when no single invoice can take every line in full (that would over-allocate it).
export function suggestManyToOne(lines: readonly MultiMatchLine[], invoices: readonly MultiMatchOpenInvoice[]): MultiMatchSuggestion {
  const sum = lines.reduce((acc, l) => acc.plus(l.amount), new Decimal(0));
  const target = invoices.find((i) => new Decimal(i.open).equals(sum)) ?? invoices.find((i) => new Decimal(i.open).greaterThanOrEqualTo(sum));
  if (!target) return { fit: 'none', allocations: [] };
  return {
    fit: new Decimal(target.open).equals(sum) ? 'exact' : 'partial',
    allocations: lines.map((l) => ({ bankLineId: l.id, invoiceId: target.id, amount: l.amount })),
  };
}

// What is wrong with an allocation: a line or invoice not in the read, the same pair twice, more on a line than it holds,
// more on an invoice than is open of it, or more invoices on one line than a voucher can hold.
export function allocationProblems(
  lines: readonly MultiMatchLine[],
  invoices: readonly MultiMatchOpenInvoice[],
  allocations: readonly MultiMatchAllocation[],
): BankMultiMatchProblem[] {
  const problems = new Set<BankMultiMatchProblem>();
  const lineById = new Map(lines.map((l) => [l.id.toLowerCase(), l]));
  const invoiceById = new Map(invoices.map((i) => [i.id.toLowerCase(), i]));
  const perLine = new Map<string, D>();
  const perInvoice = new Map<string, D>();
  const countPerLine = new Map<string, number>();
  const pairs = new Set<string>();
  for (const a of allocations) {
    const lineKey = a.bankLineId.toLowerCase();
    const invoiceKey = a.invoiceId.toLowerCase();
    if (!lineById.has(lineKey)) problems.add('UNKNOWN_LINE');
    if (!invoiceById.has(invoiceKey)) problems.add('UNKNOWN_INVOICE');
    const pair = `${lineKey}:${invoiceKey}`;
    if (pairs.has(pair)) problems.add('DUPLICATE_ALLOCATION');
    pairs.add(pair);
    const amount = new Decimal(a.amount);
    perLine.set(lineKey, (perLine.get(lineKey) ?? new Decimal(0)).plus(amount));
    perInvoice.set(invoiceKey, (perInvoice.get(invoiceKey) ?? new Decimal(0)).plus(amount));
    countPerLine.set(lineKey, (countPerLine.get(lineKey) ?? 0) + 1);
  }
  for (const [key, sum] of perLine) {
    const line = lineById.get(key);
    if (line && sum.greaterThan(line.amount)) problems.add('LINE_OVER_ALLOCATED');
    if ((countPerLine.get(key) ?? 0) > ALLOCATIONS_PER_VOUCHER_MAX) problems.add('TOO_MANY_LINES_ON_VOUCHER');
  }
  for (const [key, sum] of perInvoice) {
    const invoice = invoiceById.get(key);
    if (invoice && sum.greaterThan(invoice.open)) problems.add('INVOICE_OVER_ALLOCATED');
  }
  return [...problems];
}

// How well an allocation fits: none without any, exact when every line is used to the dong and every invoice it touches
// is closed, else partial. The same rule for a suggestion and for amounts a person edited.
export function fitOf(lines: readonly MultiMatchLine[], invoices: readonly MultiMatchOpenInvoice[], allocations: readonly MultiMatchAllocation[]): 'exact' | 'partial' | 'none' {
  if (allocations.length === 0) return 'none';
  if (unallocatedOf(lines, allocations).some((r) => r.amount !== '0')) return 'partial';
  for (const invoice of invoices) {
    const used = allocations.filter((a) => a.invoiceId.toLowerCase() === invoice.id.toLowerCase()).reduce((acc, a) => acc.plus(a.amount), new Decimal(0));
    if (used.greaterThan(0) && used.lessThan(invoice.open)) return 'partial';
  }
  return 'exact';
}

// What of each line no allocation takes.
export function unallocatedOf(lines: readonly MultiMatchLine[], allocations: readonly MultiMatchAllocation[]): Array<{ bankLineId: string; amount: string }> {
  return lines.map((line) => {
    const used = allocations.filter((a) => a.bankLineId.toLowerCase() === line.id.toLowerCase()).reduce((acc, a) => acc.plus(a.amount), new Decimal(0));
    return { bankLineId: line.id, amount: canonical(Decimal.max(new Decimal(line.amount).minus(used), 0)) };
  });
}

export interface VoucherLineDraft {
  account: string;
  amount: string;
  memo: string;
}

// The voucher lines a statement line makes: one on the party account per invoice it pays, named in the memo, and one
// for the rest (an advance kept on the same account). They add up to the line's amount, so the entry is balanced against
// the bank account (Dr 112 / Cr 131 for money in, Dr 331 / Cr 112 for money out).
export function voucherLinesFor(
  line: MultiMatchLine,
  inflow: boolean,
  invoices: readonly MultiMatchOpenInvoice[],
  allocations: readonly MultiMatchAllocation[],
  regime?: string,
): VoucherLineDraft[] {
  const account =
    regime && isInternationalRegime(regime)
      ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
      : inflow
        ? '131'
        : '331';
  const byId = new Map(invoices.map((i) => [i.id.toLowerCase(), i]));
  const verb = inflow ? 'Thu tiền' : 'Trả tiền';
  const out: VoucherLineDraft[] = [];
  let used: D = new Decimal(0);
  for (const a of allocations) {
    if (a.bankLineId.toLowerCase() !== line.id.toLowerCase()) continue;
    const invoice = byId.get(a.invoiceId.toLowerCase());
    if (!invoice) continue;
    used = used.plus(a.amount);
    out.push({ account, amount: canonical(new Decimal(a.amount)), memo: `${verb} hóa đơn ${invoice.series}${invoice.number}`.slice(0, 300) });
  }
  const rest = new Decimal(line.amount).minus(used);
  if (rest.greaterThan(0)) out.push({ account, amount: canonical(rest), memo: inflow ? 'Khách hàng trả trước, chưa gắn hóa đơn' : 'Ứng trước nhà cung cấp, chưa gắn hóa đơn' });
  return out;
}
