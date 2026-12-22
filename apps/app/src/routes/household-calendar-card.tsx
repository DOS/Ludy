// SPDX-License-Identifier: AGPL-3.0-only
// The tax calendar of a household business on its screen (#6784 slice 1): the declarations the household owes for a year and the day each falls due, read from its profile and the year's revenue in the ledger
// (finance.household.tax_calendar). A calendar, never a filing: Ludy files nothing, and the rows say they wait for the accountant (#61). Every role reads.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type HouseholdTaxDue } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { CardSkeleton, DataTable, ErrorText } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

export function HouseholdCalendar({ entityId }: { entityId: string }) {
  const t = useTranslations('household');
  const f = useFormat();
  const thisYear = Number(vietnamToday().slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const years = [thisYear - 1, thisYear, thisYear + 1].filter((y) => y >= 2026);
  const calendar = useQuery({ ...orpc.household.taxCalendar.queryOptions({ input: { legalEntityId: entityId, year } }), retry: false });
  const data = calendar.data;
  // A date that has passed shows no wording: Ludy does not track which declarations were filed yet, so it never calls one overdue.
  const when = (due: HouseholdTaxDue) => (due.daysLeft < 0 ? null : due.daysLeft === 0 ? t('calendar.today') : t('calendar.inDays', { days: String(due.daysLeft) }));
  return (
    <Card className="mb-6 block p-4" data-testid="household-calendar">
      <h2 className="text-sm font-semibold text-foreground">{t('calendar.title')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t('calendar.hint')}</p>
      <div className="mb-3 space-y-1">
        <Label htmlFor="household-calendar-year">{t('calendar.year')}</Label>
        <NativeSelect id="household-calendar-year" className="w-40 max-w-full" value={String(year)} onChange={(e) => setYear(Number(e.target.value))}>
          {years.map((y) => (
            <NativeSelectOption key={y} value={String(y)}>
              {y}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {calendar.isLoading && <CardSkeleton />}
      {calendar.error && <ErrorText>{errorMessage(calendar.error)}</ErrorText>}
      {data && !data.hasProfile && <p className="text-sm text-muted-foreground">{t('calendar.noProfile')}</p>}
      {data && data.hasProfile && (
        <>
          <p className="mb-3 text-sm text-foreground" data-testid="household-calendar-mode">
            {t(`calendar.mode.${data.mode}`, { revenue: f.money(data.revenueToDate, 'VND') })}
            {data.thresholds.noTax !== null && ` ${t('calendar.threshold', { amount: f.money(data.thresholds.noTax, 'VND') })}`}
          </p>
          {data.alerts.length > 0 && (
            <div className="mb-3 space-y-2" data-testid="household-calendar-alerts">
              {data.alerts.map((a) => (
                <Alert key={a.kind} data-testid={`household-calendar-alert-${a.kind}`}>
                  <AlertDescription>
                    {t(`calendar.alert.${a.kind}`, { quarter: String(a.quarter ?? ''), until: a.until ? f.date(a.until) : '' })}
                    <span className="mt-1 block text-xs text-muted-foreground">{a.legalBasis}</span>
                  </AlertDescription>
                </Alert>
              ))}
            </div>
          )}
          {data.dues.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="household-calendar-empty">
              {t('calendar.empty')}
            </p>
          ) : (
            <DataTable head={[t('calendar.colForm'), t('calendar.colPeriod'), t('calendar.colDue'), t('calendar.colLaw')]} stacked>
              {data.dues.map((d) => (
                <TableRow key={`${d.kind}-${d.period}`} data-testid="household-calendar-row">
                  <TableCell data-label={t('calendar.colForm')}>
                    <span className="block font-medium">{d.form ?? t('calendar.formNone')}</span>
                    <span className="block text-xs text-muted-foreground">{t(`calendar.kind.${d.kind}`)}</span>
                  </TableCell>
                  <TableCell className="tabular-nums" data-label={t('calendar.colPeriod')}>
                    {d.period}
                  </TableCell>
                  <TableCell className="tabular-nums" data-label={t('calendar.colDue')}>
                    <span className="block">{f.date(d.dueDate)}</span>
                    {when(d) && <span className="block text-xs text-muted-foreground">{when(d)}</span>}
                    {d.note && (
                      <Badge variant="outline" className="mt-1 whitespace-normal">
                        {t(`calendar.note.${d.note}`)}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground" data-label={t('calendar.colLaw')}>
                    {d.legalBasis}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
          <Alert className="mt-3" data-testid="household-calendar-provisional">
            <AlertDescription>{t('calendar.provisional')}</AlertDescription>
          </Alert>
        </>
      )}
    </Card>
  );
}
