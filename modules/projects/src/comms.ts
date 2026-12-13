// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15G Slice 1 (#7717, Refs #7715; docs/plan/projects-comms-wave15g.md):
// Async Project Comms (Channels, Threads, Messages, Read Cursors & Cross-Project Inbox).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_COMMS_ATTACHMENTS_MAX,
  PROJECT_COMMS_ATTACHMENT_FILENAME_MAX,
  PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
  PROJECT_COMMS_CHANNELS_MAX,
  PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  PROJECT_COMMS_ORIGIN_LIMIT_MAX,
  PROJECT_COMMS_ORIGIN_PREVIEW_MAX,
  PROJECT_COMMS_REACTION_EMOJIS_MAX,
  PROJECT_COMMS_SCHEDULE_MAX_DAYS,
  PROJECT_COMMS_THREAD_TITLE_MAX,
  auditValue,
  tableWrite,
  zId,
  zProjectCommsAiDigestSourceInput,
  zProjectCommsAttachmentDeleteInput,
  zProjectCommsAttachmentListInput,
  zProjectCommsBookmarkAddInput,
  zProjectCommsBookmarkRemoveInput,
  zProjectCommsBookmarksListInput,
  zProjectCommsChannelCreateInput,
  zProjectCommsChannelListInput,
  zProjectCommsChannelUpdateInput,
  zProjectCommsInboxListInput,
  zProjectCommsMessageConvertToTaskInput,
  zProjectCommsMessageCreateInput,
  zProjectCommsMessageOriginForTaskInput,
  zProjectCommsMessageReactInput,
  zProjectCommsMessageUpdateInput,
  zProjectCommsScheduledCancelInput,
  zProjectCommsScheduledListInput,
  zProjectCommsScheduledPublishDueInput,
  zProjectCommsScheduledUpdateInput,
  zProjectCommsSearchInput,
  zProjectCommsThreadCreateInput,
  zProjectCommsThreadGetInput,
  zProjectCommsThreadListInput,
  zProjectCommsThreadMarkReadInput,
  zProjectCommsThreadUpdateInput,
  type ProjectCommsAttachmentDeleteResult,
  type ProjectCommsAttachmentItem,
  type ProjectCommsAttachmentListResult,
  type ProjectCommsBookmarkItem,
  type ProjectCommsBookmarkMutateResult,
  type ProjectCommsBookmarksListResult,
  type ProjectCommsChannelItem,
  type ProjectCommsChannelListResult,
  type ProjectCommsChannelMutateResult,
  type ProjectCommsInboxItem,
  type ProjectCommsInboxListResult,
  type ProjectCommsMessageConvertToTaskResult,
  type ProjectCommsMessageCreateResult,
  type ProjectCommsMessageItem,
  type ProjectCommsMessageMutateResult,
  type ProjectCommsMessageOriginForTaskResult,
  type ProjectCommsOriginMessageItem,
  type ProjectCommsScheduledCancelResult,
  type ProjectCommsScheduledItem,
  type ProjectCommsScheduledListResult,
  type ProjectCommsScheduledPublishDueResult,
  type ProjectCommsScheduledUpdateResult,
  type ProjectCommsSearchHit,
  type ProjectCommsSearchResult,
  type ProjectCommsThreadCreateResult,
  type ProjectCommsThreadGetResult,
  type ProjectCommsThreadItem,
  type ProjectCommsThreadListResult,
  type ProjectCommsThreadMarkReadResult,
  type ProjectCommsThreadMutateResult,
  type ProjectCommsThreadStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { projectsManifest } from './manifest.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, WRITERS, assertNotArchived, loadProject, memberProfilesMap, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_COMMS_ATTACHMENT = TABLES.ludy_projects.project_comms_attachment;
const CHANNEL_LIST_MAX = 100;
const PARTICIPANTS_NOTIFY_MAX = 100;

export interface ProjectCommsAttachmentDownloadMeta {
  attachmentId: string;
  projectId: string;
  threadId: string;
  messageId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
}

interface CommsAttachmentRow {
  id: string;
  project_id: string;
  thread_id: string;
  message_id: string;
  uploaded_by: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: Date | string;
}

function toCommsAttachmentItem(row: CommsAttachmentRow): ProjectCommsAttachmentItem {
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id,
    messageId: row.message_id,
    uploadedBy: row.uploaded_by,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    createdAt: iso(row.created_at),
  };
}

const commsAttachmentNotFound = () =>
  new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');

interface ChannelRow {
  id: string;
  project_id: string;
  slug: string;
  name: string;
  description: string;
  is_default: boolean;
  archived_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  thread_count?: number | string;
  unread_count?: number | string;
}

