// SPDX-License-Identifier: AGPL-3.0-only
// The 30/60/90-day cash forecast of the Kế toán app (#4391), a card on the Tổng quan: the booked cash of the chosen legal entity, the lowest balance the next 90 days are expected to reach and its day, the balance
// after 30, 60 and 90 days with what comes in and goes out, what the figures leave out (less of it once the owner has entered an item, #5326), and the dates they are estimated from. Every figure comes from the books (finance.cash_forecast, decided by code); the coworker's
// note on the low point is read from the same figures by the model and hidden when there is no model, the AI budget is spent or its text was refused, so the figures, and the lowest balance among them, never wait for it.
// Nothing here is a promise or an advice: the card says it is a forecast. The daily balance is drawn as a line under the low point (cash-forecast-line.tsx, #6194).
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import { TAX_OBLIGATIONS, type CashForecast, type TaxObligation } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { CashForecastItems } from './cash-forecast-items.tsx';
import { CashForecastLine } from './cash-forecast-line.tsx';
import { LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

const isNegative = (amount: string): boolean => amount.startsWith('-') && !/^-0(\.0+)?$/.test(amount);
const isObligation = (value: string): value is TaxObligation => (TAX_OBLIGATIONS as readonly string[]).includes(value);
const isZero = (amount: string): boolean => /^-?0(\.0+)?$/.test(amount);

// The coworker's note: nothing at all unless it came back used. `version` is when the figures on screen were read: the note is asked again whenever they are, so it never sits beside figures it was not written from
// (the server keeps a note by its facts, so asking again over unchanged figures costs no model call).
function Explanation({ legalEntityId, version, includeTaxEstimates }: { legalEntityId: string; version: number; includeTaxEstimates: boolean }) {
  const t = useTranslations('financeCashForecast');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeCashForecast.explain.queryOptions({ input: { legalEntityId, lang, includeTaxEstimates } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], staleTime: Infinity, retry: false });
  if (explain.data?.ai !== 'used' || !explain.data.text) return null;
  return (
    <div className="mt-4 rounded-md bg-muted p-3" data-testid="cash-forecast-explanation">
      <p className="text-xs font-medium text-muted-foreground">{t('explain.title')}</p>
      <p className="mt-1 text-sm text-foreground">{explain.data.text}</p>
      <p className="mt-2 text-xs text-subtle-foreground">{t('explain.note')}</p>
    </div>
  );
}

