// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 2 (#10309): Unit, SSR & interactive DOM tests for:
//   - Cross-app module degradation (0 projects.* queries & 0 controls when Projects is OFF;
//     0 crm.* queries & hidden "Từ báo giá CRM" button when CRM is OFF)
//   - CRM signed/accepted quote CTAs ("Tạo dự án triển khai" vs "Mở dự án triển khai"), QuoteSignedBanner
//     handoff with 0 extra queries, and >50 quote chunking by PROJECT_CRM_SOURCE_LOOKUP_MAX
//   - DealSheet won-deal kickoff gating: linked project link, accepted-quote dialog, legacy DealProjectKickoffModal fallback
//   - Lazy QuoteProjectKickoffDialog (0 queries while closed, prefilled name & VND budget pill,
//     builtin:client-onboarding default, milestone checklist, SOP playbook select, Client Portal disabled on private,
//     submit -> navigate to /$slug/projects/$id, 409 PROJECT_CRM_QUOTE_ALREADY_LINKED recovery link)
//   - Lazy ProjectCrmKickoffPickerDialog & ProjectsPage "Từ báo giá CRM" header button (0 crm.* queries while closed,
//     client-side search, linked badge + link, 1-click select -> kickoff form) + VI/EN parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_CRM_SOURCE_LOOKUP_MAX,
  type Deal,
  type ProjectByCrmSourceItem,
  type ProjectTemplateListResult,
  type ProjectTemplateSummary,
  type Quote,
  type QuoteSummary,
  type SignEnvelopeBySourceItem,
  type SopPlaybookListResult,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_ID = '01900000-0000-7000-8000-000000000101';
