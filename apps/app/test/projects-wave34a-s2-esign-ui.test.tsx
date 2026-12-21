// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 34A Slice 2 (#10676):
// - 1-Click eSign Handoff Dialogs (Change Order Addendum & Handover Acceptance) + idempotency + vySlot + client-safe PDF mapping
// - ProjectChangeOrdersPanel & ProjectHandoverPackDrawer Sign/Private/Manager gating (0 sign.* queries), live polling, & explicit Sync CTAs
// - Client Portal eSign verification handoff: approvedVia === 'esign' badge, /-/sign/verify + no-referrer, handover eSign bar, zero /$slug/ links
// - VI/EN i18n parity & zero em/en dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_PORTAL_TOKEN_PATTERN,
  type ProjectChangeOrderEsignStatusResult,
  type ProjectChangeOrderItem,
  type ProjectChangeOrderListResult,
  type ProjectHandoverPack,
  type ProjectHandoverPackEsignStatusResult,
  type ProjectHandoverPackListResult,
  type ProjectPortalLinkListResult,
  type ProjectPortalPublicChangeOrder,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  deployedModules: ['projects', 'notes', 'sign'] as string[],
  orgApps: [
    { id: 'projects', effective: true },
    { id: 'sign', effective: true },
  ] as Array<{ id: string; effective: boolean }>,
  listResult: null as ProjectChangeOrderListResult | null,
  coEsignStatusResult: null as ProjectChangeOrderEsignStatusResult | null,
  coEsignStatusCalls: 0,
  coSyncCalls: [] as Array<Record<string, unknown>>,
  coSyncResponse: null as Record<string, unknown> | null,
  handoverListResult: null as ProjectHandoverPackListResult | null,
  handoverEsignStatusResult: null as ProjectHandoverPackEsignStatusResult | null,
  handoverEsignStatusCalls: 0,
  handoverSyncCalls: [] as Array<Record<string, unknown>>,
  handoverSyncResponse: null as Record<string, unknown> | null,
  signQueryCalls: 0,
  portalLinkListResult: {
    projectId: '0190c4a1-0000-7000-8000-000000000100',
    canWrite: true,
    canManage: true,
    links: [],
  } as ProjectPortalLinkListResult,
  navigateCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcControls.deployedModules }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => rpcControls.deployedModules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcControls.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcControls.currentOrg = slug;
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@tanstack/react-router');
  return {
    ...actual,
    useNavigate: () => (opts: Record<string, unknown>) => {
      rpcControls.navigateCalls.push(opts);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) => {
      let href = typeof to === 'string' ? to : '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, v);
        }
      }
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input, ...rest }: { input?: unknown; [k: string]: unknown } = {}) => ({
            ...rest,
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              const fullPath = path.join('.');
              if (fullPath.startsWith('sign.')) {
                rpcControls.signQueryCalls += 1;
                return { items: [] };
              }
              if (fullPath === 'projects.changeOrders.list' && rpcControls.listResult) {
                return rpcControls.listResult;
              }
              if (fullPath === 'projects.changeOrders.esignStatus') {
                rpcControls.coEsignStatusCalls += 1;
                return (
                  rpcControls.coEsignStatusResult ?? {
                    projectId: PROJECT_ID,
                    signActive: true,
                    items: [],
                  }
                );
              }
              if (fullPath === 'projects.handoverPack.list') {
                return (
                  rpcControls.handoverListResult ?? {
                    projectId: PROJECT_ID,
                    canManage: true,
                    packs: [],
                  }
                );
              }
              if (fullPath === 'projects.handoverPack.esignStatus') {
                rpcControls.handoverEsignStatusCalls += 1;
                return rpcControls.handoverEsignStatusResult;
              }
              if (fullPath === 'projects.portal.linkList') {
                return rpcControls.portalLinkListResult;
              }
              if (fullPath === 'org.apps') {
                return { apps: rpcControls.orgApps };
              }
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            return {
              ...opts,
              mutationFn: async (input: Record<string, unknown>) => {
                if (fullPath === 'projects.changeOrders.syncEsign') {
                  rpcControls.coSyncCalls.push(input);
                  return (
                    rpcControls.coSyncResponse ?? {
                      synced: true,
                      changeOrder: makeChangeOrderItem({
                        status: 'approved',
                        approvedVia: 'esign',
                        esignEnvelopeId: ENV_ID,
                      }),
                      envelopeId: ENV_ID,
                      envelopeStatus: 'completed',
                      sealStatus: 'sealed',
                      certificateCode: 'CERT-CO-001',
                      certificateVerifyPath: '/-/sign/verify#code=CERT-CO-001',
                    }
                  );
                }
                if (fullPath === 'projects.handoverPack.syncEsign') {
                  rpcControls.handoverSyncCalls.push(input);
                  return (
                    rpcControls.handoverSyncResponse ?? {
                      synced: true,
                      pack: makeHandoverPack({
                        status: 'draft',
                        snapshot: {
                          ...makeHandoverPack().snapshot,
                          esign: {
                            envelopeId: ENV_ID,
                            linkedAt: '2026-12-19T06:00:00.000Z',
                            certificateCode: 'CERT-HO-001',
                            signedAt: '2026-12-20T05:00:00.000Z',
                          },
                        },
                      }),
                      canManage: true,
                      envelopeId: ENV_ID,
                      envelopeStatus: 'completed',
                      sealStatus: 'sealed',
                      certificateCode: 'CERT-HO-001',
                      certificateVerifyPath: '/-/sign/verify#code=CERT-HO-001',
                      signedAt: '2026-12-20T05:00:00.000Z',
                    }
                  );
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    queryClient: rpcControls.queryClient,
    getCurrentOrg: () => rpcControls.currentOrg,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const wrapEl =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, closeLabel: _c, variant: _v, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-dialog': 'true' }, children),
    DialogClose: ({
      children,
      onClick,
      ...rest
    }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) =>
      createElement('button', { type: 'button', onClick, ...rest }, children),
    DialogContent: wrapEl('div'),
    DialogDescription: wrapEl('p'),
    DialogFooter: wrapEl('div'),
    DialogHeader: wrapEl('div'),
    DialogTitle: wrapEl('h2'),
    DialogTrigger: wrapEl('div'),
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const wrapEl =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, closeLabel: _c, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, rest, children);
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children),
    SheetBody: wrapEl('div'),
    SheetClose: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement('button', { type: 'button', ...rest }, children),
    SheetContent: wrapEl('div'),
    SheetDescription: wrapEl('p'),
    SheetFooter: wrapEl('div'),
    SheetHeader: wrapEl('div'),
    SheetTitle: wrapEl('h2'),
    SheetTrigger: wrapEl('div'),
  };
});

