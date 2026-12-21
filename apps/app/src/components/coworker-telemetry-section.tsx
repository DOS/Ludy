// SPDX-License-Identifier: AGPL-3.0-only
// Zero-LLM, zero-PII AI coworker proposal effectiveness panel (#9315) mounted inside CRM Reports.
// Shows accept-as-is %, accept-with-edit %, dismiss/expired %, median time-to-action, and manual actions saved
// across enabled AI coworkers over selectable 7d / 30d / 90d windows.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  COWORKER_TELEMETRY_WINDOWS,
  type CoworkerTelemetryKey,
  type CoworkerTelemetryWindow,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useCoworkerNames, type CoworkerNames } from '../lib/coworker-names.ts';
import { CardSkeleton, DataTable, Empty, ErrorText } from './ui.tsx';

export type TelemetryDurationParts =
  | { kind: 'seconds'; seconds: number }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'minutesSeconds'; minutes: number; seconds: number }
  | { kind: 'hoursMinutes'; hours: number; minutes: number };

/** Splits a non-negative latency in seconds into compact human-readable duration units (#9315). */
export function splitTelemetrySeconds(rawSeconds: number): TelemetryDurationParts {
  const total = Math.max(0, Math.round(rawSeconds));
  if (total < 60) return { kind: 'seconds', seconds: total };
  const totalMinutes = Math.floor(total / 60);
  const remSeconds = total % 60;
  if (totalMinutes < 60) {
    if (remSeconds === 0) return { kind: 'minutes', minutes: totalMinutes };
    return { kind: 'minutesSeconds', minutes: totalMinutes, seconds: remSeconds };
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return { kind: 'hoursMinutes', hours, minutes: remMinutes };
}

/** Formats a percentage (0..100) with one decimal place or returns the localized dash when null. */
export function formatTelemetryPct(
  pct: number | null,
  dash: string,
  formatDecimal: (value: string, digits: number) => string,
): string {
  if (pct === null) return dash;
  return `${formatDecimal(pct.toFixed(1), 1)}%`;
}

function coworkerDisplayName(key: CoworkerTelemetryKey, names: CoworkerNames): string {
  if (key === 'sales') return names.sales;
  if (key === 'marketing') return names.marketing;
  return names.finance;
}

export function CoworkerTelemetrySection({
  initialWindow = '30d',
}: {
  initialWindow?: CoworkerTelemetryWindow;
} = {}) {
  const t = useTranslations('reports.sales.coworkerTelemetry');
  const f = useFormat();
  const names = useCoworkerNames();
  const [windowKey, setWindowKey] = useState<CoworkerTelemetryWindow>(initialWindow);

  const query = useQuery(orpc.crm.coworkerTelemetry.summary.queryOptions({ input: { window: windowKey } }));
  const data = query.data;

  const pct = (value: number | null): string => formatTelemetryPct(value, t('dash'), f.decimal);

  const duration = (seconds: number | null): string => {
    if (seconds === null) return t('dash');
    const parts = splitTelemetrySeconds(seconds);
    if (parts.kind === 'seconds') return t('duration.seconds', { seconds: f.number(parts.seconds) });
    if (parts.kind === 'minutes') return t('duration.minutes', { minutes: f.number(parts.minutes) });
    if (parts.kind === 'minutesSeconds') {
      return t('duration.minutesSeconds', { minutes: f.number(parts.minutes), seconds: f.number(parts.seconds) });
    }
    return t('duration.hoursMinutes', { hours: f.number(parts.hours), minutes: f.number(parts.minutes) });
  };

  return (
    <section aria-label={t('title')} data-testid="coworker-telemetry-section">
      <Card className="block space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
              <InfoPopover label={t('title')} title={t('title')} side="bottom" align="start">
                {t('infoPopover')}
              </InfoPopover>
            </div>
            <p className="text-xs text-subtle-foreground">{t('hint')}</p>
          </div>
          <SegmentedControl
            size="sm"
            value={windowKey}
            onValueChange={setWindowKey}
            aria-label={t('windowLabel')}
            data-testid="coworker-telemetry-window"
          >
            {COWORKER_TELEMETRY_WINDOWS.map((w) => (
              <SegmentedControlItem key={w} value={w} data-testid={`coworker-telemetry-window-${w}`}>
                {t(`windows.${w}`)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>

        {query.error ? (
          <ErrorText>{errorMessage(query.error)}</ErrorText>
        ) : !data ? (
          <CardSkeleton />
        ) : data.overall.decidedCount === 0 ? (
          <div data-testid="coworker-telemetry-empty">
            <Empty
              title={t('empty')}
              hint={
                data.overall.pendingCount > 0
                  ? t('emptyPendingHint', { count: data.overall.pendingCount })
                  : t('emptyHint')
              }
            />
          </div>
        ) : (
          <div className="space-y-4">
            <StatStrip columns={4} className="grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard
                density="compact"
                data-testid="coworker-telemetry-accept-as-is"
                label={t('acceptAsIsLabel')}
                value={pct(data.overall.acceptAsIsPct)}
                hint={t('ratioOfDecided', {
                  part: f.number(data.overall.acceptedAsIsCount),
                  total: f.number(data.overall.decidedCount),
                })}
              />
              <StatCard
                density="compact"
                data-testid="coworker-telemetry-accept-with-edit"
                label={t('acceptWithEditLabel')}
                value={pct(data.overall.acceptWithEditPct)}
                hint={t('ratioOfDecided', {
                  part: f.number(data.overall.acceptedWithEditCount),
                  total: f.number(data.overall.decidedCount),
                })}
              />
              <StatCard
                density="compact"
                data-testid="coworker-telemetry-dismiss"
                label={t('dismissLabel')}
                value={pct(data.overall.dismissPct)}
                hint={t('dismissBreakdown', {
                  dismissed: f.number(data.overall.dismissedCount),
                  expired: f.number(data.overall.expiredCount),
                })}
              />
              <StatCard
                density="compact"
                data-testid="coworker-telemetry-median-time"
                label={t('medianTimeLabel')}
                value={duration(data.overall.medianTimeToActionSeconds)}
                hint={t('actionsSavedHint', { count: f.number(data.overall.manualActionsSaved) })}
              />
            </StatStrip>

            <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums" data-testid="coworker-telemetry-meta">
              <Badge variant="outline">
                {t('preparedBadge', { count: f.number(data.overall.preparedCount) })}
              </Badge>
              {data.overall.pendingCount > 0 && (
                <Badge variant="outline">
                  {t('pendingBadge', { count: f.number(data.overall.pendingCount) })}
                </Badge>
              )}
              <Badge variant="secondary" data-testid="coworker-telemetry-actions-saved">
                {t('actionsSavedBadge', { count: f.number(data.overall.manualActionsSaved) })}
              </Badge>
              <span className="text-subtle-foreground" data-testid="coworker-telemetry-scope">
                {t(data.scope === 'org' ? 'scopeOrg' : 'scopeEngage')}
              </span>
            </div>

            {data.coworkers.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-subtle-foreground">{t('byCoworkerHeading')}</h4>
                <DataTable
                  head={[
                    t('colCoworker'),
                    t('colPrepared'),
                    t('colAcceptAsIs'),
                    t('colAcceptWithEdit'),
                    t('colDismiss'),
                    t('colMedianTime'),
                    t('colActionsSaved'),
                  ]}
                  numeric={[1, 2, 3, 4, 5, 6]}
                >
                  {data.coworkers.map((row) => (
                    <TableRow key={row.coworker} data-testid={`coworker-telemetry-row-${row.coworker}`}>
                      <TableCell className="text-sm">
                        <span className="font-medium text-foreground">{coworkerDisplayName(row.coworker, names)}</span>
                        <span className="ml-1.5 text-xs text-subtle-foreground">{t(`coworkers.${row.coworker}`)}</span>
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.number(row.preparedCount)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{pct(row.acceptAsIsPct)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{pct(row.acceptWithEditPct)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{pct(row.dismissPct)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">
                        {duration(row.medianTimeToActionSeconds)}
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">
                        {f.number(row.manualActionsSaved)}
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              </div>
            )}
          </div>
        )}
      </Card>
    </section>
  );
}
