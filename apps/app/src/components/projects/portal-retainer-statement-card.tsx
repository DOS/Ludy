// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal Retainer Hour Statement Card (Wave 35A Slice 2, #10870).
// Renders strictly client-safe billable hours, effective cap, carry-in, burn bar,
// rollover/renewal rules, and a collapsible past cycles table (up to 12 cycles).
// Zero internal cost, labor rate, margin, non-billable time, or employee PII.
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  vietnamToday,
  type ProjectPortalPublicRetainerCycle,
  type ProjectPortalPublicRetainerStatement,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { useFormat } from '../../i18n/provider.tsx';

export interface PortalRetainerStatementCardProps {
  retainerStatement: ProjectPortalPublicRetainerStatement;
}

function burnBadgeVariant(
  status: ProjectPortalPublicRetainerCycle['burnStatus'],
): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'over_100') return 'destructive';
  if (status === 'warning_80') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function renewalBadgeVariant(
  status: ProjectPortalPublicRetainerStatement['renewalStatus'],
): 'destructive' | 'warning' | 'outline' {
  if (status === 'expired') return 'destructive';
  if (status === 'urgent_7') return 'warning';
  return 'outline';
}

function isPositiveDecimal(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const dec = money(raw);
    return dec.isFinite() && dec.greaterThan(0);
  } catch {
    return false;
  }
}

function clampedBurnProgress(burnPct: string | null): number {
  if (!burnPct) return 0;
  try {
    const dec = money(burnPct);
    if (!dec.isFinite() || dec.lessThanOrEqualTo(0)) return 0;
    const rounded = Number(dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0));
    return Math.min(100, Math.max(0, rounded));
  } catch {
    return 0;
  }
}

