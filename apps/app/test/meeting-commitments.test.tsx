// SPDX-License-Identifier: AGPL-3.0-only
// "Ai cam kết làm gì" on a meeting's page (#3954, #10403): SSR and mounted DOM tests verifying visibility gates,
// plain-text speaker grouping, WCAG phone tap targets, cross-meeting isolation and epoch fencing across M1 -> M2 -> M1
// and unmount, scope resets on recorder/transcript/AI-enabled changes, synchronous double-click lock, stale-answer
// clearing on restart/failure with polite alert region, finite seek timestamp guarding, copy feedback reset on filter
// changes, empty plain-text copy guard, and status query staleTime + refetchOnWindowFocus: false.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitmentsAnswer } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  listCalls: [] as Array<{ meetingId: string }>,
  listImpl: null as ((input: { meetingId: string }) => Promise<CommitmentsAnswer>) | null,
  statusByMeeting: {} as Record<string, { meetingId: string; enabled: boolean; reason: string | null }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            const queryKey = meetingId !== undefined ? [...path, { meetingId }] : path;
            return {
              queryKey,
              queryFn: () => {
                if (meetingId !== undefined && Object.hasOwn(state.statusByMeeting, meetingId)) {
                  return Promise.resolve(state.statusByMeeting[meetingId]);
                }
                const cached = state.client.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'call') {
          return (input: { meetingId: string }) => {
            if (path.join('.') === 'meetings.commitments.list') {
              state.listCalls.push(input);
              if (state.listImpl) return state.listImpl(input);
            }
            return Promise.reject(new Error(`unexpected rpc call: ${path.join('.')}`));
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

// Install the scoped DOM before loading react-dom/client so React 19 enables event handling on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingCommitments, CommitmentsResult, commitmentsRunCodeOf } = await import('../src/components/meeting-commitments.tsx');

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

const gate = (enabled: boolean | null, props: { isRecorder: boolean; hasTranscript: boolean }, locale: 'en' | 'vi' = 'vi') => {
  state.client.clear();
  if (enabled !== null) {
    state.client.setQueryData(['meetings', 'commitments', 'status', { meetingId: 'm1' }], {
      meetingId: 'm1',
      enabled,
      reason: enabled ? null : 'off',
    });
  }
  return wrap(<MeetingCommitments meetingId="m1" onJump={() => undefined} {...props} />, locale);
};

const answer = (over: Partial<CommitmentsAnswer>): CommitmentsAnswer => ({ state: 'listed', errorCode: null, speakers: [], dropped: 0, ...over });
const result = (a: CommitmentsAnswer, locale: 'en' | 'vi' = 'vi') => wrap(<CommitmentsResult answer={a} onJump={() => undefined} />, locale);

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

describe('who sees the card', () => {
  it('shows the card to the recorder of a meeting with a transcript when AI is on, in both languages', () => {
    const props = { isRecorder: true, hasTranscript: true };
    const viHtml = gate(true, props);
    expect(viHtml).toContain('Ai cam kết làm gì');
    expect(viHtml).toContain('Liệt kê cam kết');
    expect(gate(true, props, 'en')).toContain('Who committed to what');
    expect(viHtml).toContain('data-testid="commitments-run"');
    const runBtnTag = viHtml.match(/<button[^>]*data-testid="commitments-run"[^>]*>/)?.[0] ?? '';
    expect(runBtnTag).toContain('type="button"');
  });
  it('shows nothing when AI is off, to a reader, with no transcript, or before the status is known', () => {
    expect(gate(false, { isRecorder: true, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: false, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: true, hasTranscript: false })).toBe('');
    expect(gate(null, { isRecorder: true, hasTranscript: true })).toBe('');
  });
});

describe('the answer', () => {
  const SPEAKERS = [
    { label: 'Lan', lines: [{ kind: 'decision' as const, text: 'Giữ giá cũ.', seconds: 65 }] },
    { label: '<b>Nam</b>', lines: [{ kind: 'commitment' as const, text: 'Gửi <i>báo giá</i> trước thứ sáu.', seconds: 3725 }, { kind: 'commitment' as const, text: 'Báo lại khách.', seconds: 90 }] },
  ];
  it('groups the lines by speaker as plain text, each with the time of its transcript line as a way to open it', () => {
    const html = result(answer({ speakers: SPEAKERS, dropped: 2 }));
    expect([...html.matchAll(/data-testid="commitments-speaker"/g)]).toHaveLength(2);
    expect([...html.matchAll(/data-testid="commitments-line"/g)]).toHaveLength(3);
    expect([...html.matchAll(/data-testid="commitments-jump"/g)]).toHaveLength(3);
    expect(html).toContain('1:05');
    expect(html).toContain('1:02:05');
    expect(html).toContain('Sẽ làm');
    expect(html).toContain('Đã quyết');
    // Markup in a speaker label or a line stays text.
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('&lt;b&gt;Nam&lt;/b&gt;');
    expect(html).toContain('Đã bỏ 2 dòng');
    expect(html).toContain('không được lưu');
  });
  it('names each time button by what it does and keeps the visible time in the name, at a size a finger can hit (WCAG 2.5.3, 2.5.8; #4055)', () => {
    const html = result(answer({ speakers: SPEAKERS }), 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="commitments-jump"[^>]*>([^<]*)<\/button>/g)];
    expect(buttons).toHaveLength(3);
    for (const [tag, time] of buttons) {
      expect(tag).toContain(`aria-label="Open the transcript at ${time}"`);
      expect(tag).toContain('min-h-6');
      expect(tag).toContain('max-md:min-h-11');
      expect(tag).toContain('max-md:min-w-11');
    }
  });
  it('has the words that announce how many lines came for how many people, in both languages', () => {
    expect(en.meetings.commitments.found).toContain('plural');
    expect(viMessages.meetings.commitments.found).toBe('{lines, plural, other {# dòng}} của {speakers, plural, other {# người}}');
  });
  it('has nothing on it that saves, shares or makes a task: the only buttons open the transcript', () => {
    const html = result(answer({ speakers: SPEAKERS }), 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(buttons)).toEqual(new Set(['commitments-jump']));
    expect(html).toContain('Will do');
    expect(html).toContain('Decided');
  });
  it('says "no suggestion" for an empty answer, in both languages', () => {
    expect(result(answer({ state: 'none' }))).toContain('chưa có gợi ý');
    expect(result(answer({ state: 'none' }), 'en')).toContain('No suggestion this time');
  });
  it('words a failure by its fixed code, and any other code in general words', () => {
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }))).toContain('Ngân sách AI');
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }), 'en')).toContain('The AI budget for this period is used up.');
    expect(result(answer({ state: 'failed', errorCode: 'SOMETHING_ELSE' }), 'en')).toContain('Try again in a few minutes');
    expect(commitmentsRunCodeOf(null)).toBe('default');
    expect(commitmentsRunCodeOf('COMMITMENTS_TIMEOUT')).toBe('COMMITMENTS_TIMEOUT');
  });
});

