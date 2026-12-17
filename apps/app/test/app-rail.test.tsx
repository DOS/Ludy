// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppRail } from '../src/components/app-rail.tsx';
import type { InstalledApp, AppGroupId, AppId, NavItem } from '../src/lib/apps.ts';

vi.mock('use-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className, 'aria-current': ariaCurrent, 'aria-label': ariaLabel, onClick }: { children: React.ReactNode, to: string, className?: string, 'aria-current'?: string, 'aria-label'?: string, onClick?: (e: any) => void }) => (
    <a href={to} className={className} aria-current={ariaCurrent} aria-label={ariaLabel} onClick={onClick} data-testid="link">
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, asChild, render }: any) => render ? render : asChild ? children : <button>{children}</button>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div data-testid="tooltip-content">{children}</div>,
}));

vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailCollapsed: () => [false, vi.fn()],
}));

const mockApps: InstalledApp[] = [
  { 
    id: 'teamwork' as AppId, 
    home: '/$slug/teamwork' as NavItem['to'], 
    groups: [
      { id: 'group1' as AppGroupId, items: [{ to: '/$slug/teamwork', label: 'social' as any, module: 'teamwork_tasks' } as NavItem] }
    ] 
  },
  { 
    id: 'finance' as AppId, 
    home: '/$slug/finance' as NavItem['to'], 
    groups: [
      { id: 'group2' as AppGroupId, items: [{ to: '/$slug/finance', label: 'finance_overview' as any, module: 'finance_dashboard' } as NavItem] }
    ] 
  }
];

describe('AppRail', () => {
  it('renders Vy toggle and core apps', async () => {
    const onOpenVy = vi.fn();
    render(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId="teamwork"
        badges={{ social: 2 }}
        appDots={{ teamwork: true }}
        vyOpen={false}
        onOpenVy={onOpenVy}
        canUseVy={true}
        gmName="Vy"
      />
    );
    
    // Vy should be rendered
    const vyBtn = screen.getByRole('button', { name: 'Vy' });
    expect(vyBtn).toBeDefined();
    
    // Apps should be rendered
    expect(screen.getByText('apps.teamwork')).toBeDefined();
    expect(screen.getByText('apps.finance')).toBeDefined();
    
    // Badges mapped correctly
    expect(screen.getByText('2')).toBeDefined(); // teamwork badge mapped via 'social'

    // aria-label mapped correctly
    const teamworkLink = screen.getByLabelText('apps.teamwork (2)');
    expect(teamworkLink).toBeDefined();

    // Click Vy
    await userEvent.click(vyBtn);
    expect(onOpenVy).toHaveBeenCalled();
  });
});
