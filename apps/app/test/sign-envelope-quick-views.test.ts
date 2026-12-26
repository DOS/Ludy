// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for eSign Wave 40A (Slice 117, #12132):
// Envelope list operational quick-view filter chips, deterministic counts, and ?view= URL sync.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import {
  ENVELOPE_QUICK_VIEWS,
  computeEnvelopeQuickViewCounts,
  filterEnvelopesByQuickView,
  parseEnvelopeQuickViewParam,
  type EnvelopeQuickView,
} from '../src/features/sign/envelope-quick-views.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary, SignRadarDepositItem } from '../src/lib/sign-api.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const NOW_MS = Date.parse('2026-12-23T12:00:00.000Z');
const HOUR_MS = 3_600_000;

function isoOffset(hoursFromNow: number): string {
  return new Date(NOW_MS + hoursFromNow * HOUR_MS).toISOString();
}

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: overrides.id ?? 'env-1',
    title: overrides.title ?? 'Contract Alpha',
    status: overrides.status ?? 'sent',
    routingMode: overrides.routingMode ?? 'sequential',
    sourceKind: overrides.sourceKind ?? 'standalone',
    sourceId: overrides.sourceId ?? null,
    sourceFileId: overrides.sourceFileId ?? 'file-1',
    inspectStatus: overrides.inspectStatus ?? 'passed',
    sealStatus: overrides.sealStatus ?? null,
    certificateCode: overrides.certificateCode ?? null,
    pageCount: overrides.pageCount ?? 2,
    expiresAt: overrides.expiresAt !== undefined ? overrides.expiresAt : isoOffset(120),
    sentAt: overrides.sentAt !== undefined ? overrides.sentAt : isoOffset(-10),
    completedAt: overrides.completedAt ?? null,
    voidedAt: overrides.voidedAt ?? null,
    expiredAt: overrides.expiredAt ?? null,
    version: overrides.version ?? 1,
    createdBy: overrides.createdBy ?? 'user-1',
    createdAt: overrides.createdAt ?? isoOffset(-12),
    updatedAt: overrides.updatedAt ?? isoOffset(-10),
    signerSummary: overrides.signerSummary ?? { total: 1, signed: 0, waitingForMe: false },
    ...overrides,
  };
}

