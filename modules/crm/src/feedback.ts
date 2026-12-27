// SPDX-License-Identifier: AGPL-3.0-only
// Post-Order and Post-Booking CSAT Collector & Verified Testimonials Moderation (#12508, Wave G4).
// - Staff issue signed capability links `/-/feedback#<token>` (43-char 256-bit base64url, SHA-256 hashed only).
// - Strict single-submission idempotency per order/booking.
// - Owner/admin moderation gate: ONLY 4-5 star rows with public_consent = true AND moderation_status = 'approved'
//   AND erased_at IS NULL may ever render publicly.
// - Low ratings (1-3 stars) surface in CRM Recovery Queue with Dy grounded R2 recovery reply draft support.
// - Zero cross-module SQL: queries ONLY ludy_crm and ludy_kernel tables.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  FEEDBACK_DEFAULT_DISPLAY_NAME,
  FEEDBACK_LINK_DEFAULT_DAYS,
  FEEDBACK_LINK_MAX_DAYS,
  FEEDBACK_PAGE_PATH,
  zApprovedTestimonialsListInput,
  zFeedbackLinkCreateInput,
  zFeedbackLinkRevokeInput,
  zFeedbackListInput,
  zFeedbackModerateInput,
  zFeedbackRecoveryResolveInput,
  zId,
  zMcpFeedbackListInput,
  zMcpFeedbackListResult,
  type ApprovedTestimonialOption,
  type ApprovedTestimonialsListResult,
  type FeedbackItem,
  type FeedbackLinkCreated,
  type FeedbackLinkRevoked,
  type FeedbackListResult,
  type FeedbackModerationStatus,
  type FeedbackRecoveryStatus,
  type FeedbackSourceKind,
  type FeedbackSummary,
  type LocalizationPack,
  type McpFeedbackListResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

export const newFeedbackToken = (): string => randomBytes(32).toString('base64url');
export const feedbackTokenHash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

function requireHumanUser(ctx: CommandContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp ||
    ctx.actor.extension ||
    ctx.actor.bot ||
    ctx.agent ||
    ctx.memberVy ||
    ctx.memberBriefing
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên ứng dụng mới thực hiện được thao tác này');
  }
  return ctx.actor.userId;
}

interface CanonicalPartyRow {
  id: string;
  erased_at: Date | null;
}

async function resolveCanonicalParty(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyId: string,
  lock = false,
): Promise<CanonicalPartyRow | null> {
  const { rows } = await sql<CanonicalPartyRow>`
    WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
      SELECT p.id, p.duplicate_of, 1
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${partyId}::uuid
      UNION ALL
      SELECT p.id, p.duplicate_of, pc.depth + 1
      FROM party_chain pc
      JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = pc.duplicate_of
      WHERE pc.depth < 10
    ),
    canonical AS (
      SELECT id FROM party_chain WHERE duplicate_of IS NULL ORDER BY depth DESC LIMIT 1
    )
    SELECT p.id, p.erased_at
    FROM ludy_kernel.party p
    JOIN canonical c ON c.id = p.id
    WHERE p.org_id = ${ctx.orgId}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}
    LIMIT 1`.execute(ctx.trx);
  return rows[0] ?? null;
}

