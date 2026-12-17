// SPDX-License-Identifier: AGPL-3.0-only
// The app shell (#3588, SH-1 to SH-7): no stale app menu on the org's own screens, a phone drawer that scrolls as one column, a header that
// fits, 44px targets under the phone breakpoint, a title on the cut-off names, and "hoa don" finding Chứng từ in Ctrl K.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { buttonVariants } from '@ludy/ui/components/button';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { ALL_NAV, NAV_KEYWORDS, SETTINGS_ITEMS, appOfPath, installedApps } from '../src/lib/apps.ts';
import { installedItems } from '../src/lib/modules.ts';
import { filterPalette, type PaletteItem } from '../src/lib/palette.ts';
import { PHONE_TARGET } from '../src/lib/touch-target.ts';

const state = vi.hoisted(() => ({ client: null as unknown as QueryClient, pathname: '/acme/overview', links: [] as Array<{ to: string; onClick?: unknown }> }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: Object.keys(MODULE_SCREENS), mcpEnabled: true, supportUrl: 'mailto:support@example.com', statusPage: true }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: React.ReactNode } & Record<string, unknown>) => {
    state.links.push({ to, onClick: rest.onClick });
    const { activeOptions: _a, ...anchor } = rest;
    return (
      <a href={to.replace('$slug', params?.slug ?? '')} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: state.pathname }),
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
  return { orpc: node([]), client: node([]), clientForOrg: () => node([]), queryClient: state.client, errorMessage: String };
});

const { AccountPanel, ShellNav } = await import('../src/components/app-nav.tsx');
const { GlobalTopBar } = await import('../src/components/global-top-bar.tsx');
const { PhoneHeader } = await import('../src/components/phone-header.tsx');
const { buildQuickCreateItems } = await import('../src/lib/quick-create.ts');

