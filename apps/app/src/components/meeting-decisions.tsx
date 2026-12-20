// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (Meetings #6257, slice 1): a tab of the Meetings screen that lists the decisions of the published minutes the member can read, newest meeting first. Each is a card
// with the decision, its meeting and day, the series when there is one, and a link to the meeting. The filters are the series, the linked deal, the linked project, the days between which the meeting was
// held, and words of the decision (typed with or without Vietnamese marks). Everything is read at the time of the question, under the member's own row security: nothing is copied, an attendees-only
// meeting the member does not read is not there, and an erased or deleted meeting is gone with no code of its own. No AI takes part, so it works with AI off.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DECISIONS_WORDS_MAX, type DecisionRegisterRow } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Empty, ErrorText, ListSkeleton, LoadError } from './ui.tsx';
import { MeetingDecisionsAsk } from './meeting-decisions-ask.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import {
  NO_FILTERS,
  activeDecisionDatePreset,
  copyDecisionsText,
  decisionDatePresetRange,
  decisionInput,
  formatDecisionListPlainText,
  type DecisionDatePreset,
  type Filters,
} from '../lib/decision-filters.ts';
import { markMatches } from '../lib/search-fold.ts';

const WORD_NORMALIZE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\s]+/gu;

function countDistinctWords(raw: string): number {
  const normalized = raw.replace(WORD_NORMALIZE_RE, ' ').trim();
  if (normalized === '') return 0;
  return new Set(normalized.split(' ')).size;
}

function queryKeyOrgSlug(queryKey: readonly unknown[] | undefined): string | undefined {
  if (!queryKey || queryKey.length === 0) return undefined;
  const last = queryKey[queryKey.length - 1];
  if (typeof last === 'object' && last !== null && 'orgSlug' in last) {
    const value = (last as { orgSlug?: unknown }).orgSlug;
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

interface ActiveFilterLabel {
  id: string;
  label: string;
}

interface ActiveFilterLabels {
  series: ActiveFilterLabel | null;
  deal: ActiveFilterLabel | null;
  project: ActiveFilterLabel | null;
}

const EMPTY_ACTIVE_LABELS: ActiveFilterLabels = {
  series: null,
  deal: null,
  project: null,
};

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
          to="/$slug/meetings/$id"
          params={{ slug, id: row.meetingId }}
          className="inline-flex min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline md:min-h-0"
          data-testid="decision-meeting-link"
        >
          {t('openMinutes', { title: row.meetingTitle })}
        </Link>
        {seriesTitle !== null && (
          // A series is named by its newest meeting's title, up to 200 characters: the badge wraps inside the card instead of widening it (#7573).
          <Badge variant="outline" className="h-auto max-w-full whitespace-normal break-words py-0.5" data-testid="decision-series-badge">
            {t('inSeries', { title: seriesTitle })}
          </Badge>
        )}
      </div>
    </li>
  );
}

