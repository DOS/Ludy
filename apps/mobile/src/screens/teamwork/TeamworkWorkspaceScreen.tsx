// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Teamwork workspace tab (issue #10091):
// hosts My Work (Overdue / Today / Next 7 days, encrypted read cache, 1-tap complete & quick reschedule)
// and Offline Quick Capture (private to-do & private note persisted in secure storage with idempotent reconnect sync).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, AppState, ScrollView, Text, View } from 'react-native';
import type { TeamworkDeepLinkRoute } from '../../push/deep-link.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import { deviceReceiptBlobPort, type CapturedReceiptAsset } from '../../platform/media.ts';
import {
  clientFor,
  session,
  stepUp,
  t,
  teamworkCache,
  teamworkCaptureQueue,
  teamworkMaterialsQueue,
  teamworkPunchHandoverQueue,
  teamworkEquipmentQueue,
  teamworkDrawingsQueue,
  teamworkManagerApprovalsCache,
  teamworkPhotoController,
  teamworkProjectsCache,
  teamworkSiteLogPhotoController,
  teamworkSopCache,
  teamworkTimeQueue,
} from '../../runtime.ts';
import {
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { createIdempotencyKey, formatDateShort, formatMoney, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type {
  CachedMyWorkSnapshot,
  CachedMyWorkTodo,
  CachedProjectAlertsSnapshot,
} from './cache.ts';
import {
  acknowledgeOnboardingSopOnServer,
  applyOnboardingSopAcknowledgedToAlertsSnapshot,
  applyOnboardingSopAcknowledgedToMyWorkSnapshot,
  applyTodoCompletedToSnapshot,
  applyTodoRescheduledToSnapshot,
  canUseTeamwork,
  completeMyWorkTodo,
  countProjectAlerts,
  groupMyWorkItems,
  isOrgManagerRole,
  loadMyOnboardingPacksFromServer,
  loadMyWorkFromServer,
  loadProjectAlertsFromServer,
  rescheduleMyWorkTodo,
  resolveDeviceTimeZone,
  resolveTeamworkDeepLink,
  toCachedMyWorkSnapshot,
  todayIsoInTimeZone,
  type TeamworkSubTab,
} from './model.ts';
import { MyWorkMobileView, type TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import { ManagerApprovalsView } from './ManagerApprovalsView.tsx';
import type {
  CachedAutomationProposal,
  CachedManagerApprovalCashAdvance,
  CachedManagerApprovalChangeOrder,
  CachedManagerApprovalExpense,
  CachedManagerApprovalsSnapshot,
  CachedManagerApprovalWorkOrder,
} from './manager-approvals-cache.ts';
import {
  acceptWorkOrderOnServer,
  applyChangeOrderOnServer,
  approveAutomationProposalOnServer,
  approveCashAdvanceFinanceVoucherOnServer,
  approveExpenseFinanceVoucherOnServer,
  canAccessManagerApprovals,
  countManagerApprovalItems,
  createManagerApprovalActionLock,
  decideTimesheetsOnServer,
  formatSignedDaysDelta,
  formatSignedDecimalMoney,
  formatSignedHoursDelta,
  isManagerApprovalsReadOnly,
  loadManagerApprovalsFromServer,
  patchCashAdvanceInSnapshot,
  patchChangeOrderInSnapshot,
  patchExpenseInSnapshot,
  proposeCashAdvanceFinanceOnServer,
  proposeCashAdvanceSettlementOnServer,
  proposeExpenseFinanceVoucherOnServer,
  recordChangeOrderDecisionOnServer,
  rejectAutomationProposalOnServer,
  rejectCashAdvanceFinanceVoucherOnServer,
  rejectExpenseFinanceVoucherOnServer,
  removeAutomationFromSnapshot,
  removeCashAdvanceFromSnapshot,
  removeChangeOrderFromSnapshot,
  removeExpenseFromSnapshot,
  removeTimesheetsFromSnapshot,
  removeWorkOrderFromSnapshot,
  requestWorkOrderRevisionOnServer,
  resetExpenseRejectedProposalOnServer,
  resolveCashAdvanceBookCurrency,
} from './manager-approvals-model.ts';
import { ProjectsAlertsView } from './ProjectsAlertsView.tsx';
import {
  ProjectsPulseView,
  type ProjectCatchupSlotContext,
} from './ProjectsPulseView.tsx';
import type {
  CachedProjectBoardTask,
  CachedTaskStatus,
  CachedTeamworkProjectsSnapshot,
} from './projects-cache.ts';
import {
  applyTaskCommentCountIncrement,
  applyTaskDetailPatchToSnapshot,
  applyTaskStatusPatchToSnapshot,
  commentOnProjectTaskOnServer,
  computeToggleTaskStatus,
  createTaskActionLock,
  loadActiveProjectsPulseFromServer,
  loadProjectBoardFromServer,
  loadProjectTaskCommentsFromServer,
  mergeBoardIntoSnapshot,
  setProjectTaskStatusOnServer,
  taskStatusLabelKey,
  toCachedProjectBoardSnapshot,
  toCachedProjectsListSnapshot,
  type ProjectTaskCommentItem,
  type TaskBoardDetailPatch,
} from './projects-model.ts';
import type { QueuedTaskPhotoItem } from './photo-queue.ts';
import type { QueuedSiteLogPhotoItem } from './site-log-photo-queue.ts';
import { TaskDetailSheet } from './TaskDetailSheet.tsx';
import {
  ProjectBoqSheet,
  type ProjectBoqTarget,
} from './ProjectBoqSheet.tsx';
import {
  ProjectSubcontractsSheet,
  type ProjectSubcontractsTarget,
} from './ProjectSubcontractsSheet.tsx';
import {
  ProjectMaterialReceiptsSheet,
  type ProjectMaterialReceiptsTarget,
} from './ProjectMaterialReceiptsSheet.tsx';
import {
  flushMaterialReceiptsQueue,
  isQueuedMaterialReceiptAutoRetryEligible,
  type QueuedMaterialReceiptItem,
} from './materials-model.ts';
import {
  ProjectPunchHandoverSheet,
  type ProjectPunchHandoverTarget,
} from './ProjectPunchHandoverSheet.tsx';
import {
  flushPunchHandoverQueue,
  isQueuedPunchDraftAutoRetryEligible,
  isQueuedPunchPhotoAutoRetryEligible,
  type PunchHandoverQueueState,
} from './punch-handover-model.ts';
import {
  ProjectEquipmentSheet,
  type ProjectEquipmentTarget,
} from './ProjectEquipmentSheet.tsx';
import {
  countEquipmentQueueItems,
  flushEquipmentQueue,
  isQueuedEquipmentMutationAutoRetryEligible,
  isQueuedEquipmentPhotoAutoRetryEligible,
  type EquipmentQueueState,
} from './equipment-model.ts';
import {
  ProjectDrawingsSheet,
  type ProjectDrawingsTarget,
} from './ProjectDrawingsSheet.tsx';
import {
  computeDrawingsFlushCooldownMs,
  computeNextDrawingsQueueRetryAt,
  countDrawingsQueueItems,
  emptyDrawingsQueueState,
  flushDrawingsQueue,
  isQueuedDrawingOpAutoRetryEligible,
  isQueuedDrawingRevisionAutoRetryEligible,
  type DrawingsQueueState,
} from './drawings-model.ts';
import {
  ProjectFieldOpsSheet,
  type ProjectFieldOpsTarget,
} from './ProjectFieldOpsSheet.tsx';
import {
  ProjectSnagsWarrantySheet,
  type ProjectSnagsWarrantyTarget,
} from './ProjectSnagsWarrantySheet.tsx';
import {
  ProjectProofsSheet,
  type ProjectProofsTarget,
} from './ProjectProofsSheet.tsx';
import {
  ProjectSiteLogsSheet,
  type ProjectSiteLogsTarget,
} from './ProjectSiteLogsSheet.tsx';
import type { EnqueueTaskPhotoControllerResult } from './task-photo-uploader.ts';
import {
  appendChecklistStep,
  buildOfflineTaskDetail,
  countChecklistProgress,
  deleteTaskAttachmentOnServer,
  dueYmdToIsoDatetime,
  loadTaskDetailFromServer,
  shouldReloadDeferredTaskDetail,
  toggleChecklistStep,
  updateTaskChecklistOnServer,
  updateTaskDueOnServer,
  updateTaskStatusFromDetailOnServer,
  type TaskAttachmentItem,
  type TaskDetailData,
} from './task-detail-model.ts';
import {
  MAX_OFFLINE_CAPTURE_ITEMS,
  flushTeamworkCaptureQueue,
  type OfflineCaptureKind,
  type QueuedTeamworkCaptureItem,
  type TeamworkQueueScope,
} from './offline-queue.ts';
import {
  QuickCaptureSheet,
  type QuickCaptureSubmitDraft,
  type VoiceStructureRequestInput,
} from './QuickCaptureSheet.tsx';
import {
  computeVoiceDraftSignature,
  createConfirmedOnlineTodoOnServer,
  createConfirmedProjectTaskOnServer,
  createVoicePendingRetryTracker,
  formatBodyWithChecklist,
  loadVoiceCaptureContextFromServer,
  structureVoiceTranscriptOnServer,
  type VoiceCaptureConfirmDraft,
  type VoiceCaptureStructureApiResult,
} from './voice-capture-model.ts';
import {
  QuickTimeLogSheet,
  RunningTimerBanner,
  type PendingTimerConflictState,
  type QuickTimeLogDraft,
  type StartTimerDraft,
  type TimeLogProjectOption,
  type TimeLogTarget,
} from './QuickTimeLogSheet.tsx';
import {
  buildLogTimeStartedAtIso,
  computeElapsedDurationMinutes,
  computeWeekStartIso,
  extractActiveTimerFromWeeklyGrid,
  formatHoursLabel,
  loadActiveTimerFromServer,
  loadWeeklyTimesheetFromServer,
  startProjectTimerOnServer,
  stopProjectTimerOnServer,
  summarizeWeeklyTimesheetPulse,
} from './time-model.ts';
import {
  MAX_OFFLINE_TIME_OPS,
  flushTeamworkTimeQueue,
  type PersistedActiveTimer,
  type QueuedTimeOperation,
} from './time-queue.ts';
import { SopReaderView } from './SopReaderView.tsx';
import {
  MAX_CACHED_SOP_DOCS,
  type CachedProjectCatchupItem,
  type CachedSopDocument,
  type CachedTeamworkSopSnapshot,
} from './sop-cache.ts';
import {
  acknowledgeSopOnServer,
  applySopAcknowledgedToSnapshot,
  countSopItemsByFilter,
  loadSopAndPinnedListFromServer,
  loadSopDocumentFromServer,
  mergeDocIntoSopSnapshot,
  mergeProjectCatchupIntoSopSnapshot,
  toCachedSopDocument,
} from './sop-model.ts';
import { VyCatchupCard } from './VyCatchupCard.tsx';
import { VyDailyBriefCard } from './VyDailyBriefCard.tsx';
import { VyEodWrapupCard } from './VyEodWrapupCard.tsx';
import { ShareLinkSheet, type ShareLinkSheetTarget } from './ShareLinkSheet.tsx';
import {
  applyTaskDueUpdatedToMyWorkSnapshot,
  extractTimesheetEodSummary,
} from './eod-wrapup-model.ts';
import { canShareOrgDoc, canSharePortalLink } from './share-links-model.ts';

export interface TeamworkWorkspaceScreenProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
  initialTeamworkRoute?: TeamworkDeepLinkRoute | null;
  onInitialTeamworkRouteConsumed?: () => void;
  onPendingCountChange?: (count: number) => void;
  onAlertCountChange?: (count: number) => void;
  onOpenApprovals?: () => void;
  /** Extension slot reserved for Slice 3 @Vy Mobile Daily Brief; core works 100% when omitted. */
  dailyBriefSlot?: ReactNode;
  /** Render-prop variant for Slice 3 @Vy Mobile Daily Brief to read live alert/sync counts. */
  renderDailyBriefSlot?: (context: { alertCount: number; pendingSyncCount: number }) => ReactNode;
  /** Extension slot reserved for Wave 34C Slice 3 project catch-up header card; core works 100% when omitted. */
  renderProjectCatchupSlot?: ((context: ProjectCatchupSlotContext) => ReactNode) | undefined;
  /** Optional header action slot reserved for Wave 35C Slice 3; core works 100% when omitted. */
  renderHeaderActionSlot?: ((context: ProjectCatchupSlotContext) => ReactNode) | undefined;
}

export function TeamworkWorkspaceScreen(props: TeamworkWorkspaceScreenProps) {
  const {
    serverUrl,
    orgId,
    orgSlug,
    role,
    userId,
    locale,
    canSwitchOrg,
    onSwitchOrg,
    isActiveTab = true,
    isReadOnly = false,
    initialTeamworkRoute = null,
    onInitialTeamworkRouteConsumed,
    onPendingCountChange,
    onAlertCountChange,
    onOpenApprovals,
    dailyBriefSlot,
    renderDailyBriefSlot,
    renderProjectCatchupSlot,
    renderHeaderActionSlot,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const timeZone = useMemo(() => resolveDeviceTimeZone(), []);
  const allowed = canUseTeamwork(role);

  const [subTab, setSubTab] = useState<TeamworkSubTab>('my-work');
  const [captureDefaultKind, setCaptureDefaultKind] = useState<OfflineCaptureKind>('todo');
  const [activeProjectFilterId, setActiveProjectFilterId] = useState<string | null>(null);
  const [cachedSnapshot, setCachedSnapshot] = useState<CachedMyWorkSnapshot | null>(null);
  const [cachedAlerts, setCachedAlerts] = useState<CachedProjectAlertsSnapshot | null>(null);
  const cachedSnapshotRef = useRef<CachedMyWorkSnapshot | null>(null);
  cachedSnapshotRef.current = cachedSnapshot;
  const cachedAlertsRef = useRef<CachedProjectAlertsSnapshot | null>(null);
  cachedAlertsRef.current = cachedAlerts;
  const [projectsSnapshot, setProjectsSnapshot] = useState<CachedTeamworkProjectsSnapshot | null>(
    null,
  );
  const [managerApprovalsSnapshot, setManagerApprovalsSnapshot] =
    useState<CachedManagerApprovalsSnapshot | null>(null);
  const managerApprovalsSnapshotRef = useRef<CachedManagerApprovalsSnapshot | null>(null);
  managerApprovalsSnapshotRef.current = managerApprovalsSnapshot;
  const [managerApprovalsBusyKeys, setManagerApprovalsBusyKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [managerApprovalsFeedback, setManagerApprovalsFeedback] =
    useState<TeamworkFeedbackBanner | null>(null);
  const [managerApprovalsNeedsMfa, setManagerApprovalsNeedsMfa] = useState(false);
  const managerApprovalLockRef = useRef(createManagerApprovalActionLock());
  const managerApprovalMutationSeqRef = useRef(0);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [sopSnapshot, setSopSnapshot] = useState<CachedTeamworkSopSnapshot | null>(null);
  const [selectedSopNoteId, setSelectedSopNoteId] = useState<string | null>(null);
  const [acknowledgingSop, setAcknowledgingSop] = useState(false);
  const [sopAckConflict, setSopAckConflict] = useState(false);
  const [sopFeedback, setSopFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [commentingTaskIds, setCommentingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [taskCommentsByTaskId, setTaskCommentsByTaskId] = useState<
    Record<string, readonly ProjectTaskCommentItem[]>
  >({});
  const [loadingCommentsTaskIds, setLoadingCommentsTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [commentsErrorByTaskId, setCommentsErrorByTaskId] = useState<Record<string, string | null>>(
    {},
  );
  const [projectsFeedback, setProjectsFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [verifiedOrgId, setVerifiedOrgId] = useState<string | null>(orgId);
  const [queuedItems, setQueuedItems] = useState<QueuedTeamworkCaptureItem[]>([]);
  const [submittingCapture, setSubmittingCapture] = useState(false);
  const [syncingQueue, setSyncingQueue] = useState(false);
  const [completingTodoId, setCompletingTodoId] = useState<string | null>(null);
  const [reschedulingTodoId, setReschedulingTodoId] = useState<string | null>(null);
  const [acknowledgingSopKey, setAcknowledgingSopKey] = useState<string | null>(null);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [myWorkFeedback, setMyWorkFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [alertsFeedback, setAlertsFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [captureFeedback, setCaptureFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [voiceAiStructuring, setVoiceAiStructuring] = useState(false);
  const [voiceAiResult, setVoiceAiResult] = useState<VoiceCaptureStructureApiResult | null>(null);
  const [voiceAiError, setVoiceAiError] = useState<string | null>(null);
  const [voicePendingRetrySignatures, setVoicePendingRetrySignatures] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const voiceStructuringRef = useRef(false);
  const voiceStructureSeqRef = useRef(0);
  const voicePendingRetryTrackerRef = useRef(createVoicePendingRetryTracker());
  const [timeLogOpen, setTimeLogOpen] = useState(false);
  const [timeLogTarget, setTimeLogTarget] = useState<TimeLogTarget | null>(null);
  const [shareSheetTarget, setShareSheetTarget] = useState<ShareLinkSheetTarget | null>(null);
  const [activeTimer, setActiveTimer] = useState<PersistedActiveTimer | null>(null);
  const [queuedTimeOps, setQueuedTimeOps] = useState<QueuedTimeOperation[]>([]);
  const [queuedTaskPhotos, setQueuedTaskPhotos] = useState<QueuedTaskPhotoItem[]>([]);
  const [syncingTaskPhotos, setSyncingTaskPhotos] = useState(false);
  const [queuedSiteLogPhotos, setQueuedSiteLogPhotos] = useState<QueuedSiteLogPhotoItem[]>([]);
  const [syncingSiteLogPhotos, setSyncingSiteLogPhotos] = useState(false);
  const [queuedMaterialReceipts, setQueuedMaterialReceipts] = useState<
    QueuedMaterialReceiptItem[]
  >([]);
  const [syncingMaterialReceipts, setSyncingMaterialReceipts] = useState(false);
  const [queuedPunchHandover, setQueuedPunchHandover] = useState<PunchHandoverQueueState>({
    drafts: [],
    photos: [],
  });
  const [syncingPunchHandover, setSyncingPunchHandover] = useState(false);
  const [queuedEquipment, setQueuedEquipment] = useState<EquipmentQueueState>({
    checkouts: [],
    returns: [],
    photos: [],
  });
  const [syncingEquipment, setSyncingEquipment] = useState(false);
  const [queuedDrawings, setQueuedDrawings] = useState<DrawingsQueueState>(emptyDrawingsQueueState);
  const [syncingDrawings, setSyncingDrawings] = useState(false);
  const [selectedTaskTarget, setSelectedTaskTarget] = useState<{
    projectId: string;
    projectName: string;
    task: CachedProjectBoardTask;
    canWrite: boolean;
  } | null>(null);
  const [fieldOpsTarget, setFieldOpsTarget] = useState<ProjectFieldOpsTarget | null>(null);
  const [fieldOpsRefreshToken, setFieldOpsRefreshToken] = useState(0);
  const [snagsWarrantyTarget, setSnagsWarrantyTarget] =
    useState<ProjectSnagsWarrantyTarget | null>(null);
  const [snagsWarrantyRefreshToken, setSnagsWarrantyRefreshToken] = useState(0);
  const [boqTarget, setBoqTarget] = useState<ProjectBoqTarget | null>(null);
  const [boqRefreshToken, setBoqRefreshToken] = useState(0);
  const [subcontractsTarget, setSubcontractsTarget] =
    useState<ProjectSubcontractsTarget | null>(null);
  const [subcontractsRefreshToken, setSubcontractsRefreshToken] = useState(0);
  const [materialReceiptsTarget, setMaterialReceiptsTarget] =
    useState<ProjectMaterialReceiptsTarget | null>(null);
  const [materialReceiptsRefreshToken, setMaterialReceiptsRefreshToken] = useState(0);
  const [punchHandoverTarget, setPunchHandoverTarget] =
    useState<ProjectPunchHandoverTarget | null>(null);
  const [punchHandoverRefreshToken, setPunchHandoverRefreshToken] = useState(0);
  const [equipmentTarget, setEquipmentTarget] =
    useState<ProjectEquipmentTarget | null>(null);
  const [equipmentRefreshToken, setEquipmentRefreshToken] = useState(0);
  const [drawingsTarget, setDrawingsTarget] = useState<ProjectDrawingsTarget | null>(null);
  const drawingsTargetRef = useRef<ProjectDrawingsTarget | null>(drawingsTarget);
  drawingsTargetRef.current = drawingsTarget;
  const [drawingsRefreshToken, setDrawingsRefreshToken] = useState(0);
  const [proofsTarget, setProofsTarget] = useState<ProjectProofsTarget | null>(null);
  const [proofsRefreshToken, setProofsRefreshToken] = useState(0);
  const [siteLogsTarget, setSiteLogsTarget] = useState<ProjectSiteLogsTarget | null>(null);
  const [siteLogsRefreshToken, setSiteLogsRefreshToken] = useState(0);
  const [taskDetailData, setTaskDetailData] = useState<TaskDetailData | null>(null);
  const [taskDetailLoading, setTaskDetailLoading] = useState(false);
  const [taskDetailRefreshing, setTaskDetailRefreshing] = useState(false);
  const [taskDetailError, setTaskDetailError] = useState<string | null>(null);
  const [taskDetailNeedsMfa, setTaskDetailNeedsMfa] = useState(false);
  const [taskDetailConflict, setTaskDetailConflict] = useState(false);
  const [savingTaskChecklist, setSavingTaskChecklist] = useState(false);
  const [savingTaskDue, setSavingTaskDue] = useState(false);
  const [savingTaskStatus, setSavingTaskStatus] = useState(false);
  const [deletingAttachmentId, setDeletingAttachmentId] = useState<string | null>(null);
  const [taskDetailFeedback, setTaskDetailFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [startingTimer, setStartingTimer] = useState(false);
  const [stoppingTimer, setStoppingTimer] = useState(false);
  const [submittingTimeLog, setSubmittingTimeLog] = useState(false);
  const [syncingTimeQueue, setSyncingTimeQueue] = useState(false);
  const [timerConflict, setTimerConflict] = useState<PendingTimerConflictState | null>(null);
  const [timeFeedback, setTimeFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [hydratingLocal, setHydratingLocal] = useState(true);
  const [todayIso, setTodayIso] = useState(() => todayIsoInTimeZone(timeZone));

  const effectiveOrgId = orgId ?? verifiedOrgId;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const activeScopeRef = useRef({ serverUrl, orgId: effectiveOrgId, orgSlug, userId });
  activeScopeRef.current = { serverUrl, orgId: effectiveOrgId, orgSlug, userId };
  const projectsSnapshotRef = useRef<CachedTeamworkProjectsSnapshot | null>(projectsSnapshot);
  projectsSnapshotRef.current = projectsSnapshot;
  const sopSnapshotRef = useRef<CachedTeamworkSopSnapshot | null>(sopSnapshot);
  sopSnapshotRef.current = sopSnapshot;
  const selectedSopNoteIdRef = useRef<string | null>(selectedSopNoteId);
  selectedSopNoteIdRef.current = selectedSopNoteId;
  const activeTimerRef = useRef<PersistedActiveTimer | null>(activeTimer);
  activeTimerRef.current = activeTimer;
  const queuedTimeOpsRef = useRef<QueuedTimeOperation[]>(queuedTimeOps);
  queuedTimeOpsRef.current = queuedTimeOps;
  const queuedTaskPhotosRef = useRef<QueuedTaskPhotoItem[]>(queuedTaskPhotos);
  queuedTaskPhotosRef.current = queuedTaskPhotos;
  const queuedSiteLogPhotosRef = useRef<QueuedSiteLogPhotoItem[]>(queuedSiteLogPhotos);
  queuedSiteLogPhotosRef.current = queuedSiteLogPhotos;
  const queuedMaterialReceiptsRef = useRef<QueuedMaterialReceiptItem[]>(queuedMaterialReceipts);
  queuedMaterialReceiptsRef.current = queuedMaterialReceipts;
  const materialReceiptsCooldownUntilRef = useRef<number>(0);
  const queuedPunchHandoverRef = useRef<PunchHandoverQueueState>(queuedPunchHandover);
  queuedPunchHandoverRef.current = queuedPunchHandover;
  const punchHandoverCooldownUntilRef = useRef<number>(0);
  const punchHandoverAuthPausedRef = useRef<boolean>(false);
  const queuedEquipmentRef = useRef<EquipmentQueueState>(queuedEquipment);
  queuedEquipmentRef.current = queuedEquipment;
  const equipmentCooldownUntilRef = useRef<number>(0);
  const equipmentAuthPausedRef = useRef<boolean>(false);
  const queuedDrawingsRef = useRef<DrawingsQueueState>(queuedDrawings);
  queuedDrawingsRef.current = queuedDrawings;
  const drawingsCooldownUntilRef = useRef<number>(0);
  const drawingsAuthPausedRef = useRef<boolean>(false);
  const selectedTaskTargetRef = useRef(selectedTaskTarget);
  selectedTaskTargetRef.current = selectedTaskTarget;
  const taskDetailDataRef = useRef<TaskDetailData | null>(taskDetailData);
  taskDetailDataRef.current = taskDetailData;
  const taskDetailLoadSeqRef = useRef(0);
  const deferredTaskDetailReloadRef = useRef(false);
  const taskDetailLoadingRef = useRef(false);
  taskDetailLoadingRef.current = taskDetailLoading;
  const taskDetailRefreshingRef = useRef(false);
  taskDetailRefreshingRef.current = taskDetailRefreshing;
  const taskDetailNeedsMfaRef = useRef(false);
  taskDetailNeedsMfaRef.current = taskDetailNeedsMfa;
  const savingTaskChecklistRef = useRef(false);
  const savingTaskDueRef = useRef(false);
  const savingTaskStatusRef = useRef(false);
  const deletingAttachmentRef = useRef(false);
  const startingTimerRef = useRef(false);
  const stoppingTimerRef = useRef(false);
  const submittingTimeLogRef = useRef(false);
  const acknowledgingSopRef = useRef(false);
  const acknowledgingSopSeqRef = useRef(0);
  const taskActionLockRef = useRef(createTaskActionLock());
  const commentingTaskIdsRef = useRef<Set<string>>(new Set());
  const loadingCommentsTaskIdsRef = useRef<Set<string>>(new Set());
  const onPendingCountChangeRef = useRef(onPendingCountChange);
  onPendingCountChangeRef.current = onPendingCountChange;
  const lastProjectsTenantKeyRef = useRef<string | null>(null);

  const isScopeStillActive = useCallback((): boolean => {
    const cur = session.state();
    if (cur.status !== 'active') return false;
    if (cur.serverUrl !== serverUrl || cur.orgSlug !== orgSlug) return false;
    const bound = session.boundUserId();
    if (userId && bound && bound !== userId) return false;
    const ref = activeScopeRef.current;
    return ref.serverUrl === serverUrl && ref.orgSlug === orgSlug && ref.userId === userId;
  }, [serverUrl, orgSlug, userId]);

  const queueScope: TeamworkQueueScope | null = useMemo(() => {
    if (!effectiveOrgId || !userId) return null;
    return { serverUrl, orgId: effectiveOrgId, orgSlug, userId };
  }, [serverUrl, effectiveOrgId, orgSlug, userId]);

  // Keep local date fresh on foreground resume so Overdue / Today / Next 7 days roll over cleanly.
  useEffect(() => {
    setTodayIso(todayIsoInTimeZone(timeZone));
  }, [timeZone, isActiveTab]);

  // Hydrate encrypted My Work cache, Project Alerts cache, and offline quick-capture queue for this exact (serverUrl, orgId, userId) scope.
  useEffect(() => {
    let cancelled = false;
    const tenantKey = allowed && userId ? `${serverUrl}|${orgSlug.toLowerCase()}|${userId}` : null;
    const tenantChanged = lastProjectsTenantKeyRef.current !== tenantKey;
    lastProjectsTenantKeyRef.current = tenantKey;

    setHydratingLocal(true);
    setVerifiedOrgId(orgId);
    setCachedSnapshot(null);
    setCachedAlerts(null);
    setProjectsSnapshot(null);
    setManagerApprovalsSnapshot(null);
    setSopSnapshot(null);
    if (tenantChanged) {
      setManagerApprovalsBusyKeys(new Set());
      setManagerApprovalsFeedback(null);
      setManagerApprovalsNeedsMfa(false);
      managerApprovalLockRef.current = createManagerApprovalActionLock();
      managerApprovalMutationSeqRef.current += 1;
      setSelectedProjectId(null);
      setSelectedSopNoteId(null);
      acknowledgingSopSeqRef.current += 1;
      acknowledgingSopRef.current = false;
      setAcknowledgingSop(false);
      setSopAckConflict(false);
      setSopFeedback(null);
      setBusyTaskIds(new Set());
      commentingTaskIdsRef.current = new Set();
      setCommentingTaskIds(new Set());
      setTaskCommentsByTaskId({});
      loadingCommentsTaskIdsRef.current = new Set();
      setLoadingCommentsTaskIds(new Set());
      setCommentsErrorByTaskId({});
      setProjectsFeedback(null);
      setMyWorkFeedback(null);
      setAlertsFeedback(null);
      setCaptureFeedback(null);
      voiceStructureSeqRef.current += 1;
      voiceStructuringRef.current = false;
      voicePendingRetryTrackerRef.current.clear();
      setVoiceAiStructuring(false);
      setVoiceAiResult(null);
      setVoiceAiError(null);
      setVoicePendingRetrySignatures(new Set());
      setAcknowledgingSopKey(null);
      setTimeLogOpen(false);
      setTimeLogTarget(null);
      setShareSheetTarget(null);
      setTimerConflict(null);
      setTimeFeedback(null);
      setSelectedTaskTarget(null);
      setFieldOpsTarget(null);
      setSnagsWarrantyTarget(null);
      setBoqTarget(null);
      setSubcontractsTarget(null);
      setMaterialReceiptsTarget(null);
      setPunchHandoverTarget(null);
      setEquipmentTarget(null);
      setDrawingsTarget(null);
      setProofsTarget(null);
      setSiteLogsTarget(null);
      setTaskDetailData(null);
      selectedTaskTargetRef.current = null;
      taskDetailDataRef.current = null;
      setTaskDetailLoading(false);
      setTaskDetailRefreshing(false);
      setTaskDetailError(null);
      setTaskDetailNeedsMfa(false);
      setTaskDetailConflict(false);
      setSavingTaskChecklist(false);
      setSavingTaskDue(false);
      setSavingTaskStatus(false);
      setDeletingAttachmentId(null);
      setTaskDetailFeedback(null);
      setSyncingTaskPhotos(false);
      setSyncingSiteLogPhotos(false);
      taskDetailLoadSeqRef.current += 1;
      deferredTaskDetailReloadRef.current = false;
      taskDetailLoadingRef.current = false;
      taskDetailRefreshingRef.current = false;
      taskDetailNeedsMfaRef.current = false;
      savingTaskChecklistRef.current = false;
      savingTaskDueRef.current = false;
      savingTaskStatusRef.current = false;
      deletingAttachmentRef.current = false;
      startingTimerRef.current = false;
      stoppingTimerRef.current = false;
      submittingTimeLogRef.current = false;
      setStartingTimer(false);
      setStoppingTimer(false);
      setSubmittingTimeLog(false);
      setSyncingTimeQueue(false);
      taskActionLockRef.current = createTaskActionLock();
    }
    setQueuedItems([]);
    setActiveTimer(null);
    setQueuedTimeOps([]);
    setQueuedTaskPhotos([]);
    setQueuedSiteLogPhotos([]);
    setQueuedPunchHandover({ drafts: [], photos: [] });
    setQueuedEquipment({ checkouts: [], returns: [], photos: [] });
    setQueuedDrawings(emptyDrawingsQueueState());
    onPendingCountChangeRef.current?.(0);

    if (!allowed || !userId) {
      setHydratingLocal(false);
      return;
    }

    void (async () => {
      try {
        let resolvedOrg = orgId;
        let loadedSnapshot: CachedMyWorkSnapshot | null = null;
        let loadedAlerts: CachedProjectAlertsSnapshot | null = null;
        let loadedProjects: CachedTeamworkProjectsSnapshot | null = null;
        let loadedManagerApprovals: CachedManagerApprovalsSnapshot | null = null;
        let loadedSop: CachedTeamworkSopSnapshot | null = null;
        if (resolvedOrg) {
          loadedSnapshot = await teamworkCache.load({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
          loadedAlerts = await teamworkCache.loadAlerts({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
          loadedProjects = await teamworkProjectsCache.load({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
          if (canAccessManagerApprovals({ role, projects: loadedProjects?.projects })) {
            loadedManagerApprovals = await teamworkManagerApprovalsCache.load({
              serverUrl,
              orgId: resolvedOrg,
              userId,
            });
          }
          loadedSop = await teamworkSopCache.load({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
        } else {
          resolvedOrg = await teamworkCache.resolveVerifiedOrgId(serverUrl, orgSlug, userId);
          loadedSnapshot = await teamworkCache.loadByVerifiedSlug(serverUrl, orgSlug, userId);
          loadedAlerts = await teamworkCache.loadAlertsByVerifiedSlug(serverUrl, orgSlug, userId);
          loadedProjects = await teamworkProjectsCache.loadByVerifiedSlug(
            serverUrl,
            orgSlug,
            userId,
          );
          if (canAccessManagerApprovals({ role, projects: loadedProjects?.projects })) {
            loadedManagerApprovals = await teamworkManagerApprovalsCache.loadByVerifiedSlug(
              serverUrl,
              orgSlug,
              userId,
            );
          }
          loadedSop = await teamworkSopCache.loadByVerifiedSlug(serverUrl, orgSlug, userId);
          if (!resolvedOrg && loadedProjects?.orgId) {
            resolvedOrg = loadedProjects.orgId;
          }
          if (!resolvedOrg && loadedManagerApprovals?.orgId) {
            resolvedOrg = loadedManagerApprovals.orgId;
          }
          if (!resolvedOrg && loadedSop?.orgId) {
            resolvedOrg = loadedSop.orgId;
          }
        }

        const loadedQueue = resolvedOrg
          ? await teamworkCaptureQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : [];
        const loadedTimeState = resolvedOrg
          ? await teamworkTimeQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : { activeTimer: null, items: [] };
        const loadedTaskPhotos = resolvedOrg
          ? await teamworkPhotoController.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : [];
        const loadedSiteLogPhotos = resolvedOrg
          ? await teamworkSiteLogPhotoController.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : [];
        const loadedMaterialReceipts = resolvedOrg
          ? await teamworkMaterialsQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : [];
        const loadedPunchHandover = resolvedOrg
          ? await teamworkPunchHandoverQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : { drafts: [], photos: [] };
        const loadedEquipment = resolvedOrg
          ? await teamworkEquipmentQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : { checkouts: [], returns: [], photos: [] };
        const loadedDrawings = resolvedOrg
          ? await teamworkDrawingsQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : emptyDrawingsQueueState();

        if (cancelled) return;
        setVerifiedOrgId(resolvedOrg);
        setCachedSnapshot(loadedSnapshot);
        setCachedAlerts(loadedAlerts);
        setProjectsSnapshot(loadedProjects);
        setManagerApprovalsSnapshot(loadedManagerApprovals);
        setSopSnapshot((prev) => {
          if (!loadedSop) return prev;
          if (!prev) return loadedSop;
          const existingDocIds = new Set(prev.docs.map((d) => d.id));
          const existingCatchupIds = new Set(prev.projectCatchups.map((c) => c.projectId));
          return {
            ...prev,
            items: prev.items.length > 0 ? prev.items : loadedSop.items,
            docs: [
              ...prev.docs,
              ...loadedSop.docs.filter((d) => !existingDocIds.has(d.id)),
            ].slice(0, MAX_CACHED_SOP_DOCS),
            projectCatchups: [
              ...prev.projectCatchups,
              ...loadedSop.projectCatchups.filter((c) => !existingCatchupIds.has(c.projectId)),
            ],
          };
        });
        setQueuedItems(loadedQueue);
        setActiveTimer(loadedTimeState.activeTimer);
        setQueuedTimeOps(loadedTimeState.items);
        setQueuedTaskPhotos(loadedTaskPhotos);
        setQueuedSiteLogPhotos(loadedSiteLogPhotos);
        setQueuedMaterialReceipts(loadedMaterialReceipts);
        setQueuedPunchHandover(loadedPunchHandover);
        setQueuedEquipment(loadedEquipment);
        setQueuedDrawings(loadedDrawings);
        onPendingCountChangeRef.current?.(
          loadedQueue.length +
            loadedTimeState.items.length +
            loadedTaskPhotos.length +
            loadedSiteLogPhotos.length +
            loadedMaterialReceipts.length +
            loadedPunchHandover.drafts.length +
            loadedPunchHandover.photos.length +
            countEquipmentQueueItems(loadedEquipment) +
            countDrawingsQueueItems(loadedDrawings),
        );
      } finally {
        if (!cancelled) setHydratingLocal(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [allowed, serverUrl, orgId, orgSlug, userId, role]);

  // Apply deep links (/my-work, /projects, /notes).
  useEffect(() => {
    if (!initialTeamworkRoute) return;
    const resolved = resolveTeamworkDeepLink(initialTeamworkRoute, orgSlug);
    if (resolved) {
      setTimeLogOpen(false);
      setShareSheetTarget(null);
      setSubTab(resolved.subTab);
      if (resolved.subTab === 'projects') {
        setSelectedProjectId(resolved.projectId);
        setSelectedTaskTarget(null);
        setActiveProjectFilterId(null);
      } else if (resolved.subTab === 'sop') {
        setSelectedSopNoteId(resolved.noteId);
        setSopAckConflict(false);
        setActiveProjectFilterId(null);
        setSopFeedback(
          resolved.noteId ? { tone: 'info', text: t('teamwork.sop.deepLinkOpened') } : null,
        );
      } else {
        setActiveProjectFilterId(resolved.projectId);
      }
      if (resolved.showNotesBanner) {
        setCaptureDefaultKind('note');
        setCaptureFeedback({ tone: 'info', text: t('teamwork.deepLink.notesBanner') });
      }
    }
    onInitialTeamworkRouteConsumed?.();
  }, [initialTeamworkRoute, orgSlug, onInitialTeamworkRouteConsumed]);

  const myWorkQueryKey = useMemo(
    () => ['teamwork', 'myWork', serverUrl, orgId ?? '', orgSlug, userId ?? '', timeZone] as const,
    [serverUrl, orgId, orgSlug, userId, timeZone],
  );

  const alertsQueryKey = useMemo(
    () => ['teamwork', 'projectAlerts', serverUrl, orgId ?? '', orgSlug, userId ?? '', role] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const projectsListQueryKey = useMemo(
    () => ['teamwork', 'projectsPulse', serverUrl, orgId ?? '', orgSlug, userId ?? '', role] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const managerApprovalsQueryKey = useMemo(
    () =>
      ['teamwork', 'managerApprovals', serverUrl, orgId ?? '', orgSlug, userId ?? '', role] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const canSeeManagerApprovals = useMemo(
    () => canAccessManagerApprovals({ role, projects: projectsSnapshot?.projects }),
    [role, projectsSnapshot?.projects],
  );

  useEffect(() => {
    if (canSeeManagerApprovals) return;
    if (subTab === 'approvals') {
      setSubTab('my-work');
    }
    if (managerApprovalsSnapshotRef.current !== null) {
      setManagerApprovalsSnapshot(null);
    }
    if (!hydratingLocal && effectiveOrgId && userId && (!canUseTeamwork(role) || projectsSnapshot !== null)) {
      void teamworkManagerApprovalsCache.clearScope({
        serverUrl,
        orgId: effectiveOrgId,
        userId,
      });
    }
  }, [
    canSeeManagerApprovals,
    subTab,
    hydratingLocal,
    effectiveOrgId,
    userId,
    role,
    projectsSnapshot,
    serverUrl,
  ]);

  const projectBoardQueryKey = useMemo(
    () =>
      [
        'teamwork',
        'projectBoard',
        serverUrl,
        orgId ?? '',
        orgSlug,
        userId ?? '',
        role,
        selectedProjectId ?? '',
      ] as const,
    [serverUrl, orgId, orgSlug, userId, role, selectedProjectId],
  );

  const sopListQueryKey = useMemo(
    () => ['teamwork', 'sopList', serverUrl, orgId ?? '', orgSlug, userId ?? '', role] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const sopDocQueryKey = useMemo(
    () =>
      [
        'teamwork',
        'sopDoc',
        serverUrl,
        orgId ?? '',
        orgSlug,
        userId ?? '',
        role,
        selectedSopNoteId ?? '',
      ] as const,
    [serverUrl, orgId, orgSlug, userId, role, selectedSopNoteId],
  );

  const weekStartOn = useMemo(() => computeWeekStartIso(todayIso), [todayIso]);

  const weeklyTimesheetQueryKey = useMemo(
    () =>
      [
        'teamwork',
        'weeklyTimesheet',
        serverUrl,
        orgId ?? '',
        orgSlug,
        userId ?? '',
        role,
        weekStartOn,
        timeZone,
      ] as const,
    [serverUrl, orgId, orgSlug, userId, role, weekStartOn, timeZone],
  );

  const voiceCaptureContextQueryKey = useMemo(
    () =>
      [
        'teamwork',
        'voiceCaptureContext',
        serverUrl,
        orgId ?? '',
        orgSlug,
        userId ?? '',
        role,
      ] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const voiceCaptureContextQuery = useQuery({
    queryKey: voiceCaptureContextQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId && subTab === 'quick-capture'),
    retry: false,
    queryFn: () =>
      loadVoiceCaptureContextFromServer({
        client,
        onKernelError: (err) => void session.reportKernelError(err),
      }),
  });

  const myWorkQuery = useQuery({
    queryKey: myWorkQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId),
    retry: false,
    queryFn: async () => {
      const startEpoch = teamworkCache.epoch();
      const [outcome, onboardingOutcome] = await Promise.all([
        loadMyWorkFromServer({
          client,
          timeZone,
          onKernelError: (err) => void session.reportKernelError(err),
        }),
        loadMyOnboardingPacksFromServer({
          client,
          onKernelError: (err) => void session.reportKernelError(err),
        }),
      ]);
      if (!outcome.ok) {
        if (
          orgId &&
          userId &&
          (outcome.kind === 'forbidden' || outcome.kind === 'module-disabled' || outcome.kind === 'auth')
        ) {
          void teamworkCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setCachedSnapshot(null);
          }
        }
        return outcome;
      }
      if (orgId && userId && isScopeStillActive()) {
        const isPermanentOnboardingError =
          !onboardingOutcome.ok &&
          (onboardingOutcome.kind === 'forbidden' ||
            onboardingOutcome.kind === 'module-disabled' ||
            onboardingOutcome.kind === 'auth');
        const prevScopedSnapshot =
          cachedSnapshotRef.current &&
          cachedSnapshotRef.current.serverUrl === serverUrl &&
          cachedSnapshotRef.current.orgId === orgId &&
          cachedSnapshotRef.current.userId === userId
            ? cachedSnapshotRef.current
            : null;
        const resolvedOnboardingPacks = onboardingOutcome.ok
          ? onboardingOutcome.value
          : !isPermanentOnboardingError
            ? prevScopedSnapshot?.onboardingPacks
            : undefined;
        const snapshotData = toCachedMyWorkSnapshot({
          serverUrl,
          orgId,
          orgSlug,
          userId,
          timeZone,
          savedAt: Date.now(),
          data: outcome.value,
          ...(resolvedOnboardingPacks !== undefined ? { onboardingPacks: resolvedOnboardingPacks } : {}),
        });
        setCachedSnapshot({ v: 1, ...snapshotData });
        setTodayIso(todayIsoInTimeZone(timeZone));
        try {
          await teamworkCache.save(snapshotData, { expectedEpoch: startEpoch });
        } catch {
          // Cache persistence is best-effort and must never hide fresh server data.
        }
      }
      return outcome;
    },
  });

  const alertsQuery = useQuery({
    queryKey: alertsQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const startAlertsEpoch = teamworkCache.alertsEpoch();
      const outcome = await loadProjectAlertsFromServer({
        client,
        role,
        serverUrl,
        orgId,
        orgSlug,
        userId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          outcome.kind === 'auth' ||
          outcome.kind === 'forbidden' ||
          outcome.kind === 'module-disabled'
        ) {
          void teamworkCache.clearAlertsScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setCachedAlerts(null);
          }
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const prevScopedAlerts =
          cachedAlertsRef.current &&
          cachedAlertsRef.current.serverUrl === serverUrl &&
          cachedAlertsRef.current.orgId === orgId &&
          cachedAlertsRef.current.userId === userId
            ? cachedAlertsRef.current
            : null;
        const mergedAlerts =
          outcome.partial &&
          outcome.value.onboardingSopAlerts === undefined &&
          prevScopedAlerts?.onboardingSopAlerts !== undefined
            ? {
                ...outcome.value,
                onboardingSopAlerts: prevScopedAlerts.onboardingSopAlerts,
              }
            : outcome.value;
        setCachedAlerts(mergedAlerts);
        if (!outcome.partial) {
          const { v: _version, ...withoutVersion } = outcome.value;
          try {
            await teamworkCache.saveAlerts(withoutVersion, { expectedEpoch: startAlertsEpoch });
          } catch {
            // Cache persistence is best-effort and must never hide live alerts.
          }
        }
      }
      return outcome;
    },
  });

  const projectsListQuery = useQuery({
    queryKey: projectsListQueryKey,
    enabled: Boolean(
      allowed &&
        !isReadOnly &&
        orgId &&
        userId &&
        (subTab === 'projects' || timeLogOpen || !isOrgManagerRole(role)),
    ),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const startEpoch = teamworkProjectsCache.epoch();
      const outcome = await loadActiveProjectsPulseFromServer({
        client,
        role,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          outcome.kind === 'auth' ||
          outcome.kind === 'forbidden' ||
          outcome.kind === 'module-disabled'
        ) {
          void teamworkProjectsCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setProjectsSnapshot(null);
          }
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const snapshotData = toCachedProjectsListSnapshot({
          serverUrl,
          orgId,
          orgSlug,
          userId,
          savedAt: Date.now(),
          data: outcome.value,
          existingBoards: projectsSnapshotRef.current?.boards ?? [],
        });
        setProjectsSnapshot((prev) => ({
          v: 1,
          ...snapshotData,
          boards: prev?.boards ?? snapshotData.boards,
        }));
        try {
          const { boards: _ignoredBoards, ...listPayload } = snapshotData;
          await teamworkProjectsCache.saveProjectsList(listPayload, { expectedEpoch: startEpoch });
        } catch {
          // Cache persistence is best-effort and must never hide fresh project data.
        }
      }
      return outcome;
    },
  });

  const projectBoardQuery = useQuery({
    queryKey: projectBoardQueryKey,
    enabled: Boolean(
      allowed && !isReadOnly && orgId && userId && subTab === 'projects' && selectedProjectId,
    ),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId || !selectedProjectId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const targetProjectId = selectedProjectId;
      const startEpoch = teamworkProjectsCache.epoch();
      const outcome = await loadProjectBoardFromServer({
        client,
        role,
        projectId: targetProjectId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (outcome.kind === 'auth' || outcome.kind === 'module-disabled') {
          void teamworkProjectsCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setProjectsSnapshot(null);
          }
        } else if (
          (outcome.kind === 'forbidden' || outcome.kind === 'not-found') &&
          isScopeStillActive()
        ) {
          void teamworkProjectsCache
            .removeBoard({ serverUrl, orgId, userId }, targetProjectId)
            .catch(() => undefined);
          setProjectsSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  boards: prev.boards.filter((b) => b.projectId !== targetProjectId),
                }
              : prev,
          );
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const cachedBoard = toCachedProjectBoardSnapshot(outcome.value, Date.now());
        const nextSnap = mergeBoardIntoSnapshot(
          projectsSnapshotRef.current,
          { serverUrl, orgId, orgSlug, userId },
          cachedBoard,
        );
        setProjectsSnapshot(nextSnap);
        try {
          await teamworkProjectsCache.saveBoard(
            { serverUrl, orgId, orgSlug, userId },
            cachedBoard,
            { expectedEpoch: startEpoch },
          );
        } catch {
          // Cache persistence is best-effort and must never hide fresh board tasks.
        }
      }
      return outcome;
    },
  });

  const managerApprovalsQuery = useQuery({
    queryKey: managerApprovalsQueryKey,
    enabled: Boolean(
      allowed &&
        canSeeManagerApprovals &&
        !isReadOnly &&
        orgId &&
        userId &&
        subTab === 'approvals',
    ),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId || !canSeeManagerApprovals) {
        return { ok: false as const, kind: 'forbidden' as const, code: 'FORBIDDEN', message: null };
      }
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      const seqAtStart = managerApprovalMutationSeqRef.current;
      const outcome = await loadManagerApprovalsFromServer({
        client,
        role,
        serverUrl,
        orgId,
        orgSlug,
        userId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          outcome.kind === 'auth' ||
          outcome.kind === 'forbidden' ||
          outcome.kind === 'module-disabled'
        ) {
          void teamworkManagerApprovalsCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setManagerApprovalsSnapshot(null);
          }
        }
        if (outcome.kind === 'mfa' && isScopeStillActive()) {
          setManagerApprovalsNeedsMfa(true);
        }
        return outcome;
      }
      if (isScopeStillActive() && managerApprovalMutationSeqRef.current === seqAtStart) {
        setManagerApprovalsNeedsMfa(false);
        setManagerApprovalsSnapshot(outcome.value);
        if (!outcome.partial) {
          const { v: _version, ...withoutVersion } = outcome.value;
          try {
            await teamworkManagerApprovalsCache.save(withoutVersion, {
              expectedEpoch: startEpoch,
            });
          } catch {
            // Cache persistence is best-effort and must never hide fresh manager approvals.
          }
        }
      }
      return outcome;
    },
  });

  const weeklyTimesheetQuery = useQuery({
    queryKey: weeklyTimesheetQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      return loadWeeklyTimesheetFromServer({
        client,
        role,
        weekStartOn,
        timeZone,
        onKernelError: (err) => void session.reportKernelError(err),
      });
    },
  });

  const myWorkNotesModuleDisabled =
    !isReadOnly &&
    Boolean(
      myWorkQuery.data && !myWorkQuery.data.ok && myWorkQuery.data.kind === 'module-disabled',
    );

  const sopListQuery = useQuery({
    queryKey: sopListQueryKey,
    enabled: Boolean(
      allowed && !isReadOnly && !myWorkNotesModuleDisabled && orgId && userId && subTab === 'sop',
    ),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const startEpoch = teamworkSopCache.epoch();
      const outcome = await loadSopAndPinnedListFromServer({
        client,
        role,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          outcome.kind === 'auth' ||
          outcome.kind === 'forbidden' ||
          outcome.kind === 'module-disabled'
        ) {
          void teamworkSopCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setSopSnapshot(null);
          }
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const prevItemsById = new Map(
          (sopSnapshotRef.current?.items ?? []).map((item) => [item.id, item]),
        );
        const mergedItems = outcome.value.governancePartial
          ? outcome.value.items.map((item) => {
              const prevItem = prevItemsById.get(item.id);
              if (!prevItem || prevItem.revision !== item.revision) return item;
              return {
                ...item,
                myAckStatus: prevItem.myAckStatus,
                ackCurrentCount: prevItem.ackCurrentCount,
                ackOutdatedCount: prevItem.ackOutdatedCount,
                ackTotalMembers: prevItem.ackTotalMembers,
              };
            })
          : outcome.value.items;
        const listPayload = {
          serverUrl,
          orgId,
          orgSlug,
          userId,
          savedAt: Date.now(),
          items: mergedItems,
        };
        const itemsById = new Map(mergedItems.map((item) => [item.id, item]));
        setSopSnapshot((prev) => ({
          v: 1,
          ...listPayload,
          docs: (prev?.docs ?? []).map((doc) => {
            const fresh = itemsById.get(doc.id);
            if (!fresh) return doc;
            return {
              ...doc,
              ...(fresh.revision === doc.revision
                ? {
                    title: fresh.title,
                    tainted: fresh.tainted,
                    verifiedByName: fresh.verifiedByName,
                    verifiedAt: fresh.verifiedAt,
                    lastEditedByName: fresh.lastEditedByName,
                    updatedAt: fresh.updatedAt,
                  }
                : {}),
              myAckStatus: fresh.myAckStatus,
              ackCurrentCount: fresh.ackCurrentCount,
              ackOutdatedCount: fresh.ackOutdatedCount,
              ackTotalMembers: fresh.ackTotalMembers,
              reviewDueOn: fresh.reviewDueOn,
              reviewOverdue: fresh.reviewOverdue,
              pinned: fresh.pinned,
              notebookId: fresh.notebookId !== undefined ? fresh.notebookId : (doc.notebookId ?? null),
              mine: fresh.mine !== undefined ? fresh.mine : doc.mine,
            };
          }),
          projectCatchups: prev?.projectCatchups ?? [],
        }));
        try {
          await teamworkSopCache.saveList(listPayload, { expectedEpoch: startEpoch });
        } catch {
          // Cache persistence is best-effort and must never hide fresh SOP data.
        }
      }
      return outcome;
    },
  });

  const sopDocQuery = useQuery({
    queryKey: sopDocQueryKey,
    enabled: Boolean(
      allowed &&
        !isReadOnly &&
        !myWorkNotesModuleDisabled &&
        orgId &&
        userId &&
        subTab === 'sop' &&
        selectedSopNoteId,
    ),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId || !selectedSopNoteId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const targetNoteId = selectedSopNoteId;
      const startEpoch = teamworkSopCache.epoch();
      const outcome = await loadSopDocumentFromServer({
        client,
        role,
        noteId: targetNoteId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (outcome.kind === 'auth' || outcome.kind === 'module-disabled') {
          void teamworkSopCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setSopSnapshot(null);
          }
        } else if (
          (outcome.kind === 'forbidden' || outcome.kind === 'not-found') &&
          isScopeStillActive()
        ) {
          void teamworkSopCache
            .removeDoc({ serverUrl, orgId, userId }, targetNoteId)
            .catch(() => undefined);
          setSopSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.filter((item) => item.id !== targetNoteId),
                  docs: prev.docs.filter((doc) => doc.id !== targetNoteId),
                }
              : prev,
          );
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const existingItem =
          sopSnapshotRef.current?.items.find((item) => item.id === targetNoteId) ?? null;
        const cachedDoc = toCachedSopDocument({
          note: outcome.value.note,
          governance: outcome.value.governance,
          existingItem,
          lastReadAt: Date.now(),
        });
        setSopSnapshot((prev) =>
          mergeDocIntoSopSnapshot(prev, { serverUrl, orgId, orgSlug, userId }, cachedDoc),
        );
        if (selectedSopNoteIdRef.current === targetNoteId) {
          setSopAckConflict(false);
        }
        try {
          await teamworkSopCache.saveDoc(
            { serverUrl, orgId, orgSlug, userId },
            cachedDoc,
            { expectedEpoch: startEpoch },
          );
        } catch {
          // Cache persistence is best-effort and must never hide fresh document content.
        }
      }
      return outcome;
    },
  });

  // Sync combined pending offline count (quick capture + time tracking + field photo & material receipt queues) to parent tab badge.
  const totalPendingSyncCount =
    queuedItems.length +
    queuedTimeOps.length +
    queuedTaskPhotos.length +
    queuedSiteLogPhotos.length +
    queuedMaterialReceipts.length +
    queuedPunchHandover.drafts.length +
    queuedPunchHandover.photos.length +
    countEquipmentQueueItems(queuedEquipment) +
    countDrawingsQueueItems(queuedDrawings);
  useEffect(() => {
    onPendingCountChangeRef.current?.(totalPendingSyncCount);
  }, [totalPendingSyncCount]);

  // Keep queuedTaskPhotos and currently open task attachments live with controller events.
  useEffect(() => {
    if (!allowed || !queueScope) return;
    let cancelled = false;
    const unsubQueue = teamworkPhotoController.subscribe(() => {
      void teamworkPhotoController.load(queueScope).then((items) => {
        if (!cancelled && isScopeStillActive()) {
          setQueuedTaskPhotos(items);
        }
      });
    });
    const unsubUploaded = teamworkPhotoController.subscribeUploaded((event) => {
      if (cancelled || !isScopeStillActive()) return;
      const openTarget = selectedTaskTargetRef.current;
      if (
        openTarget &&
        openTarget.projectId === event.projectId &&
        openTarget.task.id === event.taskId
      ) {
        setTaskDetailData((prev) => {
          if (!prev || prev.taskId !== event.taskId) return prev;
          const exists = prev.attachments.some((att) => att.id === event.attachment.id);
          return {
            ...prev,
            projectTaskId: prev.projectTaskId ?? event.attachment.projectTaskId,
            attachments: exists ? prev.attachments : [event.attachment, ...prev.attachments],
          };
        });
        setTaskDetailFeedback({
          tone: 'info',
          text: event.reconciledDuplicate
            ? t('teamwork.photoQueue.feedbackReconciled', {
                filename: event.attachment.filename,
              })
            : t('teamwork.photoQueue.feedbackUploaded', {
                filename: event.attachment.filename,
              }),
        });
      }
    });
    return () => {
      cancelled = true;
      unsubQueue();
      unsubUploaded();
    };
  }, [allowed, queueScope, isScopeStillActive]);

  // Cross-week active timer probe: only runs when current week's weeklyGrid reports runningCount === 0
  // and we know an accessible projectId to query `projects.timeSummary` (limit 1).
  const activeTimerProbeProjectId = useMemo(() => {
    if (activeTimer?.projectId) return activeTimer.projectId;
    const firstProject = projectsSnapshot?.projects[0]?.id;
    if (firstProject) return firstProject;
    const firstBoard = projectsSnapshot?.boards[0]?.projectId;
    if (firstBoard) return firstBoard;
    const firstTaskProject = cachedSnapshot?.tasks.find((task) => task.projectId)?.projectId;
    return firstTaskProject ?? null;
  }, [activeTimer?.projectId, projectsSnapshot, cachedSnapshot]);

  const activeTimerProbePrefix = useMemo(
    () => ['teamwork-active-timer-probe', serverUrl, orgSlug, userId] as const,
    [serverUrl, orgSlug, userId],
  );

  const activeTimerProbeQueryKey = useMemo(
    () =>
      [
        ...activeTimerProbePrefix,
        activeTimerProbeProjectId,
        timeZone,
      ] as const,
    [activeTimerProbePrefix, activeTimerProbeProjectId, timeZone],
  );

  const clearActiveTimerProbeCache = useCallback(() => {
    void qc.cancelQueries({ queryKey: activeTimerProbePrefix });
    qc.removeQueries({ queryKey: activeTimerProbePrefix });
  }, [qc, activeTimerProbePrefix]);

  const shouldProbePriorWeekTimer = Boolean(
    allowed &&
      !isReadOnly &&
      isActiveTab &&
      activeTimerProbeProjectId &&
      weeklyTimesheetQuery.data?.ok &&
      weeklyTimesheetQuery.data.value.totals.runningCount === 0,
  );

  const activeTimerProbeQuery = useQuery({
    queryKey: activeTimerProbeQueryKey,
    enabled: shouldProbePriorWeekTimer,
    staleTime: 30_000,
    queryFn: async () =>
      loadActiveTimerFromServer({
        client,
        role,
        projectId: activeTimerProbeProjectId!,
        timeZone,
        onKernelError: (err) => void session.reportKernelError(err),
      }),
  });

  const activePendingStopSignature = useMemo(
    () =>
      queuedTimeOps
        .flatMap((op) =>
          op.kind === 'stop-timer' && op.status !== 'failed'
            ? [`${op.id}:${op.entryId ?? op.projectId}`]
            : [],
        )
        .join('|'),
    [queuedTimeOps],
  );

  // Reconcile server running timer from weeklyGrid (and cross-week timeSummary probe) without clobbering
  // pure offline-started timers or active pending stops.
  useEffect(() => {
    const outcome = weeklyTimesheetQuery.data;
    if (!outcome || !outcome.ok || !queueScope || hydratingLocal || !isScopeStillActive()) return;
    const grid = outcome.value;
    const gridTimer = extractActiveTimerFromWeeklyGrid(grid);
    const probeOutcome = activeTimerProbeQuery.data;
    const probeTimer = probeOutcome && probeOutcome.ok ? probeOutcome.value : null;
    const serverTimer = gridTimer ?? probeTimer;
    const localTimer = activeTimerRef.current;
    const startEpoch = teamworkTimeQueue.epoch();

    if (serverTimer) {
      const hasPendingStop = queuedTimeOpsRef.current.some(
        (op) =>
          op.kind === 'stop-timer' &&
          op.status !== 'failed' &&
          (op.entryId === serverTimer.serverEntryId ||
            (!op.entryId && op.projectId === serverTimer.projectId)),
      );
      if (hasPendingStop) return;
      // Preserve a pure offline timer (started while read-only); promote an ambiguous lost-response startTime timer.
      if (localTimer && localTimer.origin === 'offline' && !localTimer.pendingStartIdempotencyKey) {
        return;
      }
      const alreadyMatches =
        localTimer &&
        localTimer.origin === 'server' &&
        localTimer.serverEntryId === serverTimer.serverEntryId &&
        localTimer.projectId === serverTimer.projectId &&
        localTimer.taskId === serverTimer.taskId &&
        localTimer.startedAt === serverTimer.startedAt &&
        localTimer.billable === serverTimer.billable &&
        localTimer.note === serverTimer.note;
      if (alreadyMatches) return;
      const nextTimer: PersistedActiveTimer = {
        origin: 'server',
        serverEntryId: serverTimer.serverEntryId,
        projectId: serverTimer.projectId,
        projectName: serverTimer.projectName,
        taskId: serverTimer.taskId,
        taskTitle: serverTimer.taskTitle,
        startedAt: serverTimer.startedAt,
        billable: serverTimer.billable,
        note: serverTimer.note,
      };
      setActiveTimer(nextTimer);
      void teamworkTimeQueue
        .setActiveTimer(queueScope, nextTimer, { expectedEpoch: startEpoch, isScopeStillActive })
        .catch(() => undefined);
    } else if (grid.totals.runningCount === 0 && localTimer?.origin === 'server') {
      const parsedStartMs = Date.parse(localTimer.startedAt);
      const gridUpdatedAt = Math.max(
        weeklyTimesheetQuery.dataUpdatedAt,
        probeOutcome?.ok ? activeTimerProbeQuery.dataUpdatedAt : 0,
      );
      if (Number.isFinite(parsedStartMs) && gridUpdatedAt > 0 && parsedStartMs >= gridUpdatedAt) {
        return;
      }
      const localStartYmd = Number.isFinite(parsedStartMs)
        ? todayIsoInTimeZone(timeZone, parsedStartMs)
        : '';
      const confirmedStoppedAcrossWeeks = Boolean(probeOutcome && probeOutcome.ok && probeTimer === null);
      if (
        confirmedStoppedAcrossWeeks ||
        (localStartYmd >= grid.weekStartOn && localStartYmd <= grid.weekEndOn)
      ) {
        setActiveTimer(null);
        void teamworkTimeQueue
          .setActiveTimer(queueScope, null, { expectedEpoch: startEpoch, isScopeStillActive })
          .catch(() => undefined);
      }
    }
  }, [
    weeklyTimesheetQuery.data,
    weeklyTimesheetQuery.dataUpdatedAt,
    activeTimerProbeQuery.data,
    activeTimerProbeQuery.dataUpdatedAt,
    activePendingStopSignature,
    queueScope,
    hydratingLocal,
    isScopeStillActive,
    timeZone,
  ]);

  const runTimeQueueFlush = useCallback(
    async (options: { forceRetry: boolean; showFeedback: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      setSyncingTimeQueue(true);
      try {
        const result = await flushTeamworkTimeQueue({
          queue: teamworkTimeQueue,
          scope: queueScope,
          client,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || result.stoppedReason === 'stale') return;
        if (result.syncedStopCount > 0 || result.resolvedAlreadyStoppedCount > 0) {
          clearActiveTimerProbeCache();
        }
        setActiveTimer(result.state.activeTimer);
        setQueuedTimeOps(result.state.items);

        if (result.syncedCount > 0 || result.resolvedAlreadyStoppedCount > 0) {
          void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
          void qc.invalidateQueries({ queryKey: projectsListQueryKey });
        }

        if (options.showFeedback) {
          if (result.syncedCount > 0 && result.remainingCount === 0) {
            const text =
              result.clampedCount > 0
                ? t('teamwork.time.feedback.flushClamped', { count: String(result.syncedCount) })
                : t('teamwork.time.feedback.flushDone', { count: String(result.syncedCount) });
            setTimeFeedback({ tone: result.clampedCount > 0 ? 'warn' : 'info', text });
          } else if (result.syncedCount > 0 && result.remainingCount > 0) {
            setTimeFeedback({
              tone: 'warn',
              text: t('teamwork.time.feedback.flushPartial', {
                synced: String(result.syncedCount),
                remaining: String(result.remainingCount),
              }),
            });
          } else if (result.stoppedReason === 'offline') {
            setTimeFeedback({ tone: 'warn', text: t('teamwork.time.feedback.queuedOffline') });
          } else if (result.stoppedReason === 'mfa') {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (result.stoppedReason === 'auth') {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          } else if (result.stoppedReason === 'module_off') {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.time.pulse.moduleOff') });
          } else if (
            result.remainingCount > 0 &&
            result.state.items.some((item) => item.status === 'failed')
          ) {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.time.feedback.actionFailed') });
          }
        }
      } catch {
        if (options.showFeedback && isScopeStillActive()) {
          setTimeFeedback({ tone: 'danger', text: t('teamwork.time.feedback.actionFailed') });
        }
      } finally {
        setSyncingTimeQueue(false);
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      qc,
      weeklyTimesheetQueryKey,
      projectsListQueryKey,
      clearActiveTimerProbeCache,
    ],
  );

  const runQueueFlush = useCallback(
    async (options: { forceRetry: boolean; showFeedback: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      setSyncingQueue(true);
      try {
        const result = await flushTeamworkCaptureQueue({
          queue: teamworkCaptureQueue,
          scope: queueScope,
          client,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || result.stoppedReason === 'stale') return;
        setQueuedItems(result.items);

        if (result.syncedTodos > 0) {
          void qc.invalidateQueries({ queryKey: myWorkQueryKey });
        }

        if (options.showFeedback) {
          if (result.syncedCount > 0 && result.remainingCount === 0) {
            const text = t('teamwork.capture.feedback.flushDone', {
              count: String(result.syncedCount),
            });
            setCaptureFeedback({ tone: 'info', text });
            setMyWorkFeedback({ tone: 'info', text });
          } else if (result.syncedCount > 0 && result.remainingCount > 0) {
            const text = t('teamwork.capture.feedback.flushPartial', {
              synced: String(result.syncedCount),
              remaining: String(result.remainingCount),
            });
            setCaptureFeedback({ tone: 'warn', text });
            setMyWorkFeedback({ tone: 'warn', text });
          } else if (result.stoppedReason === 'offline') {
            setCaptureFeedback({ tone: 'warn', text: t('teamwork.capture.feedback.queuedOffline') });
          } else if (result.stoppedReason === 'mfa') {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (result.stoppedReason === 'auth') {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          } else if (result.stoppedReason === 'module_off') {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.moduleOff') });
          } else if (result.remainingCount > 0 && result.items.some((item) => item.status === 'failed')) {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
          }
        }
      } catch {
        if (options.showFeedback && isScopeStillActive()) {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.capture.feedback.saveFailed') });
        }
      } finally {
        setSyncingQueue(false);
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      qc,
      myWorkQueryKey,
    ],
  );

  const runTaskPhotoDrain = useCallback(
    async (options: { force: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      setSyncingTaskPhotos(true);
      try {
        const result = await teamworkPhotoController.drain(queueScope, {
          force: options.force,
          isOffline: isReadOnly,
          isReadOnly,
        });
        if (!isScopeStillActive() || result.stoppedReason === 'stale-session') return;
        setQueuedTaskPhotos(result.items);
      } finally {
        if (isScopeStillActive()) {
          setSyncingTaskPhotos(false);
        }
      }
    },
    [allowed, isReadOnly, effectiveOrgId, userId, queueScope, isScopeStillActive],
  );

  const runMaterialReceiptsQueueFlush = useCallback(
    async (options: { forceRetry: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      setSyncingMaterialReceipts(true);
      try {
        const res = await flushMaterialReceiptsQueue({
          queue: teamworkMaterialsQueue,
          scope: queueScope,
          client,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        setQueuedMaterialReceipts(res.items);
        if (res.syncedCount > 0) {
          materialReceiptsCooldownUntilRef.current = 0;
          void qc.invalidateQueries({ queryKey: projectsListQueryKey });
          if (selectedProjectId) {
            void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
          }
        } else if (
          res.stoppedReason === 'busy' ||
          (res.stoppedReason === 'done' && res.remainingCount > 0)
        ) {
          materialReceiptsCooldownUntilRef.current = Date.now() + 2_000;
        }
      } finally {
        if (isScopeStillActive()) {
          setSyncingMaterialReceipts(false);
        }
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      qc,
      projectsListQueryKey,
      projectBoardQueryKey,
      selectedProjectId,
    ],
  );

  const runPunchHandoverQueueFlush = useCallback(
    async (options: { forceRetry: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      if (options.forceRetry) {
        punchHandoverAuthPausedRef.current = false;
        punchHandoverCooldownUntilRef.current = 0;
      }
      setSyncingPunchHandover(true);
      try {
        const res = await flushPunchHandoverQueue({
          queue: teamworkPunchHandoverQueue,
          scope: queueScope,
          client,
          getAccessToken: () => session.accessToken(),
          blobPort: deviceReceiptBlobPort,
          crypto: deviceCrypto,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        setQueuedPunchHandover(res.state);
        if (res.stoppedReason === 'mfa' || res.stoppedReason === 'auth') {
          punchHandoverAuthPausedRef.current = true;
          return;
        }
        if (res.stoppedReason === 'storage_error') {
          punchHandoverCooldownUntilRef.current = Date.now() + 10_000;
          return;
        }
        if (res.syncedCount > 0) {
          punchHandoverAuthPausedRef.current = false;
          punchHandoverCooldownUntilRef.current = 0;
          void qc.invalidateQueries({ queryKey: projectsListQueryKey });
          if (selectedProjectId) {
            void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
          }
        } else if (
          res.stoppedReason === 'busy' ||
          (res.stoppedReason === 'done' && res.remainingCount > 0)
        ) {
          punchHandoverCooldownUntilRef.current = Date.now() + 2_000;
        }
      } finally {
        setSyncingPunchHandover(false);
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      qc,
      projectsListQueryKey,
      projectBoardQueryKey,
      selectedProjectId,
    ],
  );

  const runEquipmentQueueFlush = useCallback(
    async (options: { forceRetry: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      if (options.forceRetry) {
        equipmentAuthPausedRef.current = false;
        equipmentCooldownUntilRef.current = 0;
      }
      setSyncingEquipment(true);
      try {
        const res = await flushEquipmentQueue({
          queue: teamworkEquipmentQueue,
          scope: queueScope,
          client,
          getAccessToken: () => session.accessToken(),
          blobPort: deviceReceiptBlobPort,
          crypto: deviceCrypto,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        setQueuedEquipment(res.state);
        if (res.stoppedReason === 'mfa' || res.stoppedReason === 'auth') {
          equipmentAuthPausedRef.current = true;
          return;
        }
        if (res.stoppedReason === 'storage_error') {
          equipmentCooldownUntilRef.current = Date.now() + 10_000;
          return;
        }
        if (res.syncedCount > 0) {
          equipmentAuthPausedRef.current = false;
          equipmentCooldownUntilRef.current = 0;
          void qc.invalidateQueries({ queryKey: projectsListQueryKey });
          if (selectedProjectId) {
            void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
          }
        } else if (
          res.stoppedReason === 'busy' ||
          (res.stoppedReason === 'done' && res.remainingCount > 0)
        ) {
          equipmentCooldownUntilRef.current = Date.now() + 2_000;
        }
      } finally {
        setSyncingEquipment(false);
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      qc,
      projectsListQueryKey,
      projectBoardQueryKey,
      selectedProjectId,
    ],
  );

  const runDrawingsQueueFlush = useCallback(
    async (options: { forceRetry: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      if (options.forceRetry) {
        drawingsAuthPausedRef.current = false;
        drawingsCooldownUntilRef.current = 0;
      }
      setSyncingDrawings(true);
      try {
        const res = await flushDrawingsQueue({
          queue: teamworkDrawingsQueue,
          scope: queueScope,
          client,
          getAccessToken: () => session.accessToken(),
          blobPort: deviceReceiptBlobPort,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        const cooldownMs = computeDrawingsFlushCooldownMs(res.stoppedReason);
        if (cooldownMs > 0) {
          drawingsCooldownUntilRef.current = Date.now() + cooldownMs;
        }
        setQueuedDrawings(res.state);
        if (res.syncedCount > 0) {
          setDrawingsRefreshToken((prev) => prev + 1);
          void qc.invalidateQueries({ queryKey: projectsListQueryKey });
          if (selectedProjectId) {
            void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
          }
        }
        if (res.stoppedReason === 'mfa' || res.stoppedReason === 'auth') {
          drawingsAuthPausedRef.current = true;
          return;
        }
        if (res.stoppedReason === 'storage_error' || res.stoppedReason === 'offline') {
          return;
        }
        if (res.syncedCount > 0) {
          drawingsAuthPausedRef.current = false;
          drawingsCooldownUntilRef.current = 0;
        } else if (res.stoppedReason === 'done' && res.remainingCount > 0) {
          drawingsCooldownUntilRef.current = Date.now() + 2_000;
        }
      } finally {
        setSyncingDrawings(false);
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      qc,
      projectsListQueryKey,
      projectBoardQueryKey,
      selectedProjectId,
    ],
  );

  // Keep a ref to latest queued items so AppState listeners and one-shot reconnect flushes never loop.
  const queuedItemsRef = useRef<QueuedTeamworkCaptureItem[]>(queuedItems);
  queuedItemsRef.current = queuedItems;
  const submittingRef = useRef(false);

  // Auto-flush pending captures, time ops, and field photos once per online scope hydration or when transitioning from offline/read-only to online.
  const wasReadOnlyRef = useRef(isReadOnly);
  const autoFlushedScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (isReadOnly) {
      wasReadOnlyRef.current = true;
      return;
    }
    if (!allowed || !effectiveOrgId || !userId || hydratingLocal) return;
    const wasReadOnly = wasReadOnlyRef.current;
    wasReadOnlyRef.current = false;
    if (wasReadOnly) {
      punchHandoverAuthPausedRef.current = false;
      punchHandoverCooldownUntilRef.current = 0;
      equipmentAuthPausedRef.current = false;
      equipmentCooldownUntilRef.current = 0;
      drawingsAuthPausedRef.current = false;
      drawingsCooldownUntilRef.current = 0;
    }
    const scopeToken = `${serverUrl}|${effectiveOrgId}|${orgSlug}|${userId}`;
    const pendingItems = queuedItemsRef.current;
    const pendingTimeOps = queuedTimeOpsRef.current;
    const pendingPhotos = queuedTaskPhotosRef.current;
    const pendingSiteLogPhotos = queuedSiteLogPhotosRef.current;
    const pendingMaterialReceipts = queuedMaterialReceiptsRef.current;
    const pendingPunchHandover = queuedPunchHandoverRef.current;
    const pendingPunchCount =
      pendingPunchHandover.drafts.length + pendingPunchHandover.photos.length;
    const pendingEquipment = queuedEquipmentRef.current;
    const pendingEquipmentCount = countEquipmentQueueItems(pendingEquipment);
    const pendingDrawings = queuedDrawingsRef.current;
    const pendingDrawingsCount = countDrawingsQueueItems(pendingDrawings);
    if (
      pendingItems.length === 0 &&
      pendingTimeOps.length === 0 &&
      pendingPhotos.length === 0 &&
      pendingSiteLogPhotos.length === 0 &&
      pendingMaterialReceipts.length === 0 &&
      pendingPunchCount === 0 &&
      pendingEquipmentCount === 0 &&
      pendingDrawingsCount === 0
    ) {
      autoFlushedScopeRef.current = scopeToken;
      return;
    }
    const transitionedOnline = wasReadOnly;
    const firstHydratedOnline = autoFlushedScopeRef.current !== scopeToken;
    if (!transitionedOnline && !firstHydratedOnline) return;
    autoFlushedScopeRef.current = scopeToken;
    const hasPendingCapture = pendingItems.some((item) => item.status === 'pending');
    if (pendingItems.length > 0 && (transitionedOnline || hasPendingCapture)) {
      void runQueueFlush({ forceRetry: transitionedOnline, showFeedback: false });
    }
    const hasPendingTime = pendingTimeOps.some((item) => item.status === 'pending');
    if (pendingTimeOps.length > 0 && (transitionedOnline || hasPendingTime)) {
      void runTimeQueueFlush({ forceRetry: transitionedOnline, showFeedback: false });
    }
    const hasPendingPhotos = pendingPhotos.some(
      (item) => item.status === 'queued' || item.status === 'uploading',
    );
    if (pendingPhotos.length > 0 && (transitionedOnline || hasPendingPhotos)) {
      void runTaskPhotoDrain({ force: transitionedOnline });
    }
    const hasPendingSiteLogPhotos = pendingSiteLogPhotos.some(
      (item) =>
        item.status === 'queued' ||
        item.status === 'uploading' ||
        (item.status === 'failed' && item.retryable),
    );
    if (
      queueScope &&
      pendingSiteLogPhotos.length > 0 &&
      (transitionedOnline || hasPendingSiteLogPhotos)
    ) {
      setSyncingSiteLogPhotos(true);
      void teamworkSiteLogPhotoController
        .drain(queueScope, {
          force: transitionedOnline,
          includeRetryableFailed: true,
          isOffline: false,
          isReadOnly: false,
        })
        .then((res) => {
          if (isScopeStillActive()) setQueuedSiteLogPhotos(res.items);
        })
        .finally(() => {
          if (isScopeStillActive()) setSyncingSiteLogPhotos(false);
        });
    }
    const hasPendingMaterials = pendingMaterialReceipts.some((item) =>
      isQueuedMaterialReceiptAutoRetryEligible(item),
    );
    if (
      queueScope &&
      pendingMaterialReceipts.length > 0 &&
      (transitionedOnline || hasPendingMaterials)
    ) {
      void runMaterialReceiptsQueueFlush({ forceRetry: transitionedOnline });
    }
    const hasPendingPunchHandover =
      pendingPunchHandover.drafts.some((d) => isQueuedPunchDraftAutoRetryEligible(d)) ||
      pendingPunchHandover.photos.some((p) => isQueuedPunchPhotoAutoRetryEligible(p));
    if (
      queueScope &&
      pendingPunchCount > 0 &&
      (transitionedOnline || hasPendingPunchHandover)
    ) {
      void runPunchHandoverQueueFlush({ forceRetry: transitionedOnline });
    }
    const hasPendingEquipment =
      pendingEquipment.checkouts.some((c) => isQueuedEquipmentMutationAutoRetryEligible(c)) ||
      pendingEquipment.returns.some((r) => isQueuedEquipmentMutationAutoRetryEligible(r)) ||
      pendingEquipment.photos.some((p) => isQueuedEquipmentPhotoAutoRetryEligible(p));
    if (
      queueScope &&
      pendingEquipmentCount > 0 &&
      (transitionedOnline || hasPendingEquipment)
    ) {
      void runEquipmentQueueFlush({ forceRetry: transitionedOnline });
    }
    const hasPendingDrawings =
      pendingDrawings.drawings.some((d) => isQueuedDrawingOpAutoRetryEligible(d)) ||
      pendingDrawings.revisions.some((r) => isQueuedDrawingRevisionAutoRetryEligible(r)) ||
      pendingDrawings.actions.some((a) => isQueuedDrawingOpAutoRetryEligible(a));
    if (
      queueScope &&
      pendingDrawingsCount > 0 &&
      (transitionedOnline || hasPendingDrawings)
    ) {
      void runDrawingsQueueFlush({ forceRetry: transitionedOnline });
    }
  }, [
    allowed,
    isReadOnly,
    serverUrl,
    effectiveOrgId,
    orgSlug,
    userId,
    hydratingLocal,
    queueScope,
    isScopeStillActive,
    runQueueFlush,
    runTimeQueueFlush,
    runTaskPhotoDrain,
    runMaterialReceiptsQueueFlush,
    runPunchHandoverQueueFlush,
    runEquipmentQueueFlush,
    runDrawingsQueueFlush,
  ]);

  // Keep workspace-level material receipts queue synchronized so tab badge & closed-sheet backoff stay live.
  useEffect(() => {
    if (!queueScope) {
      setQueuedMaterialReceipts([]);
      return;
    }
    const refreshMaterialsQueue = () => {
      void teamworkMaterialsQueue.load(queueScope).then((items) => {
        if (isScopeStillActive()) setQueuedMaterialReceipts(items);
      });
    };
    const unsub = teamworkMaterialsQueue.subscribe(refreshMaterialsQueue);
    return () => unsub();
  }, [isScopeStillActive, queueScope]);

  // Keep workspace-level punch handover queue synchronized so tab badge & closed-sheet backoff stay live.
  useEffect(() => {
    punchHandoverAuthPausedRef.current = false;
    punchHandoverCooldownUntilRef.current = 0;
    setSyncingPunchHandover(false);
    if (!queueScope) {
      setQueuedPunchHandover({ drafts: [], photos: [] });
      return;
    }
    let active = true;
    const refreshPunchQueue = () => {
      void teamworkPunchHandoverQueue.load(queueScope).then((state) => {
        if (active && isScopeStillActive()) setQueuedPunchHandover(state);
      });
    };
    const unsub = teamworkPunchHandoverQueue.subscribe(refreshPunchQueue);
    return () => {
      active = false;
      unsub();
    };
  }, [isScopeStillActive, queueScope]);

  // Schedule automatic backoff retry for queued punch snags/photos across all projects when sheet is closed.
  useEffect(() => {
    const totalPunch = queuedPunchHandover.drafts.length + queuedPunchHandover.photos.length;
    if (
      !allowed ||
      isReadOnly ||
      !queueScope ||
      hydratingLocal ||
      syncingPunchHandover ||
      punchHandoverTarget !== null ||
      punchHandoverAuthPausedRef.current ||
      totalPunch === 0
    ) {
      return;
    }
    const nowMs = Date.now();
    let earliestRetryAt: number | null = null;
    let eligibleNow = false;
    for (const d of queuedPunchHandover.drafts) {
      if (!isQueuedPunchDraftAutoRetryEligible(d, nowMs)) continue;
      if (d.nextRetryAt === null || d.nextRetryAt <= nowMs) {
        eligibleNow = true;
        break;
      }
      if (earliestRetryAt === null || d.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = d.nextRetryAt;
      }
    }
    if (!eligibleNow) {
      for (const p of queuedPunchHandover.photos) {
        if (!isQueuedPunchPhotoAutoRetryEligible(p)) continue;
        if (p.nextRetryAt === null || p.nextRetryAt <= nowMs) {
          eligibleNow = true;
          break;
        }
        if (earliestRetryAt === null || p.nextRetryAt < earliestRetryAt) {
          earliestRetryAt = p.nextRetryAt;
        }
      }
    }
    if (eligibleNow) {
      const cooldownRemaining = punchHandoverCooldownUntilRef.current - nowMs;
      if (cooldownRemaining > 0) {
        const timer = setTimeout(() => {
          if (isScopeStillActive()) {
            void runPunchHandoverQueueFlush({ forceRetry: false });
          }
        }, Math.min(cooldownRemaining + 50, 10_000));
        return () => clearTimeout(timer);
      }
      void runPunchHandoverQueueFlush({ forceRetry: false });
      return;
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, Math.min(earliestRetryAt - nowMs + 50, 300_000));
    const timer = setTimeout(() => {
      if (isScopeStillActive()) {
        void runPunchHandoverQueueFlush({ forceRetry: false });
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    queueScope,
    hydratingLocal,
    syncingPunchHandover,
    punchHandoverTarget,
    queuedPunchHandover,
    isScopeStillActive,
    runPunchHandoverQueueFlush,
  ]);

  // Keep workspace-level equipment queue synchronized so tab badge & closed-sheet backoff stay live.
  useEffect(() => {
    equipmentAuthPausedRef.current = false;
    equipmentCooldownUntilRef.current = 0;
    setSyncingEquipment(false);
    if (!queueScope) {
      setQueuedEquipment({ checkouts: [], returns: [], photos: [] });
      return;
    }
    let active = true;
    const refreshEquipmentQueue = () => {
      void teamworkEquipmentQueue.load(queueScope).then((state) => {
        if (active && isScopeStillActive()) setQueuedEquipment(state);
      });
    };
    const unsub = teamworkEquipmentQueue.subscribe(refreshEquipmentQueue);
    return () => {
      active = false;
      unsub();
    };
  }, [isScopeStillActive, queueScope]);

  // Schedule automatic backoff retry for queued equipment mutations/photos across all projects when sheet is closed.
  useEffect(() => {
    const totalEquipment = countEquipmentQueueItems(queuedEquipment);
    if (
      !allowed ||
      isReadOnly ||
      !queueScope ||
      hydratingLocal ||
      syncingEquipment ||
      equipmentTarget !== null ||
      equipmentAuthPausedRef.current ||
      totalEquipment === 0
    ) {
      return;
    }
    const nowMs = Date.now();
    let earliestRetryAt: number | null = null;
    let eligibleNow = false;
    for (const c of queuedEquipment.checkouts) {
      if (!isQueuedEquipmentMutationAutoRetryEligible(c, nowMs)) continue;
      if (c.nextRetryAt === null || c.nextRetryAt <= nowMs) {
        eligibleNow = true;
        break;
      }
      if (earliestRetryAt === null || c.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = c.nextRetryAt;
      }
    }
    if (!eligibleNow) {
      for (const r of queuedEquipment.returns) {
        if (!isQueuedEquipmentMutationAutoRetryEligible(r, nowMs)) continue;
        if (r.nextRetryAt === null || r.nextRetryAt <= nowMs) {
          eligibleNow = true;
          break;
        }
        if (earliestRetryAt === null || r.nextRetryAt < earliestRetryAt) {
          earliestRetryAt = r.nextRetryAt;
        }
      }
    }
    if (!eligibleNow) {
      for (const p of queuedEquipment.photos) {
        if (!isQueuedEquipmentPhotoAutoRetryEligible(p)) continue;
        if (p.nextRetryAt === null || p.nextRetryAt <= nowMs) {
          eligibleNow = true;
          break;
        }
        if (earliestRetryAt === null || p.nextRetryAt < earliestRetryAt) {
          earliestRetryAt = p.nextRetryAt;
        }
      }
    }
    if (eligibleNow) {
      const cooldownRemaining = equipmentCooldownUntilRef.current - nowMs;
      if (cooldownRemaining > 0) {
        const timer = setTimeout(() => {
          if (isScopeStillActive()) {
            void runEquipmentQueueFlush({ forceRetry: false });
          }
        }, Math.min(cooldownRemaining + 50, 10_000));
        return () => clearTimeout(timer);
      }
      void runEquipmentQueueFlush({ forceRetry: false });
      return;
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, Math.min(earliestRetryAt - nowMs + 50, 300_000));
    const timer = setTimeout(() => {
      if (isScopeStillActive()) {
        void runEquipmentQueueFlush({ forceRetry: false });
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    queueScope,
    hydratingLocal,
    syncingEquipment,
    equipmentTarget,
    queuedEquipment,
    isScopeStillActive,
    runEquipmentQueueFlush,
  ]);

  // Keep workspace-level drawings queue synchronized so tab badge & closed-sheet backoff stay live.
  useEffect(() => {
    drawingsAuthPausedRef.current = false;
    drawingsCooldownUntilRef.current = 0;
    setSyncingDrawings(false);
    if (!queueScope) {
      setQueuedDrawings(emptyDrawingsQueueState());
      return;
    }
    let active = true;
    const refreshDrawingsQueue = () => {
      void teamworkDrawingsQueue.load(queueScope).then((state) => {
        if (active && isScopeStillActive()) setQueuedDrawings(state);
      });
    };
    refreshDrawingsQueue();
    const unsub = teamworkDrawingsQueue.subscribe(refreshDrawingsQueue);
    return () => {
      active = false;
      unsub();
    };
  }, [isScopeStillActive, queueScope]);

  // Schedule automatic backoff retry for queued drawing drafts/revisions/actions when sheet is closed.
  useEffect(() => {
    const totalDrawings = countDrawingsQueueItems(queuedDrawings);
    if (
      !allowed ||
      isReadOnly ||
      !queueScope ||
      hydratingLocal ||
      syncingDrawings ||
      drawingsTarget !== null ||
      drawingsAuthPausedRef.current ||
      totalDrawings === 0
    ) {
      return;
    }
    const nowMs = Date.now();
    const { eligibleNow, earliestRetryAt } = computeNextDrawingsQueueRetryAt(queuedDrawings, {
      nowMs,
    });
    if (eligibleNow) {
      const cooldownRemaining = drawingsCooldownUntilRef.current - nowMs;
      if (cooldownRemaining > 0) {
        const timer = setTimeout(() => {
          if (isScopeStillActive()) {
            void runDrawingsQueueFlush({ forceRetry: false });
          }
        }, Math.min(cooldownRemaining + 50, 10_000));
        return () => clearTimeout(timer);
      }
      void runDrawingsQueueFlush({ forceRetry: false });
      return;
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, Math.min(earliestRetryAt - nowMs + 50, 300_000));
    const timer = setTimeout(() => {
      if (isScopeStillActive()) {
        void runDrawingsQueueFlush({ forceRetry: false });
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    queueScope,
    hydratingLocal,
    syncingDrawings,
    drawingsTarget,
    queuedDrawings,
    isScopeStillActive,
    runDrawingsQueueFlush,
  ]);

  // Schedule automatic backoff retry for queued material receipts across all projects when sheet is closed.
  useEffect(() => {
    if (
      !allowed ||
      isReadOnly ||
      !queueScope ||
      hydratingLocal ||
      syncingMaterialReceipts ||
      materialReceiptsTarget !== null ||
      queuedMaterialReceipts.length === 0
    ) {
      return;
    }
    const nowMs = Date.now();
    let earliestRetryAt: number | null = null;
    let eligibleNow = false;
    for (const item of queuedMaterialReceipts) {
      if (!isQueuedMaterialReceiptAutoRetryEligible(item)) {
        continue;
      }
      if (item.nextRetryAt === null || item.nextRetryAt <= nowMs) {
        eligibleNow = true;
        break;
      }
      if (earliestRetryAt === null || item.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = item.nextRetryAt;
      }
    }
    if (eligibleNow) {
      const cooldownRemaining = materialReceiptsCooldownUntilRef.current - nowMs;
      if (cooldownRemaining > 0) {
        const timer = setTimeout(() => {
          if (isScopeStillActive()) {
            void runMaterialReceiptsQueueFlush({ forceRetry: false });
          }
        }, Math.min(cooldownRemaining + 50, 10_000));
        return () => clearTimeout(timer);
      }
      void runMaterialReceiptsQueueFlush({ forceRetry: false });
      return;
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, Math.min(earliestRetryAt - nowMs + 50, 300_000));
    const timer = setTimeout(() => {
      if (isScopeStillActive()) {
        void runMaterialReceiptsQueueFlush({ forceRetry: false });
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    queueScope,
    hydratingLocal,
    syncingMaterialReceipts,
    materialReceiptsTarget,
    queuedMaterialReceipts,
    isScopeStillActive,
    runMaterialReceiptsQueueFlush,
  ]);

  // Keep workspace-level site log photo queue state synchronized so reconnect & backoff timers stay live even when the sheet is closed.
  useEffect(() => {
    if (!queueScope) {
      setQueuedSiteLogPhotos([]);
      return;
    }
    const refreshSiteLogQueue = () => {
      void teamworkSiteLogPhotoController.load(queueScope).then((items) => {
        if (isScopeStillActive()) setQueuedSiteLogPhotos(items);
      });
    };
    const unsub = teamworkSiteLogPhotoController.subscribe(refreshSiteLogQueue);
    return () => unsub();
  }, [isScopeStillActive, queueScope]);

  // Schedule automatic backoff retry for transiently failed site log photos at workspace level.
  useEffect(() => {
    if (
      !allowed ||
      isReadOnly ||
      !queueScope ||
      hydratingLocal ||
      syncingSiteLogPhotos ||
      teamworkSiteLogPhotoController.getPausedReason(queueScope) !== null
    ) {
      return;
    }
    let earliestRetryAt: number | null = null;
    for (const photo of queuedSiteLogPhotos) {
      if (!photo.retryable || photo.nextRetryAt === null) continue;
      if (photo.status !== 'queued' && photo.status !== 'failed') continue;
      if (earliestRetryAt === null || photo.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = photo.nextRetryAt;
      }
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, earliestRetryAt - Date.now() + 50);
    const timer = setTimeout(() => {
      if (!isScopeStillActive()) return;
      setSyncingSiteLogPhotos(true);
      void teamworkSiteLogPhotoController
        .drain(queueScope, { force: false, isOffline: false, isReadOnly: false })
        .then((res) => {
          if (isScopeStillActive()) setQueuedSiteLogPhotos(res.items);
        })
        .finally(() => {
          if (isScopeStillActive()) setSyncingSiteLogPhotos(false);
        });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    queueScope,
    hydratingLocal,
    syncingSiteLogPhotos,
    queuedSiteLogPhotos,
    isScopeStillActive,
  ]);

  // Schedule automatic retry when transient field photo failures back off while online.
  useEffect(() => {
    if (!allowed || isReadOnly || !effectiveOrgId || !userId || hydratingLocal || syncingTaskPhotos) {
      return;
    }
    let earliestRetryAt: number | null = null;
    for (const photo of queuedTaskPhotos) {
      if (photo.status !== 'queued' || !photo.retryable || photo.nextRetryAt === null) continue;
      if (earliestRetryAt === null || photo.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = photo.nextRetryAt;
      }
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, earliestRetryAt - Date.now() + 50);
    const timer = setTimeout(() => {
      if (!isScopeStillActive()) return;
      void runTaskPhotoDrain({ force: false });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    effectiveOrgId,
    userId,
    hydratingLocal,
    syncingTaskPhotos,
    queuedTaskPhotos,
    isScopeStillActive,
    runTaskPhotoDrain,
  ]);

  // Schedule automatic retry when transient failures (e.g., HTTP 429/503) back off while online.
  useEffect(() => {
    if (!allowed || isReadOnly || !effectiveOrgId || !userId || hydratingLocal || syncingTimeQueue) {
      return;
    }
    let earliestRetryAt: number | null = null;
    for (const op of queuedTimeOps) {
      if (op.status !== 'pending' || !op.retryable || op.nextRetryAt === null) continue;
      if (earliestRetryAt === null || op.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = op.nextRetryAt;
      }
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, earliestRetryAt - Date.now() + 50);
    const timer = setTimeout(() => {
      if (!isScopeStillActive()) return;
      void runTimeQueueFlush({ forceRetry: false, showFeedback: false });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    allowed,
    isReadOnly,
    effectiveOrgId,
    userId,
    hydratingLocal,
    syncingTimeQueue,
    queuedTimeOps,
    isScopeStillActive,
    runTimeQueueFlush,
  ]);

  // Flush pending captures and time operations, refresh local day rollover, and clear stale offline state on foreground resume.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') return;
      setTodayIso(todayIsoInTimeZone(timeZone));
      if (!allowed || isReadOnly || !effectiveOrgId || !userId) return;
      void qc.invalidateQueries({ queryKey: myWorkQueryKey });
      void qc.invalidateQueries({ queryKey: alertsQueryKey });
      void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
      void qc.invalidateQueries({ queryKey: activeTimerProbePrefix });
      if (subTab === 'projects' || timeLogOpen) {
        void qc.invalidateQueries({ queryKey: projectsListQueryKey });
        if (selectedProjectId) {
          void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
        }
      }
      if (subTab === 'approvals' && canSeeManagerApprovals) {
        void qc.invalidateQueries({ queryKey: managerApprovalsQueryKey });
      }
      if (subTab === 'sop') {
        void qc.invalidateQueries({ queryKey: sopListQueryKey });
        if (selectedSopNoteId) {
          void qc.invalidateQueries({ queryKey: sopDocQueryKey });
        }
      }
      if (queuedItemsRef.current.some((item) => item.status === 'pending')) {
        void runQueueFlush({ forceRetry: false, showFeedback: false });
      }
      if (queuedTimeOpsRef.current.some((item) => item.status === 'pending')) {
        void runTimeQueueFlush({ forceRetry: false, showFeedback: false });
      }
      if (
        queuedTaskPhotosRef.current.some(
          (item) => item.status === 'queued' || item.status === 'uploading',
        )
      ) {
        void runTaskPhotoDrain({ force: false });
      }
      if (
        queueScope &&
        queuedSiteLogPhotosRef.current.some(
          (item) =>
            item.status === 'queued' ||
            item.status === 'uploading' ||
            (item.status === 'failed' && item.retryable),
        )
      ) {
        void teamworkSiteLogPhotoController
          .drain(queueScope, {
            force: false,
            includeRetryableFailed: true,
            isOffline: false,
            isReadOnly: false,
          })
          .then((res) => {
            if (isScopeStillActive()) setQueuedSiteLogPhotos(res.items);
          });
      }
      if (
        queueScope &&
        queuedMaterialReceiptsRef.current.some((item) =>
          isQueuedMaterialReceiptAutoRetryEligible(item),
        )
      ) {
        void runMaterialReceiptsQueueFlush({ forceRetry: false });
      }
      if (
        queueScope &&
        (queuedPunchHandoverRef.current.drafts.some((d) =>
          isQueuedPunchDraftAutoRetryEligible(d),
        ) ||
          queuedPunchHandoverRef.current.photos.some((p) =>
            isQueuedPunchPhotoAutoRetryEligible(p),
          ))
      ) {
        void runPunchHandoverQueueFlush({ forceRetry: false });
      }
      if (
        queueScope &&
        (queuedEquipmentRef.current.checkouts.some((c) =>
          isQueuedEquipmentMutationAutoRetryEligible(c),
        ) ||
          queuedEquipmentRef.current.returns.some((r) =>
            isQueuedEquipmentMutationAutoRetryEligible(r),
          ) ||
          queuedEquipmentRef.current.photos.some((p) =>
            isQueuedEquipmentPhotoAutoRetryEligible(p),
          ))
      ) {
        void runEquipmentQueueFlush({ forceRetry: false });
      }
      if (
        queueScope &&
        !drawingsTargetRef.current &&
        (queuedDrawingsRef.current.drawings.some((d) =>
          isQueuedDrawingOpAutoRetryEligible(d),
        ) ||
          queuedDrawingsRef.current.revisions.some((r) =>
            isQueuedDrawingRevisionAutoRetryEligible(r),
          ) ||
          queuedDrawingsRef.current.actions.some((a) =>
            isQueuedDrawingOpAutoRetryEligible(a),
          ))
      ) {
        void runDrawingsQueueFlush({ forceRetry: false });
      }
    });
    return () => subscription.remove();
  }, [
    allowed,
    isReadOnly,
    effectiveOrgId,
    userId,
    runQueueFlush,
    runTimeQueueFlush,
    runTaskPhotoDrain,
    runMaterialReceiptsQueueFlush,
    runPunchHandoverQueueFlush,
    runEquipmentQueueFlush,
    runDrawingsQueueFlush,
    queueScope,
    isScopeStillActive,
    timeZone,
    qc,
    myWorkQueryKey,
    alertsQueryKey,
    weeklyTimesheetQueryKey,
    activeTimerProbePrefix,
    projectsListQueryKey,
    projectBoardQueryKey,
    managerApprovalsQueryKey,
    canSeeManagerApprovals,
    sopListQueryKey,
    sopDocQueryKey,
    subTab,
    timeLogOpen,
    selectedProjectId,
    selectedSopNoteId,
  ]);

  async function handleVerifyMfa() {
    if (verifyingMfa) return;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const res = await session.stepUpMfa();
      if (!res.ok) {
        setMfaFeedback(
          res.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : res.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      const hadTaskDetailMfa = taskDetailNeedsMfaRef.current;
      if (hadTaskDetailMfa) {
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        setTaskDetailError(null);
        if (selectedTaskTargetRef.current) {
          setTaskDetailFeedback({
            tone: 'info',
            text: t('teamwork.taskDetail.mfaVerifiedRetryHint'),
          });
        }
      }
      setManagerApprovalsNeedsMfa(false);
      if (fieldOpsTarget) {
        setFieldOpsRefreshToken((v) => v + 1);
      }
      if (snagsWarrantyTarget) {
        setSnagsWarrantyRefreshToken((v) => v + 1);
      }
      if (boqTarget) {
        setBoqRefreshToken((v) => v + 1);
      }
      if (subcontractsTarget) {
        setSubcontractsRefreshToken((v) => v + 1);
      }
      if (materialReceiptsTarget) {
        setMaterialReceiptsRefreshToken((v) => v + 1);
      }
      punchHandoverAuthPausedRef.current = false;
      punchHandoverCooldownUntilRef.current = 0;
      if (punchHandoverTarget) {
        setPunchHandoverRefreshToken((v) => v + 1);
      } else if (
        queuedPunchHandover.drafts.length > 0 ||
        queuedPunchHandover.photos.length > 0
      ) {
        void runPunchHandoverQueueFlush({ forceRetry: true });
      }
      equipmentAuthPausedRef.current = false;
      equipmentCooldownUntilRef.current = 0;
      if (equipmentTarget) {
        setEquipmentRefreshToken((v) => v + 1);
      } else if (countEquipmentQueueItems(queuedEquipment) > 0) {
        void runEquipmentQueueFlush({ forceRetry: true });
      }
      drawingsAuthPausedRef.current = false;
      drawingsCooldownUntilRef.current = 0;
      if (drawingsTarget) {
        setDrawingsRefreshToken((v) => v + 1);
      } else if (countDrawingsQueueItems(queuedDrawings) > 0) {
        void runDrawingsQueueFlush({ forceRetry: true });
      }
      if (proofsTarget) {
        setProofsRefreshToken((v) => v + 1);
      }
      if (siteLogsTarget) {
        setSiteLogsRefreshToken((v) => v + 1);
      }
      if (queueScope) {
        void teamworkSiteLogPhotoController.drain(queueScope, {
          force: true,
          isOffline: isReadOnlyRef.current,
          isReadOnly: isReadOnlyRef.current,
        });
        if (queuedMaterialReceiptsRef.current.length > 0 && !isReadOnlyRef.current) {
          void runMaterialReceiptsQueueFlush({ forceRetry: true });
        }
        if (
          queuedPunchHandoverRef.current.drafts.length +
            queuedPunchHandoverRef.current.photos.length >
            0 &&
          !isReadOnlyRef.current
        ) {
          void runPunchHandoverQueueFlush({ forceRetry: true });
        }
        if (
          countEquipmentQueueItems(queuedEquipmentRef.current) > 0 &&
          !isReadOnlyRef.current
        ) {
          void runEquipmentQueueFlush({ forceRetry: true });
        }
        if (
          countDrawingsQueueItems(queuedDrawingsRef.current) > 0 &&
          !drawingsTarget &&
          !isReadOnlyRef.current
        ) {
          void runDrawingsQueueFlush({ forceRetry: true });
        }
      }
      await Promise.all([
        myWorkQuery.refetch(),
        alertsQuery.refetch(),
        weeklyTimesheetQuery.refetch(),
        ...(subTab === 'projects' || timeLogOpen ? [projectsListQuery.refetch()] : []),
        ...(subTab === 'projects' && selectedProjectId ? [projectBoardQuery.refetch()] : []),
        ...(subTab === 'projects' && selectedTaskTargetRef.current
          ? [
              loadSelectedTaskDetail(selectedTaskTargetRef.current, {
                isRefresh: true,
                preserveFeedback: hadTaskDetailMfa,
              }),
            ]
          : []),
        ...(subTab === 'approvals' && canSeeManagerApprovals
          ? [managerApprovalsQuery.refetch()]
          : []),
        ...(subTab === 'sop' ? [sopListQuery.refetch()] : []),
        ...(subTab === 'sop' && selectedSopNoteId ? [sopDocQuery.refetch()] : []),
      ]);
      if (queuedItems.length > 0) {
        await runQueueFlush({ forceRetry: true, showFeedback: true });
      }
      if (queuedTimeOps.length > 0) {
        await runTimeQueueFlush({ forceRetry: true, showFeedback: true });
      }
      if (queuedTaskPhotosRef.current.length > 0) {
        await runTaskPhotoDrain({ force: true });
      }
    } finally {
      setVerifyingMfa(false);
    }
  }

  async function handleCompleteTodo(todo: CachedMyWorkTodo) {
    if (isReadOnly || !orgId || !userId) {
      setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
      return;
    }
    if (completingTodoId || reschedulingTodoId) return;
    setCompletingTodoId(todo.id);
    setMyWorkFeedback(null);
    const startEpoch = teamworkCache.epoch();
    try {
      const outcome = await completeMyWorkTodo({
        client,
        todoId: todo.id,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
        } else if (outcome.kind === 'conflict') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.feedback.conflict') });
          void myWorkQuery.refetch();
        } else if (outcome.kind === 'mfa') {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
        }
        return;
      }

      if (cachedSnapshot) {
        const nextSnap = applyTodoCompletedToSnapshot(cachedSnapshot, todo.id);
        setCachedSnapshot(nextSnap);
        const { v: _version, ...withoutVersion } = nextSnap;
        void teamworkCache.save(withoutVersion, { expectedEpoch: startEpoch }).catch(() => undefined);
      }

      const nextOccurrenceDue = outcome.value.nextDueOn ?? null;
      setMyWorkFeedback({
        tone: 'info',
        text: nextOccurrenceDue
          ? t('teamwork.feedback.completedRecurring', {
              title: todo.title,
              nextDate: formatDateShort(nextOccurrenceDue, locale),
            })
          : t('teamwork.feedback.completed', { title: todo.title }),
      });
      void myWorkQuery.refetch();
      void qc.invalidateQueries({ queryKey: ['teamwork', 'vy-eod-wrapup'] });
    } finally {
      setCompletingTodoId(null);
    }
  }

  async function handleAcknowledgeOnboardingSop(item: {
    noteId: string;
    title: string;
    currentRevision: number;
  }) {
    if (isReadOnly || !orgId || !userId) {
      const msg: TeamworkFeedbackBanner = {
        tone: 'warn',
        text: t('teamwork.onboarding.feedbackOffline'),
      };
      setMyWorkFeedback(msg);
      setAlertsFeedback(msg);
      return;
    }
    if (acknowledgingSopKey !== null) return;
    const key = `${item.noteId}:${item.currentRevision}`;
    setAcknowledgingSopKey(key);
    setMyWorkFeedback(null);
    setAlertsFeedback(null);
    const startEpoch = teamworkCache.epoch();
    const startAlertsEpoch = teamworkCache.alertsEpoch();
    try {
      const outcome = await acknowledgeOnboardingSopOnServer({
        client,
        noteId: item.noteId,
        revision: item.currentRevision,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        const msg: TeamworkFeedbackBanner =
          outcome.kind === 'offline'
            ? { tone: 'warn', text: t('teamwork.onboarding.feedbackOffline') }
            : outcome.kind === 'mfa'
              ? { tone: 'danger', text: t('teamwork.error.mfa') }
              : { tone: 'danger', text: t('teamwork.onboarding.feedbackFailed') };
        setMyWorkFeedback(msg);
        setAlertsFeedback(msg);
        return;
      }

      const ackedRev = outcome.value.acknowledgedRevision;
      const latestSnapshot = cachedSnapshotRef.current;
      if (latestSnapshot) {
        const nextSnap = applyOnboardingSopAcknowledgedToMyWorkSnapshot(
          latestSnapshot,
          item.noteId,
          ackedRev,
        );
        cachedSnapshotRef.current = nextSnap;
        setCachedSnapshot(nextSnap);
        const { v: _version, ...withoutVersion } = nextSnap;
        void teamworkCache.save(withoutVersion, { expectedEpoch: startEpoch }).catch(() => undefined);
      }
      const latestAlerts = cachedAlertsRef.current;
      if (latestAlerts) {
        const nextAlerts = applyOnboardingSopAcknowledgedToAlertsSnapshot(
          latestAlerts,
          item.noteId,
          ackedRev,
        );
        cachedAlertsRef.current = nextAlerts;
        setCachedAlerts(nextAlerts);
        const { v: _version, ...withoutVersion } = nextAlerts;
        void teamworkCache
          .saveAlerts(withoutVersion, { expectedEpoch: startAlertsEpoch })
          .catch(() => undefined);
      }

      const okMsg: TeamworkFeedbackBanner = {
        tone: 'info',
        text: t('teamwork.onboarding.feedbackAcked', { title: item.title }),
      };
      setMyWorkFeedback(okMsg);
      setAlertsFeedback(okMsg);
      void myWorkQuery.refetch();
      void alertsQuery.refetch();
    } finally {
      setAcknowledgingSopKey((cur) => (cur === key ? null : cur));
    }
  }

  async function handleRescheduleTodo(todo: CachedMyWorkTodo, dueOn: string) {
    if (isReadOnly || !orgId || !userId) {
      setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
      return;
    }
    if (completingTodoId || reschedulingTodoId) return;
    setReschedulingTodoId(todo.id);
    setMyWorkFeedback(null);
    const startEpoch = teamworkCache.epoch();
    try {
      const outcome = await rescheduleMyWorkTodo({
        client,
        todoId: todo.id,
        dueOn,
        expectedRevision: todo.revision,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
        } else if (outcome.kind === 'conflict') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.feedback.conflict') });
          void myWorkQuery.refetch();
        } else if (outcome.kind === 'mfa') {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
        }
        return;
      }

      if (cachedSnapshot) {
        const nextSnap = applyTodoRescheduledToSnapshot(cachedSnapshot, todo.id, dueOn, todayIso);
        setCachedSnapshot(nextSnap);
        const { v: _version, ...withoutVersion } = nextSnap;
        void teamworkCache.save(withoutVersion, { expectedEpoch: startEpoch }).catch(() => undefined);
      }

      setMyWorkFeedback({
        tone: 'info',
        text: t('teamwork.feedback.rescheduled', {
          title: todo.title,
          date: formatDateShort(dueOn, locale),
        }),
      });
      void myWorkQuery.refetch();
      void qc.invalidateQueries({ queryKey: ['teamwork', 'vy-eod-wrapup'] });
    } finally {
      setReschedulingTodoId(null);
    }
  }

  async function handleQuickCaptureSubmit(draft: QuickCaptureSubmitDraft): Promise<boolean> {
    if (submittingRef.current) return false;
    if (!queueScope) {
      setCaptureFeedback({ tone: 'warn', text: t('teamwork.capture.syncScopeRequired') });
      return false;
    }
    submittingRef.current = true;
    setSubmittingCapture(true);
    setCaptureFeedback(null);
    const startEpoch = teamworkCaptureQueue.epoch();
    try {
      const enqueued = await teamworkCaptureQueue.enqueue(
        queueScope,
        {
          kind: draft.kind,
          title: draft.title,
          body: draft.body,
          dueOn: draft.dueOn,
          timeZone,
          priority: draft.priority,
        },
        { crypto: deviceCrypto, now: () => Date.now() },
        { expectedEpoch: startEpoch, isScopeStillActive },
      );
      if (!isScopeStillActive()) return false;
      if (!enqueued.ok) {
        if (enqueued.reason === 'queue_full') {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.capture.validation.queueFull', {
              max: String(MAX_OFFLINE_CAPTURE_ITEMS),
            }),
          });
        } else if (enqueued.reason === 'too_large') {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.capture.validation.queueTooLarge'),
          });
        } else {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.capture.feedback.saveFailed'),
          });
        }
        return false;
      }

      setQueuedItems(enqueued.items);

      if (!isReadOnly && effectiveOrgId && userId) {
        setSyncingQueue(true);
        let flushed;
        try {
          flushed = await flushTeamworkCaptureQueue({
            queue: teamworkCaptureQueue,
            scope: queueScope,
            client,
            forceRetry: false,
            isScopeStillActive,
            onKernelError: (err) => void session.reportKernelError(err),
          });
        } catch {
          if (isScopeStillActive()) {
            setCaptureFeedback({
              tone: 'warn',
              text: t('teamwork.capture.feedback.queuedOffline'),
            });
          }
          return true;
        } finally {
          setSyncingQueue(false);
        }
        if (!isScopeStillActive() || flushed.stoppedReason === 'stale') return true;
        setQueuedItems(flushed.items);
        if (flushed.syncedTodos > 0) {
          void qc.invalidateQueries({ queryKey: myWorkQueryKey });
        }
        if (flushed.syncedCount > 0 && flushed.remainingCount === 0) {
          setCaptureFeedback({ tone: 'info', text: t('teamwork.capture.feedback.synced') });
        } else if (flushed.syncedCount > 0 && flushed.remainingCount > 0) {
          setCaptureFeedback({
            tone: 'warn',
            text: t('teamwork.capture.feedback.flushPartial', {
              synced: String(flushed.syncedCount),
              remaining: String(flushed.remainingCount),
            }),
          });
        } else if (flushed.stoppedReason === 'mfa') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (flushed.stoppedReason === 'auth') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
        } else if (flushed.stoppedReason === 'module_off') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.moduleOff') });
        } else if (flushed.stoppedReason === 'offline' || flushed.stoppedReason === 'busy') {
          setCaptureFeedback({
            tone: 'warn',
            text: t('teamwork.capture.feedback.queuedOffline'),
          });
        } else {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.feedback.actionFailed'),
          });
        }
      } else {
        setCaptureFeedback({
          tone: 'warn',
          text: t('teamwork.capture.feedback.queuedOffline'),
        });
      }
      return true;
    } finally {
      submittingRef.current = false;
      setSubmittingCapture(false);
    }
  }

  const handleResetVoiceAi = useCallback(() => {
    voiceStructureSeqRef.current += 1;
    voiceStructuringRef.current = false;
    setVoiceAiStructuring(false);
    setVoiceAiResult(null);
    setVoiceAiError(null);
  }, []);

  const handleClearVoicePendingRetry = useCallback(() => {
    voicePendingRetryTrackerRef.current.clear();
    setVoicePendingRetrySignatures(new Set());
  }, []);

  async function handleStructureVoiceTranscript(input: VoiceStructureRequestInput) {
    if (!allowed || isReadOnly || !orgId || !userId || voiceStructuringRef.current) return;
    const seq = ++voiceStructureSeqRef.current;
    voiceStructuringRef.current = true;
    setVoiceAiStructuring(true);
    setVoiceAiResult(null);
    setVoiceAiError(null);
    try {
      const outcome = await structureVoiceTranscriptOnServer({
        client,
        transcript: input.transcript,
        locale: input.locale,
        timeZone,
        preferredTarget: input.preferredTarget,
        preferredProjectId: input.preferredProjectId,
        preferredListId: input.preferredListId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive() || voiceStructureSeqRef.current !== seq) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          setVoiceAiError(t('teamwork.error.mfa'));
        } else if (outcome.kind === 'auth') {
          setVoiceAiError(t('teamwork.error.auth'));
        } else if (outcome.kind === 'module-disabled') {
          setVoiceAiError(t('teamwork.projects.moduleOff'));
        } else {
          setVoiceAiError(t('teamwork.voice.aiErrorFallback'));
        }
        return;
      }
      setVoiceAiResult(outcome.value);
    } finally {
      if (voiceStructureSeqRef.current === seq) {
        voiceStructuringRef.current = false;
        setVoiceAiStructuring(false);
      }
    }
  }

  const voiceScopeKey = `${serverUrl}|${orgSlug.toLowerCase()}|${userId ?? ''}`;

  function resolveVoiceConfirmIdempotencyKey(draft: VoiceCaptureConfirmDraft): {
    signature: string;
    key: string;
  } {
    const signature = computeVoiceDraftSignature(voiceScopeKey, draft);
    const key = voicePendingRetryTrackerRef.current.resolveKey(signature, () =>
      createIdempotencyKey(deviceCrypto),
    );
    return { signature, key };
  }

  async function handleSubmitVoiceProjectTask(draft: VoiceCaptureConfirmDraft): Promise<boolean> {
    if (!allowed || submittingRef.current) return false;
    if (isReadOnly || !orgId || !userId) {
      setCaptureFeedback({ tone: 'warn', text: t('teamwork.voice.feedback.projectTaskOffline') });
      return false;
    }
    submittingRef.current = true;
    setSubmittingCapture(true);
    setCaptureFeedback(null);
    const attemptSeq = voicePendingRetryTrackerRef.current.beginAttempt();
    const { signature, key: idempotencyKey } = resolveVoiceConfirmIdempotencyKey(draft);
    try {
      const outcome = await createConfirmedProjectTaskOnServer({
        client,
        projectId: draft.projectId,
        title: draft.title,
        description: draft.description,
        dueOn: draft.dueOn,
        dueTime: draft.dueTime,
        timeZone,
        projectPriority: draft.projectPriority,
        checklist: draft.checklist,
        idempotencyKey,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return false;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          // Only arm pending-retry state if the sheet has not unmounted/cleared mid-request.
          if (voicePendingRetryTrackerRef.current.markAmbiguousTimeout(attemptSeq, signature)) {
            setVoicePendingRetrySignatures(voicePendingRetryTrackerRef.current.pendingSignatures());
          }
          setCaptureFeedback({
            tone: 'warn',
            text: t('teamwork.voice.feedback.projectTaskRetryOffline'),
          });
        } else if (outcome.kind === 'mfa') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (outcome.kind === 'auth') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
        } else if (outcome.kind === 'module-disabled') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.projects.moduleOff') });
        } else if (outcome.kind === 'forbidden') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
        } else {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.voice.feedback.projectTaskFailed'),
          });
        }
        return false;
      }
      voicePendingRetryTrackerRef.current.clear();
      setVoicePendingRetrySignatures(new Set());
      setCaptureFeedback({
        tone: 'info',
        text: t('teamwork.voice.feedback.projectTaskCreated', { title: draft.title }),
      });
      void qc.invalidateQueries({ queryKey: myWorkQueryKey });
      void qc.invalidateQueries({ queryKey: projectsListQueryKey });
      if (draft.projectId && selectedProjectId === draft.projectId) {
        void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
      }
      return true;
    } finally {
      submittingRef.current = false;
      setSubmittingCapture(false);
    }
  }

  async function handleSubmitVoiceOnlineTodo(draft: VoiceCaptureConfirmDraft): Promise<boolean> {
    if (!allowed || submittingRef.current) return false;
    const draftSignature = computeVoiceDraftSignature(voiceScopeKey, draft);
    if (isReadOnly || !orgId || !userId) {
      // Block offline enqueueing ONLY for the exact draft signature that timed out ambiguously.
      if (voicePendingRetryTrackerRef.current.matchesPending(draftSignature)) {
        setCaptureFeedback({
          tone: 'warn',
          text: t('teamwork.voice.feedback.todoRetryOffline'),
        });
        return false;
      }
      return handleQuickCaptureSubmit({
        kind: 'todo',
        title: draft.title,
        body: formatBodyWithChecklist(draft.description, draft.checklist, {
          offlineDueTime: draft.dueTime,
        }),
        dueOn: draft.dueOn,
        priority: draft.todoPriority,
      });
    }
    submittingRef.current = true;
    setSubmittingCapture(true);
    setCaptureFeedback(null);
    const attemptSeq = voicePendingRetryTrackerRef.current.beginAttempt();
    const { signature, key: idempotencyKey } = resolveVoiceConfirmIdempotencyKey(draft);
    try {
      const outcome = await createConfirmedOnlineTodoOnServer({
        client,
        title: draft.title,
        description: draft.description,
        dueOn: draft.dueOn,
        dueTime: draft.dueTime,
        timeZone,
        todoPriority: draft.todoPriority,
        listId: draft.listId,
        checklist: draft.checklist,
        idempotencyKey,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return false;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          // Only arm pending-retry state if the sheet has not unmounted/cleared mid-request.
          if (voicePendingRetryTrackerRef.current.markAmbiguousTimeout(attemptSeq, signature)) {
            setVoicePendingRetrySignatures(voicePendingRetryTrackerRef.current.pendingSignatures());
          }
          setCaptureFeedback({
            tone: 'warn',
            text: t('teamwork.voice.feedback.todoRetryOffline'),
          });
          return false;
        } else if (outcome.kind === 'mfa') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          return false;
        } else if (outcome.kind === 'auth') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          return false;
        } else if (outcome.kind === 'module-disabled') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.moduleOff') });
          return false;
        } else {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
          return false;
        }
      }
      voicePendingRetryTrackerRef.current.clear();
      setVoicePendingRetrySignatures(new Set());
      setCaptureFeedback({
        tone: 'info',
        text: t('teamwork.voice.feedback.todoCreated', { title: draft.title }),
      });
      void qc.invalidateQueries({ queryKey: myWorkQueryKey });
      return true;
    } finally {
      submittingRef.current = false;
      setSubmittingCapture(false);
    }
  }

  async function handleRemoveQueuedItem(itemId: string) {
    if (!queueScope) return;
    const startEpoch = teamworkCaptureQueue.epoch();
    const remaining = await teamworkCaptureQueue.remove(queueScope, itemId, {
      expectedEpoch: startEpoch,
      isScopeStillActive,
    });
    if (!isScopeStillActive()) return;
    setQueuedItems(remaining);
  }

  async function handleRetryQueuedItem(itemId: string) {
    if (!queueScope) return;
    const startEpoch = teamworkCaptureQueue.epoch();
    const reset = await teamworkCaptureQueue.update(
      queueScope,
      (items) => ({
        write: true,
        items: items.map((item) =>
          item.id === itemId
            ? {
                ...item,
                status: 'pending' as const,
                attempts: 0,
                nextRetryAt: null,
                retryable: true,
                updatedAt: Date.now(),
              }
            : item,
        ),
      }),
      { expectedEpoch: startEpoch, isScopeStillActive },
    );
    if (!isScopeStillActive()) return;
    setQueuedItems(reset.items);
    await runQueueFlush({ forceRetry: true, showFeedback: true });
  }

  async function handleUpdateProjectTaskStatus(
    projectId: string,
    task: CachedProjectBoardTask,
    nextStatus: CachedTaskStatus,
  ) {
    if (isReadOnly || !orgId || !userId) {
      setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
      return;
    }
    if (task.status === nextStatus) return;
    const lock = taskActionLockRef.current;
    if (!lock.tryAcquire(task.id)) return;
    setBusyTaskIds(lock.lockedIds());
    setProjectsFeedback(null);

    const previousStatus = task.status;
    const startEpoch = teamworkProjectsCache.epoch();

    setProjectsSnapshot((prev) =>
      prev ? applyTaskStatusPatchToSnapshot(prev, projectId, task.id, nextStatus).snapshot : prev,
    );

    try {
      const outcome = await setProjectTaskStatusOnServer({
        client,
        role,
        taskId: task.id,
        status: nextStatus,
        crypto: deviceCrypto,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        // Roll back only this task's status so concurrent edits on other tasks remain intact.
        setProjectsSnapshot((prev) =>
          prev
            ? applyTaskStatusPatchToSnapshot(prev, projectId, task.id, previousStatus).snapshot
            : prev,
        );
        if (outcome.kind === 'offline') {
          setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
        } else if (outcome.kind === 'mfa') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (outcome.kind === 'forbidden') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
        } else {
          setProjectsFeedback({
            tone: 'danger',
            text: t('teamwork.projects.feedback.statusFailed'),
          });
        }
        return;
      }

      const confirmedSnapshot = projectsSnapshotRef.current
        ? applyTaskStatusPatchToSnapshot(
            projectsSnapshotRef.current,
            projectId,
            task.id,
            outcome.value.status,
          ).snapshot
        : null;
      setProjectsSnapshot((prev) =>
        prev
          ? applyTaskStatusPatchToSnapshot(prev, projectId, task.id, outcome.value.status).snapshot
          : prev,
      );
      if (confirmedSnapshot) {
        const { v: _version, ...withoutVersion } = confirmedSnapshot;
        void teamworkProjectsCache
          .save(withoutVersion, { expectedEpoch: startEpoch })
          .catch(() => undefined);
      }

      setProjectsFeedback({
        tone: 'info',
        text: t('teamwork.projects.feedback.statusUpdated', {
          title: task.title,
          status: t(taskStatusLabelKey(outcome.value.status)),
        }),
      });
      void projectBoardQuery.refetch();
      void projectsListQuery.refetch();
      void myWorkQuery.refetch();
    } finally {
      lock.release(task.id);
      if (isScopeStillActive()) {
        setBusyTaskIds(lock.lockedIds());
      }
    }
  }

  async function handleExpandTaskComments(
    taskId: string,
    ensuredComment?: ProjectTaskCommentItem,
  ) {
    if (isReadOnly || !orgId || !userId) return;
    if (loadingCommentsTaskIdsRef.current.has(taskId)) return;
    loadingCommentsTaskIdsRef.current.add(taskId);
    setLoadingCommentsTaskIds(new Set(loadingCommentsTaskIdsRef.current));
    setCommentsErrorByTaskId((prev) => ({ ...prev, [taskId]: null }));
    try {
      const outcome = await loadProjectTaskCommentsFromServer({
        client,
        role,
        taskId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        setCommentsErrorByTaskId((prev) => ({
          ...prev,
          [taskId]:
            outcome.kind === 'offline'
              ? t('teamwork.projects.comments.offlineHint')
              : t('teamwork.projects.comments.loadError'),
        }));
        return;
      }
      const merged =
        ensuredComment && !outcome.value.some((c) => c.id === ensuredComment.id)
          ? [ensuredComment, ...outcome.value].slice(0, 10)
          : outcome.value;
      setTaskCommentsByTaskId((prev) => ({ ...prev, [taskId]: merged }));
    } finally {
      loadingCommentsTaskIdsRef.current.delete(taskId);
      if (isScopeStillActive()) {
        setLoadingCommentsTaskIds(new Set(loadingCommentsTaskIdsRef.current));
      }
    }
  }

  async function handleSubmitTaskComment(
    projectId: string,
    taskId: string,
    body: string,
  ): Promise<boolean> {
    if (isReadOnly || !orgId || !userId) {
      setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
      return false;
    }
    if (commentingTaskIdsRef.current.has(taskId)) return false;
    commentingTaskIdsRef.current.add(taskId);
    setCommentingTaskIds(new Set(commentingTaskIdsRef.current));
    setProjectsFeedback(null);
    const startEpoch = teamworkProjectsCache.epoch();
    try {
      const outcome = await commentOnProjectTaskOnServer({
        client,
        role,
        taskId,
        body,
        crypto: deviceCrypto,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return false;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
        } else if (outcome.kind === 'mfa') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (outcome.kind === 'forbidden') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
        } else {
          setProjectsFeedback({
            tone: 'danger',
            text: t('teamwork.projects.feedback.commentFailed'),
          });
        }
        return false;
      }

      const nextSnapshot = projectsSnapshotRef.current
        ? applyTaskCommentCountIncrement(projectsSnapshotRef.current, projectId, taskId)
        : null;
      setProjectsSnapshot((prev) =>
        prev ? applyTaskCommentCountIncrement(prev, projectId, taskId) : prev,
      );
      if (nextSnapshot) {
        const { v: _version, ...withoutVersion } = nextSnapshot;
        void teamworkProjectsCache
          .save(withoutVersion, { expectedEpoch: startEpoch })
          .catch(() => undefined);
      }

      const postedComment: ProjectTaskCommentItem = {
        id: outcome.value.commentId,
        body: body.trim(),
        authorType: 'user',
        tainted: false,
        createdAt: new Date().toISOString(),
      };
      setTaskCommentsByTaskId((prev) => {
        const existing = prev[taskId] ?? [];
        if (existing.some((c) => c.id === postedComment.id)) return prev;
        return { ...prev, [taskId]: [postedComment, ...existing].slice(0, 10) };
      });
      setProjectsFeedback({
        tone: 'info',
        text: t('teamwork.projects.feedback.commentPosted'),
      });
      void handleExpandTaskComments(taskId, postedComment);
      return true;
    } finally {
      commentingTaskIdsRef.current.delete(taskId);
      if (isScopeStillActive()) {
        setCommentingTaskIds(new Set(commentingTaskIdsRef.current));
      }
    }
  }

  const handleOpenTimeLog = useCallback(
    (target?: TimeLogTarget) => {
      setShareSheetTarget(null);
      setTimeLogTarget(target ?? null);
      setTimeFeedback(null);
      setTimerConflict(null);
      setTimeLogOpen(true);
      if (!isReadOnly) {
        void weeklyTimesheetQuery.refetch();
        if (!projectsSnapshotRef.current) {
          void projectsListQuery.refetch();
        }
      }
    },
    [isReadOnly, weeklyTimesheetQuery, projectsListQuery],
  );

  async function handleStartTimer(
    draft: StartTimerDraft,
    options?: { stopExisting?: boolean },
  ): Promise<boolean> {
    if (!allowed || !queueScope || hydratingLocal || startingTimerRef.current) return false;
    startingTimerRef.current = true;
    setStartingTimer(true);
    setTimeFeedback(null);
    const startEpoch = teamworkTimeQueue.epoch();

    try {
      const startOfflineLocal = async (
        pendingStartIdempotencyKey: string | null = null,
      ): Promise<boolean> => {
        if (options?.stopExisting) {
          setTimeFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
          return false;
        }
        if (activeTimerRef.current) {
          setTimeFeedback({ tone: 'warn', text: t('teamwork.time.timer.conflictTitle') });
          return false;
        }
        const offlineTimer: PersistedActiveTimer = {
          origin: 'offline',
          serverEntryId: null,
          ...(pendingStartIdempotencyKey ? { pendingStartIdempotencyKey } : {}),
          projectId: draft.projectId,
          projectName: draft.projectName,
          taskId: draft.taskId,
          taskTitle: draft.taskTitle,
          startedAt: new Date().toISOString(),
          billable: draft.billable,
          note: draft.note,
        };
        const persisted = await teamworkTimeQueue.setActiveTimer(queueScope, offlineTimer, {
          expectedEpoch: startEpoch,
          isScopeStillActive,
        });
        if (!isScopeStillActive()) return false;
        if (!persisted.saved) {
          setTimeFeedback({ tone: 'danger', text: t('teamwork.time.feedback.actionFailed') });
          return false;
        }
        setActiveTimer(persisted.state.activeTimer);
        setQueuedTimeOps(persisted.state.items);
        setTimerConflict(null);
        setTimeFeedback({
          tone: 'warn',
          text: t('teamwork.time.feedback.startedOffline', { project: draft.projectName }),
        });
        return true;
      };

      if (isReadOnly) {
        return await startOfflineLocal(null);
      }

      const startKey = createIdempotencyKey(deviceCrypto);
      const outcome = await startProjectTimerOnServer({
        client,
        role,
        projectId: draft.projectId,
        taskId: draft.taskId,
        billable: draft.billable,
        note: draft.note,
        stopExisting: options?.stopExisting === true,
        crypto: deviceCrypto,
        idempotencyKey: startKey,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return false;

      if (outcome.ok) {
        const nextTimer: PersistedActiveTimer = {
          origin: 'server',
          serverEntryId: outcome.value.entry.id,
          projectId: outcome.value.entry.projectId,
          projectName: draft.projectName,
          taskId: outcome.value.entry.taskId,
          taskTitle: draft.taskTitle,
          startedAt: outcome.value.entry.startedAt,
          billable: outcome.value.entry.billable,
          note: outcome.value.entry.note ?? '',
        };
        const persisted = await teamworkTimeQueue.setActiveTimer(queueScope, nextTimer, {
          expectedEpoch: startEpoch,
          isScopeStillActive,
        });
        if (!isScopeStillActive()) return false;
        setActiveTimer(persisted.saved ? persisted.state.activeTimer : nextTimer);
        setTimerConflict(null);
        setTimeFeedback({
          tone: 'info',
          text: options?.stopExisting
            ? t('teamwork.time.feedback.switched', { project: draft.projectName })
            : t('teamwork.time.feedback.started', { project: draft.projectName }),
        });
        void qc.cancelQueries({ queryKey: weeklyTimesheetQueryKey });
        clearActiveTimerProbeCache();
        void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
        return true;
      }

      if (
        outcome.kind === 'conflict' &&
        (outcome.conflict || outcome.code === 'TIMER_ALREADY_RUNNING')
      ) {
        setTimerConflict({ conflict: outcome.conflict ?? null, requested: draft });
        setTimeFeedback({ tone: 'warn', text: t('teamwork.time.timer.conflictTitle') });
        return false;
      }
      if (outcome.kind === 'offline') {
        return await startOfflineLocal(startKey);
      }
      if (outcome.kind === 'mfa') {
        setTimeFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
      } else if (outcome.kind === 'auth') {
        setTimeFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
      } else if (outcome.kind === 'module-disabled') {
        setTimeFeedback({ tone: 'danger', text: t('teamwork.time.pulse.moduleOff') });
      } else if (outcome.kind === 'forbidden') {
        setTimeFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
      } else {
        setTimeFeedback({ tone: 'danger', text: t('teamwork.time.feedback.actionFailed') });
      }
      return false;
    } finally {
      startingTimerRef.current = false;
      if (isScopeStillActive()) {
        setStartingTimer(false);
      }
    }
  }

  async function handleStopTimer(): Promise<boolean> {
    const current = activeTimerRef.current;
    if (!allowed || !queueScope || hydratingLocal || !current || stoppingTimerRef.current) {
      return false;
    }
    stoppingTimerRef.current = true;
    setStoppingTimer(true);
    setTimeFeedback(null);
    const startEpoch = teamworkTimeQueue.epoch();
    const stoppedAtMs = Date.now();
    const stoppedAtIso = new Date(stoppedAtMs).toISOString();
    const elapsed = computeElapsedDurationMinutes(current.startedAt, stoppedAtMs);

    const publishFeedback = (banner: TeamworkFeedbackBanner) => {
      setTimeFeedback(banner);
      if (!timeLogOpen) {
        setMyWorkFeedback(banner);
        setProjectsFeedback(banner);
      }
    };

    try {
      const isAmbiguousStartTimer =
        current.origin === 'offline' && Boolean(current.pendingStartIdempotencyKey);
      if (current.origin === 'offline' && !isAmbiguousStartTimer) {
        const enqueued = await teamworkTimeQueue.enqueueLogTime(
          queueScope,
          {
            projectId: current.projectId,
            projectName: current.projectName,
            taskId: current.taskId,
            taskTitle: current.taskTitle,
            startedAt: current.startedAt,
            durationMinutes: elapsed.durationMinutes,
            billable: current.billable,
            note: current.note,
            clampedToMax: elapsed.clampedToMax,
            clearActiveTimer: true,
          },
          { crypto: deviceCrypto, now: () => stoppedAtMs },
          { expectedEpoch: startEpoch, isScopeStillActive },
        );
        if (!isScopeStillActive()) return false;
        if (!enqueued.ok) {
          publishFeedback({
            tone: 'danger',
            text:
              enqueued.reason === 'queue_full'
                ? t('teamwork.time.validation.queueFull', { max: String(MAX_OFFLINE_TIME_OPS) })
                : enqueued.reason === 'too_large'
                  ? t('teamwork.time.validation.queueTooLarge')
                  : t('teamwork.time.feedback.actionFailed'),
          });
          return false;
        }
        setActiveTimer(enqueued.state.activeTimer);
        setQueuedTimeOps(enqueued.state.items);

        if (!isReadOnly && effectiveOrgId && userId) {
          setSyncingTimeQueue(true);
          try {
            const flushed = await flushTeamworkTimeQueue({
              queue: teamworkTimeQueue,
              scope: queueScope,
              client,
              forceRetry: false,
              isScopeStillActive,
              onKernelError: (err) => void session.reportKernelError(err),
            });
            if (!isScopeStillActive() || flushed.stoppedReason === 'stale') return true;
            if (flushed.syncedStopCount > 0 || flushed.resolvedAlreadyStoppedCount > 0) {
              clearActiveTimerProbeCache();
            }
            setActiveTimer(flushed.state.activeTimer);
            setQueuedTimeOps(flushed.state.items);
            if (flushed.syncedCount > 0 || flushed.resolvedAlreadyStoppedCount > 0) {
              void qc.cancelQueries({ queryKey: weeklyTimesheetQueryKey });
              void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
              void qc.invalidateQueries({ queryKey: projectsListQueryKey });
            }
            const hoursLabel = formatHoursLabel(elapsed.durationMinutes, locale);
            if (flushed.syncedCount > 0 && flushed.remainingCount === 0) {
              publishFeedback({
                tone: elapsed.clampedToMax || flushed.clampedCount > 0 ? 'warn' : 'info',
                text:
                  elapsed.clampedToMax || flushed.clampedCount > 0
                    ? t('teamwork.time.feedback.stoppedClamped', {
                        hours: hoursLabel,
                        project: current.projectName,
                      })
                    : t('teamwork.time.feedback.stopped', {
                        hours: hoursLabel,
                        project: current.projectName,
                      }),
              });
            } else if (flushed.syncedCount > 0 && flushed.remainingCount > 0) {
              publishFeedback({
                tone: 'warn',
                text: t('teamwork.time.feedback.flushPartial', {
                  synced: String(flushed.syncedCount),
                  remaining: String(flushed.remainingCount),
                }),
              });
            } else if (flushed.stoppedReason === 'mfa') {
              publishFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
            } else if (flushed.stoppedReason === 'auth') {
              publishFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
            } else if (flushed.stoppedReason === 'module_off') {
              publishFeedback({ tone: 'danger', text: t('teamwork.time.pulse.moduleOff') });
            } else {
              publishFeedback({
                tone: 'warn',
                text: t('teamwork.time.feedback.queuedOffline'),
              });
            }
          } catch {
            if (isScopeStillActive()) {
              publishFeedback({
                tone: 'warn',
                text: t('teamwork.time.feedback.queuedOffline'),
              });
            }
          } finally {
            setSyncingTimeQueue(false);
          }
        } else {
          publishFeedback({
            tone: 'warn',
            text: t('teamwork.time.feedback.queuedOffline'),
          });
        }
        return true;
      }

      // Server-origin active timer (or ambiguous lost-response startTime): write-ahead enqueue stop-timer
      // with immutable idempotencyKey + atomic clearActiveTimer. If startTime response was lost, enable
      // fallbackLogOnNotRunning so flush stops any running server timer first and only calls logTime if none exists.
      const enqueued = await teamworkTimeQueue.enqueueStopTimer(
        queueScope,
        {
          entryId: current.serverEntryId,
          projectId: current.projectId,
          projectName: current.projectName,
          taskId: current.taskId,
          taskTitle: current.taskTitle,
          startedAt: current.startedAt,
          stoppedAt: stoppedAtIso,
          estimatedMinutes: elapsed.durationMinutes,
          billable: current.billable,
          note: current.note,
          clearActiveTimer: true,
          ...(isAmbiguousStartTimer ? { fallbackLogOnNotRunning: true } : {}),
        },
        { crypto: deviceCrypto, now: () => stoppedAtMs },
        { expectedEpoch: startEpoch, isScopeStillActive },
      );
      if (!isScopeStillActive()) return false;

      if (!enqueued.ok) {
        if (enqueued.reason === 'queue_full' && !isReadOnly) {
          // Queue is full while online: fall back to direct server stop so the user can still stop their timer.
          const direct = await stopProjectTimerOnServer({
            client,
            role,
            entryId: current.serverEntryId,
            projectId: current.projectId,
            billable: current.billable,
            note: current.note,
            crypto: deviceCrypto,
            onKernelError: (err) => void session.reportKernelError(err),
          });
          if (!isScopeStillActive()) return false;
          if (direct.ok || (!direct.ok && direct.alreadyStopped)) {
            const cleared = await teamworkTimeQueue.setActiveTimer(queueScope, null, {
              expectedEpoch: startEpoch,
              isScopeStillActive,
            });
            if (!isScopeStillActive()) return false;
            clearActiveTimerProbeCache();
            setActiveTimer(cleared.state.activeTimer);
            setQueuedTimeOps(cleared.state.items);
            void qc.cancelQueries({ queryKey: weeklyTimesheetQueryKey });
            void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
            void qc.invalidateQueries({ queryKey: projectsListQueryKey });
            if (direct.ok) {
              const finalMinutes = direct.value.entry.durationMinutes ?? elapsed.durationMinutes;
              publishFeedback({
                tone: direct.value.clampedToMax ? 'warn' : 'info',
                text: direct.value.clampedToMax
                  ? t('teamwork.time.feedback.stoppedClamped', {
                      hours: formatHoursLabel(finalMinutes, locale),
                      project: current.projectName,
                    })
                  : t('teamwork.time.feedback.stopped', {
                      hours: formatHoursLabel(finalMinutes, locale),
                      project: current.projectName,
                    }),
              });
            } else {
              publishFeedback({
                tone: 'info',
                text: t('teamwork.time.feedback.stoppedAlready'),
              });
            }
            return true;
          }
        }
        publishFeedback({
          tone: 'danger',
          text:
            enqueued.reason === 'queue_full'
              ? t('teamwork.time.validation.queueFull', { max: String(MAX_OFFLINE_TIME_OPS) })
              : enqueued.reason === 'too_large'
                ? t('teamwork.time.validation.queueTooLarge')
                : t('teamwork.time.feedback.actionFailed'),
        });
        return false;
      }

      setActiveTimer(enqueued.state.activeTimer);
      setQueuedTimeOps(enqueued.state.items);

      if (!isReadOnly && effectiveOrgId && userId) {
        setSyncingTimeQueue(true);
        try {
          const flushed = await flushTeamworkTimeQueue({
            queue: teamworkTimeQueue,
            scope: queueScope,
            client,
            forceRetry: false,
            isScopeStillActive,
            onKernelError: (err) => void session.reportKernelError(err),
          });
          if (!isScopeStillActive() || flushed.stoppedReason === 'stale') return true;
          if (flushed.syncedStopCount > 0 || flushed.resolvedAlreadyStoppedCount > 0) {
            clearActiveTimerProbeCache();
          }
          setActiveTimer(flushed.state.activeTimer);
          setQueuedTimeOps(flushed.state.items);
          if (flushed.syncedCount > 0 || flushed.resolvedAlreadyStoppedCount > 0) {
            void qc.cancelQueries({ queryKey: weeklyTimesheetQueryKey });
            void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
            void qc.invalidateQueries({ queryKey: projectsListQueryKey });
          }
          if (flushed.resolvedAlreadyStoppedCount > 0 && flushed.syncedStopCount === 0) {
            publishFeedback({
              tone: 'info',
              text: t('teamwork.time.feedback.stoppedAlready'),
            });
          } else if (flushed.syncedCount > 0 && flushed.remainingCount === 0) {
            const hoursLabel = formatHoursLabel(elapsed.durationMinutes, locale);
            publishFeedback({
              tone: flushed.clampedCount > 0 ? 'warn' : 'info',
              text:
                flushed.clampedCount > 0
                  ? t('teamwork.time.feedback.stoppedClamped', {
                      hours: hoursLabel,
                      project: current.projectName,
                    })
                  : t('teamwork.time.feedback.stopped', {
                      hours: hoursLabel,
                      project: current.projectName,
                    }),
            });
          } else if (flushed.syncedCount > 0 && flushed.remainingCount > 0) {
            publishFeedback({
              tone: 'warn',
              text: t('teamwork.time.feedback.flushPartial', {
                synced: String(flushed.syncedCount),
                remaining: String(flushed.remainingCount),
              }),
            });
          } else if (flushed.stoppedReason === 'mfa') {
            publishFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (flushed.stoppedReason === 'auth') {
            publishFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          } else if (flushed.stoppedReason === 'module_off') {
            publishFeedback({ tone: 'danger', text: t('teamwork.time.pulse.moduleOff') });
          } else if (
            flushed.state.items.some((op) => op.id === enqueued.item.id && op.status === 'failed')
          ) {
            // Non-retryable stop failure: server timer may still be running, so restore local state and alert user.
            if (current.origin === 'server') {
              const restored = await teamworkTimeQueue.setActiveTimer(queueScope, current, {
                expectedEpoch: startEpoch,
                isScopeStillActive,
              });
              if (isScopeStillActive() && restored.saved) {
                setActiveTimer(restored.state.activeTimer);
              }
            }
            void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
            void qc.invalidateQueries({ queryKey: activeTimerProbeQueryKey });
            publishFeedback({ tone: 'danger', text: t('teamwork.time.feedback.actionFailed') });
          } else {
            publishFeedback({
              tone: 'warn',
              text: t('teamwork.time.feedback.stopQueuedOffline'),
            });
          }
        } catch {
          if (isScopeStillActive()) {
            publishFeedback({
              tone: 'warn',
              text: t('teamwork.time.feedback.stopQueuedOffline'),
            });
          }
        } finally {
          setSyncingTimeQueue(false);
        }
      } else {
        publishFeedback({
          tone: 'warn',
          text: t('teamwork.time.feedback.stopQueuedOffline'),
        });
      }
      return true;
    } finally {
      stoppingTimerRef.current = false;
      if (isScopeStillActive()) {
        setStoppingTimer(false);
      }
    }
  }

  async function handleSubmitQuickLog(draft: QuickTimeLogDraft): Promise<boolean> {
    if (!allowed || !queueScope || hydratingLocal || submittingTimeLogRef.current) return false;
    submittingTimeLogRef.current = true;
    setSubmittingTimeLog(true);
    setTimeFeedback(null);
    const startEpoch = teamworkTimeQueue.epoch();
    const nowMs = Date.now();
    const startedAt = buildLogTimeStartedAtIso(draft.workDate, timeZone, nowMs);

    try {
      const enqueued = await teamworkTimeQueue.enqueueLogTime(
        queueScope,
        {
          projectId: draft.projectId,
          projectName: draft.projectName,
          taskId: draft.taskId,
          taskTitle: draft.taskTitle,
          startedAt,
          durationMinutes: draft.durationMinutes,
          billable: draft.billable,
          note: draft.note,
        },
        { crypto: deviceCrypto, now: () => nowMs },
        { expectedEpoch: startEpoch, isScopeStillActive },
      );
      if (!isScopeStillActive()) return false;
      if (!enqueued.ok) {
        setTimeFeedback({
          tone: 'danger',
          text:
            enqueued.reason === 'queue_full'
              ? t('teamwork.time.validation.queueFull', { max: String(MAX_OFFLINE_TIME_OPS) })
              : enqueued.reason === 'too_large'
                ? t('teamwork.time.validation.queueTooLarge')
                : t('teamwork.time.feedback.actionFailed'),
        });
        return false;
      }
      setActiveTimer(enqueued.state.activeTimer);
      setQueuedTimeOps(enqueued.state.items);

      if (!isReadOnly && effectiveOrgId && userId) {
        setSyncingTimeQueue(true);
        try {
          const flushed = await flushTeamworkTimeQueue({
            queue: teamworkTimeQueue,
            scope: queueScope,
            client,
            forceRetry: false,
            isScopeStillActive,
            onKernelError: (err) => void session.reportKernelError(err),
          });
          if (!isScopeStillActive() || flushed.stoppedReason === 'stale') return true;
          if (flushed.syncedStopCount > 0 || flushed.resolvedAlreadyStoppedCount > 0) {
            clearActiveTimerProbeCache();
          }
          setActiveTimer(flushed.state.activeTimer);
          setQueuedTimeOps(flushed.state.items);
          if (flushed.syncedCount > 0 || flushed.resolvedAlreadyStoppedCount > 0) {
            void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
            void qc.invalidateQueries({ queryKey: projectsListQueryKey });
          }
          if (flushed.syncedCount > 0 && flushed.remainingCount === 0) {
            setTimeFeedback({
              tone: 'info',
              text: t('teamwork.time.feedback.logged', {
                hours: formatHoursLabel(draft.durationMinutes, locale),
                project: draft.projectName,
              }),
            });
          } else if (flushed.syncedCount > 0 && flushed.remainingCount > 0) {
            setTimeFeedback({
              tone: 'warn',
              text: t('teamwork.time.feedback.flushPartial', {
                synced: String(flushed.syncedCount),
                remaining: String(flushed.remainingCount),
              }),
            });
          } else if (flushed.stoppedReason === 'mfa') {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (flushed.stoppedReason === 'auth') {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          } else if (flushed.stoppedReason === 'module_off') {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.time.pulse.moduleOff') });
          } else if (flushed.stoppedReason === 'offline' || flushed.stoppedReason === 'busy') {
            setTimeFeedback({ tone: 'warn', text: t('teamwork.time.feedback.queuedOffline') });
          } else {
            setTimeFeedback({ tone: 'danger', text: t('teamwork.time.feedback.actionFailed') });
          }
        } catch {
          if (isScopeStillActive()) {
            setTimeFeedback({ tone: 'warn', text: t('teamwork.time.feedback.queuedOffline') });
          }
        } finally {
          setSyncingTimeQueue(false);
        }
      } else {
        setTimeFeedback({ tone: 'warn', text: t('teamwork.time.feedback.queuedOffline') });
      }
      return true;
    } finally {
      submittingTimeLogRef.current = false;
      if (isScopeStillActive()) {
        setSubmittingTimeLog(false);
      }
    }
  }

  async function handleDiscardQueuedTimeOp(opId: string) {
    if (!queueScope || syncingTimeQueue) return;
    const discardedOp = queuedTimeOpsRef.current.find((op) => op.id === opId);
    if (!discardedOp || discardedOp.status === 'syncing') return;
    const startEpoch = teamworkTimeQueue.epoch();
    const nextState = await teamworkTimeQueue.removeOp(queueScope, opId, {
      expectedEpoch: startEpoch,
      isScopeStillActive,
    });
    if (!isScopeStillActive()) return;
    setActiveTimer(nextState.activeTimer);
    setQueuedTimeOps(nextState.items);
    const wasRemoved = !nextState.items.some((op) => op.id === opId);
    if (wasRemoved && discardedOp.kind === 'stop-timer' && !isReadOnly) {
      void weeklyTimesheetQuery.refetch();
      void activeTimerProbeQuery.refetch();
    }
  }

  async function handleRetryQueuedTimeOp(opId: string) {
    if (!queueScope) return;
    const startEpoch = teamworkTimeQueue.epoch();
    const updated = await teamworkTimeQueue.updateItems(
      queueScope,
      (current) => ({
        write: true,
        items: current.map((op) =>
          op.id === opId
            ? {
                ...op,
                status: 'pending' as const,
                attempts: 0,
                nextRetryAt: null,
                retryable: true,
                lastErrorCode: null,
                lastErrorMessage: null,
                updatedAt: Date.now(),
              }
            : op,
        ),
      }),
      { expectedEpoch: startEpoch, isScopeStillActive },
    );
    if (!isScopeStillActive()) return;
    setActiveTimer(updated.state.activeTimer);
    setQueuedTimeOps(updated.state.items);
    if (!isReadOnly) {
      await runTimeQueueFlush({ forceRetry: true, showFeedback: true });
    }
  }

  const queryOutcome = myWorkQuery.data;
  const serverOffline = Boolean(queryOutcome && !queryOutcome.ok && queryOutcome.kind === 'offline');
  const isOfflineOrReadOnly = isReadOnly || serverOffline;

  const alertsOutcome = alertsQuery.data;
  const alertsServerOffline = Boolean(
    alertsOutcome && !alertsOutcome.ok && alertsOutcome.kind === 'offline',
  );
  const alertsOfflineOrReadOnly = isReadOnly || alertsServerOffline;

  const projectsOutcome = projectsListQuery.data;
  const projectBoardOutcome = projectBoardQuery.data;
  const sopListOutcome = sopListQuery.data;
  const sopDocOutcome = sopDocQuery.data;
  const sopServerOffline = Boolean(
    (sopListOutcome && !sopListOutcome.ok && sopListOutcome.kind === 'offline') ||
      (selectedSopNoteId && sopDocOutcome && !sopDocOutcome.ok && sopDocOutcome.kind === 'offline'),
  );
  const sopOfflineOrReadOnly = isReadOnly || sopServerOffline;
  const unackedSopCount = useMemo(
    () => countSopItemsByFilter(sopSnapshot?.items ?? []).unacked,
    [sopSnapshot],
  );
  const selectedSopDoc = useMemo(() => {
    if (!selectedSopNoteId) return null;
    const cached = sopSnapshot?.docs.find((d) => d.id === selectedSopNoteId);
    if (cached) return cached;
    if (sopDocOutcome && sopDocOutcome.ok && sopDocOutcome.value.note.id === selectedSopNoteId) {
      const existingItem =
        sopSnapshot?.items.find((item) => item.id === selectedSopNoteId) ?? null;
      return toCachedSopDocument({
        note: sopDocOutcome.value.note,
        governance: sopDocOutcome.value.governance,
        existingItem,
        lastReadAt: sopDocQuery.dataUpdatedAt || Date.now(),
      });
    }
    return null;
  }, [selectedSopNoteId, sopSnapshot, sopDocOutcome, sopDocQuery.dataUpdatedAt]);

  const handleSaveProjectCatchup = useCallback(
    (item: CachedProjectCatchupItem) => {
      if (!effectiveOrgId || !userId || !isScopeStillActive()) return;
      const startEpoch = teamworkSopCache.epoch();
      const scope = { serverUrl, orgId: effectiveOrgId, orgSlug, userId };
      setSopSnapshot((prev) => mergeProjectCatchupIntoSopSnapshot(prev, scope, item));
      void teamworkSopCache
        .saveProjectCatchup(scope, item, { expectedEpoch: startEpoch })
        .catch(() => undefined);
    },
    [effectiveOrgId, userId, isScopeStillActive, serverUrl, orgSlug],
  );

  const handleAcknowledgeSop = useCallback(
    async (doc: CachedSopDocument) => {
      if (acknowledgingSopRef.current) return;
      if (sopOfflineOrReadOnly || !orgId || !userId) {
        setSopFeedback({ tone: 'warn', text: t('teamwork.sop.ack.offlineBlocked') });
        return;
      }
      const ackSeq = acknowledgingSopSeqRef.current + 1;
      acknowledgingSopSeqRef.current = ackSeq;
      acknowledgingSopRef.current = true;
      setAcknowledgingSop(true);
      setSopFeedback(null);
      const startEpoch = teamworkSopCache.epoch();
      try {
        const outcome = await acknowledgeSopOnServer({
          client,
          role,
          noteId: doc.id,
          revision: doc.revision,
          isOfflineOrReadOnly: sopOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        const stillSameDoc = selectedSopNoteIdRef.current === doc.id;
        if (!outcome.ok) {
          if (stillSameDoc) {
            if (outcome.kind === 'conflict') {
              setSopAckConflict(true);
              setSopFeedback(null);
            } else if (outcome.kind === 'offline') {
              setSopFeedback({ tone: 'warn', text: t('teamwork.sop.ack.offlineBlocked') });
            } else if (outcome.kind === 'mfa') {
              setSopFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
            } else {
              setSopFeedback({ tone: 'danger', text: t('teamwork.sop.ack.failed') });
            }
          }
          return;
        }
        const ackRevision = outcome.value.acknowledgedRevision;
        setSopSnapshot((prev) =>
          applySopAcknowledgedToSnapshot(prev, {
            noteId: doc.id,
            acknowledgedRevision: ackRevision,
          }) ?? prev,
        );
        const patchedSingle = applySopAcknowledgedToSnapshot(
          {
            v: 1,
            serverUrl,
            orgId,
            orgSlug,
            userId,
            savedAt: Date.now(),
            items: [],
            docs: [doc],
            projectCatchups: [],
          },
          { noteId: doc.id, acknowledgedRevision: ackRevision },
        );
        const updatedDoc = patchedSingle?.docs[0];
        if (updatedDoc) {
          void teamworkSopCache
            .saveDoc({ serverUrl, orgId, orgSlug, userId }, updatedDoc, {
              expectedEpoch: startEpoch,
            })
            .catch(() => undefined);
        }
        if (stillSameDoc) {
          setSopAckConflict(false);
          setSopFeedback({
            tone: 'info',
            text: t('teamwork.sop.ack.success', { revision: String(ackRevision) }),
          });
        }
        void qc.invalidateQueries({ queryKey: sopListQueryKey });
        void qc.invalidateQueries({ queryKey: sopDocQueryKey });
      } finally {
        if (acknowledgingSopSeqRef.current === ackSeq) {
          acknowledgingSopRef.current = false;
          setAcknowledgingSop(false);
        }
      }
    },
    [
      sopOfflineOrReadOnly,
      orgId,
      userId,
      client,
      role,
      isScopeStillActive,
      serverUrl,
      orgSlug,
      qc,
      sopListQueryKey,
      sopDocQueryKey,
    ],
  );

  const weeklyOutcome = weeklyTimesheetQuery.data;
  const timeProjectsModuleOff = Boolean(
    !isReadOnly &&
      ((projectsOutcome && !projectsOutcome.ok && projectsOutcome.kind === 'module-disabled') ||
        (weeklyOutcome && !weeklyOutcome.ok && weeklyOutcome.kind === 'module-disabled')),
  );
  const weeklyPulse = useMemo(() => {
    if (!weeklyOutcome || !weeklyOutcome.ok) return null;
    return summarizeWeeklyTimesheetPulse(weeklyOutcome.value, todayIso, locale);
  }, [weeklyOutcome, todayIso, locale]);
  const eodTimesheetSummary = useMemo(
    () => extractTimesheetEodSummary(weeklyOutcome?.ok ? weeklyOutcome.value : null, todayIso),
    [weeklyOutcome, todayIso],
  );
  const timeLogProjects = useMemo<TimeLogProjectOption[]>(() => {
    const projectMap = new Map<
      string,
      { id: string; name: string; tasks: Map<string, { id: string; title: string; taskKey?: string | null }> }
    >();
    const ensureProject = (id: string, name: string) => {
      const existing = projectMap.get(id);
      if (existing) {
        if (!existing.name && name) existing.name = name;
        return existing;
      }
      const created = {
        id,
        name: name || id,
        tasks: new Map<string, { id: string; title: string; taskKey?: string | null }>(),
      };
      projectMap.set(id, created);
      return created;
    };

    for (const p of projectsSnapshot?.projects ?? []) {
      ensureProject(p.id, p.name);
    }
    for (const board of projectsSnapshot?.boards ?? []) {
      const entry = ensureProject(board.projectId, board.projectName);
      for (const task of board.tasks) {
        if (task.status === 'cancelled') continue;
        entry.tasks.set(task.id, {
          id: task.id,
          title: task.title,
          taskKey: task.taskKey,
        });
      }
    }
    for (const task of cachedSnapshot?.tasks ?? []) {
      if (!task.projectId) continue;
      const entry = ensureProject(task.projectId, task.projectName ?? task.projectId);
      if (!entry.tasks.has(task.id)) {
        entry.tasks.set(task.id, {
          id: task.id,
          title: task.title,
          taskKey: null,
        });
      }
    }
    if (timeLogTarget) {
      const entry = ensureProject(timeLogTarget.projectId, timeLogTarget.projectName);
      if (timeLogTarget.taskId && timeLogTarget.taskTitle && !entry.tasks.has(timeLogTarget.taskId)) {
        entry.tasks.set(timeLogTarget.taskId, {
          id: timeLogTarget.taskId,
          title: timeLogTarget.taskTitle,
          taskKey: null,
        });
      }
    }
    if (activeTimer) {
      const entry = ensureProject(activeTimer.projectId, activeTimer.projectName);
      if (activeTimer.taskId && activeTimer.taskTitle && !entry.tasks.has(activeTimer.taskId)) {
        entry.tasks.set(activeTimer.taskId, {
          id: activeTimer.taskId,
          title: activeTimer.taskTitle,
          taskKey: null,
        });
      }
    }

    return Array.from(projectMap.values()).map((p) => ({
      id: p.id,
      name: p.name,
      tasks: Array.from(p.tasks.values()),
    }));
  }, [projectsSnapshot, cachedSnapshot, timeLogTarget, activeTimer]);
  const projectsServerOffline = Boolean(
    (projectsOutcome && !projectsOutcome.ok && projectsOutcome.kind === 'offline') ||
      (selectedProjectId &&
        projectBoardOutcome &&
        !projectBoardOutcome.ok &&
        projectBoardOutcome.kind === 'offline'),
  );
  const projectsOfflineOrReadOnly = isReadOnly || projectsServerOffline;
  const prevProjectsOfflineForDrawingsRef = useRef(projectsOfflineOrReadOnly);
  useEffect(() => {
    const transitionedOnline = prevProjectsOfflineForDrawingsRef.current && !projectsOfflineOrReadOnly;
    prevProjectsOfflineForDrawingsRef.current = projectsOfflineOrReadOnly;
    if (
      transitionedOnline &&
      allowed &&
      !hydratingLocal &&
      queueScope &&
      drawingsTarget === null &&
      countDrawingsQueueItems(queuedDrawings) > 0
    ) {
      drawingsAuthPausedRef.current = false;
      drawingsCooldownUntilRef.current = 0;
      void runDrawingsQueueFlush({ forceRetry: true });
    }
  }, [
    allowed,
    drawingsTarget,
    hydratingLocal,
    projectsOfflineOrReadOnly,
    queueScope,
    queuedDrawings,
    runDrawingsQueueFlush,
  ]);
  const isOrgManager = isOrgManagerRole(role);
  const managerApprovalsOutcome = managerApprovalsQuery.data;
  const managerApprovalsOfflineOrReadOnly = isManagerApprovalsReadOnly({
    isReadOnly,
    liveOutcome: managerApprovalsOutcome,
  });
  const managerApprovalCounts = useMemo(
    () => countManagerApprovalItems(managerApprovalsSnapshot),
    [managerApprovalsSnapshot],
  );

  const persistManagerApprovalsSnapshot = useCallback(
    async (next: CachedManagerApprovalsSnapshot | null, expectedEpoch: number) => {
      if (!next) return;
      const { v: _version, ...withoutVersion } = next;
      try {
        await teamworkManagerApprovalsCache.save(withoutVersion, { expectedEpoch });
      } catch {
        // Best-effort encrypted cache sync.
      }
    },
    [],
  );

  const setManagerBusyKey = useCallback((key: string, busy: boolean) => {
    setManagerApprovalsBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }, []);

  const handleApproveTimesheets = useCallback(
    async (entryIds: readonly string[], actionKey: string) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await decideTimesheetsOnServer({
          client,
          crypto: deviceCrypto,
          entryIds,
          decision: 'approve',
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict' && outcome.code === 'TIME_ENTRY_HANDOFF_LOCKED') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.timesheet.handoffLockedFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.timesheet.actionFailed'),
            });
            if (outcome.kind === 'conflict') {
              void managerApprovalsQuery.refetch();
            }
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeTimesheetsFromSnapshot(
          managerApprovalsSnapshotRef.current,
          outcome.value.entryIds,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.timesheet.approvedFeedback', {
            count: String(outcome.value.updatedCount),
          }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleRejectTimesheets = useCallback(
    async (entryIds: readonly string[], note: string, actionKey: string): Promise<boolean> => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return false;
      }
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return false;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await decideTimesheetsOnServer({
          client,
          crypto: deviceCrypto,
          entryIds,
          decision: 'reject_to_draft',
          note,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return false;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict' && outcome.code === 'TIME_ENTRY_HANDOFF_LOCKED') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.timesheet.handoffLockedFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.timesheet.actionFailed'),
            });
            if (outcome.kind === 'conflict') {
              void managerApprovalsQuery.refetch();
            }
          }
          return false;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeTimesheetsFromSnapshot(
          managerApprovalsSnapshotRef.current,
          outcome.value.entryIds,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.timesheet.rejectedFeedback', {
            count: String(outcome.value.updatedCount),
          }),
        });
        void managerApprovalsQuery.refetch();
        return true;
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleProposeExpenseVoucher = useCallback(
    async (expense: CachedManagerApprovalExpense, options?: { exchangeRate?: string }) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `exp:${expense.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await proposeExpenseFinanceVoucherOnServer({
          client,
          crypto: deviceCrypto,
          projectId: expense.projectId,
          expenseId: expense.id,
          ...(options?.exchangeRate ? { exchangeRate: options.exchangeRate } : {}),
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.expense.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = patchExpenseInSnapshot(managerApprovalsSnapshotRef.current, expense.id, {
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: outcome.value.proposalId,
          effectiveVoucherStatus: 'pending',
          proposalStatus: 'pending',
          canResetProposal: false,
        });
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.expense.proposedFeedback', { title: expense.title }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleResetExpenseProposal = useCallback(
    async (expense: CachedManagerApprovalExpense) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `exp:${expense.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await resetExpenseRejectedProposalOnServer({
          client,
          crypto: deviceCrypto,
          projectId: expense.projectId,
          expenseId: expense.id,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.expense.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = patchExpenseInSnapshot(managerApprovalsSnapshotRef.current, expense.id, {
          voucherHandoffStatus: 'none',
          financeVoucherProposalId: null,
          effectiveVoucherStatus: 'none',
          proposalStatus: null,
          proposalDecisionNote: null,
          canResetProposal: false,
          pendingInboxProposal: null,
        });
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.expense.resetFeedback', { title: expense.title }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleApproveExpenseVoucher = useCallback(
    async (expense: CachedManagerApprovalExpense) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const pending = expense.pendingInboxProposal;
      if (!pending) return;
      if (pending.canApprove === false) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text:
            pending.approveReason === 'four_eyes'
              ? t('teamwork.managerApprovals.expense.voucherFourEyesHint')
              : pending.approveReason === 'not_eligible'
                ? t('teamwork.managerApprovals.expense.voucherNotEligibleHint')
                : t('teamwork.managerApprovals.expense.voucherCannotApproveHint'),
        });
        return;
      }
      if (expense.currency !== 'VND' && !pending.total) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.expense.voucherSummaryMissingTotal', {
            revision: String(pending.revision),
          }),
        });
        return;
      }
      const actionKey = `exp:${expense.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const originalAmountFormatted = formatMoney(expense.amount, expense.currency, locale);
        const vndAmountFormatted = pending.total ? formatMoney(pending.total, 'VND', locale) : null;
        const prompt =
          expense.currency !== 'VND' && vndAmountFormatted
            ? t('teamwork.managerApprovals.expense.approveVoucherPromptFx', {
                revision: String(pending.revision),
                title: expense.title,
                vndAmount: vndAmountFormatted,
                originalAmount: originalAmountFormatted,
              })
            : t('teamwork.managerApprovals.expense.approveVoucherPrompt', {
                revision: String(pending.revision),
                title: expense.title,
                amount: vndAmountFormatted ?? originalAmountFormatted,
              });
        const outcome = await approveExpenseFinanceVoucherOnServer({
          client,
          stepUp,
          crypto: deviceCrypto,
          proposalId: pending.id,
          revision: pending.revision,
          prompt,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (
            outcome.reason === 'biometric' ||
            outcome.reason === 'server-mfa-cancelled'
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.stepUpCancelled'),
            });
          } else if (outcome.reason === 'server-mfa-account-mismatch') {
            setManagerApprovalsFeedback({
              tone: 'danger',
              text: t('stepUp.accountMismatch'),
            });
          } else if (outcome.reason === 'server-mfa-failed') {
            setManagerApprovalsFeedback({
              tone: 'danger',
              text: t('stepUp.mfaFailed'),
            });
          } else if (outcome.reason === 'offline') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.offlineWriteHint'),
            });
          } else if (outcome.reason === 'refused' && outcome.code === 'FOUR_EYES_REQUIRED') {
            managerApprovalMutationSeqRef.current += 1;
            const nextSnap = patchExpenseInSnapshot(managerApprovalsSnapshotRef.current, expense.id, {
              pendingInboxProposal: {
                ...pending,
                canApprove: false,
                approveReason: 'four_eyes',
              },
            });
            setManagerApprovalsSnapshot(nextSnap);
            void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherFourEyesHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'NOT_ELIGIBLE' ||
              outcome.code === 'FORBIDDEN' ||
              outcome.code === 'ROLE_FORBIDDEN')
          ) {
            if (outcome.code === 'NOT_ELIGIBLE') {
              managerApprovalMutationSeqRef.current += 1;
              const nextSnap = patchExpenseInSnapshot(managerApprovalsSnapshotRef.current, expense.id, {
                pendingInboxProposal: {
                  ...pending,
                  canApprove: false,
                  approveReason: 'not_eligible',
                },
              });
              setManagerApprovalsSnapshot(nextSnap);
              void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
            }
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherNotEligibleHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'STALE_REVISION' ||
              outcome.code === 'REVISION_MISMATCH' ||
              outcome.code === 'CONFLICT' ||
              outcome.code === 'PROPOSAL_DECIDED' ||
              outcome.code === 'PROPOSAL_ALREADY_DECIDED' ||
              outcome.code === 'PROPOSAL_EXPIRED')
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherConflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: 'danger',
              text: t('teamwork.managerApprovals.expense.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeExpenseFromSnapshot(managerApprovalsSnapshotRef.current, expense.id);
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.expense.voucherApprovedFeedback', {
            title: expense.title,
          }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      locale,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleRejectExpenseVoucher = useCallback(
    async (expense: CachedManagerApprovalExpense, reason?: string): Promise<boolean> => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return false;
      }
      const pending = expense.pendingInboxProposal;
      if (!pending) return false;
      if (pending.canReject === false) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.expense.voucherNotEligibleHint'),
        });
        return false;
      }
      const actionKey = `exp:${expense.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return false;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await rejectExpenseFinanceVoucherOnServer({
          client,
          proposalId: pending.id,
          reason,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return false;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.reason === 'offline') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.offlineWriteHint'),
            });
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'NOT_ELIGIBLE' ||
              outcome.code === 'FORBIDDEN' ||
              outcome.code === 'ROLE_FORBIDDEN')
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherNotEligibleHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'STALE_REVISION' ||
              outcome.code === 'REVISION_MISMATCH' ||
              outcome.code === 'CONFLICT' ||
              outcome.code === 'PROPOSAL_DECIDED' ||
              outcome.code === 'PROPOSAL_ALREADY_DECIDED' ||
              outcome.code === 'PROPOSAL_EXPIRED')
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherConflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: 'danger',
              text: t('teamwork.managerApprovals.expense.actionFailed'),
            });
          }
          return false;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = patchExpenseInSnapshot(managerApprovalsSnapshotRef.current, expense.id, {
          effectiveVoucherStatus: 'rejected',
          proposalStatus: 'rejected',
          proposalDecisionNote: reason ?? null,
          canResetProposal: true,
          pendingInboxProposal: null,
        });
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.expense.voucherRejectedFeedback', {
            title: expense.title,
          }),
        });
        void managerApprovalsQuery.refetch();
        return true;
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleApproveAutomation = useCallback(
    async (proposal: CachedAutomationProposal, decisionNote?: string) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `auto:${proposal.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await approveAutomationProposalOnServer({
          client,
          crypto: deviceCrypto,
          projectId: proposal.projectId,
          proposalId: proposal.id,
          expectedUpdatedAt: proposal.updatedAt ?? proposal.createdAt,
          decisionNote,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text:
                outcome.code === 'PROJECT_AUTOMATION_PROPOSAL_STALE'
                  ? t('teamwork.managerApprovals.automation.staleConflictFeedback')
                  : t('teamwork.managerApprovals.automation.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.automation.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeAutomationFromSnapshot(
          managerApprovalsSnapshotRef.current,
          proposal.id,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.automation.approvedFeedback'),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleRejectAutomation = useCallback(
    async (proposal: CachedAutomationProposal, decisionNote?: string): Promise<boolean> => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return false;
      }
      const actionKey = `auto:${proposal.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return false;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await rejectAutomationProposalOnServer({
          client,
          crypto: deviceCrypto,
          projectId: proposal.projectId,
          proposalId: proposal.id,
          decisionNote,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return false;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.automation.actionFailed'),
            });
          }
          return false;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeAutomationFromSnapshot(
          managerApprovalsSnapshotRef.current,
          proposal.id,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.automation.rejectedFeedback'),
        });
        void managerApprovalsQuery.refetch();
        return true;
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleDecideChangeOrder = useCallback(
    async (
      changeOrder: CachedManagerApprovalChangeOrder,
      decision: 'approved' | 'declined',
      decisionNote?: string,
    ): Promise<boolean> => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return false;
      }
      const actionKey = `co:${changeOrder.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return false;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await recordChangeOrderDecisionOnServer({
          client,
          crypto: deviceCrypto,
          projectId: changeOrder.projectId,
          changeOrderId: changeOrder.id,
          decision,
          decisionNote,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return false;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.changeOrder.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.changeOrder.actionFailed'),
            });
          }
          return false;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap =
          decision === 'approved'
            ? patchChangeOrderInSnapshot(managerApprovalsSnapshotRef.current, changeOrder.id, {
                status: 'approved',
                approvedVia: 'internal',
                decisionNote: outcome.value.changeOrder.decisionNote,
                tainted: outcome.value.changeOrder.tainted,
                updatedAt: outcome.value.changeOrder.updatedAt,
              })
            : removeChangeOrderFromSnapshot(managerApprovalsSnapshotRef.current, changeOrder.id);
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text:
            decision === 'approved'
              ? t('teamwork.managerApprovals.changeOrder.approvedFeedback', {
                  code: changeOrder.code,
                })
              : t('teamwork.managerApprovals.changeOrder.declinedFeedback', {
                  code: changeOrder.code,
                }),
        });
        void managerApprovalsQuery.refetch();
        return true;
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleApplyChangeOrder = useCallback(
    async (changeOrder: CachedManagerApprovalChangeOrder) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `co:${changeOrder.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const impactParts: string[] = [
          changeOrder.amountDelta !== null
            ? formatSignedDecimalMoney(changeOrder.amountDelta, changeOrder.currency, locale)
            : t('teamwork.managerApprovals.changeOrder.amountHidden'),
        ];
        if (changeOrder.hoursDeltaMinutes !== 0) {
          impactParts.push(
            t('teamwork.managerApprovals.changeOrder.hoursDelta', {
              delta: formatSignedHoursDelta(changeOrder.hoursDeltaMinutes),
            }),
          );
        }
        if (changeOrder.scheduleDeltaDays !== 0) {
          impactParts.push(
            t('teamwork.managerApprovals.changeOrder.scheduleDelta', {
              delta: formatSignedDaysDelta(changeOrder.scheduleDeltaDays),
            }),
          );
        }
        const prompt = t('teamwork.managerApprovals.changeOrder.applyPrompt', {
          code: changeOrder.code,
          title: changeOrder.title,
          delta: impactParts.join(', '),
        });
        const outcome = await applyChangeOrderOnServer({
          client,
          stepUp,
          crypto: deviceCrypto,
          projectId: changeOrder.projectId,
          changeOrderId: changeOrder.id,
          prompt,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (
            outcome.reason === 'biometric' ||
            outcome.reason === 'server-mfa-cancelled'
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.stepUpCancelled'),
            });
          } else if (outcome.reason === 'server-mfa-account-mismatch') {
            setManagerApprovalsFeedback({ tone: 'danger', text: t('stepUp.accountMismatch') });
          } else if (outcome.reason === 'server-mfa-failed') {
            setManagerApprovalsFeedback({ tone: 'danger', text: t('stepUp.mfaFailed') });
          } else if (outcome.reason === 'error' && outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.changeOrder.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else if (outcome.reason === 'error') {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.changeOrder.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeChangeOrderFromSnapshot(
          managerApprovalsSnapshotRef.current,
          changeOrder.id,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.changeOrder.appliedFeedback', {
            code: changeOrder.code,
          }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      locale,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleAcceptWorkOrder = useCallback(
    async (
      workOrder: CachedManagerApprovalWorkOrder,
      acceptedAmount: string,
      decisionNote?: string,
    ) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `wo:${workOrder.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await acceptWorkOrderOnServer({
          client,
          crypto: deviceCrypto,
          projectId: workOrder.projectId,
          workOrderId: workOrder.id,
          acceptedAmount,
          decisionNote,
          createFinancePayableProposal: workOrder.financeEnabled,
          createVendorPartyIfMissing:
            workOrder.financeEnabled &&
            workOrder.vendorPartyId === null &&
            workOrder.currency === 'VND',
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.workOrder.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.workOrder.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeWorkOrderFromSnapshot(
          managerApprovalsSnapshotRef.current,
          workOrder.id,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        const unexpectedFinanceFallback =
          outcome.value.financeFallbackReason !== null &&
          outcome.value.financeFallbackReason !== 'opted_out' &&
          outcome.value.financeFallbackReason !== 'finance_inactive';
        if (unexpectedFinanceFallback) {
          setManagerApprovalsFeedback({
            tone: 'warn',
            text: t('teamwork.managerApprovals.workOrder.acceptedWithFallbackFeedback', {
              title: workOrder.title,
            }),
          });
        } else {
          setManagerApprovalsFeedback({
            tone: 'info',
            text: outcome.value.financeProposalId
              ? t('teamwork.managerApprovals.workOrder.acceptedWithPayableFeedback', {
                  title: workOrder.title,
                })
              : t('teamwork.managerApprovals.workOrder.acceptedFeedback', {
                  title: workOrder.title,
                }),
          });
        }
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleRequestWorkOrderRevision = useCallback(
    async (workOrder: CachedManagerApprovalWorkOrder, decisionNote: string): Promise<boolean> => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return false;
      }
      const actionKey = `wo:${workOrder.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return false;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await requestWorkOrderRevisionOnServer({
          client,
          crypto: deviceCrypto,
          projectId: workOrder.projectId,
          workOrderId: workOrder.id,
          decisionNote,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return false;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.workOrder.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.workOrder.actionFailed'),
            });
          }
          return false;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeWorkOrderFromSnapshot(
          managerApprovalsSnapshotRef.current,
          workOrder.id,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.workOrder.revisionRequestedFeedback', {
            title: workOrder.title,
          }),
        });
        void managerApprovalsQuery.refetch();
        return true;
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleProposeCashAdvanceFinance = useCallback(
    async (advance: CachedManagerApprovalCashAdvance, options?: { exchangeRate?: string }) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `ca:${advance.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await proposeCashAdvanceFinanceOnServer({
          client,
          crypto: deviceCrypto,
          projectId: advance.projectId,
          advanceId: advance.id,
          ...(options?.exchangeRate ? { exchangeRate: options.exchangeRate } : {}),
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_PARTY_REQUIRED') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.partyRequiredError'),
            });
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_RATE_REQUIRED') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.fxRateRequiredError'),
            });
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_UNEXPECTED_RATE') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.fxRateUnexpectedError'),
            });
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.cashAdvance.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = patchCashAdvanceInSnapshot(
          managerApprovalsSnapshotRef.current,
          advance.id,
          {
            financeStage: 'advance_pending',
            financeAdvanceId: outcome.value.financeAdvanceId,
            financeAdvanceCurrency: outcome.value.bookCurrency,
            financeAdvanceProposalId: outcome.value.proposalId,
            financeAdvanceProposalStatus: 'pending',
          },
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.cashAdvance.proposedAdvanceFeedback', {
            recipient: advance.recipientName,
          }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleProposeCashAdvanceSettlement = useCallback(
    async (advance: CachedManagerApprovalCashAdvance, options?: { exchangeRate?: string }) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const actionKey = `ca:${advance.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await proposeCashAdvanceSettlementOnServer({
          client,
          crypto: deviceCrypto,
          projectId: advance.projectId,
          advanceId: advance.id,
          ...(options?.exchangeRate ? { exchangeRate: options.exchangeRate } : {}),
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_OVERSPEND_REQUIRES_ALL_RECEIPTS') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.settlementResetWebHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (outcome.kind === 'conflict') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_FX_RATE_MISMATCH') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.fxRateMismatchError'),
            });
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_RATE_REQUIRED') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.fxRateRequiredError'),
            });
          } else if (outcome.code === 'PROJECT_CASH_ADVANCE_UNEXPECTED_RATE') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.fxRateUnexpectedError'),
            });
          } else {
            setManagerApprovalsFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.managerApprovals.offlineWriteHint')
                  : t('teamwork.managerApprovals.cashAdvance.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = patchCashAdvanceInSnapshot(
          managerApprovalsSnapshotRef.current,
          advance.id,
          {
            financeStage: 'settlement_pending',
            financeAdvanceCurrency: outcome.value.bookCurrency,
            pendingSettlementProposalId: outcome.value.proposalId,
          },
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.cashAdvance.proposedSettlementFeedback', {
            recipient: advance.recipientName,
            amount: formatMoney(outcome.value.bookAmount, outcome.value.bookCurrency, locale),
          }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      locale,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleApproveCashAdvanceVoucher = useCallback(
    async (advance: CachedManagerApprovalCashAdvance) => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return;
      }
      const pending = advance.pendingInboxProposal;
      if (!pending) return;
      if (pending.canApprove === false) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text:
            pending.approveReason === 'four_eyes'
              ? t('teamwork.managerApprovals.expense.voucherFourEyesHint')
              : pending.approveReason === 'not_eligible'
                ? t('teamwork.managerApprovals.expense.voucherNotEligibleHint')
                : t('teamwork.managerApprovals.expense.voucherCannotApproveHint'),
        });
        return;
      }
      const bookCurrency = resolveCashAdvanceBookCurrency(
        advance,
        managerApprovalsSnapshotRef.current?.orgBaseCurrency ?? null,
      );
      if (!bookCurrency) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.cashAdvance.bookCurrencyUnknownHint'),
        });
        return;
      }
      if (advance.currency !== bookCurrency && !pending.total) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.cashAdvance.voucherSummaryMissingBookTotal', {
            revision: String(pending.revision),
            bookCurrency,
          }),
        });
        return;
      }
      const actionKey = `ca:${advance.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const originalAmountFormatted = formatMoney(advance.amount, advance.currency, locale);
        const bookAmountFormatted = pending.total
          ? formatMoney(pending.total, bookCurrency, locale)
          : null;
        const prompt =
          advance.financeStage === 'advance_pending' &&
          advance.currency !== bookCurrency &&
          bookAmountFormatted
            ? t('teamwork.managerApprovals.cashAdvance.approveVoucherPromptFx', {
                revision: String(pending.revision),
                recipient: advance.recipientName,
                vndAmount: bookAmountFormatted,
                originalAmount: originalAmountFormatted,
              })
            : t('teamwork.managerApprovals.cashAdvance.approveVoucherPrompt', {
                revision: String(pending.revision),
                recipient: advance.recipientName,
                amount: bookAmountFormatted ?? originalAmountFormatted,
              });
        const outcome = await approveCashAdvanceFinanceVoucherOnServer({
          client,
          stepUp,
          crypto: deviceCrypto,
          proposalId: pending.id,
          revision: pending.revision,
          prompt,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (
            outcome.reason === 'biometric' ||
            outcome.reason === 'server-mfa-cancelled'
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.stepUpCancelled'),
            });
          } else if (outcome.reason === 'server-mfa-account-mismatch') {
            setManagerApprovalsFeedback({ tone: 'danger', text: t('stepUp.accountMismatch') });
          } else if (outcome.reason === 'server-mfa-failed') {
            setManagerApprovalsFeedback({ tone: 'danger', text: t('stepUp.mfaFailed') });
          } else if (outcome.reason === 'offline') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.offlineWriteHint'),
            });
          } else if (outcome.reason === 'refused' && outcome.code === 'FOUR_EYES_REQUIRED') {
            managerApprovalMutationSeqRef.current += 1;
            const nextSnap = patchCashAdvanceInSnapshot(
              managerApprovalsSnapshotRef.current,
              advance.id,
              {
                pendingInboxProposal: {
                  ...pending,
                  canApprove: false,
                  approveReason: 'four_eyes',
                },
              },
            );
            setManagerApprovalsSnapshot(nextSnap);
            void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherFourEyesHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'NOT_ELIGIBLE' ||
              outcome.code === 'FORBIDDEN' ||
              outcome.code === 'ROLE_FORBIDDEN')
          ) {
            if (outcome.code === 'NOT_ELIGIBLE') {
              managerApprovalMutationSeqRef.current += 1;
              const nextSnap = patchCashAdvanceInSnapshot(
                managerApprovalsSnapshotRef.current,
                advance.id,
                {
                  pendingInboxProposal: {
                    ...pending,
                    canApprove: false,
                    approveReason: 'not_eligible',
                  },
                },
              );
              setManagerApprovalsSnapshot(nextSnap);
              void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
            }
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherNotEligibleHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'STALE_REVISION' ||
              outcome.code === 'REVISION_MISMATCH' ||
              outcome.code === 'CONFLICT' ||
              outcome.code === 'PROPOSAL_DECIDED' ||
              outcome.code === 'PROPOSAL_ALREADY_DECIDED' ||
              outcome.code === 'PROPOSAL_EXPIRED')
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: 'danger',
              text: t('teamwork.managerApprovals.cashAdvance.actionFailed'),
            });
          }
          return;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap = removeCashAdvanceFromSnapshot(
          managerApprovalsSnapshotRef.current,
          advance.id,
        );
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.cashAdvance.voucherApprovedFeedback', {
            recipient: advance.recipientName,
          }),
        });
        void managerApprovalsQuery.refetch();
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      locale,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );

  const handleRejectCashAdvanceVoucher = useCallback(
    async (advance: CachedManagerApprovalCashAdvance, reason?: string): Promise<boolean> => {
      if (isReadOnly || managerApprovalsOfflineOrReadOnly || !orgId || !userId) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.offlineWriteHint'),
        });
        return false;
      }
      const pending = advance.pendingInboxProposal;
      if (!pending) return false;
      if (pending.canReject === false) {
        setManagerApprovalsFeedback({
          tone: 'warn',
          text: t('teamwork.managerApprovals.expense.voucherNotEligibleHint'),
        });
        return false;
      }
      const actionKey = `ca:${advance.id}`;
      const lock = managerApprovalLockRef.current;
      if (!lock.tryAcquire(actionKey)) return false;
      setManagerBusyKey(actionKey, true);
      setManagerApprovalsFeedback(null);
      const startEpoch = teamworkManagerApprovalsCache.epoch();
      try {
        const outcome = await rejectCashAdvanceFinanceVoucherOnServer({
          client,
          proposalId: pending.id,
          reason,
          isOffline: managerApprovalsOfflineOrReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return false;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setManagerApprovalsNeedsMfa(true);
            setManagerApprovalsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.reason === 'offline') {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.offlineWriteHint'),
            });
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'NOT_ELIGIBLE' ||
              outcome.code === 'FORBIDDEN' ||
              outcome.code === 'ROLE_FORBIDDEN')
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.expense.voucherNotEligibleHint'),
            });
            void managerApprovalsQuery.refetch();
          } else if (
            outcome.reason === 'refused' &&
            (outcome.code === 'STALE_REVISION' ||
              outcome.code === 'REVISION_MISMATCH' ||
              outcome.code === 'CONFLICT' ||
              outcome.code === 'PROPOSAL_DECIDED' ||
              outcome.code === 'PROPOSAL_ALREADY_DECIDED' ||
              outcome.code === 'PROPOSAL_EXPIRED')
          ) {
            setManagerApprovalsFeedback({
              tone: 'warn',
              text: t('teamwork.managerApprovals.cashAdvance.conflictFeedback'),
            });
            void managerApprovalsQuery.refetch();
          } else {
            setManagerApprovalsFeedback({
              tone: 'danger',
              text: t('teamwork.managerApprovals.cashAdvance.actionFailed'),
            });
          }
          return false;
        }
        managerApprovalMutationSeqRef.current += 1;
        setManagerApprovalsNeedsMfa(false);
        const nextSnap =
          advance.financeStage === 'advance_pending'
            ? patchCashAdvanceInSnapshot(managerApprovalsSnapshotRef.current, advance.id, {
                financeStage: 'advance_rejected',
                financeAdvanceDecisionNote: reason ?? null,
                pendingInboxProposal: null,
              })
            : patchCashAdvanceInSnapshot(managerApprovalsSnapshotRef.current, advance.id, {
                financeStage: 'settlement_rejected',
                financeAdvanceDecisionNote: reason ?? null,
                pendingSettlementProposalId: null,
                pendingInboxProposal: null,
              });
        setManagerApprovalsSnapshot(nextSnap);
        void persistManagerApprovalsSnapshot(nextSnap, startEpoch);
        setManagerApprovalsFeedback({
          tone: 'info',
          text: t('teamwork.managerApprovals.cashAdvance.voucherRejectedFeedback', {
            recipient: advance.recipientName,
          }),
        });
        void managerApprovalsQuery.refetch();
        return true;
      } finally {
        lock.release(actionKey);
        if (isScopeStillActive()) {
          setManagerBusyKey(actionKey, false);
        }
      }
    },
    [
      isReadOnly,
      managerApprovalsOfflineOrReadOnly,
      orgId,
      userId,
      setManagerBusyKey,
      client,
      isScopeStillActive,
      persistManagerApprovalsSnapshot,
      managerApprovalsQuery,
    ],
  );
  const selectedProjectBoard = useMemo(() => {
    if (!selectedProjectId) return null;
    const cached = projectsSnapshot?.boards.find((b) => b.projectId === selectedProjectId);
    if (cached) return cached;
    if (
      projectBoardOutcome &&
      projectBoardOutcome.ok &&
      projectBoardOutcome.value.project.id === selectedProjectId
    ) {
      return toCachedProjectBoardSnapshot(
        projectBoardOutcome.value,
        projectBoardQuery.dataUpdatedAt || Date.now(),
      );
    }
    return null;
  }, [selectedProjectId, projectsSnapshot, projectBoardOutcome, projectBoardQuery.dataUpdatedAt]);
  const cachedManagerStillValid =
    cachedAlerts?.isManagerScoped === true &&
    typeof cachedAlerts.cachedRole === 'string' &&
    cachedAlerts.cachedRole === role;
  const isManagerScoped = isOrgManagerRole(role) || cachedManagerStillValid;

  const alertCount = useMemo(
    () => countProjectAlerts(cachedAlerts, { isManagerScoped }),
    [cachedAlerts, isManagerScoped],
  );

  useEffect(() => {
    onAlertCountChange?.(alertCount);
  }, [alertCount, onAlertCountChange]);

  const pendingPhotoCountByTaskId = useMemo<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const item of queuedTaskPhotos) {
      counts[item.taskId] = (counts[item.taskId] ?? 0) + 1;
    }
    return counts;
  }, [queuedTaskPhotos]);

  const selectedTaskQueuedPhotos = useMemo(() => {
    if (!selectedTaskTarget) return [];
    return queuedTaskPhotos.filter(
      (item) =>
        item.projectId === selectedTaskTarget.projectId &&
        item.taskId === selectedTaskTarget.task.id,
    );
  }, [queuedTaskPhotos, selectedTaskTarget]);

  const patchBoardCacheForTask = useCallback(
    (projectId: string, taskId: string, patch: TaskBoardDetailPatch) => {
      const startEpoch = teamworkProjectsCache.epoch();
      const prevSnap = projectsSnapshotRef.current;
      if (prevSnap) {
        const nextSnap = applyTaskDetailPatchToSnapshot(prevSnap, projectId, taskId, patch);
        projectsSnapshotRef.current = nextSnap;
        setProjectsSnapshot(nextSnap);
        const updatedBoard = nextSnap.boards.find((b) => b.projectId === projectId);
        if (updatedBoard && effectiveOrgId && userId) {
          void teamworkProjectsCache
            .saveBoard(
              { serverUrl, orgId: effectiveOrgId, orgSlug, userId },
              updatedBoard,
              { expectedEpoch: startEpoch },
            )
            .catch(() => undefined);
        }
      }
      if (!isReadOnly) {
        void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
        void qc.invalidateQueries({ queryKey: projectsListQueryKey });
        void qc.invalidateQueries({ queryKey: myWorkQueryKey });
      }
    },
    [
      effectiveOrgId,
      userId,
      serverUrl,
      orgSlug,
      isReadOnly,
      qc,
      projectBoardQueryKey,
      projectsListQueryKey,
      myWorkQueryKey,
    ],
  );

  const isTaskDetailWriteInFlight = useCallback(
    () =>
      savingTaskChecklistRef.current ||
      savingTaskDueRef.current ||
      savingTaskStatusRef.current ||
      deletingAttachmentRef.current,
    [],
  );

  const loadSelectedTaskDetail = useCallback(
    async (
      target: {
        projectId: string;
        projectName: string;
        task: CachedProjectBoardTask;
        canWrite: boolean;
      },
      options?: { isRefresh?: boolean; preserveFeedback?: boolean; bypassWriteLock?: boolean },
    ) => {
      if (!options?.bypassWriteLock && isTaskDetailWriteInFlight()) {
        deferredTaskDetailReloadRef.current = true;
        return;
      }
      deferredTaskDetailReloadRef.current = false;
      const seq = taskDetailLoadSeqRef.current + 1;
      taskDetailLoadSeqRef.current = seq;
      if (!options?.preserveFeedback) {
        setTaskDetailFeedback(null);
      }
      setTaskDetailError(null);
      taskDetailNeedsMfaRef.current = false;
      setTaskDetailNeedsMfa(false);

      if (isReadOnly || !orgId || !userId) {
        taskDetailLoadingRef.current = false;
        taskDetailRefreshingRef.current = false;
        setTaskDetailLoading(false);
        setTaskDetailRefreshing(false);
        setTaskDetailConflict(false);
        setTaskDetailData((prev) =>
          prev && prev.taskId === target.task.id
            ? { ...prev, fromOfflineCache: true }
            : buildOfflineTaskDetail(target.projectId, target.task),
        );
        return;
      }

      if (options?.isRefresh) {
        taskDetailRefreshingRef.current = true;
        setTaskDetailRefreshing(true);
      } else {
        taskDetailLoadingRef.current = true;
        setTaskDetailLoading(true);
      }

      try {
        const outcome = await loadTaskDetailFromServer({
          client,
          role,
          projectId: target.projectId,
          taskId: target.task.id,
          cachedTask: target.task,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || taskDetailLoadSeqRef.current !== seq) return;

        if (!outcome.ok) {
          if (outcome.kind === 'offline') {
            setTaskDetailData((prev) =>
              prev && prev.taskId === target.task.id
                ? { ...prev, fromOfflineCache: true }
                : buildOfflineTaskDetail(target.projectId, target.task),
            );
            setTaskDetailError(null);
            taskDetailNeedsMfaRef.current = false;
            setTaskDetailNeedsMfa(false);
          } else {
            taskDetailNeedsMfaRef.current = outcome.kind === 'mfa';
            setTaskDetailNeedsMfa(outcome.kind === 'mfa');
            setTaskDetailError(
              outcome.kind === 'not-found'
                ? t('teamwork.taskDetail.notFound')
                : outcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : outcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : outcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.taskDetail.loadError'),
            );
          }
          return;
        }

        setTaskDetailConflict(false);
        setTaskDetailError(null);
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        taskDetailDataRef.current = outcome.value;
        setTaskDetailData(outcome.value);

        const progress = countChecklistProgress(outcome.value.checklist);
        if (
          (outcome.value.projectTaskId &&
            outcome.value.projectTaskId !== target.task.projectTaskId) ||
          outcome.value.status !== target.task.status ||
          outcome.value.due !== target.task.due ||
          progress.done !== target.task.stepsDone ||
          progress.total !== target.task.stepsTotal
        ) {
          patchBoardCacheForTask(target.projectId, target.task.id, {
            projectTaskId: outcome.value.projectTaskId,
            status: outcome.value.status,
            due: outcome.value.due,
            stepsDone: progress.done,
            stepsTotal: progress.total,
          });
        }
      } finally {
        if (taskDetailLoadSeqRef.current === seq) {
          taskDetailLoadingRef.current = false;
          taskDetailRefreshingRef.current = false;
          setTaskDetailLoading(false);
          setTaskDetailRefreshing(false);
        }
      }
    },
    [
      isTaskDetailWriteInFlight,
      isReadOnly,
      orgId,
      userId,
      client,
      role,
      isScopeStillActive,
      patchBoardCacheForTask,
    ],
  );

  const scheduleDeferredTaskDetailReload = useCallback(() => {
    if (isTaskDetailWriteInFlight() || !isScopeStillActive()) return;
    const pendingTarget = selectedTaskTargetRef.current;
    const shouldReload = shouldReloadDeferredTaskDetail({
      scopeActive: true,
      isReadOnly: isReadOnlyRef.current,
      writeInFlight: isTaskDetailWriteInFlight(),
      loadInFlight: taskDetailLoadingRef.current || taskDetailRefreshingRef.current,
      deferredReloadRequested: deferredTaskDetailReloadRef.current,
      selectedTaskId: pendingTarget?.task.id ?? null,
      detail: taskDetailDataRef.current,
    });
    deferredTaskDetailReloadRef.current = false;
    if (shouldReload && pendingTarget) {
      void loadSelectedTaskDetail(pendingTarget, { isRefresh: false });
    }
  }, [isScopeStillActive, isTaskDetailWriteInFlight, loadSelectedTaskDetail]);

  const handleOpenTaskDetail = useCallback(
    (
      projectId: string,
      projectName: string,
      task: CachedProjectBoardTask,
      canWrite: boolean,
    ) => {
      const target = { projectId, projectName, task, canWrite };
      const offlineDetail = buildOfflineTaskDetail(projectId, task);
      selectedTaskTargetRef.current = target;
      taskDetailDataRef.current = offlineDetail;
      setSelectedTaskTarget(target);
      setTaskDetailConflict(false);
      setTaskDetailError(null);
      setTaskDetailNeedsMfa(false);
      setTaskDetailFeedback(null);
      setTaskDetailData(offlineDetail);
      void loadSelectedTaskDetail(target, { isRefresh: false });
    },
    [loadSelectedTaskDetail],
  );

  const handleCloseTaskDetail = useCallback(() => {
    taskDetailLoadSeqRef.current += 1;
    deferredTaskDetailReloadRef.current = false;
    selectedTaskTargetRef.current = null;
    taskDetailDataRef.current = null;
    taskDetailLoadingRef.current = false;
    taskDetailRefreshingRef.current = false;
    taskDetailNeedsMfaRef.current = false;
    setSelectedTaskTarget(null);
    setTaskDetailData(null);
    setTaskDetailLoading(false);
    setTaskDetailRefreshing(false);
    setTaskDetailError(null);
    setTaskDetailNeedsMfa(false);
    setTaskDetailConflict(false);
    setTaskDetailFeedback(null);
  }, []);

  const handleReloadTaskDetail = useCallback(() => {
    const target = selectedTaskTargetRef.current;
    if (!target) return;
    void loadSelectedTaskDetail(target, { isRefresh: true });
    if (!isReadOnly && queuedTaskPhotosRef.current.length > 0) {
      void runTaskPhotoDrain({ force: true });
    }
  }, [loadSelectedTaskDetail, isReadOnly, runTaskPhotoDrain]);

  const handleToggleTaskChecklistStep = useCallback(
    async (index: number) => {
      const target = selectedTaskTargetRef.current;
      const cur = taskDetailDataRef.current;
      if (!target || !cur || isTaskDetailWriteInFlight()) return;
      if (isReadOnly || projectsOfflineOrReadOnly || !target.canWrite) {
        setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
        return;
      }
      if (taskDetailLoadingRef.current || taskDetailRefreshingRef.current || cur.fromOfflineCache) {
        return;
      }
      const nextChecklist = toggleChecklistStep(cur.checklist, index);
      if (!nextChecklist) return;
      taskDetailLoadSeqRef.current += 1;
      savingTaskChecklistRef.current = true;
      setSavingTaskChecklist(true);
      setTaskDetailFeedback(null);
      try {
        const outcome = await updateTaskChecklistOnServer({
          client,
          role,
          taskId: cur.taskId,
          checklist: nextChecklist,
          expectedRevision: cur.revision,
          crypto: deviceCrypto,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || selectedTaskTargetRef.current?.task.id !== cur.taskId) return;
        if (!outcome.ok) {
          if (outcome.kind === 'conflict') {
            setTaskDetailConflict(true);
          } else if (outcome.kind === 'offline') {
            setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
          } else if (outcome.kind === 'mfa') {
            taskDetailNeedsMfaRef.current = true;
            setTaskDetailNeedsMfa(true);
            setTaskDetailError(t('teamwork.error.mfa'));
          } else {
            setTaskDetailFeedback({ tone: 'danger', text: t('teamwork.taskDetail.checklistFailed') });
          }
          return;
        }
        const nextRevision =
          typeof outcome.value.revision === 'number'
            ? outcome.value.revision
            : cur.revision;
        setTaskDetailConflict(false);
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        setTaskDetailError(null);
        setTaskDetailData((prev) =>
          prev && prev.taskId === cur.taskId
            ? { ...prev, checklist: nextChecklist, revision: nextRevision }
            : prev,
        );
        const progress = countChecklistProgress(nextChecklist);
        patchBoardCacheForTask(target.projectId, cur.taskId, {
          stepsDone: progress.done,
          stepsTotal: progress.total,
        });
        setTaskDetailFeedback({ tone: 'info', text: t('teamwork.taskDetail.checklistUpdated') });
      } finally {
        savingTaskChecklistRef.current = false;
        if (isScopeStillActive()) setSavingTaskChecklist(false);
        scheduleDeferredTaskDetailReload();
      }
    },
    [
      isTaskDetailWriteInFlight,
      isReadOnly,
      projectsOfflineOrReadOnly,
      client,
      role,
      isScopeStillActive,
      patchBoardCacheForTask,
      scheduleDeferredTaskDetailReload,
    ],
  );

  const handleAddTaskChecklistStep = useCallback(
    async (text: string): Promise<boolean> => {
      const target = selectedTaskTargetRef.current;
      const cur = taskDetailDataRef.current;
      if (!target || !cur || isTaskDetailWriteInFlight()) return false;
      if (isReadOnly || projectsOfflineOrReadOnly || !target.canWrite) {
        setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
        return false;
      }
      if (taskDetailLoadingRef.current || taskDetailRefreshingRef.current || cur.fromOfflineCache) {
        return false;
      }
      const appended = appendChecklistStep(cur.checklist, text);
      if (!appended.ok) return false;
      taskDetailLoadSeqRef.current += 1;
      savingTaskChecklistRef.current = true;
      setSavingTaskChecklist(true);
      setTaskDetailFeedback(null);
      try {
        const outcome = await updateTaskChecklistOnServer({
          client,
          role,
          taskId: cur.taskId,
          checklist: appended.checklist,
          expectedRevision: cur.revision,
          crypto: deviceCrypto,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || selectedTaskTargetRef.current?.task.id !== cur.taskId) {
          return false;
        }
        if (!outcome.ok) {
          if (outcome.kind === 'conflict') {
            setTaskDetailConflict(true);
          } else if (outcome.kind === 'offline') {
            setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
          } else if (outcome.kind === 'mfa') {
            taskDetailNeedsMfaRef.current = true;
            setTaskDetailNeedsMfa(true);
            setTaskDetailError(t('teamwork.error.mfa'));
          } else {
            setTaskDetailFeedback({ tone: 'danger', text: t('teamwork.taskDetail.checklistFailed') });
          }
          return false;
        }
        const nextRevision =
          typeof outcome.value.revision === 'number'
            ? outcome.value.revision
            : cur.revision;
        setTaskDetailConflict(false);
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        setTaskDetailError(null);
        setTaskDetailData((prev) =>
          prev && prev.taskId === cur.taskId
            ? { ...prev, checklist: appended.checklist, revision: nextRevision }
            : prev,
        );
        const progress = countChecklistProgress(appended.checklist);
        patchBoardCacheForTask(target.projectId, cur.taskId, {
          stepsDone: progress.done,
          stepsTotal: progress.total,
        });
        setTaskDetailFeedback({ tone: 'info', text: t('teamwork.taskDetail.checklistUpdated') });
        return true;
      } finally {
        savingTaskChecklistRef.current = false;
        if (isScopeStillActive()) setSavingTaskChecklist(false);
        scheduleDeferredTaskDetailReload();
      }
    },
    [
      isTaskDetailWriteInFlight,
      isReadOnly,
      projectsOfflineOrReadOnly,
      client,
      role,
      isScopeStillActive,
      patchBoardCacheForTask,
      scheduleDeferredTaskDetailReload,
    ],
  );

  const handleChangeTaskDueYmd = useCallback(
    async (ymd: string | null): Promise<boolean> => {
      const target = selectedTaskTargetRef.current;
      const cur = taskDetailDataRef.current;
      if (!target || !cur || isTaskDetailWriteInFlight()) return false;
      if (isReadOnly || projectsOfflineOrReadOnly || !target.canWrite) {
        setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
        return false;
      }
      if (taskDetailLoadingRef.current || taskDetailRefreshingRef.current || cur.fromOfflineCache) {
        return false;
      }
      const dueIso = ymd === null ? null : dueYmdToIsoDatetime(ymd, timeZone);
      if (ymd !== null && !dueIso) {
        setTaskDetailFeedback({ tone: 'danger', text: t('teamwork.taskDetail.dueInvalidDate') });
        return false;
      }
      taskDetailLoadSeqRef.current += 1;
      savingTaskDueRef.current = true;
      setSavingTaskDue(true);
      setTaskDetailFeedback(null);
      try {
        const outcome = await updateTaskDueOnServer({
          client,
          role,
          taskId: cur.taskId,
          dueIso,
          expectedRevision: cur.revision,
          crypto: deviceCrypto,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || selectedTaskTargetRef.current?.task.id !== cur.taskId) {
          return false;
        }
        if (!outcome.ok) {
          if (outcome.kind === 'conflict') {
            setTaskDetailConflict(true);
          } else if (outcome.kind === 'offline') {
            setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
          } else if (outcome.kind === 'mfa') {
            taskDetailNeedsMfaRef.current = true;
            setTaskDetailNeedsMfa(true);
            setTaskDetailError(t('teamwork.error.mfa'));
          } else {
            setTaskDetailFeedback({ tone: 'danger', text: t('teamwork.taskDetail.dueFailed') });
          }
          return false;
        }
        const savedDue = dueIso;
        const nextRevision =
          typeof outcome.value.revision === 'number'
            ? outcome.value.revision
            : cur.revision;
        setTaskDetailConflict(false);
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        setTaskDetailError(null);
        setTaskDetailData((prev) =>
          prev && prev.taskId === cur.taskId
            ? { ...prev, due: savedDue, revision: nextRevision }
            : prev,
        );
        patchBoardCacheForTask(target.projectId, cur.taskId, { due: savedDue });
        setTaskDetailFeedback({
          tone: 'info',
          text:
            savedDue && ymd
              ? t('teamwork.taskDetail.dueUpdated', { date: formatDateShort(ymd, locale) })
              : t('teamwork.taskDetail.dueCleared'),
        });
        return true;
      } finally {
        savingTaskDueRef.current = false;
        if (isScopeStillActive()) setSavingTaskDue(false);
        scheduleDeferredTaskDetailReload();
      }
    },
    [
      isTaskDetailWriteInFlight,
      isReadOnly,
      projectsOfflineOrReadOnly,
      timeZone,
      client,
      role,
      isScopeStillActive,
      patchBoardCacheForTask,
      locale,
      scheduleDeferredTaskDetailReload,
    ],
  );

  const handleChangeTaskStatusFromDetail = useCallback(
    async (status: CachedTaskStatus) => {
      const target = selectedTaskTargetRef.current;
      const cur = taskDetailDataRef.current;
      if (!target || !cur || isTaskDetailWriteInFlight()) return;
      if (isReadOnly || projectsOfflineOrReadOnly || !target.canWrite) {
        setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
        return;
      }
      if (taskDetailLoadingRef.current || taskDetailRefreshingRef.current || cur.fromOfflineCache) {
        return;
      }
      taskDetailLoadSeqRef.current += 1;
      savingTaskStatusRef.current = true;
      setSavingTaskStatus(true);
      setTaskDetailFeedback(null);
      try {
        const outcome = await updateTaskStatusFromDetailOnServer({
          client,
          role,
          taskId: cur.taskId,
          status,
          crypto: deviceCrypto,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || selectedTaskTargetRef.current?.task.id !== cur.taskId) return;
        if (!outcome.ok) {
          if (outcome.kind === 'conflict') {
            setTaskDetailConflict(true);
          } else if (outcome.kind === 'offline') {
            setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
          } else if (outcome.kind === 'mfa') {
            taskDetailNeedsMfaRef.current = true;
            setTaskDetailNeedsMfa(true);
            setTaskDetailError(t('teamwork.error.mfa'));
          } else {
            setTaskDetailFeedback({ tone: 'danger', text: t('teamwork.taskDetail.statusFailed') });
          }
          return;
        }
        setTaskDetailConflict(false);
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        setTaskDetailError(null);
        setTaskDetailData((prev) =>
          prev && prev.taskId === cur.taskId ? { ...prev, status } : prev,
        );
        patchBoardCacheForTask(target.projectId, cur.taskId, { status });
        setTaskDetailFeedback({
          tone: 'info',
          text: t('teamwork.taskDetail.statusUpdated', {
            status: t(taskStatusLabelKey(status)),
          }),
        });
        // Await the detail refresh while holding savingTaskStatusRef so the updated server
        // revision lands before any checklist or due-date edit can fire a stale expectedRevision.
        await loadSelectedTaskDetail(
          { ...target, task: { ...target.task, status } },
          { isRefresh: true, preserveFeedback: true, bypassWriteLock: true },
        );
      } finally {
        savingTaskStatusRef.current = false;
        if (isScopeStillActive()) setSavingTaskStatus(false);
        scheduleDeferredTaskDetailReload();
      }
    },
    [
      isTaskDetailWriteInFlight,
      isReadOnly,
      projectsOfflineOrReadOnly,
      client,
      role,
      isScopeStillActive,
      patchBoardCacheForTask,
      loadSelectedTaskDetail,
      scheduleDeferredTaskDetailReload,
    ],
  );

  const handleCaptureTaskPhoto = useCallback(
    async (asset: CapturedReceiptAsset): Promise<EnqueueTaskPhotoControllerResult> => {
      const target = selectedTaskTargetRef.current;
      const cur = taskDetailDataRef.current;
      if (!target || !target.canWrite || !queueScope) {
        return { ok: false, reason: 'invalid_scope' };
      }
      const res = await teamworkPhotoController.enqueue(
        queueScope,
        {
          projectId: target.projectId,
          taskId: target.task.id,
          projectTaskId: cur?.projectTaskId ?? target.task.projectTaskId ?? null,
          asset,
        },
        {
          isOffline: isOfflineOrReadOnly || projectsOfflineOrReadOnly,
          isReadOnly,
          autoDrain: true,
        },
      );
      if (isScopeStillActive() && res.ok) {
        setQueuedTaskPhotos(res.items);
        setTaskDetailFeedback({
          tone: 'info',
          text: res.deduplicated
            ? t('teamwork.photoQueue.feedbackDeduplicated', { filename: res.item.filename })
            : t('teamwork.photoQueue.feedbackQueued', { filename: res.item.filename }),
        });
      }
      return res;
    },
    [
      queueScope,
      isOfflineOrReadOnly,
      projectsOfflineOrReadOnly,
      isReadOnly,
      isScopeStillActive,
    ],
  );

  const handleRetryQueuedPhoto = useCallback(
    (itemId: string) => {
      if (!queueScope) return;
      void teamworkPhotoController
        .retryItem(queueScope, itemId, {
          isOffline: isOfflineOrReadOnly || projectsOfflineOrReadOnly,
          isReadOnly,
        })
        .then((items) => {
          if (isScopeStillActive()) setQueuedTaskPhotos(items);
        });
    },
    [queueScope, isOfflineOrReadOnly, projectsOfflineOrReadOnly, isReadOnly, isScopeStillActive],
  );

  const handleRemoveQueuedPhoto = useCallback(
    (itemId: string) => {
      if (!queueScope) return;
      void teamworkPhotoController.removeItem(queueScope, itemId).then((items) => {
        if (isScopeStillActive()) {
          setQueuedTaskPhotos(items);
          setTaskDetailFeedback({ tone: 'info', text: t('teamwork.photoQueue.feedbackRemoved') });
        }
      });
    },
    [queueScope, isScopeStillActive],
  );

  const handleDeleteTaskAttachment = useCallback(
    async (attachment: TaskAttachmentItem) => {
      const target = selectedTaskTargetRef.current;
      const cur = taskDetailDataRef.current;
      if (!target || !cur || isTaskDetailWriteInFlight()) return;
      if (isReadOnly || projectsOfflineOrReadOnly || !target.canWrite) {
        setTaskDetailFeedback({ tone: 'warn', text: t('teamwork.taskDetail.offlineWriteHint') });
        return;
      }
      if (taskDetailLoadingRef.current || taskDetailRefreshingRef.current || cur.fromOfflineCache) {
        return;
      }
      taskDetailLoadSeqRef.current += 1;
      deletingAttachmentRef.current = true;
      setDeletingAttachmentId(attachment.id);
      setTaskDetailFeedback(null);
      try {
        const outcome = await deleteTaskAttachmentOnServer({
          client,
          role,
          projectId: target.projectId,
          attachmentId: attachment.id,
          crypto: deviceCrypto,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || selectedTaskTargetRef.current?.task.id !== target.task.id) {
          return;
        }
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            taskDetailNeedsMfaRef.current = true;
            setTaskDetailNeedsMfa(true);
            setTaskDetailError(t('teamwork.error.mfa'));
          } else {
            setTaskDetailFeedback({
              tone: outcome.kind === 'offline' ? 'warn' : 'danger',
              text:
                outcome.kind === 'offline'
                  ? t('teamwork.taskDetail.offlineWriteHint')
                  : t('teamwork.taskDetail.attachmentDeleteFailed'),
            });
          }
          return;
        }
        taskDetailNeedsMfaRef.current = false;
        setTaskDetailNeedsMfa(false);
        setTaskDetailError(null);
        setTaskDetailData((prev) =>
          prev && prev.taskId === target.task.id
            ? {
                ...prev,
                attachments: prev.attachments.filter((att) => att.id !== attachment.id),
              }
            : prev,
        );
        setTaskDetailFeedback({
          tone: 'info',
          text: t('teamwork.taskDetail.attachmentDeleted', { filename: attachment.filename }),
        });
      } finally {
        deletingAttachmentRef.current = false;
        if (isScopeStillActive()) {
          setDeletingAttachmentId((curId) => (curId === attachment.id ? null : curId));
        }
        scheduleDeferredTaskDetailReload();
      }
    },
    [
      isTaskDetailWriteInFlight,
      isReadOnly,
      projectsOfflineOrReadOnly,
      client,
      role,
      isScopeStillActive,
      scheduleDeferredTaskDetailReload,
    ],
  );

  const handleFocusToday = useCallback(() => {
    setSubTab('my-work');
    setActiveProjectFilterId(null);
    setTodayIso(todayIsoInTimeZone(timeZone));
    if (!isReadOnly) {
      void myWorkQuery.refetch();
    }
  }, [timeZone, isReadOnly, myWorkQuery]);

  const handleOpenAlerts = useCallback(() => {
    setSubTab('alerts');
  }, []);

  const resolvedDailyBriefSlot = useMemo(() => {
    if (renderDailyBriefSlot) {
      return renderDailyBriefSlot({ alertCount, pendingSyncCount: totalPendingSyncCount });
    }
    if (dailyBriefSlot !== undefined) {
      return dailyBriefSlot;
    }
    if (!allowed) return null;
    return (
      <VyDailyBriefCard
        serverUrl={serverUrl}
        orgId={effectiveOrgId}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        timeZone={timeZone}
        isActiveTab={
          isActiveTab && (subTab === 'my-work' || subTab === 'projects' || subTab === 'alerts')
        }
        isOfflineOrReadOnly={isOfflineOrReadOnly}
        onFocusToday={handleFocusToday}
        onOpenAlerts={handleOpenAlerts}
        onOpenApprovals={onOpenApprovals}
      />
    );
  }, [
    renderDailyBriefSlot,
    dailyBriefSlot,
    alertCount,
    totalPendingSyncCount,
    allowed,
    serverUrl,
    effectiveOrgId,
    orgSlug,
    userId,
    role,
    locale,
    timeZone,
    isActiveTab,
    subTab,
    isOfflineOrReadOnly,
    handleFocusToday,
    handleOpenAlerts,
    onOpenApprovals,
  ]);

  const resolvedProjectCatchupSlot = useCallback(
    (context: ProjectCatchupSlotContext) => {
      if (renderProjectCatchupSlot) {
        return renderProjectCatchupSlot(context);
      }
      if (!allowed) return null;
      const summaryItem =
        projectsSnapshot?.projects.find((project) => project.id === context.projectId) ?? null;
      const board =
        selectedProjectBoard?.projectId === context.projectId ? selectedProjectBoard : null;
      const cached =
        sopSnapshot?.projectCatchups.find((entry) => entry.projectId === context.projectId) ?? null;
      return (
        <VyCatchupCard
          mode="project"
          serverUrl={serverUrl}
          orgId={effectiveOrgId}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          isOfflineOrReadOnly={context.isOfflineOrReadOnly}
          projectId={context.projectId}
          projectName={context.projectName}
          projectSummary={summaryItem}
          projectBoard={board}
          cachedProjectCatchup={cached}
          onSaveProjectCatchup={handleSaveProjectCatchup}
        />
      );
    },
    [
      renderProjectCatchupSlot,
      allowed,
      projectsSnapshot,
      selectedProjectBoard,
      sopSnapshot,
      serverUrl,
      effectiveOrgId,
      orgSlug,
      userId,
      role,
      locale,
      handleSaveProjectCatchup,
    ],
  );

  const resolvedHeaderActionSlot = useCallback(
    (context: ProjectCatchupSlotContext) => {
      if (renderHeaderActionSlot) {
        return renderHeaderActionSlot(context);
      }
      if (!allowed || !context.projectName) return null;
      if (!canSharePortalLink({ canManage: context.canManage, role })) return null;
      return (
        <SecondaryButton
          label={t('teamwork.share.portalTrigger')}
          accessibilityLabel={t('teamwork.share.portalTriggerA11y', {
            name: context.projectName,
          })}
          onPress={() => {
            setTimeLogOpen(false);
            setShareSheetTarget({
              mode: 'portal',
              projectId: context.projectId,
              projectName: context.projectName,
              canManage: Boolean(context.canManage),
            });
          }}
        />
      );
    },
    [renderHeaderActionSlot, allowed, role],
  );

  const handleEodItemRolledOver = useCallback(
    (event: { kind: 'todo' | 'task'; id: string; dueOn: string; dueIso: string | null }) => {
      const startEpoch = teamworkCache.epoch();
      const prevSnap = cachedSnapshotRef.current;
      if (prevSnap) {
        const nextSnap =
          event.kind === 'todo'
            ? applyTodoRescheduledToSnapshot(prevSnap, event.id, event.dueOn, todayIso)
            : event.dueIso
              ? applyTaskDueUpdatedToMyWorkSnapshot(
                  prevSnap,
                  event.id,
                  event.dueIso,
                  event.dueOn,
                  todayIso,
                )
              : null;
        if (nextSnap) {
          setCachedSnapshot(nextSnap);
          const { v: _version, ...withoutVersion } = nextSnap;
          void teamworkCache
            .save(withoutVersion, { expectedEpoch: startEpoch })
            .catch(() => undefined);
        }
      }
      if (!isReadOnly) {
        void myWorkQuery.refetch();
        if (event.kind === 'task' && selectedProjectId) {
          void projectBoardQuery.refetch();
        }
      }
    },
    [todayIso, isReadOnly, myWorkQuery, selectedProjectId, projectBoardQuery],
  );

  const handleEodTimesheetSubmitted = useCallback(() => {
    void qc.invalidateQueries({ queryKey: weeklyTimesheetQueryKey });
  }, [qc, weeklyTimesheetQueryKey]);

  const resolvedEodWrapupSlot = useMemo(() => {
    if (!allowed) return null;
    return (
      <VyEodWrapupCard
        serverUrl={serverUrl}
        orgId={effectiveOrgId}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        timeZone={timeZone}
        todayIso={todayIso}
        isActiveTab={isActiveTab && subTab === 'my-work'}
        isOfflineOrReadOnly={isOfflineOrReadOnly}
        notesModuleDisabled={myWorkNotesModuleDisabled}
        myWorkSnapshot={cachedSnapshot}
        timesheetSummary={eodTimesheetSummary}
        pendingTimeCount={queuedTimeOps.length}
        isTimerRunning={activeTimer !== null || eodTimesheetSummary.hasRunningTimer}
        onItemRolledOver={handleEodItemRolledOver}
        onTimesheetSubmitted={handleEodTimesheetSubmitted}
      />
    );
  }, [
    allowed,
    serverUrl,
    effectiveOrgId,
    orgSlug,
    userId,
    role,
    locale,
    timeZone,
    todayIso,
    isActiveTab,
    subTab,
    isOfflineOrReadOnly,
    myWorkNotesModuleDisabled,
    cachedSnapshot,
    eodTimesheetSummary,
    queuedTimeOps.length,
    activeTimer,
    handleEodItemRolledOver,
    handleEodTimesheetSubmitted,
  ]);

  const grouped = useMemo(
    () =>
      groupMyWorkItems({
        todos: cachedSnapshot?.todos ?? [],
        tasks: cachedSnapshot?.tasks ?? [],
        pendingCaptures: queuedItems,
        todayIso,
        timeZone,
        projectIdFilter: activeProjectFilterId,
      }),
    [cachedSnapshot, queuedItems, todayIso, timeZone, activeProjectFilterId],
  );

  if (!allowed) {
    return (
      <View style={[styles.scrollContent, { flex: 1 }]}>
        <Title>{t('teamwork.title')}</Title>
        <Banner tone="info">
          <Body>{t('teamwork.viewerBlocked')}</Body>
          {canSwitchOrg ? (
            <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
          ) : null}
        </Banner>
      </View>
    );
  }

  const blockingError =
    !isReadOnly && queryOutcome && !queryOutcome.ok && queryOutcome.kind !== 'offline'
      ? queryOutcome
      : null;
  const orgAccessBlocked =
    blockingError !== null &&
    (blockingError.kind === 'forbidden' || blockingError.kind === 'auth');
  const notesModuleDisabled =
    blockingError !== null && blockingError.kind === 'module-disabled';

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 12, gap: 10 }}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Title>{t('teamwork.title')}</Title>
          </View>
          {!orgAccessBlocked ? (
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={
                  queuedTimeOps.length > 0
                    ? t('teamwork.time.triggerBadge', { count: String(queuedTimeOps.length) })
                    : t('teamwork.time.trigger')
                }
                accessibilityLabel={t('teamwork.time.triggerA11y')}
                onPress={() => handleOpenTimeLog()}
              />
              {!notesModuleDisabled ? (
                <PrimaryButton
                  label={t('teamwork.quickAddTrigger')}
                  accessibilityLabel={t('teamwork.quickAddTriggerA11y')}
                  onPress={() => {
                    setTimeLogOpen(false);
                    setShareSheetTarget(null);
                    setCaptureDefaultKind('todo');
                    setSubTab('quick-capture');
                  }}
                />
              ) : null}
            </View>
          ) : null}
        </View>

        {!orgAccessBlocked ? (
          <View style={styles.actionsRow} accessibilityRole="tablist">
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.tabs.myWork')}
              selected={!timeLogOpen && !shareSheetTarget && subTab === 'my-work'}
              onPress={() => {
                setTimeLogOpen(false);
                setShareSheetTarget(null);
                setSubTab('my-work');
              }}
            />
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.tabs.projects')}
              selected={!timeLogOpen && !shareSheetTarget && subTab === 'projects'}
              onPress={() => {
                setTimeLogOpen(false);
                setShareSheetTarget(null);
                setSubTab('projects');
              }}
            />
            {canSeeManagerApprovals ? (
              <ChoiceChip
                accessibilityRole="tab"
                label={
                  managerApprovalCounts.total > 0
                    ? t('teamwork.tabs.approvalsBadge', {
                        count: String(managerApprovalCounts.total),
                      })
                    : t('teamwork.tabs.approvals')
                }
                selected={!timeLogOpen && !shareSheetTarget && subTab === 'approvals'}
                onPress={() => {
                  setTimeLogOpen(false);
                  setShareSheetTarget(null);
                  setSubTab('approvals');
                }}
              />
            ) : null}
            {!notesModuleDisabled ? (
              <ChoiceChip
                accessibilityRole="tab"
                label={
                  unackedSopCount > 0
                    ? t('teamwork.tabs.sopBadge', { count: String(unackedSopCount) })
                    : t('teamwork.tabs.sop')
                }
                selected={!timeLogOpen && !shareSheetTarget && subTab === 'sop'}
                onPress={() => {
                  setTimeLogOpen(false);
                  setShareSheetTarget(null);
                  setSubTab('sop');
                }}
              />
            ) : null}
            <ChoiceChip
              accessibilityRole="tab"
              label={
                alertCount > 0
                  ? t('teamwork.tabs.alertsBadge', { count: String(alertCount) })
                  : t('teamwork.tabs.alerts')
              }
              selected={!timeLogOpen && !shareSheetTarget && subTab === 'alerts'}
              onPress={() => {
                setTimeLogOpen(false);
                setShareSheetTarget(null);
                setSubTab('alerts');
              }}
            />
            {!notesModuleDisabled ? (
              <ChoiceChip
                accessibilityRole="tab"
                label={
                  queuedItems.length > 0
                    ? t('teamwork.tabs.quickCaptureBadge', { count: String(queuedItems.length) })
                    : t('teamwork.tabs.quickCapture')
                }
                selected={!timeLogOpen && !shareSheetTarget && subTab === 'quick-capture'}
                onPress={() => {
                  setTimeLogOpen(false);
                  setShareSheetTarget(null);
                  setSubTab('quick-capture');
                }}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {!orgAccessBlocked && activeTimer && !timeLogOpen && !shareSheetTarget ? (
        <RunningTimerBanner
          activeTimer={activeTimer}
          stopping={stoppingTimer}
          onOpenSheet={() =>
            handleOpenTimeLog({
              projectId: activeTimer.projectId,
              projectName: activeTimer.projectName,
              taskId: activeTimer.taskId,
              taskTitle: activeTimer.taskTitle,
            })
          }
          onStopTimer={() => void handleStopTimer()}
        />
      ) : null}

      {!orgAccessBlocked && shareSheetTarget ? (
        <ShareLinkSheet
          serverUrl={serverUrl}
          orgId={effectiveOrgId}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          target={shareSheetTarget}
          onClose={() => setShareSheetTarget(null)}
        />
      ) : !orgAccessBlocked && timeLogOpen ? (
        <QuickTimeLogSheet
          locale={locale}
          todayIso={todayIso}
          timeZone={timeZone}
          projects={timeLogProjects}
          initialTarget={timeLogTarget}
          activeTimer={activeTimer}
          weeklyPulse={weeklyPulse}
          weeklyLoading={weeklyTimesheetQuery.isPending}
          projectsModuleOff={timeProjectsModuleOff}
          queuedOps={queuedTimeOps}
          canSaveOffline={Boolean(queueScope)}
          isOfflineOrReadOnly={isOfflineOrReadOnly || projectsOfflineOrReadOnly}
          startingTimer={startingTimer}
          stoppingTimer={stoppingTimer}
          submittingLog={submittingTimeLog}
          syncingQueue={syncingTimeQueue}
          timerConflict={timerConflict}
          feedback={timeFeedback}
          onClose={() => setTimeLogOpen(false)}
          onStartTimer={(draft) => handleStartTimer(draft)}
          onStopTimer={() => handleStopTimer()}
          onSwitchConflictingTimer={(requested) =>
            handleStartTimer(requested, { stopExisting: true })
          }
          onDismissTimerConflict={() => setTimerConflict(null)}
          onSubmitQuickLog={(draft) => handleSubmitQuickLog(draft)}
          onSyncQueueNow={() => void runTimeQueueFlush({ forceRetry: true, showFeedback: true })}
          onRetryQueuedOp={(opId) => void handleRetryQueuedTimeOp(opId)}
          onDiscardQueuedOp={(opId) => void handleDiscardQueuedTimeOp(opId)}
        />
      ) : blockingError &&
      (orgAccessBlocked ||
        subTab === 'my-work' ||
        (subTab === 'quick-capture' && notesModuleDisabled)) ? (
        <ScrollView
          style={styles.scrollContainer}
          contentContainerStyle={styles.scrollContent}
        >
          <Banner tone="danger">
            <Body tone="danger">
              {blockingError.kind === 'mfa'
                ? t('teamwork.error.mfa')
                : blockingError.kind === 'module-disabled'
                  ? t('teamwork.moduleOff')
                  : blockingError.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : blockingError.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.error.generic')}
            </Body>
            {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
            <View style={styles.actionsRow}>
              {blockingError.kind === 'mfa' ? (
                <PrimaryButton
                  label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                  busy={verifyingMfa}
                  onPress={() => void handleVerifyMfa()}
                />
              ) : blockingError.kind !== 'module-disabled' ? (
                <PrimaryButton
                  label={t('teamwork.refresh')}
                  onPress={() => void myWorkQuery.refetch()}
                />
              ) : null}
              {canSwitchOrg ? (
                <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
              ) : null}
            </View>
          </Banner>
          {blockingError.kind === 'module-disabled' && subTab === 'my-work'
            ? resolvedEodWrapupSlot
            : null}
        </ScrollView>
      ) : subTab === 'projects' ? (
        !isReadOnly &&
        ((projectsOutcome && !projectsOutcome.ok && projectsOutcome.kind === 'module-disabled') ||
          (selectedProjectId &&
            projectBoardOutcome &&
            !projectBoardOutcome.ok &&
            projectBoardOutcome.kind === 'module-disabled')) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="info">
              <Body>{t('teamwork.projects.moduleOff')}</Body>
              <View style={styles.actionsRow}>
                {isOrgManager && onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.projects.openApprovals')}
                    accessibilityLabel={t('teamwork.projects.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.alerts.backToMyWork')}
                  onPress={() => setSubTab('my-work')}
                />
              </View>
            </Banner>
          </View>
        ) : !isReadOnly &&
          projectsOutcome &&
          !projectsOutcome.ok &&
          projectsOutcome.kind !== 'offline' &&
          (projectsOutcome.kind === 'mfa' ||
            projectsOutcome.kind === 'auth' ||
            projectsOutcome.kind === 'forbidden' ||
            (!projectsSnapshot && !selectedProjectId)) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="danger">
              <Body tone="danger">
                {projectsOutcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : projectsOutcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : projectsOutcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.projects.errorGeneric')}
              </Body>
              {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              <View style={styles.actionsRow}>
                {projectsOutcome.kind === 'mfa' ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void projectsListQuery.refetch()}
                  />
                )}
                {canSwitchOrg ? (
                  <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (hydratingLocal || projectsListQuery.isLoading) &&
          !projectsSnapshot &&
          !selectedProjectId ? (
          <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
            <ActivityIndicator accessibilityLabel={t('teamwork.projects.loading')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.projects.loading')}
            </Text>
          </View>
        ) : projectsOfflineOrReadOnly && !projectsSnapshot && !selectedProjectId ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.projects.offlineNoCache')}</Body>
              <View style={styles.actionsRow}>
                {isOrgManager && onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.projects.openApprovals')}
                    accessibilityLabel={t('teamwork.projects.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void projectsListQuery.refetch()}
                  />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : boqTarget ? (
          <ProjectBoqSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${boqTarget.projectId}`}
            client={client}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={boqTarget.projectId}
            projectName={boqTarget.projectName}
            locale={locale}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={boqRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setBoqTarget(null)}
          />
        ) : subcontractsTarget && subcontractsTarget.canManage ? (
          <ProjectSubcontractsSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${subcontractsTarget.projectId}`}
            client={client}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={subcontractsTarget.projectId}
            projectName={subcontractsTarget.projectName}
            projectStatus={subcontractsTarget.projectStatus}
            canManage={subcontractsTarget.canManage}
            locale={locale}
            todayIso={todayIso}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={subcontractsRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setSubcontractsTarget(null)}
          />
        ) : materialReceiptsTarget ? (
          <ProjectMaterialReceiptsSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${materialReceiptsTarget.projectId}`}
            client={client}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={materialReceiptsTarget.projectId}
            projectName={materialReceiptsTarget.projectName}
            projectStatus={materialReceiptsTarget.projectStatus}
            canManage={materialReceiptsTarget.canManage}
            locale={locale}
            todayIso={todayIso}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={materialReceiptsRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onRetryConnection={() => {
              if (!isReadOnly) {
                void projectsListQuery.refetch();
                if (selectedProjectId) {
                  void projectBoardQuery.refetch();
                }
              }
            }}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setMaterialReceiptsTarget(null)}
          />
        ) : punchHandoverTarget ? (
          <ProjectPunchHandoverSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${punchHandoverTarget.projectId}`}
            client={client}
            getAccessToken={() => session.accessToken()}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={punchHandoverTarget.projectId}
            projectName={punchHandoverTarget.projectName}
            projectStatus={punchHandoverTarget.projectStatus}
            canManage={punchHandoverTarget.canManage}
            canWrite={punchHandoverTarget.canWrite}
            locale={locale}
            todayIso={todayIso}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={punchHandoverRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onRetryConnection={() => {
              if (!isReadOnly) {
                void projectsListQuery.refetch();
                if (selectedProjectId) {
                  void projectBoardQuery.refetch();
                }
              }
            }}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setPunchHandoverTarget(null)}
          />
        ) : equipmentTarget ? (
          <ProjectEquipmentSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${equipmentTarget.projectId}`}
            client={client}
            getAccessToken={() => session.accessToken()}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={equipmentTarget.projectId}
            projectName={equipmentTarget.projectName}
            projectStatus={equipmentTarget.projectStatus}
            isTemplate={equipmentTarget.isTemplate}
            canManage={equipmentTarget.canManage}
            canWrite={equipmentTarget.canWrite}
            canManageCatalog={equipmentTarget.canManageCatalog}
            locale={locale}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={equipmentRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onRetryConnection={() => {
              if (!isReadOnly) {
                void projectsListQuery.refetch();
                if (selectedProjectId) {
                  void projectBoardQuery.refetch();
                }
              }
            }}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setEquipmentTarget(null)}
          />
        ) : drawingsTarget ? (
          <ProjectDrawingsSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${drawingsTarget.projectId}`}
            client={client}
            getAccessToken={() => session.accessToken()}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={drawingsTarget.projectId}
            projectName={drawingsTarget.projectName}
            projectStatus={drawingsTarget.projectStatus}
            isTemplate={drawingsTarget.isTemplate}
            canManage={drawingsTarget.canManage}
            canWrite={drawingsTarget.canWrite}
            locale={locale}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={drawingsRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onRetryConnection={() => {
              if (!isReadOnly) {
                void projectsListQuery.refetch();
                if (selectedProjectId) {
                  void projectBoardQuery.refetch();
                }
              }
            }}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onOpenSharePortal={() =>
              setShareSheetTarget({
                mode: 'portal',
                projectId: drawingsTarget.projectId,
                projectName: drawingsTarget.projectName,
                canManage: drawingsTarget.canManage,
              })
            }
            onBack={() => setDrawingsTarget(null)}
          />
        ) : proofsTarget ? (
          <ProjectProofsSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${proofsTarget.projectId}`}
            client={client}
            getAccessToken={() => session.accessToken()}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={proofsTarget.projectId}
            projectName={proofsTarget.projectName}
            canManageFallback={proofsTarget.canManage}
            canWriteFallback={proofsTarget.canWrite}
            locale={locale}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={proofsRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setProofsTarget(null)}
          />
        ) : siteLogsTarget ? (
          <ProjectSiteLogsSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${siteLogsTarget.projectId}`}
            client={client}
            getAccessToken={() => session.accessToken()}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={siteLogsTarget.projectId}
            projectName={siteLogsTarget.projectName}
            projectStatus={siteLogsTarget.projectStatus}
            canManageFallback={siteLogsTarget.canManage}
            canWriteFallback={siteLogsTarget.canWrite}
            canAdviseFallback={siteLogsTarget.canAdvise}
            locale={locale}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={siteLogsRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setSiteLogsTarget(null)}
          />
        ) : fieldOpsTarget ? (
          <ProjectFieldOpsSheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${fieldOpsTarget.projectId}`}
            client={client}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={fieldOpsTarget.projectId}
            projectName={fieldOpsTarget.projectName}
            canManageFallback={fieldOpsTarget.canManage}
            canWriteFallback={fieldOpsTarget.canWrite}
            locale={locale}
            todayIso={todayIso}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={fieldOpsRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onBack={() => setFieldOpsTarget(null)}
          />
        ) : snagsWarrantyTarget ? (
          <ProjectSnagsWarrantySheet
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}|${snagsWarrantyTarget.projectId}`}
            client={client}
            serverUrl={serverUrl}
            orgId={effectiveOrgId}
            orgSlug={orgSlug}
            userId={userId}
            projectId={snagsWarrantyTarget.projectId}
            projectName={snagsWarrantyTarget.projectName}
            projectStatus={snagsWarrantyTarget.projectStatus}
            canManageFallback={snagsWarrantyTarget.canManage}
            canWriteFallback={snagsWarrantyTarget.canWrite}
            locale={locale}
            todayIso={todayIso}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            refreshToken={snagsWarrantyRefreshToken}
            isScopeStillActive={isScopeStillActive}
            onVerifyMfa={() => void handleVerifyMfa()}
            onKernelError={(err) => void session.reportKernelError(err)}
            onQueueSnagTaskPhoto={
              queueScope
                ? async ({ projectId: pId, taskId: tId, asset }) => {
                    const res = await teamworkPhotoController.enqueue(
                      queueScope,
                      {
                        projectId: pId,
                        taskId: tId,
                        projectTaskId: null,
                        asset,
                      },
                      {
                        isOffline: isOfflineOrReadOnly || projectsOfflineOrReadOnly,
                        isReadOnly,
                        autoDrain: true,
                      },
                    );
                    if (isScopeStillActive() && res.ok) {
                      setQueuedTaskPhotos(res.items);
                    }
                    return { ok: res.ok };
                  }
                : undefined
            }
            onBack={() => setSnagsWarrantyTarget(null)}
          />
        ) : selectedTaskTarget ? (
          <TaskDetailSheet
            locale={locale}
            todayIso={todayIso}
            timeZone={timeZone}
            projectName={selectedTaskTarget.projectName}
            detail={taskDetailData}
            loading={taskDetailLoading}
            refreshing={taskDetailRefreshing}
            errorText={taskDetailError}
            needsMfa={taskDetailNeedsMfa}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            onVerifyMfa={() => void handleVerifyMfa()}
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            canWrite={selectedTaskTarget.canWrite}
            canQueueOfflinePhotos={Boolean(queueScope)}
            revisionConflict={taskDetailConflict}
            savingChecklist={savingTaskChecklist}
            savingDue={savingTaskDue}
            savingStatus={savingTaskStatus}
            deletingAttachmentId={deletingAttachmentId}
            syncingPhotos={syncingTaskPhotos}
            queuedPhotos={selectedTaskQueuedPhotos}
            feedback={taskDetailFeedback}
            onBack={handleCloseTaskDetail}
            onReload={handleReloadTaskDetail}
            onToggleChecklistStep={(index) => void handleToggleTaskChecklistStep(index)}
            onAddChecklistStep={handleAddTaskChecklistStep}
            onChangeDueYmd={handleChangeTaskDueYmd}
            onChangeStatus={(status) => void handleChangeTaskStatusFromDetail(status)}
            onCapturePhoto={handleCaptureTaskPhoto}
            onRetryQueuedPhoto={handleRetryQueuedPhoto}
            onRemoveQueuedPhoto={handleRemoveQueuedPhoto}
            onSyncPhotosNow={() => void runTaskPhotoDrain({ force: true })}
            onDeleteAttachment={(att) => void handleDeleteTaskAttachment(att)}
          />
        ) : (
          <ProjectsPulseView
            locale={locale}
            snapshot={projectsSnapshot}
            selectedProjectId={selectedProjectId}
            selectedBoard={selectedProjectBoard}
            boardLoading={Boolean(selectedProjectId && projectBoardQuery.isLoading)}
            boardNeedsMfa={Boolean(
              !isReadOnly &&
                selectedProjectId &&
                projectBoardOutcome &&
                !projectBoardOutcome.ok &&
                projectBoardOutcome.kind === 'mfa',
            )}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            onVerifyMfa={() => void handleVerifyMfa()}
            boardErrorText={
              !isReadOnly &&
              selectedProjectId &&
              projectBoardOutcome &&
              !projectBoardOutcome.ok &&
              projectBoardOutcome.kind !== 'offline'
                ? projectBoardOutcome.kind === 'not-found'
                  ? t('teamwork.projects.notFound')
                  : projectBoardOutcome.kind === 'mfa'
                    ? t('teamwork.error.mfa')
                    : projectBoardOutcome.kind === 'forbidden'
                      ? t('teamwork.error.forbidden')
                      : projectBoardOutcome.kind === 'auth'
                        ? t('teamwork.error.auth')
                        : t('teamwork.projects.boardErrorGeneric')
                : null
            }
            refreshing={
              selectedProjectId ? projectBoardQuery.isRefetching : projectsListQuery.isRefetching
            }
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            isManager={isOrgManager}
            busyTaskIds={busyTaskIds}
            commentingTaskIds={commentingTaskIds}
            taskCommentsByTaskId={taskCommentsByTaskId}
            loadingCommentsTaskIds={loadingCommentsTaskIds}
            commentsErrorByTaskId={commentsErrorByTaskId}
            feedback={projectsFeedback}
            dailyBriefSlot={resolvedDailyBriefSlot}
            renderProjectCatchupSlot={resolvedProjectCatchupSlot}
            renderHeaderActionSlot={resolvedHeaderActionSlot}
            pendingPhotoCountByTaskId={pendingPhotoCountByTaskId}
            onRefresh={() => {
              if (!isReadOnly) {
                if (selectedProjectId) {
                  void projectBoardQuery.refetch();
                }
                void projectsListQuery.refetch();
                void weeklyTimesheetQuery.refetch();
                if (queuedTimeOps.length > 0) {
                  void runTimeQueueFlush({ forceRetry: true, showFeedback: false });
                }
                if (queuedTaskPhotos.length > 0) {
                  void runTaskPhotoDrain({ force: true });
                }
              }
            }}
            onSelectProject={(projectId) => {
              setProjectsFeedback(null);
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setSelectedProjectId(projectId);
            }}
            onBackToProjectsList={() => {
              setProjectsFeedback(null);
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setSelectedProjectId(null);
            }}
            onOpenApprovals={onOpenApprovals}
            onOpenTimeLog={handleOpenTimeLog}
            onOpenFieldOps={(target) => {
              setSelectedTaskTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setFieldOpsTarget(target);
            }}
            onOpenSnagsWarranty={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setSnagsWarrantyTarget(target);
            }}
            onOpenBoq={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setBoqTarget(target);
            }}
            onOpenSubcontracts={(target) => {
              if (!target.canManage) return;
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setSubcontractsTarget(target);
            }}
            onOpenMaterialReceipts={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setMaterialReceiptsTarget(target);
            }}
            onOpenPunchHandover={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setPunchHandoverTarget(target);
            }}
            onOpenEquipment={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setEquipmentTarget({
                ...target,
                canManageCatalog: isOrgManagerRole(role),
              });
            }}
            onOpenDrawings={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(null);
              setDrawingsTarget(target);
            }}
            onOpenProofs={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setSiteLogsTarget(null);
              setProofsTarget(target);
            }}
            onOpenSiteLogs={(target) => {
              setSelectedTaskTarget(null);
              setFieldOpsTarget(null);
              setSnagsWarrantyTarget(null);
              setBoqTarget(null);
              setSubcontractsTarget(null);
              setMaterialReceiptsTarget(null);
              setPunchHandoverTarget(null);
              setEquipmentTarget(null);
              setDrawingsTarget(null);
              setProofsTarget(null);
              setSiteLogsTarget(target);
            }}
            onOpenTaskDetail={handleOpenTaskDetail}
            onToggleTaskStatus={(projectId, task) =>
              void handleUpdateProjectTaskStatus(
                projectId,
                task,
                computeToggleTaskStatus(task.status),
              )
            }
            onSelectTaskStatus={(projectId, task, status) =>
              void handleUpdateProjectTaskStatus(projectId, task, status)
            }
            onExpandTaskComments={(taskId) => void handleExpandTaskComments(taskId)}
            onSubmitTaskComment={handleSubmitTaskComment}
          />
        )
      ) : subTab === 'approvals' && canSeeManagerApprovals ? (
        !isReadOnly &&
        managerApprovalsOutcome &&
        !managerApprovalsOutcome.ok &&
        managerApprovalsOutcome.kind === 'module-disabled' ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="info">
              <Body>{t('teamwork.managerApprovals.moduleOff')}</Body>
              <View style={styles.actionsRow}>
                {onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.managerApprovals.openFullApprovals')}
                    accessibilityLabel={t('teamwork.managerApprovals.openFullApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.alerts.backToMyWork')}
                  onPress={() => setSubTab('my-work')}
                />
              </View>
            </Banner>
          </View>
        ) : !isReadOnly &&
          managerApprovalsOutcome &&
          !managerApprovalsOutcome.ok &&
          managerApprovalsOutcome.kind !== 'offline' &&
          (managerApprovalsOutcome.kind === 'mfa' ||
            managerApprovalsOutcome.kind === 'auth' ||
            managerApprovalsOutcome.kind === 'forbidden' ||
            !managerApprovalsSnapshot) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="danger">
              <Body tone="danger">
                {managerApprovalsOutcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : managerApprovalsOutcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : managerApprovalsOutcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.managerApprovals.errorGeneric')}
              </Body>
              {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              <View style={styles.actionsRow}>
                {managerApprovalsOutcome.kind === 'mfa' ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void managerApprovalsQuery.refetch()}
                  />
                )}
                {canSwitchOrg ? (
                  <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (hydratingLocal || (!isReadOnly && managerApprovalsQuery.isPending)) &&
          !managerApprovalsSnapshot ? (
          <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
            <ActivityIndicator accessibilityLabel={t('teamwork.managerApprovals.loading')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.managerApprovals.loading')}
            </Text>
          </View>
        ) : managerApprovalsOfflineOrReadOnly && !managerApprovalsSnapshot ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.managerApprovals.offlineNoCache')}</Body>
              <View style={styles.actionsRow}>
                {onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.managerApprovals.openFullApprovals')}
                    accessibilityLabel={t('teamwork.managerApprovals.openFullApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void managerApprovalsQuery.refetch()}
                  />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (
          <ManagerApprovalsView
            key={`${serverUrl}|${effectiveOrgId ?? orgSlug}|${userId ?? ''}`}
            locale={locale}
            snapshot={managerApprovalsSnapshot}
            refreshing={managerApprovalsQuery.isRefetching}
            isOfflineOrReadOnly={managerApprovalsOfflineOrReadOnly}
            busyKeys={managerApprovalsBusyKeys}
            feedback={managerApprovalsFeedback}
            needsMfa={managerApprovalsNeedsMfa}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            onVerifyMfa={() => void handleVerifyMfa()}
            onRefresh={() => {
              if (!isReadOnly) {
                void managerApprovalsQuery.refetch();
              }
            }}
            onOpenApprovals={onOpenApprovals}
            onApproveTimesheets={(entryIds, actionKey) =>
              void handleApproveTimesheets(entryIds, actionKey)
            }
            onRejectTimesheets={(entryIds, note, actionKey) =>
              handleRejectTimesheets(entryIds, note, actionKey)
            }
            onProposeExpenseVoucher={(expense, options) =>
              void handleProposeExpenseVoucher(expense, options)
            }
            onResetExpenseProposal={(expense) => void handleResetExpenseProposal(expense)}
            onApproveExpenseVoucher={(expense) => void handleApproveExpenseVoucher(expense)}
            onRejectExpenseVoucher={(expense, reason) =>
              handleRejectExpenseVoucher(expense, reason)
            }
            onApproveAutomation={(proposal, note) => void handleApproveAutomation(proposal, note)}
            onRejectAutomation={(proposal, note) => handleRejectAutomation(proposal, note)}
            onDecideChangeOrder={(co, decision, note) =>
              handleDecideChangeOrder(co, decision, note)
            }
            onApplyChangeOrder={(co) => void handleApplyChangeOrder(co)}
            onAcceptWorkOrder={(wo, acceptedAmount, note) =>
              void handleAcceptWorkOrder(wo, acceptedAmount, note)
            }
            onRequestWorkOrderRevision={(wo, note) => handleRequestWorkOrderRevision(wo, note)}
            onProposeCashAdvanceFinance={(adv, options) =>
              void handleProposeCashAdvanceFinance(adv, options)
            }
            onProposeCashAdvanceSettlement={(adv, options) =>
              void handleProposeCashAdvanceSettlement(adv, options)
            }
            onApproveCashAdvanceVoucher={(adv) => void handleApproveCashAdvanceVoucher(adv)}
            onRejectCashAdvanceVoucher={(adv, reason) =>
              handleRejectCashAdvanceVoucher(adv, reason)
            }
          />
        )
      ) : subTab === 'sop' ? (
        !isReadOnly &&
        (notesModuleDisabled ||
          (sopListOutcome && !sopListOutcome.ok && sopListOutcome.kind === 'module-disabled') ||
          (selectedSopNoteId &&
            sopDocOutcome &&
            !sopDocOutcome.ok &&
            sopDocOutcome.kind === 'module-disabled')) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="info">
              <Body>{t('teamwork.sop.moduleOff')}</Body>
              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={t('teamwork.alerts.backToMyWork')}
                  onPress={() => setSubTab('my-work')}
                />
              </View>
            </Banner>
          </View>
        ) : !isReadOnly &&
          sopListOutcome &&
          !sopListOutcome.ok &&
          sopListOutcome.kind !== 'offline' &&
          (sopListOutcome.kind === 'mfa' ||
            sopListOutcome.kind === 'auth' ||
            sopListOutcome.kind === 'forbidden' ||
            (!sopSnapshot && !selectedSopNoteId)) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="danger">
              <Body tone="danger">
                {sopListOutcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : sopListOutcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : sopListOutcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.sop.errorGeneric')}
              </Body>
              {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              <View style={styles.actionsRow}>
                {sopListOutcome.kind === 'mfa' ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void sopListQuery.refetch()}
                  />
                )}
                {canSwitchOrg ? (
                  <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (hydratingLocal || sopListQuery.isLoading) && !sopSnapshot && !selectedSopNoteId ? (
          <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
            <ActivityIndicator accessibilityLabel={t('teamwork.sop.loading')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.sop.loading')}
            </Text>
          </View>
        ) : sopOfflineOrReadOnly && !sopSnapshot && !selectedSopNoteId ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.sop.offlineNoCache')}</Body>
              <View style={styles.actionsRow}>
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void sopListQuery.refetch()}
                  />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (
          <SopReaderView
            locale={locale}
            snapshot={sopSnapshot}
            selectedNoteId={selectedSopNoteId}
            selectedDoc={selectedSopDoc}
            docLoading={Boolean(selectedSopNoteId && sopDocQuery.isLoading)}
            docNeedsMfa={Boolean(
              !isReadOnly &&
                selectedSopNoteId &&
                sopDocOutcome &&
                !sopDocOutcome.ok &&
                sopDocOutcome.kind === 'mfa',
            )}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            onVerifyMfa={() => void handleVerifyMfa()}
            docErrorText={
              !isReadOnly &&
              selectedSopNoteId &&
              sopDocOutcome &&
              !sopDocOutcome.ok &&
              sopDocOutcome.kind !== 'offline'
                ? sopDocOutcome.kind === 'not-found'
                  ? t('teamwork.sop.notFound')
                  : sopDocOutcome.kind === 'mfa'
                    ? t('teamwork.error.mfa')
                    : sopDocOutcome.kind === 'forbidden'
                      ? t('teamwork.error.forbidden')
                      : sopDocOutcome.kind === 'auth'
                        ? t('teamwork.error.auth')
                        : t('teamwork.sop.docErrorGeneric')
                : null
            }
            acknowledging={acknowledgingSop}
            ackConflict={sopAckConflict}
            refreshing={selectedSopNoteId ? sopDocQuery.isRefetching : sopListQuery.isRefetching}
            isOfflineOrReadOnly={sopOfflineOrReadOnly}
            feedback={sopFeedback}
            headerActionSlot={
              selectedSopDoc && canShareOrgDoc({ doc: selectedSopDoc, role }) ? (
                <SecondaryButton
                  label={t('teamwork.share.docTrigger')}
                  accessibilityLabel={t('teamwork.share.docTriggerA11y', {
                    title: selectedSopDoc.title,
                  })}
                  onPress={() => {
                    setTimeLogOpen(false);
                    setShareSheetTarget({
                      mode: 'doc',
                      doc: selectedSopDoc,
                    });
                  }}
                />
              ) : null
            }
            catchupSlot={
              selectedSopDoc ? (
                <VyCatchupCard
                  mode="sop"
                  serverUrl={serverUrl}
                  orgId={effectiveOrgId}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  locale={locale}
                  isOfflineOrReadOnly={sopOfflineOrReadOnly}
                  doc={selectedSopDoc}
                  onOpenCitationNote={(noteId) => {
                    setSopFeedback(null);
                    setSopAckConflict(false);
                    setSelectedSopNoteId(noteId);
                  }}
                />
              ) : null
            }
            onRefresh={() => {
              if (!isReadOnly) {
                void sopListQuery.refetch();
              }
            }}
            onSelectNote={(noteId) => {
              setSopFeedback(null);
              setSopAckConflict(false);
              setSelectedSopNoteId(noteId);
            }}
            onBackToList={() => {
              setSopFeedback(null);
              setSopAckConflict(false);
              setSelectedSopNoteId(null);
            }}
            onReloadDoc={() => {
              if (!isReadOnly && selectedSopNoteId) {
                setSopAckConflict(false);
                void sopDocQuery.refetch();
                void sopListQuery.refetch();
              }
            }}
            onAcknowledgeSop={(doc) => void handleAcknowledgeSop(doc)}
          />
        )
      ) : subTab === 'alerts' ? (
        !isReadOnly && alertsOutcome && !alertsOutcome.ok && alertsOutcome.kind === 'module-disabled' ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="info">
              <Body>{t('teamwork.alerts.moduleOff')}</Body>
              <View style={styles.actionsRow}>
                {onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.alerts.openApprovals')}
                    accessibilityLabel={t('teamwork.alerts.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.alerts.backToMyWork')}
                  onPress={() => setSubTab('my-work')}
                />
              </View>
            </Banner>
          </View>
        ) : !isReadOnly &&
          alertsOutcome &&
          !alertsOutcome.ok &&
          alertsOutcome.kind !== 'offline' &&
          (alertsOutcome.kind === 'mfa' ||
            alertsOutcome.kind === 'auth' ||
            alertsOutcome.kind === 'forbidden' ||
            !cachedAlerts) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="danger">
              <Body tone="danger">
                {alertsOutcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : alertsOutcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : alertsOutcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.alerts.errorGeneric')}
              </Body>
              {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              <View style={styles.actionsRow}>
                {alertsOutcome.kind === 'mfa' ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void alertsQuery.refetch()}
                  />
                )}
                {canSwitchOrg ? (
                  <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (hydratingLocal || (!isReadOnly && alertsQuery.isPending)) && !cachedAlerts ? (
          <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
            <ActivityIndicator accessibilityLabel={t('teamwork.alerts.loading')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.alerts.loading')}
            </Text>
          </View>
        ) : alertsOfflineOrReadOnly && !cachedAlerts ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.alerts.offlineNoCache')}</Body>
              <View style={styles.actionsRow}>
                {onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.alerts.openApprovals')}
                    accessibilityLabel={t('teamwork.alerts.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void alertsQuery.refetch()}
                  />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (
          <ProjectsAlertsView
            locale={locale}
            snapshot={cachedAlerts}
            isManagerScoped={isManagerScoped}
            refreshing={alertsQuery.isRefetching}
            isOfflineOrReadOnly={alertsOfflineOrReadOnly}
            acknowledgingSopKey={acknowledgingSopKey}
            feedback={alertsFeedback}
            errorBannerText={
              !isReadOnly &&
              alertsOutcome &&
              ((!alertsOutcome.ok && alertsOutcome.kind === 'generic') ||
                (alertsOutcome.ok && alertsOutcome.partial))
                ? t('teamwork.alerts.errorGeneric')
                : null
            }
            dailyBriefSlot={resolvedDailyBriefSlot}
            onRefresh={() => {
              if (!isReadOnly) {
                void alertsQuery.refetch();
              }
            }}
            onOpenApprovals={onOpenApprovals}
            onOpenMyWork={() => setSubTab('my-work')}
            onAcknowledgeSop={(item) => void handleAcknowledgeOnboardingSop(item)}
          />
        )
      ) : subTab === 'quick-capture' ? (
        <QuickCaptureSheet
          locale={locale}
          todayIso={todayIso}
          scopeKey={voiceScopeKey}
          defaultKind={captureDefaultKind}
          items={queuedItems}
          canSaveOffline={Boolean(queueScope)}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          submitting={submittingCapture}
          syncingQueue={syncingQueue}
          feedback={captureFeedback}
          showCloseButton
          voiceContext={
            voiceCaptureContextQuery.data && voiceCaptureContextQuery.data.ok
              ? voiceCaptureContextQuery.data.value
              : null
          }
          voiceContextLoading={voiceCaptureContextQuery.isLoading}
          voiceAiStructuring={voiceAiStructuring}
          voiceAiResult={voiceAiResult}
          voiceAiError={voiceAiError}
          voicePendingRetrySignatures={voicePendingRetrySignatures}
          onClose={() => setSubTab('my-work')}
          onSubmit={handleQuickCaptureSubmit}
          onStructureVoice={(input) => void handleStructureVoiceTranscript(input)}
          onSubmitVoiceProjectTask={handleSubmitVoiceProjectTask}
          onSubmitVoiceOnlineTodo={handleSubmitVoiceOnlineTodo}
          onResetVoiceAi={handleResetVoiceAi}
          onClearVoicePendingRetry={handleClearVoicePendingRetry}
          onSyncNow={() => void runQueueFlush({ forceRetry: true, showFeedback: true })}
          onRetryItem={(itemId) => void handleRetryQueuedItem(itemId)}
          onRemoveItem={(itemId) => void handleRemoveQueuedItem(itemId)}
        />
      ) : (hydratingLocal || myWorkQuery.isPending) && !cachedSnapshot && queuedItems.length === 0 ? (
        <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
          <ActivityIndicator accessibilityLabel={t('teamwork.loading')} />
          <Text style={[styles.meta, { color: palette.muted }]}>{t('teamwork.loading')}</Text>
        </View>
      ) : isOfflineOrReadOnly && !cachedSnapshot && queuedItems.length === 0 ? (
        <View style={[styles.scrollContent, { flex: 1 }]}>
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.error.offlineNoCache')}</Body>
            <View style={styles.actionsRow}>
              <PrimaryButton
                label={t('teamwork.empty.cta')}
                onPress={() => setSubTab('quick-capture')}
              />
              {!isReadOnly ? (
                <SecondaryButton
                  label={t('teamwork.refresh')}
                  onPress={() => void myWorkQuery.refetch()}
                />
              ) : null}
            </View>
          </Banner>
        </View>
      ) : (
        <MyWorkMobileView
          locale={locale}
          todayIso={todayIso}
          grouped={grouped}
          snapshot={cachedSnapshot}
          pendingSyncCount={queuedItems.length}
          syncingQueue={syncingQueue}
          refreshing={myWorkQuery.isRefetching}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          activeProjectFilterId={activeProjectFilterId}
          completingTodoId={completingTodoId}
          reschedulingTodoId={reschedulingTodoId}
          acknowledgingSopKey={acknowledgingSopKey}
          feedback={myWorkFeedback}
          dailyBriefSlot={resolvedDailyBriefSlot}
          eodWrapupSlot={resolvedEodWrapupSlot}
          onRefresh={() => {
            setTodayIso(todayIsoInTimeZone(timeZone));
            if (!isReadOnly) {
              void myWorkQuery.refetch();
              void weeklyTimesheetQuery.refetch();
              if (queuedItems.length > 0) {
                void runQueueFlush({ forceRetry: true, showFeedback: false });
              }
              if (queuedTimeOps.length > 0) {
                void runTimeQueueFlush({ forceRetry: true, showFeedback: false });
              }
            }
          }}
          onSyncNow={() => void runQueueFlush({ forceRetry: true, showFeedback: true })}
          onOpenQuickCapture={() => {
            setTimeLogOpen(false);
            setShareSheetTarget(null);
            setCaptureDefaultKind('todo');
            setSubTab('quick-capture');
          }}
          onOpenTimeLog={handleOpenTimeLog}
          onClearProjectFilter={() => setActiveProjectFilterId(null)}
          onCompleteTodo={(todo) => void handleCompleteTodo(todo)}
          onRescheduleTodo={(todo, dueOn) => void handleRescheduleTodo(todo, dueOn)}
          onAcknowledgeSop={(item) => void handleAcknowledgeOnboardingSop(item)}
        />
      )}
    </View>
  );
}
