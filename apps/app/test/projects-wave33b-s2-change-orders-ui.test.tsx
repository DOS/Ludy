// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 33B Slice 2 (#10493):
// Project Change Orders UI Panel & Dialogs, Client Portal Approval Card, Sign/Private Gating, and i18n Parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  type ProjectChangeOrderItem,
  type ProjectChangeOrderListResult,
  type ProjectPortalLinkListResult,
  type ProjectPortalPublicChangeOrder,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  deployedModules: ['projects', 'notes'] as string[],
  orgApps: [{ id: 'projects', effective: true }, { id: 'sign', effective: false }] as Array<{
    id: string;
    effective: boolean;
  }>,
  listResult: null as ProjectChangeOrderListResult | null,
  portalLinkListResult: {
    projectId: '0190c4a1-0000-7000-8000-000000000100',
    canWrite: true,
    canManage: true,
    links: [],
  } as ProjectPortalLinkListResult,
  signEnvelopeListCalls: 0,
  signEnvelopes: [] as Array<{ id: string; title: string; status: string }>,
  createCalls: [] as Array<Record<string, unknown>>,
  sendCalls: [] as Array<Record<string, unknown>>,
  decisionCalls: [] as Array<Record<string, unknown>>,
  applyCalls: [] as Array<Record<string, unknown>>,
  cancelCalls: [] as Array<Record<string, unknown>>,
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
    Link: ({
      children,
      to,
      className,
    }: {
      children?: ReactNode;
      to?: string;
      className?: string;
    }) => createElement('a', { href: typeof to === 'string' ? to : '#', className }, children),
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
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              const fullPath = path.join('.');
              if (fullPath === 'projects.changeOrders.list' && rpcControls.listResult) {
                return rpcControls.listResult;
              }
              if (fullPath === 'projects.portal.linkList') {
                return rpcControls.portalLinkListResult;
              }
              if (fullPath === 'org.apps') {
                return { apps: rpcControls.orgApps };
              }
              if (fullPath === 'sign.envelope.list') {
                rpcControls.signEnvelopeListCalls += 1;
                return { items: rpcControls.signEnvelopes };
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
                if (fullPath === 'projects.changeOrders.create') {
                  rpcControls.createCalls.push(input);
                } else if (fullPath === 'projects.changeOrders.sendToPortal') {
                  rpcControls.sendCalls.push(input);
                } else if (fullPath === 'projects.changeOrders.recordInternalDecision') {
                  rpcControls.decisionCalls.push(input);
                } else if (fullPath === 'projects.changeOrders.apply') {
                  rpcControls.applyCalls.push(input);
                } else if (fullPath === 'projects.changeOrders.cancel') {
                  rpcControls.cancelCalls.push(input);
                }
                return { changeOrder: makeChangeOrderItem() };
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
    queryClient: rpcControls.queryClient,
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
      render: _r,
      ...rest
    }: { children?: ReactNode; onClick?: () => void; render?: unknown } & Record<string, unknown>) =>
      createElement('button', { type: 'button', onClick, ...rest }, children),
    DialogContent: wrapEl('div'),
    DialogDescription: wrapEl('p'),
    DialogFooter: wrapEl('div'),
    DialogHeader: wrapEl('div'),
    DialogTitle: wrapEl('h2'),
    DialogTrigger: wrapEl('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  decidePortalChangeOrder,
  rememberPortalSessionToken,
  summarizePortalChangeOrders,
} = await import('../src/lib/project-portal.ts');
const {
  PortalChangeOrdersCard,
  formatSignedAmountWithPlus,
  formatSignedDaysDelta,
  formatSignedHoursDelta,
} = await import('../src/components/projects/portal-change-orders-card.tsx');
const {
  ProjectChangeOrderApplyDialog,
  ProjectChangeOrderDecisionDialog,
  computeChangeOrderApplyPreview,
  isPositiveChangeOrderAmount,
  parseChangeOrderAmountInput,
  parseSignedIntInput,
  shiftLocalDateIso,
} = await import('../src/components/projects/project-change-order-dialogs.tsx');
const { ProjectChangeOrdersPanel } = await import(
  '../src/components/projects/project-change-orders-panel.tsx'
);
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const TOKEN = 'portal-token-wave33b-s2-0123456789abcdef01234';
const PROJECT_ID = '0190c4a1-0000-7000-8000-000000000100';
const CO_ID_1 = '0190c4a1-0000-7000-8000-000000000201';
const CO_ID_2 = '0190c4a1-0000-7000-8000-000000000202';
const ENV_ID = '0190c4a1-0000-7000-8000-000000000401';

