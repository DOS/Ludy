// SPDX-License-Identifier: AGPL-3.0-only
// Client-side fetch and helper utilities for Projects Client Portals (#5893 Slice 1, #5894 Slice 2, ADR-0062).
// Tokens travel strictly in POST JSON bodies with same-origin cookie handling (HttpOnly OTP session) and Referrer-Policy: no-referrer.
import {
  PROJECT_PORTAL_EMAILS_MAX,
  PROJECT_PORTAL_OTP_CODE_PATTERN,
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectPortalAllowedEmails,
  zProjectPortalEmail,
  zProjectPortalFeedbackSubmitInput,
  zProjectPortalFeedbackSubmitResult,
  zProjectPortalOtpRequestResult,
  zProjectPortalOtpVerifyResult,
  zProjectPortalPublicView,
  type ProjectPortalFeedbackSubmitInput,
  type ProjectPortalPublicFeedback,
  type ProjectPortalPublicTask,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

type PortalTaskStatus = ProjectPortalPublicTask['status'];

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
  | { kind: 'locked' }
  | { kind: 'wrongCode'; reason: string; attemptsRemaining: number }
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

async function readErrorField(res: Response): Promise<{ code?: string; message?: string; reason?: string; attemptsRemaining?: number }> {
  const json: unknown = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') return {};
  const obj = json as Record<string, unknown>;
  return {
    ...(typeof obj.code === 'string' ? { code: obj.code } : {}),
    ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
    ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
    ...(typeof obj.attemptsRemaining === 'number' ? { attemptsRemaining: obj.attemptsRemaining } : {}),
  };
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
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalid' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalPublicView.safeParse(json);
  return parsed.success ? { kind: 'ok', view: parsed.data } : { kind: 'invalid' };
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
    credentials: 'same-origin',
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
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 423) return { kind: 'locked' };
  if (res.status === 401) {
    const err = await readErrorField(res);
    return {
      kind: 'wrongCode',
      reason: err.reason ?? 'invalid',
      attemptsRemaining: err.attemptsRemaining ?? 0,
    };
  }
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
  return parsed.success ? { kind: 'verified' } : { kind: 'invalidLink' };
}

export async function submitProjectPortalFeedback(
  rawInput: ProjectPortalFeedbackSubmitInput,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalFeedbackSubmitActionResult> {
  const parsedInput = zProjectPortalFeedbackSubmitInput.safeParse(rawInput);
  if (!parsedInput.success) {
    return { kind: 'validationError', message: parsedInput.error.issues[0]?.message ?? 'Invalid feedback input' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/feedback'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parsedInput.data),
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 401) return { kind: 'otpRequired' };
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
