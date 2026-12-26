// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for <DealMeetingStalledBanner />, <LinkedMeetings kind="deal" />,
// and <MeetingEcosystemHub /> 5th Finance Payment Promise card + Deal-Stalled alert strip (#12445).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingLink, MeetingOfTarget, MeetingResults } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const DEAL_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '00000000-0000-4000-8000-000000000099';
const RESULT_ID_PUB = '66666666-6666-4666-8666-666666666662';
const RESULT_ID_DRAFT = '66666666-6666-4666-8666-666666666661';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'crm', 'sign', 'projects', 'finance'] as string[],
  currentOrg: 'acme' as string | null,
  queryFnsCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  invalidatedKeys: [] as unknown[],
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
  copiedTexts: [] as string[],
  copyShouldFail: false,
  navigations: [] as Array<Record<string, unknown>>,
  dealGetHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  activityHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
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

vi.mock('../src/lib/meeting-handoffs-workbench.ts', () => ({
  copyHandoffText: async (text: string) => {
    if (state.copyShouldFail) return false;
    state.copiedTexts.push(text);
    return true;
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
                state.queryFnsCalled.push({ route, input });
                if (route === 'crm.deals.get' && state.dealGetHandler) {
                  return state.dealGetHandler(input);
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
            if (route === 'crm.activities.create' && state.activityHandler) {
              return state.activityHandler(payload);
            }
            return { id: '77777777-7777-4777-8777-777777777777' };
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
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigations.push(opts);
      return Promise.resolve();
    },
    useParams: () => ({ slug: 'acme' }),
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
    } & Record<string, unknown>) => {
      const path = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      const qs = search && Object.keys(search).length > 0 ? `?${new URLSearchParams(search).toString()}` : '';
      const h = hash ? `#${hash}` : '';
      return createElement('a', { href: `${path}${qs}${h}`, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DealMeetingStalledBanner } = await import('../src/components/deal-meeting-stalled-banner.tsx');
const { MeetingEcosystemHub } = await import('../src/components/meeting-ecosystem-hub.tsx');
const { orpc } = await import('../src/lib/api.ts');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function seedDeal(over: Record<string, unknown> = {}): void {
  const opts = orpc.crm.deals.get.queryOptions({ input: { dealId: DEAL_ID } });
  state.client.setQueryData(opts.queryKey, {
    id: DEAL_ID,
    partyId: PARTY_ID,
    partyName: 'Công ty Minh Anh',
    title: 'Gói ERP Q1',
    amount: '50000000',
    currency: 'VND',
    stageId: 'stage-1',
    stageKind: 'open',
    expectedClose: '2026-12-31',
    updatedAt: '2026-12-20T03:00:00.000Z',
    closedAt: null,
    ...over,
  });
}

function seedMe(userId: string = USER_ID): void {
  const opts = orpc.me.get.queryOptions();
  state.client.setQueryData(opts.queryKey, { userId });
}

function seedMeetingLinks(links: MeetingLink[]): void {
  const opts = orpc.meetings.links.list.queryOptions({ input: { meetingId: MEETING_ID } });
  state.client.setQueryData(opts.queryKey, links);
}

function makeMeetingOfTarget(over: Partial<MeetingOfTarget> = {}): MeetingOfTarget {
  return {
    linkId: 'k1',
    meetingId: MEETING_ID,
    title: 'Họp demo gói ERP',
    startedAt: '2026-12-20T03:00:00.000Z',
    status: 'ready',
    visibility: 'org',
    recorderUserId: USER_ID,
    decisions: 1,
    openItems: 0,
    ...over,
  };
}

function makeLink(over: Partial<MeetingLink>): MeetingLink {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    meetingId: MEETING_ID,
    kind: 'deal',
    targetId: DEAL_ID,
    label: 'Gói ERP Q1',
    createdBy: USER_ID,
    createdAt: '2026-12-20T03:00:00.000Z',
    ...over,
  };
}

describe('<DealMeetingStalledBanner /> and <MeetingEcosystemHub /> Finance bridge (#12445)', () => {
  const harness = createScopedDomHarness();
  let mountedRoots: Root[] = [];

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    mountedRoots = [];
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'crm', 'sign', 'projects', 'finance'];
    state.currentOrg = 'acme';
    state.queryFnsCalled = [];
    state.calls = [];
    state.invalidatedKeys = [];
    state.toasts = [];
    state.copiedTexts = [];
    state.copyShouldFail = false;
    state.navigations = [];
    state.dealGetHandler = null;
    state.activityHandler = null;
  });

  afterEach(async () => {
    for (const root of mountedRoots.splice(0)) {
      act(() => root.unmount());
    }
    await harness.teardownScopedDom();
  });

  function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    mountedRoots.push(root);
    act(() => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('renders DealMeetingStalledBanner for an open stalled deal with zero extra RPCs, creates follow-up task only on submit, and supports AI-off copy', async () => {
    seedDeal();
    seedMe(USER_ID);
    const now = new Date('2026-12-24T03:00:00.000Z');
    const container = mountNode(
      <DealMeetingStalledBanner
        slug="acme"
        dealId={DEAL_ID}
        partyId={PARTY_ID}
        orgId="org-1"
        orgRole="member"
        meetings={[makeMeetingOfTarget()]}
        now={now}
      />,
      'vi',
    );
    await flushAsync();

    // Zero extra RPCs on mount
    expect(state.queryFnsCalled).toEqual([]);
    expect(state.calls).toEqual([]);

    const banner = container.querySelector('[data-testid="deal-meeting-stalled-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-risk-level')).toBe('warning');
    expect(container.querySelector('[data-testid="deal-stalled-reason-no_next_step_after_meeting"]')).not.toBeNull();

    // Follow-up Vy link points to meeting detail #handoff-followup and never auto-sends; zero "Hỏi <coworker>" buttons
    const vyLink = container.querySelector('[data-testid="deal-stalled-vy-followup"]');
    expect(vyLink?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_ID}#handoff-followup`);
    expect(vyLink?.textContent).toBe('Soạn email theo sát qua Vy');
    expect(banner?.textContent).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);

    // Deterministic AI-off starter copy
    act(() => clickNode(container.querySelector('[data-testid="deal-stalled-copy-starter"]')!));
    await flushAsync();
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain('Gói ERP Q1');
    expect(container.querySelector('[data-testid="deal-stalled-live-status"]')?.textContent).toContain('Đã sao chép');

    // Open inline "Tạo việc theo sát" form (no API call until explicit submit)
    const toggleBtn = container.querySelector('[data-testid="deal-stalled-create-task-toggle"]')!;
    expect(toggleBtn.textContent).toBe('Tạo việc theo sát');
    act(() => clickNode(toggleBtn));
    await flushAsync();
    expect(state.calls).toEqual([]);

    const titleInput = container.querySelector('[data-testid="deal-stalled-task-title"]')!;
    act(() => setInputValue(titleInput, 'Gọi chị Hoa chốt lịch triển khai'));
    act(() => submitForm(container.querySelector('[data-testid="deal-stalled-task-form"]')!));
    await flushAsync();

    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.route).toBe('crm.activities.create');
    expect(state.calls[0]?.input).toMatchObject({
      partyId: PARTY_ID,
      dealId: DEAL_ID,
      kind: 'note',
      outcome: 'follow_up_needed',
      title: 'Gọi chị Hoa chốt lịch triển khai',
      nextStepText: 'Gọi chị Hoa chốt lịch triển khai',
      nextStepDueOn: '2026-12-26',
      createNextStepTask: true,
    });
    expect(container.querySelector('[data-testid="deal-stalled-task-saved-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="deal-stalled-task-form"]')).toBeNull();

    // Non-recorder member still gets follow-up task & AI-off copy, but NOT the recorder-only Vy #handoff-followup link
    seedMe('99999999-9999-4999-8999-999999999999');
    const nonRecorderContainer = mountNode(
      <DealMeetingStalledBanner
        slug="acme"
        dealId={DEAL_ID}
        partyId={PARTY_ID}
        orgId="org-1"
        orgRole="member"
        meetings={[makeMeetingOfTarget({ recorderUserId: USER_ID })]}
        now={now}
      />,
      'vi',
    );
    await flushAsync();
    expect(nonRecorderContainer.querySelector('[data-testid="deal-stalled-create-task-toggle"]')).not.toBeNull();
    expect(nonRecorderContainer.querySelector('[data-testid="deal-stalled-copy-starter"]')).not.toBeNull();
    expect(nonRecorderContainer.querySelector('[data-testid="deal-stalled-vy-followup"]')).toBeNull();
  });

  it('hides DealMeetingStalledBanner for won/lost deals and removes write CTAs for viewer role', async () => {
    seedDeal({ stageKind: 'won', expectedClose: '2026-12-01' });
    const wonContainer = mountNode(
      <DealMeetingStalledBanner
        slug="acme"
        dealId={DEAL_ID}
        orgRole="owner"
        meetings={[makeMeetingOfTarget({ openItems: 3 })]}
        now={new Date('2026-12-24T03:00:00.000Z')}
      />,
      'vi',
    );
    await flushAsync();
    expect(wonContainer.querySelector('[data-testid="deal-meeting-stalled-banner"]')).toBeNull();

    seedDeal({ stageKind: 'open', expectedClose: '2026-12-20' });
    const viewerContainer = mountNode(
      <DealMeetingStalledBanner
        slug="acme"
        dealId={DEAL_ID}
        orgRole="viewer"
        meetings={[makeMeetingOfTarget()]}
        now={new Date('2026-12-24T03:00:00.000Z')}
      />,
      'vi',
    );
    await flushAsync();
    expect(viewerContainer.querySelector('[data-testid="deal-meeting-stalled-banner"]')).not.toBeNull();
    expect(viewerContainer.querySelector('[data-testid="deal-stalled-create-task-toggle"]')).toBeNull();
    expect(viewerContainer.querySelector('[data-testid="deal-stalled-vy-followup"]')).toBeNull();
    expect(viewerContainer.querySelector('[data-testid="deal-stalled-viewer-note"]')).not.toBeNull();

    // Explicit writable role allowlist (#12494): unknown/empty/null roles fail closed; owner/admin/member may write.
    for (const deniedRole of [null, undefined, '', '   ', 'guest', 'external', 'auditor']) {
      const deniedContainer = mountNode(
        <DealMeetingStalledBanner
          slug="acme"
          dealId={DEAL_ID}
          orgRole={deniedRole}
          meetings={[makeMeetingOfTarget()]}
          now={new Date('2026-12-24T03:00:00.000Z')}
        />,
        'vi',
      );
      await flushAsync();
      expect(deniedContainer.querySelector('[data-testid="deal-stalled-create-task-toggle"]')).toBeNull();
      expect(deniedContainer.querySelector('[data-testid="deal-stalled-vy-followup"]')).toBeNull();
      expect(deniedContainer.querySelector('[data-testid="deal-stalled-viewer-note"]')).not.toBeNull();
    }

    for (const allowedRole of ['owner', 'admin', 'member']) {
      const allowedContainer = mountNode(
        <DealMeetingStalledBanner
          slug="acme"
          dealId={DEAL_ID}
          orgRole={allowedRole}
          meetings={[makeMeetingOfTarget()]}
          now={new Date('2026-12-24T03:00:00.000Z')}
        />,
        'vi',
      );
      await flushAsync();
      expect(allowedContainer.querySelector('[data-testid="deal-stalled-create-task-toggle"]')).not.toBeNull();
      expect(allowedContainer.querySelector('[data-testid="deal-stalled-viewer-note"]')).toBeNull();
    }
  });

  it('renders 5th Finance Payment Promise card with VND prefill, non-VND currency guard, and Deal-Stalled alert strip inside MeetingEcosystemHub', async () => {
    seedMeetingLinks([
      makeLink({ id: 'l1', kind: 'deal', targetId: DEAL_ID, label: 'Gói ERP Q1' }),
      makeLink({ id: 'l2', kind: 'party', targetId: PARTY_ID, label: 'Công ty Minh Anh' }),
    ]);
    seedDeal({ expectedClose: '2026-12-20', updatedAt: '2026-12-20T03:00:00.000Z' });

    const results: MeetingResults = {
      meetingId: MEETING_ID,
      isRecorder: true,
      draft: null,
      published: {
        id: RESULT_ID_PUB,
        feature: 'meetings.summary',
        stage: 'published',
        summary: 'Hai bên thống nhất lịch thanh toán.',
        decisions: [
          'Khách hàng cam kết chuyển khoản 25.000.000 đ trước 30/12/2026',
          'Client will transfer 500 USD deposit by 2027-01-10',
        ],
        tainted: false,
        updatedAt: '2026-12-20T04:00:00.000Z',
      },
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    const container = mountNode(
      <MeetingEcosystemHub
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp chốt thanh toán"
        meetingOccurredAt="2026-12-20T03:00:00.000Z"
        isRecorder
        orgRole="member"
        orgName="Acme VN"
        results={results}
      />,
      'vi',
    );
    await flushAsync();

    // Zero extra RPCs on initial render!
    expect(state.queryFnsCalled).toEqual([]);
    expect(state.calls).toEqual([]);

    // Compact Deal-Stalled alert strip appears from cached deal
    const strip = container.querySelector('[data-testid="ecosystem-deal-stalled-strip"]');
    expect(strip).not.toBeNull();
    expect(strip?.getAttribute('data-risk-level')).toBe('high');
    const dealLink = container.querySelector('[data-testid="ecosystem-deal-stalled-open-deal"]');
    expect(dealLink?.getAttribute('href')).toContain(`/acme/deals?deal=${DEAL_ID}`);

    // 5th Finance Payment Promise card renders
    const financeCard = container.querySelector('[data-testid="ecosystem-card-finance-payment-promise"]');
    expect(financeCard).not.toBeNull();
    expect(financeCard?.getAttribute('data-recommended')).toBe('true');

    const invoiceLinks = container.querySelectorAll('[data-testid="ecosystem-finance-invoice-link"]');
    expect(invoiceLinks).toHaveLength(2);
    // 1st promise (VND): prefills unitPrice=25000000
    expect(invoiceLinks[0]?.getAttribute('href')).toContain('/acme/sales-invoices?');
    expect(invoiceLinks[0]?.getAttribute('href')).toContain('unitPrice=25000000');
    expect(invoiceLinks[0]?.getAttribute('href')).toContain('sourceKind=meeting_payment_promise');
    expect(invoiceLinks[0]?.textContent).toBe('Lập hóa đơn nháp');

    // 2nd promise (USD): shows non-VND warning and MUST NOT prefill unitPrice
    expect(container.querySelector('[data-testid="ecosystem-finance-currency-warning"]')?.textContent).toContain('USD');
    expect(invoiceLinks[1]?.getAttribute('href')).toContain('/acme/sales-invoices?');
    expect(invoiceLinks[1]?.getAttribute('href')).not.toContain('unitPrice=');

    // AR Payment Reminders link
    const arLinks = container.querySelectorAll('[data-testid="ecosystem-finance-ar-link"]');
    expect(arLinks).toHaveLength(2);
    expect(arLinks[0]?.getAttribute('href')).toBe('/acme/payment-reminders');
    expect(arLinks[0]?.textContent).toBe('Nhắc thu nợ (AR)');
  });

  it('enforces ADR-0047 draft-only gate in MeetingEcosystemHub: recorder sees publish-first disabled handoff, non-recorder sees nothing', async () => {
    seedMeetingLinks([makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Công ty Minh Anh' })]);
    const draftOnlyResults: MeetingResults = {
      meetingId: MEETING_ID,
      isRecorder: true,
      draft: {
        id: RESULT_ID_DRAFT,
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'Bản nháp chưa công bố',
        decisions: ['Cam kết thanh toán 50 triệu ngày 30/12/2026'],
        tainted: false,
        updatedAt: '2026-12-24T03:00:00.000Z',
      },
      published: null,
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    // Recorder sees publish-first warning & disabled handoff buttons
    const recorderContainer = mountNode(
      <MeetingEcosystemHub
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp nháp"
        isRecorder
        orgRole="owner"
        results={draftOnlyResults}
      />,
      'vi',
    );
    await flushAsync();
    expect(recorderContainer.querySelector('[data-testid="ecosystem-finance-publish-first"]')).not.toBeNull();
    expect(recorderContainer.querySelector('[data-testid="ecosystem-finance-invoice-disabled"]')?.disabled).toBe(true);
    expect(recorderContainer.querySelector('[data-testid="ecosystem-finance-ar-disabled"]')?.disabled).toBe(true);
    expect(recorderContainer.querySelector('[data-testid="ecosystem-finance-invoice-link"]')).toBeNull();

    // Non-recorder must NOT see the finance card or any hint of hidden draft promises
    const readerContainer = mountNode(
      <MeetingEcosystemHub
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp nháp"
        isRecorder={false}
        orgRole="member"
        results={draftOnlyResults}
      />,
      'vi',
    );
    await flushAsync();
    expect(readerContainer.querySelector('[data-testid="ecosystem-card-finance-payment-promise"]')).toBeNull();
    expect(readerContainer.querySelector('[data-testid="ecosystem-finance-publish-first"]')).toBeNull();
  });

  it('resolves uncached linked deal buyer lazily on invoice click (success + failure fallback) and guards global-pack non-VND orgs', async () => {
    const OTHER_PARTY_ID = '33333333-3333-4333-8333-333333333333';
    seedMeetingLinks([
      makeLink({ id: 'l1', kind: 'deal', targetId: DEAL_ID, label: 'Gói ERP Q1' }),
      makeLink({ id: 'l2', kind: 'party', targetId: OTHER_PARTY_ID, label: 'Đối tác khác' }),
    ]);
    // Do NOT seed crm.deals.get so deal buyer must be resolved lazily on click (never falling back to parties[0]).
    const results: MeetingResults = {
      meetingId: MEETING_ID,
      isRecorder: true,
      draft: null,
      published: {
        id: RESULT_ID_PUB,
        feature: 'meetings.summary',
        stage: 'published',
        summary: '',
        decisions: ['Khách hàng cam kết chuyển khoản 50 triệu trước 30/12/2026'],
        tainted: false,
        updatedAt: '2026-12-24T03:00:00.000Z',
      },
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    state.dealGetHandler = async () => ({
      id: DEAL_ID,
      partyId: PARTY_ID,
      partyName: 'Công ty Minh Anh',
      title: 'Gói ERP Q1',
    });

    const container = mountNode(
      <MeetingEcosystemHub
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp chốt"
        isRecorder
        orgRole="member"
        results={results}
      />,
      'vi',
    );
    await flushAsync();

    // Zero extra RPCs on mount and href MUST NOT leak unrelated OTHER_PARTY_ID
    expect(state.queryFnsCalled).toEqual([]);
    const link = container.querySelector('[data-testid="ecosystem-finance-invoice-link"]')!;
    expect(link.getAttribute('href')).not.toContain(OTHER_PARTY_ID);
    expect(container.querySelector('[data-testid="ecosystem-finance-vat-note"]')).not.toBeNull();

    // Primary click resolves deal buyer and navigates with the deal's real partyId/buyerName
    act(() => clickNode(link));
    await flushAsync();
    expect(state.navigations).toHaveLength(1);
    expect(state.navigations[0]?.search).toMatchObject({
      partyId: PARTY_ID,
      buyerName: 'Công ty Minh Anh',
      unitPrice: '50000000',
    });

    // Rejection fallback: clear cache, fail crm.deals.get, and confirm navigation still succeeds without OTHER_PARTY_ID
    state.client.clear();
    seedMeetingLinks([
      makeLink({ id: 'l1', kind: 'deal', targetId: DEAL_ID, label: 'Gói ERP Q1' }),
      makeLink({ id: 'l2', kind: 'party', targetId: OTHER_PARTY_ID, label: 'Đối tác khác' }),
    ]);
    state.navigations = [];
    state.dealGetHandler = async () => {
      throw new Error('network down');
    };
    const fallbackContainer = mountNode(
      <MeetingEcosystemHub
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Họp chốt"
        isRecorder
        orgRole="member"
        results={results}
      />,
      'vi',
    );
    await flushAsync();
    act(() => clickNode(fallbackContainer.querySelector('[data-testid="ecosystem-finance-invoice-link"]')!));
    await flushAsync();
    expect(state.navigations).toHaveLength(1);
    expect((state.navigations[0]?.search as Record<string, unknown> | undefined)?.partyId).toBeUndefined();
    expect((state.navigations[0]?.search as Record<string, unknown> | undefined)?.unitPrice).toBe('50000000');

    // Global-pack org with USD baseCurrency MUST omit unitPrice and show org currency guard
    state.client.clear();
    seedMeetingLinks([makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Global Client' })]);
    const orgOpts = orpc.org.get.queryOptions();
    state.client.setQueryData(orgOpts.queryKey, {
      slug: 'acme',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'member',
    });
    const globalContainer = mountNode(
      <MeetingEcosystemHub
        slug="acme"
        meetingId={MEETING_ID}
        meetingTitle="Global call"
        isRecorder
        orgRole="member"
        results={results}
      />,
      'en',
    );
    await flushAsync();
    const globalLink = globalContainer.querySelector('[data-testid="ecosystem-finance-invoice-link"]')!;
    expect(globalLink.getAttribute('href')).not.toContain('unitPrice=');
    expect(globalContainer.querySelector('[data-testid="ecosystem-finance-org-currency-warning"]')?.textContent).toContain('USD');
    expect(globalContainer.querySelector('[data-testid="ecosystem-finance-vat-note"]')).toBeNull();
  });
});
