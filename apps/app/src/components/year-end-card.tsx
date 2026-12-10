// SPDX-License-Identifier: AGPL-3.0-only
// The year-end checklist card on the Kế toán screen (#5283): for the chosen legal entity and a year (the current one from October, else the one before), what is still open before the year can be
// closed and its returns filed. Every state comes from the books (finance.year_end) and has fixed text and a link to the screen where a person does it; every due date comes from the tax calendar and is
// shown here by code, never by the model. The card shows all the items and does nothing itself. The finance coworker's short note, and the order it puts the items to do now in, are read from the same
// items by the model and hidden when there is no model, the AI budget is spent or its answer was refused, so the checklist never waits for it and looks the same with AI off, only in the fixed order
// and without the note.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import type { YearEndItem, YearEndKey } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { CardSkeleton, ErrorText, LoadError } from './ui.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { effectiveFiscalYearEndMonth } from '../lib/legal-entity-choice.ts';
import { COUNTED_ITEMS, closeYears, defaultCloseYear, isReady, orderYearEndItems } from '../lib/year-end.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

// 44 px high on every screen: a link of the checklist is a target a thumb has to hit.
const LINK_CLASS = 'inline-flex min-h-11 items-center text-sm text-link hover:underline';

// The screen where a person does the item: the Overview marks a return as filed from its list of what is due.
function ItemLink({ item, slug, year, children }: { item: YearEndItem; slug: string; year: number; children: ReactNode }) {
  const params = { slug };
  switch (item.key) {
    case 'closing_entry':
      // A stale closing (#6761) is reversed and made again, both on the Journal screen; otherwise the Ledger is where the closing is looked at.
      return item.stale ? <Link to="/o/$slug/journal" params={params} className={LINK_CLASS}>{children}</Link> : <Link to="/o/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'balances':
      // Partyless 131/331 balances (#6883) appear on the "Chưa gắn đối tượng" row of the party ledger tab for that year.
      return item.partyless ? (
        <Link to="/o/$slug/ledger" params={params} search={{ report: 'parties' as const, period: String(year) }} className={LINK_CLASS}>
          {children}
        </Link>
      ) : (
        <Link to="/o/$slug/ledger" params={params} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'result_carried':
    case 'months_locked':
      return <Link to="/o/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'depreciation':
      return <Link to="/o/$slug/fixed-assets" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'stock_count':
      return <Link to="/o/$slug/stock" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'statements':
    case 'cit':
    case 'pit':
      return <Link to="/o/$slug/overview" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'household_return':
      return <Link to="/o/$slug/household" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'einvoice_series':
      return <Link to="/o/$slug/settings/connections" params={params} className={LINK_CLASS}>{children}</Link>;
  }
}

// The items that have a legal due date, and so a line naming its legal basis.
const DUE_BASIS = ['statements', 'cit', 'pit', 'household_return'] as const;
type BasisKey = (typeof DUE_BASIS)[number];
const basisOf = (key: YearEndKey): BasisKey | null => (DUE_BASIS as readonly string[]).includes(key) ? (key as BasisKey) : null;

function Row({ item, slug, year }: { item: YearEndItem; slug: string; year: number }) {
  const t = useTranslations('financeOverview.yearEnd');
  const f = useFormat();
  const ready = isReady(item);
  const counted = COUNTED_ITEMS.includes(item.key);
  const status = item.state === 'done' ? 'done' : item.state === 'na' ? 'na' : item.waiting ? 'waiting' : 'open';
  // An open item that waits for the year to end has its own wording.
  // Partyless 131/331 balances (#6883) are included in the balances count and link straight to the party ledger's "Chưa gắn đối tượng" row.
  const partyless = item.key === 'balances' && item.state === 'open' && item.partyless ? item.partyless : 0;
  // Depreciation also says how many purchase lines on an asset account the register does not know (#6641), then the months not posted when there are some.
  const unregistered = item.key === 'depreciation' && item.state === 'open' && item.unregistered ? t('items.depreciation.unregistered', { count: item.unregistered }) : null;
  // A closing that is in force but out of date (#6761): the coworker says so in one sentence and names the two steps; the item is open, so the status badge and the link are the open ones.
  const stale = item.key === 'closing_entry' && item.state === 'open' && item.stale === true;
  const text =
    stale
      ? t('items.closing_entry.stale')
      : partyless > 0
        ? item.count > partyless
          ? `${t('items.balances.open', { count: item.count })}. ${t('items.balances.partylessIncluded', { count: partyless })}`
          : t('items.balances.partyless', { count: partyless })
        : unregistered !== null
          ? item.count > 0
            ? `${unregistered}. ${t('items.depreciation.open', { count: item.count })}`
            : unregistered
          : item.state === 'done'
            ? t(`items.${item.key}.done`)
            : item.state === 'na'
              ? t(`items.${item.key}.na`)
              : item.waiting
                ? t(`items.${item.key}.waiting`)
                : t(`items.${item.key}.open`, { count: item.count });
  const basis = item.due !== null && item.state === 'open' ? basisOf(item.key) : null;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-1 first:border-t-0" data-testid={`year-end-item-${item.key}`} data-state={status}>
      <span
        className={cn(
          'inline-flex min-h-11 min-w-20 items-center justify-center rounded-md px-2 text-center text-xs font-medium',
          status === 'open' ? 'bg-warning/15 text-warning' : status === 'done' ? 'bg-success/15 text-success' : 'bg-muted text-muted-foreground',
        )}
      >
        {counted && ready && item.count > 0 ? <span className="font-mono text-sm tabular-nums" data-testid={`year-end-count-${item.key}`}>{item.count}</span> : t(`status.${status}`)}
      </span>
      <span className="min-w-0 flex-1 text-sm text-foreground">
        {text}
        {basis && item.due && (
          <span className="mt-0.5 block text-xs text-subtle-foreground" data-testid={`year-end-due-${item.key}`}>
            <span className="font-medium tabular-nums text-foreground">{t('due.label', { date: f.date(item.due) })}</span> {t(`basis.${basis}`)}
          </span>
        )}
      </span>
      {item.state === 'open' && (
        <ItemLink item={item} slug={slug} year={year}>
          {stale ? t('items.closing_entry.staleLink') : partyless > 0 ? t('items.balances.partylessLink') : t(`items.${item.key}.link`)}
        </ItemLink>
      )}
    </li>
  );
}

