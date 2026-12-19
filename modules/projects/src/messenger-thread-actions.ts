// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 3 (#10474): Caller-scoped read-only source query for Metered @Vy Thread-to-Action & Decision Packager.
// Strictly cross-module isolated: zero direct Messenger schema SQL and zero @ludy/mod-messenger imports.
// All Messenger reads run through caller-scoped ctx.query('messenger....') enforcing channel RLS.
// Enforces viewer/vy.use/member_vy gating before reading message bodies, ADR-0037 private visibility lock,
// display_name-only author attribution (never email), NUL-byte stripping, 600-char body bounds, and tainted tagging.
import { sql } from 'kysely';
import {
  PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES,
  PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_MESSAGES,
  buildMessengerThreadPath,
  zProjectMessengerThreadActionsInput,
  type MessengerChannelKind,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerMessageView,
  type ProjectMessengerThreadActionsLanguage,
  type ProjectMessengerThreadActionsVisibility,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const MESSENGER_FETCH_LIMIT = 100;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_MESSAGE_BODY_MAX = 600;
const CHANNEL_NAME_MAX = 120;
const PROJECT_NAME_MAX = 160;
const AUTHOR_NAME_MAX = 80;

export interface ProjectMessengerThreadActionsSourceMessage {
  id: string;
  authorName: string;
  senderKind: MessengerMessageView['senderKind'];
  createdAt: string;
  body: string;
  tainted: true;
}

export interface ProjectMessengerThreadActionsSource {
  channelId: string;
  channelName: string;
  channelKind: MessengerChannelKind;
  rootMessageId: string | null;
  threadPath: string;
  projectId: string | null;
  projectName: string | null;
  language: ProjectMessengerThreadActionsLanguage;
  asOfDate: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  allowedVisibilities: ProjectMessengerThreadActionsVisibility[];
  defaultVisibility: ProjectMessengerThreadActionsVisibility;
  messageCount: number;
  truncatedMessagesCount: number;
  messages: ProjectMessengerThreadActionsSourceMessage[];
}

async function isMessengerActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('messenger')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('messenger'))) return false;
  return true;
}

function sanitizeBoundedText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\0/g, '').replace(/\r\n?/g, '\n').trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() : cleaned;
}

function sanitizeSingleLine(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() : cleaned;
}

async function loadDisplayNamesOnly(
  trx: QueryContext['trx'],
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(userIds)];
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;
  // Intentionally select ONLY display_name (never email) so Vy prompts and drafts never leak member emails.
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`
    SELECT user_id, display_name
      FROM ludy_kernel.member_profiles(${uniqueIds}::uuid[])`.execute(trx);
  for (const row of rows) {
    const name = row.display_name ? sanitizeSingleLine(row.display_name, AUTHOR_NAME_MAX) : '';
    if (name.length > 0) map.set(row.user_id, name);
  }
  return map;
}

function resolveAuthorDisplayName(
  message: MessengerMessageView,
  displayNames: ReadonlyMap<string, string>,
  language: ProjectMessengerThreadActionsLanguage,
): string {
  if (message.senderKind === 'vy') return 'Vy';
  if (message.senderKind === 'system') return language === 'en' ? 'System' : 'Hệ thống';
  if (message.authorUserId !== null) {
    const name = displayNames.get(message.authorUserId);
    if (name) return name;
  }
  return language === 'en' ? 'Member' : 'Thành viên';
}

