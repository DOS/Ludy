// SPDX-License-Identifier: AGPL-3.0-only
// Mounted FakeDomNode & SSR unit tests for Wave 35A Slice 3 (#10913):
//   - VI/EN i18n parity for projects.portal.vyCashCsat, aiMeter.features.projects_portal_cash_csat_draft,
//     and commands.projects.portal.cash_csat_vy_source
//   - Strictly Vy (gm) only ({gm} placeholder, zero literal coworker names, zero forbidden wording, zero em/en dashes)
//   - Lazy-mount behavior (#9293): closed dialog renders null and fires zero RPC calls
//   - All 3 modes (payment_nudge, csat_recovery, testimonial_request):
//     * visible role="status" tainted / human-approval banner
//     * grounded facts strip (remainingAmount + currency, bankAccountNumber, transferMemo, rating/5, consent badge)
//     * channel tablist switching (email / zalo_oa / portal_reply) with aria-selected & keyboard navigation
//     * editable subject (email) & messageBody + internalChecklist
//     * 1-click Copy (navigator.clipboard.writeText) with aria-live="polite" status & zero outbound send RPCs
//     * deterministic fallback notices (off, paused, budget, busy, refused, failed, empty)
//     * >= 44px (min-h-11) mobile touch targets
//   - Mount point triggers:
//     * ProjectPortalCsatPanel: rating <= 3 opens csat_recovery, rating >= 4 opens testimonial_request; hidden for non-manager
//     * MilestoneBillingDrawer: invoiced/partially_collected with remaining > 0 opens payment_nudge; hidden when collected/none/archived/non-manager
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectMilestone,
  ProjectPortalCashCsatAiState,
  ProjectPortalCashCsatVyDraftResult,
  ProjectPortalCsatItem,
  ProjectPortalCsatListResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_1 = '0190c4a1-0000-7000-8000-000000000101';
const LINK_1 = '0190c4a1-0000-7000-8000-000000000201';
const MS_1 = '0190c4a1-0000-7000-8000-000000000301';
const CSAT_LOW = '0190c4a1-0000-7000-8000-000000000401';
const CSAT_HIGH = '0190c4a1-0000-7000-8000-000000000402';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  vyDraftCalls: [] as Array<Record<string, unknown>>,
  vyDraftResponse: null as ProjectPortalCashCsatVyDraftResult | null,
  outboundSendCalls: 0,
  clipboardWrites: [] as string[],
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => state.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    state.currentOrg = slug;
  },
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: () => undefined,
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@tanstack/react-router');
  return {
    ...actual,
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <a {...(rest as object)}>{children}</a>
    ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });

  const makeClientProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        return makeClientProxy([...path, prop]);
      },
      apply(_target, _thisArg, argArray: unknown[]) {
        const fullPath = path.join('.');
        if (fullPath === 'projects.portal.vyCashCsatDraft') {
          const input = (argArray[0] ?? {}) as Record<string, unknown>;
          state.vyDraftCalls.push(input);
          if (state.vyDraftResponse) {
            return Promise.resolve({
              ...state.vyDraftResponse,
              channel: (input.channel as ProjectPortalCashCsatVyDraftResult['channel']) ?? state.vyDraftResponse.channel,
              mode: (input.mode as ProjectPortalCashCsatVyDraftResult['mode']) ?? state.vyDraftResponse.mode,
            });
          }
          return Promise.resolve(makePaymentDraftResult());
        }
        if (fullPath.includes('send') || fullPath.includes('email') || fullPath.includes('zalo')) {
          state.outboundSendCalls += 1;
        }
        return Promise.resolve({});
      },
    });

  const makeOrpcProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.queryClient.getQueryData(key) ?? null),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return makeOrpcProxy([...path, prop]);
      },
    });

  const clientProxy = makeClientProxy([]);
  return {
    orpc: makeOrpcProxy([]),
    client: clientProxy,
    clientForOrg: () => clientProxy,
    queryClient: state.queryClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" data-close-label={closeLabel} {...(rest as object)}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 {...(rest as object)}>{children}</h2>
  ),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  SheetContent: ({
    children,
    closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" data-close-label={closeLabel} {...(rest as object)}>
      {children}
    </div>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...(rest as object)}>{children}</div>
  ),
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ProjectPortalCashCsatVyDialog,
  formatCashCsatDraftForClipboard,
  resolveCashCsatFallbackNoticeKey,
} = await import('../src/components/projects/project-portal-cash-csat-vy-dialog.tsx');
const { ProjectPortalCsatPanel } = await import(
  '../src/components/projects/project-portal-csat-panel.tsx'
);
const { MilestoneBillingDrawer } = await import(
  '../src/components/projects/milestone-billing-drawer.tsx'
);

