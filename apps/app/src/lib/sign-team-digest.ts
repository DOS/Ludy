// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 75 (#8405): pure weekly team digest. Groups what each staff member must chase (signers still to sign,
// overdue VietQR deposits and installments, renewals due in the next 30 days) by the person who sent the contract,
// reusing the Slice 56 staff grouping. Money stays a decimal string, totalled per currency with Decimal and never
// summed across currencies. The texts are copy-only: a person pastes and sends them on Zalo; nothing is sent here.
import type {
  SignInstallmentPortfolioItem,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
  SignSignerProgressItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { diffYmdDays, formatOverdueMoney, formatYmdDisplay } from './sign-overdue-followup.ts';
import { summarizeSignerProgressByStaff } from './sign-signer-progress-staff.ts';
import {
  formatCurrencyTotals,
  installmentRowLabel,
  type RenewalCurrencyTotal,
} from './sign-renewal-calendar.ts';

type DecimalValue = InstanceType<typeof Decimal>;

export type TeamDigestLocale = 'vi' | 'en';

/** Same key the Slice 56 grouping uses for contracts with no known sender (system or former member). */
export const TEAM_DIGEST_UNASSIGNED = '__system__';
/** Renewals whose notice or expiry date falls within this many days from today. */
export const TEAM_DIGEST_RENEWAL_WINDOW_DAYS = 30;
/** Rows listed per section in a copied text before "and N more". */
export const TEAM_DIGEST_TEXT_MAX_ROWS = 10;
/** The signer progress buckets still waiting for a signature. */
export const TEAM_DIGEST_SIGNER_BUCKETS = ['not_opened', 'opened_not_signed', 'expiring_soon'] as const;
export type TeamDigestSignerBucket = (typeof TEAM_DIGEST_SIGNER_BUCKETS)[number];

export interface TeamDigestMember {
  userId: string;
  email?: string | null | undefined;
  displayName?: string | null | undefined;
}

export interface TeamDigestSigner {
  signerId: string;
  envelopeId: string;
  envelopeTitle: string;
  signerName: string;
  bucket: TeamDigestSignerBucket;
  /** `YYYY-MM-DD` (Vietnam time) the signing link expires, or null. */
  expiresYmd: string | null;
  hasZalo: boolean;
}

export interface TeamDigestPayment {
  id: string;
  kind: 'installment' | 'deposit';
  envelopeId: string;
  envelopeTitle: string;
  /** Installment label (`#2` or `#2 - Phase 2`), empty for deposits. */
  label: string;
  counterpartyName: string;
  /** Canonical decimal string, or null when the source amount is blank or not a number. */
  amount: string | null;
  currency: string;
  dueYmd: string;
  daysOverdue: number;
}

export interface TeamDigestRenewal {
  id: string;
  envelopeId: string;
  envelopeTitle: string;
  counterpartyName: string;
  dateKind: 'notice' | 'expiry';
  dateYmd: string;
  daysUntil: number;
  autoRenew: boolean;
  /** Contract value as a canonical decimal string, or null. */
  contractValue: string | null;
  currency: string;
}

export interface TeamDigestStaff {
  staffKey: string;
  staffId: string | null;
  displayName: string;
  pendingSigners: TeamDigestSigner[];
  overduePayments: TeamDigestPayment[];
  renewals: TeamDigestRenewal[];
  /** Overdue amounts per currency (VND first). */
  overdueTotals: RenewalCurrencyTotal[];
  /** Overdue payments whose amount was blank or not a number (left out of totals, never counted as zero). */
  missingAmountCount: number;
  /** Signers expiring soon or opened without signing, plus overdue payments. */
  urgentCount: number;
  itemCount: number;
}

export interface TeamDigest {
  todayYmd: string;
  staff: TeamDigestStaff[];
  pendingSignerCount: number;
  overduePaymentCount: number;
  renewalCount: number;
  overdueTotals: RenewalCurrencyTotal[];
}

export interface BuildTeamDigestInput {
  todayYmd: string;
  fallbackLabel: string;
  signerProgress?: readonly SignSignerProgressItem[] | null | undefined;
  installments?: readonly SignInstallmentPortfolioItem[] | null | undefined;
  renewals?: readonly SignObligationRenewalListItem[] | null | undefined;
  deposits?: readonly SignRadarDepositItem[] | null | undefined;
  /** Envelopes used only to find who sent a contract (installments and deposits do not carry it). */
  envelopes?: readonly { id: string; createdBy?: string | null | undefined }[] | null | undefined;
  members?: readonly TeamDigestMember[] | null | undefined;
  renewalWindowDays?: number | undefined;
}

/** What a copied digest must say about data it could not see. */
export interface TeamDigestCaveats {
  signersMissing?: boolean | undefined;
  installmentsMissing?: boolean | undefined;
  renewalsMissing?: boolean | undefined;
  truncated?: boolean | undefined;
  /** The sender list was cut off or failed, so some payments may sit in the unassigned group. */
  sendersUnknown?: boolean | undefined;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const CLOSED_ENVELOPE = new Set(['voided', 'declined', 'expired']);

function validYmd(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = YMD_RE.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return trimmed;
}

function addDays(todayYmd: string, delta: number): string | null {
  const match = YMD_RE.exec(todayYmd);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) + delta * MS_PER_DAY;
  return new Date(ms).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` in Vietnam time (UTC+7) of an ISO timestamp, or null. */
export function vnYmdFromIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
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

/** Sums amounts per currency with Decimal; blank amounts are skipped, never counted as zero. VND first. */
export function sumTeamDigestByCurrency(
  rows: readonly { amount: string | null; currency: string }[],
): RenewalCurrencyTotal[] {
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

function staffKeyOf(createdBy: string | null | undefined): string {
  const trimmed = createdBy?.trim();
  return trimmed ? trimmed : TEAM_DIGEST_UNASSIGNED;
}

function memberName(member: TeamDigestMember | undefined): string {
  return member?.displayName?.trim() || member?.email?.trim() || '';
}

function isPendingSignerBucket(bucket: string): bucket is TeamDigestSignerBucket {
  return (TEAM_DIGEST_SIGNER_BUCKETS as readonly string[]).includes(bucket);
}

function renewalEntry(
  item: SignObligationRenewalListItem,
  todayYmd: string,
  windowEnd: string,
): TeamDigestRenewal | null {
  const obligation = item.obligation;
  if (obligation.supersededByEnvelopeId || obligation.status === 'dismissed') return null;
  if (CLOSED_ENVELOPE.has(item.envelope.status)) return null;
  const noticeDays = obligation.renewalNoticeDays;
  const notice = typeof noticeDays === 'number' && noticeDays > 0 ? validYmd(item.renewalNoticeDate) : null;
  const expiry = validYmd(obligation.expiryDate);
  const inWindow = (ymd: string | null): ymd is string => ymd !== null && ymd >= todayYmd && ymd <= windowEnd;
  let dateYmd: string;
  let dateKind: 'notice' | 'expiry';
  if (inWindow(notice)) {
    dateYmd = notice;
    dateKind = 'notice';
  } else if (inWindow(expiry)) {
    dateYmd = expiry;
    dateKind = 'expiry';
  } else {
    return null;
  }
  const daysUntil = diffYmdDays(dateYmd, todayYmd);
  if (daysUntil === null) return null;
  const currency = normalizeCurrency(obligation.currency);
  return {
    id: `renewal:${item.envelope.id}`,
    envelopeId: item.envelope.id,
    envelopeTitle: item.envelope.title.trim(),
    counterpartyName: obligation.counterpartyName?.trim() ?? '',
    dateKind,
    dateYmd,
    daysUntil,
    autoRenew: obligation.autoRenew,
    contractValue: amountString(obligation.contractValue, currency),
    currency,
  };
}

/**
 * Builds the digest. Each item goes to the staff member who sent its contract: signer rows carry the sender, renewals
 * carry their envelope, and installments and deposits are matched to a sender through `envelopes`, the renewals and
 * the signer rows. An item with no known sender goes to the unassigned group (system or former member).
 */
export function buildTeamDigest(input: BuildTeamDigestInput): TeamDigest {
  const todayYmd = input.todayYmd.trim();
  const windowDays = input.renewalWindowDays ?? TEAM_DIGEST_RENEWAL_WINDOW_DAYS;
  const windowEnd = validYmd(todayYmd) ? addDays(todayYmd, windowDays) : null;
  const empty: TeamDigest = {
    todayYmd,
    staff: [],
    pendingSignerCount: 0,
    overduePaymentCount: 0,
    renewalCount: 0,
    overdueTotals: [],
  };
  if (!windowEnd) return empty;

  const membersById = new Map<string, TeamDigestMember>();
  for (const member of input.members ?? []) membersById.set(member.userId, member);

  // Who sent each contract.
  const senderOf = new Map<string, string>();
  for (const env of input.envelopes ?? []) senderOf.set(env.id, staffKeyOf(env.createdBy));
  for (const item of input.renewals ?? []) senderOf.set(item.envelope.id, staffKeyOf(item.envelope.createdBy));
  for (const item of input.signerProgress ?? []) {
    if (item.createdBy?.trim() && !senderOf.has(item.envelopeId)) senderOf.set(item.envelopeId, item.createdBy.trim());
  }

  // Signers still to sign, grouped with the Slice 56 helper (its names and its order seed the staff list).
  const seenSigners = new Set<string>();
  const pendingSignerRows: SignSignerProgressItem[] = [];
  for (const item of input.signerProgress ?? []) {
    if (!isPendingSignerBucket(item.bucket)) continue;
    if (CLOSED_ENVELOPE.has(item.envelopeStatus) || item.envelopeStatus === 'completed') continue;
    if (seenSigners.has(item.signerId)) continue;
    seenSigners.add(item.signerId);
    pendingSignerRows.push(item);
  }

  const staffMap = new Map<string, TeamDigestStaff>();
  const ensureStaff = (staffKey: string, nameHint?: string): TeamDigestStaff => {
    const existing = staffMap.get(staffKey);
    if (existing) return existing;
    const staffId = staffKey === TEAM_DIGEST_UNASSIGNED ? null : staffKey;
    const displayName =
      staffId === null
        ? input.fallbackLabel
        : memberName(membersById.get(staffId)) || nameHint?.trim() || input.fallbackLabel;
    const created: TeamDigestStaff = {
      staffKey,
      staffId,
      displayName,
      pendingSigners: [],
      overduePayments: [],
      renewals: [],
      overdueTotals: [],
      missingAmountCount: 0,
      urgentCount: 0,
      itemCount: 0,
    };
    staffMap.set(staffKey, created);
    return created;
  };

  for (const summary of summarizeSignerProgressByStaff(pendingSignerRows, input.fallbackLabel)) {
    const key = summary.staffId ?? TEAM_DIGEST_UNASSIGNED;
    const staff = ensureStaff(key, summary.displayName === input.fallbackLabel ? '' : summary.displayName);
    staff.urgentCount += summary.urgentCount;
  }
  for (const item of pendingSignerRows) {
    const staff = ensureStaff(staffKeyOf(item.createdBy), item.createdByName ?? '');
    staff.pendingSigners.push({
      signerId: item.signerId,
      envelopeId: item.envelopeId,
      envelopeTitle: item.envelopeTitle.trim(),
      signerName: item.signerName.trim() || item.signerEmail?.trim() || '',
      bucket: item.bucket as TeamDigestSignerBucket,
      expiresYmd: vnYmdFromIso(item.expiresAt),
      hasZalo: item.hasZalo,
    });
  }

  // Overdue installments first; a radar deposit with the same contract and transfer memo is the same payment.
  const memoKey = (envelopeId: string, memo: string): string => `${envelopeId}::${memo.toUpperCase()}`;
  const seenMemo = new Set<string>();
  const seenPayment = new Set<string>();
  for (const inst of input.installments ?? []) {
    if (inst.status === 'paid' || inst.status === 'waived') continue;
    if (inst.bucket === 'paid' || inst.bucket === 'waived') continue;
    if (CLOSED_ENVELOPE.has(inst.envelopeStatus)) continue;
    if (seenPayment.has(inst.id)) continue;
    const code = inst.paymentCode.trim();
    if (code) seenMemo.add(memoKey(inst.envelopeId, code));
    const due = validYmd(inst.dueDate);
    const diff = due ? diffYmdDays(due, todayYmd) : null;
    if (!due || diff === null || diff >= 0) continue;
    seenPayment.add(inst.id);
    const currency = normalizeCurrency(inst.currency);
    const staff = ensureStaff(senderOf.get(inst.envelopeId) ?? TEAM_DIGEST_UNASSIGNED);
    staff.overduePayments.push({
      id: inst.id,
      kind: 'installment',
      envelopeId: inst.envelopeId,
      envelopeTitle: inst.envelopeTitle.trim(),
      label: installmentRowLabel(inst.seq, inst.label),
      counterpartyName: inst.signerName?.trim() || inst.signerEmail?.trim() || '',
      amount: amountString(inst.amount, currency),
      currency,
      dueYmd: due,
      daysOverdue: -diff,
    });
  }

  for (const dep of input.deposits ?? []) {
    const memo = dep.memoToken.trim();
    if (memo && seenMemo.has(memoKey(dep.envelopeId, memo))) continue;
    // A deposit the signer reported as transferred waits for a person's check: it is not chased as overdue.
    if (dep.signerNoticeAt?.trim()) continue;
    let due = validYmd(dep.dueDate);
    if (!due && typeof dep.daysUntilDue === 'number' && Number.isFinite(dep.daysUntilDue)) {
      due = addDays(todayYmd, Math.trunc(dep.daysUntilDue));
    }
    const diff = due ? diffYmdDays(due, todayYmd) : null;
    if (!due || diff === null || diff >= 0) continue;
    const id = `deposit:${dep.envelopeId}:${memo || due}`;
    if (seenPayment.has(id)) continue;
    seenPayment.add(id);
    if (memo) seenMemo.add(memoKey(dep.envelopeId, memo));
    const currency = normalizeCurrency(dep.currency);
    const staff = ensureStaff(senderOf.get(dep.envelopeId) ?? TEAM_DIGEST_UNASSIGNED);
    staff.overduePayments.push({
      id,
      kind: 'deposit',
      envelopeId: dep.envelopeId,
      envelopeTitle: dep.title.trim(),
      label: '',
      counterpartyName: dep.signerName?.trim() ?? '',
      amount: amountString(dep.amount, currency),
      currency,
      dueYmd: due,
      daysOverdue: -diff,
    });
  }

  const seenRenewal = new Set<string>();
  for (const item of input.renewals ?? []) {
    const entry = renewalEntry(item, todayYmd, windowEnd);
    if (!entry || seenRenewal.has(entry.id)) continue;
    seenRenewal.add(entry.id);
    ensureStaff(staffKeyOf(item.envelope.createdBy)).renewals.push(entry);
  }

  const staff = Array.from(staffMap.values())
    .map((entry) => {
      entry.pendingSigners.sort((a, b) => {
        const rank = (s: TeamDigestSigner) => (s.bucket === 'expiring_soon' ? 0 : s.bucket === 'opened_not_signed' ? 1 : 2);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        const byTitle = a.envelopeTitle.localeCompare(b.envelopeTitle);
        return byTitle !== 0 ? byTitle : a.signerId.localeCompare(b.signerId);
      });
      entry.overduePayments.sort((a, b) =>
        a.daysOverdue !== b.daysOverdue ? b.daysOverdue - a.daysOverdue : a.id.localeCompare(b.id),
      );
      entry.renewals.sort((a, b) =>
        a.daysUntil !== b.daysUntil ? a.daysUntil - b.daysUntil : a.id.localeCompare(b.id),
      );
      entry.overdueTotals = sumTeamDigestByCurrency(entry.overduePayments);
      entry.missingAmountCount = entry.overduePayments.filter((row) => row.amount === null).length;
      entry.urgentCount += entry.overduePayments.length;
      entry.itemCount = entry.pendingSigners.length + entry.overduePayments.length + entry.renewals.length;
      return entry;
    })
    .filter((entry) => entry.itemCount > 0)
    // Slice 56 order: most urgent first, then most items, the unassigned group last, then by name.
    .sort((a, b) => {
      if (a.urgentCount !== b.urgentCount) return b.urgentCount - a.urgentCount;
      if (a.itemCount !== b.itemCount) return b.itemCount - a.itemCount;
      if (a.staffKey === TEAM_DIGEST_UNASSIGNED && b.staffKey !== TEAM_DIGEST_UNASSIGNED) return 1;
      if (b.staffKey === TEAM_DIGEST_UNASSIGNED && a.staffKey !== TEAM_DIGEST_UNASSIGNED) return -1;
      return a.displayName.localeCompare(b.displayName);
    });

  const allPayments = staff.flatMap((entry) => entry.overduePayments);
  return {
    todayYmd,
    staff,
    pendingSignerCount: staff.reduce((sum, entry) => sum + entry.pendingSigners.length, 0),
    overduePaymentCount: allPayments.length,
    renewalCount: staff.reduce((sum, entry) => sum + entry.renewals.length, 0),
    overdueTotals: sumTeamDigestByCurrency(allPayments),
  };
}

function signerStateText(bucket: TeamDigestSignerBucket, locale: TeamDigestLocale): string {
  if (locale === 'en') {
    if (bucket === 'expiring_soon') return 'link expiring soon';
    if (bucket === 'opened_not_signed') return 'opened, not signed';
    return 'not opened yet';
  }
  if (bucket === 'expiring_soon') return 'sắp hết hạn ký';
  if (bucket === 'opened_not_signed') return 'đã mở, chưa ký';
  return 'chưa mở';
}

function signerLine(row: TeamDigestSigner, locale: TeamDigestLocale): string {
  const who = row.signerName ? ` ${row.signerName}` : '';
  const expires = row.expiresYmd
    ? locale === 'en'
      ? `, link expires ${formatYmdDisplay(row.expiresYmd)}`
      : `, hết hạn ký ${formatYmdDisplay(row.expiresYmd)}`
    : '';
  const state = signerStateText(row.bucket, locale);
  return locale === 'en'
    ? `- "${row.envelopeTitle}": waiting for${who || ' the signer'} (${state})${expires}`
    : `- "${row.envelopeTitle}": chờ${who || ' người ký'} ký (${state})${expires}`;
}

function paymentLine(row: TeamDigestPayment, locale: TeamDigestLocale): string {
  const amount =
    row.amount === null
      ? locale === 'en'
        ? 'no amount'
        : 'chưa có số tiền'
      : formatOverdueMoney(row.amount, row.currency, locale);
  const who = row.counterpartyName && row.counterpartyName !== row.envelopeTitle ? ` (${row.counterpartyName})` : '';
  const due = formatYmdDisplay(row.dueYmd);
  if (locale === 'en') {
    const kind = row.kind === 'deposit' ? 'VietQR deposit' : `installment ${row.label}`;
    return `- "${row.envelopeTitle}"${who}, ${kind}: ${amount}, ${String(row.daysOverdue)} day(s) overdue (due ${due})`;
  }
  const kind = row.kind === 'deposit' ? 'đặt cọc VietQR' : `kỳ thu ${row.label}`;
  return `- "${row.envelopeTitle}"${who}, ${kind}: ${amount}, quá hạn ${String(row.daysOverdue)} ngày (hạn ${due})`;
}

function renewalLine(row: TeamDigestRenewal, locale: TeamDigestLocale): string {
  const who = row.counterpartyName ? ` (${row.counterpartyName})` : '';
  const date = formatYmdDisplay(row.dateYmd);
  if (locale === 'en') {
    const kind = row.dateKind === 'notice' ? 'renewal notice due' : 'contract ends';
    const when = row.daysUntil === 0 ? 'today' : `in ${String(row.daysUntil)} day(s)`;
    const auto = row.autoRenew ? ', renews automatically' : '';
    return `- "${row.envelopeTitle}"${who}: ${kind} ${date} (${when})${auto}`;
  }
  const kind = row.dateKind === 'notice' ? 'hạn báo gia hạn' : 'hết hạn hợp đồng';
  const when = row.daysUntil === 0 ? 'hôm nay' : `còn ${String(row.daysUntil)} ngày`;
  const auto = row.autoRenew ? ', tự gia hạn' : '';
  return `- "${row.envelopeTitle}"${who}: ${kind} ${date} (${when})${auto}`;
}

function pushCapped<T>(lines: string[], rows: readonly T[], render: (row: T) => string, locale: TeamDigestLocale) {
  for (const row of rows.slice(0, TEAM_DIGEST_TEXT_MAX_ROWS)) lines.push(render(row));
  const hidden = rows.length - TEAM_DIGEST_TEXT_MAX_ROWS;
  if (hidden > 0) lines.push(locale === 'en' ? `- and ${String(hidden)} more` : `- và ${String(hidden)} mục khác`);
}

function staffSectionLines(staff: TeamDigestStaff, locale: TeamDigestLocale): string[] {
  const lines: string[] = [];
  if (staff.pendingSigners.length > 0) {
    lines.push(
      locale === 'en'
        ? `Waiting for signature (${String(staff.pendingSigners.length)}):`
        : `Chờ ký (${String(staff.pendingSigners.length)}):`,
    );
    pushCapped(lines, staff.pendingSigners, (row) => signerLine(row, locale), locale);
  }
  if (staff.overduePayments.length > 0) {
    const none = locale === 'en' ? 'no amount' : 'chưa có số tiền';
    const total = formatCurrencyTotals(staff.overdueTotals, locale, none);
    lines.push(
      locale === 'en'
        ? `Overdue payments (${String(staff.overduePayments.length)}), total ${total}:`
        : `Khoản thu quá hạn (${String(staff.overduePayments.length)}), tổng ${total}:`,
    );
    pushCapped(lines, staff.overduePayments, (row) => paymentLine(row, locale), locale);
    if (staff.missingAmountCount > 0) {
      lines.push(
        locale === 'en'
          ? `(${String(staff.missingAmountCount)} item(s) without an amount are not in the total.)`
          : `(${String(staff.missingAmountCount)} mục chưa có số tiền, không tính vào tổng.)`,
      );
    }
  }
  if (staff.renewals.length > 0) {
    lines.push(
      locale === 'en'
        ? `Renewals in the next ${String(TEAM_DIGEST_RENEWAL_WINDOW_DAYS)} days (${String(staff.renewals.length)}):`
        : `Gia hạn trong ${String(TEAM_DIGEST_RENEWAL_WINDOW_DAYS)} ngày tới (${String(staff.renewals.length)}):`,
    );
    pushCapped(lines, staff.renewals, (row) => renewalLine(row, locale), locale);
  }
  if (lines.length === 0) {
    lines.push(locale === 'en' ? 'Nothing to chase this week.' : 'Tuần này không có việc cần theo dõi.');
  }
  return lines;
}

/** True when the server counted more rows in a pending signer bucket than the page it returned. */
export function teamDigestSignersTruncated(
  pages: readonly {
    bucket: TeamDigestSignerBucket;
    items: readonly unknown[];
    counts?: Partial<Record<TeamDigestSignerBucket, number>> | null | undefined;
  }[],
): boolean {
  return pages.some((page) => (page.counts?.[page.bucket] ?? 0) > page.items.length);
}

/**
 * True when payments may sit in the unassigned group only because the sender list was incomplete:
 * the completed contract list failed, was cut off, or is not available, and there are payments to map.
 */
export function teamDigestSendersUnknown(input: {
  paymentCount: number;
  envelopesSupported: boolean;
  envelopesFailed: boolean;
  envelopes?: { items: readonly unknown[]; hasMore?: boolean | undefined; totalCount?: number | undefined } | null | undefined;
}): boolean {
  if (input.paymentCount <= 0) return false;
  if (!input.envelopesSupported || input.envelopesFailed) return true;
  const page = input.envelopes;
  if (!page) return false;
  return page.hasMore === true || (page.totalCount ?? 0) > page.items.length;
}

function caveatLines(caveats: TeamDigestCaveats, locale: TeamDigestLocale): string[] {
  const lines: string[] = [];
  if (caveats.signersMissing) {
    lines.push(
      locale === 'en'
        ? 'Note: signers waiting to sign could not be loaded, so they are missing.'
        : 'Lưu ý: không tải được danh sách người chờ ký, bản tin này chưa có mục đó.',
    );
  }
  if (caveats.installmentsMissing) {
    lines.push(
      locale === 'en'
        ? 'Note: installments could not be loaded, so they are missing.'
        : 'Lưu ý: không tải được các kỳ thu trả góp, bản tin này chưa có mục đó.',
    );
  }
  if (caveats.renewalsMissing) {
    lines.push(
      locale === 'en'
        ? 'Note: renewals and deposits could not be loaded, so they are missing.'
        : 'Lưu ý: không tải được danh sách gia hạn và khoản cọc, bản tin này chưa có các mục đó.',
    );
  }
  if (caveats.truncated) {
    lines.push(
      locale === 'en'
        ? 'Note: only the first 100 items of each source were read, so later items may be missing.'
        : 'Lưu ý: chỉ đọc 100 mục đầu của mỗi nguồn, có thể thiếu mục về sau.',
    );
  }
  if (caveats.sendersUnknown) {
    lines.push(
      locale === 'en'
        ? 'Note: the sender of some payments is unknown, so they may be listed under System / former member.'
        : 'Lưu ý: chưa rõ người gửi của một số khoản thu, khoản đó có thể nằm ở nhóm Hệ thống / Thành viên cũ.',
    );
  }
  return lines;
}

/** Copy-only text for one staff member: the owner pastes it into a Zalo chat with that person and sends it. */
export function buildStaffDigestText(
  staff: TeamDigestStaff,
  todayYmd: string,
  locale: TeamDigestLocale,
  caveats: TeamDigestCaveats = {},
): string {
  const date = formatYmdDisplay(todayYmd);
  const title =
    locale === 'en'
      ? `Hi ${staff.displayName}, here is what to chase this week (${date}):`
      : `Chào ${staff.displayName}, đây là việc cần theo dõi tuần này (${date}):`;
  return [title, ...caveatLines(caveats, locale), ...staffSectionLines(staff, locale)].join('\n');
}

/**
 * The whole team digest as one copy-only text. `vyLines` (an AI draft a person has read and edited) goes on top only
 * when the person chose to include it; the deterministic sections never depend on it.
 */
export function buildTeamDigestText(
  digest: TeamDigest,
  locale: TeamDigestLocale,
  options: { caveats?: TeamDigestCaveats | undefined; vyLines?: readonly string[] | undefined } = {},
): string {
  const date = formatYmdDisplay(digest.todayYmd);
  const lines: string[] = [
    locale === 'en' ? `Weekly team digest (${date})` : `Bản tin việc của nhóm trong tuần (${date})`,
  ];
  lines.push(...caveatLines(options.caveats ?? {}, locale));
  const vyLines = (options.vyLines ?? []).map((line) => line.trim()).filter((line) => line.length > 0);
  if (vyLines.length > 0) {
    lines.push(locale === 'en' ? 'Vy summary (whole business, reviewed):' : 'Vy tóm tắt (cả doanh nghiệp, đã xem lại):');
    for (const line of vyLines) lines.push(`- ${line}`);
  }
  if (digest.staff.length === 0) {
    lines.push(locale === 'en' ? 'Nothing to chase this week.' : 'Tuần này không có việc cần theo dõi.');
    return lines.join('\n');
  }
  const none = locale === 'en' ? 'none' : 'không có';
  lines.push(
    locale === 'en'
      ? `In total: ${String(digest.pendingSignerCount)} signer(s) waiting, ${String(digest.overduePaymentCount)} overdue payment(s) (${formatCurrencyTotals(digest.overdueTotals, locale, none)}), ${String(digest.renewalCount)} renewal(s) due.`
      : `Tổng cộng: ${String(digest.pendingSignerCount)} người chờ ký, ${String(digest.overduePaymentCount)} khoản thu quá hạn (${formatCurrencyTotals(digest.overdueTotals, locale, none)}), ${String(digest.renewalCount)} hợp đồng sắp gia hạn.`,
  );
  for (const staff of digest.staff) {
    lines.push('');
    lines.push(`${staff.displayName}:`);
    lines.push(...staffSectionLines(staff, locale));
  }
  return lines.join('\n');
}
