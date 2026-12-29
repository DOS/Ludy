// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071, ADR-0049):
// Network-free, AI-free DB read/write commands for Vy email triage, thread summary,
// and author-private tainted reply drafts. Model calls live exclusively in apps/kernel/src/mail-ai.ts
// and apps/kernel/src/mail-worker.ts via @ludy/agent.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zMailAiCheckStatusInput,
  zMailAiDraftReplyResult,
  zMailAiDraftReplySaveInput,
  zMailAiDraftReplySourceView,
  zMailAiIdempotencyReplayInput,
  zMailAiSummarizeThreadResult,
  zMailAiSummaryPersistInput,
  zMailAiSummarySourceView,
  zMailAiTriageApplyInput,
  zMailAiTriageMetaInput,
  zMailAiTriageMetaView,
  zMailAiTriageSourceInput,
  zMailAiTriageSourceView,
  zMailAiUserStatusInput,
  zMailAiUserStatusView,
  zMailDraftSaveResult,
  zMailThreadGetInput,
  type MailAiDraftReplyResult,
  type MailAiDraftReplySourceView,
  type MailAiMessageInputView,
  type MailAiSummarizeThreadResult,
  type MailAiSummarySourceView,
  type MailAiTriageMetaView,
  type MailAiTriageSourceView,
  type MailAiUserStatusView,
  type MailMemberRole,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  computeDraftContentHash,
  ensureFolderByKind,
  generateRfcMessageId,
  hasControlChar,
  sanitizeInboundThreadingHeader,
  validateAndNormalizeRecipients,
} from './drafts-send.ts';
import {
  isoOf,
  parseAddressList,
  recomputeThreadMetadata,
  requireHumanMailUser,
  requireMailboxAccess,
  requireSystemMailActor,
  toMessageView,
} from './threads.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const MAX_TRIAGE_MESSAGES = 8;
const MAX_SUMMARY_MESSAGES = 20;
const MAX_DRAFT_MESSAGES = 10;
const MAX_CRM_CANDIDATE_LINKS = 15;
const MAX_AI_SUMMARY_CHARS = 2000;
const PDPL_REDACTED_MARK = '[đã xóa]';

type ThreadErasureState = {
  erasedMessageCount: number;
  latestMessageErasedAt: string | null;
  redactedAttachmentCount: number;
};

type ReplaySourceSnapshot = {
  sourceDigest: string;
  sourceMessageIds: string[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function parseStoredErasureState(raw: unknown): ThreadErasureState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.erasedMessageCount !== 'number' ||
    !Number.isInteger(obj.erasedMessageCount) ||
    obj.erasedMessageCount < 0 ||
    typeof obj.redactedAttachmentCount !== 'number' ||
    !Number.isInteger(obj.redactedAttachmentCount) ||
    obj.redactedAttachmentCount < 0
  ) {
    return null;
  }
  const latest = obj.latestMessageErasedAt;
  if (latest !== null && (typeof latest !== 'string' || Number.isNaN(Date.parse(latest)))) {
    return null;
  }
  return {
    erasedMessageCount: obj.erasedMessageCount,
    latestMessageErasedAt: latest,
    redactedAttachmentCount: obj.redactedAttachmentCount,
  };
}

function parseStoredSourceSnapshot(raw: unknown): ReplaySourceSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sourceDigest !== 'string' || !SHA256_HEX_RE.test(obj.sourceDigest)) {
    return null;
  }
  if (!Array.isArray(obj.sourceMessageIds) || obj.sourceMessageIds.length > MAX_SUMMARY_MESSAGES) {
    return null;
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of obj.sourceMessageIds) {
    if (typeof item !== 'string' || !UUID_RE.test(item)) return null;
    const lower = item.toLowerCase();
    if (seen.has(lower)) return null;
    seen.add(lower);
    ids.push(lower);
  }
  return {
    sourceDigest: obj.sourceDigest,
    sourceMessageIds: ids,
  };
}

function hasErasureProgressed(current: ThreadErasureState, recorded: ThreadErasureState | null): boolean {
  if (!recorded) {
    return (
      current.erasedMessageCount > 0 ||
      current.latestMessageErasedAt !== null ||
      current.redactedAttachmentCount > 0
    );
  }
  if (current.erasedMessageCount > recorded.erasedMessageCount) return true;
  if (current.redactedAttachmentCount > recorded.redactedAttachmentCount) return true;
  if (current.latestMessageErasedAt !== null) {
    if (recorded.latestMessageErasedAt === null) return true;
    if (Date.parse(current.latestMessageErasedAt) > Date.parse(recorded.latestMessageErasedAt)) return true;
  }
  return false;
}

