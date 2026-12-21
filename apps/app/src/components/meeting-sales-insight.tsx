// SPDX-License-Identifier: AGPL-3.0-only
// Sales call insights for a meeting linked to an open deal (#4920, L26): shown only to the recorder when the meeting is linked to an open deal and has a transcript.
// One click runs the recorder's own Vy once to extract what the customer needs, customer concerns, buying signals, and agreed next steps with owners, each backed by clickable line citations
// jumping to the transcript line, plus code-computed customer talk-time share from mapped speakers. Nothing is saved or written back to the deal.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SalesInsightAnswer, SalesInsightCitation, SalesInsightDeal, SalesInsightItem, SalesInsightNextStep, SalesInsightStatus } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  SALES_INSIGHT_SECTION_FILTERS,
  copyAnalysisText,
  filterSalesInsightSections,
  formatSalesBriefPlainText,
  summarizeSalesInsight,
  type SalesInsightSectionFilter,
} from '../lib/meeting-analysis-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'SUMMARY_OFF', 'SALES_INSIGHT_TIMEOUT', 'SALES_INSIGHT_FAILED', 'SALES_INSIGHT_TOO_LONG', 'SALES_INSIGHT_NO_TRANSCRIPT', 'SALES_INSIGHT_BUSY'] as const;
export const salesInsightRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

const STATUS_DISABLED_REASONS = ['off', 'paused', 'budget', 'forbidden'] as const;
type DisabledStatusReason = (typeof STATUS_DISABLED_REASONS)[number];
const isDisabledStatusReason = (reason: SalesInsightStatus['reason']): reason is DisabledStatusReason =>
  reason !== null && (STATUS_DISABLED_REASONS as readonly string[]).includes(reason);

const isTerminalAiState = (state: SalesInsightAnswer['state']): boolean =>
  state === 'off' || state === 'paused' || state === 'budget';

interface AnalyzeVars {
  meetingId: string;
  reqSeq: number;
}

interface ScopedAnswer {
  meetingId: string;
  reqSeq: number;
  answer: SalesInsightAnswer;
}

interface ScopedError {
  meetingId: string;
  reqSeq: number;
  error: unknown;
}

