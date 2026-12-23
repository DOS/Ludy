// SPDX-License-Identifier: AGPL-3.0-only
// HTTP edge helpers for isolated project task attachments (#6340, docs/plan/projects-software-core.md §2.3, ADR-0064):
// streaming <= 25 MiB byte cap, magic-byte MIME classification, forced Content-Disposition: attachment + sandbox CSP,
// and BlobStore put/rollback without ever touching ludy_kernel.file.
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import {
  PROJECT_COMMS_ATTACHMENT_FILENAME_MAX,
  PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
  PROJECT_PROOF_ALLOWED_MIMES,
  PROJECT_PROOF_REVISION_FILENAME_MAX,
  PROJECT_PROOF_REVISION_MAX_BYTES,
  PROJECT_PROOF_REVISION_NOTES_MAX,
  PROJECT_PROOF_REVISION_PAGE_COUNT_MAX,
  PROJECT_TASK_ATTACHMENT_FILENAME_MAX,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  type ProjectCommsAttachmentItem,
  type ProjectProofAllowedMime,
  type ProjectProofRevisionUploadResult,
  type ProjectTaskAttachment,
} from '@ludy/kernel-contract';
import type {
  ProjectCommsAttachmentDownloadMeta,
  ProjectProofRevisionDownloadMeta,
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
  const { bytes, rawName, declaredType } = await readAttachmentUploadRequest(deps.req, PROJECT_TASK_ATTACHMENT_MAX_BYTES);
  const { contentType } = classifyAttachmentBytes(bytes, rawName, declaredType);
  const filename = sanitizeAttachmentFilename(rawName, contentType, PROJECT_TASK_ATTACHMENT_FILENAME_MAX);
  const sha256 = sha256Hex(bytes);
  const attachmentId = randomUUID();
  const storageKey = projectTaskAttachmentKey(deps.orgId, attachmentId);

  // Per-org daily upload cap (#7263): admit before writing the isolated attachment blob (no sha256: not in ludy_kernel.file).
  await deps.runtime.execute(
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
        filename,
        contentType,
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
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
  await deps.runtime.execute(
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

function scanPdfPageCountInText(latin1: string): number {
  let maxPagesCount = 0;
  // Prefer the root /Type /Pages dictionary's /Count N over raw /Type /Page leaf counts.
  const pagesDictRe = /<<(?:[^<>]|<<[^<>]*>>)*\/Type\s*\/Pages\b(?:[^<>]|<<[^<>]*>>)*>>/g;
  for (const match of latin1.matchAll(pagesDictRe)) {
    const countMatch = /\/Count\s+(\d+)/.exec(match[0]);
    if (countMatch) {
      const n = Number(countMatch[1]);
      if (Number.isInteger(n) && n > maxPagesCount) {
        maxPagesCount = n;
      }
    }
  }
  if (maxPagesCount > 0) {
    return maxPagesCount;
  }
  const leafMatches = latin1.match(/\/Type\s*\/Page(?![a-zA-Z0-9_])/g);
  return leafMatches ? leafMatches.length : 0;
}

function estimatePdfPageCount(bytes: Uint8Array): number {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin1 = buf.toString('latin1');
  let best = scanPdfPageCountInText(latin1);

  // Also inspect bounded FlateDecode /Type /ObjStm streams for PDF 1.5+ compressed page trees.
  if (best <= 1) {
    const objStmRe = /<<(?:[^<>]|<<[^<>]*>>)*\/Type\s*\/ObjStm\b(?:[^<>]|<<[^<>]*>>)*>>\s*stream\r?\n/g;
    let scanned = 0;
    for (const match of latin1.matchAll(objStmRe)) {
      if (scanned >= PDF_MAX_OBJ_STREAMS) break;
      scanned += 1;
      const start = (match.index ?? 0) + match[0].length;
      const end = latin1.indexOf('endstream', start);
      if (end <= start) continue;
      const slice = buf.subarray(start, end);
      try {
        const inflated = inflateSync(slice, { maxOutputLength: PDF_MAX_INFLATE_BYTES }).toString('latin1');
        const found = scanPdfPageCountInText(inflated);
        if (found > best) best = found;
      } catch {
        // Ignore non-deflate or malformed compressed object streams.
      }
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
  const pageCount = contentType === 'application/pdf' ? estimatePdfPageCount(bytes) : 1;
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

  // Per-org daily upload cap (#7263): admit before writing the isolated proof revision blob.
  await deps.runtime.execute(
    'kernel.file.upload.admit',
    { sizeBytes: bytes.byteLength },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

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
