// SPDX-License-Identifier: AGPL-3.0-only
// The second-language version of the published minutes on the meeting page (#4777): the segments the review works on are the ones the translation run works on, in the order the server reads
// them; the review starts from Vy's checked text with a refused segment empty; only segments with text are sent, in the original's order; readers get a switch only when a version is
// published, with the original first; and the recorder sees the review only when they have a translation of the shared minutes to review or a version to take down.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };
type QueueEntry = { value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } };

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const state = vi.hoisted(() => ({
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  callQueue: {} as Record<string, QueueEntry[]>,
  queryQueue: {} as Record<string, QueueEntry[]>,
  sourceHash: 'hash-v1',
  copyHandler: null as ((text: string) => Promise<boolean>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string; to?: string } }) => {
            const route = path.join('.');
            const queryKey =
              route === 'meetings.translation.source'
                ? [...path, opts?.input?.meetingId ?? '', opts?.input?.to ?? '']
                : path;
            return {
              queryKey,
              queryFn: async () => {
                const next = state.queryQueue[route]?.shift();
                if (next && 'deferred' in next) return next.deferred.promise;
                if (next && 'error' in next) throw next.error;
                if (next && 'value' in next) return next.value;
                if (route === 'meetings.translation.source') return { hash: state.sourceHash };
                const cached = client.current.getQueryData(queryKey) ?? client.current.getQueryData(path);
                if (cached !== undefined) return cached;
                throw new Error(`not fetched: ${route}`);
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, input });
            const next = state.callQueue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.minutesVersion.publish') {
              const segments = Array.isArray(input.segments) ? input.segments.length : 1;
              return { meetingId: input.meetingId, language: input.language, segments };
            }
            if (route === 'meetings.minutesVersion.unpublish') {
              return { meetingId: input.meetingId, language: input.language, removed: true };
            }
            throw new Error(`unexpected rpc call: ${route}`);
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/meeting-insights-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-insights-workbench.ts')>();
  return {
    ...actual,
    copyInsightsText: (text: string) => (state.copyHandler ? state.copyHandler(text) : actual.copyInsightsText(text)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesVersionPublisher, MinutesVersionSwitch, draftFrom, missingParts, publishable, segmentsOf } = await import('../src/components/meeting-minutes-version.tsx');

const ITEM = '11111111-1111-4111-8111-111111111111';
const original = {
  summary: 'Chốt báo giá 1.250.000 cho khách A.',
  decisions: ['Giữ giá cũ', '  '],
  items: [
    { id: ITEM, title: 'Gửi báo giá' },
    { id: '22222222-2222-4222-8222-222222222222', title: '' },
  ],
};

describe('segmentsOf', () => {
  it("lists the summary, each decision and each item title that has text, in the server's order and keys", () => {
    expect(segmentsOf(original).map((s) => s.key)).toEqual(['summary', 'decision:0', `item:${ITEM}`]);
    expect(segmentsOf({ summary: ' ', decisions: [], items: [] })).toEqual([]);
  });
});

describe('draftFrom and publishable', () => {
  const translated = [
    { key: 'summary', text: 'Quote of 1,250,000 agreed for customer A.', state: 'warn' as const, codes: ['NAME_ADDED' as const] },
    { key: 'decision:0', text: '', state: 'refused' as const, codes: ['UNCHANGED' as const] },
  ];

  it('starts from the checked text and leaves a refused or missing segment empty', () => {
    expect(draftFrom(original, translated)).toEqual({ summary: 'Quote of 1,250,000 agreed for customer A.', 'decision:0': '', [`item:${ITEM}`]: '' });
  });

  it("sends only segments with text, trimmed, in the original's order", () => {
    const draft = { summary: ' Quote agreed. ', 'decision:0': '', [`item:${ITEM}`]: 'Send the quote', stray: 'not a segment' };
    expect(publishable(original, draft)).toEqual([
      { key: 'summary', text: 'Quote agreed.' },
      { key: `item:${ITEM}`, text: 'Send the quote' },
    ]);
    expect(publishable(original, {})).toEqual([]);
  });

  it('names the segments with no text yet, so the publish waits for the whole minutes (#5784)', () => {
    expect(missingParts(original, {})).toEqual(['summary', 'decision:0', `item:${ITEM}`]);
    expect(missingParts(original, { summary: 'Quote agreed.', 'decision:0': '  ', [`item:${ITEM}`]: 'Send the quote' })).toEqual(['decision:0']);
    expect(missingParts(original, { summary: 'a', 'decision:0': 'b', [`item:${ITEM}`]: 'c', stray: '' })).toEqual([]);
    expect(missingParts({ summary: ' ', decisions: [], items: [] }, {})).toEqual([]);
  });
});

function renderSwitch(versions: unknown[] | null, locale: 'en' | 'vi' = 'en') {
  client.current.clear();
  if (versions !== null) client.current.setQueryData(['meetings', 'minutesVersion', 'get'], { meetingId: 'm1', from: 'vi', versions });
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MinutesVersionSwitch meetingId="m1" original={original}>
          <p>ORIGINAL TEXT</p>
        </MinutesVersionSwitch>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('the reader\'s switch', () => {
  it('shows only the original when no version is published', () => {
    expect(renderSwitch(null)).toBe('<p>ORIGINAL TEXT</p>');
    expect(renderSwitch([])).toBe('<p>ORIGINAL TEXT</p>');
  });

  it('shows the original first, with a switch to each published language', () => {
    const html = renderSwitch([{ language: 'en', publishedAt: '2026-11-25T03:00:00.000Z', segments: [{ key: 'summary', text: 'Quote agreed.' }] }]);
    expect(html).toContain('ORIGINAL TEXT');
    expect(html).not.toContain('Quote agreed.');
    expect(html).toContain('Original');
    expect(html).toContain('English');
    expect(html).toContain('aria-pressed="true"');
    expect(renderSwitch([{ language: 'en', publishedAt: '2026-11-25T03:00:00.000Z', segments: [{ key: 'summary', text: 'Quote agreed.' }] }], 'vi')).toContain('Bản gốc');
  });
});

describe('the recorder\'s review', () => {
  const render = (mine: unknown, versions: unknown, orig = original) => {
    client.current.clear();
    if (mine !== null) client.current.setQueryData(['meetings', 'translation', 'get'], mine);
    if (versions !== null) client.current.setQueryData(['meetings', 'minutesVersion', 'get'], versions);
    return renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MinutesVersionPublisher meetingId="m1" original={orig} />
        </IntlProvider>
      </QueryClientProvider>,
    );
  };
  const translation = (stale: boolean) => ({ meetingId: 'm1', translations: [{ stage: 'published', from: 'vi', to: 'en', stale, createdAt: '2026-11-25', segments: [{ key: 'summary', text: 'Quote agreed.', state: 'ok', codes: [] }] }] });

  it('stays hidden until versions load or when the original has no segments, and offers manual publishing when AI is off or stale (#8238)', () => {
    expect(render(null, null)).toBe('');
    expect(render(null, { meetingId: 'm1', from: 'vi', versions: [] }, { summary: ' ', decisions: [], items: [] })).toBe('');
    const manual = render({ meetingId: 'm1', translations: [] }, { meetingId: 'm1', from: 'vi', versions: [] });
    expect(manual).toContain('Write and publish translation');
    expect(manual).not.toContain('Review and publish the translation');
    // A stale Vy translation is never treated as a ready AI draft; the recorder still sees the manual publish option.
    const stale = render(translation(true), { meetingId: 'm1', from: 'vi', versions: [] });
    expect(stale).toContain('Write and publish translation');
    expect(stale).not.toContain('Review and publish the translation');
    // A published version with no fresh Vy translation offers manual editing and take-down.
    const editPub = render(null, { meetingId: 'm1', from: 'vi', versions: [{ language: 'en', publishedAt: '2026-11-25T03:00:00.000Z', segments: [{ key: 'summary', text: 'Quote agreed.' }] }] });
    expect(editPub).toContain('Edit published translation');
    expect(editPub).toContain('Take down translation');
  });

  it('offers the review of a current translation, and a published version can be taken down', () => {
    const html = render(translation(false), { meetingId: 'm1', from: 'vi', versions: [] });
    expect(html).toContain('Review and publish the translation');
    const published = render(translation(false), { meetingId: 'm1', from: 'vi', versions: [{ language: 'en', publishedAt: '2026-11-25T03:00:00.000Z', segments: [{ key: 'summary', text: 'Quote agreed.' }] }] });
    expect(published).toContain('Publish the translation again');
    expect(published).toContain('Take down translation');
  });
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
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected a field');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const mv = en.meetings.results.minutesVersion;

function fullReadyTranslation(to: 'en' | 'ja', prefix: string) {
  return {
    stage: 'published' as const,
    from: 'vi' as const,
    to,
    stale: false,
    createdAt: '2026-12-15T00:00:00.000Z',
    segments: [
      { key: 'summary', text: `${prefix}-summary`, state: 'ok' as const, codes: [] as const },
      { key: 'decision:0', text: `${prefix}-decision`, state: 'ok' as const, codes: [] as const },
      { key: `item:${ITEM}`, text: `${prefix}-item`, state: 'ok' as const, codes: [] as const },
    ],
  };
}

function publishedVersion(language: 'en' | 'ja', prefix: string) {
  return {
    language,
    publishedAt: '2026-12-15T00:00:00.000Z',
    segments: [
      { key: 'summary', text: `${prefix}-summary` },
      { key: 'decision:0', text: `${prefix}-decision` },
      { key: `item:${ITEM}`, text: `${prefix}-item` },
    ],
  };
}

describe('MinutesVersionPublisher hardening (#10014)', () => {
  const dom = createScopedDomHarness(() => {
    client.current.clear();
    state.calls.length = 0;
    state.callQueue = {};
    state.queryQueue = {};
    state.sourceHash = 'hash-v1';
    state.copyHandler = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  function mount() {
    const body = dom.installScopedDom();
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
    const act$ = async (fn: () => void) => {
      await act(async () => {
        fn();
        await flush();
      });
    };
    const q = (sel: string) => container.querySelector(sel);
    const publishCalls = () => state.calls.filter((c) => c.route === 'meetings.minutesVersion.publish');
    const unpublishCalls = () => state.calls.filter((c) => c.route === 'meetings.minutesVersion.unpublish');
    return { container, root, render, act: act$, q, publishCalls, unpublishCalls };
  }

  it('announces unpublished after publish then unpublish and clears stale errors on cancel, reopen, and opposing mutations', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get'], { meetingId: 'm1', from: 'vi', versions: [] });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);

    // AI-off manual entry, then publish.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    await m.act(() => {
      setFieldValue(m.q('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea'), 'Manual summary');
      setFieldValue(m.q('[data-testid="minutes-version-segment-decision:0"]')?.querySelector('textarea'), 'Manual decision');
      setFieldValue(m.q(`[data-testid="minutes-version-segment-item:${ITEM}"]`)?.querySelector('textarea'), 'Manual item');
    });
    state.queryQueue['meetings.minutesVersion.get'] = [
      { value: { meetingId: 'm1', from: 'vi', versions: [publishedVersion('en', 'manual')] } },
    ];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-publish"]')));
    expect(m.q('[data-testid="minutes-version-editor"]')).toBeNull();
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.published);

    // Unpublish immediately after publish must announce "unpublished", never stay stuck on "published".
    state.queryQueue['meetings.minutesVersion.get'] = [
      { value: { meetingId: 'm1', from: 'vi', versions: [publishedVersion('en', 'manual')] } },
    ];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.unpublished);

    // Failed unpublish error is cleared when reopening the editor.
    state.callQueue['meetings.minutesVersion.unpublish'] = [{ error: new Error('unpublish failed') }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.container.textContent).toContain('unpublish failed');
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe('');
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expect(m.container.textContent).not.toContain('unpublish failed');

    // Failed publish error is cleared by Cancel.
    state.callQueue['meetings.minutesVersion.publish'] = [{ error: new Error('publish failed') }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-publish"]')));
    expect(m.container.textContent).toContain('publish failed');
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-cancel"]')));
    expect(m.q('[data-testid="minutes-version-editor"]')).toBeNull();
    expect(m.container.textContent).not.toContain('publish failed');

    // Opposing mutation clears prior error: publish error cleared by unpublish; unpublish error cleared by publish or cancel.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    state.callQueue['meetings.minutesVersion.publish'] = [{ error: new Error('publish failed again') }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-publish"]')));
    expect(m.container.textContent).toContain('publish failed again');
    state.queryQueue['meetings.minutesVersion.get'] = [
      { value: { meetingId: 'm1', from: 'vi', versions: [publishedVersion('en', 'manual')] } },
    ];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.container.textContent).not.toContain('publish failed again');
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.unpublished);

    // Unpublish error while editor is open is cleared by Cancel.
    state.callQueue['meetings.minutesVersion.unpublish'] = [{ error: new Error('unpublish while open failed') }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.container.textContent).toContain('unpublish while open failed');
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-cancel"]')));
    expect(m.container.textContent).not.toContain('unpublish while open failed');

    // Unpublish error while editor is open is cleared by Publish.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    state.callQueue['meetings.minutesVersion.unpublish'] = [{ error: new Error('unpublish before publish failed') }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.container.textContent).toContain('unpublish before publish failed');
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-publish"]')));
    expect(m.container.textContent).not.toContain('unpublish before publish failed');
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.published);
  });

  it('snapshots publish variables and disables language switch, unpublish, and cross-mutation triggers while publish is in flight', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get'], {
      meetingId: 'm1',
      translations: [fullReadyTranslation('en', 'en'), fullReadyTranslation('ja', 'ja')],
    });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [publishedVersion('en', 'en')],
    });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-lang-ja"]')));
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.getAttribute('aria-pressed')).toBe('true');

    const pendingPublish = deferred();
    state.callQueue['meetings.minutesVersion.publish'] = [{ deferred: pendingPublish }];

    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-version-publish"]'));
      // Rapid second submit in the same tick must not fire a second request.
      clickNode(m.q('[data-testid="minutes-version-publish"]'));
    });

    expect(m.publishCalls()).toHaveLength(1);
    expect(m.publishCalls()[0]?.input).toEqual({
      meetingId: 'm1',
      language: 'ja',
      hash: 'hash-v1',
      segments: [
        { key: 'summary', text: 'ja-summary' },
        { key: 'decision:0', text: 'ja-decision' },
        { key: `item:${ITEM}`, text: 'ja-item' },
      ],
    });
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-cancel"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-lang-en"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-unpublish-en"]')?.disabled).toBe(true);

    // Clicking disabled language switch or unpublish while publish is in flight has no effect.
    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-version-lang-en"]'));
      clickNode(m.q('[data-testid="minutes-version-unpublish-en"]'));
      m.q('textarea')?.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
    });
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.unpublishCalls()).toHaveLength(0);
    expect(m.publishCalls()).toHaveLength(1);

    await m.act(() => pendingPublish.resolve({ meetingId: 'm1', language: 'ja', segments: 3 }));
    expect(m.q('[data-testid="minutes-version-editor"]')).toBeNull();
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.published);
    expect(m.q('[data-testid="minutes-version-unpublish-en"]')?.disabled).toBe(false);
  });

  it('disables open, publish, cancel, language switch, and unpublish triggers while unpublish is in flight', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get'], {
      meetingId: 'm1',
      translations: [fullReadyTranslation('en', 'en'), fullReadyTranslation('ja', 'ja')],
    });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [publishedVersion('en', 'en')],
    });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);

    // Editor closed: Open and Unpublish are disabled while unpublish is pending.
    const pending1 = deferred();
    state.callQueue['meetings.minutesVersion.unpublish'] = [{ deferred: pending1 }];
    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-version-unpublish-en"]'));
      clickNode(m.q('[data-testid="minutes-version-unpublish-en"]'));
    });
    expect(m.unpublishCalls()).toHaveLength(1);
    expect(m.q('[data-testid="minutes-version-open"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-unpublish-en"]')?.disabled).toBe(true);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expect(m.q('[data-testid="minutes-version-editor"]')).toBeNull();

    await m.act(() => pending1.resolve({ meetingId: 'm1', language: 'en', removed: true }));
    expect(m.q('[data-testid="minutes-version-open"]')?.disabled).toBe(false);
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.unpublished);

    // Editor open: Publish, Cancel, language switch, and shortcut are disabled while unpublish is pending.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(false);
    const pending2 = deferred();
    state.callQueue['meetings.minutesVersion.unpublish'] = [{ deferred: pending2 }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-cancel"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-lang-en"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.disabled).toBe(true);
    await m.act(() => {
      m.q('textarea')?.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(m.publishCalls()).toHaveLength(0);

    await m.act(() => pending2.resolve({ meetingId: 'm1', language: 'en', removed: true }));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(false);
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.unpublished);
  });

  it('keeps publish disabled while translation.source is refetching on reopen and submits the fresh hash', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get'], {
      meetingId: 'm1',
      translations: [fullReadyTranslation('en', 'en')],
    });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get'], { meetingId: 'm1', from: 'vi', versions: [] });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);

    // First open caches hash-v1.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(false);

    // Close editor, then reopen while source is refetching a newer hash-v2.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-cancel"]')));
    const refetchGate = deferred<{ hash: string }>();
    state.queryQueue['meetings.translation.source'] = [{ deferred: refetchGate }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));

    // Cached hash-v1 is present, yet Publish must stay disabled until refetch completes.
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    await m.act(() => {
      m.q('textarea')?.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
    });
    expect(m.publishCalls()).toHaveLength(0);

    await m.act(() => refetchGate.resolve({ hash: 'hash-v2' }));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(false);
    await m.act(() => {
      m.q('textarea')?.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
    });
    expect(m.publishCalls()).toHaveLength(1);
    expect(m.publishCalls()[0]?.input.hash).toBe('hash-v2');

    // If a subsequent refetch fails while stale data remains cached, Publish stays disabled.
    state.queryQueue['meetings.translation.source'] = [{ error: new Error('source unavailable') }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expect(m.container.textContent).toContain('source unavailable');
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
  });

  it('guards async clipboard promises against rejection and stale writes after language switch, cancel, and unmount', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      client.current.setQueryData(['meetings', 'translation', 'get'], {
        meetingId: 'm1',
        translations: [fullReadyTranslation('en', 'en'), fullReadyTranslation('ja', 'ja')],
      });
      client.current.setQueryData(['meetings', 'minutesVersion', 'get'], { meetingId: 'm1', from: 'vi', versions: [] });

      const m = mount();
      await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));

      // 1. Late resolve after language switch must not write a stale copy note.
      const copyAfterSwitch = deferred<boolean>();
      state.copyHandler = () => copyAfterSwitch.promise;
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-lang-ja"]')));
      await m.act(() => copyAfterSwitch.resolve(true));
      expect(m.q('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toBe('');

      // 2. Rejecting clipboard promise while editor stays open reports failure without unhandled rejection.
      const copyRejectOpen = deferred<boolean>();
      state.copyHandler = () => copyRejectOpen.promise;
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
      await m.act(() => copyRejectOpen.reject(new Error('clipboard denied')));
      expect(m.q('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toBe(mv.copyVersionFailed);

      // 3. Late rejection after Cancel must not throw or leave stale copy notes on reopen.
      const copyAfterCancel = deferred<boolean>();
      state.copyHandler = () => copyAfterCancel.promise;
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-cancel"]')));
      await m.act(() => copyAfterCancel.reject(new Error('clipboard denied after cancel')));
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
      expect(m.q('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toBe('');

      // 4. Late resolve after meeting change (key remount) must not write stale copy notes.
      const copyAfterMeetingChange = deferred<boolean>();
      state.copyHandler = () => copyAfterMeetingChange.promise;
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
      await m.render(<MinutesVersionPublisher meetingId="m2" original={original} />);
      await m.act(() => copyAfterMeetingChange.resolve(true));
      expect(m.q('[data-testid="minutes-version-editor"]')).toBeNull();
      expect(m.q('[data-testid="minutes-version-orig-copy-status"]')).toBeNull();

      // 5. Late rejection after unmount must not trigger unhandledRejection.
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
      const copyAfterUnmount = deferred<boolean>();
      state.copyHandler = () => copyAfterUnmount.promise;
      await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
      await act(async () => {
        m.root.unmount();
        await flush();
      });
      await m.act(() => copyAfterUnmount.reject(new Error('clipboard denied after unmount')));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
