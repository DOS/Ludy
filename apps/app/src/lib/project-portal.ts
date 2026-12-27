// SPDX-License-Identifier: AGPL-3.0-only
// Client-side fetch and helper utilities for Projects Client Portals (#5893 Slice 1, #5894 Slice 2, #6305, ADR-0062).
// Tokens travel strictly in POST JSON bodies with signed session header support (for split-origin app.ludy.vn -> api.ludy.vn) and Referrer-Policy: no-referrer.
import type { CSSProperties } from 'react';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX,
  PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX,
  PROJECT_PORTAL_CSAT_AUTHOR_MAX,
  PROJECT_PORTAL_CSAT_NOTE_MAX,
  PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN,
  PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN,
  PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX_BYTES,
  PROJECT_INTAKE_TOKEN_PATTERN,
  PROJECT_PORTAL_BRAND_ACCENT_PATTERN,
  PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES,
  PROJECT_PORTAL_DOC_REQUEST_ALLOWED_MIMES,
  PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES,
  PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX,
  PROJECT_PORTAL_EMAILS_MAX,
  PROJECT_PORTAL_OTP_CODE_PATTERN,
  PROJECT_PORTAL_TOKEN_PATTERN,
  PROJECT_SNAG_DESCRIPTION_MAX,
  PROJECT_SNAG_LOCATION_MAX,
  PROJECT_SNAG_PHOTO_ALLOWED_MIMES,
  PROJECT_SNAG_PHOTO_MAX_BYTES,
  PROJECT_SNAG_REPORTER_CONTACT_MAX,
  PROJECT_SNAG_REPORTER_NAME_MAX,
  PROJECT_SNAG_TITLE_MAX,
  SIGN_BRAND_DEFAULT_ACCENT,
  SIGN_BRAND_MIN_CONTRAST_ON_WHITE,
  normalizeSafeHttpUrl,
  signBrandContrastRatioOnWhite,
  zProjectIntakeCustomQuestions,
  zProjectIntakePublicSubmitInput,
  zProjectIntakePublicSubmitResult,
  zProjectIntakePublicView,
  zProjectPortalAllowedEmails,
  zProjectPortalBrandLogo,
  zProjectPortalChangeOrderDecideInput,
  zProjectPortalChangeOrderDecideResult,
  zProjectPortalCsatSubmitInput,
  zProjectPortalCsatSubmitResult,
  zProjectPortalDefectSubmitInput,
  zProjectPortalDefectSubmitResult,
  zProjectPortalDocumentRequestUploadResult,
  zProjectPortalEmail,
  zProjectPortalFeedbackSubmitInput,
  zProjectPortalFeedbackSubmitResult,
  zProjectPortalOtpRequestResult,
  zProjectPortalOtpVerifyResult,
  zProjectPortalPublicView,
  type ProjectChangeOrderDecision,
  type ProjectIntakeCustomAnswerInput,
  type ProjectIntakeCustomQuestion,
  type ProjectIntakeCustomQuestionType,
  type ProjectIntakePublicSubmitInput,
  type ProjectIntakePublicView,
  type ProjectPortalCsatTargetKind,
  type ProjectPortalFeedbackSubmitInput,
  type ProjectPortalFeedbackVerdict,
  type ProjectPortalPublicChangeOrder,
  type ProjectPortalPublicCsatRating,
  type ProjectPortalPublicDefectTicket,
  type ProjectPortalPublicDocumentRequest,
  type ProjectPortalPublicFeedback,
  type ProjectPortalPublicTask,
  type ProjectPortalPublicUpdate,
  type ProjectPortalPublicView,
  type ProjectSnagSeverity,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

type PortalTaskStatus = ProjectPortalPublicTask['status'];

const memoryPortalSessions = new Map<string, string>();
const PORTAL_SESSION_STORAGE_PREFIX = 'ludy.portal.session.v1:';

function portalSessionStorageKey(token: string): string {
  return `${PORTAL_SESSION_STORAGE_PREFIX}${token.trim()}`;
}

export function loadPortalSessionToken(token: string): string | null {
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

export function rememberPortalSessionToken(token: string, sessionToken: string): void {
  const key = portalSessionStorageKey(token);
  memoryPortalSessions.set(key, sessionToken);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(key, sessionToken);
  } catch {
    // Ignore storage restriction; in-memory token remains active.
  }
}

