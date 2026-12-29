// SPDX-License-Identifier: AGPL-3.0-only
import type { Ref } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { brandName } from '../i18n/brand.ts';
import type { QuickCreateItem } from '../lib/quick-create.ts';
import { DesktopNotetakerPill } from './desktop-notetaker-controls.tsx';
import { QuickCreateMenu } from './quick-create-menu.tsx';
import { Logo, LogoMark } from './ui.tsx';

// The phone's header (issue #1245, updated #4926): menu button (44px), compact home mark + org name
// (two lines with full-name tooltip), optional quick-create `+` menu (44px), and icon-only Cmd+K search (44px).
export function PhoneHeader({
  headerRef,
  slug,
  orgName,
  attention,
  onOpenMenu,
  onOpenPalette,
  onOpenVy,
  vyOpen = false,
  hideVyTrigger = false,
  gmName,
  quickCreateItems,
  onOpenQuickCapture,
}: {
  headerRef?: Ref<HTMLElement>;
  slug?: string | undefined;
  orgName: string | undefined;
  // A dot on the menu button when something waits in the inbox.
  attention: boolean;
  onOpenMenu: () => void;
  onOpenPalette: () => void;
  onOpenVy?: (() => void) | undefined;
  vyOpen?: boolean | undefined;
  hideVyTrigger?: boolean | undefined;
  gmName?: string | undefined;
  quickCreateItems?: readonly QuickCreateItem[] | undefined;
  onOpenQuickCapture?: (() => void) | undefined;
}) {
  const t = useTranslations('nav');
  const tp = useTranslations('palette');
  const vyLabel = t('vyDrawer.trigger', { name: gmName ?? COWORKER_ROSTER.gm });
  return (
    <header ref={headerRef} className="flex items-center gap-1.5 border-b bg-sidebar px-2.5 py-2 md:hidden print:hidden">
      <button
        type="button"
        onClick={onOpenMenu}
        aria-label={t('openMenu')}
        className="relative grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <NavIcon name="menu" className="size-5" />
        {attention && <span className="absolute top-2 right-2 size-2 rounded-full bg-primary" aria-hidden="true" />}
      </button>
      {slug && (
        <Link
          to="/$slug/vy"
          params={{ slug }}
          aria-label={`${brandName()}, ${gmName ?? COWORKER_ROSTER.gm}`}
          data-testid="phone-home-link"
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg px-1 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <LogoMark />
        </Link>
      )}
      {orgName ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-testid="phone-org-name"
                className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-medium [overflow-wrap:anywhere]"
              />
            }
          >
            {orgName}
          </TooltipTrigger>
          <TooltipContent>{orgName}</TooltipContent>
        </Tooltip>
      ) : (
        <span data-testid="phone-org-name" className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-medium [overflow-wrap:anywhere]">
          {slug ? brandName() : <Logo />}
        </span>
      )}
      {slug && <DesktopNotetakerPill slug={slug} compact />}
      {slug && onOpenVy && !hideVyTrigger && (
        <button
          type="button"
          onClick={onOpenVy}
          aria-expanded={vyOpen}
          aria-label={vyLabel}
          data-testid="phone-vy-btn"
          className="grid size-11 shrink-0 place-items-center rounded-lg border text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <NavIcon name="appAi" className="size-5 text-proposal" />
        </button>
      )}
      {slug && quickCreateItems && (
        <QuickCreateMenu
          slug={slug}
          items={quickCreateItems}
          onOpenQuickCapture={onOpenQuickCapture}
          variant="phone"
          testId="phone-quick-create-btn"
        />
      )}
      <button
        type="button"
        onClick={onOpenPalette}
        aria-label={tp('open')}
        data-testid="phone-search"
        className="grid size-11 shrink-0 place-items-center rounded-lg border text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <NavIcon name="search" className="size-5" />
      </button>
    </header>
  );
}
