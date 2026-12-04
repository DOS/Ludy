// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (Meetings #6257, slice 1): a tab of the Meetings screen that lists the decisions of the published minutes the member can read, newest meeting first. Each is a card
// with the decision, its meeting and day, the series when there is one, and a link to the meeting. The filters are the series, the linked deal, the linked project, the days between which the meeting was
// held, and words of the decision (typed with or without Vietnamese marks). Everything is read at the time of the question, under the member's own row security: nothing is copied, an attendees-only
// meeting the member does not read is not there, and an erased or deleted meeting is gone with no code of its own. No AI takes part, so it works with AI off.
import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { DecisionRegisterRow } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Empty, ErrorText, ListSkeleton, LoadError } from './ui.tsx';
import { MeetingDecisionsAsk } from './meeting-decisions-ask.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { NO_FILTERS, decisionInput, type Filters } from '../lib/decision-filters.ts';
import { installedModules } from '../lib/org-modules.ts';
import { markMatches } from '../lib/search-fold.ts';

const crmInstalled = (): boolean => installedModules().includes('crm');
const projectsInstalled = (): boolean => installedModules().includes('projects');

// The names of the linked deals and projects, asked of CRM and Projects one by one (a deployment without the module offers none, and one the member cannot open is left out of the list).
function useDealOptions(ids: readonly string[]): Array<{ id: string; name: string }> {
  const results = useQueries({ queries: ids.map((dealId) => ({ ...orpc.crm.deals.get.queryOptions({ input: { dealId } }), enabled: crmInstalled(), retry: false, staleTime: 300_000 })) });
  return ids.flatMap((id, i) => {
    const deal = results[i]?.data;
    return deal ? [{ id, name: `${deal.title} (${deal.partyName})` }] : [];
  });
}
function useProjectOptions(ids: readonly string[]): Array<{ id: string; name: string }> {
  const results = useQueries({ queries: ids.map((id) => ({ ...orpc.projects.get.queryOptions({ input: { id } }), enabled: projectsInstalled(), retry: false, staleTime: 300_000 })) });
  return ids.flatMap((id, i) => {
    const project = results[i]?.data;
    return project ? [{ id, name: project.name }] : [];
  });
}

function DecisionCard({ slug, row, typed, seriesTitle }: { slug: string; row: DecisionRegisterRow; typed: string; seriesTitle: string | null }) {
  const t = useTranslations('meetings.decisions');
  const f = useFormat();
  return (
    <li className="space-y-2 p-4" data-testid="decision-card">
      <p className="whitespace-pre-wrap break-words text-sm text-foreground">
        {markMatches(row.text, typed).map((part, i) => (part.mark ? <mark key={i} className="rounded bg-warning/25 px-0.5 text-foreground">{part.text}</mark> : <span key={i}>{part.text}</span>))}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <time dateTime={row.heldOn}>{f.date(row.heldAt)}</time>
        <Link
          to="/o/$slug/meetings/$id"
          params={{ slug, id: row.meetingId }}
          className="inline-flex min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline md:min-h-0"
          data-testid="decision-meeting-link"
        >
          {t('openMinutes', { title: row.meetingTitle })}
        </Link>
        {seriesTitle !== null && <Badge variant="outline">{t('inSeries', { title: seriesTitle })}</Badge>}
      </div>
    </li>
  );
}

