// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Start/Stop Timer banner & Quick Time Log sheet with encrypted offline queue controls
// (issue #10649, Wave 34C Slice 2). Core works 100% with AI off.

import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TextInput, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { addLocalDays, DEFAULT_TEAMWORK_TIME_ZONE, todayIsoInTimeZone } from './model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import {
  PROJECT_TIME_DURATION_MAX,
  PROJECT_TIME_DURATION_MIN,
  PROJECT_TIME_NOTE_MAX,
  QUICK_DURATION_PRESET_MINUTES,
  computeElapsedSeconds,
  formatDurationClock,
  formatHoursLabel,
  isValidIsoCalendarDate,
  parseDurationInputToMinutes,
  validateTimeNote,
  type TimerAlreadyRunningConflict,
  type WeeklyTimesheetPulseSummary,
} from './time-model.ts';
import type { PersistedActiveTimer, QueuedTimeOperation } from './time-queue.ts';

export interface TimeLogTarget {
  projectId: string;
  projectName: string;
  taskId?: string | null;
  taskTitle?: string | null;
}

export interface TimeLogTaskOption {
  id: string;
  title: string;
  taskKey?: string | null;
}

export interface TimeLogProjectOption {
  id: string;
  name: string;
  tasks: readonly TimeLogTaskOption[];
}

export interface QuickTimeLogDraft {
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  durationMinutes: number;
  workDate: string;
  billable: boolean;
  note: string;
}

export interface StartTimerDraft {
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  billable: boolean;
  note: string;
}

export interface PendingTimerConflictState {
  conflict: TimerAlreadyRunningConflict | null;
  requested: StartTimerDraft;
}

function LiveElapsedClock(props: { startedAt: string; style?: { color: string; fontSize: number } }) {
  const { startedAt, style } = props;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  const formatted = formatDurationClock(computeElapsedSeconds(startedAt, nowMs));
  return (
    <Text
      style={{
        fontSize: style?.fontSize ?? 22,
        fontWeight: '700',
        fontVariant: ['tabular-nums'],
        color: style?.color,
      }}
    >
      {formatted}
    </Text>
  );
}

export interface RunningTimerBannerProps {
  activeTimer: PersistedActiveTimer;
  stopping: boolean;
  onOpenSheet: () => void;
  onStopTimer: () => void;
}

export function RunningTimerBanner(props: RunningTimerBannerProps) {
  const { activeTimer, stopping, onOpenSheet, onStopTimer } = props;
  const palette = usePalette();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [activeTimer.startedAt]);

  const elapsed = formatDurationClock(computeElapsedSeconds(activeTimer.startedAt, nowMs));

  return (
    <View
      style={[
        styles.banner,
        {
          marginHorizontal: 16,
          marginTop: 8,
          borderColor: palette.primary,
          backgroundColor: palette.surface,
        },
      ]}
    >
      <View
        accessible
        accessibilityRole="summary"
        accessibilityLabel={t('teamwork.time.banner.a11y', {
          project: activeTimer.projectName,
          elapsed,
        })}
        style={{ gap: 6 }}
      >
        <View style={styles.row}>
          <Badge
            label={
              activeTimer.origin === 'offline'
                ? t('teamwork.time.banner.offlineBadge')
                : t('teamwork.time.banner.runningBadge')
            }
            tone={activeTimer.origin === 'offline' ? 'warn' : 'info'}
          />
          <Text
            style={{
              fontSize: 18,
              fontWeight: '700',
              fontVariant: ['tabular-nums'],
              color: palette.primary,
            }}
          >
            {elapsed}
          </Text>
        </View>

        <Text style={[styles.cardTitle, { color: palette.text }]} numberOfLines={1}>
          {activeTimer.taskTitle
            ? `${activeTimer.projectName} / ${activeTimer.taskTitle}`
            : activeTimer.projectName}
        </Text>
      </View>

      <View style={styles.actionsRow}>
        <SecondaryButton
          label={t('teamwork.time.banner.open')}
          onPress={onOpenSheet}
        />
        <DangerButton
          label={
            stopping ? t('teamwork.time.banner.stopping') : t('teamwork.time.banner.stop')
          }
          accessibilityLabel={t('teamwork.time.banner.stopA11y', {
            project: activeTimer.projectName,
          })}
          busy={stopping}
          disabled={stopping}
          onPress={onStopTimer}
        />
      </View>
    </View>
  );
}

