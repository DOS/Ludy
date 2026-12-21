// SPDX-License-Identifier: AGPL-3.0-only
// "Cuộc họp đã bàn đủ chưa?" (#3959, #10437), rendered on the server from the query cache and mounted in a scoped fake DOM with no network. Only the recorder of a meeting with a transcript sees the card; it lists the open items of the previous meeting
// (with AI off too) and a box for typed lines; the button is absent when AI is off and says why when it is blocked; the answer shows each agenda line as it was given, "covered" with the transcript lines it cites
// (their time and words) or "not heard", with no score, no percentage and nothing about a person; a failure shows fixed words; the typed lines are one per line, trimmed and cut. Also verifies cross-meeting reset,
// synchronous metered-Vy double-click lock, scoped invalidation, copy-kind sequencing, filter copy reset, clamped onJump, and mobile tap-target/live-region a11y.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdherenceAgenda, AdherenceAnswer, AdherenceStatus } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  checkCall: vi.fn<(input: { meetingId: string; typed: string[] }) => Promise<AdherenceAnswer>>(),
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
            const queryKey =
              meetingId && (route === 'meetings.adherence.agenda' || route === 'meetings.adherence.status')
                ? [...path, meetingId]
                : path;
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
          if (route === 'meetings.adherence.check') return client.checkCall;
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

vi.mock('../src/lib/meeting-analysis-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-analysis-workbench.ts')>();
  return {
    ...actual,
    copyAnalysisText: (text: string) => client.copyCall(text),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingAdherence, AdherenceResult, adherenceFailureKey, typedLines, typedOverflow } = await import('../src/components/meeting-adherence.tsx');

const M = '00000000-0000-4000-8000-000000000001';
const M_B = '00000000-0000-4000-8000-000000000003';
const agenda = (over: Partial<AdherenceAgenda> = {}): AdherenceAgenda => ({
  meetingId: M,
  previous: { meetingId: '00000000-0000-4000-8000-000000000002', title: 'Họp tuần 12', startedAt: '2026-11-12T02:00:00.000Z' },
  items: [{ text: 'Gửi báo giá cho khách A' }, { text: 'Chốt lịch giao hàng đợt 2' }],
  transcriptLines: 120,
  transcriptFits: true,
  ...over,
});
const status = (over: Partial<AdherenceStatus> = {}): AdherenceStatus => ({ meetingId: M, enabled: true, reason: null, estimate: { inputTokens: 30000, outputTokens: 400, cost: null }, ...over });
const render = (node: ReactNode, locale: 'vi' | 'en' = 'vi'): string => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};
const show = (data: AdherenceAgenda, st: AdherenceStatus | null, isRecorder = true, locale: 'vi' | 'en' = 'vi'): string => {
  client.current.clear();
  client.current.setQueryData(['meetings', 'adherence', 'agenda', data.meetingId], data);
  if (st) client.current.setQueryData(['meetings', 'adherence', 'status', st.meetingId], st);
  client.current.setQueryData(['ai', 'meter'], { aiOn: true, state: 'ok' });
  return render(<MeetingAdherence meetingId={data.meetingId} isRecorder={isRecorder} onJump={() => undefined} />, locale);
};

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function readTextareaValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  return node.value || ((node as unknown as { defaultValue?: string }).defaultValue ?? '') || node.textContent;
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

