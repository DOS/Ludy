// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MinutesVersionPublisher and MinutesVersionSwitch (#10715):
// invisible/control/tag/lone-surrogate sanitization and Vietnamese NFC normalization,
// per-instance useId() DOM ID uniqueness, source freshness validation, active-language unpublish sync,
// VersionCopyAction and Copy original concurrency/empty/stale-feedback guards, and 44 px mobile touch targets.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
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
  sourcePayload: { meetingId: 'm1', stage: 'published', from: 'vi', to: 'en', hash: 'hash-v1', segments: [] } as Record<string, unknown>,
  copyCalls: [] as string[],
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
                : route === 'meetings.minutesVersion.get' || route === 'meetings.translation.get'
                  ? [...path, opts?.input?.meetingId ?? '']
                  : path;
            return {
              queryKey,
              queryFn: async () => {
                const next = state.queryQueue[route]?.shift();
                if (next && 'deferred' in next) return next.deferred.promise;
                if (next && 'error' in next) throw next.error;
                if (next && 'value' in next) return next.value;
                if (route === 'meetings.translation.source') {
                  return {
                    ...state.sourcePayload,
                    meetingId: state.sourcePayload.meetingId ?? opts?.input?.meetingId ?? 'm1',
                    to: state.sourcePayload.to ?? opts?.input?.to ?? 'en',
                  };
                }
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
    copyInsightsText: (text: string) => {
      state.copyCalls.push(text);
      return state.copyHandler ? state.copyHandler(text) : Promise.resolve(true);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MinutesVersionPublisher,
  MinutesVersionSwitch,
  cleanSegmentText,
  draftFrom,
  missingParts,
  publishable,
  segmentsOf,
} = await import('../src/components/meeting-minutes-version.tsx');

const ITEM = '11111111-1111-4111-8111-111111111111';
const original = {
  summary: 'Chốt báo giá 1.250.000 cho khách A.',
  decisions: ['Giữ giá cũ'],
  items: [{ id: ITEM, title: 'Gửi báo giá' }],
};

const mv = en.meetings.results.minutesVersion;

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

function publishedVersion(language: 'en' | 'ja', prefix: string, publishedAt = '2026-12-15T00:00:00.000Z') {
  return {
    language,
    publishedAt,
    segments: [
      { key: 'summary', text: `${prefix}-summary` },
      { key: 'decision:0', text: `${prefix}-decision` },
      { key: `item:${ITEM}`, text: `${prefix}-item` },
    ],
  };
}

function expectMobileTarget(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected button node');
  const cls = node.getAttribute('class') ?? '';
  expect(cls).toContain('max-md:min-h-11');
  expect(cls).toContain('max-md:min-w-11');
}

describe('cleanSegmentText, segmentsOf, publishable, and missingParts hardening (#10715)', () => {
  it('strips control, format/bidi, Unicode tag, and lone-surrogate chars while normalizing Vietnamese NFD to NFC', () => {
    expect(cleanSegmentText(' \u200B\uFEFF\u202E\u2066\u0007\u{E0001}\u{E0041}\uDC00\uD800 ')).toBe('');
    expect(cleanSegmentText('\uD800')).toBe('');
    expect(cleanSegmentText('\uDC00')).toBe('');
    expect(cleanSegmentText('Tie\u0302\u0301ng Vie\u0323\u0302t\u200B')).toBe('Tiếng Việt');
    expect(cleanSegmentText('Line 1\r\nLine 2\u2028Line 3')).toBe('Line 1\nLine 2\nLine 3');
    expect(cleanSegmentText('Valid emoji 😀 stays')).toBe('Valid emoji 😀 stays');
    expect(cleanSegmentText(null)).toBe('');
    expect(cleanSegmentText(42)).toBe('');
  });

  it('guards segmentsOf against malformed/non-array decisions or items and invisible-only entries', () => {
    const malformed = {
      summary: 'Tie\u0302\u0301ng Vie\u0323\u0302t',
      decisions: ['\u200B\uFEFF', null, 123, 'Quye\u0302\u0301t đi\u0323nh 1'],
      items: [
        null,
        { id: '', title: 'Missing id' },
        { id: ITEM, title: '\u202E\uD800\u{E0041}' },
        { id: '22222222-2222-4222-8222-222222222222', title: 'Gu\u031b\u0309i ba\u0301o gia\u0301' },
      ],
    } as unknown as Parameters<typeof segmentsOf>[0];

    expect(segmentsOf(malformed)).toEqual([
      { key: 'summary', text: 'Tiếng Việt' },
      { key: 'decision:3', text: 'Quyết định 1' },
      { key: 'item:22222222-2222-4222-8222-222222222222', text: 'Gửi báo giá' },
    ]);

    const nonArrays = {
      summary: 'Summary',
      decisions: 'not-an-array',
      items: { bad: true },
    } as unknown as Parameters<typeof segmentsOf>[0];
    expect(segmentsOf(nonArrays)).toEqual([{ key: 'summary', text: 'Summary' }]);
    expect(segmentsOf(null as unknown as Parameters<typeof segmentsOf>[0])).toEqual([]);
  });

  it('treats invisible-only drafts as missing in missingParts and excludes them in publishable while normalizing NFD to NFC', () => {
    const invisibleDraft = {
      summary: '\u200B\uFEFF\u202E\u{E0001}\uD800',
      'decision:0': 'Tie\u0302\u0301ng Vie\u0323\u0302t\u200C',
      [`item:${ITEM}`]: '\u0000\u001F\u061C\uDC00',
    };
    expect(missingParts(original, invisibleDraft)).toEqual(['summary', `item:${ITEM}`]);
    expect(publishable(original, invisibleDraft)).toEqual([{ key: 'decision:0', text: 'Tiếng Việt' }]);
  });

  it('normalizes checked Vy translation text in draftFrom and ignores malformed entries', () => {
    const translated = [
      null,
      { key: 'summary', text: 'Tie\u0302\u0301ng Vie\u0323\u0302t\u200B', state: 'ok', codes: [] },
      { key: 'decision:0', text: '\u200B\uFEFF', state: 'ok', codes: [] },
    ] as unknown as Parameters<typeof draftFrom>[1];
    expect(draftFrom(original, translated)).toEqual({
      summary: 'Tiếng Việt',
      'decision:0': '',
      [`item:${ITEM}`]: '',
    });
  });
});

describe('MinutesVersionPublisher and MinutesVersionSwitch mounted hardening (#10715)', () => {
  const dom = createScopedDomHarness(() => {
    client.current.clear();
    state.calls.length = 0;
    state.callQueue = {};
    state.queryQueue = {};
    state.sourcePayload = { meetingId: 'm1', stage: 'published', from: 'vi', to: 'en', hash: 'hash-v1', segments: [] };
    state.copyCalls.length = 0;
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
    const qAll = (sel: string) => container.querySelectorAll(sel);
    const publishCalls = () => state.calls.filter((c) => c.route === 'meetings.minutesVersion.publish');
    return { container, root, render, act: act$, q, qAll, publishCalls };
  }

  it('keeps Publish disabled on invisible-only drafts, fills via Copy original instead of clipboard, and publishes NFC text', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get', 'm1'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], { meetingId: 'm1', from: 'vi', versions: [] });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));

    await m.act(() => {
      setFieldValue(m.q('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea'), '\u200B\uFEFF\u202E\uD800');
      setFieldValue(m.q('[data-testid="minutes-version-segment-decision:0"]')?.querySelector('textarea'), 'Tie\u0302\u0301ng Vie\u0323\u0302t');
      setFieldValue(m.q(`[data-testid="minutes-version-segment-item:${ITEM}"]`)?.querySelector('textarea'), 'Send quote');
    });

    // Summary is invisible-only: must count as missing and keep Publish disabled.
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-filter-missing"]')?.textContent).toContain('(1)');

    // Copy original on invisible-only draft fills the textarea instead of copying to clipboard.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
    expect(state.copyCalls).toHaveLength(0);
    expect(m.q('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea')?.value).toBe(original.summary);
    expect(m.q('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toBe(mv.copiedOriginal.replace('{n}', '1'));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(false);

    // Publish submits NFC-normalized segments.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-publish"]')));
    expect(m.publishCalls()).toHaveLength(1);
    expect(m.publishCalls()[0]?.input.segments).toEqual([
      { key: 'summary', text: original.summary },
      { key: 'decision:0', text: 'Tiếng Việt' },
      { key: `item:${ITEM}`, text: 'Send quote' },
    ]);
  });

  it('generates unique useId()-prefixed id and aria-describedby pairs across multiple mounted publishers', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get', 'm1'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], { meetingId: 'm1', from: 'vi', versions: [] });
    client.current.setQueryData(['meetings', 'translation', 'get', 'm2'], { meetingId: 'm2', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm2'], { meetingId: 'm2', from: 'vi', versions: [] });

    const m = mount();
    await m.render(
      <div>
        <MinutesVersionPublisher meetingId="m1" original={original} />
        <MinutesVersionPublisher meetingId="m2" original={original} />
      </div>,
    );

    const openButtons = m.qAll('[data-testid="minutes-version-open"]');
    expect(openButtons).toHaveLength(2);
    await m.act(() => {
      clickNode(openButtons[0]);
      clickNode(openButtons[1]);
    });

    const summarySegments = m.qAll('[data-testid="minutes-version-segment-summary"]');
    expect(summarySegments).toHaveLength(2);
    const id1 = summarySegments[0]?.querySelector('p')?.getAttribute('id') ?? '';
    const desc1 = summarySegments[0]?.querySelector('textarea')?.getAttribute('aria-describedby') ?? '';
    const id2 = summarySegments[1]?.querySelector('p')?.getAttribute('id') ?? '';
    const desc2 = summarySegments[1]?.querySelector('textarea')?.getAttribute('aria-describedby') ?? '';

    expect(id1).not.toBe('');
    expect(id2).not.toBe('');
    expect(id1).toBe(desc1);
    expect(id2).toBe(desc2);
    expect(id1).not.toBe(id2);
    expect(id1).not.toBe('mv-orig-summary');
    expect(id2).not.toBe('mv-orig-summary');
  });

  it('blocks publish when source.data.hash is empty/invisible or source.data.to mismatches activeLang', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get', 'm1'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [publishedVersion('en', 'en'), publishedVersion('ja', 'ja')],
    });

    // Empty / invisible hash blocks publish.
    state.sourcePayload = { meetingId: 'm1', stage: 'published', from: 'vi', to: 'en', hash: ' \u200B ', segments: [] };
    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    await m.act(() => {
      m.q('textarea')?.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
    });
    expect(m.publishCalls()).toHaveLength(0);

    // Mismatched target language in source payload ('en' while 'ja' is selected) blocks publish.
    state.sourcePayload = { meetingId: 'm1', stage: 'published', from: 'vi', to: 'en', hash: 'hash-en-stale', segments: [] };
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-lang-ja"]')));
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    await m.act(() => {
      m.q('textarea')?.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(m.publishCalls()).toHaveLength(0);

    // Matching language and valid hash enables publish.
    state.sourcePayload = { meetingId: 'm1', stage: 'published', from: 'vi', to: 'en', hash: 'hash-en-fresh', segments: [] };
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-lang-en"]')));
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(false);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-publish"]')));
    expect(m.publishCalls()).toHaveLength(1);
    expect(m.publishCalls()[0]?.input.language).toBe('en');
    expect(m.publishCalls()[0]?.input.hash).toBe('hash-en-fresh');
  });

  it('resets active draft, filter, copy note, and pending copy on unpublish of active language while preserving another language draft', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get', 'm1'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [publishedVersion('ja', 'ja'), publishedVersion('en', 'en')],
    });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));

    // Start on 'ja', trigger a pending clipboard copy and switch filter to 'missing'.
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.getAttribute('aria-pressed')).toBe('true');
    await m.act(() => {
      setFieldValue(m.q('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea'), 'ja-edited-in-progress');
    });

    // Unpublish non-active 'en' while editing 'ja': must preserve active 'ja' in-progress draft.
    state.queryQueue['meetings.minutesVersion.get'] = [
      { value: { meetingId: 'm1', from: 'vi', versions: [publishedVersion('ja', 'ja')] } },
    ];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-en"]')));
    expect(m.q('[data-testid="minutes-version-lang-ja"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.q('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea')?.value).toBe('ja-edited-in-progress');

    // Now trigger a pending clipboard copy and switch filter to 'missing', then unpublish active 'ja'.
    const pendingCopy = deferred<boolean>();
    state.copyHandler = () => pendingCopy.promise;
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]')));
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-filter-missing"]')));
    expect(m.q('[data-testid="minutes-version-filter-missing"]')?.getAttribute('aria-pressed')).toBe('true');

    // Unpublish the active 'ja' language: must sync language to remaining default ('en'), clear stale 'ja' draft, reset filter to 'all', and invalidate late copy note.
    state.queryQueue['meetings.minutesVersion.get'] = [{ value: { meetingId: 'm1', from: 'vi', versions: [] } }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-unpublish-ja"]')));
    await m.act(() => pendingCopy.resolve(true));

    expect(m.q('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toBe('');
    expect(m.q('[data-testid="minutes-version-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.q('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea')?.value).toBe('');
    expect(m.q('[data-testid="minutes-version-publish"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-status"]')?.textContent).toBe(mv.unpublished);
  });

  it('prevents concurrent Copy original clipboard calls on rapid clicks and unlocks after settlement', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get', 'm1'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [publishedVersion('en', 'en')],
    });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));

    const firstCopy = deferred<boolean>();
    state.copyHandler = () => firstCopy.promise;
    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]'));
      clickNode(m.q('[data-testid="minutes-version-copy-orig-summary"]'));
      clickNode(m.q('[data-testid="minutes-version-copy-orig-decision:0"]'));
    });

    expect(state.copyCalls).toHaveLength(1);
    expect(m.q('[data-testid="minutes-version-copy-orig-summary"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="minutes-version-copy-orig-decision:0"]')?.disabled).toBe(true);

    await m.act(() => firstCopy.resolve(true));
    expect(m.q('[data-testid="minutes-version-copy-orig-summary"]')?.disabled).toBe(false);
    expect(m.q('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toBe(mv.copiedOriginalClipboard.replace('{n}', '1'));
  });

  it('hardens VersionCopyAction against empty text, concurrent clicks, and stale feedback on version updates', async () => {
    // 1. Invisible-only published segments disable the copy button and never invoke clipboard.
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [
        {
          language: 'en',
          publishedAt: '2026-12-15T00:00:00.000Z',
          segments: [{ key: 'summary', text: '\u200B\uFEFF\u{E0001}\uD800' }],
        },
      ],
    });

    const m = mount();
    await m.render(
      <MinutesVersionSwitch meetingId="m1" original={original}>
        <p>ORIGINAL</p>
      </MinutesVersionSwitch>,
    );

    const switchButtons = m.q('[data-testid="minutes-version-switch"]')?.querySelectorAll('button') ?? [];
    expect(switchButtons).toHaveLength(2);
    expectMobileTarget(switchButtons[0]);
    expectMobileTarget(switchButtons[1]);

    await m.act(() => clickNode(switchButtons[1]));
    const emptyCopyBtn = m.q('[data-testid="minutes-version-copy"]');
    expectMobileTarget(emptyCopyBtn);
    expect(emptyCopyBtn?.disabled).toBe(true);
    await m.act(() => clickNode(emptyCopyBtn));
    expect(state.copyCalls).toHaveLength(0);

    // 2. Valid version blocks concurrent clicks while copy is in flight and resets feedback when republished.
    await m.act(() => {
      client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
        meetingId: 'm1',
        from: 'vi',
        versions: [publishedVersion('en', 'v1', '2026-12-15T00:00:00.000Z')],
      });
    });

    const copyGate = deferred<boolean>();
    state.copyHandler = () => copyGate.promise;
    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-version-copy"]'));
      clickNode(m.q('[data-testid="minutes-version-copy"]'));
    });
    expect(state.copyCalls).toHaveLength(1);
    expect(m.q('[data-testid="minutes-version-copy"]')?.disabled).toBe(true);

    await m.act(() => copyGate.resolve(true));
    expect(m.q('[data-testid="minutes-version-copy"]')?.disabled).toBe(false);
    expect(m.q('[data-testid="minutes-version-copy-status"]')?.textContent).toBe(mv.copyVersionCopied);

    // Republish same language with updated publishedAt/content: stale "Copied" feedback clears immediately.
    await m.act(() => {
      client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
        meetingId: 'm1',
        from: 'vi',
        versions: [publishedVersion('en', 'v2', '2026-12-16T00:00:00.000Z')],
      });
    });
    expect(m.q('[data-testid="minutes-version-copy-status"]')?.textContent).toBe('');
  });

  it('applies 44 px mobile touch targets (max-md:min-h-11 max-md:min-w-11) on Unpublish, Open, and editor buttons', async () => {
    client.current.setQueryData(['meetings', 'translation', 'get', 'm1'], { meetingId: 'm1', translations: [] });
    client.current.setQueryData(['meetings', 'minutesVersion', 'get', 'm1'], {
      meetingId: 'm1',
      from: 'vi',
      versions: [publishedVersion('en', 'en'), publishedVersion('ja', 'ja')],
    });

    const m = mount();
    await m.render(<MinutesVersionPublisher meetingId="m1" original={original} />);
    expectMobileTarget(m.q('[data-testid="minutes-version-unpublish-en"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-unpublish-ja"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-open"]'));

    await m.act(() => clickNode(m.q('[data-testid="minutes-version-open"]')));
    expectMobileTarget(m.q('[data-testid="minutes-version-lang-en"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-lang-ja"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-filter-all"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-copy-orig-summary"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-publish"]'));
    expectMobileTarget(m.q('[data-testid="minutes-version-cancel"]'));

    // Empty filter state reset button also keeps 44 px mobile touch targets.
    await m.act(() => clickNode(m.q('[data-testid="minutes-version-filter-missing"]')));
    expectMobileTarget(m.q('[data-testid="minutes-version-filter-reset"]'));
  });
});
