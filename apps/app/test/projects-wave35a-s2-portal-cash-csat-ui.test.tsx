// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 35A Slice 2 (#10870):
// Client Portal VietQR/Retainer/CSAT UI, Portal Settings Controls, and Internal CSAT Recovery Panel.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  type ProjectPortalCsatItem,
  type ProjectPortalCsatListResult,
  type ProjectPortalLinkItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalPaymentBankOptionsResult,
  type ProjectPortalPublicCsatRating,
  type ProjectPortalPublicPaymentStrip,
  type ProjectPortalPublicRetainerStatement,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  linkUpdateCalls: [] as Array<Record<string, unknown>>,
  csatResolveCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes', 'finance'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['projects', 'notes', 'finance'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcControls.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcControls.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcControls.currentOrg = slug;
  },
}));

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
              if (fullPath === 'projects.portal.csat.list') {
                return {
                  projectId: PROJECT_1,
                  canManage: true,
                  summary: {
                    totalCount: 0,
                    averageRating: null,
                    needsRecoveryCount: 0,
                    acknowledgedCount: 0,
                    resolvedCount: 0,
                    testimonialOptInCount: 0,
                  },
                  ratings: [],
                };
              }
              return { canManage: true, requests: [] };
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            if (fullPath === 'projects.portal.linkUpdate') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.linkUpdateCalls.push(input);
                  return { link: makeAdminLink() };
                },
              };
            }
            if (fullPath === 'projects.portal.csat.resolve') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.csatResolveCalls.push(input);
                  return {
                    rating: makeAdminCsatItem({
                      id: String(input.ratingId ?? CSAT_1),
                      recoveryStatus: input.status === 'resolved' ? 'resolved' : 'acknowledged',
                      recoveryNote: typeof input.recoveryNote === 'string' ? input.recoveryNote : null,
                    }),
                  };
                },
              };
            }
            return {
              ...opts,
              mutationFn: async () => undefined,
            };
          };
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return makeProxy([...path, prop]);
      },
      apply() {
        return Promise.resolve(undefined);
      },
    });

  return {
    client: makeProxy([]),
    orpc: makeProxy([]),
    queryClient: rpcControls.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: PROJECT_1 }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, params: _p, search: _s, ...props }: Record<string, unknown>) =>
      createElement('a', { href: String(to ?? '#'), ...props }, children as never),
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const wrap =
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
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  canonicalPortalCopyAmount,
  safePortalHttpsUrl,
  submitProjectPortalCsat,
} = await import('../src/lib/project-portal.ts');
const { safeQrSvgPath } = await import('../src/lib/qr-svg.ts');
const { PortalPaymentStripCard } = await import('../src/components/projects/portal-payment-strip-card.tsx');
const { PortalRetainerStatementCard } = await import('../src/components/projects/portal-retainer-statement-card.tsx');
const { PortalHandoverCsatCard } = await import('../src/components/projects/portal-handover-csat-card.tsx');
const { ProjectPortalCsatPanel } = await import('../src/components/projects/project-portal-csat-panel.tsx');
const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const VALID_TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const MILESTONE_1 = '00000000-0000-4000-8000-000000000201';
const MILESTONE_2 = '00000000-0000-4000-8000-000000000202';
const BANK_1 = '00000000-0000-4000-8000-000000000301';
const BANK_2 = '00000000-0000-4000-8000-000000000302';
const ENTITY_1 = '00000000-0000-4000-8000-000000000401';
const CSAT_1 = '00000000-0000-4000-8000-000000000501';
const CSAT_2 = '00000000-0000-4000-8000-000000000502';

