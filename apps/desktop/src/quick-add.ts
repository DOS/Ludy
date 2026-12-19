// SPDX-License-Identifier: AGPL-3.0-only
// Quick Add validation and online submission (#4886, ADR-0059):
//   - No local offline persistence: drafts stay in memory only while the window is open.
//   - Sends only after explicit user submit via POST /api/rpc/notes/clip or /api/rpc/notes/todos/quickCapture.
import type { FetchLike } from './exchange.ts';
import { clipDesktopNote, DesktopApiError, quickCaptureDesktopTodo } from './server-api.ts';

export type QuickAddKind = 'note' | 'todo';

export const QUICK_ADD_TITLE_MAX = 200;
export const QUICK_ADD_BODY_MAX = 97_000;
export const QUICK_ADD_DETAILS_MAX = 4_000;
export const QUICK_ADD_TAG_MAX = 40;
export const QUICK_ADD_TAGS_MAX = 20;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isControlChar(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function isUnsafeMultilineControl(code: number): boolean {
  if (code === 0x09 || code === 0x0a) return false;
  return isControlChar(code);
}

function isBidiChar(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function isZeroWidthChar(code: number): boolean {
  return code === 0x200b || code === 0x200c || code === 0x200d || code === 0x2060 || code === 0xfeff;
}

function isUnsafeTagChar(code: number): boolean {
  return isControlChar(code) || isZeroWidthChar(code) || isBidiChar(code);
}

function isUnsafeTextChar(code: number): boolean {
  return isUnsafeMultilineControl(code) || isBidiChar(code);
}

function hasControlOrInvisibleChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isUnsafeTagChar(value.charCodeAt(i))) return true;
  }
  return false;
}

function stripChars(value: string, predicate: (code: number) => boolean): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (predicate(value.charCodeAt(i))) {
      if (i > start) out += value.slice(start, i);
      start = i + 1;
    }
  }
  if (start === 0) return value;
  return start < value.length ? out + value.slice(start) : out;
}

/** Counts Unicode code points (matching Array.from(value).length without allocating) for #10425 draft bounds. */
function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function isValidGregorianDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [, yearStr, monthStr, dayStr] = match;
  if (yearStr === undefined || monthStr === undefined || dayStr === undefined) return false;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (year < 100) probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function normalizeBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || hasControlOrInvisibleChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed) || trimmed.includes('?') || trimmed.includes('#')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.hostname.length === 0 ||
    parsed.origin === 'null' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function resolveSessionBaseUrl(session: QuickAddSession): string | null {
  if (session.apiUrl !== undefined && session.apiUrl !== null) {
    if (typeof session.apiUrl !== 'string') return null;
    if (session.apiUrl.trim().length > 0) {
      return normalizeBaseUrl(session.apiUrl);
    }
  }
  return normalizeBaseUrl(session.ludyUrl);
}

function validateSessionToken(raw: unknown): string | null {
  if (typeof raw !== 'string' || hasControlOrInvisibleChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return null;
  }
  return trimmed;
}

export interface QuickAddDraft {
  kind: QuickAddKind;
  title: string;
  body?: string;
  tags?: string;
}

export interface QuickAddTodoDraft extends QuickAddDraft {
  kind: 'todo';
  dueOn?: string | null;
  dueTime?: string | null;
  timeZone?: string;
}

export type QuickAddInput = QuickAddDraft | QuickAddTodoDraft;

export type ValidatedQuickAdd =
  | { ok: true; kind: 'note'; title: string; body: string; tags: string[] }
  | { ok: true; kind: 'todo'; title: string; details: string; dueOn: string | null; dueTime: string | null; timeZone?: string }
  | { ok: false; error: string };

/** Parses comma-separated tags into lowercase unique tags within server limits. */
export function parseQuickAddTags(raw: string): string[] {
  if (typeof raw !== 'string') return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = stripChars(part, isUnsafeTagChar)
      .trim()
      .replace(/^#+/, '')
      .trim()
      .normalize('NFC')
      .toLowerCase()
      .normalize('NFC');
    const len = countCodePoints(clean);
    if (len === 0 || len > QUICK_ADD_TAG_MAX || seen.has(clean)) continue;
    seen.add(clean);
    tags.push(clean);
    if (tags.length >= QUICK_ADD_TAGS_MAX) break;
  }
  return tags;
}