describe('the card', () => {
  it('shows the open items of the previous meeting, the box for typed lines and the button to the recorder of a meeting with a transcript', () => {
    const html = show(agenda(), status());
    expect(html).toContain('data-testid="meeting-adherence"');
    expect(html).toContain('Họp tuần 12');
    expect(html).toContain('Gửi báo giá cho khách A');
    expect(html).toContain('data-testid="adherence-typed"');
    expect(html).toContain('data-testid="adherence-check"');
    expect(html).not.toContain('data-testid="adherence-blocked"');
  });

  it('links the hint to the box and keeps the "more than eight lines" status in the page, empty until it applies (WCAG 3.3.2, 4.1.3; #4055)', () => {
    const html = show(agenda(), status());
    expect(html).toMatch(/<textarea[^>]*aria-describedby="adherence-typed-hint"/);
    expect(html).toMatch(/<p id="adherence-typed-hint"[^>]*>/);
    expect(html).toMatch(/<p[^>]*role="status"[^>]*data-testid="adherence-typed-overflow-status"[^>]*><\/p>/);
  });

  it('shows nothing to a reader, nothing while there is no transcript, and keeps the list (and no button) with AI off', () => {
    expect(show(agenda(), status(), false)).toBe('');
    expect(show(agenda({ transcriptLines: 0, transcriptFits: false }), status())).toBe('');
    const off = show(agenda(), status({ enabled: false, reason: 'off', estimate: null }));
    expect(off).toContain('Gửi báo giá cho khách A');
    expect(off).not.toContain('data-testid="adherence-vy"');
    expect(off).not.toContain('data-testid="adherence-check"');
  });

  it('says why the button is blocked and disables it; says a transcript that is too long cannot be checked', () => {
    const budget = show(agenda(), status({ enabled: false, reason: 'budget', estimate: null }));
    expect(budget).toContain('data-testid="adherence-blocked"');
    expect(budget).toMatch(/data-testid="adherence-check"[^>]*disabled|disabled[^>]*data-testid="adherence-check"/u);
    const long = show(agenda({ transcriptFits: false }), status());
    expect(long).toContain('data-testid="adherence-too-long"');
  });

  it('says there is nothing to check when there is no open item (the recorder can type lines), in vi and en', () => {
    const empty = agenda({ previous: null, items: [] });
    expect(show(empty, status())).toContain('data-testid="adherence-no-agenda"');
    expect(show(empty, status(), true, 'en')).toContain('There is nothing to check yet');
  });

  it('says that one check compares the first twelve points when open items were left out, and says nothing when they all fit (#7452)', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ text: `Việc còn mở số ${i + 1}` }));
    const cut = show(agenda({ items, omitted: 3 }), status());
    expect(cut).toContain('data-testid="adherence-cap-notice"');
    expect(cut).toContain('chỉ so 12 mục đầu');
    expect(show(agenda({ items, omitted: 3 }), status(), true, 'en')).toContain('compares the first 12 points only');
    // Twelve open items and nothing cut fit exactly; two fit with room.
    expect(show(agenda({ items }), status())).not.toContain('adherence-cap-notice');
    expect(show(agenda(), status())).not.toContain('adherence-cap-notice');
  });
});

