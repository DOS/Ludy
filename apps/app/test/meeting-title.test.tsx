// SPDX-License-Identifier: AGPL-3.0-only
// "Gợi ý tên" on a meeting's page (#3947, #10553): SSR visibility and plain-text candidate rendering, plus StrictMode mounted DOM
// tests for double-click re-entrancy locks, scoped cache invalidation, eligibility flip & teardown epoch fencing, unique useId()
// DOM IDs (WCAG 4.1.1), duplicate/empty candidates, empty-string copy guard, copy reset, and preserved metered failure alerts.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SummaryStatus, TitleAnswer } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  titleStatus: vi.fn<(input: { meetingId: string }) => Promise<SummaryStatus>>(),
  titleSuggest: vi.fn<(input: { meetingId: string }) => Promise<TitleAnswer>>(),
  rename: vi.fn<(input: { meetingId: string; title: string }) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            const route = path.join('.');
            return {
              queryKey: key,
              queryFn: () => {
                if (route === 'meetings.title.status') {
                  return rpcState.titleStatus(opts?.input as { meetingId: string });
                }
                const cached = rpcState.client.getQueryData(key);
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
          if (route === 'meetings.title.suggest') return rpcState.titleSuggest;
          if (route === 'meetings.rename') return rpcState.rename;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTitleSuggest, TitleResult, titleRunCodeOf } = await import('../src/components/meeting-title.tsx');

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={rpcState.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

const gate = (enabled: boolean | null, props: { isRecorder: boolean; hasTranscript: boolean }, locale: 'en' | 'vi' = 'vi') => {
  rpcState.client.clear();
  if (enabled !== null) {
    rpcState.client.setQueryData(['meetings', 'title', 'status', { meetingId: 'm1' }], {
      meetingId: 'm1',
      enabled,
      reason: enabled ? null : 'off',
    });
  }
  return wrap(<MeetingTitleSuggest meetingId="m1" {...props} />, locale);
};

const answer = (over: Partial<TitleAnswer>): TitleAnswer => ({ state: 'suggested', errorCode: null, titles: [], dropped: 0, ...over });
const result = (
  a: TitleAnswer,
  locale: 'en' | 'vi' = 'vi',
  picking: number | null = null,
  copiedIndex: number | null = null,
  onCopy?: (title: string, index: number) => void,
) =>
  wrap(
    <TitleResult
      answer={a}
      picking={picking}
      copiedIndex={copiedIndex}
      onPick={() => undefined}
      onDismiss={() => undefined}
      onCopy={onCopy}
    />,
    locale,
  );

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean; keyCode?: number } = {},
): void {
  if (!node) throw new Error('Expected node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: extra.keyCode ?? (key === 'Escape' ? 27 : 0),
    bubbles: true,
    cancelable: true,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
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
  it('shows "Gợi ý tên" to the recorder of a meeting with a transcript when AI is on, and "Suggest a title" in English', () => {
    const props = { isRecorder: true, hasTranscript: true };
    expect(gate(true, props)).toContain('Gợi ý tên');
    expect(gate(true, props, 'en')).toContain('Suggest a title');
    expect(gate(true, props)).toContain('data-testid="title-suggest-run"');
  });
  it('shows nothing when AI is off, to a reader, with no transcript, or before the status is known', () => {
    expect(gate(false, { isRecorder: true, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: false, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: true, hasTranscript: false })).toBe('');
    expect(gate(null, { isRecorder: true, hasTranscript: true })).toBe('');
  });
});

