// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression suite for global Meetings recording UI surfaces (#11221):
// 1. RecordingChip: slug-scoped recordingNow query key (no cross-org leakage), non-empty meetingId guard,
//    safe elapsed-time helper (throwing local.elapsedMs, NaN/negative/non-finite/future startedAt), and 44 px targets.
// 2. RecordingHost: setRecorderNavigator(null) unmount cleanup, ref-locked stopAndSave deduplication on rapid
//    org switches / StrictMode, and clean rejection/throw swallowing without unhandled rejections.
// 3. RecordingNotice: copy request sequence + mounted ref race fencing on language switch, prop change, overlapping
//    copies, and unmount; missing navigator.clipboard fallback to failed; aria-live="polite" and 44 px targets.
// 4. RecordingStoppedNote: unknown/prototype stop-reason fallback to 'unknown' (no MISSING_MESSAGE) and
//    Number.isFinite(Date.parse(endedAt)) validation (no "Invalid Date").
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECORDING_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { RecorderSnapshot } from '../src/lib/recording-controller.ts';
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

const IDLE_RECORDER: RecorderSnapshot = {
  phase: 'idle',
  error: null,
  busyId: null,
  withVideo: false,
  liveNotes: false,
  slug: null,
  meetingId: null,
  stream: null,
  context: null,
};

const mocks = vi.hoisted(() => {
  const recorderListeners = new Set<() => void>();
  let snapshot: RecorderSnapshot = {
    phase: 'idle',
    error: null,
    busyId: null,
    withVideo: false,
    liveNotes: false,
    slug: null,
    meetingId: null,
    stream: null,
    context: null,
  };
  return {
    slug: 'org-a' as string | undefined,
    remoteBySlug: {} as Record<string, { meetingId: string; startedAt: string } | null>,
    recordingNowFetches: [] as Array<string | undefined>,
    navigateCalls: [] as Array<{ to: string; params?: Record<string, string> }>,
    navigateHandler: null as ((args: { to: string; params?: Record<string, string> }) => unknown) | null,
    navigatorHistory: [] as Array<((orgSlug: string, id: string) => void) | null>,
    translatorCalls: 0,
    stopAndSaveCalls: 0,
    stopAndSaveHandler: null as (() => Promise<void> | void) | null,
    getSnapshot: () => snapshot,
    setSnapshot: (next: RecorderSnapshot) => {
      snapshot = next;
      for (const listener of Array.from(recorderListeners)) listener();
    },
    subscribeRecorder: (listener: () => void) => {
      recorderListeners.add(listener);
      return () => {
        recorderListeners.delete(listener);
      };
    },
    clearListeners: () => {
      recorderListeners.clear();
    },
  };
});

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    meetings: {
      recordingNow: {
        queryOptions: () => ({
          queryKey: ['meetings', 'recordingNow'],
          queryFn: async () => {
            const currentSlug = mocks.slug;
            mocks.recordingNowFetches.push(currentSlug);
            const recording = currentSlug ? (mocks.remoteBySlug[currentSlug] ?? null) : null;
            return { recording };
          },
        }),
      },
    },
  },
}));

vi.mock('../src/lib/recording-controller.ts', () => ({
  getRecorderSnapshot: () => mocks.getSnapshot(),
  subscribeRecorder: (listener: () => void) => mocks.subscribeRecorder(listener),
  recordingLeftItsOrg: (openSlug: string | undefined, snap: Pick<RecorderSnapshot, 'slug' | 'phase'>) =>
    openSlug !== undefined && snap.slug !== null && snap.slug !== openSlug && snap.phase !== 'uploading' && snap.phase !== 'idle',
  setRecorderTranslator: () => {
    mocks.translatorCalls += 1;
  },
  setRecorderNavigator: (fn: ((orgSlug: string, id: string) => void) | null) => {
    mocks.navigatorHistory.push(fn);
  },
  stopAndSave: () => {
    mocks.stopAndSaveCalls += 1;
    if (mocks.stopAndSaveHandler) return mocks.stopAndSaveHandler();
    return Promise.resolve();
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => (mocks.slug !== undefined ? { slug: mocks.slug } : {}),
    useNavigate: () => (args: { to: string; params?: Record<string, string> }) => {
      mocks.navigateCalls.push(args);
      if (mocks.navigateHandler) return mocks.navigateHandler(args);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    }) => {
      let href = to;
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, v);
        }
      }
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { RecordingChip } = await import('../src/components/recording-chip.tsx');
const { RecordingHost } = await import('../src/components/recording-host.tsx');
const { RecordingNotice } = await import('../src/components/recording-notice.tsx');
const { RecordingStoppedNote } = await import('../src/components/recording-stopped.tsx');
const { setLocalRecording } = await import('../src/lib/recording-indicator.ts');

const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function restoreNavigator(): void {
  if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).navigator;
  }
}

