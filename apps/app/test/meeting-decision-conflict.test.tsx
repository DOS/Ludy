// SPDX-License-Identifier: AGPL-3.0-only
// "Quyết định có thể mâu thuẫn" beside the publish button (#6097, #10351), covering both SSR and mounted DOM hardening:
// with no status answer (AI off, mismatched meetingId, or not the recorder) there is no card and no word about it; the answer shows
// both lines as plain text (markup in a line stays text), the date and a validated/encoded link to the earlier meeting only when the org slug is safe,
// one line of why, "dropped", and the fixed words of a failure, in Vietnamese and English. Also tests synchronous double-click lock,
// (slug, meetingId) & M1 -> M2 -> M1 / dismiss-while-pending / unmount epoch fencing, exact status invalidation, explicit type="button", and copy feedback reset.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionConflictAnswer, SummaryStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { type FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  checkCall: vi.fn<(input: { meetingId: string }) => Promise<DecisionConflictAnswer>>(),
  statusCall: vi.fn<(input: { meetingId: string }) => Promise<SummaryStatus>>(),
  copyCall: vi.fn<(text: string) => Promise<boolean>>(),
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
            return {
              queryKey: key,
              queryFn: () => {
                const route = path.join('.');
                if (route === 'meetings.decisionConflict.status' && rpcState.statusCall.getMockImplementation()) {
                  return rpcState.statusCall(opts?.input as { meetingId: string });
                }
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.decisionConflict.check') return rpcState.checkCall;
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

vi.mock('../src/lib/meeting-handoffs-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-handoffs-workbench.ts')>();
  return {
    ...actual,
    copyHandoffText: (text: string) => rpcState.copyCall(text),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingDecisionConflict,
  DecisionConflictResult,
  decisionConflictRunCodeOf,
  decisionConflictNoneKey,
  normalizeSafeOrgSlug,
  buildEarlierMeetingHref,
} = await import('../src/components/meeting-decision-conflict.tsx');

const statusKeyOf = (meetingId: string) => ['meetings', 'decisionConflict', 'status', { meetingId }] as const;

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

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={rpcState.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

const gate = (enabled: boolean | null, isRecorder: boolean, locale: 'en' | 'vi' = 'vi', statusMeetingId = 'm1') => {
  rpcState.client.clear();
  if (enabled !== null) {
    rpcState.client.setQueryData(statusKeyOf('m1'), { meetingId: statusMeetingId, enabled, reason: enabled ? null : 'off' });
  }
  return wrap(<MeetingDecisionConflict meetingId="m1" isRecorder={isRecorder} slug="cty-a" />, locale);
};

const M1 = '11111111-1111-4111-8111-111111111111';
const M2 = '22222222-2222-4222-8222-222222222222';
const ANSWER: DecisionConflictAnswer = {
  state: 'listed',
  errorCode: null,
  conflicts: [{ draft: 'Giá sỉ từ 100 cái. <script>x</script>', earlier: 'Giá sỉ từ 50 cái.', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: 'Giá sỉ đổi từ 50 cái lên 100 cái.' }],
  dropped: 2,
};
const TWO_CONFLICTS_ANSWER: DecisionConflictAnswer = {
  state: 'listed',
  errorCode: null,
  conflicts: [
    { draft: 'Giá sỉ từ 100 cái.', earlier: 'Giá sỉ từ 50 cái.', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: 'Đổi ngưỡng sỉ.' },
    { draft: 'Giao trong 7 ngày.', earlier: 'Giao trong 3 ngày.', earlierMeetingId: M2, earlierHeldOn: '2026-11-25', why: 'Đổi hạn giao.' },
  ],
  dropped: 0,
};
const result = (answer: DecisionConflictAnswer, slug: string | undefined, locale: 'en' | 'vi' = 'vi') =>
  wrap(<DecisionConflictResult answer={answer} slug={slug} onDismiss={() => undefined} />, locale);

describe('the card', () => {
  it('is not in the page, and says nothing, without a status answer, with AI off, mismatched meetingId, or for a person who is not the recorder', () => {
    expect(gate(null, true)).toBe('');
    expect(gate(false, true)).toBe('');
    expect(gate(true, false)).toBe('');
    expect(gate(true, true, 'vi', 'm2')).toBe('');
  });

  it('shows the title, the button with explicit type="button", and one live region for the recorder when Vy may work, in both languages, and no publish control', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = gate(true, true, locale);
      expect(html).toContain('data-testid="decision-conflict"');
      expect(html).toContain('data-testid="decision-conflict-run"');
      expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="decision-conflict-run"|<button[^>]*data-testid="decision-conflict-run"[^>]*type="button"/);
      expect(html).toContain('role="status"');
      // The card has the one run button and no publish control of its own (its text says "before publishing").
      expect(html.match(/<button/g)).toHaveLength(1);
    }
    expect(gate(true, true, 'vi')).toContain('Quyết định có thể mâu thuẫn');
    expect(gate(true, true, 'en')).toContain('Decisions that may conflict');
  });
});

