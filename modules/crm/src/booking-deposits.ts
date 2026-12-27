// SPDX-License-Identifier: AGPL-3.0-only
// Booking Deposit Holds, VietQR info, deterministic bank-feed/Tingee matching, expiry sweep,
// strictly human-only paid confirmation, and single deposit reminder email (#12388, Wave F2).
// - AI/MCP/system actors NEVER confirm a booking deposit paid (enforced here AND by `ludy_crm.booking_deposit_guard()`).
// - Deterministic matching runs via Finance port `finance.bank.booking_deposit_matches` (strictly live `provider = 'tingee'`,
//   never `sandbox`, zero cross-module SQL) and works 100% with AI off.
// - Confirming a deposit transitions `awaiting_deposit -> confirmed`, increments `revision` (closing pre-confirm manage links),
//   queues confirmation mail + optional Google Meet + booking reminders, and NEVER auto-posts to the Finance ledger (#61).
// - Expired unpaid holds (`awaiting_deposit` + `deposit_status = 'pending'` + `deposit_expires_at <= now`) are released
//   by `crm.booking.expire_deposits` (system-only); staged `'proposed'` matches are NEVER auto-expired.
import { z } from 'zod';
import { sql } from 'kysely';
import {
  BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN,
  vietnamDayOf,
  zBookingDepositCancelForRefund,
  zBookingDepositConfirm,
  zBookingDepositDismiss,
  zBookingDepositInfoQuery,
  zBookingDepositRemind,
  zBookingDepositResolveLate,
  zBookingDepositReviewCredit,
  zBookingDepositSyncMatches,
  zId,
  zPublicBookingDepositVietQr,
  type BookingDepositInfo,
  type BookingDepositPaidSource,
  type BookingDepositRemindResult,
  type BookingDepositReviewCredit,
  type BookingDepositStatus,
  type BookingDepositSyncMatchesResult,
  type FinanceBookingDepositMatchCandidate,
  type FinanceBookingDepositMatchItem,
  type FinanceBookingDepositMatchResult,
  type FinanceBookingDepositReviewEntry,
  type FinanceBookingDepositVietQrInfoResult,
  type LocalizationPack,
  type PublicBookingDepositVietQr,
  type PublicPaymentCollectionView,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { createMailMessage, isEmailUnsubscribed, isSuppressed, mailAddressHash } from '@ludy/kernel';
import { money, vietQrForBank } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { parseStoredAttributionJson, recordPartyAttributionTouch } from './attribution.ts';
import {
  BOOKING_MAIL_TEMPLATE,
  SUBJECTS,
  bookingOfCaller,
  eventTypeOf,
  eventsOf,
  holdHosts,
  hostsOf,
  lockBooking,
  lockHosts,
  meetReady,
  queueBookingMails,
  readableBooking,
  scheduled,
  slotCheck,
  wallTime,
} from './bookings.ts';
import { isFinanceActive, resolveQuoteIssuerEntityId } from './quote-stock-catalog.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const EXPIRE_BATCH_MAX = 200;
const EXPIRE_PAGES_MAX = 5;
const SYNC_BOOKINGS_MAX = 200;
const SYNC_PAGES_MAX = 5;
const SYNC_RETRY_CHUNK_SIZE = 25;
const LATE_MATCH_WINDOW_MS = 30 * 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function bookingDepositHasCollection(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  bookingId: string,
): Promise<boolean | null> {
  const { rows } = await sql<{ collected: boolean | null }>`
    SELECT ludy_crm.booking_deposit_has_collection(${ctx.orgId}::uuid, ${bookingId}::uuid) AS collected
  `.execute(ctx.trx);
  return rows[0]?.collected ?? null;
}

async function queryFinanceDepositMatchesResilient(
  ctx: Pick<QueryContext, 'query'>,
  candidates: readonly FinanceBookingDepositMatchCandidate[],
): Promise<{
  ok: boolean;
  truncated: boolean;
  truncatedBookingIds: Set<string>;
  matches: FinanceBookingDepositMatchItem[];
  reviewEntries: FinanceBookingDepositReviewEntry[];
}> {
  if (candidates.length === 0) {
    return { ok: true, truncated: false, truncatedBookingIds: new Set(), matches: [], reviewEntries: [] };
  }
  const initial = await ctx.query<FinanceBookingDepositMatchResult>('finance.bank.booking_deposit_matches', {
    bookings: [...candidates],
  });
  if (initial.status === 'ok' && initial.value.truncated !== true) {
    return {
      ok: true,
      truncated: false,
      truncatedBookingIds: new Set(),
      matches: initial.value.matches,
      reviewEntries: initial.value.reviewEntries ?? [],
    };
  }
  if (initial.status !== 'ok') {
    return {
      ok: false,
      truncated: true,
      truncatedBookingIds: new Set(candidates.map((c) => c.bookingId)),
      matches: [],
      reviewEntries: [],
    };
  }
  if (candidates.length === 1) {
    return {
      ok: true,
      truncated: true,
      truncatedBookingIds: new Set([candidates[0]!.bookingId]),
      matches: initial.value.matches,
      reviewEntries: initial.value.reviewEntries ?? [],
    };
  }

  // Retry with smaller sub-batches when Finance hits its row limit across a wide date/entity window (#12388).
  const chunkSize = candidates.length > SYNC_RETRY_CHUNK_SIZE ? SYNC_RETRY_CHUNK_SIZE : 1;
  const matches: FinanceBookingDepositMatchItem[] = [];
  const reviewEntries: FinanceBookingDepositReviewEntry[] = [];
  const truncatedBookingIds = new Set<string>();
  let truncated = false;
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const slice = candidates.slice(i, i + chunkSize);
    const sub = await queryFinanceDepositMatchesResilient(ctx, slice);
    if (!sub.ok || sub.truncated) {
      truncated = true;
      for (const id of sub.truncatedBookingIds) truncatedBookingIds.add(id);
    }
    matches.push(...sub.matches);
    reviewEntries.push(...sub.reviewEntries);
  }
  return { ok: true, truncated, truncatedBookingIds, matches, reviewEntries };
}

function parseRefundCredits(raw: unknown): BookingDepositReviewCredit[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BookingDepositReviewCredit[] = [];
  for (const item of raw) {
    const parsed = zBookingDepositReviewCredit.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out.length > 0 ? out : null;
}

// Non-PII refund credit projection for audit events (avoids keys/property reads named `reason`, which collides with
// classified free-text columns in other tables; #12388).
function toAuditRefundCredits(
  credits: readonly BookingDepositReviewCredit[],
): Array<{ source: BookingDepositReviewCredit['source']; refId: string; amount: string; creditKind: BookingDepositReviewCredit['reason'] }> {
  return credits.map(({ source, refId, amount, reason: creditKind }) => ({ source, refId, amount, creditKind }));
}

// Build bidirectional equivalence map between a collected Tingee intent and its paired bank-feed settlement line(s)
// returned by Finance (1-to-1 or 1-to-many for multi-partial transfers) so bank-first + Tingee-second (or vice versa)
// is ALWAYS treated as one logical payment (#12388).
function buildPairedCreditMap(
  matches: readonly FinanceBookingDepositMatchItem[],
  reviewEntries: readonly FinanceBookingDepositReviewEntry[],
): Map<string, Set<string>> {
  const paired = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    const set = paired.get(from);
    if (set) set.add(to);
    else paired.set(from, new Set([to]));
  };
  const link = (intentId: string, bankLineId: string) => {
    const pcKey = `payment_collection:${intentId}`;
    const bfKey = `bank_feed:${bankLineId}`;
    addEdge(pcKey, bfKey);
    addEdge(bfKey, pcKey);
  };
  for (const m of matches) {
    if (m.source === 'payment_collection' && m.pairedBankLineId) link(m.refId, m.pairedBankLineId);
  }
  for (const e of reviewEntries) {
    if (e.source === 'payment_collection') {
      if (e.pairedBankLineId) link(e.refId, e.pairedBankLineId);
      for (const lineId of e.pairedBankLineIds ?? []) {
        link(e.refId, lineId);
      }
    }
  }
  return paired;
}

function expandKeysWithPaired(keys: Set<string>, paired: Map<string, Set<string>>): void {
  const additions: string[] = [];
  for (const key of keys) {
    const mates = paired.get(key);
    if (!mates) continue;
    for (const mate of mates) {
      if (!keys.has(mate)) additions.push(mate);
    }
  }
  for (const mate of additions) keys.add(mate);
}

// Check whether (source, refId) matches a booking's dismissed reference OR its dismissed paired settlement reference
// (either stored in `deposit_dismissed_paired_ref_id` or linked via the live Finance `paired` map; #12388).
function isDismissedDepositRef(
  row: {
    deposit_dismissed_source: string | null;
    deposit_dismissed_ref_id: string | null;
    deposit_dismissed_paired_ref_id: string | null;
  },
  source: string,
  refId: string,
  paired?: Map<string, Set<string>>,
): boolean {
  if (!row.deposit_dismissed_source || !row.deposit_dismissed_ref_id) return false;
  if (row.deposit_dismissed_source === source && row.deposit_dismissed_ref_id === refId) return true;
  if (
    row.deposit_dismissed_paired_ref_id &&
    row.deposit_dismissed_source !== source &&
    row.deposit_dismissed_paired_ref_id === refId
  ) {
    return true;
  }
  if (paired) {
    const dismissedKey = `${row.deposit_dismissed_source}:${row.deposit_dismissed_ref_id}`;
    if (paired.get(dismissedKey)?.has(`${source}:${refId}`)) return true;
  }
  return false;
}

// Look up all deposit references already claimed by bookings in the org — checking primary proposed/paid columns
// AND secondary credits stored inside `deposit_refund_credits` JSONB arrays — expanded with paired settlement refs (#12388).
async function findClaimedDepositRefs(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  refIds: readonly string[],
  paired: Map<string, Set<string>>,
  excludeBookingId?: string,
): Promise<Map<string, string>> {
  const claimedByRef = new Map<string, string>();
  const expandedRefIds = new Set<string>(refIds);
  for (const [k, mates] of paired.entries()) {
    const kId = k.slice(k.indexOf(':') + 1);
    if (!expandedRefIds.has(kId)) continue;
    for (const v of mates) {
      expandedRefIds.add(v.slice(v.indexOf(':') + 1));
    }
  }
  const allIds = [...expandedRefIds];
  if (allIds.length === 0) return claimedByRef;

  let query = ctx.trx
    .selectFrom('ludy_crm.booking')
    .select([
      'id',
      'deposit_status',
      'deposit_proposed_source',
      'deposit_proposed_ref_id',
      'deposit_paid_source',
      'deposit_paid_ref_id',
      'deposit_refund_credits',
    ])
    .where('org_id', '=', ctx.orgId)
    .where((eb) =>
      eb.or([
        eb.and([eb('deposit_status', 'in', ['proposed', 'late_received', 'refund_marked']), eb('deposit_proposed_ref_id', 'in', allIds)]),
        eb.and([eb('deposit_status', '=', 'paid'), eb('deposit_paid_ref_id', 'in', allIds)]),
        eb.and([
          eb('deposit_status', '=', 'refund_marked'),
          eb('deposit_refund_credits', 'is not', null),
          sql<boolean>`EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(deposit_refund_credits) AS rc
            WHERE rc ->> 'refId' = ANY(${allIds}::text[])
          )`,
        ]),
      ]),
    );
  if (excludeBookingId) {
    query = query.where('id', '<>', excludeBookingId);
  }
  const rows = await query.execute();
  const mark = (key: string, ownerId: string) => {
    if (!claimedByRef.has(key)) claimedByRef.set(key, ownerId);
    const mates = paired.get(key);
    if (!mates) return;
    for (const mate of mates) {
      if (!claimedByRef.has(mate)) claimedByRef.set(mate, ownerId);
    }
  };
  for (const c of rows) {
    if (
      (c.deposit_status === 'proposed' || c.deposit_status === 'late_received' || c.deposit_status === 'refund_marked') &&
      c.deposit_proposed_source &&
      c.deposit_proposed_ref_id
    ) {
      mark(`${c.deposit_proposed_source}:${c.deposit_proposed_ref_id}`, c.id);
    }
    if (c.deposit_status === 'paid' && c.deposit_paid_source && c.deposit_paid_ref_id) {
      mark(`${c.deposit_paid_source}:${c.deposit_paid_ref_id}`, c.id);
    }
    for (const rc of parseRefundCredits(c.deposit_refund_credits) ?? []) {
      mark(`${rc.source}:${rc.refId}`, c.id);
    }
  }
  return claimedByRef;
}

