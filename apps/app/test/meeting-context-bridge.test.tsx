// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for <MeetingContextBridge /> (#12633):
// Linked Ludy Context Bridge pills, deterministic 1-click Smart Entity Auto-Suggest,
// module & RBAC fail-closed gating, single-flight + org/epoch fencing, and accessibility invariants.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Deal,
  MeetingLink,
  MeetingLinkSuggested,
  MeetingResults,
  PartyChoice,
  ProjectDetail,
  ProjectSummary,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_SUGGEST_ID = '11111111-1111-4111-8111-111111111112';
const DEAL_ID = '22222222-2222-4222-8222-222222222221';
const DEAL_SUGGEST_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333331';
const PROJECT_SUGGEST_ID = '33333333-3333-4333-8333-333333333332';
const QUOTE_ID = '44444444-4444-4444-8444-444444444441';
const ENVELOPE_ID = '55555555-5555-4555-8555-555555555551';
const USER_ID = '99999999-9999-4999-8999-999999999999';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'crm', 'projects', 'sign'] as string[],
  currentOrg: 'acme' as string | null,
  queriesCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  invalidatedKeys: [] as unknown[],
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
  links: [] as MeetingLink[],
  deal: null as Deal | null,
  quotes: [] as QuoteSummary[],
  project: null as ProjectDetail | null,
  signItems: [] as SignEnvelopeBySourceItem[],
  suggest: { tainted: true, ai: 'off', parties: [], deals: [] } as MeetingLinkSuggested,
  projectsList: [] as ProjectSummary[],
  partySearch: [] as PartyChoice[],
  dealsByParty: [] as Deal[],
  addLinkHandler: null as null | ((input: Record<string, unknown>) => Promise<MeetingLink>),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  subscribeOrgModules: () => () => undefined,
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => state.currentOrg,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, tone });
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey !== undefined) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = opts?.input ?? {};
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                state.queriesCalled.push({ route, input });
                if (route === 'meetings.links.list') return state.links;
                if (route === 'crm.deals.get') return state.deal;
                if (route === 'crm.quotes.byDeal') return state.quotes;
                if (route === 'projects.get') return state.project;
                if (route === 'sign.envelope.by_source') return { items: state.signItems };
                if (route === 'meetings.links.suggest') return state.suggest;
                if (route === 'projects.list') return { projects: state.projectsList };
                if (route === 'crm.parties.search') {
                  const q = typeof input.q === 'string' ? input.q.trim().toLowerCase() : '';
                  if (q === '') return [];
                  return state.partySearch.filter((p) => p.name.toLowerCase().includes(q));
                }
                if (route === 'crm.deals.byParty') {
                  const pid = typeof input.partyId === 'string' ? input.partyId : '';
                  return state.dealsByParty.filter((d) => d.partyId === pid);
                }
                return [];
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            const payload = input ?? {};
            state.calls.push({ route, input: payload });
            if (route === 'meetings.links.add' && state.addLinkHandler) {
              return state.addLinkHandler(payload);
            }
            return {
              id: '88888888-8888-4888-8888-888888888881',
              meetingId: String(payload.meetingId ?? MEETING_ID),
              kind: payload.kind as MeetingLink['kind'],
              targetId: String(payload.targetId ?? ''),
              label: null,
              createdBy: USER_ID,
              createdAt: '2026-12-25T02:00:00.000Z',
            } satisfies MeetingLink;
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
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
      const path = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      const qs = search && Object.keys(search).length > 0 ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${path}${qs}`, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingContextBridge } = await import('../src/components/meeting-context-bridge.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    published: { summary: 'Đã chốt phạm vi dự án' },
    draft: null,
    items: [
      { id: 'a1', stage: 'published', status: 'suggested' },
      { id: 'a2', stage: 'draft', status: 'suggested' },
      { id: 'a3', stage: 'published', status: 'accepted' },
    ],
    ...over,
  } as unknown as MeetingResults;
}

describe('<MeetingContextBridge /> (#12633)', () => {
  const harness = createScopedDomHarness();
  let mountedRoots: Root[] = [];

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'crm', 'projects', 'sign'];
    state.currentOrg = 'acme';
    state.queriesCalled = [];
    state.calls = [];
    state.invalidatedKeys = [];
    state.toasts = [];
    state.links = [];
    state.deal = null;
    state.quotes = [];
    state.project = null;
    state.signItems = [];
    state.suggest = { tainted: true, ai: 'off', parties: [], deals: [] };
    state.projectsList = [];
    state.partySearch = [];
    state.dealsByParty = [];
    state.addLinkHandler = null;
  });

  afterEach(async () => {
    for (const root of mountedRoots) {
      await act(async () => {
        root.unmount();
      });
    }
    mountedRoots = [];
    await harness.teardownScopedDom();
  });

  async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    mountedRoots.push(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    return container;
  }

  it('renders linked Party, Deal (with formatMoney), Quote, Project, Minutes eSign, and Open Actions pills', async () => {
    state.links = [
      {
        id: 'l-party',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        label: '\u202ECông ty Minh Châu',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'l-deal',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_ID,
        label: null,
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'l-project',
        meetingId: MEETING_ID,
        kind: 'project',
        targetId: PROJECT_ID,
        label: null,
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    state.deal = {
      id: DEAL_ID,
      partyId: PARTY_ID,
      partyName: 'Công ty Minh Châu',
      title: 'Gói ERP 2026',
      amount: '150000000.0000',
      currency: 'VND',
      stageId: 's1',
      stageKind: 'open',
      expectedClose: '2026-12-31',
      ownerUserId: USER_ID,
      lostReason: null,
      closedAt: null,
      version: 1,
      canDelete: true,
      followUp: null,
      partyDuplicateOf: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      actorOrigin: 'ui',
      tainted: false,
      referredByPartyId: null,
      referredByPartyName: null,
      referredByOrigin: 'ui',
      referralWonAt: null,
    };
    state.quotes = [
      {
        id: QUOTE_ID,
        dealId: DEAL_ID,
        dealTitle: 'Gói ERP 2026',
        partyId: PARTY_ID,
        partyName: 'Công ty Minh Châu',
        number: 'BG-2026-019',
        revision: 2,
        revisesId: null,
        status: 'sent',
        expired: false,
        validUntil: '2026-12-31',
        currency: 'VND',
        subtotal: '150000000',
        vatAmount: '15000000',
        total: '165000000',
        lineCount: 2,
        sentAt: '2026-12-20T03:00:00.000Z',
        sentVia: 'link',
        firstViewedAt: null,
        version: 1,
        createdBy: USER_ID,
        createdAt: '2026-12-20T02:00:00.000Z',
        updatedAt: '2026-12-20T03:00:00.000Z',
        actorOrigin: 'ui',
        tainted: false,
      },
    ];
    state.project = {
      id: PROJECT_ID,
      name: 'Triển khai ERP Minh Châu',
      description: null,
      ownerUserId: USER_ID,
      ownerName: 'An',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    state.signItems = [
      {
        sourceId: MEETING_ID,
        envelopeId: ENVELOPE_ID,
        title: 'Biên bản họp',
        status: 'in_progress',
        sealStatus: null,
        certificateCode: null,
        completedAt: null,
        signerCount: 2,
        signedCount: 1,
        createdAt: '2026-12-20T03:00:00.000Z',
        updatedAt: '2026-12-20T04:00:00.000Z',
        stale: false,
      },
    ];

    const container = await mount(
      <MeetingContextBridge
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp triển khai ERP Minh Châu"
        isRecorder={true}
        orgRole="owner"
        orgId="org-1"
        results={makeResults()}
      />,
      'vi',
    );

    const partyPill = container.querySelector('[data-testid="meeting-context-pill-party"]');
    expect(partyPill?.getAttribute('href')).toBe(`/acme/contacts?c=${PARTY_ID}`);
    expect(partyPill?.textContent).toContain('Công ty Minh Châu');
    expect(partyPill?.textContent).not.toContain('\u202E');
    expect(partyPill?.getAttribute('class')).toContain('max-md:min-h-11');

    const dealPill = container.querySelector('[data-testid="meeting-context-pill-deal"]');
    expect(dealPill?.getAttribute('href')).toBe(`/acme/deals?deal=${DEAL_ID}`);
    expect(dealPill?.textContent).toContain('Gói ERP 2026');
    expect(dealPill?.textContent).toContain('150.000.000');

    const quotePill = container.querySelector('[data-testid="meeting-context-pill-quote"]');
    expect(quotePill?.getAttribute('href')).toBe(`/acme/deals?deal=${DEAL_ID}&quote=${QUOTE_ID}`);
    expect(quotePill?.textContent).toContain('BG-2026-019');

    const projectPill = container.querySelector('[data-testid="meeting-context-pill-project"]');
    expect(projectPill?.getAttribute('href')).toBe(`/acme/projects/${PROJECT_ID}`);
    expect(projectPill?.textContent).toContain('Triển khai ERP Minh Châu');

    const signPill = container.querySelector('[data-testid="meeting-context-pill-sign"]');
    expect(signPill?.getAttribute('href')).toBe(`/acme/sign/envelopes/${ENVELOPE_ID}`);
    expect(signPill?.textContent).toContain('1/2');

    const actionsPill = container.querySelector('[data-testid="meeting-context-pill-open-actions"]');
    expect(actionsPill?.textContent).toContain('2 đầu việc chờ duyệt');

    // All core links exist -> zero auto-suggest strip and zero suggest queries
    expect(container.querySelector('[data-testid="meeting-smart-suggest-strip"]')).toBeNull();
    expect(state.queriesCalled.some((q) => q.route === 'meetings.links.suggest')).toBe(false);
    expect(state.queriesCalled.some((q) => q.route === 'projects.list')).toBe(false);
    expect(state.queriesCalled.some((q) => q.route === 'crm.parties.search')).toBe(false);
  });

  it('fails closed for viewer, non-recorder, and unknown roles (zero recorder-only or viewer-excluded RPCs)', async () => {
    state.links = [
      {
        id: 'l-deal',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_ID,
        label: 'Gói ERP 2026',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    state.projectsList = [
      {
        id: PROJECT_SUGGEST_ID,
        name: 'Triển khai ERP',
        description: null,
        ownerUserId: USER_ID,
        ownerName: 'An',
        status: 'active',
        visibility: 'org',
        memberCount: 2,
        openTaskCount: 1,
        doneTaskCount: 0,
        canManage: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];

    for (const scenario of [
      { isRecorder: true, orgRole: 'viewer' },
      { isRecorder: false, orgRole: 'owner' },
      { isRecorder: true, orgRole: 'guest' },
      { isRecorder: true, orgRole: undefined },
    ]) {
      state.queriesCalled = [];
      state.client.clear();
      const container = await mount(
        <MeetingContextBridge
          slug="acme"
          meetingId={MEETING_ID}
          meetingTitle="Họp triển khai ERP Minh Châu"
          isRecorder={scenario.isRecorder}
          orgRole={scenario.orgRole}
          orgId="org-1"
          results={makeResults()}
        />,
        'vi',
      );
      expect(container.querySelector('[data-testid="meeting-smart-suggest-strip"]')).toBeNull();
      expect(container.querySelector('[data-testid="meeting-smart-suggest-link-btn"]')).toBeNull();
      expect(state.queriesCalled.some((q) => q.route === 'meetings.links.suggest')).toBe(false);
      expect(state.queriesCalled.some((q) => q.route === 'projects.list')).toBe(false);
      expect(state.queriesCalled.some((q) => q.route === 'crm.parties.search')).toBe(false);
      expect(state.queriesCalled.some((q) => q.route === 'crm.deals.byParty')).toBe(false);

      if (scenario.orgRole !== 'owner') {
        // Non-writable roles must not fire quotes.byDeal or sign.envelope.by_source
        expect(state.queriesCalled.some((q) => q.route === 'crm.quotes.byDeal')).toBe(false);
        expect(state.queriesCalled.some((q) => q.route === 'sign.envelope.by_source')).toBe(false);
      }
      if (!scenario.isRecorder) {
        // Non-recorder only counts published open items (1 instead of 2)
        expect(container.querySelector('[data-testid="meeting-context-pill-open-actions"]')?.textContent).toContain('1 đầu việc chờ duyệt');
      }
      for (const root of mountedRoots) {
        await act(async () => {
          root.unmount();
        });
      }
      mountedRoots = [];
    }
  });

  it('gates CRM, Projects, and Sign queries fail-closed when modules are disabled', async () => {
    state.modules = ['kernel', 'meetings'];
    state.links = [
      {
        id: 'l-party',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        label: 'Công ty Minh Châu',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'l-deal',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_ID,
        label: 'Gói ERP',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'l-project',
        meetingId: MEETING_ID,
        kind: 'project',
        targetId: PROJECT_ID,
        label: 'Dự án ERP',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
    ];

    const container = await mount(
      <MeetingContextBridge
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp triển khai ERP"
        isRecorder={true}
        orgRole="owner"
        orgId="org-1"
        results={makeResults()}
      />,
      'vi',
    );

    expect(state.queriesCalled.map((q) => q.route)).toEqual(['meetings.links.list']);
    expect(container.querySelector('[data-testid="meeting-context-pill-deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-context-pill-quote"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-context-pill-project"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-context-pill-sign"]')).toBeNull();
    // Party pill renders as non-link span when CRM is disabled
    const partyPill = container.querySelector('[data-testid="meeting-context-pill-party"]');
    expect(partyPill?.tagName).toBe('SPAN');
  });

  it('merges deterministic suggestions (title party search + Vietnamese project fold), supports 1-click link with invalidation, single-flight, and dismiss', async () => {
    state.links = [];
    state.suggest = { tainted: true, ai: 'off', parties: [], deals: [] };
    state.partySearch = [
      { id: PARTY_SUGGEST_ID, name: 'Công ty TNHH Minh Châu', kind: 'organization', taxCode: null },
    ];
    state.projectsList = [
      {
        id: PROJECT_SUGGEST_ID,
        name: 'Website Minh Châu',
        description: null,
        ownerUserId: USER_ID,
        ownerName: 'An',
        status: 'active',
        visibility: 'org',
        memberCount: 2,
        openTaskCount: 1,
        doneTaskCount: 0,
        canManage: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];

    let resolveAdd: ((value: MeetingLink) => void) | null = null;
    state.addLinkHandler = async () =>
      await new Promise<MeetingLink>((resolve) => {
        resolveAdd = resolve;
      });

    const container = await mount(
      <MeetingContextBridge
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp Website Minh Châu 25/12/2026"
        isRecorder={true}
        orgRole="member"
        orgId="org-1"
        results={undefined}
      />,
      'vi',
    );

    // Bounded party search ran at most once with a contiguous ILIKE-compatible entity substring
    const partySearchCalls = state.queriesCalled.filter((q) => q.route === 'crm.parties.search');
    expect(partySearchCalls).toHaveLength(1);
    expect(partySearchCalls[0]?.input).toEqual({ q: 'Minh Châu', limit: 5 });

    const items = container.querySelectorAll('[data-testid="meeting-smart-suggest-item"]');
    expect(items).toHaveLength(2);
    expect(container.textContent).toContain('Gợi ý gắn hồ sơ Ludy');
    expect(container.textContent).toContain('Website Minh Châu');
    expect(container.textContent).toContain('Công ty TNHH Minh Châu');
    expect(container.textContent).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/i);

    const projectBtn = container.querySelector(
      `[data-testid="meeting-smart-suggest-link-btn"][data-candidate-id="${PROJECT_SUGGEST_ID}"]`,
    );
    expect(projectBtn).not.toBeNull();
    expect(projectBtn?.getAttribute('class')).toContain('max-md:min-h-11');

    // Double click must be guarded by single-flight lock
    await act(async () => {
      clickNode(projectBtn!);
      clickNode(projectBtn!);
    });
    expect(state.calls.filter((c) => c.route === 'meetings.links.add')).toHaveLength(1);
    expect(state.calls[0]?.input).toEqual({
      meetingId: MEETING_ID,
      kind: 'project',
      targetId: PROJECT_SUGGEST_ID,
    });

    await act(async () => {
      resolveAdd?.({
        id: 'l-proj-new',
        meetingId: MEETING_ID,
        kind: 'project',
        targetId: PROJECT_SUGGEST_ID,
        label: 'Website Minh Châu',
        createdBy: USER_ID,
        createdAt: '2026-12-25T02:00:00.000Z',
      });
    });
    await flushAsync();

    // All 6 required cache invalidations fired for a project link
    const invStrings = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(invStrings.some((k) => k.includes('meetings') && k.includes('links') && k.includes('list'))).toBe(true);
    expect(invStrings.some((k) => k.includes('meetings') && k.includes('links') && k.includes('suggest'))).toBe(true);
    expect(invStrings.some((k) => k.includes('meetings') && k.includes('links') && k.includes('byTarget'))).toBe(true);
    expect(invStrings.some((k) => k.includes('meetings') && k.includes('links') && k.includes('projectCard'))).toBe(true);
    expect(invStrings.some((k) => k.includes('salesInsight'))).toBe(true);
    expect(invStrings.some((k) => k.includes('contextHistory'))).toBe(true);
    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.tone).toBe('success');

    // Dismiss hides the suggest strip for this meeting
    const dismissBtn = container.querySelector('[data-testid="meeting-smart-suggest-dismiss"]');
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      clickNode(dismissBtn!);
    });
    expect(container.querySelector('[data-testid="meeting-smart-suggest-strip"]')).toBeNull();
  });

  it('uses deals.byParty fallback across multiple linked parties and fences stale org/cacheEpoch mutations', async () => {
    state.links = [
      {
        id: 'l-party-1',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        label: 'No-Deal Partner',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'l-party-2',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_SUGGEST_ID,
        label: 'Acme Corp',
        createdBy: USER_ID,
        createdAt: '2026-12-20T00:01:00.000Z',
      },
    ];
    state.suggest = { tainted: true, ai: 'off', parties: [], deals: [] };
    state.dealsByParty = [
      {
        id: DEAL_SUGGEST_ID,
        partyId: PARTY_SUGGEST_ID,
        partyName: 'Acme Corp',
        title: 'Acme Annual Plan',
        amount: '25000000',
        currency: 'VND',
        stageId: 's1',
        stageKind: 'open',
        expectedClose: '2026-12-31',
        ownerUserId: USER_ID,
        lostReason: null,
        closedAt: null,
        version: 1,
        canDelete: true,
        followUp: null,
        partyDuplicateOf: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
        actorOrigin: 'ui',
        tainted: false,
        referredByPartyId: null,
        referredByPartyName: null,
        referredByOrigin: 'ui',
        referralWonAt: null,
      },
    ];

    let resolveAdd: ((value: MeetingLink) => void) | null = null;
    state.addLinkHandler = async () =>
      await new Promise<MeetingLink>((resolve) => {
        resolveAdd = resolve;
      });

    const container = await mount(
      <MeetingContextBridge
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Acme Annual Plan review"
        isRecorder={true}
        orgRole="admin"
        orgId="org-1"
        results={undefined}
      />,
      'en',
    );

    expect(state.queriesCalled.some((q) => q.route === 'crm.deals.byParty')).toBe(true);
    expect(container.textContent).toContain('Suggested Ludy records');
    expect(container.textContent).toContain('Acme Annual Plan');

    const linkBtn = container.querySelector(
      `[data-testid="meeting-smart-suggest-link-btn"][data-candidate-id="${DEAL_SUGGEST_ID}"]`,
    );
    expect(linkBtn).not.toBeNull();
    await act(async () => {
      clickNode(linkBtn!);
    });

    // Simulate org switch + cacheEpoch bump while mutation is in flight
    state.currentOrg = 'other-org';
    bumpCacheEpoch(state.client);
    await act(async () => {
      resolveAdd?.({
        id: 'l-deal-stale',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_SUGGEST_ID,
        label: 'Acme Annual Plan',
        createdBy: USER_ID,
        createdAt: '2026-12-25T02:00:00.000Z',
      });
    });
    await flushAsync();

    // Fenced out: zero invalidations and zero toasts in the new org
    expect(state.invalidatedKeys).toHaveLength(0);
    expect(state.toasts).toHaveLength(0);
  });
});
