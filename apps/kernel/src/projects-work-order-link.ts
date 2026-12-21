// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for External Subcontractor / Freelancer Work Orders (#11031, Wave 36A Slice 1).
// Every public route enforces publicPageAllowed (token_hash lookup + org_app_on + active creator + billing entitlement)
// -> uniform opaque 404, zero query tokens, per-IP and per-token-hash rate limits, magic-byte MIME sniffing,
// isolated BlobStore key with rollback on DB failure, and tainted = true persistence.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  PROJECT_WORK_ORDER_ATTACHMENT_DELETES_PER_MINUTE,
  PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES,
  PROJECT_WORK_ORDER_FILENAME_MAX,
  PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES,
  PROJECT_WORK_ORDER_SUBMITS_PER_MINUTE,
  PROJECT_WORK_ORDER_TOKEN_ATTACHMENT_DELETES_PER_MINUTE,
  PROJECT_WORK_ORDER_TOKEN_PATTERN,
  PROJECT_WORK_ORDER_TOKEN_SUBMITS_PER_MINUTE,
  PROJECT_WORK_ORDER_TOKEN_UPLOADS_PER_MINUTE,
  PROJECT_WORK_ORDER_TOKEN_VIEWS_PER_MINUTE,
  PROJECT_WORK_ORDER_UPLOADS_PER_MINUTE,
  PROJECT_WORK_ORDER_VIEWS_PER_MINUTE,
  zProjectWorkOrderPublicAttachmentResult,
  zProjectWorkOrderPublicDeleteAttachmentResult,
  zProjectWorkOrderPublicSubmitRequest,
  zProjectWorkOrderPublicSubmitResult,
  zProjectWorkOrderPublicViewRequest,
  zProjectWorkOrderPublicViewResult,
  type ProjectWorkOrderAttachmentDownloadMetaResult,
  type ProjectWorkOrderPublicAttachmentResult,
  type ProjectWorkOrderPublicDeleteAttachmentResult,
  type ProjectWorkOrderPublicSubmitResult,
  type ProjectWorkOrderPublicViewResult,
} from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  DomainError,
  projectTaskAttachmentKey,
  readVerified,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import { formatAttachmentContentDisposition, sanitizeAttachmentFilename } from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { PROJECT_ATTACHMENT_CSP } from './project-attachments.ts';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';
import { sniffType } from './sniff.ts';

export const WORK_ORDER_PUBLIC_VIEWS_PER_MINUTE = PROJECT_WORK_ORDER_VIEWS_PER_MINUTE;
export const WORK_ORDER_PUBLIC_TOKEN_VIEWS_PER_MINUTE = PROJECT_WORK_ORDER_TOKEN_VIEWS_PER_MINUTE;
export const WORK_ORDER_PUBLIC_SUBMITS_PER_MINUTE = PROJECT_WORK_ORDER_SUBMITS_PER_MINUTE;
export const WORK_ORDER_PUBLIC_TOKEN_SUBMITS_PER_MINUTE = PROJECT_WORK_ORDER_TOKEN_SUBMITS_PER_MINUTE;
export const WORK_ORDER_PUBLIC_UPLOADS_PER_MINUTE = PROJECT_WORK_ORDER_UPLOADS_PER_MINUTE;
export const WORK_ORDER_PUBLIC_TOKEN_UPLOADS_PER_MINUTE = PROJECT_WORK_ORDER_TOKEN_UPLOADS_PER_MINUTE;
export const WORK_ORDER_PUBLIC_ATTACHMENT_DELETES_PER_MINUTE =
  PROJECT_WORK_ORDER_ATTACHMENT_DELETES_PER_MINUTE;
export const WORK_ORDER_PUBLIC_TOKEN_ATTACHMENT_DELETES_PER_MINUTE =
  PROJECT_WORK_ORDER_TOKEN_ATTACHMENT_DELETES_PER_MINUTE;
export const WORK_ORDER_PUBLIC_UPLOAD_MAX_CONCURRENT = 4;
export const WORK_ORDER_PUBLIC_UPLOAD_PER_IP_CONCURRENT = 2;

export type WorkOrderRateLimiterFn = (tokenHash: string) => RateLimitDecision;

