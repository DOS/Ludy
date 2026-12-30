// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2A (#9580, Refs #9274): channel, DM, and membership commands and queries.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  tableWrite,
  zMessengerChannelArchiveInput,
  zMessengerChannelCreateInput,
  zMessengerChannelGetInput,
  zMessengerChannelListInput,
  zMessengerChannelUpdateInput,
  zMessengerDmOpenInput,
  zMessengerMemberAddInput,
  zMessengerMemberListInput,
  zMessengerMemberRemoveInput,
  type MessengerChannelKind,
  type MessengerChannelMemberRole,
  type MessengerChannelMemberView,
  type MessengerChannelView,
  type MessengerObjectType,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { messengerManifest } from './manifest.ts';
import { enqueueMessengerOutgoingWebhookEvent } from './webhooks.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PARTICIPANTS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const UNREAD_COUNT_CAP = 100;

interface ChannelRow {
  id: string;
  kind: MessengerChannelKind;
  slug: string | null;
  name: string;
  description: string;
  object_type: MessengerObjectType | null;
  object_id: string | null;
  is_default: boolean;
  created_by: string | null;
  last_message_at: Date;
  message_count: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface MemberRow {
  id: string;
  channel_id: string;
  user_id: string;
  role: MessengerChannelMemberRole;
  muted: boolean;
  added_by: string | null;
  joined_at: Date;
}

const CHANNEL_COLUMNS = [
  'id',
  'kind',
  'slug',
  'name',
  'description',
  'object_type',
  'object_id',
  'is_default',
  'created_by',
  'last_message_at',
  'message_count',
  'archived_at',
  'created_at',
  'updated_at',
] as const;

const MEMBER_COLUMNS = [
  'id',
  'channel_id',
  'user_id',
  'role',
  'muted',
  'added_by',
  'joined_at',
] as const;

function toChannelView(
  row: ChannelRow,
  membership: { role: MessengerChannelMemberRole } | undefined,
  unreadCount: number,
  unreadMentionCount = 0,
  lastReadAt: string | null | undefined = undefined,
): MessengerChannelView {
  return {
    id: row.id,
    kind: row.kind,
    slug: row.slug,
    name: row.name,
    description: row.description,
    objectType: row.object_type,
    objectId: row.object_id,
    isDefault: row.is_default,
    createdBy: row.created_by,
    lastMessageAt: row.last_message_at.toISOString(),
    messageCount: row.message_count,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    isMember: membership !== undefined,
    memberRole: membership ? membership.role : null,
    unreadCount,
    unreadMentionCount,
    ...(lastReadAt !== undefined ? { lastReadAt } : {}),
  };
}

function toMemberView(row: MemberRow): MessengerChannelMemberView {
  return {
    id: row.id,
    channelId: row.channel_id,
    userId: row.user_id,
    role: row.role,
    muted: row.muted,
    addedBy: row.added_by,
    joinedAt: row.joined_at.toISOString(),
  };
}

function buildDmKey(userA: string, userB: string): string {
  const [first, second] = userA < userB ? [userA, userB] : [userB, userA];
  return `dm:${first}:${second}`;
}

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; constraint?: unknown };
  if (e.code !== '23505') return false;
  return constraint === undefined || e.constraint === constraint;
}

async function assertUniqueActiveChannelName(
  ctx: Pick<CommandContext, 'orgId' | 'trx'>,
  name: string,
  excludeChannelId?: string,
): Promise<void> {
  const normalizedName = name.trim().replace(/\s+/g, ' ').toLowerCase();
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_messenger.channel_name:${ctx.orgId}:${normalizedName}`}, 0))`.execute(
    ctx.trx,
  );
  let dupQ = ctx.trx
    .selectFrom('ludy_messenger.channel')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('archived_at', 'is', null)
    .where('kind', 'in', ['public', 'private'])
    .where('object_type', 'is', null)
    .where(
      sql<boolean>`pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(name, '[[:space:]]+', ' ', 'g'))) = ${normalizedName}`,
    );
  if (excludeChannelId !== undefined) {
    dupQ = dupQ.where('id', '!=', excludeChannelId);
  }
  const duplicate = await dupQ.executeTakeFirst();
  if (duplicate) {
    throw new DomainError('CONFLICT', 409, 'Channel name is already in use');
  }
}