// The coworker's note and order: nothing at all unless it came back used, so with AI off the card has no gap and no notice. `open` names the items to do now on screen: the note is asked again whenever
// that set changes, so it never sits beside items it was not written from (the server keeps a note by those items, so asking again costs no model call either).
function useNote(input: { year: number; legalEntityId?: string }, ready: boolean, open: string) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeYearEnd.explain.queryOptions({ input: { ...input, lang } });
  const note = useQuery({ ...base, queryKey: [...base.queryKey, open], enabled: ready, staleTime: Infinity, retry: false });
  return note.data?.ai === 'used' && note.data.text ? { text: note.data.text, order: note.data.order as YearEndKey[] } : null;
}

// Ly's proposal prompt for carrying last year's 4212 balance to 4211 (#6765): shown once the prior year is closed and the new year has begun. The server builds the voucher from the books (no amount sent) and a person approves it in the Inbox.
function CarryResultProposePanel({ slug, year, legalEntityId }: { slug: string; year: number; legalEntityId?: string | undefined }) {
  const t = useTranslations('financeOverview.yearEnd.carryResult');
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  if (request.data) {
    return (
      <Alert className="mt-3" data-testid="year-end-carry-created">
        <AlertDescription>
          {t('created', { year: String(year) })}{' '}
          <Link to="/o/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="text-link underline">
            {t('view')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <form
      className="mt-3 space-y-2 rounded-md border border-border bg-muted/30 p-3"
      aria-label={t('title', { year: String(year) })}
      data-testid="year-end-carry-propose"
      onSubmit={(event) => {
        event.preventDefault();
        request.mutate({
          command: 'finance.journal_voucher.record',
          idempotencyKey,
          input: { carryResult: { year, ...(legalEntityId ? { legalEntityId } : {}) } },
        });
      }}
    >
      <div className="flex items-center gap-1.5">
        <p className="text-xs font-medium text-foreground">{t('title', { year: String(year) })}</p>
        <InfoPopover label={t('title', { year: String(year) })} side="top" align="start">
          {t('introInfo', { year: String(year) })}
        </InfoPopover>
      </div>
      <p className="text-xs text-subtle-foreground">{t('intro', { year: String(year) })}</p>
      {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
      <Button loading={request.isPending} type="submit" disabled={request.isPending} className="min-h-11">
        {t('submit')}
      </Button>
    </form>
  );
}

export function YearEndCard({ slug, today = new Date() }: { slug: string; today?: Date }) {
  const t = useTranslations('financeOverview.yearEnd');
  const entity = useChosenEntity();
  const taxProfile = useQuery(orpc.org.taxProfile.queryOptions());
  const fyEndMonth = effectiveFiscalYearEndMonth(entity.entities, entity.legalEntityId, taxProfile.data?.fiscalYearEndMonth);
  const [pickedYear, setPickedYear] = useState<number | null>(null);
  const years = closeYears(today, fyEndMonth);
  const year = pickedYear !== null && years.includes(pickedYear) ? pickedYear : defaultCloseYear(today, fyEndMonth);
  const input = { year, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) };
  const live = useStreamLive();
  const checklist = useQuery({ ...orpc.financeYearEnd.get.queryOptions({ input }), enabled: entity.ready, refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS) });
  const data = checklist.data;
  // The note is written from which items can be done now, so it is asked again only when that set changes: a poll that finds the same items keeps it, and the order does not jump.
  const note = useNote(input, entity.ready && data !== undefined, data ? data.items.filter(isReady).map((item) => item.key).join(',') : '');
  const items = data ? orderYearEndItems(data.items, note?.order ?? []) : [];
  const applicable = items.filter((item) => item.state !== 'na');
  const openCount = applicable.filter((item) => item.state === 'open').length;
  const carryReady = items.some((item) => item.key === 'result_carried' && isReady(item));
  return (
    <section className="mt-6" aria-labelledby="year-end-title" data-testid="year-end">
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 id="year-end-title" className="text-sm font-semibold text-foreground">{t('title')}</h2>
              <InfoPopover label={t('title')} side="bottom" align="start">
                {t('subtitleInfo')}
              </InfoPopover>
            </div>
            <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
          </div>
          <label className="flex items-center gap-2 text-xs text-subtle-foreground">
            <span className="whitespace-nowrap">{t('year.label')}</span>
            <NativeSelect className="w-40 [&_select]:min-h-11" value={String(year)} onChange={(e) => setPickedYear(Number(e.target.value))} data-testid="year-end-year">
              {years.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {t('year.option', { year: String(y) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        </div>
        {checklist.isError && <LoadError error={checklist.error} refetch={checklist.refetch} isFetching={checklist.isFetching} />}
        {!data && !checklist.isError && (
          <div aria-busy="true" className="mt-3">
            <CardSkeleton />
          </div>
        )}
        {data && note && (
          <div className="mt-3 rounded-md bg-muted/50 p-3" data-testid="year-end-note">
            <p className="text-xs font-medium text-muted-foreground">{t('note.title')}</p>
            <p className="mt-1 text-sm text-foreground">{note.text}</p>
            <p className="mt-2 text-xs text-subtle-foreground">{t('note.hint')}</p>
          </div>
        )}
        {/* Mounted before the answer comes, so a screen reader announces the summary when it fills in. */}
        <p className="mt-3 text-xs text-subtle-foreground" role="status">
          {data ? (openCount === 0 ? t('allDone') : t('summary', { open: String(openCount), total: String(applicable.length) })) : ''}
        </p>
        {data && !data.over && <p className="text-xs text-subtle-foreground" data-testid="year-end-waiting-note">{t('waitingNote')}</p>}
        {data && (
          <ul className="mt-1">
            {items.map((item) => (
              <Row key={item.key} item={item} slug={slug} year={year} />
            ))}
          </ul>
        )}
        {data && carryReady && (
          <CarryResultProposePanel key={`${year}:${entity.legalEntityId ?? ''}`} slug={slug} year={year} legalEntityId={entity.legalEntityId ?? undefined} />
        )}
        {data && items.some((item) => item.due !== null && item.state === 'open') && <p className="mt-2 text-xs text-subtle-foreground" data-testid="year-end-due-hint">{t('due.hint')}</p>}
      </Card>
    </section>
  );
}
