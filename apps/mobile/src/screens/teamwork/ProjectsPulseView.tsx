// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Active Projects Pulse list, project board tasks, 1-tap status toggle, and quick comment composer (issue #10618).
// Core works 100% with AI off; exposes renderProjectCatchupSlot in the project detail header for Wave 34C Slice 3.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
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
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type { TimeLogTarget } from './QuickTimeLogSheet.tsx';
import type {
  CachedProjectBoardSnapshot,
  CachedProjectBoardTask,
  CachedProjectPulseItem,
  CachedTaskStatus,
  CachedTeamworkProjectsSnapshot,
} from './projects-cache.ts';
import {
  MAX_PROJECT_TASK_COMMENT_LEN,
  SELECTABLE_TASK_STATUSES,
  computeProjectProgressPct,
  countBoardTasksByFilter,
  filterBoardTasks,
  projectCostAlertLabelKey,
  projectCostAlertTone,
  projectHealthLabelKey,
  projectHealthTone,
  projectStatusLabelKey,
  projectStatusTone,
  taskStatusLabelKey,
  taskStatusTone,
  validateProjectTaskComment,
  type ProjectTaskCommentItem,
  type ProjectTaskFilterMode,
} from './projects-model.ts';

export interface ProjectCatchupSlotContext {
  projectId: string;
  projectName: string;
  isOfflineOrReadOnly: boolean;
  canManage?: boolean | undefined;
}