export const messengerChannelList = defineQuery({
  name: 'messenger.channel.list',
  input: zMessengerChannelListInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerChannelView[]> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger channels require a signed-in user');
    }
    const userId = ctx.actor.userId;

    let q = ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(CHANNEL_COLUMNS)
      .where('org_id', '=', ctx.orgId);

    if (input.kind !== undefined) {
      q = q.where('kind', '=', input.kind);
    }
    if (input.objectType !== undefined && input.objectId !== undefined) {
      q = q.where('object_type', '=', input.objectType).where('object_id', '=', input.objectId);
    }
    if (!input.includeArchived) {
      q = q.where('archived_at', 'is', null);
    }

    const rows = (await q
      .orderBy('last_message_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .execute()) as ChannelRow[];

    if (rows.length === 0) return [];
    const channelIds = rows.map((r) => r.id);

    const [memberships, unreadRows, cursors] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['channel_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .where('channel_id', 'in', channelIds)
        .execute(),
      ctx.trx
        .selectFrom('ludy_messenger.message as m')
        .leftJoin('ludy_messenger.read_cursor as rc', (join) =>
          join
            .onRef('rc.org_id', '=', 'm.org_id')
            .onRef('rc.channel_id', '=', 'm.channel_id')
            .on('rc.user_id', '=', userId),
        )
        .select([
          'm.channel_id',
          sql<number>`LEAST(count(*), ${UNREAD_COUNT_CAP})::int`.as('unread_count'),
          sql<number>`LEAST(count(*) FILTER (WHERE m.mentions @> pg_catalog.jsonb_build_array(${userId}::text)), ${UNREAD_COUNT_CAP})::int`.as(
            'unread_mention_count',
          ),
        ])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.channel_id', 'in', channelIds)
        .where('m.deleted_at', 'is', null)
        .where(sql<boolean>`m.author_user_id IS DISTINCT FROM ${userId}::uuid`)
        .where((eb) =>
          eb.or([
            eb('rc.last_read_at', 'is', null),
            eb('m.created_at', '>', eb.ref('rc.last_read_at')),
          ]),
        )
        .groupBy('m.channel_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_messenger.read_cursor')
        .select(['channel_id', 'last_read_at'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .where('channel_id', 'in', channelIds)
        .execute(),
    ]);

    const memberByChannel = new Map<string, { role: MessengerChannelMemberRole }>();
    for (const m of memberships) {
      memberByChannel.set(m.channel_id, { role: m.role });
    }
    const unreadByChannel = new Map<string, number>();
    const unreadMentionByChannel = new Map<string, number>();
    for (const u of unreadRows) {
      unreadByChannel.set(u.channel_id, u.unread_count);
      unreadMentionByChannel.set(u.channel_id, u.unread_mention_count);
    }
    const lastReadByChannel = new Map<string, string>();
    for (const c of cursors) {
      lastReadByChannel.set(c.channel_id, c.last_read_at.toISOString());
    }

    return rows.map((row) =>
      toChannelView(
        row,
        memberByChannel.get(row.id),
        unreadByChannel.get(row.id) ?? 0,
        unreadMentionByChannel.get(row.id) ?? 0,
        lastReadByChannel.get(row.id) ?? null,
      ),
    );
  },
});

export const messengerChannelGet = defineQuery({
  name: 'messenger.channel.get',
  input: zMessengerChannelGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerChannelView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger channels require a signed-in user');
    }
    const userId = ctx.actor.userId;

    const row = (await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(CHANNEL_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst()) as ChannelRow | undefined;

    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }

    const [membership, cursor] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', row.id)
        .where('user_id', '=', userId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_messenger.read_cursor')
        .select(['last_read_at'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', row.id)
        .where('user_id', '=', userId)
        .executeTakeFirst(),
    ]);

    let unreadQ = ctx.trx
      .selectFrom('ludy_messenger.message')
      .select([
        sql<number>`LEAST(count(*), ${UNREAD_COUNT_CAP})::int`.as('n'),
        sql<number>`LEAST(count(*) FILTER (WHERE mentions @> pg_catalog.jsonb_build_array(${userId}::text)), ${UNREAD_COUNT_CAP})::int`.as(
          'mentions_n',
        ),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', row.id)
      .where('deleted_at', 'is', null)
      .where(sql<boolean>`author_user_id IS DISTINCT FROM ${userId}::uuid`);
    if (cursor) {
      unreadQ = unreadQ.where('created_at', '>', cursor.last_read_at);
    }
    const unread = await unreadQ.executeTakeFirst();

    return toChannelView(
      row,
      membership ? { role: membership.role } : undefined,
      unread?.n ?? 0,
      unread?.mentions_n ?? 0,
      cursor ? cursor.last_read_at.toISOString() : null,
    );
  },
});

export const messengerChannelCreate = defineCommand({
  name: 'messenger.channel.create',
  input: zMessengerChannelCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'id',
      'kind',
      'slug',
      'name',
      'description',
      'object_type',
      'object_id',
      'created_by',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel_member', [
      'channel_id',
      'user_id',
      'role',
      'added_by',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', [
      'org_id',
      'id',
      'webhook_id',
      'channel_id',
      'message_id',
      'event_type',
      'status',
      'payload_json',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerChannelView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can create channels');
    }
    const creatorId = ctx.actor.userId;
    const channelId = randomUUID();

    const extraMemberIds = [...new Set((input.memberIds ?? []).filter((id) => id !== creatorId))];
    if (extraMemberIds.length > 0) {
      const validMembers = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', extraMemberIds)
        .execute();
      if (validMembers.length !== extraMemberIds.length) {
        throw new DomainError('VALIDATION', 422, 'All invited users must be members of this organization');
      }
    }

    if (!input.objectType) {
      await assertUniqueActiveChannelName(ctx, input.name);
    }

    // Insert without RETURNING first so private-channel SELECT RLS is evaluated only after creator membership exists.
    try {
      await ctx.trx
        .insertInto('ludy_messenger.channel')
        .values({
          org_id: ctx.orgId,
          id: channelId,
          kind: input.kind,
          slug: input.slug ?? null,
          name: input.name,
          description: input.description ?? '',
          object_type: input.objectType ?? null,
          object_id: input.objectId ?? null,
          created_by: creatorId,
        })
        .execute();
    } catch (error: unknown) {
      if (isUniqueViolation(error, 'channel_slug_active_uq')) {
        throw new DomainError('CONFLICT', 409, 'Channel slug is already in use');
      }
      throw error;
    }

    await ctx.trx
      .insertInto('ludy_messenger.channel_member')
      .values({
        org_id: ctx.orgId,
        channel_id: channelId,
        user_id: creatorId,
        role: 'owner',
        added_by: creatorId,
      })
      .execute();

    if (extraMemberIds.length > 0) {
      await ctx.trx
        .insertInto('ludy_messenger.channel_member')
        .values(
          extraMemberIds.map((userId) => ({
            org_id: ctx.orgId,
            channel_id: channelId,
            user_id: userId,
            role: 'member' as const,
            added_by: creatorId,
          })),
        )
        .execute();
    }

    const row = (await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(CHANNEL_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channelId)
      .executeTakeFirstOrThrow()) as ChannelRow;

    if (row.kind === 'public' || row.kind === 'private') {
      await enqueueMessengerOutgoingWebhookEvent(ctx, {
        eventType: 'channel.created',
        channelId: row.id,
        occurredAt: row.created_at,
      });
    }

    ctx.audit({
      channelId,
      kind: row.kind,
      objectType: row.object_type,
      objectId: row.object_id,
      memberCount: 1 + extraMemberIds.length,
    });

    return toChannelView(row, { role: 'owner' }, 0);
  },
});