const PARTY_ID = '01900000-0000-7000-8000-000000000102';
const QUOTE_1_ID = '01900000-0000-7000-8000-000000000201';
const QUOTE_2_ID = '01900000-0000-7000-8000-000000000202';
const PROJECT_1_ID = '01900000-0000-7000-8000-000000000301';
const PROJECT_NEW_ID = '01900000-0000-7000-8000-000000000302';
const PLAYBOOK_1_ID = '01900000-0000-7000-8000-000000000401';
const ENVELOPE_1_ID = '01900000-0000-7000-8000-000000000501';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'acme' as string | null,
  modules: ['crm', 'projects', 'sign'] as string[],
  orgApps: [
    { id: 'crm', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'sign', deployment: true, entitled: true, enabled: true, effective: true },
  ] as Array<{ id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean }>,
  executedQueries: [] as Array<{ path: string; input: unknown }>,
  clientForOrgCalls: [] as Array<{ org: string; path: string; input: unknown }>,
  createFromCrmQuoteCalls: [] as unknown[],
  createFromCrmQuoteError: null as unknown,
  createFromCrmQuotePending: null as {
    promise: Promise<unknown>;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  } | null,
  byCrmSourceResult: [] as ProjectByCrmSourceItem[],
  quoteDetail: null as Quote | null,
  acceptedQuotesList: [] as QuoteSummary[],
  navigateCalls: [] as unknown[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: state.modules }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/components/deal-form.tsx', () => ({
  DealForm: () => createElement('div', { 'data-testid': 'stub-deal-form' }),
  DealPartyDuplicate: () => null,
  refreshDeals: () => Promise.resolve(),
}));
vi.mock('../src/components/booking-deal.tsx', () => ({
  DealBookings: () => null,
}));
vi.mock('../src/components/deal-activity-timeline.tsx', () => ({
  DealActivityTimeline: () => null,
}));
vi.mock('../src/components/dy-action-bundle-card.tsx', () => ({
  DyActionBundleSection: () => null,
}));
vi.mock('../src/components/pre-meeting-brief-card.tsx', () => ({
  PreMeetingBriefSection: () => null,
}));
vi.mock('../src/components/company-dossier-panel.tsx', () => ({
  CompanyDossierPanel: () => null,
}));
vi.mock('../src/components/order-settlement-chip.tsx', () => ({
  DealSettlementSummary: () => null,
  OrderSettlementChip: () => null,
  useOrderSettlements: () => ({
    items: [],
    itemsByOrderId: new Map(),
    isPartialView: false,
    isSilentError: false,
    capped: false,
    isPending: false,
    isError: false,
  }),
}));
vi.mock('../src/components/linked-meetings.tsx', () => ({
  LinkedMeetings: () => null,
  meetingsInstalled: () => false,
}));
vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({
  RoadmapSignalModal: () => null,
}));
vi.mock('../src/components/deal-project-kickoff-modal.tsx', () => ({
  DealProjectKickoffModal: () => null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  useNavigate: () => (opts: unknown) => {
    state.navigateCalls.push(opts);
    return Promise.resolve();
  },
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
  } & Record<string, unknown>) => {
    const href = (to ?? '').replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return createElement('a', { href, ...rest }, children);
  },
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Dialog: (p: { open?: boolean; children?: ReactNode }) =>
      p.open === false ? null : createElement('div', null, p.children),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
    DialogClose: pass('span'),
    DialogTrigger: pass('button'),
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Sheet: (p: { open?: boolean; children?: ReactNode }) =>
      p.open === false ? null : createElement('div', null, p.children),
    SheetBody: pass('div'),
    SheetClose: pass('button'),
    SheetContent: pass('div'),
    SheetDescription: pass('p'),
    SheetFooter: pass('div'),
    SheetHeader: pass('div'),
    SheetTitle: pass('h2'),
  };
});

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  } & Record<string, unknown>) =>
    createElement('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      disabled: Boolean(disabled),
      onChange: (e: { target: { checked: boolean } }) => onCheckedChange?.(e.target.checked),
      ...rest,
    }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[], pinnedOrg?: string): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.executedQueries.push({ path: joined, input: args?.input });
              if (joined === 'org.apps') {
                return { apps: state.orgApps, version: 1, canChange: true };
              }
              if (joined === 'projects.byCrmSource') {
                return { projects: state.byCrmSourceResult };
              }
              if (joined === 'projects.listTemplates') {
                const res: ProjectTemplateListResult = {
                  templates: [
                    {
                      id: 'client-onboarding',
                      source: 'builtin',
                      builtinKey: 'client-onboarding',
                      name: 'Triển khai khách hàng mới',
                      description: 'Mẫu chuẩn kickoff',
                      status: 'active',
                      tasks: [],
                      taskCount: 5,
                      canManage: false,
                      createdAt: null,
                      updatedAt: null,
                    } satisfies ProjectTemplateSummary,
                  ],
                  canWrite: true,
                };
                return res;
              }
              if (joined === 'projects.sopPlaybooks.list') {
                const res: SopPlaybookListResult = {
                  playbooks: [
                    {
                      id: PLAYBOOK_1_ID,
                      sourceNoteId: null,
                      sourceNoteRevision: null,
                      projectId: null,
                      name: 'SOP Bàn giao chuẩn',
                      cadence: 'onboarding',
                      scheduleConfig: {},
                      steps: [
                        {
                          title: 'Họp kickoff',
                          description: null,
                          relativeWorkingDays: 1,
                          checklistItems: [],
                          defaultAssigneePositionId: null,
                        },
                      ],
                      active: true,
                      nextRunOn: null,
                      lastRunAt: null,
                      createdBy: null,
                      createdAt: '2026-12-01T00:00:00.000Z',
                      updatedAt: '2026-12-01T00:00:00.000Z',
                      canManage: true,
                      latestRun: null,
                    },
                  ],
                };
                return res;
              }
              if (joined === 'crm.quotes.get') {
                return state.quoteDetail;
              }
              if (joined === 'crm.quotes.list') {
                return { items: state.acceptedQuotesList, next: null };
              }
              if (joined === 'projects.list') {
                return { projects: [], canWrite: true, goalsEnabled: false };
              }
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: async (input: unknown) => {
              const joined = path.join('.');
              if (joined === 'projects.createFromCrmQuote') {
                state.createFromCrmQuoteCalls.push(input);
                if (state.createFromCrmQuotePending) {
                  const pending = state.createFromCrmQuotePending;
                  state.createFromCrmQuotePending = null;
                  return pending.promise;
                }
                if (state.createFromCrmQuoteError) {
                  const err = state.createFromCrmQuoteError;
                  state.createFromCrmQuoteError = null;
                  throw err;
                }
                const payload = input as { quoteId: string; name?: string };
                return {
                  projectId: PROJECT_NEW_ID,
                  name: payload.name ?? 'Dự án mới',
                  crmQuoteId: payload.quoteId,
                  crmDealId: DEAL_ID,
                  crmSalesOrderId: null,
                  clientPartyId: PARTY_ID,
                  budgetAmount: '30000000.0000',
                  budgetCurrency: 'VND',
                  taskIds: [],
                  createdMilestonesCount: 2,
                  createdBudgetLinesCount: 0,
                  playbookRunId: null,
                  playbookTasksCreatedCount: 0,
                  portalLinkId: null,
                  portalToken: null,
                  portalPath: null,
                };
              }
              return {};
            },
          });
        }
        if (prop === 'key') return () => path;
        return makeProxy([...path, prop], pinnedOrg);
      },
      apply: async (_t, _thisArg, args: unknown[]) => {
        const joined = path.join('.');
        if (pinnedOrg) {
          state.clientForOrgCalls.push({ org: pinnedOrg, path: joined, input: args[0] });
        }
        state.executedQueries.push({ path: joined, input: args[0] });
        if (joined === 'projects.byCrmSource') {
          return { projects: state.byCrmSourceResult };
        }
        return {};
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    clientForOrg: (org: string) => makeProxy([], org),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) =>
      typeof (e as { message?: unknown } | null)?.message === 'string'
        ? (e as { message: string }).message
        : String(e),
    apiFetch: vi.fn(),
    getCurrentOrg: () => state.currentOrg,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  QuoteProjectKickoffDialog,
  defaultQuoteKickoffProjectName,
  extractAlreadyLinkedProjectId,
  isQuoteAlreadyLinkedError,
  resolveInitialSelectedQuoteLineNos,
} = await import('../src/components/projects/quote-project-kickoff-dialog.tsx');
const {
  ProjectCrmKickoffPickerDialog,
  filterAcceptedCrmQuotes,
} = await import('../src/components/projects/project-crm-kickoff-picker-dialog.tsx');
const { DealQuotes } = await import('../src/components/deal-quotes.tsx');
const { DealSheet } = await import('../src/components/deal-sheet.tsx');
const { ProjectsPage } = await import('../src/routes/projects.tsx');

