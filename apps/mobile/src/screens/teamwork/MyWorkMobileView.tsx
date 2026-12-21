// SPDX-License-Identifier: AGPL-3.0-only
// Mobile My Work list view for the Teamwork tab (issue #10091):
// displays Overdue / Today / Next 7 days (+ Later / No due date) groups, personal to-dos with 1-tap complete
// and quick reschedule (>=48px targets), pending offline quick-captured to-dos, assigned team tasks,
// and an optional dailyBriefSlot for Slice 3 @Vy Daily Brief (core works 100% with AI off).

import { useState, type ReactNode } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { t } from '../../runtime.ts';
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
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type {
  CachedMyWorkSnapshot,
  CachedMyWorkTask,
  CachedMyWorkTodo,
  CachedOnboardingSopPack,
} from './cache.ts';
import {
  PRIMARY_MY_WORK_GROUPS,
  SECONDARY_MY_WORK_GROUPS,
  computeQuickRescheduleDates,
  countPendingOnboardingSopItems,
  type GroupedMyWork,
  type MyWorkSectionBucket,
  type MyWorkSectionKey,
} from './model.ts';
import type { QueuedTeamworkCaptureItem } from './offline-queue.ts';
import type { TimeLogTarget } from './QuickTimeLogSheet.tsx';

export interface TeamworkFeedbackBanner {
  tone: 'info' | 'warn' | 'danger';
  text: string;
}

export interface MyWorkMobileViewProps {
  locale: Locale;
  todayIso: string;
  grouped: GroupedMyWork;
  snapshot: CachedMyWorkSnapshot | null;
  pendingSyncCount: number;
  syncingQueue: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
  activeProjectFilterId: string | null;
  completingTodoId: string | null;
  reschedulingTodoId: string | null;
  acknowledgingSopKey?: string | null | undefined;
  feedback: TeamworkFeedbackBanner | null;
  dailyBriefSlot?: ReactNode;
  eodWrapupSlot?: ReactNode;
  onRefresh: () => void;
  onSyncNow: () => void;
  onOpenQuickCapture: () => void;
  onOpenTimeLog?: ((target?: TimeLogTarget) => void) | undefined;
  onClearProjectFilter: () => void;
  onCompleteTodo: (todo: CachedMyWorkTodo) => void;
  onRescheduleTodo: (todo: CachedMyWorkTodo, dueOn: string) => void;
  onAcknowledgeSop?: ((item: { noteId: string; title: string; currentRevision: number }) => void) | undefined;
}

const SECTION_HEADING_KEYS: Record<MyWorkSectionKey, MessageKey> = {
  overdue: 'teamwork.section.overdue',
  today: 'teamwork.section.today',
  next7: 'teamwork.section.next7',
  later: 'teamwork.section.later',
  none: 'teamwork.section.none',
};

function priorityTone(priority: 1 | 2 | 3 | 4): 'danger' | 'warn' | 'info' {
  if (priority === 1) return 'danger';
  if (priority === 2) return 'warn';
  return 'info';
}

