// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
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
  TooltipTrigger: ({ children, asChild, render }: any) => render ? render : asChild ? children : <button>{children}</button>,
  TooltipContent: ({ children }: any) => <div data-testid="tooltip-content">{children}</div>,
}));

vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailCollapsed: () => [false, vi.fn()],
}));

const mockApps: InstalledApp[] = [
  { id: 'teamwork', home: '/$slug/teamwork' as any, groups: [] },
  { id: 'finance', home: '/$slug/finance' as any, groups: [] }
];

describe('AppRail', () => {
  it('renders Vy as the top entry and core apps', () => {
    const html = renderToString(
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
    expect(html).toContain('Vy');
    // Apps should be rendered
    expect(html).toContain('apps.teamwork');
    expect(html).toContain('apps.finance');
    // Active state
    expect(html).toContain('aria-current="page"'); 
    // Badges
    expect(html).toContain('2'); // finance badge
    
    // mobile 44px
    expect(html).toContain('min-height:44px');
  });
});
