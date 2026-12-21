// SPDX-License-Identifier: AGPL-3.0-only
// "Ký biên bản họp" (Meetings, #4703): the settings card says whether signing minutes is on, only an owner or admin can change it, and the hook reads the setting as off while it loads. Rendered on the server,
// plus mounted regression coverage for fail-closed error states, cross-org fencing, submit locks, and accessibility (#11209).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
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

const mockApi = vi.hoisted(() => ({
  setCalls: [] as Array<{ enabled: boolean }>,
  setHandler: null as ((input: { enabled: boolean }) => Promise<{ enabled: boolean }>) | null,
  invalidateCalls: [] as unknown[],
  invalidateHandler: null as ((arg: unknown) => Promise<void>) | null,
  toastCalls: [] as Array<[string, string | undefined]>,
}));

vi.mock('../src/lib/api.ts', () => {
  const opts = (key: string) => ({
    queryOptions: () => ({ queryKey: [key], queryFn: () => Promise.reject(new Error('not fetched')) }),
    key: () => [key],
  });
  return {
    orpc: {
      meetings: {
        minutesEsign: {
          get: opts('esign'),
          set: {
            call: async (input: { enabled: boolean }) => {
              mockApi.setCalls.push(input);
              if (mockApi.setHandler) return mockApi.setHandler(input);
              return input;
            },
          },
          key: () => ['esign'],
        },
      },
      org: { get: opts('org') },
    },
    queryClient: {
      invalidateQueries: async (arg: unknown) => {
        mockApi.invalidateCalls.push(arg);
        if (mockApi.invalidateHandler) return mockApi.invalidateHandler(arg);
      },
    },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    mockApi.toastCalls.push([message, tone]);
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesEsignCard, useMinutesEsign } = await import('../src/components/minutes-esign.tsx');

function resetMockApi() {
  setCurrentOrg(null);
  mockApi.setCalls.length = 0;
  mockApi.setHandler = null;
  mockApi.invalidateCalls.length = 0;
  mockApi.invalidateHandler = null;
  mockApi.toastCalls.length = 0;
}

beforeEach(() => resetMockApi());

const render = (enabled: boolean | null, role: string | null, locale: 'en' | 'vi' = 'en') => {
  const client = new QueryClient();
  if (enabled !== null) client.setQueryData(['esign'], { enabled });
  if (role !== null) client.setQueryData(['org'], { role, slug: 'org-a', orgId: 'org-1' });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MinutesEsignCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

describe('MinutesEsignCard', () => {
  it('shows the setting as off by default and as on once it is turned on, in Vietnamese and English', () => {
    expect(render(false, 'owner')).toContain(en.meetings.minutesEsign.stateOff);
    expect(render(true, 'owner')).toContain(en.meetings.minutesEsign.stateOn);
    expect(render(false, 'owner', 'vi')).toContain('Ký biên bản họp');
    expect(render(false, 'owner', 'vi')).toContain(viMessages.meetings.minutesEsign.stateOff);
    // Nothing is drawn until the setting and org role are read.
    expect(render(null, 'owner')).toBe('');
    expect(render(false, null)).toBe('');
  });

  it('lets an owner or admin turn it on or off with accessible button attributes, and tells a member only they can', () => {
    for (const role of ['owner', 'admin']) {
      const offHtml = render(false, role);
      expect(offHtml).toContain(en.meetings.minutesEsign.turnOn);
      expect(offHtml).toContain('type="button"');
      expect(offHtml).toContain('max-md:min-h-11');
      expect(offHtml).toContain('aria-busy="false"');
      expect(render(true, role)).toContain(en.meetings.minutesEsign.turnOff);
      expect(offHtml).not.toContain(en.meetings.minutesEsign.adminOnly);
    }
    const member = render(false, 'member');
    expect(member).toContain(en.meetings.minutesEsign.adminOnly);
    expect(member).not.toContain('minutes-esign-toggle');
  });

  it('fails closed with an ErrorText instead of a misleading Off toggle when minutesEsign.get or org.get errors (#11209)', () => {
    const esignErrClient = new QueryClient();
    esignErrClient.setQueryData(['esign'], { enabled: false });
    esignErrClient
      .getQueryCache()
      .find({ queryKey: ['esign'] })
      ?.setState({ status: 'error', error: new Error('ESIGN_LOAD_FAILED'), fetchStatus: 'idle' });
    esignErrClient.setQueryData(['org'], { role: 'owner', slug: 'org-a', orgId: 'org-1' });
    const esignErrHtml = renderToStaticMarkup(
      <QueryClientProvider client={esignErrClient}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MinutesEsignCard />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(esignErrHtml).toContain('data-testid="minutes-esign-card"');
    expect(esignErrHtml).toContain('role="alert"');
    expect(esignErrHtml).toContain('ESIGN_LOAD_FAILED');
    expect(esignErrHtml).not.toContain('minutes-esign-state');
    expect(esignErrHtml).not.toContain('minutes-esign-toggle');

    const orgErrClient = new QueryClient();
    orgErrClient.setQueryData(['esign'], { enabled: false });
    orgErrClient.setQueryData(['org'], { role: 'owner', slug: 'org-a', orgId: 'org-1' });
    orgErrClient
      .getQueryCache()
      .find({ queryKey: ['org'] })
      ?.setState({ status: 'error', error: new Error('ORG_LOAD_FAILED'), fetchStatus: 'idle' });
    const orgErrHtml = renderToStaticMarkup(
      <QueryClientProvider client={orgErrClient}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MinutesEsignCard />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(orgErrHtml).toContain('data-testid="minutes-esign-card"');
    expect(orgErrHtml).toContain('role="alert"');
    expect(orgErrHtml).toContain('ORG_LOAD_FAILED');
    expect(orgErrHtml).not.toContain('minutes-esign-toggle');
    expect(orgErrHtml).not.toContain('minutes-esign-state');
  });

  it('keeps its words and the server error in both languages', () => {
    expect(en.meetings.minutesEsign.hint).toContain('Envelopes already made stay readable');
    expect(viMessages.meetings.minutesEsign.hint).toContain('Hồ sơ đã tạo vẫn xem được');
    expect(Object.keys(en.meetings.minutesEsign).sort()).toEqual(Object.keys(viMessages.meetings.minutesEsign).sort());
  });
});

describe('useMinutesEsign', () => {
  it('reads as off while the setting is not read or errored, and as on only when the server says so', () => {
    const read = (seed: boolean | null, errored = false): boolean => {
      const client = new QueryClient();
      if (seed !== null) client.setQueryData(['esign'], { enabled: seed });
      if (errored) {
        client
          .getQueryCache()
          .find({ queryKey: ['esign'] })
          ?.setState({ status: 'error', error: new Error('ESIGN_ERR'), fetchStatus: 'idle' });
      }
      let value = false;
      const Probe = () => {
        value = useMinutesEsign();
        return null;
      };
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
      return value;
    };
    expect(read(null)).toBe(false);
    expect(read(false)).toBe(false);
    expect(read(true)).toBe(true);
    expect(read(true, true)).toBe(false);
  });
});

describe('MinutesEsignCard hardening (#11209)', () => {
  const domHarness = createScopedDomHarness(resetMockApi);

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  const flushAsync = () =>
    act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

  function clickNode(node: FakeDomNode | null | undefined): void {
    if (!node) throw new Error('Expected DOM node to click');
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  }

  function createMountedCard(initialEnabled: boolean, initialOrg: { role: string; slug?: string; orgId?: string; id?: string }) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    qc.setQueryData(['esign'], { enabled: initialEnabled });
    qc.setQueryData(['org'], initialOrg);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      qc,
      container,
      root,
      render: async (node: ReactNode = <MinutesEsignCard />) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={qc}>
              <IntlProvider locale="en" messages={catalog('en')}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
        await flushAsync();
      },
    };
  }

  it('prevents duplicate contradictory toggles on synchronous double-click and manages aria-busy cleanly', async () => {
    const deferred = createDeferred<{ enabled: boolean }>();
    mockApi.setHandler = () => deferred.promise;

    const { container, render: mount } = createMountedCard(false, { role: 'owner', slug: 'org-a', orgId: 'org-1' });
    await mount();

    const toggleBtn = container.querySelector('[data-testid="minutes-esign-toggle"]')!;
    expect(toggleBtn.getAttribute('type')).toBe('button');
    expect(toggleBtn.getAttribute('class')).toContain('max-md:min-h-11');
    expect(toggleBtn.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(toggleBtn);
      clickNode(toggleBtn);
    });

    expect(mockApi.setCalls).toEqual([{ enabled: true }]);
    const pendingBtn = container.querySelector('[data-testid="minutes-esign-toggle"]')!;
    expect(pendingBtn.disabled).toBe(true);
    expect(pendingBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      deferred.resolve({ enabled: true });
    });
    await flushAsync();

    expect(mockApi.invalidateCalls).toEqual([{ queryKey: ['esign'] }]);
    expect(mockApi.toastCalls).toEqual([[en.meetings.minutesEsign.saved, 'success']]);
    const settledBtn = container.querySelector('[data-testid="minutes-esign-toggle"]')!;
    expect(settledBtn.disabled).toBe(false);
    expect(settledBtn.getAttribute('aria-busy')).toBe('false');
  });

  it('drops stale invalidation, toast, and error when the active org switches while flip is in flight', async () => {
    const deferred = createDeferred<{ enabled: boolean }>();
    mockApi.setHandler = () => deferred.promise;

    const { qc, container, render: mount } = createMountedCard(false, { role: 'owner', slug: 'org-a', orgId: 'org-1' });
    await mount();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-esign-toggle"]'));
    });
    expect(mockApi.setCalls).toEqual([{ enabled: true }]);

    // Switch org while mutation is still in flight.
    await act(async () => {
      qc.setQueryData(['org'], { role: 'owner', slug: 'org-b', orgId: 'org-2' });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="minutes-esign-toggle"]')?.getAttribute('aria-busy')).toBe('false');

    // Old org-a mutation resolves after switching to org-b: neither invalidation nor toast may fire.
    await act(async () => {
      deferred.resolve({ enabled: true });
    });
    await flushAsync();
    expect(mockApi.invalidateCalls).toEqual([]);
    expect(mockApi.toastCalls).toEqual([]);

    // Trigger a failure on org-b, verify alert shows, then switch to org-c and verify alert clears and stale errors drop.
    const errDeferred = createDeferred<{ enabled: boolean }>();
    mockApi.setHandler = () => errDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-esign-toggle"]'));
    });
    await act(async () => {
      errDeferred.reject(new Error('ESIGN_SAVE_FAILED'));
    });
    await flushAsync();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('ESIGN_SAVE_FAILED');

    await act(async () => {
      qc.setQueryData(['org'], { role: 'owner', id: 'org-3' });
    });
    await flushAsync();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('drops stale success toast if org switches while invalidateQueries is awaiting', async () => {
    const setDeferred = createDeferred<{ enabled: boolean }>();
    const invDeferred = createDeferred<void>();
    mockApi.setHandler = () => setDeferred.promise;
    mockApi.invalidateHandler = () => invDeferred.promise;

    const { qc, container, render: mount } = createMountedCard(false, { role: 'owner', slug: 'org-a', orgId: 'org-1' });
    await mount();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-esign-toggle"]'));
    });
    await act(async () => {
      setDeferred.resolve({ enabled: true });
    });
    await flushAsync();
    expect(mockApi.invalidateCalls).toEqual([{ queryKey: ['esign'] }]);
    expect(mockApi.toastCalls).toEqual([]);

    // Switch org before invalidateQueries completes.
    await act(async () => {
      qc.setQueryData(['org'], { role: 'owner', slug: 'org-b', orgId: 'org-2' });
    });
    await flushAsync();

    await act(async () => {
      invDeferred.resolve();
    });
    await flushAsync();
    expect(mockApi.toastCalls).toEqual([]);
  });

  it('drops stale invalidation and toast after unmount while flip is in flight', async () => {
    const deferred = createDeferred<{ enabled: boolean }>();
    mockApi.setHandler = () => deferred.promise;

    const { container, root, render: mount } = createMountedCard(false, { role: 'owner', slug: 'org-a', orgId: 'org-1' });
    await mount();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-esign-toggle"]'));
    });

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      deferred.resolve({ enabled: true });
    });
    await flushAsync();

    expect(mockApi.invalidateCalls).toEqual([]);
    expect(mockApi.toastCalls).toEqual([]);
  });
});
