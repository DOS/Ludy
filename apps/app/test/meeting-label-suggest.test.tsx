// SPDX-License-Identifier: AGPL-3.0-only
// "Gợi ý nhãn" on a meeting's page (#5010, #10514):
//   - Server-rendered checks: visibility gates (recorder, AI status, label capacity), plain-text chips (no markup/links), 44px touch targets, empty-chips suppression, failure codes, and VI/EN parity.
//   - Mounted DOM hardening (#10514): synchronous single-flight locks and mutual exclusion across suggest/add/bulkAdd under StrictMode, epoch fencing on add/bulkAdd/dismiss, mid-loop unmount and meeting-switch abort,
//     scoped refreshLabels(meetingId) and suggestStatus invalidation, isRecorder/AI-off teardown reset, background focus-steal prevention, accurate sr-only shown.length counts, unique useId() ARIA controls/expanded, and role="alert" errors.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LabelSuggestAnswer } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const api = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  calls: [] as Array<{ path: string[]; input: unknown }>,
  suggestCall: vi.fn<(input: { meetingId: string }) => Promise<LabelSuggestAnswer>>(),
  addCall: vi.fn<(input: { meetingId: string; label: string }) => Promise<unknown>>(),
  useCustomHandlers: false,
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
          return async (input: unknown) => {
            api.calls.push({ path, input });
            if (api.useCustomHandlers) {
              if (route === 'meetings.label.suggest') return api.suggestCall(input as { meetingId: string });
              if (route === 'meetings.label.add') return api.addCall(input as { meetingId: string; label: string });
              throw new Error(`unexpected rpc call: ${route}`);
            }
            return undefined;
          };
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

const { MeetingLabelSuggest, LabelSuggestResult, addSuggestedLabel, labelChips } = await import('../src/components/meeting-label-suggest.tsx');

const MEETING_1 = '11111111-1111-4111-8111-111111111111';
const MEETING_2 = '22222222-2222-4222-8222-222222222222';

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={api.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const gate = (enabled: boolean | null, labels: string[] | null, props: { isRecorder: boolean }, locale: 'en' | 'vi' = 'vi') => {
  api.client.clear();
  if (enabled !== null) {
    api.client.setQueryData(['meetings', 'label', 'suggestStatus', { meetingId: 'm1' }], {
      meetingId: 'm1',
      enabled,
      reason: enabled ? null : 'off',
    });
  }
  if (labels !== null) {
    api.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], {
      meetingId: 'm1',
      labels: labels.map((label, i) => ({ id: `l${i}`, label })),
    });
  }
  return wrap(<MeetingLabelSuggest meetingId="m1" {...props} />, locale);
};
const answer = (over: Partial<LabelSuggestAnswer>): LabelSuggestAnswer => ({ state: 'suggested', errorCode: null, labels: [], dropped: 0, ...over });
const result = (
  a: LabelSuggestAnswer,
  shown: readonly string[] = a.labels,
  locale: 'en' | 'vi' = 'vi',
  picking: string | null = null,
  applied = false,
) =>
  wrap(
    <LabelSuggestResult
      answer={a}
      shown={shown}
      picking={picking}
      applied={applied}
      onPick={() => undefined}
      onDismiss={() => undefined}
    />,
    locale,
  );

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

describe('who sees the button', () => {
  it('shows "Gợi ý nhãn" to the recorder when AI is on and the meeting has room, and "Suggest labels" in English', () => {
    const props = { isRecorder: true };
    expect(gate(true, ['Họp tuần'], props)).toContain('Gợi ý nhãn');
    expect(gate(true, ['Họp tuần'], props, 'en')).toContain('Suggest labels');
    expect(gate(true, [], props)).toContain('data-testid="label-suggest-run"');
    // Four labels: there is room for one.
    expect(gate(true, ['a', 'b', 'c', 'd'], props)).toContain('data-testid="label-suggest-run"');
  });
  it('shows nothing when AI is off, to a reader, with five labels, or before the status or the labels are known', () => {
    expect(gate(false, ['Họp tuần'], { isRecorder: true })).toBe('');
    expect(gate(true, ['Họp tuần'], { isRecorder: false })).toBe('');
    expect(gate(true, ['a', 'b', 'c', 'd', 'e'], { isRecorder: true })).toBe('');
    expect(gate(null, [], { isRecorder: true })).toBe('');
    expect(gate(true, null, { isRecorder: true })).toBe('');
  });
});

