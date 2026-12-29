// SPDX-License-Identifier: AGPL-3.0-only
// Isolated channel-scoped attachment storage commands & queries for Ludy Messenger (#13802 Slice 2).
// Uses ludy_messenger.message_attachment with its own BlobStore namespace (messenger/<org_id>/<id>),
// never touching ludy_kernel.file (zero cross-user/cross-module sha256 collisions).
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import {
  MESSENGER_ALLOWED_ATTACHMENT_TYPES,
  MESSENGER_DOC_MAX_BYTES,
  MESSENGER_IMAGE_MAX_BYTES,
  MESSENGER_INLINE_IMAGE_TYPES,
  tableWrite,
  zId,
  zMessengerAttachmentListInput,
  type MessengerAttachmentListResult,
  type MessengerAttachmentView,
  type MessengerChannelFileItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, messengerAttachmentKey } from '@ludy/kernel-runtime';
import { messengerManifest } from './manifest.ts';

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
}

export async function loadMessageAttachmentsByMessageIds(
  trx: Transaction<Database>,
  orgId: string,
  messageIds: readonly string[],
): Promise<Map<string, MessengerAttachmentView[]>> {
  const byMessage = new Map<string, MessengerAttachmentView[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = await trx
    .selectFrom('ludy_messenger.message_attachment')
    .select(['id', 'message_id', 'filename', 'content_type', 'size_bytes', 'image_width', 'image_height'])
    .where('org_id', '=', orgId)
    .where('message_id', 'in', [...messageIds])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const row of rows) {
    if (!row.message_id) continue;
    let list = byMessage.get(row.message_id);
    if (!list) {
      list = [];
      byMessage.set(row.message_id, list);
    }
    list.push({
      fileId: row.id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      ...(row.image_width !== null && row.image_height !== null
        ? { imageWidth: row.image_width, imageHeight: row.image_height }
        : {}),
    });
  }
  return byMessage;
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

export const messengerAttachmentCreate = defineCommand({
  name: 'messenger.attachment.create',
  input: z.strictObject({
    attachmentId: zId,
    channelId: zId,
    filename: z.string().trim().min(1).max(255),
    contentType: z.enum(MESSENGER_ALLOWED_ATTACHMENT_TYPES),
    sizeBytes: z.number().int().min(1).max(MESSENGER_DOC_MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    storageKey: z.string().min(1),
    imageWidth: z.number().int().min(1).max(100_000).optional(),
    imageHeight: z.number().int().min(1).max(100_000).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message_attachment', [
      'org_id',
      'id',
      'channel_id',
      'message_id',
      'author_user_id',
      'filename',
      'content_type',
      'size_bytes',
      'sha256',
      'storage_key',
      'image_width',
      'image_height',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerAttachmentView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới tải lên tệp');
    }
    if (ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
        rule: 'extension_scope',
      });
    }
    const attachmentId = input.attachmentId.toLowerCase();
    const channelId = input.channelId.toLowerCase();
    const expectedKey = messengerAttachmentKey(ctx.orgId, attachmentId);
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID_STORAGE_KEY', 400, 'Khóa lưu trữ không hợp lệ');
    }
    const maxBytes = INLINE_IMAGE_SET.has(input.contentType) ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
    if (input.sizeBytes > maxBytes) {
      throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Tệp đính kèm vượt quá dung lượng cho phép');
    }

    const channel = await ctx.trx
      .selectFrom('ludy_messenger.channel')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', channelId)
      .executeTakeFirst();
    if (!channel) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh');
    }
    if (channel.archived_at !== null) {
      throw new DomainError('CONFLICT', 409, 'Không thể tải tệp lên kênh đã lưu trữ');
    }

    const row = await ctx.trx
      .insertInto('ludy_messenger.message_attachment')
      .values({
        org_id: ctx.orgId,
        id: attachmentId,
        channel_id: channelId,
        message_id: null,
        author_user_id: ctx.actor.userId,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: input.sizeBytes,
        sha256: input.sha256,
        storage_key: expectedKey,
        image_width: input.imageWidth ?? null,
        image_height: input.imageHeight ?? null,
      })
      .returning(['id', 'filename', 'content_type', 'size_bytes', 'image_width', 'image_height'])
      .executeTakeFirstOrThrow();

    ctx.audit({ channelId, attachmentId: row.id, sizeBytes: row.size_bytes, contentType: row.content_type });
    return {
      fileId: row.id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      ...(row.image_width !== null && row.image_height !== null
        ? { imageWidth: row.image_width, imageHeight: row.image_height }
        : {}),
    };
  },
});

