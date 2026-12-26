// SPDX-License-Identifier: AGPL-3.0-only
// Compact Meeting Memory & Risk/Pricing Timeline card (Initiative 4M-2, #13104).
// Mounted inside CRM Deal Detail (Overview tab), Contact Detail (left rail), and Project Meetings Card.
// 100% deterministic with AI off, fail-closed on role/module/error, zero wasted RPCs when 0 linked meetings,
// strict (slug, orgId, kind, targetId) scope fencing, 1-click [mm:ss] audio jump, and >= 44px phone targets.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import type { CrossMeetingLinkedSummary, RollupOrgMember } from '../lib/cross-meeting-rollup.ts';
import { formatSafeDate, resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import {
  MEETING_MEMORY_DECISIONS_LIMIT,
  MEETING_MEMORY_FILTERS,
  MEETING_MEMORY_OPEN_ACTIONS_LIMIT,
  MEETING_MEMORY_REEL_LIMIT,
  MEETING_MEMORY_VISIBLE_LIMIT,
  buildMeetingMemoryTimeline,
  canReadMeetingMemory,
  filterMeetingMemoryEntries,
  getMeetingMemoryCopy,
  resolveMeetingMemoryLocale,
  type MeetingMemoryCommitmentEntry,
  type MeetingMemoryCopy,
  type MeetingMemoryFilter,
  type MeetingMemoryMomentEntry,
  type MeetingMemorySignalKind,
  type MeetingMemoryTargetKind,
} from '../lib/meeting-memory-timeline.ts';
import * as orgModules from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
// Sensitive audited transcript quote query: matches routes/meeting-reel.tsx policy so live
// redactions and added/removed highlights appear immediately on remount and transcript quotes
// never outlive the page in the query cache.
const REEL_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
const EMPTY_MEETINGS: readonly CrossMeetingLinkedSummary[] = [];
const SCOPE_SIGNATURE_CACHE_MAX = 200;

// Bounded per-scope signature memory so unmounting Overview -> linking in Meetings tab -> returning
// within 60s staleTime still detects the new linked meeting list and refreshes secondary queries.
const lastSeenSignatureByScope = new Map<string, string>();

function recordScopeSignature(scopeKey: string, signature: string): void {
  if (!lastSeenSignatureByScope.has(scopeKey) && lastSeenSignatureByScope.size >= SCOPE_SIGNATURE_CACHE_MAX) {
    const oldestKey = lastSeenSignatureByScope.keys().next().value;
    if (oldestKey !== undefined) lastSeenSignatureByScope.delete(oldestKey);
  }
  lastSeenSignatureByScope.set(scopeKey, signature);
}

/** Clears cached per-scope linked-meeting signatures (for isolated unit tests). */
export function resetMeetingMemorySignatureCache(): void {
  lastSeenSignatureByScope.clear();
}

function subscribeSafeOrgModules(listener: () => void): () => void {
  try {
    if (typeof orgModules.subscribeOrgModules === 'function') {
      return orgModules.subscribeOrgModules(listener);
    }
  } catch {
    // Ignore missing subscribeOrgModules in minimal unit test mocks.
  }
  return () => undefined;
}

function readMeetingsModuleInstalled(): boolean {
  try {
    if (typeof orgModules.installedModules === 'function') {
      const mods = orgModules.installedModules();
      return Array.isArray(mods) && mods.includes('meetings');
    }
  } catch {
    // Fail closed when org-modules store is unavailable.
  }
  return false;
}

export interface MeetingMemoryTimelineCardProps {
  readonly slug: string;
  readonly orgId?: string | undefined;
  readonly orgRole: string | null | undefined;
  readonly orgMembers?: readonly RollupOrgMember[] | undefined;
  readonly kind: MeetingMemoryTargetKind;
  readonly targetId: string;
  /** Preloaded linked meetings (e.g. from ProjectMeetingsCard) so 0 extra link RPCs fire. */
  readonly meetings?: readonly CrossMeetingLinkedSummary[] | undefined;
  /** Render inside an existing parent card without nested Card borders. */
  readonly embedded?: boolean | undefined;
  readonly now?: Date | undefined;
}

function signalBadgeVariant(signal: MeetingMemorySignalKind): 'warning' | 'destructive' | 'brand' {
  if (signal === 'risk') return 'destructive';
  if (signal === 'pricing') return 'warning';
  return 'brand';
}

export function MeetingMemoryTimelineCard({
  slug,
  orgId = '',
  orgRole,
  orgMembers,
  kind,
  targetId,
  meetings,
  embedded = false,
  now,
}: MeetingMemoryTimelineCardProps) {
  const locale = resolveMeetingMemoryLocale(useLocale());
  const copy = getMeetingMemoryCopy(locale);
  const f = useFormat();

  const hasMeetingsModule = useSyncExternalStore(
    subscribeSafeOrgModules,
    readMeetingsModuleInstalled,
    readMeetingsModuleInstalled,
  );
  const cleanSlug = resolveLinkedMeetingsSlug(slug);
  const cleanTargetId = typeof targetId === 'string' ? targetId.trim() : '';
  const cleanOrgId = typeof orgId === 'string' ? orgId.trim() : '';
  const roleAllowed = canReadMeetingMemory(orgRole);
  const baseAllowed = hasMeetingsModule && roleAllowed && cleanSlug !== null && cleanTargetId !== '';

  const scopeKey = `${cleanSlug ?? ''}\u0000${cleanOrgId}\u0000${kind}\u0000${cleanTargetId}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [activeFilter, setActiveFilter] = useState<MeetingMemoryFilter>('all');
  const [expanded, setExpanded] = useState(false);

  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setActiveFilter('all');
    setExpanded(false);
  }

  // On deal/party, reuse exact same meetings.links.byTarget query key as LinkedMeetings.
  // On project (or whenever caller passes `meetings`), skip the link RPC completely.
  const shouldFetchLinks = baseAllowed && meetings === undefined;
  const byTargetQuery = useQuery({
    ...orpc.meetings.links.byTarget.queryOptions({
      input: { kind, targetId: cleanTargetId },
    }),
    ...READ_ONCE,
    enabled: shouldFetchLinks,
  });

  const hasByTargetData = byTargetQuery.data !== undefined;
  const linkedMeetings: readonly CrossMeetingLinkedSummary[] = useMemo(() => {
    if (!baseAllowed) return EMPTY_MEETINGS;
    if (meetings !== undefined) {
      return Array.isArray(meetings) ? meetings : EMPTY_MEETINGS;
    }
    return Array.isArray(byTargetQuery.data) ? byTargetQuery.data : EMPTY_MEETINGS;
  }, [baseAllowed, meetings, byTargetQuery.data]);

  // Zero wasted secondary RPCs when target has 0 linked meetings.
  const secondaryEnabled = baseAllowed && linkedMeetings.length > 0;

  const queryClient = useQueryClient();
  const highlightReelInput = useMemo(
    () => ({
      targetKind: kind,
      targetId: cleanTargetId,
      limit: MEETING_MEMORY_REEL_LIMIT,
    }),
    [kind, cleanTargetId],
  );

  const highlightReelQuery = useQuery({
    ...orpc.meetings.highlight.listReel.queryOptions({
      input: highlightReelInput,
    }),
    ...REEL_QUERY_POLICY,
    enabled: secondaryEnabled,
  });

  // Parity with routes/meeting-reel.tsx: a failed refetch can mean revoked access or a redaction,
  // so drop previously cached transcript quotes from QueryCache rather than only hiding them.
  const reelFailed = highlightReelQuery.isError;
  useEffect(() => {
    if (!reelFailed) return;
    const { queryKey } = orpc.meetings.highlight.listReel.queryOptions({ input: highlightReelInput });
    queryClient.getQueryCache().find({ queryKey, exact: true })?.setState({ data: undefined });
  }, [reelFailed, queryClient, highlightReelInput]);

  const openActionsInput =
    kind === 'party'
      ? { partyId: cleanTargetId, limit: MEETING_MEMORY_OPEN_ACTIONS_LIMIT }
      : kind === 'deal'
        ? { dealId: cleanTargetId, limit: MEETING_MEMORY_OPEN_ACTIONS_LIMIT }
        : { projectId: cleanTargetId, limit: MEETING_MEMORY_OPEN_ACTIONS_LIMIT };

  const openActionsQuery = useQuery({
    ...orpc.meetings.actionItems.openList.queryOptions({ input: openActionsInput }),
    ...READ_ONCE,
    enabled: secondaryEnabled,
  });

  const decisionsEnabled = secondaryEnabled && (kind === 'deal' || kind === 'project');
  const decisionsInput =
    kind === 'deal'
      ? { dealId: cleanTargetId, limit: MEETING_MEMORY_DECISIONS_LIMIT }
      : kind === 'project'
        ? { projectId: cleanTargetId, limit: MEETING_MEMORY_DECISIONS_LIMIT }
        : { limit: MEETING_MEMORY_DECISIONS_LIMIT };

  const decisionsQuery = useQuery({
    ...orpc.meetings.decisions.list.queryOptions({ input: decisionsInput }),
    ...READ_ONCE,
    enabled: decisionsEnabled,
  });

  // Immediately refresh secondary queries if linked meetings change while mounted OR across
  // tab unmount/remount (e.g. Overview -> Meetings tab link -> back to Overview within 60s).
  const linksResolved = meetings !== undefined || byTargetQuery.isSuccess;
  const meetingsSignature = useMemo(
    () =>
      linkedMeetings
        .map((m) => `${m.meetingId.trim()}:${m.decisions ?? ''}:${m.openItems ?? ''}`)
        .join('|'),
    [linkedMeetings],
  );
  const refetchRefs = useRef({
    highlightReel: highlightReelQuery.refetch,
    openActions: openActionsQuery.refetch,
    decisions: decisionsQuery.refetch,
  });
  refetchRefs.current = {
    highlightReel: highlightReelQuery.refetch,
    openActions: openActionsQuery.refetch,
    decisions: decisionsQuery.refetch,
  };

  useEffect(() => {
    if (!baseAllowed || !linksResolved) return;
    const prevSignature = lastSeenSignatureByScope.get(scopeKey);
    recordScopeSignature(scopeKey, meetingsSignature);
    if (!secondaryEnabled) return;
    if (prevSignature === undefined || prevSignature === meetingsSignature) return;
    void refetchRefs.current.highlightReel();
    void refetchRefs.current.openActions();
    if (decisionsEnabled) {
      void refetchRefs.current.decisions();
    }
  }, [baseAllowed, linksResolved, secondaryEnabled, scopeKey, meetingsSignature, decisionsEnabled]);

  const hasReelData = highlightReelQuery.data !== undefined && !highlightReelQuery.isError;
  const hasOpenData = openActionsQuery.data !== undefined;
  const hasDecisionsData = decisionsEnabled && decisionsQuery.data !== undefined;

  const model = useMemo(
    () =>
      buildMeetingMemoryTimeline({
        meetings: linkedMeetings,
        members: orgMembers,
        highlightReel: hasReelData ? highlightReelQuery.data : null,
        openActions: hasOpenData ? openActionsQuery.data : null,
        decisionsRegister: hasDecisionsData ? decisionsQuery.data : null,
        now,
      }),
    [
      linkedMeetings,
      orgMembers,
      hasReelData,
      highlightReelQuery.data,
      hasOpenData,
      openActionsQuery.data,
      hasDecisionsData,
      decisionsQuery.data,
      now,
    ],
  );

  if (!baseAllowed || cleanSlug === null) return null;

  // Fail-closed error alert with retry only when primary link lookup fails with no cached data.
  if (shouldFetchLinks && byTargetQuery.isError && !hasByTargetData) {
    const errorNode = (
      <Alert variant="destructive" role="alert" data-testid="meeting-memory-error">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span>{copy.errorLinks}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => {
              void byTargetQuery.refetch();
            }}
            data-testid="meeting-memory-retry"
          >
            {copy.retryLabel}
          </Button>
        </AlertDescription>
      </Alert>
    );
    if (embedded) {
      return (
        <section
          aria-label={copy.heading}
          className="space-y-2 rounded-lg border border-border/80 bg-muted/20 p-3"
          data-testid="meeting-memory-timeline-card"
          data-target-kind={kind}
          data-scope-key={scopeKey}
        >
          {errorNode}
        </section>
      );
    }
    return (
      <Card
        data-testid="meeting-memory-timeline-card"
        data-target-kind={kind}
        data-scope-key={scopeKey}
      >
        <CardHeader className="pb-2">
          <CardTitle role="heading" aria-level={2} className="text-sm font-semibold">
            {copy.heading}
          </CardTitle>
        </CardHeader>
        <CardContent>{errorNode}</CardContent>
      </Card>
    );
  }

  // Zero clutter on Deal Overview / Contact Detail when there are 0 linked meetings (or still loading links).
  if (linkedMeetings.length === 0) return null;

  const secondaryHardErrors = [
    highlightReelQuery.isError && !hasReelData,
    openActionsQuery.isError && !hasOpenData,
    ...(decisionsEnabled ? [decisionsQuery.isError && !hasDecisionsData] : []),
  ];
  const allSecondaryFailed = secondaryHardErrors.every(Boolean);
  const anyQueryErrored =
    (shouldFetchLinks && byTargetQuery.isError) ||
    highlightReelQuery.isError ||
    openActionsQuery.isError ||
    (decisionsEnabled && decisionsQuery.isError);
  const partialSecondaryError = !allSecondaryFailed && anyQueryErrored;

  const filteredEntries = filterMeetingMemoryEntries(model.entries, activeFilter);
  const visibleEntries = expanded
    ? filteredEntries
    : filteredEntries.slice(0, MEETING_MEMORY_VISIBLE_LIMIT);
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);

  // Align decision KPI with CrossMeetingRollup when decisions.list is capped (hasMore) or on party
  // targets where meetings.decisions.list is unavailable by contract.
  const kpiDecisionCount = decisionsEnabled
    ? model.decisionsHasMore
      ? Math.max(model.counts.decision, model.counts.linkedDecisionsCount)
      : model.counts.decision
    : Math.max(model.counts.decision, model.counts.linkedDecisionsCount);
  const showOpenKpi = hasOpenData;
  const showHighlightKpis = hasReelData;
  const showDecisionKpi = decisionsEnabled
    ? hasReelData && hasDecisionsData
    : hasReelData || model.counts.linkedDecisionsCount > 0;

  const filterCountFor = (filter: MeetingMemoryFilter): number | null => {
    if (filter === 'all') {
      const settledAny = hasReelData || hasOpenData || hasDecisionsData;
      return settledAny ? model.counts.all : null;
    }
    if (filter === 'open') return hasOpenData ? model.counts.loadedOpenCommitments : null;
    if (filter === 'pricing') return hasReelData ? model.counts.pricing : null;
    if (filter === 'risk') return hasReelData ? model.counts.risk : null;
    if (!showDecisionKpi) return null;
    // On party targets, omit pill count when linkedMeetings[].decisions exceeds highlight-derived count
    // so the pill never shows "(0)" while the KPI shows a positive published decision count.
    if (!decisionsEnabled && model.counts.linkedDecisionsCount > model.counts.decision) {
      return null;
    }
    return model.counts.decision;
  };

  const activeFilterLoading =
    activeFilter === 'open'
      ? openActionsQuery.isPending && !hasOpenData
      : activeFilter === 'pricing' || activeFilter === 'risk'
        ? highlightReelQuery.isPending && !hasReelData
        : activeFilter === 'decision'
          ? (highlightReelQuery.isPending && !hasReelData) ||
            (decisionsEnabled && decisionsQuery.isPending && !hasDecisionsData)
          : (highlightReelQuery.isPending && !hasReelData) ||
            (openActionsQuery.isPending && !hasOpenData) ||
            (decisionsEnabled && decisionsQuery.isPending && !hasDecisionsData);

  const activeFilterQueryFailed =
    activeFilter === 'open'
      ? openActionsQuery.isError
      : activeFilter === 'pricing' || activeFilter === 'risk'
        ? highlightReelQuery.isError
        : activeFilter === 'decision'
          ? highlightReelQuery.isError || (decisionsEnabled && decisionsQuery.isError)
          : partialSecondaryError;

  const showPartyDecisionsPointer =
    !decisionsEnabled &&
    model.counts.linkedDecisionsCount > 0 &&
    (activeFilter === 'decision' || activeFilter === 'all');

  const body = (
    <div className="space-y-3">
      {/* Compact KPI strip (only renders settled metrics so unloaded/failed queries never show false 0) */}
      <div className="flex flex-wrap items-center gap-1.5" data-testid="meeting-memory-kpis">
        <Badge variant="secondary" className="tabular-nums" data-testid="meeting-memory-kpi-meetings">
          {copy.kpiMeetings(model.counts.linkedMeetings)}
        </Badge>
        {showOpenKpi && (
          <Badge variant="outline" className="tabular-nums" data-testid="meeting-memory-kpi-open">
            {copy.kpiOpen(model.counts.openCommitments)}
          </Badge>
        )}
        {showOpenKpi && model.counts.overdueCommitments > 0 && (
          <Badge variant="destructive" className="tabular-nums" data-testid="meeting-memory-kpi-overdue">
            {copy.kpiOverdue(model.counts.overdueCommitments)}
          </Badge>
        )}
        {showHighlightKpis && (
          <Badge variant="warning" className="tabular-nums" data-testid="meeting-memory-kpi-pricing">
            {copy.kpiSignal.pricing(model.counts.pricing)}
          </Badge>
        )}
        {showHighlightKpis && (
          <Badge variant="destructive" className="tabular-nums" data-testid="meeting-memory-kpi-risk">
            {copy.kpiSignal.risk(model.counts.risk)}
          </Badge>
        )}
        {showDecisionKpi && (
          <Badge variant="brand" className="tabular-nums" data-testid="meeting-memory-kpi-decision">
            {copy.kpiSignal.decision(kpiDecisionCount)}
          </Badge>
        )}
      </div>

      {/* Accessible filter pills (>= 44px on phone via PHONE_TARGET) */}
      <div
        role="group"
        aria-label={copy.filterGroupLabel}
        className="flex flex-wrap items-center gap-1.5"
        data-testid="meeting-memory-filters"
      >
        {MEETING_MEMORY_FILTERS.map((filter) => {
          const pressed = activeFilter === filter;
          const count = filterCountFor(filter);
          return (
            <Button
              key={filter}
              type="button"
              size="sm"
              variant={pressed ? 'default' : 'outline'}
              aria-pressed={pressed}
              className={`tabular-nums ${PHONE_TARGET}`}
              onClick={() => {
                setActiveFilter(filter);
                setExpanded(false);
              }}
              data-testid={`meeting-memory-filter-${filter}`}
            >
              {count !== null ? `${copy.filters[filter]} (${count})` : copy.filters[filter]}
            </Button>
          );
        })}
      </div>

      {/* Timeline list / loading / fail-closed error states */}
      {allSecondaryFailed ? (
        <Alert variant="destructive" role="alert" data-testid="meeting-memory-error">
          <AlertDescription className="text-xs">{copy.errorFull}</AlertDescription>
        </Alert>
      ) : visibleEntries.length === 0 && activeFilterLoading ? (
        <p
          role="status"
          aria-live="polite"
          className="text-xs text-muted-foreground"
          data-testid="meeting-memory-loading"
        >
          {copy.loading}
        </p>
      ) : visibleEntries.length === 0 ? (
        activeFilterQueryFailed ? null : (
          <p className="text-xs text-muted-foreground" data-testid="meeting-memory-empty">
            {showPartyDecisionsPointer
              ? copy.linkedDecisionsPointer(model.counts.linkedDecisionsCount)
              : activeFilter === 'all'
                ? copy.emptyAll
                : copy.emptyFilter[activeFilter]}
          </p>
        )
      ) : (
        <ul className="space-y-2" data-testid="meeting-memory-list">
          {visibleEntries.map((entry) =>
            entry.entryKind === 'moment' ? (
              <MomentTimelineRow
                key={entry.id}
                entry={entry}
                slug={cleanSlug}
                copy={copy}
                formatDate={f.date}
              />
            ) : (
              <CommitmentTimelineRow
                key={entry.id}
                entry={entry}
                slug={cleanSlug}
                copy={copy}
                formatDate={f.date}
              />
            ),
          )}
        </ul>
      )}

      {model.highlightReelTruncated &&
        (activeFilter === 'all' || activeFilter === 'pricing' || activeFilter === 'risk' || activeFilter === 'decision') && (
          <p className="text-xs text-muted-foreground" data-testid="meeting-memory-truncated-notice">
            {copy.truncatedNotice}
          </p>
        )}

      {model.decisionsHasMore &&
        (activeFilter === 'all' || activeFilter === 'decision') && (
          <p className="text-xs text-muted-foreground" data-testid="meeting-memory-decisions-truncated-notice">
            {copy.decisionsTruncatedNotice}
          </p>
        )}

      {model.openActionsHasMore &&
        (activeFilter === 'all' || activeFilter === 'open') && (
          <p className="text-xs text-muted-foreground" data-testid="meeting-memory-open-truncated-notice">
            {copy.openActionsTruncatedNotice}
          </p>
        )}

      {partialSecondaryError && (
        <Alert variant="default" role="status" data-testid="meeting-memory-partial-error">
          <AlertDescription className="text-xs text-muted-foreground">{copy.errorPartial}</AlertDescription>
        </Alert>
      )}

      {(remainingCount > 0 || (expanded && filteredEntries.length > MEETING_MEMORY_VISIBLE_LIMIT)) && (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="meeting-memory-toggle-expand"
          >
            {expanded ? copy.showLess : copy.showMore(remainingCount)}
          </Button>
        </div>
      )}

      {/* Footer: latest 3 linked meetings + Highlight Reel link */}
      <footer
        className="space-y-1.5 border-t border-border/70 pt-2.5 text-xs"
        data-testid="meeting-memory-footer"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-muted-foreground">{copy.footerMeetingsLabel}</span>
          <Link
            to="/$slug/meetings/reel"
            params={{ slug: cleanSlug }}
            search={{ targetKind: kind, targetId: cleanTargetId }}
            className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
            data-testid="meeting-memory-reel-link"
          >
            {copy.openReelLabel}
          </Link>
        </div>
        {model.latestMeetings.length > 0 && (
          <ul className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="meeting-memory-latest-meetings">
            {model.latestMeetings.map((m) => {
              const title = m.title !== '' ? m.title : copy.untitledMeeting;
              const dateLabel = formatSafeDate(m.startedAt, f.date);
              return (
                <li key={m.meetingId} className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                  <Link
                    to="/$slug/meetings/$id"
                    params={{ slug: cleanSlug, id: m.meetingId }}
                    className={`min-w-0 font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                    data-testid="meeting-memory-latest-meeting-link"
                  >
                    <span className="block truncate">{title}</span>
                  </Link>
                  {dateLabel !== null && (
                    <span className="shrink-0 tabular-nums text-muted-foreground">{dateLabel}</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </footer>
    </div>
  );

  if (embedded) {
    return (
      <section
        aria-label={copy.heading}
        className="space-y-2.5 rounded-lg border border-border/80 bg-muted/20 p-3"
        data-testid="meeting-memory-timeline-card"
        data-target-kind={kind}
        data-scope-key={scopeKey}
      >
        <h3 className="text-xs font-semibold text-foreground">{copy.heading}</h3>
        {body}
      </section>
    );
  }

  return (
    <Card
      data-testid="meeting-memory-timeline-card"
      data-target-kind={kind}
      data-scope-key={scopeKey}
    >
      <CardHeader className="pb-2">
        <CardTitle role="heading" aria-level={2} className="text-sm font-semibold">
          {copy.heading}
        </CardTitle>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}

function MomentTimelineRow({
  entry,
  slug,
  copy,
  formatDate,
}: {
  readonly entry: MeetingMemoryMomentEntry;
  readonly slug: string;
  readonly copy: MeetingMemoryCopy;
  readonly formatDate: (value: string) => string;
}) {
  const meetingTitle = entry.meetingTitle !== '' ? entry.meetingTitle : copy.untitledMeeting;
  const dateLabel = formatSafeDate(entry.occurredAt ?? entry.occurredDay, formatDate);

  return (
    <li
      className="space-y-1.5 rounded-md border border-border/70 bg-background px-2.5 py-2 text-xs"
      data-testid={`meeting-memory-item-${entry.signal}`}
      data-entry-source={entry.source}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={signalBadgeVariant(entry.signal)} data-testid="meeting-memory-signal-badge">
              {copy.signalBadge[entry.signal]}
            </Badge>
            {entry.speakerLabel !== null && (
              <span className="min-w-0 truncate font-medium text-foreground" data-testid="meeting-memory-speaker">
                {entry.speakerLabel}
              </span>
            )}
          </div>
          <p className="min-w-0 break-words text-sm text-foreground" data-testid="meeting-memory-excerpt">
            {entry.excerpt}
          </p>
        </div>

        {entry.highlightId !== null && entry.startSeconds !== null && entry.timestampLabel !== null ? (
          <Link
            to="/$slug/meetings/$id"
            params={{ slug, id: entry.meetingId }}
            search={{ t: entry.startSeconds, hl: entry.highlightId }}
            aria-label={copy.jumpTimestampAria(entry.timestampLabel, meetingTitle)}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: `shrink-0 font-mono tabular-nums ${PHONE_TARGET}`,
            })}
            data-testid="meeting-memory-timestamp-link"
          >
            [{entry.timestampLabel}]
          </Link>
        ) : (
          <Link
            to="/$slug/meetings/$id"
            params={{ slug, id: entry.meetingId }}
            search={{ tab: 'summary' }}
            aria-label={copy.jumpSummaryAria(meetingTitle)}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: `shrink-0 ${PHONE_TARGET}`,
            })}
            data-testid="meeting-memory-summary-link"
          >
            {copy.jumpSummaryLabel}
          </Link>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium text-foreground/90" data-testid="meeting-memory-meeting-title">
          {meetingTitle}
        </span>
        {dateLabel !== null && (
          <span className="shrink-0 tabular-nums" data-testid="meeting-memory-meeting-date">
            {dateLabel}
          </span>
        )}
      </div>
    </li>
  );
}