export function forgetPortalSessionToken(token: string): void {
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

export async function downloadProjectPortalDrawingRevision(
  rawToken: string,
  drawingRevisionId: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalDeliverableDownloadActionResult> {
  const token = rawToken.trim();
  const revId = drawingRevisionId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !revId) {
    return { kind: 'invalidLink' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/deliverable/download'), {
    method: 'POST',
    headers: buildPortalHeaders(token),
    body: JSON.stringify({ token, drawingRevisionId: revId }),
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
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (
    contentType &&
    (contentType === 'image/svg+xml' ||
      contentType === 'text/html' ||
      contentType === 'application/xhtml+xml' ||
      contentType === 'application/xml' ||
      contentType === 'text/xml' ||
      contentType === 'text/javascript' ||
      contentType === 'application/javascript')
  ) {
    return { kind: 'error', code: 'UNSUPPORTED_FILE_TYPE', message: 'Blocked content type' };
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

// --- Wave 19A Slice 3 (#8703): Intake Custom Questions Builder, Iframe Embed & Public Validation Helpers ---

export interface IntakeCustomQuestionDraft {
  uid: string;
  key: string;
  keyLocked: boolean;
  label: string;
  type: ProjectIntakeCustomQuestionType;
  required: boolean;
  placeholder: string;
  options: string[];
}

export type IntakeCustomQuestionValidationErrorCode =
  | 'maxQuestions'
  | 'labelRequired'
  | 'labelTooLong'
  | 'placeholderTooLong'
  | 'optionsMin'
  | 'optionsMax'
  | 'optionEmpty'
  | 'optionTooLong'
  | 'optionDuplicate'
  | 'invalidKey'
  | 'duplicateKey'
  | 'payloadTooLarge';

export type IntakeCustomQuestionValidationResult =
  | { ok: true; questions: ProjectIntakeCustomQuestion[] }
  | { ok: false; code: IntakeCustomQuestionValidationErrorCode; questionIndex?: number };

export type IntakeCustomAnswerErrorCode =
  | 'required'
  | 'tooLong'
  | 'invalidUrl'
  | 'invalidDate'
  | 'invalidOption';

const CUSTOM_KEY_MAX_LEN = 32;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_HTTP_URL_PATTERN = /^https?:\/\/[^/\s@?#]+(?:[/?#][^\s]*)?$/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function breakLongDigitRuns(raw: string): string {
  // Never emit 6+ consecutive digits (matches zProjectIntakeCustomQuestionKey & PDPL guard).
  return raw.replace(/\d{6,}/g, (match) => {
    const parts: string[] = [];
    for (let i = 0; i < match.length; i += 5) {
      parts.push(match.slice(i, i + 5));
    }
    return parts.join('_');
  });
}

export function deriveIntakeCustomQuestionKey(
  label: string,
  existingKeys: ReadonlySet<string>,
  fallbackIndex = 1,
): string {
  const ascii = label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();

  let base = breakLongDigitRuns(ascii.replace(/[^a-z0-9_-]+/g, '_'))
    .replace(/^[_-]+|[_-]+$/g, '')
    .replace(/_+/g, '_');

  if (!base) {
    base = `question_${Math.max(1, fallbackIndex)}`;
  } else if (!/^[a-z]/.test(base)) {
    base = `q_${base}`;
  }

  base = breakLongDigitRuns(base).slice(0, CUSTOM_KEY_MAX_LEN).replace(/[_-]+$/g, '');
  if (!PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(base) || /\d{6,}/.test(base)) {
    base = `q_${Math.max(1, fallbackIndex)}`;
  }

  if (!existingKeys.has(base)) return base;

  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const tag = `_${suffix}`;
    const prefix = base.slice(0, CUSTOM_KEY_MAX_LEN - tag.length).replace(/[_-]+$/g, '') || 'q';
    const candidate = `${prefix}${tag}`;
    if (
      !existingKeys.has(candidate) &&
      PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(candidate) &&
      !/\d{6,}/.test(candidate)
    ) {
      return candidate;
    }
  }
  return `q_${Math.max(1, fallbackIndex)}`;
}

export function createEmptyIntakeCustomQuestionDraft(
  existingKeys: ReadonlySet<string>,
  fallbackIndex: number,
  uid: string,
): IntakeCustomQuestionDraft {
  return {
    uid,
    key: deriveIntakeCustomQuestionKey('', existingKeys, fallbackIndex),
    keyLocked: false,
    label: '',
    type: 'text',
    required: false,
    placeholder: '',
    options: ['', ''],
  };
}

export function toIntakeCustomQuestionDrafts(
  questions: readonly ProjectIntakeCustomQuestion[] | undefined,
): IntakeCustomQuestionDraft[] {
  if (!questions || questions.length === 0) return [];
  return questions.map((q, idx) => ({
    uid: `saved-${idx}-${q.key}`,
    key: q.key,
    keyLocked: true,
    label: q.label,
    type: q.type,
    required: Boolean(q.required),
    placeholder: q.placeholder ?? '',
    options: q.type === 'select' && q.options && q.options.length >= 2 ? [...q.options] : ['', ''],
  }));
}

export function validateIntakeCustomQuestionDrafts(
  drafts: readonly IntakeCustomQuestionDraft[],
): IntakeCustomQuestionValidationResult {
  if (drafts.length > PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX) {
    return { ok: false, code: 'maxQuestions' };
  }

  const normalized: ProjectIntakeCustomQuestion[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < drafts.length; i += 1) {
    const draft = drafts[i]!;
    const label = draft.label.trim();
    if (!label) {
      return { ok: false, code: 'labelRequired', questionIndex: i };
    }
    if (label.length > PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX) {
      return { ok: false, code: 'labelTooLong', questionIndex: i };
    }

    const placeholder = draft.placeholder.trim();
    if (placeholder.length > PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX) {
      return { ok: false, code: 'placeholderTooLong', questionIndex: i };
    }

    const rawKey = draft.key.trim();
    const key =
      rawKey && PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(rawKey) && !/\d{6,}/.test(rawKey)
        ? rawKey
        : deriveIntakeCustomQuestionKey(label, seenKeys, i + 1);

    if (!PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN.test(key) || /\d{6,}/.test(key)) {
      return { ok: false, code: 'invalidKey', questionIndex: i };
    }
    if (seenKeys.has(key)) {
      return { ok: false, code: 'duplicateKey', questionIndex: i };
    }
    seenKeys.add(key);

    if (draft.type === 'select') {
      const cleanedOptions = draft.options.map((opt) => opt.trim());
      if (cleanedOptions.length < PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN) {
        return { ok: false, code: 'optionsMin', questionIndex: i };
      }
      if (cleanedOptions.length > PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX) {
        return { ok: false, code: 'optionsMax', questionIndex: i };
      }
      const seenOpts = new Set<string>();
      for (const opt of cleanedOptions) {
        if (!opt) {
          return { ok: false, code: 'optionEmpty', questionIndex: i };
        }
        if (opt.length > PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX) {
          return { ok: false, code: 'optionTooLong', questionIndex: i };
        }
        if (seenOpts.has(opt)) {
          return { ok: false, code: 'optionDuplicate', questionIndex: i };
        }
        seenOpts.add(opt);
      }
      normalized.push({
        key,
        label,
        type: 'select',
        required: draft.required,
        options: cleanedOptions,
        ...(placeholder ? { placeholder } : {}),
      });
    } else {
      normalized.push({
        key,
        label,
        type: draft.type,
        required: draft.required,
        ...(placeholder ? { placeholder } : {}),
      });
    }
  }

  const utf8Bytes = new TextEncoder().encode(JSON.stringify(normalized)).length;
  if (utf8Bytes > PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX_BYTES) {
    return { ok: false, code: 'payloadTooLarge' };
  }

  const parsed = zProjectIntakeCustomQuestions.safeParse(normalized);
  if (!parsed.success) {
    return { ok: false, code: 'invalidKey' };
  }

  return { ok: true, questions: parsed.data };
}

export function isValidIsoCalendarDate(raw: string): boolean {
  const match = ISO_DATE_PATTERN.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function isSafeHttpUrlAnswer(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return false;
  if (!SAFE_HTTP_URL_PATTERN.test(trimmed)) return false;
  return normalizeSafeHttpUrl(trimmed) !== null;
}

export function readOwnRecordValue<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwnRecordValue<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function validateIntakeCustomAnswers(
  questions: readonly ProjectIntakeCustomQuestion[],
  values: Readonly<Record<string, string>>,
):
  | { ok: true; answers: ProjectIntakeCustomAnswerInput[] }
  | { ok: false; errors: Record<string, IntakeCustomAnswerErrorCode> } {
  const errors: Record<string, IntakeCustomAnswerErrorCode> = {};
  const answers: ProjectIntakeCustomAnswerInput[] = [];

  for (const q of questions) {
    const raw = readOwnRecordValue(values, q.key);
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) {
      if (q.required) {
        setOwnRecordValue(errors, q.key, 'required');
      }
      continue;
    }

    if (trimmed.length > PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX) {
      setOwnRecordValue(errors, q.key, 'tooLong');
      continue;
    }

    if (q.type === 'url') {
      if (!isSafeHttpUrlAnswer(trimmed)) {
        setOwnRecordValue(errors, q.key, 'invalidUrl');
        continue;
      }
    } else if (q.type === 'date') {
      if (!isValidIsoCalendarDate(trimmed)) {
        setOwnRecordValue(errors, q.key, 'invalidDate');
        continue;
      }
    } else if (q.type === 'select') {
      if (!q.options || !q.options.includes(trimmed)) {
        setOwnRecordValue(errors, q.key, 'invalidOption');
        continue;
      }
    }

    answers.push({ key: q.key, value: trimmed });
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, answers };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Both kernel-served (apps/kernel/src/http.ts signCsp) and static-hosted (apps/app/vercel.json) responses
// enforce frame-ancestors 'none' on /-/intake and /-/intake/:token, so iframe embedding stays off by default.
export const PROJECT_INTAKE_IFRAME_EMBED_ENABLED = false;

export function buildIntakeIframeEmbedSnippet(
  url: string,
  title: string,
  options?: { allowEmbed?: boolean },
): string {
  if (!(options?.allowEmbed ?? PROJECT_INTAKE_IFRAME_EMBED_ENABLED)) {
    return '';
  }
  const trimmedUrl = url.trim();
  const safeUrl =
    /^\/(?![/\\])\S*$/.test(trimmedUrl) && !hasControlChar(trimmedUrl)
      ? trimmedUrl
      : normalizeSafeHttpUrl(trimmedUrl);
  if (!safeUrl) return '';
  const safeTitle = title.trim() || 'Intake Form';
  return `<iframe src="${escapeHtmlAttr(safeUrl)}" title="${escapeHtmlAttr(safeTitle)}" width="100%" height="640" style="border:0"></iframe>`;
}

// --- Wave 29B Slice 2 (#9787): Safe Portal Branding, Public Approval Summary & Org/Epoch Guards ---

export const PORTAL_BRAND_LOGO_ACCEPT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type PortalBrandLogoAcceptType = (typeof PORTAL_BRAND_LOGO_ACCEPT_TYPES)[number];
export const PORTAL_BRAND_LOGO_MAX_DECODED_BYTES = 64 * 1024;
export const PORTAL_BRAND_MIN_CONTRAST = SIGN_BRAND_MIN_CONTRAST_ON_WHITE;
export const PORTAL_BRAND_DEFAULT_ACCENT = SIGN_BRAND_DEFAULT_ACCENT;

// Case-insensitive MIME prefix for fail-closed public display; uploads normalize lowercase for server zProjectPortalBrandLogo.
const SAFE_PORTAL_LOGO_DATA_URI_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;

/** Fail-closed guard for public portal brand logos: only base64 PNG, JPEG, or WebP data URIs within 64 KB. */
export function isSafePortalBrandLogo(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!SAFE_PORTAL_LOGO_DATA_URI_RE.test(value)) return false;
  return new TextEncoder().encode(value).length <= PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES;
}

/** Validates and normalizes a #RRGGBB portal brand accent color; returns null if invalid. */
export function normalizePortalBrandAccent(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return PROJECT_PORTAL_BRAND_ACCENT_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** Inline CSS custom property binding (--portal-brand-accent) for validated #RRGGBB accents only. */
export function portalBrandAccentStyle(accent: string | null | undefined): CSSProperties | undefined {
  const normalized = normalizePortalBrandAccent(accent);
  if (!normalized) return undefined;
  return { ['--portal-brand-accent' as string]: normalized } as CSSProperties;
}

/** WCAG 2.x contrast ratio of a #RRGGBB accent against white; returns 0 for invalid hex. */
export function portalBrandAccentContrast(hex: string): number {
  const normalized = normalizePortalBrandAccent(hex);
  if (!normalized) return 0;
  return signBrandContrastRatioOnWhite(normalized);
}

/** Returns true when a valid #RRGGBB accent falls below the WCAG AA 4.5:1 contrast threshold on white. */
export function isPortalBrandAccentLowContrast(hex: string): boolean {
  const normalized = normalizePortalBrandAccent(hex);
  if (!normalized) return false;
  return portalBrandAccentContrast(normalized) < PORTAL_BRAND_MIN_CONTRAST;
}

export type PortalLogoValidationError = 'svg' | 'type' | 'tooLarge' | 'unreadable';

export function validatePortalLogoFile(file: {
  type?: string | null;
  name?: string | null;
  size?: number | null;
}): { ok: true; mime: PortalBrandLogoAcceptType } | { ok: false; reason: Exclude<PortalLogoValidationError, 'unreadable'> } {
  const mime = (file.type ?? '').trim().toLowerCase();
  const name = (file.name ?? '').trim().toLowerCase();
  if (mime === 'image/svg+xml' || name.endsWith('.svg') || name.endsWith('.svgz')) {
    return { ok: false, reason: 'svg' };
  }
  let resolvedMime: PortalBrandLogoAcceptType | null = null;
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') {
    resolvedMime = mime;
  } else if (!mime) {
    if (name.endsWith('.png')) resolvedMime = 'image/png';
    else if (name.endsWith('.jpg') || name.endsWith('.jpeg')) resolvedMime = 'image/jpeg';
    else if (name.endsWith('.webp')) resolvedMime = 'image/webp';
  }
  if (!resolvedMime) {
    return { ok: false, reason: 'type' };
  }
  if (typeof file.size === 'number' && file.size > PORTAL_BRAND_LOGO_MAX_DECODED_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }
  return { ok: true, mime: resolvedMime };
}

export async function readPortalLogoFileAsDataUrl(
  file: File,
): Promise<{ ok: true; dataUrl: string } | { ok: false; reason: PortalLogoValidationError }> {
  const checked = validatePortalLogoFile(file);
  if (!checked.ok) return checked;

  const rawDataUrl = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
  if (!rawDataUrl) {
    return { ok: false, reason: 'unreadable' };
  }

  const normalizedDataUrl = rawDataUrl.replace(
    /^data:image\/(png|jpeg|webp);base64,/i,
    (prefix) => prefix.toLowerCase(),
  );
  if (new TextEncoder().encode(normalizedDataUrl).length > PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }
  const parsed = zProjectPortalBrandLogo.safeParse(normalizedDataUrl);
  if (!parsed.success) {
    return { ok: false, reason: 'type' };
  }
  return { ok: true, dataUrl: parsed.data };
}

export type PortalDeliverableApprovalFilter = 'all' | 'approved' | 'changes_requested' | 'awaiting';

export interface PortalPublicApprovalSummary {
  total: number;
  approved: number;
  changesRequested: number;
  awaiting: number;
}

export function resolvePortalTaskEffectiveVerdict(
  task: ProjectPortalPublicTask,
  feedback: readonly ProjectPortalPublicFeedback[] = [],
): ProjectPortalFeedbackVerdict | null {
  if (task.latestVerdict === 'approved' || task.latestVerdict === 'changes_requested') {
    return task.latestVerdict;
  }
  for (const item of feedback) {
    if (item.portalTaskId !== task.id) continue;
    if (item.verdict === 'approved' || item.verdict === 'changes_requested') {
      return item.verdict;
    }
  }
  return task.latestVerdict ?? null;
}

export function summarizePortalPublicApprovals(
  tasks: readonly ProjectPortalPublicTask[],
  feedback: readonly ProjectPortalPublicFeedback[] = [],
): PortalPublicApprovalSummary {
  let approved = 0;
  let changesRequested = 0;
  let awaiting = 0;
  for (const task of tasks) {
    const effective = resolvePortalTaskEffectiveVerdict(task, feedback);
    if (effective === 'approved') {
      approved += 1;
    } else if (effective === 'changes_requested') {
      changesRequested += 1;
    } else {
      awaiting += 1;
    }
  }
  return {
    total: tasks.length,
    approved,
    changesRequested,
    awaiting,
  };
}

export function matchesPortalApprovalFilter(
  task: ProjectPortalPublicTask,
  filter: PortalDeliverableApprovalFilter,
  feedback: readonly ProjectPortalPublicFeedback[] = [],
): boolean {
  if (filter === 'all') return true;
  const effective = resolvePortalTaskEffectiveVerdict(task, feedback);
  if (filter === 'approved') return effective === 'approved';
  if (filter === 'changes_requested') return effective === 'changes_requested';
  return effective !== 'approved' && effective !== 'changes_requested';
}

const PORTAL_HANDOVER_TITLE_RE =
  /(gói bàn giao|bàn giao chu kỳ|bàn giao dự án|báo cáo bàn giao|handover pack|client handover|retainer cycle handover|retainer handover)/i;
const PORTAL_HANDOVER_BODY_RE =
  /(^|\n)#\s+(gói bàn giao|báo cáo bàn giao|handover pack|retainer cycle handover|retainer handover)/im;

/** Identifies published Client Handover Pack updates so the public Client Portal can highlight them cleanly. */
export function isPortalHandoverUpdate(update: Pick<ProjectPortalPublicUpdate, 'title' | 'bodyMd'>): boolean {
  return PORTAL_HANDOVER_TITLE_RE.test(update.title) || PORTAL_HANDOVER_BODY_RE.test(update.bodyMd);
}

// --- Wave 32B Slice 2 (#10330): Client Portal Document Request Upload & Pre-Validation ---

export const PORTAL_DOC_REQUEST_ALLOWED_EXTENSIONS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.docx',
  '.xlsx',
  '.csv',
  '.txt',
  '.zip',
] as const;

export const PORTAL_DOC_REQUEST_BLOCKED_EXTENSIONS = [
  '.svg',
  '.svgz',
  '.html',
  '.htm',
  '.xhtml',
  '.xml',
] as const;

export const PORTAL_DOC_REQUEST_ACCEPT_ATTR = PORTAL_DOC_REQUEST_ALLOWED_EXTENSIONS.join(',');

const PORTAL_DOC_REQUEST_ALLOWED_EXT_SET = new Set<string>(PORTAL_DOC_REQUEST_ALLOWED_EXTENSIONS);
const PORTAL_DOC_REQUEST_BLOCKED_EXT_SET = new Set<string>(PORTAL_DOC_REQUEST_BLOCKED_EXTENSIONS);
const PORTAL_DOC_REQUEST_ALLOWED_MIME_SET = new Set<string>(PROJECT_PORTAL_DOC_REQUEST_ALLOWED_MIMES);
const PORTAL_DOC_REQUEST_BLOCKED_MIME_SET = new Set<string>([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
]);
const PORTAL_DOC_REQUEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeFileMime(rawType: string | null | undefined): string {
  return (rawType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function extractLowerDotExtension(rawName: string | null | undefined): string {
  const trimmed = (rawName ?? '').trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot).toLowerCase();
}

function isBrowserAliasMimeForExtension(mime: string, ext: string): boolean {
  if (ext === '.zip' && (mime === 'application/x-zip-compressed' || mime === 'multipart/x-zip')) {
    return true;
  }
  if (ext === '.csv' && (mime === 'application/vnd.ms-excel' || mime === 'application/csv')) {
    return true;
  }
  if ((ext === '.jpg' || ext === '.jpeg') && mime === 'image/jpg') {
    return true;
  }
  return false;
}

export type PortalDocRequestFileValidationReason =
  | 'empty'
  | 'tooLarge'
  | 'blockedExtension'
  | 'unsupportedType';

export type PortalDocRequestFileValidationResult =
  | { ok: true }
  | { ok: false; reason: PortalDocRequestFileValidationReason };

/**
 * Client-side pre-validation matching Wave 32B S1 server enforcement:
 * <= 10 MiB, allowlist (.pdf, .png, .jpg, .jpeg, .webp, .docx, .xlsx, .csv, .txt, .zip),
 * and explicit security rejection of .svg, .svgz, .html, .htm, .xhtml, and .xml.
 */
export function validatePortalDocRequestFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): PortalDocRequestFileValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }

  const ext = extractLowerDotExtension(file.name);
  const mime = normalizeFileMime(file.type);

  if (PORTAL_DOC_REQUEST_BLOCKED_EXT_SET.has(ext) || PORTAL_DOC_REQUEST_BLOCKED_MIME_SET.has(mime)) {
    return { ok: false, reason: 'blockedExtension' };
  }

  if (ext) {
    if (!PORTAL_DOC_REQUEST_ALLOWED_EXT_SET.has(ext)) {
      return { ok: false, reason: 'unsupportedType' };
    }
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      !PORTAL_DOC_REQUEST_ALLOWED_MIME_SET.has(mime) &&
      !isBrowserAliasMimeForExtension(mime, ext)
    ) {
      return { ok: false, reason: 'unsupportedType' };
    }
    return { ok: true };
  }

  if (mime && PORTAL_DOC_REQUEST_ALLOWED_MIME_SET.has(mime)) {
    return { ok: true };
  }

  return { ok: false, reason: 'unsupportedType' };
}