function setNavigatorValue(value: unknown): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value,
  });
}

function resetAllMocks(): void {
  setLocalRecording(null);
  mocks.slug = 'org-a';
  mocks.remoteBySlug = {};
  mocks.recordingNowFetches.length = 0;
  mocks.navigateCalls.length = 0;
  mocks.navigateHandler = null;
  mocks.navigatorHistory.length = 0;
  mocks.translatorCalls = 0;
  mocks.stopAndSaveCalls = 0;
  mocks.stopAndSaveHandler = null;
  mocks.setSnapshot(IDLE_RECORDER);
  mocks.clearListeners();
  restoreNavigator();
}

const domHarness = createScopedDomHarness(resetAllMocks);

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function mountTree(initialNode: ReactNode, options?: { client?: QueryClient; locale?: 'en' | 'vi'; strict?: boolean }) {
  const client = options?.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const locale = options?.locale ?? 'en';
  const strict = options?.strict ?? true;
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);

  const wrap = (node: ReactNode, nextLocale: 'en' | 'vi' = locale) => {
    const content = (
      <QueryClientProvider client={client}>
        <IntlProvider locale={nextLocale} messages={catalog(nextLocale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
    return strict ? <StrictMode>{content}</StrictMode> : content;
  };

  return {
    client,
    container,
    root,
    render: async (node: ReactNode = initialNode, nextLocale: 'en' | 'vi' = locale) => {
      await act(async () => {
        root.render(wrap(node, nextLocale));
      });
      await flushMicrotasks();
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
      await flushMicrotasks();
    },
  };
}

beforeEach(() => {
  resetAllMocks();
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  restoreNavigator();
});

describe('RecordingChip hardening (#11221)', () => {
  it('scopes recordingNow query key by slug so switching orgs never leaks a prior org meetingId under the new slug', async () => {
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    client.setQueryData(['meetings', 'recordingNow', 'org-a'], {
      recording: { meetingId: 'meet-org-a', startedAt },
    });
    mocks.slug = 'org-a';
    mocks.remoteBySlug = {
      'org-a': { meetingId: 'meet-org-a', startedAt },
      'org-b': null,
    };

    const view = mountTree(<RecordingChip />, { client });
    await view.render();

    const chipA = view.container.querySelector('[data-testid="recording-chip"]');
    expect(chipA).not.toBeNull();
    expect(chipA?.getAttribute('data-source')).toBe('extension');
    expect(chipA?.getAttribute('href')).toBe('/org-a/meetings/meet-org-a');
    expect(chipA?.getAttribute('class')).toContain('max-md:min-h-11');

    // Switch to org-b: must never render org-a's meetingId under /org-b/meetings/meet-org-a.
    mocks.slug = 'org-b';
    await view.render(<RecordingChip />);
    expect(view.container.querySelector('[data-testid="recording-chip"]')).toBeNull();
    expect(client.getQueryCache().find({ queryKey: ['meetings', 'recordingNow', 'org-b'] })).toBeDefined();
  });

  it('requires a non-empty recording.meetingId before rendering an extension link', () => {
    for (const badMeetingId of ['', '   ']) {
      const client = new QueryClient();
      client.setQueryData(['meetings', 'recordingNow', 'org-a'], {
        recording: { meetingId: badMeetingId, startedAt: new Date(Date.now() - 10_000).toISOString() },
      });
      const html = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <RecordingChip />
          </IntlProvider>
        </QueryClientProvider>,
      );
      expect(html).not.toContain('recording-chip');
    }
  });

  it('guards throwing local.elapsedMs and clamps NaN, non-finite, negative, invalid, and future durations to 00:00', () => {
    const renderChip = (client = new QueryClient()) =>
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <RecordingChip />
          </IntlProvider>
        </QueryClientProvider>,
      );

    // Throwing local.elapsedMs()
    setLocalRecording({
      meetingId: 'm-throw',
      title: 'Sync',
      paused: false,
      elapsedMs: () => {
        throw new Error('clock broken');
      },
      stop: () => undefined,
    });
    const throwHtml = renderChip();
    expect(throwHtml).toContain('Recording 00:00');

    // NaN / Infinity / -Infinity / negative local.elapsedMs()
    for (const badMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -45_000]) {
      setLocalRecording({
        meetingId: 'm-bad',
        title: 'Sync',
        paused: true,
        elapsedMs: () => badMs,
      });
      expect(renderChip()).toContain('Paused 00:00');
    }

    // Invalid or future startedAt on extension recording
    setLocalRecording(null);
    for (const badStartedAt of ['not-a-date', '', new Date(Date.now() + 180_000).toISOString()]) {
      const client = new QueryClient();
      client.setQueryData(['meetings', 'recordingNow', 'org-a'], {
        recording: { meetingId: 'm-ext', startedAt: badStartedAt },
      });
      const html = renderChip(client);
      expect(html).toContain('data-source="extension"');
      expect(html).toContain('Recording 00:00');
      expect(html).not.toContain('NaN');
    }
  });

  it('enforces 44 px mobile touch targets (max-md:min-h-11) on in-app Link, Stop button, and extension Link', () => {
    setLocalRecording({
      meetingId: 'm-touch',
      title: 'Sync',
      paused: false,
      elapsedMs: () => 5_000,
      stop: () => undefined,
    });
    const localHtml = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <RecordingChip />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(localHtml).toContain('href="/org-a/meetings/record"');
    expect(localHtml).toContain('max-md:min-h-11');
    expect(localHtml).not.toContain('max-md:min-h-9');
    expect(localHtml).toMatch(/<a[^>]*href="\/org-a\/meetings\/record"[^>]*max-md:min-h-11/);
    expect(localHtml).toMatch(/<button[^>]*max-md:min-h-11[^>]*data-testid="recording-chip-stop"|<button[^>]*data-testid="recording-chip-stop"[^>]*max-md:min-h-11/);

    setLocalRecording(null);
    const client = new QueryClient();
    client.setQueryData(['meetings', 'recordingNow', 'org-a'], {
      recording: { meetingId: 'm-ext-2', startedAt: new Date(Date.now() - 12_000).toISOString() },
    });
    const extHtml = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <RecordingChip />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(extHtml).toMatch(
      /<a[^>]*max-md:min-h-11[^>]*data-source="extension"|<a[^>]*data-source="extension"[^>]*max-md:min-h-11/,
    );
  });
});

