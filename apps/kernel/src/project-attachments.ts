// SPDX-License-Identifier: AGPL-3.0-only
// HTTP edge helpers for isolated project task attachments (#6340, docs/plan/projects-software-core.md §2.3, ADR-0064):
// streaming <= 25 MiB byte cap, magic-byte MIME classification, forced Content-Disposition: attachment + sandbox CSP,
// and BlobStore put/rollback without ever touching ludy_kernel.file.
import { randomUUID } from 'node:crypto';
import {
  PROJECT_COMMS_ATTACHMENT_FILENAME_MAX,
  PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
  PROJECT_TASK_ATTACHMENT_FILENAME_MAX,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  type ProjectCommsAttachmentItem,
  type ProjectTaskAttachment,
} from '@ludy/kernel-contract';
import type {
  ProjectCommsAttachmentDownloadMeta,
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