describe('the answer', () => {
  it('lists each candidate as plain text with its own pick, and a way to pick none', () => {
    const html = result(answer({ titles: ['Chốt báo giá tháng 12', '<b>Họp</b> giao hàng'], dropped: 1 }));
    expect([...html.matchAll(/data-testid="title-candidate"/g)]).toHaveLength(2);
    expect([...html.matchAll(/data-testid="title-pick"/g)]).toHaveLength(2);
    expect(html).toContain('Dùng tên này');
    expect(html).toContain('data-testid="title-dismiss"');
    expect(html).toContain('Chốt báo giá tháng 12');
    // Markup in a candidate stays text.
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;Họp&lt;/b&gt; giao hàng');
    expect(html).toContain('Đã bỏ 1 gợi ý');
  });
  it('names the title each "Use" button takes with useId()-scoped aria-describedby IDs unique across instances (WCAG 2.4.6, 4.1.1; #4055, #10553)', () => {
    const html = result(answer({ titles: ['Chốt báo giá tháng 12', 'Họp giao hàng'] }));
    const buttons = [...html.matchAll(/<button[^>]*aria-describedby="([^"]+)"[^>]*data-testid="title-pick"/g)].map((m) => m[1]!);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toMatch(/-title-candidate-0$/);
    expect(buttons[1]).toMatch(/-title-candidate-1$/);
    expect(buttons[0]).not.toBe(buttons[1]);
    expect(html).toMatch(new RegExp(`<span id="${escapeRegExp(buttons[0]!)}"[^>]*>Chốt báo giá tháng 12</span>`));
    expect(html).toMatch(new RegExp(`<span id="${escapeRegExp(buttons[1]!)}"[^>]*>Họp giao hàng</span>`));

    const dualHtml = wrap(
      <>
        <TitleResult answer={answer({ titles: ['Tên A'] })} picking={null} onPick={() => undefined} onDismiss={() => undefined} />
        <TitleResult answer={answer({ titles: ['Tên B'] })} picking={null} onPick={() => undefined} onDismiss={() => undefined} />
      </>,
    );
    const dualIds = [...dualHtml.matchAll(/<span id="([^"]+)"[^>]*>/g)].map((m) => m[1]!);
    expect(dualIds).toHaveLength(2);
    expect(new Set(dualIds).size).toBe(2);
  });
  it('has the words that announce how many titles came, in both languages, and the "none" line is no longer a status of its own (the live region around the card says it once)', () => {
    expect(en.meetings.titleSuggest.found).toContain('plural');
    expect(viMessages.meetings.titleSuggest.found).toBe('Có {count, plural, other {# gợi ý tên}}');
    expect(result(answer({ state: 'none' }))).not.toContain('role="status"');
  });
  it('locks the picks while one is being applied and scopes loading/copied feedback by candidate index even with duplicate titles', () => {
    const html = result(answer({ titles: ['Same title', 'Same title'] }), 'en', 1, 0, () => undefined);
    expect([...html.matchAll(/disabled/g)].length).toBeGreaterThanOrEqual(5);
    expect([...html.matchAll(/aria-busy="true"/g)]).toHaveLength(1);
    expect([...html.matchAll(/>Copied<\/button>/g)]).toHaveLength(1);
    expect([...html.matchAll(/>Copy<\/button>/g)]).toHaveLength(1);
  });
  it('says "no suggestion" for an empty answer (state none or suggested with empty titles), in both languages', () => {
    expect(result(answer({ state: 'none' }))).toContain('chưa có gợi ý');
    expect(result(answer({ state: 'none' }), 'en')).toContain('No suggestion this time');
    const emptySuggestedVi = result(answer({ state: 'suggested', titles: [] }));
    expect(emptySuggestedVi).toContain('data-testid="title-none"');
    expect(emptySuggestedVi).toContain('chưa có gợi ý');
    expect(emptySuggestedVi).not.toContain('<ul');
    const emptySuggestedEn = result(answer({ state: 'suggested', titles: [] }), 'en');
    expect(emptySuggestedEn).toContain('data-testid="title-none"');
    expect(emptySuggestedEn).toContain('No suggestion this time');
    expect(emptySuggestedEn).not.toContain('<ul');
  });
  it('words a failure by its fixed code, and any other code in general words', () => {
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }))).toContain('Ngân sách AI');
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }), 'en')).toContain('The AI budget for this period is used up.');
    expect(result(answer({ state: 'failed', errorCode: 'SOMETHING_ELSE' }), 'en')).toContain('Try again in a few minutes');
    expect(titleRunCodeOf(null)).toBe('default');
    expect(titleRunCodeOf('TITLE_TIMEOUT')).toBe('TITLE_TIMEOUT');
  });
});

