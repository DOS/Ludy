// SPDX-License-Identifier: AGPL-3.0-only
// Compact Cross-Meeting Synthesis Rollup mounted inside Contact, Deal, and Project meeting cards (#12686).
// 100% deterministic (works with AI off, zero LLM calls, zero new RPCs, zero migrations).
// Enforces ADR-0047 published-only boundaries, writable role / archived-project gating, org/target scope fencing,
// fail-closed error handling, 44px mobile touch targets, and accessible WAI-ARIA tab semantics.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { useLocale } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import {
  CROSS_MEETING_DECISIONS_FETCH_LIMIT,
  CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT,
  CROSS_MEETING_TABS,
  CROSS_MEETING_VISIBLE_LIMIT,
  buildFollowUpRecordSearch,
  canReadCrossMeetingRollup,
  canRecordFollowUpMeeting,
  getCrossMeetingRollupCopy,
  pickNewestLinkedMeeting,
  resolveCrossMeetingRollupLocale,
  selectRollupTabEntries,
  synthesizeCrossMeetingRollup,
  type CrossMeetingLinkedSummary,
  type CrossMeetingRollupTab,
  type CrossMeetingTargetKind,
  type CrossMeetingTimelineEntry,
  type RollupOrgMember,
} from '../lib/cross-meeting-rollup.ts';
import { formatSafeDate, resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import { installedModules, subscribeOrgModules } from '../lib/org-modules.ts';
import { COMPILATION_MEETINGS_CAP } from '../lib/meeting-compilation-export.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { MeetingCompilationExportDialog } from './meeting-compilation-export-dialog.tsx';

// Keep refetchOnWindowFocus off for sensitive audited reads while refreshing within 60s across navigations.
const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const isMeetingsModuleInstalled = (): boolean => installedModules().includes('meetings');

export interface CrossMeetingRollupProps {
  readonly slug: string;
  readonly orgId?: string | undefined;
  readonly orgRole: string | null | undefined;
  readonly orgMembers?: readonly RollupOrgMember[] | undefined;
  readonly kind: CrossMeetingTargetKind;
  readonly targetId: string;
  readonly partyId?: string | undefined;
  readonly projectName?: string | undefined;
  readonly canRecordNew?: boolean | undefined;
  readonly meetings: readonly CrossMeetingLinkedSummary[];
  readonly now?: Date | undefined;
}

export function CrossMeetingRollup({
  slug,
  orgId = '',
  orgRole,
  orgMembers,
  kind,
  targetId,
  partyId,
  projectName,
  canRecordNew = true,
  meetings,
  now,
}: CrossMeetingRollupProps) {
  const locale = resolveCrossMeetingRollupLocale(useLocale());
  const copy = getCrossMeetingRollupCopy(locale);
  const f = useFormat();
  const baseId = useId();
  const tabRefs = useRef<Partial<Record<CrossMeetingRollupTab, HTMLButtonElement | null>>>({});

  const cleanSlug = resolveLinkedMeetingsSlug(slug);
  const cleanTargetId = typeof targetId === 'string' ? targetId.trim() : '';
  const cleanOrgId = typeof orgId === 'string' ? orgId.trim() : '';
  const hasMeetingsModule = useSyncExternalStore(
    subscribeOrgModules,
    isMeetingsModuleInstalled,
    isMeetingsModuleInstalled,
  );
  const roleAllowed = canReadCrossMeetingRollup(orgRole);
  const enabled =
    hasMeetingsModule &&
    cleanSlug !== null &&
    cleanTargetId !== '' &&
    roleAllowed &&
    meetings.length > 0;

  const scopeKey = `${cleanSlug ?? ''}\u0000${cleanOrgId}\u0000${kind}\u0000${cleanTargetId}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [activeTab, setActiveTab] = useState<CrossMeetingRollupTab>('all');

  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setActiveTab('all');
  }

  const newestMeeting = useMemo(() => pickNewestLinkedMeeting(meetings), [meetings]);
  const newestMeetingId = newestMeeting?.meetingId.trim() ?? '';

  const openActionsInput =
    kind === 'party'
      ? { partyId: cleanTargetId, limit: CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT }
      : kind === 'deal'
        ? { dealId: cleanTargetId, limit: CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT }
        : { projectId: cleanTargetId, limit: CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT };

  const openActionsQuery = useQuery({
    ...orpc.meetings.actionItems.openList.queryOptions({ input: openActionsInput }),
    ...READ_ONCE,
    enabled,
  });

  const registerEnabled = enabled && (kind === 'deal' || kind === 'project');
  const decisionsInput =
    kind === 'deal'
      ? { dealId: cleanTargetId, limit: CROSS_MEETING_DECISIONS_FETCH_LIMIT }
      : kind === 'project'
        ? { projectId: cleanTargetId, limit: CROSS_MEETING_DECISIONS_FETCH_LIMIT }
        : { limit: CROSS_MEETING_DECISIONS_FETCH_LIMIT };

  const decisionsQuery = useQuery({
    ...orpc.meetings.decisions.list.queryOptions({ input: decisionsInput }),
    ...READ_ONCE,
    enabled: registerEnabled,
  });

  const partyDecisionsEnabled = enabled && kind === 'party' && newestMeetingId !== '';
  const contextHistoryQuery = useQuery({
    ...orpc.meetings.series.contextHistory.queryOptions({ input: { meetingId: newestMeetingId } }),
    ...READ_ONCE,
    enabled: partyDecisionsEnabled,
  });

  const newestResultsQuery = useQuery({
    ...orpc.meetings.results.get.queryOptions({ input: { meetingId: newestMeetingId } }),
    ...READ_ONCE,
    enabled: partyDecisionsEnabled,
  });

  // When meetings are linked or unlinked in the parent card while this rollup stays mounted,
  // immediately refresh active synthesis queries so open commitments and decisions never stay stale.
  const meetingsSignature = useMemo(
    () =>
      meetings
        .map((m) => `${m.meetingId.trim()}:${m.decisions ?? ''}:${m.openItems ?? ''}`)
        .join('|'),
    [meetings],
  );
  const prevRefreshRef = useRef<{ scopeKey: string; signature: string; newestMeetingId: string }>({
    scopeKey,
    signature: meetingsSignature,
    newestMeetingId,
  });
  const refetchRefs = useRef({
    openActions: openActionsQuery.refetch,
    decisions: decisionsQuery.refetch,
    contextHistory: contextHistoryQuery.refetch,
    newestResults: newestResultsQuery.refetch,
  });
  refetchRefs.current = {
    openActions: openActionsQuery.refetch,
    decisions: decisionsQuery.refetch,
    contextHistory: contextHistoryQuery.refetch,
    newestResults: newestResultsQuery.refetch,
  };

  useEffect(() => {
    const prev = prevRefreshRef.current;
    prevRefreshRef.current = { scopeKey, signature: meetingsSignature, newestMeetingId };
    if (!enabled) return;
    if (prev.scopeKey !== scopeKey || prev.signature === meetingsSignature) return;
    void refetchRefs.current.openActions();
    if (registerEnabled) {
      void refetchRefs.current.decisions();
    }
    // If newestMeetingId changed, TanStack Query fetches the new queryKey automatically;
    // when newestMeetingId is unchanged (e.g. an older meeting was linked), refetch explicitly.
    if (partyDecisionsEnabled && prev.newestMeetingId === newestMeetingId) {
      void refetchRefs.current.contextHistory();
      void refetchRefs.current.newestResults();
    }
  }, [enabled, scopeKey, meetingsSignature, newestMeetingId, registerEnabled, partyDecisionsEnabled]);

  const rollup = useMemo(
    () =>
      synthesizeCrossMeetingRollup({
        kind,
        targetId: cleanTargetId,
        meetings,
        members: orgMembers,
        openActions: openActionsQuery.isSuccess ? openActionsQuery.data : null,
        decisionsRegister: registerEnabled && decisionsQuery.isSuccess ? decisionsQuery.data : null,
        partyContextHistory: partyDecisionsEnabled && contextHistoryQuery.isSuccess ? contextHistoryQuery.data : null,
        newestMeetingResults: partyDecisionsEnabled && newestResultsQuery.isSuccess ? newestResultsQuery.data : null,
        now,
      }),
    [
      kind,
      cleanTargetId,
      meetings,
      orgMembers,
      openActionsQuery.isSuccess,
      openActionsQuery.data,
      registerEnabled,
      decisionsQuery.isSuccess,
      decisionsQuery.data,
      partyDecisionsEnabled,
      contextHistoryQuery.isSuccess,
      contextHistoryQuery.data,
      newestResultsQuery.isSuccess,
      newestResultsQuery.data,
      now,
    ],
  );

  if (!enabled || cleanSlug === null) return null;

  // Fail closed until at least one synthesis query has resolved with data (also handles all-error states
  // and synchronous SSR/deployments without flashing empty or duplicate summary chips).
  const hasAnySuccess =
    openActionsQuery.isSuccess ||
    (registerEnabled && decisionsQuery.isSuccess) ||
    (partyDecisionsEnabled && (contextHistoryQuery.isSuccess || newestResultsQuery.isSuccess));

  if (!hasAnySuccess) return null;

  const actionsFailed = openActionsQuery.isError;
  const decisionsFailed =
    (registerEnabled && decisionsQuery.isError) ||
    (partyDecisionsEnabled && contextHistoryQuery.isError && newestResultsQuery.isError);
  const partialError =
    actionsFailed ||
    (registerEnabled && decisionsQuery.isError) ||
    (partyDecisionsEnabled && (contextHistoryQuery.isError || newestResultsQuery.isError));
  const activeTabQueryFailed =
    activeTab === 'actions'
      ? actionsFailed
      : activeTab === 'decisions'
        ? decisionsFailed
        : actionsFailed || decisionsFailed;

  const isLoading =
    openActionsQuery.isLoading ||
    (registerEnabled && decisionsQuery.isLoading) ||
    (partyDecisionsEnabled && (contextHistoryQuery.isLoading || newestResultsQuery.isLoading));

  const showRecordCta = canRecordFollowUpMeeting(orgRole, canRecordNew);
  const recordSearch = showRecordCta
    ? buildFollowUpRecordSearch({
        kind,
        targetId: cleanTargetId,
        partyId,
        projectName,
      })
    : null;

  const tabSelection = selectRollupTabEntries(rollup, activeTab, CROSS_MEETING_VISIBLE_LIMIT);
  const { metrics } = rollup;

  const tabCountFor = (tab: CrossMeetingRollupTab): number => {
    if (tab === 'actions') return metrics.totalOpen;
    if (tab === 'decisions') return metrics.publishedDecisionsCount;
    return metrics.totalOpen + metrics.publishedDecisionsCount;
  };

  const tabIdFor = (tab: CrossMeetingRollupTab): string => `${baseId}-tab-${tab}`;
  const panelId = `${baseId}-panel`;

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % CROSS_MEETING_TABS.length;
    else if (e.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + CROSS_MEETING_TABS.length) % CROSS_MEETING_TABS.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = CROSS_MEETING_TABS.length - 1;
    if (nextIndex === null) return;
    e.preventDefault();
    const nextTab = CROSS_MEETING_TABS[nextIndex]!;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const stalledMessage =
    metrics.stalledReason === 'both'
      ? copy.stalledReasonBoth(metrics.overdueCount, metrics.daysSinceNewestMeeting ?? 0)
      : metrics.stalledReason === 'overdue'
        ? copy.stalledReasonOverdue(metrics.overdueCount)
        : metrics.stalledReason === 'stale_open'
          ? copy.stalledReasonStale(metrics.daysSinceNewestMeeting ?? 0, metrics.totalOpen)
          : null;

  return (
    <section
      aria-label={copy.heading}
      className="space-y-2.5 rounded-lg border border-border/80 bg-muted/20 p-3"
      data-testid="cross-meeting-rollup"
      data-target-kind={kind}
      data-scope-key={scopeKey}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" data-testid="cross-meeting-rollup-kpis">
          <span className="text-xs font-semibold text-foreground">{copy.heading}</span>
          <Badge variant="secondary" className="tabular-nums" data-testid="cross-meeting-kpi-meetings">
            {copy.kpiMeetings(metrics.linkedMeetingsCount, metrics.linkedMeetingsCapped)}
          </Badge>
          <Badge variant="outline" className="tabular-nums" data-testid="cross-meeting-kpi-decisions">
            {copy.kpiDecisions(metrics.publishedDecisionsCount)}
          </Badge>
          <Badge variant="outline" className="tabular-nums" data-testid="cross-meeting-kpi-open">
            {copy.kpiOpenActions(metrics.totalOpen)}
          </Badge>
          {metrics.overdueCount > 0 && (
            <Badge variant="destructive" className="tabular-nums" data-testid="cross-meeting-kpi-overdue">
              {copy.kpiOverdue(metrics.overdueCount)}
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <MeetingCompilationExportDialog
            slug={cleanSlug}
            orgId={cleanOrgId}
            orgRole={orgRole}
            orgMembers={orgMembers}
            scope={{ kind, targetId: cleanTargetId, targetName: projectName }}
            meetings={kind === 'project' && meetings.length >= COMPILATION_MEETINGS_CAP ? undefined : meetings}
            now={now}
            buttonVariant="outline"
            buttonSize="sm"
            testId="cross-meeting-export-trigger"
          />
          {showRecordCta && recordSearch !== null && (
            <Link
              to="/$slug/meetings/record"
              params={{ slug: cleanSlug }}
              search={recordSearch}
              className={buttonVariants({ variant: 'default', size: 'sm', className: PHONE_TARGET })}
              data-testid="cross-meeting-record-followup"
            >
              {copy.recordFollowUp}
            </Link>
          )}
        </div>
      </div>

      {metrics.isStalled && stalledMessage !== null && (
        <Alert
          variant={metrics.overdueCount > 0 ? 'destructive' : 'default'}
          role={metrics.overdueCount > 0 ? 'alert' : 'status'}
          className={
            metrics.overdueCount > 0
              ? 'border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground'
              : 'border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground'
          }
          data-testid="cross-meeting-stalled-risk"
          data-stalled-reason={metrics.stalledReason ?? ''}
        >
          <AlertDescription className="flex flex-wrap items-center gap-2 text-foreground">
            <Badge variant={metrics.overdueCount > 0 ? 'destructive' : 'warning'} data-testid="cross-meeting-stalled-badge">
              {copy.stalledBadge}
            </Badge>
            <span>{stalledMessage}</span>
          </AlertDescription>
        </Alert>
      )}

      <div
        role="tablist"
        aria-label={copy.tabListLabel}
        className="flex flex-wrap items-center gap-1.5"
        data-testid="cross-meeting-rollup-tabs"
      >
        {CROSS_MEETING_TABS.map((tab, index) => {
          const selected = activeTab === tab;
          return (
            <Button
              key={tab}
              ref={(el) => {
                tabRefs.current[tab] = el;
              }}
              id={tabIdFor(tab)}
              type="button"
              role="tab"
              size="sm"
              variant={selected ? 'default' : 'outline'}
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              className={`tabular-nums ${PHONE_TARGET}`}
              onClick={() => setActiveTab(tab)}
              onKeyDown={(e) => handleTabKeyDown(e, index)}
              data-testid={`cross-meeting-tab-${tab}`}
            >
              {copy.tabs[tab]} ({tabCountFor(tab)})
            </Button>
          );
        })}
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={tabIdFor(activeTab)}
        aria-busy={isLoading ? true : undefined}
        className="space-y-2"
        data-testid="cross-meeting-rollup-panel"
      >
        {isLoading && tabSelection.visible.length === 0 ? (
          <p
            role="status"
            aria-live="polite"
            className="text-xs text-muted-foreground"
            data-testid="cross-meeting-rollup-loading"
          >
            {copy.loading}
          </p>
        ) : tabSelection.visible.length === 0 ? (
          activeTabQueryFailed ? (
            <p
              role="status"
              aria-live="polite"
              className="text-xs text-muted-foreground"
              data-testid="cross-meeting-rollup-partial"
            >
              {copy.partialNotice}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="cross-meeting-rollup-empty">
              {(activeTab === 'decisions' || activeTab === 'all') && metrics.publishedDecisionsCount > 0
                ? copy.decisionsOutsideWindowNotice(metrics.publishedDecisionsCount)
                : copy.emptyTab[activeTab]}
            </p>
          )
        ) : (
          <ul className="space-y-1.5" data-testid="cross-meeting-rollup-list">
            {tabSelection.visible.map((entry) => (
              <RollupTimelineRow
                key={`${entry.kind}:${entry.id}`}
                entry={entry}
                slug={cleanSlug}
                copy={copy}
                formatDate={f.date}
              />
            ))}
          </ul>
        )}

        {partialError && !(tabSelection.visible.length === 0 && activeTabQueryFailed) && (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="cross-meeting-rollup-partial">
            {copy.partialNotice}
          </p>
        )}

        {(tabSelection.hasMore || tabSelection.visible.length > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
            {tabSelection.hasMore ? (
              <span className="tabular-nums" data-testid="cross-meeting-rollup-showing">
                {copy.showingCount(tabSelection.visible.length, tabSelection.totalCount)}
              </span>
            ) : (
              <span />
            )}
            <Link
              to="/$slug/meetings"
              params={{ slug: cleanSlug }}
              className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
              data-testid="cross-meeting-view-all"
            >
              {copy.viewAllLink}
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}

function RollupTimelineRow({
  entry,
  slug,
  copy,
  formatDate,
}: {
  readonly entry: CrossMeetingTimelineEntry;
  readonly slug: string;
  readonly copy: ReturnType<typeof getCrossMeetingRollupCopy>;
  readonly formatDate: (value: string) => string;
}) {
  const heldDateLabel = formatSafeDate(entry.heldAt ?? entry.heldDay, formatDate);
  const dueDateLabel =
    entry.kind === 'action' && entry.dueDate !== null
      ? (formatSafeDate(entry.dueDate, formatDate) ?? entry.dueDate)
      : entry.kind === 'action'
        ? entry.dueLabel
        : null;

  return (
    <li
      className="space-y-1 rounded-md border border-border/70 bg-background px-2.5 py-2 text-xs"
      data-testid={`cross-meeting-item-${entry.kind}`}
      data-meeting-id={entry.meetingId}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">
          {entry.text}
        </p>
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={entry.kind === 'action' ? 'brand' : 'secondary'}>
            {entry.kind === 'action' ? copy.itemKindAction : copy.itemKindDecision}
          </Badge>
          {entry.kind === 'action' && entry.overdue && (
            <Badge variant="destructive" data-testid="cross-meeting-item-overdue">
              {copy.overdueBadge}
            </Badge>
          )}
          {entry.kind === 'action' && entry.taskHidden ? (
            <Badge variant="outline" data-testid="cross-meeting-item-task-hidden">
              {copy.taskHiddenBadge}
            </Badge>
          ) : entry.kind === 'action' && entry.taskStatus !== null ? (
            <Badge variant="outline" data-testid="cross-meeting-item-task-status">
              {copy.taskStatus[entry.taskStatus]}
            </Badge>
          ) : entry.kind === 'action' && !entry.assigned ? (
            <Badge variant="outline" data-testid="cross-meeting-item-unassigned">
              {copy.unassignedBadge}
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {entry.kind === 'action' && entry.owner !== null && (
          <span data-testid="cross-meeting-item-owner">
            {copy.ownerPrefix} {entry.owner}
          </span>
        )}
        {entry.kind === 'action' && dueDateLabel !== null && (
          <span className={entry.overdue ? 'font-medium text-destructive' : undefined} data-testid="cross-meeting-item-due">
            {copy.duePrefix} {dueDateLabel}
          </span>
        )}
        <span className="inline-flex flex-wrap items-center gap-1">
          <span>{copy.sourceMeetingPrefix}</span>
          <Link
            to="/$slug/meetings/$id"
            params={{ slug, id: entry.meetingId }}
            aria-label={
              entry.meetingTitle !== ''
                ? `${copy.openMeetingAriaPrefix}: ${entry.meetingTitle}`
                : copy.openMeetingAriaPrefix
            }
            className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
            data-testid="cross-meeting-source-link"
          >
            {entry.meetingTitle !== '' ? entry.meetingTitle : entry.meetingId}
          </Link>
        </span>
        {heldDateLabel !== null && (
          <span className="tabular-nums" data-testid="cross-meeting-item-date">
            {heldDateLabel}
          </span>
        )}
      </div>
    </li>
  );
}
