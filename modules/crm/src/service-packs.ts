// SPDX-License-Identifier: AGPL-3.0-only
// Prepaid Service Packages and Session Credit Packs (#12506, Wave G2):
//   - Package templates (`ludy_crm.service_pack_template`) and customer credit packs (`ludy_crm.customer_service_pack`).
//   - Append-only session credit ledger (`ludy_crm.session_credit_ledger`) with row-level `FOR UPDATE` locking,
//     non-negative balance invariants, and single-undo enforcement.
//   - Deterministic attention rules (`<= max(2, ceil(total * 0.2))` sessions remaining, or `<= 14` days before expiry)
//     that power the AI-off CRM view, zero-PII Dy wake (`crm.wake.service_packs`), and R2 renewal outreach.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sql } from 'kysely';
import {
  QUOTE_DEFAULT_VAT,
  SERVICE_PACK_EXPIRING_SOON_DAYS,
  SERVICE_PACK_LEDGER_LIMIT,
  SERVICE_PACK_LIST_MAX,
  SERVICE_PACK_MAX_SESSIONS,
  computeServicePackAttentionReason,
  daysUntilPackExpiry,
  effectiveServicePackStatus,
  vietnamDate,
  zCustomerServicePackDetail,
  zCustomerServicePackView,
  zEngageWakeServicePacks,
  zMcpServicePacksInput,
  zMcpServicePacksResult,
  zServicePackAdjustInput,
  zServicePackCancelInput,
  zServicePackGetInput,
  zServicePackGrantInput,
  zServicePackListInput,
  zServicePackListResult,
  zServicePackRedeemInput,
  zServicePackRedeemResult,
  zServicePackRenewalDraftInput,
  zServicePackSendRenewalInput,
  zServicePackSendRenewalResult,
  zServicePackTemplateCreateInput,
  zServicePackTemplateListInput,
  zServicePackTemplateListResult,
  zServicePackTemplateToggleInput,
  zServicePackTemplateUpdateInput,
  zServicePackTemplateView,
  zServicePackUndoInput,
  zSessionCreditLedgerEntryView,
  type CustomerServicePackDetail,
  type CustomerServicePackView,
  type EngageWakeServicePacks,
  type LocalizationPack,
  type McpServicePacksResult,
  type ServicePackListResult,
  type ServicePackRedeemResult,
  type ServicePackSendRenewalResult,
  type ServicePackStatus,
  type ServicePackTemplateListResult,
  type ServicePackTemplateView,
  type ServicePackWakeReason,
  type SessionCreditEntryKind,
  type SessionCreditLedgerEntryView,
  type SessionCreditReasonCode,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { createMailMessage, isEmailUnsubscribed, isSuppressed, mailAddressHash } from '@ludy/kernel';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { ensureStages } from './deals.ts';
import { loadOrgBaseCurrency } from './org-currency.ts';
import { resolveCanonicalPartyClusterIds } from './party-cluster.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const RENEWAL_COOLDOWN_DAYS = 14;
const WAKE_PACKS_MAX = 100;

export const SERVICE_PACK_RENEWAL_MAIL_TEMPLATE = 'crm.service_pack_renewal';
export const SERVICE_PACK_RENEWAL_MAIL_SOURCE = 'crm.service_pack.send_renewal';

type DbReader = Pick<QueryContext, 'trx' | 'orgId'>;

function requireUserActor(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

function requireCompanyMcp(actor: QueryContext['actor']): void {
  if (actor.type !== 'user' || actor.mcp === undefined || actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
}

function trimDecimalString(value: string): string {
  const normalized = money(value).toFixed(4);
  if (!normalized.includes('.')) return normalized;
  return normalized.replace(/\.?0+$/, '') || '0';
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function dedupeIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// Compute stable Monday-of-Vietnam-week YYYY-MM-DD so wake seen keys deduplicate within a week.
function vietnamWeekMonday(now: Date): string {
  const vnDay = vietnamDate(now);
  const utc = new Date(`${vnDay}T00:00:00Z`);
  const dow = utc.getUTCDay(); // 0 = Sun, 1 = Mon, ...
  const offset = dow === 0 ? 6 : dow - 1;
  utc.setUTCDate(utc.getUTCDate() - offset);
  return utc.toISOString().slice(0, 10);
}

async function assertEventTypesExist(ctx: DbReader, eventTypeIds: readonly string[]): Promise<void> {
  if (eventTypeIds.length === 0) return;
  const rows = await ctx.trx
    .selectFrom('ludy_crm.event_type')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', [...eventTypeIds])
    .execute();
  if (rows.length !== eventTypeIds.length) {
    throw new DomainError('EVENT_TYPE_NOT_FOUND', 404, 'Một hoặc nhiều loại lịch hẹn được chọn không tồn tại trong tổ chức này');
  }
}

async function resolveCanonicalPartyForWrite(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  partyId: string,
): Promise<{ canonicalId: string; name: string | null; email: string | null }> {
  const initial = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!initial) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  const canonicalId = initial.duplicate_of ?? initial.id;
  const idsToLock = canonicalId === initial.id ? [canonicalId] : [initial.id, canonicalId].sort();
  const locked = await sql<{ id: string; name: string | null; email: string | null; erased_at: Date | null }>`
    SELECT p.id, p.name, p.email, p.erased_at
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ANY(${idsToLock}::uuid[])
    ORDER BY p.id
    FOR SHARE
  `.execute(ctx.trx);
  if (locked.rows.length !== idsToLock.length) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  if (locked.rows.some((r) => r.erased_at !== null)) {
    throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã bị xóa dữ liệu cá nhân nên không thể cấp gói dịch vụ');
  }
  const keeper = locked.rows.find((r) => r.id === canonicalId);
  if (!keeper) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  return { canonicalId: keeper.id, name: keeper.name, email: keeper.email };
}

async function resolveCanonicalPartyForRead(ctx: DbReader, partyId: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!row) return null;
  return row.duplicate_of ?? row.id;
}

function mapTemplateRow(r: {
  id: string;
  name: string;
  total_sessions: number;
  price: string;
  currency: string;
  validity_days: number | null;
  eligible_event_type_ids: string[];
  active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}): ServicePackTemplateView {
  return zServicePackTemplateView.parse({
    id: r.id,
    name: r.name,
    totalSessions: r.total_sessions,
    price: trimDecimalString(r.price),
    currency: r.currency,
    validityDays: r.validity_days,
    eligibleEventTypeIds: r.eligible_event_type_ids ?? [],
    active: r.active,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  });
}

interface RawPackRow {
  id: string;
  party_id: string;
  party_kind: string | null;
  party_name: string | null;
  party_email: string | null;
  template_id: string | null;
  sales_order_id: string | null;
  quote_id: string | null;
  name: string;
  total_sessions: number;
  remaining_sessions: number;
  price: string;
  currency: string;
  eligible_event_type_ids: string[];
  granted_at: Date | string;
  expires_at: Date | string | null;
  status: string;
  notes: string | null;
  renewal_reminded_at: Date | string | null;
  latest_reversible_redeem_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapPackRow(r: RawPackRow, nowMs: number): CustomerServicePackView {
  const status = r.status as ServicePackStatus;
  const expiresAtIso = r.expires_at ? iso(r.expires_at) : null;
  const effectiveStatus = effectiveServicePackStatus(status, r.remaining_sessions, expiresAtIso, nowMs);
  const attentionReason = computeServicePackAttentionReason(status, r.remaining_sessions, r.total_sessions, expiresAtIso, nowMs);
  const daysUntilExpiry = daysUntilPackExpiry(expiresAtIso, nowMs);
  return zCustomerServicePackView.parse({
    id: r.id,
    partyId: r.party_id,
    partyKind: r.party_kind === 'organization' ? 'organization' : r.party_kind === 'person' ? 'person' : null,
    partyName: r.party_name,
    partyEmail: r.party_email,
    templateId: r.template_id,
    salesOrderId: r.sales_order_id,
    quoteId: r.quote_id,
    name: r.name,
    totalSessions: r.total_sessions,
    remainingSessions: r.remaining_sessions,
    price: trimDecimalString(r.price),
    currency: r.currency,
    eligibleEventTypeIds: r.eligible_event_type_ids ?? [],
    grantedAt: iso(r.granted_at),
    expiresAt: expiresAtIso,
    status,
    effectiveStatus,
    attentionReason,
    daysUntilExpiry,
    notes: r.notes,
    renewalRemindedAt: r.renewal_reminded_at ? iso(r.renewal_reminded_at) : null,
    latestReversibleRedeemId: r.latest_reversible_redeem_id,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  });
}

async function loadPackView(ctx: DbReader, packId: string, nowMs: number): Promise<CustomerServicePackView> {
  const res = await sql<RawPackRow>`
    SELECT
      sp.id,
      sp.party_id,
      CASE WHEN p.erased_at IS NULL AND pk.erased_at IS NULL THEN pk.kind ELSE NULL END AS party_kind,
      CASE WHEN p.erased_at IS NULL AND pk.erased_at IS NULL THEN pk.name ELSE NULL END AS party_name,
      CASE WHEN p.erased_at IS NULL AND pk.erased_at IS NULL THEN pk.email ELSE NULL END AS party_email,
      sp.template_id,
      sp.sales_order_id,
      sp.quote_id,
      sp.name,
      sp.total_sessions,
      sp.remaining_sessions,
      sp.price::text AS price,
      sp.currency,
      sp.eligible_event_type_ids,
      sp.granted_at,
      sp.expires_at,
      sp.status,
      sp.notes,
      sp.renewal_reminded_at,
      (
        SELECT l.id
        FROM ludy_crm.session_credit_ledger l
        WHERE l.org_id = sp.org_id
          AND l.pack_id = sp.id
          AND l.entry_kind = 'redeem'
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.session_credit_ledger u
            WHERE u.org_id = l.org_id
              AND u.reversed_entry_id = l.id
          )
        ORDER BY l.occurred_at DESC, l.id DESC
        LIMIT 1
      ) AS latest_reversible_redeem_id,
      sp.created_at,
      sp.updated_at
    FROM ludy_crm.customer_service_pack sp
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = sp.org_id
     AND p.id = sp.party_id
    LEFT JOIN ludy_kernel.party pk
      ON pk.org_id = sp.org_id
     AND pk.id = COALESCE(p.duplicate_of, p.id)
    WHERE sp.org_id = ${ctx.orgId}::uuid
      AND sp.id = ${packId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  if (!row) {
    throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
  }
  return mapPackRow(row, nowMs);
}

async function loadPackLedger(ctx: DbReader, packId: string): Promise<SessionCreditLedgerEntryView[]> {
  const res = await sql<{
    id: string;
    pack_id: string;
    party_id: string;
    booking_id: string | null;
    entry_kind: string;
    delta: number;
    balance_after: number;
    reversed_entry_id: string | null;
    reversed_by_entry_id: string | null;
    reason_code: string | null;
    actor_user_id: string | null;
    occurred_at: Date | string;
  }>`
    SELECT
      l.id,
      l.pack_id,
      l.party_id,
      l.booking_id,
      l.entry_kind,
      l.delta,
      l.balance_after,
      l.reversed_entry_id,
      u.id AS reversed_by_entry_id,
      l.reason_code,
      l.actor_user_id,
      l.occurred_at
    FROM ludy_crm.session_credit_ledger l
    LEFT JOIN ludy_crm.session_credit_ledger u
      ON u.org_id = l.org_id
     AND u.reversed_entry_id = l.id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.pack_id = ${packId}::uuid
    ORDER BY l.occurred_at DESC, l.id DESC
    LIMIT ${SERVICE_PACK_LEDGER_LIMIT}
  `.execute(ctx.trx);
  return res.rows.map((r) =>
    zSessionCreditLedgerEntryView.parse({
      id: r.id,
      packId: r.pack_id,
      partyId: r.party_id,
      bookingId: r.booking_id,
      entryKind: r.entry_kind as SessionCreditEntryKind,
      delta: r.delta,
      balanceAfter: r.balance_after,
      reversedEntryId: r.reversed_entry_id,
      reversedByEntryId: r.reversed_by_entry_id,
      reasonCode: r.reason_code as SessionCreditReasonCode | null,
      actorUserId: r.actor_user_id,
      occurredAt: iso(r.occurred_at),
    }),
  );
}

// ---------------------------------------------------------------------------
// Package Templates
// ---------------------------------------------------------------------------

export const servicePackTemplateList = defineQuery({
  name: 'crm.service_pack.template.list',
  input: zServicePackTemplateListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ServicePackTemplateListResult> => {
    let query = ctx.trx
      .selectFrom('ludy_crm.service_pack_template')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.activeOnly === true) {
      query = query.where('active', '=', true);
    }
    const rows = await query.orderBy('active', 'desc').orderBy('created_at', 'desc').limit(200).execute();
    return zServicePackTemplateListResult.parse({
      templates: rows.map(mapTemplateRow),
    });
  },
});

export const servicePackTemplateCreate = defineCommand({
  name: 'crm.service_pack.template.create',
  input: zServicePackTemplateCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  handler: async (ctx, input): Promise<ServicePackTemplateView> => {
    const userId = requireUserActor(ctx.actor);
    const eligibleIds = dedupeIds(input.eligibleEventTypeIds);
    await assertEventTypesExist(ctx, eligibleIds);
    const price = money(input.price).toFixed(4);
    const id = randomUUID();
    const row = await ctx.trx
      .insertInto('ludy_crm.service_pack_template')
      .values({
        org_id: ctx.orgId,
        id,
        name: input.name.trim(),
        total_sessions: input.totalSessions,
        price,
        currency: input.currency,
        validity_days: input.validityDays ?? null,
        eligible_event_type_ids: eligibleIds,
        active: true,
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    ctx.audit({ templateId: row.id, totalSessions: row.total_sessions, currency: row.currency });
    return mapTemplateRow(row);
  },
});

export const servicePackTemplateUpdate = defineCommand({
  name: 'crm.service_pack.template.update',
  input: zServicePackTemplateUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.service_pack_template', id: input.templateId }),
  handler: async (ctx, input): Promise<ServicePackTemplateView> => {
    const userId = requireUserActor(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.service_pack_template')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('SERVICE_PACK_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu gói dịch vụ này');
    }
    const eligibleIds =
      input.eligibleEventTypeIds !== undefined ? dedupeIds(input.eligibleEventTypeIds) : existing.eligible_event_type_ids;
    if (input.eligibleEventTypeIds !== undefined) {
      await assertEventTypesExist(ctx, eligibleIds);
    }
    const updated = await ctx.trx
      .updateTable('ludy_crm.service_pack_template')
      .set({
        name: input.name !== undefined ? input.name.trim() : existing.name,
        total_sessions: input.totalSessions ?? existing.total_sessions,
        price: input.price !== undefined ? money(input.price).toFixed(4) : existing.price,
        currency: input.currency ?? existing.currency,
        validity_days: input.validityDays !== undefined ? input.validityDays : existing.validity_days,
        eligible_event_type_ids: eligibleIds,
        active: input.active ?? existing.active,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    ctx.audit({ templateId: updated.id, totalSessions: updated.total_sessions, active: updated.active });
    return mapTemplateRow(updated);
  },
});

export const servicePackTemplateToggle = defineCommand({
  name: 'crm.service_pack.template.toggle',
  input: zServicePackTemplateToggleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.service_pack_template', id: input.templateId }),
  handler: async (ctx, input): Promise<ServicePackTemplateView> => {
    const userId = requireUserActor(ctx.actor);
    const updated = await ctx.trx
      .updateTable('ludy_crm.service_pack_template')
      .set({ active: input.active, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .returningAll()
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('SERVICE_PACK_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu gói dịch vụ này');
    }
    ctx.audit({ templateId: updated.id, active: updated.active });
    return mapTemplateRow(updated);
  },
});

// ---------------------------------------------------------------------------
// Core Atomic Credit Helpers (shared with bookings.ts attendance flow)
// ---------------------------------------------------------------------------

export interface RedeemPackInTrxParams {
  packId: string;
  count: number;
  bookingId?: string | null;
  bookingEventTypeId?: string | null;
  bookingCallerChecked?: boolean;
  reasonCode: 'staff_checkin' | 'booking_attended';
  actorUserId: string;
}

export async function redeemPackInTrx(
  ctx: CommandContext,
  params: RedeemPackInTrxParams,
): Promise<ServicePackRedeemResult> {
  // Strict lock order: lock ludy_crm.booking FOR UPDATE first (matching bookings.ts mark_attended)
  // so concurrent redeems on two different packs for the same booking serialize cleanly with zero deadlocks.
  let lockedBooking: {
    id: string;
    event_type_id: string;
    calendar_event_id: string | null;
    hold_event_ids: string[];
    party_id: string | null;
    party_unverified: boolean;
    status: string;
    attended_at: Date | string | null;
  } | null = null;
  if (params.bookingId) {
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id', 'event_type_id', 'calendar_event_id', 'hold_event_ids', 'party_id', 'party_unverified', 'status', 'attended_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', params.bookingId)
      .forUpdate()
      .executeTakeFirst();
    if (!booking) {
      throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn để trừ buổi');
    }
    if (booking.status !== 'confirmed') {
      throw new DomainError('BOOKING_NOT_CHANGEABLE', 409, 'Chỉ được trừ buổi cho lịch hẹn đã xác nhận');
    }
    if (!params.bookingCallerChecked && ctx.role !== 'owner' && ctx.role !== 'admin') {
      const eventType = await ctx.trx
        .selectFrom('ludy_crm.event_type')
        .select('host_user_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', booking.event_type_id)
        .executeTakeFirst();
      const eventIds = [
        ...(booking.calendar_event_id ? [booking.calendar_event_id] : []),
        ...(booking.hold_event_ids ?? []),
      ];
      let isHost = eventType?.host_user_id === params.actorUserId;
      if (!isHost && eventIds.length > 0) {
        const calEvents = await ctx.trx
          .selectFrom('ludy_kernel.calendar_event')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', eventIds)
          .execute();
        isHost = calEvents.some((e) => e.user_id === params.actorUserId);
      }
      if (!isHost) {
        throw new DomainError('BOOKING_HOST_FORBIDDEN', 403, 'Bạn chỉ thao tác được lịch hẹn do chính mình chủ trì');
      }
    }
    if (!booking.party_id || booking.party_unverified) {
      throw new DomainError(
        'SERVICE_PACK_PARTY_MISMATCH',
        422,
        'Không thể trừ buổi cho lịch hẹn chưa xác minh khách hàng',
      );
    }
    lockedBooking = booking;
  }

  const locked = await ctx.trx
    .selectFrom('ludy_crm.customer_service_pack')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.packId)
    .forUpdate()
    .executeTakeFirst();
  if (!locked) {
    throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
  }
  if (locked.status === 'cancelled') {
    throw new DomainError('SERVICE_PACK_CANCELLED', 409, 'Gói buổi dịch vụ này đã bị hủy');
  }
  const effective = effectiveServicePackStatus(
    locked.status as ServicePackStatus,
    locked.remaining_sessions,
    locked.expires_at,
    ctx.now.getTime(),
  );
  if (effective === 'expired') {
    throw new DomainError('SERVICE_PACK_EXPIRED', 409, 'Gói buổi dịch vụ này đã hết hạn sử dụng');
  }
  if (locked.remaining_sessions < params.count) {
    throw new DomainError('SERVICE_PACK_INSUFFICIENT_CREDITS', 409, 'Số buổi còn lại của gói không đủ để trừ');
  }

  if (lockedBooking && params.bookingId) {
    const matchRes = await sql<{ same_party: boolean }>`
      SELECT (
        COALESCE(bp.duplicate_of, bp.id) = COALESCE(pp.duplicate_of, pp.id)
      ) AS same_party
      FROM ludy_kernel.party pp
      JOIN ludy_kernel.party bp
        ON bp.org_id = pp.org_id
       AND bp.id = ${lockedBooking.party_id}::uuid
      WHERE pp.org_id = ${ctx.orgId}::uuid
        AND pp.id = ${locked.party_id}::uuid
      LIMIT 1
    `.execute(ctx.trx);
    if (matchRes.rows.length === 0 || matchRes.rows[0]?.same_party !== true) {
      throw new DomainError(
        'SERVICE_PACK_PARTY_MISMATCH',
        422,
        'Gói buổi đã chọn không thuộc về khách hàng của lịch hẹn này',
      );
    }

    const resolvedEventTypeId = params.bookingEventTypeId ?? lockedBooking.event_type_id;
    if (
      locked.eligible_event_type_ids.length > 0 &&
      resolvedEventTypeId &&
      !locked.eligible_event_type_ids.includes(resolvedEventTypeId)
    ) {
      throw new DomainError(
        'SERVICE_PACK_BOOKING_INELIGIBLE',
        422,
        'Loại lịch hẹn này không nằm trong danh sách dịch vụ áp dụng của gói buổi',
      );
    }
    const existingRedeem = await sql<{ id: string }>`
      SELECT l.id
      FROM ludy_crm.session_credit_ledger l
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.booking_id = ${params.bookingId}::uuid
        AND l.entry_kind = 'redeem'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_crm.session_credit_ledger u
          WHERE u.org_id = l.org_id
            AND u.reversed_entry_id = l.id
        )
      LIMIT 1
    `.execute(ctx.trx);
    if (existingRedeem.rows.length > 0) {
      throw new DomainError(
        'SERVICE_PACK_BOOKING_ALREADY_REDEEMED',
        409,
        'Lịch hẹn này đã được trừ buổi trước đó',
      );
    }
  }

  const nextRemaining = locked.remaining_sessions - params.count;
  const nextStatus: ServicePackStatus = nextRemaining === 0 ? 'exhausted' : 'active';
  await ctx.trx
    .updateTable('ludy_crm.customer_service_pack')
    .set({
      remaining_sessions: nextRemaining,
      status: nextStatus,
      updated_by: params.actorUserId,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', locked.id)
    .execute();

  const entryId = randomUUID();
  const inserted = await ctx.trx
    .insertInto('ludy_crm.session_credit_ledger')
    .values({
      org_id: ctx.orgId,
      id: entryId,
      pack_id: locked.id,
      party_id: locked.party_id,
      booking_id: params.bookingId ?? null,
      entry_kind: 'redeem',
      delta: -params.count,
      balance_after: nextRemaining,
      reversed_entry_id: null,
      reason_code: params.reasonCode,
      actor_user_id: params.actorUserId,
      occurred_at: ctx.now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  if (lockedBooking && lockedBooking.attended_at === null) {
    // Keep booking attendance synchronized when staff redeem a credit directly via crm.service_pack.redeem
    // with bookingId so cancellation and no-show guards consistently observe the attended state.
    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({ attended_at: ctx.now, attended_by: params.actorUserId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lockedBooking.id)
      .execute();
  }

  await ctx.activity(
    'kernel.party',
    locked.party_id,
    'crm.service_pack.redeemed',
    `Đã trừ ${params.count} buổi gói dịch vụ (còn ${nextRemaining}/${locked.total_sessions} buổi)`,
  );

  const pack = await loadPackView(ctx, locked.id, ctx.now.getTime());
  return zServicePackRedeemResult.parse({
    pack,
    entry: {
      id: inserted.id,
      packId: inserted.pack_id,
      partyId: inserted.party_id,
      bookingId: inserted.booking_id,
      entryKind: inserted.entry_kind as SessionCreditEntryKind,
      delta: inserted.delta,
      balanceAfter: inserted.balance_after,
      reversedEntryId: inserted.reversed_entry_id,
      reversedByEntryId: null,
      reasonCode: inserted.reason_code as SessionCreditReasonCode | null,
      actorUserId: inserted.actor_user_id,
      occurredAt: iso(inserted.occurred_at),
    },
  });
}

export interface UndoPackInTrxParams {
  packId: string;
  ledgerEntryId: string;
  actorUserId: string;
}

export async function undoPackInTrx(
  ctx: CommandContext,
  params: UndoPackInTrxParams,
): Promise<ServicePackRedeemResult> {
  const locked = await ctx.trx
    .selectFrom('ludy_crm.customer_service_pack')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.packId)
    .forUpdate()
    .executeTakeFirst();
  if (!locked) {
    throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
  }
  if (locked.status === 'cancelled') {
    throw new DomainError('SERVICE_PACK_CANCELLED', 409, 'Gói buổi dịch vụ này đã bị hủy');
  }

  const targetEntry = await ctx.trx
    .selectFrom('ludy_crm.session_credit_ledger')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('pack_id', '=', locked.id)
    .where('id', '=', params.ledgerEntryId)
    .executeTakeFirst();
  if (!targetEntry) {
    throw new DomainError('SERVICE_PACK_LEDGER_ENTRY_NOT_FOUND', 404, 'Không tìm thấy bút toán trừ buổi cần hoàn tác');
  }
  if (targetEntry.entry_kind !== 'redeem' || targetEntry.delta >= 0) {
    throw new DomainError('SERVICE_PACK_UNDO_NOT_REDEEM', 422, 'Chỉ có thể hoàn tác bút toán trừ buổi');
  }

  const alreadyUndone = await ctx.trx
    .selectFrom('ludy_crm.session_credit_ledger')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('reversed_entry_id', '=', targetEntry.id)
    .executeTakeFirst();
  if (alreadyUndone) {
    throw new DomainError('SERVICE_PACK_ALREADY_UNDONE', 409, 'Bút toán trừ buổi này đã được hoàn tác trước đó');
  }

  const restoreCount = Math.abs(targetEntry.delta);
  const nextRemaining = locked.remaining_sessions + restoreCount;
  const nextTotal = Math.max(locked.total_sessions, nextRemaining);
  if (nextTotal > SERVICE_PACK_MAX_SESSIONS) {
    throw new DomainError(
      'SERVICE_PACK_SESSIONS_EXCEED_MAX',
      422,
      `Số buổi sau khi hoàn tác không được vượt quá ${SERVICE_PACK_MAX_SESSIONS}`,
    );
  }
  const isExpiredByTime = locked.expires_at !== null && new Date(locked.expires_at).getTime() <= ctx.now.getTime();
  const nextStatus: ServicePackStatus = isExpiredByTime ? 'expired' : 'active';

  await ctx.trx
    .updateTable('ludy_crm.customer_service_pack')
    .set({
      total_sessions: nextTotal,
      remaining_sessions: nextRemaining,
      status: nextStatus,
      updated_by: params.actorUserId,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', locked.id)
    .execute();

  let inserted;
  try {
    inserted = await ctx.trx
      .insertInto('ludy_crm.session_credit_ledger')
      .values({
        org_id: ctx.orgId,
        id: randomUUID(),
        pack_id: locked.id,
        party_id: locked.party_id,
        booking_id: targetEntry.booking_id,
        entry_kind: 'undo',
        delta: restoreCount,
        balance_after: nextRemaining,
        reversed_entry_id: targetEntry.id,
        reason_code: 'staff_undo',
        actor_user_id: params.actorUserId,
        occurred_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '23505') {
      throw new DomainError('SERVICE_PACK_ALREADY_UNDONE', 409, 'Bút toán trừ buổi này đã được hoàn tác trước đó');
    }
    throw error;
  }

  await ctx.activity(
    'kernel.party',
    locked.party_id,
    'crm.service_pack.undone',
    `Đã hoàn lại ${restoreCount} buổi gói dịch vụ (còn ${nextRemaining}/${nextTotal} buổi)`,
  );

  const pack = await loadPackView(ctx, locked.id, ctx.now.getTime());
  return zServicePackRedeemResult.parse({
    pack,
    entry: {
      id: inserted.id,
      packId: inserted.pack_id,
      partyId: inserted.party_id,
      bookingId: inserted.booking_id,
      entryKind: inserted.entry_kind as SessionCreditEntryKind,
      delta: inserted.delta,
      balanceAfter: inserted.balance_after,
      reversedEntryId: inserted.reversed_entry_id,
      reversedByEntryId: null,
      reasonCode: inserted.reason_code as SessionCreditReasonCode | null,
      actorUserId: inserted.actor_user_id,
      occurredAt: iso(inserted.occurred_at),
    },
  });
}

// Find the best active, unexpired service pack for a canonical party + booking event type (earliest expiry first).
export async function findEligiblePackForBookingInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  partyId: string,
  eventTypeId: string,
): Promise<string | null> {
  const canonicalId = await resolveCanonicalPartyForRead(ctx, partyId);
  if (!canonicalId) return null;
  const clusterIds = await resolveCanonicalPartyClusterIds(ctx, canonicalId);
  if (clusterIds.length === 0) return null;
  const res = await sql<{ id: string }>`
    SELECT sp.id
    FROM ludy_crm.customer_service_pack sp
    WHERE sp.org_id = ${ctx.orgId}::uuid
      AND sp.party_id = ANY(${clusterIds}::uuid[])
      AND sp.status = 'active'
      AND sp.remaining_sessions > 0
      AND (sp.expires_at IS NULL OR sp.expires_at > ${ctx.now}::timestamptz)
      AND (
        pg_catalog.cardinality(sp.eligible_event_type_ids) = 0
        OR ${eventTypeId}::uuid = ANY(sp.eligible_event_type_ids)
      )
    ORDER BY sp.expires_at ASC NULLS LAST, sp.granted_at ASC, sp.id ASC
    LIMIT 1
  `.execute(ctx.trx);
  return res.rows[0]?.id ?? null;
}

// Find an unreversed 'redeem' ledger entry for a given booking (used when unmarking attendance).
export async function findUnreversedBookingRedeemInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  bookingId: string,
): Promise<{ ledgerEntryId: string; packId: string } | null> {
  const res = await sql<{ id: string; pack_id: string }>`
    SELECT l.id, l.pack_id
    FROM ludy_crm.session_credit_ledger l
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.booking_id = ${bookingId}::uuid
      AND l.entry_kind = 'redeem'
      AND NOT EXISTS (
        SELECT 1 FROM ludy_crm.session_credit_ledger u
        WHERE u.org_id = l.org_id
          AND u.reversed_entry_id = l.id
      )
    ORDER BY l.occurred_at DESC, l.id DESC
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  return row ? { ledgerEntryId: row.id, packId: row.pack_id } : null;
}

// ---------------------------------------------------------------------------
// Customer Service Pack Commands
// ---------------------------------------------------------------------------

export const servicePackGrant = defineCommand({
  name: 'crm.service_pack.grant',
  input: zServicePackGrantInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<CustomerServicePackView> => {
    const userId = requireUserActor(ctx.actor);
    const { canonicalId } = await resolveCanonicalPartyForWrite(ctx, input.partyId);

    let template: {
      id: string;
      name: string;
      total_sessions: number;
      price: string;
      currency: string;
      validity_days: number | null;
      eligible_event_type_ids: string[];
      active: boolean;
    } | null = null;
    if (input.templateId) {
      const found = await ctx.trx
        .selectFrom('ludy_crm.service_pack_template')
        .select(['id', 'name', 'total_sessions', 'price', 'currency', 'validity_days', 'eligible_event_type_ids', 'active'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.templateId)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('SERVICE_PACK_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu gói dịch vụ này');
      }
      if (!found.active) {
        throw new DomainError('SERVICE_PACK_TEMPLATE_INACTIVE', 409, 'Mẫu gói dịch vụ này đã ngừng hoạt động');
      }
      template = found;
    }

    if (input.salesOrderId) {
      const order = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['id', 'party_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.salesOrderId)
        .forShare()
        .executeTakeFirst();
      if (!order) {
        throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng liên kết');
      }
      if (order.status !== 'confirmed') {
        throw new DomainError('SERVICE_PACK_ORDER_NOT_CONFIRMED', 409, 'Chỉ được cấp gói dịch vụ cho đơn hàng đã xác nhận');
      }
      const orderCanonical = await resolveCanonicalPartyForRead(ctx, order.party_id);
      if (orderCanonical !== canonicalId) {
        throw new DomainError('ORDER_PARTY_MISMATCH', 422, 'Đơn hàng liên kết không thuộc về khách hàng này');
      }
    }

    if (input.quoteId) {
      const quote = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.quoteId)
        .executeTakeFirst();
      if (!quote) {
        throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá liên kết');
      }
      const quoteCanonical = await resolveCanonicalPartyForRead(ctx, quote.party_id);
      if (quoteCanonical !== canonicalId) {
        throw new DomainError('QUOTE_PARTY_MISMATCH', 422, 'Báo giá liên kết không thuộc về khách hàng này');
      }
    }

    const name = (input.name ?? template?.name ?? '').trim();
    const totalSessions = input.totalSessions ?? template?.total_sessions;
    if (!name || totalSessions === undefined || totalSessions < 1) {
      throw new DomainError('VALIDATION', 422, 'Cần nhập tên gói và số buổi hợp lệ');
    }
    const baseCurrency = await loadOrgBaseCurrency(ctx);
    const currency = input.currency ?? template?.currency ?? baseCurrency;
    const priceRaw = input.price ?? template?.price ?? '0';
    const price = money(priceRaw).toFixed(4);
    const validityDays = input.validityDays !== undefined ? input.validityDays : (template?.validity_days ?? null);
    const expiresAt = validityDays !== null ? new Date(ctx.now.getTime() + validityDays * DAY_MS) : null;
    const eligibleIds =
      input.eligibleEventTypeIds !== undefined
        ? dedupeIds(input.eligibleEventTypeIds)
        : (template?.eligible_event_type_ids ?? []);
    if (input.eligibleEventTypeIds !== undefined) {
      await assertEventTypesExist(ctx, eligibleIds);
    }
    const notes = input.notes && input.notes.trim() !== '' ? input.notes.trim() : null;

    const packId = randomUUID();
    await ctx.trx
      .insertInto('ludy_crm.customer_service_pack')
      .values({
        org_id: ctx.orgId,
        id: packId,
        party_id: canonicalId,
        template_id: template?.id ?? null,
        sales_order_id: input.salesOrderId ?? null,
        quote_id: input.quoteId ?? null,
        name,
        total_sessions: totalSessions,
        remaining_sessions: totalSessions,
        price,
        currency,
        eligible_event_type_ids: eligibleIds,
        granted_at: ctx.now,
        expires_at: expiresAt,
        status: 'active',
        notes,
        renewal_reminded_at: null,
        renewal_reminded_by: null,
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .execute();

    const reasonCode: SessionCreditReasonCode = input.salesOrderId
      ? 'order_grant'
      : input.quoteId
        ? 'quote_grant'
        : 'manual_grant';

    await ctx.trx
      .insertInto('ludy_crm.session_credit_ledger')
      .values({
        org_id: ctx.orgId,
        id: randomUUID(),
        pack_id: packId,
        party_id: canonicalId,
        booking_id: null,
        entry_kind: 'grant',
        delta: totalSessions,
        balance_after: totalSessions,
        reversed_entry_id: null,
        reason_code: reasonCode,
        actor_user_id: userId,
        occurred_at: ctx.now,
      })
      .execute();

    await ctx.activity(
      'kernel.party',
      canonicalId,
      'crm.service_pack.granted',
      `Đã cấp gói dịch vụ (${totalSessions} buổi)`,
    );

    ctx.audit({
      packId,
      partyId: canonicalId,
      templateId: template?.id ?? null,
      salesOrderId: input.salesOrderId ?? null,
      quoteId: input.quoteId ?? null,
      totalSessions,
      currency,
    });

    return loadPackView(ctx, packId, ctx.now.getTime());
  },
});

export const servicePackRedeem = defineCommand({
  name: 'crm.service_pack.redeem',
  input: zServicePackRedeemInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.customer_service_pack', id: input.packId }),
  handler: async (ctx, input): Promise<ServicePackRedeemResult> => {
    const userId = requireUserActor(ctx.actor);
    const count = input.count ?? 1;
    const reasonCode = input.reasonCode ?? (input.bookingId ? 'booking_attended' : 'staff_checkin');
    const result = await redeemPackInTrx(ctx, {
      packId: input.packId,
      count,
      bookingId: input.bookingId ?? null,
      reasonCode,
      actorUserId: userId,
    });
    ctx.audit({
      packId: result.pack.id,
      partyId: result.pack.partyId,
      entryId: result.entry.id,
      bookingId: input.bookingId ?? null,
      delta: result.entry.delta,
      balanceAfter: result.entry.balanceAfter,
    });
    return result;
  },
});

export const servicePackUndo = defineCommand({
  name: 'crm.service_pack.undo',
  input: zServicePackUndoInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.customer_service_pack', id: input.packId }),
  handler: async (ctx, input): Promise<ServicePackRedeemResult> => {
    const userId = requireUserActor(ctx.actor);
    const result = await undoPackInTrx(ctx, {
      packId: input.packId,
      ledgerEntryId: input.ledgerEntryId,
      actorUserId: userId,
    });
    ctx.audit({
      packId: result.pack.id,
      partyId: result.pack.partyId,
      entryId: result.entry.id,
      reversedEntryId: input.ledgerEntryId,
      delta: result.entry.delta,
      balanceAfter: result.entry.balanceAfter,
    });
    return result;
  },
});

export const servicePackAdjust = defineCommand({
  name: 'crm.service_pack.adjust',
  input: zServicePackAdjustInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.customer_service_pack', id: input.packId }),
  handler: async (ctx, input): Promise<ServicePackRedeemResult> => {
    const userId = requireUserActor(ctx.actor);
    const locked = await ctx.trx
      .selectFrom('ludy_crm.customer_service_pack')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) {
      throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
    }
    if (locked.status === 'cancelled') {
      throw new DomainError('SERVICE_PACK_CANCELLED', 409, 'Gói buổi dịch vụ này đã bị hủy');
    }
    const nextRemaining = locked.remaining_sessions + input.delta;
    if (nextRemaining < 0) {
      throw new DomainError('SERVICE_PACK_INSUFFICIENT_CREDITS', 409, 'Số buổi sau điều chỉnh không thể âm');
    }
    if (nextRemaining > SERVICE_PACK_MAX_SESSIONS) {
      throw new DomainError('VALIDATION', 422, `Số buổi còn lại không được vượt quá ${SERVICE_PACK_MAX_SESSIONS}`);
    }
    const nextTotal = Math.max(locked.total_sessions, nextRemaining);
    const isExpiredByTime = locked.expires_at !== null && new Date(locked.expires_at).getTime() <= ctx.now.getTime();
    const nextStatus: ServicePackStatus = isExpiredByTime
      ? 'expired'
      : nextRemaining === 0
        ? 'exhausted'
        : 'active';

    await ctx.trx
      .updateTable('ludy_crm.customer_service_pack')
      .set({
        total_sessions: nextTotal,
        remaining_sessions: nextRemaining,
        status: nextStatus,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .execute();

    const inserted = await ctx.trx
      .insertInto('ludy_crm.session_credit_ledger')
      .values({
        org_id: ctx.orgId,
        id: randomUUID(),
        pack_id: locked.id,
        party_id: locked.party_id,
        booking_id: null,
        entry_kind: 'adjust',
        delta: input.delta,
        balance_after: nextRemaining,
        reversed_entry_id: null,
        reason_code: 'manual_adjustment',
        actor_user_id: userId,
        occurred_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await ctx.activity(
      'kernel.party',
      locked.party_id,
      'crm.service_pack.adjusted',
      `Đã điều chỉnh ${input.delta > 0 ? `+${input.delta}` : input.delta} buổi gói dịch vụ (còn ${nextRemaining}/${nextTotal} buổi)`,
    );

    ctx.audit({
      packId: locked.id,
      partyId: locked.party_id,
      entryId: inserted.id,
      delta: input.delta,
      balanceAfter: nextRemaining,
    });

    const pack = await loadPackView(ctx, locked.id, ctx.now.getTime());
    return zServicePackRedeemResult.parse({
      pack,
      entry: {
        id: inserted.id,
        packId: inserted.pack_id,
        partyId: inserted.party_id,
        bookingId: inserted.booking_id,
        entryKind: inserted.entry_kind as SessionCreditEntryKind,
        delta: inserted.delta,
        balanceAfter: inserted.balance_after,
        reversedEntryId: inserted.reversed_entry_id,
        reversedByEntryId: null,
        reasonCode: inserted.reason_code as SessionCreditReasonCode | null,
        actorUserId: inserted.actor_user_id,
        occurredAt: iso(inserted.occurred_at),
      },
    });
  },
});

export const servicePackCancel = defineCommand({
  name: 'crm.service_pack.cancel',
  input: zServicePackCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.customer_service_pack', id: input.packId }),
  handler: async (ctx, input): Promise<CustomerServicePackView> => {
    const userId = requireUserActor(ctx.actor);
    const locked = await ctx.trx
      .selectFrom('ludy_crm.customer_service_pack')
      .select(['id', 'party_id', 'name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) {
      throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
    }
    if (locked.status !== 'cancelled') {
      await ctx.trx
        .updateTable('ludy_crm.customer_service_pack')
        .set({ status: 'cancelled', updated_by: userId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', locked.id)
        .execute();
      await ctx.activity('kernel.party', locked.party_id, 'crm.service_pack.cancelled', 'Đã hủy gói dịch vụ');
      ctx.audit({ packId: locked.id, partyId: locked.party_id });
    }
    return loadPackView(ctx, locked.id, ctx.now.getTime());
  },
});

// ---------------------------------------------------------------------------
// Queries (AI-off list/get, Renewal draft source, Zero-PII MCP & Wake reads)
// ---------------------------------------------------------------------------

export const servicePackList = defineQuery({
  name: 'crm.service_pack.list',
  input: zServicePackListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ServicePackListResult> => {
    const limit = input.limit ?? SERVICE_PACK_LIST_MAX;
    let partyClusterIds: string[] | null = null;
    if (input.partyId) {
      const canonicalPartyId = await resolveCanonicalPartyForRead(ctx, input.partyId);
      if (!canonicalPartyId) {
        return zServicePackListResult.parse({ packs: [], attentionCount: 0 });
      }
      partyClusterIds = await resolveCanonicalPartyClusterIds(ctx, canonicalPartyId);
      if (partyClusterIds.length === 0) {
        return zServicePackListResult.parse({ packs: [], attentionCount: 0 });
      }
    }

    const now = new Date();
    const nowMs = now.getTime();
    const expiringCutoff = new Date(nowMs + SERVICE_PACK_EXPIRING_SOON_DAYS * DAY_MS);
    const partyClause =
      partyClusterIds !== null ? sql`AND sp.party_id = ANY(${partyClusterIds}::uuid[])` : sql``;
    const activeClause = sql`AND sp.status = 'active' AND sp.remaining_sessions > 0 AND (sp.expires_at IS NULL OR sp.expires_at > ${now}::timestamptz)`;
    const attentionClause = sql`AND sp.status = 'active' AND sp.remaining_sessions > 0 AND (sp.expires_at IS NULL OR sp.expires_at > ${now}::timestamptz) AND (sp.remaining_sessions <= GREATEST(2, pg_catalog.ceil(sp.total_sessions * 0.2))::int OR (sp.expires_at IS NOT NULL AND sp.expires_at <= ${expiringCutoff}::timestamptz))`;
    const filterClause =
      input.filter === 'active'
        ? activeClause
        : input.filter === 'attention'
          ? attentionClause
          : sql``;

    const [res, countRes] = await Promise.all([
      sql<RawPackRow>`
        SELECT
          sp.id,
          sp.party_id,
          CASE WHEN p.erased_at IS NULL AND pk.erased_at IS NULL THEN pk.kind ELSE NULL END AS party_kind,
          CASE WHEN p.erased_at IS NULL AND pk.erased_at IS NULL THEN pk.name ELSE NULL END AS party_name,
          CASE WHEN p.erased_at IS NULL AND pk.erased_at IS NULL THEN pk.email ELSE NULL END AS party_email,
          sp.template_id,
          sp.sales_order_id,
          sp.quote_id,
          sp.name,
          sp.total_sessions,
          sp.remaining_sessions,
          sp.price::text AS price,
          sp.currency,
          sp.eligible_event_type_ids,
          sp.granted_at,
          sp.expires_at,
          sp.status,
          sp.notes,
          sp.renewal_reminded_at,
          (
            SELECT l.id
            FROM ludy_crm.session_credit_ledger l
            WHERE l.org_id = sp.org_id
              AND l.pack_id = sp.id
              AND l.entry_kind = 'redeem'
              AND NOT EXISTS (
                SELECT 1 FROM ludy_crm.session_credit_ledger u
                WHERE u.org_id = l.org_id
                  AND u.reversed_entry_id = l.id
              )
            ORDER BY l.occurred_at DESC, l.id DESC
            LIMIT 1
          ) AS latest_reversible_redeem_id,
          sp.created_at,
          sp.updated_at
        FROM ludy_crm.customer_service_pack sp
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = sp.org_id
         AND p.id = sp.party_id
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = sp.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
        WHERE sp.org_id = ${ctx.orgId}::uuid
          ${partyClause}
          ${filterClause}
        ORDER BY
          CASE WHEN sp.status = 'active' THEN 0 ELSE 1 END,
          sp.expires_at ASC NULLS LAST,
          sp.remaining_sessions ASC,
          sp.created_at DESC
        LIMIT ${limit}
      `.execute(ctx.trx),
      sql<{ count: string }>`
        SELECT pg_catalog.count(*)::text AS count
        FROM ludy_crm.customer_service_pack sp
        WHERE sp.org_id = ${ctx.orgId}::uuid
          ${partyClause}
          ${attentionClause}
      `.execute(ctx.trx),
    ]);

    const packs = res.rows.map((r) => mapPackRow(r, nowMs));
    const attentionCount = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    return zServicePackListResult.parse({
      packs,
      attentionCount,
    });
  },
});

export const servicePackGet = defineQuery({
  name: 'crm.service_pack.get',
  input: zServicePackGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<CustomerServicePackDetail> => {
    const [pack, ledger] = await Promise.all([
      loadPackView(ctx, input.packId, Date.now()),
      loadPackLedger(ctx, input.packId),
    ]);
    return zCustomerServicePackDetail.parse({ pack, ledger });
  },
});

export interface ServicePackRenewalDraftSource {
  packId: string;
  packName: string;
  remainingSessions: number;
  totalSessions: number;
  price: string;
  currency: string;
  expiresAt: string | null;
  daysUntilExpiry: number | null;
  attentionReason: ServicePackWakeReason | null;
  orgName: string;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
}

// Read-only minimal non-PII facts for Dy's service pack renewal drafting (zero customer name/email/notes).
// Enforces ALL AI kill switches: global `ai`, org/module `kill_switch`, and `conversation_setting.auto_draft`.
export const servicePackRenewalDraftSource = defineQuery({
  name: 'crm.service_pack.renewal_draft_source',
  input: zServicePackRenewalDraftInput,
  access: STAFF,
  handler: async (ctx, input): Promise<ServicePackRenewalDraftSource> => {
    const [pack, tenant, gateResult] = await Promise.all([
      loadPackView(ctx, input.packId, Date.now()),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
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
    if (pack.status === 'cancelled') {
      throw new DomainError('SERVICE_PACK_CANCELLED', 409, 'Gói buổi dịch vụ này đã bị hủy');
    }
    return {
      packId: pack.id,
      packName: pack.name,
      remainingSessions: pack.remainingSessions,
      totalSessions: pack.totalSessions,
      price: pack.price,
      currency: pack.currency,
      expiresAt: pack.expiresAt,
      daysUntilExpiry: pack.daysUntilExpiry,
      attentionReason: pack.attentionReason,
      orgName: tenant?.name?.trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

function formatDefaultRenewalEmail(params: {
  packName: string;
  orgName: string;
  remainingSessions: number;
  totalSessions: number;
  expiresAt: string | null;
  price: string;
  currency: string;
  locale: 'vi' | 'en';
}): { subject: string; body: string } {
  const expiryDay = params.expiresAt ? vietnamDate(params.expiresAt) : null;
  if (params.locale === 'en') {
    const expiryLine = expiryDay ? `Expiry date: ${expiryDay}.` : 'No expiry date.';
    return {
      subject: `Renewal notice: ${params.packName} (${params.remainingSessions}/${params.totalSessions} sessions left)`.slice(0, 200),
      body: [
        `Hello,`,
        ``,
        `Your service package "${params.packName}" with ${params.orgName} currently has ${params.remainingSessions}/${params.totalSessions} sessions remaining. ${expiryLine}`,
        `Reply to this email if you would like to renew your package and keep your schedule uninterrupted.`,
        ``,
        `Best regards,`,
        params.orgName,
      ].join('\n'),
    };
  }
  const expiryLine = expiryDay ? `Ngày hết hạn: ${expiryDay}.` : 'Gói không giới hạn thời hạn.';
  return {
    subject: `Nhắc gia hạn gói ${params.packName} (còn ${params.remainingSessions}/${params.totalSessions} buổi)`.slice(0, 200),
    body: [
      `Chào bạn,`,
      ``,
      `Gói dịch vụ "${params.packName}" của bạn tại ${params.orgName} hiện còn ${params.remainingSessions}/${params.totalSessions} buổi. ${expiryLine}`,
      `Nếu bạn muốn gia hạn gói để giữ lịch liên tục, hãy phản hồi email này để bên mình hỗ trợ ngay nhé.`,
      ``,
      `Trân trọng,`,
      params.orgName,
    ].join('\n'),
  };
}

// Queue a grounded renewal reminder email (R2 external) and optionally create a draft renewal quote (#12506).
// Enforces non-erased canonical party email and fail-closed suppression checks on both transactional & marketing streams.
export const servicePackSendRenewal = defineCommand({
  name: 'crm.service_pack.send_renewal',
  input: zServicePackSendRenewalInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.customer_service_pack', id: input.packId }),
  handler: async (ctx, input): Promise<ServicePackSendRenewalResult> => {
    const userId = requireUserActor(ctx.actor);
    const pack = await ctx.trx
      .selectFrom('ludy_crm.customer_service_pack')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst();
    if (!pack) {
      throw new DomainError('SERVICE_PACK_NOT_FOUND', 404, 'Không tìm thấy gói buổi dịch vụ này');
    }
    if (pack.status === 'cancelled') {
      throw new DomainError('SERVICE_PACK_CANCELLED', 409, 'Gói buổi dịch vụ này đã bị hủy');
    }

    const party = await resolveCanonicalPartyForWrite(ctx, pack.party_id);
    const email = party.email?.trim() ?? null;
    if (!email || email.length < 3 || email.length > 254 || !z.email().safeParse(email).success) {
      throw new DomainError('SERVICE_PACK_EMAIL_REQUIRED', 422, 'Khách hàng chưa có email hợp lệ để gửi nhắc gia hạn gói');
    }

    const emailHash = await mailAddressHash(ctx, email);
    if (
      (await isSuppressed(ctx, emailHash, 'transactional', ctx.now)) ||
      (await isSuppressed(ctx, emailHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, email, party.canonicalId))
    ) {
      throw new DomainError(
        'SERVICE_PACK_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đã từ chối nhận thư hoặc đang bị chặn nên không thể gửi nhắc gia hạn gói',
      );
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const locale: 'vi' | 'en' = tenant.localization_pack === 'global' ? 'en' : 'vi';
    const orgName = tenant.name.trim() || 'Shop';
    const expiresAtIso = pack.expires_at ? iso(pack.expires_at) : null;
    const priceTrimmed = trimDecimalString(pack.price);

    const defaults = formatDefaultRenewalEmail({
      packName: pack.name,
      orgName,
      remainingSessions: pack.remaining_sessions,
      totalSessions: pack.total_sessions,
      expiresAt: expiresAtIso,
      price: priceTrimmed,
      currency: pack.currency,
      locale,
    });
    const subject = (input.subject?.trim() || defaults.subject).slice(0, 200);
    const body = (input.body?.trim() || defaults.body).slice(0, 2000);

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: SERVICE_PACK_RENEWAL_MAIL_SOURCE,
      sourceId: pack.id,
      templateKey: SERVICE_PACK_RENEWAL_MAIL_TEMPLATE,
      to: email,
      subject,
      payload: {
        packId: pack.id,
        packName: pack.name,
        orgName,
        remainingSessions: pack.remaining_sessions,
        totalSessions: pack.total_sessions,
        expiresAt: expiresAtIso,
        price: priceTrimmed,
        currency: pack.currency,
        body,
        locale,
      },
      status: 'queued',
    });
    if (mail.status === 'suppressed') {
      throw new DomainError(
        'SERVICE_PACK_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đang bị chặn nên không thể gửi nhắc gia hạn gói',
      );
    }

    let createdQuoteId: string | null = null;
    if (input.createQuote === true && money(pack.price).gt(0)) {
      let targetDealId: string | null = null;
      const dealClusterIds = await resolveCanonicalPartyClusterIds(ctx, party.canonicalId);
      const openDeal =
        dealClusterIds.length === 0
          ? { rows: [] as Array<{ id: string }> }
          : await sql<{ id: string }>`
              SELECT d.id
              FROM ludy_crm.deal d
              JOIN ludy_crm.pipeline_stage s
                ON s.org_id = d.org_id
               AND s.id = d.stage_id
              WHERE d.org_id = ${ctx.orgId}::uuid
                AND d.party_id = ANY(${dealClusterIds}::uuid[])
                AND s.kind = 'open'
              ORDER BY d.updated_at DESC
              LIMIT 1
            `.execute(ctx.trx);
      targetDealId = openDeal.rows[0]?.id ?? null;

      if (!targetDealId) {
        const stages = await ensureStages(ctx);
        const firstOpen = stages.find((s) => s.kind === 'open');
        if (firstOpen) {
          const dealAmount = money(pack.price).toFixed(2).replace(/\.?0+$/, '') || '0';
          const createdDeal = await ctx.run<{ id: string }>('crm.deal.create', {
            partyId: party.canonicalId,
            title: `Gia hạn ${pack.name}`.slice(0, 120),
            stageId: firstOpen.id,
            amount: dealAmount,
            currency: pack.currency,
            expectedClose: null,
          });
          targetDealId = createdDeal.id;
        }
      }

      if (targetDealId) {
        const quoteSetting = await ctx.trx
          .selectFrom('ludy_crm.quote_setting')
          .select('default_vat')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        const defaultVat =
          quoteSetting?.default_vat ?? (tenant.localization_pack === 'global' ? '0%' : QUOTE_DEFAULT_VAT);
        const quote = await ctx.run<{ id: string }>('crm.quote.save', {
          dealId: targetDealId,
          currency: pack.currency,
          lines: [
            {
              kind: 'item',
              description: `${pack.name} (${pack.total_sessions} buổi)`.slice(0, 200),
              unit: 'Gói',
              quantity: '1',
              unitPrice: priceTrimmed,
              discountPercent: '0',
              vatRate: defaultVat,
            },
          ],
        });
        createdQuoteId = quote.id;
      }
    }

    await ctx.trx
      .updateTable('ludy_crm.customer_service_pack')
      .set({
        renewal_reminded_at: ctx.now,
        renewal_reminded_by: userId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', pack.id)
      .execute();

    await ctx.activity(
      'kernel.party',
      party.canonicalId,
      'crm.service_pack.renewal_sent',
      `Đã gửi nhắc gia hạn gói dịch vụ (còn ${pack.remaining_sessions}/${pack.total_sessions} buổi)`,
    );

    ctx.audit({
      packId: pack.id,
      partyId: party.canonicalId,
      mailId: mail.id,
      quoteId: createdQuoteId,
      remainingSessions: pack.remaining_sessions,
      totalSessions: pack.total_sessions,
    });

    return zServicePackSendRenewalResult.parse({
      packId: pack.id,
      mailId: mail.id,
      quoteId: createdQuoteId,
      renewalRemindedAt: ctx.now.toISOString(),
    });
  },
});

// ---------------------------------------------------------------------------
// Zero-PII MCP Read & Wake Read for Dy
// ---------------------------------------------------------------------------

export const crmMcpServicePacks = defineQuery({
  name: 'crm.mcp.service_packs',
  input: zMcpServicePacksInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpServicePacksResult> => {
    requireCompanyMcp(ctx.actor);
    const limit = input.limit ?? 50;
    let partyClusterIds: string[] | null = null;
    if (input.partyId) {
      const canonicalPartyId = await resolveCanonicalPartyForRead(ctx, input.partyId);
      if (!canonicalPartyId) {
        return zMcpServicePacksResult.parse({ packs: [], attentionCount: 0, tainted: true });
      }
      partyClusterIds = await resolveCanonicalPartyClusterIds(ctx, canonicalPartyId);
      if (partyClusterIds.length === 0) {
        return zMcpServicePacksResult.parse({ packs: [], attentionCount: 0, tainted: true });
      }
    }

    const now = new Date();
    const nowMs = now.getTime();
    const expiringCutoff = new Date(nowMs + SERVICE_PACK_EXPIRING_SOON_DAYS * DAY_MS);
    const partyClause =
      partyClusterIds !== null ? sql`AND sp.party_id = ANY(${partyClusterIds}::uuid[])` : sql``;
    const activeClause = sql`AND sp.status = 'active' AND sp.remaining_sessions > 0 AND (sp.expires_at IS NULL OR sp.expires_at > ${now}::timestamptz)`;
    const attentionClause = sql`AND sp.status = 'active' AND sp.remaining_sessions > 0 AND (sp.expires_at IS NULL OR sp.expires_at > ${now}::timestamptz) AND (sp.remaining_sessions <= GREATEST(2, pg_catalog.ceil(sp.total_sessions * 0.2))::int OR (sp.expires_at IS NOT NULL AND sp.expires_at <= ${expiringCutoff}::timestamptz))`;
    const filterClause =
      input.filter === 'active'
        ? activeClause
        : input.filter === 'attention'
          ? attentionClause
          : sql``;

    const [res, countRes] = await Promise.all([
      sql<{
        id: string;
        party_id: string;
        template_id: string | null;
        name: string;
        total_sessions: number;
        remaining_sessions: number;
        price: string;
        currency: string;
        eligible_event_type_ids: string[];
        granted_at: Date | string;
        expires_at: Date | string | null;
        status: string;
        renewal_reminded_at: Date | string | null;
      }>`
        SELECT
          sp.id,
          pk.id AS party_id,
          sp.template_id,
          sp.name,
          sp.total_sessions,
          sp.remaining_sessions,
          sp.price::text AS price,
          sp.currency,
          sp.eligible_event_type_ids,
          sp.granted_at,
          sp.expires_at,
          sp.status,
          sp.renewal_reminded_at
        FROM ludy_crm.customer_service_pack sp
        JOIN ludy_kernel.party p
          ON p.org_id = sp.org_id
         AND p.id = sp.party_id
         AND p.erased_at IS NULL
        JOIN ludy_kernel.party pk
          ON pk.org_id = sp.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
         AND pk.erased_at IS NULL
        WHERE sp.org_id = ${ctx.orgId}::uuid
          ${partyClause}
          ${filterClause}
        ORDER BY
          CASE WHEN sp.status = 'active' THEN 0 ELSE 1 END,
          sp.expires_at ASC NULLS LAST,
          sp.remaining_sessions ASC,
          sp.created_at DESC
        LIMIT ${limit}
      `.execute(ctx.trx),
      sql<{ count: string }>`
        SELECT pg_catalog.count(*)::text AS count
        FROM ludy_crm.customer_service_pack sp
        JOIN ludy_kernel.party p
          ON p.org_id = sp.org_id
         AND p.id = sp.party_id
         AND p.erased_at IS NULL
        JOIN ludy_kernel.party pk
          ON pk.org_id = sp.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
         AND pk.erased_at IS NULL
        WHERE sp.org_id = ${ctx.orgId}::uuid
          ${partyClause}
          ${attentionClause}
      `.execute(ctx.trx),
    ]);

    const packs = res.rows.map((r) => {
      const status = r.status as ServicePackStatus;
      const expiresAtIso = r.expires_at ? iso(r.expires_at) : null;
      const effectiveStatus = effectiveServicePackStatus(status, r.remaining_sessions, expiresAtIso, nowMs);
      const attentionReason = computeServicePackAttentionReason(status, r.remaining_sessions, r.total_sessions, expiresAtIso, nowMs);
      return {
        packId: r.id,
        partyId: r.party_id,
        templateId: r.template_id,
        name: r.name,
        totalSessions: r.total_sessions,
        remainingSessions: r.remaining_sessions,
        price: trimDecimalString(r.price),
        currency: r.currency,
        eligibleEventTypeIds: r.eligible_event_type_ids ?? [],
        status: effectiveStatus,
        attentionReason,
        grantedAt: iso(r.granted_at),
        expiresAt: expiresAtIso,
        renewalRemindedAt: r.renewal_reminded_at ? iso(r.renewal_reminded_at) : null,
      };
    });

    const attentionCount = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    return zMcpServicePacksResult.parse({
      packs,
      attentionCount,
      tainted: true,
    });
  },
});

// Zero-PII wake read for Dy (`engage.pack_low_or_expiring`).
// Returns active packs with `<= max(2, ceil(total * 0.2))` remaining sessions OR `<= 14` days until expiry
// for non-erased canonical parties not reminded within the past 14 days.
export const crmWakeServicePacks = defineQuery({
  name: 'crm.wake.service_packs',
  input: z.strictObject({}),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<EngageWakeServicePacks> => {
    requireCompanyMcp(ctx.actor);
    const now = new Date();
    const nowMs = now.getTime();
    const cooldownCutoff = new Date(nowMs - RENEWAL_COOLDOWN_DAYS * DAY_MS);
    const expiringCutoff = new Date(nowMs + SERVICE_PACK_EXPIRING_SOON_DAYS * DAY_MS);
    const asOf = vietnamWeekMonday(now);

    const res = await sql<{
      id: string;
      party_id: string;
      status: string;
      remaining_sessions: number;
      total_sessions: number;
      expires_at: Date | string | null;
    }>`
      SELECT
        sp.id,
        pk.id AS party_id,
        sp.status,
        sp.remaining_sessions,
        sp.total_sessions,
        sp.expires_at
      FROM ludy_crm.customer_service_pack sp
      JOIN ludy_kernel.party p
        ON p.org_id = sp.org_id
       AND p.id = sp.party_id
       AND p.erased_at IS NULL
      JOIN ludy_kernel.party pk
        ON pk.org_id = sp.org_id
       AND pk.id = COALESCE(p.duplicate_of, p.id)
       AND pk.erased_at IS NULL
      WHERE sp.org_id = ${ctx.orgId}::uuid
        AND sp.status = 'active'
        AND sp.remaining_sessions > 0
        AND (sp.expires_at IS NULL OR sp.expires_at > ${now}::timestamptz)
        AND (sp.renewal_reminded_at IS NULL OR sp.renewal_reminded_at < ${cooldownCutoff}::timestamptz)
        AND (
          sp.remaining_sessions <= GREATEST(2, pg_catalog.ceil(sp.total_sessions * 0.2))::int
          OR (sp.expires_at IS NOT NULL AND sp.expires_at <= ${expiringCutoff}::timestamptz)
        )
      ORDER BY sp.expires_at ASC NULLS LAST, sp.remaining_sessions ASC, sp.id ASC
      LIMIT ${WAKE_PACKS_MAX}
    `.execute(ctx.trx);

    const packs: EngageWakeServicePacks['packs'] = [];
    for (const r of res.rows) {
      const reason = computeServicePackAttentionReason(
        r.status as ServicePackStatus,
        r.remaining_sessions,
        r.total_sessions,
        r.expires_at,
        nowMs,
      );
      if (!reason) continue;
      packs.push({
        packId: r.id,
        partyId: r.party_id,
        reason,
        asOf,
      });
    }
    return zEngageWakeServicePacks.parse({ packs });
  },
});

export const servicePackCommands = [
  servicePackTemplateCreate,
  servicePackTemplateUpdate,
  servicePackTemplateToggle,
  servicePackGrant,
  servicePackRedeem,
  servicePackUndo,
  servicePackAdjust,
  servicePackCancel,
  servicePackSendRenewal,
];

export const servicePackQueries = [
  servicePackTemplateList,
  servicePackList,
  servicePackGet,
  servicePackRenewalDraftSource,
  crmMcpServicePacks,
  crmWakeServicePacks,
];
