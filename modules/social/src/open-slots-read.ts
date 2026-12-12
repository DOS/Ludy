// SPDX-License-Identifier: AGPL-3.0-only
// The open slots of one channel's queue in a range (#1158), as one function so the calendar's read (`social.queue.open_slots`) and the campaign pack's MCP read (`social.mcp.queue_slots`, #8177) give the same answer
// under their own access lists: a query that calls another through `ctx.query` is checked against the other's access list again, which a grant would fail, so both call this.
import { sql } from 'kysely';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { channelNotAllowed, channelScope, mayUse } from './channel-access.ts';
import { openSlots, type QueueSpec } from './domain/queue.ts';
import { takenSlots } from './variants.ts';

// The most days and slots one open-slots answer covers (#1158): a month view's month.
export const OPEN_SLOT_DAYS = 31;
export const OPEN_SLOT_LIMIT = 500;

export interface OpenSlotsAnswer {
  connectionId: string;
  timeZone: string | null;
  paused: boolean;
  slots: Array<{ at: string; labelId: string | null; label: string | null }>;
  capped: boolean;
}

// Only a channel the caller may use (#1081); a channel with no queue, or of another org, answers no slots.
export async function readOpenSlots(ctx: QueryContext, input: { connectionId: string; from: string; to: string }): Promise<OpenSlotsAnswer> {
  // The range is bounded here too, not only by the callers' input schemas: a later caller cannot ask for more than a month.
  const start = Date.parse(input.from);
  const end = Date.parse(input.to);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start || end - start > OPEN_SLOT_DAYS * 86_400_000) throw new DomainError('VALIDATION', 422, `Khoảng thời gian phải dài tối đa ${OPEN_SLOT_DAYS} ngày`);
  if (!mayUse(await channelScope(ctx), input.connectionId)) throw channelNotAllowed([input.connectionId]);
  const queue = await ctx.trx
    .selectFrom('ludy_social.queue')
    .select(['id', 'time_zone', 'paused'])
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', input.connectionId)
    .executeTakeFirst();
  if (!queue) return { connectionId: input.connectionId, timeZone: null, paused: false, slots: [], capped: false };
  const rows = await ctx.trx
    .selectFrom('ludy_social.queue_slot as s')
    .leftJoin('ludy_social.label as l', (j) => j.onRef('l.org_id', '=', 's.org_id').onRef('l.id', '=', 's.label_id'))
    .select(['s.weekday', 's.minute', 's.label_id', 'l.name as label_name'])
    .where('s.org_id', '=', ctx.orgId)
    .where('s.queue_id', '=', queue.id)
    .where('s.active', '=', true)
    .execute();
  const spec: QueueSpec = { timeZone: queue.time_zone, slots: rows.map((s) => ({ weekday: s.weekday, minute: s.minute, labelId: s.label_id })) };
  const names = new Map(rows.filter((r) => r.label_id !== null).map((r) => [r.label_id as string, r.label_name]));
  const taken = await takenSlots(ctx.trx, ctx.orgId, input.connectionId);
  const clock = await sql<{ now: Date }>`SELECT pg_catalog.now() AS now`.execute(ctx.trx);
  const from = Math.max(Date.parse(input.from), (clock.rows[0]?.now ?? new Date()).getTime());
  const open = openSlots(spec, from, Date.parse(input.to), taken, OPEN_SLOT_LIMIT + 1);
  return {
    connectionId: input.connectionId,
    timeZone: queue.time_zone,
    paused: queue.paused,
    slots: open.slice(0, OPEN_SLOT_LIMIT).map((e) => ({ at: new Date(e.at).toISOString(), labelId: e.labelId, label: e.labelId === null ? null : (names.get(e.labelId) ?? null) })),
    capped: open.length > OPEN_SLOT_LIMIT,
  };
}
