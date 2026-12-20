// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for Public Read-Only Share-to-Web Note Links (Wave 17A Slice 2, Refs #8344, Refs #8337, ADR-0053, ADR-0062).
// Every public route enforces publicPageAllowed (token_hash lookup + org_app_on + active org note + active creator + billing entitlement) -> uniform 404,
// zero query tokens, zero CAPTCHA (#203), SHA-256 cookie binding, and explicit security headers.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { DEFAULT_MESSAGE_ID_DOMAIN } from '@ludy/kernel';
import {
  NOTEBOOK_SHARE_TOKEN_PATTERN,
  NOTE_SHARE_TOKEN_PATTERN,
  zNotebookShareOtpRequestInput,
  zNotebookShareOtpVerifyInput,
  zNotebookSharePublicView,
  zNoteShareOtpRequestInput,
  zNoteShareOtpVerifyInput,
  zNoteSharePublicView,
  type NotebookShareOtpRequestResult,
  type NotebookShareOtpVerifyResult,
  type NotebookSharePublicView,
  type NoteShareOtpRequestResult,
  type NoteShareOtpVerifyResult,
  type NoteSharePublicView,
} from '@ludy/kernel-contract';
import { sha256Hex, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';

export const NOTE_SHARE_PUBLIC_VIEWS_PER_MINUTE = 60;
export const NOTE_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE = 5;
export const NOTE_SHARE_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE = 3;
export const NOTE_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE = 10;
export const NOTE_SHARE_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE = 5;

export const NOTE_SHARE_SESSION_COOKIE_NAME = 'ludy_note_share_session';
export const NOTE_SHARE_SESSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type NoteShareRateLimiterFn = (bucket: string) => RateLimitDecision;

const NOTE_SHARE_SESSION_INFO = 'ludy.notes.share-session.v1';
const COOKIE_SHAPE = /^ns1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

interface NoteShareSessionPayload {
  tokenHash: string;
  emailHash: string;
  iat: number;
  exp: number;
}

const zNoteShareViewInput = z.strictObject({
  token: z.string().regex(NOTE_SHARE_TOKEN_PATTERN),
});

const zNoteShareTokenOnly = z.object({
  token: z.string().regex(NOTE_SHARE_TOKEN_PATTERN),
});

export function deriveNoteShareSessionKey(
  broker: CredentialBroker | undefined,
  authJwtSecret: string | undefined,
): Buffer {
  if (broker && broker.id !== 'none' && broker.derive) {
    return broker.derive(NOTE_SHARE_SESSION_INFO);
  }
  const baseSecret =
    authJwtSecret && authJwtSecret.length > 0 ? Buffer.from(authJwtSecret, 'utf8') : randomBytes(32);
  return Buffer.from(hkdfSync('sha256', baseSecret, Buffer.alloc(0), Buffer.from(NOTE_SHARE_SESSION_INFO, 'utf8'), 32));
}

export function mintNoteShareSessionCookie(
  key: Buffer,
  params: {
    tokenHash: string;
    emailHash: string;
    linkExpiresAt?: string | null;
    nowMs?: number;
  },
): { value: string; maxAgeSeconds: number } {
  const nowMs = params.nowMs ?? Date.now();
  const linkExpMs = params.linkExpiresAt ? Date.parse(params.linkExpiresAt) : Number.NaN;
  const maxExpMs = Number.isFinite(linkExpMs)
    ? Math.min(nowMs + NOTE_SHARE_SESSION_DEFAULT_TTL_MS, linkExpMs)
    : nowMs + NOTE_SHARE_SESSION_DEFAULT_TTL_MS;
  const iat = Math.floor(nowMs / 1000);
  const exp = Math.max(iat + 1, Math.floor(maxExpMs / 1000));
  const payload: NoteShareSessionPayload = {
    tokenHash: params.tokenHash,
    emailHash: params.emailHash,
    iat,
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signed = `ns1.${body}`;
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

export function verifyNoteShareSessionToken(
  rawToken: string | null | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { emailHash: string } | null {
  const trimmed = rawToken?.trim();
  if (!trimmed || trimmed.length > 700 || !SHA256_RE.test(expectedTokenHash)) return null;
  const match = COOKIE_SHAPE.exec(trimmed);
  if (!match) return null;
  const bodyB64 = match[1] as string;
  const sigB64 = match[2] as string;
  if (Buffer.from(bodyB64, 'base64url').toString('base64url') !== bodyB64) return null;
  if (Buffer.from(sigB64, 'base64url').toString('base64url') !== sigB64) return null;

  const expectedSig = createHmac('sha256', key).update(`ns1.${bodyB64}`, 'utf8').digest();
  const providedSig = Buffer.from(sigB64, 'base64url');
  const expectedDigest = createHash('sha256').update(expectedSig).digest();
  const providedDigest = createHash('sha256').update(providedSig).digest();
  if (!timingSafeEqual(providedDigest, expectedDigest)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const payload = parsed as Partial<NoteShareSessionPayload>;
  const nowSec = Math.floor(nowMs / 1000);
  if (
    typeof payload.tokenHash !== 'string' ||
    typeof payload.emailHash !== 'string' ||
    !SHA256_RE.test(payload.emailHash) ||
    payload.tokenHash !== expectedTokenHash ||
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }
  return {
    emailHash: payload.emailHash,
  };
}

export function verifyNoteShareSessionCookie(
  cookieHeader: string | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { emailHash: string } | null {
  return verifyNoteShareSessionToken(
    readCookieValue(cookieHeader, NOTE_SHARE_SESSION_COOKIE_NAME),
    key,
    expectedTokenHash,
    nowMs,
  );
}

export function verifyNoteShareSessionForBody(
  body: unknown,
  sessionHeader: string | undefined,
  cookieHeader: string | undefined,
  key: Buffer,
  nowMs = Date.now(),
): { emailHash: string } | null {
  const parsed = zNoteShareTokenOnly.safeParse(body);
  if (!parsed.success) return null;
  const expectedTokenHash = sha256Hex(parsed.data.token);
  if (sessionHeader !== undefined && sessionHeader.trim().length > 0) {
    const fromHeader = verifyNoteShareSessionToken(sessionHeader, key, expectedTokenHash, nowMs);
    if (fromHeader) return fromHeader;
  }
  return verifyNoteShareSessionCookie(cookieHeader, key, expectedTokenHash, nowMs);
}

export function formatNoteShareSessionSetCookie(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  return `${NOTE_SHARE_SESSION_COOKIE_NAME}=${value}; Path=/api/notes/share; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function formatClearNoteShareSessionCookie(secure: boolean): string {
  return `${NOTE_SHARE_SESSION_COOKIE_NAME}=; Path=/api/notes/share; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export async function noteShareView(
  runtime: Runtime,
  body: unknown,
  verifiedEmailHash: string | null = null,
): Promise<NoteSharePublicView | null> {
  const input = zNoteShareViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'note_share_link' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = verifiedEmailHash
      ? await sql<{ page: unknown }>`
          SELECT page FROM ludy_notes.note_share_link_open(${tokenHash}, ${verifiedEmailHash})`.execute(db)
      : await sql<{ page: unknown }>`
          SELECT page FROM ludy_notes.note_share_link_view(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zNoteSharePublicView.safeParse(page);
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

export async function noteShareOtpRequest(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  limitEmail?: NoteShareRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: NoteShareOtpRequestResult }
> {
  const input = zNoteShareOtpRequestInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'note_share_link' }, input.data.token))) {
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
      SELECT ludy_notes.note_share_otp_request(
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
  return { status: 'ok', result: { sent: true } };
}

type SqlOtpVerifyRow =
  | {
      orgId: string;
      shareLinkId?: string;
      verified: boolean;
      emailHash?: string;
      expiresAt?: string | null;
      reason?: string;
    }
  | null;

export async function noteShareOtpVerify(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  sessionKey: Buffer,
  limitEmail?: NoteShareRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'invalid'; reason: 'invalid' }
  | {
      status: 'ok';
      result: NoteShareOtpVerifyResult;
      cookie: { value: string; maxAgeSeconds: number };
    }
> {
  const input = zNoteShareOtpVerifyInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Mã OTP hoặc email không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'note_share_link' }, input.data.token))) {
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
      SELECT ludy_notes.note_share_otp_verify(
        ${tokenHash},
        ${emailHash},
        ${ipHash},
        ${input.data.code}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.verified === true) {
    const cookie = mintNoteShareSessionCookie(sessionKey, {
      tokenHash,
      emailHash: res.emailHash ?? emailHash,
      linkExpiresAt: res.expiresAt ?? null,
    });
    return { status: 'ok', result: { verified: true, sessionToken: cookie.value }, cookie };
  }
  return {
    status: 'invalid',
    reason: 'invalid',
  };
}

// Multi-page notebook wiki share link helpers (#10619, Wave 34D Slice 1).
// Isolated HKDF key, ws1. token prefix, and cookie name/path (/api/notes/wiki) so single-note sessions can never cross into wiki links.
export const WIKI_SHARE_PUBLIC_VIEWS_PER_MINUTE = 60;
export const WIKI_SHARE_PUBLIC_TOKEN_VIEWS_PER_MINUTE = 120;
export const WIKI_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE = 5;
export const WIKI_SHARE_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE = 3;
export const WIKI_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE = 10;
export const WIKI_SHARE_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE = 5;

export const WIKI_SHARE_SESSION_COOKIE_NAME = 'ludy_wiki_share_session';
export const WIKI_SHARE_SESSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const WIKI_SHARE_SESSION_INFO = 'ludy.notes.wiki-session.v1';
const WIKI_COOKIE_SHAPE = /^ws1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/;

const zWikiShareViewInput = z.strictObject({
  token: z.string().regex(NOTEBOOK_SHARE_TOKEN_PATTERN),
});

const zWikiShareTokenOnly = z.object({
  token: z.string().regex(NOTEBOOK_SHARE_TOKEN_PATTERN),
});

export function extractWikiBodyWithToken(
  rawBody: unknown,
  tokenHeader: string | undefined,
): { status: 'mismatch' } | { status: 'ok'; body: unknown } {
  const headerToken = tokenHeader?.trim() || undefined;
  if (rawBody === null || rawBody === undefined) {
    return { status: 'ok', body: headerToken ? { token: headerToken } : null };
  }
  if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { status: 'ok', body: rawBody };
  }
  const obj = rawBody as Record<string, unknown>;
  const bodyToken = typeof obj.token === 'string' ? obj.token.trim() : undefined;
  if (headerToken !== undefined && bodyToken !== undefined && headerToken !== bodyToken) {
    return { status: 'mismatch' };
  }
  const resolvedToken = headerToken ?? bodyToken;
  if (resolvedToken === undefined) {
    return { status: 'ok', body: rawBody };
  }
  return { status: 'ok', body: { ...obj, token: resolvedToken } };
}

export function deriveWikiShareSessionKey(
  broker: CredentialBroker | undefined,
  authJwtSecret: string | undefined,
): Buffer {
  if (broker && broker.id !== 'none' && broker.derive) {
    return broker.derive(WIKI_SHARE_SESSION_INFO);
  }
  const baseSecret =
    authJwtSecret && authJwtSecret.length > 0 ? Buffer.from(authJwtSecret, 'utf8') : randomBytes(32);
  return Buffer.from(hkdfSync('sha256', baseSecret, Buffer.alloc(0), Buffer.from(WIKI_SHARE_SESSION_INFO, 'utf8'), 32));
}

export function mintWikiShareSessionCookie(
  key: Buffer,
  params: {
    tokenHash: string;
    emailHash: string;
    linkExpiresAt?: string | null;
    nowMs?: number;
  },
): { value: string; maxAgeSeconds: number } {
  const nowMs = params.nowMs ?? Date.now();
  const linkExpMs = params.linkExpiresAt ? Date.parse(params.linkExpiresAt) : Number.NaN;
  const maxExpMs = Number.isFinite(linkExpMs)
    ? Math.min(nowMs + WIKI_SHARE_SESSION_DEFAULT_TTL_MS, linkExpMs)
    : nowMs + WIKI_SHARE_SESSION_DEFAULT_TTL_MS;
  const iat = Math.floor(nowMs / 1000);
  const exp = Math.max(iat + 1, Math.floor(maxExpMs / 1000));
  const payload: NoteShareSessionPayload = {
    tokenHash: params.tokenHash,
    emailHash: params.emailHash,
    iat,
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signed = `ws1.${body}`;
  const sig = createHmac('sha256', key).update(signed, 'utf8').digest().toString('base64url');
  return {
    value: `${signed}.${sig}`,
    maxAgeSeconds: Math.max(1, exp - iat),
  };
}

export function verifyWikiShareSessionToken(
  rawToken: string | null | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { emailHash: string } | null {
  const trimmed = rawToken?.trim();
  if (!trimmed || trimmed.length > 700 || !SHA256_RE.test(expectedTokenHash)) return null;
  const match = WIKI_COOKIE_SHAPE.exec(trimmed);
  if (!match) return null;
  const bodyB64 = match[1] as string;
  const sigB64 = match[2] as string;
  if (Buffer.from(bodyB64, 'base64url').toString('base64url') !== bodyB64) return null;
  if (Buffer.from(sigB64, 'base64url').toString('base64url') !== sigB64) return null;

  const expectedSig = createHmac('sha256', key).update(`ws1.${bodyB64}`, 'utf8').digest();
  const providedSig = Buffer.from(sigB64, 'base64url');
  const expectedDigest = createHash('sha256').update(expectedSig).digest();
  const providedDigest = createHash('sha256').update(providedSig).digest();
  if (!timingSafeEqual(providedDigest, expectedDigest)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const payload = parsed as Partial<NoteShareSessionPayload>;
  const nowSec = Math.floor(nowMs / 1000);
  if (
    typeof payload.tokenHash !== 'string' ||
    typeof payload.emailHash !== 'string' ||
    !SHA256_RE.test(payload.emailHash) ||
    payload.tokenHash !== expectedTokenHash ||
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }
  return {
    emailHash: payload.emailHash,
  };
}

export function verifyWikiShareSessionCookie(
  cookieHeader: string | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { emailHash: string } | null {
  return verifyWikiShareSessionToken(
    readCookieValue(cookieHeader, WIKI_SHARE_SESSION_COOKIE_NAME),
    key,
    expectedTokenHash,
    nowMs,
  );
}

export function verifyWikiShareSessionForBody(
  body: unknown,
  sessionHeader: string | undefined,
  cookieHeader: string | undefined,
  key: Buffer,
  nowMs = Date.now(),
): { emailHash: string } | null {
  const parsed = zWikiShareTokenOnly.safeParse(body);
  if (!parsed.success) return null;
  const expectedTokenHash = sha256Hex(parsed.data.token);
  if (sessionHeader !== undefined && sessionHeader.trim().length > 0) {
    const fromHeader = verifyWikiShareSessionToken(sessionHeader, key, expectedTokenHash, nowMs);
    if (fromHeader) return fromHeader;
  }
  return verifyWikiShareSessionCookie(cookieHeader, key, expectedTokenHash, nowMs);
}

export function formatWikiShareSessionSetCookie(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  return `${WIKI_SHARE_SESSION_COOKIE_NAME}=${value}; Path=/api/notes/wiki; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function formatClearWikiShareSessionCookie(secure: boolean): string {
  return `${WIKI_SHARE_SESSION_COOKIE_NAME}=; Path=/api/notes/wiki; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export async function wikiShareView(
  runtime: Runtime,
  body: unknown,
  verifiedEmailHash: string | null = null,
  limitToken?: NoteShareRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; view: NotebookSharePublicView }
> {
  const input = zWikiShareViewInput.safeParse(body);
  if (!input.success) return { status: 'not_found' };
  const tokenHash = sha256Hex(input.data.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'notebook_share_link' }, input.data.token))) {
    return { status: 'not_found' };
  }
  const page = await runtime.orgless(async (db) => {
    const { rows } = verifiedEmailHash
      ? await sql<{ page: unknown }>`
          SELECT page FROM ludy_notes.notebook_share_link_open(${tokenHash}, ${verifiedEmailHash})`.execute(db)
      : await sql<{ page: unknown }>`
          SELECT page FROM ludy_notes.notebook_share_link_view(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return { status: 'not_found' };
  const parsed = zNotebookSharePublicView.safeParse(page);
  return parsed.success ? { status: 'ok', view: parsed.data } : { status: 'not_found' };
}

export async function wikiShareOtpRequest(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  limitEmail?: NoteShareRateLimiterFn,
  limitToken?: NoteShareRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: NotebookShareOtpRequestResult }
> {
  const input = zNotebookShareOtpRequestInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  const tokenHash = sha256Hex(input.data.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'notebook_share_link' }, input.data.token))) {
    return { status: 'not_found' };
  }
  const normalizedEmail = input.data.email.trim().toLowerCase();
  const emailHash = sha256Hex(normalizedEmail);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  const emailDecision = limitEmail?.(`${tokenHash}:${emailHash}`);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpRequestRow }>`
      SELECT ludy_notes.notebook_share_otp_request(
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
  return { status: 'ok', result: { sent: true } };
}

export async function wikiShareOtpVerify(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  sessionKey: Buffer,
  limitEmail?: NoteShareRateLimiterFn,
  limitToken?: NoteShareRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'invalid'; reason: 'invalid' }
  | {
      status: 'ok';
      result: NotebookShareOtpVerifyResult;
      cookie: { value: string; maxAgeSeconds: number };
    }
> {
  const input = zNotebookShareOtpVerifyInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Mã OTP hoặc email không hợp lệ' };
  }
  const tokenHash = sha256Hex(input.data.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'notebook_share_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const normalizedEmail = input.data.email.trim().toLowerCase();
  const emailHash = sha256Hex(normalizedEmail);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  const emailDecision = limitEmail?.(`${tokenHash}:${emailHash}`);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpVerifyRow }>`
      SELECT ludy_notes.notebook_share_otp_verify(
        ${tokenHash},
        ${emailHash},
        ${ipHash},
        ${input.data.code}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.verified === true) {
    const cookie = mintWikiShareSessionCookie(sessionKey, {
      tokenHash,
      emailHash: res.emailHash ?? emailHash,
      linkExpiresAt: res.expiresAt ?? null,
    });
    return { status: 'ok', result: { verified: true, sessionToken: cookie.value }, cookie };
  }
  return {
    status: 'invalid',
    reason: 'invalid',
  };
}
