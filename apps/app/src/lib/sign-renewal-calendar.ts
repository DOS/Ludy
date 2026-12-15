// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 17 Package BJ / Slice 72 (#8326): pure renewal and recurring fee calendar.
// Groups contract renewals (notice or expiry date), VietQR deposits and portfolio installments by
// month or by quarter, keeps per-currency Decimal totals (never summed across currencies), and builds
// copy-only Zalo/SMS reminder texts plus a deterministic monthly plan. Works fully with AI off.
import type {
  SignInstallmentPortfolioItem,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  diffYmdDays,
  formatOverdueMoney,
  formatYmdDisplay,
  type OverdueBankProfile,
} from './sign-overdue-followup.ts';

type DecimalValue = InstanceType<typeof Decimal>;

export type RenewalCalendarLocale = 'vi' | 'en';
export type RenewalCalendarMode = 'month' | 'quarter';
export type RenewalCalendarKind = 'renewal' | 'deposit' | 'installment';
/** Which date a row sits on: the renewal notice date, the contract expiry date, or a payment due date. */
export type RenewalCalendarDateKind = 'notice' | 'expiry' | 'due';

export interface RenewalCalendarRow {
  id: string;
  kind: RenewalCalendarKind;
  dateKind: RenewalCalendarDateKind;
  envelopeId: string;
  envelopeTitle: string;
  /** Installment label (`#2 - Phase 2`), empty for renewals and deposits. */
  label: string;
  counterpartyName: string;
  /** Canonical decimal string, or null when the source amount is blank or not a number. */
  amount: string | null;
  currency: string;
  /** `YYYY-MM-DD` the row is grouped on. */
  date: string;
  /** Calendar days from today to `date` (negative is past). */
  daysUntil: number;
  expiryDate: string | null;
  /**
   * The contract's renewal notice date, set only when the contract states a notice period and the date is today or
   * later (a reminder never asks for a reply before a date that has passed).
   */
  renewalNoticeDate: string | null;
  autoRenew: boolean;
  paymentCode: string;
  /**
   * A deposit the signer reported as transferred: it waits for a person to reconcile it, so it is kept out of the
   * amounts to collect and gets no payment reminder (a report is not a confirmed payment either).
   */
  awaitingCheck: boolean;
  /**
   * An unconfirmed VietQR deposit (no signer transfer notice yet): still counted under amounts to collect, with a
   * calm micro-label noting that accounting reconciliation happens in Finance/Accounting (#8400).
   */
  awaitingAccountingMatch: boolean;
}

export interface RenewalCurrencyTotal {
  currency: string;
  total: string;
}

export interface RenewalCalendarGroup {
  /** `YYYY-MM` in month mode, `YYYY-Qn` in quarter mode. */
  key: string;
  year: number;
  /** Month 1..12 in month mode, quarter 1..4 in quarter mode. */
  period: number;
  rows: readonly RenewalCalendarRow[];
  renewalCount: number;
  paymentCount: number;
  /** Deposits and installments to collect, per currency (reported transfers awaiting a check left out). */
  dueTotals: readonly RenewalCurrencyTotal[];
  /** Deposits the signer reported as transferred, awaiting a person's check, per currency. */
  awaitingCheckTotals: readonly RenewalCurrencyTotal[];
  awaitingCheckCount: number;
  /** Contract values of the renewals in this period, per currency (kept apart from amounts due). */
  renewalValueTotals: readonly RenewalCurrencyTotal[];
  /** Rows whose amount was blank or not a number (left out of totals, never counted as zero). */
  missingAmountCount: number;
  /** Rows with a negative amount (credit notes), included in totals as negatives. */
  negativeAmountCount: number;
}

export interface RenewalCalendar {
  todayYmd: string;
  mode: RenewalCalendarMode;
  groups: readonly RenewalCalendarGroup[];
  rowCount: number;
  /** Rows without a usable date (an installment or deposit with no due date, a renewal with no dates). */
  undatedCount: number;
  /** Rows dated before the current month (overdue payments or contracts that already ended). */
  earlierCount: number;
}

/** What the plan text must say about data it could not see. */
export interface RenewalPlanCaveats {
  /** The renewals list failed to load: the plan has no renewals or deposits. */
  renewalsMissing?: boolean | undefined;
  /** A loader hit its row limit: later rows may be missing. */
  truncated?: boolean | undefined;
  /** The installment list failed to load: the plan has no installments (#8400). */
  installmentsMissing?: boolean | undefined;
}

