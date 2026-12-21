// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/exchange.ts';
import {
  QUICK_ADD_BODY_MAX,
  QUICK_ADD_DETAILS_MAX,
  QUICK_ADD_TAG_MAX,
  QUICK_ADD_TITLE_MAX,
  parseQuickAddTags,
  submitQuickAdd,
  validateQuickAddDraft,
} from '../src/quick-add.ts';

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

  it('rejects impossible Gregorian dates and accepts valid leap dates (#10425)', () => {
    for (const badDate of [
      '2026-02-31',
      '2026-13-45',
      '2025-02-29',
      '1900-02-29',
      '2026-04-31',
      '0000-00-00',
      '0000-01-01',
      '2026-00-10',
      '2026-01-00',
      '2026-11-30\r\n',
    ]) {
      expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', dueOn: badDate }), badDate).toMatchObject({ ok: false });
    }

    for (const goodDate of ['2024-02-29', '2000-02-29', '2026-12-31', ' 2024-02-29 ']) {
      const res = validateQuickAddDraft({ kind: 'todo', title: 'Call', dueOn: goodDate });
      expect(res, goodDate).toMatchObject({ ok: true, kind: 'todo', dueOn: goodDate.trim() });
    }

    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', dueOn: '2026-11-30', dueTime: '09:30\r\n' }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', dueOn: '2026-11-30', dueTime: '24:00' }).ok).toBe(false);
  });

  it('validates IANA timeZone strictly and rejects control or whitespace characters (#10425)', () => {
    for (const badTz of [
      'Invalid/Zone',
      'Asia/Ho_Chi_Minh\r\n',
      'Asia/Ho_Chi_Minh\n',
      'Asia/Ho_Chi_Minh\t',
      'Asia/Ho Chi Minh',
      'Asia/\u202eHo_Chi_Minh',
      '\u200bAsia/Ho_Chi_Minh',
      'Asia/Ho_Chi_Minh\u0000',
    ]) {
      expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', timeZone: badTz }), JSON.stringify(badTz)).toMatchObject({ ok: false });
    }

    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', timeZone: '  Asia/Ho_Chi_Minh  ' })).toMatchObject({
      ok: true,
      kind: 'todo',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(validateQuickAddDraft({ kind: 'todo', title: 'Call', timeZone: 'UTC' })).toMatchObject({
      ok: true,
      kind: 'todo',
      timeZone: 'UTC',
    });

    const blankTz = validateQuickAddDraft({ kind: 'todo', title: 'Call', timeZone: '   ' });
    expect(blankTz).toEqual({
      ok: true,
      kind: 'todo',
      title: 'Call',
      details: '',
      dueOn: null,
      dueTime: null,
    });
  });

  it('validates session URLs, tokens, and strict notesEnabled before calling fetch (#10425)', async () => {
    const called: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const headers = new Headers(init?.headers);
      called.push({ url: String(url), auth: headers.get('authorization') });
      return json(200, { json: { noteId: 'n-ok' } });
    };

    // Blank/whitespace apiUrl falls back to ludyUrl and strips trailing slashes.
    const fallbackRes = await submitQuickAdd(
      fetchImpl,
      { ludyUrl: 'https://ludy.example.vn///', apiUrl: '   ', token: '  crx_tok  ', notesEnabled: true },
      { kind: 'note', title: 'Fallback' },
    );
    expect(fallbackRes).toEqual({ ok: true, kind: 'note', id: 'n-ok' });
    expect(called[0]).toEqual({ url: 'https://ludy.example.vn/api/rpc/notes/clip', auth: 'Bearer crx_tok' });

    // apiUrl trailing slashes are stripped; local http origin is accepted.
    const localRes = await submitQuickAdd(
      fetchImpl,
      { ludyUrl: 'https://app.ludy.vn', apiUrl: 'http://127.0.0.1:3000///', token: 'crx_tok', notesEnabled: true },
      { kind: 'note', title: 'Local' },
    );
    expect(localRes).toEqual({ ok: true, kind: 'note', id: 'n-ok' });
    expect(called[1]).toEqual({ url: 'http://127.0.0.1:3000/api/rpc/notes/clip', auth: 'Bearer crx_tok' });

    let blockedFetchCount = 0;
    const neverFetch: FetchLike = async () => {
      blockedFetchCount += 1;
      return json(200, { json: { noteId: 'should-not-run' } });
    };

    for (const badUrl of [
      '',
      '   ',
      'not-a-url',
      'ftp://ludy.example.vn',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.com',
      'https://user@example.com',
      'https://ludy.example.vn?x=1',
      'https://ludy.example.vn?',
      'https://ludy.example.vn#frag',
      'https://ludy.example.vn#',
      'https://ludy.example.vn\r\n',
      'https://ludy.example.vn\u0000',
    ]) {
      const res = await submitQuickAdd(
        neverFetch,
        { ludyUrl: badUrl, token: 'crx_tok', notesEnabled: true },
        { kind: 'note', title: 'x' },
      );
      expect(res, `ludyUrl=${JSON.stringify(badUrl)}`).toMatchObject({ ok: false });
    }

    // Non-blank invalid apiUrl must fail rather than silently falling back to ludyUrl.
    expect(
      await submitQuickAdd(
        neverFetch,
        { ludyUrl: LUDY, apiUrl: 'https://user:pass@example.com', token: 'crx_tok', notesEnabled: true },
        { kind: 'note', title: 'x' },
      ),
    ).toMatchObject({ ok: false });
    expect(
      await submitQuickAdd(
        neverFetch,
        { ludyUrl: LUDY, apiUrl: 123 as unknown as string, token: 'crx_tok', notesEnabled: true },
        { kind: 'note', title: 'x' },
      ),
    ).toMatchObject({ ok: false });

    for (const badToken of [
      '',
      '   ',
      'crx_tok\r\nX-Injected: 1',
      'crx_tok\n',
      'crx_tok\u0000',
      'crx tok',
      'crx_t\u00f6k',
      'crx_\ud83d\ude80',
      123 as unknown as string,
      null as unknown as string,
    ]) {
      const res = await submitQuickAdd(
        neverFetch,
        { ludyUrl: LUDY, token: badToken, notesEnabled: true },
        { kind: 'note', title: 'x' },
      );
      expect(res, `token=${JSON.stringify(badToken)}`).toMatchObject({ ok: false });
      expect('unauthorized' in res ? res.unauthorized : undefined).toBeUndefined();
    }

    for (const badEnabled of [false, 'yes', 1, {}, undefined] as unknown as boolean[]) {
      expect(
        await submitQuickAdd(
          neverFetch,
          { ludyUrl: LUDY, token: 'crx_tok', notesEnabled: badEnabled },
          { kind: 'note', title: 'x' },
        ),
      ).toMatchObject({ ok: false });
    }

    expect(
      await submitQuickAdd(neverFetch, [] as unknown as Parameters<typeof submitQuickAdd>[1], { kind: 'note', title: 'x' }),
    ).toMatchObject({ ok: false });

    expect(blockedFetchCount).toBe(0);
  });

  it('hardens parseQuickAddTags for non-strings, control/zero-width/bidi chars, NFC dedupe, and code-point max (#10425)', () => {
    expect(parseQuickAddTags(null as unknown as string)).toEqual([]);
    expect(parseQuickAddTags(undefined as unknown as string)).toEqual([]);
    expect(parseQuickAddTags(123 as unknown as string)).toEqual([]);
    expect(parseQuickAddTags({} as unknown as string)).toEqual([]);

    // NFC and NFD forms of "họp" collapse to one NFC tag; control, zero-width, and bidi chars are stripped.
    expect(parseQuickAddTags('họp, ho\u0323p, #HỌP, \u200b\u202e#sales\u0000\u0007\u0085\ufeff, \u2066vip\u2069')).toEqual([
      'họp',
      'sales',
      'vip',
    ]);

    const exactTag = '🔥'.repeat(QUICK_ADD_TAG_MAX);
    const overTag = '🔥'.repeat(QUICK_ADD_TAG_MAX + 1);
    expect(parseQuickAddTags(`${exactTag}, ${overTag}`)).toEqual([exactTag]);
  });

  it('strips control/bidi characters and enforces code-point bounds on title and body/details (#10425)', () => {
    const noteRes = validateQuickAddDraft({
      kind: 'note',
      title: '  \u0000Báo\u0007 giá\u202e \n khách\u007f\u0085\u2066A\u2069  ',
      body: 'Dòng 1\r\n\tDòng 2\u0000\u0008\u000b\u000c\u001b\u007f\u009f\u202e\u2066\u2069',
      tags: 'họp, ho\u0323p',
    });
    expect(noteRes).toEqual({
      ok: true,
      kind: 'note',
      title: 'Báo giá kháchA',
      body: 'Dòng 1\n\tDòng 2',
      tags: ['họp'],
    });

    // Title containing only control/bidi characters is rejected as empty.
    expect(validateQuickAddDraft({ kind: 'note', title: '\u0000\u0007\u202e\u2066' }).ok).toBe(false);

    // Unicode code-point bounds allow astral emoji up to exact max and reject max + 1.
    expect(validateQuickAddDraft({ kind: 'note', title: '🚀'.repeat(QUICK_ADD_TITLE_MAX) }).ok).toBe(true);
    expect(validateQuickAddDraft({ kind: 'note', title: '🚀'.repeat(QUICK_ADD_TITLE_MAX + 1) }).ok).toBe(false);

    expect(
      validateQuickAddDraft({ kind: 'todo', title: 'Todo', body: '🚀'.repeat(QUICK_ADD_DETAILS_MAX) }).ok,
    ).toBe(true);
    expect(
      validateQuickAddDraft({ kind: 'todo', title: 'Todo', body: '🚀'.repeat(QUICK_ADD_DETAILS_MAX + 1) }).ok,
    ).toBe(false);

    expect(
      validateQuickAddDraft({ kind: 'note', title: 'Note', body: '🚀'.repeat(QUICK_ADD_BODY_MAX) }).ok,
    ).toBe(true);
    expect(
      validateQuickAddDraft({ kind: 'note', title: 'Note', body: '🚀'.repeat(QUICK_ADD_BODY_MAX + 1) }).ok,
    ).toBe(false);
  });
});
