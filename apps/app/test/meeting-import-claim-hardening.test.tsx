// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for ImportAutoClaim (#10894): org-switch isolation of claim state, stale-org settlements and
// query invalidations, no claim while Meetings is off, cleanup after a synchronous throw, a rapid double-click
// on "Thử lại", third-party title sanitization, and the banner and retry button accessibility attributes.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingPlatformRecordingView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';
const RECORDINGS_KEY = ['meetingPlatform', 'recordings'];

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'meetings'] as string[],
  org: 'acme' as string | null,
  claimImportedMedia: vi.fn<(meetingId: string, recordingId: string) => Promise<{ fileId: string }>>(),
  claimImportedTranscript: vi.fn<(meetingId: string, recordingId: string) => Promise<{ fileId: string }>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.modules, channels: { sandbox: false } }),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/http-fetch.ts')>()),
  getCurrentOrg: () => rpcState.org,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY }, mutations: { retry: false } },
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
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    claimImportedMedia: (meetingId: string, recordingId: string) => rpcState.claimImportedMedia(meetingId, recordingId),
    claimImportedTranscript: (meetingId: string, recordingId: string) => rpcState.claimImportedTranscript(meetingId, recordingId),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CLAIM_TITLE_MAX, ImportAutoClaim, sanitizeClaimTitle } = await import('../src/components/meeting-import-claim.tsx');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await Promise.resolve();
  }
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('sanitizeClaimTitle (#10894)', () => {
  it('drops bidi, zero-width, tag characters and lone surrogates, and turns controls into spaces', () => {
    expect(sanitizeClaimTitle('Q4\u202Egnp.exe')).toBe('Q4gnp.exe');
    expect(sanitizeClaimTitle('Sa\u200Bles\u2066 sync\u2069')).toBe('Sales sync');
    expect(sanitizeClaimTitle('Line one\nLine\ttwo\u0000')).toBe('Line one Line two');
    expect(sanitizeClaimTitle('Bad\uD800 title\uDFFF')).toBe('Bad title');
    expect(sanitizeClaimTitle('Tag\u{E0041}ged\uFEFF')).toBe('Tagged');
    expect(sanitizeClaimTitle('Họp giao ban')).toBe('Họp giao ban');
  });

  it('returns an empty string for non-strings and invisible-only titles', () => {
    expect(sanitizeClaimTitle(undefined)).toBe('');
    expect(sanitizeClaimTitle(null)).toBe('');
    expect(sanitizeClaimTitle(42)).toBe('');
    expect(sanitizeClaimTitle('\u200B\u202E\u2066')).toBe('');
  });

  it('clamps long titles by code point with an ellipsis', () => {
    const long = '😀'.repeat(CLAIM_TITLE_MAX + 30);
    const out = sanitizeClaimTitle(long);
    expect(Array.from(out)).toHaveLength(CLAIM_TITLE_MAX);
    expect(out.endsWith('…')).toBe(true);
    expect(sanitizeClaimTitle('a'.repeat(CLAIM_TITLE_MAX))).toBe('a'.repeat(CLAIM_TITLE_MAX));
  });
});

