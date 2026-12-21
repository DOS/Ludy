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

const MAX_TAG_SCAN_SEGMENTS = 200;
const MAX_TAG_SCAN_CHARS = 16_384;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const LINE_BREAK_RE = /\r\n?|[\u2028\u2029]/g;
// Keep U+FE0F only immediately after an emoji base, U+200D only inside valid emoji ZWJ sequences,
// and Unicode Tag chars only inside valid U+1F3F4 emoji subdivision flag sequences; strip all stray occurrences.
const STRAY_EMOJI_VS_RE = /(?<!\p{Emoji})\uFE0F|(?<=[0-9#*])\uFE0F(?!\u20E3)/gu;
const NON_EMOJI_ZWJ_RE =
  /(?<!\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const VALID_EMOJI_TAG_OR_STRAY_TAG_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{1,30}\u{E007F})|[\u{E0000}-\u{E007F}]+/gu;
// Unicode's stream-safe limit (UAX #15): real text never stacks more than 30 marks, and NFC is quadratic on a longer run (#11443).
const LONG_MARK_RUN_RE = /(\p{M}{30})\p{M}+/gu;
const IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\s]/gu;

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

function isUnconditionalInvisibleOrFillerChar(code: number): boolean {
  return (
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x200b ||
    code === 0x200c ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0e) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

function isStrictInvisibleOrFillerChar(code: number): boolean {
  return (
    isUnconditionalInvisibleOrFillerChar(code) ||
    code === 0x200d ||
    code === 0xfe0f ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function isUnsafeStrictChar(code: number): boolean {
  return (
    isControlChar(code) ||
    code === 0x2028 ||
    code === 0x2029 ||
    isBidiChar(code) ||
    isStrictInvisibleOrFillerChar(code)
  );
}

function isUnsafeTagChar(code: number): boolean {
  return (
    isControlChar(code) ||
    code === 0x2028 ||
    code === 0x2029 ||
    isBidiChar(code) ||
    isUnconditionalInvisibleOrFillerChar(code)
  );
}

function isUnsafeTextChar(code: number): boolean {
  return isUnsafeMultilineControl(code) || isBidiChar(code) || isUnconditionalInvisibleOrFillerChar(code);
}

function stripStrayEmojiInvisibleChars(value: string): string {
  return value
    .replace(VALID_EMOJI_TAG_OR_STRAY_TAG_RE, (_match, validFlag: string | undefined) => validFlag ?? '')
    .replace(STRAY_EMOJI_VS_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '');
}

function sanitizeEmojiSafeText(value: string, predicate: (code: number) => boolean): string {
  return stripStrayEmojiInvisibleChars(stripCodePoints(value, predicate));
}

function hasControlOrInvisibleChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    let code = unit;
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (isUnsafeStrictChar(code)) return true;
  }
  return false;
}

function stripCodePoints(value: string, predicate: (code: number) => boolean): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    let code = unit;
    let width = 1;
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        width = 2;
      }
    }
    if (predicate(code)) {
      if (i > start) out += value.slice(start, i);
      start = i + width;
    }
    if (width === 2) {
      i += 1;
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

// The bearer token goes to this address, so plain http is only for a server on this same machine (#11443).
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

function resolveSessionBaseUrl(rawApiUrl: unknown, rawLudyUrl: unknown): string | null {
  if (rawApiUrl !== undefined && rawApiUrl !== null) {
    if (typeof rawApiUrl !== 'string' || hasControlOrInvisibleChar(rawApiUrl)) return null;
    if (rawApiUrl.trim().length > 0) {
      return normalizeBaseUrl(rawApiUrl);
    }
  }
  return normalizeBaseUrl(rawLudyUrl);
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
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  const truncated = raw.length > MAX_TAG_SCAN_CHARS;
  const source = truncated ? raw.slice(0, MAX_TAG_SCAN_CHARS + 1) : raw;
  let pos = 0;
  let segments = 0;
  while (pos <= source.length && segments < MAX_TAG_SCAN_SEGMENTS && tags.length < QUICK_ADD_TAGS_MAX) {
    const comma = source.indexOf(',', pos);
    if (comma === -1 && truncated) break;
    const partEnd = comma === -1 ? source.length : comma;
    segments += 1;
    if (partEnd > pos) {
      const strippedHash = sanitizeEmojiSafeText(source.slice(pos, partEnd), isUnsafeTagChar)
        .trim()
        .replace(/^(?:#(?!\uFE0F?\u20E3))+/, '');
      const clean = stripStrayEmojiInvisibleChars(strippedHash)
        .replace(LONG_MARK_RUN_RE, '$1')
        .trim()
        .normalize('NFC')
        .toLowerCase()
        .normalize('NFC');
      const len = countCodePoints(clean);
      if (len > 0 && len <= QUICK_ADD_TAG_MAX && clean.replace(IGNORABLE_RE, '') !== '' && !seen.has(clean)) {
        seen.add(clean);
        tags.push(clean);
      }
    }
    if (comma === -1) break;
    pos = comma + 1;
  }
  return tags;
}

/** Validates user input before sending a note clip or quick to-do. */
export function validateQuickAddDraft(draft: QuickAddInput): ValidatedQuickAdd {
  let rawKind: unknown;
  let rawTitle: unknown;
  let rawBody: unknown;
  let rawTags: unknown;
  let rawDueOn: unknown;
  let rawDueTime: unknown;
  let rawTimeZone: unknown;

  try {
    if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
      return { ok: false, error: 'Dữ liệu lưu nhanh không hợp lệ.' };
    }
    rawKind = draft.kind;
    if (rawKind !== 'note' && rawKind !== 'todo') {
      return { ok: false, error: 'Loại mục lưu nhanh không hợp lệ.' };
    }
    rawTitle = draft.title;
    rawBody = draft.body;
    if (rawKind === 'note') {
      rawTags = draft.tags;
    } else {
      const todoDraft = draft as QuickAddTodoDraft;
      rawDueOn = todoDraft.dueOn;
      rawDueTime = todoDraft.dueTime;
      rawTimeZone = todoDraft.timeZone;
    }
  } catch {
    return { ok: false, error: 'Dữ liệu lưu nhanh không hợp lệ.' };
  }

  if (typeof rawTitle !== 'string') {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  const title = sanitizeEmojiSafeText(rawTitle.replace(LINE_BREAK_RE, '\n'), isUnsafeTextChar)
    .replace(LONG_MARK_RUN_RE, '$1')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
  const titleLen = countCodePoints(title);
  if (titleLen === 0 || title.replace(IGNORABLE_RE, '') === '') {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  if (titleLen > QUICK_ADD_TITLE_MAX) {
    return { ok: false, error: `Tiêu đề tối đa ${QUICK_ADD_TITLE_MAX} ký tự.` };
  }

  if (rawBody !== undefined && typeof rawBody !== 'string') {
    return { ok: false, error: 'Nội dung không hợp lệ.' };
  }
  const rawText = sanitizeEmojiSafeText((rawBody ?? '').replace(LINE_BREAK_RE, '\n'), isUnsafeTextChar)
    .replace(LONG_MARK_RUN_RE, '$1')
    .normalize('NFC')
    .trim();
  const rawTextLen = countCodePoints(rawText);
  if (rawKind === 'note') {
    if (rawTextLen > QUICK_ADD_BODY_MAX) {
      return { ok: false, error: `Nội dung ghi chú tối đa ${QUICK_ADD_BODY_MAX} ký tự.` };
    }
    if (rawTags !== undefined && typeof rawTags !== 'string') {
      return { ok: false, error: 'Thẻ không hợp lệ.' };
    }
    const tags = parseQuickAddTags(rawTags ?? '');
    return { ok: true, kind: 'note', title, body: rawText, tags };
  }

  if (rawTextLen > QUICK_ADD_DETAILS_MAX) {
    return { ok: false, error: `Chi tiết việc cần làm tối đa ${QUICK_ADD_DETAILS_MAX} ký tự.` };
  }
  if (rawDueOn !== undefined && rawDueOn !== null && typeof rawDueOn !== 'string') {
    return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (rawDueTime !== undefined && rawDueTime !== null && typeof rawDueTime !== 'string') {
    return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  let timeZone: string | undefined;
  if (rawTimeZone !== undefined) {
    if (typeof rawTimeZone !== 'string' || rawTimeZone.length > 64 || hasControlOrInvisibleChar(rawTimeZone)) {
      return { ok: false, error: 'Múi giờ không hợp lệ.' };
    }
    const trimmedTz = rawTimeZone.trim();
    if (trimmedTz.length > 0) {
      if (/\s/.test(trimmedTz) || !isValidTimeZone(trimmedTz)) {
        return { ok: false, error: 'Múi giờ không hợp lệ.' };
      }
      timeZone = trimmedTz;
    }
  }
  if (typeof rawDueOn === 'string' && hasControlOrInvisibleChar(rawDueOn)) {
    return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (typeof rawDueTime === 'string' && hasControlOrInvisibleChar(rawDueTime)) {
    return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  const dueOnRaw = typeof rawDueOn === 'string' ? rawDueOn.trim() : '';
  const dueTimeRaw = typeof rawDueTime === 'string' ? rawDueTime.trim() : '';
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

// The server answered 2xx here, so the item may be saved: ask for a look before a second save instead of a blind retry (#11443).
function savedResult(kind: QuickAddKind, rawId: unknown): QuickAddSubmitResult {
  const id = typeof rawId === 'string' ? stripCodePoints(rawId, isUnsafeStrictChar).trim() : '';
  if (id.length === 0 || id.replace(IGNORABLE_RE, '') === '') {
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
  let rawToken: unknown;
  let rawApiUrl: unknown;
  let rawLudyUrl: unknown;

  try {
    if (session === null || typeof session !== 'object' || Array.isArray(session)) {
      return { ok: false, error: 'Bạn chưa đăng nhập vào Ludy.' };
    }
    if (session.notesEnabled !== true) {
      return {
        ok: false,
        error: 'Tài khoản hoặc phiên đăng nhập hiện tại chưa bật quyền Lưu nhanh ghi chú (hãy kết nối lại trong Cài đặt).',
      };
    }
    rawToken = session.token;
    rawApiUrl = session.apiUrl;
    rawLudyUrl = session.ludyUrl;
  } catch {
    return { ok: false, error: 'Phiên đăng nhập không hợp lệ, hãy đăng nhập lại.' };
  }

  const token = validateSessionToken(rawToken);
  if (token === null) {
    return { ok: false, error: 'Phiên đăng nhập không hợp lệ, hãy đăng nhập lại.' };
  }
  const apiUrl = resolveSessionBaseUrl(rawApiUrl, rawLudyUrl);
  if (apiUrl === null) {
    return { ok: false, error: 'Địa chỉ máy chủ Ludy không hợp lệ.' };
  }
  const validated = validateQuickAddDraft(draft);
  if (!validated.ok) return { ok: false, error: validated.error };
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'Không kết nối được máy chủ Ludy. Kiểm tra mạng rồi thử lại.' };
  }

  try {
    if (validated.kind === 'note') {
      const res = await clipDesktopNote(fetchImpl, apiUrl, token, {
        title: validated.title,
        body: validated.body,
        tags: validated.tags,
      });
      const rawNoteId: unknown = res !== null && typeof res === 'object' ? res.noteId : undefined;
      return savedResult('note', rawNoteId);
    }
    const res = await quickCaptureDesktopTodo(fetchImpl, apiUrl, token, {
      title: validated.title,
      details: validated.details,
      dueOn: validated.dueOn,
      dueTime: validated.dueTime,
      ...(validated.timeZone ? { timeZone: validated.timeZone } : {}),
    });
    const rawTodoId: unknown = res !== null && typeof res === 'object' ? res.todoId : undefined;
    return savedResult('todo', rawTodoId);
  } catch (error: unknown) {
    let isApiError = false;
    try {
      isApiError = error instanceof DesktopApiError;
    } catch {
      isApiError = false;
    }
    if (isApiError) {
      const apiError = error as DesktopApiError;
      // A 2xx answer server-api.ts could not read (no id, not JSON): the item may be saved too (#11443).
      if (apiError.code === 'BAD_RESPONSE') {
        return { ok: false, error: BAD_ANSWER };
      }
      if (apiError.status === 401) {
        return { ok: false, error: 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại.', unauthorized: true };
      }
      if (apiError.status === 403 || apiError.status === 404) {
        return { ok: false, error: 'Tổ chức hoặc phiên đăng nhập chưa bật mô-đun Ghi chú.' };
      }
      if (apiError.status === 429) {
        return { ok: false, error: 'Bạn gửi quá nhanh, hãy đợi một chút rồi thử lại.' };
      }
      if (apiError.status === 400 || apiError.status === 422) {
        return { ok: false, error: 'Dữ liệu chưa hợp lệ, hãy kiểm tra lại tiêu đề, nội dung hoặc ngày giờ.' };
      }
      if (apiError.status >= 500) {
        return { ok: false, error: 'Máy chủ Ludy đang bận hoặc gặp sự cố, hãy thử lại sau.' };
      }
      return { ok: false, error: 'Không lưu được vào Ludy, hãy thử lại sau.' };
    }
    return { ok: false, error: 'Không kết nối được máy chủ Ludy. Kiểm tra mạng rồi thử lại.' };
  }
}