describe('MeetingTitleSuggest mounted hardening (#10553)', () => {
  const domHarness = createScopedDomHarness();
  const mountedRoots: Root[] = [];
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    rpcState.client.clear();
    rpcState.titleStatus.mockReset();
    rpcState.titleSuggest.mockReset();
    rpcState.rename.mockReset();
    domHarness.installScopedDom();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function seedStatus(meetingId: string, enabled = true, reason: SummaryStatus['reason'] = null) {
    const payload: SummaryStatus = { meetingId, enabled, reason };
    rpcState.client.setQueryData(['meetings', 'title', 'status', { meetingId }], payload);
    rpcState.titleStatus.mockImplementation(async ({ meetingId: id }) => {
      const cached = rpcState.client.getQueryData<SummaryStatus>(['meetings', 'title', 'status', { meetingId: id }]);
      return cached ?? { meetingId: id, enabled: false, reason: 'off' };
    });
  }

  function mount(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    const unmount = async () => {
      const idx = mountedRoots.indexOf(root);
      if (idx >= 0) mountedRoots.splice(idx, 1);
      await act(async () => {
        root.unmount();
      });
    };
    return { container, render, unmount };
  }

  it('prevents duplicate metered Vy suggest and duplicate rename RPCs on rapid double-clicks, and releases locks on settlement', async () => {
    seedStatus(M1, true);
    const pendingSuggest = createDeferred<TitleAnswer>();
    const pendingRename = createDeferred<unknown>();
    rpcState.titleSuggest.mockImplementationOnce(() => pendingSuggest.promise);
    rpcState.rename.mockImplementationOnce(() => pendingRename.promise);

    const { container, render } = mount(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await render();

    const runBtn = container.querySelector('[data-testid="title-suggest-run"]');
    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    expect(rpcState.titleSuggest).toHaveBeenCalledTimes(1);
    expect(rpcState.titleSuggest).toHaveBeenCalledWith({ meetingId: M1 });

    await act(async () => {
      pendingSuggest.resolve({
        state: 'suggested',
        errorCode: null,
        titles: ['Chốt báo giá Q4', 'Họp giao hàng'],
        dropped: 0,
      });
      await flushMicrotasks();
    });

    const pickButtons = container.querySelectorAll('[data-testid="title-pick"]');
    expect(pickButtons).toHaveLength(2);
    await act(async () => {
      clickNode(pickButtons[0]);
      clickNode(pickButtons[0]);
      clickNode(pickButtons[1]);
    });
    expect(rpcState.rename).toHaveBeenCalledTimes(1);
    expect(rpcState.rename).toHaveBeenCalledWith({ meetingId: M1, title: 'Chốt báo giá Q4' });

    // Lock releases after error settlement so the recorder can retry.
    await act(async () => {
      pendingRename.reject(new Error('temporary rename failure'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('temporary rename failure');

    rpcState.rename.mockResolvedValueOnce({ meetingId: M1, title: 'Họp giao hàng' });
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-pick"]')[1]);
      await flushMicrotasks();
    });
    expect(rpcState.rename).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="title-renamed"]')).not.toBeNull();

    // Suggest lock also released so a fresh suggest run works after settlement.
    rpcState.titleSuggest.mockResolvedValueOnce({ state: 'none', errorCode: null, titles: [], dropped: 0 });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    expect(rpcState.titleSuggest).toHaveBeenCalledTimes(2);
  });

  it('uses meeting-scoped cache invalidations on rename (never unscoped meetings root) and refreshes title status on suggest settlement', async () => {
    seedStatus(M1, true);
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: ['Họp nghiệm thu Q4'],
      dropped: 0,
    });
    rpcState.rename.mockResolvedValueOnce({ meetingId: M1, title: 'Họp nghiệm thu Q4' });

    const { container, render } = mount(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await render();

    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });

    const suggestKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(suggestKeys).toContainEqual(['meetings', 'title', 'status', { meetingId: M1 }]);
    expect(suggestKeys).not.toContainEqual(['meetings']);

    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-pick"]'));
      await flushMicrotasks();
    });

    const renameKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(renameKeys).toContainEqual(['meetings', 'get', { meetingId: M1 }]);
    expect(renameKeys).toContainEqual(['meetings', 'list']);
    expect(renameKeys).toContainEqual(['meetings', 'search']);
    expect(renameKeys).toContainEqual(['meetings', 'ownerList']);
    expect(renameKeys).toContainEqual(['meetings', 'title', 'status', { meetingId: M1 }]);
    expect(renameKeys).not.toContainEqual(['meetings']);
  });

  it('clears state and fences late suggest and rename settlements across isRecorder/hasTranscript flips and unmount', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);
    seedStatus(M1, true);

    const staleSuggest = createDeferred<TitleAnswer>();
    rpcState.titleSuggest.mockImplementationOnce(() => staleSuggest.promise);

    const { container, render, unmount } = mount(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await render();

    // Start suggest (epoch 1), flip isRecorder false -> true, start a new suggest (epoch 2), then settle stale epoch 1:
    // stale answer is ignored AND stale onSettled cannot unlock the in-flight epoch-2 run.
    const liveSuggest = createDeferred<TitleAnswer>();
    rpcState.titleSuggest.mockImplementationOnce(() => liveSuggest.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
    });
    await render(<MeetingTitleSuggest meetingId={M1} isRecorder={false} hasTranscript />);
    expect(container.querySelector('[data-testid="title-suggest"]')).toBeNull();

    await render(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
    });
    expect(rpcState.titleSuggest).toHaveBeenCalledTimes(2);
    await act(async () => {
      staleSuggest.resolve({ state: 'suggested', errorCode: null, titles: ['Stale title'], dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-candidates"]')).toBeNull();

    // Clicking run again while epoch-2 is still pending must stay locked (no 3rd RPC).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
    });
    expect(rpcState.titleSuggest).toHaveBeenCalledTimes(2);

    await act(async () => {
      liveSuggest.resolve({ state: 'suggested', errorCode: null, titles: ['Tiêu đề mới'], dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-candidates"]')?.textContent).toContain('Tiêu đề mới');

    // Copy a title, start rename, flip hasTranscript false -> true, then settle old rename.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-copy-status"]')).not.toBeNull();

    const staleRenameSuccess = createDeferred<unknown>();
    rpcState.rename.mockImplementationOnce(() => staleRenameSuccess.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-pick"]'));
    });

    await render(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript={false} />);
    expect(container.querySelector('[data-testid="title-suggest"]')).toBeNull();

    await render(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    expect(container.querySelector('[data-testid="title-candidates"]')).toBeNull();
    expect(container.querySelector('[data-testid="title-copy-status"]')).toBeNull();

    await act(async () => {
      staleRenameSuccess.resolve({ meetingId: M1, title: 'Tiêu đề mới' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-renamed"]')).toBeNull();

    // Also verify late rename error after eligibility flip does not leak into live UI or keep locks stuck.
    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: ['Tiêu đề thứ hai'],
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    const staleRenameError = createDeferred<unknown>();
    rpcState.rename.mockImplementationOnce(() => staleRenameError.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-pick"]'));
    });
    await render(<MeetingTitleSuggest meetingId={M1} isRecorder={false} hasTranscript />);
    await render(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await act(async () => {
      staleRenameError.reject(new Error('stale rename error'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('stale rename error');

    // Unmount with an in-flight suggest resolves cleanly without mutating state.
    const unmountSuggest = createDeferred<TitleAnswer>();
    rpcState.titleSuggest.mockImplementationOnce(() => unmountSuggest.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
    });
    await unmount();
    await act(async () => {
      unmountSuggest.resolve({ state: 'suggested', errorCode: null, titles: ['After unmount'], dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.textContent).toBe('');
  });

  it('tracks duplicate candidates independently by index, guards empty-string copy, resets copy on dismiss/re-run, and handles empty suggested titles', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);
    seedStatus(M1, true);

    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: ['Họp giao hàng', 'Họp giao hàng', M1],
      dropped: 0,
    });

    const { container, render } = mount(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });

    // Duplicate candidates: copy index 1 marks only button 1 as copied; switching to index 0 moves copied state to button 0.
    const copyButtons = container.querySelectorAll('[data-testid="title-copy"]');
    expect(copyButtons).toHaveLength(3);
    await act(async () => {
      clickNode(copyButtons[1]);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('Họp giao hàng');
    expect(container.querySelectorAll('[data-testid="title-copy"]')[0]?.textContent).toBe(viMessages.meetings.titleSuggest.workbench.copy);
    expect(container.querySelectorAll('[data-testid="title-copy"]')[1]?.textContent).toBe(viMessages.meetings.titleSuggest.workbench.copied);
    expect(container.querySelector('[data-testid="title-copy-status"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-copy"]')[0]);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll('[data-testid="title-copy"]')[0]?.textContent).toBe(viMessages.meetings.titleSuggest.workbench.copied);
    expect(container.querySelectorAll('[data-testid="title-copy"]')[1]?.textContent).toBe(viMessages.meetings.titleSuggest.workbench.copy);

    // Pure-UUID candidate scrubs to empty string: never calls clipboard or flashes copied feedback.
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-copy"]')[2]);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="title-copy-status"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="title-copy"]')[2]?.textContent).toBe(viMessages.meetings.titleSuggest.workbench.copy);

    // Copy again, then dismiss: copy feedback and copied-index state reset immediately.
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-copy"]')[0]);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-copy-status"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-dismiss"]'));
    });
    expect(container.querySelector('[data-testid="title-candidates"]')).toBeNull();
    expect(container.querySelector('[data-testid="title-copy-status"]')).toBeNull();

    // Duplicate candidates: picking index 1 marks only pick button 1 as aria-busy.
    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: ['Họp giao hàng', 'Họp giao hàng'],
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-copy"]')[0]);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-copy-status"]')).not.toBeNull();

    // Re-running suggest resets stale copy status immediately and handles empty suggested titles as "none".
    const pendingEmpty = createDeferred<TitleAnswer>();
    rpcState.titleSuggest.mockImplementationOnce(() => pendingEmpty.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
    });
    expect(container.querySelector('[data-testid="title-copy-status"]')).toBeNull();

    await act(async () => {
      pendingEmpty.resolve({ state: 'suggested', errorCode: null, titles: [], dropped: 2 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-none"]')).not.toBeNull();
    expect(container.querySelector('ul')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(viMessages.meetings.titleSuggest.none);

    // Verify duplicate pick loading isolation and Escape copy reset.
    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: ['Họp giao hàng', 'Họp giao hàng'],
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-copy"]')[1]);
      await flushMicrotasks();
    });
    await act(async () => {
      keyDownNode(container.querySelector('[data-testid="title-candidates"]'), 'Escape');
    });
    expect(container.querySelector('[data-testid="title-copy-status"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="title-suggest-run"]'));

    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: ['Họp giao hàng', 'Họp giao hàng'],
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    const pendingPick = createDeferred<unknown>();
    rpcState.rename.mockImplementationOnce(() => pendingPick.promise);
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="title-pick"]')[1]);
    });
    const pickButtons = container.querySelectorAll('[data-testid="title-pick"]');
    expect(pickButtons[0]?.getAttribute('aria-busy')).toBeNull();
    expect(pickButtons[1]?.getAttribute('aria-busy')).toBe('true');
    expect(pickButtons[0]?.disabled).toBe(true);
    expect(pickButtons[1]?.disabled).toBe(true);
    await act(async () => {
      pendingPick.resolve({ meetingId: M1, title: 'Họp giao hàng' });
      await flushMicrotasks();
    });
  });

  it('preserves surfaced suggestError and failed TitleAnswer when status.enabled flips false right after a metered failure', async () => {
    seedStatus(M1, true);
    const { container, render } = mount(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await render();

    rpcState.titleSuggest.mockRejectedValueOnce(new Error('AI_BUDGET_EXHAUSTED'));
    rpcState.titleStatus.mockResolvedValueOnce({ meetingId: M1, enabled: false, reason: 'budget' });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-suggest"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="title-suggest-run"]')).toBeNull();
    expect(container.textContent).toContain('AI_BUDGET_EXHAUSTED');

    // Flipping isRecorder false clears the surfaced error and hides the component completely.
    await render(<MeetingTitleSuggest meetingId={M1} isRecorder={false} hasTranscript />);
    expect(container.querySelector('[data-testid="title-suggest"]')).toBeNull();

    // Also verify structured TitleAnswer state: 'failed' (AI_STOPPED) survives status.enabled flipping false.
    seedStatus(M2, true);
    await render(<MeetingTitleSuggest meetingId={M2} isRecorder hasTranscript />);

    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'failed',
      errorCode: 'AI_STOPPED',
      titles: [],
      dropped: 0,
    });
    rpcState.titleStatus.mockResolvedValueOnce({ meetingId: M2, enabled: false, reason: 'paused' });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-suggest"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="title-suggest-run"]')).toBeNull();
    expect(container.querySelector('[data-testid="title-failed"]')?.textContent).toContain(viMessages.meetings.titleSuggest.codes.AI_STOPPED);
  });

  it('assigns unique useId()-scoped DOM IDs across two mounted MeetingTitleSuggest instances (WCAG 4.1.1)', async () => {
    seedStatus(M1, true);
    seedStatus(M2, true);
    rpcState.titleSuggest
      .mockResolvedValueOnce({ state: 'suggested', errorCode: null, titles: ['Tên họp 1', 'Tên họp 2'], dropped: 0 })
      .mockResolvedValueOnce({ state: 'suggested', errorCode: null, titles: ['Tên họp 1', 'Tên họp 2'], dropped: 0 });

    const { container, render } = mount(
      <div>
        <MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />
        <MeetingTitleSuggest meetingId={M2} isRecorder hasTranscript />
      </div>,
    );
    await render();

    const runButtons = container.querySelectorAll('[data-testid="title-suggest-run"]');
    expect(runButtons).toHaveLength(2);
    await act(async () => {
      clickNode(runButtons[0]);
      clickNode(runButtons[1]);
      await flushMicrotasks();
    });

    const pickButtons = container.querySelectorAll('[data-testid="title-pick"]');
    expect(pickButtons).toHaveLength(4);
    const describedByIds = pickButtons.map((btn) => btn.getAttribute('aria-describedby'));
    expect(describedByIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(describedByIds).size).toBe(4);
    for (const id of describedByIds) {
      expect(container.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
    }
  });
});