/** The installment buckets the calendar reads: only what is still to collect (#8400). */
export const RENEWAL_CALENDAR_INSTALLMENT_BUCKETS = ['overdue', 'due_soon', 'pending'] as const;
export type RenewalCalendarInstallmentBucket = (typeof RENEWAL_CALENDAR_INSTALLMENT_BUCKETS)[number];
/** The server's row cap per installment or renewal page. */
export const RENEWAL_CALENDAR_SOURCE_LIMIT = 100;

export interface PendingInstallmentPage {
  items: readonly SignInstallmentPortfolioItem[];
  totalMatched: number;
}

export interface PendingInstallmentsResult {
  items: SignInstallmentPortfolioItem[];
  /** A bucket matched more rows than one page returned. */
  truncated: boolean;
}

/**
 * Loads the installments still to collect, one page per pending bucket (overdue, due soon, pending), so paid and
 * waived rows never use up the row cap (#8400). Rows are deduplicated by id.
 */
export async function loadPendingCalendarInstallments(
  fetchPage: (bucket: RenewalCalendarInstallmentBucket) => Promise<PendingInstallmentPage>,
): Promise<PendingInstallmentsResult> {
  const pages = await Promise.all(RENEWAL_CALENDAR_INSTALLMENT_BUCKETS.map((bucket) => fetchPage(bucket)));
  const seen = new Set<string>();
  const items: SignInstallmentPortfolioItem[] = [];
  let truncated = false;
  for (const page of pages) {
    if (page.totalMatched > page.items.length) truncated = true;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return { items, truncated };
}

export interface RenewalCalendarLoadStateInput {
  installmentsError: boolean;
  renewalsError: boolean;
  /** False when the renewals source is not wired at all (not loading, no data). */
  renewalsAvailable: boolean;
}

export interface RenewalCalendarLoadState {
  /** Nothing could load: show the full error instead of the calendar. */
  isError: boolean;
  installmentsMissing: boolean;
  renewalsMissing: boolean;
}

/**
 * One failing source degrades the calendar to a partial view with a note; only when no source loaded is it an
 * error (#8400).
 */
export function resolveRenewalCalendarLoadState(input: RenewalCalendarLoadStateInput): RenewalCalendarLoadState {
  const renewalsUsable = input.renewalsAvailable && !input.renewalsError;
  if (input.installmentsError && !renewalsUsable) {
    return { isError: true, installmentsMissing: true, renewalsMissing: input.renewalsError };
  }
  return {
    isError: false,
    installmentsMissing: input.installmentsError,
    renewalsMissing: input.renewalsError,
  };
}

/** `#2 - Phase 2`, or just `#2` when the installment has no label (#8400). */
export function installmentRowLabel(seq: number, label: string | null | undefined): string {
  const trimmed = label?.trim() ?? '';
  return trimmed ? `#${String(seq)} - ${trimmed}` : `#${String(seq)}`;
}

export interface BuildRenewalCalendarInput {
  renewals?: readonly SignObligationRenewalListItem[] | null | undefined;
  deposits?: readonly SignRadarDepositItem[] | null | undefined;
  installments?: readonly SignInstallmentPortfolioItem[] | null | undefined;
  todayYmd: string;
  mode: RenewalCalendarMode;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;
const EN_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function parseYmd(raw: string | null | undefined): { y: number; m: number; d: number } | null {
  if (!raw) return null;
  const match = YMD_RE.exec(raw.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

function validYmd(raw: string | null | undefined): string | null {
  return parseYmd(raw) ? (raw ?? '').trim() : null;
}

function addDaysToYmd(todayYmd: string, deltaDays: number): string | null {
  const parsed = parseYmd(todayYmd);
  if (!parsed) return null;
  const target = new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d) + deltaDays * MS_PER_DAY);
  const y = String(target.getUTCFullYear()).padStart(4, '0');
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** First day of the month of `todayYmd`, or null when it is not a valid date. */
export function monthStartYmd(todayYmd: string): string | null {
  const parsed = parseYmd(todayYmd);
  if (!parsed) return null;
  return `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-01`;
}

export function quarterOfMonth(month: number): number {
  return Math.floor((month - 1) / 3) + 1;
}

/** Group key of a `YYYY-MM-DD` date: `YYYY-MM` by month, `YYYY-Qn` by quarter. */
export function calendarGroupKey(ymd: string, mode: RenewalCalendarMode): string | null {
  const parsed = parseYmd(ymd);
  if (!parsed) return null;
  const year = String(parsed.y).padStart(4, '0');
  if (mode === 'quarter') return `${year}-Q${String(quarterOfMonth(parsed.m))}`;
  return `${year}-${String(parsed.m).padStart(2, '0')}`;
}

/** Human label of a group: `Tháng 01/2027` / `Jan 2027`, `Quý 1/2027` / `Q1 2027`. */
export function formatCalendarGroupLabel(
  group: Pick<RenewalCalendarGroup, 'year' | 'period'>,
  mode: RenewalCalendarMode,
  locale: RenewalCalendarLocale,
): string {
  const year = String(group.year);
  if (mode === 'quarter') {
    return locale === 'en' ? `Q${String(group.period)} ${year}` : `Quý ${String(group.period)}/${year}`;
  }
  if (locale === 'en') return `${EN_MONTHS[group.period - 1] ?? String(group.period)} ${year}`;
  return `Tháng ${String(group.period).padStart(2, '0')}/${year}`;
}

function parseAmount(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function normalizeCurrency(raw: string | null | undefined): string {
  return raw?.trim().toUpperCase() || 'VND';
}

function canonicalAmount(dec: DecimalValue, currency: string): string {
  if (currency === 'VND' && dec.isInteger()) return dec.toFixed(0);
  if (currency !== 'VND' && dec.decimalPlaces() <= 2) return dec.toFixed(2);
  return dec.toFixed();
}

function amountString(raw: string | null | undefined, currency: string): string | null {
  const dec = parseAmount(raw);
  return dec ? canonicalAmount(dec, currency) : null;
}

/** Sums `amount` per currency with Decimal; blank amounts are skipped, never counted as zero. VND first. */
export function sumRowsByCurrency(rows: readonly RenewalCalendarRow[]): RenewalCurrencyTotal[] {
  const map = new Map<string, DecimalValue>();
  for (const row of rows) {
    const dec = parseAmount(row.amount);
    if (!dec) continue;
    map.set(row.currency, (map.get(row.currency) ?? new Decimal(0)).plus(dec));
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === 'VND') return -1;
      if (b === 'VND') return 1;
      return a.localeCompare(b);
    })
    .map(([currency, dec]) => ({ currency, total: canonicalAmount(dec, currency) }));
}

function compareRows(a: RenewalCalendarRow, b: RenewalCalendarRow): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  const kindOrder: Record<RenewalCalendarKind, number> = { renewal: 0, deposit: 1, installment: 2 };
  if (a.kind !== b.kind) return kindOrder[a.kind] - kindOrder[b.kind];
  const byTitle = a.envelopeTitle.localeCompare(b.envelopeTitle);
  if (byTitle !== 0) return byTitle;
  return a.id.localeCompare(b.id);
}

function renewalRow(
  item: SignObligationRenewalListItem,
  todayYmd: string,
  monthStart: string,
): RenewalCalendarRow | 'undated' | 'earlier' | null {
  const obligation = item.obligation;
  if (obligation.supersededByEnvelopeId || obligation.status === 'dismissed') return null;
  const status = item.envelope.status;
  if (status === 'voided' || status === 'declined' || status === 'expired') return null;
  // A notice date only exists when the contract states a notice period; with none, the computed date is the expiry.
  const noticeDays = obligation.renewalNoticeDays;
  const notice =
    typeof noticeDays === 'number' && noticeDays > 0 ? validYmd(item.renewalNoticeDate) : null;
  const expiry = validYmd(obligation.expiryDate);
  if (!notice && !expiry) return 'undated';
  let date: string;
  let dateKind: RenewalCalendarDateKind;
  if (notice && notice >= monthStart) {
    date = notice;
    dateKind = 'notice';
  } else if (expiry && expiry >= monthStart) {
    date = expiry;
    dateKind = 'expiry';
  } else {
    return 'earlier';
  }
  const daysUntil = diffYmdDays(date, todayYmd);
  if (daysUntil === null) return 'undated';
  const currency = normalizeCurrency(obligation.currency);
  return {
    id: `renewal:${item.envelope.id}`,
    kind: 'renewal',
    dateKind,
    envelopeId: item.envelope.id,
    envelopeTitle: item.envelope.title.trim(),
    label: '',
    counterpartyName: obligation.counterpartyName?.trim() ?? '',
    amount: amountString(obligation.contractValue, currency),
    currency,
    date,
    daysUntil,
    expiryDate: expiry,
    renewalNoticeDate: notice && notice >= todayYmd ? notice : null,
    autoRenew: obligation.autoRenew,
    paymentCode: '',
    awaitingCheck: false,
    awaitingAccountingMatch: false,
  };
}

/**
 * Builds the calendar from the loaders already on the Receivables tab. Rows dated before the current
 * month are counted in `earlierCount`; paid, waived and voided rows are left out; rows are deduplicated by id, and a
 * radar deposit that is the same payment as an installment (same contract and transfer memo) is counted once, as the
 * installment.
 */
export function buildRenewalCalendar(input: BuildRenewalCalendarInput): RenewalCalendar {
  const todayYmd = input.todayYmd.trim();
  const monthStart = monthStartYmd(todayYmd);
  const empty: RenewalCalendar = {
    todayYmd,
    mode: input.mode,
    groups: [],
    rowCount: 0,
    undatedCount: 0,
    earlierCount: 0,
  };
  if (!monthStart) return empty;

  const rows: RenewalCalendarRow[] = [];
  const seen = new Set<string>();
  const seenEnvelopeMemo = new Set<string>();
  // Memos of installments with no usable date (counted in `undatedCount`): a radar deposit with the same memo and a
  // date takes the place of the undated installment instead of dropping out.
  const undatedEnvelopeMemo = new Set<string>();
  let undatedCount = 0;
  let earlierCount = 0;
  const memoKey = (envelopeId: string, memo: string): string => `${envelopeId}::${memo.toUpperCase()}`;

  const push = (row: RenewalCalendarRow) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    if (row.date < monthStart) {
      earlierCount += 1;
      return;
    }
    rows.push(row);
  };

  for (const item of input.renewals ?? []) {
    const result = renewalRow(item, todayYmd, monthStart);
    if (result === null) continue;
    if (result === 'undated') {
      undatedCount += 1;
      continue;
    }
    if (result === 'earlier') {
      earlierCount += 1;
      continue;
    }
    push(result);
  }

  // Installments first: the radar deposit list also carries pending installments, so a deposit with the same contract
  // and transfer memo as an installment is the same payment and is skipped below.
  for (const inst of input.installments ?? []) {
    if (inst.status === 'paid' || inst.status === 'waived') continue;
    if (inst.bucket === 'paid' || inst.bucket === 'waived') continue;
    const envStatus = inst.envelopeStatus;
    if (envStatus === 'voided' || envStatus === 'declined' || envStatus === 'expired') continue;
    const code = inst.paymentCode.trim();
    if (seen.has(inst.id)) continue;
    const key = code ? memoKey(inst.envelopeId, code) : '';
    if (key && (seenEnvelopeMemo.has(key) || undatedEnvelopeMemo.has(key))) continue;
    const date = validYmd(inst.dueDate);
    if (!date) {
      seen.add(inst.id);
      if (key) undatedEnvelopeMemo.add(key);
      undatedCount += 1;
      continue;
    }
    if (key) seenEnvelopeMemo.add(key);
    const daysUntil = diffYmdDays(date, todayYmd);
    if (daysUntil === null) continue;
    const currency = normalizeCurrency(inst.currency);
    push({
      id: inst.id,
      kind: 'installment',
      dateKind: 'due',
      envelopeId: inst.envelopeId,
      envelopeTitle: inst.envelopeTitle.trim(),
      label: installmentRowLabel(inst.seq, inst.label),
      counterpartyName: inst.signerName?.trim() || inst.signerEmail?.trim() || '',
      amount: amountString(inst.amount, currency),
      currency,
      date,
      daysUntil,
      expiryDate: null,
      renewalNoticeDate: null,
      autoRenew: false,
      paymentCode: code,
      awaitingCheck: false,
      awaitingAccountingMatch: false,
    });
  }

  for (const dep of input.deposits ?? []) {
    const memo = dep.memoToken.trim();
    const key = memo ? memoKey(dep.envelopeId, memo) : '';
    if (key && seenEnvelopeMemo.has(key)) continue;
    // Same payment as an undated installment, already counted as undated.
    const replacesUndated = key !== '' && undatedEnvelopeMemo.has(key);
    let date = validYmd(dep.dueDate);
    if (!date && typeof dep.daysUntilDue === 'number' && Number.isFinite(dep.daysUntilDue)) {
      date = addDaysToYmd(todayYmd, Math.trunc(dep.daysUntilDue));
    }
    const daysUntil = date ? diffYmdDays(date, todayYmd) : null;
    if (!date || daysUntil === null) {
      if (!replacesUndated) undatedCount += 1;
      continue;
    }
    if (replacesUndated) {
      undatedEnvelopeMemo.delete(key);
      undatedCount -= 1;
    }
    if (key) seenEnvelopeMemo.add(key);
    const currency = normalizeCurrency(dep.currency);
    const awaitingCheck = Boolean(dep.signerNoticeAt && dep.signerNoticeAt.trim());
    push({
      id: `deposit:${dep.envelopeId}:${memo || date}`,
      kind: 'deposit',
      dateKind: 'due',
      envelopeId: dep.envelopeId,
      envelopeTitle: dep.title.trim(),
      label: '',
      counterpartyName: dep.signerName?.trim() ?? '',
      amount: amountString(dep.amount, currency),
      currency,
      date,
      daysUntil,
      expiryDate: null,
      renewalNoticeDate: null,
      autoRenew: false,
      paymentCode: memo,
      awaitingCheck,
      awaitingAccountingMatch: !awaitingCheck,
    });
  }

  rows.sort(compareRows);

  const groupMap = new Map<string, RenewalCalendarRow[]>();
  for (const row of rows) {
    const key = calendarGroupKey(row.date, input.mode);
    if (!key) continue;
    const bucket = groupMap.get(key);
    if (bucket) bucket.push(row);
    else groupMap.set(key, [row]);
  }

  const groups: RenewalCalendarGroup[] = Array.from(groupMap.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, groupRows]) => {
      const year = Number(key.slice(0, 4));
      const period = input.mode === 'quarter' ? Number(key.slice(6)) : Number(key.slice(5, 7));
      const renewals = groupRows.filter((row) => row.kind === 'renewal');
      const payments = groupRows.filter((row) => row.kind !== 'renewal');
      const awaiting = payments.filter((row) => row.awaitingCheck);
      return {
        key,
        year,
        period,
        rows: groupRows,
        renewalCount: renewals.length,
        paymentCount: payments.length,
        dueTotals: sumRowsByCurrency(payments.filter((row) => !row.awaitingCheck)),
        awaitingCheckTotals: sumRowsByCurrency(awaiting),
        awaitingCheckCount: awaiting.length,
        renewalValueTotals: sumRowsByCurrency(renewals),
        missingAmountCount: groupRows.filter((row) => row.amount === null).length,
        negativeAmountCount: groupRows.filter((row) => {
          const dec = parseAmount(row.amount);
          return dec !== null && dec.isNegative() && !dec.isZero();
        }).length,
      };
    });

  return {
    todayYmd,
    mode: input.mode,
    groups,
    rowCount: rows.length,
    undatedCount,
    earlierCount,
  };
}