export interface PortalDocRequestsSummary {
  total: number;
  requested: number;
  uploaded: number;
  accepted: number;
  reuploadRequested: number;
  pendingClient: number;
}

export function summarizePortalDocRequests(
  requests: ReadonlyArray<Pick<ProjectPortalPublicDocumentRequest, 'status'>>,
): PortalDocRequestsSummary {
  let requested = 0;
  let uploaded = 0;
  let accepted = 0;
  let reuploadRequested = 0;
  for (const item of requests) {
    if (item.status === 'requested') requested += 1;
    else if (item.status === 'uploaded') uploaded += 1;
    else if (item.status === 'accepted') accepted += 1;
    else if (item.status === 'reupload_requested') reuploadRequested += 1;
  }
  return {
    total: requests.length,
    requested,
    uploaded,
    accepted,
    reuploadRequested,
    pendingClient: requested + reuploadRequested,
  };
}

export type ProjectPortalDocRequestUploadActionResult =
  | { kind: 'ok'; documentRequest: ProjectPortalPublicDocumentRequest }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'rateLimited' }
  | { kind: 'tooLarge' }
  | { kind: 'unsupportedType' }
  | { kind: 'conflict'; code?: string; message: string }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Uploads a client document for a specific portal document request.
 * Security contract (Wave 32B S1):
 * - POST /api/projects/portal/document-request/upload
 * - Portal token travels ONLY in x-portal-token header (never in URL query or FormData).
 * - Optional OTP session travels in x-ludy-portal-session header.
 * - FormData contains requestId, file, and optional uploaderName; no manual Content-Type header.
 * - Referrer-Policy: no-referrer.
 */
