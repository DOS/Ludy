// Channel sets for the composer (#774, research §2: Postiz's "sets and signatures"; signatures are snippets, #584): a
// saved group of channels, picked in one click and still editable after. Owners and admins save and remove them;
// everyone reads. A channel disconnected later drops out of its sets when they are read.
import { sql } from 'kysely';
import { z } from 'zod';
import { SOCIAL_QUEUE_SLOTS_MAX, zId } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { channelScope, mayUse, refuseChannels } from './channel-access.ts';
import { isProvider } from './domain/channels.ts';
import { isValidTimeZone } from './domain/queue.ts';
import { SLOT_FREED } from './variants.ts';
import { writeQueue } from './posts.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
export const CHANNEL_SET_MAX = 20;
// The most sets an org keeps.
export const CHANNEL_SETS_MAX = 50;

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

export const channelSetSave = defineCommand({
  name: 'social.channel_set.save',
  input: z.strictObject({
    // Absent: a new set.
    setId: zId.optional(),
    name: z.string().trim().min(1).max(80),
    connectionIds: z.array(zId).min(1).max(CHANNEL_SET_MAX),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const ids = [...new Set(input.connectionIds.map((id) => id.toLowerCase()))];
    const setId = input.setId?.toLowerCase();
    const live = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .where('status', '<>', 'revoked')
      .execute();
    if (live.length !== ids.length) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Có kênh không tồn tại hoặc đã ngắt kết nối');
    const name = input.name.replace(/\s+/g, ' ');
    // One save at a time per org, so the name check and the count below hold against saves at the same moment.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_social.channel_set:${ctx.orgId}`}))`.execute(ctx.trx);
    const clash = await ctx.trx
      .selectFrom('ludy_social.channel_set')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      // lower() on both sides, so the check agrees with the unique index whatever the collation.
      .where((w) => w(w.fn('lower', ['name']), '=', w.fn('lower', [w.val(name)])))
      .executeTakeFirst();
    if (clash && clash.id !== setId) throw new DomainError('CHANNEL_SET_NAME_TAKEN', 409, 'Đã có bộ kênh tên này');
    const had = setId
      ? (await ctx.trx.selectFrom('ludy_social.channel_set').select('connection_ids').where('org_id', '=', ctx.orgId).where('id', '=', setId).forUpdate().executeTakeFirst())?.connection_ids
      : undefined;
    const values = { name, connection_ids: ids, updated_by: userId, updated_at: ctx.now };
    if (setId) {
      const done = await ctx.trx
        .updateTable('ludy_social.channel_set')
        .set(values)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', setId)
        .returning(['queue_time_zone', 'queue_slots'])
        .executeTakeFirst();
      if (!done) throw new DomainError('CHANNEL_SET_NOT_FOUND', 404, 'Không tìm thấy bộ kênh này');
      // Lock the union of removed followers and live added channels in connection_id order before modifying any queue
      // row, so concurrent channelSetSave and channelSetSetQueue calls over overlapping channels never deadlock.
      const toRelease = (
        await ctx.trx
          .selectFrom('ludy_social.queue')
          .select('channel_connection_id')
          .where('org_id', '=', ctx.orgId)
          .where('inherit_set_id', '=', setId)
          .where('channel_connection_id', 'not in', ids)
          .execute()
      ).map((r) => r.channel_connection_id);
      const added = ids.filter((id) => !(had ?? []).includes(id));
      const shared = sharedQueueOf(done);
      const liveAdded = shared && added.length > 0 ? await liveUsableConnections(ctx, added) : [];
      await ensureQueues(ctx.trx, ctx.orgId, liveAdded, shared?.timeZone ?? 'UTC');
      await lockQueuesOrdered(ctx.trx, ctx.orgId, [...toRelease, ...liveAdded]);
      if (toRelease.length > 0) {
        await ctx.trx
          .updateTable('ludy_social.queue')
          .set({ inherit_set_id: null })
          .where('org_id', '=', ctx.orgId)
          .where('inherit_set_id', '=', setId)
          .where('channel_connection_id', 'in', toRelease)
          .execute();
      }
      const synced = shared && liveAdded.length > 0 ? await syncSetQueue(ctx, setId, liveAdded, shared) : null;
      ctx.audit({ set_id: setId, channels: ids.length, ...(synced ? { following: synced.following.length } : {}) });
      return { setId };
    }
    const count = await ctx.trx.selectFrom('ludy_social.channel_set').select((e) => e.fn.countAll<string>().as('n')).where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (Number(count?.n ?? 0) >= CHANNEL_SETS_MAX) throw new DomainError('CHANNEL_SETS_FULL', 409, `Mỗi tổ chức lưu tối đa ${CHANNEL_SETS_MAX} bộ kênh`);
    const row = await ctx.trx
      .insertInto('ludy_social.channel_set')
      .values({ org_id: ctx.orgId, ...values, created_at: ctx.now })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ set_id: row.id, channels: ids.length });
    return { setId: row.id };
  },
});

