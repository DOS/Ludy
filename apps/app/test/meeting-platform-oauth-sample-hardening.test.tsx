// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingPlatformOAuthCallbackPage and MeetingSamplePage (#11255):
// 1. OAuth callback: org-scoped clientForOrg(slug), validated slug links, throwing history.replaceState safety,
//    provider + instance keyed read/start guards across StrictMode & SPA provider transitions,
//    scoped & mount-fenced query invalidation, https-only BiDi/control-scrubbed AdminConsent link,
//    rel="noopener noreferrer", nested OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED detection, and live regions.
// 2. Sample meeting: org-scoped clientForOrg(slug) status & dismiss RPCs + query keys, synchronous dismissingRef
//    double-click lock, mount + active-slug fencing before toast/navigate, Retry (44px mobile) + Back error recovery,
//    BCP-47 English locale prefix (/^en(?:-|$)/i), sanitized formatSeconds, composite decision keys, and useId().
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type ConnectFinishCall = {
  slug: string;
  input: { provider: string; state: string; code: string };
};

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  routeParams: {} as Record<string, string | undefined>,
  navigateCalls: [] as Array<{ to: string; params?: Record<string, string> | undefined }>,
  toastCalls: [] as Array<{ message: string; variant?: string | undefined }>,
  setCurrentOrgCalls: [] as Array<string | null>,
  connectFinishCalls: [] as ConnectFinishCall[],
  connectFinishImpl: null as null | ((call: ConnectFinishCall) => Promise<{ connectionId: string; displayName: string; reconnected: boolean }>),
  sampleStatusCalls: [] as Array<{ slug: string }>,
  sampleStatusImpl: null as null | ((slug: string) => Promise<{ dismissed: boolean }>),
  sampleDismissCalls: [] as Array<{ slug: string }>,
  sampleDismissImpl: null as null | ((slug: string) => Promise<{ dismissed: true }>),
  oauthAttempts: new Map<string, string>(),
  adminLinks: new Map<string, string>(),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => testState.routeParams,
    useNavigate: () => (opts: { to: string; params?: Record<string, string> }) => {
      testState.navigateCalls.push({ to: opts.to, params: opts.params });
      return Promise.resolve();
    },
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
    } & Record<string, unknown>) => {
      const resolvedPath = (to ?? '').replace('$slug', params?.slug ?? '');
      const href = hash ? `${resolvedPath}#${hash}` : resolvedPath;
      return createElement('a', { href, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant?: string) => {
    testState.toastCalls.push({ message, variant });
  },
}));

vi.mock('../src/lib/oauth.ts', () => ({
  isValidOAuthState: (state: string) => /^[A-Za-z0-9_-]{43}$/.test(state),
  takeOAuthAttempt: (state: string) => {
    const val = testState.oauthAttempts.get(state) ?? null;
    testState.oauthAttempts.delete(state);
    return val;
  },
}));

