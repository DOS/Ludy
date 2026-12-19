// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 1 (#10400): Save a Ludy Messenger thread or recent channel window into a tainted Note.
// Strictly one-write-path: Notes writes stay inside modules/notes; Messenger reads go through caller-scoped
// ctx.query('messenger....') with no direct Messenger table queries or Messenger module imports.
// Enforces ADR-0037 fail-closed privacy for private/DM channels, private linked projects, display_name-only
// participant attribution (never email), and private audit redaction.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  auditValue,
  buildMessengerThreadPath,
  zNoteFromMessengerThreadInput,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerMessageView,
  type NoteFromMessengerThreadResult,
  type NoteVisibility,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { insertRecordLink } from './links.ts';
import { notesManifest } from './manifest.ts';
import { resolveNotebookForNote, rethrowNotebookConstraintError } from './notes.ts';
import { resolveWikilinkNoteIds } from './wikilinks.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const NOTE = notesManifest.tables.ludy_notes.note;
const MESSENGER_FETCH_LIMIT = 100;

function userOf(actor: CommandContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới tạo được ghi chú từ Messenger');
  }
  return actor.userId;
}

async function isModuleActive(ctx: CommandContext, moduleId: string): Promise<boolean> {
  if (!ctx.installed(moduleId)) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled(moduleId))) return false;
  return true;
}

async function loadDisplayNamesOnly(
  trx: CommandContext['trx'],
  userIds: Iterable<string>,
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(userIds)];
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;
  // Intentionally select ONLY display_name (never email) so saved thread Markdown never exposes emails.
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`
    SELECT user_id, display_name
      FROM ludy_kernel.member_profiles(${uniqueIds}::uuid[])`.execute(trx);
  for (const row of rows) {
    const trimmed = row.display_name?.trim();
    if (trimmed) map.set(row.user_id, trimmed);
  }
  return map;
}

async function assertProjectLinkPrivacy(
  ctx: CommandContext,
  projectId: string,
  visibility: NoteVisibility,
): Promise<void> {
  if (!(await isModuleActive(ctx, 'projects'))) {
    throw new DomainError('NOTE_LINK_TARGET_NOT_FOUND', 404, 'Không tìm thấy bản ghi để gắn liên kết');
  }
  let projectVisibility: string | undefined;
  try {
    const res = await ctx.query<{ visibility?: string }>('projects.project.get', { id: projectId });
    if (res.status !== 'ok') {
      throw new DomainError('NOTE_LINK_TARGET_NOT_FOUND', 404, 'Không tìm thấy bản ghi để gắn liên kết');
    }
    projectVisibility = res.value.visibility;
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'PROJECT_NOT_FOUND' || error.code === 'FORBIDDEN')) {
      throw new DomainError('NOTE_LINK_TARGET_NOT_FOUND', 404, 'Không tìm thấy bản ghi để gắn liên kết');
    }
    throw error;
  }
  if (visibility === 'org' && projectVisibility === 'private') {
    throw new DomainError(
      'NOTE_PRIVATE_PROJECT_VISIBILITY',
      422,
      'Không thể lưu ghi chú công khai toàn tổ chức gắn với dự án riêng tư',
    );
  }
}

async function assertTaskLinkPrivacy(
  ctx: CommandContext,
  taskId: string,
  visibility: NoteVisibility,
  explicitProjectId: string | undefined,
): Promise<void> {
  const task = await ctx.trx
    .selectFrom('ludy_kernel.task')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', taskId)
    .executeTakeFirst();
  if (!task) {
    throw new DomainError('NOTE_LINK_TARGET_NOT_FOUND', 404, 'Không tìm thấy bản ghi để gắn liên kết');
  }
  // Fail closed whenever linking a task to an org-visible note if that task belongs to a private project
  // visible to the caller, even when a separate public projectId was also supplied.
  if (visibility === 'org' && (await isModuleActive(ctx, 'projects'))) {
    const mapped = await ctx.query<Array<{ taskId: string; project: { id: string } }>>('projects.task_projects', {
      taskIds: [taskId],
    });
    if (mapped.status === 'ok') {
      const normalizedExplicit = explicitProjectId?.toLowerCase();
      for (const entry of mapped.value) {
        const parentProjectId = entry.project.id;
        if (parentProjectId && parentProjectId.toLowerCase() !== normalizedExplicit) {
          await assertProjectLinkPrivacy(ctx, parentProjectId, visibility);
        }
      }
    }
  }
}