export const channelSetRemove = defineCommand({
  name: 'social.channel_set.remove',
  input: z.strictObject({ setId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const setId = input.setId.toLowerCase();
    // The set row first (the lock order of set_queue and save), then its channels keep the slots they have, as their
    // own (#9256).
    const done = await ctx.trx.deleteFrom('ludy_social.channel_set').where('org_id', '=', ctx.orgId).where('id', '=', setId).executeTakeFirst();
    await releaseSetFollowers(ctx.trx, ctx.orgId, setId);
    ctx.audit({ set_id: setId });
    return { setId, removed: Number(done.numDeletedRows) > 0 };
  },
});

export interface SharedQueue {
  timeZone: string;
  slots: { weekday: number; minute: number }[];
}

export interface ChannelSet {
  id: string;
  name: string;
  // Its channels still connected, in the order saved.
  connectionIds: string[];
  updatedAt: string;
  // The set's shared queue (#9256), or null; following: its channels whose queue follows it.
  queue: SharedQueue | null;
  following: string[];
}

// The org's sets by name, each with the channels still connected.
export const channelSetList = defineQuery({
  name: 'social.channel_set.list',
  input: z.object({}),
  access: ALL,
  handler: async (ctx): Promise<ChannelSet[]> => {
    // A member limited to some channels (#1081) sees a set's shared queue only when the set holds one of them, and
    // which of those follow it.
    const scope = await channelScope(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_social.channel_set')
      .select(['id', 'name', 'connection_ids', 'updated_at', 'queue_time_zone', 'queue_slots'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('name')
      .limit(CHANNEL_SETS_MAX)
      .execute();
    const all = [...new Set(rows.flatMap((r) => r.connection_ids))];
    const live = new Set(
      all.length === 0
        ? []
        : (await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('id').where('org_id', '=', ctx.orgId).where('id', 'in', all).where('status', '<>', 'revoked').execute()).map((c) => c.id),
    );
    const followers = new Map<string, string[]>();
    if (rows.length > 0) {
      const queues = await ctx.trx
        .selectFrom('ludy_social.queue')
        .select(['channel_connection_id', 'inherit_set_id'])
        .where('org_id', '=', ctx.orgId)
        .where(
          'inherit_set_id',
          'in',
          rows.map((r) => r.id),
        )
        .execute();
      for (const q of queues) if (q.inherit_set_id) followers.set(q.inherit_set_id, [...(followers.get(q.inherit_set_id) ?? []), q.channel_connection_id]);
    }
    return rows.map((r) => {
      const connectionIds = r.connection_ids.filter((id) => live.has(id));
      return {
        id: r.id,
        name: r.name,
        connectionIds,
        updatedAt: r.updated_at.toISOString(),
        queue: connectionIds.some((id) => mayUse(scope, id)) ? sharedQueueOf(r) : null,
        following: connectionIds.filter((id) => mayUse(scope, id) && (followers.get(r.id) ?? []).includes(id)),
      };
    });
  },
});

// The shared queue stored on a set, or null: none, or a stored value this code does not read.
export function sharedQueueOf(row: { queue_time_zone: string | null; queue_slots: unknown }): SharedQueue | null {
  if (row.queue_time_zone === null || !Array.isArray(row.queue_slots)) return null;
  const slots = (row.queue_slots as unknown[])
    .filter((x): x is { weekday: number; minute: number } => {
      const s = x as { weekday?: unknown; minute?: unknown } | null;
      return typeof s?.weekday === 'number' && typeof s.minute === 'number';
    })
    .map((x) => ({ weekday: x.weekday, minute: x.minute }))
    .sort((a, b) => a.weekday - b.weekday || a.minute - b.minute);
  return { timeZone: row.queue_time_zone, slots };
}

async function liveUsableConnections(ctx: CommandContext, connectionIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set(connectionIds.map((id) => id.toLowerCase()))].sort();
  if (ids.length === 0) return [];
  const scope = await channelScope(ctx);
  // A channel whose platform this build no longer knows is left as it is rather than failing the whole group.
  return (
    await ctx.trx.selectFrom('ludy_kernel.channel_connection').select(['id', 'provider']).where('org_id', '=', ctx.orgId).where('id', 'in', ids).where('status', '<>', 'revoked').execute()
  )
    .filter((c) => isProvider(c.provider) && mayUse(scope, c.id))
    .map((c) => c.id)
    .sort();
}

async function ensureQueues(trx: CommandContext['trx'], orgId: string, connectionIds: readonly string[], timeZone: string): Promise<void> {
  if (connectionIds.length === 0) return;
  await trx
    .insertInto('ludy_social.queue')
    .values(connectionIds.map((id) => ({ org_id: orgId, channel_connection_id: id, time_zone: timeZone })))
    .onConflict((oc) => oc.columns(['org_id', 'channel_connection_id']).doNothing())
    .execute();
}

async function lockQueuesOrdered(
  trx: CommandContext['trx'],
  orgId: string,
  connectionIds: readonly string[],
): Promise<{ id: string; channel_connection_id: string; inherit_set_id: string | null }[]> {
  const sorted = [...new Set(connectionIds.map((id) => id.toLowerCase()))].sort();
  if (sorted.length === 0) return [];
  return trx
    .selectFrom('ludy_social.queue')
    .select(['id', 'channel_connection_id', 'inherit_set_id'])
    .where('org_id', '=', orgId)
    .where('channel_connection_id', 'in', sorted)
    .orderBy('channel_connection_id')
    .forUpdate()
    .execute();
}

async function releaseSetFollowers(trx: CommandContext['trx'], orgId: string, setId: string): Promise<string[]> {
  const rows = await trx
    .selectFrom('ludy_social.queue')
    .select(['id', 'channel_connection_id'])
    .where('org_id', '=', orgId)
    .where('inherit_set_id', '=', setId)
    .orderBy('channel_connection_id')
    .forUpdate()
    .execute();
  if (rows.length === 0) return [];
  await trx
    .updateTable('ludy_social.queue')
    .set({ inherit_set_id: null })
    .where('org_id', '=', orgId)
    .where('id', 'in', rows.map((r) => r.id))
    .execute();
  return rows.map((r) => r.channel_connection_id);
}

// Writes a set's shared queue into its member channels (#9256): every live member the caller may use whose queue
// follows this set, is new, has no slots, or follows a set gone or no longer holding it, gets the set's time zone and
// slots through social.queue.set's own write (queued posts placed again as there). A member with slots of its own, or
// following another set that still holds it, keeps them: one channel follows one set at a time. Missing queue rows are
// made first, so every member's row is locked (in id order) before it is judged, then the posts holding the followers'
// slots (in id order), before any write: two writes over shared channels or posts queue up instead of crossing.
export async function syncSetQueue(ctx: CommandContext, setId: string, connectionIds: readonly string[], shared: SharedQueue): Promise<{ following: string[]; own: string[] }> {
  const set = setId.toLowerCase();
  const live = await liveUsableConnections(ctx, connectionIds);
  if (live.length === 0) return { following: [], own: [] };
  await ensureQueues(ctx.trx, ctx.orgId, live, shared.timeZone);
  const queues = await lockQueuesOrdered(ctx.trx, ctx.orgId, live);
  const withSlots = new Set(
    (
      await ctx.trx
        .selectFrom('ludy_social.queue_slot')
        .select('queue_id')
        .distinct()
        .where('org_id', '=', ctx.orgId)
        .where(
          'queue_id',
          'in',
          queues.map((q) => q.id),
        )
        .where('active', '=', true)
        .execute()
    ).map((r) => r.queue_id),
  );
  // The other sets members follow, to tell a live follow from one left behind.
  const otherIds = [...new Set(queues.map((q) => q.inherit_set_id).filter((x): x is string => x !== null && x !== set))];
  const others = new Map(
    otherIds.length === 0
      ? []
      : (await ctx.trx.selectFrom('ludy_social.channel_set').select(['id', 'connection_ids', 'queue_time_zone']).where('org_id', '=', ctx.orgId).where('id', 'in', otherIds).execute()).map((o) => [o.id, o]),
  );
  const following: string[] = [];
  const own: string[] = [];
  for (const q of queues) {
    const other = q.inherit_set_id && q.inherit_set_id !== set ? others.get(q.inherit_set_id) : undefined;
    const elsewhere = other !== undefined && other.queue_time_zone !== null && other.connection_ids.includes(q.channel_connection_id);
    const follows = q.inherit_set_id === set || (!elsewhere && (q.inherit_set_id !== null || !withSlots.has(q.id)));
    (follows ? following : own).push(q.channel_connection_id);
  }
  if (following.length > 0) {
    const holderPosts = await ctx.trx
      .selectFrom('ludy_social.post_variant')
      .select('post_id')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', 'in', following)
      .where('queue_slot_at', 'is not', null)
      .where('status', 'not in', [...SLOT_FREED])
      .orderBy('post_id')
      .execute();
    if (holderPosts.length > 0) {
      await ctx.trx
        .selectFrom('ludy_social.post')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where(
          'id',
          'in',
          holderPosts.map((h) => h.post_id),
        )
        .orderBy('id')
        .forUpdate()
        .execute();
    }
  }
  for (const id of following) await writeQueue(ctx, { connectionId: id, timeZone: shared.timeZone, slots: shared.slots }, set);
  return { following, own };
}

const zSharedSlots = z
  .array(z.strictObject({ weekday: z.number().int().min(1).max(7), minute: z.number().int().min(0).max(1439) }))
  .min(1)
  .max(SOCIAL_QUEUE_SLOTS_MAX)
  .refine((slots) => new Set(slots.map((s) => `${s.weekday}:${s.minute}`)).size === slots.length, 'duplicate slot');

// Sets or clears a set's shared queue (#9256). Set (at least one slot): its members follow it as syncSetQueue says.
// Cleared (queue null): the members that followed it keep the slots they have, as their own.
export const channelSetSetQueue = defineCommand({
  name: 'social.channel_set.set_queue',
  input: z.strictObject({
    setId: zId,
    queue: z.strictObject({ timeZone: z.string().min(1).max(64).refine(isValidTimeZone, 'unknown IANA time zone'), slots: zSharedSlots }).nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    const setId = input.setId.toLowerCase();
    const set = await ctx.trx
      .updateTable('ludy_social.channel_set')
      .set({
        queue_time_zone: input.queue?.timeZone ?? null,
        queue_slots: JSON.stringify(input.queue?.slots ?? []),
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', setId)
      .returning(['connection_ids'])
      .executeTakeFirst();
    if (!set) throw new DomainError('CHANNEL_SET_NOT_FOUND', 404, 'Không tìm thấy bộ kênh này');
    if (input.queue === null) {
      const released = await releaseSetFollowers(ctx.trx, ctx.orgId, setId);
      ctx.audit({ set_id: setId, cleared: true, released: released.length });
      return { setId, following: [] as string[], own: released };
    }
    const synced = await syncSetQueue(ctx, setId, set.connection_ids, { timeZone: input.queue.timeZone, slots: input.queue.slots });
    ctx.audit({ set_id: setId, slots: input.queue.slots.length, following: synced.following.length, own: synced.own.length });
    return { setId, ...synced };
  },
});

// "Dùng lịch theo nhóm" / "Dùng lịch riêng" (#9256): a channel drops its own slots and follows the shared queue of a set
// that holds it, or (setId null) keeps the slots it has as its own, so later group changes leave it alone.
export const queueFollowSet = defineCommand({
  name: 'social.queue.follow_set',
  input: z.strictObject({ connectionId: zId, setId: zId.nullable() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const connectionId = input.connectionId.toLowerCase();
    await refuseChannels(ctx, [connectionId]);
    if (input.setId === null) {
      const row = await ctx.trx
        .updateTable('ludy_social.queue')
        .set({ inherit_set_id: null })
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', connectionId)
        .returning('id')
        .executeTakeFirst();
      if (!row) throw new DomainError('QUEUE_NOT_FOUND', 404, 'Kênh này chưa có hàng đợi');
      ctx.audit({ connection_id: connectionId, own: true });
      return { setId: null, queueId: row.id, moved: [] };
    }
    const setId = input.setId.toLowerCase();
    const set = await ctx.trx
      .selectFrom('ludy_social.channel_set')
      .select(['connection_ids', 'queue_time_zone', 'queue_slots'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', setId)
      .forShare()
      .executeTakeFirst();
    if (!set) throw new DomainError('CHANNEL_SET_NOT_FOUND', 404, 'Không tìm thấy bộ kênh này');
    if (!set.connection_ids.includes(connectionId)) throw new DomainError('CHANNEL_NOT_IN_SET', 422, 'Kênh này không thuộc bộ kênh đã chọn');
    const shared = sharedQueueOf(set);
    if (!shared) throw new DomainError('CHANNEL_SET_NO_QUEUE', 409, 'Bộ kênh này chưa có lịch đăng chung');
    const out = await writeQueue(ctx, { connectionId, timeZone: shared.timeZone, slots: shared.slots }, setId);
    ctx.audit({ set_id: setId, connection_id: connectionId });
    return { setId, queueId: out.queueId, moved: out.moved };
  },
});

export const channelSetCommands = [channelSetSave, channelSetRemove, channelSetSetQueue, queueFollowSet];
export const channelSetQueries = [channelSetList];