const ALLOWED_ATTACHMENT_MIMES = new Set<string>(PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function throwWorkOrderSqlError(
  code: string | undefined,
  httpStatus: number | undefined,
  fallbackMessage: string,
): never {
  switch (code) {
    case 'WORK_ORDER_NOT_SUBMITTABLE':
      throw new DomainError('WORK_ORDER_NOT_SUBMITTABLE', 409, fallbackMessage);
    case 'WORK_ORDER_ATTACHMENT_LIMIT':
      throw new DomainError('WORK_ORDER_ATTACHMENT_LIMIT', 422, fallbackMessage);
    case 'WORK_ORDER_ATTACHMENT_INVALID':
      throw new DomainError('WORK_ORDER_ATTACHMENT_INVALID', 422, fallbackMessage);
    case 'WORK_ORDER_MAX_ROUNDS':
      throw new DomainError('WORK_ORDER_MAX_ROUNDS', 422, fallbackMessage);
    default:
      throw new DomainError('VALIDATION', httpStatus === 409 ? 409 : 422, fallbackMessage);
  }
}

function resolvePublicToken(headerToken: string | undefined, bodyToken: string | undefined): string | null {
  const h = headerToken?.trim() ?? '';
  const b = bodyToken?.trim() ?? '';
  if (h.length > 0 && b.length > 0 && h !== b) return null;
  const token = h.length > 0 ? h : b;
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) return null;
  return token;
}

type SqlPreflightRow =
  | {
      status: 'ok';
      orgId: string;
      projectId: string;
      workOrderId: string;
      pendingAttachmentCount: number;
      maxFilesPerSubmission: number;
    }
  | {
      status: 'error';
      code?: string;
      httpStatus?: number;
      message?: string;
    }
  | null;

type SqlRecordAttachmentRow =
  | {
      status: 'ok';
      orgId: string;
      projectId: string;
      workOrderId: string;
      attachment: {
        id: string;
        workOrderId: string;
        submissionId: string | null;
        filename: string;
        contentType: string;
        sizeBytes: number;
        createdAt: string;
      };
    }
  | {
      status: 'error';
      code?: string;
      httpStatus?: number;
      message?: string;
    }
  | null;

type SqlDeleteAttachmentRow =
  | {
      status: 'ok';
      orgId: string;
      projectId: string;
      workOrderId: string;
      attachmentId: string;
      storageKey: string;
    }
  | {
      status: 'error';
      code?: string;
      httpStatus?: number;
      message?: string;
    }
  | null;

type SqlSubmitRow =
  | {
      status: 'ok';
      orgId: string;
      projectId: string;
      workOrderId: string;
      workOrderStatus: 'submitted';
      submission: unknown;
      linkedAttachmentIds: string[];
    }
  | {
      status: 'error';
      code?: string;
      httpStatus?: number;
      message?: string;
    }
  | null;

export async function workOrderPublicView(
  runtime: Runtime,
  body: unknown,
  headerToken?: string | undefined,
  limitToken?: WorkOrderRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; view: ProjectWorkOrderPublicViewResult }
