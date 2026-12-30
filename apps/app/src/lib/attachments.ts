// SPDX-License-Identifier: AGPL-3.0-only
// Shared browser attachment helpers (clipboard extraction, blob download, and project task attachment transfers).
import {
  MAIL_ATTACHMENTS_MAX_BYTES,
  MESSENGER_DOC_MAX_BYTES,
  MESSENGER_IMAGE_MAX_BYTES,
  MESSENGER_INLINE_IMAGE_TYPES,
  PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  type MailDraftAttachResult,
  type MessengerAttachmentView,
  type ProjectCommsAttachmentItem,
  type ProjectTaskAttachment,
} from '@ludy/kernel-contract';
import { ClientError, retryWhileBusy } from './errors.ts';
import { apiFetch } from './http-fetch.ts';

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface ClipboardLike {
  items?: ArrayLike<{ kind: string; type: string; getAsFile: () => File | null }> | null;
  files?: ArrayLike<File> | null;
}

export function extractClipboardFiles(clipboardData: ClipboardLike | null | undefined, now = Date.now()): File[] {
  if (!clipboardData) return [];
  const raw: File[] = [];
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) raw.push(file);
    }
  }
  if (raw.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const file = clipboardData.files[i];
      if (file) raw.push(file);
    }
  }
  return raw.map((file, idx) => {
    const trimmed = file.name.trim();
    const genericImage = trimmed === '' || trimmed === 'image.png' || trimmed === 'blob';
    if (!genericImage) return file;
    const ext = EXT_BY_MIME[file.type.toLowerCase()] ?? 'png';
    const stamp = idx === 0 ? `${now}` : `${now}-${idx + 1}`;
    return new File([file], `anh-chup-${stamp}.${ext}`, {
      type: file.type || 'image/png',
      lastModified: file.lastModified || now,
    });
  });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function postAttachmentFile<T>(
  url: string,
  file: File,
  maxBytes: number,
  orgSlug: string | null | undefined,
  onEmpty: () => ClientError,
  onTooLarge: () => ClientError,
  extraFields?: Readonly<Record<string, string>>,
): Promise<T> {
  if (file.size === 0) throw onEmpty();
  if (file.size > maxBytes) throw onTooLarge();
  const form = new FormData();
  form.append('file', file, file.name || 'dinh-kem');
  if (extraFields) {
    for (const [key, value] of Object.entries(extraFields)) {
      form.append(key, value);
    }
  }
  const response = await retryWhileBusy(() =>
    apiFetch(url, {
      method: 'POST',
      body: form,
      ...(orgSlug === undefined ? {} : { orgSlug }),
    }),
  );
  const data = (await response.json()) as { attachment: T };
  return data.attachment;
}

export async function uploadProjectTaskAttachment(
  projectId: string,
  projectTaskId: string,
  file: File,
  orgSlug?: string | null,
  commentId?: string | null,
): Promise<ProjectTaskAttachment> {
  return postAttachmentFile<ProjectTaskAttachment>(
    `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(projectTaskId)}/attachments`,
    file,
    PROJECT_TASK_ATTACHMENT_MAX_BYTES,
    orgSlug,
    () =>
      new ClientError('projects.softwareMeta.attachments.emptyFile', (t) =>
        t('projects.softwareMeta.attachments.emptyFile'),
      ),
    () =>
      new ClientError('projects.softwareMeta.attachments.fileTooLarge', (t) =>
        t('projects.softwareMeta.attachments.fileTooLarge', { name: file.name || 'dinh-kem' }),
      ),
    commentId ? { commentId } : undefined,
  );
}

export async function fetchProjectTaskAttachmentBlob(
  attachmentId: string,
  orgSlug?: string | null,
): Promise<Blob> {
  const response = await apiFetch(
    `/api/projects/attachments/${encodeURIComponent(attachmentId)}`,
    orgSlug === undefined ? {} : { orgSlug },
  );
  return response.blob();
}