function makePublicChangeOrder(
  over: Partial<ProjectPortalPublicChangeOrder> = {},
): ProjectPortalPublicChangeOrder {
  return {
    id: CO_ID_1,
    code: 'CO-001',
    seqNo: 1,
    title: 'Additional multi-currency checkout screen',
    description: 'Add EUR pricing support and invoice PDF template.',
    amountDelta: '5000000.00',
    currency: 'VND',
    hoursDeltaMinutes: 480,
    scheduleDeltaDays: 5,
    status: 'sent',
    approvedVia: null,
    decisionNote: null,
    decidedByName: null,
    decidedAt: null,
    tainted: true,
    createdAt: '2026-11-10T03:00:00.000Z',
    ...over,
  };
}

function makeChangeOrderItem(over: Partial<ProjectChangeOrderItem> = {}): ProjectChangeOrderItem {
  return {
    id: CO_ID_1,
    projectId: PROJECT_ID,
    seqNo: 1,
    code: 'CO-001',
    title: 'Add reporting export',
    description: 'Export CSV and PDF monthly summaries.',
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
    createdAt: '2026-11-10T03:00:00.000Z',
    updatedAt: '2026-11-10T03:00:00.000Z',
    ...over,
  };
}

function makeListResult(
  items: ProjectChangeOrderItem[],
  moneyVisible = true,
): ProjectChangeOrderListResult {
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
      approvedAmountDelta: moneyVisible ? '2500000.00' : null,
      appliedAmountDelta: moneyVisible ? '1000000.00' : null,
      netApprovedAmountDelta: moneyVisible ? '3500000.00' : null,
      appliedHoursDeltaMinutes: 120,
      appliedScheduleDeltaDays: 2,
    },
    currency: 'VND',
    moneyVisible,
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

function makePublicPortalView(
  changeOrders: ProjectPortalPublicChangeOrder[],
): ProjectPortalPublicView {
  return {
    requiresEmailOtp: false,
    org: 'Demo Agency',
    portalLabel: 'Client Portal',
    brand: null,
    showDueDate: true,
    allowClientFeedback: true,
    expiresAt: '2026-12-31T00:00:00.000Z',
    tasks: [],
    updates: [],
    feedback: [],
    milestones: [],
    deliverables: [],
    documentRequests: [],
    changeOrders,
    intakeForm: null,
    esignAcceptance: null,
  };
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

async function mountInDom(node: ReactNode): Promise<FakeDomNode> {
  await domHarness.teardownScopedDom();
  const container = domHarness.installScopedDom();
  const mountEl = globalThis.document.createElement('div');
  container.appendChild(mountEl as unknown as FakeDomNode);
  const root = createRoot(mountEl);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(node);
  });
  await flushAsync();
  return container;
}

function resetRpcControls() {
  rpcControls.queryClient.clear();
  rpcControls.currentOrg = 'demo-org';
  rpcControls.deployedModules = ['projects', 'notes'];
  rpcControls.orgApps = [
    { id: 'projects', effective: true },
    { id: 'sign', effective: false },
  ];
  rpcControls.listResult = null;
  rpcControls.portalLinkListResult = {
    projectId: PROJECT_ID,
    canWrite: true,
    canManage: true,
    links: [],
  };
  rpcControls.signEnvelopeListCalls = 0;
  rpcControls.signEnvelopes = [];
  rpcControls.createCalls = [];
  rpcControls.sendCalls = [];
  rpcControls.decisionCalls = [];
  rpcControls.applyCalls = [];
  rpcControls.cancelCalls = [];
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  resetRpcControls();
});

