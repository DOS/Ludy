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
  pathname: '/o/acme/social/inbox',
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
  pathname = '/o/acme/social/inbox',
  searchStr = '',
  locale = 'vi',
  app = 'engage',
  sidebarEngage,
}: {
  pathname?: string;
  searchStr?: string;
  locale?: 'vi' | 'en';
  app?: 'engage' | 'teamwork';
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

describe('Engage secondary sidebar collapsible tree', () => {
  it('renders all collapsible Engage groups (inbox, contacts, social, email) with vertical guide lines, live counts, and 44px mobile targets', () => {
    const html = renderEngageNav({
      pathname: '/o/acme/social/inbox',
      sidebarEngage: { newCount: 12, pendingCount: 4 },
    });

    // All 3 toggles and nested lists are present and expanded by default.
    expect(html).toContain('data-testid="sidebar-engage-inbox-toggle"');
    expect(html).toContain('data-testid="sidebar-engage-inbox-list"');
    expect(html).toContain('data-testid="sidebar-engage-contacts-toggle"');
    expect(html).toContain('data-testid="sidebar-engage-contacts-list"');
    expect(html).toContain('data-testid="sidebar-engage-social-toggle"');
    expect(html).toContain('data-testid="sidebar-engage-social-list"');
    expect(html).toContain('data-testid="sidebar-engage-email-toggle"');
    expect(html).toContain('data-testid="sidebar-engage-email-list"');

    // Vertical guide lines matching Ludy Cong tac.
    expect(html).toContain('border-l border-sidebar-border pl-2');
    // Mobile 44px touch targets.
    expect(html).toContain('min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs');

    // Inbox sub-items, hrefs, and live counts.
    expect(html).toContain('data-testid="sidebar-engage-inbox-new"');
    expect(html).toContain('href="/o/acme/social/inbox"');
    expect(html).toContain('>Mới</span><span class="text-xs text-subtle-foreground tabular-nums">12</span>');
    expect(html).toContain('data-testid="sidebar-engage-inbox-pending"');
    expect(html).toContain('href="/o/acme/social/inbox?status=pending"');
    expect(html).toContain('>Đang chờ</span><span class="text-xs text-subtle-foreground tabular-nums">4</span>');
    expect(html).toContain('data-testid="sidebar-engage-inbox-resolved"');
    expect(html).toContain('href="/o/acme/social/inbox?status=resolved"');
    expect(html).toContain('>Đã xong</span>');

    // All 4 Engage section headings are rendered cleanly (Audit Wave 1C, #7772).
    expect(html).toContain('>Hộp thư</p>');
    expect(html).toContain('>CRM</p>');
    expect(html).toContain('>Marketing</p>');
    expect(html).toContain('>Báo cáo</p>');

    // Contacts sub-items.
    expect(html).toContain('data-testid="sidebar-engage-contacts-people"');
    expect(html).toContain('href="/o/acme/contacts"');
    expect(html).toContain('>Người liên hệ</span>');
    expect(html).toContain('data-testid="sidebar-engage-contacts-companies"');
    expect(html).toContain('href="/o/acme/companies"');
    expect(html).toContain('>Công ty</span>');

    // Social sub-items (including Post updates promoted from retired ScreenTabs, #7972).
    expect(html).toContain('data-testid="sidebar-engage-social-calendar"');
    expect(html).toContain('href="/o/acme/social"');
    expect(html).toContain('>Lịch đăng</span>');
    expect(html).toContain('data-testid="sidebar-engage-social-notifications"');
    expect(html).toContain('href="/o/acme/social/notifications"');
    expect(html).toContain('>Thông báo bài đăng</span>');
    expect(html).toContain('data-testid="sidebar-engage-social-channels"');
    expect(html).toContain('href="/o/acme/social/channels"');
    expect(html).toContain('>Kênh đã kết nối</span>');
    expect(html).toContain('data-testid="sidebar-engage-social-ideas"');
    expect(html).toContain('href="/o/acme/social/ideas"');
    expect(html).toContain('>Ý tưởng</span>');
    expect(html).toContain('data-testid="sidebar-engage-social-bio"');
    expect(html).toContain('href="/o/acme/social/bio"');
    expect(html).toContain('>Trang bio</span>');
    expect(html).toContain('data-testid="sidebar-engage-social-feeds"');
    expect(html).toContain('href="/o/acme/social/feeds"');
    expect(html).toContain('>Nguồn tin</span>');

    // Email Marketing sub-items (#8767).
    expect(html).toContain('>Email Marketing</span>');
    expect(html).toContain('data-testid="sidebar-engage-email-campaigns"');
    expect(html).toContain('href="/o/acme/email?tab=campaigns"');
    expect(html).toContain('>Chiến dịch</span>');
    expect(html).toContain('data-testid="sidebar-engage-email-audiences"');
    expect(html).toContain('href="/o/acme/email?tab=audiences"');
    expect(html).toContain('>Đối tượng &amp; Danh bạ</span>');
    expect(html).toContain('data-testid="sidebar-engage-email-templates"');
    expect(html).toContain('href="/o/acme/email?tab=templates"');
    expect(html).toContain('>Mẫu thư</span>');
    expect(html).toContain('data-testid="sidebar-engage-email-topics"');
    expect(html).toContain('href="/o/acme/email?tab=topics"');
    expect(html).toContain('>Biểu mẫu &amp; Chủ đề</span>');
    expect(html).toContain('data-testid="sidebar-engage-email-domains"');
    expect(html).toContain('href="/o/acme/email?tab=domains"');
    expect(html).toContain('>Tên miền gửi</span>');
    expect(html).toContain('data-testid="sidebar-engage-email-messages"');
    expect(html).toContain('href="/o/acme/email?tab=messages"');
    expect(html).toContain('>Nhật ký gửi</span>');

    // Deals stays a clean single top-level row with no toggle button.
    expect(html).toContain('href="/o/acme/deals"');
    expect(html).not.toContain('sidebar-engage-deals-toggle');
  });

  it('omits tabular count badges when counts are 0 or undefined', () => {
    const zeroHtml = renderEngageNav({ sidebarEngage: { newCount: 0, pendingCount: 0 } });
    expect(zeroHtml).not.toContain('text-xs text-subtle-foreground tabular-nums');

    const emptyHtml = renderEngageNav();
    expect(emptyHtml).not.toContain('text-xs text-subtle-foreground tabular-nums');
  });

  it('tracks active highlight across inbox statuses, contacts/companies, and social sub-routes while keeping aria-current="page" on the top-level item', () => {
    // Pure helper checks.
    expect(activeEngageInboxBucket('/o/acme/social/inbox', '')).toBe('new');
    expect(activeEngageInboxBucket('/o/acme/social/inbox', '?status=new')).toBe('new');
    expect(activeEngageInboxBucket('/o/acme/social/inbox', '?status=pending')).toBe('pending');
    expect(activeEngageInboxBucket('/o/acme/social/inbox', '?status=resolved')).toBe('resolved');
    expect(activeEngageInboxBucket('/o/acme/social', '')).toBeNull();

    expect(activeEngageContactsItem('/o/acme/contacts')).toBe('contacts');
    expect(activeEngageContactsItem('/o/acme/contacts/import')).toBe('contacts');
    expect(activeEngageContactsItem('/o/acme/companies')).toBe('companies');
    expect(activeEngageContactsItem('/o/acme/deals')).toBeNull();

    expect(activeEngageSocialItem('/o/acme/social')).toBe('calendar');
    expect(activeEngageSocialItem('/o/acme/social/new')).toBe('calendar');
    expect(activeEngageSocialItem('/o/acme/social/11111111-1111-4111-8111-111111111111')).toBe('calendar');
    expect(activeEngageSocialItem('/o/acme/social/channels')).toBe('channels');
    expect(activeEngageSocialItem('/o/acme/social/ideas')).toBe('ideas');
    expect(activeEngageSocialItem('/o/acme/social/bio')).toBe('bio');
    expect(activeEngageSocialItem('/o/acme/social/feeds')).toBe('feeds');
    expect(activeEngageSocialItem('/o/acme/social/inbox')).toBeNull();

    expect(activeEngageEmailItem('/o/acme/email', '')).toBe('campaigns');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=campaigns')).toBe('campaigns');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=audiences')).toBe('audiences');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=contacts')).toBe('audiences');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=import')).toBe('audiences');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=templates')).toBe('templates');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=topics')).toBe('topics');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=domains')).toBe('domains');
    expect(activeEngageEmailItem('/o/acme/email', '?tab=messages')).toBe('messages');
    expect(activeEngageEmailItem('/o/acme/social', '')).toBeNull();

    // Rendered active checks: top-level keeps aria-current="page", active nested child gets data-active="true" & aria-current="location".
    const pendingHtml = renderEngageNav({ pathname: '/o/acme/social/inbox', searchStr: '?status=pending' });
    expect(pendingHtml).toMatch(/href="\/o\/acme\/social\/inbox"[^>]*aria-current="page"/);
    expect(pendingHtml).toMatch(/data-testid="sidebar-engage-inbox-pending"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(pendingHtml).not.toMatch(/data-testid="sidebar-engage-inbox-new"[^>]*data-active="true"/);

    const companiesHtml = renderEngageNav({ pathname: '/o/acme/companies' });
    expect(companiesHtml).toMatch(/href="\/o\/acme\/contacts"[^>]*aria-current="page"/);
    expect(companiesHtml).toMatch(/data-testid="sidebar-engage-contacts-companies"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(companiesHtml).not.toMatch(/data-testid="sidebar-engage-contacts-people"[^>]*data-active="true"/);

    const ideasHtml = renderEngageNav({ pathname: '/o/acme/social/ideas' });
    expect(ideasHtml).toMatch(/href="\/o\/acme\/social"[^>]*aria-current="page"/);
    expect(ideasHtml).toMatch(/data-testid="sidebar-engage-social-ideas"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(ideasHtml).not.toMatch(/data-testid="sidebar-engage-social-calendar"[^>]*data-active="true"/);

    const emailTopicsHtml = renderEngageNav({ pathname: '/o/acme/email', searchStr: '?tab=topics' });
    expect(emailTopicsHtml).toMatch(/href="\/o\/acme\/email"[^>]*aria-current="page"/);
    expect(emailTopicsHtml).toMatch(/data-testid="sidebar-engage-email-topics"[^>]*data-active="true"[^>]*aria-current="location"/);
    expect(emailTopicsHtml).not.toMatch(/data-testid="sidebar-engage-email-campaigns"[^>]*data-active="true"/);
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

  it('renders English labels cleanly when locale is en and omits Engage trees in other apps', () => {
    const enHtml = renderEngageNav({ pathname: '/o/acme/social/inbox', locale: 'en' });
    expect(enHtml).toContain('>New</span>');
    expect(enHtml).toContain('>Pending</span>');
    expect(enHtml).toContain('>Resolved</span>');
    expect(enHtml).toContain('>Inbox</p>');
    expect(enHtml).toContain('>CRM</p>');
    expect(enHtml).toContain('>Marketing</p>');
    expect(enHtml).toContain('>Reports</p>');
    expect(enHtml).toContain('>Contacts</span>');
    expect(enHtml).toContain('>Companies</span>');
    expect(enHtml).toContain('>Schedule</span>');
    expect(enHtml).toContain('>Connected channels</span>');
    expect(enHtml).toContain('>Ideas</span>');
    expect(enHtml).toContain('>Bio page</span>');
    expect(enHtml).toContain('>Feeds</span>');
    expect(enHtml).toContain('>Email Marketing</span>');
    expect(enHtml).toContain('>Campaigns</span>');
    expect(enHtml).toContain('>Audiences &amp; Contacts</span>');
    expect(enHtml).toContain('>Templates</span>');
    expect(enHtml).toContain('>Forms &amp; Topics</span>');
    expect(enHtml).toContain('>Sender Domains</span>');
    expect(enHtml).toContain('>Message Log</span>');

    const teamworkHtml = renderEngageNav({ pathname: '/o/acme/tasks', app: 'teamwork' });
    expect(teamworkHtml).not.toContain('sidebar-engage-inbox-toggle');
    expect(teamworkHtml).not.toContain('sidebar-engage-contacts-toggle');
    expect(teamworkHtml).not.toContain('sidebar-engage-social-toggle');
    expect(teamworkHtml).not.toContain('sidebar-engage-email-toggle');
  });
});