function buildThreadNoteTitle(overrideTitle: string | undefined, channel: MessengerChannelView): string {
  if (overrideTitle !== undefined) {
    const trimmed = overrideTitle.trim();
    if (trimmed.length > 0) return trimmed.slice(0, NOTE_TITLE_MAX);
  }
  const channelLabel = channel.name?.trim() || channel.slug?.trim() || 'Messenger';
  return `Ghi chú từ Messenger: ${channelLabel}`.slice(0, NOTE_TITLE_MAX);
}

function resolveParticipantLabel(
  message: MessengerMessageView,
  displayNames: ReadonlyMap<string, string>,
): string {
  if (message.senderKind === 'vy') return 'Vy';
  if (message.senderKind === 'system') return 'Hệ thống';
  if (message.authorUserId !== null) {
    const name = displayNames.get(message.authorUserId);
    if (name) return name;
  }
  return 'Thành viên';
}

function buildThreadNoteMarkdown(params: {
  title: string;
  channel: MessengerChannelView;
  threadPath: string;
  messages: readonly MessengerMessageView[];
  displayNames: ReadonlyMap<string, string>;
}): string {
  const channelLabel = params.channel.name?.trim() || params.channel.slug?.trim() || 'Hội thoại';
  const headerLines = [
    `# ${params.title}`,
    '',
    `- Kênh Messenger: ${channelLabel}`,
    `- Liên kết chuỗi: ${params.threadPath}`,
    `- Số tin nhắn đã lưu: ${params.messages.length}`,
    '',
    '---',
  ];
  const sections: string[] = [headerLines.join('\n')];
  for (const msg of params.messages) {
    const author = resolveParticipantLabel(msg, params.displayNames);
    const body = msg.body.trim();
    sections.push(`### ${author} (${msg.createdAt})\n\n${body}`);
  }
  const full = sections.join('\n\n');
  if (full.length <= NOTE_BODY_MAX) return full;
  const suffix = '\n\n[Nội dung đã được cắt gọn theo giới hạn ghi chú]';
  return `${full.slice(0, Math.max(0, NOTE_BODY_MAX - suffix.length)).trimEnd()}${suffix}`;
}