const sampleDeal: Deal = {
  id: DEAL_ID,
  partyId: PARTY_ID,
  partyName: 'Công ty TNHH Bình Minh',
  title: 'Triển khai hệ thống quản trị dự án',
  amount: '33000000',
  currency: 'VND',
  stageId: '01900000-0000-7000-8000-000000000099',
  stageKind: 'won',
  expectedClose: '2026-12-31',
  ownerUserId: null,
  lostReason: null,
  closedAt: '2026-12-15T08:00:00.000Z',
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-15T08:00:00.000Z',
  actorOrigin: 'ui',
  tainted: false,
};

function makeQuoteSummary(id: string, over: Partial<QuoteSummary> = {}): QuoteSummary {
  return {
    id,
    dealId: DEAL_ID,
    dealTitle: sampleDeal.title,
    partyId: PARTY_ID,
    partyName: sampleDeal.partyName,
    number: 'BG-2026-0010',
    revision: 1,
    revisesId: null,
    status: 'accepted',
    expired: false,
    validUntil: '2026-12-31',
    subtotal: '30000000',
    vatAmount: '3000000',
    total: '33000000',
    lineCount: 2,
    sentAt: '2026-12-10T08:00:00.000Z',
    sentVia: 'link',
    firstViewedAt: null,
    version: 2,
    createdBy: '01900000-0000-7000-8000-000000000001',
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    ...over,
  };
}

function makeQuoteDetail(id: string): Quote {
  return {
    ...makeQuoteSummary(id),
    notes: null,
    terms: null,
    buyer: { name: sampleDeal.partyName, taxCode: '0312345678', address: null, email: null },
    links: [],
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Giai đoạn 1: Khảo sát nghiệp vụ',
        unit: 'gói',
        quantity: '1',
        unitPrice: '12000000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '12000000',
        vatAmount: '1200000',
        stockItemId: null,
        selected: true,
      },
      {
        lineNo: 2,
        kind: 'item',
        description: 'Giai đoạn 2: Đào tạo và nghiệm thu',
        unit: 'gói',
        quantity: '1',
        unitPrice: '18000000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '18000000',
        vatAmount: '1800000',
        stockItemId: null,
        selected: true,
      },
    ],
  };
}

