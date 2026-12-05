// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate worksheet, on the Kế toán Tổng quan (#6710, slice 1): for one quarter of the chosen company, the profit before tax of the year to date, the rate used and why, the corporate income tax
// that gives, the part this quarter adds, and what the books already hold on 3334. Every figure and the rate come from the books (finance.cit.estimate) and the card says "ước tính" and what the estimate does not
// count; Ludy files nothing. The finance coworker's two sentences are read from the same figures and shown only when they came back, so with AI off the card is the same without them, with no gap and no notice.
// A person decides: nothing here writes. A household pays no CIT, so the screen does not mount this card for one.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { vietnamToday, type FinanceCitEstimate } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { citQuarterParts, citQuarters } from '../lib/cit-estimate.ts';
import { ErrorText } from '../components/ui.tsx';

function Figure({ label, value, hint }: { label: string; value: string; hint?: string | undefined }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b py-2.5">
      <dt className="text-sm font-medium text-foreground">
        {label}
        {hint && <span className="block text-xs font-normal text-subtle-foreground">{hint}</span>}
      </dt>
      <dd className="font-mono text-sm tabular-nums">{value}</dd>
    </div>
  );
}

// The worksheet of a read, with the coworker's text when it came back (none with AI off).
export function CitEstimateTable({ data, note }: { data: FinanceCitEstimate; note: string | null }) {
  const t = useTranslations('financeOverview.cit');
  const f = useFormat();
  const rate = data.rate;
  return (
    <>
      <p className="mb-2 flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
        <span className="rounded border px-1.5 py-0.5 font-semibold text-foreground" data-testid="cit-badge">
          {t('badge')}
        </span>
        <span>{t('period', { from: f.date(data.from), to: f.date(data.to) })}</span>
      </p>
      {!data.quarterEnded && (
        <p className="mb-2 text-xs text-warning" data-testid="cit-running">
          {t('running', { to: f.date(data.to) })}
        </p>
      )}
      {note !== null && (
        <div className="mb-4 rounded-md border bg-muted/40 p-3" data-testid="cit-note">
          <p className="text-xs font-medium text-muted-foreground">{t('note.by')}</p>
          <p className="mt-1 text-sm">{note}</p>
          <p className="mt-2 text-xs text-subtle-foreground">{t('note.caution')}</p>
        </div>
      )}
      {data.empty ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <dl data-testid="cit-figures">
          <Figure label={t('rows.profitYtd')} value={f.money(data.profitYtd)} />
          <Figure label={t('rows.profitQuarter')} value={f.money(data.profitQuarter)} />
          <Figure label={t('rows.rate')} value={`${f.decimal(rate.percent, 0)}%`} hint={t(`basis.${rate.basis}`, { revenue: rate.priorYearRevenue === null ? '' : f.money(rate.priorYearRevenue) })} />
          <Figure label={t('rows.estimateYtd')} value={f.money(data.estimateYtd)} hint={t('rows.estimateYtdHint')} />
          <Figure label={t('rows.estimateQuarter')} value={f.money(data.estimateQuarter)} hint={t('rows.estimateQuarterHint')} />
          <Figure label={t('rows.booked')} value={f.money(data.booked.balance)} hint={t('rows.bookedHint', { debit: f.money(data.booked.debit), credit: f.money(data.booked.credit) })} />
        </dl>
      )}
      <p className="mt-3 text-xs text-subtle-foreground" data-testid="cit-source">
        {t('source', { source: rate.source })}
      </p>
      <div className="mt-3" data-testid="cit-not-counted">
        <p className="text-xs font-medium text-muted-foreground">{t('notCounted.title')}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-subtle-foreground">
          {data.notCounted.map((key) => (
            <li key={key}>{t(`notCounted.${key}`)}</li>
          ))}
        </ul>
      </div>
      <p className="mt-3 text-xs text-subtle-foreground">{t('caution')}</p>
    </>
  );
}

// The coworker's text: none at all unless it came back used, so with AI off the card has no gap and no notice. `version` is when the figures on screen were read: the text is asked again whenever they are, so it never sits
// beside figures it was not written from (the server keeps it by its facts, so asking again over the same figures costs no model call).
function useNote(input: { quarter: string; legalEntityId?: string }, enabled: boolean, version: number): string | null {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeCitEstimate.explain.queryOptions({ input: { ...input, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled, staleTime: Infinity, retry: false });
  return explain.data?.ai === 'used' ? explain.data.text : null;
}

export function CitEstimateCard({ legalEntityId, ready }: { legalEntityId?: string | undefined; ready: boolean }) {
  const t = useTranslations('financeOverview.cit');
  const today = vietnamToday();
  const quarters = citQuarters(today);
  const [quarter, setQuarter] = useState(() => quarters[0] ?? '');
  const input = { quarter, ...(legalEntityId ? { legalEntityId } : {}) };
  // Before the rate table's first year there is nothing to estimate, so no read is made.
  const read = useQuery({ ...orpc.financeCitEstimate.get.queryOptions({ input }), enabled: ready && quarter !== '' });
  const data = read.data;
  const note = useNote(input, ready && data !== undefined && !data.empty, read.dataUpdatedAt);
  if (quarters.length === 0) return null;
  return (
    <section aria-labelledby="overview-cit" className="mt-8" data-testid="cit-estimate">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="overview-cit" className="text-sm font-semibold">
            {t('title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <label className="flex items-center gap-2 text-xs text-subtle-foreground">
          <span className="whitespace-nowrap">{t('quarter.label')}</span>
          <NativeSelect className="min-h-11 w-44 md:min-h-8" value={quarter} onChange={(e) => setQuarter(e.target.value)}>
            {quarters.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {t('quarterName', citQuarterParts(value))}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      </div>
      <Card className="mt-3 p-4">
        {read.isError ? (
          <ErrorText>
            {errorMessage(read.error)}{' '}
            <button type="button" className="min-h-11 underline md:min-h-8" onClick={() => void read.refetch()}>
              {t('retry')}
            </button>
          </ErrorText>
        ) : !data ? (
          <p className="text-sm text-muted-foreground" aria-busy="true">
            {t('loading')}
          </p>
        ) : (
          <CitEstimateTable data={data} note={note} />
        )}
      </Card>
    </section>
  );
}