describe('RecordingHost hardening (#11221)', () => {
  it('clears setRecorderNavigator(null) on unmount and safely swallows rejected navigation promises', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      mocks.navigateHandler = () => Promise.reject(new Error('route cancelled'));
      const view = mountTree(<RecordingHost />);
      await view.render();

      const activeNavigator = mocks.navigatorHistory.at(-1);
      expect(typeof activeNavigator).toBe('function');
      activeNavigator?.('org-a', 'm-123');
      await flushMicrotasks();

      expect(mocks.navigateCalls).toEqual([{ to: '/$slug/meetings/$id', params: { slug: 'org-a', id: 'm-123' } }]);
      expect(unhandled).toEqual([]);

      await view.unmount();
      expect(mocks.navigatorHistory.at(-1)).toBeNull();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('deduplicates concurrent org-switch stopAndSave calls via ref lock and releases the lock after settlement', async () => {
    const firstStop = createDeferred<void>();
    const secondStop = createDeferred<void>();
    let callIdx = 0;
    mocks.stopAndSaveHandler = () => {
      callIdx += 1;
      return callIdx === 1 ? firstStop.promise : secondStop.promise;
    };

    mocks.slug = 'org-a';
    mocks.setSnapshot({ ...IDLE_RECORDER, phase: 'recording', slug: 'org-a', meetingId: 'm-1' });

    const view = mountTree(<RecordingHost />);
    await view.render();
    expect(mocks.stopAndSaveCalls).toBe(0);

    // Rapid switches org-a -> org-b -> org-c while first stopAndSave is still in flight: strictly 1 call.
    mocks.slug = 'org-b';
    await view.render(<RecordingHost />);
    expect(mocks.stopAndSaveCalls).toBe(1);

    mocks.slug = 'org-c';
    await view.render(<RecordingHost />);
    expect(mocks.stopAndSaveCalls).toBe(1);

    // Resolve first stopAndSave: lock clears so a later org switch for a new recording runs normally.
    firstStop.resolve();
    await flushMicrotasks();

    await act(async () => {
      mocks.setSnapshot({ ...IDLE_RECORDER, phase: 'recording', slug: 'org-c', meetingId: 'm-2' });
    });
    await view.render(<RecordingHost />);
    expect(mocks.stopAndSaveCalls).toBe(1);

    mocks.slug = 'org-d';
    await view.render(<RecordingHost />);
    expect(mocks.stopAndSaveCalls).toBe(2);

    secondStop.resolve();
    await flushMicrotasks();
  });

  it('swallows rejected and synchronously throwing stopAndSave calls cleanly without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      mocks.slug = 'org-a';
      mocks.setSnapshot({ ...IDLE_RECORDER, phase: 'recording', slug: 'org-a', meetingId: 'm-1' });

      // Case 1: rejected promise
      mocks.stopAndSaveHandler = () => Promise.reject(new Error('network down'));
      const view = mountTree(<RecordingHost />);
      await view.render();

      mocks.slug = 'org-b';
      await view.render(<RecordingHost />);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mocks.stopAndSaveCalls).toBe(1);
      expect(unhandled).toEqual([]);

      // Case 2: synchronous throw after lock released
      mocks.stopAndSaveHandler = () => {
        throw new Error('sync recorder failure');
      };
      mocks.slug = 'org-c';
      await view.render(<RecordingHost />);
      expect(mocks.stopAndSaveCalls).toBe(2);

      // Lock must also be released after synchronous throw.
      mocks.stopAndSaveHandler = () => Promise.resolve();
      mocks.slug = 'org-d';
      await view.render(<RecordingHost />);
      expect(mocks.stopAndSaveCalls).toBe(3);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('RecordingNotice hardening (#11221)', () => {
  it('enforces 44 px mobile targets on Copy/Switch buttons and exposes an aria-live="polite" status region', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <RecordingNotice meetingLanguage="vi" />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="recording-notice"');
    expect(html).toContain('data-testid="recording-notice-copy"');
    expect(html).toContain('data-testid="recording-notice-switch"');
    expect(html).toMatch(/<button[^>]*max-md:min-h-11[^>]*data-testid="recording-notice-copy"|<button[^>]*data-testid="recording-notice-copy"[^>]*max-md:min-h-11/);
    expect(html).toMatch(/<button[^>]*max-md:min-h-11[^>]*data-testid="recording-notice-switch"|<button[^>]*data-testid="recording-notice-switch"[^>]*max-md:min-h-11/);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it('falls back gracefully to failed status when navigator.clipboard or writeText is missing', async () => {
    setNavigatorValue({});
    const view = mountTree(<RecordingNotice meetingLanguage="vi" />, { locale: 'en' });
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="recording-notice-copy"]'));
    });
    await flushMicrotasks();

    const status = view.container.querySelector('[data-testid="recording-notice-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(en.meetings.form.noticeCopyFailed);

    // Also when clipboard exists but writeText is missing.
    setNavigatorValue({ clipboard: {} });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="recording-notice-switch"]'));
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[data-testid="recording-notice-status"]')?.textContent).toBe('');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="recording-notice-copy"]'));
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[data-testid="recording-notice-status"]')?.textContent).toBe(en.meetings.form.noticeCopyFailed);

    // Also when accessing navigator.clipboard itself throws (e.g. sandboxed iframe SecurityError).
    const throwingNavigator = {};
    Object.defineProperty(throwingNavigator, 'clipboard', {
      get() {
        throw new Error('SecurityError: clipboard unavailable');
      },
    });
    setNavigatorValue(throwingNavigator);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="recording-notice-switch"]'));
    });
    await flushMicrotasks();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="recording-notice-copy"]'));
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[data-testid="recording-notice-status"]')?.textContent).toBe(en.meetings.form.noticeCopyFailed);
  });

  it('cancels stale clipboard completion updates when switching languages, changing meetingLanguage prop, overlapping copies, or unmounting', async () => {
    const firstWrite = createDeferred<void>();
    const secondWrite = createDeferred<void>();
    const thirdWrite = createDeferred<void>();
    const fourthWrite = createDeferred<void>();
    const copiedTexts: string[] = [];
    let writeIdx = 0;

    setNavigatorValue({
      clipboard: {
        writeText: (text: string) => {
          copiedTexts.push(text);
          writeIdx += 1;
          if (writeIdx === 1) return firstWrite.promise;
          if (writeIdx === 2) return secondWrite.promise;
          if (writeIdx === 3) return thirdWrite.promise;
          return fourthWrite.promise;
        },
      },
    });

    const view = mountTree(<RecordingNotice meetingLanguage="vi" />, { locale: 'en' });
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="recording-notice-copy"]');
    const switchBtn = () => view.container.querySelector('[data-testid="recording-notice-switch"]');
    const statusText = () => view.container.querySelector('[data-testid="recording-notice-status"]')?.textContent ?? '';

    // 1. Copy Vietnamese, then switch to English before firstWrite resolves: stale completion is dropped.
    await act(async () => {
      clickNode(copyBtn());
    });
    expect(copiedTexts[0]).toBe(RECORDING_NOTICE.text.vi);

    await act(async () => {
      clickNode(switchBtn());
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[data-testid="recording-notice-text"]')?.textContent).toBe(RECORDING_NOTICE.text.en);
    expect(statusText()).toBe('');

    await act(async () => {
      firstWrite.resolve();
    });
    await flushMicrotasks();
    expect(statusText()).toBe('');

    // 2. Overlapping copy requests: secondWrite (slow failure) followed by thirdWrite (fast success).
    await act(async () => {
      clickNode(copyBtn());
      clickNode(copyBtn());
    });
    expect(copiedTexts[1]).toBe(RECORDING_NOTICE.text.en);
    expect(copiedTexts[2]).toBe(RECORDING_NOTICE.text.en);

    await act(async () => {
      thirdWrite.resolve();
    });
    await flushMicrotasks();
    expect(statusText()).toBe(en.meetings.form.noticeCopied);

    await act(async () => {
      secondWrite.reject(new Error('stale clipboard error'));
    });
    await flushMicrotasks();
    expect(statusText()).toBe(en.meetings.form.noticeCopied);

    // 3. Unmount while fourthWrite is still in flight: late settlement does not throw or update state.
    await act(async () => {
      clickNode(copyBtn());
    });
    await view.unmount();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      fourthWrite.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('cancels stale clipboard completion when meetingLanguage prop changes before manual language pick', async () => {
    const pendingCopy = createDeferred<void>();
    setNavigatorValue({
      clipboard: {
        writeText: () => pendingCopy.promise,
      },
    });

    const view = mountTree(<RecordingNotice meetingLanguage="vi" />, { locale: 'vi' });
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="recording-notice-copy"]'));
    });

    await view.render(<RecordingNotice meetingLanguage="en" />, 'vi');
    expect(view.container.querySelector('[data-testid="recording-notice-text"]')?.textContent).toBe(RECORDING_NOTICE.text.en);

    await act(async () => {
      pendingCopy.resolve();
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[data-testid="recording-notice-status"]')?.textContent).toBe('');
  });
});