/** `15.000.000 VND + 1.200,50 USD`, or the given fallback when there is nothing to total. */
export function formatCurrencyTotals(
  totals: readonly RenewalCurrencyTotal[],
  locale: RenewalCalendarLocale,
  fallback: string,
): string {
  if (totals.length === 0) return fallback;
  return totals.map((entry) => formatOverdueMoney(entry.total, entry.currency, locale)).join(' + ');
}

function hasBank(bank: OverdueBankProfile | null | undefined): bank is OverdueBankProfile {
  return Boolean(bank && bank.bankName.trim().length > 0 && bank.accountNumber.trim().length > 0);
}

function recipientOf(row: RenewalCalendarRow): string {
  const name = row.counterpartyName.trim();
  if (!name || name === '-' || name === row.envelopeTitle) return '';
  return name;
}

function whenPhrase(row: RenewalCalendarRow, locale: RenewalCalendarLocale): string {
  const display = formatYmdDisplay(row.date);
  if (locale === 'en') {
    if (row.daysUntil < 0) return `was due on ${display}`;
    if (row.daysUntil === 0) return `is due today (${display})`;
    return `is due on ${display}`;
  }
  if (row.daysUntil < 0) return `đã đến hạn ngày ${display}`;
  if (row.daysUntil === 0) return `đến hạn hôm nay (${display})`;
  return `đến hạn ngày ${display}`;
}