export interface ProjectsPulseViewProps {
  locale: Locale;
  snapshot: CachedTeamworkProjectsSnapshot | null;
  selectedProjectId: string | null;
  selectedBoard: CachedProjectBoardSnapshot | null;
  boardLoading: boolean;
  boardErrorText: string | null;
  boardNeedsMfa?: boolean | undefined;
  verifyingMfa?: boolean | undefined;
  mfaFeedback?: string | null | undefined;
  onVerifyMfa?: (() => void) | undefined;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
  isManager: boolean;
  busyTaskIds: ReadonlySet<string>;
  commentingTaskIds: ReadonlySet<string>;
  taskCommentsByTaskId: Readonly<Record<string, readonly ProjectTaskCommentItem[]>>;
  loadingCommentsTaskIds: ReadonlySet<string>;
  commentsErrorByTaskId: Readonly<Record<string, string | null>>;
  feedback: TeamworkFeedbackBanner | null;
  dailyBriefSlot?: ReactNode | undefined;
  renderProjectCatchupSlot?: ((context: ProjectCatchupSlotContext) => ReactNode) | undefined;
  /** Optional header action slot reserved for Wave 35C Slice 3 (e.g., quick task creation); core works 100% when omitted. */
  renderHeaderActionSlot?: ((context: ProjectCatchupSlotContext) => ReactNode) | undefined;
  pendingPhotoCountByTaskId?: Readonly<Record<string, number>> | undefined;
  onRefresh: () => void;
  onSelectProject: (projectId: string) => void;
  onBackToProjectsList: () => void;
  onOpenApprovals?: (() => void) | undefined;
  onOpenTimeLog?: ((target: TimeLogTarget) => void) | undefined;
  onOpenFieldOps?:
    | ((context: {
        projectId: string;
        projectName: string;
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenSnagsWarranty?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenBoq?:
    | ((context: {
        projectId: string;
        projectName: string;
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenSubcontracts?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenMaterialReceipts?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenPunchHandover?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenEquipment?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenDrawings?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenProofs?:
    | ((context: {
        projectId: string;
        projectName: string;
        canManage: boolean;
        canWrite: boolean;
      }) => void)
    | undefined;
  onOpenSiteLogs?:
    | ((context: {
        projectId: string;
        projectName: string;
        projectStatus: CachedProjectPulseItem['status'];
        canManage: boolean;
        canWrite: boolean;
        canAdvise?: boolean | undefined;
      }) => void)
    | undefined;
  onOpenTaskDetail?:
    | ((
        projectId: string,
        projectName: string,
        task: CachedProjectBoardTask,
        canWrite: boolean,
      ) => void)
    | undefined;
  onToggleTaskStatus: (projectId: string, task: CachedProjectBoardTask) => void;
  onSelectTaskStatus: (
    projectId: string,
    task: CachedProjectBoardTask,
    status: CachedTaskStatus,
  ) => void;
  onExpandTaskComments: (taskId: string) => void;
  onSubmitTaskComment: (projectId: string, taskId: string, body: string) => Promise<boolean>;
}

export function ProjectsPulseView(props: ProjectsPulseViewProps) {
  const {
    locale,
    snapshot,
    selectedProjectId,
    selectedBoard,
    boardLoading,
    boardErrorText,
    boardNeedsMfa = false,
    verifyingMfa = false,
    mfaFeedback = null,
    onVerifyMfa,
    refreshing,
    isOfflineOrReadOnly,
    isManager,
    busyTaskIds,
    commentingTaskIds,
    taskCommentsByTaskId,
    loadingCommentsTaskIds,
    commentsErrorByTaskId,
    feedback,
    dailyBriefSlot,
    renderProjectCatchupSlot,
    renderHeaderActionSlot,
    pendingPhotoCountByTaskId,
    onRefresh,
    onSelectProject,
    onBackToProjectsList,
    onOpenApprovals,
    onOpenTimeLog,
    onOpenFieldOps,
    onOpenSnagsWarranty,
    onOpenBoq,
    onOpenSubcontracts,
    onOpenMaterialReceipts,
    onOpenPunchHandover,
    onOpenEquipment,
    onOpenDrawings,
    onOpenProofs,
    onOpenSiteLogs,
    onOpenTaskDetail,
    onToggleTaskStatus,
    onSelectTaskStatus,
    onExpandTaskComments,
    onSubmitTaskComment,
  } = props;
  const palette = usePalette();

  const [taskFilter, setTaskFilter] = useState<ProjectTaskFilterMode>('all');
  const [expandedStatusTaskId, setExpandedStatusTaskId] = useState<string | null>(null);
  const [expandedCommentsTaskId, setExpandedCommentsTaskId] = useState<string | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [commentValidationError, setCommentValidationError] = useState<Record<string, string | null>>({});

  useEffect(() => {
    setTaskFilter('all');
    setExpandedStatusTaskId(null);
    setExpandedCommentsTaskId(null);
    setCommentValidationError({});
  }, [selectedProjectId]);

  const selectedProjectSummary = useMemo<CachedProjectPulseItem | null>(
    () => (selectedProjectId ? snapshot?.projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [selectedProjectId, snapshot],
  );

  const boardTasks = useMemo(() => selectedBoard?.tasks ?? [], [selectedBoard]);
  const taskCounts = useMemo(() => countBoardTasksByFilter(boardTasks), [boardTasks]);
  const visibleTasks = useMemo(
    () => filterBoardTasks(boardTasks, taskFilter),
    [boardTasks, taskFilter],
  );

  async function handleCommentSubmit(projectId: string, taskId: string) {
    if (isOfflineOrReadOnly) return;
    const raw = commentDrafts[taskId] ?? '';
    const validated = validateProjectTaskComment(raw);
    if (!validated.ok) {
      const errorText =
        validated.reason === 'too_long'
          ? t('teamwork.projects.comments.validationTooLong', {
              max: String(validated.max ?? MAX_PROJECT_TASK_COMMENT_LEN),
            })
          : validated.reason === 'control_chars'
            ? t('teamwork.projects.comments.validationControlChars')
            : t('teamwork.projects.comments.validationEmpty');
      setCommentValidationError((prev) => ({ ...prev, [taskId]: errorText }));
      return;
    }
    setCommentValidationError((prev) => ({ ...prev, [taskId]: null }));
    const posted = await onSubmitTaskComment(projectId, taskId, validated.body);
    if (posted) {
      setCommentDrafts((prev) => ({ ...prev, [taskId]: '' }));
    }
  }

  function renderProgressBar(pct: number) {
    return (
      <View
        style={{
          height: 6,
          borderRadius: 3,
          backgroundColor: palette.border,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            height: 6,
            width: `${pct}%`,
            backgroundColor: palette.primary,
          }}
        />
      </View>
    );
  }

  function renderProjectCard(project: CachedProjectPulseItem) {
    const totalTasks = project.openTaskCount + project.doneTaskCount;
    const progressPct = computeProjectProgressPct(project.openTaskCount, project.doneTaskCount);
    const costAlertKey =
      isManager && project.canManage ? projectCostAlertLabelKey(project.costAlertTier) : null;
    const targetText = project.targetOn
      ? t('teamwork.projects.targetOn', { date: formatDateShort(project.targetOn, locale) })
      : null;

    return (
      <View
        key={project.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor:
              project.healthStatus === 'off_track' || (costAlertKey && project.costAlertTier === 'over_100')
                ? palette.danger
                : palette.border,
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('teamwork.projects.openProjectA11y', { name: project.name })}
          onPress={() => onSelectProject(project.id)}
          style={{ minHeight: 48, gap: 8 }}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>{project.name}</Text>

          <View style={styles.actionsRow}>
            <Badge label={t(projectStatusLabelKey(project.status))} tone={projectStatusTone(project.status)} />
            {project.healthStatus ? (
              <Badge
                label={t(projectHealthLabelKey(project.healthStatus))}
                tone={projectHealthTone(project.healthStatus)}
              />
            ) : null}
            {costAlertKey ? (
              <Badge label={t(costAlertKey)} tone={projectCostAlertTone(project.costAlertTier)} />
            ) : null}
          </View>

          <View style={{ gap: 4 }}>
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('teamwork.projects.progressSummary', {
                pct: String(progressPct),
                done: String(project.doneTaskCount),
                total: String(totalTasks),
              })}
            </Text>
            {renderProgressBar(progressPct)}
          </View>

          <View style={styles.row}>
            {targetText ? (
              <Text style={[styles.meta, { color: palette.muted }]}>{targetText}</Text>
            ) : null}
            {project.ownerName ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.projects.ownerLabel', { name: project.ownerName })}
              </Text>
            ) : null}
          </View>
        </Pressable>

        {onOpenTimeLog ||
        onOpenProofs ||
        onOpenSiteLogs ||
        onOpenPunchHandover ||
        onOpenEquipment ||
        onOpenDrawings ||
        (onOpenMaterialReceipts && project.canManage) ? (
          <View style={styles.actionsRow}>
            {onOpenTimeLog ? (
              <SecondaryButton
                label={t('teamwork.time.trigger')}
                accessibilityLabel={t('teamwork.time.projectTriggerA11y', { name: project.name })}
                onPress={() =>
                  onOpenTimeLog({
                    projectId: project.id,
                    projectName: project.name,
                  })
                }
              />
            ) : null}
            {onOpenMaterialReceipts && project.canManage ? (
              <SecondaryButton
                label={t('teamwork.materials.trigger')}
                accessibilityLabel={t('teamwork.materials.triggerA11y', { name: project.name })}
                onPress={() =>
                  onOpenMaterialReceipts({
                    projectId: project.id,
                    projectName: project.name,
                    projectStatus: project.status,
                    canManage: project.canManage,
                    canWrite: snapshot?.canWrite ?? false,
                  })
                }
              />
            ) : null}
            {onOpenPunchHandover ? (
              <SecondaryButton
                label={t('teamwork.punchHandover.trigger')}
                accessibilityLabel={t('teamwork.punchHandover.triggerA11y', {
                  name: project.name,
                })}
                onPress={() =>
                  onOpenPunchHandover({
                    projectId: project.id,
                    projectName: project.name,
                    projectStatus: project.status,
                    canManage: project.canManage,
                    canWrite: snapshot?.canWrite ?? false,
                  })
                }
              />
            ) : null}
            {onOpenEquipment ? (
              <SecondaryButton
                label={t('teamwork.equipment.trigger')}
                accessibilityLabel={t('teamwork.equipment.triggerA11y', {
                  name: project.name,
                })}
                onPress={() =>
                  onOpenEquipment({
                    projectId: project.id,
                    projectName: project.name,
                    projectStatus: project.status,
                    canManage: project.canManage,
                    canWrite: snapshot?.canWrite ?? false,
                  })
                }
              />
            ) : null}
            {onOpenDrawings ? (
              <SecondaryButton
                label={t('teamwork.drawings.openButton')}
                accessibilityLabel={t('teamwork.drawings.triggerA11y', {
                  name: project.name,
                })}
                onPress={() =>
                  onOpenDrawings({
                    projectId: project.id,
                    projectName: project.name,
                    projectStatus: project.status,
                    canManage: project.canManage,
                    canWrite: snapshot?.canWrite ?? false,
                  })
                }
              />
            ) : null}
            {onOpenProofs ? (
              <SecondaryButton
                label={t('teamwork.proofs.trigger')}
                accessibilityLabel={t('teamwork.proofs.triggerA11y', { name: project.name })}
                onPress={() =>
                  onOpenProofs({
                    projectId: project.id,
                    projectName: project.name,
                    canManage: project.canManage,
                    canWrite: snapshot?.canWrite ?? false,
                  })
                }
              />
            ) : null}
            {onOpenSiteLogs ? (
              <SecondaryButton
                label={t('teamwork.siteLogs.trigger')}
                accessibilityLabel={t('teamwork.siteLogs.triggerA11y', { name: project.name })}
                onPress={() =>
                  onOpenSiteLogs({
                    projectId: project.id,
                    projectName: project.name,
                    projectStatus: project.status,
                    canManage: project.canManage,
                    canWrite: snapshot?.canWrite ?? false,
                    canAdvise: project.canManage || (snapshot?.canWrite ?? false),
                  })
                }
              />
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  function renderTaskCard(
    projectId: string,
    projectName: string,
    task: CachedProjectBoardTask,
    canWrite: boolean,
  ) {
    const isBusy = busyTaskIds.has(task.id);
    const isDone = task.status === 'done';
    const statusPickerOpen = expandedStatusTaskId === task.id && !isOfflineOrReadOnly && canWrite;
    const commentsOpen = expandedCommentsTaskId === task.id;
    const isCommenting = commentingTaskIds.has(task.id);
    const isLoadingComments = loadingCommentsTaskIds.has(task.id);
    const loadedComments = taskCommentsByTaskId[task.id] ?? [];
    const commentsError = commentsErrorByTaskId[task.id] ?? null;
    const draft = commentDrafts[task.id] ?? '';
    const validationError = commentValidationError[task.id] ?? null;
    const heading = task.taskKey ? `[${task.taskKey}] ${task.title}` : task.title;
    const dueFormatted = task.due ? formatDateShort(task.due, locale) : null;
    const pendingPhotoCount = pendingPhotoCountByTaskId?.[task.id] ?? 0;

    return (
      <View
        key={task.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: palette.border,
          },
        ]}
      >
        {(() => {
          const headerContent = (
            <>
              <Text style={[styles.cardTitle, { color: palette.text }]}>{heading}</Text>
              <View style={styles.actionsRow}>
                <Badge label={t(taskStatusLabelKey(task.status))} tone={taskStatusTone(task.status)} />
                {task.stepsTotal > 0 ? (
                  <Badge
                    label={t('teamwork.item.stepsProgress', {
                      done: String(task.stepsDone),
                      total: String(task.stepsTotal),
                    })}
                    tone="info"
                  />
                ) : null}
                {pendingPhotoCount > 0 ? (
                  <Badge
                    label={t('teamwork.taskDetail.pendingPhotosBadge', {
                      count: String(pendingPhotoCount),
                    })}
                    tone="warn"
                  />
                ) : null}
                {task.tainted ? (
                  <Badge label={t('teamwork.projects.taskTaintedBadge')} tone="warn" />
                ) : null}
              </View>
            </>
          );

          return onOpenTaskDetail ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('teamwork.taskDetail.openButtonA11y', { title: task.title })}
              onPress={() => onOpenTaskDetail(projectId, projectName, task, canWrite)}
              style={{ minHeight: 48, gap: 6, justifyContent: 'center' }}
            >
              {headerContent}
              <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
                {t('teamwork.taskDetail.openButton')}
              </Text>
            </Pressable>
          ) : (
            headerContent
          );
        })()}

        <View style={styles.row}>
          {task.assigneeName ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.projects.taskAssignee', { name: task.assigneeName })}
            </Text>
          ) : null}
          {dueFormatted ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.item.dueOn', { date: dueFormatted })}
            </Text>
          ) : null}
        </View>

        <View style={styles.actionsRow}>
          {canWrite ? (
            isDone ? (
              <SecondaryButton
                label={isBusy ? t('teamwork.projects.action.savingStatus') : t('teamwork.projects.action.reopen')}
                accessibilityLabel={t('teamwork.projects.action.toggleA11y', { title: task.title })}
                busy={isBusy}
                disabled={isOfflineOrReadOnly || isBusy}
                onPress={() => onToggleTaskStatus(projectId, task)}
              />
            ) : (
              <PrimaryButton
                label={isBusy ? t('teamwork.projects.action.savingStatus') : t('teamwork.projects.action.markDone')}
                accessibilityLabel={t('teamwork.projects.action.toggleA11y', { title: task.title })}
                busy={isBusy}
                disabled={isOfflineOrReadOnly || isBusy}
                onPress={() => onToggleTaskStatus(projectId, task)}
              />
            )
          ) : null}

          {canWrite ? (
            <SecondaryButton
              label={t('teamwork.projects.action.chooseStatus')}
              accessibilityLabel={t('teamwork.projects.action.chooseStatusA11y', { title: task.title })}
              expanded={statusPickerOpen}
              disabled={isOfflineOrReadOnly || isBusy}
              onPress={() =>
                setExpandedStatusTaskId((prev) => (prev === task.id ? null : task.id))
              }
            />
          ) : null}

          <SecondaryButton
            label={
              task.commentCount > 0
                ? t('teamwork.projects.action.commentsCount', { count: String(task.commentCount) })
                : t('teamwork.projects.action.comments')
            }
            accessibilityLabel={t('teamwork.projects.action.commentsA11y', { title: task.title })}
            expanded={commentsOpen}
            onPress={() => {
              const nextOpen = expandedCommentsTaskId !== task.id;
              setExpandedCommentsTaskId(nextOpen ? task.id : null);
              if (nextOpen && !isOfflineOrReadOnly) {
                onExpandTaskComments(task.id);
              }
            }}
          />

          {onOpenTimeLog ? (
            <SecondaryButton
              label={t('teamwork.time.trigger')}
              accessibilityLabel={t('teamwork.time.taskTriggerA11y', { title: task.title })}
              onPress={() =>
                onOpenTimeLog({
                  projectId,
                  projectName,
                  taskId: task.id,
                  taskTitle: task.title,
                })
              }
            />
          ) : null}
        </View>

        {statusPickerOpen ? (
          <View style={[styles.actionsRow, { paddingTop: 4 }]}>
            {SELECTABLE_TASK_STATUSES.map((statusOption) => (
              <ChoiceChip
                key={statusOption}
                label={t(taskStatusLabelKey(statusOption))}
                selected={task.status === statusOption}
                disabled={isOfflineOrReadOnly || isBusy}
                onPress={() => {
                  setExpandedStatusTaskId(null);
                  if (task.status !== statusOption) {
                    onSelectTaskStatus(projectId, task, statusOption);
                  }
                }}
              />
            ))}
          </View>
        ) : null}

        {commentsOpen ? (
          <View
            style={{
              borderTopWidth: 1,
              borderTopColor: palette.border,
              paddingTop: 10,
              gap: 8,
            }}
          >
            {isLoadingComments ? (
              <View style={styles.row}>
                <ActivityIndicator accessibilityLabel={t('teamwork.projects.comments.loading')} />
                <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                  {t('teamwork.projects.comments.loading')}
                </Text>
              </View>
            ) : commentsError ? (
              <Banner tone="warn">
                <Body tone="warning">{commentsError}</Body>
                {!isOfflineOrReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => onExpandTaskComments(task.id)}
                  />
                ) : null}
              </Banner>
            ) : isOfflineOrReadOnly && loadedComments.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.projects.comments.offlineHint')}
              </Text>
            ) : loadedComments.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.projects.comments.empty')}
              </Text>
            ) : (
              <View style={{ gap: 6 }}>
                {loadedComments.map((comment) => (
                  <View
                    key={comment.id}
                    style={{
                      borderWidth: 1,
                      borderColor: palette.border,
                      borderRadius: 8,
                      padding: 10,
                      gap: 4,
                      backgroundColor: palette.background,
                    }}
                  >
                    <Text style={[styles.body, { color: palette.text }]}>{comment.body}</Text>
                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {formatDateTimeShort(comment.createdAt, locale)}
                      </Text>
                      {comment.tainted ? (
                        <Badge label={t('teamwork.projects.taskTaintedBadge')} tone="warn" />
                      ) : null}
                    </View>
                  </View>
                ))}
              </View>
            )}

            {canWrite ? (
              <View style={{ gap: 8 }}>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: validationError ? palette.danger : palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={draft}
                  onChangeText={(text) => {
                    setCommentDrafts((prev) => ({ ...prev, [task.id]: text }));
                    if (validationError) {
                      setCommentValidationError((prev) => ({ ...prev, [task.id]: null }));
                    }
                  }}
                  placeholder={t('teamwork.projects.comments.placeholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('teamwork.projects.comments.inputA11y')}
                  multiline
                  maxLength={MAX_PROJECT_TASK_COMMENT_LEN}
                  editable={!isOfflineOrReadOnly && !isCommenting}
                />
                {validationError ? <Body tone="danger">{validationError}</Body> : null}
                {isOfflineOrReadOnly ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.projects.offlineWriteHint')}
                  </Text>
                ) : null}
                <PrimaryButton
                  label={
                    isCommenting
                      ? t('teamwork.projects.comments.submitting')
                      : t('teamwork.projects.comments.submit')
                  }
                  busy={isCommenting}
                  disabled={isOfflineOrReadOnly || isCommenting || draft.trim().length === 0}
                  onPress={() => void handleCommentSubmit(projectId, task.id)}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  if (selectedProjectId) {
    const headerName = selectedBoard?.projectName ?? selectedProjectSummary?.name ?? '';
    const headerStatus = selectedBoard?.status ?? selectedProjectSummary?.status ?? 'active';
    const headerHealth = selectedBoard?.healthStatus ?? selectedProjectSummary?.healthStatus ?? null;
    const headerTargetOn = selectedBoard?.targetOn ?? selectedProjectSummary?.targetOn ?? null;
    const headerOwnerName = selectedBoard?.ownerName ?? selectedProjectSummary?.ownerName ?? null;
    const headerCanManage = selectedBoard?.canManage ?? selectedProjectSummary?.canManage ?? false;
    const headerCostTier =
      isManager && headerCanManage
        ? (selectedBoard?.costAlertTier ?? selectedProjectSummary?.costAlertTier ?? 'none')
        : 'none';
    const headerCostKey = projectCostAlertLabelKey(headerCostTier);
    const headerCanWrite = selectedBoard?.canWrite ?? snapshot?.canWrite ?? false;

    const useSummaryCounts = Boolean(selectedBoard?.truncated && selectedProjectSummary);
    const openCount =
      selectedBoard && !useSummaryCounts
        ? taskCounts.open
        : (selectedProjectSummary?.openTaskCount ?? taskCounts.open);
    const doneCount =
      selectedBoard && !useSummaryCounts
        ? taskCounts.done
        : (selectedProjectSummary?.doneTaskCount ?? taskCounts.done);
    const totalCount = openCount + doneCount;
    const progressPct = computeProjectProgressPct(openCount, doneCount);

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
        <View style={styles.row}>
          <SecondaryButton
            label={t('teamwork.projects.backToList')}
            onPress={onBackToProjectsList}
          />
        </View>

        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          {headerName ? (
            <SectionHeading>{headerName}</SectionHeading>
          ) : null}

          <View style={styles.actionsRow}>
            <Badge label={t(projectStatusLabelKey(headerStatus))} tone={projectStatusTone(headerStatus)} />
            {headerHealth ? (
              <Badge
                label={t(projectHealthLabelKey(headerHealth))}
                tone={projectHealthTone(headerHealth)}
              />
            ) : null}
            {headerCostKey ? (
              <Badge label={t(headerCostKey)} tone={projectCostAlertTone(headerCostTier)} />
            ) : null}
          </View>

          <View style={{ gap: 4 }}>
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('teamwork.projects.progressSummary', {
                pct: String(progressPct),
                done: String(doneCount),
                total: String(totalCount),
              })}
            </Text>
            {renderProgressBar(progressPct)}
          </View>

          <View style={styles.row}>
            {headerTargetOn ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.projects.targetOn', { date: formatDateShort(headerTargetOn, locale) })}
              </Text>
            ) : null}
            {headerOwnerName ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.projects.ownerLabel', { name: headerOwnerName })}
              </Text>
            ) : null}
          </View>

          {(onOpenTimeLog && headerName) ||
          (onOpenFieldOps && headerName) ||
          (onOpenSnagsWarranty && headerName) ||
          (onOpenBoq && headerName && headerCanManage) ||
          (onOpenSubcontracts && headerName && headerCanManage) ||
          (onOpenMaterialReceipts && headerName && headerCanManage) ||
          (onOpenPunchHandover && headerName) ||
          (onOpenEquipment && headerName) ||
          (onOpenDrawings && headerName) ||
          (onOpenProofs && headerName) ||
          (onOpenSiteLogs && headerName) ||
          renderHeaderActionSlot ? (
            <View style={styles.actionsRow}>
              {onOpenTimeLog && headerName ? (
                <SecondaryButton
                  label={t('teamwork.time.trigger')}
                  accessibilityLabel={t('teamwork.time.projectTriggerA11y', { name: headerName })}
                  onPress={() =>
                    onOpenTimeLog({
                      projectId: selectedProjectId,
                      projectName: headerName,
                    })
                  }
                />
              ) : null}
              {onOpenFieldOps && headerName ? (
                <SecondaryButton
                  label={t('teamwork.fieldOps.trigger')}
                  accessibilityLabel={t('teamwork.fieldOps.triggerA11y', { name: headerName })}
                  onPress={() =>
                    onOpenFieldOps({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenSnagsWarranty && headerName ? (
                <SecondaryButton
                  label={t('teamwork.snagsWarranty.trigger')}
                  accessibilityLabel={t('teamwork.snagsWarranty.triggerA11y', {
                    name: headerName,
                  })}
                  onPress={() =>
                    onOpenSnagsWarranty({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenBoq && headerName && headerCanManage ? (
                <SecondaryButton
                  label={t('teamwork.boq.trigger')}
                  accessibilityLabel={t('teamwork.boq.triggerA11y', { name: headerName })}
                  onPress={() =>
                    onOpenBoq({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenSubcontracts && headerName && headerCanManage ? (
                <SecondaryButton
                  label={t('teamwork.subcontracts.trigger')}
                  accessibilityLabel={t('teamwork.subcontracts.triggerA11y', {
                    name: headerName,
                  })}
                  onPress={() =>
                    onOpenSubcontracts({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenMaterialReceipts && headerName && headerCanManage ? (
                <SecondaryButton
                  label={t('teamwork.materials.trigger')}
                  accessibilityLabel={t('teamwork.materials.triggerA11y', {
                    name: headerName,
                  })}
                  onPress={() =>
                    onOpenMaterialReceipts({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenPunchHandover && headerName ? (
                <SecondaryButton
                  label={t('teamwork.punchHandover.trigger')}
                  accessibilityLabel={t('teamwork.punchHandover.triggerA11y', {
                    name: headerName,
                  })}
                  onPress={() =>
                    onOpenPunchHandover({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenEquipment && headerName ? (
                <SecondaryButton
                  label={t('teamwork.equipment.trigger')}
                  accessibilityLabel={t('teamwork.equipment.triggerA11y', {
                    name: headerName,
                  })}
                  onPress={() =>
                    onOpenEquipment({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenDrawings && headerName ? (
                <SecondaryButton
                  label={t('teamwork.drawings.openButton')}
                  accessibilityLabel={t('teamwork.drawings.triggerA11y', {
                    name: headerName,
                  })}
                  onPress={() =>
                    onOpenDrawings({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenProofs && headerName ? (
                <SecondaryButton
                  label={t('teamwork.proofs.trigger')}
                  accessibilityLabel={t('teamwork.proofs.triggerA11y', { name: headerName })}
                  onPress={() =>
                    onOpenProofs({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                    })
                  }
                />
              ) : null}
              {onOpenSiteLogs && headerName ? (
                <SecondaryButton
                  label={t('teamwork.siteLogs.trigger')}
                  accessibilityLabel={t('teamwork.siteLogs.triggerA11y', { name: headerName })}
                  onPress={() =>
                    onOpenSiteLogs({
                      projectId: selectedProjectId,
                      projectName: headerName,
                      projectStatus: headerStatus,
                      canManage: headerCanManage,
                      canWrite: headerCanWrite,
                      canAdvise: headerCanManage || headerCanWrite || (snapshot?.canWrite ?? false),
                    })
                  }
                />
              ) : null}
              {renderHeaderActionSlot
                ? renderHeaderActionSlot({
                    projectId: selectedProjectId,
                    projectName: headerName,
                    isOfflineOrReadOnly,
                    canManage: headerCanManage,
                  })
                : null}
            </View>
          ) : null}

          {renderProjectCatchupSlot
            ? renderProjectCatchupSlot({
                projectId: selectedProjectId,
                projectName: headerName,
                isOfflineOrReadOnly,
                canManage: headerCanManage,
              })
            : null}
        </View>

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

        {isOfflineOrReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">
              {selectedBoard
                ? t('teamwork.projects.offlineBanner', {
                    time: formatDateTimeShort(selectedBoard.savedAt, locale),
                  })
                : t('teamwork.projects.offlineBoardNoCache')}
            </Body>
          </Banner>
        ) : null}

        {boardLoading && !selectedBoard ? (
          <View style={{ alignItems: 'center', paddingVertical: 24, gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('teamwork.projects.loadingBoard')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.projects.loadingBoard')}
            </Text>
          </View>
        ) : boardErrorText && !selectedBoard ? (
          <Banner tone="danger">
            <Body tone="danger">{boardErrorText}</Body>
            {boardNeedsMfa && mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
            {boardNeedsMfa && onVerifyMfa ? (
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={onVerifyMfa}
              />
            ) : !isOfflineOrReadOnly ? (
              <PrimaryButton label={t('teamwork.refresh')} onPress={onRefresh} />
            ) : null}
          </Banner>
        ) : selectedBoard ? (
          <>
            {boardErrorText ? (
              <Banner tone={boardNeedsMfa ? 'danger' : 'warn'}>
                <Body tone={boardNeedsMfa ? 'danger' : 'warning'}>{boardErrorText}</Body>
                {boardNeedsMfa && mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
                {boardNeedsMfa && onVerifyMfa ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={onVerifyMfa}
                  />
                ) : null}
              </Banner>
            ) : null}

            <View style={styles.actionsRow} accessibilityRole="tablist">
              <ChoiceChip
                accessibilityRole="tab"
                label={t('teamwork.projects.filter.all', { count: String(taskCounts.all) })}
                selected={taskFilter === 'all'}
                onPress={() => setTaskFilter('all')}
              />
              <ChoiceChip
                accessibilityRole="tab"
                label={t('teamwork.projects.filter.open', { count: String(taskCounts.open) })}
                selected={taskFilter === 'open'}
                onPress={() => setTaskFilter('open')}
              />
              <ChoiceChip
                accessibilityRole="tab"
                label={t('teamwork.projects.filter.done', { count: String(taskCounts.done) })}
                selected={taskFilter === 'done'}
                onPress={() => setTaskFilter('done')}
              />
            </View>

            {visibleTasks.length === 0 ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {t('teamwork.projects.tasksEmptyTitle')}
                </Text>
                <Body tone="muted">{t('teamwork.projects.tasksEmptyBody')}</Body>
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                {visibleTasks.map((task) =>
                  renderTaskCard(selectedProjectId, headerName, task, headerCanWrite),
                )}
              </View>
            )}

            {selectedBoard.truncated ? (
              <Body tone="muted">{t('teamwork.projects.tasksTruncatedHint')}</Body>
            ) : null}

            {!isOfflineOrReadOnly ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.projects.cachedHint', {
                  time: formatDateTimeShort(selectedBoard.savedAt, locale),
                })}
              </Text>
            ) : null}
          </>
        ) : null}

        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.projects.aiOffHint')}
        </Text>
      </ScrollView>
    );
  }

  const projects = snapshot?.projects ?? [];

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
      {dailyBriefSlot}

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

      {isOfflineOrReadOnly && snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.projects.offlineBanner', {
              time: formatDateTimeShort(snapshot.savedAt, locale),
            })}
          </Body>
        </Banner>
      ) : null}

      {isManager && onOpenApprovals ? (
        <PrimaryButton
          label={t('teamwork.projects.openApprovals')}
          accessibilityLabel={t('teamwork.projects.openApprovalsA11y')}
          onPress={onOpenApprovals}
        />
      ) : null}

      {projects.length === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.projects.emptyTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.projects.emptyBody')}</Body>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {projects.map(renderProjectCard)}
        </View>
      )}

      {snapshot?.truncated ? (
        <Body tone="muted">{t('teamwork.projects.truncatedHint')}</Body>
      ) : null}

      {snapshot && !isOfflineOrReadOnly ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.projects.cachedHint', {
            time: formatDateTimeShort(snapshot.savedAt, locale),
          })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('teamwork.projects.aiOffHint')}
      </Text>
    </ScrollView>
  );
}