/** Validates user input before sending a note clip or quick to-do. */
export function validateQuickAddDraft(draft: QuickAddInput): ValidatedQuickAdd {
  if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
    return { ok: false, error: 'Dữ liệu lưu nhanh không hợp lệ.' };
  }
  if (draft.kind !== 'note' && draft.kind !== 'todo') {
    return { ok: false, error: 'Loại mục lưu nhanh không hợp lệ.' };
  }
  if (typeof draft.title !== 'string') {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  const title = stripChars(draft.title.replace(/\r\n?/g, '\n'), isUnsafeTextChar).replace(/\s+/g, ' ').trim();
  const titleLen = countCodePoints(title);
  if (titleLen === 0) {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  if (titleLen > QUICK_ADD_TITLE_MAX) {
    return { ok: false, error: `Tiêu đề tối đa ${QUICK_ADD_TITLE_MAX} ký tự.` };
  }

  if (draft.body !== undefined && typeof draft.body !== 'string') {
    return { ok: false, error: 'Nội dung không hợp lệ.' };
  }
  const rawText = stripChars((draft.body ?? '').replace(/\r\n?/g, '\n'), isUnsafeTextChar).trim();
  const rawTextLen = countCodePoints(rawText);
  if (draft.kind === 'note') {
    if (rawTextLen > QUICK_ADD_BODY_MAX) {
      return { ok: false, error: `Nội dung ghi chú tối đa ${QUICK_ADD_BODY_MAX} ký tự.` };
    }
    if (draft.tags !== undefined && typeof draft.tags !== 'string') {
      return { ok: false, error: 'Thẻ không hợp lệ.' };
    }
    const tags = parseQuickAddTags(draft.tags ?? '');
    return { ok: true, kind: 'note', title, body: rawText, tags };
  }

  if (rawTextLen > QUICK_ADD_DETAILS_MAX) {
    return { ok: false, error: `Chi tiết việc cần làm tối đa ${QUICK_ADD_DETAILS_MAX} ký tự.` };
  }
  const todoDraft = draft as QuickAddTodoDraft;
  if (todoDraft.dueOn !== undefined && todoDraft.dueOn !== null && typeof todoDraft.dueOn !== 'string') {
    return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (todoDraft.dueTime !== undefined && todoDraft.dueTime !== null && typeof todoDraft.dueTime !== 'string') {
    return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  let timeZone: string | undefined;
  if (todoDraft.timeZone !== undefined) {
    if (typeof todoDraft.timeZone !== 'string' || todoDraft.timeZone.length > 64 || hasControlOrInvisibleChar(todoDraft.timeZone)) {
      return { ok: false, error: 'Múi giờ không hợp lệ.' };
    }
    const trimmedTz = todoDraft.timeZone.trim();
    if (trimmedTz.length > 0) {
      if (/\s/.test(trimmedTz) || !isValidTimeZone(trimmedTz)) {
        return { ok: false, error: 'Múi giờ không hợp lệ.' };
      }
      timeZone = trimmedTz;
    }
  }
  if (typeof todoDraft.dueOn === 'string' && hasControlOrInvisibleChar(todoDraft.dueOn)) {
    return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (typeof todoDraft.dueTime === 'string' && hasControlOrInvisibleChar(todoDraft.dueTime)) {
    return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  const dueOnRaw = typeof todoDraft.dueOn === 'string' ? todoDraft.dueOn.trim() : '';
  const dueTimeRaw = typeof todoDraft.dueTime === 'string' ? todoDraft.dueTime.trim() : '';
  if (dueOnRaw.length > 0) {
    if (!DATE_RE.test(dueOnRaw)) {
      return { ok: false, error: 'Ngày hạn phải đúng định dạng YYYY-MM-DD.' };
    }
    if (!isValidGregorianDate(dueOnRaw)) {
      return { ok: false, error: 'Ngày hạn không hợp lệ.' };
    }
  }
  if (dueTimeRaw.length > 0) {
    if (dueOnRaw.length === 0) {
      return { ok: false, error: 'Hãy chọn ngày hạn trước khi đặt giờ hạn.' };
    }
    if (!TIME_RE.test(dueTimeRaw)) {
      return { ok: false, error: 'Giờ hạn phải đúng định dạng HH:MM.' };
    }
  }
  return {
    ok: true,
    kind: 'todo',
    title,
    details: rawText,
    dueOn: dueOnRaw.length > 0 ? dueOnRaw : null,
    dueTime: dueTimeRaw.length > 0 ? dueTimeRaw : null,
    ...(timeZone !== undefined ? { timeZone } : {}),
  };
}

export interface QuickAddSession {
  ludyUrl: string;
  apiUrl?: string | undefined;
  token: string;
  notesEnabled: boolean;
}

export type QuickAddSubmitResult =
  | { ok: true; kind: QuickAddKind; id: string }
  | { ok: false; error: string; unauthorized?: boolean };

/** Submits a validated Quick Add note or to-do to the configured Ludy server. */
export async function submitQuickAdd(
  fetchImpl: FetchLike,
  session: QuickAddSession | null,
  draft: QuickAddInput,
): Promise<QuickAddSubmitResult> {
  if (session === null || typeof session !== 'object' || Array.isArray(session)) {
    return { ok: false, error: 'Bạn chưa đăng nhập vào Ludy.' };
  }
  if (session.notesEnabled !== true) {
    return { ok: false, error: 'Tài khoản hoặc phiên đăng nhập hiện tại chưa bật quyền Lưu nhanh ghi chú (hãy kết nối lại trong Cài đặt).' };
  }
  const token = validateSessionToken(session.token);
  if (token === null) {
    return { ok: false, error: 'Phiên đăng nhập không hợp lệ, hãy đăng nhập lại.' };
  }
  const apiUrl = resolveSessionBaseUrl(session);
  if (apiUrl === null) {
    return { ok: false, error: 'Địa chỉ máy chủ Ludy không hợp lệ.' };
  }
  const validated = validateQuickAddDraft(draft);
  if (!validated.ok) return { ok: false, error: validated.error };

  try {
    if (validated.kind === 'note') {
      const res = await clipDesktopNote(fetchImpl, apiUrl, token, {
        title: validated.title,
        body: validated.body,
        tags: validated.tags,
      });
      return { ok: true, kind: 'note', id: res.noteId };
    }
    const res = await quickCaptureDesktopTodo(fetchImpl, apiUrl, token, {
      title: validated.title,
      details: validated.details,
      dueOn: validated.dueOn,
      dueTime: validated.dueTime,
      ...(validated.timeZone ? { timeZone: validated.timeZone } : {}),
    });
    return { ok: true, kind: 'todo', id: res.todoId };
  } catch (error: unknown) {
    if (error instanceof DesktopApiError) {
      if (error.status === 401) {
        return { ok: false, error: 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại.', unauthorized: true };
      }
      if (error.status === 403 || error.status === 404) {
        return { ok: false, error: 'Tổ chức hoặc phiên đăng nhập chưa bật mô-đun Ghi chú.' };
      }
      if (error.status === 429) {
        return { ok: false, error: 'Bạn gửi quá nhanh, hãy đợi một chút rồi thử lại.' };
      }
      if (error.status === 400 || error.status === 422) {
        return { ok: false, error: 'Dữ liệu chưa hợp lệ, hãy kiểm tra lại tiêu đề, nội dung hoặc ngày giờ.' };
      }
      if (error.status >= 500) {
        return { ok: false, error: 'Máy chủ Ludy đang bận hoặc gặp sự cố, hãy thử lại sau.' };
      }
      return { ok: false, error: 'Không lưu được vào Ludy, hãy thử lại sau.' };
    }
    return { ok: false, error: 'Không kết nối được máy chủ Ludy. Kiểm tra mạng rồi thử lại.' };
  }
}
