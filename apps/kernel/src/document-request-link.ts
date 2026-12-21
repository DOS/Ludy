// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for Finance public document-request upload links (#9725, Wave 4B Step 2-1).
// Every route enforces publicPageAllowed (token_hash lookup + org_app_on + active creator + billing entitlement),
// uniform opaque 404 on invalid/expired/revoked/cancelled/completed/unentitled tokens, magic-byte sniffing,
// 10 MiB size cap, per-IP + per-token-hash rate limits, and writes exclusively via Runtime.execute.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  DOCUMENT_REQUEST_TOKEN_PATTERN,
  zDocumentRequestPublicView,
  type DocumentRequestPublicUploadResult,
  type DocumentRequestPublicView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  fileKey,
  putFile,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';
import { safeFilename, sniffType } from './sniff.ts';

export const DOCUMENT_REQUEST_TOKEN_HEADER = 'x-document-request-token';
export const DOCUMENT_REQUEST_VIEWS_PER_MINUTE = 60;
export const DOCUMENT_REQUEST_TOKEN_VIEWS_PER_MINUTE = 30;
export const DOCUMENT_REQUEST_UPLOADS_PER_MINUTE = 20;
export const DOCUMENT_REQUEST_TOKEN_UPLOADS_PER_MINUTE = 20;
export const DOCUMENT_REQUEST_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_REQUEST_UPLOAD_MAX_CONCURRENT = 4;
export const DOCUMENT_REQUEST_UPLOAD_PER_IP_CONCURRENT = 2;

const XML_FORBIDDEN_PATTERN = /<!(?:doctype|entity)|<(?:[A-Za-z_][A-Za-z0-9_.-]*:)?(?:html|svg|script)(?=[\s/>]|$)/i;
const XML_DECL_PATTERN = /^<\?xml(?:\s|\?>)/i;
const XML_ROOT_ELEMENT_PATTERN = /^<[A-Za-z_][A-Za-z0-9_.:-]*(?:[\s/>]|$)/;

// Strict e-invoice XML pre-check (#9824): sniffType() accepts any leading "<", which would admit HTML/SVG/XXE payloads.
// Require valid UTF-8 without NUL bytes, reject DOCTYPE/ENTITY/HTML/SVG/script (including namespaced variants), and
// require an XML declaration (<?xml) or a valid XML root element before persisting to object storage.
export function isSafeEInvoiceXml(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (text.includes('\u0000')) return false;
  if (XML_FORBIDDEN_PATTERN.test(text)) return false;
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (XML_DECL_PATTERN.test(trimmed)) return true;
  return XML_ROOT_ELEMENT_PATTERN.test(trimmed);
}

const ALLOWED_UPLOAD_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/xml',
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DocumentRequestRateLimiterFn = (tokenHash: string) => RateLimitDecision;

const zViewInput = z.strictObject({
  token: z.string().regex(DOCUMENT_REQUEST_TOKEN_PATTERN),
});

type SqlPreflightRow =
  | { status: 'limit_reached'; orgId: string; uploadCount: number; maxUploads: number }
  | { status: 'invalid_item'; orgId: string }
  | { status: 'ok'; orgId: string; requestId: string; legalEntityId: string; uploadCount: number; maxUploads: number }
  | null;

export async function documentRequestPublicView(
  runtime: Runtime,
  body: unknown,
  limitToken?: DocumentRequestRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; view: DocumentRequestPublicView }
