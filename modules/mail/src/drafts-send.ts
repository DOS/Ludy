// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071):
// Draft save (R1, author_only default, canonical draft_content_hash), outbound send (R2 human-only,
// 409 DRAFT_CONFLICT, linear-time RFC 5322 validation, external_call crash idempotency), and resend_ambiguous.
import { createHash, randomUUID } from 'node:crypto';
import type { MemberRole } from '@ludy/db';
import {
  MAIL_ATTACHMENTS_MAX_BYTES,
  MAIL_ATTACHMENTS_MAX_COUNT,
  zMailDraftAttachCheckInput,
  zMailDraftAttachCheckResult,
  zMailDraftAttachInput,
  zMailDraftAttachResult,
  zMailDraftDiscardInput,
  zMailDraftDiscardResult,
  zMailDraftSaveInput,
  zMailDraftSaveResult,
  zMailMessageBeginSendInput,
  zMailMessageBeginSendResult,
  zMailMessageRecordSendInput,
  zMailMessageResendAmbiguousInput,
  zMailMessageSendInput,
  zMailMessageSendResult,
  type MailAddress,
  type MailDraftAttachCheckResult,
  type MailDraftAttachResult,
  type MailDraftDiscardResult,
  type MailDraftSaveResult,
  type MailDraftVisibility,
  type MailMessageBeginSendResult,
  type MailMessageSendResult,
} from '@ludy/kernel-contract';
import { sql } from 'kysely';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import {
  NOT_DETACHED_TOMBSTONE,
  parseAddressList,
  recomputeThreadMetadata,
  refreshFolderUnreadCounts,
  requireHumanMailUser,
  requireMailboxAccess,
  requireSystemMailActor,
  scrubSharedDraftOnlyThread,
  toAttachmentView,
  toMessageView,
} from './threads.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const MAIL_MESSAGE_SEND_QUEUED_EVENT = 'mail.message.send_queued';
export const MAIL_MESSAGE_SENT_EVENT = 'mail.message.sent';
export const MAIL_MESSAGE_SEND_AMBIGUOUS_EVENT = 'mail.message.send_ambiguous';
export const MAIL_MESSAGE_SEND_FAILED_EVENT = 'mail.message.send_failed';

const MAX_TOTAL_RECIPIENTS = 100;
const MAX_ATTACHMENTS = MAIL_ATTACHMENTS_MAX_COUNT;
const MAX_ATTACHMENT_TOTAL_BYTES = MAIL_ATTACHMENTS_MAX_BYTES;

const LOCAL_ALLOWED = new Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.!#$%&'*+/=?^_`{|}~-".split(''),
);

