// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for the "Tải về Word (.docx)" button (#10836): base64 validation, filename and place hygiene (control, bidi, lone surrogates, path separators, NFC), the link removed even when click()
// throws, revoke timers that never throw, one sensitive read per double click, stale errors cleared on a language switch, duplicate and unknown languages ignored, a full reset on a meeting or org change
// with late answers fenced, and the error linked to the button through a scoped id.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINUTES_DOCX_MIME, type MeetingLanguage, type MinutesDocx } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const state = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  queue: [] as Array<{ promise: Promise<unknown> }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return (input: Record<string, unknown>) => {
            state.calls.push(input);
            const next = state.queue.shift();
            if (next) return next.promise;
            return Promise.reject(new Error(`unexpected call: ${path.join('.')}`));
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) };
});

// The fake DOM has no click() or remove(): an anchor records its click and leaves its parent.
const clicked: Array<{ href: string; download: string }> = [];
const proto = FakeDomNode.prototype as unknown as Record<string, unknown>;
proto.click = function (this: FakeDomNode & { href?: string; download?: string }) {
  clicked.push({ href: String(this.href ?? ''), download: String(this.download ?? '') });
};
proto.remove = function (this: FakeDomNode) {
  this.parentNode?.removeChild(this);
};

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesDocxButton, bytesOfBase64, cleanDocxFilename, cleanDocxPlace, flushDocxRevokes, saveDocx, DEFAULT_DOCX_FILENAME } = await import(
  '../src/components/meeting-minutes-docx.tsx'
);

