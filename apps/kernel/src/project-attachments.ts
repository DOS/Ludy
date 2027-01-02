// SPDX-License-Identifier: AGPL-3.0-only
// HTTP edge helpers for isolated project task attachments (#6340, docs/plan/projects-software-core.md §2.3, ADR-0064):
// streaming <= 25 MiB byte cap, magic-byte MIME classification, forced Content-Disposition: attachment + sandbox CSP,
// and BlobStore put/rollback without ever touching ludy_kernel.file.
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import {
  PROJECT_COMMS_ATTACHMENT_FILENAME_MAX,
  PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
  PROJECT_DRAWING_CODE_PATTERN,
  PROJECT_DRAWING_REVISION_ALLOWED_MIMES,
  PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX,
  PROJECT_DRAWING_REVISION_CODE_MAX,
  PROJECT_DRAWING_REVISION_FILENAME_MAX,
  PROJECT_DRAWING_REVISION_MAX_BYTES,
  PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX,
  PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING,
  PROJECT_PROOF_ALLOWED_MIMES,
  PROJECT_PROOF_REVISION_FILENAME_MAX,
  PROJECT_PROOF_REVISION_MAX_BYTES,
  PROJECT_PROOF_REVISION_NOTES_MAX,
  PROJECT_PROOF_REVISION_PAGE_COUNT_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES,
  PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT,
  PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES,
  PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM,
  PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES,
  PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX,
  PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX,
  PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT,
  PROJECT_EQUIPMENT_PHOTO_MAX_BYTES,
  PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT,
  PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES,
  PROJECT_SITE_LOG_PHOTO_CAPTION_MAX,
  PROJECT_SITE_LOG_PHOTO_FILENAME_MAX,
  PROJECT_SITE_LOG_PHOTO_KINDS,
  PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG,
  PROJECT_TASK_ATTACHMENT_FILENAME_MAX,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  type ProjectCommsAttachmentItem,
  type ProjectDrawingRevisionAllowedMime,
  type ProjectDrawingRevisionMutateResult,
  type ProjectProofAllowedMime,
  type ProjectProofRevisionUploadResult,
  type ProjectPunchItemPhotoAllowedMime,
  type ProjectPunchItemPhotoKindContract,
  type ProjectPunchItemPhotoMutateResult,
  type ProjectEquipmentPhotoAllowedMime,
  type ProjectEquipmentPhotoKindContract,
  type ProjectSiteLogPhotoAllowedMime,
  type ProjectSiteLogPhotoKind,
  type ProjectSiteLogPhotoUploadResult,
  type ProjectTaskAttachment,
} from '@ludy/kernel-contract';
import type {
  ProjectCommsAttachmentDownloadMeta,
  ProjectDrawingRevisionDownloadMeta,
  ProjectDrawingRevisionUploadTokenLookupResult,
  ProjectEquipmentPhotoDownloadMeta,
  ProjectEquipmentPhotoMutateResult,
  ProjectProofRevisionDownloadMeta,
  ProjectPunchItemPhotoDownloadMeta,
  ProjectSiteLogPhotoDownloadMeta,
  ProjectTaskAttachmentDownloadMeta,
} from '@ludy/mod-projects';
import {
  BlobNotFoundError,
  DomainError,
  projectTaskAttachmentKey,
  readVerified,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  classifyAttachmentBytes,
  formatAttachmentContentDisposition,
  readAttachmentUploadRequest,
  sanitizeAttachmentFilename,
} from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { stripSiteLogPhotoMetadata } from './image-metadata-strip.ts';

export const PROJECT_ATTACHMENT_CSP =
  "sandbox; default-src 'none'; style-src 'none'; script-src 'none'";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function handleProjectTaskAttachmentUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  projectTaskId: string;
  req: Request;
}): Promise<ProjectTaskAttachment> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.projectTaskId)) {
    throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy công việc trong dự án');
  }
  const projectId = deps.projectId.toLowerCase();
  const projectTaskId = deps.projectTaskId.toLowerCase();
  const { bytes, rawName, declaredType, formFields } = await readAttachmentUploadRequest(deps.req, PROJECT_TASK_ATTACHMENT_MAX_BYTES);
  const rawCommentId = formFields?.commentId?.trim() ?? '';
  if (rawCommentId !== '' && !UUID_RE.test(rawCommentId)) {
    throw new DomainError('INVALID', 400, 'Mã bình luận không hợp lệ');
  }
  const commentId = rawCommentId !== '' ? rawCommentId.toLowerCase() : null;
  const { contentType } = classifyAttachmentBytes(bytes, rawName, declaredType);
  const filename = sanitizeAttachmentFilename(rawName, contentType, PROJECT_TASK_ATTACHMENT_FILENAME_MAX);
  const sha256 = sha256Hex(bytes);
  const attachmentId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, attachmentId);

  // Per-org daily upload cap (#7263): admit before writing the isolated attachment blob (no sha256: not in ludy_kernel.file).
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: bytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  await deps.store.put(storageKey, bytes, contentType);
  let created: { attachment: ProjectTaskAttachment };
  try {
    created = await deps.runtime.execute<{ attachment: ProjectTaskAttachment }>(
      'projects.task.attachment.create',
      {
        attachmentId,
        projectId,
        projectTaskId,
        ...(commentId !== null ? { commentId } : {}),
        filename,
        contentType,
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error('[project-attachments] failed to roll back uploaded blob', cleanupErr instanceof Error ? cleanupErr.name : 'error');
    });
    throw error;
  }

  return created.attachment;
}