export async function uploadPortalDocumentRequest(
  input: {
    token: string;
    requestId: string;
    file: File;
    uploaderName?: string | null | undefined;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalDocRequestUploadActionResult> {
  const token = input.token.trim();
  const requestId = input.requestId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !PORTAL_DOC_REQUEST_UUID_RE.test(requestId)) {
    return { kind: 'invalidLink' };
  }

  const checked = validatePortalDocRequestFile(input.file);
  if (!checked.ok) {
    if (checked.reason === 'tooLarge') return { kind: 'tooLarge' };
    if (checked.reason === 'blockedExtension' || checked.reason === 'unsupportedType') {
      return { kind: 'unsupportedType' };
    }
    return { kind: 'validationError', code: 'NO_FILE', message: 'Empty file' };
  }

  const trimmedUploaderName = (input.uploaderName ?? '').trim();
  if (trimmedUploaderName.length > PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: 'Uploader name is too long',
    };
  }

  const headers: Record<string, string> = {
    [PORTAL_TOKEN_HEADER]: token,
  };
  const resolvedSessionToken = (input.sessionToken ?? '').trim() || loadPortalSessionToken(token);
  if (resolvedSessionToken) {
    headers[PORTAL_SESSION_HEADER] = resolvedSessionToken;
  }

  const form = new FormData();
  form.append('requestId', requestId);
  form.append('file', input.file, input.file.name || 'document');
  if (trimmedUploaderName) {
    form.append('uploaderName', trimmedUploaderName);
  }

  const res = await doFetch(apiUrl('/api/projects/portal/document-request/upload'), {
    method: 'POST',
    headers,
    body: form,
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'conflict',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Document request can no longer accept uploads',
    };
  }
  if (res.status === 413) {
    return { kind: 'tooLarge' };
  }
  if (res.status === 415) {
    return { kind: 'unsupportedType' };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid document upload',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalDocumentRequestUploadResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid upload response' };
  }
  return { kind: 'ok', documentRequest: parsed.data.documentRequest };
}