export const messengerChannelUpdate = defineCommand({
  name: 'messenger.channel.update',
  input: zMessengerChannelUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'name',
      'description',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerChannelView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can update channels');
    }
    const userId = ctx.actor.userId;

    const existing = (await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(CHANNEL_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst()) as ChannelRow | undefined;

    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (existing.kind === 'dm') {
      throw new DomainError('FORBIDDEN', 403, 'Direct message channels cannot be renamed');
    }

    const membership = await ctx.trx
      .selectFrom('ludy_messenger.channel_member')
      .select(['role'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', existing.id)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (membership?.role !== 'owner' && !(existing.kind === 'public' && isOrgAdmin)) {
      throw new DomainError('FORBIDDEN', 403, 'Only channel owners or org admins can update this channel');
    }

    if (input.name !== undefined && existing.archived_at === null && !existing.object_type) {
      await assertUniqueActiveChannelName(ctx, input.name, existing.id);
    }

    const updated = (await ctx.trx
      .updateTable('ludy_messenger.channel')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        updated_at: new Date(),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(CHANNEL_COLUMNS)
      .executeTakeFirstOrThrow()) as ChannelRow;

    ctx.audit({ channelId: updated.id });
    return toChannelView(updated, membership ? { role: membership.role } : undefined, 0);
  },
});