export function PortalRetainerStatementCard({
  retainerStatement,
}: PortalRetainerStatementCardProps) {
  const t = useTranslations('projects.portal.public.retainerStatement');
  const f = useFormat();
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyRegionId = useId();

  const todayVn = vietnamToday(new Date());
  const currentCycle =
    retainerStatement.cycles.find(
      (cycle) =>
        cycle.startOn !== null &&
        cycle.endOn !== null &&
        cycle.startOn <= todayVn &&
        cycle.endOn >= todayVn,
    ) ??
    retainerStatement.cycles.find((cycle) => cycle.startOn !== null && cycle.startOn <= todayVn) ??
    retainerStatement.cycles[0] ??
    null;
  const pastCycles = currentCycle
    ? retainerStatement.cycles.filter((cycle) => cycle.milestoneId !== currentCycle.milestoneId)
    : [];

  const rolloverText =
    retainerStatement.rolloverMode === 'carry_unused'
      ? retainerStatement.rolloverCapHours
        ? t('rolloverCarryCapped', { hours: retainerStatement.rolloverCapHours })
        : t('rolloverCarry')
      : retainerStatement.rolloverMode === 'none'
        ? t('rolloverNone')
        : null;

  const renewalLabel = (() => {
    if (!retainerStatement.renewalOn) return null;
    const date = f.date(retainerStatement.renewalOn);
    if (retainerStatement.renewalStatus === 'expired') {
      return t('renewalExpired', { date });
    }
    if (retainerStatement.renewalStatus === 'urgent_7' && retainerStatement.daysUntilRenewal !== null) {
      return t('renewalUrgent', { days: retainerStatement.daysUntilRenewal, date });
    }
    if (retainerStatement.renewalStatus === 'upcoming_30' && retainerStatement.daysUntilRenewal !== null) {
      return t('renewalUpcoming', { days: retainerStatement.daysUntilRenewal, date });
    }
    return t('renewalOn', { date });
  })();

  const currentProgressPct = currentCycle ? clampedBurnProgress(currentCycle.burnPct) : 0;
  const currentHasOverage = currentCycle ? isPositiveDecimal(currentCycle.overageHours) : false;
  const currentHasCarryIn = currentCycle ? isPositiveDecimal(currentCycle.carryInHours) : false;

  return (
    <section
      className="space-y-3"
      aria-label={t('sectionTitle')}
      data-testid="portal-retainer-statement-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-xs font-semibold text-muted-foreground">{t('sectionTitle')}</h2>
          <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {retainerStatement.cadence && (
            <Badge variant="outline">
              {retainerStatement.cadence === 'quarterly' ? t('cadenceQuarterly') : t('cadenceMonthly')}
            </Badge>
          )}
          {renewalLabel && (
            <Badge
              variant={renewalBadgeVariant(retainerStatement.renewalStatus)}
              data-testid="portal-retainer-renewal-badge"
            >
              {renewalLabel}
            </Badge>
          )}
        </div>
      </div>

      <Card>
        <CardContent className="space-y-4 p-4">
          {!currentCycle ? (
            <p className="text-xs text-muted-foreground" data-testid="portal-retainer-empty">
              {t('empty')}
            </p>
          ) : (
            <div className="space-y-4" data-testid="portal-retainer-current-cycle">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('currentPeriod', { period: currentCycle.periodKey })}
                  </h3>
                  {currentCycle.startOn && currentCycle.endOn && (
                    <p className="text-xs text-muted-foreground">
                      {t('periodWindow', {
                        start: f.date(currentCycle.startOn),
                        end: f.date(currentCycle.endOn),
                      })}
                    </p>
                  )}
                </div>
                <Badge
                  variant={burnBadgeVariant(currentCycle.burnStatus)}
                  data-testid="portal-retainer-burn-badge"
                >
                  {currentCycle.burnStatus === 'warning_80' || currentCycle.burnStatus === 'over_100'
                    ? t(`burnStatuses.${currentCycle.burnStatus}`, { pct: currentCycle.burnPct ?? '0' })
                    : t(`burnStatuses.${currentCycle.burnStatus}`)}
                </Badge>
              </div>

              <div className="grid gap-3 rounded-lg border border-border bg-muted/25 p-3 sm:grid-cols-3">
                <div className="space-y-0.5">
                  <p className="text-xs text-muted-foreground">{t('hoursUsedLabel')}</p>
                  <p className="text-sm font-semibold text-foreground tabular-nums" data-testid="portal-retainer-used-hours">
                    {t('hoursUnit', { hours: currentCycle.usedBillableHours })}
                  </p>
                </div>
                <div className="space-y-0.5">
                  <p className="text-xs text-muted-foreground">{t('hoursCapLabel')}</p>
                  <p className="text-sm font-semibold text-foreground tabular-nums" data-testid="portal-retainer-cap-hours">
                    {currentCycle.effectiveCapHours
                      ? t('hoursUnit', { hours: currentCycle.effectiveCapHours })
                      : t('uncapped')}
                  </p>
                  {currentHasCarryIn && (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('carryInLabel')}: +{t('hoursUnit', { hours: currentCycle.carryInHours })}
                    </p>
                  )}
                </div>
                <div className="space-y-0.5">
                  <p className="text-xs text-muted-foreground">
                    {currentHasOverage ? t('overageLabel') : t('remainingLabel')}
                  </p>
                  <p
                    className={`text-sm font-semibold tabular-nums ${
                      currentHasOverage ? 'text-destructive' : 'text-foreground'
                    }`}
                    data-testid="portal-retainer-remaining-hours"
                  >
                    {currentHasOverage
                      ? `+${t('hoursUnit', { hours: currentCycle.overageHours })}`
                      : currentCycle.remainingHours !== null
                        ? t('hoursUnit', { hours: currentCycle.remainingHours })
                        : t('uncapped')}
                  </p>
                </div>
              </div>

              {currentCycle.burnPct !== null && (
                <div className="space-y-1">
                  <div
                    role="progressbar"
                    aria-label={t('burnProgressAria', { pct: currentCycle.burnPct })}
                    aria-valuenow={currentProgressPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
                    data-testid="portal-retainer-burn-bar"
                  >
                    <div
                      className={`h-full rounded-full transition-all ${
                        currentCycle.burnStatus === 'over_100'
                          ? 'bg-destructive'
                          : currentCycle.burnStatus === 'warning_80'
                            ? 'bg-warning'
                            : 'bg-primary'
                      }`}
                      style={{ width: `${currentProgressPct}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {rolloverText && (
            <p className="text-xs text-muted-foreground" data-testid="portal-retainer-rollover-rule">
              {rolloverText}
            </p>
          )}

          {pastCycles.length > 0 && (
            <div className="space-y-2 border-t border-border pt-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 gap-1.5"
                aria-expanded={historyOpen}
                aria-controls={historyRegionId}
                data-testid="portal-retainer-history-toggle"
                onClick={() => setHistoryOpen((prev) => !prev)}
              >
                <ProjectIcon name={historyOpen ? 'arrowUp' : 'arrowDown'} className="size-4" />
                <span>
                  {historyOpen
                    ? t('historyToggleHide')
                    : t('historyToggleShow', { count: pastCycles.length })}
                </span>
              </Button>

              {historyOpen && (
                <div
                  id={historyRegionId}
                  className="rounded-lg border border-border"
                  data-testid="portal-retainer-history-table"
                >
                  <Table className="text-xs">
                    <TableHeader className="bg-muted/40 text-muted-foreground">
                      <TableRow>
                        <TableHead className="px-3 py-2 font-medium">{t('colPeriod')}</TableHead>
                        <TableHead className="px-3 py-2 font-medium">{t('colCap')}</TableHead>
                        <TableHead className="px-3 py-2 font-medium">{t('colUsed')}</TableHead>
                        <TableHead className="px-3 py-2 font-medium">{t('colRemaining')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pastCycles.map((cycle) => {
                        const over = isPositiveDecimal(cycle.overageHours);
                        return (
                          <TableRow key={cycle.milestoneId} data-testid={`portal-retainer-history-row-${cycle.milestoneId}`}>
                            <TableCell className="px-3 py-2 font-medium text-foreground">
                              <div>{cycle.periodKey}</div>
                              {cycle.startOn && cycle.endOn && (
                                <div className="text-muted-foreground">
                                  {t('periodWindow', {
                                    start: f.date(cycle.startOn),
                                    end: f.date(cycle.endOn),
                                  })}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="px-3 py-2 tabular-nums text-foreground">
                              {cycle.effectiveCapHours
                                ? t('hoursUnit', { hours: cycle.effectiveCapHours })
                                : t('uncapped')}
                            </TableCell>
                            <TableCell className="px-3 py-2 tabular-nums text-foreground">
                              {t('hoursUnit', { hours: cycle.usedBillableHours })}
                            </TableCell>
                            <TableCell
                              className={`px-3 py-2 tabular-nums ${
                                over ? 'font-medium text-destructive' : 'text-foreground'
                              }`}
                            >
                              {over
                                ? `+${t('hoursUnit', { hours: cycle.overageHours })}`
                                : cycle.remainingHours !== null
                                  ? t('hoursUnit', { hours: cycle.remainingHours })
                                  : t('uncapped')}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
