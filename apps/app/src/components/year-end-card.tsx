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
import { isGlobalPack, type YearEndItem, type YearEndKey } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { CardSkeleton, ErrorText, LoadError } from './ui.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildYearEndSignoffCsv,
  downloadCloseReadinessCsv,
  yearEndSignoffCsvFilename,
} from '../lib/close-readiness-csv.ts';
import { effectiveFiscalYearEndMonth } from '../lib/legal-entity-choice.ts';
import {
  COUNTED_ITEMS,
  closeYears,
  defaultCloseYear,
  filterYearEndItems,
  isReady,
  orderYearEndItems,
  yearEndBasisKey,
} from '../lib/year-end.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

// 44 px high on every screen: a link of the checklist is a target a thumb has to hit.
const LINK_CLASS = 'inline-flex min-h-11 items-center text-sm text-link hover:underline';

// The screen where a person does the item: the Overview marks a return as filed from its list of what is due (or Ledgers -> Statements on Global orgs).
function ItemLink({
  item,
  slug,
  year,
  isGlobal,
  children,
}: {
  item: YearEndItem;
  slug: string;
  year: number;
  isGlobal: boolean;
  children: ReactNode;
}) {
  const params = { slug };
  switch (item.key) {
    case 'closing_entry':
      // A stale closing (#6761) is reversed and made again, both on the Journal screen; otherwise the Ledger is where the closing is looked at.
      return item.stale ? <Link to="/$slug/journal" params={params} className={LINK_CLASS}>{children}</Link> : <Link to="/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'balances':
      // Partyless AR/AP balances (131/331 on VN, 1100/2000 on Global) appear on the "No party" row of the party ledger tab for that year.
      return item.partyless ? (
        <Link to="/$slug/ledger" params={params} search={{ report: 'parties' as const, period: String(year) }} className={LINK_CLASS}>
          {children}
        </Link>
      ) : (
        <Link to="/$slug/ledger" params={params} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'result_carried':
    case 'months_locked':
      return <Link to="/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'depreciation':
      return <Link to="/$slug/fixed-assets" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'stock_count':
      return <Link to="/$slug/stock" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'statements':
      return isGlobal ? (
        <Link to="/$slug/ledger" params={params} search={{ report: 'statements' as const, period: String(year) }} className={LINK_CLASS}>
          {children}
        </Link>
      ) : (
        <Link to="/$slug/overview" params={params} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'cit':
    case 'pit':
      return <Link to="/$slug/overview" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'household_return':
      return <Link to="/$slug/household" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'einvoice_series':
      return <Link to="/$slug/settings/connections" params={params} className={LINK_CLASS}>{children}</Link>;
  }
}

function yearEndItemText(
  item: YearEndItem,
  isGlobal: boolean,
  t: ReturnType<typeof useTranslations<'financeOverview.yearEnd'>>,
): string {
  // Partyless AR/AP balances (131/331 on VN, 1100/2000 on Global) link straight to the party ledger's "No party" row.
  const partyless = item.key === 'balances' && item.state === 'open' && item.partyless ? item.partyless : 0;
  // Depreciation also says how many purchase lines on an asset account the register does not know (#6641), then the months not posted when there are some.
  const unregistered =
    item.key === 'depreciation' && item.state === 'open' && item.unregistered
      ? isGlobal
        ? t('items.depreciation.unregisteredGlobal', { count: item.unregistered })
        : t('items.depreciation.unregistered', { count: item.unregistered })
      : null;
  // A closing that is in force but out of date (#6761): the coworker says so in one sentence and names the two steps; the item is open, so the status badge and the link are the open ones.
  const stale = item.key === 'closing_entry' && item.state === 'open' && item.stale === true;
  return stale
    ? isGlobal
      ? t('items.closing_entry.staleGlobal')
      : t('items.closing_entry.stale')
    : partyless > 0
      ? item.count > partyless
        ? isGlobal
          ? `${t('items.balances.openGlobal', { count: item.count })}. ${t('items.balances.partylessIncludedGlobal', { count: partyless })}`
          : `${t('items.balances.open', { count: item.count })}. ${t('items.balances.partylessIncluded', { count: partyless })}`
        : isGlobal
          ? t('items.balances.partylessGlobal', { count: partyless })
          : t('items.balances.partyless', { count: partyless })
      : unregistered !== null
        ? item.count > 0
          ? `${unregistered}. ${t('items.depreciation.open', { count: item.count })}`
          : unregistered
        : item.state === 'done'
          ? isGlobal && (item.key === 'closing_entry' || item.key === 'result_carried' || item.key === 'statements')
            ? t(`items.${item.key}.doneGlobal`)
            : t(`items.${item.key}.done`)
          : item.state === 'na'
            ? isGlobal && (item.key === 'result_carried' || item.key === 'statements')
              ? t(`items.${item.key}.naGlobal`)
              : t(`items.${item.key}.na`)
            : item.waiting
              ? isGlobal && (item.key === 'closing_entry' || item.key === 'result_carried' || item.key === 'statements')
                ? t(`items.${item.key}.waitingGlobal`)
                : t(`items.${item.key}.waiting`)
              : isGlobal && item.key === 'balances'
                ? t('items.balances.openGlobal', { count: item.count })
                : isGlobal && (item.key === 'closing_entry' || item.key === 'result_carried' || item.key === 'statements')
                  ? t(`items.${item.key}.openGlobal`)
                  : t(`items.${item.key}.open`, { count: item.count });
}

function Row({ item, slug, year, isGlobal }: { item: YearEndItem; slug: string; year: number; isGlobal: boolean }) {
  const t = useTranslations('financeOverview.yearEnd');
  const f = useFormat();
  const ready = isReady(item);
  const counted = COUNTED_ITEMS.includes(item.key);
  const status = item.state === 'done' ? 'done' : item.state === 'na' ? 'na' : item.waiting ? 'waiting' : 'open';
  const partyless = item.key === 'balances' && item.state === 'open' && item.partyless ? item.partyless : 0;
  const stale = item.key === 'closing_entry' && item.state === 'open' && item.stale === true;
  const text = yearEndItemText(item, isGlobal, t);
  const basis = item.due !== null && item.state === 'open' ? yearEndBasisKey(item.key, { isGlobal }) : null;
  const linkLabel = stale
    ? t('items.closing_entry.staleLink')
    : partyless > 0
      ? t('items.balances.partylessLink')
      : isGlobal && item.key === 'statements'
        ? t('items.statements.linkGlobal')
        : t(`items.${item.key}.link`);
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
        <ItemLink item={item} slug={slug} year={year} isGlobal={isGlobal}>
          {linkLabel}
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

// Ly's proposal prompt for carrying last year's earnings balance (4212 -> 4211 on VN, 3200 -> 3100 on Global): shown once the prior year is closed and the new year has begun. The server builds the voucher from the books (no amount sent) and a person approves it in the Inbox.
function CarryResultProposePanel({
  slug,
  year,
  legalEntityId,
  isGlobal,
}: {
  slug: string;
  year: number;
  legalEntityId?: string | undefined;
  isGlobal: boolean;
}) {
  const t = useTranslations('financeOverview.yearEnd.carryResult');
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  const titleText = isGlobal ? t('titleGlobal', { year: String(year) }) : t('title', { year: String(year) });
  if (request.data) {
    return (
      <Alert className="mt-3" data-testid="year-end-carry-created">
        <AlertDescription>
          {isGlobal ? t('createdGlobal', { year: String(year) }) : t('created', { year: String(year) })}{' '}
          <Link to="/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="text-link underline">
            {t('view')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <form
      className="mt-3 space-y-2 rounded-md border border-border bg-muted/30 p-3"
      aria-label={titleText}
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
        <p className="text-xs font-medium text-foreground">{titleText}</p>
        <InfoPopover label={titleText} side="top" align="start">
          {isGlobal ? t('introGlobalInfo', { year: String(year) }) : t('introInfo', { year: String(year) })}
        </InfoPopover>
      </div>
      <p className="text-xs text-subtle-foreground">
        {isGlobal ? t('introGlobal', { year: String(year) }) : t('intro', { year: String(year) })}
      </p>
      {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
      <Button loading={request.isPending} type="submit" disabled={request.isPending} className="min-h-11">
        {isGlobal ? t('submitGlobal') : t('submit')}
      </Button>
    </form>
  );
}

export function YearEndCard({ slug, today = new Date() }: { slug: string; today?: Date }) {
  const t = useTranslations('financeOverview.yearEnd');
  const entity = useChosenEntity();
  const [pickedYear, setPickedYear] = useState<number | null>(null);
  const [exportStatus, setExportStatus] = useState<{ ok: boolean; text: string } | null>(null);
  // Reset local picker and export announcement immediately when switching tenant or legal entity.
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId: entity.legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setPickedYear(null);
    setExportStatus(null);
  }
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never fire queries or leak a previous org's Global pack or year-end checklist while org is pending or mismatched.
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const taxProfile = useQuery({ ...orpc.org.taxProfile.queryOptions(), enabled: orgMatchesSlug });
  const fyEndMonth = effectiveFiscalYearEndMonth(
    entity.entities ?? [],
    entity.legalEntityId,
    orgMatchesSlug ? taxProfile.data?.fiscalYearEndMonth : undefined,
  );
  const years = closeYears(today, fyEndMonth);
  const year = pickedYear !== null && years.includes(pickedYear) ? pickedYear : defaultCloseYear(today, fyEndMonth);
  const input = { year, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) };
  const live = useStreamLive();
  const checklist = useQuery({
    ...orpc.financeYearEnd.get.queryOptions({ input }),
    enabled: entity.ready && orgMatchesSlug,
    refetchInterval: orgMatchesSlug ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });
  const data = orgMatchesSlug ? checklist.data : undefined;
  const visibleItems = data ? filterYearEndItems(data.items, { isGlobal: isGlobalOrg }) : [];
  // The note is written from which items can be done now on VN books (suppressed on Global orgs where VN statutory returns are filtered client-side so the model never references hidden CIT/PIT/e-invoice items).
  const note = useNote(
    input,
    entity.ready && orgMatchesSlug && !isGlobalOrg && data !== undefined,
    data ? visibleItems.filter(isReady).map((item) => item.key).join(',') : '',
  );
  const items = data ? orderYearEndItems(visibleItems, isGlobalOrg ? [] : (note?.order ?? [])) : [];
  const applicable = items.filter((item) => item.state !== 'na');
  const openCount = applicable.filter((item) => item.state === 'open').length;
  const carryReady = items.some((item) => item.key === 'result_carried' && isReady(item));
  const chosenEntity =
    entity.entities?.find((entry) => entry.id === entity.legalEntityId) ??
    entity.entities?.find((entry) => entry.isDefault) ??
    entity.entities?.[0];
  const isHouseholdEntity = chosenEntity?.kind === 'household';
  const fyEndMonthReady =
    isHouseholdEntity || (orgMatchesSlug && taxProfile.data !== undefined && !taxProfile.isError);
  const entityName = chosenEntity?.name ?? slug;
  const exportButtonLabel = t('signoffCsv.button');
  // WCAG 2.5.3: aria-label begins verbatim with the visible button label in both EN and VI.
  const exportButtonAriaLabel = `${exportButtonLabel} (${year})`;
  const canExportSignoff = orgMatchesSlug && fyEndMonthReady && Boolean(data) && items.length > 0;
  const handleExportSignoffCsv = () => {
    if (!orgMatchesSlug || !fyEndMonthReady || !data || items.length === 0) return;
    const csv = buildYearEndSignoffCsv({
      year,
      fiscalYearEndMonth: fyEndMonth,
      over: data.over,
      entityName,
      isGlobal: isGlobalOrg,
      items,
      labels: {
        headers: {
          fiscalYear: t('signoffCsv.headers.fiscalYear'),
          fiscalYearEndMonth: t('signoffCsv.headers.fiscalYearEndMonth'),
          pack: t('signoffCsv.headers.pack'),
          entity: t('signoffCsv.headers.entity'),
          yearStatus: t('signoffCsv.headers.yearStatus'),
          completionPct: t('signoffCsv.headers.completionPct'),
          openItemsTotal: t('signoffCsv.headers.openItemsTotal'),
          phase: t('signoffCsv.headers.phase'),
          itemKey: t('signoffCsv.headers.itemKey'),
          status: t('signoffCsv.headers.status'),
          openCount: t('signoffCsv.headers.openCount'),
          dueDate: t('signoffCsv.headers.dueDate'),
          details: t('signoffCsv.headers.details'),
        },
        packLabel: isGlobalOrg ? t('signoffCsv.packGlobal') : t('signoffCsv.packVn'),
        yearStatusLabel: data.over ? t('signoffCsv.yearEndedYes') : t('signoffCsv.yearEndedNo'),
        phaseLabel: (phase) =>
          phase === 'statementsFilings' && isGlobalOrg
            ? t('signoffCsv.phases.statementsGlobal')
            : t(`signoffCsv.phases.${phase}`),
        statusLabel: (status) => t(`status.${status}`),
        itemDetail: (item) => {
          const base = yearEndItemText(item, isGlobalOrg, t);
          const basis = item.due !== null && item.state === 'open' ? yearEndBasisKey(item.key, { isGlobal: isGlobalOrg }) : null;
          return basis ? `${base}. ${t(`basis.${basis}`)}` : base;
        },
      },
    });
    const filename = yearEndSignoffCsvFilename({
      orgSlug: slug,
      year,
      fiscalYearEndMonth: fyEndMonth,
      isGlobal: isGlobalOrg,
    });
    const downloaded = downloadCloseReadinessCsv(filename, csv);
    setExportStatus({
      ok: downloaded,
      text: downloaded ? t('signoffCsv.done', { filename }) : t('signoffCsv.failed'),
    });
  };
  return (
    <section className="mt-6" aria-labelledby="year-end-title" data-testid="year-end">
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 id="year-end-title" className="text-sm font-semibold text-foreground">{t('title')}</h2>
              <InfoPopover label={t('title')} side="bottom" align="start">
                {isGlobalOrg ? t('subtitleGlobalInfo') : t('subtitleInfo')}
              </InfoPopover>
            </div>
            <p className="mt-1 text-xs text-subtle-foreground">
              {isGlobalOrg ? t('subtitleGlobal') : t('subtitle')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canExportSignoff}
              aria-label={exportButtonAriaLabel}
              className="h-auto min-h-11 gap-1.5 whitespace-normal py-2"
              onClick={handleExportSignoffCsv}
              data-testid="year-end-signoff-csv-btn"
            >
              <ProjectIcon name="download" className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{exportButtonLabel}</span>
            </Button>
            <label className="flex items-center gap-2 text-xs text-subtle-foreground">
              <span className="whitespace-nowrap">{t('year.label')}</span>
              <NativeSelect
                className="w-40 [&_select]:min-h-11"
                value={String(year)}
                onChange={(e) => {
                  setPickedYear(Number(e.target.value));
                  setExportStatus(null);
                }}
                data-testid="year-end-year"
              >
                {years.map((y) => (
                  <NativeSelectOption key={y} value={String(y)}>
                    {t('year.option', { year: String(y) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          </div>
        </div>
        <p
          role="status"
          aria-live="polite"
          data-testid="year-end-signoff-csv-status"
          className={
            exportStatus
              ? exportStatus.ok
                ? 'mt-2 text-xs text-success'
                : 'mt-2 text-xs text-destructive'
              : 'sr-only'
          }
        >
          {exportStatus?.text ?? ''}
        </p>
        {orgMatchesSlug && !isHouseholdEntity && taxProfile.isError && (
          <LoadError error={taxProfile.error} refetch={taxProfile.refetch} isFetching={taxProfile.isFetching} />
        )}
        {orgMatchesSlug && checklist.isError && <LoadError error={checklist.error} refetch={checklist.refetch} isFetching={checklist.isFetching} />}
        {!data && (!orgMatchesSlug || !checklist.isError) && (
          <div aria-busy="true" className="mt-3">
            <CardSkeleton />
          </div>
        )}
        {data && !isGlobalOrg && note && (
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
              <Row key={item.key} item={item} slug={slug} year={year} isGlobal={isGlobalOrg} />
            ))}
          </ul>
        )}
        {data && carryReady && (
          <CarryResultProposePanel
            key={`${slug}:${year}:${entity.legalEntityId ?? ''}`}
            slug={slug}
            year={year}
            legalEntityId={entity.legalEntityId ?? undefined}
            isGlobal={isGlobalOrg}
          />
        )}
        {!isGlobalOrg && data && items.some((item) => item.due !== null && item.state === 'open') && (
          <p className="mt-2 text-xs text-subtle-foreground" data-testid="year-end-due-hint">{t('due.hint')}</p>
        )}
      </Card>
    </section>
  );
}