export function MeetingDecisions({ slug }: { slug: string }) {
  const t = useTranslations('meetings.decisions');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // The words typed, applied with Enter or the button; every other filter applies when it is chosen.
  const [typed, setTyped] = useState('');
  const [page, setPage] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const query = useQuery({
    ...orpc.meetings.decisions.list.queryOptions({ input: decisionInput(filters, page) }),
    placeholderData: keepPreviousData,
    // Two days the wrong way round are the member's to fix, not a question for the server.
    enabled: !(filters.from !== '' && filters.to !== '' && filters.from > filters.to),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  const deals = useDealOptions(data?.deals ?? []);
  const projects = useProjectOptions(data?.projects ?? []);
  const seriesTitles = new Map((data?.series ?? []).map((s) => [s.seriesId, s.title]));

  const change = (patch: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(0);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    change({ q: typed });
  };
  const clear = () => {
    setFilters(NO_FILTERS);
    setTyped('');
    setPage(0);
  };
  const filtered = Object.values(filters).some((v) => v !== '');
  // A page changes under the member's focus: it moves to the list, so a keyboard or screen reader user starts at the top of the new page.
  const turn = (delta: -1 | 1) => {
    setPage((p) => Math.max(0, p + delta));
    listRef.current?.focus();
  };
  const dateOrder = filters.from !== '' && filters.to !== '' && filters.from > filters.to;

  return (
    <section className="space-y-4" aria-labelledby="meeting-decisions-title" data-testid="meeting-decisions">
      <div className="space-y-1">
        <h2 id="meeting-decisions-title" className="text-base font-semibold">
          {t('title')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('hint')}</p>
      </div>

      <MeetingDecisionsAsk slug={slug} filters={filters} />

      <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={submit} role="search">
        <div className="space-y-1 sm:col-span-2 lg:col-span-3">
          <Label htmlFor="decisions-q">{t('search.label')}</Label>
          <div className="flex gap-2">
            <Input id="decisions-q" type="search" maxLength={200} placeholder={t('search.placeholder')} value={typed} onChange={(e) => setTyped(e.target.value)} className="max-md:min-h-11" />
            <Button type="submit" className="max-md:min-h-11">
              {t('search.submit')}
            </Button>
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="decisions-series">{t('series')}</Label>
          <NativeSelect id="decisions-series" value={filters.seriesId} onChange={(e) => change({ seriesId: e.target.value })} className="w-full max-md:min-h-11">
            <option value="">{t('anySeries')}</option>
            {(data?.series ?? []).map((s) => (
              <option key={s.seriesId} value={s.seriesId}>
                {s.title}
              </option>
            ))}
          </NativeSelect>
        </div>
        {deals.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="decisions-deal">{t('deal')}</Label>
            <NativeSelect id="decisions-deal" value={filters.dealId} onChange={(e) => change({ dealId: e.target.value })} className="w-full max-md:min-h-11">
              <option value="">{t('anyDeal')}</option>
              {deals.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
        {projects.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="decisions-project">{t('project')}</Label>
            <NativeSelect id="decisions-project" value={filters.projectId} onChange={(e) => change({ projectId: e.target.value })} className="w-full max-md:min-h-11">
              <option value="">{t('anyProject')}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="decisions-from">{t('from')}</Label>
          <Input id="decisions-from" type="date" value={filters.from} onChange={(e) => change({ from: e.target.value })} className="max-md:min-h-11" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="decisions-to">{t('to')}</Label>
          <Input id="decisions-to" type="date" value={filters.to} onChange={(e) => change({ to: e.target.value })} aria-invalid={dateOrder} aria-describedby={dateOrder ? 'decisions-date-order' : undefined} className="max-md:min-h-11" />
        </div>
        {filtered && (
          <div className="flex items-end">
            <Button type="button" variant="ghost" onClick={clear} className="max-md:min-h-11">
              {t('clear')}
            </Button>
          </div>
        )}
      </form>
      {dateOrder && <ErrorText id="decisions-date-order">{t('dateOrder')}</ErrorText>}

      {/* One short line is announced when a page arrives; the cards themselves are not read out again. */}
      <p role="status" className="sr-only">
        {!query.error && data ? t('status', { count: String(data.rows.length) }) : ''}
      </p>
      <div ref={listRef} tabIndex={-1} className="space-y-3 outline-none" data-testid="decision-region">
        {query.error ? (
          <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
        ) : !data ? (
          <ListSkeleton rows={3} />
        ) : data.rows.length === 0 ? (
          <Empty compact title={filtered ? t('noneFiltered') : t('none')} hint={filtered ? undefined : t('noneHint')} />
        ) : (
          <ul className="divide-y rounded-lg border border-border bg-card" data-testid="decision-list">
            {data.rows.map((row) => (
              <DecisionCard key={`${row.meetingId}:${row.position}`} slug={slug} row={row} typed={filters.q} seriesTitle={row.seriesId === null ? null : (seriesTitles.get(row.seriesId) ?? null)} />
            ))}
          </ul>
        )}
        {!query.error && data && (page > 0 || data.hasMore) && (
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={page === 0} onClick={() => turn(-1)} className="max-md:min-h-11">
              {t('previous')}
            </Button>
            <span className="text-xs text-muted-foreground">{t('page', { page: String(page + 1) })}</span>
            <Button type="button" size="sm" variant="outline" disabled={!data.hasMore} onClick={() => turn(1)} className="max-md:min-h-11">
              {t('next')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