describe('RecordingStoppedNote hardening (#11221)', () => {
  const renderNote = (
    meeting: { recordingStopReason: unknown; endedAt: unknown },
    locale: 'en' | 'vi' = 'en',
  ) =>
    renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <RecordingStoppedNote
          meeting={meeting as Parameters<typeof RecordingStoppedNote>[0]['meeting']}
        />
      </IntlProvider>,
    );

  it('falls back to stopReason.unknown for unknown or prototype-key stop reasons without throwing MISSING_MESSAGE', () => {
    for (const unknownReason of ['battery_dead', 'network_reset', '__proto__', 'constructor', 'toString']) {
      const enHtml = renderNote({ recordingStopReason: unknownReason, endedAt: '2026-11-14T05:44:00.000Z' }, 'en');
      expect(enHtml).toContain('data-testid="recording-stopped"');
      expect(enHtml).toContain('role="status"');
      expect(enHtml).toContain('aria-live="polite"');
      expect(enHtml).toContain(en.meetings.stopReason.unknown);

      const viHtml = renderNote({ recordingStopReason: unknownReason, endedAt: '2026-11-14T05:44:00.000Z' }, 'vi');
      expect(viHtml).toContain(viMessages.meetings.stopReason.unknown);
    }
  });

  it('returns nothing for null, undefined, or blank stop reasons', () => {
    expect(renderNote({ recordingStopReason: null, endedAt: null })).toBe('');
    expect(renderNote({ recordingStopReason: undefined, endedAt: null })).toBe('');
    expect(renderNote({ recordingStopReason: '   ', endedAt: '2026-11-14T05:44:00.000Z' })).toBe('');
  });

  it('validates endedAt before formatting so malformed dates never render Invalid Date', () => {
    for (const badDate of ['not-a-date', '2026-99-99T99:99:99Z', '', '   ', null, undefined]) {
      const html = renderNote({ recordingStopReason: 'mic_lost', endedAt: badDate }, 'en');
      expect(html).toContain('data-testid="recording-stopped"');
      expect(html).toContain(en.meetings.stopReason.mic_lost);
      expect(html).not.toContain('Invalid Date');
      expect(html).not.toContain('NaN');
    }

    const validHtml = renderNote({ recordingStopReason: 'tab_closed', endedAt: '2026-11-14T05:44:00.000Z' }, 'vi');
    expect(validHtml).toContain(viMessages.meetings.stopReason.tab_closed);
    expect(validHtml).not.toContain('Invalid Date');
  });
});