export function MeetingSalesInsight({ meetingId, isRecorder, hasTranscript, onJump }: { meetingId: string; isRecorder: boolean; hasTranscript: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.salesInsight');
  const idBase = useId();
  const headingId = `${idBase}-heading`;
  const disabledReasonId = `${idBase}-disabled-reason`;

  const mountedRef = useRef(true);
  const activeContextRef = useRef({ meetingId, isRecorder, hasTranscript });
  const reqSeqRef = useRef(0);
  const analyzeInFlightRef = useRef(false);

  const [pendingRequest, setPendingRequest] = useState<AnalyzeVars | null>(null);
  const [scopedAnswer, setScopedAnswer] = useState<ScopedAnswer | null>(null);
  const [scopedError, setScopedError] = useState<ScopedError | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      analyzeInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    const prev = activeContextRef.current;
    const changed =
      prev.meetingId !== meetingId ||
      prev.isRecorder !== isRecorder ||
      prev.hasTranscript !== hasTranscript;
    activeContextRef.current = { meetingId, isRecorder, hasTranscript };
    if (!changed) return;
    reqSeqRef.current += 1;
    analyzeInFlightRef.current = false;
    setPendingRequest(null);
    setScopedAnswer(null);
    setScopedError(null);
  }, [meetingId, isRecorder, hasTranscript]);

  const status = useQuery({
    ...orpc.meetings.salesInsight.status.queryOptions({ input: { meetingId } }),
    enabled: isRecorder && hasTranscript,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const isCurrentRequest = (vars: AnalyzeVars): boolean =>
    mountedRef.current &&
    activeContextRef.current.meetingId === vars.meetingId &&
    activeContextRef.current.isRecorder &&
    activeContextRef.current.hasTranscript &&
    reqSeqRef.current === vars.reqSeq;

  const run = useMutation({
    mutationFn: async ({ meetingId: targetMeetingId }: AnalyzeVars) =>
      orpc.meetings.salesInsight.analyze.call({ meetingId: targetMeetingId }),
    onSuccess: (data: SalesInsightAnswer, vars: AnalyzeVars) => {
      if (!isCurrentRequest(vars)) return;
      setScopedError(null);
      setScopedAnswer({ meetingId: vars.meetingId, reqSeq: vars.reqSeq, answer: data });
      if (isTerminalAiState(data.state)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.salesInsight.status.key({ input: { meetingId: vars.meetingId } }),
        });
      }
    },
    onError: (error: unknown, vars: AnalyzeVars) => {
      if (!isCurrentRequest(vars)) return;
      setScopedAnswer(null);
      setScopedError({ meetingId: vars.meetingId, reqSeq: vars.reqSeq, error });
    },
    onSettled: (_data: SalesInsightAnswer | undefined, _error: unknown, vars: AnalyzeVars) => {
      if (reqSeqRef.current === vars.reqSeq) {
        analyzeInFlightRef.current = false;
        if (mountedRef.current) {
          setPendingRequest((prev) => (prev !== null && prev.reqSeq === vars.reqSeq ? null : prev));
        }
      }
    },
  });

  const statusData = status.data && status.data.meetingId === meetingId ? status.data : null;
  if (!isRecorder || !hasTranscript || !statusData?.available) return null;

  const deal = statusData.deal;
  const activeAnswer = scopedAnswer !== null && scopedAnswer.meetingId === meetingId ? scopedAnswer : null;
  const activeError = scopedError !== null && scopedError.meetingId === meetingId ? scopedError.error : null;
  const isPending = pendingRequest !== null && pendingRequest.meetingId === meetingId;
  const answer = activeAnswer?.answer;
  const disabledReason = !statusData.enabled && isDisabledStatusReason(statusData.reason) ? statusData.reason : null;

  const handleAnalyze = () => {
    if (!mountedRef.current || !isRecorder || !hasTranscript || !statusData.enabled) return;
    if (analyzeInFlightRef.current) return;
    analyzeInFlightRef.current = true;
    const reqSeq = reqSeqRef.current + 1;
    reqSeqRef.current = reqSeq;
    setPendingRequest({ meetingId, reqSeq });
    setScopedError(null);
    run.mutate({ meetingId, reqSeq });
  };

  return (
    <Card data-testid="meeting-sales-insight" aria-labelledby={headingId}>
      <CardHeader>
        <CardTitle id={headingId} role="heading" aria-level={2} className="text-base font-medium">
          {t('title')}
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground">
          {deal ? t('descDeal', { deal: deal.title, stage: deal.stage || t('stageFallback') }) : t('desc')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={answer ? 'outline' : 'default'}
            className="min-h-11"
            loading={isPending}
            disabled={isPending || !statusData.enabled}
            aria-label={answer ? t('restart') : t('button')}
            aria-describedby={disabledReason ? disabledReasonId : undefined}
            onClick={handleAnalyze}
            data-testid="sales-insight-run"
          >
            {answer ? t('restart') : t('button')}
          </Button>
        </div>

        {disabledReason && (
          <p id={disabledReasonId} className="text-xs text-muted-foreground" role="note" data-testid="sales-insight-disabled-reason">
            {t(`statusReasons.${disabledReason}`)}
          </p>
        )}

        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {isPending && <p className="text-xs">{t('running')}</p>}
          {answer?.state === 'ready' && !isPending && (
            <p className="sr-only">
              {t('foundNeeds', { needs: (answer.needs ?? []).length })}, {t('found', { concerns: answer.concerns.length, signals: answer.buyingSignals.length, steps: answer.nextSteps.length })}
            </p>
          )}
          {answer?.state === 'none' && !isPending && <p className="sr-only">{t('none')}</p>}
        </div>

        {activeError !== null && <ErrorText>{errorMessage(activeError)}</ErrorText>}
        {activeAnswer && !isPending && <SalesInsightResult key={`${activeAnswer.meetingId}-${activeAnswer.reqSeq}`} answer={activeAnswer.answer} deal={deal} onJump={onJump} />}
      </CardContent>
    </Card>
  );
}

