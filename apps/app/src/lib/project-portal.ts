// SPDX-License-Identifier: AGPL-3.0-only
// Client-side fetch and helper utilities for Projects Client Portals (#5893 Slice 1, #5894 Slice 2, #6305, ADR-0062).
// Tokens travel strictly in POST JSON bodies with signed session header support (for split-origin app.ludy.vn -> api.ludy.vn) and Referrer-Policy: no-referrer.
import {
  PORTAL_SESSION_HEADER,
  PROJECT_INTAKE_TOKEN_PATTERN,
  PROJECT_PORTAL_EMAILS_MAX,
  PROJECT_PORTAL_OTP_CODE_PATTERN,
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectIntakePublicSubmitInput,
  zProjectIntakePublicSubmitResult,
  zProjectIntakePublicView,
  zProjectPortalAllowedEmails,
  zProjectPortalEmail,
  zProjectPortalFeedbackSubmitInput,
  zProjectPortalFeedbackSubmitResult,
  zProjectPortalOtpRequestResult,
  zProjectPortalOtpVerifyResult,
  zProjectPortalPublicView,
  type ProjectIntakePublicSubmitInput,
  type ProjectIntakePublicView,
  type ProjectPortalFeedbackSubmitInput,
  type ProjectPortalPublicFeedback,
  type ProjectPortalPublicTask,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

type PortalTaskStatus = ProjectPortalPublicTask['status'];

const memoryPortalSessions = new Map<string, string>();
const PORTAL_SESSION_STORAGE_PREFIX = 'ludy.portal.session.v1:';

function portalSessionStorageKey(token: string): string {
  return `${PORTAL_SESSION_STORAGE_PREFIX}${token.trim()}`;
}

function loadPortalSessionToken(token: string): string | null {
  const key = portalSessionStorageKey(token);
  const mem = memoryPortalSessions.get(key);
  if (mem) return mem;
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.sessionStorage?.getItem(key);
    if (stored) {
      memoryPortalSessions.set(key, stored);
      return stored;
    }
  } catch {
    // Ignore storage restriction inside strict third-party contexts.
  }
  return null;
}

function rememberPortalSessionToken(token: string, sessionToken: string): void {
  const key = portalSessionStorageKey(token);
  memoryPortalSessions.set(key, sessionToken);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(key, sessionToken);
  } catch {
    // Ignore storage restriction; in-memory token remains active.
  }
}

function forgetPortalSessionToken(token: string): void {
  const key = portalSessionStorageKey(token);
  memoryPortalSessions.delete(key);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(key);
  } catch {
    // Ignore storage restriction.
  }
}

export type ProjectPortalLoadResult =
  | { kind: 'ok'; view: ProjectPortalPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' };

export type ProjectPortalOtpRequestActionResult =
  | { kind: 'sent' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

export type ProjectPortalOtpVerifyActionResult =
  | { kind: 'verified' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'invalidCode' }
  | { kind: 'validationError'; code?: string; message: string };

export type ProjectPortalFeedbackSubmitActionResult =
  | { kind: 'ok'; feedback: ProjectPortalPublicFeedback }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'disabled' }
  | { kind: 'limitReached' }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

export const PORTAL_STATUS_ORDER: readonly PortalTaskStatus[] = [
  'in_progress',
  'in_review',
  'waiting',
  'todo',
  'done',
  'cancelled',
];

async function readErrorField(res: Response): Promise<{ code?: string; message?: string }> {
  const json: unknown = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') return {};
  const obj = json as Record<string, unknown>;
  return {
    ...(typeof obj.code === 'string' ? { code: obj.code } : {}),
    ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
  };
}

function buildPortalHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const sessionToken = loadPortalSessionToken(token);
  if (sessionToken) {
    headers[PORTAL_SESSION_HEADER] = sessionToken;
  }
  return headers;
}