/**
 * The bank line goes only on installment reminders. A VietQR deposit pays into the account frozen on the contract when
 * it was sent, which this calendar does not see, so its reminder points to the contract's VietQR code instead of the
 * current default account.
 */
function reminderBank(
  row: RenewalCalendarRow,
  bankProfile: OverdueBankProfile | null | undefined,
): OverdueBankProfile | null {
  if (row.kind !== 'installment') return null;
  return hasBank(bankProfile) ? bankProfile : null;
}

/** Copy-only Zalo reminder for one calendar row. A person pastes and sends it. */
export function buildRenewalZaloReminder(
  row: RenewalCalendarRow,
  bankProfile: OverdueBankProfile | null | undefined,
  locale: RenewalCalendarLocale,
): string {
  const recipient = recipientOf(row);
  const bank = reminderBank(row, bankProfile);
  const amountText = row.amount === null ? null : formatOverdueMoney(row.amount, row.currency, locale);
  const expiryText = row.expiryDate ? formatYmdDisplay(row.expiryDate) : null;
  const noticeText = row.renewalNoticeDate ? formatYmdDisplay(row.renewalNoticeDate) : null;

  if (row.kind === 'renewal') {
    if (locale === 'en') {
      const lines = [
        recipient ? `Hello ${recipient},` : 'Hello,',
        '',
        expiryText
          ? `Our contract "${row.envelopeTitle}" ends on ${expiryText}.`
          : `Our contract "${row.envelopeTitle}" is coming up for renewal.`,
        row.autoRenew
          ? 'It renews automatically. If you would like to change any terms, please let us know'
            + (noticeText ? ` before ${noticeText}.` : ' soon.')
          : 'We would like to agree on the renewal'
            + (noticeText ? ` before the notice date ${noticeText}.` : ' with you soon.'),
        ...(amountText ? [`Current contract value: ${amountText}.`] : []),
        '',
        'Thank you!',
      ];
      return lines.join('\n');
    }
    const lines = [
      recipient ? `Chào anh/chị ${recipient},` : 'Chào anh/chị,',
      '',
      expiryText
        ? `Hợp đồng "${row.envelopeTitle}" giữa hai bên sẽ hết hạn ngày ${expiryText}.`
        : `Hợp đồng "${row.envelopeTitle}" giữa hai bên sắp đến kỳ gia hạn.`,
      row.autoRenew
        ? 'Hợp đồng sẽ tự động gia hạn. Nếu anh/chị muốn điều chỉnh điều khoản, vui lòng phản hồi'
          + (noticeText ? ` trước ngày ${noticeText}.` : ' sớm.')
        : 'Xin phép trao đổi việc gia hạn'
          + (noticeText ? ` trước ngày báo trước ${noticeText}.` : ' với anh/chị trong thời gian tới.'),
      ...(amountText ? [`Giá trị hợp đồng hiện tại: ${amountText}.`] : []),
      '',
      'Xin cảm ơn anh/chị!',
    ];
    return lines.join('\n');
  }

  const what =
    row.kind === 'deposit'
      ? locale === 'en'
        ? 'the VietQR deposit'
        : 'khoản đặt cọc VietQR'
      : locale === 'en'
        ? `installment ${row.label}`
        : `đợt thanh toán ${row.label}`;
  const bankLine = bank
    ? locale === 'en'
      ? `Bank account: ${bank.bankName.trim()} - Acc ${bank.accountNumber.trim()}${
          bank.accountHolder.trim() ? ` - ${bank.accountHolder.trim()}` : ''
        }.`
      : `Thông tin chuyển khoản: ${bank.bankName.trim()} - STK ${bank.accountNumber.trim()}${
          bank.accountHolder.trim() ? ` - Chủ TK ${bank.accountHolder.trim()}` : ''
        }.`
    : row.kind === 'deposit'
      ? locale === 'en'
        ? 'Please pay with the VietQR code on the contract.'
        : 'Anh/chị vui lòng chuyển khoản theo mã VietQR trên hợp đồng.'
      : null;

  if (locale === 'en') {
    const lines = [
      recipient ? `Hello ${recipient},` : 'Hello,',
      '',
      `Friendly reminder: ${what} for "${row.envelopeTitle}" ${whenPhrase(row, locale)}.`,
      ...(amountText ? [`Amount: ${amountText}.`] : []),
      ...(bankLine ? [bankLine] : []),
      ...(row.paymentCode ? [`Transfer memo: ${row.paymentCode}.`] : []),
      '',
      'If you have already paid, please ignore this message. Thank you!',
    ];
    return lines.join('\n');
  }
  const lines = [
    recipient ? `Chào anh/chị ${recipient},` : 'Chào anh/chị,',
    '',
    `Xin phép nhắc ${what} theo hợp đồng "${row.envelopeTitle}" ${whenPhrase(row, locale)}.`,
    ...(amountText ? [`Số tiền: ${amountText}.`] : []),
    ...(bankLine ? [bankLine] : []),
    ...(row.paymentCode ? [`Nội dung chuyển khoản: ${row.paymentCode}.`] : []),
    '',
    'Nếu anh/chị đã chuyển khoản, vui lòng bỏ qua tin nhắn này. Xin cảm ơn!',
  ];
  return lines.join('\n');
}

