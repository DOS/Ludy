// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for HR Stage 7F opt-in public careers portal (#5383, ADR-0053, #203).
// - Zero CAPTCHA (#203).
// - Enforces org_app_on + billing entitlement + at least one open & public_enabled job opening -> identical opaque 404.
// - Mandatory Vietnam PDPL (91/2025/QH15) consent checkbox & timestamp (`pdplConsent: true`).
// - Strict body caps, per-IP and per-opening rate limits, and magic-byte verified PDF/DOCX CV upload (<= 10 MB,
//   stored directly as opaque bytes in BlobStore and never parsed inside the API process).
import { sql } from 'kysely';
import {
  HR_CAREERS_SLUG_PATTERN,
  HR_PDPL_CONSENT_VERSION,
  zHrPublicCareersApplyBody,
  zHrPublicCareersView,
  type HrCvMimeType,
  type HrPublicCareersApplyResult,
  type HrPublicCareersView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  entitledTo,
  fileKey,
  putFile,
  sha256Hex,
  type BlobStore,
  type ErrorStatus,
  type Runtime,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import type { RateLimitDecision } from './rate-limit.ts';
import type { SignBilling } from './sign-link.ts';

export const CAREERS_PUBLIC_VIEWS_PER_MINUTE = 60;
export const CAREERS_PUBLIC_APPLIES_PER_MINUTE = 10;
export const CAREERS_OPENING_APPLIES_PER_MINUTE = 20;
export const CAREERS_CV_MAX_BYTES = 10 * 1024 * 1024;
export const CAREERS_JSON_MAX_BYTES = 16 * 1024;

export type CareersRateLimiterFn = (bucket: string) => RateLimitDecision;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOCX_MIME: HrCvMimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME: HrCvMimeType = 'application/pdf';
const DOCX_MARKER = Buffer.from('word/document.xml', 'ascii');

interface SqlCareersListRow {
  orgId: string;
  orgSlug: string;
  orgName: string;
  openings: unknown;
}

type SqlApplyRow =
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'error'; code?: string; httpStatus?: number; message?: string }
  | { status: 'ok'; orgId: string; candidateId: string; submittedAt: string };

export interface CareersCvUploadInput {
  filename: string;
  declaredMimeType?: string | null | undefined;
  bytes: Uint8Array;
}

export interface CareersApplyRawInput {
  body: unknown;
  cv?: CareersCvUploadInput | null | undefined;
  oversizeCv?: boolean | undefined;
  invalidEncoding?: boolean | undefined;
  unsupportedMediaType?: boolean | undefined;
}

const stripNulAndEmDash = (value: string): string =>
  value.replaceAll('\0', '').replace(/[\u2013\u2014]/gu, '-').trim();

function safeCvFilename(raw: string): string {
  const base = raw
    .replace(/\\/g, '/')
    .split('/')
    .pop() ?? 'cv';
  const cleaned = stripNulAndEmDash(base)
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .slice(0, 200)
    .trim();
  return cleaned || 'cv.pdf';
}

/** Verifies PDF (`%PDF-`) or OOXML `.docx` (`PK\x03\x04` containing `word/document.xml`) magic bytes without parsing. */
export function sniffCareersCvMimeType(
  bytes: Uint8Array,
  declaredMimeType?: string | null,
  filename?: string | null,
): HrCvMimeType | null {
  if (bytes.byteLength < 8 || bytes.byteLength > CAREERS_CV_MAX_BYTES) return null;
  // PDF magic header: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    const decl = (declaredMimeType ?? '').trim().toLowerCase();
    if (decl && decl !== PDF_MIME && decl !== 'application/octet-stream') return null;
    return PDF_MIME;
  }

  // OOXML ZIP magic header: PK\x03\x04 + word/document.xml entry name in archive directory/headers
  if (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    const decl = (declaredMimeType ?? '').trim().toLowerCase();
    const extOk = !filename || /\.docx$/i.test(filename.trim());
    if (decl && decl !== DOCX_MIME && decl !== 'application/octet-stream' && decl !== 'application/zip') {
      return null;
    }
    if (!extOk && decl !== DOCX_MIME) return null;
    if (Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(DOCX_MARKER) === -1) {
      return null;
    }
    return DOCX_MIME;
  }

  return null;
}

async function isHrAllowedForOrg(runtime: Runtime, billing: SignBilling, orgId: string): Promise<boolean> {
  const [entitlements, appEnabled] = await Promise.all([
    billing.entitlements(orgId),
    runtime.appOn(orgId, 'hr', { fresh: true }),
  ]);
  return appEnabled && entitledTo(entitlements, 'hr');
}

