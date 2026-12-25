// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 2 (#12776): Read-only Client Portal Handover Acceptance &
// Punch Readiness section rendered in /-/portal#<token> when portal_link_open_v2
// returns punchReadiness and/or portal-visible ready/signed handovers.
// Strictly read-only: renders aggregate readiness counts and allowlisted handover fields only
// (zero internal punch item rows, zero punch photos, zero clientContact, zero signEnvelopeId).
import {
  vietnamToday,
  type ProjectPortalPublicHandover,
  type ProjectPortalPublicPunchReadiness,
} from '@ludy/kernel-contract';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Card, CardContent } from '@ludy/ui/components/card';
import { useFormat } from '../../i18n/provider.tsx';

export interface PortalPunchHandoverSectionProps {
  punchReadiness?: ProjectPortalPublicPunchReadiness | null | undefined;
  handovers?: readonly ProjectPortalPublicHandover[] | undefined;
}

function formatPortalDay(
  iso: string | null | undefined,
  formatDate: (d: string) => string,
): string {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return formatDate(iso);
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

export function PortalPunchHandoverSection({
  punchReadiness,
  handovers,
}: PortalPunchHandoverSectionProps) {
  const t = useTranslations('projects.portal.public.punchHandover');
  const f = useFormat();

  const visibleHandovers = (handovers ?? []).filter(
    (item) => item.status === 'ready' || item.status === 'signed',
  );
  const hasReadiness = punchReadiness !== null && punchReadiness !== undefined;

  if (!hasReadiness && visibleHandovers.length === 0) {
    return null;
  }

  const openTotal = hasReadiness
    ? punchReadiness.openCritical + punchReadiness.openMajor + punchReadiness.openMinor
    : 0;
  // portal_link_open_v2 counts ready_for_verify inside openCritical/openMajor/openMinor;
  // subtract readyForVerify here so the Open card does not double-count items awaiting verification.
  const openOrInProgress = hasReadiness
    ? Math.max(0, openTotal - punchReadiness.readyForVerify)
    : 0;

  return (
    <section
      className="space-y-4"
      aria-label={t('sectionAria')}
      data-testid="client-portal-punch-handover-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-xs font-semibold text-muted-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {visibleHandovers.length > 0 && (
          <Badge variant="outline" className="tabular-nums">
            {t('handoverCountBadge', { count: String(visibleHandovers.length) })}
          </Badge>
        )}
      </div>

      {hasReadiness && (
        <Card data-testid="portal-punch-readiness-card">
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {t('readinessHeading')}
              </h3>
              <Badge
                variant={punchReadiness.openCritical > 0 ? 'destructive' : 'success'}
                data-testid="portal-punch-readiness-badge"
              >
                {punchReadiness.openCritical > 0
                  ? t('openCriticalBadge', { count: String(punchReadiness.openCritical) })
                  : t('readyForHandoverBadge')}
              </Badge>
            </div>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                <p className="text-xs text-muted-foreground">{t('metrics.total')}</p>
                <p
                  className="mt-1 text-base font-semibold tabular-nums text-foreground"
                  data-testid="portal-punch-readiness-total"
                >
                  {punchReadiness.total}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                <p className="text-xs text-muted-foreground">{t('metrics.open')}</p>
                <p
                  className="mt-1 text-base font-semibold tabular-nums text-foreground"
                  data-testid="portal-punch-readiness-open"
                >
                  {openOrInProgress}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                <p className="text-xs text-muted-foreground">{t('metrics.openCritical')}</p>
                <p
                  className={
                    punchReadiness.openCritical > 0
                      ? 'mt-1 text-base font-semibold tabular-nums text-destructive'
                      : 'mt-1 text-base font-semibold tabular-nums text-foreground'
                  }
                  data-testid="portal-punch-readiness-critical"
                >
                  {punchReadiness.openCritical}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                <p className="text-xs text-muted-foreground">{t('metrics.readyForVerify')}</p>
                <p
                  className="mt-1 text-base font-semibold tabular-nums text-foreground"
                  data-testid="portal-punch-readiness-ready-verify"
                >
                  {punchReadiness.readyForVerify}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                <p className="text-xs text-muted-foreground">{t('metrics.verified')}</p>
                <p
                  className="mt-1 text-base font-semibold tabular-nums text-success"
                  data-testid="portal-punch-readiness-verified"
                >
                  {punchReadiness.verified}
                </p>
              </div>
            </div>
            {punchReadiness.waived > 0 && (
              <p
                className="text-xs text-muted-foreground"
                data-testid="portal-punch-readiness-waived"
              >
                {t('waivedNote', { count: String(punchReadiness.waived) })}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {visibleHandovers.length > 0 && (
        <div className="space-y-3" data-testid="portal-handovers-list">
          {visibleHandovers.map((handover) => (
            <Card
              key={handover.id}
              className={handover.status === 'signed' ? 'border-success/40' : 'border-primary/30'}
              data-testid={`portal-handover-record-${handover.id}`}
            >
              <CardContent className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className="font-mono text-xs">
                        {handover.handoverNumber}
                      </Badge>
                      <Badge
                        variant={handover.status === 'signed' ? 'success' : 'brand'}
                        data-testid={`portal-handover-status-${handover.id}`}
                      >
                        {t(`handoverStatus.${handover.status}`)}
                      </Badge>
                    </div>
                    <h3 className="break-words text-sm font-semibold text-foreground">
                      {handover.title}
                    </h3>
                  </div>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {t('handoverDateLabel', {
                      date: formatPortalDay(handover.handoverDate, f.date),
                    })}
                  </span>
                </div>

                {handover.clientName && (
                  <p className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{t('clientNameLabel')}</span>{' '}
                    {handover.clientName}
                  </p>
                )}

                {handover.scopeSummary && (
                  <p className="whitespace-pre-line break-words text-sm text-muted-foreground">
                    {handover.scopeSummary}
                  </p>
                )}

                {handover.status === 'signed' && (
                  <div
                    className="rounded-md border border-success/30 bg-success/10 px-3 py-2 text-xs text-foreground"
                    data-testid={`portal-handover-signed-meta-${handover.id}`}
                  >
                    {t('signedConfirmation', {
                      signer: handover.signedByClientName || handover.clientName || t('unknownSigner'),
                      date: formatPortalDay(handover.signedAt, f.date),
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
