// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 25 Package A / Slice 86 (#8762):
// - Pure greeting, status counts (including Scheduled & Expiring soon), summary line, and sidebar URL parsers
// - 3-step visual onboarding empty state (SignEmptyOnboarding)
// - Calm 4-tier Home Dashboard SSR on SignEnvelopesPage (preserving all existing Playwright/unit testids)
// - eSign sidebar CTA (writers only), status shortcuts, and org folder links in ShellNav
// - vi/en i18n parity for nav.signSidebar and sign.dashboardV2
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';
import {
  EXPIRING_SOON_WINDOW_HOURS,
  buildDashboardSummaryParts,
  buildSignEnvelopesHref,
  computeDashboardStatusCounts,
  extractGreetingFirstName,
  formatDashboardSummaryLine,
  parseSignSidebarShortcutState,
} from '../src/lib/sign-dashboard-layout.ts';

const routerState = vi.hoisted(() => ({
  slug: 'acme',
  pathname: '/o/acme/sign/envelopes',
  searchStr: '',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => routerState.slug,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, ...anchor } = rest;
    let href = to.replace('$slug', params?.slug ?? routerState.slug);
    if (params?.id) href = href.replace('$id', params.id);
    if (search) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(search)) {
        if (typeof v === 'string' && v.length > 0) sp.set(k, v);
      }
      const qs = sp.toString();
      if (qs) href = `${href}?${qs}`;
    }
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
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

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: 'ready' as const,
    resetAt: null,
    percent: null,
  }),
}));

const { SignEmptyOnboarding } = await import('../src/components/sign/sign-empty-onboarding.tsx');
const { SignEnvelopesPage, filterEnvelopesByTab } = await import('../src/routes/sign-envelopes.tsx');
const { ShellNav } = await import('../src/components/app-nav.tsx');

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: overrides.id ?? 'env-1',
    title: overrides.title ?? 'Hop dong dich vu',
    status: overrides.status ?? 'draft',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-1',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 2,
    expiresAt: null,
    sentAt: null,
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-1',
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    signerSummary: { total: 1, signed: 0, waitingForMe: false },
    ...overrides,
  };
}

function renderIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc?: QueryClient): string {
  const client = qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  routerState.slug = 'acme';
  routerState.pathname = '/o/acme/sign/envelopes';
  routerState.searchStr = '';
  setActiveLocale('vi');
});

