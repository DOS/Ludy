// SPDX-License-Identifier: AGPL-3.0-only
// Group Classes, Workshops, and Capacity-Capped Event Registrations with Waitlist (#12628, Wave H2):
//   - Scheduled sessions (`ludy_crm.group_session`) linked to group event types (max_attendees > 1).
//   - Concurrency-safe registrations (`ludy_crm.group_session_registration`) with exclusive FOR UPDATE
//     session locking, waitlist promotion, 1-tap host attendance check-in, and optional Wave G2
//     prepaid service pack credit redemption/undo.
//   - Zero-PII MCP read (`crm.mcp.group_sessions`) and Dy wake read (`crm.wake.group_sessions`).
//   - R2 waitlist seat-opening offer email (`crm.group_session.send_waitlist_offer`) with fail-closed suppression.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sql } from 'kysely';
import {
  GROUP_SESSION_MAX_ATTENDEES_MAX,
  effectiveServicePackStatus,
  vietnamDate,
  zEngageWakeGroupSessions,
  zGroupSessionCancelInput,
  zGroupSessionCancelRegistrationInput,
  zGroupSessionCheckInInput,
  zGroupSessionCreateInput,
  zGroupSessionDetailView,
  zGroupSessionGetInput,
  zGroupSessionListInput,
  zGroupSessionListResult,
  zGroupSessionMarkDepositPaidInput,
  zGroupSessionPromoDraftInput,
  zGroupSessionPromoteWaitlistInput,
  zGroupSessionRegisterStaffInput,
  zGroupSessionRegistrationView,
  zGroupSessionSendWaitlistOfferInput,
  zGroupSessionSendWaitlistOfferResult,
  zGroupSessionUpdateInput,
  zGroupSessionView,
  zGroupSessionWaitlistOfferDraftInput,
  zMcpGroupSessionsInput,
  zMcpGroupSessionsResult,
  type EngageWakeGroupSessions,
  type EventTypeLocationKind,
  type GroupSessionDepositStatus,
  type GroupSessionDetailView,
  type GroupSessionEligiblePackOption,
  type GroupSessionListResult,
  type GroupSessionRegistrationSource,
  type GroupSessionRegistrationStatus,
  type GroupSessionRegistrationView,
  type GroupSessionSendWaitlistOfferResult,
  type GroupSessionStatus,
  type GroupSessionView,
  type McpGroupSessionsResult,
  type ServicePackStatus,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import {
  createMailMessage,
  isEmailUnsubscribed,
  isSuppressed,
  mailAddressHash,
  mailAddressHashes,
  suppressedEmailHashes,
  unsubscribedEmails,
} from '@ludy/kernel';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { redeemPackInTrx, undoPackInTrx } from './service-packs.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const HOURS_48_MS = 48 * 3_600_000;
const WAKE_ROWS_MAX = 100;

export const GROUP_SESSION_WAITLIST_OFFER_MAIL_TEMPLATE = 'crm.group_session_waitlist_offer';
export const GROUP_SESSION_WAITLIST_OFFER_MAIL_SOURCE = 'crm.group_session.send_waitlist_offer';

export interface GroupSessionWaitlistOfferDraftSource {
  registrationId: string;
  sessionId: string;
  sessionTitle: string;
  startsAt: string;
  locationLabel: string | null;
  remainingSeats: number;
  maxAttendees: number;
  visitorName: string | null;
  orgName: string;
  locale: 'vi' | 'en';
  aiBlocked: boolean;
}

export interface GroupSessionPromoDraftSource {
  sessionId: string;
  eventTypeSlug: string;
  orgSlug: string;
  orgName: string;
  sessionTitle: string;
  sessionDescription: string | null;
  startsAt: string;
  remainingSeats: number;
  maxAttendees: number;
  locale: 'vi' | 'en';
  aiBlocked: boolean;
}

type Reader = Pick<QueryContext, 'trx' | 'orgId'>;

const iso = (d: Date | string): string => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

function requireUserActor(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

function requireCompanyMcp(actor: QueryContext['actor']): void {
  if (actor.type !== 'user' || actor.mcp === undefined || actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
}

const isManager = (ctx: Pick<QueryContext, 'role'>): boolean => ctx.role === 'owner' || ctx.role === 'admin';

function assertSessionHostAccess(ctx: Pick<QueryContext, 'role'>, userId: string, hostUserId: string): void {
  if (!isManager(ctx) && hostUserId !== userId) {
    throw new DomainError('GROUP_SESSION_HOST_FORBIDDEN', 403, 'Bạn chỉ quản lý được buổi học hoặc workshop do chính mình chủ trì');
  }
}

interface SessionAggRow {
  id: string;
  event_type_id: string;
  event_type_slug: string;
  event_type_title: string;
  host_user_id: string;
  calendar_event_id: string | null;
  title: string;
  description: string | null;
  starts_at: Date | string;
  ends_at: Date | string;
  max_attendees: number;
  waitlist_enabled: boolean;
  location_kind: EventTypeLocationKind;
  location_text: string | null;
  status: GroupSessionStatus;
  cancelled_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  confirmed_count: number;
  checked_in_count: number;
  waitlist_count: number;
  no_show_count: number;
}

function isUnderbooked48h(status: GroupSessionStatus, startsAtMs: number, nowMs: number, confirmedCount: number, maxAttendees: number): boolean {
  if (status !== 'scheduled') return false;
  const delta = startsAtMs - nowMs;
  if (delta <= 0 || delta > HOURS_48_MS) return false;
  return confirmedCount < Math.ceil(maxAttendees / 2);
}

function toSessionView(row: SessionAggRow, nowMs: number): GroupSessionView {
  const startsAtIso = iso(row.starts_at);
  const endsAtIso = iso(row.ends_at);
  const confirmedCount = Number(row.confirmed_count ?? 0);
  const checkedInCount = Number(row.checked_in_count ?? 0);
  const waitlistCount = Number(row.waitlist_count ?? 0);
  const noShowCount = Number(row.no_show_count ?? 0);
  const remainingSeats = Math.max(0, row.max_attendees - confirmedCount);
  const startsAtMs = Date.parse(startsAtIso);
  return zGroupSessionView.parse({
    id: row.id,
    eventTypeId: row.event_type_id,
    eventTypeSlug: row.event_type_slug,
    eventTypeTitle: row.event_type_title,
    hostUserId: row.host_user_id,
    calendarEventId: row.calendar_event_id,
    title: row.title,
    description: row.description,
    startsAt: startsAtIso,
    endsAt: endsAtIso,
    maxAttendees: row.max_attendees,
    waitlistEnabled: row.waitlist_enabled,
    locationKind: row.location_kind,
    locationText: row.location_text,
    status: row.status,
    confirmedCount,
    checkedInCount,
    waitlistCount,
    noShowCount,
    remainingSeats,
    isFull: remainingSeats === 0,
    underbooked48h: isUnderbooked48h(row.status, startsAtMs, nowMs, confirmedCount, row.max_attendees),
    cancelledAt: row.cancelled_at ? iso(row.cancelled_at) : null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
}

async function loadSessionView(ctx: Reader, sessionId: string, nowMs: number): Promise<GroupSessionView> {
  const nowIso = new Date(nowMs).toISOString();
  const { rows } = await sql<SessionAggRow>`
    SELECT gs.id,
           gs.event_type_id,
           et.slug AS event_type_slug,
           et.title AS event_type_title,
           gs.host_user_id,
           gs.calendar_event_id,
           gs.title,
           gs.description,
           gs.starts_at,
           gs.ends_at,
           gs.max_attendees,
           gs.waitlist_enabled,
           gs.location_kind,
           gs.location_text,
           gs.status,
           gs.cancelled_at,
           gs.created_at,
           gs.updated_at,
           COALESCE(agg.confirmed_count, 0)::int AS confirmed_count,
           COALESCE(agg.checked_in_count, 0)::int AS checked_in_count,
           COALESCE(agg.waitlist_count, 0)::int AS waitlist_count,
           COALESCE(agg.no_show_count, 0)::int AS no_show_count
      FROM ludy_crm.group_session gs
      JOIN ludy_crm.event_type et
        ON et.org_id = gs.org_id
       AND et.id = gs.event_type_id
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (
                 WHERE r.status IN ('confirmed', 'checked_in', 'no_show')
                   AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= ${nowIso}::timestamptz)
               ) AS confirmed_count,
               count(*) FILTER (WHERE r.status = 'checked_in') AS checked_in_count,
               count(*) FILTER (WHERE r.status = 'waitlisted') AS waitlist_count,
               count(*) FILTER (WHERE r.status = 'no_show') AS no_show_count
          FROM ludy_crm.group_session_registration r
         WHERE r.org_id = gs.org_id
           AND r.session_id = gs.id
      ) agg ON true
     WHERE gs.org_id = ${ctx.orgId}::uuid
       AND gs.id = ${sessionId}::uuid
     LIMIT 1
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row) {
    throw new DomainError('GROUP_SESSION_NOT_FOUND', 404, 'Không tìm thấy buổi học hoặc workshop này');
  }
  return toSessionView(row, nowMs);
}

interface RegistrationRow {
  id: string;
  session_id: string;
  party_id: string | null;
  visitor_name: string | null;
  email: string | null;
  phone: string | null;
  note: string | null;
  status: GroupSessionRegistrationStatus;
  source: GroupSessionRegistrationSource;
  waitlist_position: number | null;
  service_pack_id: string | null;
  credit_ledger_id: string | null;
  deposit_status: GroupSessionDepositStatus;
  deposit_amount: string | null;
  deposit_currency: string | null;
  deposit_payment_code: string | null;
  deposit_paid_at: Date | string | null;
  checked_in_at: Date | string | null;
  promoted_at: Date | string | null;
  waitlist_offered_at: Date | string | null;
  cancelled_at: Date | string | null;
  created_at: Date | string;
}

async function loadEligiblePacksByParty(
  ctx: Reader,
  partyIds: readonly string[],
  eventTypeId: string,
  nowMs: number,
): Promise<Map<string, GroupSessionEligiblePackOption[]>> {
  const result = new Map<string, GroupSessionEligiblePackOption[]>();
  const uniqueIds = [...new Set(partyIds)];
  if (uniqueIds.length === 0) return result;

  const { rows: canonicalMap } = await sql<{ input_id: string; canonical_id: string }>`
    SELECT p.id AS input_id, COALESCE(p.duplicate_of, p.id) AS canonical_id
      FROM ludy_kernel.party p
     WHERE p.org_id = ${ctx.orgId}::uuid
       AND p.id = ANY(${uniqueIds}::uuid[])
       AND p.erased_at IS NULL
  `.execute(ctx.trx);
  if (canonicalMap.length === 0) return result;
  const canonicalIds = [...new Set(canonicalMap.map((r) => r.canonical_id))];

  const { rows: packs } = await sql<{
    id: string;
    canonical_party_id: string;
    name: string;
    remaining_sessions: number;
    total_sessions: number;
    status: string;
    expires_at: Date | string | null;
    eligible_event_type_ids: string[];
  }>`
    SELECT sp.id,
           COALESCE(p.duplicate_of, p.id) AS canonical_party_id,
           sp.name,
           sp.remaining_sessions,
           sp.total_sessions,
           sp.status,
           sp.expires_at,
           sp.eligible_event_type_ids
      FROM ludy_crm.customer_service_pack sp
      JOIN ludy_kernel.party p
        ON p.org_id = sp.org_id
       AND p.id = sp.party_id
     WHERE sp.org_id = ${ctx.orgId}::uuid
       AND COALESCE(p.duplicate_of, p.id) = ANY(${canonicalIds}::uuid[])
       AND sp.status = 'active'
       AND sp.remaining_sessions > 0
     ORDER BY sp.expires_at ASC NULLS LAST, sp.created_at ASC
  `.execute(ctx.trx);

  const byCanonical = new Map<string, GroupSessionEligiblePackOption[]>();
  for (const pack of packs) {
    const eff = effectiveServicePackStatus(
      pack.status as ServicePackStatus,
      pack.remaining_sessions,
      pack.expires_at,
      nowMs,
    );
    if (eff !== 'active') continue;
    if (pack.eligible_event_type_ids.length > 0 && !pack.eligible_event_type_ids.includes(eventTypeId)) {
      continue;
    }
    const list = byCanonical.get(pack.canonical_party_id) ?? [];
    list.push({
      packId: pack.id,
      name: pack.name,
      remainingSessions: pack.remaining_sessions,
      totalSessions: pack.total_sessions,
      expiresAt: pack.expires_at ? iso(pack.expires_at) : null,
    });
    byCanonical.set(pack.canonical_party_id, list);
  }

  for (const row of canonicalMap) {
    const list = byCanonical.get(row.canonical_id);
    if (list && list.length > 0) {
      result.set(row.input_id, list);
    }
  }
  return result;
}

function toRegistrationView(
  r: RegistrationRow,
  eligiblePacks: readonly GroupSessionEligiblePackOption[] = [],
  suggestedParty: { id: string; name: string } | null = null,
): GroupSessionRegistrationView {
  return zGroupSessionRegistrationView.parse({
    id: r.id,
    sessionId: r.session_id,
    partyId: r.party_id,
    ...(suggestedParty ? { suggestedPartyId: suggestedParty.id, suggestedPartyName: suggestedParty.name } : {}),
    visitorName: r.visitor_name,
    email: r.email,
    phone: r.phone,
    note: r.note,
    status: r.status,
    source: r.source,
    waitlistPosition: r.waitlist_position,
    servicePackId: r.service_pack_id,
    creditLedgerId: r.credit_ledger_id,
    eligiblePacks: [...eligiblePacks],
    depositStatus: r.deposit_status,
    depositAmount: r.deposit_amount !== null ? money(r.deposit_amount).toFixed(0) : null,
    depositCurrency: r.deposit_currency,
    depositPaymentCode: r.deposit_payment_code,
    depositPaidAt: r.deposit_paid_at ? iso(r.deposit_paid_at) : null,
    checkedInAt: r.checked_in_at ? iso(r.checked_in_at) : null,
    promotedAt: r.promoted_at ? iso(r.promoted_at) : null,
    waitlistOfferedAt: r.waitlist_offered_at ? iso(r.waitlist_offered_at) : null,
    cancelledAt: r.cancelled_at ? iso(r.cancelled_at) : null,
    createdAt: iso(r.created_at),
  });
}

async function expireOverduePendingDeposits(ctx: CommandContext, sessionId: string): Promise<void> {
  await sql`
    UPDATE ludy_crm.group_session_registration
       SET status = 'cancelled',
           cancelled_at = ${ctx.now},
           cancel_reason = 'hold_expired',
           updated_at = ${ctx.now}
     WHERE org_id = ${ctx.orgId}::uuid
       AND session_id = ${sessionId}::uuid
       AND status = 'confirmed'
       AND deposit_status = 'pending'
       AND deposit_expires_at IS NOT NULL
       AND deposit_expires_at <= ${ctx.now}
  `.execute(ctx.trx);
}

async function generateDepositPaymentCode(ctx: Reader): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = `LUDYGS${randomUUID().replace(/-/g, '').slice(-8).toUpperCase()}`;
    const existing = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('deposit_payment_code', '=', code)
      .executeTakeFirst();
    if (!existing) return code;
  }
  return `LUDYGS${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
}

async function countConfirmedSeats(ctx: Reader, sessionId: string, now: Date): Promise<number> {
  const { rows } = await sql<{ cnt: number }>`
    SELECT count(*)::int AS cnt
      FROM ludy_crm.group_session_registration
     WHERE org_id = ${ctx.orgId}::uuid
       AND session_id = ${sessionId}::uuid
       AND status IN ('confirmed', 'checked_in', 'no_show')
       AND NOT (status = 'confirmed' AND deposit_status = 'pending' AND deposit_expires_at IS NOT NULL AND deposit_expires_at <= ${now})
  `.execute(ctx.trx);
  return Number(rows[0]?.cnt ?? 0);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const groupSessionList = defineQuery({
  name: 'crm.group_session.list',
  input: zGroupSessionListInput,
  access: ALL,
  handler: async (ctx, input): Promise<GroupSessionListResult> => {
    const limit = input.limit ?? 50;
    const period = input.period ?? 'upcoming';
    const now = new Date();
    const nowIso = now.toISOString();
    const { rows } = await sql<SessionAggRow>`
      SELECT gs.id,
             gs.event_type_id,
             et.slug AS event_type_slug,
             et.title AS event_type_title,
             gs.host_user_id,
             gs.calendar_event_id,
             gs.title,
             gs.description,
             gs.starts_at,
             gs.ends_at,
             gs.max_attendees,
             gs.waitlist_enabled,
             gs.location_kind,
             gs.location_text,
             gs.status,
             gs.cancelled_at,
             gs.created_at,
             gs.updated_at,
             COALESCE(agg.confirmed_count, 0)::int AS confirmed_count,
             COALESCE(agg.checked_in_count, 0)::int AS checked_in_count,
             COALESCE(agg.waitlist_count, 0)::int AS waitlist_count,
             COALESCE(agg.no_show_count, 0)::int AS no_show_count
        FROM ludy_crm.group_session gs
        JOIN ludy_crm.event_type et
          ON et.org_id = gs.org_id
         AND et.id = gs.event_type_id
        LEFT JOIN LATERAL (
          SELECT count(*) FILTER (
                   WHERE r.status IN ('confirmed', 'checked_in', 'no_show')
                     AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= ${nowIso}::timestamptz)
                 ) AS confirmed_count,
                 count(*) FILTER (WHERE r.status = 'checked_in') AS checked_in_count,
                 count(*) FILTER (WHERE r.status = 'waitlisted') AS waitlist_count,
                 count(*) FILTER (WHERE r.status = 'no_show') AS no_show_count
            FROM ludy_crm.group_session_registration r
           WHERE r.org_id = gs.org_id
             AND r.session_id = gs.id
        ) agg ON true
       WHERE gs.org_id = ${ctx.orgId}::uuid
         ${input.eventTypeId ? sql`AND gs.event_type_id = ${input.eventTypeId}::uuid` : sql``}
         ${input.status ? sql`AND gs.status = ${input.status}` : sql``}
         ${period === 'upcoming' ? sql`AND gs.ends_at >= ${nowIso}::timestamptz` : period === 'past' ? sql`AND gs.ends_at < ${nowIso}::timestamptz` : sql``}
       ORDER BY ${period === 'past' ? sql`gs.starts_at DESC` : sql`gs.starts_at ASC`}, gs.id
       LIMIT ${limit}
    `.execute(ctx.trx);
    const nowMs = now.getTime();
    const callerUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const callerIsManager = isManager(ctx);
    return zGroupSessionListResult.parse({
      sessions: rows.map((row) =>
        toSessionView(
          callerIsManager || (callerUserId !== null && row.host_user_id === callerUserId)
            ? row
            : { ...row, location_text: null },
          nowMs,
        ),
      ),
    });
  },
});

export const groupSessionGet = defineQuery({
  name: 'crm.group_session.get',
  input: zGroupSessionGetInput,
  access: STAFF,
  handler: async (ctx, input): Promise<GroupSessionDetailView> => {
    const userId = requireUserActor(ctx.actor);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const session = await loadSessionView(ctx, input.sessionId, nowMs);
    assertSessionHostAccess(ctx, userId, session.hostUserId);
    const holdExpiredExpr = sql<boolean>`(status = 'confirmed' AND deposit_status = 'pending' AND deposit_expires_at IS NOT NULL AND deposit_expires_at <= ${nowIso}::timestamptz)`;
    const regs = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select([
        'id',
        'session_id',
        'party_id',
        'visitor_name',
        'email',
        'phone',
        'note',
        'status',
        'source',
        'waitlist_position',
        'service_pack_id',
        'credit_ledger_id',
        'deposit_status',
        'deposit_amount',
        'deposit_currency',
        'deposit_payment_code',
        'deposit_paid_at',
        'deposit_expires_at',
        'checked_in_at',
        'promoted_at',
        'waitlist_offered_at',
        'cancelled_at',
        'created_at',
      ])
      .select(holdExpiredExpr.as('hold_expired'))
      .where('org_id', '=', ctx.orgId)
      .where('session_id', '=', session.id)
      .orderBy(
        sql`CASE WHEN ${holdExpiredExpr} THEN 5 ELSE CASE status WHEN 'checked_in' THEN 1 WHEN 'confirmed' THEN 2 WHEN 'no_show' THEN 3 WHEN 'waitlisted' THEN 4 ELSE 5 END END`,
      )
      .orderBy('waitlist_position', 'asc')
      .orderBy('created_at', 'asc')
      .limit(GROUP_SESSION_MAX_ATTENDEES_MAX + 200)
      .execute();

    // For unlinked public registrations, look up unambiguous email matches as staff-confirmed suggestions
    // (never auto-linked without staff confirmation on check-in).
    const unlinkedEmails = Array.from(
      new Set(
        regs
          .filter((r) => r.party_id === null && r.email !== null && r.email.trim() !== '')
          .map((r) => r.email!.trim().toLowerCase()),
      ),
    );
    const suggestedByEmail = new Map<string, { id: string; name: string }>();
    if (unlinkedEmails.length > 0) {
      const { rows: matchRows } = await sql<{ email_lower: string; canonical_id: string; name: string }>`
        SELECT DISTINCT pg_catalog.lower(p.email) AS email_lower,
               COALESCE(p.duplicate_of, p.id) AS canonical_id,
               p2.name
          FROM ludy_kernel.party p
          JOIN ludy_kernel.party p2
            ON p2.org_id = p.org_id
           AND p2.id = COALESCE(p.duplicate_of, p.id)
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.email IS NOT NULL
           AND pg_catalog.lower(p.email) = ANY(${unlinkedEmails}::text[])
           AND p2.erased_at IS NULL
      `.execute(ctx.trx);
      const grouped = new Map<string, Array<{ id: string; name: string }>>();
      for (const m of matchRows) {
        const list = grouped.get(m.email_lower) ?? [];
        if (!list.some((x) => x.id === m.canonical_id)) {
          list.push({ id: m.canonical_id, name: m.name });
        }
        grouped.set(m.email_lower, list);
      }
      for (const [emailLower, list] of grouped.entries()) {
        if (list.length === 1) {
          suggestedByEmail.set(emailLower, list[0]!);
        }
      }
    }

    const partyIds = Array.from(
      new Set([
        ...regs.map((r) => r.party_id).filter((id): id is string => id !== null),
        ...Array.from(suggestedByEmail.values()).map((p) => p.id),
      ]),
    );
    const eligibleByParty = await loadEligiblePacksByParty(ctx, partyIds, session.eventTypeId, nowMs);

    return zGroupSessionDetailView.parse({
      session,
      registrations: regs.map((r) => {
        const effectiveRow: RegistrationRow = r.hold_expired
          ? {
              ...(r as RegistrationRow),
              status: 'cancelled',
              cancelled_at: r.deposit_expires_at ?? r.cancelled_at,
            }
          : (r as RegistrationRow);
        const suggested =
          r.party_id === null && r.email ? (suggestedByEmail.get(r.email.trim().toLowerCase()) ?? null) : null;
        const packOwnerId = r.party_id ?? suggested?.id ?? null;
        return toRegistrationView(
          effectiveRow,
          packOwnerId ? (eligibleByParty.get(packOwnerId) ?? []) : [],
          suggested,
        );
      }),
    });
  },
});

export const groupSessionWaitlistOfferDraftSource = defineQuery({
  name: 'crm.group_session.waitlist_offer_draft_source',
  input: zGroupSessionWaitlistOfferDraftInput,
  access: STAFF,
  handler: async (ctx, input): Promise<GroupSessionWaitlistOfferDraftSource> => {
    const userId = requireUserActor(ctx.actor);
    const reg = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id', 'party_id', 'visitor_name', 'email', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .executeTakeFirst();
    if (!reg) {
      throw new DomainError('GROUP_SESSION_REGISTRATION_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký buổi học này');
    }
    const nowMs = Date.now();
    const session = await loadSessionView(ctx, reg.session_id, nowMs);
    assertSessionHostAccess(ctx, userId, session.hostUserId);
    if (reg.status !== 'waitlisted') {
      throw new DomainError('GROUP_SESSION_NOT_WAITLISTED', 409, 'Lượt đăng ký này không nằm trong danh sách chờ');
    }
    if (!reg.email || reg.email.trim() === '') {
      throw new DomainError('GROUP_SESSION_EMAIL_REQUIRED', 422, 'Người tham dự này chưa có email để gửi thông báo chỗ trống');
    }
    if (session.status !== 'scheduled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Buổi học này không còn ở trạng thái mở lịch');
    }
    if (Date.parse(session.startsAt) <= nowMs) {
      throw new DomainError('GROUP_SESSION_CLOSED', 409, 'Buổi học này đã bắt đầu hoặc đóng nhận đăng ký');
    }
    const [tenant, gateResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);
    const locale: 'vi' | 'en' = input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi');
    return {
      registrationId: reg.id,
      sessionId: session.id,
      sessionTitle: session.title,
      startsAt: session.startsAt,
      // Never leak private join links or private venue addresses to waitlisted/unpaid guests.
      locationLabel: null,
      remainingSeats: session.remainingSeats,
      maxAttendees: session.maxAttendees,
      visitorName: reg.visitor_name,
      orgName: tenant.name.trim() || 'Shop',
      locale,
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

export const groupSessionPromoDraftSource = defineQuery({
  name: 'crm.group_session.promo_draft_source',
  input: zGroupSessionPromoDraftInput,
  access: STAFF,
  handler: async (ctx, input): Promise<GroupSessionPromoDraftSource> => {
    const userId = requireUserActor(ctx.actor);
    const session = await loadSessionView(ctx, input.sessionId, Date.now());
    assertSessionHostAccess(ctx, userId, session.hostUserId);
    if (session.status !== 'scheduled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Chỉ tạo nội dung mời cho buổi học đang mở lịch');
    }
    const [tenant, gateResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'slug', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('crm', 'social')))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);
    const locale: 'vi' | 'en' = input.language ?? (tenant.localization_pack === 'global' ? 'en' : 'vi');
    return {
      sessionId: session.id,
      eventTypeSlug: session.eventTypeSlug,
      orgSlug: tenant.slug,
      orgName: tenant.name.trim() || 'Shop',
      sessionTitle: session.title,
      sessionDescription: session.description,
      startsAt: session.startsAt,
      remainingSeats: session.remainingSeats,
      maxAttendees: session.maxAttendees,
      locale,
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

async function loadWaitlistCandidatesBySession(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  sessionIds: readonly string[],
  maxPerSession = 100,
): Promise<Map<string, Array<{ id: string; partyId: string | null; canonicalPartyId: string | null; email: string }>>> {
  const bySession = new Map<
    string,
    Array<{ id: string; partyId: string | null; canonicalPartyId: string | null; email: string }>
  >();
  if (sessionIds.length === 0) return bySession;
  const { rows } = await sql<{
    session_id: string;
    id: string;
    party_id: string | null;
    canonical_party_id: string | null;
    email: string;
  }>`
    SELECT session_id, id, party_id, canonical_party_id, email
      FROM (
        SELECT r.session_id,
               r.id,
               r.party_id,
               COALESCE(pt0.duplicate_of, pt0.id) AS canonical_party_id,
               r.email,
               row_number() OVER (
                 PARTITION BY r.session_id
                 ORDER BY r.waitlist_position ASC NULLS LAST, r.created_at ASC, r.id ASC
               ) AS rn
          FROM ludy_crm.group_session_registration r
          LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = r.org_id AND pt0.id = r.party_id
          LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
         WHERE r.org_id = ${ctx.orgId}::uuid
           AND r.session_id = ANY(${[...sessionIds]}::uuid[])
           AND r.status = 'waitlisted'
           AND r.waitlist_offered_at IS NULL
           AND r.email IS NOT NULL
           AND pg_catalog.btrim(r.email) <> ''
           AND (r.party_id IS NULL OR pt.erased_at IS NULL)
      ) ranked
     WHERE rn <= ${maxPerSession}
     ORDER BY session_id, rn ASC
  `.execute(ctx.trx);
  for (const row of rows) {
    const list = bySession.get(row.session_id) ?? [];
    list.push({
      id: row.id,
      partyId: row.party_id,
      canonicalPartyId: row.canonical_party_id,
      email: row.email,
    });
    bySession.set(row.session_id, list);
  }
  return bySession;
}

// Zero-PII MCP read (`ludy_crm_group_sessions`): exposes IDs, timestamps, seat counts, and next waitlist registration ID only.
// Unsubscribed Email contacts are filtered inside `mcp_company`; `mail_suppression` has `mcp_sealed_closed` by design
// and is enforced outside `mcp_company` via SYSTEM-only `crm.group_session.waitlist_candidates_eligible` in the wake sweep
// and fail-closed on human approval in `crm.group_session.send_waitlist_offer`.
export const crmMcpGroupSessions = defineQuery({
  name: 'crm.mcp.group_sessions',
  input: zMcpGroupSessionsInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpGroupSessionsResult> => {
    requireCompanyMcp(ctx.actor);
    const limit = input.limit ?? 50;
    const now = new Date();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const { rows } = await sql<{
      id: string;
      event_type_id: string;
      starts_at: Date | string;
      ends_at: Date | string;
      status: GroupSessionStatus;
      max_attendees: number;
      waitlist_enabled: boolean;
      confirmed_count: number;
      waitlist_count: number;
      offered_count: number;
    }>`
      SELECT gs.id,
             gs.event_type_id,
             gs.starts_at,
             gs.ends_at,
             gs.status,
             gs.max_attendees,
             gs.waitlist_enabled,
             COALESCE(agg.confirmed_count, 0)::int AS confirmed_count,
             COALESCE(agg.waitlist_count, 0)::int AS waitlist_count,
             COALESCE(agg.offered_count, 0)::int AS offered_count
        FROM ludy_crm.group_session gs
        LEFT JOIN LATERAL (
          SELECT count(*) FILTER (
                   WHERE r.status IN ('confirmed', 'checked_in', 'no_show')
                     AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= ${nowIso}::timestamptz)
                 ) AS confirmed_count,
                 count(*) FILTER (WHERE r.status = 'waitlisted') AS waitlist_count,
                 count(*) FILTER (
                   WHERE r.status = 'waitlisted'
                     AND r.waitlist_offered_at IS NOT NULL
                     AND r.waitlist_offered_at > ${nowIso}::timestamptz - interval '24 hours'
                 ) AS offered_count
            FROM ludy_crm.group_session_registration r
           WHERE r.org_id = gs.org_id
             AND r.session_id = gs.id
        ) agg ON true
       WHERE gs.org_id = ${ctx.orgId}::uuid
         AND gs.status = 'scheduled'
         AND gs.starts_at > ${nowIso}::timestamptz
       ORDER BY gs.starts_at ASC, gs.id
       LIMIT 100
    `.execute(ctx.trx);

    const openSessionIds = rows
      .filter((row) => Math.max(0, row.max_attendees - Number(row.confirmed_count ?? 0) - Number(row.offered_count ?? 0)) > 0)
      .map((row) => row.id);
    const candidatesBySession = await loadWaitlistCandidatesBySession(ctx, openSessionIds, 100);
    const allCandidates: Array<{ email: string; partyId: string | null }> = [];
    for (const list of candidatesBySession.values()) {
      for (const cand of list) allCandidates.push({ email: cand.email, partyId: cand.canonicalPartyId ?? cand.partyId });
    }
    const unsub =
      allCandidates.length > 0
        ? await unsubscribedEmails(ctx, allCandidates)
        : { emails: new Set<string>(), partyIds: new Set<string>() };

    const mapped = rows.map((row) => {
      const startsAtIso = iso(row.starts_at);
      const endsAtIso = iso(row.ends_at);
      const confirmedCount = Number(row.confirmed_count ?? 0);
      const waitlistCount = Number(row.waitlist_count ?? 0);
      const offeredCount = Number(row.offered_count ?? 0);
      const remainingSeats = Math.max(0, row.max_attendees - confirmedCount);
      const unofferedSeats = Math.max(0, remainingSeats - offeredCount);
      let nextWaitlistRegistrationId: string | null = null;
      if (unofferedSeats > 0) {
        const candidates = candidatesBySession.get(row.id) ?? [];
        for (const cand of candidates) {
          const normEmail = cand.email.trim().toLowerCase();
          const canonicalPartyId = cand.canonicalPartyId ?? cand.partyId;
          if (!unsub.emails.has(normEmail) && (canonicalPartyId === null || !unsub.partyIds.has(canonicalPartyId))) {
            nextWaitlistRegistrationId = cand.id;
            break;
          }
        }
      }
      const hasWaitlistOpening = unofferedSeats > 0 && nextWaitlistRegistrationId !== null;
      const underbooked48h = isUnderbooked48h(row.status, Date.parse(startsAtIso), nowMs, confirmedCount, row.max_attendees);
      return {
        sessionId: row.id,
        eventTypeId: row.event_type_id,
        startsAt: startsAtIso,
        endsAt: endsAtIso,
        status: row.status,
        maxAttendees: row.max_attendees,
        confirmedCount,
        remainingSeats,
        waitlistEnabled: row.waitlist_enabled,
        waitlistCount,
        nextWaitlistRegistrationId,
        hasWaitlistOpening,
        underbooked48h,
      };
    });

    const filtered =
      input.filter === 'underbooked_48h'
        ? mapped.filter((s) => s.underbooked48h)
        : input.filter === 'waitlist_opening'
          ? mapped.filter((s) => s.hasWaitlistOpening)
          : mapped;

    return zMcpGroupSessionsResult.parse({
      sessions: filtered.slice(0, limit),
      underbooked48hCount: mapped.filter((s) => s.underbooked48h).length,
      waitlistOpeningCount: mapped.filter((s) => s.hasWaitlistOpening).length,
      tainted: true,
    });
  },
});

// Zero-PII company-grant wake read (`crm.wake.group_sessions`) for Dy (`engage.session_waitlist_opening`).
// Unsubscribed Email contacts are filtered inside `mcp_company`; `mail_suppression` and `mail_event` carry
// `mcp_sealed_closed` so the wake sweep resolves the final eligible candidate outside `mcp_company` via
// SYSTEM-only `crm.group_session.waitlist_candidates_eligible` (fail-closed on error).
export const crmWakeGroupSessions = defineQuery({
  name: 'crm.wake.group_sessions',
  input: z.strictObject({}),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<EngageWakeGroupSessions> => {
    requireCompanyMcp(ctx.actor);
    const now = new Date();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const openedOn = vietnamDate(now);

    const { rows } = await sql<{
      session_id: string;
      event_type_id: string;
      starts_at: Date | string;
      max_attendees: number;
      confirmed_count: number;
      offered_count: number;
    }>`
      SELECT gs.id AS session_id,
             gs.event_type_id,
             gs.starts_at,
             gs.max_attendees,
             COALESCE(agg.confirmed_count, 0)::int AS confirmed_count,
             COALESCE(agg.offered_count, 0)::int AS offered_count
        FROM ludy_crm.group_session gs
        LEFT JOIN LATERAL (
          SELECT count(*) FILTER (
                   WHERE r.status IN ('confirmed', 'checked_in', 'no_show')
                     AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= ${nowIso}::timestamptz)
                 ) AS confirmed_count,
                 count(*) FILTER (
                   WHERE r.status = 'waitlisted'
                     AND r.waitlist_offered_at IS NOT NULL
                     AND r.waitlist_offered_at > ${nowIso}::timestamptz - interval '24 hours'
                 ) AS offered_count
            FROM ludy_crm.group_session_registration r
           WHERE r.org_id = gs.org_id
             AND r.session_id = gs.id
        ) agg ON true
       WHERE gs.org_id = ${ctx.orgId}::uuid
         AND gs.status = 'scheduled'
         AND gs.starts_at > ${nowIso}::timestamptz
       ORDER BY gs.starts_at ASC, gs.id
       LIMIT ${WAKE_ROWS_MAX}
    `.execute(ctx.trx);

    const openSessionIds = rows
      .filter((row) => Math.max(0, row.max_attendees - Number(row.confirmed_count ?? 0) - Number(row.offered_count ?? 0)) > 0)
      .map((row) => row.session_id);
    const candidatesBySession = await loadWaitlistCandidatesBySession(ctx, openSessionIds, 100);

    const allCandidates: Array<{ email: string; partyId: string | null }> = [];
    for (const list of candidatesBySession.values()) {
      for (const cand of list) allCandidates.push({ email: cand.email, partyId: cand.canonicalPartyId ?? cand.partyId });
    }
    const unsub =
      allCandidates.length > 0
        ? await unsubscribedEmails(ctx, allCandidates)
        : { emails: new Set<string>(), partyIds: new Set<string>() };

    const openings: EngageWakeGroupSessions['openings'] = [];
    const underbooked48h: EngageWakeGroupSessions['underbooked48h'] = [];

    for (const row of rows) {
      const confirmedCount = Number(row.confirmed_count ?? 0);
      const offeredCount = Number(row.offered_count ?? 0);
      const remainingSeats = Math.max(0, row.max_attendees - confirmedCount);
      const unofferedSeats = Math.max(0, remainingSeats - offeredCount);
      const startsAtIso = iso(row.starts_at);
      if (unofferedSeats > 0) {
        const candidates = candidatesBySession.get(row.session_id) ?? [];
        for (const cand of candidates) {
          const normEmail = cand.email.trim().toLowerCase();
          const canonicalPartyId = cand.canonicalPartyId ?? cand.partyId;
          const unsubscribed =
            unsub.emails.has(normEmail) || (canonicalPartyId !== null && unsub.partyIds.has(canonicalPartyId));
          if (!unsubscribed) {
            openings.push({
              sessionId: row.session_id,
              eventTypeId: row.event_type_id,
              registrationId: cand.id,
              partyId: cand.partyId,
              openedOn,
            });
            break;
          }
        }
      }
      if (isUnderbooked48h('scheduled', Date.parse(startsAtIso), nowMs, confirmedCount, row.max_attendees)) {
        underbooked48h.push({
          sessionId: row.session_id,
          eventTypeId: row.event_type_id,
          startsOn: vietnamDate(startsAtIso),
          remainingSeats,
          maxAttendees: row.max_attendees,
        });
      }
    }

    return zEngageWakeGroupSessions.parse({
      openings: openings.slice(0, WAKE_ROWS_MAX),
      underbooked48h: underbooked48h.slice(0, WAKE_ROWS_MAX),
    });
  },
});

// SYSTEM-only helper for the wake sweep: resolves the first eligible (non-suppressed, non-unsubscribed)
// waitlisted registration per session outside `mcp_company` RLS (where `mail_suppression`, `mail_event`,
// and `mail_message` are visible) for both linked and unlinked (`party_id IS NULL`) registrations.
// Returns strictly UUIDs (zero PII).
export const groupSessionWaitlistCandidatesEligible = defineQuery({
  name: 'crm.group_session.waitlist_candidates_eligible',
  input: z.strictObject({ sessionIds: z.array(z.uuid()).max(100) }),
  access: 'system',
  handler: async (
    ctx,
    input,
  ): Promise<{ nextBySessionId: Record<string, { registrationId: string; partyId: string | null } | null> }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới dùng được truy vấn này');
    }
    const unique = [...new Set(input.sessionIds)];
    if (unique.length === 0) return { nextBySessionId: {} };

    const candidatesBySession = await loadWaitlistCandidatesBySession(ctx, unique, 100);
    const allCandidates: Array<{ email: string; partyId: string | null }> = [];
    for (const list of candidatesBySession.values()) {
      for (const cand of list) {
        allCandidates.push({ email: cand.email, partyId: cand.canonicalPartyId ?? cand.partyId });
      }
    }
    const emailHashMap =
      allCandidates.length > 0 ? await mailAddressHashes(ctx, allCandidates.map((c) => c.email)) : new Map<string, string>();
    const suppressedSet =
      emailHashMap.size > 0
        ? await suppressedEmailHashes(ctx, [...emailHashMap.values()], ['transactional', 'marketing'], new Date())
        : new Set<string>();
    const unsub =
      allCandidates.length > 0
        ? await unsubscribedEmails(ctx, allCandidates)
        : { emails: new Set<string>(), partyIds: new Set<string>() };

    const uniqueCanonicalPartyIds = [
      ...new Set(allCandidates.map((c) => c.partyId).filter((id): id is string => Boolean(id))),
    ];
    const suppressedPartyIds = new Set<string>();
    if (uniqueCanonicalPartyIds.length > 0) {
      const { rows: spRows } = await sql<{ canonical_party_id: string }>`
        WITH party_members AS (
          SELECT u.canonical_party_id,
                 p.id AS member_party_id,
                 p.email AS member_email
            FROM pg_catalog.unnest(${uniqueCanonicalPartyIds}::uuid[]) AS u(canonical_party_id)
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid
             AND p.erased_at IS NULL
             AND (COALESCE(p.duplicate_of, p.id) = u.canonical_party_id OR p.company_id = u.canonical_party_id)
        )
        SELECT DISTINCT canonical_party_id
          FROM (
            SELECT pm.canonical_party_id
              FROM party_members pm
              JOIN ludy_kernel.mail_suppression ms
                ON ms.org_id = ${ctx.orgId}::uuid
               AND ms.lifted_at IS NULL
               AND ms.scope IN ('all', 'marketing')
               AND pm.member_email IS NOT NULL
               AND pg_catalog.btrim(pm.member_email) <> ''
               AND ms.to_hash = ludy_kernel.mail_address_hash(pm.member_email)
            UNION
            SELECT pm.canonical_party_id
              FROM party_members pm
              JOIN ludy_kernel.contact_point cp
                ON cp.org_id = ${ctx.orgId}::uuid
               AND cp.party_id = pm.member_party_id
               AND cp.kind = 'email'
               AND cp.erased_at IS NULL
               AND cp.value_norm IS NOT NULL
               AND pg_catalog.btrim(cp.value_norm) <> ''
              JOIN ludy_kernel.mail_suppression ms
                ON ms.org_id = ${ctx.orgId}::uuid
               AND ms.lifted_at IS NULL
               AND ms.scope IN ('all', 'marketing')
               AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
          ) s
      `.execute(ctx.trx);
      for (const r of spRows) suppressedPartyIds.add(r.canonical_party_id);
    }

    const nextBySessionId: Record<string, { registrationId: string; partyId: string | null } | null> = {};
    for (const sessionId of unique) {
      let picked: { registrationId: string; partyId: string | null } | null = null;
      const candidates = candidatesBySession.get(sessionId) ?? [];
      for (const cand of candidates) {
        const emailHash = emailHashMap.get(cand.email);
        const normEmail = cand.email.trim().toLowerCase();
        const canonicalPartyId = cand.canonicalPartyId ?? cand.partyId;
        const suppressed =
          !emailHash ||
          suppressedSet.has(emailHash) ||
          unsub.emails.has(normEmail) ||
          (canonicalPartyId !== null && (unsub.partyIds.has(canonicalPartyId) || suppressedPartyIds.has(canonicalPartyId)));
        if (!suppressed) {
          picked = { registrationId: cand.id, partyId: cand.partyId };
          break;
        }
      }
      nextBySessionId[sessionId] = picked;
    }

    return { nextBySessionId };
  },
});

// ---------------------------------------------------------------------------
// Commands (all tenant mutations run through Runtime.execute())
// ---------------------------------------------------------------------------

export const groupSessionCreate = defineCommand({
  name: 'crm.group_session.create',
  input: zGroupSessionCreateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  handler: async (ctx, input): Promise<GroupSessionView> => {
    const userId = requireUserActor(ctx.actor);
    const eventType = await ctx.trx
      .selectFrom('ludy_crm.event_type')
      .select([
        'id',
        'title',
        'description',
        'duration_min',
        'location_kind',
        'location_value',
        'host_user_id',
        'max_attendees',
        'waitlist_enabled',
        'active',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventTypeId)
      .executeTakeFirst();
    if (!eventType) {
      throw new DomainError('EVENT_TYPE_NOT_FOUND', 404, 'Không tìm thấy loại lịch hẹn này');
    }
    const hostUserId = input.hostUserId ?? eventType.host_user_id;
    assertSessionHostAccess(ctx, userId, eventType.host_user_id);
    assertSessionHostAccess(ctx, userId, hostUserId);
    if (hostUserId !== eventType.host_user_id) {
      const hostMember = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', hostUserId)
        .executeTakeFirst();
      if (!hostMember || !STAFF.includes(hostMember.role)) {
        throw new DomainError('EVENT_TYPE_HOST_INVALID', 422, 'Người chủ trì phải là thành viên được sửa lịch của tổ chức');
      }
    }

    if (!eventType.active) {
      throw new DomainError('BOOKING_EVENT_TYPE_INACTIVE', 422, 'Loại lịch hẹn này đang tạm dừng hoạt động');
    }
    if (eventType.max_attendees < 2) {
      throw new DomainError('GROUP_SESSION_CAPACITY_INVALID', 422, 'Hãy bật sức chứa nhóm (tối thiểu 2 người) trên loại lịch hẹn trước khi tạo buổi học');
    }
    const maxAttendees = input.maxAttendees ?? eventType.max_attendees;
    if (maxAttendees < 2) {
      throw new DomainError('GROUP_SESSION_CAPACITY_INVALID', 422, 'Buổi học nhóm hoặc workshop cần sức chứa tối thiểu 2 người');
    }
    const waitlistEnabled = input.waitlistEnabled ?? eventType.waitlist_enabled;
    const startsAtDate = new Date(input.startsAt);
    const endsAtDate = input.endsAt
      ? new Date(input.endsAt)
      : new Date(startsAtDate.getTime() + eventType.duration_min * 60_000);
    if (!Number.isFinite(startsAtDate.getTime()) || !Number.isFinite(endsAtDate.getTime()) || endsAtDate <= startsAtDate) {
      throw new DomainError('GROUP_SESSION_TIME_INVALID', 422, 'Thời gian kết thúc buổi học phải sau thời gian bắt đầu');
    }

    const title = (input.title?.trim() || eventType.title).slice(0, 160);
    const description = input.description !== undefined ? (input.description?.trim() || null) : eventType.description;
    const locationKind = input.locationKind ?? (eventType.location_kind as EventTypeLocationKind);
    const locationText = input.locationText !== undefined ? (input.locationText?.trim() || null) : eventType.location_value;

    let calendarEventId: string | null = null;
    if (input.blockHostCalendar === true) {
      try {
        const cal = await ctx.trx
          .insertInto('ludy_kernel.calendar_event')
          .values({
            org_id: ctx.orgId,
            user_id: hostUserId,
            starts_at: startsAtDate,
            ends_at: endsAtDate,
            time_zone: 'Asia/Ho_Chi_Minh',
            title: title.slice(0, 200),
            kind: 'booking',
            conference: false,
            created_by: userId,
            created_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        calendarEventId = cal.id;
      } catch (error) {
        if ((error as { code?: string } | null)?.code === '23P01') {
          throw new DomainError('GROUP_SESSION_TIME_TAKEN', 409, 'Khung giờ này đã có lịch hẹn khác của người chủ trì');
        }
        throw error;
      }
    }

    // If the event type was still at default 1-on-1 capacity, keep event_type unchanged unless the caller already configured it.
    const inserted = await ctx.trx
      .insertInto('ludy_crm.group_session')
      .values({
        org_id: ctx.orgId,
        event_type_id: eventType.id,
        host_user_id: hostUserId,
        calendar_event_id: calendarEventId,
        title,
        description,
        starts_at: startsAtDate,
        ends_at: endsAtDate,
        max_attendees: maxAttendees,
        waitlist_enabled: waitlistEnabled,
        location_kind: locationKind,
        location_text: locationText,
        status: 'scheduled',
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      groupSessionId: inserted.id,
      eventTypeId: eventType.id,
      hostUserId,
      maxAttendees,
      waitlistEnabled,
    });
    return loadSessionView(ctx, inserted.id, ctx.now.getTime());
  },
});

export const groupSessionUpdate = defineCommand({
  name: 'crm.group_session.update',
  input: zGroupSessionUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session', id: input.sessionId }),
  handler: async (ctx, input): Promise<GroupSessionView> => {
    const userId = requireUserActor(ctx.actor);
    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (!session) {
      throw new DomainError('GROUP_SESSION_NOT_FOUND', 404, 'Không tìm thấy buổi học hoặc workshop này');
    }
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status !== 'scheduled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Chỉ có thể chỉnh sửa buổi học đang mở lịch');
    }

    const oldDurationMs = new Date(session.ends_at).getTime() - new Date(session.starts_at).getTime();
    const nextStartsAt = input.startsAt ? new Date(input.startsAt) : new Date(session.starts_at);
    const nextEndsAt = input.endsAt
      ? new Date(input.endsAt)
      : input.startsAt
        ? new Date(nextStartsAt.getTime() + Math.max(60_000, oldDurationMs))
        : new Date(session.ends_at);
    if (!Number.isFinite(nextStartsAt.getTime()) || !Number.isFinite(nextEndsAt.getTime()) || nextEndsAt <= nextStartsAt) {
      throw new DomainError('GROUP_SESSION_TIME_INVALID', 422, 'Thời gian kết thúc buổi học phải sau thời gian bắt đầu');
    }

    const nextMax = input.maxAttendees ?? session.max_attendees;
    if (nextMax < 2) {
      throw new DomainError('GROUP_SESSION_CAPACITY_INVALID', 422, 'Buổi học nhóm hoặc workshop cần sức chứa tối thiểu 2 người');
    }
    const confirmedCount = await countConfirmedSeats(ctx, session.id, ctx.now);
    if (nextMax < confirmedCount) {
      throw new DomainError(
        'GROUP_SESSION_CAPACITY_BELOW_CONFIRMED',
        409,
        `Không thể giảm sức chứa xuống thấp hơn số người đã xác nhận hiện tại (${confirmedCount})`,
      );
    }
    const nextWaitlist = input.waitlistEnabled ?? session.waitlist_enabled;

    await ctx.trx
      .updateTable('ludy_crm.group_session')
      .set({
        title: input.title !== undefined ? input.title.trim() : session.title,
        description: input.description !== undefined ? (input.description?.trim() || null) : session.description,
        starts_at: nextStartsAt,
        ends_at: nextEndsAt,
        max_attendees: nextMax,
        waitlist_enabled: nextWaitlist,
        location_kind: input.locationKind ?? session.location_kind,
        location_text: input.locationText !== undefined ? (input.locationText?.trim() || null) : session.location_text,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', session.id)
      .execute();

    if (session.calendar_event_id && (input.startsAt !== undefined || input.endsAt !== undefined || input.title !== undefined)) {
      try {
        await ctx.trx
          .updateTable('ludy_kernel.calendar_event')
          .set({
            starts_at: nextStartsAt,
            ends_at: nextEndsAt,
            title: (input.title !== undefined ? input.title.trim() : session.title).slice(0, 200),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', session.calendar_event_id)
          .where('status', '=', 'active')
          .execute();
      } catch (error) {
        if ((error as { code?: string } | null)?.code === '23P01') {
          throw new DomainError('GROUP_SESSION_TIME_TAKEN', 409, 'Khung giờ này đã có lịch hẹn khác của người chủ trì');
        }
        throw error;
      }
    }

    ctx.audit({
      groupSessionId: session.id,
      maxAttendees: nextMax,
      waitlistEnabled: nextWaitlist,
    });
    return loadSessionView(ctx, session.id, ctx.now.getTime());
  },
});

export const groupSessionCancel = defineCommand({
  name: 'crm.group_session.cancel',
  input: zGroupSessionCancelInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session', id: input.sessionId }),
  handler: async (ctx, input): Promise<GroupSessionView> => {
    const userId = requireUserActor(ctx.actor);
    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'host_user_id', 'status', 'ends_at', 'calendar_event_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (!session) {
      throw new DomainError('GROUP_SESSION_NOT_FOUND', 404, 'Không tìm thấy buổi học hoặc workshop này');
    }
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status === 'cancelled') {
      return loadSessionView(ctx, session.id, ctx.now.getTime());
    }
    if (session.status === 'completed') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Không thể hủy buổi học đã hoàn thành');
    }
    if (new Date(session.ends_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('GROUP_SESSION_CLOSED', 409, 'Buổi học này đã kết thúc nên không thể hủy');
    }

    // Return any prepaid service pack credits already redeemed at check-in so cancelling the session never strands them.
    const redeemedRegs = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'service_pack_id', 'credit_ledger_id'])
      .where('org_id', '=', ctx.orgId)
      .where('session_id', '=', session.id)
      .where('service_pack_id', 'is not', null)
      .where('credit_ledger_id', 'is not', null)
      .forUpdate()
      .execute();
    let packsUndoneCount = 0;
    for (const reg of redeemedRegs) {
      if (!reg.service_pack_id || !reg.credit_ledger_id) continue;
      try {
        await undoPackInTrx(ctx, {
          packId: reg.service_pack_id,
          ledgerEntryId: reg.credit_ledger_id,
          actorUserId: userId,
        });
        packsUndoneCount += 1;
      } catch (error) {
        if (
          !(
            error instanceof DomainError &&
            (error.code === 'SERVICE_PACK_ALREADY_UNDONE' || error.code === 'SERVICE_PACK_CANCELLED')
          )
        ) {
          throw error;
        }
      }
      await ctx.trx
        .updateTable('ludy_crm.group_session_registration')
        .set({
          service_pack_id: null,
          credit_ledger_id: null,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', reg.id)
        .execute();
    }

    await ctx.trx
      .updateTable('ludy_crm.group_session')
      .set({
        status: 'cancelled',
        cancelled_at: ctx.now,
        cancelled_by: userId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', session.id)
      .execute();

    if (session.calendar_event_id) {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event')
        .set({
          status: 'cancelled',
          cancelled_at: ctx.now,
          cancelled_by: userId,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', session.calendar_event_id)
        .where('status', '=', 'active')
        .execute();
    }

    ctx.audit({
      groupSessionId: session.id,
      status: 'cancelled',
      ...(packsUndoneCount > 0 ? { packsUndoneCount } : {}),
    });
    return loadSessionView(ctx, session.id, ctx.now.getTime());
  },
});

export const groupSessionRegisterStaff = defineCommand({
  name: 'crm.group_session.register_staff',
  input: zGroupSessionRegisterStaffInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session', id: input.sessionId }),
  handler: async (ctx, input): Promise<GroupSessionRegistrationView> => {
    const userId = requireUserActor(ctx.actor);
    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'event_type_id', 'host_user_id', 'max_attendees', 'waitlist_enabled', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (!session) {
      throw new DomainError('GROUP_SESSION_NOT_FOUND', 404, 'Không tìm thấy buổi học hoặc workshop này');
    }
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status !== 'scheduled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Buổi học này đã bị hủy hoặc kết thúc');
    }

    const emailTrimmed = input.email.trim();
    const emailLower = emailTrimmed.toLowerCase();

    let partyId: string | null = null;
    if (input.partyId) {
      const { rows: pRows } = await sql<{ canonical_id: string; erased_at: Date | string | null }>`
        SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id, p2.erased_at
          FROM ludy_kernel.party p
          JOIN ludy_kernel.party p2 ON p2.org_id = p.org_id AND p2.id = COALESCE(p.duplicate_of, p.id)
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = ${input.partyId}::uuid
         LIMIT 1
      `.execute(ctx.trx);
      if (!pRows[0] || pRows[0].erased_at !== null) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ khách hàng này');
      }
      partyId = pRows[0].canonical_id;
    } else {
      const { rows: matched } = await sql<{ id: string }>`
        SELECT id
          FROM ludy_kernel.party
         WHERE org_id = ${ctx.orgId}::uuid
           AND duplicate_of IS NULL
           AND erased_at IS NULL
           AND lower(trim(email)) = ${emailLower}
         ORDER BY created_at ASC
         LIMIT 1
      `.execute(ctx.trx);
      partyId = matched[0]?.id ?? null;
    }

    await expireOverduePendingDeposits(ctx, session.id);

    const { rows: dup } = await sql<{ id: string }>`
      SELECT id
        FROM ludy_crm.group_session_registration
       WHERE org_id = ${ctx.orgId}::uuid
         AND session_id = ${session.id}::uuid
         AND status IN ('confirmed', 'waitlisted', 'checked_in', 'no_show')
         AND email IS NOT NULL
         AND lower(trim(email)) = ${emailLower}
       LIMIT 1
    `.execute(ctx.trx);
    if (dup.length > 0) {
      throw new DomainError('GROUP_SESSION_DUPLICATE_EMAIL', 409, 'Email này đã có trong danh sách đăng ký của buổi học');
    }

    const confirmedCount = await countConfirmedSeats(ctx, session.id, ctx.now);
    let status: 'confirmed' | 'waitlisted' = 'confirmed';
    let waitlistPosition: number | null = null;
    if (confirmedCount >= session.max_attendees) {
      if (!session.waitlist_enabled || input.allowWaitlist === false) {
        throw new DomainError('GROUP_SESSION_FULL', 409, 'Buổi học đã đủ số lượng người tham dự tối đa');
      }
      status = 'waitlisted';
      const { rows: posRows } = await sql<{ next_pos: number }>`
        SELECT (COALESCE(max(waitlist_position), 0) + 1)::int AS next_pos
          FROM ludy_crm.group_session_registration
         WHERE org_id = ${ctx.orgId}::uuid
           AND session_id = ${session.id}::uuid
           AND status = 'waitlisted'
      `.execute(ctx.trx);
      waitlistPosition = Number(posRows[0]?.next_pos ?? 1);
    }

    const inserted = await ctx.trx
      .insertInto('ludy_crm.group_session_registration')
      .values({
        org_id: ctx.orgId,
        session_id: session.id,
        party_id: partyId,
        visitor_name: input.visitorName.trim(),
        email: emailTrimmed,
        phone: input.phone?.trim() || null,
        note: input.note?.trim() || null,
        status,
        source: 'staff',
        waitlist_position: waitlistPosition,
        deposit_status: 'none',
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'session_id',
        'party_id',
        'visitor_name',
        'email',
        'phone',
        'note',
        'status',
        'source',
        'waitlist_position',
        'service_pack_id',
        'credit_ledger_id',
        'deposit_status',
        'deposit_amount',
        'deposit_currency',
        'deposit_payment_code',
        'deposit_paid_at',
        'checked_in_at',
        'promoted_at',
        'waitlist_offered_at',
        'cancelled_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      groupSessionId: session.id,
      registrationId: inserted.id,
      status,
      source: 'staff',
    });

    const eligibleMap = partyId
      ? await loadEligiblePacksByParty(ctx, [partyId], session.event_type_id, ctx.now.getTime())
      : new Map<string, GroupSessionEligiblePackOption[]>();
    return toRegistrationView(inserted as RegistrationRow, partyId ? (eligibleMap.get(partyId) ?? []) : []);
  },
});

export const groupSessionCancelRegistration = defineCommand({
  name: 'crm.group_session.cancel_registration',
  input: zGroupSessionCancelRegistrationInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session_registration', id: input.registrationId }),
  handler: async (ctx, input): Promise<GroupSessionRegistrationView> => {
    const userId = requireUserActor(ctx.actor);
    const regRef = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .executeTakeFirst();
    if (!regRef) {
      throw new DomainError('GROUP_SESSION_REGISTRATION_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký buổi học này');
    }

    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'event_type_id', 'host_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', regRef.session_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    assertSessionHostAccess(ctx, userId, session.host_user_id);

    const lockedReg = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select([
        'id',
        'session_id',
        'party_id',
        'visitor_name',
        'email',
        'phone',
        'note',
        'status',
        'source',
        'waitlist_position',
        'service_pack_id',
        'credit_ledger_id',
        'deposit_status',
        'deposit_amount',
        'deposit_currency',
        'deposit_payment_code',
        'deposit_paid_at',
        'checked_in_at',
        'promoted_at',
        'waitlist_offered_at',
        'cancelled_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (lockedReg.status === 'cancelled') {
      const eligibleMap = lockedReg.party_id
        ? await loadEligiblePacksByParty(ctx, [lockedReg.party_id], session.event_type_id, ctx.now.getTime())
        : new Map<string, GroupSessionEligiblePackOption[]>();
      return toRegistrationView(lockedReg as RegistrationRow, lockedReg.party_id ? (eligibleMap.get(lockedReg.party_id) ?? []) : []);
    }
    if (lockedReg.status === 'checked_in' || lockedReg.status === 'no_show') {
      throw new DomainError(
        'GROUP_SESSION_CANCEL_NOT_ALLOWED',
        409,
        'Không thể hủy lượt đăng ký đã điểm danh hoặc vắng mặt; hãy hoàn tác trạng thái điểm danh trước',
      );
    }

    const reg = await ctx.trx
      .updateTable('ludy_crm.group_session_registration')
      .set({
        status: 'cancelled',
        waitlist_position: null,
        cancelled_at: ctx.now,
        cancelled_by: userId,
        cancel_reason: 'staff',
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .returning([
        'id',
        'session_id',
        'party_id',
        'visitor_name',
        'email',
        'phone',
        'note',
        'status',
        'source',
        'waitlist_position',
        'service_pack_id',
        'credit_ledger_id',
        'deposit_status',
        'deposit_amount',
        'deposit_currency',
        'deposit_payment_code',
        'deposit_paid_at',
        'checked_in_at',
        'promoted_at',
        'waitlist_offered_at',
        'cancelled_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({ groupSessionId: session.id, registrationId: reg.id, status: 'cancelled' });
    const eligibleMap = reg.party_id
      ? await loadEligiblePacksByParty(ctx, [reg.party_id], session.event_type_id, ctx.now.getTime())
      : new Map<string, GroupSessionEligiblePackOption[]>();
    return toRegistrationView(reg as RegistrationRow, reg.party_id ? (eligibleMap.get(reg.party_id) ?? []) : []);
  },
});

export const groupSessionCheckIn = defineCommand({
  name: 'crm.group_session.check_in',
  input: zGroupSessionCheckInInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session_registration', id: input.registrationId }),
  handler: async (ctx, input): Promise<GroupSessionRegistrationView> => {
    const userId = requireUserActor(ctx.actor);
    const regRef = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .executeTakeFirst();
    if (!regRef) {
      throw new DomainError('GROUP_SESSION_REGISTRATION_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký buổi học này');
    }

    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'event_type_id', 'host_user_id', 'max_attendees', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', regRef.session_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status === 'cancelled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Không thể điểm danh cho buổi học đã hủy');
    }

    const lockedReg = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (lockedReg.status === 'cancelled' || lockedReg.status === 'waitlisted') {
      throw new DomainError(
        'GROUP_SESSION_CHECK_IN_INVALID',
        409,
        'Chỉ có thể điểm danh cho người tham dự đã được xác nhận chỗ',
      );
    }

    const holdExpired =
      lockedReg.status === 'confirmed' &&
      lockedReg.deposit_status === 'pending' &&
      lockedReg.deposit_expires_at !== null &&
      new Date(lockedReg.deposit_expires_at).getTime() <= ctx.now.getTime();
    if (holdExpired && (input.status === 'checked_in' || input.status === 'no_show')) {
      const confirmedCount = await countConfirmedSeats(ctx, session.id, ctx.now);
      if (confirmedCount >= session.max_attendees) {
        throw new DomainError(
          'GROUP_SESSION_DEPOSIT_HOLD_EXPIRED',
          409,
          'Giữ chỗ đặt cọc đã hết hạn và buổi học hiện đã đủ người',
        );
      }
    }

    let nextServicePackId = lockedReg.service_pack_id;
    let nextCreditLedgerId = lockedReg.credit_ledger_id;
    let creditUndoSkippedReason: string | null = null;

    if (
      (input.undoServicePackCredit === true || input.status === 'confirmed') &&
      lockedReg.service_pack_id &&
      lockedReg.credit_ledger_id
    ) {
      try {
        await undoPackInTrx(ctx, {
          packId: lockedReg.service_pack_id,
          ledgerEntryId: lockedReg.credit_ledger_id,
          actorUserId: userId,
        });
      } catch (error) {
        if (
          error instanceof DomainError &&
          (error.code === 'SERVICE_PACK_ALREADY_UNDONE' || error.code === 'SERVICE_PACK_CANCELLED')
        ) {
          creditUndoSkippedReason = error.code;
        } else {
          throw error;
        }
      }
      nextServicePackId = null;
      nextCreditLedgerId = null;
    }

    let nextPartyId = lockedReg.party_id;
    if (input.partyId) {
      const { rows: pRows } = await sql<{ canonical_id: string; erased_at: Date | string | null }>`
        SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id, p2.erased_at
          FROM ludy_kernel.party p
          JOIN ludy_kernel.party p2 ON p2.org_id = p.org_id AND p2.id = COALESCE(p.duplicate_of, p.id)
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = ${input.partyId}::uuid
         LIMIT 1
      `.execute(ctx.trx);
      if (!pRows[0] || pRows[0].erased_at !== null) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ khách hàng này');
      }
      const targetCanonicalId = pRows[0].canonical_id;
      if (nextCreditLedgerId !== null) {
        let currentCanonicalId: string | null = null;
        if (lockedReg.party_id) {
          const { rows: curRows } = await sql<{ canonical_id: string }>`
            SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND p.id = ${lockedReg.party_id}::uuid
             LIMIT 1
          `.execute(ctx.trx);
          currentCanonicalId = curRows[0]?.canonical_id ?? lockedReg.party_id;
        }
        if (currentCanonicalId !== targetCanonicalId) {
          throw new DomainError(
            'SERVICE_PACK_PARTY_MISMATCH',
            409,
            'Không thể đổi liên kết khách hàng khi lượt tham dự đang gắn buổi từ gói dịch vụ',
          );
        }
      }
      nextPartyId = targetCanonicalId;
    }

    if (input.status === 'checked_in' && input.redeemServicePackId) {
      if (nextCreditLedgerId !== null) {
        throw new DomainError('SERVICE_PACK_BOOKING_ALREADY_REDEEMED', 409, 'Lượt tham dự này đã được trừ buổi từ gói dịch vụ');
      }
      if (!nextPartyId) {
        throw new DomainError('SERVICE_PACK_PARTY_MISMATCH', 422, 'Lượt đăng ký chưa liên kết khách hàng nên không thể trừ buổi gói dịch vụ');
      }
      const pack = await ctx.trx
        .selectFrom('ludy_crm.customer_service_pack')
        .select(['id', 'party_id', 'eligible_event_type_ids'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.redeemServicePackId)
        .executeTakeFirst();
      if (!pack) {
        throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
      }
      const { rows: matchRows } = await sql<{ same_party: boolean }>`
        SELECT (COALESCE(rp.duplicate_of, rp.id) = COALESCE(pp.duplicate_of, pp.id)) AS same_party
          FROM ludy_kernel.party rp
          JOIN ludy_kernel.party pp
            ON pp.org_id = rp.org_id
           AND pp.id = ${pack.party_id}::uuid
         WHERE rp.org_id = ${ctx.orgId}::uuid
           AND rp.id = ${nextPartyId}::uuid
           AND rp.erased_at IS NULL
         LIMIT 1
      `.execute(ctx.trx);
      if (matchRows[0]?.same_party !== true) {
        throw new DomainError('SERVICE_PACK_PARTY_MISMATCH', 422, 'Gói buổi đã chọn không thuộc về khách hàng này');
      }
      if (pack.eligible_event_type_ids.length > 0 && !pack.eligible_event_type_ids.includes(session.event_type_id)) {
        throw new DomainError('SERVICE_PACK_BOOKING_INELIGIBLE', 422, 'Loại buổi học này không thuộc phạm vi áp dụng của gói dịch vụ');
      }
      const redeemed = await redeemPackInTrx(ctx, {
        packId: pack.id,
        count: 1,
        bookingId: null,
        bookingEventTypeId: session.event_type_id,
        reasonCode: 'staff_checkin',
        actorUserId: userId,
      });
      nextServicePackId = pack.id;
      nextCreditLedgerId = redeemed.entry.id;
    }

    const clearPendingHoldExpiry =
      (input.status === 'checked_in' || input.status === 'no_show') &&
      lockedReg.deposit_status === 'pending' &&
      lockedReg.deposit_expires_at !== null;

    const updated = await ctx.trx
      .updateTable('ludy_crm.group_session_registration')
      .set({
        status: input.status,
        party_id: nextPartyId,
        checked_in_at: input.status === 'checked_in' ? (lockedReg.checked_in_at ?? ctx.now) : null,
        checked_in_by: input.status === 'checked_in' ? userId : null,
        ...(clearPendingHoldExpiry ? { deposit_expires_at: null } : {}),
        service_pack_id: nextServicePackId,
        credit_ledger_id: nextCreditLedgerId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lockedReg.id)
      .returning([
        'id',
        'session_id',
        'party_id',
        'visitor_name',
        'email',
        'phone',
        'note',
        'status',
        'source',
        'waitlist_position',
        'service_pack_id',
        'credit_ledger_id',
        'deposit_status',
        'deposit_amount',
        'deposit_currency',
        'deposit_payment_code',
        'deposit_paid_at',
        'checked_in_at',
        'promoted_at',
        'waitlist_offered_at',
        'cancelled_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      groupSessionId: session.id,
      registrationId: updated.id,
      status: input.status,
      servicePackRedeemed: nextCreditLedgerId !== null,
      ...(creditUndoSkippedReason ? { creditUndoSkippedReason } : {}),
    });
    const eligibleMap = updated.party_id
      ? await loadEligiblePacksByParty(ctx, [updated.party_id], session.event_type_id, ctx.now.getTime())
      : new Map<string, GroupSessionEligiblePackOption[]>();
    return toRegistrationView(updated as RegistrationRow, updated.party_id ? (eligibleMap.get(updated.party_id) ?? []) : []);
  },
});

export const groupSessionPromoteWaitlist = defineCommand({
  name: 'crm.group_session.promote_waitlist',
  input: zGroupSessionPromoteWaitlistInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session_registration', id: input.registrationId }),
  handler: async (ctx, input): Promise<GroupSessionRegistrationView> => {
    const userId = requireUserActor(ctx.actor);
    const regRef = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .executeTakeFirst();
    if (!regRef) {
      throw new DomainError('GROUP_SESSION_REGISTRATION_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký buổi học này');
    }

    // Strict lock order: lock group_session FOR UPDATE first so concurrent promotions/registrations never oversell.
    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'event_type_id', 'host_user_id', 'starts_at', 'max_attendees', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', regRef.session_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status !== 'scheduled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Buổi học này không còn ở trạng thái mở lịch');
    }
    if (new Date(session.starts_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('GROUP_SESSION_CLOSED', 409, 'Buổi học này đã bắt đầu nên không thể chuyển từ danh sách chờ');
    }

    await expireOverduePendingDeposits(ctx, session.id);

    const lockedReg = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'status', 'deposit_status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (lockedReg.status !== 'waitlisted') {
      throw new DomainError('GROUP_SESSION_NOT_WAITLISTED', 409, 'Lượt đăng ký này không nằm trong danh sách chờ');
    }

    const confirmedCount = await countConfirmedSeats(ctx, session.id, ctx.now);
    if (confirmedCount >= session.max_attendees) {
      throw new DomainError('GROUP_SESSION_FULL', 409, 'Buổi học hiện không còn chỗ trống để chuyển từ danh sách chờ');
    }

    const eventType = await ctx.trx
      .selectFrom('ludy_crm.event_type')
      .select(['deposit_required', 'deposit_amount', 'deposit_currency', 'deposit_hold_minutes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', session.event_type_id)
      .executeTakeFirst();

    let depositPatch: {
      deposit_status?: GroupSessionDepositStatus;
      deposit_amount?: string | null;
      deposit_currency?: string | null;
      deposit_payment_code?: string | null;
      deposit_expires_at?: Date | null;
    } = {};
    if (
      lockedReg.deposit_status === 'none' &&
      eventType?.deposit_required === true &&
      eventType.deposit_amount !== null &&
      money(eventType.deposit_amount).greaterThan(0)
    ) {
      const paymentCode = await generateDepositPaymentCode(ctx);
      // Staff promotion sends no automated payment-deadline email yet, so keep deposit_expires_at null
      // instead of starting a silent countdown that would cancel the guest unexpectedly.
      depositPatch = {
        deposit_status: 'pending',
        deposit_amount: eventType.deposit_amount,
        deposit_currency: eventType.deposit_currency ?? 'VND',
        deposit_payment_code: paymentCode,
        deposit_expires_at: null,
      };
    }

    const updated = await ctx.trx
      .updateTable('ludy_crm.group_session_registration')
      .set({
        status: 'confirmed',
        waitlist_position: null,
        promoted_at: ctx.now,
        promoted_by: userId,
        ...depositPatch,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lockedReg.id)
      .returning([
        'id',
        'session_id',
        'party_id',
        'visitor_name',
        'email',
        'phone',
        'note',
        'status',
        'source',
        'waitlist_position',
        'service_pack_id',
        'credit_ledger_id',
        'deposit_status',
        'deposit_amount',
        'deposit_currency',
        'deposit_payment_code',
        'deposit_paid_at',
        'checked_in_at',
        'promoted_at',
        'waitlist_offered_at',
        'cancelled_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({ groupSessionId: session.id, registrationId: updated.id, promoted: true });
    const eligibleMap = updated.party_id
      ? await loadEligiblePacksByParty(ctx, [updated.party_id], session.event_type_id, ctx.now.getTime())
      : new Map<string, GroupSessionEligiblePackOption[]>();
    return toRegistrationView(updated as RegistrationRow, updated.party_id ? (eligibleMap.get(updated.party_id) ?? []) : []);
  },
});

export const groupSessionMarkDepositPaid = defineCommand({
  name: 'crm.group_session.mark_deposit_paid',
  input: zGroupSessionMarkDepositPaidInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session_registration', id: input.registrationId }),
  handler: async (ctx, input): Promise<GroupSessionRegistrationView> => {
    const userId = requireUserActor(ctx.actor);
    const regRef = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .executeTakeFirst();
    if (!regRef) {
      throw new DomainError('GROUP_SESSION_REGISTRATION_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký buổi học này');
    }
    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'event_type_id', 'host_user_id', 'max_attendees', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', regRef.session_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status !== 'scheduled' && !(session.status === 'cancelled' && input.waive !== true)) {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Buổi học này không còn ở trạng thái mở lịch');
    }

    const lockedReg = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select([
        'id',
        'email',
        'status',
        'deposit_status',
        'deposit_amount',
        'deposit_payment_code',
        'deposit_expires_at',
        'cancelled_at',
        'cancelled_by',
        'cancel_reason',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (
      lockedReg.status === 'waitlisted' ||
      lockedReg.deposit_status === 'none' ||
      lockedReg.deposit_amount === null ||
      lockedReg.deposit_payment_code === null
    ) {
      throw new DomainError('GROUP_SESSION_DEPOSIT_NOT_REQUIRED', 409, 'Lượt đăng ký này không có yêu cầu đặt cọc');
    }
    if (lockedReg.deposit_status !== 'pending') {
      throw new DomainError('GROUP_SESSION_DEPOSIT_ALREADY_SETTLED', 409, 'Khoản đặt cọc này đã được xác nhận hoặc miễn trước đó');
    }

    const holdExpired =
      session.status === 'scheduled' &&
      lockedReg.status === 'confirmed' &&
      lockedReg.deposit_expires_at !== null &&
      new Date(lockedReg.deposit_expires_at).getTime() <= ctx.now.getTime();
    // Only restore a seat for an automatic hold-expiry cancellation on a scheduled session; deliberate guest/staff
    // cancellations and cancelled sessions record the transfer without re-confirming the guest so refunds are tracked.
    const wasExpiredHoldCancel =
      session.status === 'scheduled' &&
      lockedReg.status === 'cancelled' &&
      lockedReg.cancel_reason === 'hold_expired';
    let restoreSeat = wasExpiredHoldCancel || holdExpired;
    let recordExpiredWithoutSeat = false;
    if (restoreSeat) {
      const confirmedCount = await countConfirmedSeats(ctx, session.id, ctx.now);
      let hasActiveDuplicateEmail = false;
      if (lockedReg.email) {
        const emailLower = lockedReg.email.trim().toLowerCase();
        const { rows: dupRows } = await sql<{ id: string }>`
          SELECT id
            FROM ludy_crm.group_session_registration
           WHERE org_id = ${ctx.orgId}::uuid
             AND session_id = ${session.id}::uuid
             AND id <> ${lockedReg.id}::uuid
             AND status IN ('confirmed', 'waitlisted', 'checked_in', 'no_show')
             AND email IS NOT NULL
             AND lower(trim(email)) = ${emailLower}
           LIMIT 1
        `.execute(ctx.trx);
        hasActiveDuplicateEmail = dupRows.length > 0;
      }
      if (confirmedCount >= session.max_attendees || hasActiveDuplicateEmail) {
        if (input.waive === true) {
          throw hasActiveDuplicateEmail
            ? new DomainError('GROUP_SESSION_DUPLICATE_EMAIL', 409, 'Email này đã có lượt đăng ký hoạt động khác trong buổi học')
            : new DomainError(
                'GROUP_SESSION_DEPOSIT_HOLD_EXPIRED',
                409,
                'Giữ chỗ đặt cọc đã hết hạn hoặc bị hủy và buổi học hiện đã đủ người; cần hoàn tiền cho khách hàng',
              );
        }
        // Record late bank transfer as paid on the cancelled expired-hold row without overselling or colliding with a newer registration.
        restoreSeat = false;
        recordExpiredWithoutSeat = true;
      }
    }

    const nextStatus = input.waive === true ? 'waived' : 'paid';
    let updated;
    try {
      updated = await ctx.trx
        .updateTable('ludy_crm.group_session_registration')
        .set({
          ...(restoreSeat
            ? { status: 'confirmed', cancelled_at: null, cancelled_by: null, cancel_reason: null }
            : recordExpiredWithoutSeat
              ? { status: 'cancelled', cancelled_at: lockedReg.cancelled_at ?? ctx.now, cancel_reason: 'hold_expired' }
              : {}),
          deposit_status: nextStatus,
          deposit_paid_at: nextStatus === 'paid' ? ctx.now : null,
          deposit_expires_at: null,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.registrationId)
        .returning([
          'id',
          'session_id',
          'party_id',
          'visitor_name',
          'email',
          'phone',
          'note',
          'status',
          'source',
          'waitlist_position',
          'service_pack_id',
          'credit_ledger_id',
          'deposit_status',
          'deposit_amount',
          'deposit_currency',
          'deposit_payment_code',
          'deposit_paid_at',
          'checked_in_at',
          'promoted_at',
          'waitlist_offered_at',
          'cancelled_at',
          'created_at',
        ])
        .executeTakeFirstOrThrow();
    } catch (error) {
      if ((error as { code?: string } | null)?.code === '23505') {
        throw new DomainError('GROUP_SESSION_DUPLICATE_EMAIL', 409, 'Email này đã có lượt đăng ký hoạt động khác trong buổi học');
      }
      throw error;
    }

    ctx.audit({ groupSessionId: session.id, registrationId: updated.id, depositStatus: nextStatus });
    const eligibleMap = updated.party_id
      ? await loadEligiblePacksByParty(ctx, [updated.party_id], session.event_type_id, ctx.now.getTime())
      : new Map<string, GroupSessionEligiblePackOption[]>();
    return toRegistrationView(updated as RegistrationRow, updated.party_id ? (eligibleMap.get(updated.party_id) ?? []) : []);
  },
});

export const groupSessionSendWaitlistOffer = defineCommand({
  name: 'crm.group_session.send_waitlist_offer',
  input: zGroupSessionSendWaitlistOfferInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.group_session_registration', id: input.registrationId }),
  handler: async (ctx, input): Promise<GroupSessionSendWaitlistOfferResult> => {
    const userId = requireUserActor(ctx.actor);
    const regRef = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .executeTakeFirst();
    if (!regRef) {
      throw new DomainError('GROUP_SESSION_REGISTRATION_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký buổi học này');
    }

    const session = await ctx.trx
      .selectFrom('ludy_crm.group_session')
      .select(['id', 'title', 'starts_at', 'location_text', 'host_user_id', 'max_attendees', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', regRef.session_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    assertSessionHostAccess(ctx, userId, session.host_user_id);
    if (session.status !== 'scheduled') {
      throw new DomainError('GROUP_SESSION_NOT_SCHEDULED', 409, 'Buổi học này không còn ở trạng thái mở lịch');
    }
    if (new Date(session.starts_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('GROUP_SESSION_CLOSED', 409, 'Buổi học này đã bắt đầu nên không thể gửi thông báo chỗ trống');
    }

    const reg = await ctx.trx
      .selectFrom('ludy_crm.group_session_registration')
      .select(['id', 'session_id', 'party_id', 'email', 'status', 'waitlist_offered_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.registrationId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (reg.status !== 'waitlisted') {
      throw new DomainError('GROUP_SESSION_NOT_WAITLISTED', 409, 'Lượt đăng ký này không nằm trong danh sách chờ');
    }
    const offerWindowStart = new Date(ctx.now.getTime() - 24 * 3_600_000);
    if (reg.waitlist_offered_at !== null && new Date(reg.waitlist_offered_at).getTime() > offerWindowStart.getTime()) {
      throw new DomainError(
        'GROUP_SESSION_WAITLIST_ALREADY_OFFERED',
        409,
        'Người tham dự này đã nhận lời mời giữ chỗ trong 24 giờ gần đây',
      );
    }

    const confirmedCount = await countConfirmedSeats(ctx, session.id, ctx.now);
    const { rows: offerRows } = await sql<{ cnt: number }>`
      SELECT count(*)::int AS cnt
        FROM ludy_crm.group_session_registration
       WHERE org_id = ${ctx.orgId}::uuid
         AND session_id = ${session.id}::uuid
         AND status = 'waitlisted'
         AND waitlist_offered_at IS NOT NULL
         AND waitlist_offered_at > ${offerWindowStart}
    `.execute(ctx.trx);
    const activeOffers = Number(offerRows[0]?.cnt ?? 0);
    const remainingSeats = Math.max(0, session.max_attendees - confirmedCount);
    if (remainingSeats - activeOffers <= 0) {
      throw new DomainError('GROUP_SESSION_FULL', 409, 'Buổi học hiện chưa có chỗ trống chưa gửi lời mời');
    }

    if (reg.party_id) {
      const { rows: pRows } = await sql<{ erased_at: Date | string | null }>`
        SELECT pt.erased_at
          FROM ludy_kernel.party pt0
          JOIN ludy_kernel.party pt
            ON pt.org_id = pt0.org_id
           AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
         WHERE pt0.org_id = ${ctx.orgId}::uuid
           AND pt0.id = ${reg.party_id}::uuid
         LIMIT 1
      `.execute(ctx.trx);
      if (pRows[0]?.erased_at !== null && pRows[0]?.erased_at !== undefined) {
        throw new DomainError('PARTY_ERASED', 422, 'Liên hệ khách hàng này đã bị xóa theo yêu cầu dữ liệu cá nhân');
      }
    }

    const email = reg.email?.trim() ?? null;
    if (!email || email.length < 3 || email.length > 254 || !z.email().safeParse(email).success) {
      throw new DomainError('GROUP_SESSION_EMAIL_REQUIRED', 422, 'Người tham dự chưa có email hợp lệ để gửi thông báo chỗ trống');
    }

    const emailHash = await mailAddressHash(ctx, email);
    if (
      (await isSuppressed(ctx, emailHash, 'transactional', ctx.now)) ||
      (await isSuppressed(ctx, emailHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, email, reg.party_id ?? undefined))
    ) {
      throw new DomainError(
        'GROUP_SESSION_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đã từ chối nhận thư hoặc đang bị chặn nên không thể gửi thông báo',
      );
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const locale: 'vi' | 'en' = input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi');
    const orgName = tenant.name.trim() || 'Shop';

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: GROUP_SESSION_WAITLIST_OFFER_MAIL_SOURCE,
      sourceId: reg.id,
      templateKey: GROUP_SESSION_WAITLIST_OFFER_MAIL_TEMPLATE,
      to: email,
      subject: input.subject.trim().slice(0, 200),
      payload: {
        sessionId: session.id,
        registrationId: reg.id,
        sessionTitle: session.title,
        startsAt: iso(session.starts_at),
        remainingSeats,
        maxAttendees: session.max_attendees,
        orgName,
        body: input.body.trim().slice(0, 4000),
        locale,
      },
      status: 'queued',
    });
    if (mail.status === 'suppressed') {
      throw new DomainError(
        'GROUP_SESSION_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đang bị chặn nên không thể gửi thông báo',
      );
    }

    await ctx.trx
      .updateTable('ludy_crm.group_session_registration')
      .set({
        waitlist_offered_at: ctx.now,
        waitlist_offered_by: userId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', reg.id)
      .execute();

    ctx.audit({
      groupSessionId: session.id,
      registrationId: reg.id,
      mailMessageId: mail.id,
    });
    return zGroupSessionSendWaitlistOfferResult.parse({
      registrationId: reg.id,
      sessionId: session.id,
      mailMessageId: mail.id,
      offeredAt: ctx.now.toISOString(),
    });
  },
});

export const groupSessionCommands = [
  groupSessionCreate,
  groupSessionUpdate,
  groupSessionCancel,
  groupSessionRegisterStaff,
  groupSessionCancelRegistration,
  groupSessionCheckIn,
  groupSessionPromoteWaitlist,
  groupSessionMarkDepositPaid,
  groupSessionSendWaitlistOffer,
];

export const groupSessionQueries = [
  groupSessionList,
  groupSessionGet,
  groupSessionWaitlistOfferDraftSource,
  groupSessionPromoDraftSource,
  crmMcpGroupSessions,
  crmWakeGroupSessions,
  groupSessionWaitlistCandidatesEligible,
];
