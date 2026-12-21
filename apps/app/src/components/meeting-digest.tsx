// SPDX-License-Identifier: AGPL-3.0-only
// "Tuần này" (#3949, plan docs/plan/meetings.md §1 "the weekly job"): on the meetings page, what was decided in the meetings the member reads over the last 7, 14 or 30 days and what is still open, meeting by meeting.
// The facts are read by code as the member (a meeting they do not read, a draft result and a meeting past its text date show nothing) and work with AI off. Every fact is numbered and sits under the meeting
// it comes from, with a link. On top, one click has the member's own Vy write two or three sentences from those numbered facts: code checked each sentence before it got here (it must cite facts above and write
// no figure or date they do not hold), the answer lives only in this component's state and is never stored.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DIGEST_DAYS, digestLines, factsKeyOf, vnDateOf, type DigestAnswer, type DigestAsk } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { askBlocked } from './meeting-ask.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { FactNumber, OpenItemLine } from './meeting-open-item.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  countDigestSummary,
  filterDigestMeetings,
  formatFilteredDigestPlainText,
  type DigestKindFilter,
  type FilteredDigestMeeting,
} from '../lib/meeting-recap-digest-workbench.ts';
import { copyPlainText, formatWeeklyDigestPlainText, isDigestAnswerStale } from '../lib/open-actions-filters.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// Reading the facts is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const EMPTY_MEMBERS: readonly { userId: string; displayName: string | null; email: string }[] = [];
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'DIGEST_TIMEOUT', 'DIGEST_FAILED', 'DIGEST_UNPARSABLE', 'DIGEST_TOO_LONG', 'DIGEST_NOTHING', 'DIGEST_BUSY'] as const;

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function digestFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

// The window picker's value, read against the windows the server knows: anything else (a tampered option, an empty value) is ignored rather than cast (#10525).
export function parseDigestDays(raw: string): DigestAsk['days'] | null {
  if (!/^\d{1,3}$/.test(raw)) return null;
  const n = Number(raw);
  return (DIGEST_DAYS as readonly number[]).includes(n) ? (n as DigestAsk['days']) : null;
}

// A synchronous lock for a metered click: React state only updates after a re-render, so two quick clicks would both see "not pending" and both spend (#10525). The first click takes the lock; it is given back when the call settles.
export function createRunLock(): { tryAcquire: () => boolean; release: () => void; held: () => boolean } {
  let busy = false;
  return {
    tryAcquire: () => {
      if (busy) return false;
      busy = true;
      return true;
    },
    release: () => {
      busy = false;
    },
    held: () => busy,
  };
}