export const projectsMessengerThreadActionsSource = defineQuery({
  name: 'projects.messenger.thread_actions_source',
  input: zProjectMessengerThreadActionsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMessengerThreadActionsSource> => {
    userOf(ctx.actor);

    if (!(await isMessengerActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }

    const language: ProjectMessengerThreadActionsLanguage = input.language ?? 'vi';
    const maxMessages = Math.max(
      1,
      Math.min(
        PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_MESSAGES,
        input.maxMessages ?? PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES,
      ),
    );

    // Caller-scoped channel check under channel RLS (outsiders receive uniform 404).
    const channelRes = await ctx.query<MessengerChannelView>('messenger.channel.get', {
      channelId: input.channelId,
    });
    if (channelRes.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }
    const channel = channelRes.value;
    const channelName =
      sanitizeSingleLine(channel.name ?? channel.slug ?? '', CHANNEL_NAME_MAX) || 'Messenger';
    const rootMessageId = input.rootMessageId ?? null;
    const threadPath = buildMessengerThreadPath(channel.id, rootMessageId);

    // Resolve optional project context and ADR-0037 privacy lock under caller RLS.
    let projectId: string | null = null;
    let projectName: string | null = null;
    let isPrivateProject = false;

    if (input.projectId !== undefined) {
      const row = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name', 'visibility'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.projectId)
        .where('is_template', '=', false)
        .executeTakeFirst();
      if (!row) {
        throw new DomainError('PROJECT_NOT_FOUND', 404, 'Không tìm thấy dự án này');
      }
      projectId = row.id;
      projectName = sanitizeSingleLine(row.name, PROJECT_NAME_MAX);
      isPrivateProject = row.visibility === 'private';
    } else if (channel.objectType === 'project' && channel.objectId) {
      const row = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name', 'visibility'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', channel.objectId)
        .where('is_template', '=', false)
        .executeTakeFirst();
      if (row) {
        projectId = row.id;
        projectName = sanitizeSingleLine(row.name, PROJECT_NAME_MAX);
        isPrivateProject = row.visibility === 'private';
      } else {
        // Channel links to a project the caller cannot read (fail-closed ADR-0037 without leaking project existence).
        isPrivateProject = true;
      }
    } else if (channel.objectType === 'task' && channel.objectId) {
      const linked = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_projects.project as p', (join) =>
          join.onRef('p.id', '=', 'pt.project_id').onRef('p.org_id', '=', 'pt.org_id'),
        )
        .select(['p.id', 'p.name', 'p.visibility'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.task_id', '=', channel.objectId)
        .where('p.is_template', '=', false)
        .executeTakeFirst();
      if (linked) {
        projectId = linked.id;
        projectName = sanitizeSingleLine(linked.name, PROJECT_NAME_MAX);
        isPrivateProject = linked.visibility === 'private';
      } else {
        isPrivateProject = true;
      }
    }

    const isPrivateChannel = channel.kind !== 'public';
    const allowedVisibilities: ProjectMessengerThreadActionsVisibility[] =
      isPrivateChannel || isPrivateProject ? ['private'] : ['private', 'org'];
    const defaultVisibility: ProjectMessengerThreadActionsVisibility = 'private';

    // Sequential checks on the single query transaction (never Promise.all on one pg client).
    const vyAccess = await checkProjectsVyAccess(ctx, { requireNotes: false });
    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);

    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    // Gate BEFORE reading any message bodies when caller cannot use Vy (viewer, !ctx_vy_use, inactive member_vy).
    if (!aiAllowed) {
      return {
        channelId: channel.id,
        channelName,
        channelKind: channel.kind,
        rootMessageId,
        threadPath,
        projectId,
        projectName,
        language,
        asOfDate: aiMeta.todayVn,
        aiAllowed: false,
        aiStopped,
        aiBudgetSpent,
        allowedVisibilities,
        defaultVisibility,
        messageCount: 0,
        truncatedMessagesCount: 0,
        messages: [],
      };
    }

    let captured: MessengerMessageView[] = [];
    let truncatedMessagesCount = 0;

    if (rootMessageId !== null) {
      const rootRes = await ctx.query<MessengerMessageView>('messenger.message.get', {
        channelId: channel.id,
        messageId: rootMessageId,
      });
      if (rootRes.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
      }
      const repliesRes = await ctx.query<MessengerMessageListResult>('messenger.message.list', {
        channelId: channel.id,
        parentMessageId: rootMessageId,
        limit: MESSENGER_FETCH_LIMIT,
      });
      if (repliesRes.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
      }

      const rootMessage = rootRes.value;
      // message.list returns newest-first (ORDER BY id DESC); skip soft-deleted messages and order chronologically.
      const liveRepliesNewestFirst = repliesRes.value.items.filter((m) => m.deletedAt === null);
      if (rootMessage.deletedAt === null) {
        const replyBudget = Math.max(0, maxMessages - 1);
        const selectedReplies = liveRepliesNewestFirst.slice(0, replyBudget).reverse();
        captured = [rootMessage, ...selectedReplies];
        truncatedMessagesCount = Math.max(0, liveRepliesNewestFirst.length - selectedReplies.length);
      } else {
        const selectedReplies = liveRepliesNewestFirst.slice(0, maxMessages).reverse();
        captured = selectedReplies;
        truncatedMessagesCount = Math.max(0, liveRepliesNewestFirst.length - selectedReplies.length);
      }
    } else {
      const listRes = await ctx.query<MessengerMessageListResult>('messenger.message.list', {
        channelId: channel.id,
        limit: MESSENGER_FETCH_LIMIT,
      });
      if (listRes.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
      }
      const liveNewestFirst = listRes.value.items.filter((m) => m.deletedAt === null);
      captured = liveNewestFirst.slice(0, maxMessages).reverse();
      truncatedMessagesCount = Math.max(0, liveNewestFirst.length - captured.length);
    }

    const authorIds = captured
      .map((m) => m.authorUserId)
      .filter((id): id is string => id !== null);
    const displayNames = await loadDisplayNamesOnly(ctx.trx, authorIds);

    const messages: ProjectMessengerThreadActionsSourceMessage[] = captured.map((m) => ({
      id: m.id,
      authorName: resolveAuthorDisplayName(m, displayNames, language),
      senderKind: m.senderKind,
      createdAt: m.createdAt,
      body: sanitizeBoundedText(m.body, PROJECTS_MESSENGER_THREAD_ACTIONS_MESSAGE_BODY_MAX),
      tainted: true,
    }));

    return {
      channelId: channel.id,
      channelName,
      channelKind: channel.kind,
      rootMessageId,
      threadPath,
      projectId,
      projectName,
      language,
      asOfDate: aiMeta.todayVn,
      aiAllowed: true,
      aiStopped,
      aiBudgetSpent,
      allowedVisibilities,
      defaultVisibility,
      messageCount: messages.length,
      truncatedMessagesCount,
      messages,
    };
  },
});

export const projectMessengerThreadActionsQueries = [projectsMessengerThreadActionsSource];
