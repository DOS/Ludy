// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/exchange.ts';
import {
  QUICK_ADD_BODY_MAX,
  QUICK_ADD_DETAILS_MAX,
  QUICK_ADD_TAGS_MAX,
  QUICK_ADD_TITLE_MAX,
  parseQuickAddTags,
  submitQuickAdd,
  validateQuickAddDraft,
  type QuickAddInput,
  type QuickAddSession,
} from '../src/quick-add.ts';

const SESSION: QuickAddSession = { ludyUrl: 'https://ludy.example.vn', token: 'crx_tok', notesEnabled: true };
const NOTE: QuickAddInput = { kind: 'note', title: 'Báo giá' };
const TODO: QuickAddInput = { kind: 'todo', title: 'Gọi khách' };

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function recorder(body: unknown = { json: { noteId: 'n-1', todoId: 't-1' } }): { urls: string[]; bodies: unknown[]; fetchImpl: FetchLike } {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  return {
    urls,
    bodies,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      bodies.push(JSON.parse(String(init?.body)));
      return json(body);
    },
  };
}

/** An object whose getters count their reads and answer `values[n]` on read n (the last value repeats). */
function counting(fields: Record<string, unknown[]>): { target: object; reads: Record<string, number> } {
  const reads: Record<string, number> = {};
  const target = {};
  for (const [key, values] of Object.entries(fields)) {
    reads[key] = 0;
    Object.defineProperty(target, key, {
      enumerable: true,
      get: () => {
        const n = reads[key] ?? 0;
        reads[key] = n + 1;
        return values[Math.min(n, values.length - 1)];
      },
    });
  }
  return { target, reads };
}

function throwing(base: object, key: string): object {
  return Object.defineProperty({ ...base }, key, {
    enumerable: true,
    get: () => {
      throw new Error('getter');
    },
  });
}

describe('Quick Add text hygiene (#11443)', () => {
  it('rejects a title that shows nothing', () => {
    for (const title of [
      '\u200b\ufeff',
      '\u202e',
      '\u00ad',
      '\ud800',
      '\udc00\ud83d',
      '\u034f\u115f\u1160\u180e\u2060\u2064\u2800\u3164\uffa0\ufff9\ufffb',
      '\u{E0001}\u{E0041}\u{E007F}',
      '\u2028\u2029',
      '\u200d',
      '\ufe0f',
      '\u17b4\u180b\u{E0100}',
    ]) {
      expect(validateQuickAddDraft({ kind: 'note', title }), JSON.stringify(title)).toEqual({
        ok: false,
        error: 'Hãy nhập tiêu đề trước khi lưu.',
      });
    }
  });

  it('normalizes Vietnamese to NFC before it counts, for the title, the note body and the to-do details', () => {
    const nfd = 'ệ'.normalize('NFD');
    expect(nfd.length).toBe(3);

    expect(validateQuickAddDraft({ kind: 'note', title: nfd.repeat(QUICK_ADD_TITLE_MAX), body: nfd.repeat(QUICK_ADD_BODY_MAX) })).toEqual({
      ok: true,
      kind: 'note',
      title: 'ệ'.repeat(QUICK_ADD_TITLE_MAX),
      body: 'ệ'.repeat(QUICK_ADD_BODY_MAX),
      tags: [],
    });
    expect(validateQuickAddDraft({ kind: 'todo', title: 'x', body: nfd.repeat(QUICK_ADD_DETAILS_MAX) })).toMatchObject({
      ok: true,
      details: 'ệ'.repeat(QUICK_ADD_DETAILS_MAX),
    });

    expect(validateQuickAddDraft({ kind: 'note', title: nfd.repeat(QUICK_ADD_TITLE_MAX + 1) }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'note', title: 'x', body: nfd.repeat(QUICK_ADD_BODY_MAX + 1) }).ok).toBe(false);
    expect(validateQuickAddDraft({ kind: 'todo', title: 'x', body: nfd.repeat(QUICK_ADD_DETAILS_MAX + 1) }).ok).toBe(false);
  });

  it('turns line separators into a space in the title and a new line in the body, and keeps tabs', () => {
    expect(
      validateQuickAddDraft({ kind: 'note', title: 'Báo\u2028giá\u2029mới', body: 'A\u2028B\u2029C\r\n\tD\u00ad\u200b\ud800E' }),
    ).toMatchObject({ ok: true, title: 'Báo giá mới', body: 'A\nB\nC\n\tDE' });
  });

  it('keeps emoji whole and drops a joiner that joins nothing', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const heart = '\u2764\uFE0F\u200D\u{1F525}';
    const technologist = '\u{1F469}\u{1F3FD}\u200D\u{1F4BB}';
    expect(
      validateQuickAddDraft({ kind: 'note', title: `Họp ${family}`, body: `${heart} ${technologist} a\u200Db \u{1F525}\u200D` }),
    ).toMatchObject({ ok: true, title: `Họp ${family}`, body: `${heart} ${technologist} ab \u{1F525}` });
  });

  it('cuts a run of stacked marks to 30 before NFC, which is quadratic on it', () => {
    const res = validateQuickAddDraft({ kind: 'note', title: 'x', body: `a${'\u0316\u0301'.repeat(200_000)}` });
    expect(res).toMatchObject({ ok: true });
    expect(res.ok && res.kind === 'note' ? res.body.length : 0).toBeLessThanOrEqual(31);
    expect(parseQuickAddTags(`a${'\u0316\u0301'.repeat(5_000)}`)).toHaveLength(1);
  });

  it('refuses an invisible character in the time zone and the due date', () => {
    for (const bad of ['\u00ad', '\u2064', '\u3164', '\ud800', '\u{E0041}']) {
      expect(validateQuickAddDraft({ kind: 'todo', title: 'x', timeZone: `Asia/Ho_Chi_Minh${bad}` }).ok).toBe(false);
      expect(validateQuickAddDraft({ kind: 'todo', title: 'x', dueOn: `2026-12-22${bad}` }).ok).toBe(false);
    }
  });
});