function render(locale: 'vi' | 'en', node: React.ReactNode): string {
  state.client.clear();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

const apps = installedApps(Object.keys(MODULE_SCREENS));
const LONG_NAME = 'Công ty TNHH Thương mại và Dịch vụ Vận tải Quốc tế Sao Mai';
const defaultQuickCreate = buildQuickCreateItems({
  modules: Object.keys(MODULE_SCREENS),
  role: 'owner',
  canCreateTeamTask: true,
  canQuickCapture: true,
});
const shell = (
  pathname: string,
  locale: 'vi' | 'en' = 'vi',
  modules?: readonly string[],
  onNavigate?: () => void,
  extra?: {
    mode?: 'sidebar' | 'drawer';
    secondaryCollapsed?: boolean;
    notesEnabled?: boolean;
    visibleNav?: readonly (typeof ALL_NAV)[number][];
    onOpenQuickCapture?: () => void;
  },
) => {
  state.pathname = pathname;
  state.links = [];
  return render(
    locale,
    <ShellNav
      slug="acme"
      apps={apps}
      app={appOfPath(pathname)}
      {...(modules ? { settingsItems: installedItems(modules, SETTINGS_ITEMS) } : {})}
      badges={{}}
      orgs={[{ orgId: '1', slug: 'acme', name: LONG_NAME }]}
      email="chu.cong.ty@example.com"
      onOpenPalette={() => undefined}
      paletteKeys="Ctrl K"
      quickCreateItems={defaultQuickCreate}
      {...(onNavigate ? { onNavigate } : {})}
      {...extra}
    />,
  );
};

const topBar = (
  pathname: string,
  locale: 'vi' | 'en' = 'vi',
  extra?: {
    hasSecondary?: boolean;
    secondaryCollapsed?: boolean;
    onToggleSecondary?: () => void;
    onOpenQuickCapture?: () => void;
    quickCreate?: typeof defaultQuickCreate;
    unreadNotices?: string | null;
  },
) => {
  state.pathname = pathname;
  state.links = [];
  const hasSecondary = extra?.hasSecondary ?? Boolean(appOfPath(pathname) || pathname.startsWith('/acme/settings'));
  return render(
    locale,
    <GlobalTopBar
      slug="acme"
      pathname={pathname}
      hasSecondary={hasSecondary}
      secondaryCollapsed={extra?.secondaryCollapsed ?? false}
      onToggleSecondary={extra?.onToggleSecondary}
      onOpenPalette={() => undefined}
      paletteKeys="Ctrl K"
      quickCreateItems={extra?.quickCreate ?? defaultQuickCreate}
      onOpenQuickCapture={extra?.onOpenQuickCapture ?? (() => undefined)}
      vyOpen={false}
      onOpenVy={() => undefined}
      canUseVy
      gmName="Vy"
      unreadNotices={extra?.unreadNotices ?? null}
      canViewAiBudgets
      orgs={[{ orgId: '1', slug: 'acme', name: LONG_NAME }]}
      email="chu.cong.ty@example.com"
    />,
  );
};

describe('SH-1: the org\'s own screens show no app menu', () => {
  it.each(['/acme/overview', '/acme/notifications', '/acme/settings', '/acme/settings/members', '/acme/audit', '/acme/personal-data'])('%s belongs to no app', (path) => {
    expect(appOfPath(path)).toBeNull();
  });

  it.each(['/acme/overview', '/acme/notifications', '/acme/personal-data'])('draws the rail and no app or Settings menu on %s, in both languages', (path) => {
    for (const locale of ['vi', 'en'] as const) {
      const html = shell(path, locale);
      // Desktop rail holds navigation destinations (Overview, installed apps, and bottom-pinned Settings); Bell lives in GlobalTopBar.
      expect(html).toContain('aria-label="' + (locale === 'vi' ? 'Ứng dụng' : 'Apps') + '"');
      // No app or Settings menu: not the Cộng tác one the shell used to start with, and not any other app's or Settings'.
      expect(html).not.toContain('Việc nhóm');
      expect(html).not.toContain('Team tasks');
      expect(html).not.toContain('Cộng tác</p>');
      expect(html).not.toContain('Thành viên và quyền');
      expect(html).not.toContain('Members and roles');
      expect(html).not.toMatch(/<section[^>]*aria-label="[^"]*(Cộng tác|Tài chính|CRM|Marketing|Cài đặt|Settings)/);
      // And no app or Settings rail button is marked as active.
      expect(html).not.toContain('aria-current="true"');
    }
  });

  it('marks Overview in the rail and Notifications in GlobalTopBar / mobile drawer with aria-current="page"', () => {
    expect(shell('/acme/overview')).toContain('aria-current="page"');
    expect(topBar('/acme/notifications')).toMatch(/data-testid="topbar-notifications-link"[^>]*aria-current="page"|aria-current="page"[^>]*data-testid="topbar-notifications-link"/);
    expect(shell('/acme/notifications', 'vi', undefined, undefined, { mode: 'drawer' })).toContain('aria-current="page"');
  });

  it('renders the installed Settings sub-pages in the secondary sidebar, highlights rail Settings with aria-current="true", omits topbar-settings-link, and marks only the active sub-page (#4499, #7958)', () => {
    for (const locale of ['vi', 'en'] as const) {
      const desktopBar = topBar('/acme/settings', locale);
      expect(desktopBar).not.toContain('data-testid="topbar-settings-link"');

      const drawerHtml = shell('/acme/settings', locale, undefined, undefined, { mode: 'drawer' });
      const settingsLabel = locale === 'vi' ? 'Cài đặt' : 'Settings';
      const orgLabel = locale === 'vi' ? 'Tổ chức' : 'Organization';
      const membersLabel = locale === 'vi' ? 'Thành viên và quyền' : 'Members and roles';
      expect(drawerHtml).toMatch(new RegExp(`data-testid="app-switcher-trigger"[^>]*>.*?<span class="min-w-0 flex-1 truncate">${settingsLabel}</span>`, 's'));
      expect(drawerHtml).toContain(`aria-label="${settingsLabel}"`);
      expect(drawerHtml).toMatch(new RegExp(`href="/acme/settings"[^>]*data-testid="rail-settings-link"[^>]*aria-current="true"[^>]*>.*?<span class="min-w-0 flex-1 truncate">${settingsLabel}</span>`, 's'));
      expect(drawerHtml).toMatch(new RegExp(`href="/acme/settings"[^>]*aria-current="page"[^>]*>.*?<span[^>]*>${orgLabel}</span>`, 's'));
      expect(drawerHtml).toContain(membersLabel);
      expect(drawerHtml).not.toMatch(/href="\/acme\/settings\/members"[^>]*aria-current="page"/);

      const desktopHtml = shell('/acme/settings', locale);
      expect(desktopHtml).toMatch(new RegExp(`href="/acme/settings"[^>]*data-testid="rail-settings-link"[^>]*aria-current="true"[^>]*>.*?<span class="min-w-0 flex-1 truncate">${settingsLabel}</span>`, 's'));
      expect(desktopHtml).toMatch(new RegExp(`data-testid="app-switcher-trigger"[^>]*>.*?<span class="min-w-0 flex-1 truncate">${settingsLabel}</span>`, 's'));
      expect(desktopHtml).toMatch(new RegExp(`href="/acme/settings"[^>]*aria-current="page"[^>]*>.*?<span[^>]*>${orgLabel}</span>`, 's'));
    }

    expect(topBar('/acme/settings/members', 'vi')).not.toContain('data-testid="topbar-settings-link"');
    const membersDesktopHtml = shell('/acme/settings/members', 'vi');
    expect(membersDesktopHtml).toMatch(/href="\/acme\/settings"[^>]*data-testid="rail-settings-link"[^>]*aria-current="true"[^>]*>.*?<span class="min-w-0 flex-1 truncate">Cài đặt<\/span>/s);
    const onNavigate = vi.fn();
    const membersDrawerHtml = shell('/acme/settings/members', 'vi', undefined, onNavigate, { mode: 'drawer' });
    expect(membersDrawerHtml).toMatch(/href="\/acme\/settings"[^>]*data-testid="rail-settings-link"[^>]*aria-current="true"[^>]*>.*?<span class="min-w-0 flex-1 truncate">Cài đặt<\/span>/s);
    expect(membersDrawerHtml).toMatch(/href="\/acme\/settings\/members"[^>]*aria-current="page"[^>]*>.*?<span[^>]*>Thành viên và quyền<\/span>/s);
    expect(membersDrawerHtml).not.toMatch(/href="\/acme\/settings"[^>]*aria-current="page"[^>]*>.*?<span[^>]*>Tổ chức<\/span>/s);
    expect(membersDrawerHtml).toContain('min-h-11');
    // Every Settings sub-page link calls onNavigate to close the mobile drawer, while the Cài đặt rail anchor stays outside <Link> and keeps it open.
    const settingsLinks = state.links.filter((l) => l.to.startsWith('/$slug/settings'));
    expect(settingsLinks).toHaveLength(8);
    for (const link of settingsLinks) {
      expect(typeof link.onClick).toBe('function');
      (link.onClick as (event: { defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => void)({
        defaultPrevented: true,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      });
    }
    expect(onNavigate).toHaveBeenCalledTimes(settingsLinks.length);

    // Filtered by installed modules: without finance, its Settings items are omitted; Bán hàng (with the booking cards) and Tài khoản của tôi are everyone's (lean nav F9, #4799).
    const kernelOnlyHtml = shell('/acme/settings', 'vi', ['kernel']);
    expect(kernelOnlyHtml).toContain('Tổ chức');
    expect(kernelOnlyHtml).toContain('Thành viên và quyền');
    expect(kernelOnlyHtml).toContain('Bán hàng');
    expect(kernelOnlyHtml).toContain('Tài khoản của tôi');
    expect(kernelOnlyHtml).not.toContain('Báo giá');
    expect(kernelOnlyHtml).not.toContain('Kế toán và thuế');
    expect(kernelOnlyHtml).not.toContain('Kết nối');
  });

  it('still shows the menu of the app a screen belongs to, and shows the active app in the App Switcher', () => {
    const html = shell('/acme/my-work', 'vi', undefined, undefined, { notesEnabled: true });
    // Việc (lean nav F4, #4794; Wave 5 #7972) exposes Việc của nhóm and Việc của tôi inside its 2-level submenu.
    expect(html).toContain('>Việc</span>');
    expect(html).toContain('data-testid="sidebar-tasks-team"');
    expect(html).toContain('data-testid="sidebar-tasks-my-work"');
    expect(html).toMatch(/data-testid="app-switcher-trigger"[^>]*>.*?<span class="min-w-0 flex-1 truncate">Cộng tác<\/span>/s);
  });

  it('shows Tài chính\'s own menu, not the last app\'s, on a deep link into it', () => {
    const html = shell('/acme/journal');
    expect(html).toContain('Sổ sách');
    expect(html).not.toContain('Việc nhóm');
  });
});

describe('SH-2: the phone drawer scrolls as one column', () => {
  it('lets the nav scroll on a phone, keeps the menu from scrolling on its own there, and sizes the column inside to the drawer or its content', () => {
    const html = shell('/acme/journal');
    expect(html).toMatch(/<nav[^>]*class="[^"]*max-md:overflow-y-auto/);
    expect(html).toMatch(/<nav[^>]*class="[^"]*max-md:items-start/);
    // The menu's own scroll (a short laptop window) is switched off under md, so no group hides behind the account block.
    expect(html).toContain('overflow-y-auto max-md:overflow-y-visible');
    expect(html).toContain('max-md:min-h-full');
  });

  it('lists every item of the Tài chính menu, the last one (under "Thêm") included', () => {
    const html = shell('/acme/journal');
    for (const item of ['Bán hàng', 'Mua hàng', 'Ngân hàng', 'Thuế', 'Thêm', 'Hàng hóa', 'Sổ sách']) expect(html).toContain(`>${item}</span>`);
    expect(html).not.toContain('Sổ sách &amp; Thuế');
  });
});