export async function handleProjectTaskAttachmentDownload(deps: {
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
    throw new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }
  const meta = await deps.runtime.query<ProjectTaskAttachmentDownloadMeta>(
    'projects.task.attachment.download_meta',
    { attachmentId: deps.attachmentId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_TASK_ATTACHMENT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

export async function handleProjectCommsAttachmentUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  threadId: string;
  messageId: string;
  req: Request;
}): Promise<ProjectCommsAttachmentItem> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.threadId) || !UUID_RE.test(deps.messageId)) {
    throw new DomainError('COMMS_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn thảo luận');
  }
  const projectId = deps.projectId.toLowerCase();
  const threadId = deps.threadId.toLowerCase();
  const messageId = deps.messageId.toLowerCase();
  const { bytes, rawName, declaredType } = await readAttachmentUploadRequest(deps.req, PROJECT_COMMS_ATTACHMENT_MAX_BYTES);
  const { contentType } = classifyAttachmentBytes(bytes, rawName, declaredType);
  const filename = sanitizeAttachmentFilename(rawName, contentType, PROJECT_COMMS_ATTACHMENT_FILENAME_MAX);
  const sha256 = sha256Hex(bytes);
  const attachmentId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, attachmentId);

  // Per-org daily upload cap (#7263): admit before writing the isolated comms attachment blob (no sha256: not in ludy_kernel.file).
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: bytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  await deps.store.put(storageKey, bytes, contentType);
  let created: { attachment: ProjectCommsAttachmentItem };
  try {
    created = await deps.runtime.execute<{ attachment: ProjectCommsAttachmentItem }>(
      'projects.comms.attachment.create',
      {
        attachmentId,
        projectId,
        threadId,
        messageId,
        filename,
        contentType,
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[project-attachments] failed to roll back uploaded comms blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  return created.attachment;
}

export async function handleProjectCommsAttachmentDownload(deps: {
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
    throw new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }
  const meta = await deps.runtime.query<ProjectCommsAttachmentDownloadMeta>(
    'projects.comms.attachment.download_meta',
    { attachmentId: deps.attachmentId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

const PROOF_ALLOWED_MIME_SET = new Set<string>(PROJECT_PROOF_ALLOWED_MIMES);
const PROOF_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

function safeProofRevisionFilename(rawName: string, contentType: ProjectProofAllowedMime): string {
  const canonicalExt = PROOF_MIME_EXTENSIONS[contentType] ?? 'bin';
  const sanitized = sanitizeAttachmentFilename(rawName, contentType, PROJECT_PROOF_REVISION_FILENAME_MAX);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, PROJECT_PROOF_REVISION_FILENAME_MAX - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'ban-duyet').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

const PDF_MAX_OBJ_STREAMS = 16;
const PDF_MAX_INFLATE_BYTES = 2 * 1024 * 1024;
const PDF_DICT_WINDOW_BYTES = 4096;
const PDF_MAX_TYPE_HITS = 4000;

function isPdfWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x00;
}

function isPdfIdentChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x5f // _
  );
}

function skipPdfWhitespace(latin1: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit && isPdfWhitespace(latin1.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

function findEnclosingDictBounds(latin1: string, anchor: number): { start: number; end: number } | null {
  const minStart = Math.max(0, anchor - PDF_DICT_WINDOW_BYTES);
  let start = -1;
  let backDepth = 0;
  for (let i = anchor - 1; i >= minStart; i -= 1) {
    const c1 = latin1.charCodeAt(i);
    const c2 = i + 1 < latin1.length ? latin1.charCodeAt(i + 1) : 0;
    if (c1 === 0x3e && c2 === 0x3e) {
      backDepth += 1;
      i -= 1;
    } else if (c1 === 0x3c && c2 === 0x3c) {
      if (backDepth === 0) {
        start = i;
        break;
      }
      backDepth -= 1;
      i -= 1;
    }
  }
  if (start === -1) return null;

  const maxEnd = Math.min(latin1.length, anchor + PDF_DICT_WINDOW_BYTES);
  let depth = 1;
  for (let i = start + 2; i + 1 < maxEnd; i += 1) {
    const c1 = latin1.charCodeAt(i);
    const c2 = latin1.charCodeAt(i + 1);
    if (c1 === 0x3c && c2 === 0x3c) {
      depth += 1;
      i += 1;
    } else if (c1 === 0x3e && c2 === 0x3e) {
      depth -= 1;
      if (depth === 0) {
        return { start, end: i + 2 };
      }
      i += 1;
    }
  }
  return null;
}

function scanPdfPageCountInText(latin1: string): number {
  let maxPagesCount = 0;
  let leafCount = 0;
  let pos = 0;
  let hits = 0;

  while (pos < latin1.length && hits < PDF_MAX_TYPE_HITS) {
    const idx = latin1.indexOf('/Type', pos);
    if (idx === -1) break;
    pos = idx + 5;
    hits += 1;

    // Require /Type to be a standalone PDF name token.
    if (pos < latin1.length && isPdfIdentChar(latin1.charCodeAt(pos))) continue;
    const next = skipPdfWhitespace(latin1, pos, Math.min(latin1.length, pos + 64));
    if (latin1.startsWith('/Pages', next)) {
      const after = next + 6;
      if (after < latin1.length && isPdfIdentChar(latin1.charCodeAt(after))) continue;
      const bounds = findEnclosingDictBounds(latin1, idx);
      if (bounds) {
        const dictSlice = latin1.slice(bounds.start, bounds.end);
        const countMatch = /\/Count\s+(\d{1,6})\b/.exec(dictSlice);
        if (countMatch) {
          const n = Number(countMatch[1]);
          if (Number.isInteger(n) && n > maxPagesCount) {
            maxPagesCount = n;
          }
        }
      }
    } else if (latin1.startsWith('/Page', next)) {
      const after = next + 5;
      if (after < latin1.length && isPdfIdentChar(latin1.charCodeAt(after))) continue;
      leafCount += 1;
    }
  }

  return maxPagesCount > 0 ? maxPagesCount : leafCount;
}

function estimatePdfPageCount(bytes: Uint8Array): number {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin1 = buf.toString('latin1');
  let best = scanPdfPageCountInText(latin1);

  // Also inspect bounded FlateDecode /Type /ObjStm streams for PDF 1.5+ compressed page trees
  // (including hybrid PDFs that mix uncompressed /Page objects with a compressed /Pages tree).
  let pos = 0;
  let hits = 0;
  let scanned = 0;
  while (pos < latin1.length && hits < PDF_MAX_TYPE_HITS && scanned < PDF_MAX_OBJ_STREAMS) {
    const idx = latin1.indexOf('/Type', pos);
    if (idx === -1) break;
    pos = idx + 5;
    hits += 1;

    if (pos < latin1.length && isPdfIdentChar(latin1.charCodeAt(pos))) continue;
    const next = skipPdfWhitespace(latin1, pos, Math.min(latin1.length, pos + 64));
    if (!latin1.startsWith('/ObjStm', next)) continue;
    const after = next + 7;
    if (after < latin1.length && isPdfIdentChar(latin1.charCodeAt(after))) continue;

    const bounds = findEnclosingDictBounds(latin1, idx);
    if (!bounds) continue;

    const streamKeywordPos = skipPdfWhitespace(latin1, bounds.end, Math.min(latin1.length, bounds.end + 64));
    if (!latin1.startsWith('stream', streamKeywordPos)) continue;
    let streamStart = streamKeywordPos + 6;
    if (latin1.charCodeAt(streamStart) === 0x0d && latin1.charCodeAt(streamStart + 1) === 0x0a) {
      streamStart += 2;
    } else if (latin1.charCodeAt(streamStart) === 0x0a) {
      streamStart += 1;
    } else {
      continue;
    }

    scanned += 1;
    const streamEnd = latin1.indexOf('endstream', streamStart);
    if (streamEnd <= streamStart) continue;
    pos = streamEnd + 9;
    const slice = buf.subarray(streamStart, streamEnd);
    try {
      const inflated = inflateSync(slice, { maxOutputLength: PDF_MAX_INFLATE_BYTES }).toString('latin1');
      const found = scanPdfPageCountInText(inflated);
      if (found > best) best = found;
    } catch {
      // Ignore non-deflate or malformed compressed object streams.
    }
  }

  return Math.min(Math.max(best, 1), PROJECT_PROOF_REVISION_PAGE_COUNT_MAX);
}

export async function handleProjectProofRevisionUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  proofId: string;
  req: Request;
}): Promise<ProjectProofRevisionUploadResult> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.proofId)) {
    throw new DomainError('PROJECT_PROOF_NOT_FOUND', 404, 'Không tìm thấy bản duyệt bàn giao này trong dự án');
  }
  const projectId = deps.projectId.toLowerCase();
  const proofId = deps.proofId.toLowerCase();

  // Verify project/proof visibility, manager role, and mutable proof state BEFORE reading or parsing upload bytes.
  const precheck = await deps.runtime.query<{ canManage: boolean; proof: { status: string } }>(
    'projects.proof.get',
    { projectId, proofId },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );
  if (!precheck.canManage) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới thực hiện được việc này',
    );
  }
  if (precheck.proof.status === 'archived') {
    throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
  }
  if (precheck.proof.status === 'approved') {
    throw new DomainError(
      'PROJECT_PROOF_ALREADY_APPROVED',
      409,
      'Bản duyệt này đã được chốt duyệt, không thể tải thêm phiên bản mới',
    );
  }

  const { bytes, rawName, declaredType, formNotes } = await readAttachmentUploadRequest(
    deps.req,
    PROJECT_PROOF_REVISION_MAX_BYTES,
  );
  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!PROOF_ALLOWED_MIME_SET.has(classified.contentType)) {
    throw new DomainError(
      'UNSUPPORTED_FILE_TYPE',
      415,
      'Chỉ chấp nhận tệp PNG, JPEG, WebP hoặc PDF cho bản duyệt bàn giao',
    );
  }
  const contentType = classified.contentType as ProjectProofAllowedMime;
  const filename = safeProofRevisionFilename(rawName, contentType);
  // Prefer multipart form field 'notes' (zero custom CORS header needed); fall back to x-proof-notes header for raw uploads.
  const rawNotesSource =
    formNotes !== undefined && formNotes !== null
      ? formNotes
      : deps.req.headers.get('x-proof-notes');
  let notes: string | null = null;
  if (rawNotesSource && rawNotesSource.trim().length > 0) {
    let decoded = rawNotesSource.trim();
    if (formNotes === undefined || formNotes === null) {
      try {
        decoded = decodeURIComponent(decoded).trim();
      } catch {
        // Keep raw trimmed header if not percent-encoded.
      }
    }
    if (decoded.includes('\u0000') || decoded.length > PROJECT_PROOF_REVISION_NOTES_MAX) {
      throw new DomainError('VALIDATION', 422, 'Ghi chú phiên bản bản duyệt không hợp lệ');
    }
    notes = decoded.length > 0 ? decoded : null;
  }

  const sha256 = sha256Hex(bytes);
  const revisionId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, revisionId);

  // Per-org daily upload cap (#7263): admit before PDF page scanning and blob storage writes.
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: bytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  const pageCount = contentType === 'application/pdf' ? estimatePdfPageCount(bytes) : 1;

  await deps.store.put(storageKey, bytes, contentType);
  let created: ProjectProofRevisionUploadResult;
  try {
    created = await deps.runtime.execute<ProjectProofRevisionUploadResult>(
      'projects.proof.revision_add',
      {
        revisionId,
        projectId,
        proofId,
        filename,
        contentType,
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        pageCount,
        notes,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[project-attachments] failed to roll back uploaded proof revision blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  return created;
}

export async function handleProjectProofRevisionDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  revisionId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.revisionId)) {
    throw new DomainError('PROJECT_PROOF_REVISION_NOT_FOUND', 404, 'Không tìm thấy phiên bản tệp của bản duyệt này');
  }
  const meta = await deps.runtime.query<ProjectProofRevisionDownloadMeta>(
    'projects.proof.revision_download_meta',
    { revisionId: deps.revisionId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_PROOF_REVISION_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PROJECT_PROOF_REVISION_NOT_FOUND', 404, 'Không tìm thấy phiên bản tệp của bản duyệt này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

const SITE_LOG_PHOTO_ALLOWED_MIME_SET = new Set<string>(PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES);
const SITE_LOG_PHOTO_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};
const SITE_LOG_PHOTO_KIND_SET = new Set<string>(PROJECT_SITE_LOG_PHOTO_KINDS);

function safeSiteLogPhotoFilename(rawName: string, contentType: ProjectSiteLogPhotoAllowedMime): string {
  const canonicalExt = SITE_LOG_PHOTO_MIME_EXTENSIONS[contentType] ?? 'jpg';
  const sanitized = sanitizeAttachmentFilename(rawName, contentType, PROJECT_SITE_LOG_PHOTO_FILENAME_MAX);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, PROJECT_SITE_LOG_PHOTO_FILENAME_MAX - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'anh-cong-truong').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

export async function handleProjectSiteLogPhotoUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  siteLogId: string;
  req: Request;
}): Promise<ProjectSiteLogPhotoUploadResult> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.siteLogId)) {
    throw new DomainError('PROJECT_SITE_LOG_NOT_FOUND', 404, 'Không tìm thấy nhật ký công trường này trong dự án');
  }
  const projectId = deps.projectId.toLowerCase();
  const siteLogId = deps.siteLogId.toLowerCase();

  // Verify project/site-log visibility and write permissions BEFORE reading or parsing upload bytes.
  const precheck = await deps.runtime.query<{
    canEdit: boolean;
    canManage: boolean;
    siteLog: { status: string; portalVisible: boolean; photos: ReadonlyArray<unknown> };
  }>(
    'projects.site_log.get',
    { projectId, siteLogId },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );
  if (!precheck.canEdit) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      precheck.siteLog.status === 'published'
        ? 'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới tải ảnh vào nhật ký đã phát hành'
        : 'Bạn không có quyền tải ảnh lên nhật ký công trường',
    );
  }
  if (precheck.siteLog.photos.length >= PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG) {
    throw new DomainError('PROJECT_SITE_LOG_PHOTO_LIMIT', 409, 'Mỗi nhật ký công trường chỉ hỗ trợ tối đa 20 ảnh');
  }

  const { bytes, rawName, declaredType, formFields } = await readAttachmentUploadRequest(
    deps.req,
    PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  );
  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!SITE_LOG_PHOTO_ALLOWED_MIME_SET.has(classified.contentType)) {
    throw new DomainError(
      'UNSUPPORTED_FILE_TYPE',
      415,
      'Chỉ chấp nhận ảnh PNG, JPEG hoặc WebP cho nhật ký công trường',
    );
  }
  const contentType = classified.contentType as ProjectSiteLogPhotoAllowedMime;
  const filename = safeSiteLogPhotoFilename(rawName, contentType);

  const rawKind = (formFields?.photoKind ?? deps.req.headers.get('x-site-log-photo-kind') ?? 'progress').trim().toLowerCase();
  if (!SITE_LOG_PHOTO_KIND_SET.has(rawKind)) {
    throw new DomainError('VALIDATION', 422, 'Loại ảnh công trường không hợp lệ');
  }
  const photoKind = rawKind as ProjectSiteLogPhotoKind;

  const rawCaption = formFields?.caption ?? deps.req.headers.get('x-site-log-caption') ?? '';
  let caption = rawCaption.trim();
  if (formFields?.caption === undefined && caption.length > 0) {
    try {
      caption = decodeURIComponent(caption).trim();
    } catch {
      // Keep raw trimmed header if not percent-encoded.
    }
  }
  if (caption.includes('\u0000') || caption.length > PROJECT_SITE_LOG_PHOTO_CAPTION_MAX) {
    throw new DomainError('VALIDATION', 422, 'Chú thích ảnh công trường không hợp lệ');
  }

  const rawPortalVisible = (formFields?.portalVisible ?? deps.req.headers.get('x-site-log-portal-visible') ?? '').trim().toLowerCase();
  let portalVisible = false;
  if (rawPortalVisible === 'true' || rawPortalVisible === '1') {
    portalVisible = true;
  } else if (rawPortalVisible === '' || rawPortalVisible === 'false' || rawPortalVisible === '0') {
    portalVisible = false;
  } else {
    throw new DomainError('VALIDATION', 422, 'Giá trị hiển thị cổng khách hàng không hợp lệ');
  }

  if (portalVisible && !precheck.canManage) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới bật hiển thị ảnh trên cổng khách hàng',
    );
  }

  let sortOrder: number | undefined;
  const rawSortOrder = (formFields?.sortOrder ?? deps.req.headers.get('x-site-log-sort-order') ?? '').trim();
  if (rawSortOrder.length > 0) {
    if (!/^\d+$/.test(rawSortOrder)) {
      throw new DomainError('VALIDATION', 422, 'Thứ tự ảnh công trường không hợp lệ');
    }
    const parsed = Number(rawSortOrder);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10000) {
      throw new DomainError('VALIDATION', 422, 'Thứ tự ảnh công trường không hợp lệ');
    }
    sortOrder = parsed;
  }

  const cleanedBytes = stripSiteLogPhotoMetadata(bytes, contentType);
  if (cleanedBytes.byteLength > PROJECT_SITE_LOG_PHOTO_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Ảnh nhật ký công trường vượt quá dung lượng tối đa 10 MB');
  }
  const sha256 = sha256Hex(cleanedBytes);
  const photoId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, photoId);

  // Per-org daily upload cap (#7263): admit before writing the isolated site log photo blob.
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: cleanedBytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  await deps.store.put(storageKey, cleanedBytes, contentType);
  let created: ProjectSiteLogPhotoUploadResult;
  try {
    created = await deps.runtime.execute<ProjectSiteLogPhotoUploadResult>(
      'projects.site_log.photo_attach',
      {
        photoId,
        projectId,
        siteLogId,
        photoKind,
        caption,
        portalVisible,
        ...(sortOrder !== undefined ? { sortOrder } : {}),
        filename,
        contentType,
        sizeBytes: cleanedBytes.byteLength,
        sha256,
        storageKey,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[project-attachments] failed to roll back uploaded site log photo blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  return created;
}

export async function handleProjectSiteLogPhotoDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  photoId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!UUID_RE.test(deps.photoId)) {
    throw new DomainError('PROJECT_SITE_LOG_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nhật ký công trường này');
  }
  const meta = await deps.runtime.query<ProjectSiteLogPhotoDownloadMeta>(
    'projects.site_log.photo_download_meta',
    { photoId: deps.photoId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PROJECT_SITE_LOG_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nhật ký công trường này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  });
}