type DatePresetMode = 'today' | 'yesterday' | 'custom';

function presetLabel(minutes: (typeof QUICK_DURATION_PRESET_MINUTES)[number]): string {
  switch (minutes) {
    case 15:
      return t('teamwork.time.form.preset15m');
    case 30:
      return t('teamwork.time.form.preset30m');
    case 60:
      return t('teamwork.time.form.preset1h');
    case 120:
      return t('teamwork.time.form.preset2h');
  }
}

export interface QuickTimeLogSheetProps {
  locale: Locale;
  todayIso: string;
  timeZone?: string;
  projects: readonly TimeLogProjectOption[];
  initialTarget: TimeLogTarget | null;
  activeTimer: PersistedActiveTimer | null;
  weeklyPulse: WeeklyTimesheetPulseSummary | null;
  weeklyLoading: boolean;
  projectsModuleOff: boolean;
  queuedOps: readonly QueuedTimeOperation[];
  canSaveOffline: boolean;
  isOfflineOrReadOnly: boolean;
  startingTimer: boolean;
  stoppingTimer: boolean;
  submittingLog: boolean;
  syncingQueue: boolean;
  timerConflict: PendingTimerConflictState | null;
  feedback: TeamworkFeedbackBanner | null;
  onClose: () => void;
  onStartTimer: (draft: StartTimerDraft) => Promise<boolean>;
  onStopTimer: () => Promise<boolean>;
  onSwitchConflictingTimer: (requested: StartTimerDraft) => Promise<boolean>;
  onDismissTimerConflict: () => void;
  onSubmitQuickLog: (draft: QuickTimeLogDraft) => Promise<boolean>;
  onSyncQueueNow: () => void;
  onRetryQueuedOp: (opId: string) => void;
  onDiscardQueuedOp: (opId: string) => void;
}

