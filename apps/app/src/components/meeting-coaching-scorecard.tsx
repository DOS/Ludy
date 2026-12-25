// SPDX-License-Identifier: AGPL-3.0-only
// Unified AI Coaching & Sales Scorecard card on Web Meeting Detail (#12444):
// renders 100% deterministically with AI OFF using already-cached transcript segments, visible meeting minutes,
// and enabled:false cache reads for links and speaking style (zero extra RPCs, zero extra audit rows).
// Honors ADR-0047 reader visibility and Ludy's Vy-only conversational interface rule.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo } from 'react';
import { useLocale } from 'use-intl';
import type { MeetingLink, MeetingResults, SpeakingStyle, TranscriptSegment } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { MeetingCallScorecardRubric } from './meeting-call-scorecard-rubric.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  SCORECARD_COPY,
  balanceLabelOf,
  buildMeetingCoachingScorecard,
  buildVyCoachingPrompt,
  copyScorecardText,
  formatCoachingScorecardText,
  formatScorecardClock,
  resolveScorecardLocale,
  type MeetingCoachingScorecardModel,
  type ScorecardChecklistStatus,
  type TalkBalanceStatus,
} from '../lib/meeting-coaching-scorecard.ts';
import { useOrgPermissions } from '../lib/permissions.ts';
import { toast } from '../lib/toast.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// Shared READ_ONCE query options with MeetingTranscript and MeetingTalkTime so zero extra RPC or audit row fires.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const EMPTY_LINKS: readonly MeetingLink[] = [];

const BAR_SEGMENT_CLASSES = [
  'bg-primary',
  'bg-brand-spark',
  'bg-chart-1',
  'bg-chart-3',
  'bg-muted-foreground/40',
] as const;

export interface MeetingCoachingScorecardProps {
  slug: string;
  orgId?: string | null | undefined;
  meetingId: string;
  meetingTitle?: string | null | undefined;
  isRecorder: boolean;
  resultsData?: MeetingResults | null | undefined;
  redactedEpoch?: number | undefined;
  onJump: (seconds: number) => void;
}