export function MeetingDecisions({ slug }: { slug: string }) {
  const t = useTranslations('meetings.decisions');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const titleId = `${idPrefix}-meeting-decisions-title`;
  const searchId = `${idPrefix}-decisions-q`;
  const wordsMaxId = `${idPrefix}-decisions-words-max`;
  const seriesId = `${idPrefix}-decisions-series`;
  const dealId = `${idPrefix}-decisions-deal`;
  const projectId = `${idPrefix}-decisions-project`;
  const fromId = `${idPrefix}-decisions-from`;
  const toId = `${idPrefix}-decisions-to`;
  const dateOrderId = `${idPrefix}-decisions-date-order`;

  const [prevSlug, setPrevSlug] = useState(slug);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // The words typed, applied with Enter or the button; every other filter applies when it is chosen.
  const [typed, setTyped] = useState('');
  const [page, setPage] = useState(0);
  const [preferredPreset, setPreferredPreset] = useState<DecisionDatePreset | null>(null);
  const [activeLabels, setActiveLabels] = useState<ActiveFilterLabels>(EMPTY_ACTIVE_LABELS);
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);

  // Reset all org-scoped state synchronously on slug switch so Org A's filters, page, labels, or copy state never render under Org B.
  const slugChanged = slug !== prevSlug;
  if (slugChanged) {
    setPrevSlug(slug);
    setFilters(NO_FILTERS);
    setTyped('');
    setPage(0);
    setPreferredPreset(null);
    setActiveLabels(EMPTY_ACTIVE_LABELS);
    setCopied(false);
    setCopying(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }
  const activeFilters = slugChanged ? NO_FILTERS : filters;
  const activeTyped = slugChanged ? '' : typed;
  const activePage = slugChanged ? 0 : page;
  const activePreferredPreset = slugChanged ? null : preferredPreset;
  const activeFilterLabels = slugChanged ? EMPTY_ACTIVE_LABELS : activeLabels;

  const mountedRef = useRef(true);
  const copyingRef = useRef(false);
  const copyRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPageRef = useRef<number | null>(null);
  const lastSlugRef = useRef(slug);
  const listRef = useRef<HTMLDivElement>(null);

  const clearCopyFeedback = useCallback(() => {
    copyRequestSeqRef.current += 1;
    copyingRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopying(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }, []);

  useEffect(() => {
    if (lastSlugRef.current === slug) return;
    lastSlugRef.current = slug;
    pendingPageRef.current = null;
    clearCopyFeedback();
  }, [slug, clearCopyFeedback]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyRequestSeqRef.current += 1;
      copyingRef.current = false;
      pendingPageRef.current = null;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const dateOrder = activeFilters.from !== '' && activeFilters.to !== '' && activeFilters.from > activeFilters.to;
  const listOptions = orpc.meetings.decisions.list.queryOptions({ input: decisionInput(activeFilters, activePage) });
  const query = useQuery({
    ...listOptions,
    queryKey: [...listOptions.queryKey, { orgSlug: slug }],
    // Only carry placeholder rows across pages/filters within the same organization so Org A rows can never flash under Org B.
    placeholderData: (previousData, previousQuery) =>
      previousData !== undefined && queryKeyOrgSlug(previousQuery?.queryKey) === slug ? previousData : undefined,
    // Two days the wrong way round are the member's to fix, not a question for the server.
    enabled: !dateOrder && !slugChanged,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (dateOrder || query.error || (!query.isFetching && !query.isPlaceholderData)) {
      pendingPageRef.current = null;
    }
  }, [activePage, query.isFetching, query.isPlaceholderData, query.error, dateOrder]);

  const data = query.data;
  const listBusy = query.isPlaceholderData || query.isFetching;
  const visibleRows = !query.error && !dateOrder && !query.isPlaceholderData && data ? data.rows : [];
  // The series filter holds the newest few; the series of the rows on this page that it does not hold come named by `rowSeries`, so a card always shows its series (#7571).
  const seriesTitles = new Map([...(data?.series ?? []), ...(data?.rowSeries ?? [])].map((s) => [s.seriesId, s.title]));

  const baseSeries = data?.series ?? [];
  const seriesOptions =
    activeFilters.seriesId !== '' && !baseSeries.some((s) => s.seriesId === activeFilters.seriesId)
      ? [
          {
            seriesId: activeFilters.seriesId,
            title:
              seriesTitles.get(activeFilters.seriesId) ??
              (activeFilterLabels.series?.id === activeFilters.seriesId ? activeFilterLabels.series.label : activeFilters.seriesId),
          },
          ...baseSeries,
        ]
      : baseSeries;

  const baseDeals = data?.dealOptions ?? [];
  const dealOptions =
    activeFilters.dealId !== '' && !baseDeals.some((d) => d.id === activeFilters.dealId)
      ? [
          {
            id: activeFilters.dealId,
            name: activeFilterLabels.deal?.id === activeFilters.dealId ? activeFilterLabels.deal.label : activeFilters.dealId,
          },
          ...baseDeals,
        ]
      : baseDeals;
  const showDealSelect = dealOptions.length > 0 || activeFilters.dealId !== '';

  const baseProjects = data?.projectOptions ?? [];
  const projectOptions =
    activeFilters.projectId !== '' && !baseProjects.some((p) => p.id === activeFilters.projectId)
      ? [
          {
            id: activeFilters.projectId,
            name: activeFilterLabels.project?.id === activeFilters.projectId ? activeFilterLabels.project.label : activeFilters.projectId,
          },
          ...baseProjects,
        ]
      : baseProjects;
  const showProjectSelect = projectOptions.length > 0 || activeFilters.projectId !== '';

  const wordsTyped = countDistinctWords(activeTyped);
  const wordsOverMax = wordsTyped > DECISIONS_WORDS_MAX;
  const activePreset = activeDecisionDatePreset(activeFilters.from, activeFilters.to, undefined, activePreferredPreset);

  const change = (patch: Partial<Filters>, nextPreferredPreset?: DecisionDatePreset | null) => {
    pendingPageRef.current = null;
    clearCopyFeedback();
    if (nextPreferredPreset !== undefined) {
      setPreferredPreset(nextPreferredPreset);
    } else if (patch.from !== undefined || patch.to !== undefined) {
      setPreferredPreset(null);
    }
    setFilters((current) => ({ ...current, ...patch }));
    setPage(0);
  };
  const handleSeriesChange = (nextSeriesId: string) => {
    const label =
      nextSeriesId === ''
        ? null
        : (seriesOptions.find((s) => s.seriesId === nextSeriesId)?.title ?? seriesTitles.get(nextSeriesId) ?? nextSeriesId);
    setActiveLabels((current) => ({
      ...current,
      series: label === null ? null : { id: nextSeriesId, label },
    }));
    change({ seriesId: nextSeriesId });
  };
  const handleDealChange = (nextDealId: string) => {
    const label = nextDealId === '' ? null : (dealOptions.find((d) => d.id === nextDealId)?.name ?? nextDealId);
    setActiveLabels((current) => ({
      ...current,
      deal: label === null ? null : { id: nextDealId, label },
    }));
    change({ dealId: nextDealId });
  };
  const handleProjectChange = (nextProjectId: string) => {
    const label = nextProjectId === '' ? null : (projectOptions.find((p) => p.id === nextProjectId)?.name ?? nextProjectId);
    setActiveLabels((current) => ({
      ...current,
      project: label === null ? null : { id: nextProjectId, label },
    }));
    change({ projectId: nextProjectId });
  };
  const toggleDatePreset = (preset: DecisionDatePreset) => {
    if (activePreset === preset) {
      change({ from: '', to: '' }, null);
    } else {
      change(decisionDatePresetRange(preset), preset);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    change({ q: activeTyped });
  };
  const clear = () => {
    pendingPageRef.current = null;
    clearCopyFeedback();
    setPreferredPreset(null);
    setActiveLabels(EMPTY_ACTIVE_LABELS);
    setFilters(NO_FILTERS);
    setTyped('');
    setPage(0);
  };
  const filtered = Object.values(activeFilters).some((v) => v !== '');
  // A page changes under the member's focus: it moves to the list, so a keyboard or screen reader user starts at the top of the new page.
  const turn = (delta: -1 | 1) => {
    if (dateOrder || listBusy || query.error || !data || pendingPageRef.current !== null) return;
    if (delta < 0 && activePage <= 0) return;
    if (delta > 0 && !data.hasMore) return;
    const nextPage = Math.max(0, activePage + delta);
    if (nextPage === activePage) return;
    pendingPageRef.current = nextPage;
    clearCopyFeedback();
    setPage(nextPage);
    listRef.current?.focus();
  };
  const handleCopyDecisions = () => {
    if (copyingRef.current || listBusy || visibleRows.length === 0) return;
    const text = formatDecisionListPlainText(visibleRows, locale);
    if (text === '') return;
    copyingRef.current = true;
    setCopying(true);
    const seq = ++copyRequestSeqRef.current;
    const count = visibleRows.length;

    const settle = (ok: boolean) => {
      if (copyRequestSeqRef.current === seq) {
        copyingRef.current = false;
      }
      if (!mountedRef.current || copyRequestSeqRef.current !== seq) return;
      setCopying(false);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopied(true);
        setCopyFailed(false);
        setCopyStatus(t('copyListStatus', { count }));
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copyRequestSeqRef.current !== seq) return;
          setCopied(false);
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopyFailed(true);
        setCopyStatus(t('copyListFailed'));
      }
    };

    try {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      void copyDecisionsText(text, clipboard).then(settle, () => settle(false));
    } catch {
      settle(false);
    }
  };

  return (
    <section className="space-y-4" aria-labelledby={titleId} data-testid="meeting-decisions">
      <div className="space-y-1">
        <h2 id={titleId} className="text-base font-semibold">
          {t('title')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('hint')}</p>
      </div>

      <MeetingDecisionsAsk key={slug} slug={slug} filters={activeFilters} />

      <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={submit} role="search">
        <div className="space-y-1 sm:col-span-2 lg:col-span-3">
          <Label htmlFor={searchId}>{t('search.label')}</Label>
          <div className="flex gap-2">
            <Input
              id={searchId}
              type="search"
              maxLength={200}
              placeholder={t('search.placeholder')}
              value={activeTyped}
              onChange={(e) => setTyped(e.target.value)}
              aria-describedby={wordsOverMax ? wordsMaxId : undefined}
              className="max-md:min-h-11"
              data-testid="decisions-q"
            />
            <Button type="submit" variant="outline" className="max-md:min-h-11">
              {t('search.submit')}
            </Button>
          </div>
          {wordsOverMax && (
            <p id={wordsMaxId} className="text-xs text-muted-foreground" data-testid="decisions-words-max">
              {t('search.wordsMax', { count: String(DECISIONS_WORDS_MAX) })}
            </p>
          )}
        </div>
        <div className="space-y-1">
          <Label htmlFor={seriesId}>{t('series')}</Label>
          <NativeSelect
            id={seriesId}
            value={activeFilters.seriesId}
            onChange={(e) => handleSeriesChange(e.target.value)}
            className="w-full max-md:min-h-11"
            data-testid="decisions-series"
          >
            <option value="">{t('anySeries')}</option>
            {seriesOptions.map((s) => (
              <option key={s.seriesId} value={s.seriesId}>
                {s.title}
              </option>
            ))}
          </NativeSelect>
        </div>
        {showDealSelect && (
          <div className="space-y-1">
            <Label htmlFor={dealId}>{t('deal')}</Label>
            <NativeSelect
              id={dealId}
              value={activeFilters.dealId}
              onChange={(e) => handleDealChange(e.target.value)}
              className="w-full max-md:min-h-11"
              data-testid="decisions-deal"
            >
              <option value="">{t('anyDeal')}</option>
              {dealOptions.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
        {showProjectSelect && (
          <div className="space-y-1">
            <Label htmlFor={projectId}>{t('project')}</Label>
            <NativeSelect
              id={projectId}
              value={activeFilters.projectId}
              onChange={(e) => handleProjectChange(e.target.value)}
              className="w-full max-md:min-h-11"
              data-testid="decisions-project"
            >
              <option value="">{t('anyProject')}</option>
              {projectOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={fromId}>{t('from')}</Label>
          <Input
            id={fromId}
            type="date"
            value={activeFilters.from}
            onChange={(e) => change({ from: e.target.value })}
            aria-invalid={dateOrder}
            aria-describedby={dateOrder ? dateOrderId : undefined}
            className="max-md:min-h-11"
            data-testid="decisions-from"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={toId}>{t('to')}</Label>
          <Input
            id={toId}
            type="date"
            value={activeFilters.to}
            onChange={(e) => change({ to: e.target.value })}
            aria-invalid={dateOrder}
            aria-describedby={dateOrder ? dateOrderId : undefined}
            className="max-md:min-h-11"
            data-testid="decisions-to"
          />
        </div>
        <div
          className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-3"
          role="group"
          aria-label={t('datePresets.group')}
          data-testid="decisions-date-presets"
        >
          {(
            [
              ['7d', 'datePresets.last7d'],
              ['30d', 'datePresets.last30d'],
              ['this_quarter', 'datePresets.thisQuarter'],
            ] as const
          ).map(([preset, labelKey]) => {
            const active = activePreset === preset;
            return (
              <Button
                key={preset}
                type="button"
                size="sm"
                variant={active ? 'secondary' : 'outline'}
                aria-pressed={active}
                className="max-md:min-h-11"
                data-testid={`decisions-preset-${preset}`}
                onClick={() => toggleDatePreset(preset)}
              >
                {t(labelKey)}
              </Button>
            );
          })}
          {filtered && (
            <Button type="button" size="sm" variant="ghost" onClick={clear} className="max-md:min-h-11" data-testid="decisions-clear">
              {t('clear')}
            </Button>
          )}
          <div className="flex flex-wrap items-center gap-2 sm:ms-auto">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={visibleRows.length === 0 || listBusy || copying}
              onClick={handleCopyDecisions}
              className="max-md:min-h-11"
              data-testid="decisions-copy-list"
            >
              {copied ? t('copiedList') : t('copyList')}
            </Button>
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-testid="decisions-copy-status"
              className={copyFailed ? 'text-xs text-destructive' : copyStatus ? 'text-xs text-muted-foreground' : 'sr-only'}
            >
              {copyStatus ?? ''}
            </span>
          </div>
        </div>
      </form>
      {dateOrder && <ErrorText id={dateOrderId}>{t('dateOrder')}</ErrorText>}

      {/* One short line is announced when a page arrives; the cards themselves are not read out again. */}
      <p role="status" className="sr-only">
        {!dateOrder && !query.error && !query.isPlaceholderData && data ? t('status', { count: String(data.rows.length) }) : ''}
      </p>
      <div
        ref={listRef}
        tabIndex={-1}
        aria-busy={(!dateOrder && listBusy) || undefined}
        className="space-y-3 outline-none"
        data-testid="decision-region"
      >
        {dateOrder ? null : query.error ? (
          <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
        ) : !data ? (
          <ListSkeleton rows={3} />
        ) : data.rows.length === 0 ? (
          <Empty compact title={filtered ? t('noneFiltered') : t('none')} hint={filtered ? undefined : t('noneHint')} />
        ) : (
          <ul className="divide-y rounded-lg border border-border bg-card" data-testid="decision-list">
            {data.rows.map((row) => (
              <DecisionCard key={`${row.meetingId}:${row.position}`} slug={slug} row={row} typed={activeFilters.q} seriesTitle={row.seriesId === null ? null : (seriesTitles.get(row.seriesId) ?? null)} />
            ))}
          </ul>
        )}
        {!dateOrder && !query.error && !query.isPlaceholderData && data?.capped === true && (
          <p className="text-xs text-muted-foreground" role="status" data-testid="decisions-capped">
            {t('capped')}
          </p>
        )}
        {!dateOrder && !query.error && data && (activePage > 0 || data.hasMore) && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={listBusy || activePage === 0}
              onClick={() => turn(-1)}
              className="max-md:min-h-11"
              data-testid="decisions-prev"
            >
              {t('previous')}
            </Button>
            <span className="text-xs text-muted-foreground" data-testid="decisions-page">
              {t('page', { page: String(activePage + 1) })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={listBusy || !data.hasMore}
              onClick={() => turn(1)}
              className="max-md:min-h-11"
              data-testid="decisions-next"
            >
              {t('next')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