const PK = Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64');
const fileOf = (over: Partial<MinutesDocx> = {}): MinutesDocx => ({ filename: 'Biên bản.docx', mimeType: MINUTES_DOCX_MIME, bytes: 4, contentBase64: PK, ...over });

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('bytesOfBase64, cleanDocxFilename and cleanDocxPlace', () => {
  it('reads wrapped base64, keeps empty as empty, and throws a plain Error on malformed or non-string input', () => {
    expect([...bytesOfBase64(`${PK.slice(0, 4)}\n ${PK.slice(4)}\r\n`)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(bytesOfBase64('').length).toBe(0);
    expect(() => bytesOfBase64('@@not base64@@')).toThrow(Error);
    expect(() => bytesOfBase64(null as unknown as string)).toThrow(Error);
  });

  it('strips control, bidi, lone surrogates and path separators from the filename, normalizes NFC, and falls back when nothing is left', () => {
    expect(cleanDocxFilename('..\\..//Biên bản‮\u0007\uD800.docx')).toBe('.. .. Biên bản.docx');
    expect(cleanDocxFilename('​‮\uDC00')).toBe(DEFAULT_DOCX_FILENAME);
    expect(cleanDocxFilename('..')).toBe(DEFAULT_DOCX_FILENAME);
    expect(cleanDocxFilename(undefined)).toBe(DEFAULT_DOCX_FILENAME);
    expect(cleanDocxFilename('Báo cáo 😀.docx')).toBe('Báo cáo 😀.docx');
  });

  it('scrubs the place, collapses whitespace and normalizes Vietnamese NFC', () => {
    expect(cleanDocxPlace('  Phòng​  họp\n\ttầng 3‮ ')).toBe('Phòng họp tầng 3');
    expect(cleanDocxPlace(42)).toBe('');
  });
});

describe('saveDocx', () => {
  const revoked: string[] = [];
  let blob: Blob | null = null;
  let body: FakeDomNode;

  beforeEach(() => {
    clicked.length = 0;
    revoked.length = 0;
    blob = null;
    vi.useFakeTimers();
    body = new FakeDomNode(1, 'body');
    vi.stubGlobal('URL', {
      createObjectURL: (b: Blob) => {
        blob = b;
        return 'blob:minutes';
      },
      revokeObjectURL: (u: string) => void revoked.push(u),
    });
    vi.stubGlobal('document', { createElement: (tag: string) => new FakeDomNode(1, tag), body });
  });
  afterEach(() => {
    flushDocxRevokes();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('saves under the cleaned name, defaults the Word type, and returns the name used', () => {
    expect(saveDocx(fileOf({ filename: 'a/b‮.docx', mimeType: '' as never }))).toBe('a b.docx');
    expect(clicked).toEqual([{ href: 'blob:minutes', download: 'a b.docx' }]);
    expect((blob as unknown as Blob).type).toBe(MINUTES_DOCX_MIME);
    expect(body.childNodes).toHaveLength(0);
  });

  it('removes the link even when click() throws, and still lets the address go later', () => {
    const original = proto.click;
    proto.click = () => {
      throw new Error('blocked');
    };
    try {
      expect(() => saveDocx(fileOf())).toThrow('blocked');
    } finally {
      proto.click = original;
    }
    expect(body.childNodes).toHaveLength(0);
    vi.advanceTimersByTime(10_000);
    expect(revoked).toEqual(['blob:minutes']);
  });

  it('never throws from the revoke timer, and flushDocxRevokes lets pending addresses go at once', () => {
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:x',
      revokeObjectURL: () => {
        throw new Error('gone');
      },
    });
    saveDocx(fileOf());
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();

    vi.stubGlobal('URL', { createObjectURL: () => 'blob:y', revokeObjectURL: (u: string) => void revoked.push(u) });
    saveDocx(fileOf());
    flushDocxRevokes();
    expect(revoked).toEqual(['blob:y']);
    vi.advanceTimersByTime(10_000);
    expect(revoked).toEqual(['blob:y']);
  });
});

describe('MinutesDocxButton', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    state.calls.length = 0;
    state.queue.length = 0;
    clicked.length = 0;
    client.current.clear();
  });
  afterEach(async () => {
    flushDocxRevokes();
    await dom.teardownScopedDom();
  });

  function mount() {
    const body = dom.installScopedDom();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:minutes');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const render = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en') as never}>
              {node}
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flush();
      });
    };
    const act$ = async (fn: () => void | Promise<void>) => {
      await act(async () => {
        await fn();
        await flush();
      });
    };
    const q = (sel: string) => container.querySelector(sel);
    const qAll = (sel: string) => container.querySelectorAll(sel);
    return { render, act: act$, q, qAll };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends one download on a double click and sends the cleaned place', async () => {
    const d = deferred();
    state.queue.push({ promise: d.promise });
    const m = mount();
    await m.render(<MinutesDocxButton meetingId="m1" orgSlug="acme" place={' Phòng​ họp '} />);
    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-docx"]'));
      clickNode(m.q('[data-testid="minutes-docx"]'));
    });
    expect(state.calls).toEqual([{ meetingId: 'm1', place: 'Phòng họp' }]);
    expect(m.q('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('true');
    await m.act(() => d.resolve(fileOf({ filename: 'Biên bản‮.docx' })));
    expect(clicked).toEqual([{ href: 'blob:minutes', download: 'Biên bản.docx' }]);
    expect(m.q('[data-testid="minutes-docx-status"]')?.textContent).toContain('Biên bản.docx');
    expect(m.q('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBeNull();
  });

  it('links the error to the button through a scoped id and clears it on a language switch', async () => {
    const d = deferred();
    state.queue.push({ promise: d.promise });
    const m = mount();
    await m.render(<MinutesDocxButton meetingId="m1" place="" originalLanguage="vi" availableLanguages={['en']} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-docx"]')));
    await m.act(() => d.reject(new Error('refused')));
    const button = m.q('[data-testid="minutes-docx"]');
    const describedBy = button?.getAttribute('aria-describedby') ?? '';
    expect(describedBy).not.toBe('');
    expect(m.q('[role="alert"]')?.getAttribute('id')).toBe(describedBy);
    expect(m.q('[data-testid="minutes-docx"]')?.parentNode?.parentNode?.textContent).toContain('refused');

    await m.act(() => clickNode(m.q('[data-testid="minutes-docx-lang-en"]')));
    expect(m.q('[data-testid="minutes-docx"]')?.parentNode?.parentNode?.textContent).not.toContain('refused');
    expect(m.q('[data-testid="minutes-docx"]')?.getAttribute('aria-describedby')).toBeNull();
  });

  it('ignores duplicate and unknown languages', async () => {
    const m = mount();
    await m.render(
      <MinutesDocxButton meetingId="m1" place="" originalLanguage="vi" availableLanguages={['en', 'en', 'vi', 'zh', '__proto__'] as unknown as MeetingLanguage[]} />,
    );
    expect(m.qAll('[data-testid="minutes-docx-lang-en"]')).toHaveLength(1);
    expect(m.q('[data-testid="minutes-docx-lang-zh"]')).toBeNull();
    expect(m.q('[data-testid="minutes-docx-lang-__proto__"]')).toBeNull();
    expect(m.q('[data-testid="minutes-docx-lang-vi"]')).toBeNull();
  });

  it('resets the selection on an org change and drops the late answer of the previous org', async () => {
    const d = deferred();
    state.queue.push({ promise: d.promise });
    const m = mount();
    await m.render(<MinutesDocxButton meetingId="m1" orgSlug="acme" place="" originalLanguage="vi" availableLanguages={['en']} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-docx-lang-bilingual"]')));
    expect(m.q('[data-testid="minutes-docx-lang-bilingual"]')?.getAttribute('aria-pressed')).toBe('true');
    await m.act(() => clickNode(m.q('[data-testid="minutes-docx"]')));
    expect(state.calls).toEqual([{ meetingId: 'm1', place: '', bilingual: true }]);

    await m.render(<MinutesDocxButton meetingId="m1" orgSlug="beta" place="" originalLanguage="vi" availableLanguages={['en']} />);
    expect(m.q('[data-testid="minutes-docx-lang-original"]')?.getAttribute('aria-pressed')).toBe('true');
    await m.act(() => d.resolve(fileOf()));
    expect(clicked).toEqual([]);
    expect(m.q('[data-testid="minutes-docx-status"]')?.textContent).toBe('');

    // The lock was released by the context change: the new org can download at once.
    state.queue.push({ promise: Promise.resolve(fileOf()) });
    await m.act(() => clickNode(m.q('[data-testid="minutes-docx"]')));
    expect(state.calls).toHaveLength(2);
    expect(clicked).toHaveLength(1);
  });

  it('keeps 44 px targets on every button', async () => {
    const m = mount();
    await m.render(<MinutesDocxButton meetingId="m1" place="" originalLanguage="vi" availableLanguages={['en']} />);
    for (const id of ['minutes-docx', 'minutes-docx-lang-original', 'minutes-docx-lang-en', 'minutes-docx-lang-bilingual']) {
      expect(m.q(`[data-testid="${id}"]`)?.getAttribute('class') ?? '').toContain('min-h-11');
    }
    expect(en.meetings.minutes.docx).toBeTruthy();
  });
});