// Shared fail-closed Finance credit collector used by BOTH `cancel_deposit_for_refund` and `resolve_late_deposit(mark_refund)` (#12388).
// - Queries Finance FIRST when active and throws retryable 409 `BOOKING_DEPOSIT_SYNC_INCOMPLETE` if the lookup fails or is truncated
//   so an immutable `refund_marked` row can NEVER be committed with a partial credit list.
// - Deduplicates paired Tingee + bank settlement refs into a single credit while preserving all distinct/duplicate transfers.
// Serialize concurrent refund/claim checks on shared payment references (e.g. a multi-code bank line shared
// across two bookings) with sorted transaction-scoped advisory locks before querying claimed refs (#12388).
async function lockDepositRefKeys(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  refIds: readonly string[],
  paired: Map<string, Set<string>>,
): Promise<void> {
  const keys = new Set<string>();
  for (const id of refIds) {
    keys.add(id);
    for (const source of ['bank_feed', 'payment_collection'] as const) {
      const mates = paired.get(`${source}:${id}`);
      if (!mates) continue;
      for (const mate of mates) {
        const sep = mate.indexOf(':');
        if (sep > 0) keys.add(mate.slice(sep + 1));
      }
    }
  }
  const sorted = [...keys].sort();
  for (const refId of sorted) {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm.booking_deposit_ref:${ctx.orgId}:${refId}`}, 0))`.execute(
      ctx.trx,
    );
  }
}

async function collectAuthoritativeRefundCredits(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'appEnabled' | 'query'>,
  booking: {
    id: string;
    deposit_status: string;
    deposit_amount: string;
    deposit_payment_code: string;
    deposit_proposed_source: string | null;
    deposit_proposed_ref_id: string | null;
    deposit_proposed_amount: string | null;
    deposit_dismissed_source: string | null;
    deposit_dismissed_ref_id: string | null;
    deposit_dismissed_paired_ref_id: string | null;
    created_at: Date | string;
  },
): Promise<BookingDepositReviewCredit[]> {
  let financeMatches: FinanceBookingDepositMatchItem[] = [];
  let financeReviews: FinanceBookingDepositReviewEntry[] = [];
  if (await isFinanceActive(ctx)) {
    const legalEntityId = await resolveQuoteIssuerEntityId(ctx);
    if (legalEntityId) {
      const lookup = await ctx.query<FinanceBookingDepositMatchResult>('finance.bank.booking_deposit_matches', {
        bookings: [
          {
            bookingId: booking.id,
            legalEntityId,
            paymentCode: booking.deposit_payment_code,
            amount: money(booking.deposit_amount).toFixed(0),
            currency: 'VND',
            createdOn: vietnamDayOf(booking.created_at),
          },
        ],
      });
      if (lookup.status !== 'ok' || lookup.value.truncated === true) {
        throw new DomainError(
          'BOOKING_DEPOSIT_SYNC_INCOMPLETE',
          409,
          'Không thể xác minh đầy đủ giao dịch đặt cọc từ Tài chính; vui lòng thử lại',
        );
      }
      financeMatches = lookup.value.matches.filter((m) => m.bookingId === booking.id && money(m.amount).greaterThan(0));
      financeReviews = (lookup.value.reviewEntries ?? []).filter(
        (e) => e.bookingId === booking.id && money(e.amount).greaterThan(0),
      );
    }
  }

  const paired = buildPairedCreditMap(financeMatches, financeReviews);
  const refIds = [...new Set([...financeReviews.map((e) => e.refId), ...financeMatches.map((m) => m.refId)])];
  await lockDepositRefKeys(ctx, refIds, paired);
  const claimedByRef = await findClaimedDepositRefs(ctx, refIds, paired, booking.id);

  const collectedCredits: BookingDepositReviewCredit[] = [];
  const seenCreditKeys = new Set<string>();
  const pushCredit = (c: BookingDepositReviewCredit) => {
    const key = `${c.source}:${c.refId}`;
    const mates = paired.get(key);
    if (seenCreditKeys.has(key)) return;
    if (mates) {
      for (const mate of mates) {
        if (seenCreditKeys.has(mate)) return;
      }
    }
    seenCreditKeys.add(key);
    if (mates) {
      for (const mate of mates) seenCreditKeys.add(mate);
    }
    collectedCredits.push(c);
  };

  if (
    (booking.deposit_status === 'proposed' || booking.deposit_status === 'late_received') &&
    (booking.deposit_proposed_source === 'bank_feed' || booking.deposit_proposed_source === 'payment_collection') &&
    booking.deposit_proposed_ref_id &&
    booking.deposit_proposed_amount !== null
  ) {
    pushCredit({
      source: booking.deposit_proposed_source,
      refId: booking.deposit_proposed_ref_id,
      amount: money(booking.deposit_proposed_amount).toFixed(),
      reason: booking.deposit_proposed_source === 'payment_collection' ? 'paid_collection' : 'duplicate_transfer',
    });
  }

  for (const e of financeReviews) {
    if (claimedByRef.has(`${e.source}:${e.refId}`)) continue;
    if (isDismissedDepositRef(booking, e.source, e.refId, paired)) continue;
    pushCredit({
      source: e.source,
      refId: e.refId,
      amount: money(e.amount).toFixed(),
      reason: e.reason,
    });
  }
  for (const m of financeMatches) {
    if (claimedByRef.has(`${m.source}:${m.refId}`)) continue;
    if (isDismissedDepositRef(booking, m.source, m.refId, paired)) continue;
    pushCredit({
      source: m.source,
      refId: m.refId,
      amount: money(m.amount).toFixed(),
      reason: m.source === 'payment_collection' ? 'paid_collection' : 'duplicate_transfer',
    });
  }

  return collectedCredits;
}

// Fail-closed check whether a pending hold already has ANY non-dismissed payment signal (live Tingee paid/partial,
// exact bank credit, or wrong-amount/duplicate/ambiguous bank transfer) so reminder/AI draft/mail never ask to pay twice (#12388).
async function hasActiveDepositPaymentSignal(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'query'>,
  row: {
    id: string;
    deposit_amount: string;
    deposit_payment_code: string;
    deposit_dismissed_source: string | null;
    deposit_dismissed_ref_id: string | null;
    deposit_dismissed_paired_ref_id: string | null;
    created_at: Date | string;
  },
  legalEntityId: string,
): Promise<boolean> {
  const lookup = await ctx.query<FinanceBookingDepositMatchResult>('finance.bank.booking_deposit_matches', {
    bookings: [
      {
        bookingId: row.id,
        legalEntityId,
        paymentCode: row.deposit_payment_code,
        amount: money(row.deposit_amount).toFixed(0),
        currency: 'VND',
        createdOn: vietnamDayOf(row.created_at),
      },
    ],
  });
  if (lookup.status !== 'ok' || lookup.value.truncated === true) return true;
  const paired = buildPairedCreditMap(lookup.value.matches, lookup.value.reviewEntries ?? []);
  const nonDismissedMatches = lookup.value.matches.filter(
    (m) => m.bookingId === row.id && !isDismissedDepositRef(row, m.source, m.refId, paired),
  );
  const nonDismissedReviews = (lookup.value.reviewEntries ?? []).filter(
    (e) => e.bookingId === row.id && !isDismissedDepositRef(row, e.source, e.refId, paired),
  );
  const refIds = [...new Set([...nonDismissedMatches.map((m) => m.refId), ...nonDismissedReviews.map((e) => e.refId)])];
  if (refIds.length === 0) return false;
  const claimedByRef = await findClaimedDepositRefs(ctx, refIds, paired, row.id);
  return (
    nonDismissedMatches.some((m) => !claimedByRef.has(`${m.source}:${m.refId}`)) ||
    nonDismissedReviews.some((e) => !claimedByRef.has(`${e.source}:${e.refId}`))
  );
}

const iso = (value: Date | string): string => new Date(value).toISOString();

function assertDirectHuman(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp !== undefined) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trực tiếp mới được xác nhận hoặc thay đổi trạng thái đặt cọc lịch hẹn');
  }
  return actor.userId;
}

export function buildLocalBookingDepositVietQr(params: {
  bookingStatus: string;
  depositStatus: BookingDepositStatus;
  amount: string | null;
  currency: string | null;
  paymentCode: string | null;
  expiresAt: Date | string | null;
  paidAt: Date | string | null;
  nowMs: number;
  financeInfo: FinanceBookingDepositVietQrInfoResult | null;
}): PublicBookingDepositVietQr | null {
  if (
    params.currency !== 'VND' ||
    !params.amount ||
    !params.paymentCode ||
    !BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN.test(params.paymentCode)
  ) {
    return null;
  }
  const normalizedAmount = money(params.amount).toFixed(0);
  if (money(normalizedAmount).lessThanOrEqualTo(0)) return null;

  if (params.depositStatus === 'paid') {
    const parsed = zPublicBookingDepositVietQr.safeParse({
      status: 'paid',
      transferCode: params.paymentCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: null,
      accountNumber: null,
      qrData: null,
      paidAt: params.paidAt ? iso(params.paidAt) : null,
    });
    return parsed.success ? parsed.data : null;
  }

  // Strictly withhold VietQR whenever the hold is not actively awaiting an unproposed, non-partial, unexpired deposit.
  if (params.bookingStatus !== 'awaiting_deposit' || params.depositStatus !== 'pending') return null;
  if (!params.expiresAt || new Date(params.expiresAt).getTime() <= params.nowMs) return null;
  if (!params.financeInfo || params.financeInfo.hasPartialCollection) return null;

  for (const candidate of params.financeInfo.bankCandidates) {
    const bankCode = candidate.bankCode.trim().toUpperCase();
    const accountNumber = candidate.accountNumber.replace(/\s+/g, '');
    if (!bankCode || !accountNumber) continue;
    const qrData = vietQrForBank(bankCode, {
      accountNumber,
      amount: normalizedAmount,
      memo: params.paymentCode,
    });
    if (!qrData) continue;
    const parsed = zPublicBookingDepositVietQr.safeParse({
      status: 'pending',
      transferCode: params.paymentCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode,
      accountNumber,
      qrData,
      paidAt: null,
    });
    if (parsed.success) return parsed.data;
  }
  return null;
}