export function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isValidRfc5322Email(raw: string): boolean {
  if (raw.length < 3 || raw.length > 254 || raw !== raw.trim() || hasControlChar(raw)) return false;
  const at = raw.indexOf('@');
  if (at <= 0 || at !== raw.lastIndexOf('@') || at >= raw.length - 1) return false;
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  if (local.length === 0 || local.length > 64 || domain.length < 3 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  for (let i = 0; i < local.length; i += 1) {
    if (!LOCAL_ALLOWED.has(local[i]!)) return false;
  }
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-')) return false;
    for (let i = 0; i < label.length; i += 1) {
      const ch = label.charCodeAt(i);
      const ok =
        (ch >= 0x30 && ch <= 0x39) ||
        (ch >= 0x41 && ch <= 0x5a) ||
        (ch >= 0x61 && ch <= 0x7a) ||
        ch === 0x2d;
      if (!ok) return false;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2) return false;
  let allDigits = true;
  for (let i = 0; i < tld.length; i += 1) {
    const ch = tld.charCodeAt(i);
    if (ch < 0x30 || ch > 0x39) {
      allDigits = false;
      break;
    }
  }
  return !allDigits;
}

export function validateAndNormalizeRecipients(
  to: readonly MailAddress[],
  cc: readonly MailAddress[],
  bcc: readonly MailAddress[],
  requireAtLeastOne: boolean,
): {
  to: Array<{ email: string; name: string | null }>;
  cc: Array<{ email: string; name: string | null }>;
  bcc: Array<{ email: string; name: string | null }>;
} {
  const norm = (list: readonly MailAddress[], field: string) => {
    const out: Array<{ email: string; name: string | null }> = [];
    for (const item of list) {
      if (hasControlChar(item.email)) {
        throw new DomainError('MAIL_HEADER_INJECTION', 422, `${field}: địa chỉ email chứa ký tự điều khiển`);
      }
      const email = item.email.trim().toLowerCase();
      if (!isValidRfc5322Email(email)) {
        throw new DomainError('MAIL_INVALID_RECIPIENT', 422, `${field}: địa chỉ email không hợp lệ`);
      }
      let name: string | null = null;
      if (typeof item.name === 'string') {
        if (hasControlChar(item.name)) {
          throw new DomainError('MAIL_HEADER_INJECTION', 422, `${field}: tên người nhận chứa ký tự điều khiển`);
        }
        const trimmed = item.name.trim();
        if (trimmed.length > 200) {
          throw new DomainError('MAIL_INVALID_RECIPIENT', 422, `${field}: tên người nhận quá dài`);
        }
        name = trimmed.length > 0 ? trimmed : null;
      }
      out.push({ email, name });
    }
    return out;
  };

  const nTo = norm(to, 'to');
  const nCc = norm(cc, 'cc');
  const nBcc = norm(bcc, 'bcc');
  const total = nTo.length + nCc.length + nBcc.length;
  if (requireAtLeastOne && total === 0) {
    throw new DomainError('MAIL_RECIPIENT_REQUIRED', 422, 'Cần ít nhất một người nhận để gửi email');
  }
  if (total > MAX_TOTAL_RECIPIENTS) {
    throw new DomainError('MAIL_TOO_MANY_RECIPIENTS', 422, `Tối đa ${MAX_TOTAL_RECIPIENTS} người nhận cho mỗi email`);
  }
  return { to: nTo, cc: nCc, bcc: nBcc };
}

/**
 * Sanitizes an inbound Message-ID token for reply threading (`In-Reply-To` / `References`) without throwing.
 * Returns canonical `<local@domain>` or `null` for any non-conforming/control-char value.
 */
export function sanitizeInboundThreadingHeader(value: string | null | undefined): string | null {
  if (value == null) return null;
  if (hasControlChar(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  const inner = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  const at = inner.indexOf('@');
  if (
    inner.length < 3 ||
    inner.length > 510 ||
    inner.includes('<') ||
    inner.includes('>') ||
    /\s/.test(inner) ||
    at <= 0 ||
    at >= inner.length - 1
  ) {
    return null;
  }
  return `<${inner}>`;
}

/**
 * Guards a caller-supplied reply threading header: hard-rejects CR/LF/NUL control chars (header injection),
 * and cleanly drops non-conforming inbound Message-ID tokens (e.g. missing `@` or whitespace) to `null`
 * so users can always reply to emails sent by non-conforming mailers.
 */
export function sanitizeThreadingHeader(value: string | null | undefined, label: string): string | null {
  if (value == null) return null;
  if (hasControlChar(value)) {
    throw new DomainError('MAIL_HEADER_INJECTION', 422, `${label} chứa ký tự không hợp lệ`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  return sanitizeInboundThreadingHeader(trimmed);
}

function sanitizeThreadingHeaderList(
  values: readonly string[] | null | undefined,
  mode: 'caller' | 'inbound',
  label = 'References',
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values ?? []) {
    const safe =
      mode === 'caller' ? sanitizeThreadingHeader(raw, label) : sanitizeInboundThreadingHeader(raw);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      out.push(safe);
    }
  }
  return out;
}

function assertOrgMailStorageKey(orgId: string, storageKey: string, expectedSha256?: string): void {
  const prefix = `mail/${orgId.toLowerCase()}/`;
  const normalized = storageKey.toLowerCase();
  if (!normalized.startsWith(prefix)) {
    throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa lưu trữ không thuộc tổ chức hiện tại');
  }
  const digest = normalized.slice(prefix.length);
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new DomainError('MAIL_STORAGE_KEY_INVALID', 422, 'Khóa lưu trữ mail không hợp lệ');
  }
  if (expectedSha256 && digest !== expectedSha256.toLowerCase()) {
    throw new DomainError('MAIL_STORAGE_KEY_MISMATCH', 422, 'Khóa lưu trữ không khớp mã băm tệp');
  }
}

export function computeDraftContentHash(payload: {
  mailboxId: string;
  threadId: string;
  to: Array<{ email: string; name: string | null }>;
  cc: Array<{ email: string; name: string | null }>;
  bcc: Array<{ email: string; name: string | null }>;
  subject: string;
  bodyText: string;
  sanitizedHtmlKey: string | null;
  inReplyTo: string | null;
  referencesIds: readonly string[];
  attachments: ReadonlyArray<{ filename: string; contentType: string; sizeBytes: number; sha256: string; storageKey: string }>;
}): string {
  const canonical = JSON.stringify({
    mailboxId: payload.mailboxId.toLowerCase(),
    threadId: payload.threadId.toLowerCase(),
    to: payload.to,
    cc: payload.cc,
    bcc: payload.bcc,
    subject: payload.subject,
    bodyText: payload.bodyText,
    sanitizedHtmlKey: payload.sanitizedHtmlKey,
    inReplyTo: payload.inReplyTo,
    referencesIds: payload.referencesIds,
    attachments: [...payload.attachments]
      .map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
        sizeBytes: a.sizeBytes,
        sha256: a.sha256.toLowerCase(),
        storageKey: a.storageKey.toLowerCase(),
      }))
      .sort((a, b) => a.storageKey.localeCompare(b.storageKey) || a.filename.localeCompare(b.filename)),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function generateRfcMessageId(fromAddress: string): string {
  const at = fromAddress.indexOf('@');
  const rawDomain = at > 0 ? fromAddress.slice(at + 1).toLowerCase() : 'ludy.local';
  const domain = /^[a-z0-9.-]+$/.test(rawDomain) ? rawDomain : 'ludy.local';
  return `<${randomUUID()}@${domain}>`;
}

export async function ensureFolderByKind(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  mailboxId: string,
  kind: 'drafts' | 'sent',
): Promise<string> {
  const existing = await ctx.trx
    .selectFrom('ludy_mail.folder')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('mailbox_id', '=', mailboxId)
    .where('kind', '=', kind)
    .orderBy('sort_order', 'asc')
    .executeTakeFirst();
  if (existing) return existing.id;

  const meta =
    kind === 'drafts'
      ? { providerFolderId: 'DRAFTS', name: 'Drafts', sortOrder: 30 }
      : { providerFolderId: 'SENT', name: 'Sent', sortOrder: 20 };
  const inserted = await ctx.trx
    .insertInto('ludy_mail.folder')
    .values({
      org_id: ctx.orgId,
      mailbox_id: mailboxId,
      kind,
      name: meta.name,
      provider_folder_id: meta.providerFolderId,
      sort_order: meta.sortOrder,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

// ============================================================================
// Commands
// ============================================================================

export const mailDraftSave = defineCommand({
  name: 'mail.draft.save',
  input: zMailDraftSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailDraftSaveResult> => {
    const { mailbox, userId } = await requireMailboxAccess(ctx, input.mailboxId, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }
    if (hasControlChar(input.subject)) {
      throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tiêu đề thư chứa ký tự điều khiển không hợp lệ');
    }

    const recipients = validateAndNormalizeRecipients(
      input.toAddresses,
      input.ccAddresses,
      input.bccAddresses,
      false,
    );
    const inReplyTo = sanitizeThreadingHeader(input.inReplyTo, 'In-Reply-To');
    const referencesIds = sanitizeThreadingHeaderList(input.referencesIds, 'caller', 'References');

    if (input.sanitizedHtmlKey) {
      assertOrgMailStorageKey(ctx.orgId, input.sanitizedHtmlKey);
      // Security: a draft may only reference a sanitized HTML blob already stored on a message in this same mailbox
      // (produced by apps/extract mail_mime), preventing cross-mailbox blob reads or unsanitized attachment smuggling.
      const htmlOwned = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('sanitized_html_key', '=', input.sanitizedHtmlKey.toLowerCase())
        .limit(1)
        .executeTakeFirst();
      if (!htmlOwned) {
        throw new DomainError(
          'MAIL_STORAGE_KEY_FORBIDDEN',
          403,
          'Nội dung HTML bản nháp phải thuộc tệp đã được làm sạch trong cùng hộp thư',
        );
      }
    }

    let resolvedAttachments:
      | Array<{
          filename: string;
          contentType: string;
          sizeBytes: number;
          sha256: string;
          storageKey: string;
          isInline: boolean;
          contentId: string | null;
        }>
      | undefined;

    if (input.attachments !== undefined) {
      if (input.attachments.length > MAX_ATTACHMENTS) {
        throw new DomainError('MAIL_TOO_MANY_ATTACHMENTS', 422, `Mỗi thư chỉ được đính kèm tối đa ${MAX_ATTACHMENTS} tệp`);
      }
      resolvedAttachments = [];
      let totalBytes = 0;
      for (const att of input.attachments) {
        assertOrgMailStorageKey(ctx.orgId, att.storageKey, att.sha256);
        const keyLower = att.storageKey.toLowerCase();
        const shaLower = att.sha256.toLowerCase();
        const inMailbox = await ctx.trx
          .selectFrom('ludy_mail.message_attachment')
          .select(['id', 'size_bytes'])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('storage_key', '=', keyLower)
          .where('sha256', '=', shaLower)
          .limit(1)
          .executeTakeFirst();
        if (!inMailbox) {
          throw new DomainError(
            'MAIL_STORAGE_KEY_FORBIDDEN',
            403,
            'Tệp đính kèm không thuộc hộp thư hiện tại',
          );
        }
        const authoritativeSizeBytes = Number(inMailbox.size_bytes);
        if (
          !Number.isSafeInteger(authoritativeSizeBytes) ||
          authoritativeSizeBytes < 0 ||
          authoritativeSizeBytes > MAX_ATTACHMENT_TOTAL_BYTES
        ) {
          throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
        }
        totalBytes += authoritativeSizeBytes;
        if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
          throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
        }
        resolvedAttachments.push({
          filename: att.filename,
          contentType: att.contentType,
          sizeBytes: authoritativeSizeBytes,
          sha256: shaLower,
          storageKey: keyLower,
          isInline: att.isInline ?? false,
          contentId: att.contentId ?? null,
        });
      }
    }

    const draftsFolderId = await ensureFolderByKind(ctx, mailbox.id, 'drafts');

    if (input.messageId) {
      const existing = await ctx.trx
        .selectFrom('ludy_mail.message')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', '=', input.messageId)
        .forUpdate()
        .executeTakeFirst();

      if (!existing) {
        throw new DomainError('MAIL_DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp');
      }
      if (existing.status !== 'draft') {
        throw new DomainError('DRAFT_CONFLICT', 409, 'Bản nháp đã được đưa vào hàng đợi hoặc đã gửi');
      }
      if (existing.draft_visibility === 'author_only' && existing.draft_author_user_id !== userId) {
        throw new DomainError('FORBIDDEN', 403, 'Không có quyền sửa bản nháp riêng của thành viên khác');
      }
      if (input.expectedDraftVersion !== undefined && existing.draft_version !== input.expectedDraftVersion) {
        throw new DomainError('DRAFT_CONFLICT', 409, 'Bản nháp đã bị thay đổi bởi phiên khác; vui lòng tải lại');
      }

      const nextVisibility: MailDraftVisibility = input.draftVisibility ?? existing.draft_visibility;
      // Taking a shared draft back hides it from everyone but its author, so only the author may (#13987).
      if (
        existing.draft_visibility === 'shared' &&
        nextVisibility === 'author_only' &&
        existing.draft_author_user_id !== userId
      ) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người viết mới đặt lại bản nháp chung thành riêng tư được');
      }
      const nextSanitizedHtmlKey =
        input.sanitizedHtmlKey === undefined ? existing.sanitized_html_key : input.sanitizedHtmlKey;
      const nextHasRemoteImages = input.hasRemoteImages ?? existing.has_remote_images;
      const nextVersion = existing.draft_version + 1;

      if (resolvedAttachments !== undefined) {
        await ctx.trx
          .deleteFrom('ludy_mail.message_attachment')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('message_id', '=', existing.id)
          .execute();
        for (const att of resolvedAttachments) {
          await ctx.trx
            .insertInto('ludy_mail.message_attachment')
            .values({
              org_id: ctx.orgId,
              mailbox_id: mailbox.id,
              message_id: existing.id,
              filename: att.filename,
              content_type: att.contentType,
              size_bytes: String(att.sizeBytes),
              sha256: att.sha256,
              storage_key: att.storageKey,
              is_inline: att.isInline,
              content_id: att.contentId,
              invoice_candidate: false,
              created_at: ctx.now,
            })
            .execute();
        }
      }

      const attRows = await ctx.trx
        .selectFrom('ludy_mail.message_attachment')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('message_id', '=', existing.id)
        .orderBy('created_at', 'asc')
        .execute();

      const nextHash = computeDraftContentHash({
        mailboxId: mailbox.id,
        threadId: existing.thread_id,
        to: recipients.to,
        cc: recipients.cc,
        bcc: recipients.bcc,
        subject: input.subject,
        bodyText: input.bodyText,
        sanitizedHtmlKey: nextSanitizedHtmlKey,
        inReplyTo,
        referencesIds,
        attachments: attRows.map((a) => ({
          filename: a.filename,
          contentType: a.content_type,
          sizeBytes: Number(a.size_bytes),
          sha256: a.sha256,
          storageKey: a.storage_key,
        })),
      });

      const updated = await ctx.trx
        .updateTable('ludy_mail.message')
        .set({
          // A draft started before the sender name changed goes out under the current name (#13645).
          from_name: mailbox.display_name,
          to_addresses: JSON.stringify(recipients.to),
          cc_addresses: JSON.stringify(recipients.cc),
          bcc_addresses: JSON.stringify(recipients.bcc),
          subject: input.subject,
          body_text: input.bodyText,
          sanitized_html_key: nextSanitizedHtmlKey,
          has_remote_images: nextHasRemoteImages,
          in_reply_to: inReplyTo,
          references_ids: referencesIds,
          draft_visibility: nextVisibility,
          draft_version: nextVersion,
          draft_content_hash: nextHash,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();

      // On a shared -> author_only transition in a shared mailbox, perform a full scrub (flags, labels,
      // and non-Drafts folder links) if no non-private message remains visible to the caller (#13989).
      // Subsequent saves/attaches rely on recomputeThreadMetadata, which preserves flags/labels/folders
      // while keeping private_draft_author_user_id NULL.
      if (
        mailbox.scope === 'shared' &&
        existing.draft_visibility === 'shared' &&
        nextVisibility === 'author_only'
      ) {
        await ctx.trx
          .selectFrom('ludy_mail.thread')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('id', '=', existing.thread_id)
          .forUpdate()
          .executeTakeFirst();
        const visible = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select(
            sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE} AND (status <> 'draft' OR draft_visibility = 'shared'))::int`.as(
              'for_everyone',
            ),
          )
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('thread_id', '=', existing.thread_id)
          .executeTakeFirstOrThrow();
        if (visible.for_everyone === 0) {
          await scrubSharedDraftOnlyThread(ctx, mailbox.id, existing.thread_id, draftsFolderId);
          await refreshFolderUnreadCounts(ctx, mailbox.id);
        } else {
          await recomputeThreadMetadata(ctx, mailbox.id, existing.thread_id);
        }
      } else {
        await recomputeThreadMetadata(ctx, mailbox.id, existing.thread_id);
      }

      ctx.audit({
        mailboxId: mailbox.id,
        threadId: existing.thread_id,
        messageId: updated.id,
        draftVersion: nextVersion,
        draftVisibility: nextVisibility,
      });

      return zMailDraftSaveResult.parse({
        message: toMessageView(updated, attRows.map(toAttachmentView)),
        threadId: existing.thread_id,
        draftVersion: nextVersion,
        draftContentHash: nextHash,
        draftVisibility: nextVisibility,
      });
    }

    // Create new draft (default visibility: 'author_only').
    const draftVisibility: MailDraftVisibility = input.draftVisibility ?? 'author_only';
    let threadId = input.threadId ?? null;

    if (threadId) {
      const existingThread = await ctx.trx
        .selectFrom('ludy_mail.thread')
        .select(['id', 'mailbox_id'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', '=', threadId)
        .forUpdate()
        .executeTakeFirst();
      if (!existingThread) {
        throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email để trả lời');
      }
    } else {
      const createdThread = await ctx.trx
        .insertInto('ludy_mail.thread')
        .values({
          org_id: ctx.orgId,
          mailbox_id: mailbox.id,
          provider_thread_id: `draft:${randomUUID()}`,
          subject: input.subject.slice(0, 1000),
          snippet: input.bodyText.replace(/\s+/g, ' ').trim().slice(0, 600),
          participants: JSON.stringify([{ email: mailbox.email_address, name: mailbox.display_name }]),
          last_message_at: ctx.now,
          message_count: 1,
          unread_count: 0,
          is_flagged: false,
          is_important: false,
          is_important_cleared_at: null,
          has_attachments: (input.attachments?.length ?? 0) > 0,
          has_invoice_candidate: false,
          labels: [],
          private_draft_author_user_id: draftVisibility === 'author_only' ? userId : null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      threadId = createdThread.id;
    }

    // Ensure the Drafts folder link exists for both newly created draft threads and reply drafts added to an existing thread.
    await ctx.trx
      .insertInto('ludy_mail.thread_folder')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailbox.id,
        folder_id: draftsFolderId,
        thread_id: threadId,
        last_message_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doNothing())
      .execute();

    const attachments = resolvedAttachments ?? [];
    const contentHash = computeDraftContentHash({
      mailboxId: mailbox.id,
      threadId,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject: input.subject,
      bodyText: input.bodyText,
      sanitizedHtmlKey: input.sanitizedHtmlKey ?? null,
      inReplyTo,
      referencesIds,
      attachments,
    });

    const insertedMsg = await ctx.trx
      .insertInto('ludy_mail.message')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailbox.id,
        thread_id: threadId,
        folder_id: draftsFolderId,
        provider_message_id: null,
        rfc_message_id: generateRfcMessageId(mailbox.email_address),
        in_reply_to: inReplyTo,
        references_ids: referencesIds,
        direction: 'outbound',
        status: 'draft',
        draft_author_user_id: userId,
        draft_visibility: draftVisibility,
        draft_version: 1,
        draft_content_hash: contentHash,
        from_address: mailbox.email_address,
        from_name: mailbox.display_name,
        to_addresses: JSON.stringify(recipients.to),
        cc_addresses: JSON.stringify(recipients.cc),
        bcc_addresses: JSON.stringify(recipients.bcc),
        subject: input.subject,
        body_text: input.bodyText,
        sanitized_html_key: input.sanitizedHtmlKey ?? null,
        has_remote_images: input.hasRemoteImages ?? false,
        is_read: true,
        send_attempt: 0,
        sent_at: null,
        pii_erased_at: null,
        tainted: false,
        external_call_key: null,
        error_code: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const attViews = [];
    for (const att of attachments) {
      const insertedAtt = await ctx.trx
        .insertInto('ludy_mail.message_attachment')
        .values({
          org_id: ctx.orgId,
          mailbox_id: mailbox.id,
          message_id: insertedMsg.id,
          filename: att.filename,
          content_type: att.contentType,
          size_bytes: String(att.sizeBytes),
          sha256: att.sha256.toLowerCase(),
          storage_key: att.storageKey.toLowerCase(),
          is_inline: att.isInline ?? false,
          content_id: att.contentId ?? null,
          invoice_candidate: false,
          created_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      attViews.push(toAttachmentView(insertedAtt));
    }

    // Recomputes thread metadata strictly preserving author_only isolation:
    // if attached to an existing shared thread, shared thread subject/snippet/participants remain UNCHANGED;
    // in a shared draft-only thread not owned solely by the caller, private_draft_author_user_id stays NULL (#13989).
    await recomputeThreadMetadata(ctx, mailbox.id, threadId);

    ctx.audit({
      mailboxId: mailbox.id,
      threadId,
      messageId: insertedMsg.id,
      draftVersion: 1,
      draftVisibility,
    });

    return zMailDraftSaveResult.parse({
      message: toMessageView(insertedMsg, attViews),
      threadId,
      draftVersion: 1,
      draftContentHash: contentHash,
      draftVisibility,
    });
  },
});

export const mailMessageSend = defineCommand({
  name: 'mail.message.send',
  input: zMailMessageSendInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailMessageSendResult> => {
    // Hard-refuse agents, MCP callers, and workers: only an interactive human user can send mail.
    const { userId } = requireHumanMailUser(ctx);

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();

    if (!msg) {
      throw new DomainError('MAIL_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy bản nháp cần gửi');
    }

    const { mailbox } = await requireMailboxAccess(ctx, msg.mailbox_id, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động để gửi thư');
    }
    if (msg.status !== 'draft') {
      throw new DomainError('DRAFT_CONFLICT', 409, 'Email này không còn ở trạng thái bản nháp');
    }
    if (msg.draft_visibility === 'author_only' && msg.draft_author_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả mới được gửi bản nháp riêng');
    }
    if (
      msg.draft_version !== input.expectedDraftVersion ||
      msg.draft_content_hash !== input.expectedContentHash
    ) {
      throw new DomainError(
        'DRAFT_CONFLICT',
        409,
        'Bản nháp đã thay đổi kể từ lần xem gần nhất; vui lòng kiểm tra lại trước khi gửi',
      );
    }

    if (hasControlChar(msg.subject)) {
      throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tiêu đề thư chứa ký tự điều khiển không hợp lệ');
    }
    validateAndNormalizeRecipients(
      parseAddressList(msg.to_addresses),
      parseAddressList(msg.cc_addresses),
      parseAddressList(msg.bcc_addresses),
      true,
    );
    sanitizeThreadingHeader(msg.in_reply_to, 'In-Reply-To');
    sanitizeThreadingHeaderList(msg.references_ids, 'caller', 'References');
    if (msg.sanitized_html_key) {
      assertOrgMailStorageKey(ctx.orgId, msg.sanitized_html_key);
    }

    const attachments = await ctx.trx
      .selectFrom('ludy_mail.message_attachment')
      .select(['id', 'size_bytes', 'sha256', 'storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('message_id', '=', msg.id)
      .execute();

    if (attachments.length > MAX_ATTACHMENTS) {
      throw new DomainError('MAIL_TOO_MANY_ATTACHMENTS', 422, `Mỗi thư chỉ được đính kèm tối đa ${MAX_ATTACHMENTS} tệp`);
    }
    let totalBytes = 0;
    for (const att of attachments) {
      assertOrgMailStorageKey(ctx.orgId, att.storage_key, att.sha256);
      totalBytes += Number(att.size_bytes);
      if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
      }
    }

    const sendAttempt = msg.send_attempt + 1;
    const externalCallKey = `mail_send:${msg.id}:${sendAttempt}`;
    const rfcMessageId = msg.rfc_message_id ?? generateRfcMessageId(mailbox.email_address);

    await ctx.trx
      .updateTable('ludy_mail.message')
      .set({
        status: 'queued',
        send_attempt: sendAttempt,
        external_call_key: externalCallKey,
        rfc_message_id: rfcMessageId,
        error_code: null,
        is_read: true,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', msg.id)
      .execute();

    // Once queued for outbound send, the message leaves draft state and becomes visible to mailbox readers.
    await recomputeThreadMetadata(ctx, mailbox.id, msg.thread_id);

    await ctx.emit(MAIL_MESSAGE_SEND_QUEUED_EVENT, {
      messageId: msg.id,
      mailboxId: mailbox.id,
      externalCallKey,
      sendAttempt,
    });

    ctx.audit({
      messageId: msg.id,
      mailboxId: mailbox.id,
      threadId: msg.thread_id,
      externalCallKey,
      sendAttempt,
    });

    return zMailMessageSendResult.parse({
      messageId: msg.id,
      threadId: msg.thread_id,
      status: 'queued',
      externalCallKey,
      rfcMessageId,
      sendAttempt,
    });
  },
});

export const mailMessageResendAmbiguous = defineCommand({
  name: 'mail.message.resend_ambiguous',
  input: zMailMessageResendAmbiguousInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailMessageSendResult> => {
    // Explicit human-only R2 re-send for messages left in `ambiguous` state after a worker crash.
    requireHumanMailUser(ctx);

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();

    if (!msg) {
      throw new DomainError('MAIL_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy email');
    }
    const { mailbox } = await requireMailboxAccess(ctx, msg.mailbox_id, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }
    if (msg.pii_erased_at !== null) {
      throw new DomainError(
        'DRAFT_CONFLICT',
        409,
        'Email này đã bị xóa dữ liệu cá nhân và không thể gửi lại',
      );
    }
    if (msg.status !== 'ambiguous' || msg.send_attempt !== input.expectedSendAttempt) {
      throw new DomainError(
        'DRAFT_CONFLICT',
        409,
        'Chỉ có thể gửi lại thủ công các email đang ở trạng thái chưa rõ kết quả (ambiguous)',
      );
    }

    const nextAttempt = msg.send_attempt + 1;
    const externalCallKey = `mail_send:${msg.id}:${nextAttempt}`;
    const rfcMessageId = generateRfcMessageId(mailbox.email_address);

    await ctx.trx
      .updateTable('ludy_mail.message')
      .set({
        status: 'queued',
        send_attempt: nextAttempt,
        external_call_key: externalCallKey,
        rfc_message_id: rfcMessageId,
        error_code: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', msg.id)
      .execute();

    await ctx.emit(MAIL_MESSAGE_SEND_QUEUED_EVENT, {
      messageId: msg.id,
      mailboxId: mailbox.id,
      externalCallKey,
      sendAttempt: nextAttempt,
    });

    ctx.audit({
      messageId: msg.id,
      mailboxId: mailbox.id,
      threadId: msg.thread_id,
      externalCallKey,
      sendAttempt: nextAttempt,
      resendFromAmbiguous: true,
    });

    return zMailMessageSendResult.parse({
      messageId: msg.id,
      threadId: msg.thread_id,
      status: 'queued',
      externalCallKey,
      rfcMessageId,
      sendAttempt: nextAttempt,
    });
  },
});

export const mailMessageBeginSend = defineCommand({
  name: 'mail.message.begin_send',
  input: zMailMessageBeginSendInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<MailMessageBeginSendResult> => {
    requireSystemMailActor(ctx);

    const empty = (action: 'noop'): MailMessageBeginSendResult =>
      zMailMessageBeginSendResult.parse({
        action,
        messageId: input.messageId,
        mailboxId: null,
        threadId: null,
        providerThreadId: null,
        externalCallKey: null,
        sendAttempt: 0,
        rfcMessageId: null,
        inReplyTo: null,
        referencesIds: [],
        fromAddress: null,
        fromName: null,
        toAddresses: [],
        ccAddresses: [],
        bccAddresses: [],
        subject: '',
        bodyText: '',
        sanitizedHtmlKey: null,
        attachments: [],
      });

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();

    if (!msg || !msg.external_call_key) return empty('noop');
    if (msg.status !== 'queued' && msg.status !== 'sending') return empty('noop');

    const priorCall = await ctx.trx
      .selectFrom('ludy_kernel.external_call')
      .select(['id', 'state', 'external_ref', 'calls'])
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', msg.external_call_key)
      .forUpdate()
      .executeTakeFirst();

    if (priorCall && priorCall.state === 'succeeded') {
      await ctx.trx
        .updateTable('ludy_mail.message')
        .set({
          status: 'sent',
          provider_message_id: priorCall.external_ref ?? msg.provider_message_id,
          sent_at: msg.sent_at ?? ctx.now,
          error_code: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', msg.id)
        .execute();
      return empty('noop');
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select('provider_thread_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', msg.thread_id)
      .executeTakeFirst();

    const attRows = await ctx.trx
      .selectFrom('ludy_mail.message_attachment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', msg.mailbox_id)
      .where('message_id', '=', msg.id)
      .orderBy('created_at', 'asc')
      .execute();

    // Crash-safe idempotency: if a prior worker already recorded `state = 'started'` for this
    // `mail_send:<message_id>:<attempt>` key, NEVER send again! Only reconcile by Message-ID
    // (or mark `ambiguous` when provider lookup is unsupported/not found).
    if (priorCall && priorCall.state === 'started') {
      await ctx.trx
        .updateTable('ludy_mail.message')
        .set({ status: 'sending', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', msg.id)
        .execute();

      ctx.audit({ messageId: msg.id, externalCallKey: msg.external_call_key, action: 'reconcile_only' });
      return zMailMessageBeginSendResult.parse({
        action: 'reconcile_only',
        messageId: msg.id,
        mailboxId: msg.mailbox_id,
        threadId: msg.thread_id,
        providerThreadId: thread?.provider_thread_id?.startsWith('draft:') ? null : (thread?.provider_thread_id ?? null),
        externalCallKey: msg.external_call_key,
        sendAttempt: msg.send_attempt,
        rfcMessageId: msg.rfc_message_id,
        inReplyTo: sanitizeInboundThreadingHeader(msg.in_reply_to),
        referencesIds: sanitizeThreadingHeaderList(msg.references_ids, 'inbound'),
        fromAddress: msg.from_address,
        fromName: msg.from_name,
        toAddresses: parseAddressList(msg.to_addresses),
        ccAddresses: parseAddressList(msg.cc_addresses),
        bccAddresses: parseAddressList(msg.bcc_addresses),
        subject: msg.subject,
        bodyText: msg.body_text,
        sanitizedHtmlKey: msg.sanitized_html_key,
        attachments: attRows.map(toAttachmentView),
      });
    }

    if (priorCall && (priorCall.state === 'ambiguous' || priorCall.state === 'failed')) {
      return empty('noop');
    }

    // Defense-in-depth PDPL erasure guard: never transmit a message whose personal data was erased.
    if (msg.pii_erased_at !== null) {
      await ctx.trx
        .updateTable('ludy_mail.message')
        .set({
          status: 'failed',
          error_code: 'DRAFT_CONFLICT',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', msg.id)
        .execute();
      ctx.audit({ messageId: msg.id, externalCallKey: msg.external_call_key, action: 'noop', piiErased: true });
      return empty('noop');
    }

    // First attempt for this external_call_key: claim `started` inside the transaction BEFORE any provider call.
    const rawHash =
      msg.draft_content_hash ?? createHash('sha256').update(msg.external_call_key, 'utf8').digest('hex');
    const requestHash = rawHash.startsWith('sha256:') ? rawHash : `sha256:${rawHash}`;

    await ctx.trx
      .insertInto('ludy_kernel.external_call')
      .values({
        org_id: ctx.orgId,
        key: msg.external_call_key,
        module: 'mail',
        target: 'mail_send',
        step: 'send',
        retry_safety: 'reconcile_only',
        request_hash: requestHash,
        state: 'started',
        calls: 1,
        started_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    await ctx.trx
      .updateTable('ludy_mail.message')
      .set({ status: 'sending', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', msg.id)
      .execute();

    ctx.audit({ messageId: msg.id, externalCallKey: msg.external_call_key, action: 'send' });

    return zMailMessageBeginSendResult.parse({
      action: 'send',
      messageId: msg.id,
      mailboxId: msg.mailbox_id,
      threadId: msg.thread_id,
      providerThreadId: thread?.provider_thread_id?.startsWith('draft:') ? null : (thread?.provider_thread_id ?? null),
      externalCallKey: msg.external_call_key,
      sendAttempt: msg.send_attempt,
      rfcMessageId: msg.rfc_message_id,
      inReplyTo: sanitizeInboundThreadingHeader(msg.in_reply_to),
      referencesIds: sanitizeThreadingHeaderList(msg.references_ids, 'inbound'),
      fromAddress: msg.from_address,
      fromName: msg.from_name,
      toAddresses: parseAddressList(msg.to_addresses),
      ccAddresses: parseAddressList(msg.cc_addresses),
      bccAddresses: parseAddressList(msg.bcc_addresses),
      subject: msg.subject,
      bodyText: msg.body_text,
      sanitizedHtmlKey: msg.sanitized_html_key,
      attachments: attRows.map(toAttachmentView),
    });
  },
});

export const mailMessageRecordSend = defineCommand({
  name: 'mail.message.record_send',
  input: zMailMessageRecordSendInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  runsWhenOff: 'Recording the outcome of an in-flight mail send must succeed even if Mail is turned off.',
  handler: async (ctx, input): Promise<{ messageId: string; status: 'sent' | 'ambiguous' | 'failed' }> => {
    requireSystemMailActor(ctx);

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();

    if (!msg) {
      throw new DomainError('MAIL_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy email');
    }

    const callState = input.outcome === 'sent' ? 'succeeded' : input.outcome;
    // external_call_finished CHECK requires finished_at IS NOT NULL iff state IN ('succeeded', 'failed').
    const callFinishedAt = callState === 'succeeded' || callState === 'failed' ? ctx.now : null;
    const updatedCall = await ctx.trx
      .updateTable('ludy_kernel.external_call')
      .set({
        state: callState,
        external_ref: input.providerMessageId ?? null,
        error_code: input.errorCode ?? null,
        finished_at: callFinishedAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', input.externalCallKey)
      .where('state', '=', 'started')
      .returning(['id', 'state'])
      .executeTakeFirst();

    // Prevent a stale attempt (e.g. attempt 1 finishing late after resend_ambiguous bumped attempt 2)
    // from overwriting the current attempt's state on ludy_mail.message.
    if (
      msg.external_call_key !== input.externalCallKey ||
      (msg.status !== 'sending' && msg.status !== 'queued')
    ) {
      const safeStatus =
        msg.status === 'sent' || msg.status === 'ambiguous' || msg.status === 'failed'
          ? msg.status
          : input.outcome;
      return { messageId: msg.id, status: safeStatus };
    }

    // Defense-in-depth: if external_call was not in 'started' (0 rows updated), inspect its
    // authoritative state before mutating ludy_mail.message so a late 'ambiguous'/'failed'
    // record_send can never downgrade an already-'succeeded' call, and a missing/terminal
    // external_call can never mark the message 'sent'.
    let effectiveOutcome: 'sent' | 'ambiguous' | 'failed' = input.outcome;
    let effectiveProviderMessageId = input.providerMessageId ?? msg.provider_message_id;
    if (!updatedCall) {
      const existingCall = await ctx.trx
        .selectFrom('ludy_kernel.external_call')
        .select(['state', 'external_ref'])
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', input.externalCallKey)
        .executeTakeFirst();
      const existingState = existingCall?.state;
      if (existingState === 'succeeded') {
        effectiveOutcome = 'sent';
        effectiveProviderMessageId =
          existingCall?.external_ref ?? input.providerMessageId ?? msg.provider_message_id;
      } else if (existingState === 'failed' || existingState === 'ambiguous') {
        return { messageId: msg.id, status: existingState };
      } else {
        throw new DomainError(
          'DRAFT_CONFLICT',
          409,
          'Không tìm thấy bản ghi gọi gửi email tương ứng để cập nhật kết quả',
        );
      }
    }

    let nextFolderId = msg.folder_id;
    if (effectiveOutcome === 'sent') {
      nextFolderId = await ensureFolderByKind(ctx, msg.mailbox_id, 'sent');
    }

    const sentAt =
      effectiveOutcome === 'sent' ? (input.sentAt ? new Date(input.sentAt) : ctx.now) : msg.sent_at;

    await ctx.trx
      .updateTable('ludy_mail.message')
      .set({
        status: effectiveOutcome,
        folder_id: nextFolderId,
        provider_message_id: effectiveProviderMessageId,
        error_code: effectiveOutcome === 'sent' ? null : (input.errorCode ?? null),
        sent_at: sentAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', msg.id)
      .execute();

    if (effectiveOutcome === 'sent') {
      await ctx.trx
        .insertInto('ludy_mail.thread_folder')
        .values({
          org_id: ctx.orgId,
          mailbox_id: msg.mailbox_id,
          folder_id: nextFolderId,
          thread_id: msg.thread_id,
          last_message_at: sentAt ?? ctx.now,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
            last_message_at: sentAt ?? ctx.now,
          }),
        )
        .execute();

      // If no other drafts remain on this thread, detach it from the Drafts folder.
      const remainingDraft = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', msg.mailbox_id)
        .where('thread_id', '=', msg.thread_id)
        .where('status', '=', 'draft')
        .limit(1)
        .executeTakeFirst();
      if (!remainingDraft) {
        const draftsFolder = await ctx.trx
          .selectFrom('ludy_mail.folder')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', msg.mailbox_id)
          .where('kind', '=', 'drafts')
          .limit(1)
          .executeTakeFirst();
        if (draftsFolder) {
          await ctx.trx
            .deleteFrom('ludy_mail.thread_folder')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', msg.mailbox_id)
            .where('folder_id', '=', draftsFolder.id)
            .where('thread_id', '=', msg.thread_id)
            .execute();
        }
      }

      if (input.providerThreadId) {
        const thread = await ctx.trx
          .selectFrom('ludy_mail.thread')
          .select(['id', 'provider_thread_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', msg.thread_id)
          .executeTakeFirst();
        if (thread?.provider_thread_id.startsWith('draft:')) {
          const collision = await ctx.trx
            .selectFrom('ludy_mail.thread')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', msg.mailbox_id)
            .where('provider_thread_id', '=', input.providerThreadId)
            .executeTakeFirst();
          if (!collision) {
            await ctx.trx
              .updateTable('ludy_mail.thread')
              .set({ provider_thread_id: input.providerThreadId, updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', msg.thread_id)
              .execute();
          }
        }
      }

      await recomputeThreadMetadata(ctx, msg.mailbox_id, msg.thread_id);
      await refreshFolderUnreadCounts(ctx, msg.mailbox_id);
      await ctx.emit(MAIL_MESSAGE_SENT_EVENT, {
        messageId: msg.id,
        mailboxId: msg.mailbox_id,
        threadId: msg.thread_id,
        providerMessageId: effectiveProviderMessageId ?? null,
      });
    } else if (effectiveOutcome === 'ambiguous') {
      await ctx.emit(MAIL_MESSAGE_SEND_AMBIGUOUS_EVENT, {
        messageId: msg.id,
        mailboxId: msg.mailbox_id,
        threadId: msg.thread_id,
        externalCallKey: input.externalCallKey,
        errorCode: input.errorCode ?? 'SEND_OUTCOME_AMBIGUOUS',
      });
    } else {
      await ctx.emit(MAIL_MESSAGE_SEND_FAILED_EVENT, {
        messageId: msg.id,
        mailboxId: msg.mailbox_id,
        threadId: msg.thread_id,
        externalCallKey: input.externalCallKey,
        errorCode: input.errorCode ?? 'SEND_FAILED',
      });
    }

    ctx.audit({
      messageId: msg.id,
      mailboxId: msg.mailbox_id,
      externalCallKey: input.externalCallKey,
      outcome: effectiveOutcome,
      providerMessageId: effectiveProviderMessageId ?? null,
      errorCode: effectiveOutcome === 'sent' ? null : (input.errorCode ?? null),
    });

    return { messageId: msg.id, status: effectiveOutcome };
  },
});

function assertDraftTakesFiles(
  draft: { status: string; draft_visibility: string; draft_author_user_id: string | null; draft_version: number },
  userId: string,
  expectedDraftVersion: number | undefined,
): void {
  if (draft.status !== 'draft') {
    throw new DomainError('DRAFT_CONFLICT', 409, 'Bản nháp đã được đưa vào hàng đợi hoặc đã gửi');
  }
  if (draft.draft_visibility === 'author_only' && draft.draft_author_user_id !== userId) {
    throw new DomainError('FORBIDDEN', 403, 'Không có quyền sửa bản nháp riêng của thành viên khác');
  }
  if (expectedDraftVersion !== undefined && draft.draft_version !== expectedDraftVersion) {
    throw new DomainError('DRAFT_CONFLICT', 409, 'Bản nháp đã bị thay đổi bởi phiên khác; vui lòng tải lại');
  }
}

/**
 * Asked before the upload route reads a file (#14033), so a refused file is neither read nor stored. It locks nothing:
 * mail.draft.attach checks all of it again.
 */
export const mailDraftAttachCheck = defineQuery({
  name: 'mail.draft.attach_check',
  input: zMailDraftAttachCheckInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailDraftAttachCheckResult> => {
    requireHumanMailUser(ctx);
    const draft = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['id', 'mailbox_id', 'status', 'draft_visibility', 'draft_author_user_id', 'draft_version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    if (!draft) {
      throw new DomainError('MAIL_DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp');
    }
    const { mailbox, userId } = await requireMailboxAccess(ctx, draft.mailbox_id, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }
    assertDraftTakesFiles(draft, userId, input.expectedDraftVersion);

    const held = await ctx.trx
      .selectFrom('ludy_mail.message_attachment')
      .select([
        sql<number>`pg_catalog.count(*)::int`.as('files'),
        sql<string>`COALESCE(pg_catalog.sum(size_bytes), 0)::text`.as('bytes'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('message_id', '=', draft.id)
      .executeTakeFirstOrThrow();
    if (held.files >= MAX_ATTACHMENTS) {
      throw new DomainError('MAIL_TOO_MANY_ATTACHMENTS', 422, `Mỗi thư chỉ được đính kèm tối đa ${MAX_ATTACHMENTS} tệp`);
    }
    const remainingBytes = MAX_ATTACHMENT_TOTAL_BYTES - Number(held.bytes);
    if (remainingBytes < 1) {
      throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
    }
    return zMailDraftAttachCheckResult.parse({ mailboxId: mailbox.id, remainingBytes });
  },
});

export const mailDraftAttach = defineCommand({
  name: 'mail.draft.attach',
  input: zMailDraftAttachInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailDraftAttachResult> => {
    const { mailbox, userId } = await requireMailboxAccess(ctx, input.mailboxId, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động');
    }
    if (hasControlChar(input.filename) || hasControlChar(input.contentType)) {
      throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tên hoặc định dạng tệp đính kèm chứa ký tự không hợp lệ');
    }
    assertOrgMailStorageKey(ctx.orgId, input.storageKey, input.sha256);

    const existing = await ctx.trx
      .selectFrom('ludy_mail.message')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('MAIL_DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp');
    }
    assertDraftTakesFiles(existing, userId, input.expectedDraftVersion);

    const currentAttachments = await ctx.trx
      .selectFrom('ludy_mail.message_attachment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('message_id', '=', existing.id)
      .execute();

    if (currentAttachments.length + 1 > MAX_ATTACHMENTS) {
      throw new DomainError('MAIL_TOO_MANY_ATTACHMENTS', 422, `Mỗi thư chỉ được đính kèm tối đa ${MAX_ATTACHMENTS} tệp`);
    }
    const existingBytes = currentAttachments.reduce((sum, item) => sum + Number(item.size_bytes), 0);
    if (existingBytes + input.sizeBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
    }

    const ctLower = input.contentType.toLowerCase();
    const nameLower = input.filename.toLowerCase();
    const invoiceCandidate =
      ctLower === 'application/xml' ||
      ctLower === 'text/xml' ||
      nameLower.endsWith('.xml') ||
      ((ctLower === 'application/pdf' || nameLower.endsWith('.pdf')) &&
        /(hoa.?don|invoice|vat|gtgt|e-?inv)/i.test(nameLower));

    const inserted = await ctx.trx
      .insertInto('ludy_mail.message_attachment')
      .values({
        org_id: ctx.orgId,
        mailbox_id: mailbox.id,
        message_id: existing.id,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: String(input.sizeBytes),
        sha256: input.sha256.toLowerCase(),
        storage_key: input.storageKey.toLowerCase(),
        is_inline: false,
        content_id: null,
        invoice_candidate: invoiceCandidate,
        created_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const allAttachments = [...currentAttachments, inserted];
    const nextVersion = existing.draft_version + 1;
    const contentHash = computeDraftContentHash({
      mailboxId: mailbox.id,
      threadId: existing.thread_id,
      to: parseAddressList(existing.to_addresses).map((a) => ({ email: a.email, name: a.name ?? null })),
      cc: parseAddressList(existing.cc_addresses).map((a) => ({ email: a.email, name: a.name ?? null })),
      bcc: parseAddressList(existing.bcc_addresses).map((a) => ({ email: a.email, name: a.name ?? null })),
      subject: existing.subject,
      bodyText: existing.body_text,
      sanitizedHtmlKey: existing.sanitized_html_key,
      inReplyTo: existing.in_reply_to,
      referencesIds: existing.references_ids ?? [],
      attachments: allAttachments.map((a) => ({
        filename: a.filename,
        contentType: a.content_type,
        sizeBytes: Number(a.size_bytes),
        sha256: a.sha256.toLowerCase(),
        storageKey: a.storage_key.toLowerCase(),
      })),
    });

    await ctx.trx
      .updateTable('ludy_mail.message')
      .set({
        draft_version: nextVersion,
        draft_content_hash: contentHash,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    await recomputeThreadMetadata(ctx, mailbox.id, existing.thread_id);

    ctx.audit({
      mailboxId: mailbox.id,
      threadId: existing.thread_id,
      messageId: existing.id,
      attachmentId: inserted.id,
      draftVersion: nextVersion,
    });

    return zMailDraftAttachResult.parse({
      attachment: toAttachmentView(inserted),
      draftVersion: nextVersion,
      draftContentHash: contentHash,
    });
  },
});

export const mailDraftDiscard = defineCommand({
  name: 'mail.draft.discard',
  input: zMailDraftDiscardInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailDraftDiscardResult> => {
    // Row security hides another member's private draft, so it reads as not found.
    const draft = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['id', 'mailbox_id', 'thread_id', 'folder_id', 'status', 'draft_visibility', 'draft_author_user_id', 'draft_version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!draft) {
      throw new DomainError('MAIL_DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp');
    }
    const { mailbox, userId } = await requireMailboxAccess(ctx, draft.mailbox_id, 'write');
    if (draft.status !== 'draft') {
      throw new DomainError('DRAFT_CONFLICT', 409, 'Bản nháp đã được đưa vào hàng đợi hoặc đã gửi');
    }
    if (draft.draft_visibility === 'author_only' && draft.draft_author_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Không có quyền bỏ bản nháp riêng của thành viên khác');
    }
    if (draft.draft_version !== input.expectedDraftVersion) {
      throw new DomainError('DRAFT_CONFLICT', 409, 'Bản nháp đã bị thay đổi bởi phiên khác; vui lòng tải lại');
    }

    // Locked before the count, as a new draft in the thread takes the same lock.
    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'private_draft_author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('id', '=', draft.thread_id)
      .forUpdate()
      .executeTakeFirst();

    // The attachment rows go with the message (ON DELETE CASCADE).
    await ctx.trx
      .deleteFrom('ludy_mail.message')
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('id', '=', draft.id)
      .execute();

    // What the caller can still read. In a shared mailbox another member's private draft is not in these counts.
    // Exclude detached PDPL erasure tombstones from live counts while tracking them so private discard
    // scrubs instead of deleting the thread (ON DELETE CASCADE would otherwise drop the tombstone).
    const left = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select([
        sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE})::int`.as('readable'),
        sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE} AND (status <> 'draft' OR draft_visibility = 'shared'))::int`.as(
          'for_everyone',
        ),
        sql<number>`pg_catalog.count(*) FILTER (WHERE ${NOT_DETACHED_TOMBSTONE} AND folder_id = ${draft.folder_id}::uuid)::int`.as(
          'in_drafts',
        ),
        sql<number>`pg_catalog.count(*) FILTER (WHERE NOT (${NOT_DETACHED_TOMBSTONE}))::int`.as('tombstones'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('thread_id', '=', draft.thread_id)
      .executeTakeFirstOrThrow();
    const threadEmptied = left.readable === 0;

    if (mailbox.scope === 'private') {
      // Nobody else writes here, so nothing is hidden from the caller.
      if (left.in_drafts === 0) {
        await ctx.trx
          .deleteFrom('ludy_mail.thread_folder')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('folder_id', '=', draft.folder_id)
          .where('thread_id', '=', draft.thread_id)
          .execute();
      }
      if (threadEmptied) {
        if (left.tombstones > 0) {
          await ctx.trx
            .deleteFrom('ludy_mail.thread_folder')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('thread_id', '=', draft.thread_id)
            .execute();
          await ctx.trx
            .updateTable('ludy_mail.thread')
            .set({
              subject: '',
              snippet: '',
              participants: '[]',
              message_count: 0,
              unread_count: 0,
              is_flagged: false,
              is_important: false,
              is_important_cleared_at: null,
              has_attachments: false,
              has_invoice_candidate: false,
              labels: [],
              ai_summary: null,
              ai_category: null,
              ai_action_items: null,
              ai_tainted: false,
              ai_updated_at: null,
              private_draft_author_user_id: null,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('id', '=', draft.thread_id)
            .execute();
        } else {
          await ctx.trx
            .deleteFrom('ludy_mail.thread')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('id', '=', draft.thread_id)
            .execute();
        }
      } else {
        await recomputeThreadMetadata(ctx, mailbox.id, draft.thread_id);
      }
    } else if (left.for_everyone > 0 || (!threadEmptied && thread?.private_draft_author_user_id === userId)) {
      await recomputeThreadMetadata(ctx, mailbox.id, draft.thread_id);
    } else {
      // The thread may hold a colleague's private draft, and deleting it would delete that draft too (ON DELETE CASCADE).
      // Keep it for them, without any text of the discarded draft and out of every folder but Drafts, which lists it only
      // for a member who can read a message in it. The next sync sees every draft and removes it when it is really empty.
      await scrubSharedDraftOnlyThread(ctx, mailbox.id, draft.thread_id, draft.folder_id);
    }
    await refreshFolderUnreadCounts(ctx, mailbox.id);

    ctx.audit({
      mailboxId: mailbox.id,
      threadId: draft.thread_id,
      messageId: draft.id,
      draftVersion: draft.draft_version,
      draftVisibility: draft.draft_visibility,
      threadEmptied,
    });

    return zMailDraftDiscardResult.parse({ messageId: draft.id, threadId: draft.thread_id, threadEmptied, stillInDrafts: left.in_drafts > 0 });
  },
});

export const draftSendCommands = [
  mailDraftSave,
  mailDraftDiscard,
  mailDraftAttach,
  mailMessageSend,
  mailMessageResendAmbiguous,
  mailMessageBeginSend,
  mailMessageRecordSend,
] as const;

export const draftSendQueries = [mailDraftAttachCheck] as const;
