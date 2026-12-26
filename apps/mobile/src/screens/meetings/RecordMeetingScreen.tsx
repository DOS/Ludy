// SPDX-License-Identifier: AGPL-3.0-only
// Mobile in-person meeting recording screen: pre-audio consent gate, lock-screen background recording HUD, and resilient offline upload queue (issue #4889, Slice 3b).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as RN from 'react-native';
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  deviceAudioRecorder,
  type AudioRecorderPort,
  type AudioRecorderStatus,
  type RecordedMeetingAudio,
} from '../../platform/audio-recorder.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import {
  activeRecordingStore,
  clientFor,
  heldRecordingStore,
  meetingRecordingController,
  meetingRecordingQueueStore,
  session,
  t,
} from '../../runtime.ts';
import {
  recordingBelongsTo,
  routeRefusedRecording,
  type ActiveRecordingSessionMeta,
  type ActiveRecordingStore,
  type HeldRecording,
  type HeldRecordingStore,
} from './active-recording.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  DangerButton,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { formatFileSize } from '../capture/validation.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadMeetingLinkTargets } from './actions.ts';
import { PreRecordBriefCard } from './PreMeetingBriefSheet.tsx';
import { MobileSmeTemplatePickerCard } from './MobileSmeTemplatePickerCard.tsx';
import {
  buildSmeTemplateNoteScaffold,
  countCodePoints,
  getSmeQuickTemplate,
  parseSmeScaffoldSections,
  prefillCueIntoNoteDraft,
  smeQuickTemplateLabel,
  truncateCodePointsSafe,
  type SmeQuickTemplateId,
} from './sme-templates-scorecard-model.ts';
import {
  meetingVisibilityLabelKey,
  type MeetingLinkTargetOption,
  type MeetingLinkTargets,
  type MeetingVisibility,
  type RecordMeetingPrefill,
} from './model.ts';
import {
  renderLiveRecordingNotesPanel,
} from './LiveRecordingNotesPanel.tsx';
import {
  appendLiveMomentNote,
  applyScratchpadHelperWithStatus,
  liveMomentTagLabel,
  liveNotesText,
  removePendingNoteAt,
  restoreRemovedPendingNote,
  stripLeadingLiveMomentTags,
  type ExtraLiveMomentTag,
  type LiveNoteFilterKey,
  type RemovedPendingNoteRecord,
  type ScratchpadHelperKind,
} from './live-notes-model.ts';
import {
  bindLiveNotesSessionWipe,
  ensureDefaultLiveNotesSessionWipeBound,
  getDefaultLiveRecordingNotesOfflineStore,
  type LiveRecordingNotesOfflineStore,
  type LiveRecordingNotesScope,
  type PersistedLiveRecordingNotes,
} from './live-notes-offline-store.ts';
import { PostRecordWrapupSheet } from './PostRecordWrapupSheet.tsx';
import {
  bindPostRecordWrapupSessionWipe,
  ensureDefaultPostRecordWrapupSessionWipeBound,
  getDefaultPostRecordWrapupCache,
  type PostRecordWrapupCache,
} from './post-record-wrapup-cache.ts';
import {
  createInitialWrapupState,
  shouldAutoOpenPostRecordWrapup,
  type PostRecordWrapupState,
} from './post-record-wrapup-model.ts';
import {
  acquireQueueItemLock,
  allowedConsentMethodsForPolicy,
  appendPendingMomentNote,
  appendPendingRecordingNote,
  collectNewConsentRejectionIds,
  consentMethodAllowedForPolicy,
  consentMethodLabelKey,
  MOBILE_MOMENT_TAGS,
  countNotesBodyPoints,
  DEFAULT_STANDARD_CONSENT_METHOD,
  DEFAULT_SUMMARY_TEMPLATE,
  elapsedSecondsFromDurationMs,
  flushDraftIntoPendingNotes,
  formatHeldRecordingMetaLine,
  formatNoteTimestamp,
  formatRecordingClock,
  MEETING_SUMMARY_TEMPLATES,
  MEETING_TITLE_MAX,
  momentTagLabelKey,
  normalizeSummaryTemplate,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  RECORDING_NOTICE_TEXT,
  releaseQueueItemLock,
  requiresPreRecordingConsentBox,
  resolveEffectiveConsentPolicy,
  resolveOpenableUploadedMeetingId,
  resolveRecordPrefillDraft,
  sanitizeQuickNoteText,
  selectRetryableFailedIds,
  shouldClearOrphanedActiveRecording,
  shouldShowRetryAllFailed,
  summaryTemplateLabelKey,
  validatePreRecordingConsent,
  type BuiltInSummaryTemplate,
  type LiveConsentMethod,
  type MeetingConsentPolicy,
  type MeetingLanguage,
  type MobileMomentTag,
  type QueueItemBusyAction,
} from './recording-model.ts';
import {
  failedRecordingDaysLeft,
  MAX_RECORDING_QUEUE_ITEMS,
  queueHasRoomForRecording,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from './recording-queue.ts';
import type { MeetingRecordingController } from './recording-uploader.ts';

// RecordMeetingScreen is statically imported at app startup via App -> ui/screens -> MeetingsListScreen.
// Binding here ensures sign-out (including from cold locked state) or org/user/server switch wipes
// Keychain-persisted live notes immediately even before RecordMeetingScreen ever mounts.
try {
  ensureDefaultLiveNotesSessionWipeBound(session);
} catch {
  // Safe no-op in partial test mocks where session lacks lifecycle methods.
}

try {
  ensureDefaultPostRecordWrapupSessionWipeBound(session);
} catch {
  // Safe no-op in partial test mocks where session lacks lifecycle methods.
}

export interface RecordMeetingScreenProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  isReadOnly?: boolean;
  initialPrefill?: RecordMeetingPrefill | null;
  onInitialPrefillConsumed?: () => void;
  onBack: () => void;
  onRecordingUploaded?: () => void;
  onOpenMeeting?: (meetingId: string) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  recorderPort?: AudioRecorderPort;
  controller?: MeetingRecordingController;
  activeStore?: ActiveRecordingStore;
  heldStore?: HeldRecordingStore;
  liveNotesOfflineStore?: LiveRecordingNotesOfflineStore;
  sharePort?: SharePort;
  wrapupCache?: PostRecordWrapupCache;
}

export function sanitizeNoteDraft(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return sanitizeQuickNoteText(raw);
}

function queueStatusBadge(
  item: QueuedMeetingRecording,
): { label: string; tone: 'info' | 'warn' | 'danger' | 'success' } {
  if (item.status === 'uploading') return { label: t('meetings.record.status.uploading'), tone: 'info' };
  if (item.status === 'queued') return { label: t('meetings.record.status.queued'), tone: 'warn' };
  if (item.status === 'uploaded') return { label: t('meetings.record.status.uploaded'), tone: 'success' };
  return { label: t('meetings.record.status.failed'), tone: 'danger' };
}

function queueErrorText(item: QueuedMeetingRecording): string | null {
  if (item.status === 'uploaded' || !item.lastErrorCode) return null;
  if (item.lastErrorCode === 'NETWORK_ERROR' || item.lastErrorCode === 'STORAGE_NETWORK_ERROR' || item.lastErrorCode === 'NO_TOKEN') {
    return t('meetings.record.error.network');
  }
  if (item.lastErrorCode === 'TOO_LARGE') return t('meetings.record.error.tooLarge');
  if (item.lastErrorCode === 'CONSENT_METHOD_NOT_ALLOWED') return t('meetings.record.error.consentRejected');
  if (item.lastErrorCode === 'MEETINGS_MODULE_OFF') return t('meetings.record.error.moduleOff');
  if (item.lastErrorCode === 'FORBIDDEN') return t('meetings.record.error.forbidden');
  if (item.lastErrorCode === 'LOCAL_FILE_MISSING' || item.lastErrorCode === 'LOCAL_FILE_UNREADABLE') {
    return t('meetings.record.error.localMissing');
  }
  if (item.lastErrorCode === 'EMPTY_FILE') return t('meetings.record.error.emptyAudio');
  // Only an entry the member can retry says so: one that failed this way before the retry existed, or at the create call, falls through to the generic text.
  if (item.lastErrorCode === 'MEETING_NOT_FOUND' && item.retryable) return t('meetings.record.error.meetingGone');
  if (item.lastErrorCode === 'IDEMPOTENCY_MISMATCH' && item.retryable) return t('meetings.record.error.keyMismatch');
  if (item.lastErrorCode === 'MFA_REQUIRED' || item.lastErrorCode === 'STEP_UP_REQUIRED') {
    return t('stepUp.kernel');
  }
  return t('meetings.record.error.generic');
}

// What the member reads for a refusal of the queue: a refusal that may pass says the audio is kept; one that cannot says why.
function refusalText(reason: string): string {
  if (reason === 'queue_full') return t('meetings.record.held.queueFull');
  if (reason === 'too_large') return t('meetings.record.error.tooLarge');
  if (reason === 'empty') return t('meetings.record.error.emptyAudio');
  if (reason === 'viewer_forbidden') return t('meetings.record.error.forbidden');
  return t('meetings.record.held.session');
}

async function abortStartedRecording(recorderPort: AudioRecorderPort): Promise<void> {
  const stopped = await recorderPort.stop().catch(() => null);
  if (stopped && stopped.ok && stopped.asset.uri) {
    await recorderPort.deleteLocalFile(stopped.asset.uri).catch(() => undefined);
  }
}