export function MyWorkMobileView(props: MyWorkMobileViewProps) {
  const {
    locale,
    todayIso,
    grouped,
    snapshot,
    pendingSyncCount,
    syncingQueue,
    refreshing,
    isOfflineOrReadOnly,
    activeProjectFilterId,
    completingTodoId,
    reschedulingTodoId,
    acknowledgingSopKey = null,
    feedback,
    dailyBriefSlot,
    eodWrapupSlot,
    onRefresh,
    onSyncNow,
    onOpenQuickCapture,
    onOpenTimeLog,
    onClearProjectFilter,
    onCompleteTodo,
    onRescheduleTodo,
    onAcknowledgeSop,
  } = props;
  const palette = usePalette();
  const [expandedRescheduleId, setExpandedRescheduleId] = useState<string | null>(null);
  const quickDates = computeQuickRescheduleDates(todayIso);

  const pendingOnboardingPacks: CachedOnboardingSopPack[] = (snapshot?.onboardingPacks ?? []).filter(
    (pack) => pack.items.some((item) => item.status !== 'acknowledged'),
  );
  const pendingOnboardingCount = countPendingOnboardingSopItems(pendingOnboardingPacks);

  const visibleBuckets: MyWorkSectionBucket[] = [
    ...PRIMARY_MY_WORK_GROUPS.map((key) => grouped[key]),
    ...SECONDARY_MY_WORK_GROUPS.map((key) => grouped[key]),
  ].filter((bucket) => bucket.totalCount > 0);

  function renderTodoCard(todo: CachedMyWorkTodo) {
    const isCompleting = completingTodoId === todo.id;
    const isRescheduling = reschedulingTodoId === todo.id;
    const busy = isCompleting || isRescheduling;
    const rescheduleOpen = expandedRescheduleId === todo.id && !isOfflineOrReadOnly;
    const dueText = todo.dueOn
      ? todo.dueTime
        ? t('teamwork.item.dueWithTime', {
            date: formatDateShort(todo.dueOn, locale),
            time: todo.dueTime,
          })
        : t('teamwork.item.dueOn', { date: formatDateShort(todo.dueOn, locale) })
      : null;

    return (
      <View
        key={`todo:${todo.id}`}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: todo.overdue ? palette.danger : palette.border,
          },
        ]}
      >
        <View style={styles.actionsRow}>
          <Badge label={t('teamwork.item.personalBadge')} tone="info" />
          {todo.priority < 4 ? (
            <Badge
              label={t('teamwork.item.priorityBadge', { priority: String(todo.priority) })}
              tone={priorityTone(todo.priority)}
            />
          ) : null}
          {todo.hasRecurrence ? (
            <Badge label={t('teamwork.item.recurringBadge')} tone="info" />
          ) : null}
        </View>

        <Text style={[styles.cardTitle, { color: palette.text }]}>{todo.title}</Text>

        {dueText || todo.stepsTotal > 0 ? (
          <View style={styles.row}>
            {dueText ? (
              <Text
                style={[
                  styles.meta,
                  { color: todo.overdue ? palette.danger : palette.muted },
                ]}
              >
                {dueText}
              </Text>
            ) : null}
            {todo.stepsTotal > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.item.stepsProgress', {
                  done: String(todo.stepsDone),
                  total: String(todo.stepsTotal),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}

        <View style={styles.actionsRow}>
          <PrimaryButton
            label={isCompleting ? t('teamwork.action.completing') : t('teamwork.action.complete')}
            accessibilityLabel={t('teamwork.action.completeA11y', { title: todo.title })}
            busy={isCompleting}
            disabled={isOfflineOrReadOnly || busy}
            onPress={() => {
              setExpandedRescheduleId((cur) => (cur === todo.id ? null : cur));
              onCompleteTodo(todo);
            }}
          />
          <SecondaryButton
            label={
              isRescheduling
                ? t('teamwork.action.rescheduling')
                : rescheduleOpen
                  ? t('teamwork.action.rescheduleClose')
                  : t('teamwork.action.reschedule')
            }
            accessibilityLabel={t('teamwork.action.rescheduleA11y', { title: todo.title })}
            busy={isRescheduling}
            expanded={rescheduleOpen}
            disabled={isOfflineOrReadOnly || busy}
            onPress={() =>
              setExpandedRescheduleId((cur) => (cur === todo.id ? null : todo.id))
            }
          />
        </View>

        {rescheduleOpen ? (
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('teamwork.action.rescheduleToday')}
              selected={todo.dueOn === quickDates.today}
              disabled={busy}
              onPress={() => {
                setExpandedRescheduleId(null);
                onRescheduleTodo(todo, quickDates.today);
              }}
            />
            <ChoiceChip
              label={t('teamwork.action.rescheduleTomorrow')}
              selected={todo.dueOn === quickDates.tomorrow}
              disabled={busy}
              onPress={() => {
                setExpandedRescheduleId(null);
                onRescheduleTodo(todo, quickDates.tomorrow);
              }}
            />
            <ChoiceChip
              label={t('teamwork.action.rescheduleNextMonday')}
              selected={todo.dueOn === quickDates.nextMonday}
              disabled={busy}
              onPress={() => {
                setExpandedRescheduleId(null);
                onRescheduleTodo(todo, quickDates.nextMonday);
              }}
            />
          </View>
        ) : null}
      </View>
    );
  }

  function renderPendingTodoCard(item: QueuedTeamworkCaptureItem) {
    return (
      <View
        key={`pending:${item.id}`}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: palette.warning,
          },
        ]}
      >
        <View style={styles.actionsRow}>
          <Badge label={t('teamwork.item.pendingSyncBadge')} tone="warn" />
          {item.priority < 4 ? (
            <Badge
              label={t('teamwork.item.priorityBadge', { priority: String(item.priority) })}
              tone={priorityTone(item.priority)}
            />
          ) : null}
        </View>
        <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>
        <View style={styles.row}>
          {item.dueOn ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.item.dueOn', { date: formatDateShort(item.dueOn, locale) })}
            </Text>
          ) : null}
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.queue.savedAt', { time: formatDateTimeShort(item.createdAt, locale) })}
          </Text>
        </View>
      </View>
    );
  }

  function renderTaskCard(task: CachedMyWorkTask) {
    const dueDate = task.due ? formatDateShort(task.due.slice(0, 10), locale) : null;
    return (
      <View
        key={`task:${task.id}`}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: task.overdue ? palette.danger : palette.border,
          },
        ]}
      >
        <View style={styles.actionsRow}>
          <Badge label={t('teamwork.item.teamBadge')} tone="info" />
          {task.projectName ? <Badge label={task.projectName} tone="info" /> : null}
        </View>
        <Text style={[styles.cardTitle, { color: palette.text }]}>{task.title}</Text>
        {dueDate || task.stepsTotal > 0 ? (
          <View style={styles.row}>
            {dueDate ? (
              <Text
                style={[
                  styles.meta,
                  { color: task.overdue ? palette.danger : palette.muted },
                ]}
              >
                {t('teamwork.item.dueOn', { date: dueDate })}
              </Text>
            ) : null}
            {task.stepsTotal > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.item.stepsProgress', {
                  done: String(task.stepsDone),
                  total: String(task.stepsTotal),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}
        {onOpenTimeLog && task.projectId && task.projectName ? (
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('teamwork.time.trigger')}
              accessibilityLabel={t('teamwork.time.taskTriggerA11y', { title: task.title })}
              onPress={() =>
                onOpenTimeLog({
                  projectId: task.projectId ?? '',
                  projectName: task.projectName ?? '',
                  taskId: task.id,
                  taskTitle: task.title,
                })
              }
            />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={palette.primary}
        />
      }
    >
      {dailyBriefSlot ? <View>{dailyBriefSlot}</View> : null}
      {eodWrapupSlot ? <View>{eodWrapupSlot}</View> : null}

      {isOfflineOrReadOnly && snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.offlineBanner', {
              time: formatDateTimeShort(snapshot.savedAt, locale),
            })}
          </Body>
        </Banner>
      ) : null}

      {pendingSyncCount > 0 ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.queue.bannerPending', { count: String(pendingSyncCount) })}
          </Body>
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={syncingQueue ? t('teamwork.queue.syncing') : t('teamwork.queue.syncNow')}
              busy={syncingQueue}
              disabled={isOfflineOrReadOnly || syncingQueue}
              onPress={onSyncNow}
            />
          </View>
        </Banner>
      ) : null}

      {activeProjectFilterId ? (
        <Banner tone="info">
          <Body>{t('teamwork.deepLink.projectFilter')}</Body>
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('teamwork.deepLink.clearFilter')}
              onPress={onClearProjectFilter}
            />
          </View>
        </Banner>
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body
            tone={
              feedback.tone === 'danger'
                ? 'danger'
                : feedback.tone === 'warn'
                  ? 'warning'
                  : 'normal'
            }
          >
            {feedback.text}
          </Body>
        </Banner>
      ) : null}

      <View style={styles.row}>
        <View
          accessible
          style={[
            styles.card,
            {
              flex: 1,
              minWidth: 96,
              backgroundColor: palette.surface,
              borderColor: grouped.overdue.totalCount > 0 ? palette.danger : palette.border,
              padding: 12,
              gap: 4,
            },
          ]}
        >
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.summary.overdue')}
          </Text>
          <Text
            style={[
              styles.amount,
              { color: grouped.overdue.totalCount > 0 ? palette.danger : palette.text },
            ]}
          >
            {String(grouped.overdue.totalCount)}
          </Text>
        </View>

        <View
          accessible
          style={[
            styles.card,
            {
              flex: 1,
              minWidth: 96,
              backgroundColor: palette.surface,
              borderColor: palette.border,
              padding: 12,
              gap: 4,
            },
          ]}
        >
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.summary.today')}
          </Text>
          <Text style={[styles.amount, { color: palette.text }]}>
            {String(grouped.today.totalCount)}
          </Text>
        </View>

        <View
          accessible
          style={[
            styles.card,
            {
              flex: 1,
              minWidth: 96,
              backgroundColor: palette.surface,
              borderColor: palette.border,
              padding: 12,
              gap: 4,
            },
          ]}
        >
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.summary.next7')}
          </Text>
          <Text style={[styles.amount, { color: palette.text }]}>
            {String(grouped.next7.totalCount)}
          </Text>
        </View>
      </View>

      {pendingOnboardingCount > 0 ? (
        <View style={{ gap: 10 }}>
          <SectionHeading>
            {t('teamwork.onboarding.heading', { count: String(pendingOnboardingCount) })}
          </SectionHeading>
          <Body tone="muted">{t('teamwork.onboarding.subtitle')}</Body>
          {pendingOnboardingPacks.map((pack) => {
            const pendingItems = pack.items.filter((item) => item.status !== 'acknowledged');
            return (
              <View
                key={`sop-pack:${pack.assignmentId}`}
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.warning },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {pack.title}
                  </Text>
                  {pack.roleLabel ? <Badge label={pack.roleLabel} tone="info" /> : null}
                </View>
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.onboarding.progress', {
                      done: String(pack.requiredAcknowledgedCount),
                      total: String(pack.requiredItems),
                    })}
                  </Text>
                  {pack.dueOn ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.onboarding.dueOn', {
                        date: formatDateShort(pack.dueOn, locale),
                      })}
                    </Text>
                  ) : null}
                </View>
                {pendingItems.map((item) => {
                  const key = `${item.noteId}:${item.currentRevision}`;
                  const isAcking = acknowledgingSopKey === key;
                  return (
                    <View
                      key={`sop-item:${pack.packId}:${item.noteId}`}
                      style={[
                        styles.card,
                        { backgroundColor: palette.background, borderColor: palette.border, padding: 10 },
                      ]}
                    >
                      <View style={styles.actionsRow}>
                        <Badge
                          label={
                            item.status === 'outdated'
                              ? t('teamwork.onboarding.statusOutdated', {
                                  rev: String(item.currentRevision),
                                })
                              : t('teamwork.onboarding.statusPending')
                          }
                          tone={item.status === 'outdated' ? 'warn' : 'info'}
                        />
                        <Badge
                          label={
                            item.required
                              ? t('teamwork.onboarding.requiredBadge')
                              : t('teamwork.onboarding.optionalBadge')
                          }
                          tone={item.required ? 'warn' : 'info'}
                        />
                      </View>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>
                      {onAcknowledgeSop ? (
                        <PrimaryButton
                          label={
                            isAcking
                              ? t('teamwork.onboarding.acking')
                              : t('teamwork.onboarding.ackButton', {
                                  rev: String(item.currentRevision),
                                })
                          }
                          accessibilityLabel={t('teamwork.onboarding.ackA11y', {
                            rev: String(item.currentRevision),
                            title: item.title,
                          })}
                          busy={isAcking}
                          disabled={isOfflineOrReadOnly || acknowledgingSopKey !== null}
                          onPress={() =>
                            onAcknowledgeSop({
                              noteId: item.noteId,
                              title: item.title,
                              currentRevision: item.currentRevision,
                            })
                          }
                        />
                      ) : null}
                    </View>
                  );
                })}
              </View>
            );
          })}
        </View>
      ) : null}

      {grouped.totalOpenCount === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <SectionHeading>{t('teamwork.empty.title')}</SectionHeading>
          <Body tone="muted">{t('teamwork.empty.body')}</Body>
          <PrimaryButton label={t('teamwork.empty.cta')} onPress={onOpenQuickCapture} />
        </View>
      ) : (
        visibleBuckets.map((bucket) => (
          <View key={bucket.key} style={{ gap: 10 }}>
            <SectionHeading>
              {t(SECTION_HEADING_KEYS[bucket.key], { count: String(bucket.totalCount) })}
            </SectionHeading>
            {bucket.todos.map(renderTodoCard)}
            {bucket.pendingTodos.map(renderPendingTodoCard)}
            {bucket.tasks.map(renderTaskCard)}
          </View>
        ))
      )}

      {snapshot?.noSeatHint ? (
        <Body tone="muted">{t('teamwork.item.noSeatHint')}</Body>
      ) : null}

      {snapshot?.tasksTruncated ? (
        <Body tone="muted">{t('teamwork.item.tasksTruncatedHint')}</Body>
      ) : null}

      {snapshot && !isOfflineOrReadOnly ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.cachedHint', {
            time: formatDateTimeShort(snapshot.savedAt, locale),
          })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>{t('teamwork.aiOffHint')}</Text>
    </ScrollView>
  );
}
