// SPDX-License-Identifier: AGPL-3.0-only
// Server-rendered and mounted DOM component tests for L33 meeting catch-up (#5130, #10452):
//   - "Việc của bạn" (user_id + name fallback, status & matchedBy badges) shows even when AI is off, forbidden, or budget-spent
//   - Vy button ("Cập nhật nhanh cho tôi"), written lines with decision/item citation chips, empty state, and error code parity
//   - Hidden for recorder, unpublished, redacted, mismatched meetingId, and AI-off with empty yourItems
//   - Hardening (#10452): synchronous double-click lock, stale-answer clearing on retry/failure, scoped terminal-code
//     status invalidation, copy feedback reset on checklist change, and reduced-motion + ARIA live-region accessibility.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatchUpAnswer, CatchUpStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  writeCall: vi.fn<(input: { meetingId: string }) => Promise<CatchUpAnswer>>(),
  copyCall: vi.fn<(text: string) => Promise<boolean>>(),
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
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : undefined;
            const queryKey = meetingId && route === 'meetings.catchUp.status' ? [...path, meetingId] : path;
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
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.catchUp.write') return client.writeCall;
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

vi.mock('../src/lib/meeting-analytics-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-analytics-workbench.ts')>();
  return {
    ...actual,
    copyAnalyticsText: (text: string) => client.copyCall(text),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CatchUpResult, MeetingCatchUp, catchUpAnchorId, catchUpRunCodeOf } = await import('../src/components/meeting-catch-up.tsx');

const ITEM_A = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const ITEM_B = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const M1 = '00000000-0000-4000-8000-000000001041';
const M2 = '00000000-0000-4000-8000-000000001042';

const escaped = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const baseStatus = (over: Partial<CatchUpStatus> = {}): CatchUpStatus => ({
  meetingId: 'm1',
  available: true,
  reason: null,
  yourItems: [],
  estimate: { inputTokens: 1800, outputTokens: 350, cost: '0.0042' },
  ...over,
});