function LinkTargetPicker(props: {
  label: string;
  options: readonly MeetingLinkTargetOption[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const palette = usePalette();
  if (props.options.length === 0) return null;
  return (
    <View style={{ gap: 6 }}>
      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>{props.label}</Text>
      <View style={styles.actionsRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.label}: ${t('meetings.record.pickerNone')}`}
          accessibilityState={{ selected: props.selectedId === null }}
          onPress={() => props.onSelect(null)}
          style={{
            minHeight: 48,
            minWidth: 48,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: props.selectedId === null ? palette.primary : palette.border,
            backgroundColor: props.selectedId === null ? palette.primary : palette.background,
            paddingHorizontal: 14,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text
            style={{
              fontSize: 14,
              fontWeight: '600',
              color: props.selectedId === null ? palette.primaryText : palette.text,
            }}
          >
            {t('meetings.record.pickerNone')}
          </Text>
        </Pressable>
        {props.options.map((option) => {
          const selected = props.selectedId === option.id;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              accessibilityLabel={option.name}
              accessibilityState={{ selected }}
              onPress={() => props.onSelect(selected ? null : option.id)}
              style={{
                minHeight: 48,
                minWidth: 48,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: selected ? palette.primary : palette.border,
                backgroundColor: selected ? palette.primary : palette.background,
                paddingHorizontal: 14,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: '600',
                  color: selected ? palette.primaryText : palette.text,
                }}
              >
                {option.name}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

interface StoredActiveSmeScaffold {
  readonly scopeKey: string;
  readonly startedAtMs: number;
  readonly draft: string;
}

const activeSmeScaffoldByStore = new WeakMap<ActiveRecordingStore, StoredActiveSmeScaffold>();

function readOptionalRnExport<K extends keyof typeof RN>(key: K): (typeof RN)[K] | undefined {
  try {
    return RN[key];
  } catch {
    return undefined;
  }
}

export function RecordMeetingScreen(props: RecordMeetingScreenProps) {
  const {
    serverUrl,
    orgId: liveOrgId,
    orgSlug,
    orgName,
    role,
    userId,
    locale,
    isReadOnly = false,
    onBack,
    onRecordingUploaded,
    onOpenMeeting,
    onScopeRevoked,
  } = props;
  const recorder = props.recorderPort ?? deviceAudioRecorder;
  const ctrl = props.controller ?? meetingRecordingController;
  const activeStore = props.activeStore ?? activeRecordingStore;
  const heldStore = props.heldStore ?? heldRecordingStore;
  const offlineNotesStore = props.liveNotesOfflineStore ?? getDefaultLiveRecordingNotesOfflineStore();
  const resolvedWrapupCache = props.wrapupCache ?? getDefaultPostRecordWrapupCache();
  const resolvedSharePort = useMemo<SharePort>(() => {
    if (props.sharePort) return props.sharePort;
    const rnClipboard = readOptionalRnExport('Clipboard');
    const rnShare = readOptionalRnExport('Share');
    return createSharePort({
      setClipboardString:
        typeof rnClipboard?.setString === 'function'
          ? (text) => rnClipboard.setString(text)
          : undefined,
      openShareSheet:
        typeof rnShare?.share === 'function' ? (content) => rnShare.share(content) : undefined,
      dismissedAction: rnShare?.dismissedAction,
    });
  }, [props.sharePort]);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [resolvedOrgId, setResolvedOrgId] = useState<string | null>(liveOrgId);
  const [recorderAvailable, setRecorderAvailable] = useState<boolean | null>(null);
  const [recorderStatus, setRecorderStatus] = useState<AudioRecorderStatus>({
    state: 'idle',
    durationMs: 0,
    canPause: false,
    backgroundEnabled: false,
  });

  const initialActive = activeStore.get();
  const initialActiveHere =
    initialActive && recordingBelongsTo(initialActive, { serverUrl, orgSlug, userId })
      ? initialActive
      : null;
  const [title, setTitle] = useState(() =>
    resolveRecordPrefillDraft({
      hasActiveRecording: initialActive !== null,
      isRecorderBusy: false,
      currentTitle: initialActiveHere?.title ?? '',
      currentAgendaId: initialActiveHere?.agendaId ?? null,
      prefill: props.initialPrefill,
    }).title,
  );
  const [pendingAgendaId, setPendingAgendaId] = useState<string | null>(() =>
    resolveRecordPrefillDraft({
      hasActiveRecording: initialActive !== null,
      isRecorderBusy: false,
      currentTitle: initialActiveHere?.title ?? '',
      currentAgendaId: initialActiveHere?.agendaId ?? null,
      prefill: props.initialPrefill,
    }).agendaId,
  );
  const [language, setLanguage] = useState<MeetingLanguage>(locale === 'en' ? 'en' : 'vi');
  const [visibility, setVisibility] = useState<MeetingVisibility>('attendees');
  const [summaryTemplate, setSummaryTemplate] = useState<BuiltInSummaryTemplate>(DEFAULT_SUMMARY_TEMPLATE);
  const [selectedSmeTemplateId, setSelectedSmeTemplateId] = useState<SmeQuickTemplateId | null>(null);
  const [smeScaffoldFeedback, setSmeScaffoldFeedback] = useState<{
    tone: 'info' | 'warn';
    text: string;
  } | null>(null);
  const [preStartScaffoldDraft, setPreStartScaffoldDraft] = useState('');
  const preStartScaffoldDraftRef = useRef(preStartScaffoldDraft);
  preStartScaffoldDraftRef.current = preStartScaffoldDraft;
  const initialScopeKey = `${serverUrl}|${orgSlug}|${userId ?? ''}`;
  const [activeSmeScaffoldDraft, setActiveSmeScaffoldDraft] = useState(() => {
    if (!initialActiveHere) return '';
    const stored = activeSmeScaffoldByStore.get(activeStore);
    if (
      stored &&
      stored.scopeKey === initialScopeKey &&
      stored.startedAtMs === (initialActiveHere.startedAtMs ?? 0)
    ) {
      return stored.draft;
    }
    return '';
  });
  const activeSmeScaffoldSections = useMemo(
    () => parseSmeScaffoldSections(activeSmeScaffoldDraft),
    [activeSmeScaffoldDraft],
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedPartyId, setSelectedPartyId] = useState<string | null>(null);
  const [consentMethod, setConsentMethod] = useState<LiveConsentMethod | null>(null);
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const noteDraftRef = useRef(noteDraft);
  noteDraftRef.current = noteDraft;
  const [noteError, setNoteError] = useState<string | null>(null);
  const [momentFeedback, setMomentFeedback] = useState<string | null>(null);
  const [liveNotesFilter, setLiveNotesFilter] = useState<LiveNoteFilterKey>('all');
  const [lastRemovedNote, setLastRemovedNote] = useState<RemovedPendingNoteRecord | null>(null);
  const [rehydratedFromOffline, setRehydratedFromOffline] = useState(false);
  const [offlineSaveError, setOfflineSaveError] = useState(false);
  const [recoveredOfflineNotes, setRecoveredOfflineNotes] = useState<PersistedLiveRecordingNotes | null>(null);
  const [recoveredCarryoverAccepted, setRecoveredCarryoverAccepted] = useState(false);
  const [recoveryState, setRecoveryState] = useState<{
    scopeKey: string;
    status: 'pending' | 'ready' | 'error';
  }>({ scopeKey: '', status: 'pending' });
  const recoveryStateRef = useRef(recoveryState);
  recoveryStateRef.current = recoveryState;
  const [recoveryRetryNonce, setRecoveryRetryNonce] = useState(0);
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rehydratedKeyRef = useRef<string>('');
  const rehydrateReqSeqRef = useRef(0);
  const localNotesMutationSeqRef = useRef(0);
  const draftHydratedRef = useRef<boolean>(initialActiveHere === null);
  const draftUserEditedRef = useRef<boolean>(false);
  const notesHydratedOrMutatedRef = useRef<boolean>(initialActiveHere === null);
  const saveStatusSeqRef = useRef(0);
  const activeStoreRef = useRef(activeStore);
  activeStoreRef.current = activeStore;
  const persistLiveNotesNowRef = useRef<
    (
      meta: ActiveRecordingSessionMeta | null,
      draftText: string,
      options?: {
        skipActiveCheck?: boolean;
        preserveExistingDraftIfEmpty?: boolean;
        preserveExistingNotesIfEmpty?: boolean;
      },
    ) => Promise<boolean>
  >(() => Promise.resolve(false));

  const [busyAction, setBusyAction] = useState<'starting' | 'pausing' | 'stopping' | 'discarding' | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [items, setItems] = useState<QueuedMeetingRecording[]>([]);
  const [loadingQueue, setLoadingQueue] = useState(true);
  const [isAppActive, setIsAppActive] = useState(() => AppState.currentState === 'active');
  const [wrapupRecording, setWrapupRecording] = useState<QueuedMeetingRecording | null>(null);
  const [wrapupStatesById, setWrapupStatesById] = useState<Record<string, PostRecordWrapupState>>({});
  const wrapupLoadSeqRef = useRef(0);

  const activeRecording = useSyncExternalStore(activeStore.subscribe, activeStore.get);
  const heldRecording = useSyncExternalStore(heldStore.subscribe, heldStore.get);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [confirmingQueueDiscardId, setConfirmingQueueDiscardId] = useState<string | null>(null);
  const [queueLocks, setQueueLocks] = useState<Record<string, QueueItemBusyAction>>({});
  const queueLocksRef = useRef<Record<string, QueueItemBusyAction>>({});
  const [retryingAllFailed, setRetryingAllFailed] = useState(false);
  const retryingAllRef = useRef(false);
  const [clearingCompleted, setClearingCompleted] = useState(false);
  const clearingCompletedRef = useRef(false);
  const [policyRefetchingAfterReject, setPolicyRefetchingAfterReject] = useState(false);
  const [strictFallbackAfterReject, setStrictFallbackAfterReject] = useState(false);
  const policyRefetchSeqRef = useRef(0);
  const rejectPolicyUpdatedAtRef = useRef(0);
  const mountedRef = useRef(true);
  const startLockRef = useRef(false);
  const actionLockRef = useRef(false);
  const backLockRef = useRef(false);
  const openMeetingLockRef = useRef(false);
  const discardConfirmRef = useRef<{
    held: HeldRecording;
    tenant: string;
    key: string;
    epoch: number;
  } | null>(null);
  const uiResetGenRef = useRef(0);
  const queueLoadSeqRef = useRef(0);
  const recorderStatusStateRef = useRef<AudioRecorderStatus['state']>(recorderStatus.state);
  const recorderStatusSeqRef = useRef(0);
  const wasAppActiveRef = useRef(isAppActive);
  const scopeIdentityRef = useRef({ serverUrl, orgSlug, userId });
  scopeIdentityRef.current = { serverUrl, orgSlug, userId };
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;

  useEffect(() => {
    mountedRef.current = true;
    backLockRef.current = false;
    openMeetingLockRef.current = false;
    discardConfirmRef.current = null;
    return () => {
      mountedRef.current = false;
      backLockRef.current = false;
      openMeetingLockRef.current = false;
      discardConfirmRef.current = null;
      if (draftSaveTimerRef.current !== null) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
        persistLiveNotesNowRef.current(activeStoreRef.current.get(), noteDraftRef.current);
      }
    };
  }, []);

  useEffect(() => {
    discardConfirmRef.current = null;
    setConfirmingDiscard(false);
  }, [heldRecording]);

  useEffect(() => {
    if (!confirmingQueueDiscardId) return;
    const target = items.find((i) => i.id === confirmingQueueDiscardId);
    if (!target || target.status === 'uploading' || target.status === 'uploaded') {
      setConfirmingQueueDiscardId(null);
    }
  }, [items, confirmingQueueDiscardId]);
  // The day this version first ran: a failed recording counts its days from it at the earliest. Unknown until read, and then no days are shown.
  const [expiryEpoch, setExpiryEpoch] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    void meetingRecordingQueueStore
      .sweepState(Date.now())
      .then((state) => {
        if (!cancelled) setExpiryEpoch(state.expiryEpoch);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const scope = useMemo<MeetingRecordingScope | null>(
    () => (resolvedOrgId && userId ? { serverUrl, orgId: resolvedOrgId, orgSlug, userId } : null),
    [serverUrl, resolvedOrgId, orgSlug, userId],
  );
  const heldHere =
    heldRecording !== null && recordingBelongsTo(heldRecording.meta, { serverUrl, orgSlug, userId }) ? heldRecording : null;
  // A full queue is known before recording, never after it: Start is off, with the reason shown.
  const queueHasRoom = loadingQueue || queueHasRoomForRecording(items);
  const scopeKey = scope ? `${scope.serverUrl}|${scope.orgId}|${scope.userId}` : '';
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const uploadedIdsRef = useRef<Set<string>>(new Set());
  const consentRejectedIdsRef = useRef<Set<string>>(new Set());
  const loadedItemsScopeKeyRef = useRef<string>('');
  const titleRef = useRef(title);
  titleRef.current = title;
  const titleDirtyRef = useRef(false);
  const pendingAgendaIdRef = useRef(pendingAgendaId);
  pendingAgendaIdRef.current = pendingAgendaId;
  const lastHandledPrefillRef = useRef<RecordMeetingPrefill | null | undefined>(props.initialPrefill);
  const consumedPrefillRef = useRef<RecordMeetingPrefill | null>(null);
  const tenantScopeKey = `${serverUrl}|${orgSlug}|${userId ?? ''}`;
  const tenantScopeRef = useRef(tenantScopeKey);
  tenantScopeRef.current = tenantScopeKey;
  const prevTenantScopeRef = useRef(tenantScopeKey);
  const prevScopeKeyRef = useRef(scopeKey);

  const clearDraftSaveTimer = useCallback(() => {
    if (draftSaveTimerRef.current !== null) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
  }, []);

  const wipeOfflineLiveNotes = useCallback(() => {
    localNotesMutationSeqRef.current += 1;
    rehydrateReqSeqRef.current += 1;
    saveStatusSeqRef.current += 1;
    draftHydratedRef.current = true;
    draftUserEditedRef.current = false;
    notesHydratedOrMutatedRef.current = true;
    clearDraftSaveTimer();
    rehydratedKeyRef.current = '';
    if (mountedRef.current) {
      setOfflineSaveError(false);
      setRecoveredOfflineNotes(null);
      setRecoveredCarryoverAccepted(false);
      if (scopeKeyRef.current !== '') {
        setRecoveryState({ scopeKey: scopeKeyRef.current, status: 'ready' });
      }
    }
    void offlineNotesStore.clear().catch(() => undefined);
  }, [clearDraftSaveTimer, offlineNotesStore]);

  const persistLiveNotesNow = useCallback(
    (
      meta: ActiveRecordingSessionMeta | null,
      draftText: string,
      options?: {
        skipActiveCheck?: boolean;
        preserveExistingDraftIfEmpty?: boolean;
        preserveExistingNotesIfEmpty?: boolean;
      },
    ): Promise<boolean> => {
      clearDraftSaveTimer();
      if (!meta || !recordingBelongsTo(meta, scopeIdentityRef.current)) {
        return Promise.resolve(false);
      }
      const expectedStoreEpoch = offlineNotesStore.epoch();
      const expectedQueueEpoch = meetingRecordingQueueStore.epoch();
      const keyBefore = scopeKeyRef.current;
      const saveSeq = ++saveStatusSeqRef.current;
      const shouldPreserveExistingDraft =
        options?.preserveExistingDraftIfEmpty ??
        (!draftHydratedRef.current && !draftUserEditedRef.current && draftText.length === 0);
      const shouldPreserveExistingNotes =
        options?.preserveExistingNotesIfEmpty ??
        (!notesHydratedOrMutatedRef.current && (meta.pendingNotes?.length ?? 0) === 0);
      const targetScope: LiveRecordingNotesScope = {
        serverUrl: meta.serverUrl,
        orgId: meta.orgId,
        userId: meta.userId,
      };
      return offlineNotesStore
        .save(
          targetScope,
          {
            startedAtMs: meta.startedAtMs ?? Date.now(),
            title: meta.title,
            pendingNotes: meta.pendingNotes ?? [],
            draftText,
            updatedAtMs: Date.now(),
            language: meta.language,
            visibility: meta.visibility,
            summaryTemplate: meta.summaryTemplate ?? DEFAULT_SUMMARY_TEMPLATE,
            consentMethod: meta.consentMethod,
            consentPolicy: meta.consentPolicy,
            projectId: meta.projectId ?? null,
            partyId: meta.partyId ?? null,
            agendaId: meta.agendaId ?? null,
          },
          {
            expectedEpoch: expectedStoreEpoch,
            expectedQueueEpoch,
            getQueueEpoch: () => meetingRecordingQueueStore.epoch(),
            preserveExistingDraftIfEmpty: shouldPreserveExistingDraft,
            preserveExistingNotesIfEmpty: shouldPreserveExistingNotes,
            isSessionStillActive: () => {
              if (keyBefore !== '' && scopeKeyRef.current !== keyBefore) return false;
              if (options?.skipActiveCheck) return true;
              const live = activeStore.get();
              return live !== null && recordingBelongsTo(live, scopeIdentityRef.current);
            },
          },
        )
        .then((saved) => {
          if (
            mountedRef.current &&
            saveStatusSeqRef.current === saveSeq &&
            (keyBefore === '' || scopeKeyRef.current === keyBefore)
          ) {
            setOfflineSaveError(!saved);
          }
          return saved;
        })
        .catch(() => {
          if (
            mountedRef.current &&
            saveStatusSeqRef.current === saveSeq &&
            (keyBefore === '' || scopeKeyRef.current === keyBefore)
          ) {
            setOfflineSaveError(true);
          }
          return false;
        });
    },
    [clearDraftSaveTimer, offlineNotesStore, activeStore],
  );
  persistLiveNotesNowRef.current = persistLiveNotesNow;

  const scheduleDraftPersist = useCallback(
    (nextDraft: string) => {
      clearDraftSaveTimer();
      const live = activeStore.get();
      if (!live || !recordingBelongsTo(live, scopeIdentityRef.current)) return;
      draftSaveTimerRef.current = setTimeout(() => {
        draftSaveTimerRef.current = null;
        const currentMeta = activeStore.get();
        if (!currentMeta || !recordingBelongsTo(currentMeta, scopeIdentityRef.current)) return;
        persistLiveNotesNow(currentMeta, nextDraft);
      }, 250);
    },
    [clearDraftSaveTimer, activeStore, persistLiveNotesNow],
  );

  const resetScopedUiState = useCallback(() => {
    uiResetGenRef.current += 1;
    policyRefetchSeqRef.current += 1;
    rejectPolicyUpdatedAtRef.current = 0;
    localNotesMutationSeqRef.current += 1;
    rehydrateReqSeqRef.current += 1;
    saveStatusSeqRef.current += 1;
    clearDraftSaveTimer();
    rehydratedKeyRef.current = '';
    setPolicyRefetchingAfterReject(false);
    setStrictFallbackAfterReject(false);
    setConsentConfirmed(false);
    setConsentMethod(null);
    setMomentFeedback(null);
    preStartScaffoldDraftRef.current = '';
    setPreStartScaffoldDraft('');
    activeSmeScaffoldByStore.delete(activeStore);
    setActiveSmeScaffoldDraft('');
    setSmeScaffoldFeedback(null);
    setSelectedSmeTemplateId(null);
    setLiveNotesFilter('all');
    setLastRemovedNote(null);
    setRehydratedFromOffline(false);
    setOfflineSaveError(false);
    setRecoveredOfflineNotes(null);
    setRecoveredCarryoverAccepted(false);
    setRecoveryState({ scopeKey: '', status: 'pending' });
    setFeedback(null);
    discardConfirmRef.current = null;
    setConfirmingDiscard(false);
    setConfirmingQueueDiscardId(null);
    wrapupLoadSeqRef.current += 1;
    setWrapupRecording(null);
    setWrapupStatesById({});
    queueLocksRef.current = {};
    setQueueLocks({});
    retryingAllRef.current = false;
    setRetryingAllFailed(false);
    clearingCompletedRef.current = false;
    setClearingCompleted(false);
    backLockRef.current = false;
    openMeetingLockRef.current = false;
  }, [clearDraftSaveTimer]);

  useEffect(() => {
    if (!props.liveNotesOfflineStore) {
      ensureDefaultLiveNotesSessionWipeBound(session);
    }
    return bindLiveNotesSessionWipe(session, offlineNotesStore, () => {
      localNotesMutationSeqRef.current += 1;
      rehydrateReqSeqRef.current += 1;
      clearDraftSaveTimer();
      rehydratedKeyRef.current = '';
      if (mountedRef.current) {
        setRecoveredOfflineNotes(null);
        setRecoveredCarryoverAccepted(false);
      }
    });
  }, [props.liveNotesOfflineStore, offlineNotesStore, clearDraftSaveTimer]);

  useEffect(() => {
    if (!props.wrapupCache) {
      ensureDefaultPostRecordWrapupSessionWipeBound(session);
    }
    return bindPostRecordWrapupSessionWipe(session, resolvedWrapupCache, () => {
      wrapupLoadSeqRef.current += 1;
      if (mountedRef.current) {
        setWrapupRecording(null);
        setWrapupStatesById({});
      }
    });
  }, [props.wrapupCache, resolvedWrapupCache]);

  useEffect(() => {
    if (!serverUrl || !orgSlug || !userId || role === 'viewer') {
      setWrapupStatesById((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setWrapupRecording(null);
      return;
    }
    const seq = ++wrapupLoadSeqRef.current;
    const expectedTenantScope = tenantScopeRef.current;
    const expectedEpoch = resolvedWrapupCache.epoch();
    void resolvedWrapupCache
      .loadAll({ serverUrl, orgSlug, userId })
      .then((loaded) => {
        if (
          !mountedRef.current ||
          wrapupLoadSeqRef.current !== seq ||
          tenantScopeRef.current !== expectedTenantScope ||
          resolvedWrapupCache.epoch() !== expectedEpoch
        ) {
          return;
        }
        setWrapupStatesById((prev) => {
          if (Object.keys(prev).length === 0 && Object.keys(loaded).length === 0) {
            return prev;
          }
          return loaded;
        });
      })
      .catch(() => undefined);
  }, [serverUrl, orgSlug, userId, role, resolvedWrapupCache]);

  useEffect(() => {
    if (prevTenantScopeRef.current !== tenantScopeKey) {
      prevTenantScopeRef.current = tenantScopeKey;
      resetScopedUiState();
      const liveActive = activeStore.get();
      const liveActiveHere =
        liveActive !== null && recordingBelongsTo(liveActive, { serverUrl, orgSlug, userId });
      if (!liveActiveHere) {
        wipeOfflineLiveNotes();
        titleDirtyRef.current = false;
        setTitle('');
        setPendingAgendaId(null);
      }
    }
  }, [tenantScopeKey, serverUrl, orgSlug, userId, activeStore, resetScopedUiState, wipeOfflineLiveNotes]);

  useEffect(() => {
    if (!props.initialPrefill) {
      return;
    }
    if (lastHandledPrefillRef.current !== props.initialPrefill) {
      lastHandledPrefillRef.current = props.initialPrefill;
      if (!titleDirtyRef.current) {
        const hasLive = activeStore.get() !== null;
        const isBusy =
          recorderStatus.state === 'recording' ||
          recorderStatus.state === 'paused' ||
          busyAction !== null;
        const resolved = resolveRecordPrefillDraft({
          hasActiveRecording: hasLive,
          isRecorderBusy: isBusy,
          currentTitle: titleRef.current,
          currentAgendaId: pendingAgendaIdRef.current,
          prefill: props.initialPrefill,
        });
        if (resolved.applied) {
          setTitle(resolved.title);
          setPendingAgendaId(resolved.agendaId);
        }
      }
    }
    if (consumedPrefillRef.current !== props.initialPrefill) {
      consumedPrefillRef.current = props.initialPrefill;
      props.onInitialPrefillConsumed?.();
    }
  }, [props.initialPrefill, props.onInitialPrefillConsumed, activeStore, recorderStatus.state, busyAction]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setIsAppActive(next === 'active');
    });
    return () => sub.remove();
  }, []);

  const reconcileRecorderStatus = useCallback(
    (nextStatus: AudioRecorderStatus) => {
      const orphanedActive = activeStore.get();
      const clearOrphaned = shouldClearOrphanedActiveRecording({
        recorderState: nextStatus.state,
        hasActiveRecording: orphanedActive !== null,
        startLockActive: startLockRef.current,
        actionLockActive: actionLockRef.current,
      });
      if (startLockRef.current || actionLockRef.current) return;
      const prevState = recorderStatusStateRef.current;
      recorderStatusStateRef.current = nextStatus.state;
      setRecorderStatus(nextStatus);
      const orphanedHere =
        clearOrphaned &&
        orphanedActive !== null &&
        recordingBelongsTo(orphanedActive, scopeIdentityRef.current);
      if (clearOrphaned) {
        if (orphanedHere && orphanedActive) {
          // Persist the latest draft before clearing activeStore (without wiping Keychain) so idle recovery surfaces it.
          // Preserve any unhydrated Keychain draft if the user has not edited the scratchpad yet after remount.
          localNotesMutationSeqRef.current += 1;
          rehydrateReqSeqRef.current += 1;
          rehydratedKeyRef.current = '';
          void persistLiveNotesNow(orphanedActive, noteDraftRef.current, {
            skipActiveCheck: true,
            preserveExistingDraftIfEmpty:
              !draftHydratedRef.current &&
              !draftUserEditedRef.current &&
              noteDraftRef.current.length === 0,
            preserveExistingNotesIfEmpty:
              !notesHydratedOrMutatedRef.current &&
              (orphanedActive.pendingNotes?.length ?? 0) === 0,
          });
        }
        activeStore.clear();
      }
      if (
        nextStatus.state === 'idle' &&
        (prevState === 'recording' || prevState === 'paused' || orphanedHere)
      ) {
        setMomentFeedback(null);
        setFeedback({ tone: 'warn', text: t('meetings.record.error.generic') });
      }
    },
    [activeStore, persistLiveNotesNow],
  );

  useEffect(() => {
    let cancelled = false;
    const seq = ++recorderStatusSeqRef.current;
    void recorder
      .checkAvailability()
      .then((available) => {
        if (!cancelled) setRecorderAvailable(available);
      })
      .catch(() => {
        if (!cancelled) setRecorderAvailable(false);
      });
    void recorder
      .getStatus()
      .then((status) => {
        if (!cancelled && mountedRef.current && recorderStatusSeqRef.current === seq) {
          reconcileRecorderStatus(status);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [recorder, reconcileRecorderStatus]);

  useEffect(() => {
    const wasActive = wasAppActiveRef.current;
    wasAppActiveRef.current = isAppActive;
    if (!isAppActive || wasActive) return;
    let cancelled = false;
    const seq = ++recorderStatusSeqRef.current;
    void recorder
      .getStatus()
      .then((status) => {
        if (!cancelled && mountedRef.current && recorderStatusSeqRef.current === seq) {
          reconcileRecorderStatus(status);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isAppActive, recorder, reconcileRecorderStatus]);

  useEffect(() => {
    let cancelled = false;
    if (liveOrgId && userId) {
      setResolvedOrgId(liveOrgId);
      void meetingRecordingQueueStore.rememberVerifiedOrgId(
        { serverUrl, orgId: liveOrgId, orgSlug, userId },
        { expectedEpoch: meetingRecordingQueueStore.epoch() },
      );
      return () => {
        cancelled = true;
      };
    }
    if (!userId) {
      setResolvedOrgId(null);
      return () => {
        cancelled = true;
      };
    }
    void meetingRecordingQueueStore
      .resolveVerifiedOrgId(serverUrl, orgSlug, userId)
      .then((found) => {
        if (!cancelled) setResolvedOrgId(found);
      })
      .catch(() => {
        if (!cancelled) setResolvedOrgId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [liveOrgId, serverUrl, orgSlug, userId]);

  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const hasUserId = Boolean(normalizedUserId);
  const queueEpoch = meetingRecordingQueueStore.epoch();
  const prevQueueEpochRef = useRef(queueEpoch);

  useEffect(() => {
    if (prevQueueEpochRef.current !== queueEpoch) {
      prevQueueEpochRef.current = queueEpoch;
      wipeOfflineLiveNotes();
    }
  }, [queueEpoch, wipeOfflineLiveNotes]);

  const policyQuery = useQuery<{ policy: MeetingConsentPolicy }>({
    queryKey: ['meetings', 'consent-policy', serverUrl, orgSlug, normalizedUserId, queueEpoch],
    queryFn: () => client.meetings.consentPolicy.get({}),
    enabled: !isReadOnly && hasUserId,
    staleTime: 60_000,
    retry: false,
  });

  const policyQueryStateRef = useRef<{
    isPending: boolean;
    policy: MeetingConsentPolicy | null;
    dataUpdatedAt: number;
  }>({
    isPending: policyQuery.isPending,
    policy: policyQuery.data?.policy ?? null,
    dataUpdatedAt: policyQuery.dataUpdatedAt,
  });
  policyQueryStateRef.current = {
    isPending: policyQuery.isPending,
    policy: policyQuery.data?.policy ?? null,
    dataUpdatedAt: policyQuery.dataUpdatedAt,
  };

  useEffect(() => {
    if (
      strictFallbackAfterReject &&
      !policyQuery.isError &&
      policyQuery.data !== undefined &&
      policyQuery.dataUpdatedAt > rejectPolicyUpdatedAtRef.current
    ) {
      setStrictFallbackAfterReject(false);
    }
  }, [strictFallbackAfterReject, policyQuery.isError, policyQuery.data, policyQuery.dataUpdatedAt]);

  const consentPolicy: MeetingConsentPolicy = resolveEffectiveConsentPolicy({
    policy: policyQuery.data?.policy,
    isReadOnly,
    policyQueryError: policyQuery.isError,
    strictFallbackAfterReject,
  });
  const showConsentBox = requiresPreRecordingConsentBox(consentPolicy);
  const isPolicyPending = !isReadOnly && hasUserId && (policyQuery.isPending || policyRefetchingAfterReject);
  const allowedMethods = useMemo(() => allowedConsentMethodsForPolicy(consentPolicy), [consentPolicy]);

  const linkTargetsQuery = useQuery<MeetingLinkTargets>({
    queryKey: ['meetings', 'link-targets', serverUrl, orgSlug, normalizedUserId, queueEpoch],
    queryFn: (ctx) => {
      const expectedServerUrl = serverUrl;
      const expectedOrgSlug = orgSlug;
      const expectedUserId = normalizedUserId;
      const expectedTenantScope = tenantScopeRef.current;
      const expectedEpoch = queueEpoch;
      return loadMeetingLinkTargets({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => {
          if (ctx?.signal?.aborted) return;
          if (!mountedRef.current) return;
          if (!expectedUserId) return;
          if (meetingRecordingQueueStore.epoch() !== expectedEpoch) return;
          const liveScope = scopeIdentityRef.current;
          const liveUserId = typeof liveScope.userId === 'string' ? liveScope.userId.trim() : '';
          if (
            tenantScopeRef.current !== expectedTenantScope ||
            liveScope.serverUrl !== expectedServerUrl ||
            liveScope.orgSlug !== expectedOrgSlug ||
            liveUserId !== expectedUserId
          ) {
            return;
          }
          void session.reportKernelError(err);
        },
      });
    },
    enabled: !isReadOnly && role !== 'viewer' && hasUserId,
    staleTime: 60_000,
    retry: false,
  });

  const projectTargets = !isReadOnly && hasUserId ? (linkTargetsQuery.data?.projects ?? []) : [];
  const partyTargets = !isReadOnly && hasUserId ? (linkTargetsQuery.data?.parties ?? []) : [];
  const restoredProjectId =
    recoveredCarryoverAccepted && recoveredOfflineNotes?.projectId
      ? recoveredOfflineNotes.projectId
      : null;
  const restoredPartyId =
    recoveredCarryoverAccepted && recoveredOfflineNotes?.partyId
      ? recoveredOfflineNotes.partyId
      : null;
  const effectiveProjectId =
    selectedProjectId &&
    (projectTargets.some((p) => p.id === selectedProjectId) ||
      (restoredProjectId !== null && selectedProjectId === restoredProjectId))
      ? selectedProjectId
      : null;
  const effectivePartyId =
    selectedPartyId &&
    (partyTargets.some((p) => p.id === selectedPartyId) ||
      (restoredPartyId !== null && selectedPartyId === restoredPartyId))
      ? selectedPartyId
      : null;
  const effectiveProjectName =
    effectiveProjectId
      ? (projectTargets.find((p) => p.id === effectiveProjectId)?.name ?? null)
      : null;
  const effectivePartyName =
    effectivePartyId
      ? (partyTargets.find((p) => p.id === effectivePartyId)?.name ?? null)
      : null;

  useEffect(() => {
    const prev = prevScopeKeyRef.current;
    prevScopeKeyRef.current = scopeKey;
    setSummaryTemplate(DEFAULT_SUMMARY_TEMPLATE);
    setSelectedSmeTemplateId(null);
    setSmeScaffoldFeedback(null);
    setSelectedProjectId(null);
    setSelectedPartyId(null);
    noteDraftRef.current = '';
    setNoteDraft('');
    setNoteError(null);
    setMomentFeedback(null);
    if (prev !== '' && prev !== scopeKey) {
      resetScopedUiState();
      const liveActive = activeStore.get();
      const liveActiveHere =
        liveActive !== null && recordingBelongsTo(liveActive, { serverUrl, orgSlug, userId });
      if (!liveActiveHere) {
        wipeOfflineLiveNotes();
      }
    }
  }, [scopeKey, resetScopedUiState, activeStore, serverUrl, orgSlug, userId, wipeOfflineLiveNotes]);

  useEffect(() => {
    setConsentMethod(null);
    setConsentConfirmed(false);
  }, [consentPolicy]);

  const invalidateConsentPolicyIfRejected = useCallback(
    (queueItems: readonly QueuedMeetingRecording[]) => {
      if (isReadOnlyRef.current || !normalizedUserId) return;
      const newlyRejected = collectNewConsentRejectionIds(queueItems, consentRejectedIdsRef.current);
      if (newlyRejected.length === 0) return;
      for (const id of newlyRejected) {
        consentRejectedIdsRef.current.add(id);
      }
      const queryState = policyQueryStateRef.current;
      if (queryState.policy === 'strict' || queryState.isPending) {
        return;
      }
      rejectPolicyUpdatedAtRef.current = queryState.dataUpdatedAt;
      setStrictFallbackAfterReject(true);
      const seq = ++policyRefetchSeqRef.current;
      const genBefore = uiResetGenRef.current;
      const currentEpoch = meetingRecordingQueueStore.epoch();
      setPolicyRefetchingAfterReject(true);
      void qc
        .invalidateQueries({
          queryKey: ['meetings', 'consent-policy', serverUrl, orgSlug, normalizedUserId, currentEpoch],
        })
        .catch(() => undefined)
        .finally(() => {
          if (
            mountedRef.current &&
            uiResetGenRef.current === genBefore &&
            policyRefetchSeqRef.current === seq
          ) {
            setPolicyRefetchingAfterReject(false);
          }
        });
    },
    [qc, serverUrl, orgSlug, normalizedUserId],
  );

  const refreshQueue = useCallback(async () => {
    if (!scope) {
      queueLoadSeqRef.current += 1;
      loadedItemsScopeKeyRef.current = '';
      if (mountedRef.current) {
        setItems([]);
        setLoadingQueue(false);
      }
      return;
    }
    const targetKey = `${scope.serverUrl}|${scope.orgId}|${scope.userId}`;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const seq = ++queueLoadSeqRef.current;
    try {
      const loaded = await ctrl.load(scope);
      if (
        !mountedRef.current || scopeKeyRef.current !== targetKey ||
        queueLoadSeqRef.current !== seq ||
        meetingRecordingQueueStore.epoch() !== epochBefore
      ) {
        return;
      }
      loadedItemsScopeKeyRef.current = targetKey;
      setItems(loaded);
      for (const item of loaded) {
        if (item.status === 'uploaded' && !uploadedIdsRef.current.has(item.id)) {
          uploadedIdsRef.current.add(item.id);
        }
      }
    } catch {
      if (
        mountedRef.current &&
        scopeKeyRef.current === targetKey &&
        queueLoadSeqRef.current === seq &&
        meetingRecordingQueueStore.epoch() === epochBefore
      ) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      if (
        mountedRef.current &&
        scopeKeyRef.current === targetKey &&
        queueLoadSeqRef.current === seq &&
        meetingRecordingQueueStore.epoch() === epochBefore
      ) {
        setLoadingQueue(false);
      }
    }
  }, [ctrl, scope]);

  useEffect(() => {
    let cancelled = false;
    const subscriptionEpoch = meetingRecordingQueueStore.epoch();
    if (loadedItemsScopeKeyRef.current !== scopeKey) {
      loadedItemsScopeKeyRef.current = '';
      setItems([]);
    }
    setLoadingQueue(true);
    uploadedIdsRef.current.clear();
    consentRejectedIdsRef.current.clear();
    void refreshQueue();
    const unsub = ctrl.subscribe(() => {
      if (cancelled || !scope || meetingRecordingQueueStore.epoch() !== subscriptionEpoch) return;
      const targetKey = `${scope.serverUrl}|${scope.orgId}|${scope.userId}`;
      const seq = ++queueLoadSeqRef.current;
      void ctrl
        .load(scope)
        .then((next) => {
          if (
            cancelled ||
            !mountedRef.current ||
            scopeKeyRef.current !== targetKey ||
            queueLoadSeqRef.current !== seq ||
            meetingRecordingQueueStore.epoch() !== subscriptionEpoch
          ) {
            return;
          }
          loadedItemsScopeKeyRef.current = targetKey;
          setItems(next);
          let sawNewUpload = false;
          for (const item of next) {
            if (item.status === 'uploaded' && !uploadedIdsRef.current.has(item.id)) {
              uploadedIdsRef.current.add(item.id);
              sawNewUpload = true;
            }
          }
          if (sawNewUpload && meetingRecordingQueueStore.epoch() === subscriptionEpoch) {
            onRecordingUploaded?.();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (
            !cancelled &&
            mountedRef.current &&
            scopeKeyRef.current === targetKey &&
            queueLoadSeqRef.current === seq &&
            meetingRecordingQueueStore.epoch() === subscriptionEpoch
          ) {
            setLoadingQueue(false);
          }
        });
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [ctrl, scope, scopeKey, refreshQueue, onRecordingUploaded]);

  useEffect(() => {
    if (!scope || isReadOnly || !isAppActive) return;
    void ctrl.drain(scope, { isOffline: isReadOnly, isReadOnly });
  }, [ctrl, scope, isReadOnly, isAppActive]);

  useEffect(() => {
    if (isReadOnly || !scopeKey || loadedItemsScopeKeyRef.current !== scopeKey || items.length === 0) return;
    invalidateConsentPolicyIfRejected(items);
  }, [isReadOnly, scopeKey, items, invalidateConsentPolicyIfRejected]);

  useEffect(() => {
    if (recorderStatus.state !== 'recording' && recorderStatus.state !== 'paused') return;
    let cancelled = false;
    const interval = setInterval(() => {
      const seq = ++recorderStatusSeqRef.current;
      void recorder
        .getStatus()
        .then((next) => {
          if (!cancelled && mountedRef.current && recorderStatusSeqRef.current === seq) {
            reconcileRecorderStatus(next);
          }
        })
        .catch(() => undefined);
    }, 500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [recorder, recorderStatus.state, reconcileRecorderStatus]);

  const consentCheck = useMemo(
    () =>
      validatePreRecordingConsent({
        title,
        language,
        visibility,
        consentMethod: showConsentBox ? consentMethod : DEFAULT_STANDARD_CONSENT_METHOD,
        consentConfirmed: showConsentBox ? consentConfirmed : false,
        consentPolicy,
        role,
      }),
    [title, language, visibility, showConsentBox, consentMethod, consentConfirmed, consentPolicy, role],
  );

  async function handleStartRecording() {
    if (
      startLockRef.current ||
      actionLockRef.current ||
      busyAction !== null ||
      recorderAvailable !== true ||
      !scope ||
      isPolicyPending
    ) {
      return;
    }
    setFeedback(null);

    // One held recording at a time, whichever org it came from: a second would have nothing to hold it.
    if (heldRecording !== null) {
      setFeedback({ tone: 'warn', text: t(heldHere ? 'meetings.record.held.blocksStart' : 'meetings.record.held.otherOrg') });
      return;
    }

    // Never silently overwrite persisted notes from a cold-crashed recording before the member chooses Restore or Discard.
    if (
      recoveryStateRef.current.scopeKey === scopeKey &&
      recoveryStateRef.current.status === 'error'
    ) {
      setFeedback({ tone: 'warn', text: liveNotesText(locale, 'recovery.loadError') });
      return;
    }

    if (recoveredOfflineNotes !== null && !recoveredCarryoverAccepted) {
      setFeedback({ tone: 'warn', text: liveNotesText(locale, 'recovery.resolveBeforeStart') });
      return;
    }

    const targetScope = scope;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const isStale = () =>
      !mountedRef.current ||
      scopeKeyRef.current !== keyBefore ||
      meetingRecordingQueueStore.epoch() !== epochBefore;

    startLockRef.current = true;
    actionLockRef.current = true;
    setBusyAction('starting');
    try {
      // If initial Keychain recovery load is still pending (e.g. fast Start tap on a prefilled agenda title),
      // verify Keychain before starting or overwriting persisted notes.
      if (
        recoveryStateRef.current.scopeKey !== keyBefore ||
        recoveryStateRef.current.status !== 'ready'
      ) {
        let checked: PersistedLiveRecordingNotes | null = null;
        try {
          checked = await offlineNotesStore.load({
            serverUrl: targetScope.serverUrl,
            orgId: targetScope.orgId,
            userId: targetScope.userId,
          });
        } catch {
          if (!isStale()) {
            setRecoveryState({ scopeKey: keyBefore, status: 'error' });
            setFeedback({ tone: 'warn', text: liveNotesText(locale, 'recovery.loadError') });
          }
          return;
        }
        if (isStale()) return;
        setRecoveryState({ scopeKey: keyBefore, status: 'ready' });
        if (checked && (checked.pendingNotes.length > 0 || checked.draftText.trim().length > 0)) {
          setRecoveredOfflineNotes(checked);
          setRecoveredCarryoverAccepted(false);
          setFeedback({ tone: 'warn', text: liveNotesText(locale, 'recovery.resolveBeforeStart') });
          return;
        }
      }

      // The queue is read again here: the list on the screen may be stale, or may never have loaded.
      const current = await ctrl.load(targetScope).catch(() => null);
      if (isStale()) return;

      const liveHeld = heldStore.get();
      if (liveHeld !== null) {
        const liveHeldHere = recordingBelongsTo(liveHeld.meta, {
          serverUrl: targetScope.serverUrl,
          orgSlug: targetScope.orgSlug,
          userId: targetScope.userId,
        });
        setFeedback({ tone: 'warn', text: t(liveHeldHere ? 'meetings.record.held.blocksStart' : 'meetings.record.held.otherOrg') });
        return;
      }

      if (current !== null && !queueHasRoomForRecording(current)) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.queueFull', { max: String(MAX_RECORDING_QUEUE_ITEMS) }) });
        return;
      }

      if (!consentCheck.ok) {
        const msgKey =
          consentCheck.reason === 'empty_title'
            ? 'meetings.record.error.emptyTitle'
            : consentCheck.reason === 'title_too_long'
              ? 'meetings.record.error.titleTooLong'
              : consentCheck.reason === 'strict_policy_requires_written'
                ? 'meetings.record.error.strictPolicy'
                : consentCheck.reason === 'viewer_forbidden'
                  ? 'meetings.record.error.forbidden'
                  : 'meetings.record.error.consentRequired';
        setFeedback({
          tone: 'danger',
          text:
            consentCheck.reason === 'title_too_long'
              ? t('meetings.record.error.titleTooLong', { max: String(MEETING_TITLE_MAX) })
              : t(msgKey),
        });
        return;
      }

      recorderStatusSeqRef.current += 1;
      const started = await recorder.start({
        enableBackgroundRecording: true,
        lockScreenTitle: consentCheck.value.title,
        lockScreenSubtitle: orgName,
      });
      if (!started.ok) {
        if (isStale()) return;
        if (started.reason === 'permission-denied') {
          setFeedback({ tone: 'danger', text: t('meetings.record.permissionDenied') });
        } else if (started.reason === 'unavailable') {
          setRecorderAvailable(false);
          setFeedback({ tone: 'warn', text: t('meetings.record.unavailableBanner') });
        } else {
          setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
        }
        return;
      }

      if (isStale()) {
        await abortStartedRecording(recorder);
        return;
      }

      const status = await recorder.getStatus().catch(() => null);
      if (isStale()) {
        await abortStartedRecording(recorder);
        return;
      }

      const carriedNotes =
        recoveredOfflineNotes !== null && recoveredCarryoverAccepted
          ? recoveredOfflineNotes.pendingNotes
          : [];
      const preInsertedDraft = preStartScaffoldDraftRef.current;
      const recoveredDraft =
        recoveredOfflineNotes !== null && recoveredCarryoverAccepted
          ? recoveredOfflineNotes.draftText
          : '';
      // Keep the multi-line SME scaffold in its own checklist state during recording so
      // single-line quick-note sanitization, 1-tap bookmarks, and Stop flush never flatten,
      // swallow, or save unedited blank template prompts as meeting notes.
      const carriedDraft = truncateCodePointsSafe(recoveredDraft, NOTES_APPEND_TEXT_MAX);
      const startedAtMs = Date.now();
      localNotesMutationSeqRef.current += 1;
      rehydrateReqSeqRef.current += 1;
      draftHydratedRef.current = true;
      draftUserEditedRef.current = false;
      notesHydratedOrMutatedRef.current = true;
      rehydratedKeyRef.current = `${targetScope.serverUrl}|${targetScope.orgId}|${targetScope.userId}|${startedAtMs}|meta`;
      const nextActiveMeta: ActiveRecordingSessionMeta = {
        serverUrl: targetScope.serverUrl,
        orgId: targetScope.orgId,
        orgSlug: targetScope.orgSlug,
        userId: targetScope.userId,
        title: consentCheck.value.title,
        language: consentCheck.value.language,
        visibility: consentCheck.value.visibility,
        summaryTemplate,
        consentMethod: consentCheck.value.consentMethod,
        consentPolicy,
        projectId: effectiveProjectId,
        partyId: effectivePartyId,
        agendaId: pendingAgendaId,
        pendingNotes: carriedNotes,
        startedAtMs,
      };
      activeStore.set(nextActiveMeta);
      setConsentConfirmed(false);
      if (preInsertedDraft.trim().length > 0) {
        activeSmeScaffoldByStore.set(activeStore, {
          scopeKey: `${targetScope.serverUrl}|${targetScope.orgSlug}|${targetScope.userId}`,
          startedAtMs,
          draft: preInsertedDraft,
        });
      } else {
        activeSmeScaffoldByStore.delete(activeStore);
      }
      setActiveSmeScaffoldDraft(preInsertedDraft);
      preStartScaffoldDraftRef.current = '';
      setPreStartScaffoldDraft('');
      setSmeScaffoldFeedback(null);
      noteDraftRef.current = carriedDraft;
      setNoteDraft(carriedDraft);
      setNoteError(null);
      setMomentFeedback(null);
      setLiveNotesFilter('all');
      setLastRemovedNote(null);
      setRecoveredOfflineNotes(null);
      setRecoveredCarryoverAccepted(false);
      setRehydratedFromOffline(carriedNotes.length > 0 || recoveredDraft.length > 0);
      persistLiveNotesNow(nextActiveMeta, carriedDraft);
      const nextStatus: AudioRecorderStatus = status ?? {
        state: 'recording',
        durationMs: 0,
        canPause: true,
        backgroundEnabled: true,
      };
      recorderStatusSeqRef.current += 1;
      recorderStatusStateRef.current = nextStatus.state;
      setRecorderStatus(nextStatus);
    } catch {
      if (!isStale()) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      startLockRef.current = false;
      actionLockRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handlePauseResume() {
    if (busyAction !== null || actionLockRef.current) return;
    const tenantBefore = tenantScopeRef.current;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const isStale = () =>
      !mountedRef.current ||
      tenantScopeRef.current !== tenantBefore ||
      (keyBefore !== '' && scopeKeyRef.current !== keyBefore) ||
      meetingRecordingQueueStore.epoch() !== epochBefore;

    actionLockRef.current = true;
    recorderStatusSeqRef.current += 1;
    setBusyAction('pausing');
    setFeedback(null);
    try {
      let ok = true;
      if (recorderStatus.state === 'recording') {
        const paused = await recorder.pause();
        ok = paused.ok;
      } else if (recorderStatus.state === 'paused') {
        const resumed = await recorder.resume();
        ok = resumed.ok;
      }
      const nextStatus = await recorder.getStatus();
      if (isStale()) return;
      recorderStatusSeqRef.current += 1;
      recorderStatusStateRef.current = nextStatus.state;
      setRecorderStatus(nextStatus);
      if (
        shouldClearOrphanedActiveRecording({
          recorderState: nextStatus.state,
          hasActiveRecording: activeStore.get() !== null,
          startLockActive: startLockRef.current,
          actionLockActive: false,
        })
      ) {
        const orphanedActive = activeStore.get();
        if (orphanedActive && recordingBelongsTo(orphanedActive, scopeIdentityRef.current)) {
          localNotesMutationSeqRef.current += 1;
          rehydrateReqSeqRef.current += 1;
          rehydratedKeyRef.current = '';
          await persistLiveNotesNow(orphanedActive, noteDraftRef.current, {
            preserveExistingDraftIfEmpty:
              !draftHydratedRef.current &&
              !draftUserEditedRef.current &&
              noteDraftRef.current.length === 0,
            preserveExistingNotesIfEmpty:
              !notesHydratedOrMutatedRef.current &&
              (orphanedActive.pendingNotes?.length ?? 0) === 0,
          });
        }
        activeStore.clear();
      }
      if (!ok) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.pauseResumeFailed') });
      }
    } catch {
      if (!isStale()) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.pauseResumeFailed') });
      }
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  function resetFormAfterSave() {
    titleDirtyRef.current = false;
    setTitle('');
    setPendingAgendaId(null);
    setSummaryTemplate(DEFAULT_SUMMARY_TEMPLATE);
    setSelectedProjectId(null);
    setSelectedPartyId(null);
    setConsentConfirmed(false);
    noteDraftRef.current = '';
    setNoteDraft('');
    setNoteError(null);
    setMomentFeedback(null);
    preStartScaffoldDraftRef.current = '';
    setPreStartScaffoldDraft('');
    activeSmeScaffoldByStore.delete(activeStore);
    setActiveSmeScaffoldDraft('');
    setSmeScaffoldFeedback(null);
    setSelectedSmeTemplateId(null);
    setLiveNotesFilter('all');
    setLastRemovedNote(null);
    setRehydratedFromOffline(false);
    setRecoveredOfflineNotes(null);
    setRecoveredCarryoverAccepted(false);
    draftHydratedRef.current = true;
    draftUserEditedRef.current = false;
    notesHydratedOrMutatedRef.current = true;
  }

  async function handleStopAndSave() {
    if (busyAction !== null || actionLockRef.current || startLockRef.current) return;
    const tenantBefore = tenantScopeRef.current;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const sessionMoved = () =>
      tenantScopeRef.current !== tenantBefore ||
      (keyBefore !== '' && scopeKeyRef.current !== keyBefore) ||
      meetingRecordingQueueStore.epoch() !== epochBefore;
    const draftToFlush = noteDraftRef.current;
    const fallbackDurationMs = recorderStatus.durationMs;
    localNotesMutationSeqRef.current += 1;
    clearDraftSaveTimer();
    actionLockRef.current = true;
    recorderStatusSeqRef.current += 1;
    setBusyAction('stopping');
    setFeedback(null);
    setMomentFeedback(null);
    try {
      const stopped = await recorder.stop();
      recorderStatusSeqRef.current += 1;
      recorderStatusStateRef.current = 'idle';
      if (mountedRef.current) {
        setRecorderStatus({ state: 'idle', durationMs: 0, canPause: false, backgroundEnabled: false });
      }

      const activeMeta = activeStore.get();
      if (mountedRef.current) {
        setLastRemovedNote(null);
        setLiveNotesFilter('all');
        setRehydratedFromOffline(false);
      }

      // If Stop runs before remount rehydration settled (including while org scope was still loading),
      // load and merge any unhydrated Keychain draft/notes for this exact active recording so nothing is lost.
      let effectiveMeta = activeMeta;
      let effectiveDraftToFlush = draftToFlush;
      let preHydrationLoadFailed = false;
      const needPreHydrationDraft =
        !draftHydratedRef.current &&
        !draftUserEditedRef.current &&
        effectiveDraftToFlush.trim().length === 0;
      const needPreHydrationNotes =
        !notesHydratedOrMutatedRef.current &&
        (activeMeta?.pendingNotes?.length ?? 0) === 0;
      if (
        !sessionMoved() &&
        activeMeta &&
        recordingBelongsTo(activeMeta, scopeIdentityRef.current) &&
        (needPreHydrationDraft || needPreHydrationNotes)
      ) {
        let persisted: PersistedLiveRecordingNotes | null = null;
        try {
          persisted = await offlineNotesStore.load({
            serverUrl: activeMeta.serverUrl,
            orgId: activeMeta.orgId,
            userId: activeMeta.userId,
          });
        } catch {
          preHydrationLoadFailed = true;
        }
        if (
          persisted &&
          (!activeMeta.startedAtMs ||
            persisted.startedAtMs === 0 ||
            persisted.startedAtMs === activeMeta.startedAtMs)
        ) {
          if (needPreHydrationDraft && persisted.draftText.trim().length > 0) {
            effectiveDraftToFlush = persisted.draftText;
          }
          if (needPreHydrationNotes && persisted.pendingNotes.length > 0) {
            effectiveMeta = { ...activeMeta, pendingNotes: persisted.pendingNotes };
          }
        }
      }

      if (!stopped.ok) {
        if (!sessionMoved() && effectiveMeta && recordingBelongsTo(effectiveMeta, scopeIdentityRef.current)) {
          // Stop failed: persist the latest draft to Keychain before clearing activeStore so idle recovery preserves notes.
          await persistLiveNotesNow(effectiveMeta, effectiveDraftToFlush, {
            preserveExistingDraftIfEmpty:
              !draftHydratedRef.current &&
              !draftUserEditedRef.current &&
              effectiveDraftToFlush.length === 0,
            preserveExistingNotesIfEmpty:
              !notesHydratedOrMutatedRef.current &&
              (effectiveMeta.pendingNotes?.length ?? 0) === 0,
          });
          rehydrateReqSeqRef.current += 1;
          rehydratedKeyRef.current = '';
          activeStore.clear();
        } else {
          activeStore.clear();
          wipeOfflineLiveNotes();
        }
        if (mountedRef.current && !sessionMoved()) {
          setFeedback({
            tone: 'danger',
            text:
              stopped.reason === 'empty'
                ? t('meetings.record.error.emptyAudio')
                : t('meetings.record.error.generic'),
          });
        }
        return;
      }

      // A recording of another account or superseded session cannot be saved or held for the account that is now signed in.
      if (sessionMoved() || !effectiveMeta || !recordingBelongsTo(effectiveMeta, scopeIdentityRef.current)) {
        activeStore.clear();
        wipeOfflineLiveNotes();
        if (stopped.asset.uri) {
          await recorder.deleteLocalFile(stopped.asset.uri).catch(() => undefined);
        }
        if (mountedRef.current && !sessionMoved()) {
          setPendingAgendaId(null);
          setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
        }
        return;
      }

      const noteDurationMs =
        Number.isFinite(stopped.asset.durationMs) && stopped.asset.durationMs > 0
          ? stopped.asset.durationMs
          : fallbackDurationMs;
      const mergedPendingNotes = flushDraftIntoPendingNotes(
        effectiveMeta.pendingNotes,
        effectiveDraftToFlush,
        noteDurationMs,
      );
      const finalMeta: ActiveRecordingSessionMeta =
        mergedPendingNotes.length > (effectiveMeta.pendingNotes?.length ?? 0)
          ? { ...effectiveMeta, pendingNotes: mergedPendingNotes }
          : effectiveMeta;

      // The account is the member's, but its org is not resolved yet (the screen came back from an auto-lock): hold it, never delete it.
      if (!scope) {
        // Keep Keychain copy intact (with flushed draft) until the held recording is later saved or discarded.
        await persistLiveNotesNow(finalMeta, '', { preserveExistingDraftIfEmpty: false });
        activeStore.clear();
        holdRecording(finalMeta, stopped.asset, 'invalid_scope');
        return;
      }

      const enqueued = await enqueueSafely(scope, finalMeta, stopped.asset);

      if (!enqueued.ok) {
        // A sign-out or an org switch during the save wiped the queue (the epoch moved): the file belongs to a session that is gone.
        const moved = sessionMoved();
        if (routeRefusedRecording(enqueued.reason, moved) === 'hold') {
          await persistLiveNotesNow(finalMeta, '', { preserveExistingDraftIfEmpty: false });
          activeStore.clear();
          holdRecording(finalMeta, stopped.asset, enqueued.reason === 'queue_full' ? 'queue_full' : 'invalid_scope');
          return;
        }
        if (moved) {
          activeStore.clear();
          wipeOfflineLiveNotes();
        } else {
          // Audio enqueue refused for a non-held reason: persist flushed notes to Keychain before clearing activeStore so notes remain recoverable.
          await persistLiveNotesNow(finalMeta, '', { preserveExistingDraftIfEmpty: false });
          rehydrateReqSeqRef.current += 1;
          rehydratedKeyRef.current = '';
          activeStore.clear();
        }
        if (stopped.asset.uri) {
          await recorder.deleteLocalFile(stopped.asset.uri).catch(() => undefined);
        }
        if (mountedRef.current && !moved) {
          setFeedback({ tone: 'danger', text: refusalText(enqueued.reason) });
        }
        return;
      }

      // Queue item (including pendingNotes) is durably persisted: now safe to clear activeStore and wipe Keychain,
      // unless a pre-hydration Keychain read failed (keep unread Keychain copy for idle recovery rather than deleting it).
      activeStore.clear();
      if (!preHydrationLoadFailed) {
        wipeOfflineLiveNotes();
      }
      if (mountedRef.current && !sessionMoved()) {
        resetFormAfterSave();
        setFeedback({
          tone: 'info',
          text: isReadOnly ? t('meetings.record.savedOffline') : t('meetings.record.savedQueued'),
        });
        if (
          shouldAutoOpenPostRecordWrapup({
            role,
            hasActiveScope: Boolean(scope),
            recording: enqueued.item,
          })
        ) {
          if (serverUrl && orgSlug && userId) {
            const initialWrapup = createInitialWrapupState(enqueued.item, {
              partyTargets: linkTargetsQuery.data?.parties ?? [],
              projectTargets: linkTargetsQuery.data?.projects ?? [],
            });
            const expectedEpoch = resolvedWrapupCache.epoch();
            void resolvedWrapupCache
              .saveRecord({ serverUrl, orgSlug, userId }, initialWrapup, { expectedEpoch })
              .then((saved) => {
                if (
                  saved &&
                  mountedRef.current &&
                  !sessionMoved() &&
                  resolvedWrapupCache.epoch() === expectedEpoch
                ) {
                  setWrapupStatesById((prev) => ({ ...prev, [saved.recordingId]: saved }));
                }
              })
              .catch(() => undefined);
          }
          setWrapupRecording(enqueued.item);
        }
      }
    } catch {
      if (mountedRef.current && !sessionMoved()) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handleSaveHeld() {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !scope || !heldHere) return;
    const targetScope = scope;
    const targetHeld = heldHere;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    actionLockRef.current = true;
    setBusyAction('stopping');
    setFeedback(null);
    setMomentFeedback(null);
    try {
      const enqueued = await enqueueSafely(targetScope, targetHeld.meta, targetHeld.asset);
      const stale =
        !mountedRef.current ||
        scopeKeyRef.current !== keyBefore ||
        meetingRecordingQueueStore.epoch() !== epochBefore;
      if (stale) {
        if (enqueued.ok && heldStore.get() === targetHeld) {
          heldStore.clear();
          void offlineNotesStore
            .clearScope({
              serverUrl: targetScope.serverUrl,
              orgId: targetScope.orgId,
              userId: targetScope.userId,
            })
            .catch(() => undefined);
        }
        return;
      }
      if (enqueued.ok) {
        if (heldStore.get() === targetHeld) {
          heldStore.clear();
        }
        wipeOfflineLiveNotes();
        setConfirmingDiscard(false);
        resetFormAfterSave();
        setFeedback({
          tone: 'info',
          text: isReadOnly ? t('meetings.record.savedOffline') : t('meetings.record.savedQueued'),
        });
        if (
          shouldAutoOpenPostRecordWrapup({
            role,
            hasActiveScope: Boolean(targetScope),
            recording: enqueued.item,
          })
        ) {
          if (targetScope.serverUrl && targetScope.orgSlug && targetScope.userId) {
            const initialWrapup = createInitialWrapupState(enqueued.item, {
              partyTargets: linkTargetsQuery.data?.parties ?? [],
              projectTargets: linkTargetsQuery.data?.projects ?? [],
            });
            const expectedEpoch = resolvedWrapupCache.epoch();
            void resolvedWrapupCache
              .saveRecord(
                {
                  serverUrl: targetScope.serverUrl,
                  orgSlug: targetScope.orgSlug,
                  userId: targetScope.userId,
                },
                initialWrapup,
                { expectedEpoch },
              )
              .then((saved) => {
                if (
                  saved &&
                  mountedRef.current &&
                  scopeKeyRef.current === keyBefore &&
                  meetingRecordingQueueStore.epoch() === epochBefore &&
                  resolvedWrapupCache.epoch() === expectedEpoch
                ) {
                  setWrapupStatesById((prev) => ({ ...prev, [saved.recordingId]: saved }));
                }
              })
              .catch(() => undefined);
          }
          setWrapupRecording(enqueued.item);
        }
        return;
      }
      // Whatever the refusal, the audio stays held: only the member's own discard (or the end of the session) deletes it.
      if (
        (enqueued.reason === 'queue_full' || enqueued.reason === 'invalid_scope') &&
        heldStore.get() === targetHeld
      ) {
        heldStore.set({ ...targetHeld, reason: enqueued.reason });
      }
      setFeedback({ tone: 'danger', text: refusalText(enqueued.reason) });
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handleDiscardHeld() {
    const currentHeld = heldRecording;
    if (!currentHeld || heldStore.get() !== currentHeld || busyAction !== null || actionLockRef.current || startLockRef.current) {
      return;
    }
    if (!confirmingDiscard) {
      discardConfirmRef.current = {
        held: currentHeld,
        tenant: tenantScopeRef.current,
        key: scopeKeyRef.current,
        epoch: meetingRecordingQueueStore.epoch(),
      };
      setConfirmingDiscard(true);
      return;
    }
    const confirmed = discardConfirmRef.current;
    const isStale = () =>
      !confirmed ||
      confirmed.held !== currentHeld ||
      heldStore.get() !== currentHeld ||
      tenantScopeRef.current !== confirmed.tenant ||
      (confirmed.key !== '' && scopeKeyRef.current !== confirmed.key) ||
      meetingRecordingQueueStore.epoch() !== confirmed.epoch;
    if (isStale()) {
      discardConfirmRef.current = null;
      setConfirmingDiscard(false);
      return;
    }
    actionLockRef.current = true;
    setBusyAction('discarding');
    try {
      if (isStale()) return;
      const belongsHere = recordingBelongsTo(currentHeld.meta, scopeIdentityRef.current);
      const discardedAgendaId = currentHeld.meta.agendaId ?? null;
      const uri = currentHeld.asset.uri;
      discardConfirmRef.current = null;
      heldStore.clear();
      wipeOfflineLiveNotes();
      if (mountedRef.current) {
        setConfirmingDiscard(false);
        if (belongsHere && discardedAgendaId && pendingAgendaIdRef.current === discardedAgendaId) {
          setPendingAgendaId(null);
        }
      }
      if (uri) await recorder.deleteLocalFile(uri).catch(() => undefined);
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }

  function holdRecording(meta: ActiveRecordingSessionMeta, asset: RecordedMeetingAudio, reason: 'queue_full' | 'invalid_scope') {
    heldStore.set({ meta, asset, reason });
    if (mountedRef.current) {
      discardConfirmRef.current = null;
      setConfirmingDiscard(false);
      activeSmeScaffoldByStore.delete(activeStore);
      setActiveSmeScaffoldDraft('');
      noteDraftRef.current = '';
      setNoteDraft('');
      setNoteError(null);
      setMomentFeedback(null);
      setFeedback({ tone: 'danger', text: refusalText(reason) });
    }
  }

  async function handleRetryQueueItem(itemId: string) {
    if (!scope || isReadOnly || retryingAllRef.current || clearingCompletedRef.current) return;
    const lockAttempt = acquireQueueItemLock(queueLocksRef.current, itemId, 'retry');
    if (!lockAttempt.acquired) return;
    const targetScope = scope;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const genBefore = uiResetGenRef.current;
    queueLocksRef.current = lockAttempt.next;
    setQueueLocks(lockAttempt.next);
    setConfirmingQueueDiscardId((prev) => (prev === itemId ? null : prev));
    try {
      await ctrl.retryItem(targetScope, itemId, { isOffline: isReadOnly, isReadOnly });
    } catch {
      if (mountedRef.current && scopeKeyRef.current === keyBefore && meetingRecordingQueueStore.epoch() === epochBefore) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      if (uiResetGenRef.current === genBefore) {
        const released = releaseQueueItemLock(queueLocksRef.current, itemId);
        queueLocksRef.current = released;
        if (mountedRef.current) {
          setQueueLocks(released);
        }
      }
    }
  }

  async function handleConfirmDiscardQueueItem(itemId: string) {
    if (!scope || retryingAllRef.current || clearingCompletedRef.current) return;
    const lockAttempt = acquireQueueItemLock(queueLocksRef.current, itemId, 'discard');
    if (!lockAttempt.acquired) return;
    const targetScope = scope;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const wrapupEpochBefore = resolvedWrapupCache.epoch();
    const genBefore = uiResetGenRef.current;
    queueLocksRef.current = lockAttempt.next;
    setQueueLocks(lockAttempt.next);
    try {
      await ctrl.removeItem(targetScope, itemId);
      if (mountedRef.current && scopeKeyRef.current === keyBefore && meetingRecordingQueueStore.epoch() === epochBefore) {
        if (resolvedWrapupCache.epoch() === wrapupEpochBefore) {
          void resolvedWrapupCache
            .removeRecord(
              {
                serverUrl: targetScope.serverUrl,
                orgSlug: targetScope.orgSlug,
                userId: targetScope.userId,
              },
              itemId,
              { expectedEpoch: wrapupEpochBefore },
            )
            .catch(() => undefined);
        }
        setConfirmingQueueDiscardId((prev) => (prev === itemId ? null : prev));
        setWrapupRecording((prev) => (prev?.id === itemId ? null : prev));
        setWrapupStatesById((prev) => {
          if (!Object.hasOwn(prev, itemId)) return prev;
          const next = { ...prev };
          delete next[itemId];
          return next;
        });
      }
    } catch {
      if (mountedRef.current && scopeKeyRef.current === keyBefore && meetingRecordingQueueStore.epoch() === epochBefore) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      if (uiResetGenRef.current === genBefore) {
        const released = releaseQueueItemLock(queueLocksRef.current, itemId);
        queueLocksRef.current = released;
        if (mountedRef.current) {
          setQueueLocks(released);
        }
      }
    }
  }

  async function handleRetryAllFailed() {
    if (!scope || isReadOnly || retryingAllRef.current || clearingCompletedRef.current) return;
    if (Object.keys(queueLocksRef.current).length > 0) return;
    const targetScope = scope;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const genBefore = uiResetGenRef.current;
    retryingAllRef.current = true;
    setRetryingAllFailed(true);
    setConfirmingQueueDiscardId(null);
    try {
      await ctrl.retryAllFailed(targetScope, { isOffline: isReadOnly, isReadOnly });
    } catch {
      if (mountedRef.current && scopeKeyRef.current === keyBefore && meetingRecordingQueueStore.epoch() === epochBefore) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      if (uiResetGenRef.current === genBefore) {
        retryingAllRef.current = false;
        if (mountedRef.current) {
          setRetryingAllFailed(false);
        }
      }
    }
  }

  async function handleClearCompleted() {
    if (!scope || retryingAllRef.current || clearingCompletedRef.current) return;
    if (Object.keys(queueLocksRef.current).length > 0) return;
    const targetScope = scope;
    const keyBefore = scopeKeyRef.current;
    const epochBefore = meetingRecordingQueueStore.epoch();
    const genBefore = uiResetGenRef.current;
    clearingCompletedRef.current = true;
    setClearingCompleted(true);
    try {
      await ctrl.clearCompleted(targetScope);
    } catch {
      if (mountedRef.current && scopeKeyRef.current === keyBefore && meetingRecordingQueueStore.epoch() === epochBefore) {
        setFeedback({ tone: 'danger', text: t('meetings.record.error.generic') });
      }
    } finally {
      if (uiResetGenRef.current === genBefore) {
        clearingCompletedRef.current = false;
        if (mountedRef.current) {
          setClearingCompleted(false);
        }
      }
    }
  }

  // The queue is asked from one place; a throw (the secure store locked, say) is a refusal that may pass, never a lost recording.
  async function enqueueSafely(
    target: MeetingRecordingScope,
    meta: ActiveRecordingSessionMeta,
    asset: RecordedMeetingAudio,
  ): Promise<Awaited<ReturnType<MeetingRecordingController['enqueue']>>> {
    try {
      return await ctrl.enqueue(
        target,
        {
          title: meta.title,
          language: meta.language,
          visibility: meta.visibility,
          summaryTemplate: meta.summaryTemplate ?? DEFAULT_SUMMARY_TEMPLATE,
          consentMethod: meta.consentMethod,
          consentConfirmed: true,
          consentPolicy: meta.consentPolicy,
          role,
          projectId: meta.projectId ?? null,
          partyId: meta.partyId ?? null,
          agendaId: meta.agendaId ?? null,
          pendingNotes: meta.pendingNotes ?? [],
          asset,
        },
        { isOffline: isReadOnly, isReadOnly, autoDrain: !isReadOnly },
      );
    } catch {
      return { ok: false, reason: 'invalid_scope' };
    }
  }

  const isActiveRecording = recorderStatus.state === 'recording' || recorderStatus.state === 'paused';
  const activeMetaHere =
    activeRecording && recordingBelongsTo(activeRecording, { serverUrl, orgSlug, userId }) ? activeRecording : null;

  useEffect(() => {
    if (!scope || !scopeKey) return;
    if (activeRecording !== null && !activeMetaHere) return;

    const mode = activeMetaHere
      ? 'meta'
      : isActiveRecording
        ? `crash:${consentPolicy}`
        : `idle:${recoveryRetryNonce}`;
    const attemptKey = `${scopeKey}|${activeMetaHere?.startedAtMs ?? 0}|${mode}`;
    if (rehydratedKeyRef.current === attemptKey) return;
    rehydratedKeyRef.current = attemptKey;

    if (!activeMetaHere && !isActiveRecording) {
      setRecoveryState({ scopeKey, status: 'pending' });
    }

    const reqSeq = ++rehydrateReqSeqRef.current;
    const expectedQueueEpoch = meetingRecordingQueueStore.epoch();
    const mutationSeqBefore = localNotesMutationSeqRef.current;
    const targetScope: LiveRecordingNotesScope = {
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      userId: scope.userId,
    };

    void offlineNotesStore
      .load(targetScope)
      .then((persisted) => {
        if (
          !mountedRef.current ||
          rehydrateReqSeqRef.current !== reqSeq ||
          rehydratedKeyRef.current !== attemptKey ||
          scopeKeyRef.current !== scopeKey ||
          meetingRecordingQueueStore.epoch() !== expectedQueueEpoch
        ) {
          return;
        }
        const notesMutatedDuringLoad = localNotesMutationSeqRef.current !== mutationSeqBefore;
        if (!persisted) {
          draftHydratedRef.current = true;
          notesHydratedOrMutatedRef.current = true;
          if (!notesMutatedDuringLoad) {
            setRecoveryState({ scopeKey, status: 'ready' });
            setRecoveredOfflineNotes(null);
            setRecoveredCarryoverAccepted(false);
          }
          return;
        }
        const currentActive = activeStore.get();
        if (currentActive !== null) {
          draftHydratedRef.current = true;
          notesHydratedOrMutatedRef.current = true;
          setRecoveryState({ scopeKey, status: 'ready' });
          if (!recordingBelongsTo(currentActive, scopeIdentityRef.current)) return;
          if (
            typeof currentActive.startedAtMs === 'number' &&
            currentActive.startedAtMs > 0 &&
            persisted.startedAtMs > 0 &&
            currentActive.startedAtMs !== persisted.startedAtMs
          ) {
            return;
          }
          let restoredAnything = false;
          if (
            !notesMutatedDuringLoad &&
            (currentActive.pendingNotes?.length ?? 0) === 0 &&
            persisted.pendingNotes.length > 0
          ) {
            activeStore.update((cur) => {
              if (!recordingBelongsTo(cur, scopeIdentityRef.current)) return cur;
              if ((cur.pendingNotes?.length ?? 0) > 0) return cur;
              return {
                ...cur,
                pendingNotes: persisted.pendingNotes,
                ...(persisted.startedAtMs > 0 && !cur.startedAtMs
                  ? { startedAtMs: persisted.startedAtMs }
                  : {}),
              };
            });
            restoredAnything = true;
          }
          if (
            !draftUserEditedRef.current &&
            noteDraftRef.current.length === 0 &&
            persisted.draftText.length > 0
          ) {
            noteDraftRef.current = persisted.draftText;
            setNoteDraft(persisted.draftText);
            restoredAnything = true;
          }
          if (restoredAnything) {
            setRehydratedFromOffline(true);
          }
          return;
        }

        if (notesMutatedDuringLoad) {
          return;
        }

        const recorderRunning =
          recorderStatusStateRef.current === 'recording' ||
          recorderStatusStateRef.current === 'paused';

        if (recorderRunning) {
          draftHydratedRef.current = true;
          notesHydratedOrMutatedRef.current = true;
          setRecoveryState({ scopeKey, status: 'ready' });
          const recoveredMethod =
            persisted.consentMethod && consentMethodAllowedForPolicy(consentPolicy, persisted.consentMethod)
              ? persisted.consentMethod
              : consentPolicy === 'standard'
                ? DEFAULT_STANDARD_CONSENT_METHOD
                : null;
          if (recoveredMethod !== null && persisted.title.length > 0) {
            activeStore.set({
              serverUrl: scope.serverUrl,
              orgId: scope.orgId,
              orgSlug: scope.orgSlug,
              userId: scope.userId,
              title: persisted.title,
              language: persisted.language ?? language,
              visibility: persisted.visibility ?? visibility,
              summaryTemplate: persisted.summaryTemplate ?? summaryTemplate,
              consentMethod: recoveredMethod,
              consentPolicy,
              projectId: persisted.projectId ?? null,
              partyId: persisted.partyId ?? null,
              agendaId: persisted.agendaId ?? null,
              pendingNotes: persisted.pendingNotes,
              startedAtMs: persisted.startedAtMs,
            });
            if (noteDraftRef.current.length === 0 && persisted.draftText.length > 0) {
              noteDraftRef.current = persisted.draftText;
              setNoteDraft(persisted.draftText);
            }
            setRecoveredOfflineNotes(null);
            setRecoveredCarryoverAccepted(false);
            setRehydratedFromOffline(true);
          }
          return;
        }

        // Real cold-crash recovery: JS memory & recorder reset to idle after OS process kill.
        // Surface persisted notes/draft for explicit Restore or Discard before a new recording can overwrite them.
        setRecoveryState({ scopeKey, status: 'ready' });
        if (persisted.pendingNotes.length > 0 || persisted.draftText.trim().length > 0) {
          setRecoveredOfflineNotes(persisted);
          setRecoveredCarryoverAccepted(false);
        } else {
          setRecoveredOfflineNotes(null);
          setRecoveredCarryoverAccepted(false);
        }
      })
      .catch(() => {
        if (
          mountedRef.current &&
          rehydrateReqSeqRef.current === reqSeq &&
          rehydratedKeyRef.current === attemptKey &&
          scopeKeyRef.current === scopeKey &&
          meetingRecordingQueueStore.epoch() === expectedQueueEpoch
        ) {
          rehydratedKeyRef.current = '';
          setRecoveryState({ scopeKey, status: 'error' });
        }
      });
  }, [
    scope,
    scopeKey,
    activeRecording,
    activeMetaHere,
    isActiveRecording,
    offlineNotesStore,
    activeStore,
    consentPolicy,
    language,
    visibility,
    summaryTemplate,
    recoveryRetryNonce,
  ]);
  const pendingNotes = activeMetaHere?.pendingNotes ?? [];
  const notesPoints = countNotesBodyPoints(pendingNotes);
  const currentNoteTimestamp = formatNoteTimestamp(elapsedSecondsFromDurationMs(recorderStatus.durationMs));
  const retryableFailedCount = selectRetryableFailedIds(items).length;
  const showRetryAllFailed = shouldShowRetryAllFailed(items);
  const hasBusyQueueItem = Object.keys(queueLocks).length > 0;
  const sanitizedNoteDraft = sanitizeNoteDraft(noteDraft);
  const activeWrapupRecording = useMemo(() => {
    if (!wrapupRecording || role === 'viewer') return null;
    return items.find((item) => item.id === wrapupRecording.id) ?? wrapupRecording;
  }, [wrapupRecording, items, role]);

  function handleRetryRecoveryLoad() {
    if (busyAction !== null || actionLockRef.current || startLockRef.current) return;
    rehydratedKeyRef.current = '';
    setFeedback(null);
    setRecoveryState({ scopeKey, status: 'pending' });
    setRecoveryRetryNonce((n) => n + 1);
  }

  function handleRestoreRecoveredNotes() {
    if (!recoveredOfflineNotes || busyAction !== null || actionLockRef.current || startLockRef.current) {
      return;
    }
    if (!titleDirtyRef.current && recoveredOfflineNotes.title.length > 0) {
      setTitle(recoveredOfflineNotes.title);
    }
    if (recoveredOfflineNotes.language) {
      setLanguage(recoveredOfflineNotes.language);
    }
    if (recoveredOfflineNotes.visibility) {
      setVisibility(recoveredOfflineNotes.visibility);
    }
    if (recoveredOfflineNotes.summaryTemplate) {
      setSummaryTemplate(recoveredOfflineNotes.summaryTemplate);
    }
    if (recoveredOfflineNotes.projectId !== undefined) {
      setSelectedProjectId(recoveredOfflineNotes.projectId);
    }
    if (recoveredOfflineNotes.partyId !== undefined) {
      setSelectedPartyId(recoveredOfflineNotes.partyId);
    }
    if (recoveredOfflineNotes.agendaId !== undefined) {
      setPendingAgendaId(recoveredOfflineNotes.agendaId);
    }
    if (
      recoveredOfflineNotes.consentMethod &&
      consentMethodAllowedForPolicy(consentPolicy, recoveredOfflineNotes.consentMethod)
    ) {
      setConsentMethod(recoveredOfflineNotes.consentMethod);
    }
    setRecoveredCarryoverAccepted(true);
    setFeedback(null);
  }

  function handleDiscardRecoveredNotes() {
    if (busyAction !== null || actionLockRef.current || startLockRef.current) return;
    setRecoveredOfflineNotes(null);
    setRecoveredCarryoverAccepted(false);
    setFeedback(null);
    wipeOfflineLiveNotes();
  }

  function handleBack() {
    if (
      isActiveRecording ||
      busyAction !== null ||
      actionLockRef.current ||
      startLockRef.current ||
      backLockRef.current ||
      openMeetingLockRef.current
    ) {
      return;
    }
    backLockRef.current = true;
    try {
      onBack();
    } catch {
      backLockRef.current = false;
    }
  }

  function handleOpenMeeting(meetingId: string) {
    if (
      !onOpenMeeting ||
      !meetingId.trim() ||
      openMeetingLockRef.current ||
      backLockRef.current ||
      isActiveRecording ||
      activeMetaHere !== null ||
      busyAction !== null ||
      actionLockRef.current ||
      startLockRef.current
    ) {
      return;
    }
    openMeetingLockRef.current = true;
    try {
      onOpenMeeting(meetingId);
    } catch {
      openMeetingLockRef.current = false;
    }
  }

  function handleAddBookmark() {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !activeMetaHere) return;
    const box: { outcome: ReturnType<typeof appendPendingRecordingNote> | null } = { outcome: null };
    activeStore.update((current) => {
      if (!recordingBelongsTo(current, scopeIdentityRef.current)) return current;
      const next = appendPendingRecordingNote(current.pendingNotes ?? [], {
        durationMs: recorderStatus.durationMs,
      });
      box.outcome = next;
      if (!next.ok) return current;
      return { ...current, pendingNotes: next.notes };
    });
    if (box.outcome && !box.outcome.ok && box.outcome.reason === 'too_long') {
      setMomentFeedback(null);
      setNoteError(t('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) }));
      return;
    }
    if (box.outcome?.ok) {
      localNotesMutationSeqRef.current += 1;
      notesHydratedOrMutatedRef.current = true;
      setLastRemovedNote(null);
      setMomentFeedback(null);
      setNoteError(null);
      persistLiveNotesNow(activeStore.get(), noteDraftRef.current);
    }
  }

  function handleAddMomentBookmark(tag: MobileMomentTag) {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !activeMetaHere) return;
    const draftSnapshot = noteDraftRef.current;
    const strippedDraft = stripLeadingLiveMomentTags(draftSnapshot);
    const box: { outcome: ReturnType<typeof appendPendingMomentNote> | null } = { outcome: null };
    activeStore.update((current) => {
      if (!recordingBelongsTo(current, scopeIdentityRef.current)) return current;
      const next = appendPendingMomentNote(current.pendingNotes ?? [], {
        durationMs: recorderStatus.durationMs,
        tag,
        locale,
        draftText: strippedDraft,
      });
      box.outcome = next;
      if (!next.ok) return current;
      return { ...current, pendingNotes: next.notes };
    });
    if (box.outcome && !box.outcome.ok) {
      if (box.outcome.reason === 'too_long') {
        setMomentFeedback(null);
        setNoteError(t('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) }));
      }
      return;
    }
    if (box.outcome?.ok) {
      localNotesMutationSeqRef.current += 1;
      notesHydratedOrMutatedRef.current = true;
      if (box.outcome.includedDraft || sanitizeNoteDraft(draftSnapshot).length > 0) {
        draftUserEditedRef.current = true;
        draftHydratedRef.current = true;
        noteDraftRef.current = '';
        setNoteDraft('');
      }
      setLastRemovedNote(null);
      setNoteError(null);
      const stamp = formatNoteTimestamp(box.outcome.note.elapsedSeconds);
      setMomentFeedback(
        t('meetings.record.momentSaved', {
          time: stamp,
          tag: t(momentTagLabelKey(tag)),
        }),
      );
      void persistLiveNotesNow(activeStore.get(), noteDraftRef.current);
    }
  }

  function handleAddExtraMomentBookmark(tag: ExtraLiveMomentTag) {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !activeMetaHere) return;
    const draftSnapshot = noteDraftRef.current;
    const box: { outcome: ReturnType<typeof appendLiveMomentNote> | null } = { outcome: null };
    activeStore.update((current) => {
      if (!recordingBelongsTo(current, scopeIdentityRef.current)) return current;
      const next = appendLiveMomentNote(current.pendingNotes ?? [], {
        durationMs: recorderStatus.durationMs,
        tag,
        locale,
        draftText: draftSnapshot,
      });
      box.outcome = next;
      if (!next.ok) return current;
      return { ...current, pendingNotes: next.notes };
    });
    if (box.outcome && !box.outcome.ok) {
      if (box.outcome.reason === 'too_long') {
        setMomentFeedback(null);
        setNoteError(t('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) }));
      }
      return;
    }
    if (box.outcome?.ok) {
      localNotesMutationSeqRef.current += 1;
      notesHydratedOrMutatedRef.current = true;
      if (box.outcome.includedDraft) {
        draftUserEditedRef.current = true;
        draftHydratedRef.current = true;
        noteDraftRef.current = '';
        setNoteDraft('');
      }
      setLastRemovedNote(null);
      setNoteError(null);
      const stamp = formatNoteTimestamp(box.outcome.note.elapsedSeconds);
      setMomentFeedback(
        liveNotesText(locale, 'momentSaved', {
          time: stamp,
          tag: liveMomentTagLabel(tag, locale),
        }),
      );
      void persistLiveNotesNow(activeStore.get(), noteDraftRef.current);
    }
  }

  function handleSelectSmeTemplate(
    templateId: SmeQuickTemplateId,
    builtInTemplate: BuiltInSummaryTemplate,
  ) {
    setSelectedSmeTemplateId(templateId);
    setSummaryTemplate(builtInTemplate);
    setSmeScaffoldFeedback(null);
  }

  function handleInsertSmeTemplateScaffold(templateId: SmeQuickTemplateId) {
    const tpl = getSmeQuickTemplate(templateId);
    setSelectedSmeTemplateId(templateId);
    setSummaryTemplate(tpl.builtInTemplate);
    const outcome = buildSmeTemplateNoteScaffold({
      existingDraft: preStartScaffoldDraftRef.current,
      templateId,
      locale,
      maxChars: NOTES_APPEND_TEXT_MAX,
    });
    const label = smeQuickTemplateLabel(tpl, locale);
    if (outcome.alreadyPresent) {
      setSmeScaffoldFeedback({
        tone: 'info',
        text:
          locale === 'en'
            ? `Note scaffold "${label}" is already in your draft.`
            : `Khung ghi chú "${label}" đã có sẵn trong bản nháp.`,
      });
      return;
    }
    if (outcome.limitReached) {
      setSmeScaffoldFeedback({
        tone: 'warn',
        text:
          locale === 'en'
            ? `Draft notes reached the ${NOTES_APPEND_TEXT_MAX}-character limit.`
            : `Bản nháp ghi chú đã gần đủ ${NOTES_APPEND_TEXT_MAX} ký tự, không thể chèn thêm.`,
      });
      return;
    }
    preStartScaffoldDraftRef.current = outcome.draft;
    setPreStartScaffoldDraft(outcome.draft);
    setSmeScaffoldFeedback({
      tone: outcome.truncated ? 'warn' : 'info',
      text:
        locale === 'en'
          ? `Prepared "${label}" multi-line note checklist for recording.`
          : `Đã chuẩn bị khung ghi chú "${label}" (hiển thị dạng danh sách gợi ý khi ghi âm).`,
    });
  }

  function handleChangeNoteDraft(nextDraft: string) {
    localNotesMutationSeqRef.current += 1;
    draftUserEditedRef.current = true;
    draftHydratedRef.current = true;
    noteDraftRef.current = nextDraft;
    setNoteDraft(nextDraft);
    scheduleDraftPersist(nextDraft);
  }

  function handleApplyDraftHelper(kind: ScratchpadHelperKind) {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !activeMetaHere) return;
    const outcome = applyScratchpadHelperWithStatus(
      noteDraftRef.current,
      kind,
      recorderStatus.durationMs,
    );
    if (outcome.overflowed) {
      setNoteError(liveNotesText(locale, 'helper.limitReached', { max: String(NOTES_APPEND_TEXT_MAX) }));
      return;
    }
    localNotesMutationSeqRef.current += 1;
    draftUserEditedRef.current = true;
    draftHydratedRef.current = true;
    noteDraftRef.current = outcome.draft;
    setNoteDraft(outcome.draft);
    setNoteError(null);
    scheduleDraftPersist(outcome.draft);
  }

  function handleRemovePendingNote(index: number) {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !activeMetaHere) return;
    const box: { outcome: ReturnType<typeof removePendingNoteAt> | null } = { outcome: null };
    activeStore.update((current) => {
      if (!recordingBelongsTo(current, scopeIdentityRef.current)) return current;
      const next = removePendingNoteAt(current.pendingNotes ?? [], index, Date.now());
      box.outcome = next;
      if (!next.ok) return current;
      return { ...current, pendingNotes: next.notes };
    });
    if (box.outcome?.ok) {
      localNotesMutationSeqRef.current += 1;
      notesHydratedOrMutatedRef.current = true;
      setLastRemovedNote(box.outcome.removed);
      setMomentFeedback(null);
      setNoteError(null);
      persistLiveNotesNow(activeStore.get(), noteDraftRef.current);
    }
  }

  function handleUndoRemovePendingNote() {
    if (
      busyAction !== null ||
      actionLockRef.current ||
      startLockRef.current ||
      !activeMetaHere ||
      !lastRemovedNote
    ) {
      return;
    }
    const targetRemoved = lastRemovedNote;
    const box: { outcome: ReturnType<typeof restoreRemovedPendingNote> | null } = { outcome: null };
    activeStore.update((current) => {
      if (!recordingBelongsTo(current, scopeIdentityRef.current)) return current;
      const next = restoreRemovedPendingNote(current.pendingNotes ?? [], targetRemoved);
      box.outcome = next;
      if (!next.ok) return current;
      return { ...current, pendingNotes: next.notes };
    });
    if (box.outcome && !box.outcome.ok) {
      if (box.outcome.reason === 'too_long') {
        setMomentFeedback(null);
        setNoteError(t('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) }));
      }
      return;
    }
    if (box.outcome?.ok) {
      localNotesMutationSeqRef.current += 1;
      notesHydratedOrMutatedRef.current = true;
      setLastRemovedNote(null);
      setNoteError(null);
      setMomentFeedback(
        liveNotesText(locale, 'restoredNotice', {
          time: formatNoteTimestamp(targetRemoved.note.elapsedSeconds),
        }),
      );
      persistLiveNotesNow(activeStore.get(), noteDraftRef.current);
    }
  }

  function handleAddQuickNote() {
    if (busyAction !== null || actionLockRef.current || startLockRef.current || !activeMetaHere) return;
    const cleanedDraft = sanitizeNoteDraft(noteDraftRef.current);
    if (cleanedDraft.length === 0) return;
    const box: { outcome: ReturnType<typeof appendPendingRecordingNote> | null } = { outcome: null };
    activeStore.update((current) => {
      if (!recordingBelongsTo(current, scopeIdentityRef.current)) return current;
      const next = appendPendingRecordingNote(current.pendingNotes ?? [], {
        durationMs: recorderStatus.durationMs,
        text: cleanedDraft,
      });
      box.outcome = next;
      if (!next.ok) return current;
      return { ...current, pendingNotes: next.notes };
    });
    if (box.outcome && !box.outcome.ok) {
      if (box.outcome.reason === 'too_long') {
        setMomentFeedback(null);
        setNoteError(t('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) }));
      }
      return;
    }
    if (box.outcome?.ok) {
      localNotesMutationSeqRef.current += 1;
      notesHydratedOrMutatedRef.current = true;
      draftUserEditedRef.current = true;
      draftHydratedRef.current = true;
      noteDraftRef.current = '';
      setNoteDraft('');
      setLastRemovedNote(null);
      setMomentFeedback(null);
      setNoteError(null);
      void persistLiveNotesNow(activeStore.get(), '', { preserveExistingDraftIfEmpty: false });
    }
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
    >
      <View style={styles.row}>
        <SecondaryButton
          label={t('meetings.record.back')}
          accessibilityLabel={t('meetings.record.back')}
          disabled={isActiveRecording || busyAction !== null}
          onPress={handleBack}
        />
      </View>

      <Title>{t('meetings.record.title')}</Title>

      <Banner tone="info">
        <Body tone="muted">{t('meetings.record.inPersonDisclosure')}</Body>
      </Banner>

      {isReadOnly ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.record.offlineBanner')}</Body>
          </Banner>
        </View>
      ) : null}

      {recorderAvailable === false ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.record.unavailableBanner')}</Body>
          </Banner>
        </View>
      ) : null}

      {!isActiveRecording && !queueHasRoom ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.record.error.queueFull', { max: String(MAX_RECORDING_QUEUE_ITEMS) })}</Body>
          </Banner>
        </View>
      ) : null}

      {!isActiveRecording && !scope ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="info">
            <Body tone="muted">{t('meetings.record.scopeSyncing')}</Body>
          </Banner>
        </View>
      ) : null}

      {!isActiveRecording && isPolicyPending ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="info">
            <Body tone="muted">{t('meetings.record.policyLoading')}</Body>
          </Banner>
        </View>
      ) : null}

      {feedback ? (
        <View
          accessibilityLiveRegion={feedback.tone === 'danger' ? 'assertive' : 'polite'}
          {...(feedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
        >
          <Banner tone={feedback.tone}>
            <Body tone={feedback.tone === 'danger' ? 'danger' : feedback.tone === 'warn' ? 'warning' : 'normal'}>
              {feedback.text}
            </Body>
          </Banner>
        </View>
      ) : null}

      {heldRecording ? (
        <View style={[styles.card, { borderColor: palette.danger, backgroundColor: palette.surface }]}>
          <SectionHeading>{t('meetings.record.held.heading')}</SectionHeading>
          <Body tone="danger">
            {heldHere
              ? t(heldHere.reason === 'queue_full' ? 'meetings.record.held.queueFull' : 'meetings.record.held.session')
              : t('meetings.record.held.otherOrg')}
          </Body>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {formatHeldRecordingMetaLine({
              belongsToActiveScope: heldHere !== null,
              title: heldHere ? heldHere.meta.title : '',
              sizeLabel: formatFileSize(heldRecording.asset.sizeBytes),
            })}
          </Text>
          {confirmingDiscard ? <Body tone="warning">{t('meetings.record.held.discardConfirm')}</Body> : null}
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={t('meetings.record.held.saveButton')}
              accessibilityLabel={t('meetings.record.held.saveButton')}
              busy={busyAction === 'stopping'}
              disabled={busyAction !== null || heldHere === null || !scope}
              onPress={() => void handleSaveHeld()}
            />
            <SecondaryButton
              label={t('meetings.record.held.discardButton')}
              accessibilityLabel={
                confirmingDiscard
                  ? t('meetings.record.held.discardConfirm')
                  : t('meetings.record.held.discardButton')
              }
              busy={busyAction === 'discarding'}
              disabled={busyAction !== null}
              onPress={() => void handleDiscardHeld()}
            />
          </View>
        </View>
      ) : null}

      {isActiveRecording ? (
        <View style={[styles.card, { borderColor: palette.primary, backgroundColor: palette.surface }]}>
          <View style={styles.row}>
            <SectionHeading>{t('meetings.record.activeHeading')}</SectionHeading>
            <Badge
              label={
                recorderStatus.state === 'paused'
                  ? t('meetings.record.pausedBadge')
                  : t('meetings.record.recordingBadge')
              }
              tone={recorderStatus.state === 'paused' ? 'warn' : 'danger'}
            />
          </View>

          <Text
            style={{ fontSize: 36, fontWeight: '700', color: palette.text, fontVariant: ['tabular-nums'] }}
          >
            {formatRecordingClock(recorderStatus.durationMs)}
          </Text>

          <Body tone="muted">{t('meetings.record.lockScreenHint')}</Body>

          {activeSmeScaffoldSections.length > 0 ? (
            <View
              testID="live-sme-scaffold-card"
              style={{
                borderWidth: 1,
                borderColor: palette.border,
                borderRadius: 12,
                padding: 12,
                backgroundColor: palette.background,
                gap: 8,
              }}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {locale === 'en'
                    ? 'SME Note Checklist (tap a cue to fill)'
                    : 'Khung ghi chú nhanh (chạm mục để điền)'}
                </Text>
                <Pressable
                  testID="live-sme-scaffold-dismiss"
                  accessibilityRole="button"
                  accessibilityLabel={
                    locale === 'en'
                      ? 'Dismiss SME note checklist'
                      : 'Ẩn khung ghi chú nhanh'
                  }
                  onPress={() => {
                    activeSmeScaffoldByStore.delete(activeStore);
                    setActiveSmeScaffoldDraft('');
                  }}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: palette.border,
                    backgroundColor: palette.surface,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {locale === 'en' ? 'Hide' : 'Ẩn khung'}
                  </Text>
                </Pressable>
              </View>

              {activeSmeScaffoldSections.map((section, sIdx) => (
                <View key={`${section.heading}-${sIdx}`} style={{ gap: 6 }}>
                  {section.heading ? (
                    <Text style={[styles.meta, { color: palette.primary, fontWeight: '700' }]}>
                      {section.heading}
                    </Text>
                  ) : null}
                  {section.cues.map((cue, cIdx) => (
                    <Pressable
                      key={`${sIdx}-${cIdx}`}
                      testID={`live-sme-scaffold-cue-${sIdx}-${cIdx}`}
                      accessibilityRole="button"
                      accessibilityLabel={
                        locale === 'en'
                          ? `Prefill note cue: ${cue}`
                          : `Điền gợi ý vào ô ghi chú: ${cue}`
                      }
                      disabled={busyAction !== null || !activeMetaHere}
                      onPress={() =>
                        handleChangeNoteDraft(
                          prefillCueIntoNoteDraft(
                            noteDraftRef.current,
                            cue,
                            NOTES_APPEND_TEXT_MAX,
                          ),
                        )
                      }
                      style={{
                        minHeight: 48,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 14, color: palette.text }}>
                        {`- ${cue}`}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ))}
            </View>
          ) : null}

          {renderLiveRecordingNotesPanel({
            palette,
            locale,
            notesHeading: t('meetings.record.notesHeading'),
            currentTimestamp: currentNoteTimestamp,
            pendingNotes,
            noteDraft,
            sanitizedDraftLength: sanitizedNoteDraft.length,
            momentTags: MOBILE_MOMENT_TAGS,
            momentTagLabel: (tag) => t(momentTagLabelKey(tag)),
            momentTagA11y: (tagLabel, time) =>
              t('meetings.record.momentTagA11y', { tag: tagLabel, time }),
            bookmarkButtonLabel: t('meetings.record.bookmarkButton', { time: currentNoteTimestamp }),
            bookmarkButtonA11y: t('meetings.record.bookmarkA11y', { time: currentNoteTimestamp }),
            quickNoteLabel: t('meetings.record.quickNoteLabel'),
            quickNotePlaceholder: t('meetings.record.quickNotePlaceholder'),
            addNoteButtonLabel: t('meetings.record.addNoteButton'),
            notesCounterText: t('meetings.record.notesCounter', {
              count: String(pendingNotes.length),
              points: String(notesPoints),
              max: String(NOTES_BODY_MAX),
            }),
            momentFeedback,
            noteError,
            rehydratedFromOffline,
            offlineSaveError,
            activeFilter: liveNotesFilter,
            lastRemovedNote,
            controlsDisabled: busyAction !== null || !activeMetaHere,
            bookmarkDisabled: busyAction !== null,
            onAddMomentBookmark: handleAddMomentBookmark,
            onAddExtraMomentBookmark: handleAddExtraMomentBookmark,
            onAddBookmark: handleAddBookmark,
            onApplyDraftHelper: handleApplyDraftHelper,
            onChangeNoteDraft: handleChangeNoteDraft,
            onAddQuickNote: handleAddQuickNote,
            onChangeFilter: setLiveNotesFilter,
            onRemoveNoteAt: handleRemovePendingNote,
            onUndoRemoveNote: handleUndoRemovePendingNote,
          })}

          <View style={styles.actionsRow}>
            <SecondaryButton
              label={
                recorderStatus.state === 'paused'
                  ? t('meetings.record.resumeButton')
                  : t('meetings.record.pauseButton')
              }
              busy={busyAction === 'pausing'}
              disabled={busyAction !== null}
              onPress={() => void handlePauseResume()}
            />
            <PrimaryButton
              label={busyAction === 'stopping' ? t('meetings.record.stopping') : t('meetings.record.stopButton')}
              busy={busyAction === 'stopping'}
              disabled={busyAction !== null}
              onPress={() => void handleStopAndSave()}
            />
          </View>
        </View>
      ) : (
        <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          <SectionHeading>{t('meetings.record.setupHeading')}</SectionHeading>

          {scope !== null &&
          heldRecording === null &&
          recoveryState.scopeKey === scopeKey &&
          recoveryState.status === 'error' ? (
            <View
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              style={{
                gap: 8,
                borderWidth: 1,
                borderColor: palette.warning,
                borderRadius: 10,
                backgroundColor: palette.warningBg,
                padding: 12,
              }}
            >
              <Text style={[styles.meta, { color: palette.warning, fontWeight: '600' }]}>
                {liveNotesText(locale, 'recovery.loadError')}
              </Text>
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={liveNotesText(locale, 'recovery.retryButtonA11y')}
                  disabled={busyAction !== null}
                  onPress={handleRetryRecoveryLoad}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: palette.primary,
                    backgroundColor: palette.background,
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                    {liveNotesText(locale, 'recovery.retryButton')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {recoveredOfflineNotes && heldRecording === null ? (
            <View
              accessibilityLiveRegion="polite"
              style={{
                gap: 8,
                borderWidth: 1,
                borderColor: recoveredCarryoverAccepted ? palette.success : palette.warning,
                borderRadius: 10,
                backgroundColor: palette.background,
                padding: 12,
              }}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {liveNotesText(locale, 'recovery.heading')}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {recoveredOfflineNotes.pendingNotes.length > 0
                  ? liveNotesText(locale, 'recovery.summary', {
                      title: recoveredOfflineNotes.title || t('meetings.record.title'),
                      count: String(recoveredOfflineNotes.pendingNotes.length),
                    })
                  : liveNotesText(locale, 'recovery.draftSummary', {
                      title: recoveredOfflineNotes.title || t('meetings.record.title'),
                    })}
              </Text>
              {recoveredCarryoverAccepted ? (
                <Text style={[styles.meta, { color: palette.success, fontWeight: '600' }]}>
                  {liveNotesText(locale, 'recovery.attachedNotice')}
                </Text>
              ) : null}
              <View style={styles.actionsRow}>
                {!recoveredCarryoverAccepted ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={liveNotesText(locale, 'recovery.restoreButtonA11y', {
                      count: String(recoveredOfflineNotes.pendingNotes.length),
                    })}
                    disabled={busyAction !== null}
                    onPress={handleRestoreRecoveredNotes}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: palette.primary,
                      backgroundColor: palette.primary,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primaryText }}>
                      {liveNotesText(locale, 'recovery.restoreButton')}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={liveNotesText(locale, 'recovery.discardButtonA11y')}
                  disabled={busyAction !== null}
                  onPress={handleDiscardRecoveredNotes}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ fontSize: 14, fontWeight: '600', color: palette.danger }}>
                    {liveNotesText(locale, 'recovery.discardButton')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {pendingAgendaId ? (
            <View style={{ gap: 6 }}>
              <View accessibilityLiveRegion="polite">
                <Banner tone="info">
                  <Body tone="muted">{t('meetings.record.linkedAgendaBanner')}</Body>
                </Banner>
              </View>
              {activeMetaHere === null && busyAction === null ? (
                <LinkButton
                  label={t('meetings.record.unlinkAgendaButton')}
                  onPress={() => setPendingAgendaId(null)}
                />
              ) : null}
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.record.meetingTitleLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('meetings.record.meetingTitleLabel')}
              value={title}
              onChangeText={(nextTitle) => {
                titleDirtyRef.current = true;
                setTitle(nextTitle);
              }}
              maxLength={MEETING_TITLE_MAX}
              placeholder={t('meetings.record.meetingTitlePlaceholder')}
              placeholderTextColor={palette.muted}
              style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.record.languageLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {(['vi', 'en'] as const).map((lang) => {
                const selected = language === lang;
                return (
                  <Pressable
                    key={lang}
                    accessibilityRole="button"
                    accessibilityLabel={t(`meetings.record.language.${lang}`)}
                    accessibilityState={{ selected }}
                    onPress={() => setLanguage(lang)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: selected ? palette.primary : palette.border,
                      backgroundColor: selected ? palette.primary : palette.background,
                      paddingHorizontal: 14,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '600', color: selected ? palette.primaryText : palette.text }}>
                      {t(`meetings.record.language.${lang}`)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.record.visibilityLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {(['attendees', 'org'] as const).map((vis) => {
                const selected = visibility === vis;
                return (
                  <Pressable
                    key={vis}
                    accessibilityRole="button"
                    accessibilityLabel={t(meetingVisibilityLabelKey(vis))}
                    accessibilityState={{ selected }}
                    onPress={() => setVisibility(vis)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: selected ? palette.primary : palette.border,
                      backgroundColor: selected ? palette.primary : palette.background,
                      paddingHorizontal: 14,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '600', color: selected ? palette.primaryText : palette.text }}>
                      {t(meetingVisibilityLabelKey(vis))}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.record.templateLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {MEETING_SUMMARY_TEMPLATES.map((tpl) => {
                const label = t(summaryTemplateLabelKey(tpl));
                return (
                  <ChoiceChip
                    key={tpl}
                    label={label}
                    accessibilityLabel={`${t('meetings.record.templateLabel')}: ${label}`}
                    selected={summaryTemplate === tpl}
                    onPress={() => {
                      setSummaryTemplate(tpl);
                      setSelectedSmeTemplateId(null);
                      setSmeScaffoldFeedback(null);
                    }}
                  />
                );
              })}
            </View>
          </View>

          <MobileSmeTemplatePickerCard
            title={title}
            projectName={effectiveProjectName}
            customerName={effectivePartyName}
            hasProject={effectiveProjectId !== null}
            hasCustomer={effectivePartyId !== null}
            selectedTemplateId={selectedSmeTemplateId}
            activeBuiltInTemplate={summaryTemplate}
            noteDraftLength={countCodePoints(preStartScaffoldDraft)}
            maxDraftChars={NOTES_APPEND_TEXT_MAX}
            locale={locale}
            disabled={busyAction !== null}
            scaffoldFeedback={smeScaffoldFeedback}
            onSelectTemplate={handleSelectSmeTemplate}
            onInsertScaffold={handleInsertSmeTemplateScaffold}
          />

          <LinkTargetPicker
            label={t('meetings.record.projectPickerLabel')}
            options={projectTargets}
            selectedId={effectiveProjectId}
            onSelect={setSelectedProjectId}
          />

          <LinkTargetPicker
            label={t('meetings.record.partyPickerLabel')}
            options={partyTargets}
            selectedId={effectivePartyId}
            onSelect={setSelectedPartyId}
          />

          {pendingAgendaId || effectivePartyId ? (
            <PreRecordBriefCard
              key={`pre-record-brief:${serverUrl}:${orgSlug}:${userId ?? ''}:${pendingAgendaId ?? ''}:${effectivePartyId ?? ''}`}
              agendaId={pendingAgendaId}
              partyId={effectivePartyId}
              partyName={effectivePartyName}
              meetingTitle={title}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              locale={locale}
              isReadOnly={isReadOnly}
              onScopeRevoked={onScopeRevoked}
            />
          ) : null}

          {showConsentBox ? (
            <View style={{ gap: 10 }}>
              <SectionHeading>{t('meetings.record.consentHeading')}</SectionHeading>

              <Banner tone="info">
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.record.noticeLabel')}
                </Text>
                <Body>{RECORDING_NOTICE_TEXT[language]}</Body>
              </Banner>

              <View accessibilityLiveRegion="polite">
                <Banner tone="warn">
                  <Body tone="warning">{t('meetings.record.strictPolicyNote')}</Body>
                </Banner>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.record.consentMethodLabel')}
                </Text>
                <View style={{ gap: 8 }}>
                  {allowedMethods.map((method) => {
                    const selected = consentMethod === method;
                    const label = t(consentMethodLabelKey(method));
                    return (
                      <Pressable
                        key={method}
                        accessibilityRole="button"
                        accessibilityLabel={label}
                        accessibilityState={{ selected }}
                        onPress={() => setConsentMethod(method)}
                        style={{
                          minHeight: 48,
                          borderRadius: 10,
                          borderWidth: 1,
                          borderColor: selected ? palette.primary : palette.border,
                          backgroundColor: selected ? palette.primary : palette.background,
                          paddingHorizontal: 14,
                          justifyContent: 'center',
                        }}
                      >
                        <Text style={{ fontSize: 15, fontWeight: '600', color: selected ? palette.primaryText : palette.text }}>
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <CheckboxRow
                label={t('meetings.record.consentConfirmCheckbox')}
                checked={consentConfirmed}
                onToggle={() => setConsentConfirmed((prev) => !prev)}
              />
            </View>
          ) : null}

          <PrimaryButton
            label={busyAction === 'starting' ? t('meetings.record.starting') : t('meetings.record.startButton')}
            busy={busyAction === 'starting'}
            disabled={
              !consentCheck.ok ||
              recorderAvailable !== true ||
              busyAction !== null ||
              !scope ||
              heldRecording !== null ||
              recoveryState.scopeKey !== scopeKey ||
              recoveryState.status !== 'ready' ||
              (recoveredOfflineNotes !== null && !recoveredCarryoverAccepted) ||
              !queueHasRoom ||
              isPolicyPending
            }
            onPress={() => void handleStartRecording()}
          />
        </View>
      )}

      <View style={{ gap: 10 }}>
        <View style={styles.row}>
          <SectionHeading>
            {t('meetings.record.queueHeading', { count: String(items.length) })}
          </SectionHeading>
          <View style={styles.actionsRow}>
            {showRetryAllFailed && scope && !isReadOnly ? (
              <SecondaryButton
                label={t('meetings.record.retryAllFailed', { count: String(retryableFailedCount) })}
                accessibilityLabel={t('meetings.record.retryAllFailedA11y', { count: String(retryableFailedCount) })}
                busy={retryingAllFailed}
                disabled={retryingAllFailed || clearingCompleted || hasBusyQueueItem}
                onPress={() => void handleRetryAllFailed()}
              />
            ) : null}
            {items.some((i) => i.status === 'uploaded') && scope ? (
              <SecondaryButton
                label={t('meetings.record.clearCompleted')}
                accessibilityLabel={t('meetings.record.clearCompleted')}
                busy={clearingCompleted}
                disabled={retryingAllFailed || clearingCompleted || hasBusyQueueItem}
                onPress={() => void handleClearCompleted()}
              />
            ) : null}
          </View>
        </View>

        {loadingQueue ? (
          <ActivityIndicator accessibilityLabel={t('home.loading')} />
        ) : items.length === 0 ? (
          <Body tone="muted">{t('meetings.record.queueEmpty')}</Body>
        ) : (
          items.map((item) => {
            const badge = queueStatusBadge(item);
            const errText = queueErrorText(item);
            const daysLeft = expiryEpoch === null ? null : failedRecordingDaysLeft(item, Date.now(), expiryEpoch);
            const pendingNotesCount = item.pendingNotes?.length ?? 0;
            const templateLabel = t(summaryTemplateLabelKey(normalizeSummaryTemplate(item.summaryTemplate)));
            const itemBusyAction = queueLocks[item.id] ?? null;
            const itemBusy = itemBusyAction !== null;
            const isConfirmingItemDiscard = confirmingQueueDiscardId === item.id;
            const openableMeetingId = onOpenMeeting ? resolveOpenableUploadedMeetingId(item) : null;
            const metaLine = [
              templateLabel,
              formatFileSize(item.sizeBytes),
              item.lengthSeconds ? formatRecordingClock(item.lengthSeconds * 1000) : null,
              pendingNotesCount > 0 ? t('meetings.record.queuedNotesCount', { count: String(pendingNotesCount) }) : null,
              formatDateTimeShort(item.createdAt, locale),
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <View
                key={item.id}
                style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{item.title}</Text>
                  <View style={styles.actionsRow}>
                    {wrapupStatesById[item.id]?.status === 'completed' ? (
                      <Badge
                        label={locale === 'en' ? 'Wrapped up' : 'Đã chốt việc'}
                        tone="success"
                      />
                    ) : null}
                    <Badge label={badge.label} tone={badge.tone} />
                  </View>
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>{metaLine}</Text>

                {errText ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                    <Banner tone="danger">
                      <Body tone="danger">{errText}</Body>
                    </Banner>
                  </View>
                ) : null}

                {item.status === 'uploaded' && item.agendaLinkFailed ? (
                  <View accessibilityLiveRegion="polite">
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.record.agendaLinkSkipped')}</Body>
                    </Banner>
                  </View>
                ) : null}

                {daysLeft !== null ? <Body tone="muted">{t('meetings.record.failedExpires', { days: String(daysLeft) })}</Body> : null}

                {role !== 'viewer' && scope && !isActiveRecording ? (
                  <View style={styles.actionsRow}>
                    <Pressable
                      testID={`queue-wrapup-button-${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={
                        locale === 'en'
                          ? `Open 30-second wrap-up for ${item.title}`
                          : `Mở chốt việc 30 giây cho ${item.title}`
                      }
                      accessibilityState={{ disabled: busyAction !== null }}
                      disabled={busyAction !== null}
                      onPress={() => setWrapupRecording(item)}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.primary,
                        backgroundColor: palette.background,
                        paddingHorizontal: 14,
                        alignItems: 'center',
                        justifyContent: 'center',
                        opacity: busyAction !== null ? 0.55 : 1,
                      }}
                    >
                      <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                        {locale === 'en' ? '30s wrap-up' : 'Chốt việc 30s'}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {openableMeetingId && onOpenMeeting ? (
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.record.openMeetingButton')}
                      accessibilityLabel={t('meetings.record.openMeetingA11y', { title: item.title })}
                      disabled={isActiveRecording || activeMetaHere !== null || busyAction !== null}
                      onPress={() => handleOpenMeeting(openableMeetingId)}
                    />
                  </View>
                ) : null}

                {scope && item.status !== 'uploading' && item.status !== 'uploaded' ? (
                  <View style={{ gap: 8 }}>
                    {isConfirmingItemDiscard ? (
                      <Body tone="warning">{t('meetings.record.queueDiscardConfirm')}</Body>
                    ) : null}
                    <View style={styles.actionsRow}>
                      {item.status === 'failed' && item.retryable && !isReadOnly ? (
                        <SecondaryButton
                          label={t('meetings.record.retryButton')}
                          accessibilityLabel={t('meetings.record.retryItemA11y', { title: item.title })}
                          busy={itemBusyAction === 'retry'}
                          disabled={itemBusy || retryingAllFailed || clearingCompleted}
                          onPress={() => void handleRetryQueueItem(item.id)}
                        />
                      ) : null}
                      {isConfirmingItemDiscard ? (
                        <>
                          <DangerButton
                            label={t('meetings.record.confirmDiscardButton')}
                            accessibilityLabel={t('meetings.record.confirmDiscardItemA11y', { title: item.title })}
                            busy={itemBusyAction === 'discard'}
                            disabled={itemBusy || retryingAllFailed || clearingCompleted}
                            onPress={() => void handleConfirmDiscardQueueItem(item.id)}
                          />
                          <SecondaryButton
                            label={t('meetings.record.cancelDiscardButton')}
                            accessibilityLabel={t('meetings.record.cancelDiscardItemA11y', { title: item.title })}
                            disabled={itemBusy || retryingAllFailed || clearingCompleted}
                            onPress={() => setConfirmingQueueDiscardId((prev) => (prev === item.id ? null : prev))}
                          />
                        </>
                      ) : (
                        <SecondaryButton
                          label={t('meetings.record.discardButton')}
                          accessibilityLabel={t('meetings.record.discardItemA11y', { title: item.title })}
                          disabled={itemBusy || retryingAllFailed || clearingCompleted}
                          onPress={() => setConfirmingQueueDiscardId(item.id)}
                        />
                      )}
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>

      {activeWrapupRecording !== null && role !== 'viewer' ? (
        <PostRecordWrapupSheet
          key={`wrapup:${serverUrl}:${orgSlug}:${userId ?? ''}:${activeWrapupRecording.id}`}
          visible
          recording={activeWrapupRecording}
          serverUrl={serverUrl}
          orgId={resolvedOrgId}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          isReadOnly={isReadOnly}
          partyTargets={partyTargets}
          projectTargets={projectTargets}
          sharePort={resolvedSharePort}
          wrapupCache={resolvedWrapupCache}
          onWrapupStateChange={(recordingId, nextState) => {
            setWrapupStatesById((prev) => ({ ...prev, [recordingId]: nextState }));
          }}
          onQueueUpdated={() => {
            void refreshQueue();
          }}
          onClose={() => setWrapupRecording(null)}
        />
      ) : null}
    </ScrollView>
  );
}
