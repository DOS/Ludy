// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 Slice 4: personal topic channels / workstreams and right-side Outputs/Files tab (#13588, Refs #13271;
// docs/plan/vy-workspace-v2.md sections 3.3 and 4 Slice 4).
// All channel state changes run through Runtime.execute() in their own command array (kept separate from
// coworkerChatCommands so coworker-chat-relay.db.test.ts keeps its 3-table invariant intact).
// Channel names are PII and never logged to audit_event; only IDs and enum codes are audited.
import { sql, type UpdateObject } from 'kysely';
import {
  COWORKER_ROSTER,
  VY_CHANNEL_NAME_MAX_LEN,
  columns,
  plainLine,
  tableWrite,
  zVyChannelArchiveInput,
  zVyChannelAssignThreadInput,
  zVyChannelCreateInput,
  zVyChannelListInput,
  zVyChannelUpdateInput,
  zVyOutputsListInput,
  type CoworkerKey,
  type VyChannelAssignThreadResult,
  type VyChannelListResult,
  type VyChannelScopeApp,
  type VyChannelView,
  type VyOutputItem,
  type VyOutputsListResult,
} from '@ludy/kernel-contract';
import {
  contextTaint,
  type Database,
  type MemberRole,
} from '@ludy/db';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { suggestedWorkflowsForMime } from './coworker-chat.ts';
import { offAppsOf, proposalOfApp } from './org-apps.ts';

const VY_CHANNEL_TABLES = {
  ludy_kernel: {
    member_vy_channel: columns(
      ['org_id', 'id', 'member_user_id', 'scope_project_id', 'scope_app', 'archived_at', 'created_at', 'updated_at'],
      { name: 'pii' },
    ),
    member_coworker_thread: columns(
      [
        'org_id',
        'id',
        'member_user_id',
        'coworker_key',
        'external_agent_id',
        'external_session_id',
        'archived_at',
        'created_at',
        'updated_at',
        'pinned_at',
        'task_id',
        'proposal_id',
        'cached_events_at',
        'channel_id',
      ],
      { title: 'pii', cached_events: 'pii' },
    ),
  },
} as const;

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const VY_CHANNEL_MAX_PER_MEMBER = 100;
const VY_OUTPUTS_ATTACHMENT_LIMIT = 50;
const VY_OUTPUTS_PROPOSAL_LIMIT = 50;
const VY_CHANNEL_THREAD_SCAN_LIMIT = 200;
const VY_CHANNEL_PROJECT_TASK_LIMIT = 200;

function requireUser(ctx: Pick<CommandContext | QueryContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
}

async function requireVyUse(ctx: Pick<CommandContext | QueryContext, 'trx'>): Promise<void> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
  if (rows[0]?.ok !== true) {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }
}

function pgErrorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  return null;
}

export function sanitizeVyChannelName(raw: string): string {
  const cleaned = plainLine(raw, VY_CHANNEL_NAME_MAX_LEN);
  if (cleaned.length === 0) {
    throw new DomainError('VALIDATION', 400, 'Tên kênh công việc không được để trống');
  }
  return cleaned;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toChannelView(
  row: {
    id: string;
    name: string;
    scope_project_id: string | null;
    scope_app: VyChannelScopeApp | null;
    archived_at: Date | null;
    created_at: Date;
    updated_at: Date;
  },
  threadCount: number,
): VyChannelView {
  return {
    id: row.id,
    name: row.name,
    scopeProjectId: row.scope_project_id,
    scopeApp: row.scope_app,
    archivedAt: row.archived_at ? toIso(row.archived_at) : null,
    threadCount,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/**
 * Verifies that a caller-provided scopeProjectId refers to a real project visible under the caller's RLS
 * (preventing cross-org or private-project UUID oracle / unauthorized scope attachment).
 */
async function assertVisibleScopeProject(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId' | 'installed'>,
  scopeProjectId: string,
): Promise<void> {
  if (!ctx.installed('projects')) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy dự án liên kết');
  }
  const offApps = await offAppsOf(ctx.trx, ctx.orgId);
  if (offApps.includes('projects')) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy dự án liên kết');
  }
  const visible = await ctx.trx
    .selectFrom('ludy_projects.project')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', scopeProjectId)
    .executeTakeFirst();
  if (!visible) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy dự án liên kết');
  }
}