export const messengerChannelArchive = defineCommand({
  name: 'messenger.channel.archive',
  input: zMessengerChannelArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'archived_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerChannelView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can archive channels');
    }
    const userId = ctx.actor.userId;

    const existing = (await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(CHANNEL_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst()) as ChannelRow | undefined;

    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (existing.kind === 'dm') {
      throw new DomainError('FORBIDDEN', 403, 'Direct message channels cannot be archived');
    }

    const membership = await ctx.trx
      .selectFrom('ludy_messenger.channel_member')
      .select(['role'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', existing.id)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (membership?.role !== 'owner' && !(existing.kind === 'public' && isOrgAdmin)) {
      throw new DomainError('FORBIDDEN', 403, 'Only channel owners or org admins can archive this channel');
    }

    if (!input.archived && existing.archived_at !== null && !existing.object_type) {
      await assertUniqueActiveChannelName(ctx, existing.name, existing.id);
    }

    const now = new Date();
    let updated: ChannelRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_messenger.channel')
        .set({
          archived_at: input.archived ? now : null,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(CHANNEL_COLUMNS)
        .executeTakeFirstOrThrow()) as ChannelRow;
    } catch (error: unknown) {
      if (isUniqueViolation(error, 'channel_slug_active_uq')) {
        throw new DomainError('CONFLICT', 409, 'Channel slug is already in use by another active channel');
      }
      throw error;
    }

    ctx.audit({ channelId: updated.id, archived: input.archived });
    return toChannelView(updated, membership ? { role: membership.role } : undefined, 0);
  },
});