/** Copy-only short SMS reminder for one calendar row. */
export function buildRenewalSmsReminder(
  row: RenewalCalendarRow,
  bankProfile: OverdueBankProfile | null | undefined,
  locale: RenewalCalendarLocale,
): string {
  const recipient = recipientOf(row);
  const bankForSms = reminderBank(row, bankProfile);
  const amountText = row.amount === null ? null : formatOverdueMoney(row.amount, row.currency, locale);
  const display = formatYmdDisplay(row.date);

  if (row.kind === 'renewal') {
    const expiryText = row.expiryDate ? formatYmdDisplay(row.expiryDate) : display;
    if (locale === 'en') {
      return [
        recipient ? `Renewal notice (${recipient}):` : 'Renewal notice:',
        `contract "${row.envelopeTitle}" ends ${expiryText}.`,
        row.autoRenew ? 'Auto renews; reply to change terms.' : 'Please reply to agree on renewal.',
        'Thank you!',
      ].join(' ');
    }
    return [
      recipient ? `Nhắc gia hạn (${recipient}):` : 'Nhắc gia hạn:',
      `HĐ "${row.envelopeTitle}" hết hạn ${expiryText}.`,
      row.autoRenew ? 'HĐ tự gia hạn, phản hồi nếu cần đổi điều khoản.' : 'Vui lòng phản hồi để gia hạn.',
      'Xin cảm ơn!',
    ].join(' ');
  }

  const holder = bankForSms ? bankForSms.accountHolder.trim() : '';
  if (locale === 'en') {
    const parts = [
      recipient ? `Payment reminder (${recipient}):` : 'Payment reminder:',
      `"${row.envelopeTitle}"${row.label ? ` ${row.label}` : ''} due ${display}${amountText ? `, amount ${amountText}` : ''}.`,
    ];
    if (bankForSms) {
      parts.push(
        `Bank: ${bankForSms.bankName.trim()} Acc ${bankForSms.accountNumber.trim()}${holder ? ` (${holder})` : ''}.`,
      );
    } else if (row.kind === 'deposit') {
      parts.push('Pay with the VietQR code on the contract.');
    }
    if (row.paymentCode) parts.push(`Memo: ${row.paymentCode}.`);
    parts.push('Thank you!');
    return parts.join(' ');
  }
  const parts = [
    recipient ? `Nhắc thanh toán (${recipient}):` : 'Nhắc thanh toán:',
    `HĐ "${row.envelopeTitle}"${row.label ? ` ${row.label}` : ''} hạn ${display}${amountText ? `, số tiền ${amountText}` : ''}.`,
  ];
  if (bankForSms) {
    parts.push(
      `CK: ${bankForSms.bankName.trim()} STK ${bankForSms.accountNumber.trim()}${holder ? ` (${holder})` : ''}.`,
    );
  } else if (row.kind === 'deposit') {
    parts.push('CK theo mã VietQR trên HĐ.');
  }
  if (row.paymentCode) parts.push(`ND: ${row.paymentCode}.`);
  parts.push('Xin cảm ơn!');
  return parts.join(' ');
}