function CommitmentTimelineRow({
  entry,
  slug,
  copy,
  formatDate,
}: {
  readonly entry: MeetingMemoryCommitmentEntry;
  readonly slug: string;
  readonly copy: MeetingMemoryCopy;
  readonly formatDate: (value: string) => string;
}) {
  const meetingTitle = entry.meetingTitle !== '' ? entry.meetingTitle : copy.untitledMeeting;
  const dueDateLabel =
    entry.dueDate !== null ? (formatSafeDate(entry.dueDate, formatDate) ?? entry.dueDate) : entry.dueLabel;

  return (
    <li
      className="space-y-1.5 rounded-md border border-border/70 bg-background px-2.5 py-2 text-xs"
      data-testid="meeting-memory-item-open"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{copy.commitmentBadge}</Badge>
            {entry.overdue && (
              <Badge variant="destructive" data-testid="meeting-memory-item-overdue">
                {copy.overdueBadge}
              </Badge>
            )}
            {entry.taskHidden ? (
              <Badge variant="outline">{copy.taskHiddenBadge}</Badge>
            ) : !entry.assigned ? (
              <Badge variant="outline">{copy.unassignedBadge}</Badge>
            ) : null}
          </div>
          <p className="min-w-0 break-words text-sm font-medium text-foreground" data-testid="meeting-memory-commitment-text">
            {entry.text}
          </p>
        </div>

        <Link
          to="/$slug/meetings/$id"
          params={{ slug, id: entry.meetingId }}
          search={{ tab: 'summary' }}
          aria-label={copy.jumpSummaryAria(meetingTitle)}
          className={buttonVariants({
            variant: 'outline',
            size: 'sm',
            className: `shrink-0 ${PHONE_TARGET}`,
          })}
          data-testid="meeting-memory-commitment-link"
        >
          {copy.jumpSummaryLabel}
        </Link>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        {entry.owner !== null && (
          <span data-testid="meeting-memory-commitment-owner">
            {copy.ownerPrefix} {entry.owner}
          </span>
        )}
        {dueDateLabel !== null && (
          <span
            className={entry.overdue ? 'font-medium text-destructive tabular-nums' : 'tabular-nums'}
            data-testid="meeting-memory-commitment-due"
          >
            {copy.duePrefix} {dueDateLabel}
          </span>
        )}
        <span className="min-w-0 truncate">{meetingTitle}</span>
      </div>
    </li>
  );
}