export interface ProjectPortalChangeOrderSummary {
  total: number;
  pending: number;
  approved: number;
  declined: number;
}

export function summarizePortalChangeOrders(
  changeOrders: readonly ProjectPortalPublicChangeOrder[],
): ProjectPortalChangeOrderSummary {
  let pending = 0;
  let approved = 0;
  let declined = 0;
  for (const item of changeOrders) {
    if (item.status === 'sent') pending += 1;
    else if (item.status === 'approved' || item.status === 'applied') approved += 1;
    else if (item.status === 'declined') declined += 1;
  }
  return {
    total: changeOrders.length,
    pending,
    approved,
    declined,
  };
}

export type ProjectPortalChangeOrderDecideActionResult =
  | { kind: 'ok'; changeOrder: ProjectPortalPublicChangeOrder }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'rateLimited' }
  | { kind: 'conflict'; code?: string; message: string }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Submits a client approval or decline decision for a specific portal change order.
 * Security contract (Wave 33B S1/S2):
 * - POST /api/projects/portal/change-order/decide
 * - Portal token travels ONLY in x-portal-token header (never in URL query or JSON body).
 * - Optional OTP session travels in x-ludy-portal-session header.
 * - Referrer-Policy: no-referrer.
 */
export async function decidePortalChangeOrder(
  input: {
    token: string;
    changeOrderId: string;
    decision: ProjectChangeOrderDecision;
    decidedByName: string;
    decisionNote?: string | null | undefined;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalChangeOrderDecideActionResult> {
  const token = input.token.trim();
  const changeOrderId = input.changeOrderId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !PORTAL_DOC_REQUEST_UUID_RE.test(changeOrderId)) {
    return { kind: 'invalidLink' };
  }

  const trimmedName = input.decidedByName.trim();
  if (!trimmedName || trimmedName.length > PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid signer name' };
  }

  const trimmedNote = (input.decisionNote ?? '').trim();
  if (trimmedNote.length > PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Decision note is too long' };
  }

  const parsedPayload = zProjectPortalChangeOrderDecideInput.safeParse({
    changeOrderId,
    decision: input.decision,
    decidedByName: trimmedName,
    ...(trimmedNote ? { decisionNote: trimmedNote } : {}),
  });
  if (!parsedPayload.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedPayload.error.issues[0]?.message ?? 'Invalid change order decision input',
    };
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [PORTAL_TOKEN_HEADER]: token,
  };
  const resolvedSessionToken = (input.sessionToken ?? '').trim() || loadPortalSessionToken(token);
  if (resolvedSessionToken) {
    headers[PORTAL_SESSION_HEADER] = resolvedSessionToken;
  }

  const res = await doFetch(apiUrl('/api/projects/portal/change-order/decide'), {
    method: 'POST',
    headers,
    body: JSON.stringify(parsedPayload.data),
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'conflict',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Change order has already been decided',
    };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid change order decision',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalChangeOrderDecideResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid change order decision response' };
  }
  return { kind: 'ok', changeOrder: parsed.data.changeOrder };
}

