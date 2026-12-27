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
            manager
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

describe('CRM and Marketing flat 1-level subsidebars and bottom-pinned app settings (#13301)', () => {
  it('renders flat CRM (4 items + bottom Cài đặt CRM) and flat Marketing (4 items + bottom Cài đặt Marketing) with zero nested engage trees', () => {
    const crmHtml = renderEngageNav({
      pathname: '/acme/contacts',
      app: 'crm',
      sidebarEngage: { newCount: 12, pendingCount: 4 },
    });
    const mktHtml = renderEngageNav({
      pathname: '/acme/social',
      app: 'marketing',
    });

    // All static 2-level engage sidebar trees are retired.
    for (const removed of [
      'sidebar-engage-inbox-toggle',
      'sidebar-engage-inbox-list',
      'sidebar-engage-contacts-toggle',
      'sidebar-engage-contacts-list',
      'sidebar-engage-social-toggle',
      'sidebar-engage-social-list',
      'sidebar-engage-ads-toggle',
      'sidebar-engage-ads-list',
      'sidebar-engage-email-toggle',
      'sidebar-engage-email-list',
    ]) {
      expect(crmHtml, removed).not.toContain(removed);
      expect(mktHtml, removed).not.toContain(removed);
    }

    // CRM and Marketing section headings are preserved cleanly.
    expect(crmHtml).toContain('>Hộp thư</p>');
    expect(crmHtml).toContain('>CRM</p>');
    expect(mktHtml).toContain('>Marketing</p>');
    expect(mktHtml).toContain('>Báo cáo</p>');

    // CRM flat items + bottom-pinned Cài đặt CRM link.
    expect(crmHtml).toContain('href="/acme/social/inbox"');
    expect(crmHtml).toContain('href="/acme/contacts"');
    expect(crmHtml).toContain('href="/acme/deals"');
    expect(crmHtml).toContain('href="/acme/bookings"');
    expect(crmHtml).toContain('data-testid="sidebar-app-settings-link"');
    expect(crmHtml).toContain('data-app-settings="crm"');
    expect(crmHtml).toContain('href="/acme/settings/sales"');
    expect(crmHtml).toContain('>Cài đặt CRM</span>');

    // Marketing flat items + bottom-pinned Cài đặt Marketing trigger.
    expect(mktHtml).toContain('href="/acme/social"');
    expect(mktHtml).toContain('href="/acme/ads"');
    expect(mktHtml).toContain('href="/acme/email"');
    expect(mktHtml).toContain('href="/acme/reports"');
    expect(mktHtml).toContain('data-testid="sidebar-marketing-settings-trigger"');
    expect(mktHtml).toContain('>Cài đặt Marketing</span>');

    // Mobile 44px touch targets remain on sidebar rows and settings footers.
    expect(crmHtml).toContain('min-h-11');
    expect(mktHtml).toContain('min-h-11');
  });

  it('tracks active highlight helpers for engage nav prefs and highlights bottom Marketing settings on setup routes', () => {
    // Pure helper checks preserved for engage-nav-prefs coverage.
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

    // Top-level menu item keeps aria-current="page" on sibling tab routes.
    const companiesHtml = renderEngageNav({ pathname: '/acme/companies', app: 'crm' });
    expect(companiesHtml).toMatch(/href="\/acme\/contacts"[^>]*aria-current="page"/);

    const ideasHtml = renderEngageNav({ pathname: '/acme/social/ideas', app: 'marketing' });
    expect(ideasHtml).toMatch(/href="\/acme\/social"[^>]*aria-current="page"/);

    const emailTopicsHtml = renderEngageNav({ pathname: '/acme/email', searchStr: '?tab=topics', app: 'marketing' });
    expect(emailTopicsHtml).toMatch(/href="\/acme\/email"[^>]*aria-current="page"/);

    // Setup routes highlight the bottom-pinned Cài đặt Marketing trigger with aria-current="page" instead of daily nav items.
    const channelsHtml = renderEngageNav({ pathname: '/acme/social/channels', app: 'marketing' });
    expect(channelsHtml).toMatch(/data-testid="sidebar-marketing-settings-trigger"[^>]*data-active="true"[^>]*aria-current="page"/);

    const emailApiHtml = renderEngageNav({ pathname: '/acme/email', searchStr: '?tab=api', app: 'marketing' });
    expect(emailApiHtml).toMatch(/data-testid="sidebar-marketing-settings-trigger"[^>]*data-active="true"[^>]*aria-current="page"/);
    expect(emailApiHtml).not.toMatch(/href="\/acme\/email"[^>]*aria-current="page"/);
  });

  it('persists expand/collapse preference helpers in localStorage safely', () => {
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

  it('renders English labels cleanly when locale is en and omits Marketing settings trigger in other apps', () => {
    const enCrmHtml = renderEngageNav({ pathname: '/acme/contacts', app: 'crm', locale: 'en' });
    const enMktHtml = renderEngageNav({ pathname: '/acme/social', app: 'marketing', locale: 'en' });
    expect(enCrmHtml).toContain('>Inbox</p>');
    expect(enCrmHtml).toContain('>CRM</p>');
    expect(enCrmHtml).toContain('>CRM settings</span>');
    expect(enMktHtml).toContain('>Marketing</p>');
    expect(enMktHtml).toContain('>Reports</p>');
    expect(enMktHtml).toContain('>Email Marketing</span>');
    expect(enMktHtml).toContain('>Marketing settings</span>');

    const teamworkHtml = renderEngageNav({ pathname: '/acme/tasks', app: 'teamwork' });
    expect(teamworkHtml).not.toContain('sidebar-marketing-settings-trigger');
    expect(teamworkHtml).not.toContain('data-app-settings="crm"');
  });
});