describe('envelope-quick-views pure helper (#12132)', () => {
  it('validates ?view= params and safely falls back to all on unknown inputs', () => {
    for (const view of ENVELOPE_QUICK_VIEWS) {
      expect(parseEnvelopeQuickViewParam(view)).toBe(view);
    }
    expect(parseEnvelopeQuickViewParam('  stalled  ')).toBe('stalled');
    expect(parseEnvelopeQuickViewParam(null)).toBe('all');
    expect(parseEnvelopeQuickViewParam(undefined)).toBe('all');
    expect(parseEnvelopeQuickViewParam('')).toBe('all');
    expect(parseEnvelopeQuickViewParam('signers')).toBe('all');
    expect(parseEnvelopeQuickViewParam('STALLED')).toBe('all');
    expect(parseEnvelopeQuickViewParam('unknown-view')).toBe('all');
    expect(parseEnvelopeQuickViewParam('__proto__')).toBe('all');
    expect(parseEnvelopeQuickViewParam('constructor')).toBe('all');
  });

  it('computes accurate counts and filters across all 6 views while preserving hr_contract and meeting_minutes', () => {
    const envelopes: SignEnvelopeSummary[] = [
      // Fresh awaiting envelope (sent 10h ago, expires in 120h)
      makeEnvelope({
        id: 'env-fresh',
        title: 'Fresh Quote Contract',
        status: 'sent',
        sentAt: isoOffset(-10),
        expiresAt: isoOffset(120),
      }),
      // Stalled >48h via sentAt, hr_contract visibility preserved
      makeEnvelope({
        id: 'env-stalled-hr',
        title: 'HR Labor Contract',
        sourceKind: 'hr_contract',
        status: 'in_progress',
        sentAt: isoOffset(-55),
        expiresAt: isoOffset(160),
      }),
      // Stalled >48h via unsigned recipient viewedAt, meeting_minutes visibility preserved, also expiring within 72h
      makeEnvelope({
        id: 'env-stalled-minutes-expiring',
        title: 'Board Meeting Minutes',
        sourceKind: 'meeting_minutes',
        status: 'sent',
        sentAt: isoOffset(-20),
        expiresAt: isoOffset(24),
        recipients: [
          {
            displayName: 'Minh Tran',
            initials: 'MT',
            status: 'viewed',
            signerRole: 'signer',
            viewedAt: isoOffset(-50),
            signedAt: null,
          },
        ],
      }),
      // Draft with changes_requested
      makeEnvelope({
        id: 'env-changes',
        title: 'Vendor Agreement Draft',
        status: 'draft',
        sentAt: null,
        expiresAt: null,
        approvalStatus: 'changes_requested',
      }),
      // Voided draft that previously had changes_requested must NOT be counted
      makeEnvelope({
        id: 'env-voided-changes',
        title: 'Voided Vendor Draft',
        status: 'voided',
        sentAt: null,
        expiresAt: null,
        voidedAt: isoOffset(-5),
        approvalStatus: 'changes_requested',
      }),
      // Completed envelope waiting on deposit reconciliation
      makeEnvelope({
        id: 'env-deposit',
        title: 'Signed Service Retainer',
        status: 'completed',
        sentAt: isoOffset(-90),
        completedAt: isoOffset(-30),
        expiresAt: isoOffset(10),
      }),
      // Boundary: exactly 48h ago (not >48h), expiring at 72h boundary (inclusive)
      makeEnvelope({
        id: 'env-boundary',
        title: 'Boundary Envelope',
        status: 'sent',
        sentAt: isoOffset(-48),
        expiresAt: isoOffset(72),
      }),
      // Already expired link on sent status should not count as expiring soon
      makeEnvelope({
        id: 'env-past-expiry',
        title: 'Past Expiry Envelope',
        status: 'sent',
        sentAt: isoOffset(-4),
        expiresAt: isoOffset(-1),
      }),
    ];

    // Includes an unauthorized/missing envelope ID in depositPendingEnvelopeIds to confirm no leakage
    const options = {
      nowMs: NOW_MS,
      depositPendingEnvelopeIds: new Set(['env-deposit', 'env-unauthorized-not-in-list']),
    };

    const counts = computeEnvelopeQuickViewCounts(envelopes, options);
    expect(counts).toEqual({
      all: 8,
      awaiting: 5,
      stalled: 2,
      change_requested: 1,
      deposit_pending: 1,
      expiring: 2,
    });

    // Count/filter parity invariant across every quick view
    for (const view of ENVELOPE_QUICK_VIEWS) {
      const filtered = filterEnvelopesByQuickView(envelopes, view, options);
      expect(filtered.length).toBe(counts[view]);
    }

    expect(filterEnvelopesByQuickView(envelopes, 'stalled', options).map((e) => e.id)).toEqual([
      'env-stalled-hr',
      'env-stalled-minutes-expiring',
    ]);
    expect(filterEnvelopesByQuickView(envelopes, 'change_requested', options).map((e) => e.id)).toEqual([
      'env-changes',
    ]);
    expect(filterEnvelopesByQuickView(envelopes, 'deposit_pending', options).map((e) => e.id)).toEqual([
      'env-deposit',
    ]);
    expect(filterEnvelopesByQuickView(envelopes, 'expiring', options).map((e) => e.id)).toEqual([
      'env-stalled-minutes-expiring',
      'env-boundary',
    ]);

    // SSR hydration safety: nowMs === null disables time-windowed predicates cleanly
    const ssrCounts = computeEnvelopeQuickViewCounts(envelopes, {
      nowMs: null,
      depositPendingEnvelopeIds: options.depositPendingEnvelopeIds,
    });
    expect(ssrCounts.stalled).toBe(0);
    expect(ssrCounts.expiring).toBe(0);
    expect(ssrCounts.awaiting).toBe(5);
    expect(ssrCounts.deposit_pending).toBe(1);
    expect(ssrCounts.change_requested).toBe(1);
  });
});

// --- Mounted DOM & URL sync tests ---

const routerState = vi.hoisted(() => ({
  slug: 'org-alpha',
  pathname: '/o/org-alpha/sign/envelopes',
  searchStr: '',
}));

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