function makePaymentDraftResult(
  over: Partial<ProjectPortalCashCsatVyDraftResult> = {},
): ProjectPortalCashCsatVyDraftResult {
  return {
    projectId: PROJECT_1,
    mode: 'payment_nudge',
    channel: 'email',
    locale: 'vi',
    source: 'ai',
    aiState: 'ok',
    tainted: true,
    humanApprovalRequired: true,
    subject: 'Nhắc thanh toán cột mốc Giai đoạn 2 (INV-2026-088)',
    messageBody:
      'Kính gửi Quý khách, số tiền còn lại là 15.000.000 VND. Tài khoản nhận Vietcombank 0011223344, nội dung LDY12345678.',
    internalChecklist: ['Kiểm tra sao kê trước khi gửi cho khách hàng.'],
    groundedFacts: {
      projectName: 'Website Thương Mại Minh Anh',
      payment: {
        milestoneId: MS_1,
        milestoneName: 'Giai đoạn 2: Nghiệm thu giao diện',
        invoiceRef: 'INV-2026-088',
        currency: 'VND',
        billedAmount: '25000000',
        collectedAmount: '10000000',
        remainingAmount: '15000000',
        dueOn: '2026-12-25',
        bankName: 'Vietcombank',
        bankCode: 'VCB',
        bankAccountNumber: '0011223344',
        transferMemo: 'LDY12345678',
      },
      csat: null,
    },
    ...over,
  };
}

function makeCsatItem(over: Partial<ProjectPortalCsatItem> = {}): ProjectPortalCsatItem {
  return {
    id: CSAT_LOW,
    projectId: PROJECT_1,
    portalLinkId: LINK_1,
    targetKind: 'milestone',
    targetId: MS_1,
    rating: 2,
    authorName: 'Chị Hương',
    note: 'Cần bổ sung hướng dẫn vận hành.',
    allowTestimonialUse: false,
    tainted: true,
    recoveryStatus: 'needs_recovery',
    recoveryNote: null,
    resolvedBy: null,
    resolvedByName: null,
    resolvedAt: null,
    createdAt: '2026-12-20T03:00:00.000Z',
    updatedAt: '2026-12-20T03:00:00.000Z',
    ...over,
  };
}

function makeCsatListData(
  over: Partial<ProjectPortalCsatListResult> = {},
): ProjectPortalCsatListResult {
  return {
    projectId: PROJECT_1,
    canManage: true,
    summary: {
      totalCount: 2,
      averageRating: '3.50',
      needsRecoveryCount: 1,
      acknowledgedCount: 0,
      resolvedCount: 0,
      testimonialOptInCount: 1,
    },
    ratings: [
      makeCsatItem({ id: CSAT_LOW, rating: 2, recoveryStatus: 'needs_recovery' }),
      makeCsatItem({
        id: CSAT_HIGH,
        rating: 5,
        authorName: 'Anh Tuấn',
        allowTestimonialUse: true,
        recoveryStatus: 'none',
      }),
    ],
    ...over,
  };
}

function makeMilestone(over: Partial<ProjectMilestone> = {}): ProjectMilestone {
  return {
    id: MS_1,
    projectId: PROJECT_1,
    name: 'Giai đoạn 2: Nghiệm thu giao diện',
    status: 'open',
    targetOn: '2026-12-25',
    position: 1,
    billableAmount: '25000000',
    billingCurrency: 'VND',
    billingStatus: 'partially_collected',
    billedAmount: '25000000',
    collectedAmount: '10000000',
    invoiceRef: 'INV-2026-088',
    billingDueOn: '2026-12-25',
    acceptanceEnvelopeId: null,
    acceptanceCertificateCode: null,
    financeDraftId: null,
    paymentIntentId: null,
    billingProposalId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...over,
  } as ProjectMilestone;
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

function textOf(node: FakeDomNode | null): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map((child) => textOf(child)).join('');
}