export const notesNoteFromMessengerThread = defineCommand({
  name: 'notes.note.from_messenger_thread',
  input: zNoteFromMessengerThreadInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteFromMessengerThreadResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isModuleActive(ctx, 'messenger'))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }

    const channelRes = await ctx.query<MessengerChannelView>('messenger.channel.get', {
      channelId: input.channelId,
    });
    if (channelRes.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }
    const channel = channelRes.value;
    const visibility: NoteVisibility = input.visibility;

    // ADR-0037 fail-closed privacy: only public channels may be saved as org-visible notes.
    if (visibility === 'org' && channel.kind !== 'public') {
      throw new DomainError(
        'MESSENGER_PRIVATE_THREAD_NOTE_VISIBILITY',
        422,
        'Không thể lưu hội thoại riêng tư hoặc tin nhắn trực tiếp thành ghi chú công khai toàn tổ chức',
      );
    }

    if (input.projectId !== undefined) {
      await assertProjectLinkPrivacy(ctx, input.projectId, visibility);
    }
    if (input.taskId !== undefined) {
      await assertTaskLinkPrivacy(ctx, input.taskId, visibility, input.projectId);
    }

    const notebookId = input.notebookId ?? null;
    if (notebookId !== null) {
      await resolveNotebookForNote(ctx, notebookId, userId, visibility);
    }

    const maxMessages = input.maxMessages;
    let captured: MessengerMessageView[] = [];

    if (input.rootMessageId !== undefined) {
      const rootRes = await ctx.query<MessengerMessageView>('messenger.message.get', {
        channelId: channel.id,
        messageId: input.rootMessageId,
      });
      if (rootRes.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
      }
      const repliesRes = await ctx.query<MessengerMessageListResult>('messenger.message.list', {
        channelId: channel.id,
        parentMessageId: input.rootMessageId,
        limit: MESSENGER_FETCH_LIMIT,
      });
      if (repliesRes.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
      }

      const rootMessage = rootRes.value;
      // message.list returns newest-first (ORDER BY id DESC); filter out soft-deleted replies, slice to budget,
      // and reverse to chronological order (oldest -> newest).
      const liveRepliesNewestFirst = repliesRes.value.items.filter((m) => m.deletedAt === null);
      if (rootMessage.deletedAt === null) {
        const replyBudget = Math.max(0, maxMessages - 1);
        const selectedReplies = liveRepliesNewestFirst.slice(0, replyBudget).reverse();
        captured = [rootMessage, ...selectedReplies];
      } else {
        captured = liveRepliesNewestFirst.slice(0, maxMessages).reverse();
      }
    } else {
      const listRes = await ctx.query<MessengerMessageListResult>('messenger.message.list', {
        channelId: channel.id,
        limit: MESSENGER_FETCH_LIMIT,
      });
      if (listRes.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
      }
      captured = listRes.value.items
        .filter((m) => m.deletedAt === null)
        .slice(0, maxMessages)
        .reverse();
    }

    if (captured.length === 0) {
      throw new DomainError('MESSENGER_THREAD_EMPTY', 422, 'Không có tin nhắn hợp lệ nào để lưu thành ghi chú');
    }

    const authorIds = captured
      .map((m) => m.authorUserId)
      .filter((id): id is string => id !== null);
    const displayNames = await loadDisplayNamesOnly(ctx.trx, authorIds);

    const title = buildThreadNoteTitle(input.title, channel);
    const threadPath = buildMessengerThreadPath(channel.id, input.rootMessageId ?? null);
    const body = buildThreadNoteMarkdown({
      title,
      channel,
      threadPath,
      messages: captured,
      displayNames,
    });
    const tags = input.tags ?? [];
    const linkedNoteIds = await resolveWikilinkNoteIds(ctx.trx, ctx.orgId, null, visibility, body);

    let row: { id: string; visibility: NoteVisibility; revision: number };
    try {
      row = await ctx.trx
        .insertInto('ludy_notes.note')
        .values({
          org_id: ctx.orgId,
          author_user_id: userId,
          notebook_id: notebookId,
          visibility,
          editable_by_org: false,
          parent_note_id: null,
          doc_kind: 'note',
          sop_status: null,
          review_due_on: null,
          verified_by: null,
          verified_at: null,
          linked_note_ids: linkedNoteIds,
          title,
          body,
          tags,
          tainted: true,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'visibility', 'revision'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowNotebookConstraintError(err);
    }

    const linkedProjectId = input.projectId ?? null;
    const linkedTaskId = input.taskId ?? null;
    if (linkedProjectId !== null) {
      await insertRecordLink(ctx, { kind: 'note', id: row.id }, userId, 'projects.project', linkedProjectId);
    }
    if (linkedTaskId !== null) {
      await insertRecordLink(ctx, { kind: 'note', id: row.id }, userId, 'kernel.task', linkedTaskId);
    }

    // ADR-0037 audit redaction: title/tags always use auditValue (redacted marker); for private notes, never log
    // channelId, rootMessageId, notebookId, projectId, or taskId in cleartext.
    const isPrivate = row.visibility === 'private';
    ctx.audit({
      noteId: row.id,
      visibility: row.visibility,
      title: auditValue(NOTE, 'title', title),
      tags: auditValue(NOTE, 'tags', tags.length > 0 ? tags : null),
      tainted: true,
      capturedCount: captured.length,
      ...(isPrivate
        ? { source: 'private' as const }
        : {
            channelId: channel.id,
            ...(input.rootMessageId !== undefined ? { rootMessageId: input.rootMessageId } : {}),
          }),
      ...(notebookId !== null ? (isPrivate ? { notebook: 'private' as const } : { notebookId }) : {}),
      ...(linkedProjectId !== null
        ? isPrivate
          ? { linkedProject: 'private' as const }
          : { linkedProjectId }
        : {}),
      ...(linkedTaskId !== null ? (isPrivate ? { linkedTask: 'private' as const } : { linkedTaskId }) : {}),
    });

    return {
      noteId: row.id,
      revision: row.revision,
      visibility: row.visibility,
      capturedCount: captured.length,
      linkedProjectId,
      linkedTaskId,
    };
  },
});

export const notesMessengerBridgeCommands = [notesNoteFromMessengerThread];