interface ThreadRow {
  id: string;
  project_id: string;
  channel_id: string;
  channel_slug: string;
  channel_name: string;
  title: string;
  status: ProjectCommsThreadStatus;
  pinned: boolean;
  linked_task_id: string | null;
  created_by: string | null;
  last_message_at: Date | string;
  message_count: number;
  unread_count: number | string;
  muted: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MessageRow {
  id: string;
  project_id: string;
  thread_id: string;
  author_user_id: string | null;
  body: string;
  mentions: unknown;
  linked_task_id: string | null;
  reactions: unknown;
  edited_at: Date | string | null;
  deleted_at: Date | string | null;
  scheduled_for: Date | string | null;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function parseMentions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function parseReactions(raw: unknown): Record<string, string[]> {
  const out = Object.create(null) as Record<string, string[]>;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  for (const [emoji, users] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(users)) continue;
    const cleaned = users.filter((u): u is string => typeof u === 'string');
    if (cleaned.length > 0) out[emoji] = cleaned;
  }
  return out;
}

function toChannelItem(row: ChannelRow): ProjectCommsChannelItem {
  return {
    id: row.id,
    projectId: row.project_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    isDefault: row.is_default,
    archivedAt: isoOrNull(row.archived_at),
    threadCount: Number(row.thread_count ?? 0),
    unreadCount: Number(row.unread_count ?? 0),
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toThreadItem(row: ThreadRow): ProjectCommsThreadItem {
  return {
    id: row.id,
    projectId: row.project_id,
    channelId: row.channel_id,
    channelSlug: row.channel_slug,
    channelName: row.channel_name,
    title: row.title,
    status: row.status,
    pinned: row.pinned,
    linkedTaskId: row.linked_task_id,
    createdBy: row.created_by,
    lastMessageAt: iso(row.last_message_at),
    messageCount: Number(row.message_count ?? 0),
    unreadCount: Number(row.unread_count ?? 0),
    muted: Boolean(row.muted),
    archivedAt: isoOrNull(row.archived_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toMessageItem(row: MessageRow): ProjectCommsMessageItem {
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id,
    authorUserId: row.author_user_id,
    body: row.deleted_at ? '' : row.body,
    mentions: row.deleted_at ? [] : parseMentions(row.mentions),
    linkedTaskId: row.linked_task_id,
    reactions: parseReactions(row.reactions),
    editedAt: isoOrNull(row.edited_at),
    deletedAt: isoOrNull(row.deleted_at),
    scheduledFor: isoOrNull(row.scheduled_for),
    publishedAt: isoOrNull(row.published_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const SEARCH_EXCERPT_MAX = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

function foldVietnameseToken(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function buildSearchExcerpt(body: string, query: string): string {
  const compact = body.replace(/\s+/g, ' ').trim();
  if (compact.length <= SEARCH_EXCERPT_MAX) return compact;

  const queryTokens = foldVietnameseToken(query)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
    .slice(0, 8);

  let matchIndex = -1;
  if (queryTokens.length > 0) {
    const wordRegex = /[\p{L}\p{N}]+/gu;
    let match: RegExpExecArray | null = wordRegex.exec(compact);
    while (match !== null) {
      const foldedWord = foldVietnameseToken(match[0]);
      if (queryTokens.some((tok) => foldedWord.startsWith(tok))) {
        matchIndex = match.index;
        break;
      }
      match = wordRegex.exec(compact);
    }
  }

  if (matchIndex <= 40) {
    return `${compact.slice(0, SEARCH_EXCERPT_MAX - 3).trimEnd()}...`;
  }
  const start = Math.max(0, matchIndex - 48);
  const end = Math.min(compact.length, start + SEARCH_EXCERPT_MAX - 6);
  const slice = compact.slice(start, end).trim();
  return `${start > 0 ? '...' : ''}${slice}${end < compact.length ? '...' : ''}`;
}

function assertValidScheduledFor(raw: string, now: Date): Date {
  const parsed = new Date(raw);
  const ms = parsed.getTime();
  if (Number.isNaN(ms) || ms <= now.getTime() || ms > now.getTime() + PROJECT_COMMS_SCHEDULE_MAX_DAYS * DAY_MS) {
    throw new DomainError(
      'COMMS_SCHEDULED_FOR_INVALID',
      422,
      'Thời gian hẹn gửi phải nằm trong tương lai và không quá 90 ngày',
    );
  }
  return parsed;
}

function isPendingScheduled(row: { scheduled_for: Date | string | null; published_at: Date | string | null }): boolean {
  return row.scheduled_for !== null && row.published_at === null;
}

function channelNotFound(): DomainError {
  return new DomainError('COMMS_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh thảo luận');
}

function threadNotFound(): DomainError {
  return new DomainError('COMMS_THREAD_NOT_FOUND', 404, 'Không tìm thấy chủ đề thảo luận');
}

function messageNotFound(): DomainError {
  return new DomainError('COMMS_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn');
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

async function lockChannelScope(trx: Trx, orgId: string, projectId: string): Promise<void> {
  const key = `ludy_projects.project_comms_channel:${orgId}:${projectId}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

async function ensureDefaultChannel(
  ctx: CommandContext,
  projectId: string,
  userId: string,
): Promise<ChannelRow> {
  const existing = await ctx.trx
    .selectFrom('ludy_projects.project_comms_channel')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', projectId)
    .where('is_default', '=', true)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (existing) return existing;

  await lockChannelScope(ctx.trx, ctx.orgId, projectId);
  const afterLock = await ctx.trx
    .selectFrom('ludy_projects.project_comms_channel')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', projectId)
    .where('is_default', '=', true)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (afterLock) return afterLock;

  const bySlug = await ctx.trx
    .selectFrom('ludy_projects.project_comms_channel')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', projectId)
    .where('slug', '=', PROJECT_COMMS_DEFAULT_CHANNEL_SLUG)
    .executeTakeFirst();
  if (bySlug) {
    const promoted = await ctx.trx
      .updateTable('ludy_projects.project_comms_channel')
      .set({ is_default: true, archived_at: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', bySlug.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return promoted;
  }

  return await ctx.trx
    .insertInto('ludy_projects.project_comms_channel')
    .values({
      org_id: ctx.orgId,
      project_id: projectId,
      slug: PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
      name: PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
      description: '',
      is_default: true,
      archived_at: null,
      created_by: userId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

async function resolveValidMentions(
  trx: Trx,
  orgId: string,
  mentionIds: readonly string[] | undefined,
): Promise<string[]> {
  if (!mentionIds || mentionIds.length === 0) return [];
  const unique = [...new Set(mentionIds)];
  const rows = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('user_id', 'in', unique)
    .execute();
  const valid = new Set(rows.map((r) => r.user_id));
  return unique.filter((id) => valid.has(id));
}

async function assertLinkedTaskInProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_task as pt')
    .innerJoin('ludy_kernel.task as t', (join) =>
      join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
    )
    .select('pt.task_id')
    .where('pt.org_id', '=', orgId)
    .where('pt.project_id', '=', projectId)
    .where('pt.task_id', '=', taskId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('COMMS_TASK_NOT_IN_PROJECT', 422, 'Công việc liên kết không thuộc dự án này');
  }
}

async function upsertReadCursor(
  ctx: CommandContext,
  projectId: string,
  threadId: string,
  userId: string,
  muted?: boolean,
): Promise<{ lastReadAt: string; muted: boolean }> {
  const existing = await ctx.trx
    .selectFrom('ludy_projects.project_comms_read')
    .select(['id', 'muted'])
    .where('org_id', '=', ctx.orgId)
    .where('thread_id', '=', threadId)
    .where('user_id', '=', userId)
    .executeTakeFirst();

  if (existing) {
    const nextMuted = muted !== undefined ? muted : existing.muted;
    const updated = await ctx.trx
      .updateTable('ludy_projects.project_comms_read')
      .set({
        last_read_at: ctx.now,
        muted: nextMuted,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['last_read_at', 'muted'])
      .executeTakeFirstOrThrow();
    return { lastReadAt: iso(updated.last_read_at), muted: updated.muted };
  }

  const inserted = await ctx.trx
    .insertInto('ludy_projects.project_comms_read')
    .values({
      org_id: ctx.orgId,
      project_id: projectId,
      thread_id: threadId,
      user_id: userId,
      last_read_at: ctx.now,
      muted: muted ?? false,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'thread_id', 'user_id']).doUpdateSet({
        last_read_at: ctx.now,
        ...(muted !== undefined ? { muted } : {}),
        updated_at: ctx.now,
      }),
    )
    .returning(['last_read_at', 'muted'])
    .executeTakeFirstOrThrow();
  return { lastReadAt: iso(inserted.last_read_at), muted: inserted.muted };
}

async function loadThreadItem(
  trx: Trx,
  orgId: string,
  projectId: string,
  threadId: string,
  viewerUserId: string,
): Promise<ThreadRow | undefined> {
  const { rows } = await sql<ThreadRow>`
    SELECT t.id,
           t.project_id,
           t.channel_id,
           c.slug AS channel_slug,
           c.name AS channel_name,
           t.title,
           t.status,
           t.pinned,
           t.linked_task_id,
           t.created_by,
           t.last_message_at,
           t.message_count,
           COALESCE(r.muted, false) AS muted,
           t.archived_at,
           t.created_at,
           t.updated_at,
           (
             SELECT pg_catalog.count(*)::int
               FROM ludy_projects.project_comms_message m
              WHERE m.org_id = t.org_id
                AND m.thread_id = t.id
                AND m.deleted_at IS NULL
                AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
                AND m.author_user_id IS DISTINCT FROM ${viewerUserId}::uuid
                AND (r.last_read_at IS NULL OR COALESCE(m.published_at, m.created_at) > r.last_read_at)
           ) AS unread_count
      FROM ludy_projects.project_comms_thread t
      JOIN ludy_projects.project_comms_channel c
        ON c.org_id = t.org_id
       AND c.id = t.channel_id
      LEFT JOIN ludy_projects.project_comms_read r
        ON r.org_id = t.org_id
       AND r.thread_id = t.id
       AND r.user_id = ${viewerUserId}::uuid
     WHERE t.org_id = ${orgId}::uuid
       AND t.project_id = ${projectId}::uuid
       AND t.id = ${threadId}::uuid`.execute(trx);
  return rows[0];
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
export const projectCommsChannelList = defineQuery({
  name: 'projects.comms.channel.list',
  input: zProjectCommsChannelListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsChannelListResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const includeArchived = input.includeArchived === true;

    const { rows } = await sql<ChannelRow>`
      SELECT c.id,
             c.project_id,
             c.slug,
             c.name,
             c.description,
             c.is_default,
             c.archived_at,
             c.created_by,
             c.created_at,
             c.updated_at,
             (
               SELECT pg_catalog.count(*)::int
                 FROM ludy_projects.project_comms_thread t
                WHERE t.org_id = c.org_id
                  AND t.channel_id = c.id
                  AND t.archived_at IS NULL
             ) AS thread_count,
             (
               SELECT pg_catalog.count(*)::int
                 FROM ludy_projects.project_comms_message m
                 JOIN ludy_projects.project_comms_thread t
                   ON t.org_id = m.org_id
                  AND t.id = m.thread_id
                 LEFT JOIN ludy_projects.project_comms_read r
                   ON r.org_id = t.org_id
                  AND r.thread_id = t.id
                  AND r.user_id = ${me}::uuid
                WHERE m.org_id = c.org_id
                  AND t.channel_id = c.id
                  AND t.archived_at IS NULL
                  AND m.deleted_at IS NULL
                  AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
                  AND m.author_user_id IS DISTINCT FROM ${me}::uuid
                  AND COALESCE(r.muted, false) = false
                  AND (r.last_read_at IS NULL OR COALESCE(m.published_at, m.created_at) > r.last_read_at)
             ) AS unread_count
        FROM ludy_projects.project_comms_channel c
       WHERE c.org_id = ${ctx.orgId}::uuid
         AND c.project_id = ${project.id}::uuid
         ${includeArchived ? sql`` : sql`AND c.archived_at IS NULL`}
       ORDER BY c.is_default DESC, c.created_at ASC, c.id ASC
       LIMIT ${CHANNEL_LIST_MAX}`.execute(ctx.trx);

    const channels = rows.map(toChannelItem);
    const unreadTotal = channels.reduce((sum, ch) => sum + ch.unreadCount, 0);
    return { projectId: project.id, channels, unreadTotal };
  },
});

export const projectCommsThreadList = defineQuery({
  name: 'projects.comms.thread.list',
  input: zProjectCommsThreadListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsThreadListResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const statusFilter = input.status ?? 'all';
    const includeArchived = input.includeArchived === true;
    const limit = input.limit ?? 50;

    const { rows } = await sql<ThreadRow>`
      SELECT t.id,
             t.project_id,
             t.channel_id,
             c.slug AS channel_slug,
             c.name AS channel_name,
             t.title,
             t.status,
             t.pinned,
             t.linked_task_id,
             t.created_by,
             t.last_message_at,
             t.message_count,
             COALESCE(r.muted, false) AS muted,
             t.archived_at,
             t.created_at,
             t.updated_at,
             (
               SELECT pg_catalog.count(*)::int
                 FROM ludy_projects.project_comms_message m
                WHERE m.org_id = t.org_id
                  AND m.thread_id = t.id
                  AND m.deleted_at IS NULL
                  AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
                  AND m.author_user_id IS DISTINCT FROM ${me}::uuid
                  AND (r.last_read_at IS NULL OR COALESCE(m.published_at, m.created_at) > r.last_read_at)
             ) AS unread_count
        FROM ludy_projects.project_comms_thread t
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
        LEFT JOIN ludy_projects.project_comms_read r
          ON r.org_id = t.org_id
         AND r.thread_id = t.id
         AND r.user_id = ${me}::uuid
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND t.project_id = ${project.id}::uuid
         ${input.channelId ? sql`AND t.channel_id = ${input.channelId}::uuid` : sql``}
         ${statusFilter === 'all' ? sql`` : sql`AND t.status = ${statusFilter}`}
         ${includeArchived ? sql`` : sql`AND t.archived_at IS NULL AND c.archived_at IS NULL`}
       ORDER BY t.pinned DESC, t.last_message_at DESC, t.id DESC
       LIMIT ${limit}`.execute(ctx.trx);

    return { projectId: project.id, threads: rows.map(toThreadItem) };
  },
});

export const projectCommsThreadGet = defineQuery({
  name: 'projects.comms.thread.get',
  input: zProjectCommsThreadGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsThreadGetResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const threadRow = await loadThreadItem(ctx.trx, ctx.orgId, project.id, input.threadId, me);
    if (!threadRow) throw threadNotFound();

    const limit = input.limit ?? 100;
    const [messagesDesc, readRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_comms_message')
        .select([
          'id',
          'project_id',
          'thread_id',
          'author_user_id',
          'body',
          'mentions',
          'linked_task_id',
          'reactions',
          'edited_at',
          'deleted_at',
          'scheduled_for',
          'published_at',
          'created_at',
          'updated_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('thread_id', '=', threadRow.id)
        .where((eb) => eb.or([eb('scheduled_for', 'is', null), eb('published_at', 'is not', null)]))
        .orderBy(sql`COALESCE(published_at, created_at)`, 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_comms_read')
        .select(['last_read_at', 'muted'])
        .where('org_id', '=', ctx.orgId)
        .where('thread_id', '=', threadRow.id)
        .where('user_id', '=', me)
        .executeTakeFirst(),
    ]);

    const chronological = messagesDesc.reverse();
    const messageIds = chronological.map((m) => m.id);
    const attachmentsByMessage = new Map<string, ProjectCommsAttachmentItem[]>();
    const bookmarkedIds = new Set<string>();

    if (messageIds.length > 0) {
      const [attRows, bmRows] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_projects.project_comms_attachment')
          .select([
            'id',
            'project_id',
            'thread_id',
            'message_id',
            'uploaded_by',
            'filename',
            'content_type',
            'size_bytes',
            'sha256',
            'created_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('thread_id', '=', threadRow.id)
          .where('message_id', 'in', messageIds)
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_projects.project_comms_bookmark')
          .select('message_id')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', me)
          .where('message_id', 'in', messageIds)
          .execute(),
      ]);
      for (const att of attRows) {
        const list = attachmentsByMessage.get(att.message_id) ?? [];
        list.push(toCommsAttachmentItem(att));
        attachmentsByMessage.set(att.message_id, list);
      }
      for (const bm of bmRows) {
        bookmarkedIds.add(bm.message_id);
      }
    }

    return {
      thread: toThreadItem(threadRow),
      messages: chronological.map((row) => ({
        ...toMessageItem(row),
        attachments: row.deleted_at === null ? (attachmentsByMessage.get(row.id) ?? []) : [],
        bookmarked: row.deleted_at === null && bookmarkedIds.has(row.id),
      })),
      readCursor: {
        lastReadAt: isoOrNull(readRow?.last_read_at),
        muted: Boolean(readRow?.muted),
      },
    };
  },
});

export const projectCommsInboxList = defineQuery({
  name: 'projects.comms.inbox.list',
  input: zProjectCommsInboxListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsInboxListResult> => {
    const me = userOf(ctx.actor);
    const filter = input.filter ?? 'unread';
    const limit = input.limit ?? 50;
    const mentionJson = JSON.stringify([me]);

    interface InboxRow {
      thread_id: string;
      project_id: string;
      project_name: string;
      channel_id: string;
      channel_slug: string;
      channel_name: string;
      title: string;
      status: ProjectCommsThreadStatus;
      pinned: boolean;
      last_message_at: Date | string;
      message_count: number;
      unread_count: number | string;
      mentioned: boolean;
      muted: boolean;
    }

    const { rows } = await sql<InboxRow>`
      WITH candidate AS (
        SELECT t.id AS thread_id,
               t.project_id,
               p.name AS project_name,
               t.channel_id,
               c.slug AS channel_slug,
               c.name AS channel_name,
               t.title,
               t.status,
               t.pinned,
               t.last_message_at,
               t.message_count,
               COALESCE(r.muted, false) AS muted,
               (
                 SELECT pg_catalog.count(*)::int
                   FROM ludy_projects.project_comms_message m
                  WHERE m.org_id = t.org_id
                    AND m.thread_id = t.id
                    AND m.deleted_at IS NULL
                    AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
                    AND m.author_user_id IS DISTINCT FROM ${me}::uuid
                    AND (r.last_read_at IS NULL OR COALESCE(m.published_at, m.created_at) > r.last_read_at)
               ) AS unread_count,
               EXISTS (
                 SELECT 1
                   FROM ludy_projects.project_comms_message m
                  WHERE m.org_id = t.org_id
                    AND m.thread_id = t.id
                    AND m.deleted_at IS NULL
                    AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
                    AND m.mentions @> ${mentionJson}::jsonb
               ) AS mentioned
          FROM ludy_projects.project_comms_thread t
          JOIN ludy_projects.project p
            ON p.org_id = t.org_id
           AND p.id = t.project_id
          JOIN ludy_projects.project_comms_channel c
            ON c.org_id = t.org_id
           AND c.id = t.channel_id
          LEFT JOIN ludy_projects.project_comms_read r
            ON r.org_id = t.org_id
           AND r.thread_id = t.id
           AND r.user_id = ${me}::uuid
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.archived_at IS NULL
           AND c.archived_at IS NULL
           AND p.status <> 'archived'
           AND p.is_template = false
           ${input.projectId ? sql`AND t.project_id = ${input.projectId}::uuid` : sql``}
      )
      SELECT *
        FROM candidate
       WHERE ${
         filter === 'unread'
           ? sql`unread_count > 0 AND muted = false`
           : filter === 'mentioned'
             ? sql`mentioned = true`
             : sql`true`
       }
       ORDER BY last_message_at DESC, thread_id DESC
       LIMIT ${limit}`.execute(ctx.trx);

    const items: ProjectCommsInboxItem[] = rows.map((row) => ({
      threadId: row.thread_id,
      projectId: row.project_id,
      projectName: row.project_name,
      channelId: row.channel_id,
      channelSlug: row.channel_slug,
      channelName: row.channel_name,
      title: row.title,
      status: row.status,
      pinned: row.pinned,
      lastMessageAt: iso(row.last_message_at),
      messageCount: Number(row.message_count ?? 0),
      unreadCount: Number(row.unread_count ?? 0),
      mentioned: Boolean(row.mentioned),
      muted: Boolean(row.muted),
    }));

    const unreadTotal = items.reduce((sum, item) => sum + (item.muted ? 0 : item.unreadCount), 0);
    return { items, unreadTotal };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
export const projectCommsChannelCreate = defineCommand({
  name: 'projects.comms.channel.create',
  input: zProjectCommsChannelCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_channel', [
      'org_id',
      'project_id',
      'slug',
      'name',
      'description',
      'is_default',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectCommsChannelMutateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    await lockChannelScope(ctx.trx, ctx.orgId, project.id);

    const countRow = await ctx.trx
      .selectFrom('ludy_projects.project_comms_channel')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    const activeCount = Number(countRow?.n ?? 0);
    if (activeCount >= PROJECT_COMMS_CHANNELS_MAX) {
      throw new DomainError('COMMS_CHANNEL_LIMIT', 422, 'Dự án đã đạt giới hạn tối đa 50 kênh thảo luận');
    }

    // Avoid deriving an unredacted slug from a free-text channel name that may contain PII (#7769).
    const slug = input.slug ?? `ch-${randomBytes(4).toString('hex')}`;
    const isDefault = input.isDefault === true;
    if (isDefault) {
      await ctx.trx
        .updateTable('ludy_projects.project_comms_channel')
        .set({ is_default: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('is_default', '=', true)
        .execute();
    }

    try {
      const inserted = await ctx.trx
        .insertInto('ludy_projects.project_comms_channel')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          slug,
          name: input.name,
          description: input.description ?? '',
          is_default: isDefault,
          archived_at: null,
          created_by: me,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { channel: toChannelItem({ ...inserted, thread_count: 0, unread_count: 0 }) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('COMMS_CHANNEL_SLUG_TAKEN', 409, 'Đã có kênh thảo luận dùng mã này', { slug });
      }
      throw error;
    }
  },
});

export const projectCommsChannelUpdate = defineCommand({
  name: 'projects.comms.channel.update',
  input: zProjectCommsChannelUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_channel', ['name', 'description', 'archived_at', 'updated_at']),
  ],
  target: (input) => ({ type: 'projects.project_comms_channel', id: input.channelId }),
  handler: async (ctx, input): Promise<ProjectCommsChannelMutateResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_channel')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.channelId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw channelNotFound();

    if (input.archived === true && existing.is_default) {
      throw new DomainError('COMMS_DEFAULT_CHANNEL_PROTECTED', 409, 'Không thể lưu trữ kênh thảo luận mặc định của dự án');
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_comms_channel')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.archived !== undefined ? { archived_at: input.archived ? ctx.now : null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { channel: toChannelItem(updated) };
  },
});

export const projectCommsThreadCreate = defineCommand({
  name: 'projects.comms.thread.create',
  input: zProjectCommsThreadCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_channel', [
      'org_id',
      'project_id',
      'slug',
      'name',
      'description',
      'is_default',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', [
      'org_id',
      'project_id',
      'channel_id',
      'title',
      'status',
      'pinned',
      'linked_task_id',
      'created_by',
      'last_message_at',
      'message_count',
      'archived_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'org_id',
      'project_id',
      'thread_id',
      'author_user_id',
      'body',
      'mentions',
      'linked_task_id',
      'reactions',
      'edited_at',
      'deleted_at',
      'scheduled_for',
      'published_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_read', [
      'org_id',
      'project_id',
      'thread_id',
      'user_id',
      'last_read_at',
      'muted',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectCommsThreadCreateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    let channel: ChannelRow;
    if (input.channelId !== undefined) {
      const found = await ctx.trx
        .selectFrom('ludy_projects.project_comms_channel')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.channelId)
        .executeTakeFirst();
      if (!found) throw channelNotFound();
      if (found.archived_at !== null) {
        throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
      }
      channel = found;
    } else {
      channel = await ensureDefaultChannel(ctx, project.id, me);
    }

    if (input.linkedTaskId !== undefined) {
      await assertLinkedTaskInProject(ctx.trx, ctx.orgId, project.id, input.linkedTaskId);
    }
    const validMentions = await resolveValidMentions(ctx.trx, ctx.orgId, input.mentions);

    const thread = await ctx.trx
      .insertInto('ludy_projects.project_comms_thread')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        channel_id: channel.id,
        title: input.title,
        status: 'open',
        pinned: false,
        linked_task_id: input.linkedTaskId ?? null,
        created_by: me,
        last_message_at: ctx.now,
        message_count: 1,
        archived_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const message = await ctx.trx
      .insertInto('ludy_projects.project_comms_message')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        thread_id: thread.id,
        author_user_id: me,
        body: input.body,
        mentions: JSON.stringify(validMentions),
        linked_task_id: input.linkedTaskId ?? null,
        reactions: '{}',
        edited_at: null,
        deleted_at: null,
        scheduled_for: null,
        published_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await upsertReadCursor(ctx, project.id, thread.id, me);

    if (validMentions.length > 0) {
      await ctx.emit('projects.comms.message.posted', {
        projectId: project.id,
        channelId: channel.id,
        threadId: thread.id,
        messageId: message.id,
        mentionUserIds: validMentions,
        participantUserIds: [],
      });
    }

    return {
      thread: toThreadItem({
        ...thread,
        channel_slug: channel.slug,
        channel_name: channel.name,
        unread_count: 0,
        muted: false,
      }),
      message: toMessageItem(message),
    };
  },
});

export const projectCommsThreadUpdate = defineCommand({
  name: 'projects.comms.thread.update',
  input: zProjectCommsThreadUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', [
      'title',
      'status',
      'pinned',
      'linked_task_id',
      'archived_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_thread', id: input.threadId }),
  handler: async (ctx, input): Promise<ProjectCommsThreadMutateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw threadNotFound();

    if (input.linkedTaskId !== undefined && input.linkedTaskId !== null) {
      await assertLinkedTaskInProject(ctx.trx, ctx.orgId, project.id, input.linkedTaskId);
    }

    await ctx.trx
      .updateTable('ludy_projects.project_comms_thread')
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.linkedTaskId !== undefined ? { linked_task_id: input.linkedTaskId } : {}),
        ...(input.archived !== undefined ? { archived_at: input.archived ? ctx.now : null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const updated = await loadThreadItem(ctx.trx, ctx.orgId, project.id, existing.id, me);
    if (!updated) throw threadNotFound();
    return { thread: toThreadItem(updated) };
  },
});

export const projectCommsMessageCreate = defineCommand({
  name: 'projects.comms.message.create',
  input: zProjectCommsMessageCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'org_id',
      'project_id',
      'thread_id',
      'author_user_id',
      'body',
      'mentions',
      'linked_task_id',
      'reactions',
      'edited_at',
      'deleted_at',
      'scheduled_for',
      'published_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', ['message_count', 'last_message_at', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_read', [
      'org_id',
      'project_id',
      'thread_id',
      'user_id',
      'last_read_at',
      'muted',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_thread', id: input.threadId }),
  handler: async (ctx, input): Promise<ProjectCommsMessageCreateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const thread = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();
    if (!thread) throw threadNotFound();
    if (thread.archived_at !== null) {
      throw new DomainError('COMMS_THREAD_ARCHIVED', 409, 'Chủ đề thảo luận đã được lưu trữ');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_projects.project_comms_channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.channel_id)
      .executeTakeFirst();
    if (!channel || channel.archived_at !== null) {
      throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
    }

    if (input.linkedTaskId !== undefined) {
      await assertLinkedTaskInProject(ctx.trx, ctx.orgId, project.id, input.linkedTaskId);
    }
    const validMentions = await resolveValidMentions(ctx.trx, ctx.orgId, input.mentions);

    if (input.scheduledFor !== undefined) {
      const scheduledDate = assertValidScheduledFor(input.scheduledFor, ctx.now);
      const message = await ctx.trx
        .insertInto('ludy_projects.project_comms_message')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          thread_id: thread.id,
          author_user_id: me,
          body: input.body,
          mentions: JSON.stringify(validMentions),
          linked_task_id: input.linkedTaskId ?? null,
          reactions: '{}',
          edited_at: null,
          deleted_at: null,
          scheduled_for: scheduledDate,
          published_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      const currentThread = await loadThreadItem(ctx.trx, ctx.orgId, project.id, thread.id, me);
      if (!currentThread) throw threadNotFound();

      return {
        message: toMessageItem(message),
        thread: toThreadItem(currentThread),
      };
    }

    const priorParticipants = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .select('author_user_id')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', thread.id)
      .where('deleted_at', 'is', null)
      .where((eb) => eb.or([eb('scheduled_for', 'is', null), eb('published_at', 'is not', null)]))
      .where('author_user_id', 'is not', null)
      .limit(PARTICIPANTS_NOTIFY_MAX)
      .execute();

    const participantSet = new Set<string>();
    if (thread.created_by && thread.created_by !== me) participantSet.add(thread.created_by);
    for (const row of priorParticipants) {
      if (row.author_user_id && row.author_user_id !== me) participantSet.add(row.author_user_id);
    }

    const message = await ctx.trx
      .insertInto('ludy_projects.project_comms_message')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        thread_id: thread.id,
        author_user_id: me,
        body: input.body,
        mentions: JSON.stringify(validMentions),
        linked_task_id: input.linkedTaskId ?? null,
        reactions: '{}',
        edited_at: null,
        deleted_at: null,
        scheduled_for: null,
        published_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_projects.project_comms_thread')
      .set({
        message_count: sql<number>`message_count + 1`,
        last_message_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .execute();

    await upsertReadCursor(ctx, project.id, thread.id, me);

    const participantUserIds = [...participantSet];
    if (validMentions.length > 0 || participantUserIds.length > 0) {
      await ctx.emit('projects.comms.message.posted', {
        projectId: project.id,
        channelId: thread.channel_id,
        threadId: thread.id,
        messageId: message.id,
        mentionUserIds: validMentions,
        participantUserIds,
      });
    }

    const updatedThread = await loadThreadItem(ctx.trx, ctx.orgId, project.id, thread.id, me);
    if (!updatedThread) throw threadNotFound();

    return {
      message: toMessageItem(message),
      thread: toThreadItem(updatedThread),
    };
  },
});

export const projectCommsMessageUpdate = defineCommand({
  name: 'projects.comms.message.update',
  input: zProjectCommsMessageUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'body',
      'mentions',
      'edited_at',
      'deleted_at',
      'reactions',
      'updated_at',
    ]),
    // Soft-deleting a message removes its attachments and enqueues their storage keys for blob cleanup.
    tableWrite(TABLES, 'ludy_projects', 'project_comms_attachment', ['org_id', 'project_id', 'thread_id', 'message_id']),
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
  ],
  target: (input) => ({ type: 'projects.project_comms_message', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsMessageMutateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', input.threadId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw messageNotFound();
    if (isPendingScheduled(existing)) {
      throw new DomainError(
        'COMMS_MESSAGE_SCHEDULED_PENDING',
        409,
        'Tin nhắn đang hẹn giờ gửi; hãy sửa hoặc hủy trong danh sách tin đã hẹn giờ',
      );
    }

    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (existing.author_user_id !== me && !isAdmin) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả hoặc quản trị viên mới sửa hoặc xóa được tin nhắn này');
    }

    if (input.delete === true) {
      await ctx.trx
        .deleteFrom('ludy_projects.project_comms_attachment')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('thread_id', '=', existing.thread_id)
        .where('message_id', '=', existing.id)
        .execute();
      const deleted = await ctx.trx
        .updateTable('ludy_projects.project_comms_message')
        .set({
          body: '',
          mentions: '[]',
          deleted_at: existing.deleted_at ?? ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { message: toMessageItem(deleted) };
    }

    if (existing.deleted_at !== null) {
      throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Không thể chỉnh sửa tin nhắn đã bị xóa');
    }
    if (input.body === undefined) {
      throw new DomainError('COMMS_MESSAGE_BODY_REQUIRED', 422, 'Nội dung tin nhắn không được để trống');
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_comms_message')
      .set({
        body: input.body,
        edited_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { message: toMessageItem(updated) };
  },
});

export const projectCommsMessageReact = defineCommand({
  name: 'projects.comms.message.react',
  input: zProjectCommsMessageReactInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'body',
      'mentions',
      'edited_at',
      'deleted_at',
      'reactions',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_message', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsMessageMutateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', input.threadId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw messageNotFound();
    if (isPendingScheduled(existing)) {
      throw new DomainError(
        'COMMS_MESSAGE_SCHEDULED_PENDING',
        409,
        'Tin nhắn đang hẹn giờ gửi; hãy sửa hoặc hủy trong danh sách tin đã hẹn giờ',
      );
    }
    if (existing.deleted_at !== null) {
      throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Không thể thả biểu cảm cho tin nhắn đã xóa');
    }

    const reactions = parseReactions(existing.reactions);
    const current = Object.hasOwn(reactions, input.emoji) ? (reactions[input.emoji] ?? []) : [];
    if (current.includes(me)) {
      const next = current.filter((u) => u !== me);
      if (next.length === 0) {
        delete reactions[input.emoji];
      } else {
        reactions[input.emoji] = next;
      }
    } else {
      if (!Object.hasOwn(reactions, input.emoji) && Object.keys(reactions).length >= PROJECT_COMMS_REACTION_EMOJIS_MAX) {
        throw new DomainError('COMMS_REACTION_LIMIT', 422, 'Tin nhắn đã đạt tối đa 20 loại biểu cảm');
      }
      reactions[input.emoji] = [...current, me];
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_comms_message')
      .set({
        reactions: JSON.stringify(reactions),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { message: toMessageItem(updated) };
  },
});

export const projectCommsMessageConvertToTask = defineCommand({
  name: 'projects.comms.message.convert_to_task',
  input: zProjectCommsMessageConvertToTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project_comms_message', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsMessageConvertToTaskResult> => {
    const me = userOf(ctx.actor);

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const thread = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();
    if (!thread) throw threadNotFound();

    // Lock the message row before reading its body so concurrent PDPL erasure cannot race ahead of the task snapshot (#7769).
    const message = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', thread.id)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!message) throw messageNotFound();
    if (isPendingScheduled(message)) {
      throw new DomainError(
        'COMMS_MESSAGE_SCHEDULED_PENDING',
        409,
        'Tin nhắn đang hẹn giờ gửi; hãy gửi tin nhắn trước khi chuyển thành công việc',
      );
    }
    if (message.deleted_at !== null) {
      throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Không thể tạo công việc từ tin nhắn đã xóa');
    }

    const rawTitle = input.title ?? message.body.split('\n')[0]?.trim() ?? '';
    const taskTitle = (rawTitle || 'Công việc từ thảo luận').slice(0, PROJECT_COMMS_THREAD_TITLE_MAX);
    const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create', {
      title: taskTitle,
      description: message.body,
      assigneePositionId: null,
    });

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, project.id, false);
    const columnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, project.id, ctx.now);

    const insertedPt = await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: taskId,
        task_number: taskNumber,
        column_id: columnId,
        priority: 'none',
        issue_type: 'task',
        added_by: me,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const updatedMsg = await ctx.trx
      .updateTable('ludy_projects.project_comms_message')
      .set({
        linked_task_id: taskId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    if (input.linkThread !== false && thread.linked_task_id === null) {
      await ctx.trx
        .updateTable('ludy_projects.project_comms_thread')
        .set({
          linked_task_id: taskId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', thread.id)
        .execute();
    }

    const updatedThread = await loadThreadItem(ctx.trx, ctx.orgId, project.id, thread.id, me);
    if (!updatedThread) throw threadNotFound();

    return {
      taskId,
      projectTaskId: insertedPt.id,
      message: toMessageItem(updatedMsg),
      thread: toThreadItem(updatedThread),
    };
  },
});

export const projectCommsThreadMarkRead = defineCommand({
  name: 'projects.comms.thread.mark_read',
  input: zProjectCommsThreadMarkReadInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_read', [
      'org_id',
      'project_id',
      'thread_id',
      'user_id',
      'last_read_at',
      'muted',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_thread', id: input.threadId }),
  handler: async (ctx, input): Promise<ProjectCommsThreadMarkReadResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const thread = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .executeTakeFirst();
    if (!thread) throw threadNotFound();

    const cursor = await upsertReadCursor(ctx, project.id, thread.id, me, input.muted);
    return {
      threadId: thread.id,
      lastReadAt: cursor.lastReadAt,
      muted: cursor.muted,
    };
  },
});

export interface ProjectCommsAiDigestSource {
  projectId: string;
  projectName: string;
  threadId: string;
  channelName: string;
  threadTitle: string;
  threadStatus: ProjectCommsThreadStatus;
  messages: Array<{
    id: string;
    authorName: string;
    body: string;
    createdAt: string;
    linkedTaskId: string | null;
  }>;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const COMMS_AI_DIGEST_MESSAGES_LIMIT = 40;
const COMMS_AI_DIGEST_BODY_CAP = 1000;

export const projectCommsAiDigestSource = defineQuery({
  name: 'projects.comms.ai_digest_source',
  input: zProjectCommsAiDigestSourceInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectCommsAiDigestSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);

    const { rows: threadRows } = await sql<{
      id: string;
      title: string;
      status: ProjectCommsThreadStatus;
      channel_name: string;
    }>`
      SELECT t.id,
             t.title,
             t.status,
             c.name AS channel_name
        FROM ludy_projects.project_comms_thread t
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND t.project_id = ${project.id}::uuid
         AND t.id = ${input.threadId}::uuid
       LIMIT 1`.execute(ctx.trx);

    const thread = threadRows[0];
    if (!thread) throw threadNotFound();

    const [msgRowsRes, aiMeta] = await Promise.all([
      sql<{
        id: string;
        author_user_id: string | null;
        body: string;
        linked_task_id: string | null;
        created_at: Date | string;
      }>`
        SELECT m.id,
               m.author_user_id,
               m.body,
               m.linked_task_id,
               COALESCE(m.published_at, m.created_at) AS created_at
          FROM ludy_projects.project_comms_message m
         WHERE m.org_id = ${ctx.orgId}::uuid
           AND m.project_id = ${project.id}::uuid
           AND m.thread_id = ${thread.id}::uuid
           AND m.deleted_at IS NULL
           AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
         ORDER BY COALESCE(m.published_at, m.created_at) DESC, m.id DESC
         LIMIT ${COMMS_AI_DIGEST_MESSAGES_LIMIT}`.execute(ctx.trx),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const chronological = [...msgRowsRes.rows].reverse();
    const authorIds = chronological
      .map((r) => r.author_user_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const profiles = await memberProfilesMap(ctx.trx, authorIds);

    const messages = chronological
      .map((r) => {
        const trimmed = r.body.trim();
        const capped = trimmed.length <= COMMS_AI_DIGEST_BODY_CAP ? trimmed : trimmed.slice(0, COMMS_AI_DIGEST_BODY_CAP);
        const profile = r.author_user_id ? profiles.get(r.author_user_id) : undefined;
        const displayName = profile?.displayName?.trim();
        return {
          id: r.id,
          authorName: displayName && displayName.length > 0 ? displayName : 'Thành viên',
          body: capped,
          createdAt: iso(r.created_at),
          linkedTaskId: r.linked_task_id,
        };
      })
      .filter((m) => m.body.length > 0);

    return {
      projectId: project.id,
      projectName: project.name,
      threadId: thread.id,
      channelName: thread.channel_name,
      threadTitle: thread.title,
      threadStatus: thread.status,
      messages,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

// ---------------------------------------------------------------------------
// Wave 17D Slice 1 (Refs #8340): Unaccented Vietnamese FTS & Scheduled Messages
// ---------------------------------------------------------------------------
async function publishScheduledMessageInTrx(
  ctx: CommandContext,
  opts: {
    projectId: string;
    threadId: string;
    messageId: string;
    nextBody?: string | undefined;
    requireDue?: boolean;
    skipIfUnavailable?: boolean;
  },
): Promise<{
  id: string;
  project_id: string;
  thread_id: string;
  scheduled_for: Date | string;
  published_at: Date | string;
  updated_at: Date | string;
} | null> {
  const thread = await ctx.trx
    .selectFrom('ludy_projects.project_comms_thread')
    .select(['id', 'project_id', 'channel_id', 'created_by', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', opts.projectId)
    .where('id', '=', opts.threadId)
    .forUpdate()
    .executeTakeFirst();
  if (!thread) {
    if (opts.skipIfUnavailable) return null;
    throw threadNotFound();
  }
  if (thread.archived_at !== null) {
    if (opts.skipIfUnavailable) return null;
    throw new DomainError('COMMS_THREAD_ARCHIVED', 409, 'Chủ đề thảo luận đã được lưu trữ');
  }

  const channel = await ctx.trx
    .selectFrom('ludy_projects.project_comms_channel')
    .select(['id', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', thread.channel_id)
    .executeTakeFirst();
  if (!channel || channel.archived_at !== null) {
    if (opts.skipIfUnavailable) return null;
    throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
  }

  const baseMsgQuery = ctx.trx
    .selectFrom('ludy_projects.project_comms_message')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', opts.projectId)
    .where('thread_id', '=', thread.id)
    .where('id', '=', opts.messageId)
    .forUpdate();
  const msg = await (opts.skipIfUnavailable ? baseMsgQuery.skipLocked() : baseMsgQuery).executeTakeFirst();

  if (!msg) {
    if (opts.skipIfUnavailable) return null;
    throw messageNotFound();
  }
  if (msg.deleted_at !== null) {
    if (opts.skipIfUnavailable) return null;
    throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Tin nhắn đã bị xóa');
  }
  if (msg.scheduled_for === null || msg.published_at !== null) {
    if (opts.skipIfUnavailable) return null;
    throw new DomainError('COMMS_SCHEDULED_ALREADY_PUBLISHED', 409, 'Tin nhắn đã được gửi hoặc không ở trạng thái hẹn giờ');
  }
  if (opts.requireDue && new Date(msg.scheduled_for).getTime() > ctx.now.getTime()) {
    return null;
  }

  // When publishing in system context (worker sweep), system bypasses #2604 project_visibility RLS.
  // Re-verify the author is still an active non-viewer org member with access to this project;
  // if revoked, drop the orphaned scheduled draft so due-org scans do not spin on it.
  if (ctx.actor.type === 'system') {
    let authorized = false;
    if (msg.author_user_id !== null) {
      const [projectRow, memberRow, activeRes] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_projects.project')
          .select(['id', 'visibility', 'owner_user_id', 'status', 'is_template'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', opts.projectId)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id', 'role'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', msg.author_user_id)
          .executeTakeFirst(),
        sql<{ ok: boolean }>`
          SELECT ludy_projects.comms_scheduled_author_active(${ctx.orgId}::uuid, ${msg.author_user_id}::uuid) AS ok`.execute(
          ctx.trx,
        ),
      ]);
      const accountActive = activeRes.rows[0]?.ok === true;
      const roleCanWrite =
        memberRow !== undefined && (memberRow.role === 'owner' || memberRow.role === 'admin' || memberRow.role === 'member');
      if (
        projectRow &&
        !projectRow.is_template &&
        projectRow.status !== 'archived' &&
        accountActive &&
        roleCanWrite
      ) {
        if (
          projectRow.visibility === 'org' ||
          projectRow.owner_user_id === msg.author_user_id ||
          memberRow.role === 'owner' ||
          memberRow.role === 'admin'
        ) {
          authorized = true;
        } else {
          const pmRow = await ctx.trx
            .selectFrom('ludy_projects.project_member')
            .select('user_id')
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', projectRow.id)
            .where('user_id', '=', msg.author_user_id)
            .executeTakeFirst();
          authorized = pmRow !== undefined;
        }
      }
    }
    if (!authorized) {
      await ctx.trx
        .deleteFrom('ludy_projects.project_comms_message')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', msg.id)
        .where('published_at', 'is', null)
        .execute();
      return null;
    }
  }

  const priorParticipants = await ctx.trx
    .selectFrom('ludy_projects.project_comms_message')
    .select('author_user_id')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('thread_id', '=', thread.id)
    .where('deleted_at', 'is', null)
    .where((eb) => eb.or([eb('scheduled_for', 'is', null), eb('published_at', 'is not', null)]))
    .where('author_user_id', 'is not', null)
    .limit(PARTICIPANTS_NOTIFY_MAX)
    .execute();

  const participantSet = new Set<string>();
  if (thread.created_by && thread.created_by !== msg.author_user_id) {
    participantSet.add(thread.created_by);
  }
  for (const row of priorParticipants) {
    if (row.author_user_id && row.author_user_id !== msg.author_user_id) {
      participantSet.add(row.author_user_id);
    }
  }

  const validMentions = await resolveValidMentions(ctx.trx, ctx.orgId, parseMentions(msg.mentions));

  const published = await ctx.trx
    .updateTable('ludy_projects.project_comms_message')
    .set({
      ...(opts.nextBody !== undefined ? { body: opts.nextBody } : {}),
      published_at: ctx.now,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', msg.id)
    .where('published_at', 'is', null)
    .returning(['id', 'project_id', 'thread_id', 'scheduled_for', 'published_at', 'updated_at'])
    .executeTakeFirst();
  if (!published || published.scheduled_for === null || published.published_at === null) {
    return null;
  }

  await ctx.trx
    .updateTable('ludy_projects.project_comms_thread')
    .set({
      message_count: sql<number>`message_count + 1`,
      last_message_at: sql<Date>`GREATEST(last_message_at, ${ctx.now}::timestamptz)`,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', thread.id)
    .execute();

  if (msg.author_user_id) {
    const memberExists = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', msg.author_user_id)
      .executeTakeFirst();
    if (memberExists) {
      await upsertReadCursor(ctx, opts.projectId, thread.id, msg.author_user_id);
    }
  }

  const participantUserIds = [...participantSet];
  if (validMentions.length > 0 || participantUserIds.length > 0) {
    await ctx.emit('projects.comms.message.posted', {
      projectId: opts.projectId,
      channelId: thread.channel_id,
      threadId: thread.id,
      messageId: msg.id,
      mentionUserIds: validMentions,
      participantUserIds,
    });
  }

  return {
    id: published.id,
    project_id: published.project_id,
    thread_id: published.thread_id,
    scheduled_for: published.scheduled_for,
    published_at: published.published_at,
    updated_at: published.updated_at,
  };
}

export const projectCommsSearch = defineQuery({
  name: 'projects.comms.search',
  input: zProjectCommsSearchInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsSearchResult> => {
    userOf(ctx.actor);
    if (input.projectId !== undefined) {
      await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }
    const limit = input.limit ?? 20;

    interface SearchRow {
      message_id: string;
      thread_id: string;
      thread_title: string;
      channel_id: string;
      channel_name: string;
      project_id: string;
      project_name: string;
      author_user_id: string | null;
      body: string;
      effective_at: Date | string;
    }

    const { rows } = await sql<SearchRow>`
      WITH q AS (
        SELECT ludy_kernel.search_query(${input.q}) AS tsq
      ),
      matched_ids AS (
        SELECT m.id
          FROM ludy_projects.project_comms_message m
          CROSS JOIN q
         WHERE m.org_id = ${ctx.orgId}::uuid
           AND q.tsq IS NOT NULL
           AND m.deleted_at IS NULL
           AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
           AND m.search @@ q.tsq
           ${input.projectId ? sql`AND m.project_id = ${input.projectId}::uuid` : sql``}
           ${input.threadId ? sql`AND m.thread_id = ${input.threadId}::uuid` : sql``}
        UNION
        SELECT title_hits.id
          FROM (
            SELECT DISTINCT ON (m.thread_id) m.id
              FROM ludy_projects.project_comms_thread t
              JOIN ludy_projects.project_comms_message m
                ON m.org_id = t.org_id
               AND m.thread_id = t.id
              CROSS JOIN q
             WHERE t.org_id = ${ctx.orgId}::uuid
               AND q.tsq IS NOT NULL
               AND t.archived_at IS NULL
               AND ludy_kernel.search_vector(t.title) @@ q.tsq
               AND m.deleted_at IS NULL
               AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
               ${input.projectId ? sql`AND t.project_id = ${input.projectId}::uuid` : sql``}
               ${input.channelId ? sql`AND t.channel_id = ${input.channelId}::uuid` : sql``}
               ${input.threadId ? sql`AND t.id = ${input.threadId}::uuid` : sql``}
             ORDER BY m.thread_id, COALESCE(m.published_at, m.created_at) DESC, m.id DESC
          ) title_hits
      )
      SELECT m.id AS message_id,
             t.id AS thread_id,
             t.title AS thread_title,
             c.id AS channel_id,
             c.name AS channel_name,
             p.id AS project_id,
             p.name AS project_name,
             m.author_user_id,
             m.body,
             COALESCE(m.published_at, m.created_at) AS effective_at
        FROM matched_ids mi
        JOIN ludy_projects.project_comms_message m
          ON m.org_id = ${ctx.orgId}::uuid
         AND m.id = mi.id
        JOIN ludy_projects.project_comms_thread t
          ON t.org_id = m.org_id
         AND t.id = m.thread_id
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
        JOIN ludy_projects.project p
          ON p.org_id = t.org_id
         AND p.id = t.project_id
        CROSS JOIN q
       WHERE m.deleted_at IS NULL
         AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
         AND t.archived_at IS NULL
         AND c.archived_at IS NULL
         AND p.status <> 'archived'
         AND p.is_template = false
         ${input.channelId ? sql`AND t.channel_id = ${input.channelId}::uuid` : sql``}
       ORDER BY (COALESCE(pg_catalog.ts_rank(m.search, q.tsq), 0) + COALESCE(pg_catalog.ts_rank(ludy_kernel.search_vector(t.title), q.tsq), 0) * 0.5) DESC NULLS LAST,
                COALESCE(m.published_at, m.created_at) DESC,
                m.id DESC
       LIMIT ${limit}`.execute(ctx.trx);

    const authorIds = rows
      .map((r) => r.author_user_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const profiles = await memberProfilesMap(ctx.trx, authorIds);

    const hits: ProjectCommsSearchHit[] = rows.map((row) => {
      const profile = row.author_user_id ? profiles.get(row.author_user_id) : undefined;
      const displayName = profile?.displayName?.trim();
      return {
        messageId: row.message_id,
        threadId: row.thread_id,
        threadTitle: row.thread_title,
        channelId: row.channel_id,
        channelName: row.channel_name,
        projectId: row.project_id,
        projectName: row.project_name,
        authorUserId: row.author_user_id,
        authorName: displayName && displayName.length > 0 ? displayName : 'Thành viên',
        excerpt: buildSearchExcerpt(row.body, input.q),
        createdAt: iso(row.effective_at),
      };
    });

    return { hits };
  },
});

export const projectCommsScheduledList = defineQuery({
  name: 'projects.comms.scheduled.list',
  input: zProjectCommsScheduledListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsScheduledListResult> => {
    const me = userOf(ctx.actor);
    if (input.projectId !== undefined) {
      await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }
    const limit = input.limit ?? 50;

    interface ScheduledRow {
      id: string;
      project_id: string;
      project_name: string;
      channel_id: string;
      channel_name: string;
      thread_id: string;
      thread_title: string;
      author_user_id: string | null;
      body: string;
      mentions: unknown;
      linked_task_id: string | null;
      scheduled_for: Date | string;
      created_at: Date | string;
      updated_at: Date | string;
    }

    const { rows } = await sql<ScheduledRow>`
      SELECT m.id,
             m.project_id,
             p.name AS project_name,
             c.id AS channel_id,
             c.name AS channel_name,
             t.id AS thread_id,
             t.title AS thread_title,
             m.author_user_id,
             m.body,
             m.mentions,
             m.linked_task_id,
             m.scheduled_for,
             m.created_at,
             m.updated_at
        FROM ludy_projects.project_comms_message m
        JOIN ludy_projects.project_comms_thread t
          ON t.org_id = m.org_id
         AND t.id = m.thread_id
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
        JOIN ludy_projects.project p
          ON p.org_id = t.org_id
         AND p.id = t.project_id
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.author_user_id = ${me}::uuid
         AND m.scheduled_for IS NOT NULL
         AND m.published_at IS NULL
         AND m.deleted_at IS NULL
         AND t.archived_at IS NULL
         AND c.archived_at IS NULL
         AND p.status <> 'archived'
         AND p.is_template = false
         ${input.projectId ? sql`AND m.project_id = ${input.projectId}::uuid` : sql``}
         ${input.threadId ? sql`AND m.thread_id = ${input.threadId}::uuid` : sql``}
       ORDER BY m.scheduled_for ASC, m.id ASC
       LIMIT ${limit}`.execute(ctx.trx);

    const items: ProjectCommsScheduledItem[] = rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      projectName: row.project_name,
      channelId: row.channel_id,
      channelName: row.channel_name,
      threadId: row.thread_id,
      threadTitle: row.thread_title,
      authorUserId: row.author_user_id,
      body: row.body,
      mentions: parseMentions(row.mentions),
      linkedTaskId: row.linked_task_id,
      scheduledFor: iso(row.scheduled_for),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    }));

    return { items };
  },
});

export const projectCommsScheduledUpdate = defineCommand({
  name: 'projects.comms.scheduled.update',
  input: zProjectCommsScheduledUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', ['body', 'scheduled_for', 'published_at', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', ['message_count', 'last_message_at', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_read', [
      'org_id',
      'project_id',
      'thread_id',
      'user_id',
      'last_read_at',
      'muted',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_message', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsScheduledUpdateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    if (input.sendNow === true) {
      if (input.scheduledFor !== undefined) {
        throw new DomainError(
          'COMMS_SCHEDULED_FOR_INVALID',
          422,
          'Không thể vừa gửi ngay vừa đổi thời gian hẹn gửi',
        );
      }
      const existing = await ctx.trx
        .selectFrom('ludy_projects.project_comms_message')
        .select(['id', 'author_user_id', 'scheduled_for', 'published_at', 'deleted_at'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('thread_id', '=', input.threadId)
        .where('id', '=', input.messageId)
        .executeTakeFirst();
      if (!existing) throw messageNotFound();
      if (existing.author_user_id !== me) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả mới có thể sửa hoặc gửi tin nhắn đã hẹn giờ');
      }
      const published = await publishScheduledMessageInTrx(ctx, {
        projectId: project.id,
        threadId: input.threadId,
        messageId: input.messageId,
        nextBody: input.body,
        requireDue: false,
        skipIfUnavailable: false,
      });
      if (!published) {
        throw new DomainError('COMMS_SCHEDULED_ALREADY_PUBLISHED', 409, 'Tin nhắn đã được gửi hoặc không ở trạng thái hẹn giờ');
      }
      return {
        messageId: published.id,
        projectId: published.project_id,
        threadId: published.thread_id,
        scheduledFor: iso(published.scheduled_for),
        publishedAt: iso(published.published_at),
        updatedAt: iso(published.updated_at),
      };
    }

    if (input.body === undefined && input.scheduledFor === undefined) {
      throw new DomainError('COMMS_MESSAGE_BODY_REQUIRED', 422, 'Cần nhập nội dung hoặc thời gian hẹn gửi mới');
    }

    const thread = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .select(['id', 'channel_id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .executeTakeFirst();
    if (!thread) throw threadNotFound();
    if (thread.archived_at !== null) {
      throw new DomainError('COMMS_THREAD_ARCHIVED', 409, 'Chủ đề thảo luận đã được lưu trữ');
    }
    const channel = await ctx.trx
      .selectFrom('ludy_projects.project_comms_channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.channel_id)
      .executeTakeFirst();
    if (!channel || channel.archived_at !== null) {
      throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', input.threadId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw messageNotFound();
    if (existing.author_user_id !== me) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả mới có thể chỉnh sửa tin nhắn đã hẹn giờ');
    }
    if (existing.deleted_at !== null) {
      throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Không thể chỉnh sửa tin nhắn đã bị xóa');
    }
    if (!isPendingScheduled(existing)) {
      throw new DomainError('COMMS_SCHEDULED_ALREADY_PUBLISHED', 409, 'Tin nhắn đã được gửi hoặc không ở trạng thái hẹn giờ');
    }

    const nextScheduledFor =
      input.scheduledFor !== undefined ? assertValidScheduledFor(input.scheduledFor, ctx.now) : undefined;

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_comms_message')
      .set({
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(nextScheduledFor !== undefined ? { scheduled_for: nextScheduledFor } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'project_id', 'thread_id', 'scheduled_for', 'published_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    return {
      messageId: updated.id,
      projectId: updated.project_id,
      threadId: updated.thread_id,
      scheduledFor: iso(updated.scheduled_for!),
      publishedAt: isoOrNull(updated.published_at),
      updatedAt: iso(updated.updated_at),
    };
  },
});

export const projectCommsScheduledCancel = defineCommand({
  name: 'projects.comms.scheduled.cancel',
  input: zProjectCommsScheduledCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', ['org_id', 'project_id', 'thread_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_attachment', ['org_id', 'project_id', 'thread_id', 'message_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_bookmark', ['org_id', 'message_id']),
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
  ],
  target: (input) => ({ type: 'projects.project_comms_message', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsScheduledCancelResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .select(['id', 'author_user_id', 'scheduled_for', 'published_at', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', input.threadId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw messageNotFound();
    if (existing.author_user_id !== me) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả mới có thể hủy tin nhắn đã hẹn giờ');
    }
    if (existing.deleted_at !== null || !isPendingScheduled(existing)) {
      throw new DomainError('COMMS_SCHEDULED_ALREADY_PUBLISHED', 409, 'Tin nhắn đã được gửi hoặc không ở trạng thái hẹn giờ');
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_comms_message')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    return {
      messageId: existing.id,
      cancelled: true,
    };
  },
});

export const projectCommsScheduledPublishDue = defineCommand({
  name: 'projects.comms.scheduled.publish_due',
  input: zProjectCommsScheduledPublishDueInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'org_id',
      'project_id',
      'thread_id',
      'id',
      'published_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', ['message_count', 'last_message_at', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_read', [
      'org_id',
      'project_id',
      'thread_id',
      'user_id',
      'last_read_at',
      'muted',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_attachment', ['org_id', 'project_id', 'thread_id', 'message_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_bookmark', ['org_id', 'message_id']),
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
  ],
  handler: async (ctx, input): Promise<ProjectCommsScheduledPublishDueResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới phát hành tin nhắn hẹn giờ tự động');
    }
    const limit = input.limit ?? 50;

    const { rows: candidates } = await sql<{
      id: string;
      project_id: string;
      thread_id: string;
    }>`
      SELECT m.id, m.project_id, m.thread_id
        FROM ludy_projects.project_comms_message m
        JOIN ludy_projects.project p
          ON p.org_id = m.org_id
         AND p.id = m.project_id
        JOIN ludy_projects.project_comms_thread t
          ON t.org_id = m.org_id
         AND t.id = m.thread_id
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND p.is_template = false
         AND p.status <> 'archived'
         AND t.archived_at IS NULL
         AND c.archived_at IS NULL
         AND m.scheduled_for IS NOT NULL
         AND m.published_at IS NULL
         AND m.deleted_at IS NULL
         AND m.scheduled_for <= ${ctx.now}
       ORDER BY m.scheduled_for ASC, m.id ASC
       LIMIT ${limit}`.execute(ctx.trx);

    // Process in canonical thread_id -> id order so locks never invert across concurrent sweeps.
    const ordered = [...candidates].sort((a, b) =>
      a.thread_id === b.thread_id ? a.id.localeCompare(b.id) : a.thread_id.localeCompare(b.thread_id),
    );

    const publishedMessageIds: string[] = [];
    for (const row of ordered) {
      const published = await publishScheduledMessageInTrx(ctx, {
        projectId: row.project_id,
        threadId: row.thread_id,
        messageId: row.id,
        requireDue: true,
        skipIfUnavailable: true,
      });
      if (published) {
        publishedMessageIds.push(published.id);
      }
    }

    return {
      publishedCount: publishedMessageIds.length,
      publishedMessageIds,
    };
  },
});

// ---------------------------------------------------------------------------
// Wave 17D Slice 2 (Refs #8340): Personal Bookmarks & Isolated Comms Attachments
// ---------------------------------------------------------------------------
export const projectCommsBookmarkAdd = defineCommand({
  name: 'projects.comms.bookmark_add',
  input: zProjectCommsBookmarkAddInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_bookmark', [
      'org_id',
      'user_id',
      'message_id',
      'created_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_bookmark', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsBookmarkMutateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const msg = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .select(['id', 'deleted_at', 'scheduled_for', 'published_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', input.threadId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    if (!msg) throw messageNotFound();
    if (msg.deleted_at !== null) {
      throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Không thể lưu dấu trang cho tin nhắn đã xóa');
    }
    if (isPendingScheduled(msg)) {
      throw new DomainError(
        'COMMS_MESSAGE_SCHEDULED_PENDING',
        409,
        'Tin nhắn đang hẹn giờ gửi; hãy đợi tin được gửi rồi mới lưu dấu trang',
      );
    }

    await ctx.trx
      .insertInto('ludy_projects.project_comms_bookmark')
      .values({
        org_id: ctx.orgId,
        user_id: me,
        message_id: msg.id,
        created_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'user_id', 'message_id']).doNothing())
      .execute();

    ctx.audit({
      projectId: project.id,
      threadId: input.threadId,
      messageId: msg.id,
      bookmarked: true,
    });
    return { messageId: msg.id, bookmarked: true };
  },
});

export const projectCommsBookmarkRemove = defineCommand({
  name: 'projects.comms.bookmark_remove',
  input: zProjectCommsBookmarkRemoveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_bookmark', ['org_id', 'user_id', 'message_id']),
  ],
  target: (input) => ({ type: 'projects.project_comms_bookmark', id: input.messageId }),
  handler: async (ctx, input): Promise<ProjectCommsBookmarkMutateResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    await sql`
      DELETE FROM ludy_projects.project_comms_bookmark b
       WHERE b.org_id = ${ctx.orgId}::uuid
         AND b.user_id = ${me}::uuid
         AND b.message_id = ${input.messageId}::uuid
         AND EXISTS (
           SELECT 1
             FROM ludy_projects.project_comms_message m
            WHERE m.org_id = b.org_id
              AND m.project_id = ${project.id}::uuid
              AND m.id = b.message_id
         )`.execute(ctx.trx);

    ctx.audit({
      projectId: project.id,
      messageId: input.messageId,
      bookmarked: false,
    });
    return { messageId: input.messageId, bookmarked: false };
  },
});

export const projectCommsBookmarksList = defineQuery({
  name: 'projects.comms.bookmarks_list',
  input: zProjectCommsBookmarksListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsBookmarksListResult> => {
    const me = userOf(ctx.actor);
    if (input.projectId !== undefined) {
      await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }
    const limit = input.limit ?? 50;

    interface BookmarkRow {
      bookmark_id: string;
      message_id: string;
      thread_id: string;
      thread_title: string;
      channel_id: string;
      channel_name: string;
      project_id: string;
      project_name: string;
      author_user_id: string | null;
      body: string;
      effective_at: Date | string;
      bookmarked_at: Date | string;
    }

    const { rows } = await sql<BookmarkRow>`
      SELECT b.id AS bookmark_id,
             m.id AS message_id,
             t.id AS thread_id,
             t.title AS thread_title,
             c.id AS channel_id,
             c.name AS channel_name,
             p.id AS project_id,
             p.name AS project_name,
             m.author_user_id,
             m.body,
             COALESCE(m.published_at, m.created_at) AS effective_at,
             b.created_at AS bookmarked_at
        FROM ludy_projects.project_comms_bookmark b
        JOIN ludy_projects.project_comms_message m
          ON m.org_id = b.org_id
         AND m.id = b.message_id
        JOIN ludy_projects.project_comms_thread t
          ON t.org_id = m.org_id
         AND t.id = m.thread_id
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
        JOIN ludy_projects.project p
          ON p.org_id = t.org_id
         AND p.id = t.project_id
       WHERE b.org_id = ${ctx.orgId}::uuid
         AND b.user_id = ${me}::uuid
         AND m.deleted_at IS NULL
         AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
         AND t.archived_at IS NULL
         AND c.archived_at IS NULL
         AND p.status <> 'archived'
         AND p.is_template = false
         ${input.projectId ? sql`AND p.id = ${input.projectId}::uuid` : sql``}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT ${limit}`.execute(ctx.trx);

    const authorIds = rows
      .map((r) => r.author_user_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const profiles = await memberProfilesMap(ctx.trx, authorIds);

    const items: ProjectCommsBookmarkItem[] = rows.map((row) => {
      const profile = row.author_user_id ? profiles.get(row.author_user_id) : undefined;
      const displayName = profile?.displayName?.trim();
      return {
        bookmarkId: row.bookmark_id,
        messageId: row.message_id,
        threadId: row.thread_id,
        threadTitle: row.thread_title,
        channelId: row.channel_id,
        channelName: row.channel_name,
        projectId: row.project_id,
        projectName: row.project_name,
        authorUserId: row.author_user_id,
        authorName: displayName && displayName.length > 0 ? displayName : 'Thành viên',
        body: row.body,
        messageCreatedAt: iso(row.effective_at),
        bookmarkedAt: iso(row.bookmarked_at),
      };
    });

    return { items };
  },
});

const zProjectCommsAttachmentCreateInput = z.strictObject({
  attachmentId: zId,
  projectId: zId,
  threadId: zId,
  messageId: zId,
  filename: z.string().trim().min(1).max(PROJECT_COMMS_ATTACHMENT_FILENAME_MAX),
  contentType: z.string().trim().min(1).max(128),
  sizeBytes: z.number().int().min(1).max(PROJECT_COMMS_ATTACHMENT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().regex(/^projects\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/),
});

export const projectCommsAttachmentCreate = defineCommand({
  name: 'projects.comms.attachment.create',
  input: zProjectCommsAttachmentCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_attachment', [
      'org_id',
      'id',
      'project_id',
      'thread_id',
      'message_id',
      'uploaded_by',
      'filename',
      'content_type',
      'size_bytes',
      'sha256',
      'storage_key',
      'created_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_comms_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<{ attachment: ProjectCommsAttachmentItem }> => {
    const me = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.attachmentId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ tệp đính kèm không hợp lệ');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const thread = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .select(['id', 'channel_id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();
    if (!thread) throw threadNotFound();
    if (thread.archived_at !== null) {
      throw new DomainError('COMMS_THREAD_ARCHIVED', 409, 'Chủ đề thảo luận đã được lưu trữ');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_projects.project_comms_channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.channel_id)
      .executeTakeFirst();
    if (!channel || channel.archived_at !== null) {
      throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
    }

    // Lock parent message row (UPDATE is revoked on project_comms_attachment).
    const msg = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .select(['id', 'author_user_id', 'deleted_at', 'scheduled_for', 'published_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', thread.id)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!msg) throw messageNotFound();
    if (msg.deleted_at !== null) {
      throw new DomainError('COMMS_MESSAGE_DELETED', 409, 'Không thể đính kèm tệp vào tin nhắn đã xóa');
    }
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (msg.author_user_id !== me && !isAdmin) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả tin nhắn hoặc quản trị viên mới đính kèm tệp được');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_attachment')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', thread.id)
      .where('message_id', '=', msg.id)
      .executeTakeFirst();
    if (Number(existing?.n ?? 0) >= PROJECT_COMMS_ATTACHMENTS_MAX) {
      throw new DomainError('COMMS_MESSAGE_ATTACHMENTS_MAX', 422, 'Mỗi tin nhắn chỉ đính kèm tối đa 10 tệp');
    }

    const row = await ctx.trx
      .insertInto('ludy_projects.project_comms_attachment')
      .values({
        org_id: ctx.orgId,
        id: input.attachmentId,
        project_id: project.id,
        thread_id: thread.id,
        message_id: msg.id,
        uploaded_by: me,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: input.sizeBytes,
        sha256: input.sha256,
        storage_key: expectedKey,
        created_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'thread_id',
        'message_id',
        'uploaded_by',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: project.id,
      threadId: thread.id,
      messageId: msg.id,
      attachmentId: row.id,
      filename: auditValue(PROJECT_COMMS_ATTACHMENT, 'filename', row.filename),
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
    });
    return { attachment: toCommsAttachmentItem(row) };
  },
});

export const projectCommsAttachmentList = defineQuery({
  name: 'projects.comms.attachment.list',
  input: zProjectCommsAttachmentListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsAttachmentListResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const thread = await ctx.trx
      .selectFrom('ludy_projects.project_comms_thread')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.threadId)
      .executeTakeFirst();
    if (!thread) throw threadNotFound();

    let q = ctx.trx
      .selectFrom('ludy_projects.project_comms_attachment as a')
      .innerJoin('ludy_projects.project_comms_message as m', (join) =>
        join.onRef('m.org_id', '=', 'a.org_id').onRef('m.id', '=', 'a.message_id'),
      )
      .select([
        'a.id',
        'a.project_id',
        'a.thread_id',
        'a.message_id',
        'a.uploaded_by',
        'a.filename',
        'a.content_type',
        'a.size_bytes',
        'a.sha256',
        'a.created_at',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.project_id', '=', project.id)
      .where('a.thread_id', '=', thread.id)
      .where('m.deleted_at', 'is', null);

    if (input.messageId !== undefined) {
      q = q.where('a.message_id', '=', input.messageId);
    } else {
      q = q.where((eb) => eb.or([eb('m.scheduled_for', 'is', null), eb('m.published_at', 'is not', null)]));
    }

    const rows = await q.orderBy('a.created_at', 'asc').orderBy('a.id', 'asc').limit(200).execute();
    return {
      projectId: project.id,
      threadId: thread.id,
      attachments: rows.map(toCommsAttachmentItem),
    };
  },
});

export const projectCommsAttachmentDownloadMeta = defineQuery({
  name: 'projects.comms.attachment.download_meta',
  input: z.strictObject({ attachmentId: zId }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsAttachmentDownloadMeta> => {
    userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_projects.project_comms_attachment as a')
      .innerJoin('ludy_projects.project_comms_message as m', (join) =>
        join.onRef('m.org_id', '=', 'a.org_id').onRef('m.id', '=', 'a.message_id'),
      )
      .select([
        'a.id',
        'a.project_id',
        'a.thread_id',
        'a.message_id',
        'a.filename',
        'a.content_type',
        'a.size_bytes',
        'a.sha256',
        'a.storage_key',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.id', '=', input.attachmentId)
      .where('m.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row) throw commsAttachmentNotFound();

    return {
      attachmentId: row.id,
      projectId: row.project_id,
      threadId: row.thread_id,
      messageId: row.message_id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      storageKey: row.storage_key,
    };
  },
});

export const projectCommsAttachmentDelete = defineCommand({
  name: 'projects.comms.attachment.delete',
  input: zProjectCommsAttachmentDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_attachment', ['org_id', 'project_id', 'thread_id', 'id']),
    // AFTER DELETE trigger project_comms_attachment_enqueue_cleanup queues storage_key for async worker cleanup.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
  ],
  target: (input) => ({ type: 'projects.project_comms_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<ProjectCommsAttachmentDeleteResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_comms_attachment')
      .select(['id', 'thread_id', 'message_id', 'uploaded_by', 'filename'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', input.threadId)
      .where('id', '=', input.attachmentId)
      .executeTakeFirst();

    if (!existing) {
      ctx.audit({
        projectId: project.id,
        threadId: input.threadId,
        attachmentId: input.attachmentId,
        deleted: false,
      });
      return { projectId: project.id, threadId: input.threadId, attachmentId: input.attachmentId, deleted: false };
    }

    const msg = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .select(['id', 'author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', existing.thread_id)
      .where('id', '=', existing.message_id)
      .forUpdate()
      .executeTakeFirst();
    if (!msg) throw messageNotFound();

    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (existing.uploaded_by !== me && msg.author_user_id !== me && !isAdmin) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người tải lên, tác giả tin nhắn hoặc quản trị viên mới xóa được tệp này');
    }

    const deletedRows = await ctx.trx
      .deleteFrom('ludy_projects.project_comms_attachment')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('thread_id', '=', existing.thread_id)
      .where('id', '=', existing.id)
      .returning('id')
      .execute();
    const deleted = deletedRows.length > 0;

    ctx.audit({
      projectId: project.id,
      threadId: existing.thread_id,
      messageId: existing.message_id,
      attachmentId: input.attachmentId,
      filename: auditValue(PROJECT_COMMS_ATTACHMENT, 'filename', existing.filename),
      deleted,
    });
    return { projectId: project.id, threadId: existing.thread_id, attachmentId: input.attachmentId, deleted };
  },
});

// ---------------------------------------------------------------------------
// Wave 18D Slice 2 (Refs #8656, #8654): Origin Comms Messages for Task Backlink
// ---------------------------------------------------------------------------
function buildOriginBodyPreview(body: string): string {
  const compact = body.replace(/\s+/g, ' ').trim();
  if (compact.length <= PROJECT_COMMS_ORIGIN_PREVIEW_MAX) return compact;
  let cut = PROJECT_COMMS_ORIGIN_PREVIEW_MAX - 3;
  const code = compact.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return `${compact.slice(0, cut).trimEnd()}...`;
}

export const projectCommsMessageOriginForTask = defineQuery({
  name: 'projects.comms.message.origin_for_task',
  input: zProjectCommsMessageOriginForTaskInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCommsMessageOriginForTaskResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    interface OriginMessageRow {
      message_id: string;
      thread_id: string;
      thread_title: string;
      channel_id: string;
      channel_slug: string;
      channel_name: string;
      author_user_id: string | null;
      body: string;
      effective_at: Date | string;
    }

    const { rows } = await sql<OriginMessageRow>`
      SELECT m.id AS message_id,
             t.id AS thread_id,
             t.title AS thread_title,
             c.id AS channel_id,
             c.slug AS channel_slug,
             c.name AS channel_name,
             m.author_user_id,
             m.body,
             COALESCE(m.published_at, m.created_at) AS effective_at
        FROM ludy_projects.project_comms_message m
        JOIN ludy_projects.project_comms_thread t
          ON t.org_id = m.org_id
         AND t.id = m.thread_id
        JOIN ludy_projects.project_comms_channel c
          ON c.org_id = t.org_id
         AND c.id = t.channel_id
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.project_id = ${project.id}::uuid
         AND m.linked_task_id = ${input.taskId}::uuid
         AND m.deleted_at IS NULL
         AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)
       ORDER BY COALESCE(m.published_at, m.created_at) ASC, m.id ASC
       LIMIT ${PROJECT_COMMS_ORIGIN_LIMIT_MAX}`.execute(ctx.trx);

    const authorIds = rows
      .map((r) => r.author_user_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const profiles = await memberProfilesMap(ctx.trx, authorIds);

    const messages: ProjectCommsOriginMessageItem[] = rows.map((row) => {
      const profile = row.author_user_id ? profiles.get(row.author_user_id) : undefined;
      const displayName = profile?.displayName?.trim();
      return {
        messageId: row.message_id,
        threadId: row.thread_id,
        threadTitle: row.thread_title,
        channelId: row.channel_id,
        channelSlug: row.channel_slug,
        channelName: row.channel_name,
        authorUserId: row.author_user_id,
        authorName: displayName && displayName.length > 0 ? displayName : 'Thành viên',
        bodyPreview: buildOriginBodyPreview(row.body),
        createdAt: iso(row.effective_at),
      };
    });

    return { messages };
  },
});

export const projectCommsCommands = [
  projectCommsChannelCreate,
  projectCommsChannelUpdate,
  projectCommsThreadCreate,
  projectCommsThreadUpdate,
  projectCommsThreadMarkRead,
  projectCommsMessageCreate,
  projectCommsMessageUpdate,
  projectCommsMessageReact,
  projectCommsMessageConvertToTask,
  projectCommsScheduledUpdate,
  projectCommsScheduledCancel,
  projectCommsScheduledPublishDue,
  projectCommsBookmarkAdd,
  projectCommsBookmarkRemove,
  projectCommsAttachmentCreate,
  projectCommsAttachmentDelete,
];

export const projectCommsQueries = [
  projectCommsAiDigestSource,
  projectCommsChannelList,
  projectCommsThreadList,
  projectCommsThreadGet,
  projectCommsInboxList,
  projectCommsSearch,
  projectCommsScheduledList,
  projectCommsBookmarksList,
  projectCommsAttachmentList,
  projectCommsAttachmentDownloadMeta,
  projectCommsMessageOriginForTask,
];
