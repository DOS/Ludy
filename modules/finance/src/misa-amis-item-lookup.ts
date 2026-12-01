// SPDX-License-Identifier: AGPL-3.0-only
// Browsing the items of a MISA connection's catalogue to pick its default item (#4153, follow-up of S3b #4124 of #4103; plan accounting-software-sync.md step 5).
// The access code is sealed and only the worker opens it, so the API never reads the catalogue: a person asks, the worker reads the item catalogue in its memory and records the active entries for that person to
// pick from, and the list is emptied when they close it, after 10 minutes, or when the connection is disconnected. It sits on the connection row (no new table), and nothing of it is audited, put in an event, a job or a log.
// - finance.misa_amis_item_lookup.request (owners and admins; R2 external): files the request in the member's own name and queues the worker's job. A second press for the same term within a minute of one that still waits returns it; any other press by that member on that connection within a minute of their last request is refused (RATE_LIMITED, rule misa_item_lookup_busy).
// - finance.misa_amis_item_lookup.target (system; query): what the worker needs for one connection, or why it must not read.
// - finance.misa_amis_item_lookup.record (system only): the list, or a fixed reason, for the request the worker took.
// - finance.misa_amis_item_lookup.get (owners and admins; query): the state of the signed-in member's own list and the list once it is there; another member's list is never shown.
// - finance.misa_amis_item_lookup.close (owners and admins): empties the member's own list.
// - finance.misa_amis_item_lookup.expire (system only): empties every list of the org that is past its time (the delayed job queued with each request, and any request, record or close does the same first).
// The audit detail of each is booleans and a fixed code, never an entry. `record`'s input holds the entries, so its audit row's `input_sha256` is a SHA-256 of that input (a hash, not a name).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  MISA_AMIS_ITEM_LOOKUP_TTL_MS,
  zId,
  zMisaAmisItemLookupAsk,
  zMisaAmisItemLookupList,
  zMisaAmisItemLookupRecord,
  zMisaAmisItemLookupRequest,
  type MisaAmisItemLookup,
  type MisaAmisItemLookupQueued,
  type MisaAmisProduct,
} from '@ludy/kernel-contract';
import type { Database, MemberRole } from '@ludy/db';
import type { Transaction } from 'kysely';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export const MISA_AMIS_ITEM_LOOKUP_REQUESTED = 'finance.misa_amis_item_lookup.requested';

// A press while the same member's request for the same term still waits and is younger than this returns that request and queues nothing (a lost job must not block the connection: later than that a press asks again).
// Any other press by that member on that connection within this long of their last real request is refused (rule `misa_item_lookup_busy`): each request is one read of the firm's catalogue by MISA's own rate.
const RUNNING_MS = 60 * 1000;

const iso = (value: Date | string): string => new Date(value).toISOString();

const EMPTY_VIEW: MisaAmisItemLookup = { state: 'none', failure: null, term: null, other: false, items: [], truncated: false };

// Every lookup column emptied: no list, no request, no reason, no term.
const CLEARED = {
  item_lookup_state: null,
  item_lookup_term: null,
  item_lookup_requested_by: null,
  item_lookup_requested_at: null,
  item_lookup_expires_at: null,
  item_lookup_failure: null,
  item_lookup_result: null,
} as const;

/** Empties every list of the org whose time is up (the guard lets an owner, an admin and the worker alike empty). Returns how many it emptied. */
async function clearExpired(trx: Transaction<Database>, orgId: string, now: Date): Promise<number> {
  const rows = await trx
    .updateTable('ludy_finance.misa_amis_connection')
    .set(CLEARED)
    .where('org_id', '=', orgId)
    .where('item_lookup_state', 'is not', null)
    .where('item_lookup_expires_at', '<=', now)
    .returning('id')
    .execute();
  return rows.length;
}