> {
  let bodyToken: string | undefined;
  if (body !== null && body !== undefined) {
    const parsedBody = zProjectWorkOrderPublicViewRequest.safeParse(body);
    if (!parsedBody.success) return { status: 'not_found' };
    bodyToken = parsedBody.data.token;
  }
  const token = resolvePublicToken(headerToken, bodyToken);
  if (!token) return { status: 'not_found' };

  const tokenHash = sha256Hex(token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_work_order' }, token))) {
    return { status: 'not_found' };
  }

  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT ludy_projects.work_order_public_view(${tokenHash}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return { status: 'not_found' };

  const parsed = zProjectWorkOrderPublicViewResult.safeParse(page);
  if (!parsed.success) return { status: 'not_found' };
  return { status: 'ok', view: parsed.data };
}

export interface WorkOrderPublicAttachmentUploadInput {
  token: string;
  filename: unknown;
  bytes: Uint8Array | null;
  oversize: boolean;
  tooManyFiles: boolean;
}

export async function workOrderPublicAttachmentUpload(
  runtime: Runtime,
  store: BlobStore,
  input: WorkOrderPublicAttachmentUploadInput,
  ip: string | null,
  limitToken?: WorkOrderRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; code: string; message: string }
  | { status: 'ok'; result: ProjectWorkOrderPublicAttachmentResult }
> {
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(input.token)) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_work_order' }, input.token))) {
    return { status: 'not_found' };
  }

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlPreflightRow }>`
      SELECT ludy_projects.work_order_public_preflight_attachment(${tokenHash}) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!preflight) return { status: 'not_found' };
  if (preflight.status === 'error') {
    throwWorkOrderSqlError(
      preflight.code,
      preflight.httpStatus,
      preflight.message ?? 'Không thể tải tệp đính kèm lên',
    );
  }

  if (input.tooManyFiles) {
    throw new DomainError('TOO_MANY_FILES', 413, 'Mỗi lượt chỉ tải lên 1 tệp đính kèm');
  }
  if (input.oversize) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp đính kèm vượt quá giới hạn 10 MB');
  }
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new DomainError('NO_FILE', 400, 'Chưa có tệp đính kèm được tải lên');
  }
  if (input.bytes.byteLength > PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp đính kèm vượt quá giới hạn 10 MB');
  }

  const detected = sniffType(input.bytes);
  if (!detected || !ALLOWED_ATTACHMENT_MIMES.has(detected)) {
    throw new DomainError(
      'UNSUPPORTED_TYPE',
      415,
      'Chỉ chấp nhận tệp PDF, JPG, PNG, WebP hoặc ZIP hợp lệ',
    );
  }

  const rawName = typeof input.filename === 'string' ? input.filename : '';
  if (rawName.includes('\u0000')) {
    return { status: 'validation_error', code: 'VALIDATION', message: 'Tên tệp không hợp lệ' };
  }
  const filename = sanitizeAttachmentFilename(rawName, detected, PROJECT_WORK_ORDER_FILENAME_MAX);
  const sha256 = sha256Hex(input.bytes);
  const attachmentId = randomUUID();
  const storageKey = projectTaskAttachmentKey(preflight.orgId, attachmentId);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  await store.put(storageKey, input.bytes, detected);
  let recorded: SqlRecordAttachmentRow = null;
  try {
    recorded = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ result: SqlRecordAttachmentRow }>`
        SELECT ludy_projects.work_order_public_record_attachment(
          ${tokenHash},
          ${attachmentId}::uuid,
          ${filename},
          ${detected},
          ${input.bytes!.byteLength}::integer,
          ${sha256},
          ${storageKey},
          ${ipHash}
        ) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    });
  } catch (error) {
    await store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[projects-work-order-link] failed to roll back uploaded blob after DB error',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  if (!recorded || recorded.status !== 'ok') {
    await store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[projects-work-order-link] failed to roll back rejected work-order attachment blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    if (!recorded) return { status: 'not_found' };
    throwWorkOrderSqlError(
      recorded.code,
      recorded.httpStatus,
      recorded.message ?? 'Không thể lưu tệp đính kèm',
    );
  }

  const parsed = zProjectWorkOrderPublicAttachmentResult.safeParse({
    attachment: recorded.attachment,
  });
  if (!parsed.success) {
    console.error('work_order_public_attachment: unexpected SQL payload shape', parsed.error.issues[0]?.path);
    throw new DomainError('INTERNAL', 500, 'Lỗi xử lý dữ liệu tệp đính kèm');
  }
  return { status: 'ok', result: parsed.data };
}

export interface WorkOrderPublicAttachmentDeleteInput {
  token: string;
  attachmentId: string;
}

export async function workOrderPublicAttachmentDelete(
  runtime: Runtime,
  store: BlobStore,
  input: WorkOrderPublicAttachmentDeleteInput,
  limitToken?: WorkOrderRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'attachment_not_found'; code: string; message: string }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'ok'; result: ProjectWorkOrderPublicDeleteAttachmentResult }