export function MeetingDigest({ slug }: { slug: string }) {
  const t = useTranslations('meetings.digest');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [days, setDays] = useState<DigestAsk['days']>(7);
  // The picker changes the facts below it while the focus stays on it: once the new window has loaded, a polite line says which one is shown (WCAG 4.1.3). Empty until the member uses the picker.
  const [picked, setPicked] = useState(false);
  const [vyRecap, setVyRecap] = useState<{ slug: string; days: DigestAsk['days']; answer: DigestAnswer } | null>(null);
  const [kindFilter, setKindFilter] = useState<DigestKindFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copied, setCopied] = useState(false);
  const [copiedFiltered, setCopiedFiltered] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [digestEpoch, setDigestEpoch] = useState(0);
  const digestEpochRef = useRef(0);
  digestEpochRef.current = digestEpoch;
  // Held by the card, not by Vy's keyed part: a window switch remounts that part, and a fresh lock there would let a second metered run start while the first is still in flight.
  const [recapLock] = useState(createRunLock);
  // The same run seen from the card, so a remounted Vy part still shows the run in flight instead of a button that does nothing.
  const [recapBusy, setRecapBusy] = useState(false);

  const clearCopyFeedback = useCallback(() => {
    copyRequestSeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopiedFiltered(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }, []);

  const [trackedSlug, setTrackedSlug] = useState(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setDigestEpoch((e) => e + 1);
    // Another organization: its own window from the default, and no announcement of a pick made in the last one.
    setDays(7);
    setPicked(false);
    setVyRecap(null);
    setKindFilter('all');
    setSearchQuery('');
    setCopied(false);
    setCopiedFiltered(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }

  useEffect(() => {
    clearCopyFeedback();
  }, [slug, clearCopyFeedback]);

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

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const members = orgQuery.data?.members ?? EMPTY_MEMBERS;
  // The card stays on screen while another window loads (the picker the member just used must not vanish).
  const facts = useQuery({ ...orpc.meetings.digest.facts.queryOptions({ input: { days } }), ...READ_ONCE, placeholderData: keepPreviousData });
  const data = facts.data;
  // The numbered facts once per render: the count and the key both read them (#7311).
  const lines = useMemo(() => (data ? digestLines(data) : []), [data]);
  const pageKey = useMemo(
    () => factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`)),
    [lines],
  );
  const freshVyAnswer = useMemo(() => {
    if (!data || data.empty || facts.isPlaceholderData || facts.error || !vyRecap) return null;
    if (vyRecap.slug !== slug || vyRecap.days !== data.days) return null;
    if (vyRecap.answer.state !== 'written' || vyRecap.answer.sentences.length === 0) return null;
    if (isDigestAnswerStale(vyRecap.answer, lines.length, pageKey)) return null;
    return vyRecap.answer;
  }, [data, facts.isPlaceholderData, facts.error, vyRecap, slug, lines.length, pageKey]);
  const digestText = useMemo(() => {
    if (!data || data.empty || facts.isPlaceholderData || facts.error) return '';
    return formatWeeklyDigestPlainText(data, {
      locale,
      members,
      vyAnswer: freshVyAnswer,
      vyAnswerDays: vyRecap?.days,
    });
  }, [data, facts.isPlaceholderData, facts.error, locale, members, freshVyAnswer, vyRecap?.days]);
  const summary = useMemo(() => (data && !data.empty ? countDigestSummary(data) : null), [data]);
  const hasActiveFilter = kindFilter !== 'all' || searchQuery.trim() !== '';
  const filtered = useMemo(
    () => (data && !data.empty ? filterDigestMeetings(data, { kind: kindFilter, query: searchQuery, members }) : null),
    [data, kindFilter, searchQuery, members],
  );
  const filteredDigestText = useMemo(() => {
    if (!data || data.empty || facts.isPlaceholderData || facts.error || !hasActiveFilter || !filtered || filtered.meetings.length === 0) {
      return '';
    }
    return formatFilteredDigestPlainText(data.days, filtered.meetings, { locale, members });
  }, [data, facts.isPlaceholderData, facts.error, hasActiveFilter, filtered, locale, members]);
  const canCopyDigest = digestText !== '';
  const canCopyFiltered = filteredDigestText !== '' && (filtered?.visibleFacts ?? 0) > 0;

  // One copy at a time on screen: a newer copy, a window or filter change, another organization or the card going away bumps the sequence, so an older answer (or its 2-second reset) never shows over the newer state.
  // A clipboard that throws, even outside `copyPlainText`'s own catch, reads as a failed copy, never as an unhandled rejection (#10525).
  const runCopy = (text: string, onCopied: () => void, onReset: () => void) => {
    const seq = ++copyRequestSeqRef.current;
    const settle = (ok: boolean) => {
      if (copyRequestSeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopyFailed(false);
        onCopied();
        copyTimerRef.current = setTimeout(() => {
          if (copyRequestSeqRef.current !== seq) return;
          onReset();
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopiedFiltered(false);
        setCopyFailed(true);
        setCopyStatus(t('copyDigestFailed'));
      }
    };
    let pending: Promise<boolean>;
    try {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      pending = copyPlainText(text, clipboard);
    } catch {
      pending = Promise.resolve(false);
    }
    void pending.then(settle, () => settle(false));
  };

  const handleCopyDigest = () => {
    if (!data || !canCopyDigest) return;
    const windowDays = data.days;
    runCopy(
      digestText,
      () => {
        setCopied(true);
        setCopiedFiltered(false);
        setCopyStatus(t('copyDigestStatus', { count: windowDays }));
      },
      () => setCopied(false),
    );
  };

  const handleCopyFiltered = () => {
    if (!filtered || !canCopyFiltered) return;
    const shownCount = filtered.visibleFacts;
    runCopy(
      filteredDigestText,
      () => {
        setCopied(false);
        setCopiedFiltered(true);
        setCopyStatus(t('copyFilteredStatus', { count: shownCount }));
      },
      () => setCopiedFiltered(false),
    );
  };

  // The first read failed: the error stands alone. A window the member picked failed: the card stays with its picker (they may pick another window) and the error sits in it, so the focus is not lost (WCAG 2.4.3).
  if (facts.error && !data && !picked) return <ErrorText>{errorMessage(facts.error)}</ErrorText>;
  // Nothing else is shown until the facts have been read.
  if (!data && !facts.error) return null;
  const currentDigestEpoch = digestEpoch;
  // What is on screen is not (yet) the window the member asked for: the previous window held while the new one loads, or the new one failed. Vy waits until the facts it would cite are the ones shown.
  const factsStale = facts.isPlaceholderData || Boolean(facts.error);
  return (
    <Card data-testid="meeting-digest">
      <CardHeader>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {t('title')}
          </CardTitle>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canCopyDigest}
              onClick={handleCopyDigest}
              className="max-md:min-h-11"
              data-testid="digest-copy"
            >
              {copied ? t('copiedDigest') : t('copyDigest')}
            </Button>
            {hasActiveFilter && filtered && filtered.visibleFacts > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canCopyFiltered}
                onClick={handleCopyFiltered}
                className="max-md:min-h-11"
                data-testid="digest-copy-filtered"
              >
                {copiedFiltered ? t('copiedFiltered') : t('copyFiltered', { count: String(filtered.visibleFacts) })}
              </Button>
            )}
            <span
              role="status"
              aria-live="polite"
              data-testid="digest-copy-status"
              className={copyFailed ? 'text-xs text-destructive' : copyStatus ? 'text-xs text-muted-foreground' : 'sr-only'}
            >
              {copyStatus ?? ''}
            </span>
          </div>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('description')}</span>
          <NativeSelect
            aria-label={t('window')}
            className="max-md:min-h-11"
            value={String(days)}
            onChange={(e) => {
              const nextDays = parseDigestDays(e.target.value);
              if (nextDays === null) return;
              setPicked(true);
              setDays(nextDays);
              if (nextDays !== days) {
                setDigestEpoch((n) => n + 1);
                setVyRecap(null);
                clearCopyFeedback();
              }
            }}
            data-testid="digest-window"
          >
            {DIGEST_DAYS.map((d) => (
              <NativeSelectOption key={d} value={String(d)}>
                {t('days', { count: String(d) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p role="status" className="sr-only" data-testid="digest-window-status">
          {picked && !facts.isPlaceholderData && !facts.error ? t('windowShown', { count: String(days) }) : ''}
        </p>
        {/* A failed read always says so (`ErrorText` is an alert), even while the previous window's facts are still held below it, so they are never taken for the window just picked (#10525). */}
        {facts.error && (
          <div data-testid="digest-error">
            <ErrorText>{errorMessage(facts.error)}</ErrorText>
          </div>
        )}
        {!data ? null : data.empty ? (
          <>
            <p className="text-sm text-muted-foreground" data-testid="digest-nothing">
              {t('nothing', { count: String(data.days) })}
            </p>
            {data.cut && (
              <p className="text-xs text-muted-foreground" data-testid="digest-cut">
                {t('cut')}
              </p>
            )}
          </>
        ) : (
          <>
            {summary && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="digest-summary-counts">
                  <Badge variant="secondary">{t('summaryMeetings', { count: summary.meetings })}</Badge>
                  <Badge variant="secondary">{t('summaryDecisions', { count: summary.decisions })}</Badge>
                  <Badge variant="secondary">{t('summaryOpen', { count: summary.open })}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="search"
                    aria-label={t('searchLabel')}
                    placeholder={t('searchPlaceholder')}
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      clearCopyFeedback();
                    }}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Escape' && searchQuery !== '') {
                        e.preventDefault();
                        setSearchQuery('');
                        clearCopyFeedback();
                      }
                    }}
                    className="h-9 max-w-sm text-base md:text-sm max-md:min-h-11"
                    data-testid="digest-search"
                  />
                  <div
                    role="group"
                    aria-label={t('filterGroupLabel')}
                    className="flex flex-wrap items-center gap-1.5"
                    data-testid="digest-kind-filters"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={kindFilter === 'all' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      aria-pressed={kindFilter === 'all'}
                      onClick={() => {
                        setKindFilter('all');
                        clearCopyFeedback();
                      }}
                      data-testid="digest-filter-all"
                    >
                      {t('filterAll', { count: String(summary.total) })}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={kindFilter === 'decision' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      aria-pressed={kindFilter === 'decision'}
                      onClick={() => {
                        setKindFilter('decision');
                        clearCopyFeedback();
                      }}
                      data-testid="digest-filter-decision"
                    >
                      {t('filterDecision', { count: String(summary.decisions) })}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={kindFilter === 'open' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      aria-pressed={kindFilter === 'open'}
                      onClick={() => {
                        setKindFilter('open');
                        clearCopyFeedback();
                      }}
                      data-testid="digest-filter-open"
                    >
                      {t('filterOpen', { count: String(summary.open) })}
                    </Button>
                  </div>
                  <span role="status" aria-live="polite" className="sr-only" data-testid="digest-filter-status">
                    {hasActiveFilter && filtered
                      ? t('filteredCount', { shown: filtered.visibleFacts, total: filtered.totalFacts })
                      : ''}
                  </span>
                </div>
              </div>
            )}
            {filtered && filtered.meetings.length === 0 ? (
              <div className="space-y-2 rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground" data-testid="digest-filter-empty">
                <p>{t('filterEmpty')}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => {
                    setKindFilter('all');
                    setSearchQuery('');
                    clearCopyFeedback();
                  }}
                  data-testid="digest-filter-reset"
                >
                  {t('filterReset')}
                </Button>
              </div>
            ) : (
              <Meetings slug={slug} meetings={filtered?.meetings ?? []} />
            )}
            {data.cut && (
              <p className="text-xs text-muted-foreground" data-testid="digest-cut">
                {t('cut')}
              </p>
            )}
            <VyWords
              key={`${slug}:${days}:${currentDigestEpoch}`}
              days={days}
              factsStale={factsStale}
              lock={recapLock}
              busy={recapBusy}
              onBusyChange={setRecapBusy}
              count={lines.length}
              pageKey={pageKey}
              onAnswerChange={(answer) => {
                if (digestEpochRef.current !== currentDigestEpoch) return;
                clearCopyFeedback();
                setVyRecap(answer ? { slug, days, answer } : null);
              }}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

// The numbered facts, meeting by meeting: the number is the one a sentence of Vy cites (decisions, then open items, in the order `digestLines` numbers them).
function Meetings({ slug, meetings }: { slug: string; meetings: readonly FilteredDigestMeeting[] }) {
  const t = useTranslations('meetings.digest');
  return (
    <div className="space-y-4 text-sm">
      {meetings.map(({ meeting, decisions, items }) => (
        <section key={meeting.meetingId} className="space-y-1" data-testid="digest-meeting">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <Link to="/$slug/meetings/$id" params={{ slug, id: meeting.meetingId }} className={`text-link underline ${PHONE_TARGET}`} data-testid="digest-open-meeting">
              {meeting.title}
            </Link>
            <span className="text-xs font-normal text-muted-foreground">{vnDateOf(meeting.startedAt)}</span>
          </h3>
          <ol className="space-y-1">
            {decisions.map((decision) => (
              <li key={`d${decision.n}`} className="flex gap-2" data-testid="digest-fact" data-kind="decision">
                <FactNumber n={decision.n} />
                <span>
                  <Badge variant="outline" className="mr-2">
                    {t('decision')}
                  </Badge>
                  {decision.text}
                </span>
              </li>
            ))}
            {items.map(({ n, item }) => (
              <OpenItemLine key={item.id} n={n} item={item} testId="digest-fact" kind="item" lead={<Badge variant="outline">{t('open')}</Badge>} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

// The click: Vy's two or three sentences. Absent when AI is off (no model, the deployment's switch, no right to work with Vy), with the reason said when the member could expect it to be there.
function VyWords({
  days,
  factsStale,
  lock,
  busy,
  onBusyChange,
  count,
  pageKey,
  onAnswerChange,
}: {
  days: DigestAsk['days'];
  factsStale: boolean;
  lock: ReturnType<typeof createRunLock>;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  count: number;
  pageKey: string;
  onAnswerChange: (answer: DigestAnswer | null) => void;
}) {
  const t = useTranslations('meetings.digest');
  const ask = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.digest.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const recap = useMutation({
    mutationFn: (): Promise<DigestAnswer> => orpc.meetings.digest.recap.call({ days }),
    onMutate: () => {
      if (mountedRef.current) onAnswerChange(null);
    },
    onSuccess: (answer) => {
      if (mountedRef.current) onAnswerChange(answer);
    },
    onError: () => {
      if (mountedRef.current) onAnswerChange(null);
    },
    // A run spends the budget or finds it spent (AI_BUDGET_EXHAUSTED, AI_STOPPED): the status read once for five minutes is read again, so the button, its reason and its estimate say what holds now.
    onSettled: () => {
      lock.release();
      onBusyChange(false);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.digest.status.queryOptions({ input: {} }).queryKey, exact: true });
    },
  });
  const run = () => {
    if (factsStale || !lock.tryAcquire()) return;
    onBusyChange(true);
    recap.mutate();
  };
  if (!status.data) return null;
  const blocked = askBlocked(status.data, ai.status);
  // With AI off the facts above are the whole digest: no button and no message about what is not there.
  if (blocked === 'off' || blocked === 'noModel') return null;
  const cost = status.data.estimate?.cost ?? null;
  const tokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="digest-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={recap.isPending || busy}
          disabled={recap.isPending || busy || factsStale}
          blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          onClick={run}
          data-testid="digest-recap"
        >
          {t('submit')}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="digest-blocked">
            {ask(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
        {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: f.number(tokens) })}</span>}
      </div>
      {/* Only the short progress line is polite; an error is an alert of its own, and the sentences are not inside a live region, so a screen reader does not read the whole list aloud as it arrives (#10525). */}
      <p role="status" aria-live="polite" className={recap.isPending || busy ? 'text-xs' : 'sr-only'} data-testid="digest-recap-status">
        {recap.isPending || busy ? t('running') : recap.data?.state === 'written' ? t('answerTitle') : ''}
      </p>
      <div className="space-y-2">
        {recap.error && <ErrorText>{errorMessage(recap.error)}</ErrorText>}
        {recap.data && <DigestResult answer={recap.data} count={count} pageKey={pageKey} />}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the sentences with the numbers of the facts they rest on, or "nothing to add", or the fixed words of a failure.
export function DigestResult({ answer, count, pageKey }: { answer: DigestAnswer; count?: number; pageKey?: string }) {
  const t = useTranslations('meetings.digest');
  if (answer.state === 'written') {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="digest-answer">
        <p className="text-sm font-semibold">{t('answerTitle')}</p>
        <ol className="space-y-2">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="digest-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <p className="text-xs text-muted-foreground">{t('cites', { numbers: sentence.facts.join(', ') })}</p>
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        {isDigestAnswerStale(answer, count, pageKey) && (
          <p className="text-xs text-destructive" role="status" data-testid="digest-stale">
            {t('stale')}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return answer.state === 'failed' ? (
    <div data-testid="digest-failed">
      <ErrorText>{`${t('failed')} ${t(`codes.${digestFailureKey(answer.errorCode)}`)}`}</ErrorText>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground" data-testid="digest-none">
      {t('none')}
    </p>
  );
}
