// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRail } from '../src/components/app-rail.tsx';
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

  it('renders collapsed desktop state at 48px (md:w-12) with 40px icon buttons', () => {
    mockCollapsed = true;
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        vyOpen={false}
        onOpenVy={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />
    );
    expect(html).toContain('hidden');
    expect(html).toContain('md:flex');
    expect(html).toContain('md:w-12');
    expect(html).toContain('h-10 w-10');
    expect(html).not.toContain('md:w-[200px]');
    expect(html).not.toContain('max-md:fixed');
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
});