export async function uploadProjectCommsAttachment(
  projectId: string,
  threadId: string,
  messageId: string,
  file: File,
  orgSlug?: string | null,
): Promise<ProjectCommsAttachmentItem> {
  return postAttachmentFile<ProjectCommsAttachmentItem>(
    `/api/projects/${encodeURIComponent(projectId)}/comms/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/attachments`,
    file,
    PROJECT_COMMS_ATTACHMENT_MAX_BYTES,
    orgSlug,
    () =>
      new ClientError('projects.softwareMeta.attachments.emptyFile', (t) =>
        t('projects.softwareMeta.attachments.emptyFile'),
      ),
    () =>
      new ClientError('projects.softwareMeta.attachments.fileTooLarge', (t) =>
        t('projects.softwareMeta.attachments.fileTooLarge', { name: file.name || 'dinh-kem' }),
      ),
  );
}

export async function fetchProjectCommsAttachmentBlob(
  attachmentId: string,
  orgSlug?: string | null,
): Promise<Blob> {
  const response = await apiFetch(
    `/api/projects/comms/attachments/${encodeURIComponent(attachmentId)}`,
    orgSlug === undefined ? {} : { orgSlug },
  );
  return response.blob();
}

export async function fetchProjectWorkOrderAttachmentBlob(
  attachmentId: string,
  orgSlug?: string | null,
): Promise<Blob> {
  const response = await apiFetch(
    `/api/projects/work-orders/attachments/${encodeURIComponent(attachmentId)}`,
    orgSlug === undefined ? {} : { orgSlug },
  );
  return response.blob();
}

const MESSENGER_INLINE_IMAGE_SET: ReadonlySet<string> = new Set(MESSENGER_INLINE_IMAGE_TYPES);

export async function uploadMessengerAttachment(
  channelId: string,
  file: File,
  orgSlug?: string | null,
): Promise<MessengerAttachmentView> {
  const isImage = MESSENGER_INLINE_IMAGE_SET.has(file.type.trim().toLowerCase());
  const maxBytes = isImage ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
  return postAttachmentFile<MessengerAttachmentView>(
    `/api/messenger/channels/${encodeURIComponent(channelId)}/attachments`,
    file,
    maxBytes,
    orgSlug,
    () => new ClientError('messenger.attachments.emptyFile', (t) => t('messenger.attachments.emptyFile')),
    () =>
      new ClientError(
        isImage ? 'messenger.attachments.imageTooLarge' : 'messenger.attachments.fileTooLarge',
        (t) =>
          t(isImage ? 'messenger.attachments.imageTooLarge' : 'messenger.attachments.fileTooLarge', {
            name: file.name || 'dinh-kem',
          }),
      ),
  );
}

export async function fetchMessengerAttachmentBlob(
  channelId: string,
  fileId: string,
  orgSlug?: string | null,
): Promise<Blob> {
  const response = await apiFetch(
    `/api/messenger/channels/${encodeURIComponent(channelId)}/attachments/${encodeURIComponent(fileId)}`,
    orgSlug === undefined ? {} : { orgSlug },
  );
  return response.blob();
}

export async function deleteMessengerDraftAttachment(
  channelId: string,
  fileId: string,
  orgSlug?: string | null,
): Promise<void> {
  await apiFetch(
    `/api/messenger/channels/${encodeURIComponent(channelId)}/attachments/${encodeURIComponent(fileId)}`,
    {
      method: 'DELETE',
      ...(orgSlug === undefined ? {} : { orgSlug }),
    },
  );
}

export async function uploadMailDraftAttachment(
  messageId: string,
  draftVersion: number,
  file: File,
  orgSlug?: string | null,
): Promise<MailDraftAttachResult> {
  return postAttachmentFile<MailDraftAttachResult>(
    `/api/mail/drafts/${encodeURIComponent(messageId)}/attachments?draftVersion=${draftVersion}`,
    file,
    MAIL_ATTACHMENTS_MAX_BYTES,
    orgSlug,
    () => new ClientError('ludyMail.attachmentsUploadEmpty', (t) => t('ludyMail.attachmentsUploadEmpty')),
    () => new ClientError('ludyMail.attachmentsUploadTooLarge', (t) => t('ludyMail.attachmentsUploadTooLarge')),
  );
}
