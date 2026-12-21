// SPDX-License-Identifier: AGPL-3.0-only
// "What customers said this month" on the meetings page (#9050, #9772): one button. A click has the member's own Vy roll up what customers keep raising across the customer meetings (linked to a customer or a deal) the member
// reads in the last 30 days, from their published minutes: at most six themes, one sentence each, every one checked by code against the facts it cites. The number of meetings behind a theme is counted by code from
// those citations. With AI off, the budget spent, or no theme that holds up, the same button shows the code-only list instead: the tracked words of the organization that the published minutes of each customer meeting
// hold. Facts with a contact detail are not given to Vy. The answer lives only in this component's state: nothing is stored.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { CUSTOMER_VOICE_FACTS_MAX, type CustomerVoiceAnswer } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  customerVoiceTermSummary,
  customerVoiceTotalHits,
  filterCustomerVoiceTermRows,
  filterCustomerVoiceThemes,
  formatCustomerVoiceReport,
} from '../lib/meeting-rollups-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

interface GatherRunVars {
  slug: string;
  epoch: number;
}

function withUniqueKeys<T>(items: readonly T[], keyOf: (item: T) => string): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { item, key: `${base}#${occurrence}` };
  });
}

export function MeetingCustomerVoice({ slug }: { slug: string }) {
  const t = useTranslations('meetings.customerVoice');
  const panelId = useId();
  const f = useFormat();
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const lastSlugRef = useRef(slug);
  const inFlightRef = useRef(false);
  const [epoch, setEpoch] = useState(0);
  const [runSeq, setRunSeq] = useState(0);

  const run = useMutation<CustomerVoiceAnswer, unknown, GatherRunVars>({
    mutationFn: (): Promise<CustomerVoiceAnswer> => orpc.meetings.customerVoice.gather.call({}),
    onSuccess: (_data, vars) => {
      if (!mountedRef.current || lastSlugRef.current !== vars.slug || epochRef.current !== vars.epoch) return;
      setRunSeq((n) => n + 1);
    },
    onSettled: (_data, _error, vars) => {
      if (vars.epoch === epochRef.current && vars.slug === lastSlugRef.current) {
        inFlightRef.current = false;
      }
      if (mountedRef.current && lastSlugRef.current === vars.slug && epochRef.current === vars.epoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.customerVoice.status.key() });
      }
    },
  });

  const runResetRef = useRef(run.reset);
  useEffect(() => {
    runResetRef.current = run.reset;
  }, [run.reset]);

  useEffect(() => {
    mountedRef.current = true;
    setEpoch(epochRef.current);
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (lastSlugRef.current === slug) return;
    lastSlugRef.current = slug;
    epochRef.current += 1;
    setEpoch(epochRef.current);
    inFlightRef.current = false;
    runResetRef.current();
  }, [slug]);

  // What one run is expected to cost, when Vy may be asked now: the button works with AI off too (the code-only list), so this only adds the figure.
  const statusBase = orpc.meetings.customerVoice.status.queryOptions({ input: {} });
  const status = useQuery({
    ...statusBase,
    queryKey: [...statusBase.queryKey, slug],
    ...READ_ONCE,
  });
  const estimate = status.data?.enabled === true ? status.data.estimate : null;

  const matchesActiveRun = run.variables?.slug === slug && run.variables?.epoch === epoch;
  const activePending = matchesActiveRun && run.isPending;
  const activeError = matchesActiveRun ? run.error : null;
  const activeData = matchesActiveRun ? run.data : undefined;

  const handleRun = () => {
    if (!mountedRef.current) return;
    if (lastSlugRef.current !== slug) {
      lastSlugRef.current = slug;
      epochRef.current += 1;
      setEpoch(epochRef.current);
      inFlightRef.current = false;
    }
    if (inFlightRef.current || activePending) return;
    const reqEpoch = epochRef.current;
    inFlightRef.current = true;
    run.mutate({ slug, epoch: reqEpoch });
  };

  const liveAnnouncement = activePending
    ? null
    : activeData
      ? activeData.by === 'vy'
        ? activeData.themes.length === 0
          ? t('none')
          : `${t('byVy')}. ${t('countsThemes', { visible: activeData.themes.length, total: activeData.themes.length })}`
        : activeData.meetings === 0
          ? t('none')
          : activeData.terms.length === 0
            ? t('noTerms')
            : `${t('byRules')}. ${t('countsMatchedMeetings', { visible: activeData.terms.length, total: activeData.terms.length })}`
      : null;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="customer-voice">
      <h2 className="text-sm font-semibold">{t('title')}</h2>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          loading={activePending}
          disabled={activePending}
          aria-busy={activePending}
          aria-controls={panelId}
          onClick={handleRun}
          data-testid="customer-voice-run"
        >
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
        {estimate !== null && (
          <span className="text-xs text-muted-foreground" data-testid="customer-voice-estimate">
            {estimate.cost !== null ? t('estimate', { cost: f.aiAmount(estimate.cost) }) : t('estimateTokens', { tokens: f.number(estimate.inputTokens + estimate.outputTokens) })}
          </span>
        )}
      </div>
      <div id={panelId} className="space-y-2" data-testid="customer-voice-region">
        <div role="status" aria-live="polite" className={activePending ? undefined : 'sr-only'} data-testid="customer-voice-live">
          {activePending && <p className="text-xs text-muted-foreground">{t('running')}</p>}
          {liveAnnouncement !== null && <span>{liveAnnouncement}</span>}
        </div>
        {activeError != null && <ErrorText>{errorMessage(activeError)}</ErrorText>}
        {activeData && <CustomerVoiceResult key={`${slug}:${runSeq}`} slug={slug} answer={activeData} />}
      </div>
    </div>
  );
}

