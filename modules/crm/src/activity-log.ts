// SPDX-License-Identifier: AGPL-3.0-only
// Manual CRM meetings, phone/Zalo calls, deal-scoped notes, and unified deal chronological timeline (#9550).
// Every mutation runs strictly through Runtime.execute(), with optional atomic kernel.task creation in the same transaction.
import { createHash } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  CRM_ACTIVITY_PAGE_SIZE,
  CRM_TIMELINE_BOOKING_STATUSES,
  CRM_TIMELINE_PAGE_SIZE,
  zCrmActivityCreate,
  zCrmActivityDelete,
  zCrmActivityDeleted,
  zCrmActivityItem,
  zCrmActivityUpdate,
  zCrmDealTimeline,
  zCrmDealTimelineQuery,
  zCrmPartyActivityListQuery,
  zCrmPartyActivityPage,
  type ActivityAttendee,
  type CrmActivityChannel,
  type CrmActivityItem,
  type CrmActivityKind,
  type CrmActivityOutcome,
  type CrmDealTimeline,
  type CrmDealTimelineItem,
  type CrmPartyActivityPage,
  type CrmTimelineBookingStatus,
  type DealNextStepReason,
  type DealStageKind,
  type MeetingOfTarget,
  MEETING_LINK_PAGE,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { closeNextSteps } from './next-steps.ts';

type Reader = QueryContext | CommandContext;

// The most keyset pages of a deal's linked meetings one timeline page reads. The tasks filter asks the source for the meetings with an open item (#12260), so every row of a page is a match and one page is the normal case; the bound
// stays as a safety net (an answer whose rows the loop still drops reads at most 20 pages of 50 meetings, about 80 statements).
const AI_MEETING_PAGES_MAX = 20;

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const ACTIVITY_PARTY_EVENT_KIND: Record<CrmActivityKind, string> = {
  meeting: 'crm.activity.meeting_logged',
  call: 'crm.activity.call_logged',
  note: 'crm.activity.note_logged',
};

const ACTIVITY_PARTY_EVENT_SUMMARY: Record<CrmActivityKind, string> = {
  meeting: 'Ghi nhận một cuộc họp với khách hàng',
  call: 'Ghi nhận một cuộc gọi với khách hàng',
  note: 'Thêm ghi chú hoạt động khách hàng',
};

interface ActivityRow {
  id: string;
  kind: string;
  channel: string | null;
  deal_id: string | null;
  deal_title: string | null;
  party_id: string;
  party_name: string | null;
  title: string;
  occurred_at_iso: string;
  duration_min: number | null;
  attendees: unknown;
  outcome: string | null;
  summary: string;
  next_step_text: string | null;
  next_step_due_on: Date | string | null;
  linked_task_id: string | null;
  created_by_user_id: string;
  created_at_iso: string;
  updated_at_iso: string;
}

const utcIsoExpr = (expr: RawBuilder<unknown>) =>
  sql<string>`pg_catalog.to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const nullableUtcIsoExpr = (expr: RawBuilder<unknown>) =>
  sql<string | null>`CASE WHEN (${expr}) IS NULL THEN NULL ELSE pg_catalog.to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`;

// Normalizes any ISO-8601 date/string to fixed 27-char UTC microsecond format so JS cursor comparisons match PostgreSQL timestamptz order.
const isoUs = (value: Date | string): string => {
  if (typeof value !== 'string') return value.toISOString().replace(/Z$/, '000Z');
  const match = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new RangeError(`Invalid timestamp: ${value}`);
  const micros = match?.[1] ? match[1].slice(3, 6).padEnd(3, '0') : '000';
  return parsed.toISOString().replace(/Z$/, `${micros}Z`);
};

const day = (value: Date | string | null): string | null => {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
};

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

// Converts a Vietnam local calendar date (YYYY-MM-DD) to 17:00 Asia/Ho_Chi_Minh in UTC ISO-8601 (matching kernel.task.create z.iso.datetime()).
const toTaskDueIso = (dueOn: string | null | undefined): string | undefined => {
  if (!dueOn) return undefined;
  return new Date(`${dueOn}T10:00:00.000Z`).toISOString();
};

function userOf(actor: Reader['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

function mayModifyRow(ctx: Reader, createdByUserId: string): boolean {
  if (ctx.actor.type !== 'user') return false;
  if (ctx.role === 'owner' || ctx.role === 'admin') return true;
  return ctx.role === 'member' && ctx.actor.userId === createdByUserId;
}

function normalizeAttendees(attendees: readonly ActivityAttendee[] | undefined): ActivityAttendee[] {
  if (!attendees || attendees.length === 0) return [];
  const normalized: ActivityAttendee[] = [];
  for (const person of attendees) {
    const name = oneLine(person.name);
    if (!name) continue;
    const role = person.role ? oneLine(person.role) : '';
    normalized.push(role ? { name, role } : { name });
  }
  return normalized;
}

function parseAttendees(raw: unknown): ActivityAttendee[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: ActivityAttendee[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== 'string') continue;
    const name = oneLine(record.name);
    if (!name) continue;
    const role = typeof record.role === 'string' ? oneLine(record.role) : '';
    out.push(role ? { name, role } : { name });
  }
  return out;
}

// Deterministic RFC-4122 UUID derived from event kind and source row ID so synthesized timeline items stay keyset-cursor stable.
function deterministicEventId(kind: string, sourceId: string): string {
  const bytes = createHash('sha256').update(`${kind}:${sourceId}`).digest();
  const byte6 = bytes[6] ?? 0;
  const byte8 = bytes[8] ?? 0;
  bytes[6] = (byte6 & 0x0f) | 0x40;
  bytes[8] = (byte8 & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isBeforeCursor(at: string, id: string, cursor: { at: string; id: string } | null | undefined): boolean {
  if (!cursor) return true;
  const targetAt = isoUs(at);
  const cursorAt = isoUs(cursor.at);
  if (targetAt !== cursorAt) return targetAt < cursorAt;
  return id.toLowerCase() < cursor.id.toLowerCase();
}

async function memberNames(ctx: Reader, userIds: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id) => id.length > 0))];
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name
    FROM ludy_kernel.member_profiles(${unique}::uuid[])
  `.execute(ctx.trx);
  for (const row of rows) names.set(row.user_id, row.display_name ?? row.email);
  return names;
}

