// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM, SSR, and pure-helper hardening tests for PlatformRecordings and ImportForm (#10946):
// 1. Org-switch reset and epoch/mount fencing across manualRefresh, importStart, dismiss (+ importDiscardEmpty), and Google Picker -> pick RPC.
// 2. Synchronous useRef concurrency locks with per-row mutual exclusion and mid-flight ImportDialog dismissal blocking.
// 3. Fail-closed runtime consent validation, Unicode NFC/invisible/bidi title scrubbing, and safe RecordingRow date/size/title guards.
// 4. Cancellable requestAnimationFrame focus scheduling on unmount/org-switch and unique React useId() DOM IDs.
// 5. Accessibility attributes (role="status", aria-busy, role="alert", labelTitle on pick/imported/reconnect links, aria-invalid/aria-describedby, >= 44px touch targets).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  importConsentNoticeVersionFor,
  type MeetingConsentPolicy,
  type MeetingPlatformConnectionView,
  type MeetingPlatformRecordingView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { GooglePickResult } from '../src/lib/google-picker.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  modules: ['kernel', 'meetings'] as string[],
  googlePicker: null as { apiKey: string; appId: string; clientId: string } | null,
  throwDateRangeError: false,
  toastCalls: [] as Array<{ message: string; variant?: string | undefined }>,
  refreshCalls: [] as Array<Record<string, unknown>>,
  refreshHandler: null as null | (() => Promise<unknown>),
  importStartCalls: [] as Array<Record<string, unknown>>,
  importStartHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  dismissCalls: [] as Array<{ recordingId: string }>,
  dismissHandler: null as null | ((input: { recordingId: string }) => Promise<unknown>),
  discardEmptyCalls: [] as Array<{ recordingId: string }>,
  discardEmptyHandler: null as null | ((input: { recordingId: string }) => Promise<unknown>),
  pickDriveCalls: 0,
  pickDriveHandler: null as null | (() => Promise<GooglePickResult>),
  pickRpcCalls: [] as Array<{ recordingId: string; fileId: string }>,
  pickRpcHandler: null as null | ((input: { recordingId: string; fileId: string }) => Promise<unknown>),
  dialogProps: {
    open: false,
    disablePointerDismissal: false,
    onOpenChange: undefined as undefined | ((open: boolean, details: { reason: string; cancel: () => void }) => void),
  },
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: state.modules,
    channels: { sandbox: true },
    googlePicker: state.googlePicker,
  }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant?: string) => {
    state.toastCalls.push({ message, variant });
  },
}));

vi.mock('../src/lib/google-picker.ts', () => ({
  pickDriveFile: () => {
    state.pickDriveCalls += 1;
    if (!state.pickDriveHandler) return Promise.resolve({ status: 'cancelled' } as GooglePickResult);
    return state.pickDriveHandler();
  },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    dateTime: (value: string) => {
      if (state.throwDateRangeError) throw new RangeError('Invalid time value');
      return `dt:${value.slice(0, 16)}`;
    },
    number: (value: number | bigint | string) => String(value),
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      hash,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      hash?: string;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: `${(to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}${hash ? `#${hash}` : ''}`,
          ...rest,
        },
        children,
      ),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({
      open,
      disablePointerDismissal,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      disablePointerDismissal?: boolean;
      onOpenChange?: (open: boolean, details: { reason: string; cancel: () => void }) => void;
      children?: ReactNode;
    }) => {
      state.dialogProps = {
        open: Boolean(open),
        disablePointerDismissal: Boolean(disablePointerDismissal),
        onOpenChange,
      };
      return open ? h('div', { role: 'dialog', 'data-testid': 'mock-import-dialog' }, children) : null;
    },
    DialogContent: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('div', { 'data-slot': 'dialog-content', className }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      onCheckedChange,
      ...rest
    }: {
      id?: string;
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    } & Record<string, unknown>) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        id,
        'aria-checked': String(Boolean(checked)),
        'data-slot': 'checkbox',
        'data-testid': rest['data-testid'],
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const fallbackClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const callRoute = async (route: string, input: unknown) => {
    if (route === 'meetingPlatform.refresh') {
      state.refreshCalls.push((input ?? {}) as Record<string, unknown>);
      return state.refreshHandler ? state.refreshHandler() : { queued: true };
    }
    if (route === 'meetings.importStart') {
      const typed = (input ?? {}) as Record<string, unknown>;
      state.importStartCalls.push(typed);
      return state.importStartHandler ? state.importStartHandler(typed) : { meetingId: 'm-new' };
    }
    if (route === 'meetingPlatform.dismiss') {
      const typed = input as { recordingId: string };
      state.dismissCalls.push(typed);
      return state.dismissHandler ? state.dismissHandler(typed) : { ok: true };
    }
    if (route === 'meetings.importDiscardEmpty') {
      const typed = input as { recordingId: string };
      state.discardEmptyCalls.push(typed);
      return state.discardEmptyHandler ? state.discardEmptyHandler(typed) : { removed: 1 };
    }
    if (route === 'meetingPlatform.pick') {
      const typed = input as { recordingId: string; fileId: string };
      state.pickRpcCalls.push(typed);
      return state.pickRpcHandler ? state.pickRpcHandler(typed) : { ok: true };
    }
    throw new Error(`unexpected rpc call: ${route}`);
  };
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return (input: unknown) => callRoute(path.join('.'), input);
        }
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: fallbackClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers input/change listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ImportForm,
  PlatformRecordings,
  resolveImportConsentMethod,
  safeFormatRecordingDateTime,
  safeFormatRecordingSize,
  sanitizeImportTitle,
  sanitizeRecordingTitle,
} = await import('../src/components/meeting-recordings.tsx');

