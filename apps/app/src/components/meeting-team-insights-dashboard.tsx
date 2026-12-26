// SPDX-License-Identifier: AGPL-3.0-only
// Team Meeting Intelligence & Coaching Trends Dashboard UI (#12574):
// bounded zero-N+1 queries (4 RPCs for member, 5 RPCs for owner/admin with load.week strictly gated),
// zero-retention cache hygiene (staleTime: 0, gcTime: 0, retry: false), immediate error data purging,
// URL-synced filters, constructive recorder leaderboard, weekly keyword tracker & recurring trim signals,
// 1-click plain-text Weekly Executive Digest copy (AI off), and Vy-only metadata synthesis.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { memberLabel } from './meeting-results.tsx';
import { MeetingWeeklyDigestPanel } from './meeting-weekly-digest-panel.tsx';
import { Empty, ListSkeleton, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { formatSafeDate } from '../lib/linked-meetings-utils.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  DEFAULT_INSIGHTS_WINDOW,
  INSIGHTS_DECISIONS_LIMIT,
  INSIGHTS_MEETINGS_LIMIT,
  INSIGHTS_OPEN_ACTIONS_LIMIT,
  INSIGHTS_PLATFORM_FILTERS,
  INSIGHTS_TEMPLATE_FILTERS,
  INSIGHTS_WINDOWS,
  buildTeamInsightsVyPrompt,
  collectRecorderOptions,
  computeTeamInsights,
  formatDurationLabel,
  formatExecutiveDigest,
  getTeamInsightsCopy,
  parseMeetingInsightsSearch,
  resolveInsightsLocale,
  sanitizeInsightsText,
  toFilterState,
  toInsightsSearch,
  type InsightsFilterState,
  type InsightsMemberInfo,
  type InsightsPlatformFilter,
  type InsightsTemplateFilter,
  type InsightsWindow,
  type MeetingInsightsSearch,
} from '../lib/meeting-team-insights.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// Sensitive cross-meeting reads: zero retention in cache, no background refetch on focus/reconnect.
const INSIGHTS_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

const EMPTY_MEMBERS: readonly InsightsMemberInfo[] = [];

interface MeetingTeamInsightsDashboardProps {
  slug: string;
  role?: string | undefined;
  members?: readonly InsightsMemberInfo[] | undefined;
  initialSearch?: MeetingInsightsSearch | undefined;
  onSearchChange?: ((search: MeetingInsightsSearch) => void) | undefined;
}

export function MeetingTeamInsightsDashboard(props: MeetingTeamInsightsDashboardProps) {
  return <MeetingTeamInsightsDashboardInner key={props.slug} {...props} />;
}