describe('Quick Add tag parsing bounds (#11443)', () => {
  it('strips the full invisible, surrogate and separator set', () => {
    expect(parseQuickAddTags('\u00adhọp\u3164, #\u2060vip\ud800, \u{E0041}sales\u2028, \u034f\u2800, ho\u0323p')).toEqual([
      'họp',
      'vip',
      'sales',
    ]);
  });

  it('reads only the start of a giant paste', () => {
    const indexOf = String.prototype.indexOf;
    let scans = 0;
    String.prototype.indexOf = function (this: string, search: string, position?: number): number {
      if (search === ',') scans += 1;
      return indexOf.call(this, search, position);
    };
    let tags: string[];
    try {
      tags = parseQuickAddTags(`vip,${','.repeat(5_000_000)}late`);
    } finally {
      String.prototype.indexOf = indexOf;
    }
    expect(tags).toEqual(['vip']);
    expect(scans).toBeGreaterThan(0);
    expect(scans).toBeLessThanOrEqual(20_000);
  });

  it('drops a tag cut by the scan limit instead of saving a part of it', () => {
    expect(parseQuickAddTags(`a,${' '.repeat(19_995)}partial,b`)).toEqual(['a']);
  });

  it('still stops at the tag limit', () => {
    const raw = Array.from({ length: QUICK_ADD_TAGS_MAX + 5 }, (_, i) => `t${i}`).join(',');
    expect(parseQuickAddTags(raw)).toHaveLength(QUICK_ADD_TAGS_MAX);
  });
});