const mockEnvelopesState = vi.hoisted(() => ({
  items: [] as SignEnvelopeSummary[],
  deposits: [] as SignRadarDepositItem[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => routerState.slug,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return h('a', { href: typeof to === 'string' ? to : '#', ...anchor }, children);
  },
  useParams: () => ({ slug: routerState.slug }),
  useLocation: () => ({ pathname: routerState.pathname, searchStr: routerState.searchStr }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const queryOptions = (key: readonly unknown[]) => ({
    queryKey: key,
    queryFn: async () => null,
    enabled: false,
  });
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => routerState.slug,
    orpc: {
      me: { get: { queryOptions: () => queryOptions(['me', 'get']), queryKey: () => ['me', 'get'] } },
      org: { get: { queryOptions: () => queryOptions(['org', 'get']) } },
      ai: { meter: { queryOptions: () => queryOptions(['ai', 'meter']) } },
      bookEntities: { list: { queryOptions: () => queryOptions(['bookEntities', 'list']) } },
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...orig,
    signApi: {
      ...orig.signApi,
      listEnvelopes: vi.fn(async () => ({ items: mockEnvelopesState.items })),
      listFolders: vi.fn(async () => ({ items: [] })),
      listRenewalEnvelopes: vi.fn(async () => ({
        items: [],
        deposits: mockEnvelopesState.deposits,
        summary: undefined,
      })),
      getEnvelopePulse: vi.fn(async () => undefined),
      getVaultPortfolioSummary: vi.fn(async () => null),
    },
  };
});

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode | null): void {
  node?.focus();
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function installFakeWindowAndDoc(body: FakeDomNode, search: string): void {
  const win = globalThis.window as unknown as Record<string, unknown>;
  const doc = globalThis.document as unknown as Record<string, unknown>;
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const pathname = `/${routerState.slug}/sign/envelopes`;
  win.location = {
    href: `http://localhost:8080${pathname}${search}`,
    pathname,
    search,
    hash: '',
  };
  win.history = {
    state: null,
    replaceState: (_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, 'http://localhost:8080');
      win.location = {
        href: parsed.href,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      };
    },
    pushState: (_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, 'http://localhost:8080');
      win.location = {
        href: parsed.href,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      };
    },
  };
  win.addEventListener = (type: string, fn: (e: Event) => void) => {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
  };
  win.removeEventListener = (type: string, fn: (e: Event) => void) => {
    listeners.get(type)?.delete(fn);
  };
  win.dispatchEvent = (event: Event) => {
    const set = listeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    return true;
  };
  doc.querySelector = (selector: string) => body.querySelector(selector);
}

async function flushQueryEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

function buildDomFixtureEnvelopes(): { items: SignEnvelopeSummary[]; deposits: SignRadarDepositItem[] } {
  const now = Date.now();
  const isoFromNow = (hours: number) => new Date(now + hours * HOUR_MS).toISOString();
  const items: SignEnvelopeSummary[] = [
    makeEnvelope({
      id: 'dom-stalled',
      title: 'Stalled HR Contract',
      sourceKind: 'hr_contract',
      status: 'sent',
      sentAt: isoFromNow(-60),
      expiresAt: isoFromNow(120),
    }),
    makeEnvelope({
      id: 'dom-changes',
      title: 'Revision Draft',
      status: 'draft',
      sentAt: null,
      expiresAt: null,
      approvalStatus: 'changes_requested',
    }),
    makeEnvelope({
      id: 'dom-deposit',
      title: 'Deposit Retainer',
      status: 'completed',
      sentAt: isoFromNow(-72),
      completedAt: isoFromNow(-12),
      expiresAt: null,
    }),
    makeEnvelope({
      id: 'dom-expiring',
      title: 'Expiring Minutes',
      sourceKind: 'meeting_minutes',
      status: 'in_progress',
      sentAt: isoFromNow(-6),
      expiresAt: isoFromNow(18),
    }),
  ];
  const deposits: SignRadarDepositItem[] = [
    {
      envelopeId: 'dom-deposit',
      title: 'Deposit Retainer',
      amount: '5000000',
      currency: 'VND',
      memoToken: 'LUDY-DEP1',
      dueDays: 3,
      dueDate: '2026-12-26',
      daysUntilDue: 3,
      completedAt: isoFromNow(-12),
      signerNoticeAt: null,
    },
  ];
  return { items, deposits };
}