const PUNCH_PHOTO_ALLOWED_MIME_SET = new Set<string>(PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES);
const PUNCH_PHOTO_KIND_SET = new Set<string>(PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT);

function safePunchPhotoFilename(
  rawName: string,
  contentType: ProjectPunchItemPhotoAllowedMime,
): string {
  const canonicalExt = SITE_LOG_PHOTO_MIME_EXTENSIONS[contentType] ?? 'jpg';
  const sanitized = sanitizeAttachmentFilename(rawName, contentType, PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'anh-nghiem-thu').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

export async function handleProjectPunchItemPhotoUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  punchItemId: string;
  req: Request;
}): Promise<ProjectPunchItemPhotoMutateResult> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.punchItemId)) {
    throw new DomainError('PROJECT_PUNCH_ITEM_NOT_FOUND', 404, 'Không tìm thấy hạng mục lỗi này trong dự án');
  }
  const projectId = deps.projectId.toLowerCase();
  const punchItemId = deps.punchItemId.toLowerCase();

  // Verify project/punch-item visibility, lock status, photo cap, and write permission BEFORE reading upload bytes.
  const precheck = await deps.runtime.query<{
    canEdit: boolean;
    item: { status: string };
    photos: ReadonlyArray<unknown>;
  }>(
    'projects.punch_item.get',
    { projectId, punchItemId },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );
  if (precheck.item.status === 'verified' || precheck.item.status === 'waived') {
    throw new DomainError(
      'PROJECT_PUNCH_ITEM_LOCKED',
      409,
      'Không thể thêm ảnh vào hạng mục đã nghiệm thu hoặc đã miễn trừ',
    );
  }
  if (!precheck.canEdit) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Bạn không có quyền tải ảnh lên hạng mục lỗi này',
    );
  }
  if (precheck.photos.length >= PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM) {
    throw new DomainError(
      'PROJECT_PUNCH_ITEM_PHOTO_LIMIT',
      409,
      `Mỗi hạng mục lỗi chỉ đính kèm tối đa ${PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM} ảnh`,
    );
  }

  const { bytes, rawName, declaredType, formFields } = await readAttachmentUploadRequest(
    deps.req,
    PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES,
  );
  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!PUNCH_PHOTO_ALLOWED_MIME_SET.has(classified.contentType)) {
    throw new DomainError(
      'UNSUPPORTED_FILE_TYPE',
      415,
      'Chỉ chấp nhận ảnh PNG, JPEG hoặc WebP cho ảnh nghiệm thu',
    );
  }
  const contentType = classified.contentType as ProjectPunchItemPhotoAllowedMime;
  const filename = safePunchPhotoFilename(rawName, contentType);

  const rawKind = (formFields?.kind ?? deps.req.headers.get('x-punch-photo-kind') ?? 'before')
    .trim()
    .toLowerCase();
  if (!PUNCH_PHOTO_KIND_SET.has(rawKind)) {
    throw new DomainError('VALIDATION', 422, 'Loại ảnh nghiệm thu không hợp lệ');
  }
  const kind = rawKind as ProjectPunchItemPhotoKindContract;

  const rawCaption = formFields?.caption ?? deps.req.headers.get('x-punch-photo-caption') ?? '';
  let caption = rawCaption.trim();
  if (formFields?.caption === undefined && caption.length > 0) {
    try {
      caption = decodeURIComponent(caption).trim();
    } catch {
      // Keep raw trimmed header if not percent-encoded.
    }
  }
  if (caption.includes('\u0000') || caption.length > PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX) {
    throw new DomainError('VALIDATION', 422, 'Chú thích ảnh nghiệm thu không hợp lệ');
  }

  const cleanedBytes = stripSiteLogPhotoMetadata(bytes, contentType);
  if (cleanedBytes.byteLength > PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Ảnh nghiệm thu vượt quá dung lượng tối đa 10 MB');
  }
  const sha256 = sha256Hex(cleanedBytes);
  const photoId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, photoId);

  // Per-org daily upload cap (#7263): admit before writing the isolated punch photo blob.
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: cleanedBytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  await deps.store.put(storageKey, cleanedBytes, contentType);
  let created: ProjectPunchItemPhotoMutateResult;
  try {
    created = await deps.runtime.execute<ProjectPunchItemPhotoMutateResult>(
      'projects.punch_item.photo_attach',
      {
        photoId,
        projectId,
        punchItemId,
        kind,
        storageKey,
        caption,
        filename,
        contentType,
        sizeBytes: cleanedBytes.byteLength,
        sha256,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[project-attachments] failed to roll back uploaded punch item photo blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  return created;
}

export async function handleProjectPunchItemPhotoDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  photoId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.photoId)) {
    throw new DomainError('PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nghiệm thu này');
  }
  const meta = await deps.runtime.query<ProjectPunchItemPhotoDownloadMeta>(
    'projects.punch_item.photo_download_meta',
    { photoId: deps.photoId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nghiệm thu này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  });
}