describe('the answer', () => {
  it('shows each suggestion as a chip of plain text with its own button, and a way to take none', () => {
    const html = result(answer({ labels: ['Khách Hoa Sen', 'Dự án website'], dropped: 1 }));
    expect([...html.matchAll(/data-testid="label-suggest-pick"/g)]).toHaveLength(2);
    expect(html).toContain('Khách Hoa Sen');
    expect(html).toContain('Dự án website');
    expect(html).toContain('data-testid="label-suggest-dismiss"');
    expect(html).toContain('Đã bỏ 1 gợi ý');
  });

  it('keeps markup in a suggestion as text: no element is made of it and nothing is a link', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const html = result(answer({ labels: [hostile, '<a href="https://evil.example">x</a>', '<b>đậm</b>'] }));
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<a[\s>]/i);
    expect(html).not.toContain('<b>');
    expect(html).not.toMatch(/\shref="/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;b&gt;đậm&lt;/b&gt;');
    // The accessible name carries the text too, escaped.
    expect(html).toContain('aria-label="Gắn nhãn &lt;img src=x onerror=alert(1)&gt;"');
  });

  it('makes each chip a real button of at least 44 px with a name that says what it does, in both languages', () => {
    const html = result(answer({ labels: ['Khách Hoa Sen'] }));
    const button = /<button[^>]*data-testid="label-suggest-pick"[^>]*>/.exec(html)?.[0] ?? '';
    expect(button).toContain('type="button"');
    expect(button).toMatch(/class="[^"]*\bmin-h-11\b[^"]*"/);
    expect(button).toMatch(/class="[^"]*\bmin-w-11\b[^"]*"/);
    expect(button).toContain('aria-label="Gắn nhãn Khách Hoa Sen"');
    expect(result(answer({ labels: ['Khách Hoa Sen'] }), ['Khách Hoa Sen'], 'en')).toContain('aria-label="Add the label Khách Hoa Sen"');
    const dismiss = /<button[^>]*data-testid="label-suggest-dismiss"[^>]*>/.exec(html)?.[0] ?? '';
    expect(dismiss).toMatch(/class="[^"]*\bmin-h-11\b[^"]*"/);
  });

  it('shows only the suggestions not taken yet, and locks the chips while one is being added', () => {
    const a = answer({ labels: ['Một', 'Hai', 'Ba'] });
    const html = result(a, ['Hai', 'Ba'], 'vi', 'Hai');
    expect([...html.matchAll(/data-testid="label-suggest-pick"/g)]).toHaveLength(2);
    expect(html).not.toContain('>Một<');
    expect([...html.matchAll(/disabled/g)].length).toBeGreaterThanOrEqual(3);
  });

  it('does not render an empty chips card when state is suggested but shown is empty', () => {
    const notApplied = result(answer({ labels: ['Một'] }), [], 'vi', null, false);
    expect(notApplied).not.toContain('data-testid="label-suggest-chips"');
    expect(notApplied).toContain('data-testid="label-suggest-none"');

    const alreadyApplied = result(answer({ labels: ['Một'] }), [], 'vi', null, true);
    expect(alreadyApplied).toBe('');
  });

  it('says "no suggestion" for an empty answer, in both languages', () => {
    expect(result(answer({ state: 'none' }))).toContain('chưa có gợi ý');
    expect(result(answer({ state: 'none' }), [], 'en')).toContain('No suggestion this time');
  });

  it('words a failure by its fixed code, and any other code in general words', () => {
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }))).toContain('Ngân sách AI');
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }), [], 'en')).toContain('The AI budget for this period is used up.');
    expect(result(answer({ state: 'failed', errorCode: 'LABEL_SUGGEST_BUSY' }), [], 'en')).toContain('A suggestion is already running');
    expect(result(answer({ state: 'failed', errorCode: 'SOMETHING_ELSE' }), [], 'en')).toContain('Try again in a few minutes');
  });

  it('has the same words in both languages', () => {
    const keys = (value: unknown, prefix = ''): string[] =>
      Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (typeof v === 'string' ? [`${prefix}${k}`] : keys(v, `${prefix}${k}.`)));
    expect(keys(en.meetings.labelSuggest).sort()).toEqual(keys(viMessages.meetings.labelSuggest).sort());
    expect(viMessages.meetings.labelSuggest.found).toBe('Có {count, plural, other {# gợi ý nhãn}}');
  });
});

