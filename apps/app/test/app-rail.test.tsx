// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRail } from '../src/components/app-rail.tsx';
import type { InstalledApp, AppGroupId, AppId, NavItem } from '../src/lib/apps.ts';
import type { ReactNode, AriaAttributes } from 'react';

vi.mock('use-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className, 'aria-current': ariaCurrent, 'aria-label': ariaLabel, onClick }: { children: ReactNode, to: string, className?: string, 'aria-current'?: AriaAttributes['aria-current'], 'aria-label'?: string, onClick?: (e: any) => void }) => (
    <a href={to} className={className} aria-current={ariaCurrent} aria-label={ariaLabel} onClick={onClick} data-testid="link">
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, asChild, render }: any) => render ? render : asChild ? children : <button>{children}</button>,
  TooltipContent: ({ children }: { children: ReactNode }) => <div data-testid="tooltip-content">{children}</div>,
}));

vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailCollapsed: () => [false, vi.fn()],
}));

const mockApps: InstalledApp[] = [
  { 
    id: 'tasks' as AppId, 
    home: '/$slug/tasks' as NavItem['to'], 
    groups: [
      { id: 'group1' as AppGroupId, items: [{ to: '/$slug/tasks', label: 'social' as any, module: 'teamwork_tasks' } as NavItem] }
    ] 
  },
  { 
    id: 'accounting' as AppId, 
    home: '/$slug/accounting' as NavItem['to'], 
    groups: [
      { id: 'group2' as AppGroupId, items: [{ to: '/$slug/accounting', label: 'finance_overview' as any, module: 'finance_dashboard' } as NavItem] }
    ] 
  }
];

describe('AppRail', () => {
  it('renders Vy toggle and core apps correctly to static markup', () => {
    const onOpenVy = vi.fn();
    const html = renderToStaticMarkup(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId={'tasks' as AppId}
        badges={{ social: 2 }}
        appDots={{ tasks: true }}
        vyOpen={false}
        onOpenVy={onOpenVy}
        canUseVy={true}
        gmName="Vy"
      />
    );
    
    // Vy should be rendered
    expect(html).toContain('Vy');
    
    // Apps should be rendered
    expect(html).toContain('apps.tasks');
    expect(html).toContain('apps.accounting');
    
    // Badges mapped correctly
    expect(html).toContain('2');

    // aria-label mapped correctly
    expect(html).toContain('aria-label="apps.tasks (2)"');
    expect(html).toContain('aria-current="page"');
  });
});