async function loadBookingDepositInfo(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'appEnabled' | 'query'>,
  bookingId: string,
  nowMs: number,
): Promise<BookingDepositInfo> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.booking')
    .select([
      'id',
      'status',
      'deposit_status',
      'deposit_amount',
      'deposit_currency',
      'deposit_payment_code',
      'deposit_expires_at',
      'deposit_expired_at',
      'deposit_proposed_at',
      'deposit_proposed_source',
      'deposit_proposed_ref_id',
      'deposit_proposed_amount',
      'deposit_dismissed_source',
      'deposit_dismissed_ref_id',
      'deposit_dismissed_paired_ref_id',
      'deposit_paid_at',
      'deposit_paid_source',
      'deposit_paid_ref_id',
      'deposit_paid_amount',
      'deposit_refund_marked_at',
      'deposit_refund_credits',
      'deposit_reminded_at',
      'created_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', bookingId)
    .executeTakeFirst();
  if (!row) throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');

  const depositStatus = row.deposit_status as BookingDepositStatus;
  const canShowPay =
    row.status === 'awaiting_deposit' &&
    depositStatus === 'pending' &&
    row.deposit_expires_at !== null &&
    new Date(row.deposit_expires_at).getTime() > nowMs;

  const [setting, legalEntityId] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.quote_setting')
      .select(['bank_note'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    resolveQuoteIssuerEntityId(ctx),
  ]);

  let financeInfo: FinanceBookingDepositVietQrInfoResult | null = null;
  let reviewCredits: BookingDepositReviewCredit[] = [];
  let hasUnsyncedCredit = false;
  let financeOffPartialCollection = false;
  let financeOffUnknownCollection = false;
  const financeOn = await isFinanceActive(ctx);
  if (
    financeOn &&
    legalEntityId &&
    row.deposit_currency === 'VND' &&
    row.deposit_amount !== null &&
    depositStatus !== 'none'
  ) {
    const lookup = await ctx.query<FinanceBookingDepositVietQrInfoResult>('finance.bank.booking_deposit_vietqr_info', {
      bookingId: row.id,
      legalEntityId,
      paymentCode: row.deposit_payment_code,
      amount: money(row.deposit_amount).toFixed(0),
      currency: 'VND',
      depositStatus,
      canShowPay,
      dismissedCollectionRefId:
        row.deposit_dismissed_source === 'payment_collection'
          ? row.deposit_dismissed_ref_id
          : row.deposit_dismissed_source === 'bank_feed'
            ? row.deposit_dismissed_paired_ref_id
            : null,
    });
    if (lookup.status === 'ok') {
      financeInfo = lookup.value;
    }

    // Detect partial Tingee payments, wrong-amount/duplicate/ambiguous bank transfers, OR extra transfers arriving
    // while proposed/paid/late_received/refund_marked so staff never misses money needing manual review or refund (#12388).
    if (row.deposit_payment_code !== null) {
      const matchLookup = await ctx.query<FinanceBookingDepositMatchResult>('finance.bank.booking_deposit_matches', {
        bookings: [
          {
            bookingId: row.id,
            legalEntityId,
            paymentCode: row.deposit_payment_code,
            amount: money(row.deposit_amount).toFixed(0),
            currency: 'VND',
            createdOn: vietnamDayOf(row.created_at),
          },
        ],
      });
      if (matchLookup.status === 'ok') {
        const bookingMatches = matchLookup.value.matches.filter((m) => m.bookingId === row.id);
        const bookingReviews = (matchLookup.value.reviewEntries ?? []).filter((e) => e.bookingId === row.id);
        const paired = buildPairedCreditMap(bookingMatches, bookingReviews);
        const ownClaimedKeys = new Set<string>();
        if (
          (depositStatus === 'proposed' || depositStatus === 'late_received' || depositStatus === 'refund_marked') &&
          row.deposit_proposed_source &&
          row.deposit_proposed_ref_id
        ) {
          ownClaimedKeys.add(`${row.deposit_proposed_source}:${row.deposit_proposed_ref_id}`);
        }
        if (depositStatus === 'paid' && row.deposit_paid_source && row.deposit_paid_ref_id) {
          ownClaimedKeys.add(`${row.deposit_paid_source}:${row.deposit_paid_ref_id}`);
        }
        if (depositStatus === 'refund_marked') {
          for (const rc of parseRefundCredits(row.deposit_refund_credits) ?? []) {
            ownClaimedKeys.add(`${rc.source}:${rc.refId}`);
          }
        }
        expandKeysWithPaired(ownClaimedKeys, paired);

        const seen = new Set<string>();
        const markSeen = (key: string) => {
          seen.add(key);
          const mates = paired.get(key);
          if (!mates) return;
          for (const mate of mates) seen.add(mate);
        };
        const isSeenOrClaimed = (key: string): boolean => {
          if (seen.has(key) || ownClaimedKeys.has(key)) return true;
          const mates = paired.get(key);
          if (!mates) return false;
          for (const mate of mates) {
            if (seen.has(mate) || ownClaimedKeys.has(mate)) return true;
          }
          return false;
        };

        const found: BookingDepositReviewCredit[] = [];
        // When staff confirmed manually (`paid_source = 'manual'`, `paid_ref_id = null`), label the single clean exact
        // credit as the probable settlement of that manual confirmation instead of warning it as a duplicate (#12388).
        const isManualPaid = depositStatus === 'paid' && row.deposit_paid_source === 'manual' && row.deposit_paid_ref_id === null;
        if (isManualPaid && bookingMatches.length === 1) {
          const settlement = bookingMatches[0]!;
          const key = `${settlement.source}:${settlement.refId}`;
          if (!isSeenOrClaimed(key)) {
            markSeen(key);
            found.push({
              source: settlement.source,
              refId: settlement.refId,
              amount: money(settlement.amount).toFixed(),
              reason: 'manual_settlement_candidate',
            });
          }
        }

        const cleanMatchKeys = new Set(bookingMatches.map((m) => `${m.source}:${m.refId}`));
        for (const e of bookingReviews) {
          const key = `${e.source}:${e.refId}`;
          if (isSeenOrClaimed(key)) continue;
          if (isDismissedDepositRef(row, e.source, e.refId, paired)) continue;
          // On pending/expired holds, only skip paid_collection when it is already a clean match waiting for sync;
          // when duplicates prevented a clean match, surface BOTH the paid intent and the extra bank line.
          if ((depositStatus === 'pending' || depositStatus === 'expired') && e.reason === 'paid_collection' && cleanMatchKeys.has(key)) {
            continue;
          }
          markSeen(key);
          found.push({
            source: e.source,
            refId: e.refId,
            amount: money(e.amount).toFixed(),
            reason: e.reason,
          });
        }
        // Surface an extra unclaimed exact match on already proposed/paid/late_received/refund_marked bookings.
        if (
          depositStatus === 'proposed' ||
          depositStatus === 'paid' ||
          depositStatus === 'late_received' ||
          depositStatus === 'refund_marked'
        ) {
          for (const m of bookingMatches) {
            const key = `${m.source}:${m.refId}`;
            if (isSeenOrClaimed(key)) continue;
            if (isDismissedDepositRef(row, m.source, m.refId, paired)) continue;
            markSeen(key);
            found.push({
              source: m.source,
              refId: m.refId,
              amount: money(m.amount).toFixed(),
              reason: m.source === 'payment_collection' ? 'paid_collection' : 'duplicate_transfer',
            });
          }
        }
        reviewCredits = found;

        // Withhold payment instructions on pending holds whenever an unsynced non-dismissed, unclaimed exact match
        // already exists in Finance (consistent with public SQL and reminder guard; #12388).
        if (depositStatus === 'pending') {
          if (matchLookup.value.truncated === true) {
            hasUnsyncedCredit = true;
          } else if (bookingMatches.length > 0) {
            const matchRefIds = bookingMatches.map((m) => m.refId);
            const claimedOther = await findClaimedDepositRefs(ctx, matchRefIds, paired, row.id);
            hasUnsyncedCredit = bookingMatches.some((m) => {
              const key = `${m.source}:${m.refId}`;
              if (isDismissedDepositRef(row, m.source, m.refId, paired)) return false;
              return !claimedOther.has(key);
            });
          }
        }
      }
    }
  } else if (
    !financeOn &&
    ctx.installed('finance') &&
    row.status === 'awaiting_deposit' &&
    depositStatus === 'pending' &&
    row.deposit_currency === 'VND' &&
    row.deposit_amount !== null
  ) {
    // Keep staff deposit panel consistent with public booking_status/booking_manage_view when Finance is off (#12537).
    const collected = await bookingDepositHasCollection(ctx, row.id);
    if (collected === true) financeOffPartialCollection = true;
    else if (collected === null) financeOffUnknownCollection = true;
  }

  const abnormalReviewCredits = reviewCredits.filter((c) => c.reason !== 'manual_settlement_candidate');
  const reviewCredit = abnormalReviewCredits[0] ?? null;
  const hasPartialCollection = (financeInfo?.hasPartialCollection ?? false) || financeOffPartialCollection;
  const withholdPay =
    !canShowPay || hasPartialCollection || financeOffUnknownCollection || reviewCredit !== null || hasUnsyncedCredit;
  const rawPc = financeInfo?.paymentCollection ?? null;
  const paymentCollection: PublicPaymentCollectionView | null =
    withholdPay && rawPc?.status === 'pending' ? null : rawPc;

  const vietQr =
    (reviewCredit !== null || hasUnsyncedCredit) && depositStatus !== 'paid'
      ? null
      : buildLocalBookingDepositVietQr({
          bookingStatus: row.status,
          depositStatus,
          amount: row.deposit_amount,
          currency: row.deposit_currency,
          paymentCode: row.deposit_payment_code,
          expiresAt: row.deposit_expires_at,
          paidAt: row.deposit_paid_at,
          nowMs,
          financeInfo,
        });

  const refundCredits = parseRefundCredits(row.deposit_refund_credits);

  return {
    bookingId: row.id,
    bookingStatus: row.status,
    depositStatus,
    amount: row.deposit_amount !== null ? money(row.deposit_amount).toFixed(0) : null,
    currency: row.deposit_currency,
    paymentCode: row.deposit_payment_code,
    expiresAt: row.deposit_expires_at ? iso(row.deposit_expires_at) : null,
    expiredAt: row.deposit_expired_at ? iso(row.deposit_expired_at) : null,
    proposedAt: row.deposit_proposed_at ? iso(row.deposit_proposed_at) : null,
    proposedSource: (row.deposit_proposed_source as BookingDepositPaidSource | null) ?? null,
    proposedRefId: row.deposit_proposed_ref_id,
    proposedAmount: row.deposit_proposed_amount !== null ? money(row.deposit_proposed_amount).toFixed(0) : null,
    paidAt: row.deposit_paid_at ? iso(row.deposit_paid_at) : null,
    paidSource: (row.deposit_paid_source as BookingDepositPaidSource | null) ?? null,
    paidAmount: row.deposit_paid_amount !== null ? money(row.deposit_paid_amount).toFixed(0) : null,
    refundMarkedAt: row.deposit_refund_marked_at ? iso(row.deposit_refund_marked_at) : null,
    remindedAt: row.deposit_reminded_at ? iso(row.deposit_reminded_at) : null,
    // Withhold bankNote whenever the hold is not actively payable or already has a partial/paid/abnormal collection (#12388).
    bankNote: !withholdPay ? (setting?.bank_note ?? null) : null,
    vietQr,
    paymentCollection,
    hasPartialCollection,
    reviewCredit,
    reviewCredits,
    refundCredits,
  };
}

// Read deposit state, VietQR / Tingee collection info, and bank fallback note for a booking (#12388).
export const bookingDepositInfo = defineQuery({
  name: 'crm.booking.deposit_info',
  input: zBookingDepositInfoQuery,
  access: STAFF,
  handler: async (ctx, input): Promise<BookingDepositInfo> => {
    await readableBooking(ctx, input.bookingId);
    return loadBookingDepositInfo(ctx, input.bookingId, Date.now());
  },
});