function toActivityItem(ctx: Reader, row: ActivityRow, names: ReadonlyMap<string, string>): CrmActivityItem {
  const canModify = mayModifyRow(ctx, row.created_by_user_id);
  return zCrmActivityItem.parse({
    id: row.id,
    kind: row.kind as CrmActivityKind,
    channel: (row.channel ?? null) as CrmActivityChannel | null,
    dealId: row.deal_id,
    dealTitle: row.deal_title,
    partyId: row.party_id,
    partyName: row.party_name,
    title: row.title,
    occurredAt: row.occurred_at_iso,
    durationMin: row.duration_min,
    attendees: parseAttendees(row.attendees),
    outcome: (row.outcome ?? null) as CrmActivityOutcome | null,
    summary: row.summary,
    nextStepText: row.next_step_text,
    nextStepDueOn: day(row.next_step_due_on),
    linkedTaskId: row.linked_task_id,
    createdByUserId: row.created_by_user_id,
    createdByName: names.get(row.created_by_user_id) ?? null,
    createdAt: row.created_at_iso,
    updatedAt: row.updated_at_iso,
    canEdit: canModify,
    canDelete: canModify,
  });
}

async function assertActiveParty(ctx: Reader, partyId: string): Promise<{ canonicalPartyId: string }> {
  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'erased_at', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!party || party.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
  }
  const canonicalPartyId = party.duplicate_of ?? party.id;
  if (canonicalPartyId !== party.id) {
    const keeper = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', canonicalPartyId)
      .executeTakeFirst();
    if (!keeper || keeper.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    }
  }
  return { canonicalPartyId };
}

