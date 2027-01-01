// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2A (#9580, Refs #9274): message posting (with per-sender idempotency, object-linked threads,
// inline Approval Card hydration, and @Vy mention detection), edits, soft deletes, reactions, and read cursors.
import { sql } from 'kysely';
import type { MemberRole, ProposalStatus } from '@ludy/db';
import {
  COWORKER_BY_MODULE,
  COWORKER_ROSTER,
  MESSENGER_ALLOWED_ATTACHMENT_TYPES,
  MESSENGER_COWORKER_KEYS,
  MESSENGER_DOC_MAX_BYTES,
  MESSENGER_IMAGE_MAX_BYTES,
  MESSENGER_INLINE_IMAGE_MAX_DIMENSION,
  MESSENGER_INLINE_IMAGE_MAX_PIXELS,
  MESSENGER_INLINE_IMAGE_TYPES,
  MESSENGER_MAX_ATTACHMENTS,
  MESSENGER_MAX_MENTIONS,
  MESSENGER_MESSAGE_IMAGE_MAX_PIXELS,
  tableWrite,
  vyLyDraftTitleForRole,
  zMessengerAppCard,
  zMessengerMentionCandidatesInput,
  zMessengerMessageChannelsInput,
  zMessengerMessageDeleteInput,
  zMessengerMessageEditInput,
  zMessengerMessageGetInput,
  zMessengerMessageListInput,
  zMessengerMessageSearchInput,
  zMessengerMessageSendInput,
  zMessengerMessageSystemPostInput,
  zMessengerReactionToggleInput,
  zMessengerReadMarkInput,
  zMessengerVyReplyRecordInput,
  zMessengerVyReplyStatusInput,
  type MessengerAppCard,
  type MessengerApprovalCardView,
  type MessengerAttachmentView,
  type MessengerChannelKind,
  type MessengerChannelMemberRole,
  type MessengerCoworkerDispatchView,
  type MessengerCoworkerKey,
  type MessengerCoworkerReadiness,
  type MessengerMentionCandidateCoworker,
  type MessengerMentionCandidateHuman,
  type MessengerMentionCandidatesResult,
  type MessengerMessageChannelRef,
  type MessengerMessageListResult,
  type MessengerMessageSearchResult,
  type MessengerMessageSenderKind,
  type MessengerMessageSendResult,
  type MessengerMessageSystemPostResult,
  type MessengerMessageView,
  type MessengerObjectType,
  type MessengerReactionSummary,
  type MessengerReactionToggleResult,
  type MessengerReadCursorView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadMessageAttachmentsByMessageIds } from './attachments.ts';
import {
  MESSENGER_COWORKER_ROLE_TITLES,
  detectCoworkerMentions,
  type CoworkerCustomNames,
} from './coworker-mention.ts';
import { messengerManifest } from './manifest.ts';
import { detectVyMention } from './vy-mention.ts';
import { enqueueMessengerOutgoingWebhookEvent } from './webhooks.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PARTICIPANTS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MAX_REACTIONS_PER_USER_PER_MESSAGE = 20;
const MENTION_CANDIDATE_DB_LIMIT = 200;
const COWORKER_AGENT_SCAN_LIMIT = 200;
const COWORKER_APP_NAME_PREFIX = 'coworker:';
const MAX_SEARCH_EXCERPT_LENGTH = 140;

