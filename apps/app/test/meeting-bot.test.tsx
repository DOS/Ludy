// SPDX-License-Identifier: AGPL-3.0-only
// Meeting bot card UI and hardening tests (ADR-0052 L4b-5, #6083, #10775):
// - Visibility gating (recorder + enabled + active session), EN/VI notice, Zoom controls, 44px touch targets, i18n parity.
// - Strict ISO-8601 + Gregorian calendar validation in parseStrictIsoMs/botActive and finite `now` / shape guards.
// - Safe noticeConfirmedAt formatting with fallback and non-negative integer clamping on counts.
// - StrictMode mounted DOM tests: synchronous double-click/mutual-exclusion ref locks, scoped cache invalidation,
//   unmount/meeting-switch/org-switch callback fencing, actionError precedence over poll error, and aria-busy/live-region semantics.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, cloneElement, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotStatus } from '@ludy/kernel-contract';
import { RECORDING_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '01900000-0000-7000-8000-000000000001';
const M2 = '01900000-0000-7000-8000-000000000002';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  dateTimeImpl: ((v: string) => `dt:${v.slice(0, 16)}`) as (v: string) => string,
  ignoreKeyArgs: false,
  botStatusFetch: vi.fn<(input: { meetingId: string }) => Promise<BotStatus>>(),
  botConfirmNotice: vi.fn<
    (input: { meetingId: string; confirmed: boolean }) => Promise<{ sessionId: string; meetingId: string; noticeConfirmedAt: string }>
  >(),
  botStop: vi.fn<
    (input: { meetingId: string }) => Promise<{ stopped: boolean; chunksDiscarded: number; liveLinesDeleted: number }>
  >(),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({ dateTime: (v: string) => state.dateTimeImpl(v) }),
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    render,
    children,
    disabled,
    onConfirm,
  }: {
    render?: ReactElement<{ children?: ReactNode }>;
    children?: ReactNode;
    disabled?: boolean;
    onConfirm: () => void;
  }) => (
    <span data-testid="mock-confirm-dialog" data-disabled={disabled ? 'true' : 'false'}>
      {render ? cloneElement(render, {}, children) : null}
      <button type="button" data-testid="mock-confirm-accept" onClick={onConfirm}>
        confirm
      </button>
    </span>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: 60_000 },
      mutations: { retry: false },
    },
  });
  const callFor = (route: string): ((input?: unknown) => Promise<unknown>) => {
    if (route === 'meetings.bot.confirmNotice') {
      return (input) => state.botConfirmNotice(input as { meetingId: string; confirmed: boolean });
    }
    if (route === 'meetings.bot.stop') {
      return (input) => state.botStop(input as { meetingId: string });
    }
    return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                if (route === 'meetings.bot.status') {
                  return state.botStatusFetch(opts?.input as { meetingId: string });
                }
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) =>
            !state.ignoreKeyArgs && opts?.input !== undefined ? [...path, opts.input] : path;
        }
        if (prop === 'call') {
          return callFor(path.join('.'));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers event listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingBotCard, botActive, formatConfirmedTime, parseStrictIsoMs, safeNonNegativeInt } = await import(
  '../src/components/meeting-bot.tsx'
);

