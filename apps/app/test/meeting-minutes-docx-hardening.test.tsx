// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for the "Tải về Word (.docx)" button (#10836): scoped error aria-describedby
// linking, clearing stale failures on every language mode switch, place whitespace collapsing and
// Unicode hygiene, optional orgSlug prop fencing and state reset, double-click lock, duplicate and
// unknown language filtering, and 44 px touch targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINUTES_DOCX_MIME, type MeetingLanguage, type MinutesDocx } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

const state = vi.hoisted(() => ({
  fallbackClient: null as unknown as QueryClient,
  calls: [] as Array<Record<string, unknown>>,
  queue: [] as Array<{ promise: Promise<unknown> }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.fallbackClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error(`not fetched: ${path.join('.')}`)),
          });
        }
        if (prop === 'call') {
          return (input: Record<string, unknown>) => {
            state.calls.push(input);
            const next = state.queue.shift();
            if (next) return next.promise;
            return Promise.reject(new Error(`unexpected call: ${path.join('.')}`));
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.fallbackClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesDocxButton, bytesOfBase64, saveDocx } = await import('../src/components/meeting-minutes-docx.tsx');

const PK = Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64');
const fileOf = (over: Partial<MinutesDocx> = {}): MinutesDocx => ({
  filename: 'Biên bản.docx',
  mimeType: MINUTES_DOCX_MIME,
  bytes: 4,
  contentBase64: PK,
  ...over,
});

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
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('saveDocx revoke resilience (#10836)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('never throws from the revoke timer when URL.revokeObjectURL fails and keeps bytesOfBase64 strict', () => {
    expect([...bytesOfBase64(`${PK.slice(0, 4)}\n ${PK.slice(4)}\r\n`)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(bytesOfBase64('').length).toBe(0);
    expect(() => bytesOfBase64('@@not base64@@')).toThrow(Error);
    expect(() => bytesOfBase64(null as unknown as string)).toThrow(TypeError);

    const body = new FakeDomNode(1, 'body');
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:docx-resilient',
      revokeObjectURL: () => {
        throw new Error('gone');
      },
    });
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        download: '',
        click: () => undefined,
        remove: () => undefined,
      }),
      body,
    });

    saveDocx(fileOf());
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
  });
});