async function loadThreadErasureState(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
): Promise<ThreadErasureState> {
  const [msgRow, attRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_mail.message')
      .select([
        sql<number>`pg_catalog.count(*)::int`.as('erased_count'),
        sql<Date | string | null>`pg_catalog.max(pii_erased_at)`.as('latest_erased_at'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailboxId)
      .where('thread_id', '=', threadId)
      .where('status', '<>', 'draft')
      .where('pii_erased_at', 'is not', null)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_mail.message_attachment as a')
      .innerJoin('ludy_mail.message as m', (join) =>
        join
          .onRef('m.org_id', '=', 'a.org_id')
          .onRef('m.mailbox_id', '=', 'a.mailbox_id')
          .onRef('m.id', '=', 'a.message_id'),
      )
      .select(sql<number>`pg_catalog.count(*)::int`.as('redacted_att_count'))
      .where('a.org_id', '=', ctx.orgId)
      .where('a.mailbox_id', '=', mailboxId)
      .where('m.thread_id', '=', threadId)
      .where('m.status', '<>', 'draft')
      .where(sql<boolean>`pg_catalog.strpos(a.filename, ${PDPL_REDACTED_MARK}) > 0`)
      .executeTakeFirst(),
  ]);

  return {
    erasedMessageCount: Number(msgRow?.erased_count ?? 0),
    latestMessageErasedAt: msgRow?.latest_erased_at ? isoOf(msgRow.latest_erased_at) : null,
    redactedAttachmentCount: Number(attRow?.redacted_att_count ?? 0),
  };
}

async function resolveUserMemberVyState(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId' | 'actor'>,
): Promise<{ agentId: string | null; agentInactive: boolean }> {
  if (ctx.actor.type !== 'user') return { agentId: null, agentInactive: false };
  const agent = await ctx.trx
    .selectFrom('ludy_kernel.agent')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', 'member_vy')
    .where('member_user_id', '=', ctx.actor.userId)
    .executeTakeFirst();
  if (!agent) return { agentId: null, agentInactive: false };
  return { agentId: agent.id, agentInactive: agent.status !== 'active' };
}

async function isMailAiStopped(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId' | 'actor'>,
  agentId: string | null = null,
): Promise<{ stopped: boolean; memberVyAgentId: string | null }> {
  let effectiveAgentId = agentId;
  if (effectiveAgentId === null && ctx.actor.type === 'user') {
    const memberVy = await resolveUserMemberVyState(ctx);
    effectiveAgentId = memberVy.agentId;
    if (memberVy.agentInactive) {
      return { stopped: true, memberVyAgentId: effectiveAgentId };
    }
  }
  const { rows } = await sql<{ stopped: boolean }>`
    SELECT (
      ludy_kernel.global_kill_switch_on('ai')
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${ctx.orgId}::uuid
          AND k.released_at IS NULL
          AND (
            k.scope = 'org'
            OR (k.scope = 'module' AND k.target = 'mail')
            OR (${effectiveAgentId}::text IS NOT NULL AND k.scope = 'agent' AND k.target = ${effectiveAgentId}::text)
          )
      )
    ) AS stopped`.execute(ctx.trx);
  return { stopped: rows[0]?.stopped === true, memberVyAgentId: effectiveAgentId };
}

async function isPrivateOwnerVyActive(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  ownerUserId: string | null,
): Promise<boolean> {
  if (!ownerUserId) return false;
  const { rows } = await sql<{ active: boolean }>`
    SELECT ludy_kernel.member_vy_member_active(${ctx.orgId}::uuid, ${ownerUserId}::uuid) AS active`.execute(ctx.trx);
  return rows[0]?.active === true;
}

async function callerCanUseVy(ctx: Pick<QueryContext, 'trx'>): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

async function callerCanWriteMailbox(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  mailbox: { id: string; scope: string; owner_user_id: string | null },
  userId: string,
  orgRole: MemberRole,
): Promise<boolean> {
  if (orgRole === 'viewer') return false;
  if (mailbox.scope === 'private') {
    return mailbox.owner_user_id === userId;
  }
  if (orgRole === 'owner' || orgRole === 'admin') return true;
  const member = await ctx.trx
    .selectFrom('ludy_mail.mailbox_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailbox.id)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  const role = member?.role as MailMemberRole | undefined;
  return role === 'manager' || role === 'sender';
}

export type DigestMessageRow = {
  id: string;
  created_at: Date | string;
  updated_at?: Date | string;
  sent_at: Date | string | null;
  direction: string;
  from_address: string;
  from_name: string | null;
  to_addresses: unknown;
  cc_addresses: unknown;
  subject: string;
  body_text: string;
};

export type DigestAttachmentRow = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
};

// Intentionally excludes message.updated_at (#13578) so marking a thread read or flagged mid-LLM call
// does not trigger 409 MAIL_THREAD_CHANGED, while content, address, timestamp, attachment, and PDPL erasure
// mutations still invalidate sourceDigest.
export function digestVisibleMessages(
  rows: ReadonlyArray<DigestMessageRow>,
  attDigestMap: ReadonlyMap<string, ReadonlyArray<DigestAttachmentRow>>,
): string {
  const hash = createHash('sha256');
  for (const r of rows) {
    const atts = attDigestMap.get(r.id) ?? [];
    hash.update(
      JSON.stringify([
        r.id,
        isoOf(r.created_at),
        r.sent_at ? isoOf(r.sent_at) : null,
        r.direction,
        r.from_address,
        r.from_name ?? null,
        parseAddressList(r.to_addresses),
        parseAddressList(r.cc_addresses),
        r.subject,
        r.body_text,
        atts.map((a) => [a.id, a.filename, a.contentType, a.sizeBytes]),
      ]),
      'utf8',
    );
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}

async function loadDigestAttachments(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  messageIds: readonly string[],
): Promise<Map<string, DigestAttachmentRow[]>> {
  const attMap = new Map<string, DigestAttachmentRow[]>();
  if (messageIds.length === 0) return attMap;
  const attRows = await ctx.trx
    .selectFrom('ludy_mail.message_attachment')
    .select(['id', 'message_id', 'filename', 'content_type', 'size_bytes'])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('message_id', 'in', [...messageIds])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const att of attRows) {
    const list = attMap.get(att.message_id) ?? [];
    list.push({
      id: att.id,
      filename: att.filename,
      contentType: att.content_type,
      sizeBytes: Number(att.size_bytes),
    });
    attMap.set(att.message_id, list);
  }
  return attMap;
}

async function computeVisibleThreadSnapshot(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
  limit: number,
): Promise<ReplaySourceSnapshot> {
  const rows = await ctx.trx
    .selectFrom('ludy_mail.message')
    .select([
      'id',
      'created_at',
      'sent_at',
      'direction',
      'from_address',
      'from_name',
      'to_addresses',
      'cc_addresses',
      'subject',
      'body_text',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .where('status', '<>', 'draft')
    .where('pii_erased_at', 'is', null)
    .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();
  const ordered = rows.reverse();
  const sourceMessageIds = ordered.map((r) => r.id.toLowerCase());
  const attMap = await loadDigestAttachments(ctx, mailboxId, sourceMessageIds);
  return {
    sourceDigest: digestVisibleMessages(ordered, attMap),
    sourceMessageIds,
  };
}

async function computeVisibleThreadDigest(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
  limit: number,
): Promise<string> {
  const snapshot = await computeVisibleThreadSnapshot(ctx, mailboxId, threadId, limit);
  return snapshot.sourceDigest;
}

async function isRecordedSourceSnapshotIntact(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
  recorded: ReplaySourceSnapshot,
): Promise<boolean> {
  if (recorded.sourceMessageIds.length === 0) {
    return recorded.sourceDigest === digestVisibleMessages([], new Map());
  }
  const rows = await ctx.trx
    .selectFrom('ludy_mail.message')
    .select([
      'id',
      'created_at',
      'sent_at',
      'direction',
      'from_address',
      'from_name',
      'to_addresses',
      'cc_addresses',
      'subject',
      'body_text',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .where('status', '<>', 'draft')
    .where('pii_erased_at', 'is', null)
    .where('id', 'in', recorded.sourceMessageIds)
    .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .execute();
  if (rows.length !== recorded.sourceMessageIds.length) {
    return false;
  }
  const ordered = rows.reverse();
  const attMap = await loadDigestAttachments(
    ctx,
    mailboxId,
    ordered.map((r) => r.id),
  );
  return digestVisibleMessages(ordered, attMap) === recorded.sourceDigest;
}

async function loadNonDraftThreadMessages(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
  limit: number,
): Promise<{ messages: MailAiMessageInputView[]; latestMessageId: string | null; sourceDigest: string }> {
  // Fetch the newest `limit` non-draft, non-erased messages so author_only drafts NEVER leak into
  // shared summaries, triage outputs, or cross-member reply grounding, then return oldest-to-newest.
  const rows = await ctx.trx
    .selectFrom('ludy_mail.message')
    .select([
      'id',
      'direction',
      'sent_at',
      'created_at',
      'from_address',
      'from_name',
      'to_addresses',
      'cc_addresses',
      'subject',
      'body_text',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('thread_id', '=', threadId)
    .where('status', '<>', 'draft')
    .where('pii_erased_at', 'is', null)
    .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();

  const latestMessageId = rows[0]?.id ?? null;
  const ordered = rows.reverse();
  const attMap = await loadDigestAttachments(
    ctx,
    mailboxId,
    ordered.map((r) => r.id),
  );
  const sourceDigest = digestVisibleMessages(ordered, attMap);

  return {
    latestMessageId,
    sourceDigest,
    messages: ordered.map((m) => ({
      direction: m.direction,
      sentAtIso: isoOf(m.sent_at ?? m.created_at),
      from: { email: m.from_address, name: m.from_name ?? null },
      to: parseAddressList(m.to_addresses),
      cc: parseAddressList(m.cc_addresses),
      subject: m.subject,
      bodyText: m.body_text,
      attachments: (attMap.get(m.id) ?? []).map(({ filename, contentType, sizeBytes }) => ({
        filename,
        contentType,
        sizeBytes,
      })),
    })),
  };
}

async function checkThreadInSpamOrTrash(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_mail.thread_folder as tf')
    .innerJoin('ludy_mail.folder as f', (join) =>
      join
        .onRef('f.org_id', '=', 'tf.org_id')
        .onRef('f.mailbox_id', '=', 'tf.mailbox_id')
        .onRef('f.id', '=', 'tf.folder_id'),
    )
    .select('f.kind')
    .where('tf.org_id', '=', ctx.orgId)
    .where('tf.mailbox_id', '=', mailboxId)
    .where('tf.thread_id', '=', threadId)
    .where('f.kind', 'in', ['spam', 'trash'])
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

// ============================================================================
// Worker / System Queries & Commands (mail-ai-triage)
// ============================================================================

export const mailAiCheckStatus = defineQuery({
  name: 'mail.ai.check_status',
  input: zMailAiCheckStatusInput,
  access: 'system',
  handler: async (ctx, input): Promise<{ aiStopped: boolean }> => {
    requireSystemMailActor(ctx);
    const { stopped } = await isMailAiStopped(ctx, input.agentId ?? null);
    return { aiStopped: stopped };
  },
});

/**
 * Metadata-only preflight for `mail-ai-triage`: verifies mailbox status, opt-in `auto_ai_triage_enabled`,
 * thread non-spam/non-trash status, private-mailbox owner `member_vy_member_active` (ADR-0049), and
 * live kill switches WITHOUT reading any email subject, body, address, or attachment filename.
 */
export const mailAiTriageMeta = defineQuery({
  name: 'mail.ai.triage_meta',
  input: zMailAiTriageMetaInput,
  access: 'system',
  handler: async (ctx, input): Promise<MailAiTriageMetaView> => {
    requireSystemMailActor(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'owner_user_id', 'status', 'auto_ai_triage_enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();

    if (!mailbox) {
      return zMailAiTriageMetaView.parse({
        eligible: false,
        skipReason: 'not_found',
        mailboxId: input.mailboxId,
        threadId: input.threadId,
        mailboxScope: null,
        ownerUserId: null,
        aiStopped: false,
      });
    }

    if (mailbox.status !== 'active') {
      return zMailAiTriageMetaView.parse({
        eligible: false,
        skipReason: 'mailbox_inactive',
        mailboxId: mailbox.id,
        threadId: input.threadId,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
      });
    }

    if (!mailbox.auto_ai_triage_enabled) {
      return zMailAiTriageMetaView.parse({
        eligible: false,
        skipReason: 'auto_triage_disabled',
        mailboxId: mailbox.id,
        threadId: input.threadId,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
      });
    }

    if (mailbox.scope === 'private') {
      const ownerActive = await isPrivateOwnerVyActive(ctx, mailbox.owner_user_id);
      if (!ownerActive) {
        return zMailAiTriageMetaView.parse({
          eligible: false,
          skipReason: 'vy_not_allowed',
          mailboxId: mailbox.id,
          threadId: input.threadId,
          mailboxScope: mailbox.scope,
          ownerUserId: mailbox.owner_user_id,
          aiStopped: false,
        });
      }
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'private_draft_author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread || thread.private_draft_author_user_id !== null) {
      return zMailAiTriageMetaView.parse({
        eligible: false,
        skipReason: 'not_found',
        mailboxId: mailbox.id,
        threadId: input.threadId,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
      });
    }

    if (await checkThreadInSpamOrTrash(ctx, mailbox.id, thread.id)) {
      return zMailAiTriageMetaView.parse({
        eligible: false,
        skipReason: 'spam_or_trash',
        mailboxId: mailbox.id,
        threadId: thread.id,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
      });
    }

    const { stopped } = await isMailAiStopped(ctx, input.agentId ?? null);

    return zMailAiTriageMetaView.parse({
      eligible: true,
      skipReason: null,
      mailboxId: mailbox.id,
      threadId: thread.id,
      mailboxScope: mailbox.scope,
      ownerUserId: mailbox.owner_user_id,
      aiStopped: stopped,
    });
  },
});

export const mailAiTriageSource = defineQuery({
  name: 'mail.ai.triage_source',
  input: zMailAiTriageSourceInput,
  access: 'system',
  handler: async (ctx, input): Promise<MailAiTriageSourceView> => {
    requireSystemMailActor(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'owner_user_id', 'email_address', 'status', 'auto_ai_triage_enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();

    if (!mailbox) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'not_found',
        mailboxId: input.mailboxId,
        threadId: input.threadId,
        mailboxScope: null,
        ownerUserId: null,
        aiStopped: false,
        threadSubject: '',
        messages: [],
        candidateLinks: [],
      });
    }

    if (mailbox.status !== 'active') {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'mailbox_inactive',
        mailboxId: mailbox.id,
        threadId: input.threadId,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: '',
        messages: [],
        candidateLinks: [],
      });
    }

    if (!mailbox.auto_ai_triage_enabled) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'auto_triage_disabled',
        mailboxId: mailbox.id,
        threadId: input.threadId,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: '',
        messages: [],
        candidateLinks: [],
      });
    }

    // ADR-0049 / ADR-0071 gate: never load private email bodies or subjects when owner is inactive or lacks vy.use.
    if (mailbox.scope === 'private') {
      const ownerActive = await isPrivateOwnerVyActive(ctx, mailbox.owner_user_id);
      if (!ownerActive) {
        return zMailAiTriageSourceView.parse({
          eligible: false,
          skipReason: 'vy_not_allowed',
          mailboxId: mailbox.id,
          threadId: input.threadId,
          mailboxScope: mailbox.scope,
          ownerUserId: mailbox.owner_user_id,
          aiStopped: false,
          threadSubject: '',
          messages: [],
          candidateLinks: [],
        });
      }
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'subject', 'private_draft_author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread || thread.private_draft_author_user_id !== null) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'not_found',
        mailboxId: mailbox.id,
        threadId: input.threadId,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: '',
        messages: [],
        candidateLinks: [],
      });
    }

    if (await checkThreadInSpamOrTrash(ctx, mailbox.id, thread.id)) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'spam_or_trash',
        mailboxId: mailbox.id,
        threadId: thread.id,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: '',
        messages: [],
        candidateLinks: [],
      });
    }

    const { messages, sourceDigest } = await loadNonDraftThreadMessages(ctx, mailbox.id, thread.id, MAX_TRIAGE_MESSAGES);
    if (messages.length === 0) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'no_messages',
        mailboxId: mailbox.id,
        threadId: thread.id,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: '',
        messages: [],
        candidateLinks: [],
      });
    }

    const { stopped: aiStopped } = await isMailAiStopped(ctx);

    // Deterministic exact-email lookup against ludy_kernel.party (zero cross-module SQL).
    const mailboxEmailLower = mailbox.email_address.trim().toLowerCase();
    const senderEmails = new Set<string>();
    for (const m of messages) {
      const email = m.from.email.trim().toLowerCase();
      if (email && email !== mailboxEmailLower) senderEmails.add(email);
    }

    const candidateLinks: Array<{ kind: 'crm_contact'; id: string; label: string }> = [];
    if (senderEmails.size > 0) {
      const emailList = [...senderEmails].slice(0, 20);
      const parties = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('duplicate_of', 'is', null)
        .where('erased_at', 'is', null)
        .where(sql<boolean>`pg_catalog.lower(email) = ANY(${emailList}::text[])`)
        .orderBy('name', 'asc')
        .limit(MAX_CRM_CANDIDATE_LINKS)
        .execute();
      for (const p of parties) {
        const label = p.name.trim().slice(0, 120);
        if (label) {
          candidateLinks.push({ kind: 'crm_contact', id: p.id, label });
        }
      }
    }

    return zMailAiTriageSourceView.parse({
      eligible: true,
      skipReason: null,
      mailboxId: mailbox.id,
      threadId: thread.id,
      mailboxScope: mailbox.scope,
      ownerUserId: mailbox.owner_user_id,
      aiStopped,
      threadSubject: thread.subject,
      sourceDigest,
      messages,
      candidateLinks,
    });
  },
});

