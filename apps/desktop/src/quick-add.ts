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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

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
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = part.trim().replace(/^#+/, '').trim().toLowerCase();
    if (!clean || clean.length > QUICK_ADD_TAG_MAX || seen.has(clean)) continue;
    seen.add(clean);
    tags.push(clean);
    if (tags.length >= QUICK_ADD_TAGS_MAX) break;
  }
  return tags;
}

/** Validates user input before sending a note clip or quick to-do. */
export function validateQuickAddDraft(draft: QuickAddInput): ValidatedQuickAdd {
  const title = (draft.title ?? '').replace(/\s+/g, ' ').trim();
  if (title.length === 0) {
    return { ok: false, error: 'Hãy nhập tiêu đề trước khi lưu.' };
  }
  if (title.length > QUICK_ADD_TITLE_MAX) {
    return { ok: false, error: `Tiêu đề tối đa ${QUICK_ADD_TITLE_MAX} ký tự.` };
  }

  const rawText = (draft.body ?? '').replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim();
  if (draft.kind === 'note') {
    if (rawText.length > QUICK_ADD_BODY_MAX) {
      return { ok: false, error: `Nội dung ghi chú tối đa ${QUICK_ADD_BODY_MAX} ký tự.` };
    }
    const tags = parseQuickAddTags(draft.tags ?? '');
    return { ok: true, kind: 'note', title, body: rawText, tags };
  }

  if (rawText.length > QUICK_ADD_DETAILS_MAX) {
    return { ok: false, error: `Chi tiết việc cần làm tối đa ${QUICK_ADD_DETAILS_MAX} ký tự.` };
  }
  const todoDraft = draft as QuickAddTodoDraft;
  const dueOnRaw = typeof todoDraft.dueOn === 'string' ? todoDraft.dueOn.trim() : '';
  const dueTimeRaw = typeof todoDraft.dueTime === 'string' ? todoDraft.dueTime.trim() : '';
  if (dueOnRaw.length > 0 && !DATE_RE.test(dueOnRaw)) {
    return { ok: false, error: 'Ngày hạn phải đúng định dạng YYYY-MM-DD.' };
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
    ...(todoDraft.timeZone ? { timeZone: todoDraft.timeZone } : {}),
  };
}

export interface QuickAddSession {
  ludyUrl: string;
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
  if (!session) {
    return { ok: false, error: 'Bạn chưa đăng nhập vào Ludy.' };
  }
  if (!session.notesEnabled) {
    return { ok: false, error: 'Tài khoản hoặc phiên đăng nhập hiện tại chưa bật quyền Lưu nhanh ghi chú (hãy kết nối lại trong Cài đặt).' };
  }
  const validated = validateQuickAddDraft(draft);
  if (!validated.ok) return { ok: false, error: validated.error };

  try {
    if (validated.kind === 'note') {
      const res = await clipDesktopNote(fetchImpl, session.ludyUrl, session.token, {
        title: validated.title,
        body: validated.body,
        tags: validated.tags,
      });
      return { ok: true, kind: 'note', id: res.noteId };
    }
    const res = await quickCaptureDesktopTodo(fetchImpl, session.ludyUrl, session.token, {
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
      return { ok: false, error: error.message || `Lỗi máy chủ (${error.status})` };
    }
    return { ok: false, error: 'Không kết nối được máy chủ Ludy. Kiểm tra mạng rồi thử lại.' };
  }
}