async function lockDealForParty(ctx: CommandContext, dealId: string, partyId: string): Promise<void> {
  const deal = await ctx.trx
    .selectFrom('ludy_crm.deal')
    .select(['id', 'party_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', dealId)
    .forUpdate()
    .executeTakeFirst();
  if (!deal) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
  if (deal.party_id === partyId) return;
  const partyRows = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', [deal.party_id, partyId])
    .execute();
  const dealCanonical = partyRows.find((r) => r.id === deal.party_id)?.duplicate_of ?? deal.party_id;
  const activityCanonical = partyRows.find((r) => r.id === partyId)?.duplicate_of ?? partyId;
  if (dealCanonical !== activityCanonical) {
    throw new DomainError('ACTIVITY_DEAL_PARTY_MISMATCH', 422, 'Liên hệ không khớp với cơ hội đã chọn');
  }
}

async function touchDealActivity(ctx: CommandContext, dealId: string): Promise<void> {
  // Bump deal.updated_at alongside closing open stale reminders so logging an activity also resets future no_activity checks.
  await ctx.trx
    .updateTable('ludy_crm.deal')
    .set({ updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', dealId)
    .execute();
  await closeNextSteps(ctx, dealId, 'deal_edited', ['no_activity']);
}

async function loadActivityItem(ctx: Reader, activityId: string): Promise<CrmActivityItem> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.activity_log as a')
    .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.deal_id'))
    .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
    .select([
      'a.id',
      'a.kind',
      'a.channel',
      'a.deal_id',
      'd.title as deal_title',
      'a.party_id',
      'p.name as party_name',
      'a.title',
      utcIsoExpr(sql.ref('a.occurred_at')).as('occurred_at_iso'),
      'a.duration_min',
      'a.attendees',
      'a.outcome',
      'a.summary',
      'a.next_step_text',
      'a.next_step_due_on',
      'a.linked_task_id',
      'a.created_by_user_id',
      utcIsoExpr(sql.ref('a.created_at')).as('created_at_iso'),
      utcIsoExpr(sql.ref('a.updated_at')).as('updated_at_iso'),
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.id', '=', activityId)
    .where('a.deleted_at', 'is', null)
    .executeTakeFirst();
  if (!row) throw new DomainError('ACTIVITY_NOT_FOUND', 404, 'Không tìm thấy ghi nhận hoạt động này');
  const names = await memberNames(ctx, [row.created_by_user_id]);
  return toActivityItem(ctx, row, names);
}

export const activityCreate = defineCommand({
  name: 'crm.activity.create',
  input: zCrmActivityCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<CrmActivityItem> => {
    const userId = userOf(ctx.actor);
    const title = oneLine(input.title);
    if (!title) throw new DomainError('ACTIVITY_TITLE_INVALID', 422, 'Tiêu đề hoạt động không được để trống');

    const { canonicalPartyId } = await assertActiveParty(ctx, input.partyId);
    const dealId = input.dealId ?? null;
    if (dealId !== null) await lockDealForParty(ctx, dealId, canonicalPartyId);

    const nextStepText = input.nextStepText ? oneLine(input.nextStepText) : null;
    const nextStepDueOn = input.nextStepDueOn ?? null;
    if (input.createNextStepTask && !nextStepText) {
      throw new DomainError('ACTIVITY_NEXT_STEP_REQUIRED', 422, 'Cần nhập nội dung bước tiếp theo trước khi tạo việc cần làm');
    }

    let linkedTaskId: string | null = null;
    if (input.createNextStepTask && nextStepText) {
      const due = toTaskDueIso(nextStepDueOn);
      const createdTask = await ctx.run<{ taskId: string }>('kernel.task.create', {
        title: nextStepText,
        description: title,
        assigneePositionId: input.assigneePositionId ?? null,
        ...(due ? { due } : {}),
      });
      linkedTaskId = createdTask.taskId;
    }

    const occurredAt = input.occurredAt ? new Date(input.occurredAt) : ctx.now;
    const attendees = normalizeAttendees(input.attendees);
    const inserted = await ctx.trx
      .insertInto('ludy_crm.activity_log')
      .values({
        org_id: ctx.orgId,
        kind: input.kind,
        channel: input.channel ?? null,
        deal_id: dealId,
        party_id: canonicalPartyId,
        title,
        occurred_at: occurredAt,
        duration_min: input.durationMin ?? null,
        attendees: JSON.stringify(attendees),
        outcome: input.outcome ?? null,
        summary: input.summary,
        next_step_text: nextStepText,
        next_step_due_on: nextStepDueOn,
        linked_task_id: linkedTaskId,
        created_by_user_id: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (dealId !== null) {
      await touchDealActivity(ctx, dealId);
    }

    // Zero PII in audit and party activity summary: record only IDs and enum codes.
    ctx.audit({
      activityId: inserted.id,
      partyId: canonicalPartyId,
      dealId,
      kind: input.kind,
      channel: input.channel ?? null,
      outcome: input.outcome ?? null,
      linkedTaskId,
    });
    await ctx.activity('kernel.party', canonicalPartyId, ACTIVITY_PARTY_EVENT_KIND[input.kind], ACTIVITY_PARTY_EVENT_SUMMARY[input.kind]);
    return loadActivityItem(ctx, inserted.id);
  },
});

export const activityUpdate = defineCommand({
  name: 'crm.activity.update',
  input: zCrmActivityUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.activity', id: input.activityId }),
  handler: async (ctx, input): Promise<CrmActivityItem> => {
    const userId = userOf(ctx.actor);
    const peek = await ctx.trx
      .selectFrom('ludy_crm.activity_log')
      .select(['deal_id', 'created_by_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.activityId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!peek) throw new DomainError('ACTIVITY_NOT_FOUND', 404, 'Không tìm thấy ghi nhận hoạt động này');
    // Check creator authorship before FOR UPDATE so peer members receive 403 ACTIVITY_FORBIDDEN instead of RLS-filtered 404.
    if (ctx.role === 'member' && peek.created_by_user_id !== userId) {
      throw new DomainError('ACTIVITY_FORBIDDEN', 403, 'Bạn chỉ sửa được ghi nhận do chính mình tạo');
    }

    // Lock parent deals ahead of the child activity row (deal -> activity_log) to stay strictly deadlock-free with deal deletions.
    const candidateDeals = [...new Set([peek.deal_id, typeof input.dealId === 'string' ? input.dealId : null].filter((id): id is string => id !== null))].sort();
    if (candidateDeals.length > 0) {
      await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', candidateDeals)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
    }

    const before = await ctx.trx
      .selectFrom('ludy_crm.activity_log')
      .select([
        'id',
        'kind',
        'channel',
        'deal_id',
        'party_id',
        'title',
        'occurred_at',
        'duration_min',
        'attendees',
        'outcome',
        'summary',
        'next_step_text',
        'next_step_due_on',
        'linked_task_id',
        'created_by_user_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.activityId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new DomainError('ACTIVITY_NOT_FOUND', 404, 'Không tìm thấy ghi nhận hoạt động này');
    if (before.deal_id !== peek.deal_id && before.deal_id !== null && !candidateDeals.includes(before.deal_id)) {
      throw new DomainError('CONFLICT', 409, 'Ghi nhận vừa được cập nhật, vui lòng thử lại');
    }
    if (ctx.role === 'member' && before.created_by_user_id !== userId) {
      throw new DomainError('ACTIVITY_FORBIDDEN', 403, 'Bạn chỉ sửa được ghi nhận do chính mình tạo');
    }

    await assertActiveParty(ctx, before.party_id);

    const nextDealId = input.dealId === undefined ? before.deal_id : input.dealId;
    // Check contact ownership only when changing or assigning dealId; unchanged dealId preserves edits after deal.party_id reassignment.
    if (nextDealId !== null && nextDealId !== before.deal_id) {
      await lockDealForParty(ctx, nextDealId, before.party_id);
    }

    const nextTitle = input.title === undefined ? before.title : oneLine(input.title);
    if (!nextTitle) throw new DomainError('ACTIVITY_TITLE_INVALID', 422, 'Tiêu đề hoạt động không được để trống');

    const nextStepText =
      input.nextStepText === undefined
        ? before.next_step_text
        : input.nextStepText === null
          ? null
          : oneLine(input.nextStepText) || null;
    const nextStepDueOn = input.nextStepDueOn === undefined ? day(before.next_step_due_on) : input.nextStepDueOn;

    let linkedTaskId = before.linked_task_id;
    if (input.createNextStepTask === true) {
      if (before.linked_task_id !== null) {
        throw new DomainError('ACTIVITY_TASK_ALREADY_LINKED', 409, 'Ghi nhận này đã có việc cần làm liên kết');
      }
      if (!nextStepText) {
        throw new DomainError('ACTIVITY_NEXT_STEP_REQUIRED', 422, 'Cần nhập nội dung bước tiếp theo trước khi tạo việc cần làm');
      }
      const due = toTaskDueIso(nextStepDueOn);
      const createdTask = await ctx.run<{ taskId: string }>('kernel.task.create', {
        title: nextStepText,
        description: nextTitle,
        assigneePositionId: input.assigneePositionId ?? null,
        ...(due ? { due } : {}),
      });
      linkedTaskId = createdTask.taskId;
    }

    await ctx.trx
      .updateTable('ludy_crm.activity_log')
      .set({
        kind: input.kind ?? before.kind,
        channel: input.channel === undefined ? before.channel : input.channel,
        deal_id: nextDealId,
        title: nextTitle,
        occurred_at: input.occurredAt ? new Date(input.occurredAt) : before.occurred_at,
        duration_min: input.durationMin === undefined ? before.duration_min : input.durationMin,
        attendees: input.attendees === undefined ? JSON.stringify(parseAttendees(before.attendees)) : JSON.stringify(normalizeAttendees(input.attendees)),
        outcome: input.outcome === undefined ? before.outcome : input.outcome,
        summary: input.summary === undefined ? before.summary : input.summary,
        next_step_text: nextStepText,
        next_step_due_on: nextStepDueOn,
        linked_task_id: linkedTaskId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .where('deleted_at', 'is', null)
      .execute();

    if (nextDealId !== null) {
      await touchDealActivity(ctx, nextDealId);
    }

    ctx.audit({
      activityId: before.id,
      partyId: before.party_id,
      dealId: nextDealId,
      linkedTaskId,
    });
    return loadActivityItem(ctx, before.id);
  },
});

export const activityDelete = defineCommand({
  name: 'crm.activity.delete',
  input: zCrmActivityDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.activity', id: input.activityId }),
  handler: async (ctx, input): Promise<{ activityId: string; deleted: true }> => {
    const userId = userOf(ctx.actor);
    const peek = await ctx.trx
      .selectFrom('ludy_crm.activity_log')
      .select(['id', 'created_by_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.activityId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!peek) throw new DomainError('ACTIVITY_NOT_FOUND', 404, 'Không tìm thấy ghi nhận hoạt động này');
    // Check creator authorship before FOR UPDATE so peer members receive 403 ACTIVITY_FORBIDDEN instead of RLS-filtered 404.
    if (ctx.role === 'member' && peek.created_by_user_id !== userId) {
      throw new DomainError('ACTIVITY_FORBIDDEN', 403, 'Bạn chỉ xóa được ghi nhận do chính mình tạo');
    }
    const before = await ctx.trx
      .selectFrom('ludy_crm.activity_log')
      .select(['id', 'party_id', 'deal_id', 'created_by_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.activityId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new DomainError('ACTIVITY_NOT_FOUND', 404, 'Không tìm thấy ghi nhận hoạt động này');
    if (ctx.role === 'member' && before.created_by_user_id !== userId) {
      throw new DomainError('ACTIVITY_FORBIDDEN', 403, 'Bạn chỉ xóa được ghi nhận do chính mình tạo');
    }

    await ctx.trx
      .updateTable('ludy_crm.activity_log')
      .set({ deleted_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .where('deleted_at', 'is', null)
      .execute();

    ctx.audit({ activityId: before.id, partyId: before.party_id, dealId: before.deal_id, softDeleted: true });
    await ctx.activity('kernel.party', before.party_id, 'crm.activity.deleted', 'Xóa một ghi nhận hoạt động');
    return zCrmActivityDeleted.parse({ activityId: before.id, deleted: true });
  },
});

export const partyActivityList = defineQuery({
  name: 'crm.party.activity_list',
  input: zCrmPartyActivityListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<CrmPartyActivityPage> => {
    userOf(ctx.actor);
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'erased_at', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    if (party.erased_at !== null) return zCrmPartyActivityPage.parse({ items: [], nextCursor: null });

    const keepId = party.duplicate_of ?? party.id;
    if (keepId !== party.id) {
      const keeper = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', keepId)
        .executeTakeFirst();
      if (!keeper || keeper.erased_at !== null) return zCrmPartyActivityPage.parse({ items: [], nextCursor: null });
    }

    const groupRows = await sql<{ id: string }>`
      SELECT id
      FROM ludy_kernel.party
      WHERE org_id = ${ctx.orgId}::uuid
        AND erased_at IS NULL
        AND (id = ${keepId}::uuid OR duplicate_of = ${keepId}::uuid)
    `.execute(ctx.trx);
    const groupPartyIds = groupRows.rows.map((r) => r.id);
    if (groupPartyIds.length === 0) return zCrmPartyActivityPage.parse({ items: [], nextCursor: null });

    const limit = input.limit ?? CRM_ACTIVITY_PAGE_SIZE;

    let query = ctx.trx
      .selectFrom('ludy_crm.activity_log as a')
      .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.deal_id'))
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
      .select([
        'a.id',
        'a.kind',
        'a.channel',
        'a.deal_id',
        'd.title as deal_title',
        'a.party_id',
        'p.name as party_name',
        'a.title',
        utcIsoExpr(sql.ref('a.occurred_at')).as('occurred_at_iso'),
        'a.duration_min',
        'a.attendees',
        'a.outcome',
        'a.summary',
        'a.next_step_text',
        'a.next_step_due_on',
        'a.linked_task_id',
        'a.created_by_user_id',
        utcIsoExpr(sql.ref('a.created_at')).as('created_at_iso'),
        utcIsoExpr(sql.ref('a.updated_at')).as('updated_at_iso'),
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.party_id', 'in', groupPartyIds)
      .where('a.deleted_at', 'is', null);

    if (input.dealId !== undefined) query = query.where('a.deal_id', '=', input.dealId);
    if (input.kind !== undefined) query = query.where('a.kind', '=', input.kind);
    if (input.cursor) {
      const cursorAtUs = isoUs(input.cursor.occurredAt);
      const cursorId = input.cursor.id.toLowerCase();
      query = query.where(sql<boolean>`(a.occurred_at, a.id) < (${cursorAtUs}::timestamptz, ${cursorId}::uuid)`);
    }

    const rows = await query
      .orderBy('a.occurred_at', 'desc')
      .orderBy('a.id', 'desc')
      .limit(limit + 1)
      .execute();

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const names = await memberNames(ctx, pageRows.map((r) => r.created_by_user_id));
    const items = pageRows.map((r) => toActivityItem(ctx, r, names));
    const last = items[items.length - 1];
    return zCrmPartyActivityPage.parse({
      items,
      nextCursor: hasMore && last ? { occurredAt: last.occurredAt, id: last.id } : null,
    });
  },
});

export const dealTimeline = defineQuery({
  name: 'crm.deal.timeline',
  input: zCrmDealTimelineQuery,
  access: ALL,
  handler: async (ctx, input): Promise<CrmDealTimeline> => {
    const userId = userOf(ctx.actor);
    const deal = await ctx.trx
      .selectFrom('ludy_crm.deal as d')
      .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .select([
        'd.id',
        'd.party_id',
        'd.title',
        'd.created_at',
        utcIsoExpr(sql.ref('d.created_at')).as('created_at_iso'),
        'd.closed_at',
        nullableUtcIsoExpr(sql.ref('d.closed_at')).as('closed_at_iso'),
        'd.lost_reason',
        's.kind as stage_kind',
        's.name as stage_name',
        'p.erased_at as party_erased_at',
        'p.duplicate_of as party_duplicate_of',
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.id', '=', input.dealId)
      .executeTakeFirst();
    if (!deal) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');

    const limit = input.limit ?? CRM_TIMELINE_PAGE_SIZE;
    const cursor = input.cursor ?? null;
    const cursorAtUs = cursor ? isoUs(cursor.at) : null;
    const cursorIdLower = cursor ? cursor.id.toLowerCase() : null;
    const filter = input.filter;

    const wantManualMeetings = (filter === 'all' || filter === 'meetings' || filter === 'meetings_calls' || filter === 'tasks') && deal.party_erased_at === null;
    const wantManualCalls = (filter === 'all' || filter === 'calls' || filter === 'meetings_calls' || filter === 'tasks') && deal.party_erased_at === null;
    const wantManualNotes = (filter === 'all' || filter === 'notes' || filter === 'tasks') && deal.party_erased_at === null;
    const onlyTaskActivities = filter === 'tasks';
    const wantAiMeetings = (filter === 'all' || filter === 'meetings' || filter === 'meetings_calls' || filter === 'tasks') && ctx.role !== 'viewer';
    const onlyOpenItemAiMeetings = filter === 'tasks';
    const wantBookings = (filter === 'all' || filter === 'meetings' || filter === 'bookings') && ctx.role !== 'viewer';
    const conversationKindFilter: 'all' | 'email' | 'non_email' | null =
      deal.party_erased_at !== null
        ? null
        : filter === 'all' || filter === 'quotes_chats'
          ? 'all'
          : filter === 'emails'
            ? 'email'
            : filter === 'conversations'
              ? 'non_email'
              : null;
    const wantQuotes = filter === 'all' || filter === 'quotes_chats' || filter === 'events';
    const wantSalesOrders = filter === 'all' || filter === 'quotes_chats' || filter === 'events';
    const wantDealLifecycleEvents = filter === 'all' || filter === 'events';
    const wantDealNextStepEvents = filter === 'all' || filter === 'events' || filter === 'tasks';

    const collected: CrmDealTimelineItem[] = [];

    if (wantManualMeetings || wantManualCalls || wantManualNotes) {
      const kinds: CrmActivityKind[] = [];
      if (wantManualMeetings) kinds.push('meeting');
      if (wantManualCalls) kinds.push('call');
      if (wantManualNotes) kinds.push('note');
      let q = ctx.trx
        .selectFrom('ludy_crm.activity_log as a')
        .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.deal_id'))
        .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
        .select([
          'a.id',
          'a.kind',
          'a.channel',
          'a.deal_id',
          'd.title as deal_title',
          'a.party_id',
          'p.name as party_name',
          'a.title',
          utcIsoExpr(sql.ref('a.occurred_at')).as('occurred_at_iso'),
          'a.duration_min',
          'a.attendees',
          'a.outcome',
          'a.summary',
          'a.next_step_text',
          'a.next_step_due_on',
          'a.linked_task_id',
          'a.created_by_user_id',
          utcIsoExpr(sql.ref('a.created_at')).as('created_at_iso'),
          utcIsoExpr(sql.ref('a.updated_at')).as('updated_at_iso'),
        ])
        .where('a.org_id', '=', ctx.orgId)
        .where('a.deal_id', '=', deal.id)
        .where('p.erased_at', 'is', null)
        .where('a.deleted_at', 'is', null)
        .where('a.kind', 'in', kinds);
      if (onlyTaskActivities) {
        q = q.where(sql<boolean>`(a.linked_task_id IS NOT NULL OR (a.next_step_text IS NOT NULL AND a.next_step_text <> ''))`);
      }
      if (cursorAtUs !== null && cursorIdLower !== null) {
        q = q.where(sql<boolean>`(a.occurred_at, a.id) < (${cursorAtUs}::timestamptz, ${cursorIdLower}::uuid)`);
      }
      const activityRows = await q.orderBy('a.occurred_at', 'desc').orderBy('a.id', 'desc').limit(limit + 1).execute();
      const names = await memberNames(ctx, activityRows.map((r) => r.created_by_user_id));
      for (const r of activityRows) {
        collected.push({
          source: 'activity',
          id: r.id,
          at: r.occurred_at_iso,
          activity: toActivityItem(ctx, r, names),
        });
      }
    }

    if (wantAiMeetings) {
      try {
        // The newest meetings linked to the deal, by keyset pages (#9579): the timeline needs the first `limit + 1` that match and come after the cursor, so it asks for the pages below the cursor until it has them
        // (one page when no filter drops a row) instead of filtering the newest 50 after the cap. The source orders by the meeting's own day (started_at, else created_at) and the link id, and so does the cursor.
        // The tasks filter is applied at the source (`onlyOpenItems`), so every row read is a candidate and `limit + 1` rows are all a page needs, as without a filter.
        const pageSize = Math.min(MEETING_LINK_PAGE, limit + 1);
        const matchingAi: Array<{ m: MeetingOfTarget; at: string }> = [];
        let before: { at: string; linkId: string } | undefined = cursor ? { at: isoUs(cursor.at), linkId: cursor.id.toLowerCase() } : undefined;
        for (let page = 0; page < AI_MEETING_PAGES_MAX; page += 1) {
          const res = await ctx.query<MeetingOfTarget[]>('meetings.link.by_target', {
            kind: 'deal',
            targetId: deal.id,
            limit: pageSize,
            keyset: before === undefined ? {} : { before },
            // The tasks filter keeps only meetings with an open item: the source drops the others, so no page is spent on a meeting that is then dropped (#12260).
            ...(onlyOpenItemAiMeetings ? { onlyOpenItems: true } : {}),
          });
          if (res.status !== 'ok') break;
          for (const m of res.value) {
            // The source already kept only meetings with an open item; this stays as a guard for an answer that did not apply the filter.
            if (onlyOpenItemAiMeetings && (m.openItems ?? 0) <= 0) continue;
            // `sortAt` is the source's own key; an answer without it (an older server) falls back to the start time, then the deal's day, as before.
            const at = m.sortAt !== undefined ? isoUs(m.sortAt) : m.startedAt ? isoUs(m.startedAt) : deal.created_at_iso;
            if (isBeforeCursor(at, m.linkId, cursor)) matchingAi.push({ m, at });
          }
          const last = res.value[res.value.length - 1];
          if (matchingAi.length > limit || res.value.length < pageSize || last === undefined || last.sortAt === undefined) break;
          before = { at: last.sortAt, linkId: last.linkId.toLowerCase() };
        }
        matchingAi.sort((a, b) => {
          if (a.at !== b.at) return b.at < a.at ? -1 : 1;
          if (a.m.linkId === b.m.linkId) return 0;
          return b.m.linkId < a.m.linkId ? -1 : 1;
        });
        matchingAi.splice(limit + 1);
        for (const { m, at } of matchingAi) {
          collected.push({
            source: 'ai_meeting',
            id: m.linkId,
            at,
            meetingId: m.meetingId,
            title: m.title,
            status: m.status,
            visibility: m.visibility,
            startedAt: m.startedAt,
            decisions: m.decisions ?? 0,
            openItems: m.openItems ?? 0,
          });
        }
      } catch (err) {
        if (!(err instanceof DomainError && (err.code === 'FORBIDDEN' || err.code === 'MODULE_OFF'))) {
          throw err;
        }
      }
    }

    if (wantBookings) {
      const managesAll = ctx.role === 'owner' || ctx.role === 'admin';
      let bq = ctx.trx
        .selectFrom('ludy_crm.booking as b')
        .innerJoin('ludy_crm.event_type as e', (j) => j.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.event_type_id'))
        .innerJoin('ludy_kernel.calendar_event as ev', (j) => j.onRef('ev.org_id', '=', 'b.org_id').onRef('ev.id', '=', 'b.calendar_event_id'))
        .select([
          'b.id',
          'b.status',
          utcIsoExpr(sql.ref('b.starts_at')).as('starts_at_iso'),
          utcIsoExpr(sql.ref('b.ends_at')).as('ends_at_iso'),
          'b.visitor_name',
          'e.title as event_title',
        ])
        .where('b.org_id', '=', ctx.orgId)
        .where('b.deal_id', '=', deal.id)
        .where('b.status', 'in', [...CRM_TIMELINE_BOOKING_STATUSES]);

      if (!managesAll) {
        bq = bq.where((eb) =>
          eb.or([
            eb('e.host_user_id', '=', userId),
            eb('ev.user_id', '=', userId),
            sql<boolean>`EXISTS (SELECT 1 FROM ludy_kernel.calendar_event h WHERE h.org_id = b.org_id AND h.id = ANY (b.hold_event_ids) AND h.user_id = ${userId})`,
          ]),
        );
      }
      if (cursorAtUs !== null && cursorIdLower !== null) {
        bq = bq.where(sql<boolean>`(b.starts_at, b.id) < (${cursorAtUs}::timestamptz, ${cursorIdLower}::uuid)`);
      }
      const bookingRows = await bq.orderBy('b.starts_at', 'desc').orderBy('b.id', 'desc').limit(limit + 1).execute();
      for (const b of bookingRows) {
        collected.push({
          source: 'booking',
          id: b.id,
          at: b.starts_at_iso,
          bookingId: b.id,
          status: b.status as CrmTimelineBookingStatus,
          eventTitle: b.event_title,
          startsAt: b.starts_at_iso,
          endsAt: b.ends_at_iso,
          visitorName: b.visitor_name,
        });
      }
    }

    if (conversationKindFilter !== null) {
      const keepId = deal.party_duplicate_of ?? deal.party_id;
      const convKindSql =
        conversationKindFilter === 'email'
          ? sql`AND c.kind = 'email'`
          : conversationKindFilter === 'non_email'
            ? sql`AND c.kind <> 'email'`
            : sql``;
      const convCursorFilter =
        cursorAtUs !== null && cursorIdLower !== null
          ? sql`AND (coalesce(c.last_message_at, c.opened_at), c.id) < (${cursorAtUs}::timestamptz, ${cursorIdLower}::uuid)`
          : sql``;
      const { rows: convRows } = await sql<{
        id: string;
        kind: string;
        status: string;
        provider: string;
        display_name: string;
        at_iso: string;
        last_message_at_iso: string | null;
      }>`
        SELECT c.id,
               c.kind,
               c.status,
               cc.provider,
               cc.display_name,
               ${utcIsoExpr(sql`coalesce(c.last_message_at, c.opened_at)`)} AS at_iso,
               ${nullableUtcIsoExpr(sql.ref('c.last_message_at'))} AS last_message_at_iso
        FROM ludy_kernel.conversation c
        JOIN ludy_kernel.channel_connection cc
          ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.party_id IS NOT NULL
          ${convKindSql}
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.party p
            LEFT JOIN ludy_kernel.party kp ON kp.org_id = p.org_id AND kp.id = coalesce(p.duplicate_of, p.id)
            LEFT JOIN ludy_kernel.party co ON co.org_id = kp.org_id AND co.id = kp.company_id
            WHERE p.org_id = c.org_id AND p.id = c.party_id
              AND p.erased_at IS NULL
              AND kp.erased_at IS NULL
              AND (kp.id = ${keepId}::uuid OR coalesce(co.duplicate_of, co.id) = ${keepId}::uuid)
          )
          AND (c.opened_at >= ${deal.created_at_iso}::timestamptz OR c.last_message_at >= ${deal.created_at_iso}::timestamptz)
          ${convCursorFilter}
        ORDER BY coalesce(c.last_message_at, c.opened_at) DESC, c.id DESC
        LIMIT ${limit + 1}
      `.execute(ctx.trx);

      for (const c of convRows) {
        collected.push({
          source: 'conversation',
          id: c.id,
          at: c.at_iso,
          conversationId: c.id,
          kind: c.kind as 'comment_thread' | 'direct' | 'email' | 'lead',
          status: c.status as 'new' | 'pending' | 'resolved',
          channelProvider: c.provider,
          channelName: c.display_name,
          lastMessageAt: c.last_message_at_iso,
        });
      }
    }

    if (wantQuotes) {
      let qq = ctx.trx
        .selectFrom('ludy_crm.quote')
        .select([
          'id',
          'number',
          'revision',
          'status',
          'total',
          'valid_until',
          utcIsoExpr(sql`coalesce(decided_at, sent_at, created_at)`).as('at_iso'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('deal_id', '=', deal.id);
      if (cursorAtUs !== null && cursorIdLower !== null) {
        qq = qq.where(sql<boolean>`(coalesce(decided_at, sent_at, created_at), id) < (${cursorAtUs}::timestamptz, ${cursorIdLower}::uuid)`);
      }
      const quoteRows = await qq
        .orderBy(sql`coalesce(decided_at, sent_at, created_at)`, 'desc')
        .orderBy('id', 'desc')
        .limit(limit + 1)
        .execute();
      for (const q of quoteRows) {
        collected.push({
          source: 'quote',
          id: q.id,
          at: q.at_iso,
          quoteId: q.id,
          number: q.number,
          revision: q.revision,
          status: q.status,
          total: String(q.total),
          validUntil: day(q.valid_until) ?? String(q.valid_until),
        });
      }
    }

    if (wantSalesOrders) {
      let oq = ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select([
          'id',
          'number',
          'status',
          'total',
          'order_date',
          utcIsoExpr(sql`coalesce(cancelled_at, confirmed_at, created_at)`).as('at_iso'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('deal_id', '=', deal.id);
      if (cursorAtUs !== null && cursorIdLower !== null) {
        oq = oq.where(sql<boolean>`(coalesce(cancelled_at, confirmed_at, created_at), id) < (${cursorAtUs}::timestamptz, ${cursorIdLower}::uuid)`);
      }
      const orderRows = await oq
        .orderBy(sql`coalesce(cancelled_at, confirmed_at, created_at)`, 'desc')
        .orderBy('id', 'desc')
        .limit(limit + 1)
        .execute();
      for (const o of orderRows) {
        collected.push({
          source: 'sales_order',
          id: o.id,
          at: o.at_iso,
          orderId: o.id,
          number: o.number,
          status: o.status,
          total: String(o.total),
          orderDate: day(o.order_date) ?? String(o.order_date),
        });
      }
    }

    if (wantDealLifecycleEvents) {
      const createdId = deterministicEventId('deal.created', deal.id);
      if (isBeforeCursor(deal.created_at_iso, createdId, cursor)) {
        collected.push({
          source: 'deal_event',
          id: createdId,
          at: deal.created_at_iso,
          eventKind: 'deal.created',
          stageKind: null,
          stageName: null,
          lostReason: null,
          nextStepReason: null,
          closedReason: null,
        });
      }
      if (deal.closed_at_iso !== null && (deal.stage_kind === 'won' || deal.stage_kind === 'lost')) {
        const eventKind = deal.stage_kind === 'won' ? 'deal.won' : 'deal.lost';
        const closedId = deterministicEventId(eventKind, deal.id);
        if (isBeforeCursor(deal.closed_at_iso, closedId, cursor)) {
          collected.push({
            source: 'deal_event',
            id: closedId,
            at: deal.closed_at_iso,
            eventKind,
            stageKind: deal.stage_kind as DealStageKind,
            stageName: deal.stage_name,
            lostReason: deal.stage_kind === 'lost' ? deal.lost_reason : null,
            nextStepReason: null,
            closedReason: null,
          });
        }
      }
    }

    if (wantDealNextStepEvents) {
      // Fetch raised and resolved step milestones independently so deterministic event ID ties and long histories never truncate older events.
      const raisedRows =
        cursorAtUs === null
          ? await sql<{ id: string; reason: string; at_iso: string }>`
              SELECT id, reason, ${utcIsoExpr(sql.ref('raised_at'))} AS at_iso
              FROM ludy_crm.deal_next_step
              WHERE org_id = ${ctx.orgId}::uuid AND deal_id = ${deal.id}::uuid
              ORDER BY raised_at DESC, id DESC
              LIMIT ${limit + 1}
            `.execute(ctx.trx)
          : await sql<{ id: string; reason: string; at_iso: string }>`
              (
                SELECT id, reason, ${utcIsoExpr(sql.ref('raised_at'))} AS at_iso
                FROM ludy_crm.deal_next_step
                WHERE org_id = ${ctx.orgId}::uuid AND deal_id = ${deal.id}::uuid
                  AND raised_at = ${cursorAtUs}::timestamptz
              )
              UNION ALL
              (
                SELECT id, reason, ${utcIsoExpr(sql.ref('raised_at'))} AS at_iso
                FROM ludy_crm.deal_next_step
                WHERE org_id = ${ctx.orgId}::uuid AND deal_id = ${deal.id}::uuid
                  AND raised_at < ${cursorAtUs}::timestamptz
                ORDER BY raised_at DESC, id DESC
                LIMIT ${limit + 1}
              )
            `.execute(ctx.trx);

      for (const step of raisedRows.rows) {
        const raisedId = deterministicEventId('deal.next_step_raised', step.id);
        if (isBeforeCursor(step.at_iso, raisedId, cursor)) {
          collected.push({
            source: 'deal_event',
            id: raisedId,
            at: step.at_iso,
            eventKind: 'deal.next_step_raised',
            stageKind: null,
            stageName: null,
            lostReason: null,
            nextStepReason: step.reason as DealNextStepReason,
            closedReason: null,
          });
        }
      }

      const resolvedRows =
        cursorAtUs === null
          ? await sql<{ id: string; reason: string; closed_reason: string | null; at_iso: string }>`
              SELECT id, reason, closed_reason, ${utcIsoExpr(sql.ref('resolved_at'))} AS at_iso
              FROM ludy_crm.deal_next_step
              WHERE org_id = ${ctx.orgId}::uuid AND deal_id = ${deal.id}::uuid
                AND resolved_at IS NOT NULL
              ORDER BY resolved_at DESC, id DESC
              LIMIT ${limit + 1}
            `.execute(ctx.trx)
          : await sql<{ id: string; reason: string; closed_reason: string | null; at_iso: string }>`
              (
                SELECT id, reason, closed_reason, ${utcIsoExpr(sql.ref('resolved_at'))} AS at_iso
                FROM ludy_crm.deal_next_step
                WHERE org_id = ${ctx.orgId}::uuid AND deal_id = ${deal.id}::uuid
                  AND resolved_at = ${cursorAtUs}::timestamptz
              )
              UNION ALL
              (
                SELECT id, reason, closed_reason, ${utcIsoExpr(sql.ref('resolved_at'))} AS at_iso
                FROM ludy_crm.deal_next_step
                WHERE org_id = ${ctx.orgId}::uuid AND deal_id = ${deal.id}::uuid
                  AND resolved_at < ${cursorAtUs}::timestamptz
                ORDER BY resolved_at DESC, id DESC
                LIMIT ${limit + 1}
              )
            `.execute(ctx.trx);

      for (const step of resolvedRows.rows) {
        const resolvedId = deterministicEventId('deal.next_step_resolved', step.id);
        if (isBeforeCursor(step.at_iso, resolvedId, cursor)) {
          collected.push({
            source: 'deal_event',
            id: resolvedId,
            at: step.at_iso,
            eventKind: 'deal.next_step_resolved',
            stageKind: null,
            stageName: null,
            lostReason: null,
            nextStepReason: step.reason as DealNextStepReason,
            closedReason: step.closed_reason as 'deal_edited' | 'deal_moved' | 'deal_closed' | 'quote_decided' | null,
          });
        }
      }
    }

    collected.sort((a, b) => {
      if (a.at !== b.at) return b.at < a.at ? -1 : 1;
      if (a.id === b.id) return 0;
      return b.id < a.id ? -1 : 1;
    });

    const hasMore = collected.length > limit;
    const items = collected.slice(0, limit);
    const last = items[items.length - 1];
    return zCrmDealTimeline.parse({
      items,
      nextCursor: hasMore && last ? { at: last.at, id: last.id } : null,
    });
  },
});

export const activityCommands = [activityCreate, activityUpdate, activityDelete];
export const activityQueries = [partyActivityList, dealTimeline];
