// SPDX-License-Identifier: AGPL-3.0-only
// Unit, StrictMode mounted DOM, cross-meeting isolation, unmount-safe batch refresh, per-recording
// import auto-claim failure isolation, clipboard fallback, accessibility (>= 44px touch targets,
// Escape cancel, useId, aria-live="polite"), and VI/EN parity tests for the Meetings Integrations,
// Bot Consent & Import Auto-Claim Workbench (#9882).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, cloneElement, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_HOOK_FIELDS,
  meetingHookEvent,
  type BotStatus,
  type MeetingHookView,
  type MeetingHookWithSecret,
  type MeetingPlatformConnectProvider,
  type MeetingPlatformConnectionView,
  type MeetingPlatformRecordingView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BOT_NOTICE_WAIT_POLL_MS,
  WEBHOOK_ALWAYS_SENT_COUNT,
  buildWebhookSamplePayload,
  clearRecordingClaimFailure,
  copyIntegrationText,
  countWebhookPayloadFields,
  formatWebhookSampleJson,
  isNoticeWaitPollLapsed,
  planImportClaimRetry,
  pruneRecordingClaimFailures,
  refreshActiveConnectionsSequentially,
  resolveWebhookPausePayload,
  setRecordingClaimFailure,
  summarizeImportClaimState,
  summarizePlatformConnections,
} from '../src/lib/meeting-integrations-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'meetings'] as string[],
  sandbox: true,
  hookSet: vi.fn<(input: { url: string; fields: string[]; enabled: boolean }) => Promise<MeetingHookWithSecret>>(),
  hookRotate: vi.fn<(input: Record<string, never>) => Promise<MeetingHookWithSecret>>(),
  hookTest: vi.fn<(input: Record<string, never>) => Promise<{ eventId: string; queued: true }>>(),
  hookSwitch: vi.fn<(input: { on: boolean }) => Promise<unknown>>(),
  hookClear: vi.fn<(input: Record<string, never>) => Promise<{ cleared: true }>>(),
  platformRefresh: vi.fn<(input: { connectionId: string }) => Promise<unknown>>(),
  platformDisconnect: vi.fn<(input: { connectionId: string }) => Promise<unknown>>(),
  platformConnectSandbox: vi.fn<(input: Record<string, never>) => Promise<unknown>>(),
  platformConnectStart: vi.fn<(input: { provider: MeetingPlatformConnectProvider }) => Promise<{ state: string; authorizeUrl: string }>>(),
  importDiscardEmpty: vi.fn<(input: { connectionId: string }) => Promise<unknown>>(),
  botStatusFetch: vi.fn<(input: { meetingId: string }) => Promise<BotStatus>>(),
  botConfirmNotice: vi.fn<(input: { meetingId: string; confirmed: boolean }) => Promise<unknown>>(),
  botStop: vi.fn<(input: { meetingId: string }) => Promise<{ stopped: boolean; chunksDiscarded: number; liveLinesDeleted: number }>>(),
  claimImportedMedia: vi.fn<(meetingId: string, recordingId: string) => Promise<{ fileId: string }>>(),
  claimImportedTranscript: vi.fn<(meetingId: string, recordingId: string) => Promise<{ fileId: string }>>(),
  toastCalls: [] as Array<{ message: string; variant?: string | undefined }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.modules, channels: { sandbox: rpcState.sandbox } }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant?: string) => {
    rpcState.toastCalls.push({ message, variant });
  },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({ dateTime: (value: string) => `dt:${value.slice(0, 16)}` }),
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    render,
    children,
    onConfirm,
  }: {
    render?: ReactElement<{ children?: ReactNode }>;
    children?: ReactNode;
    onConfirm: () => void;
  }) => (
    <span data-testid="mock-confirm-dialog">
      {render ? cloneElement(render, {}, children) : null}
      <button type="button" data-testid="mock-confirm-accept" onClick={onConfirm}>
        confirm
      </button>
    </span>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const mutationFnFor = (route: string): ((input: unknown) => Promise<unknown>) => {
    if (route === 'meetings.hook.set') return (i) => rpcState.hookSet(i as { url: string; fields: string[]; enabled: boolean });
    if (route === 'meetings.hook.rotateSecret') return (i) => rpcState.hookRotate(i as Record<string, never>);
    if (route === 'meetings.hook.test') return (i) => rpcState.hookTest(i as Record<string, never>);
    if (route === 'meetings.hook.switch') return (i) => rpcState.hookSwitch(i as { on: boolean });
    if (route === 'meetings.hook.clear') return (i) => rpcState.hookClear(i as Record<string, never>);
    if (route === 'meetingPlatform.refresh') return (i) => rpcState.platformRefresh(i as { connectionId: string });
    if (route === 'meetingPlatform.disconnect') return (i) => rpcState.platformDisconnect(i as { connectionId: string });
    if (route === 'meetingPlatform.connectSandbox') return (i) => rpcState.platformConnectSandbox(i as Record<string, never>);
    if (route === 'meetings.importDiscardEmpty') return (i) => rpcState.importDiscardEmpty(i as { connectionId: string });
    if (route === 'meetings.bot.confirmNotice') return (i) => rpcState.botConfirmNotice(i as { meetingId: string; confirmed: boolean });
    if (route === 'meetings.bot.stop') return (i) => rpcState.botStop(i as { meetingId: string });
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
                  return rpcState.botStatusFetch(opts?.input as { meetingId: string });
                }
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: mutationFnFor(path.join('.')),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return mutationFnFor(path.join('.'));
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {
      meetingPlatform: {
        connectStart: (input: { provider: MeetingPlatformConnectProvider }) => rpcState.platformConnectStart(input),
      },
    },
    getCurrentOrg: () => 'acme',
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    claimImportedMedia: (meetingId: string, recordingId: string) => rpcState.claimImportedMedia(meetingId, recordingId),
    claimImportedTranscript: (meetingId: string, recordingId: string) => rpcState.claimImportedTranscript(meetingId, recordingId),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingHookCard } = await import('../src/components/meeting-hook.tsx');
