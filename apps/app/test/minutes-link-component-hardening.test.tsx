// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of MinutesLinkSwitchCard and MinutesLinkPanel (#11490): org fencing of a late create, a bad share path, a locked Retry and copy, and safe text, dates and view counts.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  create: null as null | (() => Promise<unknown>),
  listReads: 0,
  listImpl: null as null | (() => Promise<unknown>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  state.client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const isList = path.join('.') === 'meetings.minutesLink.list';
            return {
              queryKey: isList ? [...path, args?.input] : path,
              queryFn: () => {
                if (isList && state.listImpl) {
                  state.listReads += 1;
                  return state.listImpl();
                }
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'call') return () => (path.join('.') === 'meetings.minutesLink.create' && state.create ? state.create() : Promise.reject(new Error('unexpected rpc call')));
        if (prop === 'key' || prop === 'queryKey') return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) };
});
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/components/meeting-share-check.tsx', () => ({ MeetingShareCheck: () => null }));
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: ReactNode }) => <a>{children}</a> }));

const { MinutesLinkPanel, MinutesLinkSwitchCard, MinutesLinkView } = await import('../src/components/minutes-link.tsx');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const LINK = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4001';
const TOKEN = 'Zq9-_'.repeat(8) + 'Zq9';
const listKey = ['meetings', 'minutesLink', 'list', { meetingId: MEETING }];
const answer = (path: string) => ({ linkId: LINK, token: TOKEN, expiresAt: '2026-12-20T03:00:00.000Z', path });

function wrap(node: ReactNode) {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const harness = createScopedDomHarness(() => {
  state.create = null;
  state.listImpl = null;
  state.listReads = 0;
});

afterEach(async () => {
  await harness.teardownScopedDom();
  vi.unstubAllGlobals();
  setCurrentOrg(null);
});

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function mount(node: ReactNode) {
  const body = harness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  await act(async () => {
    root.render(wrap(node));
  });
  await flush();
  return container;
}

async function click(container: FakeDomNode, testId: string) {
  await act(async () => {
    container.querySelector(`[data-testid="${testId}"]`)!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

function seedPanel() {
  state.client.clear();
  state.client.setQueryData(listKey, { enabled: true, items: [] });
  state.client.setQueryData(['org', 'get'], { role: 'member' });
}

describe('MinutesLinkPanel hardening', () => {
  it('shows a safe error, not a link, when the answered path is not a root-relative path', async () => {
    seedPanel();
    state.create = async () => answer('//evil.example.test/x');
    const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    vi.stubGlobal('location', { origin: 'https://app.example.test' });
    await click(container, 'minutes-link-create');
    await flush();
    expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();
    expect(container.textContent).toContain(viMessages.common.error);
    expect(container.textContent).not.toContain('evil.example.test');
  });

  it('drops the answer of a create that finishes after the org changed', async () => {
    seedPanel();
    let finish!: (v: unknown) => void;
    state.create = () => new Promise((r) => (finish = r));
    setCurrentOrg('acme');
    const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    vi.stubGlobal('location', { origin: 'https://app.example.test' });
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    await click(container, 'minutes-link-create');
    setCurrentOrg('other');
    await act(async () => finish(answer(`/-/minutes#${TOKEN}`)));
    await flush();
    expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();
    invalidate.mockRestore();
  });

  it('copies once for a double press', async () => {
    seedPanel();
    state.create = async () => answer(`/-/minutes#${TOKEN}`);
    const writeText = vi.fn(() => new Promise<void>(() => undefined));
    const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    vi.stubGlobal('location', { origin: 'https://app.example.test' });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await click(container, 'minutes-link-create');
    await flush();
    await click(container, 'minutes-link-copy');
    await click(container, 'minutes-link-copy');
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('offers a Retry after a failed read that reads once for a double press', async () => {
    state.client.clear();
    state.client.setQueryData(['org', 'get'], { role: 'member' });
    state.listImpl = () => Promise.reject(new Error('boom'));
    const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    expect(state.listReads).toBe(1);
    state.listImpl = () => new Promise(() => undefined);
    await click(container, 'load-error-retry');
    // While it reads again there is nothing to press a second time.
    const again = container.querySelector('[data-testid="load-error-retry"]');
    expect(again === null || again.disabled).toBe(true);
    expect(state.listReads).toBe(2);
  });
});

describe('text, dates and counts', () => {
  const noop = () => undefined;

  it('renders a bad timestamp and a bad view count without throwing', () => {
    const items = [{ id: LINK, state: 'live' as const, createdAt: 'nope', expiresAt: '', revokedAt: null, views: Number.NaN, firstViewedAt: 'nope' }];
    const html = renderToStaticMarkup(
      wrap(<MinutesLinkView slug="acme" enabled items={items} canEnable={false} made={null} copy="idle" creating={false} revokingId={null} error={null} onCreate={noop} onRevoke={noop} onCopy={noop} onDismiss={noop} />),
    );
    expect(html).not.toContain('Invalid Date');
    expect(html).not.toContain('NaN lượt');
  });

  it('strips bidi and zero-width characters from the org list titles and names', () => {
    state.client.clear();
    state.client.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: true });
    state.client.setQueryData(['org', 'get'], { role: 'owner' });
    state.client.setQueryData(['meetings', 'minutesLink', 'orgList'], {
      items: [{ id: LINK, meetingId: MEETING, meetingTitle: 'Họp\u202E giao\u200B ban', canOpenMeeting: true, createdByName: 'Chị\u202E Lan', createdAt: '2026-11-20T03:00:00.000Z', expiresAt: '2026-12-20T03:00:00.000Z', views: 1, firstViewedAt: null }],
    });
    const html = renderToStaticMarkup(wrap(<MinutesLinkSwitchCard slug="acme" />));
    expect(html).toContain('Họp giao ban');
    expect(html).toContain('Chị Lan');
    expect(html).not.toMatch(/[\u202E\u200B]/);
    expect(html).not.toMatch(/\sid="org-minutes-links-search"/);
  });
});