describe('SH-3: the phone header fits', () => {
  const header = (name: string | undefined, locale: 'vi' | 'en' = 'vi') =>
    render(locale, <PhoneHeader orgName={name} attention={false} onOpenMenu={() => undefined} onOpenPalette={() => undefined} />);

  it('has the search as an icon with its name for a screen reader, and no words beside it', () => {
    const vi = header(LONG_NAME);
    expect(vi).toContain(`aria-label="${viMessages.palette.open}"`);
    expect(vi).toMatch(/<button[^>]*data-testid="phone-search"/);
    expect(vi).toContain('data-slot="nav-icon"');
    expect(vi).not.toMatch(/<button[^>]*data-testid="phone-search"[^>]*>[^<]*[A-Za-zÀ-ỹ]/);
    const en = header(LONG_NAME, 'en');
    expect(en).toContain(`aria-label="${enMessages.palette.open}"`);
  });

  it('gives the org name two lines and its full name as a tooltip trigger, instead of cutting it off', () => {
    const html = header(LONG_NAME);
    expect(html).toMatch(/data-testid="phone-org-name"/);
    expect(html).toContain('line-clamp-2');
    expect(html).not.toMatch(/class="[^"]*\btruncate\b[^"]*"[^>]*data-testid="phone-org-name"/);
    expect(html).toContain('data-slot="tooltip-trigger"');
    expect(html).toContain(LONG_NAME);
  });

  it('keeps the menu button, quick-create `+` button, search 44px, and adds compact home link', () => {
    const html = header(LONG_NAME);
    expect(html.match(/size-11/g)?.length).toBe(2);

    const withOrg = render(
      'vi',
      <PhoneHeader
        slug="acme"
        orgName={LONG_NAME}
        attention={false}
        onOpenMenu={() => undefined}
        onOpenPalette={() => undefined}
        quickCreateItems={defaultQuickCreate}
        onOpenQuickCapture={() => undefined}
      />,
    );
    expect(withOrg).toContain('data-testid="phone-home-link"');
    expect(withOrg).toContain('min-h-11');
    expect(withOrg).toContain('data-testid="phone-quick-create-btn"');
    expect(withOrg.match(/size-11/g)?.length).toBe(3);
  });
});