const { MeetingPlatforms } = await import('../src/components/meeting-platforms.tsx');
const { MeetingBotCard } = await import('../src/components/meeting-bot.tsx');
const { ImportAutoClaim } = await import('../src/components/meeting-import-claim.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected input node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean } = {},
): void {
  if (!node) throw new Error('Expected node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: key === 'Escape' ? 27 : 0,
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

function hookView(over: Partial<MeetingHookView> = {}): MeetingHookView {
  return {
    url: 'https://hooks.example.com/minutes',
    fields: ['title', 'summary'],
    enabled: true,
    pausedReason: null,
    secretHint: 'whk_0a1b2c3d',
    previousUntil: null,
    failingSince: null,
    consecutiveFailures: 0,
    lastDeliveryAt: null,
    lastStatus: null,
    createdAt: '2026-12-01T01:00:00.000Z',
    ...over,
  };
}

function platformConnection(over: Partial<MeetingPlatformConnectionView> = {}): MeetingPlatformConnectionView {
  return {
    id: 'conn-1',
    provider: 'zoom',
    displayName: 'team@example.test',
    status: 'active',
    statusReason: null,
    lastSyncedAt: '2026-12-01T02:00:00.000Z',
    connectedAt: '2026-12-01T01:00:00.000Z',
    ...over,
  };
}

function stagedRecording(over: Partial<MeetingPlatformRecordingView> = {}): MeetingPlatformRecordingView {
  return {
    id: 'rec-1',
    connectionId: 'conn-1',
    provider: 'zoom',
    title: 'Weekly Sync',
    startedAt: '2026-12-01T02:00:00.000Z',
    lengthSeconds: 1800,
    sizeBytes: 2 * 1024 * 1024,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: false,
    videoImportMaxBytes: null,
    picked: false,
    status: 'staged',
    meetingId: M1,
    errorCode: null,
    matchedMeeting: null,
    ...over,
  };
}

function botSession(over: Partial<NonNullable<BotStatus['session']>> = {}): NonNullable<BotStatus['session']> {
  return {
    sessionId: '01900000-0000-7000-8000-000000000010',
    status: 'claimed',
    createdAt: '2026-12-04T10:00:00.000Z',
    expiresAt: '2026-12-04T10:10:00.000Z',
    claimedAt: '2026-12-04T10:01:00.000Z',
    noticeConfirmedAt: null,
    endedAt: null,
    captureOpen: true,
    captureLost: false,
    chunkCount: 1,
    ...over,
  };
}

function flattenKeys(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flattenKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('meeting-integrations-workbench pure helpers (#9882)', () => {
  it('counts webhook payload fields canonically and builds secret-free sample JSON matching meetingHookEvent', () => {
    const counts = countWebhookPayloadFields(['action_items', 'title', 'title']);
    expect(counts).toEqual({
      selectedOptional: 2,
      totalOptional: MEETING_HOOK_FIELDS.length,
      alwaysSent: WEBHOOK_ALWAYS_SENT_COUNT,
      totalFields: WEBHOOK_ALWAYS_SENT_COUNT + 2,
      normalized: ['title', 'action_items'],
    });

    for (const locale of ['en', 'vi'] as const) {
      const payload = buildWebhookSamplePayload(['title', 'summary', 'decisions', 'action_items'], locale);
      expect(() => meetingHookEvent(payload)).not.toThrow();
      const json = formatWebhookSampleJson(['title', 'decisions'], locale);
      const parsed = JSON.parse(json) as { data: Record<string, unknown> };
      expect(Object.keys(parsed.data)).toEqual([
        'meeting_id',
        'published_at',
        'started_at',
        'length_seconds',
        'title',
        'decisions',
      ]);
      expect(json).not.toMatch(/whsec_|whk_|secret|transcript|audio|video|attendee/i);
    }

    const pausePayload = resolveWebhookPausePayload(hookView({ url: '  https://hooks.example.com/saved  ', fields: ['decisions', 'title'] }));
    expect(pausePayload).toEqual({
      url: 'https://hooks.example.com/saved',
      fields: ['title', 'decisions'],
      enabled: false,
    });
  });

  it('summarizes platform connection health and runs unmount-safe sequential active refreshes', async () => {
    const health = summarizePlatformConnections([
      platformConnection({ id: 'c1', status: 'active', statusReason: null }),
      platformConnection({ id: 'c2', status: 'expired', statusReason: 'connection_expired' }),
      platformConnection({ id: 'c3', status: 'active', statusReason: 'platform_unavailable' }),
    ]);
    expect(health).toEqual({
      total: 3,
      active: 2,
      expired: 1,
      activeConnectionIds: ['c1', 'c3'],
      hasIssues: true,
    });

    const called: string[] = [];
    let mounted = true;
    const gate = createDeferred<void>();
    const promise = refreshActiveConnectionsSequentially(
      ['c1', 'c3', 'c4'],
      async (id) => {
        called.push(id);
        if (id === 'c1') {
          await gate.promise;
          throw new Error('rate limited');
        }
      },
      () => mounted,
    );
    await flushMicrotasks();
    expect(called).toEqual(['c1']);
    mounted = false;
    gate.resolve();
    const summary = await promise;
    expect(called).toEqual(['c1']);
    expect(summary.aborted).toBe(true);
    expect(summary.failed).toBe(1);
    expect((summary.firstError as Error).message).toBe('rate limited');
  });

  it('detects 15m unconfirmed bot notice-wait poll lapse accurately', () => {
    const claimed = Date.parse('2026-12-04T10:01:00.000Z');
    const unconfirmedClosed: BotStatus = {
      enabled: true,
      session: botSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null }),
    };
    expect(isNoticeWaitPollLapsed(unconfirmedClosed, claimed + BOT_NOTICE_WAIT_POLL_MS - 1_000)).toBe(false);
    expect(isNoticeWaitPollLapsed(unconfirmedClosed, claimed + BOT_NOTICE_WAIT_POLL_MS)).toBe(true);
    expect(isNoticeWaitPollLapsed({ enabled: true, session: botSession({ captureOpen: true }) }, claimed + 30 * 60_000)).toBe(false);
    expect(
      isNoticeWaitPollLapsed(
        { enabled: true, session: botSession({ captureOpen: false, noticeConfirmedAt: '2026-12-04T10:02:00.000Z' }) },
        claimed + 30 * 60_000,
      ),
    ).toBe(false);
  });

  it('isolates per-recording claim failures and plans duplicate-free retries', () => {
    let failures = setRecordingClaimFailure({}, 'rec-a', new Error('network A'));
    failures = setRecordingClaimFailure(failures, 'rec-b', new Error('network B'));
    failures = clearRecordingClaimFailure(failures, 'rec-b');
    expect(Object.keys(failures)).toEqual(['rec-a']);

    const rows = [
      stagedRecording({ id: 'rec-a', status: 'staged' }),
      stagedRecording({ id: 'rec-b', status: 'staged' }),
      stagedRecording({ id: 'rec-c', status: 'staged' }),
      stagedRecording({ id: 'rec-done', status: 'imported' }),
    ];
    const pruned = pruneRecordingClaimFailures(
      setRecordingClaimFailure(failures, 'rec-done', new Error('stale')),
      rows,
    );
    expect(Object.keys(pruned)).toEqual(['rec-a']);

    const tried = new Set(['rec-a', 'rec-b', 'rec-c']);
    const succeeded = new Set(['rec-b']);
    const plan = planImportClaimRetry(rows, tried, ['rec-c'], pruned, succeeded);
    expect(plan.retryIds).toEqual(['rec-a']);
    expect(plan.nextFailures).toEqual({});

    expect(summarizeImportClaimState(rows, ['rec-c'], pruned)).toEqual({
      claimingCount: 1,
      waitingCount: 1,
      failedCount: 1,
    });
  });

  it('copies text via Clipboard API and falls back to execCopy when clipboard rejects', async () => {
    expect(await copyIntegrationText('   ')).toBe(false);
    const writes: string[] = [];
    expect(
      await copyIntegrationText('whsec_demo', {
        clipboard: { writeText: async (text) => { writes.push(text); } },
      }),
    ).toBe(true);
    expect(writes).toEqual(['whsec_demo']);

    const execCopy = vi.fn(() => true);
    expect(
      await copyIntegrationText('{"ok":true}', {
        clipboard: { writeText: async () => Promise.reject(new Error('denied')) },
        execCopy,
      }),
    ).toBe(true);
    expect(execCopy).toHaveBeenCalledTimes(1);
  });
});

describe('mounted StrictMode workbench components (#9882)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;
  let savedNavigatorDescriptor: PropertyDescriptor | undefined;
  let savedLocationDescriptor: PropertyDescriptor | undefined;
  let clipboardWriteText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

  const renderMounted = async (node: ReactNode, locale: 'en' | 'vi' = 'en') => {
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
      await flushMicrotasks();
    });
  };

  beforeEach(() => {
    rpcState.client.clear();
    rpcState.modules = ['kernel', 'meetings'];
    rpcState.sandbox = true;
    rpcState.toastCalls.length = 0;
    vi.clearAllMocks();
    rpcState.importDiscardEmpty.mockResolvedValue({});

    const body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    savedLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: { assign: vi.fn() },
    });
    savedNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    clipboardWriteText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { clipboard: { writeText: clipboardWriteText } },
    });

    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
    if (savedLocationDescriptor) {
      Object.defineProperty(globalThis, 'location', savedLocationDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).location;
    }
    if (savedNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', savedNavigatorDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it('MeetingHookCard: supports nullable urlDraft, pauses on saved view.url, copies secret & secret-free sample JSON, and cancels confirmClear on Escape', async () => {
    const saved = hookView({ url: 'https://hooks.example.com/saved', fields: ['title'] });
    rpcState.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: saved });
    rpcState.client.setQueryData(['org', 'get'], { role: 'member' });
    rpcState.hookTest.mockResolvedValue({ eventId: 'evt-1', queued: true });
    rpcState.hookSet.mockResolvedValue({ ...saved, url: 'https://hooks.example.com/new', secret: 'whsec_test_only_1234' });

    await renderMounted(<MeetingHookCard />);

    // Open form
    const editBtn = container.querySelector('button[aria-expanded]');
    expect(editBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(editBtn);
      await flushMicrotasks();
    });

    // Clear URL input to '' -> must NOT snap back to saved view.url
    const input = container.querySelector('input[type="url"]');
    expect(input?.value).toBe('https://hooks.example.com/saved');
    await act(async () => {
      setInputValue(input, '');
      await flushMicrotasks();
    });
    expect(input?.value).toBe('');

    // Type an invalid draft URL -> Pause must still pause using saved view.url!
    await act(async () => {
      setInputValue(input, 'http://127.0.0.1/bad');
      await flushMicrotasks();
    });
    const pauseBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.hook.pause);
    expect(pauseBtn).toBeTruthy();
    expect(pauseBtn?.disabled).toBe(false);
    await act(async () => {
      clickNode(pauseBtn);
      await flushMicrotasks();
    });
    expect(rpcState.hookSet).toHaveBeenCalledWith({
      url: 'https://hooks.example.com/saved',
      fields: ['title'],
      enabled: false,
    });

    // Secret box shown with 1-click Copy secret button + aria-live="polite" status
    const copySecretBtn = container.querySelector('[data-testid="meeting-hook-copy-secret"]');
    expect(copySecretBtn).toBeTruthy();
    await act(async () => {
      clickNode(copySecretBtn);
      await flushMicrotasks();
    });
    expect(clipboardWriteText).toHaveBeenCalledWith('whsec_test_only_1234');
    const secretStatus = container.querySelector('[data-testid="meeting-hook-copy-secret-status"]');
    expect(secretStatus?.getAttribute('aria-live')).toBe('polite');
    expect(secretStatus?.textContent).toContain(en.meetings.hook.workbench.secretCopied);

    // Sample JSON copy is strictly secret-free
    const copySampleBtn = container.querySelector('[data-testid="meeting-hook-copy-sample"]');
    expect(container.querySelector('[data-testid="meeting-hook-field-count"]')?.textContent).toContain('1 of 4');
    await act(async () => {
      clickNode(copySampleBtn);
      await flushMicrotasks();
    });
    const sampleCopied = clipboardWriteText.mock.calls.at(-1)?.[0] ?? '';
    expect(sampleCopied).not.toContain('whsec_test_only_1234');
    expect(sampleCopied).toContain('"meeting.result_published"');

    // Open inline clear confirm -> IME Escape does NOT close, plain Escape DOES close
    const clearBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.hook.clear);
    await act(async () => {
      clickNode(clearBtn);
      await flushMicrotasks();
    });
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).toBeTruthy();
    await act(async () => {
      keyDownNode(dialog, 'Escape', { isComposing: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeTruthy();
    await act(async () => {
      keyDownNode(dialog, 'Escape');
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    // Checkbox labels carry >= 44px phone tap target
    const fieldLabels = container.querySelector('fieldset')?.querySelectorAll('label') ?? [];
    expect(fieldLabels.length).toBe(MEETING_HOOK_FIELDS.length);
    for (const label of fieldLabels) {
      expect(label.className).toContain('max-md:min-h-11');
    }
  });

  it('MeetingPlatforms: scopes OAuth spinner per provider, cancels disconnect on Escape, and runs unmount-safe Refresh all active', async () => {
    const cActive1 = platformConnection({ id: 'c-active-1', provider: 'zoom', displayName: 'a@example.test', status: 'active' });
    const cExpired = platformConnection({ id: 'c-expired', provider: 'google_meet', displayName: 'b@example.test', status: 'expired' });
    const cActive2 = platformConnection({ id: 'c-active-2', provider: 'microsoft_teams', displayName: 'c@example.test', status: 'active' });

    rpcState.client.setQueryData(['meetingPlatform', 'connections'], [cActive1, cExpired, cActive2]);
    rpcState.client.setQueryData(['meetingPlatform', 'providers'], ['google_meet', 'zoom', 'microsoft_teams']);

    const oauthDeferred = createDeferred<{ state: string; authorizeUrl: string }>();
    rpcState.platformConnectStart.mockReturnValue(oauthDeferred.promise);

    // Viewer (canConnect={false}) sees health summary but not Refresh all active (kernel requires editor role)
    await renderMounted(<MeetingPlatforms canConnect={false} />);
    expect(container.querySelector('[data-testid="meeting-platforms-health-text"]')?.textContent).toContain('2 working, 1 expired');
    expect(container.querySelector('[data-testid="meeting-platforms-refresh-all"]')).toBeNull();

    await renderMounted(<MeetingPlatforms canConnect />);

    // Health summary shows 2 working, 1 expired
    const healthText = container.querySelector('[data-testid="meeting-platforms-health-text"]');
    expect(healthText?.textContent).toContain('2 working, 1 expired');
    expect(container.querySelector('[data-testid="meeting-platform-teams-guide"]')?.className).toContain('max-md:min-h-11');

    // Click Connect Google -> ONLY Google spins, Zoom & Teams disabled without spinner
    const googleBtn = container.querySelector('[data-testid="meeting-platform-connect-google"]');
    const zoomBtn = container.querySelector('[data-testid="meeting-platform-connect-zoom"]');
    const teamsBtn = container.querySelector('[data-testid="meeting-platform-connect-teams"]');
    await act(async () => {
      clickNode(googleBtn);
      await flushMicrotasks();
    });
    expect(googleBtn?.getAttribute('data-loading')).toBe('');
    expect(zoomBtn?.getAttribute('data-loading')).toBeNull();
    expect(teamsBtn?.getAttribute('data-loading')).toBeNull();
    expect(zoomBtn?.disabled).toBe(true);

    // Reject OAuth start -> shows error, then Refresh all active clears stale start error
    await act(async () => {
      oauthDeferred.reject(new Error('oauth failed'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('oauth failed');

    // Disconnect confirm opens and closes on Escape
    const disconnectBtns = container.querySelectorAll('button').filter((b) => b.textContent === en.meetings.platform.settings.disconnect);
    await act(async () => {
      clickNode(disconnectBtns[0]);
      await flushMicrotasks();
    });
    const confirmBox = container.querySelector('[data-testid="meeting-platform-confirm"]');
    expect(confirmBox).toBeTruthy();
    await act(async () => {
      keyDownNode(confirmBox, 'Escape');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]')).toBeNull();

    // Refresh all active refreshes ONLY active connections sequentially and stops on unmount
    const firstRefresh = createDeferred<unknown>();
    rpcState.platformRefresh.mockImplementation((input) => {
      if (input.connectionId === 'c-active-1') return firstRefresh.promise;
      return Promise.resolve({});
    });
    const refreshAllBtn = container.querySelector('[data-testid="meeting-platforms-refresh-all"]');
    expect(refreshAllBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(refreshAllBtn);
      await flushMicrotasks();
    });
    // Stale start error cleared on action
    expect(container.textContent).not.toContain('oauth failed');
    expect(rpcState.platformRefresh).toHaveBeenCalledTimes(1);
    expect(rpcState.platformRefresh).toHaveBeenCalledWith({ connectionId: 'c-active-1' });

    // Unmount before first refresh finishes -> second active connection must NOT be called
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      firstRefresh.resolve({});
      await flushMicrotasks();
    });
    expect(rpcState.platformRefresh).toHaveBeenCalledTimes(1);
  });

  it('MeetingBotCard: isolates state across meetingId switches, uses useId(), supports Refresh status and 15m pause hint', async () => {
    const oldClaimedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const statusM1: BotStatus = {
      enabled: true,
      session: botSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: oldClaimedAt }),
    };
    const statusM2: BotStatus = {
      enabled: true,
      session: botSession({ sessionId: '01900000-0000-7000-8000-000000000020', status: 'claimed', captureOpen: true, noticeConfirmedAt: null }),
    };
    rpcState.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M1 }], statusM1);
    rpcState.client.setQueryData(['meetings', 'bot', 'status', { meetingId: M2 }], statusM2);
    rpcState.botStatusFetch.mockImplementation(async ({ meetingId }) => (meetingId === M1 ? statusM1 : statusM2));

    const stopDeferred = createDeferred<{ stopped: boolean; chunksDiscarded: number; liveLinesDeleted: number }>();
    rpcState.botStop.mockReturnValue(stopDeferred.promise);

    await renderMounted(<MeetingBotCard meetingId={M1} isRecorder meetingLanguage="en" />);

    // Dynamic useId() association (not hardcoded meeting-bot-title)
    const card = container.querySelector('[data-testid="meeting-bot-card"]');
    const labelledBy = card?.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(labelledBy).not.toBe('meeting-bot-title');
    expect(container.querySelector(`[id="${labelledBy}"]`)?.textContent).toBe(en.meetings.bot.title);

    // 15m wait-lapsed hint visible with aria-live="polite"
    const pausedHint = container.querySelector('[data-testid="meeting-bot-poll-paused"]');
    expect(pausedHint).toBeTruthy();
    expect(pausedHint?.getAttribute('aria-live')).toBe('polite');

    // Refresh status invokes status.refetch()
    rpcState.botStatusFetch.mockClear();
    const refreshBtn = container.querySelector('[data-testid="meeting-bot-refresh"]');
    expect(refreshBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(refreshBtn);
      await flushMicrotasks();
    });
    expect(rpcState.botStatusFetch).toHaveBeenCalledTimes(1);
    expect(rpcState.botStatusFetch).toHaveBeenCalledWith({ meetingId: M1 });

    // Trigger stopBot on M1, then switch to M2 before M1 resolves
    const acceptStop = container.querySelector('[data-testid="mock-confirm-accept"]');
    await act(async () => {
      clickNode(acceptStop);
      await flushMicrotasks();
    });
    expect(rpcState.botStop).toHaveBeenCalledWith({ meetingId: M1 });

    await renderMounted(<MeetingBotCard meetingId={M2} isRecorder meetingLanguage="en" />);

    // M1 stop resolves AFTER switch to M2 -> must NOT leak M1 stopped summary into M2
    await act(async () => {
      stopDeferred.resolve({ stopped: true, chunksDiscarded: 4, liveLinesDeleted: 9 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-bot-stopped-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-bot-poll-paused"]')).toBeNull();
  });

  it('ImportAutoClaim: preserves per-recording failures when sibling succeeds and prevents duplicate concurrent claims on Retry', async () => {
    const recA = stagedRecording({ id: 'rec-a', title: 'Recording A', meetingId: M1 });
    const recB = stagedRecording({ id: 'rec-b', title: 'Recording B', meetingId: M2 });
    rpcState.client.setQueryData(['meetingPlatform', 'recordings'], [recA, recB]);

    const claimA = createDeferred<{ fileId: string }>();
    const claimB = createDeferred<{ fileId: string }>();
    const claimA2 = createDeferred<{ fileId: string }>();
    let aCalls = 0;
    rpcState.claimImportedMedia.mockImplementation((_meetingId, recordingId) => {
      if (recordingId === 'rec-a') {
        aCalls += 1;
        return aCalls === 1 ? claimA.promise : claimA2.promise;
      }
      return claimB.promise;
    });

    await renderMounted(<ImportAutoClaim />);

    // Both A and B start claiming once (StrictMode-safe: no duplicates)
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="meeting-import-claiming"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="meeting-import-counts"]')?.textContent).toContain('2 active');

    // Recording A fails while Recording B is STILL in-flight -> Retry is disabled while claiming.length > 0
    await act(async () => {
      claimA.reject(new Error('disk busy'));
      await flushMicrotasks();
    });
    const retryBtn = container.querySelector('[data-testid="meeting-import-claim-retry"]');
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.className).toContain('max-md:min-h-11');
    expect(retryBtn?.disabled).toBe(true);
    expect(container.querySelector('[data-recording-id="rec-a"]')?.textContent).toContain('disk busy');

    // Recording B succeeds -> must NOT wipe Recording A's error, and Retry becomes enabled
    await act(async () => {
      claimB.resolve({ fileId: 'f-b' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-recording-id="rec-a"]')?.textContent).toContain('disk busy');
    const retryEnabled = container.querySelector('[data-testid="meeting-import-claim-retry"]');
    expect(retryEnabled?.disabled).toBe(false);

    // Click Retry -> ONLY retries failed rec-a, NEVER re-claims succeeded rec-b
    await act(async () => {
      clickNode(retryEnabled);
      await flushMicrotasks();
    });
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(3);
    expect(rpcState.claimImportedMedia.mock.calls[2]).toEqual([M1, 'rec-a']);

    // Cleanly unmount while retry is in-flight
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      claimA2.resolve({ fileId: 'f-a' });
      await flushMicrotasks();
    });
  });
});

describe('meeting-integrations-workbench VI/EN i18n parity & copy guardrails (#9882)', () => {
  it('keeps exact VI/EN parity and brand/length guardrails across all 4 workbench sub-objects', () => {
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['meetings.hook.workbench', en.meetings.hook.workbench, viMessages.meetings.hook.workbench],
      ['meetings.platform.settings.workbench', en.meetings.platform.settings.workbench, viMessages.meetings.platform.settings.workbench],
      ['meetings.platform.claim.workbench', en.meetings.platform.claim.workbench, viMessages.meetings.platform.claim.workbench],
      ['meetings.bot.workbench', en.meetings.bot.workbench, viMessages.meetings.bot.workbench],
    ];

    for (const [scope, enObj, viObj] of pairs) {
      const enEntries = flattenKeys(enObj).sort(([a], [b]) => a.localeCompare(b));
      const viEntries = flattenKeys(viObj).sort(([a], [b]) => a.localeCompare(b));
      expect(viEntries.map(([k]) => k), scope).toEqual(enEntries.map(([k]) => k));
      for (const [k, text] of [...enEntries, ...viEntries]) {
        expect(text.trim().length, `${scope}.${k}`).toBeGreaterThan(0);
        expect(text, `${scope}.${k}`).not.toMatch(/assistant|trợ lý|\bCrove\b|\bludy-|\u2014/i);
      }
      for (const [k, text] of viEntries) {
        expect(text.length, `vi ${scope}.${k}`).toBeLessThanOrEqual(140);
      }
    }
  });
});