export const messengerDmOpen = defineCommand({
  name: 'messenger.dm.open',
  input: zMessengerDmOpenInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'id',
      'kind',
      'name',
      'dm_key',
      'created_by',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel_member', [
      'channel_id',
      'user_id',
      'role',
      'added_by',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', [
      'org_id',
      'id',
      'webhook_id',
      'channel_id',
      'message_id',
      'event_type',
      'status',
      'payload_json',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerChannelView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can open direct messages');
    }
    const selfId = ctx.actor.userId;
    if (input.peerUserId === selfId) {
      throw new DomainError('VALIDATION', 422, 'Cannot open a direct message with yourself');
    }

    const peer = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.peerUserId)
      .executeTakeFirst();
    if (!peer) {
      throw new DomainError('NOT_FOUND', 404, 'Peer user is not a member of this organization');
    }

    // Re-attach memberships cleanly if a DM already exists (including after a member leaves and rejoins the org).
    const reopened = await sql<{ id: string | null }>`
      SELECT ludy_messenger.reopen_dm_channel(${input.peerUserId}::uuid) AS id
    `.execute(ctx.trx);
    const existingId = reopened.rows[0]?.id ?? null;

    if (existingId) {
      const existing = (await ctx.trx
        .selectFrom('ludy_messenger.channel')
        .select(CHANNEL_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existingId)
        .executeTakeFirstOrThrow()) as ChannelRow;
      const membership = await ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', existingId)
        .where('user_id', '=', selfId)
        .executeTakeFirst();
      return toChannelView(existing, membership ? { role: membership.role } : undefined, 0);
    }

    const dmKey = buildDmKey(selfId, input.peerUserId);
    const channelId = randomUUID();
    const insertResult = await ctx.trx
      .insertInto('ludy_messenger.channel')
      .values({
        org_id: ctx.orgId,
        id: channelId,
        kind: 'dm',
        name: 'Direct Message',
        dm_key: dmKey,
        created_by: selfId,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst();
    const created = Number(insertResult?.numInsertedOrUpdatedRows ?? 0) > 0;

    if (!created) {
      const raced = await sql<{ id: string | null }>`
        SELECT ludy_messenger.reopen_dm_channel(${input.peerUserId}::uuid) AS id
      `.execute(ctx.trx);
      const racedId = raced.rows[0]?.id;
      if (!racedId) throw new DomainError('CONFLICT', 409, 'Direct message could not be opened');
      const row = (await ctx.trx
        .selectFrom('ludy_messenger.channel')
        .select(CHANNEL_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', racedId)
        .executeTakeFirstOrThrow()) as ChannelRow;
      return toChannelView(row, { role: 'owner' }, 0);
    }

    await ctx.trx
      .insertInto('ludy_messenger.channel_member')
      .values({
        org_id: ctx.orgId,
        channel_id: channelId,
        user_id: selfId,
        role: 'owner',
        added_by: selfId,
      })
      .execute();

    await ctx.trx
      .insertInto('ludy_messenger.channel_member')
      .values({
        org_id: ctx.orgId,
        channel_id: channelId,
        user_id: input.peerUserId,
        role: 'owner',
        added_by: selfId,
      })
      .execute();

    const row = (await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(CHANNEL_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channelId)
      .executeTakeFirstOrThrow()) as ChannelRow;

    ctx.audit({ channelId, kind: 'dm', peerUserId: input.peerUserId });
    return toChannelView(row, { role: 'owner' }, 0);
  },
});

