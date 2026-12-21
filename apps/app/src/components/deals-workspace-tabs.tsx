// SPDX-License-Identifier: AGPL-3.0-only
// Compact inline workspace switcher for the Deals tab group (#10657):
// switches cleanly between Deals, org-wide Quotes, and org-wide Sales Orders without adding top-level sidebar bloat.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export type DealsWorkspaceTab = 'deals' | 'quotes' | 'orders';

const WORKSPACE_TABS: ReadonlyArray<{
  key: DealsWorkspaceTab;
  to: '/$slug/deals' | '/$slug/quotes' | '/$slug/orders';
  labelKey: 'deals' | 'quotes' | 'salesOrders';
  testId: string;
}> = [
  { key: 'deals', to: '/$slug/deals', labelKey: 'deals', testId: 'deals-workspace-tab-deals' },
  { key: 'quotes', to: '/$slug/quotes', labelKey: 'quotes', testId: 'deals-workspace-tab-quotes' },
  { key: 'orders', to: '/$slug/orders', labelKey: 'salesOrders', testId: 'deals-workspace-tab-orders' },
];

export function DealsWorkspaceTabs({ active, slug }: { active: DealsWorkspaceTab; slug: string }) {
  const tNav = useTranslations('nav');
  const tQuotes = useTranslations('quotes.workspace');

  return (
    <nav
      aria-label={tQuotes('tabsLabel')}
      data-testid="deals-workspace-tabs"
      className="scroll-fade-x inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-muted p-1"
    >
      {WORKSPACE_TABS.map((tab) => {
        const isActive = tab.key === active;
        return (
          <Link
            key={tab.key}
            to={tab.to}
            params={{ slug }}
            aria-current={isActive ? 'page' : undefined}
            data-testid={tab.testId}
            className={cn(
              'inline-flex items-center justify-center rounded-md px-3 py-1 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
              PHONE_TARGET,
              isActive
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {tNav(tab.labelKey)}
          </Link>
        );
      })}
    </nav>
  );
}
