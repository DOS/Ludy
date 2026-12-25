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
  useRouter: () => ({ preloadRoute: () => Promise.resolve() }),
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

  it('renders the collapsed desktop rail at 76px with Lark/Slack spacing, 32x32 icon tiles, elevated active card, and crisp badge anchoring (#11755, #12674)', () => {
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
    expect(html).toContain('md:w-[76px]');
    expect(html).not.toContain('md:w-[72px]');
    expect(html).not.toContain('md:w-12');
    expect(html).not.toContain('md:w-[200px]');
    expect(html).not.toContain('max-md:fixed');

    // Recessed rail background & comfortable spacing.
    expect(html).toContain('bg-muted/55 dark:bg-background/95');
    expect(html).toContain('gap-1.5 px-1.5 py-2.5');
    expect(html).toContain('min-h-[54px] w-full flex-col justify-center gap-1 px-1 py-1.5 focus-visible:ring-inset');

    // Elevated active card & 32x32 icon tile container with stronger icon strokes.
    expect(html).toContain('bg-card text-foreground shadow-xs ring-1 ring-border/70 dark:bg-foreground/10 dark:text-foreground dark:ring-foreground/10');
    expect(html).toContain('size-8 shrink-0 items-center justify-center rounded-[9px]');
    expect(html).toContain('bg-primary/12 text-primary dark:bg-primary/25 dark:text-primary');
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain('stroke-width="1.85"');

    for (const label of ['Vy', 'apps.teamwork', 'apps.finance', 'settings', 'expandAppRailShort']) {
      expect(html, label).toMatch(
        new RegExp(`<span class="[^"]*\\btruncate\\b[^"]*\\btext-center\\b[^"]*\\btext-xs\\b[^"]*tracking-\\[-0\\.01em\\][^"]*">${label}</span>`),
      );
    }
    // The badge anchors on the 32x32 icon tile (-top-1 -right-1.5), before the name, so it cannot cover the name.
    expect(html).toMatch(/<span class="relative flex size-8 shrink-0[^"]*">(?:(?!<\/a>).)*-top-1 -right-1\.5[^>]*aria-hidden="true">2<\/span><\/span><span[^>]*>apps\.teamwork<\/span>/s);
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
      messenger: 'Chat',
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
      expect(modules).toMatchObject({ messenger: 'Chat', finance: 'Finance', crm: 'CRM', hr: 'HRM', sign: 'eSign', analytics: 'Analytics' });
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

  it('omits the pinned section when pinnedItems is empty (clean default rail, #12161)', () => {
    mockCollapsed = true;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        pinnedItems={[]}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(html).not.toContain('data-testid="rail-pinned-section"');
  });

  it('renders pinned sub-apps with divider, badges, and non-duplicated active highlight (#12161)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const pinnedItems: NavItem[] = [
      { to: '/$slug/tasks', label: 'tasks' as any, module: 'kernel' } as NavItem,
      { to: '/$slug/inbox', label: 'documents' as any, module: 'finance' } as NavItem,
    ];
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        pinnedItems={pinnedItems}
        currentAppId={'teamwork' as AppId}
        badges={{ documents: 7 }}
        appDots={{}}
        onUnpinItem={vi.fn()}
        onReorderPin={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />,
    );

    expect(html).toContain('data-testid="rail-pinned-section"');
    expect(html).toContain('border-y border-sidebar-border/60');
    expect(html).toContain('data-testid="rail-pinned-item-tasks"');
    expect(html).toContain('data-testid="rail-pinned-item-documents"');
    expect(html).toContain('data-testid="rail-pin-actions-tasks"');
    expect(html).toContain('aria-label="documents (7)"');

    // Active highlight sits ONLY on the pinned item; parent Teamwork app is NOT double-highlighted.
    const activeCount = (html.match(/aria-current="page"/g) || []).length;
    expect(activeCount).toBe(1);
    expect(html).toMatch(/<a[^>]*href="\/acme\/tasks"[^>]*aria-current="page"/);
    expect(html).not.toMatch(/<a[^>]*aria-current="page"[^>]*aria-label="apps\.teamwork/);

    // When on another screen inside Teamwork that is NOT pinned, the parent Teamwork icon highlights instead.
    mockPathname = '/acme/projects';
    const parentActiveHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        pinnedItems={pinnedItems}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect((parentActiveHtml.match(/aria-current="page"/g) || []).length).toBe(1);
    expect(parentActiveHtml).toMatch(/<a[^>]*aria-current="page"[^>]*aria-label="apps\.teamwork"/);
  });

  it('supports unlimited pinned items with scrollable middle region and 44px drawer targets (#12161)', () => {
    mockCollapsed = true;
    mockPathname = '/acme/deals';
    const manyPins: NavItem[] = [
      { to: '/$slug/tasks', label: 'tasks' as any, module: 'kernel' } as NavItem,
      { to: '/$slug/projects', label: 'projects' as any, module: 'projects' } as NavItem,
      { to: '/$slug/notes', label: 'notes' as any, module: 'notes' } as NavItem,
      { to: '/$slug/social/inbox', label: 'socialInbox' as any, module: 'social' } as NavItem,
      { to: '/$slug/deals', label: 'deals' as any, module: 'crm' } as NavItem,
      { to: '/$slug/contacts', label: 'contacts' as any, module: 'crm' } as NavItem,
      { to: '/$slug/inbox', label: 'documents' as any, module: 'finance' } as NavItem,
    ];

    const desktopHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        pinnedItems={manyPins}
        currentAppId={'crm' as AppId}
        badges={{}}
        appDots={{}}
        onUnpinItem={vi.fn()}
        onReorderPin={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(desktopHtml).toContain('overflow-y-auto');
    expect(desktopHtml).toContain('data-testid="rail-settings-link"');
    for (const item of manyPins) {
      expect(desktopHtml).toContain(`data-testid="rail-pinned-item-${item.label}"`);
    }

    const drawerHtml = renderToStaticMarkup(
      <AppRail
        variant="drawer"
        slug="acme"
        apps={mockApps}
        pinnedItems={manyPins.slice(0, 2)}
        currentAppId={'teamwork' as AppId}
        badges={{}}
        appDots={{}}
        onNavigate={vi.fn()}
        onUnpinItem={vi.fn()}
        onReorderPin={vi.fn()}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(drawerHtml).toContain('data-testid="rail-pinned-section"');
    expect(drawerHtml).toContain('min-h-[44px] min-w-[44px]');
    expect(drawerHtml).not.toContain('data-testid="rail-pin-actions-tasks"');

    // i18n keys present in both vi and en.
    for (const { nav } of [viMessages, en]) {
      expect(nav.pinMenu.sectionLabel).toBeTruthy();
      expect(nav.pinMenu.pin).toBeTruthy();
      expect(nav.pinMenu.unpin).toBeTruthy();
      expect(nav.pinMenu.moveUp).toBeTruthy();
      expect(nav.pinMenu.moveDown).toBeTruthy();
      expect(nav.pinMenu.actions).toContain('{name}');
    }
  });
});