function formatDecimalForLocale(value: number, locale: 'vi' | 'en'): string {
  const tag = locale === 'vi' ? 'vi-VN' : 'en-US';
  try {
    return new Intl.NumberFormat(tag, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
  } catch {
    return value.toFixed(1);
  }
}

function balanceBadgeVariant(status: TalkBalanceStatus): 'success' | 'warning' | 'secondary' | 'outline' {
  switch (status) {
    case 'balanced':
      return 'success';
    case 'dominant':
      return 'warning';
    case 'slightly_tilted':
      return 'secondary';
    case 'single_speaker':
      return 'outline';
  }
}

function checklistBadgeVariant(status: ScorecardChecklistStatus): 'success' | 'warning' | 'outline' {
  switch (status) {
    case 'covered':
      return 'success';
    case 'partial':
      return 'warning';
    case 'missing':
      return 'outline';
  }
}

function MeetingCoachingScorecardCard({
  slug,
  resetKey,
  model,
  segments,
  isRecorder,
  resultsData,
  links,
  showVyCoaching,
  onJump,
}: {
  slug: string;
  resetKey: string;
  model: MeetingCoachingScorecardModel;
  segments: readonly TranscriptSegment[];
  isRecorder: boolean;
  resultsData?: MeetingResults | null | undefined;
  links: readonly MeetingLink[];
  showVyCoaching: boolean;
  onJump: (seconds: number) => void;
}) {
  const rawLocale = useLocale();
  const locale = resolveScorecardLocale(rawLocale);
  const copy = SCORECARD_COPY[locale];
  const idBase = useId();
  const headingId = `${idBase}-heading`;
  const checklistHeadingId = `${idBase}-checklist`;

  const copyFeedback = useCopyFeedback(copyScorecardText);
  const { reset: resetCopy } = copyFeedback;

  const plainTextSummary = useMemo(
    () => formatCoachingScorecardText(model, locale),
    [model, locale],
  );
  const vyPrompt = useMemo(
    () => (showVyCoaching ? buildVyCoachingPrompt(model, locale) : ''),
    [model, locale, showVyCoaching],
  );

  useEffect(() => {
    resetCopy();
  }, [plainTextSummary, resetCopy]);

  const cardTitle = model.mode === 'sales' ? copy.titleSales : copy.titleGeneral;
  const modeBadge = model.mode === 'sales' ? copy.modeBadgeSales : copy.modeBadgeGeneral;
  const balanceText = balanceLabelOf(model.balanceStatus, copy);
  const monoTimeLabel = formatScorecardClock(model.longestMonologue.startSeconds);
  const monoDurationLabel = formatScorecardClock(model.longestMonologue.durationSeconds);
  const monoSpeaker = model.longestMonologue.speaker || copy.speakerFallback;
  const questionRateLabel =
    model.questionCadence.questionsPer10Min !== null
      ? copy.questionsPer10Min(formatDecimalForLocale(model.questionCadence.questionsPer10Min, locale))
      : copy.questionsRateNone;

  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';

  const handleVyClick = () => {
    if (vyPrompt !== '') {
      void copyScorecardText(vyPrompt).then((ok) => {
        if (!ok) {
          toast(copy.vyCopyFailedToast, 'error');
        }
      });
    }
  };

  return (
    <Card
      role="region"
      data-testid="meeting-coaching-scorecard"
      data-mode={model.mode}
      aria-labelledby={headingId}
    >
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle id={headingId} role="heading" aria-level={2} className="text-base font-medium">
                {cardTitle}
              </CardTitle>
              <Badge
                variant={model.mode === 'sales' ? 'brand' : 'secondary'}
                data-testid="coaching-scorecard-mode-badge"
              >
                {modeBadge}
              </Badge>
            </div>
            <CardDescription className="text-xs text-muted-foreground">{copy.subtitle}</CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={plainTextSummary === ''}
              onClick={() => copyFeedback.run(plainTextSummary)}
              data-testid="coaching-scorecard-copy"
            >
              {copyFeedback.state === 'copied' ? copy.copiedButton : copy.copyButton}
            </Button>
            <MeetingCallScorecardRubric
          slug={slug}
          resetKey={resetKey}
          baseModel={model}
          segments={segments}
          isRecorder={isRecorder}
          resultsData={resultsData}
          links={links}
          onJump={onJump}
        />

        {showVyCoaching && cleanSlug !== '' && (
              <Link
                to="/$slug/vy"
                params={{ slug: cleanSlug }}
                onClick={handleVyClick}
                className={buttonVariants({ size: 'sm', variant: 'outline', className: 'max-md:min-h-11' })}
                data-testid="coaching-scorecard-vy-action"
              >
                {copy.vyCoachingButton}
              </Link>
            )}
          </div>
        </div>
        <div
          role="status"
          aria-live="polite"
          className={
            copyFeedback.state === 'failed'
              ? 'text-xs text-destructive empty:hidden'
              : 'text-xs text-muted-foreground empty:hidden'
          }
          data-testid="coaching-scorecard-copy-status"
        >
          {copyFeedback.state === 'copied'
            ? copy.copiedStatus
            : copyFeedback.state === 'failed'
              ? copy.copyFailedStatus
              : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Talk-to-Listen stacked bar + balance indicator */}
        <div className="space-y-2" data-testid="coaching-scorecard-talk-balance">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">{copy.talkBalanceLabel}</span>
            <Badge
              variant={balanceBadgeVariant(model.balanceStatus)}
              data-testid="coaching-scorecard-balance-badge"
            >
              {balanceText} ({model.topSpeaker.percent}%)
            </Badge>
          </div>
          <div
            className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
            role="img"
            aria-label={`${copy.talkBalanceLabel}: ${balanceText}`}
            data-testid="coaching-scorecard-bar"
          >
            {model.barSegments.map((seg, idx) => {
              const barClass = BAR_SEGMENT_CLASSES[idx % BAR_SEGMENT_CLASSES.length] ?? 'bg-primary';
              return (
                <div
                  key={seg.key}
                  className={barClass}
                  style={{ width: `${seg.percent}%` }}
                  data-testid="coaching-scorecard-bar-segment"
                />
              );
            })}
          </div>
          <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {model.barSegments.map((seg, idx) => {
              const label = seg.isOthers ? copy.othersSpeaker : seg.label || copy.speakerFallback;
              const dotClass = BAR_SEGMENT_CLASSES[idx % BAR_SEGMENT_CLASSES.length] ?? 'bg-primary';
              return (
                <li key={seg.key} className="inline-flex items-center gap-1.5">
                  <span
                    className={`inline-block size-2 rounded-full ${dotClass}`}
                    aria-hidden="true"
                  />
                  <span className="font-medium text-foreground">{label}</span>
                  <span className="tabular-nums">{seg.percent}%</span>
                  <span className="font-mono text-xs tabular-nums">({formatScorecardClock(seg.seconds)})</span>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Coaching KPI strip: Longest Monologue + Question Cadence + optional Speaking Style */}
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="coaching-scorecard-monologue">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs text-muted-foreground">{copy.longestMonologueLabel}</span>
              {model.longestMonologue.exceedsThreshold && (
                <Badge variant="warning" data-testid="coaching-monologue-alert-badge">
                  {copy.monologueAlertBadge}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-mono text-sm font-semibold tabular-nums text-foreground">{monoDurationLabel}</p>
                <p className="truncate text-xs text-muted-foreground">{monoSpeaker}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant={model.longestMonologue.exceedsThreshold ? 'outline' : 'ghost'}
                className="font-mono text-xs text-link underline max-md:min-h-11"
                aria-label={copy.monologueJumpAria(monoSpeaker, monoTimeLabel)}
                onClick={() => onJump(model.longestMonologue.startSeconds)}
                data-testid={
                  model.longestMonologue.exceedsThreshold
                    ? 'coaching-monologue-alert'
                    : 'coaching-monologue-jump'
                }
              >
                [{monoTimeLabel}]
              </Button>
            </div>
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="coaching-scorecard-questions">
            <span className="text-xs text-muted-foreground">{copy.questionsLabel}</span>
            <p className="text-sm font-semibold tabular-nums text-foreground">
              {model.questionCadence.totalQuestions} {copy.questionsUnit}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">{questionRateLabel}</p>
          </div>

          {model.speakingStyle && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="coaching-scorecard-speaking-style">
              <span className="text-xs text-muted-foreground">{copy.speakingStyleLabel}</span>
              <p className="text-sm font-semibold tabular-nums text-foreground">
                {model.speakingStyle.wordsPerMinute !== null
                  ? copy.wpmValue(model.speakingStyle.wordsPerMinute)
                  : copy.wpmNone}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {copy.fillersValue(formatDecimalForLocale(model.speakingStyle.fillerShare * 100, locale))}
              </p>
            </div>
          )}
        </div>

        {/* 5-point SME Sales / Discovery coverage checklist */}
        <section className="space-y-2" aria-labelledby={checklistHeadingId} data-testid="coaching-scorecard-checklist">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id={checklistHeadingId} className="text-xs font-medium text-foreground">
              {copy.checklistTitle}
            </h3>
            <span className="text-xs text-muted-foreground tabular-nums" data-testid="coaching-scorecard-checklist-summary">
              {copy.checklistSummary(model.coveredCount, model.checklist.length)}
            </span>
          </div>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {model.checklist.map((item) => {
              const statusLabel =
                item.status === 'covered'
                  ? copy.statusCovered
                  : item.status === 'partial'
                    ? copy.statusPartial
                    : copy.statusMissing;
              const citationSeconds = item.citation ? item.citation.startSeconds : null;
              const citeTime = citationSeconds !== null ? formatScorecardClock(citationSeconds) : null;
              return (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                  data-testid={`coaching-checklist-item-${item.id}`}
                  data-status={item.status}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Badge variant={checklistBadgeVariant(item.status)}>{statusLabel}</Badge>
                    <span className="text-foreground">{copy.checklistItems[item.id]}</span>
                  </div>
                  {citationSeconds !== null && citeTime !== null && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="font-mono text-xs text-link underline max-md:min-h-11"
                      aria-label={copy.jumpAria(citeTime)}
                      onClick={() => onJump(citationSeconds)}
                      data-testid={`coaching-checklist-jump-${item.id}`}
                    >
                      [{citeTime}]
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <MeetingCallScorecardRubric
          slug={slug}
          resetKey={resetKey}
          baseModel={model}
          segments={segments}
          isRecorder={isRecorder}
          resultsData={resultsData}
          links={links}
          onJump={onJump}
        />

        {showVyCoaching && cleanSlug !== '' && (
          <p className="text-xs text-muted-foreground" data-testid="coaching-scorecard-vy-hint">
            {copy.vyCoachingHint}
          </p>
        )}

        <p className="text-xs text-muted-foreground" data-testid="coaching-scorecard-disclaimer">
          {copy.disclaimer}
        </p>
      </CardContent>
    </Card>
  );
}

export function MeetingCoachingScorecard({
  slug,
  orgId,
  meetingId,
  meetingTitle,
  isRecorder,
  resultsData,
  redactedEpoch = 0,
  onJump,
}: MeetingCoachingScorecardProps) {
  const cleanMeetingId = typeof meetingId === 'string' ? meetingId.trim() : '';

  // Shared cache read with MeetingTranscript / MeetingTalkTime: zero extra RPC or audit row.
  const transcriptQuery = useQuery({
    ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId: cleanMeetingId } }),
    ...READ_ONCE,
    enabled: cleanMeetingId !== '',
  });

  // Enabled:false cache-only reads for links (Sales Call mode) and speaking style (WPM & filler snapshot).
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId: cleanMeetingId } }),
    enabled: false,
  });

  const speakingStyleQuery = useQuery({
    ...orpc.meetings.speakingStyle.get.queryOptions({ input: { meetingId: cleanMeetingId } }),
    enabled: false,
  });

  // Cache-only AI availability and Vy permission reads (zero extra RPCs).
  const orgAi = useAiAvailability(undefined, { enabled: false });
  const meetingsAi = useAiAvailability('meetings', { enabled: false });
  const orgPermissions = useOrgPermissions(false);

  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  const aiEnabled =
    (orgAi.status === 'ready' || meetingsAi.status === 'ready') &&
    orgAi.status !== 'off' &&
    orgAi.status !== 'budgetStop' &&
    meetingsAi.status !== 'off' &&
    meetingsAi.status !== 'budgetStop';
  // Fail closed until org permissions resolve for the active org slug, preventing unauthorized Vy flashes.
  const orgMatchesSlug =
    orgPermissions.permissionsLoaded &&
    (typeof orgPermissions.orgDetail.data?.slug !== 'string' ||
      cleanSlug === '' ||
      orgPermissions.orgDetail.data.slug === cleanSlug);
  const showVyCoaching = aiEnabled && orgMatchesSlug && orgPermissions.canUseVy;

  const transcriptData = transcriptQuery.data;
  const hasValidTranscript =
    cleanMeetingId !== '' &&
    !transcriptQuery.error &&
    transcriptData !== undefined &&
    (typeof transcriptData.meetingId !== 'string' || transcriptData.meetingId === cleanMeetingId) &&
    Array.isArray(transcriptData.segments);

  const matchedResults =
    resultsData &&
    (typeof resultsData.meetingId !== 'string' || resultsData.meetingId === cleanMeetingId)
      ? resultsData
      : undefined;

  const matchedSpeakingStyle: SpeakingStyle | undefined =
    !speakingStyleQuery.error &&
    speakingStyleQuery.data &&
    (typeof speakingStyleQuery.data.meetingId !== 'string' ||
      speakingStyleQuery.data.meetingId === cleanMeetingId)
      ? speakingStyleQuery.data
      : undefined;

  const links =
    !linksQuery.error && Array.isArray(linksQuery.data)
      ? linksQuery.data.filter(
          (link) => link && (typeof link.meetingId !== 'string' || link.meetingId === cleanMeetingId),
        )
      : EMPTY_LINKS;

  const model = useMemo(() => {
    if (!hasValidTranscript || !transcriptData) return null;
    return buildMeetingCoachingScorecard({
      meetingTitle,
      segments: transcriptData.segments,
      isRecorder,
      results: matchedResults,
      links,
      speakingStyle: matchedSpeakingStyle,
    });
  }, [hasValidTranscript, transcriptData, meetingTitle, isRecorder, matchedResults, links, matchedSpeakingStyle]);

  if (!model) return null;

  const resolvedOrgId = (typeof orgId === 'string' && orgId.trim() !== '' ? orgId.trim() : getCurrentOrg() ?? '').trim();
  const stateKey = `${resolvedOrgId}:${cleanMeetingId}:${redactedEpoch}`;

  return (
    <MeetingCoachingScorecardCard
      key={stateKey}
      slug={slug}
      resetKey={stateKey}
      model={model}
      segments={transcriptData?.segments ?? []}
      isRecorder={isRecorder}
      resultsData={matchedResults}
      links={links}
      showVyCoaching={showVyCoaching}
      onJump={onJump}
    />
  );
}