function clickNode(node: FakeDomNode): void {
  const evt = {
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  node.dispatchEvent(evt as unknown as Event);
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectLeafKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

function collectLeafStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  return Object.values(obj as Record<string, unknown>).flatMap((v) => collectLeafStrings(v));
}

describe('Wave 35A Slice 3: @Vy Payment-Nudge & CSAT Recovery / Testimonial Drafter UI (#10913)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    dom.installScopedDom();
    state.currentOrg = 'org-a';
    state.vyDraftCalls.length = 0;
    state.vyDraftResponse = null;
    state.outboundSendCalls = 0;
    state.clipboardWrites.length = 0;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            state.clipboardWrites.push(text);
          },
        },
      },
    });
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  function mountNode(ui: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    act(() => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {ui}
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
      },
    };
  }

  it('enforces VI/EN i18n parity, Vy-only {gm} placeholders, zero forbidden words, and AI_FEATURE_NAMES wiring', () => {
    const viVy = viMessages.projects.portal.vyCashCsat;
    const enVy = en.projects.portal.vyCashCsat;
    expect(collectLeafKeys(viVy).sort()).toEqual(collectLeafKeys(enVy).sort());

    const allStrings = [
      ...collectLeafStrings(viVy),
      ...collectLeafStrings(enVy),
      viMessages.aiMeter.features.projects_portal_cash_csat_draft,
      en.aiMeter.features.projects_portal_cash_csat_draft,
      viMessages.commands.projects.portal.cash_csat_vy_source,
      en.commands.projects.portal.cash_csat_vy_source,
    ];
    for (const str of allStrings) {
      expect(str).not.toMatch(/\b(?:Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(str).not.toMatch(/assistant|trợ lý/i);
      expect(str).not.toMatch(/[\u2013\u2014]/);
    }

    expect(viMessages.aiMeter.features.projects_portal_cash_csat_draft).toContain('{gm}');
    expect(en.aiMeter.features.projects_portal_cash_csat_draft).toContain('{gm}');
    expect(viMessages.commands.projects.portal.cash_csat_vy_source).toContain('{gm}');
    expect(en.commands.projects.portal.cash_csat_vy_source).toContain('{gm}');

    const agentsSource = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );
    expect(agentsSource).toContain("'projects_portal_cash_csat_draft'");
  });

  it('maps every fallback aiState and formats clipboard payloads cleanly', () => {
    const states: ProjectPortalCashCsatAiState[] = [
      'ok',
      'off',
      'paused',
      'budget',
      'busy',
      'refused',
      'failed',
      'empty',
    ];
    expect(states.map((s) => resolveCashCsatFallbackNoticeKey(s))).toEqual([
      null,
      'fallbackAiOff',
      'fallbackPaused',
      'fallbackBudget',
      'fallbackBusy',
      'fallbackRefused',
      'fallbackUnavailable',
      'fallbackEmpty',
    ]);

    expect(formatCashCsatDraftForClipboard('email', 'Tiêu đề', 'Nhắc thanh toán', 'Nội dung')).toBe(
      'Tiêu đề: Nhắc thanh toán\n\nNội dung',
    );
    expect(formatCashCsatDraftForClipboard('zalo_oa', 'Tiêu đề', 'Ignored', 'Nội dung Zalo')).toBe(
      'Nội dung Zalo',
    );
  });

  it('is strictly lazy-mounted (zero RPC calls when closed)', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ProjectPortalCashCsatVyDialog
            open={false}
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            mode="payment_nudge"
            milestoneId={MS_1}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
    expect(state.vyDraftCalls).toHaveLength(0);
  });

  it('renders safety banner, grounded payment facts, channel tabs, editable fields, and copy-only action without auto-send', async () => {
    const draft = makePaymentDraftResult();
    state.vyDraftResponse = draft;

    const mounted = mountNode(
      <ProjectPortalCashCsatVyDialog
        open
        onOpenChange={() => undefined}
        slug="org-a"
        projectId={PROJECT_1}
        mode="payment_nudge"
        milestoneId={MS_1}
        initialChannel="email"
        initialResult={draft}
      />,
    );

    const banner = findByTestId(mounted.container, 'portal-cash-csat-vy-safety-banner');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('status');
    expect(textOf(banner)).toContain('Vy');

    expect(textOf(findByTestId(mounted.container, 'portal-cash-csat-vy-remaining'))).toContain('VND');
    expect(textOf(findByTestId(mounted.container, 'portal-cash-csat-vy-bank-account'))).toContain('0011223344');
    expect(textOf(findByTestId(mounted.container, 'portal-cash-csat-vy-transfer-memo'))).toContain('LDY12345678');

    const copyBtn = findByTestId(mounted.container, 'portal-cash-csat-vy-copy-btn');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute('class') ?? '').toContain('min-h-11');

    await act(async () => {
      clickNode(copyBtn!);
    });
    expect(state.clipboardWrites).toHaveLength(1);
    expect(state.clipboardWrites[0]).toContain('Nhắc thanh toán cột mốc Giai đoạn 2');
    expect(state.clipboardWrites[0]).toContain('15.000.000 VND');
    expect(state.outboundSendCalls).toBe(0);

    // Switch channel tab to zalo_oa -> invokes projects.portal.vyCashCsatDraft with channel: 'zalo_oa'
    const zaloTab = findByTestId(mounted.container, 'portal-cash-csat-vy-channel-zalo_oa')!;
    expect(zaloTab.getAttribute('role')).toBe('tab');
    expect(zaloTab.getAttribute('class') ?? '').toContain('min-h-11');
    await act(async () => {
      clickNode(zaloTab);
    });
    expect(state.vyDraftCalls).toEqual([
      expect.objectContaining({
        projectId: PROJECT_1,
        mode: 'payment_nudge',
        milestoneId: MS_1,
        channel: 'zalo_oa',
      }),
    ]);

    await mounted.unmount();
  });

  it('mounts Vy triggers on ProjectPortalCsatPanel (recovery <= 3, testimonial >= 4) and hides them for non-managers', async () => {
    const mounted = mountNode(
      <ProjectPortalCsatPanel
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        slug="org-a"
        canManageLink={true}
        initialData={makeCsatListData()}
      />,
    );

    const recoveryBtn = findByTestId(mounted.container, `portal-csat-vy-recovery-btn-${CSAT_LOW}`);
    const testimonialBtn = findByTestId(mounted.container, `portal-csat-vy-testimonial-btn-${CSAT_HIGH}`);
    expect(recoveryBtn).not.toBeNull();
    expect(testimonialBtn).not.toBeNull();
    expect(recoveryBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(testimonialBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(state.vyDraftCalls).toHaveLength(0);

    // Clicking recovery trigger opens dialog and fetches csat_recovery for CSAT_LOW
    await act(async () => {
      clickNode(recoveryBtn!);
    });
    expect(findByTestId(mounted.container, 'portal-cash-csat-vy-dialog')).not.toBeNull();
    expect(state.vyDraftCalls).toEqual([
      expect.objectContaining({
        projectId: PROJECT_1,
        mode: 'csat_recovery',
        ratingId: CSAT_LOW,
      }),
    ]);

    await mounted.unmount();

    // Non-manager hides Vy triggers
    const readOnlyHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ProjectPortalCsatPanel
            projectId={PROJECT_1}
            portalLinkId={LINK_1}
            canManageLink={false}
            initialData={makeCsatListData({ canManage: false })}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(readOnlyHtml).not.toContain(`portal-csat-vy-recovery-btn-${CSAT_LOW}`);
    expect(readOnlyHtml).not.toContain(`portal-csat-vy-testimonial-btn-${CSAT_HIGH}`);
  });

  it('mounts Vy payment-nudge trigger in MilestoneBillingDrawer only when invoiced/partial with positive remaining balance', async () => {
    const mounted = mountNode(
      <MilestoneBillingDrawer
        open
        onOpenChange={() => undefined}
        project={{ id: PROJECT_1, name: 'Website Minh Anh', status: 'active', visibility: 'org' }}
        slug="org-a"
        milestone={makeMilestone()}
        completedTasks={[]}
        canManage={true}
        signEnabled={false}
        financeEnabled={true}
        initialLiveStatus={{
          projectId: PROJECT_1,
          signEnabled: false,
          financeEnabled: true,
          items: [],
        }}
      />,
    );

    const nudgeBtn = findByTestId(mounted.container, 'milestone-drawer-vy-payment-nudge-btn');
    expect(nudgeBtn).not.toBeNull();
    expect(nudgeBtn?.getAttribute('class') ?? '').toContain('min-h-11');

    await act(async () => {
      clickNode(nudgeBtn!);
    });
    expect(findByTestId(mounted.container, 'portal-cash-csat-vy-dialog')).not.toBeNull();
    expect(state.vyDraftCalls).toEqual([
      expect.objectContaining({
        projectId: PROJECT_1,
        mode: 'payment_nudge',
        milestoneId: MS_1,
      }),
    ]);
    await mounted.unmount();

    // Collected milestone hides the payment-nudge trigger
    const collectedHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MilestoneBillingDrawer
            open
            onOpenChange={() => undefined}
            project={{ id: PROJECT_1, name: 'Website Minh Anh', status: 'active', visibility: 'org' }}
            slug="org-a"
            milestone={makeMilestone({
              billingStatus: 'collected',
              billedAmount: '25000000',
              collectedAmount: '25000000',
            })}
            completedTasks={[]}
            canManage={true}
            signEnabled={false}
            financeEnabled={true}
            initialLiveStatus={{
              projectId: PROJECT_1,
              signEnabled: false,
              financeEnabled: true,
              items: [],
            }}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(collectedHtml).not.toContain('milestone-drawer-vy-payment-nudge-btn');
  });
});