describe('MinutesDocxButton hardening (#10836)', () => {
  const dom = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;
  let qc: QueryClient;
  let clicked: Array<{ href: string; download: string }>;
  let revoked: string[];
  let urlCounter: number;

  beforeEach(() => {
    state.calls.length = 0;
    state.queue.length = 0;
    clicked = [];
    revoked = [];
    urlCounter = 0;
    setCurrentOrg('acme');
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });

    const body = dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const origCreateElement = globalThis.document.createElement.bind(globalThis.document);
    vi.spyOn(globalThis.document, 'createElement').mockImplementation(((tagName: string) => {
      const node = origCreateElement(tagName) as unknown as FakeDomNode & {
        href: string;
        download: string;
        click: () => void;
        remove: () => void;
      };
      if (tagName.toLowerCase() === 'a') {
        node.href = '';
        node.download = '';
        node.click = () => {
          clicked.push({ href: node.href, download: node.download });
        };
        node.remove = () => {
          node.parentNode?.removeChild(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof globalThis.document.createElement);

    vi.stubGlobal('URL', {
      createObjectURL: () => {
        urlCounter += 1;
        return `blob:minutes-${urlCounter}`;
      },
      revokeObjectURL: (u: string) => {
        revoked.push(u);
      },
    });

    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    dom.setMountedRoot(root);
  });

  afterEach(async () => {
    setCurrentOrg(null);
    await dom.teardownScopedDom();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={qc}>
            <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en') as never}>
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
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

  it('sends one download on a double click and collapses whitespace, line breaks, and unsafe Unicode in place', async () => {
    const d = deferred();
    state.queue.push({ promise: d.promise });
    await render(<MinutesDocxButton meetingId="m1" orgSlug="acme" place={'  Pho\u0300ng\u200B  ho\u0323p\n\ttầng 3\u202E\uD800  '} />);
    await act$(() => {
      clickNode(q('[data-testid="minutes-docx"]'));
      clickNode(q('[data-testid="minutes-docx"]'));
    });
    expect(state.calls).toEqual([{ meetingId: 'm1', place: 'Phòng họp tầng 3' }]);
    expect(q('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('true');
    await act$(() => d.resolve(fileOf({ filename: 'Bie\u0302n ba\u0309n\u202E.docx' })));
    expect(clicked).toEqual([{ href: 'blob:minutes-1', download: 'Biên bản.docx' }]);
    expect(q('[data-testid="minutes-docx-status"]')?.textContent).toContain('Biên bản.docx');
    expect(q('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('false');
  });

  it('strips BOM without inserting spaces inside place', async () => {
    state.queue.push({ promise: Promise.resolve(fileOf()) });
    await render(<MinutesDocxButton meetingId="m1" orgSlug="acme" place={'Phòng\uFEFFhọp'} />);
    await act$(() => clickNode(q('[data-testid="minutes-docx"]')));
    expect(state.calls).toEqual([{ meetingId: 'm1', place: 'Phònghọp' }]);
  });

  it('links the error banner to the button via scoped aria-describedby and clears it on every language mode switch', async () => {
    await render(<MinutesDocxButton meetingId="m1" place="" originalLanguage="vi" availableLanguages={['en']} />);
    expect(q('[data-testid="minutes-docx"]')?.getAttribute('aria-describedby')).toBeNull();

    const triggerFailure = async (message: string) => {
      const d = deferred();
      state.queue.push({ promise: d.promise });
      await act$(() => clickNode(q('[data-testid="minutes-docx"]')));
      await act$(() => d.reject(new Error(message)));
      const button = q('[data-testid="minutes-docx"]');
      const describedBy = button?.getAttribute('aria-describedby') ?? '';
      expect(describedBy).not.toBe('');
      expect(q('[role="alert"]')?.getAttribute('id')).toBe(describedBy);
      expect(container.textContent).toContain(message);
    };

    // Switch to translated language clears the error and aria-describedby.
    await triggerFailure('refused-1');
    await act$(() => clickNode(q('[data-testid="minutes-docx-lang-en"]')));
    expect(container.textContent).not.toContain('refused-1');
    expect(q('[role="alert"]')).toBeNull();
    expect(q('[data-testid="minutes-docx"]')?.getAttribute('aria-describedby')).toBeNull();

    // Switch to bilingual clears the error and aria-describedby.
    await triggerFailure('refused-2');
    await act$(() => clickNode(q('[data-testid="minutes-docx-lang-bilingual"]')));
    expect(container.textContent).not.toContain('refused-2');
    expect(q('[role="alert"]')).toBeNull();
    expect(q('[data-testid="minutes-docx"]')?.getAttribute('aria-describedby')).toBeNull();

    // Switch back to original clears the error and aria-describedby.
    await triggerFailure('refused-3');
    await act$(() => clickNode(q('[data-testid="minutes-docx-lang-original"]')));
    expect(container.textContent).not.toContain('refused-3');
    expect(q('[role="alert"]')).toBeNull();
    expect(q('[data-testid="minutes-docx"]')?.getAttribute('aria-describedby')).toBeNull();
  });

  it('ignores duplicate and unknown languages including prototype property names', async () => {
    await render(
      <MinutesDocxButton
        meetingId="m1"
        place=""
        originalLanguage="vi"
        availableLanguages={['en', 'en', 'vi', 'zh', '__proto__'] as unknown as MeetingLanguage[]}
      />,
    );
    expect(qAll('[data-testid="minutes-docx-lang-en"]')).toHaveLength(1);
    expect(q('[data-testid="minutes-docx-lang-zh"]')).toBeNull();
    expect(q('[data-testid="minutes-docx-lang-__proto__"]')).toBeNull();
    expect(q('[data-testid="minutes-docx-lang-vi"]')).toBeNull();
  });

  it('resets selection, flushes pending revokes, and fences late answers when orgSlug prop changes', async () => {
    // First complete a download in org acme so there is a pending blob revoke handle.
    state.queue.push({ promise: Promise.resolve(fileOf({ filename: 'acme-first.docx' })) });
    await render(<MinutesDocxButton meetingId="m1" orgSlug="acme" place="" originalLanguage="vi" availableLanguages={['en']} />);
    await act$(() => clickNode(q('[data-testid="minutes-docx"]')));
    expect(clicked).toEqual([{ href: 'blob:minutes-1', download: 'acme-first.docx' }]);

    // Select bilingual and start a second in-flight download in acme.
    const d = deferred();
    state.queue.push({ promise: d.promise });
    await act$(() => clickNode(q('[data-testid="minutes-docx-lang-bilingual"]')));
    expect(q('[data-testid="minutes-docx-lang-bilingual"]')?.getAttribute('aria-pressed')).toBe('true');
    await act$(() => clickNode(q('[data-testid="minutes-docx"]')));
    expect(state.calls[1]).toEqual({ meetingId: 'm1', place: '', bilingual: true });

    // Switch orgSlug prop to beta even before global getCurrentOrg updates.
    await render(<MinutesDocxButton meetingId="m1" orgSlug="beta" place="" originalLanguage="vi" availableLanguages={['en']} />);
    expect(q('[data-testid="minutes-docx-lang-original"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-testid="minutes-docx-status"]')?.textContent).toBe('');
    expect(revoked).toEqual(['blob:minutes-1']);

    // Late answer from acme is dropped cleanly.
    await act$(() => d.resolve(fileOf({ filename: 'acme-late.docx' })));
    expect(clicked).toHaveLength(1);
    expect(q('[data-testid="minutes-docx-status"]')?.textContent).toBe('');

    // The lock was released by the orgSlug change: beta can download immediately.
    state.queue.push({ promise: Promise.resolve(fileOf({ filename: 'beta.docx' })) });
    await act$(() => clickNode(q('[data-testid="minutes-docx"]')));
    expect(state.calls).toHaveLength(3);
    expect(clicked).toHaveLength(2);
    expect(clicked[1]).toEqual({ href: 'blob:minutes-2', download: 'beta.docx' });
  });

  it('keeps 44 px targets on every button', async () => {
    await render(<MinutesDocxButton meetingId="m1" place="" originalLanguage="vi" availableLanguages={['en']} />);
    for (const id of ['minutes-docx', 'minutes-docx-lang-original', 'minutes-docx-lang-en', 'minutes-docx-lang-bilingual']) {
      expect(q(`[data-testid="${id}"]`)?.getAttribute('class') ?? '').toContain('min-h-11');
    }
    expect(en.meetings.minutes.docx).toBeTruthy();
  });
});