describe('Wave 33B Slice 2 pure helpers (#10493)', () => {
  it('validates signed decimal amounts and integer deltas accurately via decimal.js', () => {
    expect(parseChangeOrderAmountInput('')).toBe('0.00');
    expect(parseChangeOrderAmountInput('-0')).toBe('0.00');
    expect(parseChangeOrderAmountInput('-0.00')).toBe('0.00');
    expect(parseChangeOrderAmountInput('5000000')).toBe('5000000.00');
    expect(parseChangeOrderAmountInput('+1250.5')).toBe('1250.50');
    expect(parseChangeOrderAmountInput('-1500000.25')).toBe('-1500000.25');
    expect(parseChangeOrderAmountInput('12.345')).toBeNull();
    expect(parseChangeOrderAmountInput('abc')).toBeNull();

    expect(isPositiveChangeOrderAmount('0.01')).toBe(true);
    expect(isPositiveChangeOrderAmount('0.00')).toBe(false);
    expect(isPositiveChangeOrderAmount('-500.00')).toBe(false);
    expect(isPositiveChangeOrderAmount(null)).toBe(false);

    expect(parseSignedIntInput('', -100, 100)).toBe(0);
    expect(parseSignedIntInput('-120', -600_000, 600_000)).toBe(-120);
    expect(parseSignedIntInput('480', -600_000, 600_000)).toBe(480);
    expect(parseSignedIntInput('12.5', -100, 100)).toBeNull();
    expect(parseSignedIntInput('9999999', -600_000, 600_000)).toBeNull();
  });

  it('computes apply preview cleanly with decimal.js and UTC date shifting', () => {
    expect(shiftLocalDateIso('2026-02-27', 3)).toBe('2026-03-02');
    expect(shiftLocalDateIso('2026-03-02', -3)).toBe('2026-02-27');

    const positivePreview = computeChangeOrderApplyPreview({
      changeOrder: { amountDelta: '5000000.00', hoursDeltaMinutes: 90, scheduleDeltaDays: 5 },
      currentBudgetAmount: '20000000.00',
      currentBudgetHours: '40.00',
      currentTargetOn: '2026-11-20',
      applyScheduleDelta: true,
    });
    expect(positivePreview.afterBudgetAmount).toBe('25000000.00');
    expect(positivePreview.afterBudgetHours).toBe('41.50');
    expect(positivePreview.afterTargetOn).toBe('2026-11-25');
    expect(positivePreview.wouldBeNegativeBudget).toBe(false);
    expect(positivePreview.wouldBeNegativeHours).toBe(false);
    expect(positivePreview.canCreateMilestone).toBe(true);

    const negativePreview = computeChangeOrderApplyPreview({
      changeOrder: { amountDelta: '-25000000.00', hoursDeltaMinutes: -3000, scheduleDeltaDays: -2 },
      currentBudgetAmount: '20000000.00',
      currentBudgetHours: '40.00',
      currentTargetOn: '2026-11-20',
      applyScheduleDelta: false,
    });
    expect(negativePreview.wouldBeNegativeBudget).toBe(true);
    expect(negativePreview.wouldBeNegativeHours).toBe(true);
    expect(negativePreview.afterTargetOn).toBe('2026-11-20');
    expect(negativePreview.canCreateMilestone).toBe(false);
  });

  it('formats signed deltas and summarizes portal change orders', () => {
    expect(formatSignedAmountWithPlus('5000000.00', 'vi')).toBe('+5.000.000');
    expect(formatSignedAmountWithPlus('-1500000.50', 'en')).toBe('-1,500,000.5');
    expect(formatSignedHoursDelta(90, 'en')).toBe('+1.5');
    expect(formatSignedHoursDelta(-120, 'vi')).toBe('-2');
    expect(formatSignedDaysDelta(5)).toBe('+5');
    expect(formatSignedDaysDelta(-2)).toBe('-2');

    expect(
      summarizePortalChangeOrders([
        makePublicChangeOrder({ id: CO_ID_1, status: 'sent' }),
        makePublicChangeOrder({ id: CO_ID_2, status: 'applied' }),
      ]),
    ).toEqual({ total: 2, pending: 1, approved: 1, declined: 0 });
  });
});