describe('SignEnvelopesPage quick-view chip bar DOM & URL sync (#12132)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    routerState.slug = 'org-alpha';
    routerState.pathname = '/o/org-alpha/sign/envelopes';
    routerState.searchStr = '';
    aiState.status = 'ready';
    mockEnvelopesState.items = [];
    mockEnvelopesState.deposits = [];
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountPage(qc: QueryClient, initialSearch = '', locale: 'vi' | 'en' = 'vi') {
    setActiveLocale(locale);
    const body = domHarness.installScopedDom();
    installFakeWindowAndDoc(body, initialSearch);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async () => {
      await act(async () => {
        root.render(
          h(QueryClientProvider, {
            client: qc,
            children: h(IntlProvider, {
              locale,
              messages: catalog(locale),
              timeZone: 'Asia/Ho_Chi_Minh',
              children: h(SignEnvelopesPage),
            }),
          }),
        );
      });
      await flushQueryEffects();
    };
    await render();
    return { container, render };
  }

  it('renders live counts, >=44px tap targets, filters rows on click, syncs ?view=, and resets via clear button', async () => {
    const fixture = buildDomFixtureEnvelopes();
    mockEnvelopesState.items = fixture.items;
    mockEnvelopesState.deposits = fixture.deposits;
    aiState.status = 'off';

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = await mountPage(qc, '');

    const bar = byTestId(container, 'sign-quick-views-bar');
    expect(bar).not.toBeNull();

    const expectedCounts: Record<EnvelopeQuickView, string> = {
      all: '4',
      awaiting: '2',
      stalled: '1',
      change_requested: '1',
      deposit_pending: '1',
      expiring: '1',
    };

    for (const key of ENVELOPE_QUICK_VIEWS) {
      const chip = byTestId(container, `sign-quick-view-${key}`);
      expect(chip).not.toBeNull();
      expect(String(chip?.getAttribute('class') ?? '')).toContain('min-h-11');
      expect(chip?.getAttribute('aria-pressed')).toBe(key === 'all' ? 'true' : 'false');
      expect(byTestId(container, `sign-quick-view-count-${key}`)?.textContent).toBe(expectedCounts[key]);
    }
    expect(byTestId(container, 'sign-quick-view-clear')).toBeNull();

    // Click 'stalled' chip
    await act(async () => {
      clickNode(byTestId(container, 'sign-quick-view-stalled'));
    });
    expect(byTestId(container, 'sign-quick-view-stalled')?.getAttribute('aria-pressed')).toBe('true');
    expect(window.location.search).toBe('?view=stalled');
    expect(container.textContent).toContain('Stalled HR Contract');
    expect(container.textContent).not.toContain('Revision Draft');
    expect(container.textContent).not.toContain('Deposit Retainer');

    // Clear via Xoa bo loc button
    const clearBtn = byTestId(container, 'sign-quick-view-clear');
    expect(clearBtn).not.toBeNull();
    expect(clearBtn?.textContent).toContain('Xóa bộ lọc');
    expect(String(clearBtn?.getAttribute('class') ?? '')).toContain('min-h-11');
    await act(async () => {
      clickNode(clearBtn);
    });
    expect(byTestId(container, 'sign-quick-view-all')?.getAttribute('aria-pressed')).toBe('true');
    expect(window.location.search).toBe('');
    expect(container.textContent).toContain('Revision Draft');
    expect(container.textContent).toContain('Deposit Retainer');
  });

  it('initializes from ?view=deposit_pending and safely falls back to all on invalid ?view= params', async () => {
    const fixture = buildDomFixtureEnvelopes();
    mockEnvelopesState.items = fixture.items;
    mockEnvelopesState.deposits = fixture.deposits;

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = await mountPage(qc1, '?view=deposit_pending', 'en');
    expect(byTestId(first.container, 'sign-quick-view-deposit_pending')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(first.container, 'sign-quick-view-deposit_pending')?.textContent).toContain('Deposit pending');
    expect(first.container.textContent).toContain('Deposit Retainer');
    expect(first.container.textContent).not.toContain('Stalled HR Contract');
    expect(window.location.search).toBe('?view=deposit_pending');

    await domHarness.teardownScopedDom();

    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const second = await mountPage(qc2, '?view=invalid_param_999', 'vi');
    expect(byTestId(second.container, 'sign-quick-view-all')?.getAttribute('aria-pressed')).toBe('true');
    expect(window.location.search).toBe('');
    expect(second.container.textContent).toContain('Stalled HR Contract');
    expect(second.container.textContent).toContain('Expiring Minutes');
  });

  it('preserves ?tab=waiting&view=signers without colliding with quick-view chips', async () => {
    const fixture = buildDomFixtureEnvelopes();
    mockEnvelopesState.items = fixture.items;
    mockEnvelopesState.deposits = fixture.deposits;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = await mountPage(qc, '?tab=waiting&view=signers', 'vi');
    expect(byTestId(container, 'sign-quick-views-bar')).toBeNull();
    expect(window.location.search).toBe('?tab=waiting&view=signers');
  });
});
