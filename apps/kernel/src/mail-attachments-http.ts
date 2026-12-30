// SPDX-License-Identifier: AGPL-3.0-only
// HTTP edge of POST /api/mail/drafts/:messageId/attachments (#14033, Refs #13355): one file of up to 25 MB for an email
// draft. The bytes go to mail/<org_id>/<sha256> and never to ludy_kernel.file. The draft is checked before the body is
// read, so a refused file is neither buffered nor stored. That key is shared by every email of the org with the same
// file, so a failure after the write must not delete it.
import {
  zMailDraftAttachCheckInput,
  zMailDraftAttachInput,
  type MailDraftAttachCheckResult,
  type MailDraftAttachResult,
} from '@ludy/kernel-contract';
import { hasControlChar } from '@ludy/mod-mail';
import { DomainError, mailKey, sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { readAttachmentUploadRequest } from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';

// What a multipart body may add around the file; the same allowance as readAttachmentUploadRequest.
const MULTIPART_OVERHEAD_BYTES = 128 * 1024;

const tooLarge = () => new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 413, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');

export async function handleMailAttachmentUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  messageId: string;
  draftVersion: string | undefined;
  req: Request;
  admitUploadBytes: (user: AuthUser, orgId: string, sizeBytes: number) => Promise<unknown>;
}): Promise<MailDraftAttachResult> {
  const { runtime, store, user, orgId, req } = deps;
  const parsed = zMailDraftAttachCheckInput.safeParse({
    messageId: deps.messageId,
    ...(deps.draftVersion === undefined ? {} : { expectedDraftVersion: Number(deps.draftVersion) }),
  });
  if (!parsed.success) throw new DomainError('VALIDATION', 422, 'Yêu cầu đính kèm tệp không hợp lệ');
  const { messageId, expectedDraftVersion } = parsed.data;
  const actor = actorOf(user);

  const { mailboxId, remainingBytes } = await runtime.query<MailDraftAttachCheckResult>(
    'mail.draft.attach_check',
    parsed.data,
    { actor, orgId },
  );
  // Like bodyLimit, a length counts only without Transfer-Encoding. The reader below caps the body either way.
  const declared = req.headers.get('transfer-encoding') === null ? Number(req.headers.get('content-length') ?? Number.NaN) : Number.NaN;
  if (declared > remainingBytes + MULTIPART_OVERHEAD_BYTES) throw tooLarge();

  const { bytes, rawName, declaredType } = await readAttachmentUploadRequest(req, remainingBytes).catch((error: unknown) => {
    throw error instanceof DomainError && error.code === 'TOO_LARGE' ? tooLarge() : error;
  });

  const sha256 = sha256Hex(bytes);
  const storageKey = mailKey(orgId, sha256);
  // The rules of mail.draft.attach for the name and type, asked before the bytes count and are stored.
  const file = zMailDraftAttachInput.safeParse({
    mailboxId,
    messageId,
    filename: rawName,
    contentType: declaredType?.trim() || 'application/octet-stream',
    sizeBytes: bytes.byteLength,
    sha256,
    storageKey,
    ...(expectedDraftVersion === undefined ? {} : { expectedDraftVersion }),
  });
  if (!file.success || hasControlChar(file.data.filename) || hasControlChar(file.data.contentType)) {
    throw new DomainError('VALIDATION', 422, 'Tên hoặc định dạng tệp đính kèm không hợp lệ');
  }
  await deps.admitUploadBytes(user, orgId, bytes.byteLength);
  await store.put(storageKey, bytes, file.data.contentType);
  return runtime.execute<MailDraftAttachResult>('mail.draft.attach', file.data, { actor, orgId });
}