/**
 * Returns a safe https:// URL string for external payment links on the public portal,
 * rejecting http:, javascript:, data:, relative, or malformed URLs.
 */
export function safePortalHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Converts a decimal-string money amount into a canonical clipboard transfer amount
 * without JS floating-point math. VND returns an integer string (e.g. '15000000');
 * non-VND returns a 2-decimal string (e.g. '125.50').
 */
export function canonicalPortalCopyAmount(rawAmount: string, currency: string): string {
  try {
    const dec = money(rawAmount);
    if (!dec.isFinite() || dec.lessThanOrEqualTo(0)) return '0';
    if (currency.trim().toUpperCase() === 'VND') {
      return dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    }
    return dec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  } catch {
    return '0';
  }
}

export type ProjectPortalCsatSubmitActionResult =
  | { kind: 'ok'; rating: ProjectPortalPublicCsatRating }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'disabled' }
  | { kind: 'alreadySubmitted'; code?: string; message: string }
  | { kind: 'limitReached'; code?: string; message: string }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Submits a client handover/milestone/project CSAT rating on the public Client Portal.
 * Security contract (Wave 35A S1/S2):
 * - POST /api/projects/portal/csat
 * - Portal token travels ONLY in x-portal-token header (never in URL query or JSON body).
 * - Optional OTP session travels in x-ludy-portal-session header.
 * - allowTestimonialUse is forced false whenever rating <= 3.
 * - Referrer-Policy: no-referrer.
 */