const EQUIPMENT_PHOTO_ALLOWED_MIME_SET = new Set<string>(PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES);
const EQUIPMENT_PHOTO_KIND_SET = new Set<string>(PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT);

function safeEquipmentPhotoFilename(
  rawName: string,
  contentType: ProjectEquipmentPhotoAllowedMime,
): string {
  const canonicalExt = SITE_LOG_PHOTO_MIME_EXTENSIONS[contentType] ?? 'jpg';
  const sanitized = sanitizeAttachmentFilename(rawName, contentType, PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'anh-thiet-bi').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

export async function handleProjectEquipmentPhotoUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  checkoutId: string;
  req: Request;
}): Promise<ProjectEquipmentPhotoMutateResult> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.checkoutId)) {
    throw new DomainError(
      'PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND',
      404,
      'Không tìm thấy phiếu mượn thiết bị này trong dự án',
    );
  }
  const projectId = deps.projectId.toLowerCase();
  const checkoutId = deps.checkoutId.toLowerCase();

  // Verify project/checkout visibility, lock status, photo cap, and manager permission BEFORE reading upload bytes.
  const precheck = await deps.runtime.query<{
    canManage: boolean;
    checkout: { status: string };
    photos: ReadonlyArray<unknown>;
  }>(
    'projects.equipment_checkout.get',
    { projectId, checkoutId },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );
  if (!precheck.canManage) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản lý dự án, quản trị viên hoặc chủ sở hữu mới có thể tải ảnh tình trạng thiết bị',
    );
  }
  if (precheck.checkout.status === 'cancelled') {
    throw new DomainError(
      'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
      409,
      'Không thể thêm ảnh vào phiếu mượn thiết bị đã hủy',
    );
  }
  if (precheck.photos.length >= PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT) {
    throw new DomainError(
      'PROJECT_EQUIPMENT_PHOTO_LIMIT',
      409,
      `Mỗi phiếu mượn thiết bị chỉ đính kèm tối đa ${PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT} ảnh`,
    );
  }

  const { bytes, rawName, declaredType, formFields } = await readAttachmentUploadRequest(
    deps.req,
    PROJECT_EQUIPMENT_PHOTO_MAX_BYTES,
  );
  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!EQUIPMENT_PHOTO_ALLOWED_MIME_SET.has(classified.contentType)) {
    throw new DomainError(
      'UNSUPPORTED_FILE_TYPE',
      415,
      'Chỉ chấp nhận ảnh PNG, JPEG hoặc WebP cho ảnh tình trạng thiết bị',
    );
  }
  const mimeType = classified.contentType as ProjectEquipmentPhotoAllowedMime;
  const filename = safeEquipmentPhotoFilename(rawName, mimeType);

  const rawKind = (formFields?.kind ?? deps.req.headers.get('x-equipment-photo-kind') ?? 'checkout')
    .trim()
    .toLowerCase();
  if (!EQUIPMENT_PHOTO_KIND_SET.has(rawKind)) {
    throw new DomainError('VALIDATION', 422, 'Loại ảnh tình trạng thiết bị không hợp lệ');
  }
  const kind = rawKind as ProjectEquipmentPhotoKindContract;

  const rawCaption = formFields?.caption ?? deps.req.headers.get('x-equipment-photo-caption') ?? '';
  let caption = rawCaption.trim();
  if (formFields?.caption === undefined && caption.length > 0) {
    try {
      caption = decodeURIComponent(caption).trim();
    } catch {
      // Keep raw trimmed header if not percent-encoded.
    }
  }
  if (caption.includes('\u0000') || caption.length > PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX) {
    throw new DomainError('VALIDATION', 422, 'Chú thích ảnh tình trạng thiết bị không hợp lệ');
  }

  const cleanedBytes = stripSiteLogPhotoMetadata(bytes, mimeType);
  if (cleanedBytes.byteLength > PROJECT_EQUIPMENT_PHOTO_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Ảnh tình trạng thiết bị vượt quá dung lượng tối đa 10 MB');
  }
  const sha256 = sha256Hex(cleanedBytes);
  const photoId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, photoId);

  // Per-org daily upload cap (#7263): admit before writing the isolated equipment photo blob.
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: cleanedBytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  await deps.store.put(storageKey, cleanedBytes, mimeType);
  let created: ProjectEquipmentPhotoMutateResult;
  try {
    created = await deps.runtime.execute<ProjectEquipmentPhotoMutateResult>(
      'projects.equipment_photo.attach',
      {
        photoId,
        projectId,
        checkoutId,
        kind,
        storageKey,
        caption,
        filename,
        mimeType,
        byteSize: cleanedBytes.byteLength,
        sha256,
        ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[project-attachments] failed to roll back uploaded equipment photo blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  return created;
}

export async function handleProjectEquipmentPhotoDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  photoId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.photoId)) {
    throw new DomainError(
      'PROJECT_EQUIPMENT_PHOTO_NOT_FOUND',
      404,
      'Không tìm thấy ảnh tình trạng thiết bị này',
    );
  }
  const meta = await deps.runtime.query<ProjectEquipmentPhotoDownloadMeta>(
    'projects.equipment_photo.download_meta',
    { photoId: deps.photoId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_EQUIPMENT_PHOTO_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError(
        'PROJECT_EQUIPMENT_PHOTO_NOT_FOUND',
        404,
        'Không tìm thấy ảnh tình trạng thiết bị này',
      );
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.mimeType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  });
}