describe('a click on a chip', () => {
  const buttonOf = (chip: ReactElement) => (chip.props as { children: ReactElement }).children;

  it('calls the pick with that label and nothing else', () => {
    const picked: string[] = [];
    const chips = labelChips(['Khách Hoa Sen', 'Dự án website'], null, (label) => picked.push(label), (label) => `Gắn nhãn ${label}`);
    expect(chips).toHaveLength(2);
    const second = buttonOf(chips[1] as ReactElement).props as { onClick: () => void; 'aria-label': string; children: string; type: string };
    second.onClick();
    expect(picked).toEqual(['Dự án website']);
    expect(second['aria-label']).toBe('Gắn nhãn Dự án website');
    expect(second.type).toBe('button');
  });

  it('adds the label with the existing label add command, then invalidates only the scoped meeting labels and meetings list', async () => {
    api.useCustomHandlers = false;
    api.calls.length = 0;
    const invalidate = vi.spyOn(api.client, 'invalidateQueries');
    await addSuggestedLabel('m1', 'Khách Hoa Sen');
    expect(api.calls).toEqual([{ path: ['meetings', 'label', 'add'], input: { meetingId: 'm1', label: 'Khách Hoa Sen' } }]);
    const keys = invalidate.mock.calls.map(([filters]) => (filters as { queryKey: unknown[] }).queryKey);
    expect(keys).toEqual([
      ['meetings', 'label', 'list', { meetingId: 'm1' }],
      ['meetings', 'list'],
    ]);
    invalidate.mockRestore();
  });
});

