// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRail } from '../src/components/app-rail.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import type { InstalledApp, AppGroupId, AppId, NavItem } from '../src/lib/apps.ts';
import type { ReactNode, AriaAttributes } from 'react';

vi.mock('use-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

let mockPathname = '/acme';
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, className, 'aria-current': ariaCurrent, 'aria-label': ariaLabel, 'data-testid': testId, onClick }: { children: ReactNode, to: string, params?: Record<string, string>, className?: string, 'aria-current'?: AriaAttributes['aria-current'], 'aria-label'?: string, 'data-testid'?: string, onClick?: (e: any) => void }) => (
    <a href={to.replace('$slug', params?.slug ?? '$slug')} className={className} aria-current={ariaCurrent} aria-label={ariaLabel} onClick={onClick} data-testid={testId ?? 'link'}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useLocation: (opts?: { select?: (s: { pathname: string }) => unknown }) => (opts?.select ? opts.select({ pathname: mockPathname }) : { pathname: mockPathname }),
}));

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, asChild, render }: any) => render ? render : asChild ? children : <button>{children}</button>,
  TooltipContent: ({ children }: { children: ReactNode }) => <div data-testid="tooltip-content">{children}</div>,
}));

let mockCollapsed = false;
vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailCollapsed: () => [mockCollapsed, vi.fn()],
}));

const mockApps: InstalledApp[] = [
  { 
    id: 'teamwork' as AppId, 
    home: '/$slug/tasks' as NavItem['to'], 
    groups: [
      { id: 'group1' as AppGroupId, items: [{ to: '/$slug/tasks', label: 'tasks' as any, module: 'kernel' } as NavItem] }
    ] 
  },
  { 
    id: 'finance' as AppId, 
    home: '/$slug/accounting' as NavItem['to'], 
    groups: [
      { id: 'group2' as AppGroupId, items: [{ to: '/$slug/accounting', label: 'accountingOverview' as any, module: 'finance' } as NavItem] }
    ] 
  }
];