vi.mock('@ludy/ui/components/tabs', () => ({
  Tabs: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TabsList: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'tablist' }, children),
  TabsTrigger: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('button', { type: 'button', ...rest }, children),
  TabsContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ProjectChangeOrderEsignDialog,
  ProjectHandoverEsignDialog,
  changeOrderEsignPollMs,
  createChangeOrderEsignHandoffAttempt,
  createHandoverEsignHandoffAttempt,
  handoverEsignPollMs,
  mapHandoverPackToPdfInput,
  performChangeOrderEsignHandoff,
  performHandoverEsignHandoff,
} = await import('../src/components/projects/project-esign-handoff-dialogs.tsx');
const { ProjectChangeOrdersPanel } = await import(
  '../src/components/projects/project-change-orders-panel.tsx'
);
const { ProjectHandoverPackDrawer } = await import(
  '../src/components/projects/project-handover-pack-drawer.tsx'
);
const { PortalChangeOrdersCard } = await import(
  '../src/components/projects/portal-change-orders-card.tsx'
);
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const PORTAL_TOKEN = 'portal-token-wave34a-s2-0123456789abcdef012';
const PROJECT_ID = '0190c4a1-0000-7000-8000-000000000100';
const CO_ID_1 = '0190c4a1-0000-7000-8000-000000000201';
const PACK_ID_1 = '0190c4a1-0000-7000-8000-000000000301';
const ENV_ID = '0190c4a1-0000-7000-8000-000000000401';
const FILE_ID = '0190c4a1-0000-7000-8000-000000000501';

function makeChangeOrderItem(over: Partial<ProjectChangeOrderItem> = {}): ProjectChangeOrderItem {
  return {
    id: CO_ID_1,
    projectId: PROJECT_ID,
    seqNo: 1,
    code: 'CO-001',
    title: 'Additional multi-currency checkout',
    description: 'Add EUR checkout and invoice formatting.',
    amountDelta: '5000000.00',
    currency: 'VND',
    hoursDeltaMinutes: 240,
    scheduleDeltaDays: 3,
    status: 'draft',
    portalLinkId: null,
    approvedVia: null,
    esignEnvelopeId: null,
    decisionNote: null,
    decidedByName: null,
    decidedByUserId: null,
    decidedAt: null,
    appliedMilestoneId: null,
    appliedBy: null,
    appliedAt: null,
    tainted: true,
    createdBy: '0190c4a1-0000-7000-8000-000000000901',
    createdAt: '2026-12-10T03:00:00.000Z',
    updatedAt: '2026-12-10T03:00:00.000Z',
    ...over,
  };
}

function makeListResult(items: ProjectChangeOrderItem[], moneyVisible = true): ProjectChangeOrderListResult {
  return {
    items,
    totals: {
      totalCount: items.length,
      draftCount: items.filter((i) => i.status === 'draft').length,
      sentCount: items.filter((i) => i.status === 'sent').length,
      approvedCount: items.filter((i) => i.status === 'approved').length,
      declinedCount: items.filter((i) => i.status === 'declined').length,
      appliedCount: items.filter((i) => i.status === 'applied').length,
      cancelledCount: items.filter((i) => i.status === 'cancelled').length,
      pendingAmountDelta: moneyVisible ? '5000000.00' : null,
      approvedAmountDelta: moneyVisible ? '0.00' : null,
      appliedAmountDelta: moneyVisible ? '0.00' : null,
      netApprovedAmountDelta: moneyVisible ? '0.00' : null,
      appliedHoursDeltaMinutes: 0,
      appliedScheduleDeltaDays: 0,
    },
    currency: 'VND',
    moneyVisible,
  };
}