export const messengerAttachmentDeleteDraft = defineCommand({
  name: 'messenger.attachment.delete_draft',
  input: z.strictObject({
    channelId: zId,
    fileId: zId,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: PARTICIPANTS,
  writes: [tableWrite(messengerManifest.tables, 'ludy_messenger', 'message_attachment', ['id'])],
  handler: async (ctx, input): Promise<{ deleted: boolean; storageKey: string | null }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới gỡ tệp nháp');
    }
    if (ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
        rule: 'extension_scope',
      });
    }
    const deleted = await ctx.trx
      .deleteFrom('ludy_messenger.message_attachment')
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', input.channelId.toLowerCase())
      .where('id', '=', input.fileId.toLowerCase())
      .where('message_id', 'is', null)
      .where('author_user_id', '=', ctx.actor.userId)
      .returning(['storage_key'])
      .executeTakeFirst();
    if (!deleted) {
      return { deleted: false, storageKey: null };
    }
    ctx.audit({ channelId: input.channelId.toLowerCase(), attachmentId: input.fileId.toLowerCase() });
    return { deleted: true, storageKey: deleted.storage_key };
  },
});

export const messengerAttachmentMessageKeys = defineQuery({
  name: 'messenger.attachment.message_keys',
  input: z.strictObject({ messageId: zId }),
  access: PARTICIPANTS,
  handler: async (ctx, input): Promise<string[]> => {
    if (ctx.actor.type !== 'user') return [];
    const existing = await ctx.trx
      .selectFrom('ludy_messenger.message')
      .select(['id', 'channel_id', 'author_user_id', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId.toLowerCase())
      .executeTakeFirst();
    if (!existing || existing.deleted_at !== null) return [];
    if (existing.author_user_id !== ctx.actor.userId) {
      const membership = await ctx.trx
        .selectFrom('ludy_messenger.channel_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_id', '=', existing.channel_id)
        .where('user_id', '=', ctx.actor.userId)
        .executeTakeFirst();
      if (membership?.role !== 'owner') return [];
    }
    const rows = await ctx.trx
      .selectFrom('ludy_messenger.message_attachment')
      .select(['storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('message_id', '=', existing.id)
      .execute();
    return rows.map((r) => r.storage_key);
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

    const row = await ctx.trx
      .selectFrom('ludy_messenger.message_attachment')
      .select(['id', 'filename', 'content_type', 'size_bytes', 'sha256', 'storage_key', 'message_id'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_id', '=', channelId)
      .where('id', '=', fileId)
      .where('message_id', 'is not', null)
      .executeTakeFirst();

    if (!row || !row.message_id || !ALLOWED_TYPE_SET.has(row.content_type)) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    const maxBytes = INLINE_IMAGE_SET.has(row.content_type) ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
    if (!Number.isSafeInteger(row.size_bytes) || row.size_bytes < 1 || row.size_bytes > maxBytes) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    return {
      fileId: row.id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      storageKey: row.storage_key,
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

    const rows = await ctx.trx
      .selectFrom('ludy_messenger.message_attachment as a')
      .innerJoin('ludy_messenger.message as m', (join) =>
        join.onRef('m.org_id', '=', 'a.org_id').onRef('m.id', '=', 'a.message_id'),
      )
      .select([
        'a.id',
        'a.message_id',
        'm.parent_message_id',
        'a.author_user_id',
        'a.filename',
        'a.content_type',
        'a.size_bytes',
        'a.image_width',
        'a.image_height',
        'a.created_at',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.channel_id', '=', input.channelId)
      .where('a.message_id', 'is not', null)
      .where('m.deleted_at', 'is', null)
      .orderBy('a.created_at', 'desc')
      .orderBy('a.id', 'desc')
      .limit(input.limit + 1)
      .execute();

    const hasMore = rows.length > input.limit;
    const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
    const items: MessengerChannelFileItem[] = pageRows.map((row) => ({
      fileId: row.id,
      messageId: row.message_id!,
      parentMessageId: row.parent_message_id,
      authorUserId: row.author_user_id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      ...(row.image_width !== null && row.image_height !== null
        ? { imageWidth: row.image_width, imageHeight: row.image_height }
        : {}),
      createdAt: row.created_at.toISOString(),
    }));

    return { items, hasMore };
  },
});

export const attachmentCommands = [messengerAttachmentCreate, messengerAttachmentDeleteDraft];
export const attachmentQueries = [
  messengerAttachmentUploadCheck,
  messengerAttachmentDownloadMeta,
  messengerAttachmentMessageKeys,
  messengerAttachmentList,
];