const wrapIntl = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const wrapI18n = (locale: 'vi' | 'en', node: ReactNode) => {
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={state.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>
  );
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

const domHarness = createScopedDomHarness();

beforeEach(() => {
  setActiveLocale('vi');
  state.queryClient.clear();
  state.currentOrg = 'acme';
  state.modules = ['crm', 'projects', 'sign'];
  state.orgApps = [
    { id: 'crm', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'sign', deployment: true, entitled: true, enabled: true, effective: true },
  ];
  state.executedQueries.length = 0;
  state.clientForOrgCalls.length = 0;
  state.createFromCrmQuoteCalls.length = 0;
  state.createFromCrmQuoteError = null;
  state.createFromCrmQuotePending = null;
  state.byCrmSourceResult = [];
  state.quoteDetail = makeQuoteDetail(QUOTE_1_ID);
  state.acceptedQuotesList = [
    makeQuoteSummary(QUOTE_1_ID, { number: 'BG-2026-0010', dealTitle: 'Gói Website Doanh nghiệp' }),
    makeQuoteSummary(QUOTE_2_ID, { number: 'BG-2026-0011', dealTitle: 'Gói Chuyển đổi số', partyName: 'Công ty Sao Việt' }),
  ];
  state.navigateCalls.length = 0;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setActiveLocale('vi');
});

describe('Wave 32A Slice 2 pure helpers (#10309)', () => {
  it('computes safe default project name, initial selected lines, 409 error detection, and diacritic-insensitive quote search', () => {
    expect(
      defaultQuoteKickoffProjectName({
        dealTitle: '  Triển khai ERP  ',
        partyName: 'Công ty A',
        number: 'BG-1',
        revision: 1,
      }),
    ).toBe('Triển khai ERP');

    const quote = makeQuoteDetail(QUOTE_1_ID);
    expect(resolveInitialSelectedQuoteLineNos(quote.lines, [2])).toEqual([2]);
    expect(resolveInitialSelectedQuoteLineNos(quote.lines, null)).toEqual([1, 2]);

    const err409 = {
      code: 'PROJECT_CRM_QUOTE_ALREADY_LINKED',
      status: 409,
      data: { existingProjectId: PROJECT_1_ID },
    };
    expect(isQuoteAlreadyLinkedError(err409)).toBe(true);
    expect(extractAlreadyLinkedProjectId(err409)).toBe(PROJECT_1_ID);
    expect(isQuoteAlreadyLinkedError({ code: 'OTHER' })).toBe(false);

    const filtered = filterAcceptedCrmQuotes(state.acceptedQuotesList, 'chuyen doi so');
    expect(filtered.map((q) => q.id)).toEqual([QUOTE_2_ID]);
  });
});

describe('Wave 32A Slice 2 cross-app degradation & CRM quote/deal CTAs (#10309)', () => {
  it('fires 0 projects.* queries and renders 0 Projects controls in DealQuotes when Projects is OFF (deployment or org)', () => {
    state.modules = ['crm'];
    state.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [makeQuoteSummary(QUOTE_1_ID)]);

    const deployOffHtml = renderToStaticMarkup(
      wrapI18n('vi', <DealQuotes deal={sampleDeal} canEdit />),
    );
    expect(state.executedQueries.filter((q) => q.path.startsWith('projects.'))).toEqual([]);
    expect(deployOffHtml).not.toContain('quote-row-create-project');
    expect(deployOffHtml).not.toContain('quote-row-open-project');
    expect(deployOffHtml).not.toContain('Tạo dự án triển khai');

    state.modules = ['crm', 'projects'];
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], {
      apps: [{ id: 'projects', deployment: true, entitled: true, enabled: false, effective: false }],
      version: 1,
      canChange: true,
    });
    state.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [makeQuoteSummary(QUOTE_1_ID)]);

    const orgOffHtml = renderToStaticMarkup(
      wrapI18n('vi', <DealQuotes deal={sampleDeal} canEdit />),
    );
    expect(state.executedQueries.filter((q) => q.path.startsWith('projects.'))).toEqual([]);
    expect(orgOffHtml).not.toContain('quote-row-create-project');
    expect(orgOffHtml).not.toContain('Tạo dự án triển khai');
  });

  it('shows "Tạo dự án triển khai" for unlinked accepted quotes, "Mở dự án triển khai" for linked quotes, and QuoteSignedBanner CTA with 0 extra queries', () => {
    const q1 = makeQuoteSummary(QUOTE_1_ID, { number: 'BG-2026-0010', status: 'accepted' });
    const q2 = makeQuoteSummary(QUOTE_2_ID, { number: 'BG-2026-0011', status: 'accepted' });
    const signedEnvelope: SignEnvelopeBySourceItem = {
      envelopeId: ENVELOPE_1_ID,
      sourceId: QUOTE_2_ID,
      title: 'Báo giá BG-2026-0011 - Công ty TNHH Bình Minh',
      status: 'completed',
      signerCount: 1,
      signedCount: 1,
      certificateCode: 'CERT-2026-01',
      sealStatus: 'sealed',
      createdAt: '2026-12-11T08:00:00.000Z',
      updatedAt: '2026-12-12T08:00:00.000Z',
      completedAt: '2026-12-12T08:00:00.000Z',
    };

    state.queryClient.setQueryData(['org', 'apps'], { apps: state.orgApps, version: 1, canChange: true });
    state.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [q1, q2]);
    state.queryClient.setQueryData(
      ['sign', 'envelope', 'by_source', { sourceKind: 'crm_quote', sourceIds: [QUOTE_1_ID, QUOTE_2_ID] }],
      { items: [signedEnvelope] },
    );
    state.queryClient.setQueryData(
      ['projects', 'byCrmSource', { quoteIds: [QUOTE_1_ID, QUOTE_2_ID] }],
      {
        projects: [
          {
            id: PROJECT_1_ID,
            name: 'Dự án đã liên kết',
            status: 'active',
            crmQuoteId: QUOTE_2_ID,
            crmDealId: DEAL_ID,
            crmSalesOrderId: null,
            createdAt: '2026-12-15T08:00:00.000Z',
          },
        ],
      },
    );

    const html = renderToStaticMarkup(wrapI18n('vi', <DealQuotes deal={sampleDeal} canEdit />));
    expect(html).toContain('data-testid="quote-row-create-project"');
    expect(html).toContain('Tạo dự án triển khai');
    expect(html).toContain('data-testid="quote-signed-open-project"');
    expect(html).toContain(`/acme/projects/${PROJECT_1_ID}`);
    expect(html).toContain('Mở dự án triển khai');

    // Verify >50 accepted quotes chunk lookup queries cleanly by PROJECT_CRM_SOURCE_LOOKUP_MAX (50).
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], { apps: state.orgApps, version: 1, canChange: true });
    const manyQuotes = Array.from({ length: PROJECT_CRM_SOURCE_LOOKUP_MAX + 3 }, (_, idx) =>
      makeQuoteSummary(`01900000-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`, { status: 'accepted' }),
    );
    state.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], manyQuotes);
    renderToStaticMarkup(wrapI18n('vi', <DealQuotes deal={sampleDeal} canEdit />));
    const cachedByCrmSource = state.queryClient
      .getQueryCache()
      .findAll({ queryKey: ['projects', 'byCrmSource'] });
    expect(cachedByCrmSource).toHaveLength(2);
    const firstChunk = (cachedByCrmSource[0]?.queryKey[2] as { quoteIds: string[] } | undefined)?.quoteIds ?? [];
    const secondChunk = (cachedByCrmSource[1]?.queryKey[2] as { quoteIds: string[] } | undefined)?.quoteIds ?? [];
    expect(firstChunk).toHaveLength(PROJECT_CRM_SOURCE_LOOKUP_MAX);
    expect(secondChunk).toHaveLength(3);
  });

  it('gates DealSheet won-deal kickoff on Projects enablement and shows open link, quote CTA, or legacy DealProjectKickoffModal fallback', () => {
    // 1. Projects OFF -> hidden
    state.modules = ['crm'];
    const offHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <DealSheet target={{ kind: 'deal', deal: sampleDeal }} members={[]} canEdit onClose={() => undefined} />,
      ),
    );
    expect(offHtml).not.toContain('deal-sheet-kickoff-project');
    expect(offHtml).not.toContain('deal-sheet-open-project');

    // 2. Projects ON + linked project -> direct link
    state.modules = ['crm', 'projects'];
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], { apps: state.orgApps, version: 1, canChange: true });
    state.queryClient.setQueryData(['projects', 'byCrmSource', { dealIds: [DEAL_ID] }], {
      projects: [
        {
          id: PROJECT_1_ID,
          name: 'Dự án Bình Minh',
          status: 'active',
          crmQuoteId: QUOTE_1_ID,
          crmDealId: DEAL_ID,
          crmSalesOrderId: null,
          createdAt: '2026-12-15T08:00:00.000Z',
        },
      ],
    });
    const linkedHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <DealSheet target={{ kind: 'deal', deal: sampleDeal }} members={[]} canEdit onClose={() => undefined} />,
      ),
    );
    expect(linkedHtml).toContain('data-testid="deal-sheet-open-project"');
    expect(linkedHtml).toContain(`/acme/projects/${PROJECT_1_ID}`);

    // 3. Projects ON + unlinked won deal WITH accepted quote -> new quote kickoff CTA
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], { apps: state.orgApps, version: 1, canChange: true });
    state.queryClient.setQueryData(['projects', 'byCrmSource', { dealIds: [DEAL_ID] }], { projects: [] });
    state.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [makeQuoteSummary(QUOTE_1_ID)]);
    const withQuoteHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <DealSheet target={{ kind: 'deal', deal: sampleDeal }} members={[]} canEdit onClose={() => undefined} />,
      ),
    );
    expect(withQuoteHtml).toContain('data-testid="deal-sheet-kickoff-project"');
    expect(withQuoteHtml).toContain('Tạo dự án triển khai');

    // 4. Projects ON + unlinked won deal WITHOUT accepted quote -> legacy DealProjectKickoffModal button
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], { apps: state.orgApps, version: 1, canChange: true });
    state.queryClient.setQueryData(['projects', 'byCrmSource', { dealIds: [DEAL_ID] }], { projects: [] });
    state.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], []);
    const legacyFallbackHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <DealSheet target={{ kind: 'deal', deal: sampleDeal }} members={[]} canEdit onClose={() => undefined} />,
      ),
    );
    expect(legacyFallbackHtml).toContain('data-testid="deal-sheet-kickoff-project"');
    expect(legacyFallbackHtml).toContain('Khởi tạo Dự án');
  });
});

