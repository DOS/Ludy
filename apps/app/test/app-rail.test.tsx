// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type AriaAttributes, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRail } from '../src/components/app-rail.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { resetAppRailHidden, resetAppRailOrder, setAppRailHidden, setAppRailOrder } from '../src/lib/app-rail-prefs.ts';
import type { InstalledApp, AppGroupId, AppId, NavItem } from '../src/lib/apps.ts';
import { createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api-base.ts')>();
  return {
    ...actual,
    serverOrigin: () => 'https://app.ludy.vn',
  };
});

vi.mock('use-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

let mockPathname = '/acme';
const mockNavigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    className,
    draggable,
    'aria-current': ariaCurrent,
    'aria-label': ariaLabel,
    'data-testid': testId,
    onClick,
  }: {
    children: ReactNode;
    to: string;
    params?: Record<string, string>;
    className?: string;
    draggable?: boolean;
    'aria-current'?: AriaAttributes['aria-current'];
    'aria-label'?: string;
    'data-testid'?: string;
    onClick?: (e: any) => void;
  }) => (
    <a
      href={to.replace('$slug', params?.slug ?? '$slug')}
      className={className}
      draggable={draggable}
      aria-current={ariaCurrent}
      aria-label={ariaLabel}
      onClick={onClick}
      data-testid={testId ?? 'link'}
    >
      {children}
    </a>
  ),
  useNavigate: () => mockNavigate,
  useRouter: () => ({ preloadRoute: () => Promise.resolve() }),
  useLocation: (opts?: { select?: (s: { pathname: string }) => unknown }) => (opts?.select ? opts.select({ pathname: mockPathname }) : { pathname: mockPathname }),
}));

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, asChild, render }: any) => render ? render : asChild ? children : <button>{children}</button>,
  TooltipContent: ({ children }: { children: ReactNode }) => <div data-testid="tooltip-content">{children}</div>,
}));

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { createContext, createElement: h, useContext, useLayoutEffect, useRef } = await import('react');
  type FinalFocusProp =
    | boolean
    | { current: HTMLElement | null }
    | ((closeType: 'keyboard' | 'mouse' | 'touch' | 'pen' | '') => boolean | HTMLElement | null | void)
    | undefined;
  const MenuContext = createContext<{
    open: boolean;
    onOpenChange?: ((open: boolean) => void) | undefined;
    triggerRef: { current: HTMLElement | null };
    closeTypeRef: { current: 'keyboard' | 'mouse' | 'touch' | 'pen' | '' };
  }>({
    open: false,
    triggerRef: { current: null },
    closeTypeRef: { current: '' },
  });
  function OpenMenuPopup({
    children,
    finalFocus,
  }: {
    children?: ReactNode;
    finalFocus?: FinalFocusProp;
  }) {
    const ctx = useContext(MenuContext);
    const { triggerRef, closeTypeRef } = ctx;
    const finalFocusRef = useRef<FinalFocusProp>(finalFocus);
    finalFocusRef.current = finalFocus;
    useLayoutEffect(() => {
      return () => {
        const closeType = closeTypeRef.current;
        closeTypeRef.current = '';
        const ff = finalFocusRef.current;
        const resolved = typeof ff === 'function' ? ff(closeType) : ff;
        if (resolved === false) return;
        const defaultTarget = triggerRef.current;
        let target: HTMLElement | null = null;
        if (resolved === undefined || resolved === true || resolved === null) {
          target = defaultTarget;
        } else if (typeof resolved === 'object' && 'current' in resolved) {
          target = resolved.current ?? defaultTarget;
        } else if (typeof resolved === 'object') {
          target = resolved;
        }
        if (target && typeof target.focus === 'function') {
          target.focus();
        }
      };
    }, [triggerRef, closeTypeRef]);
    return h(
      'div',
      {
        role: 'menu',
        'data-slot': 'dropdown-menu-content',
        onKeyDown: (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => {
          if (event.key !== 'Escape') return;
          event.preventDefault?.();
          event.stopPropagation?.();
          ctx.closeTypeRef.current = 'keyboard';
          ctx.onOpenChange?.(false);
        },
      },
      children,
    );
  }
  return {
    DropdownMenu: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => {
      const triggerRef = useRef<HTMLElement | null>(null);
      const closeTypeRef = useRef<'keyboard' | 'mouse' | 'touch' | 'pen' | ''>('');
      return h(MenuContext.Provider, { value: { open, onOpenChange, triggerRef, closeTypeRef } }, children);
    },
    DropdownMenuTrigger: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(MenuContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          ref: (el: HTMLElement | null) => {
            ctx.triggerRef.current = el;
          },
        },
        children,
      );
    },
    DropdownMenuContent: ({
      children,
      finalFocus,
    }: {
      children?: ReactNode;
      finalFocus?: FinalFocusProp;
    }) => {
      const ctx = useContext(MenuContext);
      if (!ctx.open) return null;
      return h(OpenMenuPopup, { finalFocus }, children);
    },
    DropdownMenuItem: ({
      disabled,
      onClick,
      children,
      ...rest
    }: {
      disabled?: boolean;
      onClick?: () => void;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(MenuContext);
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          disabled,
          ...rest,
          onClick: () => {
            if (disabled) return;
            ctx.closeTypeRef.current = 'mouse';
            onClick?.();
            ctx.onOpenChange?.(false);
          },
        },
        children,
      );
    },
    DropdownMenuLinkItem: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('a', { role: 'menuitem', ...rest }, children),
    DropdownMenuRadioGroup: ({ children }: { children?: ReactNode }) => h('div', { role: 'group' }, children),
    DropdownMenuRadioItem: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('button', { type: 'button', role: 'menuitemradio', ...rest }, children),
    DropdownMenuSeparator: () => h('hr'),
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const PopoverContext = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({
    open: false,
  });
  return {
    Popover: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => h(PopoverContext.Provider, { value: { open, onOpenChange } }, children),
    PopoverTrigger: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void; [k: string]: unknown }) => {
      const ctx = useContext(PopoverContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.();
            ctx.onOpenChange?.(!ctx.open);
          },
        },
        children,
      );
    },
    PopoverContent: ({ children, side, align, ...rest }: { children?: ReactNode; side?: string; align?: string; [k: string]: unknown }) => {
      const ctx = useContext(PopoverContext);
      if (!ctx.open) return null;
      return h('div', { 'data-slot': 'popover-content', 'data-side': side, 'data-align': align, ...rest }, children);
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const SheetContext = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({
    open: false,
  });
  return {
    Sheet: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => h(SheetContext.Provider, { value: { open, onOpenChange } }, children),
    SheetTrigger: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void; [k: string]: unknown }) => {
      const ctx = useContext(SheetContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.();
            ctx.onOpenChange?.(!ctx.open);
          },
        },
        children,
      );
    },
    SheetClose: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void; [k: string]: unknown }) => {
      const ctx = useContext(SheetContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.();
            ctx.onOpenChange?.(false);
          },
        },
        children,
      );
    },
    SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(SheetContext);
      if (!ctx.open) return null;
      return h('div', { role: 'dialog', 'data-slot': 'sheet-content', ...rest }, children);
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
  };
});