describe('ImportAutoClaim hardening, mounted in StrictMode (#10894)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;

  const render = async (node: ReactNode = <ImportAutoClaim />) => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={rpcState.client}>
            <IntlProvider locale="en" messages={catalog('en')}>
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await flushMicrotasks();
    });
  };

  const q = (selector: string) => container.querySelector(selector);

  beforeEach(() => {
    rpcState.client.clear();
    rpcState.modules = ['kernel', 'meetings'];
    rpcState.org = 'acme';
    vi.clearAllMocks();
    vi.restoreAllMocks();
    const body = harness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('never claims cached staged rows while Meetings is off for the org', async () => {
    rpcState.modules = ['kernel'];
    rpcState.client.setQueryData(RECORDINGS_KEY, [stagedRecording()]);
    await render();
    expect(rpcState.claimImportedMedia).not.toHaveBeenCalled();
    expect(rpcState.claimImportedTranscript).not.toHaveBeenCalled();
    expect(q('[data-testid="meeting-import-claim"]')).toBeNull();
  });

  it('cleans up after a synchronous throw: the row shows its failure and Retry is not stuck', async () => {
    rpcState.client.setQueryData(RECORDINGS_KEY, [stagedRecording()]);
    let calls = 0;
    rpcState.claimImportedMedia.mockImplementation(() => {
      calls += 1;
      if (calls === 1) throw new Error('sync boom');
      return Promise.resolve({ fileId: 'f1' });
    });
    await render();
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(1);
    expect(q('[data-recording-id="rec-1"]')?.textContent).toContain('sync boom');
    expect(q('[data-testid="meeting-import-claiming"]')).toBeNull();
    const retry = q('[data-testid="meeting-import-claim-retry"]');
    expect(retry?.disabled).toBe(false);
    expect(retry?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(retry);
      await flushMicrotasks();
    });
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(2);
  });

  it('a rapid double click on Retry starts the failed claim once', async () => {
    rpcState.client.setQueryData(RECORDINGS_KEY, [stagedRecording()]);
    const second = createDeferred<{ fileId: string }>();
    rpcState.claimImportedMedia.mockRejectedValueOnce(new Error('disk busy')).mockImplementation(() => second.promise);
    await render();
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(1);
    const retry = q('[data-testid="meeting-import-claim-retry"]');
    await act(async () => {
      clickNode(retry);
      clickNode(retry);
      await flushMicrotasks();
    });
    // The retried row left the failure list, so Retry is gone while its claim runs; the two clicks started one claim.
    expect(q('[data-testid="meeting-import-claim-retry"]')).toBeNull();
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ fileId: 'f1' });
      await flushMicrotasks();
    });
  });

  it('an org switch resets claim state and drops the previous org settlement and invalidations', async () => {
    rpcState.client.setQueryData(RECORDINGS_KEY, [stagedRecording({ id: 'rec-a', title: 'Acme call', meetingId: M1 })]);
    const pending = createDeferred<{ fileId: string }>();
    rpcState.claimImportedMedia.mockImplementation(() => pending.promise);
    await render();
    expect(rpcState.claimImportedMedia).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="meeting-import-claiming"]')).toBeTruthy();

    // The member enters another org: its list has no staged rows.
    rpcState.org = 'beta';
    rpcState.client.setQueryData(RECORDINGS_KEY, []);
    await render();
    expect(q('[data-testid="meeting-import-claim"]')).toBeNull();

    const invalidate = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      pending.reject(new Error('acme refusal'));
      await flushMicrotasks();
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(q('[data-testid="meeting-import-claim-error"]')).toBeNull();
    expect(q('[data-testid="meeting-import-claim"]')).toBeNull();

    // A row staged in the new org is claimed normally, not blocked by the old org's tried set.
    rpcState.claimImportedMedia.mockResolvedValue({ fileId: 'f-b' });
    rpcState.client.setQueryData(RECORDINGS_KEY, [stagedRecording({ id: 'rec-b', title: 'Beta call', meetingId: M2 })]);
    await render();
    expect(rpcState.claimImportedMedia).toHaveBeenLastCalledWith(M2, 'rec-b');
  });

  it('drops a late settlement after unmount without invalidating queries', async () => {
    rpcState.client.setQueryData(RECORDINGS_KEY, [stagedRecording()]);
    const pending = createDeferred<{ fileId: string }>();
    rpcState.claimImportedMedia.mockImplementation(() => pending.promise);
    await render();
    const invalidate = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      pending.resolve({ fileId: 'f1' });
      await flushMicrotasks();
    });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('shows a sanitized title, a polite status banner and an accessible retry button', async () => {
    rpcState.client.setQueryData(RECORDINGS_KEY, [
      stagedRecording({ id: 'rec-a', title: 'Payroll\u202E fdp.exe\u200B', meetingId: M1 }),
      stagedRecording({ id: 'rec-b', title: 'Other', meetingId: M2 }),
    ]);
    const b = createDeferred<{ fileId: string }>();
    rpcState.claimImportedMedia.mockImplementation((_m, id) => (id === 'rec-a' ? Promise.reject(new Error('refused')) : b.promise));
    await render();

    const banner = q('[data-testid="meeting-import-claiming"]');
    expect(banner?.getAttribute('role')).toBe('status');
    expect(banner?.getAttribute('aria-live')).toBe('polite');

    const errorText = q('[data-recording-id="rec-a"]')?.textContent ?? '';
    expect(errorText).toContain('Payroll fdp.exe: refused');
    expect(errorText).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/u);

    const retry = q('[data-testid="meeting-import-claim-retry"]');
    expect(retry?.getAttribute('type')).toBe('button');
    expect(retry?.className).toContain('max-md:min-h-11');
    expect(retry?.getAttribute('aria-busy')).toBe('true');
    expect(retry?.disabled).toBe(true);

    await act(async () => {
      b.resolve({ fileId: 'f-b' });
      await flushMicrotasks();
    });
    const settled = q('[data-testid="meeting-import-claim-retry"]');
    expect(settled?.getAttribute('aria-busy')).toBe('false');
    expect(settled?.disabled).toBe(false);
  });
});