describe('the answer', () => {
  it('shows both lines as written, as plain text, with the date, a link to the earlier meeting only when the organization slug is valid, the why and the dropped count', () => {
    const html = result(ANSWER, 'cty-a', 'en');
    expect(html).toContain('data-testid="decision-conflict-line"');
    expect(html).toContain('Giá sỉ từ 50 cái.');
    expect(html).toContain('2026-11-20');
    // Markup in a line stays text.
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain(`href="/cty-a/meetings/${M1}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Giá sỉ đổi từ 50 cái lên 100 cái.');
    expect(html).toContain('2 of Vy');
    expect(html).toContain('data-testid="decision-conflict-dismiss"');
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="decision-conflict-dismiss"|<button[^>]*data-testid="decision-conflict-dismiss"[^>]*type="button"/);
    expect(result(ANSWER, undefined, 'en')).not.toContain('decision-conflict-open');
    expect(result(ANSWER, 'cty-a', 'vi')).toContain('Trước đó (2026-11-20):');
  });

  it('trims valid slugs, encodes meetingId segments, and omits anchor links for blank or unsafe slugs', () => {
    expect(normalizeSafeOrgSlug('  cty-a  ')).toBe('cty-a');
    expect(normalizeSafeOrgSlug('a')).toBe('a');
    expect(normalizeSafeOrgSlug('')).toBeNull();
    expect(normalizeSafeOrgSlug('   ')).toBeNull();
    expect(normalizeSafeOrgSlug(undefined)).toBeNull();
    expect(normalizeSafeOrgSlug('../evil')).toBeNull();
    expect(normalizeSafeOrgSlug('//evil.com')).toBeNull();
    expect(normalizeSafeOrgSlug('cty-a/other')).toBeNull();
    expect(normalizeSafeOrgSlug('cty-a?x=1')).toBeNull();
    expect(normalizeSafeOrgSlug('cty-a#frag')).toBeNull();
    expect(normalizeSafeOrgSlug('javascript:alert(1)')).toBeNull();
    expect(normalizeSafeOrgSlug('-bad')).toBeNull();
    expect(normalizeSafeOrgSlug('bad-')).toBeNull();
    expect(normalizeSafeOrgSlug('cty a')).toBeNull();

    expect(buildEarlierMeetingHref('  cty-a  ', M1)).toBe(`/cty-a/meetings/${M1}`);
    expect(buildEarlierMeetingHref('cty-a', 'm1?x=1#y')).toBe('/cty-a/meetings/m1%3Fx%3D1%23y');
    expect(buildEarlierMeetingHref('cty-a', '   ')).toBeNull();
    expect(buildEarlierMeetingHref('cty-a', '..')).toBeNull();
    expect(buildEarlierMeetingHref('cty-a', '.')).toBeNull();

    expect(result(ANSWER, '  cty-a  ', 'en')).toContain(`href="/cty-a/meetings/${M1}"`);
    for (const badSlug of ['', '   ', '../evil', '//evil.com', 'cty-a/../../x', 'cty-a?q=1', 'cty-a#h', 'javascript:alert(1)']) {
      expect(result(ANSWER, badSlug, 'en')).not.toContain('decision-conflict-open');
    }

    const encodedAnswer: DecisionConflictAnswer = {
      ...ANSWER,
      conflicts: [{ ...ANSWER.conflicts[0]!, earlierMeetingId: 'm1?a=1#b' }],
    };
    expect(result(encodedAnswer, 'cty-a', 'en')).toContain('href="/cty-a/meetings/m1%3Fa%3D1%23b"');
  });

  it('shows nothing for "none" (the live region says it), and the fixed words of a failure with the way on: you can still publish', () => {
    expect(result({ state: 'none', errorCode: null, conflicts: [], dropped: 0 }, 'cty-a')).toBe('');
    const failed = result({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', conflicts: [], dropped: 0 }, 'cty-a', 'en');
    expect(failed).toContain('data-testid="decision-conflict-failed"');
    expect(failed).toContain('The AI budget for this period is used up.');
    expect(result({ state: 'failed', errorCode: 'SOMETHING_ELSE', conflicts: [], dropped: 0 }, 'cty-a', 'en')).toContain('You can still publish.');
    expect(decisionConflictRunCodeOf('DECISION_CONFLICT_TIMEOUT')).toBe('DECISION_CONFLICT_TIMEOUT');
    expect(decisionConflictRunCodeOf(null)).toBe('default');
    // A reading Vy could not make is a failure with its own words, never "no conflict"; and an answer whose every point was dropped says "could not check", not "none found".
    expect(decisionConflictRunCodeOf('DECISION_CONFLICT_UNPARSABLE')).toBe('DECISION_CONFLICT_UNPARSABLE');
    expect(result({ state: 'failed', errorCode: 'DECISION_CONFLICT_UNPARSABLE', conflicts: [], dropped: 0 }, 'cty-a', 'vi')).toContain('Vy chưa kiểm tra được');
    expect(decisionConflictNoneKey(0)).toBe('none');
    expect(decisionConflictNoneKey(2)).toBe('unchecked');
  });

  it('has every word in both languages', () => {
    const keys = (o: Record<string, unknown>): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' ? [k] : keys(v as Record<string, unknown>).map((s) => `${k}.${s}`)));
    const enDc = (en as unknown as { meetings: { decisionConflict: Record<string, unknown> } }).meetings.decisionConflict;
    const viDc = (viMessages as unknown as { meetings: { decisionConflict: Record<string, unknown> } }).meetings.decisionConflict;
    expect(keys(viDc).sort()).toEqual(keys(enDc).sort());
  });
});

describe('MeetingDecisionConflict & DecisionConflictResult DOM hardening (#10351)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.checkCall.mockReset();
    rpcState.statusCall.mockReset();
    rpcState.copyCall.mockReset();
  });
  const mountedRoots: Root[] = [];

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    rpcState.client.clear();
    rpcState.checkCall.mockReset();
    rpcState.statusCall.mockReset();
    rpcState.copyCall.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function mount(initialNode: ReactNode, locale: 'en' | 'vi' = 'en') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const renderNode = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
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
    return { container, render: renderNode, unmount };
  }

  it('prevents duplicate metered Vy calls on same-tick double-click and releases the lock on settle', async () => {
    rpcState.client.setQueryData(statusKeyOf(M1), { meetingId: M1, enabled: true, reason: null });
    const first = createDeferred<DecisionConflictAnswer>();
    const second = createDeferred<DecisionConflictAnswer>();
    rpcState.checkCall.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const view = mount(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);
    await view.render();

    const runBtn = view.container.querySelector('[data-testid="decision-conflict-run"]');
    expect(runBtn).not.toBeNull();
    expect(runBtn?.type).toBe('button');
    expect(runBtn?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.checkCall).toHaveBeenCalledTimes(1);
    expect(rpcState.checkCall).toHaveBeenCalledWith({ meetingId: M1 });
    expect(view.container.querySelector('[data-testid="decision-conflict-run"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="decision-conflict-run"]')?.getAttribute('aria-busy')).toBe('true');
    expect(view.container.querySelector('[role="status"]')?.textContent).toContain(en.meetings.decisionConflict.running);

    await act(async () => {
      first.resolve(ANSWER);
      await flushMicrotasks();
    });

    const settledBtn = view.container.querySelector('[data-testid="decision-conflict-run"]');
    expect(settledBtn?.disabled).toBe(false);
    expect(settledBtn?.getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="decision-conflict-answer"]')).not.toBeNull();

    // After settle, a subsequent click starts a fresh check cleanly, and errors also release the lock.
    await act(async () => {
      clickNode(settledBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(rpcState.checkCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.reject(new Error('Network down'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-run"]')?.disabled).toBe(false);
    expect(view.container.textContent).toContain('Network down');
  });

  it('fences M1 -> M2 -> M1 round-trips and org slug switches so stale results and errors never resurrect', async () => {
    rpcState.client.setQueryData(statusKeyOf(M1), { meetingId: M1, enabled: true, reason: null });
    rpcState.client.setQueryData(statusKeyOf(M2), { meetingId: M2, enabled: true, reason: null });

    const m1First = createDeferred<DecisionConflictAnswer>();
    const m1SecondErr = createDeferred<DecisionConflictAnswer>();
    const orgBInFlight = createDeferred<DecisionConflictAnswer>();
    const orgAInFlight = createDeferred<DecisionConflictAnswer>();
    rpcState.checkCall
      .mockReturnValueOnce(m1First.promise)
      .mockReturnValueOnce(m1SecondErr.promise)
      .mockResolvedValueOnce(ANSWER)
      .mockReturnValueOnce(orgBInFlight.promise)
      .mockReturnValueOnce(orgAInFlight.promise);

    const view = mount(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);
    await view.render();

    // Start in-flight check on M1, switch M1 -> M2 -> M1 before it settles.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingDecisionConflict meetingId={M2} isRecorder slug="cty-a" />);
    expect(view.container.querySelector('[data-testid="decision-conflict-run"]')?.disabled).toBe(false);
    await view.render(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      m1First.resolve(ANSWER);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-answer"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start another check on M1, switch M1 -> M2 -> M1, then reject: stale error must not resurrect.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingDecisionConflict meetingId={M2} isRecorder slug="cty-a" />);
    await view.render(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);
    await act(async () => {
      m1SecondErr.reject(new Error('Stale M1 failure'));
      await flushMicrotasks();
    });
    expect(view.container.textContent).not.toContain('Stale M1 failure');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Complete a run in org cty-a, then switch org slug to cty-b on the same meetingId: answer clears immediately.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-open"]')?.getAttribute('href')).toBe(`/cty-a/meetings/${M1}`);

    await view.render(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-b" />);
    expect(view.container.querySelector('[data-testid="decision-conflict-answer"]')).toBeNull();

    // Start in-flight check in cty-b, switch cty-b -> cty-a -> cty-b, resolve/reject: stale org responses ignored.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-b" />);
    await act(async () => {
      orgBInFlight.resolve(ANSWER);
      orgAInFlight.reject(new Error('Cross-org stale error'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-answer"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Cross-org stale error');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('fences dismiss-while-pending and unmount so late responses never resurrect results, errors, or invalidations', async () => {
    rpcState.client.setQueryData(statusKeyOf(M1), { meetingId: M1, enabled: true, reason: null });
    const pendingAfterDismiss = createDeferred<DecisionConflictAnswer>();
    const pendingBeforeUnmount = createDeferred<DecisionConflictAnswer>();
    rpcState.checkCall
      .mockResolvedValueOnce(ANSWER)
      .mockReturnValueOnce(pendingAfterDismiss.promise)
      .mockReturnValueOnce(pendingBeforeUnmount.promise);

    const view = mount(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);
    await view.render();

    // First run completes so Dismiss button is present.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-dismiss"]')).not.toBeNull();

    // Same tick: trigger a new run and immediately click Dismiss while pending.
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      clickNode(view.container.querySelector('[data-testid="decision-conflict-dismiss"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-answer"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="decision-conflict-run"]')?.disabled).toBe(false);

    // Resolving the dismissed in-flight run does not resurrect the panel or invalidate status.
    await act(async () => {
      pendingAfterDismiss.resolve(ANSWER);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-answer"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start another run and unmount before it rejects: no state update or status invalidation occurs.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    await view.unmount();

    await act(async () => {
      pendingBeforeUnmount.reject(new Error('Late error after unmount'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates the exact decisionConflict.status query key on settle for success, AI_BUDGET_EXHAUSTED, AI_STOPPED, and errors', async () => {
    let statusCalls = 0;
    rpcState.statusCall.mockImplementation(async ({ meetingId }) => {
      statusCalls += 1;
      // After AI_STOPPED (4th check -> 5th status fetch), hide the card cleanly when AI is off/budget exhausted.
      if (meetingId === M1 && statusCalls >= 5) {
        return { meetingId, enabled: false, reason: 'off' };
      }
      return { meetingId, enabled: true, reason: null };
    });
    // Seed M2 status to verify exact: true does not invalidate other meetings.
    rpcState.client.setQueryData(statusKeyOf(M2), { meetingId: M2, enabled: true, reason: null });

    rpcState.checkCall
      .mockResolvedValueOnce(ANSWER)
      .mockResolvedValueOnce({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', conflicts: [], dropped: 0 })
      .mockRejectedValueOnce(new Error('Upstream timeout'))
      .mockResolvedValueOnce({ state: 'failed', errorCode: 'AI_STOPPED', conflicts: [], dropped: 0 });

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    const view = mount(<MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />);
    await view.render();
    expect(statusCalls).toBe(1);

    // 1. Success settle invalidates exact M1 status key.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'decisionConflict', 'status', { meetingId: M1 }],
      exact: true,
    });
    expect(statusCalls).toBe(2);

    // 2. AI_BUDGET_EXHAUSTED settle invalidates exact M1 status key.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'decisionConflict', 'status', { meetingId: M1 }],
      exact: true,
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-failed"]')).not.toBeNull();
    expect(statusCalls).toBe(3);

    // 3. Thrown error settle invalidates exact M1 status key.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'decisionConflict', 'status', { meetingId: M1 }],
      exact: true,
    });
    expect(view.container.textContent).toContain('Upstream timeout');
    expect(statusCalls).toBe(4);

    // 4. AI_STOPPED settle invalidates exact M1 status key; refreshed enabled=false hides card cleanly with zero error noise.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'decisionConflict', 'status', { meetingId: M1 }],
      exact: true,
    });
    expect(statusCalls).toBe(5);
    expect(view.container.querySelector('[data-testid="decision-conflict"]')).toBeNull();
    expect(view.container.textContent).toBe('');
    expect(rpcState.client.getQueryState(statusKeyOf(M2))?.isInvalidated).toBe(false);
  });

  it('sets explicit type="button" on Run, Dismiss, Copy, and Filter buttons so a form ancestor never submits', async () => {
    rpcState.client.setQueryData(statusKeyOf(M1), { meetingId: M1, enabled: true, reason: null });
    rpcState.checkCall.mockResolvedValueOnce(TWO_CONFLICTS_ANSWER);

    const view = mount(
      <form>
        <MeetingDecisionConflict meetingId={M1} isRecorder slug="cty-a" />
      </form>,
    );
    await view.render();

    const idleButtons = view.container.querySelectorAll('button');
    expect(idleButtons).toHaveLength(1);
    expect(idleButtons[0]?.type).toBe('button');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-run"]'));
      await flushMicrotasks();
    });

    const allButtons = view.container.querySelectorAll('button');
    expect(allButtons.length).toBeGreaterThanOrEqual(5);
    for (const btn of allButtons) {
      expect(btn.type).toBe('button');
    }
  });

  it('resets copy feedback immediately when answer or slug changes, including canceling in-flight copies', async () => {
    const pendingCopy = createDeferred<boolean>();
    rpcState.copyCall
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(pendingCopy.promise);

    const view = mount(<DecisionConflictResult answer={ANSWER} slug="cty-a" onDismiss={() => undefined} />, 'en');
    await view.render();

    // Copy on initial answer -> shows copied feedback.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-copy-status"]')?.textContent).toBe(
      en.meetings.decisionConflict.copied,
    );

    // Changing answer resets copy feedback immediately.
    await view.render(<DecisionConflictResult answer={TWO_CONFLICTS_ANSWER} slug="cty-a" onDismiss={() => undefined} />);
    expect(view.container.querySelector('[data-testid="decision-conflict-copy-status"]')?.textContent).toBe('');

    // Copy again, then change slug (keeping the same answer reference) -> copy feedback resets and href updates.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-copy-status"]')?.textContent).toBe(
      en.meetings.decisionConflict.copied,
    );

    await view.render(<DecisionConflictResult answer={TWO_CONFLICTS_ANSWER} slug="cty-b" onDismiss={() => undefined} />);
    expect(view.container.querySelector('[data-testid="decision-conflict-copy-status"]')?.textContent).toBe('');
    expect(view.container.querySelector('[data-testid="decision-conflict-open"]')?.getAttribute('href')).toBe(`/cty-b/meetings/${M1}`);

    // Start an async copy, change slug to an invalid value before copy resolves -> late copy result is ignored and link is omitted.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="decision-conflict-copy"]'));
    });
    await view.render(<DecisionConflictResult answer={TWO_CONFLICTS_ANSWER} slug="   " onDismiss={() => undefined} />);
    await act(async () => {
      pendingCopy.resolve(true);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="decision-conflict-copy-status"]')?.textContent).toBe('');
    expect(view.container.querySelector('[data-testid="decision-conflict-open"]')).toBeNull();
  });
});