export interface ResolvedVyChannelScope {
  readonly channelId: string;
  readonly scopeProjectId: string | null;
  readonly scopeApp: VyChannelScopeApp | null;
  readonly threadIds: ReadonlySet<string>;
  readonly taskIds: ReadonlySet<string>;
  readonly proposalIds: ReadonlySet<string>;
  readonly projectTaskIds: ReadonlySet<string>;
}

/**
 * Resolves a caller-owned channel's thread, task, proposal, and verified-visible project task IDs under caller RLS.
 * Returns null if the channel does not exist or belongs to another member (fail closed, zero leakage).
 */
export async function resolveVyChannelScope(
  ctx: QueryContext,
  userId: string,
  channelId: string,
  offApps: readonly string[],
): Promise<ResolvedVyChannelScope | null> {
  const channel = await ctx.trx
    .selectFrom('ludy_kernel.member_vy_channel')
    .select(['id', 'scope_project_id', 'scope_app'])
    .where('org_id', '=', ctx.orgId)
    .where('member_user_id', '=', userId)
    .where('id', '=', channelId)
    .executeTakeFirst();
  if (!channel) return null;

  const threadRows = await ctx.trx
    .selectFrom('ludy_kernel.member_coworker_thread')
    .select(['id', 'task_id', 'proposal_id'])
    .where('org_id', '=', ctx.orgId)
    .where('member_user_id', '=', userId)
    .where('coworker_key', '=', 'gm')
    .where('archived_at', 'is', null)
    .where('channel_id', '=', channelId)
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'desc')
    .limit(VY_CHANNEL_THREAD_SCAN_LIMIT)
    .execute();

  const threadIds = new Set<string>();
  const taskIds = new Set<string>();
  const proposalIds = new Set<string>();
  for (const row of threadRows) {
    threadIds.add(row.id);
    if (row.task_id) taskIds.add(row.task_id);
    if (row.proposal_id) proposalIds.add(row.proposal_id);
  }

  // Re-verify project visibility under caller RLS on read so revoking private project membership immediately stops
  // surfacing that project's tasks or proposals in the channel.
  const projectTaskIds = new Set<string>();
  let verifiedProjectId: string | null = null;
  if (channel.scope_project_id && ctx.installed('projects') && !offApps.includes('projects')) {
    const visibleProject = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channel.scope_project_id)
      .executeTakeFirst();
    if (visibleProject) {
      verifiedProjectId = visibleProject.id;
      const ptRows = await ctx.trx
        .selectFrom('ludy_projects.project_task')
        .select('task_id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', visibleProject.id)
        .limit(VY_CHANNEL_PROJECT_TASK_LIMIT)
        .execute();
      for (const pt of ptRows) {
        projectTaskIds.add(pt.task_id);
      }
    }
  }

  return {
    channelId: channel.id,
    scopeProjectId: verifiedProjectId,
    scopeApp: channel.scope_app,
    threadIds,
    taskIds,
    proposalIds,
    projectTaskIds,
  };
}

export function proposalMatchesScopeApp(
  kind: string,
  command: string,
  scopeApp: VyChannelScopeApp,
): boolean {
  const prefix = `${scopeApp}.`;
  if (kind.startsWith(prefix) || command.startsWith(prefix)) return true;
  if (scopeApp === 'conversations') {
    return kind.startsWith('kernel.conversation') || command.startsWith('kernel.conversation');
  }
  return false;
}

function coworkerKeyForProposalKind(kind: string): CoworkerKey {
  if (kind.startsWith('finance.') || kind.startsWith('hr.')) return 'finance';
  if (kind.startsWith('social.') || kind.startsWith('ads.') || kind.startsWith('email.')) return 'marketing';
  if (kind.startsWith('crm.') || kind.startsWith('kernel.conversation')) return 'sales';
  if (kind.startsWith('analytics.')) return 'analytics';
  return 'gm';
}

export const vyChannelList = defineQuery({
  name: 'kernel.vy.channel.list',
  input: zVyChannelListInput.default({}),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<VyChannelListResult> => {
    const userId = requireUser(ctx);
    const includeArchived = input.includeArchived === true;
    const limit = input.limit ?? 50;

    const { rows } = await sql<{
      id: string;
      name: string;
      scope_project_id: string | null;
      scope_app: VyChannelScopeApp | null;
      archived_at: Date | null;
      created_at: Date;
      updated_at: Date;
      thread_count: string;
    }>`
      SELECT c.id,
             c.name,
             c.scope_project_id,
             c.scope_app,
             c.archived_at,
             c.created_at,
             c.updated_at,
             (
               SELECT pg_catalog.count(*)::text
                 FROM ludy_kernel.member_coworker_thread t
                WHERE t.org_id = c.org_id
                  AND t.member_user_id = c.member_user_id
                  AND t.channel_id = c.id
                  AND t.archived_at IS NULL
             ) AS thread_count
        FROM ludy_kernel.member_vy_channel c
       WHERE c.org_id = ${ctx.orgId}::uuid
         AND c.member_user_id = ${userId}::uuid
         AND (${includeArchived} OR c.archived_at IS NULL)
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT ${limit}`.execute(ctx.trx);

    return {
      channels: rows.map((row) => toChannelView(row, Number(row.thread_count ?? 0))),
    };
  },
});

