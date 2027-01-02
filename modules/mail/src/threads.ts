// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071):
// Folder, thread, message, search, and preview-source queries + thread state mutations.
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  MAIL_INLINE_PICTURE_TYPES,
  MAIL_PREVIEW_PARTS_MAX,
  zMailAiActionItem,
  zMailAttachmentFinderItem,
  zMailAttachmentGetInput,
  zMailAttachmentListInput,
  zMailAttachmentView,
  zMailFolderListInput,
  zMailFolderView,
  zMailInlineImageReclassifyInput,
  zMailInlineImageReclassifyResult,
  zMailMessagePreviewSourceInput,
  zMailMessagePreviewSourceView,
  zMailMessageView,
  zMailThreadDetailView,
  zMailThreadGetInput,
  zMailThreadListInput,
  zMailThreadListResult,
  zMailThreadMarkReadInput,
  zMailThreadMoveInput,
  zMailThreadSetFlaggedInput,
  zMailThreadSetImportantInput,
  zMailThreadSummaryView,
  type MailAddress,
  type MailAiActionItem,
  type MailAttachmentFinderItem,
  type MailAttachmentView,
  type MailFolderKind,
  type MailFolderView,
  type MailInlineImageReclassifyResult,
  type MailMailboxScope,
  type MailMailboxStatus,
  type MailMemberRole,
  type MailMessagePreviewSourceView,
  type MailMessageView,
  type MailThreadDetailView,
  type MailThreadListResult,
  type MailThreadSummaryView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const MAIL_MAILBOX_WRITEBACK_REQUESTED_EVENT = 'mail.mailbox.writeback_requested';

export const isoOf = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

export function requireHumanMailUser(ctx: Pick<CommandContext | QueryContext, 'actor' | 'role'>): {
  userId: string;
  orgRole: MemberRole;
} {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined || !ctx.role) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới được thao tác Ludy Mail');
  }
  return { userId: ctx.actor.userId, orgRole: ctx.role };
}

export function requireSystemMailActor(ctx: Pick<CommandContext | QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới được thực thi lệnh này');
  }
}

export interface AccessibleMailbox {
  id: string;
  scope: MailMailboxScope;
  owner_user_id: string | null;
  provider: string;
  email_address: string;
  display_name: string;
  status: MailMailboxStatus;
}

export async function requireMailboxAccess(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  mailboxId: string,
  mode: 'read' | 'write',
): Promise<{ mailbox: AccessibleMailbox; userId: string; orgRole: MemberRole }> {
  const { userId, orgRole } = requireHumanMailUser(ctx);

  const mailbox = await ctx.trx
    .selectFrom('ludy_mail.mailbox_account')
    .select(['id', 'scope', 'owner_user_id', 'provider', 'email_address', 'display_name', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', mailboxId)
    .executeTakeFirst();

  if (!mailbox) {
    throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
  }

  if (mode === 'write') {
    if (orgRole === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không thể thay đổi nội dung hộp thư');
    }
    if (mailbox.scope === 'private') {
      if (mailbox.owner_user_id !== userId) {
        throw new DomainError('FORBIDDEN', 403, 'Không có quyền thao tác hộp thư cá nhân này');
      }
    } else {
      const isOrgAdmin = orgRole === 'owner' || orgRole === 'admin';
      const member = await ctx.trx
        .selectFrom('ludy_mail.mailbox_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      const role = member?.role as MailMemberRole | undefined;
      if (!isOrgAdmin && role !== 'manager' && role !== 'sender') {
        throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ có quyền xem trong hộp thư chung này');
      }
    }
  }

  return { mailbox, userId, orgRole };
}

export function parseAddressList(raw: unknown): MailAddress[] {
  if (!Array.isArray(raw)) return [];
  const out: MailAddress[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).email === 'string') {
      const email = String((item as Record<string, unknown>).email).trim();
      if (email.length >= 3 && email.length <= 254) {
        const rawName = (item as Record<string, unknown>).name;
        const name = typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim().slice(0, 200) : null;
        out.push({ email, name });
      }
    } else if (typeof item === 'string' && item.trim().length >= 3 && item.trim().length <= 254) {
      out.push({ email: item.trim(), name: null });
    }
  }
  return out;
}

function parseAiActionItems(raw: unknown): MailAiActionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: MailAiActionItem[] = [];
  for (const item of raw) {
    const parsed = zMailAiActionItem.safeParse(item);
    if (parsed.success) out.push(parsed.data);
    if (out.length >= 5) break;
  }
  return out;
}

