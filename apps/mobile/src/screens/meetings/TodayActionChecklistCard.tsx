// SPDX-License-Identifier: AGPL-3.0-only
// Mobile "Today Meetings & Action Checklist" card mounted in MeetingsListScreen
// (Initiative 4J-3, issue #12888). Shows up to 3 compact today meetings with inline carryover
// pills and 1-tap brief/record/open controls alongside top 5 post-meeting action items with
// quick filters (Mine / Overdue / All), 1-tap Complete/Reopen or Create Task, offline read-only
// badge, 48px touch targets (>= 44px), strict Vy-only compliance, and full AI-off parity.

import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import type {
  MeetingsTodayFacts,
  OpenActionItemRow,
  UpcomingAgendaEvent,
} from './model.ts';
import {
  applyOptimisticTaskStatus,
  buildTodayChecklistMeetings,
  computeLiveOpenActionsOverdueCount,
  countTodayChecklistBadges,
  filterTodayChecklistRows,
  formatChecklistDueLabel,
  getTodayChecklistCopy,
  isActionRowOptimisticallyDone,
  TODAY_CHECKLIST_ITEMS_MAX,
  TODAY_CHECKLIST_MEETINGS_MAX,
  type AcceptedTaskRecord,
  type MobileActionTaskToggleStatus,
  type OptimisticTaskStatusMap,
  type TodayChecklistQuickFilter,
} from './today-checklist-model.ts';

export interface TodayActionChecklistCardProps {
  today: MeetingsTodayFacts | null;
  openActions: readonly OpenActionItemRow[];
  fetchedOpenActions?: readonly OpenActionItemRow[];
  mineOpenActions?: readonly OpenActionItemRow[] | null;
  fetchedMineOpenActions?: readonly OpenActionItemRow[] | null;
  mineTotalOpenCount?: number | null;
  mineLoading?: boolean;
  totalOpenCount?: number | null;
  serverOverdueCount?: number | null;
  hasMoreOpenActions?: boolean;
  quickFilter?: TodayChecklistQuickFilter;
  onQuickFilterChange?: (next: TodayChecklistQuickFilter) => void;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  isOffline: boolean;
  isBlocked: boolean;
  isRecordingActive: boolean;
  pendingAgendaIds?: ReadonlySet<string>;
  nowMs?: number;
  optimisticStatuses: OptimisticTaskStatusMap;
  acceptedMap?: Readonly<Record<string, AcceptedTaskRecord | boolean>>;
  busyItemId: string | null;
  busyMode?: 'toggle' | 'accept' | null;
  feedbackByItemId?: Readonly<Record<string, { tone: 'info' | 'danger'; text: string }>>;
  bannerFeedback?: { tone: 'info' | 'danger'; text: string } | null;
  canOpenActionsTab: boolean;
  joiningAgendaId?: string | null;
  onJoinMeeting?: (agendaId: string, joinUrl: string) => void;
  onOpenMeeting: (meetingId: string) => void;
  onRecordEvent: (event: UpcomingAgendaEvent) => void;
  onOpenBrief: (event: UpcomingAgendaEvent) => void;
  onToggleTaskStatus: (row: OpenActionItemRow, nextStatus: MobileActionTaskToggleStatus) => void;
  onAcceptCleanItem: (row: OpenActionItemRow) => void;
  onViewAllActions: () => void;
}