describe('Slice 86 pure helpers: greeting, status counts, summary line, sidebar URLs', () => {
  it('extracts human-friendly greeting names from displayName or email', () => {
    expect(extractGreetingFirstName('an.nguyen@example.com', 'Nguyễn An')).toBe('Nguyễn An');
    expect(extractGreetingFirstName('minh.tran@example.com')).toBe('Minh');
    expect(extractGreetingFirstName('linh_le+work@example.com')).toBe('Linh');
    expect(extractGreetingFirstName('12345@example.com')).toBeNull();
    expect(extractGreetingFirstName(null, '   ')).toBeNull();
  });

  it('computes actionNeeded, waiting, drafts, scheduled, expiringSoon (<=72h), completed, and starred counts', () => {
    const nowMs = Date.parse('2026-12-14T10:00:00.000Z');
    const in24h = new Date(nowMs + 24 * 3_600_000).toISOString();
    const in96h = new Date(nowMs + (EXPIRING_SOON_WINDOW_HOURS + 24) * 3_600_000).toISOString();
    const past1h = new Date(nowMs - 3_600_000).toISOString();

    const envelopes: SignEnvelopeSummary[] = [
      makeEnvelope({ id: 'd1', status: 'draft', scheduledSendAt: '2026-12-15T02:00:00.000Z', starred: true }),
      makeEnvelope({ id: 'd2', status: 'draft', scheduledSendAt: null }),
      makeEnvelope({ id: 'w1', status: 'sent', expiresAt: in24h }),
      makeEnvelope({ id: 'w2', status: 'in_progress', expiresAt: in96h, signerSummary: { total: 2, signed: 1, waitingForMe: true } }),
      makeEnvelope({ id: 'w3', status: 'sent', expiresAt: past1h }),
      makeEnvelope({ id: 'c1', status: 'completed', starred: true }),
    ];

    const counts = computeDashboardStatusCounts(envelopes, 3, nowMs);
    expect(counts).toEqual({
      total: 6,
      actionNeeded: 3, // d1, d2, w2 (waitingForMe)
      waiting: 3, // w1, w2, w3
      completed: 1,
      drafts: 2,
      scheduled: 1,
      expiringSoon: 1, // only w1 (0 < remaining <= 72h)
      renewals: 3,
      starred: 2,
    });

    expect(filterEnvelopesByTab(envelopes, 'drafts').map((e) => e.id)).toEqual(['d1', 'd2']);
  });

  it('formats 1-line summary as all-clear when zero or joins only non-zero segments', () => {
    const labels = {
      allClear: 'Mọi thứ đã gọn gàng.',
      actionNeeded: (n: number) => `${n} cần xử lý`,
      expiringSoon: (n: number) => `${n} sắp hết hạn`,
      scheduled: (n: number) => `${n} đã hẹn giờ`,
    };

    expect(buildDashboardSummaryParts({ actionNeeded: 0, expiringSoon: 0, scheduled: 0 }).allClear).toBe(true);
    expect(formatDashboardSummaryLine({ actionNeeded: 0, expiringSoon: 0, scheduled: 0 }, labels)).toBe(
      'Mọi thứ đã gọn gàng.',
    );
    expect(formatDashboardSummaryLine({ actionNeeded: 2, expiringSoon: 0, scheduled: 1 }, labels)).toBe(
      '2 cần xử lý · 1 đã hẹn giờ',
    );
    expect(formatDashboardSummaryLine({ actionNeeded: 3, expiringSoon: 1, scheduled: 2 }, labels)).toBe(
      '3 cần xử lý · 1 sắp hết hạn · 2 đã hẹn giờ',
    );
  });

  it('parses eSign sidebar shortcut URL state cleanly including undefined searchStr', () => {
    expect(parseSignSidebarShortcutState('/o/acme/sign/envelopes', undefined)).toEqual({
      isEnvelopesRoute: true,
      tab: 'all',
      folderId: null,
      starredOnly: false,
      scheduledOnly: false,
      expiringSoonOnly: false,
      createRequested: false,
    });
    expect(parseSignSidebarShortcutState('/o/acme/sign/envelopes', '?tab=waiting')).toEqual({
      isEnvelopesRoute: true,
      tab: 'waiting',
      folderId: null,
      starredOnly: false,
      scheduledOnly: false,
      expiringSoonOnly: false,
      createRequested: false,
    });
    expect(parseSignSidebarShortcutState('/o/acme/sign/envelopes', '?folder=f-12&starred=1&scheduled=1&create=1')).toEqual({
      isEnvelopesRoute: true,
      tab: 'all',
      folderId: 'f-12',
      starredOnly: true,
      scheduledOnly: true,
      expiringSoonOnly: false,
      createRequested: true,
    });
    expect(parseSignSidebarShortcutState('/o/acme/sign/templates', '?tab=drafts')).toEqual({
      isEnvelopesRoute: false,
      tab: 'drafts',
      folderId: null,
      starredOnly: false,
      scheduledOnly: false,
      expiringSoonOnly: false,
      createRequested: false,
    });
    expect(buildSignEnvelopesHref('acme', { tab: 'waiting' })).toBe('/o/acme/sign/envelopes?tab=waiting');
    expect(buildSignEnvelopesHref('acme', { tab: 'actionNeeded', scheduled: '1' })).toBe(
      '/o/acme/sign/envelopes?tab=actionNeeded&scheduled=1',
    );
    expect(buildSignEnvelopesHref('acme', { folder: 'f-rent' })).toBe('/o/acme/sign/envelopes?folder=f-rent');
    expect(buildSignEnvelopesHref('acme', { create: '1' })).toBe('/o/acme/sign/envelopes?create=1');
    expect(buildSignEnvelopesHref('acme', { tab: 'all' })).toBe('/o/acme/sign/envelopes');
  });
});

