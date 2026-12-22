// SPDX-License-Identifier: AGPL-3.0-only
// Circular 78/2014 & Circular 96/2015 Form 01/TNDN (purchases without invoice) schedule page
// (/$slug/accounting/form-01-tndn, Wave 70d, Refs #8128). Deterministic, works 100% with AI off.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import {
  DataTable,
  Empty,
  LoadError,
  MoneyText,
  PageCanvas,
  PageHeader,
  TableSkeleton,
} from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import {
  downloadForm01TndnCsv,
  monthDateRange,
  parseYearMonth,
  quarterDateRange,
  type Form01PeriodMode,
} from '../lib/form-01-tndn.ts';
import { usePrintInLight } from '../lib/print.ts';

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
const QUARTERS = [1, 2, 3, 4] as const;

export function Form01TndnPage() {
  usePrintInLight();
  const t = useTranslations('form01Tndn');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());

  const initial = useMemo(() => parseYearMonth(vietnamToday()), []);
  const [mode, setMode] = useState<Form01PeriodMode>('month');
  const [year, setYear] = useState<number>(initial.year);
  const [month, setMonth] = useState<number>(initial.month);
  const [quarter, setQuarter] = useState<1 | 2 | 3 | 4>(initial.quarter);
  const [customFrom, setCustomFrom] = useState<string>(() => monthDateRange(initial.year, initial.month).from);
  const [customTo, setCustomTo] = useState<string>(() => monthDateRange(initial.year, initial.month).to);

  const range = useMemo(() => {
    if (mode === 'month') return monthDateRange(year, month);
    if (mode === 'quarter') return quarterDateRange(year, quarter);
    return { from: customFrom, to: customTo };
  }, [mode, year, month, quarter, customFrom, customTo]);

  const invalidRange = range.from.length !== 10 || range.to.length !== 10 || range.from > range.to;

  const yearOptions = useMemo(() => {
    const out: number[] = [];
    for (let y = initial.year + 1; y >= initial.year - 4; y -= 1) out.push(y);
    return out;
  }, [initial.year]);

  const reportQuery = useQuery({
    ...orpc.financeTax.form01Tndn.queryOptions({
      input: {
        from: range.from,
        to: range.to,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && !invalidRange,
  });

  const data = reportQuery.data;

  const tableHead = useMemo(
    () => [
      t('table.index'),
      t('table.purchaseDate'),
      t('table.sellerName'),
      t('table.sellerAddressOrId'),
      t('table.description'),
      t('table.quantity'),
      t('table.unitPrice'),
      t('table.totalAmount'),
      t('table.status'),
    ],
    [t],
  );

  return (
    <PageCanvas>
      <div className="print:hidden">
        <PageHeader
          title={t('title')}
          subtitle={t('subtitle')}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/$slug/accounting/reports"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11')}
                data-testid="form-01-tndn-back-reports"
              >
                {t('backToReports')}
              </Link>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={invalidRange || reportQuery.isError || !data}
                onClick={() => window.print()}
                data-testid="form-01-tndn-print"
              >
                {t('printAction')}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                className="min-h-11"
                disabled={invalidRange || reportQuery.isError || !data}
                onClick={() => {
                  if (data) downloadForm01TndnCsv(data);
                }}
                data-testid="form-01-tndn-export-csv"
              >
                {t('exportCsvAction')}
              </Button>
            </div>
          }
        />
      </div>

      {/* Print-only formal Circular 78/2014 & Circular 96/2015 header */}
      <div className="hidden print:mb-4 print:block">
        <div className="flex items-start justify-between text-xs">
          <div>
            <p className="font-semibold">{org.data?.name ?? ''}</p>
            <p>{t('printCircularNote')}</p>
          </div>
          <div className="text-right">
            <p className="font-semibold">{t('printFormCode')}</p>
            <p>{t('printIssuedBy')}</p>
          </div>
        </div>
        <div className="mt-4 text-center">
          <h1 className="text-base font-bold">{t('printHeading')}</h1>
          <p className="text-xs">
            {t('printPeriod', {
              from: range.from.length === 10 ? f.date(range.from) : range.from,
              to: range.to.length === 10 ? f.date(range.to) : range.to,
            })}
          </p>
        </div>
      </div>

      {/* Period Picker */}
      <Card className="mb-6 p-4 print:hidden" data-testid="form-01-tndn-filters">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="form-01-mode" className="text-xs font-medium text-muted-foreground">
              {t('period.modeLabel')}
            </label>
            <NativeSelect
              id="form-01-mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as Form01PeriodMode)}
              className="min-h-11"
              data-testid="form-01-tndn-mode"
            >
              <NativeSelectOption value="month">{t('period.month')}</NativeSelectOption>
              <NativeSelectOption value="quarter">{t('period.quarter')}</NativeSelectOption>
              <NativeSelectOption value="custom">{t('period.custom')}</NativeSelectOption>
            </NativeSelect>
          </div>

          {mode !== 'custom' && (
            <div className="flex flex-col gap-1">
              <label htmlFor="form-01-year" className="text-xs font-medium text-muted-foreground">
                {t('period.yearLabel')}
              </label>
              <NativeSelect
                id="form-01-year"
                value={String(year)}
                onChange={(e) => setYear(Number(e.target.value))}
                className="min-h-11"
                data-testid="form-01-tndn-year"
              >
                {yearOptions.map((y) => (
                  <NativeSelectOption key={y} value={String(y)}>
                    {String(y)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {mode === 'month' && (
            <div className="flex flex-col gap-1">
              <label htmlFor="form-01-month" className="text-xs font-medium text-muted-foreground">
                {t('period.monthLabel')}
              </label>
              <NativeSelect
                id="form-01-month"
                value={String(month)}
                onChange={(e) => setMonth(Number(e.target.value))}
                className="min-h-11"
                data-testid="form-01-tndn-month"
              >
                {MONTHS.map((m) => (
                  <NativeSelectOption key={m} value={String(m)}>
                    {t('period.monthOption', { month: String(m) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {mode === 'quarter' && (
            <div className="flex flex-col gap-1">
              <label htmlFor="form-01-quarter" className="text-xs font-medium text-muted-foreground">
                {t('period.quarterLabel')}
              </label>
              <NativeSelect
                id="form-01-quarter"
                value={String(quarter)}
                onChange={(e) => setQuarter(Number(e.target.value) as 1 | 2 | 3 | 4)}
                className="min-h-11"
                data-testid="form-01-tndn-quarter"
              >
                {QUARTERS.map((q) => (
                  <NativeSelectOption key={q} value={String(q)}>
                    {t('period.quarterOption', { quarter: String(q) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {mode === 'custom' && (
            <>
              <div className="flex flex-col gap-1">
                <label htmlFor="form-01-from" className="text-xs font-medium text-muted-foreground">
                  {t('period.fromLabel')}
                </label>
                <DateInput
                  id="form-01-from"
                  value={customFrom}
                  onChange={setCustomFrom}
                  className="w-44"
                  inputClassName="min-h-11"
                  data-testid="form-01-tndn-from"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="form-01-to" className="text-xs font-medium text-muted-foreground">
                  {t('period.toLabel')}
                </label>
                <DateInput
                  id="form-01-to"
                  value={customTo}
                  onChange={setCustomTo}
                  className="w-44"
                  inputClassName="min-h-11"
                  data-testid="form-01-tndn-to"
                />
              </div>
            </>
          )}

          <div className="ml-auto text-xs text-muted-foreground">
            {t('period.rangeSummary', {
              from: range.from.length === 10 ? f.date(range.from) : range.from,
              to: range.to.length === 10 ? f.date(range.to) : range.to,
            })}
          </div>
        </div>
        {invalidRange && (
          <p className="mt-2 text-xs text-destructive" role="alert">
            {t('period.invalidRange')}
          </p>
        )}
      </Card>

      {/* Error / invalid range / loading states */}
      {invalidRange ? (
        <Empty
          title={t('period.invalidRange')}
          hint={t('emptyHint')}
        />
      ) : reportQuery.isError ? (
        <LoadError
          error={reportQuery.error}
          refetch={() => void reportQuery.refetch()}
          isFetching={reportQuery.isFetching}
        />
      ) : reportQuery.isPending || !data ? (
        <TableSkeleton rows={6} columns={9} />
      ) : (
        <>
          <StatStrip columns={3} className="mb-6 print:grid-cols-3" data-testid="form-01-tndn-kpis">
            <StatCard
              label={t('kpi.rowCount')}
              value={String(data.rowCount)}
              hint={data.truncated ? t('kpi.truncatedHint') : t('kpi.periodHint', { from: f.date(data.from), to: f.date(data.to) })}
              data-testid="form-01-tndn-kpi-rows"
            />
            <StatCard
              label={t('kpi.totalAmount')}
              value={<MoneyText>{f.money(data.totalAmount, 'VND')}</MoneyText>}
              hint={t('kpi.totalAmountHint')}
              data-testid="form-01-tndn-kpi-total"
            />
            <StatCard
              label={t('kpi.missingSellerInfo')}
              value={String(data.missingSellerInfoCount)}
              hint={
                data.missingSellerInfoCount > 0
                  ? t('kpi.missingSellerInfoWarn')
                  : t('kpi.missingSellerInfoOk')
              }
              deltaTone={data.missingSellerInfoCount > 0 ? 'negative' : 'positive'}
              data-testid="form-01-tndn-kpi-missing"
            />
          </StatStrip>

          {data.rows.length === 0 ? (
            <Empty
              title={t('emptyTitle')}
              hint={t('emptyHint')}
            />
          ) : (
            <DataTable head={tableHead} numeric={[5, 6, 7]}>
              {data.rows.map((row) => (
                <TableRow
                  key={`${row.documentId}-${row.index}`}
                  data-testid={`form-01-tndn-row-${row.index}`}
                >
                  <TableCell className="font-mono text-xs">{String(row.index)}</TableCell>
                  <TableCell className="whitespace-nowrap tabular-nums">{f.date(row.purchaseDate)}</TableCell>
                  <TableCell className="font-medium">
                    {row.sellerName.length > 0 ? row.sellerName : t('missingValue')}
                  </TableCell>
                  <TableCell>
                    {row.sellerAddressOrId.length > 0 ? row.sellerAddressOrId : t('missingValue')}
                  </TableCell>
                  <TableCell>
                    {row.description.length > 0 ? row.description : t('defaultDescription')}
                  </TableCell>
                  <TableCell className="text-right font-mono">{row.quantity}</TableCell>
                  <TableCell className="text-right">
                    <MoneyText>{f.money(row.unitPrice, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell className="text-right font-medium">
                    <MoneyText>{f.money(row.totalAmount, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell>
                    {row.missingSellerInfo ? (
                      <Badge variant="warning">{t('statusMissingSeller')}</Badge>
                    ) : (
                      <Badge variant="secondary">{t('statusReady')}</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}

          {/* Print-only signature block */}
          <div className="mt-8 hidden grid-cols-2 gap-8 text-center text-xs print:grid">
            <div>
              <p className="font-semibold">{t('printPreparer')}</p>
              <p className="text-muted-foreground">{t('printSignHint')}</p>
            </div>
            <div>
              <p className="font-semibold">{t('printLegalRep')}</p>
              <p className="text-muted-foreground">{t('printSignStampHint')}</p>
            </div>
          </div>
        </>
      )}
    </PageCanvas>
  );
}
