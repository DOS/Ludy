// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for Projects Client Portals (#5893 Slice 1, #5894 Slice 2, parent #2603, ADR-0062, ADR-0053).
// Every public route enforces publicPageAllowed (token_hash lookup + org_app_on + active creator + billing entitlement) -> uniform 404,
// zero query tokens, zero CAPTCHA (#203), SHA-256 cookie binding, and explicit security headers.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { DEFAULT_MESSAGE_ID_DOMAIN } from '@ludy/kernel';
import {
  PROJECT_PORTAL_TOKEN_PATTERN,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  zProjectPortalDeliverableDownloadInput,
  zProjectPortalFeedbackSubmitInput,
  zProjectPortalFeedbackSubmitResult,
  zProjectPortalOtpRequestInput,
  zProjectPortalOtpVerifyInput,
  zProjectPortalPublicView,
  type ProjectPortalFeedbackSubmitResult,
  type ProjectPortalOtpRequestResult,
  type ProjectPortalOtpVerifyResult,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  readVerified,
  sha256Hex,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';

export const PORTAL_PUBLIC_VIEWS_PER_MINUTE = 60;
export const PORTAL_PUBLIC_OTP_REQUESTS_PER_MINUTE = 5;
export const PORTAL_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE = 3;
export const PORTAL_PUBLIC_OTP_VERIFIES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE = 5;
export const PORTAL_PUBLIC_FEEDBACK_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DELIVERABLE_DOWNLOADS_PER_MINUTE = 30;

export const PORTAL_SESSION_COOKIE_NAME = 'ludy_portal_session';
export const PORTAL_SESSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type PortalRateLimiterFn = (bucket: string) => RateLimitDecision;

const PORTAL_SESSION_INFO = 'ludy.projects.portal-session.v1';
const COOKIE_SHAPE = /^pp1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

interface PortalSessionPayload {
  orgId?: string;
  portalLinkId: string;
  tokenHash: string;
  emailHash: string;
  iat: number;
  exp: number;
}

const zPortalViewInput = z.strictObject({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
});

const zPortalTokenOnly = z.object({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
});

export function derivePortalSessionKey(
  broker: CredentialBroker | undefined,
  authJwtSecret: string | undefined,
): Buffer {
  if (broker && broker.id !== 'none' && broker.derive) {
    return broker.derive(PORTAL_SESSION_INFO);
  }
  const baseSecret =
    authJwtSecret && authJwtSecret.length > 0 ? Buffer.from(authJwtSecret, 'utf8') : randomBytes(32);
  return Buffer.from(hkdfSync('sha256', baseSecret, Buffer.alloc(0), Buffer.from(PORTAL_SESSION_INFO, 'utf8'), 32));
}

export function mintPortalSessionCookie(
  key: Buffer,
  params: {
    orgId?: string;
    portalLinkId: string;
    tokenHash: string;
    emailHash: string;
    linkExpiresAt: string;
    nowMs?: number;
  },
): { value: string; maxAgeSeconds: number } {
  const nowMs = params.nowMs ?? Date.now();
  const linkExpMs = Date.parse(params.linkExpiresAt);
  const maxExpMs = Number.isFinite(linkExpMs)
    ? Math.min(nowMs + PORTAL_SESSION_DEFAULT_TTL_MS, linkExpMs)
    : nowMs + PORTAL_SESSION_DEFAULT_TTL_MS;
  const iat = Math.floor(nowMs / 1000);
  const exp = Math.max(iat + 1, Math.floor(maxExpMs / 1000));
  const payload: PortalSessionPayload = {
    ...(params.orgId ? { orgId: params.orgId } : {}),
    portalLinkId: params.portalLinkId,
    tokenHash: params.tokenHash,
    emailHash: params.emailHash,
    iat,
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signed = `pp1.${body}`;
  const sig = createHmac('sha256', key).update(signed, 'utf8').digest().toString('base64url');
  return {
    value: `${signed}.${sig}`,
    maxAgeSeconds: Math.max(1, exp - iat),
  };
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return null;
}

export function verifyPortalSessionToken(
  rawToken: string | null | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { orgId?: string; portalLinkId: string; emailHash: string } | null {
  const trimmed = rawToken?.trim();
  if (!trimmed || trimmed.length > 700 || !SHA256_RE.test(expectedTokenHash)) return null;
  const match = COOKIE_SHAPE.exec(trimmed);
  if (!match) return null;
  const bodyB64 = match[1] as string;
  const sigB64 = match[2] as string;
  if (Buffer.from(bodyB64, 'base64url').toString('base64url') !== bodyB64) return null;
  if (Buffer.from(sigB64, 'base64url').toString('base64url') !== sigB64) return null;

  const expectedSig = createHmac('sha256', key).update(`pp1.${bodyB64}`, 'utf8').digest();
  const providedSig = Buffer.from(sigB64, 'base64url');
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const payload = parsed as Partial<PortalSessionPayload>;
  const nowSec = Math.floor(nowMs / 1000);
  if (
    (payload.orgId !== undefined && (typeof payload.orgId !== 'string' || payload.orgId.length === 0)) ||
    typeof payload.portalLinkId !== 'string' ||
    typeof payload.tokenHash !== 'string' ||
    typeof payload.emailHash !== 'string' ||
    !SHA256_RE.test(payload.emailHash) ||
    payload.tokenHash !== expectedTokenHash ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }
  return {
    ...(payload.orgId ? { orgId: payload.orgId } : {}),
    portalLinkId: payload.portalLinkId,
    emailHash: payload.emailHash,
  };
}

export function verifyPortalSessionCookie(
  cookieHeader: string | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { orgId?: string; portalLinkId: string; emailHash: string } | null {
  return verifyPortalSessionToken(readCookieValue(cookieHeader, PORTAL_SESSION_COOKIE_NAME), key, expectedTokenHash, nowMs);
}

export function verifyPortalSessionForBody(
  body: unknown,
  sessionHeader: string | undefined,
  cookieHeader: string | undefined,
  key: Buffer,
  nowMs = Date.now(),
): { orgId?: string; portalLinkId: string; emailHash: string } | null {
  const parsed = zPortalTokenOnly.safeParse(body);
  if (!parsed.success) return null;
  const expectedTokenHash = sha256Hex(parsed.data.token);
  if (sessionHeader !== undefined && sessionHeader.trim().length > 0) {
    const fromHeader = verifyPortalSessionToken(sessionHeader, key, expectedTokenHash, nowMs);
    if (fromHeader) return fromHeader;
  }
  return verifyPortalSessionCookie(cookieHeader, key, expectedTokenHash, nowMs);
}

export function formatPortalSessionSetCookie(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  return `${PORTAL_SESSION_COOKIE_NAME}=${value}; Path=/api/projects/portal; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function formatClearPortalSessionCookie(secure: boolean): string {
  return `${PORTAL_SESSION_COOKIE_NAME}=; Path=/api/projects/portal; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export async function portalView(
  runtime: Runtime,
  body: unknown,
  verifiedEmailHash: string | null = null,
): Promise<ProjectPortalPublicView | null> {
  const input = zPortalViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = verifiedEmailHash
      ? await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_open_v2(${tokenHash}, ${verifiedEmailHash})`.execute(db)
      : await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_view_v2(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zProjectPortalPublicView.safeParse(page);
  return parsed.success ? parsed.data : null;
}

export async function portalViewLegacyV1(
  runtime: Runtime,
  body: unknown,
  verifiedEmailHash: string | null = null,
): Promise<ProjectPortalPublicView | null> {
  const input = zPortalViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = verifiedEmailHash
      ? await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_open(${tokenHash}, ${verifiedEmailHash})`.execute(db)
      : await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_view(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zProjectPortalPublicView.safeParse(page);
  return parsed.success ? parsed.data : null;
}

interface SqlErrorPayload {
  orgId?: string;
  status: 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
}

type SqlOtpRequestRow =
  | { orgId: string; issued: boolean; status?: string }
  | SqlErrorPayload
  | null;

export async function portalOtpRequest(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  limitEmail?: PortalRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalOtpRequestResult }
> {
  const input = zProjectPortalOtpRequestInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }
  const tokenHash = sha256Hex(input.data.token);
  const normalizedEmail = input.data.email.trim().toLowerCase();
  const emailHash = sha256Hex(normalizedEmail);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  const emailDecision = limitEmail?.(`${tokenHash}:${emailHash}`);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpRequestRow }>`
      SELECT ludy_projects.portal_otp_request(
        ${tokenHash},
        ${normalizedEmail},
        ${emailHash},
        ${ipHash},
        ${DEFAULT_MESSAGE_ID_DOMAIN}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if ('status' in res && res.status === 'error') {
    return { status: 'validation_error', message: (res as SqlErrorPayload).message ?? 'Dữ liệu yêu cầu OTP không hợp lệ' };
  }
  // Anti-enumeration (ADR-0062 / plan §2.2): DB hourly mail caps (status === 'rate_limited',
  // evaluated only after verifying allowed_emails) intentionally suppress queueing in mail_message
  // while keeping HTTP identical to unlisted/suppressed addresses (200 { sent: true }).
  // Returning 429 post-allowlist would let slow/distributed probes enumerate allowed_emails;
  // pre-allowlist 429 caps run in the HTTP edge limiters (portalOtpReqLimit / portalOtpEmailLimit).
  return { status: 'ok', result: { sent: true } };
}

type SqlOtpVerifyRow =
  | {
      orgId: string;
      portalLinkId?: string;
      verified: boolean;
      emailHash?: string;
      expiresAt?: string;
      reason?: string;
    }
  | null;

export async function portalOtpVerify(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  sessionKey: Buffer,
  limitEmail?: PortalRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'invalid'; reason: 'invalid' }
  | {
      status: 'ok';
      result: ProjectPortalOtpVerifyResult;
      cookie: { value: string; maxAgeSeconds: number };
    }
> {
  const input = zProjectPortalOtpVerifyInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Mã OTP hoặc email không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const normalizedEmail = input.data.email.trim().toLowerCase();
  const emailHash = sha256Hex(normalizedEmail);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  const emailDecision = limitEmail?.(`${tokenHash}:${emailHash}`);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpVerifyRow }>`
      SELECT ludy_projects.portal_otp_verify(
        ${tokenHash},
        ${emailHash},
        ${ipHash},
        ${input.data.code}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.verified === true && res.portalLinkId && res.expiresAt) {
    const cookie = mintPortalSessionCookie(sessionKey, {
      orgId: res.orgId,
      portalLinkId: res.portalLinkId,
      tokenHash,
      emailHash: res.emailHash ?? emailHash,
      linkExpiresAt: res.expiresAt,
    });
    return { status: 'ok', result: { verified: true, sessionToken: cookie.value }, cookie };
  }
  return {
    status: 'invalid',
    reason: 'invalid',
  };
}

type SqlFeedbackSubmitRow =
  | { orgId: string; status: 'ok'; feedback: unknown }
  | SqlErrorPayload
  | null;

export async function portalFeedbackSubmit(
  runtime: Runtime,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; message: string }
  | { status: 'task_not_found'; message: string }
  | { status: 'feedback_limit'; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalFeedbackSubmitResult }
> {
  const input = zProjectPortalFeedbackSubmitInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Nội dung phản hồi không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);
  const submitterEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`submitter:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlFeedbackSubmitRow }>`
      SELECT ludy_projects.portal_feedback_submit(
        ${tokenHash},
        ${input.data.portalTaskId ?? null}::uuid,
        ${input.data.verdict},
        ${input.data.authorName},
        ${input.data.body ?? null},
        ${verified?.emailHash ?? null},
        ${submitterEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không gửi được phản hồi';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PORTAL_FEEDBACK_DISABLED') return { status: 'forbidden', message: msg };
    if (res.code === 'PORTAL_TASK_NOT_FOUND') return { status: 'task_not_found', message: msg };
    if (res.code === 'PORTAL_FEEDBACK_LIMIT') return { status: 'feedback_limit', message: msg };
    return { status: 'validation_error', message: msg };
  }
  const parsed = zProjectPortalFeedbackSubmitResult.parse({ feedback: res.feedback });
  return { status: 'ok', result: parsed };
}

type SqlDeliverableDownloadRow =
  | {
      status: 'ok';
      storageKey: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
    }
  | SqlErrorPayload
  | null;

export async function portalDeliverableDownload(
  runtime: Runtime,
  store: BlobStore,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'validation_error'; message: string }
  | {
      status: 'ok';
      bytes: Uint8Array;
      filename: string;
      contentType: string;
      sizeBytes: number;
    }
> {
  const input = zProjectPortalDeliverableDownloadInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Yêu cầu tải tệp không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDeliverableDownloadRow }>`
      SELECT ludy_projects.portal_deliverable_download(
        ${tokenHash},
        ${input.data.attachmentId}::uuid,
        ${verified?.emailHash ?? null}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể tải tệp bàn giao';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    return { status: 'validation_error', message: msg };
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      store,
      { key: res.storageKey, generation: null, sha256: res.sha256 },
      PROJECT_TASK_ATTACHMENT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      return { status: 'not_found' };
    }
    throw error;
  }

  return {
    status: 'ok',
    bytes,
    filename: res.filename,
    contentType: res.contentType,
    sizeBytes: bytes.byteLength,
  };
}