// System-only hold expiry sweep (`crm.booking.expire_deposits`, #12388):
// Releases up to 200 expired unpaid holds (`status = 'awaiting_deposit'`, `deposit_status = 'pending'`,
// `deposit_expires_at <= now`) by cancelling their held calendar events and moving the booking to `deposit_expired`,
// emitting `crm.booking.deposit_expired` so external calendar write-back removes the cancelled hold immediately.
// NEVER expires a booking whose deposit match is already staged (`deposit_status = 'proposed'`), whose payment
// already arrived in Finance (bank feed exact match or live Tingee paid/partial collection), or when the Finance
// match lookup fails or is truncated (fail closed).
export const bookingExpireDeposits = defineCommand({
  name: 'crm.booking.expire_deposits',
  input: z.strictObject({}),
  // Emits crm.booking.deposit_expired which feeds calendarWriteback (external calendar sync; derived risk R2).
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx): Promise<{ expired: number; bookingIds: string[]; proposed?: number; truncated?: boolean }> => {
    const financeInstalled = ctx.installed('finance');
    const financeOn = await isFinanceActive(ctx);
    const legalEntityId = financeOn ? await resolveQuoteIssuerEntityId(ctx) : null;

    const expiredBookingIds: string[] = [];
    const proposedIds: string[] = [];
    let anyTruncated = false;
    let cursor: { expiresAtText: string; id: string } | null = null;

    // Page past protected holds (partial, abnormal, or truncated) with a bounded microsecond-exact cursor
    // so protected rows at the front of the queue never starve newer unpaid holds (#12388).
    for (let page = 0; page < EXPIRE_PAGES_MAX && expiredBookingIds.length < EXPIRE_BATCH_MAX; page += 1) {
      let query = ctx.trx
        .selectFrom('ludy_crm.booking')
        .select([
          'id',
          'calendar_event_id',
          'hold_event_ids',
          'revision',
          'party_id',
          'party_unverified',
          'event_type_id',
          'deposit_payment_code',
          'deposit_amount',
          'deposit_currency',
          'deposit_dismissed_source',
          'deposit_dismissed_ref_id',
          'deposit_dismissed_paired_ref_id',
          'created_at',
          sql<string>`deposit_expires_at::text`.as('deposit_expires_at_text'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'awaiting_deposit')
        .where('deposit_status', '=', 'pending')
        .where('deposit_expires_at', '<=', ctx.now);
      if (cursor) {
        query = query.where(sql<boolean>`(deposit_expires_at, id) > (${cursor.expiresAtText}::timestamptz, ${cursor.id}::uuid)`);
      }

      const due = await query
        .orderBy('deposit_expires_at', 'asc')
        .orderBy('id', 'asc')
        .limit(EXPIRE_BATCH_MAX)
        .forUpdate()
        .execute();

      if (due.length === 0) break;

      const protectedIds = new Set<string>();

      if (legalEntityId) {
        const candidates: FinanceBookingDepositMatchCandidate[] = due.flatMap((row) => {
          if (row.deposit_currency !== 'VND' || !row.deposit_payment_code || row.deposit_amount === null) return [];
          const amount = money(row.deposit_amount).toFixed(0);
          if (money(amount).lessThanOrEqualTo(0)) return [];
          return [
            {
              bookingId: row.id,
              legalEntityId,
              paymentCode: row.deposit_payment_code,
              amount,
              currency: 'VND' as const,
              createdOn: vietnamDayOf(row.created_at),
            },
          ];
        });
        if (candidates.length > 0) {
          // Use resilient per-chunk/per-booking lookup so one truncated/old hold never stalls expiry of newer unpaid holds (#12388).
          const lookup = await queryFinanceDepositMatchesResilient(ctx, candidates);
          if (!lookup.ok || lookup.truncated) {
            anyTruncated = true;
            for (const tid of lookup.truncatedBookingIds) protectedIds.add(tid);
          }
          const byId = new Map(due.map((r) => [r.id, r]));
          const reviewEntries = lookup.reviewEntries;
          const paired = buildPairedCreditMap(lookup.matches, reviewEntries);
          const matchRefIds = [
            ...new Set([...lookup.matches.map((m) => m.refId), ...reviewEntries.map((e) => e.refId)]),
          ];
          const claimedByRef = await findClaimedDepositRefs(ctx, matchRefIds, paired);
          // Protect holds that have ANY non-dismissed, unclaimed payment/partial/duplicate/wrong-amount entry.
          // Dismissed payment_collection or bank_feed references (and their paired settlement refs) do NOT block expiry (#12388).
          for (const entry of reviewEntries) {
            const row = byId.get(entry.bookingId);
            if (!row) continue;
            if (isDismissedDepositRef(row, entry.source, entry.refId, paired)) {
              continue;
            }
            const existingOwner = claimedByRef.get(`${entry.source}:${entry.refId}`);
            if (existingOwner && existingOwner !== row.id) continue;
            protectedIds.add(row.id);
          }
          for (const match of lookup.matches) {
            const row = byId.get(match.bookingId);
            if (!row || row.deposit_amount === null) continue;
            if (!money(match.amount).equals(money(row.deposit_amount))) continue;
            if (isDismissedDepositRef(row, match.source, match.refId, paired)) {
              continue;
            }
            const refKey = `${match.source}:${match.refId}`;
            const existingOwner = claimedByRef.get(refKey);
            if (existingOwner && existingOwner !== row.id) continue;
            claimedByRef.set(refKey, row.id);
            const mates = paired.get(refKey);
            if (mates) {
              for (const mate of mates) {
                if (!claimedByRef.has(mate)) claimedByRef.set(mate, row.id);
              }
            }
            protectedIds.add(row.id);
            await ctx.trx
              .updateTable('ludy_crm.booking')
              .set({
                deposit_status: 'proposed',
                deposit_proposed_at: ctx.now,
                deposit_proposed_source: match.source,
                deposit_proposed_ref_id: match.refId,
                deposit_proposed_amount: money(match.amount).toFixed(),
                deposit_dismissed_source: null,
                deposit_dismissed_ref_id: null,
                deposit_dismissed_paired_ref_id: null,
              })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', row.id)
              .execute();
            if (row.party_id && !row.party_unverified) {
              await ctx.activity('kernel.party', row.party_id, 'crm.booking.deposit_proposed', 'Đề xuất xác nhận đặt cọc lịch hẹn từ giao dịch khớp mã');
            }
            proposedIds.push(row.id);
          }
        }
      } else if (financeInstalled) {
        // When Finance is switched off for the org mid-hold (or no issuer entity resolved), ctx.query into Finance
        // returns `not_installed`. Still protect bookings that already received a Tingee collection or bank-feed credit
        // via the SECURITY INVOKER guard `ludy_crm.booking_deposit_has_collection` (#12537, #12388), failing closed on NULL.
        const candidateIds = due
          .filter(
            (row) =>
              row.deposit_currency === 'VND' &&
              row.deposit_payment_code &&
              row.deposit_amount !== null &&
              money(row.deposit_amount).greaterThan(0),
          )
          .map((row) => row.id);
        if (candidateIds.length > 0) {
          const { rows } = await sql<{ id: string; collected: boolean | null }>`
            SELECT u.id::text AS id, ludy_crm.booking_deposit_has_collection(${ctx.orgId}::uuid, u.id) AS collected
            FROM pg_catalog.unnest(${candidateIds}::uuid[]) AS u(id)
          `.execute(ctx.trx);
          const seen = new Set<string>();
          for (const r of rows) {
            seen.add(r.id);
            if (r.collected !== false) protectedIds.add(r.id);
          }
          for (const id of candidateIds) {
            if (!seen.has(id)) protectedIds.add(id);
          }
        }
      }

      const remainingBudget = EXPIRE_BATCH_MAX - expiredBookingIds.length;
      const toExpire = due.filter((row) => !protectedIds.has(row.id)).slice(0, remainingBudget);
      if (toExpire.length > 0) {
        const pageBookingIds: string[] = [];
        const eventIds: string[] = [];
        for (const row of toExpire) {
          pageBookingIds.push(row.id);
          if (row.calendar_event_id) eventIds.push(row.calendar_event_id);
          for (const h of row.hold_event_ids) eventIds.push(h);
        }

        if (eventIds.length > 0) {
          await ctx.trx
            .updateTable('ludy_kernel.calendar_event')
            .set({ status: 'cancelled', cancelled_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', [...new Set(eventIds)])
            .where('status', '=', 'active')
            .execute();
        }

        await ctx.trx
          .updateTable('ludy_crm.booking')
          .set({
            status: 'deposit_expired',
            deposit_status: 'expired',
            deposit_expired_at: ctx.now,
            revision: sql`revision + 1`,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', pageBookingIds)
          .where('status', '=', 'awaiting_deposit')
          .where('deposit_status', '=', 'pending')
          .execute();

        for (const id of pageBookingIds) {
          await ctx.emit('crm.booking.deposit_expired', { booking_id: id });
          expiredBookingIds.push(id);
        }
      }

      if (due.length < EXPIRE_BATCH_MAX) break;
      const last = due[due.length - 1];
      if (!last?.deposit_expires_at_text) break;
      cursor = { expiresAtText: last.deposit_expires_at_text, id: last.id };
    }

    if (expiredBookingIds.length > 0 || proposedIds.length > 0 || anyTruncated) {
      ctx.audit({
        expired: expiredBookingIds.length,
        bookingIds: expiredBookingIds,
        ...(proposedIds.length > 0 ? { proposed: proposedIds.length, proposedIds } : {}),
        ...(anyTruncated ? { truncated: true } : {}),
      });
    }
    return {
      expired: expiredBookingIds.length,
      bookingIds: expiredBookingIds,
      ...(proposedIds.length > 0 ? { proposed: proposedIds.length } : {}),
      ...(anyTruncated ? { truncated: true } : {}),
    };
  },
});

// Deterministic bank-feed / live-Tingee matcher for awaiting-deposit AND recently expired deposit bookings (#12388).
// Callable by human editors or system worker after bank-feed sync / payment-collection webhook; refuses AI agents & MCP grants.
// - For active `awaiting_deposit + pending` holds: stages `deposit_status = 'proposed'` ONLY, never `'paid'`.
// - For recently expired `deposit_expired + expired` bookings: records `deposit_status = 'late_received'` WITHOUT reviving
//   the released slot so staff can review and either rebook (if free) or mark for refund.
// Non-owner/non-admin members are scoped strictly to bookings they host/co-host or hold calendar events for.
export const bookingSyncDepositMatches = defineCommand({
  name: 'crm.booking.sync_deposit_matches',
  input: zBookingDepositSyncMatches,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  handler: async (ctx, input): Promise<BookingDepositSyncMatchesResult> => {
    if (ctx.actor.type === 'agent' || (ctx.actor.type === 'user' && ctx.actor.mcp !== undefined)) {
      throw new DomainError('FORBIDDEN', 403, 'Tác tử AI không được chạy khớp đặt cọc lịch hẹn');
    }
    const scopedMemberId =
      ctx.actor.type === 'user' && ctx.role !== 'owner' && ctx.role !== 'admin' ? ctx.actor.userId : null;
    if (!(await isFinanceActive(ctx))) return { checked: 0, proposed: 0, proposedBookingIds: [] };
    const legalEntityId = await resolveQuoteIssuerEntityId(ctx);
    if (!legalEntityId) return { checked: 0, proposed: 0, proposedBookingIds: [] };

    let checked = 0;
    let truncated = false;
    const proposedBookingIds: string[] = [];
    const lateReceivedBookingIds: string[] = [];
    const needsReviewBookingIds = new Set<string>();
    const recentExpiredSince = new Date(ctx.now.getTime() - LATE_MATCH_WINDOW_MS);
    const maxPages = input.bookingId || input.referenceId ? 1 : SYNC_PAGES_MAX;
    let cursor: { createdAtText: string; id: string } | null = null;

    for (let page = 0; page < maxPages; page += 1) {
      let query = ctx.trx
        .selectFrom('ludy_crm.booking as b')
        .select([
          'b.id',
          'b.deposit_payment_code',
          'b.deposit_amount',
          'b.deposit_currency',
          'b.created_at',
          sql<string>`b.created_at::text`.as('created_at_text'),
        ])
        .where('b.org_id', '=', ctx.orgId)
        .where((eb) =>
          eb.or([
            eb.and([eb('b.status', '=', 'awaiting_deposit'), eb('b.deposit_status', 'in', ['pending', 'proposed'])]),
            eb.and([
              eb('b.status', '=', 'confirmed'),
              eb('b.deposit_status', '=', 'paid'),
              eb('b.deposit_paid_at', '>=', recentExpiredSince),
            ]),
            eb.and([
              eb('b.status', '=', 'deposit_expired'),
              eb('b.deposit_status', '=', 'expired'),
              eb('b.deposit_expired_at', '>=', recentExpiredSince),
            ]),
            eb.and([
              eb('b.status', '=', 'cancelled'),
              eb('b.deposit_status', '=', 'pending'),
              eb('b.cancelled_at', '>=', recentExpiredSince),
            ]),
            eb.and([
              eb('b.status', 'in', ['deposit_expired', 'cancelled']),
              eb('b.deposit_status', 'in', ['late_received', 'refund_marked']),
              sql<boolean>`COALESCE(b.deposit_refund_marked_at, b.deposit_proposed_at, b.deposit_expired_at, b.cancelled_at) >= ${recentExpiredSince}`,
            ]),
          ]),
        )
        .where('b.deposit_currency', '=', 'VND')
        .where('b.deposit_payment_code', 'is not', null)
        .where('b.deposit_amount', 'is not', null);
      if (scopedMemberId) {
        query = query.where(
          sql<boolean>`(
            EXISTS (
              SELECT 1 FROM ludy_crm.event_type et
              WHERE et.org_id = b.org_id
                AND et.id = b.event_type_id
                AND (et.host_user_id = ${scopedMemberId}::uuid OR ${scopedMemberId}::uuid = ANY(et.co_host_user_ids))
            )
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.calendar_event ev
              WHERE ev.org_id = b.org_id
                AND ev.user_id = ${scopedMemberId}::uuid
                AND (ev.id = b.calendar_event_id OR ev.id = ANY(b.hold_event_ids))
            )
          )`,
        );
      }
      if (input.bookingId) query = query.where('b.id', '=', input.bookingId);
      if (input.referenceId) {
        const ref = input.referenceId.trim();
        const upperRef = ref.toUpperCase();
        if (UUID_RE.test(ref)) {
          query = query.where('b.id', '=', ref);
        } else if (BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN.test(upperRef)) {
          query = query.where('b.deposit_payment_code', '=', upperRef);
        } else {
          break;
        }
      }
      if (cursor) {
        query = query.where(sql<boolean>`(b.created_at, b.id) < (${cursor.createdAtText}::timestamptz, ${cursor.id}::uuid)`);
      }

      const rows = await query.orderBy('b.created_at', 'desc').orderBy('b.id', 'desc').limit(SYNC_BOOKINGS_MAX).execute();
      if (rows.length === 0) break;

      const candidates: FinanceBookingDepositMatchCandidate[] = rows.flatMap((row) => {
        if (!row.deposit_payment_code || row.deposit_amount === null) return [];
        const amount = money(row.deposit_amount).toFixed(0);
        if (money(amount).lessThanOrEqualTo(0)) return [];
        return [
          {
            bookingId: row.id,
            legalEntityId,
            paymentCode: row.deposit_payment_code,
            amount,
            currency: 'VND' as const,
            createdOn: vietnamDayOf(row.created_at),
          },
        ];
      });
      checked += candidates.length;

      if (candidates.length > 0) {
        const lookup = await queryFinanceDepositMatchesResilient(ctx, candidates);
        if (!lookup.ok || lookup.truncated) truncated = true;
        const paired = buildPairedCreditMap(lookup.matches, lookup.reviewEntries);

        const allCandidateIds = [
          ...new Set([...lookup.matches.map((m) => m.bookingId), ...lookup.reviewEntries.map((e) => e.bookingId)]),
        ];
        const allRefIds = [
          ...new Set([...lookup.matches.map((m) => m.refId), ...lookup.reviewEntries.map((e) => e.refId)]),
        ];
        if (allCandidateIds.length > 0) {
          const [lockedRows, claimedRows] = await Promise.all([
            ctx.trx
              .selectFrom('ludy_crm.booking')
              .select([
                'id',
                'party_id',
                'party_unverified',
                'status',
                'deposit_status',
                'deposit_currency',
                'deposit_payment_code',
                'deposit_amount',
                'deposit_proposed_source',
                'deposit_proposed_ref_id',
                'deposit_paid_source',
                'deposit_paid_ref_id',
                'deposit_refund_credits',
                'deposit_dismissed_source',
                'deposit_dismissed_ref_id',
                'deposit_dismissed_paired_ref_id',
              ])
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', allCandidateIds)
              .orderBy('id', 'asc')
              .forUpdate()
              .execute(),
            findClaimedDepositRefs(ctx, allRefIds, paired),
          ]);

          const lockedById = new Map(lockedRows.map((r) => [r.id, r]));
          const claimedByRef = claimedRows;
          const markClaimed = (key: string, ownerId: string) => {
            claimedByRef.set(key, ownerId);
            const mates = paired.get(key);
            if (!mates) return;
            for (const mate of mates) {
              if (!claimedByRef.has(mate)) claimedByRef.set(mate, ownerId);
            }
          };

          const transitionedThisPage = new Set<string>();
          for (const match of lookup.matches) {
            const locked = lockedById.get(match.bookingId);
            if (!locked) continue;
            const isPendingHold = locked.status === 'awaiting_deposit' && locked.deposit_status === 'pending';
            const isExpiredHold = locked.status === 'deposit_expired' && locked.deposit_status === 'expired';
            const isCancelledHold = locked.status === 'cancelled' && locked.deposit_status === 'pending';
            if (!isPendingHold && !isExpiredHold && !isCancelledHold) continue;
            if (locked.deposit_currency !== 'VND' || locked.deposit_payment_code === null || locked.deposit_amount === null) continue;
            if (!money(match.amount).equals(money(locked.deposit_amount))) continue;
            // Apply dismissed-reference suppression (including paired settlement ref) during system syncs; explicit human re-checks override.
            if (ctx.actor.type === 'system' && isDismissedDepositRef(locked, match.source, match.refId, paired)) {
              continue;
            }

            const refKey = `${match.source}:${match.refId}`;
            const claimedBy = claimedByRef.get(refKey);
            if (claimedBy && claimedBy !== locked.id) continue;
            markClaimed(refKey, locked.id);

            const nextDepositStatus = isPendingHold ? 'proposed' : 'late_received';
            await ctx.trx
              .updateTable('ludy_crm.booking')
              .set({
                deposit_status: nextDepositStatus,
                deposit_proposed_at: ctx.now,
                deposit_proposed_source: match.source,
                deposit_proposed_ref_id: match.refId,
                deposit_proposed_amount: money(match.amount).toFixed(),
                deposit_dismissed_source: null,
                deposit_dismissed_ref_id: null,
                deposit_dismissed_paired_ref_id: null,
              })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', locked.id)
              .execute();

            if (locked.party_id && !locked.party_unverified) {
              await ctx.activity(
                'kernel.party',
                locked.party_id,
                isPendingHold ? 'crm.booking.deposit_proposed' : 'crm.booking.deposit_late_received',
                isPendingHold
                  ? 'Đề xuất xác nhận đặt cọc lịch hẹn từ giao dịch khớp mã'
                  : 'Ghi nhận khoản đặt cọc đến sau khi hết hạn giữ chỗ; cần kiểm tra đặt lại lịch hoặc hoàn tiền',
              );
            }
            transitionedThisPage.add(locked.id);
            if (isPendingHold) proposedBookingIds.push(locked.id);
            else lateReceivedBookingIds.push(locked.id);
          }

          // Precompute each locked booking's own claimed refs (expanded with paired settlement refs) +
          // expected single settlement for manually confirmed bookings so paired/settled credits never raise false duplicate alerts.
          const ownKeysByBooking = new Map<string, Set<string>>();
          const manualExpectedByBooking = new Map<string, Set<string>>();
          for (const locked of lockedRows) {
            const own = new Set<string>();
            if (
              (locked.deposit_status === 'proposed' ||
                locked.deposit_status === 'late_received' ||
                locked.deposit_status === 'refund_marked') &&
              locked.deposit_proposed_source &&
              locked.deposit_proposed_ref_id
            ) {
              own.add(`${locked.deposit_proposed_source}:${locked.deposit_proposed_ref_id}`);
            }
            if (locked.deposit_status === 'paid' && locked.deposit_paid_source && locked.deposit_paid_ref_id) {
              own.add(`${locked.deposit_paid_source}:${locked.deposit_paid_ref_id}`);
            }
            if (locked.deposit_status === 'refund_marked') {
              for (const rc of parseRefundCredits(locked.deposit_refund_credits) ?? []) {
                own.add(`${rc.source}:${rc.refId}`);
              }
            }
            expandKeysWithPaired(own, paired);
            ownKeysByBooking.set(locked.id, own);

            if (
              locked.deposit_status === 'paid' &&
              locked.deposit_paid_source === 'manual' &&
              locked.deposit_paid_ref_id === null
            ) {
              const bMatches = lookup.matches.filter((m) => m.bookingId === locked.id);
              if (bMatches.length === 1) {
                const expected = new Set<string>([`${bMatches[0]!.source}:${bMatches[0]!.refId}`]);
                expandKeysWithPaired(expected, paired);
                manualExpectedByBooking.set(locked.id, expected);
              }
            }
          }

          // Surface abnormal bank transfers (duplicate, wrong-amount, ambiguous), partial Tingee collections,
          // and extra transfers arriving while proposed, paid, late_received, or refund_marked (#12388).
          for (const entry of lookup.reviewEntries) {
            const locked = lockedById.get(entry.bookingId);
            if (!locked || transitionedThisPage.has(locked.id)) continue;
            const isSettledOrStaged =
              locked.deposit_status === 'proposed' ||
              locked.deposit_status === 'paid' ||
              locked.deposit_status === 'late_received' ||
              locked.deposit_status === 'refund_marked';
            if (!isSettledOrStaged && entry.reason === 'paid_collection') continue;
            const entryKey = `${entry.source}:${entry.refId}`;
            if (ownKeysByBooking.get(locked.id)?.has(entryKey)) continue;
            if (manualExpectedByBooking.get(locked.id)?.has(entryKey)) continue;
            if (ctx.actor.type === 'system' && isDismissedDepositRef(locked, entry.source, entry.refId, paired)) {
              continue;
            }
            const claimedBy = claimedByRef.get(entryKey);
            if (claimedBy && claimedBy !== locked.id) continue;
            needsReviewBookingIds.add(locked.id);
          }
          for (const match of lookup.matches) {
            const locked = lockedById.get(match.bookingId);
            if (!locked || transitionedThisPage.has(locked.id)) continue;
            if (
              locked.deposit_status !== 'proposed' &&
              locked.deposit_status !== 'paid' &&
              locked.deposit_status !== 'late_received' &&
              locked.deposit_status !== 'refund_marked'
            ) {
              continue;
            }
            const matchKey = `${match.source}:${match.refId}`;
            if (ownKeysByBooking.get(locked.id)?.has(matchKey)) continue;
            if (manualExpectedByBooking.get(locked.id)?.has(matchKey)) continue;
            if (ctx.actor.type === 'system' && isDismissedDepositRef(locked, match.source, match.refId, paired)) {
              continue;
            }
            const claimedBy = claimedByRef.get(matchKey);
            if (claimedBy && claimedBy !== locked.id) continue;
            needsReviewBookingIds.add(locked.id);
          }
        }
      }

      if (rows.length < SYNC_BOOKINGS_MAX) break;
      const last = rows[rows.length - 1];
      if (!last?.created_at_text) break;
      cursor = { createdAtText: last.created_at_text, id: last.id };
    }

    const reviewIds = [...needsReviewBookingIds];
    ctx.audit({
      checked,
      proposed: proposedBookingIds.length,
      bookingIds: proposedBookingIds,
      ...(lateReceivedBookingIds.length > 0 ? { lateReceived: lateReceivedBookingIds.length, lateReceivedBookingIds } : {}),
      ...(reviewIds.length > 0 ? { needsReviewBookingIds: reviewIds } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
    return {
      checked,
      proposed: proposedBookingIds.length,
      proposedBookingIds,
      ...(lateReceivedBookingIds.length > 0 ? { lateReceived: lateReceivedBookingIds.length, lateReceivedBookingIds } : {}),
      ...(reviewIds.length > 0 ? { needsReviewBookingIds: reviewIds } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  },
});

// Strictly human-only R2 confirmation of a booking deposit (#12388).
// Transitions `awaiting_deposit -> confirmed`, increments `revision` (invalidating pre-confirm reminder manage links),
// queues confirmation mail + optional Google Meet (checked in system context via `crm.booking.deposit_meet_check`
// so confirming for another host never loses their Google connection behind `own_calendar_connection` RLS) + booking
// reminders, and NEVER auto-posts to the Finance ledger (#61).
export const bookingConfirmDeposit = defineCommand({
  name: 'crm.booking.confirm_deposit',
  input: zBookingDepositConfirm,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<BookingDepositInfo> => {
    const userId = assertDirectHuman(ctx.actor);
    const booking = await bookingOfCaller(ctx, input.bookingId);
    if (booking.deposit_status === 'paid') {
      throw new DomainError('BOOKING_DEPOSIT_ALREADY_PAID', 409, 'Khoản đặt cọc của lịch hẹn này đã được xác nhận');
    }
    if (booking.status !== 'awaiting_deposit' || booking.deposit_amount === null || booking.deposit_currency !== 'VND') {
      throw new DomainError('BOOKING_DEPOSIT_NOT_AWAITING', 409, 'Lịch hẹn này không ở trạng thái chờ đặt cọc');
    }

    let paidSource: BookingDepositPaidSource;
    let paidRefId: string | null;
    if (input.mode === 'confirm_proposal') {
      if (
        booking.deposit_status !== 'proposed' ||
        booking.deposit_proposed_source === null ||
        booking.deposit_proposed_amount === null ||
        !money(booking.deposit_proposed_amount).equals(money(booking.deposit_amount))
      ) {
        throw new DomainError('BOOKING_DEPOSIT_PROPOSAL_MISSING', 409, 'Lịch hẹn này chưa có đề xuất khớp đặt cọc hợp lệ');
      }
      paidSource = booking.deposit_proposed_source as BookingDepositPaidSource;
      paidRefId = booking.deposit_proposed_ref_id;
    } else {
      if (booking.deposit_status !== 'pending' && booking.deposit_status !== 'proposed') {
        throw new DomainError('BOOKING_DEPOSIT_NOT_AWAITING', 409, 'Lịch hẹn này không thể xác nhận đặt cọc thủ công ở trạng thái hiện tại');
      }
      paidSource = 'manual';
      paidRefId = null;
    }

    const type = await eventTypeOf(ctx, booking.event_type_id);
    const held = await holdHosts(ctx, await eventsOf(ctx, booking));
    const wantsMeet = type.location_kind === 'google_meet';
    const checkMeetInWorker = wantsMeet && type.assignment === 'single' && held.length === 1 && booking.calendar_event_id !== null;

    const nextRevision = booking.revision + 1;
    const paidAmount = money(booking.deposit_amount).toFixed();
    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({
        status: 'confirmed',
        cancelled_at: null,
        revision: nextRevision,
        meeting_state: checkMeetInWorker ? 'pending' : wantsMeet ? 'failed' : 'none',
        deposit_status: 'paid',
        deposit_paid_at: ctx.now,
        deposit_paid_by: userId,
        deposit_paid_source: paidSource,
        deposit_paid_ref_id: paidRefId,
        deposit_paid_amount: paidAmount,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();

    if (booking.party_id && !booking.party_unverified) {
      const tz = held[0]?.hours.timeZone ?? booking.time_zone;
      await ctx.activity(
        'kernel.party',
        booking.party_id,
        'crm.booking.deposit_confirmed',
        `Xác nhận đặt cọc lịch hẹn lúc ${wallTime(tz, new Date(booking.starts_at).getTime())}`,
      );
      const bookingUtm = parseStoredAttributionJson(booking.attribution);
      await recordPartyAttributionTouch(ctx, {
        partyId: booking.party_id,
        sourceKind: 'booking',
        sourceRefId: type.slug,
        utmSource: bookingUtm.utmSource,
        utmMedium: bookingUtm.utmMedium,
        utmCampaign: bookingUtm.utmCampaign,
        utmContent: bookingUtm.utmContent,
        referrerHost: bookingUtm.referrerHost,
        clickId: bookingUtm.clickId ?? null,
        clickIdKind: bookingUtm.clickIdKind ?? null,
        touchedAt: booking.created_at ? new Date(booking.created_at) : ctx.now,
      });
    }

    ctx.audit({
      bookingId: booking.id,
      eventTypeId: type.id,
      mode: input.mode,
      source: paidSource,
      refId: paidRefId,
      ...(wantsMeet ? { meet: checkMeetInWorker ? 'pending' : 'failed' } : {}),
    });

    if (checkMeetInWorker) {
      // Schedule timeout fallback + reminders in the confirming transaction so exhausted deposit_meet_check retries
      // still settle the Meet as failed and send confirmation mails cleanly; deposit_meet_prepare enables conference (#12388).
      await ctx.emit('crm.booking.deposit_meet_check', { booking_id: booking.id });
      await ctx.emit('crm.booking.meeting_pending', { booking_id: booking.id });
      await scheduled(ctx, booking.id, booking.starts_at);
    } else {
      if (held.length > 0) {
        await queueBookingMails(ctx, 'confirmed', { ...booking, revision: nextRevision }, type, held, false);
      }
      await scheduled(ctx, booking.id, booking.starts_at);
    }
    return loadBookingDepositInfo(ctx, booking.id, ctx.now.getTime());
  },
});

// System-only post-confirmation Google Meet readiness check (`crm.booking.deposit_meet_prepare`, #12388).
// Runs in system context so owner/admin deposit confirmations for a different host see that host's Google
// `calendar_connection` cleanly without needing a new public SECURITY DEFINER.
export const bookingDepositMeetPrepare = defineCommand({
  name: 'crm.booking.deposit_meet_prepare',
  input: z.strictObject({ bookingId: zId }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ bookingId: string; meetingState: 'pending' | 'failed' | 'unchanged' }> => {
    const booking = await lockBooking(ctx, input.bookingId);
    if (!booking || booking.status !== 'confirmed' || booking.meeting_state !== 'pending' || booking.calendar_event_id === null) {
      return { bookingId: input.bookingId, meetingState: 'unchanged' };
    }
    const type = await eventTypeOf(ctx, booking.event_type_id);
    const held = await holdHosts(ctx, await eventsOf(ctx, booking));
    const ready =
      type.location_kind === 'google_meet' &&
      type.assignment === 'single' &&
      held.length === 1 &&
      (await meetReady(ctx, held[0]!.userId));

    if (ready) {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event')
        .set({ conference: true })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', booking.calendar_event_id)
        .execute();
      await scheduled(ctx, booking.id, booking.starts_at);
      ctx.audit({ bookingId: booking.id, eventTypeId: type.id, meet: 'pending' });
      return { bookingId: booking.id, meetingState: 'pending' };
    }

    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({ meeting_state: 'failed' })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();
    if (held.length > 0) {
      await queueBookingMails(ctx, 'confirmed', booking, type, held, true);
    }
    ctx.audit({ bookingId: booking.id, eventTypeId: type.id, meet: 'failed' });
    return { bookingId: booking.id, meetingState: 'failed' };
  },
});

// Strictly human-only resolution for a late deposit payment that arrived after hold expiry or cancellation (#12388).
// - `mode = 'matched'` (default): requires `deposit_status = 'late_received'` from a Finance match.
// - `mode = 'manual'`: allows human staff when Finance is off, no bank feed is connected, or the transfer omitted
//   the memo code (`deposit_expired + expired` or `cancelled + pending`), recording `source = 'manual'` and `ref_id = null`.
// - `rebook`: verifies the original slot is still free for all hosts, re-activates held calendar events, confirms the booking + paid deposit,
//   and resolves Google Meet in system context when applicable (or throws `BOOKING_TIME_TAKEN`/`BOOKING_TIME_UNAVAILABLE` if occupied).
// - `mark_refund`: collects ALL authoritative Finance credits fail-closed via `collectAuthoritativeRefundCredits`, persists `deposit_refund_credits`,
//   keeps status unchanged (`deposit_expired` or `cancelled`), and marks `deposit_status = 'refund_marked'` (never auto-posts to Finance).
export const bookingResolveLateDeposit = defineCommand({
  name: 'crm.booking.resolve_late_deposit',
  input: zBookingDepositResolveLate,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<BookingDepositInfo> => {
    const userId = assertDirectHuman(ctx.actor);
    const booking = await bookingOfCaller(ctx, input.bookingId);
    const isMatchedLate =
      (booking.status === 'deposit_expired' || booking.status === 'cancelled') &&
      booking.deposit_status === 'late_received' &&
      booking.deposit_amount !== null &&
      booking.deposit_currency === 'VND' &&
      booking.deposit_payment_code !== null &&
      booking.deposit_proposed_source !== null &&
      booking.deposit_proposed_amount !== null &&
      money(booking.deposit_proposed_amount).equals(money(booking.deposit_amount));
    const isManualLate =
      input.mode === 'manual' &&
      ((booking.status === 'deposit_expired' && booking.deposit_status === 'expired') ||
        (booking.status === 'cancelled' && booking.deposit_status === 'pending')) &&
      booking.deposit_amount !== null &&
      booking.deposit_currency === 'VND' &&
      booking.deposit_payment_code !== null;

    if (!isMatchedLate && !isManualLate) {
      throw new DomainError(
        'BOOKING_DEPOSIT_LATE_MISSING',
        409,
        'Lịch hẹn này không có khoản đặt cọc đến muộn nào đang chờ xử lý',
      );
    }

    const type = await eventTypeOf(ctx, booking.event_type_id);

    if (input.action === 'mark_refund') {
      const collectedCredits = await collectAuthoritativeRefundCredits(ctx, {
        id: booking.id,
        deposit_status: booking.deposit_status,
        deposit_amount: booking.deposit_amount!,
        deposit_payment_code: booking.deposit_payment_code!,
        deposit_proposed_source: booking.deposit_proposed_source,
        deposit_proposed_ref_id: booking.deposit_proposed_ref_id,
        deposit_proposed_amount: booking.deposit_proposed_amount,
        deposit_dismissed_source: booking.deposit_dismissed_source,
        deposit_dismissed_ref_id: booking.deposit_dismissed_ref_id,
        deposit_dismissed_paired_ref_id: booking.deposit_dismissed_paired_ref_id,
        created_at: booking.created_at,
      });

      const picked =
        collectedCredits.find((c) => c.reason === 'partial_collection') ??
        collectedCredits.find((c) => c.reason !== 'paid_collection') ??
        collectedCredits[0] ??
        null;

      if (isMatchedLate && collectedCredits.length === 0) {
        throw new DomainError(
          'BOOKING_DEPOSIT_LATE_MISSING',
          409,
          'Lịch hẹn này không có khoản đặt cọc đến muộn nào đang chờ xử lý',
        );
      }

      const creditsJson = collectedCredits.length > 0 ? JSON.stringify(collectedCredits) : null;
      await ctx.trx
        .updateTable('ludy_crm.booking')
        .set({
          deposit_status: 'refund_marked',
          deposit_proposed_at: booking.deposit_proposed_at ?? ctx.now,
          deposit_proposed_source: picked ? picked.source : 'manual',
          deposit_proposed_ref_id: picked ? picked.refId : null,
          deposit_proposed_amount: picked ? money(picked.amount).toFixed() : money(booking.deposit_amount!).toFixed(),
          deposit_dismissed_source: null,
          deposit_dismissed_ref_id: null,
          deposit_dismissed_paired_ref_id: null,
          deposit_refund_marked_at: ctx.now,
          deposit_refund_marked_by: userId,
          deposit_refund_credits: creditsJson ? sql`${creditsJson}::jsonb` : null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', booking.id)
        .execute();
      if (booking.party_id && !booking.party_unverified) {
        await ctx.activity(
          'kernel.party',
          booking.party_id,
          'crm.booking.deposit_refund_marked',
          'Đánh dấu cần hoàn tiền đặt cọc đến muộn cho lịch hẹn',
        );
      }
      ctx.audit({
        bookingId: booking.id,
        eventTypeId: type.id,
        action: 'mark_refund',
        mode: isManualLate ? 'manual' : 'matched',
        source: picked ? picked.source : 'manual',
        refId: picked ? picked.refId : null,
        credits: toAuditRefundCredits(collectedCredits),
      });
      return loadBookingDepositInfo(ctx, booking.id, ctx.now.getTime());
    }

    const start = new Date(booking.starts_at).getTime();
    const end = new Date(booking.ends_at).getTime();
    if (!type.active || start <= ctx.now.getTime()) {
      throw new DomainError('BOOKING_TIME_UNAVAILABLE', 409, 'Khung giờ cũ không còn nhận đặt lại; hãy đánh dấu cần hoàn tiền');
    }
    const held = await holdHosts(ctx, await eventsOf(ctx, booking));
    const activeHosts = new Set(await hostsOf(ctx, type));
    if (held.length === 0 || held.some((h) => !activeHosts.has(h.userId))) {
      throw new DomainError('BOOKING_TIME_UNAVAILABLE', 409, 'Người chủ trì hoặc khung giờ cũ không còn trống; hãy đánh dấu cần hoàn tiền');
    }
    await lockHosts(
      ctx,
      held.map((h) => h.userId),
    );
    const checks: Array<'free' | 'taken' | 'unavailable'> = [];
    for (const h of held) {
      checks.push(await slotCheck(ctx, type, h.userId, h.hours, start, end));
    }
    if (checks.some((c) => c !== 'free')) {
      if (checks.includes('taken')) {
        throw new DomainError('BOOKING_TIME_TAKEN', 409, 'Khung giờ cũ đã có lịch khác; hãy đánh dấu cần hoàn tiền hoặc hẹn khách giờ mới');
      }
      throw new DomainError('BOOKING_TIME_UNAVAILABLE', 409, 'Khung giờ cũ không còn khả dụng; hãy đánh dấu cần hoàn tiền');
    }

    try {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event')
        .set({ status: 'active', cancelled_at: null })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', held.map((h) => h.eventId))
        .execute();
    } catch (error) {
      if ((error as { code?: string } | null)?.code === '23P01') {
        throw new DomainError('BOOKING_TIME_TAKEN', 409, 'Khung giờ cũ đã có lịch khác; hãy đánh dấu cần hoàn tiền hoặc hẹn khách giờ mới');
      }
      throw error;
    }

    const wantsMeet = type.location_kind === 'google_meet';
    const checkMeetInWorker = wantsMeet && type.assignment === 'single' && held.length === 1 && booking.calendar_event_id !== null;
    const nextRevision = booking.revision + 1;
    const paidSource: BookingDepositPaidSource = isManualLate ? 'manual' : (booking.deposit_proposed_source as BookingDepositPaidSource);
    const paidRefId = isManualLate ? null : booking.deposit_proposed_ref_id;
    const paidAmount = money(booking.deposit_amount!).toFixed();

    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({
        status: 'confirmed',
        cancelled_at: null,
        revision: nextRevision,
        meeting_state: checkMeetInWorker ? 'pending' : wantsMeet ? 'failed' : 'none',
        deposit_status: 'paid',
        deposit_paid_at: ctx.now,
        deposit_paid_by: userId,
        deposit_paid_source: paidSource,
        deposit_paid_ref_id: paidRefId,
        deposit_paid_amount: paidAmount,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();

    if (booking.party_id && !booking.party_unverified) {
      const tz = held[0]?.hours.timeZone ?? booking.time_zone;
      await ctx.activity(
        'kernel.party',
        booking.party_id,
        'crm.booking.deposit_late_rebooked',
        `Xác nhận cọc đến muộn và đặt lại lịch hẹn lúc ${wallTime(tz, start)}`,
      );
      const bookingUtm = parseStoredAttributionJson(booking.attribution);
      await recordPartyAttributionTouch(ctx, {
        partyId: booking.party_id,
        sourceKind: 'booking',
        sourceRefId: type.slug,
        utmSource: bookingUtm.utmSource,
        utmMedium: bookingUtm.utmMedium,
        utmCampaign: bookingUtm.utmCampaign,
        utmContent: bookingUtm.utmContent,
        referrerHost: bookingUtm.referrerHost,
        clickId: bookingUtm.clickId ?? null,
        clickIdKind: bookingUtm.clickIdKind ?? null,
        touchedAt: booking.created_at ? new Date(booking.created_at) : ctx.now,
      });
    }

    ctx.audit({
      bookingId: booking.id,
      eventTypeId: type.id,
      action: 'rebook',
      mode: isManualLate ? 'manual' : 'matched',
      source: paidSource,
      refId: paidRefId,
      ...(wantsMeet ? { meet: checkMeetInWorker ? 'pending' : 'failed' } : {}),
    });

    if (checkMeetInWorker) {
      await ctx.emit('crm.booking.deposit_meet_check', { booking_id: booking.id });
      await ctx.emit('crm.booking.meeting_pending', { booking_id: booking.id });
      await scheduled(ctx, booking.id, booking.starts_at);
    } else {
      await queueBookingMails(ctx, 'confirmed', { ...booking, revision: nextRevision }, type, held, false);
      await scheduled(ctx, booking.id, booking.starts_at);
    }
    return loadBookingDepositInfo(ctx, booking.id, ctx.now.getTime());
  },
});

// Strictly human-only cancel-and-mark-refund for a deposit hold that received a partial Tingee payment,
// wrong-amount/duplicate/ambiguous bank credit, or staged payment staff wants to refund rather than confirm (#12388).
// Reads ALL authoritative received credits directly from Finance fail-closed under the booking lock, persists EVERY unclaimed
// credit (source, refId, exact amount, reason) in `deposit_refund_credits` (deduping paired Tingee + bank settlement lines),
// cancels active calendar events, records `deposit_status = 'refund_marked'`, and NEVER fabricates a full `paid` settlement.
export const bookingCancelDepositForRefund = defineCommand({
  name: 'crm.booking.cancel_deposit_for_refund',
  input: zBookingDepositCancelForRefund,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<BookingDepositInfo> => {
    const userId = assertDirectHuman(ctx.actor);
    const booking = await bookingOfCaller(ctx, input.bookingId);
    const canCancelHold =
      booking.status === 'awaiting_deposit' &&
      (booking.deposit_status === 'pending' || booking.deposit_status === 'proposed');
    const canMarkClosed =
      (booking.status === 'deposit_expired' && (booking.deposit_status === 'expired' || booking.deposit_status === 'late_received')) ||
      (booking.status === 'cancelled' && (booking.deposit_status === 'pending' || booking.deposit_status === 'late_received'));

    if (
      (!canCancelHold && !canMarkClosed) ||
      booking.deposit_amount === null ||
      booking.deposit_currency !== 'VND' ||
      booking.deposit_payment_code === null
    ) {
      throw new DomainError(
        'BOOKING_DEPOSIT_LATE_MISSING',
        409,
        'Lịch hẹn này không ở trạng thái có khoản đặt cọc cần hủy và đánh dấu hoàn tiền',
      );
    }

    const collectedCredits = await collectAuthoritativeRefundCredits(ctx, {
      id: booking.id,
      deposit_status: booking.deposit_status,
      deposit_amount: booking.deposit_amount,
      deposit_payment_code: booking.deposit_payment_code,
      deposit_proposed_source: booking.deposit_proposed_source,
      deposit_proposed_ref_id: booking.deposit_proposed_ref_id,
      deposit_proposed_amount: booking.deposit_proposed_amount,
      deposit_dismissed_source: booking.deposit_dismissed_source,
      deposit_dismissed_ref_id: booking.deposit_dismissed_ref_id,
      deposit_dismissed_paired_ref_id: booking.deposit_dismissed_paired_ref_id,
      created_at: booking.created_at,
    });

    if (collectedCredits.length === 0) {
      throw new DomainError(
        'BOOKING_DEPOSIT_LATE_MISSING',
        409,
        'Chưa ghi nhận khoản thanh toán hoặc tiền cọc lẻ nào để đánh dấu hoàn tiền cho lịch hẹn này',
      );
    }

    const picked =
      collectedCredits.find((c) => c.reason === 'partial_collection') ??
      collectedCredits.find((c) => c.reason !== 'paid_collection') ??
      collectedCredits[0]!;
    const creditsJson = JSON.stringify(collectedCredits);

    const type = await eventTypeOf(ctx, booking.event_type_id);
    if (canCancelHold) {
      const held = await holdHosts(ctx, await eventsOf(ctx, booking));
      if (held.length > 0) {
        await ctx.trx
          .updateTable('ludy_kernel.calendar_event')
          .set({ status: 'cancelled', cancelled_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', held.map((h) => h.eventId))
          .where('status', '=', 'active')
          .execute();
      }
      const nextRevision = booking.revision + 1;
      await ctx.trx
        .updateTable('ludy_crm.booking')
        .set({
          status: 'cancelled',
          cancelled_at: ctx.now,
          revision: nextRevision,
          deposit_status: 'refund_marked',
          deposit_proposed_at: ctx.now,
          deposit_proposed_source: picked.source,
          deposit_proposed_ref_id: picked.refId,
          deposit_proposed_amount: money(picked.amount).toFixed(),
          deposit_dismissed_source: null,
          deposit_dismissed_ref_id: null,
          deposit_dismissed_paired_ref_id: null,
          deposit_refund_marked_at: ctx.now,
          deposit_refund_marked_by: userId,
          deposit_refund_credits: sql`${creditsJson}::jsonb`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', booking.id)
        .execute();

      if (booking.party_id && !booking.party_unverified) {
        await ctx.activity(
          'kernel.party',
          booking.party_id,
          'crm.booking.deposit_refund_marked',
          'Hủy giữ chỗ lịch hẹn và đánh dấu cần hoàn tiền đặt cọc đã nhận',
        );
      }
      if (held.length > 0) {
        await queueBookingMails(ctx, 'cancelled', { ...booking, revision: nextRevision }, type, held, false);
      }
      await ctx.emit('crm.booking.cancelled', { booking_id: booking.id, by: 'host' });
    } else {
      await ctx.trx
        .updateTable('ludy_crm.booking')
        .set({
          deposit_status: 'refund_marked',
          deposit_proposed_at: booking.deposit_proposed_at ?? ctx.now,
          deposit_proposed_source: picked.source,
          deposit_proposed_ref_id: picked.refId,
          deposit_proposed_amount: money(picked.amount).toFixed(),
          deposit_dismissed_source: null,
          deposit_dismissed_ref_id: null,
          deposit_dismissed_paired_ref_id: null,
          deposit_refund_marked_at: ctx.now,
          deposit_refund_marked_by: userId,
          deposit_refund_credits: sql`${creditsJson}::jsonb`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', booking.id)
        .execute();

      if (booking.party_id && !booking.party_unverified) {
        await ctx.activity(
          'kernel.party',
          booking.party_id,
          'crm.booking.deposit_refund_marked',
          'Đánh dấu cần hoàn tiền đặt cọc đã nhận cho lịch hẹn',
        );
      }
    }

    ctx.audit({
      bookingId: booking.id,
      eventTypeId: type.id,
      cancelledHold: canCancelHold,
      source: picked.source,
      refId: picked.refId,
      receivedAmount: picked.amount,
      credits: toAuditRefundCredits(collectedCredits),
    });
    return loadBookingDepositInfo(ctx, booking.id, ctx.now.getTime());
  },
});

// Strictly human-only dismissal of a staged booking deposit proposal (`proposed -> pending`, #12388).
export const bookingDismissDepositProposal = defineCommand({
  name: 'crm.booking.dismiss_deposit_proposal',
  input: zBookingDepositDismiss,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<BookingDepositInfo> => {
    assertDirectHuman(ctx.actor);
    const booking = await bookingOfCaller(ctx, input.bookingId);
    if (booking.status !== 'awaiting_deposit' || booking.deposit_status !== 'proposed') {
      throw new DomainError('BOOKING_DEPOSIT_PROPOSAL_MISSING', 409, 'Lịch hẹn này không có đề xuất khớp đặt cọc đang chờ xác nhận');
    }

    // Capture any paired settlement ref (e.g. Tingee intent <-> bank settlement line) so public SQL and
    // kernel checks agree on excluding both sides of a dismissed proposal (#12388).
    let dismissedPairedRefId: string | null = null;
    if (
      booking.deposit_proposed_source &&
      booking.deposit_proposed_ref_id &&
      booking.deposit_currency === 'VND' &&
      booking.deposit_payment_code &&
      booking.deposit_amount !== null &&
      (await isFinanceActive(ctx))
    ) {
      const legalEntityId = await resolveQuoteIssuerEntityId(ctx);
      if (legalEntityId) {
        const lookup = await ctx.query<FinanceBookingDepositMatchResult>('finance.bank.booking_deposit_matches', {
          bookings: [
            {
              bookingId: booking.id,
              legalEntityId,
              paymentCode: booking.deposit_payment_code,
              amount: money(booking.deposit_amount).toFixed(0),
              currency: 'VND',
              createdOn: vietnamDayOf(booking.created_at),
            },
          ],
        });
        if (lookup.status === 'ok') {
          const paired = buildPairedCreditMap(lookup.value.matches, lookup.value.reviewEntries ?? []);
          const mates = paired.get(`${booking.deposit_proposed_source}:${booking.deposit_proposed_ref_id}`);
          const firstMate = mates ? [...mates][0] : undefined;
          if (firstMate) {
            dismissedPairedRefId = firstMate.slice(firstMate.indexOf(':') + 1);
          }
        }
      }
    }

    const dismissedSource =
      booking.deposit_proposed_source === 'bank_feed' || booking.deposit_proposed_source === 'payment_collection'
        ? booking.deposit_proposed_source
        : null;

    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({
        deposit_status: 'pending',
        deposit_proposed_at: null,
        deposit_proposed_source: null,
        deposit_proposed_ref_id: null,
        deposit_proposed_amount: null,
        deposit_dismissed_source: dismissedSource,
        deposit_dismissed_ref_id: dismissedSource ? booking.deposit_proposed_ref_id : null,
        deposit_dismissed_paired_ref_id: dismissedSource ? dismissedPairedRefId : null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();

    ctx.audit({
      bookingId: booking.id,
      dismissedRefId: booking.deposit_proposed_ref_id,
      ...(dismissedPairedRefId ? { dismissedPairedRefId } : {}),
    });
    return loadBookingDepositInfo(ctx, booking.id, ctx.now.getTime());
  },
});

// Queue ONE transactional deposit reminder email for an awaiting-deposit booking (#12388).
// Sends through Ludy's fixed `crm.booking` template (`kind: 'deposit_remind'`) with the manage link `#m=<token>`
// so the visitor can open the VietQR payment panel again; refuses expired, already-reminded, proposed, paid,
// partially-collected, suppressed, or unsubscribed recipients fail-closed.
export const bookingSendDepositReminder = defineCommand({
  name: 'crm.booking.send_deposit_reminder',
  input: zBookingDepositRemind,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<BookingDepositRemindResult> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const userId = ctx.actor.userId;
    const booking = await bookingOfCaller(ctx, input.bookingId);
    if (
      booking.status !== 'awaiting_deposit' ||
      booking.deposit_status !== 'pending' ||
      booking.deposit_amount === null ||
      booking.deposit_currency !== 'VND' ||
      booking.deposit_payment_code === null ||
      booking.deposit_expires_at === null
    ) {
      throw new DomainError('BOOKING_DEPOSIT_NOT_PENDING', 409, 'Chỉ gửi nhắc đặt cọc cho lịch hẹn đang chờ đặt cọc chưa có khoản khớp');
    }
    if (new Date(booking.deposit_expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('BOOKING_DEPOSIT_EXPIRED', 409, 'Thời hạn giữ chỗ đặt cọc của lịch hẹn này đã hết');
    }
    if (booking.deposit_reminded_at !== null) {
      throw new DomainError('BOOKING_DEPOSIT_REMINDER_ALREADY_SENT', 409, 'Lịch hẹn này đã được gửi email nhắc đặt cọc rồi');
    }

    // Double-payment safety: refuse sending a payment reminder if Finance already recorded ANY live Tingee
    // paid/partial intent OR ANY bank credit (exact, wrong-amount, duplicate, or ambiguous) for this booking (#12388, #12537).
    const legalEntityId = await resolveQuoteIssuerEntityId(ctx);
    const financeOn = await isFinanceActive(ctx);
    if (financeOn && legalEntityId) {
      const hasSignal = await hasActiveDepositPaymentSignal(
        ctx,
        {
          id: booking.id,
          deposit_amount: booking.deposit_amount,
          deposit_payment_code: booking.deposit_payment_code,
          deposit_dismissed_source: booking.deposit_dismissed_source,
          deposit_dismissed_ref_id: booking.deposit_dismissed_ref_id,
          deposit_dismissed_paired_ref_id: booking.deposit_dismissed_paired_ref_id,
          created_at: booking.created_at,
        },
        legalEntityId,
      );
      if (hasSignal) {
        throw new DomainError(
          'BOOKING_DEPOSIT_NOT_PENDING',
          409,
          'Lịch hẹn này đã ghi nhận giao dịch đặt cọc hoặc thanh toán một phần, hãy kiểm tra trước khi gửi nhắc đặt cọc',
        );
      }
    } else if (ctx.installed('finance')) {
      const collected = await bookingDepositHasCollection(ctx, booking.id);
      if (collected !== false) {
        throw new DomainError(
          'BOOKING_DEPOSIT_NOT_PENDING',
          409,
          'Lịch hẹn này đã ghi nhận giao dịch đặt cọc hoặc thanh toán một phần, hãy kiểm tra trước khi gửi nhắc đặt cọc',
        );
      }
    }

    const email = booking.email?.trim() ?? null;
    if (!email || email.length < 3 || email.length > 254 || !z.email().safeParse(email).success) {
      throw new DomainError('BOOKING_EMAIL_REQUIRED', 422, 'Lịch hẹn này chưa có email hợp lệ của khách để gửi nhắc đặt cọc');
    }
    const emailHash = await mailAddressHash(ctx, email);
    if (
      (await isSuppressed(ctx, emailHash, 'transactional', ctx.now)) ||
      (await isSuppressed(ctx, emailHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, email, booking.party_id))
    ) {
      throw new DomainError(
        'BOOKING_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đã từ chối nhận thư hoặc đang bị chặn nên không thể gửi nhắc đặt cọc',
      );
    }

    const type = await eventTypeOf(ctx, booking.event_type_id);
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'name'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const reminderMessage = input.note?.trim() ? input.note.trim() : null;
    const depositAmount = money(booking.deposit_amount).toFixed(0);
    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: 'crm.booking.deposit_remind',
      sourceId: booking.id,
      templateKey: BOOKING_MAIL_TEMPLATE,
      to: email,
      subject: SUBJECTS.deposit_remind.visitor(type.title).slice(0, 300),
      payload: {
        kind: 'deposit_remind',
        recipient: 'visitor',
        bookingId: booking.id,
        revision: booking.revision,
        org: tenant.slug,
        orgName: tenant.name,
        type: type.slug,
        title: type.title,
        startsAt: iso(booking.starts_at),
        endsAt: iso(booking.ends_at),
        timeZone: booking.time_zone,
        locationKind: type.location_kind,
        location: type.location_value,
        depositAmount,
        depositCurrency: 'VND',
        depositPaymentCode: booking.deposit_payment_code,
        depositExpiresAt: iso(booking.deposit_expires_at),
        ...(reminderMessage ? { note: reminderMessage } : {}),
      },
      status: 'queued',
    });
    if (mail.status === 'suppressed') {
      throw new DomainError('BOOKING_EMAIL_SUPPRESSED', 422, 'Địa chỉ email này đang bị chặn nên không thể gửi nhắc đặt cọc');
    }

    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({ deposit_reminded_at: ctx.now, deposit_reminded_by: userId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();

    if (booking.party_id && !booking.party_unverified) {
      await ctx.activity('kernel.party', booking.party_id, 'crm.booking.deposit_reminded', 'Đã gửi email nhắc đặt cọc lịch hẹn');
    }
    ctx.audit({ bookingId: booking.id, eventTypeId: type.id, mailId: mail.id, hasReminderMessage: reminderMessage !== null });
    return { bookingId: booking.id, mailId: mail.id, remindedAt: ctx.now.toISOString() };
  },
});

export interface BookingDepositReminderSource {
  bookingId: string;
  eventTypeId: string;
  bookingTitle: string;
  typeSlug: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  depositAmount: string;
  depositCurrency: 'VND';
  paymentCode: string;
  expiresAt: string;
  orgSlug: string;
  orgName: string;
  hasVietQr: boolean;
  bankNote: string | null;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
}

// Read-only minimal non-PII facts for Dy's booking deposit reminder drafting (zero visitor name/email/phone/note).
// Enforces ALL AI kill switches: global `ai`, org/module `kill_switch`, and `conversation_setting.auto_draft`.
export const bookingDepositReminderSource = defineQuery({
  name: 'crm.booking.deposit_reminder_source',
  input: zBookingDepositInfoQuery,
  access: STAFF,
  handler: async (ctx, input): Promise<BookingDepositReminderSource> => {
    await readableBooking(ctx, input.bookingId);
    const row = await ctx.trx
      .selectFrom('ludy_crm.booking as b')
      .innerJoin('ludy_crm.event_type as e', (j) => j.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.event_type_id'))
      .select([
        'b.id',
        'b.event_type_id',
        'b.status',
        'b.starts_at',
        'b.ends_at',
        'b.time_zone',
        'b.deposit_status',
        'b.deposit_amount',
        'b.deposit_currency',
        'b.deposit_payment_code',
        'b.deposit_expires_at',
        'b.deposit_dismissed_source',
        'b.deposit_dismissed_ref_id',
        'b.deposit_dismissed_paired_ref_id',
        'b.created_at',
        'e.title',
        'e.slug',
      ])
      .where('b.org_id', '=', ctx.orgId)
      .where('b.id', '=', input.bookingId)
      .executeTakeFirst();
    if (!row) throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');
    if (
      row.status !== 'awaiting_deposit' ||
      row.deposit_status !== 'pending' ||
      row.deposit_amount === null ||
      row.deposit_currency !== 'VND' ||
      row.deposit_payment_code === null ||
      row.deposit_expires_at === null
    ) {
      throw new DomainError('BOOKING_DEPOSIT_NOT_PENDING', 409, 'Chỉ soạn lời nhắc đặt cọc cho lịch hẹn đang chờ đặt cọc chưa có khoản khớp');
    }
    if (new Date(row.deposit_expires_at).getTime() <= Date.now()) {
      throw new DomainError('BOOKING_DEPOSIT_EXPIRED', 409, 'Thời hạn giữ chỗ đặt cọc của lịch hẹn này đã hết');
    }

    const [tenant, setting, legalEntityId, gateResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      ctx.trx
        .selectFrom('ludy_crm.quote_setting')
        .select(['bank_note'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      resolveQuoteIssuerEntityId(ctx),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT coalesce((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked`.execute(ctx.trx),
    ]);

    const aiBlocked = gateResult.rows[0]?.blocked === true;
    const depositAmount = money(row.deposit_amount).toFixed(0);
    let hasVietQr = false;
    const financeOn = await isFinanceActive(ctx);
    if (financeOn && legalEntityId) {
      const hasSignal = await hasActiveDepositPaymentSignal(
        ctx,
        {
          id: row.id,
          deposit_amount: row.deposit_amount,
          deposit_payment_code: row.deposit_payment_code,
          deposit_dismissed_source: row.deposit_dismissed_source,
          deposit_dismissed_ref_id: row.deposit_dismissed_ref_id,
          deposit_dismissed_paired_ref_id: row.deposit_dismissed_paired_ref_id,
          created_at: row.created_at,
        },
        legalEntityId,
      );
      if (hasSignal) {
        throw new DomainError(
          'BOOKING_DEPOSIT_NOT_PENDING',
          409,
          'Lịch hẹn này đã ghi nhận giao dịch đặt cọc hoặc thanh toán một phần, hãy kiểm tra trước khi nhắc đặt cọc',
        );
      }
      const dismissedCollectionRefId =
        row.deposit_dismissed_source === 'payment_collection' && row.deposit_dismissed_ref_id
          ? row.deposit_dismissed_ref_id
          : row.deposit_dismissed_source === 'bank_feed' && row.deposit_dismissed_paired_ref_id
            ? row.deposit_dismissed_paired_ref_id
            : undefined;
      const lookup = await ctx.query<FinanceBookingDepositVietQrInfoResult>('finance.bank.booking_deposit_vietqr_info', {
        bookingId: row.id,
        legalEntityId,
        paymentCode: row.deposit_payment_code,
        amount: depositAmount,
        currency: 'VND',
        depositStatus: 'pending',
        canShowPay: true,
        ...(dismissedCollectionRefId ? { dismissedCollectionRefId } : {}),
      });
      if (lookup.status === 'ok') {
        const info = lookup.value;
        const pcPending = info.paymentCollection?.status === 'pending' && Boolean(info.paymentCollection.qrData);
        const localQr =
          buildLocalBookingDepositVietQr({
            bookingStatus: row.status,
            depositStatus: 'pending',
            amount: depositAmount,
            currency: 'VND',
            paymentCode: row.deposit_payment_code,
            expiresAt: row.deposit_expires_at,
            paidAt: null,
            nowMs: Date.now(),
            financeInfo: info,
          }) !== null;
        hasVietQr = pcPending || localQr;
      }
    } else if (ctx.installed('finance')) {
      const collected = await bookingDepositHasCollection(ctx, row.id);
      if (collected !== false) {
        throw new DomainError(
          'BOOKING_DEPOSIT_NOT_PENDING',
          409,
          'Lịch hẹn này đã ghi nhận giao dịch đặt cọc hoặc thanh toán một phần, hãy kiểm tra trước khi nhắc đặt cọc',
        );
      }
    }

    return {
      bookingId: row.id,
      eventTypeId: row.event_type_id,
      bookingTitle: row.title,
      typeSlug: row.slug,
      startsAt: iso(row.starts_at),
      endsAt: iso(row.ends_at),
      timeZone: row.time_zone,
      depositAmount,
      depositCurrency: 'VND',
      paymentCode: row.deposit_payment_code,
      expiresAt: iso(row.deposit_expires_at),
      orgSlug: tenant.slug,
      orgName: tenant.name.trim() || 'Shop',
      hasVietQr,
      bankNote: setting?.bank_note ?? null,
      localizationPack: tenant.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked,
    };
  },
});

export const bookingDepositCommands = [
  bookingExpireDeposits,
  bookingSyncDepositMatches,
  bookingConfirmDeposit,
  bookingDepositMeetPrepare,
  bookingResolveLateDeposit,
  bookingCancelDepositForRefund,
  bookingDismissDepositProposal,
  bookingSendDepositReminder,
];

export const bookingDepositQueries = [
  bookingDepositInfo,
  bookingDepositReminderSource,
];