function formatSearchExcerpt(body: string, maxLen = MAX_SEARCH_EXCERPT_LENGTH): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 3).trimEnd()}...`;
}

const COWORKER_MODULES = Object.keys(COWORKER_BY_MODULE);
const COWORKER_SWITCHABLE_MODULES: Readonly<Record<MessengerCoworkerKey, readonly string[]>> = {
  gm: [],
  finance: ['finance', 'hr'],
  marketing: ['social', 'ads', 'email'],
  sales: ['crm'],
};
const COWORKER_KILL_SWITCH_MODULES: Readonly<Record<MessengerCoworkerKey, readonly string[]>> = {
  gm: ['kernel', 'messenger'],
  finance: ['kernel', 'messenger', 'finance', 'hr'],
  marketing: ['kernel', 'messenger', 'social', 'ads', 'email'],
  sales: ['kernel', 'messenger', 'crm', 'conversations', 'conversation'],
};

interface ResolvedCoworkerState {
  coworkerKey: MessengerCoworkerKey;
  displayName: string;
  defaultName: string;
  roleTitle: string;
  readiness: MessengerCoworkerReadiness;
  agentIds: string[];
}

function encodeCoworkerAppName(key: MessengerCoworkerKey): string | null {
  return key === 'gm' ? null : `${COWORKER_APP_NAME_PREFIX}${key}`;
}

function decodeCoworkerKey(senderKind: MessengerMessageSenderKind, appName: string | null): MessengerCoworkerKey | null {
  if (senderKind !== 'vy') return null;
  if (!appName) return 'gm';
  if (appName.startsWith(COWORKER_APP_NAME_PREFIX)) {
    const raw = appName.slice(COWORKER_APP_NAME_PREFIX.length);
    if ((MESSENGER_COWORKER_KEYS as readonly string[]).includes(raw)) {
      return raw as MessengerCoworkerKey;
    }
  }
  return 'gm';
}

function normalizeSearchToken(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .trim()
    .toLowerCase();
}

async function loadMessengerCoworkers(
  ctx: Pick<QueryContext | CommandContext, 'orgId' | 'trx' | 'installed' | 'appEnabled'>,
): Promise<Record<MessengerCoworkerKey, ResolvedCoworkerState>> {
  const [agentRowsResult, entitlementRows, tenantRow] = await Promise.all([
    sql<{ id: string; module: string; name: string }>`
      SELECT a.id, t.module, a.display_name AS name
      FROM ludy_kernel.agent a
      JOIN ludy_kernel.agent_template t ON t.key = a.template_key
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND a.kind = 'org_chart'
        AND a.status <> 'retired'
        AND t.module IN (${sql.join(COWORKER_MODULES)})
      ORDER BY a.created_at, a.id
      LIMIT ${COWORKER_AGENT_SCAN_LIMIT}`.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['coworker_key', 'status', 'billing_entitled'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['apps_off'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);

  const appsOff = new Set<string>(tenantRow?.apps_off ?? []);
  const customNames: Partial<Record<MessengerCoworkerKey, string>> = {};
  const agentIdsByKey: Record<MessengerCoworkerKey, string[]> = {
    gm: [],
    finance: [],
    sales: [],
    marketing: [],
  };
  for (const row of agentRowsResult.rows) {
    const key = COWORKER_BY_MODULE[row.module];
    if (key === undefined || key === 'system' || key === 'analytics') continue;
    agentIdsByKey[key].push(row.id);
    if (!customNames[key] && row.name.trim().length > 0) {
      customNames[key] = row.name.trim();
    }
  }

  const entByKey = new Map<string, { status: string; billing_entitled: boolean }>();
  for (const row of entitlementRows) {
    entByKey.set(row.coworker_key, { status: row.status, billing_entitled: row.billing_entitled });
  }

  const out = {} as Record<MessengerCoworkerKey, ResolvedCoworkerState>;
  for (const key of MESSENGER_COWORKER_KEYS) {
    const defaultName = COWORKER_ROSTER[key];
    const displayName = customNames[key] ?? defaultName;
    const ent = entByKey.get(key);
    let readiness: MessengerCoworkerReadiness;

    if (key === 'gm') {
      readiness = ent && ent.status !== 'active' ? 'disabled' : 'active';
    } else if (!ent) {
      readiness = 'unhired';
    } else if (ent.status !== 'active') {
      readiness = 'disabled';
    } else if (!ent.billing_entitled) {
      readiness = 'unhired';
    } else {
      const switchable = COWORKER_SWITCHABLE_MODULES[key];
      let hasEnabledModule = switchable.length === 0;
      for (const mod of switchable) {
        const enabled = ctx.appEnabled
          ? await ctx.appEnabled(mod)
          : ctx.installed(mod) && !appsOff.has(mod);
        if (enabled) {
          hasEnabledModule = true;
          break;
        }
      }
      readiness = hasEnabledModule ? 'active' : 'disabled';
    }

    out[key] = {
      coworkerKey: key,
      displayName,
      defaultName,
      roleTitle: MESSENGER_COWORKER_ROLE_TITLES[key],
      readiness,
      agentIds: agentIdsByKey[key],
    };
  }
  return out;
}

function coworkerReplyIdempotencyKey(coworkerKey: MessengerCoworkerKey, triggerMessageId: string): string {
  return coworkerKey === 'gm' ? `vy-reply:${triggerMessageId}` : `coworker-reply:${coworkerKey}:${triggerMessageId}`;
}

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
  has_attachments: boolean;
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
  'has_attachments',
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
  attachments: MessengerAttachmentView[] = [],
): MessengerMessageView {
  const coworkerKey = decodeCoworkerKey(row.sender_kind, row.app_name);
  return {
    id: row.id,
    channelId: row.channel_id,
    parentMessageId: row.parent_message_id,
    senderKind: row.sender_kind,
    authorUserId: row.author_user_id,
    coworkerKey,
    appName: row.sender_kind === 'vy' ? null : (row.app_name ?? null),
    appCard: row.deleted_at ? null : parseAppCard(row.app_card),
    body: row.body,
    mentions: parseMentions(row.mentions),
    mentionsVy: row.mentions_vy,
    attachments: row.deleted_at ? [] : attachments,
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
    const attachmentMessageIds = pageRows.filter((r) => r.has_attachments && r.deleted_at === null).map((r) => r.id);
    const approvalIds = [...new Set(pageRows.map((r) => r.approval_id).filter((id): id is string => id !== null))];

    const [reactionRows, proposalRows, attachmentsByMessage] = await Promise.all([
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
      loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, attachmentMessageIds),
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
        title: vyLyDraftTitleForRole(p.kind, p.title, ctx.role),
        status: p.status as ProposalStatus,
        revision: p.revision,
      });
    }

    const items = pageRows.map((row) => {
      const reactions = reactionsByMessage.get(row.id) ?? [];
      const approvalCard = row.approval_id ? (approvalById.get(row.approval_id) ?? null) : null;
      return toMessageView(row, reactions, approvalCard, attachmentsByMessage.get(row.id) ?? []);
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

    const [reactionRows, proposalRow, attachmentsByMessage] = await Promise.all([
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
      row.has_attachments && row.deleted_at === null
        ? loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, [row.id])
        : Promise.resolve(new Map<string, MessengerAttachmentView[]>()),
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
          title: vyLyDraftTitleForRole(proposalRow.kind, proposalRow.title, ctx.role),
          status: proposalRow.status as ProposalStatus,
          revision: proposalRow.revision,
        }
      : null;

    return toMessageView(row, reactions, approvalCard, attachmentsByMessage.get(row.id) ?? []);
  },
});

export const messengerMessageChannels = defineQuery({
  name: 'messenger.message.channels',
  input: zMessengerMessageChannelsInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerMessageChannelRef[]> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger messages require a signed-in user');
    }
    const uniqueIds = [...new Set(input.messageIds)];
    if (uniqueIds.length === 0) return [];

    // Fail-closed: RLS on ludy_messenger.message + ludy_messenger.channel and the explicit
    // public/membership predicate ensure private/DM channelIds are never returned to non-members.
    const userId = ctx.actor.userId;
    const rows = await ctx.trx
      .selectFrom('ludy_messenger.message as m')
      .innerJoin('ludy_messenger.channel as c', (join) =>
        join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.channel_id'),
      )
      .select(['m.id as message_id', 'm.channel_id', 'm.parent_message_id'])
      .where('m.org_id', '=', ctx.orgId)
      .where('m.id', 'in', uniqueIds)
      .where((eb) =>
        eb.or([
          eb('c.kind', '=', 'public'),
          eb.exists(
            eb
              .selectFrom('ludy_messenger.channel_member as cm')
              .select('cm.user_id')
              .where('cm.org_id', '=', ctx.orgId)
              .whereRef('cm.channel_id', '=', 'c.id')
              .where('cm.user_id', '=', userId),
          ),
        ]),
      )
      .execute();

    return rows.map((row) => ({
      messageId: row.message_id,
      channelId: row.channel_id,
      parentMessageId: row.parent_message_id,
    }));
  },
});

export const messengerMessageSearch = defineQuery({
  name: 'messenger.message.search',
  input: zMessengerMessageSearchInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerMessageSearchResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger messages require a signed-in user');
    }
    const userId = ctx.actor.userId;

    if (input.channelId !== undefined) {
      const channel = await ctx.trx
        .selectFrom('ludy_messenger.channel as c')
        .select('c.id')
        .where('c.org_id', '=', ctx.orgId)
        .where('c.id', '=', input.channelId)
        .where('c.archived_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('c.kind', '=', 'public'),
            eb.exists(
              eb
                .selectFrom('ludy_messenger.channel_member as cm')
                .select('cm.user_id')
                .where('cm.org_id', '=', ctx.orgId)
                .whereRef('cm.channel_id', '=', 'c.id')
                .where('cm.user_id', '=', userId),
            ),
          ]),
        )
        .executeTakeFirst();
      if (!channel) {
        throw new DomainError('NOT_FOUND', 404, 'Channel not found');
      }
    }

    const limit = input.limit ?? 8;

    interface MessageSearchRow {
      message_id: string;
      channel_id: string;
      channel_name: string;
      channel_kind: MessengerChannelKind;
      parent_message_id: string | null;
      sender_kind: MessengerMessageSenderKind;
      author_user_id: string | null;
      body: string;
      created_at: Date | string;
    }

    const { rows } = await sql<MessageSearchRow>`
      WITH q AS (
        SELECT ludy_kernel.search_query(${input.q}) AS tsq
      ),
      accessible_channels AS (
        SELECT c.id, c.name, c.kind
          FROM ludy_messenger.channel c
         WHERE c.org_id = ${ctx.orgId}::uuid
           AND c.archived_at IS NULL
           ${input.channelId ? sql`AND c.id = ${input.channelId}::uuid` : sql``}
           AND (
             c.kind = 'public'
             OR EXISTS (
               SELECT 1
                 FROM ludy_messenger.channel_member cm
                WHERE cm.org_id = c.org_id
                  AND cm.channel_id = c.id
                  AND cm.user_id = ${userId}::uuid
             )
           )
      ),
      recent_candidates AS (
        SELECT m.id,
               m.channel_id,
               c.name AS channel_name,
               c.kind AS channel_kind,
               m.parent_message_id,
               m.sender_kind,
               m.author_user_id,
               m.body,
               m.created_at
          FROM accessible_channels c
          JOIN ludy_messenger.message m
            ON m.org_id = ${ctx.orgId}::uuid
           AND m.channel_id = c.id
         WHERE m.deleted_at IS NULL
         ORDER BY m.id DESC
         LIMIT 5000
      )
      SELECT rc.id AS message_id,
             rc.channel_id,
             rc.channel_name,
             rc.channel_kind,
             rc.parent_message_id,
             rc.sender_kind,
             rc.author_user_id,
             rc.body,
             rc.created_at
        FROM recent_candidates rc
        CROSS JOIN q
        CROSS JOIN LATERAL (SELECT ludy_kernel.search_vector(rc.body) AS vec) v
       WHERE q.tsq IS NOT NULL
         AND v.vec @@ q.tsq
       ORDER BY pg_catalog.ts_rank(v.vec, q.tsq) DESC NULLS LAST,
                rc.created_at DESC,
                rc.id DESC
       LIMIT ${limit}
    `.execute(ctx.trx);

    return {
      hits: rows.map((row) => ({
        messageId: row.message_id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        channelKind: row.channel_kind,
        parentMessageId: row.parent_message_id,
        senderKind: row.sender_kind,
        authorUserId: row.author_user_id,
        excerpt: formatSearchExcerpt(row.body),
        createdAt:
          row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
      })),
    };
  },
});

export interface MessengerVyReplyStatusView {
  allowed: boolean;
  existingReplyId: string | null;
  killSwitched?: boolean;
  channelKind?: MessengerChannelKind;
  coworkerKey?: MessengerCoworkerKey;
  displayName?: string;
  readiness?: MessengerCoworkerReadiness;
  customNames?: CoworkerCustomNames;
  mentionedHumanNames?: string[];
}

export const messengerMessageVyReplyStatus = defineQuery({
  name: 'messenger.message.vy_reply_status',
  input: zMessengerVyReplyStatusInput,
  access: PARTICIPANTS,
  handler: async (ctx, input): Promise<MessengerVyReplyStatusView> => {
    if (ctx.actor.type !== 'user') {
      return { allowed: false, existingReplyId: null };
    }
    const coworkerKey: MessengerCoworkerKey = input.coworkerKey ?? 'gm';
    const coworkers = await loadMessengerCoworkers(ctx);
    const info = coworkers[coworkerKey];
    const customNames: CoworkerCustomNames = {};
    for (const key of MESSENGER_COWORKER_KEYS) {
      customNames[key] = coworkers[key].displayName;
    }

    const vyCheck = await sql<{ allowed: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS allowed`.execute(ctx.trx);
    const allowed = vyCheck.rows[0]?.allowed === true;
    if (!allowed) {
      return {
        allowed: false,
        existingReplyId: null,
        coworkerKey,
        displayName: info.displayName,
        readiness: info.readiness,
        customNames,
      };
    }

    const idempotencyKey = coworkerReplyIdempotencyKey(coworkerKey, input.triggerMessageId);
    const [existing, channel, triggerMsg] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_messenger.message')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', input.channelId)
        .where('sender_kind', '=', 'vy')
        .where('client_idempotency_key', '=', idempotencyKey)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_messenger.channel')
        .select('kind')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.channelId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_messenger.message')
        .select('mentions')
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', input.channelId)
        .where('id', '=', input.triggerMessageId)
        .executeTakeFirst(),
    ]);

    const mentionIds = triggerMsg ? parseMentions(triggerMsg.mentions) : [];
    const mentionedHumanNames: string[] = [];
    if (mentionIds.length > 0) {
      const { rows: profiles } = await sql<{ display_name: string | null }>`
        SELECT display_name
        FROM ludy_kernel.member_profiles(${mentionIds}::uuid[])`.execute(ctx.trx);
      const seenNames = new Set<string>();
      for (const profile of profiles) {
        if (typeof profile.display_name === 'string') {
          const normalized = profile.display_name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
          if (normalized.length > 0 && !seenNames.has(normalized)) {
            seenNames.add(normalized);
            mentionedHumanNames.push(normalized);
          }
        }
      }
    }

    const moduleTargets = COWORKER_KILL_SWITCH_MODULES[coworkerKey];
    const agentTargets = [...new Set([coworkerKey, ...info.agentIds])];
    const killCheck = await sql<{ stopped: boolean }>`
      SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${ctx.orgId}::uuid
          AND k.released_at IS NULL
          AND (
            k.scope = 'org'
            OR (k.scope = 'module' AND k.target = ANY(${moduleTargets}::text[]))
            OR (k.scope = 'agent' AND k.target = ANY(${agentTargets}::text[]))
          )
      ) AS stopped`.execute(ctx.trx);

    return {
      allowed: true,
      existingReplyId: existing?.id ?? null,
      killSwitched: killCheck.rows[0]?.stopped === true,
      ...(channel ? { channelKind: channel.kind as MessengerChannelKind } : {}),
      coworkerKey,
      displayName: info.displayName,
      readiness: info.readiness,
      customNames,
      ...(mentionedHumanNames.length > 0 ? { mentionedHumanNames } : {}),
    };
  },
});