export function toThreadSummaryView(row: {
  id: string;
  mailbox_id: string;
  provider_thread_id: string;
  subject: string;
  snippet: string;
  participants: unknown;
  last_message_at: Date | string;
  message_count: number;
  unread_count: number;
  is_flagged: boolean;
  is_important: boolean;
  has_attachments: boolean;
  has_invoice_candidate: boolean;
  private_draft_author_user_id: string | null;
  ai_summary?: string | null;
  ai_category?: string | null;
  ai_action_items?: unknown;
  ai_tainted?: boolean;
  ai_updated_at?: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}, labels: readonly string[]): MailThreadSummaryView {
  return zMailThreadSummaryView.parse({
    id: row.id,
    mailboxId: row.mailbox_id,
    providerThreadId: row.provider_thread_id,
    subject: row.subject,
    snippet: row.snippet,
    participants: parseAddressList(row.participants),
    lastMessageAt: isoOf(row.last_message_at),
    messageCount: row.message_count,
    unreadCount: row.unread_count,
    isFlagged: row.is_flagged,
    isImportant: row.is_important,
    hasAttachments: row.has_attachments,
    hasInvoiceCandidate: row.has_invoice_candidate,
    labels: [...labels],
    privateDraftAuthorUserId: row.private_draft_author_user_id,
    aiSummary: row.ai_summary ?? null,
    aiCategory: row.ai_category ?? null,
    aiActionItems: parseAiActionItems(row.ai_action_items),
    aiTainted: row.ai_tainted === true,
    aiUpdatedAt: row.ai_updated_at ? isoOf(row.ai_updated_at) : null,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

/**
 * The names of the Gmail labels on each thread (#13992). thread.labels holds Gmail's own ids ("INBOX", "Label_12"), so the
 * names come from the custom folders the thread is in: one per label, renamed with it. A folder still named by its id
 * has no known label. Other providers have folders, not labels.
 */
async function threadLabelNames(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  threads: readonly { id: string; mailbox_id: string }[],
): Promise<Map<string, string[]>> {
  const names = new Map<string, string[]>();
  if (threads.length === 0) return names;
  const rows = await ctx.trx
    .selectFrom('ludy_mail.thread_folder as tf')
    .innerJoin('ludy_mail.folder as f', (join) =>
      join
        .onRef('f.org_id', '=', 'tf.org_id')
        .onRef('f.mailbox_id', '=', 'tf.mailbox_id')
        .onRef('f.id', '=', 'tf.folder_id'),
    )
    .innerJoin('ludy_mail.mailbox_account as mb', (join) =>
      join.onRef('mb.org_id', '=', 'tf.org_id').onRef('mb.id', '=', 'tf.mailbox_id'),
    )
    .select(['tf.thread_id', 'f.name'])
    .where('tf.org_id', '=', ctx.orgId)
    .where('tf.mailbox_id', 'in', [...new Set(threads.map((thread) => thread.mailbox_id))])
    .where('tf.thread_id', 'in', threads.map((thread) => thread.id))
    .where('mb.provider', '=', 'gmail')
    .where('f.kind', '=', 'custom')
    .whereRef('f.name', '<>', 'f.provider_folder_id')
    .orderBy('f.sort_order', 'asc')
    .orderBy('f.id', 'asc')
    .execute();
  for (const row of rows) {
    const list = names.get(row.thread_id);
    if (!list) names.set(row.thread_id, [row.name]);
    else if (!list.includes(row.name)) list.push(row.name);
  }
  return names;
}

async function threadSummary(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  row: Parameters<typeof toThreadSummaryView>[0],
): Promise<MailThreadSummaryView> {
  const base = toThreadSummaryView(row, (await threadLabelNames(ctx, [row])).get(row.id) ?? []);
  const [rebuilt] = await rebuildScrubbedDraftMetadata(ctx, [row], [base]);
  return rebuilt ?? base;
}

/**
 * Rebuilds list/detail metadata (subject, snippet, participants, messageCount, hasAttachments) for scrubbed
 * shared-mailbox draft-only threads strictly from RLS-visible drafts so each author sees their own private
 * draft metadata while colleagues see zero leaked text or attachment indicators (#13744, #14074).
 */
async function rebuildScrubbedDraftMetadata(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  pageRows: readonly { id: string; mailbox_id: string; message_count: number; private_draft_author_user_id: string | null }[],
  items: MailThreadSummaryView[],
): Promise<MailThreadSummaryView[]> {
  const scrubbedRows = pageRows.filter((row) => row.message_count === 0 && row.private_draft_author_user_id === null);
  if (scrubbedRows.length === 0) return items;

  const scrubbedIds = scrubbedRows.map((row) => row.id);
  const scrubbedMailboxIds = [...new Set(scrubbedRows.map((row) => row.mailbox_id))];

  const [latestResult, attRows] = await Promise.all([
    sql<{
      thread_id: string;
      subject: string;
      body_prefix: string;
      from_address: string;
      from_name: string | null;
      to_addresses: unknown;
      cc_addresses: unknown;
      draft_count: number;
    }>`
      SELECT DISTINCT ON (m.thread_id)
        m.thread_id,
        m.subject,
        pg_catalog.left(m.body_text, 400) AS body_prefix,
        m.from_address,
        m.from_name,
        m.to_addresses,
        m.cc_addresses,
        pg_catalog.count(*) OVER (PARTITION BY m.thread_id)::int AS draft_count
      FROM ludy_mail.message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.mailbox_id = ANY(${scrubbedMailboxIds}::uuid[])
        AND m.thread_id = ANY(${scrubbedIds}::uuid[])
        AND m.status = 'draft'
      ORDER BY m.thread_id, COALESCE(m.sent_at, m.created_at) DESC, m.id DESC`.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_mail.message_attachment as a')
      .innerJoin('ludy_mail.message as m', (join) =>
        join
          .onRef('m.org_id', '=', 'a.org_id')
          .onRef('m.mailbox_id', '=', 'a.mailbox_id')
          .onRef('m.id', '=', 'a.message_id'),
      )
      .select('m.thread_id')
      .where('m.org_id', '=', ctx.orgId)
      .where('m.mailbox_id', 'in', scrubbedMailboxIds)
      .where('m.thread_id', 'in', scrubbedIds)
      .where('m.status', '=', 'draft')
      .where(listedAsFile)
      .groupBy('m.thread_id')
      .execute(),
  ]);

  if (latestResult.rows.length === 0) return items;

  const latestByThread = new Map(latestResult.rows.map((row) => [row.thread_id, row]));
  const attThreadIds = new Set(attRows.map((row) => row.thread_id));
  const missingSubjectIds = latestResult.rows
    .filter((row) => row.subject === '')
    .map((row) => row.thread_id);

  const fallbackSubjectByThread = new Map<string, string>();
  if (missingSubjectIds.length > 0) {
    const fallbackResult = await sql<{ thread_id: string; subject: string }>`
      SELECT DISTINCT ON (m.thread_id)
        m.thread_id,
        m.subject
      FROM ludy_mail.message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.mailbox_id = ANY(${scrubbedMailboxIds}::uuid[])
        AND m.thread_id = ANY(${missingSubjectIds}::uuid[])
        AND m.status = 'draft'
        AND m.subject <> ''
      ORDER BY m.thread_id, COALESCE(m.sent_at, m.created_at) ASC, m.id ASC`.execute(ctx.trx);
    for (const row of fallbackResult.rows) {
      fallbackSubjectByThread.set(row.thread_id, row.subject);
    }
  }

  return items.map((item) => {
    const latest = latestByThread.get(item.id);
    if (!latest) return item;
    const subject = (latest.subject || fallbackSubjectByThread.get(item.id) || '').slice(0, 1000);
    const participantMap = new Map<string, { email: string; name: string | null }>();
    const fromEmail = latest.from_address.trim().toLowerCase();
    if (fromEmail && participantMap.size < 100) {
      participantMap.set(fromEmail, { email: fromEmail, name: latest.from_name ?? null });
    }
    for (const addr of [...parseAddressList(latest.to_addresses), ...parseAddressList(latest.cc_addresses)]) {
      const key = addr.email.toLowerCase();
      if (!participantMap.has(key) && participantMap.size < 100) {
        participantMap.set(key, { email: key, name: addr.name ?? null });
      }
    }
    return {
      ...item,
      subject,
      snippet: makeSnippet(latest.body_prefix),
      participants: [...participantMap.values()].slice(0, 100),
      messageCount: latest.draft_count,
      hasAttachments: attThreadIds.has(item.id),
    };
  });
}

const INLINE_PICTURE_TYPES: ReadonlySet<string> = new Set(MAIL_INLINE_PICTURE_TYPES);
// The same rule in SQL, for a query that names ludy_mail.message_attachment "a".
const listedAsFile = sql<boolean>`NOT (a.is_inline AND a.content_id IS NOT NULL AND pg_catalog.lower(a.content_type) IN (${sql.join([...MAIL_INLINE_PICTURE_TYPES])}))`;

export function toAttachmentView(row: {
  id: string;
  mailbox_id: string;
  message_id: string;
  filename: string;
  content_type: string;
  size_bytes: string | number;
  sha256: string;
  storage_key: string;
  is_inline: boolean;
  content_id: string | null;
  invoice_candidate: boolean;
  finance_file_id?: string | null;
  created_at: Date | string;
}): MailAttachmentView {
  return zMailAttachmentView.parse({
    id: row.id,
    mailboxId: row.mailbox_id,
    messageId: row.message_id,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    storageKey: row.storage_key,
    isInline: row.is_inline && row.content_id !== null && INLINE_PICTURE_TYPES.has(row.content_type.toLowerCase()),
    contentId: row.content_id,
    invoiceCandidate: row.invoice_candidate,
    financeFileId: row.finance_file_id ?? null,
    createdAt: isoOf(row.created_at),
  });
}

export function toMessageView(
  row: {
    id: string;
    mailbox_id: string;
    thread_id: string;
    folder_id: string;
    provider_message_id: string | null;
    rfc_message_id: string | null;
    in_reply_to: string | null;
    references_ids: string[];
    direction: string;
    status: string;
    draft_author_user_id: string | null;
    draft_visibility: string;
    draft_version: number;
    draft_content_hash: string | null;
    from_address: string;
    from_name: string | null;
    to_addresses: unknown;
    cc_addresses: unknown;
    bcc_addresses: unknown;
    reply_to_addresses: unknown;
    subject: string;
    body_text: string;
    sanitized_html_key: string | null;
    has_remote_images: boolean;
    is_read: boolean;
    send_attempt: number;
    sent_at: Date | string | null;
    tainted: boolean;
    error_code: string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  attachments: MailAttachmentView[],
): MailMessageView {
  return zMailMessageView.parse({
    id: row.id,
    mailboxId: row.mailbox_id,
    threadId: row.thread_id,
    folderId: row.folder_id,
    providerMessageId: row.provider_message_id,
    rfcMessageId: row.rfc_message_id,
    inReplyTo: row.in_reply_to,
    referencesIds: row.references_ids ?? [],
    direction: row.direction,
    status: row.status,
    draftAuthorUserId: row.draft_author_user_id,
    draftVisibility: row.draft_visibility,
    draftVersion: row.draft_version,
    draftContentHash: row.draft_content_hash,
    fromAddress: row.from_address,
    fromName: row.from_name,
    toAddresses: parseAddressList(row.to_addresses),
    ccAddresses: parseAddressList(row.cc_addresses),
    bccAddresses: parseAddressList(row.bcc_addresses),
    replyToAddresses: parseAddressList(row.reply_to_addresses),
    subject: row.subject,
    bodyText: row.body_text,
    hasSanitizedHtml: row.sanitized_html_key !== null,
    hasRemoteImages: row.has_remote_images,
    isRead: row.is_read,
    sendAttempt: row.send_attempt,
    sentAt: row.sent_at ? isoOf(row.sent_at) : null,
    tainted: row.tainted,
    errorCode: row.error_code,
    attachments,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

function makeSnippet(bodyText: string): string {
  const collapsed = bodyText.replace(/\s+/g, ' ').trim();
  return collapsed.slice(0, 600);
}

/**
 * Scrubs a shared-mailbox draft-only thread so it stays reachable in Drafts for any colleague who
 * may hold a hidden author_only draft there, without leaking private text/counts (#13741, #13989).
 * Pass `keepDraftsFolderId` for a full reset (discard or shared -> author_only transition) to also
 * clear flags/labels and drop non-Drafts folder links while keeping all `kind = 'drafts'` folders (#13744).
 */
export async function scrubSharedDraftOnlyThread(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  mailboxId: string,
  threadId: string,
  keepDraftsFolderId?: string,
): Promise<void> {
  if (keepDraftsFolderId) {
    await sql`
      DELETE FROM ludy_mail.thread_folder tf
      WHERE tf.org_id = ${ctx.orgId}::uuid
        AND tf.mailbox_id = ${mailboxId}::uuid
        AND tf.thread_id = ${threadId}::uuid
        AND tf.folder_id <> ${keepDraftsFolderId}::uuid
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_mail.folder f
          WHERE f.org_id = tf.org_id
            AND f.mailbox_id = tf.mailbox_id
            AND f.id = tf.folder_id
            AND f.kind = 'drafts'
        )`.execute(ctx.trx);
  }
  const baseFields = {
    subject: '',
    snippet: '',
    participants: JSON.stringify([]),
    message_count: 0,
    unread_count: 0,
    has_attachments: false,
    has_invoice_candidate: false,
    ai_summary: null,
    ai_action_items: null,
    ai_category: null,
    private_draft_author_user_id: null,
    updated_at: ctx.now,
  };
  await ctx.trx
    .updateTable('ludy_mail.thread')
    .set(
      keepDraftsFolderId
        ? { ...baseFields, is_flagged: false, is_important: false, is_important_cleared_at: null, labels: [] }
        : baseFields,
    )
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('id', '=', threadId)
    .execute();
}

/**
 * Recomputes thread metadata while STRICTLY preserving author_only draft isolation:
 * - If the thread contains any non-private message (non-draft OR shared draft), thread subject,
 *   snippet, participants, counts, and timestamps are computed EXCLUSIVELY from those shared
 *   messages (never from author_only drafts) and private_draft_author_user_id is cleared to NULL.
 * - If the thread contains ONLY author_only draft(s), private_draft_author_user_id is set to the
 *   author's userId so RLS hides the thread row completely from all other mailbox members,
 *   except for non-system callers in a shared mailbox whose thread currently has
 *   private_draft_author_user_id IS NULL, because RLS hides colleagues' private drafts (#13989).
 */
// A PDPL-erased synced row detached from its provider id/UID during sync deletion or folder pruning
// stays in ludy_mail.message only to prevent re-importing unredacted PII if the same email reappears.
// Restrict to status IN ('received', 'sent') so local erased drafts, queued, sending, ambiguous, and
// failed rows (which legitimately lack provider_uid/provider_message_id) remain visible and editable.
export const NOT_DETACHED_TOMBSTONE = sql<boolean>`NOT (pii_erased_at IS NOT NULL AND provider_uid IS NULL AND provider_message_id IS NULL AND status IN ('received', 'sent'))`;
export const NOT_DETACHED_TOMBSTONE_M = sql<boolean>`NOT (m.pii_erased_at IS NOT NULL AND m.provider_uid IS NULL AND m.provider_message_id IS NULL AND m.status IN ('received', 'sent'))`;

export async function recomputeThreadMetadata(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'actor'>,
  mailboxId: string,
  threadId: string,
): Promise<void> {
  // Compute counts in SQL without pulling 200 KB body_text blobs for every message in long threads.
  // Exclude detached PDPL erasure tombstones from live counts while tracking them so the parent thread
  // is scrubbed instead of deleted (ON DELETE CASCADE would otherwise drop the tombstone).
  const counts = await ctx.trx
    .selectFrom('ludy_mail.message')
    .select([
      sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE})::int`.as('total_count'),
      sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE} AND (status <> 'draft' OR draft_visibility = 'shared'))::int`.as(
        'shared_count',
      ),
      sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE} AND status <> 'draft' AND NOT is_read)::int`.as(
        'unread_count',
      ),
      sql<number>`pg_catalog.count(DISTINCT draft_author_user_id) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE} AND status = 'draft' AND draft_visibility = 'author_only')::int`.as(
        'private_author_count',
      ),
      sql<boolean>`COALESCE(pg_catalog.bool_or(${NOT_DETACHED_TOMBSTONE} AND status = 'draft' AND draft_visibility = 'author_only' AND draft_author_user_id IS NULL), false)`.as(
        'has_null_private_author',
      ),
      sql<number>`pg_catalog.count(*) FILTER (WHERE NOT (${NOT_DETACHED_TOMBSTONE}))::int`.as('tombstone_count'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .executeTakeFirst();

  const totalCount = counts?.total_count ?? 0;
  const tombstoneCount = counts?.tombstone_count ?? 0;
  if (totalCount === 0) {
    // A person's count leaves out other members' private drafts, which deleting the thread would delete too (#13741).
    if (ctx.actor.type !== 'system') return;
    // Provider sync deleted the last message (or UIDVALIDITY wiped the folder): remove folder placements so the thread leaves every list.
    await ctx.trx
      .deleteFrom('ludy_mail.thread_folder')
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailboxId)
      .where('thread_id', '=', threadId)
      .execute();
    // Preserve empty threads that carry CRM, task, finance, or messenger links so a moved Outlook message
    // (old folder delta read before new folder delta) keeps its conversation and links intact (#13850),
    // and preserve threads holding a detached PDPL erasure tombstone so ON DELETE CASCADE never drops it.
    const linked =
      tombstoneCount === 0
        ? await ctx.trx
            .selectFrom('ludy_mail.thread_link')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailboxId)
            .where('thread_id', '=', threadId)
            .limit(1)
            .executeTakeFirst()
        : undefined;
    if (linked || tombstoneCount > 0) {
      await ctx.trx
        .updateTable('ludy_mail.thread')
        .set({
          subject: '',
          snippet: '',
          participants: '[]',
          message_count: 0,
          unread_count: 0,
          is_flagged: false,
          has_attachments: false,
          has_invoice_candidate: false,
          ai_summary: null,
          ai_category: null,
          ai_action_items: null,
          ai_tainted: false,
          ai_updated_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailboxId)
        .where('id', '=', threadId)
        .execute();
      return;
    }
    await ctx.trx
      .deleteFrom('ludy_mail.thread')
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailboxId)
      .where('id', '=', threadId)
      .execute();
    return;
  }

  const sharedCount = counts?.shared_count ?? 0;
  const isPrivateDraftOnly = sharedCount === 0;
  const visibleCount = isPrivateDraftOnly ? totalCount : sharedCount;
  const unreadCount = isPrivateDraftOnly ? 0 : (counts?.unread_count ?? 0);

  if (isPrivateDraftOnly && ((counts?.private_author_count ?? 0) > 1 || counts?.has_null_private_author === true)) {
    // Multiple authors hold private drafts here (or an author is missing): never claim the thread for one author,
    // or RLS would hide the other authors' drafts and leak the latest draft's metadata (#13744).
    await scrubSharedDraftOnlyThread(ctx, mailboxId, threadId);
    return;
  }

  if (isPrivateDraftOnly && ctx.actor.type !== 'system') {
    const mailboxRow = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select('scope')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailboxId)
      .executeTakeFirst();
    if (mailboxRow?.scope === 'shared') {
      const threadRow = await ctx.trx
        .selectFrom('ludy_mail.thread')
        .select('private_draft_author_user_id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailboxId)
        .where('id', '=', threadId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      // In a shared mailbox, never move private_draft_author_user_id from NULL to the caller:
      // RLS hides colleagues' private drafts, so claiming the thread would hide them (#13989).
      if (threadRow?.private_draft_author_user_id === null) {
        await scrubSharedDraftOnlyThread(ctx, mailboxId, threadId);
        return;
      }
    }
  }

  // Fetch only the latest visible message (with a bounded 400-char body slice) for snippet & timestamp.
  let latestQuery = ctx.trx
    .selectFrom('ludy_mail.message')
    .select([
      'id',
      'subject',
      'draft_author_user_id',
      'sent_at',
      'created_at',
      sql<string>`pg_catalog.left(body_text, 400)`.as('body_prefix'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .where(NOT_DETACHED_TOMBSTONE);

  if (!isPrivateDraftOnly) {
    latestQuery = latestQuery.where((eb) =>
      eb.or([eb('status', '<>', 'draft'), eb('draft_visibility', '=', 'shared')]),
    );
  }

  const latest = await latestQuery
    .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

  if (!latest) return;

  let subject = latest.subject;
  if (!subject) {
    let firstSubjQuery = ctx.trx
      .selectFrom('ludy_mail.message')
      .select('subject')
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailboxId)
      .where('thread_id', '=', threadId)
      .where('subject', '<>', '')
      .where(NOT_DETACHED_TOMBSTONE);
    if (!isPrivateDraftOnly) {
      firstSubjQuery = firstSubjQuery.where((eb) =>
        eb.or([eb('status', '<>', 'draft'), eb('draft_visibility', '=', 'shared')]),
      );
    }
    const firstSubj = await firstSubjQuery
      .orderBy(sql`COALESCE(sent_at, created_at)`, 'asc')
      .limit(1)
      .executeTakeFirst();
    subject = firstSubj?.subject ?? '';
  }

  // Bounded participant scan (latest 50 visible messages, header columns only, zero body_text).
  let partQuery = ctx.trx
    .selectFrom('ludy_mail.message')
    .select(['from_address', 'from_name', 'to_addresses', 'cc_addresses'])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .where(NOT_DETACHED_TOMBSTONE);
  if (!isPrivateDraftOnly) {
    partQuery = partQuery.where((eb) =>
      eb.or([eb('status', '<>', 'draft'), eb('draft_visibility', '=', 'shared')]),
    );
  }
  const partRows = await partQuery
    .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(50)
    .execute();

  const participantMap = new Map<string, { email: string; name: string | null }>();
  for (let idx = partRows.length - 1; idx >= 0; idx -= 1) {
    const m = partRows[idx]!;
    const fromEmail = m.from_address.trim().toLowerCase();
    if (fromEmail && !participantMap.has(fromEmail) && participantMap.size < 100) {
      participantMap.set(fromEmail, { email: fromEmail, name: m.from_name ?? null });
    }
    for (const addr of [...parseAddressList(m.to_addresses), ...parseAddressList(m.cc_addresses)]) {
      const key = addr.email.toLowerCase();
      if (!participantMap.has(key) && participantMap.size < 100) {
        participantMap.set(key, { email: key, name: addr.name ?? null });
      }
    }
  }

  // Compute attachment stats via SQL join against visible messages (no unbounded IN list).
  let attQuery = ctx.trx
    .selectFrom('ludy_mail.message_attachment as a')
    .innerJoin('ludy_mail.message as m', (join) =>
      join
        .onRef('m.org_id', '=', 'a.org_id')
        .onRef('m.mailbox_id', '=', 'a.mailbox_id')
        .onRef('m.id', '=', 'a.message_id'),
    )
    .select([
      // A picture shown in the email body is not a file to look for (#13671).
      sql<number>`(pg_catalog.count(*) FILTER (WHERE ${listedAsFile}))::int`.as('cnt'),
      sql<boolean>`COALESCE(pg_catalog.bool_or(a.invoice_candidate), false)`.as('has_inv'),
    ])
    .where('m.org_id', '=', ctx.orgId)
    .where('m.mailbox_id', '=', mailboxId)
    .where('m.thread_id', '=', threadId)
    .where(NOT_DETACHED_TOMBSTONE_M);
  if (!isPrivateDraftOnly) {
    attQuery = attQuery.where((eb) =>
      eb.or([eb('m.status', '<>', 'draft'), eb('m.draft_visibility', '=', 'shared')]),
    );
  }
  const attStats = await attQuery.executeTakeFirst();

  const privateAuthorId = isPrivateDraftOnly ? (latest.draft_author_user_id ?? null) : null;
  const lastMessageAt = latest.sent_at ?? latest.created_at;
  const snippet = makeSnippet(latest.body_prefix);
  const participantsJson = JSON.stringify([...participantMap.values()].slice(0, 100));

  await ctx.trx
    .updateTable('ludy_mail.thread')
    .set({
      subject: subject.slice(0, 1000),
      snippet,
      participants: participantsJson,
      last_message_at: lastMessageAt,
      message_count: visibleCount,
      unread_count: unreadCount,
      has_attachments: (attStats?.cnt ?? 0) > 0,
      has_invoice_candidate: attStats?.has_inv === true,
      private_draft_author_user_id: privateAuthorId,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('id', '=', threadId)
    .execute();

  await ctx.trx
    .updateTable('ludy_mail.thread_folder')
    .set({ last_message_at: lastMessageAt })
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .execute();
}

export async function refreshFolderUnreadCounts(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  mailboxId: string,
): Promise<void> {
  // Lock folders in ascending id order using FOR NO KEY UPDATE so concurrent mark_read / move / sync
  // transactions serialize unread_count updates without conflicting with FK KEY SHARE locks (40P01).
  await sql`
    WITH ordered_folders AS MATERIALIZED (
      SELECT f.id
      FROM ludy_mail.folder f
      WHERE f.org_id = ${ctx.orgId}::uuid
        AND f.mailbox_id = ${mailboxId}::uuid
      ORDER BY f.id ASC
      FOR NO KEY UPDATE
    )
    UPDATE ludy_mail.folder f
       SET unread_count = COALESCE(
             (
               SELECT pg_catalog.count(DISTINCT tf.thread_id)::int
               FROM ludy_mail.thread_folder tf
               JOIN ludy_mail.thread t
                 ON t.org_id = tf.org_id
                AND t.mailbox_id = tf.mailbox_id
                AND t.id = tf.thread_id
               WHERE tf.org_id = f.org_id
                 AND tf.mailbox_id = f.mailbox_id
                 AND tf.folder_id = f.id
                 AND t.unread_count > 0
             ),
             0
           ),
           updated_at = ${ctx.now}
      FROM ordered_folders of_lock
     WHERE f.org_id = ${ctx.orgId}::uuid
       AND f.mailbox_id = ${mailboxId}::uuid
       AND f.id = of_lock.id`.execute(ctx.trx);
}

// ============================================================================
// Queries
// ============================================================================

// The letters ludy_kernel.search_fold keeps: a to z and the Vietnamese ones. It turns any other letter into a space.
const FOLDED_LETTERS = 'a-zàáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ';
const OTHER_LETTER = new RegExp(`[^\\P{L}${FOLDED_LETTERS}]`, 'u');
const FOLDED_WORD = new RegExp(`[0-9${FOLDED_LETTERS}]+`, 'gu');
// ludy_kernel.search_query reads the first 8 words only.
const SEARCH_QUERY_WORDS = 8;

/**
 * The words of a search that can be matched without accents (#13745). None when it holds a letter folding would drop
 * (Chinese, "ü"...): such a search keeps to the words as typed instead of matching on what is left of them.
 */
function foldableWords(search: string): string[] {
  const text = search.normalize('NFC').toLowerCase();
  return OTHER_LETTER.test(text) ? [] : (text.match(FOLDED_WORD) ?? []);
}

/** What the person typed, as a tsquery for search_tsv: every word as typed, or every word without accents and by its start. */
function mailSearchQuery(search: string): RawBuilder<unknown> {
  const asTyped = sql`pg_catalog.plainto_tsquery('pg_catalog.simple', ${search.normalize('NFC')})`;
  // A repeated word, or one that starts another ("a" in "a an"), adds nothing but cost.
  const words = foldableWords(search).filter(
    (word, i, all) => !all.some((other, j) => other.startsWith(word) && (other !== word || j < i)),
  );
  if (words.length === 0) return asTyped;
  const parts: RawBuilder<unknown>[] = [];
  for (let i = 0; i < words.length; i += SEARCH_QUERY_WORDS) {
    parts.push(sql`ludy_kernel.search_query(${words.slice(i, i + SEARCH_QUERY_WORDS).join(' ')})`);
  }
  return sql`(${asTyped} || (${sql.join(parts, sql` && `)}))`;
}

/**
 * For a query that names ludy_mail.thread_folder "tf" and ludy_mail.folder "f": Drafts counts only when the caller can
 * read a message kept there (a draft, or an email not sent yet). In a shared mailbox the placement can stand for another
 * member's private draft (#13741).
 */
const placementVisible = sql<boolean>`(
  f.kind <> 'drafts'
  OR EXISTS (
    SELECT 1 FROM ludy_mail.message m
    WHERE m.org_id = tf.org_id
      AND m.mailbox_id = tf.mailbox_id
      AND m.thread_id = tf.thread_id
      AND m.folder_id = tf.folder_id
  )
)`;

/**
 * For a query that names ludy_mail.message "m": this email alone was put in Spam or Trash while its conversation stays
 * elsewhere. mail.thread.move changes the placement only, not m.folder_id, so a restored email needs the placement too.
 */
const emailInSpamOrTrash = sql<boolean>`EXISTS (
  SELECT 1
  FROM ludy_mail.thread_folder own
  JOIN ludy_mail.folder own_folder
    ON own_folder.org_id = own.org_id
   AND own_folder.mailbox_id = own.mailbox_id
   AND own_folder.id = own.folder_id
  WHERE own.org_id = m.org_id
    AND own.mailbox_id = m.mailbox_id
    AND own.thread_id = m.thread_id
    AND own.folder_id = m.folder_id
    AND own_folder.kind IN ('spam', 'trash')
)`;

export const mailFolderList = defineQuery({
  name: 'mail.folder.list',
  input: zMailFolderListInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailFolderView[]> => {
    await requireMailboxAccess(ctx, input.mailboxId, 'read');
    const rows = await ctx.trx
      .selectFrom('ludy_mail.folder')
      .select([
        'id',
        'mailbox_id',
        'kind',
        'name',
        'provider_folder_id',
        'unread_count',
        'sort_order',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return rows.map((row) =>
      zMailFolderView.parse({
        id: row.id,
        mailboxId: row.mailbox_id,
        kind: row.kind,
        name: row.name,
        providerFolderId: row.provider_folder_id,
        unreadCount: row.unread_count,
        sortOrder: row.sort_order,
        createdAt: isoOf(row.created_at),
        updatedAt: isoOf(row.updated_at),
      }),
    );
  },
});

export const mailThreadList = defineQuery({
  name: 'mail.thread.list',
  input: zMailThreadListInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailThreadListResult> => {
    requireHumanMailUser(ctx);
    if (input.mailboxId) {
      await requireMailboxAccess(ctx, input.mailboxId, 'read');
    }

    let q = ctx.trx
      .selectFrom('ludy_mail.thread as t')
      .selectAll('t')
      .where('t.org_id', '=', ctx.orgId);

    if (input.mailboxId) {
      q = q.where('t.mailbox_id', '=', input.mailboxId);
    }

    if (input.folderId) {
      q = q.where(sql<boolean>`EXISTS (
        SELECT 1
        FROM ludy_mail.thread_folder tf
        JOIN ludy_mail.folder f
          ON f.org_id = tf.org_id
         AND f.mailbox_id = tf.mailbox_id
         AND f.id = tf.folder_id
        WHERE tf.org_id = t.org_id
          AND tf.mailbox_id = t.mailbox_id
          AND tf.thread_id = t.id
          AND tf.folder_id = ${input.folderId}::uuid
          AND ${placementVisible}
      )`);
    } else if (input.folder) {
      if (input.folder === 'starred') {
        q = q.where('t.is_flagged', '=', true).where(sql<boolean>`(
          t.message_count > 0
          OR EXISTS (
            SELECT 1 FROM ludy_mail.message m
            WHERE m.org_id = t.org_id
              AND m.mailbox_id = t.mailbox_id
              AND m.thread_id = t.id
              AND ${NOT_DETACHED_TOMBSTONE_M}
          )
        )`);
      } else if (input.folder === 'drafts') {
        // Show only threads containing at least one RLS-visible draft message.
        q = q.where(sql<boolean>`EXISTS (
          SELECT 1 FROM ludy_mail.message m
          WHERE m.org_id = t.org_id
            AND m.mailbox_id = t.mailbox_id
            AND m.thread_id = t.id
            AND m.status = 'draft'
        )`);
      } else if (input.folder === 'all_mail') {
        // One deleted email must not hide a conversation still kept in another folder. Sent and Drafts do not count as
        // such a folder: moving a conversation to Spam or Trash leaves those placements in place (#13965).
        q = q.where(sql<boolean>`EXISTS (
          SELECT 1
          FROM ludy_mail.thread_folder tf
          JOIN ludy_mail.folder f
            ON f.org_id = tf.org_id
           AND f.mailbox_id = tf.mailbox_id
           AND f.id = tf.folder_id
          WHERE tf.org_id = t.org_id
            AND tf.mailbox_id = t.mailbox_id
            AND tf.thread_id = t.id
            AND f.kind NOT IN ('spam', 'trash')
            AND ${placementVisible}
            AND (
              f.kind NOT IN ('sent', 'drafts')
              OR NOT EXISTS (
                SELECT 1
                FROM ludy_mail.thread_folder gone
                JOIN ludy_mail.folder gone_folder
                  ON gone_folder.org_id = gone.org_id
                 AND gone_folder.mailbox_id = gone.mailbox_id
                 AND gone_folder.id = gone.folder_id
                WHERE gone.org_id = t.org_id
                  AND gone.mailbox_id = t.mailbox_id
                  AND gone.thread_id = t.id
                  AND gone_folder.kind IN ('spam', 'trash')
              )
            )
        )`);
      } else {
        const folderKind: MailFolderKind = input.folder;
        q = q.where(sql<boolean>`EXISTS (
          SELECT 1
          FROM ludy_mail.thread_folder tf
          JOIN ludy_mail.folder f
            ON f.org_id = tf.org_id
           AND f.mailbox_id = tf.mailbox_id
           AND f.id = tf.folder_id
          WHERE tf.org_id = t.org_id
            AND tf.mailbox_id = t.mailbox_id
            AND tf.thread_id = t.id
            AND f.kind = ${folderKind}
        )`);
      }
    } else {
      // Never show empty preserved linked threads (or draft-only shells invisible to the caller) in unfiltered lists (#13850).
      q = q.where(sql<boolean>`(
        t.message_count > 0
        OR EXISTS (
          SELECT 1 FROM ludy_mail.message m
          WHERE m.org_id = t.org_id
            AND m.mailbox_id = t.mailbox_id
            AND m.thread_id = t.id
            AND ${NOT_DETACHED_TOMBSTONE_M}
        )
      )`);
    }

    if (input.unreadOnly) {
      q = q.where('t.unread_count', '>', 0);
    }
    if (input.flaggedOnly) {
      q = q.where('t.is_flagged', '=', true);
    }
    if (input.importantOnly) {
      q = q.where('t.is_important', '=', true);
    }
    if (input.flaggedOnly || input.importantOnly) {
      // Never a blank row for a thread that holds only drafts the caller cannot see (#13989).
      q = q.where(sql<boolean>`(
        t.message_count > 0
        OR EXISTS (
          SELECT 1 FROM ludy_mail.message m
          WHERE m.org_id = t.org_id
            AND m.mailbox_id = t.mailbox_id
            AND m.thread_id = t.id
            AND ${NOT_DETACHED_TOMBSTONE_M}
        )
      )`);
    }
    if (input.attachmentsOnly) {
      q = q.where((eb) =>
        eb.or([
          eb('t.has_attachments', '=', true),
          sql<boolean>`(
            t.message_count = 0
            AND t.private_draft_author_user_id IS NULL
            AND EXISTS (
              SELECT 1
              FROM ludy_mail.message_attachment a
              JOIN ludy_mail.message m
                ON m.org_id = a.org_id
               AND m.mailbox_id = a.mailbox_id
               AND m.id = a.message_id
              WHERE m.org_id = t.org_id
                AND m.mailbox_id = t.mailbox_id
                AND m.thread_id = t.id
                AND m.status = 'draft'
                AND ${listedAsFile}
            )
          )`,
        ]),
      );
    }

    const isAllMail = !input.folderId && input.folder === 'all_mail';

    const sender = input.sender?.trim();
    if (sender && sender.length > 0) {
      // Sender filtering runs strictly through RLS-protected ludy_mail.message on from_address/from_name
      // so To/Cc/subject/body matches and other users' author_only drafts are never returned (#13864).
      // In whole-mailbox search, an individual email moved to Spam or Trash at the provider must not match (#13972).
      const escapedSender = sender.replace(/[%_\\]/g, '\\$&');
      const senderPattern = `%${escapedSender}%`;
      const looksLikeAddressOrDomain = !/\s/.test(sender) && /[@.]/.test(sender);
      const foldedSenderWords = looksLikeAddressOrDomain
        ? []
        : foldableWords(sender).slice(0, SEARCH_QUERY_WORDS);
      q = q.where(sql<boolean>`EXISTS (
        SELECT 1 FROM ludy_mail.message m
        WHERE m.org_id = t.org_id
          AND m.mailbox_id = t.mailbox_id
          AND m.thread_id = t.id
          AND ${NOT_DETACHED_TOMBSTONE_M}
          ${isAllMail ? sql`AND NOT ${emailInSpamOrTrash}` : sql``}
          AND (
            m.from_address ILIKE ${senderPattern} ESCAPE '\\'
            OR m.from_name ILIKE ${senderPattern} ESCAPE '\\'
            ${
              foldedSenderWords.length > 0
                ? sql`OR (${sql.join(
                    foldedSenderWords.map(
                      (word) =>
                        sql`pg_catalog.strpos(ludy_kernel.search_fold(m.from_address || ' ' || COALESCE(m.from_name, '')), ludy_kernel.search_fold(${word})) > 0`,
                    ),
                    sql` AND `,
                  )})`
                : sql``
            }
          )
      )`);
    }

    const search = input.search?.trim();
    if (search && search.length > 0) {
      // Search runs through RLS-protected ludy_mail.message so other users' author_only drafts are never matched.
      // In whole-mailbox search, an individual email moved to Spam or Trash at the provider must not match (#13972).
      q = q.where(sql<boolean>`EXISTS (
        SELECT 1 FROM ludy_mail.message m
        WHERE m.org_id = t.org_id
          AND m.mailbox_id = t.mailbox_id
          AND m.thread_id = t.id
          AND ${NOT_DETACHED_TOMBSTONE_M}
          AND m.search_tsv @@ ${mailSearchQuery(search)}
          ${isAllMail ? sql`AND NOT ${emailInSpamOrTrash}` : sql``}
      )`);
    }

    if (input.cursor) {
      q = q.where(
        sql<boolean>`(t.last_message_at, t.id) < (${new Date(input.cursor.lastMessageAt)}::timestamptz, ${input.cursor.id}::uuid)`,
      );
    }

    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const rows = await q
      .orderBy('t.last_message_at', 'desc')
      .orderBy('t.id', 'desc')
      .limit(limit + 1)
      .execute();

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const labelNames = await threadLabelNames(ctx, pageRows);
    let items = pageRows.map((row) => toThreadSummaryView(row, labelNames.get(row.id) ?? []));
    items = await rebuildScrubbedDraftMetadata(ctx, pageRows, items);
    if (input.folder === 'all_mail' && !input.folderId && items.length > 0) {
      const placements = await ctx.trx
        .selectFrom('ludy_mail.thread_folder as tf')
        .innerJoin('ludy_mail.folder as f', (join) =>
          join
            .onRef('f.org_id', '=', 'tf.org_id')
            .onRef('f.mailbox_id', '=', 'tf.mailbox_id')
            .onRef('f.id', '=', 'tf.folder_id'),
        )
        .select(['tf.thread_id', 'tf.folder_id'])
        .where('tf.org_id', '=', ctx.orgId)
        .where('tf.mailbox_id', 'in', [...new Set(items.map((item) => item.mailboxId))])
        .where('tf.thread_id', 'in', items.map((item) => item.id))
        .where(placementVisible)
        .orderBy('f.sort_order', 'asc')
        .orderBy('f.id', 'asc')
        .execute();
      const folderIdsByThread = new Map<string, string[]>();
      for (const row of placements) {
        const ids = folderIdsByThread.get(row.thread_id);
        if (ids) ids.push(row.folder_id);
        else folderIdsByThread.set(row.thread_id, [row.folder_id]);
      }
      items = items.map((item) => ({ ...item, folderIds: folderIdsByThread.get(item.id) ?? [] }));
    }
    const last = items[items.length - 1];
    return zMailThreadListResult.parse({
      items,
      nextCursor: hasMore && last ? { lastMessageAt: last.lastMessageAt, id: last.id } : null,
    });
  },
});

export const mailThreadGet = defineQuery({
  name: 'mail.thread.get',
  input: zMailThreadGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailThreadDetailView> => {
    requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    const messages = await ctx.trx
      .selectFrom('ludy_mail.message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('thread_id', '=', thread.id)
      .where(NOT_DETACHED_TOMBSTONE)
      .orderBy(sql`COALESCE(sent_at, created_at)`, 'asc')
      .orderBy('id', 'asc')
      .execute();

    const messageIds = messages.map((m) => m.id);
    const attachmentsByMessage = new Map<string, MailAttachmentView[]>();
    if (messageIds.length > 0) {
      const attRows = await ctx.trx
        .selectFrom('ludy_mail.message_attachment')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', thread.mailbox_id)
        .where('message_id', 'in', messageIds)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      for (const att of attRows) {
        const list = attachmentsByMessage.get(att.message_id) ?? [];
        list.push(toAttachmentView(att));
        attachmentsByMessage.set(att.message_id, list);
      }
    }

    const folderRows = await ctx.trx
      .selectFrom('ludy_mail.thread_folder')
      .select(['folder_id'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('thread_id', '=', thread.id)
      .execute();

    return zMailThreadDetailView.parse({
      thread: await threadSummary(ctx, thread),
      messages: messages.map((m) => toMessageView(m, attachmentsByMessage.get(m.id) ?? [])),
      folderIds: folderRows.map((r) => r.folder_id),
    });
  },
});

export const mailMessagePreviewSource = defineQuery({
  name: 'mail.message.preview_source',
  input: zMailMessagePreviewSourceInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailMessagePreviewSourceView> => {
    requireHumanMailUser(ctx);

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['id', 'mailbox_id', 'sanitized_html_key', 'body_text', 'has_remote_images'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where(NOT_DETACHED_TOMBSTONE)
      .executeTakeFirst();

    if (!msg) {
      throw new DomainError('MAIL_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy nội dung email');
    }

    // Parts the HTML may name by Content-ID (#13671). Same message only; the preview checks type, size and hash.
    const parts = msg.sanitized_html_key
      ? await ctx.trx
          .selectFrom('ludy_mail.message_attachment')
          .select(['content_id', 'content_type', 'size_bytes', 'sha256', 'storage_key'])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', msg.mailbox_id)
          .where('message_id', '=', msg.id)
          .where('content_id', 'is not', null)
          .orderBy('is_inline', 'desc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .limit(MAIL_PREVIEW_PARTS_MAX)
          .execute()
      : [];

    return zMailMessagePreviewSourceView.parse({
      messageId: msg.id,
      mailboxId: msg.mailbox_id,
      sanitizedHtmlKey: msg.sanitized_html_key,
      bodyText: msg.body_text,
      hasRemoteImages: msg.has_remote_images,
      parts: parts.map((part) => ({
        contentId: part.content_id,
        contentType: part.content_type,
        sizeBytes: Number(part.size_bytes),
        sha256: part.sha256,
        storageKey: part.storage_key,
      })),
    });
  },
});

// ============================================================================
// Commands (Thread mutations)
// ============================================================================

async function queueThreadWriteback(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'emit'>,
  mailbox: Pick<AccessibleMailbox, 'id' | 'provider' | 'status'>,
  threadId: string,
  patch: {
    moveFolderId?: string;
    targetProviderFolderId?: string;
    removeLabels?: readonly string[];
    read?: boolean;
    flagged?: boolean;
  },
): Promise<void> {
  if (mailbox.provider === 'hosted_jmap') return;
  if (mailbox.status !== 'active' && mailbox.status !== 'needs_reauth') return;
  const setMove = patch.moveFolderId !== undefined;
  const setRead = patch.read !== undefined;
  const setFlag = patch.flagged !== undefined;
  if (!setMove && !setRead && !setFlag) return;

  let mergedRemoveLabels: string[] = [];
  if (setMove) {
    const prev = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['pending_move_folder_id', 'pending_move_remove_labels'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('id', '=', threadId)
      .executeTakeFirst();
    const keepOld = prev?.pending_move_folder_id != null ? (prev.pending_move_remove_labels ?? []) : [];
    const targetPfid = patch.targetProviderFolderId ?? null;
    mergedRemoveLabels = [
      ...new Set(
        [...keepOld, ...(patch.removeLabels ?? [])].filter(
          (l) => l.length > 0 && l.length <= 256 && l !== targetPfid,
        ),
      ),
    ].slice(0, 50);
  }

  await sql`
    UPDATE ludy_mail.thread
    SET writeback_gen = writeback_gen + 1,
        pending_move_folder_id = CASE WHEN ${setMove} THEN ${patch.moveFolderId ?? null}::uuid ELSE pending_move_folder_id END,
        pending_move_gen = CASE WHEN ${setMove} THEN writeback_gen + 1 ELSE pending_move_gen END,
        pending_move_at = CASE WHEN ${setMove} THEN ${ctx.now}::timestamptz ELSE pending_move_at END,
        pending_move_remove_labels = CASE WHEN ${setMove} THEN ${mergedRemoveLabels}::text[] ELSE pending_move_remove_labels END,
        pending_read = CASE WHEN ${setRead} THEN ${patch.read ?? null}::boolean ELSE pending_read END,
        pending_read_gen = CASE WHEN ${setRead} THEN writeback_gen + 1 ELSE pending_read_gen END,
        pending_read_at = CASE WHEN ${setRead} THEN ${ctx.now}::timestamptz ELSE pending_read_at END,
        pending_flag = CASE WHEN ${setFlag} THEN ${patch.flagged ?? null}::boolean ELSE pending_flag END,
        pending_flag_gen = CASE WHEN ${setFlag} THEN writeback_gen + 1 ELSE pending_flag_gen END,
        writeback_cursor_at = NULL,
        writeback_cursor_id = NULL,
        writeback_attempts = 0,
        writeback_next_attempt_at = NULL,
        writeback_last_error = NULL,
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND mailbox_id = ${mailbox.id}::uuid
      AND id = ${threadId}::uuid`.execute(ctx.trx);

  if (mailbox.status === 'active') {
    await ctx.emit(MAIL_MAILBOX_WRITEBACK_REQUESTED_EVENT, {
      mailboxId: mailbox.id,
    });
  }
}

export const mailThreadMarkRead = defineCommand({
  name: 'mail.thread.mark_read',
  input: zMailThreadMarkReadInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailThreadSummaryView> => {
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    await ctx.trx
      .updateTable('ludy_mail.message')
      .set({ is_read: input.read, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('thread_id', '=', thread.id)
      .where('status', '<>', 'draft')
      .execute();

    await recomputeThreadMetadata(ctx, thread.mailbox_id, thread.id);
    await refreshFolderUnreadCounts(ctx, thread.mailbox_id);
    await queueThreadWriteback(ctx, mailbox, thread.id, { read: input.read });

    const updated = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .executeTakeFirstOrThrow();

    ctx.audit({ threadId: thread.id, mailboxId: thread.mailbox_id, read: input.read });
    return threadSummary(ctx, updated);
  },
});

export const mailThreadSetFlagged = defineCommand({
  name: 'mail.thread.set_flagged',
  input: zMailThreadSetFlaggedInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailThreadSummaryView> => {
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    await ctx.trx
      .updateTable('ludy_mail.thread')
      .set({ is_flagged: input.flagged, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .execute();

    await queueThreadWriteback(ctx, mailbox, thread.id, { flagged: input.flagged });

    const updated = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .executeTakeFirstOrThrow();

    ctx.audit({ threadId: thread.id, mailboxId: thread.mailbox_id, flagged: input.flagged });
    return threadSummary(ctx, updated);
  },
});

// A person's own mark (#14024). Vy's triage and a new email Gmail marks important set the same field.
export const mailThreadSetImportant = defineCommand({
  name: 'mail.thread.set_important',
  input: zMailThreadSetImportantInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailThreadSummaryView> => {
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    const updated = await ctx.trx
      .updateTable('ludy_mail.thread')
      .set({
        is_important: input.important,
        is_important_cleared_at: input.important ? null : ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ threadId: thread.id, mailboxId: thread.mailbox_id, important: input.important });
    return threadSummary(ctx, updated);
  },
});

export const mailThreadMove = defineCommand({
  name: 'mail.thread.move',
  input: zMailThreadMoveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailThreadSummaryView> => {
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    let targetFolder = input.targetFolderId
      ? await ctx.trx
          .selectFrom('ludy_mail.folder')
          .select(['id', 'kind', 'provider_folder_id'])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', thread.mailbox_id)
          .where('id', '=', input.targetFolderId)
          .executeTakeFirst()
      : await ctx.trx
          .selectFrom('ludy_mail.folder')
          .select(['id', 'kind', 'provider_folder_id'])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', thread.mailbox_id)
          .where('kind', '=', input.targetFolderKind!)
          .orderBy('sort_order', 'asc')
          .executeTakeFirst();

    if (!targetFolder && input.targetFolderKind) {
      const defaults: Record<string, { providerFolderId: string; name: string; sortOrder: number }> = {
        inbox: { providerFolderId: 'INBOX', name: 'Inbox', sortOrder: 10 },
        archive: { providerFolderId: 'ARCHIVE', name: 'Archive', sortOrder: 40 },
        spam: { providerFolderId: 'SPAM', name: 'Spam', sortOrder: 50 },
        trash: { providerFolderId: 'TRASH', name: 'Trash', sortOrder: 60 },
      };
      const meta = defaults[input.targetFolderKind]!;
      targetFolder = await ctx.trx
        .insertInto('ludy_mail.folder')
        .values({
          org_id: ctx.orgId,
          mailbox_id: thread.mailbox_id,
          kind: input.targetFolderKind,
          name: meta.name,
          provider_folder_id: meta.providerFolderId,
          sort_order: meta.sortOrder,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'kind', 'provider_folder_id'])
        .executeTakeFirstOrThrow();
    }

    if (!targetFolder) {
      throw new DomainError('MAIL_FOLDER_NOT_FOUND', 404, 'Không tìm thấy thư mục đích');
    }

    // Remove previous primary placement (inbox/archive/trash/spam/custom), keeping sent/drafts intact.
    const removedCustomLabels = await sql<{ provider_folder_id: string }>`
      DELETE FROM ludy_mail.thread_folder tf
      USING ludy_mail.folder f
      WHERE tf.org_id = ${ctx.orgId}::uuid
        AND tf.mailbox_id = ${thread.mailbox_id}::uuid
        AND tf.thread_id = ${thread.id}::uuid
        AND f.org_id = tf.org_id
        AND f.mailbox_id = tf.mailbox_id
        AND f.id = tf.folder_id
        AND f.kind NOT IN ('sent', 'drafts')
      RETURNING CASE WHEN f.kind = 'custom' AND f.id <> ${targetFolder.id}::uuid THEN f.provider_folder_id ELSE NULL END AS provider_folder_id`.execute(ctx.trx);
    const removeLabels = removedCustomLabels.rows
      .map((r) => r.provider_folder_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    await ctx.trx
      .insertInto('ludy_mail.thread_folder')
      .values({
        org_id: ctx.orgId,
        mailbox_id: thread.mailbox_id,
        folder_id: targetFolder.id,
        thread_id: thread.id,
        last_message_at: thread.last_message_at,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
          last_message_at: thread.last_message_at,
        }),
      )
      .execute();

    await refreshFolderUnreadCounts(ctx, thread.mailbox_id);
    await queueThreadWriteback(ctx, mailbox, thread.id, {
      moveFolderId: targetFolder.id,
      targetProviderFolderId: targetFolder.provider_folder_id,
      removeLabels,
    });

    const updated = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .executeTakeFirstOrThrow();

    ctx.audit({ threadId: thread.id, mailboxId: thread.mailbox_id, targetFolderId: targetFolder.id, targetKind: targetFolder.kind });
    return threadSummary(ctx, updated);
  },
});

/**
 * The conversations of a mailbox that were moved to Spam or Trash. As in the mail search (#13965), one deleted email
 * does not count while the conversation is kept in another folder, Sent and Drafts aside. Read once per query, not once
 * per file.
 */
const threadsInSpamOrTrash = (orgId: string, mailboxId: string): RawBuilder<unknown> => sql`(
  SELECT tf.thread_id
  FROM ludy_mail.thread_folder tf
  JOIN ludy_mail.folder f
    ON f.org_id = tf.org_id
   AND f.mailbox_id = tf.mailbox_id
   AND f.id = tf.folder_id
  WHERE tf.org_id = ${orgId}::uuid
    AND tf.mailbox_id = ${mailboxId}::uuid
    AND f.kind IN ('spam', 'trash')
    AND NOT EXISTS (
      SELECT 1
      FROM ludy_mail.thread_folder kept
      JOIN ludy_mail.folder kept_folder
        ON kept_folder.org_id = kept.org_id
       AND kept_folder.mailbox_id = kept.mailbox_id
       AND kept_folder.id = kept.folder_id
      WHERE kept.org_id = tf.org_id
        AND kept.mailbox_id = tf.mailbox_id
        AND kept.thread_id = tf.thread_id
        AND kept_folder.kind NOT IN ('spam', 'trash', 'sent', 'drafts')
    )
)`;

/** The date the finder shows on a file, in milliseconds as the cursor holds it. */
const attachmentListedAt = sql<Date>`pg_catalog.date_trunc('milliseconds', COALESCE(m.sent_at, a.created_at))`;

export const mailAttachmentList = defineQuery({
  name: 'mail.attachment.list',
  input: zMailAttachmentListInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailAttachmentFinderItem[]> => {
    const { userId } = await requireMailboxAccess(ctx, input.mailboxId, 'read');
    let query = ctx.trx
      .selectFrom('ludy_mail.message_attachment as a')
      .innerJoin('ludy_mail.message as m', (join) =>
        join.onRef('m.org_id', '=', 'a.org_id').onRef('m.id', '=', 'a.message_id'),
      )
      .innerJoin('ludy_mail.thread as t', (join) =>
        join.onRef('t.org_id', '=', 'm.org_id').onRef('t.id', '=', 'm.thread_id'),
      )
      .select([
        'a.id as id',
        'a.mailbox_id as mailbox_id',
        'a.message_id as message_id',
        'm.thread_id as thread_id',
        't.subject as thread_subject',
        'm.from_address as from_address',
        'm.from_name as from_name',
        'm.sent_at as sent_at',
        'a.filename as filename',
        'a.content_type as content_type',
        'a.size_bytes as size_bytes',
        'a.sha256 as sha256',
        'a.invoice_candidate as invoice_candidate',
        'a.finance_file_id as finance_file_id',
        'a.created_at as created_at',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.mailbox_id', '=', input.mailboxId)
      .where(NOT_DETACHED_TOMBSTONE_M)
      .where(listedAsFile)
      .where((eb) =>
        eb.or([
          eb('m.status', '<>', 'draft'),
          eb('m.draft_visibility', '=', 'shared'),
          eb('m.draft_author_user_id', '=', userId),
        ]),
      )
      .where(sql<boolean>`m.thread_id NOT IN ${threadsInSpamOrTrash(ctx.orgId, input.mailboxId)}`)
      .where(sql<boolean>`NOT ${emailInSpamOrTrash}`);

    if (input.cursor) {
      query = query.where(
        sql<boolean>`(${attachmentListedAt}, a.id) < (${new Date(input.cursor.at)}::timestamptz, ${input.cursor.id}::uuid)`,
      );
    }

    if (input.search) {
      const escaped = input.search.replace(/[%_\\]/g, '\\$&');
      const pattern = `%${escaped}%`;
      const foldedWords = foldableWords(input.search);
      query = query.where((eb) =>
        eb.or([
          sql<boolean>`a.filename ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`t.subject ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`m.from_address ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`m.from_name ILIKE ${pattern} ESCAPE '\\'`,
          ...(foldedWords.length > 0
            ? [
                sql<boolean>`pg_catalog.strpos(ludy_kernel.search_fold(a.filename || ' ' || t.subject || ' ' || m.from_address || ' ' || COALESCE(m.from_name, '')), ludy_kernel.search_fold(${foldedWords.join(' ')})) > 0`,
              ]
            : []),
        ]),
      );
    }

    const rows = await query
      .orderBy(attachmentListedAt, 'desc')
      .orderBy('a.id', 'desc')
      .limit(input.limit)
      .execute();

    return rows.map((row) =>
      zMailAttachmentFinderItem.parse({
        id: row.id,
        mailboxId: row.mailbox_id,
        messageId: row.message_id,
        threadId: row.thread_id,
        threadSubject: row.thread_subject,
        fromAddress: row.from_address,
        fromName: row.from_name,
        sentAt: row.sent_at ? isoOf(row.sent_at) : null,
        filename: row.filename,
        contentType: row.content_type,
        sizeBytes: Number(row.size_bytes),
        sha256: row.sha256,
        invoiceCandidate: row.invoice_candidate,
        financeFileId: row.finance_file_id,
        createdAt: isoOf(row.created_at),
      }),
    );
  },
});