function MeetingLink({ slug, id, title }: { slug: string; id: string; title: string }) {
  const t = useTranslations('meetings.customerVoice');
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id }}
      className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
      data-testid="customer-voice-meeting-link"
    >
      {t('openMeeting', { title })}
    </Link>
  );
}

function CustomerVoiceResultBody({ slug, answer }: { slug: string; answer: CustomerVoiceAnswer }) {
  const t = useTranslations('meetings.customerVoice');
  const f = useFormat();
  const [filterQuery, setFilterQuery] = useState('');
  const [selectedTerm, setSelectedTerm] = useState<string | null>(null);
  const composingRef = useRef(false);
  const copy = useCopyFeedback(copyInsightsText);

  const none = answer.by === 'vy' ? answer.themes.length === 0 : answer.meetings === 0;
  const termSummary = answer.by === 'rules' ? customerVoiceTermSummary(answer.terms) : [];
  const showFilter = !none && (answer.by === 'vy' ? answer.themes.length >= 2 : answer.terms.length >= 2);
  const visibleThemes = answer.by === 'vy' ? filterCustomerVoiceThemes(answer.themes, filterQuery) : [];
  const visibleTerms = answer.by === 'rules' ? filterCustomerVoiceTermRows(answer.terms, filterQuery, selectedTerm) : [];
  const visibleHits = answer.by === 'rules' ? customerVoiceTotalHits(visibleTerms) : 0;

  const reportText = none
    ? ''
    : formatCustomerVoiceReport(answer, {
        visibleThemes,
        visibleTerms,
        formatDate: (iso) => f.date(iso),
        labels: {
          title: t('title'),
          heading: answer.by === 'vy' ? t('byVy') : t('byRules'),
          meetingsRead: t('countsMeetings', { count: answer.meetings }),
          meetingsCount: (count) => t('meetingsCount', { count }),
          termHit: (term, count) => t('termHit', { term, count }),
          ...(answer.cut ? { cut: t('cut') } : {}),
          ...(answer.dropped > 0 ? { dropped: t('dropped', { count: answer.dropped }) } : {}),
        },
      });

  const updateFilterQuery = (next: string) => {
    if (next === filterQuery) return;
    setFilterQuery(next);
    copy.reset();
  };

  const selectTerm = (next: string | null) => {
    if (next === selectedTerm) return;
    setSelectedTerm(next);
    copy.reset();
  };

  const resetFilters = () => {
    setFilterQuery('');
    setSelectedTerm(null);
    copy.reset();
  };

  const keyedTermSummary = withUniqueKeys(termSummary, (entry) => entry.term);
  const keyedThemes = withUniqueKeys(
    visibleThemes,
    (theme) => `${theme.text}\0${theme.meetings.map((meeting) => meeting.meetingId).join(',')}`,
  );
  const keyedTerms = withUniqueKeys(visibleTerms, (row) => row.meetingId);

  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-3" data-testid="customer-voice-panel" data-by={answer.by}>
      {none ? (
        <p className="text-sm text-muted-foreground" data-testid="customer-voice-none">
          {t('none')}
        </p>
      ) : (
        <>
          <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold" data-testid="customer-voice-by">
              {answer.by === 'vy' ? t('byVy') : t('byRules')}
            </p>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={reportText === ''}
                onClick={() => copy.run(reportText)}
                data-testid="customer-voice-copy"
              >
                {copy.state === 'copied' ? t('copiedReport') : t('copyReport')}
              </Button>
              <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="customer-voice-copy-status">
                {copy.state === 'copied' ? t('copiedReportStatus') : copy.state === 'failed' ? t('copyFailed') : null}
              </span>
            </div>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums" data-testid="customer-voice-counts">
            <Badge variant="secondary">{t('countsMeetings', { count: answer.meetings })}</Badge>
            {answer.by === 'vy' ? (
              <Badge variant="outline">{t('countsThemes', { visible: visibleThemes.length, total: answer.themes.length })}</Badge>
            ) : answer.terms.length > 0 ? (
              <>
                <Badge variant="outline">{t('countsMatchedMeetings', { visible: visibleTerms.length, total: answer.terms.length })}</Badge>
                <Badge variant="outline">{t('countsTerms', { count: termSummary.length })}</Badge>
                <Badge variant="outline">{t('countsHits', { count: visibleHits })}</Badge>
              </>
            ) : null}
          </div>

          {answer.by === 'rules' && (
            <p className="text-xs text-muted-foreground" data-testid="customer-voice-rules">
              {t('rulesHint')}
              {answer.why !== null && ` ${t(`why.${answer.why}`)}`}
            </p>
          )}

          {answer.by === 'rules' && termSummary.length >= 2 && (
            <div role="group" aria-label={t('termPillsGroup')} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5" data-testid="customer-voice-term-pills">
              <Button
                type="button"
                size="sm"
                variant={selectedTerm === null ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={selectedTerm === null}
                onClick={() => selectTerm(null)}
                data-testid="customer-voice-term-pill-all"
              >
                {t('termPillAll', { count: answer.terms.length })}
              </Button>
              {keyedTermSummary.map(({ item: entry, key }) => {
                const active = selectedTerm === entry.term;
                return (
                  <Button
                    key={key}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    className={PHONE_TARGET}
                    aria-pressed={active}
                    onClick={() => selectTerm(active ? null : entry.term)}
                    data-testid="customer-voice-term-pill"
                    data-term={entry.term}
                  >
                    {t('termPillItem', { term: entry.term, count: entry.totalHits })}
                  </Button>
                );
              })}
            </div>
          )}

          {showFilter && (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <Input
                type="search"
                aria-label={t('filterLabel')}
                placeholder={t('filterPlaceholder')}
                value={filterQuery}
                maxLength={200}
                onChange={(e) => updateFilterQuery(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onBlur={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  const isComposing = composingRef.current || isImeComposing(e);
                  if (e.key === 'Escape' && !isComposing && filterQuery !== '') {
                    e.preventDefault();
                    updateFilterQuery('');
                  }
                }}
                className="h-8 w-64 max-w-full max-md:min-h-11"
                data-testid="customer-voice-filter"
              />
              {filterQuery !== '' && (
                <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => updateFilterQuery('')} data-testid="customer-voice-filter-clear">
                  {t('filterClear')}
                </Button>
              )}
            </div>
          )}

          {answer.by === 'vy' ? (
            visibleThemes.length === 0 ? (
              <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="customer-voice-filter-empty">
                <span>{t('filterEmpty')}</span>
                <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={resetFilters} data-testid="customer-voice-filter-reset">
                  {t('filterReset')}
                </Button>
              </div>
            ) : (
              <ol className="space-y-2">
                {keyedThemes.map(({ item: theme, key }, index) => (
                  <li key={key} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="customer-voice-theme">
                    <p className="whitespace-pre-wrap break-words font-medium text-foreground" data-testid="customer-voice-theme-text">
                      <span className="tabular-nums text-muted-foreground">{`${index + 1}. `}</span>
                      {theme.text}
                    </p>
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <Badge variant="secondary" data-testid="customer-voice-count" data-count={theme.count}>
                        {t('meetingsCount', { count: theme.count })}
                      </Badge>
                      {withUniqueKeys(theme.meetings, (meeting) => meeting.meetingId).map(({ item: meeting, key: meetingKey }) => (
                        <MeetingLink key={meetingKey} slug={slug} id={meeting.meetingId} title={meeting.title} />
                      ))}
                    </div>
                  </li>
                ))}
              </ol>
            )
          ) : answer.terms.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="customer-voice-no-terms">
              {t('noTerms')}
            </p>
          ) : visibleTerms.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="customer-voice-filter-empty">
              <span>{t('filterEmpty')}</span>
              <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={resetFilters} data-testid="customer-voice-filter-reset">
                {t('filterReset')}
              </Button>
            </div>
          ) : (
            <ul className="space-y-2">
              {keyedTerms.map(({ item: row, key }) => (
                <li key={key} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="customer-voice-term-row">
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1">
                    <MeetingLink slug={slug} id={row.meetingId} title={row.title} />
                    <span className="text-xs text-muted-foreground">{f.date(row.heldAt)}</span>
                  </div>
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                    {withUniqueKeys(row.hits, (hit) => hit.term).map(({ item: hit, key: hitKey }) => (
                      <Badge key={hitKey} variant="outline" data-testid="customer-voice-term-hit">
                        {t('termHit', { term: hit.term, count: hit.count })}
                      </Badge>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {answer.offered < answer.facts && (
        <p className="text-xs text-muted-foreground" data-testid="customer-voice-not-given">
          {t('notGiven', { count: answer.facts - answer.offered, max: CUSTOMER_VOICE_FACTS_MAX })}
        </p>
      )}
      {answer.cut && (
        <p className="text-xs text-muted-foreground" data-testid="customer-voice-cut">
          {t('cut')}
        </p>
      )}
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="customer-voice-dropped">
          {t('dropped', { count: answer.dropped })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}

// The answer from the server's answer alone: Vy's themes, each with the meetings its citations name (counted by code), or the code-only list of tracked words per customer meeting, and what the answer says about itself
// (who wrote it, why code did, what was left out). Remounts the inner body whenever a new org slug or answer object arrives so filter and copy feedback reset cleanly.
export function CustomerVoiceResult({ slug, answer }: { slug: string; answer: CustomerVoiceAnswer }) {
  const [tracked, setTracked] = useState<{ slug: string; answer: CustomerVoiceAnswer; gen: number }>({
    slug,
    answer,
    gen: 0,
  });
  if (tracked.slug !== slug || tracked.answer !== answer) {
    setTracked({ slug, answer, gen: tracked.gen + 1 });
  }
  return <CustomerVoiceResultBody key={`${slug}:${tracked.gen}`} slug={slug} answer={answer} />;
}