export const messengerMentionCandidates = defineQuery({
  name: 'messenger.mention.candidates',
  input: zMessengerMentionCandidatesInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerMentionCandidatesResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Messenger mention candidates require a signed-in user');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    }

    const [memberRows, coworkerMap] = await Promise.all([
      channel.kind === 'public'
        ? sql<{ user_id: string; channel_role: string | null }>`
            SELECT tm.user_id, cm.role AS channel_role
            FROM ludy_kernel.tenant_member tm
            LEFT JOIN ludy_messenger.channel_member cm
              ON cm.org_id = tm.org_id
             AND cm.channel_id = ${channel.id}::uuid
             AND cm.user_id = tm.user_id
            WHERE tm.org_id = ${ctx.orgId}::uuid
            ORDER BY (cm.role IS NOT NULL) DESC, tm.user_id ASC
            LIMIT ${MENTION_CANDIDATE_DB_LIMIT}`.execute(ctx.trx)
        : sql<{ user_id: string; channel_role: string | null }>`
            SELECT cm.user_id, cm.role AS channel_role
            FROM ludy_messenger.channel_member cm
            JOIN ludy_kernel.tenant_member tm
              ON tm.org_id = cm.org_id
             AND tm.user_id = cm.user_id
            WHERE cm.org_id = ${ctx.orgId}::uuid
              AND cm.channel_id = ${channel.id}::uuid
            ORDER BY cm.joined_at ASC, cm.user_id ASC
            LIMIT ${MENTION_CANDIDATE_DB_LIMIT}`.execute(ctx.trx),
      loadMessengerCoworkers(ctx),
    ]);

    const userIds = memberRows.rows.map((r) => r.user_id);
    const profileMap = new Map<string, string | null>();
    if (userIds.length > 0) {
      const { rows: profiles } = await sql<{ user_id: string; display_name: string | null }>`
        SELECT user_id, display_name
        FROM ludy_kernel.member_profiles(${userIds}::uuid[])`.execute(ctx.trx);
      for (const profile of profiles) {
        profileMap.set(profile.user_id, profile.display_name);
      }
    }

    const qNorm = input.q ? normalizeSearchToken(input.q) : '';

    const humans: MessengerMentionCandidateHuman[] = [];
    for (const row of memberRows.rows) {
      const displayName = profileMap.get(row.user_id) ?? null;
      if (qNorm.length > 0) {
        const hay = displayName ? normalizeSearchToken(displayName) : '';
        if (!hay.includes(qNorm)) continue;
      }
      const role: MessengerChannelMemberRole | null =
        row.channel_role === 'owner' || row.channel_role === 'member' ? row.channel_role : null;
      humans.push({
        userId: row.user_id,
        displayName,
        role,
      });
      if (humans.length >= input.limit) break;
    }

    const coworkers: MessengerMentionCandidateCoworker[] = [];
    for (const key of MESSENGER_COWORKER_KEYS) {
      const state = coworkerMap[key];
      if (qNorm.length > 0) {
        const matches =
          normalizeSearchToken(state.displayName).includes(qNorm) ||
          normalizeSearchToken(state.defaultName).includes(qNorm) ||
          normalizeSearchToken(state.roleTitle).includes(qNorm) ||
          key.includes(qNorm);
        if (!matches) continue;
      }
      coworkers.push({
        coworkerKey: state.coworkerKey,
        displayName: state.displayName,
        defaultName: state.defaultName,
        roleTitle: state.roleTitle,
        readiness: state.readiness,
      });
    }

    return { humans, coworkers };
  },
});