> {
  const token = input.token.trim();
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_work_order' }, token))) {
    return { status: 'not_found' };
  }

  const attachmentId = input.attachmentId.trim();
  if (!UUID_RE.test(attachmentId)) {
    return {
      status: 'attachment_not_found',
      code: 'PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND',
      message: 'Không tìm thấy tệp đính kèm này',
    };
  }

  const deleted = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDeleteAttachmentRow }>`
      SELECT ludy_projects.work_order_public_delete_attachment(
        ${tokenHash},
        ${attachmentId.toLowerCase()}::uuid
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!deleted) return { status: 'not_found' };
  if (deleted.status === 'error') {
    if (deleted.httpStatus === 404) {
      return {
        status: 'attachment_not_found',
        code: deleted.code ?? 'PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND',
        message: deleted.message ?? 'Không tìm thấy tệp đính kèm này',
      };
    }
    return {
      status: 'conflict',
      code: deleted.code ?? 'WORK_ORDER_ATTACHMENT_INVALID',
      message: deleted.message ?? 'Không thể xóa tệp đính kèm này',
    };
  }

  await store.delete(deleted.storageKey).catch((cleanupErr: unknown) => {
    if (cleanupErr instanceof BlobNotFoundError) return;
    console.error(
      '[projects-work-order-link] failed to delete removed work-order attachment blob; async cleanup queued',
      cleanupErr instanceof Error ? cleanupErr.name : 'error',
    );
  });

  const parsed = zProjectWorkOrderPublicDeleteAttachmentResult.safeParse({
    ok: true,
    id: deleted.attachmentId,
  });
  if (!parsed.success) {
    console.error('work_order_public_delete_attachment: unexpected SQL payload shape', parsed.error.issues[0]?.path);
    throw new DomainError('INTERNAL', 500, 'Lỗi xử lý dữ liệu xóa tệp đính kèm');
  }
  return { status: 'ok', result: parsed.data };
}

export async function workOrderPublicSubmit(
  runtime: Runtime,
  body: unknown,
  headerToken: string | undefined,
  ip: string | null,
  limitToken?: WorkOrderRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; code: string; message: string }
  | { status: 'ok'; result: ProjectWorkOrderPublicSubmitResult }
> {
  const rawBodyToken =
    body && typeof body === 'object' && typeof (body as { token?: unknown }).token === 'string'
      ? (body as { token: string }).token
      : undefined;
  const token = resolvePublicToken(headerToken, rawBodyToken);
  if (!token) return { status: 'not_found' };

  const tokenHash = sha256Hex(token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_work_order' }, token))) {
    return { status: 'not_found' };
  }

  const parsedInput = zProjectWorkOrderPublicSubmitRequest.safeParse(body);
  if (!parsedInput.success) {
    return {
      status: 'validation_error',
      code: 'VALIDATION',
      message: parsedInput.error.issues[0]?.message ?? 'Nội dung nộp bàn giao không hợp lệ',
    };
  }

  const input = parsedInput.data;
  const ipHash = sha256Hex(ip?.trim() || 'unknown');
  const linksJson = JSON.stringify(input.deliverableLinks);
  const bankInfoJson = input.bankInfo ? JSON.stringify(input.bankInfo) : null;
  const attachmentIds = input.attachmentIds.map((id) => id.toLowerCase());
  const attachmentIdsArrayLiteral = `{${attachmentIds.join(',')}}`;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlSubmitRow }>`
      SELECT ludy_projects.work_order_public_submit(
        ${tokenHash},
        ${input.claimedAmount}::numeric,
        ${input.deliveryNote ?? null},
        ${linksJson}::jsonb,
        ${bankInfoJson}::jsonb,
        ${input.invoiceRef ?? null},
        ${input.submitterName ?? null},
        ${attachmentIdsArrayLiteral}::uuid[],
        ${ipHash}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    throwWorkOrderSqlError(res.code, res.httpStatus, res.message ?? 'Không thể gửi bàn giao');
  }

  const parsedResult = zProjectWorkOrderPublicSubmitResult.safeParse(res);
  if (!parsedResult.success) {
    console.error('work_order_public_submit: unexpected SQL payload shape', parsedResult.error.issues[0]?.path);
    throw new DomainError('INTERNAL', 500, 'Lỗi xử lý dữ liệu bàn giao');
  }
  return { status: 'ok', result: parsedResult.data };
}

export async function handleProjectWorkOrderAttachmentDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  attachmentId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!UUID_RE.test(deps.attachmentId)) {
    throw new DomainError('PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }

  const meta = await deps.runtime.query<ProjectWorkOrderAttachmentDownloadMetaResult>(
    'projects.work_order.attachment.download_meta',
    { attachmentId: deps.attachmentId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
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