export const RENEWAL_PLAN_MAX_ROWS_PER_GROUP = 10;

function planRowLine(row: RenewalCalendarRow, locale: RenewalCalendarLocale): string {
  const date = formatYmdDisplay(row.date);
  const amount =
    row.amount === null
      ? locale === 'en'
        ? 'no amount'
        : 'chưa có số tiền'
      : formatOverdueMoney(row.amount, row.currency, locale);
  const who = recipientOf(row);
  const whoText = who ? ` (${who})` : '';
  const awaiting = row.awaitingCheck
    ? locale === 'en'
      ? ' (reported paid, awaiting check)'
      : ' (khách báo đã chuyển, chờ đối soát)'
    : '';
  if (locale === 'en') {
    const kind =
      row.kind === 'renewal'
        ? row.dateKind === 'notice'
          ? 'Renewal notice'
          : 'Contract ends'
        : row.kind === 'deposit'
          ? 'VietQR deposit'
          : `Installment ${row.label}`;
    return `- ${date} ${kind}: "${row.envelopeTitle}"${whoText}, ${amount}${awaiting}`;
  }
  const kind =
    row.kind === 'renewal'
      ? row.dateKind === 'notice'
        ? 'Hạn báo gia hạn'
        : 'Hết hạn hợp đồng'
      : row.kind === 'deposit'
        ? 'Đặt cọc VietQR'
        : `Đợt thanh toán ${row.label}`;
  return `- ${date} ${kind}: "${row.envelopeTitle}"${whoText}, ${amount}${awaiting}`;
}

