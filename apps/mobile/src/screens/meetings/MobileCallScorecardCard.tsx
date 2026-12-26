// SPDX-License-Identifier: AGPL-3.0-only
// Offline-Capable Sales/CS Call Quality Scorecard Card for Mobile MeetingDetailScreen
// (Initiative 4L-3, issue #13009).
// Mounted below SpeakingStyleCard for non-viewer users (role !== 'viewer').
// Computes a deterministic 0-100 score from already-loaded transcript, results, and links
// (ZERO extra network calls, 100% AI-off & offline-safe), supports interactive 5-point
// checklist overrides + private coaching note persisted offline-first in tenant-scoped
// scorecardOfflineCache (invalidated on transcriptSignature change after redaction and
// wiped on sign-out / org or user switch), clickable [mm:ss] jump via onJumpToSecond,
// and 1-tap scrubbed coaching summary copy/share via sharePort.

import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Pressable, Text, TextInput, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { meetingsCache, session } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type { MeetingResults, MeetingTranscriptSegment } from './model.ts';
import {
  getRegisteredScorecardOfflineCache,
  SCORECARD_CACHE_MAX_NOTE_LEN,
  type ScorecardOfflineCache,
} from './scorecard-offline-cache.ts';
import {
  computeCallScorecard,
  countCodePoints,
  formatCallScorecardShareText,
  SCORECARD_RUBRIC_IDS,
  scorecardRubricLabel,
  selectDefaultScorecardRubric,
  truncateCodePointsSafe,
  type ScorecardLinkInput,
  type ScorecardManualOverride,
  type ScorecardRubricId,
} from './sme-templates-scorecard-model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export interface MobileCallScorecardCardProps {
  meetingId: string;
  meetingTitle: string;
  summaryTemplate?: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  transcriptSegments: readonly MeetingTranscriptSegment[];
  results: MeetingResults | null;
  links?: readonly ScorecardLinkInput[] | null;
  transcriptSignature: string;
  transcriptLoading?: boolean;
  preserveOnTranscriptEdit?: boolean;
  transcriptEditRevision?: number;
  redactionRevision?: number;
  isReadOnly: boolean;
  resultsRestricted?: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  scorecardCache?: ScorecardOfflineCache | null;
  onJumpToSecond?: (seconds: number) => void;
}

function isSessionMatchingScope(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): boolean {
  if (!serverUrl.trim() || !orgSlug.trim() || !userId || !userId.trim()) return false;
  if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
    return true;
  }
  const st = session.state();
  const bound = session.boundUserId();
  return (
    st.status === 'active' &&
    st.serverUrl === serverUrl &&
    st.orgSlug === orgSlug &&
    typeof bound === 'string' &&
    bound.trim() === userId.trim()
  );
}

function readMeetingsEpoch(): number {
  return typeof meetingsCache?.epoch === 'function' ? meetingsCache.epoch() : 0;
}

