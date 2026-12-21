// SPDX-License-Identifier: AGPL-3.0-only
// The machine translation of a meeting's transcript on its page (meetings integrations E2, #3185, #10598):
//   - Server-rendered checks: button label and expected cost, progress as "Đã dịch 12/20 phần", blocked reasons
//     ("Chờ ngân sách AI"), stop while running, done state, stale notice, unknown/duplicate mark safety,
//     lang scoping to translated text only, prototype-safe language names, and progressbar/panel accessibility.
//   - Mounted DOM hardening (#10598): meeting/target-scoped audited refetches, synchronous translateInFlightRef
//     and stopInFlightRef double-click guards + auto-batch loop + Stop error handling under StrictMode,
//     target-switch placeholder isolation, and useTranscriptParts memoization & meetingId/target fencing.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TranscriptTranslated,
  TranscriptTranslationStatus,
  TranscriptTranslationView,
  TranslationTarget,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type StatusInput = { meetingId: string; to?: TranslationTarget };
type StopResult = { meetingId: string; stopped: boolean };

const api = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  translateCall: vi.fn<(input: StatusInput) => Promise<TranscriptTranslated>>(),
  stopCall: vi.fn<(input: { meetingId: string }) => Promise<StopResult>>(),
  statusFetcher: null as ((input: StatusInput) => Promise<TranscriptTranslationStatus>) | null,
  getFetcher: null as ((input: StatusInput) => Promise<TranscriptTranslationView>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  api.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            const route = path.join('.');
            return {
              queryKey,
              queryFn: () => {
                if (route === 'meetings.translation.transcriptStatus' && api.statusFetcher) {
                  return api.statusFetcher(opts?.input as StatusInput);
                }
                if (route === 'meetings.translation.transcriptGet' && api.getFetcher) {
                  return api.getFetcher(opts?.input as StatusInput);
                }
                const cached = api.client.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.translation.transcriptTranslate') {
            return (input: StatusInput) => api.translateCall(input);
          }
          if (route === 'meetings.translation.transcriptStop') {
            return (input: { meetingId: string }) => api.stopCall(input);
          }
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: api.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TranscriptTranslationPanel, TranslatedLine, useTranscriptParts } = await import(
  '../src/components/meeting-transcript-translation.tsx'
);

const MEETING_1 = '11111111-1111-4111-8111-111111111111';
const MEETING_2 = '22222222-2222-4222-8222-222222222222';
const LINE_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const LINE_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';

const STATUS: TranscriptTranslationStatus = {
  meetingId: 'm1',
  stage: 'published',
  enabled: true,
  reason: null,
  from: 'vi',
  targets: ['en'],
  to: 'en',
  lines: 144,
  translated: 0,
  stale: 0,
  remaining: 144,
  chunksTotal: 20,
  chunksDone: 0,
  state: 'none',
  runId: null,
  errorCode: null,
  estimate: { calls: 20, inputTokens: 26000, outputTokens: 21000, cost: '0.0123' },
};
const METER = { aiOn: true, state: 'ok', percent: 10, scope: null, resetAt: '2026-12-01T00:00:00Z' };

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const clickNode = (node: FakeDomNode): void => {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
};

const pickSelect = (node: FakeDomNode, value: string): void => {
  for (const option of node.options) option.selected = option.value === value;
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
};

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function render(
  opts: {
    status?: Partial<TranscriptTranslationStatus>;
    meter?: Record<string, unknown>;
    locale?: 'en' | 'vi';
    onTarget?: boolean;
    target?: TranslationTarget;
  } = {},
) {
  api.client.clear();
  api.statusFetcher = null;
  api.getFetcher = null;
  const input: StatusInput = { meetingId: 'm1', ...(opts.target ? { to: opts.target } : {}) };
  api.client.setQueryData(['meetings', 'translation', 'transcriptStatus', input], { ...STATUS, ...opts.status });
  api.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { ...METER, ...opts.meter });
  const locale = opts.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={api.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <TranscriptTranslationPanel
          meetingId="m1"
          {...(opts.target ? { target: opts.target } : {})}
          {...(opts.onTarget ? { onTarget: () => undefined } : {})}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const renderLine = (part: Parameters<typeof TranslatedLine>[0]['part'], locale: 'en' | 'vi' = 'en', to = 'en') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <TranslatedLine part={part} to={to} />
    </IntlProvider>,
  );

describe('the transcript translation panel', () => {
  it('shows nothing before the server answered', () => {
    api.client.clear();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={api.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <TranscriptTranslationPanel meetingId="m1" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
  });

  it('offers the translation into the other language with the calls and the cost expected before the click', () => {
    const html = render();
    expect(html).toContain('Translate to English');
    expect(html).toContain('20 Vy calls');
    expect(html).not.toContain('translation-blocked');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain('max-md:min-h-11');
    expect(render({ status: { to: 'vi', from: 'en' }, locale: 'vi' })).toContain('Dịch sang tiếng Việt');
    // No price set in the deployment: the calls without a figure.
    expect(render({ status: { estimate: { calls: 20, inputTokens: 1, outputTokens: 1, cost: null } } })).toMatch(/20 Vy calls\.</);
  });

  it('reads the progress in parts, as "Đã dịch 12/20 phần", wires accessible progressbar attributes, and offers to go on', () => {
    const html = render({ locale: 'vi', status: { translated: 86, remaining: 58, chunksDone: 12, state: 'ready' } });
    expect(html).toContain('Đã dịch 12/20 phần');
    expect(html).toContain('Dịch tiếp');
    const enHtml = render({ status: { translated: 86, remaining: 58, chunksDone: 12, state: 'ready' } });
    expect(enHtml).toContain('Translated 12/20 parts');
    // Progressbar carries aria-valuetext and aria-describedby pointing to the counts paragraph id.
    const countsIdMatch = /<p id="([^"]+)"[^>]*data-testid="transcript-translation-counts"/.exec(enHtml);
    expect(countsIdMatch?.[1]).toBeTruthy();
    const countsId = countsIdMatch![1]!;
    expect(enHtml).toContain(`aria-describedby="${countsId}"`);
    expect(enHtml).toContain('aria-valuetext="60% complete · 58 remaining · 0 out of date"');
    expect(enHtml).toContain('aria-valuenow="60"');
    expect(enHtml).toContain('aria-valuemin="0"');
    expect(enHtml).toContain('aria-valuemax="100"');
  });

  it('says why it cannot be pressed: the switch, nothing to translate, no model, and a spent budget as "Chờ ngân sách AI"', () => {
    expect(render({ status: { enabled: false, reason: 'off' }, locale: 'vi' })).toContain('chưa bật tính năng Vy dịch');
    expect(render({ status: { enabled: false, reason: 'nothing', lines: 0, remaining: 0, chunksTotal: 0, stage: null, estimate: null }, locale: 'vi' })).toContain('Chưa có bản ghi lời để dịch');
    expect(render({ meter: { aiOn: false, state: 'none' }, locale: 'vi' })).toContain('chưa có mô hình AI');
    const spent = render({ meter: { aiOn: true, state: 'stop' }, locale: 'vi', status: { translated: 86, remaining: 58, chunksDone: 12, state: 'ready' } });
    expect(spent).toContain('Chờ ngân sách AI');
    expect(spent).toContain('disabled');
  });

  it('keeps the parts and says so when a run failed for the budget, and words a run that ended or was stopped', () => {
    const failed = render({ locale: 'vi', status: { translated: 86, remaining: 58, chunksDone: 12, state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' } });
    expect(failed).toContain('Chờ ngân sách AI');
    expect(failed).toContain('Các phần đã dịch vẫn giữ');
    expect(render({ status: { state: 'failed', errorCode: 'RUN_CANCELLED' } })).toContain('The run was stopped');
    expect(render({ status: { state: 'failed', errorCode: 'SOMETHING_ELSE' } })).toContain('Something went wrong');
  });

  it('offers a stop button with type="button" and aria-busy="true" while a run goes, and says it is done when every line is translated', () => {
    const running = render({ status: { state: 'running', runId: 'r1' } });
    expect(running).toContain('Stop translating');
    expect(running).toContain('Vy is translating');
    expect(running).toContain('aria-busy="true"');
    const stopTag = /<button[^>]*data-testid="transcript-translation-stop"[^>]*>/.exec(running)?.[0] ?? '';
    expect(stopTag).toContain('type="button"');
    expect(stopTag).toContain('max-md:min-h-11');
    expect(running).not.toContain('Translate to English');
    const done = render({ status: { translated: 144, remaining: 0, chunksDone: 20, state: 'ready' } });
    expect(done).toContain('Fully translated');
    expect(done).toContain('aria-busy="false"');
    expect(done).not.toContain('Translate to English');
  });

  it('notes the lines edited after they were translated, and says the translation is private and no source of anything', () => {
    const html = render({ status: { translated: 80, stale: 3, remaining: 3, chunksDone: 19, state: 'ready' } });
    expect(html).toContain('3 lines were edited after they were translated');
    expect(html).toContain('Only you can see this translation');
  });

  it('guards unknown or prototype target names safely without leaking Object.prototype properties (#10598)', () => {
    const unknownTarget = 'constructor' as unknown as TranslationTarget;
    const html = render({ status: { to: unknownTarget, targets: ['en', unknownTarget] }, onTarget: true });
    expect(html).toContain(en.meetings.translationTargets.to.replace('{language}', 'constructor'));
    expect(html).not.toContain('function Object');
  });

  it('hides stale progress and done state when status data.to does not match the selected target (#10598)', () => {
    const html = render({
      target: 'zh',
      status: { to: 'en', targets: ['en', 'zh'], translated: 144, remaining: 0, stale: 2, chunksDone: 20, chunksTotal: 20, state: 'ready' },
      onTarget: true,
    });
    expect(html).not.toContain(en.meetings.transcript.translation.done);
    expect(html).not.toContain('data-testid="transcript-translation-progress"');
    expect(html).not.toContain('data-testid="transcript-translation-progressbar-wrap"');
    expect(html).not.toContain('lines were edited after they were translated');
    expect(html).toContain(en.meetings.translationTargets.to.replace('{language}', '中文 (简体)'));
  });
});

describe('a translated line', () => {
  it('shows the translation under the original with its label, marks, and lang scoped only to the translated text span', () => {
    const html = renderLine({ lineId: 'l1', text: 'Agreed 1,250,000 for customer A', state: 'warn', codes: ['NAME_ADDED'], stale: false });
    expect(html).toContain('Machine translation');
    expect(html).toContain('Agreed 1,250,000 for customer A');
    expect(html).toContain('translation-mark');
    expect(html).toContain('A name may differ from the original');
    expect(html).toContain('lang="en"');
    expect(html).not.toContain('Out of date');
    // Outer wrapper does NOT carry lang, so UI labels and marks stay in the app locale.
    const outerTag = /<div[^>]*data-testid="transcript-translation-line"[^>]*>/.exec(html)?.[0] ?? '';
    expect(outerTag).not.toContain('lang=');
    const textSpan = /<span[^>]*data-testid="transcript-translation-text"[^>]*>/.exec(html)?.[0] ?? '';
    expect(textSpan).toContain('lang="en"');
  });

  it('filters unknown mark codes and deduplicates repeated marks without throwing MISSING_MESSAGE (#10598)', () => {
    const html = renderLine({
      lineId: 'l4',
      text: 'Agreed 1,250,000 for customer A',
      state: 'warn',
      codes: [
        'UNKNOWN_FUTURE_CODE',
        'NAME_ADDED',
        'NAME_ADDED',
        '__proto__',
        'constructor',
        'NUMBER_DROPPED',
        'DATE_CHANGED',
        'NUMBER_DROPPED',
      ] as unknown as Parameters<typeof TranslatedLine>[0]['part']['codes'],
      stale: false,
    });
    expect([...html.matchAll(/data-testid="translation-mark"/g)]).toHaveLength(3);
    expect(html).toContain(en.meetings.transcript.translation.marks.NAME_ADDED);
    expect(html).toContain(en.meetings.transcript.translation.marks.NUMBER_DROPPED);
    expect(html).toContain(en.meetings.transcript.translation.marks.DATE_CHANGED);
    expect(html).not.toContain('UNKNOWN_FUTURE_CODE');
    expect(html).not.toContain('__proto__');
  });

  it('shows only the fixed word for a refused line (with no foreign lang tag) and the old note for a stale one', () => {
    const refused = renderLine({ lineId: 'l2', text: '', state: 'refused', codes: ['INVENTED_NUMBER'], stale: false }, 'vi', 'en');
    expect(refused).toContain('Bản dịch máy');
    expect(refused).toContain('không dịch được dòng này');
    expect(refused).not.toContain('lang=');
    const stale = renderLine({ lineId: 'l3', text: 'Old text', state: 'ok', codes: [], stale: true }, 'vi', 'en');
    expect(stale).toContain('Bản dịch cũ, dịch lại');
    const outerStale = /<div[^>]*data-testid="transcript-translation-line"[^>]*>/.exec(stale)?.[0] ?? '';
    expect(outerStale).not.toContain('lang=');
  });
});

describe('the language picker of the transcript panel (E3, #3186)', () => {
  it('shows it only where the server offers more than the other language of the pair and the page can take a choice, and words the button for the language shown', () => {
    expect(render({ status: { targets: ['en'] }, onTarget: true })).not.toContain('data-testid="translation-target"');
    // Without a handler (the panel used on its own) there is nothing to pick into.
    expect(render({ status: { to: 'ja', targets: ['en', 'ja'] } })).not.toContain('data-testid="translation-target"');
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en : viMessages;
      const html = render({ status: { to: 'ja', targets: ['en', 'ja'] }, locale, onTarget: true });
      expect(html, locale).toContain('data-testid="translation-target"');
      expect(html, locale).toContain('日本語');
      expect(html, locale).toContain(messages.meetings.translationTargets.to.replace('{language}', '日本語'));
    }
  });

  it('keeps the picker when this language is finished or a run is going, so a second language can be asked for (disabled while it runs)', () => {
    const done = render({ status: { to: 'en', targets: ['en', 'zh'], translated: 144, remaining: 0, chunksDone: 20 }, onTarget: true });
    expect(done).toContain(en.meetings.transcript.translation.done);
    expect(done).toContain('data-testid="translation-target"');
    expect(done).not.toContain('disabled=""');
    const running = render({ status: { to: 'en', targets: ['en', 'zh'], state: 'running' }, onTarget: true });
    expect(running).toContain('data-testid="translation-target"');
    expect(running).toContain('disabled=""');
  });

  it('tags a translated line text span with its own language, Chinese as Simplified', () => {
    const line = (to: string) =>
      renderLine({ lineId: 'l1', text: '你好', state: 'ok', codes: [], stale: false }, 'en', to);
    expect(line('zh')).toContain('lang="zh-Hans"');
    expect(line('ko')).toContain('lang="ko"');
    expect(/<div[^>]*data-testid="transcript-translation-line"[^>]*>/.exec(line('zh'))?.[0]).not.toContain('lang=');
  });
});

describe('TranscriptTranslationPanel & useTranscriptParts mounted DOM hardening (#10598)', () => {
  const domHarness = createScopedDomHarness(() => {
    api.client.clear();
    api.translateCall.mockReset();
    api.stopCall.mockReset();
    api.statusFetcher = null;
    api.getFetcher = null;
  });

  beforeEach(() => {
    api.client.clear();
    api.translateCall.mockReset();
    api.stopCall.mockReset();
    api.statusFetcher = null;
    api.getFetcher = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  function mount(node: ReactNode, locale: 'en' | 'vi' = 'en', useStrictMode = true) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          const wrapped = (
            <QueryClientProvider client={api.client}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>
          );
          root.render(useStrictMode ? <StrictMode>{wrapped}</StrictMode> : wrapped);
          await flushMicrotasks();
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
          await flushMicrotasks();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  function seedStatus(
    meetingId: string,
    opts: {
      to?: TranslationTarget;
      status?: Partial<TranscriptTranslationStatus>;
      meter?: Record<string, unknown>;
    } = {},
  ): void {
    const input: StatusInput = { meetingId, ...(opts.to ? { to: opts.to } : {}) };
    api.client.setQueryData(['meetings', 'translation', 'transcriptStatus', input], {
      ...STATUS,
      meetingId,
      ...(opts.to ? { to: opts.to } : {}),
      ...opts.status,
    });
    api.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { ...METER, ...opts.meter });
  }

  function seedParts(
    meetingId: string,
    opts: {
      to?: TranslationTarget;
      data?: Partial<TranscriptTranslationView>;
    } = {},
  ): void {
    const input: StatusInput = { meetingId, ...(opts.to ? { to: opts.to } : {}) };
    api.client.setQueryData(['meetings', 'translation', 'transcriptGet', input], {
      meetingId,
      stage: 'published',
      from: 'vi',
      to: opts.to ?? 'en',
      parts: [{ lineId: LINE_1, text: 'Hello world', state: 'ok', codes: [], stale: false }],
      ...opts.data,
    });
  }

  it('scopes active cache refetches to the exact (meetingId, target) and skips audited transcriptGet on error or 0-translated failures', async () => {
    seedStatus(MEETING_1, { to: 'zh', status: { to: 'zh', targets: ['en', 'zh'] } });
    seedParts(MEETING_1, { to: 'zh' });
    seedParts(MEETING_1, { to: 'en' });
    seedStatus(MEETING_2, { to: 'zh', status: { to: 'zh', targets: ['en', 'zh'] } });
    seedParts(MEETING_2, { to: 'zh' });

    const fetchedGetInputs: StatusInput[] = [];
    api.getFetcher = (input) => {
      fetchedGetInputs.push(input);
      return Promise.resolve({
        meetingId: input.meetingId,
        stage: 'published',
        from: 'vi',
        to: input.to ?? 'en',
        parts: [{ lineId: LINE_1, text: 'Refetched line', state: 'ok', codes: [], stale: false }],
      });
    };

    const refetchSpy = vi.spyOn(api.client, 'refetchQueries');

    function MultiMeetingHarness() {
      useTranscriptParts(MEETING_1, 'zh');
      useTranscriptParts(MEETING_1, 'en');
      useTranscriptParts(MEETING_2, 'zh');
      return <TranscriptTranslationPanel meetingId={MEETING_1} target="zh" onTarget={() => undefined} />;
    }

    const view = mount(<MultiMeetingHarness />, 'en', true);
    await view.render();
    fetchedGetInputs.length = 0;

    const runBtn = () => view.container.querySelector('[data-testid="transcript-translation-run"]')!;

    // 1. Ready batch refetches ONLY MEETING_1 + zh transcriptStatus and transcriptGet with exact: true (never MEETING_2 or MEETING_1 + en).
    api.translateCall.mockResolvedValueOnce({
      meetingId: MEETING_1,
      runId: 'r1',
      state: 'ready',
      errorCode: null,
      translated: 144,
      remaining: 0,
    });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });

    const readyCalls = refetchSpy.mock.calls.map(([f]) => f as { queryKey: unknown[]; type?: string; exact?: boolean });
    expect(readyCalls).toEqual([
      {
        queryKey: ['meetings', 'translation', 'transcriptStatus', { meetingId: MEETING_1, to: 'zh' }],
        type: 'active',
        exact: true,
      },
      {
        queryKey: ['meetings', 'translation', 'transcriptGet', { meetingId: MEETING_1, to: 'zh' }],
        type: 'active',
        exact: true,
      },
    ]);
    expect(fetchedGetInputs).toEqual([{ meetingId: MEETING_1, to: 'zh' }]);

    // 2. Failed batch with translated === 0 refetches ONLY scoped transcriptStatus (no audited transcriptGet).
    refetchSpy.mockClear();
    fetchedGetInputs.length = 0;
    api.translateCall.mockResolvedValueOnce({
      meetingId: MEETING_1,
      runId: 'r2',
      state: 'failed',
      errorCode: 'AI_BUDGET_EXHAUSTED',
      translated: 0,
      remaining: 144,
    });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    const zeroFailCalls = refetchSpy.mock.calls.map(([f]) => f as { queryKey: unknown[]; type?: string; exact?: boolean });
    expect(zeroFailCalls).toEqual([
      {
        queryKey: ['meetings', 'translation', 'transcriptStatus', { meetingId: MEETING_1, to: 'zh' }],
        type: 'active',
        exact: true,
      },
    ]);
    expect(fetchedGetInputs).toEqual([]);

    // 3. Rejected translate RPC refetches ONLY scoped transcriptStatus and renders role="alert".
    refetchSpy.mockClear();
    fetchedGetInputs.length = 0;
    api.translateCall.mockRejectedValueOnce(new Error('Network down'));
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    const errorCalls = refetchSpy.mock.calls.map(([f]) => f as { queryKey: unknown[]; type?: string; exact?: boolean });
    expect(errorCalls).toEqual([
      {
        queryKey: ['meetings', 'translation', 'transcriptStatus', { meetingId: MEETING_1, to: 'zh' }],
        type: 'active',
        exact: true,
      },
    ]);
    expect(fetchedGetInputs).toEqual([]);
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Network down');
  });

  it('prevents same-tick double-click metered Vy calls, scopes locks across meeting switches, and chains auto-batches cleanly', async () => {
    seedStatus(MEETING_1, { status: { remaining: 144, translated: 0, chunksDone: 0, chunksTotal: 20 } });
    seedStatus(MEETING_2, { status: { remaining: 100, translated: 0, chunksDone: 0, chunksTotal: 10 } });

    const req1 = createDeferred<TranscriptTranslated>();
    const req2 = createDeferred<TranscriptTranslated>();
    const req3 = createDeferred<TranscriptTranslated>();
    api.translateCall
      .mockReturnValueOnce(req1.promise)
      .mockReturnValueOnce(req2.promise)
      .mockReturnValueOnce(req3.promise);

    const view = mount(<TranscriptTranslationPanel meetingId={MEETING_1} />, 'en', true);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="transcript-translation-run"]')!;

    // Same-tick double click fires only ONE transcriptTranslate RPC.
    await act(async () => {
      clickNode(runBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(1);
    expect(api.translateCall).toHaveBeenCalledWith({ meetingId: MEETING_1 });
    expect(view.container.querySelector('[data-testid="transcript-translation"]')?.getAttribute('aria-busy')).toBe('true');

    // Switching to MEETING_2 while MEETING_1 is still pending unlocks MEETING_2 immediately.
    await view.render(<TranscriptTranslationPanel meetingId={MEETING_2} />);
    expect(runBtn().disabled).toBe(false);

    // Same-tick double click on MEETING_2 fires only ONE RPC for MEETING_2.
    await act(async () => {
      clickNode(runBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(2);
    expect(api.translateCall).toHaveBeenLastCalledWith({ meetingId: MEETING_2 });

    // Late settlement of MEETING_1 must NOT unlock MEETING_2 or trigger batch 2 on MEETING_2.
    await act(async () => {
      req1.resolve({ meetingId: MEETING_1, runId: 'r1', state: 'ready', errorCode: null, translated: 44, remaining: 100 });
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(2);

    // Batch 1 on MEETING_2 completes with remaining > 0 -> auto-batch fires batch 2 once.
    await act(async () => {
      req2.resolve({ meetingId: MEETING_2, runId: 'r2', state: 'ready', errorCode: null, translated: 50, remaining: 50 });
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(3);
    expect(api.translateCall).toHaveBeenLastCalledWith({ meetingId: MEETING_2 });

    // Batch 2 finishes remaining === 0 -> loop stops cleanly.
    await act(async () => {
      req3.resolve({ meetingId: MEETING_2, runId: 'r2', state: 'ready', errorCode: null, translated: 50, remaining: 0 });
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(3);
  });

  it('prevents same-tick double-click Stop RPCs, disables Stop while pending, and handles stop.onError with scoped status refetch + alert', async () => {
    seedStatus(MEETING_1, { status: { state: 'running', runId: 'r1', translated: 40, remaining: 104, chunksDone: 5, chunksTotal: 20 } });
    const stopReq1 = createDeferred<StopResult>();
    const stopReq2 = createDeferred<StopResult>();
    api.stopCall.mockReturnValueOnce(stopReq1.promise).mockReturnValueOnce(stopReq2.promise);

    const refetchSpy = vi.spyOn(api.client, 'refetchQueries');

    const view = mount(<TranscriptTranslationPanel meetingId={MEETING_1} />, 'en', true);
    await view.render();

    const stopBtn = () => view.container.querySelector('[data-testid="transcript-translation-stop"]')!;
    expect(stopBtn().getAttribute('type')).toBe('button');
    expect(stopBtn().disabled).toBe(false);

    // Same-tick double click on Stop fires only ONE transcriptStop RPC.
    await act(async () => {
      clickNode(stopBtn());
      clickNode(stopBtn());
      await flushMicrotasks();
    });
    expect(api.stopCall).toHaveBeenCalledTimes(1);
    expect(api.stopCall).toHaveBeenCalledWith({ meetingId: MEETING_1 });
    expect(stopBtn().disabled).toBe(true);

    // Stop RPC error releases stopInFlightRef, refetches ONLY scoped transcriptStatus, and shows error alert even while server state is still running.
    await act(async () => {
      stopReq1.reject(new Error('Stop failed'));
      await flushMicrotasks();
    });
    expect(stopBtn().disabled).toBe(false);
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Stop failed');
    const errRefetches = refetchSpy.mock.calls.map(([f]) => f as { queryKey: unknown[]; type?: string; exact?: boolean });
    expect(errRefetches).toEqual([
      {
        queryKey: ['meetings', 'translation', 'transcriptStatus', { meetingId: MEETING_1 }],
        type: 'active',
        exact: true,
      },
    ]);

    // Retrying Stop succeeds after lock release and refetches both scoped status and parts.
    refetchSpy.mockClear();
    await act(async () => {
      clickNode(stopBtn());
      await flushMicrotasks();
    });
    expect(api.stopCall).toHaveBeenCalledTimes(2);
    await act(async () => {
      stopReq2.resolve({ meetingId: MEETING_1, stopped: true });
      await flushMicrotasks();
    });
    const okRefetches = refetchSpy.mock.calls.map(([f]) => f as { queryKey: unknown[]; type?: string; exact?: boolean });
    expect(okRefetches).toEqual([
      {
        queryKey: ['meetings', 'translation', 'transcriptStatus', { meetingId: MEETING_1 }],
        type: 'active',
        exact: true,
      },
      {
        queryKey: ['meetings', 'translation', 'transcriptGet', { meetingId: MEETING_1 }],
        type: 'active',
        exact: true,
      },
    ]);
  });

  it('blocks clicking Translate when AI is off or budget is stopped and never emits transcriptTranslate', async () => {
    seedStatus(MEETING_1, { meter: { aiOn: false, state: 'none' } });
    const view = mount(<TranscriptTranslationPanel meetingId={MEETING_1} />, 'en', true);
    await view.render();

    const runBtn = view.container.querySelector('[data-testid="transcript-translation-run"]')!;
    expect(runBtn.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });
    expect(api.translateCall).not.toHaveBeenCalled();
  });

  it('disables picker and hides stale finished/progress UI from previous target while switching (placeholderData)', async () => {
    const enDone: TranscriptTranslationStatus = {
      ...STATUS,
      meetingId: MEETING_1,
      to: 'en',
      targets: ['en', 'zh'],
      translated: 144,
      remaining: 0,
      stale: 1,
      chunksDone: 20,
      chunksTotal: 20,
      state: 'ready',
    };
    seedStatus(MEETING_1, { status: enDone });

    const zhDeferred = createDeferred<TranscriptTranslationStatus>();
    api.statusFetcher = (input) => {
      if (input.to === 'zh') return zhDeferred.promise;
      return Promise.resolve(enDone);
    };

    function StatefulHost() {
      const [target, setTarget] = useState<TranslationTarget | undefined>(undefined);
      return <TranscriptTranslationPanel meetingId={MEETING_1} target={target} onTarget={setTarget} />;
    }

    const view = mount(<StatefulHost />, 'en', true);
    await view.render();

    const selectEl = () => view.container.querySelector('select')!;
    expect(selectEl().disabled).toBe(false);
    expect(view.container.textContent).toContain(en.meetings.transcript.translation.done);
    expect(view.container.querySelector('[data-testid="transcript-translation-progress"]')).not.toBeNull();

    // Switch to zh: while zh status is loading via keepPreviousData, picker & run button stay disabled and stale 'en' done/progress stay hidden.
    await act(async () => {
      pickSelect(selectEl(), 'zh');
      await flushMicrotasks();
    });
    expect(selectEl().disabled).toBe(true);
    expect(view.container.textContent).not.toContain(en.meetings.transcript.translation.done);
    expect(view.container.querySelector('[data-testid="transcript-translation-progress"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="transcript-translation-progressbar-wrap"]')).toBeNull();
    const runBtnDuringSwitch = view.container.querySelector('[data-testid="transcript-translation-run"]')!;
    expect(runBtnDuringSwitch.disabled).toBe(true);

    // Resolve zh status -> picker and run button become enabled for zh.
    await act(async () => {
      zhDeferred.resolve({
        ...STATUS,
        meetingId: MEETING_1,
        to: 'zh',
        targets: ['en', 'zh'],
        translated: 0,
        remaining: 144,
        chunksDone: 0,
        chunksTotal: 20,
        state: 'none',
      });
      await flushMicrotasks();
    });
    expect(selectEl().disabled).toBe(false);
    expect(view.container.querySelector('[data-testid="transcript-translation-run"]')!.disabled).toBe(false);
    expect(view.container.textContent).toContain(en.meetings.translationTargets.to.replace('{language}', '中文 (简体)'));
  });

  it('memoizes useTranscriptParts Map across unrelated renders and fences parts by meetingId and target', async () => {
    seedParts(MEETING_1, {
      to: 'en',
      data: {
        meetingId: MEETING_1,
        to: 'en',
        parts: [{ lineId: LINE_1, text: 'Meeting 1 EN line', state: 'ok', codes: [], stale: false }],
      },
    });
    // Seed a poisoned/mismatched cache entry under MEETING_2 that erroneously carries MEETING_1's meetingId.
    api.client.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: MEETING_2, to: 'en' }], {
      meetingId: MEETING_1,
      stage: 'published',
      from: 'vi',
      to: 'en',
      parts: [{ lineId: LINE_2, text: 'Leaked meeting 1 line', state: 'ok', codes: [], stale: false }],
    });
    // Seed a mismatched target entry under MEETING_1 + zh whose payload says to: 'en'.
    api.client.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: MEETING_1, to: 'zh' }], {
      meetingId: MEETING_1,
      stage: 'published',
      from: 'vi',
      to: 'en',
      parts: [{ lineId: LINE_1, text: 'Wrong language line', state: 'ok', codes: [], stale: false }],
    });

    const observedMaps: Array<ReadonlyMap<string, TranscriptTranslationView['parts'][number]>> = [];

    function PartsProbe({ meetingId, target, tick }: { meetingId: string; target?: TranslationTarget; tick: number }) {
      const { parts, to } = useTranscriptParts(meetingId, target);
      observedMaps.push(parts);
      return (
        <div data-testid="parts-probe" data-tick={String(tick)} data-size={String(parts.size)} data-to={to}>
          {parts.get(LINE_1)?.text ?? parts.get(LINE_2)?.text ?? ''}
        </div>
      );
    }

    const view = mount(<PartsProbe meetingId={MEETING_1} target="en" tick={1} />, 'en', false);
    await view.render();
    expect(view.container.querySelector('[data-testid="parts-probe"]')?.textContent).toBe('Meeting 1 EN line');
    const firstMap = observedMaps[observedMaps.length - 1]!;
    expect(firstMap.size).toBe(1);

    // Unrelated re-render (tick changes) must preserve exact Map reference identity via useMemo.
    await view.render(<PartsProbe meetingId={MEETING_1} target="en" tick={2} />);
    const secondMap = observedMaps[observedMaps.length - 1]!;
    expect(secondMap).toBe(firstMap);

    // Mismatched meetingId in cached payload must be fenced out completely.
    await view.render(<PartsProbe meetingId={MEETING_2} target="en" tick={3} />);
    expect(view.container.querySelector('[data-testid="parts-probe"]')?.getAttribute('data-size')).toBe('0');
    expect(view.container.querySelector('[data-testid="parts-probe"]')?.textContent).toBe('');

    // Mismatched target language in cached payload must be fenced out completely.
    await view.render(<PartsProbe meetingId={MEETING_1} target="zh" tick={4} />);
    expect(view.container.querySelector('[data-testid="parts-probe"]')?.getAttribute('data-size')).toBe('0');
    expect(view.container.querySelector('[data-testid="parts-probe"]')?.getAttribute('data-to')).toBe('zh');
    expect(view.container.querySelector('[data-testid="parts-probe"]')?.textContent).toBe('');
  });
});