const DRAWING_REVISION_ALLOWED_MIME_SET = new Set<string>(PROJECT_DRAWING_REVISION_ALLOWED_MIMES);
const DRAWING_REVISION_MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function safeDrawingRevisionFilename(
  rawName: string,
  mimeType: ProjectDrawingRevisionAllowedMime,
): string {
  const canonicalExt = DRAWING_REVISION_MIME_EXTENSIONS[mimeType] ?? 'pdf';
  const sanitized = sanitizeAttachmentFilename(rawName, mimeType, PROJECT_DRAWING_REVISION_FILENAME_MAX);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, PROJECT_DRAWING_REVISION_FILENAME_MAX - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'ban-ve').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

export async function handleProjectDrawingRevisionUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  projectId: string;
  drawingId: string;
  req: Request;
  onTokenChecked?: () => void;
}): Promise<{ result: ProjectDrawingRevisionMutateResult; replayed: boolean }> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.projectId) || !UUID_RE.test(deps.drawingId)) {
    throw new DomainError(
      'PROJECT_DRAWING_NOT_FOUND',
      404,
      'Không tìm thấy bản vẽ này trong dự án',
    );
  }
  const projectId = deps.projectId.toLowerCase();
  const drawingId = deps.drawingId.toLowerCase();

  const rawHeaderUploadToken = deps.req.headers.get('x-drawing-upload-token')?.trim() ?? '';
  if (rawHeaderUploadToken.length > 0 && !UUID_RE.test(rawHeaderUploadToken)) {
    throw new DomainError('VALIDATION', 422, 'Khóa tải lên phiên bản bản vẽ không hợp lệ');
  }
  const headerUploadToken =
    rawHeaderUploadToken.length > 0 ? rawHeaderUploadToken.toLowerCase() : null;

  const rawHeaderRevisionCode = deps.req.headers.get('x-drawing-revision-code')?.trim() ?? '';
  const contentTypeHeader = deps.req.headers.get('content-type')?.toLowerCase() ?? '';
  const mayCarryFormToken = headerUploadToken !== null || contentTypeHeader.includes('multipart/form-data');

  // Verify project/drawing visibility and manager permission BEFORE reading upload bytes.
  // Note: projects.drawing.get returns canManage=false on archived projects; when a header
  // upload token is present on an archived project, defer to find_by_upload_token (which checks
  // manager RBAC + uploader ownership without the archived gate) so post-commit replays succeed.
  const precheck = await deps.runtime.query<{
    canManage: boolean;
    drawing: { status: string };
    revisions: ReadonlyArray<unknown>;
  }>(
    'projects.drawing.get',
    { projectId, drawingId },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  const lookupExistingUpload = async (
    token: string,
    expectedRevisionCode: string | null,
  ): Promise<ProjectDrawingRevisionMutateResult | null> => {
    const found = await deps.runtime.query<ProjectDrawingRevisionUploadTokenLookupResult>(
      'projects.drawing_revision.find_by_upload_token',
      { projectId, drawingId, clientUploadToken: token },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
    deps.onTokenChecked?.();
    if (found.status === 'not_found') return null;
    if (found.status === 'foreign_owner') {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_UPLOAD_TOKEN_TAKEN',
        409,
        'Khóa tải lên phiên bản bản vẽ này đã được sử dụng bởi người dùng khác',
      );
    }
    if (
      expectedRevisionCode !== null &&
      found.result.revision.revisionCode.toLowerCase() !== expectedRevisionCode.toLowerCase()
    ) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Khóa tải lên phiên bản bản vẽ đã được dùng cho mã phiên bản khác',
      );
    }
    return found.result;
  };

  if (!precheck.canManage) {
    if (headerUploadToken) {
      const archivedProjectMatch = await lookupExistingUpload(
        headerUploadToken,
        rawHeaderRevisionCode || null,
      );
      if (archivedProjectMatch) {
        return { result: archivedProjectMatch, replayed: true };
      }
    }
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản lý dự án, quản trị viên hoặc chủ sở hữu mới có thể tải phiên bản bản vẽ',
    );
  }

  // Non-multipart requests without an upload-token header cannot carry a replay token,
  // so reject archived/full drawings before buffering any bytes.
  if (!mayCarryFormToken) {
    if (precheck.drawing.status !== 'active') {
      throw new DomainError(
        'PROJECT_DRAWING_ARCHIVED',
        409,
        'Bản vẽ đã được lưu trữ nên không thể tải thêm phiên bản mới',
      );
    }
    if (precheck.revisions.length >= PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING) {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_LIMIT',
        409,
        `Mỗi bản vẽ chỉ hỗ trợ tối đa ${PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING} phiên bản`,
      );
    }
  }

  const { bytes, rawName, declaredType, formFields } = await readAttachmentUploadRequest(
    deps.req,
    PROJECT_DRAWING_REVISION_MAX_BYTES,
  );

  const rawFormUploadToken = formFields?.clientUploadToken?.trim() ?? '';
  if (rawFormUploadToken.length > 0 && !UUID_RE.test(rawFormUploadToken)) {
    throw new DomainError('VALIDATION', 422, 'Khóa tải lên phiên bản bản vẽ không hợp lệ');
  }
  const formUploadToken =
    rawFormUploadToken.length > 0 ? rawFormUploadToken.toLowerCase() : null;
  if (headerUploadToken && formUploadToken && headerUploadToken !== formUploadToken) {
    throw new DomainError('VALIDATION', 422, 'Khóa tải lên phiên bản bản vẽ không khớp');
  }
  const clientUploadToken = headerUploadToken ?? formUploadToken;

  const rawFormRevisionCode = formFields?.revisionCode?.trim() ?? '';
  if (
    rawHeaderRevisionCode.length > 0 &&
    rawFormRevisionCode.length > 0 &&
    rawHeaderRevisionCode !== rawFormRevisionCode
  ) {
    throw new DomainError('VALIDATION', 422, 'Mã phiên bản bản vẽ không khớp');
  }
  const rawRevisionCode = rawFormRevisionCode || rawHeaderRevisionCode;
  if (
    rawRevisionCode.length === 0 ||
    rawRevisionCode.length > PROJECT_DRAWING_REVISION_CODE_MAX ||
    rawRevisionCode.includes('\u0000') ||
    rawRevisionCode.includes('\r') ||
    rawRevisionCode.includes('\n') ||
    !PROJECT_DRAWING_CODE_PATTERN.test(rawRevisionCode)
  ) {
    throw new DomainError('VALIDATION', 422, 'Mã phiên bản bản vẽ không hợp lệ');
  }
  const revisionCode = rawRevisionCode;

  // Reconcile both header and form-field upload tokens BEFORE create-only active/limit guards.
  if (clientUploadToken) {
    const existing = await lookupExistingUpload(clientUploadToken, revisionCode);
    if (existing) {
      return { result: existing, replayed: true };
    }
  }

  if (mayCarryFormToken) {
    if (precheck.drawing.status !== 'active') {
      throw new DomainError(
        'PROJECT_DRAWING_ARCHIVED',
        409,
        'Bản vẽ đã được lưu trữ nên không thể tải thêm phiên bản mới',
      );
    }
    if (precheck.revisions.length >= PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING) {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_LIMIT',
        409,
        `Mỗi bản vẽ chỉ hỗ trợ tối đa ${PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING} phiên bản`,
      );
    }
  }

  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!DRAWING_REVISION_ALLOWED_MIME_SET.has(classified.contentType)) {
    throw new DomainError(
      'UNSUPPORTED_FILE_TYPE',
      415,
      'Chỉ chấp nhận tệp PDF, PNG, JPEG hoặc WebP cho phiên bản bản vẽ',
    );
  }
  const mimeType = classified.contentType as ProjectDrawingRevisionAllowedMime;
  const filename = safeDrawingRevisionFilename(rawName, mimeType);

  const rawStatus = (
    formFields?.status ??
    deps.req.headers.get('x-drawing-revision-status') ??
    'draft'
  )
    .trim()
    .toLowerCase();
  if (rawStatus !== 'draft' && rawStatus !== 'in_review') {
    throw new DomainError(
      'VALIDATION',
      422,
      'Trạng thái khởi tạo phiên bản bản vẽ chỉ có thể là nháp hoặc đang duyệt',
    );
  }
  const status: 'draft' | 'in_review' = rawStatus;

  const rawChangeSummary =
    formFields?.changeSummary ?? deps.req.headers.get('x-drawing-change-summary') ?? '';
  let changeSummary = rawChangeSummary.trim();
  if (formFields?.changeSummary === undefined && changeSummary.length > 0) {
    try {
      changeSummary = decodeURIComponent(changeSummary).trim();
    } catch {
      // Keep raw trimmed header if not percent-encoded.
    }
  }
  if (
    changeSummary.includes('\u0000') ||
    changeSummary.length > PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX
  ) {
    throw new DomainError('VALIDATION', 422, 'Tóm tắt thay đổi phiên bản bản vẽ không hợp lệ');
  }

  const rawReviewNote =
    formFields?.reviewNote ?? deps.req.headers.get('x-drawing-review-note') ?? '';
  let reviewNote = rawReviewNote.trim();
  if (formFields?.reviewNote === undefined && reviewNote.length > 0) {
    try {
      reviewNote = decodeURIComponent(reviewNote).trim();
    } catch {
      // Keep raw trimmed header if not percent-encoded.
    }
  }
  if (
    reviewNote.includes('\u0000') ||
    reviewNote.length > PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX
  ) {
    throw new DomainError('VALIDATION', 422, 'Ghi chú rà soát phiên bản bản vẽ không hợp lệ');
  }

  // Strip EXIF/device metadata from raster images only; preserve PDF bytes intact after magic-byte check.
  const storedBytes =
    mimeType === 'application/pdf' ? bytes : stripSiteLogPhotoMetadata(bytes, mimeType);
  if (storedBytes.byteLength === 0) {
    throw new DomainError('NO_FILE', 400, 'Tệp phiên bản bản vẽ rỗng');
  }
  if (storedBytes.byteLength > PROJECT_DRAWING_REVISION_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp phiên bản bản vẽ vượt quá giới hạn 25 MB');
  }

  const sha256 = sha256Hex(storedBytes);
  const revisionId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, revisionId);

  // Per-org daily upload cap (#7263): admit before writing the isolated drawing revision blob.
  const admitted = await deps.runtime.execute<{ counted: boolean; storageReservationId?: string }>(
    'kernel.file.upload.admit',
    { sizeBytes: storedBytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );
  const storageReservationId = admitted?.storageReservationId;
  const releaseFailedReservation = async (
    releaseCause: 'blob_put_failed' | 'commit_failed' | 'replay_race',
  ): Promise<void> => {
    if (!storageReservationId) return;
    await deps.runtime
      .execute(
        'kernel.file.upload.release_failed_reservation',
        { reservationId: storageReservationId, sizeBytes: storedBytes.byteLength, releaseCause },
        { actor: actorOf(deps.user), orgId: deps.orgId },
      )
      .catch((releaseErr: unknown) => {
        console.error(
          '[project-attachments] failed to release drawing revision storage reservation',
          releaseErr instanceof Error ? releaseErr.name : 'error',
        );
      });
  };

  try {
    await deps.store.put(storageKey, storedBytes, mimeType);
  } catch (error) {
    await releaseFailedReservation('blob_put_failed');
    throw error;
  }

  let created: ProjectDrawingRevisionMutateResult;
  try {
    created = await deps.runtime.execute<ProjectDrawingRevisionMutateResult>(
      'projects.drawing_revision.create',
      {
        revisionId,
        projectId,
        drawingId,
        revisionCode,
        status,
        storageKey,
        filename,
        mimeType,
        byteSize: storedBytes.byteLength,
        sha256,
        changeSummary,
        reviewNote,
        ...(storageReservationId ? { storageReservationId } : {}),
        ...(clientUploadToken ? { clientUploadToken } : {}),
      },
      { actor: actorOf(deps.user), orgId: deps.orgId },
    );
  } catch (error) {
    await deps.store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[project-attachments] failed to roll back uploaded drawing revision blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    const isReplayRaceCandidate =
      Boolean(clientUploadToken) &&
      error instanceof DomainError &&
      (error.code === 'PROJECT_DRAWING_REVISION_UPLOAD_TOKEN_TAKEN' ||
        error.code === 'PROJECT_DRAWING_REVISION_CODE_TAKEN' ||
        error.code === 'PROJECT_DRAWING_REVISION_LIMIT' ||
        error.code === 'PROJECT_DRAWING_ARCHIVED' ||
        error.code === 'PROJECT_ARCHIVED' ||
        error.code === 'CONFLICT');
    let raced: ProjectDrawingRevisionMutateResult | null = null;
    try {
      if (isReplayRaceCandidate && clientUploadToken) {
        raced = await lookupExistingUpload(clientUploadToken, revisionCode);
      }
    } finally {
      await releaseFailedReservation(raced ? 'replay_race' : 'commit_failed');
    }
    if (raced) {
      return { result: raced, replayed: true };
    }
    throw error;
  }

  return { result: created, replayed: false };
}

export async function handleProjectDrawingRevisionDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  revisionId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.revisionId)) {
    throw new DomainError(
      'PROJECT_DRAWING_REVISION_NOT_FOUND',
      404,
      'Không tìm thấy phiên bản bản vẽ này',
    );
  }
  const meta = await deps.runtime.query<ProjectDrawingRevisionDownloadMeta>(
    'projects.drawing_revision.download_meta',
    { revisionId: deps.revisionId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );
  if (!meta.storageKey.startsWith(`projects/${deps.orgId}/`)) {
    throw new DomainError(
      'PROJECT_DRAWING_REVISION_NOT_FOUND',
      404,
      'Không tìm thấy phiên bản bản vẽ này',
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_DRAWING_REVISION_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_NOT_FOUND',
        404,
        'Không tìm thấy phiên bản bản vẽ này',
      );
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.mimeType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  });
}