const baseSession = (over: Partial<NonNullable<BotStatus['session']>> = {}): NonNullable<BotStatus['session']> => ({
  sessionId: '01900000-0000-7000-8000-000000000010',
  status: 'claimed',
  createdAt: '2026-12-04T10:00:00.000Z',
  expiresAt: '2026-12-04T10:10:00.000Z',
  claimedAt: '2026-12-04T10:01:00.000Z',
  noticeConfirmedAt: null,
  endedAt: null,
  captureOpen: true,
  captureLost: false,
  chunkCount: 0,
  ...over,
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function renderCard(
  status: BotStatus,
  props: { isRecorder?: boolean; meetingLanguage?: string; meetingId?: string } = {},
  locale: 'en' | 'vi' = 'vi',
) {
  const targetMeetingId = props.meetingId ?? M1;
  state.client.clear();
  state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: targetMeetingId }], status);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingBotCard
          meetingId={targetMeetingId}
          isRecorder={props.isRecorder ?? true}
          meetingLanguage={props.meetingLanguage ?? 'vi'}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingBotCard (#6083)', () => {
  beforeEach(() => {
    state.dateTimeImpl = (v: string) => `dt:${v.slice(0, 16)}`;
    state.ignoreKeyArgs = false;
  });

  it('renders nothing when not the recorder, when bot is disabled, or when there is no session', () => {
    expect(renderCard({ enabled: true, session: baseSession() }, { isRecorder: false })).toBe('');
    expect(renderCard({ enabled: false, session: baseSession() })).toBe('');
    expect(renderCard({ enabled: true, session: null })).toBe('');
  });

  it('shows the EN/VI say/paste notice, confirm notice action, accurate Zoom host controls, and 44px Stop & delete button', () => {
    const htmlVi = renderCard({ enabled: true, session: baseSession() }, { meetingLanguage: 'vi' }, 'vi');
    expect(htmlVi).toContain('data-testid="meeting-bot-card"');
    expect(htmlVi).toContain(RECORDING_NOTICE.text.vi);
    expect(htmlVi).toContain('data-testid="meeting-bot-notice-pending"');
    expect(htmlVi).toContain('data-testid="meeting-bot-confirm-notice"');
    expect(htmlVi).toContain('data-testid="meeting-bot-zoom-controls"');
    expect(htmlVi).toContain('Zoom không có nút để chủ phòng hay quản trị viên gỡ hoặc xóa ứng dụng');
    expect(htmlVi).toContain('data-testid="meeting-bot-stop"');
    expect(htmlVi).toContain('max-sm:min-h-11');
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = renderCard({ enabled: true, session: baseSession() }, { meetingLanguage: 'en' }, 'en');
    expect(htmlEn).toContain(RECORDING_NOTICE.text.en);
    expect(htmlEn).toContain('Zoom has no host or admin button to remove an app from a meeting');
    expect(htmlEn).toContain('Stop and delete pieces');
  });

  it('shows the confirmed timestamp and hides the confirm button once noticeConfirmedAt is set', () => {
    const html = renderCard(
      { enabled: true, session: baseSession({ noticeConfirmedAt: '2026-12-04T10:02:00.000Z', chunkCount: 3 }) },
      {},
      'en',
    );
    expect(html).toContain('data-testid="meeting-bot-notice-confirmed"');
    expect(html).toContain('dt:2026-12-04T10:02');
    expect(html).toContain('Stored live pieces: 3');
    expect(html).not.toContain('data-testid="meeting-bot-confirm-notice"');
  });

  it('renders the dropped-stream notice when ended with captureLost', () => {
    const html = renderCard(
      {
        enabled: true,
        session: baseSession({
          status: 'ended',
          endedAt: '2026-12-04T10:05:00.000Z',
          captureOpen: false,
          captureLost: true,
          chunkCount: 2,
        }),
      },
      {},
      'en',
    );
    expect(html).toContain('data-testid="meeting-bot-lost"');
    expect(html).toContain('Stream dropped');
    // Unfinalized chunks remain, so Stop and delete stays available to discard them.
    expect(html).toContain('data-testid="meeting-bot-stop"');
  });

  it('hides Stop and delete once ended with zero chunks and closed capture', () => {
    const html = renderCard(
      {
        enabled: true,
        session: baseSession({
          status: 'ended',
          endedAt: '2026-12-04T10:05:00.000Z',
          captureOpen: false,
          captureLost: false,
          chunkCount: 0,
        }),
      },
      {},
      'en',
    );
    expect(html).not.toContain('data-testid="meeting-bot-stop"');
    expect(html).not.toContain('data-testid="meeting-bot-confirm-notice"');
  });

  it('falls back safely when noticeConfirmedAt is malformed or formatter throws, and clamps negative/non-finite chunkCount', () => {
    const htmlRollover = renderCard(
      {
        enabled: true,
        session: baseSession({
          noticeConfirmedAt: '2026-02-31T10:02:00.000Z',
          chunkCount: -7,
        }),
      },
      {},
      'en',
    );
    expect(htmlRollover).toContain('data-testid="meeting-bot-notice-confirmed"');
    expect(htmlRollover).toContain('confirmed at -.');
    expect(htmlRollover).not.toContain('2026-02-31');
    expect(htmlRollover).toContain('Stored live pieces: 0');

    state.dateTimeImpl = () => {
      throw new RangeError('Invalid time value');
    };
    const htmlThrowing = renderCard(
      {
        enabled: true,
        session: baseSession({
          noticeConfirmedAt: '2026-12-04T10:02:00.000Z',
          chunkCount: Number.NaN,
        }),
      },
      {},
      'en',
    );
    expect(htmlThrowing).toContain('data-testid="meeting-bot-notice-confirmed"');
    expect(htmlThrowing).toContain('confirmed at -.');
    expect(htmlThrowing).toContain('Stored live pieces: 0');

    const htmlEndedNeg = renderCard(
      {
        enabled: true,
        session: baseSession({
          status: 'ended',
          captureOpen: false,
          captureLost: false,
          chunkCount: -3,
        }),
      },
      {},
      'en',
    );
    expect(htmlEndedNeg).not.toContain('data-testid="meeting-bot-stop"');
  });
});

