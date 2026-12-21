// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingPlatforms (#10796): org-switch OAuth/batch fencing, authorizeUrl scheme/host
// validation, synchronous double-click locks, refreshingAll row action contention prevention,
// inline alertdialog button semantics + focus restoration, and malformed lastSyncedAt resilience.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingPlatformConnectProvider, MeetingPlatformConnectionView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'org-a' as string | null,
  modules: ['kernel', 'meetings'] as string[],
  sandbox: true,
  throwOnDateTime: false,
  platformRefresh: vi.fn<(input: { connectionId: string }) => Promise<unknown>>(),
  platformDisconnect: vi.fn<(input: { connectionId: string }) => Promise<unknown>>(),
  platformConnectSandbox: vi.fn<(input: Record<string, never>) => Promise<unknown>>(),
  platformConnectStart: vi.fn<
    (input: { provider: MeetingPlatformConnectProvider }) => Promise<{ state: string; authorizeUrl: string }>
  >(),
  importDiscardEmpty: vi.fn<(input: { connectionId: string }) => Promise<unknown>>(),
  rememberOAuthAttempt: vi.fn<(stateToken: string, slug: string) => void>(),
  rememberAdminLink: vi.fn<(stateToken: string, link: string) => void>(),
  toastCalls: [] as Array<{ message: string; variant?: string | undefined }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, channels: { sandbox: state.sandbox } }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant?: string) => {
    state.toastCalls.push({ message, variant });
  },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    dateTime: (value: string) => {
      if (state.throwOnDateTime) {
        throw new RangeError('Invalid time value');
      }
      return `dt:${value.slice(0, 16)}`;
    },
  }),
}));

vi.mock('../src/lib/oauth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/oauth.ts')>();
  return {
    ...actual,
    rememberOAuthAttempt: (stateToken: string, slug: string) => {
      state.rememberOAuthAttempt(stateToken, slug);
    },
  };
});

vi.mock('../src/lib/calendar-oauth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/calendar-oauth.ts')>();
  return {
    ...actual,
    rememberAdminLink: (stateToken: string, link: string) => {
      state.rememberAdminLink(stateToken, link);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const callFor = (route: string): ((input: unknown) => Promise<unknown>) => {
    if (route === 'meetingPlatform.refresh') return (i) => state.platformRefresh(i as { connectionId: string });
    if (route === 'meetingPlatform.disconnect') return (i) => state.platformDisconnect(i as { connectionId: string });
    if (route === 'meetingPlatform.connectSandbox') {
      return (i) => state.platformConnectSandbox(i as Record<string, never>);
    }
    if (route === 'meetings.importDiscardEmpty') return (i) => state.importDiscardEmpty(i as { connectionId: string });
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
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return callFor(path.join('.'));
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {
      meetingPlatform: {
        connectStart: (input: { provider: MeetingPlatformConnectProvider }) => state.platformConnectStart(input),
      },
    },
    getCurrentOrg: () => state.currentOrg,
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingPlatforms, formatLastSyncedAt, parseSafeAuthorizeUrl } = await import(
  '../src/components/meeting-platforms.tsx'
);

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

function activeElement(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean } = {},
): void {
  if (!node) throw new Error('Expected DOM node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: key === 'Escape' ? 27 : 0,
    bubbles: true,
    cancelable: true,
  });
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

describe('parseSafeAuthorizeUrl and formatLastSyncedAt pure helpers (#10796)', () => {
  it('allows https and localhost/127.0.0.1 http URLs while rejecting unsafe schemes, remote http, relative paths, and credentials', () => {
    expect(parseSafeAuthorizeUrl('https://accounts.google.com/o/oauth2/v2/auth?state=s1')).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
    );
    expect(parseSafeAuthorizeUrl('http://localhost:8787/oauth/authorize?state=s1')).toBe(
      'http://localhost:8787/oauth/authorize?state=s1',
    );
    expect(parseSafeAuthorizeUrl('http://127.0.0.1:8787/oauth/authorize?state=s1')).toBe(
      'http://127.0.0.1:8787/oauth/authorize?state=s1',
    );

    const rejected: unknown[] = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'http://evil.example.test/oauth',
      'http://localhost.evil.test/oauth',
      'http://127.0.0.1.evil.test/oauth',
      '/relative/oauth/path',
      '//evil.example.test/oauth',
      'https://user:pass@accounts.google.com/auth',
      'https://accounts.google.com/auth\nX-Injected: 1',
      'not a url',
      '',
      '   ',
      null,
      undefined,
      42,
    ];
    for (const raw of rejected) {
      expect(parseSafeAuthorizeUrl(raw), String(raw)).toBeNull();
    }
  });

  it('guards lastSyncedAt against malformed strings, calendar overflow, and throwing formatters', () => {
    const fmt = (raw: string) => `dt:${raw.slice(0, 10)}`;
    expect(formatLastSyncedAt('2026-12-01T02:00:00.000Z', fmt)).toBe('dt:2026-12-01');
    expect(formatLastSyncedAt('2024-02-29T10:00:00.000Z', fmt)).toBe('dt:2024-02-29');

    expect(formatLastSyncedAt(null, fmt)).toBeNull();
    expect(formatLastSyncedAt(undefined, fmt)).toBeNull();
    expect(formatLastSyncedAt('', fmt)).toBeNull();
    expect(formatLastSyncedAt('   ', fmt)).toBeNull();
    expect(formatLastSyncedAt('not-a-timestamp', fmt)).toBeNull();
    expect(formatLastSyncedAt('2026-13-01T00:00:00Z', fmt)).toBeNull();
    expect(formatLastSyncedAt('2026-02-30T00:00:00Z', fmt)).toBeNull();
    expect(formatLastSyncedAt('2025-02-29T00:00:00Z', fmt)).toBeNull();
    expect(
      formatLastSyncedAt('2026-12-01T02:00:00.000Z', () => {
        throw new RangeError('Invalid time value');
      }),
    ).toBeNull();
    expect(formatLastSyncedAt('2026-12-01T02:00:00.000Z', () => 'Invalid Date')).toBeNull();
    expect(formatLastSyncedAt('2026-12-01T02:00:00.000Z', () => '   ')).toBeNull();
  });
});