export const vyChannelCreate = defineCommand({
  name: 'kernel.vy.channel.create',
  input: zVyChannelCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(VY_CHANNEL_TABLES, 'ludy_kernel', 'member_vy_channel', [
      'org_id',
      'member_user_id',
      'name',
      'scope_project_id',
      'scope_app',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<VyChannelView> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const name = sanitizeVyChannelName(input.name);
    const scopeProjectId = input.scopeProjectId ?? null;
    const scopeApp = input.scopeApp ?? null;

    if (scopeProjectId !== null) {
      await assertVisibleScopeProject(ctx, scopeProjectId);
    }

    const { rows: countRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
        FROM ludy_kernel.member_vy_channel
       WHERE org_id = ${ctx.orgId}::uuid
         AND member_user_id = ${userId}::uuid
         AND archived_at IS NULL`.execute(ctx.trx);
    if (Number(countRows[0]?.count ?? 0) >= VY_CHANNEL_MAX_PER_MEMBER) {
      throw new DomainError(
        'CHANNEL_LIMIT_EXCEEDED',
        422,
        `Mỗi thành viên chỉ tạo tối đa ${VY_CHANNEL_MAX_PER_MEMBER} kênh công việc đang hoạt động`,
      );
    }

    const row = await ctx.trx
      .insertInto('ludy_kernel.member_vy_channel')
      .values({
        org_id: ctx.orgId,
        member_user_id: userId,
        name,
        scope_project_id: scopeProjectId,
        scope_app: scopeApp,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .returning(['id', 'name', 'scope_project_id', 'scope_app', 'archived_at', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    // Privacy invariant: audit IDs and scope enum only, never channel name (free-text PII).
    ctx.audit({
      channel_id: row.id,
      ...(row.scope_project_id ? { scope_project_id: row.scope_project_id } : {}),
      ...(row.scope_app ? { scope_app: row.scope_app } : {}),
    });
    return toChannelView(row, 0);
  },
});

export const vyChannelUpdate = defineCommand({
  name: 'kernel.vy.channel.update',
  input: zVyChannelUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  target: (input) => ({ type: 'kernel.member_vy_channel', id: input.channelId }),
  writes: [
    tableWrite(VY_CHANNEL_TABLES, 'ludy_kernel', 'member_vy_channel', [
      'name',
      'scope_project_id',
      'scope_app',
      'archived_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<VyChannelView> => {
    const userId = requireUser(ctx);
    const archivingOnly =
      input.archived === true &&
      input.name === undefined &&
      input.scopeProjectId === undefined &&
      input.scopeApp === undefined;
    if (!archivingOnly) {
      await requireVyUse(ctx);
    }

    const sanitizedName = input.name !== undefined ? sanitizeVyChannelName(input.name) : undefined;
    if (input.scopeProjectId !== undefined && input.scopeProjectId !== null) {
      await assertVisibleScopeProject(ctx, input.scopeProjectId);
    }

    const setValues: UpdateObject<Database, 'ludy_kernel.member_vy_channel'> = {
      ...(sanitizedName !== undefined ? { name: sanitizedName } : {}),
      ...(input.scopeProjectId !== undefined ? { scope_project_id: input.scopeProjectId } : {}),
      ...(input.scopeApp !== undefined ? { scope_app: input.scopeApp } : {}),
      ...(input.archived !== undefined
        ? { archived_at: input.archived ? sql<Date>`COALESCE(archived_at, pg_catalog.now())` : null }
        : {}),
      updated_at: sql<Date>`pg_catalog.now()`,
    };

    const row = await ctx.trx
      .updateTable('ludy_kernel.member_vy_channel')
      .set(setValues)
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.channelId)
      .returning(['id', 'name', 'scope_project_id', 'scope_app', 'archived_at', 'created_at', 'updated_at'])
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
    }

    const { rows: threadCountRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
        FROM ludy_kernel.member_coworker_thread
       WHERE org_id = ${ctx.orgId}::uuid
         AND member_user_id = ${userId}::uuid
         AND channel_id = ${row.id}::uuid
         AND archived_at IS NULL`.execute(ctx.trx);

    ctx.audit({
      channel_id: row.id,
      ...(sanitizedName !== undefined ? { name_updated: true } : {}),
      ...(input.scopeProjectId !== undefined ? { scope_project_id: row.scope_project_id } : {}),
      ...(input.scopeApp !== undefined ? { scope_app: row.scope_app } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
    });
    return toChannelView(row, Number(threadCountRows[0]?.count ?? 0));
  },
});

export const vyChannelArchive = defineCommand({
  name: 'kernel.vy.channel.archive',
  input: zVyChannelArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  target: (input) => ({ type: 'kernel.member_vy_channel', id: input.channelId }),
  writes: [
    tableWrite(VY_CHANNEL_TABLES, 'ludy_kernel', 'member_vy_channel', ['archived_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<VyChannelView> => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .updateTable('ludy_kernel.member_vy_channel')
      .set({
        archived_at: sql<Date>`COALESCE(archived_at, pg_catalog.now())`,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.channelId)
      .returning(['id', 'name', 'scope_project_id', 'scope_app', 'archived_at', 'created_at', 'updated_at'])
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
    }

    const { rows: threadCountRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
        FROM ludy_kernel.member_coworker_thread
       WHERE org_id = ${ctx.orgId}::uuid
         AND member_user_id = ${userId}::uuid
         AND channel_id = ${row.id}::uuid
         AND archived_at IS NULL`.execute(ctx.trx);

    ctx.audit({
      channel_id: row.id,
      archived: true,
    });
    return toChannelView(row, Number(threadCountRows[0]?.count ?? 0));
  },
});

export const vyChannelAssignThread = defineCommand({
  name: 'kernel.vy.channel.assign_thread',
  input: zVyChannelAssignThreadInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(VY_CHANNEL_TABLES, 'ludy_kernel', 'member_coworker_thread', ['channel_id', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<VyChannelAssignThreadResult> => {
    const userId = requireUser(ctx);
    if (input.channelId !== null) {
      await requireVyUse(ctx);
      // Explicit ownership and active check before write (in addition to composite FK (org_id, channel_id, member_user_id)).
      const ownedChannel = await ctx.trx
        .selectFrom('ludy_kernel.member_vy_channel')
        .select(['id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('id', '=', input.channelId)
        .executeTakeFirst();
      if (!ownedChannel || ownedChannel.archived_at !== null) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
      }
    }

    let updated: { id: string; channel_id: string | null } | undefined;
    try {
      updated = await ctx.trx
        .updateTable('ludy_kernel.member_coworker_thread')
        .set({
          channel_id: input.channelId,
          updated_at: sql<Date>`pg_catalog.now()`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('id', '=', input.threadId)
        .returning(['id', 'channel_id'])
        .executeTakeFirst();
    } catch (error) {
      if (contextTaint(error)) throw error;
      const code = pgErrorCodeOf(error);
      if (code === '23503' || code === '42501') {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
      }
      throw error;
    }

    if (!updated) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    ctx.audit({
      thread_id: updated.id,
      channel_id: updated.channel_id,
    });
    return {
      threadId: updated.id,
      channelId: updated.channel_id,
    };
  },
});

export const vyOutputsList = defineQuery({
  name: 'kernel.vy.outputs.list',
  input: zVyOutputsListInput.default({}),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<VyOutputsListResult> => {
    const userId = requireUser(ctx);
    const kindFilter = input.kind ?? 'all';
    const limit = input.limit ?? 50;
    const offApps = await offAppsOf(ctx.trx, ctx.orgId);

    // If channelId is given, verify ownership under RLS first; unknown or other member's channel fails closed with empty result.
    let channelScope: ResolvedVyChannelScope | null = null;
    if (input.channelId !== undefined) {
      channelScope = await resolveVyChannelScope(ctx, userId, input.channelId, offApps);
      if (!channelScope) {
        return {
          items: [],
          counts: { all: 0, attachment: 0, proposal_draft: 0 },
        };
      }
    }

    // If threadId is given, verify ownership (and channel membership if both channelId and threadId are given).
    let scopedThread: {
      id: string;
      channel_id: string | null;
      task_id: string | null;
      proposal_id: string | null;
    } | null = null;
    if (input.threadId !== undefined) {
      const threadRow = await ctx.trx
        .selectFrom('ludy_kernel.member_coworker_thread')
        .select(['id', 'channel_id', 'task_id', 'proposal_id'])
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('id', '=', input.threadId)
        .executeTakeFirst();
      if (!threadRow || (input.channelId !== undefined && threadRow.channel_id !== input.channelId)) {
        return {
          items: [],
          counts: { all: 0, attachment: 0, proposal_draft: 0 },
        };
      }
      scopedThread = threadRow;
    }

    // 1. Caller's own non-deleted, non-expired Vy chat attachments (own_member_coworker_attachment + own_member_coworker_thread RLS).
    const { rows: attachmentRows } = await sql<{
      id: string;
      thread_id: string;
      channel_id: string | null;
      filename: string;
      content_type: string;
      size_bytes: string;
      extraction_status: string;
      attached_message_id: string | null;
      created_at: Date;
    }>`
      SELECT a.id,
             a.thread_id,
             t.channel_id,
             a.filename,
             a.content_type,
             a.size_bytes::text AS size_bytes,
             a.extraction_status,
             a.attached_message_id,
             a.created_at
        FROM ludy_kernel.member_coworker_attachment a
        JOIN ludy_kernel.member_coworker_thread t
          ON t.org_id = a.org_id
         AND t.id = a.thread_id
         AND t.member_user_id = a.member_user_id
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND a.member_user_id = ${userId}::uuid
         AND a.deleted_at IS NULL
         AND a.expires_at > pg_catalog.now()
         AND (${input.threadId ?? null}::uuid IS NULL OR a.thread_id = ${input.threadId ?? null}::uuid)
         AND (${input.channelId ?? null}::uuid IS NULL OR t.channel_id = ${input.channelId ?? null}::uuid)
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ${VY_OUTPUTS_ATTACHMENT_LIMIT}`.execute(ctx.trx);

    const items: VyOutputItem[] = [];
    for (const row of attachmentRows) {
      items.push({
        id: `attachment:${row.id}`,
        kind: 'attachment',
        title: row.filename,
        subtitle: row.content_type,
        contentType: row.content_type,
        sizeBytes: Number(row.size_bytes),
        status: row.attached_message_id ? 'attached' : 'pending',
        extractionStatus: row.extraction_status,
        suggestedWorkflows: suggestedWorkflowsForMime(row.content_type),
        threadId: row.thread_id,
        channelId: row.channel_id,
        proposalId: null,
        proposalKind: null,
        coworkerKey: 'gm',
        coworkerName: COWORKER_ROSTER.gm,
        deepLink: null,
        aiGenerated: false,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.created_at),
      });
    }

    // 2. Caller-visible proposal drafts & outputs (respecting proposal RLS, le_scope, offApps, and AI-off non-AI documents).
    let proposalQuery = ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select([
        'id',
        'kind',
        'command',
        'status',
        'title',
        'source_task_id',
        'requested_by_agent',
        'requested_by_run',
        'mcp_coworker',
        'tainted',
        'created_at',
        'decided_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where((eb) =>
        eb.or([
          eb('source_task_id', 'is', null),
          eb.exists(
            eb
              .selectFrom('ludy_kernel.task as t')
              .select('t.id')
              .whereRef('t.org_id', '=', 'ludy_kernel.proposal.org_id')
              .whereRef('t.id', '=', 'ludy_kernel.proposal.source_task_id'),
          ),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['pending', 'approved']),
          sql<boolean>`COALESCE(decided_at, created_at) >= pg_catalog.now() - interval '30 days'`,
        ]),
      )
      .orderBy(sql`COALESCE(decided_at, created_at) DESC`)
      .orderBy('id', 'desc')
      .limit(VY_OUTPUTS_PROPOSAL_LIMIT);

    if (offApps.length > 0) {
      proposalQuery = proposalQuery.where(sql<boolean>`NOT (${proposalOfApp(offApps)})`);
    }
    const proposalRows = await proposalQuery.execute();

    // Resolve caller's own thread links for visible proposals (batch query, zero N+1).
    const proposalIds = proposalRows.map((p) => p.id);
    const threadLinkByProposalId = new Map<string, { threadId: string; channelId: string | null }>();
    if (proposalIds.length > 0) {
      const { rows: propThreads } = await sql<{ id: string; proposal_id: string; channel_id: string | null }>`
        SELECT DISTINCT ON (proposal_id) id, proposal_id, channel_id
          FROM ludy_kernel.member_coworker_thread
         WHERE org_id = ${ctx.orgId}::uuid
           AND member_user_id = ${userId}::uuid
           AND coworker_key = 'gm'
           AND archived_at IS NULL
           AND proposal_id = ANY(${proposalIds}::uuid[])
         ORDER BY proposal_id, updated_at DESC, id DESC
         LIMIT ${VY_OUTPUTS_PROPOSAL_LIMIT}`.execute(ctx.trx);
      for (const row of propThreads) {
        threadLinkByProposalId.set(row.proposal_id, { threadId: row.id, channelId: row.channel_id });
      }
    }

    // If scoped to a thread or channel with linked taskIds, check if any linked task's source_ref points to a visible proposal.
    const linkedTaskProposalIds = new Set<string>();
    const relevantTaskIds = scopedThread?.task_id
      ? [scopedThread.task_id]
      : channelScope
        ? [...channelScope.taskIds]
        : [];
    if (relevantTaskIds.length > 0) {
      const { rows: taskProposalRows } = await sql<{ proposal_id: string }>`
        SELECT source_ref->>'id' AS proposal_id
          FROM ludy_kernel.task
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ANY(${relevantTaskIds}::uuid[])
           AND source_ref->>'type' = 'kernel.proposal'
           AND source_ref->>'id' IS NOT NULL`.execute(ctx.trx);
      for (const r of taskProposalRows) {
        linkedTaskProposalIds.add(r.proposal_id);
      }
    }

    for (const row of proposalRows) {
      const threadLink = threadLinkByProposalId.get(row.id) ?? null;

      if (scopedThread) {
        const matchesThread =
          scopedThread.proposal_id === row.id ||
          (scopedThread.task_id !== null && row.source_task_id === scopedThread.task_id) ||
          linkedTaskProposalIds.has(row.id);
        if (!matchesThread) continue;
      } else if (channelScope) {
        const matchesChannelThread =
          channelScope.proposalIds.has(row.id) ||
          (row.source_task_id !== null && channelScope.taskIds.has(row.source_task_id)) ||
          linkedTaskProposalIds.has(row.id) ||
          threadLink?.channelId === channelScope.channelId;
        const matchesScopeProject =
          channelScope.scopeProjectId !== null &&
          row.source_task_id !== null &&
          channelScope.projectTaskIds.has(row.source_task_id);
        const matchesScopeApp =
          channelScope.scopeApp !== null &&
          proposalMatchesScopeApp(row.kind, row.command, channelScope.scopeApp);
        if (!matchesChannelThread && !matchesScopeProject && !matchesScopeApp) {
          continue;
        }
      }

      const coworkerKey = coworkerKeyForProposalKind(row.kind);
      const aiGenerated = Boolean(
        row.requested_by_agent !== null ||
          row.requested_by_run !== null ||
          row.mcp_coworker !== null ||
          row.tainted,
      );
      const createdAt = toIso(row.created_at);
      const updatedAt = toIso(row.decided_at ?? row.created_at);

      items.push({
        id: `proposal:${row.id}`,
        kind: 'proposal_draft',
        title: row.title,
        subtitle: row.kind,
        contentType: null,
        sizeBytes: null,
        status: row.status,
        extractionStatus: null,
        suggestedWorkflows: [],
        threadId: scopedThread?.id ?? threadLink?.threadId ?? null,
        channelId: scopedThread?.channel_id ?? threadLink?.channelId ?? channelScope?.channelId ?? null,
        proposalId: row.id,
        proposalKind: row.kind,
        coworkerKey,
        coworkerName: COWORKER_ROSTER[coworkerKey],
        deepLink: `/inbox/${encodeURIComponent(row.id)}`,
        aiGenerated,
        createdAt,
        updatedAt,
      });
    }

    items.sort((a, b) => {
      const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });

    const counts = {
      all: items.length,
      attachment: items.filter((item) => item.kind === 'attachment').length,
      proposal_draft: items.filter((item) => item.kind === 'proposal_draft').length,
    };
    const filtered = kindFilter === 'all' ? items : items.filter((item) => item.kind === kindFilter);
    return {
      items: filtered.slice(0, limit),
      counts,
    };
  },
});

export const vyChannelCommands: CommandDef<any, any>[] = [
  vyChannelCreate,
  vyChannelUpdate,
  vyChannelArchive,
  vyChannelAssignThread,
];

export const vyChannelQueries: QueryDef<any, any>[] = [
  vyChannelList,
  vyOutputsList,
];
