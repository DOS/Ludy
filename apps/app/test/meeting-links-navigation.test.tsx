// SPDX-License-Identifier: AGPL-3.0-only
// Tests clickable CRM/Project deep-link navigation inside MeetingLinks (#12116):
// verifies party -> /$slug/contacts?c=<id>, deal -> /$slug/deals?deal=<id>, project -> /$slug/projects/$id,
// >=44px mobile touch targets (PHONE_TARGET), calendar_event non-link, module-off fallback, testid preservation,
// and routerless graceful fallback.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type MeetingLink } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '01900000-0000-7000-8000-000000012201';
const PARTY_1 = '01900000-0000-7000-8000-000000012211';
const DEAL_1 = '01900000-0000-7000-8000-000000012221';
const PROJECT_1 = '01900000-0000-7000-8000-000000012231';
const EVENT_1 = '01900000-0000-7000-8000-000000012241';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  routerPresent: true,
  params: { slug: 'acme' } as Record<string, unknown> | undefined,
  links: [] as MeetingLink[],
  dealsById: new Map<string, { id: string; title: string; partyName: string }>(),
  projectsById: new Map<string, { id: string; name: string }>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings', 'crm', 'projects'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetings.links.list') return state.links;
                if (route === 'meetings.links.suggest') {
                  return { tainted: true, ai: 'off', parties: [], deals: [] };
                }
                if (route === 'crm.deals.get') {
                  const id = typeof opts?.input?.dealId === 'string' ? opts.input.dealId : '';
                  return state.dealsById.get(id) ?? null;
                }
                if (route === 'crm.deals.byParty') return [];
                if (route === 'projects.get') {
                  const id = typeof opts?.input?.id === 'string' ? opts.input.id : '';
                  return state.projectsById.get(id) ?? null;
                }
                if (route === 'projects.list') return { projects: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async () => ({});
        }
        return node([...path, prop]);
      },
    });
  const api = node([]);
  return {
    orpc: api,
    client: api,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useRouter: () => (state.routerPresent ? { state: {} } : null),
    useParams: () => state.params,
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${resolved}${qs}`, 'data-to': to, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLinks } = await import('../src/components/meeting-links.tsx');

const domHarness = createScopedDomHarness();

function makeLink(over: Partial<MeetingLink>): MeetingLink {
  return {
    id: 'l-1',
    meetingId: MEETING_1,
    kind: 'party',
    targetId: PARTY_1,
    label: 'Công ty Acme',
    createdBy: 'u1',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...over,
  };
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function mount(node: ReactNode): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(
      <StrictMode>
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await flush();
  });
  return { container, root };
}

describe('MeetingLinks clickable CRM & Project navigation (#12116)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.routerPresent = true;
    state.params = { slug: 'acme' };
    state.links = [];
    state.dealsById.clear();
    state.dealsById.set(DEAL_1, { id: DEAL_1, title: 'Gói kế toán năm', partyName: 'Công ty Acme' });
    state.projectsById.clear();
    state.projectsById.set(PROJECT_1, { id: PROJECT_1, name: 'Triển khai ERP' });
    setCurrentOrg('acme');
    state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-acme', role: 'owner' });
    setOrgModules(['kernel', 'meetings', 'crm', 'projects']);
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
  });

  it('renders 44px-target links for party, deal, and project while keeping calendar_event plain text and preserving testids', async () => {
    state.links = [
      makeLink({ id: 'l-party', kind: 'party', targetId: PARTY_1, label: 'Công ty Acme' }),
      makeLink({ id: 'l-deal', kind: 'deal', targetId: DEAL_1, label: null }),
      makeLink({ id: 'l-project', kind: 'project', targetId: PROJECT_1, label: null }),
      makeLink({ id: 'l-cal', kind: 'calendar_event', targetId: EVENT_1, label: 'Lịch tư vấn sáng' }),
    ];

    const { container } = await mount(<MeetingLinks meetingId={MEETING_1} isRecorder={false} />);

    expect(container.querySelector('[data-testid="meeting-links"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-links-copy"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-links-status"]')).not.toBeNull();

    const rows = container.querySelectorAll('[data-testid="meeting-link"]');
    expect(rows).toHaveLength(4);

    const partyLink = rows[0]?.querySelector('a');
    expect(partyLink?.getAttribute('href')).toBe(`/acme/contacts?c=${PARTY_1}`);
    expect(partyLink?.className).toContain('max-md:min-h-11');
    expect(partyLink?.textContent).toBe('Công ty Acme');

    const dealLink = rows[1]?.querySelector('a');
    expect(dealLink?.getAttribute('href')).toBe(`/acme/deals?deal=${DEAL_1}`);
    expect(dealLink?.className).toContain('max-md:min-h-11');
    expect(dealLink?.textContent).toBe('Gói kế toán năm (Công ty Acme)');

    const projectLink = rows[2]?.querySelector('a');
    expect(projectLink?.getAttribute('href')).toBe(`/acme/projects/${PROJECT_1}`);
    expect(projectLink?.className).toContain('max-md:min-h-11');
    expect(projectLink?.textContent).toBe('Triển khai ERP');

    // Calendar events stay non-navigable plain text.
    expect(rows[3]?.querySelector('a')).toBeNull();
    expect(rows[3]?.textContent).toContain('Lịch tư vấn sáng');
  });

  it('degrades to plain text when target module is disabled or when rendered outside RouterProvider', async () => {
    state.links = [
      makeLink({ id: 'l-party', kind: 'party', targetId: PARTY_1, label: 'Công ty Acme' }),
      makeLink({ id: 'l-project', kind: 'project', targetId: PROJECT_1, label: null }),
    ];

    setOrgModules(['kernel', 'meetings', 'projects']);
    const mountedModOff = await mount(<MeetingLinks meetingId={MEETING_1} isRecorder={false} />);
    const modOffRows = mountedModOff.container.querySelectorAll('[data-testid="meeting-link"]');
    expect(modOffRows[0]?.querySelector('a')).toBeNull();
    expect(modOffRows[1]?.querySelector('a')?.getAttribute('href')).toBe(`/acme/projects/${PROJECT_1}`);
    await domHarness.teardownScopedDom();

    setOrgModules(['kernel', 'meetings', 'crm', 'projects']);
    state.routerPresent = false;
    const mountedNoRouter = await mount(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    const noRouterRows = mountedNoRouter.container.querySelectorAll('[data-testid="meeting-link"]');
    expect(noRouterRows).toHaveLength(2);
    expect(noRouterRows[0]?.querySelector('a')).toBeNull();
    expect(noRouterRows[1]?.querySelector('a')).toBeNull();
    expect(noRouterRows[0]?.textContent).toContain('Công ty Acme');
  });
});