describe('botActive, pure helpers & i18n parity (#6083, #10775)', () => {
  it('polls while waiting or claimed with active capture and enforces strict ISO/Gregorian + finite now checks', () => {
    expect(botActive({ enabled: true, session: baseSession({ status: 'waiting', captureOpen: true }) })).toBe(true);
    expect(botActive({ enabled: true, session: baseSession({ status: 'waiting', captureOpen: false }) })).toBe(true);
    expect(botActive({ enabled: true, session: baseSession({ status: 'claimed', captureOpen: true }) })).toBe(true);
    expect(botActive({ enabled: true, session: baseSession({ status: 'ended', captureOpen: false }) })).toBe(false);
    expect(
      botActive({
        enabled: true,
        session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: '2026-12-04T10:02:00.000Z' }),
      }),
    ).toBe(false);

    // Waiting for the recorder's click on the notice: bounded to 15 minutes from claim (#7106).
    const claimed = Date.parse('2026-12-04T10:01:00.000Z');
    const waiting = { enabled: true, session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null }) };
    expect(botActive(waiting, claimed + 5 * 60_000)).toBe(true);
    expect(botActive(waiting, claimed + 16 * 60_000)).toBe(false);
    expect(
      botActive(
        { enabled: true, session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: null }) },
        claimed,
      ),
    ).toBe(false);
    expect(botActive({ enabled: false, session: baseSession() })).toBe(false);
    expect(botActive({ enabled: true, session: null })).toBe(false);

    // Strict ISO-8601 + Gregorian rollover rejection and non-finite now guards (#10775).
    expect(
      botActive(
        {
          enabled: true,
          session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: '2026-02-31T10:00:00Z' }),
        },
        Date.parse('2026-03-03T10:05:00Z'),
      ),
    ).toBe(false);
    expect(
      botActive(
        {
          enabled: true,
          session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: '2026-02-29T10:00:00Z' }),
        },
        Date.parse('2026-03-01T10:05:00Z'),
      ),
    ).toBe(false);
    expect(
      botActive(
        {
          enabled: true,
          session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: 'Dec 4, 2026 10:01:00 GMT' }),
        },
        claimed + 60_000,
      ),
    ).toBe(false);
    expect(
      botActive(
        {
          enabled: true,
          session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: '2026-12-04T17:01:00+07:00' }),
        },
        claimed + 5 * 60_000,
      ),
    ).toBe(true);
    expect(botActive(waiting, Number.NaN)).toBe(false);
    expect(botActive(waiting, Number.POSITIVE_INFINITY)).toBe(false);
    expect(botActive(waiting, Number.NEGATIVE_INFINITY)).toBe(false);
    expect(botActive(null as unknown as BotStatus)).toBe(false);
    expect(botActive({ enabled: true, session: 'bad' as unknown as BotStatus['session'] })).toBe(false);
  });

  it('validates strict ISO timestamps, clamps counts, and formats confirmed times defensively', () => {
    expect(parseStrictIsoMs('2026-12-04T10:01:00.000Z')).toBe(Date.UTC(2026, 11, 4, 10, 1, 0, 0));
    expect(parseStrictIsoMs('2026-12-04T17:01:00.5+07:00')).toBe(Date.UTC(2026, 11, 4, 10, 1, 0, 500));
    expect(parseStrictIsoMs('2024-02-29T10:00:00Z')).toBe(Date.UTC(2024, 1, 29, 10, 0, 0, 0));
    expect(parseStrictIsoMs('2026-02-31T10:00:00Z')).toBeNull();
    expect(parseStrictIsoMs('2026-02-29T10:00:00Z')).toBeNull();
    expect(parseStrictIsoMs('2026-04-31T10:00:00Z')).toBeNull();
    expect(parseStrictIsoMs('2026-12-04T24:00:00Z')).toBeNull();
    expect(parseStrictIsoMs('2026-12-04T10:00:00+24:00')).toBeNull();
    expect(parseStrictIsoMs('2026-12-04')).toBeNull();
    expect(parseStrictIsoMs('2026-12-04T10:00:00')).toBeNull();
    expect(parseStrictIsoMs('not-a-date')).toBeNull();
    expect(parseStrictIsoMs(null)).toBeNull();
    expect(parseStrictIsoMs(12345)).toBeNull();

    expect(safeNonNegativeInt(5)).toBe(5);
    expect(safeNonNegativeInt(3.9)).toBe(3);
    expect(safeNonNegativeInt(0)).toBe(0);
    expect(safeNonNegativeInt(-0)).toBe(0);
    expect(safeNonNegativeInt(-4)).toBe(0);
    expect(safeNonNegativeInt(Number.NaN)).toBe(0);
    expect(safeNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeNonNegativeInt('3')).toBe(0);
    expect(safeNonNegativeInt(null)).toBe(0);

    const spyFmt = vi.fn((v: string) => `ok:${v.slice(0, 10)}`);
    expect(formatConfirmedTime('2026-12-04T10:02:00.000Z', spyFmt)).toBe('ok:2026-12-04');
    expect(formatConfirmedTime('2026-02-31T10:02:00.000Z', spyFmt)).toBeNull();
    expect(spyFmt).toHaveBeenCalledTimes(1);
    expect(
      formatConfirmedTime('2026-12-04T10:02:00.000Z', () => {
        throw new RangeError('boom');
      }),
    ).toBeNull();
    expect(formatConfirmedTime('2026-12-04T10:02:00.000Z', () => 'Invalid Date')).toBeNull();
    expect(formatConfirmedTime('2026-12-04T10:02:00.000Z', () => '   ')).toBeNull();
  });

  it('matches en and vi keys for meetings.bot, commands.meetings.bot, and BOT_SESSION_NOT_FOUND', () => {
    const flatKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null
          ? flatKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
          : [prefix ? `${prefix}.${k}` : k],
      );
    expect(flatKeys(en.meetings.bot as unknown as Record<string, unknown>).sort()).toEqual(
      flatKeys(viMessages.meetings.bot as unknown as Record<string, unknown>).sort(),
    );
    expect(Object.keys(en.commands.meetings.bot).sort()).toEqual(Object.keys(viMessages.commands.meetings.bot).sort());
    expect(KERNEL_ERROR_CODES).toContain('BOT_SESSION_NOT_FOUND');
  });
});

