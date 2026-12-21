// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for apps/app/src/lib/minutes-link.ts and apps/app/src/lib/minutes-hash.ts (#10983).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MinutesPage } from '@ludy/kernel-contract';
import { ApiError } from '../src/lib/errors.ts';
import { minutesTokenOfHash, parseMinutesTokenHash } from '../src/lib/minutes-hash.ts';
import {
  addNoindexMeta,
  copyText,
  loadMinutesPage,
  minutesShareUrl,
  type CopyEnv,
  type RobotsDocument,
} from '../src/lib/minutes-link.ts';

const VALID_TOKEN = 'aA0-_'.repeat(8) + 'abc';

const validPage = (over: Partial<MinutesPage> = {}): MinutesPage => ({
  title: 'Hop giao ban tuan 48',
  startedAt: '2026-12-01T02:00:00.000Z',
  publishedAt: '2026-12-01T09:00:00.000Z',
  summary: 'Chot ke hoach giao hang tuan nay.',
  decisions: ['Giu don gia cu'],
  actionItems: [{ text: 'Gui bao gia cho khach', due: '2026-12-03' }],
  leftOut: 0,
  orgName: 'Cong ty TNHH Hoa Mai',
  ...over,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('minutesShareUrl hardening (#10983)', () => {
  it('builds share URLs for valid http(s) origins and root-relative paths', () => {
    expect(minutesShareUrl('https://app.example.test', `/-/minutes#${VALID_TOKEN}`)).toBe(
      `https://app.example.test/-/minutes#${VALID_TOKEN}`,
    );
    expect(minutesShareUrl('https://app.example.test/', `/-/minutes#${VALID_TOKEN}`)).toBe(
      `https://app.example.test/-/minutes#${VALID_TOKEN}`,
    );
    expect(minutesShareUrl('http://localhost:5173', `/-/minutes#${VALID_TOKEN}`)).toBe(
      `http://localhost:5173/-/minutes#${VALID_TOKEN}`,
    );
    expect(minutesShareUrl('http://localhost:5173/', `/-/minutes#${VALID_TOKEN}`)).toBe(
      `http://localhost:5173/-/minutes#${VALID_TOKEN}`,
    );
    expect(minutesShareUrl('http://127.0.0.1:8787', '/p/abc')).toBe('http://127.0.0.1:8787/p/abc');
    expect(minutesShareUrl('http://[::1]:3000/', '/p/abc')).toBe('http://[::1]:3000/p/abc');
    expect(minutesShareUrl('HTTPS://APP.EXAMPLE.TEST:443/', `/-/minutes#${VALID_TOKEN}`)).toBe(
      `https://app.example.test/-/minutes#${VALID_TOKEN}`,
    );
  });

  it('rejects non-string or empty origin and path with RangeError', () => {
    expect(() => minutesShareUrl('', `/-/minutes#${VALID_TOKEN}`)).toThrow(RangeError);
    expect(() => minutesShareUrl('https://app.example.test', '')).toThrow(RangeError);
    expect(() => minutesShareUrl(null as unknown as string, `/-/minutes#${VALID_TOKEN}`)).toThrow(RangeError);
    expect(() => minutesShareUrl('https://app.example.test', undefined as unknown as string)).toThrow(RangeError);
    expect(() => minutesShareUrl(123 as unknown as string, '/-/minutes')).toThrow(RangeError);
  });

  it('rejects non-http(s) origins, credentials, paths, query, hash, backslashes, and whitespace', () => {
    const badOrigins = [
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'file:///etc/passwd',
      'ftp://files.example.test',
      'https:app.example.test',
      'http:/app.example.test',
      'https://',
      'https:///',
      'https://user:pass@app.example.test',
      'https://user@app.example.test',
      'https://@app.example.test',
      'https://:@app.example.test',
      'https://app.example.test?next=1',
      'https://app.example.test/?',
      'https://app.example.test#frag',
      'https://app.example.test/#',
      'https://app.example.test/subpath',
      'https://app.example.test/.',
      'https://app.example.test/..',
      'https://app.example.test//',
      'https://app.example.test\\',
      ' https://app.example.test',
      'https://app.example.test ',
      'https://app.example.test:99999',
    ];
    for (const origin of badOrigins) {
      expect(() => minutesShareUrl(origin, `/-/minutes#${VALID_TOKEN}`), origin).toThrow(RangeError);
    }
  });

  it('rejects authority-spoofing, protocol-relative, backslash, full-URL, and whitespace paths', () => {
    const badPaths = [
      '.evil.com/-/minutes',
      '@evil.com/-/minutes',
      ':8080/-/minutes',
      'evil.com/-/minutes',
      'https://evil.com/-/minutes',
      'http://evil.com/-/minutes',
      'javascript:alert(1)',
      '//evil.com/-/minutes',
      '///evil.com/-/minutes',
      '/\\evil.com/-/minutes',
      '\\evil.com/-/minutes',
      '/-/minutes\\evil',
      ' /-/minutes',
      '/-/minutes https://evil.com',
    ];
    for (const path of badPaths) {
      expect(() => minutesShareUrl('https://app.example.test', path), path).toThrow(RangeError);
    }
  });

  it('rejects ASCII control chars, Unicode bidi/format overrides, line separators, and lone surrogates', () => {
    const forbiddenChars = [
      '\u0000',
      '\t',
      '\n',
      '\r',
      '\u001F',
      '\u007F',
      '\u0085',
      '\u200B',
      '\u202E',
      '\u2066',
      '\uFEFF',
      '\u061C',
      '\u2028',
      '\u2029',
      '\uD800',
      '\uDFFF',
      '\uDFFF\uD800',
    ];
    for (const ch of forbiddenChars) {
      expect(() => minutesShareUrl(`https://app.example.test${ch}`, `/-/minutes#${VALID_TOKEN}`)).toThrow(RangeError);
      expect(() => minutesShareUrl('https://app.example.test', `/-/minutes#${ch}${VALID_TOKEN}`)).toThrow(RangeError);
    }
  });
});

describe('loadMinutesPage hardening (#10983)', () => {
  it('short-circuits non-string and invalid tokens to null before calling fetch', async () => {
    const doFetch = vi.fn(async () => jsonResponse(200, validPage()));
    const badTokens: unknown[] = [
      null,
      undefined,
      123,
      {},
      '',
      'short',
      `${VALID_TOKEN}x`,
      `#${VALID_TOKEN}`,
      '!'.repeat(43),
      'a'.repeat(2_000_000),
    ];
    for (const token of badTokens) {
      expect(await loadMinutesPage(token as string, doFetch as unknown as typeof fetch)).toBeNull();
    }
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('sends cache: no-store alongside credentials: omit and referrerPolicy: no-referrer, and omits signal when not passed', async () => {
    const doFetch = vi.fn(async (..._args: Parameters<typeof fetch>) => jsonResponse(200, validPage()));
    const result = await loadMinutesPage(VALID_TOKEN, doFetch as unknown as typeof fetch);
    expect(result).toEqual(validPage());
    expect(doFetch).toHaveBeenCalledTimes(1);
    const [url, init] = doFetch.mock.calls[0]!;
    expect(String(url)).toBe('/api/minutes/view');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    expect(init && 'signal' in init).toBe(false);
    expect(JSON.parse(String(init?.body))).toEqual({ token: VALID_TOKEN });
  });

  it('forwards optional AbortSignal to fetch and propagates abort rejection', async () => {
    const controller = new AbortController();
    const abortError = new DOMException('Aborted', 'AbortError');
    const doFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      if (init?.signal?.aborted) throw abortError;
      return jsonResponse(200, validPage());
    });

    expect(await loadMinutesPage(VALID_TOKEN, doFetch as unknown as typeof fetch, controller.signal)).toEqual(validPage());
    controller.abort();
    await expect(loadMinutesPage(VALID_TOKEN, doFetch as unknown as typeof fetch, controller.signal)).rejects.toBe(abortError);

    // Mid-body abort while reading res.json() propagates instead of becoming a cached null refusal.
    const bodyController = new AbortController();
    const bodyAbortError = new DOMException('Aborted during body read', 'AbortError');
    const bodyAbortFetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => {
        bodyController.abort(bodyAbortError);
        throw bodyAbortError;
      },
    }));
    await expect(
      loadMinutesPage(VALID_TOKEN, bodyAbortFetch as unknown as typeof fetch, bodyController.signal),
    ).rejects.toBe(bodyAbortError);

    // Mid-body network read errors (non-SyntaxError) propagate as retryable errors instead of null.
    const bodyReadError = new TypeError('terminated');
    const bodyReadFailFetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => {
        throw bodyReadError;
      },
    }));
    await expect(
      loadMinutesPage(VALID_TOKEN, bodyReadFailFetch as unknown as typeof fetch),
    ).rejects.toBe(bodyReadError);
  });

  it('returns null on 200 invalid JSON or schema mismatch instead of throwing or poisoning render', async () => {
    const invalidJsonFetch = vi.fn(
      async () => new Response('<html>502 proxy</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    expect(await loadMinutesPage(VALID_TOKEN, invalidJsonFetch as unknown as typeof fetch)).toBeNull();

    const empty204Fetch = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await loadMinutesPage(VALID_TOKEN, empty204Fetch as unknown as typeof fetch)).toBeNull();

    const badPayloads: unknown[] = [
      null,
      {},
      'not-an-object',
      { ...validPage(), title: 123 },
      { ...validPage(), extraSecretField: 'transcript leak' },
      { ...validPage(), actionItems: [{ text: 'Task', due: null, owner: 'Lan' }] },
      { ...validPage(), leftOut: -1 },
      { ...validPage(), decisions: 'not-an-array' },
    ];
    for (const payload of badPayloads) {
      const doFetch = vi.fn(async () => jsonResponse(200, payload));
      expect(await loadMinutesPage(VALID_TOKEN, doFetch as unknown as typeof fetch)).toBeNull();
    }
  });

  it('keeps 404 null refusal and ApiError propagation for non-ok statuses', async () => {
    const notFound = vi.fn(async () => jsonResponse(404, { code: 'MINUTES_LINK_INVALID' }));
    expect(await loadMinutesPage(VALID_TOKEN, notFound as unknown as typeof fetch)).toBeNull();

    const rateLimited = vi.fn(async () => jsonResponse(429, { code: 'RATE_LIMITED', message: 'slow down' }));
    const err = await loadMinutesPage(VALID_TOKEN, rateLimited as unknown as typeof fetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
  });
});

