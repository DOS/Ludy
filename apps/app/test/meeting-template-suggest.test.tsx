// SPDX-License-Identifier: AGPL-3.0-only
// "Gợi ý loại cuộc họp" on a meeting's page (#4772, #10503):
//   - Server-rendered checks: visibility gates (recorder, transcript, general template, Vy status), code reasons in VI/EN, Vy answers (suggested, none, failed), dynamic useId() ARIA linkage, and non-finite/negative seconds guards.
//   - Mounted DOM hardening (#10503): synchronous single-flight locks and mutual exclusion across Ask Vy and Take, meeting-scoped query invalidations, Vy availability status invalidation,
//     eligibility-flip reset and dismiss epoch fencing, cross-error clearing, rAF handle cancellation on unmount and re-schedule, unique ARIA IDs across multiple cards, aria-controls/aria-busy, Escape IME guard, and 44px targets.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SuggestableTemplate, TemplateSuggestion, TemplateVyAnswer } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  vyCall: vi.fn<(input: { meetingId: string }) => Promise<TemplateVyAnswer>>(),
  setTemplateCall: vi.fn<(input: { meetingId: string; summaryTemplate: SuggestableTemplate }) => Promise<unknown>>(),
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
          return (opts?: { input?: unknown }) => {
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            const route = path.join('.');
            return {
              queryKey,
              queryFn: () => {
                const cached = client.current.getQueryData(queryKey);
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
          if (route === 'meetings.templateSuggest.vy') return client.vyCall;
          if (route === 'meetings.setTemplate') return client.setTemplateCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTemplateSuggest, CodeSuggestion, VyResult, templateSuggestRunCodeOf } = await import('../src/components/meeting-template-suggest.tsx');

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const MEETING = '11111111-1111-4111-8111-111111111111';
const MEETING_2 = '22222222-2222-4222-8222-222222222222';
const suggestion = (over: Partial<TemplateSuggestion> = {}): TemplateSuggestion => ({
  meetingId: MEETING,
  state: 'suggested',
  template: 'customer',
  reasons: ['deal'],
  ...over,
});
const gate = (
  code: TemplateSuggestion | null,
  vyEnabled: boolean | null,
  props: { isRecorder?: boolean; hasTranscript?: boolean; template?: string } = {},
  locale: 'en' | 'vi' = 'vi',
) => {
  client.current.clear();
  if (code !== null) client.current.setQueryData(['meetings', 'templateSuggest', 'suggest', { meetingId: MEETING }], code);
  if (vyEnabled !== null) {
    client.current.setQueryData(['meetings', 'templateSuggest', 'status', { meetingId: MEETING }], {
      meetingId: MEETING,
      enabled: vyEnabled,
      reason: vyEnabled ? null : 'off',
    });
  }
  return wrap(
    <MeetingTemplateSuggest
      meetingId={MEETING}
      onJump={() => undefined}
      isRecorder={props.isRecorder ?? true}
      hasTranscript={props.hasTranscript ?? true}
      template={props.template ?? 'general'}
    />,
    locale,
  );
};
const vyAnswer = (over: Partial<TemplateVyAnswer> = {}): TemplateVyAnswer => ({
  state: 'suggested',
  errorCode: null,
  template: 'supplier',
  reason: 'Nói về giao hàng.',
  seconds: 3725,
  dropped: 0,
  ...over,
});
const vyResult = (a: TemplateVyAnswer, locale: 'en' | 'vi' = 'vi') =>
  wrap(<VyResult answer={a} taking={false} onTake={() => undefined} onJump={() => undefined} />, locale);

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function dispatchKeyDown(
  node: FakeDomNode,
  opts: { key: string; isComposing?: boolean; keyCode?: number },
): void {
  node.dispatchEvent({
    type: 'keydown',
    key: opts.key,
    isComposing: Boolean(opts.isComposing),
    keyCode: opts.keyCode ?? 0,
    bubbles: true,
    cancelable: true,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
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

describe('who sees the card', () => {
  it('shows code\'s suggestion to the recorder of a meeting with a transcript still on the general summary, in both languages', () => {
    const html = gate(suggestion({}), null);
    expect(html).toContain('data-testid="template-suggest"');
    expect(html).toContain('Gợi ý loại cuộc họp');
    expect(html).toContain('Họp khách hàng');
    expect(html).toContain('Dùng loại này');
    expect(html).toContain('cuộc họp này gắn với một deal bán hàng');
    expect(gate(suggestion({}), null, {}, 'en')).toContain('Because this meeting is linked to a deal.');
  });
  it('words every reason and joins several', () => {
    const html = gate(suggestion({ template: 'one_on_one', reasons: ['title', 'people'] }), null, {}, 'en');
    expect(html).toContain('Because the title names this kind of meeting; the recorder and the one other person who can read the meeting are the only two people.');
    for (const reason of ['series', 'deal', 'title', 'people'] as const) {
      expect(en.meetings.templateSuggest.reasons[reason]).not.toBe('');
      expect(viMessages.meetings.templateSuggest.reasons[reason]).not.toBe('');
    }
  });
  it('shows nothing for a person who is not the recorder, with no transcript, for a meeting already on a type, or when there is nothing to suggest', () => {
    expect(gate(suggestion({}), null, { isRecorder: false })).toBe('');
    expect(gate(suggestion({}), null, { hasTranscript: false })).toBe('');
    expect(gate(suggestion({}), null, { template: 'customer' })).toBe('');
    expect(gate(suggestion({ state: 'not_applicable', template: null, reasons: [] }), null)).toBe('');
    expect(gate(null, null)).toBe('');
  });
  it('offers Vy only when code cannot tell and Vy may work: otherwise no card and no word about it', () => {
    const unknown = suggestion({ state: 'unknown', template: null, reasons: [] });
    const html = gate(unknown, true);
    expect(html).toContain('data-testid="template-suggest-vy"');
    expect(html).toContain('Nhờ Vy gợi ý');
    expect(html).not.toContain('data-testid="template-suggest-take"');
    expect(gate(unknown, false)).toBe('');
    expect(gate(unknown, null)).toBe('');
  });
  it('has one button that takes code\'s suggestion, and nothing else writes', () => {
    const html = gate(suggestion({}), null);
    const buttons = [...html.matchAll(/<button[^>]*data-testid="([^"]+)"/g)].map((m) => m[1]);
    expect(buttons).toEqual(['template-suggest-take']);
  });
});

describe('code\'s suggestion', () => {
  it('names its button by the type it takes via unique useId() aria-describedby across multiple instances', () => {
    const html = wrap(
      <>
        <CodeSuggestion template="supplier" reasons={['title']} taking={false} onTake={() => undefined} />
        <CodeSuggestion template="customer" reasons={['deal']} taking={false} onTake={() => undefined} />
      </>,
      'en',
    );
    expect(html).toContain('Supplier meeting');
    expect(html).toContain('Customer meeting');
    expect(html).toContain('Use this type');
    expect(html).not.toContain('id="template-suggest-name"');
    const spanIds = [...html.matchAll(/<span id="([^"]+)"[^>]*>(?:Supplier meeting|Customer meeting)<\/span>/g)].map((m) => m[1]);
    const describedBys = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map((m) => m[1]);
    expect(spanIds).toHaveLength(2);
    expect(describedBys).toEqual(spanIds);
    expect(spanIds[0]).not.toBe(spanIds[1]);
  });
});

describe('Vy\'s answer', () => {
  it('shows the type, the reason as plain text and the time of the line it rests on as a way to open it', () => {
    const html = vyResult(vyAnswer({ reason: 'Nói về <b>giao hàng</b>.' }));
    expect(html).toContain('Họp với nhà cung cấp');
    expect(html).toContain('1:02:05');
    expect(html).toContain('data-testid="template-suggest-vy-take"');
    expect(html).toContain('không được lưu');
    // Markup in the reason stays text.
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;giao hàng&lt;/b&gt;');
  });
  it('uses unique useId() aria-describedby across two VyResult instances', () => {
    const html = wrap(
      <>
        <VyResult answer={vyAnswer({ template: 'supplier' })} taking={false} onTake={() => undefined} onJump={() => undefined} />
        <VyResult answer={vyAnswer({ template: 'customer' })} taking={false} onTake={() => undefined} onJump={() => undefined} />
      </>,
      'en',
    );
    expect(html).not.toContain('id="template-suggest-vy-name"');
    const spanIds = [...html.matchAll(/<span id="([^"]+)"[^>]*>(?:Supplier meeting|Customer meeting)<\/span>/g)].map((m) => m[1]);
    const describedBys = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map((m) => m[1]);
    expect(spanIds).toHaveLength(2);
    expect(describedBys).toEqual(spanIds);
    expect(spanIds[0]).not.toBe(spanIds[1]);
  });
  it('names the time button by what it does, at a size a finger can hit (WCAG 2.5.3, 2.5.8)', () => {
    const html = vyResult(vyAnswer({}), 'en');
    const [tag, time] = [...html.matchAll(/<button[^>]*data-testid="template-suggest-jump"[^>]*>([^<]*)<\/button>/g)][0] ?? [];
    expect(tag).toContain(`aria-label="Open the transcript at ${time}"`);
    expect(tag).toContain('min-h-6');
    expect(tag).toContain('max-md:min-h-11');
  });
  it('omits the jump button and never renders NaN for non-finite, negative, or null seconds', () => {
    for (const invalidSeconds of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.5, null] as Array<number | null>) {
      const html = vyResult(vyAnswer({ seconds: invalidSeconds }), 'en');
      expect(html).toContain('data-testid="template-suggest-vy-answer"');
      expect(html).not.toContain('data-testid="template-suggest-jump"');
      expect(html).not.toContain('NaN');
    }
    const zeroHtml = vyResult(vyAnswer({ seconds: 0 }), 'en');
    expect(zeroHtml).toContain('data-testid="template-suggest-jump"');
    expect(zeroHtml).toContain('>0:00</button>');
    const fractionalHtml = vyResult(vyAnswer({ seconds: 65.9 }), 'en');
    expect(fractionalHtml).toContain('>1:05</button>');
  });
  it('says "no type fits" for an empty answer, in both languages', () => {
    expect(vyResult(vyAnswer({ state: 'none', template: null, reason: null, seconds: null }))).toContain('Chưa có loại nào hợp rõ ràng');
    expect(vyResult(vyAnswer({ state: 'none', template: null, reason: null, seconds: null }), 'en')).toContain('No type fits clearly');
  });
  it('words a failure by its fixed code, and any other code in general words', () => {
    const failed = (errorCode: string) => vyAnswer({ state: 'failed', errorCode, template: null, reason: null, seconds: null });
    expect(vyResult(failed('AI_BUDGET_EXHAUSTED'))).toContain('Ngân sách AI');
    expect(vyResult(failed('AI_BUDGET_EXHAUSTED'), 'en')).toContain('The AI budget for this period is used up.');
    expect(vyResult(failed('SOMETHING_ELSE'), 'en')).toContain('Try again in a few minutes');
    expect(templateSuggestRunCodeOf(null)).toBe('default');
    expect(templateSuggestRunCodeOf('TEMPLATE_SUGGEST_TIMEOUT')).toBe('TEMPLATE_SUGGEST_TIMEOUT');
  });
});

describe('MeetingTemplateSuggest mounted DOM hardening (#10503)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    client.vyCall.mockReset();
    client.setTemplateCall.mockReset();
  });

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi', useStrictMode = false) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      body,
      container,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          const wrapped = (
            <QueryClientProvider client={client.current}>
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
    opts: { code?: TemplateSuggestion; vyEnabled?: boolean },
  ): void {
    client.current.setQueryData(['meetings', 'get', { meetingId }], { id: meetingId, summaryTemplate: 'general' });
    if (opts.code !== undefined) {
      client.current.setQueryData(['meetings', 'templateSuggest', 'suggest', { meetingId }], opts.code);
    }
    if (opts.vyEnabled !== undefined) {
      client.current.setQueryData(['meetings', 'templateSuggest', 'status', { meetingId }], {
        meetingId,
        enabled: opts.vyEnabled,
        reason: opts.vyEnabled ? null : 'off',
      });
    }
  }

  it('prevents synchronous double-clicks on Ask Vy and Take and enforces mutual exclusion across Ask and Take under StrictMode', async () => {
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });
    const run1 = createDeferred<TemplateVyAnswer>();
    const run2 = createDeferred<TemplateVyAnswer>();
    const take1 = createDeferred<unknown>();
    const take2 = createDeferred<unknown>();
    client.vyCall.mockReturnValueOnce(run1.promise).mockReturnValueOnce(run2.promise);
    client.setTemplateCall.mockReturnValueOnce(take1.promise).mockReturnValueOnce(take2.promise);

    const view = mount(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
      'vi',
      true,
    );
    await view.render();

    const askBtn = () => view.container.querySelector('[data-testid="template-suggest-vy"]')!;
    const controlsId = askBtn().getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const statusRegion = view.container.querySelector(`[id="${controlsId}"]`)!;
    expect(statusRegion.getAttribute('role')).toBe('status');
    expect(statusRegion.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion.getAttribute('aria-busy')).toBe('false');

    // Two synchronous clicks on Ask Vy in the same tick fire at most 1 metered RPC.
    await act(async () => {
      clickNode(askBtn());
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(client.vyCall).toHaveBeenCalledTimes(1);
    expect(client.vyCall).toHaveBeenCalledWith({ meetingId: MEETING });
    expect(askBtn().disabled).toBe(true);
    expect(statusRegion.getAttribute('aria-busy')).toBe('true');

    // Resolve first Vy answer -> busy clears, button switches to "again".
    await act(async () => {
      run1.resolve(vyAnswer({ template: 'supplier', reason: 'Bàn đơn hàng.', seconds: 120 }));
      await flushMicrotasks();
    });
    expect(statusRegion.getAttribute('aria-busy')).toBe('false');
    expect(askBtn().textContent).toBe(viMessages.meetings.templateSuggest.again);

    // Same-tick Take + Ask Vy -> Take acquires lock first, Ask Vy is blocked (mutually exclusive).
    const vyTakeBtn = () => view.container.querySelector('[data-testid="template-suggest-vy-take"]')!;
    await act(async () => {
      clickNode(vyTakeBtn());
      clickNode(vyTakeBtn());
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(client.setTemplateCall).toHaveBeenCalledTimes(1);
    expect(client.setTemplateCall).toHaveBeenCalledWith({ meetingId: MEETING, summaryTemplate: 'supplier' });
    expect(client.vyCall).toHaveBeenCalledTimes(1);

    // Reject Take -> lock releases in onSettled and takeError renders.
    await act(async () => {
      take1.reject(new Error('Không lưu được mẫu'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Không lưu được mẫu');

    // Same-tick Ask Vy + Take -> Ask Vy acquires lock first, Take is blocked, and ask.onMutate clears prior takeError.
    await act(async () => {
      clickNode(askBtn());
      clickNode(vyTakeBtn());
      await flushMicrotasks();
    });
    expect(client.vyCall).toHaveBeenCalledTimes(2);
    expect(client.setTemplateCall).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();

    // Resolve run2 and confirm Take works again after ask settles.
    await act(async () => {
      run2.resolve(vyAnswer({ template: 'customer', reason: 'Bàn báo giá.', seconds: 45 }));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(vyTakeBtn());
      take2.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(client.setTemplateCall).toHaveBeenCalledTimes(2);
    expect(client.setTemplateCall).toHaveBeenLastCalledWith({ meetingId: MEETING, summaryTemplate: 'customer' });
  });

  it('invalidates only scoped meetingId queries on take and refreshes Vy status on budget/stop/availability failures', async () => {
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });
    seedMeeting(MEETING_2, {
      code: suggestion({ meetingId: MEETING_2, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });

    const view = mount(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await view.render();

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    const askBtn = () => view.container.querySelector('[data-testid="template-suggest-vy"]')!;

    // 1. AI_BUDGET_EXHAUSTED answer invalidates ONLY MEETING status, keeps button text as askVy (not again), and keeps role="alert" outside role="status".
    client.vyCall.mockResolvedValueOnce({
      state: 'failed',
      errorCode: 'AI_BUDGET_EXHAUSTED',
      template: null,
      reason: null,
      seconds: null,
      dropped: 0,
    });
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'templateSuggest', 'status', { meetingId: MEETING }],
    });
    expect(client.current.getQueryState(['meetings', 'templateSuggest', 'status', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(askBtn().textContent).toBe(viMessages.meetings.templateSuggest.askVy);
    const statusRegion = view.container.querySelector('[role="status"]')!;
    expect(statusRegion.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="template-suggest-failed"]')?.textContent).toContain('Ngân sách AI');

    // 2. AI_STOPPED answer invalidates ONLY MEETING status.
    invalidateSpy.mockClear();
    client.vyCall.mockResolvedValueOnce({
      state: 'failed',
      errorCode: 'AI_STOPPED',
      template: null,
      reason: null,
      seconds: null,
      dropped: 0,
    });
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'templateSuggest', 'status', { meetingId: MEETING }],
    });

    // 3. Thrown Vy availability error (SUMMARY_OFF / nested data.code VY_NOT_ALLOWED) invalidates ONLY MEETING status.
    invalidateSpy.mockClear();
    client.vyCall.mockRejectedValueOnce(Object.assign(new Error('AI off'), { code: 'SUMMARY_OFF' }));
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'templateSuggest', 'status', { meetingId: MEETING }],
    });

    invalidateSpy.mockClear();
    client.vyCall.mockRejectedValueOnce(Object.assign(new Error('Denied'), { data: { code: 'VY_NOT_ALLOWED' } }));
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'templateSuggest', 'status', { meetingId: MEETING }],
    });

    // 4. Transient timeout failure or generic network error does NOT needlessly invalidate status.
    invalidateSpy.mockClear();
    client.vyCall.mockResolvedValueOnce({
      state: 'failed',
      errorCode: 'TEMPLATE_SUGGEST_TIMEOUT',
      template: null,
      reason: null,
      seconds: null,
      dropped: 0,
    });
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 5. Taking a suggested template invalidates ONLY MEETING's get, suggest, and status keys (never MEETING_2).
    invalidateSpy.mockClear();
    client.vyCall.mockResolvedValueOnce(vyAnswer({ template: 'supplier', reason: 'Giao hàng.', seconds: 60 }));
    client.setTemplateCall.mockResolvedValueOnce({ ok: true });
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy-take"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(3);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'get', { meetingId: MEETING }] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'templateSuggest', 'suggest', { meetingId: MEETING }] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'templateSuggest', 'status', { meetingId: MEETING }] });
    expect(client.current.getQueryState(['meetings', 'get', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(client.current.getQueryState(['meetings', 'templateSuggest', 'suggest', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(client.current.getQueryState(['meetings', 'templateSuggest', 'status', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
  });

  it('resets state and fences late responses when eligibility flips false, fences dismissed Vy runs, and clears askError on take', async () => {
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });
    const pendingBeforeIneligible = createDeferred<TemplateVyAnswer>();
    const pendingBeforeDismiss = createDeferred<TemplateVyAnswer>();
    client.vyCall
      .mockReturnValueOnce(pendingBeforeIneligible.promise)
      .mockResolvedValueOnce(vyAnswer({ template: 'customer', reason: 'Báo giá khách hàng.', seconds: 30 }))
      .mockReturnValueOnce(pendingBeforeDismiss.promise)
      .mockRejectedValueOnce(new Error('Lỗi tạm thời từ Vy'));
    client.setTemplateCall.mockResolvedValueOnce({ ok: true });

    const view = mount(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await view.render();

    // Start ask, then flip isRecorder -> false before it resolves.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy"]'));
      await flushMicrotasks();
    });
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder={false} hasTranscript template="general" onJump={() => undefined} />,
    );
    expect(view.container.querySelector('[data-testid="template-suggest"]')).toBeNull();

    // Flip eligible back to true, then resolve the old promise -> fenced by bumped askEpochRef.
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await act(async () => {
      pendingBeforeIneligible.resolve(vyAnswer({ template: 'supplier', reason: 'Phản hồi trễ không được hiện.', seconds: 10 }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="template-suggest-vy-answer"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="template-suggest-vy"]')?.textContent).toBe(viMessages.meetings.templateSuggest.askVy);

    // Get a Vy suggestion, then click Ask again + Dismiss in the same tick -> dismiss bumps epoch so late response cannot resurrect panel.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="template-suggest-vy-answer"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="template-suggest-vy"]')?.textContent).toBe(viMessages.meetings.templateSuggest.again);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy"]'));
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy-dismiss"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      pendingBeforeDismiss.resolve(vyAnswer({ template: 'supplier', reason: 'Không được hồi sinh sau khi ẩn.', seconds: 25 }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="template-suggest-vy-answer"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="template-suggest-vy"]')?.textContent).toBe(viMessages.meetings.templateSuggest.askVy);

    // Trigger an askError, then switch code suggestion to suggested and click Take -> take.onMutate clears stale askError.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Lỗi tạm thời từ Vy');

    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'suggested', template: 'customer', reasons: ['deal'] }),
      vyEnabled: true,
    });
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-take"]'));
      await flushMicrotasks();
    });
    expect(client.setTemplateCall).toHaveBeenCalledWith({ meetingId: MEETING, summaryTemplate: 'customer' });

    // Switch back to unknown state without toggling eligibility -> askError was cleared by take.onMutate.
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    expect(view.container.querySelector('[role="alert"]')).toBeNull();

    // Dismiss code suggestion, then lose and regain eligibility (template change) -> dismissedCode resets cleanly.
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'suggested', template: 'customer', reasons: ['deal'] }),
      vyEnabled: true,
    });
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await act(async () => {
      clickNode(view.container.querySelector('[data-dismiss="template-suggest-code"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="template-suggest"]')).toBeNull();

    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="customer" onJump={() => undefined} />,
    );
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    expect(view.container.querySelector('[data-testid="template-suggest-code"]')).not.toBeNull();
  });

  it('cancels a scheduled take focus rAF on unmount before it can steal focus', async () => {
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'suggested', template: 'customer', reasons: ['deal'] }),
    });

    const view = mount(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );

    const picker = document.createElement('select') as unknown as FakeDomNode;
    picker.setAttribute('data-minutes-template-select', '');
    view.body.appendChild(picker);

    let nextRafId = 100;
    const queuedRafs = new Map<number, (t: number) => void>();
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++nextRafId;
      queuedRafs.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      queuedRafs.delete(id);
    });

    await view.render();

    client.setTemplateCall.mockResolvedValueOnce({ ok: true });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-take"]'));
      await flushMicrotasks();
    });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    const firstHandle = rafSpy.mock.results[0]?.value as number;
    expect(queuedRafs.has(firstHandle)).toBe(true);

    await view.unmount();
    expect(cafSpy).toHaveBeenCalledWith(firstHandle);
    expect(queuedRafs.size).toBe(0);
    expect(document.activeElement).not.toBe(picker);
  });

  it('moves focus to the template select after take succeeds even if template flips before rAF, and cancels prior rAF before re-scheduling', async () => {
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'suggested', template: 'customer', reasons: ['deal'] }),
    });
    seedMeeting(MEETING_2, {
      code: suggestion({ meetingId: MEETING_2, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });

    const view = mount(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    const picker = document.createElement('select') as unknown as FakeDomNode;
    picker.setAttribute('data-minutes-template-select', '');
    view.body.appendChild(picker);

    let nextRafId = 200;
    const queuedRafs = new Map<number, (t: number) => void>();
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++nextRafId;
      queuedRafs.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      queuedRafs.delete(id);
    });

    await view.render();
    client.setTemplateCall.mockResolvedValueOnce({ ok: true });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-take"]'));
      await flushMicrotasks();
    });
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="customer" onJump={() => undefined} />,
    );
    const takeHandle = rafSpy.mock.results[0]?.value as number;
    const takeCb = queuedRafs.get(takeHandle);
    expect(takeCb).toBeDefined();
    await act(async () => {
      takeCb?.(16);
      await flushMicrotasks();
    });
    expect(document.activeElement).toBe(picker);

    // Re-scheduling focus cancels the previous pending rAF handle before queuing the next one.
    await view.render(
      <MeetingTemplateSuggest meetingId={MEETING_2} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    client.vyCall
      .mockResolvedValueOnce(vyAnswer({ template: 'supplier', reason: 'Lần 1.', seconds: 10 }))
      .mockResolvedValueOnce(vyAnswer({ template: 'customer', reason: 'Lần 2.', seconds: 20 }));

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy-dismiss"]'));
      await flushMicrotasks();
    });
    const dismissHandle1 = rafSpy.mock.results[rafSpy.mock.results.length - 1]?.value as number;
    expect(queuedRafs.has(dismissHandle1)).toBe(true);

    // Trigger a second ask + dismiss before dismissHandle1 runs -> cancels dismissHandle1.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="template-suggest-vy-dismiss"]'));
      await flushMicrotasks();
    });
    expect(cafSpy).toHaveBeenCalledWith(dismissHandle1);
    const dismissHandle2 = rafSpy.mock.results[rafSpy.mock.results.length - 1]?.value as number;
    await view.unmount();
    expect(cafSpy).toHaveBeenCalledWith(dismissHandle2);
  });

  it('keeps unique ARIA IDs across two mounted cards, respects IME Escape, enforces 44px targets, and guards jump seconds', async () => {
    seedMeeting(MEETING, {
      code: suggestion({ meetingId: MEETING, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });
    seedMeeting(MEETING_2, {
      code: suggestion({ meetingId: MEETING_2, state: 'unknown', template: null, reasons: [] }),
      vyEnabled: true,
    });

    const onJump = vi.fn<(seconds: number) => void>();
    const onDismissCode = vi.fn<() => void>();
    const view = mount(
      <div>
        <MeetingTemplateSuggest meetingId={MEETING} isRecorder hasTranscript template="general" onJump={onJump} />
        <MeetingTemplateSuggest meetingId={MEETING_2} isRecorder hasTranscript template="general" onJump={onJump} />
        <CodeSuggestion template="customer" reasons={['deal']} taking={false} onTake={() => undefined} onDismiss={onDismissCode} />
        <VyResult answer={vyAnswer({ seconds: Number.NaN })} taking={false} onTake={() => undefined} onJump={onJump} />
        <VyResult answer={vyAnswer({ seconds: 65.9 })} taking={false} onTake={() => undefined} onJump={onJump} />
      </div>,
    );
    await view.render();

    // Two Ask Vy buttons link via distinct aria-controls IDs to distinct polite live regions.
    const askButtons = view.container.querySelectorAll('[data-testid="template-suggest-vy"]');
    expect(askButtons).toHaveLength(2);
    const controls1 = askButtons[0]?.getAttribute('aria-controls');
    const controls2 = askButtons[1]?.getAttribute('aria-controls');
    expect(controls1).toBeTruthy();
    expect(controls2).toBeTruthy();
    expect(controls1).not.toBe(controls2);
    expect(view.container.querySelector(`[id="${controls1}"]`)?.getAttribute('role')).toBe('status');
    expect(view.container.querySelector(`[id="${controls2}"]`)?.getAttribute('role')).toBe('status');
    for (const btn of askButtons) {
      expect(btn.className).toContain('max-md:min-h-11');
    }

    // Escape during IME composition does not dismiss CodeSuggestion; normal Escape does.
    const codeCard = view.container.querySelector('[data-testid="template-suggest-code"]')!;
    await act(async () => {
      dispatchKeyDown(codeCard, { key: 'Escape', isComposing: true });
      await flushMicrotasks();
    });
    expect(onDismissCode).not.toHaveBeenCalled();

    await act(async () => {
      dispatchKeyDown(codeCard, { key: 'Escape', isComposing: false });
      await flushMicrotasks();
    });
    expect(onDismissCode).toHaveBeenCalledTimes(1);

    // Only the valid VyResult renders a jump button, and clicking calls onJump with the floored integer (65).
    const jumpButtons = view.container.querySelectorAll('[data-testid="template-suggest-jump"]');
    expect(jumpButtons).toHaveLength(1);
    expect(jumpButtons[0]?.textContent).toBe('1:05');
    expect(jumpButtons[0]?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(jumpButtons[0]);
      await flushMicrotasks();
    });
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith(65);
  });
});