const domHarness = createScopedDomHarness(() => {
  rpcControls.currentOrg = 'demo-org';
  rpcControls.toastCalls.length = 0;
  rpcControls.linkUpdateCalls.length = 0;
  rpcControls.csatResolveCalls.length = 0;
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDownNode(node: FakeDomNode, key: string): void {
  node.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function renderSsr(locale: 'vi' | 'en', node: React.ReactElement): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function mountNode(
  node: React.ReactElement,
  locale: 'vi' | 'en' = 'vi',
): { container: FakeDomNode; unmount: () => Promise<void> } {
  domHarness.installScopedDom();
  const container = document.createElement('div') as unknown as FakeDomNode;
  document.body.appendChild(container as unknown as Node);
  const root = createRoot(container as unknown as Element);
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      await domHarness.teardownScopedDom();
    },
  };
}

function makePaymentStrip(overrides?: Partial<ProjectPortalPublicPaymentStrip>): ProjectPortalPublicPaymentStrip {
  return {
    currency: 'VND',
    totalBilledAmount: '25000000.00',
    totalCollectedAmount: '10000000.00',
    totalRemainingAmount: '15000000.00',
    bankAccount: {
      bankCode: 'VCB',
      bankName: 'Vietcombank',
      accountNumber: '0011001234567',
      vietQrSupported: true,
    },
    milestones: [
      {
        milestoneId: MILESTONE_1,
        name: 'Đợt 1 - Thiết kế',
        dueOn: '2026-12-30',
        billingStatus: 'partially_collected',
        currency: 'VND',
        billedAmount: '25000000.00',
        collectedAmount: '10000000.00',
        remainingAmount: '15000000.00',
        invoiceRef: 'HD-2026-001',
        paymentUrl: 'https://pay.ludy.vn/checkout/hd-2026-001',
        paymentIntent: null,
        vietQrPayload: '00020101021238570010A00000072701270006970436011300110012345670208QRIBFTTA53037045408150000005802VN62150811HD-2026-0016304ABCD',
        vietQrMemo: 'HD-2026-001',
      },
      {
        milestoneId: MILESTONE_2,
        name: 'Đợt 2 - USD',
        dueOn: '2027-01-15',
        billingStatus: 'invoiced',
        currency: 'USD',
        billedAmount: '1200.50',
        collectedAmount: '0.00',
        remainingAmount: '1200.50',
        invoiceRef: 'INV-USD-2',
        paymentUrl: 'javascript:alert(1)',
        paymentIntent: null,
        vietQrPayload: null,
        vietQrMemo: 'INV-USD-2',
      },
    ],
    ...overrides,
  };
}

function makeRetainerStatement(
  overrides?: Partial<ProjectPortalPublicRetainerStatement>,
): ProjectPortalPublicRetainerStatement {
  return {
    cadence: 'monthly',
    hoursCap: '40.00',
    rolloverMode: 'carry_unused',
    rolloverCapHours: '10.00',
    renewalOn: '2027-01-31',
    daysUntilRenewal: 5,
    renewalStatus: 'urgent_7',
    cycles: [
      {
        milestoneId: MILESTONE_1,
        name: 'Tháng 12/2026',
        periodKey: '2026-12',
        startOn: '2026-12-01',
        endOn: '2026-12-31',
        hoursCap: '40.00',
        carryInHours: '5.00',
        effectiveCapHours: '45.00',
        billableMinutes: 2280,
        usedBillableHours: '38.00',
        remainingHours: '7.00',
        overageHours: '0.00',
        burnPct: '84.4',
        burnStatus: 'warning_80',
        billingStatus: 'invoiced',
      },
      {
        milestoneId: MILESTONE_2,
        name: 'Tháng 11/2026',
        periodKey: '2026-11',
        startOn: '2026-11-01',
        endOn: '2026-11-30',
        hoursCap: '40.00',
        carryInHours: '0.00',
        effectiveCapHours: '40.00',
        billableMinutes: 2100,
        usedBillableHours: '35.00',
        remainingHours: '5.00',
        overageHours: '0.00',
        burnPct: '87.5',
        burnStatus: 'warning_80',
        billingStatus: 'collected',
      },
    ],
    ...overrides,
  };
}

function makePublicView(overrides?: Partial<Extract<ProjectPortalPublicView, { requiresEmailOtp: false }>>): Extract<ProjectPortalPublicView, { requiresEmailOtp: false }> {
  return {
    requiresEmailOtp: false,
    org: 'Studio Sáng Tạo',
    brand: null,
    portalLabel: 'Acme Retainer Portal',
    expiresAt: '2027-03-31T00:00:00.000Z',
    showDueDate: true,
    allowClientFeedback: false,
    tasks: [],
    updates: [],
    feedback: [],
    milestones: [
      {
        id: MILESTONE_1,
        name: 'Đợt 1 - Thiết kế',
        targetDate: '2026-12-30',
        status: 'open',
        totalTasks: 4,
        doneTasks: 3,
        progressPct: 75,
      },
    ],
    paymentStrip: null,
    retainerStatement: null,
    csat: null,
    ...overrides,
  };
}

function makeAdminLink(overrides?: Partial<ProjectPortalLinkItem>): ProjectPortalLinkItem {
  return {
    id: LINK_1,
    projectId: PROJECT_1,
    label: 'Cổng khách hàng Acme',
    state: 'live',
    expiresAt: '2027-03-31T00:00:00.000Z',
    revokedAt: null,
    showDueDate: true,
    allowClientFeedback: true,
    showPaymentStrip: false,
    paymentBankAccountId: null,
    showRetainerStatement: false,
    allowHandoverCsat: true,
    allowedEmails: null,
    brand: null,
    wikiNotebookId: null,
    createdBy: '00000000-0000-4000-8000-000000000901',
    createdByName: 'Minh Quân',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    canManage: true,
    tasks: [],
    updates: [],
    feedback: [],
    approvalSummary: { total: 0, approved: 0, changesRequested: 0, pending: 0 },
    ...overrides,
  };
}

function makeAdminCsatItem(overrides?: Partial<ProjectPortalCsatItem>): ProjectPortalCsatItem {
  return {
    id: CSAT_1,
    projectId: PROJECT_1,
    portalLinkId: LINK_1,
    targetKind: 'project',
    targetId: PROJECT_1,
    rating: 2,
    authorName: 'Chị Lan Anh',
    note: 'Cần bổ sung hướng dẫn sử dụng chi tiết hơn.',
    allowTestimonialUse: false,
    tainted: true,
    recoveryStatus: 'needs_recovery',
    recoveryNote: null,
    resolvedBy: null,
    resolvedByName: null,
    resolvedAt: null,
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
}

function makeAdminCsatData(overrides?: Partial<ProjectPortalCsatListResult>): ProjectPortalCsatListResult {
  const ratings = overrides?.ratings ?? [
    makeAdminCsatItem(),
    makeAdminCsatItem({
      id: CSAT_2,
      targetKind: 'milestone',
      targetId: MILESTONE_1,
      rating: 5,
      authorName: 'Anh Hải',
      note: 'Bàn giao đúng hạn và rất rõ ràng!',
      allowTestimonialUse: true,
      recoveryStatus: 'none',
    }),
  ];
  return {
    projectId: PROJECT_1,
    canManage: true,
    summary: {
      totalCount: ratings.length,
      averageRating: '3.50',
      needsRecoveryCount: ratings.filter((r) => r.recoveryStatus === 'needs_recovery').length,
      acknowledgedCount: ratings.filter((r) => r.recoveryStatus === 'acknowledged').length,
      resolvedCount: ratings.filter((r) => r.recoveryStatus === 'resolved').length,
      testimonialOptInCount: ratings.filter((r) => r.allowTestimonialUse && r.rating >= 4).length,
    },
    ratings,
    ...overrides,
  };
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('Wave 35A Slice 2: Portal cash/retainer/CSAT helpers (#10870)', () => {
  it('sanitizes https:// payment URLs and formats canonical copy amounts with decimal.js', () => {
    expect(safePortalHttpsUrl('https://pay.ludy.vn/inv/1?x=1')).toBe('https://pay.ludy.vn/inv/1?x=1');
    expect(safePortalHttpsUrl('http://pay.ludy.vn/inv/1')).toBeNull();
    expect(safePortalHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(safePortalHttpsUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safePortalHttpsUrl('/demo-org/projects')).toBeNull();
    expect(safePortalHttpsUrl(null)).toBeNull();

    expect(canonicalPortalCopyAmount('15000000.00', 'VND')).toBe('15000000');
    expect(canonicalPortalCopyAmount('15000000.6', 'VND')).toBe('15000001');
    expect(canonicalPortalCopyAmount('1200.5', 'USD')).toBe('1200.50');
    expect(canonicalPortalCopyAmount('0.00', 'VND')).toBe('0');
    expect(canonicalPortalCopyAmount('-500', 'VND')).toBe('0');
    expect(canonicalPortalCopyAmount('not-a-number', 'VND')).toBe('0');
  });

  it('submits CSAT with x-portal-token header only and strips testimonial consent on rating <= 3', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const createdRating: ProjectPortalPublicCsatRating = {
      id: CSAT_1,
      targetKind: 'project',
      targetId: PROJECT_1,
      rating: 3,
      authorName: 'Lan Anh',
      note: 'Ổn nhưng chậm 2 ngày',
      allowTestimonialUse: false,
      tainted: true,
      createdAt: '2026-12-20T09:00:00.000Z',
    };

    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ rating: createdRating }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const res = await submitProjectPortalCsat(
      {
        token: VALID_TOKEN,
        targetKind: 'project',
        targetId: PROJECT_1,
        rating: 3,
        authorName: '  Lan Anh ',
        note: '  Ổn nhưng chậm 2 ngày  ',
        allowTestimonialUse: true,
        sessionToken: 'otp-session-123',
      },
      okFetch,
    );

    expect(res).toEqual({ kind: 'ok', rating: createdRating });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.ludy.test/api/projects/portal/csat');
    expect(calls[0]!.url).not.toContain(VALID_TOKEN);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers[PORTAL_TOKEN_HEADER]).toBe(VALID_TOKEN);
    expect(headers[PORTAL_SESSION_HEADER]).toBe('otp-session-123');
    expect(calls[0]!.init?.referrerPolicy).toBe('no-referrer');
    const body = JSON.parse(String(calls[0]!.init?.body)) as Record<string, unknown>;
    expect(body.allowTestimonialUse).toBe(false);
    expect(body.rating).toBe(3);

    const conflictFetch = (async () =>
      new Response(JSON.stringify({ code: 'CSAT_ALREADY_SUBMITTED' }), { status: 409 })) as typeof fetch;
    expect(
      await submitProjectPortalCsat(
        { token: VALID_TOKEN, targetKind: 'project', targetId: PROJECT_1, rating: 5, authorName: 'A' },
        conflictFetch,
      ),
    ).toMatchObject({ kind: 'alreadySubmitted' });

    const limitFetch = (async () =>
      new Response(JSON.stringify({ code: 'CSAT_LIMIT_REACHED' }), { status: 422 })) as typeof fetch;
    expect(
      await submitProjectPortalCsat(
        { token: VALID_TOKEN, targetKind: 'project', targetId: PROJECT_1, rating: 5, authorName: 'A' },
        limitFetch,
      ),
    ).toMatchObject({ kind: 'limitReached' });

    const rateFetch = (async () => new Response('', { status: 429 })) as typeof fetch;
    expect(
      await submitProjectPortalCsat(
        { token: VALID_TOKEN, targetKind: 'project', targetId: PROJECT_1, rating: 5, authorName: 'A' },
        rateFetch,
      ),
    ).toEqual({ kind: 'rateLimited' });
  });
});

describe('Wave 35A Slice 2: Public Portal opt-in cards (VietQR, Retainer, CSAT)', () => {
  it('hides payment strip, retainer statement, and CSAT cards when opted out', () => {
    const html = renderSsr('vi', <PublicPortalView state={{ kind: 'ok', view: makePublicView() }} token={VALID_TOKEN} />);
    expect(html).not.toContain('data-testid="portal-payment-strip-section"');
    expect(html).not.toContain('data-testid="portal-retainer-statement-section"');
    expect(html).not.toContain('data-testid="portal-handover-csat-section"');
  });

  it('renders offline SVG VietQR, safe https:// link only, zero /$slug/* links, and copies canonical VND amount with aria-live', async () => {
    const strip = makePaymentStrip();
    const html = renderSsr(
      'vi',
      <PublicPortalView
        state={{ kind: 'ok', view: makePublicView({ paymentStrip: strip }) }}
        token={VALID_TOKEN}
      />,
    );
    expect(html).toContain('data-testid="portal-payment-strip-section"');
    expect(html).toContain(`data-testid="portal-payment-qr-${MILESTONE_1}"`);
    expect(html).toContain('role="img"');
    expect(html).toContain('<path ');
    expect(html).toContain('href="https://pay.ludy.vn/checkout/hd-2026-001"');
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).not.toContain('/demo-org/');
    expect(html).not.toContain('data-testid="portal-payment-qr-' + MILESTONE_2 + '"');

    const copied: string[] = [];
    const mounted = mountNode(
      <PortalPaymentStripCard
        paymentStrip={strip}
        copyImpl={async (value) => {
          copied.push(value);
          return true;
        }}
      />,
    );

    const copyAccountBtn = findByTestId(mounted.container, `portal-payment-copy-account-${MILESTONE_1}`);
    const copyMemoBtn = findByTestId(mounted.container, `portal-payment-copy-memo-${MILESTONE_1}`);
    const copyAmountBtn = findByTestId(mounted.container, `portal-payment-copy-amount-${MILESTONE_1}`);
    expect(copyAccountBtn).not.toBeNull();
    expect(copyMemoBtn).not.toBeNull();
    expect(copyAmountBtn).not.toBeNull();

    await act(async () => {
      clickNode(copyAccountBtn!);
    });
    await act(async () => {
      clickNode(copyMemoBtn!);
    });
    await act(async () => {
      clickNode(copyAmountBtn!);
    });

    expect(copied).toEqual(['0011001234567', 'HD-2026-001', '15000000']);
    const liveStatus = findByTestId(mounted.container, 'portal-payment-copy-live');
    expect(liveStatus?.getAttribute('aria-live')).toBe('polite');
    expect(liveStatus?.textContent).toContain('Đã sao chép số tiền');

    await mounted.unmount();
  });

  it('ignores stale paymentIntent.qrData on partial intents and falls back to remaining-balance vietQrPayload', () => {
    const baseStrip = makePaymentStrip();
    const firstMilestone = baseStrip.milestones[0]!;
    const remainingPayload = firstMilestone.vietQrPayload!;
    const staleFullQr = '000201010212STALEFULLAMOUNT25000000QR';
    const pendingFullQr = '000201010212PENDINGFULLAMOUNT25000000QR';

    const remainingQr = safeQrSvgPath(remainingPayload);
    const staleQr = safeQrSvgPath(staleFullQr);
    const pendingQr = safeQrSvgPath(pendingFullQr);
    expect(remainingQr.ok).toBe(true);
    expect(staleQr.ok).toBe(true);
    expect(pendingQr.ok).toBe(true);
    if (!remainingQr.ok || !staleQr.ok || !pendingQr.ok) {
      throw new Error('expected valid QR SVG paths');
    }
    expect(remainingQr.d).not.toBe(staleQr.d);

    const partialStrip = makePaymentStrip({
      milestones: [
        {
          ...firstMilestone,
          paymentIntent: {
            status: 'partial',
            amount: '25000000.00',
            paidAmount: '10000000.00',
            currency: 'VND',
            paymentUrl: 'https://pay.ludy.vn/checkout/hd-2026-001',
            qrData: staleFullQr,
            virtualAccountNumber: '9638881234',
            bankCode: 'VCB',
            expiresAt: null,
          },
        },
      ],
    });
    const partialHtml = renderSsr('vi', <PortalPaymentStripCard paymentStrip={partialStrip} />);
    expect(partialHtml).toContain(`d="${remainingQr.d}"`);
    expect(partialHtml).not.toContain(`d="${staleQr.d}"`);

    const pendingStrip = makePaymentStrip({
      milestones: [
        {
          ...firstMilestone,
          billingStatus: 'invoiced',
          collectedAmount: '0.00',
          remainingAmount: '25000000.00',
          paymentIntent: {
            status: 'pending',
            amount: '25000000.00',
            paidAmount: '0.00',
            currency: 'VND',
            paymentUrl: 'https://pay.ludy.vn/checkout/hd-2026-001',
            qrData: pendingFullQr,
            virtualAccountNumber: '9638881234',
            bankCode: 'VCB',
            expiresAt: null,
          },
        },
      ],
    });
    const pendingHtml = renderSsr('vi', <PortalPaymentStripCard paymentStrip={pendingStrip} />);
    expect(pendingHtml).toContain(`d="${pendingQr.d}"`);
  });

  it('renders client-safe retainer statement and toggles past cycles history table', async () => {
    const statement = makeRetainerStatement();
    const html = renderSsr('vi', <PortalRetainerStatementCard retainerStatement={statement} />);
    expect(html).toContain('data-testid="portal-retainer-statement-section"');
    expect(html).toContain('38.00 giờ');
    expect(html).toContain('45.00 giờ');
    expect(html).toContain('5.00 giờ');
    expect(html).not.toContain('costRate');
    expect(html).not.toContain('grossMargin');

    const mounted = mountNode(<PortalRetainerStatementCard retainerStatement={statement} />);
    const toggleBtn = findByTestId(mounted.container, 'portal-retainer-history-toggle');
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(findByTestId(mounted.container, 'portal-retainer-history-table')).toBeNull();

    await act(async () => {
      clickNode(toggleBtn!);
    });

    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    const historyTable = findByTestId(mounted.container, 'portal-retainer-history-table');
    expect(historyTable).not.toBeNull();
    expect(historyTable?.textContent).toContain('2026-11');

    await mounted.unmount();

    // Pre-created future cycle must not replace the active cycle as "current".
    const withFutureCycle = makeRetainerStatement({
      cycles: [
        {
          milestoneId: '00000000-0000-4000-8000-000000000299',
          name: 'Tháng 01/2099',
          periodKey: '2099-01',
          startOn: '2099-01-01',
          endOn: '2099-01-31',
          hoursCap: '40.00',
          carryInHours: '0.00',
          effectiveCapHours: '40.00',
          billableMinutes: 0,
          usedBillableHours: '0.00',
          remainingHours: '40.00',
          overageHours: '0.00',
          burnPct: '0.0',
          burnStatus: 'healthy',
          billingStatus: 'none',
        },
        ...statement.cycles,
      ],
    });
    const futureHtml = renderSsr('vi', <PortalRetainerStatementCard retainerStatement={withFutureCycle} />);
    expect(futureHtml).toContain('38.00 giờ');
    expect(futureHtml).toContain('45.00 giờ');
  });

  it('supports keyboard 1-5 star radiogroup, gates testimonial consent to rating >= 4, and submits read-only CSAT', async () => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown>; tokenHeader: string }> = [];
    const submitted: ProjectPortalPublicCsatRating[] = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      fetchCalls.push({
        url: String(input),
        body,
        tokenHeader: headers[PORTAL_TOKEN_HEADER] ?? '',
      });
      return new Response(
        JSON.stringify({
          rating: {
            id: CSAT_1,
            targetKind: body.targetKind,
            targetId: body.targetId,
            rating: body.rating,
            authorName: body.authorName,
            note: body.note ?? null,
            allowTestimonialUse: body.allowTestimonialUse === true && Number(body.rating) >= 4,
            tainted: true,
            createdAt: '2026-12-20T09:30:00.000Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const mounted = mountNode(
      <PortalHandoverCsatCard
        csat={{
          projectId: PROJECT_1,
          maxRatings: 50,
          publishedHandoverPacks: [],
          ratings: [],
        }}
        milestones={[]}
        token={VALID_TOKEN}
        onSubmitted={(r) => submitted.push(r)}
        doFetch={mockFetch}
      />,
    );

    const starGroup = findByTestId(mounted.container, 'portal-csat-radiogroup');
    expect(starGroup?.getAttribute('role')).toBe('radiogroup');

    const star1 = findByTestId(mounted.container, 'portal-csat-star-1')!;
    const star5 = findByTestId(mounted.container, 'portal-csat-star-5')!;
    expect(star1.getAttribute('role')).toBe('radio');
    expect(star1.getAttribute('class') ?? '').toContain('min-h-11');
    expect(star1.getAttribute('class') ?? '').toContain('min-w-11');

    // Keyboard End selects 5 stars -> testimonial consent checkbox becomes visible.
    await act(async () => {
      keyDownNode(star1, 'End');
    });
    expect(star5.getAttribute('aria-checked')).toBe('true');
    expect(findByTestId(mounted.container, 'portal-csat-testimonial-consent')).not.toBeNull();

    // Keyboard ArrowLeft three times (5 -> 4 -> 3 -> 2) hides testimonial consent checkbox.
    await act(async () => {
      keyDownNode(star5, 'ArrowLeft');
    });
    await act(async () => {
      keyDownNode(findByTestId(mounted.container, 'portal-csat-star-4')!, 'ArrowLeft');
    });
    await act(async () => {
      keyDownNode(findByTestId(mounted.container, 'portal-csat-star-3')!, 'ArrowLeft');
    });
    expect(findByTestId(mounted.container, 'portal-csat-star-2')?.getAttribute('aria-checked')).toBe('true');
    expect(findByTestId(mounted.container, 'portal-csat-testimonial-consent')).toBeNull();

    const authorInput = findByTestId(mounted.container, 'portal-csat-author-input')!;
    const noteInput = findByTestId(mounted.container, 'portal-csat-note-input')!;
    const form = findByTestId(mounted.container, 'portal-csat-form')!;

    await act(async () => {
      setInputValue(authorInput, 'Chị Lan Anh');
      setInputValue(noteInput, 'Cần hỗ trợ hướng dẫn thêm.');
    });

    await act(async () => {
      submitForm(form);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.tokenHeader).toBe(VALID_TOKEN);
    expect(fetchCalls[0]!.body).toMatchObject({
      targetKind: 'project',
      targetId: PROJECT_1,
      rating: 2,
      authorName: 'Chị Lan Anh',
      note: 'Cần hỗ trợ hướng dẫn thêm.',
      allowTestimonialUse: false,
    });
    expect(submitted).toHaveLength(1);
    expect(findByTestId(mounted.container, 'portal-csat-all-rated')).not.toBeNull();
    expect(findByTestId(mounted.container, `portal-csat-rating-${CSAT_1}`)).not.toBeNull();

    await mounted.unmount();
  });
});

describe('Wave 35A Slice 2: Internal Portal Settings & CSAT Recovery Panel', () => {
  it('hides bank picker & disables payment strip for non-admins, enables them for org admins, and gates retainer toggle to retainer projects', () => {
    const linkData: ProjectPortalLinkListResult = {
      projectId: PROJECT_1,
      canWrite: true,
      canManage: true,
      clientTitleRequiredTaskIds: [],
      links: [makeAdminLink()],
    };
    const bankOptions: ProjectPortalPaymentBankOptionsResult = {
      projectId: PROJECT_1,
      financeAvailable: true,
      banks: [
        {
          id: BANK_1,
          bankAccount: '1121-VCB',
          accountNumber: '0011001234567',
          bankCode: 'VCB',
          bankName: 'Vietcombank',
          legalEntityId: ENTITY_1,
          vietQrSupported: true,
        },
        {
          id: BANK_2,
          bankAccount: '1121-NOBIN',
          accountNumber: '99887766',
          bankCode: null,
          bankName: 'Ngân hàng nội bộ',
          legalEntityId: ENTITY_1,
          vietQrSupported: false,
        },
      ],
    };

    // 1) Non-admin on fixed_fee project: bank picker absent, admin-only hint shown, retainer toggle absent.
    const nonAdminHtml = renderSsr(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={linkData}
        isPending={false}
        error={null}
        tasks={[]}
        isOrgAdmin={false}
        projectBillingMode="fixed_fee"
        initialCsatData={makeAdminCsatData()}
      />,
    );
    expect(nonAdminHtml).toContain('data-testid="portal-payment-admin-only-hint"');
    expect(nonAdminHtml).not.toContain('data-testid="portal-payment-bank-select"');
    expect(nonAdminHtml).not.toContain('data-testid="portal-show-retainer-statement-toggle"');
    expect(nonAdminHtml).toContain('data-testid="portal-allow-handover-csat-toggle"');

    // 2) Org admin on retainer project: bank select present, retainer toggle present, CSAT panel mounted.
    const adminHtml = renderSsr(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={linkData}
        isPending={false}
        error={null}
        tasks={[]}
        isOrgAdmin={true}
        projectBillingMode="retainer"
        paymentBankOptions={bankOptions}
        initialCsatData={makeAdminCsatData()}
      />,
    );
    expect(adminHtml).toContain('data-testid="portal-payment-bank-select"');
    expect(adminHtml).toContain('Vietcombank - 0011001234567');
    expect(adminHtml).toContain('data-testid="portal-show-retainer-statement-toggle"');
    expect(adminHtml).toContain('data-testid="portal-csat-panel"');
    expect(adminHtml).not.toContain('data-testid="portal-payment-admin-only-hint"');

    // 3) Finance OFF hint & empty VietQR bank hint for admins.
    const financeOffHtml = renderSsr(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={linkData}
        isPending={false}
        error={null}
        tasks={[]}
        isOrgAdmin={true}
        projectBillingMode="fixed_fee"
        paymentBankOptions={{ projectId: PROJECT_1, financeAvailable: false, banks: [] }}
        initialCsatData={makeAdminCsatData()}
      />,
    );
    expect(financeOffHtml).toContain('data-testid="portal-payment-finance-off-hint"');
  });

  it('displays CSAT tainted badge, filters recovery queue, and resolves with optional recoveryNote', async () => {
    const csatData = makeAdminCsatData();
    const mounted = mountNode(
      <ProjectPortalCsatPanel
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        canManageLink={true}
        initialData={csatData}
      />,
    );

    expect(findByTestId(mounted.container, `portal-csat-tainted-badge-${CSAT_1}`)).not.toBeNull();
    expect(findByTestId(mounted.container, `portal-csat-testimonial-badge-${CSAT_2}`)).not.toBeNull();
    expect(findByTestId(mounted.container, `portal-csat-testimonial-badge-${CSAT_1}`)).toBeNull();

    // Filter to needs_recovery -> hides 5-star CSAT_2, keeps 2-star CSAT_1.
    await act(async () => {
      clickNode(findByTestId(mounted.container, 'portal-csat-filter-needs_recovery')!);
    });
    expect(findByTestId(mounted.container, `portal-csat-item-${CSAT_1}`)).not.toBeNull();
    expect(findByTestId(mounted.container, `portal-csat-item-${CSAT_2}`)).toBeNull();

    const noteInput = findByTestId(mounted.container, `portal-csat-recovery-note-input-${CSAT_1}`)!;
    await act(async () => {
      setInputValue(noteInput, 'Đã gọi khách chốt bổ sung tài liệu hướng dẫn.');
    });

    await act(async () => {
      clickNode(findByTestId(mounted.container, `portal-csat-resolve-btn-${CSAT_1}`)!);
    });

    expect(rpcControls.csatResolveCalls).toEqual([
      {
        projectId: PROJECT_1,
        ratingId: CSAT_1,
        status: 'resolved',
        idempotencyKey: expect.any(String),
        recoveryNote: 'Đã gọi khách chốt bổ sung tài liệu hướng dẫn.',
      },
    ]);

    await mounted.unmount();

    // Clearing an existing recoveryNote explicitly sends recoveryNote: null.
    rpcControls.csatResolveCalls.length = 0;
    const clearMounted = mountNode(
      <ProjectPortalCsatPanel
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        canManageLink={true}
        initialData={makeAdminCsatData({
          ratings: [
            makeAdminCsatItem({
              recoveryStatus: 'acknowledged',
              recoveryNote: 'Ghi chú cũ cần xóa',
            }),
          ],
        })}
      />,
    );
    await act(async () => {
      setInputValue(findByTestId(clearMounted.container, `portal-csat-recovery-note-input-${CSAT_1}`)!, '   ');
    });
    await act(async () => {
      clickNode(findByTestId(clearMounted.container, `portal-csat-resolve-btn-${CSAT_1}`)!);
    });
    expect(rpcControls.csatResolveCalls).toEqual([
      {
        projectId: PROJECT_1,
        ratingId: CSAT_1,
        status: 'resolved',
        idempotencyKey: expect.any(String),
        recoveryNote: null,
      },
    ]);
    await clearMounted.unmount();

    // Non-manager view hides action buttons and shows read-only hint.
    const readOnlyHtml = renderSsr(
      'vi',
      <ProjectPortalCsatPanel
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        canManageLink={false}
        initialData={makeAdminCsatData({ canManage: false })}
      />,
    );
    expect(readOnlyHtml).toContain('data-testid="portal-csat-readonly-hint"');
    expect(readOnlyHtml).not.toContain(`data-testid="portal-csat-resolve-btn-${CSAT_1}"`);
  });
});
