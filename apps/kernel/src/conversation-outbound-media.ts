// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP edge helpers for staged outbound Inbox reply attachments (#13812):
// streaming size-capped upload, strict magic-byte MIME verification (images, PDF, short video only),
// per-provider capability/size enforcement, per-org daily upload cap, BlobStore put/rollback, and owner delete.
import {
  conversationOutboundMediaRules,
  isConversationOutboundType,
  type ConversationOutboundAttachment,
  type ConversationOutboundMediaKind,
  type ConversationOutboundType,
} from '@ludy/kernel-contract';
import type { OutboundMediaContext } from '@ludy/kernel';
import {
  DomainError,
  conversationKey,
  newConversationBlobId,
  putFile,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import { readAttachmentUploadRequest, sanitizeAttachmentFilename } from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { inspectConversationAttachment } from './conversation-media.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PENDING_PER_USER_CONV = 20;

export async function handleConversationOutboundAttachmentUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  conversationId: string;
  req: Request;
}): Promise<ConversationOutboundAttachment> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.conversationId)) {
    throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện');
  }
  const conversationId = deps.conversationId.toLowerCase();
  const actor = actorOf(deps.user);

  const ctx = await deps.runtime.query<OutboundMediaContext>(
    'kernel.conversation.outbound_media_context',
    { conversationId },
    { actor, orgId: deps.orgId },
  );
  if (ctx.pendingCount >= MAX_PENDING_PER_USER_CONV) {
    throw new DomainError('RATE_LIMITED', 429, 'Bạn đang có quá nhiều tệp chờ gửi trong hội thoại này');
  }
  const rules = conversationOutboundMediaRules(ctx.provider, ctx.kind);
  if (!rules.supported) {
    throw new DomainError('ATTACHMENTS_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ gửi ảnh, PDF hoặc video');
  }

  const channelMaxBytes = Math.max(...rules.kinds.map((k) => rules.maxBytes[k]));
  const { bytes, rawName } = await readAttachmentUploadRequest(deps.req, channelMaxBytes);
  if (bytes.byteLength === 0) {
    throw new DomainError('VALIDATION', 422, 'Tệp đính kèm rỗng');
  }

  // Classify strictly from magic bytes (never trusting Content-Type or filename extension).
  const inspected = inspectConversationAttachment(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  if (!inspected || inspected.mediaKind === 'audio' || !isConversationOutboundType(inspected.contentType)) {
    throw new DomainError('INVALID_ATTACHMENT_TYPE', 422, 'Chỉ hỗ trợ ảnh (JPG, PNG, WebP, GIF), PDF và video (MP4, MOV, WebM, 3GP)');
  }
  const mediaKind = inspected.mediaKind as ConversationOutboundMediaKind;
  const contentType = inspected.contentType as ConversationOutboundType;
  if (!rules.kinds.includes(mediaKind)) {
    throw new DomainError('ATTACHMENT_KIND_NOT_SUPPORTED', 422, 'Kênh này không hỗ trợ loại tệp đã chọn', { mediaKind });
  }
  if (rules.allowedTypes && !rules.allowedTypes[mediaKind].includes(contentType)) {
    throw new DomainError('INVALID_ATTACHMENT_TYPE', 422, 'Kênh này không hỗ trợ định dạng tệp đã chọn', { contentType });
  }
  const maxBytes = rules.maxBytes[mediaKind];
  if (bytes.byteLength > maxBytes) {
    throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Tệp đính kèm vượt quá giới hạn dung lượng của kênh này', { maxBytes: String(maxBytes) });
  }

  const fileName = rawName ? sanitizeAttachmentFilename(rawName, contentType, 255) : null;
  const sha256 = sha256Hex(bytes);
  const storageKey = conversationKey(deps.orgId, newConversationBlobId());

  // Enforce per-org daily upload cap before writing the blob.
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: bytes.byteLength },
    { actor, orgId: deps.orgId },
  );

  const generation = await putFile(deps.store, storageKey, bytes, contentType, sha256);
  try {
    const { id } = await deps.runtime.execute<{ id: string }>(
      'kernel.conversation.outbound_staging_insert',
      {
        conversationId: ctx.conversationId,
        channelConnectionId: ctx.channelConnectionId,
        kind: ctx.kind,
        mediaKind,
        fileName,
        storageKey,
        generation,
        sha256,
        contentType,
        sizeBytes: bytes.byteLength,
        width: inspected.width,
        height: inspected.height,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor, orgId: deps.orgId },
    );
    return {
      id,
      mediaKind,
      contentType,
      fileName,
      sizeBytes: bytes.byteLength,
      width: inspected.width,
      height: inspected.height,
    };
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error('[conversation-outbound-media] failed to roll back staged blob', cleanupErr instanceof Error ? cleanupErr.name : 'error');
    });
    throw error;
  }
}

export async function handleConversationOutboundAttachmentDelete(deps: {
  runtime: Runtime;
  user: AuthUser;
  orgId: string;
  conversationId: string;
  attachmentId: string;
}): Promise<{ deleted: boolean }> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.conversationId) || !UUID_RE.test(deps.attachmentId)) {
    throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }
  const conversationId = deps.conversationId.toLowerCase();
  const attachmentId = deps.attachmentId.toLowerCase();
  const actor = actorOf(deps.user);
  const found = await deps.runtime.query<{ id: string } | null>(
    'kernel.conversation.outbound_staging_get',
    { conversationId, attachmentId },
    { actor, orgId: deps.orgId },
  );
  if (!found) {
    throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }
  return deps.runtime.execute<{ deleted: boolean }>(
    'kernel.conversation.outbound_staging_delete',
    { conversationId, attachmentId },
    { actor, orgId: deps.orgId },
  );
}
