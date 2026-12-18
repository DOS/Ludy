// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (Meetings #6257, slice 1): a tab of the Meetings screen that lists the decisions of the published minutes the member can read, newest meeting first. Each is a card
// with the decision, its meeting and day, the series when there is one, and a link to the meeting. The filters are the series, the linked deal, the linked project, the days between which the meeting was
// held, and words of the decision (typed with or without Vietnamese marks). Everything is read at the time of the question, under the member's own row security: nothing is copied, an attendees-only
// meeting the member does not read is not there, and an erased or deleted meeting is gone with no code of its own. No AI takes part, so it works with AI off.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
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
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // The words typed, applied with Enter or the button; every other filter applies when it is chosen.
  const [typed, setTyped] = useState('');
  const [page, setPage] = useState(0);
  const [preferredPreset, setPreferredPreset] = useState<DecisionDatePreset | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const clearCopyFeedback = () => {
    copyRequestSeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopyStatus(null);
    setCopyFailed(false);
  };
  useEffect(() => {
    clearCopyFeedback();
    setPreferredPreset(null);
  }, [slug]);
  useEffect(
    () => () => {
      copyRequestSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );
  const dateOrder = filters.from !== '' && filters.to !== '' && filters.from > filters.to;
  const query = useQuery({
    ...orpc.meetings.decisions.list.queryOptions({ input: decisionInput(filters, page) }),
    placeholderData: keepPreviousData,
    // Two days the wrong way round are the member's to fix, not a question for the server.
    enabled: !dateOrder,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  const visibleRows = !query.error && !dateOrder && data ? data.rows : [];
  const deals = data?.dealOptions ?? [];
  const projects = data?.projectOptions ?? [];
  // The series filter holds the newest few; the series of the rows on this page that it does not hold come named by `rowSeries`, so a card always shows its series (#7571).
  const seriesTitles = new Map([...(data?.series ?? []), ...(data?.rowSeries ?? [])].map((s) => [s.seriesId, s.title]));
  const wordsTyped = new Set(typed.split(/\s+/u).filter((w) => w !== '')).size;
  const activePreset = activeDecisionDatePreset(filters.from, filters.to, undefined, preferredPreset);

  const change = (patch: Partial<Filters>, nextPreferredPreset?: DecisionDatePreset | null) => {
    clearCopyFeedback();
    if (nextPreferredPreset !== undefined) {
      setPreferredPreset(nextPreferredPreset);
    } else if (patch.from !== undefined || patch.to !== undefined) {
      setPreferredPreset(null);
    }
    setFilters((current) => ({ ...current, ...patch }));
    setPage(0);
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
    change({ q: typed });
  };
  const clear = () => {
    clearCopyFeedback();
    setPreferredPreset(null);
    setFilters(NO_FILTERS);
    setTyped('');
    setPage(0);
  };
  const filtered = Object.values(filters).some((v) => v !== '');
  // A page changes under the member's focus: it moves to the list, so a keyboard or screen reader user starts at the top of the new page.
  const turn = (delta: -1 | 1) => {
    clearCopyFeedback();
    setPage((p) => Math.max(0, p + delta));
    listRef.current?.focus();
  };
  const handleCopyDecisions = () => {
    if (visibleRows.length === 0) return;
    const seq = ++copyRequestSeqRef.current;
    const text = formatDecisionListPlainText(visibleRows, locale);
    const count = visibleRows.length;
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    void copyDecisionsText(text, clipboard).then((ok) => {
      if (copyRequestSeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopied(true);
        setCopyFailed(false);
        setCopyStatus(t('copyListStatus', { count }));
        copyTimerRef.current = setTimeout(() => {
          if (copyRequestSeqRef.current !== seq) return;
          setCopied(false);
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopyFailed(true);
        setCopyStatus(t('copyListFailed'));
      }
    });
  };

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
            <Button type="submit" variant="outline" className="max-md:min-h-11">
              {t('search.submit')}
            </Button>
          </div>
          {wordsTyped > DECISIONS_WORDS_MAX && (
            <p className="text-xs text-muted-foreground" data-testid="decisions-words-max">
              {t('search.wordsMax', { count: String(DECISIONS_WORDS_MAX) })}
            </p>
          )}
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
            <Button type="button" size="sm" variant="ghost" onClick={clear} className="max-md:min-h-11">
              {t('clear')}
            </Button>
          )}
          <div className="flex flex-wrap items-center gap-2 sm:ms-auto">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={visibleRows.length === 0}
              onClick={handleCopyDecisions}
              className="max-md:min-h-11"
              data-testid="decisions-copy-list"
            >
              {copied ? t('copiedList') : t('copyList')}
            </Button>
            <span
              role="status"
              aria-live="polite"
              data-testid="decisions-copy-status"
              className={copyFailed ? 'text-xs text-destructive' : copyStatus ? 'text-xs text-muted-foreground' : 'sr-only'}
            >
              {copyStatus ?? ''}
            </span>
          </div>
        </div>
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
        {!query.error && data?.capped === true && (
          <p className="text-xs text-muted-foreground" role="status" data-testid="decisions-capped">
            {t('capped')}
          </p>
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