const KEYS = {
  connections: ['meetingPlatform', 'connections'],
  recordings: ['meetingPlatform', 'recordings'],
  org: ['org', 'get'],
  policy: ['meetings', 'consentPolicy', 'get', {}],
};

const sampleConnection = (over: Partial<MeetingPlatformConnectionView> = {}): MeetingPlatformConnectionView => ({
  id: 'conn-1',
  provider: 'zoom',
  displayName: 'linh@example.test',
  status: 'active',
  statusReason: null,
  lastSyncedAt: '2026-12-20T02:00:00.000Z',
  connectedAt: '2026-12-19T02:00:00.000Z',
  ...over,
});

const sampleRecording = (over: Partial<MeetingPlatformRecordingView> = {}): MeetingPlatformRecordingView => ({
  id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01',
  connectionId: 'conn-1',
  provider: 'zoom',
  title: 'Họp khách A',
  startedAt: '2026-12-20T02:00:00.000Z',
  lengthSeconds: 1800,
  sizeBytes: 5 * 1024 * 1024,
  hasAudio: true,
  hasVideo: false,
  hasTranscript: false,
  videoImportMaxBytes: null,
  picked: false,
  status: 'suggested',
  meetingId: null,
  errorCode: null,
  matchedMeeting: null,
  ...over,
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing input');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing select');
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing clickable node');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing form');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushMicrotasks(turns = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  });
}

function makeQueryClient(opts: {
  connections?: MeetingPlatformConnectionView[];
  recordings?: MeetingPlatformRecordingView[];
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  policy?: MeetingConsentPolicy;
} = {}): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  qc.setQueryData(KEYS.org, { role: opts.role ?? 'member' });
  qc.setQueryData(KEYS.policy, { policy: opts.policy ?? 'standard' });
  if (opts.connections !== undefined) qc.setQueryData(KEYS.connections, opts.connections);
  if (opts.recordings !== undefined) qc.setQueryData(KEYS.recordings, opts.recordings);
  return qc;
}