describe('SH-4: 44px targets under the phone breakpoint', () => {
  it('raises every button size to 44px high, and the icon sizes to 44px wide, by min-height only', () => {
    for (const size of ['default', 'xs', 'sm', 'lg', 'icon', 'icon-xs', 'icon-sm', 'icon-lg'] as const) {
      const classes = buttonVariants({ size }).split(/\s+/);
      expect(classes, size).toContain('max-md:min-h-11');
      if (size.startsWith('icon')) expect(classes, size).toContain('max-md:min-w-11');
      // Padding and height only: the font stays as the size sets it.
      expect(classes.some((c) => c.startsWith('max-md:text-')), size).toBe(false);
    }
  });

  it('applies to every variant, so the chips and the primary buttons of Inbox and the reorder buttons of My work are covered', () => {
    for (const variant of ['default', 'outline', 'secondary', 'ghost', 'destructive', 'link'] as const) {
      expect(buttonVariants({ variant, size: 'sm' })).toContain('max-md:min-h-11');
      expect(buttonVariants({ variant, size: 'lg' })).toContain('max-md:min-h-11');
    }
  });

  it('raises a tab (the Inbox sub-tabs) to 44px and lets its row grow with it', () => {
    const html = render(
      'vi',
      <Tabs value="a">
        <TabsList variant="line">
          <TabsTrigger value="a">Chờ duyệt</TabsTrigger>
          <TabsTrigger value="b">Đã ghi sổ</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    expect(html.match(/max-md:min-h-11/g)?.length).toBe(2);
    expect(html).toContain('group-data-horizontal/tabs:max-md:h-auto');
  });

  it('gives the Home links the same 44px, as a class one place defines', () => {
    expect(PHONE_TARGET.split(' ')).toEqual(expect.arrayContaining(['max-md:min-h-11', 'max-md:inline-flex', 'max-md:items-center']));
    const overview = readFileSync(new URL('../src/routes/overview.tsx', import.meta.url), 'utf8');
    expect(overview.match(/PHONE_TARGET/g)?.length).toBeGreaterThanOrEqual(3); // the import and the two kinds of link
  });

  it('retires horizontal ScreenTabs from OrgLayout and keeps sidebar drawer controls at 44px', () => {
    const orgLayout = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(orgLayout).not.toContain('ScreenTabs');
    expect(orgLayout).not.toContain('screen-tabs');
    const html = shell('/acme/journal');
    expect(html).toContain('min-h-11');
  });
});

describe('SH-5: GlobalTopBar and drawer AccountPopover preserve active org context and segmented toggles (#4502, #4926)', () => {
  it('places the AccountPopover trigger in GlobalTopBar on desktop across all routes, keeps expanded details in mobile drawer, and omits it from desktop sidebar', () => {
    const desktopOverview = topBar('/acme/overview');
    const desktopJournal = topBar('/acme/journal');
    for (const html of [desktopOverview, desktopJournal]) {
      expect(html).toContain('data-testid="account-menu-trigger"');
      expect(html).toContain(`title="chu.cong.ty@example.com · ${LONG_NAME}"`);
      expect(html).toContain('<span class="sr-only">Tài khoản: chu.cong.ty@example.com · </span>');
      expect(html).toContain(`<span class="sr-only lg:hidden">${LONG_NAME}</span>`);
      expect(html).not.toMatch(/aria-label="Tài khoản:/);
      expect(html).not.toContain('data-testid="org-menu"');
      expect(html).not.toContain('<details');
      expect(html).not.toContain('<select');
    }

    const drawerJournal = shell('/acme/journal', 'vi', undefined, undefined, { mode: 'drawer' });
    expect(drawerJournal).toContain('data-testid="account-menu-trigger"');
    expect(drawerJournal).toContain(`title="${LONG_NAME}"`);
    expect(drawerJournal).toContain('title="chu.cong.ty@example.com"');
    expect(drawerJournal).not.toContain('data-testid="org-menu"');
    expect(drawerJournal).not.toContain('<details');
    expect(drawerJournal).not.toContain('<select');

    expect(shell('/acme/overview')).not.toContain('data-testid="account-menu-trigger"');
    expect(shell('/acme/journal')).not.toContain('data-testid="account-menu-trigger"');
  });

  it('houses org switcher, icon theme toggle, VI/EN locale toggle, support/status links, and sign-out inside AccountPanel', () => {
    const orgs = [
      { orgId: '1', slug: 'acme', name: LONG_NAME },
      { orgId: '2', slug: 'beta', name: 'Beta Co' },
    ];
    for (const [locale, langLabel, themeLabel, allClients, signOutLabel] of [
      ['vi', 'Ngôn ngữ', 'Giao diện', 'Tất cả doanh nghiệp', 'Đăng xuất'],
      ['en', 'Language', 'Theme', 'All companies', 'Sign out'],
    ] as const) {
      const panel = render(
        locale,
        <AccountPanel slug="acme" orgs={orgs} email="chu.cong.ty@example.com" onSignOut={() => undefined} />,
      );
      expect(panel).toContain('data-testid="org-menu"');
      expect(panel).toContain(allClients);
      expect(panel).toContain(`>${langLabel}</span>`);
      expect(panel).toContain(`>${themeLabel}</span>`);
      expect(panel).toContain(`aria-label="${langLabel}"`);
      expect(panel).toContain(`aria-label="${themeLabel}"`);
      expect(panel).toContain('role="radiogroup"');
      expect(panel).toContain('role="radio"');
      expect(panel).toContain('max-md:min-h-11');
      expect(panel).toContain('max-md:min-w-11');
      expect(panel).toContain(signOutLabel);
      expect(panel).toContain('mailto:support@example.com');
      expect(panel).toContain('/status');
      expect(panel).not.toContain('<select');
      expect(panel).not.toContain('<details');
    }

    const singleOrgPanel = render(
      'vi',
      <AccountPanel slug="acme" orgs={orgs.slice(0, 1)} email="chu.cong.ty@example.com" onSignOut={() => undefined} />,
    );
    expect(singleOrgPanel).not.toContain('Tất cả doanh nghiệp');
  });
});

describe('SH-7: "hoa don" finds Chứng từ in Ctrl K', () => {
  const entries = (t: (label: string) => string): PaletteItem[] =>
    ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: t(item.label), ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) }));
  const vi = entries((label) => ({ documents: 'Chứng từ', salesInvoices: 'Hóa đơn bán ra', tax: 'Thuế' })[label as string] ?? label);

  it('lists the screen that holds the purchase invoices beside "Hóa đơn bán ra"', () => {
    const labels = filterPalette(vi, 'hoa don').map((e) => e.label);
    expect(labels).toContain('Chứng từ');
    expect(labels).toContain('Hóa đơn bán ra');
  });

  it('finds it with the marks typed, and in English', () => {
    expect(filterPalette(vi, 'hóa đơn').map((e) => e.label)).toContain('Chứng từ');
    expect(filterPalette(vi, 'invoice').map((e) => e.label)).toContain('Chứng từ');
  });

  it('finds the tax screens by "thue"', () => {
    expect(filterPalette(vi, 'thue').map((e) => e.label)).toContain('Thuế');
  });

  it('leaves the rest as it was: a word no keyword holds finds nothing extra', () => {
    expect(filterPalette(vi, 'chung tu').map((e) => e.label)).toContain('Chứng từ');
    expect(Object.keys(NAV_KEYWORDS).sort()).toEqual([
      'bank',
      'bankTemplates',
      'declarations',
      'documents',
      'employees',
      'financeCosting',
      'financeReports',
      'hrAttendance',
      'hrMy',
      'journal',
      'messenger',
      'myWork',
      'payroll',
      'recruiting',
      'riskControl',
      'salesInvoices',
      'settingsSecurity',
      'signSettings',
      'signTemplates',
      'signVerify',
      'tasks',
      'tax',
      'vendors',
      'voucherRecovery',
    ]);
  });

  it('still finds moved eSign screens in Ctrl K by name and keywords (#4797)', () => {
    const signEntries = entries((label) => (viMessages.nav as unknown as Record<string, string>)[label] ?? label);
    expect(filterPalette(signEntries, 'mẫu tài liệu').map((e) => e.id)).toContain('go:/$slug/sign/templates');
    expect(filterPalette(signEntries, 'mau hop dong').map((e) => e.id)).toContain('go:/$slug/sign/templates');
    expect(filterPalette(signEntries, 'xác minh tệp').map((e) => e.id)).toContain('go:/$slug/sign/verify');
    expect(filterPalette(signEntries, 'sha256').map((e) => e.id)).toContain('go:/$slug/sign/verify');
    expect(filterPalette(signEntries, 'chữ ký số').map((e) => e.id)).toContain('go:/$slug/sign/settings');
    expect(filterPalette(signEntries, 'con dau').map((e) => e.id)).toContain('go:/$slug/sign/settings');
  });
});