describe('Slice 86 SSR: SignEmptyOnboarding, SignEnvelopesPage 4-tier dashboard & ShellNav eSign sidebar', () => {
  it('renders 3-step visual onboarding for writers and hides write CTAs for viewers', () => {
    const writerHtml = renderIntl(
      <SignEmptyOnboarding
        slug="acme"
        canWriteSign
        onCreateNew={() => undefined}
        onOpenStarterTemplates={() => undefined}
      />,
      'vi',
    );
    expect(writerHtml).toContain('data-testid="sign-empty-onboarding"');
    expect(writerHtml).toContain('data-testid="sign-onboarding-step1"');
    expect(writerHtml).toContain('data-testid="sign-onboarding-step2"');
    expect(writerHtml).toContain('data-testid="sign-onboarding-step3"');
    expect(writerHtml).toContain('1. Tải tệp');
    expect(writerHtml).toContain('2. Đặt ô ký');
    expect(writerHtml).toContain('3. Gửi Zalo/Email');
    expect(writerHtml).toContain('data-testid="sign-empty-create-btn"');
    expect(writerHtml).toContain('data-testid="sign-empty-starter-drafter-btn"');
    expect(writerHtml).toContain('data-testid="sign-empty-templates-link"');
    expect(writerHtml).not.toContain(' title="');

    const viewerHtml = renderIntl(
      <SignEmptyOnboarding
        slug="acme"
        canWriteSign={false}
        onCreateNew={() => undefined}
        onOpenStarterTemplates={() => undefined}
      />,
      'en',
    );
    expect(viewerHtml).toContain('1. Upload file');
    expect(viewerHtml).not.toContain('data-testid="sign-empty-create-btn"');
    expect(viewerHtml).not.toContain('data-testid="sign-empty-starter-drafter-btn"');
    expect(viewerHtml).toContain('data-testid="sign-empty-templates-link"');
  });

  it('renders calm 4-tier Home Dashboard on SignEnvelopesPage with all E2E & unit testids intact', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: 'u-owner',
      email: 'linh.tran@example.com',
      orgs: [{ orgId: 'o1', slug: 'acme', name: 'Acme', role: 'owner' }],
    });
    qc.setQueryData(['sign', 'envelopes', 'acme', 'all'], { items: [] });

    const html = renderIntl(<SignEnvelopesPage />, 'vi', qc);

    // Tier 1: Greeting + 1-line summary + breadcrumb + split CTA + direct external archive + Tools menu
    expect(html).toContain('Ký kết tài liệu');
    expect(html).toContain('Xin chào, Linh');
    expect(html).toContain('Mọi thứ đã gọn gàng.');
    expect(html).toContain('data-testid="sign-tools-menu-btn"');
    expect(html).toContain('data-testid="sign-archive-external-btn"');
    expect(html).toContain('data-testid="sign-split-create-cta"');
    expect(html).toContain('data-testid="sign-new-envelope-btn"');
    expect(html).toContain('data-testid="sign-create-menu-btn"');

    // Tier 2: Dropzone + Unified Status-Count strip (with Scheduled, Expiring soon & Ask Vy)
    expect(html).toContain('data-testid="sign-quick-dropzone"');
    expect(html).toContain('data-testid="sign-overview-stats"');
    expect(html).toContain('data-testid="sign-stat-actionNeeded"');
    expect(html).toContain('data-testid="sign-stat-waiting"');
    expect(html).toContain('data-testid="sign-stat-scheduled"');
    expect(html).toContain('data-testid="sign-stat-expiringSoon"');
    expect(html).toContain('data-testid="sign-stat-completed"');
    expect(html).toContain('data-testid="sign-stat-renewals"');
    expect(html).toContain('data-testid="sign-overview-ask-vy-btn"');

    // Tier 3 & 4: Folders, FilterBar with separated analytical tabs, empty-on-mount live region, 3-step onboarding
    expect(html).toContain('data-testid="sign-folders-bar"');
    expect(html).toContain('data-testid="sign-envelopes-filter-bar"');
    expect(html).toContain('data-testid="sign-tab-drafts"');
    expect(html).toContain('data-testid="sign-analytical-tabs-label"');
    expect(html).toContain('data-testid="sign-tab-renewals"');
    expect(html).toContain('data-testid="sign-tab-counterparties"');
    expect(html).toContain('data-testid="sign-tab-receivables"');
    expect(html).toContain('data-testid="sign-empty-onboarding"');
    expect(html).toContain('data-testid="sign-dashboard-live-region"');
    expect(html).toContain('role="status"');
  });

  it('renders eSign sidebar CTA (writers only), status shortcuts, and org folders in ShellNav', () => {
    setActiveLocale('vi');
    routerState.pathname = '/o/acme/sign/envelopes';
    routerState.searchStr = '?tab=waiting';
    const apps = installedApps(Object.keys(MODULE_SCREENS));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderSidebar = (canWrite: boolean) =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <ShellNav
              slug="acme"
              apps={apps}
              app="sign"
              badges={{}}
              sidebarSign={{
                canWrite,
                actionNeededCount: 4,
                waitingCount: 2,
                scheduledCount: 1,
                completedCount: 7,
                draftCount: 3,
                starredCount: 2,
                folders: [{ id: 'f-rent', name: 'Thuê mặt bằng', envelopeCount: 5 }],
              }}
              orgs={[{ orgId: 'o1', slug: 'acme', name: 'Acme' }]}
              email="linh@example.com"
              onOpenPalette={() => undefined}
              paletteKeys="⌘ K"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );

    const writerSidebar = renderSidebar(true);
    expect(writerSidebar).toContain('data-testid="sidebar-sign-create-btn"');
    expect(writerSidebar).toContain('+ Tạo hợp đồng');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcuts"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcut-actionNeeded"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcut-waiting"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcut-scheduled"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcut-completed"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcut-drafts"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-shortcut-starred"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-folders"');
    expect(writerSidebar).toContain('data-testid="sidebar-sign-folder-f-rent"');
    expect(writerSidebar).toContain('Thuê mặt bằng');

    const viewerSidebar = renderSidebar(false);
    expect(viewerSidebar).not.toContain('data-testid="sidebar-sign-create-btn"');
    expect(viewerSidebar).toContain('data-testid="sidebar-sign-shortcuts"');
    expect(viewerSidebar).toContain('data-testid="sidebar-sign-folder-f-rent"');
  });

  it('keeps vi and en i18n keys aligned for nav.signSidebar and sign.dashboardV2 without em or en dashes', () => {
    const viMsg = catalog('vi');
    const enMsg = catalog('en');

    expect(Object.keys(viMsg.nav.signSidebar).sort()).toEqual(Object.keys(enMsg.nav.signSidebar).sort());
    expect(Object.keys(viMsg.sign.dashboardV2).sort()).toEqual(Object.keys(enMsg.sign.dashboardV2).sort());

    const allStrings = [
      ...Object.values(viMsg.nav.signSidebar),
      ...Object.values(enMsg.nav.signSidebar),
      ...Object.values(viMsg.sign.dashboardV2),
      ...Object.values(enMsg.sign.dashboardV2),
    ];
    for (const text of allStrings) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
