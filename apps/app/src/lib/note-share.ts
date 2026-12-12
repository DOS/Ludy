// SPDX-License-Identifier: AGPL-3.0-only
// Client-side fetch and helper utilities for Public Read-Only Share-to-Web Note Links (Wave 17A Slice 2, Refs #8344, Refs #8337).
// Tokens travel strictly in POST JSON bodies with signed session header support and Referrer-Policy: no-referrer.
import {
  NOTE_SHARE_EMAILS_MAX,
  NOTE_SHARE_OTP_CODE_PATTERN,
  NOTE_SHARE_PAGE_PREFIX,
  NOTE_SHARE_SESSION_HEADER,
  NOTE_SHARE_TOKEN_PATTERN,
  zNoteShareAllowedEmails,
  zNoteShareEmail,
  zNoteShareOtpRequestResult,
  zNoteShareOtpVerifyResult,
  zNoteSharePublicView,
  type NoteSharePublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

const memoryNoteShareSessions = new Map<string, string>();
const NOTE_SHARE_SESSION_STORAGE_PREFIX = 'ludy.note_share.session.v1:';

function noteShareSessionStorageKey(token: string): string {
  return `${NOTE_SHARE_SESSION_STORAGE_PREFIX}${token.trim()}`;
}

function loadNoteShareSessionToken(token: string): string | null {
  const key = noteShareSessionStorageKey(token);
  const mem = memoryNoteShareSessions.get(key);
  if (mem) return mem;
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.sessionStorage?.getItem(key);
    if (stored) {
      memoryNoteShareSessions.set(key, stored);
      return stored;
    }
  } catch {
    // Ignore storage restriction inside strict third-party contexts.
  }
  return null;
}

function rememberNoteShareSessionToken(token: string, sessionToken: string): void {
  const key = noteShareSessionStorageKey(token);
  memoryNoteShareSessions.set(key, sessionToken);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(key, sessionToken);
  } catch {
    // Ignore storage restriction; in-memory token remains active.
  }
}

function forgetNoteShareSessionToken(token: string): void {
  const key = noteShareSessionStorageKey(token);
  memoryNoteShareSessions.delete(key);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(key);
  } catch {
    // Ignore storage restriction.
  }
}

export type PublicNoteShareLoadResult =
  | { kind: 'ok'; view: NoteSharePublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' };

export type PublicNoteShareOtpRequestResult =
  | { kind: 'sent' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

export type PublicNoteShareOtpVerifyResult =
  | { kind: 'verified' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'invalidCode' }
  | { kind: 'validationError'; code?: string; message: string };

async function readErrorField(res: Response): Promise<{ code?: string; message?: string }> {
  const json: unknown = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') return {};
  const obj = json as Record<string, unknown>;
  return {
    ...(typeof obj.code === 'string' ? { code: obj.code } : {}),
    ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
  };
}

function buildNoteShareHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const sessionToken = loadNoteShareSessionToken(token);
  if (sessionToken) {
    headers[NOTE_SHARE_SESSION_HEADER] = sessionToken;
  }
  return headers;
}

export function buildPublicNoteShareUrl(origin: string, token: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}${NOTE_SHARE_PAGE_PREFIX}/${token}`;
}

export function noteShareTokenOfHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1).trim() : hash.trim();
  return NOTE_SHARE_TOKEN_PATTERN.test(raw) ? raw : null;
}

export function subscribeToNoteShareHash(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('hashchange', onStoreChange);
  return () => window.removeEventListener('hashchange', onStoreChange);
}

export function parseNoteShareAllowedEmailsInput(
  raw: string,
): { ok: true; emails: string[] | null } | { ok: false; reason: 'invalid' | 'tooMany' } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, emails: null };
  const parts = trimmed
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const deduped = [...new Set(parts)];
  if (deduped.length > NOTE_SHARE_EMAILS_MAX) {
    return { ok: false, reason: 'tooMany' };
  }
  const parsed = zNoteShareAllowedEmails.safeParse(deduped);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, emails: parsed.data.length > 0 ? parsed.data : null };
}

export async function loadPublicNoteShareView(
  rawToken: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicNoteShareLoadResult> {
  const token = rawToken.trim();
  if (!NOTE_SHARE_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalid' };
  }
  const res = await doFetch(apiUrl('/api/notes/share/view'), {
    method: 'POST',
    headers: buildNoteShareHeaders(token),
    body: JSON.stringify({ token }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) {
    forgetNoteShareSessionToken(token);
    return { kind: 'invalid' };
  }
  if (res.status === 401) {
    forgetNoteShareSessionToken(token);
  }
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zNoteSharePublicView.safeParse(json);
  if (!parsed.success) return { kind: 'invalid' };
  if (parsed.data.requiresEmailOtp) {
    forgetNoteShareSessionToken(token);
  }
  return { kind: 'ok', view: parsed.data };
}

export async function requestPublicNoteShareOtp(
  rawToken: string,
  rawEmail: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicNoteShareOtpRequestResult> {
  const token = rawToken.trim();
  if (!NOTE_SHARE_TOKEN_PATTERN.test(token)) return { kind: 'invalidLink' };
  const email = zNoteShareEmail.safeParse(rawEmail);
  if (!email.success) {
    return { kind: 'validationError', message: email.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  const res = await doFetch(apiUrl('/api/notes/share/otp/request'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, email: email.data }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return { kind: 'validationError', ...(err.code ? { code: err.code } : {}), message: err.message ?? 'Email không hợp lệ' };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zNoteShareOtpRequestResult.safeParse(json);
  return parsed.success ? { kind: 'sent' } : { kind: 'invalidLink' };
}

export async function verifyPublicNoteShareOtp(
  rawToken: string,
  rawEmail: string,
  rawCode: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicNoteShareOtpVerifyResult> {
  const token = rawToken.trim();
  if (!NOTE_SHARE_TOKEN_PATTERN.test(token)) return { kind: 'invalidLink' };
  const email = zNoteShareEmail.safeParse(rawEmail);
  if (!email.success) {
    return { kind: 'validationError', message: email.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  const code = rawCode.trim();
  if (!NOTE_SHARE_OTP_CODE_PATTERN.test(code)) {
    return { kind: 'validationError', message: 'Mã xác thực gồm đúng 6 chữ số' };
  }
  const res = await doFetch(apiUrl('/api/notes/share/otp/verify'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, email: email.data, code }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 401) return { kind: 'invalidCode' };
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return { kind: 'validationError', ...(err.code ? { code: err.code } : {}), message: err.message ?? 'Mã xác thực không hợp lệ' };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zNoteShareOtpVerifyResult.safeParse(json);
  if (!parsed.success) return { kind: 'invalidCode' };
  rememberNoteShareSessionToken(token, parsed.data.sessionToken);
  return { kind: 'verified' };
}
