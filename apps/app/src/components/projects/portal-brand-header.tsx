// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal branded header (#9787, Wave 29B Slice 2).
// Fail-closed brand logo (base64 PNG/JPEG/WebP only, never SVG or external URLs), validated #RRGGBB CSS var stripe,
// expiry badge, deliverable approval progress summary, and optional overview/request tab bar.
import { useTranslations } from 'use-intl';
import { vietnamToday, type ProjectPortalBrand } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { useFormat } from '../../i18n/provider.tsx';
import {
  isSafePortalBrandLogo,
  normalizePortalBrandAccent,
  portalBrandAccentStyle,
  type PortalPublicApprovalSummary,
} from '../../lib/project-portal.ts';

export interface PortalBrandHeaderProps {
  brand: ProjectPortalBrand | null;
  org: string;
  portalLabel?: string | undefined;
  expiresAt: string;
  doneCount?: number | undefined;
  totalTaskCount?: number | undefined;
  approvalSummary?: PortalPublicApprovalSummary | undefined;
  embeddedIntakeTab?:
    | {
        activeTab: 'overview' | 'request';
        onSelectTab: (tab: 'overview' | 'request') => void;
      }
    | undefined;
}

export function PortalBrandHeader({
  brand,
  org,
  portalLabel,
  expiresAt,
  doneCount = 0,
  totalTaskCount = 0,
  approvalSummary,
  embeddedIntakeTab,
}: PortalBrandHeaderProps) {
  const t = useTranslations('projects.portal.public');
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const displayName = brand?.name?.trim() || org;
  const safeLogo = isSafePortalBrandLogo(brand?.logo) ? brand.logo : null;
  const safeAccent = normalizePortalBrandAccent(brand?.accent);
  const accentStyle = portalBrandAccentStyle(safeAccent);

  return (
    <header
      className="overflow-hidden rounded-xl border border-border bg-card"
      style={accentStyle}
      data-testid="portal-brand-header"
    >
      {safeAccent && (
        <div
          aria-hidden="true"
          data-testid="portal-brand-accent-stripe"
          className="h-1.5 w-full bg-[var(--portal-brand-accent)]"
        />
      )}
      <div className="space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            {safeLogo && (
              <img
                src={safeLogo}
                alt={displayName}
                className="h-9 w-auto max-w-40 shrink-0 rounded object-contain"
                data-testid="portal-brand-logo"
              />
            )}
            <p className="min-w-0 truncate text-xs font-medium text-muted-foreground" data-testid="client-portal-org">
              {t('sharedBy', { org: displayName })}
            </p>
          </div>
          <Badge variant="outline" data-testid="client-portal-expiry">
            {t('expiresOn', { date: formatDay(expiresAt) })}
          </Badge>
        </div>

        {portalLabel && (
          <>
            <h1
              id="client-portal-title"
              className="break-words text-xl font-semibold text-foreground"
              data-testid="client-portal-label"
            >
              {portalLabel}
            </h1>

            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" className="tabular-nums" data-testid="client-portal-progress">
                {t('progressSummary', { done: doneCount, total: totalTaskCount })}
              </Badge>
              <span>{t('readOnlyHint')}</span>
            </div>

            {approvalSummary && approvalSummary.total > 0 && (
              <div
                className="flex flex-wrap items-center gap-2 pt-0.5"
                aria-label={t('approvalSummaryLabel')}
                data-testid="portal-brand-approval-summary"
              >
                <Badge variant="success" className="tabular-nums" data-testid="portal-approval-count-approved">
                  {t('approvalSummaryApproved', { count: approvalSummary.approved })}
                </Badge>
                <Badge variant="warning" className="tabular-nums" data-testid="portal-approval-count-changes">
                  {t('approvalSummaryChanges', { count: approvalSummary.changesRequested })}
                </Badge>
                <Badge variant="outline" className="tabular-nums" data-testid="portal-approval-count-awaiting">
                  {t('approvalSummaryAwaiting', { count: approvalSummary.awaiting })}
                </Badge>
              </div>
            )}
          </>
        )}

        {embeddedIntakeTab && (
          <nav
            aria-label={t('portalTabsLabel')}
            className="flex flex-wrap items-center gap-2 border-t border-border pt-3"
            data-testid="client-portal-tabs"
          >
            <Button
              type="button"
              aria-pressed={embeddedIntakeTab.activeTab === 'overview'}
              variant={embeddedIntakeTab.activeTab === 'overview' ? 'default' : 'outline'}
              size="sm"
              className="min-h-11"
              data-testid="client-portal-tab-overview"
              onClick={() => embeddedIntakeTab.onSelectTab('overview')}
            >
              {t('tabOverview')}
            </Button>
            <Button
              type="button"
              aria-pressed={embeddedIntakeTab.activeTab === 'request'}
              variant={embeddedIntakeTab.activeTab === 'request' ? 'default' : 'outline'}
              size="sm"
              className="min-h-11"
              data-testid="client-portal-tab-request"
              onClick={() => embeddedIntakeTab.onSelectTab('request')}
            >
              {t('tabSubmitRequest')}
            </Button>
          </nav>
        )}
      </div>
    </header>
  );
}