describe('the answer', () => {
  const answer = (over: Partial<AdherenceAnswer> = {}): AdherenceAnswer => ({
    state: 'checked',
    errorCode: null,
    reason: null,
    dropped: 0,
    items: [
      { n: 1, text: 'Gửi báo giá cho khách A', source: 'open_item', covered: true, cites: [{ n: 4, startSeconds: 125, text: 'Báo giá khách A mình gửi chiều nay.' }] },
      { n: 2, text: 'Chốt giá gói bảo trì', source: 'typed', covered: false, cites: [] },
    ],
    ...over,
  });

  it('shows each agenda line as given with covered or not heard, and the cited transcript line with its time', () => {
    const html = render(<AdherenceResult answer={answer()} onJump={() => undefined} />);
    expect(html).toContain('data-testid="adherence-answer"');
    expect(html).toContain('data-testid="adherence-covered"');
    expect(html).toContain('data-testid="adherence-not-heard"');
    expect(html).toContain('Gửi báo giá cho khách A');
    expect(html).toContain('Chốt giá gói bảo trì');
    expect(html).toContain('>2:05<');
    expect(html).toContain('Báo giá khách A mình gửi chiều nay.');
  });

  it('carries no score, percentage or per-person figure, and says what was moved back to not heard', () => {
    const html = render(<AdherenceResult answer={answer({ dropped: 2 })} onJump={() => undefined} />);
    // The note says there is no score; what must be absent is a figure: a percentage, a "1/2" or a count of covered lines.
    expect(html).not.toMatch(/\d+\s?%|\b\d+\s?\/\s?\d+\b|đã bàn\s*:?\s*\d/iu);
    expect(html).toContain('Đã chuyển 2 mục');
  });

  it('says how many points one check left out when there were more than twelve, in vi and en, and nothing when none were (#7452)', () => {
    const cut = render(<AdherenceResult answer={answer({ omitted: 2 })} onJump={() => undefined} />);
    expect(cut).toContain('data-testid="adherence-omitted"');
    expect(cut).toContain('Còn 2 mục nữa không được so sánh');
    expect(render(<AdherenceResult answer={answer({ omitted: 2 })} onJump={() => undefined} />, 'en')).toContain('2 more points were not compared');
    expect(render(<AdherenceResult answer={answer()} onJump={() => undefined} />)).not.toContain('adherence-omitted');
  });

  it('shows the fixed words of a failure, nothing to check with its reason, and the same in English', () => {
    expect(render(<AdherenceResult answer={{ state: 'failed', errorCode: 'ADHERENCE_TIMEOUT', reason: null, items: [], dropped: 0 }} onJump={() => undefined} />)).toContain('mất quá lâu');
    expect(render(<AdherenceResult answer={{ state: 'none', errorCode: null, reason: 'too_long', items: [], dropped: 0 }} onJump={() => undefined} />)).toContain('quá dài');
    expect(render(<AdherenceResult answer={answer()} onJump={() => undefined} />, 'en')).toContain('Not heard');
    expect(adherenceFailureKey('ADHERENCE_BUSY')).toBe('ADHERENCE_BUSY');
    expect(adherenceFailureKey('SOMETHING_ELSE')).toBe('default');
    expect(adherenceFailureKey(null)).toBe('default');
  });
});

describe('typedLines', () => {
  it('takes one line per line, trimmed, with the empty ones dropped, each cut at 200 characters, at most eight', () => {
    expect(typedLines('  Giá  \n\n   \r\nLịch giao\n')).toEqual(['Giá', 'Lịch giao']);
    expect(typedLines('a'.repeat(300))[0]).toHaveLength(200);
    expect(typedLines(Array.from({ length: 12 }, (_, i) => `Mục ${i + 1}`).join('\n'))).toHaveLength(8);
    expect(typedLines('')).toEqual([]);
    // The ninth line and the rest are left out, and the box says so.
    expect(typedOverflow(Array.from({ length: 9 }, (_, i) => `Mục ${i + 1}`).join('\n'))).toBe(true);
    expect(typedOverflow(Array.from({ length: 8 }, (_, i) => `Mục ${i + 1}`).join('\n') + '\n\n')).toBe(false);
  });

  it('splits on bare CR, LS, and PS and drops zero-width/format-only lines without consuming the 8-line cap (#10437)', () => {
    expect(typedLines('Mục 1\rMục 2\u2028Mục 3\u2029Mục 4')).toEqual(['Mục 1', 'Mục 2', 'Mục 3', 'Mục 4']);
    expect(typedLines('\u200B\n\uFEFF\r\u200C\u200D\u2060\u2028  \u200B  \u2029\uFEFFChốt báo giá\u200B')).toEqual(['Chốt báo giá']);
    const eightWithInvisible = [
      '\u200B',
      '\uFEFF',
      '\u200C\u200D\u2060',
      ...Array.from({ length: 8 }, (_, i) => `Mục ${i + 1}`),
    ].join('\r');
    expect(typedLines(eightWithInvisible)).toHaveLength(8);
    expect(typedOverflow(eightWithInvisible)).toBe(false);
    expect(typedOverflow(`${eightWithInvisible}\u2028Mục 9`)).toBe(true);
    expect(typedLines(`${'\u200B'.repeat(250)}Mục hợp lệ`)).toEqual(['Mục hợp lệ']);
  });
});