describe('decidePortalChangeOrder HTTP client security contract (#10493)', () => {
  it('sends portal token strictly in x-portal-token header (never URL or JSON body) with no-referrer', async () => {
    rememberPortalSessionToken(TOKEN, 'otp-session-token-123');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({
          changeOrder: makePublicChangeOrder({
            status: 'approved',
            approvedVia: 'portal',
            decidedByName: 'Alex Nguyen',
            decidedAt: '2026-11-11T04:00:00.000Z',
          }),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await decidePortalChangeOrder(
      {
        token: TOKEN,
        changeOrderId: CO_ID_1,
        decision: 'approved',
        decidedByName: 'Alex Nguyen',
        decisionNote: 'Approved for sprint 2',
      },
      mockFetch,
    );

    expect(res.kind).toBe('ok');
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.url).toBe('https://api.ludy.test/api/projects/portal/change-order/decide');
    expect(req.url).not.toContain(TOKEN);
    expect(req.init.method).toBe('POST');
    expect(req.init.referrerPolicy).toBe('no-referrer');
    const headers = req.init.headers as Record<string, string>;
    expect(headers[PORTAL_TOKEN_HEADER]).toBe(TOKEN);
    expect(headers[PORTAL_SESSION_HEADER]).toBe('otp-session-token-123');
    const parsedBody = JSON.parse(String(req.init.body)) as Record<string, unknown>;
    expect(parsedBody).toEqual({
      changeOrderId: CO_ID_1,
      decision: 'approved',
      decidedByName: 'Alex Nguyen',
      decisionNote: 'Approved for sprint 2',
    });
    expect('token' in parsedBody).toBe(false);
  });

  it('maps 401 (and forgets cached session), 404, 409, 429, 400, and 422 responses cleanly', async () => {
    const mk = (status: number, body: Record<string, unknown>): typeof fetch =>
      async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    const base = {
      token: TOKEN,
      changeOrderId: CO_ID_1,
      decision: 'declined' as const,
      decidedByName: 'Client User',
    };

    rememberPortalSessionToken(TOKEN, 'otp-session-to-clear');
    expect((await decidePortalChangeOrder(base, mk(401, { code: 'PORTAL_OTP_REQUIRED' }))).kind).toBe('otpRequired');

    // Subsequent call after 401 must omit x-ludy-portal-session (forgetPortalSessionToken ran).
    let capturedHeaders: Record<string, string> | undefined;
    const checkAfter401: typeof fetch = async (_input, init) => {
      capturedHeaders = init?.headers as Record<string, string> | undefined;
      return new Response(JSON.stringify({ code: 'NOT_FOUND' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    };
    expect((await decidePortalChangeOrder(base, checkAfter401)).kind).toBe('invalidLink');
    expect(capturedHeaders?.[PORTAL_SESSION_HEADER]).toBeUndefined();

    expect((await decidePortalChangeOrder(base, mk(409, { code: 'CHANGE_ORDER_ALREADY_DECIDED' }))).kind).toBe(
      'conflict',
    );
    expect((await decidePortalChangeOrder(base, mk(429, { code: 'RATE_LIMITED' }))).kind).toBe('rateLimited');
    expect((await decidePortalChangeOrder(base, mk(400, { code: 'BAD_REQUEST' }))).kind).toBe('validationError');
    expect((await decidePortalChangeOrder(base, mk(422, { code: 'VALIDATION' }))).kind).toBe('validationError');
  });
});

describe('PortalChangeOrdersCard SSR & DOM interactions (#10493)', () => {
  it('renders cleanly inside PublicPortalView with zero internal workspace links and hides when empty', () => {
    const htmlWithOrders = renderToStaticMarkup(
      wrap(
        createElement(PublicPortalView, {
          state: { kind: 'ok', view: makePublicPortalView([makePublicChangeOrder()]) },
          token: TOKEN,
        }),
        'vi',
      ),
    );
    expect(htmlWithOrders).toContain('data-testid="portal-change-orders-section"');
    expect(htmlWithOrders).toContain('CO-001');
    expect(htmlWithOrders).toContain('+5.000.000 VND');
    expect(htmlWithOrders).not.toContain('/demo-org/');

    const htmlEmpty = renderToStaticMarkup(
      wrap(
        createElement(PublicPortalView, {
          state: { kind: 'ok', view: makePublicPortalView([]) },
          token: TOKEN,
        }),
        'vi',
      ),
    );
    expect(htmlEmpty).not.toContain('data-testid="portal-change-orders-section"');
  });

  it('guards against double-submit and requires signer name before posting decision', async () => {
    const deferred = createDeferred<Response>();
    let fetchCount = 0;
    const decidedItems: ProjectPortalPublicChangeOrder[] = [];

    const mockFetch: typeof fetch = () => {
      fetchCount += 1;
      return deferred.promise;
    };

    const container1 = await mountInDom(
      wrap(
        createElement(PortalChangeOrdersCard, {
          changeOrders: [makePublicChangeOrder()],
          token: TOKEN,
          defaultSignerName: '',
          onDecided: (co) => decidedItems.push(co),
          doFetch: mockFetch,
        }),
        'en',
      ),
    );

    // Clicking approve without signer name shows validation error and makes zero fetch calls.
    const approveBtn = findByTestId(container1, `portal-change-order-approve-${CO_ID_1}`);
    expect(approveBtn).not.toBeNull();
    await act(async () => {
      clickNode(approveBtn!);
      await flushAsync();
    });
    expect(fetchCount).toBe(0);
    expect(findByTestId(container1, `portal-change-order-error-${CO_ID_1}`)).not.toBeNull();

    // Remount with defaultSignerName populated and fire two rapid clicks -> single network request!
    const container2 = await mountInDom(
      wrap(
        createElement(PortalChangeOrdersCard, {
          changeOrders: [makePublicChangeOrder()],
          token: TOKEN,
          defaultSignerName: 'Alex Nguyen',
          onDecided: (co) => decidedItems.push(co),
          doFetch: mockFetch,
        }),
        'en',
      ),
    );

    const approveBtn2 = findByTestId(container2, `portal-change-order-approve-${CO_ID_1}`);
    expect(approveBtn2).not.toBeNull();
    await act(async () => {
      clickNode(approveBtn2!);
      clickNode(approveBtn2!);
      await flushAsync();
    });
    expect(fetchCount).toBe(1);

    await act(async () => {
      deferred.resolve(
        new Response(
          JSON.stringify({
            changeOrder: makePublicChangeOrder({
              status: 'approved',
              approvedVia: 'portal',
              decidedByName: 'Alex Nguyen',
              decidedAt: '2026-11-11T04:00:00.000Z',
            }),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      await flushAsync();
    });

    expect(decidedItems).toHaveLength(1);
    expect(decidedItems[0]?.status).toBe('approved');
  });
});

describe('ProjectChangeOrdersPanel & Dialogs (RBAC redaction, Sign/Private gating, Vy slot, #10493)', () => {
  it('renders manager view with money KPIs, lifecycle actions, and Wave 33B Slice 3 Vy slot', () => {
    const items = [
      makeChangeOrderItem({ id: CO_ID_1, code: 'CO-001', status: 'draft' }),
      makeChangeOrderItem({
        id: CO_ID_2,
        code: 'CO-002',
        status: 'approved',
        approvedVia: 'portal',
        decidedByName: 'Client Representative',
      }),
    ];
    rpcControls.queryClient.setQueryData(
      ['orpc', 'projects', 'changeOrders', 'list', { projectId: PROJECT_ID }],
      makeListResult(items, true),
    );

    const html = renderToStaticMarkup(
      wrap(
        createElement(ProjectChangeOrdersPanel, {
          slug: 'demo-org',
          projectId: PROJECT_ID,
          project: { id: PROJECT_ID, name: 'Demo', status: 'active', visibility: 'org', targetOn: '2026-12-01' },
          canManage: true,
          canViewMoney: true,
          projectCurrency: 'VND',
          currentBudgetAmount: '50000000.00',
          currentBudgetHours: '100.00',
          vyDrafterSlot: createElement('div', { 'data-testid': 'mock-vy-drafter' }, 'Vy Slot'),
        }),
        'vi',
      ),
    );

    expect(html).toContain('data-testid="project-change-orders-panel"');
    expect(html).toContain('data-testid="project-change-orders-add-btn"');
    expect(html).toContain('data-testid="project-change-orders-vy-slot"');
    expect(html).toContain('mock-vy-drafter');
    expect(html).toContain('data-testid="project-change-orders-kpi-net-approved"');
    expect(html).toContain('+5.000.000 VND');
    expect(html).toContain(`data-testid="change-order-send-${CO_ID_1}"`);
    expect(html).toContain(`data-testid="change-order-apply-${CO_ID_2}"`);
  });

  it('strictly redacts money totals and cells for non-managing members with zero fake 0 or currency leakage', () => {
    const redactedItems = [
      makeChangeOrderItem({
        id: CO_ID_1,
        code: 'CO-001',
        status: 'sent',
        amountDelta: null,
        hoursDeltaMinutes: 180,
        scheduleDeltaDays: 4,
      }),
    ];
    rpcControls.queryClient.setQueryData(
      ['orpc', 'projects', 'changeOrders', 'list', { projectId: PROJECT_ID }],
      makeListResult(redactedItems, false),
    );

    const html = renderToStaticMarkup(
      wrap(
        createElement(ProjectChangeOrdersPanel, {
          slug: 'demo-org',
          projectId: PROJECT_ID,
          project: { id: PROJECT_ID, name: 'Demo', status: 'active', visibility: 'org', targetOn: null },
          canManage: false,
          canViewMoney: false,
          projectCurrency: 'VND',
        }),
        'vi',
      ),
    );

    expect(html).toContain('data-testid="project-change-orders-redacted-hint"');
    expect(html).toContain('CO-001');
    expect(html).toContain(`data-testid="project-change-order-hours-${CO_ID_1}"`);
    expect(html).toContain(`data-testid="project-change-order-schedule-${CO_ID_1}"`);
    expect(html).not.toContain('data-testid="project-change-orders-add-btn"');
    expect(html).not.toContain('data-testid="project-change-orders-kpi-net-approved"');
    expect(html).not.toContain(`data-testid="project-change-order-amount-${CO_ID_1}"`);
    expect(html).not.toContain('VND');
  });

  it('enforces Cross-App Sign gate & private-project gate with ZERO orpc.sign.* queries when Sign OFF or private', async () => {
    const item = makeChangeOrderItem({ status: 'sent' });
    rpcControls.deployedModules = ['projects', 'sign'];
    rpcControls.orgApps = [
      { id: 'projects', effective: true },
      { id: 'sign', effective: true },
    ];
    rpcControls.signEnvelopes = [{ id: ENV_ID, title: 'Addendum #1', status: 'completed' }];

    // Case 1: Sign OFF -> zero esign option, zero orpc.sign.* queries
    const container1 = await mountInDom(
      wrap(
        createElement(ProjectChangeOrderDecisionDialog, {
          open: true,
          onOpenChange: () => {},
          project: { id: PROJECT_ID, name: 'Public Proj', status: 'active', visibility: 'org' },
          changeOrder: item,
          signEnabledOverride: false,
        }),
        'en',
      ),
    );
    expect(rpcControls.signEnvelopeListCalls).toBe(0);
    expect(findByTestId(container1, 'change-order-esign-picker')).toBeNull();

    // Case 2: Private project even with Sign ON -> zero esign option, private hint shown, zero orpc.sign.* queries
    const container2 = await mountInDom(
      wrap(
        createElement(ProjectChangeOrderDecisionDialog, {
          open: true,
          onOpenChange: () => {},
          project: { id: PROJECT_ID, name: 'Private Proj', status: 'active', visibility: 'private' },
          changeOrder: item,
          signEnabledOverride: true,
        }),
        'en',
      ),
    );
    expect(rpcControls.signEnvelopeListCalls).toBe(0);
    expect(findByTestId(container2, 'change-order-esign-private-hint')).not.toBeNull();
    expect(findByTestId(container2, 'change-order-esign-picker')).toBeNull();
  });

  it('gates Apply dialog milestone checkbox strictly on amountDelta > 0', async () => {
    const containerNeg = await mountInDom(
      wrap(
        createElement(ProjectChangeOrderApplyDialog, {
          open: true,
          onOpenChange: () => {},
          project: { id: PROJECT_ID, name: 'Demo', status: 'active', visibility: 'org', targetOn: '2026-11-20' },
          currency: 'VND',
          currentBudgetAmount: '10000000.00',
          currentBudgetHours: '20.00',
          changeOrder: makeChangeOrderItem({
            status: 'approved',
            amountDelta: '-1000000.00',
            hoursDeltaMinutes: 0,
            scheduleDeltaDays: 0,
          }),
        }),
        'en',
      ),
    );
    expect(findByTestId(containerNeg, 'change-order-apply-milestone-section')).toBeNull();

    const containerPos = await mountInDom(
      wrap(
        createElement(ProjectChangeOrderApplyDialog, {
          open: true,
          onOpenChange: () => {},
          project: { id: PROJECT_ID, name: 'Demo', status: 'active', visibility: 'org', targetOn: '2026-11-20' },
          currency: 'VND',
          currentBudgetAmount: '10000000.00',
          currentBudgetHours: '20.00',
          changeOrder: makeChangeOrderItem({
            status: 'approved',
            amountDelta: '2500000.00',
            hoursDeltaMinutes: 60,
            scheduleDeltaDays: 4,
          }),
        }),
        'en',
      ),
    );
    expect(findByTestId(containerPos, 'change-order-apply-milestone-section')).not.toBeNull();
  });
});

describe('Wave 33B Slice 2 i18n parity & hygiene (#10493)', () => {
  function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    if (typeof obj === 'string') {
      out[prefix] = obj;
      return out;
    }
    if (typeof obj === 'object' && obj !== null) {
      for (const [k, v] of Object.entries(obj)) {
        const nextPrefix = prefix ? `${prefix}.${k}` : k;
        Object.assign(out, flattenStrings(v, nextPrefix));
      }
    }
    return out;
  }

  it('keeps VI and EN change order keys identical with zero em/en dashes and zero coworker names', () => {
    const viProj = flattenStrings(viCatalog.projects.changeOrders, 'projects.changeOrders');
    const enProj = flattenStrings(en.projects.changeOrders, 'projects.changeOrders');
    const viPortal = flattenStrings(viCatalog.portal.changeOrders, 'portal.changeOrders');
    const enPortal = flattenStrings(en.portal.changeOrders, 'portal.changeOrders');

    expect(Object.keys(viProj).sort()).toEqual(Object.keys(enProj).sort());
    expect(Object.keys(viPortal).sort()).toEqual(Object.keys(enPortal).sort());

    const allVi = { ...viProj, ...viPortal, today: viCatalog.today.items.projects.changeOrdersPendingClient };
    const allEn = { ...enProj, ...enPortal, today: en.today.items.projects.changeOrdersPendingClient };

    for (const [k, val] of Object.entries({ ...allVi, ...allEn })) {
      expect(val, k).not.toMatch(/[\u2013\u2014]/);
      expect(val, k).not.toMatch(/\b(Vy|Ly|Dy|Uy|My|Ty)\b/);
    }
  });
});