> {
  const input = zViewInput.safeParse(body);
  if (!input.success) return { status: 'not_found' };

  const tokenHash = sha256Hex(input.data.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'finance', kind: 'document_request_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT ludy_finance.document_request_public_view(${tokenHash}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });

  if (page === null) return { status: 'not_found' };
  const parsed = zDocumentRequestPublicView.safeParse(page);
  if (!parsed.success) return { status: 'not_found' };
  return { status: 'ok', view: parsed.data };
}

export interface DocumentRequestUploadInput {
  token: unknown;
  itemId?: unknown;
  filename?: unknown;
  bytes: Uint8Array | null;
  oversize?: boolean;
}

export async function documentRequestPublicUpload(
  runtime: Runtime,
  store: BlobStore,
  input: DocumentRequestUploadInput,
  limitToken?: DocumentRequestRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; result: DocumentRequestPublicUploadResult }
> {
  if (typeof input.token !== 'string' || !DOCUMENT_REQUEST_TOKEN_PATTERN.test(input.token)) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'finance', kind: 'document_request_link' }, input.token))) {
    return { status: 'not_found' };
  }

  let validItemId: string | null = null;
  if (input.itemId !== undefined && input.itemId !== null && input.itemId !== '') {
    if (typeof input.itemId !== 'string' || !UUID_PATTERN.test(input.itemId.trim())) {
      throw new DomainError('DOCUMENT_REQUEST_ITEM_INVALID', 422, 'Dòng sao kê không hợp lệ hoặc đã hoàn tất đối soát');
    }
    validItemId = input.itemId.trim().toLowerCase();
  }

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlPreflightRow }>`
      SELECT ludy_finance.document_request_public_preflight(${tokenHash}, ${validItemId}::uuid) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!preflight) return { status: 'not_found' };
  if (preflight.status === 'limit_reached') {
    throw new DomainError('DOCUMENT_REQUEST_UPLOAD_LIMIT', 422, 'Liên kết gửi chứng từ đã đạt giới hạn số tệp tải lên');
  }
  if (preflight.status === 'invalid_item') {
    throw new DomainError('DOCUMENT_REQUEST_ITEM_INVALID', 422, 'Dòng sao kê không hợp lệ hoặc đã hoàn tất đối soát');
  }

  if (input.oversize) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp chứng từ vượt quá giới hạn 10 MB');
  }
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new DomainError('NO_FILE', 400, 'Chưa có tệp chứng từ được tải lên');
  }
  if (input.bytes.byteLength > DOCUMENT_REQUEST_UPLOAD_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp chứng từ vượt quá giới hạn 10 MB');
  }

  const detected = sniffType(input.bytes);
  if (!detected || !ALLOWED_UPLOAD_TYPES.has(detected)) {
    throw new DomainError('UNSUPPORTED_TYPE', 415, 'Chỉ chấp nhận tệp PDF, JPG, PNG, WebP hoặc hóa đơn XML');
  }
  if (detected === 'application/xml' && !isSafeEInvoiceXml(input.bytes)) {
    throw new DomainError('UNSUPPORTED_TYPE', 415, 'Chỉ chấp nhận tệp PDF, JPG, PNG, WebP hoặc hóa đơn XML');
  }

  const rawFilename = typeof input.filename === 'string' && input.filename.trim() ? input.filename.trim() : 'chung-tu';
  if (rawFilename.includes('\u0000')) {
    throw new DomainError('VALIDATION', 422, 'Tên tệp không hợp lệ');
  }
  const filename = safeFilename(rawFilename, detected);
  const sha256 = sha256Hex(input.bytes);
  const storageKey = fileKey(preflight.orgId, sha256);
  const generation = await putFile(store, storageKey, input.bytes, detected, sha256);

  type SqlRecordUploadRow =
    | { status: 'not_found' }
    | { status: 'limit_reached'; uploadCount: number; maxUploads: number }
    | { status: 'invalid_item' }
    | { status: 'validation_error' }
    | { status: 'ok'; itemId: string | null; uploadCount: number; maxUploads: number }
    | null;

  const recorded = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlRecordUploadRow }>`
      SELECT ludy_finance.document_request_public_record_upload(
        ${tokenHash},
        ${validItemId}::uuid,
        ${filename},
        ${detected},
        ${input.bytes!.byteLength}::integer,
        ${sha256},
        ${storageKey},
        ${generation}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!recorded || recorded.status === 'not_found') {
    return { status: 'not_found' };
  }
  if (recorded.status === 'limit_reached') {
    throw new DomainError('DOCUMENT_REQUEST_UPLOAD_LIMIT', 422, 'Liên kết gửi chứng từ đã đạt giới hạn số tệp tải lên');
  }
  if (recorded.status === 'invalid_item') {
    throw new DomainError('DOCUMENT_REQUEST_ITEM_INVALID', 422, 'Dòng sao kê không hợp lệ hoặc đã hoàn tất đối soát');
  }
  if (recorded.status === 'validation_error') {
    throw new DomainError('VALIDATION', 422, 'Không thể tiếp nhận tệp này, vui lòng thử tệp khác');
  }
  return {
    status: 'ok',
    result: {
      uploaded: true,
      itemId: recorded.itemId,
      uploadCount: recorded.uploadCount,
      maxUploads: recorded.maxUploads,
    },
  };
}
