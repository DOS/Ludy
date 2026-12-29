// SPDX-License-Identifier: AGPL-3.0-only
// Compact card under a Vy reply when a tool reported an integration that is not connected (#13586). The destination comes
// only from VY_CONNECT_CARD_TARGETS and the words only from the catalog, so a reply can neither forge a link nor its label.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { VY_CONNECT_CARD_TARGETS, type VyConnector } from '../../lib/vy-tool-trace.ts';

const CONNECTOR_ICON = { google_calendar: 'calendar', gmail: 'mail' } as const;

export function VyInlineConnectCard({
  connector,
  slug,
  installedModules,
  canConnectPersonal,
  onNavigate,
}: {
  connector: VyConnector;
  slug: string;
  installedModules: readonly string[];
  canConnectPersonal: boolean;
  onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('coworkerChat.connectCard');
  // Fail closed when role is unknown or viewer: personal mailboxes (hidden section) and external calendars (read-only) cannot be connected.
  if (!canConnectPersonal) return null;
  // The member's own mailbox is a section of the CRM settings.
  if (connector === 'gmail' && !installedModules.includes('crm')) return null;
  const target = VY_CONNECT_CARD_TARGETS[connector];

  return (
    <div
      data-testid="vy-connect-card"
      data-connector={connector}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2"
    >
      <NavIcon name={CONNECTOR_ICON[connector]} className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 text-sm text-foreground">{t(`message.${connector}`)}</p>
      <Link
        to={target.to}
        params={{ slug }}
        {...('hash' in target ? { hash: target.hash } : {})}
        onClick={() => onNavigate?.()}
        data-testid="vy-connect-card-link"
        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), PHONE_TARGET)}
      >
        {t(`action.${connector}`)}
      </Link>
    </div>
  );
}