export function SalesInsightResult({
  answer,
  deal,
  onJump,
}: {
  answer: SalesInsightAnswer;
  deal?: SalesInsightDeal | null;
  onJump: (seconds: number) => void;
}) {
  const t = useTranslations('meetings.salesInsight');
  const [sectionFilter, setSectionFilter] = useState<SalesInsightSectionFilter>('all');
  const copy = useCopyFeedback(copyAnalysisText);

  if (answer.state === 'off' || answer.state === 'paused' || answer.state === 'budget' || answer.state === 'failed') {
    return (
      <div data-testid="sales-insight-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${salesInsightRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }

  const counts = summarizeSalesInsight(answer);
  const filtered = filterSalesInsightSections(answer, sectionFilter);
  const visibleCount =
    filtered.needs.length + filtered.concerns.length + filtered.buyingSignals.length + filtered.nextSteps.length;

  const handleCopyBrief = () => {
    const brief = formatSalesBriefPlainText(
      answer,
      sectionFilter,
      clock,
      {
        title: t('title'),
        dealLine: (dealTitle, stage) => t('workbench.briefDealLine', { deal: dealTitle, stage }),
        stageFallback: t('stageFallback'),
        talkShareMapped: (customer, internal) =>
          t('talkShareMapped', { customer: String(customer), internal: String(internal) }),
        talkShareSpeakers: (speakers, duration, total) =>
          t('talkShareSpeakers', { speakers, duration, total }),
        talkShareUnmapped: t('talkShareUnmapped'),
        sections: {
          needs: t('sections.needs'),
          concerns: t('sections.concerns'),
          buyingSignals: t('sections.buyingSignals'),
          nextSteps: t('sections.nextSteps'),
        },
        ownerLabel: (owner) => t('ownerLabel', { owner }),
      },
      deal,
    );
    copy.run(brief);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="sales-insight-answer">
      <div className="rounded bg-muted/50 px-2.5 py-2 text-xs" data-testid="sales-insight-talk-share">
        {answer.customerTalkShare ? (
          <p>
            <span className="font-medium text-foreground">
              {t('talkShareMapped', {
                customer: String(answer.customerTalkShare.customerPercent),
                internal: String(answer.customerTalkShare.internalPercent),
              })}
            </span>{' '}
            <span className="text-muted-foreground">
              {t('talkShareSpeakers', {
                speakers: answer.customerTalkShare.customerSpeakers.join(', '),
                duration: clock(answer.customerTalkShare.customerSeconds),
                total: clock(answer.customerTalkShare.totalSeconds),
              })}
            </span>
          </p>
        ) : (
          <p className="text-muted-foreground">{t('talkShareUnmapped')}</p>
        )}
      </div>

      {answer.state === 'none' ? (
        <p className="text-sm text-muted-foreground" data-testid="sales-insight-none">
          {t('none')}
        </p>
      ) : (
        <>
          <div className="space-y-2 border-b border-border pb-3" data-testid="sales-insight-workbench">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')}>
                {SALES_INSIGHT_SECTION_FILTERS.map((key) => {
                  const pressed = sectionFilter === key;
                  return (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={pressed ? 'default' : 'outline'}
                      aria-pressed={pressed}
                      className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                      onClick={() => setSectionFilter(key)}
                      data-testid={`sales-insight-filter-${key}`}
                    >
                      {t(`workbench.filters.${key}`, { count: String(counts[key]) })}
                    </Button>
                  );
                })}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 focus-visible:ring-2"
                disabled={visibleCount === 0}
                onClick={handleCopyBrief}
                data-testid="sales-insight-copy-brief"
              >
                {t('workbench.copyBrief')}
              </Button>
            </div>
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="sales-insight-copy-status">
              {copy.state === 'copied' ? t('workbench.copied') : copy.state === 'failed' ? t('workbench.copyFailed') : ''}
            </p>
          </div>
          {visibleCount === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="sales-insight-empty-filter">
              {t('workbench.emptyFilter')}
            </p>
          ) : (
            <div className="space-y-3">
              <InsightSection sectionKey="needs" items={filtered.needs} onJump={onJump} />
              <InsightSection sectionKey="concerns" items={filtered.concerns} onJump={onJump} />
              <InsightSection sectionKey="buyingSignals" items={filtered.buyingSignals} onJump={onJump} />
              <NextStepsSection items={filtered.nextSteps} onJump={onJump} />
            </div>
          )}
        </>
      )}

      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}

export function CitationChipButton({
  lineId,
  seconds,
  timeLabel,
  jumpLabel,
  onJump,
}: {
  lineId: string;
  seconds: number;
  timeLabel: string;
  jumpLabel: string;
  onJump: (seconds: number) => void;
}) {
  return (
    <button
      type="button"
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-border bg-background px-2 font-mono text-xs text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={jumpLabel}
      aria-label={jumpLabel}
      onClick={() => onJump(seconds)}
      data-testid="sales-insight-citation"
      data-line-id={lineId}
    >
      {timeLabel}
    </button>
  );
}

function CitationChips({ citations, onJump }: { citations: readonly SalesInsightCitation[]; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.salesInsight');
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {citations.map((c, index) => {
        const label = clock(c.seconds);
        return (
          <CitationChipButton
            key={`${c.lineId}-${index}`}
            lineId={c.lineId}
            seconds={c.seconds}
            timeLabel={label}
            jumpLabel={t('open', { time: label })}
            onJump={onJump}
          />
        );
      })}
    </span>
  );
}

function InsightSection({ sectionKey, items, onJump }: { sectionKey: 'needs' | 'concerns' | 'buyingSignals'; items: readonly SalesInsightItem[]; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.salesInsight');
  const headingId = `${useId()}-${sectionKey}`;
  if (items.length === 0) return null;
  return (
    <section className="space-y-1.5" aria-labelledby={headingId} data-testid={`sales-insight-${sectionKey}`}>
      <h3 id={headingId} className="text-sm font-semibold">
        {t(`sections.${sectionKey}`)}
      </h3>
      <ul className="space-y-2">
        {items.map((item, index) => (
          <li key={`${sectionKey}-${index}`} className="flex flex-wrap items-center gap-2 text-sm" data-testid="sales-insight-item">
            <span>{item.text}</span>
            <CitationChips citations={item.citations} onJump={onJump} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function NextStepsSection({ items, onJump }: { items: readonly SalesInsightNextStep[]; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.salesInsight');
  const headingId = `${useId()}-nextSteps`;
  if (items.length === 0) return null;
  return (
    <section className="space-y-1.5" aria-labelledby={headingId} data-testid="sales-insight-nextSteps">
      <h3 id={headingId} className="text-sm font-semibold">
        {t('sections.nextSteps')}
      </h3>
      <ul className="space-y-2">
        {items.map((item, index) => (
          <li key={`nextSteps-${index}`} className="flex flex-wrap items-center gap-2 text-sm" data-testid="sales-insight-item">
            <span>{item.text}</span>
            {item.owner && (
              <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground" data-testid="sales-insight-owner">
                {t('ownerLabel', { owner: item.owner })}
              </span>
            )}
            <CitationChips citations={item.citations} onJump={onJump} />
          </li>
        ))}
      </ul>
    </section>
  );
}