export function TodayActionChecklistCard(props: TodayActionChecklistCardProps) {
  const {
    today,
    openActions,
    fetchedOpenActions,
    mineOpenActions = null,
    fetchedMineOpenActions = null,
    mineTotalOpenCount = null,
    mineLoading = false,
    totalOpenCount = null,
    serverOverdueCount = null,
    hasMoreOpenActions = false,
    quickFilter: controlledQuickFilter,
    onQuickFilterChange,
    role,
    userId,
    locale,
    isOffline,
    isBlocked,
    isRecordingActive,
    pendingAgendaIds,
    nowMs,
    optimisticStatuses,
    acceptedMap,
    busyItemId,
    busyMode = null,
    feedbackByItemId,
    bannerFeedback = null,
    canOpenActionsTab,
    joiningAgendaId = null,
    onJoinMeeting,
    onOpenMeeting,
    onRecordEvent,
    onOpenBrief,
    onToggleTaskStatus,
    onAcceptCleanItem,
    onViewAllActions,
  } = props;

  const palette = usePalette();
  const copy = useMemo(() => getTodayChecklistCopy(locale), [locale]);
  const [internalQuickFilter, setInternalQuickFilter] = useState<TodayChecklistQuickFilter>('all');
  const quickFilter = controlledQuickFilter ?? internalQuickFilter;
  const setQuickFilter = (next: TodayChecklistQuickFilter) => {
    setInternalQuickFilter(next);
    onQuickFilterChange?.(next);
  };
  const [expandedTodayMeetings, setExpandedTodayMeetings] = useState(false);

  const todayBundle = useMemo(
    () =>
      buildTodayChecklistMeetings({
        today,
        pendingAgendaIds,
        isOffline,
        isBlocked,
        isRecordingActive,
        role,
        nowMs,
        limit: expandedTodayMeetings ? null : TODAY_CHECKLIST_MEETINGS_MAX,
      }),
    [
      today,
      pendingAgendaIds,
      isOffline,
      isBlocked,
      isRecordingActive,
      role,
      nowMs,
      expandedTodayMeetings,
    ],
  );

  const normalizedActions = useMemo(
    () =>
      applyOptimisticTaskStatus(openActions, {
        optimisticMap: optimisticStatuses,
        acceptedMap: acceptedMap ?? null,
      }),
    [openActions, optimisticStatuses, acceptedMap],
  );

  const normalizedMineActions = useMemo(
    () =>
      mineOpenActions
        ? applyOptimisticTaskStatus(mineOpenActions, {
            optimisticMap: optimisticStatuses,
            acceptedMap: acceptedMap ?? null,
          })
        : null,
    [mineOpenActions, optimisticStatuses, acceptedMap],
  );

  const filterCounts = useMemo(() => {
    const localCounts = countTodayChecklistBadges(normalizedActions, userId);
    const baseFetched = fetchedOpenActions ?? openActions;
    const completedFetchedAll = baseFetched.filter((row) =>
      isActionRowOptimisticallyDone(row, optimisticStatuses),
    ).length;
    const accurateAll =
      typeof totalOpenCount === 'number' && Number.isFinite(totalOpenCount)
        ? Math.max(0, Math.floor(totalOpenCount) - completedFetchedAll)
        : localCounts.all;
    const accurateOverdue =
      typeof serverOverdueCount === 'number' && Number.isFinite(serverOverdueCount)
        ? computeLiveOpenActionsOverdueCount({
            serverOverdueCount,
            fetchedRows: baseFetched,
            optimisticMap: optimisticStatuses,
          })
        : localCounts.overdue;
    const completedFetchedMine = (fetchedMineOpenActions ?? []).filter((row) =>
      isActionRowOptimisticallyDone(row, optimisticStatuses),
    ).length;
    const mineCount =
      typeof mineTotalOpenCount === 'number' && Number.isFinite(mineTotalOpenCount)
        ? Math.max(0, Math.floor(mineTotalOpenCount) - completedFetchedMine)
        : normalizedMineActions
          ? countTodayChecklistBadges(normalizedMineActions, userId).all
          : hasMoreOpenActions
            ? null
            : localCounts.mine;
    return {
      all: accurateAll,
      overdue: accurateOverdue,
      mine: mineCount,
    };
  }, [
    normalizedActions,
    normalizedMineActions,
    fetchedMineOpenActions,
    mineTotalOpenCount,
    userId,
    fetchedOpenActions,
    openActions,
    optimisticStatuses,
    totalOpenCount,
    serverOverdueCount,
    hasMoreOpenActions,
  ]);

  const visibleActions = useMemo(() => {
    if (quickFilter === 'mine' && normalizedMineActions) {
      return filterTodayChecklistRows(
        normalizedMineActions,
        'all',
        userId,
        TODAY_CHECKLIST_ITEMS_MAX,
      );
    }
    return filterTodayChecklistRows(
      normalizedActions,
      quickFilter,
      userId,
      TODAY_CHECKLIST_ITEMS_MAX,
    );
  }, [normalizedActions, normalizedMineActions, quickFilter, userId]);

  if (isBlocked) return null;
  const hasTodayMeetings = todayBundle.rows.length > 0;
  const hasAnyActions = normalizedActions.length > 0 || (normalizedMineActions?.length ?? 0) > 0;
  if (!hasTodayMeetings && !hasAnyActions) return null;

  const mutationsDisabled = isOffline || role === 'viewer';
  const mutationHint = isOffline
    ? copy.offlineMutationHint
    : role === 'viewer'
      ? copy.viewerMutationHint
      : undefined;

  const emptyFilterMessage =
    quickFilter === 'mine'
      ? mineLoading
        ? copy.loadingActionsMine
        : hasMoreOpenActions && !normalizedMineActions
          ? copy.emptyActionsMineMore
          : copy.emptyActionsMine
      : quickFilter === 'overdue'
        ? copy.emptyActionsOverdue
        : copy.emptyActionsAll;

  return (
    <View
      testID="mobile-meetings-today-checklist"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
          gap: 12,
        },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{copy.cardHeading}</SectionHeading>
        {isOffline ? <Badge label={copy.offlineBadge} tone="warn" /> : null}
      </View>

      {bannerFeedback ? (
        <Banner
          tone={bannerFeedback.tone}
          accessibilityRole={bannerFeedback.tone === 'danger' ? 'alert' : 'summary'}
          accessibilityLiveRegion="polite"
        >
          <Body tone={bannerFeedback.tone === 'danger' ? 'danger' : 'normal'}>
            {sanitizeHermesDisplayLine(bannerFeedback.text)}
          </Body>
        </Banner>
      ) : null}

      {hasTodayMeetings ? (
        <View style={{ gap: 8 }}>
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
            {copy.todaySectionTitle}
          </Text>

          {todayBundle.rows.map((meeting) => {
            const displayTitle = meeting.title || copy.untitledMeeting;
            const carryoverLabel = copy.carryoverPill(
              meeting.carryover.overdueCount,
              meeting.carryover.openItemsCount,
              meeting.carryover.decisionsCount,
            );
            const statusTone =
              meeting.status === 'in_progress'
                ? 'success'
                : meeting.status === 'starting_soon'
                  ? 'warn'
                  : 'info';

            return (
              <View
                key={meeting.agendaId}
                style={[
                  styles.card,
                  {
                    padding: 12,
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    gap: 8,
                  },
                ]}
              >
                <View style={styles.actionsRow}>
                  <Badge label={copy.statusLabels[meeting.status]} tone={statusTone} />
                  {meeting.timeRange ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>{meeting.timeRange}</Text>
                  ) : null}
                  {meeting.isPendingUpload ? (
                    <Badge label={copy.pendingUploadBadge} tone="warn" />
                  ) : null}
                </View>

                <Text style={[styles.cardTitle, { color: palette.text }]}>{displayTitle}</Text>

                {carryoverLabel ? (
                  <View style={{ gap: 4 }}>
                    <Badge
                      label={carryoverLabel}
                      tone={meeting.carryover.overdueCount > 0 ? 'danger' : 'warn'}
                    />
                    {meeting.carryover.previewLines.map((line, idx) => (
                      <Text
                        key={`${meeting.agendaId}-carry-${idx}`}
                        numberOfLines={2}
                        style={[styles.meta, { color: palette.muted }]}
                      >
                        {`- ${line}`}
                      </Text>
                    ))}
                  </View>
                ) : null}

                <View style={styles.actionsRow}>
                  <SecondaryButton
                    label={copy.viewBrief}
                    accessibilityLabel={copy.viewBriefA11y(displayTitle)}
                    accessibilityHint={isOffline ? copy.offlineMutationHint : undefined}
                    disabled={!meeting.canOpenBrief}
                    onPress={() => onOpenBrief(meeting.event)}
                  />
                  {meeting.joinUrl && onJoinMeeting ? (
                    <SecondaryButton
                      label={copy.joinButton}
                      accessibilityLabel={copy.joinA11y(displayTitle)}
                      accessibilityHint={isOffline ? copy.offlineMutationHint : undefined}
                      busy={joiningAgendaId === meeting.agendaId}
                      disabled={!meeting.canJoinMeeting || joiningAgendaId !== null}
                      onPress={() => onJoinMeeting(meeting.agendaId, meeting.joinUrl!)}
                    />
                  ) : null}
                  {meeting.recordedMeetingId ? (
                    <SecondaryButton
                      label={copy.openMeeting}
                      accessibilityLabel={copy.openMeetingA11y(displayTitle)}
                      onPress={() => onOpenMeeting(meeting.recordedMeetingId!)}
                    />
                  ) : role !== 'viewer' ? (
                    <PrimaryButton
                      label={copy.recordNow}
                      accessibilityLabel={copy.recordNowA11y(displayTitle)}
                      accessibilityHint={isOffline ? copy.offlineMutationHint : undefined}
                      disabled={!meeting.canRecordNow}
                      onPress={() => onRecordEvent(meeting.event)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}

          {todayBundle.totalCount > TODAY_CHECKLIST_MEETINGS_MAX ? (
            <SecondaryButton
              label={
                expandedTodayMeetings
                  ? copy.showLessTodayMeetings
                  : copy.showMoreTodayMeetings(todayBundle.extraCount)
              }
              expanded={expandedTodayMeetings}
              onPress={() => setExpandedTodayMeetings((prev) => !prev)}
            />
          ) : null}

          {today?.moreEvents === true ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {copy.moreEventsTruncatedNotice}
            </Text>
          ) : null}
        </View>
      ) : null}

      {hasAnyActions ? (
        <View
          style={{
            gap: 10,
            ...(hasTodayMeetings
              ? { borderTopWidth: 1, borderTopColor: palette.border, paddingTop: 10 }
              : {}),
          }}
        >
          <View style={styles.row}>
            <Text
              accessibilityRole="header"
              style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
            >
              {copy.actionsSectionTitle}
            </Text>
            {filterCounts.overdue > 0 ? (
              <Badge
                label={copy.filterOverdueWithCount(filterCounts.overdue)}
                tone="danger"
              />
            ) : null}
          </View>

          <View style={styles.actionsRow}>
            <ChoiceChip
              label={
                filterCounts.mine !== null && filterCounts.mine > 0
                  ? `${copy.filterMine} (${filterCounts.mine})`
                  : copy.filterMine
              }
              selected={quickFilter === 'mine'}
              onPress={() => setQuickFilter('mine')}
            />
            <ChoiceChip
              label={copy.filterOverdueWithCount(filterCounts.overdue)}
              selected={quickFilter === 'overdue'}
              onPress={() => setQuickFilter('overdue')}
            />
            <ChoiceChip
              label={
                filterCounts.all > 0
                  ? `${copy.filterAll} (${filterCounts.all})`
                  : copy.filterAll
              }
              selected={quickFilter === 'all'}
              onPress={() => setQuickFilter('all')}
            />
          </View>

          {visibleActions.length === 0 ? (
            <Body tone="muted">{emptyFilterMessage}</Body>
          ) : (
            <View style={{ gap: 8 }}>
              {visibleActions.map((item) => {
                const titleText = sanitizeHermesDisplayLine(item.row.title);
                const whoText = sanitizeHermesDisplayLine(item.row.who);
                const meetingTitleText =
                  sanitizeHermesDisplayLine(item.row.meetingTitle) || copy.untitledMeeting;
                const dueLabel = formatChecklistDueLabel(item.row, locale);
                const isRowBusy = busyItemId === item.row.id;
                const anyBusy = busyItemId !== null;
                const rowFeedback = feedbackByItemId?.[item.row.id] ?? null;

                return (
                  <View
                    key={item.row.id}
                    style={[
                      styles.card,
                      {
                        padding: 12,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        gap: 6,
                      },
                    ]}
                  >
                    <View style={styles.actionsRow}>
                      {item.effectiveOverdue ? (
                        <Badge label={copy.overdueBadge} tone="danger" />
                      ) : null}
                      {item.isCompleted ? (
                        <Badge label={copy.doneBadge} tone="success" />
                      ) : null}
                      {!item.isAccepted ? (
                        <Badge label={copy.unassignedBadge} tone="warn" />
                      ) : null}
                      {item.row.taskHidden === true ? (
                        <Badge label={copy.hiddenTaskBadge} tone="info" />
                      ) : null}
                    </View>

                    <Text
                      style={[
                        styles.cardTitle,
                        {
                          color: item.isCompleted ? palette.muted : palette.text,
                          textDecorationLine: item.isCompleted ? 'line-through' : 'none',
                        },
                      ]}
                    >
                      {titleText}
                    </Text>

                    {whoText || dueLabel ? (
                      <Text
                        style={[
                          styles.meta,
                          { color: item.effectiveOverdue ? palette.danger : palette.muted },
                        ]}
                      >
                        {[whoText, dueLabel ? copy.duePrefix(dueLabel) : '']
                          .filter((part) => part.length > 0)
                          .join(' · ')}
                      </Text>
                    ) : null}

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={copy.openSourceMeetingA11y(meetingTitleText)}
                      onPress={() => onOpenMeeting(item.row.meetingId)}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        justifyContent: 'center',
                        alignSelf: 'flex-start',
                        paddingVertical: 4,
                      }}
                    >
                      <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
                        {meetingTitleText}
                      </Text>
                    </Pressable>

                    <View style={styles.actionsRow}>
                      {item.canToggleComplete ? (
                        item.isCompleted ? (
                          <SecondaryButton
                            label={
                              isRowBusy && busyMode === 'toggle'
                                ? copy.reopeningButton
                                : copy.reopenButton
                            }
                            accessibilityLabel={copy.reopenA11y(titleText)}
                            accessibilityHint={mutationHint}
                            busy={isRowBusy && busyMode === 'toggle'}
                            disabled={mutationsDisabled || anyBusy}
                            onPress={() => onToggleTaskStatus(item.row, 'todo')}
                          />
                        ) : (
                          <PrimaryButton
                            label={
                              isRowBusy && busyMode === 'toggle'
                                ? copy.completingButton
                                : copy.completeButton
                            }
                            accessibilityLabel={copy.completeA11y(titleText)}
                            accessibilityHint={mutationHint}
                            busy={isRowBusy && busyMode === 'toggle'}
                            disabled={mutationsDisabled || anyBusy}
                            onPress={() => onToggleTaskStatus(item.row, 'done')}
                          />
                        )
                      ) : item.canAcceptClean ? (
                        <SecondaryButton
                          label={
                            isRowBusy && busyMode === 'accept'
                              ? copy.creatingTaskButton
                              : copy.createTaskButton
                          }
                          accessibilityLabel={copy.createTaskA11y(titleText)}
                          accessibilityHint={mutationHint}
                          busy={isRowBusy && busyMode === 'accept'}
                          disabled={mutationsDisabled || anyBusy}
                          onPress={() => onAcceptCleanItem(item.row)}
                        />
                      ) : item.row.taskHidden === true ? (
                        <Body tone="muted">{copy.taskHiddenError}</Body>
                      ) : null}
                    </View>

                    {rowFeedback ? (
                      <Banner
                        tone={rowFeedback.tone}
                        accessibilityRole={rowFeedback.tone === 'danger' ? 'alert' : 'summary'}
                        accessibilityLiveRegion="polite"
                      >
                        <Body tone={rowFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                          {sanitizeHermesDisplayLine(rowFeedback.text)}
                        </Body>
                      </Banner>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}

          {canOpenActionsTab ? (
            <SecondaryButton
              label={copy.viewAllActionsButton}
              onPress={onViewAllActions}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