export const mailAttachmentGet = defineQuery({
  name: 'mail.attachment.get',
  input: zMailAttachmentGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailAttachmentView> => {
    const { userId } = requireHumanMailUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_mail.message_attachment as a')
      .innerJoin('ludy_mail.message as m', (join) =>
        join.onRef('m.org_id', '=', 'a.org_id').onRef('m.id', '=', 'a.message_id'),
      )
      .select([
        'a.id',
        'a.mailbox_id',
        'a.message_id',
        'a.filename',
        'a.content_type',
        'a.size_bytes',
        'a.sha256',
        'a.storage_key',
        'a.is_inline',
        'a.content_id',
        'a.invoice_candidate',
        'a.created_at',
        'm.status as message_status',
        'm.draft_visibility as message_draft_visibility',
        'm.draft_author_user_id as message_draft_author_user_id',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.id', '=', input.attachmentId)
      .where(NOT_DETACHED_TOMBSTONE_M)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('MAIL_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }
    await requireMailboxAccess(ctx, row.mailbox_id, 'read');
    if (
      row.message_status === 'draft' &&
      row.message_draft_visibility === 'author_only' &&
      row.message_draft_author_user_id !== userId
    ) {
      throw new DomainError('MAIL_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }
    return toAttachmentView(row);
  },
});

/**
 * Reclassifies inline raster attachment rows whose Content-ID is unused in the message's sanitized HTML
 * back to normal listed files and recomputes thread.has_attachments (#14231, Refs #13355).
 * Idempotent and restricted to system workers; never modifies draft or PDPL-erased messages.
 */
export const mailAttachmentReclassifyInline = defineCommand({
  name: 'mail.attachment.reclassify_inline',
  input: zMailInlineImageReclassifyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<MailInlineImageReclassifyResult> => {
    requireSystemMailActor(ctx);

    // Lock in the same hierarchy as mail.sync.apply and mail.thread.mark_read (mailbox -> thread -> message)
    // so recomputeThreadMetadata cannot overwrite concurrent sync updates or deadlock (40P01).
    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!mailbox) {
      return zMailInlineImageReclassifyResult.parse({ updatedCount: 0, threadId: null });
    }

    const msgRef = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select('thread_id')
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();

    if (!msgRef) {
      return zMailInlineImageReclassifyResult.parse({ updatedCount: 0, threadId: null });
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', msgRef.thread_id)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!thread) {
      return zMailInlineImageReclassifyResult.parse({ updatedCount: 0, threadId: null });
    }

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['id', 'thread_id', 'sanitized_html_key'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', input.messageId)
      .where('thread_id', '=', thread.id)
      .where('status', 'in', ['received', 'sent'])
      .where('pii_erased_at', 'is', null)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!msg) {
      return zMailInlineImageReclassifyResult.parse({ updatedCount: 0, threadId: null });
    }
    if ((msg.sanitized_html_key ?? null) !== input.expectedSanitizedHtmlKey) {
      return zMailInlineImageReclassifyResult.parse({ updatedCount: 0, threadId: msg.thread_id });
    }

    const uniqueIds = [...new Set(input.attachmentIds)];
    const updated = await ctx.trx
      .updateTable('ludy_mail.message_attachment')
      .set({ is_inline: false })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('message_id', '=', input.messageId)
      .where('id', 'in', uniqueIds)
      .where('is_inline', '=', true)
      .where('content_id', 'is not', null)
      .where(sql<boolean>`pg_catalog.lower(content_type) IN (${sql.join([...MAIL_INLINE_PICTURE_TYPES])})`)
      .returning('id')
      .execute();

    if (updated.length > 0) {
      await recomputeThreadMetadata(ctx, input.mailboxId, msg.thread_id);
      ctx.audit({
        mailboxId: input.mailboxId,
        messageId: input.messageId,
        threadId: msg.thread_id,
        updatedCount: updated.length,
      });
    }

    return zMailInlineImageReclassifyResult.parse({
      updatedCount: updated.length,
      threadId: msg.thread_id,
    });
  },
});

export const threadQueries = [
  mailFolderList,
  mailThreadList,
  mailThreadGet,
  mailMessagePreviewSource,
  mailAttachmentList,
  mailAttachmentGet,
] as const;
export const threadCommands = [
  mailThreadMarkRead,
  mailThreadSetFlagged,
  mailThreadSetImportant,
  mailThreadMove,
  mailAttachmentReclassifyInline,
] as const;