describe('MeetingBotCard StrictMode mounted hardening (#10775)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;

  const renderMounted = async (node: ReactNode, locale: 'en' | 'vi' = 'en') => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} messages={catalog(locale)}>
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await flushMicrotasks();
    });
  };

  beforeEach(() => {
    state.client.clear();
    state.dateTimeImpl = (v: string) => `dt:${v.slice(0, 16)}`;
    state.ignoreKeyArgs = false;
    vi.clearAllMocks();
    state.botStatusFetch.mockResolvedValue({ enabled: true, session: baseSession() });
    state.botConfirmNotice.mockResolvedValue({
      sessionId: '01900000-0000-7000-8000-000000000010',
      meetingId: M1,
      noticeConfirmedAt: '2026-12-04T10:02:00.000Z',
    });
    state.botStop.mockResolvedValue({ stopped: true, chunksDiscarded: 1, liveLinesDeleted: 2 });

    const body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.teardownScopedDom();
  });

  it('enforces synchronous double-click locks and mutual exclusion across Confirm Notice, Stop & Delete, and Refresh', async () => {
    const statusM1: BotStatus = { enabled: true, session: baseSession({ chunkCount: 2 }) };
    state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M1 }], statusM1);

    const confirmDeferred = createDeferred<{ sessionId: string; meetingId: string; noticeConfirmedAt: string }>();
    state.botConfirmNotice.mockReturnValueOnce(confirmDeferred.promise);

    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder meetingLanguage="en" />);

    const card = container.querySelector('[data-testid="meeting-bot-card"]');
    const confirmBtn = container.querySelector('[data-testid="meeting-bot-confirm-notice"]');
    const stopBtn = container.querySelector('[data-testid="meeting-bot-stop"]');
    const refreshBtn = container.querySelector('[data-testid="meeting-bot-refresh"]');
    const stopAccept = container.querySelector('[data-testid="mock-confirm-accept"]');
    const stopDialog = container.querySelector('[data-testid="mock-confirm-dialog"]');

    expect(card?.getAttribute('aria-busy')).toBeNull();
    expect(confirmBtn?.className).toContain('max-md:min-h-11');
    expect(stopBtn?.className).toContain('max-md:min-h-11');
    expect(refreshBtn?.className).toContain('max-md:min-h-11');

    // Synchronous double-click on Confirm Notice + racing clicks on Stop and Refresh fire strictly 1 confirm RPC.
    await act(async () => {
      clickNode(confirmBtn);
      clickNode(confirmBtn);
      clickNode(stopAccept);
      clickNode(refreshBtn);
      await flushMicrotasks();
    });

    expect(state.botConfirmNotice).toHaveBeenCalledTimes(1);
    expect(state.botConfirmNotice).toHaveBeenCalledWith({ meetingId: M1, confirmed: true });
    expect(state.botStop).toHaveBeenCalledTimes(0);
    expect(state.botStatusFetch).toHaveBeenCalledTimes(0);

    // While Confirm Notice is pending, all 3 actions are mutually disabled and busy state is announced.
    expect(confirmBtn?.disabled).toBe(true);
    expect(confirmBtn?.getAttribute('aria-busy')).toBe('true');
    expect(stopBtn?.disabled).toBe(true);
    expect(stopDialog?.getAttribute('data-disabled')).toBe('true');
    expect(refreshBtn?.disabled).toBe(true);
    expect(card?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      confirmDeferred.resolve({
        sessionId: '01900000-0000-7000-8000-000000000010',
        meetingId: M1,
        noticeConfirmedAt: '2026-12-04T10:02:00.000Z',
      });
      await flushMicrotasks();
    });

    // Lock released after onSettled -> Stop & Delete now works and enforces its own synchronous double-click lock.
    state.botStatusFetch.mockClear();
    const stopDeferred = createDeferred<{ stopped: boolean; chunksDiscarded: number; liveLinesDeleted: number }>();
    state.botStop.mockReturnValueOnce(stopDeferred.promise);

    await act(async () => {
      clickNode(stopAccept);
      clickNode(stopAccept);
      clickNode(confirmBtn);
      clickNode(refreshBtn);
      await flushMicrotasks();
    });

    expect(state.botStop).toHaveBeenCalledTimes(1);
    expect(state.botStop).toHaveBeenCalledWith({ meetingId: M1 });
    expect(state.botConfirmNotice).toHaveBeenCalledTimes(1);
    expect(state.botStatusFetch).toHaveBeenCalledTimes(0);
    expect(stopBtn?.disabled).toBe(true);
    expect(stopBtn?.getAttribute('aria-busy')).toBe('true');
    expect(confirmBtn?.disabled).toBe(true);
    expect(refreshBtn?.disabled).toBe(true);

    await act(async () => {
      stopDeferred.resolve({ stopped: true, chunksDiscarded: -4, liveLinesDeleted: Number.NaN });
      await flushMicrotasks();
    });

    // Stopped summary clamps negative / non-finite counts to 0 and announces via polite live region.
    const summary = container.querySelector('[data-testid="meeting-bot-stopped-summary"]');
    expect(summary?.getAttribute('role')).toBe('status');
    expect(summary?.getAttribute('aria-live')).toBe('polite');
    expect(summary?.textContent).toContain('Deleted 0 live audio pieces and 0 preview lines');
  });

  it('scopes cache invalidation to targetMeetingId without flushing unrelated meetings queries, and tolerates key mocks ignoring args', async () => {
    const statusM1: BotStatus = { enabled: true, session: baseSession({ chunkCount: 2 }) };
    const statusM2: BotStatus = { enabled: true, session: baseSession({ sessionId: '01900000-0000-7000-8000-000000000020' }) };
    state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M1 }], statusM1);
    state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M2 }], statusM2);
    state.botStatusFetch.mockImplementation(async ({ meetingId }) => (meetingId === M1 ? statusM1 : statusM2));

    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder meetingLanguage="en" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-bot-confirm-notice"]'));
      await flushMicrotasks();
    });

    const keys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(keys).toEqual([
      ['meetings', 'bot', 'status', { meetingId: M1 }],
      ['meetings', 'liveStatus', { meetingId: M1 }],
      ['meetings', 'get', { meetingId: M1 }],
    ]);
    expect(keys).not.toContainEqual(['meetings']);
    // Unrelated meeting M2 remains untouched (not refetched).
    expect(state.botStatusFetch).toHaveBeenCalledWith({ meetingId: M1 });
    expect(state.botStatusFetch).not.toHaveBeenCalledWith({ meetingId: M2 });

    // Also works when mock proxy .key() ignores arguments.
    invalidateSpy.mockClear();
    state.ignoreKeyArgs = true;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([
      ['meetings', 'bot', 'status'],
      ['meetings', 'liveStatus'],
      ['meetings', 'get'],
    ]);
  });

  it('fences stale mutation callbacks after unmount, meeting switch, and org switch without mutating state or invalidating cache', async () => {
    const statusM1: BotStatus = { enabled: true, session: baseSession({ chunkCount: 2 }) };
    const statusM2: BotStatus = { enabled: true, session: baseSession({ sessionId: '01900000-0000-7000-8000-000000000020' }) };
    state.client.setQueryData(['org', 'get'], { orgId: 'org-a', slug: 'org-a' });
    state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M1 }], statusM1);
    state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M2 }], statusM2);

    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

    // 1. Org switch while stopBot is in flight on M1.
    const stopOrgA = createDeferred<{ stopped: boolean; chunksDiscarded: number; liveLinesDeleted: number }>();
    const stopOrgB = createDeferred<{ stopped: boolean; chunksDiscarded: number; liveLinesDeleted: number }>();
    state.botStop.mockReturnValueOnce(stopOrgA.promise).mockReturnValueOnce(stopOrgB.promise);

    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder meetingLanguage="en" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    expect(state.botStop).toHaveBeenCalledTimes(1);

    // Switch active org via cached orpc.org.get while org-a stop is still pending.
    await act(async () => {
      state.client.setQueryData(['org', 'get'], { orgId: 'org-b', slug: 'org-b' });
      await flushMicrotasks();
    });

    // Buttons unlock cleanly for org-b and start a fresh org-b stop mutation.
    expect(container.querySelector('[data-testid="meeting-bot-stop"]')?.disabled).toBe(false);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    expect(state.botStop).toHaveBeenCalledTimes(2);

    // Late org-a resolution must NOT leak summary, invalidate cache, or unlock org-b's in-flight lock.
    await act(async () => {
      stopOrgA.resolve({ stopped: true, chunksDiscarded: 9, liveLinesDeleted: 12 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-bot-stopped-summary"]')).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    expect(state.botStop).toHaveBeenCalledTimes(2);

    // Active org-b completion updates summary with clamped counts and invalidates scoped keys.
    await act(async () => {
      stopOrgB.resolve({ stopped: true, chunksDiscarded: 3.8, liveLinesDeleted: 7.2 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-bot-stopped-summary"]')?.textContent).toContain(
      'Deleted 3 live audio pieces and 7 preview lines',
    );
    expect(invalidateSpy).toHaveBeenCalledTimes(3);

    // 2. Unmount while confirmNotice is in flight -> late rejection and late resolution are completely ignored.
    invalidateSpy.mockClear();
    const confirmBeforeUnmount = createDeferred<{ sessionId: string; meetingId: string; noticeConfirmedAt: string }>();
    state.botConfirmNotice.mockReturnValueOnce(confirmBeforeUnmount.promise);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-bot-confirm-notice"]'));
      await flushMicrotasks();
    });
    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder={false} meetingLanguage="en" />);
    expect(container.querySelector('[data-testid="meeting-bot-card"]')).toBeNull();

    await act(async () => {
      confirmBeforeUnmount.resolve({
        sessionId: '01900000-0000-7000-8000-000000000010',
        meetingId: M1,
        noticeConfirmedAt: '2026-12-04T10:02:00.000Z',
      });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(0);

    // 3. Meeting switch M1 -> M2 while confirmNotice fails late on M1 -> no error bleed or stale invalidation on M2.
    const confirmOnM1 = createDeferred<{ sessionId: string; meetingId: string; noticeConfirmedAt: string }>();
    state.botConfirmNotice.mockReturnValueOnce(confirmOnM1.promise);
    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder meetingLanguage="en" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-bot-confirm-notice"]'));
      await flushMicrotasks();
    });
    await renderMounted(<MeetingBotCard meetingId={M2} isRecorder meetingLanguage="en" />);
    await act(async () => {
      confirmOnM1.reject(new Error('stale m1 failure'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledTimes(0);
  });

  it('prioritizes explicit actionError over background poll status.error and guards refresh double-clicks/rejections', async () => {
    const statusM1: BotStatus = { enabled: true, session: baseSession({ chunkCount: 1 }) };
    state.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M1 }], statusM1);

    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder meetingLanguage="en" />);

    // Double-clicking Refresh while a refetch is pending fires strictly 1 status fetch.
    const refreshDeferred = createDeferred<BotStatus>();
    state.botStatusFetch.mockReturnValueOnce(refreshDeferred.promise);
    const refreshBtn = container.querySelector('[data-testid="meeting-bot-refresh"]');

    await act(async () => {
      clickNode(refreshBtn);
      clickNode(refreshBtn);
      await flushMicrotasks();
    });
    expect(state.botStatusFetch).toHaveBeenCalledTimes(1);
    expect(refreshBtn?.disabled).toBe(true);

    // Reject the refresh to produce status.error (without throwing unhandled rejection).
    await act(async () => {
      refreshDeferred.reject(new Error('poll failed'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('poll failed');
    expect(refreshBtn?.disabled).toBe(false);

    // Explicit user action failure (Confirm Notice) must NOT be masked by existing status.error.
    state.botConfirmNotice.mockRejectedValueOnce(new Error('confirm refused'));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-bot-confirm-notice"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('confirm refused');

    // Subsequent background poll failure still must not mask the explicit action error.
    state.botStatusFetch.mockRejectedValueOnce(new Error('poll failed again'));
    await act(async () => {
      await state.client.refetchQueries({ queryKey: ['meetings', 'bot', 'status', { meetingId: M1 }] });
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('confirm refused');
  });
});