describe('addNoindexMeta hardening (#10983)', () => {
  it('returns a safe no-op cleanup when doc, doc.head, or DOM methods are missing or throw', () => {
    const cases: Array<RobotsDocument | null | undefined> = [
      null,
      undefined,
      {},
      { head: null },
      { createElement: () => ({ name: '', content: '', remove: () => undefined }), head: null },
      { createElement: () => ({ name: '', content: '', remove: () => undefined }), head: {} },
      {
        get createElement(): never {
          throw new Error('blocked createElement');
        },
        head: { appendChild: () => undefined },
      },
      {
        createElement: () => ({ name: '', content: '', remove: () => undefined }),
        get head(): never {
          throw new Error('blocked head');
        },
      },
      {
        createElement: () => ({ name: '', content: '', remove: () => undefined }),
        head: {
          get appendChild(): never {
            throw new Error('blocked appendChild');
          },
        },
      },
      {
        createElement: () => null as unknown as { name: string; content: string; remove(): void },
        head: { appendChild: () => undefined },
      },
      {
        createElement: () => {
          throw new Error('createElement failed');
        },
        head: { appendChild: () => undefined },
      },
      {
        createElement: () => ({ name: '', content: '', remove: () => undefined }),
        head: {
          appendChild: () => {
            throw new Error('appendChild failed');
          },
        },
      },
    ];

    for (const doc of cases) {
      const cleanup = addNoindexMeta(doc);
      expect(typeof cleanup).toBe('function');
      expect(() => cleanup()).not.toThrow();
      expect(() => cleanup()).not.toThrow();
    }
  });

  it('preserves this-binding on DOM methods and makes cleanup idempotent and exception-safe', () => {
    let removeCalls = 0;
    const appended: unknown[] = [];
    const head = {
      marker: 'head',
      appendChild(this: { marker: string }, node: unknown) {
        if (this.marker !== 'head') throw new TypeError('Illegal invocation');
        appended.push(node);
      },
    };
    const doc = {
      marker: 'doc',
      head,
      createElement(this: { marker: string }, tag: 'meta') {
        if (this.marker !== 'doc') throw new TypeError('Illegal invocation');
        expect(tag).toBe('meta');
        return {
          name: '',
          content: '',
          remove() {
            removeCalls += 1;
          },
        };
      },
    };

    const cleanup = addNoindexMeta(doc);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ name: 'robots', content: 'noindex,nofollow' });

    // StrictMode double cleanup only removes once.
    cleanup();
    cleanup();
    cleanup();
    expect(removeCalls).toBe(1);
  });

  it('swallows errors thrown by meta.remove and tolerates missing remove', () => {
    let throwsCount = 0;
    const throwingDoc: RobotsDocument = {
      createElement: () => ({
        name: '',
        content: '',
        remove: () => {
          throwsCount += 1;
          throw new Error('already detached');
        },
      }),
      head: { appendChild: () => undefined },
    };
    const cleanupThrowing = addNoindexMeta(throwingDoc);
    expect(() => cleanupThrowing()).not.toThrow();
    expect(() => cleanupThrowing()).not.toThrow();
    expect(throwsCount).toBe(1);

    const noRemoveDoc: RobotsDocument = {
      createElement: () => ({ name: '', content: '' }),
      head: { appendChild: () => undefined },
    };
    const cleanupNoRemove = addNoindexMeta(noRemoveDoc);
    expect(() => cleanupNoRemove()).not.toThrow();
  });
});