describe('PlatformRecordings pure hardening helpers (#10946)', () => {
  it('scrubs invisible/bidi/control/line-separator/lone-surrogate chars, NFC-normalizes Vietnamese, rejects invisible-only titles, and bounds surrogate-safely to 200 code units', () => {
    expect(sanitizeRecordingTitle('  \u202EHo\u0323p\u200B kha\u0301ch A\u2028\u2029\u0007  ')).toBe('Họp khách A');
    expect(sanitizeRecordingTitle('\u200B\u200C\u200D\u202E\u2028\u2029\u0000\u001F\uFEFF\u3164   ')).toBe('');
    expect(sanitizeRecordingTitle(null)).toBe('');
    expect(sanitizeRecordingTitle(undefined)).toBe('');
    expect(sanitizeRecordingTitle(42)).toBe('');
    expect(sanitizeRecordingTitle(`A\uD800B\uDC00C`)).toBe('ABC');

    // Surrogate pair (emoji = 2 UTF-16 code units) placed across index 199..201 must not be split.
    const boundary = `${'a'.repeat(199)}😀tail`;
    const capped = sanitizeImportTitle(boundary);
    expect(capped.length).toBeLessThanOrEqual(200);
    expect(capped).toBe('a'.repeat(199));
  });

  it('validates import consent method fail-closed for empty, platform_notice under strict, and unrecognized policies', () => {
    expect(resolveImportConsentMethod('standard', '')).toBe('platform_notice');
    expect(resolveImportConsentMethod('standard', 'platform_notice')).toBe('platform_notice');
    expect(resolveImportConsentMethod('strict', '')).toBeNull();
    expect(resolveImportConsentMethod('strict', 'platform_notice')).toBeNull();
    expect(resolveImportConsentMethod('strict', 'told_at_start')).toBeNull();
    expect(resolveImportConsentMethod('strict', null)).toBeNull();
    expect(resolveImportConsentMethod('strict', 'in_invite')).toBe('in_invite');
    expect(resolveImportConsentMethod('strict', 'in_writing')).toBe('in_writing');
    expect(resolveImportConsentMethod('unknown_policy', 'in_invite')).toBeNull();
    expect(resolveImportConsentMethod(undefined, 'platform_notice')).toBeNull();
  });

  it('guards invalid timestamps, RangeError formatters, and negative/NaN/Infinity byte sizes', () => {
    expect(safeFormatRecordingDateTime('2026-12-20T02:00:00.000Z', (v) => `ok:${v.slice(0, 10)}`)).toBe('ok:2026-12-20');
    expect(safeFormatRecordingDateTime('not-a-date', () => 'should-not-call')).toBeNull();
    expect(safeFormatRecordingDateTime('', () => 'should-not-call')).toBeNull();
    expect(safeFormatRecordingDateTime(null, () => 'should-not-call')).toBeNull();
    expect(safeFormatRecordingDateTime('2026-12-20T02:00:00.000Z', () => 'Invalid Date')).toBeNull();
    expect(
      safeFormatRecordingDateTime('2026-12-20T02:00:00.000Z', () => {
        throw new RangeError('Invalid time value');
      }),
    ).toBeNull();

    expect(safeFormatRecordingSize(0, String)).toBe('0 B');
    expect(safeFormatRecordingSize(5 * 1024 * 1024, String)).toBe('5 MB');
    expect(safeFormatRecordingSize(-1, String)).toBeNull();
    expect(safeFormatRecordingSize(Number.NaN, String)).toBeNull();
    expect(safeFormatRecordingSize(Number.POSITIVE_INFINITY, String)).toBeNull();
    expect(safeFormatRecordingSize(Number.NEGATIVE_INFINITY, String)).toBeNull();
    expect(safeFormatRecordingSize(null, String)).toBeNull();
    expect(safeFormatRecordingSize('1024', String)).toBeNull();
  });
});

