// SPDX-License-Identifier: AGPL-3.0-only
// The machine translation of a meeting's summary on its page (meetings integrations E1, #3184, #10532):
//   - Server-rendered checks: button label and estimated cost, blocked reasons, refused/marked/stale segments,
//     language picker (E3, #3186), shared published version notice (#8238), unknown/duplicate mark safety, and prototype-safe language names.
//   - Mounted DOM hardening (#10532): synchronous inFlightRef double-click guard and meeting/epoch scoping under StrictMode,
//     picker disabled during askPending and switching, meeting-scoped query invalidations on ready/failed/error,
//     copyState timer + filter/target/meeting/fresh-translation/unmount cleanup, reviewFilter auto-reset when fresh translation has 0 needs_review,
//     synchronous copy lock and try/catch around copyDeliveryText, and accessibility roles (group, persistent live status, alert, 44px targets).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Translated, TranslationSegment, TranslationStatus, TranslationTarget, Translations } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const api = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  translateCall: vi.fn<(input: { meetingId: string; stage: string; to?: string }) => Promise<Translated>>(),
  statusFetcher: null as ((input: { meetingId: string; stage: string; to?: string }) => Promise<TranslationStatus>) | null,
  getFetcher: null as ((input: { meetingId: string }) => Promise<Translations>) | null,
  copyMock: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock('../src/lib/meeting-delivery-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-delivery-workbench.ts')>();
  return {
    ...actual,
    copyDeliveryText: (text: string) => api.copyMock(text),
  };
});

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
                if (route === 'meetings.translation.status' && api.statusFetcher) {
                  return api.statusFetcher(opts?.input as { meetingId: string; stage: string; to?: string });
                }
                if (route === 'meetings.translation.get' && api.getFetcher) {
                  return api.getFetcher(opts?.input as { meetingId: string });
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
          if (route === 'meetings.translation.translate') {
            return (input: { meetingId: string; stage: string; to?: string }) => api.translateCall(input);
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

// useFormat() reads the active locale when provider.tsx loads. Pin it: Bun has no navigator.languages (#2872).
setActiveLocale('en');
const { MeetingTranslation, TranslationTargetPicker, translateBlocked } = await import('../src/components/meeting-translation.tsx');

const ITEM_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const MEETING_1 = '11111111-1111-4111-8111-111111111111';
const MEETING_2 = '22222222-2222-4222-8222-222222222222';
const ORIGINAL = { summary: 'Chốt giá 1.250.000 cho khách A.', decisions: ['Giữ giá cũ'], items: [{ id: ITEM_ID, title: 'Gửi báo giá cho khách' }] };
const STATUS: TranslationStatus = { meetingId: 'm1', stage: 'published', enabled: true, reason: null, from: 'vi', to: 'en', targets: ['en'], estimate: { inputTokens: 500, outputTokens: 400, cost: '0.0123' } };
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

const translations = (over: Partial<Translations['translations'][number]> = {}, meetingId = 'm1'): Translations => ({
  meetingId,
  translations: [
    {
      stage: 'published',
      from: 'vi',
      to: 'en',
      stale: false,
      createdAt: '2026-11-14 10:00:00+00',
      segments: [
        { key: 'summary', text: 'Agreed on 1,250,000 for customer A.', state: 'ok', codes: [] },
        { key: 'decision:0', text: 'Keep the old price', state: 'warn', codes: ['NAME_ADDED'] },
        { key: `item:${ITEM_ID}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
      ],
      ...over,
    },
  ],
});

function render(
  opts: {
    status?: Partial<TranslationStatus> | null;
    meter?: Record<string, unknown>;
    mine?: Translations | null;
    versions?: { meetingId: string; from: 'vi' | 'en'; versions: Array<{ language: 'en' | 'vi' | 'zh' | 'ja' | 'ko'; publishedAt: string; segments: Array<{ key: string; text: string }> }> };
    locale?: 'en' | 'vi';
  } = {},
) {
  api.client.clear();
  api.statusFetcher = null;
  api.getFetcher = null;
  if (opts.status !== null) {
    api.client.setQueryData(['meetings', 'translation', 'status', { meetingId: 'm1', stage: 'published' }], { ...STATUS, ...opts.status });
  }
  api.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { ...METER, ...opts.meter });
  if (opts.mine) api.client.setQueryData(['meetings', 'translation', 'get', { meetingId: 'm1' }], opts.mine);
  if (opts.versions) api.client.setQueryData(['meetings', 'minutesVersion', 'get', { meetingId: 'm1' }], opts.versions);
  const locale = opts.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={api.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingTranslation meetingId="m1" stage="published" original={ORIGINAL} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('translateBlocked', () => {
  it('says why in order: no status, the switch, nothing to translate, no model, a spent budget; and null when it can be pressed', () => {
    expect(translateBlocked(undefined, undefined)).toBe('off');
    expect(translateBlocked({ enabled: false, reason: 'off' }, undefined)).toBe('off');
    expect(translateBlocked({ enabled: false, reason: 'nothing' }, undefined)).toBe('nothing');
    expect(translateBlocked({ enabled: true, reason: null }, 'off')).toBe('noModel');
    expect(translateBlocked({ enabled: true, reason: null }, 'budgetStop')).toBe('budget');
    expect(translateBlocked({ enabled: true, reason: null }, 'ready')).toBeNull();
    expect(translateBlocked({ enabled: true, reason: null }, undefined)).toBeNull();
  });
});

describe('MeetingTranslation', () => {
  it('shows nothing until the server has answered', () => {
    expect(render({ status: null })).toBe('');
  });

  it('offers the other language, the expected cost and says what it is for', () => {
    const html = render();
    expect(html).toContain(en.meetings.results.translation.toEnglish);
    expect(html).toContain('Estimated cost: 0.0123');
    expect(html).toContain(en.meetings.results.translation.desc);
    expect(html).not.toContain('data-testid="translation-blocked"');
    // Persistent live status region stays mounted even when unblocked.
    expect(html).toContain('data-testid="translation-blocked-live"');
    expect(html).toContain('role="status"');
    expect(render({ status: { to: 'vi' }, locale: 'vi' })).toContain(viMessages.meetings.results.translation.toVietnamese);
    // No price set: no figure rather than a guess.
    expect(render({ status: { estimate: { inputTokens: 500, outputTokens: 400, cost: null } } })).not.toContain('Estimated cost');
  });

  it('disables the button and says why when AI is off, the budget is spent, there is nothing to translate or the switch is off', () => {
    for (const [opts, key] of [
      [{ meter: { aiOn: false, state: 'none' } }, 'noModel'],
      [{ meter: { state: 'stop' } }, 'budget'],
      [{ status: { enabled: false, reason: 'nothing' } }, 'nothing'],
      [{ status: { enabled: false, reason: 'off' } }, 'off'],
    ] as const) {
      const html = render(opts);
      expect(html, key).toContain('data-testid="translation-blocked"');
      expect(html, key).toContain(en.meetings.results.translation.blocked[key]);
      expect(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/.exec(html)?.[0], key).toMatch(/\s(?:aria-)?disabled(=|\s|>)/);
      expect(html, key).not.toContain('Estimated cost');
    }
    expect(render({ meter: { state: 'stop' }, locale: 'vi' })).toContain('Chờ ngân sách AI');
  });

  it('shows the translation beside the original, labelled, with a mark for a doubted line and the original with a fixed word for a refused one', () => {
    const html = render({ mine: translations() });
    expect(html).toContain('data-testid="translation-block"');
    expect(html).toContain(en.meetings.results.translation.label);
    expect(html).toContain('Agreed on 1,250,000 for customer A.');
    expect(html).toContain('Keep the old price');
    expect(html).toContain(en.meetings.results.translation.marks.NAME_ADDED);
    // A refused line: the original shows, with the fixed word, and no model text.
    expect(html).toContain('Gửi báo giá cho khách');
    expect(html).toContain(en.meetings.results.translation.refused);
    expect(html).toContain(en.meetings.results.translation.private);
    expect(html).not.toContain(en.meetings.results.translation.stale);
    // Filter buttons are grouped with an accessible label and >= 44px mobile touch targets.
    expect(html).toContain('role="group"');
    expect(html).toContain(`aria-label="${en.meetings.results.translation.workbench.filterLabel}"`);
    expect(html).toContain('max-md:min-h-11');
    // The Vietnamese words of the plan.
    const viHtml = render({ mine: translations(), locale: 'vi' });
    expect(viHtml).toContain('Bản dịch máy');
    expect(viHtml).toContain('không dịch được dòng này');
    expect(viHtml).toContain('Tên riêng có thể khác bản gốc');
    expect(viHtml).toContain(`aria-label="${viMessages.meetings.results.translation.workbench.filterLabel}"`);
  });

  it('filters unknown mark codes and deduplicates known marks without throwing MISSING_MESSAGE (#10532)', () => {
    const html = render({
      mine: translations({
        segments: [
          {
            key: 'summary',
            text: 'Agreed on 1,250,000 for customer A.',
            state: 'warn',
            codes: ['UNKNOWN_FUTURE_CODE', 'NAME_ADDED', 'NAME_ADDED', '__proto__', 'NUMBER_DROPPED', 'NUMBER_DROPPED'] as unknown as TranslationSegment['codes'],
          },
          { key: 'decision:0', text: 'Keep the old price', state: 'warn', codes: ['INVENTED_NUMBER', 'constructor'] as unknown as TranslationSegment['codes'] },
        ],
      }),
    });
    expect([...html.matchAll(/data-testid="translation-mark"/g)]).toHaveLength(2);
    expect(html).toContain(en.meetings.results.translation.marks.NAME_ADDED);
    expect(html).toContain(en.meetings.results.translation.marks.NUMBER_DROPPED);
    expect(html).not.toContain('UNKNOWN_FUTURE_CODE');
    expect(html).not.toContain('INVENTED_NUMBER');
  });

  it('guards language name lookups with Object.hasOwn against prototype keys and unknown targets (#10532)', () => {
    const unknownTarget = 'constructor' as unknown as TranslationTarget;
    const html = render({
      status: { to: unknownTarget, targets: ['en', unknownTarget] },
      versions: {
        meetingId: 'm1',
        from: 'vi',
        versions: [{ language: unknownTarget, publishedAt: '2026-12-12T00:00:00Z', segments: [{ key: 'summary', text: 'Fallback.' }] }],
      },
    });
    expect(html).toContain(en.meetings.translationTargets.to.replace('{language}', 'constructor'));
    expect(html).toContain(en.meetings.results.translation.sharedAvailable.replace('{language}', 'constructor'));
    expect(html).not.toContain('function Object');
  });

  it('marks a translation of an original that changed since as out of date and offers to translate again', () => {
    const html = render({ mine: translations({ stale: true }) });
    expect(html).toContain(en.meetings.results.translation.stale);
    expect(html).toContain(en.meetings.results.translation.again);
    expect(render({ mine: translations({ stale: true }), locale: 'vi' })).toContain('Bản dịch cũ, dịch lại');
  });

  it('keeps a translation the member already has even when translating is now off, and offers no new one', () => {
    const html = render({ status: { enabled: false, reason: 'off' }, mine: translations() });
    expect(html).toContain('data-testid="translation-block"');
    expect(html).toContain(en.meetings.results.translation.blocked.off);
  });
});

describe('the language picker (E3, #3186)', () => {
  it('shows no picker where the server offers only the other language of the pair, so a deployment with none switched on sees no new control', () => {
    const html = render({ status: { targets: ['en'] } });
    expect(html).not.toContain('data-testid="translation-target"');
    expect(html).toContain(en.meetings.results.translation.toEnglish);
  });

  it('offers each language the server lists, each written in its own language, and words the button for the one shown, in both languages', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en : viMessages;
      const html = render({ status: { to: 'zh', targets: ['en', 'zh', 'ko'] }, locale });
      expect(html, locale).toContain('data-testid="translation-target"');
      expect(html, locale).toContain(messages.meetings.translationTargets.label);
      for (const name of ['English', '中文 (简体)', '한국어']) expect(html, `${locale} ${name}`).toContain(name);
      expect(html, locale).not.toContain('日本語');
      // The option of a language carries its own language tag, so a browser picks its font.
      expect(html, locale).toContain('lang="zh-Hans"');
      expect(html, locale).toContain(messages.meetings.translationTargets.to.replace('{language}', '中文 (简体)'));
    }
  });

  it('shows the member\'s translation into the language shown, tagged with its own language, and not the one into another language', () => {
    const into = (to: 'en' | 'zh', text: string): Translations['translations'][number] => ({ stage: 'published', from: 'vi', to, stale: false, createdAt: '2026-11-14 10:00:00+00', segments: [{ key: 'summary', text, state: 'ok', codes: [] }] });
    const mine: Translations = { meetingId: 'm1', translations: [into('en', 'English text of the summary'), into('zh', '摘要的中文翻译')] };
    const zh = render({ status: { to: 'zh', targets: ['en', 'zh'] }, mine });
    expect(zh).toContain('摘要的中文翻译');
    expect(zh).not.toContain('English text of the summary');
    expect(zh).toContain('lang="zh-Hans"');
    const english = render({ status: { to: 'en', targets: ['en', 'zh'] }, mine });
    expect(english).toContain('English text of the summary');
    expect(english).not.toContain('摘要的中文翻译');
  });

  it('tells readers when a shared translation for the selected language is already published so they save AI budget (#8238)', () => {
    const shared = {
      meetingId: 'm1',
      from: 'vi' as const,
      versions: [{ language: 'en' as const, publishedAt: '2026-12-12T00:00:00Z', segments: [{ key: 'summary', text: 'Shared English.' }] }],
    };
    const enHtml = render({ versions: shared, locale: 'en' });
    expect(enHtml).toContain('data-testid="translation-shared-available"');
    expect(enHtml).toContain(en.meetings.results.translation.sharedAvailable.replace('{language}', 'English'));

    const viHtml = render({ versions: shared, locale: 'vi' });
    expect(viHtml).toContain('data-testid="translation-shared-available"');
    expect(viHtml).toContain(viMessages.meetings.results.translation.sharedAvailable.replace('{language}', 'English'));

    // A different selected language with no published version shows no banner.
    const zhHtml = render({ status: { to: 'zh', targets: ['en', 'zh'] }, versions: shared, locale: 'en' });
    expect(zhHtml).not.toContain('data-testid="translation-shared-available"');
  });
});

describe('MeetingTranslation mounted DOM hardening (#10532)', () => {
  const domHarness = createScopedDomHarness(() => {
    api.client.clear();
    api.translateCall.mockReset();
    api.copyMock.mockReset();
    api.statusFetcher = null;
    api.getFetcher = null;
  });

  beforeEach(() => {
    vi.useRealTimers();
    api.client.clear();
    api.translateCall.mockReset();
    api.copyMock.mockReset();
    api.copyMock.mockResolvedValue(true);
    api.statusFetcher = null;
    api.getFetcher = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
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

  function seedMeeting(
    meetingId: string,
    opts: {
      stage?: 'draft' | 'published';
      status?: Partial<TranslationStatus>;
      to?: TranslationTarget;
      mine?: Translations;
      meter?: Record<string, unknown>;
    } = {},
  ): void {
    const stage = opts.stage ?? 'published';
    const statusInput = { meetingId, stage, ...(opts.to ? { to: opts.to } : {}) };
    api.client.setQueryData(['meetings', 'translation', 'status', statusInput], {
      ...STATUS,
      meetingId,
      stage,
      ...(opts.to ? { to: opts.to } : {}),
      ...opts.status,
    });
    api.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { ...METER, ...opts.meter });
    if (opts.mine) {
      api.client.setQueryData(['meetings', 'translation', 'get', { meetingId }], opts.mine);
    }
    api.client.setQueryData(['meetings', 'minutesVersion', 'get', { meetingId }], { meetingId, from: 'vi', versions: [] });
  }

  it('prevents same-tick double-click metered spend and scopes inFlightRef across meeting switches under StrictMode', async () => {
    seedMeeting(MEETING_1, { status: { targets: ['en', 'zh'] } });
    seedMeeting(MEETING_2, { status: { targets: ['en', 'zh'] } });
    const req1 = createDeferred<Translated>();
    const req2 = createDeferred<Translated>();
    api.translateCall.mockReturnValueOnce(req1.promise).mockReturnValueOnce(req2.promise);

    const view = mount(<MeetingTranslation meetingId={MEETING_1} stage="published" original={ORIGINAL} />, 'en', true);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="translation-run"]')!;
    const selectEl = () => view.container.querySelector('select')!;

    // Rapid same-tick double click fires only ONE translate RPC.
    await act(async () => {
      clickNode(runBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(1);
    expect(api.translateCall).toHaveBeenCalledWith({ meetingId: MEETING_1, stage: 'published' });
    expect(runBtn().disabled).toBe(true);
    expect(selectEl().disabled).toBe(true);

    // Switching to MEETING_2 while MEETING_1 is still pending must NOT permanently lock MEETING_2.
    await view.render(<MeetingTranslation meetingId={MEETING_2} stage="published" original={ORIGINAL} />);
    expect(runBtn().disabled).toBe(false);
    expect(selectEl().disabled).toBe(false);

    // Clicking Translate on MEETING_2 twice in the same tick fires exactly one RPC for MEETING_2.
    await act(async () => {
      clickNode(runBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(2);
    expect(api.translateCall).toHaveBeenLastCalledWith({ meetingId: MEETING_2, stage: 'published' });
    expect(runBtn().disabled).toBe(true);

    // Late settlement of MEETING_1 must NOT unlock MEETING_2's in-flight request.
    await act(async () => {
      req1.resolve({ meetingId: MEETING_1, stage: 'published', runId: null, state: 'ready', errorCode: null });
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.translateCall).toHaveBeenCalledTimes(2);
    expect(runBtn().disabled).toBe(true);

    // Settling MEETING_2 unlocks the button cleanly.
    await act(async () => {
      req2.resolve({ meetingId: MEETING_2, stage: 'published', runId: null, state: 'ready', errorCode: null });
      await flushMicrotasks();
    });
    expect(runBtn().disabled).toBe(false);
    expect(selectEl().disabled).toBe(false);
  });

  it('disables TranslationTargetPicker while status is switching (placeholderData) and validates target values', async () => {
    const pickedValues: TranslationTarget[] = [];
    const pickerView = mount(
      <TranslationTargetPicker id="picker-test" targets={['en', 'zh']} value="en" onChange={(to) => pickedValues.push(to)} />,
      'en',
      true,
    );
    await pickerView.render();
    const pickerSelect = pickerView.container.querySelector('select')!;

    await act(async () => {
      pickSelect(pickerSelect, 'fr');
      pickSelect(pickerSelect, '__proto__');
      pickSelect(pickerSelect, 'constructor');
      await flushMicrotasks();
    });
    expect(pickedValues).toEqual([]);

    await act(async () => {
      pickSelect(pickerSelect, 'zh');
      await flushMicrotasks();
    });
    expect(pickedValues).toEqual(['zh']);
    await pickerView.unmount();
    await domHarness.teardownScopedDom();

    // Now test switching disable state in MeetingTranslation when target status fetch is in-flight.
    seedMeeting(MEETING_1, { status: { to: 'en', targets: ['en', 'zh'] } });
    const zhStatusDeferred = createDeferred<TranslationStatus>();
    api.statusFetcher = (input) => {
      if (input.to === 'zh') return zhStatusDeferred.promise;
      return Promise.resolve({ ...STATUS, meetingId: input.meetingId, stage: 'published', to: 'en', targets: ['en', 'zh'] });
    };

    const view = mount(<MeetingTranslation meetingId={MEETING_1} stage="published" original={ORIGINAL} />, 'en', true);
    await view.render();

    const selectEl = () => view.container.querySelector('select')!;
    const runBtn = () => view.container.querySelector('[data-testid="translation-run"]')!;
    expect(selectEl().disabled).toBe(false);
    expect(runBtn().disabled).toBe(false);

    await act(async () => {
      pickSelect(selectEl(), 'zh');
      await flushMicrotasks();
    });
    // While zh status is still loading via keepPreviousData, both picker and button stay disabled.
    expect(selectEl().disabled).toBe(true);
    expect(runBtn().disabled).toBe(true);

    await act(async () => {
      zhStatusDeferred.resolve({ ...STATUS, meetingId: MEETING_1, stage: 'published', to: 'zh', targets: ['en', 'zh'] });
      await flushMicrotasks();
    });
    expect(selectEl().disabled).toBe(false);
    expect(runBtn().disabled).toBe(false);
  });

  it('scopes React Query invalidations to reqMeetingId on ready, refreshes status and ai.meter on failure/error, and announces errors with role="alert"', async () => {
    seedMeeting(MEETING_1);
    seedMeeting(MEETING_2);
    const invalidateSpy = vi.spyOn(api.client, 'invalidateQueries');

    const view = mount(<MeetingTranslation meetingId={MEETING_1} stage="published" original={ORIGINAL} />, 'en', true);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="translation-run"]')!;

    // 1. Ready outcome invalidates MEETING_1 get + status + ai.meter (never unscoped meetings.translation or MEETING_2).
    api.translateCall.mockResolvedValueOnce({ meetingId: MEETING_1, stage: 'published', runId: null, state: 'ready', errorCode: null });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    const readyKeys = invalidateSpy.mock.calls.map(([f]) => (f as { queryKey: unknown[] }).queryKey);
    expect(readyKeys).toEqual([
      ['meetings', 'translation', 'get', { meetingId: MEETING_1 }],
      ['meetings', 'translation', 'status', { meetingId: MEETING_1 }],
      ['ai', 'meter'],
    ]);
    expect(readyKeys).not.toContainEqual(['meetings', 'translation']);
    expect(readyKeys.some((k) => JSON.stringify(k).includes(MEETING_2))).toBe(false);

    // 2. Failed outcome (AI_BUDGET_EXHAUSTED) invalidates MEETING_1 status + ai.meter and renders role="alert".
    invalidateSpy.mockClear();
    api.translateCall.mockResolvedValueOnce({
      meetingId: MEETING_1,
      stage: 'published',
      runId: null,
      state: 'failed',
      errorCode: 'AI_BUDGET_EXHAUSTED',
    });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    const failedKeys = invalidateSpy.mock.calls.map(([f]) => (f as { queryKey: unknown[] }).queryKey);
    expect(failedKeys).toEqual([
      ['meetings', 'translation', 'status', { meetingId: MEETING_1 }],
      ['ai', 'meter'],
    ]);
    const failureAlerts = view.container.querySelectorAll('[role="alert"]');
    expect(failureAlerts).toHaveLength(1);
    expect(failureAlerts[0]!.textContent).toContain(en.meetings.results.translation.codes.AI_BUDGET_EXHAUSTED);

    // 3. TRANSLATION_STALE refreshes MEETING_1 get + status + ai.meter.
    invalidateSpy.mockClear();
    api.translateCall.mockResolvedValueOnce({
      meetingId: MEETING_1,
      stage: 'published',
      runId: null,
      state: 'failed',
      errorCode: 'TRANSLATION_STALE',
    });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    const staleKeys = invalidateSpy.mock.calls.map(([f]) => (f as { queryKey: unknown[] }).queryKey);
    expect(staleKeys).toEqual([
      ['meetings', 'translation', 'get', { meetingId: MEETING_1 }],
      ['meetings', 'translation', 'status', { meetingId: MEETING_1 }],
      ['ai', 'meter'],
    ]);
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(en.meetings.results.translation.codes.TRANSLATION_STALE);

    // 4. Mutation rejection (onError) invalidates MEETING_1 status + ai.meter and renders role="alert".
    invalidateSpy.mockClear();
    api.translateCall.mockRejectedValueOnce(new Error('Network unavailable'));
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    const errorKeys = invalidateSpy.mock.calls.map(([f]) => (f as { queryKey: unknown[] }).queryKey);
    expect(errorKeys).toEqual([
      ['meetings', 'translation', 'status', { meetingId: MEETING_1 }],
      ['ai', 'meter'],
    ]);
    const errorAlerts = view.container.querySelectorAll('[role="alert"]');
    expect(errorAlerts).toHaveLength(1);
    expect(errorAlerts[0]!.textContent).toContain('Network unavailable');
  });

  it('guards copy with a synchronous lock and try/catch, clears copyState and timers on filter/target/unmount, and auto-resets reviewFilter after fresh 0-issue translation', async () => {
    vi.useFakeTimers();
    const initialMine = translations({}, MEETING_1);
    seedMeeting(MEETING_1, { status: { targets: ['en', 'zh'] }, mine: initialMine });
    seedMeeting(MEETING_1, { to: 'en', status: { to: 'en', targets: ['en', 'zh'] } });
    seedMeeting(MEETING_1, { to: 'zh', status: { to: 'zh', targets: ['en', 'zh'] } });

    const view = mount(<MeetingTranslation meetingId={MEETING_1} stage="published" original={ORIGINAL} />, 'en', true);
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="translation-copy"]')!;
    const copyStatus = () => view.container.querySelector('[data-testid="translation-copy-status"]')!;
    const needsReviewBtn = () => view.container.querySelector('[data-testid="translation-filter-needs-review"]')!;
    const allBtn = () => view.container.querySelector('[data-testid="translation-filter-all"]')!;
    const runBtn = () => view.container.querySelector('[data-testid="translation-run"]')!;

    // 1. Synchronous throw from copyDeliveryText is caught cleanly and shows failed status.
    api.copyMock.mockImplementationOnce(() => {
      throw new Error('Clipboard access denied');
    });
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copyFailed);

    // 2. Rapid double-click on Copy invokes copyDeliveryText at most once while in-flight.
    const copyDeferred = createDeferred<boolean>();
    api.copyMock.mockReset();
    api.copyMock.mockReturnValueOnce(copyDeferred.promise);
    await act(async () => {
      clickNode(copyBtn());
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(api.copyMock).toHaveBeenCalledTimes(1);
    expect(copyBtn().disabled).toBe(true);

    await act(async () => {
      copyDeferred.resolve(true);
      await flushMicrotasks();
    });
    expect(copyBtn().disabled).toBe(false);
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copied);

    // 3. Changing reviewFilter immediately clears copyState and cancels its pending reset timer.
    await act(async () => {
      vi.advanceTimersByTime(1_500);
      clickNode(needsReviewBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe('');
    expect(needsReviewBtn().getAttribute('aria-pressed')).toBe('true');

    // Copy again while filtered to needs_review; advancing 2_000ms (past the first timer's 3_000ms mark) proves the first timer was cancelled.
    api.copyMock.mockResolvedValueOnce(true);
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copied);
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copied);

    // 4. Fresh translation completes with 0 needs_review segments -> clears copyState and auto-resets reviewFilter to 'all'.
    const cleanMine: Translations = {
      meetingId: MEETING_1,
      translations: [
        {
          stage: 'published',
          from: 'vi',
          to: 'en',
          stale: false,
          createdAt: '2026-12-20 01:00:00+00',
          segments: [
            { key: 'summary', text: 'Agreed on 1,250,000 for customer A.', state: 'ok', codes: [] },
            { key: 'decision:0', text: 'Keep the old price', state: 'ok', codes: [] },
            { key: `item:${ITEM_ID}`, text: 'Send quote to customer', state: 'ok', codes: [] },
          ],
        },
      ],
    };
    api.getFetcher = () => Promise.resolve(cleanMine);
    api.translateCall.mockResolvedValueOnce({ meetingId: MEETING_1, stage: 'published', runId: null, state: 'ready', errorCode: null });

    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe('');
    expect(allBtn().getAttribute('aria-pressed')).toBe('true');
    expect(needsReviewBtn().getAttribute('aria-pressed')).toBe('false');
    expect(view.container.textContent).toContain('Send quote to customer');
    expect(view.container.querySelector('[data-testid="translation-filter-empty"]')).toBeNull();

    // 5. Manually clicking Needs review (0) on an existing clean translation still shows the empty filter state.
    await act(async () => {
      clickNode(needsReviewBtn());
      await flushMicrotasks();
    });
    expect(needsReviewBtn().getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="translation-filter-empty"]')?.textContent).toBe(
      en.meetings.results.translation.workbench.filterEmpty,
    );

    // 6. Copy feedback auto-resets after timer, target switch clears copy feedback, and unmount cancels any pending timer cleanly.
    api.copyMock.mockResolvedValueOnce(true);
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copied);
    await act(async () => {
      vi.advanceTimersByTime(3_000);
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe('');

    api.copyMock.mockResolvedValueOnce(true);
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copied);
    const selectEl = view.container.querySelector('select')!;
    await act(async () => {
      pickSelect(selectEl, 'zh');
      await flushMicrotasks();
    });
    await act(async () => {
      pickSelect(view.container.querySelector('select')!, 'en');
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe('');

    api.copyMock.mockResolvedValueOnce(true);
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.results.translation.workbench.copied);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    await view.unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    // Advancing timers after unmount must not throw or update unmounted state.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await flushMicrotasks();
    });
  });

  it('keeps blocked live status region mounted across transitions and preserves keyboard focusability and >= 44px touch targets', async () => {
    seedMeeting(MEETING_1, { status: { targets: ['en', 'zh'] }, mine: translations({}, MEETING_1) });
    const view = mount(<MeetingTranslation meetingId={MEETING_1} stage="published" original={ORIGINAL} />, 'en', true);
    await view.render();

    const liveRegionBefore = view.container.querySelector('[data-testid="translation-blocked-live"]')!;
    expect(liveRegionBefore).not.toBeNull();
    expect(liveRegionBefore.getAttribute('role')).toBe('status');
    expect(liveRegionBefore.getAttribute('aria-live')).toBe('polite');
    expect(liveRegionBefore.querySelector('[data-testid="translation-blocked"]')).toBeNull();

    const filterGroup = view.container.querySelector('[data-testid="translation-review-filters"]')!;
    expect(filterGroup.getAttribute('role')).toBe('group');
    expect(filterGroup.getAttribute('aria-label')).toBe(en.meetings.results.translation.workbench.filterLabel);

    for (const selector of [
      '[data-testid="translation-copy"]',
      '[data-testid="translation-filter-all"]',
      '[data-testid="translation-filter-needs-review"]',
      '[data-testid="translation-run"]',
      'select',
    ]) {
      const el = view.container.querySelector(selector)!;
      expect(el, selector).not.toBeNull();
      expect(el.className, selector).toContain('max-md:min-h-11');
    }

    // Transition AI meter to budget stop -> same DOM live region node receives blocked text, and button stays keyboard focusable via aria-disabled.
    await act(async () => {
      api.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { ...METER, state: 'stop' });
      await flushMicrotasks();
    });
    const liveRegionAfter = view.container.querySelector('[data-testid="translation-blocked-live"]')!;
    expect(liveRegionAfter).toBe(liveRegionBefore);
    expect(liveRegionAfter.querySelector('[data-testid="translation-blocked"]')?.textContent).toBe(
      en.meetings.results.translation.blocked.budget,
    );

    const runBtn = view.container.querySelector('[data-testid="translation-run"]')!;
    expect(runBtn.getAttribute('aria-disabled')).toBe('true');
    expect(runBtn.disabled).toBe(false);
    expect(runBtn.getAttribute('aria-describedby')).toContain(liveRegionAfter.getAttribute('id')!);
  });
});