function MeetingTeamInsightsDashboardInner({
  slug,
  role,
  members,
  initialSearch,
  onSearchChange,
}: MeetingTeamInsightsDashboardProps) {
  const locale = resolveInsightsLocale(useLocale());
  const copy = getTeamInsightsCopy(locale);
  const format = useFormat();
  const queryClient = useQueryClient();
  const instanceId = useId();

  const recorderSelectId = `insights-recorder-${instanceId}`;
  const platformSelectId = `insights-platform-${instanceId}`;
  const templateSelectId = `insights-template-${instanceId}`;

  const isViewer = role === 'viewer';
  const canQuery = !isViewer && Boolean(role);
  const canSeeLoad = !isViewer && (role === 'owner' || role === 'admin');

  const normalizedInitial = useMemo(
    () => toFilterState(parseMeetingInsightsSearch(initialSearch as Record<string, unknown> | undefined)),
    [initialSearch],
  );
  const [filters, setFilters] = useState<InsightsFilterState>(normalizedInitial);
  const [vyNotice, setVyNotice] = useState<string | null>(null);
  const lastSyncedRef = useRef<InsightsFilterState>(normalizedInitial);

  const { state: copyState, run: runCopy, reset: resetCopy } = useCopyFeedback(copyInsightsText);

  // Reconcile local filter state on same-org Back/Forward navigation.
  useEffect(() => {
    const prev = lastSyncedRef.current;
    if (
      prev.window === normalizedInitial.window &&
      prev.recorder === normalizedInitial.recorder &&
      prev.platform === normalizedInitial.platform &&
      prev.template === normalizedInitial.template
    ) {
      return;
    }
    lastSyncedRef.current = normalizedInitial;
    setFilters(normalizedInitial);
    setVyNotice(null);
    resetCopy();
  }, [normalizedInitial, resetCopy]);

  const updateFilters = useCallback(
    (patch: Partial<InsightsFilterState>) => {
      const next: InsightsFilterState = { ...lastSyncedRef.current, ...patch };
      lastSyncedRef.current = next;
      setFilters(next);
      if (onSearchChange) {
        onSearchChange(toInsightsSearch(next));
      }
      setVyNotice(null);
      resetCopy();
    },
    [onSearchChange, resetCopy],
  );

  const scopeTag = useMemo(() => ({ orgSlug: slug, teamInsights: true }), [slug]);

  const meetingsBase = orpc.meetings.list.queryOptions({
    input: { limit: INSIGHTS_MEETINGS_LIMIT },
  });
  const actionsBase = orpc.meetings.actionItems.openList.queryOptions({
    input: { limit: INSIGHTS_OPEN_ACTIONS_LIMIT, offset: 0 },
  });
  const decisionsBase = orpc.meetings.decisions.list.queryOptions({
    input: { limit: INSIGHTS_DECISIONS_LIMIT, offset: 0 },
  });
  const trackerBase = orpc.meetings.tracker.week.queryOptions({
    input: { weeksBack: 0 },
  });
  const loadBase = orpc.meetings.load.week.queryOptions({
    input: { weeksBack: 0 },
  });

  const meetingsKey = useMemo(() => [...meetingsBase.queryKey, scopeTag], [meetingsBase.queryKey, scopeTag]);
  const actionsKey = useMemo(() => [...actionsBase.queryKey, scopeTag], [actionsBase.queryKey, scopeTag]);
  const decisionsKey = useMemo(() => [...decisionsBase.queryKey, scopeTag], [decisionsBase.queryKey, scopeTag]);
  const trackerKey = useMemo(() => [...trackerBase.queryKey, scopeTag], [trackerBase.queryKey, scopeTag]);
  const loadKey = useMemo(() => [...loadBase.queryKey, scopeTag], [loadBase.queryKey, scopeTag]);

  const meetingsQuery = useQuery({
    ...meetingsBase,
    queryKey: meetingsKey,
    ...INSIGHTS_QUERY_POLICY,
    enabled: canQuery,
  });
  const actionsQuery = useQuery({
    ...actionsBase,
    queryKey: actionsKey,
    ...INSIGHTS_QUERY_POLICY,
    enabled: canQuery,
  });
  const decisionsQuery = useQuery({
    ...decisionsBase,
    queryKey: decisionsKey,
    ...INSIGHTS_QUERY_POLICY,
    enabled: canQuery,
  });
  const trackerQuery = useQuery({
    ...trackerBase,
    queryKey: trackerKey,
    ...INSIGHTS_QUERY_POLICY,
    enabled: canQuery,
  });
  // Strictly gated to owner/admin so member users never trigger 403 on meetings.load.week.
  const loadQuery = useQuery({
    ...loadBase,
    queryKey: loadKey,
    ...INSIGHTS_QUERY_POLICY,
    enabled: canSeeLoad,
  });

  // Security & cache hygiene: immediately clear cached data whenever a query errors so stale org/role metrics never linger.
  const meetingsFailed = meetingsQuery.error !== null;
  const actionsFailed = actionsQuery.error !== null;
  const decisionsFailed = decisionsQuery.error !== null;
  const trackerFailed = trackerQuery.error !== null;
  const loadFailed = canSeeLoad && loadQuery.error !== null;

  useEffect(() => {
    if (meetingsFailed || !canQuery) {
      queryClient.getQueryCache().find({ queryKey: meetingsKey, exact: true })?.setState({ data: undefined });
    }
  }, [meetingsFailed, canQuery, queryClient, meetingsKey]);

  useEffect(() => {
    if (actionsFailed || !canQuery) {
      queryClient.getQueryCache().find({ queryKey: actionsKey, exact: true })?.setState({ data: undefined });
    }
  }, [actionsFailed, canQuery, queryClient, actionsKey]);

  useEffect(() => {
    if (decisionsFailed || !canQuery) {
      queryClient.getQueryCache().find({ queryKey: decisionsKey, exact: true })?.setState({ data: undefined });
    }
  }, [decisionsFailed, canQuery, queryClient, decisionsKey]);

  useEffect(() => {
    if (trackerFailed || !canQuery) {
      queryClient.getQueryCache().find({ queryKey: trackerKey, exact: true })?.setState({ data: undefined });
    }
  }, [trackerFailed, canQuery, queryClient, trackerKey]);

  useEffect(() => {
    if (loadFailed || !canSeeLoad) {
      queryClient.getQueryCache().find({ queryKey: loadKey, exact: true })?.setState({ data: undefined });
    }
  }, [loadFailed, canSeeLoad, queryClient, loadKey]);

  const orgMembers = members ?? EMPTY_MEMBERS;
  const resolveMemberName = useCallback(
    (userId: string) => memberLabel(orgMembers, userId, copy.unknownMember),
    [orgMembers, copy.unknownMember],
  );

  const safeMeetings = useMemo(
    () => (meetingsFailed || !canQuery ? undefined : meetingsQuery.data),
    [meetingsFailed, canQuery, meetingsQuery.data],
  );
  const safeActions = useMemo(
    () => (actionsFailed || !canQuery ? undefined : actionsQuery.data),
    [actionsFailed, canQuery, actionsQuery.data],
  );
  const safeDecisions = useMemo(
    () => (decisionsFailed || !canQuery ? undefined : decisionsQuery.data),
    [decisionsFailed, canQuery, decisionsQuery.data],
  );
  const safeTracker = useMemo(
    () => (trackerFailed || !canQuery ? undefined : trackerQuery.data),
    [trackerFailed, canQuery, trackerQuery.data],
  );
  const safeLoad = useMemo(
    () => (loadFailed || !canSeeLoad ? undefined : loadQuery.data),
    [loadFailed, canSeeLoad, loadQuery.data],
  );

  const recorderOptions = useMemo(() => {
    const collected = collectRecorderOptions(safeMeetings ?? [], resolveMemberName, copy.unknownMember);
    if (filters.recorder === '' || collected.some((opt) => opt.userId === filters.recorder)) {
      return collected;
    }
    const sanitized = sanitizeInsightsText(resolveMemberName(filters.recorder)) || copy.unknownMember;
    return [
      ...collected,
      {
        userId: filters.recorder,
        label: sanitized,
      },
    ];
  }, [safeMeetings, resolveMemberName, copy.unknownMember, filters.recorder]);

  const snapshot = useMemo(
    () =>
      computeTeamInsights({
        allMeetings: safeMeetings,
        filters,
        openActions: safeActions,
        decisions: safeDecisions,
        trackerWeek: safeTracker,
        loadWeek: safeLoad,
        resolveMemberName,
        unknownMemberLabel: copy.unknownMember,
        untitledMeetingLabel: copy.untitledMeeting,
      }),
    [
      safeMeetings,
      filters,
      safeActions,
      safeDecisions,
      safeTracker,
      safeLoad,
      resolveMemberName,
      copy.unknownMember,
      copy.untitledMeeting,
    ],
  );

  const recorderFilterLabel = useMemo(() => {
    if (filters.recorder === '') return copy.filterAll;
    const match = recorderOptions.find((opt) => opt.userId === filters.recorder);
    if (match) return match.label;
    return sanitizeInsightsText(resolveMemberName(filters.recorder)) || copy.unknownMember;
  }, [filters.recorder, recorderOptions, resolveMemberName, copy.filterAll, copy.unknownMember]);

  const failedSources: Array<'meetings' | 'actions' | 'decisions' | 'tracker' | 'load'> = [];
  if (meetingsFailed) failedSources.push('meetings');
  if (actionsFailed) failedSources.push('actions');
  if (decisionsFailed) failedSources.push('decisions');
  if (trackerFailed) failedSources.push('tracker');
  if (loadFailed) failedSources.push('load');

  const expectedSources = canSeeLoad ? 5 : 4;
  const allFailed = canQuery && failedSources.length === expectedSources;
  const firstError =
    meetingsQuery.error ??
    actionsQuery.error ??
    decisionsQuery.error ??
    trackerQuery.error ??
    (canSeeLoad ? loadQuery.error : null);

  const isFetchingAny =
    canQuery &&
    (meetingsQuery.isFetching ||
      actionsQuery.isFetching ||
      decisionsQuery.isFetching ||
      trackerQuery.isFetching ||
      (canSeeLoad && loadQuery.isFetching));

  const isInitialLoading =
    canQuery &&
    meetingsQuery.isLoading &&
    safeMeetings === undefined &&
    failedSources.length === 0;

  const isAnyExportSourcePending =
    canQuery &&
    (meetingsQuery.isPending ||
      actionsQuery.isPending ||
      decisionsQuery.isPending ||
      trackerQuery.isPending ||
      (canSeeLoad && loadQuery.isPending));

  const hasNonDefaultFilters =
    filters.window !== DEFAULT_INSIGHTS_WINDOW ||
    filters.recorder !== '' ||
    filters.platform !== 'all' ||
    filters.template !== 'all';

  const truncationReasons: string[] = [];
  if (snapshot.meetingsCapped) truncationReasons.push(copy.truncationMeetings(INSIGHTS_MEETINGS_LIMIT));
  if (snapshot.actionsCapped) truncationReasons.push(copy.truncationActions(INSIGHTS_OPEN_ACTIONS_LIMIT));
  if (snapshot.decisionsCapped) truncationReasons.push(copy.truncationDecisions(INSIGHTS_DECISIONS_LIMIT));
  if (snapshot.trackerSignals?.cut) truncationReasons.push(copy.truncationTracker);
  if (snapshot.trimSignals?.seriesCut) truncationReasons.push(copy.truncationLoadSeries);
  if (snapshot.trimSignals?.readCut) truncationReasons.push(copy.truncationLoadRead);

  const handleRetryFailed = () => {
    if (meetingsQuery.error) void meetingsQuery.refetch();
    if (actionsQuery.error) void actionsQuery.refetch();
    if (decisionsQuery.error) void decisionsQuery.refetch();
    if (trackerQuery.error) void trackerQuery.refetch();
    if (canSeeLoad && loadQuery.error) void loadQuery.refetch();
  };

  const handleCopyDigest = () => {
    const plain = formatExecutiveDigest({
      snapshot,
      copy,
      recorderFilterLabel,
      unavailableSources: failedSources,
    });
    if (plain === '') return;
    runCopy(plain);
  };

  const handleAskVy = () => {
    const prompt = buildTeamInsightsVyPrompt({
      snapshot,
      locale,
      copy,
      unavailableSources: failedSources,
    });
    if (prompt === '') {
      setVyNotice(copy.vyNoDataNote);
      return;
    }
    dispatchOpenVyDrawer({ prompt });
    setVyNotice(copy.vyOpenedStatus);
  };

  if (isViewer) {
    return (
      <div data-testid="insights-viewer-denied">
        <Empty title={copy.viewerDeniedTitle} hint={copy.viewerDeniedDesc} />
      </div>
    );
  }

  if (!canQuery) return null;

  const copyStatus =
    copyState === 'copied'
      ? copy.copiedDigestStatus
      : copyState === 'failed'
        ? copy.copyDigestFailed
        : null;

  const { kpis, risks } = snapshot;

  return (
    <div className="space-y-6" data-testid="meeting-team-insights-dashboard">
      {/* Filter Controls & Executive Actions */}
      <Card>
        <CardContent className="space-y-4 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <fieldset
              className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
              data-testid="insights-window-group"
            >
              <legend className="sr-only">{copy.filterWindowGroup}</legend>
              {INSIGHTS_WINDOWS.map((win: InsightsWindow) => {
                const pressed = filters.window === win;
                return (
                  <Button
                    key={win}
                    type="button"
                    size="sm"
                    variant={pressed ? 'default' : 'outline'}
                    className={PHONE_TARGET}
                    aria-pressed={pressed}
                    onClick={() => updateFilters({ window: win })}
                    data-testid={`insights-window-${win}`}
                  >
                    {copy.windowLabels[win]}
                  </Button>
                );
              })}
            </fieldset>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={isInitialLoading || isAnyExportSourcePending || allFailed || meetingsFailed}
                onClick={handleCopyDigest}
                data-testid="insights-copy-digest"
              >
                {copyState === 'copied' ? copy.copiedDigest : copy.copyDigest}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="default"
                className={PHONE_TARGET}
                disabled={
                  isInitialLoading ||
                  isAnyExportSourcePending ||
                  allFailed ||
                  meetingsFailed ||
                  kpis.meetingCount === 0
                }
                onClick={handleAskVy}
                data-testid="insights-ask-vy"
              >
                {copy.askVy}
              </Button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={recorderSelectId}>{copy.filterRecorderLabel}</Label>
              <NativeSelect
                id={recorderSelectId}
                className="w-full max-md:min-h-11"
                value={filters.recorder}
                onChange={(e) => updateFilters({ recorder: e.target.value })}
                data-testid="insights-filter-recorder"
              >
                <NativeSelectOption value="">{copy.filterAll}</NativeSelectOption>
                {recorderOptions.map((opt) => (
                  <NativeSelectOption key={opt.userId} value={opt.userId}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={platformSelectId}>{copy.filterPlatformLabel}</Label>
              <NativeSelect
                id={platformSelectId}
                className="w-full max-md:min-h-11"
                value={filters.platform}
                onChange={(e) => updateFilters({ platform: e.target.value as InsightsPlatformFilter })}
                data-testid="insights-filter-platform"
              >
                {INSIGHTS_PLATFORM_FILTERS.map((plat) => (
                  <NativeSelectOption key={plat} value={plat}>
                    {plat === 'all' ? copy.filterAll : copy.platformLabels[plat]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={templateSelectId}>{copy.filterTemplateLabel}</Label>
              <NativeSelect
                id={templateSelectId}
                className="w-full max-md:min-h-11"
                value={filters.template}
                onChange={(e) => updateFilters({ template: e.target.value as InsightsTemplateFilter })}
                data-testid="insights-filter-template"
              >
                {INSIGHTS_TEMPLATE_FILTERS.map((tpl) => (
                  <NativeSelectOption key={tpl} value={tpl}>
                    {tpl === 'all' ? copy.filterAll : copy.templateLabels[tpl]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {(hasNonDefaultFilters || copyStatus !== null || vyNotice !== null) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <div className="space-y-1">
                {copyStatus !== null && (
                  <p role="status" aria-live="polite" data-testid="insights-copy-status">
                    {copyStatus}
                  </p>
                )}
                {vyNotice !== null && (
                  <p role="status" aria-live="polite" data-testid="insights-vy-status">
                    {vyNotice}
                  </p>
                )}
              </div>
              {hasNonDefaultFilters && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() =>
                    updateFilters({
                      window: DEFAULT_INSIGHTS_WINDOW,
                      recorder: '',
                      platform: 'all',
                      template: 'all',
                    })
                  }
                  data-testid="insights-reset-filters"
                >
                  {copy.resetFilters}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {allFailed && firstError ? (
        <LoadError error={firstError} refetch={handleRetryFailed} isFetching={isFetchingAny} />
      ) : isInitialLoading ? (
        <ListSkeleton rows={5} />
      ) : (
        <>
          {failedSources.length > 0 && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
              role="alert"
              data-testid="insights-partial-error"
            >
              <span>
                {copy.partialErrorBanner(
                  failedSources.map((src) => copy.sourceNames[src]).join(', '),
                )}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={isFetchingAny}
                onClick={handleRetryFailed}
                data-testid="insights-retry-failed"
              >
                {copy.retryFailed}
              </Button>
            </div>
          )}

          {truncationReasons.length > 0 && (
            <div
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
              role="status"
              aria-live="polite"
              data-testid="insights-truncation-notice"
            >
              {copy.truncationNotice(truncationReasons.join(', '))}
            </div>
          )}

          {meetingsFailed ? null : (
            <MeetingWeeklyDigestPanel
              slug={slug}
              meetings={safeMeetings}
              decisions={safeDecisions}
              openActions={safeActions}
              trackerWeek={safeTracker}
              loadWeek={safeLoad}
              disabled={isInitialLoading || isAnyExportSourcePending || allFailed || meetingsFailed}
            />
          )}

          {meetingsFailed ? null : kpis.meetingCount === 0 ? (
            <Empty
              title={snapshot.totalLoadedMeetingsCount === 0 ? copy.emptyTitle : copy.emptyFilteredTitle}
              hint={snapshot.totalLoadedMeetingsCount === 0 ? copy.emptyHint : copy.emptyFilteredHint}
            />
          ) : (
            <>
              {/* Deterministic KPI Grid */}
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="insights-kpi-grid">
                <Card data-testid="kpi-cadence">
                  <CardHeader className="pb-2">
                    <CardDescription>{copy.kpiCadenceTitle}</CardDescription>
                    <CardTitle className="text-2xl tabular-nums">{format.number(kpis.meetingCount)}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs text-muted-foreground">
                      {copy.kpiCadenceDetail(
                        format.number(kpis.avgMeetingsPerWeek),
                        formatDurationLabel(kpis.totalMinutes, copy),
                        formatDurationLabel(kpis.avgMinutesPerMeeting, copy),
                      )}
                    </p>
                  </CardContent>
                </Card>

                <Card data-testid="kpi-coverage">
                  <CardHeader className="pb-2">
                    <CardDescription>{copy.kpiCoverageTitle}</CardDescription>
                    <CardTitle className="text-2xl tabular-nums">
                      {kpis.transcriptCoveragePct}%
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs text-muted-foreground">
                      {copy.kpiCoverageDetail(
                        kpis.recordingCoverageCount,
                        kpis.transcriptCoverageCount,
                        kpis.meetingCount,
                      )}
                    </p>
                  </CardContent>
                </Card>

                <Card data-testid="kpi-actions">
                  <CardHeader className="pb-2">
                    <CardDescription>{copy.kpiActionsTitle}</CardDescription>
                    <CardTitle className="text-2xl tabular-nums">
                      {format.number(kpis.openActionsCount)}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs text-muted-foreground">
                      {copy.kpiActionsDetail(kpis.overdueActionsCount, kpis.unassignedActionsCount)}
                    </p>
                  </CardContent>
                </Card>

                <Card data-testid="kpi-linkage">
                  <CardHeader className="pb-2">
                    <CardDescription>{copy.kpiLinkageTitle}</CardDescription>
                    <CardTitle className="text-2xl tabular-nums">{kpis.linkedPct}%</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs text-muted-foreground">
                      {copy.kpiLinkageDetail(kpis.linkedCount, kpis.meetingCount)}
                    </p>
                  </CardContent>
                </Card>

                <Card data-testid="kpi-decisions">
                  <CardHeader className="pb-2">
                    <CardDescription>{copy.kpiDecisionsTitle}</CardDescription>
                    <CardTitle className="text-2xl tabular-nums">
                      {format.number(kpis.decisionsCount)}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs text-muted-foreground">
                      {copy.kpiDecisionsDetail(kpis.meetingsWithDecisionsCount)}
                    </p>
                  </CardContent>
                </Card>

                <Card data-testid="kpi-risks">
                  <CardHeader className="pb-2">
                    <CardDescription>{copy.kpiRisksTitle}</CardDescription>
                    <CardTitle className="text-2xl tabular-nums">
                      {format.number(risks.totalRiskMeetingsCount)}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs text-muted-foreground">
                      {copy.kpiRisksDetail(
                        risks.errorCount,
                        risks.processingCount,
                        risks.missingTranscriptCount,
                      )}
                    </p>
                  </CardContent>
                </Card>
              </div>

              {/* Constructive Recorder Leaderboard */}
              <Card data-testid="insights-leaderboard-card">
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-base font-medium">
                    {copy.leaderboardTitle}
                  </CardTitle>
                  <CardDescription>{copy.leaderboardDesc}</CardDescription>
                </CardHeader>
                <CardContent>
                  {snapshot.leaderboard.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{copy.leaderboardEmpty}</p>
                  ) : (
                    <Table
                      data-testid="insights-leaderboard-table"
                      container={{
                        tabIndex: 0,
                        role: 'region',
                        'aria-label': copy.leaderboardTitle,
                        className: 'focus-visible:outline-2 focus-visible:outline-ring',
                      }}
                    >
                      <TableHeader>
                        <TableRow className="text-muted-foreground">
                          <TableHead scope="col">{copy.colMember}</TableHead>
                          <TableHead scope="col" className="text-right">
                            {copy.colMeetings}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {copy.colDuration}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {copy.colTranscriptPct}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {copy.colLinkagePct}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {copy.colOpenActions}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {copy.colDecisions}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {snapshot.leaderboard.map((row) => (
                          <TableRow key={row.userId} data-testid="insights-leaderboard-row">
                            <TableHead scope="row" className="h-auto font-medium">
                              {row.name}
                            </TableHead>
                            <TableCell className="text-right tabular-nums">
                              {format.number(row.meetingsCount)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatDurationLabel(row.totalMinutes, copy)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {row.transcriptCoveragePct}%
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {row.crmProjectLinkagePct}%
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <span>{format.number(row.openActionsCount)}</span>
                                {row.overdueActionsCount > 0 && (
                                  <Badge variant="destructive">
                                    {copy.overdueInline(row.overdueActionsCount)}
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {format.number(row.decisionsCount)}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>

              {/* Platform/Template Mix & Follow-up Risk Meetings */}
              <div className="grid gap-4 lg:grid-cols-2">
                <Card data-testid="insights-breakdown-card">
                  <CardHeader>
                    <CardTitle role="heading" aria-level={2} className="text-base font-medium">
                      {copy.breakdownTitle}
                    </CardTitle>
                    <CardDescription>{copy.breakdownDesc}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="space-y-2">
                      <h3 className="text-xs font-medium text-muted-foreground">{copy.breakdownPlatforms}</h3>
                      {snapshot.platformBreakdown.length === 0 ? (
                        <p className="text-sm text-muted-foreground">{copy.breakdownEmpty}</p>
                      ) : (
                        <ul className="space-y-2">
                          {snapshot.platformBreakdown.map((item) => (
                            <li key={item.key} className="space-y-1 text-xs">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-foreground">
                                  {copy.platformLabels[item.key]}
                                </span>
                                <span className="tabular-nums text-muted-foreground">
                                  {format.number(item.count)} ({item.pct}%)
                                </span>
                              </div>
                              <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                                <div
                                  className="h-full rounded-full bg-primary"
                                  style={{ width: `${item.pct}%` }}
                                />
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="space-y-2 border-t pt-3">
                      <h3 className="text-xs font-medium text-muted-foreground">{copy.breakdownTemplates}</h3>
                      {snapshot.templateBreakdown.length === 0 ? (
                        <p className="text-sm text-muted-foreground">{copy.breakdownEmpty}</p>
                      ) : (
                        <ul className="space-y-2">
                          {snapshot.templateBreakdown.map((item) => (
                            <li key={item.key} className="space-y-1 text-xs">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-foreground">
                                  {copy.templateLabels[item.key]}
                                </span>
                                <span className="tabular-nums text-muted-foreground">
                                  {format.number(item.count)} ({item.pct}%)
                                </span>
                              </div>
                              <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                                <div
                                  className="h-full rounded-full bg-primary/80"
                                  style={{ width: `${item.pct}%` }}
                                />
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </CardContent>
                </Card>

                <Card data-testid="insights-risk-meetings-card">
                  <CardHeader>
                    <CardTitle role="heading" aria-level={2} className="text-base font-medium">
                      {copy.riskMeetingsTitle}
                    </CardTitle>
                    <CardDescription>{copy.riskMeetingsDesc}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {risks.unlinkedCustomerCount > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="insights-unlinked-customer-note">
                        {copy.unlinkedCustomerNote(risks.unlinkedCustomerCount)}
                      </p>
                    )}
                    {risks.riskMeetings.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{copy.riskMeetingsEmpty}</p>
                    ) : (
                      <ul className="space-y-2" data-testid="insights-risk-meetings-list">
                        {risks.riskMeetings.map((rm) => {
                          const heldDate = formatSafeDate(rm.heldAt, format.date);
                          return (
                            <li
                              key={rm.id}
                              className="flex flex-col gap-1.5 rounded-md border border-border p-3 text-sm"
                              data-testid="insights-risk-meeting-row"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <Link
                                  to="/$slug/meetings/$id"
                                  params={{ slug, id: rm.id }}
                                  className={`font-medium text-link underline ${PHONE_TARGET}`}
                                >
                                  {rm.title}
                                </Link>
                                {heldDate && (
                                  <span className="text-xs text-muted-foreground">{heldDate}</span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {rm.status === 'error' && (
                                  <Badge variant="destructive">{copy.riskBadgeError}</Badge>
                                )}
                                {rm.status === 'processing' && (
                                  <Badge variant="secondary">{copy.riskBadgeProcessing}</Badge>
                                )}
                                {rm.hasRecording &&
                                  !rm.hasTranscript &&
                                  rm.status !== 'error' &&
                                  rm.status !== 'processing' && (
                                    <Badge variant="outline">{copy.riskBadgeMissingTranscript}</Badge>
                                  )}
                                {rm.overdueCount > 0 && (
                                  <Badge variant="destructive">
                                    {copy.riskBadgeOverdue(rm.overdueCount)}
                                  </Badge>
                                )}
                                {rm.openActionCount > 0 && (
                                  <Badge variant="secondary">
                                    {copy.riskBadgeOpenActions(rm.openActionCount)}
                                  </Badge>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </CardContent>
                </Card>
              </div>
            </>
          )}

          {/* Weekly Keyword Tracker Signals & Owner/Admin Recurring Series Trim Signals */}
          <div className={canSeeLoad ? 'grid gap-4 lg:grid-cols-2' : 'grid gap-4'}>
            {snapshot.trackerSignals && (
              <Card data-testid="insights-tracker-card">
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-base font-medium">
                    {copy.trackerTitle}
                  </CardTitle>
                  <CardDescription>
                    {copy.trackerDesc(
                      snapshot.trackerSignals.weekStart,
                      snapshot.trackerSignals.weekEnd,
                      snapshot.trackerSignals.meetings,
                    )}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {snapshot.trackerSignals.tracked === 0 ? (
                    <p className="text-sm text-muted-foreground">{copy.trackerNoneTracked}</p>
                  ) : snapshot.trackerSignals.terms.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{copy.trackerEmpty}</p>
                  ) : (
                    <ul className="space-y-3" data-testid="insights-tracker-list">
                      {snapshot.trackerSignals.terms.map((term) => (
                        <li key={term.id} className="space-y-1.5 rounded-md border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-foreground">{term.term}</span>
                            <Badge variant="secondary">{copy.trackerHitCount(term.count)}</Badge>
                          </div>
                          {term.meetings.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              {term.meetings.map((m) => (
                                <Link
                                  key={m.meetingId}
                                  to="/$slug/meetings/$id"
                                  params={{ slug, id: m.meetingId }}
                                  className={`text-link underline ${PHONE_TARGET}`}
                                >
                                  {m.title || copy.untitledMeeting} ({m.count})
                                </Link>
                              ))}
                              {term.moreMeetings > 0 && (
                                <span className="text-muted-foreground">
                                  {copy.trackerMoreMeetings(term.moreMeetings)}
                                </span>
                              )}
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            )}

            {canSeeLoad && snapshot.trimSignals && (
              <Card data-testid="insights-trim-signals-card">
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-base font-medium">
                    {copy.trimTitle}
                  </CardTitle>
                  <CardDescription>
                    {copy.trimDesc(
                      snapshot.trimSignals.weekStart,
                      snapshot.trimSignals.weekEnd,
                      snapshot.trimSignals.meetings,
                      formatDurationLabel(snapshot.trimSignals.personMinutes, copy),
                    )}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {snapshot.trimSignals.series.length === 0 ? (
                    <p className="text-sm text-muted-foreground" data-testid="insights-trim-empty">
                      {copy.trimEmpty}
                    </p>
                  ) : (
                    <ul className="space-y-3" data-testid="insights-trim-series-list">
                      {snapshot.trimSignals.series.map((series) => (
                        <li
                          key={series.seriesId}
                          className="space-y-1.5 rounded-md border border-border p-3 text-sm"
                          data-testid="insights-trim-series-row"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <Link
                              to="/$slug/meetings/$id"
                              params={{ slug, id: series.latestMeetingId }}
                              className={`font-medium text-link underline ${PHONE_TARGET}`}
                            >
                              {series.title || copy.untitledMeeting}
                            </Link>
                            <Badge variant="outline">
                              {copy.trimSeriesBadge(
                                series.meetings,
                                formatDurationLabel(series.averageMinutes, copy),
                              )}
                            </Badge>
                          </div>
                          <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                            {series.signals.map((sig) => (
                              <li key={sig}>{copy.trimSignalText(series, sig)}</li>
                            ))}
                          </ul>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            )}
          </div>

          {/* Quick Cross-Meeting Navigation */}
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/meetings/knowledge"
              params={{ slug }}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
              data-testid="insights-open-knowledge"
            >
              {copy.openKnowledgeLink}
            </Link>
            <Link
              to="/$slug/meetings/reel"
              params={{ slug }}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
              data-testid="insights-open-reel"
            >
              {copy.openReelLink}
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