describe('AppRail', () => {
  it('renders Vy toggle and core apps correctly to static markup', () => {
    mockCollapsed = false;
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{ tasks: 2 }}
        appDots={{ finance: true }}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    
    // Vy should be rendered
    expect(html).toContain('Vy');
    
    // Apps should be rendered
    expect(html).toContain('apps.teamwork');
    expect(html).toContain('apps.finance');
    
    // Badges mapped correctly
    expect(html).toContain('2');

    // aria-label mapped correctly
    expect(html).toContain('aria-label="apps.teamwork (2)"');
    
    // Test active-state exclusivity (should only be one element with aria-current="page")
    const activeCount = (html.match(/aria-current="page"/g) || []).length;
    expect(activeCount).toBe(1);

    // Expanded desktop rail uses md:w-[200px] and never puts aria-hidden="true" on visible labels
    expect(html).toContain('md:w-[200px]');
    expect(html).toContain('<span class="truncate text-sm font-medium">Vy</span>');
    expect(html).toContain('<span class="truncate text-sm font-medium">apps.teamwork</span>');
    expect(html).not.toContain('aria-hidden="true" class="truncate text-sm font-medium"');

    // Badge pill span carries aria-hidden="true"
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>2<\/span>/);
  });

  it('aggregates multiple numeric badges cleanly', () => {
    mockCollapsed = false;
    const mockMultiBadgeApps: InstalledApp[] = [
      { 
        id: 'teamwork' as AppId, 
        home: '/$slug/tasks' as NavItem['to'], 
        groups: [
          { id: 'group1' as AppGroupId, items: [
            { to: '/$slug/tasks', label: 'tasks' as any, module: 'kernel' } as NavItem,
            { to: '/$slug/projects', label: 'projects' as any, module: 'kernel' } as NavItem,
          ]}
        ] 
      },
    ];
    
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockMultiBadgeApps}
        currentAppId={null}
        badges={{ tasks: 2, projects: 3 }}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    
    expect(html).toContain('5');
    expect(html).toContain('aria-label="apps.teamwork (5)"');
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>5<\/span>/);
  });

  it('renders Vy unconditionally at position #1 even when canUseVy is false and omits Overview (#10889)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={false}
        gmName="Vy"
      />
    );
    expect(html).toContain('data-testid="rail-vy-link"');
    expect(html).toContain('href="/acme/vy"');
    expect(html).not.toContain('href="/acme/overview"');
    expect(html).not.toContain('aria-label="overview"');
  });

  it('renders the collapsed desktop rail at 72px with each name under its icon and the badge on the icon (#11755)', () => {
    mockCollapsed = true;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{ tasks: 2 }}
        appDots={{ finance: true }}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    expect(html).toContain('hidden');
    expect(html).toContain('md:flex');
    expect(html).toContain('md:w-[72px]');
    expect(html).not.toContain('md:w-12');
    expect(html).not.toContain('md:w-[200px]');
    expect(html).not.toContain('max-md:fixed');

    for (const label of ['Vy', 'apps.teamwork', 'apps.finance', 'settings', 'expandAppRailShort']) {
      expect(html, label).toMatch(new RegExp(`<span class="[^"]*\\btruncate\\b[^"]*\\btext-center\\b[^"]*\\btext-xs\\b[^"]*">${label}</span>`));
    }
    // The badge sits inside the icon box, before the name, so it cannot cover the name.
    expect(html).toMatch(/<span class="relative flex shrink-0">(?:(?!<\/a>).)*aria-hidden="true">2<\/span><\/span><span[^>]*>apps\.teamwork<\/span>/s);
    expect(html).toContain('aria-label="apps.teamwork (2)"');
    expect(html).toContain('aria-label="apps.finance (unreadBadge)"');
    expect((html.match(/aria-current="page"/g) || []).length).toBe(1);
    // The full names stay in the tooltips.
    expect(html).toContain('<div data-testid="tooltip-content">apps.teamwork</div>');
    expect(html).toContain('<div data-testid="tooltip-content">expandAppRail</div>');
  });

  it('names eSign the same way under the icon, in the spoken name and in the tooltip, in both rail widths (#11989)', () => {
    mockPathname = '/acme/tasks';
    const signApps: InstalledApp[] = [{ id: 'sign' as AppId, home: '/$slug/sign/envelopes' as NavItem['to'], groups: [] }];
    for (const collapsed of [true, false]) {
      mockCollapsed = collapsed;
      const html = renderToStaticMarkup(
        <AppRail slug="acme" apps={signApps} currentAppId={null} badges={{}} appDots={{}} canUseVy={true} gmName="Vy" />
      );
      expect(html).toContain('aria-label="apps.sign"');
      expect(html).toContain('>apps.sign</span>');
      if (collapsed) expect(html).toContain('<div data-testid="tooltip-content">apps.sign</div>');
      expect(html).not.toContain('appNames.');
    }
  });

  it('uses the same English product names in both languages (#11989)', () => {
    const names = {
      messenger: 'Messenger',
      teamwork: 'Teamwork',
      finance: 'Finance',
      crm: 'CRM',
      marketing: 'Marketing',
      hr: 'HRM',
      sign: 'eSign',
      analytics: 'Analytics',
      ai: 'Ludy AI',
    };
    expect(viMessages.nav.apps).toEqual(names);
    expect(en.nav.apps).toEqual(names);
    // Settings and the notification filter name a one-module app from `modules`.
    for (const { modules } of [viMessages, en]) {
      expect(modules).toMatchObject({ messenger: 'Messenger', finance: 'Finance', crm: 'CRM', hr: 'HRM', sign: 'eSign', analytics: 'Analytics' });
    }
  });

  it('lines the expanded Collapse button up with Settings and shows its label (#11755)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />
    );
    const button = html.match(/<button[^>]*aria-label="collapseAppRail"[^>]*>.*?<\/button>/s)?.[0] ?? '';
    const settings = html.match(/<a[^>]*data-testid="rail-settings-link"[^>]*>/)?.[0] ?? '';
    for (const item of [button, settings]) expect(item).toContain('h-10 w-full gap-3 px-2.5');
    expect(button).not.toContain('justify-center');
    expect(button).toContain('<span class="truncate text-sm font-medium">collapseAppRailShort</span>');
  });

  it('keeps the visible toggle word inside its spoken name in both languages (#11755)', () => {
    for (const { nav } of [viMessages, en]) {
      expect(nav.expandAppRail.startsWith(nav.expandAppRailShort)).toBe(true);
      expect(nav.collapseAppRail.startsWith(nav.collapseAppRailShort)).toBe(true);
    }
  });

  it('renders drawer variant with 44px touch targets and no fixed overlay', () => {
    mockCollapsed = false;
    const html = renderToStaticMarkup(
      <AppRail
        variant="drawer"
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{ tasks: 2 }}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    expect(html).toContain('w-14');
    expect(html).toContain('min-h-[44px] min-w-[44px]');
    expect(html).not.toContain('max-md:fixed');
    expect(html).not.toContain('>apps.teamwork</span>');
    expect(html).not.toContain('expandAppRail');
    expect(html).toContain('aria-label="apps.teamwork (2)"');
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>2<\/span>/);
  });
  
  it('Vy is exclusively active when currentAppId is null on /$slug and /$slug/overview (#10889)', () => {
    mockCollapsed = false;
    for (const path of ['/acme', '/acme/overview', '/acme/vy']) {
      mockPathname = path;
      const html = renderToStaticMarkup(
        <AppRail
          slug="acme"
          apps={mockApps}
          currentAppId={null}
          badges={{}}
          appDots={{}}
          vyOpen={false}
          onOpenVy={vi.fn()}
          canUseVy={true}
          gmName="Vy"
        />
      );
      const activeCount = (html.match(/aria-current="page"/g) || []).length;
      expect(activeCount, path).toBe(1);
      expect(html, path).toMatch(/<a[^>]*href="\/acme\/vy"[^>]*aria-current="page"[^>]*data-testid="rail-vy-link"/);
    }
  });

  it('Overview is not active when currentAppId is null but on Settings', () => {
    mockCollapsed = false;
    mockPathname = '/acme/settings';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={null}
        badges={{}}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    
    const activeCount = (html.match(/aria-current="page"/g) || []).length;
    expect(activeCount).toBe(0);
    expect(html).toContain('data-testid="rail-settings-link" aria-current="true"');
  });

  it('pins Settings in desktop footer, omits duplicate Settings in drawer, and shows Messenger unread badge (#10087)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/overview';
    const messengerApps: InstalledApp[] = [
      {
        id: 'messenger' as AppId,
        home: '/$slug/messenger' as NavItem['to'],
        groups: [
          { id: 'messenger' as AppGroupId, items: [{ to: '/$slug/messenger', label: 'messenger' as any, module: 'messenger' } as NavItem] },
        ],
      },
      ...mockApps,
    ];
    const desktopHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={messengerApps}
        currentAppId={null}
        badges={{ messenger: '4' }}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    expect(desktopHtml).toContain('aria-label="apps.messenger (4)"');
    expect(desktopHtml).toContain('data-testid="rail-settings-link"');
    expect(desktopHtml).toContain('href="/acme/settings"');

    const drawerHtml = renderToStaticMarkup(
      <AppRail
        variant="drawer"
        slug="acme"
        apps={messengerApps}
        currentAppId={null}
        badges={{ messenger: '4' }}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    expect(drawerHtml).toContain('aria-label="apps.messenger (4)"');
    expect(drawerHtml).not.toContain('data-testid="rail-settings-link"');
  });

  it('renders Vy as a router Link to /$slug/vy with aria-current="page" on /vy routes (#10720)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/vy';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={null}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(html).toContain('href="/acme/vy"');
    expect(html).toContain('data-testid="rail-vy-link"');
    expect(html).toMatch(/<a[^>]*href="\/acme\/vy"[^>]*aria-current="page"[^>]*data-testid="rail-vy-link"/);
    expect(html).not.toMatch(/<button[^>]*aria-label="Vy"/);
    const activeCount = (html.match(/aria-current="page"/g) || []).length;
    expect(activeCount).toBe(1);

    mockPathname = '/acme/tasks';
    const nonVyHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(nonVyHtml).toContain('href="/acme/vy"');
    expect(nonVyHtml).not.toMatch(/<a[^>]*href="\/acme\/vy"[^>]*aria-current="page"/);

    mockPathname = '/acme/vy';
    const drawerHtml = renderToStaticMarkup(
      <AppRail
        variant="drawer"
        slug="acme"
        apps={mockApps}
        currentAppId={null}
        badges={{}}
        appDots={{}}
        onNavigate={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(drawerHtml).toContain('href="/acme/vy"');
    expect(drawerHtml).toContain('data-testid="rail-vy-link"');
    expect(drawerHtml).toContain('min-h-[44px] min-w-[44px]');
  });

  it('renders top-level Inbox link with live aggregated badge and exclusive aria-current on /inbox (#11990)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/inbox';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'finance' as AppId}
        badges={{ inbox: 7 }}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(html).toContain('data-testid="rail-inbox-link"');
    expect(html).toContain('href="/acme/inbox"');
    expect(html).toContain('<span class="sr-only"> (7)</span>');
    expect(html).toContain('data-testid="rail-inbox-badge"');
    expect(html).toMatch(/<a[^>]*href="\/acme\/inbox"[^>]*aria-current="page"[^>]*data-testid="rail-inbox-link"/);
    // Active-state exclusivity: Inbox is active, Finance is not also aria-current="page".
    const activeCount = (html.match(/aria-current="page"/g) || []).length;
    expect(activeCount).toBe(1);

    // Collapsed 72px desktop rail renders stacked label under icon via RailItemBody (#11989 + #11990).
    mockCollapsed = true;
    const collapsedHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'finance' as AppId}
        badges={{ inbox: 7 }}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(collapsedHtml).toContain('md:w-[72px]');
    expect(collapsedHtml).toContain('data-testid="rail-inbox-link"');
    expect(collapsedHtml).toContain('<span class="w-full truncate text-center text-xs leading-4 font-medium">inboxRail</span>');
    expect(collapsedHtml).toContain('-top-1 left-3');

    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const drawerHtml = renderToStaticMarkup(
      <AppRail
        variant="drawer"
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{ inbox: '99+' }}
        appDots={{}}
        onNavigate={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(drawerHtml).toContain('data-testid="rail-inbox-link"');
    expect(drawerHtml).toContain('aria-label="inboxRail (99+)"');
    expect(drawerHtml).toContain('min-h-[44px] min-w-[44px]');
  });
});