let mockCollapsed = false;
let mockExpandedWidth = 200;
const mockSetCollapsed = vi.fn((next: boolean | ((prev: boolean) => boolean)) => {
  mockCollapsed = typeof next === 'function' ? next(mockCollapsed) : next;
});
const mockSetExpandedWidth = vi.fn((next: number | ((prev: number) => number)) => {
  mockExpandedWidth = typeof next === 'function' ? next(mockExpandedWidth) : next;
});
vi.mock('../src/lib/app-rail-prefs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/app-rail-prefs.ts')>();
  return {
    ...actual,
    useAppRailCollapsed: () => [mockCollapsed, mockSetCollapsed] as const,
    useAppRailWidth: () => [mockExpandedWidth, mockSetExpandedWidth] as const,
  };
});

const domHarness = createScopedDomHarness();

beforeEach(() => {
  mockNavigate.mockReset();
  mockExpandedWidth = 200;
  mockSetCollapsed.mockClear();
  mockSetExpandedWidth.mockClear();
  resetAppRailOrder();
  resetAppRailHidden();
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  resetAppRailOrder();
  resetAppRailHidden();
  vi.unstubAllGlobals();
});

const mockApps: InstalledApp[] = [
  { 
    id: 'work' as AppId, 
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
        currentAppId={'work' as AppId}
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
    expect(html).toContain('apps.work');
    expect(html).toContain('apps.finance');
    
    // Badges mapped correctly
    expect(html).toContain('2');

    // aria-label mapped correctly
    expect(html).toContain('aria-label="apps.work (2)"');
    
    // Test active-state exclusivity (should only be one element with aria-current="page")
    const activeCount = (html.match(/aria-current="page"/g) || []).length;
    expect(activeCount).toBe(1);

    // Expanded desktop rail uses md:w-[200px] and never puts aria-hidden="true" on visible labels
    expect(html).toContain('md:w-[200px]');
    expect(html).toContain('<span class="truncate text-sm font-medium">Vy</span>');
    expect(html).toContain('<span class="truncate text-sm font-medium">apps.work</span>');
    expect(html).not.toContain('aria-hidden="true" class="truncate text-sm font-medium"');

    // Badge pill span carries aria-hidden="true"
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>2<\/span>/);
  });

  it('aggregates multiple numeric badges cleanly', () => {
    mockCollapsed = false;
    const mockMultiBadgeApps: InstalledApp[] = [
      { 
        id: 'work' as AppId, 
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
    expect(html).toContain('aria-label="apps.work (5)"');
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>5<\/span>/);
  });

  it('renders Vy unconditionally at position #1 even when canUseVy is false and omits Overview (#10889)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'work' as AppId}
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

  it('renders the collapsed desktop rail at 76px with single active card box, no nested icon box, and no redundant stacked tooltips (#11755, #12674, #13236)', () => {
    mockCollapsed = true;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'work' as AppId}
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

    // Seamless outer L-frame rail background (bg-sidebar, no desktop border-r) & compact vertical spacing (#13348, #13971).
    expect(html).toContain('bg-sidebar');
    expect(html).not.toContain('border-r border-sidebar-border');
    expect(html).toContain('gap-0.5 px-1 py-1.5 [scrollbar-width:none] [&amp;::-webkit-scrollbar]:hidden');
    expect(html).toContain('min-h-[46px] w-full flex-col justify-center gap-0.5 px-0.5 py-1 focus-visible:ring-inset [@media(max-height:900px)]:min-h-[44px] [@media(max-height:900px)]:gap-0.5 [@media(max-height:900px)]:py-0.5');
    expect(html).not.toContain('gap-1.5 px-1 py-2.5');
    expect(html).not.toContain('min-h-[54px]');
    expect(html).not.toContain('min-h-[50px]');
    expect(html).toMatch(/data-testid="rail-apps-list"[^>]*class="flex shrink-0 flex-col gap-0\.5"/);

    // Single outer active card box with no inner tinted square behind the icon (#13236, #13449).
    expect(html).toContain('bg-card font-medium text-foreground shadow-xs ring-1 ring-border/70 dark:bg-foreground/10 dark:text-foreground dark:ring-foreground/10');
    expect(html).toContain('hover:bg-sidebar-accent hover:text-foreground');
    expect(html).not.toContain('bg-primary/12');
    expect(html).not.toContain('dark:bg-primary/25');
    expect(html).not.toContain('group-hover:bg-foreground/[0.06]');
    expect(html).toContain('text-primary');
    expect(html).toContain('font-semibold text-foreground');
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain('stroke-width="1.85"');

    for (const label of ['Vy', 'apps.work', 'apps.finance']) {
      expect(html, label).toMatch(
        new RegExp(`<span class="[^"]*\\btruncate\\b[^"]*\\btext-center\\b[^"]*\\btext-xs\\b[^"]*tracking-\\[-0\\.01em\\][^"]*">${label}</span>`),
      );
    }
    // Badges anchor on the 24x24 icon slot (count: -top-1 -right-2, dot: -top-0.5 -right-1), before the name, so they cannot cover the name (#13971).
    expect(html).toMatch(/<span class="relative flex size-6 shrink-0[^"]*">(?:(?!<\/a>).)*-top-1 -right-2[^>]*aria-hidden="true">2<\/span><\/span><span[^>]*>apps\.work<\/span>/s);
    expect(html).toMatch(/<span class="relative flex size-6 shrink-0[^"]*">(?:(?!<\/a>).)*-top-0\.5 -right-1 size-2\.5[^>]*aria-hidden="true"><\/span><\/span><span[^>]*>apps\.finance<\/span>/s);
    expect(html).toContain('aria-label="apps.work (2)"');
    expect(html).toContain('aria-label="apps.finance (unreadBadge)"');
    expect((html.match(/aria-current="page"/g) || []).length).toBe(1);

    // Primary stacked app items with visible text labels suppress redundant tooltips;
    // compact icon-only footer utility rows (Settings, Account, Expand) use min-h-[42px] with right-side tooltips (#13300, #13345).
    expect(html).toContain('md:top-10');
    expect(html).toContain('md:h-[calc(100dvh-var(--shell-topbar-h))]');
    expect(html).toContain('data-testid="rail-footer-utilities"');
    expect(html).not.toContain('data-testid="rail-notifications-link"');
    expect(html).not.toContain('data-testid="rail-notifications-badge"');
    expect(html).toContain('data-testid="rail-settings-link"');
    expect(html).toContain('data-testid="account-menu-trigger"');
    expect(html).toContain('min-h-[42px]');
    expect(html).not.toContain('<div data-testid="tooltip-content">Vy</div>');
    expect(html).not.toContain('<div data-testid="tooltip-content">apps.work</div>');
    expect(html).not.toContain('<div data-testid="tooltip-content">apps.finance</div>');
    expect(html).not.toContain('<div data-testid="tooltip-content">bell</div>');
    expect(html).toContain('<div data-testid="tooltip-content">settings</div>');
    expect(html).toContain('<div data-testid="tooltip-content">acme</div>');
    // Bottom collapse/expand toggle is removed in favor of the desktop right-edge drag-resize handle (#13395).
    expect(html).not.toContain('expandAppRail');
    expect(html).not.toContain('collapseAppRail');
    expect(html).toContain('data-testid="app-rail-resize-handle"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('cursor-col-resize');

    // Vy is pinned (not draggable) while apps below Vy are draggable when multiple apps exist.
    expect(html).toMatch(/<a[^>]*draggable="false"[^>]*data-testid="rail-vy-link"/);
    expect(html).toMatch(/<a[^>]*data-testid="rail-app-link-work"[^>]*draggable="true"/);
    expect(html).toMatch(/<a[^>]*data-testid="rail-app-link-finance"[^>]*draggable="true"/);
  });

  it('names eSign the same way under the icon and in the spoken name in both rail widths (#11989, #13236)', () => {
    mockPathname = '/acme/tasks';
    const signApps: InstalledApp[] = [{ id: 'sign' as AppId, home: '/$slug/sign/envelopes' as NavItem['to'], groups: [] }];
    for (const collapsed of [true, false]) {
      mockCollapsed = collapsed;
      const html = renderToStaticMarkup(
        <AppRail slug="acme" apps={signApps} currentAppId={null} badges={{}} appDots={{}} canUseVy={true} gmName="Vy" />
      );
      expect(html).toContain('aria-label="apps.sign"');
      expect(html).toContain('>apps.sign</span>');
      expect(html).not.toContain('<div data-testid="tooltip-content">apps.sign</div>');
      expect(html).not.toContain('appNames.');
    }
  });

  it('uses the same English product names in both languages (#11989, #13691)', () => {
    const shared = {
      messenger: 'Chat',
      mail: 'Mail',
      teamwork: 'Teamwork',
      finance: 'Finance',
      crm: 'CRM',
      marketing: 'Marketing',
      hr: 'HRM',
      sign: 'eSign',
      analytics: 'Analytics',
    };
    expect(viMessages.nav.apps).toEqual({
      ...shared,
      calendar: 'Lịch',
      meetings: 'Cuộc họp',
      work: 'Công việc',
      notes: 'Ghi chú',
      ai: 'Ứng dụng & AI',
    });
    expect(en.nav.apps).toEqual({
      ...shared,
      calendar: 'Calendar',
      meetings: 'Meetings',
      work: 'Work',
      notes: 'Notes',
      ai: 'Apps & AI',
    });
    // Settings and the notification filter name a one-module app from `modules`.
    for (const { modules } of [viMessages, en]) {
      expect(modules).toMatchObject({ messenger: 'Chat', finance: 'Finance', crm: 'CRM', hr: 'HRM', sign: 'eSign', analytics: 'Analytics' });
    }
  });

  it('renders right-edge drag-resize handle on desktop and omits bottom Collapse button (#13395)', () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'work' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />
    );
    expect(html).not.toContain('aria-label="collapseAppRail"');
    expect(html).not.toContain('aria-label="expandAppRail"');
    expect(html).toContain('data-testid="app-rail-resize-handle"');
    expect(html).toContain('aria-valuenow="200"');
    const settings = html.match(/<a[^>]*data-testid="rail-settings-link"[^>]*>/)?.[0] ?? '';
    expect(settings).toContain('h-10 w-full gap-3 px-2.5');
  });

  it('keeps resize handle accessibility strings localized in both languages (#13395)', () => {
    for (const { nav } of [viMessages, en]) {
      expect(nav.railResize.label.length).toBeGreaterThan(5);
      expect(nav.railResize.compact).toContain('{width}');
      expect(nav.railResize.expanded).toContain('{width}');
      expect(nav.railResize.expandedAnnouncement.length).toBeGreaterThan(5);
      expect(nav.railResize.collapsedAnnouncement.length).toBeGreaterThan(5);
    }
  });

  it('renders drawer variant with 44px touch targets and no fixed overlay', () => {
    mockCollapsed = false;
    const html = renderToStaticMarkup(
      <AppRail
        variant="drawer"
        slug="acme"
        apps={mockApps}
        currentAppId={'work' as AppId}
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
    expect(html).not.toContain('>apps.work</span>');
    expect(html).not.toContain('expandAppRail');
    expect(html).not.toContain('data-testid="app-rail-resize-handle"');
    expect(html).toContain('aria-label="apps.work (2)"');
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
    expect(desktopHtml).not.toContain('data-testid="rail-notifications-link"');
    expect(desktopHtml).toContain('data-testid="rail-settings-link"');
    expect(desktopHtml).toContain('data-testid="account-menu-trigger"');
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
    expect(drawerHtml).not.toContain('data-testid="rail-footer-utilities"');
    expect(drawerHtml).not.toContain('data-testid="rail-notifications-link"');
    expect(drawerHtml).not.toContain('data-testid="rail-settings-link"');
    expect(drawerHtml).not.toContain('data-testid="account-menu-trigger"');
  });

  it('renders AccountPopover and zero-CLS skeleton in desktop AppRail footer without duplicating Notifications bell (#13280, #13300, #13345)', () => {
    mockCollapsed = true;
    mockPathname = '/acme/notifications';
    const collapsedHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={null}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
        orgs={[{ orgId: '1', slug: 'acme', name: 'Acme Co' }]}
        email="owner@example.com"
      />,
    );
    expect(collapsedHtml).not.toContain('data-testid="rail-notifications-link"');
    expect(collapsedHtml).not.toContain('data-testid="rail-notifications-badge"');
    expect(collapsedHtml).toContain('data-testid="rail-settings-link"');
    expect(collapsedHtml).toContain('data-testid="account-menu-trigger"');
    expect(collapsedHtml).toContain('title="owner@example.com · Acme Co"');
    expect(collapsedHtml).toContain('<span class="sr-only">account: owner@example.com · Acme Co</span>');
    expect(collapsedHtml).toContain('<div data-testid="tooltip-content">owner@example.com · Acme Co</div>');

    mockCollapsed = false;
    const expandedHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={null}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
        orgs={[{ orgId: '1', slug: 'acme', name: 'Acme Co' }]}
        email="owner@example.com"
      />,
    );
    expect(expandedHtml).not.toContain('data-testid="rail-notifications-link"');
    expect(expandedHtml).not.toContain('data-testid="rail-notifications-badge"');
    expect(expandedHtml).toContain('>Acme Co</span>');
    expect(expandedHtml).toContain('>owner@example.com</span>');

    mockCollapsed = true;
    mockPathname = '/dos/vy';
    const pendingHtml = renderToStaticMarkup(
      <AppRail
        slug="dos"
        apps={mockApps}
        currentAppId={null}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
        orgs={[]}
        email={undefined}
        identityPending={true}
      />,
    );
    expect(pendingHtml).toContain('data-testid="account-menu-skeleton"');
    expect(pendingHtml).toContain('aria-busy="true"');
    expect(pendingHtml).not.toContain('>dos<');
    expect(pendingHtml).not.toContain('title="dos"');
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
        currentAppId={'work' as AppId}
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
        currentAppId={'work' as AppId}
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
        currentAppId={'work' as AppId}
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
    expect(html).not.toMatch(/<a[^>]*aria-current="page"[^>]*aria-label="apps\.work/);

    // When on another screen inside Teamwork that is NOT pinned, the parent Teamwork icon highlights instead.
    mockPathname = '/acme/projects';
    const parentActiveHtml = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        pinnedItems={pinnedItems}
        currentAppId={'work' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect((parentActiveHtml.match(/aria-current="page"/g) || []).length).toBe(1);
    expect(parentActiveHtml).toMatch(/<a[^>]*aria-current="page"[^>]*aria-label="apps\.work"/);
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
    expect(desktopHtml).toMatch(/data-testid="rail-pinned-section"[^>]*class="[^"]*\bgap-0\.5\b[^"]*"/);
    expect(desktopHtml).not.toMatch(/data-testid="rail-pinned-section"[^>]*class="[^"]*\bgap-1\.5\b[^"]*"/);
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
        currentAppId={'work' as AppId}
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
      expect(nav.appOrderMenu.moveUp).toBeTruthy();
      expect(nav.appOrderMenu.moveDown).toBeTruthy();
      expect(nav.appOrderMenu.resetDefault).toBeTruthy();
      expect(nav.appOrderMenu.movedAnnouncement).toContain('{name}');
      expect(nav.appOrderMenu.movedAnnouncement).toContain('{position}');
      expect(nav.appOrderMenu.movedAnnouncement).toContain('{total}');
      expect(nav.appOrderMenu.resetAnnouncement).toBeTruthy();
      for (const value of Object.values(nav.appOrderMenu)) {
        expect(value).not.toContain('\u2014');
      }
    }
  });

  it('reorders desktop apps via drag-and-drop with drop indicator, persists per org, and suppresses click navigation on drop (#13236)', async () => {
    mockCollapsed = true;
    mockPathname = '/acme/tasks';
    const threeApps: InstalledApp[] = [
      ...mockApps,
      {
        id: 'crm' as AppId,
        home: '/$slug/deals' as NavItem['to'],
        groups: [{ id: 'crm' as AppGroupId, items: [{ to: '/$slug/deals', label: 'deals' as any, module: 'crm' } as NavItem] }],
      },
    ];

    const body = domHarness.installScopedDom();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={threeApps}
          currentAppId={'work' as AppId}
          badges={{}}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });

    const appIdsInDom = () =>
      Array.from(body.querySelectorAll('[data-app-id]')).map((el) => el.getAttribute('data-app-id'));
    expect(appIdsInDom()).toEqual(['work', 'finance', 'crm']);

    const dragData = new Map<string, string>();
    const dt = {
      effectAllowed: '',
      dropEffect: '',
      get types() {
        return Array.from(dragData.keys());
      },
      setData: (type: string, value: string) => void dragData.set(type, value),
      getData: (type: string) => dragData.get(type) ?? '',
    };

    const crmLink = body.querySelector('[data-testid="rail-app-link-crm"]')!;
    const teamworkItem = body.querySelector('[data-testid="rail-app-item-work"]')!;
    expect(crmLink).not.toBeNull();
    expect(teamworkItem).not.toBeNull();

    // Start dragging CRM and hover over Teamwork (top edge -> before).
    await act(async () => {
      crmLink.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dt });
    });
    expect(body.querySelector('[data-testid="rail-app-item-crm"]')?.getAttribute('data-dragging')).toBe('true');

    await act(async () => {
      teamworkItem.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true, dataTransfer: dt });
    });
    expect(body.querySelector('[data-testid="rail-drop-indicator-before-work"]')).not.toBeNull();

    // Drop CRM into the gap on the apps list container (preserving the active drop indicator) and ensure click does not navigate.
    const appsList = body.querySelector('[data-testid="rail-apps-list"]')!;
    expect(appsList).not.toBeNull();
    await act(async () => {
      appsList.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true, dataTransfer: dt });
      appsList.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt });
      crmLink.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    });

    expect(appIdsInDom()).toEqual(['crm', 'work', 'finance']);
    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['crm', 'work', 'finance']));
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(body.querySelector('[data-testid="rail-order-announcement"]')?.textContent).toContain(
      'appOrderMenu.movedAnnouncement',
    );
  });

  it('supports Alt+ArrowUp/Alt+ArrowDown keyboard reorder with focus preservation and right-click Reset default order (#13236)', async () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const threeApps: InstalledApp[] = [
      ...mockApps,
      {
        id: 'crm' as AppId,
        home: '/$slug/deals' as NavItem['to'],
        groups: [{ id: 'crm' as AppGroupId, items: [{ to: '/$slug/deals', label: 'deals' as any, module: 'crm' } as NavItem] }],
      },
    ];

    const body = domHarness.installScopedDom();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={threeApps}
          currentAppId={'finance' as AppId}
          badges={{}}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });

    const appIdsInDom = () =>
      Array.from(body.querySelectorAll('[data-app-id]')).map((el) => el.getAttribute('data-app-id'));
    expect(appIdsInDom()).toEqual(['work', 'finance', 'crm']);

    // Focus Finance and press Alt+ArrowUp -> Finance moves to slot 0 and keeps focus.
    const financeLink = body.querySelector('[data-testid="rail-app-link-finance"]')!;
    financeLink.focus();
    await act(async () => {
      financeLink.dispatchEvent({ type: 'keydown', key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(appIdsInDom()).toEqual(['finance', 'work', 'crm']);
    expect(document.activeElement).toBe(body.querySelector('[data-testid="rail-app-link-finance"]'));
    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['finance', 'work', 'crm']));

    // Press Alt+ArrowDown -> moves back down to slot 1 (default order) and removes custom storage key.
    await act(async () => {
      body
        .querySelector('[data-testid="rail-app-link-finance"]')!
        .dispatchEvent({ type: 'keydown', key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(appIdsInDom()).toEqual(['work', 'finance', 'crm']);
    expect(store.has('ludy-app-rail-order:acme')).toBe(false);

    // Open right-click context menu on CRM -> Reset default order is disabled initially, Move up works.
    await act(async () => {
      body
        .querySelector('[data-testid="rail-app-link-crm"]')!
        .dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const resetBefore = body.querySelector('[data-testid="rail-app-reset-order-crm"]')!;
    expect(resetBefore).not.toBeNull();
    expect((resetBefore as unknown as { disabled: boolean }).disabled).toBe(true);

    await act(async () => {
      body
        .querySelector('[data-testid="rail-app-move-up-crm"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(appIdsInDom()).toEqual(['work', 'crm', 'finance']);

    // Re-open context menu on CRM -> Reset default order is now enabled and restores default order.
    await act(async () => {
      body
        .querySelector('[data-testid="rail-app-link-crm"]')!
        .dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const resetAfter = body.querySelector('[data-testid="rail-app-reset-order-crm"]')!;
    expect((resetAfter as unknown as { disabled: boolean }).disabled).toBe(false);

    await act(async () => {
      resetAfter.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(appIdsInDom()).toEqual(['work', 'finance', 'crm']);
    expect(store.has('ludy-app-rail-order:acme')).toBe(false);
    expect(body.querySelector('[data-testid="rail-order-announcement"]')?.textContent).toBe(
      'appOrderMenu.resetAnnouncement',
    );
  });

  it('unpins apps via right-click menu, preserves relative saved order across drag/reorder, shows transient active unpinned slot, and pins back (#13302)', async () => {
    mockCollapsed = true;
    mockPathname = '/acme/accounting';
    const threeApps: InstalledApp[] = [
      ...mockApps,
      {
        id: 'crm' as AppId,
        home: '/$slug/deals' as NavItem['to'],
        groups: [{ id: 'crm' as AppGroupId, items: [{ to: '/$slug/deals', label: 'deals' as any, module: 'crm' } as NavItem] }],
      },
    ];

    const body = domHarness.installScopedDom();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    // Seed a custom order: crm, finance, teamwork.
    setAppRailOrder('acme', ['crm', 'finance', 'work']);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={threeApps}
          currentAppId={'finance' as AppId}
          badges={{}}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });

    const appIdsInDom = () =>
      Array.from(body.querySelectorAll('[data-app-id]')).map((el) => el.getAttribute('data-app-id'));
    expect(appIdsInDom()).toEqual(['crm', 'finance', 'work']);
    expect(body.querySelector('[data-testid="rail-app-link-ai"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="rail-workplace-trigger"]')).toBeNull();
    expect(body.querySelector('[data-testid="rail-app-transient-finance"]')).toBeNull();

    // Right-click Finance -> "Bỏ ghim khỏi thanh trái".
    await act(async () => {
      body
        .querySelector('[data-testid="rail-app-link-finance"]')!
        .dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const unpinBtn = body.querySelector('[data-testid="rail-app-unpin-finance"]')!;
    expect(unpinBtn).not.toBeNull();
    await act(async () => {
      unpinBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Finance leaves rail-apps-list, persists in ludy-app-rail-hidden:acme, and appears in the transient active slot above Workplace.
    expect(appIdsInDom()).toEqual(['crm', 'work']);
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(JSON.stringify(['finance']));
    const transientSlot = body.querySelector('[data-testid="rail-app-transient-finance"]')!;
    expect(transientSlot).not.toBeNull();
    const transientLink = body.querySelector('[data-testid="rail-app-transient-link-finance"]')!;
    expect(transientLink.getAttribute('aria-current')).toBe('page');
    expect(body.querySelectorAll('[aria-current="page"]').length).toBe(1);

    // Move teamwork up while finance is hidden -> merged order matches default ['work', 'finance', 'crm'],
    // cleaning up the redundant custom-order storage key while keeping finance at slot 1 on re-pin.
    await act(async () => {
      body
        .querySelector('[data-testid="rail-app-link-work"]')!
        .dispatchEvent({ type: 'keydown', key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(appIdsInDom()).toEqual(['work', 'crm']);
    expect(store.has('ludy-app-rail-order:acme')).toBe(false);

    // Right-click the transient active slot -> "Ghim lên thanh trái" re-pins Finance in its preserved relative slot (index 1).
    await act(async () => {
      transientLink.dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const pinBackBtn = body.querySelector('[data-testid="rail-app-pin-finance"]')!;
    expect(pinBackBtn).not.toBeNull();
    await act(async () => {
      pinBackBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(body.querySelector('[data-testid="rail-app-transient-finance"]')).toBeNull();
    expect(appIdsInDom()).toEqual(['work', 'finance', 'crm']);
    expect(store.has('ludy-app-rail-hidden:acme')).toBe(false);

    // Leaving an unpinned app removes the transient slot cleanly.
    await act(async () => {
      setAppRailHidden('acme', ['finance']);
    });
    expect(body.querySelector('[data-testid="rail-app-transient-finance"]')).not.toBeNull();
    mockPathname = '/acme/vy';
    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={threeApps}
          currentAppId={null}
          badges={{}}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });
    expect(body.querySelector('[data-testid="rail-app-transient-finance"]')).toBeNull();
  });

  it('fails closed when prefOrgKey is null (unverified org tenancy never applies stored rail prefs, #13302)', () => {
    mockCollapsed = true;
    mockPathname = '/other-org/accounting';
    const store = new Map<string, string>([
      ['ludy-app-rail-hidden:other-org', JSON.stringify(['finance'])],
      ['ludy-app-rail-order:other-org', JSON.stringify(['finance', 'work'])],
    ]);
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const html = renderToStaticMarkup(
      <AppRail
        slug="other-org"
        prefOrgKey={null}
        apps={mockApps}
        currentAppId={'finance' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );

    // Both apps render in default order without hiding finance, enabling drag, or rendering context menus.
    expect(html).toContain('data-testid="rail-app-link-work"');
    expect(html).toContain('data-testid="rail-app-link-finance"');
    expect(html).not.toContain('data-testid="rail-app-transient-finance"');
    expect(html).not.toContain('data-testid="rail-app-move-up-work"');
    expect(html).not.toContain('data-testid="rail-app-unpin-work"');
    expect(html.indexOf('rail-app-link-work')).toBeLessThan(html.indexOf('rail-app-link-finance'));
    expect(html).toMatch(/<a[^>]*data-testid="rail-app-link-work"[^>]*draggable="false"/);
  });

  it('keeps ArrowUp/ArrowDown/Home/End keyboard navigation working when mounted inside an outer NavDrawer SheetContent (#13302)', async () => {
    mockCollapsed = true;
    mockPathname = '/acme/tasks';
    const body = domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <div role="dialog" data-slot="sheet-content">
          <AppRail
            variant="drawer"
            slug="acme"
            apps={mockApps}
            currentAppId={'work' as AppId}
            badges={{}}
            appDots={{}}
            canUseVy={true}
            gmName="Vy"
          />
        </div>,
      );
    });

    const teamworkLink = body.querySelector('[data-testid="rail-app-link-work"]')!;
    const financeLink = body.querySelector('[data-testid="rail-app-link-finance"]')!;
    const appsAiLink = body.querySelector('[data-testid="rail-app-link-ai"]')!;
    expect(teamworkLink).not.toBeNull();
    expect(financeLink).not.toBeNull();
    expect(appsAiLink).not.toBeNull();

    // Pressing ArrowDown from Teamwork moves focus to Finance, then the unified Apps & AI Hub link even inside outer SheetContent.
    teamworkLink.focus();
    await act(async () => {
      teamworkLink.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    expect(document.activeElement).toBe(financeLink);

    await act(async () => {
      financeLink.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    expect(document.activeElement).toBe(appsAiLink);

    // Pressing ArrowUp returns focus to Finance; Home jumps to first focusable rail item.
    await act(async () => {
      appsAiLink.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true, cancelable: true });
    });
    expect(document.activeElement).toBe(financeLink);

    await act(async () => {
      financeLink.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true, cancelable: true });
    });
    expect(document.activeElement).not.toBe(financeLink);

    // Clicking the unified Apps & AI link navigates directly to /$slug/apps without opening any popover or sheet.
    mockNavigate.mockClear();
    await act(async () => {
      appsAiLink.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(mockNavigate).toHaveBeenCalledWith({ to: '/$slug/apps', params: { slug: 'acme' } });
    expect(body.querySelector('[data-testid="workplace-launcher-sheet"]')).toBeNull();
  });

  it('consolidates ai + workplace into one non-unpinnable Apps & AI rail item active on /$slug/apps (#13388)', () => {
    mockCollapsed = true;
    mockPathname = '/acme/apps';
    const appsWithAi: InstalledApp[] = [
      ...mockApps,
      {
        id: 'ai' as AppId,
        home: '/$slug/apps' as NavItem['to'],
        groups: [{ id: 'ai' as AppGroupId, items: [{ to: '/$slug/apps', label: 'appsHub', module: 'kernel' } as NavItem] }],
      },
    ];
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={appsWithAi}
        currentAppId={'ai' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(html.match(/data-testid="rail-app-link-ai"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="rail-apps-hub-divider"');
    expect(html.indexOf('rail-apps-hub-divider')).toBeLessThan(html.indexOf('rail-app-link-ai'));
    expect(html).not.toContain('data-testid="rail-workplace-trigger"');
    expect(html).not.toContain('data-app-id="ai"');
    expect(html).toContain('href="/acme/apps"');
    expect(html).toMatch(/<a[^>]*data-testid="rail-app-link-ai"[^>]*aria-current="page"/);
    // Collapsed stacked rail renders concise `appsHub` ("Ứng dụng"/"Apps") to avoid truncation (#13777).
    expect(html).toContain('>appsHub</span>');
    expect(html).toContain('aria-label="apps.ai"');
  });

  it('omits the Apps & AI divider when no workspace apps render above it (#13691)', () => {
    const onlyAi: InstalledApp[] = [
      {
        id: 'ai' as AppId,
        home: '/$slug/apps' as NavItem['to'],
        groups: [{ id: 'ai' as AppGroupId, items: [{ to: '/$slug/apps', label: 'appsHub' as any, module: 'kernel' } as NavItem] }],
      },
    ];
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={onlyAi}
        currentAppId={'ai' as AppId}
        badges={{}}
        appDots={{}}
        canUseVy={true}
        gmName="Vy"
      />,
    );
    expect(html).toContain('data-testid="rail-app-link-ai"');
    expect(html).not.toContain('data-testid="rail-apps-hub-divider"');
  });

  it('aggregates hidden suite badges and dots onto Apps & AI Hub without double-counting the transient active app (#13691)', async () => {
    const body = domHarness.installScopedDom();
    const store = new Map<string, string>([
      ['ludy-app-rail-hidden:acme', JSON.stringify(['finance', 'marketing'])],
    ]);
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const appsWithSuites: InstalledApp[] = [
      {
        id: 'work' as AppId,
        home: '/$slug/tasks' as NavItem['to'],
        groups: [{ id: 'work' as AppGroupId, items: [{ to: '/$slug/tasks', label: 'tasks' as any, module: 'kernel' } as NavItem] }],
      },
      {
        id: 'finance' as AppId,
        home: '/$slug/accounting' as NavItem['to'],
        groups: [{ id: 'finance' as AppGroupId, items: [{ to: '/$slug/inbox', label: 'documents' as any, module: 'finance' } as NavItem] }],
      },
      {
        id: 'marketing' as AppId,
        home: '/$slug/social' as NavItem['to'],
        groups: [{ id: 'marketing' as AppGroupId, items: [{ to: '/$slug/social', label: 'social' as any, module: 'social' } as NavItem] }],
      },
      {
        id: 'ai' as AppId,
        home: '/$slug/apps' as NavItem['to'],
        groups: [{ id: 'ai' as AppGroupId, items: [{ to: '/$slug/apps', label: 'appsHub' as any, module: 'kernel' } as NavItem] }],
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // Both Finance (count 4) and Marketing (count 2 + dot) are hidden -> Hub shows total 6.
    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={appsWithSuites}
          currentAppId={null}
          badges={{ documents: 4, social: 2 }}
          appDots={{ marketing: true }}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });
    expect(body.querySelector('[data-testid="rail-app-link-ai"]')?.getAttribute('aria-label')).toBe('apps.ai (6)');

    // When Finance is open in the transient active slot, only hidden Marketing (2) aggregates onto the Hub anchor.
    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={appsWithSuites}
          currentAppId={'finance' as AppId}
          badges={{ documents: 4, social: 2 }}
          appDots={{ marketing: true }}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });
    expect(body.querySelector('[data-testid="rail-app-link-ai"]')?.getAttribute('aria-label')).toBe('apps.ai (2)');
    expect(body.querySelector('[data-testid="rail-app-transient-link-finance"]')?.getAttribute('aria-label')).toBe(
      'apps.finance (4, workplace.transientSlotLabel)',
    );

    // Mixed string + numeric badges sum properly (Messenger '5' + Finance 4 -> 9) and preserve '99+' overflow.
    const appsWithMessenger: InstalledApp[] = [
      ...appsWithSuites,
      {
        id: 'messenger' as AppId,
        home: '/$slug/messenger' as NavItem['to'],
        groups: [{ id: 'messenger' as AppGroupId, items: [{ to: '/$slug/messenger', label: 'messenger' as any, module: 'messenger' } as NavItem] }],
      },
    ];
    await act(async () => {
      store.set('ludy-app-rail-hidden:acme', JSON.stringify(['finance', 'messenger']));
      root.render(
        <AppRail
          slug="acme"
          apps={appsWithMessenger}
          currentAppId={null}
          badges={{ documents: 4, messenger: '5' }}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });
    expect(body.querySelector('[data-testid="rail-app-link-ai"]')?.getAttribute('aria-label')).toBe('apps.ai (9)');

    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={appsWithMessenger}
          currentAppId={null}
          badges={{ documents: 4, messenger: '99+' }}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });
    expect(body.querySelector('[data-testid="rail-app-link-ai"]')?.getAttribute('aria-label')).toBe('apps.ai (99+)');
  });

  it('preserves a hidden app slot on first reorder when no prior custom order existed (#13302)', async () => {
    mockCollapsed = false;
    mockPathname = '/acme/tasks';
    const threeApps: InstalledApp[] = [
      ...mockApps,
      {
        id: 'crm' as AppId,
        home: '/$slug/deals' as NavItem['to'],
        groups: [{ id: 'crm' as AppGroupId, items: [{ to: '/$slug/deals', label: 'deals' as any, module: 'crm' } as NavItem] }],
      },
    ];
    const body = domHarness.installScopedDom();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={threeApps}
          currentAppId={'work' as AppId}
          badges={{}}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });

    const appIdsInDom = () =>
      Array.from(body.querySelectorAll('[data-app-id]')).map((el) => el.getAttribute('data-app-id'));
    expect(appIdsInDom()).toEqual(['work', 'finance', 'crm']);

    // Unpin middle app (finance) before any custom order exists, then move crm up before teamwork.
    await act(async () => {
      setAppRailHidden('acme', ['finance']);
    });
    expect(appIdsInDom()).toEqual(['work', 'crm']);

    const crmLink = body.querySelector('[data-testid="rail-app-link-crm"]')!;
    crmLink.focus();
    await act(async () => {
      crmLink.dispatchEvent({ type: 'keydown', key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true });
    });
    expect(appIdsInDom()).toEqual(['crm', 'work']);
    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['crm', 'finance', 'work']));

    // Re-pinning finance restores it in its preserved middle slot between crm and teamwork.
    await act(async () => {
      setAppRailHidden('acme', []);
    });
    expect(appIdsInDom()).toEqual(['crm', 'finance', 'work']);
  });

  it('supports drag-to-resize snapping, double-click toggle, and keyboard Arrow/Enter/Home/End on the resize handle (#13395)', async () => {
    const body = domHarness.installScopedDom();
    mockCollapsed = true;
    mockExpandedWidth = 200;
    mockPathname = '/acme/tasks';

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderRail = async () => {
      await act(async () => {
        root.render(
          <AppRail
            slug="acme"
            apps={mockApps}
            currentAppId={'work' as AppId}
            badges={{}}
            appDots={{}}
            canUseVy={true}
            gmName="Vy"
          />,
        );
      });
    };

    await renderRail();

    const handle = body.querySelector('[data-testid="app-rail-resize-handle"]')!;
    expect(handle).toBeTruthy();
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('tabindex')).toBe('0');

    // Keyboard ArrowRight from compact expands the rail cleanly.
    await act(async () => {
      handle.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
    });
    expect(mockSetCollapsed).toHaveBeenCalledWith(false);
    expect(mockCollapsed).toBe(false);
    await renderRail();

    // Keyboard ArrowRight while expanded grows width in 12px steps (clamped <= 224).
    await act(async () => {
      handle.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
    });
    expect(mockExpandedWidth).toBe(212);
    await renderRail();

    // Keyboard Home snaps back to compact.
    await act(async () => {
      handle.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true, cancelable: true });
    });
    expect(mockCollapsed).toBe(true);
    await renderRail();

    // Keyboard End snaps to expanded max width (224px).
    await act(async () => {
      handle.dispatchEvent({ type: 'keydown', key: 'End', bubbles: true, cancelable: true });
    });
    expect(mockCollapsed).toBe(false);
    expect(mockExpandedWidth).toBe(224);
    await renderRail();

    // Double-click toggles cleanly from expanded back to compact.
    await act(async () => {
      handle.dispatchEvent({ type: 'dblclick', bubbles: true, cancelable: true });
    });
    expect(mockCollapsed).toBe(true);
    await renderRail();

    // Pointer drag wider (>= 116px) snaps to expanded and stores clamped width (186px).
    await act(async () => {
      handle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 76, bubbles: true, cancelable: true });
    });
    await act(async () => {
      window.dispatchEvent({ type: 'pointermove', clientX: 186 } as unknown as Event);
    });
    await act(async () => {
      window.dispatchEvent({ type: 'pointerup', clientX: 186 } as unknown as Event);
    });
    expect(mockCollapsed).toBe(false);
    expect(mockExpandedWidth).toBe(186);
    await renderRail();

    // Pointer drag narrower (< 116px) snaps back to compact.
    await act(async () => {
      handle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 186, bubbles: true, cancelable: true });
    });
    await act(async () => {
      window.dispatchEvent({ type: 'pointermove', clientX: 92 } as unknown as Event);
    });
    await act(async () => {
      window.dispatchEvent({ type: 'pointerup', clientX: 92 } as unknown as Event);
    });
    expect(mockCollapsed).toBe(true);
  });

  it('returns focus to rail-app-link-<id> (and transient link) when dismissing right-click menu with Escape (#13247)', async () => {
    mockCollapsed = true;
    mockPathname = '/acme/accounting';
    const threeApps: InstalledApp[] = [
      ...mockApps,
      {
        id: 'crm' as AppId,
        home: '/$slug/deals' as NavItem['to'],
        groups: [{ id: 'crm' as AppGroupId, items: [{ to: '/$slug/deals', label: 'deals' as any, module: 'crm' } as NavItem] }],
      },
    ];

    const body = domHarness.installScopedDom();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <AppRail
          slug="acme"
          apps={threeApps}
          currentAppId={'finance' as AppId}
          badges={{}}
          appDots={{}}
          canUseVy={true}
          gmName="Vy"
        />,
      );
    });

    const crmItem = body.querySelector('[data-testid="rail-app-item-crm"]')!;
    const crmLink = body.querySelector('[data-testid="rail-app-link-crm"]')!;
    const hiddenCrmTrigger = crmItem.querySelector('[data-rail-item-action="true"]')!;
    expect(crmLink).not.toBeNull();
    expect(hiddenCrmTrigger).not.toBeNull();

    // Right-click CRM to open reorder menu, focus a menu item, then press Escape.
    await act(async () => {
      crmLink.dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const moveUpBtn = body.querySelector('[data-testid="rail-app-move-up-crm"]')!;
    expect(moveUpBtn).not.toBeNull();
    moveUpBtn.focus();
    expect(document.activeElement).toBe(moveUpBtn);

    await act(async () => {
      moveUpBtn.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-slot="dropdown-menu-content"]')).toBeNull();
    expect(document.activeElement).toBe(crmLink);
    expect(document.activeElement).not.toBe(hiddenCrmTrigger);

    // Unpin active Finance via context menu -> AppRailItem unmounts cleanly and focus lands on the transient slot.
    const financeLink = body.querySelector('[data-testid="rail-app-link-finance"]')!;
    await act(async () => {
      financeLink.dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const unpinFinanceBtn = body.querySelector('[data-testid="rail-app-unpin-finance"]')!;
    expect(unpinFinanceBtn).not.toBeNull();
    unpinFinanceBtn.focus();
    await act(async () => {
      unpinFinanceBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const transientSlot = body.querySelector('[data-testid="rail-app-transient-finance"]')!;
    const transientLink = body.querySelector('[data-testid="rail-app-transient-link-finance"]')!;
    const hiddenTransientTrigger = transientSlot.querySelector('[data-rail-item-action="true"]')!;
    expect(transientLink).not.toBeNull();
    expect(hiddenTransientTrigger).not.toBeNull();
    expect(document.activeElement).toBe(transientLink);

    // Right-click the transient active slot, focus its Pin action, then press Escape -> focus returns to transient link.
    await act(async () => {
      transientLink.dispatchEvent({ type: 'contextmenu', bubbles: true, cancelable: true });
    });
    const pinFinanceBtn = body.querySelector('[data-testid="rail-app-pin-finance"]')!;
    expect(pinFinanceBtn).not.toBeNull();
    pinFinanceBtn.focus();
    expect(document.activeElement).toBe(pinFinanceBtn);

    await act(async () => {
      pinFinanceBtn.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-slot="dropdown-menu-content"]')).toBeNull();
    expect(document.activeElement).toBe(transientLink);
    expect(document.activeElement).not.toBe(hiddenTransientTrigger);
  });
});
