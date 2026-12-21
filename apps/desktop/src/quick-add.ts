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

// How much of the tags field is read: far above what 20 tags of 40 characters need, small enough for a giant paste (#11443).
const TAGS_SCAN_MAX = 20_000;

// Controls, lone surrogates (the `u` flag never matches half of a valid pair), BiDi marks, line and paragraph separators,
// and characters that render as nothing. The visible \p{Cf} signs (such as U+0600) are not listed on purpose.
const UNSAFE_CHAR_RE =
  /[\p{Cc}\p{Cs}\u034F\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u;
const UNSAFE_CHARS_RE = new RegExp(UNSAFE_CHAR_RE.source, 'gu');
// A zero-width joiner stays only between two emoji, where removing it would split one visible symbol into several.
const EMOJI_JOINER_RE = /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})/uy;

// Unicode's stream-safe limit (UAX #15): real text never stacks more than 30 marks, and NFC is quadratic on a longer run.
const LONG_MARK_RUN_RE = /(\p{M}{30})\p{M}+/gu;
const IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\s]/gu;

function hasControlOrInvisibleChar(value: string): boolean {
  return UNSAFE_CHAR_RE.test(value);
}

function stripUnsafeChars(value: string): string {
  return value.replace(UNSAFE_CHARS_RE, '');
}

function isEmojiJoiner(value: string, offset: number): boolean {
  EMOJI_JOINER_RE.lastIndex = offset;
  return EMOJI_JOINER_RE.test(value);
}

/** Cleans multiline text: line ends become \n, tabs and emoji joiners stay, other unsafe characters go, then NFC. */
function cleanText(value: string): string {
  return value
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(UNSAFE_CHARS_RE, (char, offset: number, whole: string) =>
      char === '\n' || char === '\t' || (char === '\u200D' && isEmojiJoiner(whole, offset)) ? char : '',
    )
    .replace(LONG_MARK_RUN_RE, '$1')
    .normalize('NFC')
    .trim();
}

/**
 * Reads each key of an untrusted object exactly once, so a getter cannot answer one value to the check and another to the
 * use. Returns null for a non-object, an array, or a property that throws.
 */
function snapshot<K extends string>(source: unknown, keys: readonly K[]): Record<K, unknown> | null {
  try {
    if (source === null || typeof source !== 'object' || Array.isArray(source)) return null;
    const out = {} as Record<K, unknown>;
    for (const key of keys) out[key] = (source as Record<string, unknown>)[key];
    return out;
  } catch {
    return null;
  }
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

// The bearer token goes to this address, so plain http is only for a server on this same machine.
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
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
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) ||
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