export function QuickTimeLogSheet(props: QuickTimeLogSheetProps) {
  const {
    locale,
    todayIso,
    timeZone = DEFAULT_TEAMWORK_TIME_ZONE,
    projects,
    initialTarget,
    activeTimer,
    weeklyPulse,
    weeklyLoading,
    projectsModuleOff,
    queuedOps,
    canSaveOffline,
    isOfflineOrReadOnly,
    startingTimer,
    stoppingTimer,
    submittingLog,
    syncingQueue,
    timerConflict,
    feedback,
    onClose,
    onStartTimer,
    onStopTimer,
    onSwitchConflictingTimer,
    onDismissTimerConflict,
    onSubmitQuickLog,
    onSyncQueueNow,
    onRetryQueuedOp,
    onDiscardQueuedOp,
  } = props;
  const palette = usePalette();

  const mergedProjects = useMemo<TimeLogProjectOption[]>(() => {
    const byId = new Map<string, TimeLogProjectOption>();
    for (const p of projects) {
      byId.set(p.id, p);
    }
    if (initialTarget?.projectId) {
      const existing = byId.get(initialTarget.projectId);
      if (!existing) {
        byId.set(initialTarget.projectId, {
          id: initialTarget.projectId,
          name: initialTarget.projectName,
          tasks:
            initialTarget.taskId && initialTarget.taskTitle
              ? [{ id: initialTarget.taskId, title: initialTarget.taskTitle }]
              : [],
        });
      } else if (
        initialTarget.taskId &&
        initialTarget.taskTitle &&
        !existing.tasks.some((tk) => tk.id === initialTarget.taskId)
      ) {
        byId.set(initialTarget.projectId, {
          ...existing,
          tasks: [{ id: initialTarget.taskId, title: initialTarget.taskTitle }, ...existing.tasks],
        });
      }
    }
    return [...byId.values()];
  }, [projects, initialTarget]);

  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => initialTarget?.projectId ?? mergedProjects[0]?.id ?? '',
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    () => initialTarget?.taskId ?? null,
  );
  const [durationText, setDurationText] = useState<string>('60');
  const [dateMode, setDateMode] = useState<DatePresetMode>('today');
  const [customDateText, setCustomDateText] = useState<string>(todayIso);
  const [billable, setBillable] = useState<boolean>(false);
  const [note, setNote] = useState<string>('');
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (initialTarget?.projectId) {
      setSelectedProjectId(initialTarget.projectId);
      setSelectedTaskId(initialTarget.taskId ?? null);
      setValidationError(null);
    }
  }, [initialTarget]);

  useEffect(() => {
    if (!selectedProjectId && mergedProjects.length > 0 && mergedProjects[0]) {
      setSelectedProjectId(mergedProjects[0].id);
    }
  }, [selectedProjectId, mergedProjects]);

  const selectedProject = useMemo(
    () => mergedProjects.find((p) => p.id === selectedProjectId) ?? null,
    [mergedProjects, selectedProjectId],
  );

  const selectedTask = useMemo(
    () => selectedProject?.tasks.find((tk) => tk.id === selectedTaskId) ?? null,
    [selectedProject, selectedTaskId],
  );

  const parsedDuration = useMemo(
    () => parseDurationInputToMinutes(durationText),
    [durationText],
  );

  const yesterdayIso = useMemo(() => addLocalDays(todayIso, -1), [todayIso]);
  const resolvedWorkDate =
    dateMode === 'today'
      ? todayIso
      : dateMode === 'yesterday'
        ? yesterdayIso
        : customDateText.trim();

  async function handleStartTimerPress() {
    setValidationError(null);
    if (!canSaveOffline) {
      setValidationError(t('teamwork.time.validation.syncScopeRequired'));
      return;
    }
    if (!selectedProject) {
      setValidationError(t('teamwork.time.validation.noProject'));
      return;
    }
    const noteCheck = validateTimeNote(note);
    if (!noteCheck.ok) {
      setValidationError(
        noteCheck.reason === 'too_long'
          ? t('teamwork.time.validation.noteTooLong', { max: String(PROJECT_TIME_NOTE_MAX) })
          : t('teamwork.time.validation.noteControlChars'),
      );
      return;
    }
    const started = await onStartTimer({
      projectId: selectedProject.id,
      projectName: selectedProject.name,
      taskId: selectedTask?.id ?? null,
      taskTitle: selectedTask?.title ?? null,
      billable,
      note: noteCheck.note,
    });
    if (started) {
      setNote('');
    }
  }

  async function handleQuickLogSubmit() {
    setValidationError(null);
    if (!canSaveOffline) {
      setValidationError(t('teamwork.time.validation.syncScopeRequired'));
      return;
    }
    if (!selectedProject) {
      setValidationError(t('teamwork.time.validation.noProject'));
      return;
    }
    if (!parsedDuration.ok) {
      if (parsedDuration.reason === 'empty') {
        setValidationError(t('teamwork.time.validation.emptyDuration'));
      } else if (parsedDuration.reason === 'out_of_range') {
        setValidationError(
          t('teamwork.time.validation.durationRange', {
            min: String(PROJECT_TIME_DURATION_MIN),
            max: String(PROJECT_TIME_DURATION_MAX),
          }),
        );
      } else {
        setValidationError(t('teamwork.time.validation.invalidDuration'));
      }
      return;
    }
    if (!isValidIsoCalendarDate(resolvedWorkDate)) {
      setValidationError(t('teamwork.time.validation.invalidDate'));
      return;
    }
    const noteCheck = validateTimeNote(note);
    if (!noteCheck.ok) {
      setValidationError(
        noteCheck.reason === 'too_long'
          ? t('teamwork.time.validation.noteTooLong', { max: String(PROJECT_TIME_NOTE_MAX) })
          : t('teamwork.time.validation.noteControlChars'),
      );
      return;
    }

    const saved = await onSubmitQuickLog({
      projectId: selectedProject.id,
      projectName: selectedProject.name,
      taskId: selectedTask?.id ?? null,
      taskTitle: selectedTask?.title ?? null,
      durationMinutes: parsedDuration.minutes,
      workDate: resolvedWorkDate,
      billable,
      note: noteCheck.note,
    });
    if (saved) {
      setNote('');
      setBillable(false);
    }
  }

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.time.title')}</SectionHeading>
        <SecondaryButton label={t('teamwork.time.close')} onPress={onClose} />
      </View>

      <Body tone="muted">{t('teamwork.time.subtitle')}</Body>

      {projectsModuleOff ? (
        <Banner tone="info">
          <Body>{t('teamwork.time.pulse.moduleOff')}</Body>
        </Banner>
      ) : null}

      {!canSaveOffline ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.time.validation.syncScopeRequired')}</Body>
        </Banner>
      ) : null}

      {isOfflineOrReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.time.pulse.offlineHint')}</Body>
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

      {timerConflict ? (
        <Banner tone="warn">
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.time.timer.conflictTitle')}
          </Text>
          <Body tone="warning">
            {timerConflict.conflict?.projectName
              ? t('teamwork.time.timer.conflictBody', {
                  project: timerConflict.conflict.projectName,
                  time: timerConflict.conflict.startedAt
                    ? formatDateTimeShort(timerConflict.conflict.startedAt, locale)
                    : '-',
                })
              : t('teamwork.time.timer.conflictBodyUnknown')}
          </Body>
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                startingTimer
                  ? t('teamwork.time.timer.starting')
                  : t('teamwork.time.timer.conflictSwitch')
              }
              busy={startingTimer}
              disabled={startingTimer || isOfflineOrReadOnly}
              onPress={() => void onSwitchConflictingTimer(timerConflict.requested)}
            />
            <SecondaryButton
              label={t('teamwork.time.timer.conflictKeep')}
              disabled={startingTimer}
              onPress={onDismissTimerConflict}
            />
          </View>
        </Banner>
      ) : null}

      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>{t('teamwork.time.pulse.heading')}</SectionHeading>
          {queuedOps.length > 0 ? (
            <Badge
              label={t('teamwork.time.pulse.pendingCount', { count: String(queuedOps.length) })}
              tone="warn"
            />
          ) : null}
        </View>

        {weeklyLoading && !weeklyPulse ? (
          <View style={styles.row}>
            <ActivityIndicator accessibilityLabel={t('teamwork.time.pulse.loading')} />
            <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
              {t('teamwork.time.pulse.loading')}
            </Text>
          </View>
        ) : (
          <>
            <View style={styles.row}>
              <View
                accessible
                style={[
                  styles.card,
                  {
                    flex: 1,
                    minWidth: 120,
                    backgroundColor: palette.background,
                    borderColor: palette.border,
                    padding: 12,
                    gap: 4,
                  },
                ]}
              >
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.time.pulse.today')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {weeklyPulse
                    ? weeklyPulse.todayHoursLabel
                    : formatHoursLabel(0, locale)}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.time.pulse.billable', {
                    hours: weeklyPulse
                      ? weeklyPulse.todayBillableHoursLabel
                      : formatHoursLabel(0, locale),
                  })}
                </Text>
              </View>

              <View
                accessible
                style={[
                  styles.card,
                  {
                    flex: 1,
                    minWidth: 120,
                    backgroundColor: palette.background,
                    borderColor: palette.border,
                    padding: 12,
                    gap: 4,
                  },
                ]}
              >
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.time.pulse.week')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {weeklyPulse
                    ? weeklyPulse.weekHoursLabel
                    : formatHoursLabel(0, locale)}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.time.pulse.billable', {
                    hours: weeklyPulse
                      ? weeklyPulse.weekBillableHoursLabel
                      : formatHoursLabel(0, locale),
                  })}
                </Text>
              </View>
            </View>

            {weeklyPulse?.billableAmountLabel ? (
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.time.pulse.billableAmount', {
                  amount: weeklyPulse.billableAmountLabel,
                })}
              </Text>
            ) : null}
          </>
        )}
      </View>

      <View
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: activeTimer ? palette.primary : palette.border,
          },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>{t('teamwork.time.timer.heading')}</SectionHeading>
          {activeTimer ? (
            <Badge
              label={
                activeTimer.origin === 'offline'
                  ? t('teamwork.time.banner.offlineBadge')
                  : t('teamwork.time.banner.runningBadge')
              }
              tone={activeTimer.origin === 'offline' ? 'warn' : 'info'}
            />
          ) : null}
        </View>

        {activeTimer ? (
          <>
            <LiveElapsedClock
              startedAt={activeTimer.startedAt}
              style={{ color: palette.primary, fontSize: 28 }}
            />
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {activeTimer.taskTitle
                ? `${activeTimer.projectName} / ${activeTimer.taskTitle}`
                : activeTimer.projectName}
            </Text>
            <View style={styles.actionsRow}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.time.timer.startedAt', {
                  time: formatDateTimeShort(activeTimer.startedAt, locale),
                })}
              </Text>
              {activeTimer.billable ? (
                <Badge label={t('teamwork.time.queue.billableBadge')} tone="success" />
              ) : null}
            </View>
            {activeTimer.note ? (
              <Text style={[styles.meta, { color: palette.muted }]}>{activeTimer.note}</Text>
            ) : null}
            <DangerButton
              label={
                stoppingTimer
                  ? t('teamwork.time.timer.stopping')
                  : t('teamwork.time.timer.stop')
              }
              accessibilityLabel={t('teamwork.time.timer.stopA11y')}
              busy={stoppingTimer}
              disabled={stoppingTimer}
              onPress={() => void onStopTimer()}
            />
          </>
        ) : (
          <>
            <Body tone="muted">{t('teamwork.time.timer.idleHint')}</Body>
            <PrimaryButton
              label={
                startingTimer
                  ? t('teamwork.time.timer.starting')
                  : t('teamwork.time.timer.start')
              }
              accessibilityLabel={t('teamwork.time.timer.startA11y')}
              busy={startingTimer}
              disabled={
                startingTimer ||
                !canSaveOffline ||
                projectsModuleOff ||
                !selectedProject
              }
              onPress={() => void handleStartTimerPress()}
            />
          </>
        )}
      </View>

      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <SectionHeading>{t('teamwork.time.form.heading')}</SectionHeading>

        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('teamwork.time.form.projectLabel')}
        </Text>

        {mergedProjects.length === 0 ? (
          <Body tone="muted">{t('teamwork.time.form.noProjects')}</Body>
        ) : (
          <View style={styles.actionsRow}>
            {mergedProjects.map((project) => (
              <ChoiceChip
                key={project.id}
                label={project.name}
                selected={selectedProjectId === project.id}
                disabled={submittingLog || startingTimer}
                onPress={() => {
                  setSelectedProjectId(project.id);
                  setSelectedTaskId(null);
                  setValidationError(null);
                }}
              />
            ))}
          </View>
        )}

        {selectedProject && selectedProject.tasks.length > 0 ? (
          <>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.time.form.taskLabel')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.time.form.taskNone')}
                selected={selectedTaskId === null}
                disabled={submittingLog || startingTimer}
                onPress={() => setSelectedTaskId(null)}
              />
              {selectedProject.tasks.slice(0, 12).map((task) => (
                <ChoiceChip
                  key={task.id}
                  label={task.taskKey ? `[${task.taskKey}] ${task.title}` : task.title}
                  selected={selectedTaskId === task.id}
                  disabled={submittingLog || startingTimer}
                  onPress={() => setSelectedTaskId(task.id)}
                />
              ))}
            </View>
          </>
        ) : null}

        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('teamwork.time.form.durationLabel')}
        </Text>
        <View style={styles.actionsRow}>
          {QUICK_DURATION_PRESET_MINUTES.map((minutes) => (
            <ChoiceChip
              key={minutes}
              label={presetLabel(minutes)}
              selected={parsedDuration.ok && parsedDuration.minutes === minutes}
              disabled={submittingLog}
              onPress={() => {
                setDurationText(String(minutes));
                setValidationError(null);
              }}
            />
          ))}
        </View>

        <TextInput
          accessibilityLabel={t('teamwork.time.form.durationInputA11y')}
          value={durationText}
          onChangeText={(value) => {
            setDurationText(value);
            if (validationError) setValidationError(null);
          }}
          placeholder={t('teamwork.time.form.durationPlaceholder')}
          placeholderTextColor={palette.muted}
          editable={!submittingLog}
          returnKeyType="done"
          style={[
            styles.input,
            {
              minHeight: 48,
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
            },
          ]}
        />

        {parsedDuration.ok ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.time.form.durationPreview', {
              hours: formatHoursLabel(parsedDuration.minutes, locale),
              minutes: String(parsedDuration.minutes),
            })}
          </Text>
        ) : null}

        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('teamwork.time.form.dateLabel')}
        </Text>
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.time.form.dateToday')}
            selected={dateMode === 'today'}
            disabled={submittingLog}
            onPress={() => {
              setDateMode('today');
              setValidationError(null);
            }}
          />
          <ChoiceChip
            label={t('teamwork.time.form.dateYesterday')}
            selected={dateMode === 'yesterday'}
            disabled={submittingLog}
            onPress={() => {
              setDateMode('yesterday');
              setValidationError(null);
            }}
          />
          <ChoiceChip
            label={t('teamwork.time.form.dateCustom')}
            selected={dateMode === 'custom'}
            disabled={submittingLog}
            onPress={() => {
              setDateMode('custom');
              setCustomDateText(todayIso);
              setValidationError(null);
            }}
          />
        </View>

        {dateMode === 'custom' ? (
          <TextInput
            accessibilityLabel={t('teamwork.time.form.dateInputA11y')}
            value={customDateText}
            onChangeText={(value) => {
              setCustomDateText(value);
              if (validationError) setValidationError(null);
            }}
            placeholder={t('teamwork.time.form.datePlaceholder')}
            placeholderTextColor={palette.muted}
            editable={!submittingLog}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              styles.input,
              {
                minHeight: 48,
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />
        ) : null}

        <CheckboxRow
          label={t('teamwork.time.form.billableLabel')}
          checked={billable}
          disabled={submittingLog || startingTimer}
          onToggle={() => setBillable((prev) => !prev)}
        />

        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('teamwork.time.form.noteLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('teamwork.time.form.noteInputA11y')}
          value={note}
          onChangeText={(value) => {
            setNote(value);
            if (validationError) setValidationError(null);
          }}
          placeholder={t('teamwork.time.form.notePlaceholder')}
          placeholderTextColor={palette.muted}
          editable={!submittingLog && !startingTimer}
          multiline
          maxLength={PROJECT_TIME_NOTE_MAX}
          textAlignVertical="top"
          style={[
            styles.input,
            {
              minHeight: 76,
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
            },
          ]}
        />

        {validationError ? <Body tone="danger">{validationError}</Body> : null}

        <PrimaryButton
          label={
            submittingLog ? t('teamwork.time.form.submitting') : t('teamwork.time.form.submit')
          }
          busy={submittingLog}
          disabled={
            submittingLog || !canSaveOffline || projectsModuleOff || !selectedProject
          }
          onPress={() => void handleQuickLogSubmit()}
        />
      </View>

      <View style={styles.row}>
        <SectionHeading>
          {t('teamwork.time.queue.heading', { count: String(queuedOps.length) })}
        </SectionHeading>
        {queuedOps.length > 0 ? (
          <SecondaryButton
            label={
              syncingQueue ? t('teamwork.time.queue.syncing') : t('teamwork.time.queue.syncNow')
            }
            busy={syncingQueue}
            disabled={isOfflineOrReadOnly || syncingQueue}
            onPress={onSyncQueueNow}
          />
        ) : null}
      </View>

      {queuedOps.length === 0 ? (
        <Body tone="muted">{t('teamwork.time.queue.empty')}</Body>
      ) : (
        queuedOps.map((op) => {
          const statusLabel =
            op.status === 'syncing'
              ? t('teamwork.queue.statusSyncing')
              : op.status === 'failed'
                ? t('teamwork.queue.statusFailed')
                : t('teamwork.queue.statusPending');
          const statusTone =
            op.status === 'failed' ? 'danger' : op.status === 'syncing' ? 'info' : 'warn';
          const opMinutes = op.kind === 'log-time' ? op.durationMinutes : op.estimatedMinutes;

          return (
            <View
              key={op.id}
              style={[
                styles.card,
                {
                  backgroundColor: palette.surface,
                  borderColor: op.status === 'failed' ? palette.danger : palette.border,
                },
              ]}
            >
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    op.kind === 'log-time'
                      ? t('teamwork.time.queue.kindLog')
                      : t('teamwork.time.queue.kindStop')
                  }
                  tone="info"
                />
                <Badge label={statusLabel} tone={statusTone} />
                {op.billable ? (
                  <Badge label={t('teamwork.time.queue.billableBadge')} tone="success" />
                ) : null}
              </View>

              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {op.taskTitle ? `${op.projectName} / ${op.taskTitle}` : op.projectName}
              </Text>

              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {formatHoursLabel(opMinutes, locale)}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {formatDateShort(
                    Number.isFinite(Date.parse(op.startedAt))
                      ? todayIsoInTimeZone(timeZone, Date.parse(op.startedAt))
                      : op.startedAt.slice(0, 10),
                    locale,
                  )}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.queue.savedAt', {
                    time: formatDateTimeShort(op.createdAt, locale),
                  })}
                </Text>
              </View>

              {op.note ? (
                <Text numberOfLines={2} style={[styles.meta, { color: palette.muted }]}>
                  {op.note}
                </Text>
              ) : null}

              {op.attempts > 0 ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.queue.retryCount', { attempts: String(op.attempts) })}
                </Text>
              ) : null}

              {op.lastErrorMessage ? <Body tone="danger">{op.lastErrorMessage}</Body> : null}

              <View style={styles.actionsRow}>
                {op.retryable ? (
                  <SecondaryButton
                    label={t('teamwork.time.queue.retry')}
                    accessibilityLabel={t('teamwork.time.queue.retryA11y', {
                      project: op.projectName,
                    })}
                    disabled={isOfflineOrReadOnly || syncingQueue || op.status === 'syncing'}
                    onPress={() => onRetryQueuedOp(op.id)}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.time.queue.discard')}
                  accessibilityLabel={t('teamwork.time.queue.discardA11y', {
                    project: op.projectName,
                  })}
                  disabled={syncingQueue || op.status === 'syncing'}
                  onPress={() => onDiscardQueuedOp(op.id)}
                />
              </View>
            </View>
          );
        })
      )}

      <Text style={[styles.meta, { color: palette.muted }]}>{t('teamwork.time.aiOffHint')}</Text>
    </ScrollView>
  );
}