describe('SH-8: Persistent 48px Global Top Bar and unified 240px single-column sidebar (#4519, #4926, #6924, #7972)', () => {
  it.each(['/acme/overview', '/acme/notifications', '/acme/personal-data'])(
    'keeps %s desktop sidebar unified at 240px with App Switcher, direct App links, bottom Settings, and global actions in GlobalTopBar',
    (path) => {
      const desktopSidebar = shell(path, 'vi', undefined, undefined, {
        mode: 'sidebar',
        onOpenQuickCapture: () => undefined,
      });
      // Unified 240px column with App Switcher, direct 1-click App list, bottom-pinned Settings, and no duplicate topbar utilities.
      expect(desktopSidebar).toContain('md:py-3');
      expect(desktopSidebar).toContain('data-testid="app-switcher-trigger"');
      expect(desktopSidebar).toContain('aria-label="Ứng dụng"');
      expect(desktopSidebar).not.toContain('data-testid="sidebar-toggle-btn"');
      expect(desktopSidebar).not.toContain('data-testid="rail-search-btn"');
      expect(desktopSidebar).not.toContain('data-testid="shell-quick-capture-btn"');
      expect(desktopSidebar).not.toContain('data-testid="account-menu-trigger"');
      expect(desktopSidebar).not.toContain('href="/acme/notifications"');
      expect(desktopSidebar).toContain('data-testid="rail-settings-link"');

      // Persistent 48px Global Top Bar has Home logo, `[` toggle, Cmd+K search, Vy, +, Notifications, and AccountPopover; no Settings gear.
      const barVi = topBar(path, 'vi', { hasSecondary: true, onToggleSecondary: () => undefined });
      expect(barVi).toContain('data-testid="global-top-bar"');
      expect(barVi).toContain('h-12');
      expect(barVi).toContain('data-testid="topbar-home-link"');
      expect(barVi).toContain('data-testid="sidebar-toggle-btn"');
      expect(barVi).toContain('data-testid="topbar-search-btn"');
      expect(barVi).toContain(`<span class="truncate">${viMessages.palette.open}</span><span class="sr-only"> (Ctrl K)</span>`);
      expect(barVi).toContain('data-slot="tooltip-trigger"');
      expect(barVi).not.toMatch(/aria-label="[^"]*Ctrl K/);
      expect(barVi).toContain('data-testid="topbar-vy-btn"');
      expect(barVi).toContain('data-testid="shell-quick-capture-btn"');
      expect(barVi).toContain('data-testid="topbar-notifications-link"');
      expect(barVi).not.toContain('data-testid="topbar-settings-link"');
      expect(barVi).toContain('data-testid="account-menu-trigger"');
      expect(barVi).toContain('focus-visible:ring-3');

      // Viewer / no quick-create actions omits `+` cleanly without shifting Logo or Bell.
      const barViewerEn = topBar(path, 'en', { hasSecondary: true, onToggleSecondary: () => undefined, quickCreate: [] });
      expect(barViewerEn).not.toContain('data-testid="shell-quick-capture-btn"');
      expect(barViewerEn).toContain(`<span class="truncate">${enMessages.palette.open}</span><span class="sr-only"> (Ctrl K)</span>`);
      expect(barViewerEn).toContain('<span class="sr-only">Account: chu.cong.ty@example.com · </span>');
      expect(barViewerEn).toContain(`<span class="sr-only lg:hidden">${LONG_NAME}</span>`);
    },
  );

  it('renders `[` collapse/expand toggle in GlobalTopBar on every desktop route and unmounts desktop sidebar content when collapsed', () => {
    for (const path of ['/acme/overview', '/acme/journal', '/acme/settings']) {
      const expandedSidebar = shell(path, 'vi', undefined, undefined, {
        mode: 'sidebar',
        secondaryCollapsed: false,
      });
      expect(expandedSidebar).toContain('md:py-3');
      expect(expandedSidebar).toContain('overflow-y-auto max-md:overflow-y-visible');
      expect(expandedSidebar).toContain('data-testid="app-switcher-trigger"');
      expect(expandedSidebar).not.toContain('data-testid="sidebar-toggle-btn"');
      expect(expandedSidebar).not.toContain('data-testid="account-menu-trigger"');

      const expandedBar = topBar(path, 'vi', {
        hasSecondary: true,
        secondaryCollapsed: false,
        onToggleSecondary: () => undefined,
      });
      expect(expandedBar).toContain('data-testid="sidebar-toggle-btn"');
      expect(expandedBar).toContain('aria-expanded="true"');
      expect(expandedBar).toContain(`aria-label="${viMessages.nav.collapseSidebar}"`);

      const collapsedSidebar = shell(path, 'vi', undefined, undefined, {
        mode: 'sidebar',
        secondaryCollapsed: true,
      });
      expect(collapsedSidebar).toBe('');

      const collapsedBar = topBar(path, 'vi', {
        hasSecondary: true,
        secondaryCollapsed: true,
        onToggleSecondary: () => undefined,
      });
      expect(collapsedBar).toContain('data-testid="sidebar-toggle-btn"');
      expect(collapsedBar).toContain('aria-expanded="false"');
      expect(collapsedBar).toContain(`aria-label="${viMessages.nav.expandSidebar}"`);
    }

    const enCollapsedBar = topBar('/acme/settings', 'en', {
      hasSecondary: true,
      secondaryCollapsed: true,
      onToggleSecondary: () => undefined,
    });
    expect(enCollapsedBar).toContain(`aria-label="${enMessages.nav.expandSidebar}"`);
  });

  it('keeps mobile NavDrawer expanded on Overview and even when desktop secondaryCollapsed is true', () => {
    for (const path of ['/acme/overview', '/acme/journal', '/acme/settings']) {
      const drawer = shell(path, 'vi', undefined, undefined, {
        mode: 'drawer',
        secondaryCollapsed: true,
        onOpenQuickCapture: () => undefined,
      });
      expect(drawer).toContain('data-testid="app-switcher-trigger"');
      expect(drawer).toContain(viMessages.palette.open);
      expect(drawer).toContain('data-testid="drawer-quick-capture-btn"');
      expect(drawer).toContain('href="/acme/notifications"');
      expect(drawer).toContain('href="/acme/settings"');
      expect(drawer).toContain(`title="${LONG_NAME}"`);
      expect(drawer).toContain('title="chu.cong.ty@example.com"');
      expect(drawer).not.toContain('data-testid="sidebar-toggle-btn"');
      expect(drawer).not.toContain('data-testid="rail-search-btn"');
      expect(drawer).toContain('min-h-11');
    }
  });

  it('keeps /audit inside Settings chrome (#7771)', () => {
    const html = shell('/acme/audit', 'vi');
    expect(html).toContain('aria-label="Cài đặt"');
    expect(html).toContain('Cá nhân');
    expect(html).toContain('Tổ chức');
  });

  it('renders unified 240px single-column sidebar (w-60 -> w-0) with App Switcher, bottom Settings, and all 10 TAB_GROUPS submenus (#7972)', () => {
    const journalVi = shell('/acme/journal', 'vi', undefined, undefined, { mode: 'sidebar', secondaryCollapsed: false });
    expect(journalVi).not.toContain('w-16 border-r');
    expect(journalVi).toContain('data-testid="app-switcher-trigger"');
    expect(journalVi).toContain('Tài chính');
    // Auto-expands Finance Books submenu when on /journal.
    expect(journalVi).toContain('data-testid="sidebar-finance-books-journal"');
    expect(journalVi).toContain('data-testid="sidebar-finance-books-ledger"');
    expect(journalVi).toContain('data-testid="sidebar-finance-books-fixed-assets"');

    // Overview lists Overview + direct 1-click links to installed apps in English.
    const overviewEn = shell('/acme/overview', 'en', undefined, undefined, { mode: 'sidebar' });
    expect(overviewEn).toMatch(
      /<a href="\/acme\/overview"[^>]*aria-current="page"[^>]*>.*?<span class="min-w-0 flex-1 truncate">Overview<\/span>/s,
    );
    expect(overviewEn).toContain('Teamwork');
    expect(overviewEn).toContain('Ludy eSign');

    // Desktop sidebar and mobile drawer include bottom-pinned Settings with >= 44px mobile targets; drawer also includes Bell.
    const settingsDesktopEn = shell('/acme/settings', 'en', undefined, undefined, { mode: 'sidebar' });
    expect(settingsDesktopEn).toMatch(
      /<a href="\/acme\/settings" data-testid="rail-settings-link" aria-current="true"[^>]*>.*?<span class="min-w-0 flex-1 truncate">Settings<\/span>/s,
    );
    const settingsDrawerEn = shell('/acme/settings', 'en', undefined, undefined, { mode: 'drawer' });
    expect(settingsDrawerEn).toContain('Alerts');
    expect(settingsDrawerEn).toMatch(
      /<a href="\/acme\/settings" data-testid="rail-settings-link" aria-current="true"[^>]*>.*?<span class="min-w-0 flex-1 truncate">Settings<\/span>/s,
    );

    // HR payroll 2-level submenu auto-expands on /hr/declarations for managers and hides completely when visibleNav omits HR payroll routes.
    const hrDeclVi = shell('/acme/hr/declarations', 'vi');
    expect(hrDeclVi).toContain('data-testid="sidebar-hr-payroll-toggle"');
    expect(hrDeclVi).toContain('data-testid="sidebar-hr-payroll-runs"');
    expect(hrDeclVi).toContain('data-testid="sidebar-hr-payroll-declarations"');
    expect(hrDeclVi).toContain('data-testid="sidebar-hr-payroll-bank-templates"');

    const hrMemberOnly = shell('/acme/hr/payroll', 'vi', undefined, undefined, {
      visibleNav: ALL_NAV.filter((n) => !n.to.startsWith('/$slug/hr/declarations') && !n.to.startsWith('/$slug/hr/bank-templates')),
    });
    expect(hrMemberOnly).not.toContain('data-testid="sidebar-hr-payroll-declarations"');
    expect(hrMemberOnly).not.toContain('data-testid="sidebar-hr-payroll-bank-templates"');

    // Engage Ads 2-level submenu auto-expands on /ads/campaigns.
    const adsCampaignsVi = shell('/acme/ads/campaigns', 'vi');
    expect(adsCampaignsVi).toContain('data-testid="sidebar-engage-ads-toggle"');
    expect(adsCampaignsVi).toContain('data-testid="sidebar-engage-ads-figures"');
    expect(adsCampaignsVi).toContain('data-testid="sidebar-engage-ads-campaigns"');

    // Desktop sidebar width in org-layout uses unified 240px (w-60) collapsing cleanly to w-0 (DESIGN.md §3.8).
    const orgLayout = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(orgLayout).toContain('overflow-hidden');
    expect(orgLayout).toContain('w-0 border-r-0');
    expect(orgLayout).toContain('w-60 border-r border-sidebar-border');
  });
});