function resolveSessionBaseUrl(session: Record<'apiUrl' | 'ludyUrl', unknown>): string | null {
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
  const scanEnd = Math.min(raw.length, TAGS_SCAN_MAX);
  let start = 0;
  while (start < scanEnd) {
    const comma = raw.indexOf(',', start);
    const end = comma === -1 ? raw.length : comma;
    // A tag cut by the scan limit is dropped, never saved in part.
    if (end > scanEnd) break;
    const part = raw.slice(start, end);
    start = end + 1;
    const clean = stripUnsafeChars(part)
      .replace(LONG_MARK_RUN_RE, '$1')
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
export function validateQuickAddDraft(input: QuickAddInput): ValidatedQuickAdd {
  const draft = snapshot(input, ['kind', 'title', 'body', 'tags', 'dueOn', 'dueTime', 'timeZone']);
  if (draft === null) {
    return { ok: false, error: 'Dữ liệu lưu nhanh không hợp lệ.' };
  }
  if (draft.kind !== 'note' && draft.kind !== 'todo') {
    return { ok: false, error: 'Loại mục lưu nhanh không hợp lệ.' };
  }
  if (typeof draft.title !== 'string') {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  const title = cleanText(draft.title).replace(/\s+/g, ' ');
  const titleLen = countCodePoints(title);
  if (title.replace(IGNORABLE_RE, '') === '') {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  if (titleLen > QUICK_ADD_TITLE_MAX) {
    return { ok: false, error: `Tiêu đề tối đa ${QUICK_ADD_TITLE_MAX} ký tự.` };
  }

  if (draft.body !== undefined && typeof draft.body !== 'string') {
    return { ok: false, error: 'Nội dung không hợp lệ.' };
  }
  const rawText = cleanText(draft.body ?? '');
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
  if (draft.dueOn !== undefined && draft.dueOn !== null && typeof draft.dueOn !== 'string') {
    return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (draft.dueTime !== undefined && draft.dueTime !== null && typeof draft.dueTime !== 'string') {
    return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  let timeZone: string | undefined;
  if (draft.timeZone !== undefined) {
    if (typeof draft.timeZone !== 'string' || draft.timeZone.length > 64 || hasControlOrInvisibleChar(draft.timeZone)) {
      return { ok: false, error: 'Múi giờ không hợp lệ.' };
    }
    const trimmedTz = draft.timeZone.trim();
    if (trimmedTz.length > 0) {
      if (/\s/.test(trimmedTz) || !isValidTimeZone(trimmedTz)) {
        return { ok: false, error: 'Múi giờ không hợp lệ.' };
      }
      timeZone = trimmedTz;
    }
  }
  if (typeof draft.dueOn === 'string' && hasControlOrInvisibleChar(draft.dueOn)) {
    return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (typeof draft.dueTime === 'string' && hasControlOrInvisibleChar(draft.dueTime)) {
    return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  const dueOnRaw = typeof draft.dueOn === 'string' ? draft.dueOn.trim() : '';
  const dueTimeRaw = typeof draft.dueTime === 'string' ? draft.dueTime.trim() : '';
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

const BAD_ANSWER = 'Máy chủ Ludy trả lời không đúng dạng. Hãy mở Ludy kiểm tra trước khi lưu lại.';

// The server answered 2xx here, so the item may be saved: ask for a look before a second save instead of a blind retry.
function savedResult(kind: QuickAddKind, rawId: unknown): QuickAddSubmitResult {
  const id = typeof rawId === 'string' ? stripUnsafeChars(rawId).trim() : '';
  if (id.length === 0) {
    return { ok: false, error: BAD_ANSWER };
  }
  return { ok: true, kind, id };
}

/** Submits a validated Quick Add note or to-do to the configured Ludy server. */
export async function submitQuickAdd(
  fetchImpl: FetchLike,
  session: QuickAddSession | null,
  draft: QuickAddInput,
): Promise<QuickAddSubmitResult> {
  if (session === null || typeof session !== 'object') {
    return { ok: false, error: 'Bạn chưa đăng nhập vào Ludy.' };
  }
  const sess = snapshot(session, ['ludyUrl', 'apiUrl', 'token', 'notesEnabled']);
  if (sess === null) {
    return { ok: false, error: 'Phiên đăng nhập không hợp lệ, hãy đăng nhập lại.' };
  }
  if (sess.notesEnabled !== true) {
    return { ok: false, error: 'Tài khoản hoặc phiên đăng nhập hiện tại chưa bật quyền Lưu nhanh ghi chú (hãy kết nối lại trong Cài đặt).' };
  }
  const token = validateSessionToken(sess.token);
  if (token === null) {
    return { ok: false, error: 'Phiên đăng nhập không hợp lệ, hãy đăng nhập lại.' };
  }
  const apiUrl = resolveSessionBaseUrl(sess);
  if (apiUrl === null) {
    return { ok: false, error: 'Địa chỉ máy chủ Ludy không hợp lệ.' };
  }
  const validated = validateQuickAddDraft(draft);
  if (!validated.ok) return { ok: false, error: validated.error };
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'Không kết nối được máy chủ Ludy. Hãy khởi động lại ứng dụng rồi thử lại.' };
  }

  try {
    if (validated.kind === 'note') {
      const res = await clipDesktopNote(fetchImpl, apiUrl, token, {
        title: validated.title,
        body: validated.body,
        tags: validated.tags,
      });
      return savedResult('note', res.noteId);
    }
    const res = await quickCaptureDesktopTodo(fetchImpl, apiUrl, token, {
      title: validated.title,
      details: validated.details,
      dueOn: validated.dueOn,
      dueTime: validated.dueTime,
      ...(validated.timeZone ? { timeZone: validated.timeZone } : {}),
    });
    return savedResult('todo', res.todoId);
  } catch (error: unknown) {
    if (error instanceof DesktopApiError) {
      // A 2xx answer server-api.ts could not read (no id, not JSON): the item may be saved too.
      if (error.code === 'BAD_RESPONSE') return { ok: false, error: BAD_ANSWER };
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