export function assertMessengerMessageImagePixelBudget(
  images: ReadonlyArray<{ width: number | null; height: number | null }>,
): void {
  let totalImagePixels = 0;
  for (const img of images) {
    if (img.width === null || img.height === null) continue;
    const w = img.width;
    const h = img.height;
    const pixels = w * h;
    if (
      !Number.isSafeInteger(w) ||
      !Number.isSafeInteger(h) ||
      w < 1 ||
      h < 1 ||
      w > MESSENGER_INLINE_IMAGE_MAX_DIMENSION ||
      h > MESSENGER_INLINE_IMAGE_MAX_DIMENSION ||
      !Number.isSafeInteger(pixels) ||
      pixels > MESSENGER_INLINE_IMAGE_MAX_PIXELS
    ) {
      throw new DomainError(
        'ATTACHMENT_TOO_LARGE',
        413,
        `One or more inline images exceed the ${MESSENGER_INLINE_IMAGE_MAX_PIXELS / 1_000_000} MP / ${MESSENGER_INLINE_IMAGE_MAX_DIMENSION} px limit`,
      );
    }
    totalImagePixels += pixels;
    if (!Number.isSafeInteger(totalImagePixels) || totalImagePixels > MESSENGER_MESSAGE_IMAGE_MAX_PIXELS) {
      throw new DomainError(
        'ATTACHMENT_TOO_LARGE',
        413,
        `Total inline image resolution exceeds the ${MESSENGER_MESSAGE_IMAGE_MAX_PIXELS / 1_000_000} MP per-message limit`,
      );
    }
  }
}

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
      'has_attachments',
      'object_type',
      'object_id',
      'approval_id',
      'client_idempotency_key',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message_attachment', [
      'message_id',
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
      const existingAtts =
        existing.has_attachments && existing.deleted_at === null
          ? (await loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, [existing.id])).get(existing.id) ?? []
          : [];
      return {
        message: toMessageView(existing, [], null, existingAtts),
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
        title: vyLyDraftTitleForRole(proposal.kind, proposal.title, ctx.role),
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

    const mentions = [...new Set((input.mentions ?? []).map((id) => id.toLowerCase()))];
    if (mentions.length > MESSENGER_MAX_MENTIONS) {
      throw new DomainError('VALIDATION', 422, `At most ${MESSENGER_MAX_MENTIONS} human mentions are allowed per message`);
    }

    const attachmentFileIds = [...new Set((input.attachmentFileIds ?? []).map((id) => id.toLowerCase()))];
    if (attachmentFileIds.length > MESSENGER_MAX_ATTACHMENTS) {
      throw new DomainError('VALIDATION', 422, `At most ${MESSENGER_MAX_ATTACHMENTS} attachments are allowed per message`);
    }
    const attachments: MessengerAttachmentView[] = [];
    if (attachmentFileIds.length > 0) {
      const attRows = await ctx.trx
        .selectFrom('ludy_messenger.message_attachment')
        .select(['id', 'channel_id', 'message_id', 'author_user_id', 'filename', 'content_type', 'size_bytes', 'image_width', 'image_height'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', attachmentFileIds)
        .forUpdate()
        .execute();
      if (attRows.length !== attachmentFileIds.length) {
        const raced = await findExistingByKey();
        if (raced) {
          const racedAtts =
            raced.has_attachments && raced.deleted_at === null
              ? (await loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, [raced.id])).get(raced.id) ?? []
              : [];
          return {
            message: toMessageView(raced, [], approvalCard, racedAtts),
            deduplicated: true,
            vyDispatch: { status: 'none', replyMessageId: null, note: null },
          };
        }
        throw new DomainError('VALIDATION', 422, 'One or more draft attachments could not be found in this channel');
      }
      const attById = new Map(attRows.map((r) => [r.id.toLowerCase(), r]));
      const inlineImageDims: Array<{ width: number | null; height: number | null }> = [];
      for (const fileId of attachmentFileIds) {
        const att = attById.get(fileId);
        if (!att || att.channel_id !== channel.id || att.message_id !== null) {
          if (att?.message_id !== null) {
            const raced = await findExistingByKey();
            if (raced) {
              const racedAtts =
                raced.has_attachments && raced.deleted_at === null
                  ? (await loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, [raced.id])).get(raced.id) ?? []
                  : [];
              return {
                message: toMessageView(raced, [], approvalCard, racedAtts),
                deduplicated: true,
                vyDispatch: { status: 'none', replyMessageId: null, note: null },
              };
            }
          }
          throw new DomainError('VALIDATION', 422, 'One or more attachments are already attached or belong to another channel');
        }
        if (att.author_user_id !== userId) {
          throw new DomainError('FORBIDDEN', 403, 'You can only attach files that you uploaded');
        }
        if (!(MESSENGER_ALLOWED_ATTACHMENT_TYPES as readonly string[]).includes(att.content_type)) {
          throw new DomainError('UNSUPPORTED_FILE_TYPE', 415, 'One or more attachments have an unsupported file type');
        }
        const isInlineImage = (MESSENGER_INLINE_IMAGE_TYPES as readonly string[]).includes(att.content_type);
        const maxBytes = isInlineImage ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
        if (!Number.isSafeInteger(att.size_bytes) || att.size_bytes < 1 || att.size_bytes > maxBytes) {
          throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'One or more attachments exceed the size limit');
        }
        if (isInlineImage) {
          inlineImageDims.push({ width: att.image_width, height: att.image_height });
        }
        attachments.push({
          fileId: att.id,
          filename: att.filename,
          contentType: att.content_type,
          sizeBytes: att.size_bytes,
          ...(att.image_width !== null && att.image_height !== null
            ? { imageWidth: att.image_width, imageHeight: att.image_height }
            : {}),
        });
      }
      assertMessengerMessageImagePixelBudget(inlineImageDims);
    }

    const mentionedHumanNames = new Set<string>();
    if (mentions.length > 0) {
      const activeOrgMembers = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', mentions)
        .execute();
      if (activeOrgMembers.length !== mentions.length) {
        throw new DomainError(
          'VALIDATION',
          422,
          'One or more mentioned users are not active members of this organization',
        );
      }
      if (channel.kind === 'private' || channel.kind === 'dm') {
        const channelMembers = await ctx.trx
          .selectFrom('ludy_messenger.channel_member')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('channel_id', '=', channel.id)
          .where('user_id', 'in', mentions)
          .execute();
        if (channelMembers.length !== mentions.length) {
          throw new DomainError(
            'VALIDATION',
            422,
            'One or more mentioned users are not members of this channel',
          );
        }
      }
      // Resolve explicitly mentioned human teammate names so a human named e.g. "Ly" or "Minh Anh"
      // never accidentally triggers the AI coworker of the same name.
      const { rows: mentionedProfiles } = await sql<{ display_name: string | null }>`
        SELECT display_name
        FROM ludy_kernel.member_profiles(${mentions}::uuid[])`.execute(ctx.trx);
      for (const profile of mentionedProfiles) {
        if (typeof profile.display_name === 'string') {
          const normalized = profile.display_name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
          if (normalized.length > 0) mentionedHumanNames.add(normalized);
        }
      }
    }

    const coworkerMap = await loadMessengerCoworkers(ctx);
    const customNames: CoworkerCustomNames = {
      gm: coworkerMap.gm.displayName,
      finance: coworkerMap.finance.displayName,
      marketing: coworkerMap.marketing.displayName,
      sales: coworkerMap.sales.displayName,
    };
    const mentionedCoworkers = detectCoworkerMentions(
      input.body,
      customNames,
      MESSENGER_COWORKER_KEYS,
      mentionedHumanNames.size > 0 ? mentionedHumanNames : undefined,
    );
    const mentionsVy = mentionedCoworkers.includes('gm');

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
        has_attachments: attachments.length > 0,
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
        const racedAtts =
          raced.has_attachments && raced.deleted_at === null
            ? (await loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, [raced.id])).get(raced.id) ?? []
            : [];
        return {
          message: toMessageView(raced, [], approvalCard, racedAtts),
          deduplicated: true,
          vyDispatch: { status: 'none', replyMessageId: null, note: null },
        };
      }
      throw new DomainError('CONFLICT', 409, 'Message could not be recorded due to a concurrent write');
    }
    const row = inserted;

    if (attachmentFileIds.length > 0) {
      const bound = await ctx.trx
        .updateTable('ludy_messenger.message_attachment')
        .set({ message_id: row.id })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', attachmentFileIds)
        .where('channel_id', '=', channel.id)
        .where('message_id', 'is', null)
        .where('author_user_id', '=', userId)
        .returning('id')
        .execute();
      if (bound.length !== attachmentFileIds.length) {
        throw new DomainError('CONFLICT', 409, 'One or more attachments could not be bound to this message');
      }
    }

    const selfUserIdLower = userId.toLowerCase();
    const notifyTargets = mentions.filter((mentionedUserId) => mentionedUserId !== selfUserIdLower);
    if (notifyTargets.length > 0) {
      await ctx.emit('messenger.message.mentioned', {
        channelId: channel.id,
        messageId: row.id,
        parentMessageId: row.parent_message_id,
        mentionedUserIds: notifyTargets,
      });
    }

    let vyStatus: 'none' | 'queued' | 'not_allowed' = 'none';
    let vyNote: string | null = null;
    let coworkerDispatches: MessengerCoworkerDispatchView[] = [];
    if (mentionedCoworkers.length > 0) {
      const vyCheck = await sql<{ allowed: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS allowed`.execute(ctx.trx);
      const allowed = vyCheck.rows[0]?.allowed === true;
      coworkerDispatches = mentionedCoworkers.map((key) => ({
        coworkerKey: key,
        displayName: coworkerMap[key].displayName,
        status: allowed ? 'queued' : 'not_allowed',
        replyMessageId: null,
        proposalId: null,
        note: allowed ? null : 'Vy access is not enabled for this member',
      }));
      if (mentionsVy) {
        vyStatus = allowed ? 'queued' : 'not_allowed';
        vyNote = allowed ? null : 'Vy access is not enabled for this member';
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
      mentionCount: notifyTargets.length,
      coworkerMentionCount: mentionedCoworkers.length,
    });

    return {
      message: toMessageView(row, [], approvalCard, attachments),
      deduplicated: false,
      vyDispatch: {
        status: vyStatus,
        replyMessageId: null,
        note: vyNote,
      },
      ...(coworkerDispatches.length > 0 ? { coworkerDispatches } : {}),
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
      'app_name',
      'body',
      'mentions',
      'mentions_vy',
      'approval_id',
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

    const coworkerKey: MessengerCoworkerKey = input.coworkerKey ?? 'gm';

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
      let existingApprovalCard: MessengerApprovalCardView | null = null;
      if (existing.approval_id !== null) {
        const existingProposal = await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select(['id', 'kind', 'title', 'status', 'revision'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.approval_id)
          .executeTakeFirst();
        if (existingProposal) {
          existingApprovalCard = {
            id: existingProposal.id,
            kind: existingProposal.kind,
            title: vyLyDraftTitleForRole(existingProposal.kind, existingProposal.title, ctx.role),
            status: existingProposal.status as ProposalStatus,
            revision: existingProposal.revision,
          };
        }
      }
      return toMessageView(existing, [], existingApprovalCard);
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
        title: vyLyDraftTitleForRole(proposal.kind, proposal.title, ctx.role),
        status: proposal.status as ProposalStatus,
        revision: proposal.revision,
      };
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_messenger.message')
      .values({
        org_id: ctx.orgId,
        channel_id: channel.id,
        parent_message_id: input.parentMessageId ?? null,
        sender_kind: 'vy',
        author_user_id: null,
        app_name: encodeCoworkerAppName(coworkerKey),
        body: input.body,
        mentions: JSON.stringify([]),
        mentions_vy: false,
        approval_id: input.approvalId ?? null,
        client_idempotency_key: input.clientIdempotencyKey ?? null,
      })
      .onConflict((oc) => oc.doNothing())
      .returning(MESSAGE_COLUMNS)
      .executeTakeFirst()) as MessageRow | undefined;

    if (!inserted) {
      const raced = await findExisting();
      if (raced) return toMessageView(raced, [], approvalCard);
      throw new DomainError('CONFLICT', 409, 'Vy reply could not be recorded due to a concurrent write');
    }
    const row = inserted;

    ctx.audit({
      channelId: channel.id,
      messageId: row.id,
      parentMessageId: row.parent_message_id,
      senderKind: 'vy',
      coworkerKey,
      ...(row.approval_id ? { approvalId: row.approval_id } : {}),
    });
    return toMessageView(row, [], approvalCard);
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

    const editedAtts =
      updated.has_attachments && updated.deleted_at === null
        ? (await loadMessageAttachmentsByMessageIds(ctx.trx, ctx.orgId, [updated.id])).get(updated.id) ?? []
        : [];
    ctx.audit({ channelId: updated.channel_id, messageId: updated.id });
    return toMessageView(updated, [], null, editedAtts);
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
      'has_attachments',
      'deleted_at',
      'updated_at',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message_attachment', [
      'id',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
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
    await ctx.trx
      .deleteFrom('ludy_messenger.message_attachment')
      .where('org_id', '=', ctx.orgId)
      .where('message_id', '=', existing.id)
      .execute();
    const updated = (await ctx.trx
      .updateTable('ludy_messenger.message')
      .set({
        body: '',
        app_card: null,
        has_attachments: false,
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

export const messageQueries = [
  messengerMessageList,
  messengerMessageGet,
  messengerMessageChannels,
  messengerMessageSearch,
  messengerMessageVyReplyStatus,
  messengerMentionCandidates,
];