describe('copyText hardening (#10983)', () => {
  it('returns false on empty or non-string text without touching env', async () => {
    const writeText = vi.fn(async () => undefined);
    const execCopy = vi.fn(() => true);
    const env: CopyEnv = { clipboard: { writeText }, execCopy };

    expect(await copyText('', env)).toBe(false);
    expect(await copyText(null as unknown as string, env)).toBe(false);
    expect(await copyText(undefined as unknown as string, env)).toBe(false);
    expect(await copyText(42 as unknown as string, env)).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(execCopy).not.toHaveBeenCalled();
  });

  it('returns false on nullish or non-object env', async () => {
    expect(await copyText('hello', null)).toBe(false);
    expect(await copyText('hello', undefined)).toBe(false);
    expect(await copyText('hello')).toBe(false);
    expect(await copyText('hello', 'bad' as unknown as CopyEnv)).toBe(false);
  });

  it('guards throwing getters and non-function methods on env.clipboard and env.execCopy', async () => {
    const throwingClipboardWithFallback: CopyEnv = {
      get clipboard(): CopyEnv['clipboard'] {
        throw new Error('SecurityError');
      },
      execCopy: () => true,
    };
    expect(await copyText('hello', throwingClipboardWithFallback)).toBe(true);

    const throwingWriteTextGetter: CopyEnv = {
      clipboard: {
        get writeText(): (text: string) => Promise<void> {
          throw new Error('blocked');
        },
      },
      execCopy: () => true,
    };
    expect(await copyText('hello', throwingWriteTextGetter)).toBe(true);

    const nonFunctionWriteText = {
      clipboard: { writeText: 'nope' as unknown as (text: string) => Promise<void> },
      execCopy: () => true,
    } satisfies CopyEnv;
    expect(await copyText('hello', nonFunctionWriteText)).toBe(true);

    const syncThrowingWriteText: CopyEnv = {
      clipboard: {
        writeText: () => {
          throw new Error('sync throw');
        },
      },
      execCopy: () => true,
    };
    expect(await copyText('hello', syncThrowingWriteText)).toBe(true);

    const throwingExecCopyGetter: CopyEnv = {
      get execCopy(): CopyEnv['execCopy'] {
        throw new Error('blocked execCopy');
      },
    };
    expect(await copyText('hello', throwingExecCopyGetter)).toBe(false);

    const nonFunctionExecCopy = {
      execCopy: 123 as unknown as () => boolean,
    } satisfies CopyEnv;
    expect(await copyText('hello', nonFunctionExecCopy)).toBe(false);

    const nonBooleanExecCopy = {
      execCopy: (() => 1) as unknown as () => boolean,
    } satisfies CopyEnv;
    expect(await copyText('hello', nonBooleanExecCopy)).toBe(false);
  });

  it('preserves this-binding when invoking clipboard.writeText', async () => {
    const written: string[] = [];
    const clipboard = {
      marker: 'native-clipboard',
      async writeText(this: { marker: string }, value: string) {
        if (this.marker !== 'native-clipboard') throw new TypeError('Illegal invocation');
        written.push(value);
      },
    };
    expect(await copyText('https://app.example.test/-/minutes#tok', { clipboard })).toBe(true);
    expect(written).toEqual(['https://app.example.test/-/minutes#tok']);
  });
});

