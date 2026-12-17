// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AppRail } from '../src/components/app-rail.tsx';
import type { InstalledApp } from '../src/lib/apps.ts';

vi.mock('use-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className, 'aria-current': ariaCurrent }: any) => (
    <a href={to} className={className} aria-current={ariaCurrent} data-testid="link">
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: any) => <>{children}</>,
  Tooltip: ({ children }: any) => <>{children}</>,
  TooltipTrigger: ({ children, asChild }: any) => asChild ? children : <button>{children}</button>,
  TooltipContent: ({ children }: any) => <div data-testid="tooltip-content">{children}</div>,
}));

vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailCollapsed: () => [false, vi.fn()],
}));

const mockApps: InstalledApp[] = [
  { id: 'teamwork', home: '/acme/teamwork', groups: [] },
  { id: 'finance', home: '/acme/finance', groups: [] }
];

describe('AppRail', () => {
  it('renders Vy as the top entry and core apps', () => {
    render(
      <AppRail
        slug="acme"
        apps={mockApps}
        currentAppId="teamwork"
        badges={{ finance: 2 }}
        appDots={{ teamwork: true }}
        vyOpen={false}
        onOpenVy={() => {}}
        canUseVy={true}
        gmName="Vy"
      />
    );
    
    // Vy should be rendered
    expect(screen.getByText('Vy')).toBeDefined();
    // Apps should be rendered
    expect(screen.getByText('apps.teamwork')).toBeDefined();
    expect(screen.getByText('apps.finance')).toBeDefined();
    // Active state
    const links = screen.getAllByTestId('link');
    expect(links[0].getAttribute('aria-current')).toBe('page'); // teamwork is active
    expect(links[1].getAttribute('aria-current')).toBeNull(); // finance is not
    // Badges
    expect(screen.getByText('2')).toBeDefined(); // finance badge
  });
});