vi.mock('../src/lib/calendar-oauth.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/lib/calendar-oauth.ts')>();
  return {
    ...orig,
    takeAdminLink: (state: string) => {
      const val = testState.adminLinks.get(state) ?? null;
      testState.adminLinks.delete(state);
      return val;
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

  const makeOrpc = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.resolve({}),
          });
        }
        return makeOrpc([...path, prop]);
      },
    });

  return {
    orpc: makeOrpc([]),
    orglessClient: {
      channels: {
        oauthResolveAttempt: async () => ({ orgSlug: null }),
      },
    },
    queryClient: testState.queryClient,
    setCurrentOrg: (slug: string | null) => {
      testState.setCurrentOrgCalls.push(slug);
    },
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    clientForOrg: (slug: string) => ({
      meetingPlatform: {
        connectFinish: async (input: { provider: string; state: string; code: string }) => {
          const call: ConnectFinishCall = { slug, input };
          testState.connectFinishCalls.push(call);
          if (testState.connectFinishImpl) return testState.connectFinishImpl(call);
          return { connectionId: 'conn-1', displayName: 'Zoom', reconnected: false };
        },
      },
      meetings: {
        sample: {
          status: async () => {
            testState.sampleStatusCalls.push({ slug });
            if (testState.sampleStatusImpl) return testState.sampleStatusImpl(slug);
            return { dismissed: false };
          },
          dismiss: async () => {
            testState.sampleDismissCalls.push({ slug });
            if (testState.sampleDismissImpl) return testState.sampleDismissImpl(slug);
            return { dismissed: true as const };
          },
        },
      },
    }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  AdminConsent,
  MeetingPlatformOAuthCallbackPage,
  isAdminConsentRequiredError,
  parseSafeOrgSlug,
  sanitizeAdminConsentLink,
} = await import('../src/routes/meeting-platform-oauth.tsx');

const {
  MeetingSamplePage,
  formatSeconds,
  parseSafeSampleOrgSlug,
  resolveSampleLocale,
  sampleStatusQueryKey,
} = await import('../src/routes/meeting-sample.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('meeting-platform-oauth pure helpers (#11255)', () => {
  it('validates org slug format strictly', () => {
    expect(parseSafeOrgSlug('acme')).toBe('acme');
    expect(parseSafeOrgSlug('org-2026')).toBe('org-2026');
    expect(parseSafeOrgSlug('A1')).toBe('A1');
    expect(parseSafeOrgSlug('a')).toBe('a');

    expect(parseSafeOrgSlug('')).toBeNull();
    expect(parseSafeOrgSlug('  acme  ')).toBeNull();
    expect(parseSafeOrgSlug('../evil')).toBeNull();
    expect(parseSafeOrgSlug('acme/settings')).toBeNull();
    expect(parseSafeOrgSlug('acme?x=1')).toBeNull();
    expect(parseSafeOrgSlug('acme#frag')).toBeNull();
    expect(parseSafeOrgSlug('-acme')).toBeNull();
    expect(parseSafeOrgSlug('acme-')).toBeNull();
    expect(parseSafeOrgSlug(`acme\u202e`)).toBeNull();
    expect(parseSafeOrgSlug('a'.repeat(64))).toBeNull();
    expect(parseSafeOrgSlug(null)).toBeNull();
    expect(parseSafeOrgSlug(123)).toBeNull();
  });

  it('validates https-only AdminConsent links and scrubs BiDi/control characters', () => {
    const valid =
      'https://login.microsoftonline.com/organizations/adminconsent?client_id=11111111-2222-4333-8444-555555555555&redirect_uri=https%3A%2F%2Fapp.example.test%2Fmeetings%2Foauth%2Fmicrosoft_teams%2Fcallback';
    expect(sanitizeAdminConsentLink(valid)).toBe(valid);

    const tainted =
      '  https://login.microsoftonline.com/organizations/adminconsent\u202e\u200f\u0007?client_id=abc\u2066  ';
    expect(sanitizeAdminConsentLink(tainted)).toBe(
      'https://login.microsoftonline.com/organizations/adminconsent?client_id=abc',
    );

    const userinfoHost = 'login.microsoftonline.com';
    const withCreds = `https://${'admin'}:${'secret'}@${userinfoHost}/organizations/adminconsent`;
    expect(sanitizeAdminConsentLink(withCreds)).toBeNull();

    expect(sanitizeAdminConsentLink('http://login.microsoftonline.com/organizations/adminconsent')).toBeNull();
    expect(sanitizeAdminConsentLink('javascript:alert(1)')).toBeNull();
    expect(sanitizeAdminConsentLink('java\u0000script:alert(1)')).toBeNull();
    expect(sanitizeAdminConsentLink('\u202ejavascript:alert(1)')).toBeNull();
    expect(sanitizeAdminConsentLink('data:text/html,<h1>x</h1>')).toBeNull();
    expect(sanitizeAdminConsentLink('/relative/path')).toBeNull();
    expect(sanitizeAdminConsentLink('   \u202e\u200f   ')).toBeNull();
    expect(sanitizeAdminConsentLink(`https://example.test/${'a'.repeat(4100)}`)).toBeNull();
    expect(sanitizeAdminConsentLink(null)).toBeNull();
  });

  it('detects OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED across top-level, data, and cause error shapes', () => {
    expect(isAdminConsentRequiredError({ code: 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED' })).toBe(true);
    expect(isAdminConsentRequiredError({ data: { code: 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED' } })).toBe(true);
    expect(isAdminConsentRequiredError({ cause: { code: 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED' } })).toBe(true);
    expect(isAdminConsentRequiredError({ cause: { data: { code: 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED' } } })).toBe(true);

    expect(isAdminConsentRequiredError({ code: 'OTHER_ERROR' })).toBe(false);
    expect(isAdminConsentRequiredError(null)).toBe(false);
    expect(isAdminConsentRequiredError('OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED')).toBe(false);
    const throwingGetter = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('boom');
      },
    });
    expect(isAdminConsentRequiredError(throwingGetter)).toBe(false);
  });
});

describe('meeting-sample pure helpers (#11255)', () => {
  it('validates org slug format strictly', () => {
    expect(parseSafeSampleOrgSlug('acme')).toBe('acme');
    expect(parseSafeSampleOrgSlug('org-a')).toBe('org-a');
    expect(parseSafeSampleOrgSlug('../evil')).toBeNull();
    expect(parseSafeSampleOrgSlug('acme/bad')).toBeNull();
    expect(parseSafeSampleOrgSlug('')).toBeNull();
    expect(parseSafeSampleOrgSlug(undefined)).toBeNull();
  });

  it('detects English locale via BCP-47 prefix', () => {
    expect(resolveSampleLocale('en')).toBe('en');
    expect(resolveSampleLocale('en-US')).toBe('en');
    expect(resolveSampleLocale('EN-gb')).toBe('en');
    expect(resolveSampleLocale('en-Latn-US')).toBe('en');
    expect(resolveSampleLocale(' en-AU ')).toBe('en');

    expect(resolveSampleLocale('vi')).toBe('vi');
    expect(resolveSampleLocale('vi-VN')).toBe('vi');
    expect(resolveSampleLocale('eo')).toBe('vi');
    expect(resolveSampleLocale('english')).toBe('vi');
    expect(resolveSampleLocale('')).toBe('vi');
    expect(resolveSampleLocale(undefined)).toBe('vi');
  });

  it('sanitizes formatSeconds for negative, non-finite, and fractional inputs', () => {
    expect(formatSeconds(0)).toBe('00:00');
    expect(formatSeconds(8)).toBe('00:08');
    expect(formatSeconds(95)).toBe('01:35');
    expect(formatSeconds(670)).toBe('11:10');
    expect(formatSeconds(65.9)).toBe('01:05');
    expect(formatSeconds(59.99)).toBe('00:59');
    expect(formatSeconds(0.9)).toBe('00:00');
    expect(formatSeconds(-0)).toBe('00:00');
    expect(formatSeconds(-5)).toBe('00:00');
    expect(formatSeconds(-0.5)).toBe('00:00');
    expect(formatSeconds(Number.NaN)).toBe('00:00');
    expect(formatSeconds(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatSeconds(Number.NEGATIVE_INFINITY)).toBe('00:00');
  });
});

describe('MeetingPlatformOAuthCallbackPage & AdminConsent hardening (#11255)', () => {
  const domHarness = createScopedDomHarness();
  let originalLocation: PropertyDescriptor | undefined;
  let originalHistory: PropertyDescriptor | undefined;

  function setBrowserLocation(pathname: string, search: string, replaceStateImpl?: () => void) {
    const loc = { pathname, search };
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: loc,
    });
    const historyObj = {
      replaceState: vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
        if (replaceStateImpl) {
          replaceStateImpl();
          return;
        }
        if (typeof url === 'string') {
          const idx = url.indexOf('?');
          loc.pathname = idx >= 0 ? url.slice(0, idx) : url;
          loc.search = idx >= 0 ? url.slice(idx) : '';
        }
      }),
    };
    Object.defineProperty(globalThis, 'history', {
      configurable: true,
      writable: true,
      value: historyObj,
    });
    return { loc, historyObj };
  }

  function renderInTree(node: ReactNode, locale = 'en') {
    const body = domHarness.installScopedDom();
    const container = (globalThis.document as unknown as { createElement: (t: string) => FakeDomNode }).createElement('div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = (nextNode: ReactNode, nextLocale = locale) => {
      act(() => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={testState.queryClient}>
              <IntlProvider locale={nextLocale as 'en' | 'vi'} messages={catalog(nextLocale.startsWith('en') ? 'en' : 'vi')}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
    };
    render(node, locale);
    return { container, root, render };
  }

  beforeEach(() => {
    setActiveLocale('en');
    originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    originalHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
    testState.queryClient.clear();
    testState.routeParams = {};
    testState.navigateCalls = [];
    testState.toastCalls = [];
    testState.setCurrentOrgCalls = [];
    testState.connectFinishCalls = [];
    testState.connectFinishImpl = null;
    testState.sampleStatusCalls = [];
    testState.sampleStatusImpl = null;
    testState.sampleDismissCalls = [];
    testState.sampleDismissImpl = null;
    testState.oauthAttempts.clear();
    testState.adminLinks.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalLocation) {
      Object.defineProperty(globalThis, 'location', originalLocation);
    } else {
      delete (globalThis as Record<string, unknown>).location;
    }
    if (originalHistory) {
      Object.defineProperty(globalThis, 'history', originalHistory);
    } else {
      delete (globalThis as Record<string, unknown>).history;
    }
    vi.restoreAllMocks();
  });

  it('AdminConsent scrubs BiDi/control chars, rejects non-https links, and uses rel="noopener noreferrer"', () => {
    const { container, render } = renderInTree(
      <AdminConsent link={'https://login.microsoftonline.com/organizations/adminconsent\u202e\u0007?client_id=test'} />,
    );
    const linkNode = container.querySelector('[data-testid="meeting-platform-admin-link"]');
    expect(linkNode?.textContent).toBe('https://login.microsoftonline.com/organizations/adminconsent?client_id=test');
    const guide = container.querySelector('[data-testid="meeting-platform-guide"]');
    expect(guide?.getAttribute('rel')).toBe('noopener noreferrer');

    render(<AdminConsent link="javascript:alert(1)" />);
    expect(container.querySelector('[data-testid="meeting-platform-admin-link"]')).toBeNull();

    render(<AdminConsent link="http://login.microsoftonline.com/organizations/adminconsent" />);
    expect(container.querySelector('[data-testid="meeting-platform-admin-link"]')).toBeNull();
  });

  it('survives throwing history.replaceState, scopes connectFinish via clientForOrg, invalidates only meetingPlatform/calendar queries, and sets polite live regions', async () => {
    const pending = createDeferred<{ connectionId: string; displayName: string; reconnected: boolean }>();
    testState.connectFinishImpl = () => pending.promise;
    testState.oauthAttempts.set('state-1', 'acme');
    testState.routeParams = { provider: 'zoom' };

    setBrowserLocation('/meetings/oauth/zoom/callback', '?code=code-1&state=state-1', () => {
      throw new DOMException('Blocked by sandbox', 'SecurityError');
    });

    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');
    const { container } = renderInTree(<MeetingPlatformOAuthCallbackPage />);

    await waitUntil(() => testState.connectFinishCalls.length === 1, 'connectFinish called once in StrictMode');
    expect(testState.connectFinishCalls).toEqual([
      { slug: 'acme', input: { provider: 'zoom', state: 'state-1', code: 'code-1' } },
    ]);
    expect(testState.setCurrentOrgCalls).toEqual([]);

    const loadingNode = container.querySelector('[data-testid="meeting-platform-oauth-loading"]');
    expect(loadingNode?.getAttribute('role')).toBe('status');
    expect(loadingNode?.getAttribute('aria-live')).toBe('polite');

    await act(async () => {
      pending.resolve({ connectionId: 'conn-1', displayName: 'Zoom Workspace', reconnected: false });
      await Promise.resolve();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="meeting-platform-oauth-connected"]') !== null,
      'connected status rendered',
    );
    const connectedNode = container.querySelector('[data-testid="meeting-platform-oauth-connected"]');
    expect(connectedNode?.getAttribute('role')).toBe('status');
    expect(connectedNode?.getAttribute('aria-live')).toBe('polite');
    expect(connectedNode?.textContent).toContain('Zoom Workspace');

    const backLink = container.querySelector('a');
    expect(backLink?.getAttribute('href')).toBe('/acme/settings/security#meeting-platforms');

    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenNthCalledWith(1, { queryKey: ['meetingPlatform'] });
    expect(invalidateSpy).toHaveBeenNthCalledWith(2, { queryKey: ['calendar'] });
  });

  it('suppresses cache invalidation when unmounted before connectFinish settles', async () => {
    const pending = createDeferred<{ connectionId: string; displayName: string; reconnected: boolean }>();
    testState.connectFinishImpl = () => pending.promise;
    testState.oauthAttempts.set('state-unmount', 'acme');
    testState.routeParams = { provider: 'zoom' };
    setBrowserLocation('/meetings/oauth/zoom/callback', '?code=code-u&state=state-unmount');

    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');
    const { root } = renderInTree(<MeetingPlatformOAuthCallbackPage />);

    await waitUntil(() => testState.connectFinishCalls.length === 1, 'connectFinish started');
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      pending.resolve({ connectionId: 'conn-u', displayName: 'Zoom', reconnected: false });
      await Promise.resolve();
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid org slug from OAuth attempt and links back safely to /', async () => {
    testState.oauthAttempts.set('state-bad', '../evil');
    testState.routeParams = { provider: 'zoom' };
    setBrowserLocation('/meetings/oauth/zoom/callback', '?code=code-bad&state=state-bad');

    const { container } = renderInTree(<MeetingPlatformOAuthCallbackPage />);
    await waitUntil(() => container.textContent.includes(en.meetings.platform.oauth.lost), 'lost error rendered');

    expect(testState.connectFinishCalls).toHaveLength(0);
    const backLink = container.querySelector('a');
    expect(backLink?.getAttribute('href')).toBe('/');
  });

  it('re-reads and finishes a new callback on SPA provider transition without freezing on stale refs', async () => {
    const firstPending = createDeferred<{ connectionId: string; displayName: string; reconnected: boolean }>();
    const secondPending = createDeferred<{ connectionId: string; displayName: string; reconnected: boolean }>();
    testState.connectFinishImpl = (call) =>
      call.input.provider === 'zoom' ? firstPending.promise : secondPending.promise;

    testState.oauthAttempts.set('state-zoom', 'org-a');
    testState.routeParams = { provider: 'zoom' };
    setBrowserLocation('/meetings/oauth/zoom/callback', '?code=code-zoom&state=state-zoom');

    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');
    const { container, render } = renderInTree(<MeetingPlatformOAuthCallbackPage />);
    await waitUntil(() => testState.connectFinishCalls.length === 1, 'first provider connectFinish started');

    // Transition SPA route to microsoft_teams on the same mounted component instance.
    testState.oauthAttempts.set('state-teams', 'org-b');
    testState.routeParams = { provider: 'microsoft_teams' };
    setBrowserLocation('/meetings/oauth/microsoft_teams/callback', '?code=code-teams&state=state-teams');
    render(<MeetingPlatformOAuthCallbackPage />);

    await waitUntil(() => testState.connectFinishCalls.length === 2, 'second provider connectFinish started');
    expect(testState.connectFinishCalls[1]).toEqual({
      slug: 'org-b',
      input: { provider: 'microsoft_teams', state: 'state-teams', code: 'code-teams' },
    });

    // Stale zoom response arrives late: must be fenced and must not invalidate or overwrite UI.
    await act(async () => {
      firstPending.resolve({ connectionId: 'conn-zoom', displayName: 'Stale Zoom', reconnected: false });
      await Promise.resolve();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="meeting-platform-oauth-connected"]')).toBeNull();

    // Active Teams response resolves cleanly.
    await act(async () => {
      secondPending.resolve({ connectionId: 'conn-teams', displayName: 'Microsoft Teams', reconnected: false });
      await Promise.resolve();
    });
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-platform-oauth-connected"]') !== null,
      'teams connected status rendered',
    );
    expect(container.querySelector('[data-testid="meeting-platform-oauth-connected"]')?.textContent).toContain(
      'Microsoft Teams',
    );
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/org-b/settings/security#meeting-platforms');
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
  });

  it('renders AdminConsent for nested .data.code and .cause.code OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED errors', async () => {
    const cleanAdminLink =
      'https://login.microsoftonline.com/organizations/adminconsent?client_id=11111111-2222-4333-8444-555555555555&redirect_uri=https%3A%2F%2Fapp.example.test%2Fmeetings%2Foauth%2Fmicrosoft_teams%2Fcallback';

    testState.connectFinishImpl = () => Promise.reject({ data: { code: 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED' } });
    testState.oauthAttempts.set('state-data', 'acme');
    testState.adminLinks.set('state-data', `${cleanAdminLink}\u202e`);
    testState.routeParams = { provider: 'microsoft_teams' };
    setBrowserLocation('/meetings/oauth/microsoft_teams/callback', '?code=code-1&state=state-data');

    const { container, render } = renderInTree(<MeetingPlatformOAuthCallbackPage />);
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-platform-admin-consent"]') !== null,
      'admin consent rendered for nested data.code',
    );
    expect(container.querySelector('[data-testid="meeting-platform-admin-link"]')?.textContent).toBe(cleanAdminLink);

    // Transition to zoom -> microsoft_teams with nested cause.code.
    testState.routeParams = { provider: 'zoom' };
    setBrowserLocation('/meetings/oauth/zoom/callback', '');
    render(<MeetingPlatformOAuthCallbackPage />);
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-platform-admin-consent"]') === null,
      'admin consent cleared on transition',
    );

    testState.connectFinishImpl = () =>
      Promise.reject({ cause: { code: 'OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED' }, message: 'Admin consent needed' });
    testState.oauthAttempts.set('state-cause', 'acme');
    testState.adminLinks.set('state-cause', cleanAdminLink);
    testState.routeParams = { provider: 'microsoft_teams' };
    setBrowserLocation('/meetings/oauth/microsoft_teams/callback', '?code=code-2&state=state-cause');
    render(<MeetingPlatformOAuthCallbackPage />);

    await waitUntil(
      () => container.querySelector('[data-testid="meeting-platform-admin-consent"]') !== null,
      'admin consent rendered for nested cause.code',
    );
    expect(container.querySelector('[data-testid="meeting-platform-admin-link"]')?.textContent).toBe(cleanAdminLink);
  });
});

describe('MeetingSamplePage hardening (#11255)', () => {
  const domHarness = createScopedDomHarness();

  function renderSample(locale = 'en') {
    const body = domHarness.installScopedDom();
    const container = (globalThis.document as unknown as { createElement: (t: string) => FakeDomNode }).createElement('div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = (nextLocale = locale) => {
      act(() => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={testState.queryClient}>
              <IntlProvider locale={nextLocale as 'en' | 'vi'} messages={catalog(/^en(?:-|$)/i.test(nextLocale) ? 'en' : 'vi')}>
                <MeetingSamplePage />
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
    };
    render(locale);
    return { container, root, render };
  }

  beforeEach(() => {
    setActiveLocale('en');
    testState.queryClient.clear();
    testState.routeParams = { slug: 'acme' };
    testState.navigateCalls = [];
    testState.toastCalls = [];
    testState.sampleStatusCalls = [];
    testState.sampleStatusImpl = null;
    testState.sampleDismissCalls = [];
    testState.sampleDismissImpl = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  it('scopes status query to slug via clientForOrg, detects en-US locale, and links disabled actions via useId()', async () => {
    testState.routeParams = { slug: 'acme' };
    const { container } = renderSample('en-US');

    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-remove"]') !== null, 'sample rendered');
    expect(testState.sampleStatusCalls.every((c) => c.slug === 'acme')).toBe(true);
    expect(testState.queryClient.getQueryData(sampleStatusQueryKey('acme'))).toEqual({ dismissed: false });
    expect(container.textContent).toContain('Weekly operations & sales review (Sample)');

    const createTaskBtn = container.querySelector('[data-testid="sample-action-create-task"]');
    const sendFollowupBtn = container.querySelector('[data-testid="sample-action-send-followup"]');
    const hintId = createTaskBtn?.getAttribute('aria-describedby') ?? '';
    expect(hintId).not.toBe('');
    expect(hintId).not.toBe('sample-disabled-actions-hint');
    expect(sendFollowupBtn?.getAttribute('aria-describedby')).toBe(hintId);
    const hintNode = container.querySelector(`[id="${hintId}"]`);
    expect(hintNode?.textContent).toContain(en.meetings.sample.disabledActionsHint);
    expect(createTaskBtn?.disabled).toBe(true);
    expect(sendFollowupBtn?.disabled).toBe(true);
  });

  it('blocks RPCs and renders safe fallback on invalid org slug', async () => {
    testState.routeParams = { slug: '../evil' };
    const { container } = renderSample('en');

    await waitUntil(
      () => container.querySelector('[data-testid="sample-meeting-invalid-org-back"]') !== null,
      'invalid org fallback rendered',
    );
    expect(testState.sampleStatusCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="sample-meeting-invalid-org-back"]')?.getAttribute('href')).toBe('/');
  });

  it('renders Retry (44px mobile touch target) and Back controls on statusQuery error and recovers on Retry', async () => {
    let fail = true;
    testState.sampleStatusImpl = async () => {
      if (fail) throw new Error('temporary network failure');
      return { dismissed: false };
    };
    const { container } = renderSample('en');

    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-retry"]') !== null, 'error recovery rendered');
    const retryBtn = container.querySelector('[data-testid="sample-meeting-retry"]')!;
    const backLink = container.querySelector('[data-testid="sample-meeting-error-back"]')!;
    expect(retryBtn.className).toContain('max-md:min-h-11');
    expect(backLink.className).toContain('max-md:min-h-11');
    expect(backLink.getAttribute('href')).toBe('/acme/meetings');

    fail = false;
    act(() => {
      clickNode(retryBtn);
    });

    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-remove"]') !== null, 'recovered after retry');
  });

  it('blocks rapid double-clicks on Remove via synchronous dismissingRef lock and navigates cleanly', async () => {
    const pendingDismiss = createDeferred<{ dismissed: true }>();
    testState.sampleDismissImpl = () => pendingDismiss.promise;

    const { container } = renderSample('en');
    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-remove"]') !== null, 'sample loaded');

    const removeBtn = container.querySelector('[data-testid="sample-meeting-remove"]')!;
    await act(async () => {
      clickNode(removeBtn);
      clickNode(removeBtn);
    });

    await waitUntil(() => testState.sampleDismissCalls.length === 1, 'dismiss called once');
    expect(testState.sampleDismissCalls).toEqual([{ slug: 'acme' }]);

    await act(async () => {
      pendingDismiss.resolve({ dismissed: true });
      await Promise.resolve();
    });

    await waitUntil(() => testState.navigateCalls.length === 1, 'navigated to meetings list');
    expect(testState.toastCalls).toEqual([{ message: en.meetings.sample.removedToast, variant: 'success' }]);
    expect(testState.navigateCalls).toEqual([{ to: '/$slug/meetings', params: { slug: 'acme' } }]);
  });

  it('suppresses toast and navigation if unmounted while dismiss is in flight', async () => {
    const pendingDismiss = createDeferred<{ dismissed: true }>();
    testState.sampleDismissImpl = () => pendingDismiss.promise;

    const { container, root } = renderSample('en');
    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-remove"]') !== null, 'sample loaded');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="sample-meeting-remove"]')!);
    });
    await waitUntil(() => testState.sampleDismissCalls.length === 1, 'dismiss started before unmount');
    expect(testState.sampleDismissCalls).toEqual([{ slug: 'acme' }]);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      pendingDismiss.resolve({ dismissed: true });
      await Promise.resolve();
    });

    expect(testState.toastCalls).toEqual([]);
    expect(testState.navigateCalls).toEqual([]);
  });

  it('suppresses stale toast and navigation when org slug switches while dismiss is in flight', async () => {
    const dismissOrgA = createDeferred<{ dismissed: true }>();
    testState.sampleDismissImpl = (slug) => (slug === 'org-a' ? dismissOrgA.promise : Promise.resolve({ dismissed: true }));
    testState.routeParams = { slug: 'org-a' };

    const { container, render } = renderSample('en');
    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-remove"]') !== null, 'org-a loaded');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="sample-meeting-remove"]')!);
    });
    await waitUntil(() => testState.sampleDismissCalls.length === 1, 'org-a dismiss started');
    expect(testState.sampleDismissCalls).toEqual([{ slug: 'org-a' }]);

    // Switch org while org-a dismiss is still pending.
    testState.routeParams = { slug: 'org-b' };
    render('en');
    await waitUntil(
      () => testState.sampleStatusCalls.some((c) => c.slug === 'org-b'),
      'org-b status queried',
    );
    await waitUntil(
      () => container.querySelector('[data-testid="sample-meeting-remove"]')?.disabled === false,
      'org-b remove unlocked',
    );

    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');
    await act(async () => {
      dismissOrgA.resolve({ dismissed: true });
      await Promise.resolve();
    });

    expect(testState.toastCalls).toEqual([]);
    expect(testState.navigateCalls).toEqual([]);
    for (const call of invalidateSpy.mock.calls) {
      expect(call[0]).not.toEqual(expect.objectContaining({ queryKey: sampleStatusQueryKey('org-b') }));
    }
  });

  it('releases dismissingRef after a failed dismiss so the user can retry, and suppresses error toast after unmount', async () => {
    const firstAttempt = createDeferred<{ dismissed: true }>();
    const secondAttempt = createDeferred<{ dismissed: true }>();
    let callCount = 0;
    testState.sampleDismissImpl = () => {
      callCount += 1;
      return callCount === 1 ? firstAttempt.promise : secondAttempt.promise;
    };

    const { container, root } = renderSample('en');
    await waitUntil(() => container.querySelector('[data-testid="sample-meeting-remove"]') !== null, 'sample loaded');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="sample-meeting-remove"]')!);
    });
    await waitUntil(() => testState.sampleDismissCalls.length === 1, 'first dismiss attempt started');
    expect(testState.sampleDismissCalls).toHaveLength(1);

    await act(async () => {
      firstAttempt.reject(new Error('dismiss failed'));
      await Promise.resolve();
    });
    await waitUntil(() => testState.toastCalls.length === 1, 'error toast shown');
    expect(testState.toastCalls[0]?.variant).toBe('error');
    await waitUntil(
      () => container.querySelector('[data-testid="sample-meeting-remove"]')?.disabled === false,
      'remove button re-enabled after failure',
    );

    // Retry and unmount before rejection settles: error toast must be suppressed.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sample-meeting-remove"]')!);
    });
    await waitUntil(() => testState.sampleDismissCalls.length === 2, 'second dismiss attempt started');
    expect(testState.sampleDismissCalls).toHaveLength(2);
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      secondAttempt.reject(new Error('late error after unmount'));
      await Promise.resolve();
    });
    expect(testState.toastCalls).toHaveLength(1);
  });
});
