// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Engage nested collapsible secondary sidebar tree.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import {
  ENGAGE_SIDEBAR_EXPANDED_KEYS,
  activeEngageContactsItem,
  activeEngageEmailItem,
  activeEngageInboxBucket,
  activeEngageSocialItem,
  getEngageSidebarGroupExpanded,
  setEngageSidebarGroupExpanded,
} from '../src/lib/engage-nav-prefs.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pathname: '/acme/social/inbox',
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
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
    children: React.ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, ...anchor } = rest;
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
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: state.pathname, searchStr: state.searchStr }),
  useNavigate: () => () => Promise.resolve(),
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
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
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

const { ShellNav } = await import('../src/components/app-nav.tsx');
const allApps = installedApps(Object.keys(MODULE_SCREENS) as Array<keyof typeof MODULE_SCREENS>);

function renderEngageNav({
  pathname = '/acme/social/inbox',
  searchStr = '',
  locale = 'vi',
  app = 'crm',
  sidebarEngage,
}: {
  pathname?: string;
  searchStr?: string;
  locale?: 'vi' | 'en';
  app?: 'crm' | 'marketing' | 'teamwork';
  sidebarEngage?: { newCount?: number; pendingCount?: number };
} = {}): string {
  state.pathname = pathname;
  state.searchStr = searchStr;
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <ShellNav
            slug="acme"
            apps={allApps}
            app={app}
            badges={{}}
            sidebarEngage={sidebarEngage}
            orgs={[{ orgId: 'org-1', slug: 'acme', name: 'Acme' }]}
            email="owner@example.com"
            onOpenPalette={() => {}}
            paletteKeys="⌘ K"
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

function stubBrowserStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const listeners = new Map<string, Set<EventListener>>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  const win = {
    localStorage,
    location: { pathname: '/', search: '' },
    addEventListener: (type: string, fn: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: Event) => {
      listeners.get(event.type)?.forEach((fn) => fn(event));
      return true;
    },
  };
  vi.stubGlobal('window', win);
  return { store, win };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CRM and Marketing secondary sidebar collapsible trees', () => {
  it('renders collapsible CRM (Inbox + Contacts) and Marketing (Social + Email) groups with vertical guide lines, live counts, and 44px mobile targets', () => {
    const crmHtml = renderEngageNav({
      pathname: '/acme/social/inbox',
      app: 'crm',
      sidebarEngage: { newCount: 12, pendingCount: 4 },
    });
    const mktHtml = renderEngageNav({
      pathname: '/acme/social',
      app: 'marketing',
    });

    // Toggles and nested lists are present and expanded by default in their respective apps.
    expect(crmHtml).toContain('data-testid="sidebar-engage-inbox-toggle"');
    expect(crmHtml).toContain('data-testid="sidebar-engage-inbox-list"');
    expect(crmHtml).toContain('data-testid="sidebar-engage-contacts-toggle"');
    expect(crmHtml).toContain('data-testid="sidebar-engage-contacts-list"');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-toggle"');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-list"');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-toggle"');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-list"');

    // Vertical guide lines matching Ludy Cong tac.
    expect(crmHtml).toContain('border-l border-sidebar-border pl-2');
    // Mobile 44px touch targets.
    expect(crmHtml).toContain('min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-[13px] leading-5 transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8 md:py-1');

    // Inbox sub-items, hrefs, and live counts.
    expect(crmHtml).toContain('data-testid="sidebar-engage-inbox-new"');
    expect(crmHtml).toContain('href="/acme/social/inbox"');
    expect(crmHtml).toContain('>Mới</span><span class="text-xs tabular-nums text-current">12</span>');
    expect(crmHtml).toContain('data-testid="sidebar-engage-inbox-pending"');
    expect(crmHtml).toContain('href="/acme/social/inbox?status=pending"');
    expect(crmHtml).toContain('>Đang chờ</span><span class="text-xs tabular-nums text-subtle-foreground">4</span>');
    expect(crmHtml).toContain('data-testid="sidebar-engage-inbox-resolved"');
    expect(crmHtml).toContain('href="/acme/social/inbox?status=resolved"');
    expect(crmHtml).toContain('>Đã xong</span>');

    // CRM and Marketing section headings are rendered cleanly (#7772, #8777).
    expect(crmHtml).toContain('>Hộp thư</p>');
    expect(crmHtml).toContain('>CRM</p>');
    expect(mktHtml).toContain('>Marketing</p>');
    expect(mktHtml).toContain('>Báo cáo</p>');

    // Contacts sub-items.
    expect(crmHtml).toContain('data-testid="sidebar-engage-contacts-people"');
    expect(crmHtml).toContain('href="/acme/contacts"');
    expect(crmHtml).toContain('>Người liên hệ</span>');
    expect(crmHtml).toContain('data-testid="sidebar-engage-contacts-companies"');
    expect(crmHtml).toContain('href="/acme/companies"');
    expect(crmHtml).toContain('>Công ty</span>');

    // Social sub-items (including Post updates promoted from retired ScreenTabs, #7972).
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-calendar"');
    expect(mktHtml).toContain('href="/acme/social"');
    expect(mktHtml).toContain('>Lịch đăng</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-campaigns"');
    expect(mktHtml).toContain('href="/acme/social/campaigns"');
    expect(mktHtml).toContain('>Chiến dịch đa kênh</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-notifications"');
    expect(mktHtml).toContain('href="/acme/social/notifications"');
    expect(mktHtml).toContain('>Thông báo bài đăng</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-channels"');
    expect(mktHtml).toContain('href="/acme/social/channels"');
    expect(mktHtml).toContain('>Kênh đã kết nối</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-ideas"');
    expect(mktHtml).toContain('href="/acme/social/ideas"');
    expect(mktHtml).toContain('>Ý tưởng</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-bio"');
    expect(mktHtml).toContain('href="/acme/social/bio"');
    expect(mktHtml).toContain('>Trang bio</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-landingPages"');
    expect(mktHtml).toContain('href="/acme/social/landing-pages"');
    expect(mktHtml).toContain('>Trang đích</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-qrStudio"');
    expect(mktHtml).toContain('href="/acme/social/qr-studio"');
    expect(mktHtml).toContain('>QR chiến dịch</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-social-feeds"');
    expect(mktHtml).toContain('href="/acme/social/feeds"');
    expect(mktHtml).toContain('>Nguồn tin</span>');

    // Email Marketing sub-items (#8767).
    expect(mktHtml).toContain('>Email Marketing</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-campaigns"');
    expect(mktHtml).toContain('href="/acme/email?tab=campaigns"');
    expect(mktHtml).toContain('>Chiến dịch</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-audiences"');
    expect(mktHtml).toContain('href="/acme/email?tab=audiences"');
    expect(mktHtml).toContain('>Đối tượng &amp; Danh bạ</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-templates"');
    expect(mktHtml).toContain('href="/acme/email?tab=templates"');
    expect(mktHtml).toContain('>Mẫu thư</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-topics"');
    expect(mktHtml).toContain('href="/acme/email?tab=topics"');
    expect(mktHtml).toContain('>Biểu mẫu &amp; Chủ đề</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-domains"');
    expect(mktHtml).toContain('href="/acme/email?tab=domains"');
    expect(mktHtml).toContain('>Tên miền gửi</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-messages"');
    expect(mktHtml).toContain('href="/acme/email?tab=messages"');
    expect(mktHtml).toContain('>Nhật ký gửi</span>');
    expect(mktHtml).toContain('data-testid="sidebar-engage-email-api"');
    expect(mktHtml).toContain('href="/acme/email?tab=api"');
    expect(mktHtml).toContain('>Email API</span>');

    // Deals stays a clean single top-level row with no toggle button.
    expect(crmHtml).toContain('href="/acme/deals"');
    expect(crmHtml).not.toContain('sidebar-engage-deals-toggle');
  });

  it('omits tabular count badges when counts are 0 or undefined', () => {
    const zeroHtml = renderEngageNav({ sidebarEngage: { newCount: 0, pendingCount: 0 } });
    expect(zeroHtml).not.toContain('text-xs tabular-nums');

    const emptyHtml = renderEngageNav();
    expect(emptyHtml).not.toContain('text-xs tabular-nums');
  });

  it('tracks active highlight across inbox statuses, contacts/companies, and social sub-routes while keeping aria-current="page" on the top-level item', () => {
    // Pure helper checks.
    expect(activeEngageInboxBucket('/acme/social/inbox', '')).toBe('new');
    expect(activeEngageInboxBucket('/acme/social/inbox', '?status=new')).toBe('new');
    expect(activeEngageInboxBucket('/acme/social/inbox', '?status=pending')).toBe('pending');
    expect(activeEngageInboxBucket('/acme/social/inbox', '?status=resolved')).toBe('resolved');
    expect(activeEngageInboxBucket('/acme/social', '')).toBeNull();

    expect(activeEngageContactsItem('/acme/contacts')).toBe('contacts');
    expect(activeEngageContactsItem('/acme/contacts/import')).toBe('contacts');
    expect(activeEngageContactsItem('/acme/companies')).toBe('companies');
    expect(activeEngageContactsItem('/acme/deals')).toBeNull();

    expect(activeEngageSocialItem('/acme/social')).toBe('calendar');
    expect(activeEngageSocialItem('/acme/social/campaigns')).toBe('campaigns');
    expect(activeEngageSocialItem('/acme/social/new')).toBe('calendar');
    expect(activeEngageSocialItem('/acme/social/11111111-1111-4111-8111-111111111111')).toBe('calendar');
    expect(activeEngageSocialItem('/acme/social/channels')).toBe('channels');
    expect(activeEngageSocialItem('/acme/social/ideas')).toBe('ideas');
    expect(activeEngageSocialItem('/acme/social/bio')).toBe('bio');
    expect(activeEngageSocialItem('/acme/social/qr-studio')).toBe('qrStudio');
    expect(activeEngageSocialItem('/acme/social/feeds')).toBe('feeds');
    expect(activeEngageSocialItem('/acme/social/inbox')).toBeNull();

    expect(activeEngageEmailItem('/acme/email', '')).toBe('campaigns');
    expect(activeEngageEmailItem('/acme/email', '?tab=campaigns')).toBe('campaigns');
    expect(activeEngageEmailItem('/acme/email', '?tab=sequences')).toBe('campaigns');
    expect(activeEngageEmailItem('/acme/email', '?tab=audiences')).toBe('audiences');
    expect(activeEngageEmailItem('/acme/email', '?tab=contacts')).toBe('audiences');
    expect(activeEngageEmailItem('/acme/email', '?tab=import')).toBe('audiences');
    expect(activeEngageEmailItem('/acme/email', '?tab=templates')).toBe('templates');
    expect(activeEngageEmailItem('/acme/email', '?tab=topics')).toBe('topics');
    expect(activeEngageEmailItem('/acme/email', '?tab=domains')).toBe('domains');
    expect(activeEngageEmailItem('/acme/email', '?tab=messages')).toBe('messages');
    expect(activeEngageEmailItem('/acme/email', '?tab=api')).toBe('api');
    expect(activeEngageEmailItem('/acme/social', '')).toBeNull();

    // Rendered active checks: top-level keeps aria-current="page", active nested child gets data-active="true" & aria-current="location".
    const pendingHtml = renderEngageNav({ pathname: '/acme/social/inbox', searchStr: '?status=pending' });
    expect(pendingHtml).toMatch(/href="\/acme\/social\/inbox"[^>]*aria-current="page"/);
    expect(pendingHtml).toMatch(/data-testid="sidebar-engage-inbox-pending"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(pendingHtml).not.toMatch(/data-testid="sidebar-engage-inbox-new"[^>]*data-active="true"/);

    const companiesHtml = renderEngageNav({ pathname: '/acme/companies' });
    expect(companiesHtml).toMatch(/href="\/acme\/contacts"[^>]*aria-current="page"/);
    expect(companiesHtml).toMatch(/data-testid="sidebar-engage-contacts-companies"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(companiesHtml).not.toMatch(/data-testid="sidebar-engage-contacts-people"[^>]*data-active="true"/);

    const ideasHtml = renderEngageNav({ pathname: '/acme/social/ideas', app: 'marketing' });
    expect(ideasHtml).toMatch(/href="\/acme\/social"[^>]*aria-current="page"/);
    expect(ideasHtml).toMatch(/data-testid="sidebar-engage-social-ideas"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(ideasHtml).not.toMatch(/data-testid="sidebar-engage-social-calendar"[^>]*data-active="true"/);

    const emailTopicsHtml = renderEngageNav({ pathname: '/acme/email', searchStr: '?tab=topics', app: 'marketing' });
    expect(emailTopicsHtml).toMatch(/href="\/acme\/email"[^>]*aria-current="page"/);
    expect(emailTopicsHtml).toMatch(/data-testid="sidebar-engage-email-topics"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(emailTopicsHtml).not.toMatch(/data-testid="sidebar-engage-email-campaigns"[^>]*data-active="true"/);

    const emailApiHtml = renderEngageNav({ pathname: '/acme/email', searchStr: '?tab=api', app: 'marketing' });
    expect(emailApiHtml).toMatch(/href="\/acme\/email"[^>]*aria-current="page"/);
    expect(emailApiHtml).toMatch(/data-testid="sidebar-engage-email-api"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(emailApiHtml).not.toMatch(/data-testid="sidebar-engage-email-messages"[^>]*data-active="true"/);

    const emailSequencesHtml = renderEngageNav({ pathname: '/acme/email', searchStr: '?tab=sequences', app: 'marketing' });
    expect(emailSequencesHtml).toMatch(/data-testid="sidebar-engage-email-campaigns"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(emailSequencesHtml).not.toMatch(/data-testid="sidebar-engage-email-audiences"[^>]*data-active="true"/);

    for (const tab of ['contacts', 'import'] as const) {
      const html = renderEngageNav({ pathname: '/acme/email', searchStr: `?tab=${tab}`, app: 'marketing' });
      expect(html).toMatch(/data-testid="sidebar-engage-email-audiences"[^>]*data-active="true"[^>]*aria-current="location"/);
      expect(html).not.toMatch(/data-testid="sidebar-engage-email-campaigns"[^>]*data-active="true"/);
    }
  });

  it('persists expand/collapse state in localStorage and hides collapsed sub-trees', () => {
    const { store } = stubBrowserStorage();

    expect(getEngageSidebarGroupExpanded('inbox')).toBe(true);
    expect(getEngageSidebarGroupExpanded('contacts')).toBe(true);
    expect(getEngageSidebarGroupExpanded('social')).toBe(true);
    expect(getEngageSidebarGroupExpanded('email')).toBe(true);

    setEngageSidebarGroupExpanded('inbox', false);
    setEngageSidebarGroupExpanded('social', false);
    setEngageSidebarGroupExpanded('email', false);
    expect(store.get(ENGAGE_SIDEBAR_EXPANDED_KEYS.inbox)).toBe('false');
    expect(store.get(ENGAGE_SIDEBAR_EXPANDED_KEYS.social)).toBe('false');
    expect(store.get(ENGAGE_SIDEBAR_EXPANDED_KEYS.email)).toBe('false');
    expect(getEngageSidebarGroupExpanded('inbox')).toBe(false);
    expect(getEngageSidebarGroupExpanded('contacts')).toBe(true);
    expect(getEngageSidebarGroupExpanded('social')).toBe(false);
    expect(getEngageSidebarGroupExpanded('email')).toBe(false);

    // Falls back safely when localStorage throws (private mode).
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('SecurityError');
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    });
    expect(getEngageSidebarGroupExpanded('inbox')).toBe(true);
    expect(() => setEngageSidebarGroupExpanded('inbox', false)).not.toThrow();
  });

  it('renders English labels cleanly when locale is en and omits CRM/Marketing trees in other apps', () => {
    const enCrmHtml = renderEngageNav({ pathname: '/acme/social/inbox', app: 'crm', locale: 'en' });
    const enMktHtml = renderEngageNav({ pathname: '/acme/social', app: 'marketing', locale: 'en' });
    expect(enCrmHtml).toContain('>New</span>');
    expect(enCrmHtml).toContain('>Pending</span>');
    expect(enCrmHtml).toContain('>Resolved</span>');
    expect(enCrmHtml).toContain('>Inbox</p>');
    expect(enCrmHtml).toContain('>CRM</p>');
    expect(enCrmHtml).toContain('>Contacts</span>');
    expect(enCrmHtml).toContain('>Companies</span>');
    expect(enMktHtml).toContain('>Marketing</p>');
    expect(enMktHtml).toContain('>Reports</p>');
    expect(enMktHtml).toContain('>Schedule</span>');
    expect(enMktHtml).toContain('>Connected channels</span>');
    expect(enMktHtml).toContain('>Ideas</span>');
    expect(enMktHtml).toContain('>Bio page</span>');
    expect(enMktHtml).toContain('>Campaign QR</span>');
    expect(enMktHtml).toContain('>Feeds</span>');
    expect(enMktHtml).toContain('>Email Marketing</span>');
    expect(enMktHtml).toContain('>Campaigns</span>');
    expect(enMktHtml).toContain('>Audiences &amp; Contacts</span>');
    expect(enMktHtml).toContain('>Templates</span>');
    expect(enMktHtml).toContain('>Forms &amp; Topics</span>');
    expect(enMktHtml).toContain('>Sender Domains</span>');
    expect(enMktHtml).toContain('>Message Log</span>');
    expect(enMktHtml).toContain('>Email API</span>');

    const teamworkHtml = renderEngageNav({ pathname: '/acme/tasks', app: 'teamwork' });
    expect(teamworkHtml).not.toContain('sidebar-engage-inbox-toggle');
    expect(teamworkHtml).not.toContain('sidebar-engage-contacts-toggle');
    expect(teamworkHtml).not.toContain('sidebar-engage-social-toggle');
    expect(teamworkHtml).not.toContain('sidebar-engage-email-toggle');
  });
});
