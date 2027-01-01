// SPDX-License-Identifier: AGPL-3.0-only
// HTTP edge helpers for isolated note attachments (#3561, docs/plan/notes-v2.md V2-5, owner decision A3, ADR-0037):
// streaming <= 25 MiB byte cap, magic-byte MIME classification, active-content disposition gating, strict sandbox CSP,
// and BlobStore put/rollback without ever touching ludy_kernel.file.
import { randomUUID } from 'node:crypto';
import {
  NOTE_ATTACHMENT_FILENAME_MAX,
  NOTE_ATTACHMENT_INLINE_TYPES,
  NOTE_ATTACHMENT_MAX_BYTES,
  type NoteAttachment,
  type NoteAttachmentCreated,
} from '@ludy/kernel-contract';
import type { NoteAttachmentDownloadMeta } from '@ludy/mod-notes';
import {
  BlobNotFoundError,
  DomainError,
  noteAttachmentKey,
  readVerified,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  DOCX_CONTENT_TYPE,
  classifyAttachmentBytes,
  formatAttachmentContentDisposition,
  readAttachmentUploadRequest,
  readBoundedStream,
  sanitizeAttachmentFilename,
  type ClassifiedAttachment,
} from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';

export { DOCX_CONTENT_TYPE, readBoundedStream };
export type ClassifiedNoteAttachment = ClassifiedAttachment;

export const NOTE_ATTACHMENT_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'none'; script-src 'none'";

const INLINE_SAFE_SET: ReadonlySet<string> = new Set<string>(NOTE_ATTACHMENT_INLINE_TYPES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isInlineSafeNoteAttachmentType(contentType: string): boolean {
  return INLINE_SAFE_SET.has(contentType.trim().toLowerCase());
}

export function classifyNoteAttachment(
  bytes: Uint8Array,
  filename: string,
  declaredType: string | null | undefined,
): ClassifiedNoteAttachment {
  return classifyAttachmentBytes(bytes, filename, declaredType);
}

export function sanitizeNoteAttachmentFilename(rawName: string | null | undefined, contentType: string): string {
  return sanitizeAttachmentFilename(rawName, contentType, NOTE_ATTACHMENT_FILENAME_MAX);
}

export function noteAttachmentContentDisposition(filename: string, contentType: string): string {
  return formatAttachmentContentDisposition(filename, isInlineSafeNoteAttachmentType(contentType) ? 'inline' : 'attachment');
}

export async function readNoteAttachmentUploadRequest(req: Request): Promise<{
  bytes: Uint8Array;
  rawName: string;
  declaredType: string | null;
}> {
  return readAttachmentUploadRequest(req, NOTE_ATTACHMENT_MAX_BYTES);
}

export async function handleNoteAttachmentUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  noteId: string;
  req: Request;
}): Promise<NoteAttachment> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.noteId)) {
    throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
  }
  const noteId = deps.noteId.toLowerCase();
  const { bytes, rawName, declaredType } = await readNoteAttachmentUploadRequest(deps.req);
  const { contentType, extractStatus } = classifyNoteAttachment(bytes, rawName, declaredType);
  const filename = sanitizeNoteAttachmentFilename(rawName, contentType);
  const sha256 = sha256Hex(bytes);
  const attachmentId = randomUUID();
  const storageKey = noteAttachmentKey(deps.orgId, attachmentId);

  // Per-org daily upload cap (#7263): admit before writing the isolated note attachment blob (no sha256: not in ludy_kernel.file).
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: bytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  await deps.store.put(storageKey, bytes, contentType);
  let created: NoteAttachmentCreated;
  try {
    created = await deps.runtime.execute<NoteAttachmentCreated>(
      'notes.attachment.create',
      {
        attachmentId,
        noteId,
        filename,
        contentType,
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        extractStatus,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error('[notes-attachments] failed to roll back uploaded blob', cleanupErr instanceof Error ? cleanupErr.name : 'error');
    });
    throw error;
  }

  return {
    id: created.attachmentId,
    noteId: created.noteId,
    authorUserId: deps.user.userId,
    filename,
    contentType,
    sizeBytes: bytes.byteLength,
    sha256,
    extractStatus: created.extractStatus,
    createdAt: created.createdAt,
  };
}

export async function handleNoteAttachmentDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  attachmentId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.attachmentId)) {
    throw new DomainError('NOTE_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }
  const meta = await deps.runtime.query<NoteAttachmentDownloadMeta>(
    'notes.attachment.download_meta',
    { attachmentId: deps.attachmentId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      NOTE_ATTACHMENT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('NOTE_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': noteAttachmentContentDisposition(meta.filename, meta.contentType),
      'content-security-policy': NOTE_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}