function renderStatus(status: CatchUpStatus | null, locale: 'en' | 'vi' = 'en', meetingId = 'm1') {
  if (status) client.current.setQueryData(['meetings', 'catchUp', 'status', meetingId], status);
  else client.current.removeQueries({ queryKey: ['meetings', 'catchUp', 'status', meetingId] });
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <MeetingCatchUp meetingId={meetingId} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function renderResult(answer: CatchUpAnswer, locale: 'en' | 'vi' = 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <CatchUpResult answer={answer} />
    </I18nProvider>,
  );
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('MeetingCatchUp (#5130)', () => {
  it('hides cleanly when status is missing, mismatched, unpublished, redacted, the recorder\'s, or AI-off without yourItems', () => {
    expect(renderStatus(null)).toBe('');
    expect(renderStatus(baseStatus({ meetingId: 'other-meeting' }), 'en', 'm1')).toBe('');
    expect(renderStatus(baseStatus({ available: false, reason: 'not_published' }))).toBe('');
    expect(renderStatus(baseStatus({ available: false, reason: 'redacted' }))).toBe('');
    expect(renderStatus(baseStatus({ available: false, reason: 'off', yourItems: [], estimate: null }))).toBe('');

    // The recorder is shown nothing (the dead note was dropped, #7431).
    expect(renderStatus(baseStatus({ available: false, reason: 'is_recorder', yourItems: [], estimate: null }), 'vi')).toBe('');
  });

  it('shows code-built "Việc của bạn" even when AI is off and highlights matchedBy name', () => {
    const html = renderStatus(
      baseStatus({
        available: false,
        reason: 'off',
        estimate: null,
        yourItems: [
          {
            itemId: ITEM_A,
            title: 'Gửi báo giá cho khách A',
            who: 'chị Lan',
            when: 'thứ sáu',
            whenDate: '2026-11-28',
            status: 'suggested',
            taskId: null,
            matchedBy: 'name',
          },
        ],
      }),
      'vi',
    );
    expect(html).toContain('data-testid="catch-up-your-items"');
    expect(html).toContain(escaped(viMessages.meetings.catchUp.yourItemsTitle));
    expect(html).toContain('Gửi báo giá cho khách A');
    expect(html).toContain(escaped(viMessages.meetings.catchUp.matchedByName));
    expect(html).not.toContain('data-testid="catch-up-button"');
  });

  it('shows the catch-up button in Vietnamese ("Cập nhật nhanh cho tôi") and blocked reasons when forbidden/budget', () => {
    const ready = renderStatus(baseStatus(), 'vi');
    expect(ready).toContain('data-testid="catch-up-button"');
    expect(ready).toContain('Cập nhật nhanh cho tôi');
    expect(ready).toContain('data-testid="catch-up-estimate"');
    expect(ready).toContain('2.150 token (khoảng 0,0042)');
    expect(ready).not.toContain('USD');

    const forbidden = renderStatus(baseStatus({ available: false, reason: 'forbidden', estimate: null }));
    expect(forbidden).toContain('data-testid="catch-up-blocked"');
    expect(forbidden).toContain(escaped(en.meetings.catchUp.blockedForbidden));

    const paused = renderStatus(baseStatus({ available: false, reason: 'paused', estimate: null }));
    expect(paused).toContain('data-testid="catch-up-blocked"');
    expect(paused).toContain(escaped(en.meetings.catchUp.blockedPaused));

    const budget = renderStatus(baseStatus({ available: false, reason: 'budget', estimate: null }));
    expect(budget).toContain(escaped(en.meetings.catchUp.blockedBudget));
  });

  it('renders cited lines with decision/item anchor IDs, empty state, and failed error codes', () => {
    expect(catchUpAnchorId({ kind: 'decision', index: 2 })).toBe('meeting-decision-2');
    expect(catchUpAnchorId({ kind: 'item', itemId: ITEM_A })).toBe(`meeting-action-${ITEM_A}`);

    const written = renderResult({
      state: 'written',
      errorCode: null,
      lines: [
        { text: 'Nhóm chốt ngân sách chiến dịch tháng 12.', cite: { kind: 'decision', index: 1 } },
        { text: 'Bạn cần gửi báo giá cho khách A.', cite: { kind: 'item', itemId: ITEM_A } },
      ],
      dropped: 1,
    });
    expect(written).toContain('data-testid="catch-up-result"');
    expect(written).toContain(escaped(en.meetings.catchUp.fromVy));
    expect(written).toContain('Decision 1');
    expect(written).toContain(escaped(en.meetings.catchUp.citeItem));
    expect(written).toContain('data-testid="catch-up-dropped"');

    expect(renderResult({ state: 'none', errorCode: null, lines: [], dropped: 0 })).toContain(escaped(en.meetings.catchUp.empty));

    const failed = renderResult({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', lines: [], dropped: 0 });
    expect(failed).toContain(escaped(en.meetings.catchUp.codes.AI_BUDGET_EXHAUSTED));
    expect(catchUpRunCodeOf('CATCH_UP_UNPARSABLE')).toBe('CATCH_UP_UNPARSABLE');
    expect(catchUpRunCodeOf('UNKNOWN_CODE')).toBe('default');
  });
});

describe('MeetingCatchUp mounted DOM hardening (#10452)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    client.writeCall.mockReset();
    client.copyCall.mockReset();
  });

  const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');

  beforeEach(() => {
    vi.useRealTimers();
    setActiveLocale('vi');
    client.copyCall.mockResolvedValue(true);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalMatchMediaDescriptor) {
      Object.defineProperty(globalThis, 'matchMedia', originalMatchMediaDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'matchMedia');
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function stubReducedMotion(reduced: boolean): void {
    Object.defineProperty(globalThis, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: reduced && query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
  }

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi', useStrictMode = false) {
    setActiveLocale(locale);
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
              <I18nProvider>{nextNode}</I18nProvider>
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

  const sampleItems: CatchUpStatus['yourItems'] = [
    {
      itemId: ITEM_A,
      title: 'Gửi hợp đồng cho khách A',
      who: 'Chị Lan',
      when: 'hôm nay',
      whenDate: '2026-12-18',
      status: 'accepted',
      taskId: null,
      matchedBy: 'user_id',
    },
  ];

  function seedStatus(meetingId: string, over: Partial<CatchUpStatus> = {}): CatchUpStatus {
    const next = baseStatus({ meetingId, yourItems: sampleItems, ...over });
    client.current.setQueryData(['meetings', 'catchUp', 'status', meetingId], next);
    return next;
  }

  it('deduplicates rapid double-clicks synchronously under StrictMode, exposes aria-controls/aria-busy without nested live regions, and fences unmount', async () => {
    seedStatus(M1);
    const run1 = createDeferred<CatchUpAnswer>();
    const run2 = createDeferred<CatchUpAnswer>();
    client.writeCall
      .mockReturnValueOnce(run1.promise)
      .mockReturnValueOnce(run2.promise);

    const view = mount(<MeetingCatchUp meetingId={M1} today="2026-12-18" />, 'vi', true);
    await view.render();

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    const vyBtn = view.container.querySelector('[data-testid="catch-up-button"]')!;
    expect(vyBtn.className).toContain('max-md:min-h-11');
    expect(vyBtn.getAttribute('aria-busy')).toBe('false');
    const controlsId = vyBtn.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const controlledRegion = view.container.querySelector(`[id="${controlsId}"]`);
    expect(controlledRegion).not.toBeNull();

    const liveRegion = view.container.querySelector('[data-testid="catch-up-live"]')!;
    expect(liveRegion.getAttribute('role')).toBe('status');
    expect(liveRegion.getAttribute('aria-live')).toBe('polite');

    // Two synchronous clicks before React re-renders disabled state -> at most 1 metered Vy RPC.
    await act(async () => {
      clickNode(vyBtn);
      clickNode(vyBtn);
      await flushMicrotasks();
    });

    expect(client.writeCall).toHaveBeenCalledTimes(1);
    expect(client.writeCall).toHaveBeenCalledWith({ meetingId: M1 });
    expect(vyBtn.disabled).toBe(true);
    expect(vyBtn.getAttribute('aria-busy')).toBe('true');
    expect(liveRegion.textContent).toContain(viMessages.meetings.catchUp.running);
    expect(liveRegion.querySelector('[role="alert"]')).toBeNull();
    expect(liveRegion.querySelector('[role="status"]')).toBeNull();
    expect(liveRegion.querySelector('[aria-live]')).toBeNull();

    await act(async () => {
      run1.resolve({
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [{ text: 'Nhóm chốt lịch bàn giao tuần tới.', cite: { kind: 'decision', index: 1 } }],
      });
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="catch-up-result"]')?.textContent).toContain('Nhóm chốt lịch bàn giao tuần tới.');
    expect(liveRegion.textContent).toContain(viMessages.meetings.catchUp.fromVy);
    expect(vyBtn.disabled).toBe(false);
    expect(vyBtn.getAttribute('aria-busy')).toBe('false');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start a second run, unmount before it fails with a terminal code -> drops late settlement and skips invalidation.
    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    expect(client.writeCall).toHaveBeenCalledTimes(2);
    await view.unmount();

    await act(async () => {
      run2.reject(Object.assign(new Error('budget'), { code: 'AI_BUDGET_EXHAUSTED' }));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('clears stale Vy answers immediately on retry (onMutate) so pending and failed retries never display or copy outdated Vy text', async () => {
    seedStatus(M1);
    const retry1 = createDeferred<CatchUpAnswer>();
    const retry2 = createDeferred<CatchUpAnswer>();
    client.writeCall
      .mockResolvedValueOnce({
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [{ text: 'Nội dung Vy cũ cần bị xóa khi chạy lại.', cite: { kind: 'decision', index: 1 } }],
      })
      .mockReturnValueOnce(retry1.promise)
      .mockResolvedValueOnce({
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [{ text: 'Nội dung Vy đợt hai.', cite: { kind: 'decision', index: 2 } }],
      })
      .mockReturnValueOnce(retry2.promise);

    const view = mount(<MeetingCatchUp meetingId={M1} today="2026-12-18" />);
    await view.render();

    const vyBtn = view.container.querySelector('[data-testid="catch-up-button"]')!;
    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="catch-up-result"]')?.textContent).toContain('Nội dung Vy cũ cần bị xóa khi chạy lại.');

    // Copy includes current Vy lines.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(client.copyCall).toHaveBeenCalledTimes(1);
    expect(client.copyCall.mock.calls[0]?.[0]).toContain('Nội dung Vy cũ cần bị xóa khi chạy lại.');
    expect(view.container.querySelector('[data-testid="catch-up-copy-status"]')?.textContent).toBe(
      viMessages.meetings.catchUp.copiedChecklistStatus,
    );

    // Start retry -> stale answer clears immediately while pending, copy status resets, and copying omits old Vy text.
    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="catch-up-result"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Nội dung Vy cũ cần bị xóa khi chạy lại.');
    expect(view.container.querySelector('[data-testid="catch-up-copy-status"]')?.textContent).toBe('');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(client.copyCall).toHaveBeenCalledTimes(2);
    expect(client.copyCall.mock.calls[1]?.[0]).toContain('Gửi hợp đồng cho khách A');
    expect(client.copyCall.mock.calls[1]?.[0]).not.toContain('Nội dung Vy cũ cần bị xóa khi chạy lại.');

    // Retry rejects -> error alert renders OUTSIDE catch-up-live (no double-nested live region), stale Vy text stays gone.
    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    await act(async () => {
      retry1.reject(new Error('Lỗi mạng tạm thời'));
      await flushMicrotasks();
    });

    const liveRegion = view.container.querySelector('[data-testid="catch-up-live"]')!;
    expect(liveRegion.querySelector('[role="alert"]')).toBeNull();
    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain('Lỗi mạng tạm thời');
    expect(alertEl?.parentElement?.getAttribute('aria-live')).toBeNull();
    expect(view.container.querySelector('[data-testid="catch-up-result"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(client.copyCall.mock.calls[2]?.[0]).not.toContain('Nội dung Vy cũ cần bị xóa khi chạy lại.');

    // Run 3 succeeds, then Run 4 returns state: 'failed' -> renders role="alert" outside catch-up-live and does not copy Run 3 lines.
    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="catch-up-result"]')?.textContent).toContain('Nội dung Vy đợt hai.');

    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    await act(async () => {
      retry2.resolve({ state: 'failed', errorCode: 'CATCH_UP_TIMEOUT', lines: [], dropped: 0 });
      await flushMicrotasks();
    });

    expect(liveRegion.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(viMessages.meetings.catchUp.codes.CATCH_UP_TIMEOUT);
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(client.copyCall.mock.calls[3]?.[0]).not.toContain('Nội dung Vy đợt hai.');
  });

  it('invalidates ONLY the matching meetingId catchUp.status query on terminal/policy codes (data.errorCode and thrown error), never on render, copy, success, or non-terminal errors', async () => {
    seedStatus(M1);
    seedStatus(M2);

    const view = mount(<MeetingCatchUp meetingId={M1} today="2026-12-18" />);
    await view.render();

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');

    // Normal render + copy -> zero invalidations.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    const vyBtn = view.container.querySelector('[data-testid="catch-up-button"]')!;
    const terminalCodes = [
      'AI_BUDGET_EXHAUSTED',
      'AI_STOPPED',
      'VY_NOT_ALLOWED',
      'CATCH_UP_OFF',
      'CATCH_UP_NOT_PUBLISHED',
      'CATCH_UP_REDACTED',
    ] as const;

    // 1. Terminal codes in resolved data.errorCode (state === 'failed') invalidate only M1.
    for (const code of terminalCodes) {
      invalidateSpy.mockClear();
      client.writeCall.mockResolvedValueOnce({ state: 'failed', errorCode: code, lines: [], dropped: 0 });
      await act(async () => {
        clickNode(vyBtn);
        await flushMicrotasks();
      });
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['meetings', 'catchUp', 'status', M1],
        exact: true,
      });
      expect(client.current.getQueryState(['meetings', 'catchUp', 'status', M2])?.isInvalidated).toBe(false);
    }

    // 2. Terminal codes on thrown errors invalidate only M1.
    for (const code of terminalCodes) {
      invalidateSpy.mockClear();
      client.writeCall.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      await act(async () => {
        clickNode(vyBtn);
        await flushMicrotasks();
      });
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['meetings', 'catchUp', 'status', M1],
        exact: true,
      });
      expect(client.current.getQueryState(['meetings', 'catchUp', 'status', M2])?.isInvalidated).toBe(false);
    }

    // Nested error.data.code shape also invalidates only M1.
    invalidateSpy.mockClear();
    client.writeCall.mockRejectedValueOnce({ data: { code: 'CATCH_UP_REDACTED' }, message: 'redacted' });
    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'catchUp', 'status', M1],
      exact: true,
    });

    // 3. Non-terminal errors and successes never invalidate.
    invalidateSpy.mockClear();
    client.writeCall
      .mockResolvedValueOnce({ state: 'failed', errorCode: 'CATCH_UP_UNPARSABLE', lines: [], dropped: 0 })
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'CATCH_UP_BUSY' }))
      .mockResolvedValueOnce({ state: 'none', errorCode: null, lines: [], dropped: 0 });

    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        clickNode(vyBtn);
        await flushMicrotasks();
      });
    }
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('resets copy feedback whenever checklistText changes and rejects mismatched status.meetingId', async () => {
    seedStatus(M1, { available: false, reason: 'off', estimate: null });

    const view = mount(<MeetingCatchUp meetingId={M1} today="2026-12-18" />);
    await view.render();

    // AI-off deterministic checklist copy works without AI and shows polite status.
    const copyBtn = view.container.querySelector('[data-testid="catch-up-copy"]')!;
    const copyStatus = view.container.querySelector('[data-testid="catch-up-copy-status"]')!;
    expect(copyStatus.getAttribute('role')).toBe('status');
    expect(copyStatus.getAttribute('aria-live')).toBe('polite');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(copyBtn.textContent).toBe(viMessages.meetings.catchUp.copiedChecklist);
    expect(copyStatus.textContent).toBe(viMessages.meetings.catchUp.copiedChecklistStatus);

    // Updating yourItems changes checklistText -> copy feedback resets cleanly.
    seedStatus(M1, {
      available: false,
      reason: 'off',
      estimate: null,
      yourItems: [
        ...sampleItems,
        {
          itemId: ITEM_B,
          title: 'Kiểm tra tiến độ giao hàng',
          who: 'Chị Lan',
          when: 'ngày mai',
          whenDate: '2026-12-19',
          status: 'suggested',
          taskId: null,
          matchedBy: 'name',
        },
      ],
    });
    await view.render(<MeetingCatchUp meetingId={M1} today="2026-12-18" />);
    expect(copyBtn.textContent).toBe(viMessages.meetings.catchUp.copyChecklist);
    expect(copyStatus.textContent).toBe('');

    // Copy again, then advance today so urgency badge/checklist text changes -> copy feedback resets again.
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(copyStatus.textContent).toBe(viMessages.meetings.catchUp.copiedChecklistStatus);

    await view.render(<MeetingCatchUp meetingId={M1} today="2026-12-19" />);
    expect(copyStatus.textContent).toBe('');

    // Cross-meeting guard: mismatched status.meetingId under M2's cache key renders nothing.
    client.current.setQueryData(['meetings', 'catchUp', 'status', M2], baseStatus({ meetingId: M1, yourItems: sampleItems }));
    await view.render(<MeetingCatchUp meetingId={M2} today="2026-12-19" />);
    expect(view.container.querySelector('[data-testid="meeting-catch-up"]')).toBeNull();
  });

  it('respects prefers-reduced-motion: reduce in scrollToCatchUpTarget for both yourItems and Vy citation links', async () => {
    seedStatus(M1);
    client.writeCall.mockResolvedValueOnce({
      state: 'written',
      errorCode: null,
      dropped: 0,
      lines: [{ text: 'Chốt giá gói tiêu chuẩn.', cite: { kind: 'decision', index: 1 } }],
    });

    const view = mount(<MeetingCatchUp meetingId={M1} today="2026-12-18" />);
    await view.render();

    const actionTarget = new FakeDomNode(1, 'div');
    actionTarget.id = `meeting-action-${ITEM_A}`;
    const actionScroll = vi.fn();
    (actionTarget as unknown as { scrollIntoView: typeof actionScroll }).scrollIntoView = actionScroll;
    view.body.appendChild(actionTarget);

    const decisionTarget = new FakeDomNode(1, 'div');
    decisionTarget.id = 'meeting-decision-1';
    const decisionScroll = vi.fn();
    (decisionTarget as unknown as { scrollIntoView: typeof decisionScroll }).scrollIntoView = decisionScroll;
    view.body.appendChild(decisionTarget);

    // Run Vy so catch-up-cite button is mounted too.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-button"]'));
      await flushMicrotasks();
    });

    const yourItemBtn = view.container.querySelector('[data-testid="catch-up-your-items"]')?.querySelector('button');
    const citeBtn = view.container.querySelector('[data-testid="catch-up-cite"]');
    expect(yourItemBtn).not.toBeNull();
    expect(citeBtn).not.toBeNull();

    // With prefers-reduced-motion: reduce -> uses 'auto', sets tabindex="-1", and moves focus.
    stubReducedMotion(true);
    await act(async () => {
      clickNode(yourItemBtn);
    });
    expect(actionScroll).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' });
    expect(actionTarget.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(actionTarget);

    await act(async () => {
      clickNode(citeBtn);
    });
    expect(decisionScroll).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' });
    expect(decisionTarget.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(decisionTarget);

    // Without reduced motion -> uses 'smooth'.
    stubReducedMotion(false);
    await act(async () => {
      clickNode(yourItemBtn);
      clickNode(citeBtn);
    });
    expect(actionScroll).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'center' });
    expect(decisionScroll).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'center' });
  });

  it('drops stale in-flight runs on meetingId switch and clears Vy state when status.available flips true to false', async () => {
    seedStatus(M1);
    seedStatus(M2);
    const runM1 = createDeferred<CatchUpAnswer>();
    const runM2 = createDeferred<CatchUpAnswer>();
    client.writeCall
      .mockReturnValueOnce(runM1.promise)
      .mockReturnValueOnce(runM2.promise);

    const view = mount(<MeetingCatchUp meetingId={M1} today="2026-12-18" />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-button"]'));
      await flushMicrotasks();
    });

    // Switch to M2 while M1 is still in flight -> M1's late resolution must never bleed into M2 or invalidate M1.
    await view.render(<MeetingCatchUp meetingId={M2} today="2026-12-18" />);
    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    await act(async () => {
      runM1.resolve({
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [{ text: 'Dòng Vy bí mật của cuộc họp 1.', cite: { kind: 'decision', index: 1 } }],
      });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="catch-up-result"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Dòng Vy bí mật của cuộc họp 1.');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start Vy run on M2, then flip status.available true -> false while in flight -> late answer is dropped and copy omits Vy lines.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-button"]'));
      await flushMicrotasks();
    });
    seedStatus(M2, { available: false, reason: 'budget', estimate: null });
    await view.render(<MeetingCatchUp meetingId={M2} today="2026-12-18" />);
    expect(view.container.querySelector('[data-testid="catch-up-blocked"]')).not.toBeNull();

    await act(async () => {
      runM2.resolve({
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [{ text: 'Dòng Vy trễ sau khi hết hạn mức.', cite: { kind: 'decision', index: 1 } }],
      });
      await flushMicrotasks();
    });
    expect(view.container.textContent).not.toContain('Dòng Vy trễ sau khi hết hạn mức.');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(client.copyCall).toHaveBeenCalledTimes(1);
    expect(client.copyCall.mock.calls[0]?.[0]).not.toContain('Dòng Vy trễ sau khi hết hạn mức.');
  });
});
