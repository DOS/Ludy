// SPDX-License-Identifier: AGPL-3.0-only
// Channel-scoped attachment authorization, download metadata, and Files tab listing for Ludy Messenger (#13802 Slice 2).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  MESSENGER_ALLOWED_ATTACHMENT_TYPES,
  MESSENGER_DOC_MAX_BYTES,
  MESSENGER_IMAGE_MAX_BYTES,
  MESSENGER_INLINE_IMAGE_TYPES,
  zId,
  zMessengerAttachmentListInput,
  zMessengerAttachmentView,
  type MessengerAttachmentListResult,
  type MessengerAttachmentView,
  type MessengerChannelFileItem,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PARTICIPANTS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const ALLOWED_TYPE_SET: ReadonlySet<string> = new Set(MESSENGER_ALLOWED_ATTACHMENT_TYPES);
const INLINE_IMAGE_SET: ReadonlySet<string> = new Set(MESSENGER_INLINE_IMAGE_TYPES);

export interface MessengerAttachmentDownloadMeta {
  fileId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  generation: string | null;
}

export function parseMessageAttachments(raw: unknown): MessengerAttachmentView[] {
  if (!Array.isArray(raw)) return [];
  const out: MessengerAttachmentView[] = [];
  for (const item of raw) {
    const parsed = zMessengerAttachmentView.safeParse(item);
    if (parsed.success) {
      out.push(parsed.data);
    }
  }
  return out;
}

export const messengerAttachmentUploadCheck = defineQuery({
  name: 'messenger.attachment.upload_check',
  input: z.strictObject({ channelId: zId }),
  access: PARTICIPANTS,
  handler: async (ctx, input): Promise<{ channelId: string }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới tải lên tệp');
    }
    if (ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
        rule: 'extension_scope',
      });
    }
    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh');
    }
    if (channel.archived_at !== null) {
      throw new DomainError('CONFLICT', 409, 'Không thể tải tệp lên kênh đã lưu trữ');
    }
    return { channelId: channel.id };
  },
});

export const messengerAttachmentDownloadMeta = defineQuery({
  name: 'messenger.attachment.download_meta',
  input: z.strictObject({
    channelId: zId,
    fileId: zId,
  }),
  access: ALL,
  handler: async (ctx, input): Promise<MessengerAttachmentDownloadMeta> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới tải tệp đính kèm');
    }
    if (ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
        rule: 'extension_scope',
      });
    }

    const channelId = input.channelId.toLowerCase();
    const fileId = input.fileId.toLowerCase();

    // RLS on ludy_messenger.channel enforces active org + channel membership.
    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    // Verify the file is actually attached to a non-deleted message inside THIS channel.
    const matchNeedle = JSON.stringify([{ fileId }]);
    const refMsg = await sql<{ id: string }>`
      SELECT id
        FROM ludy_messenger.message
       WHERE org_id = ${ctx.orgId}::uuid
         AND channel_id = ${channelId}::uuid
         AND deleted_at IS NULL
         AND pg_catalog.jsonb_array_length(attachments) > 0
         AND attachments @> ${matchNeedle}::jsonb
       LIMIT 1
    `.execute(ctx.trx);

    if (refMsg.rows.length === 0) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename', 'content_type', 'size_bytes', 'sha256', 'storage_key', 'generation', 'source', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', fileId)
      .executeTakeFirst();

    if (!file || file.source !== 'messenger_attachment' || file.erased_at !== null) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }
    if (!ALLOWED_TYPE_SET.has(file.content_type)) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }
    const sizeBytes = Number(file.size_bytes);
    const maxBytes = INLINE_IMAGE_SET.has(file.content_type) ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > maxBytes) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    return {
      fileId: file.id,
      filename: file.filename,
      contentType: file.content_type,
      sizeBytes,
      sha256: file.sha256,
      storageKey: file.storage_key,
      generation: file.generation,
    };
  },
});

export const messengerAttachmentList = defineQuery({
  name: 'messenger.attachment.list',
  input: zMessengerAttachmentListInput,
  access: ALL,
  handler: async (ctx, input): Promise<MessengerAttachmentListResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới xem danh sách tệp');
    }
    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh');
    }

    const fetchRows = input.limit + 1;
    const rows = await sql<{
      id: string;
      parent_message_id: string | null;
      author_user_id: string | null;
      attachments: unknown;
      created_at: Date;
    }>`
      SELECT id, parent_message_id, author_user_id, attachments, created_at
        FROM ludy_messenger.message
       WHERE org_id = ${ctx.orgId}::uuid
         AND channel_id = ${input.channelId}::uuid
         AND deleted_at IS NULL
         AND pg_catalog.jsonb_array_length(attachments) > 0
       ORDER BY created_at DESC, id DESC
       LIMIT ${fetchRows}
    `.execute(ctx.trx);

    const items: MessengerChannelFileItem[] = [];
    let hasMore = rows.rows.length > input.limit;

    for (const row of rows.rows) {
      const parsed = parseMessageAttachments(row.attachments);
      const createdAtIso = row.created_at.toISOString();
      for (const att of parsed) {
        if (items.length >= input.limit) {
          hasMore = true;
          break;
        }
        items.push({
          ...att,
          messageId: row.id,
          parentMessageId: row.parent_message_id,
          authorUserId: row.author_user_id,
          createdAt: createdAtIso,
        });
      }
      if (items.length >= input.limit && hasMore) break;
    }

    return { items, hasMore };
  },
});

export const messengerAttachmentFileMeta = defineQuery({
  name: 'messenger.attachment.file_meta',
  input: z.strictObject({ fileId: zId }),
  access: PARTICIPANTS,
  handler: async (ctx, input): Promise<MessengerAttachmentView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới xem tệp đính kèm');
    }
    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename', 'content_type', 'size_bytes', 'source', 'created_by', 'erased_at', 'image_width', 'image_height'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fileId.toLowerCase())
      .executeTakeFirst();
    if (!file || file.source !== 'messenger_attachment' || file.erased_at !== null || file.created_by !== ctx.actor.userId) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }
    return {
      fileId: file.id,
      filename: file.filename,
      contentType: file.content_type,
      sizeBytes: Number(file.size_bytes),
      ...(file.image_width !== null && file.image_height !== null
        ? { imageWidth: file.image_width, imageHeight: file.image_height }
        : {}),
    };
  },
});

export const attachmentQueries = [
  messengerAttachmentUploadCheck,
  messengerAttachmentDownloadMeta,
  messengerAttachmentFileMeta,
  messengerAttachmentList,
];