interface RawFeedbackRow {
  id: string;
  party_id: string;
  party_name: string | null;
  source_kind: string;
  sales_order_id: string | null;
  booking_id: string | null;
  source_label: string | null;
  submitted_at: Date | string | null;
  rating: number | null;
  comment: string | null;
  display_name: string | null;
  public_consent: boolean;
  moderation_status: string;
  moderated_at: Date | string | null;
  recovery_status: string;
  recovery_note: string | null;
  recovery_resolved_at: Date | string | null;
  revoked_at: Date | string | null;
  expires_at: Date | string | null;
  erased_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapFeedbackRow(r: RawFeedbackRow): FeedbackItem {
  return {
    id: r.id,
    partyId: r.party_id,
    partyName: r.party_name,
    sourceKind: r.source_kind as FeedbackSourceKind,
    salesOrderId: r.sales_order_id,
    bookingId: r.booking_id,
    sourceLabel: r.source_label,
    submittedAt: isoOrNull(r.submitted_at),
    rating: r.rating === null ? null : Number(r.rating),
    comment: r.comment,
    displayName: r.display_name,
    publicConsent: r.public_consent,
    moderationStatus: r.moderation_status as FeedbackModerationStatus,
    moderatedAt: isoOrNull(r.moderated_at),
    recoveryStatus: r.recovery_status as FeedbackRecoveryStatus,
    recoveryNote: r.recovery_note,
    recoveryResolvedAt: isoOrNull(r.recovery_resolved_at),
    revokedAt: isoOrNull(r.revoked_at),
    expiresAt: isoOrNull(r.expires_at),
    erasedAt: isoOrNull(r.erased_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

async function loadFeedbackItem(ctx: Pick<QueryContext, 'trx' | 'orgId'>, feedbackId: string): Promise<FeedbackItem | null> {
  const { rows } = await sql<RawFeedbackRow>`
    SELECT cf.id,
           cf.party_id,
           CASE WHEN p.erased_at IS NULL THEN p.name ELSE NULL END AS party_name,
           cf.source_kind,
           cf.sales_order_id,
           cf.booking_id,
           CASE
             WHEN cf.source_kind = 'order' THEN o.number
             ELSE et.title
           END AS source_label,
           cf.submitted_at,
           cf.rating,
           cf.comment,
           cf.display_name,
           cf.public_consent,
           cf.moderation_status,
           cf.moderated_at,
           cf.recovery_status,
           cf.recovery_note,
           cf.recovery_resolved_at,
           cf.revoked_at,
           cf.expires_at,
           cf.erased_at,
           cf.created_at,
           cf.updated_at
    FROM ludy_crm.customer_feedback cf
    LEFT JOIN ludy_kernel.party p ON p.org_id = cf.org_id AND p.id = cf.party_id
    LEFT JOIN ludy_crm.sales_order o ON o.org_id = cf.org_id AND o.id = cf.sales_order_id
    LEFT JOIN ludy_crm.booking b ON b.org_id = cf.org_id AND b.id = cf.booking_id
    LEFT JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
    WHERE cf.org_id = ${ctx.orgId}::uuid
      AND cf.id = ${feedbackId}::uuid
    LIMIT 1`.execute(ctx.trx);
  return rows[0] ? mapFeedbackRow(rows[0]) : null;
}

function bookingFeedbackAccessFilter(ctx: Pick<QueryContext, 'role' | 'actor'>) {
  if (ctx.role === 'owner' || ctx.role === 'admin') {
    return sql<boolean>`true`;
  }
  if (ctx.role !== 'member' || ctx.actor.type !== 'user') {
    return sql<boolean>`cf.source_kind <> 'booking'`;
  }
  const userId = ctx.actor.userId;
  return sql<boolean>`(
    cf.source_kind <> 'booking'
    OR EXISTS (
      SELECT 1
      FROM ludy_crm.booking b_vis
      JOIN ludy_crm.event_type e_vis ON e_vis.org_id = b_vis.org_id AND e_vis.id = b_vis.event_type_id
      LEFT JOIN ludy_kernel.calendar_event ev_vis ON ev_vis.org_id = b_vis.org_id AND ev_vis.id = b_vis.calendar_event_id
      WHERE b_vis.org_id = cf.org_id
        AND b_vis.id = cf.booking_id
        AND (
          e_vis.host_user_id = ${userId}::uuid
          OR ev_vis.user_id = ${userId}::uuid
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.calendar_event h_vis
            WHERE h_vis.org_id = b_vis.org_id
              AND h_vis.id = ANY(b_vis.hold_event_ids)
              AND h_vis.user_id = ${userId}::uuid
          )
        )
    )
  )`;
}

async function canAccessBookingFeedback(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'role' | 'actor'>,
  sourceKind: string,
  bookingId: string | null,
): Promise<boolean> {
  if (sourceKind !== 'booking') return true;
  if (ctx.role === 'owner' || ctx.role === 'admin') return true;
  if (ctx.role !== 'member' || ctx.actor.type !== 'user' || !bookingId) return false;
  const userId = ctx.actor.userId;
  const { rows } = await sql<{ ok: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_crm.booking b
      JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
      LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.id = ${bookingId}::uuid
        AND (
          e.host_user_id = ${userId}::uuid
          OR ev.user_id = ${userId}::uuid
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.calendar_event h
            WHERE h.org_id = b.org_id
              AND h.id = ANY(b.hold_event_ids)
              AND h.user_id = ${userId}::uuid
          )
        )
    ) AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

async function loadFeedbackSummary(ctx: Pick<QueryContext, 'trx' | 'orgId' | 'role' | 'actor'>): Promise<FeedbackSummary> {
  const { rows } = await sql<{
    submitted_count: string;
    avg_rating: string | null;
    low_count: string;
    open_recovery_count: string;
    pending_moderation_count: string;
    approved_count: string;
  }>`
    SELECT
      pg_catalog.count(*) FILTER (WHERE cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL)::text AS submitted_count,
      pg_catalog.round(pg_catalog.avg(cf.rating) FILTER (WHERE cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL), 2)::text AS avg_rating,
      pg_catalog.count(*) FILTER (WHERE cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating <= 3)::text AS low_count,
      pg_catalog.count(*) FILTER (WHERE cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating <= 3 AND cf.recovery_status = 'open')::text AS open_recovery_count,
      pg_catalog.count(*) FILTER (WHERE cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating >= 4 AND cf.public_consent = true AND cf.moderation_status = 'pending')::text AS pending_moderation_count,
      pg_catalog.count(*) FILTER (WHERE cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating >= 4 AND cf.public_consent = true AND cf.moderation_status = 'approved')::text AS approved_count
    FROM ludy_crm.customer_feedback cf
    WHERE cf.org_id = ${ctx.orgId}::uuid
      AND ${bookingFeedbackAccessFilter(ctx)}`.execute(ctx.trx);
  const r = rows[0];
  return {
    submittedCount: Number(r?.submitted_count ?? 0),
    averageRating: r?.avg_rating !== null && r?.avg_rating !== undefined ? Number(r.avg_rating) : null,
    lowCount: Number(r?.low_count ?? 0),
    openRecoveryCount: Number(r?.open_recovery_count ?? 0),
    pendingModerationCount: Number(r?.pending_moderation_count ?? 0),
    approvedTestimonialCount: Number(r?.approved_count ?? 0),
  };
}

// Create (or rotate) a signed post-order / post-booking CSAT capability link (`/-/feedback#<token>`).
// `noIdempotency: true` because raw tokens are returned once and must never be replayed out of idempotency_key.response.
export const feedbackLinkCreate = defineCommand({
  name: 'crm.feedback.link_create',
  input: zFeedbackLinkCreateInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  noIdempotency: true,
  target: (input) => ({
    type: input.sourceKind === 'order' ? 'crm.sales_order' : 'crm.booking',
    id: input.sourceId,
  }),
  handler: async (ctx, input): Promise<FeedbackLinkCreated> => {
    const userId = requireHumanUser(ctx);
    const callerRole = ctx.role;

    let rawPartyId: string | null = null;
    if (input.sourceKind === 'order') {
      const order = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['id', 'party_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceId)
        .executeTakeFirst();
      if (!order) {
        throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
      }
      if (order.status !== 'confirmed') {
        throw new DomainError('FEEDBACK_SOURCE_NOT_ELIGIBLE', 409, 'Chỉ tạo được liên kết khảo sát cho đơn hàng đã xác nhận');
      }
      rawPartyId = order.party_id;
    } else {
      const { rows } = await sql<{ id: string; party_id: string | null; status: string; party_unverified: boolean; host_user_id: string; can_access: boolean }>`
        SELECT b.id,
               b.party_id,
               b.status,
               b.party_unverified,
               e.host_user_id,
               (
                 ${callerRole === 'owner' || callerRole === 'admin'}
                 OR e.host_user_id = ${userId}::uuid
                 OR ev.user_id = ${userId}::uuid
                 OR EXISTS (
                   SELECT 1 FROM ludy_kernel.calendar_event h
                   WHERE h.org_id = b.org_id
                     AND h.id = ANY(b.hold_event_ids)
                     AND h.user_id = ${userId}::uuid
                 )
               ) AS can_access
        FROM ludy_crm.booking b
        JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
        LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND b.id = ${input.sourceId}::uuid
        LIMIT 1`.execute(ctx.trx);
      const booking = rows[0];
      if (!booking || !booking.can_access) {
        throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');
      }
      if (booking.status !== 'confirmed' || booking.party_unverified || !booking.party_id) {
        throw new DomainError('FEEDBACK_SOURCE_NOT_ELIGIBLE', 409, 'Chỉ tạo được liên kết khảo sát cho lịch hẹn đã xác nhận và đã gắn liên hệ');
      }
      rawPartyId = booking.party_id;
    }

    if (!rawPartyId) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Nguồn này chưa gắn liên hệ khách hàng');
    }

    // Lock canonical party first (consistent lock order with public submit RPCs).
    const canonical = await resolveCanonicalParty(ctx, rawPartyId, true);
    if (!canonical) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }
    if (canonical.erased_at !== null) {
      throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã xóa dữ liệu cá nhân nên không thể tạo liên kết khảo sát');
    }

    // Serialize link creation/submission per (org, sourceKind, sourceId).
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`crm.feedback:${ctx.orgId}:${input.sourceKind}:${input.sourceId}`}, 0)
    )`.execute(ctx.trx);

    const existingSubmitted = await ctx.trx
      .selectFrom('ludy_crm.customer_feedback')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where(input.sourceKind === 'order' ? 'sales_order_id' : 'booking_id', '=', input.sourceId)
      .where('submitted_at', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    if (existingSubmitted) {
      throw new DomainError('FEEDBACK_ALREADY_SUBMITTED', 409, 'Khách hàng đã gửi đánh giá cho giao dịch này rồi');
    }

    // Revoke any existing active unsubmitted link for this source so the partial unique index stays clean.
    const revoked = await ctx.trx
      .updateTable('ludy_crm.customer_feedback')
      .set({
        revoked_at: ctx.now,
        revoked_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where(input.sourceKind === 'order' ? 'sales_order_id' : 'booking_id', '=', input.sourceId)
      .where('submitted_at', 'is', null)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();

    let expiresAt: Date | null = null;
    if (input.expiresInDays !== null) {
      const days = input.expiresInDays ?? FEEDBACK_LINK_DEFAULT_DAYS;
      const durationMs = days >= FEEDBACK_LINK_MAX_DAYS ? days * DAY_MS - 60_000 : days * DAY_MS;
      expiresAt = new Date(ctx.now.getTime() + durationMs);
    }

    const token = newFeedbackToken();
    const row = await ctx.trx
      .insertInto('ludy_crm.customer_feedback')
      .values({
        org_id: ctx.orgId,
        party_id: canonical.id,
        source_kind: input.sourceKind,
        sales_order_id: input.sourceKind === 'order' ? input.sourceId : null,
        booking_id: input.sourceKind === 'booking' ? input.sourceId : null,
        token_hash: feedbackTokenHash(token),
        expires_at: expiresAt,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      feedbackId: row.id,
      partyId: canonical.id,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      rotatedCount: revoked.length,
      hasExpiry: expiresAt !== null,
    });

    return {
      feedbackId: row.id,
      partyId: canonical.id,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      token,
      path: `${FEEDBACK_PAGE_PATH}#${token}`,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      rotatedCount: revoked.length,
    };
  },
});