function makeHandoverPack(over: Partial<ProjectHandoverPack> = {}): ProjectHandoverPack {
  return {
    id: PACK_ID_1,
    projectId: PROJECT_ID,
    kind: 'completion',
    status: 'draft',
    snapshot: {
      generatedAt: '2026-12-19T06:00:00.000Z',
      kind: 'completion',
      project: {
        id: PROJECT_ID,
        name: 'Website Revamp',
        status: 'active',
        billingMode: 'fixed_fee',
        startOn: '2026-10-01',
        targetOn: '2026-12-31',
      },
      hours: {
        totalLoggedHours: '42.00',
        billableHours: '38.00',
        nonBillableHours: '4.00',
        budgetHours: '50.00',
        hoursRemaining: '12.00',
        hoursUtilizationPct: '76.0',
      },
      budget: {
        currency: 'VND',
        budgetAmount: '80000000.00',
        spentBillableAmount: '60000000.00',
        invoicedAmount: '40000000.00',
        remainingBudgetAmount: '20000000.00',
      },
      retainer: null,
      milestones: [
        {
          id: '0190c4a1-0000-7000-8000-000000000801',
          name: 'Phase 1 Launch',
          status: 'completed',
          dueOn: '2026-12-15',
          taskCount: 5,
          doneTaskCount: 5,
          acceptedAt: '2026-12-16T04:00:00.000Z',
          acceptanceCertificateCode: 'CERT-MS-1',
          acceptanceEnvelopeId: null,
        },
      ],
      portal: {
        activeLinkId: null,
        activeLinkLabel: null,
        deliverableCount: 1,
        approvalRequiredCount: 1,
        approvedDeliverableCount: 1,
        changesRequestedCount: 0,
        deliverables: [
          {
            portalTaskId: '0190c4a1-0000-7000-8000-000000000701',
            taskId: '0190c4a1-0000-7000-8000-000000000702',
            title: 'Homepage redesign',
            taskStatus: 'done',
            approvalRequired: true,
            latestVerdict: 'approved',
          },
        ],
      },
      internalMargin: {
        currency: 'VND',
        defaultHourlyCostRate: '500000.0000',
        budgetAmount: '80000000.0000',
        laborMinutesTotal: 2520,
        laborHoursTotal: '42.0',
        laborCostAmount: '25000000.0000',
        expenseTotalAmount: '5000000.0000',
        billableExpenseAmount: '0.0000',
        unbilledExpenseAmount: '0.0000',
        expenseCount: 2,
        totalActualCostAmount: '30000000.0000',
        grossMarginAmount: '50000000.0000',
        grossMarginPct: '62.5',
        costBurnPct: '37.5',
        costAlertTier: 'none',
        marginStatus: 'healthy',
        weeklyBurnRateAmount: '10000000.0000',
        estimatedRunwayWeeks: '5.0',
        hasCostData: true,
      },
      esign: null,
    },
    clientSummaryMd: '# Handover Summary\n\nAll deliverables completed.',
    retroWhatWentWell: 'SECRET INTERNAL RETRO NOTE DO NOT LEAK',
    retroWhatToImprove: 'INTERNAL COST IMPROVEMENT NOTE',
    retroActionItems: [],
    savedWikiNoteId: null,
    portalUpdateId: null,
    approvedBy: null,
    approvedByName: null,
    approvedAt: null,
    createdBy: '0190c4a1-0000-7000-8000-000000000901',
    createdByName: 'Minh Nguyen',
    createdAt: '2026-12-19T06:00:00.000Z',
    updatedAt: '2026-12-19T06:00:00.000Z',
    ...over,
  };
}