export const messengerMemberList = defineQuery({
  name: 'messenger.member.list',
  input: zMessengerMemberListInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerChannelMemberView[]> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger channel members require a signed-in user');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }

    const rows = (await ctx.trx
      .selectFrom('ludy_messenger.channel_member')
      .select(MEMBER_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', input.channelId)
      .orderBy('joined_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()) as MemberRow[];

    return rows.map(toMemberView);
  },
});

export const messengerMemberAdd = defineCommand({
  name: 'messenger.member.add',
  input: zMessengerMemberAddInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel_member', [
      'channel_id',
      'user_id',
      'role',
      'added_by',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', [
      'org_id',
      'id',
      'webhook_id',
      'channel_id',
      'message_id',
      'event_type',
      'status',
      'payload_json',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerChannelMemberView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can add channel members');
    }
    const actorId = ctx.actor.userId;

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (channel.kind === 'dm') {
      throw new DomainError('FORBIDDEN', 403, 'Cannot add members to a direct message');
    }

    const callerMembership = await ctx.trx
      .selectFrom('ludy_messenger.channel_member')
      .select(['role'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', channel.id)
      .where('user_id', '=', actorId)
      .executeTakeFirst();
    const isChannelOwner = callerMembership?.role === 'owner';
    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    if (channel.kind === 'private' && !isChannelOwner) {
      throw new DomainError('FORBIDDEN', 403, 'Only private channel owners can add members');
    }
    if (input.role === 'owner' && !isChannelOwner && !(channel.kind === 'public' && isOrgAdmin)) {
      throw new DomainError('FORBIDDEN', 403, 'Only channel owners or org admins can grant owner role');
    }

    const target = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst();
    if (!target) {
      throw new DomainError('NOT_FOUND', 404, 'User is not a member of this organization');
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_messenger.channel_member')
      .select(MEMBER_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', channel.id)
      .where('user_id', '=', input.userId)
      .executeTakeFirst()) as MemberRow | undefined;

    if (existing) {
      return toMemberView(existing);
    }

    const row = (await ctx.trx
      .insertInto('ludy_messenger.channel_member')
      .values({
        org_id: ctx.orgId,
        channel_id: channel.id,
        user_id: input.userId,
        role: input.role,
        added_by: actorId,
      })
      .returning(MEMBER_COLUMNS)
      .executeTakeFirstOrThrow()) as MemberRow;

    ctx.audit({ channelId: channel.id, userId: input.userId, role: input.role });
    return toMemberView(row);
  },
});

export const messengerMemberRemove = defineCommand({
  name: 'messenger.member.remove',
  input: zMessengerMemberRemoveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel_member', ['id']),
  ],
  handler: async (ctx, input): Promise<{ removed: boolean }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can remove channel members');
    }
    const actorId = ctx.actor.userId;

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (channel.kind === 'dm') {
      throw new DomainError('FORBIDDEN', 403, 'Cannot remove members from a direct message');
    }

    const isSelf = input.userId === actorId;
    if (!isSelf) {
      const callerMembership = await ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', channel.id)
        .where('user_id', '=', actorId)
        .executeTakeFirst();
      const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
      if (callerMembership?.role !== 'owner' && !(channel.kind === 'public' && isOrgAdmin)) {
        throw new DomainError('FORBIDDEN', 403, 'Only channel owners can remove other members');
      }
    }

    // Prevent leaving a private channel with zero owners while other members remain.
    if (channel.kind === 'private') {
      const targetRow = await ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', channel.id)
        .where('user_id', '=', input.userId)
        .forUpdate()
        .executeTakeFirst();
      if (targetRow?.role === 'owner') {
        const owners = await ctx.trx
          .selectFrom('ludy_messenger.channel_member')
          .select(['user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('channel_id', '=', channel.id)
          .where('role', '=', 'owner')
          .forUpdate()
          .execute();
        if (owners.length <= 1) {
          const total = await ctx.trx
            .selectFrom('ludy_messenger.channel_member')
            .select(sql<number>`count(*)::int`.as('n'))
            .where('org_id', '=', ctx.orgId)
            .where('channel_id', '=', channel.id)
            .executeTakeFirst();
          if ((total?.n ?? 0) > 1) {
            throw new DomainError(
              'CONFLICT',
              409,
              'Transfer channel ownership before removing the last owner of a private channel',
            );
          }
        }
      }
    }

    const deleted = await ctx.trx
      .deleteFrom('ludy_messenger.channel_member')
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', channel.id)
      .where('user_id', '=', input.userId)
      .returning('id')
      .executeTakeFirst();

    ctx.audit({ channelId: channel.id, userId: input.userId, removed: deleted !== undefined });
    return { removed: deleted !== undefined };
  },
});

export const channelCommands = [
  messengerChannelCreate,
  messengerChannelUpdate,
  messengerChannelArchive,
  messengerDmOpen,
  messengerMemberAdd,
  messengerMemberRemove,
];

export const channelQueries = [
  messengerChannelList,
  messengerChannelGet,
  messengerMemberList,
];
