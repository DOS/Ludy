// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 4 (#11789, Refs #11267, ADR-0070):
// Subtle, dismissible contextual partner discovery banner mounted on key finance screens.
// Strictly vendor-neutral: renders null unless OAuth 2.1 partner connect is enabled,
// ACCOUNTING_PARTNER_DIRECTORY_JSON has at least one partner, the org has zero active partner
// grants, the viewer is an owner/admin, and the banner has not been dismissed for this org/touchpoint.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { AccountingPartnerDirectoryEntry } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../../lib/api.ts';
import { getConfig } from '../../lib/auth.ts';
import { SETTINGS_CARD } from '../../routes/settings/tabs.ts';
import { isPartnerGrantActive } from './accounting-partner-settings-card.tsx';

export type PartnerDiscoveryTouchpoint = 'setup' | 'month-end' | 'dossier';

export interface PartnerDiscoveryBannerProps {
  touchpoint: PartnerDiscoveryTouchpoint;
  slug?: string | undefined;
  role?: string | null | undefined;
  localizationPack?: string | null | undefined;
  countryCode?: string | null | undefined;
  className?: string | undefined;
}

export function partnerMatchesOrg(
  partner: Pick<AccountingPartnerDirectoryEntry, 'localizationPacks' | 'countryCodes'>,
  org: { localizationPack?: string | null | undefined; countryCode?: string | null | undefined },
): boolean {
  const pack = org.localizationPack?.trim().toLowerCase();
  if (pack && !partner.localizationPacks.some((p) => p.toLowerCase() === pack)) {
    return false;
  }
  const country = org.countryCode?.trim().toUpperCase();
  if (country && !partner.countryCodes.some((c) => c.toUpperCase() === country)) {
    return false;
  }
  return true;
}

const DISMISS_STORAGE_PREFIX = 'ludy:partner-discovery-dismissed';

export function partnerDiscoveryDismissKey(orgKey: string, touchpoint: PartnerDiscoveryTouchpoint): string {
  return `${DISMISS_STORAGE_PREFIX}:${orgKey}:${touchpoint}`;
}

export function isPartnerOAuthEnabled(): boolean {
  try {
    return getConfig().mcpEnabled === true;
  } catch {
    return false;
  }
}

function readDismissed(storageKey: string): boolean {
  if (!storageKey || typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(storageKey) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(storageKey: string): void {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, '1');
  } catch {
    // Ignore storage quota or private-mode errors; in-memory state still hides the banner.
  }
}

const TOUCHPOINT_KEY: Record<PartnerDiscoveryTouchpoint, 'setup' | 'monthEnd' | 'dossier'> = {
  setup: 'setup',
  'month-end': 'monthEnd',
  dossier: 'dossier',
};

export function PartnerDiscoveryBanner({
  touchpoint,
  slug,
  role,
  localizationPack,
  countryCode,
  className,
}: PartnerDiscoveryBannerProps) {
  const t = useTranslations('accountingPartnerDiscovery');
  const headingId = useId();
  const oauthEnabled = isPartnerOAuthEnabled();
  const knownNonManager = role !== undefined && role !== 'owner' && role !== 'admin';
  const needsOrg =
    slug === undefined ||
    role === undefined ||
    (localizationPack === undefined && countryCode === undefined);

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions({ input: {} }),
    enabled: oauthEnabled && !knownNonManager && needsOrg,
    staleTime: 60_000,
  });

  const effectiveSlug = slug ?? orgQuery.data?.slug ?? '';
  const effectiveRole = role !== undefined ? role : orgQuery.data?.role;
  const effectivePack =
    localizationPack !== undefined ? localizationPack : orgQuery.data?.localizationPack;
  const effectiveCountry =
    countryCode !== undefined ? countryCode : orgQuery.data?.countryCode;
  const canManage = effectiveRole === 'owner' || effectiveRole === 'admin';
  const storageKey = effectiveSlug ? partnerDiscoveryDismissKey(effectiveSlug, touchpoint) : '';

  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const isDismissed =
    storageKey !== '' && (dismissedKeys.has(storageKey) || readDismissed(storageKey));

  const shouldQuery = canManage && oauthEnabled && effectiveSlug !== '' && !isDismissed;

  const directory = useQuery({
    ...orpc.financePartnerConnect.partnerDirectory.queryOptions({ input: {} }),
    enabled: shouldQuery,
    staleTime: 5 * 60_000,
  });
  const grants = useQuery({
    ...orpc.financePartnerConnect.partnerGrantList.queryOptions({ input: {} }),
    enabled: shouldQuery,
    staleTime: 60_000,
  });

  if (!shouldQuery) return null;
  if (needsOrg && !orgQuery.data) return null;
  if (!directory.data || !grants.data) return null;

  const partners = directory.data.partners.filter((partner) =>
    partnerMatchesOrg(partner, {
      localizationPack: effectivePack,
      countryCode: effectiveCountry,
    }),
  );
  if (partners.length === 0) return null;

  const activeGrants = grants.data.filter((grant) => isPartnerGrantActive(grant));
  if (activeGrants.length > 0) return null;

  const featuredPartner = partners.find((partner) => partner.recommended) ?? null;
  const touchpointKey = TOUCHPOINT_KEY[touchpoint];

  const partnerHint = featuredPartner
    ? partners.length > 1
      ? t('featuredWithMore', { name: featuredPartner.name, otherCount: partners.length - 1 })
      : t('featuredSingle', { name: featuredPartner.name })
    : t('availableCount', { count: partners.length });

  const handleDismiss = () => {
    if (!storageKey) return;
    writeDismissed(storageKey);
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      next.add(storageKey);
      return next;
    });
  };

  return (
    <Card
      role="region"
      aria-labelledby={headingId}
      padding="sm"
      className={cn('block border-border/80 bg-muted/20 text-sm', className)}
      data-testid="partner-discovery-banner"
      data-touchpoint={touchpoint}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('badge')}</Badge>
            <h3 id={headingId} className="text-sm font-medium text-foreground">
              {t(`touchpoints.${touchpointKey}.title`)}
            </h3>
          </div>
          <p className="text-xs leading-relaxed text-subtle-foreground">
            {t(`touchpoints.${touchpointKey}.body`)}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="partner-discovery-meta">
            {partnerHint} · {t('oauthSafetyNote')}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Link
            to="/$slug/settings/accounting"
            params={{ slug: effectiveSlug }}
            hash={SETTINGS_CARD.accountingPartner}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: 'max-md:min-h-11',
            })}
            data-testid="partner-discovery-settings-link"
          >
            {t('reviewPartners')}
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11 text-muted-foreground hover:text-foreground"
            aria-label={t('dismissLabel')}
            data-testid="partner-discovery-dismiss"
            onClick={handleDismiss}
          >
            {t('dismiss')}
          </Button>
        </div>
      </div>
    </Card>
  );
}