describe('PlatformRecordings & ImportForm StrictMode DOM hardening (#10946)', () => {
  const domHarness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.modules = ['kernel', 'meetings'];
    state.googlePicker = null;
    state.throwDateRangeError = false;
    state.toastCalls = [];
    state.refreshCalls = [];
    state.refreshHandler = null;
    state.importStartCalls = [];
    state.importStartHandler = null;
    state.dismissCalls = [];
    state.dismissHandler = null;
    state.discardEmptyCalls = [];
    state.discardEmptyHandler = null;
    state.pickDriveCalls = 0;
    state.pickDriveHandler = null;
    state.pickRpcCalls = [];
    state.pickRpcHandler = null;
    state.dialogProps = { open: false, disablePointerDismissal: false, onOpenChange: undefined };

    const body = domHarness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function renderNode(qc: QueryClient, node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={qc}>
            <IntlProvider locale={locale} messages={catalog(locale)}>
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
    });
  }

  it('resets modal, bucket/provider filters, search query, and manualRefresh state on org switch and fences late manualRefresh responses', async () => {
    const refreshDeferred = deferred<{ queued: true }>();
    state.refreshHandler = () => refreshDeferred.promise;

    const rows = [
      sampleRecording({ id: 'r1', provider: 'zoom', title: 'Họp tuần 1' }),
      sampleRecording({ id: 'r2', provider: 'google_meet', title: 'Họp tuần 2', status: 'failed', errorCode: 'download_failed' }),
      sampleRecording({ id: 'r3', provider: 'zoom', title: 'Họp tuần 3' }),
      sampleRecording({ id: 'r4', provider: 'microsoft_teams', title: 'Họp tuần 4' }),
    ];
    const qc = makeQueryClient({ connections: [sampleConnection()], recordings: rows });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    await renderNode(qc, <PlatformRecordings slug="org-a" />);

    // Activate filters, search query, open ImportDialog, and trigger manualRefresh in org-a.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recordings-filter-ready"]'));
      clickNode(container.querySelector('[data-testid="meeting-recordings-provider-zoom"]'));
      typeInput(container.querySelector('[data-testid="meeting-recordings-search"]'), 'tuần 1');
      clickNode(container.querySelector('[data-testid="meeting-recording-import"]'));
      clickNode(container.querySelector('[data-testid="meeting-recordings-refresh"]'));
    });

    expect(container.querySelector('[data-testid="mock-import-dialog"]')).not.toBeNull();
    expect(state.refreshCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-recordings-refresh"]')?.disabled).toBe(true);

    // Switch org while manualRefresh is still in flight.
    await renderNode(qc, <PlatformRecordings slug="org-b" />);

    expect(container.querySelector('[data-testid="mock-import-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-recordings-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="meeting-recordings-provider-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="meeting-recordings-search"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="meeting-recordings-refresh"]')?.disabled).toBe(false);

    // Resolve stale org-a manualRefresh: no toast and no cache invalidation on org-b.
    await act(async () => {
      refreshDeferred.resolve({ queued: true });
    });
    await flushMicrotasks();

    expect(state.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('fences post-Picker orpc.meetingPlatform.pick.call when org switches or component unmounts while Google Picker is open', async () => {
    state.googlePicker = { apiKey: 'test-key', appId: 'test-app', clientId: 'test-client' };
    const pickDeferredA = deferred<GooglePickResult>();
    state.pickDriveHandler = () => pickDeferredA.promise;

    const meetVideo = sampleRecording({
      id: 'meet-1',
      provider: 'google_meet',
      title: 'Họp Meet',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      videoImportMaxBytes: 2 * 1024 ** 3,
      picked: false,
    });
    const qc = makeQueryClient({ connections: [sampleConnection({ provider: 'google_meet' })], recordings: [meetVideo] });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    await renderNode(qc, <PlatformRecordings slug="org-a" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recording-pick"]'));
    });
    expect(state.pickDriveCalls).toBe(1);

    // Switch to org-b before Google Picker finishes.
    await renderNode(qc, <PlatformRecordings slug="org-b" />);

    await act(async () => {
      pickDeferredA.resolve({ status: 'picked', fileId: 'drive-file-from-org-a' });
    });
    await flushMicrotasks();

    // Critical tenancy invariant: org-a's picked Drive fileId must NEVER bind against org-b.
    expect(state.pickRpcCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Also verify unmount fencing.
    const pickDeferredUnmount = deferred<GooglePickResult>();
    state.pickDriveHandler = () => pickDeferredUnmount.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recording-pick"]'));
    });
    expect(state.pickDriveCalls).toBe(2);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      pickDeferredUnmount.resolve({ status: 'picked', fileId: 'drive-file-after-unmount' });
    });
    await flushMicrotasks();

    expect(state.pickRpcCalls).toHaveLength(0);
  });

  it('fences dismiss + importDiscardEmpty and in-flight importStart across org switches', async () => {
    const dismissDeferred = deferred<{ ok: true }>();
    state.dismissHandler = () => dismissDeferred.promise;

    const failedRow = sampleRecording({
      id: 'fail-1',
      status: 'failed',
      errorCode: 'download_failed',
      meetingId: 'm-empty',
    });
    const qc = makeQueryClient({ connections: [sampleConnection()], recordings: [failedRow] });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    await renderNode(qc, <PlatformRecordings slug="org-a" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recording-dismiss"]'));
    });
    expect(state.dismissCalls).toEqual([{ recordingId: 'fail-1' }]);

    await renderNode(qc, <PlatformRecordings slug="org-b" />);

    await act(async () => {
      dismissDeferred.resolve({ ok: true });
    });
    await flushMicrotasks();

    expect(state.discardEmptyCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Now test importStart fencing across org switch (both success and CONSENT_METHOD_NOT_ALLOWED error fences).
    const importDeferred = deferred<{ meetingId: string }>();
    state.importStartHandler = () => importDeferred.promise;
    const readyRow = sampleRecording({ id: 'ready-1', status: 'suggested' });
    qc.setQueryData(KEYS.recordings, [readyRow]);
    await renderNode(qc, <PlatformRecordings slug="org-b" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recording-import"]'));
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    expect(state.importStartCalls).toHaveLength(1);

    await renderNode(qc, <PlatformRecordings slug="org-c" />);
    expect(container.querySelector('[data-testid="mock-import-dialog"]')).toBeNull();

    await act(async () => {
      importDeferred.resolve({ meetingId: 'm-org-b' });
    });
    await flushMicrotasks();

    expect(state.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Fenced CONSENT_METHOD_NOT_ALLOWED rejection across org switch must not invalidate consentPolicy in org-d.
    const importErrDeferred = deferred<{ meetingId: string }>();
    state.importStartHandler = () => importErrDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recording-import"]'));
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    expect(state.importStartCalls).toHaveLength(2);

    await renderNode(qc, <PlatformRecordings slug="org-d" />);
    await act(async () => {
      importErrDeferred.reject(Object.assign(new Error('CONSENT_METHOD_NOT_ALLOWED'), { data: { code: 'CONSENT_METHOD_NOT_ALLOWED' } }));
    });
    await flushMicrotasks();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('completes same-org dismiss cleanup and Google Picker pick RPC even if the row unmounts from a filter change', async () => {
    state.googlePicker = { apiKey: 'test-key', appId: 'test-app', clientId: 'test-client' };
    const dismissDeferred = deferred<{ ok: true }>();
    state.dismissHandler = () => dismissDeferred.promise;
    const pickDeferred = deferred<GooglePickResult>();
    state.pickDriveHandler = () => pickDeferred.promise;

    const failedRow = sampleRecording({
      id: 'fail-same-org',
      provider: 'zoom',
      status: 'failed',
      errorCode: 'download_failed',
      meetingId: 'm-empty-same-org',
    });
    const meetRow = sampleRecording({
      id: 'meet-same-org',
      provider: 'google_meet',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      videoImportMaxBytes: 2 * 1024 ** 3,
      picked: false,
      status: 'suggested',
    });
    const qc = makeQueryClient({ connections: [sampleConnection()], recordings: [failedRow, meetRow] });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    await renderNode(qc, <PlatformRecordings slug="org-a" />);

    // Start dismiss on failedRow and pick on meetRow, then switch bucket filter to hide both rows in the same org.
    await act(async () => {
      const rows = container.querySelectorAll('[data-testid="meeting-recording"]');
      clickNode(rows[0]?.querySelector('[data-testid="meeting-recording-dismiss"]') ?? null);
      clickNode(rows[1]?.querySelector('[data-testid="meeting-recording-pick"]') ?? null);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recordings-filter-failed"]'));
    });
    // Now filter to ready so failedRow unmounts while its dismiss is still in flight; then switch back to failed so meetRow unmounts while its pick is in flight.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recordings-filter-ready"]'));
    });
    await act(async () => {
      dismissDeferred.resolve({ ok: true });
    });
    await flushMicrotasks();

    expect(state.discardEmptyCalls).toEqual([{ recordingId: 'fail-same-org' }]);
    expect(invalidateSpy).toHaveBeenCalled();

    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recordings-filter-failed"]'));
    });
    await act(async () => {
      pickDeferred.resolve({ status: 'picked', fileId: 'drive-file-same-org' });
    });
    await flushMicrotasks();

    expect(state.pickRpcCalls).toEqual([{ recordingId: 'meet-same-org', fileId: 'drive-file-same-org' }]);
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it('enforces synchronous ref locks on manualRefresh, ImportForm.submit, and per-row mutual exclusion between pick and dismiss, and blocks mid-flight dialog dismissal', async () => {
    state.googlePicker = { apiKey: 'test-key', appId: 'test-app', clientId: 'test-client' };
    const refreshDeferred = deferred<{ queued: true }>();
    state.refreshHandler = () => refreshDeferred.promise;
    const pickDeferred = deferred<GooglePickResult>();
    state.pickDriveHandler = () => pickDeferred.promise;
    const importDeferred = deferred<{ meetingId: string }>();
    state.importStartHandler = () => importDeferred.promise;

    const meetRow = sampleRecording({
      id: 'meet-lock',
      provider: 'google_meet',
      title: 'Họp Meet Lock',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      videoImportMaxBytes: 2 * 1024 ** 3,
      picked: false,
    });
    const audioRow = sampleRecording({ id: 'audio-lock', title: 'Họp Audio Lock' });
    const qc = makeQueryClient({ connections: [sampleConnection()], recordings: [meetRow, audioRow] });

    await renderNode(qc, <PlatformRecordings slug="org-a" />);

    // 1. Rapid double-click on Refresh fires only once.
    await act(async () => {
      const btn = container.querySelector('[data-testid="meeting-recordings-refresh"]');
      clickNode(btn);
      clickNode(btn);
    });
    expect(state.refreshCalls).toHaveLength(1);
    await act(async () => {
      refreshDeferred.resolve({ queued: true });
    });
    await flushMicrotasks();

    // 2. Rapid double-click on Pick fires only once AND blocks Dismiss ("Bỏ qua") while Picker is open.
    await act(async () => {
      const pickBtn = container.querySelector('[data-testid="meeting-recording-pick"]');
      const rows = container.querySelectorAll('[data-testid="meeting-recording"]');
      const meetDismissBtn = rows[0]?.querySelector('[data-testid="meeting-recording-dismiss"]') ?? null;
      clickNode(pickBtn);
      clickNode(pickBtn);
      clickNode(meetDismissBtn);
    });
    expect(state.pickDriveCalls).toBe(1);
    expect(state.dismissCalls).toHaveLength(0);
    await act(async () => {
      pickDeferred.resolve({ status: 'cancelled' });
    });
    await flushMicrotasks();

    // 3. Open ImportDialog on audioRow, double-submit in same tick -> only 1 importStart RPC, and block Escape/backdrop/Cancel mid-flight.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-recording-import"]'));
    });
    expect(container.querySelector('[data-testid="mock-import-dialog"]')).not.toBeNull();

    const escapeCancel = vi.fn();
    const backdropCancel = vi.fn();
    await act(async () => {
      const form = container.querySelector('[data-testid="meeting-import-form"]');
      submitForm(form);
      submitForm(form);
      // Mid-flight Escape, backdrop press, and Cancel click must all be blocked synchronously.
      state.dialogProps.onOpenChange?.(false, { reason: 'escape-key', cancel: escapeCancel });
      state.dialogProps.onOpenChange?.(false, { reason: 'outside-press', cancel: backdropCancel });
      clickNode(container.querySelector('[data-testid="meeting-import-cancel"]'));
    });
    expect(state.importStartCalls).toHaveLength(1);
    expect(escapeCancel).toHaveBeenCalledTimes(1);
    expect(backdropCancel).toHaveBeenCalledTimes(1);
    expect(state.dialogProps.disablePointerDismissal).toBe(true);
    expect(container.querySelector('[data-testid="mock-import-dialog"]')).not.toBeNull();

    // Once importStart settles with an error, Escape can dismiss the dialog again.
    await act(async () => {
      importDeferred.reject(new Error('network down'));
    });
    await flushMicrotasks();

    const afterErrorCancel = vi.fn();
    await act(async () => {
      state.dialogProps.onOpenChange?.(false, { reason: 'escape-key', cancel: afterErrorCancel });
    });
    expect(afterErrorCancel).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mock-import-dialog"]')).toBeNull();
  });

  it('scrubs invisible/bidi chars + NFC-normalizes title on 1-click standard import and fails closed on invisible-only titles and strict consent', async () => {
    // 1. Standard policy: NFD + bidi/invisible title submits NFC clean title with platform_notice (1-click preserved).
    const qcStd = makeQueryClient({ connections: [sampleConnection()], policy: 'standard' });
    const onDoneStd = vi.fn();
    await renderNode(qcStd, <ImportForm key="std" recording={sampleRecording({ title: '  \u202EHo\u0323p\u200B kha\u0301ch A\u2028 ' })} onDone={onDoneStd} onCancel={() => undefined} />);

    const titleInput = container.querySelector('[data-testid="meeting-import-title"]');
    expect(titleInput?.value).toBe('Họp khách A');
    expect(titleInput?.getAttribute('aria-invalid')).toBeNull();

    // Invisible-only title sets aria-invalid + aria-describedby and blocks programmatic submit.
    await act(async () => {
      typeInput(titleInput, '\u200B\u202E\u2028\u2029\u0007   ');
    });
    expect(titleInput?.getAttribute('aria-invalid')).toBe('true');
    const describedBy = titleInput?.getAttribute('aria-describedby') ?? '';
    expect(describedBy).not.toBe('');
    expect(container.querySelector(`[id="${describedBy}"]`)?.getAttribute('role')).toBe('alert');
    expect(container.querySelector('[data-testid="meeting-import-submit"]')?.disabled).toBe(true);

    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    expect(state.importStartCalls).toHaveLength(0);

    // Restore valid NFD + bidi title -> submits clean NFC title.
    await act(async () => {
      typeInput(titleInput, ' \u202EHo\u0323p\u200B kha\u0301ch B\u200F ');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    await flushMicrotasks();

    expect(state.importStartCalls).toHaveLength(1);
    expect(state.importStartCalls[0]).toMatchObject({
      title: 'Họp khách B',
      consentMethod: 'platform_notice',
      consentNoticeVersion: importConsentNoticeVersionFor('platform_notice'),
      consentConfirmed: true,
    });
    expect(onDoneStd).toHaveBeenCalledTimes(1);

    // 2. Strict policy: fail closed when empty or platform_notice, wire aria-invalid/aria-describedby, succeed with in_writing + checkbox.
    state.importStartCalls = [];
    const qcStrict = makeQueryClient({ connections: [sampleConnection()], policy: 'strict' });
    const onDoneStrict = vi.fn();
    await renderNode(qcStrict, <ImportForm key="strict" recording={sampleRecording()} onDone={onDoneStrict} onCancel={() => undefined} />);

    const consentSelect = container.querySelector('[data-testid="meeting-import-consent-method"]');
    expect(consentSelect?.getAttribute('aria-invalid')).toBe('true');
    const strictDesc = consentSelect?.getAttribute('aria-describedby') ?? '';
    expect(strictDesc).not.toBe('');
    expect(container.querySelector(`[id="${strictDesc}"]`)?.getAttribute('data-testid')).toBe('meeting-import-strict');

    // Programmatic submit with empty consent method fails closed.
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    expect(state.importStartCalls).toHaveLength(0);

    // Selecting in_writing clears consent aria-invalid, still blocks until checkbox ticked.
    await act(async () => {
      setSelectValue(consentSelect, 'in_writing');
    });
    expect(consentSelect?.getAttribute('aria-invalid')).toBeNull();
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    expect(state.importStartCalls).toHaveLength(0);

    // Tick consent checkbox -> succeeds with in_writing and written notice version.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-import-consent"]'));
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-import-form"]'));
    });
    await flushMicrotasks();

    expect(state.importStartCalls).toHaveLength(1);
    expect(state.importStartCalls[0]).toMatchObject({
      consentMethod: 'in_writing',
      consentNoticeVersion: importConsentNoticeVersionFor('in_writing'),
      consentConfirmed: true,
    });
    expect(onDoneStrict).toHaveBeenCalledTimes(1);
  });

  it('tracks and cancels pending requestAnimationFrame focus callbacks on org switch and unmount, and focuses scoped IDs when active', async () => {
    const rafCallbacks = new Map<number, () => void>();
    const cancelledIds: number[] = [];
    let nextRafId = 100;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = ++nextRafId;
      rafCallbacks.set(id, () => cb(0));
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelledIds.push(id);
      rafCallbacks.delete(id);
    }) as typeof cancelAnimationFrame;

    try {
      const rows = [
        sampleRecording({ id: 'r1', title: 'Alpha' }),
        sampleRecording({ id: 'r2', title: 'Beta' }),
        sampleRecording({ id: 'r3', title: 'Gamma' }),
        sampleRecording({ id: 'r4', title: 'Delta' }),
      ];
      const qc = makeQueryClient({ connections: [sampleConnection()], recordings: rows });

      await renderNode(qc, <PlatformRecordings slug="org-a" />);

      // Trigger clearSearch -> schedules RAF.
      await act(async () => {
        typeInput(container.querySelector('[data-testid="meeting-recordings-search"]'), 'Alpha');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-recordings-search-clear"]'));
      });
      const firstHandle = nextRafId;
      expect(rafCallbacks.has(firstHandle)).toBe(true);

      // Org switch before RAF runs cancels pending handle.
      await renderNode(qc, <PlatformRecordings slug="org-b" />);
      expect(cancelledIds).toContain(firstHandle);

      // Schedule another RAF and verify active focus lands on scoped search input.
      await act(async () => {
        typeInput(container.querySelector('[data-testid="meeting-recordings-search"]'), 'Beta');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-recordings-search-clear"]'));
      });
      const secondHandle = nextRafId;
      const runSecond = rafCallbacks.get(secondHandle);
      expect(runSecond).toBeDefined();
      await act(async () => {
        runSecond?.();
      });
      expect(document.activeElement).toBe(container.querySelector('[data-testid="meeting-recordings-search"]'));

      // Schedule third RAF and verify unmount cancels it.
      await act(async () => {
        typeInput(container.querySelector('[data-testid="meeting-recordings-search"]'), 'Gamma');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-recordings-search-clear"]'));
      });
      const thirdHandle = nextRafId;
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
      expect(cancelledIds).toContain(thirdHandle);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('scopes all DOM IDs via useId() across concurrent instances and satisfies a11y + corrupt row resilience in SSR and DOM', () => {
    state.googlePicker = { apiKey: 'test-key', appId: 'test-app', clientId: 'test-client' };

    // 1. Concurrent PlatformRecordings & ImportForm instances must have zero duplicate IDs and no legacy hardcoded IDs.
    const qc = makeQueryClient({
      connections: [sampleConnection()],
      recordings: [
        sampleRecording({ id: 'r1', title: 'A' }),
        sampleRecording({ id: 'r2', title: 'B' }),
        sampleRecording({ id: 'r3', title: 'C' }),
        sampleRecording({ id: 'r4', title: 'D' }),
      ],
      policy: 'strict',
    });
    const dualHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <div>
            <PlatformRecordings slug="org-a" />
            <PlatformRecordings slug="org-b" />
            <ImportForm recording={sampleRecording({ id: 'f1' })} onDone={() => undefined} onCancel={() => undefined} />
            <ImportForm recording={sampleRecording({ id: 'f2' })} onDone={() => undefined} onCancel={() => undefined} />
          </div>
        </IntlProvider>
      </QueryClientProvider>,
    );

    const ids = Array.from(dualHtml.matchAll(/\bid="([^"]+)"/g), (m) => m[1]!);
    expect(ids.length).toBeGreaterThanOrEqual(16);
    expect(new Set(ids).size).toBe(ids.length);
    for (const legacyId of [
      'import-title',
      'import-lang',
      'import-vis',
      'import-template',
      'import-consent-method',
      'import-consent',
      'meeting-recordings-title',
      'meeting-recordings-filter-all',
      'meeting-recordings-search',
    ]) {
      expect(ids).not.toContain(legacyId);
    }

    // Every label htmlFor and section aria-labelledby references a real scoped ID.
    const idSet = new Set(ids);
    for (const ref of Array.from(dualHtml.matchAll(/\b(?:for|aria-labelledby)="([^"]+)"/g), (m) => m[1]!)) {
      expect(idSet.has(ref), `dangling reference: ${ref}`).toBe(true);
    }

    // 2. Loading skeleton carries role="status" and aria-busy="true".
    const qcLoading = makeQueryClient({ connections: [sampleConnection()] });
    const loadingHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcLoading}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <PlatformRecordings slug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    const loadingDiv = /<div[^>]*data-testid="meeting-recordings-loading"[^>]*>/.exec(loadingHtml)?.[0] ?? '';
    expect(loadingDiv).toContain('role="status"');
    expect(loadingDiv).toContain('aria-busy="true"');

    // 3. A11y checks on imported link, connection_expired link, failed alert, pickButton labelTitle, and corrupt row fields.
    state.throwDateRangeError = true;
    const qcRows = makeQueryClient({
      connections: [sampleConnection()],
      recordings: [
        sampleRecording({
          id: 'r-imported',
          provider: 'google_meet',
          title: 'Họp tổng kết',
          hasAudio: false,
          hasVideo: false,
          hasTranscript: true,
          status: 'imported',
          meetingId: 'm-99',
          startedAt: 'not-a-date',
          sizeBytes: -100,
          lengthSeconds: Number.NaN,
        }),
        sampleRecording({
          id: 'r-expired',
          provider: 'zoom',
          title: '\u200B\u202E  ',
          status: 'failed',
          errorCode: 'connection_expired',
          startedAt: '2026-12-20T02:00:00.000Z',
          sizeBytes: Number.POSITIVE_INFINITY,
        }),
        sampleRecording({
          id: 'r-pick',
          provider: 'google_meet',
          title: 'Họp Drive',
          hasAudio: false,
          hasVideo: true,
          hasTranscript: false,
          videoImportMaxBytes: 2 * 1024 ** 3,
          picked: false,
          status: 'suggested',
        }),
      ],
    });
    const rowsHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcRows}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <PlatformRecordings slug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );

    const openLink = /<a[^>]*data-testid="meeting-recording-open"[^>]*>/.exec(rowsHtml)?.[0] ?? '';
    expect(openLink).toContain(
      `aria-label="${viMessages.meetings.platform.recordings.imported} (Họp tổng kết (${viMessages.meetings.platform.recordings.offerTranscript}))"`,
    );
    expect(openLink).toContain('max-md:min-h-11');

    const reconnectLink = /<a[^>]*data-testid="meeting-recording-reconnect"[^>]*>/.exec(rowsHtml)?.[0] ?? '';
    expect(reconnectLink).toContain(
      `aria-label="${viMessages.meetings.platform.settings.title} (${viMessages.meetings.platform.recordings.untitled})"`,
    );
    expect(reconnectLink).toContain('max-md:min-h-11');

    const errorP = /<p[^>]*data-testid="meeting-recording-error"[^>]*>/.exec(rowsHtml)?.[0] ?? '';
    expect(errorP).toContain('role="alert"');

    const pickBtn = /<button[^>]*data-testid="meeting-recording-pick"[^>]*>/.exec(rowsHtml)?.[0] ?? '';
    expect(pickBtn).toContain(`aria-label="${viMessages.meetings.platform.recordings.pickOf.replace('{title}', 'Họp Drive')}"`);
    expect(pickBtn).toContain('max-md:min-h-11');

    // Corrupt size/date never rendered NaN, Infinity, negative B, or Invalid Date.
    expect(rowsHtml).not.toContain('Invalid Date');
    expect(rowsHtml).not.toContain('NaN');
    expect(rowsHtml).not.toContain('Infinity');
    expect(rowsHtml).not.toContain('-100 B');
    // Invisible-only title fell back to untitled.
    expect(rowsHtml).toContain(viMessages.meetings.platform.recordings.untitled);
    // English parity sanity check for imported link label.
    const enHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcRows}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <PlatformRecordings slug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(enHtml).toContain(en.meetings.platform.recordings.imported);
  });
});
