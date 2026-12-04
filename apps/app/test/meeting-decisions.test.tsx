// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for MeetingDecisions (#6257): LoadError rendering on initial failure and on filter/page error
// with keepPreviousData (so stale rows never hide errors), w-full on filter NativeSelect controls, and vi/en parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionRegister, DecisionRegisterInput } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_ID = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000a1';
const SERIES_ID = '00000000-0000-4000-8000-0000000000b1';
const MEETING_ID = '00000000-0000-4000-8000-0000000000c1';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  listCalls: [] as DecisionRegisterInput[],
  listHandler: null as null | ((input: DecisionRegisterInput) => Promise<DecisionRegister>),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'projects', 'meetings'],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.decisions.list') {
                  const input = (opts?.input ?? {}) as DecisionRegisterInput;
                  state.listCalls.push(input);
                  if (!state.listHandler) throw new Error('missing listHandler');
                  return state.listHandler(input);
                }
                if (route === 'crm.deals.get') {
                  return { id: DEAL_ID, title: 'Gói triển khai Q4', partyName: 'Công ty Hoa Sen' };
                }
                if (route === 'projects.get') {
                  return { id: PROJECT_ID, name: 'Dự án Chuyển đổi số' };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    takeOrgLeftNotice: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { MeetingDecisions } = await import('../src/components/meeting-decisions.tsx');

const SAMPLE_REGISTER: DecisionRegister = {
  rows: [
    {
      meetingId: MEETING_ID,
      meetingTitle: 'Họp giao ban tuần 12',
      heldAt: '2026-12-01T02:00:00.000Z',
      heldOn: '2026-12-01',
      seriesId: SERIES_ID,
      position: 1,
      text: 'Chốt chiết khấu 5% cho hợp đồng năm.',
    },
  ],
  hasMore: false,
  series: [{ seriesId: SERIES_ID, title: 'Giao ban tuần', meetings: 2 }],
  deals: [DEAL_ID],
  projects: [PROJECT_ID],
};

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

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('MeetingDecisions DOM behavior (#6257)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.listCalls = [];
    state.listHandler = async () => SAMPLE_REGISTER;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountDecisions(locale: 'en' | 'vi' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <MeetingDecisions slug="acme" />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('renders decisions and full-width filter NativeSelects in vi and en', async () => {
    for (const [locale, expectedTitle, expectedSubmit] of [
      ['vi', viMessages.meetings.decisions.title, viMessages.meetings.decisions.search.submit],
      ['en', en.meetings.decisions.title, en.meetings.decisions.search.submit],
    ] as const) {
      state.queryClient.clear();
      const container = await mountDecisions(locale);
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, `cards (${locale})`);
      expect(container.textContent).toContain(expectedTitle);
      expect(container.textContent).toContain(expectedSubmit);
      expect(container.textContent).toContain('Chốt chiết khấu 5% cho hợp đồng năm.');

      await waitUntil(
        () =>
          container.querySelector('#decisions-deal') !== null &&
          container.querySelector('#decisions-project') !== null,
        `deal and project selects (${locale})`,
      );
      for (const id of ['decisions-series', 'decisions-deal', 'decisions-project']) {
        const select = container.querySelector(`#${id}`);
        expect(select).not.toBeNull();
        const wrapper = select?.parentNode;
        expect(wrapper?.className).toContain('w-full');
      }
      await domHarness.teardownScopedDom();
    }
  });

  it('renders LoadError on initial failure and recovers on Retry in vi and en', async () => {
    for (const [locale, retryLabel] of [
      ['vi', viMessages.common.retry],
      ['en', en.common.retry],
    ] as const) {
      state.queryClient.clear();
      let fail = true;
      state.listHandler = async () => {
        if (fail) throw new Error('network down');
        return SAMPLE_REGISTER;
      };
      const container = await mountDecisions(locale);
      await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, `initial load-error (${locale})`);
      expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain('network down');
      const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
      expect(retryBtn?.textContent).toBe(retryLabel);

      fail = false;
      await act(async () => {
        if (retryBtn) clickNode(retryBtn);
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, `recovered (${locale})`);
      expect(container.querySelector('[data-testid="load-error"]')).toBeNull();
      await domHarness.teardownScopedDom();
    }
  });

  it('renders LoadError when a filter change fails even though keepPreviousData keeps prior data truthy', async () => {
    let failFiltered = false;
    state.listHandler = async (input) => {
      if (input.seriesId && failFiltered) {
        throw new Error('filter query failed');
      }
      return SAMPLE_REGISTER;
    };

    const container = await mountDecisions('vi');
    await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'initial cards');

    failFiltered = true;
    const seriesSelect = container.querySelector('#decisions-series');
    expect(seriesSelect).not.toBeNull();
    await act(async () => {
      if (seriesSelect) setSelectValue(seriesSelect, SERIES_ID);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'filter load-error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain('filter query failed');
    expect(container.querySelector('[data-testid="decision-list"]')).toBeNull();
    expect(container.querySelector('[data-testid="decision-region"]')?.textContent).not.toContain('Chốt chiết khấu 5% cho hợp đồng năm.');

    failFiltered = false;
    const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
    expect(retryBtn?.textContent).toBe(viMessages.common.retry);
    await act(async () => {
      if (retryBtn) clickNode(retryBtn);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="decision-list"]') !== null, 'recovered list after retry');
    expect(container.querySelector('[data-testid="load-error"]')).toBeNull();
  });
});
