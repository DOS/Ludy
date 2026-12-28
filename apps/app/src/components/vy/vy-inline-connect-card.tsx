// SPDX-License-Identifier: AGPL-3.0-only
// Compact card under a Vy reply when a tool reported an integration that is not connected (#13586). The destination comes
// only from VY_CONNECT_CARD_TARGETS and the words only from the catalog, so a reply can neither forge a link nor its label.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { aiConnectionsVisible } from '../../lib/agents.ts';
import { getConfig } from '../../lib/auth.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { VY_CONNECT_CARD_TARGETS, type VyConnector } from '../../lib/vy-tool-trace.ts';

const CONNECTOR_ICON = { ludy_mcp: 'aiConnections', google_calendar: 'calendar', gmail: 'mail' } as const;

// The AI connections screen is off on a server without MCP: no card may lead there.
function mcpScreenOn(): boolean {
  try {
    return aiConnectionsVisible(getConfig().mcpEnabled);
  } catch {
    return false;
  }
}

export function VyInlineConnectCard({
  connector,
  slug,
  installedModules,
  canConnectPersonal = true,
  onNavigate,
}: {
  connector: VyConnector;
  slug: string;
  installedModules: readonly string[];
  canConnectPersonal?: boolean | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('coworkerChat.connectCard');
  if (connector === 'ludy_mcp' && !mcpScreenOn()) return null;
  // Viewers cannot connect personal mailboxes (hidden section) or external calendars (read-only) in Settings.
  if ((connector === 'gmail' || connector === 'google_calendar') && !canConnectPersonal) return null;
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