describe('Quick Add untrusted objects (#11443)', () => {
  it('fails closed when a draft or session property throws, with no request', async () => {
    const { fetchImpl, urls } = recorder();
    for (const [base, keys] of [
      [NOTE, ['kind', 'title', 'body', 'tags']],
      [TODO, ['kind', 'title', 'body', 'dueOn', 'dueTime', 'timeZone']],
    ] as const) {
      for (const key of keys) {
        const draft = throwing(base, key) as QuickAddInput;
        expect(validateQuickAddDraft(draft), `${base.kind}.${key}`).toEqual({
          ok: false,
          error: 'Dữ liệu lưu nhanh không hợp lệ.',
        });
        expect(await submitQuickAdd(fetchImpl, SESSION, draft), `${base.kind}.${key}`).toMatchObject({ ok: false });
      }
    }
    for (const key of ['ludyUrl', 'apiUrl', 'token', 'notesEnabled']) {
      expect(await submitQuickAdd(fetchImpl, throwing(SESSION, key) as QuickAddSession, NOTE), key).toEqual({
        ok: false,
        error: 'Phiên đăng nhập không hợp lệ, hãy đăng nhập lại.',
      });
    }
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(validateQuickAddDraft(revoked.proxy as QuickAddInput).ok).toBe(false);
    expect((await submitQuickAdd(fetchImpl, revoked.proxy as QuickAddSession, NOTE)).ok).toBe(false);
    expect(urls).toEqual([]);
  });

  it('reads each property once, so a changing getter cannot pass the check and send another value', async () => {
    const { fetchImpl, urls, bodies } = recorder();
    const session = counting({
      ludyUrl: ['https://ludy.example.vn', 'http://evil.example'],
      apiUrl: ['https://api.example.vn', 'http://evil.example'],
      token: ['crx_tok', 'bad token'],
      notesEnabled: [true, false],
    });
    const draft = counting({
      kind: ['todo', 'note'],
      title: ['Gọi khách', 42],
      body: ['Chi tiết', 42],
      tags: [undefined],
      dueOn: ['2026-12-22', 'x'],
      dueTime: ['09:30', 'x'],
      timeZone: ['UTC', 42],
    });
    expect(await submitQuickAdd(fetchImpl, session.target as QuickAddSession, draft.target as QuickAddInput)).toEqual({
      ok: true,
      kind: 'todo',
      id: 't-1',
    });
    expect(urls).toEqual(['https://api.example.vn/api/rpc/notes/todos/quickCapture']);
    expect(bodies).toEqual([
      { json: { title: 'Gọi khách', details: 'Chi tiết', dueOn: '2026-12-22', dueTime: '09:30', timeZone: 'UTC' } },
    ]);
    for (const count of [...Object.values(session.reads), ...Object.values(draft.reads)]) expect(count).toBeLessThanOrEqual(1);
  });
});

describe('Quick Add address and answer checks (#11443)', () => {
  it('sends the token over http only to this machine', async () => {
    const { fetchImpl, urls } = recorder();
    for (const url of [
      'http://example.com',
      'http://192.168.1.10:8080',
      'http://localhost.example.com',
      'http://127.0.0.1.example.com',
      'http://ludy.localhost',
      'http://0.0.0.0',
    ]) {
      expect(await submitQuickAdd(fetchImpl, { ...SESSION, ludyUrl: url }, NOTE), url).toEqual({
        ok: false,
        error: 'Địa chỉ máy chủ Ludy không hợp lệ.',
      });
      expect((await submitQuickAdd(fetchImpl, { ...SESSION, apiUrl: url }, NOTE)).ok, url).toBe(false);
    }
    expect(urls).toEqual([]);

    for (const url of ['http://127.0.0.1:3000', 'http://localhost:8080', 'http://[::1]:8080', 'https://example.com']) {
      expect(await submitQuickAdd(fetchImpl, { ...SESSION, ludyUrl: url }, NOTE), url).toMatchObject({ ok: true });
      expect(urls.at(-1)).toBe(`${url}/api/rpc/notes/clip`);
    }
  });

  it('refuses a fetch that is not a function', async () => {
    for (const bad of [null, undefined, 'fetch', {}]) {
      expect(await submitQuickAdd(bad as unknown as FetchLike, SESSION, NOTE)).toMatchObject({ ok: false, error: expect.any(String) });
    }
  });

  it('refuses an answer without a usable id and trims a good one', async () => {
    for (const id of [undefined, null, 42, {}, '', '   ', '\u200b\u2060', '\u3164']) {
      const { fetchImpl } = recorder({ json: { noteId: id, todoId: id } });
      for (const draft of [NOTE, TODO]) {
        expect(await submitQuickAdd(fetchImpl, SESSION, draft), JSON.stringify(id)).toEqual({
          ok: false,
          error: 'Máy chủ Ludy trả lời không đúng dạng. Hãy mở Ludy kiểm tra trước khi lưu lại.',
        });
      }
    }
    const { fetchImpl } = recorder({ json: { noteId: ' n-1\u200b ', todoId: '\ufefft-1' } });
    expect(await submitQuickAdd(fetchImpl, SESSION, NOTE)).toEqual({ ok: true, kind: 'note', id: 'n-1' });
    expect(await submitQuickAdd(fetchImpl, SESSION, TODO)).toEqual({ ok: true, kind: 'todo', id: 't-1' });
  });
});
