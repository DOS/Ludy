// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Navigation & Shell v2 Slice 2 (#13301): horizontal RouteTabStrip, flat 1-level subsidebars,
// Teamwork 6-row dynamic caps, Calendar bottom-pinned settings, and role/pack/module visibility guards.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { SETTINGS_ITEMS, installedApps, visibleApps, type ModuleId } from '../src/lib/apps.ts';
import { installedItems } from '../src/lib/modules.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pathname: '/acme/social',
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
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    hash,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
    hash?: string;
    children: React.ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, ...anchor } = rest;
    let href = to.replace('$slug', params?.slug ?? '');
    if (params?.id) href = href.replace('$id', params.id);
    if (search) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(search)) {
        if (typeof v === 'string' && v.length > 0) sp.set(k, v);
      }
      const qs = sp.toString();
      if (qs) href = `${href}?${qs}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: state.pathname, searchStr: state.searchStr }),
  useNavigate: () => () => Promise.resolve(),
  useRouter: () => ({ preloadRoute: () => Promise.resolve() }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: String,
  };
});

const { RouteTabStrip, resolveRouteTabs } = await import('../src/components/route-tab-strip.tsx');
const { ShellNav } = await import('../src/components/app-nav.tsx');
const { CalendarSidebar } = await import('../src/components/calendar/calendar-sidebar.tsx');

const ALL_MODULES = Object.keys(MODULE_SCREENS) as ModuleId[];
const ALL_APPS = installedApps(ALL_MODULES);
const MANAGER_VISIBILITY = { manager: true, hrMember: true, showAiConnections: true, isGlobalPack: false };
const GLOBAL_MANAGER_VISIBILITY = { manager: true, hrMember: true, showAiConnections: true, isGlobalPack: true };
const MEMBER_VISIBILITY = { manager: false, hrMember: true, showAiConnections: false, isGlobalPack: false };

function renderStrip(
  pathname: string,
  options: {
    locale?: 'vi' | 'en';
    modules?: readonly ModuleId[];
    visibility?: typeof MANAGER_VISIBILITY;
    badges?: { documents?: number; socialNotifications?: number };
    fullBleed?: boolean;
  } = {},
): string {
  setActiveLocale(options.locale ?? 'vi');
  try {
    return renderToStaticMarkup(
      <I18nProvider>
        <RouteTabStrip
          slug="acme"
          pathname={pathname}
          modules={options.modules ?? ALL_MODULES}
          visibility={options.visibility ?? MANAGER_VISIBILITY}
          badges={options.badges}
          fullBleed={options.fullBleed}
        />
      </I18nProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('RouteTabStrip resolver & rendering (#13301)', () => {
  it('resolves expanded TAB_GROUPS into <= 5 primary horizontal tabs plus overflow dropdown for secondary routes', () => {
    const social = resolveRouteTabs('/acme/social', ALL_MODULES, MANAGER_VISIBILITY);
    expect(social?.group.menu).toBe('social');
    expect(social?.primaryTabs.map((t) => t.path)).toEqual([
      'social',
      'social/campaigns',
      'social/ideas',
      'social/notifications',
    ]);
    expect(social?.overflowTabs.map((t) => t.path)).toEqual([
      'social/bio',
      'social/landing-pages',
      'social/qr-studio',
      'social/feeds',
      'social/listening',
    ]);

    const journal = resolveRouteTabs('/acme/journal', ALL_MODULES, MANAGER_VISIBILITY);
    expect(journal?.primaryTabs.map((t) => t.path)).toEqual([
      'journal',
      'ledger',
      'fixed-assets',
      'budgets',
      'accounting/month-end',
    ]);
    expect(journal?.overflowTabs.map((t) => t.path)).toEqual([
      'accounting/risk-control',
      'accounting/reports',
      'accounting/costing',
    ]);

    const vat = resolveRouteTabs('/acme/vat', ALL_MODULES, MANAGER_VISIBILITY);
    expect(vat?.primaryTabs.map((t) => t.path)).toEqual([
      'vat',
      'accounting/tax-calendar',
      'portal-invoices',
      'accounting/fct',
    ]);
    expect(vat?.overflowTabs.map((t) => t.path)).toEqual([
      'household',
      'accounting/form-01-tndn',
    ]);

    const inbox = resolveRouteTabs('/acme/inbox', ALL_MODULES, MANAGER_VISIBILITY);
    expect(inbox?.primaryTabs.map((t) => t.path)).toEqual([
      'inbox',
      'documents',
      'vouchers',
      'accounting/advances',
      'accounting/recovery',
    ]);
    expect(inbox?.overflowTabs).toEqual([]);
  });

  it('respects Global vs VN localization pack, role visibility, module enablement, and deals skip list', () => {
    // Global pack hides VN-only VAT and HR statutory payroll tabs -> < 2 visible tabs -> returns null.
    expect(resolveRouteTabs('/acme/vat', ALL_MODULES, GLOBAL_MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/hr/payroll', ALL_MODULES, GLOBAL_MANAGER_VISIBILITY)).toBeNull();

    // Global pack keeps Risk Control in Sổ sách overflow tabs (#12644).
    const globalJournal = resolveRouteTabs('/acme/journal', ALL_MODULES, GLOBAL_MANAGER_VISIBILITY);
    expect(globalJournal?.allTabs.map((t) => t.path)).toContain('accounting/risk-control');

    // Non-manager member cannot see HR payroll tabs.
    expect(resolveRouteTabs('/acme/hr/payroll', ALL_MODULES, MEMBER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/hr/payroll', ALL_MODULES, MANAGER_VISIBILITY)?.primaryTabs.map((t) => t.path)).toEqual([
      'hr/payroll',
      'hr/declarations',
      'hr/bank-templates',
    ]);

    // Module off hides dependent tabs (tasks without notes has only 1 tab -> no strip).
    expect(resolveRouteTabs('/acme/tasks', ['kernel'], MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/tasks', ['kernel', 'notes'], MANAGER_VISIBILITY)?.primaryTabs.map((t) => t.path)).toEqual([
      'tasks',
      'my-work',
    ]);

    // Deals uses inline DealsWorkspaceTabs, so RouteTabStrip skips it by default.
    expect(resolveRouteTabs('/acme/deals', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/quotes', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();
  });

  it('renders 44px mobile touch targets, active aria-current="page", live badges (99+ cap), and overflow trigger labels', () => {
    const socialHtml = renderStrip('/acme/social/notifications', {
      badges: { socialNotifications: 142 },
    });
    expect(socialHtml).toContain('data-testid="route-tab-strip"');
    expect(socialHtml).toContain('data-tab-group="social"');
    expect(socialHtml).toContain('min-h-11');
    expect(socialHtml).toContain('md:min-h-9');
    expect(socialHtml).toMatch(/data-testid="route-tab-social-notifications"[^>]*data-active="true"[^>]*aria-current="page"/);
    expect(socialHtml).toContain('data-testid="route-tab-social-notifications-badge"');
    expect(socialHtml).toContain('>99+</span>');
    expect(socialHtml).toContain('data-testid="route-tab-strip-more"');
    expect(socialHtml).toContain('>Thêm...</span>');

    // Active overflow tab marks trigger active and preserves visible label in accessible name (WCAG 2.5.3).
    const bioHtml = renderStrip('/acme/social/bio');
    expect(bioHtml).toMatch(/data-testid="route-tab-strip-more"[^>]*data-active="true"/);
    expect(bioHtml).toContain('aria-label="Trang bio (Thêm...)"');
    expect(bioHtml).toContain('>Trang bio</span>');

    // Live documents badge appears on inbox tab.
    const inboxHtml = renderStrip('/acme/vouchers', { badges: { documents: 7 } });
    expect(inboxHtml).toContain('data-testid="route-tab-inbox-badge"');
    expect(inboxHtml).toContain('>7</span>');
    expect(inboxHtml).not.toContain('data-testid="route-tab-strip-more"');

    // Nested sub-routes match their parent workflow tab using longest prefix match (#13301).
    expect(resolveRouteTabs('/acme/social/campaigns/123', ALL_MODULES, MANAGER_VISIBILITY)?.activeScreen).toBe('social/campaigns');
    expect(resolveRouteTabs('/acme/journal/opening-balances', ALL_MODULES, MANAGER_VISIBILITY)?.activeScreen).toBe('journal');
    expect(resolveRouteTabs('/acme/sales-invoices/0190-abc', ALL_MODULES, MANAGER_VISIBILITY)?.activeScreen).toBe('sales-invoices');
    expect(resolveRouteTabs('/acme/social/bio/settings', ALL_MODULES, MANAGER_VISIBILITY)?.activeScreen).toBe('social/bio');

    // Sibling routes under another menu or Marketing settings footer never hijack the Bài đăng strip.
    expect(resolveRouteTabs('/acme/social/inbox', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/social/comments', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/social/channels', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/social/snippets', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();
    expect(resolveRouteTabs('/acme/social/labels', ALL_MODULES, MANAGER_VISIBILITY)).toBeNull();

    const nestedCampaignHtml = renderStrip('/acme/social/campaigns/123');
    expect(nestedCampaignHtml).toMatch(/data-testid="route-tab-social-campaigns"[^>]*data-active="true"[^>]*aria-current="page"/);
    expect(nestedCampaignHtml).not.toMatch(/data-testid="route-tab-social"[^>]*data-active="true"/);

    const nestedBioHtml = renderStrip('/acme/social/bio/settings');
    expect(nestedBioHtml).toMatch(/data-testid="route-tab-strip-more"[^>]*data-active="true"/);
    expect(nestedBioHtml).toContain('>Trang bio</span>');

    // English locale renders English labels cleanly.
    const enHtml = renderStrip('/acme/social', { locale: 'en' });
    expect(enHtml).toContain('>More...</span>');

    // Tax route tab strip includes scroll fade, trailing padding, and scroll-padding-inline (#13621).
    const portalHtml = renderStrip('/acme/portal-invoices', { locale: 'en' });
    expect(portalHtml).toContain('data-tab-group="vat"');
    expect(portalHtml).toContain('Foreign contractor tax (01/NTNN)');
    expect(portalHtml).toContain('scroll-fade-x');
    expect(portalHtml).toContain('scroll-fade-6');
    expect(portalHtml).toContain('pe-6');
    expect(portalHtml).toContain('[scroll-padding-inline:1.5rem]');
  });
});

describe('Flat subsidebars, dynamic 6-row caps, and bottom-pinned app settings (#13301)', () => {
  function renderShell(pathname: string, props: Partial<Parameters<typeof ShellNav>[0]> = {}): string {
    state.pathname = pathname;
    state.searchStr = '';
    setActiveLocale('vi');
    return renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <ShellNav
            slug="acme"
            apps={ALL_APPS}
            app="teamwork"
            badges={{}}
            orgs={[{ orgId: 'o1', slug: 'acme', name: 'Acme' }]}
            email="owner@example.com"
            onOpenPalette={() => undefined}
            paletteKeys="⌘ K"
            notesEnabled
            manager
            {...props}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  }

  it('keeps Teamwork dynamic trees collapsed when inactive and caps object lists at 6 + Xem tất cả when active', () => {
    const eightProjects = Array.from({ length: 8 }, (_, idx) => ({ id: `p-${idx + 1}`, name: `Dự án ${idx + 1}` }));
    const eightLists = Array.from({ length: 8 }, (_, idx) => ({ id: `l-${idx + 1}`, name: `Danh sách ${idx + 1}`, color: 'blue', openCount: 1 }));
    const eightNotebooks = Array.from({ length: 8 }, (_, idx) => ({ id: `nb-${idx + 1}`, name: `Sổ tay ${idx + 1}`, stackName: null, noteCount: 2 }));

    // On /meetings, dynamic trees for my-work, notes, and projects stay collapsed by default.
    const meetingsHtml = renderShell('/acme/meetings', {
      sidebarProjects: eightProjects,
      sidebarMyWork: { inboxCount: 2, lists: eightLists },
      sidebarNotes: { allCount: 5, notebooks: eightNotebooks },
    });
    expect(meetingsHtml).not.toContain('data-testid="sidebar-my-work-list"');
    expect(meetingsHtml).not.toContain('data-testid="sidebar-notes-list"');
    expect(meetingsHtml).not.toContain('data-testid="sidebar-projects-list"');
    expect(meetingsHtml).toContain('data-testid="sidebar-teamwork-settings-footer"');
    expect(meetingsHtml).toContain('data-app-settings="teamwork"');
    expect(meetingsHtml).toContain('href="/acme/settings/security#meeting-platforms"');

    // On /projects, projects tree auto-expands, renders 6 rows, and adds Xem tất cả.
    const projectsHtml = renderShell('/acme/projects', { sidebarProjects: eightProjects });
    expect(projectsHtml).toContain('data-testid="sidebar-project-item-p-6"');
    expect(projectsHtml).not.toContain('data-testid="sidebar-project-item-p-7"');
    expect(projectsHtml).toContain('data-testid="sidebar-projects-view-all"');

    // On /my-work, personal lists cap at 6 + Xem tất cả.
    const myWorkHtml = renderShell('/acme/my-work', { sidebarMyWork: { inboxCount: 1, lists: eightLists } });
    expect(myWorkHtml).toContain('data-testid="sidebar-my-work-list-l-6"');
    expect(myWorkHtml).not.toContain('data-testid="sidebar-my-work-list-l-7"');
    expect(myWorkHtml).toContain('data-testid="sidebar-my-work-view-all"');

    // On /notes, notebooks cap at 6 + Xem tất cả.
    const notesHtml = renderShell('/acme/notes', { sidebarNotes: { allCount: 10, notebooks: eightNotebooks } });
    expect(notesHtml).toContain('data-testid="sidebar-notes-notebook-nb-6"');
    expect(notesHtml).not.toContain('data-testid="sidebar-notes-notebook-nb-7"');
    expect(notesHtml).toContain('data-testid="sidebar-notes-view-all"');
  });

  it('caps eSign folders at 6 + Xem tất cả and hides folders section when empty', () => {
    const emptyFolders = renderShell('/acme/sign/envelopes', {
      app: 'sign',
      sidebarSign: {
        canWrite: true,
        actionNeededCount: 0,
        waitingCount: 0,
        scheduledCount: 0,
        completedCount: 0,
        draftCount: 0,
        starredCount: 0,
        folders: [],
      },
    });
    expect(emptyFolders).not.toContain('data-testid="sidebar-sign-folders"');
    expect(emptyFolders).not.toContain('data-testid="sidebar-sign-shortcuts"');
    expect(emptyFolders).toContain('data-app-settings="sign"');

    const manyFolders = renderShell('/acme/sign/envelopes', {
      app: 'sign',
      sidebarSign: {
        canWrite: true,
        actionNeededCount: 0,
        waitingCount: 0,
        scheduledCount: 0,
        completedCount: 0,
        draftCount: 0,
        starredCount: 0,
        folders: Array.from({ length: 8 }, (_, idx) => ({ id: `f-${idx + 1}`, name: `Thư mục ${idx + 1}`, envelopeCount: 1 })),
      },
    });
    expect(manyFolders).toContain('data-testid="sidebar-sign-folder-f-6"');
    expect(manyFolders).not.toContain('data-testid="sidebar-sign-folder-f-7"');
    expect(manyFolders).toContain('data-testid="sidebar-sign-folders-view-all"');
  });

  it('gates manager-only bottom app settings links cleanly for non-managers (even with unfiltered OrgLayout SETTINGS_ITEMS) and fails closed by default', () => {
    const allSettings = installedItems(ALL_MODULES, SETTINGS_ITEMS);
    const memberApps = visibleApps(ALL_APPS, MEMBER_VISIBILITY);

    const crmMember = renderShell('/acme/contacts', {
      app: 'crm',
      apps: memberApps,
      settingsItems: allSettings,
      manager: false,
    });
    expect(crmMember).not.toContain('data-app-settings="crm"');

    const financeMember = renderShell('/acme/accounting', {
      app: 'finance',
      apps: memberApps,
      settingsItems: allSettings,
      manager: false,
    });
    expect(financeMember).not.toContain('data-app-settings="finance"');

    const teamworkMember = renderShell('/acme/meetings', {
      app: 'teamwork',
      apps: memberApps,
      settingsItems: allSettings,
      manager: false,
    });
    expect(teamworkMember).not.toContain('data-app-settings="teamwork"');

    const marketingMember = renderShell('/acme/social', {
      app: 'marketing',
      apps: memberApps,
      settingsItems: allSettings,
      manager: false,
    });
    expect(marketingMember).not.toContain('data-testid="sidebar-marketing-settings-trigger"');

    // Failing closed when manager prop is omitted directly on ShellNav.
    state.pathname = '/acme/accounting';
    const omittedManagerHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <ShellNav
            slug="acme"
            apps={ALL_APPS}
            app="finance"
            settingsItems={allSettings}
            badges={{}}
            orgs={[{ orgId: 'o1', slug: 'acme', name: 'Acme' }]}
            email="member@example.com"
            onOpenPalette={() => undefined}
            paletteKeys="⌘ K"
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(omittedManagerHtml).not.toContain('data-app-settings="finance"');
  });

  it('pins Cài đặt Lịch to the bottom footer of CalendarSidebar in vi and en', () => {
    const renderCalendarSidebar = (locale: 'vi' | 'en') => {
      setActiveLocale(locale);
      try {
        return renderToStaticMarkup(
          <I18nProvider>
            <CalendarSidebar
              slug="acme"
              anchorYmd="2026-12-27"
              todayYmd="2026-12-27"
              eventDays={new Set<string>()}
              enabledLayers={['my_calendar', 'my_tasks', 'meetings']}
              layerMeta={{}}
              providers={[]}
              connections={[]}
              connectionsReady
              connectingGoogle={false}
              canConnectCalendar={false}
              onSelectDate={() => undefined}
              onToggleLayer={() => undefined}
              onConnectGoogle={() => undefined}
            />
          </I18nProvider>,
        );
      } finally {
        setActiveLocale('vi');
      }
    };

    const viCal = renderCalendarSidebar('vi');
    expect(viCal).toContain('data-testid="calendar-settings-link"');
    expect(viCal).toContain('href="/acme/settings/sales#booking-settings"');
    expect(viCal).toContain('mt-auto shrink-0 border-t border-border pt-2');
    expect(viCal).toContain('>Cài đặt Lịch</span>');

    const enCal = renderCalendarSidebar('en');
    expect(enCal).toContain('>Calendar settings</span>');
  });

  it('keeps 1:1 VI/EN i18n parity for Slice 2 keys without em dashes', () => {
    expect(Object.keys(viMessages.nav.appSettings).sort()).toEqual(Object.keys(enMessages.nav.appSettings).sort());
    const slice2Strings = [
      viMessages.nav.routeTabsMore,
      enMessages.nav.routeTabsMore,
      viMessages.calendarScreen.calendarSettings,
      enMessages.calendarScreen.calendarSettings,
      ...Object.values(viMessages.nav.appSettings),
      ...Object.values(enMessages.nav.appSettings),
    ];
    for (const value of slice2Strings) {
      expect(value.trim().length).toBeGreaterThan(0);
      expect(value).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