export const misaAmisItemLookupRequest = defineCommand({
  name: 'finance.misa_amis_item_lookup.request',
  input: zMisaAmisItemLookupRequest,
  // The event it emits starts a job that calls MISA with the org's sealed access code: it derives R2 external (plan section 4.7), though the call only reads (catalogue pages).
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.misa_amis_connection', id: input.id }),
  handler: async (ctx, input): Promise<MisaAmisItemLookupQueued> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ một người dùng mới mở được danh sách mặt hàng của MISA');
    const by = ctx.actor.userId;
    await clearExpired(ctx.trx, ctx.orgId, ctx.now);
    const conn = await ctx.trx
      .selectFrom('ludy_finance.misa_amis_connection')
      .select(['id', 'channel_connection_id', 'item_lookup_state', 'item_lookup_term', 'item_lookup_requested_by', 'item_lookup_requested_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!conn) throw new DomainError('MISA_AMIS_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối MISA AMIS này');
    const channel = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select(['status']).where('org_id', '=', ctx.orgId).where('id', '=', conn.channel_connection_id).executeTakeFirst();
    if (!channel || channel.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kết nối này không còn hoạt động, hãy kết nối lại');
    const term = input.term ?? null;
    // The same member's request that still waits, for the same term, is the running one.
    if (
      conn.item_lookup_state === 'requested' &&
      conn.item_lookup_requested_by === by &&
      conn.item_lookup_requested_at !== null &&
      ctx.now.getTime() - new Date(conn.item_lookup_requested_at).getTime() < RUNNING_MS &&
      (conn.item_lookup_term ?? null) === term
    ) {
      ctx.audit({ requested: false, running: true });
      return { queued: false, running: true };
    }
    // One real request a minute per member and connection, whatever the term (closing the list does not reset it: the audit rows of the earlier requests are the count). A press that only returned the waiting request is not one.
    const recent = await ctx.trx
      .selectFrom('ludy_kernel.audit_event')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', 'finance.misa_amis_item_lookup.request')
      .where('actor_id', '=', by)
      .where('target_id', '=', input.id)
      .where('outcome', '=', 'ok')
      .where('occurred_at', '>', new Date(ctx.now.getTime() - RUNNING_MS))
      .where(sql<boolean>`detail ->> 'requested' = 'true'`)
      .limit(1)
      .executeTakeFirst();
    if (recent) throw new DomainError('RATE_LIMITED', 429, 'Bạn vừa yêu cầu danh sách mặt hàng, hãy thử lại sau một phút', { rule: 'misa_item_lookup_busy', retryAfterSeconds: 60 });
    // One list at a time per connection: a new request replaces whatever list is there, another member's included.
    await ctx.trx
      .updateTable('ludy_finance.misa_amis_connection')
      .set({
        item_lookup_state: 'requested',
        item_lookup_term: term,
        item_lookup_requested_by: by,
        item_lookup_requested_at: ctx.now,
        item_lookup_expires_at: new Date(ctx.now.getTime() + MISA_AMIS_ITEM_LOOKUP_TTL_MS),
        item_lookup_failure: null,
        item_lookup_result: null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();
    await ctx.emit(MISA_AMIS_ITEM_LOOKUP_REQUESTED, { connection_id: input.id });
    ctx.audit({ requested: true, running: false });
    return { queued: true, running: false };
  },
});

// What the worker needs to read one connection's items, or why it must not: a connection that is gone or whose channel is no longer active, a request that is not waiting (answered by an earlier run of the same job,
// closed, or past its time) is left alone. The company code is the opaque one MISA is told (not a secret); it reaches the worker and nothing else.
export type MisaAmisItemLookupTarget =
  | { action: 'none'; reason: 'not_found' | 'not_active' | 'not_requested' }
  | { action: 'lookup'; id: string; product: MisaAmisProduct; channelConnectionId: string; orgCompanyCode: string; requestedAt: string; term: string | null };

export const misaAmisItemLookupTarget = defineQuery({
  name: 'finance.misa_amis_item_lookup.target',
  input: z.strictObject({ id: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<MisaAmisItemLookupTarget> => {
    const row = await ctx.trx
      .selectFrom('ludy_finance.misa_amis_connection as c')
      .innerJoin('ludy_kernel.channel_connection as ch', (join) => join.onRef('ch.org_id', '=', 'c.org_id').onRef('ch.id', '=', 'c.channel_connection_id'))
      .select(['c.id', 'c.product', 'c.channel_connection_id', 'c.org_company_code', 'c.item_lookup_state', 'c.item_lookup_term', 'c.item_lookup_requested_at', 'c.item_lookup_expires_at', 'ch.status'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.id)
      .executeTakeFirst();
    if (!row) return { action: 'none', reason: 'not_found' };
    if (row.status !== 'active') return { action: 'none', reason: 'not_active' };
    if (row.item_lookup_state !== 'requested' || row.item_lookup_requested_at === null || row.item_lookup_expires_at === null || new Date(row.item_lookup_expires_at).getTime() <= Date.now()) {
      return { action: 'none', reason: 'not_requested' };
    }
    return {
      action: 'lookup',
      id: row.id,
      product: row.product,
      channelConnectionId: row.channel_connection_id,
      orgCompanyCode: row.org_company_code,
      requestedAt: iso(row.item_lookup_requested_at),
      term: row.item_lookup_term,
    };
  },
});

export const misaAmisItemLookupRecord = defineCommand({
  name: 'finance.misa_amis_item_lookup.record',
  input: zMisaAmisItemLookupRecord,
  // The entries are the firm's own catalogue text, held until the list is closed or expires; no voucher, no money, no credential.
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'finance.misa_amis_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    await clearExpired(ctx.trx, ctx.orgId, ctx.now);
    const row = await ctx.trx
      .selectFrom('ludy_finance.misa_amis_connection')
      .select(['item_lookup_state', 'item_lookup_requested_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    // A connection closed while the list was read, a list the person closed or that expired, an answer another run already recorded, or a request filed again since this run took it: nothing to record.
    if (!row || row.item_lookup_state !== 'requested' || row.item_lookup_requested_at === null || iso(row.item_lookup_requested_at) !== input.requestedAt) return { recorded: false };
    if (input.state === 'ready' && (input.failure !== null || input.list === null)) throw new DomainError('MISA_AMIS_ITEM_LOOKUP_INVALID', 422, 'Một danh sách thành công cần danh sách và không có lý do lỗi');
    if (input.state === 'failed' && (input.failure === null || input.list !== null)) throw new DomainError('MISA_AMIS_ITEM_LOOKUP_INVALID', 422, 'Một lần đọc lỗi cần một lý do và không có danh sách');
    await ctx.trx
      .updateTable('ludy_finance.misa_amis_connection')
      .set({ item_lookup_state: input.state, item_lookup_failure: input.failure, item_lookup_result: input.list === null ? null : JSON.stringify(input.list) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ state: input.state, failure: input.failure });
    return { recorded: true };
  },
});

export const misaAmisItemLookupGet = defineQuery({
  name: 'finance.misa_amis_item_lookup.get',
  input: zMisaAmisItemLookupAsk,
  access: MANAGERS,
  handler: async (ctx, input): Promise<MisaAmisItemLookup> => {
    const row = await ctx.trx
      .selectFrom('ludy_finance.misa_amis_connection')
      .select(['item_lookup_state', 'item_lookup_term', 'item_lookup_requested_by', 'item_lookup_expires_at', 'item_lookup_failure', 'item_lookup_result'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    // No list, or one past its time (it is emptied by the next request, close or expiry, and is not shown meanwhile).
    if (!row || row.item_lookup_state === null || row.item_lookup_expires_at === null || new Date(row.item_lookup_expires_at).getTime() <= Date.now()) return EMPTY_VIEW;
    // The list is private to the member who asked: another member's is told as such and nothing of it is shown.
    if (ctx.actor.type !== 'user' || row.item_lookup_requested_by !== ctx.actor.userId) return { ...EMPTY_VIEW, other: true };
    const parsed = row.item_lookup_state === 'ready' ? zMisaAmisItemLookupList.safeParse(row.item_lookup_result) : null;
    // A stored list that is not the shape the worker records was changed outside the command: it is not shown.
    if (row.item_lookup_state === 'ready' && !parsed?.success) return EMPTY_VIEW;
    return {
      state: row.item_lookup_state,
      failure: row.item_lookup_failure,
      term: row.item_lookup_term,
      other: false,
      items: parsed?.success ? parsed.data.items : [],
      truncated: parsed?.success ? parsed.data.truncated : false,
    };
  },
});

export const misaAmisItemLookupClose = defineCommand({
  name: 'finance.misa_amis_item_lookup.close',
  input: zMisaAmisItemLookupAsk,
  // Empties columns of the connection row: no voucher, no money, nothing sent.
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.misa_amis_connection', id: input.id }),
  handler: async (ctx, input): Promise<{ closed: boolean }> => {
    await clearExpired(ctx.trx, ctx.orgId, ctx.now);
    const row = await ctx.trx
      .selectFrom('ludy_finance.misa_amis_connection')
      .select(['item_lookup_state', 'item_lookup_requested_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    // Only the member's own list (or one whose asker has left the org) is theirs to close; another member's is left as it is.
    const mine = ctx.actor.type === 'user' && (row?.item_lookup_requested_by === ctx.actor.userId || row?.item_lookup_requested_by === null);
    if (!row || row.item_lookup_state === null || !mine) {
      ctx.audit({ closed: false });
      return { closed: false };
    }
    await ctx.trx.updateTable('ludy_finance.misa_amis_connection').set(CLEARED).where('org_id', '=', ctx.orgId).where('id', '=', input.id).execute();
    ctx.audit({ closed: true });
    return { closed: true };
  },
});

export const misaAmisItemLookupExpire = defineCommand({
  name: 'finance.misa_amis_item_lookup.expire',
  // It empties a list of the firm's catalogue item names that a person asked for and that is past its 10 minutes: it must run while Finance is switched off too, or the names would stay in the database (a reviewed addition to the app gate's list).
  runsWhenOff: 'empties lists of MISA catalogue item names past their 10 minutes while the app is off',
  input: z.strictObject({}),
  // The delayed job queued with each request: empties the lists of the org that are past their time. No voucher, no money, nothing sent.
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ expired: number }> => {
    const expired = await clearExpired(ctx.trx, ctx.orgId, ctx.now);
    ctx.audit({ expired: expired > 0 });
    return { expired };
  },
});

export const misaAmisItemLookupCommands = [misaAmisItemLookupRequest, misaAmisItemLookupRecord, misaAmisItemLookupClose, misaAmisItemLookupExpire];
export const misaAmisItemLookupQueries = [misaAmisItemLookupTarget, misaAmisItemLookupGet];