export async function submitProjectPortalCsat(
  input: {
    token: string;
    targetKind: ProjectPortalCsatTargetKind;
    targetId: string;
    rating: number;
    authorName: string;
    note?: string | null | undefined;
    allowTestimonialUse?: boolean | undefined;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalCsatSubmitActionResult> {
  const token = input.token.trim();
  const targetId = input.targetId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !PORTAL_DOC_REQUEST_UUID_RE.test(targetId)) {
    return { kind: 'invalidLink' };
  }

  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid CSAT rating' };
  }

  const trimmedAuthor = input.authorName.trim();
  if (!trimmedAuthor || trimmedAuthor.length > PROJECT_PORTAL_CSAT_AUTHOR_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid author name' };
  }

  const trimmedNote = (input.note ?? '').trim();
  if (trimmedNote.length > PROJECT_PORTAL_CSAT_NOTE_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'CSAT note is too long' };
  }

  const allowTestimonialUse = input.rating >= 4 ? Boolean(input.allowTestimonialUse) : false;

  const parsedPayload = zProjectPortalCsatSubmitInput.safeParse({
    targetKind: input.targetKind,
    targetId,
    rating: input.rating,
    authorName: trimmedAuthor,
    ...(trimmedNote ? { note: trimmedNote } : {}),
    allowTestimonialUse,
  });
  if (!parsedPayload.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedPayload.error.issues[0]?.message ?? 'Invalid CSAT input',
    };
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [PORTAL_TOKEN_HEADER]: token,
  };
  const resolvedSessionToken = (input.sessionToken ?? '').trim() || loadPortalSessionToken(token);
  if (resolvedSessionToken) {
    headers[PORTAL_SESSION_HEADER] = resolvedSessionToken;
  }

  const res = await doFetch(apiUrl('/api/projects/portal/csat'), {
    method: 'POST',
    headers,
    body: JSON.stringify(parsedPayload.data),
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 403) {
    return { kind: 'disabled' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'alreadySubmitted',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Rating already submitted',
    };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    if (err.code === 'CSAT_LIMIT_REACHED') {
      return {
        kind: 'limitReached',
        code: err.code,
        message: err.message ?? 'Rating limit reached',
      };
    }
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid CSAT rating',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalCsatSubmitResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid CSAT response' };
  }
  return { kind: 'ok', rating: parsed.data.rating };
}

// --- Wave 37C Slice 2 (#11968): Public Client Portal Warranty Defect & Photo Intake ---

export const PORTAL_DEFECT_PHOTO_ALLOWED_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.pdf',
] as const;

export const PORTAL_DEFECT_PHOTO_ACCEPT_ATTR = PORTAL_DEFECT_PHOTO_ALLOWED_EXTENSIONS.join(',');

const PORTAL_DEFECT_PHOTO_ALLOWED_EXT_SET = new Set<string>(PORTAL_DEFECT_PHOTO_ALLOWED_EXTENSIONS);
const PORTAL_DEFECT_PHOTO_ALLOWED_MIME_SET = new Set<string>(PROJECT_SNAG_PHOTO_ALLOWED_MIMES);

/**
 * Client-side pre-validation matching Wave 37C S1 server enforcement:
 * <= 10 MiB, PNG/JPEG/WebP/PDF only, explicitly rejecting SVG/HTML/XML.
 */
export function validatePortalDefectPhotoFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): PortalDocRequestFileValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_SNAG_PHOTO_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }

  const ext = extractLowerDotExtension(file.name);
  const mime = normalizeFileMime(file.type);

  if (PORTAL_DOC_REQUEST_BLOCKED_EXT_SET.has(ext) || PORTAL_DOC_REQUEST_BLOCKED_MIME_SET.has(mime)) {
    return { ok: false, reason: 'blockedExtension' };
  }

  if (ext) {
    if (!PORTAL_DEFECT_PHOTO_ALLOWED_EXT_SET.has(ext)) {
      return { ok: false, reason: 'unsupportedType' };
    }
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      !PORTAL_DEFECT_PHOTO_ALLOWED_MIME_SET.has(mime) &&
      !isBrowserAliasMimeForExtension(mime, ext)
    ) {
      return { ok: false, reason: 'unsupportedType' };
    }
    return { ok: true };
  }

  if (mime && PORTAL_DEFECT_PHOTO_ALLOWED_MIME_SET.has(mime)) {
    return { ok: true };
  }

  return { ok: false, reason: 'unsupportedType' };
}

export type ProjectPortalDefectSubmitActionResult =
  | { kind: 'ok'; defectTicket: ProjectPortalPublicDefectTicket }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'disabled' }
  | { kind: 'warrantyNotFound'; code?: string; message: string }
  | { kind: 'limitReached'; code?: string; message: string }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Submits a client warranty defect ticket on the public Client Portal.
 * Security contract (Wave 37C S1/S2):
 * - POST /api/projects/portal/defect
 * - Portal token travels ONLY in x-portal-token header (never in URL query or JSON body).
 * - Optional OTP session travels in x-ludy-portal-session header.
 * - Referrer-Policy: no-referrer.
 */
