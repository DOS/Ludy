// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2A (#9580, Refs #9274): message posting (with per-sender idempotency, object-linked threads,
// inline Approval Card hydration, and @Vy mention detection), edits, soft deletes, reactions, and read cursors.
import { sql } from 'kysely';
import type { MemberRole, ProposalStatus } from '@ludy/db';
import {
  tableWrite,
  zMessengerAppCard,
  zMessengerMessageDeleteInput,
  zMessengerMessageEditInput,
  zMessengerMessageGetInput,
  zMessengerMessageListInput,
  zMessengerMessageSendInput,
  zMessengerMessageSystemPostInput,
  zMessengerReactionToggleInput,
  zMessengerReadMarkInput,
  zMessengerVyReplyRecordInput,
  zMessengerVyReplyStatusInput,
  type MessengerAppCard,
  type MessengerApprovalCardView,
  type MessengerMessageListResult,
  type MessengerMessageSenderKind,
  type MessengerMessageSendResult,
  type MessengerMessageSystemPostResult,
  type MessengerMessageView,
  type MessengerObjectType,
  type MessengerReactionSummary,
  type MessengerReactionToggleResult,
  type MessengerReadCursorView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { messengerManifest } from './manifest.ts';
import { detectVyMention } from './vy-mention.ts';
import { enqueueMessengerOutgoingWebhookEvent } from './webhooks.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PARTICIPANTS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MAX_REACTIONS_PER_USER_PER_MESSAGE = 20;

interface MessageRow {
  id: string;
  channel_id: string;
  parent_message_id: string | null;
  sender_kind: MessengerMessageSenderKind;
  author_user_id: string | null;
  app_name: string | null;
  app_card: unknown;
  body: string;
  mentions: unknown;
  mentions_vy: boolean;
  object_type: MessengerObjectType | null;
  object_id: string | null;
  approval_id: string | null;
  reply_count: number;
  edited_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const MESSAGE_COLUMNS = [
  'id',
  'channel_id',
  'parent_message_id',
  'sender_kind',
  'author_user_id',
  'app_name',
  'app_card',
  'body',
  'mentions',
  'mentions_vy',
  'object_type',
  'object_id',
  'approval_id',
  'reply_count',
  'edited_at',
  'deleted_at',
  'created_at',
  'updated_at',
] as const;

function parseMentions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function parseAppCard(raw: unknown): MessengerAppCard | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zMessengerAppCard.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function toMessageView(
  row: MessageRow,
  reactions: MessengerReactionSummary[],
  approvalCard: MessengerApprovalCardView | null,
): MessengerMessageView {
  return {
    id: row.id,
    channelId: row.channel_id,
    parentMessageId: row.parent_message_id,
    senderKind: row.sender_kind,
    authorUserId: row.author_user_id,
    appName: row.app_name ?? null,
    appCard: row.deleted_at ? null : parseAppCard(row.app_card),
    body: row.body,
    mentions: parseMentions(row.mentions),
    mentionsVy: row.mentions_vy,
    objectType: row.object_type,
    objectId: row.object_id,
    approvalId: row.approval_id,
    approvalCard,
    replyCount: row.reply_count,
    reactions,
    editedAt: row.edited_at ? row.edited_at.toISOString() : null,
    deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export const messengerMessageList = defineQuery({
  name: 'messenger.message.list',
  input: zMessengerMessageListInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerMessageListResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger messages require a signed-in user');
    }
    const userId = ctx.actor.userId;

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }

    let q = ctx.trx
      .selectFrom('ludy_messenger.message')
      .select(MESSAGE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', input.channelId);

    if (input.parentMessageId !== undefined) {
      q = q.where('parent_message_id', '=', input.parentMessageId);
    } else {
      q = q.where('parent_message_id', 'is', null);
    }

    if (input.objectType !== undefined && input.objectId !== undefined) {
      q = q.where('object_type', '=', input.objectType).where('object_id', '=', input.objectId);
    }

    const fetchLimit = input.limit + 1;
    let rows: MessageRow[];
    if (input.afterId !== undefined) {
      rows = (await q
        .where('id', '>', input.afterId)
        .orderBy('id', 'asc')
        .limit(fetchLimit)
        .execute()) as MessageRow[];
    } else {
      if (input.beforeId !== undefined) {
        q = q.where('id', '<', input.beforeId);
      }
      rows = (await q
        .orderBy('id', 'desc')
        .limit(fetchLimit)
        .execute()) as MessageRow[];
    }

    const hasMore = rows.length > input.limit;
    const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
    const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1]!.id : null;

    if (pageRows.length === 0) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const messageIds = pageRows.map((r) => r.id);
    const approvalIds = [...new Set(pageRows.map((r) => r.approval_id).filter((id): id is string => id !== null))];

    const [reactionRows, proposalRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_messenger.message_reaction')
        .select([
          'message_id',
          'emoji',
          sql<number>`count(*)::int`.as('count'),
          sql<boolean>`bool_or(user_id = ${userId}::uuid)`.as('reacted_by_me'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('message_id', 'in', messageIds)
        .groupBy(['message_id', 'emoji'])
        .execute(),
      approvalIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_kernel.proposal')
            .select(['id', 'kind', 'title', 'status', 'revision'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', approvalIds)
            .execute()
        : Promise.resolve([]),
    ]);

    const reactionsByMessage = new Map<string, MessengerReactionSummary[]>();
    for (const r of reactionRows) {
      let list = reactionsByMessage.get(r.message_id);
      if (!list) {
        list = [];
        reactionsByMessage.set(r.message_id, list);
      }
      list.push({
        emoji: r.emoji,
        count: r.count,
        reactedByMe: r.reacted_by_me,
      });
    }

    const approvalById = new Map<string, MessengerApprovalCardView>();
    for (const p of proposalRows) {
      approvalById.set(p.id, {
        id: p.id,
        kind: p.kind,
        title: p.title,
        status: p.status as ProposalStatus,
        revision: p.revision,
      });
    }

    const items = pageRows.map((row) => {
      const reactions = reactionsByMessage.get(row.id) ?? [];
      const approvalCard = row.approval_id ? (approvalById.get(row.approval_id) ?? null) : null;
      return toMessageView(row, reactions, approvalCard);
    });

    return { items, nextCursor, hasMore };
  },
});

export const messengerMessageGet = defineQuery({
  name: 'messenger.message.get',
  input: zMessengerMessageGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerMessageView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger messages require a signed-in user');
    }
    const userId = ctx.actor.userId;

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Message not found');
    }

    const row = (await ctx.trx
      .selectFrom('ludy_messenger.message')
      .select(MESSAGE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where('channel_id', '=', input.channelId)
      .executeTakeFirst()) as MessageRow | undefined;
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Message not found');
    }

    const [reactionRows, proposalRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_messenger.message_reaction')
        .select([
          'emoji',
          sql<number>`count(*)::int`.as('count'),
          sql<boolean>`bool_or(user_id = ${userId}::uuid)`.as('reacted_by_me'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('message_id', '=', row.id)
        .groupBy('emoji')
        .execute(),
      row.approval_id !== null
        ? ctx.trx
            .selectFrom('ludy_kernel.proposal')
            .select(['id', 'kind', 'title', 'status', 'revision'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.approval_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const reactions: MessengerReactionSummary[] = reactionRows.map((r) => ({
      emoji: r.emoji,
      count: r.count,
      reactedByMe: r.reacted_by_me,
    }));
    const approvalCard: MessengerApprovalCardView | null = proposalRow
      ? {
          id: proposalRow.id,
          kind: proposalRow.kind,
          title: proposalRow.title,
          status: proposalRow.status as ProposalStatus,
          revision: proposalRow.revision,
        }
      : null;

    return toMessageView(row, reactions, approvalCard);
  },
});

export interface MessengerVyReplyStatusView {
  allowed: boolean;
  existingReplyId: string | null;
  killSwitched?: boolean;
}

export const messengerMessageVyReplyStatus = defineQuery({
  name: 'messenger.message.vy_reply_status',
  input: zMessengerVyReplyStatusInput,
  access: PARTICIPANTS,
  handler: async (ctx, input): Promise<MessengerVyReplyStatusView> => {
    if (ctx.actor.type !== 'user') {
      return { allowed: false, existingReplyId: null };
    }
    const vyCheck = await sql<{ allowed: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS allowed`.execute(ctx.trx);
    const allowed = vyCheck.rows[0]?.allowed === true;
    if (!allowed) {
      return { allowed: false, existingReplyId: null };
    }
    const existing = await ctx.trx
      .selectFrom('ludy_messenger.message')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', input.channelId)
      .where('sender_kind', '=', 'vy')
      .where('client_idempotency_key', '=', `vy-reply:${input.triggerMessageId}`)
      .executeTakeFirst();
    const moduleKill = await sql<{ stopped: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${ctx.orgId}::uuid
          AND k.released_at IS NULL
          AND k.scope = 'module'
          AND k.target = 'messenger'
      ) AS stopped`.execute(ctx.trx);
    return {
      allowed: true,
      existingReplyId: existing?.id ?? null,
      killSwitched: moduleKill.rows[0]?.stopped === true,
    };
  },
});

export const messengerMessageSend = defineCommand({
  name: 'messenger.message.send',
  input: zMessengerMessageSendInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'last_message_at',
      'message_count',
      'updated_at',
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
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message', [
      'channel_id',
      'parent_message_id',
      'sender_kind',
      'author_user_id',
      'body',
      'mentions',
      'mentions_vy',
      'object_type',
      'object_id',
      'approval_id',
      'client_idempotency_key',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerMessageSendResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can post messages');
    }
    const userId = ctx.actor.userId;

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'kind', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (channel.archived_at !== null) {
      throw new DomainError('CONFLICT', 409, 'Cannot post messages to an archived channel');
    }

    // Per-sender optimistic UI client idempotency dedupe.
    const findExistingByKey = async () => {
      if (!input.clientIdempotencyKey) return undefined;
      return (await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(MESSAGE_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', channel.id)
        .where('sender_kind', '=', 'user')
        .where('author_user_id', '=', userId)
        .where('client_idempotency_key', '=', input.clientIdempotencyKey)
        .executeTakeFirst()) as MessageRow | undefined;
    };

    const existing = await findExistingByKey();
    if (existing) {
      return {
        message: toMessageView(existing, [], null),
        deduplicated: true,
        vyDispatch: { status: 'none', replyMessageId: null, note: null },
      };
    }

    if (input.parentMessageId) {
      const parent = await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(['id', 'channel_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.parentMessageId)
        .executeTakeFirst();
      if (!parent || parent.channel_id !== channel.id) {
        throw new DomainError('NOT_FOUND', 404, 'Parent message not found in this channel');
      }
    }

    let approvalCard: MessengerApprovalCardView | null = null;
    if (input.approvalId) {
      const proposal = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'kind', 'title', 'status', 'revision'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.approvalId)
        .executeTakeFirst();
      if (!proposal) {
        throw new DomainError('NOT_FOUND', 404, 'Approval proposal not found or outside your scope');
      }
      approvalCard = {
        id: proposal.id,
        kind: proposal.kind,
        title: proposal.title,
        status: proposal.status as ProposalStatus,
        revision: proposal.revision,
      };
    }

    // Auto-join public channel when posting if not already a member.
    if (channel.kind === 'public') {
      await ctx.trx
        .insertInto('ludy_messenger.channel_member')
        .values({
          org_id: ctx.orgId,
          channel_id: channel.id,
          user_id: userId,
          role: 'member',
          added_by: userId,
        })
        .onConflict((oc) => oc.columns(['org_id', 'channel_id', 'user_id']).doNothing())
        .execute();
    }

    const mentionsVy = detectVyMention(input.body);
    const mentions = [...new Set(input.mentions ?? [])];

    const inserted = (await ctx.trx
      .insertInto('ludy_messenger.message')
      .values({
        org_id: ctx.orgId,
        channel_id: channel.id,
        parent_message_id: input.parentMessageId ?? null,
        sender_kind: 'user',
        author_user_id: userId,
        body: input.body,
        mentions: JSON.stringify(mentions),
        mentions_vy: mentionsVy,
        object_type: input.objectType ?? null,
        object_id: input.objectId ?? null,
        approval_id: input.approvalId ?? null,
        client_idempotency_key: input.clientIdempotencyKey ?? null,
      })
      .onConflict((oc) => oc.doNothing())
      .returning(MESSAGE_COLUMNS)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!inserted) {
      const raced = await findExistingByKey();
      if (raced) {
        return {
          message: toMessageView(raced, [], approvalCard),
          deduplicated: true,
          vyDispatch: { status: 'none', replyMessageId: null, note: null },
        };
      }
      throw new DomainError('CONFLICT', 409, 'Message could not be recorded due to a concurrent write');
    }
    const row = inserted;

    let vyStatus: 'none' | 'queued' | 'not_allowed' = 'none';
    let vyNote: string | null = null;
    if (mentionsVy) {
      const vyCheck = await sql<{ allowed: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS allowed`.execute(ctx.trx);
      if (vyCheck.rows[0]?.allowed === true) {
        vyStatus = 'queued';
      } else {
        vyStatus = 'not_allowed';
        vyNote = 'Vy access is not enabled for this member';
      }
    }

    if (channel.kind !== 'dm') {
      await enqueueMessengerOutgoingWebhookEvent(ctx, {
        eventType: 'message.created',
        channelId: channel.id,
        messageId: row.id,
        senderKind: 'user',
        hasCard: false,
        occurredAt: row.created_at,
      });
    }

    ctx.audit({
      channelId: channel.id,
      messageId: row.id,
      parentMessageId: row.parent_message_id,
      objectType: row.object_type,
      objectId: row.object_id,
      approvalId: row.approval_id,
    });

    return {
      message: toMessageView(row, [], approvalCard),
      deduplicated: false,
      vyDispatch: {
        status: vyStatus,
        replyMessageId: null,
        note: vyNote,
      },
    };
  },
});

export const messengerMessageVyReply = defineCommand({
  name: 'messenger.message.vy_reply',
  input: zMessengerVyReplyRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'last_message_at',
      'message_count',
      'updated_at',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message', [
      'channel_id',
      'parent_message_id',
      'sender_kind',
      'author_user_id',
      'body',
      'mentions',
      'mentions_vy',
      'client_idempotency_key',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerMessageView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Vy replies must run in an authorized user context');
    }

    const vyCheck = await sql<{ allowed: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS allowed`.execute(ctx.trx);
    if (vyCheck.rows[0]?.allowed !== true) {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Vy access is not enabled for this member');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (channel.archived_at !== null) {
      throw new DomainError('CONFLICT', 409, 'Cannot post replies to an archived channel');
    }

    const findExisting = async () => {
      if (!input.clientIdempotencyKey) return undefined;
      return (await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(MESSAGE_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', channel.id)
        .where('sender_kind', '=', 'vy')
        .where('client_idempotency_key', '=', input.clientIdempotencyKey)
        .executeTakeFirst()) as MessageRow | undefined;
    };

    const existing = await findExisting();
    if (existing) {
      return toMessageView(existing, [], null);
    }

    if (input.parentMessageId) {
      const parent = await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(['id', 'channel_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.parentMessageId)
        .executeTakeFirst();
      if (!parent || parent.channel_id !== channel.id) {
        throw new DomainError('NOT_FOUND', 404, 'Parent message not found in this channel');
      }
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_messenger.message')
      .values({
        org_id: ctx.orgId,
        channel_id: channel.id,
        parent_message_id: input.parentMessageId ?? null,
        sender_kind: 'vy',
        author_user_id: null,
        body: input.body,
        mentions: JSON.stringify([]),
        mentions_vy: false,
        client_idempotency_key: input.clientIdempotencyKey ?? null,
      })
      .onConflict((oc) => oc.doNothing())
      .returning(MESSAGE_COLUMNS)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!inserted) {
      const raced = await findExisting();
      if (raced) return toMessageView(raced, [], null);
      throw new DomainError('CONFLICT', 409, 'Vy reply could not be recorded due to a concurrent write');
    }
    const row = inserted;

    ctx.audit({ channelId: channel.id, messageId: row.id, senderKind: 'vy' });
    return toMessageView(row, [], null);
  },
});

export const messengerMessageEdit = defineCommand({
  name: 'messenger.message.edit',
  input: zMessengerMessageEditInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message', [
      'body',
      'mentions_vy',
      'edited_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerMessageView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can edit messages');
    }
    const userId = ctx.actor.userId;

    const existing = (await ctx.trx
      .selectFrom('ludy_messenger.message')
      .select(MESSAGE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Message not found');
    }
    if (existing.deleted_at !== null) {
      throw new DomainError('CONFLICT', 409, 'Deleted messages cannot be edited');
    }
    if (existing.author_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the message author can edit this message');
    }

    const now = new Date();
    const updated = (await ctx.trx
      .updateTable('ludy_messenger.message')
      .set({
        body: input.body,
        mentions_vy: detectVyMention(input.body),
        edited_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('deleted_at', 'is', null)
      .returning(MESSAGE_COLUMNS)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!updated) {
      throw new DomainError('CONFLICT', 409, 'Deleted messages cannot be edited');
    }

    ctx.audit({ channelId: updated.channel_id, messageId: updated.id });
    return toMessageView(updated, [], null);
  },
});

export const messengerMessageDelete = defineCommand({
  name: 'messenger.message.delete',
  input: zMessengerMessageDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message', [
      'body',
      'app_card',
      'deleted_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerMessageView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can delete messages');
    }
    const userId = ctx.actor.userId;

    const existing = (await ctx.trx
      .selectFrom('ludy_messenger.message')
      .select(MESSAGE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Message not found');
    }
    if (existing.deleted_at !== null) {
      return toMessageView(existing, [], null);
    }

    if (existing.author_user_id !== userId) {
      const membership = await ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', existing.channel_id)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (membership?.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 403, 'Only the message author or channel owner can delete this message');
      }
    }

    const now = new Date();
    const updated = (await ctx.trx
      .updateTable('ludy_messenger.message')
      .set({
        body: '',
        app_card: null,
        deleted_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(MESSAGE_COLUMNS)
      .executeTakeFirstOrThrow()) as MessageRow;

    ctx.audit({ channelId: updated.channel_id, messageId: updated.id });
    return toMessageView(updated, [], null);
  },
});

export const messengerReactionToggle = defineCommand({
  name: 'messenger.reaction.toggle',
  input: zMessengerReactionToggleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message_reaction', [
      'channel_id',
      'message_id',
      'user_id',
      'emoji',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerReactionToggleResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can react to messages');
    }
    const userId = ctx.actor.userId;

    const message = await ctx.trx
      .selectFrom('ludy_messenger.message')
      .select(['id', 'channel_id', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    if (!message || message.deleted_at !== null) {
      throw new DomainError('NOT_FOUND', 404, 'Message not found');
    }

    const removed = await ctx.trx
      .deleteFrom('ludy_messenger.message_reaction')
      .where('org_id', '=', ctx.orgId)
      .where('message_id', '=', message.id)
      .where('user_id', '=', userId)
      .where('emoji', '=', input.emoji)
      .returning('id')
      .executeTakeFirst();

    if (removed) {
      ctx.audit({ channelId: message.channel_id, messageId: message.id, emoji: input.emoji, added: false });
      return { messageId: message.id, emoji: input.emoji, added: false };
    }

    const countRow = await ctx.trx
      .selectFrom('ludy_messenger.message_reaction')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('message_id', '=', message.id)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if ((countRow?.n ?? 0) >= MAX_REACTIONS_PER_USER_PER_MESSAGE) {
      throw new DomainError('VALIDATION', 422, 'Maximum reactions per message reached');
    }

    await ctx.trx
      .insertInto('ludy_messenger.message_reaction')
      .values({
        org_id: ctx.orgId,
        channel_id: message.channel_id,
        message_id: message.id,
        user_id: userId,
        emoji: input.emoji,
      })
      .execute();

    ctx.audit({ channelId: message.channel_id, messageId: message.id, emoji: input.emoji, added: true });
    return { messageId: message.id, emoji: input.emoji, added: true };
  },
});

export const messengerReadMark = defineCommand({
  name: 'messenger.read.mark',
  input: zMessengerReadMarkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'read_cursor', [
      'channel_id',
      'user_id',
      'last_read_message_id',
      'last_read_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerReadCursorView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can mark channels as read');
    }
    const userId = ctx.actor.userId;

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }

    let readMessageId: string | null = input.lastReadMessageId ?? null;
    let readAt: Date = new Date();
    if (readMessageId !== null) {
      const msg = await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(['id', 'channel_id', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', readMessageId)
        .executeTakeFirst();
      if (!msg || msg.channel_id !== channel.id) {
        throw new DomainError('NOT_FOUND', 404, 'Read cursor message not found in this channel');
      }
      readAt = msg.created_at;
    } else {
      const latest = await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(['id', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', channel.id)
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      readMessageId = latest?.id ?? null;
      if (latest) readAt = latest.created_at;
    }

    const now = new Date();
    const row = await ctx.trx
      .insertInto('ludy_messenger.read_cursor')
      .values({
        org_id: ctx.orgId,
        channel_id: channel.id,
        user_id: userId,
        last_read_message_id: readMessageId,
        last_read_at: readAt,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'channel_id', 'user_id']).doUpdateSet({
          last_read_message_id: sql`CASE WHEN ${readAt}::timestamptz >= ludy_messenger.read_cursor.last_read_at THEN ${readMessageId}::uuid ELSE ludy_messenger.read_cursor.last_read_message_id END`,
          last_read_at: sql`GREATEST(ludy_messenger.read_cursor.last_read_at, ${readAt}::timestamptz)`,
          updated_at: now,
        }),
      )
      .returning(['channel_id', 'user_id', 'last_read_message_id', 'last_read_at'])
      .executeTakeFirstOrThrow();

    return {
      channelId: row.channel_id,
      userId: row.user_id,
      lastReadMessageId: row.last_read_message_id,
      lastReadAt: row.last_read_at.toISOString(),
    };
  },
});

export const messengerMessageSystemPost = defineCommand({
  name: 'messenger.message.system_post',
  input: zMessengerMessageSystemPostInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'last_message_at',
      'message_count',
      'updated_at',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message', [
      'channel_id',
      'parent_message_id',
      'sender_kind',
      'author_user_id',
      'body',
      'mentions',
      'mentions_vy',
      'object_type',
      'object_id',
      'client_idempotency_key',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerMessageSystemPostResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only system actors can post system messages');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }
    if (channel.archived_at !== null) {
      throw new DomainError('CONFLICT', 409, 'Cannot post messages to an archived channel');
    }

    const findExistingByKey = async () => {
      if (!input.clientIdempotencyKey) return undefined;
      return (await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(MESSAGE_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', channel.id)
        .where('sender_kind', '=', 'system')
        .where('client_idempotency_key', '=', input.clientIdempotencyKey)
        .executeTakeFirst()) as MessageRow | undefined;
    };

    const existing = await findExistingByKey();
    if (existing) {
      return {
        message: toMessageView(existing, [], null),
        deduplicated: true,
      };
    }

    if (input.parentMessageId) {
      const parent = await ctx.trx
        .selectFrom('ludy_messenger.message')
        .select(['id', 'channel_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.parentMessageId)
        .executeTakeFirst();
      if (!parent || parent.channel_id !== channel.id) {
        throw new DomainError('NOT_FOUND', 404, 'Parent message not found in this channel');
      }
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_messenger.message')
      .values({
        org_id: ctx.orgId,
        channel_id: channel.id,
        parent_message_id: input.parentMessageId ?? null,
        sender_kind: 'system',
        author_user_id: null,
        body: input.body,
        mentions: JSON.stringify([]),
        mentions_vy: false,
        object_type: input.objectType ?? null,
        object_id: input.objectId ?? null,
        client_idempotency_key: input.clientIdempotencyKey ?? null,
      })
      .onConflict((oc) => oc.doNothing())
      .returning(MESSAGE_COLUMNS)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!inserted) {
      const raced = await findExistingByKey();
      if (raced) {
        return {
          message: toMessageView(raced, [], null),
          deduplicated: true,
        };
      }
      throw new DomainError('CONFLICT', 409, 'System message could not be recorded due to a concurrent write');
    }

    ctx.audit({
      channelId: channel.id,
      messageId: inserted.id,
      senderKind: 'system',
      objectType: inserted.object_type,
      objectId: inserted.object_id,
    });

    return {
      message: toMessageView(inserted, [], null),
      deduplicated: false,
    };
  },
});

export const messageCommands = [
  messengerMessageSend,
  messengerMessageVyReply,
  messengerMessageSystemPost,
  messengerMessageEdit,
  messengerMessageDelete,
  messengerReactionToggle,
  messengerReadMark,
];

export const messageQueries = [messengerMessageList, messengerMessageGet, messengerMessageVyReplyStatus];