export function MobileCallScorecardCard(props: MobileCallScorecardCardProps) {
  const {
    meetingId,
    meetingTitle,
    summaryTemplate = null,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    transcriptSegments,
    results,
    links = null,
    transcriptSignature,
    transcriptLoading = false,
    preserveOnTranscriptEdit = false,
    transcriptEditRevision = 0,
    redactionRevision = 0,
    isReadOnly,
    resultsRestricted = false,
    accessRevoked,
    sharePort,
    onJumpToSecond,
  } = props;

  const palette = usePalette();
  const isEn = locale === 'en';
  const activeCache =
    props.scorecardCache !== undefined
      ? props.scorecardCache
      : getRegisteredScorecardOfflineCache();

  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const eligible =
    role !== 'viewer' &&
    !accessRevoked &&
    !resultsRestricted &&
    meetingId.trim().length > 0 &&
    serverUrl.trim().length > 0 &&
    orgSlug.trim().length > 0 &&
    normalizedUserId.length > 0;

  const defaultRubric = useMemo(
    () =>
      selectDefaultScorecardRubric({
        meetingTitle,
        summaryTemplate,
        links,
      }),
    [meetingTitle, summaryTemplate, links],
  );

  const [selectedRubricId, setSelectedRubricId] = useState<ScorecardRubricId | null>(null);
  const [overrides, setOverrides] = useState<Record<string, ScorecardManualOverride>>({});
  const [coachingNote, setCoachingNote] = useState('');
  const [saveFeedback, setSaveFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);
  const [hydrated, setHydrated] = useState<boolean>(
    () => eligible && !transcriptLoading && !activeCache,
  );
  const [loadError, setLoadError] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [includeNoteInShare, setIncludeNoteInShare] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const currentScopeKey = `${serverUrl}\u001f${orgSlug}\u001f${normalizedUserId}\u001f${meetingId}\u001f${transcriptSignature}`;
  const tenantMeetingKey = `${serverUrl}\u001f${orgSlug}\u001f${normalizedUserId}\u001f${meetingId}`;
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(currentScopeKey);
  const tenantMeetingKeyRef = useRef(tenantMeetingKey);
  const prevSignatureRef = useRef<string>(transcriptSignature);
  const loadedSignatureRef = useRef<string | null>(null);
  const preserveOnTranscriptEditRef = useRef<boolean>(preserveOnTranscriptEdit);
  preserveOnTranscriptEditRef.current = preserveOnTranscriptEdit;
  const prevTranscriptEditRevRef = useRef<number>(transcriptEditRevision);
  const prevRedactionRevRef = useRef<number>(redactionRevision);
  const pendingEditRestampRef = useRef<boolean>(false);
  const editStartSigRef = useRef<string | null>(null);
  const editPreserveSnapshotRef = useRef<{
    rubricId: ScorecardRubricId | null;
    overrides: Record<string, ScorecardManualOverride>;
    coachingNote: string;
    fromSig: string;
  } | null>(null);
  const loadSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const shareSeqRef = useRef(0);
  const shareInFlightRef = useRef(false);
  const observedEpochRef = useRef(readMeetingsEpoch());
  const dirtyNoteRef = useRef(false);
  const dirtyMeetingsEpochRef = useRef<number>(readMeetingsEpoch());
  const dirtyCacheEpochRef = useRef<number>(activeCache?.epoch() ?? 0);
  const latestFlushRef = useRef<{
    eligible: boolean;
    transcriptLoading: boolean;
    activeCache: ScorecardOfflineCache | null;
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    normalizedUserId: string;
    meetingId: string;
    transcriptSignature: string;
    selectedRubricId: ScorecardRubricId | null;
    overrides: Record<string, ScorecardManualOverride>;
    coachingNote: string;
  }>({
    eligible,
    transcriptLoading,
    activeCache,
    serverUrl,
    orgSlug,
    userId,
    normalizedUserId,
    meetingId,
    transcriptSignature,
    selectedRubricId,
    overrides,
    coachingNote,
  });
  latestFlushRef.current = {
    eligible,
    transcriptLoading,
    activeCache,
    serverUrl,
    orgSlug,
    userId,
    normalizedUserId,
    meetingId,
    transcriptSignature,
    selectedRubricId,
    overrides,
    coachingNote,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      saveSeqRef.current += 1;
      shareSeqRef.current += 1;
      shareInFlightRef.current = false;
      if (dirtyNoteRef.current) {
        dirtyNoteRef.current = false;
        const snap = latestFlushRef.current;
        const capturedMeetingsEpoch = dirtyMeetingsEpochRef.current;
        const capturedCacheEpoch = dirtyCacheEpochRef.current;
        if (
          snap.eligible &&
          snap.activeCache &&
          readMeetingsEpoch() === capturedMeetingsEpoch &&
          snap.activeCache.epoch() === capturedCacheEpoch &&
          isSessionMatchingScope(snap.serverUrl, snap.orgSlug, snap.userId)
        ) {
          const effectiveSignature =
            snap.transcriptSignature && snap.transcriptSignature !== 'none'
              ? snap.transcriptSignature
              : (loadedSignatureRef.current ?? snap.transcriptSignature);
          void snap.activeCache
            .saveMeetingScorecard({
              serverUrl: snap.serverUrl,
              orgSlug: snap.orgSlug,
              userId: snap.normalizedUserId,
              meetingId: snap.meetingId,
              transcriptSignature: effectiveSignature,
              rubricId: snap.selectedRubricId,
              overrides: snap.overrides,
              coachingNote: snap.coachingNote,
              savedAt: Date.now(),
              expectedEpoch: capturedCacheEpoch,
              isSessionStillActive: () =>
                readMeetingsEpoch() === capturedMeetingsEpoch &&
                isSessionMatchingScope(snap.serverUrl, snap.orgSlug, snap.userId),
            })
            .catch(() => undefined);
        }
      }
    };
  }, []);

  // Flush unsaved dirty coaching note when the app transitions to inactive/background,
  // BEFORE any 60-second auto-lock (`session.lock()`) or OS termination can clear RAM state.
  useEffect(() => {
    if (typeof AppState?.addEventListener !== 'function') return;
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'background' && nextState !== 'inactive') return;
      if (!dirtyNoteRef.current) return;
      const snap = latestFlushRef.current;
      const capturedMeetingsEpoch = dirtyMeetingsEpochRef.current;
      const capturedCacheEpoch = dirtyCacheEpochRef.current;
      if (
        !snap.eligible ||
        !snap.activeCache ||
        readMeetingsEpoch() !== capturedMeetingsEpoch ||
        snap.activeCache.epoch() !== capturedCacheEpoch ||
        !isSessionMatchingScope(snap.serverUrl, snap.orgSlug, snap.userId)
      ) {
        return;
      }
      const effectiveSignature =
        snap.transcriptSignature && snap.transcriptSignature !== 'none'
          ? snap.transcriptSignature
          : (loadedSignatureRef.current ?? snap.transcriptSignature);
      const snapshotRubric = snap.selectedRubricId;
      const snapshotOverrides = snap.overrides;
      const snapshotNote = snap.coachingNote;
      const hasNonEmptyContent =
        snapshotRubric !== null ||
        Object.keys(snapshotOverrides).length > 0 ||
        snapshotNote.trim().length > 0;
      const seq = ++saveSeqRef.current;
      void snap.activeCache
        .saveMeetingScorecard({
          serverUrl: snap.serverUrl,
          orgSlug: snap.orgSlug,
          userId: snap.normalizedUserId,
          meetingId: snap.meetingId,
          transcriptSignature: effectiveSignature,
          rubricId: snapshotRubric,
          overrides: snapshotOverrides,
          coachingNote: snapshotNote,
          savedAt: Date.now(),
          expectedEpoch: capturedCacheEpoch,
          isSessionStillActive: () =>
            readMeetingsEpoch() === capturedMeetingsEpoch &&
            isSessionMatchingScope(snap.serverUrl, snap.orgSlug, snap.userId),
        })
        .then((savedEntry) => {
          if (
            (savedEntry !== null || !hasNonEmptyContent) &&
            saveSeqRef.current === seq &&
            latestFlushRef.current.coachingNote === snapshotNote &&
            latestFlushRef.current.overrides === snapshotOverrides &&
            latestFlushRef.current.selectedRubricId === snapshotRubric
          ) {
            dirtyNoteRef.current = false;
            if (savedEntry && savedEntry.transcriptSignature && savedEntry.transcriptSignature !== 'none') {
              loadedSignatureRef.current = savedEntry.transcriptSignature;
            }
          }
        })
        .catch(() => undefined);
    });
    return () => {
      subscription?.remove?.();
    };
  }, []);

  // Snapshot hydrated overrides & private coaching note while an ordinary draft transcript
  // correction or bulk word-replace modal is open so typo fixes restamp instead of wiping them.
  useEffect(() => {
    if (preserveOnTranscriptEdit && hydrated) {
      const snap = latestFlushRef.current;
      const currentSig =
        loadedSignatureRef.current && loadedSignatureRef.current !== 'none'
          ? loadedSignatureRef.current
          : snap.transcriptSignature;
      if (editStartSigRef.current === null && currentSig !== '' && currentSig !== 'none') {
        editStartSigRef.current = currentSig;
      }
      const hasContent =
        snap.selectedRubricId !== null ||
        Object.keys(snap.overrides).length > 0 ||
        snap.coachingNote.trim().length > 0;
      if (
        hasContent &&
        (editPreserveSnapshotRef.current === null ||
          editPreserveSnapshotRef.current.fromSig === currentSig)
      ) {
        editPreserveSnapshotRef.current = {
          rubricId: snap.selectedRubricId,
          overrides: { ...snap.overrides },
          coachingNote: snap.coachingNote,
          fromSig: currentSig,
        };
      }
    } else if (
      !preserveOnTranscriptEdit &&
      !pendingEditRestampRef.current &&
      prevTranscriptEditRevRef.current === transcriptEditRevision
    ) {
      editPreserveSnapshotRef.current = null;
      editStartSigRef.current = null;
    }
  }, [
    preserveOnTranscriptEdit,
    hydrated,
    transcriptEditRevision,
    selectedRubricId,
    overrides,
    coachingNote,
  ]);

  // Reset state and rehydrate offline overrides/notes whenever scope or a settled transcript
  // signature changes (redaction alters transcriptSignature, invalidating stale overrides & note).
  // Never reset on an `isReadOnly` flip alone; on a same-meeting `'none' -> realSig` transition,
  // compare against `loadedSignatureRef.current ?? prevSig` so a pre-redaction S1 entry loaded
  // offline is always invalidated when S2 arrives, while genuine first-time offline notes (or
  // edits on unchanged S1) are preserved and saved under the settled signature.
  // Ordinary draft typo edits (`transcriptEditRevision` bump) restamp instead of wiping;
  // explicit `redactionRevision` bumps unconditionally wipe even when transcript text is unchanged.
  useEffect(() => {
    const meetingChanged = tenantMeetingKeyRef.current !== tenantMeetingKey;
    const prevSig = prevSignatureRef.current;
    const editRevisionChanged =
      !meetingChanged && transcriptEditRevision !== prevTranscriptEditRevRef.current;
    const redactionRevisionChanged =
      !meetingChanged && redactionRevision !== prevRedactionRevRef.current;
    tenantMeetingKeyRef.current = tenantMeetingKey;
    prevSignatureRef.current = transcriptSignature;
    prevTranscriptEditRevRef.current = transcriptEditRevision;
    prevRedactionRevRef.current = redactionRevision;
    scopeKeyRef.current = currentScopeKey;
    loadSeqRef.current += 1;
    saveSeqRef.current += 1;
    shareSeqRef.current += 1;
    shareInFlightRef.current = false;
    observedEpochRef.current = readMeetingsEpoch();

    const baselineSig =
      loadedSignatureRef.current && loadedSignatureRef.current !== 'none'
        ? loadedSignatureRef.current
        : prevSig;
    const isBaselineReal = baselineSig !== '' && baselineSig !== 'none';
    const isNextReal = transcriptSignature !== '' && transcriptSignature !== 'none';

    const isRealSignatureChange =
      !meetingChanged &&
      !transcriptLoading &&
      isBaselineReal &&
      isNextReal &&
      baselineSig !== transcriptSignature;

    const alreadySettledBeforeRevBump =
      editRevisionChanged &&
      !isRealSignatureChange &&
      isNextReal &&
      editStartSigRef.current !== null &&
      editStartSigRef.current !== 'none' &&
      editStartSigRef.current !== transcriptSignature;

    if (meetingChanged || redactionRevisionChanged) {
      loadedSignatureRef.current = null;
      pendingEditRestampRef.current = false;
      editPreserveSnapshotRef.current = null;
      editStartSigRef.current = null;
    } else if (editRevisionChanged) {
      if (isRealSignatureChange || alreadySettledBeforeRevBump) {
        pendingEditRestampRef.current = false;
      } else {
        pendingEditRestampRef.current = true;
      }
    }

    const preservedForWordReplace =
      eligible &&
      !meetingChanged &&
      !redactionRevisionChanged &&
      !transcriptLoading &&
      isNextReal &&
      isSessionMatchingScope(serverUrl, orgSlug, userId) &&
      ((isRealSignatureChange && (pendingEditRestampRef.current || editRevisionChanged)) ||
        alreadySettledBeforeRevBump);

    if (preservedForWordReplace) {
      const snap = latestFlushRef.current;
      const preserved = editPreserveSnapshotRef.current ?? {
        rubricId: snap.selectedRubricId,
        overrides: { ...snap.overrides },
        coachingNote: snap.coachingNote,
        fromSig: baselineSig,
      };
      const hasPreservedContent =
        preserved.rubricId !== null ||
        Object.keys(preserved.overrides).length > 0 ||
        preserved.coachingNote.trim().length > 0;
      pendingEditRestampRef.current = false;
      if (preserveOnTranscriptEditRef.current) {
        editStartSigRef.current = transcriptSignature;
        editPreserveSnapshotRef.current = hasPreservedContent
          ? {
              rubricId: preserved.rubricId,
              overrides: { ...preserved.overrides },
              coachingNote: preserved.coachingNote,
              fromSig: transcriptSignature,
            }
          : null;
      } else {
        editStartSigRef.current = null;
        editPreserveSnapshotRef.current = null;
      }
      loadedSignatureRef.current = transcriptSignature;
      dirtyNoteRef.current = false;
      setLoadError(false);
      setSaveFeedback(null);
      setSelectedRubricId(preserved.rubricId);
      setOverrides({ ...preserved.overrides });
      setCoachingNote(preserved.coachingNote);
      setHydrated(true);
      if (hasPreservedContent && activeCache) {
        const restampMeetingsEpoch = observedEpochRef.current;
        const restampCacheEpoch = activeCache.epoch();
        void activeCache
          .saveMeetingScorecard({
            serverUrl,
            orgSlug,
            userId: normalizedUserId,
            meetingId,
            transcriptSignature,
            rubricId: preserved.rubricId,
            overrides: preserved.overrides,
            coachingNote: preserved.coachingNote,
            savedAt: Date.now(),
            expectedEpoch: restampCacheEpoch,
            isSessionStillActive: () =>
              readMeetingsEpoch() === restampMeetingsEpoch &&
              isSessionMatchingScope(serverUrl, orgSlug, userId),
          })
          .catch(() => undefined);
      }
      return;
    }

    const pendingEditUnchangedSig =
      eligible &&
      !meetingChanged &&
      !redactionRevisionChanged &&
      !transcriptLoading &&
      editRevisionChanged &&
      !isRealSignatureChange &&
      !alreadySettledBeforeRevBump &&
      isSessionMatchingScope(serverUrl, orgSlug, userId);

    if (pendingEditUnchangedSig) {
      const snap = latestFlushRef.current;
      const preserved = editPreserveSnapshotRef.current ?? {
        rubricId: snap.selectedRubricId,
        overrides: { ...snap.overrides },
        coachingNote: snap.coachingNote,
        fromSig: baselineSig,
      };
      const hasPreservedContent =
        preserved.rubricId !== null ||
        Object.keys(preserved.overrides).length > 0 ||
        preserved.coachingNote.trim().length > 0;
      if (!preserveOnTranscriptEditRef.current) {
        editPreserveSnapshotRef.current = null;
      }
      setLoadError(false);
      setSelectedRubricId(preserved.rubricId);
      setOverrides({ ...preserved.overrides });
      setCoachingNote(preserved.coachingNote);
      setHydrated(true);
      if (hasPreservedContent && activeCache) {
        const restampMeetingsEpoch = observedEpochRef.current;
        const restampCacheEpoch = activeCache.epoch();
        const effectiveSig =
          transcriptSignature && transcriptSignature !== 'none'
            ? transcriptSignature
            : (loadedSignatureRef.current ?? transcriptSignature);
        void activeCache
          .saveMeetingScorecard({
            serverUrl,
            orgSlug,
            userId: normalizedUserId,
            meetingId,
            transcriptSignature: effectiveSig,
            rubricId: preserved.rubricId,
            overrides: preserved.overrides,
            coachingNote: preserved.coachingNote,
            savedAt: Date.now(),
            expectedEpoch: restampCacheEpoch,
            isSessionStillActive: () =>
              readMeetingsEpoch() === restampMeetingsEpoch &&
              isSessionMatchingScope(serverUrl, orgSlug, userId),
          })
          .catch(() => undefined);
      }
      return;
    }

    const isRealSignatureRedactionChange = isRealSignatureChange;

    const isUnchangedScopeWithDirtyEdit =
      eligible &&
      !meetingChanged &&
      !redactionRevisionChanged &&
      !transcriptLoading &&
      !isRealSignatureRedactionChange &&
      dirtyNoteRef.current &&
      isSessionMatchingScope(serverUrl, orgSlug, userId);

    if (isUnchangedScopeWithDirtyEdit) {
      setLoadError(false);
      setHydrated(true);
      if ((prevSig === '' || prevSig === 'none') && isNextReal) {
        loadedSignatureRef.current = transcriptSignature;
        const snap = latestFlushRef.current;
        const capturedMeetingsEpoch = dirtyMeetingsEpochRef.current;
        const capturedCacheEpoch = dirtyCacheEpochRef.current;
        dirtyNoteRef.current = false;
        if (
          eligible &&
          activeCache &&
          readMeetingsEpoch() === capturedMeetingsEpoch &&
          activeCache.epoch() === capturedCacheEpoch &&
          isSessionMatchingScope(serverUrl, orgSlug, userId)
        ) {
          void activeCache
            .saveMeetingScorecard({
              serverUrl,
              orgSlug,
              userId: normalizedUserId,
              meetingId,
              transcriptSignature,
              rubricId: snap.selectedRubricId,
              overrides: snap.overrides,
              coachingNote: snap.coachingNote,
              savedAt: Date.now(),
              expectedEpoch: capturedCacheEpoch,
              isSessionStillActive: () =>
                readMeetingsEpoch() === capturedMeetingsEpoch &&
                isSessionMatchingScope(serverUrl, orgSlug, userId),
            })
            .catch(() => undefined);
        }
      }
      return;
    }

    if (meetingChanged || redactionRevisionChanged || isRealSignatureRedactionChange) {
      const snapBeforeClear = latestFlushRef.current;
      const hadLocalContent =
        snapBeforeClear.selectedRubricId !== null ||
        Object.keys(snapBeforeClear.overrides).length > 0 ||
        snapBeforeClear.coachingNote.trim().length > 0;
      loadedSignatureRef.current = null;
      dirtyNoteRef.current = false;
      setLoadError(false);
      setSelectedRubricId(null);
      setOverrides({});
      setCoachingNote('');
      setIncludeNoteInShare(false);
      const isAwaitingWordReplaceBump =
        !meetingChanged &&
        !redactionRevisionChanged &&
        preserveOnTranscriptEditRef.current &&
        editPreserveSnapshotRef.current !== null;
      setSaveFeedback(
        !meetingChanged && hadLocalContent && !isAwaitingWordReplaceBump
          ? {
              tone: 'info',
              text: isEn
                ? 'Local coaching note and manual overrides were cleared because the transcript changed.'
                : 'Đã xóa ghi chú riêng và chấm tay trên máy do bản chép lời cuộc họp vừa thay đổi.',
            }
          : null,
      );
      setShareBusy(false);
      setShareFeedback(null);
    }

    if (
      !eligible ||
      transcriptLoading ||
      !isSessionMatchingScope(serverUrl, orgSlug, userId)
    ) {
      setHydrated(false);
      return;
    }

    if (!activeCache) {
      setLoadError(false);
      setHydrated(true);
      return;
    }

    setLoadError(false);
    setHydrated(false);
    const seq = loadSeqRef.current;
    const startScope = currentScopeKey;
    const startEpoch = observedEpochRef.current;

    void activeCache
      .loadMeetingScorecard({
        serverUrl,
        orgSlug,
        userId: normalizedUserId,
        meetingId,
        transcriptSignature,
        allowUnloadedTranscript: true,
      })
      .then((entry) => {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== startScope ||
          loadSeqRef.current !== seq ||
          readMeetingsEpoch() !== startEpoch ||
          !isSessionMatchingScope(serverUrl, orgSlug, userId)
        ) {
          return;
        }
        if (entry) {
          if (entry.transcriptSignature && entry.transcriptSignature !== 'none') {
            loadedSignatureRef.current = entry.transcriptSignature;
          }
          setSelectedRubricId(entry.rubricId);
          setOverrides({ ...entry.overrides });
          setCoachingNote(entry.coachingNote);
        } else {
          loadedSignatureRef.current = null;
          setSelectedRubricId(null);
          setOverrides({});
          setCoachingNote('');
          setIncludeNoteInShare(false);
        }
        setLoadError(false);
        setHydrated(true);
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== startScope ||
          loadSeqRef.current !== seq ||
          readMeetingsEpoch() !== startEpoch ||
          !isSessionMatchingScope(serverUrl, orgSlug, userId)
        ) {
          return;
        }
        // Keep editing disabled on storage read failure so a subsequent save cannot
        // silently overwrite a persisted offline note or override with empty state.
        setHydrated(false);
        setLoadError(true);
      });
  }, [
    currentScopeKey,
    tenantMeetingKey,
    eligible,
    activeCache,
    serverUrl,
    orgSlug,
    userId,
    normalizedUserId,
    meetingId,
    transcriptSignature,
    transcriptLoading,
    transcriptEditRevision,
    redactionRevision,
    reloadToken,
  ]);

  // Immediately clear local state on sign-out, org switch, user switch, or epoch bump.
  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return;
    return session.subscribe(() => {
      const curEpoch = readMeetingsEpoch();
      const epochChanged = curEpoch !== observedEpochRef.current;
      observedEpochRef.current = curEpoch;
      if (epochChanged || !isSessionMatchingScope(serverUrl, orgSlug, userId)) {
        dirtyNoteRef.current = false;
        loadedSignatureRef.current = null;
        pendingEditRestampRef.current = false;
        editPreserveSnapshotRef.current = null;
        editStartSigRef.current = null;
        loadSeqRef.current += 1;
        saveSeqRef.current += 1;
        shareSeqRef.current += 1;
        shareInFlightRef.current = false;
        if (mountedRef.current) {
          setLoadError(false);
          setHydrated(false);
          setSelectedRubricId(null);
          setOverrides({});
          setCoachingNote('');
          setIncludeNoteInShare(false);
          setSaveFeedback(null);
          setShareBusy(false);
          setShareFeedback(null);
        }
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const effectiveRubricId = selectedRubricId ?? defaultRubric.rubricId;

  const scorecard = useMemo(
    () =>
      computeCallScorecard({
        rubricId: effectiveRubricId,
        transcriptSegments,
        results,
        links,
        overrides,
        locale,
      }),
    [effectiveRubricId, transcriptSegments, results, links, overrides, locale],
  );

  if (!eligible) {
    return null;
  }

  function persistState(
    nextRubricId: ScorecardRubricId | null,
    nextOverrides: Record<string, ScorecardManualOverride>,
    nextNote: string,
    announceSaved: boolean,
  ) {
    if (!activeCache || !isSessionMatchingScope(serverUrl, orgSlug, userId)) {
      if (announceSaved) {
        setSaveFeedback({
          tone: 'info',
          text: isEn
            ? 'Updated in current session.'
            : 'Đã cập nhật trong phiên hiện tại.',
        });
      }
      return;
    }

    const startScope = currentScopeKey;
    const startMeetingsEpoch = readMeetingsEpoch();
    const expectedCacheEpoch = activeCache.epoch();
    const seq = ++saveSeqRef.current;
    const effectiveSignature =
      transcriptSignature && transcriptSignature !== 'none'
        ? transcriptSignature
        : (loadedSignatureRef.current ?? transcriptSignature);
    const hasNonEmptyContent =
      nextRubricId !== null ||
      Object.keys(nextOverrides).length > 0 ||
      nextNote.trim().length > 0;

    void activeCache
      .saveMeetingScorecard({
        serverUrl,
        orgSlug,
        userId: normalizedUserId,
        meetingId,
        transcriptSignature: effectiveSignature,
        rubricId: nextRubricId,
        overrides: nextOverrides,
        coachingNote: nextNote,
        savedAt: Date.now(),
        expectedEpoch: expectedCacheEpoch,
        isSessionStillActive: () =>
          readMeetingsEpoch() === startMeetingsEpoch &&
          isSessionMatchingScope(serverUrl, orgSlug, userId),
      })
      .then((savedEntry) => {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== startScope ||
          saveSeqRef.current !== seq ||
          readMeetingsEpoch() !== startMeetingsEpoch ||
          !isSessionMatchingScope(serverUrl, orgSlug, userId)
        ) {
          return;
        }
        if (!savedEntry && hasNonEmptyContent) {
          dirtyNoteRef.current = true;
          dirtyMeetingsEpochRef.current = readMeetingsEpoch();
          dirtyCacheEpochRef.current = activeCache.epoch();
          setSaveFeedback({
            tone: 'danger',
            text: isEn
              ? 'Could not save offline right now.'
              : 'Chưa lưu được bản ghi ngoại tuyến lúc này.',
          });
          return;
        }
        if (savedEntry && savedEntry.transcriptSignature && savedEntry.transcriptSignature !== 'none') {
          loadedSignatureRef.current = savedEntry.transcriptSignature;
        }
        if (announceSaved) {
          setSaveFeedback({
            tone: 'info',
            text: isEn
              ? 'Saved offline on this device (tenant-isolated).'
              : 'Đã lưu ngoại tuyến trên máy (tách riêng theo doanh nghiệp).',
          });
        }
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== startScope ||
          saveSeqRef.current !== seq
        ) {
          return;
        }
        if (hasNonEmptyContent) {
          dirtyNoteRef.current = true;
          dirtyMeetingsEpochRef.current = readMeetingsEpoch();
          dirtyCacheEpochRef.current = activeCache.epoch();
        }
        setSaveFeedback({
          tone: 'danger',
          text: isEn
            ? 'Could not save offline right now.'
            : 'Chưa lưu được bản ghi ngoại tuyến lúc này.',
        });
      });
  }

  const editingDisabled = transcriptLoading || !hydrated;

  function handleSelectRubric(rubricId: ScorecardRubricId) {
    if (editingDisabled) return;
    loadSeqRef.current += 1;
    dirtyNoteRef.current = false;
    setSelectedRubricId(rubricId);
    setSaveFeedback(null);
    setShareFeedback(null);
    persistState(rubricId, overrides, coachingNote, false);
  }

  function handleToggleOverride(criterionId: string, nextValue: ScorecardManualOverride) {
    if (editingDisabled) return;
    loadSeqRef.current += 1;
    dirtyNoteRef.current = false;
    const nextOverrides: Record<string, ScorecardManualOverride> = { ...overrides };
    if (nextOverrides[criterionId] === nextValue) {
      delete nextOverrides[criterionId];
    } else {
      nextOverrides[criterionId] = nextValue;
    }
    setOverrides(nextOverrides);
    setShareFeedback(null);
    persistState(selectedRubricId, nextOverrides, coachingNote, true);
  }

  function handleNoteChange(raw: string) {
    if (editingDisabled) return;
    loadSeqRef.current += 1;
    dirtyNoteRef.current = true;
    dirtyMeetingsEpochRef.current = readMeetingsEpoch();
    dirtyCacheEpochRef.current = activeCache?.epoch() ?? 0;
    const capped =
      countCodePoints(raw) > SCORECARD_CACHE_MAX_NOTE_LEN
        ? truncateCodePointsSafe(raw, SCORECARD_CACHE_MAX_NOTE_LEN)
        : raw;
    setCoachingNote(capped);
    if (capped.trim().length === 0) {
      setIncludeNoteInShare(false);
    }
    setSaveFeedback(null);
  }

  function handleSaveNote() {
    if (editingDisabled) return;
    loadSeqRef.current += 1;
    dirtyNoteRef.current = false;
    setShareFeedback(null);
    persistState(selectedRubricId, overrides, coachingNote, true);
  }

  const canScoreOrShare =
    !editingDisabled && (scorecard.hasTranscriptData || scorecard.hasAnyOverrides);

  async function handleShareScorecard() {
    if (
      !mountedRef.current ||
      !canScoreOrShare ||
      shareInFlightRef.current ||
      shareBusy ||
      !isSessionMatchingScope(serverUrl, orgSlug, userId)
    ) {
      return;
    }
    const text = formatCallScorecardShareText({
      meetingTitle,
      scorecard,
      coachingNote: includeNoteInShare ? coachingNote : '',
      locale,
    });
    if (!text) return;

    const startScope = currentScopeKey;
    const startEpoch = readMeetingsEpoch();
    const seq = ++shareSeqRef.current;
    shareInFlightRef.current = true;
    setShareBusy(true);
    setShareFeedback(null);

    try {
      const outcome = await copyOrShareQuoteText(
        text,
        sharePort,
        sanitizeHermesDisplayLine(
          isEn ? 'Call Quality Scorecard' : 'Bảng chấm điểm cuộc họp',
        ),
      );
      if (
        !mountedRef.current ||
        scopeKeyRef.current !== startScope ||
        shareSeqRef.current !== seq ||
        readMeetingsEpoch() !== startEpoch ||
        !isSessionMatchingScope(serverUrl, orgSlug, userId)
      ) {
        return;
      }
      if (outcome === 'copied') {
        setShareFeedback({
          tone: 'info',
          text: isEn
            ? 'Copied scrubbed coaching summary.'
            : 'Đã sao chép bản chấm điểm (đã ẩn dữ liệu nhạy cảm).',
        });
      } else if (outcome === 'shared') {
        setShareFeedback({
          tone: 'info',
          text: isEn
            ? 'Shared scrubbed coaching summary.'
            : 'Đã chia sẻ bản chấm điểm (đã ẩn dữ liệu nhạy cảm).',
        });
      } else if (outcome === 'unavailable') {
        setShareFeedback({
          tone: 'danger',
          text: isEn
            ? 'Sharing is unavailable on this device.'
            : 'Thiết bị hiện không hỗ trợ chia sẻ.',
        });
      }
    } finally {
      if (shareSeqRef.current === seq) {
        shareInFlightRef.current = false;
        if (mountedRef.current && scopeKeyRef.current === startScope) {
          setShareBusy(false);
        }
      }
    }
  }

  const scoreTone: 'success' | 'info' | 'warn' | 'danger' =
    scorecard.score >= 85
      ? 'success'
      : scorecard.score >= 70
        ? 'info'
        : scorecard.score >= 50
          ? 'warn'
          : 'danger';
  const noteCharCount = countCodePoints(coachingNote);

  return (
    <View
      testID="mobile-call-scorecard-card"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>
          {isEn ? 'Call Quality Scorecard' : 'Chấm điểm chất lượng cuộc gọi'}
        </SectionHeading>
        <View style={styles.actionsRow}>
          {loadError ? (
            <Badge label={isEn ? 'Load error' : 'Lỗi tải'} tone="warn" />
          ) : editingDisabled ? (
            <Badge label={isEn ? 'Loading...' : 'Đang tải...'} tone="info" />
          ) : canScoreOrShare ? (
            <Badge
              label={`${scorecard.score}/100 · ${scorecard.grade}`}
              tone={scoreTone}
            />
          ) : (
            <Badge
              label={isEn ? 'Manual checklist' : 'Chấm thủ công'}
              tone="info"
            />
          )}
          {isReadOnly ? (
            <Badge label={isEn ? 'Offline' : 'Ngoại tuyến'} tone="warn" />
          ) : null}
        </View>
      </View>

      {loadError ? (
        <View testID="scorecard-load-error-banner" style={{ gap: 8 }}>
          <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Body tone="danger">
              {isEn
                ? 'Could not read your saved offline coaching note. Editing is paused to avoid overwriting saved data.'
                : 'Không đọc được ghi chú ngoại tuyến đã lưu trên máy. Đã tạm khóa chỉnh sửa để tránh ghi đè dữ liệu cũ.'}
            </Body>
          </Banner>
          <SecondaryButton
            label={isEn ? 'Retry loading offline note' : 'Thử tải lại ghi chú ngoại tuyến'}
            accessibilityLabel={
              isEn
                ? 'Retry loading saved offline scorecard note and overrides'
                : 'Thử tải lại ghi chú và đánh dấu chấm điểm ngoại tuyến'
            }
            onPress={() => setReloadToken((n) => n + 1)}
          />
        </View>
      ) : null}

      {transcriptLoading ? (
        <Banner tone="info" accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Body tone="muted">
            {isEn
              ? 'Loading transcript before computing automatic call scorecard...'
              : 'Đang tải bản chép lời để tự động chấm điểm cuộc gọi...'}
          </Body>
        </Banner>
      ) : !scorecard.hasTranscriptData ? (
        <Banner tone="info">
          <Body tone="muted">
            {isEn
              ? 'Transcript is not loaded on this device yet. You can score criteria manually or add a private coaching note below.'
              : 'Chưa có bản chép lời trên máy (ngoại tuyến hoặc cuộc họp chưa có bản chép lời). Bạn có thể tự đánh dấu tiêu chí hoặc ghi chú bên dưới.'}
          </Body>
        </Banner>
      ) : (
        <Body tone="muted">
          {isEn
            ? `${scorecard.rubricLabel}: ${scorecard.passedCount}/${scorecard.totalCriteria} criteria met (${scorecard.gradeLabel}). Deterministic from loaded transcript & minutes.`
            : `${scorecard.rubricLabel}: đạt ${scorecard.passedCount}/${scorecard.totalCriteria} tiêu chí (${scorecard.gradeLabel}). Tự chấm từ bản ghi đã tải, hoạt động cả khi tắt AI.`}
        </Body>
      )}

      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={isEn ? 'Scorecard rubric' : 'Chọn bộ tiêu chí chấm điểm'}
        style={styles.actionsRow}
      >
        {SCORECARD_RUBRIC_IDS.map((rId) => {
          const rLabel = scorecardRubricLabel(rId, locale);
          return (
            <ChoiceChip
              key={rId}
              label={rLabel}
              accessibilityLabel={
                isEn ? `Select rubric ${rLabel}` : `Chọn bộ tiêu chí ${rLabel}`
              }
              selected={effectiveRubricId === rId}
              disabled={editingDisabled}
              onPress={() => handleSelectRubric(rId)}
            />
          );
        })}
      </View>

      <View style={{ gap: 8 }}>
        {scorecard.criteria.map((criterion) => {
          const isPass = criterion.effectiveStatus === 'pass';
          const isManualPass = criterion.override === 'pass';
          const isManualNeedsWork = criterion.override === 'needs_work';
          return (
            <View
              key={criterion.id}
              testID={`scorecard-criterion-${criterion.id}`}
              style={{
                borderWidth: 1,
                borderColor: palette.border,
                borderRadius: 10,
                padding: 10,
                backgroundColor: palette.background,
                gap: 6,
              }}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {criterion.label}
                </Text>
                <Badge
                  label={`${criterion.earnedPoints}/${criterion.weight}`}
                  tone={isPass ? 'success' : 'warn'}
                />
              </View>

              <View style={styles.actionsRow}>
                <Badge
                  label={
                    isPass
                      ? isEn
                        ? 'Pass'
                        : 'Đạt'
                      : isEn
                        ? 'Needs work'
                        : 'Cần bổ sung'
                  }
                  tone={isPass ? 'success' : 'warn'}
                />
                {criterion.override ? (
                  <Badge
                    label={isEn ? 'Manual override' : 'Đã chỉnh tay'}
                    tone="info"
                  />
                ) : null}
                {criterion.clockLabel && criterion.jumpSeconds !== null && onJumpToSecond ? (
                  <Pressable
                    testID={`scorecard-jump-${criterion.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={
                      isEn
                        ? `Jump to ${criterion.clockLabel} for ${criterion.label}`
                        : `Nhảy tới mốc ${criterion.clockLabel} cho tiêu chí ${criterion.label}`
                    }
                    onPress={() => onJumpToSecond(criterion.jumpSeconds!)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.badgeBg,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: '700',
                        fontVariant: ['tabular-nums'],
                        color: palette.badgeText,
                      }}
                    >
                      {criterion.clockLabel}
                    </Text>
                  </Pressable>
                ) : criterion.clockLabel ? (
                  <Badge label={criterion.clockLabel} tone="info" />
                ) : null}
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {criterion.evidenceSnippet || criterion.hint}
              </Text>

              <View style={styles.actionsRow}>
                <Pressable
                  testID={`scorecard-override-pass-${criterion.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={
                    isEn
                      ? `Mark ${criterion.label} as Pass`
                      : `Đánh dấu Đạt cho ${criterion.label}`
                  }
                  accessibilityState={{ selected: isManualPass, disabled: editingDisabled }}
                  disabled={editingDisabled}
                  onPress={() => handleToggleOverride(criterion.id, 'pass')}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: isManualPass ? palette.primary : palette.border,
                    backgroundColor: isManualPass ? palette.primary : palette.surface,
                    paddingHorizontal: 14,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: '600',
                      color: isManualPass ? palette.primaryText : palette.text,
                    }}
                  >
                    {isEn ? 'Pass' : 'Đạt'}
                  </Text>
                </Pressable>

                <Pressable
                  testID={`scorecard-override-needs-work-${criterion.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={
                    isEn
                      ? `Mark ${criterion.label} as Needs work`
                      : `Đánh dấu Cần bổ sung cho ${criterion.label}`
                  }
                  accessibilityState={{ selected: isManualNeedsWork, disabled: editingDisabled }}
                  disabled={editingDisabled}
                  onPress={() => handleToggleOverride(criterion.id, 'needs_work')}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: isManualNeedsWork ? palette.warning : palette.border,
                    backgroundColor: isManualNeedsWork ? palette.warningBg : palette.surface,
                    paddingHorizontal: 14,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: '600',
                      color: isManualNeedsWork ? palette.warning : palette.text,
                    }}
                  >
                    {isEn ? 'Needs work' : 'Cần bổ sung'}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })}
      </View>

      <View style={{ gap: 6 }}>
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {isEn ? 'Private coaching note (offline)' : 'Ghi chú huấn luyện riêng (lưu trên máy)'}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {`${noteCharCount}/${SCORECARD_CACHE_MAX_NOTE_LEN}`}
          </Text>
        </View>

        <TextInput
          testID="scorecard-coaching-note-input"
          accessibilityLabel={
            isEn ? 'Private coaching note' : 'Nhập ghi chú huấn luyện riêng cho cuộc họp'
          }
          editable={!editingDisabled}
          value={coachingNote}
          onChangeText={handleNoteChange}
          onBlur={handleSaveNote}
          multiline
          maxLength={SCORECARD_CACHE_MAX_NOTE_LEN}
          placeholder={
            isEn
              ? 'Key coaching takeaway for next call...'
              : 'Ghi nhanh điểm cần cải thiện cho cuộc gọi tiếp theo...'
          }
          placeholderTextColor={palette.muted}
          style={[
            styles.input,
            {
              minHeight: 72,
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
              textAlignVertical: 'top',
            },
          ]}
        />

        <Pressable
          testID="scorecard-include-note-toggle"
          accessibilityRole="checkbox"
          accessibilityLabel={
            isEn
              ? 'Include private coaching note when sharing scorecard'
              : 'Kèm ghi chú huấn luyện khi chia sẻ bảng chấm điểm'
          }
          accessibilityState={{
            checked: includeNoteInShare && coachingNote.trim().length > 0,
            disabled: editingDisabled || coachingNote.trim().length === 0,
          }}
          disabled={editingDisabled || coachingNote.trim().length === 0}
          onPress={() => {
            if (editingDisabled || coachingNote.trim().length === 0) return;
            setIncludeNoteInShare((prev) => !prev);
            setShareFeedback(null);
          }}
          style={{
            minHeight: 48,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 10,
            borderWidth: 1,
            borderColor:
              includeNoteInShare && coachingNote.trim().length > 0
                ? palette.primary
                : palette.border,
            backgroundColor: palette.background,
            opacity: editingDisabled || coachingNote.trim().length === 0 ? 0.55 : 1,
          }}
        >
          <View
            style={{
              width: 22,
              height: 22,
              borderRadius: 6,
              borderWidth: 1,
              borderColor:
                includeNoteInShare && coachingNote.trim().length > 0
                  ? palette.primary
                  : palette.border,
              backgroundColor:
                includeNoteInShare && coachingNote.trim().length > 0
                  ? palette.primary
                  : palette.surface,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '700',
                color:
                  includeNoteInShare && coachingNote.trim().length > 0
                    ? palette.primaryText
                    : palette.muted,
              }}
            >
              {includeNoteInShare && coachingNote.trim().length > 0 ? '✓' : ''}
            </Text>
          </View>
          <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
            {isEn
              ? 'Include this note when sharing (kept private on this device by default)'
              : 'Kèm ghi chú này khi chia sẻ (mặc định giữ riêng trên máy)'}
          </Text>
        </Pressable>

        <View style={styles.actionsRow}>
          <SecondaryButton
            label={isEn ? 'Save note offline' : 'Lưu ghi chú'}
            accessibilityLabel={
              isEn
                ? 'Save private coaching note offline'
                : 'Lưu ghi chú huấn luyện ngoại tuyến trên máy'
            }
            disabled={editingDisabled}
            onPress={handleSaveNote}
          />
          <SecondaryButton
            label={isEn ? 'Share scorecard' : 'Chia sẻ chấm điểm'}
            accessibilityLabel={
              isEn
                ? 'Copy or share scrubbed call scorecard summary'
                : 'Sao chép hoặc chia sẻ tóm tắt chấm điểm đã ẩn dữ liệu nhạy cảm'
            }
            busy={shareBusy}
            disabled={shareBusy || !canScoreOrShare}
            onPress={() => void handleShareScorecard()}
          />
        </View>
      </View>

      {saveFeedback ? (
        <Banner
          tone={saveFeedback.tone}
          accessibilityRole="alert"
          accessibilityLiveRegion={saveFeedback.tone === 'danger' ? 'assertive' : 'polite'}
        >
          <Body
            tone={
              saveFeedback.tone === 'danger'
                ? 'danger'
                : saveFeedback.tone === 'warn'
                  ? 'warning'
                  : 'normal'
            }
          >
            {saveFeedback.text}
          </Body>
        </Banner>
      ) : null}

      {shareFeedback ? (
        <Banner
          tone={shareFeedback.tone}
          accessibilityRole="alert"
          accessibilityLiveRegion={shareFeedback.tone === 'danger' ? 'assertive' : 'polite'}
        >
          <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
            {shareFeedback.text}
          </Body>
        </Banner>
      ) : null}
    </View>
  );
}