export async function submitPortalDefect(
  input: {
    token: string;
    title: string;
    description?: string | null | undefined;
    location?: string | null | undefined;
    severity: ProjectSnagSeverity;
    warrantyId?: string | null | undefined;
    reporterName: string;
    reporterContact?: string | null | undefined;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalDefectSubmitActionResult> {
  const token = input.token.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalidLink' };
  }

  const trimmedTitle = input.title.trim();
  if (!trimmedTitle || trimmedTitle.length > PROJECT_SNAG_TITLE_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid defect title' };
  }

  const trimmedReporterName = input.reporterName.trim();
  if (!trimmedReporterName || trimmedReporterName.length > PROJECT_SNAG_REPORTER_NAME_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid reporter name' };
  }

  const trimmedDescription = (input.description ?? '').trim();
  if (trimmedDescription.length > PROJECT_SNAG_DESCRIPTION_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Description is too long' };
  }

  const trimmedLocation = (input.location ?? '').trim();
  if (trimmedLocation.length > PROJECT_SNAG_LOCATION_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Location is too long' };
  }

  const trimmedContact = (input.reporterContact ?? '').trim();
  if (trimmedContact.length > PROJECT_SNAG_REPORTER_CONTACT_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Contact is too long' };
  }

  const trimmedWarrantyId = (input.warrantyId ?? '').trim();
  if (trimmedWarrantyId && !PORTAL_DOC_REQUEST_UUID_RE.test(trimmedWarrantyId)) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid warranty selection' };
  }

  const parsedPayload = zProjectPortalDefectSubmitInput.safeParse({
    title: trimmedTitle,
    severity: input.severity,
    reporterName: trimmedReporterName,
    ...(trimmedDescription ? { description: trimmedDescription } : {}),
    ...(trimmedLocation ? { location: trimmedLocation } : {}),
    ...(trimmedContact ? { reporterContact: trimmedContact } : {}),
    ...(trimmedWarrantyId ? { warrantyId: trimmedWarrantyId } : {}),
  });
  if (!parsedPayload.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedPayload.error.issues[0]?.message ?? 'Invalid defect input',
    };
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [PORTAL_TOKEN_HEADER]: token,
  };
  const resolvedSessionToken = (input.sessionToken ?? '').trim() || loadPortalSessionToken(token);
  if (resolvedSessionToken) {
    headers[PORTAL_SESSION_HEADER] = resolvedSessionToken;
  }

  const res = await doFetch(apiUrl('/api/projects/portal/defect'), {
    method: 'POST',
    headers,
    body: JSON.stringify(parsedPayload.data),
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 403) {
    return { kind: 'disabled' };
  }
  if (res.status === 404) {
    const err = await readErrorField(res);
    if (err.code === 'PROJECT_WARRANTY_NOT_FOUND') {
      return {
        kind: 'warrantyNotFound',
        code: err.code,
        message: err.message ?? 'Warranty not found',
      };
    }
    return { kind: 'invalidLink' };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    if (err.code === 'PORTAL_DEFECT_LIMIT_REACHED') {
      return {
        kind: 'limitReached',
        code: err.code,
        message: err.message ?? 'Defect ticket limit reached',
      };
    }
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid defect input',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalDefectSubmitResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid defect response' };
  }
  return { kind: 'ok', defectTicket: parsed.data.defectTicket };
}

export type ProjectPortalDefectPhotoUploadActionResult =
  | { kind: 'ok'; defectTicket: ProjectPortalPublicDefectTicket }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'disabled' }
  | { kind: 'alreadyUploaded'; code?: string; message: string }
  | { kind: 'tooLarge' }
  | { kind: 'unsupportedType' }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Uploads a photo/PDF attachment for a portal warranty defect ticket.
 * Security contract (Wave 37C S1/S2):
 * - POST /api/projects/portal/defect/photo
 * - Portal token travels ONLY in x-portal-token header (never in URL query or FormData).
 * - Optional OTP session travels in x-ludy-portal-session header.
 * - FormData contains snagId and file; no manual Content-Type header.
 * - Referrer-Policy: no-referrer.
 */
export async function uploadPortalDefectPhoto(
  input: {
    token: string;
    snagId: string;
    file: File;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalDefectPhotoUploadActionResult> {
  const token = input.token.trim();
  const snagId = input.snagId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !PORTAL_DOC_REQUEST_UUID_RE.test(snagId)) {
    return { kind: 'invalidLink' };
  }

  const checked = validatePortalDefectPhotoFile(input.file);
  if (!checked.ok) {
    if (checked.reason === 'tooLarge') return { kind: 'tooLarge' };
    if (checked.reason === 'blockedExtension' || checked.reason === 'unsupportedType') {
      return { kind: 'unsupportedType' };
    }
    return { kind: 'validationError', code: 'NO_FILE', message: 'Empty file' };
  }

  const headers: Record<string, string> = {
    [PORTAL_TOKEN_HEADER]: token,
  };
  const resolvedSessionToken = (input.sessionToken ?? '').trim() || loadPortalSessionToken(token);
  if (resolvedSessionToken) {
    headers[PORTAL_SESSION_HEADER] = resolvedSessionToken;
  }

  const formData = new FormData();
  formData.append('snagId', snagId);
  formData.append('file', input.file, input.file.name || 'defect-photo');

  const res = await doFetch(apiUrl('/api/projects/portal/defect/photo'), {
    method: 'POST',
    headers,
    body: formData,
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 403) {
    return { kind: 'disabled' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'alreadyUploaded',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Photo already uploaded for this defect ticket',
    };
  }
  if (res.status === 413) {
    return { kind: 'tooLarge' };
  }
  if (res.status === 415) {
    return { kind: 'unsupportedType' };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid photo upload',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalDefectSubmitResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid defect photo response' };
  }
  return { kind: 'ok', defectTicket: parsed.data.defectTicket };
}