/**
 * The deterministic renewal and fee plan, grouped like the calendar: one heading per period with the
 * per-currency totals, then the dated rows (capped per period). Built without AI; a person copies it.
 * `caveats` puts what the calendar could not see at the top, so a copied plan never reads as complete when it is not.
 */
export function buildRenewalPlanText(
  calendar: RenewalCalendar,
  locale: RenewalCalendarLocale,
  caveats: RenewalPlanCaveats = {},
): string {
  const title =
    locale === 'en'
      ? calendar.mode === 'quarter'
        ? 'Renewal and fee plan by quarter'
        : 'Renewal and fee plan by month'
      : calendar.mode === 'quarter'
        ? 'Kế hoạch gia hạn và thu phí theo quý'
        : 'Kế hoạch gia hạn và thu phí theo tháng';
  const lines: string[] = [title];
  if (caveats.renewalsMissing) {
    lines.push(
      locale === 'en'
        ? 'Note: renewals and deposits could not be loaded, so they are missing from this plan.'
        : 'Lưu ý: không tải được danh sách gia hạn và khoản cọc, kế hoạch này chưa có các mục đó.',
    );
  }
  if (caveats.installmentsMissing) {
    lines.push(
      locale === 'en'
        ? 'Note: installments could not be loaded, so they are missing from this plan.'
        : 'Lưu ý: không tải được các kỳ thu trả góp, kế hoạch này chưa có các kỳ đó.',
    );
  }
  if (caveats.truncated) {
    lines.push(
      locale === 'en'
        ? 'Note: only the first 100 items of each source were read, so later items may be missing.'
        : 'Lưu ý: chỉ đọc 100 mục đầu của mỗi nguồn, có thể thiếu mục về sau.',
    );
  }
  if (calendar.groups.length === 0) {
    lines.push(locale === 'en' ? 'Nothing is due from this month on.' : 'Không có mục nào đến hạn từ tháng này.');
    return lines.join('\n');
  }
  const none = locale === 'en' ? 'none' : 'không có';
  for (const group of calendar.groups) {
    lines.push('');
    const label = formatCalendarGroupLabel(group, calendar.mode, locale);
    const due = formatCurrencyTotals(group.dueTotals, locale, none);
    const renewalValue = formatCurrencyTotals(group.renewalValueTotals, locale, none);
    const awaitingText =
      group.awaitingCheckCount > 0
        ? locale === 'en'
          ? ` Reported paid, awaiting check: ${formatCurrencyTotals(group.awaitingCheckTotals, locale, none)}.`
          : ` Khách báo đã chuyển, chờ đối soát: ${formatCurrencyTotals(group.awaitingCheckTotals, locale, none)}.`
        : '';
    lines.push(
      locale === 'en'
        ? `${label}: ${String(group.renewalCount)} renewal(s), ${String(group.paymentCount)} payment(s). To collect: ${due}.${awaitingText} Renewal value: ${renewalValue}.`
        : `${label}: ${String(group.renewalCount)} hợp đồng gia hạn, ${String(group.paymentCount)} khoản thu. Cần thu: ${due}.${awaitingText} Giá trị gia hạn: ${renewalValue}.`,
    );
    for (const row of group.rows.slice(0, RENEWAL_PLAN_MAX_ROWS_PER_GROUP)) {
      lines.push(planRowLine(row, locale));
    }
    const hidden = group.rows.length - RENEWAL_PLAN_MAX_ROWS_PER_GROUP;
    if (hidden > 0) {
      lines.push(locale === 'en' ? `- and ${String(hidden)} more` : `- và ${String(hidden)} mục khác`);
    }
  }
  return lines.join('\n');
}