describe('parseMinutesTokenHash and minutesTokenOfHash hardening (#10983)', () => {
  const savedWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (savedWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = savedWindow;
    }
  });

  it('accepts valid 43-char tokens with leading # (44 chars) or without # (43 chars)', () => {
    expect(parseMinutesTokenHash(`#${VALID_TOKEN}`)).toBe(VALID_TOKEN);
    expect(parseMinutesTokenHash(VALID_TOKEN)).toBe(VALID_TOKEN);
  });

  it('rejects non-strings, malformed lengths, double #, invalid chars, and multi-megabyte fragments in O(1)', () => {
    const invalidInputs: unknown[] = [
      null,
      undefined,
      123,
      {},
      [],
      '',
      '#',
      `#${VALID_TOKEN.slice(0, 42)}`,
      `##${VALID_TOKEN.slice(0, 42)}`,
      `##${VALID_TOKEN}`,
      `${VALID_TOKEN}a`,
      `#${VALID_TOKEN}a`,
      `#${'!'.repeat(43)}`,
      `#${VALID_TOKEN}?x=1`,
      `#${'a'.repeat(5_000_000)}`,
    ];
    for (const input of invalidInputs) {
      expect(parseMinutesTokenHash(input)).toBeNull();
    }
  });

  it('is SSR-safe and guards missing window, missing location, non-string hash, and throwing getters', () => {
    delete (globalThis as { window?: unknown }).window;
    expect(minutesTokenOfHash()).toBeNull();

    (globalThis as { window?: unknown }).window = null;
    expect(minutesTokenOfHash()).toBeNull();

    (globalThis as { window?: unknown }).window = {};
    expect(minutesTokenOfHash()).toBeNull();

    (globalThis as { window?: unknown }).window = { location: { hash: 123 } };
    expect(minutesTokenOfHash()).toBeNull();

    (globalThis as { window?: unknown }).window = {
      get location() {
        throw new Error('SecurityError');
      },
    };
    expect(minutesTokenOfHash()).toBeNull();

    (globalThis as { window?: unknown }).window = {
      location: {
        get hash() {
          throw new Error('SecurityError');
        },
      },
    };
    expect(minutesTokenOfHash()).toBeNull();

    (globalThis as { window?: unknown }).window = { location: { hash: `#${VALID_TOKEN}` } };
    expect(minutesTokenOfHash()).toBe(VALID_TOKEN);
  });
});