export const feedbackLinkRevoke = defineCommand({
  name: 'crm.feedback.link_revoke',
  input: zFeedbackLinkRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.customer_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<FeedbackLinkRevoked> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.customer_feedback')
      .select(['id', 'source_kind', 'booking_id', 'submitted_at', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || !(await canAccessBookingFeedback(ctx, existing.source_kind, existing.booking_id))) {
      throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy liên kết đánh giá này');
    }
    if (existing.submitted_at !== null) {
      throw new DomainError('FEEDBACK_ALREADY_SUBMITTED', 409, 'Đánh giá này đã được khách gửi nên không thể thu hồi liên kết');
    }
    if (existing.revoked_at !== null) {
      return {
        feedbackId: existing.id,
        revokedAt: iso(existing.revoked_at),
        revoked: false,
      };
    }
    await ctx.trx
      .updateTable('ludy_crm.customer_feedback')
      .set({
        revoked_at: ctx.now,
        revoked_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ feedbackId: existing.id, revoked: true });
    return {
      feedbackId: existing.id,
      revokedAt: ctx.now.toISOString(),
      revoked: true,
    };
  },
});

// Owner/admin moderation gate: approves or hides submitted 4-5 star consented testimonials.
export const feedbackModerate = defineCommand({
  name: 'crm.feedback.moderate',
  input: zFeedbackModerateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'crm.customer_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<FeedbackItem> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.customer_feedback')
      .select(['id', 'submitted_at', 'rating', 'public_consent', 'erased_at', 'moderation_status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy đánh giá này');
    }
    if (existing.submitted_at === null) {
      throw new DomainError('FEEDBACK_NOT_SUBMITTED', 409, 'Khách hàng chưa gửi đánh giá cho liên kết này');
    }
    if (existing.erased_at !== null) {
      throw new DomainError('FEEDBACK_ERASED', 409, 'Đánh giá này đã bị xóa dữ liệu theo yêu cầu PDPL');
    }
    if (input.status === 'approved') {
      if ((existing.rating ?? 0) < 4 || existing.public_consent !== true) {
        throw new DomainError(
          'FEEDBACK_PUBLIC_GATE_FAILED',
          422,
          'Chỉ đánh giá 4-5 sao có sự đồng ý hiển thị công khai của khách hàng mới được duyệt xuất bản',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_crm.customer_feedback')
      .set({
        moderation_status: input.status,
        moderated_by: userId,
        moderated_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      feedbackId: existing.id,
      moderationStatus: input.status,
      rating: existing.rating,
      publicConsent: existing.public_consent,
    });

    const updated = await loadFeedbackItem(ctx, existing.id);
    if (!updated) throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy đánh giá này');
    return updated;
  },
});

export const feedbackRecoveryResolve = defineCommand({
  name: 'crm.feedback.recovery_resolve',
  input: zFeedbackRecoveryResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.customer_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<FeedbackItem> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.customer_feedback')
      .select(['id', 'source_kind', 'booking_id', 'submitted_at', 'rating', 'erased_at', 'recovery_status', 'recovery_note'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || !(await canAccessBookingFeedback(ctx, existing.source_kind, existing.booking_id))) {
      throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy đánh giá này');
    }
    if (existing.submitted_at === null || existing.erased_at !== null) {
      throw new DomainError('FEEDBACK_NOT_ELIGIBLE', 409, 'Đánh giá này không ở trạng thái có thể xử lý chăm sóc lại');
    }
    if (existing.rating === null || existing.rating > 3) {
      throw new DomainError('FEEDBACK_RECOVERY_LOW_ONLY', 422, 'Hàng đợi xử lý phản hồi chưa hài lòng chỉ áp dụng cho đánh giá 1-3 sao');
    }

    const nextStatus = input.reopen ? 'open' : 'resolved';
    const nextNote =
      input.recoveryNote !== undefined
        ? input.recoveryNote && input.recoveryNote.trim() !== ''
          ? input.recoveryNote.trim()
          : null
        : existing.recovery_note;

    await ctx.trx
      .updateTable('ludy_crm.customer_feedback')
      .set({
        recovery_status: nextStatus,
        recovery_note: nextNote,
        recovery_resolved_by: input.reopen ? null : userId,
        recovery_resolved_at: input.reopen ? null : ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      feedbackId: existing.id,
      recoveryStatus: nextStatus,
      hasNote: nextNote !== null,
    });

    const updated = await loadFeedbackItem(ctx, existing.id);
    if (!updated) throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy đánh giá này');
    return updated;
  },
});

export const feedbackList = defineQuery({
  name: 'crm.feedback.list',
  input: zFeedbackListInput,
  access: ALL,
  handler: async (ctx, input): Promise<FeedbackListResult> => {
    const viewFilter =
      input.view === 'recovery'
        ? sql`cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating <= 3`
        : input.view === 'moderation'
          ? sql`cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating >= 4 AND cf.public_consent = true AND cf.moderation_status = 'pending'`
          : input.view === 'approved'
            ? sql`cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL AND cf.rating >= 4 AND cf.public_consent = true AND cf.moderation_status = 'approved'`
            : input.view === 'pending_links'
              ? sql`cf.submitted_at IS NULL AND cf.erased_at IS NULL AND cf.revoked_at IS NULL AND (cf.expires_at IS NULL OR cf.expires_at > now())`
              : sql`cf.submitted_at IS NOT NULL AND cf.erased_at IS NULL`;

    const orderBy =
      input.view === 'recovery'
        ? sql`ORDER BY (cf.recovery_status = 'open') DESC, cf.submitted_at DESC, cf.id DESC`
        : input.view === 'pending_links'
          ? sql`ORDER BY cf.created_at DESC, cf.id DESC`
          : sql`ORDER BY COALESCE(cf.submitted_at, cf.created_at) DESC, cf.id DESC`;

    const [{ rows }, summary] = await Promise.all([
      sql<RawFeedbackRow>`
        SELECT cf.id,
               cf.party_id,
               CASE WHEN p.erased_at IS NULL THEN p.name ELSE NULL END AS party_name,
               cf.source_kind,
               cf.sales_order_id,
               cf.booking_id,
               CASE
                 WHEN cf.source_kind = 'order' THEN o.number
                 ELSE et.title
               END AS source_label,
               cf.submitted_at,
               cf.rating,
               cf.comment,
               cf.display_name,
               cf.public_consent,
               cf.moderation_status,
               cf.moderated_at,
               cf.recovery_status,
               cf.recovery_note,
               cf.recovery_resolved_at,
               cf.revoked_at,
               cf.expires_at,
               cf.erased_at,
               cf.created_at,
               cf.updated_at
        FROM ludy_crm.customer_feedback cf
        LEFT JOIN ludy_kernel.party p ON p.org_id = cf.org_id AND p.id = cf.party_id
        LEFT JOIN ludy_crm.sales_order o ON o.org_id = cf.org_id AND o.id = cf.sales_order_id
        LEFT JOIN ludy_crm.booking b ON b.org_id = cf.org_id AND b.id = cf.booking_id
        LEFT JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
        WHERE cf.org_id = ${ctx.orgId}::uuid
          AND ${viewFilter}
          AND ${bookingFeedbackAccessFilter(ctx)}
          ${input.partyId ? sql`AND cf.party_id = ${input.partyId}::uuid` : sql``}
          ${input.sourceKind ? sql`AND cf.source_kind = ${input.sourceKind}` : sql``}
          ${input.sourceId ? sql`AND (cf.sales_order_id = ${input.sourceId}::uuid OR cf.booking_id = ${input.sourceId}::uuid)` : sql``}
        ${orderBy}
        LIMIT ${input.limit + 1}
        OFFSET ${input.offset}`.execute(ctx.trx),
      loadFeedbackSummary(ctx),
    ]);

    const hasMore = rows.length > input.limit;
    const pageRows = hasMore ? rows.slice(0, input.limit) : rows;

    return {
      items: pageRows.map(mapFeedbackRow),
      hasMore,
      summary,
    };
  },
});

export const feedbackSummary = defineQuery({
  name: 'crm.feedback.summary',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<FeedbackSummary> => loadFeedbackSummary(ctx),
});

export const feedbackTestimonialsList = defineQuery({
  name: 'crm.feedback.testimonials_list',
  input: zApprovedTestimonialsListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ApprovedTestimonialsListResult> => {
    const includeIds = input.includeIds ?? [];
    const { rows } = await sql<{
      id: string;
      rating: number;
      comment: string | null;
      display_name: string | null;
      source_kind: string;
      submitted_at: Date | string;
    }>`
      WITH top_rows AS (
        SELECT cf.id, cf.rating, cf.comment, cf.display_name, cf.source_kind, cf.submitted_at, 1 AS grp
        FROM ludy_crm.customer_feedback cf
        WHERE cf.org_id = ${ctx.orgId}::uuid
          AND cf.submitted_at IS NOT NULL
          AND cf.rating >= 4
          AND cf.public_consent = true
          AND cf.moderation_status = 'approved'
          AND cf.erased_at IS NULL
        ORDER BY cf.rating DESC, (cf.comment IS NOT NULL) DESC, cf.submitted_at DESC, cf.id DESC
        LIMIT ${input.limit}
      ),
      pinned_rows AS (
        SELECT cf.id, cf.rating, cf.comment, cf.display_name, cf.source_kind, cf.submitted_at, 0 AS grp
        FROM ludy_crm.customer_feedback cf
        WHERE cf.org_id = ${ctx.orgId}::uuid
          AND cf.id = ANY(${includeIds}::uuid[])
          AND cf.submitted_at IS NOT NULL
          AND cf.rating >= 4
          AND cf.public_consent = true
          AND cf.moderation_status = 'approved'
          AND cf.erased_at IS NULL
      ),
      combined AS (
        SELECT DISTINCT ON (id) id, rating, comment, display_name, source_kind, submitted_at, grp
        FROM (
          SELECT * FROM pinned_rows
          UNION ALL
          SELECT * FROM top_rows
        ) u
        ORDER BY id, grp ASC
      )
      SELECT id,
             rating,
             NULLIF(pg_catalog.btrim(COALESCE(comment, '')), '') AS comment,
             COALESCE(NULLIF(pg_catalog.btrim(COALESCE(display_name, '')), ''), ${FEEDBACK_DEFAULT_DISPLAY_NAME}) AS display_name,
             source_kind,
             submitted_at
      FROM combined
      ORDER BY grp ASC, rating DESC, (comment IS NOT NULL) DESC, submitted_at DESC, id DESC`.execute(ctx.trx);

    const items: ApprovedTestimonialOption[] = rows.map((r) => ({
      id: r.id,
      rating: Number(r.rating),
      comment: r.comment,
      displayName: r.display_name ?? FEEDBACK_DEFAULT_DISPLAY_NAME,
      sourceKind: r.source_kind as FeedbackSourceKind,
      submittedAt: iso(r.submitted_at),
    }));
    return { items };
  },
});

export interface FeedbackRecoveryAiSource {
  feedbackId: string;
  partyId: string;
  customerLabel: string;
  sellerName: string;
  localizationPack: LocalizationPack;
  sourceKind: FeedbackSourceKind;
  sourceLabel: string;
  sourceDate: string | null;
  orderTotal: string | null;
  orderCurrency: string | null;
  rating: number;
  comment: string | null;
  conversationId: string | null;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const feedbackRecoveryAiSource = defineQuery({
  name: 'crm.feedback.recovery_ai_source',
  input: z.strictObject({ feedbackId: zId }),
  access: EDITORS,
  handler: async (ctx, input): Promise<FeedbackRecoveryAiSource> => {
    const { rows } = await sql<{
      id: string;
      party_id: string;
      party_name: string | null;
      source_kind: string;
      source_label: string | null;
      source_date: string | null;
      order_total: string | null;
      order_currency: string | null;
      submitted_at: Date | null;
      rating: number | null;
      comment: string | null;
      erased_at: Date | null;
    }>`
      SELECT cf.id,
             cf.party_id,
             CASE WHEN p.erased_at IS NULL THEN p.name ELSE NULL END AS party_name,
             cf.source_kind,
             CASE WHEN cf.source_kind = 'order' THEN o.number ELSE et.title END AS source_label,
             CASE
               WHEN cf.source_kind = 'order' THEN o.order_date::text
               ELSE (b.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text
             END AS source_date,
             CASE WHEN cf.source_kind = 'order' THEN pg_catalog.trim_scale(o.total)::text ELSE NULL END AS order_total,
             CASE WHEN cf.source_kind = 'order' THEN o.currency ELSE NULL END AS order_currency,
             cf.submitted_at,
             cf.rating,
             cf.comment,
             cf.erased_at
      FROM ludy_crm.customer_feedback cf
      LEFT JOIN ludy_kernel.party p ON p.org_id = cf.org_id AND p.id = cf.party_id
      LEFT JOIN ludy_crm.sales_order o ON o.org_id = cf.org_id AND o.id = cf.sales_order_id
      LEFT JOIN ludy_crm.booking b ON b.org_id = cf.org_id AND b.id = cf.booking_id
      LEFT JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
      WHERE cf.org_id = ${ctx.orgId}::uuid
        AND cf.id = ${input.feedbackId}::uuid
        AND ${bookingFeedbackAccessFilter(ctx)}
      LIMIT 1`.execute(ctx.trx);

    const row = rows[0];
    if (!row) {
      throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy đánh giá này');
    }
    if (row.submitted_at === null || row.erased_at !== null || row.rating === null || row.rating > 3) {
      throw new DomainError('FEEDBACK_RECOVERY_LOW_ONLY', 422, 'Soạn phản hồi chăm sóc lại chỉ áp dụng cho đánh giá 1-3 sao chưa bị xóa');
    }

    const [tenant, conv, aiGateRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', row.party_id)
        .where('kind', 'in', ['direct', 'email'])
        .orderBy('last_message_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent`.execute(ctx.trx),
    ]);

    const gate = aiGateRes.rows[0];
    return {
      feedbackId: row.id,
      partyId: row.party_id,
      customerLabel: (row.party_name ?? '').trim() || 'Quý khách',
      sellerName: (tenant?.name ?? '').trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      sourceKind: row.source_kind as FeedbackSourceKind,
      sourceLabel: row.source_label ?? (row.source_kind === 'order' ? 'đơn hàng' : 'lịch hẹn'),
      sourceDate: row.source_date,
      orderTotal: row.order_total,
      orderCurrency: row.order_currency,
      rating: Number(row.rating),
      comment: row.comment,
      conversationId: conv?.id ?? null,
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

export interface FeedbackSocialQuoteAiSource {
  feedbackId: string;
  sellerName: string;
  localizationPack: LocalizationPack;
  sourceKind: FeedbackSourceKind;
  rating: number;
  comment: string | null;
  displayName: string;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const feedbackSocialQuoteAiSource = defineQuery({
  name: 'crm.feedback.social_quote_ai_source',
  input: z.strictObject({ feedbackId: zId }),
  access: ADMINS,
  handler: async (ctx, input): Promise<FeedbackSocialQuoteAiSource> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.customer_feedback')
      .select(['id', 'source_kind', 'submitted_at', 'rating', 'comment', 'display_name', 'public_consent', 'moderation_status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy đánh giá này');
    }
    if (
      row.submitted_at === null ||
      row.erased_at !== null ||
      (row.rating ?? 0) < 4 ||
      row.public_consent !== true ||
      row.moderation_status !== 'approved'
    ) {
      throw new DomainError(
        'FEEDBACK_PUBLIC_GATE_FAILED',
        422,
        'Chỉ đánh giá 4-5 sao đã được khách đồng ý công khai và chủ doanh nghiệp duyệt mới được dùng soạn bài mạng xã hội',
      );
    }

    const [tenant, aiGateRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'social'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent`.execute(ctx.trx),
    ]);

    const gate = aiGateRes.rows[0];
    return {
      feedbackId: row.id,
      sellerName: (tenant?.name ?? '').trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      sourceKind: row.source_kind as FeedbackSourceKind,
      rating: Number(row.rating),
      comment: row.comment,
      displayName: (row.display_name ?? '').trim() || FEEDBACK_DEFAULT_DISPLAY_NAME,
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

// Zero-PII MCP read (`crm.mcp.feedback_list`, tool `ludy_crm_feedback_list`):
// Company grants of owner/admin ONLY. Returns ids, rating, closed status enums, and Vietnam submittedOn date;
// NEVER returns customer comment, display_name, party name, phone, email, or recovery_note.
export const crmMcpFeedbackList = defineQuery({
  name: 'crm.mcp.feedback_list',
  input: zMcpFeedbackListInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpFeedbackListResult> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const bucketFilter =
      input.bucket === 'recovery_open'
        ? sql`cf.rating <= 3 AND cf.recovery_status = 'open'`
        : input.bucket === 'moderation_pending'
          ? sql`cf.rating >= 4 AND cf.public_consent = true AND cf.moderation_status = 'pending'`
          : input.bucket === 'approved'
            ? sql`cf.rating >= 4 AND cf.public_consent = true AND cf.moderation_status = 'approved'`
            : sql`true`;

    const { rows } = await sql<{
      id: string;
      party_id: string;
      source_kind: string;
      source_id: string;
      rating: number;
      public_consent: boolean;
      moderation_status: string;
      recovery_status: string;
      submitted_on: string;
    }>`
      SELECT cf.id,
             cf.party_id,
             cf.source_kind,
             COALESCE(cf.sales_order_id, cf.booking_id) AS source_id,
             cf.rating,
             cf.public_consent,
             cf.moderation_status,
             cf.recovery_status,
             (cf.submitted_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS submitted_on
      FROM ludy_crm.customer_feedback cf
      JOIN ludy_kernel.party p ON p.org_id = cf.org_id AND p.id = cf.party_id
      WHERE cf.org_id = ${ctx.orgId}::uuid
        AND cf.submitted_at IS NOT NULL
        AND cf.erased_at IS NULL
        AND p.erased_at IS NULL
        AND ${bucketFilter}
      ORDER BY cf.submitted_at DESC, cf.id DESC
      LIMIT ${input.limit}`.execute(ctx.trx);

    return zMcpFeedbackListResult.parse({
      items: rows.map((r) => ({
        id: r.id,
        partyId: r.party_id,
        sourceKind: r.source_kind as FeedbackSourceKind,
        sourceId: r.source_id,
        rating: Number(r.rating),
        publicConsent: r.public_consent,
        moderationStatus: r.moderation_status as FeedbackModerationStatus,
        recoveryStatus: r.recovery_status as FeedbackRecoveryStatus,
        submittedOn: r.submitted_on,
      })),
      tainted: true,
    });
  },
});

export const feedbackCommands = [
  feedbackLinkCreate,
  feedbackLinkRevoke,
  feedbackModerate,
  feedbackRecoveryResolve,
];

export const feedbackQueries = [
  feedbackList,
  feedbackSummary,
  feedbackTestimonialsList,
  feedbackRecoveryAiSource,
  feedbackSocialQuoteAiSource,
  crmMcpFeedbackList,
];