export async function loadProjectPortalView(
  rawToken: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalLoadResult> {
  const token = rawToken.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalid' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/view'), {
    method: 'POST',
    headers: buildPortalHeaders(token),
    body: JSON.stringify({ token }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) {
    forgetPortalSessionToken(token);
    return { kind: 'invalid' };
  }
  if (res.status === 401) {
    forgetPortalSessionToken(token);
  }
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalPublicView.safeParse(json);
  if (!parsed.success) return { kind: 'invalid' };
  if (parsed.data.requiresEmailOtp) {
    forgetPortalSessionToken(token);
  }
  return { kind: 'ok', view: parsed.data };
}

export async function requestProjectPortalOtp(
  rawToken: string,
  rawEmail: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalOtpRequestActionResult> {
  const token = rawToken.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalidLink' };
  }
  const parsedEmail = zProjectPortalEmail.safeParse(rawEmail);
  if (!parsedEmail.success) {
    return { kind: 'validationError', message: parsedEmail.error.issues[0]?.message ?? 'Invalid email' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/otp/request'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, email: parsedEmail.data }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid email',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalOtpRequestResult.safeParse(json);
  return parsed.success ? { kind: 'sent' } : { kind: 'invalidLink' };
}

export async function verifyProjectPortalOtp(
  rawToken: string,
  rawEmail: string,
  rawCode: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalOtpVerifyActionResult> {
  const token = rawToken.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalidLink' };
  }
  const parsedEmail = zProjectPortalEmail.safeParse(rawEmail);
  const code = rawCode.trim();
  if (!parsedEmail.success || !PROJECT_PORTAL_OTP_CODE_PATTERN.test(code)) {
    return { kind: 'validationError', message: 'Invalid email or 6-digit code' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/otp/verify'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, email: parsedEmail.data, code }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) {
    forgetPortalSessionToken(token);
    return { kind: 'invalidLink' };
  }
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 401) return { kind: 'invalidCode' };
  if (res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid code',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalOtpVerifyResult.safeParse(json);
  if (!parsed.success) return { kind: 'invalidLink' };
  if (parsed.data.sessionToken) {
    rememberPortalSessionToken(token, parsed.data.sessionToken);
  }
  return { kind: 'verified' };
}

export async function submitProjectPortalFeedback(
  rawInput: ProjectPortalFeedbackSubmitInput,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalFeedbackSubmitActionResult> {
  const parsedInput = zProjectPortalFeedbackSubmitInput.safeParse(rawInput);
  if (!parsedInput.success) {
    return { kind: 'validationError', message: parsedInput.error.issues[0]?.message ?? 'Invalid feedback input' };
  }
  const token = parsedInput.data.token;
  const res = await doFetch(apiUrl('/api/projects/portal/feedback'), {
    method: 'POST',
    headers: buildPortalHeaders(token),
    body: JSON.stringify(parsedInput.data),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 403) return { kind: 'disabled' };
  if (res.status === 404) {
    const err = await readErrorField(res);
    if (err.code === 'PORTAL_TASK_NOT_FOUND') {
      return {
        kind: 'validationError',
        code: err.code,
        message: err.message ?? 'Deliverable not found',
      };
    }
    forgetPortalSessionToken(token);
    return { kind: 'invalidLink' };
  }
  if (res.status === 429) {
    const err = await readErrorField(res);
    if (err.code === 'PORTAL_FEEDBACK_LIMIT') return { kind: 'limitReached' };
    return { kind: 'rateLimited' };
  }
  if (res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid feedback input',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalFeedbackSubmitResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid feedback response' };
  }
  return { kind: 'ok', feedback: parsed.data.feedback };
}

export function parsePortalAllowedEmailsText(
  raw: string,
): { ok: true; emails: string[] } | { ok: false } {
  const tokens = raw
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of tokens) {
    const parsedEmail = zProjectPortalEmail.safeParse(item);
    if (!parsedEmail.success) return { ok: false };
    if (!seen.has(parsedEmail.data)) {
      seen.add(parsedEmail.data);
      unique.push(parsedEmail.data);
    }
  }
  if (unique.length > PROJECT_PORTAL_EMAILS_MAX) return { ok: false };
  const parsedList = zProjectPortalAllowedEmails.safeParse(unique);
  return parsedList.success ? { ok: true, emails: parsedList.data } : { ok: false };
}

export const portalShareUrl = (origin: string, path: string): string =>
  `${origin.replace(/\/+$/, '')}${path}`;

export const intakeShareUrl = (origin: string, path: string): string =>
  `${origin.replace(/\/+$/, '')}${path}`;

export function intakeTokenOfHash(
  hash = typeof window !== 'undefined' ? (window.location?.hash ?? '') : '',
): string | null {
  const raw = hash.trim().replace(/^#/, '').trim();
  return PROJECT_INTAKE_TOKEN_PATTERN.test(raw) ? raw : null;
}

export type ProjectPortalDeliverableDownloadActionResult =
  | { kind: 'ok'; blob: Blob }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'rateLimited' }
  | { kind: 'error'; code?: string; message: string };

export async function downloadProjectPortalDeliverable(
  rawToken: string,
  attachmentId: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalDeliverableDownloadActionResult> {
  const token = rawToken.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !attachmentId.trim()) {
    return { kind: 'invalidLink' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/deliverable/download'), {
    method: 'POST',
    headers: buildPortalHeaders(token),
    body: JSON.stringify({ token, attachmentId }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (!res.ok) {
    const err = await readErrorField(res);
    return {
      kind: 'error',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Download failed',
    };
  }
  const blob = await res.blob();
  return { kind: 'ok', blob };
}

export type ProjectIntakeLoadResult =
  | { kind: 'ok'; view: ProjectIntakePublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' };

export async function loadProjectIntakeView(
  rawToken: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectIntakeLoadResult> {
  const token = rawToken.trim();
  if (!PROJECT_INTAKE_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalid' };
  }
  const res = await doFetch(apiUrl('/api/projects/intake/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalid' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectIntakePublicView.safeParse(json);
  if (!parsed.success) return { kind: 'invalid' };
  return { kind: 'ok', view: parsed.data };
}

export type ProjectIntakeSubmitActionResult =
  | { kind: 'ok'; submittedAt: string }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

export async function submitProjectIntakeForm(
  rawInput: ProjectIntakePublicSubmitInput,
  doFetch: typeof fetch = fetch,
): Promise<ProjectIntakeSubmitActionResult> {
  const parsedInput = zProjectIntakePublicSubmitInput.safeParse(rawInput);
  if (!parsedInput.success) {
    return {
      kind: 'validationError',
      message: parsedInput.error.issues[0]?.message ?? 'Invalid intake input',
    };
  }
  const res = await doFetch(apiUrl('/api/projects/intake/submit'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parsedInput.data),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid intake input',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectIntakePublicSubmitResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid intake response' };
  }
  return { kind: 'ok', submittedAt: parsed.data.submittedAt };
}

export function portalTokenOfHash(
  hash = typeof window !== 'undefined' ? (window.location?.hash ?? '') : '',
): string | null {
  const raw = hash.trim().replace(/^#/, '').trim();
  return PROJECT_PORTAL_TOKEN_PATTERN.test(raw) ? raw : null;
}

export function subscribeToPortalHash(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  window.addEventListener('hashchange', onChange);
  return () => {
    window.removeEventListener?.('hashchange', onChange);
  };
}

export function groupPortalTasksByStatus(
  tasks: readonly ProjectPortalPublicTask[],
): Array<{ status: PortalTaskStatus; items: ProjectPortalPublicTask[] }> {
  const buckets = new Map<PortalTaskStatus, ProjectPortalPublicTask[]>();
  for (const task of tasks) {
    const arr = buckets.get(task.status) ?? [];
    arr.push(task);
    buckets.set(task.status, arr);
  }
  const grouped: Array<{ status: PortalTaskStatus; items: ProjectPortalPublicTask[] }> = [];
  for (const status of PORTAL_STATUS_ORDER) {
    const items = buckets.get(status);
    if (items && items.length > 0) {
      grouped.push({ status, items });
    }
  }
  return grouped;
}