describe('MeetingPlatforms mounted StrictMode hardening (#10796)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;
  let savedLocationDescriptor: PropertyDescriptor | undefined;
  let assignMock: ReturnType<typeof vi.fn<(url: string) => void>>;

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
    state.currentOrg = 'org-a';
    state.modules = ['kernel', 'meetings'];
    state.sandbox = true;
    state.throwOnDateTime = false;
    state.toastCalls.length = 0;
    vi.clearAllMocks();
    state.importDiscardEmpty.mockResolvedValue({});

    const body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    savedLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
    assignMock = vi.fn<(url: string) => void>();
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: { assign: assignMock },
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
  });

  it('fences OAuth start by initiating org, remembers org + Microsoft admin link on valid https URL, and aborts on org switch or unmount', async () => {
    state.client.setQueryData(['meetingPlatform', 'connections'], []);
    state.client.setQueryData(['meetingPlatform', 'providers'], ['google_meet', 'microsoft_teams']);

    // 1. Valid Teams https URL in same org stores captured org + admin consent link and redirects.
    const teamsUrl =
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=11111111-2222-4333-8444-555555555555&redirect_uri=https%3A%2F%2Fapp.ludy.test%2Fcb&state=teams-ok';
    state.platformConnectStart.mockResolvedValueOnce({ state: 'teams-ok', authorizeUrl: teamsUrl });

    await renderMounted(<MeetingPlatforms canConnect />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-teams"]'));
      await flushMicrotasks();
    });
    expect(state.rememberOAuthAttempt).toHaveBeenCalledWith('teams-ok', 'org-a');
    expect(state.rememberAdminLink).toHaveBeenCalledTimes(1);
    expect(state.rememberAdminLink.mock.calls[0]?.[0]).toBe('teams-ok');
    expect(assignMock).toHaveBeenCalledWith(teamsUrl);

    // 2. Org switches while connectStart is in flight -> must NOT save state or redirect.
    vi.clearAllMocks();
    const switchedAttempt = createDeferred<{ state: string; authorizeUrl: string }>();
    state.platformConnectStart.mockReturnValueOnce(switchedAttempt.promise);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-google"]'));
      await flushMicrotasks();
    });
    expect(state.platformConnectStart).toHaveBeenCalledTimes(1);

    state.currentOrg = 'org-b';
    await renderMounted(<MeetingPlatforms canConnect />);
    await act(async () => {
      switchedAttempt.resolve({
        state: 'stale-org-a-state',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=stale-org-a-state',
      });
      await flushMicrotasks();
    });
    expect(state.rememberOAuthAttempt).not.toHaveBeenCalled();
    expect(state.rememberAdminLink).not.toHaveBeenCalled();
    expect(assignMock).not.toHaveBeenCalled();

    // 3. Org switches BEFORE React re-renders -> must STILL abort without saving or redirecting.
    const midFlightAttempt = createDeferred<{ state: string; authorizeUrl: string }>();
    state.platformConnectStart.mockReturnValueOnce(midFlightAttempt.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-google"]'));
      await flushMicrotasks();
    });
    state.currentOrg = 'org-c';
    await act(async () => {
      midFlightAttempt.resolve({
        state: 'stale-org-b-state',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=stale-org-b-state',
      });
      await flushMicrotasks();
    });
    expect(state.rememberOAuthAttempt).not.toHaveBeenCalled();
    expect(assignMock).not.toHaveBeenCalled();

    // 4. Unmount while connectStart is in flight -> must NOT save state or redirect.
    await renderMounted(<MeetingPlatforms canConnect />);
    const unmountAttempt = createDeferred<{ state: string; authorizeUrl: string }>();
    state.platformConnectStart.mockReturnValueOnce(unmountAttempt.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-google"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      unmountAttempt.resolve({
        state: 'unmounted-state',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=unmounted-state',
      });
      await flushMicrotasks();
    });
    expect(state.rememberOAuthAttempt).not.toHaveBeenCalled();
    expect(state.rememberAdminLink).not.toHaveBeenCalled();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('rejects javascript: and non-localhost http: authorizeUrls with an error state and never redirects or stores OAuth state', async () => {
    state.client.setQueryData(['meetingPlatform', 'connections'], []);
    state.client.setQueryData(['meetingPlatform', 'providers'], ['google_meet', 'zoom']);

    await renderMounted(<MeetingPlatforms canConnect />);

    for (const badUrl of ['javascript:alert(1)', 'http://evil.example.test/oauth?state=s1', 'not-a-valid-url']) {
      vi.clearAllMocks();
      state.platformConnectStart.mockResolvedValueOnce({ state: 'bad-state', authorizeUrl: badUrl });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-platform-connect-google"]'));
        await flushMicrotasks();
      });
      expect(assignMock).not.toHaveBeenCalled();
      expect(state.rememberOAuthAttempt).not.toHaveBeenCalled();
      expect(state.rememberAdminLink).not.toHaveBeenCalled();
      expect(container.textContent).toContain('common.error');
    }

    // Missing/blank state or null org also fails closed without redirecting.
    vi.clearAllMocks();
    state.platformConnectStart.mockResolvedValueOnce({
      state: '   ',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=x',
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-google"]'));
      await flushMicrotasks();
    });
    expect(assignMock).not.toHaveBeenCalled();
    expect(state.rememberOAuthAttempt).not.toHaveBeenCalled();
    expect(container.textContent).toContain('common.error');

    vi.clearAllMocks();
    state.currentOrg = null;
    await renderMounted(<MeetingPlatforms canConnect />);
    state.platformConnectStart.mockResolvedValueOnce({
      state: 'orgless-state',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=orgless-state',
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-google"]'));
      await flushMicrotasks();
    });
    expect(assignMock).not.toHaveBeenCalled();
    expect(state.rememberOAuthAttempt).not.toHaveBeenCalled();
    expect(container.textContent).toContain('common.error');
    state.currentOrg = 'org-a';
    await renderMounted(<MeetingPlatforms canConnect />);

    // Subsequent valid attempt clears the error and succeeds.
    vi.clearAllMocks();
    state.platformConnectStart.mockResolvedValueOnce({
      state: 'good-state',
      authorizeUrl: 'http://127.0.0.1:8787/oauth/authorize?state=good-state',
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platform-connect-zoom"]'));
      await flushMicrotasks();
    });
    expect(state.rememberOAuthAttempt).toHaveBeenCalledWith('good-state', 'org-a');
    expect(assignMock).toHaveBeenCalledWith('http://127.0.0.1:8787/oauth/authorize?state=good-state');
  });

  it('locks OAuth start and connectSandbox synchronously against rapid double-clicks and fences sandbox toasts on org switch', async () => {
    state.client.setQueryData(['meetingPlatform', 'connections'], []);
    state.client.setQueryData(['meetingPlatform', 'providers'], ['google_meet', 'zoom']);

    const startGate = createDeferred<{ state: string; authorizeUrl: string }>();
    state.platformConnectStart.mockReturnValue(startGate.promise);

    await renderMounted(<MeetingPlatforms canConnect />);

    const googleBtn = container.querySelector('[data-testid="meeting-platform-connect-google"]');
    const zoomBtn = container.querySelector('[data-testid="meeting-platform-connect-zoom"]');
    await act(async () => {
      clickNode(googleBtn);
      clickNode(googleBtn);
      clickNode(zoomBtn);
      await flushMicrotasks();
    });
    expect(state.platformConnectStart).toHaveBeenCalledTimes(1);
    expect(state.platformConnectStart).toHaveBeenCalledWith({ provider: 'google_meet' });

    await act(async () => {
      startGate.reject(new Error('network blip'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('network blip');

    // Sandbox connect rapid double-click fires only once, and org switch suppresses toast.
    const sandboxGate = createDeferred<unknown>();
    state.platformConnectSandbox.mockReturnValue(sandboxGate.promise);
    const sandboxBtn = container.querySelector('[data-testid="meeting-platform-connect-sandbox"]');
    await act(async () => {
      clickNode(sandboxBtn);
      clickNode(sandboxBtn);
      await flushMicrotasks();
    });
    expect(state.platformConnectSandbox).toHaveBeenCalledTimes(1);

    state.currentOrg = 'org-b';
    await act(async () => {
      sandboxGate.resolve({});
      await flushMicrotasks();
    });
    expect(state.toastCalls).toHaveLength(0);
  });

  it('fences Refresh all active against org switches, disables row Refresh/Disconnect while batch runs, and resets state on org change', async () => {
    const c1 = platformConnection({ id: 'c1', provider: 'zoom', displayName: 'a@example.test', status: 'active' });
    const c2 = platformConnection({ id: 'c2', provider: 'google_meet', displayName: 'b@example.test', status: 'active' });
    state.client.setQueryData(['meetingPlatform', 'connections'], [c1, c2]);
    state.client.setQueryData(['meetingPlatform', 'providers'], ['zoom']);

    const firstBatchGate = createDeferred<unknown>();
    state.platformRefresh.mockImplementation(({ connectionId }) => {
      if (connectionId === 'c1') return firstBatchGate.promise;
      return Promise.resolve({});
    });

    await renderMounted(<MeetingPlatforms canConnect />);

    const refreshAllBtn = container.querySelector('[data-testid="meeting-platforms-refresh-all"]');
    await act(async () => {
      clickNode(refreshAllBtn);
      await flushMicrotasks();
    });

    // While refreshingAll is active, row Refresh and Disconnect buttons are disabled so users cannot trigger BUSY races.
    const rowRefreshBtns = container
      .querySelectorAll('button')
      .filter((b) => b.textContent === en.meetings.platform.settings.refresh);
    const rowDisconnectBtns = container
      .querySelectorAll('button')
      .filter((b) => b.textContent === en.meetings.platform.settings.disconnect);
    expect(rowRefreshBtns.length).toBe(2);
    expect(rowDisconnectBtns.length).toBe(2);
    for (const btn of [...rowRefreshBtns, ...rowDisconnectBtns]) {
      expect(btn.disabled).toBe(true);
    }

    // Attempt clicking disabled row buttons while batch runs -> no extra RPCs and confirm does not open.
    await act(async () => {
      clickNode(rowRefreshBtns[0]);
      clickNode(rowDisconnectBtns[0]);
      await flushMicrotasks();
    });
    expect(state.platformRefresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') === null).toBe(true);

    // Switch org while c1 refresh is in flight -> c2 must NEVER be refreshed, and no status/toast leaks.
    state.currentOrg = 'org-b';
    await renderMounted(<MeetingPlatforms canConnect />);
    await act(async () => {
      firstBatchGate.resolve({});
      await flushMicrotasks();
    });
    expect(state.platformRefresh).toHaveBeenCalledTimes(1);
    expect(state.platformRefresh).toHaveBeenCalledWith({ connectionId: 'c1' });
    expect(state.toastCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-platforms-refresh-all-status"]') === null).toBe(true);

    // Run a successful batch in org-b -> status appears, then switching to org-c resets batch status directly.
    state.platformRefresh.mockReset();
    state.platformRefresh.mockResolvedValue({});
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-platforms-refresh-all"]'));
      await flushMicrotasks();
    });
    const statusEl = container.querySelector('[data-testid="meeting-platforms-refresh-all-status"]');
    expect(statusEl?.getAttribute('role')).toBe('status');
    expect(statusEl?.getAttribute('aria-live')).toBe('polite');
    expect(state.toastCalls).toHaveLength(1);

    state.currentOrg = 'org-c';
    await renderMounted(<MeetingPlatforms canConnect />);
    expect(container.querySelector('[data-testid="meeting-platforms-refresh-all-status"]') === null).toBe(true);

    // Open a row confirm dialog in org-c, then switch to org-d -> confirm closes without stealing focus onto Disconnect.
    const disconnectBtnInC = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    await act(async () => {
      clickNode(disconnectBtnInC);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') !== null).toBe(true);

    state.currentOrg = 'org-d';
    await renderMounted(<MeetingPlatforms canConnect />);
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') === null).toBe(true);
    const disconnectBtnInD = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    expect(disconnectBtnInD !== undefined).toBe(true);
    expect(activeElement() === disconnectBtnInD).toBe(false);
  });

  it('locks row Refresh and Disconnect synchronously on rapid double-clicks and fences row mutations across org switches', async () => {
    const c1 = platformConnection({ id: 'c1', provider: 'zoom', displayName: 'a@example.test', status: 'active' });
    state.client.setQueryData(['meetingPlatform', 'connections'], [c1]);
    state.client.setQueryData(['meetingPlatform', 'providers'], []);

    const rowRefreshGate = createDeferred<unknown>();
    state.platformRefresh.mockReturnValue(rowRefreshGate.promise);

    await renderMounted(<MeetingPlatforms canConnect />);

    const refreshBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.refresh);
    const disconnectBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    const refreshAllBtn = container.querySelector('[data-testid="meeting-platforms-refresh-all"]');
    await act(async () => {
      clickNode(refreshBtn);
      clickNode(refreshBtn);
      clickNode(disconnectBtn);
      clickNode(refreshAllBtn);
      await flushMicrotasks();
    });
    expect(state.platformRefresh).toHaveBeenCalledTimes(1);
    expect(refreshBtn?.disabled).toBe(true);
    expect(disconnectBtn?.disabled).toBe(true);
    expect(refreshAllBtn?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') === null).toBe(true);

    // Org switches before row refresh resolves -> suppresses toast.
    state.currentOrg = 'org-b';
    await act(async () => {
      rowRefreshGate.resolve({});
      await flushMicrotasks();
    });
    expect(state.toastCalls).toHaveLength(0);

    // Re-render in org-b and verify rapid double-click on disconnectYes fires once, and org switch aborts disconnect RPC.
    await renderMounted(<MeetingPlatforms canConnect />);
    const discardGate = createDeferred<unknown>();
    state.importDiscardEmpty.mockReturnValueOnce(discardGate.promise);
    state.platformDisconnect.mockResolvedValue({});

    const openConfirmBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    await act(async () => {
      clickNode(openConfirmBtn);
      await flushMicrotasks();
    });

    const confirmBtns = container.querySelector('[data-testid="meeting-platform-confirm"]')?.querySelectorAll('button') ?? [];
    const confirmYes = confirmBtns[0];
    await act(async () => {
      clickNode(confirmYes);
      clickNode(confirmYes);
      await flushMicrotasks();
    });
    expect(state.importDiscardEmpty).toHaveBeenCalledTimes(1);

    // Switch org while importDiscardEmpty is in flight -> platformDisconnect must NOT be called for the new org.
    state.currentOrg = 'org-c';
    await act(async () => {
      discardGate.resolve({});
      await flushMicrotasks();
    });
    expect(state.platformDisconnect).not.toHaveBeenCalled();
  });

  it('sets type="button" on inline alertdialog buttons, moves focus to Cancel on open, and restores focus to Disconnect on Cancel or Escape', async () => {
    const c1 = platformConnection({ id: 'c1', provider: 'zoom', displayName: 'a@example.test', status: 'active' });
    state.client.setQueryData(['meetingPlatform', 'connections'], [c1]);
    state.client.setQueryData(['meetingPlatform', 'providers'], []);

    await renderMounted(<MeetingPlatforms canConnect />);

    const initialDisconnectBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    // Initial mount must not steal focus.
    expect(initialDisconnectBtn !== undefined).toBe(true);
    expect(activeElement() === initialDisconnectBtn).toBe(false);

    // Open confirm -> focus genuinely transitions onto a distinct Cancel button inside alertdialog.
    await act(async () => {
      clickNode(initialDisconnectBtn);
      await flushMicrotasks();
    });
    const confirmBox = container.querySelector('[data-testid="meeting-platform-confirm"]');
    expect(confirmBox?.getAttribute('role')).toBe('alertdialog');
    const confirmBtns = confirmBox?.querySelectorAll('button') ?? [];
    expect(confirmBtns.length).toBe(2);
    const yesBtn = confirmBtns[0];
    const noBtn = confirmBtns[1];
    expect(yesBtn?.getAttribute('type')).toBe('button');
    expect(noBtn?.getAttribute('type')).toBe('button');
    expect(yesBtn?.className).toContain('max-md:min-h-11');
    expect(noBtn?.className).toContain('max-md:min-h-11');
    expect(noBtn !== initialDisconnectBtn).toBe(true);
    expect(activeElement() === noBtn).toBe(true);

    // Dismiss via Cancel button -> focus genuinely restores onto the remounted Disconnect trigger button.
    await act(async () => {
      clickNode(noBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') === null).toBe(true);
    const restoredAfterCancel = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    expect(restoredAfterCancel !== undefined).toBe(true);
    expect(restoredAfterCancel !== noBtn).toBe(true);
    expect(activeElement() === restoredAfterCancel).toBe(true);

    // Re-open confirm -> IME composing Escape does not dismiss; plain Escape dismisses and restores focus.
    await act(async () => {
      clickNode(restoredAfterCancel);
      await flushMicrotasks();
    });
    const reopenedBox = container.querySelector('[data-testid="meeting-platform-confirm"]');
    const reopenedCancel = reopenedBox?.querySelectorAll('button')[1];
    expect(reopenedCancel !== restoredAfterCancel).toBe(true);
    expect(activeElement() === reopenedCancel).toBe(true);

    await act(async () => {
      keyDownNode(reopenedBox, 'Escape', { isComposing: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') !== null).toBe(true);

    await act(async () => {
      keyDownNode(reopenedBox, 'Escape');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-platform-confirm"]') === null).toBe(true);
    const restoredAfterEscape = container
      .querySelectorAll('button')
      .find((b) => b.textContent === en.meetings.platform.settings.disconnect);
    expect(restoredAfterEscape !== undefined).toBe(true);
    expect(restoredAfterEscape !== reopenedCancel).toBe(true);
    expect(activeElement() === restoredAfterEscape).toBe(true);
  });

  it('degrades malformed or throwing lastSyncedAt timestamps to neverListed without crashing the card', async () => {
    state.client.setQueryData(['meetingPlatform', 'connections'], [
      platformConnection({ id: 'c-bad', displayName: 'bad@example.test', lastSyncedAt: 'not-a-date' }),
      platformConnection({ id: 'c-overflow', displayName: 'ovf@example.test', lastSyncedAt: '2026-02-30T10:00:00.000Z' }),
      platformConnection({ id: 'c-good', displayName: 'ok@example.test', lastSyncedAt: '2026-12-01T02:00:00.000Z' }),
    ]);
    state.client.setQueryData(['meetingPlatform', 'providers'], []);

    await renderMounted(<MeetingPlatforms canConnect />);
    const rows = container.querySelectorAll('[data-testid="meeting-platform-connection"]');
    expect(rows.length).toBe(3);
    expect(rows[0]?.textContent).toContain(en.meetings.platform.settings.neverListed);
    expect(rows[1]?.textContent).toContain(en.meetings.platform.settings.neverListed);
    expect(rows[2]?.textContent).toContain(en.meetings.platform.settings.lastListed.replace('{time}', 'dt:2026-12-01T02:00'));

    // Even if useFormat().dateTime throws RangeError on a valid-looking date, the card degrades cleanly.
    state.throwOnDateTime = true;
    await renderMounted(<MeetingPlatforms canConnect />);
    const rowsAfterThrow = container.querySelectorAll('[data-testid="meeting-platform-connection"]');
    expect(rowsAfterThrow.length).toBe(3);
    for (const row of rowsAfterThrow) {
      expect(row.textContent).toContain(en.meetings.platform.settings.neverListed);
    }
  });
});
