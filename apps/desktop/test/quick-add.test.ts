// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/exchange.ts';
import { parseQuickAddTags, submitQuickAdd, validateQuickAddDraft } from '../src/quick-add.ts';

const LUDY = 'https://ludy.example.vn';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Quick Add validation and parsing', () => {
  it('validates titles, bodies, tags, and due dates before any network request', () => {
    expect(parseQuickAddTags(' #Sales, vip, sales, , follow-up ')).toEqual(['sales', 'vip', 'follow-up']);
    expect(validateQuickAddDraft({ kind: 'note', title: '   ' }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', dueTime: '09:30' }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', dueOn: '30-11-2026' }).ok).toBe(false);
    expect(
      validateQuickAddDraft({
        kind: 'todo',
        title: '  Call   client ',
        body: 'Confirm quote',
        dueOn: '2026-11-30',
        dueTime: '14:30',
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).toEqual({
      ok: true,
      kind: 'todo',
      title: 'Call client',
      details: 'Confirm quote',
      dueOn: '2026-11-30',
      dueTime: '14:30',
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    expect(validateQuickAddDraft(null as unknown as Parameters<typeof validateQuickAddDraft>[0]).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'task' as unknown as 'todo', title: 'Call' }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'note', title: 123 as unknown as string }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'note', title: 'Ok', body: 123 as unknown as string }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'note', title: 'Ok', tags: ['a'] as unknown as string }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', timeZone: 123 as unknown as string }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', timeZone: 'a'.repeat(65) }).ok).toBe(false);
  });

  it('submits notes and todos only on explicit submit and maps auth/module/network errors cleanly', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: String(url), body });
      if (String(url).endsWith('/api/rpc/notes/clip')) {
        return json(200, { json: { noteId: 'note-1' } });
      }
      if (String(url).endsWith('/api/rpc/notes/todos/quickCapture')) {
        return json(200, { json: { todoId: 'todo-1' } });
      }
      return json(404, {});
    };

    const sess = { ludyUrl: LUDY, token: 'crx_tok', notesEnabled: true };
    const noteRes = await submitQuickAdd(fetchImpl, sess, {
      kind: 'note',
      title: 'Quick idea',
      body: 'Follow up with partner',
      tags: 'partner, q4',
    });
    expect(noteRes).toEqual({ ok: true, kind: 'note', id: 'note-1' });
    expect(calls[0]).toEqual({
      url: `${LUDY}/api/rpc/notes/clip`,
      body: { json: { title: 'Quick idea', body: 'Follow up with partner', tags: ['partner', 'q4'] } },
    });

    const todoRes = await submitQuickAdd(fetchImpl, sess, {
      kind: 'todo',
      title: 'Send invoice',
      body: '',
      dueOn: '2026-12-01',
      dueTime: null,
    });
    expect(todoRes).toEqual({ ok: true, kind: 'todo', id: 'todo-1' });
    expect(calls[1]).toEqual({
      url: `${LUDY}/api/rpc/notes/todos/quickCapture`,
      body: { json: { title: 'Send invoice', details: '', dueOn: '2026-12-01', dueTime: null } },
    });

    expect(await submitQuickAdd(fetchImpl, null, { kind: 'note', title: 'x' })).toMatchObject({ ok: false });
    expect(await submitQuickAdd(fetchImpl, { ...sess, notesEnabled: false }, { kind: 'note', title: 'x' })).toMatchObject({ ok: false });
    expect(await submitQuickAdd(async () => json(401, {}), sess, { kind: 'note', title: 'x' })).toMatchObject({
      ok: false,
      unauthorized: true,
    });
    expect(
      await submitQuickAdd(async () => {
        throw new Error('offline');
      }, sess, { kind: 'note', title: 'x' }),
    ).toMatchObject({ ok: false });

    // 5xx and 4xx errors map to plain Vietnamese without raw HTTP status or English server messages.
    const err500 = await submitQuickAdd(async () => json(502, { message: 'Bad Gateway' }), sess, { kind: 'note', title: 'x' });
    expect(err500).toEqual({ ok: false, error: 'Máy chủ Ludy đang bận hoặc gặp sự cố, hãy thử lại sau.' });

    const err400 = await submitQuickAdd(async () => json(422, { message: 'Validation failed' }), sess, { kind: 'note', title: 'x' });
    expect(err400).toEqual({ ok: false, error: 'Dữ liệu chưa hợp lệ, hãy kiểm tra lại tiêu đề, nội dung hoặc ngày giờ.' });

    const err418 = await submitQuickAdd(async () => json(418, { message: 'Teapot' }), sess, { kind: 'note', title: 'x' });
    expect(err418).toEqual({ ok: false, error: 'Không lưu được vào Ludy, hãy thử lại sau.' });
  });

  it('submits notes and todos to apiUrl when split from ludyUrl (#7061)', async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      urls.push(String(url));
      if (String(url).endsWith('/api/rpc/notes/clip')) return json(200, { json: { noteId: 'n-split' } });
      return json(200, { json: { todoId: 't-split' } });
    };
    const sess = { ludyUrl: 'https://app.ludy.vn', apiUrl: 'https://api.ludy.vn', token: 'crx_tok', notesEnabled: true };
    expect(await submitQuickAdd(fetchImpl, sess, { kind: 'note', title: 'Split note' })).toEqual({ ok: true, kind: 'note', id: 'n-split' });
    expect(await submitQuickAdd(fetchImpl, sess, { kind: 'todo', title: 'Split todo' })).toEqual({ ok: true, kind: 'todo', id: 't-split' });
    expect(urls).toEqual([
      'https://api.ludy.vn/api/rpc/notes/clip',
      'https://api.ludy.vn/api/rpc/notes/todos/quickCapture',
    ]);
  });
});
