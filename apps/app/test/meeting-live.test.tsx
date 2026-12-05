// SPDX-License-Identifier: AGPL-3.0-only
// The live pane of a meeting being recorded (L4a-2, #3110): hidden unless opted in and the recorder, the lines in order, the budget and kill-switch notices (each
// saying the recording continues), the buttons per state, and a ticker that never overlaps itself. Rendered on the server from the query cache, with no network.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveStatus, LiveStatusInput } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  liveStatusCalls: [] as LiveStatusInput[],
  liveStatusHandler: null as null | ((input: LiveStatusInput, options?: { signal?: AbortSignal }) => Promise<LiveStatus>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts?: { input?: Record<string, unknown> }) => ({ queryKey: opts?.input ? [...path, opts.input] : path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'call') {
          return async (input: unknown, options?: { signal?: AbortSignal }) => {
            if (path.join('.') === 'meetings.liveStatus') {
              const typed = input as LiveStatusInput;
              state.liveStatusCalls.push(typed);
              if (!state.liveStatusHandler) throw new Error('missing liveStatusHandler');
              return state.liveStatusHandler(typed, options);
            }
            return null;
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String, assembleLivePieces: vi.fn() };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { MeetingLive, assembleView, createTickGate, liveActive, liveNotice, mergeLiveLines } = await import('../src/components/meeting-live.tsx');

const status = (over: Partial<LiveStatus> = {}): LiveStatus => ({
  meetingId: 'm1',
  optedIn: true,
  enabled: true,
  state: 'running',
  runId: 'r1',
  errorCode: null,
  lines: [],
  notesUpdatedAt: null,
  assemble: { available: false, reason: 'no_pieces', pieces: 0, missing: [] },
  ...over,
});

function render(s: LiveStatus, props: { liveNotes?: boolean; isRecorder?: boolean } = {}, locale: 'en' | 'vi' = 'vi') {
  state.client.setQueryData(['meetings', 'liveStatus', { meetingId: 'm1' }], s);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingLive meetingId="m1" liveNotes={props.liveNotes ?? true} isRecorder={props.isRecorder ?? true} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingLive', () => {
  it('renders nothing when not opted in or not the recorder', () => {
    expect(render(status(), { liveNotes: false })).toBe('');
    expect(render(status(), { isRecorder: false })).toBe('');
  });

  it('shows the heading, the draft note and the lines in order', () => {
    const html = render(
      status({
        lines: [
          { id: 'a', seq: 0, startSeconds: 0, endSeconds: 5, text: 'Xin chào' },
          { id: 'b', seq: 1, startSeconds: 65, endSeconds: 70, text: 'Tiếp theo' },
        ],
      }),
    );
    expect(html).toContain('Bản nháp trực tiếp');
    expect(html).toContain('thay thế');
    // The tick runs from this page: the pane says live notes run only while it is open.
    expect(html).toContain('Ghi chú trực tiếp chỉ chạy khi trang này đang mở.');
    expect(html.indexOf('Xin chào')).toBeGreaterThan(-1);
    expect(html.indexOf('Xin chào')).toBeLessThan(html.indexOf('Tiếp theo'));
    expect(html).toContain('1:05');
  });

  it('offers Start when off, Stop and Update now while running', () => {
    const off = render(status({ state: 'off', runId: null }));
    expect(off).toContain('Bắt đầu ghi chú trực tiếp');
    expect(off).not.toContain('>Dừng<');
    const running = render(status());
    expect(running).toContain('Cập nhật ghi chú ngay');
    expect(running).toContain('>Dừng<');
    expect(running).not.toContain('Bắt đầu ghi chú trực tiếp');
    expect(render(status({ state: 'stopped' }))).not.toContain('Cập nhật ghi chú ngay');
  });

  it('says the deployment cannot transcribe, and that recording continues', () => {
    const html = render(status({ enabled: false, state: 'off', runId: null }));
    expect(html).toContain('Bản ghi này không phiên âm được ở máy chủ của bạn.');
    expect(html).toContain('Việc ghi âm vẫn tiếp tục.');
    expect(html).not.toContain('Bắt đầu ghi chú trực tiếp');
  });

  it('names the budget and the kill switch, each saying recording continues', () => {
    const budget = render(status({ state: 'stopped', errorCode: 'AI_BUDGET_EXHAUSTED' }));
    expect(budget).toContain('Chờ ngân sách AI');
    expect(budget).toContain('Việc ghi âm vẫn tiếp tục.');
    const killed = render(status({ state: 'stopped', errorCode: 'AI_STOPPED' }));
    expect(killed).toContain('AI đang tạm dừng');
    expect(killed).toContain('Việc ghi âm vẫn tiếp tục.');
    const other = render(status({ state: 'stopped', errorCode: 'RUN_FAILED' }));
    expect(other).toContain('Ghi chú trực tiếp đã dừng.');
    expect(other).toContain(viMessages.meetings.live.codes.default);
    expect(other).not.toContain('RUN_FAILED');
    expect(other).toContain('Việc ghi âm vẫn tiếp tục.');
    const timeoutEn = render(status({ state: 'stopped', errorCode: 'TRANSCRIBE_TIMEOUT' }), {}, 'en');
    expect(timeoutEn).toContain(en.meetings.live.codes.TRANSCRIBE_TIMEOUT);
    expect(timeoutEn).not.toContain('TRANSCRIBE_TIMEOUT');
    expect(render(status({ state: 'stopped', errorCode: 'AI_STOPPED' }), {}, 'en')).toContain('The recording itself continues.');
  });

  it('shows no notice while healthy', () => {
    expect(render(status())).not.toContain('live-notice');
    expect(liveNotice(status())).toBeNull();
  });
});

describe('liveActive', () => {
  it('polls only while running or waiting on an enabled deployment', () => {
    expect(liveActive(status({ state: 'running' }))).toBe(true);
    expect(liveActive(status({ state: 'waiting' }))).toBe(true);
    expect(liveActive(status({ state: 'off' }))).toBe(false);
    expect(liveActive(status({ state: 'stopped' }))).toBe(false);
    expect(liveActive(status({ enabled: false }))).toBe(false);
  });
});

describe('the recording that was not uploaded (#3126)', () => {
  const assemble = (over: Partial<LiveStatus['assemble']>): LiveStatus['assemble'] => ({ available: false, reason: 'no_pieces', pieces: 0, missing: [], ...over });

  it('offers the click with the piece count, the late-upload rule and the gaps', () => {
    const html = render(status({ state: 'stopped', assemble: assemble({ available: true, reason: null, pieces: 12, missing: [3, 7] }) }));
    expect(html).toContain('live-assemble');
    expect(html).toContain('Ghép bản ghi từ các đoạn trực tiếp');
    expect(html).toContain('12 đoạn');
    expect(html).toContain('Thiếu 2 đoạn (số 3, 7)');
    expect(html).toContain('bản đến muộn bị từ chối');
    expect(render(status({ assemble: assemble({ available: true, reason: null, pieces: 3 }) }))).not.toContain('live-assemble-gaps');
  });

  it('says why the pieces cannot be joined yet or at all, and shows nothing when there is nothing to join', () => {
    // While the final recording may still arrive (during the meeting and until the longest recording time has passed) the box is not shown at all.
    expect(render(status({ assemble: assemble({ reason: 'still_recording', pieces: 4 }) }))).not.toContain('live-assemble');
    expect(render(status({ assemble: assemble({ reason: 'first_piece_missing', pieces: 4, missing: [0] }) }))).toContain('thiếu đoạn đầu');
    expect(render(status({ assemble: assemble({ reason: 'expired', pieces: 2 }) }))).toContain('thời hạn giữ âm thanh');
    // An expired meeting that kept its recording has no pieces left: nothing to say.
    expect(render(status({ assemble: assemble({ reason: 'expired', pieces: 0 }) }))).not.toContain('live-assemble');
    for (const reason of ['no_pieces', 'audio_recorded'] as const) expect(render(status({ assemble: assemble({ reason, pieces: 4 }) }))).not.toContain('live-assemble');
    expect(assembleView(assemble({ reason: 'still_recording', pieces: 4 }))).toBe('none');
    expect(assembleView(assemble({ reason: 'expired', pieces: 0 }))).toBe('none');
    expect(render(status({ assemble: assemble({ available: true, reason: null, pieces: 5 }) }), {}, 'en')).toContain('Join the recording from the live pieces');
  });

  it('is offered even when the deployment cannot transcribe: joining needs no AI', () => {
    const html = render(status({ enabled: false, state: 'off', runId: null, assemble: assemble({ available: true, reason: null, pieces: 5 }) }));
    expect(html).toContain('Ghép bản ghi từ các đoạn trực tiếp');
  });
});

describe('createTickGate', () => {
  it('drops a tick asked for while another is in flight, then allows the next', async () => {
    const gate = createTickGate();
    let release: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<void>((r) => (release = r)));
    const fast = vi.fn(() => Promise.resolve());
    const first = gate.run(slow);
    expect(await gate.run(fast)).toBe(false);
    expect(fast).not.toHaveBeenCalled();
    release();
    expect(await first).toBe(true);
    expect(await gate.run(fast)).toBe(true);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('frees the gate when a call fails', async () => {
    const gate = createTickGate();
    await expect(gate.run(() => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await gate.run(() => Promise.resolve())).toBe(true);
  });
});

describe('mergeLiveLines and afterSeq cursor polling (#6566)', () => {
  const domHarness = createScopedDomHarness();

  async function flushAsync(): Promise<void> {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
    for (let i = 0; i < maxAttempts; i += 1) {
      if (predicate()) return;
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  afterEach(async () => {
    setActiveLocale('vi');
    state.client.clear();
    state.liveStatusCalls = [];
    state.liveStatusHandler = null;
    await domHarness.teardownScopedDom();
  });

  it('merges incoming lines by seq in order without duplicates', () => {
    const a = { id: 'a', seq: 0, startSeconds: 0, endSeconds: 10, text: 'Dòng 0' };
    const b = { id: 'b', seq: 1, startSeconds: 10, endSeconds: 20, text: 'Dòng 1' };
    const c = { id: 'c', seq: 2, startSeconds: 20, endSeconds: 30, text: 'Dòng 2' };
    expect(mergeLiveLines([a, b], [])).toEqual([a, b]);
    expect(mergeLiveLines([a, b], [c, b])).toEqual([a, b, c]);
  });

  it('passes afterSeq of highest seen seq on subsequent polls and resets on meetingId change', async () => {
    state.client.clear();
    state.liveStatusCalls = [];
    const l0 = { id: 'l0', seq: 0, startSeconds: 0, endSeconds: 10, text: 'Dòng đầu' };
    const l1 = { id: 'l1', seq: 1, startSeconds: 10, endSeconds: 20, text: 'Dòng hai' };
    const l2 = { id: 'l2', seq: 2, startSeconds: 20, endSeconds: 30, text: 'Dòng ba' };
    const m2Line = { id: 'm2l0', seq: 0, startSeconds: 0, endSeconds: 10, text: 'Cuộc họp khác' };
    let poll = 0;
    state.liveStatusHandler = async (input) => {
      if (input.meetingId === 'm2') {
        return status({ meetingId: 'm2', state: 'stopped', lines: [m2Line] });
      }
      poll += 1;
      if (poll === 1) return status({ meetingId: 'm1', state: 'stopped', lines: [l0, l1] });
      return status({ meetingId: 'm1', state: 'stopped', lines: [l2] });
    };

    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderMeeting = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <MeetingLive meetingId={meetingId} liveNotes={true} isRecorder={true} />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await flushAsync();
      });
    };

    await renderMeeting('m1');
    await waitUntil(() => container.textContent.includes('Dòng đầu'), 'initial m1 lines');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'm1' }]);
    expect(container.textContent).toContain('Dòng hai');

    // Trigger a refetch (simulates poll/invalidation): should send afterSeq = 1 and merge l2.
    await act(async () => {
      await state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Dòng ba'), 'polled m1 line l2');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'm1' }, { meetingId: 'm1', afterSeq: 1 }]);
    expect(container.textContent).toContain('Dòng đầu');

    // Switching meetingId resets cursor so no afterSeq is sent for the new meeting.
    await renderMeeting('m2');
    await waitUntil(() => container.textContent.includes('Cuộc họp khác'), 'switched m2 line');
    expect(state.liveStatusCalls.at(-1)).toEqual({ meetingId: 'm2' });
    expect(container.textContent).not.toContain('Dòng đầu');
  });

  it('keeps cursor before silent seq 1 ([0: "a", 1: "", 2: "b"] -> fill 1: "mid") so filled line is never dropped', async () => {
    state.client.clear();
    state.liveStatusCalls = [];
    const l0 = { id: 's0', seq: 0, startSeconds: 0, endSeconds: 10, text: 'a' };
    const l1 = { id: 's1', seq: 1, startSeconds: 10, endSeconds: 20, text: 'mid' };
    const l2 = { id: 's2', seq: 2, startSeconds: 20, endSeconds: 30, text: 'b' };
    let poll = 0;
    state.liveStatusHandler = async () => {
      poll += 1;
      if (poll === 1) return status({ meetingId: 'm3', state: 'stopped', lines: [l0, l2], nextAfterSeq: 0 });
      return status({ meetingId: 'm3', state: 'stopped', lines: [l1, l2], nextAfterSeq: 2 });
    };

    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <MeetingLive meetingId="m3" liveNotes={true} isRecorder={true} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="live-line"]').length === 2, 'initial m3 lines');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'm3' }]);

    await act(async () => {
      await state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="live-line"]').length === 3, 'filled m3 line 1');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'm3' }, { meetingId: 'm3', afterSeq: 0 }]);
    const texts = container.querySelectorAll('[data-testid="live-line"]').map((li) => li.querySelector('p')?.textContent);
    expect(texts).toEqual(['a', 'mid', 'b']);

    // Next poll uses updated watermark nextAfterSeq = 2.
    await act(async () => {
      await state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => state.liveStatusCalls.length === 3, 'third poll m3');
    expect(state.liveStatusCalls.at(-1)).toEqual({ meetingId: 'm3', afterSeq: 2 });
  });

  it('starts meeting B without afterSeq and does not merge meeting A lines on switch (#6661)', async () => {
    state.client.clear();
    state.liveStatusCalls = [];
    const a0 = { id: 'a0', seq: 0, startSeconds: 0, endSeconds: 10, text: 'Dòng A0' };
    const a1 = { id: 'a1', seq: 1, startSeconds: 10, endSeconds: 20, text: 'Dòng A1' };
    const a2Late = { id: 'a2', seq: 2, startSeconds: 20, endSeconds: 30, text: 'Dòng A2 muộn' };
    const b2 = { id: 'b2', seq: 2, startSeconds: 20, endSeconds: 30, text: 'Dòng B2' };

    let aPoll = 0;
    let releaseLateA: ((value: LiveStatus) => void) | null = null;
    state.liveStatusHandler = async (input) => {
      if (input.meetingId === 'meeting-b') {
        return status({ meetingId: 'meeting-b', state: 'stopped', lines: [b2], nextAfterSeq: 2 });
      }
      aPoll += 1;
      if (aPoll === 1) {
        return status({ meetingId: 'meeting-a', state: 'stopped', lines: [a0, a1] });
      }
      return new Promise<LiveStatus>((resolve) => {
        releaseLateA = resolve;
      });
    };

    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderMeeting = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <MeetingLive meetingId={meetingId} liveNotes={true} isRecorder={true} />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await flushAsync();
      });
    };

    await renderMeeting('meeting-a');
    await waitUntil(() => container.textContent.includes('Dòng A1'), 'initial meeting-a lines');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'meeting-a' }]);

    // Start an in-flight incremental poll for meeting-a before switching.
    await act(async () => {
      void state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => releaseLateA !== null, 'pending second poll for meeting-a');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'meeting-a' }, { meetingId: 'meeting-a', afterSeq: 1 }]);

    // Switch to meeting-b and resolve meeting-a's late poll after the switch.
    await renderMeeting('meeting-b');
    await act(async () => {
      releaseLateA?.(status({ meetingId: 'meeting-a', state: 'stopped', lines: [a2Late] }));
      await flushAsync();
    });

    await waitUntil(() => container.textContent.includes('Dòng B2'), 'meeting-b initial line');
    const bCalls = state.liveStatusCalls.filter((call) => call.meetingId === 'meeting-b');
    expect(bCalls).toEqual([{ meetingId: 'meeting-b' }]);
    const renderedTexts = container.querySelectorAll('[data-testid="live-line"]').map((li) => li.querySelector('p')?.textContent);
    expect(renderedTexts).toEqual(['Dòng B2']);
    expect(container.textContent).not.toContain('Dòng A0');
    expect(container.textContent).not.toContain('Dòng A1');
    expect(container.textContent).not.toContain('Dòng A2 muộn');
  });

  it('ignores aborted earlier poll resolution so overlapping invalidation cannot regress cursorRef (#6661)', async () => {
    state.client.clear();
    state.liveStatusCalls = [];
    const l0 = { id: 'l0', seq: 0, startSeconds: 0, endSeconds: 10, text: 'Dòng 0' };
    const l1 = { id: 'l1', seq: 1, startSeconds: 10, endSeconds: 20, text: 'Dòng 1' };
    const l2 = { id: 'l2', seq: 2, startSeconds: 20, endSeconds: 30, text: 'Dòng 2' };
    const l3 = { id: 'l3', seq: 3, startSeconds: 30, endSeconds: 40, text: 'Dòng 3' };
    const l4 = { id: 'l4', seq: 4, startSeconds: 40, endSeconds: 50, text: 'Dòng 4' };

    let poll = 0;
    let abortedSignal: AbortSignal | undefined;
    let releaseAbortedPoll: ((value: LiveStatus) => void) | null = null;
    state.liveStatusHandler = async (_input, options) => {
      poll += 1;
      if (poll === 1) {
        return status({ meetingId: 'm4', state: 'stopped', lines: [l0, l1], nextAfterSeq: 1 });
      }
      if (poll === 2) {
        abortedSignal = options?.signal;
        return new Promise<LiveStatus>((resolve) => {
          releaseAbortedPoll = resolve;
        });
      }
      if (poll === 3) {
        return status({ meetingId: 'm4', state: 'stopped', lines: [l2, l3], nextAfterSeq: 3 });
      }
      return status({ meetingId: 'm4', state: 'stopped', lines: [l4], nextAfterSeq: 4 });
    };

    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <MeetingLive meetingId="m4" liveNotes={true} isRecorder={true} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Dòng 1'), 'initial m4 lines');
    expect(state.liveStatusCalls).toEqual([{ meetingId: 'm4' }]);

    // Start poll 2 (remains in flight) and then trigger overlapping invalidation (poll 3).
    await act(async () => {
      void state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => releaseAbortedPoll !== null, 'poll 2 started');
    expect(abortedSignal).toBeDefined();
    expect(abortedSignal?.aborted).toBe(false);

    await act(async () => {
      await state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Dòng 3'), 'replacement poll 3 rendered');
    expect(abortedSignal?.aborted).toBe(true);

    // Resolving the aborted poll 2 with a lower watermark must not overwrite cursorRef backwards.
    await act(async () => {
      releaseAbortedPoll?.(status({ meetingId: 'm4', state: 'stopped', lines: [], nextAfterSeq: 1 }));
      await flushAsync();
    });

    await act(async () => {
      await state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] });
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Dòng 4'), 'poll 4 rendered');
    expect(state.liveStatusCalls).toEqual([
      { meetingId: 'm4' },
      { meetingId: 'm4', afterSeq: 1 },
      { meetingId: 'm4', afterSeq: 1 },
      { meetingId: 'm4', afterSeq: 3 },
    ]);
    const texts = container.querySelectorAll('[data-testid="live-line"]').map((li) => li.querySelector('p')?.textContent);
    expect(texts).toEqual(['Dòng 0', 'Dòng 1', 'Dòng 2', 'Dòng 3', 'Dòng 4']);
  });
});