describe('MeetingAdherence mounted DOM hardening (#10437)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    client.checkCall.mockReset();
    client.copyCall.mockReset();
  });

  beforeEach(() => {
    vi.useRealTimers();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi', useStrictMode = false) {
    setActiveLocale(locale);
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
      },
    };
  }

  function seedMeeting(meetingId: string, overAgenda: Partial<AdherenceAgenda> = {}, overStatus: Partial<AdherenceStatus> = {}) {
    const a = agenda({ meetingId, ...overAgenda });
    const s = status({ meetingId, ...overStatus });
    client.current.setQueryData(['meetings', 'adherence', 'agenda', meetingId], a);
    client.current.setQueryData(['meetings', 'adherence', 'status', meetingId], s);
    client.current.setQueryData(['ai', 'meter'], { aiOn: true, state: 'ok' });
  }

  const checkedAnswer = (text: string, citeText: string, startSeconds = 125): AdherenceAnswer => ({
    state: 'checked',
    errorCode: null,
    reason: null,
    dropped: 0,
    items: [
      { n: 1, text, source: 'open_item', covered: true, cites: [{ n: 4, startSeconds, text: citeText }] },
      { n: 2, text: 'Chốt giá gói bảo trì', source: 'typed', covered: false, cites: [] },
    ],
  });

  it('resets typed agenda lines and isolates private check results and errors across meetingId switches (even when typed is empty)', async () => {
    seedMeeting(M);
    seedMeeting(M_B, { previous: null, items: [{ text: 'Việc của cuộc họp B' }] });

    client.checkCall
      .mockResolvedValueOnce(checkedAnswer('Báo giá bí mật cuộc họp A', 'Trích dẫn riêng tư của cuộc họp A'))
      .mockRejectedValueOnce(new Error('Lỗi riêng cuộc họp A'));

    const view = mount(<MeetingAdherence meetingId={M} isRecorder onJump={() => undefined} />);
    await view.render();

    // Run check on Meeting A with empty typed box -> shows Meeting A's private transcript citation.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="adherence-check"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="adherence-answer"]')?.textContent).toContain('Trích dẫn riêng tư của cuộc họp A');

    // Switch directly to Meeting B while typed is empty -> Meeting A's private answer must never bleed onto Meeting B.
    await view.render(<MeetingAdherence meetingId={M_B} isRecorder onJump={() => undefined} />);
    expect(view.container.querySelector('[data-testid="adherence-answer"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Trích dẫn riêng tư của cuộc họp A');
    expect(view.container.textContent).toContain('Việc của cuộc họp B');

    // Type agenda lines on Meeting B, then switch back to Meeting A -> typed text resets cleanly.
    await act(async () => {
      setFieldValue(view.container.querySelector('[data-testid="adherence-typed"]')!, 'Mục riêng cuộc họp B');
    });
    expect(readTextareaValue(view.container.querySelector('[data-testid="adherence-typed"]'))).toBe('Mục riêng cuộc họp B');

    await view.render(<MeetingAdherence meetingId={M} isRecorder onJump={() => undefined} />);
    expect(readTextareaValue(view.container.querySelector('[data-testid="adherence-typed"]'))).toBe('');

    // Trigger error on Meeting A with empty typed box, then switch to Meeting B -> error must not bleed.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="adherence-check"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="adherence-error"]')?.textContent).toContain('Lỗi riêng cuộc họp A');

    await view.render(<MeetingAdherence meetingId={M_B} isRecorder onJump={() => undefined} />);
    expect(view.container.querySelector('[data-testid="adherence-error"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Lỗi riêng cuộc họp A');
  });

  it('drops stale in-flight completions and skips invalidation after switching meetingId or unmounting', async () => {
    seedMeeting(M);
    seedMeeting(M_B, { previous: null, items: [{ text: 'Việc cuộc họp B' }] });

    const meetingADeferred = createDeferred<AdherenceAnswer>();
    const unmountDeferred = createDeferred<AdherenceAnswer>();
    client.checkCall
      .mockReturnValueOnce(meetingADeferred.promise)
      .mockReturnValueOnce(unmountDeferred.promise);

    const view = mount(<MeetingAdherence meetingId={M} isRecorder onJump={() => undefined} />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="adherence-check"]'));
      await flushMicrotasks();
    });

    // Switch to Meeting B before Meeting A resolves.
    await view.render(<MeetingAdherence meetingId={M_B} isRecorder onJump={() => undefined} />);
    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');

    await act(async () => {
      meetingADeferred.resolve(checkedAnswer('Rò rỉ cuộc họp A', 'Lời thoại mật cuộc họp A'));
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="adherence-answer"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Lời thoại mật cuộc họp A');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start run on Meeting B, unmount before rejection -> no state update or invalidation.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="adherence-check"]'));
      await flushMicrotasks();
    });
    await view.unmount();

    await act(async () => {
      unmountDeferred.reject(new Error('Late unmount failure'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('enforces synchronous double-click lock under StrictMode, invalidates only adherence.status + ai.meter, clamps tokens, and preserves mobile a11y/live-region roles', async () => {
    // Verify non-finite/negative token estimates clamp to 0 instead of NaN or negative numbers.
    const clampedHtml = show(agenda(), status({ estimate: { inputTokens: -50, outputTokens: Number.NaN, cost: null } }));
    expect(clampedHtml).not.toContain('NaN');
    expect(clampedHtml).not.toContain('-50 token');
    expect(clampedHtml).toContain(viMessages.meetings.adherence.estimateTokens.replace('{tokens}', '0'));

    seedMeeting(M);
    const run1 = createDeferred<AdherenceAnswer>();
    const run2 = createDeferred<AdherenceAnswer>();
    client.checkCall
      .mockReturnValueOnce(run1.promise)
      .mockReturnValueOnce(run2.promise);

    const view = mount(<MeetingAdherence meetingId={M} isRecorder onJump={() => undefined} />, 'vi', true);
    await view.render();

    const checkBtn = view.container.querySelector('[data-testid="adherence-check"]')!;
    expect(checkBtn.className).toContain('max-md:min-h-11');

    // Fire two synchronous clicks before React re-renders disabled state -> at most 1 RPC.
    await act(async () => {
      clickNode(checkBtn);
      clickNode(checkBtn);
      await flushMicrotasks();
    });

    expect(client.checkCall).toHaveBeenCalledTimes(1);
    expect(checkBtn.disabled).toBe(true);

    // Loading status has role="status" inside polite live region.
    const runningEl = view.container.querySelector('[data-testid="adherence-running"]');
    expect(runningEl?.getAttribute('role')).toBe('status');
    expect(runningEl?.parentElement?.getAttribute('aria-live')).toBe('polite');

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    await act(async () => {
      run1.resolve(checkedAnswer('Gửi báo giá cho khách A', 'Báo giá khách A gửi chiều nay.'));
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="adherence-answer"]')).not.toBeNull();
    expect(checkBtn.disabled).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenNthCalledWith(1, { queryKey: ['meetings', 'adherence', 'status', M] });
    expect(invalidateSpy).toHaveBeenNthCalledWith(2, { queryKey: ['ai', 'meter'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['meetings'] });

    // Second run fails -> renders role="alert" outside aria-live="polite", still invalidates strictly status + ai.meter, and releases lock.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(checkBtn);
      await flushMicrotasks();
    });
    await act(async () => {
      run2.reject(new Error('Hết hạn mức AI'));
      await flushMicrotasks();
    });

    const errorWrapper = view.container.querySelector('[data-testid="adherence-error"]');
    const alertEl = errorWrapper?.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain('Hết hạn mức AI');
    expect(errorWrapper?.parentElement?.getAttribute('aria-live')).toBeNull();
    expect(checkBtn.disabled).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenNthCalledWith(1, { queryKey: ['meetings', 'adherence', 'status', M] });
    expect(invalidateSpy).toHaveBeenNthCalledWith(2, { queryKey: ['ai', 'meter'] });
  });

  it('orders out-of-order copy actions monotonically, resets copy feedback on filter change, and clamps onJump seconds to non-negative integers', async () => {
    const copy1 = createDeferred<boolean>();
    const copy2 = createDeferred<boolean>();
    const copy3 = createDeferred<boolean>();
    client.copyCall
      .mockReturnValueOnce(copy1.promise)
      .mockReturnValueOnce(copy2.promise)
      .mockReturnValueOnce(copy3.promise);

    const jumped: number[] = [];
    const mixedAnswer: AdherenceAnswer = {
      state: 'checked',
      errorCode: null,
      reason: null,
      dropped: 0,
      items: [
        {
          n: 1,
          text: 'Chốt tiến độ bàn giao',
          source: 'open_item',
          covered: true,
          cites: [
            { n: 1, startSeconds: 125.9, text: 'Bàn giao lúc 2 phút.' },
            { n: 2, startSeconds: -10, text: 'Mốc thời gian âm.' },
            { n: 3, startSeconds: Number.NaN, text: 'Mốc thời gian không hợp lệ.' },
            { n: 4, startSeconds: Number.POSITIVE_INFINITY, text: 'Mốc thời gian vô cực.' },
          ],
        },
        { n: 2, text: 'Chốt gói bảo trì', source: 'typed', covered: false, cites: [] },
      ],
    };

    const view = mount(<AdherenceResult answer={mixedAnswer} onJump={(seconds) => jumped.push(seconds)} />);
    await view.render();

    // Non-finite and negative jump seconds clamp to 0; fractional positive floors cleanly; no NaN in rendered clock.
    const citeButtons = view.container.querySelectorAll('ul').flatMap((ul) => ul.querySelectorAll('button'));
    expect(citeButtons).toHaveLength(4);
    expect(view.container.textContent).not.toContain('NaN');
    await act(async () => {
      for (const btn of citeButtons) {
        clickNode(btn);
      }
    });
    expect(jumped).toEqual([125, 0, 0, 0]);

    // Click Copy report (seq 1, slow), then Copy uncovered (seq 2, fast), resolve seq 2 first, then seq 1 late -> stays copiedUncovered.
    const copyReportBtn = view.container.querySelector('[data-testid="adherence-copy-report"]');
    const copyUncoveredBtn = view.container.querySelector('[data-testid="adherence-copy-uncovered"]');
    await act(async () => {
      clickNode(copyReportBtn);
      clickNode(copyUncoveredBtn);
      await flushMicrotasks();
    });

    await act(async () => {
      copy2.resolve(true);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="adherence-copy-status"]')?.textContent).toBe(
      viMessages.meetings.adherence.workbench.copiedUncovered,
    );

    // Click Copy report again (seq 3, pending), then resolve stale seq 1 -> must NOT prematurely flip label to copiedReport.
    await act(async () => {
      clickNode(copyReportBtn);
      await flushMicrotasks();
    });
    await act(async () => {
      copy1.resolve(true);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="adherence-copy-status"]')?.textContent).toBe(
      viMessages.meetings.adherence.workbench.copiedUncovered,
    );

    // Resolve seq 3 -> now updates cleanly to copiedReport.
    await act(async () => {
      copy3.resolve(true);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="adherence-copy-status"]')?.textContent).toBe(
      viMessages.meetings.adherence.workbench.copiedReport,
    );

    // Switching filter clears copy feedback status immediately.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="adherence-filter-notHeard"]'));
    });
    expect(view.container.querySelector('[data-testid="adherence-copy-status"]')?.textContent).toBe('');
  });
});