describe('MeetingCommitments hardening (#10403)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.listCalls.length = 0;
    state.listImpl = null;
    state.statusByMeeting = {};
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    state.client.clear();
    state.listCalls.length = 0;
    state.listImpl = null;
    state.statusByMeeting = {};
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function seedStatus(meetingId: string, enabled = true) {
    const payload = { meetingId, enabled, reason: enabled ? null : 'off' };
    state.statusByMeeting[meetingId] = payload;
    state.client.setQueryData(['meetings', 'commitments', 'status', { meetingId }], payload);
  }

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  const M1_ANSWER = answer({
    speakers: [
      {
        label: 'Lan',
        lines: [
          { kind: 'decision', text: 'Chốt giá bí mật của cuộc họp M1.', seconds: 65 },
          { kind: 'commitment', text: 'Gửi hợp đồng M1 trước thứ Sáu.', seconds: 125 },
        ],
      },
      {
        label: 'Nam',
        lines: [{ kind: 'commitment', text: 'Cập nhật lịch giao hàng M1.', seconds: 3725 }],
      },
    ],
  });

  const M2_ANSWER = answer({
    speakers: [{ label: 'Minh', lines: [{ kind: 'decision', text: 'Nội dung riêng cuộc họp M2.', seconds: 30 }] }],
  });

  it('configures staleTime and refetchOnWindowFocus: false on commitments.status and uses explicit type="button" on run button', async () => {
    seedStatus('m1', true);
    const { container, render } = mount(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await render();

    const statusQuery = state.client.getQueryCache().find({ queryKey: ['meetings', 'commitments', 'status', { meetingId: 'm1' }] });
    expect(statusQuery).toBeDefined();
    expect(statusQuery!.observers.length).toBeGreaterThan(0);
    expect(statusQuery!.observers.every((obs) => obs.options.staleTime === 5 * 60_000 && obs.options.refetchOnWindowFocus === false)).toBe(true);

    const runBtn = container.querySelector('[data-testid="commitments-run"]');
    expect(runBtn?.getAttribute('type')).toBe('button');
  });

  it('isolates settled commitments across meetings and drops stale in-flight responses across M1 -> M2 -> M1 and unmount', async () => {
    seedStatus('m1', true);
    seedStatus('m2', true);

    const settledFirst = createDeferred<CommitmentsAnswer>();
    const staleM1 = createDeferred<CommitmentsAnswer>();
    const unmountRun = createDeferred<CommitmentsAnswer>();
    const queue = [settledFirst.promise, staleM1.promise, unmountRun.promise];
    state.listImpl = () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra run');
      return next;
    };

    const { container, render, unmount } = mount(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await render();

    // Complete a run on M1 and confirm M1 private text renders.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    await act(async () => {
      settledFirst.resolve(M1_ANSWER);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Chốt giá bí mật của cuộc họp M1.');

    // Switching to M2 clears M1's private commitments immediately.
    await render(<MeetingCommitments meetingId="m2" isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Chốt giá bí mật của cuộc họp M1.');

    // Switch back to M1, start a run, then navigate M1 -> M2 -> M1 before staleM1 settles.
    await render(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    expect(state.listCalls.map((c) => c.meetingId)).toEqual(['m1', 'm1']);

    await render(<MeetingCommitments meetingId="m2" isRecorder hasTranscript onJump={() => undefined} />);
    await render(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);

    // Stale M1 response resolving now must be dropped and never leak into the remounted M1 instance.
    await act(async () => {
      staleM1.resolve(M1_ANSWER);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Chốt giá bí mật của cuộc họp M1.');

    // Start another run and unmount before it settles: resolving after unmount must stay clean.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    await unmount();
    await act(async () => {
      unmountRun.resolve(M2_ANSWER);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();
  });

  it('resets settled state and fences in-flight runs when isRecorder, hasTranscript, or status.enabled changes', async () => {
    seedStatus('m1', true);
    const run1 = createDeferred<CommitmentsAnswer>();
    const run2 = createDeferred<CommitmentsAnswer>();
    const queue = [run1.promise, run2.promise];
    state.listImpl = () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra run');
      return next;
    };

    const { container, render } = mount(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await render();

    // Settle a run so M1 commitments are visible.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    await act(async () => {
      run1.resolve(M1_ANSWER);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Chốt giá bí mật của cuộc họp M1.');

    // Flip hasTranscript false -> true: card hides and returns clean without stale commitments.
    await render(<MeetingCommitments meetingId="m1" isRecorder hasTranscript={false} onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="meeting-commitments"]')).toBeNull();
    await render(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="meeting-commitments"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();

    // Start an in-flight run, then toggle status.enabled false -> true (AI off then back on):
    // stale in-flight response must be dropped by epoch fencing.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    await act(async () => {
      seedStatus('m1', false);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-commitments"]')).toBeNull();

    await act(async () => {
      seedStatus('m1', true);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-commitments"]')).not.toBeNull();

    await act(async () => {
      run2.resolve(M1_ANSWER);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();

    // Flip isRecorder false -> true: stays clean.
    await render(<MeetingCommitments meetingId="m1" isRecorder={false} hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="meeting-commitments"]')).toBeNull();
    await render(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();
  });

  it('prevents same-tick duplicate paid runs with synchronous inFlightRef lock and releases the lock on settle', async () => {
    seedStatus('m1', true);
    const first = createDeferred<CommitmentsAnswer>();
    const second = createDeferred<CommitmentsAnswer>();
    const queue = [first.promise, second.promise];
    state.listImpl = () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra run');
      return next;
    };

    const { container, render } = mount(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await render();

    const runBtn = container.querySelector('[data-testid="commitments-run"]');
    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    expect(state.listCalls).toEqual([{ meetingId: 'm1' }]);

    // Settle first run with an error so we also verify lock release on failure.
    await act(async () => {
      first.reject(new Error('temporary outage'));
      await flushMicrotasks();
    });

    // Lock is now released: a subsequent click starts a second run.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    expect(state.listCalls).toEqual([{ meetingId: 'm1' }, { meetingId: 'm1' }]);

    await act(async () => {
      second.resolve(M1_ANSWER);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Chốt giá bí mật của cuộc họp M1.');
  });

  it('clears stale commitments on restart so a failed restart shows only the polite alert banner and never stale lines', async () => {
    seedStatus('m1', true);
    const first = createDeferred<CommitmentsAnswer>();
    const restart = createDeferred<CommitmentsAnswer>();
    const recovery = createDeferred<CommitmentsAnswer>();
    const queue = [first.promise, restart.promise, recovery.promise];
    state.listImpl = () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra run');
      return next;
    };

    const { container, render } = mount(<MeetingCommitments meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await render();

    // First run succeeds and shows M1 commitments.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    await act(async () => {
      first.resolve(M1_ANSWER);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="commitments-answer"]')).not.toBeNull();
    expect(container.querySelector('[data-commitments-copy="true"]')).not.toBeNull();

    // Restart clears stale commitments immediately in onMutate before settling.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();
    expect(container.querySelector('[data-commitments-copy="true"]')).toBeNull();

    // Restart fails: error banner renders in polite live region with role="alert", and stale commitments stay gone.
    await act(async () => {
      restart.reject(new Error('Vy tạm bận'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="commitments-answer"]')).toBeNull();
    expect(container.querySelector('[data-commitments-copy="true"]')).toBeNull();
    const errorRegion = container.querySelector('[data-testid="commitments-run-error"]');
    expect(errorRegion?.getAttribute('aria-live')).toBe('polite');
    const alertNode = errorRegion?.querySelector('[role="alert"]');
    expect(alertNode?.textContent).toContain('Vy tạm bận');

    // Recovery run clears error banner and displays new commitments.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="commitments-run"]'));
    });
    expect(container.querySelector('[data-testid="commitments-run-error"]')?.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      recovery.resolve(M2_ANSWER);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Nội dung riêng cuộc họp M2.');
  });

  it('guards non-finite and negative seek timestamps and exposes 44x44px mobile tap target classes on jump buttons', async () => {
    const jumps: Array<{ seconds: number; speaker?: string | undefined }> = [];
    const malformed = answer({
      speakers: [
        {
          label: 'Lan',
          lines: [
            { kind: 'commitment', text: 'Mốc âm cần chặn.', seconds: -12 },
            { kind: 'decision', text: 'Mốc lẻ cần làm tròn xuống.', seconds: 65.9 },
            { kind: 'commitment', text: 'Mốc NaN cần chặn.', seconds: Number.NaN },
            { kind: 'decision', text: 'Mốc vô cực cần chặn.', seconds: Number.POSITIVE_INFINITY },
          ],
        },
      ],
    });

    const { container, render } = mount(
      <CommitmentsResult answer={malformed} onJump={(seconds, speaker) => jumps.push({ seconds, speaker })} />,
      'vi',
    );
    await render();

    const jumpButtons = container.querySelectorAll('[data-testid="commitments-jump"]');
    expect(jumpButtons).toHaveLength(4);
    expect(jumpButtons.map((btn) => btn.textContent)).toEqual(['0:00', '1:05', '0:00', '0:00']);
    for (const btn of jumpButtons) {
      expect(btn.className).toContain('max-md:min-h-11');
      expect(btn.className).toContain('max-md:min-w-11');
    }

    await act(async () => {
      for (const btn of jumpButtons) {
        clickNode(btn);
      }
    });
    expect(jumps).toEqual([
      { seconds: 0, speaker: 'Lan' },
      { seconds: 65, speaker: 'Lan' },
      { seconds: 0, speaker: 'Lan' },
      { seconds: 0, speaker: 'Lan' },
    ]);
  });

  it('resets copy feedback on kind and speaker filter changes, drops stale in-flight copies, and skips empty plainText copy', async () => {
    const firstCopy = createDeferred<void>();
    const writeText = vi
      .fn(async (_text: string): Promise<void> => undefined)
      .mockImplementationOnce(() => firstCopy.promise);
    stubClipboard(writeText);

    const { container, render } = mount(<CommitmentsResult answer={M1_ANSWER} onJump={() => undefined} />, 'vi');
    await render();

    const copyBtn = container.querySelector('[data-commitments-copy="true"]');
    const actionBtn = container.querySelector('[data-commitments-filter="action"]');
    const allKindBtn = container.querySelector('[data-commitments-filter="all"]');
    const namBtn = container.querySelector('[data-commitments-speaker="Nam"]');
    const status = () => container.querySelector('[data-testid="commitments-copy-status"]')?.textContent ?? '';

    // Start async copy, switch kind filter before clipboard resolves -> stale copy feedback must be ignored.
    await act(async () => {
      clickNode(copyBtn);
    });
    await act(async () => {
      clickNode(actionBtn);
    });
    await act(async () => {
      firstCopy.resolve();
      await flushMicrotasks();
    });
    expect(status()).toBe('');

    // Copy on 'action' filter -> shows copied status.
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(status()).toBe(viMessages.meetings.commitments.workbench.copied);

    // Switch kind filter to 'all' -> copy status resets immediately, and switching back to 'action' stays reset.
    await act(async () => {
      clickNode(allKindBtn);
    });
    expect(status()).toBe('');
    await act(async () => {
      clickNode(actionBtn);
    });
    expect(status()).toBe('');

    // Copy again, then switch speaker filter -> copy status resets immediately.
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(status()).toBe(viMessages.meetings.commitments.workbench.copied);
    await act(async () => {
      clickNode(namBtn);
    });
    expect(status()).toBe('');

    // Empty formatted plainText (line containing only UUID + bidi control characters) must not invoke clipboard copy.
    const emptyTextAnswer = answer({
      speakers: [
        {
          label: 'Lan',
          lines: [{ kind: 'commitment', text: '\u202E00000000-0000-4000-8000-000000000001', seconds: 10 }],
        },
      ],
    });
    const emptyWriteText = vi.fn(async (_text: string) => undefined);
    stubClipboard(emptyWriteText);
    await render(<CommitmentsResult answer={emptyTextAnswer} onJump={() => undefined} />);
    await act(async () => {
      clickNode(container.querySelector('[data-commitments-copy="true"]'));
      await flushMicrotasks();
    });
    expect(emptyWriteText).not.toHaveBeenCalled();
    expect(status()).toBe('');
  });
});