describe('MeetingLabelSuggest mounted DOM hardening (#10514)', () => {
  const domHarness = createScopedDomHarness(() => {
    api.client.clear();
    api.calls.length = 0;
    api.suggestCall.mockReset();
    api.addCall.mockReset();
    api.useCustomHandlers = false;
  });

  beforeEach(() => {
    vi.useRealTimers();
    api.useCustomHandlers = true;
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

  function seedMeeting(meetingId: string, opts: { enabled?: boolean; labels?: string[] }): void {
    if (opts.enabled !== undefined) {
      api.client.setQueryData(['meetings', 'label', 'suggestStatus', { meetingId }], {
        meetingId,
        enabled: opts.enabled,
        reason: opts.enabled ? null : 'off',
      });
    }
    if (opts.labels !== undefined) {
      api.client.setQueryData(['meetings', 'label', 'list', { meetingId }], {
        meetingId,
        labels: opts.labels.map((label, i) => ({ id: `${meetingId}-l${i}`, label })),
      });
    }
  }

  it('prevents synchronous double-clicks across suggest, single add, and bulkAdd and enforces mutual exclusion under StrictMode', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: [] });
    const suggest1 = createDeferred<LabelSuggestAnswer>();
    const suggest2 = createDeferred<LabelSuggestAnswer>();
    const add1 = createDeferred<unknown>();
    const add2 = createDeferred<unknown>();
    const bulk1 = createDeferred<unknown>();
    const bulk2 = createDeferred<unknown>();
    api.suggestCall.mockReturnValueOnce(suggest1.promise).mockReturnValueOnce(suggest2.promise);
    api.addCall
      .mockReturnValueOnce(add1.promise)
      .mockReturnValueOnce(add2.promise)
      .mockReturnValueOnce(bulk1.promise)
      .mockReturnValueOnce(bulk2.promise);

    const view = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />, 'vi', true);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="label-suggest-run"]')!;

    // Same-tick double-click on Vy suggest fires at most 1 metered RPC.
    await act(async () => {
      clickNode(runBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.suggestCall).toHaveBeenCalledTimes(1);
    expect(api.suggestCall).toHaveBeenCalledWith({ meetingId: MEETING_1 });
    expect(runBtn().disabled).toBe(true);

    // Resolve first suggest -> 3 chips appear.
    await act(async () => {
      suggest1.resolve(answer({ labels: ['Khách hàng', 'Báo giá', 'Nội bộ'] }));
      await flushMicrotasks();
    });
    expect(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')).toHaveLength(3);

    // Same-tick double-click on a chip + Add all + Suggest -> only the first single add fires.
    const chips = () => view.container.querySelectorAll('[data-testid="label-suggest-pick"]');
    const addAllBtn = () => view.container.querySelector('[data-testid="label-suggest-add-all"]');
    await act(async () => {
      clickNode(chips()[0]);
      clickNode(chips()[0]);
      clickNode(addAllBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);
    expect(api.addCall).toHaveBeenLastCalledWith({ meetingId: MEETING_1, label: 'Khách hàng' });
    expect(api.suggestCall).toHaveBeenCalledTimes(1);

    // Reject single add -> lock releases cleanly in onSettled and alert renders.
    await act(async () => {
      add1.reject(new Error('Lỗi gắn nhãn'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Lỗi gắn nhãn');

    // Same-tick Suggest + Pick -> Suggest acquires lock first and blocks Pick, clearing prior addError.
    await act(async () => {
      clickNode(runBtn());
      clickNode(chips()[0]);
      await flushMicrotasks();
    });
    expect(api.suggestCall).toHaveBeenCalledTimes(2);
    expect(api.addCall).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();

    // Resolve second suggest, then same-tick double-click Add all + single chip -> only 1 bulk run executes.
    await act(async () => {
      suggest2.resolve(answer({ labels: ['Dự án', 'Họp tuần'] }));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(addAllBtn());
      clickNode(addAllBtn());
      clickNode(chips()[0]);
      await flushMicrotasks();
    });
    // First label in bulkAdd is in flight; second click did not start a duplicate batch.
    expect(api.addCall).toHaveBeenCalledTimes(2);
    expect(api.addCall).toHaveBeenLastCalledWith({ meetingId: MEETING_1, label: 'Dự án' });

    await act(async () => {
      add2.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(3);
    expect(api.addCall).toHaveBeenLastCalledWith({ meetingId: MEETING_1, label: 'Họp tuần' });

    await act(async () => {
      bulk1.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest-bulk-status"]')?.textContent).toContain('2');
    expect(view.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();
    // Unused deferred kept resolved cleanly.
    bulk2.resolve({ ok: true });
  });

  it('stops bulkAdd mid-loop on unmount and still invalidates scoped meeting labels for written items', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: [] });
    seedMeeting(MEETING_2, { enabled: true, labels: [] });

    const bulkUnmountedFirst = createDeferred<unknown>();
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['L1', 'L2', 'L3'] }));
    api.addCall.mockReturnValueOnce(bulkUnmountedFirst.promise);

    const view1 = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    await view1.render();
    await act(async () => {
      clickNode(view1.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    const invalidateSpy = vi.spyOn(api.client, 'invalidateQueries');
    await act(async () => {
      clickNode(view1.container.querySelector('[data-testid="label-suggest-add-all"]'));
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);

    await view1.unmount();
    await act(async () => {
      bulkUnmountedFirst.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'label', 'list', { meetingId: MEETING_1 }] });
    expect(api.client.getQueryState(['meetings', 'label', 'list', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    invalidateSpy.mockRestore();
  });

  it('stops bulkAdd mid-loop on meeting switch, fences dismissed runs, and returns focus to run button on dismiss', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: [] });
    seedMeeting(MEETING_2, { enabled: true, labels: [] });

    const bulkSwitchFirst = createDeferred<unknown>();
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['A1', 'A2', 'A3'] }));
    api.addCall.mockReturnValueOnce(bulkSwitchFirst.promise);

    const view2 = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    await view2.render();
    await act(async () => {
      clickNode(view2.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view2.container.querySelector('[data-testid="label-suggest-add-all"]'));
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);

    await view2.render(<MeetingLabelSuggest meetingId={MEETING_2} isRecorder />);
    await act(async () => {
      bulkSwitchFirst.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);
    expect(view2.container.querySelector('[data-testid="label-suggest-bulk-status"]')).toBeNull();
    expect(view2.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();

    // Dismiss clears addError/singleAdded/bulkStatus, bumps epoch against late suggest, respects IME Escape, and returns focus to run button.
    const lateSuggest = createDeferred<LabelSuggestAnswer>();
    api.suggestCall
      .mockResolvedValueOnce(answer({ labels: ['Nhãn 1', 'Nhãn 2'] }))
      .mockReturnValueOnce(lateSuggest.promise);
    api.addCall
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('Lỗi gắn nhãn 2'));

    await act(async () => {
      clickNode(view2.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    // Pick first label -> singleAdded = true, then fail second -> addError shown.
    await act(async () => {
      clickNode(view2.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    expect(view2.container.querySelector('[data-testid="label-suggest-added"]')).not.toBeNull();
    await act(async () => {
      clickNode(view2.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    expect(view2.container.querySelector('[role="alert"]')?.textContent).toContain('Lỗi gắn nhãn 2');

    // Escape during IME composition does NOT dismiss.
    const chipsCard = view2.container.querySelector('[data-testid="label-suggest-chips"]')!;
    await act(async () => {
      dispatchKeyDown(chipsCard, { key: 'Escape', isComposing: true });
      await flushMicrotasks();
    });
    expect(view2.container.querySelector('[data-testid="label-suggest-chips"]')).not.toBeNull();

    // Same-tick Suggest + Dismiss -> Dismiss bumps epoch, clears errors & status, focuses run button, and fences lateSuggest.
    await act(async () => {
      clickNode(view2.container.querySelector('[data-testid="label-suggest-run"]'));
      clickNode(view2.container.querySelector('[data-testid="label-suggest-dismiss"]'));
      await flushMicrotasks();
    });
    expect(view2.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();
    expect(view2.container.querySelector('[data-testid="label-suggest-added"]')).toBeNull();
    expect(view2.container.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(view2.container.querySelector('[data-testid="label-suggest-run"]'));

    // While lateSuggest is still in flight, clicking run does not fire a duplicate metered Vy request.
    const callsBeforeRetry = api.suggestCall.mock.calls.length;
    await act(async () => {
      clickNode(view2.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    expect(api.suggestCall).toHaveBeenCalledTimes(callsBeforeRetry);

    await act(async () => {
      lateSuggest.resolve(answer({ labels: ['Nhãn trễ không được hiện'] }));
      await flushMicrotasks();
    });
    expect(view2.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();
  });

  it('stops bulkAdd mid-loop when isRecorder or AI status flips false', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: [] });
    const bulkFirst = createDeferred<unknown>();
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['R1', 'R2', 'R3'] }));
    api.addCall.mockReturnValueOnce(bulkFirst.promise);

    const view = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    await view.render();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-add-all"]'));
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);

    // Revoke recorder access mid-loop and resolve first call -> R2 and R3 must never be sent.
    await view.render(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder={false} />);
    await act(async () => {
      bulkFirst.resolve({ ok: true });
      await flushMicrotasks();
    });
    expect(api.addCall).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[data-testid="label-suggest"]')).toBeNull();
  });

  it('moves focus to done status when bulkAdd fills the meeting to capacity, without stealing focus on background 5/5 refetch', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: ['L1', 'L2', 'L3'] });
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['L4', 'L5'] }));
    const serverLabels = ['L1', 'L2', 'L3'];
    api.addCall.mockImplementation(async ({ label }) => {
      serverLabels.push(label);
      seedMeeting(MEETING_1, { labels: [...serverLabels] });
      return { ok: true };
    });

    const view = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    await view.render();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-add-all"]'));
      await flushMicrotasks();
    });
    const doneStatus = view.container.querySelector('[data-testid="label-suggest-added"]');
    expect(doneStatus).not.toBeNull();
    expect(doneStatus?.textContent).toContain('2');
    expect(document.activeElement).toBe(doneStatus);

    // Background 5/5 refetch on another meeting after picking 1 label must NOT steal focus from an external input.
    seedMeeting(MEETING_2, { enabled: true, labels: ['B1', 'B2', 'B3'] });
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['B4', 'B5'] }));
    api.addCall.mockImplementationOnce(async () => {
      seedMeeting(MEETING_2, { labels: ['B1', 'B2', 'B3', 'B4'] });
      return { ok: true };
    });

    const externalInput = document.createElement('input') as unknown as FakeDomNode;
    view.body.appendChild(externalInput);
    await view.render(<MeetingLabelSuggest meetingId={MEETING_2} isRecorder />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);

    // Background refetch fills MEETING_2 to 5/5 while user is typing in externalInput -> focus stays on externalInput.
    await act(async () => {
      seedMeeting(MEETING_2, { labels: ['B1', 'B2', 'B3', 'B4', 'B5'] });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest-added"]')).not.toBeNull();
    expect(document.activeElement).toBe(externalInput);

    // Picking label #4 then label #5 sequentially (where refreshLabels updates to 5/5 before onSuccess) still moves focus to doneRef once settled.
    const MEETING_3 = '33333333-3333-4333-8333-333333333333';
    seedMeeting(MEETING_3, { enabled: true, labels: ['C1', 'C2', 'C3'] });
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['C4', 'C5'] }));
    api.addCall
      .mockImplementationOnce(async () => {
        seedMeeting(MEETING_3, { labels: ['C1', 'C2', 'C3', 'C4'] });
        return { ok: true };
      })
      .mockImplementationOnce(async () => {
        seedMeeting(MEETING_3, { labels: ['C1', 'C2', 'C3', 'C4', 'C5'] });
        return { ok: true };
      });
    await view.render(<MeetingLabelSuggest meetingId={MEETING_3} isRecorder />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    const sequentialDone = view.container.querySelector('[data-testid="label-suggest-added"]');
    expect(sequentialDone).not.toBeNull();
    expect(document.activeElement).toBe(sequentialDone);
  });

  it('invalidates scoped suggestStatus on Vy completion/refusal/error and scoped label list on writes', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: [] });
    seedMeeting(MEETING_2, { enabled: true, labels: [] });

    const view = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    await view.render();

    const invalidateSpy = vi.spyOn(api.client, 'invalidateQueries');
    const runBtn = () => view.container.querySelector('[data-testid="label-suggest-run"]')!;

    // 1. AI_BUDGET_EXHAUSTED invalidates ONLY MEETING_1 suggestStatus and renders inside role="alert" outside role="status".
    api.suggestCall.mockResolvedValueOnce(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', labels: [] }));
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'label', 'suggestStatus', { meetingId: MEETING_1 }],
    });
    expect(api.client.getQueryState(['meetings', 'label', 'suggestStatus', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    const statusRegion = view.container.querySelector('[role="status"]')!;
    expect(statusRegion.querySelector('[role="alert"]')).toBeNull();
    const failedNode = view.container.querySelector('[data-testid="label-suggest-failed"]');
    expect(failedNode?.querySelector('[role="alert"]')?.textContent).toContain('Ngân sách AI');

    // 2. AI_STOPPED invalidates ONLY MEETING_1 suggestStatus.
    invalidateSpy.mockClear();
    api.suggestCall.mockResolvedValueOnce(answer({ state: 'failed', errorCode: 'AI_STOPPED', labels: [] }));
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'label', 'suggestStatus', { meetingId: MEETING_1 }],
    });

    // 3. Thrown error invalidates ONLY MEETING_1 suggestStatus and renders inside role="alert".
    invalidateSpy.mockClear();
    api.suggestCall.mockRejectedValueOnce(new Error('Vy không khả dụng'));
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'label', 'suggestStatus', { meetingId: MEETING_1 }],
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Vy không khả dụng');

    // 4. BulkAdd invalidates ONLY MEETING_1 labels + meetings list (not MEETING_2).
    invalidateSpy.mockClear();
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['Nhãn A', 'Nhãn B'] }));
    api.addCall.mockResolvedValue({ ok: true });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-add-all"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'label', 'list', { meetingId: MEETING_1 }],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'list'] });
    expect(api.client.getQueryState(['meetings', 'label', 'list', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
  });

  it('wipes all ephemeral state and fences in-flight mutations when isRecorder or status.data.enabled flips false', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: [] });
    const pendingSuggest = createDeferred<LabelSuggestAnswer>();
    const pendingAdd = createDeferred<unknown>();

    api.suggestCall
      .mockResolvedValueOnce(answer({ labels: ['Nhãn 1', 'Nhãn 2'] }))
      .mockReturnValueOnce(pendingSuggest.promise)
      .mockResolvedValueOnce(answer({ labels: ['Nhãn mới'] }));
    api.addCall
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('Lỗi tạm'))
      .mockReturnValueOnce(pendingAdd.promise);

    const view = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    await view.render();

    // Populate settledAnswer, taken, singleAdded, addError.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')[0]);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest-added"]')).not.toBeNull();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Lỗi tạm');

    // Flip isRecorder true -> false -> true: all ephemeral state wiped.
    await view.render(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder={false} />);
    expect(view.container.querySelector('[data-testid="label-suggest"]')).toBeNull();

    await view.render(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    expect(view.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="label-suggest-added"]')).toBeNull();
    expect(view.container.querySelector('[role="alert"]')).toBeNull();

    // Start a suggest run, then flip status.data.enabled true -> false -> true: old suggest is fenced.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      seedMeeting(MEETING_1, { enabled: false });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest"]')).toBeNull();

    await act(async () => {
      seedMeeting(MEETING_1, { enabled: true });
      await flushMicrotasks();
    });
    await act(async () => {
      pendingSuggest.resolve(answer({ labels: ['Phản hồi trễ'] }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();

    // Start an add write, then flip status.data.enabled true -> false -> true: late add rejection is fenced.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-pick"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      seedMeeting(MEETING_1, { enabled: false });
      await flushMicrotasks();
    });
    await act(async () => {
      seedMeeting(MEETING_1, { enabled: true });
      await flushMicrotasks();
    });
    await act(async () => {
      pendingAdd.reject(new Error('Lỗi trễ không được hiện'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  });

  it('never steals focus on background label refetches, announces shown.length, suppresses empty chips, and wires unique ARIA/44px attributes', async () => {
    seedMeeting(MEETING_1, { enabled: true, labels: ['Đã có'] });
    seedMeeting(MEETING_2, { enabled: true, labels: [] });

    // 1. Background refetch shrinking shown does NOT steal focus from an external input.
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['Đã có', 'Mới 1', 'Mới 2'] }));
    const view = mount(<MeetingLabelSuggest meetingId={MEETING_1} isRecorder />);
    const externalInput = document.createElement('input') as unknown as FakeDomNode;
    externalInput.setAttribute('id', 'meeting-notes-input');
    view.body.appendChild(externalInput);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="label-suggest-run"]')!;
    const controlsId = runBtn().getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    expect(view.container.querySelector(`[id="${controlsId}"]`)).not.toBeNull();
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect(runBtn().className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(runBtn().getAttribute('aria-expanded')).toBe('true');
    // sr-only announces shown.length (2), NOT answer.labels.length (3).
    const srOnly = view.container.querySelector('.sr-only');
    expect(srOnly?.textContent).toBe('Có 2 gợi ý nhãn');

    // User focuses an external input outside MeetingLabelSuggest.
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);

    // Background query update adds 'Mới 1' -> shown shrinks 2 -> 1; focus MUST stay on externalInput.
    await act(async () => {
      seedMeeting(MEETING_1, { labels: ['Đã có', 'Mới 1'] });
      await flushMicrotasks();
    });
    expect(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')).toHaveLength(1);
    expect(document.activeElement).toBe(externalInput);

    // Background query update adds 'Mới 2' -> shown shrinks 1 -> 0; empty chips card disappears cleanly and focus stays on externalInput.
    await act(async () => {
      seedMeeting(MEETING_1, { labels: ['Đã có', 'Mới 1', 'Mới 2'] });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="label-suggest-none"]')).not.toBeNull();
    expect(view.container.querySelector('.sr-only')).toBeNull();
    expect(document.activeElement).toBe(externalInput);

    // 2. When user explicitly picks the single remaining chip, applied state shows without an empty chips card, aria-expanded returns to false, and focus moves to run button.
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['Nhãn cuối'] }));
    api.addCall.mockResolvedValueOnce({ ok: true });
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(view.container.querySelectorAll('[data-testid="label-suggest-pick"]')).toHaveLength(1);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-pick"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="label-suggest-none"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="label-suggest-added"]')).not.toBeNull();
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(runBtn());

    // 3. BulkAdd all-failed reports via role="alert" outside role="status".
    api.suggestCall.mockResolvedValueOnce(answer({ labels: ['Lỗi 1', 'Lỗi 2'] }));
    api.addCall.mockRejectedValueOnce(new Error('fail 1')).mockRejectedValueOnce(new Error('fail 2'));
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="label-suggest-add-all"]'));
      await flushMicrotasks();
    });
    const statusRegion = view.container.querySelector('[role="status"]')!;
    expect(statusRegion.querySelector('[role="alert"]')).toBeNull();
    const alertNode = view.container.querySelector('[role="alert"]');
    expect(alertNode?.querySelector('[data-testid="label-suggest-bulk-status"]')?.textContent).toBe(
      viMessages.meetings.labelSuggest.workbench.bulkFailed,
    );

    // 4. Two mounted instances have distinct useId() aria-controls IDs.
    await view.render(
      <>
        <MeetingLabelSuggest meetingId={MEETING_1} isRecorder />
        <MeetingLabelSuggest meetingId={MEETING_2} isRecorder />
      </>,
    );
    const runButtons = view.container.querySelectorAll('[data-testid="label-suggest-run"]');
    expect(runButtons).toHaveLength(2);
    const id1 = runButtons[0]!.getAttribute('aria-controls');
    const id2 = runButtons[1]!.getAttribute('aria-controls');
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);
    expect(view.container.querySelector(`[id="${id1}"]`)).not.toBeNull();
    expect(view.container.querySelector(`[id="${id2}"]`)).not.toBeNull();
  });
});