function makePublicChangeOrder(
  over: Partial<ProjectPortalPublicChangeOrder> = {},
): ProjectPortalPublicChangeOrder {
  return {
    id: CO_ID_1,
    code: 'CO-001',
    seqNo: 1,
    title: 'Additional multi-currency checkout',
    description: 'Add EUR support.',
    amountDelta: '5000000.00',
    currency: 'VND',
    hoursDeltaMinutes: 240,
    scheduleDeltaDays: 3,
    status: 'approved',
    approvedVia: 'esign',
    decisionNote: null,
    decidedByName: 'Lan Client',
    decidedAt: '2026-12-19T08:00:00.000Z',
    tainted: true,
    createdAt: '2026-12-18T03:00:00.000Z',
    ...over,
  };
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi'): ReactNode {
  return (
    <QueryClientProvider client={rpcControls.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`) as FakeDomNode | null;
}

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
  rpcControls.queryClient.clear();
  rpcControls.currentOrg = 'demo-org';
  rpcControls.deployedModules = ['projects', 'notes', 'sign'];
  rpcControls.orgApps = [
    { id: 'projects', effective: true },
    { id: 'sign', effective: true },
  ];
  rpcControls.listResult = null;
  rpcControls.coEsignStatusResult = null;
  rpcControls.coEsignStatusCalls = 0;
  rpcControls.coSyncCalls = [];
  rpcControls.coSyncResponse = null;
  rpcControls.handoverListResult = null;
  rpcControls.handoverEsignStatusResult = null;
  rpcControls.handoverEsignStatusCalls = 0;
  rpcControls.handoverSyncCalls = [];
  rpcControls.handoverSyncResponse = null;
  rpcControls.signQueryCalls = 0;
  rpcControls.navigateCalls = [];
});

async function mountInDom(node: ReactNode): Promise<FakeDomNode> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
  body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(node);
    await flushAsync();
  });
  return container;
}

describe('Wave 34A Slice 2: 1-Click eSign Handoff, Polling, Client Portal & i18n (#10676)', () => {
  it('verifies portal test token format matches PROJECT_PORTAL_TOKEN_PATTERN (43 chars)', () => {
    expect(PORTAL_TOKEN).toHaveLength(43);
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test(PORTAL_TOKEN)).toBe(true);
  });

  it('computes adaptive polling intervals for Change Orders and Handover Packs', () => {
    expect(changeOrderEsignPollMs(undefined)).toBe(false);
    expect(changeOrderEsignPollMs([])).toBe(false);
    expect(
      changeOrderEsignPollMs([
        {
          changeOrderId: CO_ID_1,
          code: 'CO-001',
          changeOrderStatus: 'sent',
          envelopeId: ENV_ID,
          envelopeStatus: 'sent',
          sealStatus: null,
          certificateCode: null,
          certificateVerifyPath: null,
          signedCount: 0,
          totalSigners: 1,
          completedAt: null,
          declinedAt: null,
          voidedAt: null,
          expiredAt: null,
          canSync: false,
          needsSync: false,
          needsRelink: false,
        },
      ]),
    ).toBe(15_000);
    expect(
      changeOrderEsignPollMs([
        {
          changeOrderId: CO_ID_1,
          code: 'CO-001',
          changeOrderStatus: 'sent',
          envelopeId: ENV_ID,
          envelopeStatus: 'completed',
          sealStatus: 'pending',
          certificateCode: null,
          certificateVerifyPath: null,
          signedCount: 1,
          totalSigners: 1,
          completedAt: '2026-04-20T09:00:00Z',
          declinedAt: null,
          voidedAt: null,
          expiredAt: null,
          canSync: true,
          needsSync: true,
          needsRelink: false,
        },
      ]),
    ).toBe(5_000);
    expect(
      handoverEsignPollMs({ envelopeId: ENV_ID, envelopeStatus: 'completed', sealStatus: 'sealed' }),
    ).toBe(false);
    expect(
      handoverEsignPollMs({ envelopeId: ENV_ID, envelopeStatus: 'in_progress', sealStatus: null }),
    ).toBe(15_000);
    expect(
      handoverEsignPollMs({ envelopeId: ENV_ID, envelopeStatus: 'completed', sealStatus: null }),
    ).toBe(5_000);
  });

  it('executes idempotent Change Order eSign handoff without duplicate envelopes on retry and strips email in link mode', async () => {
    const uploadCalls: File[] = [];
    const createCalls: Array<Record<string, unknown>> = [];
    const signerCalls: Array<Record<string, unknown>> = [];
    const linkCalls: Array<Record<string, unknown>> = [];
    const navCalls: Array<Record<string, unknown>> = [];

    let failLinkOnce = true;
    const fakeClient = {
      sign: {
        envelope: {
          create: async (input: Record<string, unknown>) => {
            createCalls.push(input);
            return { envelopeId: ENV_ID };
          },
        },
        signer: {
          add: async (input: Record<string, unknown>) => {
            signerCalls.push(input);
            return { signerId: '0190c4a1-0000-7000-8000-000000000601' };
          },
        },
      },
      projects: {
        changeOrders: {
          linkEsign: async (input: Record<string, unknown>) => {
            linkCalls.push(input);
            if (failLinkOnce) {
              failLinkOnce = false;
              throw new Error('TRANSIENT_LINK_FAILURE');
            }
            return { changeOrder: makeChangeOrderItem({ esignEnvelopeId: ENV_ID }), envelopeId: ENV_ID, envelopeStatus: 'draft' };
          },
        },
      },
    } as unknown as Parameters<typeof performChangeOrderEsignHandoff>[0]['rpcClient'];

    const attempt = createChangeOrderEsignHandoffAttempt();
    const sharedDeps = {
      slug: 'demo-org',
      project: { id: PROJECT_ID, name: 'Website Revamp', status: 'active' as const, visibility: 'org' as const },
      changeOrder: makeChangeOrderItem(),
      projectCurrency: 'VND' as const,
      locale: 'vi' as const,
      addendumDate: '2026-12-20',
      providerName: 'Minh Quang Studio',
      recipientName: 'Lan Client',
      deliveryMode: 'link' as const,
      recipientEmail: 'hidden-secret@example.com',
      legalNote: 'Clause 1: Addendum applies immediately.',
      markSent: true,
      envelopeTitle: 'Phu luc CO-001',
      signerRoleLabel: 'Client representative',
      navigate: (opts: { to: '/$slug/sign/envelopes/$id'; params: { slug: string; id: string } }) => {
        navCalls.push(opts);
      },
      attempt,
      uploadPdf: async (file: File) => {
        uploadCalls.push(file);
        return { fileId: FILE_ID };
      },
      rpcClient: fakeClient,
    };

    // First attempt fails at linkEsign after creating envelope & signer
    await expect(performChangeOrderEsignHandoff(sharedDeps)).rejects.toThrow('TRANSIENT_LINK_FAILURE');
    expect(uploadCalls).toHaveLength(1);
    expect(createCalls).toHaveLength(1);
    expect(signerCalls).toHaveLength(1);
    expect(linkCalls).toHaveLength(1);
    // Hidden email must NOT be forwarded in 'link' mode
    expect(signerCalls[0]).not.toHaveProperty('email');
    expect(createCalls[0]?.sourceKind).toBe('project_acceptance');
    expect(createCalls[0]?.sourceId).toBe(PROJECT_ID);

    // Retry reuses sourceFileId, envelopeId, and signerAdded without duplicate uploads/envelopes
    const linkedId = await performChangeOrderEsignHandoff(sharedDeps);
    expect(linkedId).toBe(ENV_ID);
    expect(uploadCalls).toHaveLength(1);
    expect(createCalls).toHaveLength(1);
    expect(signerCalls).toHaveLength(1);
    expect(linkCalls).toHaveLength(2);
    expect(linkCalls[1]?.markSent).toBe(true);
    expect(navCalls).toEqual([{ to: '/$slug/sign/envelopes/$id', params: { slug: 'demo-org', id: ENV_ID } }]);

    // Rejects CO with hidden/null amountDelta so a signed addendum PDF never misstates 0 VND
    let hiddenUploadCalled = false;
    await expect(
      performChangeOrderEsignHandoff({
        ...sharedDeps,
        changeOrder: makeChangeOrderItem({ amountDelta: null }),
        attempt: createChangeOrderEsignHandoffAttempt(),
        uploadPdf: async () => {
          hiddenUploadCalled = true;
          return { fileId: FILE_ID };
        },
      }),
    ).rejects.toThrow('Change order monetary delta is hidden or unavailable');
    expect(hiddenUploadCalled).toBe(false);
  });

  it('maps Handover Pack to strictly client-safe PDF input (zero internalMargin or retro notes) and executes idempotent handoff', async () => {
    const pack = makeHandoverPack();
    const pdfInput = mapHandoverPackToPdfInput(pack, {
      locale: 'en',
      handoverDate: '2026-12-20',
      providerName: 'Minh Quang Studio',
      recipientName: 'Lan Client',
      recipientEmail: 'lan@example.com',
      warrantyClauses: ['30-day warranty for bug fixes.'],
    });

    const serialized = JSON.stringify(pdfInput);
    expect(serialized).not.toContain('internalMargin');
    expect(serialized).not.toContain('grossMarginAmount');
    expect(serialized).not.toContain('laborCostAmount');
    expect(serialized).not.toContain('SECRET INTERNAL RETRO');
    expect(serialized).not.toContain('INTERNAL COST IMPROVEMENT');
    expect(pdfInput.milestones[0]?.acceptanceCertificateCode).toBe('CERT-MS-1');
    expect(pdfInput.deliverables[0]?.approvalStatus).toBe('approved');

    const linkCalls: Array<Record<string, unknown>> = [];
    const fakeClient = {
      sign: {
        envelope: {
          create: async () => ({ envelopeId: ENV_ID }),
        },
        signer: {
          add: async () => ({ signerId: '0190c4a1-0000-7000-8000-000000000602' }),
        },
      },
      projects: {
        handoverPack: {
          linkEsign: async (input: Record<string, unknown>) => {
            linkCalls.push(input);
            return { pack, canManage: true, envelopeId: ENV_ID, envelopeStatus: 'draft' };
          },
        },
      },
    } as unknown as Parameters<typeof performHandoverEsignHandoff>[0]['rpcClient'];

    const envelopeId = await performHandoverEsignHandoff({
      slug: 'demo-org',
      project: { id: PROJECT_ID, name: 'Website Revamp', status: 'active', visibility: 'org' },
      pack,
      locale: 'en',
      handoverDate: '2026-12-20',
      providerName: 'Minh Quang Studio',
      recipientName: 'Lan Client',
      deliveryMode: 'email',
      recipientEmail: 'lan@example.com',
      warrantyNote: '30-day warranty for bug fixes.',
      envelopeTitle: 'Project Handover Acceptance: Website Revamp',
      signerRoleLabel: 'Acceptance representative',
      navigate: () => undefined,
      attempt: createHandoverEsignHandoffAttempt(),
      uploadPdf: async () => ({ fileId: FILE_ID }),
      rpcClient: fakeClient,
      skipNavigate: true,
    });

    expect(envelopeId).toBe(ENV_ID);
    expect(linkCalls).toHaveLength(1);
    expect(linkCalls[0]?.packId).toBe(PACK_ID_1);
    expect(linkCalls[0]?.envelopeId).toBe(ENV_ID);
  });

  it('exposes vySlot in both ProjectChangeOrderEsignDialog and ProjectHandoverEsignDialog', () => {
    const coHtml = renderToStaticMarkup(
      wrap(
        <ProjectChangeOrderEsignDialog
          open={true}
          onOpenChange={() => undefined}
          slug="demo-org"
          project={{ id: PROJECT_ID, name: 'Website Revamp', status: 'active', visibility: 'org' }}
          changeOrder={makeChangeOrderItem()}
          projectCurrency="VND"
          vySlot={<div data-testid="custom-co-vy-slot">S3 CO slot</div>}
        />,
        'vi',
      ),
    );
    expect(coHtml).toContain('data-testid="co-esign-vy-slot"');
    expect(coHtml).toContain('S3 CO slot');

    const hoHtml = renderToStaticMarkup(
      wrap(
        <ProjectHandoverEsignDialog
          open={true}
          onOpenChange={() => undefined}
          slug="demo-org"
          project={{ id: PROJECT_ID, name: 'Website Revamp', status: 'active', visibility: 'org' }}
          pack={makeHandoverPack()}
          vySlot={<div data-testid="custom-ho-vy-slot">S3 Handover slot</div>}
        />,
        'vi',
      ),
    );
    expect(hoHtml).toContain('data-testid="handover-esign-vy-slot"');
    expect(hoHtml).toContain('S3 Handover slot');
  });

  it('strictly hides CO eSign CTAs with zero esign/sign queries when Sign is off, project is private, or !canManage', async () => {
    const linkedCo = makeChangeOrderItem({ status: 'sent', esignEnvelopeId: ENV_ID });
    rpcControls.listResult = makeListResult([linkedCo]);

    // Case 1: Sign OFF
    const c1 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Public', status: 'active', visibility: 'org' }}
          canManage={true}
          canViewMoney={true}
          signEnabledOverride={false}
        />,
        'en',
      ),
    );
    expect(findByTestId(c1, `change-order-esign-send-${CO_ID_1}`)).toBeNull();
    expect(findByTestId(c1, `change-order-esign-sync-${CO_ID_1}`)).toBeNull();
    expect(findByTestId(c1, `change-order-esign-open-${CO_ID_1}`)).toBeNull();
    expect(rpcControls.coEsignStatusCalls).toBe(0);
    expect(rpcControls.signQueryCalls).toBe(0);

    // Case 2: Private project even with Sign ON
    await domHarness.teardownScopedDom();
    const c2 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Private', status: 'active', visibility: 'private' }}
          canManage={true}
          canViewMoney={true}
          signEnabledOverride={true}
        />,
        'en',
      ),
    );
    expect(findByTestId(c2, `change-order-esign-send-${CO_ID_1}`)).toBeNull();
    expect(findByTestId(c2, `change-order-esign-sync-${CO_ID_1}`)).toBeNull();
    expect(rpcControls.coEsignStatusCalls).toBe(0);
    expect(rpcControls.signQueryCalls).toBe(0);

    // Case 3: Non-manager even with Sign ON on org project
    await domHarness.teardownScopedDom();
    const c3 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Public', status: 'active', visibility: 'org' }}
          canManage={false}
          canViewMoney={false}
          signEnabledOverride={true}
        />,
        'en',
      ),
    );
    expect(findByTestId(c3, `change-order-esign-send-${CO_ID_1}`)).toBeNull();
    expect(findByTestId(c3, `change-order-esign-sync-${CO_ID_1}`)).toBeNull();
    expect(rpcControls.coEsignStatusCalls).toBe(0);
    expect(rpcControls.signQueryCalls).toBe(0);

    // Case 4: Manager without money visibility (amountDelta redacted to null) cannot start CO eSign
    await domHarness.teardownScopedDom();
    rpcControls.listResult = makeListResult([makeChangeOrderItem({ status: 'draft', amountDelta: null })]);
    const c4 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Public', status: 'active', visibility: 'org' }}
          canManage={true}
          canViewMoney={false}
          signEnabledOverride={true}
        />,
        'en',
      ),
    );
    expect(findByTestId(c4, `change-order-esign-send-${CO_ID_1}`)).toBeNull();
  });

  it('shows CO live eSign status and explicit Sync CTA without auto-applying project budget', async () => {
    const linkedCo = makeChangeOrderItem({ status: 'sent', esignEnvelopeId: ENV_ID });
    rpcControls.listResult = makeListResult([linkedCo]);
    rpcControls.coEsignStatusResult = {
      projectId: PROJECT_ID,
      signActive: true,
      items: [
        {
          changeOrderId: CO_ID_1,
          code: 'CO-001',
          changeOrderStatus: 'sent',
          envelopeId: ENV_ID,
          envelopeStatus: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CERT-CO-001',
          certificateVerifyPath: '/-/sign/verify#code=CERT-CO-001',
          signedCount: 1,
          totalSigners: 1,
          completedAt: '2026-04-20T09:00:00Z',
          declinedAt: null,
          voidedAt: null,
          expiredAt: null,
          canSync: true,
          needsSync: true,
          needsRelink: false,
        },
      ],
    };

    const container = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Public', status: 'active', visibility: 'org' }}
          canManage={true}
          canViewMoney={true}
          signEnabledOverride={true}
        />,
        'en',
      ),
    );

    expect(rpcControls.coEsignStatusCalls).toBeGreaterThanOrEqual(1);
    expect(findByTestId(container, `change-order-esign-status-${CO_ID_1}`)).not.toBeNull();
    expect(findByTestId(container, `change-order-esign-cert-${CO_ID_1}`)?.textContent).toContain('CERT-CO-001');
    const syncBtn = findByTestId(container, `change-order-esign-sync-${CO_ID_1}`);
    expect(syncBtn).not.toBeNull();

    await act(async () => {
      clickNode(syncBtn!);
      await flushAsync();
    });

    expect(rpcControls.coSyncCalls).toHaveLength(1);
    expect(rpcControls.coSyncCalls[0]?.changeOrderId).toBe(CO_ID_1);
    expect(findByTestId(container, 'project-change-orders-esign-sync-banner')).not.toBeNull();
  });

  it('gates HandoverPackEsignCard on Sign + non-private + canManage and supports explicit Sync without auto-approve', async () => {
    const pack = makeHandoverPack({
      snapshot: {
        ...makeHandoverPack().snapshot,
        esign: {
          envelopeId: ENV_ID,
          linkedAt: '2026-12-19T06:00:00.000Z',
          certificateCode: null,
          signedAt: null,
        },
      },
    });
    const listData: ProjectHandoverPackListResult = {
      projectId: PROJECT_ID,
      canManage: true,
      packs: [pack],
    };
    rpcControls.handoverListResult = listData;

    // Private project -> strictly hidden, 0 esignStatus queries
    const cPrivate = await mountInDom(
      wrap(
        <ProjectHandoverPackDrawer
          open={true}
          onOpenChange={() => undefined}
          slug="demo-org"
          project={{
            id: PROJECT_ID,
            name: 'Private',
            status: 'active',
            visibility: 'private',
            canWrite: true,
            canManage: true,
          }}
          initialListData={listData}
          initialPortalLinks={[]}
          signEnabled={true}
          emailEnabled={false}
          notesEnabled={false}
        />,
        'en',
      ),
    );
    expect(findByTestId(cPrivate, 'handover-esign-card')).toBeNull();
    expect(rpcControls.handoverEsignStatusCalls).toBe(0);

    // Sign ON + non-private + manager -> renders card and explicit Sync CTA
    await domHarness.teardownScopedDom();
    rpcControls.handoverEsignStatusResult = {
      projectId: PROJECT_ID,
      packId: PACK_ID_1,
      packStatus: 'draft',
      signActive: true,
      envelopeId: ENV_ID,
      linkedAt: '2026-12-19T06:00:00.000Z',
      envelopeStatus: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-HO-001',
      certificateVerifyPath: '/-/sign/verify#code=CERT-HO-001',
      signedAt: '2026-12-20T05:00:00.000Z',
      completedAt: '2026-12-20T05:00:00.000Z',
      declinedAt: null,
      voidedAt: null,
      expiredAt: null,
      signedCount: 1,
      totalSigners: 1,
      canSync: true,
      needsSync: true,
      needsRelink: false,
    };

    const cManager = await mountInDom(
      wrap(
        <ProjectHandoverPackDrawer
          open={true}
          onOpenChange={() => undefined}
          slug="demo-org"
          project={{
            id: PROJECT_ID,
            name: 'Website Revamp',
            status: 'active',
            visibility: 'org',
            canWrite: true,
            canManage: true,
          }}
          initialListData={listData}
          initialPortalLinks={[]}
          signEnabled={true}
          emailEnabled={false}
          notesEnabled={false}
        />,
        'en',
      ),
    );
    expect(findByTestId(cManager, 'handover-esign-card')).not.toBeNull();
    expect(findByTestId(cManager, 'handover-esign-cert-badge')?.textContent).toContain('CERT-HO-001');
    const syncBtn = findByTestId(cManager, 'handover-esign-sync-btn');
    expect(syncBtn).not.toBeNull();

    await act(async () => {
      clickNode(syncBtn!);
      await flushAsync();
    });

    expect(rpcControls.handoverSyncCalls).toHaveLength(1);
    expect(rpcControls.handoverSyncCalls[0]?.packId).toBe(PACK_ID_1);
    // Pack remains in draft status (never auto-approved or auto-published)
    expect(findByTestId(cManager, 'handover-pack-status-badge')?.textContent).toContain('Draft');
  });

  it('renders Client Portal eSign verification links with no-referrer, approvedVia badge, handover bar, and zero /$slug/ links', () => {
    const publicView: ProjectPortalPublicView = {
      requiresEmailOtp: false,
      org: 'Demo Agency',
      portalLabel: 'Client Portal',
      brand: null,
      showDueDate: true,
      allowClientFeedback: true,
      expiresAt: '2026-12-31T00:00:00.000Z',
      tasks: [
        {
          id: '0190c4a1-0000-7000-8000-000000000777',
          title: 'Final delivery',
          summary: null,
          status: 'done',
          due: null,
          milestoneId: null,
          latestVerdict: null,
          customFields: [],
        },
      ],
      updates: [
        {
          id: '0190c4a1-0000-7000-8000-000000000778',
          title: 'Client Handover Pack: Website Revamp',
          bodyMd: 'Completed handover summary.',
          aiAssisted: false,
          publishedAt: '2026-12-19T06:00:00.000Z',
        },
      ],
      feedback: [],
      milestones: [],
      deliverables: [],
      documentRequests: [],
      changeOrders: [makePublicChangeOrder({ approvedVia: 'esign' })],
      intakeForm: null,
      esignAcceptance: {
        kind: 'verify',
        url: '/-/sign/verify#code=CERT-PORTAL-99',
        title: 'Signed acceptance package',
      },
    };

    const html = renderToStaticMarkup(
      wrap(
        <PublicPortalView
          token={PORTAL_TOKEN}
          state={{ kind: 'ok', view: publicView }}
          onRetry={() => undefined}
          onFeedbackSubmitted={() => undefined}
          onDocumentRequestUploaded={() => undefined}
          onChangeOrderDecided={() => undefined}
        />,
        'en',
      ),
    );

    expect(html).toContain('data-testid="portal-change-order-esign-badge-0190c4a1-0000-7000-8000-000000000201"');
    expect(html).toContain('Signed via eSign');
    expect(html).toContain('data-testid="portal-change-orders-esign-verify-bar"');
    expect(html).toContain('data-testid="portal-change-orders-esign-verify-link"');
    expect(html).toContain('Latest project eSign certificate: Signed acceptance package');
    expect(html).toContain('href="/-/sign/verify#code=CERT-PORTAL-99"');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('data-testid="client-portal-handover-esign-bar"');
    expect(html).toContain('data-testid="client-portal-handover-esign-link"');
    expect(html).not.toContain('/demo-org/');
    expect(html).not.toContain('/$slug/');

    // Reject unsafe non-/-/sign/ URL in PortalChangeOrdersCard
    const unsafeHtml = renderToStaticMarkup(
      wrap(
        <PortalChangeOrdersCard
          token={PORTAL_TOKEN}
          changeOrders={[makePublicChangeOrder({ approvedVia: 'esign' })]}
          esignAcceptance={{
            kind: 'verify',
            url: '/demo-org/sign/envelopes/123',
            title: 'Internal workspace link',
          }}
        />,
        'en',
      ),
    );
    expect(unsafeHtml).not.toContain('/demo-org/sign/envelopes/123');
    expect(unsafeHtml).not.toContain('portal-change-orders-esign-verify-link');

    // Declined eSign change order must NOT render the green "Signed via eSign" badge or verify bar
    const declinedHtml = renderToStaticMarkup(
      wrap(
        <PortalChangeOrdersCard
          token={PORTAL_TOKEN}
          changeOrders={[makePublicChangeOrder({ status: 'declined', approvedVia: 'esign' })]}
          esignAcceptance={{
            kind: 'verify',
            url: '/-/sign/verify#code=CERT-PORTAL-99',
            title: 'Signed acceptance package',
          }}
        />,
        'en',
      ),
    );
    expect(declinedHtml).not.toContain('portal-change-order-esign-badge-');
    expect(declinedHtml).not.toContain('portal-change-orders-esign-verify-bar');
  });

  it('keeps VI and EN Wave 34A Slice 2 i18n keys free of em/en dashes and forbidden coworker names', () => {
    const sections = [
      viCatalog.projects.changeOrders.esign,
      en.projects.changeOrders.esign,
      viCatalog.projects.handoverPack.esign,
      en.projects.handoverPack.esign,
      viCatalog.portal.changeOrders,
      en.portal.changeOrders,
    ];
    const collectStrings = (obj: unknown): string[] => {
      if (typeof obj === 'string') return [obj];
      if (obj && typeof obj === 'object') {
        return Object.values(obj).flatMap(collectStrings);
      }
      return [];
    };
    for (const section of sections) {
      for (const text of collectStrings(section)) {
        expect(text).not.toMatch(/[\u2013\u2014]/);
        expect(text).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
        expect(text).not.toMatch(/trợ lý|\bassistant\b/i);
      }
    }
  });
});
