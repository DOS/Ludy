// SPDX-License-Identifier: AGPL-3.0-only
// Monthly Retainer Rollover Card (Wave 17B Slice 3, Refs #8348, Refs #8338).
// Displays monthly carry-in, monthly quota, billable used, carry-out, and overage badges in tabular-nums.
import { useQuery } from '@tanstack/react-query';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT,
  type ProjectRetainerRolloverPeriod,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { formatDecimalHours, formatDecimalMoney } from '../../lib/projects-time.ts';

const ZERO = new Decimal(0);

function formatSignedDecimalHours(raw: string | null, locale: 'vi' | 'en'): string {
  if (raw === null) return '-';
  const dec = money(raw);
  const absFormatted = formatDecimalHours(dec.abs().toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2), locale);
  if (dec.isNegative()) return `-${absFormatted} h`;
  if (dec.greaterThan(ZERO)) return `+${absFormatted} h`;
  return `${absFormatted} h`;
}

function formatSignedDecimalAmount(raw: string | null, locale: 'vi' | 'en'): string {
  if (raw === null) return '-';
  const dec = money(raw);
  const absFormatted = formatDecimalMoney(dec.abs().toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2), locale);
  if (dec.isNegative()) return `-${absFormatted}`;
  if (dec.greaterThan(ZERO)) return `+${absFormatted}`;
  return absFormatted;
}

function periodStatus(period: ProjectRetainerRolloverPeriod): 'overage' | 'surplus' | 'balanced' {
  if (period.overage) return 'overage';
  if (period.carryOutHours !== null && money(period.carryOutHours).greaterThan(ZERO)) return 'surplus';
  if (period.carryOutAmount !== null && money(period.carryOutAmount).greaterThan(ZERO)) return 'surplus';
  return 'balanced';
}

export interface ProjectRetainerRolloverCardProps {
  projectId: string;
  months?: number | undefined;
  timeZone?: string | undefined;
}