function toErrorStatus(status: number | undefined): ErrorStatus {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 503
  ) {
    return status;
  }
  return 422;
}

export async function runPublicCareersView(
  runtime: Runtime,
  billing: SignBilling,
  rawOrgSlug: string,
): Promise<{ status: 'not_found' } | { status: 'ok'; view: HrPublicCareersView }> {
  const slug = rawOrgSlug.trim().toLowerCase();
  if (!slug || slug.length > 63 || !HR_CAREERS_SLUG_PATTERN.test(slug)) {
    return { status: 'not_found' };
  }

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: SqlCareersListRow | null }>`
      SELECT ludy_hr.public_careers_list_openings(${slug}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });

  if (!row || !row.orgId) {
    return { status: 'not_found' };
  }
  if (!(await isHrAllowedForOrg(runtime, billing, row.orgId))) {
    return { status: 'not_found' };
  }

  const parsed = zHrPublicCareersView.safeParse({
    orgSlug: row.orgSlug,
    orgName: row.orgName,
    openings: row.openings,
  });
  if (!parsed.success || parsed.data.openings.length === 0) {
    return { status: 'not_found' };
  }

  return { status: 'ok', view: parsed.data };
}

export async function runPublicCareersApply(
  runtime: Runtime,
  store: BlobStore,
  billing: SignBilling,
  rawOrgSlug: string,
  rawOpeningId: string,
  rawInput: CareersApplyRawInput,
  limitOpening?: CareersRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; result: HrPublicCareersApplyResult }
> {
  const slug = rawOrgSlug.trim().toLowerCase();
  const openingId = rawOpeningId.trim().toLowerCase();
  if (!slug || slug.length > 63 || !HR_CAREERS_SLUG_PATTERN.test(slug) || !UUID_PATTERN.test(openingId)) {
    return { status: 'not_found' };
  }

  const openingDecision = limitOpening?.(`${slug}:${openingId}`);
  if (openingDecision && !openingDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: openingDecision.retryAfterSeconds };
  }

  // Gate org_app_on + billing entitlement + published open job opening BEFORE touching body details or BlobStore.
  const orgId = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ org_id: string | null }>`
      SELECT ludy_hr.public_careers_resolve_opening(${slug}, ${openingId}::uuid) AS org_id
    `.execute(db);
    return rows[0]?.org_id ?? null;
  });
  if (!orgId || !(await isHrAllowedForOrg(runtime, billing, orgId))) {
    return { status: 'not_found' };
  }

  if (rawInput.oversizeCv) {
    throw new DomainError('HR_CV_TOO_LARGE', 413, 'Tệp CV vượt quá giới hạn 10 MB');
  }
  if (rawInput.unsupportedMediaType) {
    throw new DomainError(
      'UNSUPPORTED_MEDIA_TYPE',
      415,
      'Định dạng yêu cầu không được hỗ trợ; hãy gửi JSON hoặc multipart/form-data',
    );
  }
  if (rawInput.invalidEncoding || !rawInput.body || typeof rawInput.body !== 'object') {
    throw new DomainError('VALIDATION', 422, 'Dữ liệu hồ sơ ứng tuyển không hợp lệ');
  }

  const rawRecord = rawInput.body as Record<string, unknown>;
  if (rawRecord.pdplConsent !== true) {
    throw new DomainError(
      'HR_PDPL_CONSENT_REQUIRED',
      422,
      'Vui lòng xác nhận đồng ý xử lý dữ liệu cá nhân theo Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15 trước khi nộp hồ sơ',
    );
  }

  const parsed = zHrPublicCareersApplyBody.safeParse(rawInput.body);
  if (!parsed.success) {
    throw new DomainError(
      'VALIDATION',
      422,
      parsed.error.issues[0]?.message ?? 'Thông tin ứng tuyển chưa hợp lệ, vui lòng kiểm tra lại',
    );
  }

  const data = parsed.data;
  if (
    data.displayName.includes('\u0000') ||
    data.email.includes('\u0000') ||
    (data.phone && data.phone.includes('\u0000')) ||
    (data.notes && data.notes.includes('\u0000'))
  ) {
    throw new DomainError('VALIDATION', 422, 'Thông tin ứng tuyển chứa ký tự không hợp lệ');
  }

  let expectedWageNumeric: string | null = null;
  if (data.expectedWage !== undefined && data.expectedWage !== null) {
    const dec = money(data.expectedWage);
    if (!dec.isFinite() || dec.isNegative()) {
      throw new DomainError('HR_EXPECTED_WAGE_INVALID', 422, 'Mức lương kỳ vọng không hợp lệ');
    }
    expectedWageNumeric = dec.toFixed(2);
  }

  let cvMeta: {
    filename: string;
    mimeType: HrCvMimeType;
    sizeBytes: number;
    sha256: string;
    storageKey: string;
    storageGeneration: string;
    alreadyReferenced: boolean;
  } | null = null;

  if (rawInput.cv) {
    if (rawInput.cv.bytes.byteLength === 0) {
      throw new DomainError('HR_CV_EMPTY', 422, 'Tệp CV đính kèm đang trống');
    }
    if (rawInput.cv.bytes.byteLength > CAREERS_CV_MAX_BYTES) {
      throw new DomainError('HR_CV_TOO_LARGE', 413, 'Tệp CV vượt quá giới hạn 10 MB');
    }
    const cleanName = safeCvFilename(rawInput.cv.filename);
    const detectedMime = sniffCareersCvMimeType(rawInput.cv.bytes, rawInput.cv.declaredMimeType, cleanName);
    if (!detectedMime) {
      throw new DomainError('HR_CV_UNSUPPORTED_TYPE', 415, 'Chỉ chấp nhận tệp CV định dạng PDF hoặc DOCX hợp lệ');
    }
    const sha256 = sha256Hex(rawInput.cv.bytes);
    const storageKey = fileKey(orgId, sha256);
    const alreadyReferenced = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ ref: boolean }>`
        SELECT ludy_hr.public_careers_cv_referenced(${orgId}::uuid, ${storageKey}) AS ref
      `.execute(db);
      return Boolean(rows[0]?.ref);
    });
    const generation = await putFile(store, storageKey, rawInput.cv.bytes, detectedMime, sha256);
    cvMeta = {
      filename: cleanName,
      mimeType: detectedMime,
      sizeBytes: rawInput.cv.bytes.byteLength,
      sha256,
      storageKey,
      storageGeneration: generation,
      alreadyReferenced,
    };
  }

  const cleanupNewCvIfOrphaned = async () => {
    if (!cvMeta || cvMeta.alreadyReferenced) return;
    const target = cvMeta;
    const stillRef = await runtime
      .orgless(async (db) => {
        const { rows } = await sql<{ ref: boolean }>`
          SELECT ludy_hr.public_careers_cv_referenced(${orgId}::uuid, ${target.storageKey}) AS ref
        `.execute(db);
        return Boolean(rows[0]?.ref);
      })
      .catch(() => true);
    if (!stillRef) {
      await store.delete(target.storageKey).catch(() => {});
    }
  };

  const normalizedSkills = [
    ...new Set(data.matchedSkills.map((s) => stripNulAndEmDash(s)).filter((s) => s.length > 0)),
  ];
  const consentedAt = new Date();

  let res: SqlApplyRow | null = null;
  try {
    res = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ out: SqlApplyRow | null }>`
        SELECT ludy_hr.public_careers_submit_application(
          ${slug},
          ${openingId}::uuid,
          ${stripNulAndEmDash(data.displayName)},
          ${data.email.trim().toLowerCase()},
          ${data.phone ? stripNulAndEmDash(data.phone) : null},
          ${data.yearsExperience ?? null}::int,
          ${normalizedSkills}::text[],
          ${expectedWageNumeric}::numeric,
          ${data.notes ? stripNulAndEmDash(data.notes) : null},
          ${data.referredByEmployeeId ?? null}::uuid,
          ${consentedAt},
          ${HR_PDPL_CONSENT_VERSION},
          ${cvMeta?.filename ?? null},
          ${cvMeta?.mimeType ?? null},
          ${cvMeta?.sizeBytes ?? null}::int,
          ${cvMeta?.sha256 ?? null},
          ${cvMeta?.storageKey ?? null},
          ${cvMeta?.storageGeneration ?? null}
        ) AS out
      `.execute(db);
      return rows[0]?.out ?? null;
    });
  } catch (error) {
    await cleanupNewCvIfOrphaned();
    throw error;
  }

  if (!res || res.status === 'not_found') {
    await cleanupNewCvIfOrphaned();
    return { status: 'not_found' };
  }
  if (res.status === 'rate_limited') {
    await cleanupNewCvIfOrphaned();
    return { status: 'rate_limited', retryAfterSeconds: res.retryAfterSeconds };
  }
  if (res.status === 'error') {
    await cleanupNewCvIfOrphaned();
    throw new DomainError(
      res.code ?? 'VALIDATION',
      toErrorStatus(res.httpStatus),
      res.message ?? 'Không thể ghi nhận hồ sơ ứng tuyển',
    );
  }

  return {
    status: 'ok',
    result: {
      candidateId: res.candidateId,
      submittedAt: res.submittedAt,
    },
  };
}