export function CashForecastView({
  data,
  version,
  includeTaxEstimates = data.includeTaxEstimates,
  onToggleTaxEstimates,
}: {
  data: CashForecast;
  version: number;
  includeTaxEstimates?: boolean;
  onToggleTaxEstimates?: () => void;
}) {
  const t = useTranslations('financeCashForecast');
  const obligations = useTranslations('taxCalendar.obligations');
  const f = useFormat();
  const negative = isNegative(data.low.balance);
  const left = data.notIncluded.map((key) => t(`notIncluded.${key}`)).join(', ');
  const showTaxSection = data.taxEstimates.length > 0 || !includeTaxEstimates;
  return (
    <section aria-labelledby="cash-forecast-title" className="mt-8" data-testid="cash-forecast">
      <div className="flex items-center gap-1.5">
        <h2 id="cash-forecast-title" className="text-sm font-semibold">
          {t('title')}
        </h2>
        <InfoPopover label={t('title')} side="bottom" align="start">
          {t('subtitleInfo')}
        </InfoPopover>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
      <Card className="mt-3 p-4">
        <p className="text-sm text-muted-foreground">{t('opening', { date: f.date(data.asOf), amount: f.money(data.openingCash) })}</p>
        <p className={negative ? 'mt-1 text-base font-semibold text-destructive' : 'mt-1 text-base font-semibold text-foreground'} data-testid="cash-forecast-low">
          {t('low', { date: f.date(data.low.date), amount: f.money(data.low.balance) })}
        </p>
        {negative && (
          <p className="mt-1 text-xs text-destructive" role="status">
            {t('lowNegative')}
          </p>
        )}
        <CashForecastLine data={data} />
        <div className="mt-4">
          <Table>
            <caption className="sr-only">{t('table.caption')}</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('table.after')}</TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.balance')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.in')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.out')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.checkpoints.map((c) => (
                <TableRow key={c.days}>
                  <TableHead scope="row" className="font-normal">
                    {t('table.days', { days: c.days })}
                    <span className="block text-xs text-subtle-foreground">{f.date(c.date)}</span>
                  </TableHead>
                  <TableCell className={isNegative(c.balance) ? 'text-right font-medium tabular-nums text-destructive' : 'text-right font-medium tabular-nums'}>{f.money(c.balance)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.money(c.receipts)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.money(c.payments)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <Explanation legalEntityId={data.legalEntityId} version={version} includeTaxEstimates={includeTaxEstimates} />
        {showTaxSection && (
          <div className="mt-4 rounded-md border p-3" data-testid="cash-forecast-tax-estimates">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">{t('taxEstimates.title')}</p>
              <button
                type="button"
                aria-pressed={includeTaxEstimates}
                title={t('taxEstimates.toggleHint')}
                onClick={onToggleTaxEstimates}
                className="inline-flex min-h-11 items-center rounded-md border px-3 py-2 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="cash-forecast-tax-toggle"
              >
                {includeTaxEstimates ? t('taxEstimates.toggleOn') : t('taxEstimates.toggleOff')}
              </button>
            </div>
            {data.taxEstimates.length > 0 ? (
              <>
                <ul className="mt-2 divide-y text-sm">
                  {data.taxEstimates.map((est) => (
                    <li key={`${est.kind}:${est.period}:${est.dueDate}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">
                            {est.kind === 'vat_payable'
                              ? t('taxEstimates.vatPayable', { period: est.period })
                              : est.kind === 'fct_payable'
                                ? t('taxEstimates.fctPayable', { period: est.period })
                                : t('taxEstimates.citProvisional', { period: est.period })}
                          </span>
                          <span
                            className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
                            data-testid="cash-forecast-tax-estimate-badge"
                          >
                            {t('taxEstimates.badge')}
                          </span>
                        </div>
                        <p className="text-xs text-subtle-foreground">{t('taxEstimates.dueDate', { date: f.date(est.dueDate) })}</p>
                      </div>
                      <span className="font-medium tabular-nums text-foreground">{f.money(est.amount)}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground" data-testid="cash-forecast-tax-note">
                  {t('taxEstimates.lyNote')}
                </p>
              </>
            ) : (
              <p className="mt-2 text-xs text-subtle-foreground" data-testid="cash-forecast-tax-hidden">
                {t('taxEstimates.hiddenNote')}
              </p>
            )}
          </div>
        )}
        <ul className="mt-4 space-y-1 text-xs text-subtle-foreground">
          <li>{data.estimatedPayables === false ? t('termsConcrete') : t('estimates', { days: String(data.payableTermsDays) })}</li>
          {!isZero(data.overdueReceiptsNotCounted) && <li>{t('overdue', { amount: f.money(data.overdueReceiptsNotCounted) })}</li>}
          {!isZero(data.unlinkedReceivablesNotCounted) && <li>{t('unlinked', { amount: f.money(data.unlinkedReceivablesNotCounted) })}</li>}
          {data.notIncluded.length > 0 && <li>{t('notIncluded.line', { items: left })}</li>}
          {data.taxMarkers.length > 0 && (
            <li>
              {t('taxMarkers')}{' '}
              {data.taxMarkers.map((m) => `${f.date(m.dueDate)} ${isObligation(m.obligation) ? obligations(m.obligation) : m.obligation}`).join('; ')}
            </li>
          )}
          {data.truncated && (
            <li className="text-warning" role="status">
              {t('truncated')}
            </li>
          )}
        </ul>
        <CashForecastItems legalEntityId={data.legalEntityId} />
      </Card>
    </section>
  );
}

// The card of the Tổng quan: the forecast of the chosen legal entity, read again with the screen.
export function CashForecastCard({ legalEntityId, ready }: { legalEntityId: string | undefined; ready: boolean }) {
  const live = useStreamLive();
  const [includeTaxEstimates, setIncludeTaxEstimates] = useState(true);
  const input = legalEntityId ? { legalEntityId, includeTaxEstimates } : { includeTaxEstimates };
  const query = useQuery({ ...orpc.financeCashForecast.get.queryOptions({ input }), enabled: ready, refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS) });
  if (query.isError) {
    return (
      <section className="mt-8">
        <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
      </section>
    );
  }
  if (!query.data || query.data.empty) return null;
  return (
    <CashForecastView
      data={query.data}
      version={query.dataUpdatedAt}
      includeTaxEstimates={includeTaxEstimates}
      onToggleTaxEstimates={() => setIncludeTaxEstimates((on) => !on)}
    />
  );
}
