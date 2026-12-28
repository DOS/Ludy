// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071, ADR-0049):
// Network-free, AI-free DB read/write commands for Vy email triage, thread summary,
// and author-private tainted reply drafts. Model calls live exclusively in apps/kernel/src/mail-ai.ts
// and apps/kernel/src/mail-worker.ts via @ludy/agent.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  zId,
  zMailAiDraftReplySaveInput,
  zMailAiDraftReplySourceView,
  zMailAiSummaryPersistInput,
  zMailAiSummarySourceView,
  zMailAiTriageApplyInput,
  zMailAiTriageSourceInput,
  zMailAiTriageSourceView,
  zMailDraftSaveResult,
  zMailThreadGetInput,
  type MailAiDraftReplySourceView,
  type MailAiMessageInputView,
  type MailAiSummarySourceView,
  type MailAiTriageSourceView,
  type MailDraftSaveResult,
  type MailMemberRole,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  computeDraftContentHash,
  ensureFolderByKind,
  generateRfcMessageId,
  hasControlChar,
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

async function isMailAiStopped(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  agentId: string | null = null,
): Promise<boolean> {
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
            OR (${agentId}::text IS NOT NULL AND k.scope = 'agent' AND k.target = ${agentId}::text)
          )
      )
    ) AS stopped`.execute(ctx.trx);
  return rows[0]?.stopped === true;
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

async function loadNonDraftThreadMessages(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  mailboxId: string,
  threadId: string,
  limit: number,
): Promise<MailAiMessageInputView[]> {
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

  const ordered = rows.reverse();
  const ids = ordered.map((r) => r.id);
  const attMap = new Map<string, Array<{ filename: string; contentType: string; sizeBytes: number }>>();
  if (ids.length > 0) {
    const attRows = await ctx.trx
      .selectFrom('ludy_mail.message_attachment')
      .select(['message_id', 'filename', 'content_type', 'size_bytes'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailboxId)
      .where('message_id', 'in', ids)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    for (const att of attRows) {
      const list = attMap.get(att.message_id) ?? [];
      list.push({
        filename: att.filename,
        contentType: att.content_type,
        sizeBytes: Number(att.size_bytes),
      });
      attMap.set(att.message_id, list);
    }
  }

  return ordered.map((m) => ({
    direction: m.direction,
    sentAtIso: isoOf(m.sent_at ?? m.created_at),
    from: { email: m.from_address, name: m.from_name ?? null },
    to: parseAddressList(m.to_addresses),
    cc: parseAddressList(m.cc_addresses),
    subject: m.subject,
    bodyText: m.body_text,
    attachments: attMap.get(m.id) ?? [],
  }));
}

// ============================================================================
// Worker / System Queries & Commands (mail-ai-triage)
// ============================================================================

export const mailAiCheckStatus = defineQuery({
  name: 'mail.ai.check_status',
  input: z.strictObject({ agentId: zId.nullable().optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<{ aiStopped: boolean }> => {
    requireSystemMailActor(ctx);
    const aiStopped = await isMailAiStopped(ctx, input.agentId ?? null);
    return { aiStopped };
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

    const spamOrTrash = await ctx.trx
      .selectFrom('ludy_mail.thread_folder as tf')
      .innerJoin('ludy_mail.folder as f', (join) =>
        join
          .onRef('f.org_id', '=', 'tf.org_id')
          .onRef('f.mailbox_id', '=', 'tf.mailbox_id')
          .onRef('f.id', '=', 'tf.folder_id'),
      )
      .select('f.kind')
      .where('tf.org_id', '=', ctx.orgId)
      .where('tf.mailbox_id', '=', mailbox.id)
      .where('tf.thread_id', '=', thread.id)
      .where('f.kind', 'in', ['spam', 'trash'])
      .limit(1)
      .executeTakeFirst();

    if (spamOrTrash) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'spam_or_trash',
        mailboxId: mailbox.id,
        threadId: thread.id,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: thread.subject,
        messages: [],
        candidateLinks: [],
      });
    }

    const messages = await loadNonDraftThreadMessages(ctx, mailbox.id, thread.id, MAX_TRIAGE_MESSAGES);
    if (messages.length === 0) {
      return zMailAiTriageSourceView.parse({
        eligible: false,
        skipReason: 'no_messages',
        mailboxId: mailbox.id,
        threadId: thread.id,
        mailboxScope: mailbox.scope,
        ownerUserId: mailbox.owner_user_id,
        aiStopped: false,
        threadSubject: thread.subject,
        messages: [],
        candidateLinks: [],
      });
    }

    const aiStopped = await isMailAiStopped(ctx);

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

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id', 'has_invoice_candidate', 'is_important'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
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
          .where(sql<boolean>`pg_catalog.lower(a.filename) = ANY(${lowerNames}::text[])`)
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
        ai_updated_at: ctx.now,
        is_important: thread.is_important || input.priority === 'urgent',
        has_invoice_candidate: invoiceFlagged,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('id', '=', thread.id)
      .execute();

    ctx.audit({
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      mode: input.mode,
      category: input.category,
      priority: input.priority,
      intent: input.intent,
      actionItemCount: input.actionItems.length,
      invoiceFlagged,
    });

    return { threadId: thread.id, category: input.category, invoiceFlagged };
  },
});

// ============================================================================
// Interactive User Queries & Commands (summarize_thread, draft_reply)
// ============================================================================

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

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'scope', 'owner_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.mailbox_id)
      .executeTakeFirst();

    if (!mailbox) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy hộp thư');
    }

    const [messages, canWriteThread, vyAllowed, aiStopped] = await Promise.all([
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
      aiStopped,
      messages,
    });
  },
});

export const mailAiSummarizeThread = defineCommand({
  name: 'mail.ai.summarize_thread',
  input: zMailAiSummaryPersistInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<{ threadId: string; summary: string; tainted: true; updatedAt: string }> => {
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

    return {
      threadId: thread.id,
      summary: boundedSummary,
      tainted: true,
      updatedAt: isoOf(ctx.now),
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

    const [messages, vyAllowed, aiStopped] = await Promise.all([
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
      vyAllowed,
      aiStopped,
      messages,
    });
  },
});

export const mailAiDraftReply = defineCommand({
  name: 'mail.ai.draft_reply',
  input: zMailAiDraftReplySaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailDraftSaveResult> => {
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

    // Derive reply recipients & threading headers deterministically from caller-visible non-draft
    // messages in this thread (AI never controls recipients or auto-sends).
    const latestVisible = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select([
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
    const inReplyTo = latestVisible?.rfc_message_id ?? null;
    const referencesIds = [
      ...(latestVisible?.references_ids ?? []),
      ...(inReplyTo ? [inReplyTo] : []),
    ].slice(-100);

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
      referencesIds,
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
        references_ids: referencesIds,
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

    return zMailDraftSaveResult.parse({
      message: toMessageView(insertedMsg, []),
      threadId: thread.id,
      draftVersion: 1,
      draftContentHash: contentHash,
      draftVisibility: 'author_only',
    });
  },
});

export const aiQueries = [
  mailAiCheckStatus,
  mailAiTriageSource,
  mailAiSummarySource,
  mailAiDraftReplySource,
] as const;

export const aiCommands = [
  mailAiTriageApply,
  mailAiSummarizeThread,
  mailAiDraftReply,
] as const;