export function ProjectRetainerRolloverCard({
  projectId,
  months = PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT,
  timeZone = DEFAULT_TIME_ZONE,
}: ProjectRetainerRolloverCardProps) {
  const t = useTranslations('projects.budget');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const rolloverQuery = useQuery(
    orpc.projects.retainerRollover.queryOptions({
      input: { projectId, months, timeZone },
    }),
  );

  const data = rolloverQuery.data;

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-retainer-rollover-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">{t('retainerTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('retainerDesc')}</p>
        </div>

        {data && (
          <div className="flex flex-wrap items-center gap-2">
            {data.currentRolloverHours !== null && (
              <Badge
                variant={data.overageWarning ? 'destructive' : 'outline'}
                className="text-xs tabular-nums"
                data-testid="retainer-current-rollover-badge"
              >
                {t('retainerCurrentRollover', {
                  hours: formatSignedDecimalHours(data.currentRolloverHours, locale).replace(/ h$/, ''),
                })}
              </Badge>
            )}
            {data.currentRolloverHours === null && data.currentRolloverAmount !== null && (
              <Badge
                variant={data.overageWarning ? 'destructive' : 'outline'}
                className="text-xs tabular-nums"
                data-testid="retainer-current-rollover-badge"
              >
                {t('retainerCurrentRolloverAmount', {
                  amount: formatSignedDecimalAmount(data.currentRolloverAmount, locale),
                  currency: data.currency,
                })}
              </Badge>
            )}
          </div>
        )}
      </div>

      {rolloverQuery.isPending && !data ? (
        <RowsSkeleton rows={3} />
      ) : rolloverQuery.error ? (
        <ErrorText>
          {t('retainerLoadError')} {errorMessage(rolloverQuery.error)}
        </ErrorText>
      ) : !data || data.periods.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('retainerEmpty')}</p>
      ) : (
        <>
          {data.overageWarning && (
            <Alert className="border-destructive/40 bg-destructive/10" data-testid="retainer-overage-warning">
              <AlertDescription className="text-xs text-destructive">{t('retainerOverageWarning')}</AlertDescription>
            </Alert>
          )}

          <ul className="space-y-2 sm:hidden" data-testid="retainer-periods-mobile-list">
            {data.periods.map((period) => {
              const status = periodStatus(period);
              const carryOutIsNeg =
                (period.carryOutHours !== null && money(period.carryOutHours).isNegative()) ||
                (period.carryOutHours === null &&
                  period.carryOutAmount !== null &&
                  money(period.carryOutAmount).isNegative());
              const carryInText =
                period.carryInHours !== null
                  ? formatSignedDecimalHours(period.carryInHours, locale)
                  : period.carryInAmount !== null
                    ? `${formatSignedDecimalAmount(period.carryInAmount, locale)} ${data.currency}`
                    : t('retainerQuotaUnset');
              const quotaText =
                period.allocatedHours !== null
                  ? `${formatDecimalHours(period.allocatedHours, locale)} h`
                  : period.allocatedAmount !== null
                    ? `${formatDecimalMoney(period.allocatedAmount, locale)} ${data.currency}`
                    : t('retainerQuotaUnset');
              const usedText =
                period.allocatedHours === null && period.allocatedAmount !== null
                  ? `${formatDecimalMoney(period.usedAmount, locale)} ${data.currency}`
                  : `${formatDecimalHours(period.usedBillableHours, locale)} h`;
              const carryOutText =
                period.carryOutHours !== null
                  ? formatSignedDecimalHours(period.carryOutHours, locale)
                  : period.carryOutAmount !== null
                    ? `${formatSignedDecimalAmount(period.carryOutAmount, locale)} ${data.currency}`
                    : '-';

              return (
                <li
                  key={period.month}
                  className="space-y-1.5 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs"
                  data-testid={`retainer-period-card-${period.month}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground tabular-nums">{period.month}</span>
                    <Badge
                      variant={status === 'overage' ? 'destructive' : status === 'surplus' ? 'success' : 'outline'}
                      className="text-xs"
                    >
                      {status === 'overage'
                        ? t('retainerOverageBadge')
                        : status === 'surplus'
                          ? t('retainerSurplusBadge')
                          : t('retainerBalancedBadge')}
                    </Badge>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
                    <div>
                      <dt className="text-muted-foreground">{t('retainerColCarryIn')}</dt>
                      <dd className="text-foreground tabular-nums">{carryInText}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('retainerColQuota')}</dt>
                      <dd className="text-foreground tabular-nums">{quotaText}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('retainerColUsed')}</dt>
                      <dd className="text-foreground tabular-nums">{usedText}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('retainerColCarryOut')}</dt>
                      <dd className={cn('font-medium tabular-nums', carryOutIsNeg ? 'text-destructive' : 'text-foreground')}>
                        {carryOutText}
                      </dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>

          <div className="hidden rounded-lg border border-border/60 sm:block">
            <Table container={{ tabIndex: 0 }} className="min-w-[34rem] text-xs">
              <TableHeader className="bg-muted/40 text-muted-foreground">
                <TableRow>
                  <TableHead scope="col">{t('retainerColMonth')}</TableHead>
                  <TableHead scope="col" className="text-right">
                    {t('retainerColCarryIn')}
                  </TableHead>
                  <TableHead scope="col" className="text-right">
                    {t('retainerColQuota')}
                  </TableHead>
                  <TableHead scope="col" className="text-right">
                    {t('retainerColUsed')}
                  </TableHead>
                  <TableHead scope="col" className="text-right">
                    {t('retainerColCarryOut')}
                  </TableHead>
                  <TableHead scope="col" className="text-right">
                    {t('retainerColStatus')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.periods.map((period) => {
                  const status = periodStatus(period);
                  const carryOutIsNeg =
                    (period.carryOutHours !== null && money(period.carryOutHours).isNegative()) ||
                    (period.carryOutHours === null &&
                      period.carryOutAmount !== null &&
                      money(period.carryOutAmount).isNegative());
                  return (
                    <TableRow key={period.month} data-testid={`retainer-period-row-${period.month}`}>
                      <TableCell className="text-xs font-medium text-foreground tabular-nums">{period.month}</TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground tabular-nums">
                        {period.carryInHours !== null
                          ? formatSignedDecimalHours(period.carryInHours, locale)
                          : period.carryInAmount !== null
                            ? `${formatSignedDecimalAmount(period.carryInAmount, locale)} ${data.currency}`
                            : t('retainerQuotaUnset')}
                      </TableCell>
                      <TableCell className="text-right text-xs text-foreground tabular-nums">
                        {period.allocatedHours !== null
                          ? `${formatDecimalHours(period.allocatedHours, locale)} h`
                          : period.allocatedAmount !== null
                            ? `${formatDecimalMoney(period.allocatedAmount, locale)} ${data.currency}`
                            : t('retainerQuotaUnset')}
                      </TableCell>
                      <TableCell className="text-right text-xs text-foreground tabular-nums">
                        {period.allocatedHours === null && period.allocatedAmount !== null
                          ? `${formatDecimalMoney(period.usedAmount, locale)} ${data.currency}`
                          : `${formatDecimalHours(period.usedBillableHours, locale)} h`}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right text-xs font-medium tabular-nums',
                          carryOutIsNeg ? 'text-destructive' : 'text-foreground',
                        )}
                      >
                        {period.carryOutHours !== null
                          ? formatSignedDecimalHours(period.carryOutHours, locale)
                          : period.carryOutAmount !== null
                            ? `${formatSignedDecimalAmount(period.carryOutAmount, locale)} ${data.currency}`
                            : '-'}
                      </TableCell>
                      <TableCell className="text-right">
                        <Badge
                          variant={
                            status === 'overage' ? 'destructive' : status === 'surplus' ? 'success' : 'outline'
                          }
                          className="text-xs"
                          data-testid={`retainer-period-status-${period.month}`}
                        >
                          {status === 'overage'
                            ? t('retainerOverageBadge')
                            : status === 'surplus'
                              ? t('retainerSurplusBadge')
                              : t('retainerBalancedBadge')}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </Card>
  );
}