describe('Wave 32A Slice 2 QuoteProjectKickoffDialog & ProjectCrmKickoffPickerDialog (#10309)', () => {
  it('fires 0 queries when QuoteProjectKickoffDialog is closed, and renders prefilled VI/EN controls when open', () => {
    const quote = makeQuoteDetail(QUOTE_1_ID);
    const closedHtml = renderToStaticMarkup(
      wrapIntl(
        'vi',
        <QuoteProjectKickoffDialog open={false} onOpenChange={() => undefined} quote={quote} slug="acme" />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(state.executedQueries).toEqual([]);

    state.queryClient.setQueryData(['projects', 'listTemplates', { language: 'vi' }], {
      templates: [
        {
          id: 'client-onboarding',
          source: 'builtin',
          builtinKey: 'client-onboarding',
          name: 'Triển khai khách hàng mới',
          description: null,
          status: 'active',
          tasks: [],
          taskCount: 5,
          canManage: false,
          createdAt: null,
          updatedAt: null,
        },
      ],
      canWrite: true,
    });
    state.queryClient.setQueryData(['projects', 'sopPlaybooks', 'list', { includeArchived: false }], {
      playbooks: [
        {
          id: PLAYBOOK_1_ID,
          sourceNoteId: null,
          sourceNoteRevision: null,
          projectId: null,
          name: 'SOP Bàn giao chuẩn',
          cadence: 'onboarding',
          scheduleConfig: {},
          steps: [
            {
              title: 'Họp kickoff',
              description: null,
              relativeWorkingDays: 1,
              checklistItems: [],
              defaultAssigneePositionId: null,
            },
          ],
          active: true,
          nextRunOn: null,
          lastRunAt: null,
          createdBy: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          canManage: true,
          latestRun: null,
        },
      ],
    });

    const openViHtml = renderToStaticMarkup(
      wrapIntl(
        'vi',
        <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={quote} slug="acme" />,
      ),
    );
    expect(openViHtml).toContain('Khởi tạo dự án triển khai');
    expect(openViHtml).toContain('Triển khai hệ thống quản trị dự án');
    expect(openViHtml).toContain('data-testid="quote-kickoff-budget-pill"');
    expect(openViHtml).toContain('tabular-nums');
    expect(openViHtml).toContain('Tạo cột mốc nghiệm thu từ hạng mục báo giá');
    expect(openViHtml).toContain('Giai đoạn 1: Khảo sát nghiệp vụ');
    expect(openViHtml).toContain('SOP Bàn giao chuẩn');
    expect(openViHtml).toContain('Bật Cổng khách hàng (Client Portal)');

    const openEnHtml = renderToStaticMarkup(
      wrapIntl(
        'en',
        <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={quote} slug="acme" />,
      ),
    );
    expect(openEnHtml).toContain('Create delivery project');
    expect(openEnHtml).toContain('Create acceptance milestones from quote lines');
    expect(openEnHtml).toContain('Enable Client Portal');
  });

  it('submits QuoteProjectKickoffDialog cleanly, disables portal on private visibility, and recovers from 409 PROJECT_CRM_QUOTE_ALREADY_LINKED', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const quote = makeQuoteDetail(QUOTE_1_ID);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={quote} slug="acme" />,
        ),
      );
      await flushAsync();
    });

    // Switching visibility to 'private' disables the Client Portal toggle and displays the private hint.
    const visSelect = container.querySelector('[data-testid="quote-kickoff-visibility-select"]');
    const portalToggle = container.querySelector('[data-testid="quote-kickoff-portal-toggle"]');
    expect(visSelect).not.toBeNull();
    expect(portalToggle).not.toBeNull();
    expect(portalToggle?.disabled).toBe(false);

    await act(async () => {
      for (const opt of visSelect!.options) opt.selected = opt.value === 'private';
      visSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-kickoff-portal-toggle"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="quote-kickoff-portal-hint"]')?.textContent).toContain('riêng tư');

    // Switch back to 'org' before submitting.
    await act(async () => {
      for (const opt of visSelect!.options) opt.selected = opt.value === 'org';
      visSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-kickoff-portal-toggle"]')?.disabled).toBe(false);

    // Trigger 409 conflict on submit -> recovery banner with link to existing project.
    state.createFromCrmQuoteError = {
      code: 'PROJECT_CRM_QUOTE_ALREADY_LINKED',
      status: 409,
      message: 'Báo giá này đã được tạo dự án trước đó',
      data: { existingProjectId: PROJECT_1_ID },
    };
    const form = container.querySelector('[data-testid="quote-kickoff-form"]');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="quote-kickoff-already-linked"]') !== null,
      '409 already-linked recovery panel rendered',
    );
    const openExisting = container.querySelector('[data-testid="quote-kickoff-open-existing-project"]');
    expect(openExisting?.getAttribute('href')).toBe(`/acme/projects/${PROJECT_1_ID}`);

    // Remount fresh dialog and verify happy-path submit -> navigates to /$slug/projects/$id.
    await act(async () => {
      root.unmount();
    });
    const root2 = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root2);
    await act(async () => {
      root2.render(
        wrapIntl(
          'vi',
          <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={quote} slug="acme" />,
        ),
      );
      await flushAsync();
    });

    const form2 = container.querySelector('[data-testid="quote-kickoff-form"]');
    expect(form2).not.toBeNull();
    await act(async () => {
      form2!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await waitUntil(() => state.navigateCalls.length > 0, 'navigated to created project');
    expect(state.createFromCrmQuoteCalls).toHaveLength(2);
    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/projects/$id',
      params: { slug: 'acme', id: PROJECT_NEW_ID },
    });
  });

  it('skips post-await navigate/callbacks on org or cache-epoch switch during submit and pins 409 fallback lookup to slug org', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const quote = makeQuoteDetail(QUOTE_1_ID);

    let resolvePending!: (v: unknown) => void;
    let rejectPending!: (e: unknown) => void;
    const pendingPromise = new Promise<unknown>((res, rej) => {
      resolvePending = res;
      rejectPending = rej;
    });
    state.createFromCrmQuotePending = {
      promise: pendingPromise,
      resolve: resolvePending,
      reject: rejectPending,
    };

    const onCreated = vi.fn();
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <QuoteProjectKickoffDialog
            open
            onOpenChange={() => undefined}
            quote={quote}
            slug="acme"
            onCreated={onCreated}
          />,
        ),
      );
      await flushAsync();
    });

    const form = container.querySelector('[data-testid="quote-kickoff-form"]');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
    });

    // Cancel button is disabled while the mutation is in flight.
    await waitUntil(
      () => container.querySelector('[data-testid="quote-kickoff-cancel-btn"]')?.disabled === true,
      'cancel button disabled while pending',
    );

    // Switch org & clear cache (bumping cache epoch) before the in-flight mutation resolves.
    state.currentOrg = 'other-org';
    state.queryClient.clear();

    await act(async () => {
      resolvePending({
        projectId: PROJECT_NEW_ID,
        name: quote.dealTitle,
        crmQuoteId: quote.id,
        crmDealId: DEAL_ID,
        crmSalesOrderId: null,
        clientPartyId: PARTY_ID,
        budgetAmount: '30000000.0000',
        budgetCurrency: 'VND',
        taskIds: [],
        createdMilestonesCount: 2,
        createdBudgetLinesCount: 0,
        playbookRunId: null,
        playbookTasksCreatedCount: 0,
        portalLinkId: null,
        portalToken: null,
        portalPath: null,
      });
      await flushAsync();
    });

    expect(state.navigateCalls).toEqual([]);
    expect(onCreated).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();
    invalidateSpy.mockRestore();

    // Now test 409 without existingProjectId -> pins fallback byCrmSource lookup to clientForOrg('acme').
    state.currentOrg = 'acme';
    state.byCrmSourceResult = [
      {
        id: PROJECT_1_ID,
        name: 'Dự án đã tồn tại',
        status: 'active',
        crmQuoteId: QUOTE_1_ID,
        crmDealId: DEAL_ID,
        crmSalesOrderId: null,
        createdAt: '2026-12-15T08:00:00.000Z',
      },
    ];
    state.createFromCrmQuoteError = {
      code: 'PROJECT_CRM_QUOTE_ALREADY_LINKED',
      status: 409,
      message: 'Báo giá này đã được tạo dự án trước đó',
    };

    await act(async () => {
      root.unmount();
    });
    const root2 = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root2);
    await act(async () => {
      root2.render(
        wrapIntl(
          'vi',
          <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={quote} slug="acme" />,
        ),
      );
      await flushAsync();
    });

    const form2 = container.querySelector('[data-testid="quote-kickoff-form"]');
    expect(form2).not.toBeNull();
    await act(async () => {
      form2!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="quote-kickoff-open-existing-project"]') !== null,
      '409 fallback resolved via clientForOrg',
    );
    expect(state.clientForOrgCalls).toContainEqual({
      org: 'acme',
      path: 'projects.byCrmSource',
      input: { quoteIds: [QUOTE_1_ID] },
    });
    expect(
      container.querySelector('[data-testid="quote-kickoff-open-existing-project"]')?.getAttribute('href'),
    ).toBe(`/acme/projects/${PROJECT_1_ID}`);
  });

  it('hides "Từ báo giá CRM" and fires 0 crm.* queries in ProjectsPage when CRM is OFF; shows picker and marks linked quotes when CRM is ON', () => {
    // 1. CRM OFF in ProjectsPage
    state.modules = ['projects'];
    state.queryClient.setQueryData(['projects', 'list', { status: ['active', 'on_hold', 'done'] }], {
      projects: [],
      canWrite: true,
      goalsEnabled: false,
    });
    const crmOffHtml = renderToStaticMarkup(wrapI18n('vi', <ProjectsPage />));
    expect(state.executedQueries.filter((q) => q.path.startsWith('crm.'))).toEqual([]);
    expect(crmOffHtml).not.toContain('create-from-crm-quote-button');
    expect(crmOffHtml).not.toContain('Từ báo giá CRM');

    // 2. CRM ON in ProjectsPage -> button visible, 0 crm.quotes.* queries while picker is closed
    state.modules = ['projects', 'crm'];
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], { apps: state.orgApps, version: 1, canChange: true });
    state.queryClient.setQueryData(['projects', 'list', { status: ['active', 'on_hold', 'done'] }], {
      projects: [],
      canWrite: true,
      goalsEnabled: false,
    });
    const crmOnHtml = renderToStaticMarkup(wrapI18n('vi', <ProjectsPage />));
    expect(crmOnHtml).toContain('data-testid="create-from-crm-quote-button"');
    expect(crmOnHtml).toContain('Từ báo giá CRM');
    expect(state.executedQueries.filter((q) => q.path.startsWith('crm.'))).toEqual([]);

    // 3. Closed picker fires 0 crm.* queries
    const closedPickerHtml = renderToStaticMarkup(
      wrapIntl('vi', <ProjectCrmKickoffPickerDialog open={false} onOpenChange={() => undefined} slug="acme" />),
    );
    expect(closedPickerHtml).toBe('');
    expect(state.executedQueries.filter((q) => q.path.startsWith('crm.'))).toEqual([]);

    // 4. Open picker shows linked badge + "Mở dự án" link and 1-click "Chọn để khởi tạo" for unlinked quote
    state.queryClient.setQueryData(['crm', 'quotes', 'list', { status: 'accepted', limit: 50 }], {
      items: state.acceptedQuotesList,
      next: null,
    });
    state.queryClient.setQueryData(['projects', 'byCrmSource', { quoteIds: [QUOTE_1_ID, QUOTE_2_ID] }], {
      projects: [
        {
          id: PROJECT_1_ID,
          name: 'Dự án Website',
          status: 'active',
          crmQuoteId: QUOTE_1_ID,
          crmDealId: DEAL_ID,
          crmSalesOrderId: null,
          createdAt: '2026-12-15T08:00:00.000Z',
        },
      ],
    });
    const openPickerHtml = renderToStaticMarkup(
      wrapIntl('vi', <ProjectCrmKickoffPickerDialog open onOpenChange={() => undefined} slug="acme" />),
    );
    expect(openPickerHtml).toContain('Khởi tạo dự án từ báo giá CRM');
    expect(openPickerHtml).toContain('Đã có dự án');
    expect(openPickerHtml).toContain(`/acme/projects/${PROJECT_1_ID}`);
    expect(openPickerHtml).toContain('Mở dự án');
    expect(openPickerHtml).toContain('Chọn để khởi tạo');
  });

  it('displays quote.currency (e.g. USD) instead of hardcoded VND in QuoteProjectKickoffDialog and ProjectCrmKickoffPickerDialog (#11549)', async () => {
    const usdQuote: Quote = {
      ...makeQuoteDetail(QUOTE_1_ID),
      currency: 'USD',
      subtotal: '1000',
      vatAmount: '0',
      total: '1000',
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Phase 1: Discovery',
          unit: 'pkg',
          quantity: '1',
          unitPrice: '400',
          discountPercent: '0',
          vatRate: '0%',
          amount: '400',
          vatAmount: '0',
          stockItemId: null,
          selected: true,
        },
        {
          lineNo: 2,
          kind: 'item',
          description: 'Phase 2: Delivery',
          unit: 'pkg',
          quantity: '1',
          unitPrice: '600',
          discountPercent: '0',
          vatRate: '0%',
          amount: '600',
          vatAmount: '0',
          stockItemId: null,
          selected: true,
        },
      ],
    };

    // 1. QuoteProjectKickoffDialog displays USD for budget pill and line amounts in EN and VI (never ₫).
    const enDialogHtml = renderToStaticMarkup(
      wrapIntl('en', <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={usdQuote} slug="acme" />),
    );
    expect(enDialogHtml).toContain('$1,000.00');
    expect(enDialogHtml).toContain('$400.00');
    expect(enDialogHtml).toContain('$600.00');
    expect(enDialogHtml).not.toContain('₫');

    const viDialogHtml = renderToStaticMarkup(
      wrapIntl('vi', <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={usdQuote} slug="acme" />),
    );
    expect(viDialogHtml).toContain('US$');
    expect(viDialogHtml).not.toContain('₫');

    // 2. ProjectCrmKickoffPickerDialog displays each quote's own currency (USD alongside VND) without hardcoding VND.
    const usdSummary = makeQuoteSummary(QUOTE_1_ID, {
      number: 'BG-2026-0099',
      dealTitle: 'US SaaS Rollout',
      currency: 'USD',
      subtotal: '1000',
      total: '1000',
    });
    const vndSummary = makeQuoteSummary(QUOTE_2_ID, {
      number: 'BG-2026-0100',
      dealTitle: 'Gói nội địa',
      currency: 'VND',
      subtotal: '5000000',
      total: '5500000',
    });
    state.queryClient.setQueryData(['crm', 'quotes', 'list', { status: 'accepted', limit: 50 }], {
      items: [usdSummary, vndSummary],
      next: null,
    });
    state.queryClient.setQueryData(['projects', 'byCrmSource', { quoteIds: [QUOTE_1_ID, QUOTE_2_ID] }], {
      projects: [],
    });

    const pickerHtml = renderToStaticMarkup(
      wrapIntl('en', <ProjectCrmKickoffPickerDialog open onOpenChange={() => undefined} slug="acme" />),
    );
    expect(pickerHtml).toContain('$1,000.00');
    expect(pickerHtml).toContain('₫5,500,000');

    // 3. Summary without currency resolves currency from crm.quotes.get detail query once loaded (never flashes VND).
    state.quoteDetail = usdQuote;
    const summaryWithoutCurrency = makeQuoteSummary(QUOTE_1_ID, {
      subtotal: '1000',
      total: '1000',
    });
    delete (summaryWithoutCurrency as { currency?: string }).currency;

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrapIntl(
          'en',
          <QuoteProjectKickoffDialog open onOpenChange={() => undefined} quote={summaryWithoutCurrency} slug="acme" />,
        ),
      );
      await flushAsync();
    });
    await waitUntil(
      () => (container.querySelector('[data-testid="quote-kickoff-budget-pill"]')?.textContent ?? '').includes('$1,000.00'),
      'USD budget pill hydrated from quote detail',
    );
    expect(container.querySelector('[data-testid="quote-kickoff-lines-checklist"]')?.textContent).toContain('$400.00');
    expect(container.querySelector('[data-testid="quote-kickoff-lines-checklist"]')?.textContent).not.toContain('₫');
  });
});