export const mailAiTriageApply = defineCommand({
  name: 'mail.ai.triage_apply',
  input: zMailAiTriageApplyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ threadId: string; category: string; invoiceFlagged: boolean }> => {
    requireSystemMailActor(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'owner_user_id', 'status', 'auto_ai_triage_enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();

    if (!mailbox || mailbox.status !== 'active' || !mailbox.auto_ai_triage_enabled) {
      throw new DomainError('MAIL_TRIAGE_NOT_ELIGIBLE', 409, 'Hộp thư không còn đủ điều kiện phân loại tự động');
    }

    if (mailbox.scope === 'private') {
      const ownerActive = await isPrivateOwnerVyActive(ctx, mailbox.owner_user_id);
      if (!ownerActive) {
        throw new DomainError('MAIL_TRIAGE_NOT_ELIGIBLE', 409, 'Chủ hộp thư không còn quyền dùng Vy');
      }
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select([
        'id',
        'mailbox_id',
        'has_invoice_candidate',
        'is_important',
        'private_draft_author_user_id',
        'ai_summary',
        'ai_updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();

    if (!thread || thread.private_draft_author_user_id !== null) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    if (await checkThreadInSpamOrTrash(ctx, mailbox.id, thread.id)) {
      throw new DomainError('MAIL_TRIAGE_NOT_ELIGIBLE', 409, 'Chuỗi email đã nằm trong thư rác hoặc thùng rác');
    }

    // Re-check live kill switches before persisting AI-generated triage output so late model results
    // cannot be written after an org/module/agent/global AI kill switch is engaged mid-flight.
    if (input.mode === 'ai') {
      const { stopped } = await isMailAiStopped(ctx, input.agentId ?? null);
      if (stopped) {
        throw new DomainError('AI_STOPPED', 422, 'Công tắc dừng AI đang bật nên không lưu kết quả phân loại AI');
      }
    }

    // Guard against PDPL erasure / mid-flight message edits re-introducing scrubbed content into ai_action_items.
    if (input.sourceDigest !== undefined) {
      const currentDigest = await computeVisibleThreadDigest(ctx, mailbox.id, thread.id, MAX_TRIAGE_MESSAGES);
      if (currentDigest !== input.sourceDigest) {
        throw new DomainError(
          'MAIL_THREAD_CHANGED',
          409,
          'Chuỗi email đã thay đổi hoặc xóa dữ liệu cá nhân trong lúc phân loại',
        );
      }
    }

    let invoiceFlagged = thread.has_invoice_candidate;
    if (input.invoiceAttachmentNames.length > 0) {
      const lowerNames = [...new Set(input.invoiceAttachmentNames.map((n) => n.trim().toLowerCase()).filter(Boolean))];
      if (lowerNames.length > 0) {
        const updatedAtts = await ctx.trx
          .updateTable('ludy_mail.message_attachment as a')
          .set({ invoice_candidate: true })
          .where('a.org_id', '=', ctx.orgId)
          .where('a.mailbox_id', '=', thread.mailbox_id)
          .where(sql<boolean>`pg_catalog.left(pg_catalog.lower(a.filename), 160) = ANY(${lowerNames}::text[])`)
          .where(sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_mail.message m
            WHERE m.org_id = a.org_id
              AND m.mailbox_id = a.mailbox_id
              AND m.id = a.message_id
              AND m.thread_id = ${thread.id}::uuid
              AND m.status <> 'draft'
          )`)
          .returning('a.id')
          .execute();
        if (updatedAtts.length > 0) invoiceFlagged = true;
      }
    }

    await ctx.trx
      .updateTable('ludy_mail.thread')
      .set({
        ai_category: input.category,
        ai_action_items: JSON.stringify(input.actionItems),
        ai_tainted: true,
        // Preserve existing summary timestamp so background triage completing between summarize and retry
        // does not falsely invalidate a summarize_thread idempotency replay (#13578).
        ai_updated_at: thread.ai_summary === null ? ctx.now : (thread.ai_updated_at ?? ctx.now),
        is_important: thread.is_important || input.priority === 'urgent',
        has_invoice_candidate: invoiceFlagged,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('id', '=', thread.id)
      .execute();

    // ADR-0071 privacy boundary: org audit_event is readable by org owners/admins without private mailbox ACL,
    // so private mailbox triage logs ONLY minimal operational fields (zero derived category/priority/intent/counts).
    if (mailbox.scope === 'private') {
      ctx.audit({
        mailboxId: thread.mailbox_id,
        threadId: thread.id,
        scope: 'private',
        mode: input.mode,
      });
    } else {
      ctx.audit({
        mailboxId: thread.mailbox_id,
        threadId: thread.id,
        scope: 'shared',
        mode: input.mode,
        category: input.category,
        priority: input.priority,
        intent: input.intent,
        actionItemCount: input.actionItems.length,
        invoiceFlagged,
      });
    }

    return { threadId: thread.id, category: input.category, invoiceFlagged };
  },
});

// ============================================================================
// Interactive User Queries & Commands (user_status, idempotency, summarize_thread, draft_reply)
// ============================================================================

export const mailAiUserStatus = defineQuery({
  name: 'mail.ai.user_status',
  input: zMailAiUserStatusInput,
  access: READERS,
  handler: async (ctx): Promise<MailAiUserStatusView> => {
    requireHumanMailUser(ctx);
    const [vyAllowed, stopState] = await Promise.all([callerCanUseVy(ctx), isMailAiStopped(ctx)]);
    return zMailAiUserStatusView.parse({
      vyAllowed,
      aiStopped: stopState.stopped,
      memberVyAgentId: stopState.memberVyAgentId,
    });
  },
});

export const mailAiIdempotencyReplay = defineQuery({
  name: 'mail.ai.idempotency_replay',
  input: zMailAiIdempotencyReplayInput,
  access: READERS,
  handler: async (ctx, input): Promise<{ hit: true; result: unknown } | { hit: false }> => {
    const { userId } = requireHumanMailUser(ctx);
    const actorKey = `user:${userId}`;
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.idempotency_key')
      .select(['command', 'response'])
      .where('org_id', '=', ctx.orgId)
      .where('actor_key', '=', actorKey)
      .where('key', '=', input.idempotencyKey)
      .executeTakeFirst();

    if (!existing) {
      return { hit: false };
    }
    if (existing.command !== input.command) {
      throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
    }
    if (existing.response === null) {
      throw new DomainError('RETRY', 409, 'Yêu cầu đang được xử lý');
    }
    const stored = existing.response as {
      value?: {
        result?: unknown;
        requestFingerprint?: string | null;
        erasureState?: unknown;
        sourceSnapshot?: unknown;
        aiUpdatedAt?: unknown;
      };
    } | null;
    const envelope = stored?.value;
    if (!envelope || envelope.requestFingerprint !== input.requestFingerprint || envelope.result === undefined) {
      throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
    }

    const recordedErasure = parseStoredErasureState(envelope.erasureState);
    const recordedSnapshot = parseStoredSourceSnapshot(envelope.sourceSnapshot);
    const recordedAiUpdatedAt =
      typeof envelope.aiUpdatedAt === 'string' && !Number.isNaN(Date.parse(envelope.aiUpdatedAt))
        ? isoOf(envelope.aiUpdatedAt)
        : null;

    // Revalidate live caller mailbox ACL and thread PDPL erasure state (#13578) before replaying
    // cached summary/draft results within the 7-day idempotency TTL.
    if (input.command === 'mail.ai.summarize_thread') {
      const parsed = zMailAiSummarizeThreadResult.safeParse(envelope.result);
      if (!parsed.success) {
        throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
      }
      const thread = await ctx.trx
        .selectFrom('ludy_mail.thread')
        .select(['id', 'mailbox_id', 'ai_summary', 'ai_updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.data.threadId)
        .executeTakeFirst();
      if (!thread) {
        throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
      }
      await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

      const [currentErasure, snapshotIntact] = await Promise.all([
        loadThreadErasureState(ctx, thread.mailbox_id, thread.id),
        recordedSnapshot
          ? isRecordedSourceSnapshotIntact(ctx, thread.mailbox_id, thread.id, recordedSnapshot)
          : Promise.resolve(true),
      ]);
      const aiSummaryStale =
        thread.ai_summary !== parsed.data.summary ||
        (recordedAiUpdatedAt !== null &&
          (!thread.ai_updated_at || isoOf(thread.ai_updated_at) !== recordedAiUpdatedAt));
      if (!snapshotIntact || hasErasureProgressed(currentErasure, recordedErasure) || aiSummaryStale) {
        throw new DomainError(
          'MAIL_THREAD_CHANGED',
          409,
          'Chuỗi email đã xóa dữ liệu cá nhân hoặc thay đổi; vui lòng thử lại với khóa chống lặp mới',
        );
      }
      return { hit: true, result: parsed.data };
    }

    const parsed = zMailAiDraftReplyResult.safeParse(envelope.result);
    if (!parsed.success) {
      throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
    }
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.draft.threadId)
      .executeTakeFirst();
    if (!thread || thread.mailbox_id.toLowerCase() !== parsed.data.draft.message.mailboxId.toLowerCase()) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }

    const [currentErasure, snapshotIntact, draftRow] = await Promise.all([
      loadThreadErasureState(ctx, thread.mailbox_id, thread.id),
      recordedSnapshot
        ? isRecordedSourceSnapshotIntact(ctx, thread.mailbox_id, thread.id, recordedSnapshot)
        : Promise.resolve(true),
      ctx.trx
        .selectFrom('ludy_mail.message')
        .select(['id', 'status', 'pii_erased_at', 'draft_content_hash'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', thread.mailbox_id)
        .where('thread_id', '=', thread.id)
        .where('id', '=', parsed.data.draft.message.id)
        .executeTakeFirst(),
    ]);

    if (
      !snapshotIntact ||
      hasErasureProgressed(currentErasure, recordedErasure) ||
      !draftRow ||
      draftRow.pii_erased_at !== null ||
      (draftRow.status === 'draft' && draftRow.draft_content_hash === null)
    ) {
      throw new DomainError(
        'MAIL_THREAD_CHANGED',
        409,
        'Chuỗi email hoặc bản nháp đã xóa dữ liệu cá nhân hoặc không còn tồn tại; vui lòng thử lại với khóa chống lặp mới',
      );
    }

    return { hit: true, result: parsed.data };
  },
});

export const mailAiSummarySource = defineQuery({
  name: 'mail.ai.summary_source',
  input: zMailThreadGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailAiSummarySourceView> => {
    const { userId, orgRole } = requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id', 'subject'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'read');

    const [loaded, canWriteThread, vyAllowed, stopState] = await Promise.all([
      loadNonDraftThreadMessages(ctx, mailbox.id, thread.id, MAX_SUMMARY_MESSAGES),
      callerCanWriteMailbox(ctx, mailbox, userId, orgRole),
      callerCanUseVy(ctx),
      isMailAiStopped(ctx),
    ]);

    return zMailAiSummarySourceView.parse({
      threadId: thread.id,
      mailboxId: mailbox.id,
      mailboxScope: mailbox.scope,
      threadSubject: thread.subject,
      canWriteThread,
      vyAllowed,
      aiStopped: stopState.stopped,
      memberVyAgentId: stopState.memberVyAgentId,
      sourceDigest: loaded.sourceDigest,
      messages: loaded.messages,
    });
  },
});

export const mailAiSummarizeThread = defineCommand({
  name: 'mail.ai.summarize_thread',
  input: zMailAiSummaryPersistInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (
    ctx,
    input,
  ): Promise<{
    result: MailAiSummarizeThreadResult;
    requestFingerprint: string | null;
    erasureState: ThreadErasureState;
    sourceSnapshot: ReplaySourceSnapshot;
    aiUpdatedAt: string;
  }> => {
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    // Re-verify vy.use and live kill switches before persisting AI-generated summary output.
    if (input.source === 'ai') {
      const [vyAllowed, stopState] = await Promise.all([callerCanUseVy(ctx), isMailAiStopped(ctx)]);
      if (!vyAllowed || stopState.stopped) {
        throw new DomainError('AI_STOPPED', 422, 'Vy đang tạm dừng hoặc bạn không còn quyền dùng Vy');
      }
    }

    // Guard against PDPL erasure / mid-flight message edits re-introducing scrubbed content into ai_summary,
    // and capture the exact grounded source message snapshot for idempotency replay validation (#13578).
    const sourceSnapshot = await computeVisibleThreadSnapshot(ctx, thread.mailbox_id, thread.id, MAX_SUMMARY_MESSAGES);
    if (input.sourceDigest !== undefined && sourceSnapshot.sourceDigest !== input.sourceDigest) {
      throw new DomainError(
        'MAIL_THREAD_CHANGED',
        409,
        'Chuỗi email đã thay đổi hoặc xóa dữ liệu cá nhân trong lúc tóm tắt; vui lòng thử lại',
      );
    }

    const boundedSummary = input.summary.trim().slice(0, MAX_AI_SUMMARY_CHARS);
    if (!boundedSummary) {
      throw new DomainError('VALIDATION', 422, 'Nội dung tóm tắt không được để trống');
    }

    await ctx.trx
      .updateTable('ludy_mail.thread')
      .set({
        ai_summary: boundedSummary,
        ai_tainted: true,
        ai_updated_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('id', '=', thread.id)
      .execute();

    ctx.audit({
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      source: input.source,
      aiState: input.aiState,
      tainted: true,
    });

    const result = zMailAiSummarizeThreadResult.parse({
      threadId: thread.id,
      summary: boundedSummary,
      bullets: input.bullets ?? [],
      keyDecisions: input.keyDecisions ?? [],
      openQuestions: input.openQuestions ?? [],
      nextSteps: input.nextSteps ?? [],
      aiState: input.aiState,
      source: input.source,
      tainted: true,
      humanApprovalRequired: true,
      persisted: true,
    });

    const erasureState = await loadThreadErasureState(ctx, thread.mailbox_id, thread.id);

    return {
      result,
      requestFingerprint: input.requestFingerprint ?? null,
      erasureState,
      sourceSnapshot,
      aiUpdatedAt: isoOf(ctx.now),
    };
  },
});

export const mailAiDraftReplySource = defineQuery({
  name: 'mail.ai.draft_reply_source',
  input: zMailThreadGetInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailAiDraftReplySourceView> => {
    requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id', 'subject'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }

    const mailboxDetails = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['signature_markdown'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailbox.id)
      .executeTakeFirst();

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('name')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const [loaded, vyAllowed, stopState] = await Promise.all([
      loadNonDraftThreadMessages(ctx, mailbox.id, thread.id, MAX_DRAFT_MESSAGES),
      callerCanUseVy(ctx),
      isMailAiStopped(ctx),
    ]);

    return zMailAiDraftReplySourceView.parse({
      threadId: thread.id,
      mailboxId: mailbox.id,
      mailboxScope: mailbox.scope,
      mailboxEmailAddress: mailbox.email_address,
      senderDisplayName: mailbox.display_name,
      orgName: tenant?.name ?? '',
      signatureText: mailboxDetails?.signature_markdown ?? '',
      threadSubject: thread.subject,
      sourceMessageId: loaded.latestMessageId,
      vyAllowed,
      aiStopped: stopState.stopped,
      memberVyAgentId: stopState.memberVyAgentId,
      sourceDigest: loaded.sourceDigest,
      messages: loaded.messages,
    });
  },
});

export const mailAiDraftReply = defineCommand({
  name: 'mail.ai.draft_reply',
  input: zMailAiDraftReplySaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (
    ctx,
    input,
  ): Promise<{
    result: MailAiDraftReplyResult;
    requestFingerprint: string | null;
    erasureState: ThreadErasureState;
    sourceSnapshot: ReplaySourceSnapshot;
  }> => {
    // Hard-enforce human user actor: agents, MCP, and workers can never write AI reply drafts.
    const { userId } = requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email để soạn trả lời');
    }

    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }
    if (hasControlChar(input.subject)) {
      throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tiêu đề thư chứa ký tự điều khiển không hợp lệ');
    }

    // Re-verify vy.use and live kill switches before persisting AI-generated reply draft output.
    if (input.source === 'ai') {
      const [vyAllowed, stopState] = await Promise.all([callerCanUseVy(ctx), isMailAiStopped(ctx)]);
      if (!vyAllowed || stopState.stopped) {
        throw new DomainError('AI_STOPPED', 422, 'Vy đang tạm dừng hoặc bạn không còn quyền dùng Vy');
      }
    }

    // Derive reply recipients & threading headers deterministically from caller-visible non-draft
    // messages in this thread (AI never controls recipients or auto-sends).
    const latestVisible = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select([
        'id',
        'direction',
        'from_address',
        'from_name',
        'to_addresses',
        'cc_addresses',
        'rfc_message_id',
        'references_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('thread_id', '=', thread.id)
      .where('status', '<>', 'draft')
      .where('pii_erased_at', 'is', null)
      .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (input.sourceMessageId !== undefined && (latestVisible?.id ?? null) !== input.sourceMessageId) {
      throw new DomainError(
        'MAIL_THREAD_CHANGED',
        409,
        'Chuỗi email có thư mới trong lúc soạn nháp; vui lòng thử lại để đảm bảo đúng người nhận',
      );
    }

    const sourceSnapshot = await computeVisibleThreadSnapshot(ctx, mailbox.id, thread.id, MAX_DRAFT_MESSAGES);
    if (input.sourceDigest !== undefined && sourceSnapshot.sourceDigest !== input.sourceDigest) {
      throw new DomainError(
        'MAIL_THREAD_CHANGED',
        409,
        'Nội dung chuỗi email đã thay đổi hoặc bị xóa trong lúc soạn nháp; vui lòng thử lại',
      );
    }

    const selfEmail = mailbox.email_address.trim().toLowerCase();
    const rawTo: Array<{ email: string; name: string | null }> = [];
    const rawCc: Array<{ email: string; name: string | null }> = [];
    const seen = new Set<string>([selfEmail]);

    if (latestVisible) {
      if (latestVisible.direction === 'inbound') {
        const sender = latestVisible.from_address.trim().toLowerCase();
        if (sender && !seen.has(sender)) {
          seen.add(sender);
          rawTo.push({ email: sender, name: latestVisible.from_name ?? null });
        }
      } else {
        for (const addr of parseAddressList(latestVisible.to_addresses)) {
          const email = addr.email.trim().toLowerCase();
          if (email && !seen.has(email)) {
            seen.add(email);
            rawTo.push({ email, name: addr.name ?? null });
          }
        }
      }

      if (input.replyAll) {
        const extra = [
          ...parseAddressList(latestVisible.to_addresses),
          ...parseAddressList(latestVisible.cc_addresses),
        ];
        for (const addr of extra) {
          const email = addr.email.trim().toLowerCase();
          if (email && !seen.has(email)) {
            seen.add(email);
            rawCc.push({ email, name: addr.name ?? null });
          }
        }
      }
    }

    const recipients = validateAndNormalizeRecipients(rawTo, rawCc, [], false);
    const inReplyTo = sanitizeInboundThreadingHeader(latestVisible?.rfc_message_id);
    const seenRefs = new Set<string>();
    const referencesIds: string[] = [];
    for (const rawRef of [...(latestVisible?.references_ids ?? []), ...(inReplyTo ? [inReplyTo] : [])]) {
      const safeRef = sanitizeInboundThreadingHeader(rawRef);
      if (safeRef && !seenRefs.has(safeRef)) {
        seenRefs.add(safeRef);
        referencesIds.push(safeRef);
      }
    }
    const boundedReferencesIds = referencesIds.slice(-100);

    const draftsFolderId = await ensureFolderByKind(ctx, mailbox.id, 'drafts');

    await ctx.trx
      .insertInto('ludy_mail.thread_folder')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailbox.id,
        folder_id: draftsFolderId,
        thread_id: thread.id,
        last_message_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doNothing())
      .execute();

    const contentHash = computeDraftContentHash({
      mailboxId: mailbox.id,
      threadId: thread.id,
      to: recipients.to,
      cc: recipients.cc,
      bcc: [],
      subject: input.subject,
      bodyText: input.bodyText,
      sanitizedHtmlKey: null,
      inReplyTo,
      referencesIds: boundedReferencesIds,
      attachments: [],
    });

    // HARD INVARIANTS:
    // - status is ALWAYS 'draft' (NEVER 'queued', NEVER invokes mail.message.send)
    // - tainted is ALWAYS true
    // - draft_visibility is ALWAYS 'author_only'
    // - draft_author_user_id is ALWAYS ctx.actor.userId
    const insertedMsg = await ctx.trx
      .insertInto('ludy_mail.message')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailbox.id,
        thread_id: thread.id,
        folder_id: draftsFolderId,
        provider_message_id: null,
        rfc_message_id: generateRfcMessageId(mailbox.email_address),
        in_reply_to: inReplyTo,
        references_ids: boundedReferencesIds,
        direction: 'outbound',
        status: 'draft',
        draft_author_user_id: userId,
        draft_visibility: 'author_only',
        draft_version: 1,
        draft_content_hash: contentHash,
        from_address: mailbox.email_address,
        from_name: mailbox.display_name,
        to_addresses: JSON.stringify(recipients.to),
        cc_addresses: JSON.stringify(recipients.cc),
        bcc_addresses: JSON.stringify([]),
        subject: input.subject,
        body_text: input.bodyText,
        sanitized_html_key: null,
        has_remote_images: false,
        is_read: true,
        send_attempt: 0,
        sent_at: null,
        pii_erased_at: null,
        tainted: true,
        external_call_key: null,
        error_code: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    // Preserves shared thread isolation: author_only drafts never overwrite shared thread metadata.
    await recomputeThreadMetadata(ctx, mailbox.id, thread.id);

    ctx.audit({
      mailboxId: mailbox.id,
      threadId: thread.id,
      messageId: insertedMsg.id,
      source: input.source,
      aiState: input.aiState,
      draftVisibility: 'author_only',
      tainted: true,
    });

    const draft = zMailDraftSaveResult.parse({
      message: toMessageView(insertedMsg, []),
      threadId: thread.id,
      draftVersion: 1,
      draftContentHash: contentHash,
      draftVisibility: 'author_only',
    });

    const result = zMailAiDraftReplyResult.parse({
      draft,
      cautionNote: input.cautionNote ?? null,
      aiState: input.aiState,
      source: input.source,
      tainted: true,
      draftVisibility: 'author_only',
      humanApprovalRequired: true,
    });

    const erasureState = await loadThreadErasureState(ctx, mailbox.id, thread.id);

    return {
      result,
      requestFingerprint: input.requestFingerprint ?? null,
      erasureState,
      sourceSnapshot,
    };
  },
});

export const aiQueries = [
  mailAiCheckStatus,
  mailAiTriageMeta,
  mailAiTriageSource,
  mailAiUserStatus,
  mailAiIdempotencyReplay,
  mailAiSummarySource,
  mailAiDraftReplySource,
] as const;

export const aiCommands = [
  mailAiTriageApply,
  mailAiSummarizeThread,
  mailAiDraftReply,
] as const;
